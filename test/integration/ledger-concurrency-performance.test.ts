import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { Ledger } from '../../src/ledger/ledger.ts';
import { replayLedger } from '../../src/ledger/replay.ts';

/**
 * Ledger multi-session concurrency + performance (test-only).
 *
 * Eight independent OS child processes (one per concurrent writer session)
 * share one synthetic ledger root in a tmpdir; no real project is touched and
 * no src/ file is modified. The parent orchestrates:
 *
 *   T1 8 writers race create -> update -> idempotent retry through the real
 *      Ledger append path; a barrier proves all 8 were alive concurrently;
 *      replay and views must agree and each idem key must land once.
 *   T2 live-lock timeout: a foreign holder pins the shared views lock while
 *      8 writers append; every append must fail with LOCK_TIMEOUT, write
 *      nothing and leave the owner untouched.
 *   T3 committed-history corruption fails closed; a vanished segment clears
 *      ghost views rows without breaking later writes.
 *   T4 concurrent raw source pages must reconstruct every event byte-exactly
 *      (cursor/page semantics are covered by test/unit/source-read.test.ts;
 *      this file only cross-checks integrity under concurrency).
 *   T5 optional large ledger (~568MB) via ANO_LEDGER_CONCURRENCY_LARGE_BYTES.
 *
 * Latencies are measured, never asserted against exaggerated thresholds: the
 * deterministic claims are "8 processes really ran concurrently and every
 * commit landed exactly once".
 */

const WORKER_SOURCE = fileURLToPath(new URL('../../test/harness/ledger-concurrency-worker.ts', import.meta.url));
const DEFAULT_WORKERS = 8;
const WORKER_REQUEST_TIMEOUT_MS = 60_000;
const WORKER_EXIT_TIMEOUT_MS = 10_000;

const workerCount = Number(process.env.ANO_LEDGER_CONCURRENCY_WORKERS ?? DEFAULT_WORKERS);

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function removeTempRoot(root: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rmSync(root, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt >= 9) {
        console.warn(`ledger-concurrency: temp root not removable (kept for inspection): ${root} — ${String(error)}`);
        return;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

async function rootFor(t: TestContext, prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => removeTempRoot(root));
  return root;
}

// ---------------------------------------------------------------------------
// Worker session: JSON-lines request/response, bounded stderr, hard timeouts.
// ---------------------------------------------------------------------------

interface WorkerSession {
  readonly child: ChildProcess;
  request(id: string, op: string, root: string, payload?: Record<string, unknown>): Promise<Record<string, unknown>>;
  stop(): Promise<void>;
}

interface PendingRequest {
  readonly resolve: (value: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function startWorker(t: TestContext): WorkerSession {
  const child = spawn(process.execPath, [WORKER_SOURCE], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const pending = new Map<string, PendingRequest>();
  let stderrTail = '';
  let exited = false;
  const failure = (message: string): Error => new Error(`ledger worker died: ${message}${stderrTail === '' ? '' : `\nstderr: ${stderrTail.slice(-800)}`}`);

  let stdoutBuffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdoutBuffer += chunk;
    let newline: number;
    // A JSON line can straddle two stdout chunks: only parse complete lines.
    while ((newline = stdoutBuffer.indexOf('\n')) >= 0) {
      const line = stdoutBuffer.slice(0, newline);
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      let message: { id?: string; ok?: boolean; error?: { message?: string } };
      try {
        message = JSON.parse(line) as { id?: string; ok?: boolean; error?: { message?: string } };
      } catch {
        continue; // protocol violations surface through the request timeout
      }
      const id = message.id;
      if (typeof id !== 'string') continue;
      const waiter = pending.get(id);
      if (!waiter) continue;
      pending.delete(id);
      clearTimeout(waiter.timer);
      if (message.ok === false) {
        waiter.reject(new Error(`worker op failed: ${String(message.error?.message ?? 'unknown error')}`));
      } else {
        waiter.resolve(message as unknown as Record<string, unknown>);
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-4_000); });
  child.on('exit', () => {
    exited = true;
    for (const waiter of [...pending.values()]) {
      clearTimeout(waiter.timer);
      waiter.reject(failure('worker exited before answering'));
    }
  });

  const request = (id: string, op: string, root: string, payload?: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (exited) return Promise.reject(failure('worker already exited'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`worker request ${op}#${id} timed out after ${WORKER_REQUEST_TIMEOUT_MS}ms${stderrTail === '' ? '' : `: ${stderrTail.slice(-400)}`}`));
      }, WORKER_REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, op, root, ...(payload ? { payload } : {}) })}\n`);
    });
  };

  const stop = async (): Promise<void> => {
    if (exited) return;
    try {
      await request(`stop-${Date.now()}`, 'shutdown', '');
    } catch { /* the worker is already gone */ }
    const deadline = Date.now() + WORKER_EXIT_TIMEOUT_MS;
    while (!exited && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    if (!exited) {
      child.kill('SIGKILL');
      const reaped = Date.now() + WORKER_EXIT_TIMEOUT_MS;
      while (!exited && Date.now() < reaped) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  };

  t.after(() => { void stop(); });
  return { child, request, stop };
}

// ---------------------------------------------------------------------------
// Measurement helpers (reporting only — no threshold assertions).
// ---------------------------------------------------------------------------

interface Sample { readonly label: string; readonly ms: number }

function summarize(samples: readonly Sample[]): string {
  if (samples.length === 0) return 'no samples';
  const values = samples.map((sample) => sample.ms).sort((left, right) => left - right);
  const pick = (ratio: number): number => values[Math.min(values.length - 1, Math.floor(ratio * values.length))]!;
  const byLabel = new Map<string, number[]>();
  for (const sample of samples) byLabel.set(sample.label, [...(byLabel.get(sample.label) ?? []), sample.ms]);
  const parts = [...byLabel].map(([label, values]) => {
    values.sort((left, right) => left - right);
    return `${label}=min${values[0]}/p50${values[Math.floor(values.length / 2)]}/p95${values[Math.min(values.length - 1, Math.ceil(values.length * 0.95) - 1)]}/max${values.at(-1)}`;
  });
  return `${parts.join(' ')} (n=${samples.length})`;
}

function report(label: string, samples: readonly Sample[], wallMs: number): void {
  const throughput = wallMs > 0 ? (samples.length / (wallMs / 1_000)).toFixed(1) : 'n/a';
  console.log(`ledger-concurrency ${label}: ${summarize(samples)} | wall=${wallMs}ms ops/s=${throughput}`);
}

// ---------------------------------------------------------------------------
// T1: 8 independent processes, same root, different sessions, one barrier.
// ---------------------------------------------------------------------------

test(`${workerCount} independent processes commit unique tasks, idempotent retries land once, replay agrees with views`, { timeout: 120_000 }, async (t) => {
  assert.ok(Number.isInteger(workerCount) && workerCount >= 2, 'worker count must be an integer >= 2');
  const root = await rootFor(t, 'ano-ledger-concurrency-');
  const ledgerDir = join(root, '.ano', 'ledger');
  const sessions = Array.from({ length: workerCount }, (_, index) => `CONC-${String(index).padStart(2, '0')}`);
  const taskIds = sessions.map((session) => `TASK-${session.slice(-2)}`);

  const workers = sessions.map(() => startWorker(t));
  try {
    // Barrier: every writer must be alive and waiting before any write starts.
    // The parent only releases the `run` op after all 8 answered `ready`, so
    // "concurrency actually happened" is proven by construction, not timing.
    const barrier = Date.now();
    await Promise.all(workers.map((worker, index) => worker.request(`barrier-${index}`, 'ready', root)));
    const readyWall = Date.now() - barrier;
    console.log(`ledger-concurrency barrier: ${workerCount} workers alive in ${readyWall}ms`);

    const runAt = Date.now();
    const results = await Promise.all(workers.map((worker, index) => worker.request(
      `run-${index}`,
      'run',
      root,
      { sessionId: sessions[index], taskId: taskIds[index], idemKey: `conc:create:${taskIds[index]}` },
    )));
    const wall = Date.now() - runAt;

    for (const [index, result] of results.entries()) {
      assert.equal(result.ok, true, `worker ${index} failed: ${JSON.stringify(result).slice(0, 400)}`);
    }
    // Unique tasks: exactly one task.created per writer.
    const created = results.map((result) => String(result.createdEventId));
    assert.equal(new Set(created).size, workerCount, 'each writer committed a distinct event');
    // Idempotent retry: same event id, duplicate flag, never a second row.
    for (const [index, result] of results.entries()) {
      const steps = result.steps as Array<{ step: string; ok: boolean; ms?: number; duplicateOnRetry?: boolean }>;
      assert.deepEqual(steps.map((step) => step.step), ['create', 'update', 'retry']);
      assert.ok(steps.every((step) => step.ok), `worker ${index} step failed`);
      assert.equal(typeof steps[0]?.ms === 'number' ? steps[0]!.ms : -1, steps[0]?.ms, 'create latency recorded');
      assert.equal(result.duplicateOnRetry, true, `worker ${index} retry must be a duplicate`);
      assert.equal((result.retriedEventId as string), created[index], `worker ${index} retry must return the original event`);
    }
    // Raw log: one segment per session, header + task.created + task.updated.
    const segmentNames = readdirSync(ledgerDir).filter((name) => name.endsWith('.jsonl')).sort();
    assert.equal(segmentNames.length, workerCount, 'one segment per writer session');
    const replayed = replayLedger(ledgerDir);
    const committedEvents = replayed.entries.filter((entry) => entry.event.kind !== 'segment.started');
    assert.equal(committedEvents.length, workerCount * 2, 'exactly create+update per writer, nothing else');
    assert.equal(new Set(committedEvents.map((entry) => entry.event.id)).size, workerCount * 2, 'no duplicate event ids');

    // Views must agree with replay: a fresh reader sees the same 8 tasks.
    const reader = await Ledger.open(root, { sessionId: 'CONC-READER' });
    try {
      const tasks = reader.getTasks();
      assert.equal(tasks.length, workerCount, 'views materialize exactly the committed tasks');
      assert.deepEqual(tasks.map((task) => task.id).sort(), [...taskIds].sort());
      assert.ok(tasks.every((task) => task.status === 'in_progress'));
      // Replay-derived task set is identical to the views-derived set.
      const replayTaskIds = replayed.entries
        .filter((entry) => entry.event.kind === 'task.created')
        .map((entry) => String(entry.event.payload.task_id));
      assert.deepEqual([...replayTaskIds].sort(), [...taskIds].sort());
    } finally { reader.close(); }

    report('t1 create/update/retry', (results.flatMap((result) => (result.steps as Array<Sample & { step: string }>).map((step) => ({ label: `w${step.step}`, ms: step.ms ?? 0 })))), wall);
  } finally {
    await Promise.all(workers.map((worker) => worker.stop()));
  }
});

// ---------------------------------------------------------------------------
// T2: live lock — timed-out appends write nothing and never steal the owner.
// ---------------------------------------------------------------------------

test('a held views lock makes every timed-out append write nothing and leave the owner intact', { timeout: 120_000 }, async (t) => {
  const root = await rootFor(t, 'ano-ledger-concurrency-lock-');
  const ledgerDir = join(root, '.ano', 'ledger');
  const viewsLock = join(root, '.ano', 'cache', '.views.lock');
  const holder = startWorker(t);
  const writers = Array.from({ length: workerCount }, (_, index) => startWorker(t));
  try {
    // Seed one committed task so the ledger exists before the lock is held.
    const seed = await holder.request('seed', 'run', root, { sessionId: 'SEED', taskId: 'TASK-SEED', idemKey: 'conc:seed' });
    assert.equal(seed.ok, true);
    const before = readdirSync(ledgerDir).filter((name) => name.endsWith('.jsonl')).length;
    const ownerBefore = existsSync(viewsLock) ? readFileSync(viewsLock, 'utf8') : '';

    // The holder acquires the lock and ACKs while still holding it: awaiting
    // that ACK is deterministic proof the lock is held (no sleep-based sync).
    const hold = holder.request('hold', 'holdLock', root, { ms: 3_000 });
    await hold;
    const attemptAt = Date.now();
    const results = await Promise.all(writers.map((worker, index) => worker.request(
      `lock-${index}`,
      'lockTimeout',
      root,
      { sessionId: `LOCK-${String(index).padStart(2, '0')}`, taskId: `TASK-LOCK-${index}`, idemKey: `conc:lock:${index}`, timeoutMs: 400 },
    )));
    const wall = Date.now() - attemptAt;
    await holder.request('release', 'releaseLock', root, {});

    for (const [index, result] of results.entries()) {
      assert.equal(result.ok, true, `writer ${index}: ${JSON.stringify(result).slice(0, 300)}`);
      assert.equal(result.timedOut, true, `writer ${index} must time out`);
      assert.equal(result.code, 'LOCK_TIMEOUT');
      assert.equal(result.wroteNothing, true, `writer ${index} must not write`);
      assert.equal(result.sessionLockLeftBehind, false, `writer ${index} must not leave its session lock`);
      assert.ok(result.ownerAlive !== false, `writer ${index} must not consider the owner dead`);
    }
    assert.equal(readdirSync(ledgerDir).filter((name) => name.endsWith('.jsonl')).length, before, 'no segment may appear');
    const ownerAfter = existsSync(viewsLock) ? readFileSync(viewsLock, 'utf8') : '';
    assert.equal(ownerAfter, ownerBefore, 'owner file is byte-identical while held');
    report('t2 lock-timeout appends', [], wall);
  } finally {
    await holder.stop();
    await Promise.all(writers.map((worker) => worker.stop()));
  }
});

// ---------------------------------------------------------------------------
// T3: committed corruption fails closed; vanished segments clear ghosts.
// ---------------------------------------------------------------------------

test('corruption of committed history fails closed and a vanished segment clears ghost views', { timeout: 120_000 }, async (t) => {
  const root = await rootFor(t, 'ano-ledger-concurrency-history-');
  const ledgerDir = join(root, '.ano', 'ledger');
  const writer = startWorker(t);
  const reader = startWorker(t);
  try {
    const seed = await writer.request('seed', 'run', root, { sessionId: 'HIST-SEED', taskId: 'TASK-HIST', idemKey: 'conc:hist:seed' });
    assert.equal(seed.ok, true);
    const segment = readdirSync(ledgerDir).find((name) => name.endsWith('.jsonl'))!;
    const view = (await reader.request('view', 'open', root, { sessionId: 'HIST-VIEW' })) as { ok: boolean; tasks: Array<{ id: string; status: string }> };
    assert.equal(view.ok, true);
    assert.equal(view.tasks.length, 1, 'views see the seeded task');

    // (a) corrupted committed bytes: every later open must fail closed.
    await writer.request('corrupt', 'corrupt', root, { segment });
    await assert.rejects(
      reader.request('open-corrupt', 'open', root, { sessionId: 'HIST-CORRUPT' }),
      (error: unknown) => {
        assert.ok(error instanceof Error, 'corruption must reject, not resolve');
        assert.match(String(error), /ledger worker died|Invalid JSON|checksum|hash chain|Integrity/u, `unexpected corruption surface: ${String(error).slice(0, 200)}`);
        return true;
      },
    );

    // (b) the segment disappears: either fail-closed or ghosts cleared —
    // both are valid semantics for a vanished observed segment.
    const gone = await writer.request('delete', 'deleteSegment', root, { segment });
    assert.equal(gone.ok, true);
    let cleared: Record<string, unknown> | undefined;
    try {
      cleared = await reader.request('ghost', 'ghostClear', root, { sessionId: 'HIST-GHOST', newTaskId: 'TASK-AFTER-GHOST' });
    } catch (error) {
      assert.match(String(error), /Integrity|missing|observed|degraded/u, `vanished segment must fail closed or clear ghosts: ${String(error).slice(0, 200)}`);
      cleared = undefined;
    }
    if (cleared !== undefined) {
      assert.equal(cleared.ok, true, JSON.stringify(cleared));
      assert.equal(cleared.ghostTasksRemaining, 0, 'ghost views rows must be cleared');
      assert.equal(cleared.recreatedOk, true, 'ledger semantics survive the clear');
      const reopened = await Ledger.open(root, { sessionId: 'HIST-REOPEN' });
      try {
        assert.deepEqual(reopened.getTasks().map((task) => task.id), ['TASK-AFTER-GHOST']);
      } finally { reopened.close(); }
    }
  } finally {
    await writer.stop();
    await reader.stop();
  }
});

// ---------------------------------------------------------------------------
// T4: concurrent raw pages reconstruct every committed event byte-exactly.
// ---------------------------------------------------------------------------

test('raw pages read concurrently by every writer reconstruct the committed events exactly', { timeout: 120_000 }, async (t) => {
  const root = await rootFor(t, 'ano-ledger-concurrency-pages-');
  const ledgerDir = join(root, '.ano', 'ledger');
  const writer = startWorker(t);
  const readers = Array.from({ length: workerCount }, (_, index) => startWorker(t));
  try {
    const seed = await writer.request('seed', 'run', root, { sessionId: 'PAGE-SEED', taskId: 'TASK-PAGE', idemKey: 'conc:page:seed' });
    assert.equal(seed.ok, true);
    // A second committed segment so paging crosses a segment boundary.
    await writer.request('seed2', 'run', root, { sessionId: 'PAGE-SEED2', taskId: 'TASK-PAGE2', idemKey: 'conc:page:seed2' });

    const expected = replayLedger(ledgerDir);
    const rawById = new Map<string, Buffer>();
    for (const [id, raw] of expected.rawEventsById) rawById.set(id, raw);
    const expectedIds = [...rawById.keys()].sort();

    const readAt = Date.now();
    const pages = await Promise.all(readers.map((reader, index) => reader.request(
      `page-${index}`,
      'rawPage',
      root,
      { sessionId: `PAGE-READ-${index}` },
    )));
    const wall = Date.now() - readAt;

    for (const [index, page] of pages.entries()) {
      const paged = page as { ok: boolean; pages: number; count: number; events: Array<{ id: string; sha256: string; bytes: number }> };
      assert.equal(paged.ok, true, `reader ${index}: ${JSON.stringify(page).slice(0, 300)}`);
      assert.equal(paged.count, rawById.size, `reader ${index} saw ${String(paged.count)} events, expected ${rawById.size}`);
      assert.ok(paged.pages > 1, `reader ${index} should have paged (pages=${String(paged.pages)})`);
      const seen = new Map(paged.events.map((event) => [event.id, event]));
      assert.equal(seen.size, rawById.size, `reader ${index} returned duplicate event ids`);
      for (const id of expectedIds) {
        const chunk = seen.get(id)!;
        assert.equal(chunk.sha256, sha256(rawById.get(id)!), `reader ${index} event ${id} bytes differ`);
        assert.equal(chunk.bytes, rawById.get(id)!.length, `reader ${index} event ${id} size differs`);
      }
    }
    report('t4 raw pages', pages.map((page, index) => ({ label: `pages${index}`, ms: (page.pages as number) > 0 ? wall / workerCount : wall })), wall);
  } finally {
    await writer.stop();
    await Promise.all(readers.map((reader) => reader.stop()));
  }
});

// ---------------------------------------------------------------------------
// T5: large ledger. Default 64MB x 8 workers; ANO_LEDGER_CONCURRENCY_LARGE_BYTES
// switches to a single-reader 568MB-style run (8x568MB would exceed the
// machine's ~4.6GiB RAM, so the default stays small and the large mode is
// explicit and reported honestly, never claimed as 8x568MB).
// ---------------------------------------------------------------------------

test('large synthetic ledger: 8 concurrent readers agree with replay (default 64MB; env for 568MB single-reader)', { timeout: 900_000 }, async (t) => {
  const envTarget = Number(process.env.ANO_LEDGER_CONCURRENCY_LARGE_BYTES ?? 0);
  const largeMode = envTarget > 0;
  const targetBytes = largeMode ? envTarget : 64 * 1024 * 1024;
  const readerCount = largeMode ? 1 : Math.min(workerCount, 8);
  const root = await rootFor(t, 'ano-ledger-concurrency-large-');
  const ledgerDir = join(root, '.ano', 'ledger');
  const seeder = startWorker(t);
  const readers = Array.from({ length: readerCount }, (_, index) => startWorker(t));
  try {
    const seededAt = Date.now();
    const seed = await seeder.request('seed', 'seedLarge', root, { sessionId: 'LARGE-SEED', targetBytes });
    const seedWall = Date.now() - seededAt;
    assert.equal(seed.ok, true, JSON.stringify(seed));
    const totalBytes = Number(seed.totalBytes);
    assert.ok(totalBytes >= targetBytes * 0.9, `seed reached only ${totalBytes} of ~${targetBytes} bytes`);
    console.log(`ledger-concurrency large seed: ${totalBytes} bytes / ${String(seed.count)} tasks in ${seedWall}ms (mode=${largeMode ? `env ${envTarget}B single-reader` : `default 64MB x ${readerCount} readers`})`);

    // Views materialize the whole synthetic log.
    const stats = await readers[0]!.request('stats', 'largeStats', root, { sessionId: 'LARGE-STATS' });
    assert.equal(stats.ok, true, JSON.stringify(stats));
    assert.equal(Number(stats.taskCount), Number(seed.count), 'views materialize exactly the seeded tasks');

    // Byte-exact subset reads: a small sampled task set keeps the page count
    // (and therefore the lock acquisitions per reader) low. Each reader must
    // independently reconstruct the full subset byte-exactly.
    const stride = Math.max(1, Math.floor(Number(seed.count) / 25));
    const subsetIds = Array.from({ length: Math.min(25, Number(seed.count)) }, (_, index) => `SEED-${String(index * stride).padStart(8, '0')}`);
    const expected = replayLedger(ledgerDir);
    const rawById = new Map<string, Buffer>();
    for (const [id, raw] of expected.rawEventsById) rawById.set(id, raw);
    // subsetIds are task IDs; rawEventsById is keyed by event IDs.
    // Build task_id -> raw event buffer from task.created entries.
    const taskIdToRaw = new Map<string, Buffer>();
    for (const entry of expected.entries) {
      if (entry.event.kind === 'task.created') {
        taskIdToRaw.set(String(entry.event.payload.task_id), rawById.get(entry.event.id)!);
      }
    }
    // expectedRaw is keyed by event id for byte-exact verification.
    const expectedRaw = new Map<string, Buffer>();
    for (const taskId of subsetIds) {
      const raw = taskIdToRaw.get(taskId);
      if (raw === undefined) continue;
      for (const entry of expected.entries) {
        if (entry.event.kind === 'task.created' && String(entry.event.payload.task_id) === taskId) {
          expectedRaw.set(entry.event.id, raw);
        }
      }
    }
    assert.equal(expectedRaw.size, subsetIds.length, 'every sampled task has a raw event in the committed log');

    const readAt = Date.now();
    const pages = await Promise.all(readers.map((reader, index) => reader.request(
      `large-page-${index}`,
      'rawPage',
      root,
      { sessionId: `LARGE-READ-${index}`, pageBytes: 262_144, taskIds: subsetIds },
    )));
    const wall = Date.now() - readAt;
    for (const [index, page] of pages.entries()) {
      const paged = page as { ok: boolean; pages: number; count: number; events: Array<{ id: string; sha256: string; bytes: number }> };
      assert.equal(paged.ok, true, `reader ${index}: ${JSON.stringify(page).slice(0, 300)}`);
      const seen = new Set(paged.events.map((event) => event.id));
      assert.equal(seen.size, paged.count, `reader ${index} returned duplicate event ids`);
      assert.equal(paged.count, subsetIds.length, `reader ${index} must read the whole subset (got ${paged.count})`);
      for (const event of paged.events) {
        const raw = expectedRaw.get(event.id);
        assert.ok(raw !== undefined, `reader ${index} saw unknown event ${event.id}`);
        assert.equal(event.sha256, sha256(raw!), `reader ${index} event ${event.id} bytes differ`);
        assert.equal(event.bytes, raw!.length, `reader ${index} event ${event.id} size differs`);
      }
    }
    report('t5 large raw pages', pages.map((page, index) => ({ label: `large${index}`, ms: wall / pages.length })), wall);
    console.log(`ledger-concurrency large verify: ${readerCount} readers x ${subsetIds.length} subset events byte-exact in ${wall}ms`);
  } finally {
    await seeder.stop();
    await Promise.all(readers.map((reader) => reader.stop()));
  }
});
