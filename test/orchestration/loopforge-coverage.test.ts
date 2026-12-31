import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalJson, sha256Hex } from '../../src/connect/canonical.ts';
import {
  LoopForgeAdapterError,
  LoopForgeBindingMismatchError,
  LoopForgeHostSessionAdapter,
  createLoopForgeDagActivationRunner,
  type LoopForgeAdapterOptions,
} from '../../src/orchestration/loopforge-adapter.ts';
import {
  createLoopForgeAcceptanceVerifier,
  createLoopForgeAcceptanceVerifierForReport,
  createLoopForgeCapabilityEvidenceVerifier,
  LOOPFORGE_ACCEPTANCE_REPORT_SCHEMA,
  LOOPFORGE_PROBE_ARTIFACT_SCHEMA,
} from '../../src/orchestration/loopforge-verifiers.ts';
import type { DagActivationEvidence, DagActivationInput } from '../../src/orchestration/dag-activation.ts';
import type { HostDispatchCall, HostExecutionObservation, HostExecutionReceipt, HostSessionAdapter } from '../../src/orchestration/host-executor.ts';

const PLAN = 'a'.repeat(64);
const SOURCE = 'b'.repeat(64);
const PROMPT = 'run the bounded task';
const PROMPT_DIGEST = sha256Hex(PROMPT);

function call(overrides: Partial<HostDispatchCall> = {}): HostDispatchCall {
  return {
    schema: 'ano.host-dispatch-call/1', taskId: 'task-1', attempt: 1, leaseId: 'lease-1',
    idempotencyKey: 'idem-1', planDigest: PLAN, sourceDigest: SOURCE, prompt: PROMPT,
    promptDigest: PROMPT_DIGEST, tokens: 10, timeoutMs: 5_000, permissions: ['read'], ...overrides,
  };
}
function response(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
function adapter(fetchImpl: typeof fetch, options: Partial<LoopForgeAdapterOptions> = {}): LoopForgeHostSessionAdapter {
  return new LoopForgeHostSessionAdapter({ baseUrl: 'https://loopforge.invalid', token: 'secret', runnerId: 'runner-1', fetch: fetchImpl, ...options });
}
function bindingMetadata() {
  return { anoBinding: { taskId: 'task-1', planDigest: PLAN, sourceDigest: SOURCE, promptDigest: PROMPT_DIGEST } };
}
function createdTask(prompt: unknown, extra: Record<string, unknown> = {}) {
  return { task: { id: 'exec-1', status: 'queued', prompt, runnerId: 'runner-1', metadata: bindingMetadata(), ...extra } };
}

test('dispatch validation rejects malformed calls without a host request', async () => {
  let calls = 0;
  const host = adapter(async () => { calls += 1; return response({}); });
  const cases: Array<[HostDispatchCall, string]> = [
    [call({ schema: 'ano.host-dispatch-call/2' as never }), 'LOOPFORGE_RESPONSE_INVALID'],
    [call({ planDigest: 'short' }), 'LOOPFORGE_BINDING_MISMATCH'],
    [call({ promptDigest: '0'.repeat(64) }), 'LOOPFORGE_BINDING_MISMATCH'],
    [call({ taskId: '   ' }), 'LOOPFORGE_RESPONSE_INVALID'],
  ];
  for (const [input, code] of cases) {
    await assert.rejects(host.dispatch(input), (error: unknown) => error instanceof LoopForgeAdapterError && error.code === code);
  }
  assert.equal(calls, 0);
});

test('dispatch handles a nested task with metadata binding and observes success/detail', async () => {
  const requests: Request[] = [];
  let envelope = '';
  const host = adapter(async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    if (request.method === 'POST') {
      const body = JSON.parse(await request.text()) as Record<string, unknown>;
      envelope = String(body.prompt);
      return response(createdTask(envelope), 201);
    }
    return response(createdTask(envelope, { status: 'success', result: 'ok' }));
  });
  const ack = await host.dispatch(call());
  assert.deepEqual(ack, { executionId: 'exec-1', executorId: 'loopforge-runner:runner-1' });
  assert.deepEqual(await host.observe('exec-1'), {
    executionId: 'exec-1', state: 'succeeded', executorId: 'loopforge-runner:runner-1',
    planDigest: PLAN, sourceDigest: SOURCE, detail: 'ok',
  });
});

test('dispatch accepts direct anoBinding and binding metadata variants', async () => {
  for (const field of ['anoBinding', 'binding'] as const) {
    const host = adapter(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return response({ task: { id: 'exec-1', status: 'queued', prompt: body.prompt, [field]: bindingMetadata().anoBinding } }, 201);
    });
    assert.equal((await host.dispatch(call())).executionId, 'exec-1');
  }
  const opaque = adapter(async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return response({ task: { id: 'exec-1', status: 'queued', prompt: body.prompt, metadata: 'not-an-object' } }, 201);
  });
  assert.equal((await opaque.dispatch(call())).executionId, 'exec-1');
});

test('dispatch maps invalid, missing, and malformed responses to stable errors', async () => {
  const cases: Array<[typeof fetch, string]> = [
    [async () => response('[]'), 'LOOPFORGE_RESPONSE_INVALID'],
    [async () => response({ id: 'exec-1', status: 'queued' }), 'LOOPFORGE_BINDING_MISMATCH'],
    [async () => response({ id: 'exec-1', status: 'queued', prompt: 'bad envelope' }), 'LOOPFORGE_BINDING_MISMATCH'],
    [async () => response({ ok: false }, 500), 'LOOPFORGE_HTTP_ERROR'],
    [async () => { throw new Error('socket closed'); }, 'LOOPFORGE_NETWORK_ERROR'],
    [async () => new Response(null, { status: 204 }), 'LOOPFORGE_RESPONSE_INVALID'],
    [async () => response(''), 'LOOPFORGE_RESPONSE_INVALID'],
    [async () => response('{'), 'LOOPFORGE_RESPONSE_INVALID'],
  ];
  for (const [fetchImpl, code] of cases) {
    await assert.rejects(adapter(fetchImpl).dispatch(call()), (error: unknown) => error instanceof LoopForgeAdapterError && error.code === code);
  }
});

test('observe and cancel fail closed on wrong task, bad state and missing bindings', async () => {
  const host = adapter(async (_input, init) => {
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return response(createdTask(body.prompt), 201);
    }
    return response(createdTask(PROMPT, { id: 'other', status: 'success' }));
  });
  await host.dispatch(call());
  await assert.rejects(host.observe('exec-1'), (error: unknown) => error instanceof LoopForgeBindingMismatchError);
  await assert.rejects(host.cancel('', 'reason'), (error: unknown) => error instanceof LoopForgeBindingMismatchError);
  await assert.rejects(host.cancel('missing', 'reason'), (error: unknown) => error instanceof LoopForgeBindingMismatchError);

  let failedEnvelope = '';
  const failed = adapter(async (_input, init) => {
    if (init?.method === 'POST') {
      failedEnvelope = String(JSON.parse(String(init.body)).prompt);
      return response(createdTask(failedEnvelope), 201);
    }
    return response(createdTask(failedEnvelope, { status: 'failed', error: 'boom' }));
  });
  await failed.dispatch(call());
  assert.deepEqual(await failed.observe('exec-1'), {
    executionId: 'exec-1', state: 'failed', executorId: 'loopforge-runner:runner-1',
    planDigest: PLAN, sourceDigest: SOURCE, detail: 'boom',
  });
});

test('configuration refuses malformed URLs and unavailable fetch', async () => {
  for (const options of [
    { baseUrl: 'not a url', token: 'secret' },
    { baseUrl: 'http://loopforge.invalid', token: 'secret' },
    { baseUrl: 'https://loopforge.invalid', token: '' },
    { baseUrl: 'https://loopforge.invalid', token: 'secret', fetch: 42 as unknown as typeof fetch },
  ]) {
    const host = new LoopForgeHostSessionAdapter(options);
    await assert.rejects(host.dispatch(call()), (error: unknown) => error instanceof LoopForgeAdapterError && error.code === 'LOOPFORGE_CONFIGURATION_MISSING');
  }
});

function activationDecision(verdict: 'activate' | 'hold'): DagActivationEvidence {
  return { decisionId: 'decision-1', decision: { verdict } } as unknown as DagActivationEvidence;
}
const activationRequest = { taskId: 'task-1', planDigest: PLAN, sourceDigest: SOURCE, prompt: PROMPT, tokens: 10, timeoutMs: 5_000, permissions: ['read'], allowedPermissions: ['read'] };

test('DAG activation runner is explicit-only and handles static, factory and failure paths', async () => {
  let calls = 0;
  const dispatchHost = adapter(async (_input, init) => {
    calls += 1;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return response(createdTask(body.prompt), 201);
  });
  const hold = createLoopForgeDagActivationRunner(dispatchHost, activationRequest);
  assert.equal((await hold.activate({} as DagActivationInput, activationDecision('hold'))).ok, false);
  assert.equal(calls, 0);

  const staticRunner = createLoopForgeDagActivationRunner(dispatchHost, activationRequest);
  assert.equal((await staticRunner.activate({} as DagActivationInput, activationDecision('activate'))).ok, true);
  const factoryRunner = createLoopForgeDagActivationRunner(dispatchHost, (input, decision) => {
    assert.equal(decision.decisionId, 'decision-1');
    assert.deepEqual(input, {});
    return activationRequest;
  });
  assert.equal((await factoryRunner.activate({} as DagActivationInput, activationDecision('activate'))).ok, true);
  const throwing = { provider: 'loopforge', dispatch: async () => { throw new Error('dispatch failed'); }, observe: async () => { throw new Error('unused'); }, cancel: async () => { throw new Error('unused'); } } as unknown as HostSessionAdapter;
  const failed = createLoopForgeDagActivationRunner(throwing, activationRequest);
  assert.deepEqual(await failed.activate({} as DagActivationInput, activationDecision('activate')), { ok: false, detail: 'dispatch failed' });
});

test('observe maps every supported state and rejects unknown or missing states', async () => {
  const expected: Record<string, HostExecutionObservation['state']> = {
    queued: 'running', leased: 'running', running: 'running', success: 'succeeded', failed: 'failed', canceled: 'cancelled',
  };
  for (const [status, state] of Object.entries(expected)) {
    let envelope = '';
    const host = adapter(async (_input, init) => {
      if (init?.method === 'POST') {
        envelope = String(JSON.parse(String(init.body)).prompt);
        return response(createdTask(envelope), 201);
      }
      return response(createdTask(envelope, { status, ...(status === 'failed' ? { error: 'failed detail' } : { result: 'ok' }) }));
    });
    await host.dispatch(call());
    const observation = await host.observe('exec-1');
    assert.equal(observation.state, state);
    assert.equal(observation.detail, status === 'failed' ? 'failed detail' : 'ok');
  }
  for (const badTask of [
    { task: { id: 'exec-1', status: 'bogus', prompt: '' } },
    { task: { id: 'exec-1', prompt: '' } },
  ]) {
    let envelope = '';
    const host = adapter(async (_input, init) => {
      if (init?.method === 'POST') {
        envelope = String(JSON.parse(String(init.body)).prompt);
        return response(createdTask(envelope), 201);
      }
      return response({ task: { ...badTask.task, prompt: envelope } });
    });
    await host.dispatch(call());
    await assert.rejects(host.observe('exec-1'), (error: unknown) => error instanceof LoopForgeAdapterError && error.code === 'LOOPFORGE_RESPONSE_INVALID');
  }
});

test('dispatch rejects runner and optional metadata binding drift, and malformed prompt envelopes', async () => {
  for (const task of [
    { task: { id: 'exec-1', status: 'queued', prompt: 'ANO_BINDING_V1 bad\nx', runnerId: 'other', metadata: bindingMetadata() } },
    { task: { id: 'exec-1', status: 'queued', prompt: 'ANO_BINDING_V1 bad\nx', metadata: { anoBinding: { ...bindingMetadata().anoBinding, taskId: 'other' } } } },
  ]) {
    let envelope = '';
    const host = adapter(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      envelope = String(body.prompt);
      return response({ task: { ...task.task, prompt: envelope } }, 201);
    });
    await assert.rejects(host.dispatch(call()), (error: unknown) => error instanceof LoopForgeBindingMismatchError);
  }
  for (const prompt of ['no newline', 'WRONG_HEADER\nbody', 'ANO_BINDING_V1 {\nbody', `ANO_BINDING_V1 ${JSON.stringify({ schema: 'wrong' })}\nbody`]) {
    let envelope = '';
    const host = adapter(async (_input, init) => {
      if (init?.method === 'POST') {
        envelope = String(JSON.parse(String(init.body)).prompt);
        return response(createdTask(envelope), 201);
      }
      return response({ task: { id: 'exec-1', status: 'success', prompt } });
    });
    await host.dispatch(call());
    await assert.rejects(host.observe('exec-1'), (error: unknown) => error instanceof LoopForgeBindingMismatchError);
  }
});

test('dispatch rejects a task whose runner differs from the configured runner', async () => {
  const host = adapter(async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return response({ task: { id: 'exec-1', status: 'queued', prompt: body.prompt, runnerId: 'other', metadata: bindingMetadata() } }, 201);
  });
  await assert.rejects(host.dispatch(call()), (error: unknown) => error instanceof LoopForgeBindingMismatchError);
});

test('capability evidence verifier rejects malformed artifacts and accepts array operations', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ano-loopforge-probe-coverage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = {
    schema: LOOPFORGE_PROBE_ARTIFACT_SCHEMA, status: 'success', provider: 'loopforge',
    authorizationScope: 'management:runners', observedAt: '2026-12-19T00:00:00.000Z',
    operations: { create: true, dispatch: { ok: true }, observe: true, cancel: { success: true }, permissionBridge: { status: 'succeeded' } },
  };
  const evidence = { kind: 'runtime-probe' as const, reference: 'probe.json', observedAt: base.observedAt };
  const verifier = createLoopForgeCapabilityEvidenceVerifier({ artifactRoot: root });
  await writeFile(join(root, 'probe.json'), JSON.stringify({ ...base, operations: [
    { name: 'create', status: 'success' }, { name: 'dispatch', ok: true }, { name: 'observe', success: true },
    { name: 'cancel', status: 'succeeded' }, { name: 'permissionBridge', success: true }, { invalid: true },
  ] }));
  assert.equal(verifier({ provider: 'loopforge', authorizationScope: 'management:runners', evidence }), true);
  const mutations = [
    { ...base, schema: 'wrong' },
    { ...base, status: 'failed' },
    { ...base, provider: 'other' },
    { ...base, authorizationScope: 'other' },
    { ...base, observedAt: '2026-12-19T00:01:00.000Z' },
    { ...base, operations: { create: true } },
    { ...base, operations: [{ name: 'create', status: 'success' }, { invalid: true }] },
  ];
  for (const [index, artifact] of mutations.entries()) {
    const file = `mutation-${index}.json`;
    await writeFile(join(root, file), JSON.stringify(artifact));
    assert.equal(verifier({ provider: 'loopforge', authorizationScope: 'management:runners', evidence: { ...evidence, reference: file } }), false);
  }
  await writeFile(join(root, 'broken.json'), '{');
  assert.equal(verifier({ provider: 'loopforge', authorizationScope: 'management:runners', evidence: { ...evidence, reference: 'broken.json' } }), false);
  assert.equal(verifier({ provider: 'loopforge', authorizationScope: 'management:runners', evidence: { ...evidence, reference: 'missing.json' } }), false);
  const missingRoot = createLoopForgeCapabilityEvidenceVerifier({ artifactRoot: join(root, 'missing-root') });
  assert.equal(missingRoot({ provider: 'loopforge', authorizationScope: 'management:runners', evidence }), false);
});

test('acceptance verifier rejects every broken binding and accepts the matching report', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ano-loopforge-coverage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const receipt: HostExecutionReceipt = {
    schema: 'ano.host-execution-receipt/1', taskId: 'task-1', attempt: 1, executionId: 'exec-1',
    executorId: 'executor-1', leaseId: 'lease-1', idempotencyKey: 'idem-1', planDigest: PLAN,
    sourceDigest: SOURCE, promptDigest: PROMPT_DIGEST, dispatchedAt: '2026-12-19T00:00:00.000Z', timeoutMs: 5_000,
  };
  const observation: HostExecutionObservation = { executionId: 'exec-1', state: 'succeeded', executorId: 'executor-1', planDigest: PLAN, sourceDigest: SOURCE };
  const report = {
    schema: LOOPFORGE_ACCEPTANCE_REPORT_SCHEMA, status: 'success', taskId: 'task-1', executionId: 'exec-1',
    planDigest: PLAN, sourceDigest: SOURCE, verifierId: 'verifier-1', executorId: 'executor-1',
    createdAt: '2026-12-19T00:01:00.000Z', observation, receipt,
  };
  const reportDigest = sha256Hex(canonicalJson(report));
  await writeFile(join(root, 'report.json'), JSON.stringify(report));
  const acceptance = { evidenceId: 'e', verifierId: 'verifier-1', reportDigest, reportCreatedAt: report.createdAt, sourceDigest: SOURCE, planDigest: PLAN, reportReference: 'report.json' };
  const verifier = createLoopForgeAcceptanceVerifier({ artifactRoot: root });
  assert.equal(verifier({ receipt, observation, acceptance }), true);
  const mutations = [
    { ...acceptance, reportReference: undefined },
    { ...acceptance, reportDigest: 'not-a-digest' },
    { ...acceptance, reportReference: 'report.json?query=1' },
    { ...acceptance, reportReference: '/tmp/outside.json' },
    { ...acceptance, reportCreatedAt: 'not-a-date' },
    { ...acceptance, verifierId: 'executor-1' },
  ];
  for (const mutation of mutations) assert.equal(verifier({ receipt, observation, acceptance: mutation as unknown as typeof acceptance }), false);
  assert.equal(verifier({ receipt, observation: { ...observation, state: 'running' }, acceptance }), false);
  const wrapped = createLoopForgeAcceptanceVerifierForReport('report.json', { artifactRoot: root });
  assert.equal(wrapped({ receipt, observation, acceptance }), true);
});
