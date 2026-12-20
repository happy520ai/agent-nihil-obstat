import { sha256Hex } from '../connect/canonical.ts';
import type { DagActivationEvidence, DagActivationInput } from './dag-activation.ts';
import type { DagActivationRunner } from './pm-adapter.ts';
import type {
  HostDispatchAck,
  HostDispatchCall,
  HostExecutionObservation,
  HostExecutionRequest,
  HostSessionAdapter,
} from './host-executor.ts';

export const LOOPFORGE_PROVIDER = 'loopforge' as const;
export const LOOPFORGE_API_SCHEMA = 'ano.loopforge-host-adapter/1' as const;

const DIGEST_PATTERN = /^[a-f0-9]{64}$/u;
const TASK_STATES = new Set(['queued', 'leased', 'running', 'success', 'failed', 'canceled']);

type JsonRecord = Record<string, unknown>;

export interface LoopForgeAdapterOptions {
  /** LoopForge control-plane origin, for example https://loopforge.example. */
  readonly baseUrl?: string;
  /** API bearer token. It is never included in task payloads or error text. */
  readonly token?: string;
  readonly provider?: string;
  /** Injected in tests; production defaults to globalThis.fetch. */
  readonly fetch?: typeof fetch;
  readonly runnerId?: string;
  /** Stable executor identity used until LoopForge exposes a runner identity. */
  readonly executorId?: string;
  readonly workspace?: string;
  readonly args?: readonly string[];
}

interface LoopForgePromptEnvelope {
  readonly schema: typeof LOOPFORGE_API_SCHEMA;
  readonly taskId: string;
  readonly planDigest: string;
  readonly sourceDigest: string;
  readonly promptDigest: string;
  readonly prompt: string;
}

interface LoopForgeBinding {
  readonly taskId: string;
  readonly planDigest: string;
  readonly sourceDigest: string;
  readonly promptDigest: string;
  readonly executorId: string;
}

export class LoopForgeAdapterError extends Error {
  readonly code:

    | 'LOOPFORGE_CONFIGURATION_MISSING'
    | 'LOOPFORGE_NETWORK_ERROR'
    | 'LOOPFORGE_HTTP_ERROR'
    | 'LOOPFORGE_RESPONSE_INVALID'
    | 'LOOPFORGE_BINDING_MISMATCH';

  constructor(
    code: LoopForgeAdapterError['code'],
    message: string,
  ) {
    super(message);
    this.name = 'LoopForgeAdapterError';
    this.code = code;
  }
}

export class LoopForgeBindingMismatchError extends LoopForgeAdapterError {
  constructor(message: string) {
    super('LOOPFORGE_BINDING_MISMATCH', `LoopForge binding mismatch: ${message}`);
    this.name = 'LoopForgeBindingMismatchError';
  }
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function digest(value: unknown): value is string {
  return typeof value === 'string' && DIGEST_PATTERN.test(value);
}

function normalizeBaseUrl(value: string | undefined): string {
  return (value ?? '').trim().replace(/\/+$/u, '');
}

function taskObject(payload: unknown): JsonRecord {
  if (!isRecord(payload)) throw new LoopForgeAdapterError('LOOPFORGE_RESPONSE_INVALID', 'LoopForge returned a non-object JSON payload');
  const nested = payload['task'];
  if (isRecord(nested)) return nested;
  return payload;
}

function taskIdOf(task: JsonRecord): string | null {
  return text(task['id']) ?? text(task['taskId']);
}

function metadataOf(task: JsonRecord): JsonRecord | null {
  const direct = task['anoBinding'];
  if (isRecord(direct)) return direct;
  const binding = task['binding'];
  if (isRecord(binding)) return binding;
  const metadata = task['metadata'];
  if (!isRecord(metadata)) return null;
  const nested = metadata['anoBinding'];
  return isRecord(nested) ? nested : metadata;
}

function assertOptionalBindingField(task: JsonRecord, field: keyof LoopForgeBinding, expected: string): void {
  const metadata = metadataOf(task);
  const value = metadata?.[field] ?? task[field];
  if (value !== undefined && value !== expected) {
    throw new LoopForgeBindingMismatchError(`${field} differs from the dispatch binding`);
  }
}

function assertRequiredBindingField(task: JsonRecord, field: keyof LoopForgeBinding, expected: string): void {
  const metadata = metadataOf(task);
  const value = metadata?.[field] ?? task[field];
  if (value === undefined) {
    throw new LoopForgeBindingMismatchError(`LoopForge task omitted ${field}`);
  }
  if (value !== expected) {
    throw new LoopForgeBindingMismatchError(`${field} differs from the dispatch binding`);
  }
}

function encodePromptEnvelope(binding: Omit<LoopForgePromptEnvelope, 'schema'>): string {
  const header = JSON.stringify({ schema: LOOPFORGE_API_SCHEMA, ...binding });
  return `ANO_BINDING_V1 ${header}\n${binding.prompt}`;
}

function readPromptEnvelope(value: unknown): LoopForgePromptEnvelope | null {
  if (typeof value !== 'string') return null;
  const newline = value.indexOf('\n');
  if (newline < 0) return null;
  const header = value.slice(0, newline);
  if (!header.startsWith('ANO_BINDING_V1 ')) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(header.slice('ANO_BINDING_V1 '.length)); } catch { return null; }
  if (!isRecord(parsed) || parsed['schema'] !== LOOPFORGE_API_SCHEMA || typeof parsed['taskId'] !== 'string'
      || !digest(parsed['planDigest']) || !digest(parsed['sourceDigest']) || !digest(parsed['promptDigest'])) return null;
  const prompt = value.slice(newline + 1);
  if (sha256Hex(prompt) !== parsed['promptDigest']) return null;
  return { schema: LOOPFORGE_API_SCHEMA, taskId: parsed['taskId'], planDigest: parsed['planDigest'], sourceDigest: parsed['sourceDigest'], promptDigest: parsed['promptDigest'], prompt };
}

function assertTaskBinding(task: JsonRecord, binding: LoopForgeBinding, requirePrompt: boolean, requireDigests: boolean): void {
  const returnedPrompt = task['prompt'];
  if (returnedPrompt === undefined) {
    if (requirePrompt) throw new LoopForgeBindingMismatchError('LoopForge task omitted the bound prompt');
  } else {
    const envelope = readPromptEnvelope(returnedPrompt);
    if (envelope === null || envelope.taskId !== binding.taskId || envelope.planDigest !== binding.planDigest
        || envelope.sourceDigest !== binding.sourceDigest || envelope.promptDigest !== binding.promptDigest) {
      throw new LoopForgeBindingMismatchError('LoopForge task prompt envelope does not match the dispatch binding');
    }
  }
  assertOptionalBindingField(task, 'taskId', binding.taskId);
  if (requireDigests) {
    assertOptionalBindingField(task, 'planDigest', binding.planDigest);
    assertOptionalBindingField(task, 'sourceDigest', binding.sourceDigest);
  }
  assertOptionalBindingField(task, 'promptDigest', binding.promptDigest);
}

function stateOf(task: JsonRecord): HostExecutionObservation['state'] {
  const status = text(task['status']);
  if (status === null || !TASK_STATES.has(status)) {
    throw new LoopForgeAdapterError('LOOPFORGE_RESPONSE_INVALID', 'LoopForge task has no supported status');
  }
  switch (status) {
    case 'queued':
    case 'leased':
    case 'running':
      return 'running';
    case 'success':
      return 'succeeded';
    case 'failed':
      return 'failed';
    case 'canceled':
      return 'cancelled';
    default:
      throw new LoopForgeAdapterError('LOOPFORGE_RESPONSE_INVALID', 'LoopForge task has no supported status');
  }
}

function detailOf(task: JsonRecord): string | undefined {
  const result = text(task['result']);
  const error = text(task['error']);
  if (error !== null) return error;
  return result ?? undefined;
}

function httpErrorDetail(status: number, statusText: string): string {
  const suffix = statusText.trim() === '' ? '' : ` ${statusText.trim()}`;
  return `LoopForge API returned HTTP ${status}${suffix}`;
}

/**
 * HostSessionAdapter for LoopForge's management task API. The adapter does not
 * claim, start, poll, approve, or retry a task on its own: those are explicit
 * operations owned by LoopForge or the ANO controller.
 */
export class LoopForgeHostSessionAdapter implements HostSessionAdapter {
  readonly provider: string;
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly runnerId: string | undefined;
  private readonly configuredExecutorId: string;
  private readonly workspace: string | undefined;
  private readonly args: readonly string[] | undefined;
  private readonly bindings = new Map<string, LoopForgeBinding>();

  constructor(options: LoopForgeAdapterOptions = {}) {
    this.provider = text(options.provider) ?? LOOPFORGE_PROVIDER;
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.token = (options.token ?? '').trim();
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.runnerId = text(options.runnerId) ?? undefined;
    this.configuredExecutorId = text(options.executorId)
      ?? (this.runnerId === undefined ? 'loopforge-host' : `loopforge-runner:${this.runnerId}`);
    this.workspace = text(options.workspace) ?? undefined;
    this.args = options.args === undefined ? undefined : [...options.args];
  }

  async dispatch(call: HostDispatchCall): Promise<HostDispatchAck> {
    this.ensureConfigured();
    if (call.schema !== 'ano.host-dispatch-call/1') {
      throw new LoopForgeAdapterError('LOOPFORGE_RESPONSE_INVALID', 'unsupported HostDispatchCall schema');
    }
    if (!digest(call.planDigest) || !digest(call.sourceDigest) || !digest(call.promptDigest)) {
      throw new LoopForgeBindingMismatchError('dispatch call is missing a valid digest binding');
    }
    if (sha256Hex(call.prompt) !== call.promptDigest) {
      throw new LoopForgeBindingMismatchError('dispatch prompt does not match promptDigest');
    }
    if (call.taskId.trim() === '') throw new LoopForgeAdapterError('LOOPFORGE_RESPONSE_INVALID', 'dispatch taskId is empty');

    const prompt = encodePromptEnvelope({
      taskId: call.taskId,
      planDigest: call.planDigest,
      sourceDigest: call.sourceDigest,
      promptDigest: call.promptDigest,
      prompt: call.prompt,
    });
    const payload: JsonRecord = {
      provider: this.provider,
      // LoopForge RunnerTask has no persisted metadata field. Keep the
      // structured ANO binding in a durable prompt envelope; the enclosed task
      // text remains untrusted and is not interpreted by this adapter.
      prompt,
      maxAttempts: 1,
      idempotencyKey: call.idempotencyKey,
    };
    if (this.workspace !== undefined) payload['workspace'] = this.workspace;
    if (this.runnerId !== undefined) payload['runnerId'] = this.runnerId;
    if (this.args !== undefined) payload['args'] = [...this.args];

    const response = await this.request('/api/runners/tasks', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const task = taskObject(response);
    const executionId = taskIdOf(task);
    if (executionId === null) throw new LoopForgeAdapterError('LOOPFORGE_RESPONSE_INVALID', 'created LoopForge task has no id');
    const binding: LoopForgeBinding = {
      taskId: call.taskId,
      planDigest: call.planDigest,
      sourceDigest: call.sourceDigest,
      promptDigest: call.promptDigest,
      executorId: this.configuredExecutorId,
    };
    assertTaskBinding(task, binding, true, true);
    const returnedRunner = text(task['runnerId']);
    if (this.runnerId !== undefined && returnedRunner !== null && returnedRunner !== this.runnerId) {
      throw new LoopForgeBindingMismatchError('created task is targeted at a different runner');
    }
    this.bindings.set(executionId, binding);
    return { executionId, executorId: binding.executorId };
  }

  async observe(executionId: string): Promise<HostExecutionObservation> {
    this.ensureConfigured();
    const binding = this.bindings.get(executionId);
    if (binding === undefined) throw new LoopForgeBindingMismatchError(`no local receipt binding exists for ${executionId}`);
    const response = await this.request(`/api/runners/tasks/${encodeURIComponent(executionId)}`, { method: 'GET' });
    const task = taskObject(response);
    const returnedId = taskIdOf(task);
    if (returnedId !== executionId) throw new LoopForgeBindingMismatchError('observation names a different LoopForge task');
    assertTaskBinding(task, binding, true, true);
    const observation: HostExecutionObservation = {
      executionId,
      state: stateOf(task),
      executorId: binding.executorId,
      planDigest: binding.planDigest,
      sourceDigest: binding.sourceDigest,
    };
    const detail = detailOf(task);
    return detail === undefined ? observation : { ...observation, detail };
  }

  async cancel(executionId: string, reason: string): Promise<void> {
    this.ensureConfigured();
    if (executionId.trim() === '') throw new LoopForgeBindingMismatchError('cannot cancel an empty execution id');
    if (!this.bindings.has(executionId)) {
      throw new LoopForgeBindingMismatchError(`no local receipt binding exists for ${executionId}`);
    }
    await this.request(`/api/runners/tasks/${encodeURIComponent(executionId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ reason: reason.slice(0, 4000) }),
    });
  }

  private ensureConfigured(): void {
    if (this.baseUrl === '' || this.token === '') {
      throw new LoopForgeAdapterError('LOOPFORGE_CONFIGURATION_MISSING', 'LoopForge baseUrl and bearer token are required; refusing the host call');
    }
    let url: URL;
    try {
      url = new URL(this.baseUrl);
    } catch {
      throw new LoopForgeAdapterError('LOOPFORGE_CONFIGURATION_MISSING', 'LoopForge baseUrl must be a valid HTTPS URL; refusing the host call');
    }
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
      throw new LoopForgeAdapterError('LOOPFORGE_CONFIGURATION_MISSING', 'LoopForge baseUrl must use HTTPS without embedded credentials; refusing the host call');
    }
    if (typeof this.fetchImpl !== 'function') {
      throw new LoopForgeAdapterError('LOOPFORGE_CONFIGURATION_MISSING', 'fetch is unavailable; refusing the host call');
    }
  }

  private async request(path: string, init: { readonly method: 'GET' | 'POST'; readonly body?: string }): Promise<unknown> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${this.token}`,
    };
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: init.method,
        headers,
        ...(init.body === undefined ? {} : { body: init.body }),
      });
    } catch (error) {
      throw new LoopForgeAdapterError('LOOPFORGE_NETWORK_ERROR', `LoopForge request failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) throw new LoopForgeAdapterError('LOOPFORGE_HTTP_ERROR', httpErrorDetail(response.status, response.statusText));
    if (response.status === 204) return null;
    const raw = await response.text();
    if (raw.trim() === '') return {};
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      throw new LoopForgeAdapterError('LOOPFORGE_RESPONSE_INVALID', 'LoopForge returned invalid JSON');
    }
  }
}

export type LoopForgeDagActivationRequestFactory =
  | HostExecutionRequest
  | ((input: DagActivationInput, decision: DagActivationEvidence) => HostExecutionRequest);

/**
 * Explicit-only activation runner. It performs exactly one caller-supplied
 * dispatch after runDagActivation has produced an activate decision; it never
 * turns a hold into a dispatch and never auto-observes, retries, or approves.
 */
export class LoopForgeDagActivationRunner implements DagActivationRunner {
  private readonly adapter: HostSessionAdapter;
  private readonly requestFactory: LoopForgeDagActivationRequestFactory;

  constructor(adapter: HostSessionAdapter, requestFactory: LoopForgeDagActivationRequestFactory) {
    this.adapter = adapter;
    this.requestFactory = requestFactory;
  }

  async activate(input: DagActivationInput, decision: DagActivationEvidence): Promise<{ ok: boolean; detail: string }> {
    if (decision.decision.verdict !== 'activate') {
      return { ok: false, detail: 'Activation was not explicitly approved by the DAG decision; no host call was made' };
    }
    try {
      const request = typeof this.requestFactory === 'function'
        ? this.requestFactory(input, decision)
        : this.requestFactory;
      const ack = await this.adapter.dispatch({
        schema: 'ano.host-dispatch-call/1',
        taskId: request.taskId,
        attempt: 1,
        leaseId: 'explicit-dag-activation',
        idempotencyKey: `dag-activation:${decision.decisionId}`,
        planDigest: request.planDigest,
        sourceDigest: request.sourceDigest,
        prompt: request.prompt,
        promptDigest: sha256Hex(request.prompt),
        tokens: request.tokens,
        timeoutMs: request.timeoutMs,
        permissions: request.permissions,
      });
      return { ok: true, detail: `Explicitly dispatched LoopForge execution ${ack.executionId}; observation and acceptance remain separate calls` };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }
}

export function createLoopForgeDagActivationRunner(
  adapter: HostSessionAdapter,
  requestFactory: LoopForgeDagActivationRequestFactory,
): DagActivationRunner {
  return new LoopForgeDagActivationRunner(adapter, requestFactory);
}
