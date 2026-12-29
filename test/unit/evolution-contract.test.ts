import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_EVOLUTION_POLICY,
  EVOLUTION_CANDIDATE_STATES,
  EVOLUTION_HARD_CONSTRAINTS,
  EVOLUTION_OUTCOME_LABELS,
  assertCandidateTransition,
  assertEvolutionContextBinding,
  candidateSchema,
  createEvolutionContext,
  evolutionContextDigest,
  evolutionContextSchema,
  evolutionCandidateSchema,
  evolutionPolicySchema,
  evolutionUtilitySchema,
  outcomeEvidenceReferenceSchema,
  observationSchema,
  resolveVerifiedOutcome,
  validateEvolutionCandidate,
  validateEvolutionContext,
  validateEvolutionPolicy,
  validateEvolutionUtility,
  validateObservation,
  validateOutcomeEvidenceReference,
  type EvolutionContextCore,
  type Observation,
} from '../../src/evolution/contracts.ts';

const NOW = '2026-12-20T12:00:00.000Z';
const CONTEXT_CORE: EvolutionContextCore = {
  project_id: 'project-local',
  tenant_id: 'tenant-synthetic',
  task_id: 'task-289',
  run_id: 'run-001',
  correlation_id: 'corr-001',
  snapshot_digest: 'c'.repeat(64),
  task_family: 'contract-test',
  risk: 'low',
  model_id: 'model-local',
  model_version: '1.0.0',
  tool_version: '1.0.0',
  schema_version: '1.0.0',
  policy_version: '1.0.0',
};
const CONTEXT = createEvolutionContext(CONTEXT_CORE);
const EVIDENCE = {
  evidence_id: 'evidence-001',
  evidence_digest: 'a'.repeat(64),
  verifier_id: 'evaluator-independent',
  mature_at: '2026-12-01T00:00:00.000Z',
  expires_at: '2026-12-31T00:00:00.000Z',
} as const;
const SUCCESS_OBSERVATION: Observation = {
  observation_id: 'observation-001',
  context_digest: CONTEXT.context_digest,
  candidate_id: 'candidate-001',
  recorded_at: NOW,
  event_kind: 'gate_result',
  source_ref: { source_id: 'source-001', source_digest: 'd'.repeat(64) },
  outcome_label: 'verified_success',
  evidence_ref: EVIDENCE,
};

function rejects<T>(fn: () => T): void {
  assert.throws(fn, /\[(?:INVALID|DIGEST_MISMATCH|TRANSITION_INVALID)\]/u);
}

test('context is strict, deterministic and digest-bound to normalized fields', () => {
  const reordered = {
    policy_version: CONTEXT_CORE.policy_version,
    schema_version: CONTEXT_CORE.schema_version,
    tool_version: CONTEXT_CORE.tool_version,
    model_version: CONTEXT_CORE.model_version,
    model_id: CONTEXT_CORE.model_id,
    risk: CONTEXT_CORE.risk,
    task_family: CONTEXT_CORE.task_family,
    correlation_id: CONTEXT_CORE.correlation_id,
    snapshot_digest: CONTEXT_CORE.snapshot_digest,
    run_id: CONTEXT_CORE.run_id,
    task_id: CONTEXT_CORE.task_id,
    tenant_id: CONTEXT_CORE.tenant_id,
    project_id: CONTEXT_CORE.project_id,
  };
  const other = createEvolutionContext(reordered);
  assert.equal(other.context_digest, CONTEXT.context_digest);
  assert.notEqual(createEvolutionContext({ ...CONTEXT_CORE, snapshot_digest: 'd'.repeat(64) }).context_digest, CONTEXT.context_digest);
  assert.equal(evolutionContextDigest(CONTEXT_CORE), CONTEXT.context_digest);
  assert.deepEqual(validateEvolutionContext(CONTEXT), CONTEXT);
  assert.doesNotThrow(() => assertEvolutionContextBinding(CONTEXT, CONTEXT.context_digest));
  rejects(() => assertEvolutionContextBinding(CONTEXT, 'b'.repeat(64)));
  rejects(() => createEvolutionContext({ ...CONTEXT_CORE, task_text: 'must never enter context' }));
  rejects(() => validateEvolutionContext({ ...CONTEXT, task_family: 'tampered' }));
  rejects(() => validateEvolutionContext({ ...CONTEXT, context_digest: 'b'.repeat(64) }));
  assert.equal(evolutionContextSchema.safeParse({ ...CONTEXT, authorization: 'approved' }).success, false);
});

test('read-only policy has a finite bounded weight surface and rejects authority claims', () => {
  assert.deepEqual(validateEvolutionPolicy(DEFAULT_EVOLUTION_POLICY), DEFAULT_EVOLUTION_POLICY);
  assert.equal(evolutionPolicySchema.safeParse({ ...DEFAULT_EVOLUTION_POLICY, approval: 'approved' }).success, false);
  rejects(() => validateEvolutionPolicy({
    ...DEFAULT_EVOLUTION_POLICY,
    effect: 'write',
  }));
  rejects(() => validateEvolutionPolicy({
    ...DEFAULT_EVOLUTION_POLICY,
    ranking_weights: { ...DEFAULT_EVOLUTION_POLICY.ranking_weights, utility: Number.NaN },
  }));
  rejects(() => validateEvolutionPolicy({
    ...DEFAULT_EVOLUTION_POLICY,
    ranking_weights: { ...DEFAULT_EVOLUTION_POLICY.ranking_weights, utility: Number.POSITIVE_INFINITY },
  }));
  rejects(() => validateEvolutionPolicy({
    ...DEFAULT_EVOLUTION_POLICY,
    ranking_weights: { ...DEFAULT_EVOLUTION_POLICY.ranking_weights, utility: 1.1 },
  }));
  rejects(() => validateEvolutionPolicy({
    ...DEFAULT_EVOLUTION_POLICY,
    ranking_weights: { ...DEFAULT_EVOLUTION_POLICY.ranking_weights, utility: 0.5 },
  }));
});

test('utility is a bounded metadata vector and cannot carry raw payloads', () => {
  const utility = {
    candidate_id: 'candidate-001',
    context_digest: CONTEXT.context_digest,
    verified_successes: 3,
    verified_failures: 1,
    unknown_count: 2,
    utility_score: 0.75,
    freshness_score: 0.9,
    confidence_score: 0.4,
    risk_penalty: 0.1,
  };
  assert.deepEqual(validateEvolutionUtility(utility), utility);
  assert.equal(evolutionUtilitySchema.safeParse({ ...utility, raw_output: 'forbidden' }).success, false);
  rejects(() => validateEvolutionUtility({ ...utility, utility_score: Number.NaN }));
  rejects(() => validateEvolutionUtility({ ...utility, freshness_score: -0.01 }));
  rejects(() => validateEvolutionUtility({ ...utility, verified_successes: 1.5 }));
});

test('observations are minimal metadata and strict against task or payload content', () => {
  const collected = validateObservation({
    observation_id: 'observation-collected',
    context_digest: CONTEXT.context_digest,
    recorded_at: NOW,
    event_kind: 'tool_failed',
    source_ref: { source_id: 'tool-evidence-001', source_digest: 'e'.repeat(64) },
  });
  assert.equal(collected.candidate_id, undefined);
  assert.equal(collected.outcome_label, undefined);
  assert.equal(resolveVerifiedOutcome(collected, () => true, NOW), 'unknown');
  assert.deepEqual(validateObservation({
    observation_id: 'observation-unknown',
    context_digest: CONTEXT.context_digest,
    candidate_id: 'candidate-001',
    recorded_at: NOW,
    event_kind: 'gate_result',
    source_ref: { source_id: 'gate-evidence-001', source_digest: 'f'.repeat(64) },
    outcome_label: 'unknown',
    evidence_ref: null,
  }).outcome_label, 'unknown');
  const unboundOutcome = validateObservation({
    observation_id: 'observation-unbound',
    context_digest: CONTEXT.context_digest,
    recorded_at: NOW,
    event_kind: 'tool_succeeded',
    source_ref: { source_id: 'tool-evidence-002', source_digest: 'a'.repeat(64) },
    outcome_label: 'verified_success',
    evidence_ref: EVIDENCE,
  });
  assert.equal(resolveVerifiedOutcome(unboundOutcome, () => true, NOW), 'unknown');
  for (const forbidden of ['raw_input', 'raw_output', 'error', 'task_text', 'prompt']) {
    assert.equal(observationSchema.safeParse({ ...SUCCESS_OBSERVATION, [forbidden]: 'forbidden' }).success, false, forbidden);
  }
  rejects(() => validateObservation({ ...SUCCESS_OBSERVATION, evidence_ref: null }));
  assert.deepEqual(EVOLUTION_OUTCOME_LABELS, ['verified_success', 'verified_failure', 'unknown']);
});

test('evidence maturity, expiry and trusted verifier are fail-closed', () => {
  assert.deepEqual(validateOutcomeEvidenceReference(EVIDENCE), EVIDENCE);
  assert.equal(resolveVerifiedOutcome(SUCCESS_OBSERVATION, undefined, NOW), 'unknown');
  assert.equal(resolveVerifiedOutcome(SUCCESS_OBSERVATION, () => true, NOW), 'verified_success');
  for (const event_kind of ['task_state', 'tool_failed', 'tool_refused'] as const) {
    assert.equal(resolveVerifiedOutcome({ ...SUCCESS_OBSERVATION, event_kind }, () => true, NOW), 'unknown');
  }
  assert.equal(resolveVerifiedOutcome(SUCCESS_OBSERVATION, () => true, '2026-12-20T11:59:59Z'), 'unknown');
  assert.equal(resolveVerifiedOutcome(SUCCESS_OBSERVATION, () => false, NOW), 'unknown');
  assert.equal(resolveVerifiedOutcome(SUCCESS_OBSERVATION, () => { throw new Error('untrusted'); }, NOW), 'unknown');
  assert.equal(resolveVerifiedOutcome(SUCCESS_OBSERVATION, () => true, '2026-11-30T23:59:59.000Z'), 'unknown');
  assert.equal(resolveVerifiedOutcome(SUCCESS_OBSERVATION, () => true, '2026-12-31T00:00:00.000Z'), 'unknown');
  rejects(() => validateOutcomeEvidenceReference({ ...EVIDENCE, expires_at: EVIDENCE.mature_at }));
  assert.equal(outcomeEvidenceReferenceSchema.safeParse({ ...EVIDENCE, evidence_digest: 'not-a-digest' }).success, false);
});

test('candidate lifecycle is experience-only and excludes rollout states', () => {
  const candidate = {
    candidate_id: 'candidate-001',
    context_digest: CONTEXT.context_digest,
    created_at: NOW,
    state: 'candidate' as const,
  };
  assert.deepEqual(validateEvolutionCandidate(candidate), candidate);
  assert.deepEqual(EVOLUTION_CANDIDATE_STATES, [
    'candidate', 'validated', 'provisional', 'confirmed', 'contradicted', 'quarantined', 'retired',
  ]);
  assert.deepEqual(candidateSchema, evolutionCandidateSchema);
  assert.doesNotThrow(() => assertCandidateTransition('candidate', 'validated'));
  assert.doesNotThrow(() => assertCandidateTransition('candidate', 'provisional'));
  assert.doesNotThrow(() => assertCandidateTransition('candidate', 'quarantined'));
  assert.doesNotThrow(() => assertCandidateTransition('validated', 'confirmed'));
  assert.doesNotThrow(() => assertCandidateTransition('provisional', 'contradicted'));
  assert.doesNotThrow(() => assertCandidateTransition('validated', 'quarantined'));
  assert.doesNotThrow(() => assertCandidateTransition('confirmed', 'contradicted'));
  assert.doesNotThrow(() => assertCandidateTransition('confirmed', 'quarantined'));
  assert.doesNotThrow(() => assertCandidateTransition('confirmed', 'retired'));
  assert.doesNotThrow(() => assertCandidateTransition('quarantined', 'retired'));
  assert.throws(() => assertCandidateTransition('candidate', 'confirmed'), /TRANSITION_INVALID/u);
  assert.throws(() => assertCandidateTransition('draft', 'shadow'), /TRANSITION_INVALID/u);
  rejects(() => validateEvolutionCandidate({ ...candidate, state: 'champion' }));
  rejects(() => validateEvolutionCandidate({ ...candidate, state: 'canary' }));
});

test('context digest is the isolation key for observations, candidates and utility metadata', () => {
  const otherContext = createEvolutionContext({ ...CONTEXT_CORE, tenant_id: 'tenant-other' });
  assert.notEqual(otherContext.context_digest, CONTEXT.context_digest);
  const otherObservation = validateObservation({ ...SUCCESS_OBSERVATION, context_digest: otherContext.context_digest });
  const otherCandidate = validateEvolutionCandidate({
    candidate_id: SUCCESS_OBSERVATION.candidate_id,
    context_digest: otherContext.context_digest,
    created_at: NOW,
    state: 'candidate',
  });
  assert.notEqual(otherObservation.context_digest, CONTEXT.context_digest);
  assert.notEqual(otherCandidate.context_digest, CONTEXT.context_digest);
  assert.equal(validateEvolutionUtility({
    candidate_id: 'candidate-001',
    context_digest: otherContext.context_digest,
    verified_successes: 0,
    verified_failures: 0,
    unknown_count: 1,
    utility_score: 0,
    freshness_score: 0,
    confidence_score: 0,
    risk_penalty: 0,
  }).context_digest, otherContext.context_digest);
});

test('hard constraints are immutable code-level defaults, not policy input', () => {
  assert.ok(EVOLUTION_HARD_CONSTRAINTS.includes('unknown_never_updates_positive_or_negative_statistics'));
  assert.ok(EVOLUTION_HARD_CONSTRAINTS.includes('unattributed_outcome_never_updates_statistics'));
  assert.ok(EVOLUTION_HARD_CONSTRAINTS.includes('no_online_base_model_training'));
  assert.ok(EVOLUTION_HARD_CONSTRAINTS.includes('trust_scope_auth_gate_and_evaluator_boundaries_are_not_rankable'));
  assert.ok(EVOLUTION_HARD_CONSTRAINTS.includes('high_risk_candidates_and_actions_are_excluded_before_scoring'));
  assert.equal(Object.isFrozen(EVOLUTION_HARD_CONSTRAINTS), true);
});
