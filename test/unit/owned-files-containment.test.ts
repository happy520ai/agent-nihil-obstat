/**
 * Regression tests for two Gate owned_files defects:
 *
 * Issue A — drive-letter escape in owned_files validation:
 *   `views.ts` ownedFilesFromPayload and `service.ts` readOwnedFilesClaim
 *   both miss drive-letter paths (e.g. 'C:/outside.md') that resolve outside
 *   the project root on win32. The canonical validator assertProjectPath
 *   already rejects them; the validators must use it.
 *
 * Issue B — stale-evidence completion bypassing owned_files recheck:
 *   completeTaskWithEvidence reuses a prior Gate evidence_id to mark a task
 *   done without rechecking the current owned_files claims. After owned code
 *   changes, completion must be refused.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Ledger, GateEvidenceError } from '../../src/ledger/ledger.ts';
import { fingerprintProject, resolveProjectSourceScan } from '../../src/core/source-scan.ts';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function write(root: string, relative: string, content: string): Promise<void> {
  const target = join(root, ...relative.split('/'));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}

function git(root: string, args: string[]): void {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
}

async function gitProject(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano owned containment git '));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  await write(root, 'package.json', JSON.stringify({ private: true, type: 'module' }));
  await write(root, 'src/a.ts', 'export const a = 1;\n');
  await write(root, 'test/a.test.ts', "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('a', () => {});\n");
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 'ano@localhost'], ['config', 'user.name', 'ano'], ['add', '.'], ['commit', '-qm', 'base']]) git(root, args);
  return root;
}

/** Same fixture as gitProject but without t.after cleanup: the ledger keeps
 *  the SQLite files locked on Windows, so the caller closes the ledger first. */
async function gitProjectRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano owned containment git '));
  await write(root, 'package.json', JSON.stringify({ private: true, type: 'module' }));
  await write(root, 'src/a.ts', 'export const a = 1;\n');
  await write(root, 'test/a.test.ts', "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('a', () => {});\n");
  // The owned file lives under a scan-excluded directory, so it never enters
  // any fingerprint the completion proof computes: the proof cannot see it,
  // and only the owned_files recheck can catch its later mutation.
  await write(root, 'dist/notes.md', 'original\n');
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 'ano@localhost'], ['config', 'user.name', 'ano'], ['add', '.'], ['commit', '-qm', 'base']]) git(root, args);
  return root;
}

// ---------------------------------------------------------------------------
// Issue A — drive-letter escape in validators
// ---------------------------------------------------------------------------

test('ownedFilesFromPayload rejects drive-letter paths on win32', async (t) => {
  if (process.platform !== 'win32') return;
  // Ledger-only fixture (no git); cleanup must close the ledger before removing
  // the tree because the views database stays locked on Windows otherwise.
  const root = await mkdtemp(join(tmpdir(), 'ano owned containment '));
  const ledger = await Ledger.open(root, { sessionId: 'OWNED-CONTAINMENT' });
  t.after(async () => {
    ledger.close();
    await rm(root, { recursive: true, force: true });
  });

  await ledger.createTask('T', ['src/a.ts'], 'task', 'owner');

  const drive = root.slice(0, 1).toUpperCase();
  const drivePath = `${drive}:/outside.md`;

  await assert.rejects(
    () => ledger.updateTask('T', { ownedFiles: [{ path: drivePath, sha256: sha256('x') }] } as never),
    (error: unknown) => {
      assert.ok(error instanceof Error, 'expected an Error');
      assert.match(error.message, /project-relative|normalized relative/u, `expected containment rejection, got: ${error.message}`);
      return true;
    },
    'a drive-letter owned_files path must be rejected at validation time',
  );
});

test('readOwnedFilesClaim rejects drive-letter paths on win32', async (t) => {
  if (process.platform !== 'win32') return;
  const { trackTaskUpdate } = await import('../../src/surface/service.ts');
  const root = await gitProject(t);
  const ledger = await Ledger.open(root, { sessionId: 'OWNED-CONTAINMENT-2' });
  await ledger.createTask('T', ['src/a.ts'], 'task', 'owner');
  ledger.close();

  const drive = root.slice(0, 1).toUpperCase();
  const drivePath = `${drive}:/outside.md`;

  await assert.rejects(
    () => trackTaskUpdate(root, { id: 'T', operation: 'update', owned_files: [{ path: drivePath, sha256: sha256('x') }] }, 'idem-1'),
    (error: unknown) => {
      assert.ok(error instanceof Error, 'expected an Error');
      assert.match(error.message, /project-relative|normalized relative/u, `expected containment rejection, got: ${error.message}`);
      return true;
    },
    'a drive-letter owned_files path must be rejected by readOwnedFilesClaim',
  );
});

// ---------------------------------------------------------------------------
// Issue B — stale-evidence completion bypassing owned_files recheck
// ---------------------------------------------------------------------------

/**
 * Records Gate evidence the way production verifyTask does: bound to the
 * scan-based source fingerprint, which covers git-tracked files only. An
 * untracked owned file therefore stays invisible to the completion proof's
 * fingerprint, and only the owned_files recheck can catch its later mutation.
 */
async function recordScanEvidence(root: string, ledger: Ledger, taskId: string, evidenceId: string): Promise<{ evidenceId: string }> {
  const scan = await resolveProjectSourceScan(root);
  const fingerprint = await fingerprintProject(root, scan);
  if (fingerprint.status !== 'ok' || fingerprint.degraded.length > 0) {
    throw new Error('Gate evidence fixture requires a complete source fingerprint');
  }
  const at = new Date().toISOString();
  const verdict = {
    taskId,
    status: 'done',
    level: 'T1',
    evidenceId,
    sourceFingerprint: fingerprint.hash,
    graphRevision: 'test-graph-1',
    freshness: { status: 'fresh', stale: 0 },
    blastRadius: { impacted: [], covered: [], uncovered: [], advisory: [] },
    policy: { minimum: 'T1', unknown: 'strict' },
    caveats: {},
    reasons: ['test gate evidence'],
  };
  await ledger.append({
    kind: 'evidence.recorded',
    payload: {
      task_id: taskId,
      evidence: {
        id: evidenceId,
        argv: [process.execPath, '--test', 'test/a.test.ts'],
        cwd: root,
        sourceFingerprint: fingerprint.hash,
        graphRevision: 'test-graph-1',
        environment: { node: process.version, platform: process.platform, arch: process.arch },
        startedAt: at,
        finishedAt: at,
        durationMs: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        counts: { tests: 1, pass: 1 },
        ok: true,
        outputDigest: 'c'.repeat(64),
        verification: {
          idem_key: `gate-${evidenceId}`,
          params: 'test-params',
          identity: 'test-identity',
          task_id: taskId,
          graph_revision: 'test-graph-1',
          test_files: ['test/a.test.ts'],
          policy: { minimum: 'T1', unknown: 'strict' },
          verdict,
        },
      },
      test_files: ['test/a.test.ts'],
    },
  }, `ev-${evidenceId}`);
  return { evidenceId };
}

test('completeTaskWithEvidence refuses when owned file changed after evidence', async () => {
  const root = await gitProjectRoot();
  const ledger = await Ledger.open(root, { sessionId: 'OWNED-STALE-1' });

  // The owned file lives under a scan-excluded directory (dist/), so it never
  // enters any fingerprint the completion proof computes: the proof cannot see
  // it, and only the owned_files recheck can catch its later mutation.
  const ownedPath = 'dist/notes.md';

  await ledger.createTask('T', ['src/a.ts'], 'task', 'owner');
  await ledger.updateTask('T', { status: 'in_progress' });
  await ledger.updateTask('T', {
    ownedFiles: [{ path: ownedPath, sha256: sha256('original\n') }],
  });

  // Record Gate evidence while the owned file still matches.
  const gate = await recordScanEvidence(root, ledger, 'T', 'ev-stale-1');

  // Mutate the owned file after evidence was recorded.
  await write(root, ownedPath, 'rewritten\n');

  // completeTaskWithEvidence must refuse because the owned file no longer matches.
  await assert.rejects(
    () => ledger.completeTaskWithEvidence('T', gate.evidenceId),
    (error: unknown) => {
      assert.ok(error instanceof GateEvidenceError, `expected GateEvidenceError, got ${String(error)}`);
      assert.match(error.message, /owned|ownership|changed|stale|recheck/u, `expected ownership recheck rejection, got: ${error.message}`);
      return true;
    },
    'completeTaskWithEvidence must recheck owned_files and refuse when the owned file changed',
  );

  // The task must not be done.
  assert.notEqual(ledger.getTask('T')?.status, 'done', 'task must not transition to done via stale evidence');

  ledger.close();
});
