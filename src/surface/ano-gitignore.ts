import { closeSync, constants, lstatSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Written once when `.ano/` is first created: ignores rebuildable caches and
 * transient runtime files while keeping the authoritative ledger and project
 * configuration trackable by Git.
 */
export const ANO_GITIGNORE_CONTENT = [
  '# Rebuildable ANO caches and transient runtime state.',
  '# Authoritative ledger/ and project config files are intentionally not ignored.',
  'cache/',
  'memory/probes/',
  'evolution/',
  '*.lock',
  '*.tmp',
  '',
].join('\n');

/**
 * Create `.ano/.gitignore` only when `.ano/` is created for the first time.
 * Uses `lstatSync`, exclusive `mkdirSync`, and `O_CREAT | O_EXCL | O_NOFOLLOW`
 * to close the check-to-write race and never follow symlinks or modify an
 * existing `.ano/` directory or `.ano/.gitignore` file.
 */
export function ensureAnoGitignore(root: string): boolean {
  const anoDir = join(root, '.ano');
  try {
    lstatSync(anoDir);
    // `.ano` already exists (directory, file, or symlink): never touch it.
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  try {
    mkdirSync(anoDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }

  try {
    const stat = lstatSync(anoDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  } catch {
    return false;
  }

  const gitignorePath = join(anoDir, '.gitignore');
  const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(gitignorePath, flags, 0o644);
    writeFileSync(fd, ANO_GITIGNORE_CONTENT, 'utf8');
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ELOOP') return false;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
