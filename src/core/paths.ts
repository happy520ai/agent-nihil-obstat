import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * True when `invokedPath` (process.argv[1]) refers to this module. The module
 * URL can stay lexical when the entrypoint is reached through an ancestor link
 * (macOS `/var` -> `/private/var`, Windows junctions), while argv[1] may be
 * given in another spelling; canonicalize such paths on both sides before
 * deciding, or a real invocation silently runs nothing.
 */
export function isDirectInvocation(invokedPath: string | undefined, moduleUrl: string): boolean {
  if (invokedPath === undefined || invokedPath.length === 0) return false;
  if (pathToFileURL(resolve(invokedPath)).href === moduleUrl) return true;
  try {
    const actual = realpathSync(invokedPath);
    const modulePath = fileURLToPath(moduleUrl);
    let self = modulePath;
    try { self = realpathSync(modulePath); } catch { /* keep the lexical module path */ }
    return process.platform === 'win32' ? actual.toLowerCase() === self.toLowerCase() : actual === self;
  } catch {
    return false;
  }
}

export function projectPath(root: string, absolutePath: string): string {
  const path = relative(root, absolutePath);
  if (path.startsWith('..') || path === '') throw new Error(`Path is outside project root: ${absolutePath}`);
  return path.split(sep).join('/');
}

export function assertProjectPath(path: string): void {
  if (path.length === 0 || path.includes('\\') || path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.split('/').includes('..')) {
    throw new Error(`Expected a normalized relative project path: ${path}`);
  }
}

/**
 * Canonicalize the deepest existing prefix of a path without following the
 * missing tail. On macOS the temp directory lives under `/var`, which is a
 * system symlink to `/private/var`; resolving only the existing prefix removes
 * such platform-level links while leaving absent components as written.
 */
export function canonicalizeExistingPrefix(path: string): string {
  const { existing, missing } = splitExistingPrefix(path);
  return missing.length === 0 ? existing : join(existing, ...missing);
}

function splitExistingPrefix(path: string): { existing: string; missing: string[] } {
  const absolute = resolve(path);
  let current = absolute;
  const missing: string[] = [];
  for (;;) {
    try {
      return { existing: realpathSync(current), missing };
    } catch {
      const parent = dirname(current);
      if (parent === current) return { existing: absolute, missing };
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

export interface AnchoredPath {
  /** Canonical form of the trusted base; its existing prefix contains no symlink. */
  readonly base: string;
  /** Lexical components of the target below the base; the caller must check each. */
  readonly parts: readonly string[];
}

/**
 * Split a target into components below a trusted base after canonicalizing the
 * base. Components at or below the base stay subject to symlink refusal; only
 * ancestors of the base (system paths such as macOS `/var`) are resolved.
 *
 * Returns undefined when the target is outside the base or when the base
 * itself is a symlink, so callers keep their strict whole-path walk for those
 * cases instead of silently trusting a redirected root.
 */
export function anchoredPath(base: string, target: string): AnchoredPath | undefined {
  const lexicalBase = resolve(base);
  const rel = relative(lexicalBase, resolve(target));
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) return undefined;
  try {
    if (lstatSync(lexicalBase).isSymbolicLink()) return undefined;
  } catch {
    // A missing base cannot redirect anything; the caller fails closed on the
    // missing components it is asked to verify or create.
  }
  const { existing, missing } = splitExistingPrefix(lexicalBase);
  const relParts = rel === '' ? [] : rel.split(sep).filter((part) => part.length > 0);
  return { base: existing, parts: [...missing, ...relParts] };
}

export class SymlinkPathError extends Error {
  readonly code = 'SYMLINK_REJECTED' as const;
  readonly path: string;
  constructor(path: string, message = `Refusing to follow symbolic link or junction: ${path}`) {
    super(message);
    this.name = 'SymlinkPathError';
    this.path = path;
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined;
}

/**
 * Resolve `root` once (allowing a user-supplied workspace root to be accessed
 * through an ancestor symlink such as macOS `/var` -> `/private/var`), then
 * walk EVERY component of `target` strictly below `root` with `lstatSync` and
 * refuse any symbolic link or NTFS junction. Throws if `target` escapes `root`.
 */
export function assertNoSymlinkBelow(root: string, target: string): string {
  const lexicalRoot = resolve(root);
  const lexicalTarget = resolve(target);
  const rel = relative(lexicalRoot, lexicalTarget);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new SymlinkPathError(lexicalTarget, `Refusing path outside project root: ${lexicalTarget}`);
  }
  const canonicalRoot = canonicalizeExistingPrefix(lexicalRoot);
  const parts = rel === '' ? [] : rel.split(sep).filter((part) => part.length > 0);
  let current = canonicalRoot;
  for (const part of parts) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) {
        throw new SymlinkPathError(current);
      }
    } catch (error) {
      if (error instanceof SymlinkPathError) throw error;
      if (errorCode(error) === 'ENOENT') break;
      throw error;
    }
  }
  return current;
}

/**
 * Create `targetDir` strictly below `root` one directory component at a time,
 * `lstatSync`-checking every component (existing or newly created) so no
 * symbolic link or NTFS junction can redirect writes outside `root`.
 */
export function ensureSafeDirectoryBelow(root: string, targetDir: string, mode?: number): string {
  const lexicalRoot = resolve(root);
  const lexicalTarget = resolve(targetDir);
  const rel = relative(lexicalRoot, lexicalTarget);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new SymlinkPathError(lexicalTarget, `Refusing directory outside project root: ${lexicalTarget}`);
  }
  const canonicalRoot = canonicalizeExistingPrefix(lexicalRoot);
  const parts = rel === '' ? [] : rel.split(sep).filter((part) => part.length > 0);
  let current = canonicalRoot;
  for (const part of parts) {
    current = join(current, part);
    let stats;
    try {
      stats = lstatSync(current);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      try {
        mkdirSync(current, mode === undefined ? undefined : { mode });
      } catch (mkdirError) {
        if (errorCode(mkdirError) !== 'EEXIST') throw mkdirError;
      }
      stats = lstatSync(current);
    }
    if (stats.isSymbolicLink()) {
      throw new SymlinkPathError(current);
    }
    if (!stats.isDirectory()) {
      throw new SymlinkPathError(current, `Path component is not a directory: ${current}`);
    }
  }
  return current;
}

function anoProjectRootForPath(targetPath: string): string | undefined {
  const resolved = resolve(targetPath);
  const segments = resolved.split(sep);
  const anoIndex = segments.lastIndexOf('.ano');
  if (anoIndex <= 0) return undefined;
  const prefix = segments.slice(0, anoIndex).join(sep);
  return prefix.endsWith(':') ? `${prefix}${sep}` : (prefix || sep);
}

export function assertSafePathForLock(lockPath: string): void {
  const resolved = resolve(lockPath);
  const projectRoot = anoProjectRootForPath(resolved);
  if (projectRoot !== undefined) {
    assertNoSymlinkBelow(projectRoot, resolved);
    return;
  }
  const parent = dirname(resolved);
  for (const candidate of [parent, resolved]) {
    try {
      if (lstatSync(candidate).isSymbolicLink()) {
        throw new SymlinkPathError(candidate);
      }
    } catch (error) {
      if (error instanceof SymlinkPathError) throw error;
      if (errorCode(error) !== 'ENOENT') throw error;
    }
  }
}

export function ensureSafeLockDirectory(lockPath: string): void {
  const resolved = resolve(lockPath);
  assertSafePathForLock(resolved);
  const projectRoot = anoProjectRootForPath(resolved);
  if (projectRoot !== undefined) {
    ensureSafeDirectoryBelow(projectRoot, dirname(resolved));
    return;
  }
  mkdirSync(dirname(resolved), { recursive: true });
}
