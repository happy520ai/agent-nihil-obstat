import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runShadowDemo } from '../../scripts/bench/evolution-shadow-run.ts';

const script = fileURLToPath(new URL('../../scripts/bench/evolution-shadow-run.ts', import.meta.url));

test('offline shadow demonstration verifies prospective scoring and restores the baseline', async () => {
  const result = await runShadowDemo();
  assert.equal(result.scope, 'synthetic-only');
  assert.equal(result.status, 'verified');
  assert.deepEqual(result.transitions, ['champion', 'preflight', 'champion']);
  assert.equal(result.responses_matched, 2);
  assert.equal(result.tools, 7);
  assert.equal(result.stopped, true);
  assert.deepEqual(result.layers.map(x => [x.kind, x.samples, x.forward.scored, x.forward.failures]),
    [['coverage', 49, 1, 1], ['test', 49, 1, 1]]);
  assert.doesNotMatch(JSON.stringify(result), /unit_root|stderr|source_sha256|tenant|quality-runs/);
});

test('CLI never requires a private archive or creates project state and fails closed on missing data', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ano-clean-demo-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', timeout: 30_000 });
  const demo = run('--verify');
  assert.equal(demo.status, 0, demo.stderr);
  assert.equal(JSON.parse(demo.stdout).scope, 'synthetic-only');
  const empty = run('--current');
  assert.equal(empty.status, 1);
  assert.deepEqual(JSON.parse(empty.stdout), { scope: 'local-summary', status: 'unavailable', layers: [] });
  assert.notEqual(run('--unknown').status, 0);
  assert.deepEqual(readdirSync(cwd), []);
});
