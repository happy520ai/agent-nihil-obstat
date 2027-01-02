import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined;
}

/**
 * fsync a directory, so names created, renamed or removed in it survive power
 * loss. fsync of a file covers its bytes but, on POSIX, not its directory entry.
 *
 * Returns false where the platform cannot do it: Windows rejects directory
 * fsync with EPERM (docs/spikes/S5.md), so it is not attempted there, and some
 * POSIX filesystems answer EINVAL or ENOTSUP. Every other error is a real I/O
 * failure and is thrown.
 */
export function syncDirectory(path: string): boolean {
  if (process.platform === 'win32') return false;
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
    return true;
  } catch (error) {
    if (errorCode(error) === 'EINVAL' || errorCode(error) === 'ENOTSUP') return false;
    throw error;
  } finally { closeSync(fd); }
}

/**
 * Sync `directory` and each parent up to `root`. mkdir reporting that a
 * directory already existed does not prove its entry is durable: another
 * process, or an earlier step, may have created it and never synced its parent.
 */
export function syncDirectories(directory: string, root: string): void {
  const last = resolve(root);
  for (let current = resolve(directory); ; current = dirname(current)) {
    syncDirectory(current);
    if (current === last) return;
    if (dirname(current) === current) throw new Error(`${directory} is not inside ${root}`);
  }
}

function normalizeCreatedPath(path: string): string {
  // Node on Windows returns extended-length \\?\ paths from recursive mkdirSync.
  if (path.startsWith('\\\\?\\UNC\\')) return `\\\\${path.slice(8)}`;
  if (path.startsWith('\\\\?\\')) return path.slice(4);
  return path;
}

function isAncestorOrSame(ancestor: string, descendant: string): boolean {
  if (ancestor === descendant) return true;
  const prefix = ancestor.endsWith(sep) ? ancestor : `${ancestor}${sep}`;
  return descendant.startsWith(prefix);
}

/**
 * Given the return value of `mkdirSync(directory, { recursive: true })` and an
 * optional caller-supplied `entryRoot`, return the highest directory whose
 * directory entry must be synced.
 */
export function resolveSyncRoot(directory: string, entryRoot: string | null, created: string | undefined): string | null {
  if (created === undefined) return entryRoot;
  const createdParent = dirname(resolve(normalizeCreatedPath(created)));
  if (entryRoot === null) return createdParent;
  const explicit = resolve(entryRoot);
  if (isAncestorOrSame(createdParent, explicit) && isAncestorOrSame(explicit, resolve(directory))) {
    return createdParent;
  }
  return entryRoot;
}

/**
 * Replace a file so that readers see the old or the new bytes, never a mix. The
 * caller syncs the directory when losing the rename would lose information.
 */
export function writeFileAtomically(path: string, payload: Buffer, options: { readonly mode?: number } = {}): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const fd = options.mode === undefined ? openSync(temporary, 'wx') : openSync(temporary, 'wx', options.mode);
  try {
    try {
      let offset = 0;
      while (offset < payload.length) {
        const written = writeSync(fd, payload, offset, payload.length - offset, null);
        if (written === 0) throw new Error(`Atomic write wrote zero bytes to ${temporary}`);
        offset += written;
      }
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* keep the original error */ }
    throw error;
  }
}
