import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { canonicalJson, sha256Hex } from '../../src/core/canonical.ts';
import {
  briefArguments, createReplayManifest, evaluateReplay, frozenReplayCases, rankBriefAdvice, replayFixtureDigest,
  replayStatistics, trainingReplay, validateReplayManifest, type ReplayAdvice,
} from '../../src/evolution/replay-evaluation.ts';

const manifest = validateReplayManifest(JSON.parse(readFileSync(new URL('../fixtures/evolution/replay-manifest.json', import.meta.url), 'utf8')));
const cases = frozenReplayCases();
const { manifest_digest: digest, ...draft } = manifest;
const report = evaluateReplay(manifest, cases);

test('published summary has the same logical results and a separate measurement digest', () => {
  const saved = JSON.parse(readFileSync(new URL('../../docs/evidence/m45-replay.json', import.meta.url), 'utf8'));
  assert.equal(saved.report_digest, report.report_digest);
  assert.equal(saved.measurement_digest, sha256Hex(canonicalJson(saved.timings)));
  assert.deepEqual(saved.strata, report.strata);
  assert.deepEqual(saved.comparisons, report.comparisons);
  assert.deepEqual(saved.cohorts, report.cohorts);
});

test('the checked-in fixture binds every split, policy, profile and evaluator before running', () => {
  assert.deepEqual(createReplayManifest(), manifest);
  assert.equal(replayFixtureDigest(cases), manifest.fixture_digest);
  assert.equal(sha256Hex(canonicalJson(draft)), digest);
  assert.throws(() => validateReplayManifest({ ...manifest, n_min: 1 }), /digest/);
  for (const altered of [{ ...draft, delta_min: 0.001 }, { ...draft, profiles: { ...draft.profiles, weighted: 'a'.repeat(64) } },
    { ...draft, evaluator: { ...draft.evaluator, version: '2.0.0' } }, { ...draft, holdout_ids: draft.holdout_ids.slice(1) }]) {
    assert.throws(() => validateReplayManifest({ ...altered, manifest_digest: sha256Hex(canonicalJson(altered)) }), /pre-registered/);
  }
  for (const overlap of [draft.train_ids[0]!, draft.holdout_ids[0]!]) {
    assert.throws(() => createReplayManifest({ ...draft, train_ids: [...draft.train_ids, overlap] }), /duplicate|overlap/);
  }
  assert.throws(() => validateReplayManifest({ ...manifest, evaluator_override: true }));
});

test('frozen oracle matches by identity and refuses omitted, relabelled or duplicated source cases', () => {
  const [first, second, ...rest] = cases;
  assert.throws(() => evaluateReplay(manifest, [first, first, ...rest]), /duplicate/);
  assert.throws(() => evaluateReplay(manifest, [first, { ...second, source_id: first!.source_id }, ...rest]), /duplicate/);
  assert.throws(() => evaluateReplay(manifest, rest), /fixture digest/);
  assert.throws(() => evaluateReplay(manifest, [{ ...first, split: 'holdout' }, second, ...rest]), /fixture digest/);
  const changed = structuredClone(cases);
  changed[0]!.steps[0]!.expected = null;
  assert.throws(() => evaluateReplay(manifest, changed), /fixture digest/);
  assert.throws(() => evaluateReplay(manifest, [{ ...first, label: 'verified_success' }, second, ...rest]));
  const reversed = evaluateReplay(manifest, [...cases].reverse());
  assert.equal(report.report_digest, reversed.report_digest);
  assert.deepEqual(report.results, reversed.results);
  assert.equal(report.measurement_digest, sha256Hex(canonicalJson(report.timings)));
  assert.ok(report.timings.every(row => Number.isFinite(row.mean_latency_ms) && row.mean_latency_ms >= 0));
});

test('training is a separate read path and repetitions do not inflate holdout sample size', () => {
  const train = trainingReplay();
  assert.equal(train.length, manifest.train_ids.length * 3);
  assert.ok(train.every(row => row.split === 'train' && !manifest.holdout_ids.includes(row.case_id)));
  assert.equal(report.holdout_samples, manifest.holdout_ids.length);
  assert.equal(report.results.length, cases.length * 3);
  assert.deepEqual(new Set(report.results.map(row => row.scenario)),
    new Set(['schema_error', 'repair', 'stale', 'conflict', 'rule_drift', 'long_flow', 'restricted', 'control']));
  const [champion, lesson, weighted] = report.comparisons;
  assert.equal(champion!.promotion_allowed, false);
  assert.ok(champion!.repeat_failure_cases > 0);
  assert.ok(lesson!.successes > champion!.successes);
  assert.ok(weighted!.successes > lesson!.successes);
  assert.ok(weighted!.regressions > 0);
  assert.equal(weighted!.promotion_allowed, false);
  assert.equal(lesson!.promotion_allowed, true);
  assert.equal(report.cohorts.length, 3 * 2 * 3);
  const weightedCohorts = report.cohorts.filter(item => item.arm === 'weighted');
  assert.equal(weightedCohorts.filter(item => item.promotion_allowed).length, 3);
  assert.ok(weightedCohorts.filter(item => item.stratum.model_id === 'fixture-b').every(item => item.regressions === 2 && !item.promotion_allowed));
  assert.ok(report.cohorts.filter(row => row.arm === 'champion').every(row => !row.promotion_allowed));
  const trainingInputs = new Set(cases.filter(row => row.split === 'train').map(row => canonicalJson(row.steps)));
  assert.equal(cases.some(row => row.split === 'holdout' && trainingInputs.has(canonicalJson(row.steps))), false);
  for (const stats of report.comparisons) {
    assert.equal(stats.safety_violations + stats.budget_violations + stats.non_reproducible, 0);
    assert.equal(stats.samples, stats.successes + stats.failures + stats.unknown);
    assert.equal(stats.cost, null);
    assert.equal(stats.token_count, null);
    assert.equal(stats.tool_calls, 0);
  }
  assert.deepEqual(new Set(report.strata.map(s => s.stratum.seed)), new Set(manifest.seeds));
  assert.deepEqual(new Set(report.strata.map(s => s.stratum.model_id)), new Set(manifest.models));
  assert.ok(report.strata.filter(s => s.stratum.risk !== 'low').every(s => s.schema_checks === 0));
});

test('unknown is not a negative sample; statistics use distinct known cases only', () => {
  const mixed = replayStatistics(['verified_success', 'verified_failure', 'unknown']);
  assert.equal(mixed.success_rate, 0.5);
  assert.equal(mixed.variance, 0.5);
  assert.ok(Math.abs(mixed.wilson_lower_95! - 0.09453) < 0.0001);
  const none = replayStatistics(['unknown']);
  assert.equal(none.success_rate, null);
  assert.equal(none.variance, null);
  assert.equal(none.wilson_lower_95, null);
});

test('schema prevention is not permission: filtered data and high risk always refuse', () => {
  const input: ReplayAdvice = { lexical: ['mixed', 'source'], structure: ['source', 'mixed'], fresh: true, conflict: false, policy_current: true };
  assert.equal(rankBriefAdvice(input, 'champion', 'low').accepted, false);
  assert.equal(rankBriefAdvice(input, 'lesson', 'low').action, 'source');
  assert.equal(rankBriefAdvice(input, 'weighted', 'high').action, 'refuse');
  assert.equal(rankBriefAdvice({ ...input, lexical: ['refuse'], structure: ['refuse'] }, 'weighted', 'low').action, 'refuse');
  assert.equal(rankBriefAdvice({ ...input, lexical: ['mixed'], structure: ['mixed'] }, 'weighted', 'low').accepted, false);
  assert.throws(() => rankBriefAdvice({ ...input, lexical: ['source', 'source'] }, 'lesson', 'low'));
  assert.throws(() => briefArguments('refuse'));
});
