import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { syncDirectories, writeFileAtomically } from '../core/durable.ts';
import { withFileLockSync } from '../core/lock.ts';
import { canonicalJson, hashEvent, type LedgerEvent } from './event.ts';

interface ReplaySegmentLike {
  readonly name: string;
  readonly events: readonly LedgerEvent[];
  readonly rawEventLines: readonly Buffer[];
  readonly committedBytes: number;
  readonly rawSha256: string;
}

interface ReplayResult {
  readonly segments: readonly ReplaySegmentLike[];
  readonly entries: ReadonlyArray<{ readonly event: LedgerEvent; readonly segment: string }>;
  readonly rawEventsById: ReadonlyMap<string, Buffer>;
}

export const LEDGER_SOURCE_PAGE_DEFAULT_BYTES = 16_384;
export const LEDGER_SOURCE_PAGE_MIN_BYTES = 128;
export const LEDGER_SOURCE_PAGE_MAX_BYTES = 262_144;

const sourceTaskStatuses = ['todo', 'in_progress', 'done', 'cancelled'] as const;
type SourceTaskStatus = typeof sourceTaskStatuses[number];

export interface LedgerTaskSourceState {
  readonly id: string;
  readonly status: string;
  readonly declaredFiles: readonly string[];
}

export interface LedgerSourceReadRequest {
  readonly snapshotId?: string;
  readonly cursor?: string;
  readonly pageBytes?: number;
  readonly taskIds?: readonly string[];
  /** Task-selection status supplied by the caller and bound into continuation cursors. */
  readonly taskStatus?: SourceTaskStatus;
  readonly relatedFiles?: readonly string[];
  readonly includeAllEvents?: boolean;
  readonly includeRelatedHistory?: boolean;
  readonly missingTaskIds?: readonly string[];
  readonly sessionIds?: readonly string[];
  readonly newestFirst?: boolean;
  readonly cursorKey?: Buffer;
}

export interface LedgerSourceChunk {
  readonly event_index: number;
  readonly event_id: string;
  /** Ledger hash of the parsed source event; verifies the event-chain identity. */
  readonly event_hash: string;
  /** SHA-256 of the UTF-8 JSON text reconstructed from all fragments. */
  readonly content_sha256: string;
  readonly content_bytes: number;
  readonly content_codepoints: number;
  readonly offset_codepoints: number;
  readonly fragment: string;
  readonly fragment_sha256: string;
  readonly fragment_bytes: number;
  readonly final_fragment: boolean;
  readonly untrusted: true;
  readonly provenance: { readonly kind: 'ledger-event'; readonly event_id: string };
}

export interface LedgerSourceReadPage {
  readonly snapshot_id: string;
  readonly total_events: number;
  readonly missing_task_ids: readonly string[];
  readonly scope_complete: boolean;
  readonly segment_count: number;
  readonly source_heads: readonly { readonly segment: string; readonly head_hash: string | null; readonly tail_hash: string | null; readonly event_count: number }[];
  readonly segment_manifest_sha256: string;
  readonly scope_hash: string;
  readonly scope: { readonly task_ids: readonly string[]; readonly task_status: SourceTaskStatus | null; readonly related_files: readonly string[]; readonly all_events: boolean; readonly include_related_history: boolean; readonly order: 'oldest-first' | 'newest-first' };
  readonly selected_task_ids: readonly string[];
  readonly page_bytes: number;
  readonly returned_bytes: number;
  readonly chunks: readonly LedgerSourceChunk[];
  readonly next_cursor: string | null;
  readonly has_more: boolean;
  /** True only when every returned-scope event was emitted and every requested task ID resolved. */
  readonly complete: boolean;
}

export class LedgerSourceSnapshotChangedError extends Error {
  readonly code = 'SOURCE_SNAPSHOT_CHANGED';
  constructor(message = 'Ledger source changed during continuation; restart from a fresh snapshot') {
    super(message);
    this.name = 'LedgerSourceSnapshotChangedError';
  }
}

export class LedgerSourceCursorError extends Error {
  readonly code = 'SOURCE_CURSOR_INVALID';
  constructor(message: string) {
    super(message);
    this.name = 'LedgerSourceCursorError';
  }
}

interface Cursor {
  readonly v: 1;
  readonly mac: string;
  readonly scope_blob: string;
  readonly snapshot_id: string;
  readonly scope_hash: string;
  readonly event_index: number;
  readonly offset_codepoints: number;
  readonly prefix_sha256: string;
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function encodeScopeBlob(scope: ReturnType<typeof scopeDescriptor>, taskIds: readonly string[], missingTaskIds: readonly string[], sessionIds: readonly string[]): string {
  return deflateRawSync(Buffer.from(canonicalJson({
    t: taskIds,
    m: missingTaskIds,
    q: sessionIds,
    s: scope.task_status,
    f: scope.related_files,
    a: scope.all_events ? 1 : 0,
    h: scope.include_related_history ? 1 : 0,
    o: scope.order === 'newest-first' ? 1 : 0,
  }), 'utf8'), { level: 9 }).toString('base64url');
}

function cursorStringArray(value: unknown, field: string, maxLength: number): string[] {
  if (!Array.isArray(value) || value.length > 256 || !value.every((entry) => typeof entry === 'string' && entry.length > 0 && entry.length <= maxLength)) {
    throw new Error(`invalid ${field}`);
  }
  const entries = value as string[];
  if (canonicalJson(entries) !== canonicalJson([...new Set(entries)].sort())) throw new Error(`${field} must be sorted and unique`);
  return [...entries];
}

function decodeScopeBlob(blob: string): { scope: ReturnType<typeof scopeDescriptor>; taskIds: string[]; missingTaskIds: string[]; sessionIds: string[] } {
  try {
    if (blob.length > 4096) throw new Error('scope blob exceeds maximum size');
    const parsed = JSON.parse(inflateRawSync(Buffer.from(blob, 'base64url'), { maxOutputLength: 16_384 }).toString('utf8')) as Record<string, unknown>;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid scope fields');
    const taskIds = cursorStringArray(parsed['t'], 'task_ids', 128);
    const missingTaskIds = cursorStringArray(parsed['m'], 'missing_task_ids', 128);
    const sessionIds = cursorStringArray(parsed['q'], 'session_ids', 128);
    const relatedFiles = cursorStringArray(parsed['f'], 'related_files', 1024);
    if (missingTaskIds.some((id) => !taskIds.includes(id)) || relatedFiles.some((file) => file.includes('\\'))) throw new Error('invalid scope fields');
    if ((parsed['a'] !== 0 && parsed['a'] !== 1) || (parsed['h'] !== 0 && parsed['h'] !== 1)
      || (parsed['o'] !== 0 && parsed['o'] !== 1)
      || (parsed['s'] !== null && !sourceTaskStatuses.includes(parsed['s'] as SourceTaskStatus))) throw new Error('invalid scope fields');
    return {
      taskIds,
      missingTaskIds,
      sessionIds,
      scope: {
        task_ids: taskIds, task_status: parsed['s'] as SourceTaskStatus | null, related_files: relatedFiles, all_events: parsed['a'] === 1,
        include_related_history: parsed['h'] === 1,
        order: parsed['o'] === 1 ? 'newest-first' : 'oldest-first',
      },
    };
  } catch (error) { throw new LedgerSourceCursorError(`Invalid source cursor scope: ${error instanceof Error ? error.message : String(error)}`); }
}

function sourceScopeHash(scope: ReturnType<typeof scopeDescriptor>, taskIds: readonly string[], missingTaskIds: readonly string[], sessionIds: readonly string[]): string {
  return sha256(canonicalJson({ ...scope, missing_task_ids: missingTaskIds, task_ids: taskIds, session_ids: sessionIds }));
}

function readExistingCursorKey(keyPath: string): Buffer | null {
  let stat;
  try {
    stat = lstatSync(keyPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Ledger source cursor key must be a regular file');
  const stored = readFileSync(keyPath);
  if (stored.length !== 32) throw new Error('Ledger source cursor key has an invalid length');
  return stored;
}

/** Cursor keys whose directory chain has been synced in this process. */
const durableCursorKeyPaths = new Set<string>();

export function ledgerSourceCursorKey(root: string): Buffer {
  const resolvedRoot = resolve(root);
  const directory = join(resolvedRoot, '.ano', 'cache');
  const keyPath = join(directory, '.source-read.cursor-key');
  // Fast path: once created atomically and directory-synced, the cursor key is
  // immutable, so avoid taking the cross-process lock on every read.
  const cached = readExistingCursorKey(keyPath);
  if (cached !== null) {
    if (!durableCursorKeyPaths.has(keyPath)) {
      syncDirectories(directory, resolvedRoot);
      durableCursorKeyPaths.add(keyPath);
    }
    return cached;
  }
  durableCursorKeyPaths.delete(keyPath);
  mkdirSync(directory, { recursive: true });
  return withFileLockSync(join(directory, '.source-read.cursor-key.lock'), () => {
    const inside = readExistingCursorKey(keyPath);
    if (inside !== null) {
      if (!durableCursorKeyPaths.has(keyPath)) {
        syncDirectories(directory, resolvedRoot);
        durableCursorKeyPaths.add(keyPath);
      }
      return inside;
    }
    const key = randomBytes(32);
    writeFileAtomically(keyPath, key, { mode: 0o600 });
    syncDirectories(directory, resolvedRoot);
    durableCursorKeyPaths.add(keyPath);
    return readExistingCursorKey(keyPath)!;
  });
}

function scopeDescriptor(request: LedgerSourceReadRequest): { task_ids: string[]; task_status: SourceTaskStatus | null; related_files: string[]; all_events: boolean; include_related_history: boolean; order: 'oldest-first' | 'newest-first' } {
  if (request.taskStatus !== undefined && !sourceTaskStatuses.includes(request.taskStatus)) throw new RangeError(`Invalid taskStatus: ${String(request.taskStatus)}`);
  const taskIds = [...new Set(request.taskIds ?? [])].sort();
  const requestedFiles = request.relatedFiles ?? [];
  const relatedFiles = [...new Set(requestedFiles.map((file) => file.replaceAll('\\', '/')))].sort();
  return { task_ids: taskIds, task_status: request.taskStatus ?? null, related_files: relatedFiles, all_events: request.includeAllEvents === true, include_related_history: request.includeRelatedHistory !== false, order: request.newestFirst === false ? 'oldest-first' : 'newest-first' };
}

function normalizePath(path: string): string {
  return path.includes('\\') ? path.replaceAll('\\', '/') : path;
}

/**
 * Scope match for one event. The caller builds the lookup sets once: rebuilding
 * them per event (and normalizing every declared path) dominated large-ledger
 * paging, because each event can carry a long path list.
 */
function eventMatchesScope(event: LedgerEvent, taskIds: ReadonlySet<string>, relatedFiles: ReadonlySet<string>, sessionIds: readonly string[], includeAllEvents: boolean, relatedNoteIds: ReadonlySet<string>, relatedFactKeys: ReadonlySet<string>): boolean {
  if (includeAllEvents) return true;
  if (taskIds.size === 0 && relatedFiles.size === 0 && sessionIds.length === 0) return false;
  const payload = event.payload;
  const taskId = payload['task_id'] ?? (event.kind === 'task.created' ? payload['id'] : undefined);
  if (typeof taskId === 'string' && taskIds.has(taskId)) return true;
  if (typeof payload['host_session_id'] === 'string' && sessionIds.includes(payload['host_session_id'])) return true;
  if ((event.kind === 'memory.revised' || event.kind === 'memory.conflict.resolved') && typeof payload['fact_key'] === 'string' && relatedFactKeys.has(payload['fact_key'])) return true;
  if (event.kind === 'memory.related' && (relatedNoteIds.has(String(payload['from_ref'])) || relatedNoteIds.has(String(payload['to_ref'])))) return true;
  if (event.kind === 'note.recorded' && relatedNoteIds.has(String(payload['note_id']))) return true;
  if (relatedFiles.size > 0) {
    for (const key of ['declared_files', 'test_files', 'files_changed', 'files'] as const) {
      const entries = payload[key];
      if (Array.isArray(entries) && entries.some((path) => typeof path === 'string' && relatedFiles.has(normalizePath(path)))) return true;
    }
    const anchor = payload['anchor'];
    if (anchor !== null && typeof anchor === 'object' && !Array.isArray(anchor)) {
      const file = (anchor as Record<string, unknown>)['file'];
      if (typeof file === 'string' && relatedFiles.has(normalizePath(file))) return true;
    }
    const baseline = payload['dirty_baseline'];
    if (Array.isArray(baseline) && baseline.some((entry) => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return false;
      const path = (entry as Record<string, unknown>)['path'];
      return typeof path === 'string' && relatedFiles.has(normalizePath(path));
    })) return true;
  }
  if (event.kind === 'note.recorded' && typeof payload['text'] === 'string') {
    try {
      const summary = JSON.parse(payload['text']) as Record<string, unknown>;
      if (typeof summary['host_session_id'] === 'string' && sessionIds.includes(summary['host_session_id'])) return true;
      const tasks = summary['tasks'];
      if (Array.isArray(tasks) && tasks.some((item) => item !== null && typeof item === 'object' && !Array.isArray(item) && taskIds.has(String((item as Record<string, unknown>)['id'])))) return true;
      const changed = summary['files_changed'];
      if (Array.isArray(changed) && changed.some((path) => typeof path === 'string' && relatedFiles.has(normalizePath(path)))) return true;
    } catch { /* arbitrary legacy note text is not a session summary */ }
  }
  return false;
}

function buildSegmentManifest(replay: ReplayResult) {
  return replay.segments.map((segment) => ({
    name: segment.name,
    committed_bytes: segment.committedBytes,
    raw_source_sha256: segment.rawSha256,
    event_count: segment.events.length,
    head_hash: segment.events[0] ? hashEvent(segment.events[0]) : null,
    tail_hash: segment.events.at(-1) ? hashEvent(segment.events.at(-1)!) : null,
  }));
}

const manifestCache = new WeakMap<ReplayResult, { segments: ReturnType<typeof buildSegmentManifest>; sha256: string }>();

function segmentManifestFor(replay: ReplayResult) {
  let manifest = manifestCache.get(replay);
  if (!manifest) {
    const segments = buildSegmentManifest(replay);
    manifest = { segments, sha256: sha256(canonicalJson(segments)) };
    manifestCache.set(replay, manifest);
  }
  return manifest;
}

function cursorMac(cursor: Omit<Cursor, 'mac'>, key: Buffer): string {
  return createHmac('sha256', key).update(canonicalJson(cursor)).digest('hex');
}

function encodeCursor(cursor: Omit<Cursor, 'mac' | 'scope_blob'> & { readonly scope: ReturnType<typeof scopeDescriptor>; readonly taskIds: readonly string[]; readonly missingTaskIds: readonly string[]; readonly sessionIds: readonly string[] }, key: Buffer): string {
  const { scope, taskIds, missingTaskIds, sessionIds, ...fields } = cursor;
  const unsigned = { ...fields, scope_blob: encodeScopeBlob(scope, taskIds, missingTaskIds, sessionIds) };
  const signed = { ...unsigned, mac: cursorMac(unsigned, key) };
  const encoded = Buffer.from(JSON.stringify(signed), 'utf8').toString('base64url');
  if (encoded.length > 4096) throw new LedgerSourceCursorError('Source scope is too large to continue in one cursor; narrow the task/file scope');
  return encoded;
}

function decodeCursor(value: string, key: Buffer): Cursor & { readonly scope: ReturnType<typeof scopeDescriptor>; readonly taskIds: string[]; readonly missingTaskIds: string[]; readonly sessionIds: string[] } {
  try {
    if (value.length > 4096 || !/^[A-Za-z0-9_-]+$/u.test(value)) throw new Error('invalid cursor encoding');
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Record<string, unknown>;
    const fields = ['v', 'mac', 'scope_blob', 'snapshot_id', 'scope_hash', 'event_index', 'offset_codepoints', 'prefix_sha256'];
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length !== fields.length || fields.some((field) => !Object.hasOwn(parsed, field))) throw new Error('invalid cursor fields');
    if (parsed['v'] !== 1 || typeof parsed['scope_blob'] !== 'string' || !/^[A-Za-z0-9_-]{1,4096}$/u.test(parsed['scope_blob'])
      || typeof parsed['snapshot_id'] !== 'string' || !/^[a-f0-9]{64}$/u.test(parsed['snapshot_id'])
      || typeof parsed['scope_hash'] !== 'string' || !/^[a-f0-9]{64}$/u.test(parsed['scope_hash'])
      || !Number.isSafeInteger(parsed['event_index']) || (parsed['event_index'] as number) < 0
      || !Number.isSafeInteger(parsed['offset_codepoints']) || (parsed['offset_codepoints'] as number) < 0) throw new Error('invalid cursor fields');
    if (typeof parsed['prefix_sha256'] !== 'string' || !/^[a-f0-9]{64}$/u.test(parsed['prefix_sha256'])) throw new Error('invalid prefix digest');
    if (typeof parsed['mac'] !== 'string' || !/^[a-f0-9]{64}$/u.test(parsed['mac'])) throw new Error('invalid cursor authentication tag');
    const { mac, ...unsigned } = parsed as unknown as Cursor;
    const expected = Buffer.from(cursorMac(unsigned, key), 'hex');
    const actual = Buffer.from(mac, 'hex');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error('cursor authentication failed');
    const scopeData = decodeScopeBlob(parsed['scope_blob']);
    if (parsed['scope_hash'] !== sourceScopeHash(scopeData.scope, scopeData.taskIds, scopeData.missingTaskIds, scopeData.sessionIds)) throw new Error('cursor scope hash does not match its scope');
    return { ...(parsed as unknown as Cursor), ...scopeData };
  } catch (error) {
    throw new LedgerSourceCursorError(`Invalid ledger source cursor: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function fragmentFrom(text: string, offset: number, maxBytes: number): { fragment: string; nextOffset: number; bytes: number } {
  let codepoints = 0;
  let fragment = '';
  let bytes = 0;
  for (const codepoint of text) {
    if (codepoints < offset) {
      codepoints += 1;
      continue;
    }
    const size = Buffer.byteLength(codepoint, 'utf8');
    if (bytes + size > maxBytes) break;
    fragment += codepoint;
    bytes += size;
    codepoints += 1;
  }
  return { fragment, nextOffset: codepoints, bytes };
}

/**
 * Lossless, snapshot-bound read of ledger events. Payloads are emitted as
 * reconstructable JSON fragments, not summaries; callers concatenate fragments
 * per event and verify both content_sha256 and event_hash before using them.
 */
export function readLedgerSourcePage(root: string, replay: ReplayResult, request: LedgerSourceReadRequest = {}): LedgerSourceReadPage {
  const pageBytes = request.pageBytes ?? LEDGER_SOURCE_PAGE_DEFAULT_BYTES;
  const cursorKey = request.cursorKey;
  if (!Buffer.isBuffer(cursorKey) || cursorKey.length < 32) throw new Error('cursorKey must contain at least 32 bytes');
  if (!Number.isSafeInteger(pageBytes) || pageBytes < LEDGER_SOURCE_PAGE_MIN_BYTES || pageBytes > LEDGER_SOURCE_PAGE_MAX_BYTES) {
    throw new RangeError(`pageBytes must be an integer in [${LEDGER_SOURCE_PAGE_MIN_BYTES}, ${LEDGER_SOURCE_PAGE_MAX_BYTES}]`);
  }
  const suppliedCursor = request.cursor === undefined ? undefined : decodeCursor(request.cursor, cursorKey);
  if (suppliedCursor !== undefined) {
    const requestedTaskIds = [...new Set(request.taskIds ?? [])].sort();
    const requestedFiles = [...new Set((request.relatedFiles ?? []).map((file) => file.replaceAll('\\', '/')))].sort();
    const requestedSessionIds = [...new Set(request.sessionIds ?? [])].sort();
    if ((request.taskIds !== undefined && canonicalJson(requestedTaskIds) !== canonicalJson(suppliedCursor.taskIds))
      || (request.taskStatus !== undefined && request.taskStatus !== suppliedCursor.scope.task_status)
      || (request.relatedFiles !== undefined && canonicalJson(requestedFiles) !== canonicalJson(suppliedCursor.scope.related_files))
      || (request.sessionIds !== undefined && canonicalJson(requestedSessionIds) !== canonicalJson(suppliedCursor.sessionIds))
      || (request.includeAllEvents !== undefined && request.includeAllEvents !== suppliedCursor.scope.all_events)
      || (request.includeRelatedHistory !== undefined && request.includeRelatedHistory !== suppliedCursor.scope.include_related_history)
      || (request.newestFirst !== undefined && (request.newestFirst ? 'newest-first' : 'oldest-first') !== suppliedCursor.scope.order)) {
      throw new LedgerSourceCursorError('requested source options do not match the cursor-bound scope');
    }
  }
  const scope = suppliedCursor?.scope ?? scopeDescriptor(request);
  const missingTaskIds = suppliedCursor?.missingTaskIds ?? [...new Set(request.missingTaskIds ?? [])].sort();
  const effectiveTaskIds = suppliedCursor?.taskIds ?? scope.task_ids;
  const effectiveSessionIds = suppliedCursor?.sessionIds ?? [...new Set(request.sessionIds ?? [])].sort();
  const scopeHash = sourceScopeHash(scope, effectiveTaskIds, missingTaskIds, effectiveSessionIds);
  if (suppliedCursor !== undefined && suppliedCursor.scope_hash !== scopeHash) throw new LedgerSourceCursorError('cursor scope does not match the requested source page');
  const scopeComplete = missingTaskIds.length === 0;
  const manifest = segmentManifestFor(replay);
  const currentSnapshot = sha256(canonicalJson({ root: resolve(root), segments: manifest.segments, scope_hash: scopeHash }));
  if (request.snapshotId !== undefined && request.snapshotId !== currentSnapshot) throw new LedgerSourceSnapshotChangedError();
  const relatedNoteIds = new Set<string>();
  const relatedFactKeys = new Set<string>();
  const statusTaskIds = new Set(scope.task_ids);
  const sourceRelatedFiles = new Set(scope.related_files);
  for (const { event } of replay.entries) {
    if (event.kind !== 'task.created') continue;
    const taskId = event.payload['task_id'] ?? event.payload['id'];
    if (typeof taskId !== 'string' || !statusTaskIds.has(taskId)) continue;
    const declaredFiles = event.payload['declared_files'];
    if (Array.isArray(declaredFiles)) {
      for (const file of declaredFiles) if (typeof file === 'string') sourceRelatedFiles.add(file.replaceAll('\\', '/'));
    }
  }
  if (scope.include_related_history && sourceRelatedFiles.size > 0) {
    let changed = false;
    for (const { event } of replay.entries) {
      const payload = event.payload;
      if (event.kind === 'note.recorded') {
        const anchor = payload['anchor'];
        if (anchor === null || typeof anchor !== 'object' || Array.isArray(anchor)) continue;
        const path = (anchor as Record<string, unknown>)['file'];
        const noteId = payload['note_id'];
        if (typeof path === 'string' && sourceRelatedFiles.has(path.replaceAll('\\', '/')) && typeof noteId === 'string' && !relatedNoteIds.has(noteId)) {
          relatedNoteIds.add(noteId);
          changed = true;
        }
      } else if (event.kind === 'memory.revised' && typeof payload['fact_key'] === 'string') {
        const record = payload['record'];
        const anchor = record !== null && typeof record === 'object' && !Array.isArray(record) ? (record as Record<string, unknown>)['anchor'] : undefined;
        const path = anchor !== null && typeof anchor === 'object' && !Array.isArray(anchor) ? (anchor as Record<string, unknown>)['file'] : undefined;
        if (typeof path === 'string' && sourceRelatedFiles.has(path.replaceAll('\\', '/'))) {
          if (!relatedFactKeys.has(payload['fact_key'])) { relatedFactKeys.add(payload['fact_key']); changed = true; }
          if (!relatedNoteIds.has(event.id)) { relatedNoteIds.add(event.id); changed = true; }
        }
      }
    }
    while (changed) {
      changed = false;
      for (const { event } of replay.entries) {
        const payload = event.payload;
        if (event.kind === 'memory.revised') {
          const factKey = payload['fact_key'];
          const supersedes = payload['supersedes'];
          if (typeof factKey === 'string' && Array.isArray(supersedes) && supersedes.some((ref) => typeof ref === 'string' && relatedNoteIds.has(ref))) {
            if (!relatedFactKeys.has(factKey)) { relatedFactKeys.add(factKey); changed = true; }
            const eventRef = event.id;
            if (!relatedNoteIds.has(eventRef)) { relatedNoteIds.add(eventRef); changed = true; }
          } else if (typeof factKey === 'string' && relatedFactKeys.has(factKey)) {
            const record = payload['record'];
            if (!relatedFactKeys.has(factKey)) { relatedFactKeys.add(factKey); changed = true; }
            if (!relatedNoteIds.has(event.id)) { relatedNoteIds.add(event.id); changed = true; }
            if (record !== null && typeof record === 'object' && !Array.isArray(record)) {
              const anchor = (record as Record<string, unknown>)['anchor'];
              const path = anchor !== null && typeof anchor === 'object' && !Array.isArray(anchor) ? (anchor as Record<string, unknown>)['file'] : undefined;
              if (typeof path === 'string' && sourceRelatedFiles.has(path.replaceAll('\\', '/')) && !relatedNoteIds.has(event.id)) { relatedNoteIds.add(event.id); changed = true; }
            }
          }
        } else if (event.kind === 'memory.related') {
          const fromRef = payload['from_ref'];
          const toRef = payload['to_ref'];
          if (typeof fromRef === 'string' && typeof toRef === 'string' && (relatedNoteIds.has(fromRef) || relatedNoteIds.has(toRef))) {
            if (!relatedNoteIds.has(fromRef)) { relatedNoteIds.add(fromRef); changed = true; }
            if (!relatedNoteIds.has(toRef)) { relatedNoteIds.add(toRef); changed = true; }
          }
        }
      }
    }
  }
  let events = replay.entries.map((entry) => entry.event).filter((event) => eventMatchesScope(event, statusTaskIds, sourceRelatedFiles, effectiveSessionIds, scope.all_events, relatedNoteIds, relatedFactKeys));
  if (scope.order === 'newest-first') events = events.reverse();
  let eventIndex = 0;
  let offsetCodepoints = 0;
  if (suppliedCursor !== undefined) {
    const cursor = suppliedCursor;
    if (cursor.snapshot_id !== currentSnapshot || cursor.scope_hash !== scopeHash) throw new LedgerSourceSnapshotChangedError('Cursor is bound to a different ledger snapshot or read scope');
    if (request.snapshotId !== undefined && request.snapshotId !== cursor.snapshot_id) throw new LedgerSourceCursorError('snapshot_id does not match the cursor');
    if (cursor.event_index > events.length) throw new LedgerSourceCursorError('event index is past the end of this source scope');
    if (cursor.event_index === events.length && cursor.offset_codepoints !== 0) throw new LedgerSourceCursorError('end-of-source cursor has a non-zero offset');
    eventIndex = cursor.event_index;
    offsetCodepoints = cursor.offset_codepoints;
    const priorEvent = events[eventIndex];
    const prefixBytes = priorEvent === undefined ? Buffer.alloc(0) : Buffer.from(Array.from(new TextDecoder('utf-8', { fatal: true }).decode(replay.rawEventsById.get(priorEvent.id)!)).slice(0, offsetCodepoints).join(''), 'utf8');
    if (sha256(prefixBytes) !== cursor.prefix_sha256) throw new LedgerSourceCursorError('cursor prefix digest does not match the current ledger event');
  }

  const chunks: LedgerSourceChunk[] = [];
  let returnedBytes = 0;
  while (eventIndex < events.length && returnedBytes < pageBytes) {
    const event = events[eventIndex]!;
    const rawBytes = replay.rawEventsById.get(event.id);
    if (rawBytes === undefined) throw new LedgerSourceSnapshotChangedError(`Raw source bytes are unavailable for ledger event ${event.id}`);
    let sourceText: string;
    try { sourceText = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes); }
    catch { throw new LedgerSourceSnapshotChangedError(`Ledger event ${event.id} is not valid UTF-8 source data`); }
    const contentBytes = rawBytes.length;
    const contentCodepoints = Array.from(sourceText).length;
    if (offsetCodepoints > contentCodepoints) throw new LedgerSourceCursorError('fragment offset is past the end of its event');
    const fragment = fragmentFrom(sourceText, offsetCodepoints, pageBytes - returnedBytes);
    if (fragment.fragment.length === 0) break;
    const finalFragment = fragment.nextOffset >= contentCodepoints;
    chunks.push({
      event_index: eventIndex,
      event_id: event.id,
      event_hash: hashEvent(event),
      content_sha256: sha256(rawBytes),
      content_bytes: contentBytes,
      content_codepoints: contentCodepoints,
      offset_codepoints: offsetCodepoints,
      fragment: fragment.fragment,
      fragment_sha256: sha256(Buffer.from(fragment.fragment, 'utf8')),
      fragment_bytes: fragment.bytes,
      final_fragment: finalFragment,
      untrusted: true,
      provenance: { kind: 'ledger-event', event_id: event.id },
    });
    returnedBytes += fragment.bytes;
    if (finalFragment) {
      eventIndex += 1;
      offsetCodepoints = 0;
    } else {
      offsetCodepoints = fragment.nextOffset;
      break;
    }
  }
  const eventsComplete = eventIndex >= events.length;
  const complete = eventsComplete && scopeComplete;
  const nextEvent = events[eventIndex];
  const nextRaw = nextEvent === undefined ? undefined : replay.rawEventsById.get(nextEvent.id);
  if (nextEvent !== undefined && nextRaw === undefined) throw new LedgerSourceSnapshotChangedError(`Raw source bytes are unavailable for ledger event ${nextEvent.id}`);
  const nextText = nextRaw === undefined ? '' : new TextDecoder('utf-8', { fatal: true }).decode(nextRaw);
  const nextPrefix = Buffer.from(Array.from(nextText).slice(0, offsetCodepoints).join(''), 'utf8');
  const nextCursor = eventsComplete ? null : encodeCursor({
    v: 1, scope_hash: scopeHash, snapshot_id: currentSnapshot, event_index: eventIndex,
    offset_codepoints: offsetCodepoints, prefix_sha256: sha256(nextPrefix),
    scope, taskIds: effectiveTaskIds, missingTaskIds, sessionIds: effectiveSessionIds,
  }, cursorKey);
  return {
    snapshot_id: currentSnapshot,
    total_events: events.length,
    missing_task_ids: missingTaskIds,
    scope_complete: scopeComplete,
    segment_count: replay.segments.length,
    source_heads: manifest.segments.map((segment) => ({
      segment: segment.name,
      head_hash: segment.head_hash,
      tail_hash: segment.tail_hash,
      event_count: segment.event_count,
    })),
    segment_manifest_sha256: manifest.sha256,
    scope_hash: scopeHash,
    scope,
    selected_task_ids: [...statusTaskIds].sort(),
    page_bytes: pageBytes,
    returned_bytes: returnedBytes,
    chunks,
    next_cursor: nextCursor,
    has_more: !eventsComplete,
    complete,
  };
}
