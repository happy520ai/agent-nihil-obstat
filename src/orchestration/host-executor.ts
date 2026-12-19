import { canonicalJson, sha256Hex } from '../connect/canonical.ts';
import { ResourcePolicy, type ResourceLimits, type ResourceState } from './resource-policy.ts';

/**
 * T-219 / M29: fail-closed host execution adapter contract.
 *
 * The module never wraps host-internal session tools as if they were a public
 * API. An adapter is usable only when a caller supplies a capability record
 * backed by official documentation or a runtime probe, including the
 * authorization scope. With no such record, dispatch refuses before invoking
 * any adapter and reports a stable blocker. The executor owns bounded resource
 * accounting, idempotency, leases, timeout handling and independent acceptance;
 * it never creates a host session itself and never approves a permission.
 */

export const HOST_EXECUTOR_SCHEMA = 'ano.host-executor/1' as const;
export const HOST_CAPABILITY_SCHEMA = 'ano.host-capability/1' as const;
export const HOST_DISPATCH_CALL_SCHEMA = 'ano.host-dispatch-call/1' as const;
export const HOST_RECEIPT_SCHEMA = 'ano.host-execution-receipt/1' as const;

const DIGEST_PATTERN = /^[a-f0-9]{64}$/u;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const MAX_PROMPT = 200_000;
const MAX_PERMISSIONS = 64;
const MAX_PERMISSION_LENGTH = 128;
const MAX_DETAIL = 4_000;
const verifiedCapabilities = new WeakSet<object>();

export type HostCapabilityBlockerCode =
  | 'HOST_API_UNAVAILABLE'
  | 'HOST_API_INCOMPLETE'
  | 'HOST_API_EVIDENCE_WEAK'
  | 'HOST_CAPABILITY_UNVERIFIED'
  | 'HOST_ADAPTER_MISMATCH'
  | 'HOST_ADAPTER_MISSING';

export interface HostCapabilityBlocker {
  readonly code: HostCapabilityBlockerCode;
  readonly detail: string;
}

export interface HostApiEvidence {
  /** Official documentation or a runtime probe performed by the caller. */
  readonly kind: 'official-docs' | 'runtime-probe';
  /** Stable reference: an https URL, command transcript id or artifact path. */
  readonly reference: string;
  /** ISO-8601 timestamp when the evidence was observed. */
  readonly observedAt: string;
}

/**
 * A capability declaration is not a boolean flag: every operation and the
 * authorization scope must be named, and evidence must identify where the
 * capability was observed. `hostDispatchAvailable` alone is not accepted.
 */
export interface HostApiCapability {
  readonly provider: string;
  readonly createSession: boolean;
  readonly dispatchSession: boolean;
  readonly observeSession: boolean;
  readonly cancelSession: boolean;
  readonly permissionBridge: boolean;
  readonly authorizationScope: string;
  readonly evidence: HostApiEvidence;
}

export interface HostCapability {
  readonly schema: typeof HOST_CAPABILITY_SCHEMA;
  readonly supported: boolean;
  readonly provider: string | null;
  readonly authorizationScope: string | null;
  readonly evidence: HostApiEvidence | null;
  readonly blockers: readonly HostCapabilityBlocker[];
}

/** Trusted host integration must independently verify the cited API evidence. */
export type HostCapabilityEvidenceVerifier = (input: {
  readonly provider: string;
  readonly authorizationScope: string;
  readonly evidence: HostApiEvidence;
}) => boolean;

export interface HostDispatchCall {
  readonly schema: typeof HOST_DISPATCH_CALL_SCHEMA;
  readonly taskId: string;
  readonly attempt: number;
  readonly leaseId: string;
  readonly idempotencyKey: string;
  readonly planDigest: string;
  readonly sourceDigest: string;
  readonly prompt: string;
  readonly promptDigest: string;
  readonly tokens: number;
  readonly timeoutMs: number;
  readonly permissions: readonly string[];
}

export interface HostDispatchAck {
  readonly executionId: string;
  /** Identity of the process that actually runs the task. */
  readonly executorId: string;
}

export interface HostSessionAdapter {
  readonly provider: string;
  dispatch(call: HostDispatchCall): Promise<HostDispatchAck>;
  observe(executionId: string): Promise<HostExecutionObservation>;
  cancel?(executionId: string, reason: string): Promise<void>;
}

export type HostExecutionState = 'running' | 'succeeded' | 'failed' | 'crashed' | 'timed_out' | 'cancelled';

export interface HostExecutionObservation {
  readonly executionId: string;
  readonly state: HostExecutionState;
  readonly executorId: string;
  readonly planDigest: string;
  readonly sourceDigest: string;
  readonly tokensUsed?: number;
  readonly permissionViolation?: string;
  readonly detail?: string;
}

export interface HostExecutionReceipt {
  readonly schema: typeof HOST_RECEIPT_SCHEMA;
  readonly taskId: string;
  readonly attempt: number;
  readonly executionId: string;
  readonly executorId: string;
  readonly leaseId: string;
  readonly idempotencyKey: string;
  readonly planDigest: string;
  readonly sourceDigest: string;
  readonly promptDigest: string;
  readonly dispatchedAt: string;
  readonly timeoutMs: number;
}

export interface HostExecutionRequest {
  readonly taskId: string;
  readonly planDigest: string;
  readonly sourceDigest: string;
  /** Untrusted task text; only its digest is bound to the receipt. */
  readonly prompt: string;
  readonly tokens: number;
  readonly timeoutMs: number;
  /** Permissions the task asks the host to grant. */
  readonly permissions: readonly string[];
  /** Permissions the caller is authorized to request. */
  readonly allowedPermissions: readonly string[];
}

export type HostExecutionBlockCode =
  | HostCapabilityBlockerCode
  | 'INVALID_REQUEST'
  | 'PERMISSION_OVERREACH'
  | 'LEASE_HELD'
  | 'LEASE_EXPIRED'
  | 'TASK_ALREADY_ACCEPTED'
  | 'RESOURCE_BUDGET_EXHAUSTED'
  | 'RESOURCE_QUEUE_FULL'
  | 'DISPATCH_FAILED'
  | 'EXECUTION_NOT_FOUND'
  | 'STALE_LEASE'
  | 'OBSERVATION_FAILED'
  | 'EXECUTION_BINDING_MISMATCH'
  | 'RECOVERY_UNSAFE'
  | 'VERIFIER_NOT_INDEPENDENT'
  | 'ACCEPTANCE_VERIFIER_UNAVAILABLE'
  | 'REPORT_STALE'
  | 'ACCEPTANCE_INVALID';

export interface HostExecutionBlocked {
  readonly status: 'blocked';
  readonly code: HostExecutionBlockCode;
  readonly detail: string;
}

export type HostDispatchResult =
  | {
      readonly status: 'dispatched';
      readonly duplicate: boolean;
      readonly receipt: HostExecutionReceipt;
    }
  | {
      readonly status: 'queued';
      readonly code: 'RESOURCE_QUEUED';
      readonly detail: string;
      readonly position: number;
    }
  | HostExecutionBlocked
  | {
      readonly status: 'failed';
      readonly code: 'DISPATCH_FAILED';
      readonly detail: string;
    };

export type HostObserveResult =
  | {
      readonly status: 'observed';
      readonly observation: HostExecutionObservation;
      readonly accepted: boolean;
    }
  | HostExecutionBlocked;

export interface HostAcceptance {
  /** Evidence id emitted by the independent verifier. */
  readonly evidenceId: string;
  /** Must differ from the executor identity in the observation. */
  readonly verifierId: string;
  /** Fresh report digest bound by the controller. */
  readonly reportDigest: string;
  readonly reportCreatedAt: string;
  /** Independent JSON report artifact checked by the acceptance verifier. */
  readonly reportReference?: string;
  readonly sourceDigest: string;
  readonly planDigest: string;
}

/** Trusted controller verifies the evidence record and the verifier identity. */
export type HostAcceptanceVerifier = (input: {
  readonly receipt: HostExecutionReceipt;
  readonly observation: HostExecutionObservation;
  readonly acceptance: HostAcceptance;
}) => boolean;

export type HostAcceptResult =
  | {
      readonly status: 'accepted';
      readonly taskId: string;
      readonly executionId: string;
      readonly evidenceId: string;
    }
  | HostExecutionBlocked;

export type HostRecoverResult =
  | {
      readonly status: 'recovered';
      readonly taskId: string;
      readonly nextAttempt: number;
      readonly reason: string;
    }
  | HostExecutionBlocked;

export interface HostExecutorOptions {
  readonly capability: HostCapability;
  readonly adapter?: HostSessionAdapter | null;
  readonly limits?: Partial<ResourceLimits>;
  readonly now?: () => number;
  readonly leaseTtlMs?: number;
  readonly maxReportAgeMs?: number;
  readonly verifyAcceptance?: HostAcceptanceVerifier | null;
}

interface LeaseState {
  readonly leaseId: string;
  readonly reservationId: string;
  readonly taskId: string;
  readonly attempt: number;
  readonly executionId: string;
  readonly dispatchedAtMs: number;
  readonly timeoutMs: number;
  readonly expiresAt: number;
  released: boolean;
  accepted: boolean;
  recovered: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validDigest(value: unknown): value is string {
  return typeof value === 'string' && DIGEST_PATTERN.test(value);
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function validEvidence(value: unknown): value is HostApiEvidence {
  if (!isRecord(value)) return false;
  if (value['kind'] !== 'official-docs' && value['kind'] !== 'runtime-probe') return false;
  if (!nonEmptyString(value['reference']) || value['reference'].length < 8) return false;
  if (value['kind'] === 'official-docs' && !value['reference'].startsWith('https://')) return false;
  return nonEmptyString(value['observedAt']) && !Number.isNaN(Date.parse(value['observedAt']));
}

/**
 * Validate a caller-supplied capability. Any missing operation, scope or
 * evidence makes the host unsupported. Malformed input never throws into a
 * dispatch path; it resolves to a blocker.
 */
function makeCapability(input: Omit<HostCapability, 'schema'>): HostCapability {
  const value: HostCapability = Object.freeze({
    schema: HOST_CAPABILITY_SCHEMA,
    ...input,
    blockers: Object.freeze(input.blockers.map(blocker => Object.freeze({ ...blocker }))),
    evidence: input.evidence === null ? null : Object.freeze({ ...input.evidence }),
  });
  verifiedCapabilities.add(value);
  return value;
}

export function resolveHostCapability(
  declared: unknown,
  verifyEvidence?: HostCapabilityEvidenceVerifier,
): HostCapability {
  const blockers: HostCapabilityBlocker[] = [];
  if (!isRecord(declared)) {
    blockers.push({
      code: 'HOST_API_UNAVAILABLE',
      detail: 'No officially documented or runtime-probed host session API was supplied; internal session tools are not a public execution API.',
    });
    return makeCapability({ supported: false, provider: null, authorizationScope: null, evidence: null, blockers });
  }
  if (!nonEmptyString(declared['provider']) || declared['provider'].length > 128) {
    blockers.push({ code: 'HOST_API_INCOMPLETE', detail: 'provider must be a bounded non-empty string' });
  }
  if (!nonEmptyString(declared['authorizationScope']) || declared['authorizationScope'].length > 512) {
    blockers.push({ code: 'HOST_API_INCOMPLETE', detail: 'authorizationScope must name the granted scope' });
  }
  for (const field of ['createSession', 'dispatchSession', 'observeSession', 'cancelSession', 'permissionBridge'] as const) {
    if (declared[field] !== true) {
      blockers.push({ code: 'HOST_API_INCOMPLETE', detail: `${field} must be explicitly supported` });
    }
  }
  const evidence: HostApiEvidence | null = validEvidence(declared['evidence']) ? declared['evidence'] : null;
  if (evidence === null) {
    blockers.push({
      code: 'HOST_API_EVIDENCE_WEAK',
      detail: 'evidence must be official https documentation or a timestamped runtime probe with a stable reference',
    });
  }
  const provider = nonEmptyString(declared['provider']) ? declared['provider'] : null;
  const authorizationScope = nonEmptyString(declared['authorizationScope']) ? declared['authorizationScope'] : null;
  if (evidence !== null && provider !== null && authorizationScope !== null) {
    let verified = false;
    try {
      verified = verifyEvidence?.({ provider, authorizationScope, evidence }) === true;
    } catch {
      verified = false;
    }
    if (!verified) {
      blockers.push({
        code: 'HOST_API_EVIDENCE_WEAK',
        detail: 'a trusted host integration must verify the cited API evidence; shape-valid references alone are not proof',
      });
    }
  }
  return makeCapability({
    supported: blockers.length === 0,
    provider,
    authorizationScope,
    evidence,
    blockers,
  });
}

function blocked(code: HostExecutionBlockCode, detail: string): HostExecutionBlocked {
  return { status: 'blocked', code, detail: detail.slice(0, MAX_DETAIL) };
}

function permissionList(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.length > MAX_PERMISSIONS) throw new Error(`${field} must be an array of at most ${MAX_PERMISSIONS} strings`);
  const result: string[] = [];
  for (const item of value) {
    if (!nonEmptyString(item) || item.length > MAX_PERMISSION_LENGTH) throw new Error(`${field} contains an invalid permission`);
    if (!result.includes(item)) result.push(item);
  }
  return result;
}

function validateRequest(request: HostExecutionRequest): string | null {
  if (!validId(request.taskId)) return 'taskId must be a bounded identifier';
  if (!validDigest(request.planDigest) || !validDigest(request.sourceDigest)) return 'planDigest and sourceDigest must be sha256 digests';
  if (typeof request.prompt !== 'string' || request.prompt.length > MAX_PROMPT) return `prompt must be a string of at most ${MAX_PROMPT} characters`;
  if (!Number.isFinite(request.tokens) || request.tokens < 0) return 'tokens must be finite and non-negative';
  if (!Number.isInteger(request.timeoutMs) || request.timeoutMs <= 0) return 'timeoutMs must be a positive integer';
  try {
    const requested = permissionList(request.permissions, 'permissions');
    const allowed = permissionList(request.allowedPermissions, 'allowedPermissions');
    const overreach = requested.filter(permission => !allowed.includes(permission));
    if (overreach.length > 0) return `permissions not granted by the caller: ${overreach.join(', ')}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return null;
}

export class HostExecutor {
  private readonly capability: HostCapability;
  private readonly adapter: HostSessionAdapter | null;
  private readonly policy: ResourcePolicy;
  private readonly now: () => number;
  private readonly leaseTtlMs: number;
  private readonly maxReportAgeMs: number;
  private readonly verifyAcceptance: HostAcceptanceVerifier | null;
  private readonly receiptsByExecution = new Map<string, HostExecutionReceipt>();
  private readonly latestReceiptByTask = new Map<string, HostExecutionReceipt>();
  private readonly leases = new Map<string, LeaseState>();
  private readonly attempts = new Map<string, number>();
  private readonly observations = new Map<string, HostExecutionObservation>();
  private readonly acceptedTasks = new Set<string>();

  constructor(options: HostExecutorOptions) {
    if (!Number.isInteger(options.leaseTtlMs ?? 30 * 60_000) || (options.leaseTtlMs ?? 30 * 60_000) <= 0) {
      throw new Error('leaseTtlMs must be a positive integer');
    }
    this.capability = options.capability;
    if (!verifiedCapabilities.has(options.capability)) {
      throw new Error('capability must be produced by resolveHostCapability');
    }
    if (!Number.isInteger(options.maxReportAgeMs ?? 10 * 60_000) || (options.maxReportAgeMs ?? 10 * 60_000) <= 0) {
      throw new Error('maxReportAgeMs must be a positive integer');
    }
    this.adapter = options.adapter ?? null;
    this.now = options.now ?? (() => Date.now());
    this.leaseTtlMs = options.leaseTtlMs ?? 30 * 60_000;
    this.maxReportAgeMs = options.maxReportAgeMs ?? 10 * 60_000;
    this.verifyAcceptance = options.verifyAcceptance ?? null;
    this.policy = new ResourcePolicy(options.limits ?? {}, { now: this.now });
  }

  get state(): ResourceState & {
    readonly accepted: readonly string[];
    readonly observed: number;
  } {
    return { ...this.policy.state, accepted: [...this.acceptedTasks].sort(), observed: this.observations.size };
  }

  /** Dispatch one task, or fail closed with a stable blocker. */
  async dispatch(request: HostExecutionRequest): Promise<HostDispatchResult> {
    if (!this.capability.supported) {
      const first = this.capability.blockers[0];
      return blocked(first?.code ?? 'HOST_API_UNAVAILABLE', this.capability.blockers.map(blocker => `${blocker.code}: ${blocker.detail}`).join('; '));
    }
    if (this.adapter === null) return blocked('HOST_ADAPTER_MISSING', 'A supported capability requires an explicit host adapter instance');
    if (this.adapter.provider !== this.capability.provider) {
      return blocked('HOST_ADAPTER_MISMATCH', `adapter provider ${this.adapter.provider} does not match capability provider ${this.capability.provider ?? 'null'}`);
    }
    const invalid = validateRequest(request);
    if (invalid !== null) return blocked(invalid.startsWith('permissions') ? 'PERMISSION_OVERREACH' : 'INVALID_REQUEST', invalid);

    const activeLease = this.leases.get(request.taskId);
    if (this.acceptedTasks.has(request.taskId)) {
      return blocked('TASK_ALREADY_ACCEPTED', `task ${request.taskId} is already accepted; a new attempt requires a new task or explicit reopening`);
    }
    const attempt = (this.attempts.get(request.taskId) ?? 0) + 1;
    const promptDigest = sha256Hex(request.prompt);
    const latest = this.latestReceiptByTask.get(request.taskId);
    if (
      latest !== undefined &&
      latest.planDigest === request.planDigest &&
      latest.sourceDigest === request.sourceDigest &&
      latest.promptDigest === promptDigest &&
      (activeLease === undefined || !activeLease.recovered)
    ) {
      return { status: 'dispatched', duplicate: true, receipt: latest };
    }
    const idempotencyKey = sha256Hex(canonicalJson({
      schema: HOST_EXECUTOR_SCHEMA,
      taskId: request.taskId,
      attempt,
      planDigest: request.planDigest,
      sourceDigest: request.sourceDigest,
      promptDigest,
    }));
    if (activeLease !== undefined && !activeLease.recovered && !activeLease.released) {
      return blocked(
        this.now() <= activeLease.expiresAt ? 'LEASE_HELD' : 'LEASE_EXPIRED',
        this.now() <= activeLease.expiresAt
          ? `active lease ${activeLease.leaseId} for ${request.taskId} must finish or be recovered`
          : `lease ${activeLease.leaseId} expired without a terminal observation; recover it explicitly before re-dispatch`,
      );
    }

    const acquired = this.policy.tryAcquire(request.taskId, request.tokens);
    if (acquired.status === 'queued') {
      return { status: 'queued', code: 'RESOURCE_QUEUED', detail: 'concurrency pool is full; task is waiting in the bounded queue', position: acquired.position };
    }
    if (acquired.status === 'rejected') {
      return blocked(acquired.code === 'QUEUE_FULL' ? 'RESOURCE_QUEUE_FULL' : 'RESOURCE_BUDGET_EXHAUSTED', acquired.detail);
    }

    const leaseId = sha256Hex(canonicalJson({ schema: 'ano.host-lease/1', idempotencyKey, attempt })).slice(0, 32);
    const lease: LeaseState = {
      leaseId,
      reservationId: acquired.reservationId,
      taskId: request.taskId,
      attempt,
      executionId: '',
      dispatchedAtMs: this.now(),
      timeoutMs: request.timeoutMs,
      expiresAt: this.now() + this.leaseTtlMs,
      released: false,
      accepted: false,
      recovered: false,
    };
    this.leases.set(request.taskId, lease);
    const call: HostDispatchCall = {
      schema: HOST_DISPATCH_CALL_SCHEMA,
      taskId: request.taskId,
      attempt,
      leaseId,
      idempotencyKey,
      planDigest: request.planDigest,
      sourceDigest: request.sourceDigest,
      prompt: request.prompt,
      promptDigest,
      tokens: request.tokens,
      timeoutMs: request.timeoutMs,
      permissions: permissionList(request.permissions, 'permissions'),
    };
    try {
      const ack = await this.adapter.dispatch(call);
      if (!validId(ack.executionId) || !validId(ack.executorId)) {
        this.policy.release(acquired.reservationId);
        this.leases.delete(request.taskId);
        return blocked('DISPATCH_FAILED', 'adapter returned an invalid executionId or executorId');
      }
      const receipt: HostExecutionReceipt = {
        schema: HOST_RECEIPT_SCHEMA,
        taskId: request.taskId,
        attempt,
        executionId: ack.executionId,
        executorId: ack.executorId,
        leaseId,
        idempotencyKey,
        planDigest: request.planDigest,
        sourceDigest: request.sourceDigest,
        promptDigest,
        dispatchedAt: new Date(lease.dispatchedAtMs).toISOString(),
        timeoutMs: request.timeoutMs,
      };
      this.receiptsByExecution.set(ack.executionId, receipt);
      this.latestReceiptByTask.set(request.taskId, receipt);
      this.attempts.set(request.taskId, attempt);
      const withExecution: LeaseState = { ...lease, executionId: ack.executionId };
      this.leases.set(request.taskId, withExecution);
      return { status: 'dispatched', duplicate: false, receipt };
    } catch (error) {
      this.policy.release(acquired.reservationId);
      this.leases.delete(request.taskId);
      return { status: 'failed', code: 'DISPATCH_FAILED', detail: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Observe one execution. Timeout, binding drift and permission overreach pause acceptance. */
  async observe(executionId: string, leaseId: string): Promise<HostObserveResult> {
    const receipt = this.receiptsByExecution.get(executionId);
    if (receipt === undefined) return blocked('EXECUTION_NOT_FOUND', `no receipt for ${executionId}`);
    if (receipt.leaseId !== leaseId) return blocked('STALE_LEASE', `lease ${leaseId} does not fence execution ${executionId}`);
    const lease = this.leases.get(receipt.taskId);
    if (lease === undefined || lease.leaseId !== leaseId) return blocked('STALE_LEASE', 'the task lease was replaced');
    if (lease.accepted) {
      return { status: 'observed', observation: this.observations.get(executionId)!, accepted: true };
    }
    const existingObservation = this.observations.get(executionId);
    if (existingObservation !== undefined && existingObservation.state !== 'running') {
      return { status: 'observed', observation: existingObservation, accepted: false };
    }
    if (this.adapter === null) return blocked('HOST_ADAPTER_MISSING', 'no adapter is configured');
    const elapsed = this.now() - lease.dispatchedAtMs;
    if (elapsed > lease.timeoutMs) {
      await this.cancelInternal(executionId, lease, 'execution exceeded its timeout');
      const observation: HostExecutionObservation = {
        executionId,
        state: 'timed_out',
        executorId: receipt.executorId,
        planDigest: receipt.planDigest,
        sourceDigest: receipt.sourceDigest,
        detail: `execution exceeded ${lease.timeoutMs}ms`,
      };
      this.observations.set(executionId, observation);
      this.releaseLease(lease);
      return { status: 'observed', observation, accepted: false };
    }
    let observation: HostExecutionObservation;
    try {
      observation = await this.adapter.observe(executionId);
    } catch (error) {
      return blocked('OBSERVATION_FAILED', error instanceof Error ? error.message : String(error));
    }
    if (observation.executionId !== executionId) return blocked('EXECUTION_BINDING_MISMATCH', 'observation names a different execution');
    if (observation.planDigest !== receipt.planDigest || observation.sourceDigest !== receipt.sourceDigest) {
      return blocked('EXECUTION_BINDING_MISMATCH', 'observation does not match the dispatched plan/source digest');
    }
    if (observation.executorId !== receipt.executorId) return blocked('EXECUTION_BINDING_MISMATCH', 'observation executor identity changed');
    if (nonEmptyString(observation.permissionViolation)) {
      this.observations.set(executionId, observation);
      this.releaseLease(lease);
      return blocked('PERMISSION_OVERREACH', observation.permissionViolation);
    }
    this.observations.set(executionId, observation);
    if (observation.state !== 'running') this.releaseLease(lease, observation.tokensUsed);
    return { status: 'observed', observation, accepted: false };
  }

  /**
   * Independent controller acceptance. A failed, crashed, timed-out, running or
   * unobserved node is never accepted; accepted state does not release any
   * downstream DAG node by itself.
   */
  accept(executionId: string, leaseId: string, acceptance: HostAcceptance): HostAcceptResult {
    const receipt = this.receiptsByExecution.get(executionId);
    if (receipt === undefined) return blocked('EXECUTION_NOT_FOUND', `no receipt for ${executionId}`);
    if (receipt.leaseId !== leaseId) return blocked('STALE_LEASE', 'acceptance must use the receipt lease');
    const lease = this.leases.get(receipt.taskId);
    if (lease === undefined || lease.leaseId !== leaseId) return blocked('STALE_LEASE', 'the task lease was replaced');
    const observation = this.observations.get(executionId);
    if (observation === undefined || observation.state !== 'succeeded') {
      return blocked('ACCEPTANCE_INVALID', 'only a succeeded execution can be accepted');
    }
    if (!validId(acceptance.evidenceId) || !validDigest(acceptance.reportDigest)) {
      return blocked('ACCEPTANCE_INVALID', 'evidenceId must be a bounded id and reportDigest a sha256 digest');
    }
    if (!nonEmptyString(acceptance.reportCreatedAt) || Number.isNaN(Date.parse(acceptance.reportCreatedAt))) {
      return blocked('ACCEPTANCE_INVALID', 'reportCreatedAt must be a valid ISO timestamp');
    }
    const reportAge = this.now() - Date.parse(acceptance.reportCreatedAt);
    if (reportAge < 0 || reportAge > this.maxReportAgeMs) {
      return blocked('REPORT_STALE', `quality report age ${reportAge}ms is outside the allowed 0..${this.maxReportAgeMs}ms window`);
    }
    if (!nonEmptyString(acceptance.verifierId) || acceptance.verifierId.length > 128) {
      return blocked('ACCEPTANCE_INVALID', 'verifierId must be a bounded non-empty string');
    }
    if (acceptance.verifierId === observation.executorId) {
      return blocked('VERIFIER_NOT_INDEPENDENT', 'the execution identity cannot verify its own work');
    }
    if (acceptance.sourceDigest !== receipt.sourceDigest || acceptance.planDigest !== receipt.planDigest) {
      return blocked('EXECUTION_BINDING_MISMATCH', 'acceptance source/plan digest does not match the execution receipt');
    }
    if (this.verifyAcceptance === null) {
      return blocked('ACCEPTANCE_VERIFIER_UNAVAILABLE', 'a trusted controller must verify evidenceId, report digest, freshness and verifier identity');
    }
    let acceptanceVerified = false;
    try {
      acceptanceVerified = this.verifyAcceptance({ receipt, observation, acceptance }) === true;
    } catch {
      acceptanceVerified = false;
    }
    if (!acceptanceVerified) {
      return blocked('ACCEPTANCE_INVALID', 'trusted controller rejected or could not verify the acceptance evidence');
    }
    lease.accepted = true;
    this.acceptedTasks.add(receipt.taskId);
    return { status: 'accepted', taskId: receipt.taskId, executionId, evidenceId: acceptance.evidenceId };
  }

  /**
   * Recover only after a terminal failed/crashed/timed-out observation. A
   * running or unobserved execution is never re-dispatched, even if its lease
   * looks old. Recovery allocates a new attempt and a new idempotency key.
   */
  recover(taskId: string): HostRecoverResult {
    const receipt = this.latestReceiptByTask.get(taskId);
    if (receipt === undefined) return blocked('EXECUTION_NOT_FOUND', `no execution was dispatched for ${taskId}`);
    const lease = this.leases.get(taskId);
    const observation = this.observations.get(receipt.executionId);
    if (lease?.accepted === true || this.acceptedTasks.has(taskId)) {
      return blocked('ACCEPTANCE_INVALID', `task ${taskId} is already accepted`);
    }
    if (observation === undefined || !['failed', 'crashed', 'timed_out'].includes(observation.state)) {
      return blocked('RECOVERY_UNSAFE', 'only failed, crashed or timed-out executions can be recovered');
    }
    if (lease !== undefined && !lease.released) this.releaseLease(lease);
    if (lease !== undefined) lease.recovered = true;
    const nextAttempt = receipt.attempt + 1;
    this.attempts.set(taskId, receipt.attempt);
    return { status: 'recovered', taskId, nextAttempt, reason: observation.detail ?? observation.state };
  }

  isTaskAccepted(taskId: string): boolean {
    return this.acceptedTasks.has(taskId);
  }

  private releaseLease(lease: LeaseState, tokensUsed?: number): void {
    if (lease.released) return;
    lease.released = true;
    this.policy.release(lease.reservationId, tokensUsed);
  }

  private async cancelInternal(executionId: string, lease: LeaseState, reason: string): Promise<void> {
    if (this.adapter?.cancel === undefined) return;
    try {
      await this.adapter.cancel(executionId, reason);
    } catch {
      // Cancellation is best-effort; the timeout result still fails closed.
    }
    this.releaseLease(lease);
  }
}
