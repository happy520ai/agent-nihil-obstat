import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startDashboardServer } from '../../src/surface/dashboard-server.ts';

async function fixture(t: { after(callback: () => void | Promise<void>): void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano-dashboard-server-'));
  await mkdir(join(root, '.pm'), { recursive: true });
  await writeFile(join(root, '.pm', 'tasks.json'), JSON.stringify({ seq: 1, tasks: [
    { id: 'T-1', title: 'Server dashboard fixture', status: 'in_progress', type: 'feature', priority: 'P1', milestone: 'M24', author: 'Ada', tags: ['dashboard'], files: ['src/a.ts'], steps: [], created: '2026-11-30T08:00:00.000Z', updated: '2026-11-30T09:00:00.000Z', started_at: '2026-11-30T08:30:00.000Z', completed_at: null, verification: '', result_note: '' },
  ] }));
  await writeFile(join(root, '.pm', 'sessions.json'), JSON.stringify({ seq: 0, sessions: [] }));
  await writeFile(join(root, '.pm', 'roadmap.json'), JSON.stringify({ seq: 1, milestones: [{ id: 'M24', title: 'Dashboard', status: 'active' }] }));
  await writeFile(join(root, '.pm', 'changelog.md'), '# Test session summary\n');
  return root;
}
function rawRequest(port: number, line: string, host = '127.0.0.1'): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(`${line}\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
    let response = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { response += chunk; });
    socket.on('end', () => resolve(response));
    socket.on('error', reject);
  });
}
async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, needle: string, timeoutMs = 3000): Promise<string> {
  const decoder = new TextDecoder();
  let received = '';
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${needle}`)), timeoutMs);
  });
  try {
    while (!received.includes(needle)) {
      const chunk = await Promise.race([reader.read(), timeout]);
      if (chunk.done) break;
      received += decoder.decode(chunk.value, { stream: true });
    }
    return received;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test('dashboard API is loopback-only GET, carries security headers and exposes read-only filters', async (t) => {
  const root = await fixture(t);
  const server = await startDashboardServer({ root, port: 0 });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  assert.ok(server.url.startsWith('http://127.0.0.1:'));
  const response = await fetch(`${server.url}api/dashboard?granularity=day&period=2026-11-30&timeZone=UTC`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'; img-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  const data = await response.json() as { schema: string; granularity: string; period?: string; tasks: Array<{ id: string }> };
  assert.equal(data.schema, 'ano.dashboard.v1');
  assert.equal(data.granularity, 'day');
  assert.deepEqual(data.tasks.map((task) => task.id), ['T-1']);

  const invalid = await fetch(`${server.url}api/dashboard?granularity=day&period=bad`);
  assert.equal(invalid.status, 400);
  const unknown = await fetch(`${server.url}not-found`);
  assert.equal(unknown.status, 404);
  const denied = await fetch(`${server.url}api/dashboard`, { method: 'POST' });
  assert.equal(denied.status, 405);
  const hostileHost = await rawRequest(server.port, 'GET /api/dashboard HTTP/1.1', 'evil.example');
  assert.match(hostileHost, /^HTTP\/1\.1 403/mu);
  const tooLong = await rawRequest(server.port, `GET /${'x'.repeat(5000)} HTTP/1.1`);
  assert.match(tooLong, /^HTTP\/1\.1 414/mu);
  const before = await readFile(join(root, '.pm', 'tasks.json'), 'utf8');
  assert.ok(before.includes('T-1'));
});

test('dashboard page renders and SSE pushes atomic PM-file updates without polling', async (t) => {
  const root = await fixture(t);
  const server = await startDashboardServer({ root, port: 0 });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  const pageResponse = await fetch(server.url);
  assert.equal(pageResponse.status, 200);
  const page = await pageResponse.text();
  assert.match(page, /任务观测台/u);
  assert.match(page, /src="\/dashboard-client\.js"/u);
  const client = await fetch(`${server.url}dashboard-client.js`);
  assert.equal(client.headers.get('content-type'), 'text/javascript; charset=utf-8');
  const clientSource = await client.text();
  assert.match(clientSource, /new EventSource/u);
  assert.doesNotMatch(clientSource, /setInterval\(/u);

  const stream = await fetch(`${server.url}events?timeZone=UTC`);
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type') ?? '', /text\/event-stream/u);
  const reader = stream.body?.getReader();
  assert.ok(reader);
  t.after(async () => { await reader.cancel().catch(() => undefined); });
  const initial = await readUntil(reader, 'T-1');
  assert.match(initial, /event: snapshot/u);

  const path = join(root, '.pm', 'tasks.json');
  const current = JSON.parse(await readFile(path, 'utf8')) as { seq: number; tasks: Array<Record<string, unknown>> };
  current.tasks[0]!.status = 'blocked';
  current.tasks[0]!.updated = '2026-11-30T12:30:00.000Z';
  const temp = `${path}.tmp`;
  await writeFile(temp, JSON.stringify(current));
  const changedAt = performance.now();
  await rename(temp, path);
  const update = await readUntil(reader, '"status":"blocked"');
  const deliveryMs = performance.now() - changedAt;
  assert.match(update, /event: snapshot/u);
  assert.ok(deliveryMs < 1000, `SSE update arrived after ${deliveryMs.toFixed(1)}ms`);
  await reader.cancel();
});

test('dashboard refuses non-loopback bind requests and malformed query booleans', async (t) => {
  const root = await fixture(t);
  await assert.rejects(startDashboardServer({ root, host: '0.0.0.0' }), /must bind 127\.0\.0\.1/u);
  const server = await startDashboardServer({ root });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  const invalid = await fetch(`${server.url}api/dashboard?stagnant=yes`);
  assert.equal(invalid.status, 400);
});
