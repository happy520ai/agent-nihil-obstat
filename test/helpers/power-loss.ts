import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, relative, sep } from 'node:path';

interface Entry { readonly directory: boolean; readonly id: string }
type Listing = Map<string, Entry>;

export interface DirectorySyncFaultOptions {
  /** Match only a specific root-relative POSIX directory path (e.g. '.ano' or '.ano/ledger/archive'). */
  readonly path?: string;
  /** Match only the Nth directory fsync attempt (1-based) matching `path` (if provided). */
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
  failDirectorySync(error: Error | undefined, options?: DirectorySyncFaultOptions): void;
  /** Observe renames inside the modeled root (useful for mid-operation crash snapshots). */
  onAfterRename(callback: ((oldPath: string, newPath: string) => void) | undefined): void;
  /** Observe unlinks inside the modeled root (useful for mid-operation crash snapshots). */
  onAfterUnlink(callback: ((targetPath: string) => void) | undefined): void;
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
  let failure: { error: Error; options: DirectorySyncFaultOptions; matchedCalls: number } | undefined;
  let afterRename: ((oldPath: string, newPath: string) => void) | undefined;
  let afterUnlink: ((targetPath: string) => void) | undefined;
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
      // A Windows host can flush neither directories nor read-only descriptors.
      if (platform.value !== 'win32') real.fsyncSync(fd);
      if (path === undefined || !insideRoot(path)) return;
      if (!stat.isDirectory()) {
        contents.set(`${stat.dev}:${stat.ino}`, fs.readFileSync(path));
        return;
      }
      const rel = relPosix(path);
      if (failure !== undefined) {
        const pathMatches = failure.options.path === undefined || failure.options.path === rel;
        if (pathMatches) {
          failure.matchedCalls += 1;
          if (failure.options.onCall === undefined || failure.matchedCalls === failure.options.onCall) {
            throw failure.error;
          }
        }
      }
      listings.set(path, list(path));
      syncs.push(rel);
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
      failure = error === undefined ? undefined : { error, options, matchedCalls: 0 };
    },
    onAfterRename(callback) { afterRename = callback; },
    onAfterUnlink(callback) { afterUnlink = callback; },
    directorySyncs: () => [...syncs],
    stop() {
      Object.assign(fs, real);
      syncBuiltinESMExports();
      Object.defineProperty(process, 'platform', platform);
    },
  };
}
