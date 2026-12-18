/**
 * T-267 / M40-02: read-only host capability scanner.
 *
 * Discovers MCP server configurations, SKILL.md skill packages, plugin
 * manifests and tool capability assets under explicitly supplied roots and
 * produces a deterministic, redacted snapshot with SHA-256 fingerprints.
 *
 * Safety contract (all enforced here, none delegated to callers):
 *   - strictly read-only: only lstat/readFile/readdir; no spawn, no writes;
 *   - symlinks are never followed: every file and directory is lstat-checked
 *     and symlinks are skipped and reported as limitations;
 *   - nothing outside the explicit roots is ever read: walking is confined by
 *     join() under a canonicalized root, and symlink skipping keeps escapes
 *     impossible;
 *   - configuration is summarized through a fixed allow-list: credential
 *     containers (env, headers, auth, ...) collapse to their sorted key
 *     names, so no credential, environment value or token value is ever
 *     copied into the snapshot;
 *   - unknown configuration is never guessed as active: unrecognized entries
 *     carry status `unknown` and can never be reported active.
 *
 * Determinism: entries and limitations are sorted and the snapshot digest is
 * SHA-256 over canonical JSON of {roots, entries, limitations}; no clock,
 * randomness or absolute timestamps participate, so repeated scans of the
 * same roots produce byte-identical output.
 */

import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { canonicalJson } from '../core/canonical.ts';
import { validateCapabilityAsset, type ToolCapabilityAsset } from './asset-contract.ts';

export const HOST_SCANNER_SCHEMA = 'ano.host-scanner/1' as const;

export type HostAssetKind = 'mcp' | 'skill' | 'plugin' | 'tool';
export type HostAssetStatus = 'active' | 'inactive' | 'unknown' | 'invalid';

export interface HostAssetEntry {
  readonly kind: HostAssetKind;
  readonly id: string;
  readonly version: string | null;
  /** Root-relative POSIX path of the discovered file. */
  readonly source: string;
  /** SHA-256 over the canonical JSON of this entry's summary payload. */
  readonly digest: string;
  readonly status: HostAssetStatus;
  /** Redacted, allow-listed view only; never raw configuration. */
  readonly summary: Record<string, unknown>;
}

export interface HostCapabilitySnapshot {
  readonly schema: typeof HOST_SCANNER_SCHEMA;
  readonly roots: readonly string[];
  readonly entries: readonly HostAssetEntry[];
  readonly limitations: readonly string[];
  readonly snapshot_digest: string;
}

export interface HostScannerOptions {
  /** Maximum directory depth below each root (default 6). */
  readonly maxDepth?: number;
  /** Maximum files inspected per root (default 1000). */
  readonly maxFiles?: number;
}

export type HostScannerErrorCode =
  | 'HOST_ROOT_NOT_FOUND'
  | 'HOST_ROOT_NOT_DIRECTORY'
  | 'HOST_ROOT_SYMLINK'
  | 'HOST_SCAN_LIMIT';

export class HostScannerError extends Error {
  readonly code: HostScannerErrorCode;

  constructor(code: HostScannerErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'HostScannerError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Redaction (fixed allow-list; mirrors the client doctor redaction policy)
// ---------------------------------------------------------------------------

/** Non-secret entry fields that are safe to copy verbatim. */
const SAFE_ENTRY_KEYS = ['command', 'args', 'url', 'transport', 'cwd', 'enabled', 'timeout'] as const;

/** Credential-bearing containers reported by key name only. */
const SECRET_CONTAINER_KEYS = [
  'env',
  'environment',
  'headers',
  'authentication',
  'auth',
  'credentials',
  'secrets',
  'tokens',
] as const;

/**
 * Redacted view of one configuration entry. Secret container values are never
 * copied; only their sorted key names are reported. Unknown keys are dropped
 * rather than guessed.
 */
export function redactHostConfigEntry(entry: unknown): Record<string, unknown> {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    const valueKind = entry === null ? 'null' : Array.isArray(entry) ? 'array' : typeof entry;
    return { valueKind, redacted: true };
  }
  const record = entry as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of SAFE_ENTRY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(record, key)) out[key] = record[key];
  }
  for (const key of SECRET_CONTAINER_KEYS) {
    const value = record[key];
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      out[`${key}Keys`] = Object.keys(value as Record<string, unknown>).sort();
    }
  }
  out['redacted'] = true;
  return out;
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function digestOf(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

function toPosix(path: string): string {
  return path.split(sep).join('/');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parse the minimal `key: value` frontmatter block of a SKILL.md file. */
function parseFrontmatter(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.replace(/^\uFEFF/u, '').split(/\r?\n/u);
  if (lines[0]?.trim() !== '---') return out;
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.trim() === '---') return out;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    let value = line.slice(colon + 1).trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith('\'') && value.endsWith('\'')))) {
      value = value.slice(1, -1);
    }
    if (key.length > 0) out[key] = value;
  }
  return out;
}

function stringField(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return null;
}

// ---------------------------------------------------------------------------
// Discovery: one root walk, no symlink following, no execution
// ---------------------------------------------------------------------------

interface DiscoveryContext {
  readonly root: string;
  readonly maxDepth: number;
  readonly maxFiles: number;
  readonly limitations: string[];
  readonly files: string[];
}

async function walkRoot(ctx: DiscoveryContext, directory: string, depth: number): Promise<void> {
  if (depth > ctx.maxDepth || ctx.files.length >= ctx.maxFiles) {
    if (ctx.files.length >= ctx.maxFiles) {
      ctx.limitations.push(`scan limit reached: ${toPosix(relative(ctx.root, directory))}`);
    }
    return;
  }
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (ctx.files.length >= ctx.maxFiles) {
      ctx.limitations.push('scan limit reached; later files were not inspected');
      return;
    }
    const absolute = join(directory, entry.name);
    let info;
    try {
      info = await lstat(absolute);
    } catch {
      continue;
    }
    // Symlinks are never followed, at any level.
    if (info.isSymbolicLink()) {
      ctx.limitations.push(`symlink skipped: ${toPosix(relative(ctx.root, absolute))}`);
      continue;
    }
    if (info.isDirectory()) {
      await walkRoot(ctx, absolute, depth + 1);
      continue;
    }
    if (info.isFile()) ctx.files.push(toPosix(relative(ctx.root, absolute)));
  }
}

async function canonicalRoot(root: string): Promise<string> {
  let info;
  try {
    info = await lstat(resolve(root));
  } catch {
    throw new HostScannerError('HOST_ROOT_NOT_FOUND', `root is unavailable: ${root}`);
  }
  if (info.isSymbolicLink()) throw new HostScannerError('HOST_ROOT_SYMLINK', `root is a symlink: ${root}`);
  if (!info.isDirectory()) throw new HostScannerError('HOST_ROOT_NOT_DIRECTORY', `root is not a directory: ${root}`);
  return resolve(root);
}

/** Collect regular files under one root; symlinks are skipped and reported. */
async function collectFiles(root: string, options: HostScannerOptions, limitations: string[]): Promise<string[]> {
  const maxDepth = options.maxDepth ?? 6;
  const maxFiles = options.maxFiles ?? 1000;
  const files: string[] = [];
  const ctx: DiscoveryContext = { root, maxDepth, maxFiles, limitations, files };
  await walkRoot(ctx, root, 0);
  return files.sort();
}

// ---------------------------------------------------------------------------
// Per-kind discovery (each returns entries plus per-file limitations)
// ---------------------------------------------------------------------------

const MCP_CONFIG_NAME = '.mcp.json';

async function discoverSkills(root: string, files: readonly string[], limitations: string[]): Promise<HostAssetEntry[]> {
  const entries: HostAssetEntry[] = [];
  for (const file of files) {
    if (file.split('/').pop() !== 'SKILL.md') continue;
    let text: string;
    try {
      text = await readFile(join(root, file), 'utf8');
    } catch (error) {
      limitations.push(`unreadable skill file: ${file}: ${(error as Error).message}`);
      continue;
    }
    const frontmatter = parseFrontmatter(text);
    const id = stringField(frontmatter, ['id']) ?? file.split('/').slice(0, -1).join('.');
    const name = stringField(frontmatter, ['name']) ?? id;
    const version = stringField(frontmatter, ['version']) ?? null;
    const summary: Record<string, unknown> = {
      id,
      name,
      ...(version === null ? {} : { version }),
      ...(frontmatter['description'] === undefined ? {} : { description: frontmatter['description'] }),
    };
    entries.push({
      kind: 'skill',
      id,
      version,
      source: file,
      digest: digestOf({ kind: 'skill', id, version, status: 'active', summary }),
      status: 'active',
      summary,
    });
  }
  return entries;
}

async function discoverMcpConfigs(root: string, files: readonly string[], limitations: string[]): Promise<HostAssetEntry[]> {
  const entries: HostAssetEntry[] = [];
  for (const file of files) {
    if (file.split('/').pop() !== MCP_CONFIG_NAME) continue;
    let document: unknown;
    try {
      document = JSON.parse(await readFile(join(root, file), 'utf8'));
    } catch (error) {
      limitations.push(`unparseable MCP config: ${file}: ${(error as Error).message}`);
      continue;
    }
    if (!isRecord(document) || !isRecord(document['mcpServers'])) {
      limitations.push(`MCP config without an mcpServers container is not guessed: ${file}`);
      continue;
    }
    for (const serverName of Object.keys(document['mcpServers']).sort()) {
      const raw = document['mcpServers'][serverName];
      const summary = redactHostConfigEntry(raw);
      const id = serverName;
      let status: HostAssetStatus;
      if (!isRecord(raw)) {
        status = 'unknown';
      } else if (raw['enabled'] === false) {
        status = 'inactive';
      } else if (typeof raw['command'] === 'string' || typeof raw['url'] === 'string') {
        status = 'active';
      } else {
        // Unknown shape: never guessed as active.
        status = 'unknown';
      }
      entries.push({
        kind: 'mcp',
        id,
        version: null,
        source: file,
        digest: digestOf({ kind: 'mcp', id, version: null, status, summary }),
        status,
        summary,
      });
    }
  }
  return entries;
}

async function discoverPlugins(root: string, files: readonly string[], limitations: string[]): Promise<HostAssetEntry[]> {
  const entries: HostAssetEntry[] = [];
  for (const file of files) {
    const name = file.split('/').pop() ?? '';
    const parentSegments = file.split('/').slice(0, -1);
    const underPlugins = parentSegments.some(segment => segment.toLowerCase() === 'plugins');
    if (!underPlugins || !['manifest.json', 'plugin.json'].includes(name)) continue;
    let document: unknown;
    try {
      document = JSON.parse(await readFile(join(root, file), 'utf8'));
    } catch (error) {
      limitations.push(`unparseable plugin manifest: ${file}: ${(error as Error).message}`);
      continue;
    }
    if (!isRecord(document)) {
      limitations.push(`plugin manifest is not an object: ${file}`);
      continue;
    }
    const id = stringField(document, ['id', 'name', 'plugin']) ?? file.split('/').slice(0, -1).join('.');
    const version = stringField(document, ['version']) ?? null;
    const summary: Record<string, unknown> = {
      id,
      ...(version === null ? {} : { version }),
      ...(document['description'] === undefined ? {} : { description: document['description'] }),
      ...(document['main'] === undefined ? {} : { main: document['main'] }),
      ...(document['enabled'] === undefined ? {} : { enabled: document['enabled'] }),
    };
    const status: HostAssetStatus = id.length > 0 && version !== null ? 'active' : 'unknown';
    entries.push({
      kind: 'plugin',
      id,
      version,
      source: file,
      digest: digestOf({ kind: 'plugin', id, version, status, summary }),
      status,
      summary,
    });
  }
  return entries;
}

async function discoverTools(root: string, files: readonly string[], limitations: string[]): Promise<HostAssetEntry[]> {
  const entries: HostAssetEntry[] = [];
  for (const file of files) {
    const segments = file.split('/');
    if (!(segments[0] === 'capabilities' && segments[1] === 'assets' && segments[2] === 'tool')) continue;
    if (!file.endsWith('.json')) continue;
    let document: unknown;
    try {
      document = JSON.parse(await readFile(join(root, file), 'utf8'));
    } catch (error) {
      limitations.push(`unparseable tool asset: ${file}: ${(error as Error).message}`);
      continue;
    }
    let asset;
    try {
      asset = validateCapabilityAsset(document);
    } catch (error) {
      limitations.push(`invalid tool asset: ${file}: ${(error as Error).message}`);
      continue;
    }
    if (asset.kind !== 'tool') continue;
    const tool = asset as ToolCapabilityAsset;
    const summary: Record<string, unknown> = {
      summary: tool.content.summary.slice(0, 200),
      permissions: [...tool.content.permissions],
      side_effects: [...tool.content.side_effects],
    };
    const status: HostAssetStatus = tool.status === 'active'
      ? 'active'
      : tool.status === 'revoked' ? 'inactive' : 'unknown';
    entries.push({
      kind: 'tool',
      id: tool.id,
      version: tool.version,
      source: file,
      digest: digestOf({ kind: 'tool', id: tool.id, version: tool.version, status, summary }),
      status,
      summary,
    });
  }
  return entries;
}

function sortEntries(entries: readonly HostAssetEntry[]): HostAssetEntry[] {
  return [...entries].sort((a, b) =>
    a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id) || a.source.localeCompare(b.source));
}

/**
 * Scan the explicit roots and return a deterministic, redacted snapshot.
 * Never executes anything, never follows symlinks, never reads outside the
 * roots, and never guesses unknown configuration as active.
 */
export async function scanHostCapabilities(
  roots: readonly string[],
  options: HostScannerOptions = {},
): Promise<HostCapabilitySnapshot> {
  if (roots.length === 0) {
    throw new HostScannerError('HOST_ROOT_NOT_FOUND', 'at least one root is required');
  }
  const canonical: string[] = [];
  for (const root of roots) canonical.push(await canonicalRoot(root));
  const unique = [...new Set(canonical.map(value => value.toLowerCase()))];
  const resolvedRoots = unique.map(value => canonical.find(item => item.toLowerCase() === value)!);

  const entries: HostAssetEntry[] = [];
  const limitations: string[] = [];
  for (const root of resolvedRoots) {
    const files = await collectFiles(root, options, limitations);
    entries.push(
      ...(await discoverSkills(root, files, limitations)),
      ...(await discoverMcpConfigs(root, files, limitations)),
      ...(await discoverPlugins(root, files, limitations)),
      ...(await discoverTools(root, files, limitations)),
    );
  }

  const sorted = sortEntries(entries);
  const sortedLimitations = [...new Set(limitations)].sort();
  return {
    schema: HOST_SCANNER_SCHEMA,
    roots: resolvedRoots,
    entries: sorted,
    limitations: sortedLimitations,
    snapshot_digest: digestOf({ roots: resolvedRoots, entries: sorted, limitations: sortedLimitations }),
  };
}
