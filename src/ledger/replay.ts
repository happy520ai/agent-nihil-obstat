import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { compareHlc } from '../core/hlc.ts';
import { LEDGER_FORMAT_FILENAME, eventChain, hashEvent, LedgerIntegrityError, LedgerNewerVersionError, type LedgerEvent, type ViewReplayEntry } from './event.ts';
import { DEFAULT_SEGMENT_STREAM_CHUNK_BYTES, listSegmentFiles, scanSegment, scanSegmentFile, truncateSegmentFile } from './append.ts';
import { ARCHIVE_DIR_NAME, listArchivedSegmentNames, readArchivedSegmentBytes } from './checkpoint.ts';
import { assertLedgerFormatCompatible } from './format.ts';

export interface SegmentReplay {
  name: string;
  events: LedgerEvent[];
  rawEventLines: Buffer[];
  rawSha256: string;
  ignoredTail: boolean;
  committedBytes: number;
  bytes: number;
}

export interface ObservedIssue {
  /** Segment whose header promised the observation. */
  segment: string;
  /** Segment path named by that header. */
  path: string;
  reason: 'missing' | 'head-mismatch' | 'malformed';
}

export interface ReplayResult {
  segments: SegmentReplay[];
  entries: ViewReplayEntry[];
  ignoredTailSegments: string[];
  observedIssues: ObservedIssue[];
  rawEventsById: Map<string, Buffer>;
}

export interface ReplayOptions {
  /** The one segment this process is allowed to truncate. */
  ownSegment?: string;
  truncateOwn?: boolean;
  /** Fail closed by default when an observed segment is missing or its head changed. */
  onObservedIssue?: 'throw' | 'degrade';
  /** Previously validated bytes may reuse their parsed events, never just their stat metadata. */
  previous?: ReplaySnapshot;
}

export interface ReplaySnapshot {
  replay: ReplayResult;
  fileHashes: ReadonlyMap<string, string>;
  formatHash: string | null;
}

function fileHash(path: string): string {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(DEFAULT_SEGMENT_STREAM_CHUNK_BYTES);
  const fd = openSync(path, 'r');
  try {
    let length: number;
    while ((length = readSync(fd, buffer, 0, buffer.length, null)) !== 0) hash.update(buffer.subarray(0, length));
    return hash.digest('hex');
  } finally { closeSync(fd); }
}

export function formatFileHash(directory: string): string | null {
  const formatPath = join(directory, LEDGER_FORMAT_FILENAME);
  try {
    const st = lstatSync(formatPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new LedgerIntegrityError(`Ledger format descriptor must be a regular file: ${formatPath}`);
    }
    return fileHash(formatPath);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

/** Recheck actual bytes while holding the writer lock; size/mtime are not integrity proofs. */
export function replaySnapshotMatches(directory: string, snapshot: ReplaySnapshot): boolean {
  if (formatFileHash(directory) !== snapshot.formatHash) return false;
  const liveNames = listSegmentFiles(directory);
  const archivedNames = listArchivedSegmentNames(directory);
  const liveSet = new Set(liveNames);
  for (const archived of archivedNames) {
    if (liveSet.has(archived)) return false;
  }
  if (liveNames.length + archivedNames.length !== snapshot.fileHashes.size) return false;
  try {
    for (const name of liveNames) {
      if (snapshot.fileHashes.get(name) !== fileHash(join(directory, name))) return false;
    }
    for (const name of archivedNames) {
      if (snapshot.fileHashes.get(name) !== fileHash(join(directory, ARCHIVE_DIR_NAME, `${name}.gz`))) return false;
    }
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
  return true;
}

/** Inspect cached bytes in 64 KiB chunks without allocating whole-segment or tail buffers. */
function inspectCachedSegment(path: string, cached: SegmentReplay): {
  hash: string; prefixHash: ReturnType<typeof createHash>; bytes: number;
} {
  const prefixHash = createHash('sha256');
  let full: ReturnType<typeof createHash> | undefined;
  const buffer = Buffer.allocUnsafe(DEFAULT_SEGMENT_STREAM_CHUNK_BYTES);
  const fd = openSync(path, 'r');
  let bytes = 0;
  try {
    let length: number;
    while ((length = readSync(fd, buffer, 0, buffer.length, null)) !== 0) {
      const chunk = buffer.subarray(0, length);
      const prefixBytes = Math.min(length, Math.max(0, cached.committedBytes - bytes));
      prefixHash.update(chunk.subarray(0, prefixBytes));
      if (prefixBytes < length) {
        const tail = chunk.subarray(prefixBytes);
        full ??= prefixHash.copy();
        full.update(tail);
      }
      bytes += length;
    }
  } finally { closeSync(fd); }
  const hash = (full ?? prefixHash.copy()).digest('hex');
  return { hash, prefixHash, bytes };
}

const observedPath = /^[^/\\]+\.jsonl$/u;

/**
 * Reads the `observed` map from a segment header: segment path -> head hash
 * (the hash of that segment's first event). Older headers have no such field;
 * they make no promise and are accepted unchanged.
 */
function observedFrom(event: LedgerEvent | undefined): Record<string, string> | undefined {
  if (!event || event.kind !== 'segment.started') return undefined;
  const value = event.payload.observed;
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, string>;
}

/**
 * Read every segment independently, validate its single-segment hash chain,
 * and produce a globally HLC-ordered event list for the views.
 *
 * Foreign segments are never modified: an unterminated batch is ignored. The
 * own segment may have that tail truncated, because this process is its
 * writer and recovery is its responsibility.
 *
 * Observed-head check: a `segment.started` header lists the head hash of every
 * segment its writer could see. If one of those segments is now missing, or its
 * first event changed, replay fails closed (default) instead of silently
 * serving a smaller history. Segments created after that header are simply not
 * listed, so they are not an error.
 *
 * Kept synchronous so a caller can keep a SQLite write transaction short.
 */
export function replayLedger(directory: string, options: ReplayOptions = {}): ReplayResult {
  return prepareReplaySnapshot(directory, options).replay;
}

/** Parse outside the shared lock, then validate this snapshot before installing its views. */
export function prepareReplaySnapshot(directory: string, options: ReplayOptions = {}): ReplaySnapshot {
  assertLedgerFormatCompatible(directory);
  const currentFormatHash = formatFileHash(directory);
  const names = listSegmentFiles(directory);
  const liveSet = new Set(names);
  const archivedNames = listArchivedSegmentNames(directory);
  const segments: SegmentReplay[] = [];
  const fileHashes = new Map<string, string>();
  const previous = new Map(options.previous?.replay.segments.map((segment) => [segment.name, segment]));
  const heads = new Map<string, string>();

  for (const name of archivedNames) {
    if (liveSet.has(name)) {
      throw new LedgerIntegrityError(`Duplicate live and archived segment ${name}`);
    }
    const archivePath = join(directory, ARCHIVE_DIR_NAME, `${name}.gz`);
    const cached = previous.get(name);
    if (cached && fileHash(archivePath) === options.previous?.fileHashes.get(name)) {
      segments.push(cached);
      fileHashes.set(name, options.previous!.fileHashes.get(name)!);
      const head = cached.events[0];
      if (head) heads.set(name, hashEvent(head));
      continue;
    }
    const { bytes, fileSha256, archiveSha256 } = readArchivedSegmentBytes(archivePath);
    let scanned;
    try {
      scanned = scanSegment(bytes);
    } catch (error) {
      if (error instanceof LedgerNewerVersionError) {
        throw new LedgerNewerVersionError(`${error.message} (archived segment ${name})`, { ...error.details, segment: name });
      }
      if (error instanceof LedgerIntegrityError) throw new LedgerIntegrityError(`${error.message} (archived segment ${name})`);
      throw error;
    }
    if (scanned.ignoredTail || !eventChain(scanned.events)) {
      throw new LedgerIntegrityError(`Invalid archived segment ${name}`);
    }
    fileHashes.set(name, archiveSha256);
    const head = scanned.events[0];
    if (head) heads.set(name, hashEvent(head));
    segments.push({
      name,
      events: scanned.events,
      rawEventLines: scanned.rawEventLines,
      rawSha256: fileSha256,
      ignoredTail: false,
      committedBytes: scanned.committedBytes,
      bytes: bytes.length,
    });
  }

  for (const name of names) {
    const path = join(directory, name);
    const cached = previous.get(name);
    const inspected = cached ? inspectCachedSegment(path, cached) : undefined;
    if (cached && inspected?.hash === options.previous?.fileHashes.get(name)) {
      segments.push(cached);
      fileHashes.set(name, inspected!.hash);
      const head = cached.events[0];
      if (head) heads.set(name, hashEvent(head));
      continue;
    }
    // Reuse parsed events only when their exact committed prefix still hashes
    // identically. Normal appends stream and parse only the new suffix.
    const prefix = cached && inspected && inspected.bytes >= cached.committedBytes
      && inspected.prefixHash.copy().digest('hex') === cached.rawSha256 ? cached : undefined;
    let scanned;
    let committedHash: string;
    let totalBytes: number;
    let fullFileSha256: string;
    try {
      const tail = prefix
        ? scanSegmentFile(path, { startOffset: prefix.committedBytes, prefixSha256: inspected!.prefixHash })
        : scanSegmentFile(path);
      if (!eventChain(tail.events, prefix?.events.length ? hashEvent(prefix.events.at(-1)!) : undefined)) {
        throw new LedgerIntegrityError(`Invalid hash chain in segment ${name}`);
      }
      scanned = prefix ? {
        events: [...prefix.events, ...tail.events],
        rawEventLines: [...prefix.rawEventLines, ...tail.rawEventLines],
        committedBytes: prefix.committedBytes + tail.committedBytes,
        ignoredTail: tail.ignoredTail,
      } : tail;
      committedHash = tail.committedSha256;
      totalBytes = prefix ? inspected!.bytes : tail.bytesRead;
      fullFileSha256 = prefix ? inspected!.hash : tail.fileSha256;
    } catch (error) {
      if (error instanceof LedgerNewerVersionError) {
        throw new LedgerNewerVersionError(`${error.message} (segment ${name})`, { ...error.details, segment: name });
      }
      if (error instanceof LedgerIntegrityError) throw new LedgerIntegrityError(`${error.message} (segment ${name})`);
      throw error;
    }
    fileHashes.set(name, fullFileSha256);
    const head = scanned.events[0];
    if (head) heads.set(name, hashEvent(head));
    segments.push({
      name,
      events: scanned.events,
      rawEventLines: scanned.rawEventLines,
      rawSha256: committedHash,
      ignoredTail: scanned.ignoredTail,
      committedBytes: scanned.committedBytes,
      bytes: totalBytes,
    });
  }

  // All segment objects are reused only after their full byte hashes match.
  // The global ordering and raw-event index are then identical as well.
  const prior = options.previous;
  if (prior && prior.formatHash === currentFormatHash && options.truncateOwn !== true && prior.replay.observedIssues.length === 0
    && segments.length === prior.replay.segments.length
    && segments.every((segment, index) => segment === prior.replay.segments[index])) return prior;

  const observedIssues: ObservedIssue[] = [];
  for (const segment of segments) {
    const observed = observedFrom(segment.events[0]);
    if (!observed) continue;
    for (const [path, head] of Object.entries(observed)) {
      if (!observedPath.test(path) || typeof head !== 'string' || !/^[a-f0-9]{64}$/u.test(head)) {
        observedIssues.push({ segment: segment.name, path, reason: 'malformed' });
        continue;
      }
      if (path === segment.name) continue;
      const actual = heads.get(path);
      if (actual === undefined) observedIssues.push({ segment: segment.name, path, reason: 'missing' });
      else if (actual !== head) observedIssues.push({ segment: segment.name, path, reason: 'head-mismatch' });
    }
  }
  if (observedIssues.length > 0 && (options.onObservedIssue ?? 'throw') === 'throw') {
    const issue = observedIssues[0]!;
    const detail = issue.reason === 'missing'
      ? `observed segment ${issue.path} is missing`
      : issue.reason === 'head-mismatch'
        ? `observed segment ${issue.path} has a different head hash`
        : `observed entry ${issue.path} is malformed`;
    throw new LedgerIntegrityError(`Segment ${issue.segment} is degraded: ${detail}`);
  }

  const entries: ViewReplayEntry[] = [];
  const seen = new Map<string, string>();
  for (const segment of segments) {
    for (const event of segment.events) {
      const prior = seen.get(event.id);
      if (prior !== undefined) throw new LedgerIntegrityError(`Duplicate committed event id ${event.id} in segments ${prior} and ${segment.name}`);
      seen.set(event.id, segment.name);
      entries.push({ event, segment: segment.name });
    }
    if (options.truncateOwn === true && options.ownSegment === segment.name && segment.ignoredTail) {
      truncateSegmentFile(join(directory, segment.name), segment.committedBytes);
      fileHashes.set(segment.name, segment.rawSha256);
    }
  }

  entries.sort((left, right) => compareHlc(left.event.hlc, right.event.hlc) || left.event.id.localeCompare(right.event.id));
  const rawEventsById = new Map<string, Buffer>();
  for (const segment of segments) {
    if (segment.events.length !== segment.rawEventLines.length) throw new LedgerIntegrityError(`Raw event index drift in segment ${segment.name}`);
    for (let index = 0; index < segment.events.length; index += 1) rawEventsById.set(segment.events[index]!.id, segment.rawEventLines[index]!);
  }
  return {
    replay: {
      segments,
      entries,
      ignoredTailSegments: segments.filter((segment) => segment.ignoredTail).map((segment) => segment.name),
      observedIssues,
      rawEventsById,
    },
    fileHashes,
    formatHash: currentFormatHash,
  };
}
