import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import {
  DSH_FACT_KEY,
  candidateFromDshDocument,
  probeDshCandidates,
  runDshConflictDemo,
} from '../../scripts/demos/dsh-conflict-demo.ts';

test('DSH document demo treats the later recorded version as superseding history', async () => {
  const result = await runDshConflictDemo(resolve('.'));

  assert.equal(result.demo, 'dsh-document-conflict');
  assert.equal(result.boundary, 'two-explicitly-supported-documents-only');
  assert.deepEqual(result.documents.map((document) => document.path), [
    'docs/evidence/client-unknowns.md',
    'docs/evidence/client-deepseek-harness.md',
  ]);
  assert.deepEqual(result.documents.map((document) => document.date), ['2026-11-22', '2026-11-23']);
  assert.deepEqual(result.documents.map((document) => document.version), [1, 2]);

  const revision = result.revision_case;
  assert.equal(revision.probe.coverage_gate.status, 'SUFFICIENT');
  assert.deepEqual(revision.probe.conflicts, []);
  assert.equal(revision.probe.active_evidence.length, 1);
  assert.equal(revision.probe.active_evidence[0]?.record_ref, 'dsh-doc-2');
  assert.equal(revision.probe.deprecated_tombstones.length, 1);
  assert.equal(revision.probe.deprecated_tombstones[0]?.record_ref, 'dsh-doc-1');
  assert.equal(revision.decision.decision, 'NEEDS_REVIEW');
  assert.equal(revision.decision.reason, 'semantic_support_unknown');
  assert.equal(revision.decision.verifier_status, 'NEEDS_REVIEW');

  const unresolved = result.synthetic_unresolved_conflict_case;
  assert.equal(unresolved.probe.coverage_gate.status, 'INSUFFICIENT');
  assert.deepEqual(unresolved.probe.coverage_gate.unresolved_conflicts, ['conflict-1']);
  assert.deepEqual(unresolved.probe.conflicts[0]?.record_refs, ['dsh-doc-1', 'dsh-doc-2']);
  assert.equal(unresolved.decision.decision, 'REFUSE');
  assert.equal(unresolved.decision.reason, 'unresolved_conflict');
  assert.equal(unresolved.decision.verifier_status, 'BLOCK');
  assert.ok(unresolved.decision.violations.includes('claim_unresolved_conflict'));
  assert.match(unresolved.fixture_note, /Synthetic red-team variant/u);

  const missing = result.missing_evidence_case;
  assert.equal(missing.probe.coverage_gate.status, 'INSUFFICIENT');
  assert.deepEqual(missing.probe.coverage_gate.missing_facts, [DSH_FACT_KEY]);
  assert.deepEqual(missing.probe.conflicts, []);
  assert.equal(missing.decision.decision, 'REFUSE');
  assert.equal(missing.decision.reason, 'missing_evidence');
  assert.equal(missing.decision.verifier_status, 'BLOCK');
  assert.ok(missing.decision.violations.includes('fabricated_missing_fact'));
  assert.ok(missing.decision.violations.includes('current_fact_without_evidence'));
});

test('unresolved-conflict fixture uses same version and distinct content hashes', () => {
  const date1 = '2026-11-22';
  const date2 = '2026-11-23';
  const document1 = {
    path: 'docs/evidence/fixture-one.md', date: date1, task: 'T-1',
    excerpt: 'DSH identity is unknown.', text: '',
  };
  const document2 = {
    path: 'docs/evidence/fixture-two.md', date: date2, task: 'T-2',
    excerpt: 'DSH identity is declared.', text: '',
  };
  const response = probeDshCandidates(resolve('.'), [
    candidateFromDshDocument(document1, 0, 1),
    candidateFromDshDocument(document2, 1, 1),
  ], 'dsh-test-unresolved-conflict');

  assert.equal(response.coverage_gate.status, 'INSUFFICIENT');
  assert.equal(response.conflicts.length, 1);
  assert.equal(response.conflicts[0]?.status, 'unresolved');
  assert.equal(new Set(response.active_evidence.map((item) => item.content_hash)).size, 2);
});
