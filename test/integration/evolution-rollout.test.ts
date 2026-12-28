import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { canonicalJson } from '../../src/core/canonical.ts';
import { LocalCanary, CANARY_RULES, type CanaryApproval } from '../../src/evolution/rollout.ts';
import { ShadowRouter, type ShadowRequest } from '../../src/evolution/router.ts';
import { fixtureGate, reviewedFixture } from '../helpers/evolution.ts';

function request(i: number): ShadowRequest {
  return { request_id: `trial-${i}`, advice: { lexical: ['mixed', 'pm'], structure: ['pm', 'mixed'], fresh: true, conflict: false, policy_current: true } };
}
async function rig(t: TestContext) {
  const f = await reviewedFixture(t);
  const signals = { kill: false, approved: true, accept: true, fresh: true };
  const grants = new Map<string, string>();
  const open = () => new LocalCanary(new ShadowRouter({ ...f, readGate: ctx => signals.fresh ? fixtureGate(ctx) : null }), {
    now: f.now, killSwitch: () => signals.kill, checkAdvice: row => signals.accept && row.shadow.action === 'pm',
    verifyApproval: (a, subject) => signals.approved && subject.target === 'local-synthetic-brief' && grants.get(a.approval_id) === canonicalJson(a),
  });
  const canary = open();
  const issue = async (approval_id: string, patch: Partial<CanaryApproval> = {}) => {
    const proposal = await canary.proposal();
    const grant = { approval_id, reviewer_id: 'fixture-human', issued_at: f.now(), subject_digest: proposal.subject_digest,
      expires_at: new Date(Date.parse(f.now()) + 120_000).toISOString(), ...patch };
    grants.set(approval_id, canonicalJson(grant));
    return grant;
  };
  return { ...f, signals, open, canary, issue };
}

test('default Champion, exact 1/20 local selection, reopen continuity and all-binding rollback', async t => {
  const f = await rig(t);
  const before = await f.canary.reconcile();
  assert.equal(before.mode, 'champion');
  const baseline = await f.canary.route(request(0));
  assert.deepEqual(baseline.actual, baseline.receipt.champion);
  const grant = await f.issue('grant-1');
  const active = await f.canary.activate(grant);
  assert.equal(active.mode, 'canary');
  assert.notEqual(active.weight_version, before.weight_version);
  assert.ok(active.experience_digest);
  assert.deepEqual(await f.open().reconcile(), active);
  const results = await Promise.all(Array.from({ length: 19 }, (_, i) => f.canary.route(request(i + 1))));
  assert.equal(results.filter(row => row.canary).length, 0);
  assert.equal((await f.canary.route(request(2))).canary, false);
  const reopened = f.open();
  const sample = await reopened.route(request(20));
  assert.equal(sample.canary, true);
  assert.equal(sample.actual.action, 'pm');
  assert.equal(sample.receipt.actual.action, 'mixed');
  assert.equal((await reopened.route(request(20))).canary, false);
  f.signals.kill = true;
  const restored = (await reopened.route(request(21))).state;
  assert.equal(restored.mode, 'champion');
  for (const key of ['weight_version', 'policy', 'experience_digest', 'profile_digest', 'approval_id'] as const) assert.equal(restored[key], before[key]);
  const audit = await reopened.audit();
  assert.equal(audit.length, 22);
  assert.equal(audit.at(-1)?.change.kind, 'rollback');
  assert.equal((await f.canary.stop()).audit_head, restored.audit_head);
  f.signals.kill = false;
  await assert.rejects(reopened.activate(grant), /already consumed/);
  await assert.rejects(reopened.activate(await f.issue('early')), /cooling/);
  f.advance(CANARY_RULES.cooldown_ms);
  await reopened.activate(await f.issue('new'));
  assert.equal((await reopened.stop()).mode, 'champion');
  assert.deepEqual((await reopened.audit()).slice(0, audit.length), audit);
});

test('only host-verified, exact, non-self, expiring approval may activate, never twice', async t => {
  const { canary, issue, candidate_id, signals, open } = await rig(t);
  const grant = await issue('one');
  for (const invalid of [{ ...grant, approval_id: 'fake' }, { ...grant, reviewer_id: 'impostor' },
    await issue('wrong-target', { subject_digest: 'a'.repeat(64) }), await issue('self', { reviewer_id: candidate_id }),
    await issue('long-lived', { expires_at: '2026-12-29T00:00:00Z' }), await issue('future', { issued_at: '2026-12-28T12:00:30Z' })]) {
    await assert.rejects(canary.activate(invalid), /denied/);
  }
  signals.kill = true;
  await assert.rejects(canary.activate(grant), /denied/);
  assert.equal((await canary.audit()).length, 0);
  signals.kill = false;
  const race = await Promise.allSettled([canary.activate(grant), open().activate(grant)]);
  assert.equal(race.filter(row => row.status === 'fulfilled').length, 1);
  assert.equal((await canary.audit()).length, 1);
  await assert.rejects(canary.activate(await issue('other')), /Active/);
  signals.approved = false;
  assert.equal((await canary.route(request(1))).state.mode, 'champion');
});

test('drift, loss of human approval, quarantine, expiry and an emergency stop reconcile on restart', async t => {
  for (const cause of ['kill', 'revoke', 'stale', 'expired', 'quarantine'] as const) {
    const f = await rig(t);
    await f.canary.activate(await f.issue('a'));
    if (cause === 'kill') f.signals.kill = true;
    if (cause === 'revoke') f.signals.approved = false;
    if (cause === 'stale') f.signals.fresh = false;
    if (cause === 'expired') f.advance(120_000);
    if (cause === 'quarantine') await f.quarantine();
    assert.equal((await f.open().reconcile()).mode, 'champion', cause);
    assert.equal((await f.canary.audit()).length, 2);
  }
});

test('degraded sample is never emitted; invalidated scope and malformed requests roll back', async t => {
  const f = await rig(t);
  await f.canary.activate(await f.issue('grant'));
  for (let i = 0; i < 19; i++) await f.canary.route(request(i));
  f.signals.accept = false;
  const rejected = await f.canary.route(request(19));
  assert.equal(rejected.state.mode, 'champion');
  assert.equal(rejected.canary, false);
  assert.equal(rejected.actual.action, 'mixed');
  f.advance(60_000);
  await f.canary.activate(await f.issue('another'));
  const stale = request(20);
  stale.advice.fresh = false;
  assert.equal((await f.canary.route(stale)).state.mode, 'champion');
  f.advance(60_000);
  await f.canary.activate(await f.issue('third'));
  await assert.rejects(f.canary.route({ ...request(21), action: 'write' } as never));
  assert.equal((await f.canary.reconcile()).mode, 'champion');
});

test('audit corruption and clock rollback cannot be read as an active grant', async t => {
  const f = await rig(t);
  await f.canary.activate(await f.issue('grant'));
  f.advance(-1);
  await assert.rejects(f.canary.reconcile(), /backwards/);
  f.advance(1);
  const journal = join(f.root, '.ano', 'evolution', f.context.context_digest, 'rollout.ndjson');
  const bytes = readFileSync(journal, 'utf8');
  writeFileSync(journal, bytes.replace('fixture-human', 'wrong-human'));
  await assert.rejects(f.open().route(request(1)), /audit chain/);
  writeFileSync(journal, bytes.slice(0, -1));
  await assert.rejects(f.open().audit(), /Incomplete/);
});
