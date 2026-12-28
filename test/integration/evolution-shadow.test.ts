import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256Hex } from '../../src/core/canonical.ts';
import { ShadowRouter } from '../../src/evolution/router.ts';
import { rankBriefAdvice, type ReplayAdvice } from '../../src/evolution/replay-evaluation.ts';
import { hybridRecall, type HybridCandidateRecord } from '../../src/memory/hybrid-recall.ts';
import { fixtureContext, fixtureGate, reviewedFixture } from '../helpers/evolution.ts';

const advice: ReplayAdvice = { lexical: ['mixed', 'pm'], structure: ['pm', 'mixed'], fresh: true, policy_current: true, conflict: false };
const input = { request_id: 'one', advice };

test('shadow is deterministic and never replaces Champion, even when it would repair the call', async t => {
  const f = await reviewedFixture(t);
  const router = new ShadowRouter({ ...f, readGate: context => fixtureGate(context) });
  const observed = await router.route(input);
  assert.equal(observed.actual.action, 'mixed');
  assert.equal(observed.actual.accepted, false);
  assert.equal(observed.shadow.action, 'pm');
  assert.equal(observed.shadow.accepted, true);
  assert.deepEqual(observed.actual, rankBriefAdvice(advice, 'champion', 'low'));
  assert.ok(observed.estimates.every(row => row.samples > 0 && row.uncertainty >= 0));
  assert.equal(observed.binding?.version, 1);
  assert.equal(router.context.context_digest, f.context.context_digest);
  assert.equal(router.root, f.registry.root);
  assert.ok(Object.isFrozen(observed.shadow) && Object.isFrozen(observed.binding));
  assert.deepEqual(await router.route(input), observed);
  assert.equal(router.history().length, 1);
  await assert.rejects(router.route({ ...input, advice: { ...advice, conflict: true } }), /identity conflict/);
  await f.quarantine();
  const revoked = await router.route(input);
  assert.equal(revoked.binding, null);
  assert.deepEqual(revoked.shadow, revoked.actual);
  assert.equal(revoked.disposition, 'unconfirmed');
});

test('gate, evidence or scope degradation cannot be compensated by a high score', async t => {
  const f = await reviewedFixture(t);
  const gate = fixtureGate(f.context);
  for (const patch of [{ conflict: true }, { operation: 'write' }, { authorized: false }, { evidence_covered: false },
    { freshness: 'unknown' }, { context_digest: 'a'.repeat(64) }, { snapshot_digest: 'b'.repeat(64) }, { confidence: NaN }]) {
    const result = await new ShadowRouter({ ...f, readGate: () => ({ ...gate, ...patch }) }).route(input);
    assert.equal(result.disposition, 'denied');
    assert.equal(result.actual.action, 'refuse');
    assert.deepEqual(result.estimates, []);
  }
  const low = await new ShadowRouter({ ...f, readGate: () => ({ ...gate, confidence: 0.7 }) }).route(input);
  assert.equal(low.disposition, 'low_confidence');
  assert.deepEqual(low.shadow, low.champion);
  const denied = await new ShadowRouter({ ...f, readGate: () => { throw new Error(); } }).route(input);
  assert.equal(denied.actual.accepted, false);
  const protectedFixture = await reviewedFixture(t, { risk: 'high' });
  const high = await new ShadowRouter({ ...protectedFixture, readGate: context => fixtureGate(context) }).route(input);
  await assert.rejects(new ShadowRouter({ ...f, context: fixtureContext({ tenant_id: 'another' }), readGate: context => fixtureGate(context) }).route(input), /context mismatch/);
  assert.equal(high.disposition, 'risk');
  assert.equal(high.binding, null);
  const router = new ShadowRouter({ ...f, readGate: () => gate });
  for (const patch of [{ conflict: true }, { fresh: false }, { policy_current: false }]) {
    const row = await router.route({ request_id: Object.keys(patch)[0]!, advice: { ...advice, ...patch } });
    assert.equal(row.disposition, 'ineligible');
    assert.equal(row.actual.action, 'refuse');
  }
  let calls = 0;
  await assert.rejects(new ShadowRouter({ ...f, readGate: () => ++calls === 1 ? gate : null }).route(input), /changed/);
  await assert.rejects(router.route({ ...input, approval: true } as never));
});

test('the real hybrid retrieval and evidence fingerprint remain unchanged during advisory routing', async t => {
  const f = await reviewedFixture(t);
  const records: HybridCandidateRecord[] = ['ok', 'stale', 'hidden'].map(id => ({ id, text: 'synthetic',
    anchorFreshness: id === 'stale' ? 'stale' : 'fresh', visibility: id === 'hidden' ? 'hidden' : 'visible',
    eligibility: 'governed', fingerprint: { record_ref: id, content_hash: sha256Hex(id) } }));
  const before = await hybridRecall({ query: 'synthetic' }, { records });
  assert.deepEqual(before.hits.map(row => row.id), ['ok']);
  assert.ok(before.evidenceDigest);
  const router = new ShadowRouter({ ...f, readGate: context => fixtureGate(context, before.evidenceDigest!) });
  const row = await router.route(input);
  assert.equal(row.binding?.evidence_digest, before.evidenceDigest);
  assert.deepEqual(await hybridRecall({ query: 'synthetic' }, { records }), before);
  assert.equal(JSON.stringify(row).includes('synthetic question'), false);
});
