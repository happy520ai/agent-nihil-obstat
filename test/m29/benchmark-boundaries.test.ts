import assert from 'node:assert/strict';
import test from 'node:test';

import {
  aggregateObservedSeries,
  runOrchestrationBenchmark,
  runSimulationSeries,
  validateConfig,
  validateTaskSet,
  type BenchmarkConfig,
  type ObservedHostRunRecord,
  type ObservedHostSeries,
  type RepresentativeTask,
  type RepresentativeTaskSet,
} from '../../scripts/orchestration/benchmark.ts';

const CONFIG: BenchmarkConfig = {
  schema_version: 1,
  modes: [{ name: 'single', concurrency: 1 }, { name: 'parallel', concurrency: 2 }],
  resource_cap_concurrency: 2,
  repetitions: 3,
  seed: 42,
  budget: { max_runtime_ms: 10_000, max_cost: 100, max_tokens: 10_000, max_dispatches: 100 },
};

function task(id: string, overrides: Partial<RepresentativeTask> = {}): RepresentativeTask {
  return {
    id, title: id, base_duration_ms: 1_000, base_cost: 10, base_tokens: 100,
    depends_on: [], acceptance_criteria: ['synthetic acceptance only'],
    conflict_prone: 0, rework_prone: 0, failure_prone: 0, ...overrides,
  };
}

function taskSet(tasks: readonly RepresentativeTask[]): RepresentativeTaskSet {
  return { schema_version: 1, description: 'boundary regression', tasks };
}

function observed(mode: string, concurrency: number, repetition: number): ObservedHostRunRecord {
  return {
    mode, concurrency, repetition, host_evidence_ids: [`ev-${mode}-${repetition}`],
    accepted_outputs: 2, failed_outputs: 0, critical_path_ms: 2_000, total_cost: 20,
    conflict_count: 0, rework_count: 0, recovery_count: 0, permission_violations: 0,
    dispatches: 2, tokens: 200,
  };
}

function ladder(config = CONFIG): ObservedHostSeries[] {
  return config.modes.map(mode => ({
    mode: mode.name, concurrency: mode.concurrency,
    records: Array.from({ length: config.repetitions }, (_, i) => observed(mode.name, mode.concurrency, i)),
  }));
}

test('runtime includes serial queueing, mutex waits and seeded rework', () => {
  const independent = taskSet([task('a'), task('b')]);
  const serial = runSimulationSeries(independent, CONFIG, CONFIG.modes[0]!);
  const parallel = runSimulationSeries(independent, CONFIG, CONFIG.modes[1]!);
  assert.equal(serial.runs[0]!.critical_path_ms, 2_000);
  assert.equal(parallel.runs[0]!.critical_path_ms, 1_000);

  const locked = taskSet([task('a', { mutex_group: 'shared' }), task('b', { mutex_group: 'shared' })]);
  const mutexRun = runSimulationSeries(locked, CONFIG, CONFIG.modes[1]!).runs[0]!;
  assert.equal(mutexRun.critical_path_ms, 2_000, 'ready-list snapshots must not bypass a live mutex');

  const reworkRun = runSimulationSeries(taskSet([task('a', { rework_prone: 1 })]), CONFIG, CONFIG.modes[0]!).runs[0]!;
  assert.equal(reworkRun.critical_path_ms, 1_500);
});

test('retry success is seeded, timed and counted in exactly one terminal outcome', () => {
  const fixture = taskSet([task('a', { failure_prone: 0.5 }), task('b', { depends_on: ['a'] })]);
  let recovered = false;
  for (let seed = 0; seed < 128; seed += 1) {
    const run = runSimulationSeries(fixture, { ...CONFIG, seed }, CONFIG.modes[0]!).runs[0]!;
    assert.equal(run.accepted_outputs + run.failed_outputs, 2);
    if (run.recovery_count === 0) continue;
    recovered = true;
    assert.equal(run.accepted_outputs, 2);
    assert.equal(run.failed_outputs, 0);
    assert.equal(run.dispatches, 3);
    assert.equal(run.total_cost, 30);
    assert.equal(run.critical_path_ms, 3_000, 'dependents must wait for the retry to finish');
    break;
  }
  assert.ok(recovered, 'nonzero recovery probability must yield a reproducible successful retry');

  const failed = runSimulationSeries(taskSet([task('a', { failure_prone: 1 }), task('b', { depends_on: ['a'] })]), CONFIG, CONFIG.modes[0]!).runs[0]!;
  assert.equal(failed.dispatches, 2, 'one bounded retry');
  assert.equal(failed.accepted_outputs, 0);
  assert.equal(failed.failed_outputs, 2, 'blocked dependent remains failed');
  assert.equal(failed.critical_path_ms, 2_000, 'failed retries still consume runtime');
});

test('a stopped dispatch budget cannot be bypassed by the retry path', () => {
  const fixture = taskSet([task('a', { failure_prone: 1 }), task('b', { base_cost: 30 })]);
  const config = { ...CONFIG, budget: { ...CONFIG.budget, max_cost: 20 } };
  const run = runSimulationSeries(fixture, config, CONFIG.modes[1]!).runs[0]!;
  assert.equal(run.dispatches, 1);
  assert.equal(run.total_cost, 10);
  assert.equal(run.failed_outputs, 2);
  assert.deepEqual(run.budget_violations, ['cost']);
});

test('public simulation and report entry points validate untrusted fixture and config values', () => {
  const fixture = taskSet([task('a')]);
  const malformed = { ...fixture, tasks: [{ ...fixture.tasks[0]!, depends_on: undefined }] };
  assert.throws(() => validateTaskSet(malformed), /depends_on/);
  assert.throws(() => runOrchestrationBenchmark({ taskSet: malformed as unknown as RepresentativeTaskSet, config: CONFIG }), /depends_on/);
  for (const repetitions of [NaN, Infinity, -1, 0, 1.5]) {
    const config = { ...CONFIG, repetitions };
    assert.throws(() => runOrchestrationBenchmark({ taskSet: fixture, config }), /repetitions/);
    assert.throws(() => runSimulationSeries(fixture, config, CONFIG.modes[0]!), /repetitions/);
  }
  assert.throws(() => runSimulationSeries(fixture, CONFIG, { name: 'parallel', concurrency: 10 }), /configured mode/);
  assert.throws(() => validateConfig({ ...CONFIG, seed: 0.5 }), /seed/);
  assert.throws(() => validateConfig({ ...CONFIG, budget: { ...CONFIG.budget, max_dispatches: 0.5 } }), /max_dispatches/);
  assert.throws(() => validateTaskSet(taskSet([task('a', { base_tokens: 0.5 })])), /base_tokens/);
});

test('missing baseline, zero useful output or one repetition cannot support scaling', () => {
  const fixture = taskSet([task('a'), task('b')]);
  const noBaseline = runOrchestrationBenchmark({ taskSet: fixture, config: { ...CONFIG, modes: [CONFIG.modes[1]!] } });
  assert.equal(noBaseline.quality_criterion.supported, false);
  assert.equal(noBaseline.modes[0]!.quality_non_degradation_vs_single, null);

  const empty = runOrchestrationBenchmark({ taskSet: taskSet([]), config: CONFIG });
  assert.equal(empty.quality_criterion.supported, false);
  const noneAccepted = runOrchestrationBenchmark({ taskSet: taskSet([task('a', { failure_prone: 1 })]), config: CONFIG });
  assert.equal(noneAccepted.quality_criterion.supported, false);
  const singleRepetition = runOrchestrationBenchmark({ taskSet: fixture, config: { ...CONFIG, repetitions: 1 } });
  assert.equal(singleRepetition.quality_criterion.supported, false);
});

test('explicit empty observed input is rejected instead of silently running a simulation', () => {
  assert.throws(() => runOrchestrationBenchmark({ taskSet: taskSet([task('a'), task('b')]), config: CONFIG, observedHostSeries: [] }), /observed|Observed/);
});

test('observed numeric fields are finite, nonnegative and count fields are integers', () => {
  const good = observed('single', 1, 0);
  const aggregate = (record: ObservedHostRunRecord) => aggregateObservedSeries({ mode: 'single', concurrency: 1, records: [record] }, CONFIG.budget);
  for (const field of ['accepted_outputs', 'failed_outputs', 'critical_path_ms', 'total_cost', 'conflict_count', 'rework_count', 'recovery_count', 'permission_violations', 'dispatches', 'tokens'] as const) {
    for (const value of [NaN, Infinity, -1, undefined, '0']) {
      assert.throws(() => aggregate({ ...good, [field]: value } as unknown as ObservedHostRunRecord), new RegExp(field), `${field}=${String(value)} rejected`);
    }
  }
  for (const field of ['accepted_outputs', 'failed_outputs', 'conflict_count', 'rework_count', 'recovery_count', 'permission_violations', 'dispatches', 'tokens'] as const) {
    assert.throws(() => aggregate({ ...good, [field]: 0.5 }), new RegExp(field));
  }
  assert.throws(() => aggregate({ ...good, accepted_outputs: 3 }), /dispatch|accepted/);
  assert.throws(() => aggregate({ ...good, conflict_count: 3 }), /conflict_count/);
  assert.throws(() => aggregate({ ...good, rework_count: 3 }), /rework_count/);
  assert.throws(() => aggregate({ ...good, recovery_count: 1 }), /recovery_count/);
  assert.throws(() => aggregate({ ...good, host_evidence_ids: ['ev', 'ev'] }), /Duplicate host evidence/);
  assert.throws(() => aggregate({ ...good, host_evidence_ids: [' ev'] }), /host evidence/);
  assert.throws(() => aggregateObservedSeries({ mode: 'single', concurrency: 1, records: [good] }, { ...CONFIG.budget, max_cost: NaN }), /max_cost/);
});

test('observed repetitions must cover the configured range and outputs must match the fixed fixture', () => {
  const fixture = taskSet([task('a'), task('b')]);
  for (const repetition of [-1, 3, NaN, 0.5]) {
    const series = ladder();
    series[0] = { ...series[0]!, records: series[0]!.records.map((r, i) => i === 0 ? { ...r, repetition } : r) };
    assert.throws(() => runOrchestrationBenchmark({ taskSet: fixture, config: CONFIG, observedHostSeries: series }), /repetition/);
  }
  const series = ladder();
  series[1] = { ...series[1]!, records: series[1]!.records.map(r => ({ ...r, accepted_outputs: 1 })) };
  assert.throws(() => runOrchestrationBenchmark({ taskSet: fixture, config: CONFIG, observedHostSeries: series }), /output|task count/);
});

test('host evidence identity contributes to the aggregate digest', () => {
  const first = observed('single', 1, 0);
  const aggregate = (record: ObservedHostRunRecord) => aggregateObservedSeries({ mode: 'single', concurrency: 1, records: [record] }, CONFIG.budget);
  assert.notEqual(aggregate(first).digest, aggregate({ ...first, host_evidence_ids: ['different-evidence'] }).digest);
});
