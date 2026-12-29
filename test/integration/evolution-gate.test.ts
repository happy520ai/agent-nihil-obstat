import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalJson, sha256Hex } from '../../src/core/canonical.ts';
import { createEvolutionContext } from '../../src/evolution/contracts.ts';
import { LocalObservationRecorder } from '../../src/evolution/observation-recorder.ts';
import { attributeBoundOutcome } from '../../src/evolution/outcome-attribution.ts';
import { verifyTask } from '../../src/gate/verify.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
import { replayLedger } from '../../src/ledger/replay.ts';
import { GraphStore } from '../../src/structure/store.ts';

// This test executes real node:test cases. Neither a proposed label nor an
// observation is a substitute for the original recorded Gate evidence.
test('a later successful Gate cannot give credit to the earlier failed execution', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ano-evolution-gate-'));
  let closeLedger: (() => void) | undefined;
  let closeGraph: (() => void) | undefined;
  t.after(() => {
    closeGraph?.();
    closeLedger?.();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  execFileSync('git', ['init', '-q', root]);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'evolution-fixture', private: true, type: 'module' }));
  mkdirSync(join(root, 'test'));
  const path = 'test/recovery.test.ts';
  const context = createEvolutionContext({ project_id: 'isolated', tenant_id: 'synthetic', task_id: 'local-gate',
    run_id: 'run-local', correlation_id: 'gate-sequence', snapshot_digest: sha256Hex('local-gate-sequence'),
    task_family: 'brief-recovery', risk: 'low', model_id: 'fixture-a', model_version: '1.0.0',
    policy_version: '1.0.0', schema_version: 'brief-v1', tool_version: '1.0.0' });
  const { project_id, tenant_id, task_id, run_id, correlation_id, snapshot_digest, context_digest } = context;
  const scope = { project_id, tenant_id, task_id, run_id, correlation_id, snapshot_digest, context_digest };
  const recorder = LocalObservationRecorder.open(root);
  const ledger = await Ledger.open(root, { observationRecorder: recorder, observationProjectId: project_id,
    observationTenantId: tenant_id, observationContextProvider: () => context });
  closeLedger = () => ledger.close();
  const graph = await GraphStore.open(root);
  closeGraph = () => graph.close();
  await ledger.createTask(task_id, [path]);
  await ledger.updateTask(task_id, { status: 'in_progress' });
  for (const passing of [false, true]) {
    const bytes = `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('fixture', () => assert.equal(${passing}, true));\n`;
    writeFileSync(join(root, path), bytes);
    await ledger.updateTask(task_id, { ownedFiles: [{ path, sha256: sha256Hex(bytes) }] });
    const verdict = await verifyTask(root, task_id, { argv: [process.execPath, '--test', path], testFiles: [path] }, { ledger, graph });
    assert.equal(verdict.status, passing ? 'done' : 'blocked', JSON.stringify(verdict.reasons));
  }
  const observed = (await recorder.replay()).map(row => row.observation).filter(row => row.event_kind === 'gate_result');
  assert.equal(observed.length, 2);
  const events = replayLedger(ledger.ledgerDir).entries.map(entry => entry.event).filter(event => event.kind === 'verify.finished');
  const proofs = events.map(event => ledger.getEvidence(String(event.payload.evidence_id))!);
  assert.deepEqual(proofs.map(row => row.evidence.ok), [false, true]);
  const candidate_id = 'lesson';
  const now = new Date().toISOString();
  const bind = (sourceIndex: number, proofIndex: number) => {
    const observation = observed[sourceIndex]!;
    const proof = proofs[proofIndex]!;
    return attributeBoundOutcome({ context, observation, candidate_id, signal: {
      scope, candidate_id, source_kind: 'gate', source_ref: observation.source_ref, step_count: 1,
      proposed_label: proof.evidence.ok ? 'verified_success' : 'verified_failure',
      evidence_ref: { evidence_id: proof.id, evidence_digest: sha256Hex(canonicalJson(proof)), verifier_id: 'fixture-gate',
        mature_at: now, expires_at: new Date(Date.parse(now) + 60_000).toISOString() },
    } }, (ref, claim) => {
      const event = events.find(row => row.id === claim.source_ref.source_id);
      const stored = ledger.getEvidence(ref.evidence_id);
      return stored?.taskId === task_id && event?.payload.evidence_id === stored.id
        && sha256Hex(canonicalJson(stored)) === ref.evidence_digest && (claim.outcome_label === 'verified_success') === stored.evidence.ok;
    }, now);
  };
  assert.equal(bind(0, 0).label, 'verified_failure');
  assert.equal(bind(0, 1).label, 'unknown');
  assert.equal(bind(1, 1).label, 'verified_success');
  assert.equal(ledger.listEvidence(task_id).length, 2);
  assert.equal(ledger.getTask(task_id)?.status, 'done');
});
