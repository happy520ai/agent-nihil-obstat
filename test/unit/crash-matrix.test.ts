import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { withFileLockSync } from '../../src/core/lock.ts';
import { listSegmentFiles } from '../../src/ledger/append.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
import {
  normalizeSeed,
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

test('lock acquisition falls back cleanly when the filesystem reports ENOTSUP on linkSync', (t) => {
  const root = tempRoot(t, 'ano-lock-fallback-');
  const lockPath = join(root, '.views.lock');

  const mock = t.mock.method(fs, 'linkSync', () => {
    throw Object.assign(new Error('ENOTSUP: operation not supported, link'), { code: 'ENOTSUP' });
  });
  syncBuiltinESMExports();
  try {
    let seen = '';
    const value = withFileLockSync(lockPath, () => {
      seen = readFileSync(lockPath, 'utf8');
      return 'ok';
    }, { timeoutMs: 500 });
    assert.equal(value, 'ok');
    assert.equal((JSON.parse(seen) as { version: number }).version, 2);
    assert.ok(mock.mock.callCount() >= 1, 'linkSync must be attempted before falling back');
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(readdirSync(root), []);
});

test('verifyRecoveredLedger fails closed when a confirmed write is missing or a segment is corrupted', async (t) => {
  const root = tempRoot(t, 'ano-crash-neg-');
  const ledger = await Ledger.open(root, { sessionId: 'neg-1' });
  let firstEventId = '';
  try {
    const res = await ledger.createTask('CM-R1-S1', ['src/a.ts'], 'Confirmed task', 'crash-matrix:1:1');
    firstEventId = res.event!.id;
  } finally {
    ledger.close();
  }

  // 1. Missing confirmed record must be caught and reported.
  const expected = new Map<string, ConfirmedRecord>([
    ['CM-R1-S1', { seq: 1, kind: 'task.created', key: 'CM-R1-S1', eventId: firstEventId, idemKey: 'crash-matrix:1:1' }],
    ['CM-R1-S2', { seq: 2, kind: 'task.created', key: 'CM-R1-S2', eventId: '01JZZZZZZZZZZZZZZZZZZZZZZZ', idemKey: 'crash-matrix:1:2' }],
  ]);
  const missingResult = await verifyRecoveredLedger(root, expected, {
    round: 1,
    workerSessionId: 'neg-1',
    verifierSessionId: 'verify-1',
    continueKey: 'CM-CONT-1',
  });
  assert.equal(missingResult.ok, false);
  assert.deepEqual(missingResult.missingKeys, ['CM-R1-S2']);
  assert.match(missingResult.reason ?? '', /Lost 1 confirmed record/u);

  // 2. Corrupting committed segment bytes must be caught (broken checksum / integrity).
  const ledgerDir = join(root, '.ano', 'ledger');
  const segment = listSegmentFiles(ledgerDir)[0]!;
  const segmentPath = join(ledgerDir, segment);
  const original = readFileSync(segmentPath, 'utf8');
  writeFileSync(segmentPath, original.replace('Confirmed task', 'Tampered! task'), 'utf8');

  const onlyFirst = new Map<string, ConfirmedRecord>([
    ['CM-R1-S1', { seq: 1, kind: 'task.created', key: 'CM-R1-S1', eventId: firstEventId, idemKey: 'crash-matrix:1:1' }],
  ]);
  const corruptResult = await verifyRecoveredLedger(root, onlyFirst, {
    round: 2,
    workerSessionId: 'neg-1',
    verifierSessionId: 'verify-2',
    continueKey: 'CM-CONT-2',
  });
  assert.equal(corruptResult.ok, false);
  assert.match(corruptResult.reason ?? '', /LedgerIntegrityError|Corrupt batch/u);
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
  assert.equal(report.forcedKills, 8);
  assert.equal(report.lostConfirmedWrites, 0);
  assert.equal(report.verifiedConfirmedWrites, report.confirmedWrites);
  assert.equal(report.continueWriteChecks, 8);
  assert.ok(report.confirmedWrites > 0, 'at least one write must be confirmed across 8 rounds');
  assert.deepEqual(JSON.parse(readFileSync(outPath, 'utf8')), report);
});
