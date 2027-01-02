import { createHash } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventChain, type LedgerEvent } from '../src/ledger/event.ts';
import { Ledger } from '../src/ledger/ledger.ts';
import { replayLedger } from '../src/ledger/replay.ts';

export interface CrashMatrixOptions {
  readonly rounds: number;
  readonly seed: number;
  readonly concurrency: number;
  readonly batchSize: number;
  readonly maxDelayMs: number;
  readonly keepOnFailure?: boolean;
  readonly progress?: boolean;
  readonly outPath?: string;
}

export interface ConfirmedRecord {
  readonly seq: number;
  readonly kind: 'task.created' | 'note.recorded';
  readonly key: string;
  readonly eventId: string;
  readonly idemKey: string;
}

export interface CrashRoundFailure {
  readonly round: number;
  readonly batch: number;
  readonly root: string;
  readonly sessionId: string;
  readonly reason: string;
  readonly missingKeys?: readonly string[];
  readonly stderr?: string;
}

export interface CrashMatrixReport {
  readonly schema: 'ano.crash-matrix.v1';
  readonly ok: boolean;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly node: string;
  readonly seed: number;
  readonly roundsRequested: number;
  readonly roundsCompleted: number;
  readonly roundsPassed: number;
  readonly roundsFailed: number;
  readonly forcedKills: number;
  readonly confirmedWrites: number;
  readonly verifiedConfirmedWrites: number;
  readonly lostConfirmedWrites: number;
  readonly inFlightCommittedWrites: number;
  readonly truncatedOwnTails: number;
  readonly ignoredForeignTails: number;
  readonly reclaimedLocks: number;
  readonly continueWriteChecks: number;
  readonly elapsedMs: number;
  readonly failures: readonly CrashRoundFailure[];
}

export interface VerifyLedgerResult {
  readonly ok: boolean;
  readonly missingKeys: readonly string[];
  readonly inFlightRecords: readonly ConfirmedRecord[];
  readonly truncatedOwnTail: boolean;
  readonly ignoredForeignTails: number;
  readonly reason?: string;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
  };
}

export function normalizeSeed(raw: string | number): number {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) throw new RangeError(`seed must be a non-negative integer, got ${raw}`);
    return raw >>> 0;
  }
  if (/^\d+$/u.test(raw)) return Number(raw) >>> 0;
  return createHash('sha256').update(raw).digest().readUInt32BE(0);
}

function deriveBatchSeed(baseSeed: number, batchIndex: number): number {
  const hash = createHash('sha256').update(`${baseSeed}:${batchIndex}`).digest();
  return hash.readUInt32BE(0);
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function noteIdFor(idemKey: string): string {
  return sha256Hex(`crash-matrix-note:${idemKey}`);
}

function countReclaimedLocks(root: string): number {
  let count = 0;
  for (const directory of [join(root, '.ano', 'ledger'), join(root, '.ano', 'cache')]) {
    if (!existsSync(directory)) continue;
    try {
      for (const entry of readdirSync(directory)) {
        if (entry.endsWith('.reclaimed')) count += 1;
      }
    } catch { /* ignore transient removal */ }
  }
  return count;
}

function recordFromEvent(event: LedgerEvent): ConfirmedRecord | undefined {
  const idemKey = event.idem_key;
  if (!idemKey) return undefined;
  const match = /^crash-matrix:(\d+):(\d+)$/u.exec(idemKey);
  if (!match) return undefined;
  const seq = Number(match[2]);
  if (event.kind === 'task.created' && typeof event.payload['task_id'] === 'string') {
    return { seq, kind: 'task.created', key: event.payload['task_id'], eventId: event.id, idemKey };
  }
  if (event.kind === 'note.recorded' && typeof event.payload['note_id'] === 'string') {
    return { seq, kind: 'note.recorded', key: event.payload['note_id'], eventId: event.id, idemKey };
  }
  return undefined;
}

/**
 * Reopen a ledger after a forced kill and verify every durability invariant:
 * 1. Direct segment replay succeeds and every segment's hash chain holds.
 * 2. Ledger.open recovers dead locks, handles own/foreign tails, and syncs views.
 * 3. Every confirmed write exists in both raw segment replay and SQLite views.
 * 4. View counts match replay counts with zero divergence.
 * 5. The reopened ledger can continue accepting new writes that persist across reopen.
 */
export async function verifyRecoveredLedger(
  root: string,
  expected: ReadonlyMap<string, ConfirmedRecord>,
  options: {
    readonly round: number;
    readonly workerSessionId: string;
    readonly verifierSessionId: string;
    readonly continueKey: string;
  },
): Promise<VerifyLedgerResult> {
  const ledgerDir = join(root, '.ano', 'ledger');
  let truncatedOwnTail = false;
  let ignoredForeignTails = 0;

  let verifier: Ledger | undefined;
  let afterContinue: Ledger | undefined;
  try {
    if (existsSync(ledgerDir)) {
      const preOpen = replayLedger(ledgerDir);
      for (const segment of preOpen.segments) {
        if (!eventChain(segment.events)) {
          return {
            ok: false,
            missingKeys: [],
            inFlightRecords: [],
            truncatedOwnTail: false,
            ignoredForeignTails: 0,
            reason: `Broken event hash chain in segment ${segment.name}`,
          };
        }
        if (segment.ignoredTail) {
          if (segment.name.endsWith(`-${options.verifierSessionId}.jsonl`)) truncatedOwnTail = true;
          else ignoredForeignTails += 1;
        }
      }
    }

    verifier = await Ledger.open(root, { sessionId: options.verifierSessionId, lockTimeoutMs: 15_000 });
    const replay = existsSync(ledgerDir) ? replayLedger(ledgerDir) : { segments: [], entries: [], ignoredTailSegments: [], observedIssues: [], rawEventsById: new Map() };
    for (const segment of replay.segments) {
      if (!eventChain(segment.events)) {
        return {
          ok: false,
          missingKeys: [],
          inFlightRecords: [],
          truncatedOwnTail,
          ignoredForeignTails,
          reason: `Broken event hash chain after reopen in segment ${segment.name}`,
        };
      }
    }

    const replayByEventId = new Map<string, LedgerEvent>();
    let replayTaskCount = 0;
    let replayNoteCount = 0;
    const inFlightRecords: ConfirmedRecord[] = [];
    for (const { event } of replay.entries) {
      replayByEventId.set(event.id, event);
      if (event.kind === 'task.created') replayTaskCount += 1;
      else if (event.kind === 'note.recorded') replayNoteCount += 1;
      const derived = recordFromEvent(event);
      if (derived && !expected.has(derived.key)) inFlightRecords.push(derived);
    }

    const missingKeys: string[] = [];
    for (const record of expected.values()) {
      const event = replayByEventId.get(record.eventId);
      if (!event || event.kind !== record.kind || event.idem_key !== record.idemKey) {
        missingKeys.push(record.key);
        continue;
      }
      if (record.kind === 'task.created') {
        if (!verifier.getTask(record.key)) missingKeys.push(record.key);
      } else {
        if (!verifier.getNote(record.key)) missingKeys.push(record.key);
      }
    }
    if (missingKeys.length > 0) {
      return {
        ok: false,
        missingKeys,
        inFlightRecords,
        truncatedOwnTail,
        ignoredForeignTails,
        reason: `Lost ${missingKeys.length} confirmed record(s): ${missingKeys.slice(0, 5).join(', ')}`,
      };
    }

    const viewTasks = verifier.getTasks().length;
    const viewNotes = verifier.listNotes().length;
    if (viewTasks !== replayTaskCount || viewNotes !== replayNoteCount) {
      return {
        ok: false,
        missingKeys: [],
        inFlightRecords,
        truncatedOwnTail,
        ignoredForeignTails,
        reason: `View/replay divergence: views=(tasks:${viewTasks}, notes:${viewNotes}) vs replay=(tasks:${replayTaskCount}, notes:${replayNoteCount})`,
      };
    }

    // Verify the ledger can continue accepting writes after crash recovery.
    const continueIdem = `crash-matrix-continue:${options.round}:${options.continueKey}`;
    const appended = await verifier.createTask(
      options.continueKey,
      ['src/crash-continue.ts'],
      `Continue after crash round ${options.round}`,
      continueIdem,
    );
    if (!appended.event) {
      return {
        ok: false,
        missingKeys: [],
        inFlightRecords,
        truncatedOwnTail,
        ignoredForeignTails,
        reason: `Continue-write returned no event for ${options.continueKey}`,
      };
    }
    verifier.close();
    verifier = undefined;

    // Confirm the continued write persists on a fresh reopen and chain remains valid.
    afterContinue = await Ledger.open(root, { sessionId: `post-${options.round}`, lockTimeoutMs: 15_000 });
    if (!afterContinue.getTask(options.continueKey)) {
      return {
        ok: false,
        missingKeys: [options.continueKey],
        inFlightRecords,
        truncatedOwnTail,
        ignoredForeignTails,
        reason: `Continue-write task ${options.continueKey} missing after reopen`,
      };
    }
    const postReplay = replayLedger(ledgerDir);
    for (const segment of postReplay.segments) {
      if (!eventChain(segment.events)) {
        return {
          ok: false,
          missingKeys: [],
          inFlightRecords,
          truncatedOwnTail,
          ignoredForeignTails,
          reason: `Broken event hash chain after continue-write in segment ${segment.name}`,
        };
      }
    }

    return {
      ok: true,
      missingKeys: [],
      inFlightRecords: [
        ...inFlightRecords,
        {
          seq: -1,
          kind: 'task.created',
          key: options.continueKey,
          eventId: appended.event.id,
          idemKey: continueIdem,
        },
      ],
      truncatedOwnTail,
      ignoredForeignTails,
    };
  } catch (error) {
    return {
      ok: false,
      missingKeys: [],
      inFlightRecords: [],
      truncatedOwnTail,
      ignoredForeignTails,
      reason: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    };
  } finally {
    try { verifier?.close(); } catch { /* ignore */ }
    try { afterContinue?.close(); } catch { /* ignore */ }
  }
}

async function forceKillChild(child: ChildProcess): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return false;
  const exited = new Promise<boolean>((resolveExit) => {
    child.once('exit', () => resolveExit(true));
  });
  child.kill('SIGKILL');
  const fast = await Promise.race([
    exited,
    new Promise<boolean>((resolveTimeout) => setTimeout(() => resolveTimeout(false), 3_000)),
  ]);
  if (fast) return true;
  if (process.platform === 'win32' && child.pid !== undefined) {
    spawnSync('taskkill', ['/PID', String(child.pid), '/F', '/T'], { encoding: 'utf8', windowsHide: true });
    await Promise.race([
      exited,
      new Promise<boolean>((resolveTimeout) => setTimeout(() => resolveTimeout(false), 3_000)),
    ]);
  }
  return true;
}

interface WorkerRunResult {
  readonly killedByParent: boolean;
  readonly ready: boolean;
  readonly confirmed: readonly ConfirmedRecord[];
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
}

async function runWriterUntilKilled(
  scriptPath: string,
  root: string,
  sessionId: string,
  round: number,
  startSeq: number,
  targetAcks: number,
  extraDelayMs: number,
): Promise<WorkerRunResult> {
  const child = spawn(
    process.execPath,
    [
      scriptPath,
      '--worker',
      '--root',
      root,
      '--session',
      sessionId,
      '--round',
      String(round),
      '--start-seq',
      String(startSeq),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );

  let ready = false;
  let killScheduled = false;
  let killedByParent = false;
  let stdoutRemainder = '';
  let stderr = '';
  const confirmed: ConfirmedRecord[] = [];
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let killPromise: Promise<void> | undefined;

  const triggerKill = (): void => {
    if (killScheduled) return;
    killScheduled = true;
    const execute = (): void => {
      killPromise = forceKillChild(child).then((killed) => {
        killedByParent = killed;
      });
    };
    if (extraDelayMs <= 0) execute();
    else killTimer = setTimeout(execute, extraDelayMs);
  };

  const safetyTimer = setTimeout(() => {
    if (!killScheduled) {
      killScheduled = true;
      killPromise = forceKillChild(child).then((killed) => {
        killedByParent = killed;
      });
    }
  }, 20_000);

  const stdoutClosed = new Promise<void>((resolveClosed) => {
    child.stdout.setEncoding('utf8');
    const processLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (trimmed === 'READY') {
        ready = true;
        if (targetAcks === 0) triggerKill();
        return;
      }
      if (trimmed.startsWith('ACK ')) {
        const parts = trimmed.split(' ');
        const seq = Number(parts[1]);
        const kind = parts[2];
        const key = parts[3];
        const eventId = parts[4];
        const idemKey = parts[5];
        if (
          Number.isSafeInteger(seq)
          && (kind === 'task.created' || kind === 'note.recorded')
          && key
          && eventId
          && idemKey
        ) {
          confirmed.push({ seq, kind, key, eventId, idemKey });
          if (confirmed.length >= targetAcks) triggerKill();
        }
      }
    };
    child.stdout.on('data', (chunk: string) => {
      stdoutRemainder += chunk;
      let newlineIndex: number;
      while ((newlineIndex = stdoutRemainder.indexOf('\n')) !== -1) {
        processLine(stdoutRemainder.slice(0, newlineIndex));
        stdoutRemainder = stdoutRemainder.slice(newlineIndex + 1);
      }
    });
    child.stdout.once('close', () => {
      if (stdoutRemainder.trim().length > 0) processLine(stdoutRemainder);
      resolveClosed();
    });
  });

  const stderrClosed = new Promise<void>((resolveClosed) => {
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk;
    });
    child.stderr.once('close', () => resolveClosed());
  });

  const exitInfo = await new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    child.once('exit', (exitCode, signal) => resolveExit({ exitCode, signal }));
  });

  if (killTimer !== undefined) clearTimeout(killTimer);
  clearTimeout(safetyTimer);
  if (killPromise !== undefined) await killPromise;
  await Promise.all([stdoutClosed, stderrClosed]);

  return {
    killedByParent,
    ready,
    confirmed,
    stderr: stderr.trim(),
    exitCode: exitInfo.exitCode,
    signal: exitInfo.signal,
  };
}

interface BatchStats {
  roundsCompleted: number;
  roundsPassed: number;
  roundsFailed: number;
  forcedKills: number;
  confirmedWrites: number;
  verifiedConfirmedWrites: number;
  lostConfirmedWrites: number;
  inFlightCommittedWrites: number;
  truncatedOwnTails: number;
  ignoredForeignTails: number;
  reclaimedLocks: number;
  continueWriteChecks: number;
  failures: CrashRoundFailure[];
}

async function runBatch(
  scriptPath: string,
  batchIndex: number,
  startRound: number,
  roundCount: number,
  baseSeed: number,
  maxDelayMs: number,
  keepOnFailure: boolean,
  onRoundComplete?: (round: number, ok: boolean) => void,
): Promise<BatchStats> {
  const rng = mulberry32(deriveBatchSeed(baseSeed, batchIndex));
  const root = mkdtempSync(join(tmpdir(), `ano-crash-b${batchIndex}-`));
  const expected = new Map<string, ConfirmedRecord>();
  const stats: BatchStats = {
    roundsCompleted: 0,
    roundsPassed: 0,
    roundsFailed: 0,
    forcedKills: 0,
    confirmedWrites: 0,
    verifiedConfirmedWrites: 0,
    lostConfirmedWrites: 0,
    inFlightCommittedWrites: 0,
    truncatedOwnTails: 0,
    ignoredForeignTails: 0,
    reclaimedLocks: 0,
    continueWriteChecks: 0,
    failures: [],
  };

  let previousSessionId: string | undefined;
  let nextSeq = 1;
  let batchHadFailure = false;

  try {
    for (let offset = 0; offset < roundCount; offset += 1) {
      const round = startRound + offset;
      const reuseSession = offset > 0 && previousSessionId !== undefined && rng() < 0.5;
      const sessionId = reuseSession ? previousSessionId! : `s${round}`;
      previousSessionId = sessionId;

      const ackRoll = rng();
      const targetAcks = ackRoll < 0.15 ? 0 : ackRoll < 0.50 ? 1 : ackRoll < 0.75 ? 2 : ackRoll < 0.90 ? 3 : 4;
      const extraDelayMs = Math.floor(rng() * (maxDelayMs + 1));
      const sameVerifierSession = rng() < 0.5;
      const verifierSessionId = sameVerifierSession ? sessionId : `v${round}`;

      const reclaimedBefore = countReclaimedLocks(root);
      const run = await runWriterUntilKilled(scriptPath, root, sessionId, round, nextSeq, targetAcks, extraDelayMs);
      stats.roundsCompleted += 1;
      if (run.killedByParent) stats.forcedKills += 1;

      for (const record of run.confirmed) {
        expected.set(record.key, record);
        if (record.seq >= nextSeq) nextSeq = record.seq + 1;
      }
      stats.confirmedWrites += run.confirmed.length;

      if (!run.ready || !run.killedByParent) {
        batchHadFailure = true;
        stats.roundsFailed += 1;
        stats.failures.push({
          round,
          batch: batchIndex,
          root,
          sessionId,
          reason: !run.ready
            ? `Worker exited before READY (code=${run.exitCode}, signal=${run.signal})`
            : `Worker exited before parent kill (code=${run.exitCode}, signal=${run.signal})`,
          ...(run.stderr ? { stderr: run.stderr } : {}),
        });
        onRoundComplete?.(round, false);
        break;
      }

      const continueKey = `CM-CONT-${round}`;
      const verified = await verifyRecoveredLedger(root, expected, {
        round,
        workerSessionId: sessionId,
        verifierSessionId,
        continueKey,
      });
      const reclaimedAfter = countReclaimedLocks(root);
      stats.reclaimedLocks += Math.max(0, reclaimedAfter - reclaimedBefore);
      if (verified.truncatedOwnTail) stats.truncatedOwnTails += 1;
      stats.ignoredForeignTails += verified.ignoredForeignTails;

      if (!verified.ok) {
        batchHadFailure = true;
        stats.roundsFailed += 1;
        stats.lostConfirmedWrites += verified.missingKeys.length;
        stats.verifiedConfirmedWrites += Math.max(0, run.confirmed.length - verified.missingKeys.length);
        stats.failures.push({
          round,
          batch: batchIndex,
          root,
          sessionId,
          reason: verified.reason ?? 'Unknown verification failure',
          ...(verified.missingKeys.length > 0 ? { missingKeys: verified.missingKeys } : {}),
          ...(run.stderr ? { stderr: run.stderr } : {}),
        });
        onRoundComplete?.(round, false);
        break;
      }

      stats.verifiedConfirmedWrites += run.confirmed.length;
      stats.continueWriteChecks += 1;
      for (const extra of verified.inFlightRecords) {
        expected.set(extra.key, extra);
        if (extra.seq >= 0) {
          stats.inFlightCommittedWrites += 1;
          if (extra.seq >= nextSeq) nextSeq = extra.seq + 1;
        }
      }
      stats.roundsPassed += 1;
      onRoundComplete?.(round, true);
    }
  } finally {
    if (!batchHadFailure || !keepOnFailure) {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
  return stats;
}

export async function runCrashMatrix(options: CrashMatrixOptions): Promise<CrashMatrixReport> {
  if (!Number.isSafeInteger(options.rounds) || options.rounds < 1) {
    throw new RangeError(`rounds must be a positive integer, got ${options.rounds}`);
  }
  if (!Number.isSafeInteger(options.concurrency) || options.concurrency < 1) {
    throw new RangeError(`concurrency must be a positive integer, got ${options.concurrency}`);
  }
  if (!Number.isSafeInteger(options.batchSize) || options.batchSize < 1) {
    throw new RangeError(`batchSize must be a positive integer, got ${options.batchSize}`);
  }
  if (!Number.isSafeInteger(options.maxDelayMs) || options.maxDelayMs < 0) {
    throw new RangeError(`maxDelayMs must be a non-negative integer, got ${options.maxDelayMs}`);
  }

  const scriptPath = fileURLToPath(import.meta.url);
  const started = Date.now();
  const batches: Array<{ batchIndex: number; startRound: number; count: number }> = [];
  for (let start = 1, batchIndex = 0; start <= options.rounds; start += options.batchSize, batchIndex += 1) {
    batches.push({ batchIndex, startRound: start, count: Math.min(options.batchSize, options.rounds - start + 1) });
  }

  let nextBatch = 0;
  let completedSoFar = 0;
  const results: BatchStats[] = [];

  const worker = async (): Promise<void> => {
    for (;;) {
      const current = batches[nextBatch];
      nextBatch += 1;
      if (!current) return;
      const stats = await runBatch(
        scriptPath,
        current.batchIndex,
        current.startRound,
        current.count,
        options.seed,
        options.maxDelayMs,
        options.keepOnFailure === true,
        () => {
          completedSoFar += 1;
          if (options.progress && (completedSoFar % 100 === 0 || completedSoFar === options.rounds)) {
            process.stderr.write(`[crash-matrix] ${completedSoFar}/${options.rounds} rounds completed (${Date.now() - started}ms)\n`);
          }
        },
      );
      results.push(stats);
    }
  };

  const poolSize = Math.min(options.concurrency, batches.length);
  await Promise.all(Array.from({ length: poolSize }, () => worker()));

  const aggregate = results.reduce<BatchStats>((acc, item) => ({
    roundsCompleted: acc.roundsCompleted + item.roundsCompleted,
    roundsPassed: acc.roundsPassed + item.roundsPassed,
    roundsFailed: acc.roundsFailed + item.roundsFailed,
    forcedKills: acc.forcedKills + item.forcedKills,
    confirmedWrites: acc.confirmedWrites + item.confirmedWrites,
    verifiedConfirmedWrites: acc.verifiedConfirmedWrites + item.verifiedConfirmedWrites,
    lostConfirmedWrites: acc.lostConfirmedWrites + item.lostConfirmedWrites,
    inFlightCommittedWrites: acc.inFlightCommittedWrites + item.inFlightCommittedWrites,
    truncatedOwnTails: acc.truncatedOwnTails + item.truncatedOwnTails,
    ignoredForeignTails: acc.ignoredForeignTails + item.ignoredForeignTails,
    reclaimedLocks: acc.reclaimedLocks + item.reclaimedLocks,
    continueWriteChecks: acc.continueWriteChecks + item.continueWriteChecks,
    failures: [...acc.failures, ...item.failures],
  }), {
    roundsCompleted: 0,
    roundsPassed: 0,
    roundsFailed: 0,
    forcedKills: 0,
    confirmedWrites: 0,
    verifiedConfirmedWrites: 0,
    lostConfirmedWrites: 0,
    inFlightCommittedWrites: 0,
    truncatedOwnTails: 0,
    ignoredForeignTails: 0,
    reclaimedLocks: 0,
    continueWriteChecks: 0,
    failures: [],
  });

  const failures = [...aggregate.failures].sort((a, b) => a.round - b.round);
  const report: CrashMatrixReport = {
    schema: 'ano.crash-matrix.v1',
    ok: aggregate.roundsCompleted === options.rounds
      && aggregate.roundsPassed === options.rounds
      && aggregate.roundsFailed === 0
      && aggregate.forcedKills === options.rounds
      && aggregate.lostConfirmedWrites === 0
      && failures.length === 0,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    seed: options.seed,
    roundsRequested: options.rounds,
    roundsCompleted: aggregate.roundsCompleted,
    roundsPassed: aggregate.roundsPassed,
    roundsFailed: aggregate.roundsFailed,
    forcedKills: aggregate.forcedKills,
    confirmedWrites: aggregate.confirmedWrites,
    verifiedConfirmedWrites: aggregate.verifiedConfirmedWrites,
    lostConfirmedWrites: aggregate.lostConfirmedWrites,
    inFlightCommittedWrites: aggregate.inFlightCommittedWrites,
    truncatedOwnTails: aggregate.truncatedOwnTails,
    ignoredForeignTails: aggregate.ignoredForeignTails,
    reclaimedLocks: aggregate.reclaimedLocks,
    continueWriteChecks: aggregate.continueWriteChecks,
    elapsedMs: Date.now() - started,
    failures,
  };

  if (options.outPath) {
    mkdirSync(dirname(resolve(options.outPath)), { recursive: true });
    writeFileSync(options.outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  return report;
}

async function runWorkerMain(argv: readonly string[]): Promise<void> {
  const flag = (name: string): string => {
    const index = argv.indexOf(name);
    const value = index >= 0 ? argv[index + 1] : undefined;
    if (!value) throw new Error(`Missing required worker argument ${name}`);
    return value;
  };
  const root = flag('--root');
  const sessionId = flag('--session');
  const round = Number(flag('--round'));
  let seq = Number(flag('--start-seq'));

  const ledger = await Ledger.open(root, { sessionId, lockTimeoutMs: 15_000 });
  // Emit READY directly to fd 1 so the parent observes it without stream buffering.
  writeSync(1, 'READY\n');

  for (;;) {
    const idemKey = `crash-matrix:${round}:${seq}`;
    if (seq % 2 === 1) {
      const taskId = `CM-R${round}-S${seq}`;
      const result = await ledger.createTask(
        taskId,
        ['src/crash-target.ts'],
        `Crash matrix round ${round} seq ${seq}`,
        idemKey,
      );
      if (!result.event) throw new Error(`Missing event for ${taskId}`);
      writeSync(1, `ACK ${seq} task.created ${taskId} ${result.event.id} ${idemKey}\n`);
    } else {
      const noteId = noteIdFor(idemKey);
      const largePad = seq % 4 === 0 ? ` ${'x'.repeat(32_768)}` : '';
      const result = await ledger.append({
        kind: 'note.recorded',
        payload: {
          note_id: noteId,
          kind: 'decision',
          text: `Crash matrix note round ${round} seq ${seq}${largePad}`,
          created_at: new Date().toISOString(),
          anchor: { file: 'src/crash-target.ts' },
        },
      }, idemKey);
      if (!result.event) throw new Error(`Missing event for note ${noteId}`);
      writeSync(1, `ACK ${seq} note.recorded ${noteId} ${result.event.id} ${idemKey}\n`);
    }
    seq += 1;
  }
}

function parseCliArgs(argv: readonly string[]): CrashMatrixOptions {
  const valueOf = (name: string): string | undefined => {
    const index = argv.indexOf(name);
    if (index < 0) return undefined;
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`Option ${name} requires a value`);
    return next;
  };
  const intFlag = (name: string, fallback: number): number => {
    const raw = valueOf(name);
    if (raw === undefined) return fallback;
    if (!/^\d+$/u.test(raw)) throw new RangeError(`${name} must be a non-negative integer, got ${raw}`);
    return Number(raw);
  };
  const rounds = intFlag('--rounds', 1000);
  const seedRaw = valueOf('--seed') ?? '20270102';
  const defaultConcurrency = Math.min(4, Math.max(1, availableParallelism()));
  const concurrency = intFlag('--concurrency', defaultConcurrency);
  const batchSize = intFlag('--batch-size', 10);
  const maxDelayMs = intFlag('--max-delay-ms', 40);
  const outPath = valueOf('--out');
  return {
    rounds,
    seed: normalizeSeed(seedRaw),
    concurrency,
    batchSize,
    maxDelayMs,
    keepOnFailure: argv.includes('--keep-on-failure'),
    progress: argv.includes('--progress'),
    ...(outPath === undefined ? {} : { outPath }),
  };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--worker')) {
    await runWorkerMain(args);
  } else {
    const options = parseCliArgs(args);
    const report = await runCrashMatrix(options);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (!report.ok) process.exitCode = 1;
  }
}
