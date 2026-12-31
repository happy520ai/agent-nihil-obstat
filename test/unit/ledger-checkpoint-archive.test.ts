import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { listSegmentFiles } from '../../src/ledger/append.ts';
import {
  ARCHIVE_DIR_NAME,
  archiveColdSegments,
  buildLedgerCheckpoint,
  computeCheckpointSeal,
  listArchivedSegmentNames,
  readArchivedSegmentBytes,
  readVerifiedCheckpoint,
  verifyCheckpointAgainstDisk,
  writeLedgerCheckpoint,
} from '../../src/ledger/checkpoint.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
import { prepareReplaySnapshot, replayLedger, replaySnapshotMatches } from '../../src/ledger/replay.ts';
import { LedgerIntegrityError, viewDigest } from '../../src/ledger/views.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('S1-02 SHA-256 checkpoint & cold segment archiving', () => {
  it('writes a sealed checkpoint, fast-opens from it, and allows subsequent writes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-s1-ckpt-'));
    tempDirs.push(root);

    const writer = await Ledger.open(root, { sessionId: 'sess-a' });
    try {
      await writer.createTask('T-CKPT-1', ['src/ledger/checkpoint.ts'], 'Checkpoint task');
      await writer.append({
        kind: 'note.recorded',
        payload: {
          note_id: createHash('sha256').update('ckpt-note-1').digest('hex'),
          kind: 'decision',
          text: 'Use sealed SHA-256 checkpoint',
          created_at: '2026-12-13T00:00:00.000Z',
          anchor: { file: 'src/ledger/checkpoint.ts' },
        },
      }, 'ckpt-note-1');
      const ckpt = await writer.saveCheckpoint();
      assert.equal(ckpt.version, 1);
      assert.equal(ckpt.totalEvents, 3);
      assert.equal(ckpt.segments.length, 1);
      assert.ok(existsSync(writer.checkpointPath));
    } finally {
      writer.close();
    }

    const fast = await Ledger.open(root, { sessionId: 'sess-b' });
    try {
      assert.equal(fast.getTasks().length, 1);
      assert.equal(fast.getTasks()[0]!.id, 'T-CKPT-1');
      assert.equal(fast.listNotes().length, 1);
      // Writing on a fast-opened instance hydrates replay cleanly
      await fast.createTask('T-CKPT-2', ['src/ledger/ledger.ts'], 'Followup task');
      assert.equal(fast.getTasks().length, 2);
    } finally {
      fast.close();
    }
  });

  it('fails closed when checkpoint seal, JSON, disk segment, or views.db digest is tampered', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-s1-tamper-'));
    tempDirs.push(root);

    const ledger = await Ledger.open(root, { sessionId: 'sess-t' });
    let checkpointPath = '';
    let ledgerDir = '';
    let viewsPath = '';
    try {
      await ledger.createTask('T-TAMP-1', ['src/a.ts']);
      const ckpt = await ledger.saveCheckpoint();
      checkpointPath = ledger.checkpointPath;
      ledgerDir = ledger.ledgerDir;
      viewsPath = ledger.viewsPath;

      assert.throws(
        () => writeLedgerCheckpoint(checkpointPath, { ...ckpt, sealSha256: 'f'.repeat(64) }),
        LedgerIntegrityError,
      );
    } finally {
      ledger.close();
    }

    // 1. Corrupt seal falls back safely to full replay
    const original = readVerifiedCheckpoint(checkpointPath)!;
    writeFileSync(checkpointPath, JSON.stringify({ ...original, sealSha256: '0'.repeat(64) }));
    assert.equal(readVerifiedCheckpoint(checkpointPath), undefined);

    // 2. Corrupt JSON falls back safely
    writeFileSync(checkpointPath, '{not-json');
    assert.equal(readVerifiedCheckpoint(checkpointPath), undefined);

    // 3. Re-save valid checkpoint, then tamper views.db digest -> verifyCheckpointAgainstDisk returns false
    const reopen = await Ledger.open(root, { sessionId: 'sess-t2' });
    try {
      const ckpt = await reopen.saveCheckpoint();
      const db = new DatabaseSync(viewsPath);
      try {
        db.prepare("UPDATE view_meta SET value = ? WHERE key = 'digest'").run('a'.repeat(64));
        assert.equal(verifyCheckpointAgainstDisk(ledgerDir, ckpt, db), false);
      } finally {
        db.close();
      }
    } finally {
      reopen.close();
    }

    // Reopen still recovers cleanly via full replay fallback
    const recovered = await Ledger.open(root, { sessionId: 'sess-t3' });
    try {
      assert.equal(recovered.getTasks().length, 1);
    } finally {
      recovered.close();
    }
  });

  it('archives cold historical segments with zlib, preserves viewDigest, and rejects corrupt archives', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-s1-archive-'));
    tempDirs.push(root);

    const s1 = await Ledger.open(root, { sessionId: 'cold-seg' });
    try {
      for (let i = 0; i < 20; i += 1) {
        await s1.createTask(`T-COLD-${i}`, ['src/ledger/checkpoint.ts'], `Repeated archival payload text ${i}`);
      }
    } finally {
      s1.close();
    }

    const coldName = listSegmentFiles(join(root, '.ano', 'ledger'))[0]!;
    const coldRawSize = statSync(join(root, '.ano', 'ledger', coldName)).size;
    const beforeDigest = viewDigest(replayLedger(join(root, '.ano', 'ledger')).entries);

    const s2 = await Ledger.open(root, { sessionId: 'active-seg' });
    try {
      await s2.createTask('T-LIVE-1', ['src/ledger/ledger.ts']);
      assert.throws(() => archiveColdSegments(s2.ledgerDir, ['../escape.jsonl']), /Invalid segment name/);
      assert.throws(() => archiveColdSegments(s2.ledgerDir, [coldName], { ownSegment: coldName }), /own segment/);
      assert.throws(() => archiveColdSegments(s2.ledgerDir, ['missing.jsonl']), /missing segment/);

      const archivedResult = await s2.archiveColdSegments([coldName]);
      assert.equal(archivedResult.archived.length, 1);
      assert.ok(archivedResult.archived[0]!.compressedBytes < coldRawSize);
      assert.equal(existsSync(join(s2.ledgerDir, coldName)), false);
      assert.deepEqual(listArchivedSegmentNames(s2.ledgerDir), [coldName]);
      assert.equal(archivedResult.checkpoint.segments.some((seg) => seg.name === coldName && seg.archived), true);
    } finally {
      s2.close();
    }

    // Replaying archived + live segments preserves snapshot matching and archived events
    const snap = prepareReplaySnapshot(join(root, '.ano', 'ledger'));
    assert.equal(replaySnapshotMatches(join(root, '.ano', 'ledger'), snap), true);
    const allIds = snap.replay.entries.filter((e) => e.segment === coldName);
    assert.equal(viewDigest(allIds), beforeDigest);

    // Fast open works with archived segments too
    const reopened = await Ledger.open(root, { sessionId: 'reopen-seg' });
    try {
      assert.equal(reopened.getTasks().length, 21);
    } finally {
      reopened.close();
    }

    // Corrupting the .gz archive fails closed
    const archivePath = join(root, '.ano', 'ledger', ARCHIVE_DIR_NAME, `${coldName}.gz`);
    writeFileSync(archivePath, Buffer.from('not-gzip'));
    assert.throws(() => readArchivedSegmentBytes(archivePath), LedgerIntegrityError);
    assert.throws(() => replayLedger(join(root, '.ano', 'ledger')), LedgerIntegrityError);
  });

  it('computes deterministic checkpoint seals', () => {
    const snap = {
      replay: { segments: [], entries: [], ignoredTailSegments: [], observedIssues: [], rawEventsById: new Map() },
      fileHashes: new Map<string, string>(),
    };
    const ckpt = buildLedgerCheckpoint(snap, '0'.repeat(64), new Map(), '2026-12-13T00:00:00.000Z');
    const { sealSha256, ...body } = ckpt;
    assert.equal(sealSha256, computeCheckpointSeal(body));
  });

  it('M39-01: cold open auto-persists a valid checkpoint without saveCheckpoint', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-m39-cold-'));
    tempDirs.push(root);

    const cold = await Ledger.open(root, { sessionId: 'cold-writer' });
    try {
      await cold.createTask('T-M39-1', ['src/ledger/ledger.ts'], 'Cold open task');
      // No saveCheckpoint call: the cold path must persist the checkpoint itself.
      assert.ok(existsSync(cold.checkpointPath));
      const checkpoint = readVerifiedCheckpoint(cold.checkpointPath)!;
      assert.equal(checkpoint.totalEvents, 2);
      assert.equal(checkpoint.segments.length, 1);
      assert.equal(checkpoint.segments[0]!.eventCount, 2);
      assert.equal(verifyCheckpointAgainstDisk(cold.ledgerDir, checkpoint), true);
    } finally {
      cold.close();
    }

    // Second open hits the fast path: state is readable and the checkpoint file
    // is untouched by a read-only open.
    const checkpointBefore = readFileSync(join(root, '.ano', 'cache', 'views.checkpoint.json'), 'utf8');
    const second = await Ledger.open(root, { sessionId: 'second-reader' });
    try {
      assert.equal(second.getTasks().length, 1);
      assert.equal(second.getTasks()[0]!.id, 'T-M39-1');
      assert.equal(readFileSync(join(root, '.ano', 'cache', 'views.checkpoint.json'), 'utf8'), checkpointBefore);
    } finally {
      second.close();
    }
  });

  it('M39-01: append refreshes the checkpoint so it never lags the durable log', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-m39-refresh-'));
    tempDirs.push(root);

    const writer = await Ledger.open(root, { sessionId: 'refresh-writer' });
    try {
      await writer.createTask('T-M39-2', ['src/a.ts'], 'Refresh task');
      const before = readVerifiedCheckpoint(writer.checkpointPath)!;
      assert.equal(before.totalEvents, 2);

      await writer.append({
        kind: 'note.recorded',
        payload: {
          note_id: createHash('sha256').update('m39-note').digest('hex'),
          kind: 'decision',
          text: 'Checkpoint refresh after append',
          created_at: '2026-12-13T00:00:00.000Z',
          anchor: { file: 'src/a.ts' },
        },
      }, 'm39-note');

      const after = readVerifiedCheckpoint(writer.checkpointPath)!;
      assert.equal(after.totalEvents, before.totalEvents + 1);
      assert.notEqual(after.viewDigest, before.viewDigest);
      // Same segment receives the new event; its committed bytes and count grow.
      assert.equal(after.segments.length, before.segments.length);
      const beforeSegment = before.segments[0]!;
      const afterSegment = after.segments[0]!;
      assert.equal(afterSegment.name, beforeSegment.name);
      assert.equal(afterSegment.eventCount, beforeSegment.eventCount + 1);
      assert.ok(afterSegment.committedBytes > beforeSegment.committedBytes);
      assert.equal(verifyCheckpointAgainstDisk(writer.ledgerDir, after), true);

      // A duplicate append (same payload + idempotency key) must not rewrite the checkpoint.
      const checkpointBytes = readFileSync(writer.checkpointPath);
      const duplicate = await writer.append({
        kind: 'note.recorded',
        payload: {
          note_id: createHash('sha256').update('m39-note').digest('hex'),
          kind: 'decision',
          text: 'Checkpoint refresh after append',
          created_at: '2026-12-13T00:00:00.000Z',
          anchor: { file: 'src/a.ts' },
        },
      }, 'm39-note');
      assert.equal(duplicate.duplicate, true);
      assert.equal(readFileSync(writer.checkpointPath).equals(checkpointBytes), true);
    } finally {
      writer.close();
    }

    // The refreshed checkpoint fast-opens and stays verifiable after reopen.
    const reopened = await Ledger.open(root, { sessionId: 'refresh-reopen' });
    try {
      assert.equal(reopened.listNotes().length, 1);
      assert.equal(reopened.getTasks().length, 1);
    } finally {
      reopened.close();
    }
  });

  it('M39-01: cold open rewrites a corrupt checkpoint and an empty ledger writes none', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-m39-recover-'));
    tempDirs.push(root);

    const writer = await Ledger.open(root, { sessionId: 'recover-writer' });
    try {
      await writer.createTask('T-M39-3', ['src/b.ts'], 'Recover task');
    } finally {
      writer.close();
    }
    writeFileSync(join(root, '.ano', 'cache', 'views.checkpoint.json'), '{corrupt');

    const recovered = await Ledger.open(root, { sessionId: 'recover-reader' });
    try {
      assert.equal(recovered.getTasks().length, 1);
      const rewritten = readVerifiedCheckpoint(recovered.checkpointPath)!;
      assert.equal(rewritten.totalEvents, 2);
      assert.equal(verifyCheckpointAgainstDisk(recovered.ledgerDir, rewritten), true);
    } finally {
      recovered.close();
    }

    const emptyRoot = mkdtempSync(join(tmpdir(), 'ano-m39-empty-'));
    tempDirs.push(emptyRoot);
    const empty = await Ledger.open(emptyRoot, { sessionId: 'empty-open' });
    try {
      assert.equal(existsSync(empty.checkpointPath), false);
    } finally {
      empty.close();
    }
  });
});
