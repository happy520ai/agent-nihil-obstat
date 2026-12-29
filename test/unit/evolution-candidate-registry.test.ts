import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { applyEventToDb, initViews } from '../../src/ledger/views.ts';
import { resolveMemoryFact } from '../../src/memory/state.ts';
import { createEvolutionContext, type EvolutionContextCore } from '../../src/evolution/contracts.ts';
import { attributeOutcome, type OutcomeAttribution } from '../../src/evolution/outcome-attribution.ts';
import {
  CandidateRegistryError,
  LocalEvolutionCandidateRegistry,
  type CandidateAttribution,
} from '../../src/evolution/candidate-registry.ts';

const NOW = '2026-12-27T12:00:00.000Z';
const CONTEXT_CORE: EvolutionContextCore = {
  project_id: 'candidate-project',
  tenant_id: 'candidate-tenant',
  task_id: 'task-family',
  run_id: 'run-1',
  correlation_id: 'corr-1',
  snapshot_digest: 'a'.repeat(64),
  task_family: 'candidate-test',
  risk: 'low',
  model_id: 'fixture-model',
  model_version: '1.0.0',
  tool_version: '1.0.0',
  schema_version: '1.0.0',
  policy_version: '1.0.0',
};
const CORE = CONTEXT_CORE;
const CONTEXT = createEvolutionContext(CONTEXT_CORE);
const SCOPE = {
  project_id: CORE.project_id,
  tenant_id: CORE.tenant_id,
  task_id: CORE.task_id,
  context_digest: CONTEXT.context_digest,
};
const SOURCE_DIGEST: Record<string, string> = {
  'source-1': 'a'.repeat(64),
  'source-2': 'b'.repeat(64),
  'source-3': 'c'.repeat(64),
  'source-failure': 'd'.repeat(64),
  'source-unknown': 'e'.repeat(64),
};
const EVIDENCE_DIGEST: Record<string, string> = {
  'evidence-1': '1'.repeat(64),
  'evidence-2': '2'.repeat(64),
  'evidence-3': '3'.repeat(64),
  'evidence-failure': '4'.repeat(64),
  'evidence-unknown': '5'.repeat(64),
};

function evidenceRef(evidenceId: string, verifier: string, matureAt = '2026-12-27T11:00:00.000Z', expiresAt = '2026-12-27T13:00:00.000Z') {
  return {
    evidence_id: evidenceId,
    evidence_digest: EVIDENCE_DIGEST[evidenceId] ?? 'f'.repeat(64),
    verifier_id: verifier,
    mature_at: matureAt,
    expires_at: expiresAt,
  };
}

function rawAttribution(
  source: string,
  evidenceId: string,
  verifier: string,
  label: 'verified_success' | 'verified_failure' | 'unknown' = 'verified_success',
  eventKind: 'tool_succeeded' | 'tool_failed' | 'tool_refused' | 'gate_result' | 'task_state' = 'gate_result',
  at = NOW,
): OutcomeAttribution {
  return attributeOutcome({
    observation: {
      observation_id: `observation-${source}-${evidenceId}`,
      context_digest: CONTEXT.context_digest,
      candidate_id: 'candidate-1',
      recorded_at: at,
      event_kind: eventKind,
      source_ref: { source_id: source, source_digest: SOURCE_DIGEST[source] ?? 'f'.repeat(64) },
    },
    proposed_label: label,
    evidence_ref: label === 'unknown' ? undefined : evidenceRef(evidenceId, verifier),
    now: at,
  }, () => true);
}

function attribution(
  source: string,
  evidenceId: string,
  verifier: string,
  label: 'verified_success' | 'verified_failure' | 'unknown' = 'verified_success',
  eventKind: 'tool_succeeded' | 'tool_failed' | 'tool_refused' | 'gate_result' | 'task_state' = 'gate_result',
  at = NOW,
): CandidateAttribution {
  return {
    ...rawAttribution(source, evidenceId, verifier, label, eventKind, at),
    event_kind: eventKind,
  };
}

function options(overrides: { context?: typeof CONTEXT; minimumIndependentSources?: number; verifyAttribution?: (() => boolean) | null; verifyTransitionReviewer?: ((reviewerId: string) => boolean) | null; now?: () => string } = {}) {
  const result = {
    context: overrides.context ?? CONTEXT,
    minimumIndependentSources: overrides.minimumIndependentSources ?? 2,
    verifyTransitionReviewer: overrides.verifyTransitionReviewer ?? ((reviewerId: string) => reviewerId.startsWith('reviewer-')),
    now: overrides.now ?? (() => NOW),
  };
  const verifyAttribution = overrides.verifyAttribution === null ? undefined : overrides.verifyAttribution ?? (() => true);
  return verifyAttribution === undefined ? result : { ...result, verifyAttribution };
}

async function withRegistry(run: (registry: LocalEvolutionCandidateRegistry) => Promise<void>, registryOptions = options()): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'ano-candidate-registry-'));
  try {
    await run(LocalEvolutionCandidateRegistry.open(root, CORE.project_id, CORE.tenant_id, registryOptions));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function goodEvidence(): CandidateAttribution[] {
  return [
    attribution('source-1', 'evidence-1', 'verifier-1'),
    attribution('source-2', 'evidence-2', 'verifier-2'),
  ];
}

test('a confirmed claim is revalidated after reopen, including revocation, time and trusted review', async () => {
  await withRegistry(async registry => {
    const candidate_id = 'candidate-1';
    const evidence = goodEvidence();
    const p = await registry.propose({ candidate_id, scope: SCOPE, claim_digest: 'b'.repeat(64), source_attributions: evidence, recorded_at: NOW });
    const validate = { event_id: 'ev-validate', candidate_id, from: 'candidate', to: 'validated', evidence, reviewer_id: 'reviewer-1', recorded_at: NOW } as const;
    await registry.transition(validate);
    assert.equal((await registry.transition(validate)).status, 'duplicate');
    await assert.rejects(registry.transition({ ...validate, reviewer_id: 'reviewer-other' }), /CONFLICT/);
    assert.equal(await registry.confirmed(candidate_id), undefined);
    const confirm = { ...validate, event_id: 'ev-confirm', from: 'validated' as const, to: 'confirmed' as const };
    await assert.rejects(registry.transition({ ...confirm, evidence: [] }));
    await assert.rejects(registry.transition({ ...confirm, recorded_at: '2026-12-27T11:59:00Z' }), /INVALID/);
    await assert.rejects(registry.transition({ ...confirm, recorded_at: '2026-12-27T12:30:00Z' }), /INVALID/);
    await assert.rejects(registry.transition({ ...confirm, reviewer_id: 'unknown' }), /INSUFFICIENT/);
    const third = attribution('source-3', 'evidence-3', 'verifier-3');
    const result = await registry.transition({ ...confirm, evidence: [third, third] });
    assert.equal(result.candidate.unique_verified_sources, 3);
    const open = (overrides: Parameters<typeof options>[0]) => LocalEvolutionCandidateRegistry.open(registry.root, CORE.project_id, CORE.tenant_id, options(overrides));
    assert.equal((await open({}).confirmed(candidate_id))?.head_digest, result.candidate.head_digest);
    for (const overrides of [{ verifyAttribution: () => false }, { verifyTransitionReviewer: () => { throw new Error(); } },
      { now: () => '2026-12-27T13:00:00.000Z' }]) assert.equal(await open(overrides).confirmed(candidate_id), undefined);
    assert.equal((await registry.get(candidate_id, { mode: 'historical', as_of: NOW }))?.verified_successes, 3);
    const revision = { candidate_id, scope: SCOPE, claim_digest: 'a'.repeat(64), source_attributions: [third], recorded_at: NOW, version: 2 };
    await assert.rejects(registry.propose(revision), /CONFLICT/);
    await assert.rejects(registry.propose({ ...revision, supersedes: p.event_id, context_version: 'wrong' }), /SCOPE_MISMATCH/);
    await assert.rejects(registry.propose({ ...revision, supersedes: p.event_id, effective_to: NOW }), /INVALID/);
    await registry.propose({ ...revision, supersedes: p.event_id, effective_to: '2026-12-27T12:10:00Z' });
    const expired = open({ now: () => '2026-12-27T12:11:00Z' });
    assert.equal(await expired.get(candidate_id), undefined, 'like current memory head, expiry never revives a superseded version');
    assert.equal((await expired.get(candidate_id, { mode: 'historical', as_of: NOW }))?.version, 2);
    assert.equal((await registry.history(candidate_id)).length, 4);
  });
});

test('one proof, a second label, or reissued IDs cannot increase candidate support', async () => {
  await withRegistry(async registry => {
    const first = goodEvidence()[0]!;
    const propose = (rows: CandidateAttribution[]) => registry.propose({ candidate_id: 'candidate-1', scope: SCOPE,
      claim_digest: 'c'.repeat(64), source_attributions: rows, recorded_at: NOW });
    const other = rawAttribution('source-2', 'evidence-2', 'verifier-2');
    await assert.rejects(propose([first, { ...other, source_ref: { ...other.source_ref, source_id: 'raw prose' } }]));
    await assert.rejects(propose([first, attribution('source-1', 'evidence-3', 'verifier-3')]), /CONFLICT/);
    await assert.rejects(propose([first, attribution('source-2', 'evidence-1', 'verifier-2')]), /CONFLICT/);
    await assert.rejects(propose([first, attribution('source-1', 'evidence-1', 'verifier-1', 'verified_failure')]), /CONFLICT/);
    const request = { event_id: 'ev-review', candidate_id: 'candidate-1', from: 'candidate', to: 'validated', evidence: [first], reviewer_id: 'reviewer-1', recorded_at: NOW } as const;
    await assert.rejects(registry.transition({ ...request, evidence: [first] }), /CANDIDATE_MISSING/);
    assert.equal((await propose([first, first])).candidate.verified_successes, 1);
    await assert.rejects(registry.transition({ ...request, evidence: [first, first] }), /INSUFFICIENT/);
    await assert.rejects(registry.transition({ ...request, evidence: [attribution('source-failure', 'evidence-failure', 'verifier-failure', 'verified_failure')] }), /INSUFFICIENT/);
    await registry.transition({ ...request, to: 'quarantined', evidence: [first] });
    assert.equal((await registry.get(request.candidate_id))?.state, 'quarantined');
    assert.equal((await registry.history(request.candidate_id)).length, 2);
  });
});

test('candidate and governed-memory validity windows agree without sharing a trusted record', async () => {
  await withRegistry(async registry => {
    const db = new DatabaseSync(':memory:');
    try {
      initViews(db);
      const until = '2026-12-27T12:01:00Z';
      const key = 'local.synthetic.scope';
      await registry.propose({ candidate_id: 'candidate-1', scope: SCOPE, claim_digest: 'a'.repeat(64),
        recorded_at: NOW, effective_to: until, source_attributions: goodEvidence() });
      assert.equal(resolveMemoryFact(db, key).found, false);
      applyEventToDb(db, { id: '01J00000000000000000000001', actor: 'fixture', kind: 'memory.revised',
        prev_hash: '0'.repeat(64), hlc: { physical: Date.parse(NOW), logical: 0, actor: 'fixture' }, idem_key: 'm45:temporal',
        payload: { intent: 'revise', fact_key: key, record: { text: 'synthetic', kind: 'decision' }, supersedes: [],
          reason: 'isolated comparison', effective_from: NOW, effective_to: until } }, 'synthetic');
      for (const now of [NOW, until, '2026-12-27T12:01:00.001Z']) {
        const view = LocalEvolutionCandidateRegistry.open(registry.root, CORE.project_id, CORE.tenant_id, options({ now: () => now }));
        assert.equal(Boolean(await view.get('candidate-1')), resolveMemoryFact(db, key, { now }).found);
      }
    } finally { db.close(); }
  });
});

test('open validates trusted context, fixes the clock and isolates journals by full scope', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ano-candidate-registry-context-'));
  try {
    assert.throws(() => LocalEvolutionCandidateRegistry.open(root, CORE.project_id, CORE.tenant_id, options({ context: { ...CONTEXT, context_digest: 'b'.repeat(64) } })), /\[INVALID\]/u);
    assert.throws(() => LocalEvolutionCandidateRegistry.open(root, CORE.project_id, 'tenant-other', options()), /\[SCOPE_MISMATCH\]/u);
    const otherContext = createEvolutionContext({ ...CONTEXT_CORE, task_id: 'task-other' });
    const first = LocalEvolutionCandidateRegistry.open(root, CORE.project_id, CORE.tenant_id, options());
    const second = LocalEvolutionCandidateRegistry.open(root, CORE.project_id, CORE.tenant_id, options({ context: otherContext }));
    assert.notEqual(first.journalPath, second.journalPath);
    assert.notEqual(first.lockPath, second.lockPath);
    await first.propose({ candidate_id: 'candidate-1', scope: SCOPE, claim_digest: '1'.repeat(64), source_attributions: [attribution('source-1', 'evidence-1', 'verifier-1')], recorded_at: NOW });
    await assert.rejects(() => first.propose({ candidate_id: 'same-id', scope: { ...SCOPE, task_id: 'task-other' }, claim_digest: '2'.repeat(64), source_attributions: [attribution('source-1', 'evidence-1', 'verifier-1')], recorded_at: NOW }), /SCOPE_MISMATCH/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('proposal is append-only, event-kind aware, digest-only and exact replay is duplicate', async () => {
  await withRegistry(async registry => {
    const sources = goodEvidence();
    const first = await registry.propose({ candidate_id: 'candidate-1', scope: SCOPE, claim_digest: 'c'.repeat(64), source_attributions: sources, recorded_at: NOW });
    assert.equal(first.status, 'stored');
    assert.equal(first.candidate.state, 'candidate');
    assert.equal(first.candidate.verified_successes, 2);
    assert.equal(first.candidate.revision, 1);
    assert.equal(first.candidate.context_version, CONTEXT.schema_version);
    assert.equal((await registry.history('candidate-1')).length, 1);
    const duplicate = await registry.propose({ candidate_id: 'candidate-1', scope: SCOPE, claim_digest: 'c'.repeat(64), source_attributions: sources, recorded_at: NOW });
    assert.equal(duplicate.status, 'duplicate');
    assert.equal((await registry.replay()).length, 1);
    const journal = readFileSync(registry.journalPath, 'utf8');
    assert.equal(journal.includes('claim prose'), false);
    assert.equal(journal.includes('raw_output'), false);
    assert.equal(journal.includes('event_kind'), true);
    assert.equal(Object.isFrozen((await registry.history('candidate-1'))[0]), true);
  });
});

test('promotion requires trusted attribution, independent review and unique source/evidence/verifier support', async () => {
  await withRegistry(async registry => {
    const sources = goodEvidence();
    await registry.propose({ candidate_id: 'candidate-1', scope: SCOPE, claim_digest: 'c'.repeat(64), source_attributions: sources, recorded_at: NOW });
    const validated = await registry.transition({ event_id: 'transition-validate-1', candidate_id: 'candidate-1', from: 'candidate', to: 'validated', evidence: sources, reviewer_id: 'reviewer-1', recorded_at: NOW });
    assert.equal(validated.candidate.state, 'validated');
    assert.equal(validated.candidate.verified_successes, 2);
    const confirmed = await registry.transition({ event_id: 'transition-confirm-1', candidate_id: 'candidate-1', from: 'validated', to: 'confirmed', evidence: sources, reviewer_id: 'reviewer-2', recorded_at: NOW });
    assert.equal(confirmed.candidate.state, 'confirmed');
    assert.equal(confirmed.candidate.verified_successes, 2, 'replayed evidence must not accumulate');
    assert.equal((await registry.history('candidate-1')).length, 3);
  });

  await withRegistry(async registry => {
    const sources = goodEvidence();
    await registry.propose({ candidate_id: 'candidate-1', scope: SCOPE, claim_digest: 'c'.repeat(64), source_attributions: sources, recorded_at: NOW });
    await assert.rejects(() => registry.transition({ event_id: 'self-review', candidate_id: 'candidate-1', from: 'candidate', to: 'validated', evidence: sources, reviewer_id: 'candidate-1', recorded_at: NOW }), /INSUFFICIENT_EVIDENCE/);
    await assert.rejects(() => registry.transition({ event_id: 'verifier-review', candidate_id: 'candidate-1', from: 'candidate', to: 'validated', evidence: sources, reviewer_id: 'verifier-1', recorded_at: NOW }), /INSUFFICIENT_EVIDENCE/);
  });

  await withRegistry(async (registry) => {
    await registry.propose({ candidate_id: 'candidate-1', scope: SCOPE, claim_digest: 'c'.repeat(64), source_attributions: goodEvidence(), recorded_at: NOW });
    await assert.rejects(() => registry.transition({ event_id: 'not-authorized', candidate_id: 'candidate-1', from: 'candidate', to: 'validated', evidence: goodEvidence(), reviewer_id: 'reviewer-1', recorded_at: NOW }), /INSUFFICIENT_EVIDENCE/);
  }, options({ verifyAttribution: null }));
});

test('unknown, failure, immature and expired evidence fail closed; contradiction and withdrawal remain audited', async () => {
  await withRegistry(async registry => {
    const unknown = attribution('source-unknown', 'evidence-unknown', 'verifier-unknown', 'unknown');
    await registry.propose({ candidate_id: 'candidate-1', scope: SCOPE, claim_digest: 'c'.repeat(64), source_attributions: [unknown], recorded_at: NOW });
    await assert.rejects(() => registry.transition({ event_id: 'bad-unknown', candidate_id: 'candidate-1', from: 'candidate', to: 'validated', evidence: [unknown], reviewer_id: 'reviewer-1', recorded_at: NOW }), /INSUFFICIENT_EVIDENCE/);
  });

  await withRegistry(async registry => {
    const staleAttribution = attribution('source-1', 'evidence-1', 'verifier-1', 'verified_success', 'gate_result', NOW);
    const staleRegistry = LocalEvolutionCandidateRegistry.open(registry.root, CORE.project_id, CORE.tenant_id, options({ now: () => '2026-12-27T14:00:00.000Z' }));
    await staleRegistry.propose({ candidate_id: 'candidate-1', scope: SCOPE, claim_digest: 'c'.repeat(64), source_attributions: [staleAttribution], recorded_at: NOW });
    await assert.rejects(() => staleRegistry.transition({ event_id: 'bad-stale', candidate_id: 'candidate-1', from: 'candidate', to: 'validated', evidence: [staleAttribution], reviewer_id: 'reviewer-1', recorded_at: NOW }), /INSUFFICIENT_EVIDENCE/);
  });

  await withRegistry(async registry => {
    const good = goodEvidence();
    await registry.propose({ candidate_id: 'candidate-1', scope: SCOPE, claim_digest: 'c'.repeat(64), source_attributions: good, recorded_at: NOW });
    await registry.transition({ event_id: 'transition-validate-1', candidate_id: 'candidate-1', from: 'candidate', to: 'validated', evidence: good, reviewer_id: 'reviewer-1', recorded_at: NOW });
    await registry.transition({ event_id: 'transition-confirm-1', candidate_id: 'candidate-1', from: 'validated', to: 'confirmed', evidence: good, reviewer_id: 'reviewer-2', recorded_at: NOW });
    const failure = attribution('source-failure', 'evidence-failure', 'verifier-failure', 'verified_failure', 'tool_failed');
    await assert.rejects(() => registry.transition({ event_id: 'bad-confirm', candidate_id: 'candidate-1', from: 'confirmed', to: 'confirmed', evidence: [failure, ...good], reviewer_id: 'reviewer-3', recorded_at: NOW }), /TRANSITION_INVALID/);
    const contradicted = await registry.transition({ event_id: 'transition-contradict', candidate_id: 'candidate-1', from: 'confirmed', to: 'contradicted', evidence: [failure], reviewer_id: 'reviewer-3', recorded_at: NOW });
    assert.equal(contradicted.candidate.state, 'contradicted');
    const retired = await registry.transition({ event_id: 'transition-retire', candidate_id: 'candidate-1', from: 'contradicted', to: 'retired', evidence: [failure], reviewer_id: 'reviewer-4', recorded_at: NOW });
    assert.equal(retired.candidate.state, 'retired');
    await assert.rejects(() => registry.transition({ event_id: 'after-retire', candidate_id: 'candidate-1', from: 'retired', to: 'validated', evidence: good, reviewer_id: 'reviewer-5', recorded_at: NOW }), /TRANSITION_INVALID/);
    assert.equal((await registry.history('candidate-1')).length, 5);
  });
});

test('linear revisions supersede without mutating history and support historical as-of reads', async () => {
  await withRegistry(async registry => {
    const firstAt = '2026-12-27T11:30:00.000Z';
    const validatedAt = '2026-12-27T11:35:00.000Z';
    const secondAt = '2026-12-27T11:45:00.000Z';
    const firstSources = goodEvidence().map(item => ({ ...item, recorded_at: firstAt, attributed_at: firstAt }));
    const first = await registry.propose({ candidate_id: 'candidate-1', scope: SCOPE, claim_digest: 'c'.repeat(64), source_attributions: firstSources, recorded_at: firstAt });
    await registry.transition({ event_id: 'transition-validate-1', candidate_id: 'candidate-1', from: 'candidate', to: 'validated', evidence: firstSources, reviewer_id: 'reviewer-1', recorded_at: validatedAt });
    const secondSources = goodEvidence().map(item => ({ ...item, recorded_at: secondAt, attributed_at: secondAt }));
    const revised = await registry.propose({ candidate_id: 'candidate-1', scope: SCOPE, claim_digest: 'd'.repeat(64), source_attributions: secondSources, recorded_at: secondAt, version: 2, supersedes: first.event_id, context_version: CONTEXT.schema_version, effective_from: secondAt, effective_to: null });
    assert.equal(revised.candidate.version, 2);
    assert.equal(revised.candidate.state, 'candidate');
    const historical = await registry.get('candidate-1', { mode: 'historical', as_of: '2026-12-27T11:40:00.000Z' });
    assert.equal(historical?.revision, 1);
    assert.equal(historical?.state, 'validated');
    const current = await registry.get('candidate-1');
    assert.equal(current?.revision, 2);
    assert.equal(current?.state, 'candidate');
    assert.equal((await registry.history('candidate-1')).length, 3);
    await assert.rejects(() => registry.get('candidate-1', { mode: 'historical' }), /INVALID/);
  });
});

test('same event identity cannot be reused with conflicting content and replay fails closed on tampering', async () => {
  await withRegistry(async registry => {
    const good = goodEvidence();
    await registry.propose({ candidate_id: 'candidate-1', scope: SCOPE, claim_digest: 'c'.repeat(64), source_attributions: good, recorded_at: NOW });
    const before = readFileSync(registry.journalPath, 'utf8');
    await assert.rejects(() => registry.propose({ candidate_id: 'candidate-1', scope: SCOPE, claim_digest: 'c'.repeat(64), source_attributions: [attribution('source-3', 'evidence-3', 'verifier-3')], recorded_at: NOW }), /CONFLICT/);
    assert.equal(readFileSync(registry.journalPath, 'utf8'), before);
    writeFileSync(registry.journalPath, before.replace('candidate.proposed', 'candidate.tampered'), 'utf8');
    await assert.rejects(registry.replay(), /JOURNAL_INTEGRITY/);
  });
});

test('event_kind and scope are strict, and a task-state label never becomes promotion evidence', async () => {
  await withRegistry(async registry => {
    const taskState = attribution('source-1', 'evidence-1', 'verifier-1', 'verified_success', 'task_state');
    assert.equal(taskState.label, 'unknown');
    await registry.propose({ candidate_id: 'candidate-1', scope: SCOPE, claim_digest: 'c'.repeat(64), source_attributions: [taskState], recorded_at: NOW });
    await assert.rejects(() => registry.transition({ event_id: 'task-state-promotion', candidate_id: 'candidate-1', from: 'candidate', to: 'validated', evidence: [taskState], reviewer_id: 'reviewer-1', recorded_at: NOW }), /INSUFFICIENT_EVIDENCE/);
    const otherContext = createEvolutionContext({ ...CONTEXT_CORE, tenant_id: 'tenant-other' });
    const foreignBase = attributeOutcome({
      observation: {
        observation_id: 'observation-foreign',
        context_digest: otherContext.context_digest,
        candidate_id: 'candidate-foreign',
        recorded_at: NOW,
        event_kind: 'gate_result',
        source_ref: { source_id: 'source-1', source_digest: SOURCE_DIGEST['source-1'] },
      },
      proposed_label: 'verified_success',
      evidence_ref: evidenceRef('evidence-1', 'verifier-1'),
      now: NOW,
    }, () => true);
    const foreign = { ...foreignBase, event_kind: 'gate_result' as const };
    await assert.rejects(() => registry.propose({ candidate_id: 'candidate-foreign', scope: SCOPE, claim_digest: 'f'.repeat(64), source_attributions: [foreign], recorded_at: NOW }), /SCOPE_MISMATCH/);
  });
});
