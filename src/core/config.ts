import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { syncDirectories, writeFileAtomically } from './durable.ts';
import { withFileLock } from './lock.ts';
import { ulid } from './ulid.ts';

export type AnoProfile = 'personal' | 'full';
export interface AnoConfig {
  readonly profile: AnoProfile;
  /**
   * Optional stable project identifier persisted in `.ano/config.toml`.
   * Recognizes the same project across directory moves (`mv`) and cross-host
   * replicas of the same project (used by S5 multi-node replication). If a
   * project is forked into an independent copy (e.g. `cp -r`), assign a fresh
   * `project_id` before joining multi-node sync. Always `null` on legacy
   * projects without this key; never auto-written on reads. Local takeover
   * authorization remains strictly bound to the local filesystem path.
   */
  readonly project_id: string | null;
  readonly hooks: {
    readonly mode: 'advisory' | 'strict';
    readonly exempt: readonly string[];
    readonly prompt_hint: string | null;
  };
  readonly python: {
    readonly interpreter: string | null;
    readonly roots: readonly string[];
  };
  readonly path: string;
  readonly exists: boolean;
  readonly warnings: readonly string[];
}

/**
 * Stable identity descriptor for a project checkout (S2 Item 5 -> S5 contract).
 *
 * - `source === 'configured'` means `.ano/config.toml` declares a unique valid
 *   `project_id`, so two checkouts at different local paths or on different
 *   hosts match when their `projectId` values are identical.
 * - `source === 'legacy-path-only'` means `.ano/config.toml` is absent or omits
 *   `project_id` (or has an invalid/duplicate entry); legacy projects keep
 *   their existing path-only behaviour and are never automatically rewritten.
 * - `localRoot` is always the resolved local path of this checkout; takeover
 *   authorization stays bound to `localRoot` regardless of `projectId`.
 */
export interface ProjectIdentity {
  readonly projectId: string | null;
  readonly source: 'configured' | 'legacy-path-only';
  readonly localRoot: string;
  readonly configPath: string;
  readonly configExists: boolean;
  readonly warnings: readonly string[];
}

export type ProjectIdentityErrorCode =
  | 'PROJECT_IDENTITY_INVALID'
  | 'PROJECT_IDENTITY_DUPLICATE'
  | 'PROJECT_IDENTITY_MISSING'
  | 'PROJECT_IDENTITY_MISMATCH'
  | 'PROJECT_IDENTITY_IMMUTABLE'
  | 'PROJECT_IDENTITY_SYMLINK';

export class ProjectIdentityError extends Error {
  readonly code: ProjectIdentityErrorCode;
  constructor(code: ProjectIdentityErrorCode, message: string) {
    super(message);
    this.name = 'ProjectIdentityError';
    this.code = code;
  }
}

/** Path-safe, URL-safe, case-preserving identifier: 8–128 chars, no `..`. */
export const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/u;

export function isValidProjectId(value: unknown): value is string {
  return typeof value === 'string' && PROJECT_ID_PATTERN.test(value) && !value.includes('..');
}

/** Generate a new globally unique, path-safe project identifier (`proj_<ulid>`). */
export function generateProjectId(nowMs = Date.now()): string {
  return `proj_${ulid(nowMs, randomBytes(10)).toLowerCase()}`;
}

const DEFAULT_CONFIG: Omit<AnoConfig, 'path' | 'exists' | 'warnings'> = {
  profile: 'full',
  project_id: null,
  hooks: { mode: 'advisory', exempt: [], prompt_hint: null },
  python: { interpreter: null, roots: [] },
};

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined;
}

function stringValue(raw: string): string | null {
  const match = /^"((?:[^"\\]|\\["\\])*)"\s*(?:#.*)?$/u.exec(raw.trim());
  if (!match) return null;
  try { return JSON.parse(`"${match[1]}"`) as string; } catch { return null; }
}

function pythonStringValue(raw: string): string | null {
  const literal = /^'([^'\r\n]*)'\s*(?:#.*)?$/u.exec(raw.trim());
  if (literal) return literal[1]!;
  const basic = /^"((?:[^"\\\r\n]|\\(?:["\\btnfr]|u[\da-fA-F]{4}|U[\da-fA-F]{8}))*)"\s*(?:#.*)?$/u.exec(raw.trim());
  if (!basic) return null;
  try {
    const value = basic[1]!.replace(/\\U([\da-fA-F]{8})/gu, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)));
    return JSON.parse(`"${value}"`) as string;
  } catch { return null; }
}

function pythonStringArray(raw: string): string[] | null {
  const values: string[] = [];
  let remaining = raw.trim();
  if (!remaining.startsWith('[')) return null;
  remaining = remaining.slice(1).trimStart();
  while (!remaining.startsWith(']')) {
    const match = /^(?:'[^'\r\n]*'|"(?:[^"\\\r\n]|\\.)*")/u.exec(remaining);
    if (!match) return null;
    const value = pythonStringValue(match[0]);
    if (value === null) return null;
    values.push(value);
    remaining = remaining.slice(match[0].length).trimStart();
    if (remaining.startsWith(']')) break;
    if (!remaining.startsWith(',')) return null;
    remaining = remaining.slice(1).trimStart();
  }
  return /^\]\s*(?:#.*)?$/u.test(remaining) ? values : null;
}

type ProjectIdParseStatus = 'missing' | 'valid' | 'invalid' | 'duplicate';

interface ParsedConfigInternal {
  readonly config: AnoConfig;
  readonly projectIdStatus: ProjectIdParseStatus;
  readonly projectIdLines: readonly number[];
}

function parseConfigText(root: string, path: string, text: string): ParsedConfigInternal {
  let profile: AnoProfile = 'full';
  let mode: 'advisory' | 'strict' = 'advisory';
  let exempt: string[] = [];
  let promptHint: string | null = null;
  let interpreter: string | null = null;
  let roots: string[] = [];
  let section = '';
  const warnings: string[] = [];
  const projectIdEntries: Array<{ line: number; value: string | null; valid: boolean }> = [];
  const knownRoot = new Set(['profile', 'project_id']);
  const knownHooks = new Set(['mode', 'exempt', 'prompt_hint']);
  const knownPython = new Set(['interpreter', 'roots']);

  for (const [index, line] of text.split(/\r?\n/u).entries()) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const sectionMatch = /^\[([^\]]+)\]\s*(?:#.*)?$/u.exec(trimmed);
    if (sectionMatch) {
      section = sectionMatch[1]!.trim();
      if (section !== 'hooks' && section !== 'python') warnings.push(`line ${index + 1}: unknown section [${section}]`);
      continue;
    }
    const assignment = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/u.exec(trimmed);
    if (!assignment) { warnings.push(`line ${index + 1}: ignored malformed entry`); continue; }
    const [, key = '', raw = ''] = assignment;
    if (section === '' && key === 'profile') {
      const parsed = stringValue(raw);
      if (parsed === 'personal' || parsed === 'full') profile = parsed;
      else warnings.push(`line ${index + 1}: profile must be "personal" or "full"`);
    } else if (section === '' && key === 'project_id') {
      const parsed = stringValue(raw);
      const valid = parsed !== null && isValidProjectId(parsed);
      projectIdEntries.push({ line: index + 1, value: valid ? parsed : null, valid });
      if (!valid) {
        warnings.push(`line ${index + 1}: project_id must be an 8-128 character identifier ([A-Za-z0-9._-], no "..")`);
      }
    } else if (section === 'hooks' && key === 'mode') {
      const parsed = stringValue(raw);
      if (parsed === 'advisory' || parsed === 'strict') mode = parsed;
      else warnings.push(`line ${index + 1}: hooks.mode must be "advisory" or "strict"`);
    } else if (section === 'hooks' && key === 'prompt_hint') {
      promptHint = stringValue(raw);
      if (promptHint === null) warnings.push(`line ${index + 1}: hooks.prompt_hint must be a quoted string`);
    } else if (section === 'hooks' && key === 'exempt') {
      const parsed = /^\[(.*)\]\s*(?:#.*)?$/u.exec(raw.trim());
      if (!parsed) warnings.push(`line ${index + 1}: hooks.exempt must be a string array`);
      else {
        const values: string[] = [];
        let valid = true;
        for (const item of parsed[1]!.split(',').map((entry) => entry.trim()).filter(Boolean)) {
          const value = stringValue(item);
          if (value === null) { valid = false; break; }
          values.push(value);
        }
        if (valid) exempt = values;
        else warnings.push(`line ${index + 1}: hooks.exempt contains a non-string value`);
      }
    } else if (section === 'python' && key === 'interpreter') {
      const parsed = pythonStringValue(raw);
      if (parsed && isAbsolute(parsed) && !/[\x00-\x1f\x7f]/u.test(parsed)) interpreter = parsed;
      else {
        interpreter = null;
        warnings.push(`line ${index + 1}: python.interpreter must be an absolute path`);
      }
    } else if (section === 'python' && key === 'roots') {
      const parsed = pythonStringArray(raw);
      if (parsed && parsed.every((entry) => {
        if (!entry || /[\x00-\x1f\x7f]/u.test(entry)) return false;
        const rel = relative(resolve(root), resolve(root, entry));
        return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\');
      })) roots = [...new Set(parsed)];
      else {
        roots = [];
        warnings.push(`line ${index + 1}: python.roots must be a string array of project-local paths`);
      }
    } else if ((section === '' && !knownRoot.has(key)) || (section === 'hooks' && !knownHooks.has(key)) || (section === 'python' && !knownPython.has(key))) {
      warnings.push(`line ${index + 1}: unknown key ${section ? `${section}.` : ''}${key}`);
    }
  }

  let projectId: string | null = null;
  let projectIdStatus: ProjectIdParseStatus = 'missing';
  if (projectIdEntries.length > 1) {
    projectIdStatus = 'duplicate';
    warnings.push(`lines ${projectIdEntries.map((entry) => entry.line).join(', ')}: duplicate project_id entries`);
  } else if (projectIdEntries.length === 1) {
    const only = projectIdEntries[0]!;
    if (only.valid && only.value !== null) {
      projectId = only.value;
      projectIdStatus = 'valid';
    } else {
      projectIdStatus = 'invalid';
    }
  }

  return {
    config: {
      profile,
      project_id: projectId,
      hooks: { mode, exempt, prompt_hint: promptHint },
      python: { interpreter, roots },
      path,
      exists: true,
      warnings,
    },
    projectIdStatus,
    projectIdLines: projectIdEntries.map((entry) => entry.line),
  };
}

/**
 * Strict config text reader used by mutating paths (`writeDefaultConfig`,
 * `assignProjectId`): returns `null` ONLY on `ENOENT`; every other OS error
 * (`EIO`, `EACCES`, `EPERM`, etc.) propagates so transient read failures can
 * never cause an existing config to be overwritten with defaults (B1).
 */
function readConfigTextStrict(configPath: string): string | null {
  try {
    return readFileSync(configPath, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Strict config reader: returns defaults with `exists: false` ONLY when
 * `.ano/config.toml` does not exist (`ENOENT`); propagates I/O or permission
 * errors directly.
 */
export function readConfigStrict(root: string): AnoConfig {
  const path = join(root, '.ano', 'config.toml');
  const text = readConfigTextStrict(path);
  if (text === null) {
    return { ...DEFAULT_CONFIG, hooks: { ...DEFAULT_CONFIG.hooks }, python: { interpreter: null, roots: [] }, path, exists: false, warnings: [] };
  }
  return parseConfigText(root, path, text).config;
}

/** Deliberately small TOML reader: only documented profile, project_id, hooks and Python keys are interpreted. */
export function readConfig(root: string): AnoConfig {
  const path = join(root, '.ano', 'config.toml');
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch { return { ...DEFAULT_CONFIG, hooks: { ...DEFAULT_CONFIG.hooks }, python: { interpreter: null, roots: [] }, path, exists: false, warnings: [] }; }
  return parseConfigText(root, path, text).config;
}

/**
 * Resolve a project checkout's identity strictly read-only. Never writes or
 * mutates `.ano/config.toml`; legacy projects without `project_id` stay
 * `source: 'legacy-path-only'`.
 */
export function resolveProjectIdentity(root: string): ProjectIdentity {
  const localRoot = resolve(root);
  const config = readConfig(localRoot);
  return {
    projectId: config.project_id,
    source: config.project_id !== null ? 'configured' : 'legacy-path-only',
    localRoot,
    configPath: config.path,
    configExists: config.exists,
    warnings: config.warnings,
  };
}

/**
 * Determine whether two checkouts (possibly moved or on different machines)
 * represent the same project.
 *
 * - When both declare a valid unique `project_id`, identity is determined
 *   solely by `left.projectId === right.projectId`.
 * - When either checkout lacks `project_id`, legacy path-only behaviour holds:
 *   only two legacy checkouts at the exact same `localRoot` match.
 */
export function sameProjectIdentity(left: ProjectIdentity, right: ProjectIdentity): boolean {
  if (left.projectId !== null && right.projectId !== null) {
    return left.projectId === right.projectId;
  }
  return left.projectId === null && right.projectId === null && left.localRoot === right.localRoot;
}

/**
 * Fail-closed guard for S5 multi-node Raft/cluster handshakes: verifies that
 * `root` declares a valid unique `project_id` matching `expectedProjectId`.
 * Refuses legacy checkouts without `project_id` and mismatched projects.
 */
export function assertProjectIdentityMatch(expectedProjectId: string, root: string): ProjectIdentity {
  if (!isValidProjectId(expectedProjectId)) {
    throw new ProjectIdentityError('PROJECT_IDENTITY_INVALID', `Invalid expected project_id: ${expectedProjectId}`);
  }
  const identity = resolveProjectIdentity(root);
  if (identity.projectId === null) {
    throw new ProjectIdentityError(
      'PROJECT_IDENTITY_MISSING',
      `Project at ${identity.localRoot} has no valid unique project_id in .ano/config.toml; assign one explicitly before multi-node sync`,
    );
  }
  if (identity.projectId !== expectedProjectId) {
    throw new ProjectIdentityError(
      'PROJECT_IDENTITY_MISMATCH',
      `Project identity mismatch at ${identity.localRoot}: expected ${expectedProjectId}, found ${identity.projectId}`,
    );
  }
  return identity;
}

export function defaultConfigText(options: { readonly projectId?: string } = {}): string {
  const prefix = options.projectId !== undefined
    ? (() => {
      if (!isValidProjectId(options.projectId)) {
        throw new ProjectIdentityError('PROJECT_IDENTITY_INVALID', `Invalid project_id: ${options.projectId}`);
      }
      return `project_id = ${JSON.stringify(options.projectId)}\n`;
    })()
    : '';
  return `# ANO personal defaults; existing projects without this file remain full.\n${prefix}profile = "personal"\n\n[hooks]\nmode = "advisory"\nexempt = []\n# prompt_hint = "先读取 ANO brief，再继续上次任务。"\n`;
}

function assertNotSymlinkIfExists(targetPath: string): void {
  try {
    if (lstatSync(targetPath).isSymbolicLink()) {
      throw new ProjectIdentityError('PROJECT_IDENTITY_SYMLINK', `Refusing to follow symbolic link: ${targetPath}`);
    }
  } catch (error) {
    if (error instanceof ProjectIdentityError) throw error;
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}

function configLockPath(root: string): string {
  return join(resolve(root), '.ano', '.config.lock');
}

/**
 * Create defaults once under the shared config lock. Existing configuration is
 * never overwritten; read errors other than ENOENT propagate directly, and
 * directory sync runs outside the ENOENT branch so sync errors never overwrite
 * an existing configuration.
 */
export async function writeDefaultConfig(
  root: string,
  options: { readonly projectId?: string } = {},
): Promise<{ path: string; written: boolean }> {
  const resolvedRoot = resolve(root);
  const anoDir = join(resolvedRoot, '.ano');
  const path = join(anoDir, 'config.toml');
  assertNotSymlinkIfExists(anoDir);
  assertNotSymlinkIfExists(path);
  return withFileLock(configLockPath(resolvedRoot), async () => {
    assertNotSymlinkIfExists(anoDir);
    assertNotSymlinkIfExists(path);
    const existingText = readConfigTextStrict(path);
    if (existingText !== null) {
      // Sync outside the ENOENT check so a sync error propagates and never
      // falls through to overwrite an existing user configuration.
      syncDirectories(dirname(path), resolvedRoot);
      return { path, written: false };
    }
    writeFileAtomically(path, Buffer.from(defaultConfigText(options), 'utf8'));
    syncDirectories(dirname(path), resolvedRoot);
    return { path, written: true };
  });
}

/**
 * Explicitly assign a `project_id` in `.ano/config.toml` (opt-in; legacy
 * projects are never auto-rewritten unless this is called explicitly).
 *
 * - Shares `.ano/cache/.config.lock`, strict `ENOENT`-only read semantics, and
 *   `writeFileAtomically` + `syncDirectories` with `writeDefaultConfig` (B1/I1).
 * - Refuses symlinked `.ano` or `.ano/config.toml`.
 * - Rejects configs containing an invalid (`PROJECT_IDENTITY_INVALID`) or
 *   duplicate (`PROJECT_IDENTITY_DUPLICATE`) `project_id` entry instead of
 *   prepending another line (B2).
 * - Once assigned, `project_id` is immutable: calling again without a different
 *   ID returns `{ created: false }`; supplying a different ID fails closed with
 *   `PROJECT_IDENTITY_IMMUTABLE`.
 * - Asserts the serialized config re-parses cleanly to the unique expected ID
 *   before atomically replacing `.ano/config.toml`.
 */
export async function assignProjectId(
  root: string,
  options: { readonly projectId?: string; readonly now?: () => number } = {},
): Promise<{ readonly projectId: string; readonly created: boolean; readonly path: string }> {
  const resolvedRoot = resolve(root);
  const anoDir = join(resolvedRoot, '.ano');
  const configPath = join(anoDir, 'config.toml');
  assertNotSymlinkIfExists(anoDir);
  assertNotSymlinkIfExists(configPath);
  if (options.projectId !== undefined && !isValidProjectId(options.projectId)) {
    throw new ProjectIdentityError('PROJECT_IDENTITY_INVALID', `Invalid project_id: ${options.projectId}`);
  }
  return withFileLock(configLockPath(resolvedRoot), async () => {
    assertNotSymlinkIfExists(anoDir);
    assertNotSymlinkIfExists(configPath);
    const existingText = readConfigTextStrict(configPath);
    if (existingText !== null) {
      const parsed = parseConfigText(resolvedRoot, configPath, existingText);
      if (parsed.projectIdStatus === 'invalid') {
        throw new ProjectIdentityError(
          'PROJECT_IDENTITY_INVALID',
          `Existing ${configPath} contains an invalid project_id on line ${parsed.projectIdLines[0]}; fix or remove that line manually before assigning a project_id`,
        );
      }
      if (parsed.projectIdStatus === 'duplicate') {
        throw new ProjectIdentityError(
          'PROJECT_IDENTITY_DUPLICATE',
          `Existing ${configPath} contains duplicate project_id entries on lines ${parsed.projectIdLines.join(', ')}; remove duplicates manually so a single project_id remains`,
        );
      }
      if (parsed.projectIdStatus === 'valid' && parsed.config.project_id !== null) {
        if (options.projectId !== undefined && options.projectId !== parsed.config.project_id) {
          throw new ProjectIdentityError(
            'PROJECT_IDENTITY_IMMUTABLE',
            `Cannot overwrite existing project_id "${parsed.config.project_id}" with "${options.projectId}"`,
          );
        }
        syncDirectories(dirname(configPath), resolvedRoot);
        return { projectId: parsed.config.project_id, created: false, path: configPath };
      }
    }

    const nextId = options.projectId ?? generateProjectId((options.now ?? Date.now)());
    const nextText = existingText === null
      ? defaultConfigText({ projectId: nextId })
      : `project_id = ${JSON.stringify(nextId)}\n${existingText}`;

    // Verify before committing that the resulting config uniquely resolves to nextId (B2).
    const verified = parseConfigText(resolvedRoot, configPath, nextText);
    if (verified.projectIdStatus !== 'valid' || verified.config.project_id !== nextId) {
      throw new ProjectIdentityError(
        'PROJECT_IDENTITY_INVALID',
        `Post-edit verification failed for ${configPath}: expected unique project_id "${nextId}", got status=${verified.projectIdStatus}`,
      );
    }

    writeFileAtomically(configPath, Buffer.from(nextText, 'utf8'));
    syncDirectories(dirname(configPath), resolvedRoot);
    return { projectId: nextId, created: true, path: configPath };
  });
}
