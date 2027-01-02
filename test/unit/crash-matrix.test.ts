import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs, { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { FileLockUnsupportedError, withFileLock, withFileLockSync } from '../../src/core/lock.ts';
import { readProcessIdentity } from '../../src/core/process-identity.ts';
import { listSegmentFiles } from '../../src/ledger/append.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
import {
  normalizeSeed,
  payloadDigest,
  runCrashMatrix,
  verifyRecoveredLedger,
  type ConfirmedRecord,
} from '../../scripts/crash-matrix.ts';
import { onCleanup } from '../helpers/cleanup.ts';

function tempRoot(t: TestContext, prefix = 'ano-crash-test-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  onCleanup(t, () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return root;
}

test('a crash between lock creation and writing its metadata never leaves a 0-byte deadlock file', (t) => {
  const root = tempRoot(t, 'ano-lock-atomic-');
  const lockPath = join(root, '.views.lock');

  const realWrite = fs.writeFileSync;
  let injected = false;
  const mock = t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof realWrite>) => {
    if (!injected) {
      injected = true;
      throw new Error('simulated crash between open and write');
    }
    return realWrite(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => withFileLockSync(lockPath, () => 'unreachable', { timeoutMs: 100 }),
      /simulated crash between open and write/u,
    );
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }

  assert.equal(injected, true);
  assert.equal(existsSync(lockPath), false, 'lock path must never exist without complete metadata');
  assert.equal(withFileLockSync(lockPath, () => 'recovered', { timeoutMs: 100 }), 'recovered');
  assert.deepEqual(readdirSync(root), []);
});

test('B1: ENOTSUP on linkSync refuses acquisition with LOCK_UNSUPPORTED instead of falling back to racy wx', (t) => {
  const root = tempRoot(t, 'ano-lock-unsupported-');
  const lockPath = join(root, '.views.lock');

  const mock = t.mock.method(fs, 'linkSync', () => {
    throw Object.assign(new Error('ENOTSUP: operation not supported, link'), { code: 'ENOTSUP' });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => withFileLockSync(lockPath, () => assert.fail('must not acquire without atomic link'), { timeoutMs: 200 }),
      (error: unknown) => error instanceof FileLockUnsupportedError && error.code === 'LOCK_UNSUPPORTED' && error.causeCode === 'ENOTSUP',
    );
    assert.equal(mock.mock.callCount(), 1, 'linkSync must be attempted once before rejecting');
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(lockPath), false, 'must never create lock file on unsupported filesystem');
  assert.deepEqual(readdirSync(root), [], 'no staging temp files may remain');
});

test('B1: staging fsync EINVAL and EIO propagate directly without calling linkSync or falling back', (t) => {
  for (const errCode of ['EINVAL', 'EIO'] as const) {
    const root = tempRoot(t, `ano-lock-stage-${errCode}-`);
    const lockPath = join(root, '.views.lock');
    const fsyncMock = t.mock.method(fs, 'fsyncSync', () => {
      throw Object.assign(new Error(`${errCode}: staging fsync failed`), { code: errCode });
    });
    const linkMock = t.mock.method(fs, 'linkSync', () => assert.fail('linkSync must not run when staging fsync fails'));
    syncBuiltinESMExports();
    try {
      assert.throws(
        () => withFileLockSync(lockPath, () => assert.fail('must not enter'), { timeoutMs: 200 }),
        { code: errCode },
      );
      assert.equal(linkMock.mock.callCount(), 0);
    } finally {
      fsyncMock.mock.restore();
      linkMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(existsSync(lockPath), false);
    assert.deepEqual(readdirSync(root), []);
  }
});

test('B2: two concurrent reclaimers of one dead lock never hold the critical section simultaneously', async (t) => {
  const root = tempRoot(t, 'ano-lock-b2-race-');
  const lockPath = join(root, '.views.lock');
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  const deadRaw = JSON.stringify({ version: 2, token: 'dead-b2', pid: deadPid, startedAt: Date.now() - 10_000, processIdentity: 'dead-b2' });
  writeFileSync(lockPath, deadRaw);

  let active = 0;
  let maxActive = 0;
  const entered: string[] = [];

  const runContender = (label: string) => withFileLock(lockPath, async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    entered.push(`enter:${label}`);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 40));
    entered.push(`exit:${label}`);
    active -= 1;
    return label;
  }, { timeoutMs: 5_000, staleAfterMs: 1_000 });

  const results = await Promise.all([runContender('A'), runContender('B')]);
  assert.deepEqual(results.sort(), ['A', 'B']);
  assert.equal(maxActive, 1, `critical section overlapped: ${entered.join(', ')}`);
  const remaining = readdirSync(root);
  const reclaimed = remaining.filter((name) => name.endsWith('.reclaimed'));
  assert.equal(reclaimed.length, 1, `expected exactly one .reclaimed quarantine file, got: ${remaining.join(', ')}`);
  assert.equal(remaining.length, 1, `no stray .reclaim or .tmp files may remain, got: ${remaining.join(', ')}`);

  // Deterministic slot-exclusion proof: while contender A is paused inside
  // beforeReclaim (holding slot 0), contender B attempts to acquire the exact
  // same dead lock synchronously with short timeout; B MUST see slot 0 live and
  // refuse to rename/steal the lock, timing out instead of entering.
  const root2 = tempRoot(t, 'ano-lock-b2-slot-guard-');
  const lockPath2 = join(root2, '.views.lock');
  writeFileSync(lockPath2, deadRaw);
  let contenderBTimedOut = false;
  withFileLockSync(lockPath2, () => 'A-won', {
    timeoutMs: 2_000,
    staleAfterMs: 1_000,
    beforeReclaim: () => {
      assert.throws(
        () => withFileLockSync(lockPath2, () => assert.fail('B must never reclaim while A holds slot 0'), { timeoutMs: 35, staleAfterMs: 1_000 }),
        { code: 'LOCK_TIMEOUT' },
      );
      contenderBTimedOut = true;
    },
  });
  assert.equal(contenderBTimedOut, true);
  assert.equal(readdirSync(root2).filter((name) => name.endsWith('.reclaimed')).length, 1);

  // Crashed slot-0 reclaimer recovery: if a dead process holds slot 0, the next
  // contender advances to slot 1, reclaims the dead lock, and cleans up both slots.
  const root3 = tempRoot(t, 'ano-lock-b2-dead-slot0-');
  const lockPath3 = join(root3, '.views.lock');
  writeFileSync(lockPath3, deadRaw);
  const digest = createHash('sha256').update(deadRaw).digest('hex').slice(0, 16);
  const deadSlot0 = `${lockPath3}.reclaim.${digest}.0`;
  writeFileSync(deadSlot0, JSON.stringify({ version: 2, token: 'dead-slot-0', pid: deadPid, startedAt: Date.now() - 5_000, processIdentity: 'dead-slot-0' }));
  assert.equal(withFileLockSync(lockPath3, () => 'slot1-recovered', { timeoutMs: 2_000, staleAfterMs: 1_000 }), 'slot1-recovered');
  assert.equal(existsSync(deadSlot0), false, 'dead slot 0 claim must be cleaned up after slot 1 succeeds');
  assert.deepEqual(readdirSync(root3).filter((name) => name.includes('.reclaim.') || name.endsWith('.tmp')), []);
});

test('B2: four OS child processes racing to reclaim one dead lock maintain strict mutual exclusion', async (t) => {
  const root = tempRoot(t, 'ano-lock-b2-multiproc-');
  const lockPath = join(root, '.views.lock');
  const tracePath = join(root, 'trace.log');
  const barrierPath = join(root, 'go');
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  writeFileSync(lockPath, JSON.stringify({ version: 2, token: 'dead-mp', pid: deadPid, startedAt: Date.now() - 10_000, processIdentity: 'dead-mp' }));

  const workerCode = `
    import { appendFileSync, existsSync } from 'node:fs';
    import { withFileLock } from './src/core/lock.ts';
    const [lockPath, tracePath, barrierPath, id] = process.argv.slice(1);
    while (!existsSync(barrierPath)) await new Promise((r) => setTimeout(r, 5));
    await withFileLock(lockPath, async () => {
      appendFileSync(tracePath, 'ENTER ' + id + '\\n');
      await new Promise((r) => setTimeout(r, 35));
      appendFileSync(tracePath, 'EXIT ' + id + '\\n');
    }, { timeoutMs: 15_000, staleAfterMs: 1_000 });
  `;

  const children = Array.from({ length: 4 }, (_, index) => spawn(
    process.execPath,
    ['--input-type=module', '-e', workerCode, lockPath, tracePath, barrierPath, `P${index}`],
    { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  ));
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
  writeFileSync(barrierPath, 'go');

  const results = await Promise.all(children.map((child) => new Promise<{ code: number | null; stderr: string }>((resolveExit) => {
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.once('exit', (code) => resolveExit({ code, stderr }));
  })));
  for (const res of results) assert.equal(res.code, 0, res.stderr);

  const lines = readFileSync(tracePath, 'utf8').trim().split(/\r?\n/u);
  assert.equal(lines.length, 8);
  let depth = 0;
  let maxDepth = 0;
  for (const line of lines) {
    if (line.startsWith('ENTER ')) depth += 1;
    else if (line.startsWith('EXIT ')) depth -= 1;
    maxDepth = Math.max(maxDepth, depth);
  }
  assert.equal(maxDepth, 1, `concurrent entry observed across processes:\n${lines.join('\n')}`);
  assert.equal(depth, 0);
  const leftovers = readdirSync(root).filter((name) => name.includes('.reclaim.') || name.endsWith('.tmp'));
  assert.deepEqual(leftovers, [], `no stray reclaim/tmp files may remain, got: ${leftovers.join(', ')}`);
});

test('M2: stale staging .tmp files are cleaned up while live .tmp, fresh 0-byte .tmp, and .reclaimed files stay intact', (t) => {
  const root = tempRoot(t, 'ano-lock-staging-gc-');
  const lockPath = join(root, '.views.lock');
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  const ownId = readProcessIdentity(process.pid);
  assert.ok(ownId);

  const deadTmp = join(root, '.views.lock.dead-owner.tmp');
  const liveTmp = join(root, '.views.lock.live-owner.tmp');
  const oldZeroTmp = join(root, '.views.lock.old-zero.tmp');
  const freshZeroTmp = join(root, '.views.lock.fresh-zero.tmp');
  const reclaimedDiag = join(root, '.views.lock.prev.reclaimed');

  writeFileSync(deadTmp, JSON.stringify({ version: 2, token: 'dead-owner', pid: deadPid, startedAt: Date.now() - 10_000, processIdentity: 'dead' }));
  writeFileSync(liveTmp, JSON.stringify({ version: 2, token: 'live-owner', pid: process.pid, startedAt: Date.now(), processIdentity: ownId.key }));
  writeFileSync(oldZeroTmp, '');
  const oldSec = (Date.now() - 120_000) / 1_000;
  utimesSync(oldZeroTmp, oldSec, oldSec);
  writeFileSync(freshZeroTmp, '');
  writeFileSync(reclaimedDiag, '{"diagnostic":true}');

  assert.equal(withFileLockSync(lockPath, () => 'ok', { timeoutMs: 1_000, staleAfterMs: 1_000 }), 'ok');
  assert.equal(existsSync(deadTmp), false, 'dead-owner staging tmp must be cleaned up');
  assert.equal(existsSync(oldZeroTmp), false, 'aged 0-byte staging tmp must be cleaned up');
  assert.equal(existsSync(liveTmp), true, 'live-owner staging tmp must NOT be deleted');
  assert.equal(existsSync(freshZeroTmp), true, 'fresh 0-byte staging tmp must NOT be deleted');
  assert.equal(existsSync(reclaimedDiag), true, '.reclaimed diagnostic file must NEVER be deleted');
});

test('I2 & M3: verifyRecoveredLedger verifies full historical ACKs + payload digests and flags unreadable ledgers honestly', async (t) => {
  const root = tempRoot(t, 'ano-crash-neg-');
  const ledger = await Ledger.open(root, { sessionId: 'neg-1' });
  let firstEventId = '';
  let firstDigest = '';
  try {
    const res = await ledger.createTask('CM-R1-S1', ['src/a.ts'], 'Confirmed task', 'crash-matrix:1:1');
    firstEventId = res.event!.id;
    firstDigest = payloadDigest(res.event!.payload);
  } finally {
    ledger.close();
  }

  // 1. Missing confirmed record must be caught and reported.
  const expected = new Map<string, ConfirmedRecord>([
    ['CM-R1-S1', { seq: 1, kind: 'task.created', key: 'CM-R1-S1', eventId: firstEventId, idemKey: 'crash-matrix:1:1', payloadSha256: firstDigest }],
    ['CM-R1-S2', { seq: 2, kind: 'task.created', key: 'CM-R1-S2', eventId: '01JZZZZZZZZZZZZZZZZZZZZZZZ', idemKey: 'crash-matrix:1:2', payloadSha256: '0'.repeat(64) }],
  ]);
  const missingResult = await verifyRecoveredLedger(root, expected, {
    round: 1,
    workerSessionId: 'neg-1',
    verifierSessionId: 'verify-1',
    continueKey: 'CM-CONT-1',
  });
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.ledgerReadable, true);
  assert.deepEqual(missingResult.missingKeys, ['CM-R1-S2']);
  assert.match(missingResult.reason ?? '', /Lost 1 confirmed record/u);

  // 2. Wrong payload digest on a historical record must be caught.
  const badDigest = new Map<string, ConfirmedRecord>([
    ['CM-R1-S1', { seq: 1, kind: 'task.created', key: 'CM-R1-S1', eventId: firstEventId, idemKey: 'crash-matrix:1:1', payloadSha256: 'f'.repeat(64) }],
  ]);
  const mismatchResult = await verifyRecoveredLedger(root, badDigest, {
    round: 2,
    workerSessionId: 'neg-1',
    verifierSessionId: 'verify-2',
    continueKey: 'CM-CONT-2',
  });
  assert.equal(mismatchResult.ok, false);
  assert.equal(mismatchResult.ledgerReadable, true);
  assert.match(mismatchResult.reason ?? '', /mismatch/u);

  // 3. Corrupting committed segment bytes makes the ledger unreadable (ledgerReadable=false).
  const ledgerDir = join(root, '.ano', 'ledger');
  const segment = listSegmentFiles(ledgerDir)[0]!;
  const segmentPath = join(ledgerDir, segment);
  const original = readFileSync(segmentPath, 'utf8');
  writeFileSync(segmentPath, original.replace('Confirmed task', 'Tampered! task'), 'utf8');

  const onlyFirst = new Map<string, ConfirmedRecord>([
    ['CM-R1-S1', { seq: 1, kind: 'task.created', key: 'CM-R1-S1', eventId: firstEventId, idemKey: 'crash-matrix:1:1', payloadSha256: firstDigest }],
  ]);
  const corruptResult = await verifyRecoveredLedger(root, onlyFirst, {
    round: 3,
    workerSessionId: 'neg-1',
    verifierSessionId: 'verify-3',
    continueKey: 'CM-CONT-3',
  });
  assert.equal(corruptResult.ok, false);
  assert.equal(corruptResult.ledgerReadable, false);
  assert.match(corruptResult.reason ?? '', /LedgerIntegrityError|Corrupt batch/u);
});

test('I3: own partial tail is counted only after truncation and foreign partial tail only when bytes remain untouched', async (t) => {
  const root = tempRoot(t, 'ano-crash-tails-');
  const s1 = await Ledger.open(root, { sessionId: 'own-sess' });
  let r1!: ConfirmedRecord;
  let ownSegPath = '';
  try {
    const res = await s1.createTask('CM-R1-S1', ['src/a.ts'], 'Own task', 'crash-matrix:1:1');
    r1 = { seq: 1, kind: 'task.created', key: 'CM-R1-S1', eventId: res.event!.id, idemKey: 'crash-matrix:1:1', payloadSha256: payloadDigest(res.event!.payload) };
    ownSegPath = s1.segmentPath;
  } finally { s1.close(); }

  const s2 = await Ledger.open(root, { sessionId: 'foreign-sess' });
  let r2!: ConfirmedRecord;
  let foreignSegPath = '';
  try {
    const res = await s2.createTask('CM-R1-S2', ['src/b.ts'], 'Foreign task', 'crash-matrix:1:2');
    r2 = { seq: 2, kind: 'task.created', key: 'CM-R1-S2', eventId: res.event!.id, idemKey: 'crash-matrix:1:2', payloadSha256: payloadDigest(res.event!.payload) };
    foreignSegPath = s2.segmentPath;
  } finally { s2.close(); }

  const ownCommittedSize = statSync(ownSegPath).size;
  appendFileSync(ownSegPath, '{"record":"batch.begin","batch_id":"partial-own","event_count":1}\n{"truncated');
  appendFileSync(foreignSegPath, '{"record":"batch.begin","batch_id":"partial-foreign","event_count":1}\n{"truncated');
  const foreignBeforeBytes = readFileSync(foreignSegPath);

  const expected = new Map<string, ConfirmedRecord>([[r1.key, r1], [r2.key, r2]]);
  const verified = await verifyRecoveredLedger(root, expected, {
    round: 1,
    workerSessionId: 'own-sess',
    verifierSessionId: 'own-sess',
    continueKey: 'CM-CONT-1',
  });
  assert.equal(verified.ok, true, verified.reason);
  assert.equal(verified.truncatedOwnTail, true);
  assert.equal(verified.ignoredForeignTails, 1);
  // Own segment grew only with CM-CONT-1 after truncating the partial tail, never retaining the partial bytes.
  assert.equal(readFileSync(ownSegPath, 'utf8').includes('partial-own'), false);
  assert.ok(statSync(ownSegPath).size > ownCommittedSize);
  // Foreign segment bytes remained strictly identical.
  assert.deepEqual(readFileSync(foreignSegPath), foreignBeforeBytes);
});

test('I1 & M3: natural exit, safety timeout, and spawn failures are explicitly rejected and counted honestly', async () => {
  // 1. Natural exit before kill must fail with naturalExits=1 and unverifiedConfirmedWrites=confirmedWrites.
  const natural = await runCrashMatrix({
    rounds: 1,
    seed: 99,
    concurrency: 1,
    batchSize: 1,
    maxDelayMs: 500,
    workerExtraArgs: ['--exit-after-acks', '1'],
  });
  assert.equal(natural.ok, false);
  assert.equal(natural.naturalExits, 1);
  assert.equal(natural.expectedKills, 0);
  assert.equal(natural.roundsFailed, 1);
  assert.equal(natural.verifiedConfirmedWrites, 0);
  assert.equal(natural.unverifiedConfirmedWrites, natural.confirmedWrites);
  assert.equal(natural.failures[0]?.outcome, 'natural_exit');

  // 2. Safety timeout firing must fail with timeoutKills=1 (never counted as passed!).
  const timedOut = await runCrashMatrix({
    rounds: 1,
    seed: 99,
    concurrency: 1,
    batchSize: 1,
    maxDelayMs: 10,
    safetyTimeoutMs: 600,
    workerExtraArgs: ['--hang-before-ready'],
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.timeoutKills, 1);
  assert.equal(timedOut.expectedKills, 0);
  assert.equal(timedOut.roundsFailed, 1);
  assert.equal(timedOut.failures[0]?.outcome, 'timeout_kill');

  // 3. Spawn failure must fail cleanly within bounds with spawnFailures=1.
  const badSpawn = await runCrashMatrix({
    rounds: 1,
    seed: 99,
    concurrency: 1,
    batchSize: 1,
    maxDelayMs: 10,
    workerExecPath: join(tmpdir(), 'nonexistent-node-binary-for-ano-test'),
  });
  assert.equal(badSpawn.ok, false);
  assert.equal(badSpawn.spawnFailures, 1);
  assert.equal(badSpawn.expectedKills, 0);
  assert.equal(badSpawn.roundsFailed, 1);
  assert.equal(badSpawn.failures[0]?.outcome, 'spawn_failed');
});

test('normalizeSeed handles numeric and string seeds deterministically', () => {
  assert.equal(normalizeSeed(20270102), 20270102);
  assert.equal(normalizeSeed('20270102'), 20270102);
  assert.equal(normalizeSeed('s2-seed'), normalizeSeed('s2-seed'));
  assert.notEqual(normalizeSeed('s2-seed-a'), normalizeSeed('s2-seed-b'));
  assert.throws(() => normalizeSeed(-1), RangeError);
});

test('runCrashMatrix executes real forced-kill rounds and returns machine-readable report', async (t) => {
  const outRoot = tempRoot(t, 'ano-crash-report-');
  const outPath = join(outRoot, 'report.json');
  const report = await runCrashMatrix({
    rounds: 8,
    seed: 12345,
    concurrency: 2,
    batchSize: 4,
    maxDelayMs: 25,
    outPath,
  });
  assert.equal(report.schema, 'ano.crash-matrix.v1');
  assert.equal(report.ok, true, JSON.stringify(report.failures));
  assert.equal(report.roundsRequested, 8);
  assert.equal(report.roundsCompleted, 8);
  assert.equal(report.roundsPassed, 8);
  assert.equal(report.roundsFailed, 0);
  assert.equal(report.expectedKills, 8);
  assert.equal(report.forcedKills, 8);
  assert.equal(report.timeoutKills, 0);
  assert.equal(report.naturalExits, 0);
  assert.equal(report.spawnFailures, 0);
  assert.equal(report.killFailures, 0);
  assert.equal(report.lostConfirmedWrites, 0);
  assert.equal(report.unverifiedConfirmedWrites, 0);
  assert.equal(report.verifiedConfirmedWrites, report.confirmedWrites);
  assert.equal(report.continueWriteChecks, 8);
  assert.ok(report.confirmedWrites > 0, 'at least one write must be confirmed across 8 rounds');
  assert.deepEqual(JSON.parse(readFileSync(outPath, 'utf8')), report);
});
