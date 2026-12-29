import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { sha256Hex } from '../../src/core/canonical.ts';
import { RepositoryShadow } from '../../src/evolution/host-shadow.ts';
import { projectQualityShadow } from '../../src/evolution/quality-shadow.ts';
import { connectMcpServer } from '../../src/surface/mcp.ts';

const mixed = { source_read: true, include_memory_context: true };

function setup(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ano-shadow-host-')));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(base, 'repo');
  const directory = join(base, 'private');
  mkdirSync(root);
  execFileSync('git', ['init', '-q', root]);
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(join(root, 'package.json'), '{"name":"fixture-marker-not-for-audit"}');
  let time = Date.parse('2026-12-28T00:00:00Z');
  const options = { root, directory, key: randomBytes(32), tenantDigest: sha256Hex('isolated'), now: () => time };
  return { root, options, advance: (ms: number) => { time += ms; } };
}

async function connect(t: TestContext, root: string, shadow?: RepositoryShadow) {
  const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
  const server = await connectMcpServer(root, serverWire, shadow);
  const client = new Client({ name: 'shadow-host-test', version: '1.0.0' });
  await client.connect(clientWire);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

test('real SDK validation is observed once without changing the tool catalog, errors or successful result', async t => {
  const f = setup(t);
  const shadow = await RepositoryShadow.attach(f.options, 'create');
  const pinned = (await shadow.snapshot()).head;
  const control = await connect(t, f.root);
  assert.equal((await shadow.previewBrief()).recommendation, 'champion');
  const observed = await connect(t, f.root, shadow);
  assert.deepEqual(await observed.listTools(), await control.listTools());
  const invalid = { name: 'brief', arguments: mixed };
  const error = await observed.callTool(invalid);
  assert.equal(error.isError, true);
  assert.deepEqual(error, await control.callTool(invalid));
  await shadow.flush();
  f.advance(1);
  await assert.rejects(RepositoryShadow.attach({ ...f.options, expectedHead: pinned }, 'open'), /external pin/);
  await assert.rejects(RepositoryShadow.attach({ ...f.options, expectedHead: pinned }, 'create'), /pinned/);
  const reopened = await RepositoryShadow.attach({ ...f.options, expectedHead: (await shadow.snapshot()).head }, 'open');
  const next = await connect(t, f.root, reopened);
  assert.equal((await reopened.previewBrief()).recommendation, 'preflight');
  assert.deepEqual(await next.callTool(invalid), error);
  const file = { name: 'brief', arguments: { root: f.root, source_read: true, source_file: 'package.json' } };
  const result = await next.callTool(file);
  assert.ok(!result.isError);
  assert.deepEqual(result, await control.callTool(file));
  await next.callTool({ name: 'brief', arguments: { ...mixed, root: f.options.directory } });
  await next.callTool({ name: 'brief', arguments: { ...mixed, source_pm_tasks: true } });
  assert.equal((await reopened.flush()).written, 3);
  const { entries } = await reopened.snapshot();
  assert.deepEqual(entries.map(row => [row.metric, row.outcome, row.recommendation]), [
    ['mixed', 'failure', 'champion'], ['mixed', 'failure', 'preflight'], ['file', 'unknown', 'champion'],
    ['other', 'unknown', 'champion'],
  ]);
  assert.doesNotMatch(JSON.stringify(entries), /package\.json|fixture-marker|source_read|include_memory_context|ano-shadow-host/);
  f.advance(7 * 86_400_000);
  assert.equal((await reopened.previewBrief()).recommendation, 'champion');
  await next.callTool(invalid);
  await reopened.flush();
  assert.equal((await reopened.snapshot()).entries.at(-1)?.recommendation, 'champion');
  const stopped = await shadow.stop();
  assert.deepEqual(await next.callTool(invalid), error);
  assert.equal((await reopened.flush()).dropped, 1);
  assert.equal(await reopened.stop(), stopped);
  assert.equal((await shadow.previewBrief()).recommendation, 'champion');
  assert.equal((await RepositoryShadow.attach(f.options, 'open').then(host => host.snapshot())).stopped, true);
});

test('shadow rejects foreign bindings, isolates observer failures and never double-dispatches', async t => {
  const f = setup(t);
  await assert.rejects(RepositoryShadow.attach({ ...f.options, directory: f.root }, 'create'), /isolated/);
  await assert.rejects(RepositoryShadow.attach({ ...f.options, tenantDigest: 'untrusted' }, 'create'), /isolated/);
  const shadow = await RepositoryShadow.attach(f.options, 'create');
  await assert.rejects(RepositoryShadow.attach({ ...f.options, tenantDigest: sha256Hex('different') }, 'open'));
  const delivered: JSONRPCMessage[] = [];
  const wire: Transport = { start: async () => {}, send: async msg => { delivered.push(msg); },
    close: async () => wire.onclose?.(), setProtocolVersion: version => { wire.sessionId = version; } };
  assert.throws(() => shadow.transport(f.options.directory, wire), /root mismatch/);
  const observed = shadow.transport(f.root, wire);
  let received = 0;
  observed.onmessage = () => { received++; };
  observed.setProtocolVersion?.('version');
  assert.equal(observed.sessionId, 'version');
  let wireErrors = 0;
  observed.onerror = () => { wireErrors++; };
  await observed.start();
  wire.onerror?.(new Error('transport error'));
  assert.equal(wireErrors, 1);
  const request = (id: number | string, args: unknown) => wire.onmessage!({ jsonrpc: '2.0', method: 'tools/call', id,
    params: { name: 'brief', arguments: args } });
  const reply = (id: number) => observed.send({ jsonrpc: '2.0', id, result: { content: [] } });
  request(1, { source_pm_tasks: true });
  request(2, { include_memory_context: true });
  request(3, {});
  request(4, []);
  request(5, { root: 42 });
  request(6, mixed);
  request(6, mixed);
  request('x'.repeat(129), mixed);
  for (const id of [2, 3, 4, 1, 5, 6]) await reply(id);
  assert.deepEqual(await observed.send({ jsonrpc: '2.0', method: 'notifications/test' }), undefined);
  await shadow.flush();
  assert.deepEqual((await shadow.snapshot()).entries.map(row => row.metric), ['memory', 'other', 'pm']);
  request(7, mixed);
  f.advance(-1);
  await reply(7);
  await shadow.flush();
  f.advance(2);
  request(8, mixed);
  f.advance(60_001);
  await reply(8);
  await observed.close();
  assert.equal(received, 10);
  assert.equal(delivered.length, 9);
  assert.deepEqual(await shadow.flush(), { written: 3, dropped: 4, pending: 0 });
});

test('stdio framing preserves exact responses under observer failure; no audit data enters stdout', async t => {
  const f = setup(t);
  let down = false;
  const broken = await RepositoryShadow.attach({ ...f.options, now: () => {
    if (down) throw new Error('clock unavailable');
    return f.options.now();
  } }, 'create');
  down = true;
  const request = { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'brief', arguments: mixed } };
  async function exchange(observer?: RepositoryShadow) {
    const input = new PassThrough();
    const output = new PassThrough();
    const server = await connectMcpServer(f.root, new StdioServerTransport(input, output), observer);
    try {
      const response = once(output, 'data', { signal: AbortSignal.timeout(5000) });
      input.write(`${JSON.stringify(request)}\n`);
      const [message] = await response;
      return String(message);
    } finally {
      await server.close();
      input.destroy();
      output.destroy();
    }
  }
  const control = await exchange();
  assert.equal(JSON.parse(control).result.isError, true);
  assert.equal(await exchange(broken), control);
  assert.equal((await broken.flush()).dropped, 1);
  down = false;
  assert.equal(await exchange(broken), control);
  assert.equal((await broken.snapshot()).entries.length, 1);
});

test('stop drains a pending capture, suppresses concurrent evaluation and persists once', async t => {
  const f = setup(t);
  const shadow = await RepositoryShadow.attach(f.options, 'create');
  const inner: Transport = { start: async () => {}, close: async () => {}, send: async () => {} };
  const outer = shadow.transport(f.root, inner);
  await outer.start();
  const send = async (id: number) => {
    inner.onmessage!({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'brief', arguments: mixed } });
    await outer.send({ jsonrpc: '2.0', id, result: { isError: true } });
  };
  await send(1);
  const evaluating = shadow.refresh();
  const stop = shadow.stop();
  await send(2);
  assert.equal(await shadow.stop(), await stop);
  assert.notEqual((await evaluating).status, 'observed');
  assert.equal((await shadow.previewBrief()).recommendation, 'champion');
  assert.equal((await shadow.refresh()).status, 'stopped');
  assert.equal((await shadow.flush()).dropped, 1);
  const state = await (await RepositoryShadow.attach(f.options, 'open')).snapshot();
  assert.equal(state.stopped, true);
  assert.equal(state.entries.length, 1);
  await outer.close();
});

function reportFile(root: string, index: number, shift?: { at: number; failed: boolean }) {
  const at = new Date(shift?.at ?? Date.parse('2026-12-26T00:00:00Z') + index * 60_000).toISOString();
  const filename = `quality-${at.slice(0, 10).replaceAll('-', '')}-${at.slice(11, 19).replaceAll(':', '')}-000-0000.json`;
  const source = { algorithm: 'sha256-tree-v1', sha256: sha256Hex(`tree-${index}`), files: 2, bytes: 256 };
  const failed = shift?.failed ?? index % 7 === 0;
  const results = (['test', 'coverage'] as const).map(kind => ({
    kind, unit_root: root, command: process.execPath, args: [join(root, 'node_modules/npm/bin/npm-cli.js'), 'run', kind],
    status: failed ? 'failed' : 'passed', exit_code: failed ? 1 : 0, signal: null, output_truncated: false, duration_ms: 100 + index,
    output_summary: { stdout_bytes: 10, stderr_bytes: 0, output_sha256: sha256Hex(`${kind}-${index}`), tests: 10,
      failed: Number(failed), passed: failed ? 9 : 10, cancelled: 0, skipped: 0, todo: 0, counter_source: 'node_test_summary',
      coverage: { lines_pct: 100, branches_pct: 100, functions_pct: 100 }, evidence_level: 'coverage_observed' }, error: null,
  }));
  const report = { schema_version: 2, run_at: at, execute: true, reported_ok: !failed, ok: !failed,
    source: { before: source, after: source, stable: true }, evidence_level: 'coverage_observed',
    environment: { platform: process.platform, arch: process.arch, node: process.version },
    execution_scope: { unit: '.', kinds: ['test', 'coverage'] }, results };
  const path = join(root, '.pm', 'quality-runs', filename);
  writeFileSync(path, JSON.stringify(report), { flag: 'wx' });
  return path;
}

test('isolated distribution shift selects a candidate only in shadow and a later reversal removes it', async t => {
  const f = setup(t);
  const anchor = f.options.now();
  mkdirSync(join(f.root, '.pm', 'quality-runs'), { recursive: true });
  const host = await RepositoryShadow.attach(f.options, 'create');
  for (let i = 0; i < 41; i++) {
    const days = i < 30 ? i - 59 : i - 41;
    reportFile(f.root, i, { at: anchor + days * 86_400_000, failed: i >= 20 });
  }
  const cold = await host.refresh();
  assert.ok(cold.status === 'observed' && cold.layers.length === 2);
  assert.ok(cold.layers.every(row => row.decision.reason === 'insufficient_training' && row.decision.selected === 'champion'));
  assert.ok((await host.snapshot()).entries.every(row => row.score === null));
  reportFile(f.root, 41, { at: anchor, failed: true });
  const improved = await host.refresh();
  assert.ok(improved.status === 'observed');
  for (const { decision, forward } of improved.layers) {
    assert.equal(decision.selected, 'adaptive');
    assert.equal(decision.shadow_risk, decision.candidate_risk);
    assert.ok(decision.brier_improvement !== null && decision.brier_improvement >= 0.02);
    assert.equal(forward.scored, 0);
  }
  const reopened = await RepositoryShadow.attach({ ...f.options, expectedHead: improved.head }, 'open');
  for (let i = 42; i < 54; i++) {
    f.advance(60_000);
    reportFile(f.root, i, { at: f.options.now(), failed: false });
  }
  const regressed = await reopened.refresh();
  assert.ok(regressed.status === 'observed');
  for (const { decision, forward } of regressed.layers) {
    assert.equal(decision.selected, 'champion');
    assert.equal(decision.shadow_risk, decision.champion_risk);
    assert.equal(forward.scored, 12);
    assert.equal(forward.failures, 0);
    assert.ok(decision.brier_improvement !== null && decision.brier_improvement < 0);
  }
  const state = await reopened.snapshot();
  assert.deepEqual(state.entries.filter(row => row.metric === 'test').map(row => row.recommendation),
    ['champion', 'adaptive', 'champion']);
  assert.ok(state.entries.every(row => row.outcome === 'unknown'));
  assert.deepEqual(await reopened.refresh(), regressed);
});

test('drive-letter variants of a Windows project keep the same observer scope', async t => {
  const f = setup(t);
  const host = await RepositoryShadow.attach(f.options, 'create');
  const client = await connect(t, f.root, host);
  const root = process.platform === 'win32'
    ? f.root.replace(/^[a-z]/iu, c => c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())
    : join(f.root, '.');
  const reply = await client.callTool({ name: 'brief', arguments: { ...mixed, root } });
  assert.equal(reply.isError, true);
  const observed = await host.flush();
  assert.equal(observed.written, 1);
  assert.equal((await host.previewBrief()).recommendation, 'preflight');
});

test('a recent contradictory snapshot blocks the affected layer even after removing its vote', async t => {
  const f = setup(t);
  const anchor = f.options.now();
  mkdirSync(join(f.root, '.pm', 'quality-runs'), { recursive: true });
  const host = await RepositoryShadow.attach(f.options, 'create');
  for (let i = 0; i < 43; i++) {
    const days = i < 31 ? i - 59 : i - 42;
    reportFile(f.root, i, { at: anchor + days * 86_400_000, failed: i >= 21 });
  }
  const conflict = reportFile(f.root, 0, { at: anchor - 60_000, failed: true });
  const row = JSON.parse(readFileSync(conflict, 'utf8'));
  row.results = row.results.filter((item: { kind: string }) => item.kind === 'test');
  writeFileSync(conflict, JSON.stringify(row));
  const observed = await host.refresh();
  assert.ok(observed.status === 'observed');
  assert.equal(observed.corpus.counts.conflicts, 1);
  assert.equal(observed.layers.find(x => x.decision.kind === 'coverage')?.decision.selected, 'adaptive');
  const affected = observed.layers.find(x => x.decision.kind === 'test')!;
  assert.equal(affected.samples, 42);
  assert.equal(affected.decision.reason, 'conflicting_snapshot');
  assert.equal(affected.decision.conflict_count, 1);
  assert.equal(affected.decision.selected, 'champion');
  // The earlier label is now out of window; the excluded source cannot
  // reactivate, and its stale conflict cannot veto an otherwise eligible layer.
  f.advance(86_400_001);
  const expired = await host.refresh();
  assert.ok(expired.status === 'observed');
  assert.equal(expired.layers.find(x => x.decision.kind === 'test')?.decision.selected, 'adaptive');
  assert.equal(expired.layers.find(x => x.decision.kind === 'test')?.samples, 42);
});

test('a background evaluation consumes new independent outcomes once; withdrawn evidence stops the next host', async t => {
  const f = setup(t);
  const host = await RepositoryShadow.attach(f.options, 'create');
  assert.equal((await host.refresh()).status, 'unavailable');
  mkdirSync(join(f.root, '.pm', 'quality-runs'), { recursive: true });
  const oldest = reportFile(f.root, 0);
  for (let i = 1; i < 80; i++) reportFile(f.root, i);
  assert.throws(() => host.watch(() => {}, 1), /interval invalid/);
  const evaluation = await new Promise<Awaited<ReturnType<typeof host.refresh>>>(resolve => host.watch(resolve));
  assert.throws(() => host.watch(() => {}), /already active/);
  host.pause();
  assert.ok(evaluation.status === 'observed');
  assert.equal(evaluation.corpus.local_samples, 160);
  assert.equal(evaluation.layers.length, 2);
  const independent = projectQualityShadow(f.root, f.options.now());
  assert.deepEqual(evaluation.layers.map(row => row.decision), independent.layers.map(row => row.decision));
  assert.equal(independent.corpus_digest, evaluation.corpus.corpus_digest);
  assert.ok(evaluation.layers.every(row => row.forward.scored === 0));
  const next = await RepositoryShadow.attach(f.options, 'open');
  const first = next.refresh();
  assert.equal(next.refresh(), first);
  assert.deepEqual(await first, evaluation);
  assert.equal((await next.snapshot()).entries.length, 2);
  reportFile(f.root, 80);
  const updated = await next.refresh();
  assert.ok(updated.status === 'observed');
  assert.notEqual(updated.head, evaluation.head);
  assert.ok(updated.layers.every(row => row.samples === 81 && row.forward.scored === 0));
  assert.equal((await next.snapshot()).entries.length, 4);
  f.advance(120_000);
  reportFile(f.root, 2 * 24 * 60 + 1);
  const prospective = await next.refresh();
  assert.ok(prospective.status === 'observed');
  assert.ok(prospective.layers.every(row => row.forward.scored === 1 && row.forward.brier !== null));
  renameSync(oldest, `${oldest}.withdrawn`);
  assert.equal((await next.refresh()).status, 'withdrawn');
  assert.equal((await host.refresh()).status, 'stopped');
  const status = await new Promise<string>(resolve => next.watch(row => resolve(row.status)));
  assert.equal(status, 'stopped');
});
