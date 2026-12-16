import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { DashboardOperationStore, nodeDashboardOperationFs, sanitizeDashboardOperation, type DashboardOperationFs } from '../../src/surface/dashboard-operation-store.ts';

async function project(t: { after(callback: () => void | Promise<void>): void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano-dashboard-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.pm'), { recursive: true });
  await writeFile(join(root, '.pm', 'tasks.json'), JSON.stringify({ seq: 1, tasks: [] }));
  return root;
}

function record(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 1, runId: 'run-1', timestamp: '2026-12-08T00:00:00.000Z', operation: 'dashboard-current', durationMs: 5, bytes: 10, taskCount: 2, status: 'success', ...overrides };
}

test('sanitizer keeps only safe metadata and reports rejected sensitive keys', () => {
  const result = sanitizeDashboardOperation(record({
    title: 'Secret title',
    body: 'secret body',
    prompt: 'do something',
    filepath: 'src/secret.ts',
    query: 'SELECT *',
    env: { token: 'x' },
    error: 'raw exception with token abc',
    stack: 'at foo',
    extra: 'unknown',
  }));
  assert.deepEqual(result.rejected, ['title', 'body', 'prompt', 'filepath', 'query', 'env', 'error', 'stack', 'extra']);
  assert.equal(result.record.schema, 'ano.dashboard-operation.v2');
  assert.equal(result.record.operation, 'dashboard-current');
  assert.equal(result.record.taskCount, 2);
  assert.equal(result.record.status, 'success');
  for (const key of ['title', 'body', 'prompt', 'filepath', 'query', 'env', 'error', 'stack']) assert.ok(!(result.record as unknown as Record<string, unknown>)[key]);
  assert.throws(() => sanitizeDashboardOperation(record({ operation: 'secret-op' })));
  assert.throws(() => sanitizeDashboardOperation(record({ status: 'weird' })));
  assert.throws(() => sanitizeDashboardOperation({ id: 'x' }));
  const errorRecord = sanitizeDashboardOperation(record({ status: 'error', error: 'invalid filter value', errorCategory: 'invalid-input' }));
  assert.equal(errorRecord.record.errorCategory, 'invalid-input');
  assert.equal(errorRecord.record.errorCode, 'E_INVALID_INPUT');
});

test('store persists bounded records and recovers them across restarts', async (t) => {
  const root = await project(t);
  const first = new DashboardOperationStore(root, { wallClock: () => '2026-12-08T00:00:00.000Z' });
  for (let index = 0; index < 5; index++) first.record(record({ id: index + 1, timestamp: `2026-12-08T00:0${index}:00.000Z` }));
  await first.settled();
  const path = join(root, '.ano', 'dashboard', 'operations-v2.jsonl');
  const raw = await readFile(path, 'utf8');
  assert.equal(raw.trim().split('\n').length, 5);
  assert.ok(raw.includes('"operation":"dashboard-current"'));
  assert.ok(!raw.includes('title'));

  const second = new DashboardOperationStore(root, { wallClock: () => '2026-12-08T00:00:00.000Z' });
  assert.equal(second.snapshot().length, 5);
  assert.equal(second.snapshot()[0]?.id, 5);
  second.record(record({ id: 6, timestamp: '2026-12-08T00:05:00.000Z' }));
  await second.settled();
  assert.equal(second.snapshot().length, 6);
});

test('store enforces record count, age, and byte budget', async (t) => {
  const root = await project(t);
  const store = new DashboardOperationStore(root, {
    maxRecords: 3,
    maxAgeMs: 60_000,
    maxBytes: 800,
    wallClock: () => '2026-12-08T00:00:00.000Z',
  });
  const now = Date.now();
  for (let index = 0; index < 10; index++) {
    store.record(record({ id: index + 1, timestamp: new Date(now - index * 1000).toISOString(), bytes: 120 }));
  }
  await store.settled();
  assert.equal(store.snapshot().length, 3);
  assert.deepEqual(store.snapshot().map((entry) => entry.id), [10, 9, 8]);
  const persisted = await readFile(join(root, '.ano', 'dashboard', 'operations-v2.jsonl'), 'utf8');
  assert.ok(persisted.length <= 800, `persisted ${persisted.length} bytes`);
});

test('store skips malformed lines and counts them', async (t) => {
  const root = await project(t);
  const path = join(root, '.ano', 'dashboard', 'operations-v2.jsonl');
  await mkdir(join(root, '.ano', 'dashboard'), { recursive: true });
  await writeFile(path, 'not json\n{"schema":"ano.dashboard-operation.v2","id":1,"runId":"r","timestamp":"2026-12-08T00:00:00.000Z","operation":"dashboard-current","durationMs":1,"bytes":1,"taskCount":null,"status":"success"}\n{"schema":"wrong"}\n\n');
  const store = new DashboardOperationStore(root, { wallClock: () => '2026-12-08T00:00:00.000Z' });
  assert.equal(store.snapshot().length, 1);
  assert.equal(store.healthState().skippedBadLines, 2);
  assert.equal(store.snapshot()[0]?.id, 1);
});

test('startup reads only a bounded tail and compacts without unbounded history', async (t) => {
  const root = await project(t);
  const path = join(root, '.ano', 'dashboard', 'operations-v2.jsonl');
  await mkdir(dirname(path), { recursive: true });
  const lines = Array.from({ length: 50 }, (_, index) => JSON.stringify({ schema: 'ano.dashboard-operation.v2', ...record({ id: index + 1, bytes: index }) }));
  await writeFile(path, `${lines.join('\n')}\n`);
  const store = new DashboardOperationStore(root, { maxBytes: 1600, maxRecords: 1000, wallClock: () => '2026-12-08T00:00:00.000Z' });
  await store.settled();
  assert.equal(store.healthState().truncatedLoads, 1);
  assert.ok(store.snapshot(1000).length > 0);
  assert.ok(store.snapshot(1000).length < 50);
  assert.ok((await readFile(path, 'utf8')).length <= 1600);
});

test('queued appends never duplicate records when compaction runs', async (t) => {
  const root = await project(t);
  const store = new DashboardOperationStore(root, { maxBytes: 650, maxRecords: 50, wallClock: () => '2026-12-08T00:00:00.000Z' });
  for (let index = 1; index <= 12; index++) store.record(record({ id: index }));
  await store.settled();
  const raw = await readFile(join(root, '.ano', 'dashboard', 'operations-v2.jsonl'), 'utf8');
  const persisted = raw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { id: number });
  assert.equal(new Set(persisted.map((entry) => entry.id)).size, persisted.length);
  assert.deepEqual(persisted.map((entry) => entry.id), store.snapshot(1000).map((entry) => entry.id).reverse());
});

test('two processes serialize appends without losing operations', async (t) => {
  const root = await project(t);
  const first = new DashboardOperationStore(root, { maxBytes: 10_000, wallClock: () => '2026-12-08T00:00:00.000Z' });
  const second = new DashboardOperationStore(root, { maxBytes: 10_000, wallClock: () => '2026-12-08T00:00:00.000Z' });
  for (let index = 1; index <= 6; index++) {
    first.record(record({ id: index, runId: 'run-1' }));
    second.record(record({ id: index, runId: 'run-2' }));
  }
  await Promise.all([first.settled(), second.settled()]);
  const restored = new DashboardOperationStore(root, { wallClock: () => '2026-12-08T00:00:00.000Z' });
  const keys = restored.snapshot(1000).map((entry) => `${entry.runId}:${entry.id}`);
  assert.equal(keys.length, 12);
  assert.equal(new Set(keys).size, 12);
});

test('telemetry symlink targets are rejected without modifying their destination', async (t) => {
  const root = await project(t);
  const directory = join(root, '.ano', 'dashboard');
  const outside = join(root, 'outside.jsonl');
  await mkdir(directory, { recursive: true });
  await writeFile(outside, 'unchanged');
  await symlink(outside, join(directory, 'operations-v2.jsonl'), 'file');
  const store = new DashboardOperationStore(root, { wallClock: () => '2026-12-08T00:00:00.000Z' });
  store.record(record());
  await store.settled();
  assert.equal(await readFile(outside, 'utf8'), 'unchanged');
  assert.equal(store.healthState().status, 'degraded');
});

test('write failures degrade health without blocking reads', async (t) => {
  const root = await project(t);
  let failNext = false;
  const fs: DashboardOperationFs = {
    readTail: (path, maxBytes) => {
      const text = readFileSyncSafe(path);
      return text.length === 0 ? { status: 'missing' } : { status: 'ok', text: text.slice(-maxBytes), bytes: Buffer.byteLength(text), truncated: Buffer.byteLength(text) > maxBytes };
    },
    async append(_path, _data) { if (failNext) throw new Error('ENOSPC: disk full'); },
    async rewrite(_path, _data) { if (failNext) throw new Error('ENOSPC: disk full'); },
    size: (path) => Buffer.byteLength(readFileSyncSafe(path)),
  };
  function readFileSyncSafe(path: string): string { try { return readFileSync(path, 'utf8'); } catch { return ''; } }
  const store = new DashboardOperationStore(root, { fs, wallClock: () => '2026-12-08T00:00:00.000Z' });
  store.record(record({ id: 1 }));
  await store.settled();
  assert.equal(store.snapshot().length, 1);
  assert.equal(store.healthState().status, 'ok');

  failNext = true;
  store.record(record({ id: 2 }));
  await store.settled();
  assert.equal(store.healthState().status, 'degraded');
  assert.equal(store.healthState().writeFailures, 1);
  assert.equal(store.healthState().lastErrorCategory, 'write-failure');
  // Read path still works and keeps the in-memory record.
  assert.equal(store.snapshot().length, 2);
  const v2 = store.snapshotV2();
  assert.equal(v2.schema, 'ano.dashboard-operations.v2');
  assert.equal(v2.health.status, 'degraded');
});

test('permission-denied writes degrade health without losing read availability', async (t) => {
  const root = await project(t);
  const pmBefore = await readFile(join(root, '.pm', 'tasks.json'), 'utf8');
  const permissionError = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  const fs: DashboardOperationFs = {
    ...nodeDashboardOperationFs,
    async append() { throw permissionError; },
  };
  const store = new DashboardOperationStore(root, { fs, wallClock: () => '2026-12-08T00:00:00.000Z' });
  store.record(record({ id: 1 }));
  await store.settled();
  assert.equal(store.healthState().status, 'degraded');
  assert.equal(store.healthState().writeFailures, 1);
  assert.equal(store.healthState().lastErrorCategory, 'write-failure');
  assert.equal(store.snapshot().length, 1);
  assert.equal(await readFile(join(root, '.pm', 'tasks.json'), 'utf8'), pmBefore);
});

test('store never writes outside .ano and leaves .pm untouched', async (t) => {
  const root = await project(t);
  const pmBefore = await readFile(join(root, '.pm', 'tasks.json'), 'utf8');
  const store = new DashboardOperationStore(root, { wallClock: () => '2026-12-08T00:00:00.000Z' });
  store.record(record({ id: 1 }));
  await store.settled();
  assert.equal(await readFile(join(root, '.pm', 'tasks.json'), 'utf8'), pmBefore);
  assert.ok((await readFile(join(root, '.ano', 'dashboard', 'operations-v2.jsonl'), 'utf8')).includes('dashboard-current'));
});
