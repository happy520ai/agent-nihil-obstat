import { createHash } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import { z } from 'zod';
import { syncDirectories, syncDirectory, writeFileAtomically } from '../core/durable.ts';
import { DEFAULT_SEGMENT_STREAM_CHUNK_BYTES, listSegmentFiles, scanSegment } from './append.ts';
import { canonicalJson, eventChain, hashEvent, LedgerIntegrityError, type LedgerEvent } from './event.ts';

export interface CheckpointReplaySegmentLike {
  readonly name: string;
  readonly events: readonly LedgerEvent[];
  readonly committedBytes: number;
  readonly rawSha256: string;
}

export interface CheckpointReplaySnapshotLike {
  readonly replay: {
    readonly segments: readonly CheckpointReplaySegmentLike[];
    readonly entries: readonly unknown[];
  };
  readonly fileHashes: ReadonlyMap<string, string>;
}

export const CHECKPOINT_FILENAME = 'views.checkpoint.json';
export const ARCHIVE_DIR_NAME = 'archive';

const sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const segmentNameSchema = z.string().regex(/^[^/\\]+\.jsonl$/u);

const segmentCheckpointSchema = z.object({
  name: segmentNameSchema,
  committedBytes: z.number().int().nonnegative(),
  rawSha256: sha256HexSchema,
  fileSha256: sha256HexSchema,
  headHash: sha256HexSchema.nullable(),
  lastEventHash: sha256HexSchema.nullable(),
  eventCount: z.number().int().nonnegative(),
  archived: z.boolean(),
  archiveSha256: sha256HexSchema.optional(),
}).strict();

const checkpointBodySchema = z.object({
  version: z.literal(1),
  viewDigest: sha256HexSchema,
  totalEvents: z.number().int().nonnegative(),
  lastSeq: z.number().int().nonnegative(),
  segments: z.array(segmentCheckpointSchema),
  createdAt: z.string().datetime(),
}).strict();

const checkpointSchema = checkpointBodySchema.extend({
  sealSha256: sha256HexSchema,
}).strict();

export type LedgerSegmentCheckpointEntry = z.infer<typeof segmentCheckpointSchema>;
export type LedgerCheckpointBody = z.infer<typeof checkpointBodySchema>;
export type LedgerCheckpoint = z.infer<typeof checkpointSchema>;

export interface ArchivedSegmentRecord {
  readonly name: string;
  readonly archiveName: string;
  readonly rawBytes: number;
  readonly compressedBytes: number;
  readonly rawSha256: string;
  readonly archiveSha256: string;
}

function streamFileSha256(path: string): string {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(DEFAULT_SEGMENT_STREAM_CHUNK_BYTES);
  const fd = openSync(path, 'r');
  try {
    let length: number;
    while ((length = readSync(fd, buffer, 0, buffer.length, null)) !== 0) {
      hash.update(buffer.subarray(0, length));
    }
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

export function computeCheckpointSeal(body: LedgerCheckpointBody): string {
  return createHash('sha256').update(canonicalJson(body)).digest('hex');
}

export function buildLedgerCheckpoint(
  snapshot: CheckpointReplaySnapshotLike,
  viewDigestHex: string,
  archivedHashes: ReadonlyMap<string, string> = new Map(),
  createdAt = new Date().toISOString(),
): LedgerCheckpoint {
  const segments: LedgerSegmentCheckpointEntry[] = snapshot.replay.segments.map((segment) => {
    const first = segment.events[0];
    const last = segment.events.at(-1);
    const archiveSha256 = archivedHashes.get(segment.name);
    const fileSha256 = snapshot.fileHashes.get(segment.name) ?? segment.rawSha256;
    return {
      name: segment.name,
      committedBytes: segment.committedBytes,
      rawSha256: segment.rawSha256,
      fileSha256,
      headHash: first ? hashEvent(first) : null,
      lastEventHash: last ? hashEvent(last) : null,
      eventCount: segment.events.length,
      archived: archiveSha256 !== undefined,
      ...(archiveSha256 === undefined ? {} : { archiveSha256 }),
    };
  });
  const totalEvents = snapshot.replay.entries.length;
  const body: LedgerCheckpointBody = {
    version: 1,
    viewDigest: viewDigestHex,
    totalEvents,
    lastSeq: totalEvents,
    segments,
    createdAt,
  };
  return { ...body, sealSha256: computeCheckpointSeal(body) };
}

export function writeLedgerCheckpoint(checkpointPath: string, checkpoint: LedgerCheckpoint): void {
  const parsed = checkpointSchema.parse(checkpoint);
  const { sealSha256, ...body } = parsed;
  if (computeCheckpointSeal(body) !== sealSha256) {
    throw new LedgerIntegrityError('Refusing to write checkpoint with invalid seal');
  }
  // A cache: losing this rename to power loss costs one full replay, not data,
  // so an append does not pay for a directory fsync here.
  writeFileAtomically(checkpointPath, Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`, 'utf8'));
}

export function readVerifiedCheckpoint(checkpointPath: string): LedgerCheckpoint | undefined {
  if (!existsSync(checkpointPath)) return undefined;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(readFileSync(checkpointPath, 'utf8'));
  } catch {
    return undefined;
  }
  const parsed = checkpointSchema.safeParse(parsedJson);
  if (!parsed.success) return undefined;
  const { sealSha256, ...body } = parsed.data;
  if (computeCheckpointSeal(body) !== sealSha256) return undefined;
  return parsed.data;
}

export function listArchivedSegmentNames(ledgerDir: string): string[] {
  const archiveDir = join(ledgerDir, ARCHIVE_DIR_NAME);
  try {
    return readdirSync(archiveDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl.gz'))
      .map((entry) => entry.name.slice(0, -3))
      .sort();
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
}

export function hasDuplicateLiveAndArchived(ledgerDir: string): boolean {
  const archived = listArchivedSegmentNames(ledgerDir);
  if (archived.length === 0) return false;
  const live = new Set(listSegmentFiles(ledgerDir));
  return archived.some((name) => live.has(name));
}

/**
 * Complete an interrupted `archiveColdSegments` transition under the ledger
 * lock. When a crash or EIO leaves both `<name>` and `archive/<name>.gz`, this
 * opens the archive strictly (never ignoring ENOENT), proves byte-for-byte
 * equivalence and valid hash-chain integrity, fsyncs that exact descriptor,
 * syncs directory entries up to `root`, and re-verifies the archive inode
 * before removing the redundant live copy. Any missing, changed, divergent, or
 * corrupt archive fails closed while preserving the live segment.
 */
export function reconcileInterruptedArchives(ledgerDir: string, root: string): string[] {
  const archivedNames = listArchivedSegmentNames(ledgerDir);
  if (archivedNames.length === 0) return [];
  const liveSet = new Set(listSegmentFiles(ledgerDir));
  const archiveDir = join(ledgerDir, ARCHIVE_DIR_NAME);
  const reconciled: string[] = [];
  for (const name of archivedNames) {
    if (!liveSet.has(name)) continue;
    const sourcePath = join(ledgerDir, name);
    const archivePath = join(archiveDir, `${name}.gz`);
    const liveBytes = readFileSync(sourcePath);
    const archiveFd = openSync(archivePath, process.platform === 'win32' ? 'r+' : 'r');
    let syncedStat;
    let gzBytes: Buffer;
    try {
      gzBytes = readFileSync(archiveFd);
      let archivedBytes: Buffer;
      try {
        archivedBytes = gunzipSync(gzBytes);
      } catch (error) {
        throw new LedgerIntegrityError(`Corrupt archived segment ${archivePath}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (Buffer.compare(liveBytes, archivedBytes) !== 0) {
        throw new LedgerIntegrityError(`Duplicate live and archived segment ${name} with mismatched contents`);
      }
      const scanned = scanSegment(liveBytes);
      if (scanned.ignoredTail || !eventChain(scanned.events)) {
        throw new LedgerIntegrityError(`Duplicate live and archived segment ${name} is unsealed or invalid`);
      }
      fsyncSync(archiveFd);
      syncedStat = fstatSync(archiveFd, { bigint: true });
    } finally {
      closeSync(archiveFd);
    }
    syncDirectories(archiveDir, root);
    // Re-open the archive after directory sync, check both file identity
    // (dev/ino/size) and exact compressed bytes against what was just verified
    // and fsynced (defending against same-inode, same-length in-place edits;
    // still relies on cooperative ledger locking against uncoordinated writers).
    const verifyFd = openSync(archivePath, 'r');
    let currentStat;
    let currentGzBytes: Buffer;
    try {
      currentStat = fstatSync(verifyFd, { bigint: true });
      currentGzBytes = readFileSync(verifyFd);
    } finally {
      closeSync(verifyFd);
    }
    if (
      currentStat.dev !== syncedStat.dev
      || currentStat.ino !== syncedStat.ino
      || currentStat.size !== syncedStat.size
      || Buffer.compare(currentGzBytes, gzBytes) !== 0
    ) {
      throw new LedgerIntegrityError(`Archived segment ${name} changed before live copy removal`);
    }
    unlinkSync(sourcePath);
    syncDirectory(ledgerDir);
    reconciled.push(name);
  }
  return reconciled;
}

export function verifyCheckpointAgainstDisk(
  ledgerDir: string,
  checkpoint: LedgerCheckpoint,
  db?: DatabaseSync,
): boolean {
  const liveNames = listSegmentFiles(ledgerDir);
  const archivedNames = listArchivedSegmentNames(ledgerDir);
  const diskByName = new Map<string, { path: string; archived: boolean }>();
  for (const name of liveNames) diskByName.set(name, { path: join(ledgerDir, name), archived: false });
  for (const name of archivedNames) {
    if (diskByName.has(name)) return false;
    diskByName.set(name, { path: join(ledgerDir, ARCHIVE_DIR_NAME, `${name}.gz`), archived: true });
  }
  if (diskByName.size !== checkpoint.segments.length) return false;
  for (const entry of checkpoint.segments) {
    const target = diskByName.get(entry.name);
    if (!target || target.archived !== entry.archived) return false;
    try {
      const actualHash = streamFileSha256(target.path);
      const expectedHash = entry.archived ? entry.archiveSha256 : entry.fileSha256;
      if (!expectedHash || actualHash !== expectedHash) return false;
    } catch {
      return false;
    }
  }
  if (db) {
    try {
      const row = db.prepare("SELECT value FROM view_meta WHERE key = 'digest'").get() as { value?: string } | undefined;
      if (!row || row.value !== checkpoint.viewDigest) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * T-271: same full-byte verification as verifyCheckpointAgainstDisk, but the
 * per-segment SHA-256 work runs on a worker pool so a ~1GB checkpoint ledger
 * opens in parallel instead of one serial pass. Every segment file is still
 * read and hashed to completion; only the scheduling changes. Any worker
 * failure falls back to serial hashing of the files that worker had not yet
 * returned, so an infrastructure error can never be mistaken for tampering.
 */
export async function verifyCheckpointAgainstDiskAsync(
  ledgerDir: string,
  checkpoint: LedgerCheckpoint,
  db?: DatabaseSync,
): Promise<boolean> {
  const liveNames = listSegmentFiles(ledgerDir);
  const archivedNames = listArchivedSegmentNames(ledgerDir);
  const diskByName = new Map<string, { path: string; archived: boolean }>();
  for (const name of liveNames) diskByName.set(name, { path: join(ledgerDir, name), archived: false });
  for (const name of archivedNames) {
    if (diskByName.has(name)) return false;
    diskByName.set(name, { path: join(ledgerDir, ARCHIVE_DIR_NAME, `${name}.gz`), archived: true });
  }
  if (diskByName.size !== checkpoint.segments.length) return false;

  const expected = new Map<string, string>();
  const paths: string[] = [];
  for (const entry of checkpoint.segments) {
    const target = diskByName.get(entry.name);
    const hash = target && target.archived === entry.archived ? (entry.archived ? entry.archiveSha256 : entry.fileSha256) : undefined;
    if (!target || !hash) return false;
    expected.set(entry.name, hash);
    paths.push(target.path);
  }

  const hashes = await hashSegmentFiles(paths);
  for (let index = 0; index < paths.length; index += 1) {
    if (hashes.get(index) !== expected.get(checkpoint.segments[index]!.name)) return false;
  }
  if (db) {
    try {
      const row = db.prepare("SELECT value FROM view_meta WHERE key = 'digest'").get() as { value?: string } | undefined;
      if (!row || row.value !== checkpoint.viewDigest) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** Worker source: hashes each assigned file to completion and posts the map. */
const HASH_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { createHash } = require('node:crypto');
const { openSync, readSync, closeSync } = require('node:fs');
const paths = workerData.paths;
const hashes = new Map();
const chunk = Buffer.allocUnsafe(1 << 20);
for (let index = 0; index < paths.length; index += 1) {
  const hash = createHash('sha256');
  const fd = openSync(paths[index], 'r');
  try {
    let length;
    while ((length = readSync(fd, chunk, 0, chunk.length, null)) !== 0) hash.update(chunk.subarray(0, length));
  } finally { closeSync(fd); }
  hashes.set(index, hash.digest('hex'));
}
parentPort.postMessage(hashes);
`;

export interface HashWorkerLike {
  once(event: 'message', listener: (message: Map<number, string>) => void): this;
  once(event: 'error', listener: (error: Error) => void): this;
  once(event: 'exit', listener: (code: number) => void): this;
  terminate(): Promise<number>;
}

export interface HashSegmentFilesOptions {
  /** Internal fault-injection seam for deterministic worker lifecycle tests. */
  readonly workerFactory?: (source: string, options: { eval: true; execArgv: string[]; workerData: { paths: string[] } }) => HashWorkerLike;
  readonly timeoutMs?: number;
}

const HASH_WORKER_TIMEOUT_MS = 120_000;

function hashWorkerAssignment(
  source: string,
  workerOptions: { eval: true; execArgv: string[]; workerData: { paths: string[] } },
  createWorker: NonNullable<HashSegmentFilesOptions['workerFactory']>,
  timeoutMs: number,
): Promise<Map<number, string> | undefined> {
  return new Promise((resolve, reject) => {
    let worker: HashWorkerLike;
    try { worker = createWorker(source, workerOptions); }
    catch { resolve(undefined); return; }
    let settled = false;
    const finish = (value: Map<number, string> | undefined, error?: Error, alreadyExited = false): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void (async () => {
        if (!alreadyExited) {
          try { await worker.terminate(); }
          catch { /* settlement remains fail-closed below */ }
        }
        if (error !== undefined) reject(error);
        else resolve(value);
      })();
    };
    const timer = setTimeout(() => {
      finish(undefined, new LedgerIntegrityError(`Ledger hash worker exceeded ${timeoutMs}ms deadline`));
    }, timeoutMs);
    worker.once('message', (message) => finish(message));
    worker.once('error', () => finish(undefined, new LedgerIntegrityError('Ledger hash worker failed')));
    worker.once('exit', (code) => {
      if (code !== 0) finish(undefined, undefined, true);
      else finish(undefined, new LedgerIntegrityError('Ledger hash worker exited without a result'), true);
    });
  });
}

/**
 * Hash every file with a bounded worker pool. Returns index -> sha256 for all
 * files at the same positions. Worker startup is ~30ms, so tiny file sets stay
 * on the calling thread. Infrastructure errors re-hash missing assignments;
 * timeout or an exit without a result fails closed within a bounded deadline.
 */
export async function hashSegmentFiles(paths: readonly string[], options: HashSegmentFilesOptions = {}): Promise<Map<number, string>> {
  if (paths.length === 0) return new Map();
  if (paths.length < PARALLEL_HASH_MIN_FILES) return hashPathsSerial(paths);
  const workerCount = Math.min(PARALLEL_HASH_MAX_WORKERS, availableParallelism(), paths.length);
  // Largest-first placement bounds the tail when segment sizes are uneven.
  // Sizes affect scheduling only; every assigned file is still fully hashed.
  const assignments = Array.from({ length: workerCount }, () => ({ bytes: 0, indexes: [] as number[] }));
  const sized = paths.map((path, index) => ({ index, bytes: statSync(path).size }))
    .sort((a, b) => b.bytes - a.bytes || a.index - b.index);
  for (const file of sized) {
    let target = assignments[0]!;
    for (const assignment of assignments) {
      if (assignment.bytes < target.bytes
        || (assignment.bytes === target.bytes && assignment.indexes.length < target.indexes.length)) target = assignment;
    }
    target.indexes.push(file.index);
    target.bytes += file.bytes;
  }
  const results = new Map<number, string>();
  const timeoutMs = options.timeoutMs ?? HASH_WORKER_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new RangeError('Hash worker timeout must be a positive integer');
  const createWorker = options.workerFactory
    ?? ((source, workerOptions) => new Worker(source, { ...workerOptions }) as unknown as HashWorkerLike);
  const pending: Array<Promise<Map<number, string> | undefined>> = [];
  // The worker source is CommonJS even when the caller is an ESM --eval.
  const execArgv = process.execArgv.filter((arg, index, args) => arg !== '--input-type'
    && !arg.startsWith('--input-type=') && args[index - 1] !== '--input-type');
  for (const assignment of assignments) {
    pending.push(hashWorkerAssignment(HASH_WORKER_SOURCE, {
      eval: true,
      execArgv,
      workerData: { paths: assignment.indexes.map((index) => paths[index]!) },
    }, createWorker, timeoutMs));
  }

  const settled = await Promise.allSettled(pending);
  let timedOut = false;
  for (let workerIndex = 0; workerIndex < assignments.length; workerIndex += 1) {
    const assignment = assignments[workerIndex]!;
    const result = settled[workerIndex];
    if (result?.status !== 'fulfilled' || result.value === undefined) {
      const reason = result?.status === 'rejected' ? result.reason : undefined;
      if (reason instanceof LedgerIntegrityError && /exceeded \d+ms deadline/u.test(reason.message)) timedOut = true;
      continue;
    }
    const map = result.value;
    if (!(map instanceof Map) || map.size !== assignment.indexes.length) continue;
    let valid = true;
    for (let offset = 0; offset < assignment.indexes.length; offset += 1) {
      const hash = map.get(offset);
      if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/u.test(hash)) { valid = false; break; }
    }
    if (!valid) continue;
    for (let offset = 0; offset < assignment.indexes.length; offset += 1) {
      results.set(assignment.indexes[offset]!, map.get(offset)!);
    }
  }
  if (timedOut) throw new LedgerIntegrityError('Ledger hash worker deadline exceeded; refusing an unbounded fallback');
  if (results.size !== paths.length) {
    // Worker infrastructure failure, not tampering: hash only indexes without
    // a complete, validated result. Full-byte verification still happens.
    const missing: Array<{ index: number; path: string }> = [];
    for (let index = 0; index < paths.length; index += 1) {
      if (!results.has(index)) missing.push({ index, path: paths[index]! });
    }
    const serial = hashPathsSerial(missing.map((entry) => entry.path));
    missing.forEach((entry, offset) => results.set(entry.index, serial.get(offset)!));
  }
  const ordered = new Map<number, string>();
  for (let index = 0; index < paths.length; index += 1) ordered.set(index, results.get(index)!);
  return ordered;
}

function hashPathsSerial(paths: readonly string[]): Map<number, string> {
  const hashes = new Map<number, string>();
  for (let index = 0; index < paths.length; index += 1) hashes.set(index, streamFileSha256(paths[index]!));
  return hashes;
}

/** Below this segment count the pool's startup cost outweighs its benefit. */
const PARALLEL_HASH_MIN_FILES = 32;
/** Cap worker threads: 20 CPUs read ~4.2GB/s whether 8 or 16 threads do it. */
const PARALLEL_HASH_MAX_WORKERS = 8;

export function readArchivedSegmentBytes(archivePath: string): { bytes: Buffer; fileSha256: string; archiveSha256: string } {
  const gzBytes = readFileSync(archivePath);
  const archiveSha256 = createHash('sha256').update(gzBytes).digest('hex');
  let bytes: Buffer;
  try {
    bytes = gunzipSync(gzBytes);
  } catch (error) {
    throw new LedgerIntegrityError(`Corrupt archived segment ${archivePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const fileSha256 = createHash('sha256').update(bytes).digest('hex');
  return { bytes, fileSha256, archiveSha256 };
}

export function archiveColdSegments(
  ledgerDir: string,
  segmentNames: readonly string[],
  options: { readonly ownSegment?: string; readonly root?: string } = {},
): ArchivedSegmentRecord[] {
  const archiveDir = join(ledgerDir, ARCHIVE_DIR_NAME);
  const results: ArchivedSegmentRecord[] = [];
  for (const name of segmentNames) {
    if (!segmentNameSchema.safeParse(name).success) {
      throw new Error(`Invalid segment name for archiving: ${name}`);
    }
    if (options.ownSegment !== undefined && name === options.ownSegment) {
      throw new Error(`Refusing to archive active own segment ${name}`);
    }
    const sourcePath = join(ledgerDir, name);
    if (!existsSync(sourcePath)) {
      throw new Error(`Cannot archive missing segment: ${name}`);
    }
    const rawBytes = readFileSync(sourcePath);
    const scanned = scanSegment(rawBytes);
    if (scanned.ignoredTail || !eventChain(scanned.events)) {
      throw new LedgerIntegrityError(`Refusing to archive unsealed or invalid segment ${name}`);
    }
    const rawSha256 = createHash('sha256').update(rawBytes).digest('hex');
    const compressed = gzipSync(rawBytes, { level: 6 });
    const roundTrip = gunzipSync(compressed);
    if (createHash('sha256').update(roundTrip).digest('hex') !== rawSha256) {
      throw new LedgerIntegrityError(`Archive compression verification failed for ${name}`);
    }
    const archiveName = `${name}.gz`;
    const archivePath = join(archiveDir, archiveName);
    writeFileAtomically(archivePath, compressed);
    const archiveSha256 = createHash('sha256').update(compressed).digest('hex');
    // The two names live in different directories, so a filesystem may persist
    // the removal first. Make the archive durable up to root before removing the source.
    syncDirectories(archiveDir, options.root ?? ledgerDir);
    unlinkSync(sourcePath);
    syncDirectory(ledgerDir);
    results.push({
      name,
      archiveName,
      rawBytes: rawBytes.length,
      compressedBytes: compressed.length,
      rawSha256,
      archiveSha256,
    });
  }
  return results;
}
