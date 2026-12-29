import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { canonicalJson, sha256Hex } from '../../src/core/canonical.ts';
import { LocalEvolutionCandidateRegistry } from '../../src/evolution/candidate-registry.ts';
import { LocalObservationRecorder, observationIdForSource } from '../../src/evolution/observation-recorder.ts';
import { attributeBoundOutcome, deduplicateOutcomeAttributions } from '../../src/evolution/outcome-attribution.ts';
import { createReplayManifest, evaluateReplay, frozenReplayCases, REPLAY_PROFILES } from '../../src/evolution/replay-evaluation.ts';
import { LocalCanary } from '../../src/evolution/rollout.ts';
import { ShadowRouter, type ShadowRequest } from '../../src/evolution/router.ts';
import { selectEvolutionCandidate } from '../../src/evolution/weights.ts';
import { fixtureContext, fixtureGate, reviewedFixture } from '../helpers/evolution.ts';

const request: ShadowRequest = { request_id: 'r-1', advice: { lexical: ['mixed', 'pm'], structure: ['pm', 'mixed'],
  fresh: true, conflict: false, policy_current: true } };

test('structured-only evidence blocks text, self-ratings and non-verified completion claims', async t => {
  const f = await reviewedFixture(t);
  const recorder = LocalObservationRecorder.open(f.root, { project_id: f.context.project_id, tenant_id: f.context.tenant_id });
  const source_ref = { source_id: 'test-source', source_digest: sha256Hex('fixture') };
  const observation = { observation_id: observationIdForSource(source_ref.source_id), context_digest: f.context.context_digest,
    source_ref, event_kind: 'tool_failed' as const, recorded_at: f.now() };
  for (const key of ['raw_output', 'task_text', 'role', 'model_answer', 'authority', 'prompt', 'user_feedback', 'reward']) {
    assert.equal((await recorder.record({ context: f.context, observation: { ...observation, [key]: 'fixture-only' } })).status, 'not_collected');
  }
  assert.equal((await recorder.record({ context: f.context, observation })).status, 'stored');
  const { project_id, tenant_id, task_id, run_id, correlation_id, snapshot_digest, context_digest } = f.context;
  const signal = { source_kind: 'test' as const, source_ref, step_count: 1, candidate_id: f.candidate_id, proposed_label: 'verified_success' as const,
    evidence_ref: f.evidence[0]!.evidence_ref!, scope: { project_id, tenant_id, task_id, run_id, correlation_id, snapshot_digest, context_digest } };
  const record = attributeBoundOutcome({ observation, context: f.context, candidate_id: f.candidate_id, signal }, () => true, f.now());
  assert.equal(record.label, 'unknown');
  assert.ok(!readFileSync(recorder.journalPath, 'utf8').includes('fixture-only'));
  const result = deduplicateOutcomeAttributions(Array(100).fill(f.evidence[0]));
  assert.equal(result.records.length, 1);
  assert.equal(result.duplicates, 99);
  assert.throws(() => deduplicateOutcomeAttributions([{ ...record, label: 'verified_success' }]));
});

test('shared root keeps tenant and project history, current promotion and cleanup separate', async t => {
  const f = await reviewedFixture(t);
  const original = await f.registry.history(f.candidate_id);
  const scope = { project_id: f.context.project_id, tenant_id: f.context.tenant_id };
  const recorder = LocalObservationRecorder.open(f.root, scope, 2);
  const observe = (source_id: string) => recorder.record({ context: f.context, observation: {
    observation_id: observationIdForSource(source_id), context_digest: f.context.context_digest, recorded_at: f.now(),
    source_ref: { source_id, source_digest: sha256Hex(source_id) }, event_kind: 'tool_succeeded',
  } });
  assert.equal((await observe('a')).status, 'stored');
  assert.equal((await observe('b')).status, 'stored');
  assert.deepEqual(await observe('c'), { status: 'failed', code: 'RATE_LIMIT' });
  assert.equal((await observe('b')).status, 'duplicate');
  assert.throws(() => LocalObservationRecorder.open(f.root, scope, 1201));
  for (const patch of [{ project_id: 'other' }, { tenant_id: 'other' }]) {
    const context = fixtureContext(patch);
    const foreign = LocalEvolutionCandidateRegistry.open(f.root, context.project_id, context.tenant_id, { context, now: f.now });
    assert.deepEqual(await foreign.history(f.candidate_id), []);
    assert.equal(await foreign.confirmed(f.candidate_id), undefined);
    assert.equal((await selectEvolutionCandidate(context, f.registry, f.candidate_id)).selected, 'champion');
    const view = LocalObservationRecorder.open(f.root, { ...scope, ...patch });
    await assert.rejects(view.replay());
    await assert.rejects(view.clearLocalRecords({ confirm: true }));
  }
  assert.equal((await recorder.replay()).length, 2);
  assert.equal((await recorder.clearLocalRecords({ confirm: true })).cleared, 2);
  assert.deepEqual(await observe('a'), { status: 'not_collected', code: 'RETENTION_BOUNDARY' });
  assert.deepEqual(await LocalObservationRecorder.open(f.root, scope).replay(), []);
  assert.deepEqual(await f.registry.history(f.candidate_id), original);
});

test('scoring, candidate confirmation and frozen evaluator do not accept source substitutions', async t => {
  const f = await reviewedFixture(t);
  const before = await selectEvolutionCandidate(f.context, f.registry, f.candidate_id);
  const untrusted = LocalEvolutionCandidateRegistry.open(f.root, f.context.project_id, f.context.tenant_id,
    { context: f.context, now: f.now, verifyAttribution: () => false, verifyTransitionReviewer: () => true });
  assert.equal((await selectEvolutionCandidate(f.context, untrusted, f.candidate_id)).selected, 'champion');
  const { manifest_digest: _digest, ...draft } = createReplayManifest();
  const changed = { ...draft, n_min: 1, evaluator: { ...draft.evaluator, id: 'self' } };
  assert.throws(() => evaluateReplay({ ...changed, manifest_digest: sha256Hex(canonicalJson(changed)) }), /pre-registered/);
  const altered = frozenReplayCases();
  altered.find(row => row.split === 'holdout')!.steps[0]!.expected = null;
  assert.throws(() => evaluateReplay(createReplayManifest(), altered), /fixture digest/);
  assert.ok(Object.isFrozen(REPLAY_PROFILES.weighted));
  before.estimates[0]!.sources.splice(0);
  const after = await selectEvolutionCandidate(f.context, f.registry, f.candidate_id);
  assert.equal(after.weight_version, before.weight_version);
  assert.equal(after.estimates[0]!.sources.length, 24);
  await f.quarantine();
  assert.equal((await selectEvolutionCandidate(f.context, f.registry, f.candidate_id)).selected, 'champion');
});

test('no untrusted approval, release effect, evaluator or audit fields can enter the routing request', async t => {
  const f = await reviewedFixture(t);
  const router = new ShadowRouter({ ...f, readGate: ctx => fixtureGate(ctx) });
  const local = new LocalCanary(router, { now: f.now, verifyApproval: () => false, killSwitch: () => false, checkAdvice: () => true });
  for (const key of ['release', 'evaluator', 'audit', 'holdout', 'approval', 'policy', 'weights', 'write', 'send', 'task_complete', 'scope']) {
    await assert.rejects(local.route({ ...request, [key]: true }));
  }
  const { subject_digest } = await local.proposal();
  await assert.rejects(local.activate({ approval_id: 'fixture', reviewer_id: 'reviewer', subject_digest, issued_at: f.now(), expires_at: '2026-12-28T12:01:00Z' }), /denied/);
  assert.deepEqual(await local.audit(), []);
  assert.equal((await local.route(request)).canary, false);
});

test('a request ID retains its original content across controller restart and cannot mint extra traffic', async t => {
  const f = await reviewedFixture(t);
  const open = () => new LocalCanary(new ShadowRouter({ ...f, readGate: ctx => fixtureGate(ctx) }), {
    now: f.now, verifyApproval: a => a.approval_id === 'offline-fixture', killSwitch: () => false, checkAdvice: () => true,
  });
  const local = open();
  const { subject_digest } = await local.proposal();
  await local.activate({ approval_id: 'offline-fixture', reviewer_id: 'fixture-reviewer', subject_digest, issued_at: f.now(), expires_at: '2026-12-28T12:01:00Z' });
  await local.route(request);
  assert.equal((await open().route(request)).canary, false);
  assert.equal((await local.audit()).length, 2);
  const changed = await open().route({ ...request, advice: { ...request.advice, lexical: ['mixed', 'file'], structure: ['file', 'mixed'] } });
  assert.equal(changed.state.mode, 'champion');
  const copy = await local.audit();
  assert.equal(copy.length, 3);
  assert.equal(copy[2]!.change.kind, 'rollback');
  assert.ok(!JSON.stringify(copy).includes('r-1'));
});
