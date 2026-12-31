import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { brief } from '../../src/surface/service-brief.ts';

/**
 * Full brief acceptance: one cold call followed by five consecutive warm calls.
 * Measures the product entry point plus JSON serialization, never a Graph-only
 * microbenchmark. Output contains aggregate metadata only, not task/note text.
 *
 * Usage: node scripts/bench-timing/brief-acceptance.ts <project-root> [report.json]
 * A nonzero exit means at least one cold/warm budget or completeness check failed.
 */
const root = process.argv[2];
if (!root) throw new Error('An explicit project root is required');
const budgetMs = 500;
const samples: Array<Record<string, unknown> & { ms: number; complete: boolean }> = [];
const phaseSamples: Array<{ readonly call: number; readonly phase: string; readonly startedMs: number; readonly endedMs: number }> = [];
const callStarts: number[] = [];
const callEnds: number[] = [];

function callStart(call: number): number {
  return callStarts[call] ?? 0;
}

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]!.toFixed(2));
}

function intervalUnionMs(intervals: readonly { readonly startedMs: number; readonly endedMs: number }[]): number {
  const sorted = [...intervals].sort((a, b) => a.startedMs - b.startedMs);
  let total = 0;
  let start: number | undefined;
  let end = 0;
  for (const interval of sorted) {
    if (start === undefined) { start = interval.startedMs; end = interval.endedMs; continue; }
    if (interval.startedMs <= end) end = Math.max(end, interval.endedMs);
    else { total += end - start; start = interval.startedMs; end = interval.endedMs; }
  }
  return start === undefined ? 0 : total + end - start;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

for (let call = 0; call < 6; call += 1) {
  const callStartedMs = performance.now();
  callStarts[call] = callStartedMs;
  const started = performance.now();
  const callPhases: typeof phaseSamples = [];
  const result = await brief(resolve(root), {}, {
    phaseTrace: event => callPhases.push({ call, ...event }),
    connectionPhaseTrace: event => callPhases.push({ call, ...event }),
  });
  const briefMs = performance.now() - started;
  const serializeStarted = performance.now();
  const serialized = JSON.stringify(result);
  const serializeMs = performance.now() - serializeStarted;
  const callEndedMs = performance.now();
  const ms = callEndedMs - callStartedMs;
  callEnds[call] = callEndedMs;
  phaseSamples.push(...callPhases);
  const parsed = record(JSON.parse(serialized));
  const graph = record(parsed['graph']);
  const connected = record(parsed['connected']);
  const counts = record(connected['tasks']);
  const taskTruncation = record(parsed['task_truncation']);
  const truncated = Array.isArray(parsed['truncated']) ? parsed['truncated'] as unknown[] : [];
  const tasks = parsed['tasks'];
  const total = taskTruncation['total'] ?? (Array.isArray(tasks) ? tasks.length : null);
  const complete = parsed['phase'] === 'P7'
    && Array.isArray(tasks) && typeof total === 'number' && total >= tasks.length
    && typeof graph['files'] === 'number' && typeof graph['symbols'] === 'number'
    && typeof record(graph['freshness'])['status'] === 'string'
    && parsed['memory'] !== null && typeof parsed['memory'] === 'object'
    && parsed['last_sessions'] !== null && typeof parsed['last_sessions'] === 'object'
    && (Array.isArray(parsed['touched']) || truncated.includes('touched'))
    && typeof connected['connected'] === 'boolean'
    && typeof counts['native'] === 'number' && typeof counts['imported'] === 'number';
  samples.push({
    call, mode: call === 0 ? 'cold-process-first-call' : 'warm-consecutive',
    ms: Number(ms.toFixed(2)), brief_ms: Number(briefMs.toFixed(2)), serialize_ms: Number(serializeMs.toFixed(2)), complete,
    phase: parsed['phase'], tasks_shown: Array.isArray(tasks) ? tasks.length : null,
    task_total: total, native_tasks: counts['native'], imported_tasks: counts['imported'],
    graph_status: graph['status'], graph_freshness: record(graph['freshness'])['status'],
    graph_files: graph['files'], graph_symbols: graph['symbols'],
    json_bytes: Buffer.byteLength(serialized), truncated,
  });
}
const durations = samples.map(sample => sample.ms);
const warmDurations = durations.slice(1);
const phases = [...new Set(phaseSamples.map(sample => sample.phase))].sort().map(phase => {
  const entries = phaseSamples.filter(sample => sample.phase === phase);
  return {
    phase,
    count: entries.length,
    p50_ms: percentile(entries.map(entry => entry.endedMs - entry.startedMs), 0.50),
    p95_ms: percentile(entries.map(entry => entry.endedMs - entry.startedMs), 0.95),
    p99_ms: percentile(entries.map(entry => entry.endedMs - entry.startedMs), 0.99),
    max_ms: percentile(entries.map(entry => entry.endedMs - entry.startedMs), 1),
    overlapped_call_count: entries.filter(entry => phaseSamples.some(other => other.call === entry.call
      && other.phase !== phase && other.startedMs < entry.endedMs && entry.startedMs < other.endedMs)).length,
  };
});
const report = {
  schema: 'ano.t271-brief-acceptance/2', generated_at: new Date().toISOString(),
  root: resolve(root), node: process.version, budget_ms: budgetMs,
  measurement: 'Full brief() plus JSON serialization; phase spans overlap by design; imports are outside timing; no capability roots or memory-context expansion requested',
  latency_ms: {
    cold_first: samples[0]!.ms,
    warm_count: warmDurations.length,
    warm_p50: percentile(warmDurations, 0.50),
    warm_p95: percentile(warmDurations, 0.95),
    warm_p99: percentile(warmDurations, 0.99),
    warm_max: percentile(warmDurations, 1),
    summed_phase_span_ms_call_0: Number(phaseSamples.filter(sample => sample.call === 0)
      .reduce((sum, sample) => sum + sample.endedMs - sample.startedMs, 0).toFixed(2)),
    phase_union_ms_call_0: Number(intervalUnionMs(phaseSamples.filter(sample => sample.call === 0)).toFixed(2)),
  },
  phase_timings: phases,
  phase_trace: phaseSamples.map(({ call, phase, startedMs, endedMs }) => ({
    call, phase, offset_ms: Number((startedMs - callStart(call)).toFixed(2)),
    call_total_ms: Number((callEnds[call]! - callStart(call)).toFixed(2)),
    duration_ms: Number((endedMs - startedMs).toFixed(2)),
  })),

  cold_first_under_budget: samples[0]!.ms < budgetMs,
  cold_first_five_under_budget: samples.slice(0, 5).every(sample => sample.ms < budgetMs),
  warm_five_under_budget: samples.slice(1).every(sample => sample.ms < budgetMs),
  all_complete: samples.every(sample => sample.complete),
  samples,
  limitations: [
    'Cold means first call in this process, not an OS-cache flush.',
    'Real project writers can invalidate the checkpoint and trigger full replay; no writer is stopped by this script.',
    'Declared truncation is part of the bounded brief contract; full details require source_read continuation.',
    'No business content, task titles, note text, or source rows are emitted.',
  ],
};
const output = `${JSON.stringify(report, null, 2)}\n`;
if (process.argv[3]) await writeFile(resolve(process.argv[3]), output, { flag: 'wx' });
process.stdout.write(output);
assert.equal(report.all_complete, true, 'brief sections must be complete or explicitly bounded');
if (!report.cold_first_five_under_budget || !report.warm_five_under_budget) process.exitCode = 1;
