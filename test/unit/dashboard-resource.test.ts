import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DASHBOARD_APP_URI, DASHBOARD_CURRENT_URI, DASHBOARD_SNAPSHOT_URI, DASHBOARD_OPERATIONS_URI, createDashboardResourceServer } from '../../src/surface/dashboard-mcp.ts';
import { DashboardObservability } from '../../src/surface/dashboard-observability.ts';
import { MCP_TOOL_COUNT, MCP_TOOL_NAMES } from '../../src/clients/types.ts';

async function fixture(t: { after(callback: () => void | Promise<void>): void }, options: { appScript?: string; taskTitle?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ano-dashboard-resource-'));
  await mkdir(join(root, '.pm'), { recursive: true });
  await writeFile(join(root, '.pm', 'tasks.json'), JSON.stringify({ seq: 2, tasks: [
    { id: 'T-UI', title: options.taskTitle ?? 'Resource dashboard', status: 'in_progress', type: 'feature', priority: 'P1', milestone: 'M25', author: 'Ada', files: ['src/surface/dashboard-mcp.ts'], steps: [{ text: 'bridge', done: true }], created: '2026-11-30T08:00:00.000Z', updated: '2026-11-30T10:00:00.000Z', started_at: '2026-11-30T08:30:00.000Z', verification: '', result_note: '' },
    { id: 'T-OTHER', title: 'Other task', status: 'done', type: 'fix', priority: 'P0', milestone: 'M24', author: 'Other', files: ['src/other.ts'], steps: [], created: '2026-11-29T08:00:00.000Z', updated: '2026-11-29T10:00:00.000Z', verification: 'report', result_note: 'done' },
  ] }));
  await writeFile(join(root, '.pm', 'sessions.json'), JSON.stringify({ seq: 0, sessions: [] }));
  await writeFile(join(root, '.pm', 'roadmap.json'), JSON.stringify({ seq: 1, milestones: [{ id: 'M25', title: 'Plugin UI', status: 'active' }] }));
  await writeFile(join(root, '.pm', 'changelog.md'), '# test fixture\n');
  const server = createDashboardResourceServer({ root, appScript: options.appScript ?? 'globalThis.anoDashboardBridge = true;' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'dashboard-test', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => { await client.close(); await server.close(); await rm(root, { recursive: true, force: true }); });
  return { root, client };
}

function textContent(result: Awaited<ReturnType<Client['readResource']>>): string {
  const content = result.contents[0];
  assert.ok(content && 'text' in content, 'resource must be textual');
  return content.text;
}

test('resource-only dashboard exposes UI and JSON resources but zero tools', async (t) => {
  const { client } = await fixture(t);
  assert.deepEqual((await client.listTools()).tools, []);
  const resources = (await client.listResources()).resources;
  const app = resources.find((resource) => resource.uri === DASHBOARD_APP_URI);
  assert.ok(app);
  assert.equal(app.mimeType, 'text/html;profile=mcp-app');
  assert.deepEqual(resources.filter((resource) => resource.mimeType === 'application/json').map((resource) => resource.uri), [DASHBOARD_CURRENT_URI, DASHBOARD_SNAPSHOT_URI, DASHBOARD_OPERATIONS_URI]);
  const templates = await client.listResourceTemplates();
  assert.ok(templates.resourceTemplates.some((template) => template.uriTemplate.includes('ano://dashboard/snapshot')));

  const page = await client.readResource({ uri: DASHBOARD_APP_URI });
  const html = textContent(page);
  assert.equal(typeof html, 'string');
  assert.match(html ?? '', /data-dashboard-mode="mcp-app"/u);
  assert.match(html ?? '', /data-dashboard-refresh/u);
  assert.doesNotMatch(html ?? '', /new EventSource/u);
  assert.doesNotMatch(html ?? '', /fetch\(/u);
  assert.match(html ?? '', /性能基准/u);
  const snapshot = JSON.parse(textContent(await client.readResource({ uri: DASHBOARD_CURRENT_URI })));
  assert.equal(snapshot.schema, 'ano.dashboard.v1');
  assert.equal(snapshot.totals.matchingTasks, 2);
  assert.equal(snapshot.tasks.length, 2);
});

test('MCP App resource loads the installed bundle when no test script is supplied', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ano-dashboard-installed-'));
  await mkdir(join(root, '.pm'), { recursive: true });
  await writeFile(join(root, '.pm', 'tasks.json'), JSON.stringify({ seq: 0, tasks: [] }));
  await writeFile(join(root, '.pm', 'sessions.json'), JSON.stringify({ seq: 0, sessions: [] }));
  await writeFile(join(root, '.pm', 'roadmap.json'), JSON.stringify({ seq: 0, milestones: [] }));
  await writeFile(join(root, '.pm', 'changelog.md'), '# test fixture\\n');
  const server = createDashboardResourceServer({ root });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'dashboard-installed-test', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const html = textContent(await client.readResource({ uri: DASHBOARD_APP_URI }));
    assert.match(html, /data-dashboard-mode="mcp-app"/u);
  } finally {
    await client.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('MCP App resource treats HTTP and SSE names in task text as data', async (t) => {
  const { client } = await fixture(t, { taskTitle: 'Fix fetch( error handling and new EventSource(' });
  const html = textContent(await client.readResource({ uri: DASHBOARD_APP_URI }));
  assert.match(html, /Fix fetch\( error handling and new EventSource\(/u);
  assert.doesNotMatch(html, /<script>[^]*Fix fetch\(/u);
});

test('MCP App resource escapes script-like task text without rejecting it', async (t) => {
  const { client } = await fixture(t, { taskTitle: 'Remove src="/dashboard-client.js" </script><img src=x onerror=alert(1)>' });
  const html = textContent(await client.readResource({ uri: DASHBOARD_APP_URI }));
  assert.ok(html.includes('Remove src=&quot;/dashboard-client.js&quot; &lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!html.includes('</script><img src=x onerror=alert(1)>'));
  assert.equal([...html.matchAll(/<script>/gu)].length, 1);
});

test('MCP App resource rejects HTTP and SSE dependencies in client code', async (t) => {
  for (const appScript of ['fetch("/api/dashboard")', 'new EventSource("/events")', 'globalThis.legacy = \'src="/dashboard-client.js"\';']) {
    const { client } = await fixture(t, { appScript });
    await assert.rejects(client.readResource({ uri: DASHBOARD_APP_URI }), /must not depend on HTTP or SSE/u);
  }
});

test('MCP App resource renders a fresh snapshot on every read', async (t) => {
  const { root, client } = await fixture(t);
  const readHtml = async () => textContent(await client.readResource({ uri: DASHBOARD_APP_URI }));
  assert.match(await readHtml(), /<strong data-metric="当前任务">2<\/strong>/u);

  const tasksPath = join(root, '.pm', 'tasks.json');
  const ledger = JSON.parse(await readFile(tasksPath, 'utf8'));
  ledger.tasks.push({ id: 'T-NEW', title: 'Added after server startup', status: 'todo', created: '2026-11-30T11:00:00.000Z', updated: '2026-11-30T11:00:00.000Z' });
  await writeFile(tasksPath, JSON.stringify(ledger));

  assert.match(await readHtml(), /<strong data-metric="当前任务">3<\/strong>/u);
});

test('dashboard resources apply the shared filter contract and leave PM bytes unchanged', async (t) => {
  const { root, client } = await fixture(t);
  const files = ['tasks.json', 'sessions.json', 'roadmap.json', 'changelog.md'];
  const before = await Promise.all(files.map(async (name) => [name, await readFile(join(root, '.pm', name))] as const));
  const result = await client.readResource({ uri: `${DASHBOARD_SNAPSHOT_URI}?status=done&granularity=day&period=2026-11-29&timeZone=UTC` });
  const snapshot = JSON.parse(textContent(result));
  assert.equal(snapshot.totals.matchingTasks, 1);
  assert.deepEqual(snapshot.tasks.map((task: { id: string }) => task.id), ['T-OTHER']);
  assert.equal(snapshot.appliedFilters.granularity, 'day');
  assert.equal(snapshot.appliedFilters.status, 'done');
  assert.equal(snapshot.appliedFilters.period, '2026-11-29');
  for (const [name, content] of before) assert.deepEqual(await readFile(join(root, '.pm', name)), content, name);
});

test('dashboard resources reject arbitrary roots, unknown filters, duplicate keys and long URIs', async (t) => {
  const { client } = await fixture(t);
  const invalid = [
    `${DASHBOARD_SNAPSHOT_URI}?root=C%3A%5Coutside`,
    `${DASHBOARD_SNAPSHOT_URI}?path=%2Fetc%2Fpasswd`,
    `${DASHBOARD_SNAPSHOT_URI}?unknown=value`,
    `${DASHBOARD_SNAPSHOT_URI}?status=done&status=in_progress`,
    `${DASHBOARD_SNAPSHOT_URI}?query=${'a'.repeat(2500)}`,
    `${DASHBOARD_SNAPSHOT_URI}?stagnant=maybe`,
    `${DASHBOARD_SNAPSHOT_URI}?granularity=minute`,
    `${DASHBOARD_SNAPSHOT_URI}?timeZone=not-a-zone`,
    `${DASHBOARD_SNAPSHOT_URI}?limit=5001`,
  ];
  for (const uri of invalid) await assert.rejects(client.readResource({ uri }), /Error|filter|Invalid|exceeds|Unknown|Duplicate|invalid/u, uri);
});

test('existing ANO server remains an independent seven-tool surface', () => {
  assert.equal(MCP_TOOL_COUNT, 7);
  assert.deepEqual(MCP_TOOL_NAMES, ['brief', 'explore', 'recall', 'track', 'note', 'verify', 'audit']);
});

test('operation telemetry measures real UI and snapshot reads with bounded logs', () => {
  let clock = 0;
  let wall = 0;
  const telemetry = new DashboardObservability(() => clock, () => `2026-12-02T00:00:${String(wall++).padStart(2, '0')}.000Z`);
  telemetry.measure('dashboard-current', () => {
    clock += 8;
    return { totals: { matchingTasks: 3 } };
  });
  assert.throws(() => telemetry.measure('dashboard-snapshot', () => { clock += 4; throw new Error('invalid filter'); }));
  for (let index = 0; index < 98; index++) telemetry.measure('ui-resource', () => { clock += 1; return { html: '<p>ok</p>' }; });
  const result = telemetry.snapshot();
  assert.equal(result.schema, 'ano.dashboard-operations.v1');
  assert.equal(result.operations.length, 100);
  const success = result.operations.find((entry) => entry.operation === 'dashboard-current');
  assert.equal(success?.status, 'success');
  assert.equal(success?.taskCount, 3);
  assert.equal(success?.durationMs, 8);
  assert.equal(success?.bytes, Buffer.byteLength(JSON.stringify({ totals: { matchingTasks: 3 } })));
  const error = result.operations.find((entry) => entry.status === 'error');
  assert.equal(error?.error, 'invalid filter');
  assert.equal(error?.durationMs, 4);
  for (let index = 0; index < 12; index++) telemetry.measure('ui-resource', () => ({ html: '<p>new</p>' }));
  assert.equal(telemetry.snapshot().operations.length, 100);
  assert.ok(telemetry.snapshot().operations.every((entry) => entry.id > 12), 'older samples are evicted once the log exceeds 100');
});

test('real MCP resource reads publish an operation log without writing PM state', async (t) => {
  const { root, client } = await fixture(t);
  const before = await readFile(join(root, '.pm', 'tasks.json'), 'utf8');
  await client.readResource({ uri: DASHBOARD_APP_URI });
  await client.readResource({ uri: DASHBOARD_CURRENT_URI });
  const operations = JSON.parse(textContent(await client.readResource({ uri: DASHBOARD_OPERATIONS_URI })));
  assert.equal(operations.schema, 'ano.dashboard-operations.v1');
  const names = operations.operations.map((entry: { operation: string }) => entry.operation);
  assert.ok(names.includes('ui-resource'));
  assert.ok(names.includes('dashboard-current'));
  for (const entry of operations.operations) {
    assert.equal(entry.status, 'success');
    assert.ok(Number.isFinite(entry.durationMs));
    assert.ok(Number.isSafeInteger(entry.bytes));
    assert.ok(entry.startedAt);
  }
  assert.equal(await readFile(join(root, '.pm', 'tasks.json'), 'utf8'), before);
});
