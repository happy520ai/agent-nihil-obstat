import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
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

export function isWithinCanonicalRoot(canonicalRoot: string, canonicalTarget: string): boolean {
  const rel = relative(canonicalRoot, canonicalTarget);
  if (rel.length === 0) return false;
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel);
}

/**
 * Resolve an absolute source file and enforce containment within at least one
 * canonicalized root (T5-G1). The parent directory is canonicalized first so a
 * legitimate symlinked ancestor (such as macOS /var -> /private/var) remains
 * supported while symlinks escaping the roots and symlinked files are refused.
 */
function resolveAbsoluteFileWithinRoots(path: string, canonicalRoots: readonly string[]): string {
  const target = resolve(path);
  let directory: string;
  try {
    directory = realpathSync(dirname(target));
  } catch {
    throw new KnowledgeIngestError('INGEST_UNAVAILABLE', 'source path does not exist');
  }
  const resolved = resolveInsideRoot(directory, basename(target));
  const insideAllowedRoot = canonicalRoots.some((root) => isWithinCanonicalRoot(root, resolved));
  if (!insideAllowedRoot) {
    throw new KnowledgeIngestError('INGEST_BLOCKED', 'absolute sqlite source resolves outside configured ingest roots');
  }
  return resolved;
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
  const canonicalRoots = options.roots.map(configuredRoot);
  let absolute: string;
  if (isAbsolute(relative)) {
    if (relative.includes('\0')) {
      throw new KnowledgeIngestError('INGEST_INVALID', 'source path must be NUL-free');
    }
    absolute = resolveAbsoluteFileWithinRoots(relative, canonicalRoots);
  } else {
    absolute = resolveInsideRoot(canonicalRoots[0]!, relative);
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
  /**
   * Optional host allowlist (FQDNs) that further restricts non-loopback targets
   * after `allowPublicNetwork: true` is granted; never bypasses `allowPublicNetwork`.
   */
  allowedHosts?: readonly string[];
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  maxChars?: number;
  overlap?: number;
}

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export interface ValidatedHttpTarget {
  readonly url: URL;
  readonly host: string;
  readonly isLoopback: boolean;
  /** Exact validated IP addresses permitted for socket connection (pinned to prevent DNS rebinding). */
  readonly resolvedAddresses: readonly ResolvedAddress[];
}

export interface HttpTargetValidationOptions {
  /** Whether explicit loopback targets (`127.0.0.1`, `localhost`, `::1`) are allowed. */
  readonly allowLoopback?: boolean;
  /** Shared monotonic deadline (`performance.now()` ms) bounding DNS lookup alongside connect/body transfer. */
  readonly deadlineMs?: number;
  /** Optional DNS lookup seam for deterministic testing. */
  readonly lookup?: (host: string) => Promise<readonly { address: string; family: number }[]>;
}

/** Internal test seams kept separate from caller-supplied `HttpIngestOptions`. */
export interface HttpIngestInternalOptions {
  readonly lookup?: (host: string) => Promise<readonly { address: string; family: number }[]>;
  readonly requestImpl?: typeof requestHttpPinned;
}

function normalizeHostLiteral(hostname: string): string {
  const lower = hostname.trim().toLowerCase();
  return lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/u.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isBlockedNonPublicIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast (224/4) & reserved/broadcast (240/4)
  return false;
}

function parseIpv6Groups(rawIp: string): number[] | null {
  const ip = rawIp.split('%')[0]!.toLowerCase();
  const doubleColon = ip.indexOf('::');
  if (doubleColon !== -1 && ip.indexOf('::', doubleColon + 2) !== -1) return null;

  const parseSegmentList = (segment: string): number[] | null => {
    if (segment.length === 0) return [];
    const tokens = segment.split(':');
    const groups: number[] = [];
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      if (token.includes('.') && index === tokens.length - 1) {
        const v4 = parseIpv4Octets(token);
        if (v4 === null) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/u.test(token)) return null;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  if (doubleColon === -1) {
    const groups = parseSegmentList(ip);
    return groups !== null && groups.length === 8 ? groups : null;
  }
  const left = parseSegmentList(ip.slice(0, doubleColon));
  const right = parseSegmentList(ip.slice(doubleColon + 2));
  if (left === null || right === null) return null;
  const fill = 8 - left.length - right.length;
  if (fill < 1) return null;
  return [...left, ...new Array<number>(fill).fill(0), ...right];
}

/** True if `rawIp` is a loopback IPv4 (`127.0.0.0/8`) or IPv6 (`::1`, `::ffff:127.0.0.0/104`). */
export function isLoopbackIp(rawIp: string): boolean {
  const ip = normalizeHostLiteral(rawIp);
  const v4 = parseIpv4Octets(ip);
  if (v4 !== null) return v4[0] === 127;
  const v6 = parseIpv6Groups(ip);
  if (v6 === null) return false;
  if (v6.slice(0, 7).every((g) => g === 0) && v6[7] === 1) return true;
  if (v6.slice(0, 5).every((g) => g === 0) && v6[5] === 0xffff) {
    return (v6[6]! >> 8) === 127;
  }
  return false;
}

/**
 * True if `rawIp` belongs to any non-public, private, loopback, link-local,
 * cloud metadata, CGNAT, multicast, reserved, or unparseable IP space (T5-G3).
 */
export function isBlockedNonPublicIp(rawIp: string): boolean {
  const ip = normalizeHostLiteral(rawIp);
  const v4 = parseIpv4Octets(ip);
  if (v4 !== null) return isBlockedNonPublicIpv4(v4);
  const v6 = parseIpv6Groups(ip);
  if (v6 === null) return true; // Fail closed on unparseable IP literals.
  const allZeroPrefix6 = v6.slice(0, 6).every((g) => g === 0);
  const allZeroPrefix5 = v6.slice(0, 5).every((g) => g === 0);
  // Unspecified (::), loopback (::1), and deprecated IPv4-compatible (::/96).
  if (allZeroPrefix6) return true;
  // IPv4-mapped IPv6 (::ffff:0:0/96): inspect embedded IPv4 address.
  if (allZeroPrefix5 && v6[5] === 0xffff) {
    return isBlockedNonPublicIpv4([v6[6]! >> 8, v6[6]! & 0xff, v6[7]! >> 8, v6[7]! & 0xff]);
  }
  // NAT64 well-known prefix (64:ff9b::/96): inspect embedded IPv4 address.
  if (v6[0] === 0x0064 && v6[1] === 0xff9b && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0) {
    return isBlockedNonPublicIpv4([v6[6]! >> 8, v6[6]! & 0xff, v6[7]! >> 8, v6[7]! & 0xff]);
  }
  if ((v6[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((v6[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((v6[0]! & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (v6[0] === 0x2001 && v6[1] === 0x0db8) return true; // 2001:db8::/32 documentation
  if (v6[0] === 0x0100 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0) return true; // 100::/64 discard
  return false;
}

async function lookupWithDeadline(
  lookupFn: (host: string) => Promise<readonly { address: string; family: number }[]>,
  host: string,
  deadlineMs?: number,
): Promise<readonly ResolvedAddress[]> {
  let records: readonly { address: string; family: number }[];
  if (deadlineMs === undefined) {
    records = await lookupFn(host);
  } else {
    const remainingMs = deadlineMs - performance.now();
    if (remainingMs <= 0) {
      throw new KnowledgeIngestError('INGEST_FAILED', 'request timed out before DNS lookup');
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      records = await Promise.race([
        lookupFn(host),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new KnowledgeIngestError('INGEST_FAILED', `DNS lookup timed out for "${host}"`));
          }, remainingMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  const normalized: ResolvedAddress[] = [];
  for (const entry of records) {
    const ip = normalizeHostLiteral(entry.address);
    const detected = isIP(ip);
    if (detected !== 4 && detected !== 6) {
      throw new KnowledgeIngestError('INGEST_BLOCKED', `invalid resolved IP address "${entry.address}" for "${host}"`);
    }
    normalized.push({ address: ip, family: detected });
  }
  return normalized;
}

/**
 * Validate an HTTP ingest URL against network opt-in, `allowedHosts`, and
 * resolved-IP SSRF boundaries (T5-G3), returning the exact approved IP list to
 * be pinned into the socket transport so DNS rebinding cannot occur between
 * validation and connection.
 */
export async function validateResolvedHttpTarget(
  source: string,
  allowPublic: boolean,
  allowedHosts: readonly string[],
  options: HttpTargetValidationOptions = {},
): Promise<ValidatedHttpTarget> {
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

  const host = normalizeHostLiteral(url.hostname);
  const allowLoopback = options.allowLoopback ?? true;
  const lookupFn = options.lookup ?? ((targetHost: string) => dnsLookup(targetHost, { all: true, verbatim: true }));

  if (LOOPBACK_HOSTS.has(host)) {
    if (!allowLoopback) {
      throw new KnowledgeIngestError('INGEST_BLOCKED', 'redirects from non-loopback origins to loopback hosts are blocked');
    }
    if (host === 'localhost') {
      let addresses: readonly ResolvedAddress[];
      try {
        addresses = await lookupWithDeadline(lookupFn, host, options.deadlineMs);
      } catch (error) {
        if (error instanceof KnowledgeIngestError) throw error;
        throw new KnowledgeIngestError('INGEST_BLOCKED', 'failed to resolve localhost address');
      }
      if (addresses.length === 0 || addresses.some((entry) => !isLoopbackIp(entry.address))) {
        throw new KnowledgeIngestError('INGEST_BLOCKED', 'localhost resolved to a non-loopback address');
      }
      return { url, host, isLoopback: true, resolvedAddresses: addresses };
    }
    const family = isIP(host);
    if (family !== 4 && family !== 6) {
      throw new KnowledgeIngestError('INGEST_BLOCKED', `invalid loopback address "${host}"`);
    }
    return { url, host, isLoopback: true, resolvedAddresses: [{ address: host, family }] };
  }

  if (!allowPublic) {
    throw new KnowledgeIngestError('INGEST_BLOCKED', 'public network access is disabled by default; allowPublicNetwork is required for non-loopback hosts');
  }

  const normalizedAllowed = allowedHosts.map((entry) => normalizeHostLiteral(entry)).filter(Boolean);
  if (normalizedAllowed.length > 0 && !normalizedAllowed.includes(host)) {
    throw new KnowledgeIngestError('INGEST_BLOCKED', `host "${host}" is not permitted by allowedHosts`);
  }

  const literalFamily = isIP(host);
  if (literalFamily !== 0) {
    if (isBlockedNonPublicIp(host)) {
      throw new KnowledgeIngestError('INGEST_BLOCKED', `non-public IP target "${host}" is blocked`);
    }
    return { url, host, isLoopback: false, resolvedAddresses: [{ address: host, family: literalFamily as 4 | 6 }] };
  }

  let addresses: readonly ResolvedAddress[];
  try {
    addresses = await lookupWithDeadline(lookupFn, host, options.deadlineMs);
  } catch (error) {
    if (error instanceof KnowledgeIngestError) throw error;
    throw new KnowledgeIngestError('INGEST_BLOCKED', `failed to resolve host "${host}"`);
  }
  if (addresses.length === 0) {
    throw new KnowledgeIngestError('INGEST_BLOCKED', `host "${host}" resolved to no IP addresses`);
  }
  for (const entry of addresses) {
    if (isBlockedNonPublicIp(entry.address)) {
      throw new KnowledgeIngestError('INGEST_BLOCKED', `host "${host}" resolved to blocked non-public address "${entry.address}"`);
    }
  }
  return { url, host, isLoopback: false, resolvedAddresses: addresses };
}

/**
 * Create a pinned `http`/`https` lookup callback that always resolves to one
 * pre-validated IP address, eliminating DNS rebinding between check and connect.
 */
export function createPinnedLookup(pinned: ResolvedAddress): NonNullable<http.ClientRequestArgs['lookup']> {
  return ((_hostname: string, lookupOptions: unknown, callback?: unknown) => {
    if (typeof lookupOptions === 'function') {
      (lookupOptions as (err: null, address: string, family: number) => void)(null, pinned.address, pinned.family);
      return;
    }
    const cb = callback as (err: null, address: unknown, family?: number) => void;
    if (lookupOptions !== null && typeof lookupOptions === 'object' && (lookupOptions as { all?: boolean }).all) {
      cb(null, [{ address: pinned.address, family: pinned.family }]);
      return;
    }
    cb(null, pinned.address, pinned.family);
  }) as NonNullable<http.ClientRequestArgs['lookup']>;
}

/**
 * Execute one HTTP/HTTPS request directly against a pre-validated pinned IP
 * while preserving the original `Host` header and TLS SNI `servername`,
 * bounded by a shared monotonic `deadlineMs` and streaming `maxBytes` cap.
 */
export async function requestHttpPinned(
  target: ValidatedHttpTarget,
  headers: Record<string, string>,
  deadlineMs: number,
  maxBytes: number,
): Promise<{ status: number; location: string | null; text: string; connectedIp: string }> {
  const remainingMs = deadlineMs - performance.now();
  if (remainingMs <= 0) {
    throw new KnowledgeIngestError('INGEST_FAILED', 'request timed out');
  }
  const pinned = target.resolvedAddresses[0];
  if (pinned === undefined) {
    throw new KnowledgeIngestError('INGEST_BLOCKED', 'no validated IP address available for target');
  }

  const isHttps = target.url.protocol === 'https:';
  const port = target.url.port ? Number(target.url.port) : (isHttps ? 443 : 80);
  const requestPath = `${target.url.pathname || '/'}${target.url.search}`;
  const requestHeaders: Record<string, string> = { ...headers, host: target.url.host };
  const pinnedLookup = createPinnedLookup(pinned);

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finishResolve = (value: { status: number; location: string | null; text: string; connectedIp: string }): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolvePromise(value);
    };
    const finishReject = (error: unknown): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      rejectPromise(error instanceof Error ? error : new Error(String(error)));
    };

    const requestOptions: https.RequestOptions = {
      protocol: target.url.protocol,
      hostname: target.url.hostname,
      port,
      method: 'GET',
      path: requestPath,
      headers: requestHeaders,
      agent: false,
      lookup: pinnedLookup,
      ...(isHttps && isIP(target.host) === 0 ? { servername: target.host } : {}),
    };

    const req = isHttps
      ? https.request(requestOptions)
      : http.request(requestOptions);

    timer = setTimeout(() => {
      const error = new KnowledgeIngestError('INGEST_FAILED', 'request timed out');
      finishReject(error);
      req.destroy(error);
    }, remainingMs);
    timer.unref();

    req.on('response', (res) => {
      const status = res.statusCode ?? 0;
      const rawLocation = res.headers.location;
      const location = Array.isArray(rawLocation) ? rawLocation[0] ?? null : (rawLocation ?? null);
      if (status >= 300 && status < 400 && location) {
        finishResolve({ status, location, text: '', connectedIp: pinned.address });
        // Actively tear down the redirect response and underlying socket so an
        // open or streaming 3xx body cannot leak a connection past the hop.
        res.destroy();
        req.destroy();
        return;
      }
      if (status < 200 || status >= 300) {
        finishReject(new KnowledgeIngestError('INGEST_FAILED', `response status ${status}`));
        res.destroy();
        return;
      }
      const contentLength = Number(res.headers['content-length'] ?? 0);
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        finishReject(new KnowledgeIngestError('INGEST_FAILED', `response exceeds the ${maxBytes} byte read limit`));
        res.destroy();
        req.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.byteLength;
        if (total > maxBytes) {
          finishReject(new KnowledgeIngestError('INGEST_FAILED', `response exceeds the ${maxBytes} byte read limit`));
          res.destroy();
          req.destroy();
          return;
        }
        chunks.push(buf);
      });
      res.on('end', () => {
        try {
          const buffer = Buffer.concat(chunks);
          const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
          finishResolve({ status, location: null, text, connectedIp: pinned.address });
        } catch (error) {
          finishReject(error);
        }
      });
      res.on('error', finishReject);
      res.on('aborted', () => finishReject(new KnowledgeIngestError('INGEST_FAILED', 'response stream aborted')));
      res.on('close', () => {
        if (!settled) finishReject(new KnowledgeIngestError('INGEST_FAILED', 'response stream closed before completion'));
      });
    });

    req.on('error', finishReject);
    req.on('close', () => {
      if (!settled) finishReject(new KnowledgeIngestError('INGEST_FAILED', 'request closed before response completed'));
    });
    req.end();
  });
}

export async function ingestHttpSource(
  options: HttpIngestOptions,
  internal: HttpIngestInternalOptions = {},
): Promise<KnowledgeIngestReport> {
  const capturedAt = new Date().toISOString();
  const sourceRef = options.source.trim();
  if (!isAllowedSourceRef(sourceRef) || !sourceRef.startsWith('http://') && !sourceRef.startsWith('https://')) {
    throw new KnowledgeIngestError('INGEST_INVALID', 'http ingest requires an http:// or https:// source');
  }
  const allowPublic = options.allowPublicNetwork === true;
  const allowedHosts = options.allowedHosts ?? [];
  const timeoutMs = Math.max(1, Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 60_000));
  const maxBytes = Math.max(1024, Math.min(options.maxBytes ?? DEFAULT_MAX_HTTP_BYTES, 8 * 1024 * 1024));
  const deadlineMs = performance.now() + timeoutMs;
  const requestImpl = internal.requestImpl ?? requestHttpPinned;

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    const trimmedName = name.trim();
    if (trimmedName.length === 0 || /authorization|proxy-authorization|cookie|set-cookie/i.test(trimmedName)) {
      throw new KnowledgeIngestError('INGEST_BLOCKED', 'credential-bearing headers are not accepted');
    }
    headers[trimmedName] = value;
  }

  let target = await validateResolvedHttpTarget(sourceRef, allowPublic, allowedHosts, {
    deadlineMs,
    ...(internal.lookup === undefined ? {} : { lookup: internal.lookup }),
  });
  const allowLoopbackRedirect = target.isLoopback;

  let text = '';
  let requestHeaders = headers;
  try {
    for (let hop = 0; hop < 6; hop += 1) {
      // Every hop connects strictly to the pre-validated pinned IP under the shared deadline.
      const fetched = await requestImpl(target, requestHeaders, deadlineMs, maxBytes);
      if (fetched.location) {
        const next = new URL(fetched.location, target.url);
        if (next.protocol !== target.url.protocol) {
          throw new KnowledgeIngestError('INGEST_BLOCKED', 'redirects must keep the same protocol');
        }
        const sameOrigin = next.origin === target.url.origin;
        target = await validateResolvedHttpTarget(next.href, allowPublic, allowedHosts, {
          allowLoopback: allowLoopbackRedirect,
          deadlineMs,
          ...(internal.lookup === undefined ? {} : { lookup: internal.lookup }),
        });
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
