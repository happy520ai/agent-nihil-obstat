import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, readSync, writeSync, type Stats } from 'node:fs';
import { dirname } from 'node:path';
import { assertSafeExistingDirectory } from '../connect/paths.ts';
import { withFileLock } from '../core/lock.ts';

const MAX_JOURNAL_BYTES = 16 * 1024 * 1024;
const MAX_RECORD_BYTES = 64 * 1024;

export function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && String(error.code) === 'ENOENT';
}

export function sameIdentityAndSize(left: Stats, right: Stats): boolean {
  return left.isFile() && right.isFile()
    && left.dev === right.dev && left.ino === right.ino && left.size === right.size;
}

export function readRegularFile(path: string, maxBytes: number, assertParent: () => void): Buffer | undefined {
  assertParent();
  let before: Stats;
  try {
    before = lstatSync(path);
  } catch (error) {
    if (isMissing(error)) {
      assertParent();
      return undefined;
    }
    throw error;
  }
  if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1) throw new Error('local recorder file is not a regular file');
  if (before.size > maxBytes) throw new Error('local recorder file exceeds the size limit');
  assertParent();
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  const fd = openSync(path, constants.O_RDONLY | noFollow);
  try {
    const opened = fstatSync(fd);
    if (!sameIdentityAndSize(before, opened)) throw new Error('local recorder file changed while opening');
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read <= 0) throw new Error('local recorder file ended during read');
      offset += read;
    }
    const afterFd = fstatSync(fd);
    const afterPath = lstatSync(path);
    assertParent();
    if (!sameIdentityAndSize(opened, afterFd) || !sameIdentityAndSize(opened, afterPath) || bytes.length !== opened.size) {
      throw new Error('local recorder file changed while reading');
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export function appendLine(path: string, line: string, assertParent: () => void): void {
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (before && (!before.isFile() || before.nlink !== 1)) throw new Error('journal is not a private regular file');
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length > MAX_RECORD_BYTES) throw new RangeError('journal record exceeds the local size limit');
  const startSize = before?.size ?? 0;
  if (startSize + bytes.length > MAX_JOURNAL_BYTES) throw new RangeError('journal exceeds the local size limit');
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  // Windows append-only handles cannot truncate a failed write. The journal
  // lock serializes writers; position writes at the verified EOF instead.
  const flags = constants.O_RDWR | (before === undefined ? constants.O_CREAT | constants.O_EXCL : 0) | noFollow;
  assertParent();
  const fd = openSync(path, flags, 0o600);
  let opened: Stats | undefined;
  let offset = 0;
  try {
    opened = fstatSync(fd);
    const afterOpen = lstatSync(path);
    assertParent();
    if (!opened.isFile() || !sameIdentityAndSize(opened, afterOpen)
      || (before !== undefined && !sameIdentityAndSize(before, opened))
      || (before === undefined && opened.size !== 0)) {
      throw new Error('journal changed while opening for append');
    }
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset, startSize + offset);
      if (written <= 0) throw new Error('journal append wrote zero bytes');
      offset += written;
    }
    assertParent();
    const afterWrite = fstatSync(fd);
    if (afterWrite.size !== startSize + bytes.length) throw new Error('journal append size mismatch');
    fsyncSync(fd);
    const afterSync = fstatSync(fd);
    const afterPath = lstatSync(path);
    if (!sameIdentityAndSize(afterWrite, afterSync) || !sameIdentityAndSize(afterSync, afterPath)
      || afterSync.size !== startSize + bytes.length) {
      throw new Error('journal changed after append');
    }
  } catch (error) {
    if (opened !== undefined && offset > 0) {
      try {
        const currentFd = fstatSync(fd);
        const currentPath = lstatSync(path);
        const sameFile = currentFd.isFile() && currentFd.dev === opened.dev && currentFd.ino === opened.ino
          && currentPath.isFile() && currentPath.dev === opened.dev && currentPath.ino === opened.ino;
        if (!sameFile || currentFd.size !== startSize + offset
          || currentPath.size !== currentFd.size) throw new Error('journal identity changed before append rollback');
        ftruncateSync(fd, startSize);
        fsyncSync(fd);
        const rolledBack = fstatSync(fd);
        const rolledBackPath = lstatSync(path);
        if (!sameIdentityAndSize(opened, rolledBack) || !sameIdentityAndSize(rolledBack, rolledBackPath)) {
          throw new Error('journal rollback did not restore its original size');
        }
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Journal append failed and its uncommitted bytes could not be rolled back');
      }
    }
    throw error;
  } finally {
    closeSync(fd);
  }
}

/** Inspect the complete history and validate new entries under the same writer lock. */
export async function withLocalJournal<T>(root: string, path: string, lock: string,
  operation: (lines: string[], append: (record: unknown) => void) => T): Promise<T> {
  const check = () => assertSafeExistingDirectory(dirname(path), root);
  check();
  return withFileLock(lock, async () => {
    const bytes = readRegularFile(path, MAX_JOURNAL_BYTES, check);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text && !text.endsWith('\n')) throw new Error('Incomplete local journal');
    const lines = text ? text.slice(0, -1).split('\n') : [];
    if (lines.some(line => Buffer.byteLength(line) > MAX_RECORD_BYTES)) throw new Error('Oversized local journal entry');
    return operation(lines, record => appendLine(path, JSON.stringify(record) + '\n', check));
  });
}
