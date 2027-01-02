import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { Ledger } from '../../src/ledger/ledger.ts';
import { appendAtomically, listSegmentFiles } from '../../src/ledger/append.ts';
import { encodeBatch, encodeEvents } from '../../src/ledger/segment.ts';
import { hashEvent, type LedgerEvent } from '../../src/ledger/event.ts';
import { ulid } from '../../src/core/ulid.ts';
import { withFileLock } from '../../src/core/lock.ts';

/**
 * Ledger concurrency worker (ledger-concurrency-performance fixture).
 *
 * One OS child process per concurrent writer, following the repo's established
 * worker convention (src/cluster/simulation/replica-worker.ts driven by
 * test/integration/replica-process.test.ts): JSON-lines protocol over
 * stdin/stdout, `process.execPath` + this file as argv, bounded stderr, and an
 * explicit shutdown so a live SQLite handle never leaks on Windows.
 *
 * The worker never touches a real project: every op receives an explicit
 * tmpdir root from the parent. Output is one JSON line per request; nothing
 * else is printed so the parent's captured output stays short.
 */

type OpResult = Record<string, unknown>;

/** Request id/root of the line currently being processed (for mid-op ACKs). */
let currentRequestId = '';
let currentRoot = '';

interface WorkerRequest {
  readonly id: string;
  readonly op: string;
  readonly root: string;
  readonly payload?: Record<string, unknown>;
}

let ledger: Ledger | undefined;
/** Segment bytes observed before the current op, for no-write assertions. */
let segmentBytesBefore = '';

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function ledgerDir(root: string): string {
  return join(root, '.ano', 'ledger');
}

function segmentSnapshot(root: string): { readonly names: readonly string[]; readonly bytes: number } {
  const directory = ledgerDir(root);
  const names = existsSync(directory) ? listSegmentFiles(directory) : [];
  let bytes = 0;
  for (const name of names) bytes += statSync(join(directory, name)).size;
  return { names, bytes };
}

function closeLedger(): void {
  try { ledger?.close(); } catch { /* already closed */ }
  ledger = undefined;
}

process.on('exit', () => { closeLedger(); });
process.on('beforeExit', () => { closeLedger(); });

/**
 * Lock wait for the ordinary write path.
 *
 * The production default is 10s, which is right for interactive use but too
 * tight when eight writers share one ledger on a loaded CI runner: the queue
 * then reports LOCK_TIMEOUT instead of a real contention result. Only this
 * test fixture raises it; the dedicated live-lock case still passes its own
 * short timeout and keeps proving that a foreign holder is respected.
 */
const WRITE_LOCK_TIMEOUT_MS = Number(process.env.ANO_LEDGER_CONCURRENCY_LOCK_TIMEOUT_MS ?? 60_000);

async function openLedger(root: string, sessionId: string, lockTimeoutMs?: number): Promise<Ledger> {
  if (ledger) closeLedger();
  ledger = await Ledger.open(root, {
    sessionId,
    lockTimeoutMs: lockTimeoutMs ?? WRITE_LOCK_TIMEOUT_MS,
  });
  return ledger;
}

async function opReady(_root: string, _payload: Record<string, unknown>): Promise<OpResult> {
  return { ready: true, pid: process.pid, uptimeMs: Math.round(process.uptime() * 1_000) };
}

/**
 * One writer's full transaction: create (unique idem key) -> update -> retry
 * the create with the same idem key. Every step is timed so the parent can
 * report real latencies instead of an asserted guess.
 */
async function opRun(root: string, payload: Record<string, unknown>): Promise<OpResult> {
  const sessionId = String(payload.sessionId ?? '');
  const taskId = String(payload.taskId ?? '');
  const idemKey = String(payload.idemKey ?? '');
  const ledgerHandle = await openLedger(root, sessionId);
  const steps: OpResult[] = [];
  const mark = (label: string, fn: () => Promise<unknown>): Promise<unknown> =>
    fn().then(
      (value) => { steps.push({ step: label, ok: true, ms: 0, value: summarize(value) }); return value; },
      (error) => { steps.push({ step: label, ok: false, error: { code: String((error as { code?: unknown })?.code ?? ''), message: String(error).slice(0, 300) } }); throw error; },
    );

  const t0 = Date.now();
  const created = await mark('create', async () => ledgerHandle.createTask(taskId, ['src/alpha.ts'], `task ${taskId}`, idemKey));
  const t1 = Date.now();
  const updated = await mark('update', async () => ledgerHandle.updateTask(taskId, { status: 'in_progress' }, `${idemKey}:update`));
  const t2 = Date.now();
  const retried = await mark('retry', async () => ledgerHandle.createTask(taskId, ['src/alpha.ts'], `task ${taskId}`, idemKey));
  const t3 = Date.now();
  for (const step of steps) step.ms = 0;
  steps[0]!.ms = t1 - t0;
  steps[1]!.ms = t2 - t1;
  steps[2]!.ms = t3 - t2;
  const createdEvent = (created as { event?: { id: string } }).event;
  const retriedEvent = (retried as { event?: { id: string } }).event;
  return {
    steps,
    createdEventId: createdEvent?.id,
    retriedEventId: retriedEvent?.id,
    duplicateOnRetry: (retried as { duplicate?: boolean }).duplicate === true,
    segmentBytesAfter: segmentSnapshot(root).bytes,
  };
}

function summarize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value === undefined ? null : value;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.declared_files)) record.declared_files = `<${String(record.declared_files.length)} files>`;
  if (typeof record.id === 'string' && record.id.length > 16) record.id = `${record.id.slice(0, 8)}…`;
  return record;
}

async function opOpen(root: string, payload: Record<string, unknown>): Promise<OpResult> {
  const sessionId = String(payload.sessionId ?? 'CONC-READER');
  const ledgerHandle = await openLedger(root, sessionId);
  const tasks = ledgerHandle.getTasks().map((task) => ({ id: task.id, status: task.status }));
  return { tasks, segmentCount: segmentSnapshot(root).names.length };
}

/** Acquire the shared views lock, ACK while still holding it, then hold. */
async function opHoldLock(root: string, payload: Record<string, unknown>): Promise<OpResult> {
  const ms = Number(payload.ms ?? 1_000);
  const path = join(root, '.ano', 'cache', '.views.lock');
  await withFileLock(path, async () => {
    // ACK before waiting: the parent's request resolves while the lock is
    // still held, so no sleep-based synchronization is needed.
    output(JSON.stringify({ id: currentRequestId, ok: true, acquired: true }));
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
  return { held: true, ms };
}

/** Acquire (now free) and release the views lock, proving release. */
async function opReleaseLock(_root: string, _payload: Record<string, unknown>): Promise<OpResult> {
  const path = join(currentRoot, '.ano', 'cache', '.views.lock');
  await withFileLock(path, async () => {});
  return { released: true };
}

/** Attempt one append against a held lock; expect LOCK_TIMEOUT and zero writes. */
async function opLockTimeout(root: string, payload: Record<string, unknown>): Promise<OpResult> {
  const sessionId = String(payload.sessionId ?? '');
  const taskId = String(payload.taskId ?? '');
  const idemKey = String(payload.idemKey ?? '');
  const timeoutMs = Number(payload.timeoutMs ?? 300);
  const before = segmentSnapshot(root);
  const lockPath = join(ledgerDir(root), `.${sessionId.replace(/[^A-Za-z0-9_-]/g, '')}.lock`);
  let outcome: OpResult;
  try {
    const ledgerHandle = await openLedger(root, sessionId, timeoutMs);
    await ledgerHandle.createTask(taskId, ['src/b.ts'], 'must not commit', idemKey);
    outcome = { timedOut: false };
  } catch (error) {
    const code = String((error as { code?: unknown })?.code ?? '');
    outcome = {
      timedOut: code === 'LOCK_TIMEOUT',
      code,
      message: String(error).slice(0, 300),
      ownerAlive: (error as { owner?: { alive: boolean | null } }).owner?.alive ?? null,
    };
  } finally { closeLedger(); }
  const after = segmentSnapshot(root);
  return {
    ...outcome,
    wroteNothing: before.names.length === after.names.length && before.bytes === after.bytes,
    sessionLockLeftBehind: existsSync(lockPath),
  };
}

/** Append garbage after the last committed batch: replay ignores that tail. */
async function opCorruptTail(root: string, payload: Record<string, unknown>): Promise<OpResult> {
  const name = String(payload.segment ?? '');
  const path = join(ledgerDir(root), name);
  appendFileSync(path, `{not-json\n`);
  return { corruptedTail: true, path };
}

/**
 * Tamper one character INSIDE a committed task.created line: the title keeps
 * its byte length, so the line stays valid JSON but the committed batch
 * checksum and hash chain must fail closed on the next open.
 */
async function opCorrupt(root: string, payload: Record<string, unknown>): Promise<OpResult> {
  const name = String(payload.segment ?? '');
  const path = join(ledgerDir(root), name);
  const raw = readFileSync(path);
  const lines = raw.toString('utf8').split('\n');
  let target = -1;
  for (let index = 1; index < lines.length; index += 1) {
    let value: unknown;
    try { value = JSON.parse(lines[index] ?? ''); } catch { continue; }
    const record = value as { kind?: string; payload?: { title?: string } };
    if (record?.kind === 'task.created' && typeof record.payload?.title === 'string' && record.payload.title.length > 0) {
      target = index;
      break;
    }
  }
  if (target < 1 || lines[target] === undefined) throw new Error(`segment ${name} has no committed task.created line to tamper`);
  const line = lines[target]!;
  const titleStart = line.indexOf('"title":"');
  if (titleStart < 0) throw new Error('task.created line carries no title field');
  const valueStart = titleStart + 8;
  const original = line[valueStart]!;
  lines[target] = `${line.slice(0, valueStart)}${original === 'a' ? 'b' : 'a'}${line.slice(valueStart + 1)}`;
  writeFileSync(path, lines.join('\n'));
  return { corruptedCommitted: true, path, line: target };
}

/** Remove one committed segment so observers fail closed (or clear ghosts). */
async function opDeleteSegment(root: string, payload: Record<string, unknown>): Promise<OpResult> {
  const name = String(payload.segment ?? '');
  rmSync(join(ledgerDir(root), name), { force: true });
  return { deleted: true, segment: name, remaining: segmentSnapshot(root).names.length };
}

/** Reopen after the segment vanished: views must rebuild without ghost rows. */
async function opGhostClear(root: string, payload: Record<string, unknown>): Promise<OpResult> {
  const sessionId = String(payload.sessionId ?? 'GHOST-READER');
  const ledgerHandle = await openLedger(root, sessionId);
  const tasksAfterGone = ledgerHandle.getTasks().length;
  // Semantics survive: a fresh task can still be committed on the rebuilt log.
  const recreated = await ledgerHandle.createTask(String(payload.newTaskId ?? 'T-AFTER-GHOST'), ['src/a.ts'], 'after ghost clear');
  return {
    ghostTasksRemaining: tasksAfterGone,
    recreatedOk: recreated.duplicate === false,
    recreatedEventId: recreated.event?.id,
  };
}

/**
 * Page through every event with readSourcePage, oldest first. Fragments are
 * concatenated back into the full event text and hashed on the worker side,
 * so the parent diffs a real reconstruction against replayLedger's raw event
 * index instead of re-reading the digests the page already reported.
 */
async function opRawPage(root: string, payload: Record<string, unknown>): Promise<OpResult> {
  const ledgerHandle = await openLedger(root, String(payload.sessionId ?? 'PAGE-READER'));
  // Large ledgers page at the maximum page size; small fixtures keep 512B
  // pages so the fragment-splitting path stays exercised.
  const pageBytes = Number(payload.pageBytes ?? 512);
  const taskIds = Array.isArray(payload.taskIds) ? (payload.taskIds as unknown[]).map((id) => String(id)) : undefined;
  const fragments = new Map<string, Array<{ text: string; sha256: string; bytes: number; final: boolean }>>();
  let cursor: string | null = null;
  let pages = 0;
  for (;;) {
    const page = await ledgerHandle.readSourcePage({
      pageBytes,
      newestFirst: false,
      includeAllEvents: taskIds === undefined,
      ...(taskIds ? { taskIds } : {}),
      ...(cursor ? { cursor } : {}),
    });
    pages += 1;
    for (const chunk of page.chunks) {
      const list = fragments.get(chunk.event_id) ?? [];
      list.push({ text: chunk.fragment, sha256: chunk.fragment_sha256, bytes: chunk.fragment_bytes, final: chunk.final_fragment });
      fragments.set(chunk.event_id, list);
      if (chunk.final_fragment) {
        const rebuilt = list.map((part) => part.text).join('');
        const rebuiltBytes = Buffer.byteLength(rebuilt, 'utf8');
        if (rebuiltBytes !== chunk.content_bytes) throw new Error(`event ${chunk.event_id} reconstruction size ${rebuiltBytes} != ${chunk.content_bytes}`);
        if (sha256(rebuilt) !== chunk.content_sha256) throw new Error(`event ${chunk.event_id} reconstruction digest != content_sha256`);
        for (const part of list) {
          if (sha256(part.text) !== part.sha256) throw new Error(`event ${chunk.event_id} fragment digest mismatch`);
        }
      }
    }
    if (!page.has_more || !page.next_cursor) break;
    cursor = page.next_cursor;
    if (pages > 10_000) throw new Error('raw page loop exceeded 10k pages');
  }
  const events: Array<{ id: string; sha256: string; bytes: number }> = [];
  for (const [id, parts] of fragments) {
    if (!parts.at(-1)?.final) throw new Error(`event ${id} never completed a fragment chain`);
    const rebuilt = parts.map((part) => part.text).join('');
    events.push({ id, sha256: sha256(rebuilt), bytes: Buffer.byteLength(rebuilt, 'utf8') });
  }
  events.sort((left, right) => left.id.localeCompare(right.id));
  return { pages, count: events.length, events, logHash: sha256(events.map((event) => event.id).join(',')) };
}

/**
 * O(N) synthetic large-ledger seed: builds events incrementally and appends
 * one batch at a time, so neither memory nor per-append hashing scales with
 * the whole file. The segment format is identical to the real append path
 * (segment.started header + checksummed batches of task.created events).
 */
async function opSeedLarge(root: string, payload: Record<string, unknown>): Promise<OpResult> {
  const sessionId = String(payload.sessionId ?? 'LARGE-SEED');
  const targetBytes = Number(payload.targetBytes ?? 0);
  const perTaskBytes = Math.max(4_096, Number(payload.perTaskBytes ?? 65_536));
  const directory = ledgerDir(root);
  const segmentName = `${new Date().toISOString().replace(/[:.]/g, '-')}-${sessionId}.jsonl`;
  const path = join(directory, segmentName);
  const prefix = 'src/generated/';
  const suffix = '.ts';
  const fill = Math.max(1, perTaskBytes - prefix.length - suffix.length - 16);
  const actor = 'ledger-concurrency-large-seed';
  const t0 = Date.now();
  let previous = '0'.repeat(64);
  let count = 0;
  let totalBytes = 0;
  let lastDeclaredBytes = 0;
  // Header first: an empty observed map makes no promise, which replay accepts.
  const header: LedgerEvent = {
    id: ulid(),
    hlc: { physical: Date.now(), logical: 0, actor },
    actor,
    kind: 'segment.started',
    payload: { session_id: sessionId, started_at: new Date().toISOString(), actor, observed: {} },
    prev_hash: previous,
  };
  previous = hashEvent(header);
  appendAtomically(path, encodeEvents([header]));
  const batchSize = 200;
  let batch: LedgerEvent[] = [];
  let batchIndex = 0;
  while (targetBytes <= 0 || totalBytes < targetBytes) {
    // Unique declared path per task so related-files expansion in
    // readSourcePage returns only that task's events, not all 1200.
    const declared = [`${prefix}${String(count).padStart(fill, '0')}${suffix}`];
    lastDeclaredBytes = Buffer.byteLength(JSON.stringify(declared), 'utf8');
    const event: LedgerEvent = {
      id: ulid(),
      hlc: { physical: Date.now(), logical: 0, actor },
      actor,
      kind: 'task.created',
      payload: { task_id: `SEED-${String(count).padStart(8, '0')}`, title: `seed task ${count}`, declared_files: declared, status: 'todo' },
      idem_key: `large-seed:${count}`,
      prev_hash: previous,
    };
    previous = hashEvent(event);
    batch.push(event);
    count += 1;
    if (batch.length >= batchSize) {
      appendAtomically(path, encodeBatch(`batch-${String(batchIndex).padStart(8, '0')}`, batch));
      batch = [];
      batchIndex += 1;
    }
    if (targetBytes > 0 && count % 50 === 0) totalBytes = segmentSnapshot(root).bytes;
  }
  if (batch.length > 0) appendAtomically(path, encodeBatch(`batch-${String(batchIndex).padStart(8, '0')}`, batch));
  totalBytes = segmentSnapshot(root).bytes;
  return { count, totalBytes, wallMs: Date.now() - t0, segment: segmentName, declaredBytes: lastDeclaredBytes };
}

/** Open the large ledger read-only and report how many tasks views materialize. */
async function opLargeStats(root: string, payload: Record<string, unknown>): Promise<OpResult> {
  const sessionId = String(payload.sessionId ?? 'LARGE-STATS');
  const ledgerHandle = await openLedger(root, sessionId);
  const tasks = ledgerHandle.getTasks();
  return { taskCount: tasks.length, segmentCount: segmentSnapshot(root).names.length };
}

async function opShutdown(): Promise<OpResult> {
  closeLedger();
  // ACK first so the parent's pending request resolves before we exit.
  return { ack: true };
}

const handlers: Record<string, (root: string, payload: Record<string, unknown>) => Promise<OpResult>> = {
  ready: opReady,
  run: opRun,
  open: opOpen,
  holdLock: opHoldLock,
  releaseLock: opReleaseLock,
  lockTimeout: opLockTimeout,
  corrupt: opCorrupt,
  corruptTail: opCorruptTail,
  deleteSegment: opDeleteSegment,
  ghostClear: opGhostClear,
  rawPage: opRawPage,
  seedLarge: opSeedLarge,
  largeStats: opLargeStats,
  shutdown: opShutdown,
};

const input = createInterface({ input: process.stdin, terminal: false });
const output = (line: string): void => { process.stdout.write(`${line}\n`); };

input.on('line', async (raw: string) => {
  let request: WorkerRequest;
  try {
    request = JSON.parse(raw) as WorkerRequest;
  } catch {
    output(JSON.stringify({ id: '', ok: false, error: { code: 'BAD_REQUEST', message: 'invalid JSON line' } }));
    return;
  }
  const handler = handlers[request.op];
  if (!handler) {
    output(JSON.stringify({ id: request.id, ok: false, error: { code: 'UNKNOWN_OP', message: request.op } }));
    return;
  }
  try {
    currentRequestId = request.id;
    currentRoot = request.root;
    const result = await handler(request.root, request.payload ?? {});
    currentRequestId = '';
    currentRoot = '';
    output(JSON.stringify({ id: request.id, ok: true, ...result }));
    if (request.op === 'shutdown') process.exit(0);
  } catch (error) {
    currentRequestId = '';
    currentRoot = '';
    output(JSON.stringify({
      id: request.id,
      ok: false,
      error: { code: String((error as { code?: unknown })?.code ?? 'WORKER_ERROR'), message: String(error).slice(0, 600) },
    }));
  }
});

input.on('close', () => { closeLedger(); process.exit(0); });
