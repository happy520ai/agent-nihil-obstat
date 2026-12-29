import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson, sha256Hex } from '../core/canonical.ts';
import { validateEvolutionContext, type EvolutionContext, type Observation } from '../evolution/contracts.ts';
import {
  observationIdForSource,
  type ObservationCaptureStatus,
  type ObservationRecorder,
} from '../evolution/observation-recorder.ts';
export type { ObservationCaptureStatus } from '../evolution/observation-recorder.ts';
import {
  capabilityAssetUsability,
  validateCapabilityAsset,
  type ToolCapabilityAsset,
} from './asset-contract.ts';

/**
 * T-237: trusted tool registry and fail-closed authorization boundary.
 *
 * Authorization boundary (explicit): a tool call is authorized only when ALL of
 * the following hold, each decided by trusted runtime code:
 *   1. the tool id (and optional exact version) is registered in this runtime;
 *   2. the registered asset is an active, digest-valid `tool` asset in its
 *      effective window;
 *   3. the asset declares exactly `read` permission and only `none` side
 *      effects (pilot policy: NE-only local read-only lookup);
 *   4. the caller's project scope matches the runtime's trusted project id.
 *
 * Nothing in the call request may grant authorization. A request carrying a
 * self-declared `authorization` field is rejected outright: model text, skill
 * content and tool-declared claims are untrusted data and can never self-
 * authorize. The dispatch callback exists only on the trusted registration
 * object; the request type has no callback field, so model/skill text cannot
 * inject one.
 *
 * Fail-closed list: unknown tool, untrusted/self-declared authorization,
 * write/business_write/external_send/publish, wrong project scope, invalid
 * input or output, tool exception, and replay/idempotency mismatch all throw
 * `ToolRuntimeError`; no partial result is ever returned.
 */

export const TOOL_RUNTIME_SCHEMA = 'ano.tool-runtime/1' as const;

export const TOOL_RUNTIME_ERROR_CODES = [
  'TOOL_REQUEST_INVALID',
  'TOOL_UNKNOWN',
  'TOOL_UNAUTHORIZED',
  'TOOL_WRITE_DENIED',
  'TOOL_SCOPE_MISMATCH',
  'TOOL_ASSET_NOT_USABLE',
  'TOOL_INPUT_INVALID',
  'TOOL_OUTPUT_INVALID',
  'TOOL_EXECUTION_FAILED',
  'TOOL_REPLAY_MISMATCH',
  'TOOL_CONTRACT_INVALID',
] as const;
export type ToolRuntimeErrorCode = (typeof TOOL_RUNTIME_ERROR_CODES)[number];

export class ToolRuntimeError extends Error {
  readonly code: ToolRuntimeErrorCode;
  private capturedObservationStatus: ObservationCaptureStatus | undefined;

  get observation_status(): ObservationCaptureStatus | undefined { return this.capturedObservationStatus; }

  setObservationStatus(status: ObservationCaptureStatus): void { this.capturedObservationStatus = status; }

  constructor(code: ToolRuntimeErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'ToolRuntimeError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// JSON Schema subset (the only vocabulary tool assets may declare).
// Anything outside this subset is rejected at registration time, so an
// un-evaluable contract can never pass as "validated".
// ---------------------------------------------------------------------------

const SUPPORTED_SCHEMA_KEYWORDS = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'items',
  'enum', 'minimum', 'maximum', 'minLength', 'maxLength', 'pattern',
]);

type JsonSchemaDocument = Record<string, unknown>;

function isJsonSchema(value: unknown): value is JsonSchemaDocument {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function schemaTypeMatches(value: unknown, type: string): boolean {
  switch (type) {
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    case 'object': return isJsonSchema(value);
    case 'array': return Array.isArray(value);
    default: return false;
  }
}

function typeNames(document: JsonSchemaDocument): string {
  const type = document.type;
  return Array.isArray(type) ? type.join(' | ') : String(type);
}

/** Evaluate the supported JSON Schema subset; returns human-readable violations. */
function checkSchema(document: JsonSchemaDocument, value: unknown, path: string, errors: string[]): void {
  if (document.type !== undefined) {
    const types = Array.isArray(document.type) ? document.type : [document.type];
    if (!types.some(type => schemaTypeMatches(value, type as string))) {
      errors.push(`${path}: expected type ${typeNames(document)}, got ${Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value}`);
    }
  }
  const enumValues = document.enum as readonly unknown[] | undefined;
  if (enumValues !== undefined && !enumValues.some(candidate => canonicalJson(candidate) === canonicalJson(value))) {
    errors.push(`${path}: value is not one of the declared enum`);
  }
  if (typeof value === 'number') {
    const minimum = document.minimum as number | undefined;
    const maximum = document.maximum as number | undefined;
    if (minimum !== undefined && value < minimum) errors.push(`${path}: value is below minimum ${minimum}`);
    if (maximum !== undefined && value > maximum) errors.push(`${path}: value is above maximum ${maximum}`);
  }
  if (typeof value === 'string') {
    const minLength = document.minLength as number | undefined;
    const maxLength = document.maxLength as number | undefined;
    if (minLength !== undefined && value.length < minLength) errors.push(`${path}: shorter than minLength ${minLength}`);
    if (maxLength !== undefined && value.length > maxLength) errors.push(`${path}: longer than maxLength ${maxLength}`);
    const pattern = document.pattern as string | undefined;
    if (pattern !== undefined && new RegExp(pattern, 'u').test(value) === false) {
      errors.push(`${path}: does not match pattern ${pattern}`);
    }
  }
  if (isJsonSchema(value)) {
    const properties = document.properties as Record<string, JsonSchemaDocument> | undefined;
    const required = document.required as readonly string[] | undefined;
    const additional = document.additionalProperties as JsonSchemaDocument | false | undefined;
    if (properties !== undefined) {
      for (const key of required ?? []) {
        if (!(key in value)) errors.push(`${path}.${key}: missing required property`);
      }
      for (const [key, subschema] of Object.entries(properties)) {
        if (key in value) checkSchema(subschema, value[key], `${path}.${key}`, errors);
      }
      const extra = Object.keys(value).filter(key => !(key in properties));
      if (additional === false && extra.length > 0) {
        errors.push(`${path}: additional properties not allowed (${extra.join(', ')})`);
      } else if (additional !== undefined && additional !== false) {
        for (const key of extra) checkSchema(additional, value[key], `${path}.${key}`, errors);
      }
    }
  }
  const items = document.items as JsonSchemaDocument | undefined;
  if (Array.isArray(value) && items !== undefined) {
    value.forEach((item, index) => checkSchema(items, item, `${path}[${index}]`, errors));
  }
}

/** Validate a schema document's shape and vocabulary before it can guard any input. */
function assertSupportedSchema(document: unknown, label: string): JsonSchemaDocument {
  if (!isJsonSchema(document)) {
    throw new ToolRuntimeError('TOOL_CONTRACT_INVALID', `${label} must be a JSON schema object`);
  }
  const walk = (node: unknown, where: string): void => {
    if (node === false || node === true) return;
    if (!isJsonSchema(node)) throw new ToolRuntimeError('TOOL_CONTRACT_INVALID', `${where} must be a schema object or boolean`);
    for (const keyword of Object.keys(node)) {
      if (!SUPPORTED_SCHEMA_KEYWORDS.has(keyword)) {
        throw new ToolRuntimeError('TOOL_CONTRACT_INVALID', `${where} uses unsupported keyword "${keyword}"`);
      }
    }
    if (node.properties !== undefined) {
      if (!isJsonSchema(node.properties)) throw new ToolRuntimeError('TOOL_CONTRACT_INVALID', `${where}.properties must be an object of schemas`);
      for (const [key, subschema] of Object.entries(node.properties)) walk(subschema, `${where}.properties.${key}`);
    }
    if (node.additionalProperties !== undefined && isJsonSchema(node.additionalProperties)) {
      walk(node.additionalProperties, `${where}.additionalProperties`);
    }
    if (node.items !== undefined) walk(node.items, `${where}.items`);
  };
  walk(document, label);
  return document;
}

// ---------------------------------------------------------------------------
// Trusted registry and request/result contracts.
// ---------------------------------------------------------------------------

/** Registration-time definition; only trusted code constructs this object. */
export interface TrustedToolDefinition {
  /** Tool asset payload (validated and digest-bound on registration). */
  readonly asset: unknown;
  /**
   * The only place a dispatch callback exists. Model/skill text never reaches
   * this field: the call request type has no callback surface at all.
   */
  readonly dispatch: (input: unknown) => unknown | Promise<unknown>;
}

/** Untrusted call surface; every field here is data, never authority. */
export interface ToolCallRequest {
  readonly tool_id: string;
  readonly version?: string;
  readonly input: unknown;
  readonly caller: {
    readonly project_id: string;
    /** Self-declared authorization attempts are rejected, never honored. */
    readonly authorization?: unknown;
  };
  readonly idempotency_key?: string;
}

export const toolCallRequestSchema = z.object({
  tool_id: z.string().trim().min(1).max(128),
  version: z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u).optional(),
  input: z.unknown(),
  caller: z.object({
    project_id: z.string().trim().min(1).max(128),
    authorization: z.unknown().optional(),
  }).strict(),
  idempotency_key: z.string().trim().min(1).max(256).optional(),
}).strict();

export interface ToolCallEvidence {
  readonly project_id: string;
  readonly tool_id: string;
  readonly version: string;
  readonly content_digest: string;
  readonly input_digest: string;
  readonly output_digest: string;
  readonly permissions: readonly string[];
  readonly side_effects: readonly string[];
  readonly replayed: boolean;
  /** Present only when an opt-in observation recorder was configured. */
  readonly observation_status?: ObservationCaptureStatus;
}

export interface ToolCallResult {
  readonly tool_id: string;
  readonly version: string;
  readonly value: unknown;
  readonly evidence: ToolCallEvidence;
}

interface RegisteredTool {
  readonly asset: ToolCapabilityAsset;
  readonly inputSchema: JsonSchemaDocument;
  readonly outputSchema: JsonSchemaDocument;
  readonly dispatch: (input: unknown) => unknown | Promise<unknown>;
}

interface StoredReplay {
  readonly tool_id: string;
  readonly version: string;
  readonly input_digest: string;
  readonly result: ToolCallResult;
}

function digest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/** Pilot policy: exactly read permission, only `none` side effects. */
function isReadOnlyPolicy(asset: ToolCapabilityAsset): boolean {
  return asset.content.permissions.length === 1
    && asset.content.permissions[0] === 'read'
    && asset.content.side_effects.every(effect => effect === 'none');
}

/**
 * Trusted tool runtime bound to one project scope. Registration validates the
 * asset contract (shape + digest + schema vocabulary); every call re-checks
 * asset usability and policy before dispatch is reachable.
 */
export class ToolRuntime {
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly replays = new Map<string, StoredReplay>();
  readonly projectId: string;
  private readonly observationRecorder?: ObservationRecorder;
  private readonly observationTenantId: string | undefined;

  constructor(projectId: string, observationRecorder?: ObservationRecorder, observationTenantId?: string) {
    this.projectId = projectId;
    if (observationRecorder !== undefined) this.observationRecorder = observationRecorder;
    this.observationTenantId = observationTenantId;
  }

  /** Register one tool asset with its trusted dispatch callback. */
  register(definition: TrustedToolDefinition): void {
    if (typeof definition?.dispatch !== 'function') {
      throw new ToolRuntimeError('TOOL_CONTRACT_INVALID', 'trusted definition must provide a dispatch function');
    }
    const asset = validateCapabilityAsset(definition.asset);
    if (asset.kind !== 'tool') {
      throw new ToolRuntimeError('TOOL_CONTRACT_INVALID', 'only tool assets can be registered as callable tools');
    }
    const toolAsset = asset as ToolCapabilityAsset;
    const inputSchema = assertSupportedSchema(toolAsset.content.input_schema, `tool ${toolAsset.id} input_schema`);
    const outputSchema = assertSupportedSchema(toolAsset.content.output_schema, `tool ${toolAsset.id} output_schema`);
    const key = `${asset.id}\0${asset.version}`;
    if (this.tools.has(key)) {
      throw new ToolRuntimeError('TOOL_CONTRACT_INVALID', `tool ${asset.id}@${asset.version} is already registered`);
    }
    this.tools.set(key, { asset: toolAsset, inputSchema, outputSchema, dispatch: definition.dispatch });
  }

  /**
   * Execute one tool call and optionally persist a metadata-only observation.
   * The context is a separate trusted host argument, never a field in the
   * untrusted request. Recorder failures are surfaced as status metadata and
   * never cause a second dispatch.
   */
  async call(request: unknown, now = new Date().toISOString(), trustedContext?: EvolutionContext): Promise<ToolCallResult> {
    if (this.observationRecorder === undefined) return this.callCore(request, now);
    let result: ToolCallResult;
    const callSourceIdentity = `attempt-${randomUUID()}`;
    try {
      result = await this.callCore(request, now);
    } catch (error) {
      const errorCode = error instanceof ToolRuntimeError ? error.code : 'TOOL_EXECUTION_FAILED';
      const eventKind: Observation['event_kind'] = errorCode === 'TOOL_EXECUTION_FAILED' || errorCode === 'TOOL_OUTPUT_INVALID'
        ? 'tool_failed'
        : 'tool_refused';
      let observationStatus: ObservationCaptureStatus;
      try {
        const requestData = toolCallRequestSchema.safeParse(request);
        observationStatus = await this.captureToolObservation(trustedContext, eventKind, now, {
          error_code: errorCode,
          ...(requestData.success ? { tool_id: requestData.data.tool_id, ...(requestData.data.version === undefined ? {} : { version: requestData.data.version }) } : {}),
        }, callSourceIdentity);
      } catch {
        observationStatus = { status: 'failed', code: 'JOURNAL_IO' };
      }
      if (error instanceof ToolRuntimeError) error.setObservationStatus(observationStatus);
      throw error;
    }
    if (result.evidence.replayed) {
      return { ...result, evidence: { ...result.evidence, observation_status: { status: 'not_collected', code: 'REPLAYED' } } };
    }
    let observationStatus: ObservationCaptureStatus;
    try {
      observationStatus = await this.captureToolObservation(trustedContext, 'tool_succeeded', now, {
        tool_id: result.tool_id,
        version: result.version,
        content_digest: result.evidence.content_digest,
        input_digest: result.evidence.input_digest,
        output_digest: result.evidence.output_digest,
      }, callSourceIdentity);
    } catch {
      observationStatus = { status: 'failed', code: 'JOURNAL_IO' };
    }
    return { ...result, evidence: { ...result.evidence, observation_status: observationStatus } };
  }

  private async captureToolObservation(
    contextInput: EvolutionContext | undefined,
    eventKind: Observation['event_kind'],
    now: string,
    metadata: Record<string, unknown>,
    callSourceIdentity: string,
  ): Promise<ObservationCaptureStatus> {
    const recorder = this.observationRecorder;
    if (recorder === undefined) return { status: 'not_collected', code: 'CONTEXT_INVALID' };
    if (contextInput === undefined || this.observationTenantId === undefined) return { status: 'not_collected', code: 'CONTEXT_INVALID' };
    let context: EvolutionContext;
    try { context = validateEvolutionContext(contextInput); }
    catch { return { status: 'not_collected', code: 'CONTEXT_INVALID' }; }
    if (context.project_id !== this.projectId || context.tenant_id !== this.observationTenantId
      || (typeof metadata.version === 'string' && metadata.version !== context.tool_version)) {
      return { status: 'not_collected', code: 'CONTEXT_MISMATCH' };
    }
    const at = Date.parse(now);
    if (!Number.isFinite(at)) return { status: 'not_collected', code: 'CONTEXT_INVALID' };
    const sourceDigest = sha256Hex(canonicalJson({ event_kind: eventKind, metadata }));
    const sourceId = `tool-${sha256Hex(canonicalJson([context.correlation_id, callSourceIdentity, eventKind, sourceDigest]))}`;
    const observation: Observation = {
      observation_id: observationIdForSource(sourceId),
      context_digest: context.context_digest,
      recorded_at: new Date(at).toISOString(),
      event_kind: eventKind,
      source_ref: { source_id: sourceId, source_digest: sourceDigest },
    };
    try { return await recorder.record({ context, observation }); }
    catch { return { status: 'failed', code: 'JOURNAL_IO' }; }
  }

  private async callCore(request: unknown, now: string): Promise<ToolCallResult> {
    const parsed = toolCallRequestSchema.safeParse(request);
    if (!parsed.success) {
      const detail = parsed.error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ');
      throw new ToolRuntimeError('TOOL_REQUEST_INVALID', `call request is invalid: ${detail}`);
    }
    const call = parsed.data as ToolCallRequest;

    // Rule 0: self-declared authorization is untrusted data and is rejected.
    if (call.caller.authorization !== undefined) {
      throw new ToolRuntimeError('TOOL_UNAUTHORIZED', 'self-declared authorization is never accepted; authority comes only from the trusted registry');
    }
    // Rule 1: project scope must match the runtime's trusted binding.
    if (call.caller.project_id !== this.projectId) {
      throw new ToolRuntimeError('TOOL_SCOPE_MISMATCH', `caller project ${call.caller.project_id} does not match runtime project ${this.projectId}`);
    }
    // Rule 2: the tool must be registered under the exact id (and version).
    let registered: RegisteredTool | undefined;
    if (call.version === undefined) {
      registered = [...this.tools.values()].find(tool => tool.asset.id === call.tool_id);
    } else {
      registered = this.tools.get(`${call.tool_id}\0${call.version}`);
    }
    if (!registered) {
      throw new ToolRuntimeError('TOOL_UNKNOWN', `no registered tool ${call.tool_id}${call.version ? `@${call.version}` : ''}`);
    }
    const { asset, inputSchema, outputSchema, dispatch } = registered;

    // Rule 3: the asset version must be active and within its effective window.
    const usability = capabilityAssetUsability(asset, now);
    if (!usability.usable) {
      throw new ToolRuntimeError('TOOL_ASSET_NOT_USABLE', `tool asset is ${usability.reason}; active reviewed version required`);
    }
    // Rule 4: pilot policy — read-only lookup only; every write-ish declaration fails closed.
    if (!isReadOnlyPolicy(asset)) {
      const denied = [
        ...asset.content.permissions.filter(permission => permission !== 'read'),
        ...asset.content.side_effects.filter(effect => effect !== 'none'),
      ];
      throw new ToolRuntimeError('TOOL_WRITE_DENIED', `tool ${asset.id}@${asset.version} is not read-only (denied: ${denied.join(', ') || 'policy violation'})`);
    }
    // Rule 5: input must satisfy the registered input contract.
    const inputErrors: string[] = [];
    checkSchema(inputSchema, call.input, '(input)', inputErrors);
    if (inputErrors.length > 0) {
      throw new ToolRuntimeError('TOOL_INPUT_INVALID', `input violates the registered contract: ${inputErrors.join('; ')}`);
    }

    const inputDigest = digest(call.input);

    // Rule 6: replay/idempotency — a known key must bind to the identical call.
    if (call.idempotency_key !== undefined) {
      const stored = this.replays.get(call.idempotency_key);
      if (stored) {
        if (stored.tool_id !== asset.id || stored.version !== asset.version || stored.input_digest !== inputDigest) {
          throw new ToolRuntimeError(
            'TOOL_REPLAY_MISMATCH',
            `idempotency key ${call.idempotency_key} was already used for a different call (${stored.tool_id}@${stored.version})`,
          );
        }
        return { ...stored.result, evidence: { ...stored.result.evidence, replayed: true } };
      }
    }

    // Rule 7: dispatch is reachable only after every check above passed.
    let output: unknown;
    try {
      output = await dispatch(call.input);
    } catch (error) {
      throw new ToolRuntimeError('TOOL_EXECUTION_FAILED', `tool ${asset.id}@${asset.version} failed: ${(error as Error).message}`);
    }

    // Rule 8: output must satisfy the registered output contract.
    const outputErrors: string[] = [];
    checkSchema(outputSchema, output, '(output)', outputErrors);
    if (outputErrors.length > 0) {
      throw new ToolRuntimeError('TOOL_OUTPUT_INVALID', `output violates the registered contract: ${outputErrors.join('; ')}`);
    }

    const result: ToolCallResult = {
      tool_id: asset.id,
      version: asset.version,
      value: output,
      evidence: {
        project_id: this.projectId,
        tool_id: asset.id,
        version: asset.version,
        content_digest: asset.content_digest,
        input_digest: inputDigest,
        output_digest: digest(output),
        permissions: [...asset.content.permissions],
        side_effects: [...asset.content.side_effects],
        replayed: false,
      },
    };

    if (call.idempotency_key !== undefined) {
      this.replays.set(call.idempotency_key, { tool_id: asset.id, version: asset.version, input_digest: inputDigest, result });
    }
    return result;
  }
}

/** Factory: a trusted runtime bound to one project scope. */
export function createToolRuntime(projectId: string, observationRecorder?: ObservationRecorder, observationTenantId?: string): ToolRuntime {
  return new ToolRuntime(projectId, observationRecorder, observationTenantId);
}
