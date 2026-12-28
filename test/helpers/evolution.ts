import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { canonicalJson, sha256Hex } from '../../src/core/canonical.ts';
import { createEvolutionContext, type EvolutionContextCore } from '../../src/evolution/contracts.ts';
import { LocalEvolutionCandidateRegistry } from '../../src/evolution/candidate-registry.ts';
import { attributeOutcome } from '../../src/evolution/outcome-attribution.ts';
import { BRIEF_LESSON_DIGEST } from '../../src/evolution/weights.ts';

export function fixtureGate(context: ReturnType<typeof fixtureContext>, evidenceDigest = sha256Hex('synthetic-coverage')) {
  return { operation: 'read', authorized: true, freshness: 'fresh', conflict: false, evidence_covered: true, confidence: 1,
    evidence_digest: evidenceDigest, context_digest: context.context_digest, snapshot_digest: context.snapshot_digest } as const;
}

export const fixedTime = '2026-12-28T12:00:00.000Z';
export function fixtureContext(overrides: Partial<EvolutionContextCore> = {}) {
  return createEvolutionContext({ project_id: 'synthetic-project', tenant_id: 'synthetic-tenant', task_id: 'trial',
    run_id: 'trial-run', correlation_id: 'trial-chain', snapshot_digest: sha256Hex('fixture-v1'), task_family: 'brief-recovery',
    model_id: 'fixture-a', risk: 'low', model_version: '1.0.0', policy_version: '1.0.0', schema_version: 'brief-v1',
    tool_version: '1.0.0', ...overrides });
}

export async function reviewedFixture(t: TestContext, overrides: Partial<EvolutionContextCore> = {}, claim = BRIEF_LESSON_DIGEST) {
  const root = mkdtempSync(join(tmpdir(), 'ano-evo-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const context = fixtureContext(overrides);
  const { project_id, tenant_id, task_id, context_digest } = context;
  let time = Date.parse(fixedTime);
  const now = () => new Date(time).toISOString();
  const candidate_id = 'brief-lesson';
  const evidence = ['schema', 'intent'].map(key => {
    const proof = { key, claim, context_digest };
    const evidence_ref = { evidence_id: `id-${key}`, evidence_digest: sha256Hex(canonicalJson(proof)), verifier_id: `oracle-${key}`,
      mature_at: fixedTime, expires_at: '2026-12-29T12:00:00.000Z' };
    return attributeOutcome({ observation: { candidate_id, context_digest, observation_id: `obs-${key}`, recorded_at: fixedTime,
      event_kind: 'tool_succeeded', source_ref: { source_id: `source-${key}`, source_digest: sha256Hex(key) } },
      proposed_label: 'verified_success', evidence_ref, now: now() }, ref => ref.evidence_digest === sha256Hex(canonicalJson(proof)));
  });
  const registry = LocalEvolutionCandidateRegistry.open(root, project_id, tenant_id, { context, now,
    verifyAttribution: row => evidence.some(item => canonicalJson(item) === canonicalJson(row)),
    verifyTransitionReviewer: reviewer => reviewer === 'fixture-review' });
  await registry.propose({ candidate_id, scope: { project_id, tenant_id, task_id, context_digest },
    claim_digest: claim, recorded_at: now(), source_attributions: evidence });
  const base = { candidate_id, reviewer_id: 'fixture-review', evidence };
  await registry.transition({ ...base, event_id: 'check', from: 'candidate', to: 'validated', recorded_at: now() });
  await registry.transition({ ...base, event_id: 'confirm', from: 'validated', to: 'confirmed', recorded_at: now() });
  return { root, registry, context, evidence, now, candidate_id, advance: (ms: number) => { time += ms; },
    quarantine: () => registry.transition({ ...base, event_id: 'isolate', from: 'confirmed', to: 'quarantined', recorded_at: now() }) };
}
