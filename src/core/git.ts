import { execFile } from 'node:child_process';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { assertProjectPath } from './paths.ts';

const executeFile = promisify(execFile);

const GIT_EXECUTABLE_NAME = process.platform === 'win32' ? 'git.exe' : 'git';
const DEV_NULL_PATH = process.platform === 'win32' ? 'NUL' : '/dev/null';
const FALLBACK_GIT_PATHS = process.platform === 'win32'
  ? ['C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Program Files\\Git\\bin\\git.exe']
  : ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];

/**
 * POSIX ERE pattern (compatible with `git config --get-regexp`, no JS `(?:...)`
 * non-capturing groups) matching config keys that can execute arbitrary
 * commands during otherwise read-only git operations (`status`, `log -p`,
 * `diff`, `rev-parse`). CLI `-c <key>=` overrides every lower config layer.
 */
export const DANGEROUS_REPO_CONFIG_PATTERN =
  '^(filter\\..+\\.(clean|smudge|process)|diff(\\..+)?\\.(textconv|command|external)|merge\\..+\\.driver|credential(\\..+)?\\.helper)$';

const STATIC_READONLY_GIT_CONFIG_ARGS: readonly string[] = [
  '-c', 'core.fsmonitor=false',
  '-c', `core.hooksPath=${DEV_NULL_PATH}`,
  '-c', 'diff.external=',
  '-c', 'core.sshCommand=false',
  '-c', 'protocol.ext.allow=never',
  '-c', 'protocol.allow=never',
  '-c', 'credential.helper=',
  '-c', 'core.pager=cat',
];

function canonicalOrResolved(target: string): string {
  try {
    return realpathSync(resolve(target));
  } catch {
    return resolve(target);
  }
}

function isInsideOrSame(root: string, candidate: string): boolean {
  const rel = relative(canonicalOrResolved(root), canonicalOrResolved(candidate));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isExecutableRegularFile(filePath: string): boolean {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return false;
    if (process.platform === 'win32') return true;
    return (info.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * Resolve an absolute, trusted system `git` binary outside `repoRoot`.
 * Prevents Windows `CreateProcess` / PATH `.` hijacking by a malicious
 * repository dropping a local `git.exe` or `git` executable in its worktree.
 */
export function resolveSystemGitExecutable(repoRoot?: string): string {
  const pathValue = process.env.PATH ?? process.env.Path ?? '';
  const candidates: string[] = [];
  for (const rawEntry of pathValue.split(delimiter)) {
    const entry = rawEntry.trim().replace(/^"(.*)"$/u, '$1');
    if (!entry || entry === '.' || !isAbsolute(entry)) continue;
    if (repoRoot !== undefined && isInsideOrSame(repoRoot, entry)) continue;
    candidates.push(join(entry, GIT_EXECUTABLE_NAME));
  }
  candidates.push(...FALLBACK_GIT_PATHS);

  for (const candidate of candidates) {
    if (!isExecutableRegularFile(candidate)) continue;
    const resolved = canonicalOrResolved(candidate);
    if (repoRoot !== undefined && isInsideOrSame(repoRoot, resolved)) continue;
    // Reject dangling or directory symlinks; legitimate system wrapper symlinks
    // (e.g. Homebrew `/opt/homebrew/bin/git` -> Cellar) are allowed once their
    // canonical target is verified outside `repoRoot`.
    try {
      lstatSync(resolved);
    } catch {
      continue;
    }
    return resolved;
  }
  throw new Error('Could not resolve a trusted system git executable outside the repository');
}

export function hardenedGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
  };
}

/**
 * Inspect repository-accessible config keys that can run arbitrary commands
 * (`filter.*.clean/smudge/process`, `diff.*.textconv/command`, `merge.*.driver`,
 * `credential*.helper`) using pure `git config` (which never invokes filters or
 * hooks) and return `-c <key>=` overrides that neutralize every one of them.
 *
 * Fail-closed contract: exit code 0 with empty stderr parses keys, exit code 1
 * with empty stderr means zero matching keys, and any other exit code (such as
 * exit 6 invalid regex), signal, or non-empty stderr (on exit 0 or non-zero)
 * throws.
 */
export async function collectDangerousConfigOverrides(
  root: string,
  options: {
    readonly gitExecutable?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly pattern?: string;
    readonly execImpl?: (
      file: string,
      args: readonly string[],
      execOptions: { cwd: string; encoding: 'utf8'; maxBuffer: number; windowsHide: boolean; env: NodeJS.ProcessEnv },
    ) => Promise<{ stdout: string; stderr: string }>;
  } = {},
): Promise<string[]> {
  const resolvedRoot = resolve(root);
  const gitExecutable = options.gitExecutable ?? resolveSystemGitExecutable(resolvedRoot);
  const env = options.env ?? hardenedGitEnv(process.env);
  const pattern = options.pattern ?? DANGEROUS_REPO_CONFIG_PATTERN;
  const runExec = options.execImpl ?? ((file, args, execOptions) => executeFile(file, args, execOptions));

  let stdout = '';
  try {
    const result = await runExec(
      gitExecutable,
      [
        '--no-replace-objects',
        '-c', 'core.fsmonitor=false',
        '-C', resolvedRoot,
        'config',
        '--null',
        '--name-only',
        '--get-regexp',
        pattern,
      ],
      {
        cwd: dirname(gitExecutable),
        encoding: 'utf8',
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        env,
      },
    );
    const stderr = typeof result.stderr === 'string' ? result.stderr.trim() : '';
    if (stderr.length > 0) {
      throw new Error(`Failed to inspect git config for dangerous executable keys (exit 0 with non-empty stderr): ${stderr}`);
    }
    stdout = result.stdout;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Failed to inspect git config')) {
      throw error;
    }
    const err = error as { code?: number | string; signal?: string | null; stderr?: string; message?: string };
    const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : '';
    // `git config --get-regexp` exits 1 with empty stderr when no keys match.
    if (err.code === 1 && !err.signal && stderr.length === 0) {
      return [];
    }
    throw new Error(
      `Failed to inspect git config for dangerous executable keys (code=${String(err.code)}, signal=${String(err.signal ?? null)}): ${stderr || err.message || String(error)}`,
    );
  }

  const seen = new Set<string>();
  const overrides: string[] = [];
  for (const token of stdout.split('\0')) {
    const key = token.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    overrides.push('-c', `${key}=`);
  }
  return overrides;
}

export interface ReadOnlyGitOptions {
  readonly maxBuffer?: number;
}

/**
 * Execute a read-only `git` command with absolute system binary resolution and
 * full neutralization of repository-controlled executable hooks/filters.
 */
export async function execReadOnlyGit(
  root: string,
  args: readonly string[],
  options: ReadOnlyGitOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  const resolvedRoot = resolve(root);
  const gitExecutable = resolveSystemGitExecutable(resolvedRoot);
  const env = hardenedGitEnv(process.env);
  const dynamicOverrides = await collectDangerousConfigOverrides(resolvedRoot, { gitExecutable, env });
  const result = await executeFile(
    gitExecutable,
    [
      '--no-replace-objects',
      ...STATIC_READONLY_GIT_CONFIG_ARGS,
      ...dynamicOverrides,
      '-C', resolvedRoot,
      ...args,
    ],
    {
      cwd: dirname(gitExecutable),
      encoding: 'utf8',
      maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
      windowsHide: true,
      env,
    },
  );
  return { stdout: result.stdout, stderr: result.stderr };
}

/** Buffer-returning variant of `execReadOnlyGit` for NUL-delimited raw paths (`-z`). */
export async function execReadOnlyGitBuffer(
  root: string,
  args: readonly string[],
  options: ReadOnlyGitOptions = {},
): Promise<{ stdout: Buffer; stderr: Buffer }> {
  const resolvedRoot = resolve(root);
  const gitExecutable = resolveSystemGitExecutable(resolvedRoot);
  const env = hardenedGitEnv(process.env);
  const dynamicOverrides = await collectDangerousConfigOverrides(resolvedRoot, { gitExecutable, env });
  const result = await executeFile(
    gitExecutable,
    [
      '--no-replace-objects',
      ...STATIC_READONLY_GIT_CONFIG_ARGS,
      ...dynamicOverrides,
      '-C', resolvedRoot,
      ...args,
    ],
    {
      cwd: dirname(gitExecutable),
      encoding: 'buffer',
      maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
      windowsHide: true,
      env,
    },
  );
  return { stdout: result.stdout, stderr: result.stderr };
}

export async function gitTouchedFiles(root: string): Promise<string[]> {
  const result = await execReadOnlyGitBuffer(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    maxBuffer: 16 * 1024 * 1024,
  });
  const bytes = result.stdout;
  const entries: Buffer[] = [];
  let start = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 0) {
      entries.push(bytes.subarray(start, index));
      start = index + 1;
    }
  }
  const touched = new Set<string>();
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!.toString('utf8');
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const path = entry.slice(3);
    if (code.startsWith('R') || code.startsWith('C')) index += 1;
    const normalized = path.replaceAll('\\', '/');
    assertProjectPath(normalized);
    if (!normalized.startsWith('.ano/') && !normalized.startsWith('.pm/') && !normalized.startsWith('node_modules/') && !normalized.startsWith('dist/')) touched.add(normalized);
  }
  return [...touched].sort();
}

export function normalizeTouched(root: string, files: Iterable<string>): string[] {
  const result = new Set<string>();
  for (const file of files) {
    const path = file.includes(':') || file.startsWith('/') || file.startsWith('\\') ? resolve(root, file) : resolve(root, file);
    const relativePath = path.slice(resolve(root).length).replaceAll('\\', '/').replace(/^\//, '');
    assertProjectPath(relativePath);
    result.add(relativePath);
  }
  return [...result].sort();
}
