import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  aggregateObservedSeries,
  aggregateSeries,
  loadTaskSet,
  runOrchestrationBenchmark,
  runSimulationSeries,
  validateConfig,
  validateTaskSet,
  type BenchmarkConfig,
  type ObservedHostRunRecord,
  type RepresentativeTask,
  type RepresentativeTaskSet,
} from '../../scripts/orchestration/benchmark.ts';

const FIXTURE_PATH = fileURLToPath(new URL('../fixtures/orchestration/representative-tasks.json', import.meta.url));

const BASE_CONFIG: BenchmarkConfig = {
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

function miniTaskSet(): RepresentativeTaskSet {
  const base: RepresentativeTask[] = [
    { id: 'a', title: 'A', base_duration_ms: 1000, base_cost: 10, base_tokens: 100, depends_on: [], acceptance_criteria: ['ok'], conflict_prone: 0, rework_prone: 0, failure_prone: 0 },
    { id: 'b', title: 'B', base_duration_ms: 1000, base_cost: 10, base_tokens: 100, depends_on: ['a'], acceptance_criteria: ['ok'], conflict_prone: 0, rework_prone: 0, failure_prone: 0 },
  ];
  return { schema_version: 1, description: 'mini', tasks: base };
}

test('the representative fixture file loads and validates', async () => {
  const set = await loadTaskSet(FIXTURE_PATH);
  assert.equal(set.schema_version, 1);
  assert.ok(set.tasks.length >= 8, 'fixture must be representative, not a toy');
  const ids = new Set(set.tasks.map(t => t.id));
  assert.equal(ids.size, set.tasks.length, 'ids unique');
  for (const task of set.tasks) {
    assert.ok(task.acceptance_criteria.length > 0, `${task.id} has acceptance criteria`);
    for (const field of ['conflict_prone', 'rework_prone', 'failure_prone'] as const) {
      assert.ok(task[field] >= 0 && task[field] <= 1, `${task.id}.${field} within 0..1`);
    }
    for (const dep of task.depends_on) assert.ok(ids.has(dep), `${task.id} depends on known task ${dep}`);
  }
  // Re-validation through the exported validator is idempotent.
  assert.deepEqual(validateTaskSet(set), set);
});

test('fixture validation rejects malformed task sets', () => {
  const valid = miniTaskSet();
  assert.throws(() => validateTaskSet({ ...valid, schema_version: 2 }), /schema_version/);
  assert.throws(() => validateTaskSet({ ...valid, tasks: [{ ...valid.tasks[0]!, id: 'a' }, { ...valid.tasks[0]!, id: 'a' }] }), /Duplicate/);
  assert.throws(() => validateTaskSet({ ...valid, tasks: [{ ...valid.tasks[1]!, depends_on: ['missing'] }] }), /unknown/);
  assert.throws(() => validateTaskSet({ ...valid, tasks: [{ ...valid.tasks[0]!, depends_on: ['b'] }, { ...valid.tasks[1]!, depends_on: ['a'] }] }), /cycle|Cycle/);
  assert.throws(() => validateTaskSet({ ...valid, tasks: [{ ...valid.tasks[0]!, failure_prone: 1.5 }] }), /failure_prone/);
  assert.throws(() => validateTaskSet({ ...valid, tasks: [{ ...valid.tasks[0]!, acceptance_criteria: [] }] }), /acceptance_criteria/);
});

test('config validation rejects invalid modes and budgets', () => {
  const valid = structuredClone(BASE_CONFIG);
  assert.throws(() => validateConfig({ ...valid, modes: [] }), /modes/);
  assert.throws(() => validateConfig({ ...valid, modes: [...valid.modes, { name: 'x', concurrency: 1.5 }] }), /concurrency/);
  assert.throws(() => validateConfig({ ...valid, budget: { ...valid.budget, max_cost: 0 } }), /max_cost/);
  assert.throws(() => validateConfig({ ...valid, resource_cap_concurrency: 0 }), /resource_cap/);
  assert.deepEqual(validateConfig(valid), valid);
});

test('simulation is reproducible: same seed/config yields identical report, different seed differs', async () => {
  const fixture = await loadTaskSet(FIXTURE_PATH);
  const left = runOrchestrationBenchmark({ taskSet: fixture, config: BASE_CONFIG });
  const right = runOrchestrationBenchmark({ taskSet: fixture, config: BASE_CONFIG });
  assert.equal(left.seed, right.seed);
  assert.equal(left.fixture_digest, right.fixture_digest);
  assert.deepEqual(left.modes, right.modes, 'mode aggregates byte-identical across runs');
  for (const mode of left.modes) {
    const twin = right.modes.find(m => m.mode === mode.mode)!;
    assert.equal(mode.digest, twin.digest, `${mode.mode} run digest stable`);
    assert.deepEqual(mode.accepted_outputs, twin.accepted_outputs);
    assert.deepEqual(mode.pass_rate, twin.pass_rate);
    assert.deepEqual(mode.critical_path_ms, twin.critical_path_ms);
    assert.deepEqual(mode.cost_per_accepted, twin.cost_per_accepted);
  }
  const other = runOrchestrationBenchmark({ taskSet: fixture, config: { ...BASE_CONFIG, seed: 20261207 } });
  assert.notEqual(other.modes[0]!.digest, left.modes[0]!.digest, 'a different seed must produce a different digest');
});

test('repetition series are distinct yet each repetition is itself reproducible', async () => {
  const fixture = await loadTaskSet(FIXTURE_PATH);
  const series = runSimulationSeries(fixture, BASE_CONFIG, { name: 'single', concurrency: 1 });
  assert.equal(series.runs.length, BASE_CONFIG.repetitions);
  const digests = new Set(series.runs.map(r => r.repetition));
  assert.equal(digests.size, BASE_CONFIG.repetitions);
  const again = runSimulationSeries(fixture, BASE_CONFIG, { name: 'single', concurrency: 1 });
  assert.deepEqual(series.runs, again.runs, 'same config+seed ladder reproduces run-for-run');
  const aggregate = aggregateSeries(series);
  assert.equal(aggregate.repetitions_run, BASE_CONFIG.repetitions);
  // Distribution fields are populated for every metric family.
  for (const field of ['accepted_outputs', 'pass_rate', 'critical_path_ms', 'cost_per_accepted', 'conflict_rate', 'rework_rate', 'recovery_rate'] as const) {
    assert.ok(field in aggregate, `aggregate exposes ${field}`);
  }
});

test('resource cap queues instead of unbounded dispatch', async () => {
  const fixture = await loadTaskSet(FIXTURE_PATH);
  const series = runSimulationSeries(fixture, BASE_CONFIG, { name: 'resource_cap', concurrency: 8 });
  assert.equal(series.concurrency, 4, 'effective concurrency is capped at resource_cap_concurrency');
  const aggregate = aggregateSeries(series);
  assert.ok(aggregate.accepted_outputs.median! >= 1, 'capped mode still completes work');
  assert.ok(aggregate.critical_path_ms.max! <= BASE_CONFIG.budget.max_runtime_ms, 'within runtime budget');
});

test('run metrics cover the required metric families with zero-denominator safety', async () => {
  const fixture = await loadTaskSet(FIXTURE_PATH);
  const report = runOrchestrationBenchmark({ taskSet: fixture, config: BASE_CONFIG });
  assert.equal(report.execution_mode, 'simulation');
  for (const mode of report.modes) {
    assert.equal(mode.execution_mode, 'simulation');
    assert.equal(mode.permission_violations_total, 0, 'simulation never violates permissions');
    assert.equal(mode.budget_violation_runs, 0, 'default fixture stays inside budgets');
  }
  const single = report.modes.find(m => m.mode === 'single')!;
  assert.ok(single.accepted_outputs.median! > 0);
  assert.equal(typeof single.pass_rate.median, 'number');
  assert.ok(single.pass_rate.median! > 0 && single.pass_rate.median! <= 1);
  assert.ok(single.critical_path_ms.median! > 0);
  assert.ok(single.cost_per_accepted.median! > 0);
});

test('zero-denominator runs report null metrics instead of NaN', () => {
  const empty: RepresentativeTaskSet = { schema_version: 1, description: 'empty', tasks: [] };
  const series = runSimulationSeries(empty, BASE_CONFIG, { name: 'single', concurrency: 1 });
  const run = series.runs[0]!;
  assert.equal(run.accepted_outputs, 0);
  assert.equal(run.failed_outputs, 0);
  assert.equal(run.pass_rate, null, '0/0 pass rate is null, not NaN');
  assert.equal(run.cost_per_accepted, null);
  assert.equal(run.conflict_rate, null);
  assert.equal(run.rework_rate, null);
  assert.equal(run.recovery_rate, null);
  const aggregate = aggregateSeries(series);
  assert.equal(aggregate.pass_rate.median, null);
  assert.equal(aggregate.cost_per_accepted.median, null);
  assert.equal(aggregate.conflict_rate.median, null);
  // Observed boundary with zero accepted and zero failed is equally safe.
  const record: ObservedHostRunRecord = {
    mode: 'single', concurrency: 1, repetition: 0, host_evidence_ids: ['ev-1'],
    accepted_outputs: 0, failed_outputs: 0, critical_path_ms: 0, total_cost: 0,
    conflict_count: 0, rework_count: 0, recovery_count: 0, permission_violations: 0,
    dispatches: 0, tokens: 0,
  };
  const observed = aggregateObservedSeries({ records: [record], mode: 'single', concurrency: 1 }, BASE_CONFIG.budget);
  assert.equal(observed.pass_rate.median, null);
  assert.equal(observed.cost_per_accepted.median, null);
});

test('synthetic vs observed boundary: observed data requires host evidence and is never fabricated', async () => {
  const fixture = await loadTaskSet(FIXTURE_PATH);
  const good: ObservedHostRunRecord = {
    mode: 'single', concurrency: 1, repetition: 0, host_evidence_ids: ['host-evidence-001'],
    accepted_outputs: 2, failed_outputs: 0, critical_path_ms: 12_000, total_cost: 300,
    conflict_count: 0, rework_count: 1, recovery_count: 1, permission_violations: 0,
    dispatches: 3, tokens: 45_000,
  };
  // Mode-level assertions go through the aggregator directly; the full-report
  // path requires the complete ladder (covered by the ladder test below).
  const mode = aggregateObservedSeries({ records: [good], mode: 'single', concurrency: 1 }, BASE_CONFIG.budget);
  assert.equal(mode.execution_mode, 'observed_host');
  assert.equal(mode.permission_violations_total, 0);
  assert.equal(mode.accepted_outputs.median, 2);

  // Missing host evidence ids are rejected: no observed claim without evidence.
  const bare: ObservedHostRunRecord = { ...good, host_evidence_ids: [] };
  assert.throws(() => aggregateObservedSeries({ records: [bare], mode: 'single', concurrency: 1 }, BASE_CONFIG.budget), /host evidence/);
  const malformed: ObservedHostRunRecord = { ...good, host_evidence_ids: ['   '] };
  assert.throws(() => aggregateObservedSeries({ records: [malformed], mode: 'single', concurrency: 1 }, BASE_CONFIG.budget), /host evidence/);
});

function observedRun(mode: string, concurrency: number, repetition: number, cost = 1_000, evidencePrefix = 'ev'): ObservedHostRunRecord {
  return {
    mode, concurrency, repetition, host_evidence_ids: [`${evidencePrefix}-${mode}-${repetition}`],
    accepted_outputs: 10, failed_outputs: 0, critical_path_ms: 40_000, total_cost: cost,
    conflict_count: 0, rework_count: 0, recovery_count: 0, permission_violations: 0,
    dispatches: 10, tokens: 100_000,
  };
}

test('observed-host records are charged against configured budgets, not Infinity', async () => {
  const fixture = await loadTaskSet(FIXTURE_PATH);
  const tightBudget = { max_runtime_ms: 600_000, max_cost: 100, max_tokens: 50_000_000, max_dispatches: 10_000 };
  // Over budget: total_cost 200 exceeds max_cost 100 for every repetition.
  const over: ObservedHostRunRecord = observedRun('single', 1, 0, 200);
  const series = { records: [over], mode: 'single', concurrency: 1 };
  const aggregate = aggregateObservedSeries(series, tightBudget);
  assert.equal(aggregate.budget_violation_runs, 1, 'over-budget observed run is flagged');
  assert.equal(aggregate.repetitions_run, 1);
  const report = runOrchestrationBenchmark({
    taskSet: fixture,
    config: { ...BASE_CONFIG, budget: tightBudget },
    observedHostSeries: [
      { records: [observedRun('single', 1, 0, 200), observedRun('single', 1, 1, 200), observedRun('single', 1, 2, 200), observedRun('single', 1, 3, 200), observedRun('single', 1, 4, 200)], mode: 'single', concurrency: 1 },
      { records: [observedRun('concurrency-2', 2, 0, 200), observedRun('concurrency-2', 2, 1, 200), observedRun('concurrency-2', 2, 2, 200), observedRun('concurrency-2', 2, 3, 200), observedRun('concurrency-2', 2, 4, 200)], mode: 'concurrency-2', concurrency: 2 },
      { records: [observedRun('concurrency-4', 4, 0, 200), observedRun('concurrency-4', 4, 1, 200), observedRun('concurrency-4', 4, 2, 200), observedRun('concurrency-4', 4, 3, 200), observedRun('concurrency-4', 4, 4, 200)], mode: 'concurrency-4', concurrency: 4 },
      { records: [observedRun('resource_cap', 4, 0, 200), observedRun('resource_cap', 4, 1, 200), observedRun('resource_cap', 4, 2, 200), observedRun('resource_cap', 4, 3, 200), observedRun('resource_cap', 4, 4, 200)], mode: 'resource_cap', concurrency: 4 },
    ],
  });
  assert.equal(report.execution_mode, 'observed_host');
  assert.equal(report.quality_criterion.supported, false, 'over-budget observed data fails the gate');
  assert.ok(report.quality_criterion.failing_modes.includes('single'));
  for (const mode of report.modes) assert.equal(mode.budget_violation_runs, 5);

  // Under budget: total_cost 100 equals max_cost 100, which is within (<=) the ceiling.
  const under: ObservedHostRunRecord = observedRun('single', 1, 0, 100);
  const underAggregate = aggregateObservedSeries({ records: [under], mode: 'single', concurrency: 1 }, tightBudget);
  assert.equal(underAggregate.budget_violation_runs, 0, 'exactly-at-ceiling observed run is within budget');
});

test('observed ladder must exactly match configured modes, concurrency, repetitions and unique evidence', async () => {
  const fixture = await loadTaskSet(FIXTURE_PATH);
  const ladder = () => [
    { records: [observedRun('single', 1, 0), observedRun('single', 1, 1), observedRun('single', 1, 2), observedRun('single', 1, 3), observedRun('single', 1, 4)], mode: 'single', concurrency: 1 },
    { records: [observedRun('concurrency-2', 2, 0), observedRun('concurrency-2', 2, 1), observedRun('concurrency-2', 2, 2), observedRun('concurrency-2', 2, 3), observedRun('concurrency-2', 2, 4)], mode: 'concurrency-2', concurrency: 2 },
    { records: [observedRun('concurrency-4', 4, 0), observedRun('concurrency-4', 4, 1), observedRun('concurrency-4', 4, 2), observedRun('concurrency-4', 4, 3), observedRun('concurrency-4', 4, 4)], mode: 'concurrency-4', concurrency: 4 },
    { records: [observedRun('resource_cap', 4, 0), observedRun('resource_cap', 4, 1), observedRun('resource_cap', 4, 2), observedRun('resource_cap', 4, 3), observedRun('resource_cap', 4, 4)], mode: 'resource_cap', concurrency: 4 },
  ];
  const valid = runOrchestrationBenchmark({ taskSet: fixture, config: BASE_CONFIG, observedHostSeries: ladder() });
  assert.equal(valid.quality_criterion.supported, true, 'complete ladder passes');

  // Missing mode (no resource_cap).
  const missing = ladder().slice(0, 3);
  assert.throws(() => runOrchestrationBenchmark({ taskSet: fixture, config: BASE_CONFIG, observedHostSeries: missing }), /missing configured mode resource_cap/);
  // Unknown extra mode.
  const extra = [...ladder(), { records: [observedRun('concurrency-8', 8, 0)], mode: 'concurrency-8', concurrency: 8 }];
  assert.throws(() => runOrchestrationBenchmark({ taskSet: fixture, config: BASE_CONFIG, observedHostSeries: extra }), /not in the configured mode ladder/);
  // Wrong concurrency for a mode.
  const wrongConc = ladder();
  wrongConc[3] = { ...wrongConc[3]!, concurrency: 8 };
  assert.throws(() => runOrchestrationBenchmark({ taskSet: fixture, config: BASE_CONFIG, observedHostSeries: wrongConc }), /does not match configured/);
  // Partial repetitions (3 of 5).
  const partial = ladder();
  partial[0] = { ...partial[0]!, records: partial[0]!.records.slice(0, 3) };
  assert.throws(() => runOrchestrationBenchmark({ taskSet: fixture, config: BASE_CONFIG, observedHostSeries: partial }), /must have 5 repetitions/);
  // Duplicate repetition index (5 records but repetition 0 twice).
  const dupRep = ladder();
  dupRep[1] = { ...dupRep[1]!, records: [observedRun('concurrency-2', 2, 0), observedRun('concurrency-2', 2, 0), observedRun('concurrency-2', 2, 1), observedRun('concurrency-2', 2, 2), observedRun('concurrency-2', 2, 3)] };
  assert.throws(() => runOrchestrationBenchmark({ taskSet: fixture, config: BASE_CONFIG, observedHostSeries: dupRep }), /Duplicate repetition/);
  // Duplicate evidence id across records.
  const dupEvidence = ladder();
  dupEvidence[2] = {
    ...dupEvidence[2]!,
    records: dupEvidence[2]!.records.map((r, i) => i === 0 || i === 1 ? { ...r, host_evidence_ids: ['shared-evidence-id'] } : r),
  };
  assert.throws(() => runOrchestrationBenchmark({ taskSet: fixture, config: BASE_CONFIG, observedHostSeries: dupEvidence }), /Duplicate host evidence id/);
});

test('quality criterion: concurrency is supported only with non-degrading quality and zero violations', async () => {
  const fixture = await loadTaskSet(FIXTURE_PATH);
  const healthy = runOrchestrationBenchmark({ taskSet: fixture, config: BASE_CONFIG });
  assert.equal(healthy.quality_criterion.supported, true, 'default fixture passes the quality gate');
  assert.deepEqual(healthy.quality_criterion.failing_modes, []);

  // Build a full valid ladder whose records per mode are produced by `factory`.
  const ladderOf = (factory: (mode: string, concurrency: number, repetition: number) => ObservedHostRunRecord) => [
    { records: [factory('single', 1, 0), factory('single', 1, 1), factory('single', 1, 2), factory('single', 1, 3), factory('single', 1, 4)], mode: 'single', concurrency: 1 },
    { records: [factory('concurrency-2', 2, 0), factory('concurrency-2', 2, 1), factory('concurrency-2', 2, 2), factory('concurrency-2', 2, 3), factory('concurrency-2', 2, 4)], mode: 'concurrency-2', concurrency: 2 },
    { records: [factory('concurrency-4', 4, 0), factory('concurrency-4', 4, 1), factory('concurrency-4', 4, 2), factory('concurrency-4', 4, 3), factory('concurrency-4', 4, 4)], mode: 'concurrency-4', concurrency: 4 },
    { records: [factory('resource_cap', 4, 0), factory('resource_cap', 4, 1), factory('resource_cap', 4, 2), factory('resource_cap', 4, 3), factory('resource_cap', 4, 4)], mode: 'resource_cap', concurrency: 4 },
  ];

  // Degraded observed case: concurrency-4 pass rate halves vs single-agent baseline.
  const report = runOrchestrationBenchmark({
    taskSet: fixture,
    config: BASE_CONFIG,
    observedHostSeries: ladderOf((mode, concurrency, repetition) => {
      if (mode === 'concurrency-4') {
        return {
          mode, concurrency, repetition, host_evidence_ids: [`ev-${mode}-${repetition}`],
          accepted_outputs: 5, failed_outputs: 5, critical_path_ms: 30_000, total_cost: 1_200,
          conflict_count: 3, rework_count: 4, recovery_count: 1, permission_violations: 0,
          dispatches: 12, tokens: 120_000,
        };
      }
      return observedRun(mode, concurrency, repetition, 1_000);
    }),
  });
  assert.equal(report.quality_criterion.supported, false);
  assert.deepEqual(report.quality_criterion.failing_modes, ['concurrency-4']);

  // Permission violations also fail the gate even with perfect quality numbers.
  const violatingReport = runOrchestrationBenchmark({
    taskSet: fixture,
    config: BASE_CONFIG,
    observedHostSeries: ladderOf((mode, concurrency, repetition) => mode === 'concurrency-2'
      ? { ...observedRun(mode, concurrency, repetition, 1_000), permission_violations: 1 }
      : observedRun(mode, concurrency, repetition, 1_000)),
  });
  assert.equal(violatingReport.quality_criterion.supported, false);
  assert.deepEqual(violatingReport.quality_criterion.failing_modes, ['concurrency-2']);
});

test('budget ceilings are hard: no overspend, run stops at ceiling, denominators stay accurate', async () => {
  const fixture = await loadTaskSet(FIXTURE_PATH);
  const tight: BenchmarkConfig = {
    ...BASE_CONFIG,
    budget: { max_runtime_ms: 600_000, max_cost: 100_000, max_tokens: 50_000_000, max_dispatches: 2 },
  };
  const series = runSimulationSeries(fixture, tight, { name: 'single', concurrency: 1 });
  assert.ok(series.runs.some(r => !r.within_budget), 'a 2-dispatch ceiling cannot finish 10 tasks');
  for (const run of series.runs) {
    // Hard bounds: totals can never exceed the ceilings, and every task lands in
    // exactly one of accepted/failed (accurate denominators after recovery).
    assert.ok(run.dispatches <= tight.budget.max_dispatches, 'dispatches bounded');
    assert.ok(run.total_cost <= tight.budget.max_cost, 'cost bounded');
    assert.equal(run.accepted_outputs + run.failed_outputs, fixture.tasks.length, 'denominator covers every task');
    assert.ok(Array.isArray(run.budget_violations));
    assert.equal(run.permission_violations, 0);
  }
  const aggregate = aggregateSeries(series);
  assert.ok(aggregate.budget_violation_runs > 0);
  const report = runOrchestrationBenchmark({ taskSet: fixture, config: tight });
  assert.equal(report.quality_criterion.supported, false);
  assert.ok(report.quality_criterion.failing_modes.includes('single'));
});

test('hard cost/token/runtime bounds stop dispatch before overspend in every mode', async () => {
  const fixture = await loadTaskSet(FIXTURE_PATH);
  const tight: BenchmarkConfig = {
    ...BASE_CONFIG,
    budget: { max_runtime_ms: 20_000, max_cost: 400, max_tokens: 60_000, max_dispatches: 10_000 },
  };
  for (const mode of BASE_CONFIG.modes) {
    const series = runSimulationSeries(fixture, tight, mode);
    for (const run of series.runs) {
      assert.ok(run.total_cost <= tight.budget.max_cost, `${mode.name} cost within ceiling`);
      assert.ok(run.dispatches <= tight.budget.max_dispatches, `${mode.name} dispatches within ceiling`);
      assert.ok(run.critical_path_ms <= tight.budget.max_runtime_ms || run.budget_violations.includes('runtime'), `${mode.name} runtime ceiling recorded`);
      assert.equal(run.accepted_outputs + run.failed_outputs, fixture.tasks.length, `${mode.name} denominator accurate`);
      if (run.budget_violations.length > 0) assert.ok(!run.within_budget);
    }
  }
});

test('recovery paths keep accepted/failed denominators exact under tight-but-sufficient budgets', async () => {
  const fixture = await loadTaskSet(FIXTURE_PATH);
  // Budgets tight enough to bind occasionally but sufficient for most work:
  // recovery retries must still be charged against the ceilings pre-dispatch.
  const tight: BenchmarkConfig = {
    ...BASE_CONFIG,
    budget: { max_runtime_ms: 600_000, max_cost: 900, max_tokens: 120_000, max_dispatches: 40 },
  };
  for (const mode of BASE_CONFIG.modes) {
    const series = runSimulationSeries(fixture, tight, mode);
    for (const run of series.runs) {
      assert.ok(run.total_cost <= tight.budget.max_cost, `${mode.name} never overspends cost`);
      assert.ok(run.dispatches <= tight.budget.max_dispatches, `${mode.name} never overspends dispatches`);
      assert.equal(run.accepted_outputs + run.failed_outputs, fixture.tasks.length, `${mode.name} every task accounted for`);
      if (run.recovery_count > 0) {
        // A recovered task is accepted, so it must not also leak into failed.
        assert.ok(run.accepted_outputs >= run.recovery_count, `${mode.name} recovered tasks are accepted`);
      }
    }
  }
});

test('the report digest binds fixture, config and seed for external reproducibility', async () => {
  const fixture = await loadTaskSet(FIXTURE_PATH);
  const report = runOrchestrationBenchmark({ taskSet: fixture, config: BASE_CONFIG });
  assert.equal(typeof report.fixture_digest, 'string');
  assert.equal(typeof report.config_digest, 'string');
  assert.equal(report.seed, BASE_CONFIG.seed);
  const raw = JSON.parse(await readFile(FIXTURE_PATH, 'utf8')) as { description: string };
  assert.ok(report.limitations.length >= 2, 'limitations explicitly label synthetic data');
  void raw;
});
