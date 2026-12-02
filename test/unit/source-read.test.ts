import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { hashEvent, type LedgerEvent } from '../../src/ledger/event.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
import type { ReplayResult } from '../../src/ledger/replay.ts';
import { readLedgerSourcePage } from '../../src/ledger/source-read.ts';
import { readProjectSourcePage, SourceFileChangedError } from '../../src/surface/source-read.ts';
import { readPmTaskSourcePage, PmTaskSourceChangedError } from '../../src/surface/pm-source-read.ts';

async function rootFor(t: TestContext, prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function sha256(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }
function setCursor(cursor: { value: string | null }, next: string | null): void { cursor.value = next; }

let syntheticEventIndex = 0;
function syntheticEvent(kind: LedgerEvent['kind'], payload: Record<string, unknown>): LedgerEvent {
  syntheticEventIndex += 1;
  return {
    id: syntheticEventIndex.toString().padStart(26, '0'), hlc: { physical: syntheticEventIndex, logical: 0, actor: 'source-test' },
    actor: 'source-test', kind, payload, prev_hash: '0'.repeat(64),
  };
}

function syntheticReplay(events: LedgerEvent[]): ReplayResult {
  const rawEventLines = events.map((event) => Buffer.from(`${JSON.stringify(event)}\n`, 'utf8'));
  const bytes = Buffer.concat(rawEventLines);
  return {
    segments: [{ name: 'segment-0001.jsonl', events, rawEventLines, rawSha256: sha256(bytes), ignoredTail: false, committedBytes: bytes.length, bytes: bytes.length }],
    entries: events.map((event) => ({ event, segment: 'segment-0001.jsonl' })),
    ignoredTailSegments: [], observedIssues: [], rawEventsById: new Map(events.map((event, index) => [event.id, rawEventLines[index]!])),
  };
}

test('ledger source pages reconstruct every selected event and authenticate cursors', async (t) => {
  const root = await rootFor(t, 'ano-source-ledger-');
  const ledger = await Ledger.open(root, { sessionId: 'SOURCE' });
  try {
    await ledger.createTask('T-SOURCE', ['src/alpha.ts'], 'source task');
    await ledger.updateTask('T-SOURCE', { status: 'in_progress' });
    await ledger.append({ kind: 'note.recorded', payload: {
      note_id: 'a'.repeat(64), kind: 'decision', text: 'source decision', created_at: '2026-12-01T00:00:00.000Z', anchor: { file: 'src/alpha.ts' },
    } }, 'source-note');

    const first = await ledger.readSourcePage({ taskIds: ['T-SOURCE'], taskStatus: 'in_progress', pageBytes: 128, newestFirst: false });
    assert.ok(first.has_more);
    assert.equal(first.complete, false);
    assert.deepEqual(first.scope.task_ids, ['T-SOURCE']);
    assert.equal(first.scope.task_status, 'in_progress');
    assert.ok(first.total_events >= 3);

    const eventTexts = new Map<string, string>();
    const eventHashes = new Map<string, string>();
    const accept = (page: typeof first) => {
      for (const chunk of page.chunks) {
        assert.equal(sha256(chunk.fragment), chunk.fragment_sha256);
        eventTexts.set(chunk.event_id, `${eventTexts.get(chunk.event_id) ?? ''}${chunk.fragment}`);
        eventHashes.set(chunk.event_id, chunk.event_hash);
        if (chunk.final_fragment) {
          const event = JSON.parse(eventTexts.get(chunk.event_id)!) as Parameters<typeof hashEvent>[0];
          assert.equal(sha256(`${JSON.stringify(event)}\n`), chunk.content_sha256);
          assert.equal(hashEvent(event), eventHashes.get(chunk.event_id));
        }
      }
    };
    accept(first);
    let cursor = first.next_cursor;
    let pages = 1;
    while (cursor !== null) {
      const page = await ledger.readSourcePage({ pageBytes: 128, snapshotId: first.snapshot_id, cursor });
      assert.deepEqual(page.scope, first.scope);
      assert.equal(page.scope_hash, first.scope_hash);
      accept(page);
      cursor = page.next_cursor;
      pages += 1;
      assert.ok(pages < 100, 'cursor advances through finite source pages');
    }
    assert.ok(pages > 1);
    assert.equal(eventTexts.size, first.total_events);
    const kinds = [...eventTexts.values()].map((text) => (JSON.parse(text) as { kind: string }).kind);
    assert.ok(kinds.includes('task.created'));
    assert.ok(kinds.includes('task.updated'));
    assert.ok(kinds.includes('note.recorded'));

    await assert.rejects(ledger.readSourcePage({ taskIds: ['T-OTHER'], cursor: first.next_cursor! }),
      (error: unknown) => (error as { code?: string }).code === 'SOURCE_CURSOR_INVALID');
    await assert.rejects(ledger.readSourcePage({ taskStatus: 'done', cursor: first.next_cursor! }),
      (error: unknown) => (error as { code?: string }).code === 'SOURCE_CURSOR_INVALID');
    await assert.rejects(ledger.readSourcePage({ newestFirst: true, cursor: first.next_cursor! }),
      (error: unknown) => (error as { code?: string }).code === 'SOURCE_CURSOR_INVALID');

    const tampered = Buffer.from(first.next_cursor!, 'base64url');
    const token = JSON.parse(tampered.toString('utf8')) as Record<string, unknown>;
    const scopeBlob = String(token['scope_blob']);
    token['scope_blob'] = `${scopeBlob.slice(0, -1)}${scopeBlob.endsWith('A') ? 'B' : 'A'}`;
    await assert.rejects(ledger.readSourcePage({ cursor: Buffer.from(JSON.stringify(token)).toString('base64url') }),
      (error: unknown) => (error as { code?: string }).code === 'SOURCE_CURSOR_INVALID');
    token['scope_blob'] = scopeBlob;
    token['event_index'] = 2;
    await assert.rejects(
      ledger.readSourcePage({ taskIds: ['T-SOURCE'], pageBytes: 128, cursor: Buffer.from(JSON.stringify(token)).toString('base64url'), newestFirst: false }),
      (error: unknown) => (error as { code?: string }).code === 'SOURCE_CURSOR_INVALID',
    );
  } finally { ledger.close(); }
});

test('ledger cursor refuses to join pages across a changed source snapshot', async (t) => {
  const root = await rootFor(t, 'ano-source-change-');
  const ledger = await Ledger.open(root, { sessionId: 'CHANGED' });
  try {
    await ledger.createTask('T-CHANGED', ['src/a.ts'], 'x'.repeat(500));
    const first = await ledger.readSourcePage({ taskIds: ['T-CHANGED'], pageBytes: 128 });
    assert.ok(first.next_cursor);
    await ledger.updateTask('T-CHANGED', { status: 'in_progress' });
    await assert.rejects(ledger.readSourcePage({ taskIds: ['T-CHANGED'], snapshotId: first.snapshot_id, cursor: first.next_cursor! }),
      (error: unknown) => (error as { code?: string }).code === 'SOURCE_SNAPSHOT_CHANGED');
  } finally { ledger.close(); }
});

test('ledger source scope includes lifecycle, session history, and related memory without an empty-scope fallback', async (t) => {
  const root = await rootFor(t, 'ano-source-scope-');
  const created = syntheticEvent('task.created', { id: 'T-LEGACY', declared_files: [] });
  const updated = syntheticEvent('task.updated', { task_id: 'T-LEGACY', status: 'in_progress' });
  const evidence = syntheticEvent('evidence.recorded', { task_id: 'T-LEGACY', evidence: { id: 'E-1' } });
  const other = syntheticEvent('task.created', { id: 'T-OTHER', declared_files: [] });
  const started = syntheticEvent('session.started', { task_id: 'session-start:S-1', host_session_id: 'S-1' });
  const stopped = syntheticEvent('session.stop_checked', { task_id: 'session-stop:S-1:1', host_session_id: 'S-1' });
  const summary = syntheticEvent('note.recorded', {
    note_id: 'c'.repeat(64), kind: 'session_summary', created_at: '2026-12-01T00:00:00.000Z',
    text: JSON.stringify({ host_session_id: 'S-1', tasks: [{ id: 'T-LEGACY' }], files_changed: [] }),
  });
  const anchored = syntheticEvent('note.recorded', {
    note_id: 'd'.repeat(64), kind: 'decision', text: 'anchored', created_at: '2026-12-01T00:00:00.000Z', anchor: { file: 'src/a.ts' },
  });
  const revision = syntheticEvent('memory.revised', {
    intent: 'revise', fact_key: 'fact-a', supersedes: [], reason: 'first', effective_from: null, effective_to: null,
    record: { kind: 'decision', text: 'first', anchor: { file: 'src/a.ts' } },
  });
  const priorRevision = syntheticEvent('memory.revised', {
    intent: 'revise', fact_key: 'fact-a', supersedes: [revision.id], reason: 'second', effective_from: null, effective_to: null,
    record: { kind: 'decision', text: 'second' },
  });
  const related = syntheticEvent('memory.related', { edge: 'depends_on', from_ref: revision.id, to_ref: 'e'.repeat(64), reason: 'history' });
  const unrelated = syntheticEvent('note.recorded', {
    note_id: 'f'.repeat(64), kind: 'decision', text: 'unrelated', created_at: '2026-12-01T00:00:00.000Z', anchor: { file: 'src/b.ts' },
  });
  const events = [created, updated, evidence, other, started, stopped, summary, anchored, revision, priorRevision, related, unrelated];
  const replay = syntheticReplay(events);
  const cursorKey = Buffer.alloc(32, 7);
  const first = readLedgerSourcePage(root, replay, { taskIds: ['T-LEGACY'], sessionIds: ['S-1'], pageBytes: 128, newestFirst: false, cursorKey });
  assert.equal(first.total_events, 6);
  assert.equal(first.scope.all_events, false);
  const lifecycleIds = new Set(first.chunks.map((chunk) => chunk.event_id));
  let cursor = first.next_cursor;
  while (cursor !== null) {
    const page = readLedgerSourcePage(root, replay, { cursor, pageBytes: 128, cursorKey });
    assert.deepEqual(page.scope, first.scope);
    for (const chunk of page.chunks) lifecycleIds.add(chunk.event_id);
    cursor = page.next_cursor;
  }
  assert.deepEqual([...lifecycleIds].sort(), [created, updated, evidence, started, stopped, summary].map((event) => event.id).sort());

  const history = readLedgerSourcePage(root, replay, { relatedFiles: ['src/a.ts'], pageBytes: 262_144, newestFirst: false, cursorKey });
  assert.deepEqual(history.chunks.map((chunk) => chunk.event_id), [anchored, revision, priorRevision, related].map((event) => event.id));

  const sessionOnly = readLedgerSourcePage(root, replay, { taskIds: [], sessionIds: ['S-1'], pageBytes: 262_144, newestFirst: false, cursorKey });
  assert.deepEqual(sessionOnly.chunks.map((chunk) => chunk.event_id), [started, stopped, summary].map((event) => event.id));

  const empty = readLedgerSourcePage(root, replay, { pageBytes: 128, cursorKey });
  assert.equal(empty.total_events, 0);
  assert.equal(empty.scope.all_events, false);
  assert.equal(empty.next_cursor, null);
  assert.equal(empty.complete, true);
  const explicitAll = readLedgerSourcePage(root, replay, { includeAllEvents: true, pageBytes: 262_144, cursorKey });
  assert.equal(explicitAll.total_events, events.length);
});

test('project source-file pages reconstruct UTF-8 bytes and refuse changed snapshots', async (t) => {
  const root = await rootFor(t, 'ano-source-file-');
  const content = `${'中文🙂source\n'.repeat(40)}`;
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'large.ts'), content);
  const first = await readProjectSourcePage(root, { file: 'src/large.ts', pageBytes: 128 });
  assert.equal(first.complete, false);
  let cursor = first.next_cursor;
  const snapshot = first.snapshot_id;
  let reconstructed = first.fragment;
  let pages = 1;
  while (cursor !== null) {
    const page = await readProjectSourcePage(root, { file: 'src/large.ts', pageBytes: 128, snapshotId: snapshot, cursor });
    assert.equal(page.offset_bytes, Buffer.byteLength(reconstructed, 'utf8'));
    reconstructed += page.fragment;
    cursor = page.next_cursor;
    pages += 1;
    assert.ok(pages < 30);
  }
  assert.equal(reconstructed, content);
  assert.equal(first.content_sha256, sha256(content));

  const beforeChange = await readProjectSourcePage(root, { file: 'src/large.ts', pageBytes: 128 });
  await writeFile(join(root, 'src', 'large.ts'), `${content}changed`);
  await assert.rejects(readProjectSourcePage(root, { file: 'src/large.ts', pageBytes: 128, snapshotId: beforeChange.snapshot_id, cursor: beforeChange.next_cursor! }), SourceFileChangedError);
  await assert.rejects(readProjectSourcePage(root, { file: '.env', pageBytes: 128 }), /not allowed/u);
});

test('PM source pages preserve complete task records and detect source mutation', async (t) => {
  const root = await rootFor(t, 'ano-pm-source-');
  await mkdir(join(root, '.pm'), { recursive: true });
  const tasks = { seq: 2, tasks: [
    { id: 'T-PM-A', title: '任务甲', status: 'in_progress', detail: '甲'.repeat(400), checkpoint: { note: '进度', next_step: '下一步', at: '2026-12-01T00:00:00.000Z' } },
    { id: 'T-PM-B', title: '任务乙', status: 'in_progress', detail: '乙'.repeat(400) },
    { id: 'T-DONE', title: '完成', status: 'done', detail: '' },
  ] };
  const file = join(root, '.pm', 'tasks.json');
  await writeFile(file, JSON.stringify(tasks));
  const first = readPmTaskSourcePage(root, { pageBytes: 128 });
  assert.equal(first.total_tasks, 2);
  assert.equal(first.complete, false);
  let cursor = first.next_cursor;
  let reconstructed = new Map<string, string>();
  const append = (page: typeof first) => {
    for (const chunk of page.chunks) {
      assert.equal(sha256(chunk.fragment), chunk.fragment_sha256);
      reconstructed.set(chunk.task_id, `${reconstructed.get(chunk.task_id) ?? ''}${chunk.fragment}`);
      if (chunk.final_fragment) {
        const task = JSON.parse(reconstructed.get(chunk.task_id)!) as { id: string; status: string };
        assert.equal(task.id, chunk.task_id);
        assert.equal(task.status, 'in_progress');
        assert.equal(sha256(reconstructed.get(chunk.task_id)!), chunk.content_sha256);
      }
    }
  };
  append(first);
  let pages = 1;
  while (cursor !== null) {
    const page = readPmTaskSourcePage(root, { snapshotId: first.snapshot_id, cursor, pageBytes: 128 });
    append(page);
    cursor = page.next_cursor;
    pages += 1;
    assert.ok(pages < 40);
  }
  assert.deepEqual([...reconstructed.keys()].sort(), ['T-PM-A', 'T-PM-B']);

  const missing = readPmTaskSourcePage(root, { taskIds: ['T-PM-A', 'T-PM-B', 'T-PM-MISSING'], pageBytes: 128 });
  assert.deepEqual(missing.missing_task_ids, ['T-PM-MISSING']);
  assert.equal(missing.scope_complete, false);
  assert.equal(missing.complete, false);
  assert.equal(missing.has_more, true);
  assert.ok(missing.next_cursor);
  const missingCursor = { value: missing.next_cursor };
  let missingPages = 1;
  let missingContinuation = missing;
  const missingScopeTasks = new Map<string, string>();
  const acceptMissingScopePage = (page: typeof missing) => {
    for (const chunk of page.chunks) {
      missingScopeTasks.set(chunk.task_id, `${missingScopeTasks.get(chunk.task_id) ?? ''}${chunk.fragment}`);
      if (chunk.final_fragment) assert.equal(sha256(missingScopeTasks.get(chunk.task_id)!), chunk.content_sha256);
    }
  };
  acceptMissingScopePage(missing);
  while (missingCursor.value !== null) {
    missingContinuation = readPmTaskSourcePage(root, { snapshotId: missing.snapshot_id, cursor: missingCursor.value, pageBytes: 128 });
    assert.deepEqual(missingContinuation.missing_task_ids, ['T-PM-MISSING']);
    assert.equal(missingContinuation.scope_complete, false);
    assert.equal(missingContinuation.complete, false);
    acceptMissingScopePage(missingContinuation);
    setCursor(missingCursor, missingContinuation.next_cursor);
    missingPages += 1;
    assert.ok(missingPages < 40);
  }
  assert.ok(missingPages > 1, 'missing task IDs remain incomplete without preventing available task pages from advancing');
  assert.deepEqual([...missingScopeTasks.keys()].sort(), ['T-PM-A', 'T-PM-B']);
  assert.equal(missingContinuation.has_more, false);
  assert.equal(missingContinuation.next_cursor, null);

  const stale = readPmTaskSourcePage(root, { pageBytes: 128 });
  await writeFile(file, JSON.stringify({ ...tasks, tasks: [...tasks.tasks, { id: 'T-NEW', title: '新任务', status: 'in_progress' }] }));
  await assert.throws(() => readPmTaskSourcePage(root, { snapshotId: stale.snapshot_id, cursor: stale.next_cursor! }), PmTaskSourceChangedError);
});
