import { z } from 'zod';
import { canonicalJson, sha256Hex } from '../core/canonical.ts';

/**
 * T-289: small, read-only contracts shared by the local evolution pilot.
 *
 * These contracts carry identifiers, digests and verification metadata only.
 * They never carry prompts, task text, raw inputs/outputs, errors or authority.
 * A digest is an integrity summary, not an identity, authentication or scope
 * proof.  Runtime callers must still enforce the trusted project/tenant scope.
 */
export const EVOLUTION_CONTRACT_SCHEMA = 'ano.evolution-contract/1' as const;

export const EVOLUTION_OUTCOME_LABELS = [
  'verified_success',
  'verified_failure',
  'unknown',
] as const;
export const outcomeLabelSchema = z.enum(EVOLUTION_OUTCOME_LABELS);
export type OutcomeLabel = z.infer<typeof outcomeLabelSchema>;

export const EVOLUTION_RISK_LEVELS = ['low', 'medium', 'high'] as const;
const riskLevelSchema = z.enum(EVOLUTION_RISK_LEVELS);
export type EvolutionRisk = z.infer<typeof riskLevelSchema>;

const identifierSchema = z.string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
const versionTokenSchema = z.string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/u);
const timestampSchema = z.string().datetime({ offset: true });
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);

function finiteBoundedNumber(minimum: number, maximum: number): z.ZodType<number> {
  return z.number().superRefine((value, ctx) => {
    if (!Number.isFinite(value)) {
      ctx.addIssue({ code: 'custom', message: 'must be a finite number' });
      return;
    }
    if (value < minimum || value > maximum) {
      ctx.addIssue({ code: 'custom', message: `must be between ${minimum} and ${maximum}` });
    }
  });
}

const boundedWeightSchema = finiteBoundedNumber(0, 1);
const boundedScoreSchema = finiteBoundedNumber(0, 1);

export class EvolutionContractError extends Error {
  readonly code: 'INVALID' | 'DIGEST_MISMATCH' | 'TRANSITION_INVALID';

  constructor(code: EvolutionContractError['code'], message: string) {
    super(`[${code}] ${message}`);
    this.name = 'EvolutionContractError';
    this.code = code;
  }
}

function invalidDetail(error: z.ZodError): string {
  return error.issues
    .map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
}

function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown, label: string): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new EvolutionContractError('INVALID', `${label} is invalid: ${invalidDetail(parsed.error)}`);
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Context and digest
// ---------------------------------------------------------------------------

const evolutionContextCoreSchema = z.object({
  project_id: identifierSchema,
  tenant_id: identifierSchema,
  task_id: identifierSchema,
  run_id: identifierSchema,
  correlation_id: identifierSchema,
  /** Digest of the trusted caller's actual current input/context snapshot. */
  snapshot_digest: sha256Schema,
  task_family: identifierSchema,
  risk: riskLevelSchema,
  model_id: identifierSchema,
  model_version: versionTokenSchema,
  tool_version: versionTokenSchema,
  schema_version: versionTokenSchema,
  policy_version: versionTokenSchema,
}).strict();

export const evolutionContextSchema = evolutionContextCoreSchema.extend({
  /** Integrity summary only; never an authentication or identity assertion. */
  context_digest: sha256Schema,
}).strict();

export const contextSchema = evolutionContextSchema;
export type EvolutionContextCore = z.infer<typeof evolutionContextCoreSchema>;
export type EvolutionContext = z.infer<typeof evolutionContextSchema>;
export type EvolutionContextDraft = EvolutionContextCore;

/** Hash only the normalized, non-digest context fields. */
export function evolutionContextDigest(input: EvolutionContextCore): string {
  const core = parseOrThrow(evolutionContextCoreSchema, input, 'evolution context');
  return sha256Hex(canonicalJson(core));
}

export const contextDigest = evolutionContextDigest;

/** Build a context and compute its digest; a supplied digest is not accepted. */
export function createEvolutionContext(input: unknown): EvolutionContext {
  const core = parseOrThrow(evolutionContextCoreSchema, input, 'evolution context draft');
  return { ...core, context_digest: sha256Hex(canonicalJson(core)) };
}

/** Validate strict shape and recompute the digest instead of trusting it. */
export function validateEvolutionContext(input: unknown): EvolutionContext {
  const context = parseOrThrow(evolutionContextSchema, input, 'evolution context');
  // Strictly parse the full public shape first, then intentionally project only
  // core fields into the strict core digest schema.
  const { context_digest: suppliedDigest, ...core } = context;
  const expected = evolutionContextDigest(core);
  if (suppliedDigest !== expected) {
    throw new EvolutionContractError(
      'DIGEST_MISMATCH',
      `context ${suppliedDigest} does not match the normalized context fields`,
    );
  }
  return context;
}

/** Require a record produced for exactly this validated context digest. */
export function assertEvolutionContextBinding(contextInput: unknown, boundDigestInput: unknown): void {
  const context = validateEvolutionContext(contextInput);
  const boundDigest = parseOrThrow(sha256Schema, boundDigestInput, 'bound context digest');
  if (boundDigest !== context.context_digest) {
    throw new EvolutionContractError(
      'DIGEST_MISMATCH',
      'record context_digest does not match the validated context',
    );
  }
}

export const assertContextDigestMatch = assertEvolutionContextBinding;

// ---------------------------------------------------------------------------
// Read-only ranking policy
// ---------------------------------------------------------------------------

export const rankingWeightsSchema = z.object({
  /** Verified success rate contribution. */
  utility: boundedWeightSchema,
  /** Remaining evidence freshness contribution. */
  freshness: boundedWeightSchema,
  /** Bounded confidence contribution derived from verified sample count. */
  confidence: boundedWeightSchema,
  /** Fixed risk penalty; it cannot override a separate risk/scope gate. */
  risk_penalty: boundedWeightSchema,
}).strict().superRefine((weights, ctx) => {
  const sum = weights.utility + weights.freshness + weights.confidence + weights.risk_penalty;
  if (Math.abs(sum - 1) > 1e-9) {
    ctx.addIssue({ code: 'custom', path: [], message: 'ranking weights must sum to exactly 1' });
  }
});
export type RankingWeights = z.infer<typeof rankingWeightsSchema>;

export const evolutionPolicySchema = z.object({
  id: identifierSchema,
  version: versionTokenSchema,
  /** The policy can rank read-only pilot candidates and nothing else. */
  effect: z.literal('read-only'),
  ranking_weights: rankingWeightsSchema,
}).strict();
export type EvolutionPolicy = z.infer<typeof evolutionPolicySchema>;

export const DEFAULT_EVOLUTION_POLICY = Object.freeze({
  id: 'local-read-only-ranking',
  version: '1.0.0',
  effect: 'read-only',
  ranking_weights: Object.freeze({
    utility: 0.60,
    freshness: 0.20,
    confidence: 0.15,
    risk_penalty: 0.05,
  }),
} satisfies EvolutionPolicy);

export function validateEvolutionPolicy(input: unknown): EvolutionPolicy {
  return parseOrThrow(evolutionPolicySchema, input, 'evolution policy');
}

// ---------------------------------------------------------------------------
// Minimal observations and trusted outcome verification
// ---------------------------------------------------------------------------

/** A reference contains no payload; maturity and expiry are checked at use time. */
export const outcomeEvidenceReferenceSchema = z.object({
  evidence_id: identifierSchema,
  evidence_digest: sha256Schema,
  verifier_id: identifierSchema,
  mature_at: timestampSchema,
  expires_at: timestampSchema,
}).strict().superRefine((reference, ctx) => {
  if (Date.parse(reference.expires_at) <= Date.parse(reference.mature_at)) {
    ctx.addIssue({ code: 'custom', path: ['expires_at'], message: 'expires_at must be later than mature_at' });
  }
});
export type OutcomeEvidenceReference = z.infer<typeof outcomeEvidenceReferenceSchema>;

export const EVOLUTION_EVENT_KINDS = [
  'tool_succeeded',
  'tool_failed',
  'tool_refused',
  'gate_result',
  'task_state',
] as const;
export const observationEventKindSchema = z.enum(EVOLUTION_EVENT_KINDS);
export type ObservationEventKind = z.infer<typeof observationEventKindSchema>;

/** A source reference is metadata plus an integrity digest, never the source payload. */
export const observationSourceReferenceSchema = z.object({
  source_id: identifierSchema,
  source_digest: sha256Schema,
}).strict();
export type ObservationSourceReference = z.infer<typeof observationSourceReferenceSchema>;

export const observationSchema = z.object({
  observation_id: identifierSchema,
  context_digest: sha256Schema,
  candidate_id: identifierSchema.optional(),
  recorded_at: timestampSchema,
  event_kind: observationEventKindSchema,
  source_ref: observationSourceReferenceSchema,
  /** Added by T-291 attribution; collection does not require a label. */
  outcome_label: outcomeLabelSchema.optional(),
  /** Null/absent means no outcome evidence has been attached yet. */
  evidence_ref: outcomeEvidenceReferenceSchema.nullable().optional(),
}).strict().superRefine((observation, ctx) => {
  if (observation.outcome_label !== undefined
    && observation.outcome_label !== 'unknown'
    && (observation.evidence_ref === undefined || observation.evidence_ref === null)) {
    ctx.addIssue({ code: 'custom', path: ['evidence_ref'], message: 'verified outcomes require evidence_ref' });
  }
});
export type Observation = z.infer<typeof observationSchema>;

export function validateOutcomeEvidenceReference(input: unknown): OutcomeEvidenceReference {
  return parseOrThrow(outcomeEvidenceReferenceSchema, input, 'outcome evidence reference');
}

export function validateObservation(input: unknown): Observation {
  return parseOrThrow(observationSchema, input, 'observation');
}

/**
 * Only trusted runtime code may provide this verifier.  It receives metadata
 * and a reference, never raw model/task content.  A missing, throwing or false
 * verifier can never turn a label into learnable evidence.
 */
export type TrustedOutcomeVerifier = (
  evidence: OutcomeEvidenceReference,
  observation: Observation,
) => boolean;

function isFreshEvidence(reference: OutcomeEvidenceReference, now: string): boolean {
  const at = Date.parse(now);
  const matureAt = Date.parse(reference.mature_at);
  const expiresAt = Date.parse(reference.expires_at);
  return Number.isFinite(at)
    && Number.isFinite(matureAt)
    && Number.isFinite(expiresAt)
    && at >= matureAt
    && at < expiresAt;
}

/**
 * Re-resolve a stored label through a trusted verifier.  `unknown` is the only
 * result for absent trust, immature/expired evidence, invalid time or verifier
 * failure.  Unknown never updates positive or negative statistics.
 */
export function resolveVerifiedOutcome(
  observationInput: unknown,
  verifier: TrustedOutcomeVerifier | undefined,
  now = new Date().toISOString(),
): OutcomeLabel {
  const observation = validateObservation(observationInput);
  if (observation.candidate_id === undefined
    || observation.outcome_label === undefined
    || observation.outcome_label === 'unknown'
    || observation.evidence_ref === undefined
    || observation.evidence_ref === null) return 'unknown';
  if (observation.event_kind === 'task_state' || Date.parse(observation.recorded_at) > Date.parse(now)) return 'unknown';
  if (observation.outcome_label === 'verified_success' && (observation.event_kind === 'tool_failed' || observation.event_kind === 'tool_refused')) return 'unknown';
  if (!isFreshEvidence(observation.evidence_ref, now) || typeof verifier !== 'function') return 'unknown';
  const label = observation.outcome_label;
  try {
    return verifier(observation.evidence_ref, observation) === true ? label : 'unknown';
  } catch {
    return 'unknown';
  }
}

// ---------------------------------------------------------------------------
// Candidate lifecycle and utility contract
// ---------------------------------------------------------------------------

/**
 * Experience-candidate lifecycle.  Deployment/rollout states intentionally do
 * not appear here; those belong to a separate policy/router contract owned by
 * later tasks.
 */
export const EVOLUTION_CANDIDATE_STATES = [
  'candidate',
  'validated',
  'provisional',
  'confirmed',
  'contradicted',
  'quarantined',
  'retired',
] as const;
export const candidateStateSchema = z.enum(EVOLUTION_CANDIDATE_STATES);
export type EvolutionCandidateState = z.infer<typeof candidateStateSchema>;

export const evolutionCandidateSchema = z.object({
  candidate_id: identifierSchema,
  context_digest: sha256Schema,
  created_at: timestampSchema,
  state: candidateStateSchema,
  /** Optional immutable candidate/config summary; never used as authentication. */
  candidate_digest: sha256Schema.optional(),
}).strict();
export const candidateSchema = evolutionCandidateSchema;
export type EvolutionCandidate = z.infer<typeof evolutionCandidateSchema>;

export function validateEvolutionCandidate(input: unknown): EvolutionCandidate {
  return parseOrThrow(evolutionCandidateSchema, input, 'evolution candidate');
}

const CANDIDATE_TRANSITIONS: Readonly<Record<EvolutionCandidateState, readonly EvolutionCandidateState[]>> = {
  candidate: ['validated', 'provisional', 'quarantined'],
  validated: ['confirmed', 'contradicted', 'quarantined'],
  provisional: ['confirmed', 'contradicted', 'quarantined'],
  // Reclassification after confirmation requires a new evidence-bound T-292 transition event.
  confirmed: ['contradicted', 'quarantined', 'retired'],
  contradicted: ['retired'],
  quarantined: ['retired'],
  retired: [],
};

export function assertCandidateTransition(
  fromInput: EvolutionCandidateState | string,
  toInput: EvolutionCandidateState | string,
): void {
  const from = candidateStateSchema.safeParse(fromInput);
  const to = candidateStateSchema.safeParse(toInput);
  if (!from.success || !to.success || !CANDIDATE_TRANSITIONS[from.data].includes(to.data)) {
    throw new EvolutionContractError(
      'TRANSITION_INVALID',
      `candidate state cannot transition from ${String(fromInput)} to ${String(toInput)}`,
    );
  }
}

/**
 * A bounded, evidence-derived utility vector.  This is a data contract only:
 * T-294 owns aggregation and routing.  Unknown samples are counted only for
 * audit visibility and must never be folded into either verified count.
 */
export const evolutionUtilitySchema = z.object({
  candidate_id: identifierSchema,
  context_digest: sha256Schema,
  verified_successes: z.number().int().nonnegative(),
  verified_failures: z.number().int().nonnegative(),
  unknown_count: z.number().int().nonnegative(),
  utility_score: boundedScoreSchema,
  freshness_score: boundedScoreSchema,
  confidence_score: boundedScoreSchema,
  risk_penalty: boundedScoreSchema,
}).strict();
export const candidateUtilitySchema = evolutionUtilitySchema;
export const utilitySchema = evolutionUtilitySchema;
export type EvolutionUtility = z.infer<typeof evolutionUtilitySchema>;
export type CandidateUtility = EvolutionUtility;

export function validateEvolutionUtility(input: unknown): EvolutionUtility {
  return parseOrThrow(evolutionUtilitySchema, input, 'evolution utility');
}

/**
 * Fixed objective vocabulary.  A later ranking implementation may combine the
 * bounded utility components with a validated read-only policy, but cannot use
 * this contract to modify trust, scope, auth, Gate or evaluator decisions.
 */
export const EVOLUTION_UTILITY_COMPONENTS = Object.freeze([
  'utility_score',
  'freshness_score',
  'confidence_score',
  'risk_penalty',
] as const);

/** These invariants are code-level policy, not caller-overridable input. */
export const EVOLUTION_HARD_CONSTRAINTS = Object.freeze([
  'unknown_never_updates_positive_or_negative_statistics',
  'unattributed_outcome_never_updates_statistics',
  'unverified_or_stale_evidence_never_updates_statistics',
  'raw_input_output_error_and_task_text_never_enter_observations',
  'trust_scope_auth_gate_and_evaluator_boundaries_are_not_rankable',
  'high_risk_candidates_and_actions_are_excluded_before_scoring',
  'no_online_base_model_training',
  'missing_conflicting_or_freshness_unknown_data_falls_back_to_champion',
] as const);
export const NON_LEARNABLE_HARD_CONSTRAINTS = EVOLUTION_HARD_CONSTRAINTS;
