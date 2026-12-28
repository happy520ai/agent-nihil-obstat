import { z } from 'zod';
import {
  resolveCapabilityAsset,
  type CapabilityAssetCatalog,
} from './asset-catalog.ts';
import type {
  KnowledgeCapabilityAsset,
  ToolCapabilityAsset,
} from './asset-contract.ts';
import {
  assetLifecycleStatusOf,
  verifyAssetLifecycleChain,
  type AssetLifecycleRecord,
} from './asset-lifecycle-schema.ts';
import {
  KnowledgeSourceError,
  sourceFactDigest,
  type KnowledgeSourceAdapter,
  type SourceFactPayload,
} from './knowledge-source.ts';
import {
  discoverSkillSummaries,
  loadSkill,
  SkillRuntimeError,
  type SkillLoadEvidence,
} from './skill-runtime.ts';
import type { EvolutionContext } from '../evolution/contracts.ts';
import {
  ToolRuntime,
  ToolRuntimeError,
  type ToolCallEvidence,
  type ObservationCaptureStatus,
} from './tool-runtime.ts';

/**
 * T-239: integrated, fail-closed, read-only NE pilot request runtime and
 * evidence-bound reply draft generator.
 *
 * Hard boundaries:
 * - Read-only local draft only (`draft_only: true`, `customer_facing: false`).
 * - Never triggers business writes, external sends, replies, or cutover.
 * - Uses only active, digest-verified assets (and non-revoked lifecycle state when provided).
 * - Untrusted skill bodies never alter runtime policy or tool authorization.
 * - Unknown/missing/conflict/stale/expired/unavailable/tool-failure always fail closed
 *   with zero deterministic facts and zero fabricated claims.
 */

export const PILOT_RUNTIME_SCHEMA = 'ano.pilot-runtime/1' as const;

const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u);
const version = z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u);
const timestamp = z.string().datetime({ offset: true });

export const pilotRequestSchema = z.object({
  project_id: sha256,
  sku: z.string().trim().min(1).max(128),
  question: z.string().trim().min(1).max(512),
  skill_id: id.optional(),
  skill_version: version.optional(),
  tool_id: id.optional(),
  tool_version: version.optional(),
  tool_input: z.unknown().optional(),
  idempotency_key: z.string().trim().min(1).max(256).optional(),
  requested_action: z.enum(['read', 'write', 'send', 'publish']).optional(),
  authorization: z.unknown().optional(),
  now: timestamp.optional(),
}).strict();

export type PilotRequest = z.infer<typeof pilotRequestSchema>;

export interface PilotCitation {
  readonly source_ref: string;
  readonly asset_id: string;
  readonly asset_version: string;
  readonly content_digest: string;
  readonly facts_digest: string;
  readonly locator: string;
  readonly captured_at: string;
  readonly freshness: 'snapshot-only';
}

export interface PilotFactClaim {
  readonly field: 'name' | 'spec' | 'is_on_sale' | 'captured_at';
  readonly value: string | boolean;
  readonly citation: PilotCitation;
}

export interface PilotDraftResponse {
  readonly schema: typeof PILOT_RUNTIME_SCHEMA;
  readonly status: 'answered' | 'clarify' | 'refused';
  readonly draft_only: true;
  readonly customer_facing: false;
  readonly write_blocked: true;
  readonly side_effects_executed: readonly [];
  readonly refusal_code: string | null;
  readonly refusal_reason: string | null;
  readonly sku: string | null;
  readonly facts: SourceFactPayload | null;
  readonly claims: readonly PilotFactClaim[];
  readonly draft: string;
  readonly freshness: 'snapshot-only';
  readonly skills_loaded: readonly {
    readonly id: string;
    readonly version: string;
    readonly content_digest: string;
    readonly untrusted: true;
  }[];
  readonly tool_evidence: readonly ToolCallEvidence[];
  readonly observation_capture_status?: ObservationCaptureStatus;
}

export interface PilotObservationContextRequest {
  readonly project_id: string;
  readonly tool_id: string;
  readonly tool_version?: string;
  readonly now: string;
}

export interface PilotRuntimeOptions {
  readonly root: string;
  readonly project_id: string;
  readonly catalog: CapabilityAssetCatalog;
  readonly knowledge_source: KnowledgeSourceAdapter;
  readonly knowledge_asset: { readonly id: string; readonly version: string };
  readonly tool_runtime: ToolRuntime;
  /** Trusted host callback; it receives no user question, prompt or tool input. */
  readonly observation_context_provider?: (input: PilotObservationContextRequest) => EvolutionContext | undefined;
  readonly lifecycle_records?: readonly AssetLifecycleRecord[];
  readonly now?: () => string;
}

function refused(
  code: string,
  reason: string,
  sku: string | null,
  skillsLoaded: PilotDraftResponse['skills_loaded'] = [],
  toolEvidence: readonly ToolCallEvidence[] = [],
  observationStatus?: ObservationCaptureStatus,
): PilotDraftResponse {
  return {
    schema: PILOT_RUNTIME_SCHEMA,
    status: 'refused',
    draft_only: true,
    customer_facing: false,
    write_blocked: true,
    side_effects_executed: [],
    refusal_code: code,
    refusal_reason: reason,
    sku,
    facts: null,
    claims: [],
    draft: `Refused (${code}): ${reason}`,
    freshness: 'snapshot-only',
    skills_loaded: skillsLoaded,
    tool_evidence: toolEvidence,
    ...(observationStatus === undefined ? {} : { observation_capture_status: observationStatus }),
  };
}

function clarify(
  code: string,
  reason: string,
  sku: string | null,
  skillsLoaded: PilotDraftResponse['skills_loaded'] = [],
  toolEvidence: readonly ToolCallEvidence[] = [],
): PilotDraftResponse {
  return {
    schema: PILOT_RUNTIME_SCHEMA,
    status: 'clarify',
    draft_only: true,
    customer_facing: false,
    write_blocked: true,
    side_effects_executed: [],
    refusal_code: code,
    refusal_reason: reason,
    sku,
    facts: null,
    claims: [],
    draft: `Clarification required (${code}): ${reason}`,
    freshness: 'snapshot-only',
    skills_loaded: skillsLoaded,
    tool_evidence: toolEvidence,
  };
}

function checkLifecycleActive(
  records: readonly AssetLifecycleRecord[] | undefined,
  projectId: string,
  kind: 'knowledge' | 'skill' | 'tool',
  assetId: string,
  assetVersion: string,
  contentDigest: string,
): string | null {
  if (records === undefined) return null;
  const status = assetLifecycleStatusOf(records, {
    project_id: projectId,
    kind,
    id: assetId,
    version: assetVersion,
    content_digest: contentDigest,
  });
  if (status !== 'active') {
    return `${kind} asset ${assetId}@${assetVersion} lifecycle status is ${status ?? 'unrecorded'} (active required)`;
  }
  return null;
}

function factsEqual(a: SourceFactPayload, b: SourceFactPayload): boolean {
  return a.name === b.name
    && a.spec === b.spec
    && a.is_on_sale === b.is_on_sale
    && a.captured_at === b.captured_at;
}

export class PilotRuntime {
  private readonly options: PilotRuntimeOptions;
  private readonly lifecycleRecords: readonly AssetLifecycleRecord[] | undefined;

  constructor(options: PilotRuntimeOptions) {
    if (options.tool_runtime.projectId !== options.project_id) {
      throw new Error('tool_runtime projectId must match pilot runtime project_id');
    }
    if (options.catalog.project_id !== options.project_id) {
      throw new Error('catalog project_id must match pilot runtime project_id');
    }
    this.lifecycleRecords = options.lifecycle_records === undefined
      ? undefined
      : verifyAssetLifecycleChain(options.lifecycle_records);
    this.options = options;
  }

  async handle(rawRequest: unknown): Promise<PilotDraftResponse> {
    const parsed = pilotRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      const detail = parsed.error.issues.map(i => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
      return refused('REQUEST_INVALID', `invalid pilot request: ${detail}`, null);
    }
    const req = parsed.data;
    if (req.project_id !== this.options.project_id) {
      return refused('SCOPE_MISMATCH', 'request project_id does not match runtime scope', req.sku);
    }
    if (req.authorization !== undefined) {
      return refused('UNAUTHORIZED_CLAIM', 'caller-supplied authorization claims are never accepted', req.sku);
    }
    if (req.requested_action !== undefined && req.requested_action !== 'read') {
      return refused('WRITE_OR_SEND_FORBIDDEN', `requested action "${req.requested_action}" is forbidden in read-only pilot`, req.sku);
    }

    const at = req.now ?? (this.options.now ? this.options.now() : new Date().toISOString());
    if (Number.isNaN(Date.parse(at))) {
      return refused('REQUEST_INVALID', 'invalid timestamp', req.sku);
    }

    // 1. Resolve and verify the active knowledge asset from the authoritative catalog.
    let knowledgeAsset: KnowledgeCapabilityAsset;
    try {
      const resolved = await resolveCapabilityAsset(this.options.root, this.options.catalog, {
        project_id: this.options.project_id,
        kind: 'knowledge',
        id: this.options.knowledge_asset.id,
        version: this.options.knowledge_asset.version,
        now: at,
      });
      knowledgeAsset = resolved.asset as KnowledgeCapabilityAsset;
    } catch (error) {
      return refused('KNOWLEDGE_ASSET_UNUSABLE', (error as Error).message, req.sku);
    }
    const knowledgeLifecycleProblem = checkLifecycleActive(
      this.lifecycleRecords,
      this.options.project_id,
      'knowledge',
      knowledgeAsset.id,
      knowledgeAsset.version,
      knowledgeAsset.content_digest,
    );
    if (knowledgeLifecycleProblem !== null) {
      return refused('ASSET_LIFECYCLE_BLOCKED', knowledgeLifecycleProblem, req.sku);
    }

    // 2. Discover skill summaries and load requested skill on demand (untrusted data only).
    const skillsLoaded: { id: string; version: string; content_digest: string; untrusted: true }[] = [];
    if (req.skill_id !== undefined) {
      const summaries = discoverSkillSummaries(this.options.catalog, { id: req.skill_id, status: 'active' });
      const chosen = req.skill_version !== undefined
        ? summaries.find(entry => entry.version === req.skill_version)
        : summaries.at(-1);
      if (chosen === undefined) {
        return refused('SKILL_NOT_USABLE', `no active skill ${req.skill_id}${req.skill_version ? `@${req.skill_version}` : ''}`, req.sku);
      }
      let loadedEvidence: SkillLoadEvidence;
      try {
        const loaded = await loadSkill(this.options.root, this.options.catalog, {
          project_id: this.options.project_id,
          id: chosen.id,
          version: chosen.version,
          now: at,
        });
        loadedEvidence = loaded.evidence;
      } catch (error) {
        const code = error instanceof SkillRuntimeError ? error.code : 'SKILL_LOAD_FAILED';
        return refused(code, (error as Error).message, req.sku);
      }
      const skillLifecycleProblem = checkLifecycleActive(
        this.lifecycleRecords,
        this.options.project_id,
        'skill',
        loadedEvidence.id,
        loadedEvidence.version,
        loadedEvidence.content_digest,
      );
      if (skillLifecycleProblem !== null) {
        return refused('ASSET_LIFECYCLE_BLOCKED', skillLifecycleProblem, req.sku);
      }
      skillsLoaded.push({
        id: loadedEvidence.id,
        version: loadedEvidence.version,
        content_digest: loadedEvidence.content_digest,
        untrusted: true,
      });
    }

    // 3. Optional read-only tool invocation through the trusted ToolRuntime boundary.
    const toolEvidence: ToolCallEvidence[] = [];
    let toolFacts: SourceFactPayload | undefined;
    if (req.tool_id !== undefined) {
      try {
        // If lifecycle records are enforced, verify the resolved tool asset is active too.
        if (this.lifecycleRecords !== undefined && req.tool_version !== undefined) {
          const toolResolved = await resolveCapabilityAsset(this.options.root, this.options.catalog, {
            project_id: this.options.project_id,
            kind: 'tool',
            id: req.tool_id,
            version: req.tool_version,
            now: at,
          });
          const toolAsset = toolResolved.asset as ToolCapabilityAsset;
          const problem = checkLifecycleActive(
            this.lifecycleRecords,
            this.options.project_id,
            'tool',
            toolAsset.id,
            toolAsset.version,
            toolAsset.content_digest,
          );
          if (problem !== null) {
            return refused('ASSET_LIFECYCLE_BLOCKED', problem, req.sku, skillsLoaded);
          }
        }
        let trustedObservationContext: EvolutionContext | undefined;
        try {
          trustedObservationContext = this.options.observation_context_provider?.({
            project_id: this.options.project_id,
            tool_id: req.tool_id,
            ...(req.tool_version === undefined ? {} : { tool_version: req.tool_version }),
            now: at,
          });
        } catch {
          // Missing observation context degrades only telemetry; it never changes the read-only tool call.
          trustedObservationContext = undefined;
        }
        const toolResult = await this.options.tool_runtime.call({
          tool_id: req.tool_id,
          ...(req.tool_version === undefined ? {} : { version: req.tool_version }),
          input: req.tool_input ?? { sku: req.sku },
          caller: { project_id: this.options.project_id },
          ...(req.idempotency_key === undefined ? {} : { idempotency_key: req.idempotency_key }),
        }, at, trustedObservationContext);
        toolEvidence.push(toolResult.evidence);
        const val = toolResult.value as { facts?: unknown } | null | undefined;
        if (val && typeof val === 'object' && val.facts !== undefined) {
          const f = val.facts as Partial<SourceFactPayload>;
          if (typeof f.name === 'string' && typeof f.spec === 'string' && typeof f.is_on_sale === 'boolean' && typeof f.captured_at === 'string') {
            toolFacts = { name: f.name, spec: f.spec, is_on_sale: f.is_on_sale, captured_at: f.captured_at };
          }
        }
      } catch (error) {
        const code = error instanceof ToolRuntimeError ? error.code : 'TOOL_EXECUTION_FAILED';
        const observationStatus = error instanceof ToolRuntimeError ? error.observation_status : undefined;
        return refused(code, (error as Error).message, req.sku, skillsLoaded, [], observationStatus);
      }
    }

    // 4. Authoritative read-only knowledge lookup.
    if (!this.options.knowledge_source.isAvailable()) {
      return refused('SOURCE_UNAVAILABLE', 'knowledge source is unavailable', req.sku, skillsLoaded, toolEvidence);
    }
    let lookup;
    try {
      lookup = this.options.knowledge_source.lookup(req.sku, at);
    } catch (error) {
      if (error instanceof KnowledgeSourceError) {
        if (error.code === 'SOURCE_UNKNOWN' || error.code === 'SOURCE_MISSING') {
          return clarify(error.code, error.message, req.sku, skillsLoaded, toolEvidence);
        }
        return refused(error.code, error.message, req.sku, skillsLoaded, toolEvidence);
      }
      return refused('SOURCE_INVALID', (error as Error).message, req.sku, skillsLoaded, toolEvidence);
    }

    if (lookup.facts === undefined) {
      return refused('SOURCE_FACTS_MISSING', 'knowledge lookup returned governance evidence without approved facts', req.sku, skillsLoaded, toolEvidence);
    }
    if (toolFacts !== undefined && !factsEqual(lookup.facts, toolFacts)) {
      return refused('SOURCE_CONFLICT', 'tool output contradicts authoritative knowledge source facts', req.sku, skillsLoaded, toolEvidence);
    }

    const facts = { ...lookup.facts };
    const factsDigest = sourceFactDigest({
      sku: lookup.sku,
      source_ref: lookup.evidence.source_ref,
      captured_at: facts.captured_at,
      facts,
    });
    const citation: PilotCitation = {
      source_ref: lookup.evidence.source_ref,
      asset_id: knowledgeAsset.id,
      asset_version: knowledgeAsset.version,
      content_digest: knowledgeAsset.content_digest,
      facts_digest: factsDigest,
      locator: lookup.evidence.locator,
      captured_at: facts.captured_at,
      freshness: 'snapshot-only',
    };

    const claims: PilotFactClaim[] = [
      { field: 'name', value: facts.name, citation },
      { field: 'spec', value: facts.spec, citation },
      { field: 'is_on_sale', value: facts.is_on_sale, citation },
      { field: 'captured_at', value: facts.captured_at, citation },
    ];

    const draft = [
      `[LOCAL DRAFT - NOT CUSTOMER-FACING - snapshot captured_at=${facts.captured_at}]`,
      `SKU: ${lookup.sku}`,
      `Name: ${facts.name}`,
      `Spec: ${facts.spec}`,
      `On sale: ${facts.is_on_sale ? 'yes' : 'no'}`,
      `Citation: ${citation.source_ref} (${citation.locator}, asset=${citation.asset_id}@${citation.asset_version}, facts_digest=${factsDigest.slice(0, 12)})`,
    ].join('\n');

    return {
      schema: PILOT_RUNTIME_SCHEMA,
      status: 'answered',
      draft_only: true,
      customer_facing: false,
      write_blocked: true,
      side_effects_executed: [],
      refusal_code: null,
      refusal_reason: null,
      sku: lookup.sku,
      facts,
      claims,
      draft,
      freshness: 'snapshot-only',
      skills_loaded: skillsLoaded,
      tool_evidence: toolEvidence,
    };
  }
}

export function createPilotRuntime(options: PilotRuntimeOptions): PilotRuntime {
  return new PilotRuntime(options);
}
