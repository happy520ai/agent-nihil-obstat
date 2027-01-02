import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { canonicalJson } from '../core/canonical.ts';
import {
  isAllowedSourceRef,
  sliceDigest,
  type KnowledgeSlice,
} from './knowledge-source.ts';

/**
 * M39-02 (T-264): read-only ingestion of generic business knowledge sources.
 *
 * Hard boundaries (fail closed, never write):
 * - sqlite:// opens an existing local file with SQLITE_OPEN_READONLY via a
 *   prepared statement; only a single SELECT/WITH statement is accepted and
 *   runtime values are always bound as parameters, never interpolated.
 * - docs:// reads UTF-8 text files only (.txt/.md/.markdown/.json/.csv) inside
 *   an explicitly configured root; symlinks and path escapes are rejected.
 *   PDF/Office extraction is NOT implemented and is reported as unsupported.
 * - http:// defaults to loopback-only (127.0.0.1/localhost/::1); public network
 *   access must be explicitly opted in per call. URLs carrying credentials
 *   are rejected; redirects are re-validated hop by hop; responses are capped.
 * - Ingestion never mutates any source; reports and digests are reproducible
 *   from the recorded source_ref, captured_at and slice digests.
 */

export const KNOWLEDGE_INGEST_SCHEMA = 'ano.knowledge-ingest/1' as const;

export type IngestErrorCode =
  | 'INGEST_INVALID'
  | 'INGEST_BLOCKED'
  | 'INGEST_UNAVAILABLE'
  | 'INGEST_UNSUPPORTED'
  | 'INGEST_FAILED';

export class KnowledgeIngestError extends Error {
  readonly code: IngestErrorCode;

  constructor(code: IngestErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'KnowledgeIngestError';
    this.code = code;
  }
}

export type IngestSourceKind = 'sqlite' | 'docs' | 'http';

export interface KnowledgeIngestReport {
  schema: typeof KNOWLEDGE_INGEST_SCHEMA;
  source_ref: string;
  source_kind: IngestSourceKind;
  captured_at: string;
  status: 'ok' | 'skipped' | 'failed';
  slice_count: number;
  slice_digests: string[];
  /** SHA-256 over the canonical ingest binding; reproducible from the report. */
  source_digest: string;
  /** Redacted failure detail; never contains credentials or raw payloads. */
  error?: string;
  slices: KnowledgeSlice[];
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '::ffff:127.0.0.1']);
const DOCS_EXTENSIONS = new Set(['.txt', '.md', '.markdown', '.json', '.csv']);
const MAX_SLICES = 5000;
const MAX_SQLITE_ROWS = 5000;
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
const DEFAULT_MAX_HTTP_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Resolve a configured root (absolute, no symlink) used as the read boundary. */
function configuredRoot(root: string): string {
  const trimmed = root.trim();
  if (!isAbsolute(trimmed)) {
    throw new KnowledgeIngestError('INGEST_INVALID', 'ingest roots must be absolute paths');
  }
  let stat;
  try {
    stat = lstatSync(trimmed);
  } catch {
    throw new KnowledgeIngestError('INGEST_UNAVAILABLE', 'configured ingest root does not exist');
  }
  if (stat.isSymbolicLink()) {
    throw new KnowledgeIngestError('INGEST_BLOCKED', 'ingest roots must not be symlinks');
  }
  if (!stat.isDirectory()) {
    throw new KnowledgeIngestError('INGEST_INVALID', 'ingest roots must be directories');
  }
  return realpathSync(trimmed);
}

/** Resolve a source-relative path strictly inside a root; reject symlinks and escapes. */
function resolveInsideRoot(root: string, relativePath: string): string {
  const trimmed = relativePath.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    throw new KnowledgeIngestError('INGEST_INVALID', 'source path must be non-empty and NUL-free');
  }
  const absolute = resolve(root, trimmed);
  // A filesystem root (`/`, `C:\`) already ends with a separator.
  const within = absolute === root || absolute.startsWith(root.endsWith(sep) ? root : root + sep);
  if (!within) {
    throw new KnowledgeIngestError('INGEST_BLOCKED', 'source path escapes the configured ingest root');
  }
  let realAbsolute: string;
  try {
    realAbsolute = realpathSync(absolute);
  } catch {
    throw new KnowledgeIngestError('INGEST_UNAVAILABLE', 'source path does not exist');
  }
  const realRelative = relative(root, realAbsolute);
  if (realRelative.startsWith('..') || isAbsolute(realRelative)) {
    throw new KnowledgeIngestError('INGEST_BLOCKED', 'source path resolves outside the configured ingest root');
  }
  let stat;
  try {
    stat = lstatSync(absolute);
  } catch {
    throw new KnowledgeIngestError('INGEST_UNAVAILABLE', 'source path does not exist');
  }
  if (stat.isSymbolicLink()) {
    throw new KnowledgeIngestError('INGEST_BLOCKED', 'source paths must not be symlinks');
  }
  return realAbsolute;
}

/**
 * Resolve an absolute source file. The boundary is the file itself, so its
 * directory is canonicalized first: an ancestor may legitimately be a link
 * (macOS serves /var and /tmp from /private), and comparing the unresolved path
 * with its realpath would refuse every file below such a directory. The file
 * itself must still not be a symlink.
 */
function resolveAbsoluteFile(path: string): string {
  const target = resolve(path);
  let directory: string;
  try {
    directory = realpathSync(dirname(target));
  } catch {
    throw new KnowledgeIngestError('INGEST_UNAVAILABLE', 'source path does not exist');
  }
  return resolveInsideRoot(directory, basename(target));
}

/** Decode a local file as UTF-8 text; refuse binary content honestly. */
function readTextFile(absolute: string, maxBytes: number): string {
  const stat = statSync(absolute);
  if (!stat.isFile()) {
    throw new KnowledgeIngestError('INGEST_INVALID', 'source path is not a regular file');
  }
  if (stat.size > maxBytes) {
    throw new KnowledgeIngestError('INGEST_INVALID', `file exceeds the ${maxBytes} byte read limit`);
  }
  const buffer = readFileSync(absolute);
  if (buffer.includes(0)) {
    throw new KnowledgeIngestError('INGEST_UNSUPPORTED', 'binary files cannot be ingested as text');
  }
  const text = buffer.toString('utf8');
  if (text.includes('\uFFFD')) {
    throw new KnowledgeIngestError('INGEST_UNSUPPORTED', 'file is not valid UTF-8 text');
  }
  return text;
}

/** Deterministic chunking: prefer line/paragraph boundaries, fixed overflow fallback. */
export function chunkText(text: string, maxChars?: number, overlap?: number): string[] {
  const limit = Math.max(256, Math.min(maxChars ?? 1200, 8192));
  const keep = Math.max(0, Math.min(overlap ?? 200, Math.floor(limit / 2)));
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + limit);
    if (end < text.length) {
      const newline = text.lastIndexOf('\n', end);
      const paragraph = text.lastIndexOf('\n\n', end);
      const cut = Math.max(newline, paragraph);
      if (cut >= start + Math.floor(limit / 4)) end = cut + 1;
    }
    chunks.push(text.slice(start, end).trim());
    if (end >= text.length) break;
    start = Math.max(end - keep, start + 1);
  }
  return chunks.filter(chunk => chunk.length > 0);
}

interface SliceOptions {
  source_ref: string;
  captured_at: string;
  maxChars?: number;
  overlap?: number;
}

function sliceOptions(sourceRef: string, capturedAt: string, options: { maxChars?: number; overlap?: number }): SliceOptions {
  const result: SliceOptions = { source_ref: sourceRef, captured_at: capturedAt };
  if (options.maxChars !== undefined) result.maxChars = options.maxChars;
  if (options.overlap !== undefined) result.overlap = options.overlap;
  return result;
}

function buildSlices(sourceRef: string, chunks: string[], locatorPrefix: string, capturedAt: string, options: SliceOptions): KnowledgeSlice[] {
  if (chunks.length > MAX_SLICES) {
    throw new KnowledgeIngestError('INGEST_INVALID', `slice count exceeds the ${MAX_SLICES} slice limit`);
  }
  const fingerprint = sha256(`${sourceRef}\u0000${locatorPrefix}`).slice(0, 16);
  return chunks.map((text, index) => {
    const slice: KnowledgeSlice = {
      slice_id: `slice-${fingerprint}-${index + 1}`,
      source_ref: sourceRef,
      source_digest: '',
      text,
      locator: `${locatorPrefix}#chunk-${index + 1}`,
      captured_at: capturedAt,
      valid_from: capturedAt,
      valid_to: null,
      status: 'active',
    };
    slice.source_digest = sliceDigest(slice);
    return slice;
  });
}

function buildReport(sourceRef: string, kind: IngestSourceKind, capturedAt: string, slices: KnowledgeSlice[], error?: string): KnowledgeIngestReport {
  const report: KnowledgeIngestReport = {
    schema: KNOWLEDGE_INGEST_SCHEMA,
    source_ref: sourceRef,
    source_kind: kind,
    captured_at: capturedAt,
    status: error !== undefined ? 'failed' : slices.length > 0 ? 'ok' : 'skipped',
    slice_count: slices.length,
    slice_digests: slices.map(slice => slice.source_digest),
    source_digest: sha256(canonicalJson({
      source_ref: sourceRef,
      source_kind: kind,
      captured_at: capturedAt,
      slice_digests: slices.map(slice => slice.source_digest),
    })),
    slices,
  };
  if (error !== undefined) report.error = error;
  return report;
}

export interface SqliteIngestOptions {
  /** sqlite:// URI, e.g. sqlite:///F:/data/catalog.db (absolute) or sqlite://relative/inside/root */
  source: string;
  /** Absolute directory roots the source must resolve inside. */
  roots: readonly string[];
  /** Single SELECT/WITH statement; runtime values are bound as parameters. */
  query: string;
  /** Parameter values bound to the prepared statement placeholders. */
  params?: readonly unknown[];
  /** Optional column whitelist; omitted includes all scalar columns. */
  columns?: readonly string[];
  maxRows?: number;
  maxChars?: number;
  overlap?: number;
}

interface SqliteDatabase {
  prepare: (sql: string) => { all: (...params: unknown[]) => Array<Record<string, unknown>> };
  close: () => void;
}

async function openSqliteReadonly(absolute: string): Promise<SqliteDatabase> {
  let mod: typeof import('node:sqlite');
  try {
    mod = await import('node:sqlite');
  } catch {
    throw new KnowledgeIngestError('INGEST_UNAVAILABLE', 'node:sqlite is unavailable in this runtime');
  }
  let db: DatabaseSync;
  try {
    db = new mod.DatabaseSync(absolute, { readOnly: true });
  } catch {
    throw new KnowledgeIngestError('INGEST_UNAVAILABLE', 'source database could not be opened read-only');
  }
  return {
    prepare: sql => db.prepare(sql) as unknown as { all: (...params: unknown[]) => Array<Record<string, unknown>> },
    close: () => db.close(),
  };
}

export function scalarCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'bigint') return value.toString();
  throw new KnowledgeIngestError('INGEST_INVALID', 'only scalar cell values are supported');
}

export async function ingestSqliteSource(options: SqliteIngestOptions): Promise<KnowledgeIngestReport> {
  const capturedAt = new Date().toISOString();
  const sourceRef = options.source.trim();
  if (!sourceRef.startsWith('sqlite://')) {
    throw new KnowledgeIngestError('INGEST_INVALID', 'sqlite ingest requires a sqlite:// source');
  }
  const configuredPath = sourceRef.slice('sqlite://'.length);
  // `sqlite:///tmp/file.db` is an absolute POSIX path; Windows drive paths are
  // commonly serialized as `sqlite:///C:/...`, where the URI's extra slash is
  // not part of the native path. Preserve POSIX roots while normalizing drives.
  const relative = process.platform === 'win32' && /^\/[A-Za-z]:[\\/]/u.test(configuredPath)
    ? configuredPath.slice(1)
    : configuredPath;
  if (relative.length === 0) {
    throw new KnowledgeIngestError('INGEST_INVALID', 'sqlite source must name a database file');
  }
  if (options.roots.length === 0) {
    throw new KnowledgeIngestError('INGEST_INVALID', 'sqlite ingest requires at least one configured root');
  }
  let absolute: string;
  if (isAbsolute(relative)) {
    // Absolute source: the boundary is the file itself; still reject symlinks and NUL bytes.
    if (relative.includes('\0')) {
      throw new KnowledgeIngestError('INGEST_INVALID', 'source path must be NUL-free');
    }
    absolute = resolveAbsoluteFile(relative);
  } else {
    absolute = resolveInsideRoot(configuredRoot(options.roots[0]!), relative);
  }

  const query = options.query.trim();
  if (!/^(?:select|with)\b/is.test(query) || /;\s*(?:select|with|insert|update|delete|drop|alter|create|pragma|attach|detach)\b/is.test(query)) {
    throw new KnowledgeIngestError('INGEST_INVALID', 'only a single read-only SELECT/WITH statement is accepted');
  }

  const maxRows = Math.max(1, Math.min(options.maxRows ?? MAX_SQLITE_ROWS, MAX_SQLITE_ROWS));
  const db = await openSqliteReadonly(absolute);
  try {
    const stmt = db.prepare(query);
    const allowed = new Set(options.columns?.map(column => column.trim()).filter(Boolean) ?? []);
    const rows = stmt.all(...(options.params ?? []));
    if (rows.length > maxRows) {
      return buildReport(sourceRef, 'sqlite', capturedAt, [], `read failed: row count exceeds the ${maxRows} row limit`);
    }
    const slices: KnowledgeSlice[] = [];
    rows.forEach((row, index) => {
      const entries = Object.entries(row).filter(([column]) => allowed.size === 0 || allowed.has(column));
      const text = entries.map(([column, value]) => `${column}=${scalarCell(value)}`).join('\n');
      if (text.trim().length === 0) return;
      const rowSlices = buildSlices(sourceRef, chunkText(text, options.maxChars, options.overlap), `${sourceRef}#row:${index + 1}`, capturedAt, sliceOptions(sourceRef, capturedAt, options));
      if (slices.length + rowSlices.length > MAX_SLICES) {
        throw new KnowledgeIngestError('INGEST_INVALID', `slice count exceeds the ${MAX_SLICES} slice limit`);
      }
      slices.push(...rowSlices);
    });
    return buildReport(sourceRef, 'sqlite', capturedAt, slices);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown read failure';
    return buildReport(sourceRef, 'sqlite', capturedAt, [], `read failed: ${message}`.slice(0, 300));
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
}

export interface DocsIngestOptions {
  /** docs:// URI; the remainder is a path relative to a configured root. */
  source: string;
  /** Absolute directory roots the source must resolve inside. */
  roots: readonly string[];
  maxFileBytes?: number;
  maxChars?: number;
  overlap?: number;
}

export function ingestDocsSource(options: DocsIngestOptions): KnowledgeIngestReport {
  const capturedAt = new Date().toISOString();
  const sourceRef = options.source.trim();
  if (!sourceRef.startsWith('docs://')) {
    throw new KnowledgeIngestError('INGEST_INVALID', 'docs ingest requires a docs:// source');
  }
  if (options.roots.length === 0) {
    throw new KnowledgeIngestError('INGEST_INVALID', 'docs ingest requires at least one configured root');
  }
  const relative = sourceRef.slice('docs://'.length);
  const root = configuredRoot(options.roots[0]!);
  const absolute = resolveInsideRoot(root, relative);
  const extension = absolute.slice(absolute.lastIndexOf('.')).toLowerCase();
  if (!DOCS_EXTENSIONS.has(extension)) {
    return buildReport(
      sourceRef,
      'docs',
      capturedAt,
      [],
      `unsupported document type "${extension || '(none)'}": only .txt/.md/.markdown/.json/.csv text is supported; PDF and Office extraction is not implemented`,
    );
  }
  const text = readTextFile(absolute, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
  const slices = buildSlices(sourceRef, chunkText(text, options.maxChars, options.overlap), sourceRef, capturedAt, sliceOptions(sourceRef, capturedAt, options));
  return buildReport(sourceRef, 'docs', capturedAt, slices);
}

export interface HttpIngestOptions {
  /** http:// or https:// URL without credentials. */
  source: string;
  /** Explicit opt-in required for non-loopback hosts. */
  allowPublicNetwork?: boolean;
  /** Additional allowed hostnames (FQDNs), applied after the loopback default. */
  allowedHosts?: readonly string[];
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  maxChars?: number;
  overlap?: number;
}

function validateHttpTarget(source: string, allowPublic: boolean, allowedHosts: readonly string[]): { url: URL; host: string } {
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    throw new KnowledgeIngestError('INGEST_INVALID', 'http ingest requires a valid http:// or https:// URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new KnowledgeIngestError('INGEST_INVALID', 'http ingest requires an http:// or https:// URL');
  }
  if (url.username || url.password) {
    throw new KnowledgeIngestError('INGEST_BLOCKED', 'URLs carrying credentials are rejected');
  }
  const host = url.hostname.toLowerCase();
  const allowed = LOOPBACK_HOSTS.has(host) || allowedHosts.some(entry => entry.trim().toLowerCase() === host);
  if (!allowed && !allowPublic) {
    throw new KnowledgeIngestError('INGEST_BLOCKED', 'public network access is disabled by default; allowPublicNetwork is required for non-loopback hosts');
  }
  return { url, host };
}

async function fetchHttpCapped(url: URL, headers: Record<string, string>, timeoutMs: number, maxBytes: number): Promise<{ status: number; location: string | null; text: string }> {
  const response = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  const location = response.headers.get('location');
  if (response.status >= 300 && response.status < 400 && location) {
    return { status: response.status, location, text: '' };
  }
  if (!response.ok) {
    throw new KnowledgeIngestError('INGEST_FAILED', `response status ${response.status}`);
  }
  const contentLength = Number(response.headers.get('content-length') ?? 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new KnowledgeIngestError('INGEST_FAILED', `response exceeds the ${maxBytes} byte read limit`);
  }
  const reader = response.body?.getReader();
  if (reader === undefined) return { status: response.status, location: null, text: '' };
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value;
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new KnowledgeIngestError('INGEST_FAILED', `response exceeds the ${maxBytes} byte read limit`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  const buffer = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)));
  const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  return { status: response.status, location: null, text };
}

export async function ingestHttpSource(options: HttpIngestOptions): Promise<KnowledgeIngestReport> {
  const capturedAt = new Date().toISOString();
  const sourceRef = options.source.trim();
  if (!isAllowedSourceRef(sourceRef) || !sourceRef.startsWith('http://') && !sourceRef.startsWith('https://')) {
    throw new KnowledgeIngestError('INGEST_INVALID', 'http ingest requires an http:// or https:// source');
  }
  const allowPublic = options.allowPublicNetwork === true;
  const allowedHosts = options.allowedHosts ?? [];
  const timeoutMs = Math.max(1, Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 60_000));
  const maxBytes = Math.max(1024, Math.min(options.maxBytes ?? DEFAULT_MAX_HTTP_BYTES, 8 * 1024 * 1024));

  let target = validateHttpTarget(sourceRef, allowPublic, allowedHosts);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    const trimmedName = name.trim();
    if (trimmedName.length === 0 || /authorization|proxy-authorization|cookie|set-cookie/i.test(trimmedName)) {
      throw new KnowledgeIngestError('INGEST_BLOCKED', 'credential-bearing headers are not accepted');
    }
    headers[trimmedName] = value;
  }

  let text = '';
  let requestHeaders = headers;
  try {
    for (let hop = 0; hop < 6; hop += 1) {
      // Every redirect hop is re-validated against the same network policy.
      const fetched = await fetchHttpCapped(target.url, requestHeaders, timeoutMs, maxBytes);
      if (fetched.location) {
        const next = new URL(fetched.location, target.url);
        if (next.protocol !== target.url.protocol) {
          throw new KnowledgeIngestError('INGEST_BLOCKED', 'redirects must keep the same protocol');
        }
        const sameOrigin = next.origin === target.url.origin;
        target = validateHttpTarget(next.href, allowPublic, allowedHosts);
        // Never forward caller-supplied headers, which may contain credentials
        // under a non-standard name, to a different origin.
        requestHeaders = sameOrigin ? requestHeaders : {};
        continue;
      }
      text = fetched.text;
      break;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown read failure';
    return buildReport(sourceRef, 'http', capturedAt, [], `read failed: ${message}`.slice(0, 300));
  }
  if (text.trim().length === 0) {
    return buildReport(sourceRef, 'http', capturedAt, [], 'response body is empty');
  }
  const slices = buildSlices(sourceRef, chunkText(text, options.maxChars, options.overlap), sourceRef, capturedAt, sliceOptions(sourceRef, capturedAt, options));
  return buildReport(sourceRef, 'http', capturedAt, slices);
}

/** Read-only ingestion entry point dispatching on the source scheme; unknown kinds fail closed. */
export async function ingestKnowledgeSource(kind: string, options: unknown): Promise<KnowledgeIngestReport> {
  if (kind === 'sqlite') return ingestSqliteSource(options as SqliteIngestOptions);
  if (kind === 'docs') return ingestDocsSource(options as DocsIngestOptions);
  if (kind === 'http') return ingestHttpSource(options as HttpIngestOptions);
  throw new KnowledgeIngestError('INGEST_INVALID', `unsupported ingest kind "${kind}"`);
}
