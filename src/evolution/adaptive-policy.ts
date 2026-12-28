import type { QualitySample } from './quality-source.ts';

export const QUALITY_RISK_POLICY_VERSION = 'quality-failure-risk/1.0.0' as const;
const DAY_MS = 24 * 60 * 60 * 1_000;

/** Frozen, read-only calibration and promotion rules. */
export const QUALITY_RISK_POLICY = Object.freeze({
  version: QUALITY_RISK_POLICY_VERSION,
  evaluation_window_days: 60,
  active_within_days: 7,
  min_train_snapshots: 30,
  holdout_snapshots: 12,
  recency_half_life_days: 14,
  beta_failure_prior: 1,
  beta_pass_prior: 1,
  shrinkage_prior_effective_snapshots: 20,
  max_absolute_risk_adjustment: 0.10,
  familywise_significance: 0.05,
  min_absolute_brier_improvement: 0.02,
} as const);

export type QualityRiskReason =
  | 'validated'
  | 'stale'
  | 'conflicting_snapshot'
  | 'insufficient_training'
  | 'insufficient_holdout'
  | 'holdout_inconclusive'
  | 'no_material_improvement';

export interface QualityRiskAssessment {
  environment: string;
  kind: QualitySample['kind'];
  reason: QualityRiskReason;
  selected: 'champion' | 'adaptive';
  train_count: number;
  holdout_count: number;
  champion_risk: number | null;
  candidate_risk: number | null;
  shadow_risk: number | null;
  champion_brier: number | null;
  candidate_brier: number | null;
  weight_version: string;
  conflict_count: number;
  paired_wins: number | null;
  paired_losses: number | null;
  paired_required_wins: number | null;
  holdout_p_value: number | null;
  brier_improvement: number | null;
}

type Kind = QualitySample['kind'];
type NormalizedSample = { sample: QualitySample; at_ms: number };
type SampleGroup = { environment: string; kind: Kind; rows: NormalizedSample[] };
type PreparedGroup = {
  environment: string;
  kind: Kind;
  train: NormalizedSample[];
  holdout: NormalizedSample[];
  conflict_count: number;
  is_fresh: boolean;
  champion_risk: number | null;
  candidate_risk: number | null;
  champion_brier: number | null;
  candidate_brier: number | null;
  paired_wins: number | null;
  paired_losses: number | null;
  holdout_p_value: number | null;
  brier_improvement: number | null;
  candidate_eligible: boolean;
};

const HASH_PATTERN = /^[a-f0-9]{64}$/u;
const ENVIRONMENT_PATTERN = /^[A-Za-z0-9._-]+:[A-Za-z0-9._-]+:v\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/u;
const ISO_INSTANT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$/u;
const SAMPLE_KEYS = new Set([
  'kind', 'source_sha256', 'report_sha256', 'output_sha256', 'at', 'environment', 'failed', 'duration_ms',
]);
const EVALUATION_WINDOW_MS = QUALITY_RISK_POLICY.evaluation_window_days * DAY_MS;
const ACTIVE_WITHIN_MS = QUALITY_RISK_POLICY.active_within_days * DAY_MS;
const HALF_LIFE_MS = QUALITY_RISK_POLICY.recency_half_life_days * DAY_MS;

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function invalidSample(index: number, field: string): never {
  throw new TypeError(`samples[${index}].${field} is invalid`);
}

/** Parse an ISO instant without accepting Date.parse's calendar rollover behavior. */
function parseInstant(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = ISO_INSTANT_PATTERN.exec(value);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const milliseconds = Number((match[7] ?? '').padEnd(3, '0'));
  if (year < 0 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;

  const local = new Date(0);
  local.setUTCFullYear(year, month - 1, day);
  local.setUTCHours(hour, minute, second, milliseconds);
  if (local.getUTCFullYear() !== year || local.getUTCMonth() !== month - 1 || local.getUTCDate() !== day
    || local.getUTCHours() !== hour || local.getUTCMinutes() !== minute || local.getUTCSeconds() !== second
    || local.getUTCMilliseconds() !== milliseconds) return null;

  const instant = local.getTime();
  return Number.isSafeInteger(instant) ? instant : null;
}

function normalizeSample(value: unknown, index: number, nowMs: number): NormalizedSample {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalidSample(index, 'row');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return invalidSample(index, 'row');
  const keys = Reflect.ownKeys(value);
  if (keys.length !== SAMPLE_KEYS.size || keys.some(key => typeof key !== 'string' || !SAMPLE_KEYS.has(key))) {
    return invalidSample(index, 'shape');
  }
  const row: Record<string, unknown> = {};
  for (const key of keys) {
    if (typeof key !== 'string') return invalidSample(index, 'shape');
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)) return invalidSample(index, 'shape');
    row[key] = descriptor.value;
  }
  if (row.kind !== 'test' && row.kind !== 'coverage') return invalidSample(index, 'kind');
  if (typeof row.source_sha256 !== 'string' || !HASH_PATTERN.test(row.source_sha256)) return invalidSample(index, 'source_sha256');
  if (typeof row.report_sha256 !== 'string' || !HASH_PATTERN.test(row.report_sha256)) return invalidSample(index, 'report_sha256');
  if (typeof row.output_sha256 !== 'string' || !HASH_PATTERN.test(row.output_sha256)) return invalidSample(index, 'output_sha256');
  if (typeof row.environment !== 'string' || !ENVIRONMENT_PATTERN.test(row.environment)) return invalidSample(index, 'environment');
  if (typeof row.failed !== 'boolean') return invalidSample(index, 'failed');
  if (typeof row.duration_ms !== 'number' || !Number.isFinite(row.duration_ms) || row.duration_ms < 0
    || row.duration_ms > Number.MAX_SAFE_INTEGER) return invalidSample(index, 'duration_ms');

  const atMs = parseInstant(row.at);
  if (atMs === null) return invalidSample(index, 'at');
  if (atMs > nowMs) return invalidSample(index, 'at (future)');

  return { sample: row as unknown as QualitySample, at_ms: atMs };
}

function representativeOrder(left: NormalizedSample, right: NormalizedSample): number {
  return left.at_ms - right.at_ms
    || compareText(left.sample.report_sha256, right.sample.report_sha256)
    || compareText(left.sample.output_sha256, right.sample.output_sha256)
    || left.sample.duration_ms - right.sample.duration_ms;
}

/** One source digest contributes one vote; contradictory results remove that snapshot. */
function deduplicateSnapshots(rows: readonly NormalizedSample[], conflictCutoff: number): { snapshots: NormalizedSample[]; conflict_count: number } {
  const bySource = new Map<string, NormalizedSample[]>();
  for (const row of rows) {
    const source = row.sample.source_sha256;
    const sameSource = bySource.get(source);
    if (sameSource) sameSource.push(row);
    else bySource.set(source, [row]);
  }

  const snapshots: NormalizedSample[] = [];
  let conflictCount = 0;
  for (const sameSource of bySource.values()) {
    const inWindow = sameSource.filter(row => row.at_ms >= conflictCutoff);
    if (inWindow.length === 0) continue;
    const outcomes = new Set(inWindow.map(row => JSON.stringify([row.sample.output_sha256, row.sample.failed])));
    if (outcomes.size > 1) {
      conflictCount += 1;
      continue;
    }
    snapshots.push([...inWindow].sort(representativeOrder)[0]!);
  }
  snapshots.sort((left, right) => left.at_ms - right.at_ms
    || compareText(left.sample.source_sha256, right.sample.source_sha256));
  return { snapshots, conflict_count: conflictCount };
}

function failureRate(rows: readonly NormalizedSample[]): number | null {
  if (rows.length === 0) return null;
  const failures = rows.reduce((count, row) => count + Number(row.sample.failed), 0);
  const numerator = failures + QUALITY_RISK_POLICY.beta_failure_prior;
  const denominator = rows.length + QUALITY_RISK_POLICY.beta_failure_prior + QUALITY_RISK_POLICY.beta_pass_prior;
  return numerator / denominator;
}

/** Fixed 14-day exponential recency estimate, shrunk and then absolutely bounded. */
function adaptiveFailureRate(rows: readonly NormalizedSample[], championRisk: number): number {
  const lastTrainingAt = rows[rows.length - 1]!.at_ms;
  let weightedFailures = 0;
  let totalWeight = 0;
  let squaredWeight = 0;
  for (const row of rows) {
    const weight = 2 ** (-(lastTrainingAt - row.at_ms) / HALF_LIFE_MS);
    totalWeight += weight;
    squaredWeight += weight * weight;
    if (row.sample.failed) weightedFailures += weight;
  }

  const recentRate = weightedFailures / totalWeight;
  const effectiveSnapshots = totalWeight * totalWeight / squaredWeight;
  const shrinkage = effectiveSnapshots / (effectiveSnapshots + QUALITY_RISK_POLICY.shrinkage_prior_effective_snapshots);
  const adjustment = Math.max(-QUALITY_RISK_POLICY.max_absolute_risk_adjustment,
    Math.min(QUALITY_RISK_POLICY.max_absolute_risk_adjustment, (recentRate - championRisk) * shrinkage));
  return Math.max(0, Math.min(1, championRisk + adjustment));
}

function brierScore(rows: readonly NormalizedSample[], predictedRisk: number): number | null {
  if (rows.length === 0) return null;
  const total = rows.reduce((sum, row) => {
    const actualFailure = Number(row.sample.failed);
    return sum + (predictedRisk - actualFailure) ** 2;
  }, 0);
  return total / rows.length;
}

function logBinomialCoefficient(trials: number, successes: number): number {
  const terms = Math.min(successes, trials - successes);
  let log = 0;
  for (let index = 1; index <= terms; index += 1) {
    log += Math.log(trials - terms + index) - Math.log(index);
  }
  return log;
}

function exactBinomialUpperTail(wins: number, trials: number): number {
  if (wins <= 0) return 1;
  if (wins > trials) return 0;

  if (wins <= Math.floor(trials / 2)) {
    let probability = 2 ** -trials;
    let lowerTail = 0;
    for (let successes = 0; successes < wins; successes += 1) {
      lowerTail += probability;
      probability *= (trials - successes) / (successes + 1);
    }
    return Math.max(0, Math.min(1, 1 - lowerTail));
  }

  let probability = Math.exp(logBinomialCoefficient(trials, wins) - trials * Math.LN2);
  let upperTail = 0;
  for (let successes = wins; successes <= trials; successes += 1) {
    upperTail += probability;
    if (successes < trials) probability *= (trials - successes) / (successes + 1);
  }
  return Math.max(0, Math.min(1, upperTail));
}

function requiredPairedWins(trials: number, eligibleCandidates: number): number {
  const adjustedAlpha = QUALITY_RISK_POLICY.familywise_significance / eligibleCandidates;
  let lower = 1;
  let upper = trials + 1;
  while (lower < upper) {
    const middle = Math.floor((lower + upper) / 2);
    if (exactBinomialUpperTail(middle, trials) <= adjustedAlpha) upper = middle;
    else lower = middle + 1;
  }
  return lower;
}

function prepareGroup(group: SampleGroup, nowMs: number): PreparedGroup {
  const cutoff = nowMs - EVALUATION_WINDOW_MS;
  const { snapshots, conflict_count: conflictCount } = deduplicateSnapshots(group.rows, cutoff);
  let trainEnd = Math.max(0, snapshots.length - QUALITY_RISK_POLICY.holdout_snapshots);
  if (trainEnd > 0 && trainEnd < snapshots.length) {
    const holdoutBoundary = snapshots[trainEnd]!.at_ms;
    while (trainEnd > 0 && snapshots[trainEnd - 1]!.at_ms === holdoutBoundary) trainEnd -= 1;
  }
  const train = snapshots.slice(0, trainEnd);
  const holdout = snapshots.slice(trainEnd);
  const latest = snapshots[snapshots.length - 1];
  const isFresh = latest !== undefined && nowMs - latest.at_ms <= ACTIVE_WITHIN_MS;
  const championRisk = failureRate(train);

  const candidateEligible = conflictCount === 0 && isFresh
    && train.length >= QUALITY_RISK_POLICY.min_train_snapshots
    && holdout.length >= QUALITY_RISK_POLICY.holdout_snapshots;
  if (!candidateEligible || championRisk === null) {
    return {
      environment: group.environment,
      kind: group.kind,
      train,
      holdout,
      conflict_count: conflictCount,
      is_fresh: isFresh,
      champion_risk: championRisk,
      candidate_risk: null,
      champion_brier: null,
      candidate_brier: null,
      paired_wins: null,
      paired_losses: null,
      holdout_p_value: null,
      brier_improvement: null,
      candidate_eligible: false,
    };
  }

  const candidateRisk = adaptiveFailureRate(train, championRisk);
  const championBrier = brierScore(holdout, championRisk);
  const candidateBrier = brierScore(holdout, candidateRisk);
  let pairedWins = 0;
  let pairedLosses = 0;
  for (const row of holdout) {
    const actualFailure = Number(row.sample.failed);
    const candidateError = (candidateRisk - actualFailure) ** 2;
    const championError = (championRisk - actualFailure) ** 2;
    if (candidateError < championError) pairedWins += 1;
    else if (candidateError > championError) pairedLosses += 1;
  }
  const discordantPairs = pairedWins + pairedLosses;
  return {
    environment: group.environment,
    kind: group.kind,
    train,
    holdout,
    conflict_count: conflictCount,
    is_fresh: isFresh,
    champion_risk: championRisk,
    candidate_risk: candidateRisk,
    champion_brier: championBrier,
    candidate_brier: candidateBrier,
    paired_wins: pairedWins,
    paired_losses: pairedLosses,
    holdout_p_value: Math.min(1, exactBinomialUpperTail(pairedWins, discordantPairs)),
    brier_improvement: championBrier === null || candidateBrier === null ? null : championBrier - candidateBrier,
    candidate_eligible: true,
  };
}

function resultFor(group: PreparedGroup, eligibleCandidates: number): QualityRiskAssessment {
  let reason: QualityRiskReason;
  let selected: QualityRiskAssessment['selected'] = 'champion';
  let requiredWins: number | null = null;

  if (group.conflict_count > 0) reason = 'conflicting_snapshot';
  else if (!group.is_fresh) reason = 'stale';
  else if (group.train.length < QUALITY_RISK_POLICY.min_train_snapshots) reason = 'insufficient_training';
  else if (group.holdout.length < QUALITY_RISK_POLICY.holdout_snapshots) reason = 'insufficient_holdout';
  else {
    requiredWins = requiredPairedWins((group.paired_wins ?? 0) + (group.paired_losses ?? 0), eligibleCandidates);
    const passedSignTest = (group.paired_wins ?? 0) >= requiredWins;
    const improvement = group.brier_improvement ?? Number.NEGATIVE_INFINITY;
    if (!passedSignTest) reason = 'holdout_inconclusive';
    else if (improvement < QUALITY_RISK_POLICY.min_absolute_brier_improvement) reason = 'no_material_improvement';
    else {
      reason = 'validated';
      selected = 'adaptive';
    }
  }

  return {
    environment: group.environment,
    kind: group.kind,
    reason,
    selected,
    train_count: group.train.length,
    holdout_count: group.holdout.length,
    champion_risk: group.champion_risk,
    candidate_risk: group.candidate_risk,
    shadow_risk: selected === 'adaptive' ? group.candidate_risk : group.champion_risk,
    champion_brier: group.champion_brier,
    candidate_brier: group.candidate_brier,
    weight_version: QUALITY_RISK_POLICY_VERSION,
    conflict_count: group.conflict_count,
    paired_wins: group.paired_wins,
    paired_losses: group.paired_losses,
    paired_required_wins: requiredWins,
    holdout_p_value: group.holdout_p_value,
    brier_improvement: group.brier_improvement,
  };
}

/**
 * Estimate failure probability independently for each environment and check kind.
 * A candidate is fitted on the earlier training prefix, then frozen for the last
 * 12 distinct snapshots; holdout outcomes can veto but never refit or retune it.
 */
export function assessQualityRisk(samples: readonly QualitySample[], nowMs: number): QualityRiskAssessment[] {
  if (!Array.isArray(samples)) throw new TypeError('samples must be an array');
  if (!Number.isSafeInteger(nowMs) || new Date(nowMs).getTime() !== nowMs) {
    throw new TypeError('nowMs must be a valid integer timestamp in milliseconds');
  }

  const groups = new Map<string, SampleGroup>();
  for (let index = 0; index < samples.length; index += 1) {
    const row = normalizeSample(samples[index], index, nowMs);
    const key = JSON.stringify([row.sample.environment, row.sample.kind]);
    let group = groups.get(key);
    if (!group) {
      group = { environment: row.sample.environment, kind: row.sample.kind, rows: [] };
      groups.set(key, group);
    }
    group.rows.push(row);
  }

  const prepared = [...groups.values()].map(group => prepareGroup(group, nowMs));
  const eligibleCandidates = prepared.filter(group => group.candidate_eligible).length;
  return prepared
    .sort((left, right) => compareText(left.environment, right.environment) || compareText(left.kind, right.kind))
    .map(group => resultFor(group, eligibleCandidates));
}
