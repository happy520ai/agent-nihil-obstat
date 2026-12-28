import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { fixtureContext, reviewedFixture } from '../helpers/evolution.ts';
import { MAX_WEIGHT_DELTA, selectEvolutionCandidate } from '../../src/evolution/weights.ts';
import { REPLAY_PROFILES } from '../../src/evolution/replay-evaluation.ts';

test('confirmed low-risk observations select a bounded version with source lineage and calibration', async t => {
  const { context, registry, candidate_id, evidence, advance } = await reviewedFixture(t);
  const d = await selectEvolutionCandidate(context, registry, candidate_id);
  assert.equal(d.selected, 'weighted');
  assert.equal(d.reason, 'supported');
  assert.equal(d.exploration, false);
  assert.equal(d.propensity, 1);
  assert.deepEqual(d.evidence_ids, evidence.map(row => row.evidence_ref!.evidence_id).sort());
  assert.deepEqual(d.estimates.map(e => e.successes), [6, 15, 24]);
  assert.equal(d.holdout.length, 3);
  assert.equal(d.calibration[2]?.brier, 0);
  assert.ok(d.estimates.every(row => row.uncertainty > 0 && row.sources.length === new Set(row.sources).size));
  assert.ok(Object.values(d.delta).every(n => Math.abs(n) <= MAX_WEIGHT_DELTA + Number.EPSILON));
  assert.ok(Object.isFrozen(d.profile));
  assert.deepEqual(await selectEvolutionCandidate(context, registry, candidate_id), d);
  advance(86_400_000);
  const expired = await selectEvolutionCandidate(context, registry, candidate_id);
  assert.equal(expired.reason, 'unconfirmed');
  assert.equal(expired.fallback_digest, d.fallback_digest);
});

test('the holdout can veto the train winner but never select the runner-up', async t => {
  const f = await reviewedFixture(t, { model_id: 'fixture-b' });
  const d = await selectEvolutionCandidate(f.context, f.registry, f.candidate_id);
  assert.equal(d.reason, 'replay_regression');
  assert.equal(d.selected, 'champion');
  assert.deepEqual(d.profile, REPLAY_PROFILES.champion);
  assert.ok(d.holdout.every(row => row.regressions === 2));
  assert.equal(d.calibration[2]!.brier, 0.1875);
  assert.ok(d.estimates[2]!.score > d.estimates[1]!.score);
  assert.deepEqual(d.delta, { lexical: 0, structure: 0, vector: 0 });
});

test('risk, context, version, missing samples and revocation cannot be compensated by weights', async t => {
  const f = await reviewedFixture(t);
  for (const risk of ['medium', 'high'] as const) {
    const denied = await selectEvolutionCandidate(fixtureContext({ risk }), f.registry, f.candidate_id);
    assert.equal(denied.reason, 'risk');
    assert.equal(denied.estimates.length, 0);
  }
  for (const key of ['tenant_id', 'project_id', 'task_id', 'correlation_id', 'run_id', 'model_id', 'model_version', 'tool_version', 'schema_version', 'policy_version', 'task_family', 'snapshot_digest']) {
    const d = await selectEvolutionCandidate(fixtureContext({ [key]: 'b'.repeat(64) }), f.registry, f.candidate_id);
    assert.equal(d.reason, 'scope', key);
    assert.equal(d.selected, 'champion');
  }
  const drift = await reviewedFixture(t, { schema_version: 'brief-v2' });
  assert.equal((await selectEvolutionCandidate(drift.context, drift.registry, drift.candidate_id)).reason, 'insufficient_data');
  const other = await reviewedFixture(t, {}, 'c'.repeat(64));
  assert.equal((await selectEvolutionCandidate(other.context, other.registry, other.candidate_id)).reason, 'unconfirmed');
  await f.quarantine();
  assert.equal((await selectEvolutionCandidate(f.context, f.registry, f.candidate_id)).selected, 'champion');
  writeFileSync(f.registry.journalPath, 'broken\n');
  assert.equal((await selectEvolutionCandidate(f.context, f.registry, f.candidate_id)).reason, 'unconfirmed');
  await assert.rejects(selectEvolutionCandidate({ ...f.context, authorization: true } as never, f.registry, f.candidate_id));
});
