import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, constants as fsConstants, createReadStream, fstatSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { assertProjectPath } from '../core/paths.ts';
import { DEFAULT_EXCLUDES, isExcluded, isSecretPath } from '../core/project-scan.ts';
import { ledgerSourceCursorKey } from '../ledger/source-read.ts';

export const SOURCE_FILE_PAGE_DEFAULT_BYTES = 16_384;
export const SOURCE_FILE_PAGE_MIN_BYTES = 128;
export const SOURCE_FILE_PAGE_MAX_BYTES = 262_144;

export interface SourceFilePageRequest {
  readonly file: string;
  readonly cursor?: string;
  readonly snapshotId?: string;
  readonly pageBytes?: number;
  readonly fromEnd?: boolean;
  /** Narrow exception for an allowlisted authoritative PM file only. */
  readonly allowPmFile?: '.pm/tasks.json' | '.pm/sessions.json';
}

export interface SourceFilePage {
  readonly snapshot_id: string;
  readonly file: string;
  readonly content_sha256: string;
  readonly content_bytes: number;
  readonly encoding: 'utf-8';
  readonly offset_bytes: number;
  readonly direction: 'forward' | 'backward';
  readonly fragment: string;
  readonly fragment_sha256: string;
  readonly fragment_bytes: number;
  readonly page_bytes: number;
  readonly next_cursor: string | null;
  readonly has_more: boolean;
  readonly complete: boolean;
  readonly untrusted: true;
  readonly provenance: { readonly kind: 'project-file'; readonly file: string; readonly sha256: string };
}

export class SourceFileChangedError extends Error {
  readonly code = 'SOURCE_FILE_CHANGED';
  constructor(message: string) { super(message); this.name = 'SourceFileChangedError'; }
}

export class SourceFileCursorError extends Error {
  readonly code = 'SOURCE_CURSOR_INVALID';
  constructor(message: string) { super(message); this.name = 'SourceFileCursorError'; }
}

interface FileCursor {
  readonly v: 1;
  readonly mac: string;
  readonly snapshot_id: string;
  readonly file: string;
  readonly content_sha256: string;
  readonly content_bytes: number;
  readonly offset_bytes: number;
  readonly from_end: boolean;
}

function sha256(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }
function mac(value: Omit<FileCursor, 'mac'>, key: Buffer): string { return createHmac('sha256', key).update(JSON.stringify(value)).digest('hex'); }
function encodeCursor(value: Omit<FileCursor, 'mac'>, key: Buffer): string { return Buffer.from(JSON.stringify({ ...value, mac: mac(value, key) }), 'utf8').toString('base64url'); }

function decodeCursor(value: string, key: Buffer): FileCursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (parsed['v'] !== 1 || typeof parsed['mac'] !== 'string' || !/^[a-f0-9]{64}$/u.test(parsed['mac'])
      || typeof parsed['snapshot_id'] !== 'string' || !/^[a-f0-9]{64}$/u.test(parsed['snapshot_id'])
      || typeof parsed['file'] !== 'string' || typeof parsed['content_sha256'] !== 'string' || !/^[a-f0-9]{64}$/u.test(parsed['content_sha256'])
      || !Number.isSafeInteger(parsed['content_bytes']) || (parsed['content_bytes'] as number) < 0
      || !Number.isSafeInteger(parsed['offset_bytes']) || (parsed['offset_bytes'] as number) < 0
      || typeof parsed['from_end'] !== 'boolean') throw new Error('invalid cursor fields');
    const { mac: tag, ...unsigned } = parsed as unknown as FileCursor;
    const expected = Buffer.from(mac(unsigned, key), 'hex');
    const actual = Buffer.from(tag, 'hex');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new Error('cursor authentication failed');
    return parsed as unknown as FileCursor;
  } catch (error) {
    throw new SourceFileCursorError(`Invalid source-file cursor: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function safeFilePath(root: string, file: string, allowPmFile?: '.pm/tasks.json' | '.pm/sessions.json'): { absolute: string; relative: string } {
  const normalized = file.replaceAll('\\', '/');
  assertProjectPath(normalized);
  const parts = normalized.split('/');
  const isAllowlistedPmFile = allowPmFile !== undefined && normalized === allowPmFile;
  if (parts.some((part) => part === '' || part === '.') || isAbsolute(file)
    || (parts.some((part) => ['.ano', '.pm', '.git', 'node_modules'].includes(part)) && !isAllowlistedPmFile)
    || isSecretPath(normalized) || (isExcluded(normalized, DEFAULT_EXCLUDES) && !isAllowlistedPmFile)) {
    throw new Error(`Source-file read is not allowed for ${JSON.stringify(normalized)}`);
  }
  const absoluteRoot = resolve(root);
  const absolute = resolve(absoluteRoot, ...normalized.split('/'));
  const realRoot = realpathSync.native(absoluteRoot);
  const realFile = realpathSync.native(absolute);
  const pathFromRoot = relative(realRoot, realFile);
  if (pathFromRoot === '' || pathFromRoot === '..' || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) {
    throw new Error('Source-file read resolved outside the project root');
  }
  let current = absoluteRoot;
  for (const [index, part] of normalized.split('/').entries()) {
    current = resolve(current, part);
    const component = lstatSync(current);
    if (component.isSymbolicLink()) throw new Error('Source-file read refuses symlink path components');
    if (index < normalized.split('/').length - 1 && !component.isDirectory()) throw new Error('Source-file path parent is not a directory');
    if (index === normalized.split('/').length - 1 && !component.isFile()) throw new Error('Source-file read requires a regular file');
  }
  const stat = lstatSync(absolute);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Source-file read requires a regular, non-symlink file');
  return { absolute, relative: normalized };
}

function decodeUtf8Page(bytes: Buffer, atEnd: boolean): Buffer {
  const maxTrim = atEnd ? 0 : Math.min(3, bytes.length - 1);
  for (let trim = 0; trim <= maxTrim; trim += 1) {
    const candidate = bytes.subarray(0, bytes.length - trim);
    try { new TextDecoder('utf-8', { fatal: true }).decode(candidate); return candidate; }
    catch { /* a page boundary may split a multibyte UTF-8 code point */ }
  }
  throw new Error('Source file is not valid UTF-8 or page boundary could not be aligned');
}

function decodeUtf8TailPage(bytes: Buffer, atBeginning: boolean): Buffer {
  const maxTrim = atBeginning ? 0 : Math.min(3, bytes.length - 1);
  for (let trim = 0; trim <= maxTrim; trim += 1) {
    const candidate = bytes.subarray(trim);
    try { new TextDecoder('utf-8', { fatal: true }).decode(candidate); return candidate; }
    catch { /* a reverse page boundary may start inside a multibyte code point */ }
  }
  throw new Error('Source file is not valid UTF-8 or reverse page boundary could not be aligned');
}

/**
 * Read exact UTF-8 file content in hash-bound pages. Every continuation re-hashes
 * the complete file before returning a fragment, and the signed cursor prevents
 * offset/path edits from skipping bytes. No source text is summarized.
 */
export async function readProjectSourcePage(root: string, request: SourceFilePageRequest): Promise<SourceFilePage> {
  const pageBytes = request.pageBytes ?? SOURCE_FILE_PAGE_DEFAULT_BYTES;
  if (!Number.isSafeInteger(pageBytes) || pageBytes < SOURCE_FILE_PAGE_MIN_BYTES || pageBytes > SOURCE_FILE_PAGE_MAX_BYTES) {
    throw new RangeError(`pageBytes must be an integer in [${SOURCE_FILE_PAGE_MIN_BYTES}, ${SOURCE_FILE_PAGE_MAX_BYTES}]`);
  }
  const { absolute, relative: file } = safeFilePath(root, request.file, request.allowPmFile);
  const flags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const fd = openSync(absolute, flags);
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) throw new Error('Source-file read requires a regular file');
    const realFile = realpathSync.native(absolute);
    const realRoot = realpathSync.native(resolve(root));
    const relativeReal = relativePath(realRoot, realFile);
    if (!relativeReal) throw new Error('Source-file read resolved outside the project root');

    const key = ledgerSourceCursorKey(root);
    const cursor = request.cursor === undefined ? undefined : decodeCursor(request.cursor, key);
    if (cursor && cursor.file !== file) throw new SourceFileCursorError('cursor is bound to another project file');
    if (request.snapshotId !== undefined && cursor && request.snapshotId !== cursor.snapshot_id) throw new SourceFileCursorError('snapshot_id does not match the cursor');
    const fromEnd = cursor?.from_end ?? request.fromEnd === true;
    if (cursor && request.fromEnd !== undefined && request.fromEnd !== cursor.from_end) throw new SourceFileCursorError('source page direction does not match its continuation cursor');
    const start = cursor?.offset_bytes ?? (fromEnd ? before.size : 0);
    if (cursor && (cursor.content_bytes !== before.size || start > before.size)) throw new SourceFileChangedError('Source file size changed during continuation');
    const captureStart = fromEnd ? Math.max(0, start - pageBytes - 3) : start;
    const captureEnd = fromEnd ? start : Math.min(before.size, start + pageBytes + 3);
    // Hash every byte, but retain only the requested page (plus UTF-8 boundary
    // slack). Memory stays bounded regardless of file size; no raw disk copy or
    // cross-request snapshot cache can hide a later source mutation.
    const digest = createHash('sha256');
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let capturedBytes = 0;
    for await (const raw of createReadStream(absolute, { fd, autoClose: false, start: 0 })) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      digest.update(chunk);
      const overlapStart = Math.max(totalBytes, captureStart);
      const overlapEnd = Math.min(totalBytes + chunk.length, captureEnd);
      if (overlapEnd > overlapStart) {
        chunks.push(Buffer.from(chunk.subarray(overlapStart - totalBytes, overlapEnd - totalBytes)));
        capturedBytes += overlapEnd - overlapStart;
      }
      totalBytes += chunk.length;
    }
    const after = fstatSync(fd);
    if (totalBytes !== before.size || capturedBytes !== captureEnd - captureStart
      || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.dev !== before.dev || after.ino !== before.ino) {
      throw new SourceFileChangedError('Source file changed while its snapshot was being read');
    }
    const selected = Buffer.concat(chunks);
    const contentSha256 = digest.digest('hex');
    const snapshotId = sha256(`${realRoot}\0${file}\0${before.size}\0${contentSha256}`);
    if (cursor && (cursor.snapshot_id !== snapshotId || cursor.content_sha256 !== contentSha256)) {
      throw new SourceFileChangedError('Source-file content changed during continuation');
    }
    if (request.snapshotId !== undefined && request.snapshotId !== snapshotId) throw new SourceFileChangedError('Source-file snapshot changed during continuation');
    const capture = selected;
    const bounded = fromEnd ? capture.subarray(Math.max(0, capture.length - pageBytes)) : capture.subarray(0, Math.min(pageBytes, capture.length));
    const fragmentBytes = fromEnd
      ? decodeUtf8TailPage(bounded, start - bounded.length <= 0)
      : decodeUtf8Page(bounded, start + bounded.length >= before.size);
    const fragment = new TextDecoder('utf-8', { fatal: true }).decode(fragmentBytes);
    const nextOffset = fromEnd ? start - fragmentBytes.length : start + fragmentBytes.length;
    const complete = fromEnd ? nextOffset <= 0 : nextOffset >= before.size;
    const nextCursor = complete ? null : encodeCursor({
      v: 1, snapshot_id: snapshotId, file, content_sha256: contentSha256, content_bytes: before.size, offset_bytes: nextOffset, from_end: fromEnd,
    }, key);
    return {
      snapshot_id: snapshotId,
      file,
      content_sha256: contentSha256,
      content_bytes: before.size,
      encoding: 'utf-8',
      offset_bytes: start,
      direction: fromEnd ? 'backward' : 'forward',
      fragment,
      fragment_sha256: sha256(fragmentBytes),
      fragment_bytes: fragmentBytes.length,
      page_bytes: pageBytes,
      next_cursor: nextCursor,
      has_more: !complete,
      complete,
      untrusted: true,
      provenance: { kind: 'project-file', file, sha256: contentSha256 },
    };
  } finally { closeSync(fd); }
}

function relativePath(root: string, file: string): boolean {
  const path = relative(root, file);
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}
