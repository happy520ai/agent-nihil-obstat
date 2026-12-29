import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalJson, sha256Hex } from '../../src/core/canonical.ts';
import { exerciseBriefShadow, verifyShadowArchive, type RepositoryShadowArchive } from '../../scripts/bench/evolution-shadow-run.ts';

const archived: RepositoryShadowArchive = JSON.parse(readFileSync(new URL('../../docs/evidence/m46-shadow.json', import.meta.url), 'utf8'));
const hash = (value: unknown) => sha256Hex(canonicalJson(value));
const assertClose = (actual: number | null, expected: number, label: string): void => {
  assert.ok(actual !== null && Math.abs(actual - expected) <= 1e-12 * Math.max(1, Math.abs(actual), Math.abs(expected)),
    `${label}: ${String(actual)} != ${expected} beyond numeric tolerance`);
};

test('M46 time cuts reproduce all held-out decisions and do not treat one future run as a production win', () => {
  assert.deepEqual(verifyShadowArchive(archived), { verified: true, mode: 'portable-only', report_digest: archived.report_digest });
  const { before, after } = archived.witness;
  assert.deepEqual([before.corpus.local_samples, after.corpus.local_samples], [383, 385]);
  assert.deepEqual(before.layers.map(row => [row.decision.kind, row.samples, row.failures]), [['coverage', 140, 8], ['test', 243, 29]]);
  assert.deepEqual(after.layers.map(row => [row.decision.kind, row.decision.reason, row.forward.scored]),
    [['coverage', 'no_material_improvement', 1], ['test', 'holdout_inconclusive', 1]]);
  for (const [i, row] of after.layers.entries()) {
    assert.equal(row.decision.selected, 'champion');
    assert.notEqual(row.decision.shadow_risk, before.layers[i]!.decision.shadow_risk);
    assert.equal(row.decision.holdout_count, 12);
    assert.equal(row.forward.failures, 0);
    assertClose(row.forward.brier, before.layers[i]!.decision.shadow_risk! ** 2, 'forward brier');
  }
  assert.equal(archived.production_traffic, false);
  assert.equal(archived.provider_usage, null);
  assert.doesNotMatch(JSON.stringify(archived), /unit_root|output_summary|stderr|argv|source_file|\\\\|tenant_id|task_text/);
});

test('recalculating the outer digest cannot turn a changed label, late prediction or backfilled score into a match', () => {
  const patches: ((copy: RepositoryShadowArchive) => void)[] = [
    copy => { copy.series.test[0]![1] = copy.series.test[0]![1] ? 0 : 1; },
    copy => { copy.witness.receipts[0]!.at_ms = Date.parse(copy.witness.run_at); },
    copy => { copy.witness.before.layers[0]!.forward.scored = 1; },
    copy => { copy.witness.after.layers[1]!.forward.brier = 0; },
    copy => { copy.witness.after.layers[1]!.decision.selected = 'adaptive'; },
    copy => { copy.sdk.shadow.evidence_digest = sha256Hex('unrelated'); },
    copy => { copy.production_traffic = true; },
  ];
  for (const patch of patches) {
    const copy = structuredClone(archived);
    patch(copy);
    const { witness_digest: _previous, ...witnessBody } = copy.witness;
    copy.witness.witness_digest = hash(witnessBody);
    const { report_digest: _digest, ...body } = copy;
    copy.report_digest = hash(body);
    assert.throws(() => verifyShadowArchive(copy));
  }
});

test('independent SDK sessions recover only a preflight suggestion, with no customer input or service call', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ano-shadow-sdk-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fresh = await exerciseBriefShadow(root);
  assert.equal(fresh.scope, archived.sdk.scope);
  assert.deepEqual(fresh.tools, archived.sdk.tools);
  assert.deepEqual(fresh.before, archived.sdk.before);
  assert.deepEqual(fresh.restored, archived.sdk.restored);
  assert.equal(fresh.matched_control_responses, 2);
  assert.equal(fresh.shadow.recommendation, 'preflight');
  assert.notEqual(fresh.shadow.evidence_digest, archived.sdk.shadow.evidence_digest);
  assert.ok(fresh.evidence.every(row => row.kind === 'brief' && row.outcome === 'failure' && row.score === null));
});
