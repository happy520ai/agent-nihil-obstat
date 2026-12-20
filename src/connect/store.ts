import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { sha256Hex } from './canonical.ts';
import { ConnectStoreError, ConnectTamperError } from './errors.ts';
import { assertRealDirectory, assertSafeExistingDirectory, assertSafeRelative, ensureSafeDirectory, safeChild } from './paths.ts';
import type { ConnectCheckpoint, ConnectCurrent, ConnectManifest, ManifestVersion, StoredSnapshot } from './types.ts';

export const CONNECT_DIR_REL = '.ano/connect';

type BlobWorkerOutcome = { readonly ok: true } | { readonly ok: false; readonly index: number; readonly kind: 'missing' | 'symlink' | 'hash' };
export interface BlobVerifyWorkerLike {
  once(event: 'message', listener: (message: unknown) => void): this;
  once(event: 'error', listener: (error: Error) => void): this;
  once(event: 'exit', listener: (code: number) => void): this;
  terminate(): Promise<number>;
}

export interface BlobVerifyWorkerOptions {
  readonly workerFactory?: (source: string, options: { eval: true; execArgv: string[]; workerData: { entries: readonly { index: number; path: string; hash: string }[] } }) => BlobVerifyWorkerLike;
}

function runBlobWorker(
  entries: readonly { readonly index: number; readonly path: string; readonly hash: string }[],
  options: BlobVerifyWorkerOptions = {},
): Promise<BlobWorkerOutcome | undefined> {
  return new Promise((resolveOutcome) => {
    let worker: BlobVerifyWorkerLike;
    try {
      const execArgv = process.execArgv.filter((arg, index, args) => arg !== '--input-type'
        && !arg.startsWith('--input-type=') && args[index - 1] !== '--input-type');
      const workerOptions = { eval: true as const, execArgv, workerData: { entries } };
      worker = options.workerFactory === undefined
        ? new Worker(BLOB_VERIFY_WORKER_SOURCE, workerOptions)
        : options.workerFactory(BLOB_VERIFY_WORKER_SOURCE, workerOptions);
    } catch {
      resolveOutcome(undefined);
      return;
    }
    let settled = false;
    const timer = setTimeout(() => finish(undefined), BLOB_VERIFY_WORKER_TIMEOUT_MS);
    const finish = (outcome: BlobWorkerOutcome | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate().then(
        () => resolveOutcome(outcome),
        () => resolveOutcome(undefined),
      );
    };
    worker.once('message', (message: unknown) => {
      if (message !== null && typeof message === 'object' && 'ok' in message
        && (message as { ok?: unknown }).ok === true) finish({ ok: true });
      else if (message !== null && typeof message === 'object' && 'ok' in message
        && (message as { ok?: unknown }).ok === false
        && 'index' in message && Number.isInteger((message as { index?: unknown }).index)
        && entries.some((entry) => entry.index === Number((message as { index?: unknown }).index))
        && 'kind' in message && ['missing', 'symlink', 'hash'].includes(String((message as { kind?: unknown }).kind))) {
        finish(message as BlobWorkerOutcome);
      } else finish(undefined);
    });
    worker.once('error', () => finish(undefined));
    worker.once('exit', (code) => { if (code !== 0 || !settled) finish(undefined); });
  });
}

/** In-flight blob reads during async snapshot verification; bounded to avoid fd spikes. */
const BLOB_VERIFY_CONCURRENCY = 16;
const BLOB_VERIFY_WORKER_MIN_FILES = 128;
const BLOB_VERIFY_WORKER_MAX = 8;
const BLOB_VERIFY_WORKER_TIMEOUT_MS = 120_000;

const BLOB_VERIFY_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { createHash } = require('node:crypto');
const { lstatSync, readFileSync } = require('node:fs');
function verify(entries) {
  for (const entry of entries) {
    let stats;
    try { stats = lstatSync(entry.path); }
    catch { parentPort.postMessage({ ok: false, index: entry.index, kind: 'missing' }); return; }
    if (stats.isSymbolicLink()) { parentPort.postMessage({ ok: false, index: entry.index, kind: 'symlink' }); return; }
    if (!stats.isFile()) { parentPort.postMessage({ ok: false, index: entry.index, kind: 'missing' }); return; }
    let content;
    try { content = readFileSync(entry.path); }
    catch { parentPort.postMessage({ ok: false, index: entry.index, kind: 'missing' }); return; }
    const actual = createHash('sha256').update(content).digest('hex');
    if (actual !== entry.hash) { parentPort.postMessage({ ok: false, index: entry.index, kind: 'hash' }); return; }
  }
  parentPort.postMessage({ ok: true });
}
verify(workerData.entries);
`;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ConnectStoreError(`${label} must be a non-empty string`);
  }
  return value;
}

function requireHash(value: unknown, label: string): string {
  const hash = requireString(value, label);
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new ConnectTamperError(`${label} is not a sha256 hex digest: ${hash}`);
  return hash;
}

export interface SnapshotLoad {
  snapshot: StoredSnapshot;
  hash: string;
  path: string;
}


/**
 * Content-addressed, append-only connect store:
 *   .ano/connect/blobs/<sha256>                 raw immutable file bytes
 *   .ano/connect/snapshots/<connectionId>/<digest>.json
 *   .ano/connect/connections/<connectionId>/manifest.json
 *   .ano/connect/current.json                   atomic active pointer
 *   .ano/connect/checkpoints/<runId>.json       batch staging checkpoint
 */
export class ConnectStore {
  readonly root: string;
  readonly baseDir: string;

  constructor(root: string) {
    this.root = resolve(root);
    this.baseDir = safeChild(this.root, '.ano', 'connect');
  }

  /** Create and validate the store layout. Writes only inside the authorized root. */
  prepare(): void {
    assertRealDirectory(this.root, 'Project root');
    const anoDir = safeChild(this.root, '.ano');
    if (existsSync(anoDir)) {
      assertRealDirectory(anoDir, '.ano');
    } else {
      ensureSafeDirectory(anoDir, this.root);
    }
    ensureSafeDirectory(this.baseDir, this.root);
    ensureSafeDirectory(safeChild(this.baseDir, 'blobs'), this.root);
    ensureSafeDirectory(safeChild(this.baseDir, 'snapshots'), this.root);
    ensureSafeDirectory(safeChild(this.baseDir, 'connections'), this.root);
    ensureSafeDirectory(safeChild(this.baseDir, 'checkpoints'), this.root);
  }

  get lockPath(): string {
    return safeChild(this.baseDir, 'lock');
  }

  get currentPath(): string {
    return safeChild(this.baseDir, 'current.json');
  }

  connectionDir(connectionId: string): string {
    return safeChild(this.baseDir, 'connections', connectionId);
  }

  manifestPath(connectionId: string): string {
    return safeChild(this.connectionDir(connectionId), 'manifest.json');
  }

  snapshotPath(connectionId: string, sourceDigest: string): string {
    return safeChild(this.baseDir, 'snapshots', connectionId, `${sourceDigest}.json`);
  }

  checkpointPath(runId: string): string {
    return safeChild(this.baseDir, 'checkpoints', `${runId}.json`);
  }

  toRootRelative(absolute: string): string {
    return relative(this.root, absolute).split(sep).join('/');
  }

  /** Refuse to read through any symlinked parent component or terminal link. */
  private assertSafeFile(path: string): void {
    assertSafeExistingDirectory(dirname(path), this.root);
    let stats;
    try {
      stats = lstatSync(path);
    } catch {
      return; // absence is reported by the caller
    }
    if (stats.isSymbolicLink()) {
      throw new ConnectStoreError(`Refusing to read through a symbolic link/junction: ${this.toRootRelative(path)}`);
    }
  }

  readJsonFile(path: string): unknown {
    this.assertSafeFile(path);
    let raw: Buffer;
    try {
      raw = readFileSync(path);
    } catch {
      throw new ConnectStoreError(`Missing connect store file: ${this.toRootRelative(path)}`);
    }
    try {
      return JSON.parse(raw.toString('utf8')) as unknown;
    } catch (error) {
      throw new ConnectTamperError(`Connect store file is not valid JSON: ${this.toRootRelative(path)} (${error instanceof Error ? error.message : String(error)})`);
    }
  }

  writeAtomic(path: string, data: string | Buffer): void {
    assertSafeExistingDirectory(dirname(path), this.root);
    if (existsSync(path)) {
      if (lstatSync(path).isSymbolicLink()) {
        throw new ConnectStoreError(`Refusing to replace a symbolic link: ${this.toRootRelative(path)}`);
      }
    }
    const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
    const descriptor = openSync(temp, 'wx');
    try {
      const payload = typeof data === 'string' ? Buffer.from(data) : data;
      writeSync(descriptor, payload);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    try {
      renameSync(temp, path);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* best effort */ }
      throw error;
    }
  }

  // ---- current pointer -------------------------------------------------

  readCurrent(): ConnectCurrent | null {
    if (!existsSync(this.currentPath)) return null;
    const value = this.readJsonFile(this.currentPath);
    if (!isObject(value) || value.schema !== 'ano.connect-current/1') {
      throw new ConnectTamperError('Connect current pointer has an unknown schema');
    }
    return value as unknown as ConnectCurrent;
  }

  writeCurrent(current: ConnectCurrent): void {
    this.writeAtomic(this.currentPath, `${JSON.stringify(current, null, 2)}\n`);
  }

  // ---- manifest -------------------------------------------------------

  readManifest(connectionId: string): ConnectManifest {
    const path = this.manifestPath(connectionId);
    const value = this.readJsonFile(path);
    if (!isObject(value) || value.schema !== 'ano.connect-manifest/1') {
      throw new ConnectTamperError(`Connect manifest has an unknown schema: ${this.toRootRelative(path)}`);
    }
    if (requireString(value.connectionId, 'manifest.connectionId') !== connectionId) {
      throw new ConnectTamperError('Connect manifest connectionId mismatch');
    }
    return value as unknown as ConnectManifest;
  }

  writeManifest(manifest: ConnectManifest): void {
    this.writeAtomic(this.ensureParent(this.manifestPath(manifest.connectionId)), `${JSON.stringify(manifest, null, 2)}\n`);
  }

  listConnectionIds(): string[] {
    const dir = safeChild(this.baseDir, 'connections');
    if (!existsSync(dir)) return [];
    assertSafeExistingDirectory(dir, this.root);
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => {
        if (entry.isSymbolicLink()) {
          throw new ConnectStoreError(`Refusing to traverse a symbolic link/junction in the connect store: ${entry.name}`);
        }
        return entry.isDirectory();
      })
      .map((entry) => entry.name)
      .sort();
  }

  // ---- snapshots ------------------------------------------------------

  readSnapshotBytes(connectionId: string, sourceDigest: string): { readonly path: string; readonly raw: Buffer; readonly hash: string } {
    const path = this.snapshotPath(connectionId, sourceDigest);
    if (!existsSync(path)) throw new ConnectStoreError(`Missing connect snapshot for digest ${sourceDigest}`);
    this.assertSafeFile(path);
    let raw: Buffer;
    try { raw = readFileSync(path); }
    catch { throw new ConnectStoreError(`Cannot read connect snapshot for digest ${sourceDigest}`); }
    return { path, raw, hash: sha256Hex(raw) };
  }

  parseSnapshotBytes(connectionId: string, sourceDigest: string, raw: Buffer, hash: string, path: string): SnapshotLoad {
    let parsed: unknown;
    try { parsed = JSON.parse(raw.toString('utf8')) as unknown; }
    catch (error) {
      throw new ConnectTamperError(`Connect snapshot is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!isObject(parsed) || parsed.schema !== 'ano.connect-snapshot/1') {
      throw new ConnectTamperError('Connect snapshot has an unknown schema');
    }
    const snapshot = parsed as unknown as StoredSnapshot;
    if (snapshot.sourceDigest !== sourceDigest) throw new ConnectTamperError(`Snapshot digest mismatch: expected ${sourceDigest}`);
    if (snapshot.connectionId !== connectionId) throw new ConnectTamperError(`Snapshot connection mismatch: expected ${connectionId}`);
    return { snapshot, hash, path };
  }

  loadSnapshot(connectionId: string, sourceDigest: string): SnapshotLoad {
    const loaded = this.readSnapshotBytes(connectionId, sourceDigest);
    return this.parseSnapshotBytes(connectionId, sourceDigest, loaded.raw, loaded.hash, loaded.path);
  }

  writeSnapshot(connectionId: string, snapshot: StoredSnapshot): { path: string; hash: string; existed: boolean } {
    const path = this.ensureParent(this.snapshotPath(connectionId, snapshot.sourceDigest));
    const data = `${JSON.stringify(snapshot, null, 2)}\n`;
    const nextHash = sha256Hex(data);
    if (existsSync(path)) {
      let existing: Buffer;
      try {
        existing = readFileSync(path);
      } catch {
        throw new ConnectStoreError(`Cannot read existing snapshot: ${this.toRootRelative(path)}`);
      }
      const existingHash = sha256Hex(existing);
      if (existingHash !== nextHash) {
        throw new ConnectTamperError(`Snapshot already exists with different content: ${this.toRootRelative(path)}`);
      }
      return { path, hash: existingHash, existed: true };
    }
    this.writeAtomic(path, data);
    return { path, hash: nextHash, existed: false };
  }

  verifySnapshotFiles(snapshot: StoredSnapshot): void {
    for (const file of snapshot.files) this.readBlob(file.hash);
  }

  /**
   * Parallel verification of snapshot blobs with the same path and digest
   * proofs as the synchronous reader. Reads remain bounded and every byte is
   * still hashed; the first invalid blob fails closed.
   */
  async verifySnapshotFilesAsync(snapshot: StoredSnapshot, options: BlobVerifyWorkerOptions = {}): Promise<void> {
    await this.verifyBlobHashesAsync(snapshot.files.map(file => file.hash), options);
  }

  private async verifyBlobHashesWithWorkers(hashes: readonly string[], paths: readonly string[], options: BlobVerifyWorkerOptions): Promise<boolean> {
    const workerCount = Math.min(BLOB_VERIFY_WORKER_MAX, availableParallelism(), paths.length);
    if (workerCount < 2) return false;
    const assignments = Array.from({ length: workerCount }, () => [] as Array<{ index: number; path: string; hash: string }>);
    for (let index = 0; index < paths.length; index += 1) {
      assignments[index % workerCount]!.push({ index, path: paths[index]!, hash: hashes[index]! });
    }
    const outcomes = await Promise.all(assignments.map((entries) => runBlobWorker(entries, options)));
    for (const outcome of outcomes) {
      if (outcome === undefined || outcome.ok === true) continue;
      const hash = hashes[outcome.index]!;
      const path = paths[outcome.index]!;
      if (outcome.kind === 'symlink') {
        throw new ConnectStoreError(`Refusing to read through a symbolic link/junction: ${this.toRootRelative(path)}`);
      }
      if (outcome.kind === 'hash') throw new ConnectTamperError(`Blob fails SHA-256 verification: ${hash}`);
      throw new ConnectStoreError(`Missing content-addressed blob: ${hash}`);
    }
    if (outcomes.some((outcome) => outcome === undefined)) return false;
    return true;
  }

  /** Re-prove every content-addressed blob; this API never trusts prior hashes. */
  async verifyBlobHashesAsync(inputHashes: readonly string[], options: BlobVerifyWorkerOptions = {}): Promise<void> {
    const hashes = [...new Set(inputHashes)];
    const paths = hashes.map(hash => this.blobPath(hash));
    if (paths.length === 0) return;
    assertSafeExistingDirectory(dirname(paths[0]!), this.root);
    if (paths.length >= BLOB_VERIFY_WORKER_MIN_FILES
      && await this.verifyBlobHashesWithWorkers(hashes, paths, options)) return;
    let next = 0;
    let failed = false;
    let firstError: unknown;
    const worker = async (): Promise<void> => {
      for (;;) {
        if (failed) return;
        const index = next++;
        if (index >= paths.length) return;
        const hash = hashes[index]!;
        const path = paths[index]!;
        let stats;
        try { stats = await lstat(path); }
        catch {
          if (!failed) { failed = true; firstError = new ConnectStoreError(`Missing content-addressed blob: ${hash}`); }
          return;
        }
        if (stats.isSymbolicLink()) {
          if (!failed) { failed = true; firstError = new ConnectStoreError(`Refusing to read through a symbolic link/junction: ${this.toRootRelative(path)}`); }
          return;
        }
        if (!stats.isFile()) {
          if (!failed) { failed = true; firstError = new ConnectStoreError(`Missing content-addressed blob: ${hash}`); }
          return;
        }
        let content: Buffer;
        try { content = await readFile(path); }
        catch {
          if (!failed) { failed = true; firstError = new ConnectStoreError(`Missing content-addressed blob: ${hash}`); }
          return;
        }
        if (sha256Hex(content) !== hash) {
          if (!failed) { failed = true; firstError = new ConnectTamperError(`Blob fails SHA-256 verification: ${hash}`); }
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(BLOB_VERIFY_CONCURRENCY, paths.length) }, () => worker()));
    if (failed) throw firstError;
  }

  /** Verify one manifest version against its immutable snapshot and every blob. */
  verifySnapshotVersion(connectionId: string, version: ManifestVersion): SnapshotLoad {
    const load = this.loadSnapshot(connectionId, version.sourceDigest);
    if (load.hash !== version.snapshotHash) {
      throw new ConnectTamperError(`Snapshot hash mismatch for version ${version.version}: expected ${version.snapshotHash}`);
    }
    if (load.snapshot.sourceDigest !== version.sourceDigest) {
      throw new ConnectTamperError(`Snapshot digest mismatch for version ${version.version}`);
    }
    if (load.snapshot.connectionId !== connectionId) {
      throw new ConnectTamperError(`Snapshot connection mismatch for version ${version.version}`);
    }
    this.verifySnapshotFiles(load.snapshot);
    return load;
  }

  /** Verify every historical version of a manifest; any corruption fails closed. */
  verifyManifestVersions(connectionId: string, manifest: ConnectManifest): SnapshotLoad[] {
    return manifest.versions.map((version) => this.verifySnapshotVersion(connectionId, version));
  }

  /** Async read equivalent; it never reuses a prior blob verification result. */
  async verifySnapshotVersionAsync(
    connectionId: string,
    version: ManifestVersion,
    instrumentation?: { readonly phaseTrace?: (event: { readonly phase: string; readonly startedMs: number; readonly endedMs: number }) => void },
  ): Promise<SnapshotLoad> {
    const snapshotStarted = performance.now();
    let load: SnapshotLoad;
    try { load = this.loadSnapshot(connectionId, version.sourceDigest); }
    finally {
      try { instrumentation?.phaseTrace?.({ phase: 'connect-snapshot-read-hash-parse', startedMs: snapshotStarted, endedMs: performance.now() }); }
      catch { /* instrumentation cannot change verification behavior */ }
    }
    if (load.hash !== version.snapshotHash) {
      throw new ConnectTamperError(`Snapshot hash mismatch for version ${version.version}: expected ${version.snapshotHash}`);
    }
    if (load.snapshot.sourceDigest !== version.sourceDigest || load.snapshot.connectionId !== connectionId) {
      throw new ConnectTamperError(`Snapshot identity mismatch for version ${version.version}`);
    }
    const blobsStarted = performance.now();
    try { await this.verifySnapshotFilesAsync(load.snapshot); }
    finally {
      try { instrumentation?.phaseTrace?.({ phase: 'connect-blob-lstat-read-hash', startedMs: blobsStarted, endedMs: performance.now() }); }
      catch { /* instrumentation cannot change verification behavior */ }
    }
    return load;
  }

  // ---- blobs ----------------------------------------------------------

  blobPath(hash: string): string {
    return safeChild(this.baseDir, 'blobs', requireHash(hash, 'blob hash'));
  }

  putBlob(hash: string, content: Buffer): 'written' | 'existing' {
    const path = this.blobPath(hash);
    if (existsSync(path)) {
      this.assertSafeFile(path);
      let existing: Buffer;
      try {
        existing = readFileSync(path);
      } catch {
        throw new ConnectStoreError(`Cannot read existing blob: ${hash}`);
      }
      if (existing.length !== content.length || sha256Hex(existing) !== hash) {
        throw new ConnectTamperError(`Existing blob fails SHA-256 verification: ${hash}`);
      }
      return 'existing';
    }
    this.writeAtomic(path, content);
    return 'written';
  }

  readBlob(hash: string): Buffer {
    const path = this.blobPath(hash);
    this.assertSafeFile(path);
    let content: Buffer;
    try {
      content = readFileSync(path);
    } catch {
      throw new ConnectStoreError(`Missing content-addressed blob: ${hash}`);
    }
    if (sha256Hex(content) !== hash) {
      throw new ConnectTamperError(`Blob fails SHA-256 verification: ${hash}`);
    }
    return content;
  }

  // ---- checkpoints ----------------------------------------------------

  readCheckpoint(runId: string): ConnectCheckpoint | null {
    const path = this.checkpointPath(runId);
    if (!existsSync(path)) return null;
    const value = this.readJsonFile(path);
    if (!isObject(value) || value.schema !== 'ano.connect-checkpoint/1') {
      throw new ConnectTamperError('Connect checkpoint has an unknown schema');
    }
    return value as unknown as ConnectCheckpoint;
  }

  writeCheckpoint(checkpoint: ConnectCheckpoint): void {
    this.writeAtomic(this.checkpointPath(checkpoint.runId), `${JSON.stringify(checkpoint, null, 2)}\n`);
  }

  removeCheckpoint(runId: string): void {
    const path = this.checkpointPath(runId);
    if (!existsSync(path)) return;
    try {
      unlinkSync(path);
    } catch {
      // A stale checkpoint is harmless: duplicate detection is digest-based.
    }
  }

  private ensureParent(path: string): string {
    ensureSafeDirectory(dirname(path), this.root);
    return path;
  }

  storedPathForSnapshot(connectionId: string, sourceDigest: string): string {
    return this.toRootRelative(this.snapshotPath(connectionId, sourceDigest));
  }
}
