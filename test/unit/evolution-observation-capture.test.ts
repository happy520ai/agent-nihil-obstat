import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCapabilityAsset, type CapabilityAssetDraft, type ToolCapabilityAsset } from '../../src/capabilities/asset-contract.ts';
import { ToolRuntime, ToolRuntimeError, type TrustedToolDefinition } from '../../src/capabilities/tool-runtime.ts';
import {
  createEvolutionContext,
  type EvolutionContextCore,
  type Observation,
} from '../../src/evolution/contracts.ts';
import {
  LocalObservationRecorder,
  ObservationJournalIntegrityError,
  observationIdForSource,
} from '../../src/evolution/observation-recorder.ts';
import { Ledger } from '../../src/ledger/ledger.ts';

const NOW = '2026-12-27T12:00:00.000Z';
const CONTEXT_CORE: EvolutionContextCore = {
  project_id: 'project-local',
  tenant_id: 'tenant-synthetic',
  task_id: 'task-observation',
  run_id: 'run-001',
  correlation_id: 'corr-001',
  snapshot_digest: 'a'.repeat(64),
  task_family: 'observation-test',
  risk: 'low',
  model_id: 'model-local',
  model_version: '1.0.0',
  tool_version: '1.0.0',
  schema_version: '1.0.0',
  policy_version: '1.0.0',
};
const CONTEXT = createEvolutionContext(CONTEXT_CORE);
const OBSERVATION: Observation = {
  observation_id: observationIdForSource('01J-EVENT-001'),
  context_digest: CONTEXT.context_digest,
  recorded_at: NOW,
  event_kind: 'tool_succeeded',
  source_ref: { source_id: '01J-EVENT-001', source_digest: 'b'.repeat(64) },
};

async function withRecorder(run: (root: string, recorder: LocalObservationRecorder) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'ano-evolution-observation-'));
  try {
    await run(root, LocalObservationRecorder.open(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('local journal appends, fsyncs and replays hash-chained minimal observations', async () => {
  await withRecorder(async (_root, recorder) => {
    const result = await recorder.record({ context: CONTEXT, observation: OBSERVATION, source_hlc: `1:0:${'a'.repeat(64)}` });
    assert.equal(result.status, 'stored');
    const replayed = await recorder.replay();
    assert.equal(replayed.length, 1);
    assert.equal(replayed[0]?.observation.observation_id, OBSERVATION.observation_id);
    assert.equal(replayed[0]?.previous_hash, '0'.repeat(64));
    assert.match(replayed[0]?.record_hash ?? '', /^[a-f0-9]{64}$/u);
    const bytes = readFileSync(recorder.journalPath, 'utf8');
    assert.ok(bytes.endsWith('\n'));
    assert.equal(bytes.includes('raw_output'), false);
    assert.equal(bytes.includes('prompt'), false);
  });
});

test('same observation replay is idempotent and changed content conflicts', async () => {
  await withRecorder(async (_root, recorder) => {
    assert.equal((await recorder.record({ context: CONTEXT, observation: OBSERVATION })).status, 'stored');
    const duplicate = await recorder.record({ context: CONTEXT, observation: OBSERVATION });
    assert.equal(duplicate.status, 'duplicate');
    const replayWithNewLocalTimestamp = await recorder.record({
      context: CONTEXT,
      observation: { ...OBSERVATION, recorded_at: '2026-12-27T12:30:00.000Z' },
    });
    assert.equal(replayWithNewLocalTimestamp.status, 'duplicate');
    const conflicting: Observation = {
      ...OBSERVATION,
      source_ref: { ...OBSERVATION.source_ref, source_digest: 'c'.repeat(64) },
    };
    assert.deepEqual(await recorder.record({ context: CONTEXT, observation: conflicting }), {
      status: 'failed', code: 'IDEMPOTENCY_CONFLICT',
    });
    assert.equal((await recorder.replay()).length, 1);
  });
});

test('journal binds a single project/tenant and rejects source HLC actor text', async () => {
  await withRecorder(async (_root, recorder) => {
    assert.deepEqual(await recorder.record({ context: CONTEXT, observation: OBSERVATION, source_hlc: '1:0:actor-text' }), {
      status: 'not_collected', code: 'CONTEXT_INVALID',
    });
    assert.equal((await recorder.record({ context: CONTEXT, observation: OBSERVATION, source_hlc: `1:0:${'a'.repeat(64)}` })).status, 'stored');
    const other = createEvolutionContext({ ...CONTEXT_CORE, project_id: 'project-other' });
    const otherObservation = { ...OBSERVATION, source_ref: { ...OBSERVATION.source_ref, source_id: 'other-project-event' }, observation_id: observationIdForSource('other-project-event'), context_digest: other.context_digest };
    assert.deepEqual(await recorder.record({ context: other, observation: otherObservation }), {
      status: 'not_collected', code: 'CONTEXT_MISMATCH',
    });
    assert.equal((await recorder.replay()).length, 1);
  });
});

test('context mismatch and raw payload extras are not collected', async () => {
  await withRecorder(async (_root, recorder) => {
    const otherContext = createEvolutionContext({ ...CONTEXT_CORE, tenant_id: 'tenant-other' });
    assert.deepEqual(await recorder.record({ context: otherContext, observation: OBSERVATION }), {
      status: 'not_collected', code: 'CONTEXT_MISMATCH',
    });
    const unsafe = { ...OBSERVATION, raw_output: 'synthetic-sensitive-test-value' } as Observation;
    assert.deepEqual(await recorder.record({ context: CONTEXT, observation: unsafe }), {
      status: 'not_collected', code: 'CONTEXT_INVALID',
    });
    assert.equal(existsSync(recorder.journalPath), false);
  });
});

test('journal replay rejects modified record bytes and broken hash chains', async () => {
  await withRecorder(async (_root, recorder) => {
    assert.equal((await recorder.record({ context: CONTEXT, observation: OBSERVATION })).status, 'stored');
    const bytes = readFileSync(recorder.journalPath, 'utf8');
    writeFileSync(recorder.journalPath, bytes.replace('tool_succeeded', 'tool_failed'), 'utf8');
    await assert.rejects(recorder.replay(), ObservationJournalIntegrityError);
    assert.deepEqual(await recorder.record({ context: CONTEXT, observation: OBSERVATION }), {
      status: 'failed', code: 'JOURNAL_INTEGRITY',
    });
  });
});

test('tool success, refusal and execution failure capture only digest metadata', async () => {
  await withRecorder(async (_root, recorder) => {
    const makeAsset = (id: string, permissions: readonly string[] = ['read']): ToolCapabilityAsset => createCapabilityAsset({
      schema: 'ano.capability-asset/1',
      id,
      kind: 'tool',
      version: '1.0.0',
      content_digest: '0'.repeat(64),
      owner_or_source: { owner: 'synthetic-test', source_ref: 'fixture://observation/tool' },
      status: 'active',
      review_or_test_ref: 'test://observation-capture',
      created_at: '2026-01-01T00:00:00.000Z',
      effective_from: '2026-01-01T00:00:00.000Z',
      effective_to: null,
      compatibility: { contract_major: 1, minimum_runtime_version: '1.0.0' },
      content: {
        summary: 'synthetic observation capture test',
        input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false },
        output_schema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
        permissions: [...permissions] as ('read' | 'write' | 'external_send')[],
        side_effects: ['none'] as ('none' | 'business_write' | 'external_send' | 'publish')[],
      },
    } as unknown as CapabilityAssetDraft) as ToolCapabilityAsset;
    const definition = (asset: ToolCapabilityAsset, dispatch: (input: unknown) => unknown | Promise<unknown>): TrustedToolDefinition => ({ asset, dispatch });
    const secretMarker = 'SYNTHETIC-SECRET-DO-NOT-PERSIST';
    const runtime = new ToolRuntime(CONTEXT.project_id, recorder, CONTEXT.tenant_id);
    runtime.register(definition(makeAsset('tool.success'), input => ({ value: `${secretMarker}:${String((input as { key: string }).key)}` })));
    runtime.register(definition(makeAsset('tool.refused', ['write']), () => ({ value: 'unreachable' })));
    runtime.register(definition(makeAsset('tool.failed'), input => { throw new Error(`${secretMarker}:${String((input as { key: string }).key)}`); }));
    runtime.register(definition(makeAsset('tool.invalid-output'), () => ({ value: 7 as unknown as string })));

    const success = await runtime.call({ tool_id: 'tool.success', input: { key: secretMarker }, caller: { project_id: CONTEXT.project_id } }, NOW, CONTEXT);
    assert.equal(success.evidence.observation_status?.status, 'stored');
    const repeatedCall = await runtime.call({ tool_id: 'tool.success', input: { key: secretMarker }, caller: { project_id: CONTEXT.project_id } }, NOW, CONTEXT);
    assert.equal(repeatedCall.evidence.observation_status?.status, 'stored');
    const idempotentRequest = { tool_id: 'tool.success', input: { key: 'idempotent' }, caller: { project_id: CONTEXT.project_id }, idempotency_key: 'idempotency-1' };
    const idempotentFirst = await runtime.call(idempotentRequest, NOW, CONTEXT);
    const idempotentReplay = await runtime.call(idempotentRequest, '2026-12-27T12:01:00.000Z', CONTEXT);
    assert.equal(idempotentFirst.evidence.observation_status?.status, 'stored');
    assert.deepEqual(idempotentReplay.evidence.observation_status, { status: 'not_collected', code: 'REPLAYED' });
    await assert.rejects(
      () => runtime.call({ tool_id: 'tool.refused', input: { key: 'x' }, caller: { project_id: CONTEXT.project_id } }, NOW, CONTEXT),
      (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_WRITE_DENIED' && error.observation_status?.status === 'stored',
    );
    await assert.rejects(
      () => runtime.call({ tool_id: 'tool.failed', input: { key: 'x' }, caller: { project_id: CONTEXT.project_id }, idempotency_key: 'same-failed-call' }, NOW, CONTEXT),
      (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_EXECUTION_FAILED' && error.observation_status?.status === 'stored',
    );
    await assert.rejects(
      () => runtime.call({ tool_id: 'tool.failed', input: { key: 'y' }, caller: { project_id: CONTEXT.project_id }, idempotency_key: 'same-failed-call' }, NOW, CONTEXT),
      (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_EXECUTION_FAILED' && error.observation_status?.status === 'stored',
    );
    await assert.rejects(
      () => runtime.call({ tool_id: 'tool.invalid-output', input: { key: 'x' }, caller: { project_id: CONTEXT.project_id } }, NOW, CONTEXT),
      (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_OUTPUT_INVALID' && error.observation_status?.status === 'stored',
    );
    const records = await recorder.replay();
    assert.deepEqual(records.map(record => record.observation.event_kind), ['tool_succeeded', 'tool_succeeded', 'tool_succeeded', 'tool_refused', 'tool_failed', 'tool_failed', 'tool_failed']);
    const mismatchedContext = createEvolutionContext({ ...CONTEXT_CORE, project_id: 'project-other' });
    const mismatchResult = await runtime.call({ tool_id: 'tool.success', input: { key: 'x' }, caller: { project_id: CONTEXT.project_id } }, NOW, mismatchedContext);
    assert.deepEqual(mismatchResult.evidence.observation_status, { status: 'not_collected', code: 'CONTEXT_MISMATCH' });
    const mismatchedTenant = createEvolutionContext({ ...CONTEXT_CORE, tenant_id: 'tenant-other' });
    const tenantMismatchResult = await runtime.call({ tool_id: 'tool.success', input: { key: 'x' }, caller: { project_id: CONTEXT.project_id } }, NOW, mismatchedTenant);
    assert.deepEqual(tenantMismatchResult.evidence.observation_status, { status: 'not_collected', code: 'CONTEXT_MISMATCH' });
    const missingContextResult = await runtime.call({ tool_id: 'tool.success', input: { key: 'x' }, caller: { project_id: CONTEXT.project_id } }, NOW);
    assert.deepEqual(missingContextResult.evidence.observation_status, { status: 'not_collected', code: 'CONTEXT_INVALID' });
    const journal = readFileSync(recorder.journalPath, 'utf8');
    assert.equal(journal.includes(secretMarker), false);
  });
});

test('tool observer failure does not replay dispatch or suppress the tool result', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ano-evolution-observation-'));
  try {
    const badRecorder = {
      record: async () => ({ status: 'failed', code: 'JOURNAL_IO' } as const),
      replay: async () => [],
    };
    const asset = createCapabilityAsset({
      schema: 'ano.capability-asset/1', id: 'tool.once', kind: 'tool', version: '1.0.0',
      owner_or_source: { owner: 'synthetic-test', source_ref: 'fixture://observation/failure' }, status: 'active',
      review_or_test_ref: 'test://observation-capture', created_at: '2026-01-01T00:00:00.000Z',
      effective_from: '2026-01-01T00:00:00.000Z', effective_to: null,
      compatibility: { contract_major: 1, minimum_runtime_version: '1.0.0' },
      content: {
        summary: 'synthetic', input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false },
        output_schema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
        permissions: ['read'], side_effects: ['none'],
      },
    } as unknown as CapabilityAssetDraft) as ToolCapabilityAsset;
    let calls = 0;
    const runtime = new ToolRuntime(CONTEXT.project_id, badRecorder, CONTEXT.tenant_id);
    runtime.register({ asset, dispatch: () => { calls += 1; return { value: 'completed-once' }; } });
    const result = await runtime.call({ tool_id: asset.id, input: { key: 'x' }, caller: { project_id: CONTEXT.project_id } }, NOW, CONTEXT);
    assert.equal(calls, 1);
    assert.deepEqual(result.value, { value: 'completed-once' });
    assert.deepEqual(result.evidence.observation_status, { status: 'failed', code: 'JOURNAL_IO' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ledger missing context reports not_collected without changing the task write', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ano-evolution-ledger-observation-missing-'));
  try {
    const recorder = LocalObservationRecorder.open(root);
    const ledger = await Ledger.open(root, { sessionId: 'session-observation-missing', observationRecorder: recorder, observationProjectId: 'ledger-synthetic' });
    const created = await ledger.createTask('task-observation', [], 'Synthetic observation task');
    assert.equal(created.task.status, 'todo');
    assert.deepEqual(created.observation_status, { status: 'not_collected', code: 'CONTEXT_INVALID' });
    assert.equal((await recorder.replay()).length, 0);
    ledger.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Ledger rejects an observation recorder rooted at a different project directory', async () => {
  const ledgerRoot = mkdtempSync(join(tmpdir(), 'ano-evolution-ledger-root-'));
  const recorderRoot = mkdtempSync(join(tmpdir(), 'ano-evolution-recorder-root-'));
  try {
    const recorder = LocalObservationRecorder.open(recorderRoot);
    await assert.rejects(
      () => Ledger.open(ledgerRoot, { observationRecorder: recorder }),
      /Observation recorder root must match Ledger root/u,
    );
  } finally {
    rmSync(ledgerRoot, { recursive: true, force: true });
    rmSync(recorderRoot, { recursive: true, force: true });
  }
});

test('ledger observer failure does not fail the durable task append', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ano-evolution-ledger-observation-failure-'));
  try {
    const failedRecorder = {
      record: async () => ({ status: 'failed', code: 'JOURNAL_IO' } as const),
      replay: async () => [],
    };
    const contextProvider = (input: { event_id: string; kind: string; task_id?: string }) => createEvolutionContext({
      ...CONTEXT_CORE,
      project_id: 'ledger-failure-project',
      task_id: input.task_id ?? 'task-observation',
      run_id: `run-${input.event_id}`,
      correlation_id: `corr-${input.event_id}`,
    });
    const ledger = await Ledger.open(root, {
      sessionId: 'session-observation-failure',
      observationRecorder: failedRecorder,
      observationProjectId: 'ledger-failure-project',
      observationTenantId: CONTEXT_CORE.tenant_id,
      observationContextProvider: contextProvider,
    });
    const created = await ledger.createTask('task-observation', [], 'Synthetic observation task');
    assert.equal(created.task.status, 'todo');
    assert.deepEqual(created.observation_status, { status: 'failed', code: 'JOURNAL_IO' });
    assert.equal(ledger.getObservationCaptureStatus(created.event!.id)?.status, 'failed');
    ledger.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ledger automatically captures committed task and Gate event metadata and replays idempotently', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ano-evolution-ledger-observation-'));
  try {
    const recorder = LocalObservationRecorder.open(root);
    const providerInputs: Array<Record<string, unknown>> = [];
    const contextProvider = (input: { event_id: string; hlc: { physical: number; logical: number; actor: string }; kind: string; task_id?: string }) => {
      providerInputs.push({ ...input });
      return createEvolutionContext({
        ...CONTEXT_CORE,
        project_id: 'ledger-synthetic',
        task_id: input.task_id ?? 'task-observation',
        run_id: `run-${input.event_id}`,
        correlation_id: `corr-${input.event_id}`,
        snapshot_digest: 'e'.repeat(64),
      });
    };
    let ledger = await Ledger.open(root, { sessionId: 'session-observation-one', observationRecorder: recorder, observationProjectId: 'ledger-synthetic', observationTenantId: CONTEXT_CORE.tenant_id, observationContextProvider: contextProvider });
    const created = await ledger.createTask('task-observation', [], 'Synthetic observation task');
    assert.equal(created.observation_status?.status, 'stored');
    const updated = await ledger.append({ kind: 'task.updated', payload: { task_id: 'task-observation', status: 'in_progress' } }, 'test:task-update:observation');
    assert.equal(updated.observation_status?.status, 'stored');
    const gate = await ledger.append({ kind: 'verify.finished', payload: { task_id: 'task-observation', ok: false, evidence_id: 'evidence-synthetic', error: 'RAW-ERROR-SECRET' } }, 'test:gate:observation');
    assert.equal(gate.observation_status?.status, 'stored');
    const beforeClose = await recorder.replay();
    assert.deepEqual(beforeClose.map(record => record.observation.event_kind), ['task_state', 'task_state', 'gate_result']);
    const journal = readFileSync(recorder.journalPath, 'utf8');
    assert.equal(journal.includes('RAW-ERROR-SECRET'), false);
    assert.equal(providerInputs.every(input => Object.keys(input).every(key => ['event_id', 'hlc', 'kind', 'task_id'].includes(key))), true);
    const sourceIds = [created.event!.id, updated.event!.id, gate.event!.id];
    ledger.close();
    ledger = await Ledger.open(root, { sessionId: 'session-observation-two', observationRecorder: recorder, observationProjectId: 'ledger-synthetic', observationTenantId: CONTEXT_CORE.tenant_id, observationContextProvider: contextProvider });
    for (const sourceId of sourceIds) assert.equal(ledger.getObservationCaptureStatus(sourceId)?.status, 'duplicate');
    assert.equal((await recorder.replay()).length, 3);
    ledger.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('source event identity remains stable across context changes and conflicts instead of duplicating', async () => {
  await withRecorder(async (_root, recorder) => {
    assert.equal(observationIdForSource('stable-source-event'), observationIdForSource('stable-source-event'));
    const first = { ...OBSERVATION, source_ref: { ...OBSERVATION.source_ref, source_id: 'stable-source-event' }, observation_id: observationIdForSource('stable-source-event') };
    assert.equal((await recorder.record({ context: CONTEXT, observation: first })).status, 'stored');
    const changedContext = createEvolutionContext({ ...CONTEXT_CORE, snapshot_digest: 'f'.repeat(64) });
    const replayedWithChangedBinding: Observation = {
      ...first,
      context_digest: changedContext.context_digest,
    };
    assert.deepEqual(await recorder.record({ context: changedContext, observation: replayedWithChangedBinding }), {
      status: 'failed', code: 'IDEMPOTENCY_CONFLICT',
    });
    assert.equal((await recorder.replay()).length, 1);
  });
});

test('confirmed local clear suppresses cleared source IDs during later Ledger replay', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ano-evolution-observation-clear-'));
  try {
    const recorder = LocalObservationRecorder.open(root, { project_id: 'ledger-synthetic', tenant_id: CONTEXT_CORE.tenant_id });
    const contextProvider = (input: { event_id: string; kind: string; task_id?: string }) => createEvolutionContext({
      ...CONTEXT_CORE,
      project_id: 'ledger-synthetic',
      task_id: input.task_id ?? 'task-observation',
      run_id: `run-${input.event_id}`,
      correlation_id: `corr-${input.event_id}`,
    });
    let ledger = await Ledger.open(root, {
      sessionId: 'session-observation-clear-one',
      observationRecorder: recorder,
      observationProjectId: 'ledger-synthetic',
      observationTenantId: CONTEXT_CORE.tenant_id,
      observationContextProvider: contextProvider,
    });
    const created = await ledger.createTask('task-observation', []);
    assert.equal(created.observation_status?.status, 'stored');
    ledger.close();
    assert.deepEqual(await recorder.clearLocalRecords({ confirm: true }), { cleared: 1, suppressed: 1 });
    assert.equal((await recorder.replay()).length, 0);
    ledger = await Ledger.open(root, {
      sessionId: 'session-observation-clear-two',
      observationRecorder: recorder,
      observationProjectId: 'ledger-synthetic',
      observationTenantId: CONTEXT_CORE.tenant_id,
      observationContextProvider: contextProvider,
    });
    assert.deepEqual(ledger.getObservationCaptureStatus(created.event!.id), { status: 'not_collected', code: 'RETENTION_BOUNDARY' });
    assert.equal((await recorder.replay()).length, 0);
    ledger.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('journal fsync fault rolls back only the new line and permits a clean retry', async () => {
  await withRecorder(async (_root, recorder) => {
    const input = { context: CONTEXT, observation: OBSERVATION };
    assert.equal((await recorder.record(input)).status, 'stored');
    const before = readFileSync(recorder.journalPath);
    const next = { context: CONTEXT, observation: { ...OBSERVATION, observation_id: observationIdForSource('later'),
      source_ref: { ...OBSERVATION.source_ref, source_id: 'later' } } };
    const original = fs.fsyncSync;
    let failed = false;
    try {
      fs.fsyncSync = fd => {
        const file = fs.fstatSync(fd);
        if (!failed && file.ino === fs.statSync(recorder.journalPath).ino && file.size > before.length) {
          failed = true;
          throw new Error('simulated journal fsync failure');
        }
        original(fd);
      };
      syncBuiltinESMExports();
      assert.deepEqual(await recorder.record(next), { status: 'failed', code: 'JOURNAL_IO' });
    } finally {
      fs.fsyncSync = original;
      syncBuiltinESMExports();
    }
    assert.ok(failed);
    assert.ok(readFileSync(recorder.journalPath).equals(before), 'the exact previous bytes must survive a failed append');
    assert.equal((await recorder.record(next)).status, 'stored');
    assert.equal((await recorder.replay()).length, 2);
    await assert.rejects(recorder.clearLocalRecords({ confirm: false as never }), /confirm/);
    assert.deepEqual(await recorder.clearLocalRecords({ confirm: true }), { cleared: 2, suppressed: 2 });
    assert.deepEqual(await recorder.clearLocalRecords({ confirm: true }), { cleared: 0, suppressed: 2 });
  });
});

test('local sidecars, journal structure, malformed records and parent replacement fail closed', async () => {
  await withRecorder(async (root, recorder) => {
    assert.throws(() => observationIdForSource(' '));
    assert.throws(() => LocalObservationRecorder.open(root, { project_id: 'private prose', tenant_id: 'fixture' }));
    assert.throws(() => LocalObservationRecorder.open(root, null as never));
    const input = { context: CONTEXT, observation: OBSERVATION };
    for (const patch of [{ observation_id: 'another' }, { candidate_id: 'unauthorized' }, { outcome_label: 'unknown' as const }]) {
      assert.deepEqual(await recorder.record({ ...input, observation: { ...OBSERVATION, ...patch } }), { status: 'not_collected', code: 'CONTEXT_INVALID' });
    }
    assert.equal((await recorder.record(input)).status, 'stored');
    const bytes = readFileSync(recorder.journalPath, 'utf8');
    const record = JSON.parse(bytes);
    for (const invalid of [bytes.trim(), 'X\n', 'null\n', '[]\n', 'x'.repeat(65537) + '\n',
      ...[{ schema: 'invalid' }, { sequence: 4 }, { extra: true }, { previous_hash: 'bad' }, { source_hlc: {} }, { record_hash: 'bad' }]
        .map(patch => JSON.stringify({ ...record, ...patch }) + '\n')]) {
      writeFileSync(recorder.journalPath, invalid);
      await assert.rejects(recorder.replay(), ObservationJournalIntegrityError);
    }
    writeFileSync(recorder.journalPath, bytes);
    const foreign = LocalObservationRecorder.open(root, { project_id: 'foreign', tenant_id: CONTEXT.tenant_id });
    await assert.rejects(foreign.replay(), ObservationJournalIntegrityError);
    assert.equal((await foreign.record(input)).status, 'failed');
    await recorder.clearLocalRecords({ confirm: true });
    for (const path of [recorder.scopePath, recorder.retentionPath]) {
      const original = readFileSync(path, 'utf8');
      const values = JSON.parse(original);
      for (const bad of ['x', 'null', '{}', JSON.stringify({ ...values, record_hash: '0'.repeat(64) }),
        JSON.stringify({ ...values, suppressed_observation_ids: ['same', 'same'] })]) {
        writeFileSync(path, bad);
        await assert.rejects(recorder.replay(), ObservationJournalIntegrityError);
      }
      writeFileSync(path, original);
    }
    const dir = join(root, '.ano', 'evolution');
    fs.renameSync(dir, join(root, '.ano', 'preserved'));
    writeFileSync(dir, 'not a directory');
    await assert.rejects(recorder.replay(), ObservationJournalIntegrityError);
    assert.deepEqual(await recorder.record(input), { status: 'failed', code: 'JOURNAL_IO' });
  });
});

test('concurrent duplicate appends serialize into one stored record plus one duplicate', async () => {
  await withRecorder(async (_root, recorder) => {
    const outcomes = await Promise.all([
      recorder.record({ context: CONTEXT, observation: OBSERVATION }),
      recorder.record({ context: CONTEXT, observation: OBSERVATION }),
    ]);
    assert.deepEqual(outcomes.map(outcome => outcome.status).sort(), ['duplicate', 'stored']);
    assert.equal((await recorder.replay()).length, 1);
  });
});
