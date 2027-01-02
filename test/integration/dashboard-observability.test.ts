import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DASHBOARD_CURRENT_URI, DASHBOARD_OPERATIONS_URI, DASHBOARD_SNAPSHOT_URI, createDashboardResourceServer } from '../../src/surface/dashboard-mcp.ts';
import { DashboardObservability } from '../../src/surface/dashboard-observability.ts';
import { DashboardOperationStore, nodeDashboardOperationFs } from '../../src/surface/dashboard-operation-store.ts';
import { startDashboardServer } from '../../src/surface/dashboard-server.ts';
import { onCleanup } from '../helpers/cleanup.ts';

async function fixture(t: { after(callback: () => void | Promise<void>): void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano-dashboard-obs-'));
  onCleanup(t, () => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.pm'), { recursive: true });
  await writeFile(join(root, '.pm', 'tasks.json'), JSON.stringify({ seq: 1, tasks: [
    { id: 'T-1', title: 'Observability fixture', status: 'done', type: 'feature', priority: 'P1', milestone: 'M30', author: 'Ada', tags: ['obs'], files: ['src/a.ts'], steps: [], created: '2026-12-01T00:00:00.000Z', updated: '2026-12-01T01:00:00.000Z', verification: '', result_note: 'done' },
  ] }));
  await writeFile(join(root, '.pm', 'sessions.json'), JSON.stringify({ seq: 0, sessions: [] }));
  await writeFile(join(root, '.pm', 'roadmap.json'), JSON.stringify({ seq: 1, milestones: [{ id: 'M30', title: 'Observability', status: 'active' }] }));
  await writeFile(join(root, '.pm', 'changelog.md'), '# fixture\n');
  return root;
}

async function connect(root: string, observability?: DashboardObservability, operationStore?: DashboardOperationStore) {
  const store = operationStore ?? new DashboardOperationStore(root, { wallClock: () => '2026-12-08T00:00:00.000Z' });
  const obs = observability ?? new DashboardObservability(() => 1, () => '2026-12-08T00:00:00.000Z', store);
  const server = createDashboardResourceServer({ root, appScript: 'globalThis.anoDashboardBridge = true;', observability: obs, operationStore: store });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'dashboard-obs-test', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, observability: obs, operationStore: store };
}

function text(result: Awaited<ReturnType<Client['readResource']>>): string {
  const content = result.contents[0];
  assert.ok(content && 'text' in content);
  return content.text;
}

test('operations resource upgrades to v2 with health and safe records while v1 stays compatible', async (t) => {
  const root = await fixture(t);
  const { client, observability, operationStore } = await connect(root);
  const pmBefore = await readFile(join(root, '.pm', 'tasks.json'), 'utf8');

  await client.readResource({ uri: DASHBOARD_CURRENT_URI });
  const v1 = JSON.parse(text(await client.readResource({ uri: DASHBOARD_OPERATIONS_URI })));
  assert.equal(v1.schema, 'ano.dashboard-operations.v1');
  const v1Current = v1.operations.find((entry: { operation: string }) => entry.operation === 'dashboard-current');
  assert.equal(v1Current?.operation, 'dashboard-current');
  assert.equal(v1Current?.status, 'success');

  const v2 = JSON.parse(text(await client.readResource({ uri: `${DASHBOARD_OPERATIONS_URI}?schema=v2` })));
  assert.equal(v2.schema, 'ano.dashboard-operations.v2');
  assert.equal(v2.health.status, 'ok');
  assert.ok(Array.isArray(v2.operations));
  const current = v2.operations.find((entry: { operation: string }) => entry.operation === 'dashboard-current');
  assert.equal(current?.schema, 'ano.dashboard-operation.v2');
  assert.equal(current?.operation, 'dashboard-current');
  assert.equal(current?.status, 'success');
  assert.ok(v2.operations[0]?.runId);
  assert.ok(v2.health.lastReadSuccessAt);
  assert.equal(v2.health.activeSseClients, null);
  assert.ok(!('error' in (v2.operations[0] as Record<string, unknown>)));
  const limited = JSON.parse(text(await client.readResource({ uri: `${DASHBOARD_OPERATIONS_URI}?schema=v2&limit=1` })));
  assert.equal(limited.operations.length, 1);
  await assert.rejects(client.readResource({ uri: `${DASHBOARD_OPERATIONS_URI}?schema=v3` }), /Unsupported dashboard operations schema/u);
  await assert.rejects(client.readResource({ uri: `${DASHBOARD_OPERATIONS_URI}?schema=v2&limit=1001` }), /limit is out of range/u);

  // A failing read is recorded with a safe category/code, never the raw message.
  assert.throws(() => observability.measure('dashboard-current', () => { throw new Error('invalid filter value with secret token abc123'); }));
  await operationStore.settled();
  const afterError = JSON.parse(text(await client.readResource({ uri: `${DASHBOARD_OPERATIONS_URI}?schema=v2` })));
  const errorRecord = afterError.operations.find((entry: { status: string }) => entry.status === 'error');
  assert.ok(errorRecord);
  assert.equal(errorRecord.errorCategory, 'invalid-input');
  assert.equal(errorRecord.errorCode, 'E_INVALID_INPUT');
  assert.ok(!('error' in errorRecord));
  assert.ok(!JSON.stringify(afterError).includes('secret token'));

  assert.equal(await readFile(join(root, '.pm', 'tasks.json'), 'utf8'), pmBefore);
  await client.close();
});

test('persisted store survives process restart and keeps .pm bytes stable', async (t) => {
  const root = await fixture(t);
  const pmBefore = await readFile(join(root, '.pm', 'tasks.json'), 'utf8');
  const store = new DashboardOperationStore(root, { wallClock: () => '2026-12-08T00:00:00.000Z' });
  const first = new DashboardObservability(() => 1, () => '2026-12-08T00:00:00.000Z', store);
  first.measure('dashboard-current', () => ({ totals: { matchingTasks: 1 } }));
  await store.settled();

  // Simulate restart: a fresh store loads the JSONL file.
  const reloaded = new DashboardOperationStore(root, { wallClock: () => '2026-12-08T00:00:00.000Z' });
  const records = reloaded.snapshot();
  assert.equal(records.length, 1);
  assert.equal(records[0]?.operation, 'dashboard-current');
  assert.equal(reloaded.snapshotV2().health.status, 'ok');

  const path = join(root, '.ano', 'dashboard', 'operations-v2.jsonl');
  const raw = await readFile(path, 'utf8');
  assert.ok(raw.includes('"schema":"ano.dashboard-operation.v2"'));
  assert.ok(!raw.includes('Observability fixture'));
  assert.equal(await readFile(join(root, '.pm', 'tasks.json'), 'utf8'), pmBefore);
});

test('HTTP dashboard serves versioned operations with health and never touches .pm', async (t) => {
  const root = await fixture(t);
  const pmBefore = await readFile(join(root, '.pm', 'tasks.json'), 'utf8');
  const server = await startDashboardServer({ root, port: 0 });
  onCleanup(t, () => server.close());
  const response = await fetch(`${server.url}api/dashboard/operations`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  const payload = await response.json() as { schema: string; health: { status: string; recordCount: number }; operations: Array<Record<string, unknown>> };
  assert.equal(payload.schema, 'ano.dashboard-operations.v2');
  assert.equal(payload.health.status, 'ok');
  assert.ok(payload.operations.every((entry) => !('title' in entry) && !('error' in entry)));
  assert.equal(await readFile(join(root, '.pm', 'tasks.json'), 'utf8'), pmBefore);
});

test('HTTP operations rejects malformed, duplicate and out-of-range options', async (t) => {
  const root = await fixture(t);
  const operationStore = new DashboardOperationStore(root);
  const server = await startDashboardServer({ root, port: 0, operationStore });
  onCleanup(t, () => server.close());

  for (const query of ['limit=0', 'limit=1001', 'limit=abc', 'limit=', 'limit=1e2', 'limit=1&limit=2', 'extra=1']) {
    const response = await fetch(`${server.url}api/dashboard/operations?${query}`);
    assert.equal(response.status, 400, query);
    assert.deepEqual(await response.json(), { error: 'invalid operations options' });
  }
  for (const query of ['', '?limit=1', '?limit=1000']) {
    const response = await fetch(`${server.url}api/dashboard/operations${query}`);
    assert.equal(response.status, 200, query || 'default limit');
    const payload = await response.json() as { operations: unknown[] };
    assert.ok(payload.operations.length <= (query === '?limit=1' ? 1 : 1000));
  }
  await operationStore.settled();
});

test('HTTP dashboard remains available when telemetry writes fail and exposes degraded health', async (t) => {
  const root = await fixture(t);
  const pmBefore = await readFile(join(root, '.pm', 'tasks.json'), 'utf8');
  let writes = 0;
  const operationStore = new DashboardOperationStore(root, {
    fs: {
      ...nodeDashboardOperationFs,
      async append() { writes += 1; throw new Error('ENOSPC: disk full'); },
    },
  });
  const server = await startDashboardServer({ root, port: 0, operationStore });
  onCleanup(t, () => server.close());
  const dashboard = await fetch(`${server.url}api/dashboard`);
  assert.equal(dashboard.status, 200);
  assert.ok((await dashboard.json() as { tasks: unknown[] }).tasks.length > 0);
  await operationStore.settled();
  const operations = await fetch(`${server.url}api/dashboard/operations`);
  assert.equal(operations.status, 200);
  const payload = await operations.json() as { health: { status: string; writeFailures: number }; operations: Array<Record<string, unknown>> };
  assert.equal(payload.health.status, 'degraded');
  assert.ok(payload.health.writeFailures >= 1);
  assert.ok(writes >= 1);
  assert.ok(payload.operations.some((entry) => entry.operation === 'dashboard-current'));
  assert.equal(await readFile(join(root, '.pm', 'tasks.json'), 'utf8'), pmBefore);
});
