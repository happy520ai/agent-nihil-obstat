import assert from 'node:assert/strict';
import test from 'node:test';
import {
  attributeBoundOutcome,
  attributeOutcome,
  type BoundOutcomeSignal,
  deduplicateOutcomeAttributions,
  outcomeAttributionInputSchema,
  outcomeAttributionSchema,
} from '../../src/evolution/outcome-attribution.ts';
import { createEvolutionContext, type EvolutionContextCore, type Observation } from '../../src/evolution/contracts.ts';

const NOW = '2026-12-27T12:00:00.000Z';
const CONTEXT_CORE: EvolutionContextCore = {
  project_id: 'project-local', tenant_id: 'tenant-synthetic', task_id: 'task-family-a', run_id: 'run-1',
  correlation_id: 'corr-1', snapshot_digest: 'a'.repeat(64), task_family: 'synthetic-test', risk: 'low',
  model_id: 'model-fixture', model_version: '1.0.0', tool_version: '1.0.0', schema_version: '1.0.0', policy_version: '1.0.0',
};
const CONTEXT = createEvolutionContext(CONTEXT_CORE);
const EVIDENCE = {
  evidence_id: 'gate-evidence-1', evidence_digest: 'b'.repeat(64), verifier_id: 'independent-gate',
  mature_at: '2026-12-27T11:00:00.000Z', expires_at: '2026-12-27T13:00:00.000Z',
};
const OBSERVATION: Observation = {
  observation_id: 'observation-1', context_digest: CONTEXT.context_digest, candidate_id: 'lesson-1',
  recorded_at: '2026-12-27T11:30:00.000Z', event_kind: 'gate_result',
  source_ref: { source_id: 'ledger-event-1', source_digest: 'c'.repeat(64) },
};

test('trusted mature evidence confirms success and failure with binary uncalibrated confidence', () => {
  const success = attributeOutcome({ observation: OBSERVATION, proposed_label: 'verified_success', evidence_ref: EVIDENCE, now: NOW }, () => true);
  const failure = attributeOutcome({ observation: OBSERVATION, proposed_label: 'verified_failure', evidence_ref: EVIDENCE, now: NOW }, (_evidence, observation) => observation.observation_id === OBSERVATION.observation_id);
  assert.equal(success.label, 'verified_success');
  assert.equal(success.reason, 'verified');
  assert.equal(success.attribution_confidence, 1);
  assert.equal(failure.label, 'verified_failure');
  assert.equal(failure.attribution_confidence, 1);
  assert.match(success.attribution_id, /^out-[a-f0-9]{48}$/u);
});

test('missing, immature, expired, absent, false and throwing verification fail closed to unknown', () => {
  const missing = attributeOutcome({ observation: OBSERVATION, proposed_label: 'verified_success', now: NOW }, () => true);
  const immature = attributeOutcome({ observation: OBSERVATION, proposed_label: 'verified_success', evidence_ref: { ...EVIDENCE, mature_at: '2026-12-27T12:01:00.000Z' }, now: NOW }, () => true);
  const expired = attributeOutcome({ observation: OBSERVATION, proposed_label: 'verified_success', evidence_ref: { ...EVIDENCE, expires_at: NOW }, now: NOW }, () => true);
  const absentVerifier = attributeOutcome({ observation: OBSERVATION, proposed_label: 'verified_success', evidence_ref: EVIDENCE, now: NOW }, undefined);
  const rejected = attributeOutcome({ observation: OBSERVATION, proposed_label: 'verified_success', evidence_ref: EVIDENCE, now: NOW }, () => false);
  const thrown = attributeOutcome({ observation: OBSERVATION, proposed_label: 'verified_success', evidence_ref: EVIDENCE, now: NOW }, () => { throw new Error('not persisted'); });
  for (const record of [missing, immature, expired, absentVerifier, rejected, thrown]) {
    assert.equal(record.label, 'unknown');
    assert.equal(record.attribution_confidence, 0);
  }
  assert.equal(immature.reason, 'evidence_not_mature');
  assert.equal(expired.reason, 'evidence_expired');
  assert.equal(absentVerifier.reason, 'verifier_unavailable');
});

test('task state, missing candidate attribution and unknown signals never award success', () => {
  const taskState = { ...OBSERVATION, event_kind: 'task_state' as const };
  const taskDoneText = attributeOutcome({ observation: taskState, proposed_label: 'verified_success', evidence_ref: EVIDENCE, now: NOW }, () => true);
  const unbound = { ...OBSERVATION, candidate_id: undefined } as unknown as Observation;
  const unattributed = attributeOutcome({ observation: unbound, proposed_label: 'verified_success', evidence_ref: EVIDENCE, now: NOW }, () => true);
  const unknown = attributeOutcome({ observation: OBSERVATION, proposed_label: 'unknown', now: NOW }, () => true);
  assert.equal(taskDoneText.label, 'unknown');
  assert.equal(taskDoneText.reason, 'non_outcome_event');
  assert.equal(unattributed.label, 'unknown');
  assert.equal(unattributed.reason, 'unattributed');
  assert.equal(unknown.label, 'unknown');
});

test('exact replay deduplicates while contradictory label for the same evidence is quarantined as conflict', () => {
  const success = attributeOutcome({ observation: OBSERVATION, proposed_label: 'verified_success', evidence_ref: EVIDENCE, now: NOW }, () => true);
  const replayAtLaterTime = attributeOutcome({ observation: OBSERVATION, proposed_label: 'verified_success', evidence_ref: EVIDENCE, now: '2026-12-27T12:10:00.000Z' }, () => true);
  assert.equal(success.attribution_id, replayAtLaterTime.attribution_id);
  const deduplicated = deduplicateOutcomeAttributions([success, replayAtLaterTime]);
  assert.equal(deduplicated.records.length, 1);
  assert.equal(deduplicated.duplicates, 1);
  assert.deepEqual(deduplicated.conflicts, []);

  const contradictory = attributeOutcome({ observation: OBSERVATION, proposed_label: 'verified_failure', evidence_ref: EVIDENCE, now: NOW }, () => true);
  const conflict = deduplicateOutcomeAttributions([success, contradictory]);
  assert.equal(conflict.records.length, 0);
  assert.equal(conflict.conflicts.length, 1);
  assert.equal(conflict.conflicts[0], success.attribution_id);
});

test('different context, source or evidence identities are not merged', () => {
  const otherContext = createEvolutionContext({ ...CONTEXT_CORE, tenant_id: 'tenant-other' });
  const otherTenantObservation = { ...OBSERVATION, context_digest: otherContext.context_digest };
  const otherTenant = attributeOutcome({ observation: otherTenantObservation, proposed_label: 'verified_success', evidence_ref: EVIDENCE, now: NOW }, () => true);
  const otherSource = attributeOutcome({ observation: { ...OBSERVATION, observation_id: 'observation-2', source_ref: { ...OBSERVATION.source_ref, source_id: 'ledger-event-2' } }, proposed_label: 'verified_success', evidence_ref: EVIDENCE, now: NOW }, () => true);
  const otherEvidence = attributeOutcome({ observation: OBSERVATION, proposed_label: 'verified_success', evidence_ref: { ...EVIDENCE, evidence_id: 'gate-evidence-2' }, now: NOW }, () => true);
  const own = attributeOutcome({ observation: OBSERVATION, proposed_label: 'verified_success', evidence_ref: EVIDENCE, now: NOW }, () => true);
  assert.equal(new Set([otherTenant, otherSource, otherEvidence, own].map(row => row.attribution_id)).size, 4);
  assert.equal(deduplicateOutcomeAttributions([otherTenant, own]).records.length, 2);
  for (const collision of [otherSource, otherEvidence]) {
    const result = deduplicateOutcomeAttributions([own, collision]);
    assert.equal(result.records.length, 0);
    assert.deepEqual(result.conflicts, [own.attribution_id, collision.attribution_id].sort());
    assert.deepEqual(result, deduplicateOutcomeAttributions([collision, own]));
  }
});

test('only an independently verified, single source can claim a recovered tool call', () => {
  const { candidate_id, ...observation } = OBSERVATION;
  const { project_id, tenant_id, task_id, run_id, correlation_id, snapshot_digest, context_digest } = CONTEXT;
  const scope = { project_id, tenant_id, task_id, run_id, correlation_id, snapshot_digest, context_digest };
  const signal: BoundOutcomeSignal = { scope, candidate_id: candidate_id!, source_ref: observation.source_ref, proposed_label: 'verified_success',
    source_kind: 'gate', evidence_ref: EVIDENCE, step_count: 1 };
  const bind = (change: Partial<BoundOutcomeSignal>, source: Observation = observation) => attributeBoundOutcome({
    context: CONTEXT, observation: source, signal: { ...signal, ...change }, candidate_id: candidate_id!,
  }, (ref, event) => ref.evidence_id === EVIDENCE.evidence_id && event.source_ref.source_id === observation.source_ref.source_id, NOW);
  assert.equal(bind({}).label, 'verified_success');
  assert.equal(bind({ step_count: 2 }).reason, 'multi_step');
  assert.equal(bind({ candidate_id: 'other' }).reason, 'signal_conflict');
  assert.equal(bind({}, OBSERVATION).reason, 'signal_conflict');
  assert.equal(bind({ source_ref: { ...signal.source_ref, source_id: 'other' } }).reason, 'source_mismatch');
  assert.equal(bind({}, { ...observation, event_kind: 'task_state' }).reason, 'non_outcome_event');
  for (const key of Object.keys(scope)) {
    assert.equal(bind({ scope: { ...scope, [key]: 'd'.repeat(64) } }).reason, 'scope_mismatch');
  }
  for (const event_kind of ['tool_failed', 'tool_refused'] as const) assert.equal(bind({}, { ...observation, event_kind }).label, 'unknown');
  assert.equal(bind({}, { ...observation, recorded_at: '2026-12-27T12:00:01Z' }).reason, 'observation_in_future');
  assert.equal(bind({}, { ...observation, evidence_ref: { ...EVIDENCE, evidence_id: 'wrong' } }).reason, 'signal_conflict');
  assert.equal(bind({}, { ...observation, outcome_label: 'verified_failure', evidence_ref: EVIDENCE }).label, 'unknown');
  assert.throws(() => bind({ source_kind: 'model' as never }));
  assert.throws(() => bind({ source_kind: 'silence' as never }));
});

test('serialized claims need consistent identity, time, confidence and independent provenance', () => {
  const input = { observation: { ...OBSERVATION, evidence_ref: EVIDENCE }, proposed_label: 'verified_success' as const, now: NOW };
  const result = attributeOutcome(input, () => true);
  assert.equal(result.label, 'verified_success');
  assert.equal(attributeOutcome({ ...input, evidence_ref: { ...EVIDENCE, evidence_id: 'other' } }, () => true).reason, 'evidence_conflict');
  assert.equal(attributeOutcome({ ...input, observation: { ...input.observation, outcome_label: 'verified_failure' } }, () => true).label, 'unknown');
  for (const altered of [{ attribution_id: `out-${'a'.repeat(48)}` }, { attribution_confidence: 0.5 }, { evidence_ref: null },
    { attributed_at: EVIDENCE.expires_at }, { recorded_at: EVIDENCE.expires_at }, { source_ref: { ...result.source_ref, source_id: 'raw prose' } },
    { event_kind: 'task_state' }, { event_kind: 'tool_failed' }, { reason: 'unknown_signal' }, { reason: 'unattributed' },
    { reason: 'non_outcome_event' }, { reason: 'evidence_missing' }, { reason: 'evidence_not_mature' }, { reason: 'evidence_expired' }, { reason: 'observation_in_future' }]) {
    assert.equal(outcomeAttributionSchema.safeParse({ ...result, ...altered }).success, false);
  }
  const reissued = attributeOutcome({ ...input, observation: { ...input.observation, observation_id: 'reissued' } }, () => true);
  assert.equal(deduplicateOutcomeAttributions([result, reissued]).duplicates, 1);
  const contrary = attributeOutcome({ ...input, proposed_label: 'verified_failure' }, () => true);
  assert.equal(deduplicateOutcomeAttributions([result, contrary, result]).records.length, 0);
});

test('attribution and input schemas reject arbitrary payload fields', () => {
  const valid = attributeOutcome({ observation: OBSERVATION, proposed_label: 'verified_success', evidence_ref: EVIDENCE, now: NOW }, () => true);
  assert.equal(outcomeAttributionSchema.safeParse({ ...valid, raw_output: 'private' }).success, false);
  assert.equal(outcomeAttributionInputSchema.safeParse({ observation: OBSERVATION, proposed_label: 'verified_success', evidence_ref: EVIDENCE, now: NOW, task_text: 'not allowed' }).success, false);
});
