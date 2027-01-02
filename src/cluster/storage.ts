/**
 * Windows-safe preallocated Raft consensus storage (ADR-019 §6).
 *
 * Guarantees:
 * - Fixed preallocated file set created once during initialization; zero file
 *   creation, rename, unlink, or size change during runtime (Windows cannot
 *   fsync directory metadata).
 * - Universal 2x2 dual-pair authoritative metadata protocol (ADR-019 R3) for
 *   `hardstate.bin`, `wal-meta.bin`, and `snapshot-meta.bin`:
 *     Step 1: write X0(g) + fsync
 *     Step 2: write X1(g) + fsync -> acknowledge
 *   Provably distinguishes torn unacknowledged writes (X0 corrupt, X1 = g-2 ->
 *   safe recovery to g-1) from interrupted Step 2 (X0 = g -> roll forward to g)
 *   and post-ack media corruption (X0 corrupt, X1 = g, or dual corrupt, or older
 *   pair corrupt, or EIO -> fail-stop CLUSTER_CORRUPT_STORAGE; never roll back).
 * - Block-aligned WAL records with two-step sealing (write aligned records +
 *   fsync WAL -> write 2x2 wal-meta + fsync -> acknowledge). Strictly
 *   distinguishes mid-log corruption inside [0, sealedEndOffset) (fail-stop)
 *   from torn/unsealed bytes beyond sealedEndOffset (ignored, never adopted).
 * - Cross-truncation verification via monotonic `truncationGen` and per-record
 *   `prevRecordHash` SHA-256 chain (CE-5).
 * - Dual WAL (`wal-a.bin`/`wal-b.bin`) + dual snapshot (`snapshot-a.bin`/
 *   `snapshot-b.bin`) Phase A -> Phase B crash reconciliation.
 * - Alignment / physical sector size check at init and open (I5).
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Error & Public Types
// ---------------------------------------------------------------------------

export type ClusterStorageErrorCode =
  | 'CLUSTER_CORRUPT_STORAGE'
  | 'CLUSTER_WAL_FULL'
  | 'CLUSTER_SNAPSHOT_TOO_LARGE'
  | 'CLUSTER_STORAGE_CONFIG_INVALID';

export class ClusterStorageError extends Error {
  readonly code: ClusterStorageErrorCode;

  constructor(code: ClusterStorageErrorCode, message: string) {
    super(`[${code}] ${message}`);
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
  readonly totalBytes: number;
  readonly payloadSha256: string;
}

export interface NodeIdentityRecord {
  readonly formatVersion: number;
  readonly clusterId: string;
  readonly nodeId: string;
  readonly alignmentBytes: number;
  readonly walCapacityBytes: number;
  readonly snapshotCapacityBytes: number;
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
}

export interface StorageSnapshotMeta {
  readonly activeSnapshotSlot: 0 | 1;
  readonly lastIncludedIndex: number;
  readonly lastIncludedTerm: number;
  readonly lastIncludedConfig: StorageClusterConfig;
  readonly totalBytes: number;
  readonly payloadSha256: string;
}

export interface StorageRecoveryResult {
  readonly identity: NodeIdentityRecord;
  readonly hardState: StorageHardState;
  readonly walMeta: StorageWalMeta;
  readonly snapshotMeta: StorageSnapshotMeta;
  readonly entries: readonly StorageLogEntry[];
  readonly unsealedTailDetected: boolean;
  readonly reconciledSnapshotWalSwitch: boolean;
  readonly repairedMetaFiles: readonly string[];
}

export interface InitStorageOptions {
  readonly clusterId: string;
  readonly nodeId: string;
  readonly initialConfig: StorageClusterConfig;
  readonly alignmentBytes?: number;
  readonly walCapacityBytes?: number;
  readonly snapshotCapacityBytes?: number;
  /** Detected/declared underlying physical sector size; must be <= alignmentBytes (I5). */
  readonly physicalSectorSizeBytes?: number;
}

export interface OpenStorageOptions {
  /** Expected physical sector size; fails closed if > file alignmentBytes (I5). */
  readonly physicalSectorSizeBytes?: number;
}

// ---------------------------------------------------------------------------
// Pluggable Block Storage IO (Real Disk + Deterministic Fault Injection)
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

export interface BlockStorageHandle {
  readAt(offset: number, length: number): Uint8Array;
  writeAt(offset: number, data: Uint8Array): void;
  fsync(): void;
  size(): number;
  close(): void;
}

export interface BlockStorageIO {
  exists(name: StorageFileName): boolean;
  /** Preallocate a fixed-size zero-filled file and fsync it (init-only, never called at runtime). */
  createPreallocated(name: StorageFileName, sizeBytes: number): BlockStorageHandle;
  /** Open an existing preallocated file without creating, renaming, or resizing it. */
  openExisting(name: StorageFileName): BlockStorageHandle;
  /** Best-effort directory barrier called ONLY at the end of one-time initialization (I5). */
  syncDirectoryInitOnly(): void;
}

/**
 * Production local-disk BlockStorageIO backed by `node:fs` synchronous file
 * descriptors on preallocated fixed-size files (zero runtime create/rename).
 */
export class FsBlockStorageIO implements BlockStorageIO {
  readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  exists(name: StorageFileName): boolean {
    return existsSync(join(this.dataDir, name));
  }

  createPreallocated(name: StorageFileName, sizeBytes: number): BlockStorageHandle {
    mkdirSync(this.dataDir, { recursive: true });
    const fullPath = join(this.dataDir, name);
    const fd = openSync(fullPath, 'w+');
    try {
      // Zero-fill in 64 KiB chunks so disk space is physically materialized, not merely sparse.
      ftruncateSync(fd, sizeBytes);
      const chunk = new Uint8Array(Math.min(65_536, sizeBytes));
      let pos = 0;
      while (pos < sizeBytes) {
        const len = Math.min(chunk.length, sizeBytes - pos);
        const written = writeSync(fd, chunk, 0, len, pos);
        if (written !== len) {
          throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `short preallocate write on ${name}`);
        }
        pos += written;
      }
      fsyncSync(fd);
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    return new FsBlockHandle(fd, fullPath, sizeBytes);
  }

  openExisting(name: StorageFileName): BlockStorageHandle {
    const fullPath = join(this.dataDir, name);
    const fd = openSync(fullPath, 'r+');
    const st = statSync(fullPath);
    return new FsBlockHandle(fd, fullPath, st.size);
  }

  syncDirectoryInitOnly(): void {
    // POSIX supports fsync on a directory fd; Windows throws EPERM/EISDIR/EINVAL.
    try {
      const fd = openSync(this.dataDir, 'r');
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch {
      // Expected on Windows NTFS (ADR-019 §6.4 / I5).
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
    while (done < length) {
      const n = readSync(this.#fd, buf, done, length - done, offset + done);
      if (n <= 0) {
        throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `short read / EIO on ${this.#path}`);
      }
      done += n;
    }
    return buf;
  }

  writeAt(offset: number, data: Uint8Array): void {
    if (this.#closed) throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `handle closed: ${this.#path}`);
    if (offset < 0 || offset + data.length > this.#size) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `write out of bounds on ${this.#path}`);
    }
    let done = 0;
    while (done < data.length) {
      const n = writeSync(this.#fd, data, done, data.length - done, offset + done);
      if (n <= 0) {
        throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `short write / EIO on ${this.#path}`);
      }
      done += n;
    }
  }

  fsync(): void {
    if (this.#closed) throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `handle closed: ${this.#path}`);
    fsyncSync(this.#fd);
  }

  size(): number {
    return this.#size;
  }

  close(): void {
    if (!this.#closed) {
      this.#closed = true;
      closeSync(this.#fd);
    }
  }
}

/**
 * Deterministic in-memory BlockStorageIO with separate durable (fsynced) and
 * volatile buffers, supporting torn writes, power-loss crash discarding
 * un-fsynced bytes, out-of-order disk writeback, bit-rot corruption, and EIO.
 */
export interface MemoryWriteInterceptor {
  (file: StorageFileName, offset: number, data: Uint8Array): Uint8Array | 'throw_eio';
}

export class MemoryBlockStorageIO implements BlockStorageIO {
  readonly #durable = new Map<StorageFileName, Uint8Array>();
  readonly #volatile = new Map<StorageFileName, Uint8Array>();
  readonly #eioReadFiles = new Set<StorageFileName>();
  readonly #eioWriteFiles = new Set<StorageFileName>();
  #writeInterceptor: MemoryWriteInterceptor | null = null;
  runtimeCreateCalls = 0;

  exists(name: StorageFileName): boolean {
    return this.#volatile.has(name);
  }

  createPreallocated(name: StorageFileName, sizeBytes: number): BlockStorageHandle {
    this.runtimeCreateCalls += 1;
    const d = new Uint8Array(sizeBytes);
    const v = new Uint8Array(sizeBytes);
    this.#durable.set(name, d);
    this.#volatile.set(name, v);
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

  /** Corrupt durable + volatile bytes directly (simulating silent media bit-rot). */
  corruptBytes(name: StorageFileName, offset: number, patch: Uint8Array): void {
    const d = this.#durable.get(name);
    const v = this.#volatile.get(name);
    if (d === undefined || v === undefined) {
      throw new Error(`unknown file ${name}`);
    }
    d.set(patch, offset);
    v.set(patch, offset);
  }

  /** Delete a file from durable/volatile store (simulating missing file fault). */
  removeFile(name: StorageFileName): void {
    this.#durable.delete(name);
    this.#volatile.delete(name);
  }

  /** Inspect durable bytes of a file (for fault/crash testing). */
  readDurableBytes(name: StorageFileName): Uint8Array {
    const d = this.#durable.get(name);
    if (d === undefined) throw new Error(`unknown file ${name}`);
    return new Uint8Array(d);
  }

  #makeHandle(name: StorageFileName): BlockStorageHandle {
    const self = this;
    return {
      readAt(offset: number, length: number): Uint8Array {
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
        if (self.#eioWriteFiles.has(name)) {
          throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `EIO fsyncing ${name}`);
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
        // Memory handles need no OS release.
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Binary Encoding & SHA-256 Utilities
// ---------------------------------------------------------------------------

const FORMAT_VERSION = 1;
const DEFAULT_ALIGNMENT = 4096;
const DEFAULT_WAL_CAPACITY = 64 * 1024 * 1024;
const DEFAULT_SNAPSHOT_CAPACITY = 64 * 1024 * 1024;

const MAGIC_IDENTITY = Uint8Array.from([0x41, 0x4e, 0x49, 0x44]); // ANID
const MAGIC_HARDSTATE = Uint8Array.from([0x41, 0x4e, 0x48, 0x53]); // ANHS
const MAGIC_WAL_META = Uint8Array.from([0x41, 0x4e, 0x57, 0x4d]); // ANWM
const MAGIC_SNAP_META = Uint8Array.from([0x41, 0x4e, 0x53, 0x4d]); // ANSM
const MAGIC_WAL_REC = Uint8Array.from([0x41, 0x4e, 0x57, 0x4c]); // ANWL

const ZERO_HASH_HEX = '0'.repeat(64);
const META_HEADER_BYTES = 20;
const SHA256_BYTES = 32;
const WAL_REC_HEADER_BYTES = 76;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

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

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isPowerOfTwoAtLeast4096(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 4096 && (n & (n - 1)) === 0;
}

function alignUp(bytes: number, alignment: number): number {
  return Math.ceil(bytes / alignment) * alignment;
}

// ---------------------------------------------------------------------------
// Universal 2x2 Dual-Pair Authoritative Metadata File (ADR-019 R3 / CE-8)
// ---------------------------------------------------------------------------

interface ParsedMetaSlot<T> {
  readonly ok: true;
  readonly role: 0 | 1;
  readonly generation: number;
  readonly payload: T;
  readonly rawBytes: Uint8Array;
}

type SlotReadResult<T> = ParsedMetaSlot<T> | { readonly ok: false };

function encodeMetaSlot<T>(
  magic: Uint8Array,
  alignmentBytes: number,
  role: 0 | 1,
  generation: number,
  payload: T,
): Uint8Array {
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

  // Zero-padding check catches any trailing byte tampering not covered elsewhere.
  for (let i = META_HEADER_BYTES + payloadLen; i < raw.length - SHA256_BYTES; i += 1) {
    if (raw[i] !== 0) return { ok: false };
  }

  try {
    const parsed: unknown = JSON.parse(decoder.decode(raw.subarray(META_HEADER_BYTES, META_HEADER_BYTES + payloadLen)));
    const validated = validatePayload(parsed);
    if (validated === null) return { ok: false };
    return { ok: true, role: expectedRole, generation, payload: validated, rawBytes: raw };
  } catch {
    return { ok: false };
  }
}

class DualPairMetaFile<T> {
  readonly #name: StorageFileName;
  readonly #handle: BlockStorageHandle;
  readonly #magic: Uint8Array;
  readonly #alignment: number;
  readonly #validate: (value: unknown) => T | null;
  #generation: number;
  #value: T;

  constructor(
    name: StorageFileName,
    handle: BlockStorageHandle,
    magic: Uint8Array,
    alignment: number,
    validate: (value: unknown) => T | null,
    generation: number,
    value: T,
  ) {
    this.#name = name;
    this.#handle = handle;
    this.#magic = magic;
    this.#alignment = alignment;
    this.#validate = validate;
    this.#generation = generation;
    this.#value = value;
  }

  get value(): T {
    return this.#value;
  }

  /**
   * Initialize a brand-new 2x2 dual-pair file with Pair B = gen 0 and Pair A = gen 1
   * so the very first runtime update (gen 2) has an intact baseline Pair A (gen 1)
   * and zero first-write special cases (ADR-019 R3).
   */
  static initialize<T>(
    name: StorageFileName,
    handle: BlockStorageHandle,
    magic: Uint8Array,
    alignment: number,
    validate: (value: unknown) => T | null,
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
    return new DualPairMetaFile(name, handle, magic, alignment, validate, 1, initialValue);
  }

  /**
   * Provable 2x2 dual-pair recovery matrix (ADR-019 §6.1 R3):
   * - Both pairs intact (|gA - gB| == 1): pick max.
   * - Target pair X has X0=corrupt, X1=gPrev-1 while Y intact at gPrev:
   *   Step 2 never started -> gPrev+1 provably never acknowledged -> recover gPrev & repair X0.
   * - Target pair X has X0=gPrev+1, X1=(gPrev-1 or corrupt) while Y intact at gPrev:
   *   Step 1 finished -> roll forward X1 to gPrev+1 (never roll back to gPrev!).
   * - Target pair X has X0=corrupt, X1=gPrev+1:
   *   Post-ack media corruption -> FAIL-STOP CLUSTER_CORRUPT_STORAGE!
   * - Any dual corruption, older-pair corruption, EIO, or generation mismatch -> FAIL-STOP!
   */
  static recover<T>(
    name: StorageFileName,
    handle: BlockStorageHandle,
    magic: Uint8Array,
    alignment: number,
    validate: (value: unknown) => T | null,
  ): { readonly meta: DualPairMetaFile<T>; readonly repaired: boolean } {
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

    const aIntact = a0.ok && a1.ok && a0.generation === a1.generation
      && JSON.stringify(a0.payload) === JSON.stringify(a1.payload);
    const bIntact = b0.ok && b1.ok && b0.generation === b1.generation
      && JSON.stringify(b0.payload) === JSON.stringify(b1.payload);

    if (aIntact && bIntact) {
      if (Math.abs(a0.generation - b0.generation) !== 1) {
        throw new ClusterStorageError(
          'CLUSTER_CORRUPT_STORAGE',
          `${name} invalid generation gap between intact pairs (${String(a0.generation)} vs ${String(b0.generation)})`,
        );
      }
      const winner = a0.generation > b0.generation ? a0 : b0;
      return {
        meta: new DualPairMetaFile(name, handle, magic, alignment, validate, winner.generation, winner.payload),
        repaired: false,
      };
    }

    if (!aIntact && !bIntact) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `${name} both metadata pairs are damaged`);
    }

    // Exactly one pair is intact (Y = gPrev); inspect the other pair (X).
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
      const repairedX0 = encodeMetaSlot(magic, alignment, 0, x1.generation, x1.payload);
      handle.writeAt(targetOffset, repairedX0);
      handle.fsync();
      const verify = decodeMetaSlot(handle.readAt(targetOffset, alignment), magic, 0, validate);
      if (!verify.ok || verify.generation !== gOld) {
        throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `${name} read-back verify failed after Step-1 repair`);
      }
      return {
        meta: new DualPairMetaFile(name, handle, magic, alignment, validate, gPrev, intactPair.payload),
        repaired: true,
      };
    }

    // Case 2b: Step 2 interrupted/torn (X0=gNext, X1=gOld or X1=corrupt) -> roll forward to gNext.
    if (x0.ok && x0.generation === gNext && (!x1.ok || x1.generation === gOld)) {
      const repairedX1 = encodeMetaSlot(magic, alignment, 1, gNext, x0.payload);
      handle.writeAt(targetOffset + alignment, repairedX1);
      handle.fsync();
      const verify = decodeMetaSlot(handle.readAt(targetOffset + alignment, alignment), magic, 1, validate);
      if (!verify.ok || verify.generation !== gNext) {
        throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `${name} read-back verify failed after Step-2 roll-forward`);
      }
      return {
        meta: new DualPairMetaFile(name, handle, magic, alignment, validate, gNext, x0.payload),
        repaired: true,
      };
    }

    // Case 2c (X0=corrupt, X1=gNext: post-ack media corruption), older-pair corruption, or mismatch -> FAIL-STOP!
    throw new ClusterStorageError(
      'CLUSTER_CORRUPT_STORAGE',
      `${name} unrecoverable metadata corruption (intact gen=${String(gPrev)}, x0=${x0.ok ? String(x0.generation) : 'corrupt'}, x1=${x1.ok ? String(x1.generation) : 'corrupt'})`,
    );
  }

  /**
   * Two-step dual-pair durable write (Step 1: X0 + fsync; Step 2: X1 + fsync).
   */
  write(nextValue: T): number {
    const nextGen = this.#generation + 1;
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
// Payload Validators (Fail-Closed)
// ---------------------------------------------------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonNegSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string' && x.length > 0);
}

function validateConfigObj(v: unknown): StorageClusterConfig | null {
  if (!isPlainObject(v)) return null;
  if (!isStringArray(v.voters) || !isStringArray(v.learners)) return null;
  if (v.oldVoters !== null && !isStringArray(v.oldVoters)) return null;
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
    || !isPowerOfTwoAtLeast4096(v.alignmentBytes as number)
    || !isNonNegSafeInt(v.walCapacityBytes) || v.walCapacityBytes === 0
    || !isNonNegSafeInt(v.snapshotCapacityBytes) || v.snapshotCapacityBytes === 0
  ) {
    return null;
  }
  return {
    formatVersion: v.formatVersion,
    clusterId: v.clusterId,
    nodeId: v.nodeId,
    alignmentBytes: v.alignmentBytes as number,
    walCapacityBytes: v.walCapacityBytes,
    snapshotCapacityBytes: v.snapshotCapacityBytes,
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
    || !isNonNegSafeInt(v.walEpoch)
    || !isNonNegSafeInt(v.truncationGen)
    || !isNonNegSafeInt(v.baseIndex)
    || !isNonNegSafeInt(v.baseTerm)
    || !isNonNegSafeInt(v.sealedLastIndex)
    || !isNonNegSafeInt(v.sealedEndOffset)
    || typeof v.sealedTailHash !== 'string' || !/^[0-9a-f]{64}$/u.test(v.sealedTailHash)
    || !isNonNegSafeInt(v.lastKnownTerm)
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
    || !isNonNegSafeInt(v.totalBytes)
    || typeof v.payloadSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(v.payloadSha256)
  ) {
    return null;
  }
  return {
    activeSnapshotSlot: v.activeSnapshotSlot,
    lastIncludedIndex: v.lastIncludedIndex,
    lastIncludedTerm: v.lastIncludedTerm,
    lastIncludedConfig: cfg,
    totalBytes: v.totalBytes,
    payloadSha256: v.payloadSha256,
  };
}

// ---------------------------------------------------------------------------
// Block-Aligned WAL Record Codec (B6 / CE-5)
// ---------------------------------------------------------------------------

function encodeEntryPayload(entry: StorageLogEntry): { kindCode: number; body: Uint8Array } {
  if (entry.kind === 'noop') return { kindCode: 2, body: new Uint8Array(0) };
  if (entry.kind === 'config') {
    return { kindCode: 3, body: encoder.encode(JSON.stringify(entry.config)) };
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
  block.set(hexToBytes(prevRecordHashHex), 44);
  block.set(body, WAL_REC_HEADER_BYTES);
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
  if (meta.sealedEndOffset === 0) {
    if (meta.sealedLastIndex !== meta.baseIndex || meta.sealedTailHash !== ZERO_HASH_HEX) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', 'empty sealed WAL contradicts wal-meta index/hash');
    }
    return { entries: [], anchors: [] };
  }

  const sealedBytes = handle.readAt(0, meta.sealedEndOffset);
  const entries: StorageLogEntry[] = [];
  const anchors: WalEntryAnchor[] = [];
  let offset = 0;
  let expectedIndex = meta.baseIndex + 1;
  let prevHashHex = ZERO_HASH_HEX;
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
    const recEpoch = Number(view.getBigUint64(8, true));
    const recTruncGen = Number(view.getBigUint64(16, true));
    const recIndex = Number(view.getBigUint64(24, true));
    const recTerm = Number(view.getBigUint64(32, true));
    const bodyLen = view.getUint32(40, true);
    const recPrevHashHex = bytesToHex(hdr.subarray(44, 76));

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
    // Padding zeros check catches bit-flips in padding bytes.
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
        `WAL truncationGen anomaly at ${String(offset)}: ${String(recTruncGen)} (prev=${String(prevTruncGen)}, meta=${String(meta.truncationGen)})`,
      );
    }
    if (recIndex !== expectedIndex) {
      throw new ClusterStorageError(
        'CLUSTER_CORRUPT_STORAGE',
        `WAL index discontinuity at ${String(offset)}: got ${String(recIndex)}, expected ${String(expectedIndex)}`,
      );
    }
    if (recPrevHashHex !== prevHashHex) {
      throw new ClusterStorageError(
        'CLUSTER_CORRUPT_STORAGE',
        `WAL prevRecordHash chain broken at index ${String(recIndex)}`,
      );
    }

    const entry = decodeEntryPayload(recIndex, recTerm, kindCode, recBytes.subarray(WAL_REC_HEADER_BYTES, WAL_REC_HEADER_BYTES + bodyLen));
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
    throw new ClusterStorageError(
      'CLUSTER_CORRUPT_STORAGE',
      `WAL sealed tail mismatch: expected index=${String(meta.sealedLastIndex)} hash=${meta.sealedTailHash}`,
    );
  }
  return { entries, anchors };
}

function detectUnsealedTailBytes(handle: BlockStorageHandle, sealedEndOffset: number, alignmentBytes: number): boolean {
  if (sealedEndOffset >= handle.size()) return false;
  const peekLen = Math.min(alignmentBytes, handle.size() - sealedEndOffset);
  const tail = handle.readAt(sealedEndOffset, peekLen);
  for (let i = 0; i < tail.length; i += 1) {
    if (tail[i] !== 0) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// RaftStorage Main Class
// ---------------------------------------------------------------------------

export class RaftStorage {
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
  #closed = false;

  private constructor(
    identity: NodeIdentityRecord,
    hardStateMeta: DualPairMetaFile<StorageHardState>,
    walMeta: DualPairMetaFile<StorageWalMeta>,
    snapshotMeta: DualPairMetaFile<StorageSnapshotMeta>,
    walHandles: readonly [BlockStorageHandle, BlockStorageHandle],
    snapshotHandles: readonly [BlockStorageHandle, BlockStorageHandle],
    entries: StorageLogEntry[],
    anchors: WalEntryAnchor[],
  ) {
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
   * One-time preallocated cluster storage initialization (ADR-019 §6.1 / I5).
   * Fails closed if any storage file already exists (never silently re-init).
   */
  static initialize(io: BlockStorageIO, options: InitStorageOptions): RaftStorage {
    const alignmentBytes = options.alignmentBytes ?? DEFAULT_ALIGNMENT;
    const walCapacityBytes = options.walCapacityBytes ?? DEFAULT_WAL_CAPACITY;
    const snapshotCapacityBytes = options.snapshotCapacityBytes ?? DEFAULT_SNAPSHOT_CAPACITY;
    const sectorBytes = options.physicalSectorSizeBytes ?? 4096;

    if (!isPowerOfTwoAtLeast4096(alignmentBytes)) {
      throw new ClusterStorageError('CLUSTER_STORAGE_CONFIG_INVALID', `alignmentBytes must be a power of 2 >= 4096, got ${String(alignmentBytes)}`);
    }
    // ADR-019 I5: physical torn-isolation unit must be <= alignmentBytes.
    if (!Number.isSafeInteger(sectorBytes) || sectorBytes < 512 || sectorBytes > alignmentBytes) {
      throw new ClusterStorageError(
        'CLUSTER_STORAGE_CONFIG_INVALID',
        `physicalSectorSizeBytes (${String(sectorBytes)}) exceeds alignmentBytes (${String(alignmentBytes)})`,
      );
    }
    if (walCapacityBytes < alignmentBytes * 2 || walCapacityBytes % alignmentBytes !== 0) {
      throw new ClusterStorageError('CLUSTER_STORAGE_CONFIG_INVALID', 'walCapacityBytes must be a positive multiple of alignmentBytes (>= 2 blocks)');
    }
    if (snapshotCapacityBytes < alignmentBytes || snapshotCapacityBytes % alignmentBytes !== 0) {
      throw new ClusterStorageError('CLUSTER_STORAGE_CONFIG_INVALID', 'snapshotCapacityBytes must be a positive multiple of alignmentBytes');
    }
    if (options.clusterId.length === 0 || options.nodeId.length === 0) {
      throw new ClusterStorageError('CLUSTER_STORAGE_CONFIG_INVALID', 'clusterId and nodeId must be non-empty');
    }

    // Fail closed if ANY file already exists (I5: never silently re-init partial/corrupt dir).
    for (const file of STORAGE_FILE_NAMES) {
      if (io.exists(file)) {
        throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `cannot initialize: ${file} already exists`);
      }
    }

    const identity: NodeIdentityRecord = {
      formatVersion: FORMAT_VERSION,
      clusterId: options.clusterId,
      nodeId: options.nodeId,
      alignmentBytes,
      walCapacityBytes,
      snapshotCapacityBytes,
    };

    const idHandle = io.createPreallocated('node-identity.bin', alignmentBytes);
    const idSlot = encodeMetaSlot(MAGIC_IDENTITY, alignmentBytes, 0, 1, identity);
    idHandle.writeAt(0, idSlot);
    idHandle.fsync();
    idHandle.close();

    const hsHandle = io.createPreallocated('hardstate.bin', 4 * alignmentBytes);
    const wmHandle = io.createPreallocated('wal-meta.bin', 4 * alignmentBytes);
    const smHandle = io.createPreallocated('snapshot-meta.bin', 4 * alignmentBytes);
    const walA = io.createPreallocated('wal-a.bin', walCapacityBytes);
    const walB = io.createPreallocated('wal-b.bin', walCapacityBytes);
    const snapA = io.createPreallocated('snapshot-a.bin', snapshotCapacityBytes);
    const snapB = io.createPreallocated('snapshot-b.bin', snapshotCapacityBytes);

    const hsMeta = DualPairMetaFile.initialize(
      'hardstate.bin',
      hsHandle,
      MAGIC_HARDSTATE,
      alignmentBytes,
      validateHardStatePayload,
      { currentTerm: 0, votedFor: null },
    );
    const wmMeta = DualPairMetaFile.initialize<StorageWalMeta>(
      'wal-meta.bin',
      wmHandle,
      MAGIC_WAL_META,
      alignmentBytes,
      validateWalMetaPayload,
      {
        activeWalSlot: 0,
        walEpoch: 1,
        truncationGen: 0,
        baseIndex: 0,
        baseTerm: 0,
        sealedLastIndex: 0,
        sealedEndOffset: 0,
        sealedTailHash: ZERO_HASH_HEX,
        lastKnownTerm: 0,
      },
    );
    const smMeta = DualPairMetaFile.initialize<StorageSnapshotMeta>(
      'snapshot-meta.bin',
      smHandle,
      MAGIC_SNAP_META,
      alignmentBytes,
      validateSnapshotMetaPayload,
      {
        activeSnapshotSlot: 0,
        lastIncludedIndex: 0,
        lastIncludedTerm: 0,
        lastIncludedConfig: options.initialConfig,
        totalBytes: 0,
        payloadSha256: ZERO_HASH_HEX,
      },
    );

    // One-time init directory sync & read-back verification (I5).
    io.syncDirectoryInitOnly();
    return new RaftStorage(identity, hsMeta, wmMeta, smMeta, [walA, walB], [snapA, snapB], [], []);
  }

  /**
   * Open existing preallocated storage, run provable 2x2 recovery on all three
   * authoritative metadata files, verify cross-file invariants, reconcile any
   * interrupted Phase A -> Phase B snapshot/WAL switch, and validate the entire
   * sealed WAL region [0, sealedEndOffset).
   */
  static open(
    io: BlockStorageIO,
    options: OpenStorageOptions = {},
  ): { readonly storage: RaftStorage; readonly recovery: StorageRecoveryResult } {
    // I5: every fixed file must exist; missing file is fail-stop (never recreate with same node_id).
    for (const file of STORAGE_FILE_NAMES) {
      if (!io.exists(file)) {
        throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `missing required preallocated file ${file}`);
      }
    }

    const idHandle = io.openExisting('node-identity.bin');
    let identity: NodeIdentityRecord;
    try {
      const idSize = idHandle.size();
      if (!isPowerOfTwoAtLeast4096(idSize)) {
        throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `invalid node-identity.bin size ${String(idSize)}`);
      }
      const parsedId = decodeMetaSlot(idHandle.readAt(0, idSize), MAGIC_IDENTITY, 0, validateIdentityPayload);
      if (!parsedId.ok || parsedId.payload.alignmentBytes !== idSize) {
        throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', 'node-identity.bin checksum or alignment invalid');
      }
      identity = parsedId.payload;
    } finally {
      idHandle.close();
    }

    const sectorBytes = options.physicalSectorSizeBytes ?? 4096;
    if (!Number.isSafeInteger(sectorBytes) || sectorBytes > identity.alignmentBytes) {
      throw new ClusterStorageError(
        'CLUSTER_STORAGE_CONFIG_INVALID',
        `physicalSectorSizeBytes (${String(sectorBytes)}) exceeds storage alignmentBytes (${String(identity.alignmentBytes)})`,
      );
    }

    const hsHandle = io.openExisting('hardstate.bin');
    const wmHandle = io.openExisting('wal-meta.bin');
    const smHandle = io.openExisting('snapshot-meta.bin');
    const walA = io.openExisting('wal-a.bin');
    const walB = io.openExisting('wal-b.bin');
    const snapA = io.openExisting('snapshot-a.bin');
    const snapB = io.openExisting('snapshot-b.bin');

    const closeAll = (): void => {
      hsHandle.close();
      wmHandle.close();
      smHandle.close();
      walA.close();
      walB.close();
      snapA.close();
      snapB.close();
    };

    try {
      if (walA.size() !== identity.walCapacityBytes || walB.size() !== identity.walCapacityBytes) {
        throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', 'WAL preallocated size mismatch');
      }
      if (snapA.size() !== identity.snapshotCapacityBytes || snapB.size() !== identity.snapshotCapacityBytes) {
        throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', 'Snapshot preallocated size mismatch');
      }

      const repairedMetaFiles: string[] = [];
      const hsRec = DualPairMetaFile.recover('hardstate.bin', hsHandle, MAGIC_HARDSTATE, identity.alignmentBytes, validateHardStatePayload);
      if (hsRec.repaired) repairedMetaFiles.push('hardstate.bin');
      const wmRec = DualPairMetaFile.recover('wal-meta.bin', wmHandle, MAGIC_WAL_META, identity.alignmentBytes, validateWalMetaPayload);
      if (wmRec.repaired) repairedMetaFiles.push('wal-meta.bin');
      const smRec = DualPairMetaFile.recover('snapshot-meta.bin', smHandle, MAGIC_SNAP_META, identity.alignmentBytes, validateSnapshotMetaPayload);
      if (smRec.repaired) repairedMetaFiles.push('snapshot-meta.bin');

      const walHandles: readonly [BlockStorageHandle, BlockStorageHandle] = [walA, walB];
      const snapHandles: readonly [BlockStorageHandle, BlockStorageHandle] = [snapA, snapB];

      // Verify active snapshot payload integrity when a non-empty snapshot exists.
      const snapMeta = smRec.meta.value;
      if (snapMeta.lastIncludedIndex > 0) {
        if (snapMeta.totalBytes > identity.snapshotCapacityBytes) {
          throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', 'snapshot totalBytes exceeds capacity');
        }
        const snapBytes = snapHandles[snapMeta.activeSnapshotSlot].readAt(0, snapMeta.totalBytes);
        const actualSha = bytesToHex(sha256Bytes(snapBytes));
        if (actualSha !== snapMeta.payloadSha256) {
          throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', 'active snapshot payload SHA-256 mismatch');
        }
      }

      // Scan sealed WAL region [0, sealedEndOffset) strictly; detect unsealed tail beyond it.
      const activeWal = walHandles[wmRec.meta.value.activeWalSlot];
      const unsealedTailDetected = detectUnsealedTailBytes(activeWal, wmRec.meta.value.sealedEndOffset, identity.alignmentBytes);
      let { entries, anchors } = scanSealedWalRegion(activeWal, identity.alignmentBytes, wmRec.meta.value);

      // Cross-file term monotonicity check (ADR-019 §6.1 / §6.3 / CE-8):
      // HardState fsync strictly precedes wal-meta and snapshot-meta, so hardState.currentTerm
      // must be >= every term in snapshot-meta, wal-meta, and sealed WAL entries.
      const maxEntryTerm = entries.reduce((acc, e) => Math.max(acc, e.term), 0);
      const maxCrossTerm = Math.max(wmRec.meta.value.lastKnownTerm, snapMeta.lastIncludedTerm, maxEntryTerm);
      if (hsRec.meta.value.currentTerm < maxCrossTerm) {
        throw new ClusterStorageError(
          'CLUSTER_CORRUPT_STORAGE',
          `cross-file term contradiction: hardState.currentTerm=${String(hsRec.meta.value.currentTerm)} < maxWalOrSnapTerm=${String(maxCrossTerm)}`,
        );
      }

      const storage = new RaftStorage(
        identity,
        hsRec.meta,
        wmRec.meta,
        smRec.meta,
        walHandles,
        snapHandles,
        entries,
        anchors,
      );

      // B4 / B6 Phase A -> Phase B crash reconciliation:
      // If snapshot-meta advanced past wal-meta.baseIndex (crash between Phase A and Phase B),
      // finish switching onto the inactive WAL slot preserving any matching suffix > snapshotIndex.
      let reconciledSnapshotWalSwitch = false;
      if (snapMeta.lastIncludedIndex > wmRec.meta.value.baseIndex) {
        // Only retain log entries > lastIncludedIndex if the pivot entry matches lastIncludedTerm
        // (Raft Figure 13 rule 6 / ADR-019 B4); otherwise discard divergent fork entries.
        const pivot = entries.find((e) => e.index === snapMeta.lastIncludedIndex);
        const suffix = pivot !== undefined && pivot.term === snapMeta.lastIncludedTerm
          ? entries.filter((e) => e.index > snapMeta.lastIncludedIndex)
          : [];
        storage.#switchWalForSnapshot(snapMeta, suffix);
        entries = [...storage.#entries];
        anchors = [...storage.#anchors];
        reconciledSnapshotWalSwitch = true;
      } else if (snapMeta.lastIncludedIndex < wmRec.meta.value.baseIndex) {
        throw new ClusterStorageError(
          'CLUSTER_CORRUPT_STORAGE',
          `WAL baseIndex (${String(wmRec.meta.value.baseIndex)}) ahead of snapshotIndex (${String(snapMeta.lastIncludedIndex)})`,
        );
      }

      return {
        storage,
        recovery: {
          identity,
          hardState: storage.hardState,
          walMeta: storage.walMeta,
          snapshotMeta: storage.snapshotMeta,
          entries: [...storage.#entries],
          unsealedTailDetected,
          reconciledSnapshotWalSwitch,
          repairedMetaFiles,
        },
      };
    } catch (error) {
      closeAll();
      throw error;
    }
  }

  get identity(): NodeIdentityRecord {
    return this.#identity;
  }

  get hardState(): StorageHardState {
    return this.#hardStateMeta.value;
  }

  get walMeta(): StorageWalMeta {
    return this.#walMeta.value;
  }

  get snapshotMeta(): StorageSnapshotMeta {
    return this.#snapshotMeta.value;
  }

  get entries(): readonly StorageLogEntry[] {
    return this.#entries;
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', 'RaftStorage is closed');
    }
  }

  /** Persist HardState via 2x2 dual-pair protocol (always before dependent WAL/snapshot writes). */
  persistHardState(next: StorageHardState): number {
    this.#assertOpen();
    if (!isNonNegSafeInt(next.currentTerm)) {
      throw new ClusterStorageError('CLUSTER_STORAGE_CONFIG_INVALID', 'currentTerm must be a non-negative integer');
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
    return this.#hardStateMeta.write({ currentTerm: next.currentTerm, votedFor: next.votedFor });
  }

  /**
   * Append entries using strict two-step WAL sealing (B6 / CE-5):
   *   Step 1: write aligned records at sealedEndOffset + fsync(active WAL)
   *   Step 2: write updated 2x2 wal-meta + fsync(wal-meta)
   */
  appendEntries(newEntries: readonly StorageLogEntry[]): StorageWalMeta {
    this.#assertOpen();
    if (newEntries.length === 0) return this.#walMeta.value;

    const meta = this.#walMeta.value;
    const align = this.#identity.alignmentBytes;
    let expectedIndex = meta.sealedLastIndex + 1;
    let prevHashHex = meta.sealedTailHash;
    let maxTerm = meta.lastKnownTerm;

    const encodedBlocks: Array<{ block: Uint8Array; anchor: WalEntryAnchor; entry: StorageLogEntry }> = [];
    let nextOffset = meta.sealedEndOffset;

    for (const entry of newEntries) {
      if (entry.index !== expectedIndex) {
        throw new ClusterStorageError(
          'CLUSTER_CORRUPT_STORAGE',
          `non-contiguous append index: expected ${String(expectedIndex)}, got ${String(entry.index)}`,
        );
      }
      if (entry.term > this.#hardStateMeta.value.currentTerm) {
        throw new ClusterStorageError(
          'CLUSTER_CORRUPT_STORAGE',
          `entry term ${String(entry.term)} exceeds persisted HardState term ${String(this.#hardStateMeta.value.currentTerm)} (violates HardState-before-WAL ordering)`,
        );
      }
      const { block, recordHashHex } = encodeWalRecord(align, meta.walEpoch, meta.truncationGen, prevHashHex, entry);
      nextOffset += block.length;
      if (nextOffset > this.#identity.walCapacityBytes) {
        throw new ClusterStorageError(
          'CLUSTER_WAL_FULL',
          `WAL capacity exceeded (${String(nextOffset)} > ${String(this.#identity.walCapacityBytes)}); snapshot compaction required`,
        );
      }
      encodedBlocks.push({
        block,
        anchor: { index: entry.index, term: entry.term, endOffset: nextOffset, recordHashHex },
        entry,
      });
      expectedIndex += 1;
      prevHashHex = recordHashHex;
      if (entry.term > maxTerm) maxTerm = entry.term;
    }

    // Step 1: Write all aligned blocks to active WAL and fsync WAL BEFORE updating wal-meta!
    const activeWal = this.#walHandles[meta.activeWalSlot];
    let writePos = meta.sealedEndOffset;
    for (const item of encodedBlocks) {
      activeWal.writeAt(writePos, item.block);
      writePos += item.block.length;
    }
    activeWal.fsync();

    // Step 2: Publish sealed boundary via 2x2 wal-meta + fsync.
    const nextMeta: StorageWalMeta = {
      ...meta,
      sealedLastIndex: expectedIndex - 1,
      sealedEndOffset: nextOffset,
      sealedTailHash: prevHashHex,
      lastKnownTerm: maxTerm,
    };
    this.#walMeta.write(nextMeta);

    for (const item of encodedBlocks) {
      this.#entries.push(item.entry);
      this.#anchors.push(item.anchor);
    }
    return nextMeta;
  }

  /**
   * Truncate WAL logically to `keepIndex` (zero file resize/rename), bumping
   * `truncationGen` and publishing the new sealed boundary via 2x2 wal-meta.
   */
  truncateLog(keepIndex: number): StorageWalMeta {
    this.#assertOpen();
    const meta = this.#walMeta.value;
    if (keepIndex < meta.baseIndex || keepIndex > meta.sealedLastIndex) {
      throw new ClusterStorageError(
        'CLUSTER_CORRUPT_STORAGE',
        `truncate keepIndex (${String(keepIndex)}) outside [${String(meta.baseIndex)}, ${String(meta.sealedLastIndex)}]`,
      );
    }
    const keepCount = keepIndex - meta.baseIndex;
    const newTail = keepCount === 0 ? undefined : this.#anchors[keepCount - 1];
    const nextEndOffset = newTail === undefined ? 0 : newTail.endOffset;
    const nextTailHash = newTail === undefined ? ZERO_HASH_HEX : newTail.recordHashHex;

    const nextMeta: StorageWalMeta = {
      ...meta,
      truncationGen: meta.truncationGen + 1,
      sealedLastIndex: keepIndex,
      sealedEndOffset: nextEndOffset,
      sealedTailHash: nextTailHash,
    };
    this.#walMeta.write(nextMeta);
    this.#entries = this.#entries.slice(0, keepCount);
    this.#anchors.length = keepCount;
    return nextMeta;
  }

  /** Stage a snapshot chunk into the inactive preallocated snapshot slot (zero runtime create/rename). */
  writeSnapshotChunk(transferId: string, offset: number, data: Uint8Array): void {
    this.#assertOpen();
    const inactiveSlot: 0 | 1 = this.#snapshotMeta.value.activeSnapshotSlot === 0 ? 1 : 0;
    if (offset === 0) {
      this.#stagedSnapshotSlot = inactiveSlot;
      this.#stagedTransferId = transferId;
    } else if (this.#stagedTransferId !== transferId || this.#stagedSnapshotSlot !== inactiveSlot) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `snapshot stage transferId mismatch (${transferId})`);
    }
    if (offset < 0 || offset + data.length > this.#identity.snapshotCapacityBytes) {
      throw new ClusterStorageError('CLUSTER_SNAPSHOT_TOO_LARGE', 'snapshot exceeds preallocated snapshot capacity');
    }
    this.#snapshotHandles[inactiveSlot].writeAt(offset, data);
  }

  /** Fsync the staged snapshot slot and compute its verified SHA-256 over [0, totalBytes). */
  finalizeSnapshotStage(transferId: string, totalBytes: number): string {
    this.#assertOpen();
    const inactiveSlot: 0 | 1 = this.#snapshotMeta.value.activeSnapshotSlot === 0 ? 1 : 0;
    if (this.#stagedTransferId !== transferId || this.#stagedSnapshotSlot !== inactiveSlot) {
      throw new ClusterStorageError('CLUSTER_CORRUPT_STORAGE', `no active snapshot stage for ${transferId}`);
    }
    if (totalBytes < 0 || totalBytes > this.#identity.snapshotCapacityBytes) {
      throw new ClusterStorageError('CLUSTER_SNAPSHOT_TOO_LARGE', 'snapshot totalBytes exceeds capacity');
    }
    const handle = this.#snapshotHandles[inactiveSlot];
    handle.fsync();
    const payload = totalBytes === 0 ? new Uint8Array(0) : handle.readAt(0, totalBytes);
    return bytesToHex(sha256Bytes(payload));
  }

  abortSnapshotStage(): void {
    this.#stagedSnapshotSlot = null;
    this.#stagedTransferId = null;
  }

  /**
   * Two-phase atomic snapshot publish + dual-WAL switch (ADR-019 B4 / B6):
   *   Phase A: publish 2x2 snapshot-meta pointing to staged inactive snapshot slot.
   *   Phase B: write retained log suffix into inactive WAL slot + fsync + publish 2x2 wal-meta.
   * Exposed hook `stopAfterPhaseA` allows deterministic crash testing of recovery reconciliation!
   */
  publishSnapshot(
    transferId: string,
    metadata: StorageSnapshotMetadata,
    retainedSuffix: readonly StorageLogEntry[],
    options?: { readonly stopAfterPhaseAForTest?: boolean },
  ): { readonly snapshotMeta: StorageSnapshotMeta; readonly walMeta: StorageWalMeta } {
    this.#assertOpen();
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

    const inactiveSlot: 0 | 1 = this.#snapshotMeta.value.activeSnapshotSlot === 0 ? 1 : 0;
    const nextSnapMeta: StorageSnapshotMeta = {
      activeSnapshotSlot: inactiveSlot,
      lastIncludedIndex: metadata.lastIncludedIndex,
      lastIncludedTerm: metadata.lastIncludedTerm,
      lastIncludedConfig: metadata.lastIncludedConfig,
      totalBytes: metadata.totalBytes,
      payloadSha256: metadata.payloadSha256,
    };

    // Phase A: publish snapshot-meta (2x2 dual-pair + fsync).
    this.#snapshotMeta.write(nextSnapMeta);
    this.#stagedSnapshotSlot = null;
    this.#stagedTransferId = null;

    if (options?.stopAfterPhaseAForTest === true) {
      return { snapshotMeta: nextSnapMeta, walMeta: this.#walMeta.value };
    }

    // Phase B: switch to inactive WAL slot, copy retained suffix, seal wal-meta.
    const nextWalMeta = this.#switchWalForSnapshot(nextSnapMeta, retainedSuffix);
    return { snapshotMeta: nextSnapMeta, walMeta: nextWalMeta };
  }

  readActiveSnapshotPayload(): Uint8Array {
    this.#assertOpen();
    const meta = this.#snapshotMeta.value;
    if (meta.totalBytes === 0) return new Uint8Array(0);
    return this.#snapshotHandles[meta.activeSnapshotSlot].readAt(0, meta.totalBytes);
  }

  #switchWalForSnapshot(
    snapMeta: StorageSnapshotMeta,
    retainedSuffix: readonly StorageLogEntry[],
  ): StorageWalMeta {
    const oldWalMeta = this.#walMeta.value;
    const nextSlot: 0 | 1 = oldWalMeta.activeWalSlot === 0 ? 1 : 0;
    const nextEpoch = oldWalMeta.walEpoch + 1;
    const nextTruncGen = oldWalMeta.truncationGen + 1;
    const align = this.#identity.alignmentBytes;
    const nextWalHandle = this.#walHandles[nextSlot];

    let offset = 0;
    let prevHashHex = ZERO_HASH_HEX;
    let expectedIndex = snapMeta.lastIncludedIndex + 1;
    let maxTerm = Math.max(oldWalMeta.lastKnownTerm, snapMeta.lastIncludedTerm);
    const nextEntries: StorageLogEntry[] = [];
    const nextAnchors: WalEntryAnchor[] = [];

    for (const entry of retainedSuffix) {
      if (entry.index !== expectedIndex) {
        throw new ClusterStorageError(
          'CLUSTER_CORRUPT_STORAGE',
          `retained suffix index mismatch: expected ${String(expectedIndex)}, got ${String(entry.index)}`,
        );
      }
      const { block, recordHashHex } = encodeWalRecord(align, nextEpoch, nextTruncGen, prevHashHex, entry);
      if (offset + block.length > this.#identity.walCapacityBytes) {
        throw new ClusterStorageError('CLUSTER_WAL_FULL', 'retained suffix exceeds WAL capacity during snapshot switch');
      }
      nextWalHandle.writeAt(offset, block);
      offset += block.length;
      nextEntries.push(entry);
      nextAnchors.push({ index: entry.index, term: entry.term, endOffset: offset, recordHashHex });
      prevHashHex = recordHashHex;
      expectedIndex += 1;
      if (entry.term > maxTerm) maxTerm = entry.term;
    }

    // Zero the next aligned block past sealedEndOffset so stale bytes from an older epoch do not look like unsealed data.
    if (offset < this.#identity.walCapacityBytes) {
      const zeroLen = Math.min(align, this.#identity.walCapacityBytes - offset);
      nextWalHandle.writeAt(offset, new Uint8Array(zeroLen));
    }
    nextWalHandle.fsync();

    const nextWalMeta: StorageWalMeta = {
      activeWalSlot: nextSlot,
      walEpoch: nextEpoch,
      truncationGen: nextTruncGen,
      baseIndex: snapMeta.lastIncludedIndex,
      baseTerm: snapMeta.lastIncludedTerm,
      sealedLastIndex: expectedIndex - 1,
      sealedEndOffset: offset,
      sealedTailHash: prevHashHex,
      lastKnownTerm: maxTerm,
    };
    this.#walMeta.write(nextWalMeta);
    this.#entries = nextEntries;
    this.#anchors.length = 0;
    this.#anchors.push(...nextAnchors);
    return nextWalMeta;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#hardStateMeta.close();
    this.#walMeta.close();
    this.#snapshotMeta.close();
    this.#walHandles[0].close();
    this.#walHandles[1].close();
    this.#snapshotHandles[0].close();
    this.#snapshotHandles[1].close();
  }
}
