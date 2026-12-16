import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSegmentScanner, scanSegment, scanSegmentFile } from '../../src/ledger/append.ts';
import { genesisHash, hashEvent, type LedgerEvent } from '../../src/ledger/event.ts';
import { prepareReplaySnapshot, replayLedger } from '../../src/ledger/replay.ts';
import { encodeBatch } from '../../src/ledger/segment.ts';
import { LedgerIntegrityError } from '../../src/ledger/views.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeNoteEvent(index: number, prevHash: string, text: string): LedgerEvent {
  const id = `01JB7000000000000000000${String(index).padStart(3, '0')}`;
  return {
    id,
    hlc: { physical: 1_730_000_000_000 + index, logical: 0, actor: 'stream-test' },
    actor: 'stream-test',
    kind: 'note.recorded',
    payload: {
      note_id: createHash('sha256').update(`n:${index}`).digest('hex'),
      kind: 'memory',
      text,
      created_at: new Date(1_730_000_000_000 + index).toISOString(),
      anchor: { file: 'src/ledger/append.ts' },
    },
    idem_key: `stream-${index}`,
    prev_hash: prevHash,
  };
}

describe('S1-01 64KB streaming segment scan & replay', () => {
  it('streams multi-chunk events exceeding 64KB across chunk boundaries identically to scanSegment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ano-s1-stream-'));
    tempDirs.push(dir);
    const largeText = 'A'.repeat(72_000);
    const e1 = makeNoteEvent(1, genesisHash, largeText);
    const e2 = makeNoteEvent(2, hashEvent(e1), 'second-event');
    const e3 = makeNoteEvent(3, hashEvent(e2), 'third-batched');
    const segPath = join(dir, '2026-12-13T00-00-00-000Z-s1.jsonl');
    const raw = Buffer.concat([
      Buffer.from(`${JSON.stringify(e1)}\r\n${JSON.stringify(e2)}\n`, 'utf8'),
      encodeBatch('b-1', [e3]),
    ]);
    writeFileSync(segPath, raw);

    const streamed = scanSegmentFile(segPath, { chunkBytes: 128 });
    const whole = scanSegment(raw);

    assert.equal(streamed.events.length, 3);
    assert.deepEqual(streamed.events, whole.events);
    assert.equal(streamed.committedBytes, raw.length);
    assert.equal(streamed.ignoredTail, false);
    assert.equal(streamed.committedSha256, createHash('sha256').update(raw).digest('hex'));
    assert.equal(streamed.fileSha256, streamed.committedSha256);
  });

  it('rejects chunkBytes below 64 and handles empty chunks cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ano-s1-guard-'));
    tempDirs.push(dir);
    const segPath = join(dir, 'empty.jsonl');
    writeFileSync(segPath, '');
    assert.throws(() => scanSegmentFile(segPath, { chunkBytes: 32 }), RangeError);

    const scanner = createSegmentScanner();
    scanner.push(Buffer.alloc(0));
    const finished = scanner.finish();
    assert.equal(finished.events.length, 0);
    assert.equal(finished.bytesRead, 0);
  });

  it('preserves incremental prefix cache and streams only appended tail bytes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ano-s1-prefix-'));
    tempDirs.push(dir);
    const e1 = makeNoteEvent(1, genesisHash, 'alpha');
    const e2 = makeNoteEvent(2, hashEvent(e1), 'beta');
    const segPath = join(dir, '2026-12-13T00-00-00-000Z-s1.jsonl');
    writeFileSync(segPath, `${JSON.stringify(e1)}\n`, 'utf8');

    const first = prepareReplaySnapshot(dir);
    assert.equal(first.replay.entries.length, 1);

    appendFileSync(segPath, `${JSON.stringify(e2)}\n{"partial":`, 'utf8');
    const second = prepareReplaySnapshot(dir, { previous: first });
    assert.equal(second.replay.entries.length, 2);
    assert.deepEqual(second.replay.ignoredTailSegments, ['2026-12-13T00-00-00-000Z-s1.jsonl']);

    // Verify full replay from scratch matches incremental tail replay digest
    const fresh = replayLedger(dir);
    assert.deepEqual(fresh.entries.map((x) => x.event.id), second.replay.entries.map((x) => x.event.id));
    assert.equal(
      second.replay.segments[0]!.rawSha256,
      createHash('sha256').update(readFileSync(segPath).subarray(0, second.replay.segments[0]!.committedBytes)).digest('hex'),
    );
  });

  it('fails closed on corrupt UTF-8, corrupt batch checksum, end-without-begin, and unknown records', () => {
    assert.throws(() => scanSegment(Buffer.from([0xff, 0xfe, 0x0a])), LedgerIntegrityError);
    assert.throws(() => scanSegment(Buffer.from(`${JSON.stringify({ record: 'batch.end', batch_id: 'x', event_count: 0, checksum: '0'.repeat(64) })}\n`)), LedgerIntegrityError);
    assert.throws(() => scanSegment(Buffer.from('{"unknown":1}\n')), LedgerIntegrityError);

    const e1 = makeNoteEvent(1, genesisHash, 'ok');
    const badBatch = encodeBatch('b-bad', [e1]).toString('utf8').replace(/"checksum":"[a-f0-9]{64}"/, `"checksum":"${'f'.repeat(64)}"`);
    assert.throws(() => scanSegment(Buffer.from(badBatch, 'utf8')), LedgerIntegrityError);
  });
});
