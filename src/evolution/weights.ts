import { canonicalJson, sha256Hex } from '../core/canonical.ts';
import { DEFAULT_EVOLUTION_POLICY, validateEvolutionContext, type EvolutionContext } from './contracts.ts';
import { LocalEvolutionCandidateRegistry, type CandidateStateRecord } from './candidate-registry.ts';
import {
  REPLAY_ARMS, REPLAY_PROFILES, createReplayManifest, evaluateReplay, replayStatistics, trainingReplay,
  type ReplayArm, type ReplayStratum,
} from './replay-evaluation.ts';

export const WEIGHT_POLICY_VERSION = 'local-brief-ranking/1' as const;
export const MAX_WEIGHT_DELTA = 0.08;
export const BRIEF_LESSON_DIGEST = sha256Hex(canonicalJson({
  id: 'brief-source-and-memory-modes', version: 1, profiles: REPLAY_PROFILES,
}));
const hash = (value: unknown) => sha256Hex(canonicalJson(value));
const baseline = REPLAY_PROFILES.champion;
const manifest = createReplayManifest();
export const CHAMPION_BINDING = Object.freeze({ policy: WEIGHT_POLICY_VERSION, profile: baseline, experience: null });
const champion = hash(CHAMPION_BINDING);
type Reason = 'supported' | 'risk' | 'insufficient_data' | 'scope' | 'unconfirmed' | 'uncertain' | 'replay_regression';

function sameLayer(context: EvolutionContext, row: ReplayStratum): boolean {
  return context.task_family === row.task_family && context.risk === row.risk && context.model_id === row.model_id
    && context.model_version === row.model_version && context.tool_version === row.tool_version
    && context.schema_version === row.schema_version && context.policy_version === row.policy_version;
}

function experienceMatches(context: EvolutionContext, candidate: CandidateStateRecord): boolean {
  const { scope } = candidate;
  return scope.project_id === context.project_id && scope.tenant_id === context.tenant_id && scope.task_id === context.task_id
    && scope.context_digest === context.context_digest && candidate.claim_digest === BRIEF_LESSON_DIGEST
    && candidate.state === 'confirmed' && candidate.unique_verified_sources >= 2 && !candidate.unknown_count && !candidate.verified_failures;
}

// Descriptive score for an already eligible read-only arm. Unknown contributes
// neither a success nor a failure. No score is evaluated for a denied context.
function fit(context: EvolutionContext) {
  const train = trainingReplay().filter(row => sameLayer(context, row.stratum));
  const w = DEFAULT_EVOLUTION_POLICY.ranking_weights;
  const estimates = REPLAY_ARMS.map(arm => {
    const samples = train.filter(row => row.arm === arm);
    const stats = replayStatistics(samples.map(row => row.label));
    const lower = stats.wilson_lower_95 ?? 0;
    const rate = stats.success_rate ?? 0;
    const score = w.utility * rate + w.freshness + w.confidence * lower;
    return { arm, ...stats, score, uncertainty: rate - lower,
      sources: samples.map(row => row.source_id), evidence_digest: hash(samples) };
  });
  // Stable tie break favors Champion. Selection is final before opening holdout.
  const winner = estimates.reduce((best, next) => next.score > best.score ? next : best);
  return { estimates, winner };
}

function assess(context: EvolutionContext) {
  const { estimates, winner } = fit(context);
  const n = winner.successes + winner.failures;
  if (n < manifest.n_min || winner.unknown !== 0) return { estimates, reason: 'insufficient_data' as const };
  if (winner.arm === 'champion' || (winner.wilson_lower_95 ?? 0) <= (estimates[0]!.success_rate ?? 0) + manifest.delta_min) {
    return { estimates, reason: 'uncertain' as const };
  }
  const replay = evaluateReplay(manifest);
  const audits = replay.cohorts.filter(row => row.arm === winner.arm && sameLayer(context, row.stratum));
  const passed = audits.length === manifest.seeds.length && audits.every(row => row.promotion_allowed);
  const calibration = estimates.map(estimate => {
    const holdout = replay.results.filter(row => row.split === 'holdout' && row.arm === estimate.arm
      && sameLayer(context, row.stratum) && row.label !== 'unknown');
    const predicted = estimate.success_rate!;
    const errors = holdout.map(row => (predicted - Number(row.label === 'verified_success')) ** 2);
    return { arm: estimate.arm, samples: errors.length, brier: errors.length ? errors.reduce((a, b) => a + b, 0) / errors.length : null };
  });
  return { estimates, winner, calibration, audits, replay_digest: replay.report_digest,
    reason: passed ? 'supported' as const : 'replay_regression' as const };
}

function decision(context: EvolutionContext, reason: Reason, candidate?: CandidateStateRecord, assessment?: ReturnType<typeof assess>) {
  const supported = reason === 'supported' && assessment?.winner !== undefined;
  const selected: ReplayArm = supported ? assessment.winner!.arm : 'champion';
  const profile = REPLAY_PROFILES[selected];
  const delta = { lexical: profile.lexical - baseline.lexical, structure: profile.structure - baseline.structure, vector: 0 };
  if (Object.values(delta).some(value => Math.abs(value) > MAX_WEIGHT_DELTA + Number.EPSILON)) throw new Error('profile exceeds policy bound');
  const binding = { context_digest: context.context_digest, snapshot_digest: context.snapshot_digest,
    project_id: context.project_id, tenant_id: context.tenant_id, candidate_id: candidate?.candidate_id ?? null,
    candidate_version: candidate?.version ?? null, experience_digest: candidate?.head_digest ?? null,
    evidence_ids: candidate?.evidence_ids ?? [], policy: WEIGHT_POLICY_VERSION, manifest_digest: manifest.manifest_digest,
    replay_digest: assessment?.replay_digest ?? null, profile_digest: hash(profile), fallback_digest: champion,
    selected, delta, reason, estimates: assessment?.estimates ?? [], holdout: assessment?.audits ?? [],
    calibration: assessment?.calibration ?? [], propensity: 1 as const, exploration: false as const };
  return { ...binding, profile, weight_version: hash(binding) };
}
export type WeightDecision = ReturnType<typeof decision>;

// Reuse only the fixed synthetic evaluation. Never cache a live authorization,
// registry state or tenant outcome. Return a copy so callers cannot prime the cache.
const frozenResults = new Map<string, ReturnType<typeof assess>>();
function evaluationFor(context: EvolutionContext) {
  const key = hash([manifest.manifest_digest, context.task_family, context.risk, context.model_id, context.model_version,
    context.tool_version, context.schema_version, context.policy_version]);
  const cached = frozenResults.get(key);
  if (cached) return structuredClone(cached);
  const result = assess(context);
  if (result.reason === 'supported') frozenResults.set(key, structuredClone(result));
  return result;
}

/** Only a current reviewed, scoped experience unlocks train-only profile selection. */
export async function selectEvolutionCandidate(contextInput: EvolutionContext, registry: LocalEvolutionCandidateRegistry, candidateId: string): Promise<WeightDecision> {
  const context = validateEvolutionContext(contextInput);
  if (context.risk !== 'low') return decision(context, 'risk');
  if (!(registry instanceof LocalEvolutionCandidateRegistry) || registry.context.context_digest !== context.context_digest) return decision(context, 'scope');
  let candidate: CandidateStateRecord | undefined;
  try { candidate = await registry.confirmed(candidateId); } catch { /* unreadable history is never a vote */ }
  if (!candidate || !experienceMatches(context, candidate)) return decision(context, 'unconfirmed');
  const assessment = evaluationFor(context);
  return decision(context, assessment.reason, candidate, assessment);
}
