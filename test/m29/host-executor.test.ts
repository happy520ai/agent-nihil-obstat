import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  HostExecutor,
  resolveHostCapability,
  type HostDispatchCall,
  type HostExecutionObservation,
  type HostAcceptance,
  type HostExecutionRequest,
  type HostSessionAdapter,
  type HostCapability,
  type HostCapabilityEvidenceVerifier,
  type HostAcceptanceVerifier,
} from '../../src/orchestration/host-executor.ts';
import { ResourcePolicy } from '../../src/orchestration/resource-policy.ts';

const PLAN = 'a'.repeat(64);
const SOURCE = 'b'.repeat(64);
const OTHER_SOURCE = 'c'.repeat(64);

const BASE_CAPABILITY = {
  provider: 'test-host',
  createSession: true,
  dispatchSession: true,
  observeSession: true,
  cancelSession: true,
  permissionBridge: true,
  authorizationScope: 'local-test-sessions',
  evidence: {
    kind: 'runtime-probe' as const,
    reference: 'probe:m29:host-executor:2026-12-09',
    observedAt: '2026-12-09T00:00:00.000Z',
  },
};

class FakeAdapter implements HostSessionAdapter {
  readonly provider: string;
  readonly calls: HostDispatchCall[] = [];
  readonly cancelCalls: Array<{ executionId: string; reason: string }> = [];
  readonly observations = new Map<string, HostExecutionObservation>();
  throwOnDispatch = false;
  invalidAck = false;
  throwOnObserve = false;
  throwOnCancel = false;

  constructor(provider = 'test-host') {
    this.provider = provider;
  }

  dispatch(call: HostDispatchCall): Promise<{ executionId: string; executorId: string }> {
    if (this.throwOnDispatch) throw new Error('adapter refused dispatch');
    const executionId = `exec-${this.calls.length + 1}`;
    this.calls.push(call);
    if (this.invalidAck) return Promise.resolve({ executionId: '', executorId: '' });
    this.observations.set(executionId, {
      executionId,
      state: 'running',
      executorId: 'executor-1',
      planDigest: call.planDigest,
      sourceDigest: call.sourceDigest,
    });
    return Promise.resolve({ executionId, executorId: 'executor-1' });
  }

  observe(executionId: string): Promise<HostExecutionObservation> {
    if (this.throwOnObserve) throw new Error('adapter observation failed');
    const observation = this.observations.get(executionId);
    if (observation === undefined) throw new Error(`unknown execution ${executionId}`);
    return Promise.resolve(observation);
  }

  cancel(executionId: string, reason: string): Promise<void> {
    if (this.throwOnCancel) throw new Error('cancel refused');
    this.cancelCalls.push({ executionId, reason });
    return Promise.resolve();
  }

  set(executionId: string, patch: Partial<HostExecutionObservation>): void {
    const current = this.observations.get(executionId);
    if (current === undefined) throw new Error(`unknown execution ${executionId}`);
    this.observations.set(executionId, { ...current, ...patch });
  }
}

const TEST_CAPABILITY_VERIFIER: HostCapabilityEvidenceVerifier = input =>
  input.provider === 'test-host' &&
  input.authorizationScope === 'local-test-sessions' &&
  input.evidence.observedAt === BASE_CAPABILITY.evidence.observedAt &&
  (input.evidence.kind === 'runtime-probe'
    ? input.evidence.reference.startsWith('probe:m29:')
    : input.evidence.reference.startsWith('https://example.invalid/'));

function capability(overrides: Record<string, unknown> = {}): HostCapability {
  return resolveHostCapability({ ...BASE_CAPABILITY, ...overrides }, TEST_CAPABILITY_VERIFIER);
}

function request(overrides: Partial<HostExecutionRequest> = {}): HostExecutionRequest {
  return {
    taskId: 'T-1',
    planDigest: PLAN,
    sourceDigest: SOURCE,
    prompt: 'implement the task as described',
    tokens: 10,
    timeoutMs: 1_000,
    permissions: ['read'],
    allowedPermissions: ['read', 'write'],
    ...overrides,
  };
}

function executor(
  adapter: HostSessionAdapter | null,
  options: {
    readonly capabilities?: HostCapability;
    readonly limits?: ConstructorParameters<typeof HostExecutor>[0]['limits'];
    readonly now?: () => number;
    readonly leaseTtlMs?: number;
    readonly maxReportAgeMs?: number;
    readonly verifyAcceptance?: HostAcceptanceVerifier | null;
  } = {},
): HostExecutor {
  const verifyAcceptance = options.verifyAcceptance;
  return new HostExecutor({
    capability: options.capabilities ?? capability(),
    adapter,
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.leaseTtlMs === undefined ? {} : { leaseTtlMs: options.leaseTtlMs }),
    ...(options.maxReportAgeMs === undefined ? {} : { maxReportAgeMs: options.maxReportAgeMs }),
    ...(verifyAcceptance === undefined ? { verifyAcceptance: acceptanceVerifier() } : { verifyAcceptance }),
  });
}

function acceptanceVerifier(): HostAcceptanceVerifier {
  return input =>
    input.acceptance.verifierId === 'verifier-1' &&
    input.acceptance.evidenceId === 'evidence-1' &&
    input.acceptance.reportDigest === 'd'.repeat(64);
}

function acceptance(overrides: Partial<HostAcceptance> = {}): HostAcceptance {
  return {
    evidenceId: 'evidence-1',
    verifierId: 'verifier-1',
    reportDigest: 'd'.repeat(64),
    reportCreatedAt: new Date().toISOString(),
    sourceDigest: SOURCE,
    planDigest: PLAN,
    ...overrides,
  };
}

test('no declared host API is unavailable and never reaches an adapter', async () => {
  const unavailable = resolveHostCapability(null);
  assert.equal(unavailable.supported, false);
  assert.equal(unavailable.blockers[0]?.code, 'HOST_API_UNAVAILABLE');
  const adapter = new FakeAdapter();
  const result = await executor(adapter, { capabilities: unavailable }).dispatch(request());
  assert.equal(result.status, 'blocked');
  if (result.status === 'blocked') assert.equal(result.code, 'HOST_API_UNAVAILABLE');
  assert.equal(adapter.calls.length, 0);
});

test('a boolean-only or evidence-free claim is rejected', () => {
  const flagOnly = resolveHostCapability({ hostDispatchAvailable: true, provider: 'x' });
  assert.equal(flagOnly.supported, false);
  assert.ok(flagOnly.blockers.some(blocker => blocker.code === 'HOST_API_INCOMPLETE'));

  const noEvidence = resolveHostCapability({ ...BASE_CAPABILITY, evidence: undefined });
  assert.equal(noEvidence.supported, false);
  assert.ok(noEvidence.blockers.some(blocker => blocker.code === 'HOST_API_EVIDENCE_WEAK'));

  const fakeDocs = capability({ evidence: { kind: 'official-docs', reference: 'docs-not-a-url', observedAt: BASE_CAPABILITY.evidence.observedAt } });
  assert.equal(fakeDocs.supported, false);

  const missingOperation = capability({ observeSession: false });
  assert.equal(missingOperation.supported, false);
  assert.ok(missingOperation.blockers.some(blocker => blocker.detail.includes('observeSession')));
});

test('evidence shape alone is insufficient without a trusted host verifier', () => {
  const withoutVerifier = resolveHostCapability(BASE_CAPABILITY);
  assert.equal(withoutVerifier.supported, false);
  assert.ok(withoutVerifier.blockers.some(blocker => blocker.code === 'HOST_API_EVIDENCE_WEAK'));
});

test('explicit official https evidence and a matching runtime probe are accepted', () => {
  const probe = capability();
  assert.equal(probe.supported, true);
  assert.equal(probe.provider, 'test-host');
  assert.equal(probe.authorizationScope, 'local-test-sessions');
  assert.equal(Object.isFrozen(probe), true);
  assert.equal(Object.isFrozen(probe.evidence), true);
  assert.equal(Object.isFrozen(probe.blockers), true);

  const docs = capability({ evidence: { kind: 'official-docs', reference: 'https://example.invalid/host/session-api', observedAt: BASE_CAPABILITY.evidence.observedAt } });
  assert.equal(docs.supported, true);
});

test('a hand-built supported object cannot bypass the capability resolver', () => {
  const forged = { ...capability(), supported: true } as HostCapability;
  assert.throws(() => new HostExecutor({ capability: forged, adapter: new FakeAdapter() }), /resolveHostCapability/u);
});

test('adapter provider mismatch fails closed before dispatch', async () => {
  const adapter = new FakeAdapter('other-host');
  const result = await executor(adapter).dispatch(request());
  assert.equal(result.status, 'blocked');
  if (result.status === 'blocked') assert.equal(result.code, 'HOST_ADAPTER_MISMATCH');
  assert.equal(adapter.calls.length, 0);
});

test('permission overreach is refused before any host call', async () => {
  const adapter = new FakeAdapter();
  const result = await executor(adapter).dispatch(request({ permissions: ['read', 'root'], allowedPermissions: ['read'] }));
  assert.equal(result.status, 'blocked');
  if (result.status === 'blocked') assert.equal(result.code, 'PERMISSION_OVERREACH');
  assert.equal(adapter.calls.length, 0);
});

test('malformed digests and timeouts fail closed', async () => {
  const adapter = new FakeAdapter();
  const ex = executor(adapter);
  const badPlan = await ex.dispatch(request({ planDigest: 'short' }));
  const badTimeout = await ex.dispatch(request({ taskId: 'T-2', timeoutMs: 0 }));
  assert.equal(badPlan.status, 'blocked');
  assert.equal(badTimeout.status, 'blocked');
  assert.equal(adapter.calls.length, 0);
});

test('successful dispatch binds task, prompt, plan, source and lease', async () => {
  const adapter = new FakeAdapter();
  const ex = executor(adapter);
  const result = await ex.dispatch(request());
  assert.equal(result.status, 'dispatched');
  if (result.status !== 'dispatched') return;
  assert.match(result.receipt.executionId, /^exec-/u);
  assert.match(result.receipt.leaseId, /^[a-f0-9]{32}$/u);
  assert.equal(result.receipt.planDigest, PLAN);
  assert.equal(result.receipt.sourceDigest, SOURCE);
  assert.equal(result.receipt.timeoutMs, 1_000);
  assert.equal(adapter.calls.length, 1);
  assert.equal(adapter.calls[0]?.permissions.length, 1);
  assert.equal(adapter.calls[0]?.prompt, 'implement the task as described');
});

test('idempotent replay returns the existing receipt without a second dispatch', async () => {
  const adapter = new FakeAdapter();
  const ex = executor(adapter);
  const first = await ex.dispatch(request());
  const second = await ex.dispatch(request());
  assert.equal(first.status, 'dispatched');
  assert.equal(second.status, 'dispatched');
  if (first.status !== 'dispatched' || second.status !== 'dispatched') return;
  assert.equal(second.duplicate, true);
  assert.equal(second.receipt.executionId, first.receipt.executionId);
  assert.equal(adapter.calls.length, 1);
});

test('a changed source for an active task is blocked by its lease', async () => {
  const adapter = new FakeAdapter();
  const ex = executor(adapter);
  const first = await ex.dispatch(request());
  const changed = await ex.dispatch(request({ sourceDigest: OTHER_SOURCE }));
  assert.equal(first.status, 'dispatched');
  assert.equal(changed.status, 'blocked');
  if (changed.status === 'blocked') assert.equal(changed.code, 'LEASE_HELD');
  assert.equal(adapter.calls.length, 1);
});

test('resource cap queues up to a bounded limit and rejects beyond it', async () => {
  const adapter = new FakeAdapter();
  const ex = executor(adapter, {
    limits: { maxConcurrency: 1, maxDispatches: 10, maxTokens: 1_000, maxDurationMs: 60_000, queueLimit: 1 },
  });
  const first = await ex.dispatch(request({ taskId: 'T-a' }));
  const second = await ex.dispatch(request({ taskId: 'T-b' }));
  const third = await ex.dispatch(request({ taskId: 'T-c' }));
  assert.equal(first.status, 'dispatched');
  assert.equal(second.status, 'queued');
  assert.equal(third.status, 'blocked');
  if (third.status === 'blocked') assert.equal(third.code, 'RESOURCE_QUEUE_FULL');
  assert.deepEqual(ex.state.queued, ['T-b']);

  if (first.status !== 'dispatched') return;
  adapter.set(first.receipt.executionId, { state: 'succeeded' });
  await ex.observe(first.receipt.executionId, first.receipt.leaseId);
  const retry = await ex.dispatch(request({ taskId: 'T-b' }));
  assert.equal(retry.status, 'dispatched');
  assert.equal(adapter.calls.length, 2);
});

test('dispatch and token budgets reject without touching the adapter', async () => {
  const adapter = new FakeAdapter();
  const dispatchCapped = executor(adapter, { limits: { maxConcurrency: 2, maxDispatches: 1, maxTokens: 1_000, maxDurationMs: 60_000, queueLimit: 2 } });
  const first = await dispatchCapped.dispatch(request({ taskId: 'T-a' }));
  const second = await dispatchCapped.dispatch(request({ taskId: 'T-b' }));
  assert.equal(first.status, 'dispatched');
  assert.equal(second.status, 'blocked');
  if (second.status === 'blocked') assert.equal(second.code, 'RESOURCE_BUDGET_EXHAUSTED');

  const tokenAdapter = new FakeAdapter();
  const tokenCapped = executor(tokenAdapter, { limits: { maxConcurrency: 2, maxDispatches: 10, maxTokens: 5, maxDurationMs: 60_000, queueLimit: 2 } });
  const tooLarge = await tokenCapped.dispatch(request({ tokens: 6 }));
  assert.equal(tooLarge.status, 'blocked');
  assert.equal(tokenAdapter.calls.length, 0);
});

test('resource policy accounts time, release and queue without unbounded growth', () => {
  let now = 0;
  const policy = new ResourcePolicy({ maxConcurrency: 1, maxDispatches: 10, maxTokens: 100, maxDurationMs: 50, queueLimit: 1 }, { now: () => now });
  const first = policy.tryAcquire('a', 10);
  assert.equal(first.status, 'acquired');
  const queued = policy.tryAcquire('b', 10);
  assert.equal(queued.status, 'queued');
  const full = policy.tryAcquire('c', 10);
  assert.equal(full.status, 'rejected');
  if (full.status === 'rejected') assert.equal(full.code, 'QUEUE_FULL');
  if (first.status !== 'acquired') return;
  assert.equal(policy.release(first.reservationId, 7), true);
  assert.equal(policy.release(first.reservationId), false);
  assert.equal(policy.state.tokensUsed, 7);
  assert.equal(policy.dequeue(), 'b');
  now = 60;
  const late = policy.tryAcquire('d', 10);
  assert.equal(late.status, 'rejected');
  if (late.status === 'rejected') assert.equal(late.code, 'TIME_BUDGET_EXHAUSTED');
});

test('a stale lease cannot observe or accept an execution', async () => {
  const adapter = new FakeAdapter();
  const ex = executor(adapter);
  const dispatched = await ex.dispatch(request());
  if (dispatched.status !== 'dispatched') throw new Error('dispatch failed');
  const observed = await ex.observe(dispatched.receipt.executionId, 'f'.repeat(32));
  assert.equal(observed.status, 'blocked');
  if (observed.status === 'blocked') assert.equal(observed.code, 'STALE_LEASE');
  const accepted = ex.accept(dispatched.receipt.executionId, 'f'.repeat(32), acceptance());
  assert.equal(accepted.status, 'blocked');
  if (accepted.status === 'blocked') assert.equal(accepted.code, 'STALE_LEASE');
});

test('observation digest drift is a binding mismatch and cannot be accepted', async () => {
  const adapter = new FakeAdapter();
  const ex = executor(adapter);
  const dispatched = await ex.dispatch(request());
  if (dispatched.status !== 'dispatched') throw new Error('dispatch failed');
  adapter.set(dispatched.receipt.executionId, { state: 'succeeded', sourceDigest: OTHER_SOURCE });
  const observed = await ex.observe(dispatched.receipt.executionId, dispatched.receipt.leaseId);
  assert.equal(observed.status, 'blocked');
  if (observed.status === 'blocked') assert.equal(observed.code, 'EXECUTION_BINDING_MISMATCH');
});

test('permission violation pauses acceptance', async () => {
  const adapter = new FakeAdapter();
  const ex = executor(adapter);
  const dispatched = await ex.dispatch(request());
  if (dispatched.status !== 'dispatched') throw new Error('dispatch failed');
  adapter.set(dispatched.receipt.executionId, { state: 'running', permissionViolation: 'attempted root write' });
  const observed = await ex.observe(dispatched.receipt.executionId, dispatched.receipt.leaseId);
  assert.equal(observed.status, 'blocked');
  if (observed.status === 'blocked') assert.equal(observed.code, 'PERMISSION_OVERREACH');
  const accepted = ex.accept(dispatched.receipt.executionId, dispatched.receipt.leaseId, acceptance());
  assert.equal(accepted.status, 'blocked');
  assert.equal(ex.isTaskAccepted('T-1'), false);
});

test('timeout cancels, records timed_out, and permits exactly one recovery attempt', async () => {
  const adapter = new FakeAdapter();
  let now = 0;
  const ex = executor(adapter, { now: () => now, leaseTtlMs: 10_000 });
  const dispatched = await ex.dispatch(request({ timeoutMs: 100 }));
  if (dispatched.status !== 'dispatched') throw new Error('dispatch failed');
  now = 101;
  const observed = await ex.observe(dispatched.receipt.executionId, dispatched.receipt.leaseId);
  assert.equal(observed.status, 'observed');
  if (observed.status === 'observed') assert.equal(observed.observation.state, 'timed_out');
  assert.equal(adapter.cancelCalls.length, 1);
  const recovered = ex.recover('T-1');
  assert.equal(recovered.status, 'recovered');
  if (recovered.status === 'recovered') assert.equal(recovered.nextAttempt, 2);
  const retried = await ex.dispatch(request({ timeoutMs: 100 }));
  assert.equal(retried.status, 'dispatched');
  if (retried.status === 'dispatched') assert.equal(retried.receipt.attempt, 2);
  assert.equal(adapter.calls.length, 2);
});

test('crash recovery is explicit; failed nodes are never accepted or treated as released', async () => {
  const adapter = new FakeAdapter();
  const ex = executor(adapter);
  const dispatched = await ex.dispatch(request());
  if (dispatched.status !== 'dispatched') throw new Error('dispatch failed');
  adapter.set(dispatched.receipt.executionId, { state: 'crashed', detail: 'worker exited' });
  const observed = await ex.observe(dispatched.receipt.executionId, dispatched.receipt.leaseId);
  assert.equal(observed.status, 'observed');
  const before = ex.accept(dispatched.receipt.executionId, dispatched.receipt.leaseId, acceptance());
  assert.equal(before.status, 'blocked');
  assert.equal(ex.isTaskAccepted('T-1'), false);
  assert.equal(ex.isTaskAccepted('T-dependent'), false);
  const recovered = ex.recover('T-1');
  assert.equal(recovered.status, 'recovered');
  const retried = await ex.dispatch(request());
  assert.equal(retried.status, 'dispatched');
  if (retried.status === 'dispatched') assert.equal(retried.receipt.attempt, 2);
});

test('a running or unobserved execution cannot be recovered', async () => {
  const adapter = new FakeAdapter();
  const ex = executor(adapter);
  const dispatched = await ex.dispatch(request());
  if (dispatched.status !== 'dispatched') throw new Error('dispatch failed');
  const recovered = ex.recover('T-1');
  assert.equal(recovered.status, 'blocked');
  if (recovered.status === 'blocked') assert.equal(recovered.code, 'RECOVERY_UNSAFE');
});

test('acceptance requires independent identity, fresh evidence and matching digests', async () => {
  const adapter = new FakeAdapter();
  const ex = executor(adapter);
  const dispatched = await ex.dispatch(request());
  if (dispatched.status !== 'dispatched') throw new Error('dispatch failed');
  adapter.set(dispatched.receipt.executionId, { state: 'succeeded', tokensUsed: 4 });
  const observed = await ex.observe(dispatched.receipt.executionId, dispatched.receipt.leaseId);
  assert.equal(observed.status, 'observed');
  const selfReview = ex.accept(dispatched.receipt.executionId, dispatched.receipt.leaseId, {
    evidenceId: 'evidence-1',
    verifierId: 'executor-1',
    reportDigest: 'd'.repeat(64),
    reportCreatedAt: new Date().toISOString(),
    sourceDigest: SOURCE,
    planDigest: PLAN,
  });
  assert.equal(selfReview.status, 'blocked');
  if (selfReview.status === 'blocked') assert.equal(selfReview.code, 'VERIFIER_NOT_INDEPENDENT');

  const badDigest = ex.accept(dispatched.receipt.executionId, dispatched.receipt.leaseId, {
    evidenceId: 'evidence-1',
    verifierId: 'verifier-1',
    reportDigest: 'not-a-digest',
    reportCreatedAt: new Date().toISOString(),
    sourceDigest: SOURCE,
    planDigest: PLAN,
  });
  assert.equal(badDigest.status, 'blocked');
  if (badDigest.status === 'blocked') assert.equal(badDigest.code, 'ACCEPTANCE_INVALID');

  const accepted = ex.accept(dispatched.receipt.executionId, dispatched.receipt.leaseId, acceptance());
  assert.equal(accepted.status, 'accepted');
  assert.equal(ex.isTaskAccepted('T-1'), true);
  assert.equal(ex.isTaskAccepted('T-dependent'), false);
  assert.equal(ex.state.accepted.includes('T-1'), true);
  const again = await ex.dispatch(request());
  assert.equal(again.status, 'blocked');
  if (again.status === 'blocked') assert.equal(again.code, 'TASK_ALREADY_ACCEPTED');
  const observeAccepted = await ex.observe(dispatched.receipt.executionId, dispatched.receipt.leaseId);
  assert.equal(observeAccepted.status, 'observed');
  if (observeAccepted.status === 'observed') assert.equal(observeAccepted.accepted, true);
  const recoverAccepted = ex.recover('T-1');
  assert.equal(recoverAccepted.status, 'blocked');
  if (recoverAccepted.status === 'blocked') assert.equal(recoverAccepted.code, 'ACCEPTANCE_INVALID');
});

test('acceptance fails closed without a trusted verifier or when that verifier rejects', async () => {
  const adapter = new FakeAdapter();
  const missing = executor(adapter, { verifyAcceptance: null });
  const dispatched = await missing.dispatch(request());
  if (dispatched.status !== 'dispatched') throw new Error('dispatch failed');
  adapter.set(dispatched.receipt.executionId, { state: 'succeeded' });
  await missing.observe(dispatched.receipt.executionId, dispatched.receipt.leaseId);
  const noVerifier = missing.accept(dispatched.receipt.executionId, dispatched.receipt.leaseId, acceptance());
  assert.equal(noVerifier.status, 'blocked');
  if (noVerifier.status === 'blocked') assert.equal(noVerifier.code, 'ACCEPTANCE_VERIFIER_UNAVAILABLE');

  const rejectingAdapter = new FakeAdapter();
  const rejecting = executor(rejectingAdapter, { verifyAcceptance: () => false });
  const second = await rejecting.dispatch(request());
  if (second.status !== 'dispatched') throw new Error('dispatch failed');
  rejectingAdapter.set(second.receipt.executionId, { state: 'succeeded' });
  await rejecting.observe(second.receipt.executionId, second.receipt.leaseId);
  const rejected = rejecting.accept(second.receipt.executionId, second.receipt.leaseId, acceptance());
  assert.equal(rejected.status, 'blocked');
  if (rejected.status === 'blocked') assert.equal(rejected.code, 'ACCEPTANCE_INVALID');
});

test('stale and future quality reports cannot pass acceptance', async () => {
  const adapter = new FakeAdapter();
  let now = Date.parse('2026-12-09T06:10:00.000Z');
  const ex = executor(adapter, { now: () => now, maxReportAgeMs: 1_000 });
  const dispatched = await ex.dispatch(request());
  if (dispatched.status !== 'dispatched') throw new Error('dispatch failed');
  adapter.set(dispatched.receipt.executionId, { state: 'succeeded' });
  await ex.observe(dispatched.receipt.executionId, dispatched.receipt.leaseId);
  const stale = ex.accept(dispatched.receipt.executionId, dispatched.receipt.leaseId, acceptance({ reportCreatedAt: new Date(now - 1_001).toISOString() }));
  assert.equal(stale.status, 'blocked');
  if (stale.status === 'blocked') assert.equal(stale.code, 'REPORT_STALE');
  const future = ex.accept(dispatched.receipt.executionId, dispatched.receipt.leaseId, acceptance({ reportCreatedAt: new Date(now + 1).toISOString() }));
  assert.equal(future.status, 'blocked');
  if (future.status === 'blocked') assert.equal(future.code, 'REPORT_STALE');
  now += 10;
});

test('capability validation rejects empty provider and scope', () => {
  const noProvider = capability({ provider: '' });
  assert.equal(noProvider.supported, false);
  assert.ok(noProvider.blockers.some(blocker => blocker.detail.includes('provider')));
  const noScope = capability({ authorizationScope: '' });
  assert.equal(noScope.supported, false);
  assert.ok(noScope.blockers.some(blocker => blocker.detail.includes('authorizationScope')));
});

test('malformed permission lists and invalid lease TTL fail closed', async () => {
  const adapter = new FakeAdapter();
  const ex = executor(adapter);
  const malformed = await ex.dispatch(request({ permissions: 'read' as unknown as string[] }));
  assert.equal(malformed.status, 'blocked');
  if (malformed.status === 'blocked') assert.equal(malformed.code, 'PERMISSION_OVERREACH');
  assert.throws(() => new HostExecutor({ capability: capability(), adapter, leaseTtlMs: 0 }), /leaseTtlMs/u);
  assert.throws(() => new ResourcePolicy({ maxConcurrency: 0 }), /maxConcurrency/u);
  assert.throws(() => new ResourcePolicy().tryAcquire('', 1), /taskId/u);
  assert.equal(adapter.calls.length, 0);
});

test('adapter dispatch failure and invalid acknowledgement leave no lease behind', async () => {
  const throwing = new FakeAdapter();
  throwing.throwOnDispatch = true;
  const failed = await executor(throwing).dispatch(request());
  assert.equal(failed.status, 'failed');
  const invalid = new FakeAdapter();
  invalid.invalidAck = true;
  const rejected = await executor(invalid).dispatch(request());
  assert.equal(rejected.status, 'blocked');
  if (rejected.status === 'blocked') assert.equal(rejected.code, 'DISPATCH_FAILED');
});

test('observation failures and executor identity changes fail closed', async () => {
  const throwing = new FakeAdapter();
  const throwingExecutor = executor(throwing);
  const first = await throwingExecutor.dispatch(request());
  if (first.status !== 'dispatched') throw new Error('dispatch failed');
  throwing.throwOnObserve = true;
  const failed = await throwingExecutor.observe(first.receipt.executionId, first.receipt.leaseId);
  assert.equal(failed.status, 'blocked');
  if (failed.status === 'blocked') assert.equal(failed.code, 'OBSERVATION_FAILED');

  const adapter = new FakeAdapter();
  const ex = executor(adapter);
  const dispatched = await ex.dispatch(request());
  if (dispatched.status !== 'dispatched') throw new Error('dispatch failed');
  adapter.set(dispatched.receipt.executionId, { executorId: 'executor-2' });
  const mismatch = await ex.observe(dispatched.receipt.executionId, dispatched.receipt.leaseId);
  assert.equal(mismatch.status, 'blocked');
  if (mismatch.status === 'blocked') assert.equal(mismatch.code, 'EXECUTION_BINDING_MISMATCH');
});

test('terminal observation is immutable and timeout cancellation is best-effort', async () => {
  const adapter = new FakeAdapter();
  let now = 0;
  const ex = executor(adapter, { now: () => now });
  const dispatched = await ex.dispatch(request({ timeoutMs: 10 }));
  if (dispatched.status !== 'dispatched') throw new Error('dispatch failed');
  now = 11;
  adapter.throwOnCancel = true;
  const timedOut = await ex.observe(dispatched.receipt.executionId, dispatched.receipt.leaseId);
  assert.equal(timedOut.status, 'observed');
  if (timedOut.status === 'observed') assert.equal(timedOut.observation.state, 'timed_out');
  const again = await ex.observe(dispatched.receipt.executionId, dispatched.receipt.leaseId);
  assert.equal(again.status, 'observed');
  if (again.status === 'observed') assert.equal(again.observation.state, 'timed_out');
});

test('acceptance rejects invalid verifier and digest binding', async () => {
  const adapter = new FakeAdapter();
  const ex = executor(adapter);
  const dispatched = await ex.dispatch(request());
  if (dispatched.status !== 'dispatched') throw new Error('dispatch failed');
  adapter.set(dispatched.receipt.executionId, { state: 'succeeded' });
  await ex.observe(dispatched.receipt.executionId, dispatched.receipt.leaseId);
  const badVerifier = ex.accept(dispatched.receipt.executionId, dispatched.receipt.leaseId, {
    evidenceId: 'evidence-1',
    verifierId: '',
    reportDigest: 'd'.repeat(64),
    reportCreatedAt: new Date().toISOString(),
    sourceDigest: SOURCE,
    planDigest: PLAN,
  });
  assert.equal(badVerifier.status, 'blocked');
  if (badVerifier.status === 'blocked') assert.equal(badVerifier.code, 'ACCEPTANCE_INVALID');
  const badBinding = ex.accept(dispatched.receipt.executionId, dispatched.receipt.leaseId, {
    evidenceId: 'evidence-1',
    verifierId: 'verifier-1',
    reportDigest: 'd'.repeat(64),
    reportCreatedAt: new Date().toISOString(),
    sourceDigest: OTHER_SOURCE,
    planDigest: PLAN,
  });
  assert.equal(badBinding.status, 'blocked');
  if (badBinding.status === 'blocked') assert.equal(badBinding.code, 'EXECUTION_BINDING_MISMATCH');
});
