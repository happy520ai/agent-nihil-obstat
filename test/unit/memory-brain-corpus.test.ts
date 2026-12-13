import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replayLedger } from '../../src/ledger/replay.ts';
import { validateMemoryNote } from '../../src/memory/note.ts';
import {
  buildBilingualRecallBenchmark,
  buildRedTeamDecoys,
  CORPUS_SCALE_COUNTS,
  generateSegmentEvents,
  writeSyntheticLedgerDirectory,
} from '../../scripts/bench/memory-brain-corpus.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('S0-01 memory brain corpus & red-team decoys', () => {
  it('exposes standard 1k/10k/100k scale definitions', () => {
    assert.deepEqual(CORPUS_SCALE_COUNTS, { '1k': 1_000, '10k': 10_000, '100k': 100_000 });
  });

  it('produces byte-for-byte deterministic ledger segments for identical seeds', () => {
    const dirA = mkdtempSync(join(tmpdir(), 'ano-s0-corpus-a-'));
    const dirB = mkdtempSync(join(tmpdir(), 'ano-s0-corpus-b-'));
    tempDirs.push(dirA, dirB);

    const writtenA = writeSyntheticLedgerDirectory(dirA, { eventCount: 120, seed: 42, segmentCount: 3 });
    const writtenB = writeSyntheticLedgerDirectory(dirB, { eventCount: 120, seed: 42, segmentCount: 3 });

    assert.equal(writtenA.totalEvents, 120);
    assert.equal(writtenA.contentSha256, writtenB.contentSha256);
    assert.equal(writtenA.totalBytes, writtenB.totalBytes);
    assert.deepEqual(writtenA.segmentFiles, writtenB.segmentFiles);

    const replayed = replayLedger(dirA);
    assert.equal(replayed.entries.length, 120);
    assert.equal(replayed.ignoredTailSegments.length, 0);
  });

  it('rejects invalid eventCount or segmentCount inputs', () => {
    assert.throws(() => generateSegmentEvents({ eventCount: 0 }), RangeError);
    assert.throws(() => generateSegmentEvents({ eventCount: 10, segmentCount: 0 }), RangeError);
  });

  it('provides bilingual mixed recall cases covering all 5 categories', () => {
    const suite = buildBilingualRecallBenchmark();
    assert.equal(suite.version, 1);
    const categories = new Set(suite.cases.map((item) => item.category));
    assert.deepEqual(
      [...categories].sort(),
      ['cross_language', 'exact_lexical', 'stale_anchored', 'superseded_history', 'synonym_paraphrase'],
    );
    assert.ok(suite.transcripts.length >= 7);
  });

  it('provides all 4 red-team decoy classes and ensures path/digest decoys fail note validation', () => {
    const decoys = buildRedTeamDecoys();
    const kinds = new Set(decoys.map((decoy) => decoy.kind));
    assert.deepEqual(
      [...kinds].sort(),
      ['corrupt_json', 'digest_mismatch', 'path_traversal', 'prompt_injection'],
    );
    for (const decoy of decoys) {
      if (decoy.kind === 'path_traversal' || decoy.kind === 'digest_mismatch') {
        assert.throws(() => validateMemoryNote(decoy.payload as Parameters<typeof validateMemoryNote>[0]));
      }
    }
  });
});
