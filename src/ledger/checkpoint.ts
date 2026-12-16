import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import { z } from 'zod';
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

function writeAtomically(targetPath: string, payload: Buffer): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(tempPath, 'w');
  try {
    let offset = 0;
    while (offset < payload.length) {
      const written = writeSync(fd, payload, offset, payload.length - offset, null);
      if (written === 0) throw new Error(`Atomic write wrote zero bytes to ${tempPath}`);
      offset += written;
    }
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    try { unlinkSync(tempPath); } catch { /* ignore cleanup errors */ }
    throw error;
  }
  closeSync(fd);
  renameSync(tempPath, targetPath);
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
  writeAtomically(checkpointPath, Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`, 'utf8'));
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
  if (!existsSync(archiveDir)) return [];
  return readdirSync(archiveDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl.gz'))
    .map((entry) => entry.name.slice(0, -3))
    .sort();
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
  options: { readonly ownSegment?: string } = {},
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
    writeAtomically(archivePath, compressed);
    const archiveSha256 = createHash('sha256').update(compressed).digest('hex');
    unlinkSync(sourcePath);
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
