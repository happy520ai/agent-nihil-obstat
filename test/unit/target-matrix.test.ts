import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aggregateTargetMatrix,
  REQUIRED_TARGETS,
  type RecordedTargetMatrixEvidence,
  type TargetMatrixEvidenceVerdict,
  type TargetMatrixIdentity,
} from '../../src/gate/target-matrix.ts';

const sourceFingerprint = 'a'.repeat(64);
const identity: TargetMatrixIdentity = {
  taskId: 'task-matrix-1',
  sourceFingerprint,
  scanIdentity: { sourceRoots: ['src'], excludeGlobs: ['dist/**'] },
  matrixIdentity: { targets: [...REQUIRED_TARGETS], cgoEnabled: '0' },
};

function evidenceId(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
}

function makeEvidence(index: number, overrides: Partial<RecordedTargetMatrixEvidence['evidence']> = {}): RecordedTargetMatrixEvidence['evidence'] {
  return {
    id: evidenceId(index),
    argv: ['go', 'test', './...'],
    cwd: '/project',
    sourceFingerprint,
    graphRevision: 'graph-1',
    environment: { node: 'v22.18.0', platform: 'linux', arch: 'x64' },
    startedAt: '2026-12-22T10:00:00.000Z',
    finishedAt: '2026-12-22T10:00:01.000Z',
    durationMs: 1000,
    exitCode: 0,
    signal: null,
    timedOut: false,
    counts: { tests: 2, pass: 2, fail: 0, skipped: 0, build: 0 },
    ok: true,
    outputDigest: 'b'.repeat(64),
    ...overrides,
  };
}

function makeVerdict(
  evidence: RecordedTargetMatrixEvidence['evidence'],
  overrides: Partial<TargetMatrixEvidenceVerdict> = {},
): TargetMatrixEvidenceVerdict {
  return {
    taskId: identity.taskId,
    status: 'done',
    level: 'T1',
    evidenceId: evidence.id,
    sourceFingerprint,
    graphRevision: evidence.graphRevision,
    freshness: { status: 'fresh', stale: 0 },
    policy: { minimum: 'T1', unknown: 'strict' },
    ...overrides,
  };
}

function makeRecord(
  target: string,
  index: number,
  overrides: {
    identity?: TargetMatrixIdentity;
    ledgerTaskId?: string;
    evidence?: RecordedTargetMatrixEvidence['evidence'];
    verdict?: TargetMatrixEvidenceVerdict;
  } = {},
): RecordedTargetMatrixEvidence {
  const evidence = overrides.evidence ?? makeEvidence(index);
  return {
    target,
    ledgerRecord: { id: evidence.id, taskId: overrides.ledgerTaskId ?? identity.taskId },
    identity: overrides.identity ?? identity,
    evidence,
    verdict: overrides.verdict ?? makeVerdict(evidence),
  };
}

function fullMatrix(): RecordedTargetMatrixEvidence[] {
  return REQUIRED_TARGETS.map((target, index) => makeRecord(target, index + 1));
}

test('aggregates all required targets into one T1 result in strict target order', () => {
  const result = aggregateTargetMatrix(identity, fullMatrix());

  assert.equal(result.status, 'done');
  assert.equal(result.level, 'T1');
  assert.deepEqual(result.requiredTargets, ['windows/amd64', 'linux/amd64', 'darwin/arm64']);
  assert.deepEqual(result.targets.map(({ target, status }) => ({ target, status })), [
    { target: 'windows/amd64', status: 'passed' },
    { target: 'linux/amd64', status: 'passed' },
    { target: 'darwin/arm64', status: 'passed' },
  ]);
  assert.deepEqual(result.reasons, []);
});

test('uses canonical JSON identity so object key order does not split one matrix', () => {
  const records = fullMatrix();
  const [first, ...rest] = records;
  assert.ok(first);
  const reorderedIdentity: TargetMatrixIdentity = {
    matrixIdentity: { cgoEnabled: '0', targets: [...REQUIRED_TARGETS] },
    scanIdentity: { excludeGlobs: ['dist/**'], sourceRoots: ['src'] },
    sourceFingerprint,
    taskId: identity.taskId,
  };

  const result = aggregateTargetMatrix(identity, [{ ...first, identity: reorderedIdentity }, ...rest]);
  assert.equal(result.status, 'done');
});

test('blocks when any required target is missing', () => {
  const result = aggregateTargetMatrix(identity, fullMatrix().slice(0, 2));

  assert.equal(result.status, 'blocked');
  assert.equal(result.level, 'none');
  assert.deepEqual(result.targets.map(({ status }) => status), ['passed', 'passed', 'missing']);
  assert.match(result.reasons[0] ?? '', /darwin\/arm64: no recorded evidence/);
});

test('blocks failed execution evidence even when it has the current identity', () => {
  const records = fullMatrix();
  const failedEvidence = makeEvidence(2, {
    exitCode: 1,
    counts: { tests: 2, pass: 1, fail: 1, skipped: 0, build: 0 },
    ok: false,
  });
  records[1] = makeRecord('linux/amd64', 2, {
    evidence: failedEvidence,
    verdict: makeVerdict(failedEvidence, { status: 'blocked', level: 'none' }),
  });

  const result = aggregateTargetMatrix(identity, records);
  assert.equal(result.status, 'blocked');
  assert.equal(result.targets[1]?.status, 'failed');
});

test('blocks records with different task, source, scan, or matrix identity as stale', () => {
  const staleIdentities: TargetMatrixIdentity[] = [
    { ...identity, taskId: 'another-task' },
    { ...identity, sourceFingerprint: 'c'.repeat(64) },
    { ...identity, scanIdentity: { sourceRoots: ['other'], excludeGlobs: ['dist/**'] } },
    { ...identity, matrixIdentity: { targets: ['windows/amd64', 'linux/amd64'], cgoEnabled: '0' } },
  ];

  for (const staleIdentity of staleIdentities) {
    const records = fullMatrix();
    records[1] = makeRecord('linux/amd64', 2, { identity: staleIdentity });
    const result = aggregateTargetMatrix(identity, records);
    assert.equal(result.status, 'blocked');
    assert.equal(result.targets[1]?.status, 'stale');
  }
});

test('blocks a target verdict whose current source identity is stale', () => {
  const records = fullMatrix();
  const stale = makeRecord('linux/amd64', 2, {
    verdict: makeVerdict(makeEvidence(2), { freshness: { status: 'stale', stale: 1 } }),
  });
  records[1] = stale;

  const result = aggregateTargetMatrix(identity, records);
  assert.equal(result.status, 'blocked');
  assert.equal(result.targets[1]?.status, 'stale');
});

test('blocks non-T1 results and duplicate current target records', () => {
  const records = fullMatrix();
  const evidence = makeEvidence(2);
  records[1] = makeRecord('linux/amd64', 2, {
    verdict: makeVerdict(evidence, { level: 'T0', policy: { minimum: 'T0', unknown: 'strict' } }),
  });

  const nonT1 = aggregateTargetMatrix(identity, records);
  assert.equal(nonT1.status, 'blocked');
  assert.equal(nonT1.targets[1]?.status, 'failed');

  const duplicate = aggregateTargetMatrix(identity, [...fullMatrix(), makeRecord('linux/amd64', 4)]);
  assert.equal(duplicate.status, 'blocked');
  assert.equal(duplicate.targets[1]?.status, 'ambiguous');
});

test('blocks ledger or verdict fields that do not bind the recorded execution', () => {
  const records = fullMatrix();
  const evidence = makeEvidence(2);
  records[1] = makeRecord('linux/amd64', 2, {
    ledgerTaskId: 'another-task',
    evidence,
    verdict: makeVerdict(evidence),
  });

  const result = aggregateTargetMatrix(identity, records);
  assert.equal(result.status, 'blocked');
  assert.equal(result.targets[1]?.status, 'stale');
});

test('blocks unsupported targets instead of allowing them to extend the required matrix', () => {
  const result = aggregateTargetMatrix(identity, [
    ...fullMatrix(),
    makeRecord('freebsd/amd64', 4),
  ]);

  assert.equal(result.status, 'blocked');
  assert.ok(result.reasons.includes('unsupported target: freebsd/amd64'));
});
