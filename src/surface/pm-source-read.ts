import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { constants as fsConstants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { assertProjectPath } from '../core/paths.ts';
import { ledgerSourceCursorKey } from '../ledger/source-read.ts';

export const PM_TASK_SOURCE_PAGE_DEFAULT_BYTES = 1_024;
export const PM_TASK_SOURCE_PAGE_MIN_BYTES = 128;
export const PM_TASK_SOURCE_PAGE_MAX_BYTES = 65_536;
export const PM_TASK_SOURCE_MAX_FILE_BYTES = 64 * 1024 * 1024;

export interface PmTaskSourceRequest {
  readonly cursor?: string;
  readonly snapshotId?: string;
  readonly pageBytes?: number;
  readonly taskIds?: readonly string[];
  readonly statuses?: readonly string[];
  readonly newestFirst?: boolean;
  readonly missingTaskIds?: readonly string[];
}

export interface PmTaskSourceChunk {
  readonly task_index: number;
  readonly task_id: string;
  readonly status: string;
  readonly content_sha256: string;
  readonly content_bytes: number;
  readonly content_codepoints: number;
  readonly offset_codepoints: number;
  readonly fragment: string;
  readonly fragment_sha256: string;
  readonly fragment_bytes: number;
  readonly final_fragment: boolean;
  readonly untrusted: true;
  readonly provenance: { readonly kind: 'pm-task'; readonly file: '.pm/tasks.json'; readonly task_id: string };
}

export interface PmTaskSourcePage {
  readonly snapshot_id: string;
  readonly source_file: '.pm/tasks.json';
  readonly task_ids: readonly string[] | null;
  readonly source_sha256: string;
  readonly source_bytes: number;
  readonly total_tasks: number;
  readonly matched_tasks: number;
  readonly available_statuses: readonly string[];
  readonly missing_task_ids: readonly string[];
  readonly scope_complete: boolean;
  readonly page_bytes: number;
  readonly returned_bytes: number;
  readonly chunks: readonly PmTaskSourceChunk[];
  readonly next_cursor: string | null;
  readonly has_more: boolean;
  readonly complete: boolean;
  readonly untrusted: true;
}

export class PmTaskSourceError extends Error {
  readonly code = 'PM_TASK_SOURCE_UNAVAILABLE';
  constructor(message: string) { super(message); this.name = 'PmTaskSourceError'; }
}

export class PmTaskSourceChangedError extends Error {
  readonly code = 'SOURCE_SNAPSHOT_CHANGED';
  constructor(message = 'PM task source changed during continuation; restart from a fresh snapshot') { super(message); this.name = 'PmTaskSourceChangedError'; }
}

export class PmTaskSourceCursorError extends Error {
  readonly code = 'SOURCE_CURSOR_INVALID';
  constructor(message: string) { super(message); this.name = 'PmTaskSourceCursorError'; }
}

interface RawTask { readonly id: string; readonly status: string; readonly raw: string }
interface PmCursor {
  readonly v: 1;
  readonly mac: string;
  readonly scope_blob: string;
  readonly snapshot_id: string;
  readonly source_sha256: string;
  readonly scope_sha256: string;
  readonly task_index: number;
  readonly offset_codepoints: number;
  readonly prefix_sha256: string;
}

function sha256(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
}
function cursorMac(value: Omit<PmCursor, 'mac'>, key: Buffer): string { return createHmac('sha256', key).update(canonical(value)).digest('hex'); }
interface PmScope {
  readonly statuses: readonly string[];
  readonly task_ids: readonly string[] | null;
  readonly missing_task_ids: readonly string[];
  readonly newest_first: boolean;
}

function encodeScopeBlob(scope: PmScope): string {
  return deflateRawSync(Buffer.from(canonical(scope), 'utf8'), { level: 9 }).toString('base64url');
}
function decodeScopeBlob(blob: string): PmScope {
  try {
    if (typeof blob !== 'string' || blob.length > 1_048_576) throw new Error('invalid scope blob');
    const parsed = JSON.parse(inflateRawSync(Buffer.from(blob, 'base64url'), { maxOutputLength: 16_777_216 }).toString('utf8')) as Record<string, unknown>;
    if (!Array.isArray(parsed['statuses']) || !parsed['statuses'].every((status) => typeof status === 'string')
      || !Array.isArray(parsed['missing_task_ids']) || !parsed['missing_task_ids'].every((id) => typeof id === 'string')
      || (parsed['task_ids'] !== null && (!Array.isArray(parsed['task_ids']) || !parsed['task_ids'].every((id) => typeof id === 'string')))
      || typeof parsed['newest_first'] !== 'boolean') throw new Error('invalid scope fields');
    return {
      statuses: parsed['statuses'] as string[],
      task_ids: parsed['task_ids'] as string[] | null,
      missing_task_ids: parsed['missing_task_ids'] as string[],
      newest_first: parsed['newest_first'],
    };
  } catch (error) { throw new PmTaskSourceCursorError(`Invalid PM task cursor scope: ${error instanceof Error ? error.message : String(error)}`); }
}
function hashScope(scope: PmScope): string { return sha256(canonical(scope)); }

function encodeCursor(value: Omit<PmCursor, 'mac'>, key: Buffer): string { return Buffer.from(JSON.stringify({ ...value, mac: cursorMac(value, key) }), 'utf8').toString('base64url'); }
function decodeCursor(value: string, key: Buffer): PmCursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Record<string, unknown>;
    for (const field of ['scope_blob', 'snapshot_id', 'source_sha256', 'scope_sha256', 'prefix_sha256', 'mac']) {
      if (typeof parsed[field] !== 'string' || (field === 'scope_blob' ? parsed[field] === '' : !/^[a-f0-9]{64}$/u.test(parsed[field] as string))) throw new Error(`invalid ${field}`);
    }
    if (parsed['v'] !== 1 || !Number.isSafeInteger(parsed['task_index']) || (parsed['task_index'] as number) < 0
      || !Number.isSafeInteger(parsed['offset_codepoints']) || (parsed['offset_codepoints'] as number) < 0) throw new Error('invalid cursor position');
    const { mac, ...unsigned } = parsed as unknown as PmCursor;
    const expected = Buffer.from(cursorMac(unsigned, key), 'hex');
    const actual = Buffer.from(mac, 'hex');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error('cursor authentication failed');
    return parsed as unknown as PmCursor;
  } catch (error) { throw new PmTaskSourceCursorError(`Invalid PM task cursor: ${error instanceof Error ? error.message : String(error)}`); }
}

function skipSpace(text: string, start: number): number { let at = start; while (/\s/u.test(text[at] ?? '')) at += 1; return at; }
function jsonValueEnd(text: string, start: number): number {
  const first = text[start];
  if (first === '"') {
    let escaped = false;
    for (let at = start + 1; at < text.length; at += 1) {
      const char = text[at]!;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') return at + 1;
    }
    throw new PmTaskSourceError('PM task JSON contains an unterminated string');
  }
  if (first === '{' || first === '[') {
    const stack = [first === '{' ? '}' : ']'];
    let inString = false;
    let escaped = false;
    for (let at = start + 1; at < text.length; at += 1) {
      const char = text[at]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
      } else if (char === '"') inString = true;
      else if (char === '{') stack.push('}');
      else if (char === '[') stack.push(']');
      else if (char === '}' || char === ']') {
        if (stack.pop() !== char) throw new PmTaskSourceError('PM task JSON has mismatched delimiters');
        if (stack.length === 0) return at + 1;
      }
    }
    throw new PmTaskSourceError('PM task JSON contains an unterminated object or array');
  }
  let at = start;
  while (at < text.length && !/[\s,\]}]/u.test(text[at]!)) at += 1;
  if (at === start) throw new PmTaskSourceError('PM task JSON contains an invalid value');
  return at;
}

function taskArrayStart(text: string): number {
  const root = skipSpace(text, 0);
  if (text[root] !== '{') throw new PmTaskSourceError('.pm/tasks.json root must be an object');
  let at = root + 1;
  while (true) {
    at = skipSpace(text, at);
    if (text[at] === '}') break;
    if (text[at] !== '"') throw new PmTaskSourceError('.pm/tasks.json has an invalid root key');
    const keyEnd = jsonValueEnd(text, at);
    const key = JSON.parse(text.slice(at, keyEnd)) as unknown;
    at = skipSpace(text, keyEnd);
    if (text[at] !== ':') throw new PmTaskSourceError('.pm/tasks.json has an invalid root member');
    const valueStart = skipSpace(text, at + 1);
    const valueEnd = jsonValueEnd(text, valueStart);
    if (key === 'tasks') {
      if (text[valueStart] !== '[') throw new PmTaskSourceError('.pm/tasks.json tasks field must be an array');
      return valueStart;
    }
    at = skipSpace(text, valueEnd);
    if (text[at] === ',') at += 1;
    else if (text[at] !== '}') throw new PmTaskSourceError('.pm/tasks.json has an invalid root separator');
  }
  throw new PmTaskSourceError('.pm/tasks.json is missing the authoritative tasks array');
}

function extractTasks(text: string): RawTask[] {
  let full: unknown;
  try { full = JSON.parse(text) as unknown; }
  catch (error) { throw new PmTaskSourceError(`Authoritative .pm/tasks.json is invalid JSON: ${error instanceof Error ? error.message : String(error)}`); }
  if (full === null || typeof full !== 'object' || Array.isArray(full) || !Array.isArray((full as Record<string, unknown>)['tasks'])) {
    throw new PmTaskSourceError('.pm/tasks.json must contain a top-level tasks array');
  }
  const listStart = taskArrayStart(text);
  const tasks: RawTask[] = [];
  const seen = new Set<string>();
  let at = listStart + 1;
  while (true) {
    at = skipSpace(text, at);
    if (text[at] === ']') break;
    if (text[at] !== '{') throw new PmTaskSourceError('.pm/tasks.json contains a non-object task record');
    const end = jsonValueEnd(text, at);
    const raw = text.slice(at, end);
    const task = JSON.parse(raw) as Record<string, unknown>;
    if (typeof task['id'] !== 'string' || typeof task['status'] !== 'string') throw new PmTaskSourceError('PM task record requires string id and status');
    if (seen.has(task['id'])) throw new PmTaskSourceError(`.pm/tasks.json contains duplicate task id ${task['id']}`);
    seen.add(task['id']);
    tasks.push({ id: task['id'], status: task['status'], raw });
    at = skipSpace(text, end);
    if (text[at] === ',') at += 1;
    else if (text[at] !== ']') throw new PmTaskSourceError('.pm/tasks.json has an invalid task separator');
  }
  return tasks;
}

function readAuthoritativePmTasks(root: string): { text: string; fileHash: string; bytes: number; realRoot: string } {
  const absoluteRoot = resolve(root);
  const realRoot = realpathSync.native(absoluteRoot);
  const directory = resolve(absoluteRoot, '.pm');
  const taskFile = resolve(directory, 'tasks.json');
  try {
    const pmStat = lstatSync(directory);
    if (!pmStat.isDirectory() || pmStat.isSymbolicLink()) throw new PmTaskSourceError('Authoritative .pm directory must be a regular project directory');
    const taskStat = lstatSync(taskFile);
    if (!taskStat.isFile() || taskStat.isSymbolicLink() || taskStat.size > PM_TASK_SOURCE_MAX_FILE_BYTES) throw new PmTaskSourceError('Authoritative .pm/tasks.json must be a bounded regular file');
  } catch (error) {
    if (error instanceof PmTaskSourceError) throw error;
    throw new PmTaskSourceError(`Cannot read authoritative .pm/tasks.json: ${error instanceof Error ? error.message : String(error)}`);
  }
  const fd = openSync(taskFile, fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0));
  try {
    const before = fstatSync(fd);
    const bytes = readFileSync(fd);
    const after = fstatSync(fd);
    if (!before.isFile() || before.size !== bytes.length || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.dev !== before.dev || after.ino !== before.ino) {
      throw new PmTaskSourceChangedError('Authoritative .pm/tasks.json changed while it was being read');
    }
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), fileHash: sha256(bytes), bytes: bytes.length, realRoot };
  } finally { closeSync(fd); }
}

function fragmentFrom(text: string, offset: number, maxBytes: number): { text: string; nextOffset: number; bytes: number } {
  let points = 0;
  let bytes = 0;
  let output = '';
  for (const point of text) {
    if (points < offset) { points += 1; continue; }
    const size = Buffer.byteLength(point, 'utf8');
    if (bytes + size > maxBytes) break;
    output += point;
    bytes += size;
    points += 1;
  }
  return { text: output, nextOffset: points, bytes };
}

/** Read exact PM task objects in the requested status scope, preserving source JSON and hash binding. */
export function readPmTaskSourcePage(root: string, request: PmTaskSourceRequest = {}): PmTaskSourcePage {
  const pageBytes = request.pageBytes ?? PM_TASK_SOURCE_PAGE_DEFAULT_BYTES;
  if (!Number.isSafeInteger(pageBytes) || pageBytes < PM_TASK_SOURCE_PAGE_MIN_BYTES || pageBytes > PM_TASK_SOURCE_PAGE_MAX_BYTES) {
    throw new RangeError(`pageBytes must be in [${PM_TASK_SOURCE_PAGE_MIN_BYTES}, ${PM_TASK_SOURCE_PAGE_MAX_BYTES}]`);
  }
  const source = readAuthoritativePmTasks(root);
  const key = ledgerSourceCursorKey(root);
  const cursor = request.cursor === undefined ? undefined : decodeCursor(request.cursor, key);
  const tasks = extractTasks(source.text);
  const boundScope = cursor === undefined ? undefined : decodeScopeBlob(cursor.scope_blob);
  if (cursor !== undefined && boundScope !== undefined) {
    if (hashScope(boundScope) !== cursor.scope_sha256) throw new PmTaskSourceCursorError('PM task cursor scope hash does not match its authenticated scope');
    if (request.statuses !== undefined && canonical([...new Set(request.statuses)].sort()) !== canonical(boundScope.statuses)) throw new PmTaskSourceCursorError('PM task cursor statuses do not match the bound scope');
    if (request.taskIds !== undefined && canonical([...new Set(request.taskIds)].sort()) !== canonical(boundScope.task_ids ?? [])) throw new PmTaskSourceCursorError('PM task cursor task ids do not match the bound scope');
    if (request.missingTaskIds !== undefined && canonical([...new Set(request.missingTaskIds)].sort()) !== canonical(boundScope.missing_task_ids)) throw new PmTaskSourceCursorError('PM task cursor missing task ids do not match the bound scope');
    if (request.newestFirst !== undefined && request.newestFirst !== boundScope.newest_first) throw new PmTaskSourceCursorError('PM task cursor order does not match the bound scope');
  }
  const requestedScope: PmScope = {
    statuses: [...new Set(request.statuses ?? ['in_progress'])].sort(),
    task_ids: request.taskIds === undefined ? null : [...new Set(request.taskIds)].sort(),
    missing_task_ids: [...new Set(request.missingTaskIds ?? [])].sort(),
    newest_first: request.newestFirst !== false,
  };
  const effectiveScope = boundScope ?? requestedScope;
  const presentTaskIds = new Set(tasks.map((task) => task.id));
  const effectiveMissingTaskIds = [...new Set([
    ...effectiveScope.missing_task_ids,
    ...(effectiveScope.task_ids ?? []).filter((id) => !presentTaskIds.has(id)),
  ])].sort();
  const scope: PmScope = { ...effectiveScope, missing_task_ids: effectiveMissingTaskIds };
  const { statuses, task_ids: taskIds, newest_first: newestFirst } = scope;
  const computeScopeHash = hashScope(scope);
  const snapshotId = sha256(`${source.realRoot}\0.pm/tasks.json\0${source.fileHash}\0${computeScopeHash}`);
  let selected = tasks.filter((task) => statuses.includes(task.status) && (taskIds === null || taskIds.includes(task.id)));
  if (newestFirst) selected = selected.reverse();
  if (cursor && (cursor.snapshot_id !== snapshotId || cursor.source_sha256 !== source.fileHash || cursor.scope_sha256 !== computeScopeHash)) {
    throw new PmTaskSourceChangedError();
  }
  if (request.snapshotId !== undefined && request.snapshotId !== snapshotId) throw new PmTaskSourceChangedError();
  let taskIndex = cursor?.task_index ?? 0;
  let offset = cursor?.offset_codepoints ?? 0;
  if (taskIndex > selected.length) throw new PmTaskSourceCursorError('Task cursor points past the end of the current source scope');
  const current = selected[taskIndex];
  const prefix = current === undefined ? '' : Array.from(current.raw).slice(0, offset).join('');
  if (cursor && sha256(prefix) !== cursor.prefix_sha256) throw new PmTaskSourceCursorError('PM task cursor prefix does not match source');

  const chunks: PmTaskSourceChunk[] = [];
  let returnedBytes = 0;
  while (taskIndex < selected.length && returnedBytes < pageBytes) {
    const task = selected[taskIndex]!;
    const length = Array.from(task.raw).length;
    const fragment = fragmentFrom(task.raw, offset, pageBytes - returnedBytes);
    if (!fragment.text) break;
    const finalFragment = fragment.nextOffset >= length;
    chunks.push({
      task_index: taskIndex,
      task_id: task.id,
      status: task.status,
      content_sha256: sha256(task.raw),
      content_bytes: Buffer.byteLength(task.raw, 'utf8'),
      content_codepoints: length,
      offset_codepoints: offset,
      fragment: fragment.text,
      fragment_sha256: sha256(Buffer.from(fragment.text, 'utf8')),
      fragment_bytes: fragment.bytes,
      final_fragment: finalFragment,
      untrusted: true,
      provenance: { kind: 'pm-task', file: '.pm/tasks.json', task_id: task.id },
    });
    returnedBytes += fragment.bytes;
    if (finalFragment) { taskIndex += 1; offset = 0; }
    else { offset = fragment.nextOffset; break; }
  }
  const eventsComplete = taskIndex >= selected.length;
  const scopeComplete = effectiveMissingTaskIds.length === 0;
  const complete = eventsComplete && scopeComplete;
  const nextTask = selected[taskIndex];
  const nextPrefix = nextTask === undefined ? '' : Array.from(nextTask.raw).slice(0, offset).join('');
  const nextCursor = eventsComplete ? null : encodeCursor({
    v: 1, scope_blob: encodeScopeBlob(scope), snapshot_id: snapshotId, source_sha256: source.fileHash, scope_sha256: computeScopeHash,
    task_index: taskIndex, offset_codepoints: offset, prefix_sha256: sha256(nextPrefix),
  }, key);
  return {
    snapshot_id: snapshotId,
    source_file: '.pm/tasks.json',
    task_ids: taskIds,
    source_sha256: source.fileHash,
    source_bytes: source.bytes,
    total_tasks: tasks.filter((task) => statuses.includes(task.status)).length,
    matched_tasks: selected.length,
    available_statuses: [...new Set(tasks.map((task) => task.status))].sort(),
    missing_task_ids: effectiveMissingTaskIds,
    scope_complete: scopeComplete,
    page_bytes: pageBytes,
    returned_bytes: returnedBytes,
    chunks,
    next_cursor: nextCursor,
    has_more: !eventsComplete,
    complete,
    untrusted: true,
  };
}
