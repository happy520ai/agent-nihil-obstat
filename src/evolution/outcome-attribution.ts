import { z } from 'zod';
import { canonicalJson, sha256Hex } from '../core/canonical.ts';
import {
  observationEventKindSchema,
  observationSourceReferenceSchema,
  outcomeLabelSchema,
  outcomeEvidenceReferenceSchema,
  resolveVerifiedOutcome,
  validateEvolutionContext,
  validateObservation,
  type EvolutionContext,
  type Observation,
  type ObservationSourceReference,
  type OutcomeEvidenceReference,
  type OutcomeLabel,
  type TrustedOutcomeVerifier,
} from './contracts.ts';

export const OUTCOME_ATTRIBUTION_SCHEMA = 'ano.evolution-outcome-attribution/1' as const;

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const identifierSchema = z.string().trim().min(1).max(256).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
const timestampSchema = z.string().datetime({ offset: true });
const attributionReasonSchema = z.enum([
  'verified',
  'unattributed',
  'non_outcome_event',
  'unknown_signal',
  'evidence_missing',
  'evidence_not_mature',
  'evidence_expired',
  'verifier_unavailable',
  'verification_unconfirmed',
  'observation_in_future',
  'evidence_conflict',
  'signal_conflict',
  'scope_mismatch',
  'source_mismatch',
  'multi_step',
]);
export type AttributionReason = z.infer<typeof attributionReasonSchema>;

function attributionId(identity: {
  context_digest: string;
  observation_id: string;
  source_ref: ObservationSourceReference;
}, evidence: OutcomeEvidenceReference | null): string {
  // Preserve the T-291 identity formula; event_kind and binding metadata do not
  // create a second sample for the same observation/source/evidence tuple.
  const formulaInput = {
    context_digest: identity.context_digest,
    observation_id: identity.observation_id,
    source_id: identity.source_ref.source_id,
    source_digest: identity.source_ref.source_digest,
    evidence_id: evidence?.evidence_id ?? null,
    evidence_digest: evidence?.evidence_digest ?? null,
  };
  return `out-${sha256Hex(canonicalJson(formulaInput)).slice(0, 48)}`;
}

export const outcomeAttributionSchema = z.object({
  schema: z.literal(OUTCOME_ATTRIBUTION_SCHEMA),
  attribution_id: z.string().regex(/^out-[a-f0-9]{48}$/u),
  observation_id: identifierSchema,
  context_digest: digestSchema,
  source_ref: observationSourceReferenceSchema,
  candidate_id: identifierSchema.optional(),
  event_kind: observationEventKindSchema,
  label: outcomeLabelSchema,
  /** Binary confirmation confidence, not a calibrated statistical probability. */
  attribution_confidence: z.number().finite().min(0).max(1),
  evidence_ref: outcomeEvidenceReferenceSchema.nullable(),
  reason: attributionReasonSchema,
  recorded_at: timestampSchema,
  attributed_at: timestampSchema,
}).strict().superRefine((record, ctx) => {
  const issue = (path: (string | number)[], message: string) => {
    ctx.addIssue({ code: 'custom', path, message });
  };
  const verified = record.label !== 'unknown';
  if (record.attribution_confidence !== (verified ? 1 : 0)) {
    issue(['attribution_confidence'], 'confidence must be binary and agree with the label');
  }
  if ((record.reason === 'verified') !== verified) {
    issue(['reason'], 'only a verified reason may carry a verified label');
  }
  if (verified && Date.parse(record.recorded_at) > Date.parse(record.attributed_at)) {
    issue(['recorded_at'], 'future observations cannot be verified');
  }
  if (record.label === 'verified_success' && (record.event_kind === 'tool_failed' || record.event_kind === 'tool_refused')) {
    issue(['label'], 'credit a later recovery to its own source, not to a failed call');
  }
  if (record.reason === 'verified') {
    if (record.evidence_ref === null || record.candidate_id === undefined || record.event_kind === 'task_state') {
      issue(['reason'], 'verified outcomes require a candidate, non-task-state event, and evidence');
    } else if (Date.parse(record.attributed_at) < Date.parse(record.evidence_ref.mature_at)
      || Date.parse(record.attributed_at) >= Date.parse(record.evidence_ref.expires_at)) {
      issue(['evidence_ref'], 'verified outcomes require mature, unexpired evidence');
    }
  }
  if (record.reason === 'unattributed' && record.candidate_id !== undefined) {
    issue(['candidate_id'], 'unattributed records cannot name a candidate');
  }
  if (record.reason === 'non_outcome_event' && record.event_kind !== 'task_state') {
    issue(['event_kind'], 'non-outcome event reason requires task_state');
  }
  if (record.reason === 'unknown_signal' && record.label !== 'unknown') {
    issue(['label'], 'unknown signals cannot carry a verified label');
  }
  if (record.reason === 'evidence_missing' && record.evidence_ref !== null) {
    issue(['evidence_ref'], 'evidence_missing requires a null evidence reference');
  }
  if (record.reason === 'evidence_not_mature'
    && (record.evidence_ref === null || Date.parse(record.attributed_at) >= Date.parse(record.evidence_ref.mature_at))) {
    issue(['evidence_ref'], 'evidence_not_mature requires evidence that has not matured');
  }
  if (record.reason === 'evidence_expired'
    && (record.evidence_ref === null || Date.parse(record.attributed_at) < Date.parse(record.evidence_ref.expires_at))) {
    issue(['evidence_ref'], 'evidence_expired requires expired evidence');
  }
  if (record.reason === 'observation_in_future' && Date.parse(record.recorded_at) <= Date.parse(record.attributed_at)) {
    issue(['recorded_at'], 'future observation reason requires recorded_at after attributed_at');
  }
  const expectedId = attributionId(record, record.evidence_ref);
  if (record.attribution_id !== expectedId) {
    issue(['attribution_id'], 'attribution_id does not match its observation, source, and evidence identity');
  }
});
export type OutcomeAttribution = z.infer<typeof outcomeAttributionSchema>;

export const outcomeAttributionInputSchema = z.object({
  observation: z.unknown(),
  proposed_label: outcomeLabelSchema,
  evidence_ref: outcomeEvidenceReferenceSchema.nullable().optional(),
  now: timestampSchema,
}).strict();
export type OutcomeAttributionInput = z.infer<typeof outcomeAttributionInputSchema>;

function sameEvidence(left: OutcomeEvidenceReference, right: OutcomeEvidenceReference): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function attributionReason(
  observation: Observation,
  label: OutcomeLabel,
  evidence: OutcomeEvidenceReference | null,
  verifier: TrustedOutcomeVerifier | undefined,
  now: string,
  conflict?: 'evidence_conflict' | 'signal_conflict',
): AttributionReason {
  if (observation.event_kind === 'task_state') return 'non_outcome_event';
  if (observation.candidate_id === undefined) return 'unattributed';
  if (conflict !== undefined) return conflict;
  if (label === 'verified_success' && (observation.event_kind === 'tool_failed' || observation.event_kind === 'tool_refused')) return 'signal_conflict';
  if (Date.parse(observation.recorded_at) > Date.parse(now)) return 'observation_in_future';
  if (label === 'unknown') return 'unknown_signal';
  if (evidence === null) return 'evidence_missing';
  const at = Date.parse(now);
  const matureAt = Date.parse(evidence.mature_at);
  const expiresAt = Date.parse(evidence.expires_at);
  if (!Number.isFinite(at) || !Number.isFinite(matureAt) || !Number.isFinite(expiresAt)) return 'evidence_missing';
  if (at < matureAt) return 'evidence_not_mature';
  if (at >= expiresAt) return 'evidence_expired';
  if (verifier === undefined) return 'verifier_unavailable';
  return 'verification_unconfirmed';
}

function makeAttribution(
  observation: Observation,
  candidateId: string | undefined,
  label: OutcomeLabel,
  evidence: OutcomeEvidenceReference | null,
  reason: AttributionReason,
  now: string,
): OutcomeAttribution {
  return outcomeAttributionSchema.parse({
    schema: OUTCOME_ATTRIBUTION_SCHEMA,
    attribution_id: attributionId(observation, evidence),
    observation_id: observation.observation_id,
    context_digest: observation.context_digest,
    source_ref: observation.source_ref,
    ...(candidateId === undefined ? {} : { candidate_id: candidateId }),
    event_kind: observation.event_kind,
    label,
    attribution_confidence: label === 'unknown' ? 0 : 1,
    evidence_ref: evidence,
    reason,
    recorded_at: observation.recorded_at,
    attributed_at: now,
  });
}

/**
 * Attribute one source observation only after an independently trusted verifier
 * confirms the proposed label. Task-state text/status is never a reward signal.
 */
export function attributeOutcome(
  input: OutcomeAttributionInput,
  verifier: TrustedOutcomeVerifier | undefined,
): OutcomeAttribution {
  const parsed = outcomeAttributionInputSchema.parse(input);
  const observation = validateObservation(parsed.observation);
  const observedEvidence = observation.evidence_ref ?? null;
  const evidence = parsed.evidence_ref === undefined ? observedEvidence : parsed.evidence_ref;
  const evidenceConflict = parsed.evidence_ref !== undefined
    && observedEvidence !== null
    && (parsed.evidence_ref === null || !sameEvidence(observedEvidence, parsed.evidence_ref));
  const labelConflict = observation.outcome_label !== undefined
    && observation.outcome_label !== 'unknown'
    && observation.outcome_label !== parsed.proposed_label;
  const conflict = evidenceConflict ? 'evidence_conflict' : labelConflict ? 'signal_conflict' : undefined;
  let reason = attributionReason(observation, parsed.proposed_label, evidence, verifier, parsed.now, conflict);
  let label: OutcomeLabel = 'unknown';

  if (reason === 'verification_unconfirmed') {
    const candidateBoundObservation: Observation = {
      ...observation,
      outcome_label: parsed.proposed_label,
      evidence_ref: evidence,
    };
    label = resolveVerifiedOutcome(candidateBoundObservation, verifier, parsed.now);
    if (label !== 'unknown') reason = 'verified';
  }

  return makeAttribution(observation, observation.candidate_id, label, evidence, reason, parsed.now);
}

const signalScopeSchema = z.object({
  project_id: identifierSchema,
  tenant_id: identifierSchema,
  task_id: identifierSchema,
  run_id: identifierSchema,
  correlation_id: identifierSchema,
  snapshot_digest: digestSchema,
  context_digest: digestSchema,
}).strict();

export const boundOutcomeSignalSchema = z.object({
  source_kind: z.enum(['test', 'gate', 'external_state']),
  scope: signalScopeSchema,
  source_ref: observationSourceReferenceSchema,
  candidate_id: identifierSchema,
  proposed_label: outcomeLabelSchema,
  evidence_ref: outcomeEvidenceReferenceSchema,
  /** Must be exactly one independently attributable step. */
  step_count: z.number().int().nonnegative(),
}).strict();
export type BoundOutcomeSignal = z.infer<typeof boundOutcomeSignalSchema>;

export const boundOutcomeAttributionInputSchema = z.object({
  context: z.unknown(),
  observation: z.unknown(),
  candidate_id: identifierSchema,
  signal: boundOutcomeSignalSchema,
}).strict();
export type BoundOutcomeAttributionInput = z.infer<typeof boundOutcomeAttributionInputSchema>;

function scopeMatchesContext(scope: BoundOutcomeSignal['scope'], context: EvolutionContext): boolean {
  return scope.project_id === context.project_id
    && scope.tenant_id === context.tenant_id
    && scope.task_id === context.task_id
    && scope.run_id === context.run_id
    && scope.correlation_id === context.correlation_id
    && scope.snapshot_digest === context.snapshot_digest
    && scope.context_digest === context.context_digest;
}

/**
 * Bind an unassigned T-290 observation to one candidate only when a fresh,
 * independently verified, single-step signal has the same full context and source.
 */
export function attributeBoundOutcome(
  input: BoundOutcomeAttributionInput,
  verifier: TrustedOutcomeVerifier | undefined,
  now = new Date().toISOString(),
): OutcomeAttribution {
  const parsed = boundOutcomeAttributionInputSchema.parse(input);
  const attributedAt = timestampSchema.parse(now);
  const context = validateEvolutionContext(parsed.context);
  const observation = validateObservation(parsed.observation);
  const signal = parsed.signal;
  let rejected: AttributionReason | undefined;

  if (observation.context_digest !== context.context_digest || !scopeMatchesContext(signal.scope, context)) {
    rejected = 'scope_mismatch';
  } else if (canonicalJson(signal.source_ref) !== canonicalJson(observation.source_ref)) {
    rejected = 'source_mismatch';
  } else if (observation.event_kind === 'task_state') {
    rejected = 'non_outcome_event';
  } else if (signal.candidate_id !== parsed.candidate_id
    || observation.candidate_id !== undefined
    || (observation.evidence_ref != null && !sameEvidence(observation.evidence_ref, signal.evidence_ref))
    || (observation.outcome_label !== undefined
      && observation.outcome_label !== 'unknown'
      && observation.outcome_label !== signal.proposed_label)) {
    rejected = 'signal_conflict';
  } else if (signal.step_count !== 1) {
    rejected = 'multi_step';
  }

  if (rejected !== undefined) {
    return makeAttribution(observation, parsed.candidate_id, 'unknown', signal.evidence_ref, rejected, attributedAt);
  }

  const candidateBoundObservation: Observation = {
    ...observation,
    candidate_id: parsed.candidate_id,
    outcome_label: signal.proposed_label,
    evidence_ref: signal.evidence_ref,
  };
  return attributeOutcome({
    observation: candidateBoundObservation,
    proposed_label: signal.proposed_label,
    evidence_ref: signal.evidence_ref,
    now: attributedAt,
  }, verifier);
}

function sampleIdentities(record: OutcomeAttribution): string[] {
  // One step can contribute at most one result. Reissuing an observation ID,
  // changing just a digest, or citing the same evidence for another step cannot
  // mint an independent vote. Different contexts are evaluated independently.
  const keys = [`${record.context_digest}/source/${record.source_ref.source_id}`];
  if (record.evidence_ref) keys.push(`${record.context_digest}/evidence/${record.evidence_ref.evidence_id}`);
  return keys;
}

function dedupeContent(record: OutcomeAttribution): string {
  const { attribution_id: _id, observation_id: _observationId, attributed_at: _attributedAt, ...stable } = record;
  return canonicalJson(stable);
}

export interface OutcomeDeduplicationResult {
  readonly records: readonly OutcomeAttribution[];
  readonly duplicates: number;
  readonly conflicts: readonly string[];
}

/**
 * Collapse replays by context/source/evidence, even if an observation was
 * re-emitted under a new observation ID. Conflicting content is quarantined.
 */
export function deduplicateOutcomeAttributions(inputs: readonly unknown[]): OutcomeDeduplicationResult {
  const unique = new Map<string, OutcomeAttribution>();
  const firstByKey = new Map<string, string>();
  const blocked = new Set<string>();
  const parsed = inputs.map(input => outcomeAttributionSchema.parse(input));
  for (const record of parsed) {
    const content = dedupeContent(record);
    const previous = unique.get(content);
    if (!previous || Date.parse(record.attributed_at) < Date.parse(previous.attributed_at)
      || (record.attributed_at === previous.attributed_at && record.attribution_id < previous.attribution_id)) {
      unique.set(content, record);
    }
    for (const key of sampleIdentities(record)) {
      const first = firstByKey.get(key);
      if (first !== undefined && first !== content) blocked.add(key);
      firstByKey.set(key, content);
    }
  }
  const conflicted = (row: OutcomeAttribution) => sampleIdentities(row).some(key => blocked.has(key));
  const conflicts = new Set(parsed.filter(conflicted).map(row => row.attribution_id));
  const records = [...unique.values()].filter(row => !conflicted(row)).sort((a, b) => a.attribution_id.localeCompare(b.attribution_id));
  return { records, duplicates: parsed.length - unique.size, conflicts: [...conflicts].sort() };
}
