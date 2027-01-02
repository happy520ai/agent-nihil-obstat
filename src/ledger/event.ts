import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { HlcTimestamp } from '../core/hlc.ts';

/**
 * Event kinds are an append-only vocabulary. Adding a kind does not change the
 * shape of already committed events, so existing segments keep their hashes.
 * The SQLite views schema is versioned separately (see views.ts).
 */
export const ledgerEventKinds = [
  'segment.started',
  'task.created',
  'task.updated',
  'evidence.recorded',
  'verify.started',
  'verify.finished',
  'run.lease.acquired',
  'run.lease.heartbeat',
  'run.lease.reclaimed',
  'run.lease.released',
  'migration.recorded',
  // Cross-domain facts. These are append-only additions: existing events keep
  // their bytes and hashes, and each kind has its own payload contract (see
  // payloads.ts), so none of them is reduced to a task_id.
  'note.recorded',
  'audit.finding',
  'audit.completed',
  'readiness.evidence',
  'readiness.attestation',
  'release.verdict',
  'release.approved',
  // ADR-005 §3: versioned memory facts. Appended at the tail of the vocabulary
  // so every previously committed event keeps its kind index, bytes and hash;
  // each kind has its own strict payload contract (see payloads.ts) and forces
  // an idempotency key at append time (ledger.ts).
  'memory.revised',
  'memory.related',
  'memory.conflict.resolved',
  // ADR-010 §3.2: file/symbol structure queries. Appended at the tail so every
  // previously committed event keeps its kind index, bytes and hash; the strict
  // snake_case payload contract lives in payloads.ts and the revision-bound
  // projection in views.ts.
  'structure.queried',
  // ADR-013 §4.2 / T-165: hook session engine. Appended at the tail so every
  // previously committed event keeps its kind index, bytes and hash. These two
  // kinds carry the session-start baseline and the stop check result; their
  // payloads are validated by the session engine (src/hooks/session.ts) and are
  // historical/mechanical material, never Gate evidence. See
  // LEDGER_EVENT_SCHEMA_VERSION below for the explicit schema-version event.
  'session.started',
  'session.stop_checked',
] as const;

/**
 * 显式事件 schema 升版标记（ADR-013 §4.2 / T-165：「事件 schema hash 显式升版」）。
 *
 * ADR-005 §2/ADR-010 §3.2 的追加式词汇保证旧事件的字节与哈希不变；本常量记录
 * 本次追加两个 session kind 是一次有意的 schema 版本变更。`scripts/check-schema.ts`
 * 的 `PINNED.ledgerEvents` / `PINNED.ledgerKinds` 必须在合并时同步刷新到新值，
 * 以保持「hash 显式升版」的闸门语义（该文件不归 T-165 修改，见实施规格互斥约束）。
 */
export const LEDGER_EVENT_SCHEMA_VERSION = 3 as const;

/** On-disk ledger format version checked by current and future readers. */
export const LEDGER_FORMAT_VERSION = 1 as const;
export const LEDGER_FORMAT_FILENAME = 'format.json';

export const ledgerEventSchema = z.object({
  id: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/),
  hlc: z.object({ physical: z.number().int().nonnegative(), logical: z.number().int().nonnegative(), actor: z.string().min(1) }).strict(),
  actor: z.string().min(1),
  kind: z.enum(ledgerEventKinds),
  payload: z.record(z.string(), z.unknown()),
  idem_key: z.string().min(1).max(128).optional(),
  prev_hash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

/**
 * Structural envelope shared across ledger versions (closed fields, open
 * dotted `kind`). Used only AFTER `ledgerEventSchema` fails, so readers from
 * this release onward report `LEDGER_NEWER_VERSION` ("please upgrade") on a
 * validly-framed future event kind instead of `LedgerIntegrityError`.
 */
export const ledgerEventEnvelopeSchema = z.object({
  id: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/),
  hlc: z.object({ physical: z.number().int().nonnegative(), logical: z.number().int().nonnegative(), actor: z.string().min(1) }).strict(),
  actor: z.string().min(1),
  kind: z.string().regex(/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9_]*)+$/u),
  payload: z.record(z.string(), z.unknown()),
  idem_key: z.string().min(1).max(128).optional(),
  prev_hash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type LedgerEvent = z.infer<typeof ledgerEventSchema>;
export type LedgerEventInput = Omit<LedgerEvent, 'id' | 'hlc' | 'actor' | 'prev_hash'>;
export const genesisHash = '0'.repeat(64);

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

export function hashEvent(event: LedgerEvent): string {
  return createHash('sha256').update(canonicalJson(event)).digest('hex');
}

export function eventChain(events: LedgerEvent[], previous = genesisHash): boolean {
  for (const event of events) {
    if (event.prev_hash !== previous || ledgerEventSchema.safeParse(event).success === false) return false;
    previous = hashEvent(event);
  }
  return true;
}

export function lastHash(events: LedgerEvent[]): string {
  return events.length === 0 ? genesisHash : hashEvent(events.at(-1)!);
}

export function timestampString(hlc: HlcTimestamp): string {
  return `${hlc.physical.toString().padStart(13, '0')}:${hlc.logical.toString().padStart(10, '0')}:${hlc.actor}`;
}

export class LedgerIntegrityError extends Error {
  readonly code = 'LEDGER_INTEGRITY';
  constructor(message: string) {
    super(message);
    this.name = 'LedgerIntegrityError';
  }
}

export interface LedgerNewerVersionDetails {
  readonly reason: 'format_version' | 'event_schema_version' | 'unknown_event_kind' | 'unknown_record_version';
  readonly foundFormatVersion?: number;
  readonly supportedFormatVersion: number;
  readonly foundEventSchemaVersion?: number;
  readonly supportedEventSchemaVersion: number;
  readonly unknownKind?: string;
  readonly segment?: string;
}

/**
 * Thrown when a ledger was written by a newer ANO version whose format or event
 * vocabulary exceeds what this binary supports. Intentionally distinct from
 * `LedgerIntegrityError` so callers prompt the user to upgrade instead of
 * treating the ledger as corrupted.
 */
export class LedgerNewerVersionError extends Error {
  readonly code = 'LEDGER_NEWER_VERSION';
  readonly details: LedgerNewerVersionDetails;
  constructor(message: string, details: LedgerNewerVersionDetails) {
    super(message);
    this.name = 'LedgerNewerVersionError';
    this.details = details;
  }
}

function optionalPositiveInt(value: unknown, field: string, eventId: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new LedgerIntegrityError(`Invalid ${field} in segment.started event ${eventId}`);
  }
  return value;
}

/**
 * Check optional version metadata carried on `segment.started` headers written
 * by newer ANO versions. Legacy segments omit these fields and remain valid.
 */
export function assertSegmentHeaderVersionCompatible(event: LedgerEvent, segment?: string): void {
  if (event.kind !== 'segment.started') return;
  const formatVersion = optionalPositiveInt(event.payload['ledger_format_version'], 'ledger_format_version', event.id);
  const minReaderVersion = optionalPositiveInt(event.payload['min_reader_version'], 'min_reader_version', event.id);
  const eventSchemaVersion = optionalPositiveInt(event.payload['event_schema_version'], 'event_schema_version', event.id);
  if (minReaderVersion !== undefined && formatVersion !== undefined && minReaderVersion > formatVersion) {
    throw new LedgerIntegrityError(
      `Invalid segment.started event ${event.id}: min_reader_version (${minReaderVersion}) exceeds ledger_format_version (${formatVersion})`,
    );
  }
  const requiredFormat = minReaderVersion ?? formatVersion;
  if (requiredFormat !== undefined && requiredFormat > LEDGER_FORMAT_VERSION) {
    throw new LedgerNewerVersionError(
      `Ledger segment requires format version ${requiredFormat}, but this version of ANO supports up to format version ${LEDGER_FORMAT_VERSION}. Please upgrade ANO.`,
      {
        reason: 'format_version',
        foundFormatVersion: requiredFormat,
        supportedFormatVersion: LEDGER_FORMAT_VERSION,
        ...(eventSchemaVersion === undefined ? {} : { foundEventSchemaVersion: eventSchemaVersion }),
        supportedEventSchemaVersion: LEDGER_EVENT_SCHEMA_VERSION,
        ...(segment === undefined ? {} : { segment }),
      },
    );
  }
  if (eventSchemaVersion !== undefined && eventSchemaVersion > LEDGER_EVENT_SCHEMA_VERSION) {
    throw new LedgerNewerVersionError(
      `Ledger segment uses event schema version ${eventSchemaVersion}, but this version of ANO supports up to event schema version ${LEDGER_EVENT_SCHEMA_VERSION}. Please upgrade ANO.`,
      {
        reason: 'event_schema_version',
        ...(formatVersion === undefined ? {} : { foundFormatVersion: formatVersion }),
        supportedFormatVersion: LEDGER_FORMAT_VERSION,
        foundEventSchemaVersion: eventSchemaVersion,
        supportedEventSchemaVersion: LEDGER_EVENT_SCHEMA_VERSION,
        ...(segment === undefined ? {} : { segment }),
      },
    );
  }
}

export interface ViewReplayEntry { event: LedgerEvent; segment: string }
export type TaskStatus = 'todo' | 'in_progress' | 'done' | 'cancelled';
export interface LedgerOwnedFile { path: string; sha256: string }
export interface LedgerTask {
  id: string;
  status: TaskStatus;
  declaredFiles: string[];
  ownedFiles?: LedgerOwnedFile[];
  title?: string;
  verdict?: unknown;
  evidenceIds?: string[];
  originalStatus?: string;
  verified?: boolean;
  migrationWarning?: string;
}
export interface LedgerEvidence {
  id: string;
  taskId: string;
  evidence: Record<string, unknown>;
  testFiles: string[];
}
