import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { withFileLock } from '../../src/core/lock.ts';
import { Ledger, LedgerIntegrityError } from '../../src/ledger/ledger.ts';
import { prepareReplaySnapshot, replaySnapshotMatches } from '../../src/ledger/replay.ts';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ano-replay-snapshot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ledger = await Ledger.open(root, { sessionId: 'snapshot' });
  await ledger.createTask('T', [], 'before');
  const path = ledger.segmentPath;
  ledger.close();
  return { root, path, directory: join(root, '.ano', 'ledger') };
}

test('prepared replay reuses only byte-identical validated segments', async (t) => {
  const { directory } = await fixture(t);
  const first = prepareReplaySnapshot(directory);
  assert.equal(replaySnapshotMatches(directory, first), true);
  const next = prepareReplaySnapshot(directory, { previous: first });
  assert.equal(next, first, 'unchanged bytes reuse the validated global replay and raw index');
});

test('warm raw read leaves the session lock alone and still detects historical edits', async (t) => {
  const { root, path, directory } = await fixture(t);
  const reader = await Ledger.open(root, { sessionId: 'raw-reader', lockTimeoutMs: 100 });
  try {
    await withFileLock(join(root, '.ano', 'cache', '.views.lock'), async () => {
      const page = await reader.readSourcePage({ taskIds: ['T'] });
      assert.equal(page.complete, true);
      assert.equal(page.total_events, 1);
    });
    const bytes = await readFile(path, 'utf8');
    const times = await stat(path);
    await writeFile(path, bytes.replace('before', 'tamper'));
    await utimes(path, times.atime, times.mtime);
    await assert.rejects(reader.readSourcePage({ taskIds: ['T'] }), LedgerIntegrityError);
  } finally {
    reader.close();
  }
});

test('snapshot validation rejects same-size edits even with restored file times', async (t) => {
  const { path, directory } = await fixture(t);
  const first = prepareReplaySnapshot(directory);
  const info = await stat(path);
  const bytes = await readFile(path, 'utf8');
  assert.ok(bytes.includes('before'));
  await writeFile(path, bytes.replace('before', 'tamper'));
  await utimes(path, info.atime, info.mtime);
  assert.equal((await stat(path)).size, info.size);
  assert.equal(replaySnapshotMatches(directory, first), false);
  assert.throws(() => prepareReplaySnapshot(directory, { previous: first }), LedgerIntegrityError);
});

test('snapshot detects an append, a missing segment, and a new segment', async (t) => {
  const { root, path, directory } = await fixture(t);
  const first = prepareReplaySnapshot(directory);
  const writer = await Ledger.open(root, { sessionId: 'snapshot' });
  await writer.updateTask('T', { status: 'in_progress' }, 'snapshot:update');
  writer.close();
  assert.equal(replaySnapshotMatches(directory, first), false);
  const second = prepareReplaySnapshot(directory, { previous: first });
  assert.equal(second.replay.entries.length, first.replay.entries.length + 1);
  await rm(path);
  assert.equal(replaySnapshotMatches(directory, second), false);
  await writeFile(join(directory, 'new.jsonl'), '');
  assert.equal(replaySnapshotMatches(directory, first), false);
});

test('an uncommitted foreign tail is ignored but still bound to snapshot bytes', async (t) => {
  const { path, directory } = await fixture(t);
  const bytes = await readFile(path);
  await writeFile(path, Buffer.concat([bytes, Buffer.from('{"record":"batch.begin"')]));
  const snapshot = prepareReplaySnapshot(directory);
  assert.equal(snapshot.replay.ignoredTailSegments.length, 1);
  assert.equal(replaySnapshotMatches(directory, snapshot), true);
  await writeFile(path, bytes);
  assert.equal(replaySnapshotMatches(directory, snapshot), false);
});
