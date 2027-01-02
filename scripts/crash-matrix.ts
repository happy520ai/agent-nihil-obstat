import { createHash } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, eventChain, type LedgerEvent } from '../src/ledger/event.ts';
import { Ledger } from '../src/ledger/ledger.ts';
import { replayLedger, type ReplayResult } from '../src/ledger/replay.ts';

export interface CrashMatrixOptions {
  readonly rounds: number;
  readonly seed: number;
  readonly concurrency: number;
  readonly batchSize: number;
  readonly maxDelayMs: number;
  readonly safetyTimeoutMs?: number;
  readonly keepOnFailure?: boolean;
  readonly progress?: boolean;
  readonly outPath?: string;
  /** Test-only hook to pass extra flags (e.g. `--exit-after-acks`) to the worker process. */
  readonly workerExtraArgs?: readonly string[];
  /** Test-only hook to override the worker executable path (e.g. to test spawn failure). */
  readonly workerExecPath?: string;
}

export interface ConfirmedRecord {
  readonly seq: number;
  readonly kind: 'task.created' | 'note.recorded';
  readonly key: string;
  readonly eventId: string;
  readonly idemKey: string;
  readonly payloadSha256: string;
}

export type KillOutcome = 'expected_kill' | 'timeout_kill' | 'natural_exit' | 'spawn_failed' | 'kill_failed';

export interface CrashRoundFailure {
  readonly round: number;
  readonly batch: number;
  readonly root: string;
  readonly sessionId: string;
  readonly outcome: KillOutcome | 'verify_failed';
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
  readonly expectedKills: number;
  readonly timeoutKills: number;
  readonly naturalExits: number;
  readonly spawnFailures: number;
  readonly killFailures: number;
  readonly confirmedWrites: number;
  readonly verifiedConfirmedWrites: number;
  readonly lostConfirmedWrites: number;
  readonly unverifiedConfirmedWrites: number;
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
  /** True when the ledger opened and every record in `expected` was checked against replay+views. */
  readonly ledgerReadable: boolean;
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

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function payloadDigest(payload: Record<string, unknown>): string {
  return sha256Hex(canonicalJson(payload));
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
    return {
      seq,
      kind: 'task.created',
      key: event.payload['task_id'],
      eventId: event.id,
      idemKey,
      payloadSha256: payloadDigest(event.payload),
    };
  }
  if (event.kind === 'note.recorded' && typeof event.payload['note_id'] === 'string') {
    return {
      seq,
      kind: 'note.recorded',
      key: event.payload['note_id'],
      eventId: event.id,
      idemKey,
      payloadSha256: payloadDigest(event.payload),
    };
  }
  return undefined;
}

interface PreOpenTailSnapshot {
  readonly name: string;
  readonly path: string;
  readonly committedBytes: number;
  readonly rawBytes: number;
  readonly fullSha256: string;
  readonly isOwn: boolean;
}

interface FullStateCheckResult {
  readonly ok: boolean;
  readonly missingKeys: readonly string[];
  readonly inFlightRecords: readonly ConfirmedRecord[];
  readonly reason?: string;
}

/**
 * Unified full-set verifier used both immediately after crash recovery and
 * again after the continue-write reopen: checks every segment hash chain,
 * every expected record (event ID, kind, business key, idempotency key, and
 * canonical payload digest) in BOTH raw replay and SQLite views, and exact
 * task/note count parity between views and replay.
 */
function verifyLedgerFullSet(
  ledger: Ledger,
  replay: ReplayResult,
  expected: ReadonlyMap<string, ConfirmedRecord>,
  stage: string,
): FullStateCheckResult {
  for (const segment of replay.segments) {
    if (!eventChain(segment.events)) {
      return {
        ok: false,
        missingKeys: [],
        inFlightRecords: [],
        reason: `Broken event hash chain (${stage}) in segment ${segment.name}`,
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
  const mismatchDetails: string[] = [];
  for (const record of expected.values()) {
    const event = replayByEventId.get(record.eventId);
    if (!event) {
      missingKeys.push(record.key);
      continue;
    }
    const eventBusinessKey = event.kind === 'task.created'
      ? event.payload['task_id']
      : event.kind === 'note.recorded'
        ? event.payload['note_id']
        : undefined;
    if (
      event.kind !== record.kind
      || event.idem_key !== record.idemKey
      || eventBusinessKey !== record.key
      || payloadDigest(event.payload) !== record.payloadSha256
    ) {
      mismatchDetails.push(`${record.key} (content/metadata mismatch at ${stage})`);
      continue;
    }
    if (record.kind === 'task.created') {
      if (!ledger.getTask(record.key)) missingKeys.push(record.key);
    } else if (!ledger.getNote(record.key)) {
      missingKeys.push(record.key);
    }
  }

  if (mismatchDetails.length > 0) {
    return {
      ok: false,
      missingKeys,
      inFlightRecords,
      reason: `Confirmed record mismatch (${stage}): ${mismatchDetails.slice(0, 5).join(', ')}`,
    };
  }
  if (missingKeys.length > 0) {
    return {
      ok: false,
      missingKeys,
      inFlightRecords,
      reason: `Lost ${missingKeys.length} confirmed record(s) at ${stage}: ${missingKeys.slice(0, 5).join(', ')}`,
    };
  }

  const viewTasks = ledger.getTasks().length;
  const viewNotes = ledger.listNotes().length;
  if (viewTasks !== replayTaskCount || viewNotes !== replayNoteCount) {
    return {
      ok: false,
      missingKeys: [],
      inFlightRecords,
      reason: `View/replay divergence at ${stage}: views=(tasks:${viewTasks}, notes:${viewNotes}) vs replay=(tasks:${replayTaskCount}, notes:${replayNoteCount})`,
    };
  }

  return { ok: true, missingKeys: [], inFlightRecords };
}

/**
 * Reopen a ledger after a forced kill and verify every durability invariant:
 * 1. Direct segment replay succeeds, every segment's hash chain holds, and
 *    pre-open partial tails are snapshotted (length, committed boundary, SHA-256).
 * 2. Ledger.open recovers dead locks, handles own/foreign tails, and syncs views.
 * 3. Post-open verification confirms own tails were truly truncated to
 *    `committedBytes` and foreign tails remain byte-identical before counting them.
 * 4. Every historical confirmed write matches raw segments and SQLite views on
 *    event ID, kind, business key, idempotency key, and canonical payload digest.
 * 5. The reopened ledger appends a new record, closes, reopens again, and
 *    re-verifies the FULL set (all historical ACKs + the continued write).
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
    const preOpenTails: PreOpenTailSnapshot[] = [];
    if (existsSync(ledgerDir)) {
      const preOpen = replayLedger(ledgerDir);
      for (const segment of preOpen.segments) {
        if (!eventChain(segment.events)) {
          return {
            ok: false,
            ledgerReadable: false,
            missingKeys: [],
            inFlightRecords: [],
            truncatedOwnTail: false,
            ignoredForeignTails: 0,
            reason: `Broken event hash chain in segment ${segment.name}`,
          };
        }
        if (segment.ignoredTail) {
          const segPath = join(ledgerDir, segment.name);
          const rawBytes = readFileSync(segPath);
          preOpenTails.push({
            name: segment.name,
            path: segPath,
            committedBytes: segment.committedBytes,
            rawBytes: rawBytes.length,
            fullSha256: sha256Hex(rawBytes),
            isOwn: segment.name.endsWith(`-${options.verifierSessionId}.jsonl`),
          });
        }
      }
    }

    verifier = await Ledger.open(root, { sessionId: options.verifierSessionId, lockTimeoutMs: 15_000 });
    const replay: ReplayResult = existsSync(ledgerDir)
      ? replayLedger(ledgerDir)
      : { segments: [], entries: [], ignoredTailSegments: [], observedIssues: [], rawEventsById: new Map() };

    // Verify observed tails AFTER Ledger.open() before crediting counters.
    const postSegmentsByName = new Map(replay.segments.map((segment) => [segment.name, segment]));
    for (const tail of preOpenTails) {
      const afterSize = statSync(tail.path).size;
      const postSeg = postSegmentsByName.get(tail.name);
      if (tail.isOwn) {
        if (afterSize !== tail.committedBytes || postSeg?.ignoredTail !== false) {
          return {
            ok: false,
            ledgerReadable: true,
            missingKeys: [],
            inFlightRecords: [],
            truncatedOwnTail,
            ignoredForeignTails,
            reason: `Own tail in ${tail.name} was not truncated to committedBytes=${tail.committedBytes} (actual size=${afterSize})`,
          };
        }
        truncatedOwnTail = true;
      } else {
        const afterBytes = readFileSync(tail.path);
        if (afterBytes.length !== tail.rawBytes || sha256Hex(afterBytes) !== tail.fullSha256) {
          return {
            ok: false,
            ledgerReadable: true,
            missingKeys: [],
            inFlightRecords: [],
            truncatedOwnTail,
            ignoredForeignTails,
            reason: `Foreign tail segment ${tail.name} was modified during recovery`,
          };
        }
        ignoredForeignTails += 1;
      }
    }

    const firstCheck = verifyLedgerFullSet(verifier, replay, expected, 'post-recovery');
    if (!firstCheck.ok) {
      return {
        ok: false,
        ledgerReadable: true,
        missingKeys: firstCheck.missingKeys,
        inFlightRecords: firstCheck.inFlightRecords,
        truncatedOwnTail,
        ignoredForeignTails,
        ...(firstCheck.reason === undefined ? {} : { reason: firstCheck.reason }),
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
        ledgerReadable: true,
        missingKeys: [],
        inFlightRecords: firstCheck.inFlightRecords,
        truncatedOwnTail,
        ignoredForeignTails,
        reason: `Continue-write returned no event for ${options.continueKey}`,
      };
    }
    const continueRecord: ConfirmedRecord = {
      seq: -1,
      kind: 'task.created',
      key: options.continueKey,
      eventId: appended.event.id,
      idemKey: continueIdem,
      payloadSha256: payloadDigest(appended.event.payload),
    };
    verifier.close();
    verifier = undefined;

    // Reopen fresh and re-verify EVERY historical confirmed record + continue-write.
    afterContinue = await Ledger.open(root, { sessionId: `post-${options.round}`, lockTimeoutMs: 15_000 });
    const postReplay = replayLedger(ledgerDir);
    const fullExpected = new Map(expected);
    fullExpected.set(continueRecord.key, continueRecord);
    const secondCheck = verifyLedgerFullSet(afterContinue, postReplay, fullExpected, 'post-continue-reopen');
    if (!secondCheck.ok) {
      return {
        ok: false,
        ledgerReadable: true,
        missingKeys: secondCheck.missingKeys,
        inFlightRecords: firstCheck.inFlightRecords,
        truncatedOwnTail,
        ignoredForeignTails,
        ...(secondCheck.reason === undefined ? {} : { reason: secondCheck.reason }),
      };
    }

    return {
      ok: true,
      ledgerReadable: true,
      missingKeys: [],
      inFlightRecords: [...firstCheck.inFlightRecords, continueRecord],
      truncatedOwnTail,
      ignoredForeignTails,
    };
  } catch (error) {
    return {
      ok: false,
      ledgerReadable: false,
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

interface ForceKillOutcome {
  readonly attempted: boolean;
  readonly killAccepted: boolean;
  readonly usedTaskkill: boolean;
  readonly taskkillStatus: number | null;
  readonly exited: boolean;
}

async function forceKillChild(child: ChildProcess): Promise<ForceKillOutcome> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { attempted: false, killAccepted: false, usedTaskkill: false, taskkillStatus: null, exited: true };
  }
  const exited = new Promise<boolean>((resolveExit) => {
    child.once('exit', () => resolveExit(true));
  });
  const killAccepted = child.kill('SIGKILL');
  const fast = await Promise.race([
    exited,
    new Promise<boolean>((resolveTimeout) => setTimeout(() => resolveTimeout(false), 3_000)),
  ]);
  if (fast) {
    return { attempted: true, killAccepted, usedTaskkill: false, taskkillStatus: null, exited: true };
  }
  let usedTaskkill = false;
  let taskkillStatus: number | null = null;
  let finalExited = false;
  if (process.platform === 'win32' && child.pid !== undefined) {
    usedTaskkill = true;
    const tk = spawnSync('taskkill', ['/PID', String(child.pid), '/F', '/T'], { encoding: 'utf8', windowsHide: true });
    taskkillStatus = tk.status;
    finalExited = await Promise.race([
      exited,
      new Promise<boolean>((resolveTimeout) => setTimeout(() => resolveTimeout(false), 3_000)),
    ]);
  }
  return { attempted: true, killAccepted, usedTaskkill, taskkillStatus, exited: finalExited };
}

interface WorkerRunResult {
  readonly outcome: KillOutcome;
  readonly ready: boolean;
  readonly confirmed: readonly ConfirmedRecord[];
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly detail: string;
}

async function runWriterUntilKilled(
  execPath: string,
  scriptPath: string,
  root: string,
  sessionId: string,
  round: number,
  startSeq: number,
  targetAcks: number,
  extraDelayMs: number,
  safetyTimeoutMs: number,
  workerExtraArgs: readonly string[] = [],
): Promise<WorkerRunResult> {
  const child = spawn(
    execPath,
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
      ...workerExtraArgs,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );

  let ready = false;
  let killInitiated: 'none' | 'scheduled' | 'safety_timeout' = 'none';
  let killResult: ForceKillOutcome | undefined;
  let spawnError: Error | undefined;
  let stdoutRemainder = '';
  let stderr = '';
  const confirmed: ConfirmedRecord[] = [];
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let killPromise: Promise<void> | undefined;

  const startKill = (cause: 'scheduled' | 'safety_timeout'): void => {
    if (killInitiated !== 'none') return;
    killInitiated = cause;
    killPromise = forceKillChild(child).then((res) => {
      killResult = res;
    });
  };

  const scheduleExpectedKill = (): void => {
    if (killInitiated !== 'none' || killTimer !== undefined) return;
    if (extraDelayMs <= 0) startKill('scheduled');
    else killTimer = setTimeout(() => startKill('scheduled'), extraDelayMs);
  };

  const safetyTimer = setTimeout(() => {
    if (killTimer !== undefined) { clearTimeout(killTimer); killTimer = undefined; }
    startKill('safety_timeout');
  }, safetyTimeoutMs);

  const stdoutClosed = new Promise<void>((resolveClosed) => {
    child.stdout.setEncoding('utf8');
    const processLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (trimmed === 'READY') {
        ready = true;
        if (targetAcks === 0) scheduleExpectedKill();
        return;
      }
      if (trimmed.startsWith('ACK ')) {
        const parts = trimmed.split(' ');
        const seq = Number(parts[1]);
        const kind = parts[2];
        const key = parts[3];
        const eventId = parts[4];
        const idemKey = parts[5];
        const payloadSha256 = parts[6];
        if (
          Number.isSafeInteger(seq)
          && (kind === 'task.created' || kind === 'note.recorded')
          && key
          && eventId
          && idemKey
          && payloadSha256
          && /^[a-f0-9]{64}$/u.test(payloadSha256)
        ) {
          confirmed.push({ seq, kind, key, eventId, idemKey, payloadSha256 });
          if (confirmed.length >= targetAcks) scheduleExpectedKill();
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

  const exitInfo = await new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; timedOutWaitingExit: boolean }>((resolveExit) => {
    let settled = false;
    const finish = (info: { exitCode: number | null; signal: NodeJS.Signals | null; timedOutWaitingExit: boolean }): void => {
      if (settled) return;
      settled = true;
      resolveExit(info);
    };
    child.once('error', (error) => {
      spawnError = error;
      finish({ exitCode: null, signal: null, timedOutWaitingExit: false });
    });
    child.once('exit', (exitCode, signal) => {
      finish({ exitCode, signal, timedOutWaitingExit: false });
    });
    // Bounded wait guard if child refuses to exit even after safety kill.
    setTimeout(() => {
      finish({ exitCode: child.exitCode, signal: child.signalCode, timedOutWaitingExit: true });
    }, safetyTimeoutMs + 8_000).unref();
  });

  if (killTimer !== undefined) clearTimeout(killTimer);
  clearTimeout(safetyTimer);
  if (killPromise !== undefined) await killPromise;
  if (!exitInfo.timedOutWaitingExit) await Promise.all([stdoutClosed, stderrClosed]);

  if (spawnError !== undefined) {
    return {
      outcome: 'spawn_failed',
      ready,
      confirmed,
      stderr: stderr.trim(),
      exitCode: null,
      signal: null,
      detail: `Failed to spawn worker: ${spawnError.message}`,
    };
  }
  if (exitInfo.timedOutWaitingExit || (killResult !== undefined && !killResult.exited)) {
    return {
      outcome: 'kill_failed',
      ready,
      confirmed,
      stderr: stderr.trim(),
      exitCode: exitInfo.exitCode,
      signal: exitInfo.signal,
      detail: `Worker did not exit after forced kill (code=${exitInfo.exitCode}, signal=${exitInfo.signal})`,
    };
  }
  if (killInitiated === 'none' || !killResult?.attempted) {
    return {
      outcome: 'natural_exit',
      ready,
      confirmed,
      stderr: stderr.trim(),
      exitCode: exitInfo.exitCode,
      signal: exitInfo.signal,
      detail: !ready
        ? `Worker exited before READY (code=${exitInfo.exitCode}, signal=${exitInfo.signal})`
        : `Worker exited naturally before parent kill (code=${exitInfo.exitCode}, signal=${exitInfo.signal})`,
    };
  }
  if (killInitiated === 'safety_timeout') {
    return {
      outcome: 'timeout_kill',
      ready,
      confirmed,
      stderr: stderr.trim(),
      exitCode: exitInfo.exitCode,
      signal: exitInfo.signal,
      detail: `Safety timeout (${safetyTimeoutMs}ms) triggered before scheduled kill (ready=${ready}, acks=${confirmed.length}/${targetAcks})`,
    };
  }

  // Verify genuine forced termination: SIGKILL signal OR verified taskkill /F.
  const verifiedSigkill = killResult.killAccepted && exitInfo.signal === 'SIGKILL';
  const verifiedTaskkill = killResult.usedTaskkill && killResult.taskkillStatus === 0 && (exitInfo.signal !== null || exitInfo.exitCode !== 0);
  if (!ready || (!verifiedSigkill && !verifiedTaskkill)) {
    return {
      outcome: 'kill_failed',
      ready,
      confirmed,
      stderr: stderr.trim(),
      exitCode: exitInfo.exitCode,
      signal: exitInfo.signal,
      detail: `Forced kill was not confirmed (ready=${ready}, killAccepted=${killResult.killAccepted}, taskkillStatus=${killResult.taskkillStatus}, code=${exitInfo.exitCode}, signal=${exitInfo.signal})`,
    };
  }

  return {
    outcome: 'expected_kill',
    ready,
    confirmed,
    stderr: stderr.trim(),
    exitCode: exitInfo.exitCode,
    signal: exitInfo.signal,
    detail: 'ok',
  };
}

interface BatchStats {
  roundsCompleted: number;
  roundsPassed: number;
  roundsFailed: number;
  expectedKills: number;
  timeoutKills: number;
  naturalExits: number;
  spawnFailures: number;
  killFailures: number;
  confirmedWrites: number;
  verifiedConfirmedWrites: number;
  lostConfirmedWrites: number;
  unverifiedConfirmedWrites: number;
  inFlightCommittedWrites: number;
  truncatedOwnTails: number;
  ignoredForeignTails: number;
  reclaimedLocks: number;
  continueWriteChecks: number;
  failures: CrashRoundFailure[];
}

async function runBatch(
  execPath: string,
  scriptPath: string,
  batchIndex: number,
  startRound: number,
  roundCount: number,
  baseSeed: number,
  maxDelayMs: number,
  safetyTimeoutMs: number,
  keepOnFailure: boolean,
  workerExtraArgs: readonly string[],
  onRoundComplete?: (round: number, ok: boolean) => void,
): Promise<BatchStats> {
  const rng = mulberry32(deriveBatchSeed(baseSeed, batchIndex));
  const root = mkdtempSync(join(tmpdir(), `ano-crash-b${batchIndex}-`));
  const expected = new Map<string, ConfirmedRecord>();
  const stats: BatchStats = {
    roundsCompleted: 0,
    roundsPassed: 0,
    roundsFailed: 0,
    expectedKills: 0,
    timeoutKills: 0,
    naturalExits: 0,
    spawnFailures: 0,
    killFailures: 0,
    confirmedWrites: 0,
    verifiedConfirmedWrites: 0,
    lostConfirmedWrites: 0,
    unverifiedConfirmedWrites: 0,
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
      const run = await runWriterUntilKilled(
        execPath,
        scriptPath,
        root,
        sessionId,
        round,
        nextSeq,
        targetAcks,
        extraDelayMs,
        safetyTimeoutMs,
        workerExtraArgs,
      );
      stats.roundsCompleted += 1;
      if (run.outcome === 'expected_kill') stats.expectedKills += 1;
      else if (run.outcome === 'timeout_kill') stats.timeoutKills += 1;
      else if (run.outcome === 'natural_exit') stats.naturalExits += 1;
      else if (run.outcome === 'spawn_failed') stats.spawnFailures += 1;
      else if (run.outcome === 'kill_failed') stats.killFailures += 1;

      const roundConfirmedKeys = new Set<string>();
      for (const record of run.confirmed) {
        expected.set(record.key, record);
        roundConfirmedKeys.add(record.key);
        if (record.seq >= nextSeq) nextSeq = record.seq + 1;
      }
      stats.confirmedWrites += run.confirmed.length;

      if (run.outcome !== 'expected_kill') {
        batchHadFailure = true;
        stats.roundsFailed += 1;
        stats.unverifiedConfirmedWrites += run.confirmed.length;
        stats.failures.push({
          round,
          batch: batchIndex,
          root,
          sessionId,
          outcome: run.outcome,
          reason: run.detail,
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
        if (!verified.ledgerReadable) {
          // Ledger could not be opened/replayed: do not guess verified or lost.
          stats.unverifiedConfirmedWrites += run.confirmed.length;
        } else {
          const roundMissing = verified.missingKeys.filter((key) => roundConfirmedKeys.has(key)).length;
          const historicalMissing = verified.missingKeys.length - roundMissing;
          stats.lostConfirmedWrites += verified.missingKeys.length;
          // Only count this round's records that were NOT missing and NOT obscured by a failure.
          // If historical records were lost or mismatch failed verification, mark non-missing round records conservatively as unverified.
          if (historicalMissing > 0 || verified.missingKeys.length === 0) {
            stats.unverifiedConfirmedWrites += Math.max(0, run.confirmed.length - roundMissing);
          } else {
            stats.verifiedConfirmedWrites += Math.max(0, run.confirmed.length - roundMissing);
          }
        }
        stats.failures.push({
          round,
          batch: batchIndex,
          root,
          sessionId,
          outcome: 'verify_failed',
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
  const safetyTimeoutMs = options.safetyTimeoutMs ?? 20_000;
  if (!Number.isSafeInteger(safetyTimeoutMs) || safetyTimeoutMs < 1) {
    throw new RangeError(`safetyTimeoutMs must be a positive integer, got ${safetyTimeoutMs}`);
  }

  const scriptPath = fileURLToPath(import.meta.url);
  const execPath = options.workerExecPath ?? process.execPath;
  const workerExtraArgs = options.workerExtraArgs ?? [];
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
        execPath,
        scriptPath,
        current.batchIndex,
        current.startRound,
        current.count,
        options.seed,
        options.maxDelayMs,
        safetyTimeoutMs,
        options.keepOnFailure === true,
        workerExtraArgs,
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
    expectedKills: acc.expectedKills + item.expectedKills,
    timeoutKills: acc.timeoutKills + item.timeoutKills,
    naturalExits: acc.naturalExits + item.naturalExits,
    spawnFailures: acc.spawnFailures + item.spawnFailures,
    killFailures: acc.killFailures + item.killFailures,
    confirmedWrites: acc.confirmedWrites + item.confirmedWrites,
    verifiedConfirmedWrites: acc.verifiedConfirmedWrites + item.verifiedConfirmedWrites,
    lostConfirmedWrites: acc.lostConfirmedWrites + item.lostConfirmedWrites,
    unverifiedConfirmedWrites: acc.unverifiedConfirmedWrites + item.unverifiedConfirmedWrites,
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
    expectedKills: 0,
    timeoutKills: 0,
    naturalExits: 0,
    spawnFailures: 0,
    killFailures: 0,
    confirmedWrites: 0,
    verifiedConfirmedWrites: 0,
    lostConfirmedWrites: 0,
    unverifiedConfirmedWrites: 0,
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
      && aggregate.expectedKills === options.rounds
      && aggregate.timeoutKills === 0
      && aggregate.naturalExits === 0
      && aggregate.spawnFailures === 0
      && aggregate.killFailures === 0
      && aggregate.lostConfirmedWrites === 0
      && aggregate.unverifiedConfirmedWrites === 0
      && failures.length === 0,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    seed: options.seed,
    roundsRequested: options.rounds,
    roundsCompleted: aggregate.roundsCompleted,
    roundsPassed: aggregate.roundsPassed,
    roundsFailed: aggregate.roundsFailed,
    forcedKills: aggregate.expectedKills,
    expectedKills: aggregate.expectedKills,
    timeoutKills: aggregate.timeoutKills,
    naturalExits: aggregate.naturalExits,
    spawnFailures: aggregate.spawnFailures,
    killFailures: aggregate.killFailures,
    confirmedWrites: aggregate.confirmedWrites,
    verifiedConfirmedWrites: aggregate.verifiedConfirmedWrites,
    lostConfirmedWrites: aggregate.lostConfirmedWrites,
    unverifiedConfirmedWrites: aggregate.unverifiedConfirmedWrites,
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
  const optionalFlag = (name: string): string | undefined => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  if (argv.includes('--hang-before-ready')) {
    await new Promise(() => {
      setInterval(() => {}, 60_000);
    });
  }
  const root = flag('--root');
  const sessionId = flag('--session');
  const round = Number(flag('--round'));
  let seq = Number(flag('--start-seq'));
  const exitAfterRaw = optionalFlag('--exit-after-acks');
  const exitAfterAcks = exitAfterRaw === undefined ? undefined : Number(exitAfterRaw);

  const ledger = await Ledger.open(root, { sessionId, lockTimeoutMs: 15_000 });
  // Emit READY directly to fd 1 so the parent observes it without stream buffering.
  writeSync(1, 'READY\n');

  let acksSent = 0;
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
      const digest = payloadDigest(result.event.payload);
      writeSync(1, `ACK ${seq} task.created ${taskId} ${result.event.id} ${idemKey} ${digest}\n`);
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
      const digest = payloadDigest(result.event.payload);
      writeSync(1, `ACK ${seq} note.recorded ${noteId} ${result.event.id} ${idemKey} ${digest}\n`);
    }
    acksSent += 1;
    if (exitAfterAcks !== undefined && acksSent >= exitAfterAcks) {
      ledger.close();
      return;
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
