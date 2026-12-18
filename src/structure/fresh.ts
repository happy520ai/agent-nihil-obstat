import { createHash } from 'node:crypto';
import type { Dirent, Stats } from 'node:fs';
import { lstat, readdir, readFile as readFileFromDisk } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { createScanBudget, scanBudgetExhausted, type ResolvedProjectScan, type ScanBudget, type ScanStatus } from '../core/project-scan.ts';
import { defaultScanExclude, type SourceFingerprint } from '../core/fingerprint.ts';
import { fingerprintSourceRoots, isPythonBytecode } from '../core/source-scan.ts';
export { combineSourceFingerprints, fingerprintSourceRoots } from '../core/source-scan.ts';
import type { Freshness, GraphSnapshot } from './types.ts';
import { supportedStructureExtensions } from './extractor.ts';

export interface FreshnessCheck {
  freshness: Freshness;
  changed: string[];
  added: string[];
  removed: string[];
  degradedReasons: string[];
  /** `hit` when a valid persisted manifest answered without a full fingerprint. */
  cache?: 'hit' | 'miss';
  /** True when the shared budget was exhausted before the walk finished. */
  timeout?: boolean;
  /** Raw scan status so graph/brief surfaces can report timeout explicitly. */
  scanStatus?: ScanStatus;
}

/**
 * Metadata-only tree signature used to validate a persisted graph cache.
 *
 * `size`/`mtimeMs` alone are not a content proof: a writer can restore `mtime`
 * (`utimes`) or two writes can land in the same clock tick. `ino` catches an
 * replaced inode and `ctimeMs` catches a write/utimes that preserved `mtime`;
 * `hash` is the content digest captured when the manifest was written so a
 * file touched at/after the manifest can be re-verified by content.
 */
export interface SourceMetadata {
  size: number;
  mtimeMs: number;
  /** Inode number as text: Windows inode values exceed `Number.MAX_SAFE_INTEGER`. */
  ino: string;
  ctimeMs: number;
  /** Content sha256 from the build that wrote the manifest; '' for legacy rows. */
  hash: string;
}
export type SourceMetadataMap = Map<string, SourceMetadata>;

export interface FreshnessScanOptions {
  /** Resolved ADR-009 scan options; supplies roots, excludes and budget. */
  scan?: ResolvedProjectScan;
  sourceRoots?: string[];
  /** Path base for graph-relative file paths (normally the Git root). */
  baseRoot?: string;
  budgets?: ScanBudget;
  /** Persisted manifest. When present and matching, no content is read. */
  manifest?: ReadonlyMap<string, SourceMetadata>;
  /**
   * Build start time (ms) bound to `manifest`. A file whose `mtimeMs`/`ctimeMs`
   * is at or after this instant was touched around the build, so its metadata
   * is not trusted and its content is re-hashed. Required for the fast path;
   * a manifest without it is treated as unusable.
   */
  manifestBuiltAt?: number;
  /** Content reader used only for the suspicious-file recheck. */
  readFile?: (absolutePath: string) => Promise<string>;
  /** Canonical scan configuration, compared with `storedScanKey`. */
  scanKey?: string;
  storedScanKey?: string;
  /**
   * Opt-in Python structure (test seam). Defaults to the build-time
   * `ENABLE_PYTHON_STRUCTURE`, so `.py` files in an enabled snapshot are never
   * reported as removed while the flag is closed.
   */
  enablePythonStructure?: boolean;
  /** Legacy exclusion predicate; defaults to the ADR-009 default set via `defaultScanExclude`. */
  excludes?: (path: string, isDirectory?: boolean) => boolean;
}

function isSupported(path: string, extensions: readonly string[]): boolean {
  return extensions.some((extension) => path.endsWith(extension));
}

type MetadataTask =
  | { readonly kind: 'directory'; readonly absolute: string; readonly relative: string }
  | { readonly kind: 'file'; readonly absolute: string; readonly relative: string };

/** One global in-flight bound for directory reads and file stats across all roots. */
const SOURCE_METADATA_CONCURRENCY = 16;

/**
 * Metadata-only walk (readdir + lstat, never a content read). It exists so a
 * valid graph cache can be recognised without re-hashing the whole tree.
 *
 * Directory descent and file stats share one FIFO queue consumed by a fixed
 * global worker pool, so no root, directory level or stat batch owns a private
 * barrier or concurrency budget. Results are keyed by path and completion
 * order never changes the path set or metadata values.
 */
export async function collectSourceMetadata(
  baseRoot: string,
  sourceRoots: readonly string[],
  excludes: (path: string, isDirectory?: boolean) => boolean,
  deps: {
    readdir?: (directory: string, options: { withFileTypes: true }) => Promise<Dirent[]>;
    lstat?: (path: string) => Promise<Stats>;
  } = {},
): Promise<SourceMetadataMap> {
  const out: SourceMetadataMap = new Map();
  const readDirectory = deps.readdir ?? ((directory: string) => readdir(directory, { withFileTypes: true }));
  const statPath = deps.lstat ?? ((path: string) => lstat(path));
  const queue: MetadataTask[] = [];
  const waiters: Array<() => void> = [];
  let head = 0;
  let active = 0;
  let failed = false;
  let failure: unknown;

  const wake = (): void => {
    const pending = waiters.splice(0);
    for (const resume of pending) resume();
  };
  const enqueue = (task: MetadataTask): void => {
    queue.push(task);
    wake();
  };

  const processDirectory = async (directory: string, relativeDirectory: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readDirectory(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => Buffer.from(a.name).compare(Buffer.from(b.name)));
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      const relativePath = relativeDirectory.length === 0 ? entry.name : `${relativeDirectory}/${entry.name}`;
      if (excludes(relativePath, entry.isDirectory())) continue;
      // Keep the metadata fast path aligned with source scanning: loose `.pyc`
      // is a generated artifact. `__pycache__/**` is already in the ADR-009
      // default directory exclusions.
      if (entry.isFile() && isPythonBytecode(relativePath)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        enqueue({ kind: 'directory', absolute, relative: relativePath });
        continue;
      }
      if (!entry.isFile()) continue;
      enqueue({ kind: 'file', absolute, relative: relative(baseRoot, absolute).split(sep).join('/') });
    }
  };

  const processFile = async (absolute: string, relativePath: string): Promise<void> => {
    try {
      const stats = await statPath(absolute);
      out.set(relativePath, {
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        ino: String(stats.ino),
        ctimeMs: stats.ctimeMs,
        hash: '',
      });
    } catch {
      // A vanished or unreadable entry stays absent from the map; comparisons
      // against the persisted manifest then fail closed (cache miss/rebuild).
    }
  };

  const takeTask = async (): Promise<MetadataTask | undefined> => {
    for (;;) {
      if (failed) return undefined;
      if (head < queue.length) {
        const task = queue[head]!;
        head += 1;
        active += 1;
        return task;
      }
      // Queued work is empty, but an in-flight directory task may still enqueue
      // children. Wait until it either does so or the pool drains.
      if (active === 0) return undefined;
      await new Promise<void>((resolve) => { waiters.push(resolve); });
    }
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      const task = await takeTask();
      if (task === undefined) return;
      try {
        if (task.kind === 'directory') await processDirectory(task.absolute, task.relative);
        else await processFile(task.absolute, task.relative);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
        wake();
      } finally {
        active -= 1;
        wake();
      }
    }
  };

  if (sourceRoots.length === 0) return out;
  for (const sourceRoot of sourceRoots) enqueue({ kind: 'directory', absolute: sourceRoot, relative: '' });
  // Spawn the full pool even when the initial queue holds only one root; the
  // first directory read fans out into directory/stat tasks that all workers
  // share. Workers stop only when the queue is empty and nothing is in flight.
  await Promise.all(Array.from({ length: SOURCE_METADATA_CONCURRENCY }, () => worker()));
  if (failed) throw failure;
  return out;
}

/**
 * Metadata comparison. `ino`/`ctimeMs` are skipped for legacy manifest rows
 * (stored empty/0) so a pre-upgrade cache degrades to a rebuild instead of a
 * false mismatch; the missing `manifestBuiltAt` guard elsewhere forces that
 * rebuild anyway.
 */
export function metadataMatches(current: ReadonlyMap<string, SourceMetadata>, expected: ReadonlyMap<string, SourceMetadata>): boolean {
  if (current.size !== expected.size) return false;
  for (const [path, meta] of expected) {
    const actual = current.get(path);
    if (actual === undefined || actual.size !== meta.size || actual.mtimeMs !== meta.mtimeMs) return false;
    if (meta.ino !== '' && actual.ino !== meta.ino) return false;
    if (meta.ctimeMs !== 0 && actual.ctimeMs !== meta.ctimeMs) return false;
  }
  return true;
}

/**
 * Content re-verification for files whose metadata is not trustworthy: a file
 * whose `mtimeMs` or `ctimeMs` is at/after the manifest build instant was
 * touched around the build, so size/mtime can coincide with an older content
 * revision (utimes-restored mtime, same-tick write). Genuine cache hits have
 * every file older than the build, so this reads nothing on the fast path.
 *
 * Returns false (cache unusable) when a suspicious file cannot be read or its
 * digest differs from the manifest; a missing stored digest also fails closed.
 */
export async function recheckManifestContent(
  baseRoot: string,
  current: ReadonlyMap<string, SourceMetadata>,
  expected: ReadonlyMap<string, SourceMetadata>,
  builtAt: number,
  readFile?: (absolutePath: string) => Promise<string>,
): Promise<boolean> {
  const read = readFile ?? (async (absolutePath: string) => readFileFromDisk(absolutePath, 'utf8'));
  for (const [path, meta] of current) {
    if (meta.mtimeMs < builtAt && meta.ctimeMs < builtAt) continue;
    const before = expected.get(path);
    if (before === undefined || before.hash.length === 0) return false;
    let content: string;
    try {
      content = await read(join(baseRoot, path));
    } catch {
      return false;
    }
    if (createHash('sha256').update(content).digest('hex') !== before.hash) return false;
  }
  return true;
}

/**
 * Strict content-parity check used when the persisted manifest metadata cannot
 * vouch for a snapshot (e.g. it was written under a different scan-root set).
 * The snapshot is fresh only when a complete healthy scan yields the same full
 * sourceFingerprint and exactly the same supported-file digest set as the
 * snapshot; degraded/empty scans, degraded snapshot caveats, any config-only
 * fingerprint change, any path or digest difference is a mismatch, and an
 * unreadable source is never silently accepted.
 */
export async function snapshotMatchesContent(
  baseRoot: string,
  snapshot: GraphSnapshot,
  options: {
    scan?: ResolvedProjectScan;
    sourceRoots?: string[];
    excludes?: (path: string, isDirectory?: boolean) => boolean;
    budgets?: ScanBudget;
    enablePythonStructure?: boolean;
    readFile?: (absolutePath: string) => Promise<string>;
  } = {},
): Promise<boolean> {
  const scan = options.scan;
  const sourceRoots = options.sourceRoots ?? (scan !== undefined ? scan.sourceRoots : [baseRoot]);
  const excludes = options.excludes ?? scan?.excludes ?? defaultScanExclude;
  const supportedExtensions = supportedStructureExtensions(options.enablePythonStructure);
  // A snapshot that already carries degraded caveats can never be laundered
  // into a fresh verdict by a content fallback.
  if (snapshot.caveats.degradedReasons.length > 0) return false;
  const budget = options.budgets ?? createScanBudget();
  const current = await fingerprintSourceRoots(baseRoot, sourceRoots, {
    ...(scan !== undefined ? { scan } : {}),
    budgets: budget,
    excludes,
  });
  // Fail closed on timeout/degraded/empty scans; only a complete healthy walk
  // can prove parity.
  if (current.status !== 'ok' || current.degraded.length > 0 || current.files.length === 0) return false;
  // The full tree digest covers every scanned file (package.json, tsconfig,
  // docs, etc.), not just structure-supported sources. A config-only change
  // changes this digest even when no snapshot.files entry moved.
  if (snapshot.sourceFingerprint.length === 0 || current.hash !== snapshot.sourceFingerprint) return false;
  const expected = new Map<string, string>();
  for (const [path, file] of Object.entries(snapshot.files)) expected.set(path, file.hash);
  if (expected.size === 0) return false;
  const actual = new Map<string, string>();
  for (const file of current.files) if (isSupported(file.path, supportedExtensions)) actual.set(file.path, file.hash);
  if (actual.size !== expected.size) return false;
  for (const [path, hash] of expected) if (actual.get(path) !== hash) return false;
  return true;
}

/**
 * Recompute the current source hashes and compare them with the snapshot manifest.
 * Any unreadable path degrades freshness; a readable content mismatch is stale.
 * Without followed links, a valid persisted manifest short-circuits the walk:
 * metadata (size/mtime/ino/ctime) must match, and any file touched at/after the
 * manifest build instant is re-verified by content. Followed links require the
 * bounded fingerprint walk to validate their targets. A budget miss is reported
 * as an explicit timeout/degraded reason.
 */
export async function checkGraphFreshness(root: string, snapshot: GraphSnapshot, options: FreshnessScanOptions = {}): Promise<FreshnessCheck> {
  const scan = options.scan;
  const sourceRoots = options.sourceRoots ?? (scan !== undefined ? scan.sourceRoots : [root]);
  const baseRoot = options.baseRoot ?? (scan !== undefined ? scan.gitRoot : root);
  const excludes = options.excludes ?? scan?.excludes ?? defaultScanExclude;
  // The flag default is the build-time constant; a test seam may opt in so an
  // enabled snapshot is compared with Python as source rather than "removed".
  const supportedExtensions = supportedStructureExtensions(options.enablePythonStructure);

  if (
    scan !== undefined
    && !scan.followLinks
    && options.manifest !== undefined
    && options.manifest.size > 0
    && options.manifestBuiltAt !== undefined
    && options.manifestBuiltAt > 0
    && options.scanKey !== undefined
    && options.scanKey === options.storedScanKey
    && snapshot.caveats.degradedReasons.length === 0
  ) {
    const current = await collectSourceMetadata(baseRoot, sourceRoots, excludes);
    if (metadataMatches(current, options.manifest)) {
      if (await recheckManifestContent(baseRoot, current, options.manifest, options.manifestBuiltAt, options.readFile)) {
        return {
          freshness: { status: 'fresh', stale: 0 },
          changed: [],
          added: [],
          removed: [],
          degradedReasons: [],
          cache: 'hit',
        };
      }
    } else {
      // Content-hash parity fallback: a manifest whose metadata rows are
      // incomplete (e.g. written before a scan-root/exclusion change while
      // the snapshot itself is still current) must not report stale without
      // comparing content. Re-walk with the same excludes, require the full
      // sourceFingerprint and every supported file digest to match the
      // snapshot; any drift still reports stale, an unreadable path degrades.
      const parity = await snapshotMatchesContent(baseRoot, snapshot, {
        ...(scan !== undefined ? { scan } : {}),
        sourceRoots,
        excludes,
        ...(options.budgets !== undefined ? { budgets: options.budgets } : {}),
        ...(options.enablePythonStructure !== undefined ? { enablePythonStructure: options.enablePythonStructure } : {}),
      });
      if (parity) {
        return {
          freshness: { status: 'fresh', stale: 0 },
          changed: [],
          added: [],
          removed: [],
          degradedReasons: [],
          // Proving parity re-hashed the full tree; this is not a metadata hit.
          cache: 'miss',
        };
      }
    }
  }

  const budget = options.budgets ?? createScanBudget();
  const current = await fingerprintSourceRoots(baseRoot, sourceRoots, {
    ...(scan !== undefined ? { scan } : {}),
    budgets: budget,
    excludes,
  });
  const currentHashes = new Map<string, string>();
  for (const file of current.files) if (isSupported(file.path, supportedExtensions)) currentHashes.set(file.path, file.hash);
  const snapshotHashes = new Map<string, string>();
  for (const [path, file] of Object.entries(snapshot.files)) snapshotHashes.set(path, file.hash);

  const changed: string[] = [];
  for (const [path, hash] of currentHashes) {
    const previous = snapshotHashes.get(path);
    if (previous !== undefined && previous !== hash) changed.push(path);
  }
  const added = [...currentHashes.keys()].filter((path) => !snapshotHashes.has(path));
  const removed = [...snapshotHashes.keys()].filter((path) => !currentHashes.has(path));
  const timeout = current.status === 'timeout';
  const degradedReasons = [
    ...current.degraded.map((entry) => `fingerprint-degraded:${entry.path}:${entry.code}`),
    ...(timeout ? ['scan-timeout:budget-exceeded'] : []),
    ...snapshot.caveats.degradedReasons,
  ];
  const reasons = [...new Set(degradedReasons)].sort();
  const stale = changed.length + added.length + removed.length;
  const freshness: Freshness = timeout || reasons.length > 0
    ? { status: 'degraded', stale, reasons }
    : snapshot.sourceFingerprint !== current.hash || stale > 0
      ? { status: 'stale', stale }
      : { status: 'fresh', stale: 0 };
  return {
    freshness,
    changed: changed.sort(),
    added: added.sort(),
    removed: removed.sort(),
    degradedReasons: reasons,
    cache: 'miss',
    ...(timeout ? { timeout: true } : {}),
    ...(current.status !== undefined ? { scanStatus: current.status } : {}),
  };
}

/** Gate-facing predicate: only an exactly fresh graph may support completion. */
export function isGraphFresh(freshness: Freshness): boolean {
  return freshness.status === 'fresh';
}
