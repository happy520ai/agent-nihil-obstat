import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  applyEventToDb,
  initViews,
  invalidateViewDigest,
  LedgerIntegrityError,
  prepareViewSync,
  readNote,
  readNotes,
  readTask,
  readTasks,
  recordViewAppend,
  syncViews,
  viewDigest,
  type ViewReplayEntry,
} from '../../src/ledger/views.ts';
import { canonicalJson, type LedgerEvent } from '../../src/ledger/event.ts';

const ISO = '2026-01-01T00:00:00.000Z';
const HASH_A = 'a'.repeat(64);

let counter = 0;

function event(payload: Record<string, unknown>, overrides: { id?: string; prev?: string } = {}): LedgerEvent {
  counter += 1;
  return {
    id: overrides.id ?? `01J${String(counter).padStart(23, '0')}`,
    hlc: { physical: counter, logical: 0, actor: 'tester' },
    actor: 'tester',
    kind: 'note.recorded',
    payload,
    prev_hash: overrides.prev ?? '0'.repeat(64),
  };
}

function entry(payload: Record<string, unknown>, segment = 'segment-0001'): ViewReplayEntry {
  return { event: event(payload), segment };
}

let noteCounter = 0;

function notePayload(text: string, noteId?: string): Record<string, unknown> {
  noteCounter += 1;
  return {
    note_id: noteId ?? `${HASH_A.slice(0, 12)}${String(noteCounter).padStart(52, '0')}`,
    kind: 'decision',
    text,
    created_at: ISO,
    anchor: { file: 'src/a.ts', symbolId: 'id-a' },
  };
}

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  initViews(db);
  return db;
}

/** Counts DELETE statements against the events cache; resetViews is the only writer of them. */
function installResetWitness(db: DatabaseSync): () => number {
  db.exec('CREATE TABLE IF NOT EXISTS reset_witness (n INTEGER NOT NULL DEFAULT 0)');
  db.prepare('INSERT INTO reset_witness (n) VALUES (0) ON CONFLICT DO NOTHING').run();
  db.exec('CREATE TRIGGER IF NOT EXISTS views_reset_witness BEFORE DELETE ON events BEGIN UPDATE reset_witness SET n = n + 1; END');
  return () => (db.prepare('SELECT n FROM reset_witness').get() as { n?: number }).n ?? 0;
}

/** Mimics the writer path: apply the new events, then advance the prefix proof. */
function writerAppend(db: DatabaseSync, additions: readonly ViewReplayEntry[]): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const { event: appended, segment } of additions) applyEventToDb(db, appended, segment);
    recordViewAppend(db, additions);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* retain original */ }
    throw error;
  }
}

test('a prefix-extension append applies only the suffix and never resets the cache', () => {
  const db = freshDb();
  const witness = installResetWitness(db);
  const base = [entry(notePayload('one', HASH_A), 'segment-0001'), entry(notePayload('two'), 'segment-0002')];
  let prepared = prepareViewSync(base);
  syncViews(db, base, prepared);
  const baseline = witness();

  const appended = entry(notePayload('three'), 'segment-0003');
  const all = [...base, appended];
  writerAppend(db, [appended]);
  assert.equal(witness(), baseline, 'the incremental writer path must not reset');

  // Main thread flow: reuse the prior preparation (suffix-only rehash) and sync in lock.
  const preparedAfter = prepareViewSync(all, { entries: base, prefixDigests: prepared.prefixDigests });
  syncViews(db, all, preparedAfter);
  assert.equal(witness(), baseline, 'the incremental fast path must not reset');
  assert.equal(readNotes(db).length, 3, 'rows written before the append are retained verbatim');

  syncViews(db, all, prepareViewSync(all));
  assert.equal(witness(), baseline, 'an unchanged digest short-circuits without touching the cache');
  assert.equal(readNote(db, HASH_A)?.text, 'one', 'the first note survives the incremental sync');
  assert.equal(readTask(db, 'task-1'), undefined);
});

test('an incremental sync produces the same projection as a fresh full rebuild', () => {
  const incremental = freshDb();
  const rebuilt = freshDb();
  const base = [entry(notePayload('one'), 'segment-0001'), entry(notePayload('two'), 'segment-0002')];
  const prepared = prepareViewSync(base);
  syncViews(incremental, base, prepared);
  const appended = entry(notePayload('three'), 'segment-0003');
  writerAppend(incremental, [appended]);
  syncViews(incremental, [...base, appended], prepareViewSync([...base, appended], { entries: base, prefixDigests: prepared.prefixDigests }));
  syncViews(rebuilt, [...base, appended]);
  assert.deepEqual(readNotes(incremental), readNotes(rebuilt));
  assert.deepEqual(readTasks(incremental), readTasks(rebuilt));
});

test('recordViewAppend fails closed without a stored prefix proof', () => {
  const db = freshDb();
  applyEventToDb(db, event(notePayload('one')), 'segment-0001');
  assert.throws(() => recordViewAppend(db, []), LedgerIntegrityError);
  // The next sync sees no proof and therefore rebuilds from the entry list.
  syncViews(db, [entry(notePayload('one'))]);
  assert.equal(readNotes(db).length, 1);
});

test('a prefix extension without the writer path falls back to a full rebuild', () => {
  const db = freshDb();
  const witness = installResetWitness(db);
  const base = [entry(notePayload('one'), 'segment-0001'), entry(notePayload('two'), 'segment-0002')];
  syncViews(db, base, prepareViewSync(base));
  const baseline = witness();
  const appended = entry(notePayload('three'), 'segment-0003');
  // Rows were written by hand, so no prefix proof exists; the sync must rebuild.
  applyEventToDb(db, appended.event, appended.segment);
  syncViews(db, [...base, appended], prepareViewSync([...base, appended]));
  assert.ok(witness() > baseline,  'an unproven cache is rebuilt, not extended');
  assert.equal(readNotes(db).length, 3);
});

test('a caller-supplied chain that disagrees with the stored proof forces a rebuild', () => {
  const db = freshDb();
  const witness = installResetWitness(db);
  const base = [entry(notePayload('one'), 'segment-0001')];
  const prepared = prepareViewSync(base);
  syncViews(db, base, prepared);
  const baseline = witness();
  writerAppend(db, [entry(notePayload('two'), 'segment-0002')]);
  const all = [...base, entry(notePayload('two'), 'segment-0002')];
  // A preparation whose first entry differs: its chain no longer matches.
  const forged = prepareViewSync([entry(notePayload('forged'), 'segment-0009'), ...all.slice(1)]);
  syncViews(db, all, forged);
  assert.ok(witness() > baseline,  'a forged chain cannot extend unproven rows');
  assert.equal(readNotes(db).length, 2);
});

test('a disappeared segment is handled by the full rebuild path', () => {
  const db = freshDb();
  const witness = installResetWitness(db);
  const base = [entry(notePayload('one'), 'segment-0001'), entry(notePayload('two'), 'segment-0002')];
  syncViews(db, base, prepareViewSync(base));
  const baseline = witness();
  // The second segment is gone from the ledger; its rows must not survive.
  syncViews(db, base.slice(0, 1), prepareViewSync(base.slice(0, 1)));
  assert.ok(witness() > baseline, 'a rebuild ran');
  assert.equal(readNotes(db).length, 1);
  assert.equal(readNotes(db)[0]?.text, 'one');
});

test('same event id with different bytes is rejected and the prior cache survives', () => {
  const db = freshDb();
  const witness = installResetWitness(db);
  const base = [entry(notePayload('one'), 'segment-0001')];
  syncViews(db, base, prepareViewSync(base));
  const tampered: ViewReplayEntry = {
    event: { ...base[0]!.event, payload: notePayload('changed') },
    segment: 'segment-0001',
  };
  assert.notEqual(canonicalJson(base[0]!.event), canonicalJson(tampered.event));
  const baseline = witness();
  assert.throws(() => syncViews(db, [base[0]!, tampered], prepareViewSync([base[0]!, tampered])), LedgerIntegrityError);
  assert.equal(witness(), baseline, 'a suffix conflict rolls back without resetting the cache');
  assert.equal(readNotes(db).length, 1);
  assert.equal(readNotes(db)[0]?.text, 'one', 'a failed sync keeps the prior cache');
  assert.equal(readDigest(db), viewDigest([base[0]!]), 'the rolled-back sync leaves the prior digest in place');
});

test('prefix disorder is detected by the chain digest comparison', () => {
  const db = freshDb();
  const witness = installResetWitness(db);
  const first = entry(notePayload('one'), 'segment-0001');
  const second = entry(notePayload('two'), 'segment-0002');
  const third = entry(notePayload('three'), 'segment-0003');
  const order = [first, second];
  const prepared = prepareViewSync(order);
  syncViews(db, order, prepared);
  writerAppend(db, [third]);
  // Same events, different order: the stored proof no longer matches.
  const disordered = [second, first, third];
  const baseline = witness();
  syncViews(db, disordered, prepareViewSync(disordered));
  assert.ok(witness() > baseline, 'reordered entries cannot reuse the stored proof');
  assert.equal(readNotes(db).length, 3);
});

test('corrupt or missing prefix meta falls back to a full rebuild', () => {
  for (const raw of ['not json', '{"count":"1","digest":"zz"}', '{"count":-1,"digest":"a".repeat(64)}']) {
    const db = freshDb();
    const witness = installResetWitness(db);
    const base = [entry(notePayload('one'), 'segment-0001')];
    syncViews(db, base, prepareViewSync(base));
    const baseline = witness();
    db.prepare("INSERT INTO view_meta (key, value) VALUES ('prefix', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(raw);
    const appended = entry(notePayload('two'), 'segment-0002');
    syncViews(db, [...base, appended], prepareViewSync([...base, appended]));
    assert.ok(witness() > baseline, `corrupt prefix meta (${raw}) must not be trusted`);
    assert.equal(readNotes(db).length, 2);
  }
  const legacy = freshDb();
  const witness = installResetWitness(legacy);
  const base = [entry(notePayload('one'), 'segment-0001')];
  applyEventToDb(legacy, base[0]!.event, base[0]!.segment);
  const beforeRebuild = witness();
  const prepared = prepareViewSync(base);
  syncViews(legacy, base, prepared);
  assert.ok(witness() > beforeRebuild, 'legacy rows without a prefix proof must rebuild');
  const baseline = witness();
  syncViews(legacy, base, prepared);
  assert.equal(witness(), baseline, 'the matching replay must not rebuild again');
  const appended = entry(notePayload('two'), 'segment-0002');
  writerAppend(legacy, [appended]);
  const all = [...base, appended];
  syncViews(legacy, all, prepareViewSync(all, { entries: base, prefixDigests: prepared.prefixDigests }));
  assert.equal(witness(), baseline, 'a proven writer append after legacy recovery must remain incremental');
});

test('a failed incremental sync rolls back and keeps the prior cache', () => {
  const db = freshDb();
  const witness = installResetWitness(db);
  const base = [entry(notePayload('one'), 'segment-0001')];
  const prepared = prepareViewSync(base);
  syncViews(db, base, prepared);
  const second = entry(notePayload('two'), 'segment-0002');
  writerAppend(db, [second]);
  const all = [...base, second];
  // The appended event id already exists with different bytes.
  const clash: ViewReplayEntry = { event: { ...second.event, id: base[0]!.event.id, payload: notePayload('other') }, segment: 'segment-0002' };
  assert.throws(() => syncViews(db, [...base, clash], prepareViewSync([...base, clash])), LedgerIntegrityError);
  assert.equal(readNotes(db).length, 2);
  assert.equal(readNotes(db)[0]?.text, 'one');
  assert.equal(readNotes(db)[1]?.text, 'two');
  syncViews(db, all, prepareViewSync(all, { entries: base, prefixDigests: prepared.prefixDigests }));
  assert.equal(witness(), 0, 'the cache is still provably the prefix, so no rebuild is needed');
});

test('invalidateViewDigest drops both proof keys so the next sync rebuilds', () => {
  const db = freshDb();
  const witness = installResetWitness(db);
  const base = [entry(notePayload('one'), 'segment-0001')];
  const prepared = prepareViewSync(base);
  syncViews(db, base, prepared);
  writerAppend(db, [entry(notePayload('two'), 'segment-0002')]);
  invalidateViewDigest(db);
  const baseline = witness();
  syncViews(db, [...base, entry(notePayload('two'), 'segment-0002')], prepareViewSync([...base, entry(notePayload('two'), 'segment-0002')], { entries: base, prefixDigests: prepared.prefixDigests }));
  assert.ok(witness() > baseline);
  assert.equal(readNotes(db).length, 2);
});

test('prepareViewSync reuses a matching prefix chain and rehashes only the suffix', () => {
  const base = [entry(notePayload('one'), 'segment-0001'), entry(notePayload('two'), 'segment-0002')];
  const prepared = prepareViewSync(base);
  const appended = entry(notePayload('three'), 'segment-0003');
  const full = prepareViewSync([...base, appended], { entries: base, prefixDigests: prepared.prefixDigests });
  const direct = prepareViewSync([...base, appended]);
  assert.deepEqual(full, direct, 'reused and fresh preparations agree');
  assert.equal(full.prefixDigests[1], prepared.prefixDigests[1], 'the reused prefix is byte-identical');
  const stale = prepareViewSync([entry(notePayload('one', HASH_A)), appended], { entries: base, prefixDigests: prepared.prefixDigests });
  assert.notEqual(stale.prefixDigests[1], prepared.prefixDigests[1], 'a differing first entry is not reused');
});

function readDigest(db: DatabaseSync): string {
  const row = db.prepare("SELECT value FROM view_meta WHERE key = 'digest'").get() as { value?: string } | undefined;
  return row?.value ?? '';
}
