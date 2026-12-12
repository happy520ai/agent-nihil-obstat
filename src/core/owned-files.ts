import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';

/**
 * A file a task claims to own, with the content hash it had at claim time.
 */
export interface OwnedFileClaim {
  readonly path: string;
  readonly sha256: string;
}

/**
 * Resolved ownership of a task's own file set.
 *
 * `owned` are the claimed files whose bytes still match the claim; `changed`,
 * `missing` and `outside` are the claims that no longer hold, and each of them
 * blocks completion.
 */
export interface CoreOwnershipResolution {
  owned: string[];
  changed: string[];
  missing: string[];
  outside: string[];
}

async function safeRealpath(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

/**
 * Resolves a task's owned-file claim against the current work tree.
 *
 * A claim is only honored while the file still has the bytes it was claimed
 * with: a rewritten or deleted file is no longer owned. Paths that escape the
 * project root are refused outright. Nothing here widens the blast radius —
 * it only decides which of the claimed files still count as this task's.
 */
export async function resolveOwnedFiles(root: string, claims: readonly OwnedFileClaim[]): Promise<CoreOwnershipResolution> {
  const owned: string[] = [];
  const changed: string[] = [];
  const missing: string[] = [];
  const outside: string[] = [];
  // Case-insensitive filesystems spell paths canonically on disk; realpath the
  // root once so every normalized claim is computed against the same base.
  const canonicalRoot = (await safeRealpath(resolve(root))) ?? resolve(root);
  for (const claim of claims) {
    // Absolute claims are refused outright. A relative claim can still escape
    // the root lexically (`..` segments) or land on another drive on Windows,
    // where `relative` answers with an absolute path instead of a `../` prefix.
    if (isAbsolute(claim.path)) {
      outside.push(claim.path);
      continue;
    }
    const absolute = resolve(root, claim.path);
    const lexical = relative(root, absolute).replaceAll('\\', '/');
    if (!lexical || lexical === '..' || lexical.startsWith('../') || isAbsolute(lexical)) {
      outside.push(claim.path);
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = await readFile(absolute);
    } catch {
      missing.push(claim.path);
      continue;
    }
    // The file exists: record it under its on-disk spelling so the claim
    // matches the normalized paths the graph and blast radius use. A claim
    // that is a link escaping the root resolves outside it and is refused.
    const canonicalAbsolute = (await safeRealpath(absolute)) ?? absolute;
    const relativePath = relative(canonicalRoot, canonicalAbsolute).replaceAll('\\', '/');
    if (!relativePath || relativePath === '..' || relativePath.startsWith('../') || isAbsolute(relativePath)) {
      outside.push(claim.path);
      continue;
    }
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual === claim.sha256) owned.push(relativePath);
    else changed.push(relativePath);
  }
  return {
    owned: owned.sort(),
    changed: changed.sort(),
    missing: missing.sort(),
    outside: outside.sort(),
  };
}
