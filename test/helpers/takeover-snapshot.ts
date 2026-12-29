import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Exact tree digest for the real workspace takeover artifacts around an isolated fixture test. */
export async function snapshotTakeoverArtifacts(root: string): Promise<string | null> {
  const base = join(root, '.ano', 'takeover');
  if (!existsSync(base)) return null;
  const entries: Array<{ path: string; kind: string; sha256?: string; bytes?: number }> = [];
  const walk = async (directory: string, prefix: string): Promise<void> => {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name))) {
      const absolute = join(directory, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        entries.push({ path: relative, kind: 'directory' });
        await walk(absolute, relative);
      } else if (entry.isFile()) {
        const bytes = await readFile(absolute);
        entries.push({ path: relative, kind: 'file', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
      } else if (entry.isSymbolicLink()) {
        entries.push({ path: relative, kind: 'symlink' });
      } else {
        const stat = await lstat(absolute);
        entries.push({ path: relative, kind: `other:${stat.mode}` });
      }
    }
  };
  await walk(base, '');
  return JSON.stringify(entries);
}
