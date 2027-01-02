import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { readProcessIdentity, readProcessIdentityAsync, type ProcessIdentity } from './process-identity.ts';

export interface LockOptions {
  timeoutMs?: number;
  staleAfterMs?: number;
  /**
   * Repairs what a dead owner may have left behind. Runs while its lease still
   * blocks every other writer, so nobody can act on the state before this does.
   * A throw leaves the dead lease in place.
   */
  beforeReclaim?: () => void;
}
export interface LockOwnerDiagnostic {
  readonly pid: number | null;
  readonly startedAt: number | null;
  readonly ageMs: number | null;
  readonly alive: boolean | null;
  readonly metadata: 'readable' | 'invalid' | 'unreadable' | 'missing';
  readonly identity: 'matching' | 'reused' | 'dead' | 'unknown';
  readonly recovery: 'wait' | 'retry' | 'manual-verification';
}
export class FileLockTimeoutError extends Error {
  readonly code = 'LOCK_TIMEOUT';
  readonly path: string;
  readonly timeoutMs: number;
  readonly waitedMs: number;
  readonly owner: LockOwnerDiagnostic;
  constructor(path: string, timeoutMs: number, waitedMs: number, owner: LockOwnerDiagnostic) {
    super(`Timed out acquiring lock ${path} after ${waitedMs}ms (timeout=${timeoutMs}ms; owner pid=${owner.pid ?? 'unknown'}, startedAt=${owner.startedAt ?? 'unknown'}, ageMs=${owner.ageMs ?? 'unknown'}, alive=${owner.alive ?? 'unknown'}, metadata=${owner.metadata}, identity=${owner.identity}, recovery=${owner.recovery})`);
    this.name = 'FileLockTimeoutError';
    this.path = path;
    this.timeoutMs = timeoutMs;
    this.waitedMs = waitedMs;
    this.owner = owner;
  }
}
export class FileLockUnsupportedError extends Error {
  readonly code = 'LOCK_UNSUPPORTED';
  readonly path: string;
  readonly causeCode: string;
  constructor(path: string, causeCode: string) {
    super(`Filesystem does not support atomic exclusive lock publication via hard link at ${path} (${causeCode}); refusing unsafe fallback that could leave a 0-byte lock file on crash`);
    this.name = 'FileLockUnsupportedError';
    this.path = path;
    this.causeCode = causeCode;
  }
}

function code(error: unknown): string | undefined { return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined; }
function alive(pid: number): boolean | null {
  try { process.kill(pid, 0); return true; } catch (error) {
    // Only ESRCH proves absence. Permission and unexpected failures cannot
    // authorize stealing a live owner's lease.
    if (code(error) === 'ESRCH') return false;
    return code(error) === 'EPERM' ? true : null;
  }
}
interface Snapshot {
  raw: string;
  dev: number;
  ino: number;
  mtimeMs: number;
  size: number;
  diagnostic: LockOwnerDiagnostic;
  processIdentity: string | null;
  token: string | null;
  version: unknown;
}
const unknownOwner: LockOwnerDiagnostic = { pid: null, startedAt: null, ageMs: null, alive: null, metadata: 'unreadable', identity: 'unknown', recovery: 'manual-verification' };
function snapshot(path: string): Snapshot {
  const fd = openSync(path, 'r');
  try {
    const raw = readFileSync(fd, 'utf8');
    const stat = fstatSync(fd);
    let value: unknown;
    try { value = JSON.parse(raw); } catch { value = null; }
    const result: Snapshot = { raw, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size,
      diagnostic: { ...unknownOwner, metadata: 'invalid' }, processIdentity: null, token: null, version: undefined };
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return result;
    const metadata = value as { pid?: unknown; startedAt?: unknown; processIdentity?: unknown; token?: unknown; version?: unknown };
    const pid = typeof metadata.pid === 'number' && Number.isSafeInteger(metadata.pid) && metadata.pid > 0 ? metadata.pid : null;
    const startedAt = typeof metadata.startedAt === 'number' && Number.isFinite(metadata.startedAt) && metadata.startedAt >= 0 ? metadata.startedAt : null;
    result.diagnostic = { ...unknownOwner, pid, startedAt, ageMs: startedAt === null ? null : Math.max(0, Date.now() - startedAt), metadata: 'readable' };
    result.processIdentity = typeof metadata.processIdentity === 'string' && metadata.processIdentity.length > 0 ? metadata.processIdentity : null;
    result.token = typeof metadata.token === 'string' && metadata.token.length > 0 ? metadata.token : null;
    result.version = metadata.version;
    return result;
  } finally { closeSync(fd); }
}
function ownerDiagnostic(owner: Snapshot, probe: (pid: number) => ProcessIdentity | null, probeLive = true): LockOwnerDiagnostic {
  const diagnostic = owner.diagnostic;
  if (diagnostic.pid === null || (owner.version !== undefined && owner.version !== 2)) return diagnostic;
  const running = alive(diagnostic.pid);
  if (running === false) return { ...diagnostic, alive: false, identity: 'dead', recovery: 'retry' };
  if (running === null) return diagnostic;
  // While a live owner's lease is younger than `staleAfter`, `isReclaimableOwner`
  // can never reclaim it even if the PID were reused; skip expensive OS process
  // identity queries (e.g. Windows PowerShell) during short contention unless
  // building a final timeout diagnostic.
  if (!probeLive) return { ...diagnostic, alive: true, identity: 'unknown', recovery: 'wait' };
  const observed = probe(diagnostic.pid);
  let identity: LockOwnerDiagnostic['identity'] = 'unknown';
  if (observed && owner.version === 2 && owner.processIdentity !== null) identity = observed.key === owner.processIdentity ? 'matching' : 'reused';
  // Legacy leases have no instance key. Both independent timestamps must
  // predate the OS process start, with a margin for filesystem/OS precision.
  else if (owner.version === undefined && observed?.startedAt !== null && observed?.startedAt !== undefined && diagnostic.startedAt !== null
    && observed.startedAt > diagnostic.startedAt + 2_000 && observed.startedAt > owner.mtimeMs + 2_000) identity = 'reused';
  return { ...diagnostic, alive: true, identity, recovery: identity === 'reused' ? 'retry' : identity === 'matching' ? 'wait' : 'manual-verification' };
}
function isReclaimableOwner(diagnostic: LockOwnerDiagnostic, staleAfter: number): boolean {
  // ESRCH proves the recorded owner is gone, regardless of lease age. A
  // reused PID still needs an old lease before its former instance is reclaimed.
  return diagnostic.identity === 'dead'
    || (diagnostic.identity === 'reused' && diagnostic.ageMs !== null && diagnostic.ageMs > staleAfter);
}
function sameSnapshot(left: Snapshot, right: Snapshot): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.mtimeMs === right.mtimeMs && left.size === right.size && left.raw === right.raw;
}
function leaseDigest(raw: string): string {
  return createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

interface Lease { release: () => void }
/** Errno codes indicating the filesystem does not support hard links. */
const LINK_UNSUPPORTED = new Set(['EXDEV', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK', 'EINVAL']);
const MAX_RECLAIM_SLOTS = 64;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const RECLAIM_SUFFIX_PATTERN = /^([0-9a-f]{16})\.(\d+)$/u;

/**
 * Publish a fully written and fsynced staging file into `targetPath` atomically
 * without overwriting an existing entry. Only errors thrown by `linkSync` itself
 * are inspected for unsupported-hardlink codes; staging I/O errors propagate
 * directly from `ensureStaging`.
 */
function linkExclusively(stagingPath: string, targetPath: string, lockPath: string): void {
  try {
    linkSync(stagingPath, targetPath);
  } catch (error) {
    const errCode = code(error);
    if (errCode !== undefined && LINK_UNSUPPORTED.has(errCode)) {
      throw new FileLockUnsupportedError(lockPath, errCode);
    }
    throw error;
  }
}

/**
 * Opportunistically remove orphaned staging files (`<lock>.<uuid>.tmp`) and
 * orphaned reclaim slots (`<lock>.reclaim.<16-hex>.<slot>`) left behind by
 * killed contenders. Strictly validates exact lock filename patterns and
 * internal v2 metadata/token match so unrelated same-prefix files (such as
 * `<lock>.report.tmp` or `<lock>.placeholder.tmp`), live owners' files, fresh
 * 0-byte staging files, and `.reclaimed` quarantine diagnostics are NEVER deleted.
 */
function cleanupStaleStagingFiles(
  path: string,
  ownStagingName: string,
  staleAfter: number,
  probe: (pid: number, raw: string) => ProcessIdentity | null,
): void {
  const dir = dirname(path);
  const lockBase = basename(path);
  const prefix = `${lockBase}.`;
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return; }
  const zeroByteGraceMs = Math.max(staleAfter, 5_000);
  const reclaimPrefix = `${lockBase}.reclaim.`;
  for (const name of entries) {
    if (name === ownStagingName) continue;
    let stagingToken: string | null = null;
    let isReclaimSlot = false;
    if (name.startsWith(prefix) && name.endsWith('.tmp')) {
      const middle = name.slice(prefix.length, -'.tmp'.length);
      if (UUID_PATTERN.test(middle)) stagingToken = middle;
    } else if (name.startsWith(reclaimPrefix)) {
      const match = RECLAIM_SUFFIX_PATTERN.exec(name.slice(reclaimPrefix.length));
      if (match && Number(match[2]) < MAX_RECLAIM_SLOTS) isReclaimSlot = true;
    }
    if (stagingToken === null && !isReclaimSlot) continue;
    const candidate = join(dir, name);
    let snap: Snapshot;
    try { snap = snapshot(candidate); } catch { continue; }
    let removable = false;
    if (snap.diagnostic.metadata === 'readable') {
      const tokenMatches = stagingToken !== null
        ? snap.version === 2 && snap.token === stagingToken
        : snap.version === 2 && snap.token !== null && UUID_PATTERN.test(snap.token);
      if (tokenMatches) {
        const needsReuseProbe = snap.diagnostic.ageMs !== null && snap.diagnostic.ageMs > staleAfter;
        const diag = ownerDiagnostic(snap, pid => probe(pid, snap.raw), needsReuseProbe);
        removable = isReclaimableOwner(diag, staleAfter);
      }
    } else if (stagingToken !== null && snap.diagnostic.metadata === 'invalid' && snap.size === 0 && (Date.now() - snap.mtimeMs) > zeroByteGraceMs) {
      removable = true;
    }
    if (!removable) continue;
    try {
      if (sameSnapshot(snap, snapshot(candidate))) unlinkSync(candidate);
    } catch { /* best effort */ }
  }
}

// Share acquisition/reclamation semantics; only the wait strategy differs.
function* acquire(path: string, options: LockOptions, knownIdentity?: ProcessIdentity | null): Generator<number, Lease, void> {
  const timeout = options.timeoutMs ?? 10_000;
  const staleAfter = options.staleAfterMs ?? 60_000;
  if (!Number.isFinite(timeout) || timeout < 0 || !Number.isFinite(staleAfter) || staleAfter < 0) throw new RangeError('Lock durations must be finite non-negative numbers');
  mkdirSync(dirname(path), { recursive: true });
  // Async callers pass the identity they already resolved without blocking the
  // event loop; the sync path (and any direct caller) resolves it here.
  const ownIdentity = knownIdentity === undefined ? readProcessIdentity(process.pid) : knownIdentity;
  const started = Date.now();
  const token = randomUUID();
  const stagingPath = `${path}.${token}.tmp`;
  const ownStagingName = basename(stagingPath);
  let stagingCreated = false;
  let cleanedStaging = false;
  const removeStaging = (): void => {
    if (!stagingCreated) return;
    stagingCreated = false;
    try { unlinkSync(stagingPath); } catch { /* best effort */ }
  };
  // Stage and fsync complete JSON metadata before linking it into place, so a
  // SIGKILL between open(wx) and write() can never publish a 0-byte lock file
  // that deadlocks recovery behind `metadata=invalid`.
  const ensureStaging = (): void => {
    if (stagingCreated) return;
    const payload = JSON.stringify({ version: 2, token, pid: process.pid, startedAt: Date.now(), processIdentity: ownIdentity?.key ?? null });
    const sfd = openSync(stagingPath, 'wx');
    stagingCreated = true;
    try {
      writeFileSync(sfd, payload);
      fsyncSync(sfd);
    } catch (error) {
      closeSync(sfd);
      removeStaging();
      throw error;
    }
    closeSync(sfd);
  };
  const makeLease = (): Lease => {
    let owned = true;
    return { release: () => {
      if (!owned) return;
      owned = false;
      try {
        const current = JSON.parse(readFileSync(path, 'utf8')) as { token?: string };
        if (current.token === token) unlinkSync(path);
      } catch { /* a recovered lease is not ours to delete */ }
    } };
  };
  const probes = new Map<string, ProcessIdentity | null>();
  let transientRetries = 0;
  let repairedLease: string | undefined;
  const probe = (pid: number, raw: string): ProcessIdentity | null => {
    if (pid === process.pid) return ownIdentity;
    // Reuse a probe only for this exact lease, never for a later owner of the
    // same PID observed while waiting.
    if (!probes.has(raw)) probes.set(raw, readProcessIdentity(pid, Math.min(2_000, Math.max(1, timeout - (Date.now() - started)))));
    return probes.get(raw) ?? null;
  };

  /**
   * Monotonic slot-claim reclamation protocol (prevents concurrent reclaimers
   * from racing across sameSnapshot() -> renameSync() and stealing a newly
   * published live lock):
   * - Each dead lease digest gets a monotonic slot sequence `${path}.reclaim.<digest>.<slot>`.
   * - Only one process can atomically link slot `k`. While slot `k`'s owner is
   *   alive, no other process advances to slot `k + 1` or touches `path`.
   * - If slot `k`'s owner crashes before renaming `path`, the next contender
   *   proves slot `k` dead and advances to slot `k + 1`.
   * - The sole winner re-verifies `sameSnapshot(owner, snapshot(path))`, runs
   *   `beforeReclaim()`, re-verifies `sameSnapshot`, renames `path` to
   *   `.reclaimed`, and cleans up slots `0..k`.
   */
  const tryReclaimDeadLease = (owner: Snapshot): 'reclaimed' | 'changed' | 'busy' => {
    const claimPrefix = `${path}.reclaim.${leaseDigest(owner.raw)}`;
    ensureStaging();
    for (let slot = 0; slot < MAX_RECLAIM_SLOTS; slot += 1) {
      const claimPath = `${claimPrefix}.${slot}`;
      try {
        linkExclusively(stagingPath, claimPath, path);
      } catch (claimError) {
        if (code(claimError) !== 'EEXIST') {
          if (process.platform === 'win32' && (code(claimError) === 'EPERM' || code(claimError) === 'EBUSY')) return 'busy';
          throw claimError;
        }
        let claimSnap: Snapshot;
        try { claimSnap = snapshot(claimPath); }
        catch (snapErr) { return code(snapErr) === 'ENOENT' ? 'changed' : 'busy'; }
        const needsReuseProbe = claimSnap.diagnostic.ageMs !== null && claimSnap.diagnostic.ageMs > staleAfter;
        const claimDiag = ownerDiagnostic(claimSnap, pid => probe(pid, claimSnap.raw), needsReuseProbe);
        if (isReclaimableOwner(claimDiag, staleAfter)) continue;
        return 'busy';
      }

      // We exclusively own `claimPath` (slot). Nobody can advance past this slot
      // while this process is alive.
      let finished = false;
      try {
        let current: Snapshot;
        try { current = snapshot(path); }
        catch (snapErr) {
          if (code(snapErr) === 'ENOENT') { finished = true; return 'changed'; }
          throw snapErr;
        }
        if (!sameSnapshot(owner, current)) { finished = true; return 'changed'; }
        if (repairedLease !== owner.raw) {
          options.beforeReclaim?.();
          repairedLease = owner.raw;
        }
        try { current = snapshot(path); }
        catch (snapErr) {
          if (code(snapErr) === 'ENOENT') { finished = true; return 'changed'; }
          throw snapErr;
        }
        if (!sameSnapshot(owner, current)) { finished = true; return 'changed'; }
        try {
          renameSync(path, `${path}.${token}.reclaimed`);
        } catch (renameErr) {
          if (code(renameErr) === 'ENOENT') { finished = true; return 'changed'; }
          throw renameErr;
        }
        finished = true;
        return 'reclaimed';
      } finally {
        try { unlinkSync(claimPath); } catch { /* best effort */ }
        if (finished) {
          for (let deadSlot = slot - 1; deadSlot >= 0; deadSlot -= 1) {
            try { unlinkSync(`${claimPrefix}.${deadSlot}`); } catch { /* best effort */ }
          }
        }
      }
    }
    return 'busy';
  };

  try {
    ensureStaging();
    for (;;) {
      try {
        linkExclusively(stagingPath, path, path);
        removeStaging();
        if (!cleanedStaging) {
          cleanedStaging = true;
          cleanupStaleStagingFiles(path, ownStagingName, staleAfter, probe);
        }
        return makeLease();
      } catch (error) {
        if (error instanceof FileLockUnsupportedError) throw error;
        const errCode = code(error);
        if (errCode !== 'EEXIST') {
          // Windows NTFS briefly reports EPERM/EBUSY for linkSync while a
          // previous owner's unlink is still delete-pending across processes.
          if (process.platform === 'win32' && (errCode === 'EPERM' || errCode === 'EBUSY') && transientRetries < 100) {
            const remaining = timeout - (Date.now() - started);
            if (remaining > 0) {
              transientRetries += 1;
              yield Math.min(10, remaining);
              continue;
            }
          }
          throw error;
        }
        let owner: Snapshot | undefined;
        let diagnostic: LockOwnerDiagnostic;
        const waitedMs = Math.max(0, Date.now() - started);
        try {
          const current = snapshot(path);
          owner = current;
          const needsProbe = waitedMs >= timeout || (current.diagnostic.ageMs !== null && current.diagnostic.ageMs > staleAfter);
          diagnostic = ownerDiagnostic(current, pid => probe(pid, current.raw), needsProbe);
        }
        catch (lockError) {
          if (code(lockError) === 'ENOENT') continue;
          diagnostic = { ...unknownOwner };
        }
        if (owner && isReclaimableOwner(diagnostic, staleAfter)) {
          const outcome = tryReclaimDeadLease(owner);
          if (outcome === 'reclaimed' || outcome === 'changed') continue;
        }
        if (waitedMs >= timeout) throw new FileLockTimeoutError(path, timeout, waitedMs, diagnostic);
        // Corrupt, unreadable, unsupported-version and identity-unknown locks
        // remain blocked. Age alone cannot prove that an active writer is gone.
      }
      yield Math.min(10, Math.max(0, timeout - (Date.now() - started)));
    }
  } finally {
    removeStaging();
  }
}
export function withFileLockSync<T>(path: string, operation: () => T, options: LockOptions = {}): T {
  const acquisition = acquire(path, options);
  let step = acquisition.next();
  while (!step.done) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, step.value);
    step = acquisition.next();
  }
  const lease = step.value;
  try { return operation(); } finally { lease.release(); }
}
export async function withFileLock<T>(path: string, operation: () => Promise<T>, options: LockOptions = {}): Promise<T> {
  // Resolve this process's OS identity without blocking the event loop; the
  // worker/async pool keeps running during the ~150ms Windows PowerShell query,
  // and a warm cache makes repeat acquisitions free.
  const ownIdentity = await readProcessIdentityAsync(process.pid);
  const acquisition = acquire(path, options, ownIdentity);
  let step = acquisition.next();
  while (!step.done) {
    await wait(step.value);
    step = acquisition.next();
  }
  const lease = step.value;
  try { return await operation(); } finally { lease.release(); }
}
