import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, statSync } from 'node:fs';
import { appendFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { withFileLock } from '../core/lock.ts';

export type DashboardOperationReadResult =
  | { status: 'ok'; text: string; bytes: number; truncated: boolean }
  | { status: 'missing' }
  | { status: 'error' };

/** Minimal fs port so tests can inject stable disk-full / read failures. */
export interface DashboardOperationFs {
  readTail(path: string, maxBytes: number): DashboardOperationReadResult;
  append(path: string, data: string): Promise<void>;
  rewrite(path: string, data: string): Promise<void>;
  size(path: string): number;
}

function errorCode(error: unknown): string {
  return error !== null && typeof error === 'object' && 'code' in error ? String(error.code) : '';
}

/** Only the newest maxBytes are read; a partial leading line is discarded by the parser. */
function readTail(path: string, maxBytes: number): DashboardOperationReadResult {
  let descriptor: number | undefined;
  try {
    rejectTelemetryLinks(path);
    descriptor = openSync(path, 'r');
    const bytes = fstatSync(descriptor).size;
    const length = Math.min(bytes, maxBytes);
    const buffer = Buffer.alloc(length);
    if (length > 0) readSync(descriptor, buffer, 0, length, bytes - length);
    return { status: 'ok', text: buffer.toString('utf8'), bytes, truncated: bytes > length };
  } catch (error) {
    return { status: errorCode(error) === 'ENOENT' ? 'missing' : 'error' };
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function rejectTelemetryLinks(path: string): void {
  const resolved = resolve(path);
  const dashboardDirectory = dirname(resolved);
  const anoDirectory = dirname(dashboardDirectory);
  for (const candidate of [anoDirectory, dashboardDirectory, resolved]) {
    try {
      if (lstatSync(candidate).isSymbolicLink()) throw new Error('E_SYMLINK: dashboard telemetry links are not followed');
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
  }
}

/** Node fs implementation of {@link DashboardOperationFs}. */
export const nodeDashboardOperationFs: DashboardOperationFs = {
  readTail,
  async append(path, data) {
    await mkdir(dirname(path), { recursive: true });
    rejectTelemetryLinks(path);
    await appendFile(path, data, { encoding: 'utf8', flag: 'a' });
  },
  async rewrite(path, data) {
    await mkdir(dirname(path), { recursive: true });
    rejectTelemetryLinks(path);
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, data, { encoding: 'utf8', flag: 'wx' });
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  },
  size(path) { try { return statSync(path).size; } catch { return 0; } },
};

export interface DashboardOperationHealth {
  status: 'ok' | 'degraded';
  recordCount: number;
  storageBytes: number;
  writeFailures: number;
  readFailures: number;
  skippedBadLines: number;
  truncatedLoads: number;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastErrorCategory: string | null;
}

export interface DashboardOperationRecord {
  schema: 'ano.dashboard-operation.v2';
  id: number;
  runId: string;
  timestamp: string;
  operation: string;
  durationMs: number;
  bytes: number;
  taskCount: number | null;
  projectionDurationMs?: number;
  status: 'success' | 'error';
  errorCategory?: string;
  errorCode?: string;
}

export interface SanitizeDashboardOperationResult {
  record: DashboardOperationRecord;
  rejected: string[];
}

const SENSITIVE_KEYS = new Set(['title', 'body', 'prompt', 'filepath', 'query', 'env', 'error', 'message', 'stack', 'detail']);
const ALLOWED_OPERATIONS = new Set(['ui-resource', 'dashboard-current', 'dashboard-snapshot', 'dashboard-operations']);
const ERROR_CATEGORIES = new Set(['invalid-input', 'not-found', 'read-failure', 'write-failure', 'unknown']);
const ERROR_CODES: Record<string, string> = {
  'invalid-input': 'E_INVALID_INPUT',
  'not-found': 'E_NOT_FOUND',
  'read-failure': 'E_READ_FAILURE',
  'write-failure': 'E_WRITE_FAILURE',
  unknown: 'E_UNKNOWN',
};

export function classifyDashboardError(message: string): { category: string; code: string } {
  const text = message.toLowerCase();
  if (/(invalid|filter|unknown filter|unknown dashboard)/u.test(text)) return { category: 'invalid-input', code: ERROR_CODES['invalid-input']! };
  if (/(not found|missing|no such)/u.test(text)) return { category: 'not-found', code: ERROR_CODES['not-found']! };
  if (/(write|disk|full|enospc|permission|eacces|symlink)/u.test(text)) return { category: 'write-failure', code: ERROR_CODES['write-failure']! };
  if (/(read|open|parse|json)/u.test(text)) return { category: 'read-failure', code: ERROR_CODES['read-failure']! };
  return { category: 'unknown', code: ERROR_CODES.unknown! };
}

function boundedString(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Whitelist-only projection. Unknown or sensitive input keys are never copied. */
export function sanitizeDashboardOperation(input: unknown): SanitizeDashboardOperationResult {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('Dashboard operation must be an object');
  const source = input as Record<string, unknown>;
  const allowed = ['id', 'runId', 'timestamp', 'operation', 'durationMs', 'bytes', 'taskCount', 'projectionDurationMs', 'status', 'errorCategory', 'errorCode'];
  const rejected = Object.keys(source).filter((key) => SENSITIVE_KEYS.has(key) || !allowed.includes(key));
  const operation = boundedString(source.operation, 64);
  if (!operation || !ALLOWED_OPERATIONS.has(operation)) throw new Error('Dashboard operation is not allowed');
  const status = source.status === 'success' || source.status === 'error' ? source.status : undefined;
  if (!status) throw new Error('Dashboard operation status is invalid');
  const id = nonNegative(source.id);
  if (id === undefined || id === 0) throw new Error('Dashboard operation id is invalid');
  const runId = boundedString(source.runId, 64);
  if (!runId || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(runId)) throw new Error('Dashboard operation runId is invalid');
  const timestamp = boundedString(source.timestamp, 64);
  if (!timestamp || !Number.isFinite(Date.parse(timestamp)) || new Date(timestamp).toISOString() !== timestamp) throw new Error('Dashboard operation timestamp is invalid');
  const durationMs = nonNegative(source.durationMs);
  const bytes = nonNegative(source.bytes);
  if (durationMs === undefined || bytes === undefined) throw new Error('Dashboard operation metrics are invalid');
  const taskCount = source.taskCount === null ? null : nonNegative(source.taskCount);
  if (taskCount === undefined) throw new Error('Dashboard operation taskCount is invalid');
  const projectionDurationMs = source.projectionDurationMs === undefined ? undefined : nonNegative(source.projectionDurationMs);
  if (source.projectionDurationMs !== undefined && projectionDurationMs === undefined) throw new Error('Dashboard operation projection duration is invalid');
  const errorCategory = boundedString(source.errorCategory, 32);
  if (errorCategory !== undefined && !ERROR_CATEGORIES.has(errorCategory)) throw new Error('Dashboard operation error category is invalid');
  if (status === 'success' && errorCategory !== undefined) throw new Error('Successful dashboard operation cannot have an error category');
  if (status === 'error' && errorCategory === undefined) throw new Error('Failed dashboard operation requires an error category');
  const errorCode = errorCategory === undefined ? undefined : ERROR_CODES[errorCategory];
  if (source.errorCode !== undefined && source.errorCode !== errorCode) throw new Error('Dashboard operation error code is invalid');
  const safeError = errorCategory === undefined ? {} : { errorCategory, errorCode: ERROR_CODES[errorCategory]! };
  return {
    record: {
      schema: 'ano.dashboard-operation.v2', id, runId, timestamp, operation, durationMs, bytes, taskCount,
      ...(projectionDurationMs === undefined ? {} : { projectionDurationMs }), status, ...safeError,
    },
    rejected,
  };
}

export interface DashboardOperationStoreOptions {
  fs?: DashboardOperationFs;
  maxRecords?: number;
  maxAgeMs?: number;
  maxBytes?: number;
  wallClock?: () => string;
  runId?: string;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

function emptyHealth(): DashboardOperationHealth {
  return { status: 'ok', recordCount: 0, storageBytes: 0, writeFailures: 0, readFailures: 0, skippedBadLines: 0, truncatedLoads: 0, lastSuccessAt: null, lastErrorAt: null, lastErrorCategory: null };
}

/** Bounded JSONL telemetry under .ano/dashboard. PM files are never opened for writing. */
export class DashboardOperationStore {
  readonly path: string;
  private readonly fs: DashboardOperationFs;
  private readonly maxRecords: number;
  private readonly maxAgeMs: number;
  private readonly maxBytes: number;
  private readonly wallClock: () => string;
  private readonly lockPath: string;
  private records: DashboardOperationRecord[] = [];
  private diskRecordCount = 0;
  private appendsSinceCompaction = 0;
  private writeChain: Promise<void> = Promise.resolve();
  private health: DashboardOperationHealth = emptyHealth();

  constructor(projectRoot: string, options: DashboardOperationStoreOptions = {}) {
    const base = resolve(projectRoot, '.ano', 'dashboard');
    this.path = join(base, 'operations-v2.jsonl');
    this.lockPath = join(base, 'operations-v2.lock');
    this.fs = options.fs ?? nodeDashboardOperationFs;
    this.maxRecords = positiveInteger(options.maxRecords ?? 10_000, 'maxRecords');
    this.maxAgeMs = positiveInteger(options.maxAgeMs ?? 7 * 24 * 60 * 60 * 1000, 'maxAgeMs');
    this.maxBytes = positiveInteger(options.maxBytes ?? 32 * 1024 * 1024, 'maxBytes');
    this.wallClock = options.wallClock ?? (() => new Date().toISOString());
    this.load();
  }

  private parse(raw: string, truncated: boolean): { records: DashboardOperationRecord[]; skipped: number } {
    let lines = raw.split(/\r?\n/u);
    if (truncated && lines.length > 0) lines = lines.slice(1);
    const records: DashboardOperationRecord[] = [];
    let skipped = 0;
    for (const line of lines) {
      if (line.trim().length === 0) continue;
      try {
        const value = JSON.parse(line) as Record<string, unknown>;
        if (value.schema !== 'ano.dashboard-operation.v2') throw new Error('bad schema');
        const { schema: _schema, ...input } = value;
        const safe = sanitizeDashboardOperation(input);
        if (safe.rejected.length > 0) throw new Error('unknown persisted field');
        records.push(safe.record);
      } catch { skipped += 1; }
    }
    return { records, skipped };
  }

  private readPersisted(): DashboardOperationReadResult & { records?: DashboardOperationRecord[]; skipped?: number } {
    const raw = this.fs.readTail(this.path, this.maxBytes);
    if (raw.status !== 'ok') return raw;
    return { ...raw, ...this.parse(raw.text, raw.truncated) };
  }

  private load(): void {
    const raw = this.readPersisted();
    if (raw.status === 'missing') return;
    if (raw.status === 'error') {
      this.fail('read-failure', true);
      return;
    }
    this.records = this.bound(raw.records ?? []);
    this.diskRecordCount = raw.records?.length ?? 0;
    this.health = {
      ...this.health,
      recordCount: this.records.length,
      storageBytes: raw.bytes,
      skippedBadLines: raw.skipped ?? 0,
      truncatedLoads: raw.truncated ? 1 : 0,
    };
    if (raw.truncated || raw.bytes > this.maxBytes) this.enqueue(() => this.compact());
  }

  /** The read view always respects count, age and byte limits, newest records win. */
  private bound(records: DashboardOperationRecord[]): DashboardOperationRecord[] {
    const wallNow = Date.parse(this.wallClock());
    const cutoff = (Number.isFinite(wallNow) ? wallNow : Date.now()) - this.maxAgeMs;
    const fresh = records.filter((record) => Date.parse(record.timestamp) >= cutoff).slice(-this.maxRecords);
    let total = 0;
    const byBytes: DashboardOperationRecord[] = [];
    for (let index = fresh.length - 1; index >= 0; index -= 1) {
      const record = fresh[index]!;
      const size = Buffer.byteLength(`${JSON.stringify(record)}\n`);
      if (total + size > this.maxBytes) break;
      total += size;
      byBytes.push(record);
    }
    return byBytes.reverse();
  }

  /** Never throws into the Dashboard read path. */
  record(input: unknown): void {
    let safe: SanitizeDashboardOperationResult;
    try { safe = sanitizeDashboardOperation(input); } catch { return; }
    const record = safe.record;
    if (Buffer.byteLength(`${JSON.stringify(record)}\n`) > this.maxBytes) {
      this.fail('write-failure', false);
      return;
    }
    this.records = this.bound([...this.records, record]);
    this.health = { ...this.health, recordCount: this.records.length };
    this.enqueue(() => this.append(record));
  }

  private enqueue(operation: () => Promise<void>): void {
    this.writeChain = this.writeChain.then(operation).catch((error: unknown) => {
      const { category } = classifyDashboardError(error instanceof Error ? error.message : String(error));
      this.fail(category === 'read-failure' ? 'read-failure' : 'write-failure', category === 'read-failure');
    });
  }

  private fail(category: string, read: boolean): void {
    this.health = {
      ...this.health,
      status: 'degraded',
      ...(read ? { readFailures: this.health.readFailures + 1 } : { writeFailures: this.health.writeFailures + 1 }),
      lastErrorAt: this.wallClock(),
      lastErrorCategory: category,
    };
  }

  private async append(record: DashboardOperationRecord): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    rejectTelemetryLinks(this.path);
    await withFileLock(this.lockPath, async () => {
      await this.fs.append(this.path, `${JSON.stringify(record)}\n`);
      this.diskRecordCount += 1;
      this.appendsSinceCompaction += 1;
      // Count/age retention is applied to the read view on every call. Physical
      // compaction has a bounded hysteresis to avoid rewriting the ring per read.
      if (this.fs.size(this.path) > this.maxBytes || this.diskRecordCount > this.maxRecords * 2 || this.appendsSinceCompaction >= 1000) await this.compactUnlocked();
    });
    this.health = { ...this.health, storageBytes: this.fs.size(this.path), lastSuccessAt: this.wallClock() };
  }

  private async compact(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    rejectTelemetryLinks(this.path);
    await withFileLock(this.lockPath, async () => { await this.compactUnlocked(); });
    this.health = { ...this.health, storageBytes: this.fs.size(this.path) };
  }

  /** Called with the cross-process lock held; pending in-memory writes are never included. */
  private async compactUnlocked(): Promise<void> {
    const latest = this.readPersisted();
    if (latest.status !== 'ok') throw new Error('read failure while compacting dashboard telemetry');
    const data = this.bound(latest.records ?? []).map((record) => `${JSON.stringify(record)}\n`).join('');
    await this.fs.rewrite(this.path, data);
    this.diskRecordCount = this.bound(latest.records ?? []).length;
    this.appendsSinceCompaction = 0;
  }

  snapshot(limit = 100): readonly DashboardOperationRecord[] {
    const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 1000) : 100;
    return this.bound(this.records).reverse().slice(0, safeLimit);
  }

  async settled(): Promise<void> { await this.writeChain; }

  healthState(): DashboardOperationHealth {
    return { ...this.health, storageBytes: this.fs.size(this.path), recordCount: this.bound(this.records).length };
  }

  snapshotV2(limit = 100): { schema: 'ano.dashboard-operations.v2'; generatedAt: string; health: DashboardOperationHealth; operations: readonly DashboardOperationRecord[] } {
    return { schema: 'ano.dashboard-operations.v2', generatedAt: this.wallClock(), health: this.healthState(), operations: this.snapshot(limit) };
  }
}
