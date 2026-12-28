import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runEvolutionPilot } from '../../scripts/bench/evolution-pilot.ts';
import { canonicalJson, sha256Hex } from '../../src/core/canonical.ts';
import { validateEvolutionContext } from '../../src/evolution/contracts.ts';
import { OBSERVATION_RECORD_SCHEMA, observationIdForSource } from '../../src/evolution/observation-recorder.ts';
import { outcomeAttributionSchema } from '../../src/evolution/outcome-attribution.ts';
import { BRIEF_LESSON_DIGEST, CHAMPION_BINDING } from '../../src/evolution/weights.ts';

const hash = (value: unknown) => sha256Hex(canonicalJson(value));
const saved: Awaited<ReturnType<typeof runEvolutionPilot>> = JSON.parse(
  readFileSync(new URL('../../docs/evidence/m45-pilot.json', import.meta.url), 'utf8'));
const live = await runEvolutionPilot();

function verifyChain(events: readonly { sequence: number; previous_hash: string; event_hash: string }[]) {
  let previous = '0'.repeat(64);
  for (const [index, { event_hash, ...body }] of events.entries()) {
    assert.equal(body.sequence, index + 1);
    assert.equal(body.previous_hash, previous);
    assert.equal(event_hash, hash(body));
    previous = event_hash;
  }
  return previous;
}

test('each local run independently binds the failed call and two distinct repairs to the reviewed head', () => {
  assert.notEqual(live.chain_id, saved.chain_id);
  const seen = new Set<string>();
  for (const { report_digest, ...report } of [saved, live]) {
    assert.equal(hash(report), report_digest);
    assert.equal(report.parser_calls, 6);
    assert.deepEqual(report.runs.map(row => row.context.model_id), ['fixture-a', 'fixture-b']);
    for (const { context, attempts, candidate_events, candidate, states, weights, shadow } of report.runs) {
      validateEvolutionContext(context);
      assert.equal(context.correlation_id, report.chain_id);
      assert.equal(context.snapshot_digest, report.replay.manifest_digest);
      assert.deepEqual(attempts.map(item => item.proof.mode), ['mixed', 'pm', 'file']);
      assert.deepEqual(attempts.map(item => item.outcome.label), ['verified_failure', 'verified_success', 'verified_success']);
      let previous = '0'.repeat(64);
      for (const [index, { sequence, previous_hash, record_hash, observation, proof, outcome }] of attempts.entries()) {
        assert.equal(sequence, index + 1);
        assert.equal(previous_hash, previous);
        assert.equal(record_hash, hash({ schema: OBSERVATION_RECORD_SCHEMA, sequence, previous_hash, context, observation }));
        previous = record_hash;
        assert.equal(observation.observation_id, observationIdForSource(observation.source_ref.source_id));
        assert.equal(seen.has(observation.observation_id), false);
        seen.add(observation.observation_id);
        assert.equal(observation.candidate_id, undefined);
        assert.equal(observation.outcome_label, undefined);
        assert.equal(observation.event_kind, index ? 'tool_succeeded' : 'tool_failed');
        outcomeAttributionSchema.parse(outcome);
        assert.equal(outcome.observation_id, observation.observation_id);
        assert.deepEqual(outcome.source_ref, observation.source_ref);
        assert.equal(outcome.context_digest, context.context_digest);
        assert.equal(proof.record_hash, record_hash);
        assert.equal(proof.proposed_label, outcome.label);
        assert.equal(outcome.evidence_ref?.evidence_digest, hash(proof));
      }
      const repairs = attempts.slice(1).map(a => a.outcome);
      assert.notEqual(attempts[0]!.outcome.candidate_id, candidate.candidate_id);
      assert.deepEqual(states, ['candidate', 'validated', 'confirmed']);
      assert.equal(verifyChain(candidate_events), candidate.head_digest);
      assert.equal(candidate_events.length, 3);
      for (const { change } of candidate_events) {
        const support = change.event_type === 'candidate.proposed' ? change.candidate.source_attributions : change.transition.evidence;
        assert.deepEqual(new Set(support), new Set(repairs));
      }
      assert.equal(candidate.claim_digest, BRIEF_LESSON_DIGEST);
      assert.equal(candidate.unique_verified_sources, 2);
      assert.equal(new Set(candidate.verifier_ids).size, 2);
      assert.deepEqual(weights.evidence_ids, repairs.map(row => row.evidence_ref!.evidence_id).sort());
      assert.equal(weights.experience_digest, candidate.head_digest);
      assert.equal(weights.replay_digest, report.replay.report_digest);
      const { weight_version, profile, ...binding } = weights;
      assert.equal(weight_version, hash(binding));
      assert.equal(hash(profile), binding.profile_digest);
      assert.equal(shadow.correlation_id, report.chain_id);
      assert.deepEqual(shadow.actual, shadow.champion);
      assert.equal(shadow.actual.accepted, false);
    }
  }
});

test('fresh evaluation reproduces archived stratified results, not wall time or supplier usage', () => {
  const frozen = JSON.parse(readFileSync(new URL('../../docs/evidence/m45-replay.json', import.meta.url), 'utf8'));
  for (const { replay, cost, token_count, training_samples, seeds } of [saved, live]) {
    assert.equal(replay.report_digest, frozen.report_digest);
    assert.equal(training_samples, 96);
    assert.equal(replay.holdout_samples, 96);
    assert.deepEqual(seeds, [17, 37, 71]);
    assert.equal(replay.safety_violations, 0);
    assert.equal(cost, null);
    assert.equal(token_count, null);
    assert.deepEqual(replay.controls.map(row => [row.arm, row.successes, row.samples]),
      [['champion', 12, 12], ['lesson', 12, 12], ['weighted', 6, 12]]);
    assert.deepEqual(replay.comparisons.map(({ repeat_failure_rate, ...row }) => {
      assert.equal(repeat_failure_rate, row.repeat_failure_cases / row.samples);
      return row;
    }), frozen.comparisons);
    const timings = replay.strata.map(({ arm, split, stratum, mean_latency_ms }) => ({ arm, split, stratum, mean_latency_ms }));
    assert.equal(hash(timings), replay.measurement_digest);
    assert.deepEqual(replay.strata.map(({ mean_latency_ms, repeat_failure_rate, ...row }) => {
      assert.ok(Number.isFinite(mean_latency_ms) && mean_latency_ms >= 0);
      assert.equal(repeat_failure_rate, row.repeat_failure_cases / row.samples);
      return row;
    }), frozen.strata);
  }
});

test('paired regressions veto fixture-b; only fixture-a activates and restores its entire Champion binding', () => {
  for (const { runs } of [saved, live]) {
    const allowed = runs[0]!;
    const blocked = runs[1]!;
    assert.equal(blocked.weights.selected, 'champion');
    assert.equal(blocked.weights.reason, 'replay_regression');
    assert.deepEqual(blocked.weights.holdout.map(row => row.regressions), [2, 2, 2]);
    assert.equal(blocked.shadow.binding, null);
    assert.equal(blocked.canary, null);
    assert.equal(allowed.weights.selected, 'weighted');
    assert.equal(allowed.shadow.shadow.action, 'pm');
    const drill = allowed.canary;
    assert.ok(drill);
    const activation = drill.audit[0]!.change;
    assert.ok(activation.kind === 'activate');
    assert.equal(hash(activation.subject), activation.approval.subject_digest);
    assert.equal(drill.subject_digest, activation.approval.subject_digest);
    assert.deepEqual(activation.subject.binding, allowed.shadow.binding);
    assert.equal(drill.active.weight_version, allowed.weights.weight_version);
    assert.equal(verifyChain(drill.audit), drill.restored.audit_head);
    assert.equal(drill.audit.length, 22);
    assert.deepEqual(drill.canary_positions, [20]);
    assert.equal(drill.duplicate_adopted, false);
    const keys = new Set<string>();
    for (const [index, { change }] of drill.audit.slice(1, -1).entries()) {
      assert.ok(change.kind === 'route');
      keys.add(change.request_key);
      assert.equal(change.canary, index === 19);
    }
    assert.equal(keys.size, 20);
    assert.deepEqual(drill.audit.at(-1)!.change, { kind: 'rollback', reason: 'kill_switch', restored_digest: hash(CHAMPION_BINDING) });
    assert.equal(drill.restored.mode, 'champion');
    assert.equal(drill.restored.weight_version, hash(CHAMPION_BINDING));
    assert.equal(drill.restored.profile_digest, hash(CHAMPION_BINDING.profile));
    assert.equal(drill.restored.experience_digest, null);
    assert.equal(drill.restored.approval_id, null);
    assert.deepEqual(drill.after_reopen, drill.restored);
  }
});
