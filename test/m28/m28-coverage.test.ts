import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { compileContextPacket, ContextCompilerError, type ContextCompilerInput, type ContextSourceRef } from '../../src/context/context-compiler.ts';
import { resolveOwnedFiles } from '../../src/gate/owned-files.ts';
import {
  EvidenceCandidateBook,
  EvidenceCandidateError,
  decidePromotion,
  normalizeEvidenceEntry,
  validateEvidenceCandidate,
  type EvidenceCandidate,
  type EvidenceEntry,
} from '../../src/memory/evidence-candidate.ts';
import {
  diffPlans,
  isPlanChangeAccepted,
  reviewPlanChange,
  validatePlanContract,
  type PlanContract,
  type PlanNode,
} from '../../src/orchestration/plan-contract.ts';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

const NOW = '2026-12-06T00:00:00.000Z';
const SCOPE = 'proj-a';

// ---------------------------------------------------------------------------
// evidence-candidate.ts
// ---------------------------------------------------------------------------

function executionBinding(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    executionId: 'exec-run-1',
    sourceSha256: sha256('source snapshot'),
    artifactSha256: sha256('test report'),
    at: NOW,
    ...overrides,
  };
}

function evidenceEntry(overrides: Partial<EvidenceEntry> = {}): EvidenceEntry {
  const payload = overrides.payload ?? `payload of ${overrides.id ?? 'ev-1'}`;
  return normalizeEvidenceEntry({
    id: overrides.id ?? 'ev-1',
    projectScope: overrides.projectScope ?? SCOPE,
    file: overrides.file ?? 'src/memory/note.ts',
    payload,
    digest: sha256(payload),
    observedAt: overrides.observedAt ?? NOW,
    ...(overrides.expiresAt === undefined ? {} : { expiresAt: overrides.expiresAt }),
    ...(overrides.contradicting === undefined ? {} : { contradicting: overrides.contradicting }),
    ...(overrides.execution === undefined ? {} : { execution: overrides.execution }),
  }) as EvidenceEntry;
}

function candidate(overrides: {
  readonly text?: string;
  readonly evidenceIds?: readonly string[];
  readonly contradictingEvidenceIds?: readonly string[];
  readonly verifierId?: string;
  readonly execution?: Record<string, unknown> | null;
  readonly withoutExecution?: boolean;
} = {}): EvidenceCandidate {
  return validateEvidenceCandidate({
    text: overrides.text ?? 'the ledger keeps append-only event chains',
    scope: SCOPE,
    applicability: 'ledger event chain integrity',
    evidenceIds: overrides.evidenceIds ?? ['ev-1'],
    ...(overrides.contradictingEvidenceIds === undefined ? {} : { contradictingEvidenceIds: overrides.contradictingEvidenceIds }),
    ...(overrides.withoutExecution === true
      ? { verifier: { id: overrides.verifierId ?? 'verifier-1' } }
      : { verifier: { id: overrides.verifierId ?? 'verifier-1', execution: (overrides.execution ?? executionBinding()) as never } }),
  });
}

test('the book exposes a recorded candidate by id and hides unknown ids', () => {
  const book = new EvidenceCandidateBook();
  const { record } = book.record({
    text: 'claim under test',
    scope: SCOPE,
    applicability: 'applicability text',
    evidenceIds: ['ev-1'],
  });

  assert.deepEqual(book.get(record.candidate.id), record, 'a recorded candidate is retrievable by its derived id');
  assert.equal(book.get('no-such-candidate'), undefined, 'an unknown id resolves to undefined, not an error');
});

test('an all-duplicate evidence id list collapses to a single id', () => {
  const value = validateEvidenceCandidate({ text: 't', scope: SCOPE, applicability: 'a', evidenceIds: ['ev-1', 'ev-1', 'ev-1'] });
  assert.deepEqual(value.evidenceIds, ['ev-1'], 'duplicates collapse; only an all-invalid list could be empty, and that throws earlier');
});

test('a malformed timestamp anywhere in the candidate graph is refused', () => {
  const bad = 'not-an-iso-timestamp';
  for (const overrides of [
    { observedAt: bad },
    { expiresAt: bad },
    { verifier: { id: 'verifier-1', at: bad } },
  ]) {
    assert.throws(
      () => validateEvidenceCandidate({ text: 't', scope: SCOPE, applicability: 'a', evidenceIds: ['ev-1'], ...overrides }),
      (error: unknown) => error instanceof EvidenceCandidateError && error.code === 'CANDIDATE_INVALID',
      `observed/expires/verifier timestamp must be ISO-8601: ${JSON.stringify(overrides)}`,
    );
  }
});

test('an execution binding rejects unknown fields and malformed members', () => {
  for (const overrides of [
    { bogus: true },
    { executionId: '' },
    { executionId: 'x'.repeat(129) },
    { sourceSha256: 'not-a-digest' },
    { artifactSha256: 'ABC'.repeat(21) },
    { at: 'yesterday' },
  ]) {
    assert.throws(
      () => validateEvidenceCandidate({
        text: 't',
        scope: SCOPE,
        applicability: 'a',
        evidenceIds: ['ev-1'],
        verifier: { id: 'verifier-1', execution: executionBinding(overrides) },
      }),
      (error: unknown) => error instanceof EvidenceCandidateError && error.code === 'EVIDENCE_INVALID',
      `execution binding must be strictly validated: ${JSON.stringify(overrides)}`,
    );
  }
});

test('a promotion refuses a contradicting evidence id that fails to resolve', () => {
  const value = candidate({ contradictingEvidenceIds: ['ev-missing'] });
  const decision = decidePromotion(value, [evidenceEntry({ id: 'ev-1', execution: executionBinding() as never })], { reviewerId: 'reviewer-1' });
  assert.equal(decision.promote, false);
  if (!decision.promote) {
    assert.equal(decision.code, 'EVIDENCE_MISSING');
    assert.match(decision.reason, /contradicting evidence ev-missing/);
  }
});

test('a malformed evidence entry in the evidence set throws instead of deciding', () => {
  assert.throws(
    () => decidePromotion(candidate({ withoutExecution: false }), [{ id: 'ev-bad', projectScope: SCOPE, file: 'f', payload: 'p', digest: 'zzz', observedAt: NOW }], { reviewerId: 'reviewer-1' }),
    (error: unknown) => error instanceof EvidenceCandidateError && error.code === 'EVIDENCE_INVALID',
  );
});

test('normalizeEvidenceEntry refuses a non-object payload source', () => {
  assert.throws(
    () => normalizeEvidenceEntry('nope' as never),
    (error: unknown) => error instanceof EvidenceCandidateError && error.code === 'EVIDENCE_INVALID',
  );
});

test('a candidate source must be an object with a project-relative file', () => {
  assert.throws(
    () => validateEvidenceCandidate({ text: 't', scope: SCOPE, applicability: 'a', evidenceIds: ['ev-1'], source: 'src/x.ts' as never }),
    (error: unknown) => error instanceof EvidenceCandidateError && error.code === 'CANDIDATE_INVALID',
  );
  assert.throws(
    () => validateEvidenceCandidate({ text: 't', scope: SCOPE, applicability: 'a', evidenceIds: ['ev-1'], source: { file: '../escape.ts' } }),
    (error: unknown) => error instanceof EvidenceCandidateError && error.code === 'CANDIDATE_INVALID',
  );
  const withSymbol = validateEvidenceCandidate({
    text: 't',
    scope: SCOPE,
    applicability: 'a',
    evidenceIds: ['ev-1'],
    source: { file: 'src/x.ts', symbolId: 'sym-1' },
  });
  assert.deepEqual(withSymbol.source, { file: 'src/x.ts', symbolId: 'sym-1' });
});

test('a candidate verifier must be an object and accepts an optional timestamp and execution', () => {
  assert.throws(
    () => validateEvidenceCandidate({ text: 't', scope: SCOPE, applicability: 'a', evidenceIds: ['ev-1'], verifier: 'verifier-1' as never }),
    (error: unknown) => error instanceof EvidenceCandidateError && error.code === 'CANDIDATE_INVALID',
  );
  const withAt = validateEvidenceCandidate({
    text: 't',
    scope: SCOPE,
    applicability: 'a',
    evidenceIds: ['ev-1'],
    verifier: { id: 'verifier-1', at: NOW },
  });
  assert.equal(withAt.verifier?.at, NOW);
});

test('a non-object candidate input is refused', () => {
  assert.throws(
    () => validateEvidenceCandidate('nope' as never),
    (error: unknown) => error instanceof EvidenceCandidateError && error.code === 'CANDIDATE_INVALID',
  );
});

test('a promotion review must be an object with a bounded reviewer id', () => {
  for (const review of ['nope', 42, {}, { reviewerId: '' }, { reviewerId: 'x'.repeat(129) }, { reviewerId: 'bad id!' }]) {
    assert.throws(
      () => decidePromotion(candidate({ withoutExecution: false }), [], review),
      (error: unknown) => error instanceof EvidenceCandidateError && error.code === 'REVIEWER_INVALID',
      `review must be strictly validated: ${JSON.stringify(review)}`,
    );
  }
  assert.throws(
    () => decidePromotion(candidate({ withoutExecution: false }), [], { reviewerId: 'r', extra: true }),
    (error: unknown) => error instanceof EvidenceCandidateError && error.code === 'CANDIDATE_INVALID',
    'unknown review fields are refused by the shared key whitelist',
  );
});

test('the book refuses to promote an unrecorded candidate', () => {
  const book = new EvidenceCandidateBook();
  assert.throws(
    () => book.promote('no-such-candidate', [], { reviewerId: 'reviewer-1' }),
    (error: unknown) => error instanceof EvidenceCandidateError && error.code === 'CANDIDATE_NOT_FOUND',
  );
});

test('recording the same claim twice reports the duplicate without mutating the record', () => {
  const book = new EvidenceCandidateBook();
  const first = book.record({ text: 'dup claim', scope: SCOPE, applicability: 'a', evidenceIds: ['ev-1'] }, NOW);
  const second = book.record({ text: 'dup claim', scope: SCOPE, applicability: 'a', evidenceIds: ['ev-1'] }, NOW);
  assert.equal(second.duplicate, true);
  assert.equal(book.get(first.record.candidate.id)?.status, 'active');
});

test('marking an already-conflicted candidate returns it unchanged', () => {
  const book = new EvidenceCandidateBook();
  const { record } = book.record({ text: 'conflicted claim', scope: SCOPE, applicability: 'a', evidenceIds: ['ev-1'] });
  const conflicted = book.markConflicted(record.candidate.id);
  assert.equal(conflicted.status, 'conflicted');
  const again = book.markConflicted(record.candidate.id);
  assert.equal(again.status, 'conflicted');
  assert.equal(again.candidate.id, record.candidate.id);
});

// ---------------------------------------------------------------------------
// plan-contract.ts
// ---------------------------------------------------------------------------

function planNode(overrides: Partial<PlanNode> = {}): PlanNode {
  return {
    id: 'node-1',
    objective: 'achieve the objective',
    inputs: [],
    deliverables: ['deliverable-1'],
    owned_files: ['src/owned.ts'],
    interfaces: [],
    acceptance: [{ command: 'npm test', expected: 'pass', evidence: 'report.json' }],
    dependencies: [],
    owner: 'owner-1',
    budget: { basis: 'wall clock', max_duration_ms: 60_000 },
    ...overrides,
  } as PlanNode;
}

function plan(overrides: Partial<PlanContract> = {}): PlanContract {
  return {
    schema: 'ano.plan-contract/1',
    version: 1,
    milestone: 'M28',
    description: 'a plan',
    author: 'author-1',
    nodes: { 'node-1': planNode() },
    ...overrides,
  } as PlanContract;
}

test('isPlanChangeAccepted is true only for a review without rejection codes', () => {
  // A same-version plan carries no change envelope: reason/author are
  // bump-only, so an unchanged plan must be compared without them.
  const clean = reviewPlanChange(plan(), plan());
  assert.equal(isPlanChangeAccepted(clean), true, 'an unchanged plan with no diffs is accepted');
  const bumped = reviewPlanChange(
    plan(),
    plan({ version: 2, change_reason: 'reason', change_author: 'author-2' }),
  );
  assert.equal(isPlanChangeAccepted(bumped), true, 'a reviewed version bump is accepted');

  const regressed = reviewPlanChange(plan({ version: 2 }), plan());
  assert.equal(isPlanChangeAccepted(regressed), false, 'a version regression carries a rejection');
  if (!isPlanChangeAccepted(regressed)) {
    assert.equal(regressed.rejections.length, 1);
    assert.match(regressed.rejections[0]!, /Version regressed/);
  }
});

test('diffPlans refuses non-finite plan versions', () => {
  const invalid = { ...plan(), version: Number.NaN } as PlanContract;
  assert.throws(
    () => diffPlans(invalid, plan()),
    (error: unknown) => error instanceof Error && 'code' in error && error.code === 'version-invalid',
  );
});

test('a running node whose dependency edges changed is rejected as tampering', () => {
  const oldContract = plan({
    nodes: {
      'node-a': planNode({ id: 'node-a', dependencies: ['node-b'] }),
      'node-b': planNode({ id: 'node-b' }),
    },
  });
  const newContract = plan({
    version: 2,
    change_reason: 'reason',
    change_author: 'author-2',
    nodes: {
      'node-a': planNode({ id: 'node-a', dependencies: ['node-b'] }),
      'node-b': planNode({ id: 'node-b', dependencies: ['node-c'] }),
      'node-c': planNode({ id: 'node-c' }),
    },
  });
  const review = reviewPlanChange(oldContract, newContract, { runtime: { states: { 'node-a': 'running' } } });
  assert.equal(isPlanChangeAccepted(review), false);
  assert.ok(
    review.rejections.some((code) => /Running node node-a depends on node node-b whose dependencies changed/.test(code)),
    `expected the dependency-widening rejection, got: ${review.rejections.join(' | ')}`,
  );
});

test('a smuggled invalid graph is reported as a rejection on a bump, not thrown', () => {
  const oldContract = plan();
  const newContract = plan({
    version: 2,
    change_reason: 'reason',
    change_author: 'author-2',
    nodes: {
      'node-x': planNode({ id: 'node-x', dependencies: ['node-y'] }),
      'node-y': planNode({ id: 'node-y', dependencies: ['node-x'] }),
    },
  });
  const review = reviewPlanChange(oldContract, newContract);
  assert.equal(isPlanChangeAccepted(review), false);
  assert.ok(
    review.rejections.some((code) => /Dependency cycle includes/.test(code)),
    `expected a cycle rejection, got: ${review.rejections.join(' | ')}`,
  );
});

test('unauthorized removals are rejected even when additions are authorized', () => {
  const oldContract = plan();
  const newContract = plan({
    version: 2,
    change_reason: 'reason',
    change_author: 'author-2',
    nodes: {},
  });
  const review = reviewPlanChange(oldContract, newContract, { authorized: new Set(['other-node']) });
  assert.equal(isPlanChangeAccepted(review), false);
  assert.ok(
    review.rejections.some((code) => /Removed node node-1 is not authorized/.test(code)),
    `expected the removal rejection, got: ${review.rejections.join(' | ')}`,
  );
});

// ---------------------------------------------------------------------------
// context-compiler.ts
// ---------------------------------------------------------------------------

function source(overrides: Partial<ContextSourceRef>): ContextSourceRef {
  return {
    id: 's-1',
    projectId: 'proj-a',
    kind: 'fact',
    file: 'src/ledger/ledger.ts',
    text: 'Ledger append is atomic.',
    recordedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function input(sources: readonly ContextSourceRef[], overrides: Partial<ContextCompilerInput> = {}): ContextCompilerInput {
  return {
    projectId: 'proj-a',
    taskId: 'T-217',
    scopeFiles: ['src/ledger/ledger.ts'],
    sources,
    now: NOW,
    ...overrides,
  };
}

test('the compiler refuses an invalid task id', () => {
  assert.throws(
    () => compileContextPacket(input([source({})], { taskId: 'bad task!' })),
    (error: unknown) => error instanceof ContextCompilerError && error.code === 'INVALID_TASK',
  );
});

test('the compiler refuses a non-array or oversized source list', () => {
  assert.throws(
    () => compileContextPacket(input([source({})], { sources: 'nope' as never })),
    (error: unknown) => error instanceof ContextCompilerError && error.code === 'INVALID_SOURCES',
  );
  const oversized = Array.from({ length: 10_001 }, (_, index) => source({ id: `s-${index}` }));
  assert.throws(
    () => compileContextPacket(input(oversized)),
    (error: unknown) => error instanceof ContextCompilerError && error.code === 'INVALID_SOURCES',
  );
});

test('the compiler refuses a source id outside the bounded identifier rule', () => {
  assert.throws(
    () => compileContextPacket(input([source({ id: '../escape' })])),
    (error: unknown) => error instanceof ContextCompilerError && error.code === 'INVALID_SOURCE_ID',
  );
});

test('the compiler refuses a non-string supersession reference', () => {
  assert.throws(
    () => compileContextPacket(input([source({ supersededBy: 42 as never })])),
    (error: unknown) => error instanceof ContextCompilerError && error.code === 'INVALID_SUPERSESSION',
  );
});

test('the compiler refuses a malformed snapshot digest', () => {
  assert.throws(
    () => compileContextPacket(input([source({ snapshotDigest: 'not-a-digest' })])),
    (error: unknown) => error instanceof ContextCompilerError && error.code === 'INVALID_SNAPSHOT',
  );
});

test('the compiler refuses non-integer or negative item limits', () => {
  for (const limits of [
    { maxCharsPerItem: 1.5 },
    { maxCharsPerItem: -1 },
    { maxTotalChars: Number.NaN },
    { maxTotalChars: -5 },
  ]) {
    assert.throws(
      () => compileContextPacket(input([source({ text: 'some fact' })], { limits })),
      (error: unknown) => error instanceof ContextCompilerError && error.code === 'INVALID_LIMITS',
      `limits must be validated: ${JSON.stringify(limits)}`,
    );
  }
});

test('a source without recordedAt and expiresAt compiles as freshness unknown', () => {
  const { recordedAt: _recordedAt, ...undated } = source({});
  const packet = compileContextPacket(input([undated]));
  assert.equal(packet.items[0]?.freshness, 'unknown');
  assert.deepEqual(packet.freshness, { fresh: 0, stale: 0, unknown: 1 });
});

test('a source past its expiry compiles stale with the expiry reason', () => {
  const packet = compileContextPacket(input([source({ expiresAt: '2026-11-01T00:00:00.000Z' })]));
  assert.equal(packet.items[0]?.freshness, 'stale');
  assert.equal(packet.items[0]?.reason, 'expired');
});

// ---------------------------------------------------------------------------
// owned-files.ts
// ---------------------------------------------------------------------------

async function makeRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano m28 coverage '));
  t.after(() => import('node:fs/promises').then(({ rm }) => rm(root, { recursive: true, force: true })));
  return root;
}

async function write(root: string, relative: string, content: string): Promise<void> {
  const absolute = join(root, relative);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content);
}

test('resolveOwnedFiles sorts every bucket and classifies mixed claims', async (t) => {
  const root = await makeRoot(t);
  await write(root, 'a/owned.md', 'a');
  await write(root, 'b/changed.md', 'b-new');
  const result = await resolveOwnedFiles(root, [
    { path: 'a/owned.md', sha256: sha256('a') },
    { path: 'b/changed.md', sha256: sha256('b-old') },
    { path: 'c/missing.md', sha256: sha256('c') },
    { path: '../outside.md', sha256: sha256('x') },
  ]);
  assert.deepEqual(result.owned, ['a/owned.md']);
  assert.deepEqual(result.changed, ['b/changed.md']);
  assert.deepEqual(result.missing, ['c/missing.md']);
  assert.deepEqual(result.outside, ['../outside.md'], 'escaping claims are refused');
});

test('resolveOwnedFiles reports empty buckets for an empty claim list', async (t) => {
  const root = await makeRoot(t);
  const result = await resolveOwnedFiles(root, []);
  assert.deepEqual(result, { owned: [], changed: [], missing: [], outside: [] });
});
