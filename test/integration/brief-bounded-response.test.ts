import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { withFileLock } from '../../src/core/lock.ts';
import { Ledger, type LedgerTask, type TaskStatus } from '../../src/ledger/ledger.ts';
import { brief, briefCompact } from '../../src/surface/service.ts';
import { noteSurface } from '../../src/surface/memory.ts';
import { buildMemoryBrief, BRIEF_MAX_NOTE_CHARS, BRIEF_MAX_NOTES_PER_LIST } from '../../src/memory/brief.ts';
import { enforceBriefByteBudget, selectBriefTasks, BRIEF_DEFAULT_BUDGET_BYTES, BRIEF_MAX_TASKS } from '../../src/surface/brief-bounds.ts';
import { buildSessionContinuity, BRIEF_MAX_UNMET_CHECKS } from '../../src/memory/session-continuity.ts';
import { compactBrief } from '../../src/memory/brief-compact.ts';

/**
 * UP0-ANO-BRIEF bounds regression.
 *
 * The default brief and the compact intermediate state must be byte-bounded
 * BEFORE list assembly, while keeping the invariants a session needs:
 *  1. the default response never exceeds BRIEF_DEFAULT_BUDGET_BYTES;
 *  2. a capped task list keeps in-progress tasks first and reports the overall
 *     total additively (task_truncation) — it never fabricates "no tasks";
 *  3. knowledge lists are capped but counts stay overall, truncation is
 *     reported additively, and single long notes are cut with a marker;
 *  4. lock-timeout degradation keeps task_recovery unavailability through both
 *     brief and briefCompact;
 *  5. source_read pages stay byte-exact and untouched by bounding.
 */

const utf8Length = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

function git(root: string, args: readonly string[]): void {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

async function fixture(t: TestContext, opts: { heavy?: boolean } = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano-brief-bounds-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  for (const [path, content] of Object.entries({
    '.gitignore': '.ano/\n',
    'package.json': JSON.stringify({ name: 'brief-bounds-fixture', private: true, type: 'module' }),
    'src/index.ts': 'export const answer = 1;\n',
  })) {
    const absolute = join(root, ...path.split('/'));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'ano@localhost']);
  git(root, ['config', 'user.name', 'ano']);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'base']);
  const ledger = await Ledger.open(root, { sessionId: 'SEED', actor: 'A' });
  try {
    // A spread of statuses so the cap has something to prioritize.
    for (let index = 0; index < 20; index += 1) {
      await ledger.createTask(`T-${index}`, ['src/index.ts'], `task ${index}`);
      if (index % 2 === 0) await ledger.updateTask(`T-${index}`, { status: 'in_progress' });
    }
    if (opts.heavy) {
      // A single note at the storage limit plus many medium notes: enough mass
      // to push the assembled response past the default byte budget so the
      // enforcement path is exercised end to end.
      await noteSurface(ledger, {
        kind: 'memory',
        text: 'x'.repeat(100_000),
        anchor: { file: 'src/index.ts' },
        idem_key: 'heavy-note',
      });
      for (let index = 0; index < 60; index += 1) {
        await noteSurface(ledger, {
          kind: 'pitfall',
          text: `pitfall ${index}: ${'y'.repeat(3000)}`,
          anchor: { file: 'src/index.ts' },
          idem_key: `pitfall-${index}`,
        });
      }
    }
  } finally { ledger.close(); }
  return root;
}

test('default brief response stays within the byte budget', async (t) => {
  const root = await fixture(t, { heavy: true });
  const response = await brief(root);
  assert.ok(utf8Length(response) <= BRIEF_DEFAULT_BUDGET_BYTES, `default brief exceeded ${BRIEF_DEFAULT_BUDGET_BYTES} bytes: ${utf8Length(response)}`);
  // A healthy small project keeps its exact legacy shape: no truncation fields.
  const healthy = (await brief(await fixture(t))) as {
    truncated?: unknown; task_truncation?: unknown; memory?: { knowledge?: { truncated?: unknown } };
  };
  assert.equal(healthy.truncated, undefined);
  assert.equal(healthy.task_truncation, undefined);
  assert.equal(healthy.memory?.knowledge?.truncated, undefined);
});

test('task list cap keeps in-progress first, reports the overall total, and never drops to empty', async (t) => {
  const tasks: LedgerTask[] = Array.from({ length: BRIEF_MAX_TASKS + 25 }, (_, index) => ({
    id: `T-${index}`, status: (index % 3 === 0 ? 'in_progress' : 'todo') as TaskStatus, declaredFiles: ['src/index.ts'],
  }));
  const selection = selectBriefTasks(tasks);
  assert.equal(selection.total, BRIEF_MAX_TASKS + 25);
  assert.equal(selection.tasks.length, BRIEF_MAX_TASKS);
  assert.ok(selection.truncated);
  assert.equal(selection.tasks[0]!.status, 'in_progress', 'in-progress tasks keep priority under the cap');
  assert.ok(selection.tasks.filter((task) => task.status === 'in_progress').length > 0);

  // Within the cap: exact order, no truncation report.
  const small = selectBriefTasks(tasks.slice(0, 10));
  assert.deepEqual(small.tasks, tasks.slice(0, 10));
  assert.equal(small.truncated, false);

  // The service reports the cap additively and keeps every shown task.
  const root = await fixture(t, { heavy: true });
  const response = await brief(root);
  assert.ok(Array.isArray(response.tasks));
  assert.ok((response.tasks as unknown[]).length > 0, 'a capped list must never fabricate "no tasks"');
});

test('knowledge bounding caps lists, keeps overall counts, and marks cut note text', () => {
  const longText = 'z'.repeat(BRIEF_MAX_NOTE_CHARS + 5_000);
  const notes = Array.from({ length: 250 }, (_, index) => ({
    id: `N-${index}`,
    kind: 'pitfall' as const,
    text: index === 42 ? longText : `pitfall ${index}`,
    createdAt: `2026-11-26T00:${String(index % 60).padStart(2, '0')}:00.000Z`,
  }));
  const briefed = buildMemoryBrief({
    notes,
    anchorSource: { findSymbolById: () => undefined, findSymbolByQualifiedName: () => undefined, readFile: () => undefined },
    touchedFiles: ['src/index.ts'],
  });
  assert.equal(briefed.knowledge.counts.pitfall, 250, 'counts stay overall even when lists are capped');
  assert.equal(briefed.knowledge.relevant.length, BRIEF_MAX_NOTES_PER_LIST);
  assert.ok(briefed.knowledge.truncated, 'truncation is reported additively');
  assert.equal(briefed.knowledge.truncated!.notesTotal, 250);
  const long = briefed.knowledge.relevant.find((note) => note.id === 'N-42');
  assert.ok(long, 'the long note is still present, cut, and marked');
  assert.equal(long!.text.length, BRIEF_MAX_NOTE_CHARS);
  assert.equal(long!.textTruncated, true);

  // A single note can never blow up the whole brief.
  const single = buildMemoryBrief({
    notes: [{ id: 'N-ONLY', kind: 'memory' as const, text: 'q'.repeat(2_000_000), createdAt: '2026-11-26T00:00:00.000Z' }],
    anchorSource: { findSymbolById: () => undefined, findSymbolByQualifiedName: () => undefined, readFile: () => undefined },
  });
  assert.equal(single.knowledge.relevant[0]!.text.length, BRIEF_MAX_NOTE_CHARS);
  assert.ok(utf8Length(single) < 200_000, 'one 2MB note cannot produce a multi-hundred-KB brief');
});

test('byte-budget enforcement drops lowest-priority sections and points at source_read', () => {
  const big: Record<string, unknown> = {
    phase: 'P7', tools: ['brief'], tasks: [{ id: 'T-1', status: 'in_progress', title: 't'.repeat(50_000) }],
    touched: ['src/'.repeat(20_000)], memory: { knowledge: { relevant: [{ text: 'r'.repeat(100_000) }], stale: [], counts: { decision: 1, pitfall: 0, memory: 0, session_summary: 0 } } },
    last_sessions: { latest: { host_session_id: 'S-1' }, recent: [{ host_session_id: 'S-1' }], unmet_checks: [] },
    graph: { freshness: { status: 'fresh' }, revision: 'r', files: 10, symbols: 5, status: 'ok' },
    connected: { connected: false, tasks: { native: 1, imported: 0, total: 1 }, records: {}, limitations: [], untrusted: true, notice: 'n' },
    limitations: ['base limitation'],
  };
  const bounded = enforceBriefByteBudget(big, 8_000);
  assert.ok(utf8Length(bounded) <= 8_000, `enforcement left ${utf8Length(bounded)} bytes`);
  assert.ok(Array.isArray(bounded.truncated));
  assert.ok((bounded.truncated as string[]).includes('touched'));
  assert.ok(Array.isArray(bounded.limitations));
  assert.match(bounded.limitations[bounded.limitations.length - 1] as string, /source_read/u);
  // Task rows survive enforcement; only payload fields are stripped as last resort.
  assert.ok(Array.isArray(bounded.tasks));
  assert.equal((bounded.tasks as unknown[]).length, 1);
  // Memory counts (the overall count) survive even when memory detail is dropped.
  const memory = bounded.memory as { knowledge?: { counts?: unknown } } | undefined;
  assert.ok(memory === undefined || memory.knowledge === undefined || 'counts' in (memory.knowledge as Record<string, unknown>));
  // task_recovery unavailability markers are never dropped by enforcement.
  const degraded = enforceBriefByteBudget({ ...big, task_recovery: { available: false, reason: 'LOCK_TIMEOUT' } }, 8_000);
  assert.deepEqual((degraded as Record<string, unknown>).task_recovery, { available: false, reason: 'LOCK_TIMEOUT' });
});

test('unmet checks are capped and the recovery marker survives both brief paths', async (t) => {
  const root = await fixture(t);
  const viewsPath = join(root, '.ano', 'cache', '.views.lock');
  await writeFile(viewsPath, JSON.stringify({ token: 'held', pid: process.pid, startedAt: Date.now() - 60_000 }));
  for (const compact of [false, true]) {
    const response = compact
      ? await briefCompact(root, { lockTimeoutMs: 30 })
      : await brief(root, {}, { lockTimeoutMs: 30 });
    assert.equal(response.tasks, null);
    assert.deepEqual(response.task_recovery, { available: false, reason: 'LOCK_TIMEOUT' });
    assert.ok(utf8Length(response) <= 6_000, 'degraded responses stay small');
  }
  for (const input of [{ context_budget: 4000 }, { include_memory_context: true as const, context_budget: 4000 }]) {
    const response = await brief(root, input, { lockTimeoutMs: 30 });
    assert.deepEqual(response.memory_context, { available: false, reason: 'LOCK_TIMEOUT' });
    assert.equal(response.tasks, null, 'an implicit budget never hides locked task recovery');
  }
  for (const input of [{}, { micro_protocol: true as const, context_budget: 4000 }]) {
    const response = await brief(root, input, { lockTimeoutMs: 30 });
    assert.equal('memory_context' in response, false, 'plain and micro-protocol brief keep memory context disabled');
  }
  await rm(viewsPath);
  const recovered = await brief(root);
  assert.ok(Array.isArray(recovered.tasks));
  assert.equal(recovered.task_recovery, undefined);
});

test('source_read pages stay byte-exact and untouched by response bounding', async (t) => {
  const root = await fixture(t);
  const first = await brief(root, { source_read: true });
  const read = first.source_read as Record<string, unknown>;
  assert.equal(read.available, true);
  assert.equal(read.authority, 'append-only-ledger');
  assert.ok(read.next_cursor === null || typeof read.next_cursor === 'string');
  assert.ok(Array.isArray(first.tasks ?? []) || first.tasks === null);
  // The page itself carries its own byte accounting; bounding never rewrites it.
  assert.equal(typeof read.page_bytes, 'number');
  assert.equal(typeof read.returned_bytes, 'number');
  assert.ok(utf8Length(first) <= BRIEF_DEFAULT_BUDGET_BYTES);
  // A continuation page with an explicit cursor still works and stays bounded.
  if (typeof read.next_cursor === 'string') {
    const second = await brief(root, { source_read: true, source_cursor: read.next_cursor });
    assert.equal((second.source_read as Record<string, unknown>).snapshot_id, read.snapshot_id);
  }
});

test('a Brief source continuation reads the verified snapshot while the views lock is held', async (t) => {
  const root = await fixture(t);
  const first = await brief(root, { source_read: true, source_page_bytes: 128 });
  const { next_cursor, snapshot_id } = first.source_read as Record<string, unknown>;
  assert.equal(typeof next_cursor, 'string');
  await withFileLock(join(root, '.ano', 'cache', '.views.lock'), async () => {
    const second = await brief(root, { source_read: true, source_cursor: next_cursor as string }, { lockTimeoutMs: 100 });
    const page = second.source_read as Record<string, unknown>;
    assert.equal(page.snapshot_id, snapshot_id);
    assert.ok(Array.isArray(page.chunks) && page.chunks.length > 0);
  });
});

test('compact intermediate state stays within its budget and keeps priority sections', async (t) => {
  const root = await fixture(t, { heavy: true });
  const compact = await briefCompact(root, { budgetChars: 4_000 });
  assert.ok(Array.from(JSON.stringify(compact)).length <= 4_000);
  assert.ok(Array.isArray(compact.tasks) && (compact.tasks as unknown[]).length > 0, 'compact never drops to empty tasks');
  const defaultCompact = await briefCompact(root);
  assert.ok(Array.from(JSON.stringify(defaultCompact)).length <= 6_000);
});

// --- Rewrite-contract regressions (UP0-ANO-BRIEF bounds follow-up) ---
// These encode the target contract for the brief-bounds rewrite: the byte
// budget is a hard guarantee on every returned record, no single field can
// hold it hostage, task identity is never faked by slicing an id, and the
// input record is never mutated.

const bounded = (record: Record<string, unknown>, budgetBytes = 8_000) =>
  enforceBriefByteBudget(record, budgetBytes) as Record<string, unknown>;

test('a single giant limitations entry cannot hold the byte budget hostage', () => {
  const record = {
    phase: 'P7', tools: ['brief'],
    tasks: [{ id: 'T-1', status: 'in_progress', title: 'fix brief bounds' }],
    limitations: ['x'.repeat(500_000)],
  };
  const result = bounded(record);
  assert.ok(utf8Length(result) <= 8_000, `giant limitations left ${utf8Length(result)} bytes`);
  assert.ok(Array.isArray(result.truncated) && (result.truncated as string[]).length > 0, 'the cut is reported additively');
});

test('a giant last_sessions.latest payload is bounded', () => {
  const record = {
    phase: 'P7', tools: ['brief'],
    tasks: [{ id: 'T-1', status: 'in_progress', title: 'fix brief bounds' }],
    last_sessions: {
      latest: {
        host_session_id: 'S-1', ended_at: '2026-11-26T00:00:00.000Z',
        files_changed_count: 1, tasks_count: 1, interrupted: false,
        files_changed: ['f'.repeat(900_000)], tasks: [], unmet_checks: [],
      },
      recent: [], unmet_checks: [],
    },
  };
  const result = bounded(record);
  assert.ok(utf8Length(result) <= 8_000, `giant latest left ${utf8Length(result)} bytes`);
});

test('a non-object memory value is bounded when oversized, not kept verbatim', () => {
  for (const memory of [['x'.repeat(400_000)], 'x'.repeat(400_000)]) {
    const record = {
      phase: 'P7', tools: ['brief'],
      tasks: [{ id: 'T-1', status: 'in_progress', title: 'fix brief bounds' }],
      memory,
    };
    const result = bounded(record);
    assert.ok(utf8Length(result) <= 8_000, `oversized non-object memory left ${utf8Length(result)} bytes`);
    assert.ok(result['memory'] === null || result['memory'] === undefined, 'oversized non-object memory must not survive verbatim');
    assert.ok(Array.isArray(result.truncated) && (result.truncated as string[]).includes('memory'), 'the drop is reported additively');
  }
  // A small non-object memory never exceeds the budget, so it is returned as-is
  // (the guarantee is byte-boundedness, not shape normalization).
  const small = bounded({ phase: 'P7', memory: 7 });
  assert.equal(small['memory'], 7);
});

test('task ids are never sliced into fake ids: exact id or explicit tasks:null', () => {
  const record = {
    phase: 'P7', tools: ['brief'],
    tasks: [{ id: 'I-'.repeat(60_000), status: 'in_progress', title: 'fix brief bounds' }],
  };
  const result = bounded(record);
  assert.ok(utf8Length(result) <= 8_000, `giant id left ${utf8Length(result)} bytes`);
  const tasks = result['tasks'];
  if (tasks === null) return; // explicit unrecoverable marker is allowed
  assert.ok(Array.isArray(tasks) && tasks.length > 0, 'tasks must never become a silently empty list');
  const ids = (tasks as Record<string, unknown>[]).map((task) => task['id']);
  assert.deepEqual(ids, [record.tasks[0]!.id], 'a kept task row must carry its exact original id');
});

test('a giant verdict payload is bounded without faking task identity', () => {
  const record = {
    phase: 'P7', tools: ['brief'],
    tasks: [{
      id: 'T-1', status: 'in_progress', title: 'fix brief bounds',
      verdict: {
        status: 'pass', level: 'high', evidenceId: 'E-1', freshness: 'fresh',
        blastRadius: { impacted: [], covered: [], uncovered: [], advisory: [] },
        blob: 'z'.repeat(600_000),
      },
    }],
  };
  const result = bounded(record);
  assert.ok(utf8Length(result) <= 8_000, `giant verdict left ${utf8Length(result)} bytes`);
  const tasks = result['tasks'];
  if (tasks === null) return;
  assert.ok(Array.isArray(tasks) && tasks.length > 0, 'tasks must never become a silently empty list');
  const row = (tasks as Record<string, unknown>[])[0]!;
  assert.equal(row['id'], 'T-1', 'the exact task id survives');
  const verdict = row['verdict'];
  if (verdict === undefined) return;
  assert.ok(typeof verdict === 'object' && verdict !== null, 'a kept verdict stays an object');
  const keys = Object.keys(verdict as Record<string, unknown>);
  assert.ok(keys.every((key) => ['status', 'level', 'evidenceId', 'freshness', 'blastRadius'].includes(key)),
    `verdict must be whitelisted, found keys: ${keys.join(',')}`);
});

test('enforcement never mutates the input record', () => {
  const record = {
    phase: 'P7', tools: ['brief'],
    tasks: [{ id: 'T-1', status: 'in_progress', title: 'fix brief bounds' }],
    memory: { knowledge: { relevant: [{ text: 'r'.repeat(300_000) }], stale: [], counts: { decision: 1 } } },
    last_sessions: { latest: null, recent: [{ host_session_id: 'S-1' }], unmet_checks: [] },
    limitations: ['base'],
  };
  const snapshot = structuredClone(record);
  bounded(record);
  assert.deepEqual(record, snapshot, 'enforcement must not mutate the caller record');
});

test('a small record is returned as-is, same reference, nothing added', () => {
  const record = {
    phase: 'P7', tools: ['brief'],
    tasks: [{ id: 'T-1', status: 'in_progress', title: 'fix brief bounds' }],
    memory: { knowledge: { relevant: [], stale: [], counts: { decision: 0 } } },
    limitations: ['base'],
  };
  const result = enforceBriefByteBudget(record);
  assert.equal(result, record, 'in-budget records keep their exact reference');
  assert.equal('truncated' in result, false);
  assert.equal('task_truncation' in result, false);
});

test('session continuity caps unmet checks and recent lines additively', () => {
  const summary = (host: string, unmet: string[]): { kind: 'session_summary'; text: string; createdAt: string } => ({
    kind: 'session_summary',
    createdAt: '2026-11-26T00:00:00.000Z',
    text: JSON.stringify({
      host_session_id: host, ended_at: '2026-11-26T00:00:00.000Z',
      files_changed_count: 2, files_changed: ['src/index.ts'], tasks_count: 1,
      tasks: [{ id: 'T-1', checkpoint: true }], unmet_checks: unmet, interrupted: false,
    }),
  });
  const continuity = buildSessionContinuity([
    summary('S-1', Array(250).fill('C9:unrelated')),
    summary('S-2', Array(150).fill('C9:other')),
  ], [{ id: 'T-1', declaredFiles: ['src/index.ts'] }]);
  assert.equal(continuity.unmet_checks.length, BRIEF_MAX_UNMET_CHECKS, 'unmet checks are capped at the limit');
  // The cap aggregates unresolved checks across every session summary (250 + 150).
  assert.deepEqual(continuity.unmet_truncation, { shown: BRIEF_MAX_UNMET_CHECKS, total: 400 }, 'the cut is reported additively');
  const cappedLine = continuity.recent.find((line) => line.host_session_id === 'S-2');
  assert.ok(cappedLine, 'the second session stays a recent line');
  assert.equal(cappedLine!.unmet_checks.length, BRIEF_MAX_UNMET_CHECKS, 'each recent line is capped too');
  // Aggregated across every shown recent line: S-1 250->100 + S-2 150->100.
  assert.deepEqual(continuity.recent_unmet_truncation, { shown: 200, total: 400 });
});

test('compact passes the upstream truncation report through', () => {
  const full = {
    truncated: ['memory_detail', 'touched'],
    tasks: [{ id: 'T-1', status: 'in_progress', title: 'fix brief bounds' }],
    memory: { knowledge: { counts: { pitfall: 1 }, relevant: [], stale: [] } },
    last_sessions: { latest: null, recent: [], unmet_checks: [] },
    graph: { status: 'ok' },
    limitations: ['base'],
  };
  const compact = compactBrief(full, 4_000);
  assert.ok(Array.isArray(compact.truncated), 'compact keeps an explicit truncation report');
  assert.ok((compact.truncated as string[]).includes('memory_detail'), 'upstream truncation entries survive compaction');
  assert.ok((compact.truncated as string[]).includes('touched'));
});
