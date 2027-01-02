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

function isAncestorOrSame(ancestor: string, descendant: string): boolean {
  if (ancestor === descendant) return true;
  const prefix = ancestor.endsWith(sep) ? ancestor : `${ancestor}${sep}`;
  return descendant.startsWith(prefix);
}

/**
 * Sync `directory` and each parent up to `root`. mkdir reporting that a
 * directory already existed does not prove its entry is durable: another
 * process, or an earlier step, may have created it and never synced its parent.
 *
 * Validates containment before calling `syncDirectory` so an out-of-root path
 * never triggers spurious fsyncs outside `root`.
 */
export function syncDirectories(directory: string, root: string): void {
  const last = resolve(root);
  const start = resolve(directory);
  if (!isAncestorOrSame(last, start)) throw new Error(`${directory} is not inside ${root}`);
  for (let current = start; ; current = dirname(current)) {
    syncDirectory(current);
    if (current === last) return;
  }
}

function normalizeCreatedPath(path: string): string {
  // Node on Windows returns extended-length \\?\ paths from recursive mkdirSync.
  if (path.startsWith('\\\\?\\UNC\\')) return `\\\\${path.slice(8)}`;
  if (path.startsWith('\\\\?\\')) return path.slice(4);
  return path;
}

/**
 * Highest ancestor root still awaiting a successful directory fsync for a
 * directory whose recursive `mkdirSync` created missing parents. Preserved
 * across retries when a directory fsync fails with EIO, and cleared only after
 * `syncDirectories` completes through that ancestor.
 */
const pendingAncestorSync = new Map<string, string>();

function highestAncestor(first: string, second: string): string {
  if (isAncestorOrSame(first, second)) return first;
  if (isAncestorOrSame(second, first)) return second;
  return first;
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
 * Remember newly created ancestor directories right after `mkdirSync` so even a
 * failure before directory syncing (such as regular-file `fsyncSync` EIO) does
 * not lose track of them on same-process retries. Cross-process callers must
 * still pass an explicit repeatable `entryRoot`, because a new process cannot
 * tell from `mkdirSync` whether an existing directory's parent was synced.
 */
export function recordCreatedDirectory(directory: string, created: string | undefined): void {
  if (created === undefined) return;
  const resolvedDir = resolve(directory);
  const createdParent = dirname(resolve(normalizeCreatedPath(created)));
  const prior = pendingAncestorSync.get(resolvedDir);
  pendingAncestorSync.set(resolvedDir, prior === undefined ? createdParent : highestAncestor(prior, createdParent));
}

/**
 * Sync directory entries for `directory`, remembering any parents created by
 * `mkdirSync(..., { recursive: true })` until a sync through them actually
 * succeeds (so a retry after file-fsync or dir-fsync EIO cannot forget newly
 * created ancestors). Cross-process callers must pass an explicit `entryRoot`.
 */
export function syncDirectoryEntries(directory: string, entryRoot: string | null, created: string | undefined): void {
  const resolvedDir = resolve(directory);
  recordCreatedDirectory(directory, created);
  const pending = pendingAncestorSync.get(resolvedDir);
  let targetRoot = resolveSyncRoot(directory, entryRoot, created);
  if (pending !== undefined) {
    if (targetRoot === null) {
      targetRoot = pending;
    } else {
      const resolvedTarget = resolve(targetRoot);
      if (isAncestorOrSame(resolvedTarget, resolvedDir)) {
        targetRoot = highestAncestor(resolvedTarget, pending);
      }
    }
  }
  if (targetRoot === null) return;
  syncDirectories(resolvedDir, targetRoot);
  const resolvedTarget = resolve(targetRoot);
  if (pending !== undefined && isAncestorOrSame(resolvedTarget, pending)) {
    pendingAncestorSync.delete(resolvedDir);
  }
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
