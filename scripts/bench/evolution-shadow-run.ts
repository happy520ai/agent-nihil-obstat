import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { canonicalJson, sha256Hex } from '../../src/core/canonical.ts';
import { isDirectInvocation } from '../../src/core/paths.ts';
import { RepositoryShadow } from '../../src/evolution/host-shadow.ts';
import { connectMcpServer } from '../../src/surface/mcp.ts';

async function conflict(root: string, observer?: RepositoryShadow) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = await connectMcpServer(root, serverSide, observer);
  const client = new Client({ name: 'controlled-shadow', version: '1.0.0' });
  try {
    await client.connect(clientSide);
    const tools = (await client.listTools()).tools.map(tool => tool.name);
    const response = await client.callTool({ name: 'brief', arguments: { source_read: true, include_memory_context: true } });
    assert.equal(response.isError, true);
    assert.match(JSON.stringify(response.content), /source_read cannot be combined with memory-context fields/);
    return { tools, digest: sha256Hex(canonicalJson(response)) };
  } finally {
    await client.close();
    await server.close();
    await observer?.flush();
  }
}

function writeFixture(root: string, index: number, at: number) {
  const run_at = new Date(at).toISOString();
  const filename = `quality-${run_at.replace(/[-:]/gu, '').replace('T', '-').replace('.', '-').slice(0, -1)}-0000.json`;
  const path = join(root, '.pm', 'quality-runs', filename);
  const source = { algorithm: 'sha256-tree-v1', sha256: sha256Hex(`fixture-${index}`), files: 2, bytes: 128 };
  const failed = index % 6 === 0;
  const results = ['test', 'coverage'].map(kind => ({
    kind, unit_root: root, command: process.execPath, args: [join(root, 'npm-cli.js'), 'run', kind],
    status: failed ? 'failed' : 'passed', signal: null, exit_code: Number(failed), duration_ms: index + 1, output_truncated: false,
    output_summary: { counter_source: 'node_test_summary', output_sha256: sha256Hex(`${kind}-${index}`),
      tests: 1, failed: Number(failed), passed: Number(!failed), skipped: 0, cancelled: 0, todo: 0 },
  }));
  const report = { schema_version: 2, run_at, execute: true, ok: !failed, reported_ok: !failed,
    environment: { platform: process.platform, arch: process.arch, node: process.version },
    source: { stable: true, before: source, after: source }, results };
  writeFileSync(path, JSON.stringify(report), { flag: 'wx' });
  return path;
}

/** Every invocation owns its private store. Only --current may read an existing project. */
export async function runShadowDemo(mode: '--verify' | '--current' = '--verify') {
  assert.ok(mode === '--verify' || mode === '--current');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ano-shadow-demo-')));
  const key = randomBytes(32);
  try {
    const directory = join(base, 'state');
    mkdirSync(directory, { mode: 0o700 });
    const tenantDigest = sha256Hex('local-shadow-demo');
    if (mode === '--current') {
      const root = realpathSync(process.cwd());
      const host = await RepositoryShadow.attach({ directory, key, tenantDigest, root }, 'create');
      const result = await host.refresh();
      await host.stop();
      return { scope: 'local-summary' as const, status: result.status,
        layers: result.layers.map(({ samples, failures, decision }) => ({ samples, failures, kind: decision.kind,
          reason: decision.reason, selected: decision.selected, risk: decision.shadow_risk })) };
    }
    const root = join(base, 'fixture');
    mkdirSync(join(root, '.pm', 'quality-runs'), { recursive: true });
    let clock = Date.parse('2025-01-02T00:00:00Z');
    const options = { directory, key, tenantDigest, root, now: () => clock };
    const first = writeFixture(root, 0, clock - 60_000);
    for (let i = 1; i < 48; i++) writeFixture(root, i, clock - (60 - i) * 1000);
    const control = await conflict(root);
    const host = await RepositoryShadow.attach(options, 'create');
    const initial = await host.previewBrief();
    assert.deepEqual(await conflict(root, host), control);
    const before = await host.refresh();
    assert.ok(before.status === 'observed' && before.layers.length === 2);
    assert.ok(before.layers.every(row => row.samples === 48 && row.forward.scored === 0));
    clock += 1000;
    const next = await RepositoryShadow.attach({ ...options, expectedHead: before.head }, 'open');
    const suggestion = await next.previewBrief();
    assert.deepEqual(await conflict(root, next), control);
    writeFixture(root, 48, clock);
    const after = await next.refresh();
    assert.ok(after.status === 'observed');
    for (const row of after.layers) {
      const prediction: number | null = before.layers.find(prior => prior.decision.kind === row.decision.kind)!.decision.shadow_risk;
      assert.ok(prediction !== null);
      assert.deepEqual(row.forward, { scored: 1, failures: 1, brier: (prediction - 1) ** 2 });
    }
    assert.deepEqual(await next.refresh(), after);
    renameSync(first, `${first}.withdrawn`);
    assert.equal((await next.refresh()).status, 'withdrawn');
    const stopped = await next.stop();
    const reopened = await RepositoryShadow.attach({ ...options, expectedHead: stopped }, 'open');
    assert.equal((await reopened.refresh()).status, 'stopped');
    const final = await reopened.previewBrief();
    const transitions = [initial.recommendation, suggestion.recommendation, final.recommendation];
    assert.deepEqual(transitions, ['champion', 'preflight', 'champion']);
    return { scope: 'synthetic-only' as const, status: 'verified' as const, tools: control.tools.length,
      transitions, responses_matched: 2, stopped: true,
      layers: after.layers.map(row => ({ kind: row.decision.kind, samples: row.samples, forward: row.forward })) };
  } finally {
    key.fill(0);
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (isDirectInvocation(process.argv[1], import.meta.url)) {
  const mode = process.argv[2] ?? '--verify';
  assert.ok(process.argv.length <= 3 && (mode === '--verify' || mode === '--current'), 'Expected --verify or --current');
  const result = await runShadowDemo(mode);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.scope === 'local-summary' && result.status !== 'observed') process.exitCode = 1;
}
