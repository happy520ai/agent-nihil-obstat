import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { scanSegment } from '../../src/ledger/append.ts';
import { ARCHIVE_DIR_NAME } from '../../src/ledger/checkpoint.ts';
import {
  genesisHash,
  hashEvent,
  lastHash,
  LEDGER_EVENT_SCHEMA_VERSION,
  LedgerIntegrityError,
} from '../../src/ledger/event.ts';
import { ensureLedgerFormatWritten, readLedgerFormat } from '../../src/ledger/format.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
import { replayLedger } from '../../src/ledger/replay.ts';
import { onCleanup } from '../helpers/cleanup.ts';

interface FixtureManifest {
  readonly releaseTag: string;
  readonly tarball: string;
  readonly tarballSha256: string;
  readonly eventCount: number;
  readonly eventHashes: readonly { readonly id: string; readonly kind: string; readonly hash: string }[];
  readonly segments: readonly { readonly name: string; readonly bytes: number; readonly sha256: string }[];
}

function tempRoot(t: TestContext, prefix = 'ano-compat-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  onCleanup(t, () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return root;
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function copyReleaseFixture(version: 'v0.1.0-alpha.0' | 'v0.1.0', targetRoot: string): FixtureManifest {
  const fixtureDir = join(process.cwd(), 'test', 'fixtures', 'ledger-compat', version);
  const manifest = JSON.parse(readFileSync(join(fixtureDir, 'manifest.json'), 'utf8')) as FixtureManifest;
  const targetLedger = join(targetRoot, '.ano', 'ledger');
  mkdirSync(targetLedger, { recursive: true });
  for (const seg of manifest.segments) {
    const src = join(fixtureDir, 'ledger', seg.name);
    const bytes = readFileSync(src);
    assert.equal(bytes.length, seg.bytes, `fixture ${version}/${seg.name} byte size drifted`);
    assert.equal(sha256(bytes), seg.sha256, `fixture ${version}/${seg.name} sha256 drifted`);
    copyFileSync(src, join(targetLedger, seg.name));
  }
  return manifest;
}

function makeBatchBytes(batchId: string, eventObjects: readonly Record<string, unknown>[], badChecksum = false): Buffer {
  const lines = eventObjects.map((ev) => `${JSON.stringify(ev)}\n`);
  const rawChecksum = sha256(lines.join(''));
  const checksum = badChecksum ? `${rawChecksum.slice(0, 63)}${rawChecksum.endsWith('0') ? '1' : '0'}` : rawChecksum;
  const begin = `${JSON.stringify({ record: 'batch.begin', batch_id: batchId, event_count: eventObjects.length })}\n`;
  const end = `${JSON.stringify({ record: 'batch.end', batch_id: batchId, event_count: eventObjects.length, checksum })}\n`;
  return Buffer.from(begin + lines.join('') + end, 'utf8');
}

function isNewerVersionError(error: unknown): boolean {
  return error instanceof Error
    && !(error instanceof LedgerIntegrityError)
    && 'code' in error
    && error.code === 'LEDGER_NEWER_VERSION'
    && /upgrade/iu.test(error.message);
}

for (const version of ['v0.1.0-alpha.0', 'v0.1.0'] as const) {
  test(`real ${version} release fixture replays with identical hashes, opens read-only without mutating, and accepts new writes`, async (t) => {
    const root = tempRoot(t, `ano-compat-${version}-`);
    const manifest = copyReleaseFixture(version, root);
    const ledgerDir = join(root, '.ano', 'ledger');

    // 1. Direct replay preserves exact event count and every committed event hash.
    const replay = replayLedger(ledgerDir);
    assert.equal(replay.entries.length, manifest.eventCount);
    assert.deepEqual(
      replay.entries.map((entry) => ({ id: entry.event.id, kind: entry.event.kind, hash: hashEvent(entry.event) })),
      manifest.eventHashes,
      `${version} event hashes must remain byte-for-byte identical`,
    );

    // 2. Pure Ledger.open must not mutate old segments or inject format.json before a write.
    const reader = await Ledger.open(root, { sessionId: 'compat-reader' });
    try {
      const tasks = reader.getTasks().map((task) => ({ id: task.id, status: task.status }));
      assert.deepEqual(tasks.sort((a, b) => a.id.localeCompare(b.id)), [
        { id: `T-${version}-1`, status: 'in_progress' },
        { id: `T-${version}-2`, status: 'todo' },
      ]);
      assert.equal(reader.listNotes().length, 1);
      assert.equal(existsSync(join(ledgerDir, 'format.json')), false, 'pure open must not create format.json on an old ledger');
    } finally {
      reader.close();
    }

    // 3. Appending on top of the old ledger preserves every old segment untouched and writes format metadata.
    const writer = await Ledger.open(root, { sessionId: 'compat-writer' });
    try {
      await writer.createTask(`T-AFTER-${version}`, ['src/new.ts'], 'Appended after upgrade');
      assert.equal(writer.getTasks().length, 3);
    } finally {
      writer.close();
    }

    for (const seg of manifest.segments) {
      const afterBytes = readFileSync(join(ledgerDir, seg.name));
      assert.equal(sha256(afterBytes), seg.sha256, `existing ${version} segment ${seg.name} must never be modified`);
    }
    const formatPath = join(ledgerDir, 'format.json');
    assert.equal(existsSync(formatPath), true, 'writing to a ledger must persist format.json');
    const format = JSON.parse(readFileSync(formatPath, 'utf8')) as {
      format_version: number;
      min_reader_version: number;
      event_schema_version: number;
    };
    assert.equal(format.format_version, 1);
    assert.equal(format.min_reader_version, 1);
    assert.equal(format.event_schema_version, LEDGER_EVENT_SCHEMA_VERSION);
  });
}

test('committed batch with an unknown future event kind throws LEDGER_NEWER_VERSION instead of LedgerIntegrityError', async (t) => {
  const root = tempRoot(t, 'ano-compat-future-kind-');
  const ledger = await Ledger.open(root, { sessionId: 'seed' });
  await ledger.createTask('T-1', ['src/a.ts'], 'Existing');
  const segPath = ledger.segmentPath;
  ledger.close();

  const prevHash = lastHash(replayLedger(join(root, '.ano', 'ledger')).segments[0]!.events);
  const futureEvent = {
    id: '01KF0000000000000000000099',
    hlc: { physical: Date.now() + 1000, logical: 0, actor: 'future-writer' },
    actor: 'future-writer',
    kind: 'future.record_added',
    payload: { note: 'from future release' },
    prev_hash: prevHash,
  };
  const before = readFileSync(segPath);
  writeFileSync(segPath, Buffer.concat([before, makeBatchBytes('01KF0000000000000000000098', [futureEvent])]));

  assert.throws(() => replayLedger(join(root, '.ano', 'ledger')), isNewerVersionError);
  await assert.rejects(Ledger.open(root, { sessionId: 'old-reader' }), isNewerVersionError);
});

test('standalone committed future event and future top-level record marker throw LEDGER_NEWER_VERSION', () => {
  const standaloneEvent = {
    id: '01KF0000000000000000000001',
    hlc: { physical: 1767312000000, logical: 0, actor: 'future' },
    actor: 'future',
    kind: 'cluster.raft_snapshot',
    payload: { term: 1 },
    prev_hash: genesisHash,
  };
  assert.throws(() => scanSegment(Buffer.from(`${JSON.stringify(standaloneEvent)}\n`, 'utf8')), isNewerVersionError);

  const futureRecord = { record: 'ledger.header', format_version: 2, min_reader_version: 2 };
  assert.throws(() => scanSegment(Buffer.from(`${JSON.stringify(futureRecord)}\n`, 'utf8')), isNewerVersionError);
});

test('newer format.json blocks replay, cold open, and checkpoint fast open with LEDGER_NEWER_VERSION', async (t) => {
  const root = tempRoot(t, 'ano-compat-format-json-');
  const ledger = await Ledger.open(root, { sessionId: 'warm' });
  await ledger.createTask('T-1', ['src/a.ts']);
  await ledger.saveCheckpoint();
  ledger.close();

  const formatPath = join(root, '.ano', 'ledger', 'format.json');

  // 1. min_reader_version > supported -> LEDGER_NEWER_VERSION (even on fast-open checkpoint path!)
  writeFileSync(formatPath, `${JSON.stringify({ format_version: 2, min_reader_version: 2, event_schema_version: 3 })}\n`);
  assert.throws(() => replayLedger(join(root, '.ano', 'ledger')), isNewerVersionError);
  await assert.rejects(Ledger.open(root, { sessionId: 'fast-reader' }), isNewerVersionError);

  // 2. event_schema_version > supported -> LEDGER_NEWER_VERSION
  writeFileSync(formatPath, `${JSON.stringify({ format_version: 1, min_reader_version: 1, event_schema_version: LEDGER_EVENT_SCHEMA_VERSION + 1 })}\n`);
  assert.throws(() => replayLedger(join(root, '.ano', 'ledger')), isNewerVersionError);
  await assert.rejects(Ledger.open(root, { sessionId: 'fast-reader-2' }), isNewerVersionError);

  // 3. Additive future format_version with min_reader_version <= 1 and extra metadata -> accepted cleanly!
  writeFileSync(formatPath, `${JSON.stringify({ format_version: 2, min_reader_version: 1, event_schema_version: LEDGER_EVENT_SCHEMA_VERSION, writer_version: '0.2.0' })}\n`);
  const okReader = await Ledger.open(root, { sessionId: 'additive-reader' });
  try {
    assert.equal(okReader.getTasks().length, 1);
  } finally {
    okReader.close();
  }
});

test('segment.started with newer version metadata throws LEDGER_NEWER_VERSION even without format.json (live and archived)', async (t) => {
  const root = tempRoot(t, 'ano-compat-seg-header-');
  const ledgerDir = join(root, '.ano', 'ledger');
  mkdirSync(ledgerDir, { recursive: true });
  const header = {
    id: '01KF0000000000000000000001',
    hlc: { physical: 1767312000000, logical: 0, actor: 'future' },
    actor: 'future',
    kind: 'segment.started',
    payload: {
      session_id: 'future-s1',
      started_at: '2027-01-02T00:00:00.000Z',
      actor: 'future',
      observed: {},
      ledger_format_version: 2,
      min_reader_version: 2,
      event_schema_version: 4,
    },
    prev_hash: genesisHash,
  };
  const segBytes = Buffer.from(`${JSON.stringify(header)}\n`, 'utf8');
  const segName = '2027-01-02T00-00-00-000Z-future-s1.jsonl';
  writeFileSync(join(ledgerDir, segName), segBytes);
  assert.throws(() => replayLedger(ledgerDir), isNewerVersionError);
  await assert.rejects(Ledger.open(root, { sessionId: 'reader' }), isNewerVersionError);

  // Move it into archive/*.jsonl.gz: archived future segment must also raise LEDGER_NEWER_VERSION.
  rmSync(join(ledgerDir, segName));
  mkdirSync(join(ledgerDir, ARCHIVE_DIR_NAME), { recursive: true });
  writeFileSync(join(ledgerDir, ARCHIVE_DIR_NAME, `${segName}.gz`), gzipSync(segBytes));
  assert.throws(() => replayLedger(ledgerDir), isNewerVersionError);
});

test('uncommitted partial tail with a future event kind is ignored cleanly, while corrupt batch checksums still throw LedgerIntegrityError', async (t) => {
  const root = tempRoot(t, 'ano-compat-adversarial-');
  const ledger = await Ledger.open(root, { sessionId: 'seed' });
  await ledger.createTask('T-1', ['src/a.ts']);
  const segPath = ledger.segmentPath;
  ledger.close();

  const before = readFileSync(segPath);
  const prevHash = lastHash(replayLedger(join(root, '.ano', 'ledger')).segments[0]!.events);
  const futureEvent = {
    id: '01KF0000000000000000000099',
    hlc: { physical: Date.now() + 1000, logical: 0, actor: 'future' },
    actor: 'future',
    kind: 'future.record_added',
    payload: { note: 'partial' },
    prev_hash: prevHash,
  };

  // 1. Unterminated batch tail at EOF (no batch.end) -> ignored as uncommitted tail, NOT LEDGER_NEWER_VERSION!
  const partialTail = Buffer.from(
    `${JSON.stringify({ record: 'batch.begin', batch_id: '01KF0000000000000000000098', event_count: 1 })}\n${JSON.stringify(futureEvent)}\n`,
    'utf8',
  );
  writeFileSync(segPath, Buffer.concat([before, partialTail]));
  const replay = replayLedger(join(root, '.ano', 'ledger'));
  assert.equal(replay.segments[0]!.ignoredTail, true);
  assert.equal(replay.entries.length, 2);

  // 2. Batch with future event kind AND bad checksum -> MUST throw LedgerIntegrityError, NOT LEDGER_NEWER_VERSION!
  writeFileSync(segPath, Buffer.concat([before, makeBatchBytes('01KF0000000000000000000098', [futureEvent], true)]));
  assert.throws(() => replayLedger(join(root, '.ano', 'ledger')), LedgerIntegrityError);
});

test('malformed format.json, symlinked format.json, invalid header versions, and malformed unknown records throw LedgerIntegrityError', (t) => {
  const root = tempRoot(t, 'ano-compat-corrupt-');
  const ledgerDir = join(root, '.ano', 'ledger');
  mkdirSync(ledgerDir, { recursive: true });
  const formatPath = join(ledgerDir, 'format.json');

  for (const bad of [
    '{not-json',
    '[]',
    JSON.stringify({ format_version: 0, min_reader_version: 1, event_schema_version: 3 }),
    JSON.stringify({ format_version: 1, min_reader_version: 2, event_schema_version: 3 }),
    JSON.stringify({ format_version: '2', min_reader_version: 1, event_schema_version: 3 }),
    JSON.stringify({ format_version: 1, min_reader_version: 1, event_schema_version: -1 }),
  ]) {
    writeFileSync(formatPath, bad, 'utf8');
    assert.throws(() => replayLedger(ledgerDir), LedgerIntegrityError, `bad format.json must throw LedgerIntegrityError: ${bad}`);
  }

  // Symlinked format.json must fail closed with LedgerIntegrityError.
  rmSync(formatPath);
  const external = join(root, 'external-format.json');
  writeFileSync(external, JSON.stringify({ format_version: 1, min_reader_version: 1, event_schema_version: 3 }));
  let symlinkCreated = false;
  try {
    symlinkSync(external, formatPath, 'file');
    symlinkCreated = true;
  } catch { /* Windows without symlink privilege skips only symlink sub-case */ }
  if (symlinkCreated) {
    assert.throws(() => replayLedger(ledgerDir), LedgerIntegrityError);
    rmSync(formatPath);
  }

  // Malformed version in segment.started -> LedgerIntegrityError.
  const badHeader = {
    id: '01KF0000000000000000000001',
    hlc: { physical: 1767312000000, logical: 0, actor: 'bad' },
    actor: 'bad',
    kind: 'segment.started',
    payload: { session_id: 's', ledger_format_version: 'bad' },
    prev_hash: genesisHash,
  };
  assert.throws(() => scanSegment(Buffer.from(`${JSON.stringify(badHeader)}\n`, 'utf8')), LedgerIntegrityError);

  // min_reader_version > ledger_format_version in segment.started -> LedgerIntegrityError.
  const badRangeHeader = {
    id: '01KF0000000000000000000001',
    hlc: { physical: 1767312000000, logical: 0, actor: 'bad' },
    actor: 'bad',
    kind: 'segment.started',
    payload: { session_id: 's', ledger_format_version: 1, min_reader_version: 2 },
    prev_hash: genesisHash,
  };
  assert.throws(() => scanSegment(Buffer.from(`${JSON.stringify(badRangeHeader)}\n`, 'utf8')), LedgerIntegrityError);

  // Higher event_schema_version alone in segment.started -> LEDGER_NEWER_VERSION.
  const futureSchemaHeader = {
    id: '01KF0000000000000000000001',
    hlc: { physical: 1767312000000, logical: 0, actor: 'future' },
    actor: 'future',
    kind: 'segment.started',
    payload: { session_id: 's', ledger_format_version: 1, min_reader_version: 1, event_schema_version: LEDGER_EVENT_SCHEMA_VERSION + 1 },
    prev_hash: genesisHash,
  };
  assert.throws(() => scanSegment(Buffer.from(`${JSON.stringify(futureSchemaHeader)}\n`, 'utf8')), isNewerVersionError);

  // Structurally invalid event with bad kind syntax -> LedgerIntegrityError.
  const badKind = {
    id: '01KF0000000000000000000001',
    hlc: { physical: 1767312000000, logical: 0, actor: 'bad' },
    actor: 'bad',
    kind: 'NOT A VALID KIND',
    payload: {},
    prev_hash: genesisHash,
  };
  assert.throws(() => scanSegment(Buffer.from(`${JSON.stringify(badKind)}\n`, 'utf8')), LedgerIntegrityError);
  assert.equal(readdirSync(ledgerDir).includes('format.json'), false);
});

test('ensureLedgerFormatWritten preserves additive higher format_version, retries dir sync after EIO, and propagates non-ENOENT lstat errors', (t) => {
  const root = tempRoot(t, 'ano-compat-format-write-');
  const ledgerDir = join(root, '.ano', 'ledger');
  mkdirSync(ledgerDir, { recursive: true });
  const formatPath = join(ledgerDir, 'format.json');

  // 1. Additive higher format_version (min_reader_version=1) must never be downgraded.
  const additive = { format_version: 2, min_reader_version: 1, event_schema_version: LEDGER_EVENT_SCHEMA_VERSION, writer_version: '0.2.0' };
  writeFileSync(formatPath, `${JSON.stringify(additive)}\n`, 'utf8');
  ensureLedgerFormatWritten(ledgerDir);
  assert.deepEqual(JSON.parse(readFileSync(formatPath, 'utf8')), additive);

  // 2. Non-ENOENT lstatSync error must propagate rather than looking absent.
  const realLstat = fs.lstatSync;
  const lstatMock = t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof realLstat>) => {
    if (String(args[0]) === formatPath) throw Object.assign(new Error('EACCES: denied'), { code: 'EACCES' });
    return realLstat(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => readLedgerFormat(ledgerDir), { code: 'EACCES' });
  } finally {
    lstatMock.mock.restore();
    syncBuiltinESMExports();
  }

  // 3. On POSIX, a directory fsync EIO during ensureLedgerFormatWritten is retried on the next call.
  const root2 = tempRoot(t, 'ano-compat-format-retry-');
  const ledgerDir2 = join(root2, '.ano', 'ledger');
  mkdirSync(ledgerDir2, { recursive: true });
  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...origPlatform, value: 'linux' });
  let dirFsyncCount = 0;
  let injectEio = true;
  const realFsync = fs.fsyncSync;
  const fsyncMock = t.mock.method(fs, 'fsyncSync', (fd: number) => {
    const stat = fs.fstatSync(fd);
    if (stat.isDirectory()) {
      dirFsyncCount += 1;
      if (injectEio) {
        injectEio = false;
        throw Object.assign(new Error('EIO: format dir sync failed'), { code: 'EIO' });
      }
      return;
    }
    realFsync(fd);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => ensureLedgerFormatWritten(ledgerDir2), { code: 'EIO' });
    assert.equal(dirFsyncCount, 1);
    ensureLedgerFormatWritten(ledgerDir2);
    assert.equal(dirFsyncCount, 2, 'retry after failed directory fsync must sync the directory');
    // Subsequent call after successful sync is a no-op.
    ensureLedgerFormatWritten(ledgerDir2);
    assert.equal(dirFsyncCount, 2);
  } finally {
    fsyncMock.mock.restore();
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', origPlatform);
  }
});

test('B1: concurrent upgrade of format.json between unlocked prepare and lock acquisition blocks stale writer from appending', async (t) => {
  const root = tempRoot(t, 'ano-compat-b1-interleave-');
  const ledgerDir = join(root, '.ano', 'ledger');
  const formatPath = join(ledgerDir, 'format.json');

  // Open writer A and write one task so A.#formatWritten becomes true.
  const writerA = await Ledger.open(root, { sessionId: 'writer-a' });
  try {
    await writerA.createTask('T-BEFORE', ['src/a.ts'], 'Before upgrade');
    const segPath = writerA.segmentPath;
    const sizeBefore = readFileSync(segPath).length;

    // Interleave: hold .views.lock (modeling newer writer B), upgrade format.json
    // AFTER writerA has already prepared its unlocked snapshot and is waiting on
    // .views.lock!
    const { withFileLock } = await import('../../src/core/lock.ts');
    const viewsLock = join(root, '.ano', 'cache', '.views.lock');
    let upgradedWhileLocked = false;
    const bUpgrade = withFileLock(viewsLock, async () => {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 60));
      writeFileSync(
        formatPath,
        `${JSON.stringify({ format_version: 2, min_reader_version: 2, event_schema_version: LEDGER_EVENT_SCHEMA_VERSION + 1 })}\n`,
        'utf8',
      );
      upgradedWhileLocked = true;
    }, { timeoutMs: 5_000 });

    // Start writerA slightly after B holds .views.lock so writerA finishes
    // unlocked prepareReplaySnapshot (seeing v1 format.json) and blocks on .views.lock.
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 15));
    const aAppend = writerA.createTask('T-STALE', ['src/stale.ts'], 'Must be refused');

    await bUpgrade;
    assert.equal(upgradedWhileLocked, true);
    await assert.rejects(aAppend, isNewerVersionError);
    assert.equal(readFileSync(segPath).length, sizeBefore, 'stale writer must write zero bytes after format upgrade');
  } finally {
    writerA.close();
  }
});

test('I2: batched segment.started defers version check until after batch count and checksum verification', () => {
  const futureHeader = {
    id: '01KF0000000000000000000001',
    hlc: { physical: 1767312000000, logical: 0, actor: 'future' },
    actor: 'future',
    kind: 'segment.started',
    payload: {
      session_id: 'future-batch',
      started_at: '2027-01-02T00:00:00.000Z',
      actor: 'future',
      observed: {},
      ledger_format_version: 2,
      min_reader_version: 2,
      event_schema_version: 4,
    },
    prev_hash: genesisHash,
  };

  // 1. Unterminated partial tail at EOF containing a future segment.started -> ignored as uncommitted tail!
  const partialBatch = Buffer.from(
    `${JSON.stringify({ record: 'batch.begin', batch_id: '01KF0000000000000000000090', event_count: 1 })}\n${JSON.stringify(futureHeader)}\n`,
    'utf8',
  );
  const partialScanned = scanSegment(partialBatch);
  assert.equal(partialScanned.ignoredTail, true);
  assert.equal(partialScanned.events.length, 0);

  // 2. Tampered batch with bad checksum containing a future segment.started -> LedgerIntegrityError!
  assert.throws(
    () => scanSegment(makeBatchBytes('01KF0000000000000000000091', [futureHeader], true)),
    LedgerIntegrityError,
  );

  // 3. Valid committed batch with good checksum containing a future segment.started -> LEDGER_NEWER_VERSION!
  assert.throws(
    () => scanSegment(makeBatchBytes('01KF0000000000000000000092', [futureHeader], false)),
    isNewerVersionError,
  );
});
