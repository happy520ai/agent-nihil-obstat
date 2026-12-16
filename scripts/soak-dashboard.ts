/**
 * Local dashboard soak runner.
 *
 * Boots the real loopback dashboard server (src/surface/dashboard-server.ts) against a
 * throwaway synthetic workspace under os.tmpdir and polls the read-only snapshot and
 * operations endpoints for a bounded duration. It never touches a real project: the
 * only writes are the report file and the synthetic fixture itself, which is removed
 * after the service is closed and flushed. .pm before/after SHA-256 digests prove the
 * soak mutated nothing in PM state; a mismatch or unreadable digest fails the verdict.
 *
 * Report-only metrics: the only pass criterion is an error-free completed run with
 * actually observed samples, an unchanged .pm digest and successful cleanup.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDashboardServer, type DashboardServerHandle } from '../src/surface/dashboard-server.ts';

export const SOAK_SCHEMA = 'ano.dashboard-soak.v1';
export const DEFAULT_DURATION_MS = 10_000;
export const MAX_DURATION_MS = 86_400_000; // 24h
export const MIN_INTERVAL_MS = 50;
export const MAX_INTERVAL_MS = 86_400_000;
export const MAX_LATENCY_SAMPLES = 1000;
export const MAX_MEMORY_SAMPLES = 1000;
export const REQUEST_TIMEOUT_MS = 5_000;
export const CHECKPOINT_MAX_MS = 60_000;
/** Longer than this requires the caller to pass --duration-ms explicitly. */
export const LONG_RUN_THRESHOLD_MS = 600_000;
export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export type SoakStatus = 'running' | 'completed' | 'interrupted' | 'failed';
export type SoakVerdict = 'passed' | 'failed';

export interface SoakCliOptions {
  durationMs: number;
  intervalMs: number;
  output: string;
  durationExplicit: boolean;
}

export interface SoakRunOptions {
  durationMs?: number;
  intervalMs?: number;
  output: string;
  /** Synthetic workspace; defaults to a fresh dir under os.tmpdir. */
  workspace?: string;
  now?: () => Date;
  /** Set by the CLI when --duration-ms was passed explicitly. */
  durationExplicit?: boolean;
  /** Test hook: stop the loop early and report an interrupted run. Defaults to SIGINT/SIGTERM. */
  shouldStop?: () => boolean;
}

interface SampleState {
  successCount: number;
  errorCount: number;
  errorByKind: Record<string, number>;
  latencySamples: number[];
  memorySamples: { rss: number; heapUsed: number }[];
  /** Running maxima, kept across the full duration even after the sample cap. */
  rssMax: number;
  heapMax: number;
  snapshotSamples: number;
  operationsSamples: number;
}

function fail(message: string): never {
  throw new Error(message);
}

function dirname(path: string): string {
  const parts = path.split(sep);
  parts.pop();
  return parts.join(sep) || sep;
}

function isLoopbackUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1')
      && url.protocol === 'http:';
  } catch {
    return false;
  }
}

function inside(child: string, parent: string): boolean {
  const base = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  return child === parent || child.startsWith(base);
}

/** Strict CLI parse: unknown flags, duplicates and out-of-bounds values are hard errors. */
export function parseSoakArgs(argv: string[]): SoakCliOptions {
  const explicit = new Set<string>();
  let durationMs: number | undefined;
  let intervalMs: number | undefined;
  let output: string | undefined;
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index] ?? '';
    if (!flag.startsWith('--')) fail(`Unexpected positional argument: ${flag}`);
    if (explicit.has(flag)) fail(`Duplicate flag: ${flag}`);
    explicit.add(flag);
    const value = argv[index + 1];
    if (value === undefined) fail(`Missing value for ${flag}`);
    if (flag === '--duration-ms') {
      durationMs = Number(value);
      if (!Number.isSafeInteger(durationMs) || durationMs <= 0) fail(`--duration-ms must be a positive integer, got ${value}`);
      if (durationMs > MAX_DURATION_MS) fail(`--duration-ms must be <= ${MAX_DURATION_MS} (24h), got ${durationMs}`);
    } else if (flag === '--interval-ms') {
      intervalMs = Number(value);
      if (!Number.isSafeInteger(intervalMs) || intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_INTERVAL_MS) {
        fail(`--interval-ms must be an integer in [${MIN_INTERVAL_MS}, ${MAX_INTERVAL_MS}], got ${value}`);
      }
    } else if (flag === '--output') {
      output = value;
    } else {
      fail(`Unknown flag: ${flag}`);
    }
  }
  if (output === undefined) fail('--output is required');
  if (!isAbsolute(output)) fail('--output must be an absolute path');
  const resolvedOutput = resolve(output);
  if (inside(resolvedOutput, PROJECT_ROOT)) fail(`--output must be outside the project: ${resolvedOutput}`);
  if (!existsSync(dirname(resolvedOutput))) fail(`--output directory does not exist: ${dirname(resolvedOutput)}`);
  if (durationMs === undefined) durationMs = DEFAULT_DURATION_MS;
  if (intervalMs === undefined) intervalMs = Math.min(1_000, Math.max(MIN_INTERVAL_MS, Math.floor(durationMs / 10)));
  if (durationMs > LONG_RUN_THRESHOLD_MS && !explicit.has('--duration-ms')) {
    fail(`Runs longer than ${LONG_RUN_THRESHOLD_MS}ms require an explicit --duration-ms`);
  }
  return { durationMs, intervalMs, output: resolvedOutput, durationExplicit: explicit.has('--duration-ms') };
}

/**
 * SHA-256 over the .pm tree (relative paths + bytes + entry count). A missing .pm
 * directory is a valid empty-project state; read errors on existing files propagate.
 */
export async function hashPmDirectory(pmDirectory: string): Promise<string> {
  const rels: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // A missing .pm directory is a valid empty-project state.
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const childRel = rel.length > 0 ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(join(dir, entry.name), childRel);
      else rels.push(childRel); // Files, symlinks and anything else: hashed, read errors propagate.
    }
  };
  await walk(pmDirectory, '');
  const hash = createHash('sha256');
  for (const rel of rels) {
    hash.update(`${rel}\0`);
    hash.update(await readFile(join(pmDirectory, ...rel.split('/'))));
    hash.update('\0');
  }
  hash.update(`entries=${rels.length}\0`);
  return hash.digest('hex');
}

async function writeSyntheticWorkspace(root: string): Promise<void> {
  await mkdir(join(root, '.pm'), { recursive: true });
  const task = { id: 'SOAK-1', title: 'Synthetic soak task', status: 'in_progress', files: ['src/synthetic.ts'], created: '2026-12-09T00:00:00Z', updated: '2026-12-09T00:00:00Z' };
  await writeFile(join(root, '.pm', 'tasks.json'), JSON.stringify({ seq: 1, tasks: [task] }), 'utf8');
  await writeFile(join(root, '.pm', 'sessions.json'), JSON.stringify({ seq: 0, sessions: [] }), 'utf8');
  await writeFile(join(root, '.pm', 'roadmap.json'), JSON.stringify({ seq: 0, milestones: [] }), 'utf8');
  await writeFile(join(root, '.pm', 'changelog.md'), '# synthetic soak\n', 'utf8');
}

async function writeAtomic(path: string, data: string): Promise<void> {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, data, 'utf8');
  await rename(tmp, path);
}

function quantile(sorted: number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const a = sorted[base] ?? sorted[sorted.length - 1] ?? 0;
  const b = sorted[Math.min(base + 1, sorted.length - 1)] ?? a;
  return a + (b - a) * rest;
}

function memorySnapshot(): { rss: number; heapUsed: number } {
  const usage = process.memoryUsage();
  return { rss: usage.rss, heapUsed: usage.heapUsed };
}

async function fetchJson(url: string, timeoutMs: number): Promise<{ ok: boolean; kind: 'ok' | 'http' | 'timeout' | 'network' }> {
  if (!isLoopbackUrl(url)) return { ok: false, kind: 'network' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { method: 'GET', signal: controller.signal, redirect: 'manual' });
    const body = await response.text();
    if (response.status !== 200) return { ok: false, kind: 'http' };
    void JSON.parse(body);
    return { ok: true, kind: 'ok' };
  } catch {
    return { ok: false, kind: 'timeout' };
  } finally {
    clearTimeout(timer);
  }
}

async function sampleOnce(state: SampleState, baseUrl: string): Promise<void> {
  const base = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  for (const path of ['/api/dashboard', '/api/dashboard/operations?limit=100']) {
    const started = performance.now();
    const result = await fetchJson(`${base}${path}`, REQUEST_TIMEOUT_MS);
    const latency = performance.now() - started;
    if (result.ok) {
      state.successCount += 1;
      if (path.startsWith('/api/dashboard/operations')) state.operationsSamples += 1; else state.snapshotSamples += 1;
    } else {
      state.errorCount += 1;
      state.errorByKind[result.kind] = (state.errorByKind[result.kind] ?? 0) + 1;
    }
    if (state.latencySamples.length < MAX_LATENCY_SAMPLES) state.latencySamples.push(latency);
  }
  const memory = memorySnapshot();
  state.rssMax = Math.max(state.rssMax, memory.rss);
  state.heapMax = Math.max(state.heapMax, memory.heapUsed);
  if (state.memorySamples.length < MAX_MEMORY_SAMPLES) state.memorySamples.push(memory);
}

function reportShape(params: {
  status: SoakStatus;
  startedAt: string;
  endedAt: string;
  requestedDurationMs: number;
  actualDurationMs: number;
  state: SampleState;
  pmBefore: string;
  pmAfter: string | null;
  workspace: string;
  cleanup: { status: 'done' | 'failed' | 'skipped'; error: string | null };
  durationExplicit: boolean;
}): Record<string, unknown> {
  const latencies = [...params.state.latencySamples].sort((a, b) => a - b);
  const pmReadable = params.pmAfter !== null;
  const pmUnchanged = pmReadable && params.pmBefore === params.pmAfter;
  const verdict: SoakVerdict = params.status === 'completed'
    && params.state.errorCount === 0
    && params.state.successCount > 0
    && pmUnchanged
    && params.cleanup.status !== 'failed' ? 'passed' : 'failed';
  return {
    schema: SOAK_SCHEMA,
    run: {
      startedAt: params.startedAt,
      endedAt: params.endedAt,
      status: params.status,
      verdict,
      requestedDurationMs: params.requestedDurationMs,
      actualDurationMs: params.actualDurationMs,
      durationExplicit: params.durationExplicit,
      note: 'verdict=passed only for an error-free completed run with observed samples, an unchanged .pm digest and successful cleanup; interrupted/failed runs are never passed',
    },
    workspace: { root: params.workspace, synthetic: true, boundary: `os.tmpdir (${tmpdir()})` },
    limits: {
      maxDurationMs: MAX_DURATION_MS,
      minIntervalMs: MIN_INTERVAL_MS,
      maxIntervalMs: MAX_INTERVAL_MS,
      maxLatencySamples: MAX_LATENCY_SAMPLES,
      maxMemorySamples: MAX_MEMORY_SAMPLES,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
      checkpointMaxMs: CHECKPOINT_MAX_MS,
      longRunThresholdMs: LONG_RUN_THRESHOLD_MS,
    },
    counters: {
      successCount: params.state.successCount,
      errorCount: params.state.errorCount,
      snapshotSamples: params.state.snapshotSamples,
      operationsSamples: params.state.operationsSamples,
    },
    latencyMs: {
      samples: latencies.length,
      min: latencies.length > 0 ? latencies[0] ?? null : null,
      p50: quantile(latencies, 0.5),
      p90: quantile(latencies, 0.9),
      p95: quantile(latencies, 0.95),
      p99: quantile(latencies, 0.99),
      max: latencies.length > 0 ? latencies[latencies.length - 1] ?? null : null,
    },
    memory: { samples: params.state.memorySamples.length, rssMaxBytes: params.state.rssMax, heapUsedMaxBytes: params.state.heapMax },
    errors: { count: params.state.errorCount, byKind: params.state.errorByKind },
    pm: {
      beforeSha256: params.pmBefore,
      afterSha256: params.pmAfter,
      unchanged: pmUnchanged,
      readable: pmReadable,
    },
    cleanup: params.cleanup,
  };
}

/** Run one bounded soak. Exported so unit tests can drive short runs in-process. */
export async function run(options: SoakRunOptions): Promise<Record<string, unknown>> {
  // Reject a relative raw output before resolving it; the report must be a real absolute path.
  if (!isAbsolute(options.output)) fail('--output must be an absolute path');
  const durationMs = options.durationMs ?? DEFAULT_DURATION_MS;
  const intervalMs = options.intervalMs ?? 1_000;
  const output = resolve(options.output);
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0 || durationMs > MAX_DURATION_MS) fail(`durationMs must be in (0, ${MAX_DURATION_MS}]`);
  if (!Number.isSafeInteger(intervalMs) || intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_INTERVAL_MS) fail(`intervalMs must be in [${MIN_INTERVAL_MS}, ${MAX_INTERVAL_MS}]`);
  if (inside(output, PROJECT_ROOT)) fail(`--output must be outside the project: ${output}`);
  if (!existsSync(dirname(output))) fail(`--output directory does not exist: ${dirname(output)}`);
  const workspace = options.workspace === undefined ? await mkdtemp(join(tmpdir(), 'ano-dashboard-soak-')) : resolve(options.workspace);
  const workspaceOwner = options.workspace === undefined;
  if (inside(output, workspace)) fail(`--output must be outside the synthetic workspace: ${output}`);
  const now = options.now ?? (() => new Date());
  if (workspaceOwner) await writeSyntheticWorkspace(workspace);
  const pmBefore = await hashPmDirectory(join(workspace, '.pm'));
  const state: SampleState = { successCount: 0, errorCount: 0, errorByKind: {}, latencySamples: [], memorySamples: [], rssMax: 0, heapMax: 0, snapshotSamples: 0, operationsSamples: 0 };
  const startedAt = now().toISOString();
  const startedMs = Date.now();
  const checkpointMs = Math.min(Math.max(intervalMs, 1_000), CHECKPOINT_MAX_MS);
  let status: SoakStatus = 'completed';
  let handle: DashboardServerHandle | undefined;
  const signalStop = { value: false };
  const onSignal = (): void => { signalStop.value = true; };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const isStopped = (): boolean => signalStop.value || (options.shouldStop?.() ?? false);
  let cleanup: { status: 'done' | 'failed' | 'skipped'; error: string | null } = { status: 'skipped', error: null };
  let pmAfter: string | null = null;
  let failure: Error | undefined;
  try {
    handle = await startDashboardServer({ root: workspace, port: 0 });
    const deadline = startedMs + durationMs;
    let lastCheckpointMs = startedMs;
    while (Date.now() < deadline && !isStopped()) {
      await sampleOnce(state, handle.url);
      const remaining = deadline - Date.now();
      await new Promise((resolveSleep) => { setTimeout(resolveSleep, Math.max(0, Math.min(intervalMs, remaining))).unref(); });
      const nowMs = Date.now();
      if (nowMs - lastCheckpointMs >= checkpointMs || isStopped() || nowMs >= deadline) {
        lastCheckpointMs = nowMs;
        // Intermediate checkpoints report a running run, never a completed one.
        await writeAtomic(output, JSON.stringify(reportShape({
          status: 'running', startedAt, endedAt: now().toISOString(), requestedDurationMs: durationMs,
          actualDurationMs: nowMs - startedMs, state, pmBefore, pmAfter, workspace, cleanup,
          durationExplicit: options.durationExplicit === true,
        }), null, 2));
      }
    }
    status = isStopped() ? 'interrupted' : 'completed';
  } catch (error) {
    status = 'failed';
    failure = error instanceof Error ? error : new Error(String(error));
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    // Close strictly before hashing and before deleting anything we own; a failure at any
    // stage is recorded exactly once and never overwritten by a later stage.
    let stageError: string | null = null;
    if (handle) {
      try { await handle.close(); } catch (error) { stageError = `close: ${String(error)}`; }
    }
    if (stageError === null) {
      try { pmAfter = await hashPmDirectory(join(workspace, '.pm')); } catch (error) { stageError = `pm-hash: ${String(error)}`; }
    }
    if (stageError === null && workspaceOwner) {
      try { await rm(workspace, { recursive: true, force: true }); } catch (error) { stageError = `cleanup: ${String(error)}`; }
    }
    if (stageError !== null) cleanup = { status: 'failed', error: stageError };
    else if (workspaceOwner) cleanup = { status: 'done', error: null };
    else cleanup = { status: 'skipped', error: null };
  }
  const finalReport = reportShape({
    status, startedAt, endedAt: now().toISOString(), requestedDurationMs: durationMs,
    actualDurationMs: Date.now() - startedMs, state, pmBefore, pmAfter, workspace, cleanup,
    durationExplicit: options.durationExplicit === true,
  });
  await writeAtomic(output, JSON.stringify(finalReport, null, 2));
  if (failure) throw failure;
  return finalReport;
}

async function main(): Promise<void> {
  const options = parseSoakArgs(process.argv.slice(2));
  const report = await run({ durationMs: options.durationMs, intervalMs: options.intervalMs, output: options.output, durationExplicit: options.durationExplicit });
  const runPart = report.run as Record<string, unknown>;
  const counters = report.counters as Record<string, unknown>;
  const errors = report.errors as Record<string, unknown>;
  console.log(`soak ${String(runPart.status)} verdict=${String(runPart.verdict)}: success=${String(counters.successCount)} errors=${String(errors.count)} report=${options.output}`);
  if (runPart.verdict !== 'passed') process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
