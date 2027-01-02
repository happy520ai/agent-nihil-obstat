import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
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
 * Never modifies an existing `.ano/.gitignore` and never writes into a
 * pre-existing `.ano/` directory.
 */
export function ensureAnoGitignore(root: string): boolean {
  const anoDir = join(root, '.ano');
  const gitignorePath = join(anoDir, '.gitignore');
  if (existsSync(anoDir) || existsSync(gitignorePath)) return false;
  mkdirSync(anoDir, { recursive: true });
  try {
    writeFileSync(gitignorePath, ANO_GITIGNORE_CONTENT, { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}
