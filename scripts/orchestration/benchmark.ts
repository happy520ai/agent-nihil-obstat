#!/usr/bin/env node
/**
 * M29 / T-220: reproducible local orchestration evaluation harness.
 *
 * Scope boundary (authorization: M28+M29, T-220):
 *  - This module NEVER launches a real agent, never touches the network, and
 *    never produces external cost. The only execution mode shipped here is
 *    `simulation`: a deterministic, seeded virtual-clock event simulation.
 *  - `observed_host` records are accepted ONLY as pre-recorded, evidence-bound
 *    payloads supplied by a caller (with host evidence ids). The harness never
 *    fabricates observed data, and any mode mixing the two is rejected.
 *  - Everything is reproducible: same fixture + config + seed => byte-identical
 *    report digest.
 *
 * Metrics (per run and aggregated):
 *  - independently accepted effective outputs / pass rate
 *  - critical path time (virtual clock ms)
 *  - cost per accepted result
 *  - conflict rate (mutex overlaps), rework rate (redone work),
 *    recovery rate (retried dispatches that eventually accepted)
 *  - permission violations (must be 0; observed records must prove it)
 *  - budgets: runtime / cost / tokens / dispatches, all bounded by config
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Typed schemas
// ---------------------------------------------------------------------------

export type ExecutionMode = 'simulation' | 'observed_host';

export interface RepresentativeTask {
  readonly id: string;
  readonly title: string;
  /** Simulated base duration in virtual-clock milliseconds. */
  readonly base_duration_ms: number;
  /** Simulated base cost in accounting units. */
  readonly base_cost: number;
  /** Simulated token consumption. */
  readonly base_tokens: number;
  readonly depends_on: readonly string[];
  /** Independent acceptance criteria an effective output must satisfy. */
  readonly acceptance_criteria: readonly string[];
  /** Tasks sharing a mutex_group cannot overlap in execution. */
  readonly mutex_group?: string;
  /** Probability weights used by the seeded simulator (0..1). */
  readonly conflict_prone: number;
  readonly rework_prone: number;
  readonly failure_prone: number;
}

export interface RepresentativeTaskSet {
  readonly schema_version: 1;
  readonly description: string;
  readonly tasks: readonly RepresentativeTask[];
}

export interface BenchmarkBudget {
  /** Hard ceiling on virtual-clock milliseconds per run. */
  readonly max_runtime_ms: number;
  /** Hard ceiling on accounting cost units per run. */
  readonly max_cost: number;
  /** Hard ceiling on tokens per run. */
  readonly max_tokens: number;
  /** Hard ceiling on dispatches per run (bounds fan-out). */
  readonly max_dispatches: number;
}

export interface BenchmarkConfig {
  readonly schema_version: 1;
  /** Modes to evaluate; N is the concurrency level, 'resource_cap' uses max_concurrency. */
  readonly modes: readonly {
    readonly name: string;
    readonly concurrency: number;
  }[];
  /** Resource cap applied when mode name is 'resource_cap' (queues instead of unbounded dispatch). */
  readonly resource_cap_concurrency: number;
  readonly repetitions: number;
  readonly seed: number;
  readonly budget: BenchmarkBudget;
}

export interface RunMetrics {
  readonly mode: string;
  readonly concurrency: number;
  readonly repetition: number;
  readonly execution_mode: ExecutionMode;
  readonly dispatches: number;
  readonly accepted_outputs: number;
  readonly failed_outputs: number;
  readonly pass_rate: number | null;
  /** Elapsed virtual-clock time, including queueing, mutex waits and retries. */
  readonly critical_path_ms: number;
  readonly total_cost: number;
  readonly cost_per_accepted: number | null;
  readonly conflict_count: number;
  readonly conflict_rate: number | null;
  readonly rework_count: number;
  readonly rework_rate: number | null;
  readonly recovery_count: number;
  readonly recovery_rate: number | null;
  readonly permission_violations: number;
  readonly budget_violations: readonly string[];
  readonly within_budget: boolean;
}

export interface ModeAggregate {
  readonly mode: string;
  readonly concurrency: number;
  readonly execution_mode: ExecutionMode;
  readonly repetitions_run: number;
  readonly digest: string;
  readonly accepted_outputs: { readonly min: number | null; readonly median: number | null; readonly max: number | null; readonly mean: number | null };
  readonly pass_rate: { readonly min: number | null; readonly median: number | null; readonly max: number | null; readonly mean: number | null };
  readonly critical_path_ms: { readonly min: number | null; readonly median: number | null; readonly max: number | null; readonly mean: number | null };
  readonly cost_per_accepted: { readonly min: number | null; readonly median: number | null; readonly max: number | null; readonly mean: number | null };
  readonly conflict_rate: { readonly min: number | null; readonly median: number | null; readonly max: number | null; readonly mean: number | null };
  readonly rework_rate: { readonly min: number | null; readonly median: number | null; readonly max: number | null; readonly mean: number | null };
  readonly recovery_rate: { readonly min: number | null; readonly median: number | null; readonly max: number | null; readonly mean: number | null };
  readonly permission_violations_total: number;
  readonly budget_violation_runs: number;
  readonly quality_non_degradation_vs_single: boolean | null;
}

export interface OrchestrationBenchmarkReport {
  readonly schema_version: 1;
  readonly fixture_digest: string;
  readonly config_digest: string;
  readonly seed: number;
  readonly execution_mode: ExecutionMode;
  readonly modes: readonly ModeAggregate[];
  readonly quality_criterion: {
    readonly rule: string;
    readonly supported: boolean;
    readonly failing_modes: readonly string[];
  };
  readonly limitations: readonly string[];
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const PROBABILITY_FIELDS = ['conflict_prone', 'rework_prone', 'failure_prone'] as const;

export function validateTaskSet(input: unknown): RepresentativeTaskSet {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Task set must be an object');
  const set = input as Record<string, unknown>;
  if (set['schema_version'] !== 1) throw new Error('Unsupported task set schema_version');
  if (typeof set['description'] !== 'string' || !set['description'].trim()) throw new Error('Task set requires a description');
  if (!Array.isArray(set['tasks'])) throw new Error('Task set requires a tasks array');
  const ids = new Set<string>();
  for (const taskValue of set['tasks']) {
    if (!taskValue || typeof taskValue !== 'object' || Array.isArray(taskValue)) throw new Error('Each task must be an object');
    const task = taskValue as Record<string, unknown>;
    const id = task['id'];
    if (typeof id !== 'string' || !id.trim()) throw new Error('Task requires a non-empty id');
    if (ids.has(id)) throw new Error(`Duplicate task id ${id}`);
    ids.add(id);
    if (typeof task['title'] !== 'string' || !task['title'].trim()) throw new Error(`Task ${id} requires a title`);
    for (const field of ['base_duration_ms', 'base_cost', 'base_tokens'] as const) {
      const value = task[field];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`Task ${id} has invalid ${field}`);
    }
    if (!Number.isSafeInteger(task['base_tokens'])) throw new Error(`Task ${id} has invalid base_tokens (must be an integer)`);
    if (!Array.isArray(task['depends_on']) || task['depends_on'].some(d => typeof d !== 'string' || !d.trim())) {
      throw new Error(`Task ${id} has invalid depends_on`);
    }
    if (task['depends_on'].includes(id)) throw new Error(`Task ${id} depends on itself`);
    if (!Array.isArray(task['acceptance_criteria']) || task['acceptance_criteria'].length === 0
      || task['acceptance_criteria'].some(c => typeof c !== 'string' || !c.trim())) {
      throw new Error(`Task ${id} requires non-empty acceptance_criteria`);
    }
    if (task['mutex_group'] !== undefined && (typeof task['mutex_group'] !== 'string' || !task['mutex_group'].trim())) {
      throw new Error(`Task ${id} has invalid mutex_group`);
    }
    for (const field of PROBABILITY_FIELDS) {
      const value = task[field];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
        throw new Error(`Task ${id} has invalid ${field} (must be 0..1)`);
      }
    }
  }
  // Dependency targets must exist; cycle check.
  const byId = new Map((set['tasks'] as RepresentativeTask[]).map(t => [t.id, t]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new Error(`Dependency cycle includes ${id}`);
    visiting.add(id);
    for (const dep of byId.get(id)!.depends_on) {
      if (!byId.has(dep)) throw new Error(`Task ${id} depends on unknown task ${dep}`);
      visit(dep);
    }
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of byId.keys()) visit(id);
  return set as unknown as RepresentativeTaskSet;
}

function validateBudget(input: unknown): BenchmarkBudget {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Config requires a budget');
  const budget = input as Record<string, unknown>;
  for (const field of ['max_runtime_ms', 'max_cost', 'max_tokens', 'max_dispatches'] as const) {
    const value = budget[field];
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error(`budget.${field} must be a finite number > 0`);
    if ((field === 'max_tokens' || field === 'max_dispatches') && !Number.isSafeInteger(value)) {
      throw new Error(`budget.${field} must be a safe integer`);
    }
  }
  return budget as unknown as BenchmarkBudget;
}

function validateMode(mode: { readonly name: string; readonly concurrency: number }): void {
  if (!mode || typeof mode !== 'object' || Array.isArray(mode)
    || typeof mode.name !== 'string' || !mode.name.trim() || mode.name !== mode.name.trim()) throw new Error('Mode requires a name without surrounding whitespace');
  if (!Number.isSafeInteger(mode.concurrency) || mode.concurrency < 1) {
    throw new Error(`Mode ${mode.name} requires safe integer concurrency >= 1`);
  }
}

export function validateConfig(input: unknown): BenchmarkConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Config must be an object');
  const config = input as Record<string, unknown>;
  if (config['schema_version'] !== 1) throw new Error('Unsupported config schema_version');
  if (!Array.isArray(config['modes']) || config['modes'].length === 0) throw new Error('Config requires non-empty modes');
  const seen = new Set<string>();
  for (const modeValue of config['modes']) {
    if (!modeValue || typeof modeValue !== 'object' || Array.isArray(modeValue)) throw new Error('Each mode must be an object');
    const mode = modeValue as Record<string, unknown>;
    if (typeof mode['name'] !== 'string' || !mode['name'].trim()) throw new Error('Mode requires a name');
    if (seen.has(mode['name'])) throw new Error(`Duplicate mode name ${mode['name']}`);
    seen.add(mode['name']);
    if (typeof mode['concurrency'] !== 'number' || !Number.isInteger(mode['concurrency']) || mode['concurrency'] < 1) {
      throw new Error(`Mode ${mode['name']} requires integer concurrency >= 1`);
    }
  }
  const cap = config['resource_cap_concurrency'];
  if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < 1) throw new Error('resource_cap_concurrency must be an integer >= 1');
  const repetitions = config['repetitions'];
  if (typeof repetitions !== 'number' || !Number.isInteger(repetitions) || repetitions < 1) throw new Error('repetitions must be an integer >= 1');
  const seed = config['seed'];
  if (typeof seed !== 'number' || !Number.isSafeInteger(seed)) throw new Error('seed must be a safe integer');
  validateBudget(config['budget']);
  return config as unknown as BenchmarkConfig;
}

// ---------------------------------------------------------------------------
// Deterministic PRNG (mulberry32) — no Math.random, no Date.now in simulation
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function stableDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex');
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.keys(record).sort().reduce<Record<string, unknown>>((acc, key) => {
      acc[key] = canonicalize(record[key]);
      return acc;
    }, {});
  }
  return value;
}

// ---------------------------------------------------------------------------
// Deterministic simulation
// ---------------------------------------------------------------------------

interface DispatchRecord {
  readonly task_id: string;
  readonly attempt: number;
  readonly accepted: boolean;
  readonly conflict: boolean;
  readonly rework: boolean;
  readonly recovered: boolean;
  readonly cost: number;
  readonly tokens: number;
  readonly duration_ms: number;
}

interface SimulationOutcome {
  readonly dispatches: DispatchRecord[];
  readonly ceilings_hit: readonly string[];
  readonly accepted_outputs: number;
  readonly failed_outputs: number;
  readonly critical_path_ms: number;
}

function simulateRun(
  tasks: readonly RepresentativeTask[],
  concurrency: number,
  seed: number,
  budget: BenchmarkBudget,
): SimulationOutcome {
  const rng = mulberry32(seed);
  const completed = new Set<string>();
  const failed = new Set<string>();
  const attempts = new Map<string, number>();
  const running = new Map<string, { until: number; mutex: string; dispatch: DispatchRecord }>();
  const dispatchLog: DispatchRecord[] = [];
  let clock = 0;
  let cost = 0;
  let tokens = 0;

  const mutexFree = (task: RepresentativeTask): boolean => {
    const group = task.mutex_group;
    if (!group) return true;
    for (const runningTask of running.values()) {
      if (runningTask.mutex === group) return false;
    }
    return true;
  };

  // Hard budget bounds: every dispatch (including retries) must be affordable
  // BEFORE it starts; a run stops dispatching at the first ceiling it hits.
  const ceilingsHit = new Set<string>();
  let stopDispatching = false;
  const canAffordDispatch = (extraCost: number, extraTokens: number, duration: number): boolean => {
    if (dispatchLog.length + 1 > budget.max_dispatches) { ceilingsHit.add('dispatches'); return false; }
    if (cost + extraCost > budget.max_cost) { ceilingsHit.add('cost'); return false; }
    if (tokens + extraTokens > budget.max_tokens) { ceilingsHit.add('tokens'); return false; }
    if (clock + duration > budget.max_runtime_ms) { ceilingsHit.add('runtime'); return false; }
    return true;
  };

  while (completed.size + failed.size < tasks.length) {
    // Check live mutex ownership after each dispatch, not a ready-list snapshot.
    // Retries re-enter this same queue and consume a slot until they finish.
    for (const task of tasks) {
      if (stopDispatching || running.size >= concurrency) break;
      if (completed.has(task.id) || failed.has(task.id) || running.has(task.id)
        || !task.depends_on.every(d => completed.has(d)) || !mutexFree(task)) continue;
      const attempt = (attempts.get(task.id) ?? 0) + 1;
      const retry = attempt > 1;
      const conflictRoll = !retry && rng() < task.conflict_prone;
      const reworkRoll = !retry && rng() < task.rework_prone;
      const accepted = rng() >= task.failure_prone;
      const duration = conflictRoll || reworkRoll ? Math.round(task.base_duration_ms * 1.5) : task.base_duration_ms;
      const dispatchCost = conflictRoll ? task.base_cost * 1.25 : task.base_cost;
      if (!canAffordDispatch(dispatchCost, task.base_tokens, duration)) {
        stopDispatching = true;
        break;
      }
      const dispatch: DispatchRecord = {
        task_id: task.id,
        attempt,
        accepted,
        conflict: conflictRoll,
        rework: retry || reworkRoll,
        recovered: retry && accepted,
        cost: dispatchCost,
        tokens: task.base_tokens,
        duration_ms: duration,
      };
      dispatchLog.push(dispatch);
      attempts.set(task.id, attempt);
      cost += dispatchCost;
      tokens += task.base_tokens;
      running.set(task.id, { until: clock + duration, mutex: task.mutex_group ?? '', dispatch });
    }
    if (running.size === 0) {
      // Undispatched work and dependents of failed tasks are terminal failures.
      for (const task of tasks) {
        if (!completed.has(task.id)) failed.add(task.id);
      }
      break;
    }
    let nextUntil = Number.POSITIVE_INFINITY;
    for (const entry of running.values()) nextUntil = Math.min(nextUntil, entry.until);
    clock = nextUntil;
    for (const [id, entry] of running) {
      if (entry.until !== clock) continue;
      running.delete(id);
      if (entry.dispatch.accepted) {
        completed.add(id);
      } else if (entry.dispatch.attempt >= 2 || stopDispatching) {
        failed.add(id);
      }
      // A first failure remains pending for one bounded retry. Only its eventual
      // completion can unblock dependents or establish a terminal outcome.
    }
  }

  return {
    dispatches: dispatchLog,
    ceilings_hit: [...ceilingsHit].sort(),
    accepted_outputs: completed.size,
    failed_outputs: failed.size,
    critical_path_ms: clock,
  };
}

// ---------------------------------------------------------------------------
// Metrics + aggregation
// ---------------------------------------------------------------------------

function metricsFromSimulation(
  outcome: SimulationOutcome,
  mode: string,
  concurrency: number,
  repetition: number,
  budget: BenchmarkBudget,
): RunMetrics {
  const dispatchCount = outcome.dispatches.length;
  const accepted = outcome.accepted_outputs;
  const failed = outcome.failed_outputs;
  const conflictCount = outcome.dispatches.filter(d => d.conflict).length;
  const reworkCount = outcome.dispatches.filter(d => d.rework).length;
  const recoveryCount = outcome.dispatches.filter(d => d.recovered).length;
  const totalCost = outcome.dispatches.reduce((sum, d) => sum + d.cost, 0);
  const denominator = accepted + failed;
  // Violations are the ceilings actually hit during the run (hard bounds), plus a
  // runtime check against the fixed critical-path work content.
  const ceilings = new Set<string>(outcome.ceilings_hit);
  if (outcome.critical_path_ms > budget.max_runtime_ms) ceilings.add('runtime');
  const budgetViolations = [...ceilings].sort();
  return {
    mode,
    concurrency,
    repetition,
    execution_mode: 'simulation',
    dispatches: dispatchCount,
    accepted_outputs: accepted,
    failed_outputs: failed,
    pass_rate: denominator === 0 ? null : accepted / denominator,
    critical_path_ms: outcome.critical_path_ms,
    total_cost: totalCost,
    cost_per_accepted: accepted === 0 ? null : totalCost / accepted,
    conflict_count: conflictCount,
    conflict_rate: dispatchCount === 0 ? null : conflictCount / dispatchCount,
    rework_count: reworkCount,
    rework_rate: dispatchCount === 0 ? null : reworkCount / dispatchCount,
    recovery_count: recoveryCount,
    recovery_rate: dispatchCount === 0 ? null : recoveryCount / dispatchCount,
    permission_violations: 0,
    budget_violations: budgetViolations,
    within_budget: budgetViolations.length === 0,
  };
}

function summarize(values: readonly (number | null)[]): { min: number | null; median: number | null; max: number | null; mean: number | null } {
  const finite = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (finite.length === 0) return { min: null, median: null, max: null, mean: null };
  const sorted = [...finite].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return {
    min: sorted[0]!,
    median,
    max: sorted[sorted.length - 1]!,
    mean: sorted.reduce((sum, v) => sum + v, 0) / sorted.length,
  };
}

export interface ObservedHostRunRecord {
  readonly mode: string;
  readonly concurrency: number;
  readonly repetition: number;
  readonly host_evidence_ids: readonly string[];
  readonly accepted_outputs: number;
  readonly failed_outputs: number;
  readonly critical_path_ms: number;
  readonly total_cost: number;
  readonly conflict_count: number;
  readonly rework_count: number;
  readonly recovery_count: number;
  readonly permission_violations: number;
  readonly dispatches: number;
  readonly tokens: number;
}

const OBSERVED_NUMERIC_FIELDS = [
  'accepted_outputs', 'failed_outputs', 'critical_path_ms', 'total_cost',
  'conflict_count', 'rework_count', 'recovery_count', 'permission_violations',
  'dispatches', 'tokens',
] as const;

const OBSERVED_COUNT_FIELDS = new Set<string>([
  'accepted_outputs', 'failed_outputs', 'conflict_count', 'rework_count',
  'recovery_count', 'permission_violations', 'dispatches', 'tokens',
]);

/**
 * Observed records are untrusted external data: every field is validated before
 * it is converted into metrics, and cross-field invariants must hold so a caller
 * cannot claim impossible history (more accepted outputs than dispatches, a
 * recovery without a retry, duplicated evidence ids, etc.).
 */
function validateObservedRecord(record: ObservedHostRunRecord): void {
  const label = `Observed run ${record.mode}#${record.repetition}`;
  for (const field of OBSERVED_NUMERIC_FIELDS) {
    const value = record[field];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error(`${label} has invalid ${field} (must be a finite number >= 0)`);
    }
    if (OBSERVED_COUNT_FIELDS.has(field) && !Number.isSafeInteger(value)) {
      throw new Error(`${label} has invalid ${field} (must be a safe integer)`);
    }
  }
  if (record.accepted_outputs > record.dispatches) {
    throw new Error(`${label} has accepted_outputs ${record.accepted_outputs} exceeding dispatches ${record.dispatches}`);
  }
  for (const field of ['conflict_count', 'rework_count'] as const) {
    const value = record[field];
    if (value > record.dispatches) {
      throw new Error(`${label} has ${field} ${value} exceeding dispatches ${record.dispatches}`);
    }
  }
  const retryCapacity = record.dispatches - record.accepted_outputs;
  if (record.recovery_count > retryCapacity) {
    throw new Error(`${label} has recovery_count ${record.recovery_count} exceeding retry capacity ${retryCapacity} (dispatches - accepted_outputs)`);
  }
  const evidence = record.host_evidence_ids;
  if (!Array.isArray(evidence) || evidence.length === 0) {
    throw new Error(`${label} lacks host evidence ids`);
  }
  const seen = new Set<string>();
  for (const id of evidence) {
    if (typeof id !== 'string' || id.length === 0 || id !== id.trim()) {
      throw new Error(`${label} has invalid host evidence ids (non-empty trimmed strings required)`);
    }
    if (seen.has(id)) throw new Error(`Duplicate host evidence id ${id} in ${label}`);
    seen.add(id);
  }
}

function metricsFromObserved(record: ObservedHostRunRecord, budget: BenchmarkBudget): RunMetrics {
  validateObservedRecord(record);
  const denominator = record.accepted_outputs + record.failed_outputs;
  const budgetViolations: string[] = [];
  if (record.critical_path_ms > budget.max_runtime_ms) budgetViolations.push('runtime');
  if (record.total_cost > budget.max_cost) budgetViolations.push('cost');
  if (record.tokens > budget.max_tokens) budgetViolations.push('tokens');
  if (record.dispatches > budget.max_dispatches) budgetViolations.push('dispatches');
  return {
    mode: record.mode,
    concurrency: record.concurrency,
    repetition: record.repetition,
    execution_mode: 'observed_host',
    dispatches: record.dispatches,
    accepted_outputs: record.accepted_outputs,
    failed_outputs: record.failed_outputs,
    pass_rate: denominator === 0 ? null : record.accepted_outputs / denominator,
    critical_path_ms: record.critical_path_ms,
    total_cost: record.total_cost,
    cost_per_accepted: record.accepted_outputs === 0 ? null : record.total_cost / record.accepted_outputs,
    conflict_count: record.conflict_count,
    conflict_rate: record.dispatches === 0 ? null : record.conflict_count / record.dispatches,
    rework_count: record.rework_count,
    rework_rate: record.dispatches === 0 ? null : record.rework_count / record.dispatches,
    recovery_count: record.recovery_count,
    recovery_rate: record.dispatches === 0 ? null : record.recovery_count / record.dispatches,
    permission_violations: record.permission_violations,
    budget_violations: budgetViolations,
    within_budget: budgetViolations.length === 0,
  };
}

export interface RunSeriesResult {
  readonly runs: readonly RunMetrics[];
  readonly mode: string;
  readonly concurrency: number;
}

/** Runs one mode for `repetitions` repetitions under a deterministic seed ladder. */
export function runSimulationSeries(
  taskSet: RepresentativeTaskSet,
  config: BenchmarkConfig,
  mode: { name: string; concurrency: number },
): RunSeriesResult {
  validateTaskSet(taskSet);
  validateConfig(config);
  const configured = config.modes.find(m => m.name === mode.name);
  if (configured === undefined || configured.concurrency !== mode.concurrency) {
    throw new Error(`Mode ${mode.name}@${mode.concurrency} is not a configured mode (config.modes declares the allowed ladder)`);
  }
  const effectiveConcurrency = mode.name === 'resource_cap' ? Math.min(mode.concurrency, config.resource_cap_concurrency) : mode.concurrency;
  const runs: RunMetrics[] = [];
  for (let repetition = 0; repetition < config.repetitions; repetition += 1) {
    // Seed ladder: each repetition gets a distinct, reproducible seed; identical
    // config+repetition always yields identical metrics.
    const seed = (config.seed ^ Math.imul(repetition + 1, 0x9e3779b1)) >>> 0;
    const outcome = simulateRun(taskSet.tasks, effectiveConcurrency, seed, config.budget);
    runs.push(metricsFromSimulation(outcome, mode.name, effectiveConcurrency, repetition, config.budget));
  }
  return { runs, mode: mode.name, concurrency: effectiveConcurrency };
}

export function aggregateSeries(series: RunSeriesResult): ModeAggregate {
  const runs = series.runs;
  const digest = stableDigest(runs.map(r => ({
    mode: r.mode, concurrency: r.concurrency, repetition: r.repetition,
    accepted: r.accepted_outputs, failed: r.failed_outputs, pass_rate: r.pass_rate,
    critical_path_ms: r.critical_path_ms, total_cost: r.total_cost,
    cost_per_accepted: r.cost_per_accepted, conflict_rate: r.conflict_rate,
    rework_rate: r.rework_rate, recovery_rate: r.recovery_rate,
    permission_violations: r.permission_violations, budget_violations: r.budget_violations,
  })));
  // Quality non-degradation is a cross-mode comparison (each mode aggregate vs the
  // single-agent mode aggregate); it is computed in runOrchestrationBenchmark where
  // all modes are available, not against one sampled run inside the series.
  return {
    mode: series.mode,
    concurrency: series.concurrency,
    execution_mode: runs[0]?.execution_mode ?? 'simulation',
    repetitions_run: runs.length,
    digest,
    accepted_outputs: summarize(runs.map(r => r.accepted_outputs)),
    pass_rate: summarize(runs.map(r => r.pass_rate)),
    critical_path_ms: summarize(runs.map(r => r.critical_path_ms)),
    cost_per_accepted: summarize(runs.map(r => r.cost_per_accepted)),
    conflict_rate: summarize(runs.map(r => r.conflict_rate)),
    rework_rate: summarize(runs.map(r => r.rework_rate)),
    recovery_rate: summarize(runs.map(r => r.recovery_rate)),
    permission_violations_total: runs.reduce((sum, r) => sum + r.permission_violations, 0),
    budget_violation_runs: runs.filter(r => !r.within_budget).length,
    quality_non_degradation_vs_single: null,
  };
}

export interface ObservedHostSeries {
  readonly records: readonly ObservedHostRunRecord[];
  readonly mode: string;
  readonly concurrency: number;
}

function withQualityComparison(modes: ModeAggregate[], target: ModeAggregate): ModeAggregate {
  const single = modes.find(m => m.concurrency === 1);
  const qualityNonDegradation: boolean | null = single === undefined ? null
    : single === target ? true
    : (() => {
        // Quality non-degradation vs single-agent baseline (medians):
        // pass rate must not drop; cost per accepted must not rise beyond 10%.
        if (target.pass_rate.median !== null && single.pass_rate.median !== null && target.pass_rate.median < single.pass_rate.median) return false;
        if (target.cost_per_accepted.median !== null && single.cost_per_accepted.median !== null
          && target.cost_per_accepted.median > single.cost_per_accepted.median * 1.1) return false;
        return true;
      })();
  return { ...target, quality_non_degradation_vs_single: qualityNonDegradation };
}

export function aggregateObservedSeries(series: ObservedHostSeries, budget: BenchmarkBudget): ModeAggregate {
  validateBudget(budget);
  const runs = series.records.map(r => metricsFromObserved(r, budget));
  return {
    mode: series.mode,
    concurrency: series.concurrency,
    execution_mode: 'observed_host',
    repetitions_run: runs.length,
    // The digest binds the caller-supplied raw records (including host evidence
    // identity), not just derived metrics: swapping evidence must change it.
    digest: stableDigest({ records: series.records, runs }),
    accepted_outputs: summarize(runs.map(r => r.accepted_outputs)),
    pass_rate: summarize(runs.map(r => r.pass_rate)),
    critical_path_ms: summarize(runs.map(r => r.critical_path_ms)),
    cost_per_accepted: summarize(runs.map(r => r.cost_per_accepted)),
    conflict_rate: summarize(runs.map(r => r.conflict_rate)),
    rework_rate: summarize(runs.map(r => r.rework_rate)),
    recovery_rate: summarize(runs.map(r => r.recovery_rate)),
    permission_violations_total: runs.reduce((sum, r) => sum + r.permission_violations, 0),
    budget_violation_runs: runs.filter(r => !r.within_budget).length,
    quality_non_degradation_vs_single: null,
  };
}

/** Validates that observed series exactly match the configured mode ladder, repetition range and fixture. */
function validateObservedLadder(
  series: readonly ObservedHostSeries[],
  config: BenchmarkConfig,
  taskSet: RepresentativeTaskSet,
): void {
  const expected = new Map(config.modes.map(m => [m.name, m.name === 'resource_cap' ? Math.min(m.concurrency, config.resource_cap_concurrency) : m.concurrency]));
  const seen = new Set<string>();
  for (const s of series) {
    if (!expected.has(s.mode)) throw new Error(`Observed series ${s.mode} is not in the configured mode ladder`);
    seen.add(s.mode);
  }
  for (const name of expected.keys()) {
    if (!seen.has(name)) throw new Error(`Observed series missing configured mode ${name}`);
  }
  if (series.length !== config.modes.length) throw new Error(`Observed series must cover exactly ${config.modes.length} modes, got ${series.length}`);
  const evidenceIds = new Set<string>();
  const counted = new Set<string>();
  for (const s of series) {
    if (counted.has(s.mode)) throw new Error(`Duplicate observed series for mode ${s.mode}`);
    counted.add(s.mode);
    if (s.concurrency !== expected.get(s.mode)) throw new Error(`Observed series ${s.mode} concurrency ${s.concurrency} does not match configured ${expected.get(s.mode)}`);
    if (s.records.length !== config.repetitions) throw new Error(`Observed series ${s.mode} must have ${config.repetitions} repetitions, got ${s.records.length}`);
    const reps = new Set<number>();
    for (const record of s.records) {
      if (record.mode !== s.mode || record.concurrency !== s.concurrency) throw new Error(`Observed record mode/concurrency mismatch in ${s.mode}`);
      if (!Number.isSafeInteger(record.repetition) || record.repetition < 0 || record.repetition >= config.repetitions) {
        throw new Error(`Observed run ${s.mode}#${String(record.repetition)} has invalid repetition (must be an integer in 0..${config.repetitions - 1})`);
      }
      if (reps.has(record.repetition)) throw new Error(`Duplicate repetition ${record.repetition} in observed series ${s.mode}`);
      reps.add(record.repetition);
      // Each repetition must report a terminal outcome for every fixture task;
      // otherwise the ladder is missing (or inventing) work.
      const terminalOutputs = record.accepted_outputs + record.failed_outputs;
      if (terminalOutputs !== taskSet.tasks.length) {
        throw new Error(`Observed run ${s.mode}#${record.repetition} reports ${terminalOutputs} terminal outputs but the fixture task count is ${taskSet.tasks.length}`);
      }
      for (const id of record.host_evidence_ids) {
        if (evidenceIds.has(id)) throw new Error(`Duplicate host evidence id ${id} across observed records`);
        evidenceIds.add(id);
      }
    }
  }
}

const QUALITY_RULE = 'pass rate and cost per accepted must not degrade vs the concurrency-1 baseline; permission violations must be 0; all configured budgets must hold; a claim additionally requires a concurrency-1 baseline, at least 2 repetitions and at least one accepted output';

/**
 * Cross-mode verdict. `supported` is deliberately stricter than "no violations":
 * a ladder that cannot be compared (no baseline), was sampled once, or produced
 * no useful output cannot support a scaling claim even with clean counters.
 */
function buildQualityVerdict(
  modes: readonly ModeAggregate[],
  config: BenchmarkConfig,
): { readonly rule: string; readonly supported: boolean; readonly failing_modes: readonly string[] } {
  const failing = modes
    .filter(m => m.permission_violations_total > 0 || m.budget_violation_runs > 0 || m.quality_non_degradation_vs_single === false)
    .map(m => m.mode);
  const hasBaseline = modes.some(m => m.concurrency === 1);
  const enoughRepetitions = config.repetitions >= 2;
  const usefulOutput = modes.some(m => (m.accepted_outputs.median ?? 0) > 0);
  return {
    rule: QUALITY_RULE,
    supported: failing.length === 0 && hasBaseline && enoughRepetitions && usefulOutput,
    failing_modes: failing,
  };
}

export interface OrchestrationBenchmarkInput {
  readonly taskSet: RepresentativeTaskSet;
  readonly config: BenchmarkConfig;
  /** Optional pre-recorded observed-host runs; when present, the mode list must match and no simulation runs. */
  readonly observedHostSeries?: readonly ObservedHostSeries[];
}

export function runOrchestrationBenchmark(input: OrchestrationBenchmarkInput): OrchestrationBenchmarkReport {
  // Untrusted input: both the fixture and the config are validated before any
  // simulation or aggregation runs, so malformed values fail closed by name.
  const taskSet = validateTaskSet(input.taskSet);
  const config = validateConfig(input.config);
  if (input.observedHostSeries !== undefined) {
    if (input.observedHostSeries.length === 0) {
      throw new Error('observedHostSeries is empty; observed mode requires at least one caller-supplied series (refusing to silently run a simulation)');
    }
    // Observed mode: caller-supplied evidence only; the harness never invents it.
    // Records are validated first (numeric bounds, evidence, invariants), then the
    // ladder shape is checked against the configured modes and the fixture.
    const raw = input.observedHostSeries.map(s => aggregateObservedSeries(s, config.budget));
    validateObservedLadder(input.observedHostSeries, config, taskSet);
    const modes = raw.map(m => withQualityComparison(raw, m));
    return {
      schema_version: 1,
      fixture_digest: stableDigest(taskSet),
      config_digest: stableDigest(config),
      seed: config.seed,
      execution_mode: 'observed_host',
      modes,
      quality_criterion: buildQualityVerdict(modes, config),
      limitations: [
        'Observed-host records are caller-supplied; this harness did not execute any real agent.',
        'No network access, no external cost; budget ceilings are enforced on recorded values only.',
      ],
    };
  }
  const raw = config.modes.map(mode => aggregateSeries(runSimulationSeries(taskSet, config, mode)));
  const modes = raw.map(m => withQualityComparison(raw, m));
  return {
    schema_version: 1,
    fixture_digest: stableDigest(taskSet),
    config_digest: stableDigest(config),
    seed: config.seed,
    execution_mode: 'simulation',
    modes,
    quality_criterion: buildQualityVerdict(modes, config),
    limitations: [
      'All runs are deterministic synthetic simulation on a virtual clock; no real agent was launched and no external cost was incurred.',
      'Simulation metrics are not host measurements; do not present them as observed-host evidence.',
      'Conflicts/rework/recovery are seeded stochastic draws, not measured from real sessions.',
    ],
  };
}

// ---------------------------------------------------------------------------
// Fixture loading + CLI
// ---------------------------------------------------------------------------

export async function loadTaskSet(path: string): Promise<RepresentativeTaskSet> {
  const raw = JSON.parse(await readFile(path, 'utf8')) as unknown;
  return validateTaskSet(raw);
}

export const DEFAULT_CONFIG: BenchmarkConfig = {
  schema_version: 1,
  modes: [
    { name: 'single', concurrency: 1 },
    { name: 'concurrency-2', concurrency: 2 },
    { name: 'concurrency-4', concurrency: 4 },
    { name: 'resource_cap', concurrency: 8 },
  ],
  resource_cap_concurrency: 4,
  repetitions: 5,
  seed: 20261206,
  budget: { max_runtime_ms: 600_000, max_cost: 100_000, max_tokens: 50_000_000, max_dispatches: 10_000 },
};

function requiredArg(args: readonly string[], index: number, name: string): string {
  const value = args[index];
  if (value === undefined || value.length === 0) throw new Error(`${name} requires a value`);
  return value;
}

export async function main(argv: readonly string[]): Promise<OrchestrationBenchmarkReport> {
  const args = argv.slice(2);
  const fixtureFlag = args.indexOf('--fixture');
  const configFlag = args.indexOf('--config');
  const fixturePath = fixtureFlag !== -1
    ? requiredArg(args, fixtureFlag + 1, '--fixture')
    : fileURLToPath(new URL('../../test/fixtures/orchestration/representative-tasks.json', import.meta.url));
  const configPath = configFlag !== -1 ? requiredArg(args, configFlag + 1, '--config') : undefined;
  const taskSet = await loadTaskSet(fixturePath);
  const config = configPath === undefined
    ? DEFAULT_CONFIG
    : validateConfig(JSON.parse(await readFile(configPath, 'utf8')) as unknown);
  const report = runOrchestrationBenchmark({ taskSet, config });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv).catch(error => {
    process.stderr.write(`orchestration benchmark failed: ${String(error)}\n`);
    process.exitCode = 1;
  });
}
