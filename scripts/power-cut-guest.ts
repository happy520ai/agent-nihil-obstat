import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, eventChain, type LedgerEvent } from '../src/ledger/event.ts';
import { Ledger } from '../src/ledger/ledger.ts';
import { replayLedger } from '../src/ledger/replay.ts';

export interface PowerCutAckRecord {
  readonly round: number;
  readonly seq: number;
  readonly kind: 'task.created' | 'note.recorded';
  readonly key: string;
  readonly eventId: string;
  readonly idemKey: string;
  readonly payloadSha256: string;
}

export interface PowerCutVerifyReport {
  readonly schema: 'ano.power-cut-verify.v1';
  readonly ok: boolean;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly node: string;
  readonly round: number;
  readonly root: string;
  readonly confirmedExpected: number;
  readonly confirmedFound: number;
  readonly confirmedLost: number;
  readonly missingKeys: readonly string[];
  readonly mismatchedKeys: readonly string[];
  readonly continueWriteOk: boolean;
  readonly reason?: string;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function payloadSha256(payload: Record<string, unknown>): string {
  return sha256(canonicalJson(payload));
}

export function parseAckLog(text: string): PowerCutAckRecord[] {
  const records: PowerCutAckRecord[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = JSON.parse(trimmed) as PowerCutAckRecord;
    if (
      typeof parsed.round === 'number'
      && typeof parsed.seq === 'number'
      && (parsed.kind === 'task.created' || parsed.kind === 'note.recorded')
      && typeof parsed.key === 'string'
      && typeof parsed.eventId === 'string'
      && typeof parsed.idemKey === 'string'
      && typeof parsed.payloadSha256 === 'string'
    ) {
      records.push(parsed);
    } else {
      throw new Error(`Malformed ACK record in host log: ${trimmed}`);
    }
  }
  return records;
}

/**
 * Post-reboot guest verifier for real VM hard power-cut testing.
 * Reopens the guest ledger after hard power-off, verifies every segment hash
 * chain, checks every host-recorded ACK against BOTH raw segments and SQLite
 * views (including canonical payload digest), and confirms continued writes
 * persist across reopen.
 */
export async function verifyPowerCutLedger(
  root: string,
  expectedAcks: readonly PowerCutAckRecord[],
  round: number,
): Promise<PowerCutVerifyReport> {
  const resolvedRoot = resolve(root);
  const ledgerDir = join(resolvedRoot, '.ano', 'ledger');
  let ledger: Ledger | undefined;
  let reopen: Ledger | undefined;
  try {
    ledger = await Ledger.open(resolvedRoot, { sessionId: `powercut-verify-${round}`, lockTimeoutMs: 30_000 });
    const replay = existsSync(ledgerDir)
      ? replayLedger(ledgerDir)
      : { segments: [], entries: [], ignoredTailSegments: [], observedIssues: [], rawEventsById: new Map() };

    for (const seg of replay.segments) {
      if (!eventChain(seg.events)) {
        return {
          schema: 'ano.power-cut-verify.v1',
          ok: false,
          platform: process.platform,
          arch: process.arch,
          node: process.version,
          round,
          root: resolvedRoot,
          confirmedExpected: expectedAcks.length,
          confirmedFound: 0,
          confirmedLost: expectedAcks.length,
          missingKeys: expectedAcks.map((ack) => ack.key),
          mismatchedKeys: [],
          continueWriteOk: false,
          reason: `Broken event hash chain in segment ${seg.name}`,
        };
      }
    }

    const byEventId = new Map<string, LedgerEvent>();
    for (const { event } of replay.entries) byEventId.set(event.id, event);

    const missingKeys: string[] = [];
    const mismatchedKeys: string[] = [];
    let confirmedFound = 0;

    for (const ack of expectedAcks) {
      const event = byEventId.get(ack.eventId);
      if (!event) {
        missingKeys.push(ack.key);
        continue;
      }
      const businessKey = event.kind === 'task.created' ? event.payload['task_id'] : event.payload['note_id'];
      const viewExists = ack.kind === 'task.created' ? ledger.getTask(ack.key) !== undefined : ledger.getNote(ack.key) !== undefined;
      if (
        event.kind !== ack.kind
        || event.idem_key !== ack.idemKey
        || businessKey !== ack.key
        || payloadSha256(event.payload) !== ack.payloadSha256
        || !viewExists
      ) {
        mismatchedKeys.push(ack.key);
        continue;
      }
      confirmedFound += 1;
    }

    if (missingKeys.length > 0 || mismatchedKeys.length > 0) {
      return {
        schema: 'ano.power-cut-verify.v1',
        ok: false,
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        round,
        root: resolvedRoot,
        confirmedExpected: expectedAcks.length,
        confirmedFound,
        confirmedLost: missingKeys.length,
        missingKeys,
        mismatchedKeys,
        continueWriteOk: false,
        reason: `Power-cut data loss or mismatch: missing=${missingKeys.length}, mismatched=${mismatchedKeys.length}`,
      };
    }

    const continueKey = `PC-CONT-${round}`;
    const continueIdem = `power-cut:continue:${round}`;
    await ledger.createTask(continueKey, ['src/power-cut.ts'], `Post-power-cut continue round ${round}`, continueIdem);
    ledger.close();
    ledger = undefined;

    reopen = await Ledger.open(resolvedRoot, { sessionId: `powercut-reopen-${round}`, lockTimeoutMs: 30_000 });
    const continueWriteOk = reopen.getTask(continueKey) !== undefined;
    const postReplay = replayLedger(ledgerDir);
    const allChainsOk = postReplay.segments.every((seg) => eventChain(seg.events));

    return {
      schema: 'ano.power-cut-verify.v1',
      ok: continueWriteOk && allChainsOk,
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      round,
      root: resolvedRoot,
      confirmedExpected: expectedAcks.length,
      confirmedFound,
      confirmedLost: 0,
      missingKeys: [],
      mismatchedKeys: [],
      continueWriteOk,
      ...(continueWriteOk && allChainsOk ? {} : { reason: 'Post-reboot continue-write verification failed' }),
    };
  } catch (error) {
    return {
      schema: 'ano.power-cut-verify.v1',
      ok: false,
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      round,
      root: resolvedRoot,
      confirmedExpected: expectedAcks.length,
      confirmedFound: 0,
      confirmedLost: 0,
      missingKeys: [],
      mismatchedKeys: [],
      continueWriteOk: false,
      reason: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    };
  } finally {
    try { ledger?.close(); } catch { /* ignore */ }
    try { reopen?.close(); } catch { /* ignore */ }
  }
}

async function runWriteLoop(root: string, hostAckUrl: string, round: number, sessionId: string, startSeq: number): Promise<void> {
  const ledger = await Ledger.open(root, { sessionId, lockTimeoutMs: 30_000 });
  let seq = startSeq;
  for (;;) {
    const idemKey = `power-cut:${round}:${seq}`;
    let ack: PowerCutAckRecord;
    if (seq % 2 === 1) {
      const taskId = `PC-R${round}-S${seq}`;
      const res = await ledger.createTask(taskId, ['src/power-cut.ts'], `Power-cut round ${round} seq ${seq}`, idemKey);
      if (!res.event) throw new Error(`Missing event for ${taskId}`);
      ack = {
        round,
        seq,
        kind: 'task.created',
        key: taskId,
        eventId: res.event.id,
        idemKey,
        payloadSha256: payloadSha256(res.event.payload),
      };
    } else {
      const noteId = sha256(`power-cut-note:${idemKey}`);
      const res = await ledger.append({
        kind: 'note.recorded',
        payload: {
          note_id: noteId,
          kind: 'decision',
          text: `Power-cut note round ${round} seq ${seq}`,
          created_at: new Date().toISOString(),
          anchor: { file: 'src/power-cut.ts' },
        },
      }, idemKey);
      if (!res.event) throw new Error(`Missing event for note ${noteId}`);
      ack = {
        round,
        seq,
        kind: 'note.recorded',
        key: noteId,
        eventId: res.event.id,
        idemKey,
        payloadSha256: payloadSha256(res.event.payload),
      };
    }
    // Only send the ACK to the host controller AFTER Ledger resolved durably.
    const response = await fetch(hostAckUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ack),
    });
    if (!response.ok) throw new Error(`Host ACK endpoint rejected seq ${seq} with HTTP ${response.status}`);
    seq += 1;
  }
}

function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const mode = flag(args, '--mode');
  const root = flag(args, '--root');
  const round = Number(flag(args, '--round') ?? '1');
  if (mode === 'write') {
    const hostAckUrl = flag(args, '--host-ack-url');
    const sessionId = flag(args, '--session') ?? `pc-r${round}`;
    const startSeq = Number(flag(args, '--start-seq') ?? '1');
    if (!root || !hostAckUrl) {
      process.stderr.write('Usage: node scripts/power-cut-guest.ts --mode write --root <dir> --host-ack-url <url> [--round N] [--session ID] [--start-seq N]\n');
      process.exitCode = 2;
    } else {
      await runWriteLoop(root, hostAckUrl, round, sessionId, startSeq);
    }
  } else if (mode === 'verify') {
    const ackFile = flag(args, '--ack-file');
    const outPath = flag(args, '--out');
    if (!root || !ackFile) {
      process.stderr.write('Usage: node scripts/power-cut-guest.ts --mode verify --root <dir> --ack-file <acks.jsonl> [--round N] [--out report.json]\n');
      process.exitCode = 2;
    } else {
      const acks = parseAckLog(readFileSync(ackFile, 'utf8'));
      const report = await verifyPowerCutLedger(root, acks, round);
      const output = `${JSON.stringify(report, null, 2)}\n`;
      if (outPath) writeFileSync(outPath, output, 'utf8');
      process.stdout.write(output);
      if (!report.ok) process.exitCode = 1;
    }
  } else {
    process.stderr.write('Usage: node scripts/power-cut-guest.ts --mode <write|verify> ...\n');
    process.exitCode = 2;
  }
}
