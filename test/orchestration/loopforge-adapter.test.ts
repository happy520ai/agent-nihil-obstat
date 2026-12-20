import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalJson, sha256Hex } from '../../src/connect/canonical.ts';
import {
  LoopForgeAdapterError,
  LoopForgeBindingMismatchError,
  LoopForgeHostSessionAdapter,
} from '../../src/orchestration/loopforge-adapter.ts';
import {
  createLoopForgeAcceptanceVerifier,
  createLoopForgeCapabilityEvidenceVerifier,
  LOOPFORGE_ACCEPTANCE_REPORT_SCHEMA,
  LOOPFORGE_PROBE_ARTIFACT_SCHEMA,
} from '../../src/orchestration/loopforge-verifiers.ts';
import type { HostDispatchCall, HostExecutionObservation, HostExecutionReceipt } from '../../src/orchestration/host-executor.ts';

const PLAN = 'a'.repeat(64);
const SOURCE = 'b'.repeat(64);
const PROMPT = 'run the bounded task';
const PROMPT_DIGEST = sha256Hex(PROMPT);

function dispatchCall(overrides: Partial<HostDispatchCall> = {}): HostDispatchCall {
  return {
    schema: 'ano.host-dispatch-call/1',
    taskId: 'task-1',
    attempt: 1,
    leaseId: 'lease-1',
    idempotencyKey: 'idem-1',
    planDigest: PLAN,
    sourceDigest: SOURCE,
    prompt: PROMPT,
    promptDigest: PROMPT_DIGEST,
    tokens: 10,
    timeoutMs: 5_000,
    permissions: ['read'],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('missing LoopForge baseUrl or token fails closed before a host call', async () => {
  const calls: Request[] = [];
  const fetchMock: typeof fetch = async (input, init) => {
    calls.push(new Request(input, init));
    return jsonResponse({});
  };
  const adapter = new LoopForgeHostSessionAdapter({ fetch: fetchMock, runnerId: 'runner-1' });
  await assert.rejects(
    adapter.dispatch(dispatchCall()),
    (error: unknown) => error instanceof LoopForgeAdapterError
      && error.code === 'LOOPFORGE_CONFIGURATION_MISSING',
  );
  assert.equal(calls.length, 0);

  const configured = new LoopForgeHostSessionAdapter({
    baseUrl: 'https://loopforge.invalid',
    token: 'secret',
    runnerId: 'runner-1',
    fetch: fetchMock,
  });
  await assert.rejects(
    configured.dispatch(dispatchCall()),
    (error: unknown) => error instanceof LoopForgeAdapterError
      && error.code === 'LOOPFORGE_RESPONSE_INVALID',
  );
  assert.equal(calls.length, 1);
});

test('management POST/GET/cancel binds task, plan, source and prompt digests', async () => {
  const requests: Array<{ url: string; method: string; headers: Headers; body: JsonRecord | null }> = [];
  type JsonRecord = Record<string, unknown>;
  const fetchMock: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const raw = await request.text();
    requests.push({
      url: request.url,
      method: request.method,
      headers: request.headers,
      body: raw === '' ? null : JSON.parse(raw) as JsonRecord,
    });
    if (request.method === 'POST' && request.url.endsWith('/api/runners/tasks')) {
      const body = requests.at(-1)?.body as JsonRecord;
      return jsonResponse({
        id: 'exec-1',
        runnerId: 'runner-1',
        status: 'queued',
        prompt: String(body.prompt),
      }, 201);
    }
    if (request.method === 'GET') {
      return jsonResponse({
        id: 'exec-1',
        runnerId: 'runner-1',
        status: 'success',
        prompt: requests[0]?.body && typeof (requests[0].body as JsonRecord).prompt === 'string'
          ? (requests[0].body as JsonRecord).prompt
          : '',
        result: 'verified',
      });
    }
    return jsonResponse({ ok: true });
  };

  const adapter = new LoopForgeHostSessionAdapter({
    baseUrl: 'https://loopforge.invalid/',
    token: 'runner-token',
    runnerId: 'runner-1',
    fetch: fetchMock,
  });
  const ack = await adapter.dispatch(dispatchCall());
  assert.deepEqual(ack, { executionId: 'exec-1', executorId: 'loopforge-runner:runner-1' });
  const posted = requests[0];
  assert.ok(posted);
  assert.equal(posted.url, 'https://loopforge.invalid/api/runners/tasks');
  assert.equal(posted.method, 'POST');
  assert.equal(posted.headers.get('authorization'), 'Bearer runner-token');
  assert.equal((posted.body as JsonRecord).runnerId, 'runner-1');
  assert.equal((posted.body as JsonRecord).maxAttempts, 1);
  assert.equal((posted.body as JsonRecord).idempotencyKey, 'idem-1');
  assert.equal((posted.body as JsonRecord).metadata, undefined);
  const encoded = String((posted.body as JsonRecord).prompt);
  assert.ok(encoded.startsWith('ANO_BINDING_V1 '));
  const separator = encoded.indexOf('\n');
  const binding = JSON.parse(encoded.slice('ANO_BINDING_V1 '.length, separator)) as JsonRecord;
  assert.deepEqual(binding, { schema: 'ano.loopforge-host-adapter/1', taskId: 'task-1', planDigest: PLAN, sourceDigest: SOURCE, promptDigest: PROMPT_DIGEST, prompt: PROMPT });

  const observation = await adapter.observe('exec-1');
  assert.deepEqual(observation, {
    executionId: 'exec-1',
    state: 'succeeded',
    executorId: 'loopforge-runner:runner-1',
    planDigest: PLAN,
    sourceDigest: SOURCE,
    detail: 'verified',
  });
  await adapter.cancel('exec-1', 'controller timeout');
  assert.deepEqual(requests.map(request => request.method), ['POST', 'GET', 'POST']);
  assert.equal(requests[1]?.url, 'https://loopforge.invalid/api/runners/tasks/exec-1');
  assert.equal(requests[2]?.url, 'https://loopforge.invalid/api/runners/tasks/exec-1/cancel');
  assert.deepEqual(requests[2]?.body, { reason: 'controller timeout' });
});

test('cancel refuses an execution without a local dispatch binding', async () => {
  let calls = 0;
  const fetchMock: typeof fetch = async () => {
    calls += 1;
    return jsonResponse({ ok: true });
  };
  const adapter = new LoopForgeHostSessionAdapter({ baseUrl: 'https://loopforge.invalid', token: 'secret', fetch: fetchMock });
  await assert.rejects(
    adapter.cancel('foreign-execution', 'operator request'),
    (error: unknown) => error instanceof LoopForgeBindingMismatchError,
  );
  assert.equal(calls, 0);
});

test('LoopForge refuses plaintext or credential-bearing base URLs before a host call', async () => {
  let calls = 0;
  const fetchMock: typeof fetch = async () => {
    calls += 1;
    return jsonResponse({});
  };
  for (const baseUrl of ['http://loopforge.invalid', 'https://user:pass@loopforge.invalid']) {
    const adapter = new LoopForgeHostSessionAdapter({ baseUrl, token: 'secret', fetch: fetchMock });
    await assert.rejects(
      adapter.dispatch(dispatchCall()),
      (error: unknown) => error instanceof LoopForgeAdapterError && error.code === 'LOOPFORGE_CONFIGURATION_MISSING',
    );
  }
  assert.equal(calls, 0);
});
test('GET binding drift is rejected instead of becoming an observation', async () => {
  let phase = 0;
  const fetchMock: typeof fetch = async (_input, init) => {
    phase += 1;
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return jsonResponse({ id: 'exec-1', status: 'queued', prompt: body.prompt }, 201);
    }
    return jsonResponse({ id: 'exec-1', status: 'success', prompt: 'ANO_BINDING_V1 {"schema":"tampered"}\\ntampered prompt' });
  };
  const adapter = new LoopForgeHostSessionAdapter({ baseUrl: 'https://loopforge.invalid', token: 'secret', runnerId: 'runner-1', fetch: fetchMock });
  await adapter.dispatch(dispatchCall());
  await assert.rejects(adapter.observe('exec-1'), (error: unknown) => error instanceof LoopForgeBindingMismatchError);
  assert.equal(phase, 2);
});

test('probe artifact verifier requires all LoopForge operations and matching evidence', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ano-loopforge-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const artifact = {
    schema: LOOPFORGE_PROBE_ARTIFACT_SCHEMA,
    status: 'success',
    provider: 'loopforge',
    authorizationScope: 'management:runners',
    observedAt: '2026-12-19T00:00:00.000Z',
    operations: {
      create: { status: 'success' },
      dispatch: { ok: true },
      observe: true,
      cancel: { success: true },
      permissionBridge: { status: 'succeeded' },
    },
  };
  await writeFile(join(root, 'probe.json'), JSON.stringify(artifact));
  const verifier = createLoopForgeCapabilityEvidenceVerifier({ artifactRoot: root });
  const evidence = {
    kind: 'runtime-probe' as const,
    reference: 'probe.json',
    observedAt: artifact.observedAt,
  };
  assert.equal(verifier({ provider: 'loopforge', authorizationScope: 'management:runners', evidence }), true);
  assert.equal(verifier({ provider: 'other', authorizationScope: 'management:runners', evidence }), false);
  const incomplete = { ...artifact, operations: { ...artifact.operations, cancel: false } };
  await writeFile(join(root, 'incomplete.json'), JSON.stringify(incomplete));
  assert.equal(verifier({ provider: 'loopforge', authorizationScope: 'management:runners', evidence: { ...evidence, reference: 'incomplete.json' } }), false);
});

test('probe artifact verifier rejects a symlink that resolves outside artifactRoot', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ano-loopforge-probe-root-'));
  const outside = await mkdtemp(join(tmpdir(), 'ano-loopforge-probe-outside-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const artifact = {
    schema: LOOPFORGE_PROBE_ARTIFACT_SCHEMA,
    status: 'success',
    provider: 'loopforge',
    authorizationScope: 'management:runners',
    operations: { create: true, dispatch: true, observe: true, cancel: true, permissionBridge: true },
  };
  await writeFile(join(outside, 'probe.json'), JSON.stringify(artifact));
  await symlink(outside, join(root, 'linked'), 'junction');
  const verifier = createLoopForgeCapabilityEvidenceVerifier({ artifactRoot: root });
  assert.equal(verifier({
    provider: 'loopforge',
    authorizationScope: 'management:runners',
    evidence: { kind: 'runtime-probe', reference: 'linked/probe.json', observedAt: '2026-12-19T00:00:00.000Z' },
  }), false);
});

test('acceptance verifier checks independent report digest and execution bindings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ano-loopforge-acceptance-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const receipt: HostExecutionReceipt = {
    schema: 'ano.host-execution-receipt/1',
    taskId: 'task-1',
    attempt: 1,
    executionId: 'exec-1',
    executorId: 'loopforge-runner:runner-1',
    leaseId: 'lease-1',
    idempotencyKey: 'idem-1',
    planDigest: PLAN,
    sourceDigest: SOURCE,
    promptDigest: PROMPT_DIGEST,
    dispatchedAt: '2026-12-19T00:00:00.000Z',
    timeoutMs: 5_000,
  };
  const observation: HostExecutionObservation = {
    executionId: 'exec-1',
    state: 'succeeded',
    executorId: receipt.executorId,
    planDigest: PLAN,
    sourceDigest: SOURCE,
  };
  const report = {
    schema: LOOPFORGE_ACCEPTANCE_REPORT_SCHEMA,
    status: 'success',
    taskId: receipt.taskId,
    executionId: receipt.executionId,
    planDigest: PLAN,
    sourceDigest: SOURCE,
    verifierId: 'independent-verifier',
    executorId: receipt.executorId,
    createdAt: '2026-12-19T00:01:00.000Z',
    observation,
    receipt,
  };
  const reportDigest = sha256Hex(canonicalJson(report));
  await writeFile(join(root, 'report.json'), JSON.stringify(report));
  const acceptance = {
    evidenceId: 'evidence-1',
    verifierId: 'independent-verifier',
    reportDigest,
    reportCreatedAt: report.createdAt,
    sourceDigest: SOURCE,
    planDigest: PLAN,
    reportReference: 'report.json',
  };
  const verifier = createLoopForgeAcceptanceVerifier({ artifactRoot: root });
  assert.equal(verifier({ receipt, observation, acceptance }), true);
  assert.equal(verifier({ receipt, observation, acceptance: { ...acceptance, reportCreatedAt: '2026-12-19T00:02:00.000Z' } }), false);
  assert.equal(verifier({ receipt, observation, acceptance: { ...acceptance, reportDigest: 'f'.repeat(64) } }), false);
  assert.equal(verifier({ receipt, observation: { ...observation, sourceDigest: 'c'.repeat(64) }, acceptance }), false);
});
