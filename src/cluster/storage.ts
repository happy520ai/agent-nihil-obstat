/**
 * Windows-safe preallocated Raft consensus storage (ADR-019 §6).
 *
 * Guarantees:
 * - Fixed preallocated file set created once via exclusive creation during
 *   initialization; zero file creation, rename, unlink, or resize at runtime.
 * - Initialization order per ADR-019 §6.4: preallocate & zero-fill all 7 data
 *   and metadata files, initialize all three 2x2 metadata pairs, and write
 *   `node-identity.bin` (`initComplete: true`) LAST as the completion credential.
 * - Universal 2x2 dual-pair authoritative metadata protocol (ADR-019 R3) with
 *   CRC32C + SHA-256 for `hardstate.bin`, `wal-meta.bin`, and `snapshot-meta.bin`.
 * - Strict 3-phase crash recovery (B5):
 *     Phase 1: read-only candidate analysis of all 3 metadata files;
 *     Phase 2: full global integrity & cross-file verification (HardState term &
 *              generation evidence, snapshot SHA-256, sealed WAL scan, R4
 *              persistedLastApplied barrier) with ZERO disk writes on failure;
 *     Phase 3: commit repairs with full-byte read-back verification and finish
 *              any interrupted Phase A -> Phase B snapshot/WAL switch.
 * - Permanent fail-stop `#faulted` state on any critical persistence I/O error
 *   (B4), single-writer exclusive locking without creating runtime lock files
 *   (I2), and full deep-copy isolation of mutable buffers across trust bounds (B2).
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  writeSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

// ---------------------------------------------------------------------------
// Errors & Public Types
// ---------------------------------------------------------------------------

export type ClusterStorageErrorCode =
  | 'CLUSTER_CORRUPT_STORAGE'
  | 'CLUSTER_WAL_FULL'
  | 'CLUSTER_SNAPSHOT_TOO_LARGE'
  | 'CLUSTER_STORAGE_CONFIG_INVALID'
  | 'CLUSTER_STORAGE_LOCKED';

export class ClusterStorageError extends Error {
  readonly code: ClusterStorageErrorCode;

  constructor(code: ClusterStorageErrorCode, message: string, options?: ErrorOptions) {
    super(`[${code}] ${message}`, options);
    this.name = 'ClusterStorageError';
    this.code = code;
  }
}

export interface StorageClusterConfig {
  readonly voters: readonly string[];
  readonly oldVoters: readonly string[] | null;
  readonly learners: readonly string[];
}

export type StorageLogEntry =
  | {
      readonly index: number;
      readonly term: number;
      readonly kind: 'command';
      readonly opId: string;
      readonly payload: Uint8Array;
    }
  | {
      readonly index: number;
      readonly term: number;
      readonly kind: 'noop';
    }
  | {
      readonly index: number;
      readonly term: number;
      readonly kind: 'config';
      readonly config: StorageClusterConfig;
    };

export interface StorageHardState {
  readonly currentTerm: number;
  readonly votedFor: string | null;
}

export interface StorageSnapshotMetadata {
  readonly lastIncludedIndex: number;
  readonly lastIncludedTerm: number;
  readonly lastIncludedConfig: StorageClusterConfig;
  readonly lastEventHash: string;
  readonly leaseClockMs: number;
  readonly currentDedupEpoch: number;
  readonly totalBytes: number;
  readonly payloadSha256: string;
}

export interface NodeIdentityRecord {
  readonly formatVersion: number;
  readonly clusterId: string;
  readonly nodeId: string;
  readonly allowVoting: boolean;
  readonly alignmentBytes: number;
  readonly physicalSectorSizeBytes: number;
  readonly walCapacityBytes: number;
  readonly snapshotCapacityBytes: number;
  readonly initComplete: true;
}

export interface StorageWalMeta {
  readonly activeWalSlot: 0 | 1;
  readonly walEpoch: number;
  readonly truncationGen: number;
  readonly baseIndex: number;
  readonly baseTerm: number;
  /** Local WAL durability boundary ONLY — never a Raft commitIndex (ADR-019 R4). */
  readonly sealedLastIndex: number;
  readonly sealedEndOffset: number;
  readonly sealedTailHash: string;
  readonly lastKnownTerm: number;
  /** Cross-file HardState durability evidence (ADR-019 §6.1-§6.3 / B1). */
  readonly maxHardStateTerm: number;
  readonly maxHardStateGen: number;
}

export interface StorageSnapshotMeta {
  readonly activeSnapshotSlot: 0 | 1;
  readonly lastIncludedIndex: number;
  readonly lastIncludedTerm: number;
  readonly lastIncludedConfig: StorageClusterConfig;
  readonly lastEventHash: string;
  readonly leaseClockMs: number;
  readonly currentDedupEpoch: number;
  readonly totalBytes: number;
  readonly payloadSha256: string;
  /** Cross-file HardState durability evidence (ADR-019 §6.1-§6.3 / B1). */
  readonly maxHardStateTerm: number;
  readonly maxHardStateGen: number;
}

export interface ExpectedNodeIdentity {
  readonly clusterId: string;
  readonly nodeId: string;
  readonly allowVoting?: boolean;
}

export interface StorageRecoveryResult {
  readonly identity: NodeIdentityRecord;
  readonly hardState: StorageHardState;
  readonly hardStateGen: number;
  readonly walMeta: StorageWalMeta;
  readonly snapshotMeta: StorageSnapshotMeta;
  readonly entries: readonly StorageLogEntry[];
  /** R4 startup barrier outputs (never derives commitIndex from sealedLastIndex). */
  readonly initialCommitIndex: number;
  readonly effectiveLastApplied: number;
  readonly requiresStateMachineSnapshotRestore: boolean;
  readonly unsealedTailDetected: boolean;
  readonly reconciledSnapshotWalSwitch: boolean;
  readonly repairedMetaFiles: readonly string[];
}

export interface InitStorageOptions {
  readonly clusterId: string;
  readonly nodeId: string;
  readonly allowVoting?: boolean;
  readonly initialConfig: StorageClusterConfig;
  readonly alignmentBytes?: number;
  readonly walCapacityBytes?: number;
  readonly snapshotCapacityBytes?: number;
  /** Explicit physical sector size assertion; must be >= 512 and <= alignmentBytes (I5). */
  readonly physicalSectorSizeBytes?: number;
}

export interface OpenStorageOptions {
  /** Mandatory R4 persistent state machine applied index (cannot be skipped). */
  readonly persistedLastApplied: number;
  /** Optional expected node identity checked fail-closed against node-identity.bin (B6). */
  readonly expectedIdentity?: ExpectedNodeIdentity;
  /** Optional explicit physical sector size check; validated against detected & alignmentBytes (I5). */
  readonly physicalSectorSizeBytes?: number;
}

// ---------------------------------------------------------------------------
// Constants & Pure Utilities (CRC32C + SHA-256 + Deep Cloning)
// ---------------------------------------------------------------------------

export const STORAGE_FILE_NAMES = [
  'node-identity.bin',
  'hardstate.bin',
  'wal-meta.bin',
  'snapshot-meta.bin',
  'wal-a.bin',
  'wal-b.bin',
  'snapshot-a.bin',
  'snapshot-b.bin',
] as const;

export type StorageFileName = (typeof STORAGE_FILE_NAMES)[number];

const FORMAT_VERSION = 1;
const DEFAULT_ALIGNMENT = 4096;
const DEFAULT_WAL_CAPACITY = 64 * 1024 * 1024;
const DEFAULT_SNAPSHOT_CAPACITY = 128 * 1024 * 1024; // ADR-019 §6.1: 128 MiB default

const MAGIC_IDENTITY = Uint8Array.from([0x41, 0x4e, 0x49, 0x44]); // ANID
const MAGIC_HARDSTATE = Uint8Array.from([0x41, 0x4e, 0x48, 0x53]); // ANHS
const MAGIC_WAL_META = Uint8Array.from([0x41, 0x4e, 0x57, 0x4d]); // ANWM
const MAGIC_SNAP_META = Uint8Array.from([0x41, 0x4e, 0x53, 0x4d]); // ANSM
const MAGIC_WAL_REC = Uint8Array.from([0x41, 0x4e, 0x57, 0x4c]); // ANWL

const ZERO_HASH_HEX = '0'.repeat(64);
const META_HEADER_BYTES = 24; // magic(4) + ver(2) + role(2) + gen(8) + len(4) + crc32c(4)
const SHA256_BYTES = 32;
const WAL_REC_HEADER_BYTES = 80; // magic(4)+ver(2)+kind(2)+epoch(8)+trunc(8)+idx(8)+term(8)+len(4)+crc32c(4)+prevHash(32)

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

// Castagnoli CRC32C table (reflected polynomial 0x82f63b78).
const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let crc = i;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (0x82f63b78 ^ (crc >>> 1)) >>> 0 : (crc >>> 1);
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

export function crc32c(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = (CRC32C_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function sha256Bytes(data: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(data).digest());
}

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/u.test(hex)) {
    throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `invalid sha256 hex ${JSON.stringify(hex)}`);
  }
  return new Uint8Array(Buffer.from(hex, 'hex'));
}

/** Deterministic non-zero hash anchor for an empty WAL starting at (baseIndex, baseTerm) (I4). */
export function walBaseHash(baseIndex: number, baseTerm: number): string {
  return bytesToHex(sha256Bytes(encoder.encode(`ano-raft-wal-base:${String(baseIndex)}:${String(baseTerm)}`)));
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isPowerOfTwoAtLeast4096(n: number): boolean {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 4096 && (n & (n - 1)) === 0;
}

function isValidSectorSize(n: number): boolean {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 512 && (n & (n - 1)) === 0;
}

function alignUp(bytes: number, alignment: number): number {
  return Math.ceil(bytes / alignment) * alignment;
}

function assertSafeNonNegInt(value: number, label: string): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ClusterStorageError(
      'CLUSTER_STORAGE_CONFIG_INVALID',
      `${label} must be a non-negative safe integer, got ${String(value)}`,
    );
  }
}

function readSafeUint64(view: DataView, offset: number, label: string): number {
  const big = view.getBigUint64(offset, true);
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `${label} exceeds MAX_SAFE_INTEGER`);
  }
  return Number(big);
}

function cloneConfig(cfg: StorageClusterConfig): StorageClusterConfig {
  return {
    voters: [...cfg.voters],
    oldVoters: cfg.oldVoters === null ? null : [...cfg.oldVoters],
    learners: [...cfg.learners],
  };
}

function cloneEntry(entry: StorageLogEntry): StorageLogEntry {
  if (entry.kind === 'noop') return { index: entry.index, term: entry.term, kind: 'noop' };
  if (entry.kind === 'config') {
    return { index: entry.index, term: entry.term, kind: 'config', config: cloneConfig(entry.config) };
  }
  return {
    index: entry.index,
    term: entry.term,
    kind: 'command',
    opId: entry.opId,
    payload: new Uint8Array(entry.payload),
  };
}

function cloneSnapshotMeta(meta: StorageSnapshotMeta): StorageSnapshotMeta {
  return { ...meta, lastIncludedConfig: cloneConfig(meta.lastIncludedConfig) };
}

/**
 * Unified pivot + suffix derivation shared identically by normal `publishSnapshot()`
 * and Phase A -> Phase B crash reconciliation in `open()` (ADR-019 B4 / PR #64 B2).
 */
function deriveRetainedSuffix(
  existingEntries: readonly StorageLogEntry[],
  lastIncludedIndex: number,
  lastIncludedTerm: number,
): StorageLogEntry[] {
  const pivot = existingEntries.find((e) => e.index === lastIncludedIndex);
  if (pivot === undefined || pivot.term !== lastIncludedTerm) {
    return [];
  }
  const out: StorageLogEntry[] = [];
  for (const e of existingEntries) {
    if (e.index > lastIncludedIndex) out.push(cloneEntry(e));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Pluggable Block Storage IO (Real Disk + Deterministic Fault Injection)
// ---------------------------------------------------------------------------

export interface BlockStorageHandle {
  readAt(offset: number, length: number): Uint8Array;
  writeAt(offset: number, data: Uint8Array): void;
  fsync(): void;
  size(): number;
  close(): void;
}

export interface BlockStorageIO {
  exists(name: StorageFileName): boolean;
  /** Detect underlying storage physical sector size in bytes (I5 / B6). */
  detectPhysicalSectorSizeBytes(): number;
  /** Acquire single-writer exclusive lock without creating runtime files (I2). */
  acquireExclusiveLock(): void;
  /** Release single-writer exclusive lock. */
  releaseExclusiveLock(): void;
  /** Exclusively preallocate a fixed-size zero-filled file and fsync it (init-only). */
  createPreallocated(name: StorageFileName, sizeBytes: number): BlockStorageHandle;
  /** Open an existing preallocated file without creating, renaming, or resizing it. */
  openExisting(name: StorageFileName): BlockStorageHandle;
  /** Init-only directory fsync; propagates errors on POSIX (B6). */
  syncDirectoryInitOnly(): void;
}

// Process-wide single-writer lock registry keyed by canonical directory path (I2).
const activeFsStorageLocks = new Set<string>();

function canonicalDirKey(dir: string): string {
  const base = existsSync(dir) ? realpathSync(dir) : resolve(dir);
  return process.platform === 'win32' ? base.toLowerCase() : base;
}

function wrapFsError(context: string, error: unknown): ClusterStorageError {
  if (error instanceof ClusterStorageError) return error;
  return new ClusterStorageError(
    'CLUSTER_CORRUPT_STORAGE',
    `${context}: ${error instanceof Error ? error.message : String(error)}`,
    { cause: error },
  );
}

/**
 * Production local-disk BlockStorageIO backed by `node:fs` synchronous file
 * descriptors on preallocated fixed-size files (zero runtime create/rename).
 */
export class FsBlockStorageIO implements BlockStorageIO {
  readonly dataDir: string;
  readonly #overrideSectorSize: number | undefined;
  readonly #platform: NodeJS.Platform;
  #lockKey: string | null = null;

  constructor(
    dataDir: string,
    options?: {
      readonly physicalSectorSizeBytes?: number;
      readonly platformForTest?: NodeJS.Platform;
    },
  ) {
    this.dataDir = dataDir;
    this.#overrideSectorSize = options?.physicalSectorSizeBytes;
    this.#platform = options?.platformForTest ?? process.platform;
  }

  exists(name: StorageFileName): boolean {
    return existsSync(join(this.dataDir, name));
  }

  detectPhysicalSectorSizeBytes(): number {
    if (this.#overrideSectorSize !== undefined) {
      if (!isValidSectorSize(this.#overrideSectorSize)) {
        throw new ClusterStorageError(
          'CLUSTER_STORAGE_CONFIG_INVALID',
          `invalid physicalSectorSizeBytes ${String(this.#overrideSectorSize)}`,
        );
      }
      return this.#overrideSectorSize;
    }
    try {
      mkdirSync(this.dataDir, { recursive: true });
      const st = statSync(this.dataDir);
      const blk = st.blksize;
      if (!isValidSectorSize(blk)) {
        throw new ClusterStorageError(
          'CLUSTER_STORAGE_CONFIG_INVALID',
          `detected storage block size (${String(blk)}) is not a valid power-of-two sector size >= 512`,
        );
      }
      return blk;
    } catch (error) {
      if (error instanceof ClusterStorageError) throw error;
      throw new ClusterStorageError(
        'CLUSTER_STORAGE_CONFIG_INVALID',
        `unable to detect storage sector size for ${this.dataDir}`,
        { cause: error },
      );
    }
  }

  acquireExclusiveLock(): void {
    try {
      mkdirSync(this.dataDir, { recursive: true });
    } catch (error) {
      throw wrapFsError(`mkdir ${this.dataDir}`, error);
    }
    const key = canonicalDirKey(this.dataDir);
    if (activeFsStorageLocks.has(key)) {
      throw new ClusterStorageError(
        'CLUSTER_STORAGE_LOCKED',
        `storage directory ${this.dataDir} is already locked by an active writer instance`,
      );
    }
    activeFsStorageLocks.add(key);
    this.#lockKey = key;
  }

  releaseExclusiveLock(): void {
    if (this.#lockKey !== null) {
      activeFsStorageLocks.delete(this.#lockKey);
      this.#lockKey = null;
    }
  }

  createPreallocated(name: StorageFileName, sizeBytes: number): BlockStorageHandle {
    const fullPath = join(this.dataDir, name);
    let fd: number;
    try {
      mkdirSync(this.dataDir, { recursive: true });
      // B6: exclusive create ('wx+') prevents TOCTOU overwrite of existing files.
      fd = openSync(fullPath, 'wx+');
    } catch (error) {
      throw wrapFsError(`exclusive create ${name}`, error);
    }
    try {
      ftruncateSync(fd, sizeBytes);
      const chunk = new Uint8Array(Math.min(65_536, sizeBytes));
      let pos = 0;
      while (pos < sizeBytes) {
        let remaining = Math.min(chunk.length, sizeBytes - pos);
        let chunkOffset = 0;
        while (remaining > 0) {
          const n = writeSync(fd, chunk, chunkOffset, remaining, pos);
          if (n <= 0) {
            throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `short preallocate write on ${name}`);
          }
          pos += n;
          chunkOffset += n;
          remaining -= n;
        }
      }
      fsyncSync(fd);
    } catch (error) {
      try {
        closeSync(fd);
      } catch {
        // Preserve primary error.
      }
      throw wrapFsError(`preallocate ${name}`, error);
    }
    return new FsBlockHandle(fd, fullPath, sizeBytes);
  }

  openExisting(name: StorageFileName): BlockStorageHandle {
    const fullPath = join(this.dataDir, name);
    let fd: number;
    try {
      fd = openSync(fullPath, 'r+');
    } catch (error) {
      throw wrapFsError(`open ${name}`, error);
    }
    try {
      // I1: use fstatSync(fd) instead of statSync(path) to avoid path TOCTOU.
      const st = fstatSync(fd);
      return new FsBlockHandle(fd, fullPath, st.size);
    } catch (error) {
      try {
        closeSync(fd);
      } catch {
        // Preserve primary error.
      }
      throw wrapFsError(`fstat ${name}`, error);
    }
  }

  syncDirectoryInitOnly(): void {
    // B6: propagate directory fsync errors on POSIX; only tolerate known Windows NTFS limitation.
    let fd: number;
    try {
      fd = openSync(this.dataDir, 'r');
    } catch (error) {
      if (this.#platform === 'win32') return;
      throw wrapFsError(`open dir ${this.dataDir} for init fsync`, error);
    }
    try {
      fsyncSync(fd);
    } catch (error) {
      if (this.#platform === 'win32') return;
      throw wrapFsError(`fsync dir ${this.dataDir} at init`, error);
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Ignore close after dir fsync.
      }
    }
  }
}

class FsBlockHandle implements BlockStorageHandle {
  readonly #fd: number;
  readonly #path: string;
  readonly #size: number;
  #closed = false;

  constructor(fd: number, path: string, size: number) {
    this.#fd = fd;
    this.#path = path;
    this.#size = size;
  }

  readAt(offset: number, length: number): Uint8Array {
    if (this.#closed) throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `handle closed: ${this.#path}`);
    if (offset < 0 || length < 0 || offset + length > this.#size) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `read out of bounds on ${this.#path}`);
    }
    const buf = new Uint8Array(length);
    let done = 0;
    try {
      while (done < length) {
        const n = readSync(this.#fd, buf, done, length - done, offset + done);
        if (n <= 0) {
          throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `short read / EIO on ${this.#path}`);
        }
        done += n;
      }
    } catch (error) {
      throw wrapFsError(`readAt ${this.#path}`, error);
    }
    return buf;
  }

  writeAt(offset: number, data: Uint8Array): void {
    if (this.#closed) throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `handle closed: ${this.#path}`);
    if (offset < 0 || offset + data.length > this.#size) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `write out of bounds on ${this.#path}`);
    }
    let done = 0;
    try {
      while (done < data.length) {
        const n = writeSync(this.#fd, data, done, data.length - done, offset + done);
        if (n <= 0) {
          throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `short write / EIO on ${this.#path}`);
        }
        done += n;
      }
    } catch (error) {
      throw wrapFsError(`writeAt ${this.#path}`, error);
    }
  }

  fsync(): void {
    if (this.#closed) throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `handle closed: ${this.#path}`);
    try {
      fsyncSync(this.#fd);
    } catch (error) {
      throw wrapFsError(`fsync ${this.#path}`, error);
    }
  }

  size(): number {
    return this.#size;
  }

  close(): void {
    if (!this.#closed) {
      this.#closed = true;
      try {
        closeSync(this.#fd);
      } catch (error) {
        throw wrapFsError(`close ${this.#path}`, error);
      }
    }
  }
}

/**
 * Deterministic in-memory BlockStorageIO with separate durable (fsynced) and
 * volatile buffers, single-writer exclusive lock, write/fsync/close interceptors,
 * power-loss crash discarding un-fsynced bytes, bit-rot corruption, and EIO.
 */
export interface MemoryWriteInterceptor {
  (file: StorageFileName, offset: number, data: Uint8Array): Uint8Array | 'throw_eio';
}

export interface MemoryFsyncInterceptor {
  (file: StorageFileName): 'ok' | 'throw_eio';
}

export class MemoryBlockStorageIO implements BlockStorageIO {
  readonly #durable = new Map<StorageFileName, Uint8Array>();
  readonly #volatile = new Map<StorageFileName, Uint8Array>();
  readonly #eioReadFiles = new Set<StorageFileName>();
  readonly #eioWriteFiles = new Set<StorageFileName>();
  readonly #openHandleCounts = new Map<StorageFileName, number>();
  #writeInterceptor: MemoryWriteInterceptor | null = null;
  #fsyncInterceptor: MemoryFsyncInterceptor | null = null;
  #locked = false;
  #physicalSectorSizeBytes: number;
  runtimeCreateCalls = 0;
  writeCalls = 0;

  constructor(options?: { readonly physicalSectorSizeBytes?: number }) {
    this.#physicalSectorSizeBytes = options?.physicalSectorSizeBytes ?? 4096;
  }

  get totalOpenHandles(): number {
    let total = 0;
    for (const c of this.#openHandleCounts.values()) total += c;
    return total;
  }

  get isLocked(): boolean {
    return this.#locked;
  }

  detectPhysicalSectorSizeBytes(): number {
    if (!isValidSectorSize(this.#physicalSectorSizeBytes)) {
      throw new ClusterStorageError(
        'CLUSTER_STORAGE_CONFIG_INVALID',
        `invalid physicalSectorSizeBytes ${String(this.#physicalSectorSizeBytes)}`,
      );
    }
    return this.#physicalSectorSizeBytes;
  }

  setPhysicalSectorSizeBytes(bytes: number): void {
    this.#physicalSectorSizeBytes = bytes;
  }

  acquireExclusiveLock(): void {
    if (this.#locked) {
      throw new ClusterStorageError('CLUSTER_STORAGE_LOCKED', 'memory storage is already locked by an active writer');
    }
    this.#locked = true;
  }

  releaseExclusiveLock(): void {
    this.#locked = false;
  }

  exists(name: StorageFileName): boolean {
    return this.#volatile.has(name);
  }

  createPreallocated(name: StorageFileName, sizeBytes: number): BlockStorageHandle {
    if (this.#volatile.has(name)) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `exclusive create failed: ${name} already exists`);
    }
    this.runtimeCreateCalls += 1;
    this.#durable.set(name, new Uint8Array(sizeBytes));
    this.#volatile.set(name, new Uint8Array(sizeBytes));
    return this.#makeHandle(name);
  }

  openExisting(name: StorageFileName): BlockStorageHandle {
    if (!this.#volatile.has(name)) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `missing storage file ${name}`);
    }
    return this.#makeHandle(name);
  }

  syncDirectoryInitOnly(): void {
    // No-op in memory.
  }

  setWriteInterceptor(fn: MemoryWriteInterceptor | null): void {
    this.#writeInterceptor = fn;
  }

  setFsyncInterceptor(fn: MemoryFsyncInterceptor | null): void {
    this.#fsyncInterceptor = fn;
  }

  setReadEio(name: StorageFileName, enabled: boolean): void {
    if (enabled) this.#eioReadFiles.add(name);
    else this.#eioReadFiles.delete(name);
  }

  setWriteEio(name: StorageFileName, enabled: boolean): void {
    if (enabled) this.#eioWriteFiles.add(name);
    else this.#eioWriteFiles.delete(name);
  }

  /** Discard all un-fsynced writes across all files (simulating sudden power loss). */
  simulatePowerLoss(): void {
    for (const [name, d] of this.#durable.entries()) {
      this.#volatile.set(name, new Uint8Array(d));
    }
  }

  /** Overwrite durable + volatile bytes directly (simulating silent media bit-rot or test fault). */
  corruptBytes(name: StorageFileName, offset: number, patch: Uint8Array): void {
    const d = this.#durable.get(name);
    const v = this.#volatile.get(name);
    if (d === undefined || v === undefined) throw new Error(`unknown file ${name}`);
    d.set(patch, offset);
    v.set(patch, offset);
  }

  /** Replace an entire file's size/contents in memory (for size-mismatch corruption tests). */
  replaceFileForTest(name: StorageFileName, bytes: Uint8Array): void {
    this.#durable.set(name, new Uint8Array(bytes));
    this.#volatile.set(name, new Uint8Array(bytes));
  }

  removeFile(name: StorageFileName): void {
    this.#durable.delete(name);
    this.#volatile.delete(name);
  }

  readDurableBytes(name: StorageFileName): Uint8Array {
    const d = this.#durable.get(name);
    if (d === undefined) throw new Error(`unknown file ${name}`);
    return new Uint8Array(d);
  }

  #makeHandle(name: StorageFileName): BlockStorageHandle {
    const self = this;
    self.#openHandleCounts.set(name, (self.#openHandleCounts.get(name) ?? 0) + 1);
    let closed = false;
    return {
      readAt(offset: number, length: number): Uint8Array {
        if (closed) throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `handle closed: ${name}`);
        if (self.#eioReadFiles.has(name)) {
          throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `EIO reading ${name} at ${String(offset)}`);
        }
        const buf = self.#volatile.get(name);
        if (buf === undefined || offset < 0 || length < 0 || offset + length > buf.length) {
          throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `read out of bounds on ${name}`);
        }
        return new Uint8Array(buf.subarray(offset, offset + length));
      },
      writeAt(offset: number, data: Uint8Array): void {
        if (closed) throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `handle closed: ${name}`);
        self.writeCalls += 1;
        if (self.#eioWriteFiles.has(name)) {
          throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `EIO writing ${name} at ${String(offset)}`);
        }
        const buf = self.#volatile.get(name);
        if (buf === undefined || offset < 0 || offset + data.length > buf.length) {
          throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `write out of bounds on ${name}`);
        }
        let toWrite = data;
        if (self.#writeInterceptor !== null) {
          const res = self.#writeInterceptor(name, offset, data);
          if (res === 'throw_eio') {
            throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `injected write EIO on ${name}`);
          }
          toWrite = res;
        }
        buf.set(toWrite, offset);
      },
      fsync(): void {
        if (closed) throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `handle closed: ${name}`);
        if (self.#eioWriteFiles.has(name)) {
          throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `EIO fsyncing ${name}`);
        }
        if (self.#fsyncInterceptor !== null && self.#fsyncInterceptor(name) === 'throw_eio') {
          throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `injected fsync EIO on ${name}`);
        }
        const v = self.#volatile.get(name);
        if (v === undefined) throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `missing file ${name}`);
        self.#durable.set(name, new Uint8Array(v));
      },
      size(): number {
        const v = self.#volatile.get(name);
        return v === undefined ? 0 : v.length;
      },
      close(): void {
        if (!closed) {
          closed = true;
          const prev = self.#openHandleCounts.get(name) ?? 0;
          self.#openHandleCounts.set(name, Math.max(0, prev - 1));
        }
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Universal 2x2 Dual-Pair Authoritative Metadata File (R3 / B5 / I4)
// ---------------------------------------------------------------------------

interface ParsedMetaSlot<T> {
  readonly ok: true;
  readonly role: 0 | 1;
  readonly generation: number;
  readonly payload: T;
  readonly canonicalJson: string;
}

type SlotReadResult<T> = ParsedMetaSlot<T> | { readonly ok: false };

interface PendingMetaRepair {
  readonly offset: number;
  readonly expectedBytes: Uint8Array;
}

interface AnalyzedMetaCandidate<T> {
  readonly generation: number;
  readonly value: T;
  readonly pendingRepair: PendingMetaRepair | null;
}

function encodeMetaSlot<T>(
  magic: Uint8Array,
  alignmentBytes: number,
  role: 0 | 1,
  generation: number,
  payload: T,
): Uint8Array {
  assertSafeNonNegInt(generation, 'metadata generation');
  const payloadBytes = encoder.encode(JSON.stringify(payload));
  const maxPayload = alignmentBytes - META_HEADER_BYTES - SHA256_BYTES;
  if (payloadBytes.length > maxPayload) {
    throw new ClusterStorageError(
      'CLUSTER_STORAGE_CONFIG_INVALID',
      `metadata payload (${String(payloadBytes.length)}B) exceeds slot capacity (${String(maxPayload)}B)`,
    );
  }
  const slot = new Uint8Array(alignmentBytes);
  const view = new DataView(slot.buffer, slot.byteOffset, slot.byteLength);
  slot.set(magic, 0);
  view.setUint16(4, FORMAT_VERSION, true);
  view.setUint16(6, role, true);
  view.setBigUint64(8, BigInt(generation), true);
  view.setUint32(16, payloadBytes.length, true);
  // I4: CRC32C over payload + header fields [0..19] stored at [20..23], plus full-slot SHA-256.
  const crcInput = new Uint8Array(20 + payloadBytes.length);
  crcInput.set(slot.subarray(0, 20), 0);
  crcInput.set(payloadBytes, 20);
  view.setUint32(20, crc32c(crcInput), true);
  slot.set(payloadBytes, META_HEADER_BYTES);
  const digest = sha256Bytes(slot.subarray(0, alignmentBytes - SHA256_BYTES));
  slot.set(digest, alignmentBytes - SHA256_BYTES);
  return slot;
}

function decodeMetaSlot<T>(
  raw: Uint8Array,
  magic: Uint8Array,
  expectedRole: 0 | 1,
  validatePayload: (value: unknown) => T | null,
): SlotReadResult<T> {
  if (raw.length < META_HEADER_BYTES + SHA256_BYTES) return { ok: false };
  if (!equalBytes(raw.subarray(0, 4), magic)) return { ok: false };
  const expectedDigest = sha256Bytes(raw.subarray(0, raw.length - SHA256_BYTES));
  if (!equalBytes(raw.subarray(raw.length - SHA256_BYTES), expectedDigest)) return { ok: false };

  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const version = view.getUint16(4, true);
  const role = view.getUint16(6, true);
  if (version !== FORMAT_VERSION || role !== expectedRole) return { ok: false };

  const genBig = view.getBigUint64(8, true);
  if (genBig > BigInt(Number.MAX_SAFE_INTEGER)) return { ok: false };
  const generation = Number(genBig);

  const payloadLen = view.getUint32(16, true);
  const maxPayload = raw.length - META_HEADER_BYTES - SHA256_BYTES;
  if (payloadLen > maxPayload) return { ok: false };

  const storedCrc = view.getUint32(20, true);
  const payloadSlice = raw.subarray(META_HEADER_BYTES, META_HEADER_BYTES + payloadLen);
  const crcInput = new Uint8Array(20 + payloadLen);
  crcInput.set(raw.subarray(0, 20), 0);
  crcInput.set(payloadSlice, 20);
  if (crc32c(crcInput) !== storedCrc) return { ok: false };

  for (let i = META_HEADER_BYTES + payloadLen; i < raw.length - SHA256_BYTES; i += 1) {
    if (raw[i] !== 0) return { ok: false };
  }

  try {
    const jsonText = decoder.decode(payloadSlice);
    const parsed: unknown = JSON.parse(jsonText);
    const validated = validatePayload(parsed);
    if (validated === null) return { ok: false };
    return { ok: true, role: expectedRole, generation, payload: validated, canonicalJson: JSON.stringify(validated) };
  } catch {
    return { ok: false };
  }
}

class DualPairMetaFile<T> {
  readonly #name: StorageFileName;
  readonly #handle: BlockStorageHandle;
  readonly #magic: Uint8Array;
  readonly #alignment: number;
  #generation: number;
  #value: T;

  private constructor(
    name: StorageFileName,
    handle: BlockStorageHandle,
    magic: Uint8Array,
    alignment: number,
    generation: number,
    value: T,
  ) {
    this.#name = name;
    this.#handle = handle;
    this.#magic = magic;
    this.#alignment = alignment;
    this.#generation = generation;
    this.#value = value;
  }

  get generation(): number {
    return this.#generation;
  }

  get value(): T {
    return this.#value;
  }

  /**
   * Initialize 2x2 dual-pair with Pair B = gen 0 and Pair A = gen 1 so the
   * first runtime update (gen 2) has an intact baseline Pair A (ADR-019 R3).
   */
  static initialize<T>(
    name: StorageFileName,
    handle: BlockStorageHandle,
    magic: Uint8Array,
    alignment: number,
    initialValue: T,
  ): DualPairMetaFile<T> {
    const b0 = encodeMetaSlot(magic, alignment, 0, 0, initialValue);
    const b1 = encodeMetaSlot(magic, alignment, 1, 0, initialValue);
    const a0 = encodeMetaSlot(magic, alignment, 0, 1, initialValue);
    const a1 = encodeMetaSlot(magic, alignment, 1, 1, initialValue);
    handle.writeAt(2 * alignment, b0);
    handle.writeAt(3 * alignment, b1);
    handle.writeAt(0, a0);
    handle.writeAt(alignment, a1);
    handle.fsync();
    return new DualPairMetaFile(name, handle, magic, alignment, 1, initialValue);
  }

  /**
   * Phase 1 (100% READ-ONLY — B5): analyze all 4 slots and determine the
   * authoritative candidate plus any deferred repair bytes without writing a
   * single byte to disk!
   */
  static analyzeCandidate<T>(
    name: StorageFileName,
    handle: BlockStorageHandle,
    magic: Uint8Array,
    alignment: number,
    validate: (value: unknown) => T | null,
  ): AnalyzedMetaCandidate<T> {
    if (handle.size() !== 4 * alignment) {
      throw new ClusterStorageError(
        'CLUSTER_CORRUPT_STORAGE',
        `${name} size ${String(handle.size())} does not match 4 * alignment (${String(4 * alignment)})`,
      );
    }
    const a0 = decodeMetaSlot(handle.readAt(0, alignment), magic, 0, validate);
    const a1 = decodeMetaSlot(handle.readAt(alignment, alignment), magic, 1, validate);
    const b0 = decodeMetaSlot(handle.readAt(2 * alignment, alignment), magic, 0, validate);
    const b1 = decodeMetaSlot(handle.readAt(3 * alignment, alignment), magic, 1, validate);

    const aIntact = a0.ok && a1.ok && a0.generation === a1.generation && a0.canonicalJson === a1.canonicalJson;
    const bIntact = b0.ok && b1.ok && b0.generation === b1.generation && b0.canonicalJson === b1.canonicalJson;

    if (aIntact && bIntact) {
      if (Math.abs(a0.generation - b0.generation) !== 1) {
        throw new ClusterStorageError(
          'CLUSTER_CORRUPT_STORAGE',
          `${name} invalid generation gap between intact pairs (${String(a0.generation)} vs ${String(b0.generation)})`,
        );
      }
      const winner = a0.generation > b0.generation ? a0 : b0;
      return { generation: winner.generation, value: winner.payload, pendingRepair: null };
    }

    if (!aIntact && !bIntact) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `${name} both metadata pairs are damaged`);
    }

    const intactPair = aIntact ? (a0 as ParsedMetaSlot<T>) : (b0 as ParsedMetaSlot<T>);
    const targetOffset = aIntact ? 2 * alignment : 0;
    const x0 = aIntact ? b0 : a0;
    const x1 = aIntact ? b1 : a1;
    const gPrev = intactPair.generation;
    const gNext = gPrev + 1;
    const gOld = gPrev - 1;

    if (gPrev < 1) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `${name} intact pair has generation < 1 (${String(gPrev)})`);
    }

    // Case 2a: Step 1 torn (X0=corrupt, X1=gOld) -> gNext provably never acknowledged -> recover gPrev.
    if (!x0.ok && x1.ok && x1.generation === gOld) {
      const expectedBytes = encodeMetaSlot(magic, alignment, 0, x1.generation, x1.payload);
      return {
        generation: gPrev,
        value: intactPair.payload,
        pendingRepair: { offset: targetOffset, expectedBytes },
      };
    }

    // Case 2b: Step 2 interrupted/torn (X0=gNext, X1=gOld or X1=corrupt) -> roll forward to gNext.
    if (x0.ok && x0.generation === gNext && (!x1.ok || x1.generation === gOld)) {
      const expectedBytes = encodeMetaSlot(magic, alignment, 1, gNext, x0.payload);
      return {
        generation: gNext,
        value: x0.payload,
        pendingRepair: { offset: targetOffset + alignment, expectedBytes },
      };
    }

    // Case 2c (X0=corrupt, X1=gNext: post-ack media corruption), older-pair corruption, or mismatch -> FAIL-STOP!
    throw new ClusterStorageError(
      'CLUSTER_CORRUPT_STORAGE',
      `${name} unrecoverable metadata corruption (intact gen=${String(gPrev)}, x0=${x0.ok ? String(x0.generation) : 'corrupt'}, x1=${x1.ok ? String(x1.generation) : 'corrupt'})`,
    );
  }

  /**
   * Phase 3 (B5): commit any deferred repair ONLY AFTER all global & cross-file
   * checks have passed, then read back and verify exact full-slot byte equality!
   */
  static commitCandidate<T>(
    name: StorageFileName,
    handle: BlockStorageHandle,
    magic: Uint8Array,
    alignment: number,
    candidate: AnalyzedMetaCandidate<T>,
  ): { readonly meta: DualPairMetaFile<T>; readonly repaired: boolean } {
    if (candidate.pendingRepair !== null) {
      const { offset, expectedBytes } = candidate.pendingRepair;
      handle.writeAt(offset, expectedBytes);
      handle.fsync();
      const readBack = handle.readAt(offset, alignment);
      if (!equalBytes(readBack, expectedBytes)) {
        throw new ClusterStorageError(
          'CLUSTER_CORRUPT_STORAGE',
          `${name} full-byte read-back verification failed after repair`,
        );
      }
      return {
        meta: new DualPairMetaFile(name, handle, magic, alignment, candidate.generation, candidate.value),
        repaired: true,
      };
    }
    return {
      meta: new DualPairMetaFile(name, handle, magic, alignment, candidate.generation, candidate.value),
      repaired: false,
    };
  }

  /** Pre-encode both slots before touching disk so encoding errors never cause partial writes (I3). */
  write(nextValue: T): number {
    const nextGen = this.#generation + 1;
    assertSafeNonNegInt(nextGen, `${this.#name} generation`);
    const targetOffset = nextGen % 2 === 1 ? 0 : 2 * this.#alignment;
    const slot0 = encodeMetaSlot(this.#magic, this.#alignment, 0, nextGen, nextValue);
    const slot1 = encodeMetaSlot(this.#magic, this.#alignment, 1, nextGen, nextValue);
    this.#handle.writeAt(targetOffset, slot0);
    this.#handle.fsync();
    this.#handle.writeAt(targetOffset + this.#alignment, slot1);
    this.#handle.fsync();
    this.#generation = nextGen;
    this.#value = nextValue;
    return nextGen;
  }

  close(): void {
    this.#handle.close();
  }
}

// ---------------------------------------------------------------------------
// Fail-Closed Payload Validators (Shared Across Write & Read Paths — I3)
// ---------------------------------------------------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonNegSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function isHex64(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{64}$/u.test(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string' && x.length > 0);
}

function validateConfigObj(v: unknown): StorageClusterConfig | null {
  if (!isPlainObject(v)) return null;
  if (!isStringArray(v.voters) || v.voters.length === 0 || !isStringArray(v.learners)) return null;
  if (v.oldVoters !== null && (!isStringArray(v.oldVoters) || v.oldVoters.length === 0)) return null;
  return {
    voters: [...v.voters],
    oldVoters: v.oldVoters === null ? null : [...v.oldVoters],
    learners: [...v.learners],
  };
}

function validateIdentityPayload(v: unknown): NodeIdentityRecord | null {
  if (!isPlainObject(v)) return null;
  if (
    v.formatVersion !== FORMAT_VERSION
    || typeof v.clusterId !== 'string' || v.clusterId.length === 0
    || typeof v.nodeId !== 'string' || v.nodeId.length === 0
    || typeof v.allowVoting !== 'boolean'
    || !isPowerOfTwoAtLeast4096(v.alignmentBytes as number)
    || !isValidSectorSize(v.physicalSectorSizeBytes as number)
    || (v.physicalSectorSizeBytes as number) > (v.alignmentBytes as number)
    || !isNonNegSafeInt(v.walCapacityBytes) || v.walCapacityBytes < (v.alignmentBytes as number) * 2
    || v.walCapacityBytes % (v.alignmentBytes as number) !== 0
    || !isNonNegSafeInt(v.snapshotCapacityBytes) || v.snapshotCapacityBytes < (v.alignmentBytes as number)
    || v.snapshotCapacityBytes % (v.alignmentBytes as number) !== 0
    || v.initComplete !== true
  ) {
    return null;
  }
  return {
    formatVersion: v.formatVersion,
    clusterId: v.clusterId,
    nodeId: v.nodeId,
    allowVoting: v.allowVoting,
    alignmentBytes: v.alignmentBytes as number,
    physicalSectorSizeBytes: v.physicalSectorSizeBytes as number,
    walCapacityBytes: v.walCapacityBytes,
    snapshotCapacityBytes: v.snapshotCapacityBytes,
    initComplete: true,
  };
}

function validateHardStatePayload(v: unknown): StorageHardState | null {
  if (!isPlainObject(v)) return null;
  if (!isNonNegSafeInt(v.currentTerm)) return null;
  if (v.votedFor !== null && (typeof v.votedFor !== 'string' || v.votedFor.length === 0)) return null;
  return { currentTerm: v.currentTerm, votedFor: v.votedFor };
}

function validateWalMetaPayload(v: unknown): StorageWalMeta | null {
  if (!isPlainObject(v)) return null;
  if (
    (v.activeWalSlot !== 0 && v.activeWalSlot !== 1)
    || !isNonNegSafeInt(v.walEpoch) || v.walEpoch < 1
    || !isNonNegSafeInt(v.truncationGen)
    || !isNonNegSafeInt(v.baseIndex)
    || !isNonNegSafeInt(v.baseTerm)
    || !isNonNegSafeInt(v.sealedLastIndex)
    || !isNonNegSafeInt(v.sealedEndOffset)
    || !isHex64(v.sealedTailHash)
    || !isNonNegSafeInt(v.lastKnownTerm)
    || !isNonNegSafeInt(v.maxHardStateTerm)
    || !isNonNegSafeInt(v.maxHardStateGen) || v.maxHardStateGen < 1
  ) {
    return null;
  }
  if (v.sealedLastIndex < v.baseIndex) return null;
  return {
    activeWalSlot: v.activeWalSlot,
    walEpoch: v.walEpoch,
    truncationGen: v.truncationGen,
    baseIndex: v.baseIndex,
    baseTerm: v.baseTerm,
    sealedLastIndex: v.sealedLastIndex,
    sealedEndOffset: v.sealedEndOffset,
    sealedTailHash: v.sealedTailHash,
    lastKnownTerm: v.lastKnownTerm,
    maxHardStateTerm: v.maxHardStateTerm,
    maxHardStateGen: v.maxHardStateGen,
  };
}

function validateSnapshotMetaPayload(v: unknown): StorageSnapshotMeta | null {
  if (!isPlainObject(v)) return null;
  const cfg = validateConfigObj(v.lastIncludedConfig);
  if (
    (v.activeSnapshotSlot !== 0 && v.activeSnapshotSlot !== 1)
    || !isNonNegSafeInt(v.lastIncludedIndex)
    || !isNonNegSafeInt(v.lastIncludedTerm)
    || cfg === null
    || !isHex64(v.lastEventHash)
    || !isNonNegSafeInt(v.leaseClockMs)
    || !isNonNegSafeInt(v.currentDedupEpoch)
    || !isNonNegSafeInt(v.totalBytes)
    || !isHex64(v.payloadSha256)
    || !isNonNegSafeInt(v.maxHardStateTerm)
    || !isNonNegSafeInt(v.maxHardStateGen) || v.maxHardStateGen < 1
  ) {
    return null;
  }
  return {
    activeSnapshotSlot: v.activeSnapshotSlot,
    lastIncludedIndex: v.lastIncludedIndex,
    lastIncludedTerm: v.lastIncludedTerm,
    lastIncludedConfig: cfg,
    lastEventHash: v.lastEventHash,
    leaseClockMs: v.leaseClockMs,
    currentDedupEpoch: v.currentDedupEpoch,
    totalBytes: v.totalBytes,
    payloadSha256: v.payloadSha256,
    maxHardStateTerm: v.maxHardStateTerm,
    maxHardStateGen: v.maxHardStateGen,
  };
}

// ---------------------------------------------------------------------------
// Block-Aligned WAL Record Codec (B6 / CE-5 / I3 / I4)
// ---------------------------------------------------------------------------

function encodeEntryPayload(entry: StorageLogEntry): { kindCode: number; body: Uint8Array } {
  assertSafeNonNegInt(entry.index, 'entry.index');
  assertSafeNonNegInt(entry.term, 'entry.term');
  if (entry.kind === 'noop') return { kindCode: 2, body: new Uint8Array(0) };
  if (entry.kind === 'config') {
    const validated = validateConfigObj(entry.config);
    if (validated === null) {
      throw new ClusterStorageError('CLUSTER_STORAGE_CONFIG_INVALID', 'invalid cluster config in log entry');
    }
    return { kindCode: 3, body: encoder.encode(JSON.stringify(validated)) };
  }
  if (typeof entry.opId !== 'string' || entry.opId.length === 0) {
    throw new ClusterStorageError('CLUSTER_STORAGE_CONFIG_INVALID', 'command entry opId must be non-empty');
  }
  const opBytes = encoder.encode(entry.opId);
  const body = new Uint8Array(4 + opBytes.length + entry.payload.length);
  new DataView(body.buffer).setUint32(0, opBytes.length, true);
  body.set(opBytes, 4);
  body.set(entry.payload, 4 + opBytes.length);
  return { kindCode: 1, body };
}

function decodeEntryPayload(index: number, term: number, kindCode: number, body: Uint8Array): StorageLogEntry | null {
  if (kindCode === 2) {
    return body.length === 0 ? { index, term, kind: 'noop' } : null;
  }
  if (kindCode === 3) {
    try {
      const cfg = validateConfigObj(JSON.parse(decoder.decode(body)));
      return cfg === null ? null : { index, term, kind: 'config', config: cfg };
    } catch {
      return null;
    }
  }
  if (kindCode === 1) {
    if (body.length < 4) return null;
    const opLen = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, true);
    if (4 + opLen > body.length) return null;
    try {
      const opId = decoder.decode(body.subarray(4, 4 + opLen));
      if (opId.length === 0) return null;
      const payload = new Uint8Array(body.subarray(4 + opLen));
      return { index, term, kind: 'command', opId, payload };
    } catch {
      return null;
    }
  }
  return null;
}

function encodeWalRecord(
  alignmentBytes: number,
  walEpoch: number,
  truncationGen: number,
  prevRecordHashHex: string,
  entry: StorageLogEntry,
): { readonly block: Uint8Array; readonly recordHashHex: string } {
  const { kindCode, body } = encodeEntryPayload(entry);
  const totalLen = alignUp(WAL_REC_HEADER_BYTES + body.length + SHA256_BYTES, alignmentBytes);
  const block = new Uint8Array(totalLen);
  const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
  block.set(MAGIC_WAL_REC, 0);
  view.setUint16(4, FORMAT_VERSION, true);
  view.setUint16(6, kindCode, true);
  view.setBigUint64(8, BigInt(walEpoch), true);
  view.setBigUint64(16, BigInt(truncationGen), true);
  view.setBigUint64(24, BigInt(entry.index), true);
  view.setBigUint64(32, BigInt(entry.term), true);
  view.setUint32(40, body.length, true);
  block.set(hexToBytes(prevRecordHashHex), 48);
  block.set(body, WAL_REC_HEADER_BYTES);
  // I4: CRC32C over header[0..43] + prevHash[48..79] + body stored at [44..47], plus full-block SHA-256.
  const crcBuf = new Uint8Array(44 + 32 + body.length);
  crcBuf.set(block.subarray(0, 44), 0);
  crcBuf.set(block.subarray(48, 80), 44);
  crcBuf.set(body, 76);
  view.setUint32(44, crc32c(crcBuf), true);
  const digest = sha256Bytes(block.subarray(0, totalLen - SHA256_BYTES));
  block.set(digest, totalLen - SHA256_BYTES);
  return { block, recordHashHex: bytesToHex(digest) };
}

interface WalEntryAnchor {
  readonly index: number;
  readonly term: number;
  readonly endOffset: number;
  readonly recordHashHex: string;
}

function scanSealedWalRegion(
  handle: BlockStorageHandle,
  alignmentBytes: number,
  meta: StorageWalMeta,
): { readonly entries: StorageLogEntry[]; readonly anchors: WalEntryAnchor[] } {
  if (meta.sealedEndOffset % alignmentBytes !== 0 || meta.sealedEndOffset > handle.size()) {
    throw new ClusterStorageError(
      'CLUSTER_CORRUPT_STORAGE',
      `wal-meta sealedEndOffset (${String(meta.sealedEndOffset)}) unaligned or exceeds WAL capacity (${String(handle.size())})`,
    );
  }
  const baseAnchorHash = walBaseHash(meta.baseIndex, meta.baseTerm);
  if (meta.sealedEndOffset === 0) {
    if (meta.sealedLastIndex !== meta.baseIndex || meta.sealedTailHash !== baseAnchorHash) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', 'empty sealed WAL contradicts wal-meta index/hash');
    }
    return { entries: [], anchors: [] };
  }

  const sealedBytes = handle.readAt(0, meta.sealedEndOffset);
  const entries: StorageLogEntry[] = [];
  const anchors: WalEntryAnchor[] = [];
  let offset = 0;
  let expectedIndex = meta.baseIndex + 1;
  let prevHashHex = baseAnchorHash;
  let prevTruncGen = 0;

  while (offset < meta.sealedEndOffset) {
    if (offset + alignmentBytes > meta.sealedEndOffset) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `truncated WAL header inside sealed region at ${String(offset)}`);
    }
    const hdr = sealedBytes.subarray(offset, offset + WAL_REC_HEADER_BYTES);
    if (!equalBytes(hdr.subarray(0, 4), MAGIC_WAL_REC)) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `corrupt WAL magic inside sealed region at ${String(offset)}`);
    }
    const view = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
    const version = view.getUint16(4, true);
    const kindCode = view.getUint16(6, true);
    if (version !== FORMAT_VERSION) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `unsupported WAL record version ${String(version)} at ${String(offset)}`);
    }
    // I3: verify uint64 values fit in JS safe integer range before Number() conversion.
    const recEpoch = readSafeUint64(view, 8, 'walEpoch');
    const recTruncGen = readSafeUint64(view, 16, 'truncationGen');
    const recIndex = readSafeUint64(view, 24, 'recordIndex');
    const recTerm = readSafeUint64(view, 32, 'recordTerm');
    const bodyLen = view.getUint32(40, true);
    const storedCrc = view.getUint32(44, true);
    const recPrevHashHex = bytesToHex(hdr.subarray(48, 80));

    const totalLen = alignUp(WAL_REC_HEADER_BYTES + bodyLen + SHA256_BYTES, alignmentBytes);
    if (offset + totalLen > meta.sealedEndOffset) {
      throw new ClusterStorageError(
        'CLUSTER_CORRUPT_STORAGE',
        `WAL record at ${String(offset)} extends past sealedEndOffset (${String(meta.sealedEndOffset)})`,
      );
    }

    const recBytes = sealedBytes.subarray(offset, offset + totalLen);
    const computedHash = sha256Bytes(recBytes.subarray(0, totalLen - SHA256_BYTES));
    const storedHash = recBytes.subarray(totalLen - SHA256_BYTES);
    if (!equalBytes(computedHash, storedHash)) {
      throw new ClusterStorageError(
        'CLUSTER_CORRUPT_STORAGE',
        `WAL checksum mismatch inside sealed region at offset ${String(offset)} (index ${String(recIndex)})`,
      );
    }
    const bodySlice = recBytes.subarray(WAL_REC_HEADER_BYTES, WAL_REC_HEADER_BYTES + bodyLen);
    const crcBuf = new Uint8Array(44 + 32 + bodyLen);
    crcBuf.set(recBytes.subarray(0, 44), 0);
    crcBuf.set(recBytes.subarray(48, 80), 44);
    crcBuf.set(bodySlice, 76);
    if (crc32c(crcBuf) !== storedCrc) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `WAL CRC32C mismatch at offset ${String(offset)}`);
    }
    for (let p = WAL_REC_HEADER_BYTES + bodyLen; p < totalLen - SHA256_BYTES; p += 1) {
      if (recBytes[p] !== 0) {
        throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `non-zero WAL padding at offset ${String(offset)}`);
      }
    }

    if (recEpoch !== meta.walEpoch) {
      throw new ClusterStorageError(
        'CLUSTER_CORRUPT_STORAGE',
        `WAL epoch mismatch at ${String(offset)}: got ${String(recEpoch)}, expected ${String(meta.walEpoch)}`,
      );
    }
    if (recTruncGen < prevTruncGen || recTruncGen > meta.truncationGen) {
      throw new ClusterStorageError(
        'CLUSTER_CORRUPT_STORAGE',
        `WAL truncationGen anomaly at ${String(offset)}: ${String(recTruncGen)}`,
      );
    }
    if (recIndex !== expectedIndex) {
      throw new ClusterStorageError(
        'CLUSTER_CORRUPT_STORAGE',
        `WAL index discontinuity at ${String(offset)}: got ${String(recIndex)}, expected ${String(expectedIndex)}`,
      );
    }
    if (recPrevHashHex !== prevHashHex) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `WAL prevRecordHash chain broken at index ${String(recIndex)}`);
    }

    const entry = decodeEntryPayload(recIndex, recTerm, kindCode, bodySlice);
    if (entry === null) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `corrupt WAL entry payload at index ${String(recIndex)}`);
    }

    const recHashHex = bytesToHex(computedHash);
    entries.push(entry);
    anchors.push({ index: recIndex, term: recTerm, endOffset: offset + totalLen, recordHashHex: recHashHex });
    offset += totalLen;
    expectedIndex += 1;
    prevHashHex = recHashHex;
    prevTruncGen = recTruncGen;
  }

  const lastAnchor = anchors[anchors.length - 1];
  if (lastAnchor === undefined || lastAnchor.index !== meta.sealedLastIndex || lastAnchor.recordHashHex !== meta.sealedTailHash) {
    throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', 'WAL sealed tail mismatch against wal-meta');
  }
  return { entries, anchors };
}

/** Scan remaining unsealed region [sealedEndOffset, walSize) in chunks for any non-zero bytes (I6). */
function detectUnsealedTailBytes(handle: BlockStorageHandle, sealedEndOffset: number, alignmentBytes: number): boolean {
  const totalSize = handle.size();
  const step = Math.max(alignmentBytes, 65_536);
  for (let pos = sealedEndOffset; pos < totalSize; pos += step) {
    const len = Math.min(step, totalSize - pos);
    const slice = handle.readAt(pos, len);
    for (let i = 0; i < slice.length; i += 1) {
      if (slice[i] !== 0) return true;
    }
  }
  return false;
}

function closeHandlesAggregated(handles: readonly BlockStorageHandle[]): Error | null {
  const errors: Error[] = [];
  for (const h of handles) {
    try {
      h.close();
    } catch (error) {
      errors.push(error instanceof Error ? error : new Error(String(error)));
    }
  }
  if (errors.length === 0) return null;
  if (errors.length === 1) return errors[0]!;
  return new AggregateError(errors, `failed to close ${String(errors.length)} storage handles`);
}

// ---------------------------------------------------------------------------
// RaftStorage Main Class
// ---------------------------------------------------------------------------

export class RaftStorage {
  readonly #io: BlockStorageIO;
  readonly #identity: NodeIdentityRecord;
  readonly #hardStateMeta: DualPairMetaFile<StorageHardState>;
  readonly #walMeta: DualPairMetaFile<StorageWalMeta>;
  readonly #snapshotMeta: DualPairMetaFile<StorageSnapshotMeta>;
  readonly #walHandles: readonly [BlockStorageHandle, BlockStorageHandle];
  readonly #snapshotHandles: readonly [BlockStorageHandle, BlockStorageHandle];
  readonly #anchors: WalEntryAnchor[];
  #entries: StorageLogEntry[];
  #stagedSnapshotSlot: 0 | 1 | null = null;
  #stagedTransferId: string | null = null;
  #stagedExpectedOffset = 0;
  #closed = false;
  #faulted: Error | null = null;

  private constructor(
    io: BlockStorageIO,
    identity: NodeIdentityRecord,
    hardStateMeta: DualPairMetaFile<StorageHardState>,
    walMeta: DualPairMetaFile<StorageWalMeta>,
    snapshotMeta: DualPairMetaFile<StorageSnapshotMeta>,
    walHandles: readonly [BlockStorageHandle, BlockStorageHandle],
    snapshotHandles: readonly [BlockStorageHandle, BlockStorageHandle],
    entries: StorageLogEntry[],
    anchors: WalEntryAnchor[],
  ) {
    this.#io = io;
    this.#identity = identity;
    this.#hardStateMeta = hardStateMeta;
    this.#walMeta = walMeta;
    this.#snapshotMeta = snapshotMeta;
    this.#walHandles = walHandles;
    this.#snapshotHandles = snapshotHandles;
    this.#entries = entries;
    this.#anchors = anchors;
  }

  /**
   * One-time preallocated cluster storage initialization (ADR-019 §6.1 / §6.4 / B6 / I1 / I2).
   * Preallocates all 7 data/meta files and initializes all three 2x2 metadata
   * pairs FIRST, then writes `node-identity.bin` (`initComplete: true`) LAST!
   */
  static initialize(io: BlockStorageIO, options: InitStorageOptions): RaftStorage {
    const alignmentBytes = options.alignmentBytes ?? DEFAULT_ALIGNMENT;
    const walCapacityBytes = options.walCapacityBytes ?? DEFAULT_WAL_CAPACITY;
    const snapshotCapacityBytes = options.snapshotCapacityBytes ?? DEFAULT_SNAPSHOT_CAPACITY;
    const allowVoting = options.allowVoting ?? true;

    if (!isPowerOfTwoAtLeast4096(alignmentBytes)) {
      throw new ClusterStorageError('CLUSTER_STORAGE_CONFIG_INVALID', `alignmentBytes must be a power of 2 >= 4096, got ${String(alignmentBytes)}`);
    }
    const detectedSector = io.detectPhysicalSectorSizeBytes();
    const declaredSector = options.physicalSectorSizeBytes;
    if (declaredSector !== undefined && !isValidSectorSize(declaredSector)) {
      throw new ClusterStorageError('CLUSTER_STORAGE_CONFIG_INVALID', `invalid physicalSectorSizeBytes ${String(declaredSector)}`);
    }
    const effectiveSector = declaredSector === undefined ? detectedSector : Math.max(detectedSector, declaredSector);
    // ADR-019 I5 / B6: underlying physical sector size must not exceed alignmentBytes.
    if (effectiveSector > alignmentBytes) {
      throw new ClusterStorageError(
        'CLUSTER_STORAGE_CONFIG_INVALID',
        `physicalSectorSizeBytes (${String(effectiveSector)}) exceeds alignmentBytes (${String(alignmentBytes)})`,
      );
    }
    if (!isNonNegSafeInt(walCapacityBytes) || walCapacityBytes < alignmentBytes * 2 || walCapacityBytes % alignmentBytes !== 0) {
      throw new ClusterStorageError('CLUSTER_STORAGE_CONFIG_INVALID', 'walCapacityBytes must be a positive multiple of alignmentBytes (>= 2 blocks)');
    }
    if (!isNonNegSafeInt(snapshotCapacityBytes) || snapshotCapacityBytes < alignmentBytes || snapshotCapacityBytes % alignmentBytes !== 0) {
      throw new ClusterStorageError('CLUSTER_STORAGE_CONFIG_INVALID', 'snapshotCapacityBytes must be a positive multiple of alignmentBytes');
    }
    if (typeof options.clusterId !== 'string' || options.clusterId.length === 0 || typeof options.nodeId !== 'string' || options.nodeId.length === 0) {
      throw new ClusterStorageError('CLUSTER_STORAGE_CONFIG_INVALID', 'clusterId and nodeId must be non-empty');
    }
    const validatedInitCfg = validateConfigObj(options.initialConfig);
    if (validatedInitCfg === null) {
      throw new ClusterStorageError('CLUSTER_STORAGE_CONFIG_INVALID', 'invalid initialConfig');
    }

    io.acquireExclusiveLock();
    const openedHandles: BlockStorageHandle[] = [];
    try {
      for (const file of STORAGE_FILE_NAMES) {
        if (io.exists(file)) {
          throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `cannot initialize: ${file} already exists`);
        }
      }

      const openTracked = (name: StorageFileName, size: number): BlockStorageHandle => {
        const h = io.createPreallocated(name, size);
        openedHandles.push(h);
        return h;
      };

      // B6: create all 7 data/meta files and initialize 2x2 meta pairs BEFORE node-identity.bin!
      const hsHandle = openTracked('hardstate.bin', 4 * alignmentBytes);
      const wmHandle = openTracked('wal-meta.bin', 4 * alignmentBytes);
      const smHandle = openTracked('snapshot-meta.bin', 4 * alignmentBytes);
      const walA = openTracked('wal-a.bin', walCapacityBytes);
      const walB = openTracked('wal-b.bin', walCapacityBytes);
      const snapA = openTracked('snapshot-a.bin', snapshotCapacityBytes);
      const snapB = openTracked('snapshot-b.bin', snapshotCapacityBytes);

      const hsMeta = DualPairMetaFile.initialize<StorageHardState>(
        'hardstate.bin',
        hsHandle,
        MAGIC_HARDSTATE,
        alignmentBytes,
        { currentTerm: 0, votedFor: null },
      );
      const wmMeta = DualPairMetaFile.initialize<StorageWalMeta>(
        'wal-meta.bin',
        wmHandle,
        MAGIC_WAL_META,
        alignmentBytes,
        {
          activeWalSlot: 0,
          walEpoch: 1,
          truncationGen: 0,
          baseIndex: 0,
          baseTerm: 0,
          sealedLastIndex: 0,
          sealedEndOffset: 0,
          sealedTailHash: walBaseHash(0, 0),
          lastKnownTerm: 0,
          maxHardStateTerm: 0,
          maxHardStateGen: hsMeta.generation,
        },
      );
      const smMeta = DualPairMetaFile.initialize<StorageSnapshotMeta>(
        'snapshot-meta.bin',
        smHandle,
        MAGIC_SNAP_META,
        alignmentBytes,
        {
          activeSnapshotSlot: 0,
          lastIncludedIndex: 0,
          lastIncludedTerm: 0,
          lastIncludedConfig: validatedInitCfg,
          lastEventHash: ZERO_HASH_HEX,
          leaseClockMs: 0,
          currentDedupEpoch: 1,
          totalBytes: 0,
          payloadSha256: ZERO_HASH_HEX,
          maxHardStateTerm: 0,
          maxHardStateGen: hsMeta.generation,
        },
      );

      // Write node-identity.bin (initComplete: true) LAST as the initialization completion credential (B6).
      const identity: NodeIdentityRecord = {
        formatVersion: FORMAT_VERSION,
        clusterId: options.clusterId,
        nodeId: options.nodeId,
        allowVoting,
        alignmentBytes,
        physicalSectorSizeBytes: effectiveSector,
        walCapacityBytes,
        snapshotCapacityBytes,
        initComplete: true,
      };
      const idHandle = openTracked('node-identity.bin', alignmentBytes);
      const idSlot = encodeMetaSlot(MAGIC_IDENTITY, alignmentBytes, 0, 1, identity);
      idHandle.writeAt(0, idSlot);
      idHandle.fsync();
      idHandle.close();
      openedHandles.pop();

      io.syncDirectoryInitOnly();
      return new RaftStorage(io, identity, hsMeta, wmMeta, smMeta, [walA, walB], [snapA, snapB], [], []);
    } catch (error) {
      closeHandlesAggregated(openedHandles);
      io.releaseExclusiveLock();
      throw error;
    }
  }

  /**
   * Open existing preallocated storage using strict 3-phase recovery (B1–B6, I1–I5):
   *   Phase 1: Read-only 2x2 candidate analysis (ZERO disk writes).
   *   Phase 2: Global integrity, cross-file HardState term/gen evidence, WAL scan,
   *            snapshot SHA-256, and mandatory R4 persistedLastApplied barrier.
   *   Phase 3: Commit repairs with full-byte read-back verification and finish
   *            any interrupted Phase A -> Phase B snapshot/WAL switch.
   */
  static open(
    io: BlockStorageIO,
    options: OpenStorageOptions,
  ): { readonly storage: RaftStorage; readonly recovery: StorageRecoveryResult } {
    assertSafeNonNegInt(options.persistedLastApplied, 'persistedLastApplied');
    if (options.physicalSectorSizeBytes !== undefined && !isValidSectorSize(options.physicalSectorSizeBytes)) {
      throw new ClusterStorageError(
        'CLUSTER_STORAGE_CONFIG_INVALID',
        `invalid physicalSectorSizeBytes ${String(options.physicalSectorSizeBytes)}`,
      );
    }

    io.acquireExclusiveLock();
    const openedHandles: BlockStorageHandle[] = [];
    try {
      for (const file of STORAGE_FILE_NAMES) {
        if (!io.exists(file)) {
          throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `missing required preallocated file ${file}`);
        }
      }

      const openTracked = (name: StorageFileName): BlockStorageHandle => {
        const h = io.openExisting(name);
        openedHandles.push(h);
        return h;
      };

      const idHandle = openTracked('node-identity.bin');
      let identity: NodeIdentityRecord;
      const idSize = idHandle.size();
      if (!isPowerOfTwoAtLeast4096(idSize)) {
        throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `invalid node-identity.bin size ${String(idSize)}`);
      }
      const parsedId = decodeMetaSlot(idHandle.readAt(0, idSize), MAGIC_IDENTITY, 0, validateIdentityPayload);
      if (!parsedId.ok || parsedId.payload.alignmentBytes !== idSize) {
        throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', 'node-identity.bin checksum, alignment, or initComplete invalid');
      }
      identity = parsedId.payload;
      idHandle.close();
      openedHandles.pop();

      // B6: expected identity check fail-closed.
      if (options.expectedIdentity !== undefined) {
        const exp = options.expectedIdentity;
        if (
          exp.clusterId !== identity.clusterId
          || exp.nodeId !== identity.nodeId
          || (exp.allowVoting !== undefined && exp.allowVoting !== identity.allowVoting)
        ) {
          throw new ClusterStorageError(
            'CLUSTER_CORRUPT_STORAGE',
            `node-identity mismatch: expected (${exp.clusterId}/${exp.nodeId}), found (${identity.clusterId}/${identity.nodeId})`,
          );
        }
      }

      // I5 / B6: verify detected & declared physical sector sizes against storage alignmentBytes.
      const detectedSector = io.detectPhysicalSectorSizeBytes();
      const effectiveSector = options.physicalSectorSizeBytes === undefined
        ? detectedSector
        : Math.max(detectedSector, options.physicalSectorSizeBytes);
      if (effectiveSector > identity.alignmentBytes) {
        throw new ClusterStorageError(
          'CLUSTER_STORAGE_CONFIG_INVALID',
          `physicalSectorSizeBytes (${String(effectiveSector)}) exceeds storage alignmentBytes (${String(identity.alignmentBytes)})`,
        );
      }

      const hsHandle = openTracked('hardstate.bin');
      const wmHandle = openTracked('wal-meta.bin');
      const smHandle = openTracked('snapshot-meta.bin');
      const walA = openTracked('wal-a.bin');
      const walB = openTracked('wal-b.bin');
      const snapA = openTracked('snapshot-a.bin');
      const snapB = openTracked('snapshot-b.bin');

      if (walA.size() !== identity.walCapacityBytes || walB.size() !== identity.walCapacityBytes) {
        throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', 'WAL preallocated size mismatch');
      }
      if (snapA.size() !== identity.snapshotCapacityBytes || snapB.size() !== identity.snapshotCapacityBytes) {
        throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', 'Snapshot preallocated size mismatch');
      }

      // ---- PHASE 1: Read-only 2x2 candidate analysis (ZERO disk writes — B5!) ----
      const hsCand = DualPairMetaFile.analyzeCandidate('hardstate.bin', hsHandle, MAGIC_HARDSTATE, identity.alignmentBytes, validateHardStatePayload);
      const wmCand = DualPairMetaFile.analyzeCandidate('wal-meta.bin', wmHandle, MAGIC_WAL_META, identity.alignmentBytes, validateWalMetaPayload);
      const smCand = DualPairMetaFile.analyzeCandidate('snapshot-meta.bin', smHandle, MAGIC_SNAP_META, identity.alignmentBytes, validateSnapshotMetaPayload);

      const walHandles: readonly [BlockStorageHandle, BlockStorageHandle] = [walA, walB];
      const snapHandles: readonly [BlockStorageHandle, BlockStorageHandle] = [snapA, snapB];

      // ---- PHASE 2: Global integrity, cross-file HardState evidence & R4 barrier (ZERO disk writes!) ----
      const snapMeta = smCand.value;
      const walMeta = wmCand.value;
      const hsVal = hsCand.value;

      // Active snapshot payload integrity verification.
      if (snapMeta.lastIncludedIndex > 0) {
        if (snapMeta.totalBytes > identity.snapshotCapacityBytes) {
          throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', 'snapshot totalBytes exceeds capacity');
        }
        const snapBytes = snapHandles[snapMeta.activeSnapshotSlot].readAt(0, snapMeta.totalBytes);
        if (bytesToHex(sha256Bytes(snapBytes)) !== snapMeta.payloadSha256) {
          throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', 'active snapshot payload SHA-256 mismatch');
        }
      }

      // Strict sealed WAL scan [0, sealedEndOffset).
      const activeWal = walHandles[walMeta.activeWalSlot];
      const unsealedTailDetected = detectUnsealedTailBytes(activeWal, walMeta.sealedEndOffset, identity.alignmentBytes);
      const scanned = scanSealedWalRegion(activeWal, identity.alignmentBytes, walMeta);

      // B1: cross-file HardState term AND generation evidence checks!
      const maxEntryTerm = scanned.entries.reduce((acc, e) => Math.max(acc, e.term), 0);
      const maxCrossTerm = Math.max(
        walMeta.lastKnownTerm,
        walMeta.maxHardStateTerm,
        snapMeta.lastIncludedTerm,
        snapMeta.maxHardStateTerm,
        maxEntryTerm,
      );
      if (hsVal.currentTerm < maxCrossTerm) {
        throw new ClusterStorageError(
          'CLUSTER_CORRUPT_STORAGE',
          `cross-file term contradiction: hardState.currentTerm=${String(hsVal.currentTerm)} < ${String(maxCrossTerm)}`,
        );
      }
      const maxCrossHsGen = Math.max(walMeta.maxHardStateGen, snapMeta.maxHardStateGen);
      if (hsCand.generation < maxCrossHsGen) {
        throw new ClusterStorageError(
          'CLUSTER_CORRUPT_STORAGE',
          `cross-file HardState generation regression: hardstate gen=${String(hsCand.generation)} < evidence gen=${String(maxCrossHsGen)}`,
        );
      }

      // B3: snapshot/WAL base alignment & same-base term equality.
      if (snapMeta.lastIncludedIndex < walMeta.baseIndex) {
        throw new ClusterStorageError(
          'CLUSTER_CORRUPT_STORAGE',
          `WAL baseIndex (${String(walMeta.baseIndex)}) ahead of snapshotIndex (${String(snapMeta.lastIncludedIndex)})`,
        );
      }
      if (snapMeta.lastIncludedIndex === walMeta.baseIndex && walMeta.baseTerm !== snapMeta.lastIncludedTerm) {
        throw new ClusterStorageError(
          'CLUSTER_CORRUPT_STORAGE',
          `same-base term contradiction: walMeta.baseTerm=${String(walMeta.baseTerm)} != snapshotMeta.lastIncludedTerm=${String(snapMeta.lastIncludedTerm)}`,
        );
      }

      // B2/B4: if Phase A -> Phase B crash reconciliation will run, pre-derive suffix & validate capacity BEFORE writing!
      const needsWalSwitch = snapMeta.lastIncludedIndex > walMeta.baseIndex;
      const derivedSuffix = needsWalSwitch
        ? deriveRetainedSuffix(scanned.entries, snapMeta.lastIncludedIndex, snapMeta.lastIncludedTerm)
        : [];
      const postRecoverySealedLastIndex = needsWalSwitch
        ? snapMeta.lastIncludedIndex + derivedSuffix.length
        : walMeta.sealedLastIndex;

      // B3 / ADR-019 R4: mandatory non-bypassable persistedLastApplied startup barrier!
      if (options.persistedLastApplied > postRecoverySealedLastIndex) {
        throw new ClusterStorageError(
          'CLUSTER_CORRUPT_STORAGE',
          `R4 violation: persistedLastApplied (${String(options.persistedLastApplied)}) exceeds sealedLastIndex (${String(postRecoverySealedLastIndex)})`,
        );
      }
      if (needsWalSwitch) {
        // Pre-validate suffix fits into WAL before any Phase-3 repair writes.
        let plannedBytes = 0;
        for (const e of derivedSuffix) {
          const { body } = encodeEntryPayload(e);
          plannedBytes += alignUp(WAL_REC_HEADER_BYTES + body.length + SHA256_BYTES, identity.alignmentBytes);
        }
        if (plannedBytes > identity.walCapacityBytes) {
          throw new ClusterStorageError('CLUSTER_WAL_FULL', 'derived suffix exceeds WAL capacity during Phase A/B reconciliation');
        }
      }

      // ---- PHASE 3: Global verification succeeded -> commit repairs with full-byte read-back! ----
      const repairedMetaFiles: string[] = [];
      const hsCommitted = DualPairMetaFile.commitCandidate('hardstate.bin', hsHandle, MAGIC_HARDSTATE, identity.alignmentBytes, hsCand);
      if (hsCommitted.repaired) repairedMetaFiles.push('hardstate.bin');
      const wmCommitted = DualPairMetaFile.commitCandidate('wal-meta.bin', wmHandle, MAGIC_WAL_META, identity.alignmentBytes, wmCand);
      if (wmCommitted.repaired) repairedMetaFiles.push('wal-meta.bin');
      const smCommitted = DualPairMetaFile.commitCandidate('snapshot-meta.bin', smHandle, MAGIC_SNAP_META, identity.alignmentBytes, smCand);
      if (smCommitted.repaired) repairedMetaFiles.push('snapshot-meta.bin');

      const storage = new RaftStorage(
        io,
        identity,
        hsCommitted.meta,
        wmCommitted.meta,
        smCommitted.meta,
        walHandles,
        snapHandles,
        scanned.entries,
        scanned.anchors,
      );

      if (needsWalSwitch) {
        storage.#switchWalForSnapshot(snapMeta, derivedSuffix);
      }

      const requiresStateMachineSnapshotRestore = options.persistedLastApplied < snapMeta.lastIncludedIndex;
      const effectiveLastApplied = Math.max(snapMeta.lastIncludedIndex, options.persistedLastApplied);
      // ADR-019 R4: initialCommitIndex = max(snapshotIndex, persistedLastApplied), NEVER sealedLastIndex!
      const initialCommitIndex = effectiveLastApplied;

      return {
        storage,
        recovery: {
          identity: { ...identity },
          hardState: { ...storage.hardState },
          hardStateGen: storage.hardStateGen,
          walMeta: { ...storage.walMeta },
          snapshotMeta: storage.snapshotMeta,
          entries: storage.entries,
          initialCommitIndex,
          effectiveLastApplied,
          requiresStateMachineSnapshotRestore,
          unsealedTailDetected,
          reconciledSnapshotWalSwitch: needsWalSwitch,
          repairedMetaFiles,
        },
      };
    } catch (error) {
      closeHandlesAggregated(openedHandles);
      io.releaseExclusiveLock();
      throw error;
    }
  }

  get identity(): NodeIdentityRecord {
    return { ...this.#identity };
  }

  get hardState(): StorageHardState {
    return { ...this.#hardStateMeta.value };
  }

  get hardStateGen(): number {
    return this.#hardStateMeta.generation;
  }

  get walMeta(): StorageWalMeta {
    return { ...this.#walMeta.value };
  }

  get snapshotMeta(): StorageSnapshotMeta {
    return cloneSnapshotMeta(this.#snapshotMeta.value);
  }

  /** Returns deep-copied log entries so caller mutations cannot tamper internal state (B2). */
  get entries(): readonly StorageLogEntry[] {
    return this.#entries.map(cloneEntry);
  }

  get isFaulted(): boolean {
    return this.#faulted !== null;
  }

  #assertHealthy(): void {
    if (this.#faulted !== null) {
      throw new ClusterStorageError(
        'CLUSTER_CORRUPT_STORAGE',
        'RaftStorage is permanently faulted after a critical persistence error',
        { cause: this.#faulted },
      );
    }
    if (this.#closed) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', 'RaftStorage is closed');
    }
  }

  /** Transition permanently into faulted fail-stop state and release all resources (B4). */
  #enterFaultedState(error: unknown): never {
    const err = error instanceof Error ? error : new Error(String(error));
    this.#faulted = err;
    this.#stagedSnapshotSlot = null;
    this.#stagedTransferId = null;
    this.#stagedExpectedOffset = 0;
    if (!this.#closed) {
      this.#closed = true;
      closeHandlesAggregated([
        { close: () => this.#hardStateMeta.close() } as BlockStorageHandle,
        { close: () => this.#walMeta.close() } as BlockStorageHandle,
        { close: () => this.#snapshotMeta.close() } as BlockStorageHandle,
        this.#walHandles[0],
        this.#walHandles[1],
        this.#snapshotHandles[0],
        this.#snapshotHandles[1],
      ]);
      this.#io.releaseExclusiveLock();
    }
    if (err instanceof ClusterStorageError) throw err;
    throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `critical persistence failure: ${err.message}`, { cause: err });
  }

  /** Persist HardState via 2x2 dual-pair protocol (always before dependent WAL/snapshot writes). */
  persistHardState(next: StorageHardState): number {
    this.#assertHealthy();
    assertSafeNonNegInt(next.currentTerm, 'currentTerm');
    if (next.votedFor !== null && (typeof next.votedFor !== 'string' || next.votedFor.length === 0)) {
      throw new ClusterStorageError('CLUSTER_STORAGE_CONFIG_INVALID', 'votedFor must be null or a non-empty string');
    }
    if (next.currentTerm < this.#hardStateMeta.value.currentTerm) {
      throw new ClusterStorageError(
        'CLUSTER_CORRUPT_STORAGE',
        `refusing monotonic term regression ${String(this.#hardStateMeta.value.currentTerm)} -> ${String(next.currentTerm)}`,
      );
    }
    if (
      next.currentTerm === this.#hardStateMeta.value.currentTerm
      && this.#hardStateMeta.value.votedFor !== null
      && next.votedFor !== this.#hardStateMeta.value.votedFor
    ) {
      throw new ClusterStorageError(
        'CLUSTER_CORRUPT_STORAGE',
        `refusing double vote in term ${String(next.currentTerm)} (${this.#hardStateMeta.value.votedFor} -> ${String(next.votedFor)})`,
      );
    }
    try {
      return this.#hardStateMeta.write({ currentTerm: next.currentTerm, votedFor: next.votedFor });
    } catch (error) {
      this.#enterFaultedState(error);
    }
  }

  /**
   * Append entries using strict two-step WAL sealing (B1 / B2 / B4 / B6 / CE-5):
   * All validation, deep-copy, encoding, and WAL capacity checks execute BEFORE
   * touching disk; any I/O failure transitions to permanently `#faulted`.
   */
  appendEntries(newEntries: readonly StorageLogEntry[]): StorageWalMeta {
    this.#assertHealthy();
    if (newEntries.length === 0) return this.walMeta;

    const meta = this.#walMeta.value;
    const align = this.#identity.alignmentBytes;
    const hsTerm = this.#hardStateMeta.value.currentTerm;
    const hsGen = this.#hardStateMeta.generation;
    let expectedIndex = meta.sealedLastIndex + 1;
    let prevHashHex = meta.sealedTailHash;
    let maxTerm = meta.lastKnownTerm;
    let nextOffset = meta.sealedEndOffset;

    const prepared: Array<{ block: Uint8Array; anchor: WalEntryAnchor; entry: StorageLogEntry }> = [];
    for (const rawEntry of newEntries) {
      const cloned = cloneEntry(rawEntry);
      assertSafeNonNegInt(cloned.index, 'entry.index');
      assertSafeNonNegInt(cloned.term, 'entry.term');
      if (cloned.index !== expectedIndex) {
        throw new ClusterStorageError(
          'CLUSTER_CORRUPT_STORAGE',
          `non-contiguous append index: expected ${String(expectedIndex)}, got ${String(cloned.index)}`,
        );
      }
      if (cloned.term > hsTerm) {
        throw new ClusterStorageError(
          'CLUSTER_CORRUPT_STORAGE',
          `entry term ${String(cloned.term)} exceeds persisted HardState term ${String(hsTerm)}`,
        );
      }
      const { block, recordHashHex } = encodeWalRecord(align, meta.walEpoch, meta.truncationGen, prevHashHex, cloned);
      nextOffset += block.length;
      if (nextOffset > this.#identity.walCapacityBytes) {
        throw new ClusterStorageError(
          'CLUSTER_WAL_FULL',
          `WAL capacity exceeded (${String(nextOffset)} > ${String(this.#identity.walCapacityBytes)}); snapshot compaction required`,
        );
      }
      prepared.push({
        block,
        anchor: { index: cloned.index, term: cloned.term, endOffset: nextOffset, recordHashHex },
        entry: cloned,
      });
      expectedIndex += 1;
      prevHashHex = recordHashHex;
      if (cloned.term > maxTerm) maxTerm = cloned.term;
    }

    const nextMeta: StorageWalMeta = {
      ...meta,
      sealedLastIndex: expectedIndex - 1,
      sealedEndOffset: nextOffset,
      sealedTailHash: prevHashHex,
      lastKnownTerm: maxTerm,
      maxHardStateTerm: Math.max(meta.maxHardStateTerm, hsTerm),
      maxHardStateGen: Math.max(meta.maxHardStateGen, hsGen),
    };

    try {
      // Step 1: Write all aligned blocks to active WAL and fsync WAL BEFORE updating wal-meta.
      const activeWal = this.#walHandles[meta.activeWalSlot];
      let writePos = meta.sealedEndOffset;
      for (const item of prepared) {
        activeWal.writeAt(writePos, item.block);
        writePos += item.block.length;
      }
      activeWal.fsync();

      // Step 2: Publish sealed boundary + cross-file HardState evidence via 2x2 wal-meta + fsync.
      this.#walMeta.write(nextMeta);
    } catch (error) {
      this.#enterFaultedState(error);
    }

    for (const item of prepared) {
      this.#entries.push(item.entry);
      this.#anchors.push(item.anchor);
    }
    return { ...nextMeta };
  }

  /**
   * Truncate WAL logically to `keepIndex` (zero file resize/rename).
   * Validates integer bounds pre-write (I3), is a clean no-op when
   * `keepIndex === sealedLastIndex` (I5), and updates cross-file HardState evidence (B1).
   */
  truncateLog(keepIndex: number): StorageWalMeta {
    this.#assertHealthy();
    assertSafeNonNegInt(keepIndex, 'keepIndex');
    const meta = this.#walMeta.value;
    if (keepIndex < meta.baseIndex || keepIndex > meta.sealedLastIndex) {
      throw new ClusterStorageError(
        'CLUSTER_CORRUPT_STORAGE',
        `truncate keepIndex (${String(keepIndex)}) outside [${String(meta.baseIndex)}, ${String(meta.sealedLastIndex)}]`,
      );
    }
    // I5: truncating to current sealedLastIndex does not mutate log or bump truncationGen.
    if (keepIndex === meta.sealedLastIndex) {
      return this.walMeta;
    }

    const keepCount = keepIndex - meta.baseIndex;
    const newTail = keepCount === 0 ? undefined : this.#anchors[keepCount - 1];
    const nextEndOffset = newTail === undefined ? 0 : newTail.endOffset;
    const nextTailHash = newTail === undefined ? walBaseHash(meta.baseIndex, meta.baseTerm) : newTail.recordHashHex;

    const nextMeta: StorageWalMeta = {
      ...meta,
      truncationGen: meta.truncationGen + 1,
      sealedLastIndex: keepIndex,
      sealedEndOffset: nextEndOffset,
      sealedTailHash: nextTailHash,
      maxHardStateTerm: Math.max(meta.maxHardStateTerm, this.#hardStateMeta.value.currentTerm),
      maxHardStateGen: Math.max(meta.maxHardStateGen, this.#hardStateMeta.generation),
    };
    try {
      this.#walMeta.write(nextMeta);
    } catch (error) {
      this.#enterFaultedState(error);
    }
    this.#entries = this.#entries.slice(0, keepCount);
    this.#anchors.length = keepCount;
    return { ...nextMeta };
  }

  /**
   * Stage a snapshot chunk into the inactive preallocated snapshot slot with
   * strict contiguous offset tracking (rejects skips, overlaps & stale residue — I5).
   */
  writeSnapshotChunk(transferId: string, offset: number, data: Uint8Array): void {
    this.#assertHealthy();
    if (typeof transferId !== 'string' || transferId.length === 0) {
      throw new ClusterStorageError('CLUSTER_STORAGE_CONFIG_INVALID', 'transferId must be non-empty');
    }
    assertSafeNonNegInt(offset, 'snapshot chunk offset');
    const inactiveSlot: 0 | 1 = this.#snapshotMeta.value.activeSnapshotSlot === 0 ? 1 : 0;
    if (offset === 0) {
      this.#stagedSnapshotSlot = inactiveSlot;
      this.#stagedTransferId = transferId;
      this.#stagedExpectedOffset = 0;
    } else if (
      this.#stagedTransferId !== transferId
      || this.#stagedSnapshotSlot !== inactiveSlot
      || offset !== this.#stagedExpectedOffset
    ) {
      throw new ClusterStorageError(
        'CLUSTER_CORRUPT_STORAGE',
        `non-contiguous or mismatched snapshot chunk (transferId=${transferId}, offset=${String(offset)}, expected=${String(this.#stagedExpectedOffset)})`,
      );
    }
    if (offset + data.length > this.#identity.snapshotCapacityBytes) {
      throw new ClusterStorageError('CLUSTER_SNAPSHOT_TOO_LARGE', 'snapshot exceeds preallocated snapshot capacity');
    }
    const copy = new Uint8Array(data);
    try {
      this.#snapshotHandles[inactiveSlot].writeAt(offset, copy);
    } catch (error) {
      this.#enterFaultedState(error);
    }
    this.#stagedExpectedOffset = offset + copy.length;
  }

  /** Fsync the staged snapshot slot and compute SHA-256 over exact staged length [0, totalBytes) (I5). */
  finalizeSnapshotStage(transferId: string, totalBytes: number): string {
    this.#assertHealthy();
    assertSafeNonNegInt(totalBytes, 'snapshot totalBytes');
    const inactiveSlot: 0 | 1 = this.#snapshotMeta.value.activeSnapshotSlot === 0 ? 1 : 0;
    if (this.#stagedTransferId !== transferId || this.#stagedSnapshotSlot !== inactiveSlot) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `no active snapshot stage for ${transferId}`);
    }
    if (totalBytes > this.#identity.snapshotCapacityBytes) {
      throw new ClusterStorageError('CLUSTER_SNAPSHOT_TOO_LARGE', 'snapshot totalBytes exceeds capacity');
    }
    if (totalBytes !== this.#stagedExpectedOffset) {
      throw new ClusterStorageError(
        'CLUSTER_CORRUPT_STORAGE',
        `snapshot totalBytes (${String(totalBytes)}) does not match contiguously staged bytes (${String(this.#stagedExpectedOffset)})`,
      );
    }
    try {
      const handle = this.#snapshotHandles[inactiveSlot];
      handle.fsync();
      const payload = totalBytes === 0 ? new Uint8Array(0) : handle.readAt(0, totalBytes);
      return bytesToHex(sha256Bytes(payload));
    } catch (error) {
      this.#enterFaultedState(error);
    }
  }

  abortSnapshotStage(): void {
    this.#stagedSnapshotSlot = null;
    this.#stagedTransferId = null;
    this.#stagedExpectedOffset = 0;
  }

  /**
   * Two-phase atomic snapshot publish + dual-WAL switch (B1 / B2 / B3 / B4 / I4):
   * - Derives retained suffix identically to crash recovery (`deriveRetainedSuffix`)
   *   instead of trusting caller-provided suffix (B2).
   * - Validates monotonic index/term (B3), metadata schema (I3/I4), SHA-256, and
   *   new-WAL capacity BEFORE touching disk (B2/B4).
   * - Transitions permanently to `#faulted` if Phase A or Phase B fails I/O (B4).
   */
  publishSnapshot(
    transferId: string,
    metadata: StorageSnapshotMetadata,
  ): { readonly snapshotMeta: StorageSnapshotMeta; readonly walMeta: StorageWalMeta } {
    this.#assertHealthy();
    assertSafeNonNegInt(metadata.lastIncludedIndex, 'snapshot.lastIncludedIndex');
    assertSafeNonNegInt(metadata.lastIncludedTerm, 'snapshot.lastIncludedTerm');
    assertSafeNonNegInt(metadata.leaseClockMs, 'snapshot.leaseClockMs');
    assertSafeNonNegInt(metadata.currentDedupEpoch, 'snapshot.currentDedupEpoch');
    assertSafeNonNegInt(metadata.totalBytes, 'snapshot.totalBytes');
    if (!isHex64(metadata.lastEventHash) || !isHex64(metadata.payloadSha256)) {
      throw new ClusterStorageError('CLUSTER_STORAGE_CONFIG_INVALID', 'snapshot hashes must be 64-char hex');
    }
    const validatedCfg = validateConfigObj(metadata.lastIncludedConfig);
    if (validatedCfg === null) {
      throw new ClusterStorageError('CLUSTER_STORAGE_CONFIG_INVALID', 'invalid lastIncludedConfig in snapshot metadata');
    }

    const curSnap = this.#snapshotMeta.value;
    // B3: forbid snapshot index or term regression!
    if (metadata.lastIncludedIndex <= curSnap.lastIncludedIndex) {
      throw new ClusterStorageError(
        'CLUSTER_CORRUPT_STORAGE',
        `refusing snapshot index regression (${String(metadata.lastIncludedIndex)} <= ${String(curSnap.lastIncludedIndex)})`,
      );
    }
    if (metadata.lastIncludedTerm < curSnap.lastIncludedTerm) {
      throw new ClusterStorageError(
        'CLUSTER_CORRUPT_STORAGE',
        `refusing snapshot term regression (${String(metadata.lastIncludedTerm)} < ${String(curSnap.lastIncludedTerm)})`,
      );
    }
    if (metadata.lastIncludedTerm > this.#hardStateMeta.value.currentTerm) {
      throw new ClusterStorageError(
        'CLUSTER_CORRUPT_STORAGE',
        `snapshot term ${String(metadata.lastIncludedTerm)} exceeds persisted HardState term`,
      );
    }

    const actualSha = this.finalizeSnapshotStage(transferId, metadata.totalBytes);
    if (actualSha !== metadata.payloadSha256) {
      this.abortSnapshotStage();
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', 'staged snapshot SHA-256 mismatch before publish');
    }

    // B2: derive retained suffix using the EXACT same pivot rule as Phase A/B crash recovery!
    const derivedSuffix = deriveRetainedSuffix(this.#entries, metadata.lastIncludedIndex, metadata.lastIncludedTerm);

    // Pre-encode suffix and verify WAL capacity BEFORE Phase A mutates snapshot-meta.bin (B2/B4)!
    const oldWalMeta = this.#walMeta.value;
    const nextEpoch = oldWalMeta.walEpoch + 1;
    const nextTruncGen = oldWalMeta.truncationGen + 1;
    const align = this.#identity.alignmentBytes;
    let plannedOffset = 0;
    let prevHashHex = walBaseHash(metadata.lastIncludedIndex, metadata.lastIncludedTerm);
    const encodedSuffix: Array<{ block: Uint8Array; anchor: WalEntryAnchor; entry: StorageLogEntry }> = [];
    for (const entry of derivedSuffix) {
      const { block, recordHashHex } = encodeWalRecord(align, nextEpoch, nextTruncGen, prevHashHex, entry);
      plannedOffset += block.length;
      if (plannedOffset > this.#identity.walCapacityBytes) {
        throw new ClusterStorageError('CLUSTER_WAL_FULL', 'retained suffix exceeds WAL capacity during snapshot switch');
      }
      encodedSuffix.push({
        block,
        anchor: { index: entry.index, term: entry.term, endOffset: plannedOffset, recordHashHex },
        entry,
      });
      prevHashHex = recordHashHex;
    }

    const inactiveSlot: 0 | 1 = curSnap.activeSnapshotSlot === 0 ? 1 : 0;
    const hsTerm = this.#hardStateMeta.value.currentTerm;
    const hsGen = this.#hardStateMeta.generation;
    const nextSnapMeta: StorageSnapshotMeta = {
      activeSnapshotSlot: inactiveSlot,
      lastIncludedIndex: metadata.lastIncludedIndex,
      lastIncludedTerm: metadata.lastIncludedTerm,
      lastIncludedConfig: validatedCfg,
      lastEventHash: metadata.lastEventHash,
      leaseClockMs: metadata.leaseClockMs,
      currentDedupEpoch: metadata.currentDedupEpoch,
      totalBytes: metadata.totalBytes,
      payloadSha256: metadata.payloadSha256,
      maxHardStateTerm: Math.max(curSnap.maxHardStateTerm, hsTerm),
      maxHardStateGen: Math.max(curSnap.maxHardStateGen, hsGen),
    };

    try {
      // Phase A: publish snapshot-meta (2x2 dual-pair + fsync).
      this.#snapshotMeta.write(nextSnapMeta);
      this.#stagedSnapshotSlot = null;
      this.#stagedTransferId = null;
      this.#stagedExpectedOffset = 0;

      // Phase B: switch to inactive WAL slot, write encoded suffix, fsync, publish 2x2 wal-meta.
      const nextWalMeta = this.#commitEncodedWalSwitch(nextSnapMeta, nextEpoch, nextTruncGen, encodedSuffix, plannedOffset, prevHashHex);
      return { snapshotMeta: cloneSnapshotMeta(nextSnapMeta), walMeta: { ...nextWalMeta } };
    } catch (error) {
      this.#enterFaultedState(error);
    }
  }

  readActiveSnapshotPayload(): Uint8Array {
    this.#assertHealthy();
    const meta = this.#snapshotMeta.value;
    if (meta.totalBytes === 0) return new Uint8Array(0);
    return new Uint8Array(this.#snapshotHandles[meta.activeSnapshotSlot].readAt(0, meta.totalBytes));
  }

  #switchWalForSnapshot(
    snapMeta: StorageSnapshotMeta,
    retainedSuffix: readonly StorageLogEntry[],
  ): StorageWalMeta {
    const oldWalMeta = this.#walMeta.value;
    const nextEpoch = oldWalMeta.walEpoch + 1;
    const nextTruncGen = oldWalMeta.truncationGen + 1;
    const align = this.#identity.alignmentBytes;
    let plannedOffset = 0;
    let prevHashHex = walBaseHash(snapMeta.lastIncludedIndex, snapMeta.lastIncludedTerm);
    const encodedSuffix: Array<{ block: Uint8Array; anchor: WalEntryAnchor; entry: StorageLogEntry }> = [];
    for (const entry of retainedSuffix) {
      const cloned = cloneEntry(entry);
      const { block, recordHashHex } = encodeWalRecord(align, nextEpoch, nextTruncGen, prevHashHex, cloned);
      plannedOffset += block.length;
      encodedSuffix.push({
        block,
        anchor: { index: cloned.index, term: cloned.term, endOffset: plannedOffset, recordHashHex },
        entry: cloned,
      });
      prevHashHex = recordHashHex;
    }
    return this.#commitEncodedWalSwitch(snapMeta, nextEpoch, nextTruncGen, encodedSuffix, plannedOffset, prevHashHex);
  }

  #commitEncodedWalSwitch(
    snapMeta: StorageSnapshotMeta,
    nextEpoch: number,
    nextTruncGen: number,
    encodedSuffix: ReadonlyArray<{ block: Uint8Array; anchor: WalEntryAnchor; entry: StorageLogEntry }>,
    sealedEndOffset: number,
    sealedTailHash: string,
  ): StorageWalMeta {
    const oldWalMeta = this.#walMeta.value;
    const nextSlot: 0 | 1 = oldWalMeta.activeWalSlot === 0 ? 1 : 0;
    const nextWalHandle = this.#walHandles[nextSlot];
    const align = this.#identity.alignmentBytes;

    let pos = 0;
    let maxTerm = Math.max(oldWalMeta.lastKnownTerm, snapMeta.lastIncludedTerm);
    for (const item of encodedSuffix) {
      nextWalHandle.writeAt(pos, item.block);
      pos += item.block.length;
      if (item.entry.term > maxTerm) maxTerm = item.entry.term;
    }
    // Zero remaining region of the switched WAL slot so old-epoch bytes are never left behind.
    const zeroChunk = new Uint8Array(Math.min(65_536, this.#identity.walCapacityBytes));
    let zPos = pos;
    while (zPos < this.#identity.walCapacityBytes) {
      const len = Math.min(zeroChunk.length, this.#identity.walCapacityBytes - zPos);
      nextWalHandle.writeAt(zPos, len === zeroChunk.length ? zeroChunk : zeroChunk.subarray(0, len));
      zPos += len;
    }
    nextWalHandle.fsync();

    const nextWalMeta: StorageWalMeta = {
      activeWalSlot: nextSlot,
      walEpoch: nextEpoch,
      truncationGen: nextTruncGen,
      baseIndex: snapMeta.lastIncludedIndex,
      baseTerm: snapMeta.lastIncludedTerm,
      sealedLastIndex: snapMeta.lastIncludedIndex + encodedSuffix.length,
      sealedEndOffset,
      sealedTailHash,
      lastKnownTerm: maxTerm,
      maxHardStateTerm: Math.max(oldWalMeta.maxHardStateTerm, this.#hardStateMeta.value.currentTerm),
      maxHardStateGen: Math.max(oldWalMeta.maxHardStateGen, this.#hardStateMeta.generation),
    };
    void align;
    this.#walMeta.write(nextWalMeta);
    this.#entries = encodedSuffix.map((x) => x.entry);
    this.#anchors.length = 0;
    for (const x of encodedSuffix) this.#anchors.push(x.anchor);
    return nextWalMeta;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const aggErr = closeHandlesAggregated([
      { close: () => this.#hardStateMeta.close() } as BlockStorageHandle,
      { close: () => this.#walMeta.close() } as BlockStorageHandle,
      { close: () => this.#snapshotMeta.close() } as BlockStorageHandle,
      this.#walHandles[0],
      this.#walHandles[1],
      this.#snapshotHandles[0],
      this.#snapshotHandles[1],
    ]);
    this.#io.releaseExclusiveLock();
    if (aggErr !== null) {
      throw wrapFsError('close RaftStorage', aggErr);
    }
  }
}
