import { lstatSync, realpathSync } from 'node:fs';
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
