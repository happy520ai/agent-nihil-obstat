import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { compileContextPacket } from '../../src/context/context-compiler.ts';
import {
  decidePromotion,
  normalizeExecutionBinding,
  validateEvidenceCandidate,
} from '../../src/memory/evidence-candidate.ts';
import {
  activationInvalidationBlockers,
  assertDagActivationUsable,
  decideDagActivation,
  evaluateDagActivationInput,
  type DagActivationInput,
} from '../../src/orchestration/dag-activation.ts';

/**
 * M28 red-team regressions: the five confirmed fail-closed boundary defects
 * (packet digest provenance binding, evidence entry path/key strictness,
 * conflicts-without-peers fail-open, activation host/budget blindness).
 * Each test below failed against the pre-fix source.
 */

const NOW = '2026-12-06T00:00:00.000Z';
const sha = (value: string): string => createHash('sha256').update(value).digest('hex');

// ---------------------------------------------------------------------------
// D1: the context packet digest must bind per-item provenance
// ---------------------------------------------------------------------------

function packetWith(file: string, reason?: string): ReturnType<typeof compileContextPacket> {
  return compileContextPacket({
    projectId: 'proj-a',
    taskId: 'T-217',
    now: NOW,
    scopeFiles: [file],
    sources: [{
      id: 's-1',
      projectId: 'proj-a',
      kind: 'fact',
      file,
      text: 'same text',
      recordedAt: '2026-12-01T00:00:00.000Z',
      ...(reason === undefined ? {} : { expiresAt: '2026-11-01T00:00:00.000Z' }),
    }],
  });
}

test('D1a the packet digest changes when only the selected item file differs', () => {
  const a = packetWith('src/a.ts');
  const b = packetWith('src/b.ts');
  assert.equal(a.items.length, 1);
  assert.equal(b.items.length, 1);
  assert.notEqual(a.digest, b.digest, 'swapping an item provenance file must change the digest');
});

test('D1b the packet digest changes when only the freshness reason differs', () => {
  const fresh = packetWith('src/a.ts');
  const stale = packetWith('src/a.ts', 'expired');
  assert.equal(fresh.items[0]!.freshness, 'fresh');
  assert.equal(stale.items[0]!.freshness, 'stale');
  assert.notEqual(fresh.digest, stale.digest, 'a stale reason must be digest-bound');
});

test('D1c the packet digest changes when only item truncation differs', () => {
  const short = compileContextPacket({
    projectId: 'p', taskId: 't', now: NOW, scopeFiles: ['src/f.ts'],
    sources: [{ id: 's', projectId: 'p', kind: 'fact', file: 'src/f.ts', text: 'x'.repeat(100), recordedAt: '2026-12-01T00:00:00.000Z' }],
    limits: { maxCharsPerItem: 10 },
  });
  const full = compileContextPacket({
    projectId: 'p', taskId: 't', now: NOW, scopeFiles: ['src/f.ts'],
    sources: [{ id: 's', projectId: 'p', kind: 'fact', file: 'src/f.ts', text: 'short', recordedAt: '2026-12-01T00:00:00.000Z' }],
    limits: { maxCharsPerItem: 10 },
  });
  assert.equal(short.items[0]!.textTruncated, true);
  assert.equal(full.items[0]!.textTruncated, undefined);
  assert.notEqual(short.digest, full.digest, 'truncation state must be digest-bound');
});

// ---------------------------------------------------------------------------
// D2/D3: evidence entries from untrusted sets are strictly shape-guarded
// ---------------------------------------------------------------------------

const binding = normalizeExecutionBinding({
  executionId: 'exec-1',
  sourceSha256: sha('s'),
  artifactSha256: sha('a'),
  at: NOW,
});

function candidate(): ReturnType<typeof validateEvidenceCandidate> {
  return validateEvidenceCandidate({
    text: 't', scope: 'scope-1', applicability: 'a', evidenceIds: ['ev-1'],
    verifier: { id: 'verifier-1', execution: binding },
  });
}

function rawEntry(overrides: Record<string, unknown>): unknown {
  return {
    id: 'ev-1', projectScope: 'scope-1', file: 'src/x.ts', payload: 'p',
    digest: sha('p'), observedAt: NOW, execution: binding, ...overrides,
  };
}

test('D2 decidePromotion refuses evidence entries with escaping file paths', () => {
  for (const badFile of ['/etc/passwd', '../../escape.ts', 'C:\\win\\x.ts', 'a/../../b.ts']) {
    assert.throws(
      () => decidePromotion(candidate(), [rawEntry({ file: badFile })], { reviewerId: 'reviewer-1' }, { now: NOW }),
      (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'EVIDENCE_INVALID',
      `escaping file ${JSON.stringify(badFile)} must never reach a promotion decision`,
    );
  }
});

test('D3 decidePromotion refuses evidence entries carrying unknown fields', () => {
  assert.throws(
    () => decidePromotion(candidate(), [rawEntry({ attacker: 'field' })], { reviewerId: 'reviewer-1' }, { now: NOW }),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'EVIDENCE_INVALID',
    'unknown fields must be refused, never ignored',
  );
});

// ---------------------------------------------------------------------------
// D4: declared conflicts fail closed without a peer set
// ---------------------------------------------------------------------------

test('D4a a declared conflict refuses promotion when no peers are supplied', () => {
  const conflicting = validateEvidenceCandidate({
    text: 't2', scope: 'scope-1', applicability: 'a', evidenceIds: ['ev-1'],
    verifier: { id: 'verifier-1', execution: binding },
    conflictsWith: ['some-peer'],
  });
  const decision = decidePromotion(conflicting, [rawEntry({})], { reviewerId: 'reviewer-1' }, { now: NOW });
  assert.equal(decision.promote, false);
  assert.equal(decision.promote === false ? decision.code : null, 'EVIDENCE_CONFLICT', 'omitting peers must fail closed');
});

test('D4b the same candidate promotes when peers are supplied and none conflict', () => {
  const conflicting = validateEvidenceCandidate({
    text: 't2', scope: 'scope-1', applicability: 'a', evidenceIds: ['ev-1'],
    verifier: { id: 'verifier-1', execution: binding },
    conflictsWith: ['some-peer'],
  });
  const peer = validateEvidenceCandidate({
    text: 'peer text', scope: 'scope-1', applicability: 'a', evidenceIds: ['ev-2'],
    verifier: { id: 'verifier-2', execution: binding },
  });
  const decision = decidePromotion(conflicting, [rawEntry({})], { reviewerId: 'reviewer-1' }, { now: NOW, peers: [peer] });
  assert.equal(decision.promote, true, 'a supplied non-conflicting peer set resolves the declared conflict');
});

// ---------------------------------------------------------------------------
// D5: the activation binding covers host capability and budgets
// ---------------------------------------------------------------------------

const ROOT = 'F:/project';
const AUTHORIZATION = 'a'.repeat(64);

function activationInput(overrides: Partial<DagActivationInput> = {}): DagActivationInput {
  return {
    root: ROOT,
    projectId: 'project-1',
    goal: { objective: 'Fix the reproduced defect', acceptance: 'npm test is green' },
    orchestratorStatus: 'ready',
    orchestratorReason: 'A round may start',
    takeover: { state: 'enforced', authorizationId: AUTHORIZATION, scopes: ['tasks', 'memory', 'acceptance', 'dag'] },
    sourceSha256: 'b'.repeat(64),
    planSha256: 'c'.repeat(64),
    plan: { milestone: 'M28', tasks: [{ id: 'T-1', status: 'todo', dependencies: [], blockers: [] }] },
    sessions: [],
    hostCapability: 'full',
    hostDispatchAvailable: true,
    budgets: { maxConcurrency: 4, finiteCostBudget: true, remainingRounds: 12, remainingHours: 40 },
    ...overrides,
  };
}

test('D5a host dispatch loss invalidates an activation decision', async () => {
  const evidence = await decideDagActivation(activationInput(), { now: NOW });
  assert.ok(evidence);
  const afterLoss = evaluateDagActivationInput(activationInput({ hostDispatchAvailable: false })).input!;
  const blockers = activationInvalidationBlockers(evidence, afterLoss, NOW);
  assert.ok(blockers.some(blocker => blocker.code === 'host-unavailable'), 'host loss must invalidate the decision');
});

test('D5b budget exhaustion invalidates an activation decision', async () => {
  const evidence = await decideDagActivation(activationInput(), { now: NOW });
  assert.ok(evidence);
  const afterExhaustion = evaluateDagActivationInput(activationInput({
    budgets: { maxConcurrency: 4, finiteCostBudget: false, remainingRounds: 0, remainingHours: 0 },
  })).input!;
  const blockers = activationInvalidationBlockers(evidence, afterExhaustion, NOW);
  assert.ok(blockers.some(blocker => blocker.code === 'orchestrator-not-ready'), 'budget change must invalidate the decision');
});

test('D5c an unchanged input keeps the decision usable through the full binding', async () => {
  const evidence = await decideDagActivation(activationInput(), { now: NOW });
  assert.ok(evidence);
  assert.doesNotThrow(() => assertDagActivationUsable(evidence, activationInput(), NOW));
});
