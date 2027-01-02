import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { defaultConfigText, writeDefaultConfig } from '../../src/core/config.ts';
import { appendAtomically, listSegmentFiles } from '../../src/ledger/append.ts';
import { ARCHIVE_DIR_NAME } from '../../src/ledger/checkpoint.ts';
import { Ledger, LedgerIntegrityError } from '../../src/ledger/ledger.ts';
import { ledgerSourceCursorKey } from '../../src/ledger/source-read.ts';
import { onCleanup } from '../helpers/cleanup.ts';
import { modelPowerLoss, type PowerLossModel } from '../helpers/power-loss.ts';

function project(t: TestContext): { root: string; scratch: string } {
  const base = mkdtempSync(join(tmpdir(), 'ano-power-loss-'));
  onCleanup(t, () => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'project');
  const scratch = join(base, 'states');
  mkdirSync(root);
  mkdirSync(scratch);
  return { root, scratch };
}

function model(t: TestContext, root: string, scratch: string): PowerLossModel {
  const powerLoss = modelPowerLoss(root, scratch);
  onCleanup(t, () => powerLoss.stop());
  return powerLoss;
}

async function openLedger(t: TestContext, root: string, sessionId: string): Promise<Ledger> {
  const ledger = await Ledger.open(root, { sessionId });
  onCleanup(t, () => ledger.close());
  return ledger;
}

/** Each possible disk state must hold every acknowledged task and accept new ones. */
async function assertSurvives(states: readonly string[], expected: readonly string[]): Promise<void> {
  assert.ok(states.length > 0);
  for (const state of states) {
    const ledger = await Ledger.open(state, { sessionId: 'after-power-loss' });
    try {
      const found = ledger.getTasks().map((task) => task.id).sort();
      assert.deepEqual(found, [...expected].sort(), `acknowledged tasks after power loss in ${state}`);
      await ledger.createTask('T-AFTER', ['src/after.ts']);
      assert.equal(ledger.getTasks().length, expected.length + 1);
    } finally { ledger.close(); }
  }
}

test('an acknowledged record survives power loss: new project, next append and new session', async (t) => {
  const { root, scratch } = project(t);
  const powerLoss = model(t, root, scratch);
  const first = await openLedger(t, root, 'session-a');
  await first.createTask('T-1', ['src/a.ts']);
  await assertSurvives(powerLoss.crash(), ['T-1']);

  const afterFirst = powerLoss.directorySyncs();
  await first.createTask('T-2', ['src/b.ts']);
  await assertSurvives(powerLoss.crash(), ['T-1', 'T-2']);
  assert.deepEqual(powerLoss.directorySyncs(), afterFirst, 'only the first append of an instance pays for directory fsyncs');

  const second = await openLedger(t, root, 'session-b');
  await second.createTask('T-3', ['src/c.ts']);
  await assertSurvives(powerLoss.crash(), ['T-1', 'T-2', 'T-3']);
});

test('archiving a segment never leaves a state without either copy', async (t) => {
  const { root, scratch } = project(t);
  const cold = await openLedger(t, root, 'cold');
  await cold.createTask('T-COLD', ['src/a.ts']);
  cold.close();
  const active = await openLedger(t, root, 'active');
  await active.createTask('T-LIVE', ['src/b.ts']);
  const coldName = listSegmentFiles(active.ledgerDir).find((name) => name.endsWith('-cold.jsonl'))!;

  const powerLoss = model(t, root, scratch);
  await active.archiveColdSegments([coldName]);
  await assertSurvives(powerLoss.crash(), ['T-COLD', 'T-LIVE']);
});

test('a retry answered from a killed writer\'s batch is durable before it is acknowledged', async (t) => {
  const { root, scratch } = project(t);
  const writer = await openLedger(t, root, 'killed');
  await writer.createTask('T-1', ['src/a.ts']);
  writer.close();
  const bytes = readFileSync(writer.segmentPath);
  const donor = await openLedger(t, root, 'killed');
  await donor.createTask('T-2', ['src/b.ts']);
  donor.close();
  const batch = readFileSync(writer.segmentPath).subarray(bytes.length);
  writeFileSync(writer.segmentPath, bytes);

  // The writer was killed after write() and before fsync(), still holding its lock.
  const powerLoss = model(t, root, scratch);
  appendFileSync(writer.segmentPath, batch);
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  writeFileSync(join(root, '.ano', 'cache', '.views.lock'), JSON.stringify({ version: 2, token: 'dead', pid: dead, startedAt: Date.now(), processIdentity: 'dead' }));

  const retry = await openLedger(t, root, 'retry');
  assert.equal((await retry.createTask('T-2', ['src/b.ts'])).duplicate, true);
  await assertSurvives(powerLoss.crash(), ['T-1', 'T-2']);
});

test('a failed directory fsync rejects the record, and the retry succeeds', async (t) => {
  const { root, scratch } = project(t);
  const powerLoss = model(t, root, scratch);
  const ledger = await openLedger(t, root, 'session-a');
  powerLoss.failDirectorySync(Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' }));
  await assert.rejects(ledger.createTask('T-1', ['src/a.ts']), { code: 'EIO' });
  assert.deepEqual(ledger.getTasks(), []);

  powerLoss.failDirectorySync(undefined);
  await ledger.createTask('T-1', ['src/a.ts']);
  await assertSurvives(powerLoss.crash(), ['T-1']);
});

test('a filesystem without directory fsync still accepts records', async (t) => {
  const { root, scratch } = project(t);
  const powerLoss = model(t, root, scratch);
  const ledger = await openLedger(t, root, 'session-a');
  powerLoss.failDirectorySync(Object.assign(new Error('EINVAL: invalid argument, fsync'), { code: 'EINVAL' }));
  await ledger.createTask('T-1', ['src/a.ts']);
  assert.equal(ledger.getTasks().length, 1);
});

test('the default config is complete after power loss', async (t) => {
  const { root, scratch } = project(t);
  const powerLoss = model(t, root, scratch);
  assert.equal((await writeDefaultConfig(root)).written, true);
  for (const state of powerLoss.crash()) {
    assert.equal(readFileSync(join(state, '.ano', 'config.toml'), 'utf8'), defaultConfigText());
  }
  assert.deepEqual(readdirSync(join(root, '.ano')), ['config.toml']);
});

test('the source-read cursor key survives power loss', (t) => {
  const { root, scratch } = project(t);
  const powerLoss = model(t, root, scratch);
  const key = ledgerSourceCursorKey(root);
  assert.equal(key.length, 32);
  for (const state of powerLoss.crash()) {
    assert.deepEqual(ledgerSourceCursorKey(state), key);
  }
});

test('a direct appendAtomically into new directories syncs every created parent', (t) => {
  const { root, scratch } = project(t);
  const powerLoss = model(t, root, scratch);
  const segment = join(root, '.ano', 'ledger', '2027-01-02T00-00-00-000Z-direct.jsonl');
  const payload = Buffer.from('{"hello":1}\n', 'utf8');
  appendAtomically(segment, payload);
  for (const state of powerLoss.crash()) {
    assert.deepEqual(readFileSync(join(state, '.ano', 'ledger', '2027-01-02T00-00-00-000Z-direct.jsonl')), payload);
  }
});

test('B1: archiving recovers cleanly from crashes after rename, during syncDirectories, and after unlink', async (t) => {
  const { root, scratch } = project(t);
  const cold = await openLedger(t, root, 'cold');
  await cold.createTask('T-COLD', ['src/a.ts']);
  cold.close();
  const active = await openLedger(t, root, 'active');
  await active.createTask('T-LIVE', ['src/b.ts']);
  const coldName = listSegmentFiles(active.ledgerDir).find((name) => name.endsWith('-cold.jsonl'))!;

  const powerLoss = model(t, root, scratch);
  let afterArchiveRenameStates: string[] = [];
  let afterLiveUnlinkStates: string[] = [];

  powerLoss.onAfterRename((_oldPath, newPath) => {
    if (newPath.endsWith(`${coldName}.gz`)) afterArchiveRenameStates = powerLoss.crash();
  });
  powerLoss.onAfterUnlink((targetPath) => {
    if (targetPath.endsWith(coldName)) afterLiveUnlinkStates = powerLoss.crash();
  });

  // 1. Inject EIO during archive syncDirectories: both copies remain on disk.
  powerLoss.failDirectorySync(Object.assign(new Error('EIO: archive dir sync'), { code: 'EIO' }), {
    path: '.ano/ledger/archive',
    onCall: 1,
  });
  await assert.rejects(active.archiveColdSegments([coldName]), { code: 'EIO' });
  assert.ok(afterArchiveRenameStates.length > 0, 'captured crash states right after archive rename');
  assert.equal(existsSync(join(active.ledgerDir, coldName)), true, 'live segment stays intact when archive sync fails');
  assert.equal(existsSync(join(active.ledgerDir, ARCHIVE_DIR_NAME, `${coldName}.gz`)), true, 'archive copy stays on disk');

  // Clear EIO: every crash state captured right after rename (including dual-copy) must open cleanly.
  powerLoss.failDirectorySync(undefined);
  await assertSurvives(afterArchiveRenameStates, ['T-COLD', 'T-LIVE']);

  // The live project itself (with dual copies from EIO) must also recover cleanly on reopen.
  active.close();
  const recovered = await openLedger(t, root, 'recovered');
  assert.deepEqual(recovered.getTasks().map((task) => task.id).sort(), ['T-COLD', 'T-LIVE']);
  await recovered.createTask('T-POST', ['src/post.ts']);
  assert.equal(recovered.getTasks().length, 3);
  recovered.close();

  // 2. Archive a second cold segment and capture crash states right after unlinkSync (before final ledgerDir sync).
  const cold2 = await openLedger(t, root, 'cold2');
  await cold2.createTask('T-COLD-2', ['src/c.ts']);
  cold2.close();
  const active2 = await openLedger(t, root, 'active2');
  const cold2Name = listSegmentFiles(active2.ledgerDir).find((name) => name.endsWith('-cold2.jsonl'))!;
  afterLiveUnlinkStates = [];
  powerLoss.onAfterRename(undefined);
  powerLoss.onAfterUnlink((targetPath) => {
    if (targetPath.endsWith(cold2Name)) afterLiveUnlinkStates = powerLoss.crash();
  });
  await active2.archiveColdSegments([cold2Name]);
  assert.ok(afterLiveUnlinkStates.length > 0, 'captured crash states right after live unlink');
  await assertSurvives(afterLiveUnlinkStates, ['T-COLD', 'T-COLD-2', 'T-LIVE', 'T-POST']);
});

test('B1: mismatched or corrupt duplicate live and archived segments still fail closed', async (t) => {
  const { root } = project(t);
  const ledger = await openLedger(t, root, 'cold');
  await ledger.createTask('T-1', ['src/a.ts']);
  const coldName = listSegmentFiles(ledger.ledgerDir)[0]!;
  ledger.close();

  const livePath = join(root, '.ano', 'ledger', coldName);
  const archiveDir = join(root, '.ano', 'ledger', ARCHIVE_DIR_NAME);
  const archivePath = join(archiveDir, `${coldName}.gz`);
  mkdirSync(archiveDir, { recursive: true });

  // 1. Mismatched archive payload must fail closed and preserve both files.
  writeFileSync(archivePath, gzipSync(Buffer.from('different bytes\n', 'utf8')));
  await assert.rejects(Ledger.open(root, { sessionId: 'reader-mismatch' }), LedgerIntegrityError);
  assert.equal(existsSync(livePath), true);
  assert.equal(existsSync(archivePath), true);

  // 2. Corrupt gzip archive must fail closed and preserve both files.
  writeFileSync(archivePath, Buffer.from('not-gzip'));
  await assert.rejects(Ledger.open(root, { sessionId: 'reader-corrupt' }), LedgerIntegrityError);
  assert.equal(existsSync(livePath), true);
  assert.equal(existsSync(archivePath), true);
});

test('I2: retrying ledgerSourceCursorKey after a failed directory sync still syncs and survives power loss', (t) => {
  const { root, scratch } = project(t);
  const powerLoss = model(t, root, scratch);
  powerLoss.failDirectorySync(Object.assign(new Error('EIO: cache dir sync'), { code: 'EIO' }), {
    path: '.ano/cache',
    onCall: 1,
  });
  assert.throws(() => ledgerSourceCursorKey(root), { code: 'EIO' });

  powerLoss.failDirectorySync(undefined);
  const key = ledgerSourceCursorKey(root);
  assert.equal(key.length, 32);
  for (const state of powerLoss.crash()) {
    assert.deepEqual(ledgerSourceCursorKey(state), key);
  }
});

test('I2: retrying writeDefaultConfig after a failed directory sync still syncs and survives power loss', async (t) => {
  const { root, scratch } = project(t);
  const powerLoss = model(t, root, scratch);
  powerLoss.failDirectorySync(Object.assign(new Error('EIO: .ano dir sync'), { code: 'EIO' }), {
    path: '.ano',
    onCall: 1,
  });
  await assert.rejects(writeDefaultConfig(root), { code: 'EIO' });

  powerLoss.failDirectorySync(undefined);
  await writeDefaultConfig(root);
  for (const state of powerLoss.crash()) {
    assert.equal(readFileSync(join(state, '.ano', 'config.toml'), 'utf8'), defaultConfigText());
  }
});

test('I3: retrying direct appendAtomically after an ancestor sync failure still syncs created ancestors', (t) => {
  const { root, scratch } = project(t);
  const powerLoss = model(t, root, scratch);
  const segment = join(root, '.ano', 'ledger', '2027-01-02T00-00-00-000Z-retry.jsonl');
  const payload = Buffer.from('{"retry":1}\n', 'utf8');

  // Fail specifically when syncing `.ano` after `.ano/ledger` was created.
  powerLoss.failDirectorySync(Object.assign(new Error('EIO: ancestor sync'), { code: 'EIO' }), {
    path: '.ano',
    onCall: 1,
  });
  assert.throws(() => appendAtomically(segment, payload), { code: 'EIO' });

  // Clear fault and retry without passing an explicit entryRoot.
  powerLoss.failDirectorySync(undefined);
  appendAtomically(segment, Buffer.from('{"retry":2}\n', 'utf8'));
  for (const state of powerLoss.crash()) {
    assert.equal(
      readFileSync(join(state, '.ano', 'ledger', '2027-01-02T00-00-00-000Z-retry.jsonl'), 'utf8'),
      '{"retry":1}\n{"retry":2}\n',
    );
  }
});


