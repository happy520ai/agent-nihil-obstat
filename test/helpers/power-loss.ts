import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, relative, sep } from 'node:path';

interface Entry { readonly directory: boolean; readonly id: string }
type Listing = Map<string, Entry>;

export interface SyncFaultOptions {
  /** Match only a specific root-relative POSIX path (e.g. '.ano' or '.ano/ledger/archive'). */
  readonly path?: string;
  /** Match only the Nth matching fsync attempt (1-based). */
  readonly onCall?: number;
}

export interface PowerLossModel {
  /**
   * Every disk state a power cut could leave right now, each rebuilt in its own
   * directory. A directory that changed since its last fsync is tried both ways
   * (change lost, change kept), independently of the others.
   */
  crash(): string[];
  /** Throw from a directory fsync to inject an I/O failure; undefined restores success. */
  failDirectorySync(error: Error | undefined, options?: SyncFaultOptions): void;
  /** Throw from a regular-file fsync to inject an I/O failure; undefined restores success. */
  failFileSync(error: Error | undefined, options?: SyncFaultOptions): void;
  /** Observe renames inside the modeled root (useful for mid-operation crash snapshots). */
  onAfterRename(callback: ((oldPath: string, newPath: string) => void) | undefined): void;
  /** Observe unlinks inside the modeled root (useful for mid-operation crash snapshots). */
  onAfterUnlink(callback: ((targetPath: string) => void) | undefined): void;
  /** Observe directory fsync completions inside the modeled root. */
  onAfterDirectorySync(callback: ((relPath: string) => void) | undefined): void;
  /** Directories fsynced so far, relative to the root, in order. */
  directorySyncs(): string[];
  /** Restore the real file functions and platform. */
  stop(): void;
}

// A lock names a process that died with the power; reclaiming it is covered by
// the lock tests, and this process's own PID would look alive here.
const isLock = (name: string): boolean => /\.lock(?:\.|$)/u.test(name);

/**
 * Model what POSIX guarantees after a power cut: file bytes survive only if the
 * file was fsynced, and a created, renamed or removed name survives only if its
 * directory was fsynced. It records the fsync calls the code under test really
 * makes, so it runs on every host, but it is a model: it proves the order of
 * the calls, not the behaviour of a disk. The VM power-cut test covers that.
 */
export function modelPowerLoss(root: string, scratch: string): PowerLossModel {
  const real = {
    openSync: fs.openSync,
    closeSync: fs.closeSync,
    fsyncSync: fs.fsyncSync,
    renameSync: fs.renameSync,
    unlinkSync: fs.unlinkSync,
  };
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const listings = new Map<string, Listing>();
  const contents = new Map<string, Buffer>();
  const open = new Map<number, string>();
  const syncs: string[] = [];
  let dirFailure: { error: Error; options: SyncFaultOptions; matchedCalls: number } | undefined;
  let fileFailure: { error: Error; options: SyncFaultOptions; matchedCalls: number } | undefined;
  let afterRename: ((oldPath: string, newPath: string) => void) | undefined;
  let afterUnlink: ((targetPath: string) => void) | undefined;
  let afterDirSync: ((relPath: string) => void) | undefined;
  let states = 0;

  const insideRoot = (target: string): boolean => target === root || target.startsWith(root + sep);
  const relPosix = (target: string): string => relative(root, target).replaceAll('\\', '/') || '.';

  const idOf = (path: string): string => {
    const stat = fs.statSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}`;
  };
  const list = (directory: string): Listing => new Map(fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => !isLock(entry.name))
    .map((entry) => [entry.name, { directory: entry.isDirectory(), id: idOf(join(directory, entry.name)) }]));
  const same = (left: Listing, right: Listing): boolean => left.size === right.size
    && [...left].every(([name, entry]) => right.get(name)?.id === entry.id);

  const assumeDurable = (directory: string): void => {
    const listing = list(directory);
    listings.set(directory, listing);
    for (const [name, entry] of listing) {
      if (entry.directory) assumeDurable(join(directory, name));
      else contents.set(entry.id, fs.readFileSync(join(directory, name)));
    }
  };

  const rebuild = (directory: string, target: string, kept: ReadonlySet<string>): void => {
    fs.mkdirSync(target, { recursive: true });
    const listing = kept.has(directory) ? list(directory) : listings.get(directory) ?? new Map();
    for (const [name, entry] of listing as Listing) {
      if (entry.directory) rebuild(join(directory, name), join(target, name), kept);
      else fs.writeFileSync(join(target, name), contents.get(entry.id) ?? Buffer.alloc(0));
    }
  };

  const changedDirectories = (directory: string): string[] => {
    const current = list(directory);
    const nested = [...current].filter(([, entry]) => entry.directory).flatMap(([name]) => changedDirectories(join(directory, name)));
    return same(current, listings.get(directory) ?? new Map()) ? nested : [directory, ...nested];
  };

  const maybeThrow = (
    fault: { error: Error; options: SyncFaultOptions; matchedCalls: number } | undefined,
    rel: string,
  ): void => {
    if (fault === undefined) return;
    if (fault.options.path !== undefined && fault.options.path !== rel) return;
    fault.matchedCalls += 1;
    if (fault.options.onCall === undefined || fault.matchedCalls === fault.options.onCall) {
      throw fault.error;
    }
  };

  assumeDurable(root);
  Object.assign(fs, {
    openSync: (path: fs.PathLike, ...rest: [fs.OpenMode?, fs.Mode?]) => {
      const fd = real.openSync(path, ...(rest as [fs.OpenMode]));
      open.set(fd, String(path));
      return fd;
    },
    closeSync: (fd: number) => { open.delete(fd); real.closeSync(fd); },
    renameSync: (oldPath: fs.PathLike, newPath: fs.PathLike) => {
      real.renameSync(oldPath, newPath);
      const dst = String(newPath);
      if (afterRename && insideRoot(dst)) afterRename(String(oldPath), dst);
    },
    unlinkSync: (targetPath: fs.PathLike) => {
      real.unlinkSync(targetPath);
      const target = String(targetPath);
      if (afterUnlink && insideRoot(target)) afterUnlink(target);
    },
    fsyncSync: (fd: number) => {
      const path = open.get(fd);
      const stat = fs.fstatSync(fd, { bigint: true });
      const tracked = path !== undefined && insideRoot(path);
      const rel = tracked ? relPosix(path) : '';
      // Check injected faults BEFORE real.fsyncSync so a filesystem that returns
      // EINVAL/ENOTSUP on directory fsync can never mask an injected EIO.
      if (tracked) {
        if (stat.isDirectory()) maybeThrow(dirFailure, rel);
        else maybeThrow(fileFailure, rel);
      }
      // A Windows host can flush neither directories nor read-only descriptors.
      if (platform.value !== 'win32') real.fsyncSync(fd);
      if (!tracked) return;
      if (!stat.isDirectory()) {
        contents.set(`${stat.dev}:${stat.ino}`, fs.readFileSync(path));
        return;
      }
      listings.set(path, list(path));
      syncs.push(rel);
      if (afterDirSync) afterDirSync(rel);
    },
  });
  syncBuiltinESMExports();
  // Windows skips directory fsync, so a Windows host has to model POSIX explicitly.
  if (platform.value === 'win32') Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });

  return {
    crash() {
      const changed = changedDirectories(root);
      if (changed.length > 6) throw new Error(`Too many unsynced directories to enumerate: ${changed.join(', ')}`);
      return Array.from({ length: 2 ** changed.length }, (_, mask) => {
        const target = join(scratch, `state-${states}`);
        states += 1;
        rebuild(root, target, new Set(changed.filter((_directory, index) => (mask >> index) & 1)));
        return target;
      });
    },
    failDirectorySync(error, options = {}) {
      dirFailure = error === undefined ? undefined : { error, options, matchedCalls: 0 };
    },
    failFileSync(error, options = {}) {
      fileFailure = error === undefined ? undefined : { error, options, matchedCalls: 0 };
    },
    onAfterRename(callback) { afterRename = callback; },
    onAfterUnlink(callback) { afterUnlink = callback; },
    onAfterDirectorySync(callback) { afterDirSync = callback; },
    directorySyncs: () => [...syncs],
    stop() {
      Object.assign(fs, real);
      syncBuiltinESMExports();
      Object.defineProperty(process, 'platform', platform);
    },
  };
}
