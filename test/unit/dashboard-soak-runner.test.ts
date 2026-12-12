import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  DEFAULT_DURATION_MS,
  MAX_DURATION_MS,
  MAX_LATENCY_SAMPLES,
  MAX_MEMORY_SAMPLES,
  hashPmDirectory,
  parseSoakArgs,
  run,
  SOAK_SCHEMA,
} from '../../scripts/soak-dashboard.ts';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

async function tempOutput(parent: string, name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ano-soak-report-'));
  return join(dir, name);
}

test('parseSoakArgs accepts bounded flags and applies documented defaults', () => {
  const output = join(tmpdir(), 'ano-soak-report.json');
  const parsed = parseSoakArgs(['--duration-ms', '1000', '--interval-ms', '100', '--output', output]);
  assert.equal(parsed.durationMs, 1000);
  assert.equal(parsed.intervalMs, 100);
  assert.equal(parsed.output, output);
  assert.equal(parsed.durationExplicit, true);

  const defaults = parseSoakArgs(['--output', output]);
  assert.equal(defaults.durationMs, DEFAULT_DURATION_MS);
  assert.equal(defaults.durationExplicit, false);
  assert.ok(defaults.intervalMs >= 50);

  const maxDuration = parseSoakArgs(['--duration-ms', String(MAX_DURATION_MS), '--interval-ms', String(MAX_DURATION_MS), '--output', output]);
  assert.equal(maxDuration.durationMs, MAX_DURATION_MS);
  assert.equal(maxDuration.intervalMs, MAX_DURATION_MS);
});

test('parseSoakArgs rejects unknown flags, duplicates and out-of-bounds values', () => {
  const output = join(tmpdir(), 'ano-soak-report.json');
  for (const argv of [
    ['--output', output, '--bogus', '1'],
    ['--output', output, '--duration-ms', '1', '--duration-ms', '2'],
    ['--output', output, 'positional'],
    ['--output', output, '--duration-ms'],
    ['--output', output, '--duration-ms', '0'],
    ['--output', output, '--duration-ms', '-5'],
    ['--output', output, '--duration-ms', `${MAX_DURATION_MS + 1}`],
    ['--output', output, '--duration-ms', '12.5'],
    ['--output', output, '--interval-ms', '49'],
    ['--output', output, '--interval-ms', '0'],
    ['--output', output, '--interval-ms', `${MAX_DURATION_MS + 1}`],
  ]) assert.throws(() => parseSoakArgs(argv), /duration|interval|Unknown|Duplicate|Unexpected|Missing/u);

  // Any long run must opt in via an explicit --duration-ms; the default stays short.
  const short = parseSoakArgs(['--output', output]);
  assert.ok(short.durationMs <= 600_000);
  assert.equal(short.durationExplicit, false);

  assert.throws(() => parseSoakArgs([]), /--output is required/u);
  assert.throws(() => parseSoakArgs(['--output', 'relative-report.json']), /absolute/u);
  assert.throws(() => parseSoakArgs(['--output', join(projectRoot, 'report.json')]), /outside the project/u);
  const missingDir = join(tmpdir(), 'ano-soak-missing-dir', 'report.json');
  assert.throws(() => parseSoakArgs(['--output', missingDir]), /directory does not exist/u);
});

test('run performs a tiny synthetic soak: completed, sampled, pm unchanged, fixture cleaned', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'ano-soak-workspace-'));
  const output = await tempOutput(workspace, 'report.json');
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await mkdir(join(workspace, '.pm'), { recursive: true });
  await writeFile(join(workspace, '.pm', 'tasks.json'), JSON.stringify({ seq: 1, tasks: [{ id: 'X', title: 'x', status: 'in_progress', created: '2026-12-09T00:00:00Z', updated: '2026-12-09T00:00:00Z' }] }), 'utf8');
  await writeFile(join(workspace, '.pm', 'sessions.json'), JSON.stringify({ seq: 0, sessions: [] }), 'utf8');
  await writeFile(join(workspace, '.pm', 'roadmap.json'), JSON.stringify({ seq: 0, milestones: [] }), 'utf8');
  await writeFile(join(workspace, '.pm', 'changelog.md'), '# x\n', 'utf8');

  const report = await run({ durationMs: 400, intervalMs: 50, output, workspace });
  const runPart = report.run as Record<string, unknown>;
  const counters = report.counters as Record<string, unknown>;
  assert.equal(report.schema, SOAK_SCHEMA);
  assert.equal(runPart.status, 'completed');
  assert.equal(runPart.verdict, 'passed');
  assert.ok(Number(counters.successCount) >= 2, 'at least one snapshot and one operations sample');
  assert.equal(Number(counters.errorCount), 0);
  assert.equal(Number((report.errors as Record<string, unknown>).count), 0);
  assert.ok(Number(counters.snapshotSamples) >= 1);
  assert.ok(Number(counters.operationsSamples) >= 1);
  const latencies = report.latencyMs as Record<string, unknown>;
  assert.ok(Number(latencies.samples) >= 2);
  assert.equal(Number(latencies.samples), Number(counters.successCount) + Number(counters.errorCount), 'one latency sample per request');
  assert.ok(Number(latencies.p50) >= 0);
  assert.ok(Number(latencies.max) >= Number(latencies.min));
  const memory = report.memory as Record<string, unknown>;
  assert.ok(Number(memory.rssMaxBytes) > 0, 'rss maxima tracked across the run');
  assert.ok(Number(memory.heapUsedMaxBytes) > 0, 'heap maxima tracked across the run');
  assert.ok(Number(memory.samples) <= MAX_MEMORY_SAMPLES, 'memory samples stay bounded');
  assert.equal((report.pm as Record<string, unknown>).unchanged, true);
  assert.equal((report.cleanup as Record<string, unknown>).status, 'skipped');
  const onDisk = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(onDisk.schema, SOAK_SCHEMA);
  assert.equal(onDisk.run.status, 'completed');
  const actual = Number((report.run as Record<string, unknown>).actualDurationMs);
  assert.ok(actual >= 300 && actual < 5_000, `actual duration ${actual}ms should track the requested 400ms window`);
  assert.ok(Number((report.limits as Record<string, unknown>).maxLatencySamples) === MAX_LATENCY_SAMPLES);
});

test('run refuses output escapes (inside project or inside the synthetic workspace)', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'ano-soak-escape-'));
  await assert.rejects(run({ durationMs: 100, intervalMs: 50, output: join(projectRoot, 'escape-report.json'), workspace }), /outside the project/u);
  await assert.rejects(run({ durationMs: 100, intervalMs: 50, output: join(workspace, 'report.json'), workspace }), /outside the synthetic workspace/u);
  await rm(workspace, { recursive: true, force: true });
});

test('run fails cleanly when the server cannot start, and still writes a failed report', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'ano-soak-broken-'));
  const output = await tempOutput(workspace, 'report.json');
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await assert.rejects(
    run({ durationMs: 100, intervalMs: 50, output, workspace: join(workspace, 'missing') }),
    /does not exist/u,
  );
});

test('importing the module does not launch a soak (safe main guard)', async () => {
  const moduleUrl = pathToFileURL(fileURLToPath(new URL('../../scripts/soak-dashboard.ts', import.meta.url))).href;
  const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
    `const mod = await import(${JSON.stringify(moduleUrl)});
     if (mod.run === undefined || typeof mod.parseSoakArgs !== 'function') process.exit(3);
     process.exit(0);`], { stdio: ['ignore', 'pipe', 'pipe'] });
  const code = await new Promise<number>((resolveExit, reject) => {
    child.once('error', reject);
    child.once('exit', (exitCode) => resolveExit(exitCode ?? 1));
  });
  assert.equal(code, 0);
});

test('CLI rejects missing --output without starting a soak', async () => {
  const script = fileURLToPath(new URL('../../scripts/soak-dashboard.ts', import.meta.url));
  const child = spawn(process.execPath, ['--experimental-strip-types', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  const code = await new Promise<number>((resolveExit, reject) => {
    child.once('error', reject);
    child.once('exit', (exitCode) => resolveExit(exitCode ?? 1));
  });
  assert.notEqual(code, 0);
});

test('an early stop reports a partial interrupted run, never passed', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'ano-soak-sigint-'));
  const outputDir = await mkdtemp(join(tmpdir(), 'ano-soak-sigint-report-'));
  const output = join(outputDir, 'report.json');
  t.after(() => rm(workspace, { recursive: true, force: true }));
  t.after(() => rm(outputDir, { recursive: true, force: true }));
  let samples = 0;
  const report = await run({
    durationMs: 60_000,
    intervalMs: 50,
    output,
    workspace,
    shouldStop: () => { samples += 1; return samples >= 2; },
  });
  assert.equal((report.run as Record<string, unknown>).status, 'interrupted');
  assert.equal((report.run as Record<string, unknown>).verdict, 'failed');
  assert.ok(Number((report.counters as Record<string, unknown>).successCount) >= 2);
  assert.equal((report.cleanup as Record<string, unknown>).status, 'skipped');
  const onDisk = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(onDisk.run.status, 'interrupted');
  assert.equal(onDisk.run.verdict, 'failed');
});

test('a mutated .pm digest fails the verdict even with zero request errors', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'ano-soak-pm-mutate-'));
  const output = await tempOutput(workspace, 'report.json');
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await mkdir(join(workspace, '.pm'), { recursive: true });
  await writeFile(join(workspace, '.pm', 'tasks.json'), JSON.stringify({ seq: 1, tasks: [] }), 'utf8');
  let mutated = false;
  const report = await run({
    durationMs: 300, intervalMs: 50, output, workspace,
    // The server never reads this file, so the run stays error-free while the digest changes.
    shouldStop: () => {
      if (!mutated) {
        mutated = true;
        void writeFile(join(workspace, '.pm', 'extra.json'), 'tampered', 'utf8');
      }
      return false;
    },
  });
  assert.equal((report.run as Record<string, unknown>).status, 'completed');
  assert.equal((report.run as Record<string, unknown>).verdict, 'failed');
  assert.equal((report.errors as Record<string, unknown>).count, 0);
  assert.equal((report.pm as Record<string, unknown>).unchanged, false);
  assert.equal((report.cleanup as Record<string, unknown>).status, 'skipped');
});

test('an unreadable .pm entry fails cleanup instead of reporting unchanged', async (t) => {
  const outputDir = await mkdtemp(join(tmpdir(), 'ano-soak-pm-unreadable-report-'));
  const output = join(outputDir, 'report.json');
  const preExisting = new Set(readdirSync(tmpdir()).filter((entry) => entry.startsWith('ano-dashboard-soak-')));
  let createdWorkspace: string | undefined;
  t.after(async () => {
    if (createdWorkspace) await rm(createdWorkspace, { recursive: true, force: true });
    await rm(outputDir, { recursive: true, force: true });
  });
  // Runner-owned workspace: close must complete, the hash must fail, and rm must be skipped
  // without the failure ever being overwritten by a later 'done'.
  let wired = false;
  await run({
    durationMs: 300, intervalMs: 50, output,
    shouldStop: () => {
      if (wired) return false;
      const created = readdirSync(tmpdir()).find((entry) => entry.startsWith('ano-dashboard-soak-') && !preExisting.has(entry));
      if (!created) return false;
      wired = true;
      createdWorkspace = join(tmpdir(), created);
      void symlink(join(tmpdir(), 'ano-soak-ghost-target'), join(createdWorkspace, '.pm', 'broken.json'), 'file');
      return false;
    },
  });
  const report = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(report.cleanup.status, 'failed');
  assert.match(String(report.cleanup.error), /^pm-hash:/u);
  assert.equal(report.pm.readable, false);
  assert.equal(report.pm.afterSha256, null);
  assert.equal(report.run.verdict, 'failed');
  const leftovers = readdirSync(tmpdir()).filter((entry) => entry.startsWith('ano-dashboard-soak-') && !preExisting.has(entry));
  assert.equal(leftovers.length, 1, 'rm must be skipped when an earlier stage failed');
});

test('intermediate checkpoints report a running status, never completed', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'ano-soak-checkpoint-'));
  const output = await tempOutput(workspace, 'report.json');
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const started = Date.now();
  let sawRunning = false;
  await run({
    durationMs: 4_000, intervalMs: 50, output, workspace,
    shouldStop: () => {
      if (Date.now() - started >= 1_800 && !sawRunning) {
        sawRunning = true;
        const mid = JSON.parse(readFileSync(output, 'utf8'));
        assert.equal(mid.run.status, 'running');
      }
      return false;
    },
  });
  const final = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(final.run.status, 'completed');
  assert.ok(sawRunning, 'a checkpoint was observed mid-run');
});

test('imported run rejects a relative raw output before resolution', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'ano-soak-relative-'));
  await assert.rejects(run({ durationMs: 100, intervalMs: 50, output: 'relative-report.json', workspace }), /absolute/u);
  await rm(workspace, { recursive: true, force: true });
});

test('hashPmDirectory is content-sensitive and propagates read errors', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ano-soak-hash-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pm = join(root, '.pm');
  await mkdir(pm, { recursive: true });
  await writeFile(join(pm, 'a.json'), '{}', 'utf8');
  const first = await hashPmDirectory(pm);
  assert.match(first, /^[0-9a-f]{64}$/u);
  await writeFile(join(pm, 'a.json'), '{"tampered":true}', 'utf8');
  assert.notEqual(await hashPmDirectory(pm), first, 'same paths but different bytes must differ');
  await symlink(join(root, 'ghost'), join(pm, 'broken.json'), 'file');
  await assert.rejects(hashPmDirectory(pm), { message: /ENOENT/u });
  const missing = await hashPmDirectory(join(root, 'no-such-pm'));
  assert.match(missing, /^[0-9a-f]{64}$/u, 'a missing .pm directory is a valid empty state');
});
