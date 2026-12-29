import assert from 'node:assert/strict';
import test from 'node:test';
import type { QualitySample } from '../../src/evolution/quality-source.ts';
import {
  assessQualityRisk,
  QUALITY_RISK_POLICY,
  QUALITY_RISK_POLICY_VERSION,
} from '../../src/evolution/adaptive-policy.ts';

const DAY_MS = 24 * 60 * 60 * 1_000;
const NOW = Date.parse('2026-12-28T00:00:00.000Z');
const ENVIRONMENT = 'win32:x64:v24.14.0';

function digest(value: number): string {
  return value.toString(16).padStart(64, '0');
}

function sample(index: number, failed: boolean, atMs: number, options: {
  environment?: string;
  kind?: QualitySample['kind'];
} = {}): QualitySample {
  return {
    kind: options.kind ?? 'test',
    source_sha256: digest(index + 1),
    report_sha256: digest(index + 10_000),
    output_sha256: digest(index + 20_000),
    at: new Date(atMs).toISOString(),
    environment: options.environment ?? ENVIRONMENT,
    failed,
    duration_ms: 25 + index,
  };
}

function abruptIncrease(kind: QualitySample['kind'] = 'test', environment = ENVIRONMENT): QualitySample[] {
  const train = Array.from({ length: 30 }, (_, index) => {
    const ageDays = 59 - index;
    return sample(index, index >= 20, NOW - ageDays * DAY_MS, { environment, kind });
  });
  const holdout = Array.from({ length: 12 }, (_, index) => {
    const ageDays = 11 - index;
    return sample(30 + index, true, NOW - ageDays * DAY_MS, { environment, kind });
  });
  return [...train, ...holdout];
}

function assessment(rows: readonly QualitySample[]) {
  return assessQualityRisk(rows, NOW);
}

test('fixed temporal holdout can validate a bounded adaptive failure risk', () => {
  const result = assessment(abruptIncrease());
  assert.equal(result.length, 1);
  assert.deepEqual(result[0], {
    environment: ENVIRONMENT,
    kind: 'test',
    reason: 'validated',
    selected: 'adaptive',
    train_count: 30,
    holdout_count: 12,
    champion_risk: 11 / 32,
    candidate_risk: 0.4339815144297974,
    shadow_risk: 0.4339815144297974,
    champion_brier: (1 - 11 / 32) ** 2,
    candidate_brier: (1 - 0.4339815144297974) ** 2,
    weight_version: QUALITY_RISK_POLICY_VERSION,
    conflict_count: 0,
    paired_wins: 12,
    paired_losses: 0,
    paired_required_wins: 10,
    holdout_p_value: 0.00024414062500000016,
    brier_improvement: (1 - 11 / 32) ** 2 - (1 - 0.4339815144297974) ** 2,
  });
});

test('test and coverage stay in separate environment strata and results are input-order independent', () => {
  const testRows = abruptIncrease('test');
  const coverageRows = abruptIncrease('coverage', 'linux:x64:v24.14.0');
  const rows = [...testRows, ...coverageRows];
  const forward = assessment(rows);
  const reversed = assessment([...rows].reverse());
  assert.deepEqual(forward, reversed);
  assert.deepEqual(forward.map(row => [row.environment, row.kind]), [
    ['linux:x64:v24.14.0', 'coverage'],
    [ENVIRONMENT, 'test'],
  ]);
  assert.ok(forward.every(row => row.selected === 'adaptive'));
});

test('each source snapshot casts one vote regardless of repeated identical records', () => {
  const rows = abruptIncrease();
  const duplicated = [...rows, structuredClone(rows[0]!)];
  const result = assessment(duplicated)[0]!;
  assert.equal(result.train_count, 30);
  assert.equal(result.holdout_count, 12);
  assert.equal(result.conflict_count, 0);
  assert.equal(result.selected, 'adaptive');
});

test('contradictory duplicate snapshot is excluded and blocks adaptation', () => {
  const rows = abruptIncrease();
  const first = rows[0]!;
  rows.push({ ...first, failed: !first.failed, report_sha256: digest(90_001), output_sha256: digest(90_002) });
  const result = assessment(rows)[0]!;
  assert.equal(result.reason, 'conflicting_snapshot');
  assert.equal(result.selected, 'champion');
  assert.equal(result.conflict_count, 1);
  assert.equal(result.train_count, 29);
  assert.equal(result.shadow_risk, result.champion_risk);
  assert.equal(result.candidate_risk, null);
});

test('an underpowered history reports a calibrated champion only', () => {
  const rows = abruptIncrease().slice(0, 41);
  const result = assessment(rows)[0]!;
  assert.equal(result.reason, 'insufficient_training');
  assert.equal(result.train_count, 29);
  assert.equal(result.holdout_count, 12);
  assert.notEqual(result.champion_risk, null);
  assert.equal(result.candidate_risk, null);
  assert.equal(result.champion_brier, null);
  assert.equal(result.shadow_risk, result.champion_risk);
});

test('an expired stream keeps champion selection even when its rows are otherwise sufficient', () => {
  const rows = abruptIncrease().map(row => ({
    ...row,
    at: new Date(Date.parse(row.at) - 8 * DAY_MS).toISOString(),
  }));
  const result = assessment(rows)[0]!;
  assert.equal(result.reason, 'stale');
  assert.equal(result.selected, 'champion');
  assert.equal(result.candidate_risk, null);
  assert.equal(result.shadow_risk, result.champion_risk);
});

test('holdout may veto but cannot retune the training-only candidate', () => {
  const rows = abruptIncrease();
  const baseline = assessment(rows)[0]!;
  const changedHoldout = rows.map((row, index) => index < 30 ? row : { ...row, failed: false });
  const vetoed = assessment(changedHoldout)[0]!;
  assert.notEqual(baseline.candidate_risk, null);
  assert.equal(vetoed.candidate_risk, baseline.candidate_risk);
  assert.equal(vetoed.selected, 'champion');
  assert.equal(vetoed.shadow_risk, vetoed.champion_risk);
  assert.equal(vetoed.reason, 'holdout_inconclusive');
});

test('materiality gate prevents a statistically favorable but negligible change', () => {
  const rows = abruptIncrease().map(row => ({ ...row, failed: false }));
  const result = assessment(rows)[0]!;
  assert.equal(result.selected, 'champion');
  assert.equal(result.reason, 'no_material_improvement');
  assert.ok((result.brier_improvement ?? 0) < QUALITY_RISK_POLICY.min_absolute_brier_improvement);
  assert.equal(result.shadow_risk, result.champion_risk);
});

test('discordant paired outcomes use the exact two-sided-count sign-test tail', () => {
  const rows = abruptIncrease();
  for (let index = 30; index < 36; index += 1) rows[index] = { ...rows[index]!, failed: false };
  const result = assessment(rows)[0]!;
  assert.equal(result.paired_wins, 6);
  assert.equal(result.paired_losses, 6);
  assert.equal(result.holdout_p_value, 0.61279296875);
  assert.equal(result.reason, 'holdout_inconclusive');
  assert.equal(result.selected, 'champion');
});

test('same-time snapshots are kept together in the temporal holdout', () => {
  const rows = abruptIncrease();
  const boundaryTime = Date.parse(rows[30]!.at);
  for (let index = 31; index < 34; index += 1) rows[index] = { ...rows[index]!, at: new Date(boundaryTime).toISOString() };
  rows.push(sample(50, true, boundaryTime));
  const result = assessment(rows)[0]!;
  assert.equal(result.selected, 'adaptive');
  assert.equal(result.train_count, 30);
  assert.equal(result.holdout_count, 13);
  assert.equal(result.paired_wins, 13);
  assert.equal(result.paired_required_wins, 10);
  assert.ok((result.holdout_p_value ?? 1) < QUALITY_RISK_POLICY.familywise_significance);
});

test('the 60-day boundary is inclusive while older rows are ignored', () => {
  const oldest = sample(1, false, NOW - 60 * DAY_MS);
  const tooOld = sample(2, true, NOW - 60 * DAY_MS - 1);
  const result = assessment([oldest, tooOld])[0]!;
  assert.equal(result.reason, 'stale');
  assert.equal(result.train_count, 0);
  assert.equal(result.holdout_count, 1);
});

test('empty input returns an ordinary empty array without inventing risk', () => {
  const result = assessment([]);
  assert.ok(Array.isArray(result));
  assert.equal(result.length, 0);
});

test('invalid clocks and malformed, future or extra-field samples are rejected', () => {
  assert.throws(() => assessQualityRisk([], Number.NaN), /nowMs/u);
  assert.throws(() => assessQualityRisk([], NOW + 0.5), /nowMs/u);
  const valid = sample(1, false, NOW);
  assert.throws(() => assessment([{ ...valid, at: '2026-02-30T00:00:00.000Z' }]), /\.at is invalid/u);
  assert.throws(() => assessment([{ ...valid, at: new Date(NOW + 1).toISOString() }]), /future/u);
  assert.throws(() => assessment([{ ...valid, source_sha256: 'not-a-digest' }]), /source_sha256/u);
  assert.throws(() => assessment([{ ...valid, duration_ms: Number.POSITIVE_INFINITY }]), /duration_ms/u);
  assert.throws(() => assessment([{ ...valid, authorization: true } as QualitySample]), /shape/u);
});
