import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readdirSync, readSync, statSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { recordCreatedDirectory, syncDirectories, syncDirectory, syncDirectoryEntries } from '../core/durable.ts';
import {
  assertSegmentHeaderVersionCompatible,
  LEDGER_EVENT_SCHEMA_VERSION,
  LEDGER_FORMAT_VERSION,
  ledgerEventEnvelopeSchema,
  LedgerIntegrityError,
  LedgerNewerVersionError,
  ledgerEventSchema,
  type LedgerEvent,
} from './event.ts';
import { normalizeLineEnding } from './segment.ts';

const batchBeginSchema = z.object({
  record: z.literal('batch.begin'),
  batch_id: z.string().min(1),
  event_count: z.number().int().nonnegative(),
}).strict();
const batchEndSchema = z.object({
  record: z.literal('batch.end'),
  batch_id: z.string().min(1),
  event_count: z.number().int().nonnegative(),
  checksum: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

export interface ScannedSegment {
  events: LedgerEvent[];
  rawEventLines: Buffer[];
  committedBytes: number;
  ignoredTail: boolean;
}

export interface StreamingScannedSegment extends ScannedSegment {
  bytesRead: number;
  fileSha256: string;
  committedSha256: string;
}

export interface ScanSegmentFileOptions {
  readonly chunkBytes?: number;
  readonly startOffset?: number;
  readonly prefixSha256?: ReturnType<typeof createHash>;
}

export const DEFAULT_SEGMENT_STREAM_CHUNK_BYTES = 64 * 1024;

export interface SegmentStreamScanner {
  push(chunk: Buffer): void;
  finish(): ScannedSegment & { bytesRead: number; committedSha256: string };
}

export function createSegmentScanner(
  options: { readonly initialCommittedSha256?: ReturnType<typeof createHash> } = {},
): SegmentStreamScanner {
  const events: LedgerEvent[] = [];
  const rawEventLines: Buffer[] = [];
  const committedHasher = options.initialCommittedSha256 ? options.initialCommittedSha256.copy() : createHash('sha256');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let offset = 0;
  let committed = 0;
  let totalBytes = 0;
  let stopped = false;
  let remainder = Buffer.alloc(0);
  let active: {
    id: string;
    expected: number;
    eventCount: number;
    unknownKind?: string;
    events: LedgerEvent[];
    rawEventLines: Buffer[];
    rawBatchLines: Buffer[];
    checksum: ReturnType<typeof createHash>;
  } | undefined;

  function futureRecordRequiredVersion(value: unknown): number | undefined {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    if (typeof record['record'] !== 'string' || record['record'].length === 0) return undefined;
    const minReader = record['min_reader_version'];
    const formatVersion = record['format_version'];
    const version = typeof minReader === 'number' ? minReader : typeof formatVersion === 'number' ? formatVersion : undefined;
    if (version !== undefined && Number.isSafeInteger(version) && version > LEDGER_FORMAT_VERSION) {
      return version;
    }
    return undefined;
  }

  function processLine(rawLineBytes: Buffer): void {
    const lineBytes = rawLineBytes.length;
    let rawLine: string;
    try {
      rawLine = decoder.decode(rawLineBytes);
    } catch {
      throw new LedgerIntegrityError(`Invalid UTF-8 in committed ledger line at byte ${offset}`);
    }
    const line = normalizeLineEnding(rawLine);
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      if (active) throw new LedgerIntegrityError(`Corrupt batch ${active.id}: invalid JSON at byte ${offset}`);
      if (committed === offset) {
        stopped = true;
        return;
      }
      throw new LedgerIntegrityError(`Invalid JSON in committed ledger line at byte ${offset}`);
    }

    const event = ledgerEventSchema.safeParse(value);
    if (active) {
      if (event.success) {
        // Defer segment.started version checks until batch.end verifies count
        // and checksum, matching unknown-event-kind handling (I2).
        const lineCopy = Buffer.from(rawLineBytes);
        active.events.push(event.data);
        active.rawEventLines.push(lineCopy);
        active.rawBatchLines.push(lineCopy);
        active.eventCount += 1;
        active.checksum.update(line);
        offset += lineBytes;
        return;
      }
      const envelope = ledgerEventEnvelopeSchema.safeParse(value);
      if (envelope.success) {
        // Defer LEDGER_NEWER_VERSION until batch.end verifies the batch count
        // and checksum, so an unterminated tail is ignored and a tampered batch
        // still fails closed with LedgerIntegrityError.
        active.rawBatchLines.push(Buffer.from(rawLineBytes));
        active.eventCount += 1;
        active.unknownKind ??= envelope.data.kind;
        active.checksum.update(line);
        offset += lineBytes;
        return;
      }
      const end = batchEndSchema.safeParse(value);
      if (!end.success) throw new LedgerIntegrityError(`Corrupt batch ${active.id}: unexpected record at byte ${offset}`);
      if (end.data.batch_id !== active.id || end.data.event_count !== active.expected || active.eventCount !== active.expected) {
        throw new LedgerIntegrityError(`Corrupt batch ${active.id}: header and end disagree on event count`);
      }
      const checksum = active.checksum.digest('hex');
      if (checksum !== end.data.checksum) throw new LedgerIntegrityError(`Corrupt batch ${active.id}: checksum mismatch`);
      for (const batchEvent of active.events) {
        assertSegmentHeaderVersionCompatible(batchEvent);
      }
      if (active.unknownKind !== undefined) {
        throw new LedgerNewerVersionError(
          `Ledger contains unsupported event kind "${active.unknownKind}" written by a newer version of ANO `
          + `(this version supports event schema version ${LEDGER_EVENT_SCHEMA_VERSION}). Please upgrade ANO.`,
          {
            reason: 'unknown_event_kind',
            supportedFormatVersion: LEDGER_FORMAT_VERSION,
            supportedEventSchemaVersion: LEDGER_EVENT_SCHEMA_VERSION,
            unknownKind: active.unknownKind,
          },
        );
      }
      for (const batchLine of active.rawBatchLines) committedHasher.update(batchLine);
      committedHasher.update(rawLineBytes);
      events.push(...active.events);
      rawEventLines.push(...active.rawEventLines);
      offset += lineBytes;
      committed = offset;
      active = undefined;
      return;
    }

    if (event.success) {
      assertSegmentHeaderVersionCompatible(event.data);
      const lineCopy = Buffer.from(rawLineBytes);
      events.push(event.data);
      rawEventLines.push(lineCopy);
      committedHasher.update(lineCopy);
      offset += lineBytes;
      committed = offset;
      return;
    }
    const envelope = ledgerEventEnvelopeSchema.safeParse(value);
    if (envelope.success) {
      throw new LedgerNewerVersionError(
        `Ledger contains unsupported event kind "${envelope.data.kind}" written by a newer version of ANO `
        + `(this version supports event schema version ${LEDGER_EVENT_SCHEMA_VERSION}). Please upgrade ANO.`,
        {
          reason: 'unknown_event_kind',
          supportedFormatVersion: LEDGER_FORMAT_VERSION,
          supportedEventSchemaVersion: LEDGER_EVENT_SCHEMA_VERSION,
          unknownKind: envelope.data.kind,
        },
      );
    }
    const begin = batchBeginSchema.safeParse(value);
    if (begin.success) {
      active = {
        id: begin.data.batch_id,
        expected: begin.data.event_count,
        eventCount: 0,
        events: [],
        rawEventLines: [],
        rawBatchLines: [Buffer.from(rawLineBytes)],
        checksum: createHash('sha256'),
      };
      offset += lineBytes;
      return;
    }
    const end = batchEndSchema.safeParse(value);
    if (end.success) throw new LedgerIntegrityError(`Corrupt batch ${end.data.batch_id}: end without begin`);
    const requiredFormat = futureRecordRequiredVersion(value);
    if (requiredFormat !== undefined) {
      throw new LedgerNewerVersionError(
        `Ledger record requires format version ${requiredFormat}, but this version of ANO supports up to format version ${LEDGER_FORMAT_VERSION}. Please upgrade ANO.`,
        {
          reason: 'unknown_record_version',
          foundFormatVersion: requiredFormat,
          supportedFormatVersion: LEDGER_FORMAT_VERSION,
          supportedEventSchemaVersion: LEDGER_EVENT_SCHEMA_VERSION,
        },
      );
    }
    throw new LedgerIntegrityError(`Unknown committed record at byte ${offset}`);
  }

  return {
    push(chunk: Buffer): void {
      if (chunk.length === 0) return;
      totalBytes += chunk.length;
      if (stopped) return;
      let cursor = 0;
      if (remainder.length > 0) {
        const newline = chunk.indexOf(0x0a, 0);
        if (newline < 0) {
          remainder = Buffer.concat([remainder, chunk]);
          return;
        }
        const combined = Buffer.concat([remainder, chunk.subarray(0, newline + 1)]);
        remainder = Buffer.alloc(0);
        cursor = newline + 1;
        processLine(combined);
        if (stopped) return;
      }
      while (cursor < chunk.length) {
        const newline = chunk.indexOf(0x0a, cursor);
        if (newline < 0) {
          remainder = Buffer.from(chunk.subarray(cursor));
          break;
        }
        processLine(chunk.subarray(cursor, newline + 1));
        cursor = newline + 1;
        if (stopped) break;
      }
    },
    finish() {
      return {
        events,
        rawEventLines,
        committedBytes: committed,
        ignoredTail: committed < totalBytes,
        bytesRead: totalBytes,
        committedSha256: committedHasher.digest('hex'),
      };
    },
  };
}

/**
 * Stream-scan a segment file in bounded chunks (default 64 KiB) without
 * materializing the entire file in a single V8 Buffer.
 */
export function scanSegmentFile(path: string, options: ScanSegmentFileOptions = {}): StreamingScannedSegment {
  const chunkBytes = options.chunkBytes ?? DEFAULT_SEGMENT_STREAM_CHUNK_BYTES;
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 64) {
    throw new RangeError('chunkBytes must be an integer >= 64');
  }
  const startOffset = options.startOffset ?? 0;
  const fileHasher = options.prefixSha256 ? options.prefixSha256.copy() : createHash('sha256');
  const scanner = createSegmentScanner(
    options.prefixSha256 ? { initialCommittedSha256: options.prefixSha256 } : {},
  );
  const buffer = Buffer.allocUnsafe(chunkBytes);
  const fd = openSync(path, 'r');
  let position = startOffset;
  try {
    let length: number;
    while ((length = readSync(fd, buffer, 0, buffer.length, position)) !== 0) {
      const chunk = buffer.subarray(0, length);
      fileHasher.update(chunk);
      scanner.push(chunk);
      position += length;
    }
  } finally {
    closeSync(fd);
  }
  const finished = scanner.finish();
  return {
    events: finished.events,
    rawEventLines: finished.rawEventLines,
    committedBytes: finished.committedBytes,
    ignoredTail: finished.ignoredTail,
    bytesRead: finished.bytesRead,
    fileSha256: fileHasher.digest('hex'),
    committedSha256: finished.committedSha256,
  };
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined;
}

export function sanitizeSessionId(sessionId: string): string {
  const sanitized = sessionId.replace(/[^A-Za-z0-9._-]/g, '_');
  if (sanitized.length === 0) throw new Error('Session id must contain at least one safe filename character');
  return sanitized;
}

export function segmentFileName(now: number, sessionId: string): string {
  const iso = new Date(now).toISOString().replace(/[:.]/g, '-');
  return `${iso}-${sanitizeSessionId(sessionId)}.jsonl`;
}

export function listSegmentFiles(directory: string): string[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
}

/**
 * Segment names are `<ISO>-<session>.jsonl`; the ISO portion contains dashes,
 * so the session suffix is the stable discriminator.
 */
export function findSessionSegment(directory: string, sessionId: string): string | undefined {
  const suffix = `-${sanitizeSessionId(sessionId)}.jsonl`;
  const matches = listSegmentFiles(directory).filter((name) => {
    if (!name.endsWith(suffix)) return false;
    const timestamp = name.slice(0, -suffix.length);
    return /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(timestamp);
  });
  return matches.at(-1);
}

export function segmentDirectorySignature(directory: string): string {
  const parts: string[] = [];
  for (const name of listSegmentFiles(directory)) {
    const info = statSync(join(directory, name));
    parts.push(`${name}:${info.size}:${info.mtimeMs}`);
  }
  return parts.join('|');
}

/**
 * Stricter than segment.parseSegment on two points needed by the store:
 * - committedBytes stops before an unterminated batch instead of including
 *   its partial event lines;
 * - a batch.end whose count or checksum is wrong is rejected as corrupt
 *   committed data instead of being silently treated as a tail.
 */
export function scanSegment(bytes: Buffer): ScannedSegment {
  const scanner = createSegmentScanner();
  for (let offset = 0; offset < bytes.length; offset += DEFAULT_SEGMENT_STREAM_CHUNK_BYTES) {
    scanner.push(bytes.subarray(offset, Math.min(bytes.length, offset + DEFAULT_SEGMENT_STREAM_CHUNK_BYTES)));
  }
  const finished = scanner.finish();
  return {
    events: finished.events,
    rawEventLines: finished.rawEventLines,
    committedBytes: finished.committedBytes,
    ignoredTail: finished.ignoredTail,
  };
}

export function truncateSegmentFile(path: string, length: number): void {
  const fd = openSync(path, 'r+');
  try {
    ftruncateSync(fd, length);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one complete batch (or the segment header plus one batch) with a
 * single O_APPEND write, then fsync. Synchronous operation keeps the caller's
 * SQLite transaction short: no event-loop yield occurs between BEGIN/COMMIT.
 *
 * Also syncs the directories from the segment up to `entryRoot`: a new file is
 * lost with its directory entry. Pass null only when this process has already
 * done that for this segment. Cross-process callers that may retry after a
 * crash must pass an explicit, repeatable `entryRoot` (such as the project
 * root), because a new process cannot tell from `mkdirSync` whether existing
 * ancestor directories were previously synced.
 */
export function appendAtomically(path: string, buffer: Buffer, entryRoot: string | null = dirname(path)): void {
  const directory = dirname(path);
  const created = mkdirSync(directory, { recursive: true });
  // Record newly created parents before file I/O so a retry after write/fsync
  // failure still syncs them in the same process.
  recordCreatedDirectory(directory, created);
  const fd = openSync(path, 'a');
  try {
    let offset = 0;
    while (offset < buffer.length) {
      const bytesWritten = writeSync(fd, buffer, offset, buffer.length - offset, null);
      if (bytesWritten === 0) throw new Error('Ledger append wrote zero bytes');
      offset += bytesWritten;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncDirectoryEntries(directory, entryRoot, created);
}

function flushExistingFile(filePath: string): void {
  let fd: number;
  // Windows requires write access to fsync a regular file; never ignore EPERM
  // on regular files, because failing to flush a segment must block lock
  // reclamation rather than letting a retry acknowledge unflushed bytes.
  try { fd = openSync(filePath, process.platform === 'win32' ? 'r+' : 'r'); }
  catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw error;
  }
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/**
 * Make every segment durable before taking over from a dead lock holder. It may
 * have been killed between write and fsync: its batch then replays as committed,
 * and a retry would be acknowledged from bytes that a power cut can still lose.
 */
export function syncLedgerFiles(directory: string, root: string): void {
  let ledgerEntries;
  try {
    ledgerEntries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw error;
  }
  for (const entry of ledgerEntries) {
    if (entry.isFile() && entry.name.endsWith('.jsonl')) flushExistingFile(join(directory, entry.name));
  }
  const archiveDir = join(directory, 'archive');
  let archiveEntries;
  try {
    archiveEntries = readdirSync(archiveDir, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
    archiveEntries = undefined;
  }
  if (archiveEntries !== undefined) {
    for (const entry of archiveEntries) {
      if (entry.isFile() && entry.name.endsWith('.jsonl.gz')) flushExistingFile(join(archiveDir, entry.name));
    }
    syncDirectory(archiveDir);
  }
  syncDirectories(directory, root);
}
