import assert from 'node:assert/strict';
import test from 'node:test';
import { projectBriefTasks, projectTaskVerdict } from '../../src/surface/brief-verdict.ts';
import type { LedgerTask } from '../../src/ledger/ledger.ts';

/**
 * UP0-ANO-BRIEF regression tests.
 *
 * The projection must (a) drop the multi-megabyte verdict fields (caveats,
 * impacted/covered/uncovered/advisory lists, reasons, structure, warnings,
 * policy, fingerprints) from the brief task payload while (b) passing
 * status/level/evidenceId/freshness through unchanged and (c) keeping the
 * blast-radius counts faithful `.length` semantics of the stored lists.
 */

const bigVerdict = {
  taskId: 'T-1',
  status: 'done',
  level: 'T1',
  evidenceId: 'e7d1f7c2-0000-4000-8000-000000000001',
  sourceFingerprint: 'a'.repeat(64),
  graphRevision: 'rev-1',
  freshness: { status: 'fresh', stale: 0 },
  blastRadius: {
    impacted: ['src/a.ts', 'src/b.ts', 'src/c.ts', 'test/a.test.ts'],
    covered: ['src/a.ts', 'test/a.test.ts'],
    uncovered: [],
    advisory: ['src/legacy.ts'],
    risk: { revision: 'rev-1', levels: {}, counts: { high: 2, medium: 0, low: 0 }, highCenters: ['src/hub1.ts', 'src/hub2.ts'], testGaps: [], reviewCount: 0 },
  },
  policy: { minimum: 'T1', unknown: 'strict' },
  caveats: { edgeCounts: { 'value-confirmed': 3, 'type-only': 1, unknown: 40 }, semanticGaps: [{ file: 'src/dyn.ts', line: 1, pattern: 'dynamic-import' }] },
  reasons: [],
  warnings: ['High-risk structure finding needs human review: src/hub2.ts (dynamic-import)'],
};

test('projectTaskVerdict keeps status/level/evidenceId/freshness verbatim', () => {
  const projected = projectTaskVerdict(bigVerdict);
  assert.equal(projected.status, 'done');
  assert.equal(projected.level, 'T1');
  assert.equal(projected.evidenceId, bigVerdict.evidenceId);
  assert.deepEqual(projected.freshness, { status: 'fresh', stale: 0 });
});

test('projectTaskVerdict reduces blastRadius to faithful counts and drops every file list', () => {
  const projected = projectTaskVerdict(bigVerdict);
  assert.deepEqual(projected.blastRadius, { impacted: 4, covered: 2, uncovered: 0, advisory: 1, highCenters: 2 });
  const serialized = JSON.stringify(projected);
  for (const leaked of ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/legacy.ts', 'src/hub1.ts', 'src/hub2.ts', 'src/dyn.ts']) {
    assert.equal(serialized.includes(leaked), false, `${leaked} must not leak into the brief verdict`);
  }
  for (const dropped of ['caveats', 'reasons', 'warnings', 'policy', 'sourceFingerprint', 'graphRevision', 'taskId', 'edgeCounts', 'semanticGaps', 'risk', 'testGaps']) {
    assert.equal(serialized.includes(`"${dropped}"`), false, `field ${dropped} must not appear in the brief verdict`);
  }
});

test('projectTaskVerdict preserves freshness semantics verbatim, not recomputed', () => {
  const stale = projectTaskVerdict({ ...bigVerdict, freshness: { status: 'stale', stale: 7 } });
  assert.deepEqual(stale.freshness, { status: 'stale', stale: 7 });
  const degraded = projectTaskVerdict({ ...bigVerdict, status: 'blocked', level: 'none', freshness: { status: 'degraded', stale: 0 } });
  assert.equal(degraded.status, 'blocked');
  assert.equal(degraded.level, 'none');
  assert.deepEqual(degraded.freshness, { status: 'degraded', stale: 0 });
});

test('projectTaskVerdict omits absent optional fields instead of inventing them', () => {
  const projected = projectTaskVerdict({ status: 'done', level: 'T0', freshness: { status: 'fresh', stale: 0 }, blastRadius: { impacted: [], covered: [], uncovered: [], advisory: [] } });
  assert.equal('evidenceId' in projected, false);
  assert.deepEqual(projected.blastRadius, { impacted: 0, covered: 0, uncovered: 0, advisory: 0 });
});

test('projectTaskVerdict tolerates legacy and malformed verdict rows without throwing', () => {
  // Migration-era verdicts (no blastRadius / no risk) and corrupt rows must not
  // break the whole brief; missing lists count as zero entries.
  assert.deepEqual(projectTaskVerdict({ status: 'done', level: 'none' }).blastRadius, { impacted: 0, covered: 0, uncovered: 0, advisory: 0 });
  assert.deepEqual(projectTaskVerdict('not-a-verdict').blastRadius, { impacted: 0, covered: 0, uncovered: 0, advisory: 0 });
  assert.deepEqual(projectTaskVerdict(null).blastRadius, { impacted: 0, covered: 0, uncovered: 0, advisory: 0 });
  const weird = projectTaskVerdict({ status: 'done', level: 'T0', blastRadius: { impacted: 'src/a.ts', covered: null, uncovered: 3, advisory: { length: 2 }, risk: { highCenters: 'src/hub.ts' } } });
  assert.deepEqual(weird.blastRadius, { impacted: 0, covered: 0, uncovered: 0, advisory: 0 });
});

test('projectBriefTasks passes every non-verdict task field through untouched', () => {
  const tasks: LedgerTask[] = [
    { id: 'T-1', status: 'done', declaredFiles: ['src/a.ts'], title: 'focus task', verdict: bigVerdict, originalStatus: 'in_progress', verified: true, migrationWarning: 'legacy row' },
    { id: 'T-2', status: 'in_progress', declaredFiles: ['src/b.ts'], title: 'no verdict yet' },
  ];
  const [first, second] = projectBriefTasks(tasks);
  assert.ok(first !== undefined && second !== undefined);
  assert.equal(first.id, 'T-1');
  assert.equal(first.status, 'done');
  assert.deepEqual(first.declaredFiles, ['src/a.ts']);
  assert.equal(first.title, 'focus task');
  assert.equal(first.originalStatus, 'in_progress');
  assert.equal(first.verified, true);
  assert.equal(first.migrationWarning, 'legacy row');
  assert.deepEqual(second, tasks[1]);
  assert.equal('verdict' in second, false);
  // The caller's LedgerTask objects are not mutated: the ledger view stays intact.
  assert.deepEqual(tasks[0]!.verdict, bigVerdict);
});

test('projection is the multi-megabyte shape guard: serialized size collapses', () => {
  const manyFiles = { ...bigVerdict, blastRadius: { impacted: Array.from({ length: 2000 }, (_, index) => `src/deep/module${index}/file${index}.ts`), covered: [], uncovered: [], advisory: [] } };
  const task: LedgerTask = { id: 'T-big', status: 'done', declaredFiles: ['src/a.ts'], verdict: manyFiles };
  const fullBytes = Buffer.byteLength(JSON.stringify(task), 'utf8');
  const projectedBytes = Buffer.byteLength(JSON.stringify(projectBriefTasks([task])[0]!), 'utf8');  assert.ok(fullBytes > 50_000, `fixture must be representative (got ${fullBytes} bytes)`);
  assert.ok(projectedBytes < 500, `projected verdict must collapse to bytes, got ${projectedBytes}`);
});
