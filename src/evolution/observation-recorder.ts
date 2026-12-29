import {
  type Stats,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { appendLine, isMissing, readRegularFile, sameIdentityAndSize } from './local-journal.ts';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { withFileLock } from '../core/lock.ts';
import { canonicalJson, sha256Hex } from '../core/canonical.ts';
import { resolveRoot, safeChild, ensureSafeDirectory } from '../connect/paths.ts';
import {
  assertEvolutionContextBinding,
  validateEvolutionContext,
  validateObservation,
  type EvolutionContext,
  type Observation,
} from './contracts.ts';

export const OBSERVATION_RECORD_SCHEMA = 'ano.evolution-observation-record/1' as const;
const RETENTION_SCHEMA = 'ano.evolution-observation-retention/1' as const;
const SCOPE_SCHEMA = 'ano.evolution-observation-scope/1' as const;
const JOURNAL_RELATIVE_PATH = '.ano/evolution/observations.ndjson';
const LOCK_RELATIVE_PATH = '.ano/evolution/observations.lock';
const RETENTION_RELATIVE_PATH = '.ano/evolution/observations.retention.json';
const SCOPE_RELATIVE_PATH = '.ano/evolution/observations.scope.json';
const MAX_JOURNAL_BYTES = 16 * 1024 * 1024;
const MAX_RECORD_BYTES = 64 * 1024;
const MAX_RECORDS = 50_000;
const MAX_SUPPRESSED_IDS = 100_000;
const MAX_RECORDS_PER_MINUTE = 1_200;
const RATE_WINDOW_MS = 60_000;
const ZERO_HASH = '0'.repeat(64);
const digestSchema = /^[a-f0-9]{64}$/u;
const sourceHlcSchema = /^(0|[1-9]\d{0,15}):(0|[1-9]\d{0,9}):([a-f0-9]{64})$/u;

export type ObservationCaptureStatus =
  | { readonly status: 'stored'; readonly observation_id: string; readonly record_hash: string }
  | { readonly status: 'duplicate'; readonly observation_id: string; readonly record_hash: string }
  | { readonly status: 'not_collected'; readonly code: 'CONTEXT_INVALID' | 'CONTEXT_MISMATCH' | 'RETENTION_BOUNDARY' | 'REPLAYED' }
  | { readonly status: 'failed'; readonly code: 'IDEMPOTENCY_CONFLICT' | 'JOURNAL_INTEGRITY' | 'JOURNAL_IO' | 'RECORD_TOO_LARGE' | 'RATE_LIMIT' };

export interface ObservationTrustedScope {
  readonly project_id: string;
  readonly tenant_id: string;
}

export interface ObservationClearOptions {
  /** Explicit host confirmation; clearing is local and cannot delete Ledger events. */
  readonly confirm: true;
}

export interface ObservationRecordInput {
  readonly context: EvolutionContext;
  readonly observation: Observation;
  /** Redacted source HLC: physical:logical:sha256(actor), never the actor text. */
  readonly source_hlc?: string;
}

export interface StoredObservationRecord {
  readonly schema: typeof OBSERVATION_RECORD_SCHEMA;
  readonly sequence: number;
  readonly previous_hash: string;
  readonly context: EvolutionContext;
  readonly observation: Observation;
  readonly source_hlc?: string;
  readonly record_hash: string;
}

export interface ObservationRecorder {
  /** Present for local recorders, allowing Ledger to enforce same-root use. */
  readonly root?: string;
  record(input: ObservationRecordInput): Promise<ObservationCaptureStatus>;
  replay(): Promise<readonly StoredObservationRecord[]>;
}

interface RetentionRecord {
  readonly schema: typeof RETENTION_SCHEMA;
  readonly scope?: ObservationTrustedScope;
  readonly suppressed_observation_ids: readonly string[];
  readonly record_hash: string;
}

interface ScopeRecord {
  readonly schema: typeof SCOPE_SCHEMA;
  readonly scope: ObservationTrustedScope;
  readonly record_hash: string;
}

/** Stable source-bound id; it contains no source payload or task text. */
export function observationIdForSource(sourceId: string): string {
  if (sourceId.trim().length === 0) {
    throw new TypeError('observation source identity is invalid');
  }
  return `obs-${sha256Hex(canonicalJson(sourceId)).slice(0, 48)}`;
}

function recordHash(record: Omit<StoredObservationRecord, 'record_hash'>): string {
  return sha256Hex(canonicalJson(record));
}

function retentionHash(record: Omit<RetentionRecord, 'record_hash'>): string {
  return sha256Hex(canonicalJson(record));
}

function scopeHash(record: Omit<ScopeRecord, 'record_hash'>): string {
  return sha256Hex(canonicalJson(record));
}

function idempotencyContent(record: Pick<StoredObservationRecord, 'schema' | 'context' | 'observation' | 'source_hlc'>): string {
  const { recorded_at: _recordedAt, ...observation } = record.observation;
  return canonicalJson({
    schema: record.schema,
    context: record.context,
    observation,
    ...(record.source_hlc === undefined ? {} : { source_hlc: record.source_hlc }),
  });
}

function decodeUtf8(bytes: Buffer): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function validateSourceHlc(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = sourceHlcSchema.exec(value);
  if (!match) return false;
  return Number.isSafeInteger(Number(match[1])) && Number.isSafeInteger(Number(match[2]));
}

function scopeOf(context: EvolutionContext): ObservationTrustedScope {
  return { project_id: context.project_id, tenant_id: context.tenant_id };
}

function parseScope(input: unknown): ObservationTrustedScope {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('trusted observation scope must be an object');
  const value = input as Record<string, unknown>;
  const validId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
  if (Object.keys(value).some(key => key !== 'project_id' && key !== 'tenant_id')
    || typeof value.project_id !== 'string' || !validId.test(value.project_id)
    || typeof value.tenant_id !== 'string' || !validId.test(value.tenant_id)) {
    throw new Error('trusted observation scope is invalid');
  }
  return { project_id: value.project_id, tenant_id: value.tenant_id };
}

function sameScope(left: ObservationTrustedScope, right: ObservationTrustedScope): boolean {
  return left.project_id === right.project_id && left.tenant_id === right.tenant_id;
}

function assertSourceIdentity(observation: Observation): void {
  if (observation.observation_id !== observationIdForSource(observation.source_ref.source_id)
    || observation.evidence_ref !== undefined || observation.outcome_label !== undefined || observation.candidate_id !== undefined) {
    throw new Error('collection accepts only source-bound, unlabelled observations');
  }
}

function parseStoredRecord(input: unknown): StoredObservationRecord {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('journal record must be an object');
  const record = input as Record<string, unknown>;
  const allowed = new Set(['schema', 'sequence', 'previous_hash', 'context', 'observation', 'source_hlc', 'record_hash']);
  if (Object.keys(record).some(key => !allowed.has(key))) throw new Error('journal record contains unsupported fields');
  if (record.schema !== OBSERVATION_RECORD_SCHEMA
    || !Number.isSafeInteger(record.sequence) || Number(record.sequence) < 1
    || typeof record.previous_hash !== 'string' || !digestSchema.test(record.previous_hash)
    || typeof record.record_hash !== 'string' || !digestSchema.test(record.record_hash)
    || (record.source_hlc !== undefined && !validateSourceHlc(record.source_hlc))) {
    throw new Error('journal record metadata is invalid');
  }
  const context = validateEvolutionContext(record.context);
  const observation = validateObservation(record.observation);
  assertSourceIdentity(observation);
  assertEvolutionContextBinding(context, observation.context_digest);
  return {
    schema: OBSERVATION_RECORD_SCHEMA,
    sequence: Number(record.sequence),
    previous_hash: record.previous_hash,
    context,
    observation,
    ...(record.source_hlc === undefined ? {} : { source_hlc: record.source_hlc as string }),
    record_hash: record.record_hash,
  };
}

function readJournal(path: string, assertParent: () => void): StoredObservationRecord[] {
  const bytes = readRegularFile(path, MAX_JOURNAL_BYTES, assertParent);
  if (bytes === undefined || bytes.length === 0) return [];
  const text = decodeUtf8(bytes);
  if (!text.endsWith('\n')) throw new Error('journal has an incomplete final record');
  const lines = text.slice(0, -1).split('\n');
  if (lines.length > MAX_RECORDS) throw new Error('journal exceeds the record count limit');
  if (lines.some(line => Buffer.byteLength(line, 'utf8') > MAX_RECORD_BYTES)) throw new Error('journal record exceeds the local size limit');
  const records: StoredObservationRecord[] = [];
  let previous = ZERO_HASH;
  for (let index = 0; index < lines.length; index += 1) {
    let value: unknown;
    try { value = JSON.parse(lines[index]!); } catch { throw new Error(`journal record ${index + 1} is invalid JSON`); }
    const record = parseStoredRecord(value);
    if (record.sequence !== index + 1 || record.previous_hash !== previous) throw new Error(`journal chain is discontinuous at record ${index + 1}`);
    const expected = recordHash({
      schema: record.schema,
      sequence: record.sequence,
      previous_hash: record.previous_hash,
      context: record.context,
      observation: record.observation,
      ...(record.source_hlc === undefined ? {} : { source_hlc: record.source_hlc }),
    });
    if (record.record_hash !== expected) throw new Error(`journal record ${index + 1} digest mismatch`);
    previous = record.record_hash;
    records.push(record);
  }
  return records;
}

function parseRetention(input: unknown): RetentionRecord {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('retention record must be an object');
  const value = input as Record<string, unknown>;
  const allowed = new Set(['schema', 'scope', 'suppressed_observation_ids', 'record_hash']);
  if (Object.keys(value).some(key => !allowed.has(key)) || value.schema !== RETENTION_SCHEMA
    || !Array.isArray(value.suppressed_observation_ids) || value.suppressed_observation_ids.length > MAX_SUPPRESSED_IDS
    || value.suppressed_observation_ids.some(id => typeof id !== 'string' || id.length < 1 || id.length > 128)
    || typeof value.record_hash !== 'string' || !digestSchema.test(value.record_hash)) {
    throw new Error('retention record metadata is invalid');
  }
  const ids = value.suppressed_observation_ids as string[];
  if (new Set(ids).size !== ids.length || ids.some((id, index) => index > 0 && ids[index - 1]! >= id)) {
    throw new Error('retention ids are not uniquely sorted');
  }
  const scope = value.scope === undefined ? undefined : parseScope(value.scope);
  const body = {
    schema: RETENTION_SCHEMA,
    ...(scope === undefined ? {} : { scope }),
    suppressed_observation_ids: ids,
  } satisfies Omit<RetentionRecord, 'record_hash'>;
  if (retentionHash(body) !== value.record_hash) throw new Error('retention record digest mismatch');
  return { ...body, record_hash: value.record_hash };
}

function readRetention(path: string, assertParent: () => void): RetentionRecord | undefined {
  const bytes = readRegularFile(path, MAX_JOURNAL_BYTES, assertParent);
  if (bytes === undefined) return undefined;
  let value: unknown;
  try { value = JSON.parse(decodeUtf8(bytes)); } catch { throw new Error('retention file is invalid JSON'); }
  return parseRetention(value);
}

function readScope(path: string, assertParent: () => void): ScopeRecord | undefined {
  const bytes = readRegularFile(path, MAX_RECORD_BYTES, assertParent);
  if (bytes === undefined) return undefined;
  let value: unknown;
  try { value = JSON.parse(decodeUtf8(bytes)); } catch { throw new Error('scope file is invalid JSON'); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('scope record must be an object');
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !['schema', 'scope', 'record_hash'].includes(key))
    || input.schema !== SCOPE_SCHEMA || typeof input.record_hash !== 'string' || !digestSchema.test(input.record_hash)) {
    throw new Error('scope record metadata is invalid');
  }
  const scope = parseScope(input.scope);
  const body = { schema: SCOPE_SCHEMA, scope } satisfies Omit<ScopeRecord, 'record_hash'>;
  if (scopeHash(body) !== input.record_hash) throw new Error('scope record digest mismatch');
  return { ...body, record_hash: input.record_hash };
}

function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset, offset);
    if (written <= 0) throw new Error('local recorder write made no progress');
    offset += written;
  }
}

function atomicReplace(path: string, bytes: Buffer, assertParent: () => void): void {
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  let fd: number | undefined;
  try {
    assertParent();
    fd = openSync(temporaryPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
    writeAll(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    assertParent();
    renameSync(temporaryPath, path);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* preserve the write error */ }
    }
    try { unlinkSync(temporaryPath); } catch (cleanupError) { if (!isMissing(cleanupError)) { /* temp cleanup is best effort */ } }
    throw error;
  }
}

function clearJournal(path: string, assertParent: () => void): void {
  assertParent();
  let before: Stats;
  try { before = lstatSync(path); } catch (error) { if (isMissing(error)) return; throw error; }
  if (before.isSymbolicLink() || !before.isFile()) throw new Error('journal is not a regular file');
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  let fd: number | undefined;
  try {
    assertParent();
    fd = openSync(temporaryPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    const current = lstatSync(path);
    if (!sameIdentityAndSize(before, current)) throw new Error('journal changed before local clear');
    assertParent();
    renameSync(temporaryPath, path);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* preserve the clear error */ }
    }
    try { unlinkSync(temporaryPath); } catch (cleanupError) { if (!isMissing(cleanupError)) { /* temp cleanup is best effort */ } }
    throw error;
  }
}

function scopeFromRecords(records: readonly StoredObservationRecord[]): ObservationTrustedScope | undefined {
  const first = records[0];
  if (first === undefined) return undefined;
  const scope = scopeOf(first.context);
  if (records.some(record => !sameScope(scopeOf(record.context), scope))) throw new Error('journal contains multiple trusted scopes');
  return scope;
}

/**
 * Opt-in, local-only append journal. Callers provide trusted context and only
 * metadata/digests; this class never accepts raw tool, model or task payloads.
 * Without an explicit scope, the first persisted context binds the journal to
 * one project/tenant. A confirmed clear removes only this recorder's journal;
 * its local suppression sidecar prevents Ledger replay from recreating records
 * already cleared. Ledger events remain untouched and can never be deleted here.
 */
export class LocalObservationRecorder implements ObservationRecorder {
  readonly root: string;
  readonly journalPath: string;
  readonly lockPath: string;
  readonly retentionPath: string;
  readonly scopePath: string;
  #scope: ObservationTrustedScope | undefined;
  #recordTimes: number[] = [];

  readonly #limit: number;
  private constructor(root: string, journalPath: string, lockPath: string, retentionPath: string, scopePath: string, limit: number, trustedScope?: ObservationTrustedScope) {
    this.#limit = limit;
    this.root = root;
    this.journalPath = journalPath;
    this.lockPath = lockPath;
    this.retentionPath = retentionPath;
    this.scopePath = scopePath;
    this.#scope = trustedScope;
  }

  static open(rootInput: string, trustedScope?: ObservationTrustedScope, limitPerMinute = MAX_RECORDS_PER_MINUTE): LocalObservationRecorder {
    if (!Number.isSafeInteger(limitPerMinute) || limitPerMinute < 1 || limitPerMinute > MAX_RECORDS_PER_MINUTE) {
      throw new RangeError('Observation limit must be 1..1200');
    }
    const root = resolveRoot(rootInput);
    const journalPath = safeChild(root, ...JOURNAL_RELATIVE_PATH.split('/'));
    const lockPath = safeChild(root, ...LOCK_RELATIVE_PATH.split('/'));
    const retentionPath = safeChild(root, ...RETENTION_RELATIVE_PATH.split('/'));
    const scopePath = safeChild(root, ...SCOPE_RELATIVE_PATH.split('/'));
    const scope = trustedScope === undefined ? undefined : parseScope(trustedScope);
    ensureSafeDirectory(dirname(journalPath), root);
    if (process.platform !== 'win32') chmodSync(dirname(journalPath), 0o700);
    return new LocalObservationRecorder(root, journalPath, lockPath, retentionPath, scopePath, limitPerMinute, scope);
  }

  #assertParent(): void {
    ensureSafeDirectory(dirname(this.journalPath), this.root);
  }

  async #withJournalLock<T>(operation: () => Promise<T> | T): Promise<T> {
    this.#assertParent();
    const result = await withFileLock(this.lockPath, async () => {
      this.#assertParent();
      const value = await operation();
      this.#assertParent();
      return value;
    });
    this.#assertParent();
    return result;
  }

  #resolveBoundScope(
    records: readonly StoredObservationRecord[],
    retention: RetentionRecord | undefined,
    persisted: ScopeRecord | undefined,
  ): ObservationTrustedScope | undefined {
    const recordScope = scopeFromRecords(records);
    const scopes = [this.#scope, retention?.scope, persisted?.scope, recordScope]
      .filter((scope): scope is ObservationTrustedScope => scope !== undefined);
    const first = scopes[0];
    if (first !== undefined && scopes.some(scope => !sameScope(first, scope))) throw new Error('local recorder scope changed');
    if (this.#scope === undefined && first !== undefined) this.#scope = first;
    if (persisted === undefined && first !== undefined) {
      const body = { schema: SCOPE_SCHEMA, scope: first } satisfies Omit<ScopeRecord, 'record_hash'>;
      const scopeRecord: ScopeRecord = { ...body, record_hash: scopeHash(body) };
      atomicReplace(this.scopePath, Buffer.from(`${JSON.stringify(scopeRecord)}\n`, 'utf8'), () => this.#assertParent());
    }
    return first;
  }

  #makeRetention(scope: ObservationTrustedScope | undefined, ids: readonly string[]): RetentionRecord {
    const sorted = [...new Set(ids)].sort();
    if (sorted.length > MAX_SUPPRESSED_IDS) throw new RangeError('retention id limit exceeded');
    const body = {
      schema: RETENTION_SCHEMA,
      ...(scope === undefined ? {} : { scope }),
      suppressed_observation_ids: sorted,
    } satisfies Omit<RetentionRecord, 'record_hash'>;
    return { ...body, record_hash: retentionHash(body) };
  }

  async record(input: ObservationRecordInput): Promise<ObservationCaptureStatus> {
    let context: EvolutionContext;
    let observation: Observation;
    try {
      context = validateEvolutionContext(input.context);
      observation = validateObservation(input.observation);
      assertSourceIdentity(observation);
    } catch {
      return { status: 'not_collected', code: 'CONTEXT_INVALID' };
    }
    try {
      assertEvolutionContextBinding(context, observation.context_digest);
    } catch {
      return { status: 'not_collected', code: 'CONTEXT_MISMATCH' };
    }
    if (input.source_hlc !== undefined && !validateSourceHlc(input.source_hlc)) {
      return { status: 'not_collected', code: 'CONTEXT_INVALID' };
    }
    try {
      return await this.#withJournalLock(() => {
        let existing: StoredObservationRecord[];
        let retention: RetentionRecord | undefined;
        let persistedScope: ScopeRecord | undefined;
        try {
          existing = readJournal(this.journalPath, () => this.#assertParent());
          retention = readRetention(this.retentionPath, () => this.#assertParent());
          persistedScope = readScope(this.scopePath, () => this.#assertParent());
        } catch {
          return { status: 'failed', code: 'JOURNAL_INTEGRITY' };
        }
        let boundScope: ObservationTrustedScope | undefined;
        try { boundScope = this.#resolveBoundScope(existing, retention, persistedScope); }
        catch { return { status: 'failed', code: 'JOURNAL_INTEGRITY' }; }
        if (boundScope !== undefined && !sameScope(boundScope, scopeOf(context))) {
          return { status: 'not_collected', code: 'CONTEXT_MISMATCH' };
        }
        if (boundScope === undefined) {
          const scope = scopeOf(context);
          this.#scope = scope;
          const body = { schema: SCOPE_SCHEMA, scope } satisfies Omit<ScopeRecord, 'record_hash'>;
          const scopeRecord: ScopeRecord = { ...body, record_hash: scopeHash(body) };
          try { atomicReplace(this.scopePath, Buffer.from(`${JSON.stringify(scopeRecord)}\n`, 'utf8'), () => this.#assertParent()); }
          catch { return { status: 'failed', code: 'JOURNAL_IO' }; }
        }
        if (retention?.suppressed_observation_ids.includes(observation.observation_id)) {
          return { status: 'not_collected', code: 'RETENTION_BOUNDARY' };
        }
        const prior = existing.find(item => item.observation.observation_id === observation.observation_id);
        const body = {
          schema: OBSERVATION_RECORD_SCHEMA,
          sequence: existing.length + 1,
          previous_hash: existing.at(-1)?.record_hash ?? ZERO_HASH,
          context,
          observation,
          ...(input.source_hlc === undefined ? {} : { source_hlc: input.source_hlc }),
        } satisfies Omit<StoredObservationRecord, 'record_hash'>;
        const hash = recordHash(body);
        if (prior) {
          return idempotencyContent(prior) === idempotencyContent(body)
            ? { status: 'duplicate', observation_id: observation.observation_id, record_hash: prior.record_hash }
            : { status: 'failed', code: 'IDEMPOTENCY_CONFLICT' };
        }
        const line = `${JSON.stringify({ ...body, record_hash: hash })}\n`;
        const bytes = Buffer.byteLength(line, 'utf8');
        if (bytes > MAX_RECORD_BYTES) return { status: 'failed', code: 'RECORD_TOO_LARGE' };
        if (existing.length >= MAX_RECORDS || (retention?.suppressed_observation_ids.length ?? 0) >= MAX_SUPPRESSED_IDS) {
          return { status: 'failed', code: 'JOURNAL_IO' };
        }
        const now = Date.now();
        this.#recordTimes = this.#recordTimes.filter(at => now - at < RATE_WINDOW_MS);
        if (this.#recordTimes.length >= this.#limit) return { status: 'failed', code: 'RATE_LIMIT' };
        try {
          appendLine(this.journalPath, line, () => this.#assertParent());
        } catch {
          return { status: 'failed', code: 'JOURNAL_IO' };
        }
        this.#recordTimes.push(now);
        return { status: 'stored', observation_id: observation.observation_id, record_hash: hash };
      });
    } catch {
      return { status: 'failed', code: 'JOURNAL_IO' };
    }
  }

  async replay(): Promise<readonly StoredObservationRecord[]> {
    try {
      return await this.#withJournalLock(() => {
        try {
          const records = readJournal(this.journalPath, () => this.#assertParent());
          const retention = readRetention(this.retentionPath, () => this.#assertParent());
          const persistedScope = readScope(this.scopePath, () => this.#assertParent());
          this.#resolveBoundScope(records, retention, persistedScope);
          const suppressed = new Set(retention?.suppressed_observation_ids ?? []);
          return records.filter(record => !suppressed.has(record.observation.observation_id)).map(record => structuredClone(record));
        } catch {
          throw new ObservationJournalIntegrityError();
        }
      });
    } catch (error) {
      if (error instanceof ObservationJournalIntegrityError) throw error;
      throw new ObservationJournalIntegrityError();
    }
  }

  /**
   * Explicit local cleanup. The retention sidecar contains only observation ids
   * and the project/tenant binding. Ledger events and every non-recorder file
   * are out of scope; reopening Ledger will report RETENTION_BOUNDARY for a
   * source whose synthetic observation was cleared, rather than recreating it.
   */
  async clearLocalRecords(options: ObservationClearOptions): Promise<{ readonly cleared: number; readonly suppressed: number }> {
    if (options?.confirm !== true) throw new TypeError('clearLocalRecords requires confirm: true');
    return this.#withJournalLock(() => {
      const records = readJournal(this.journalPath, () => this.#assertParent());
      const priorRetention = readRetention(this.retentionPath, () => this.#assertParent());
      const persistedScope = readScope(this.scopePath, () => this.#assertParent());
      const scope = this.#resolveBoundScope(records, priorRetention, persistedScope);
      const ids = [...(priorRetention?.suppressed_observation_ids ?? []), ...records.map(record => record.observation.observation_id)];
      const retained = this.#makeRetention(scope, ids);
      const bytes = Buffer.from(`${JSON.stringify(retained)}\n`, 'utf8');
      if (bytes.length > MAX_JOURNAL_BYTES) throw new RangeError('retention sidecar exceeds the local size limit');
      atomicReplace(this.retentionPath, bytes, () => this.#assertParent());
      clearJournal(this.journalPath, () => this.#assertParent());
      return { cleared: records.length, suppressed: retained.suppressed_observation_ids.length };
    });
  }
}

export class ObservationJournalIntegrityError extends Error {
  readonly code = 'OBSERVATION_JOURNAL_INTEGRITY';
  constructor() {
    super('Observation journal failed strict replay or hash-chain verification');
    this.name = 'ObservationJournalIntegrityError';
  }
}
