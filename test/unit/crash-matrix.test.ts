import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs, { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
  const deadRaw = JSON.stringify({ version: 2, token: randomUUID(), pid: deadPid, startedAt: Date.now() - 10_000, processIdentity: 'dead-b2' });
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

  // Deterministic slot-exclusion proof: while contender A holds slot 0 inside
  // beforeReclaim, contender B must see slot 0 live and time out without stealing.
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

  // Crashed slot-0 reclaimer recovery: next contender advances to slot 1 and cleans up both slots.
  const root3 = tempRoot(t, 'ano-lock-b2-dead-slot0-');
  const lockPath3 = join(root3, '.views.lock');
  writeFileSync(lockPath3, deadRaw);
  const digest = createHash('sha256').update(deadRaw).digest('hex').slice(0, 16);
  const deadSlot0 = `${lockPath3}.reclaim.${digest}.0`;
  writeFileSync(deadSlot0, JSON.stringify({ version: 2, token: randomUUID(), pid: deadPid, startedAt: Date.now() - 5_000, processIdentity: 'dead-slot-0' }));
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
  writeFileSync(lockPath, JSON.stringify({ version: 2, token: randomUUID(), pid: deadPid, startedAt: Date.now() - 10_000, processIdentity: 'dead-mp' }));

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

  // Register exit and error listeners immediately upon spawn (before waiting on the barrier).
  const childPromises = Array.from({ length: 4 }, (_, index) => {
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', workerCode, lockPath, tracePath, barrierPath, `P${index}`],
      { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    return new Promise<{ code: number | null; stderr: string; error?: Error }>((resolveExit) => {
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => { stderr += chunk; });
      child.once('error', (error) => resolveExit({ code: null, stderr, error }));
      child.once('exit', (code) => resolveExit({ code, stderr }));
    });
  });

  await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
  writeFileSync(barrierPath, 'go');

  const results = await Promise.all(childPromises);
  for (const res of results) {
    assert.equal(res.error, undefined, res.error?.message);
    assert.equal(res.code, 0, res.stderr);
  }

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

test('M2: stale UUID staging files are cleaned up while unrelated same-prefix .tmp files, live staging, and .reclaimed files stay intact', (t) => {
  const root = tempRoot(t, 'ano-lock-staging-gc-');
  const lockPath = join(root, 'mutex');
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  const ownId = readProcessIdentity(process.pid);
  assert.ok(ownId);

  const deadUuid = randomUUID();
  const liveUuid = randomUUID();
  const oldZeroUuid = randomUUID();
  const freshZeroUuid = randomUUID();
  const mismatchedUuid = randomUUID();
  const orphanSlotDigest = '0123456789abcdef';

  const deadTmp = join(root, `mutex.${deadUuid}.tmp`);
  const liveTmp = join(root, `mutex.${liveUuid}.tmp`);
  const oldZeroTmp = join(root, `mutex.${oldZeroUuid}.tmp`);
  const freshZeroTmp = join(root, `mutex.${freshZeroUuid}.tmp`);
  const deadOrphanSlot = join(root, `mutex.reclaim.${orphanSlotDigest}.0`);
  const reclaimedDiag = join(root, 'mutex.prev.reclaimed');

  // Unrelated same-prefix files that MUST NEVER be deleted:
  const reportTmp = join(root, 'mutex.report.tmp');
  const placeholderTmp = join(root, 'mutex.placeholder.tmp');
  const wrongTokenTmp = join(root, `mutex.${mismatchedUuid}.tmp`);
  const badReclaimFile = join(root, 'mutex.reclaim.nothex.0');

  const oldSec = (Date.now() - 120_000) / 1_000;
  writeFileSync(deadTmp, JSON.stringify({ version: 2, token: deadUuid, pid: deadPid, startedAt: Date.now() - 10_000, processIdentity: 'dead' }));
  writeFileSync(liveTmp, JSON.stringify({ version: 2, token: liveUuid, pid: process.pid, startedAt: Date.now(), processIdentity: ownId.key }));
  writeFileSync(oldZeroTmp, '');
  utimesSync(oldZeroTmp, oldSec, oldSec);
  writeFileSync(freshZeroTmp, '');
  writeFileSync(deadOrphanSlot, JSON.stringify({ version: 2, token: randomUUID(), pid: deadPid, startedAt: Date.now() - 10_000, processIdentity: 'dead' }));
  writeFileSync(reclaimedDiag, '{"diagnostic":true}');

  writeFileSync(reportTmp, JSON.stringify({ version: 2, token: 'report', pid: deadPid, startedAt: Date.now() - 10_000 }));
  writeFileSync(placeholderTmp, '');
  utimesSync(placeholderTmp, oldSec, oldSec);
  writeFileSync(wrongTokenTmp, JSON.stringify({ version: 2, token: randomUUID(), pid: deadPid, startedAt: Date.now() - 10_000 }));
  writeFileSync(badReclaimFile, JSON.stringify({ version: 2, token: randomUUID(), pid: deadPid, startedAt: Date.now() - 10_000 }));

  assert.equal(withFileLockSync(lockPath, () => 'ok', { timeoutMs: 1_000, staleAfterMs: 1_000 }), 'ok');
  assert.equal(existsSync(deadTmp), false, 'dead-owner UUID staging tmp must be cleaned up');
  assert.equal(existsSync(oldZeroTmp), false, 'aged 0-byte UUID staging tmp must be cleaned up');
  assert.equal(existsSync(deadOrphanSlot), false, 'dead orphan reclaim slot must be cleaned up');
  assert.equal(existsSync(liveTmp), true, 'live-owner UUID staging tmp must NOT be deleted');
  assert.equal(existsSync(freshZeroTmp), true, 'fresh 0-byte UUID staging tmp must NOT be deleted');
  assert.equal(existsSync(reclaimedDiag), true, '.reclaimed diagnostic file must NEVER be deleted');
  assert.equal(existsSync(reportTmp), true, 'same-prefix non-UUID file mutex.report.tmp must NEVER be deleted');
  assert.equal(existsSync(placeholderTmp), true, 'same-prefix non-UUID 0-byte file mutex.placeholder.tmp must NEVER be deleted');
  assert.equal(existsSync(wrongTokenTmp), true, 'staging file whose internal token mismatches filename UUID must NEVER be deleted');
  assert.equal(existsSync(badReclaimFile), true, 'non-hex reclaim filename must NEVER be deleted');
});

test('I2 & M3: verifyRecoveredLedger verifies historical ACKs, in-flight records across reopen, and SQLite view projections', async (t) => {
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
  assert.deepEqual(missingResult.verifiedKeys, ['CM-R1-S1']);
  assert.match(missingResult.reason ?? '', /Lost 1 confirmed record/u);

  // 2. Wrong payload digest on a historical record must be reported in mismatchedKeys (never verifiedKeys).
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
  assert.deepEqual(mismatchResult.verifiedKeys, []);
  assert.deepEqual(mismatchResult.mismatchedKeys, ['CM-R1-S1']);
  assert.match(mismatchResult.reason ?? '', /mismatch/u);

  // 3. In-flight record committed in a second segment disappearing right before post-continue reopen MUST be caught!
  const rootInFlight = tempRoot(t, 'ano-crash-inflight-neg-');
  const sA = await Ledger.open(rootInFlight, { sessionId: 'ack-sess' });
  let ackRec!: ConfirmedRecord;
  try {
    const r = await sA.createTask('CM-R1-S1', ['src/a.ts'], 'Acked task', 'crash-matrix:1:1');
    ackRec = { seq: 1, kind: 'task.created', key: 'CM-R1-S1', eventId: r.event!.id, idemKey: 'crash-matrix:1:1', payloadSha256: payloadDigest(r.event!.payload) };
  } finally { sA.close(); }
  const sB = await Ledger.open(rootInFlight, { sessionId: 'inflight-sess' });
  let inFlightSegPath = '';
  try {
    await sB.createTask('CM-R1-S2', ['src/b.ts'], 'In-flight task', 'crash-matrix:1:2');
    inFlightSegPath = sB.segmentPath;
  } finally { sB.close(); }
  const inFlightDisappear = await verifyRecoveredLedger(rootInFlight, new Map([[ackRec.key, ackRec]]), {
    round: 1,
    workerSessionId: 'inflight-sess',
    verifierSessionId: 'verify-inflight',
    continueKey: 'CM-CONT-1',
    onBeforeContinueReopen: () => {
      // Remove the in-flight segment and delete views.db so post-continue reopen observes CM-R1-S2 missing!
      rmSync(inFlightSegPath);
      const viewsDb = join(rootInFlight, '.ano', 'cache', 'views.db');
      if (existsSync(viewsDb)) rmSync(viewsDb);
    },
  });
  assert.equal(inFlightDisappear.ok, false);
  assert.ok(
    inFlightDisappear.missingKeys.includes('CM-R1-S2') || /observed segment|missing/iu.test(inFlightDisappear.reason ?? ''),
    `expected in-flight disappearance to be caught, got: ${JSON.stringify(inFlightDisappear)}`,
  );

  // 4. SQLite view projection tampering (e.g. altered task title in views.db with warm checkpoint) is caught!
  const rootViewTamper = tempRoot(t, 'ano-crash-view-tamper-');
  const sV = await Ledger.open(rootViewTamper, { sessionId: 'view-sess' });
  let viewRec!: ConfirmedRecord;
  try {
    const r = await sV.createTask('CM-R1-S1', ['src/v.ts'], 'True title', 'crash-matrix:1:1');
    viewRec = { seq: 1, kind: 'task.created', key: 'CM-R1-S1', eventId: r.event!.id, idemKey: 'crash-matrix:1:1', payloadSha256: payloadDigest(r.event!.payload) };
    await sV.saveCheckpoint();
  } finally { sV.close(); }
  const db = new DatabaseSync(join(rootViewTamper, '.ano', 'cache', 'views.db'));
  try {
    db.prepare('UPDATE tasks SET title = ? WHERE id = ?').run('Corrupted SQLite Title', 'CM-R1-S1');
  } finally { db.close(); }
  const viewCheck = await verifyRecoveredLedger(rootViewTamper, new Map([[viewRec.key, viewRec]]), {
    round: 1,
    workerSessionId: 'view-sess',
    verifierSessionId: 'verify-view',
    continueKey: 'CM-CONT-1',
  });
  assert.equal(viewCheck.ok, false);
  assert.deepEqual(viewCheck.mismatchedKeys, ['CM-R1-S1']);
  assert.match(viewCheck.reason ?? '', /SQLite task projection mismatch/u);

  // 5. Corrupting committed segment bytes makes the ledger unreadable (ledgerReadable=false).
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
  assert.equal(readFileSync(ownSegPath, 'utf8').includes('partial-own'), false);
  assert.ok(statSync(ownSegPath).size > ownCommittedSize);
  assert.deepEqual(readFileSync(foreignSegPath), foreignBeforeBytes);

  // Checkpoint fast-open edge case (reproduces Linux round 450):
  // When a foreign session saves views.checkpoint.json while `own-fast` has a
  // partial tail, `own-fast` opens via the checkpoint fast path and truncates
  // its own tail on its first write (continue-write). verifyRecoveredLedger
  // proves the deferred truncation happened cleanly with zero data loss.
  const fastRoot = tempRoot(t, 'ano-tail-fast-open-');
  const fastOwn = await Ledger.open(fastRoot, { sessionId: 'own-fast' });
  let fastSegPath = '';
  let fastRec!: ConfirmedRecord;
  try {
    const res = await fastOwn.createTask('CM-R450-S1', ['src/fast.ts'], 'Committed before tail', 'crash-matrix:450:1');
    fastRec = { seq: 1, kind: 'task.created', key: 'CM-R450-S1', eventId: res.event!.id, idemKey: 'crash-matrix:450:1', payloadSha256: payloadDigest(res.event!.payload) };
    fastSegPath = fastOwn.segmentPath;
  } finally { fastOwn.close(); }
  appendFileSync(fastSegPath, '{"record":"batch.begin","batch_id":"partial-fast","event_count":1}\n{"truncated');
  // Foreign session opens cold, ignores own-fast's tail, and persists views.checkpoint.json!
  const foreignCp = await Ledger.open(fastRoot, { sessionId: 'foreign-cp' });
  foreignCp.close();

  const fastRes = await verifyRecoveredLedger(fastRoot, new Map([[fastRec.key, fastRec]]), {
    round: 450,
    workerSessionId: 'own-fast',
    verifierSessionId: 'own-fast',
    continueKey: 'CM-CONT-450',
  });
  assert.equal(fastRes.ok, true, fastRes.reason);
  assert.equal(fastRes.truncatedOwnTail, true, 'deferred own-tail truncation on first write must be verified and counted');
  assert.equal(readFileSync(fastSegPath, 'utf8').includes('partial-fast'), false);
});

test('I1 & M3: natural exit, safety timeout, and spawn failures are explicitly rejected and preserve verified+lost+unverified===confirmed', async () => {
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
  assert.equal(natural.verifiedConfirmedWrites + natural.lostConfirmedWrites + natural.unverifiedConfirmedWrites, natural.confirmedWrites);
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
  assert.equal(timedOut.verifiedConfirmedWrites + timedOut.lostConfirmedWrites + timedOut.unverifiedConfirmedWrites, timedOut.confirmedWrites);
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
  assert.equal(badSpawn.verifiedConfirmedWrites + badSpawn.lostConfirmedWrites + badSpawn.unverifiedConfirmedWrites, badSpawn.confirmedWrites);
  assert.equal(badSpawn.failures[0]?.outcome, 'spawn_failed');
});

test('I1 residual: CLI exits promptly with non-zero code, records unkilledPid, and preserves temp root when all kill attempts fail', async (t) => {
  const dir = tempRoot(t, 'ano-kill-failed-cli-');
  const scriptPath = resolve(fileURLToPath(new URL('../../scripts/crash-matrix.ts', import.meta.url)));
  const pidFile = join(dir, 'worker-pid.txt');

  // Preload hook injected ONLY into the parent CLI process: forces both
  // ChildProcess.prototype.kill and spawnSync('taskkill', ...) to fail so the
  // runner exhausts all termination paths against a living worker.
  const preloadPath = join(dir, 'block-kill.mjs');
  writeFileSync(preloadPath, `
    import childProcess, { ChildProcess } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const pidFile = ${JSON.stringify(pidFile)};
    ChildProcess.prototype.kill = function () {
      if (typeof this.pid === 'number') {
        try { writeFileSync(pidFile, String(this.pid)); } catch {}
      }
      return false;
    };
    const origSpawnSync = childProcess.spawnSync;
    childProcess.spawnSync = function (cmd, ...rest) {
      if (String(cmd).toLowerCase() === 'taskkill') {
        return { pid: 0, output: [null, '', 'stubbed taskkill failure'], stdout: '', stderr: 'stubbed taskkill failure', status: 1, signal: null };
      }
      return origSpawnSync.call(this, cmd, ...rest);
    };
    syncBuiltinESMExports();
  `);

  let preservedRoot: string | undefined;
  onCleanup(t, () => {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      if (Number.isSafeInteger(pid) && pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
      }
    }
    if (preservedRoot !== undefined && existsSync(preservedRoot)) {
      rmSync(preservedRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  // Run the actual CLI entrypoint as an independent parent process; must exit
  // cleanly within 12s (kill teardown budget is 3s on POSIX / 6s on Windows)
  // rather than hanging forever on the unkilled worker's ProcessWrap.
  const start = Date.now();
  const cli = spawn(
    process.execPath,
    [
      '--import',
      pathToFileURL(preloadPath).href,
      scriptPath,
      '--rounds', '1',
      '--batch-size', '1',
      '--concurrency', '1',
      '--max-delay-ms', '0',
      '--safety-timeout-ms', '800',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );

  let stdout = '';
  let stderr = '';
  cli.stdout.setEncoding('utf8');
  cli.stderr.setEncoding('utf8');
  cli.stdout.on('data', (chunk: string) => { stdout += chunk; });
  cli.stderr.on('data', (chunk: string) => { stderr += chunk; });

  const cliOutcome = await new Promise<{ timedOut: boolean; exitCode: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    const timer = setTimeout(() => {
      try { cli.kill('SIGKILL'); } catch { /* ignore */ }
      resolveExit({ timedOut: true, exitCode: null, signal: null });
    }, 12_000);
    cli.once('close', (exitCode, signal) => {
      clearTimeout(timer);
      resolveExit({ timedOut: false, exitCode, signal });
    });
  });

  const elapsed = Date.now() - start;
  assert.equal(cliOutcome.timedOut, false, `parent CLI hung for ${elapsed}ms instead of exiting promptly after kill_failed (stderr=${stderr})`);
  assert.equal(cliOutcome.exitCode, 1, `parent CLI must exit with code 1, got ${cliOutcome.exitCode} (stderr=${stderr})`);

  const report = JSON.parse(stdout) as {
    ok: boolean;
    killFailures: number;
    failures: Array<{ outcome: string; unkilledPid?: number; root: string; reason: string }>;
  };
  assert.equal(report.ok, false);
  assert.equal(report.killFailures, 1);
  assert.equal(report.failures.length, 1);
  const failure = report.failures[0]!;
  assert.equal(failure.outcome, 'kill_failed');
  assert.equal(typeof failure.unkilledPid, 'number', `must record unkilledPid, got: ${JSON.stringify(failure)}`);
  assert.ok(failure.unkilledPid! > 0);
  assert.match(failure.reason, new RegExp(`pid=${failure.unkilledPid}`, 'u'));
  preservedRoot = failure.root;
  assert.equal(existsSync(failure.root), true, 'temp ledger root must be preserved when writer cannot be confirmed stopped');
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
