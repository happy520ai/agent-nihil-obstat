import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { discoverConfiguredClientEntries, type DiscoveredClientConfig } from './service-clients.ts';

export type DoctorDiagnosticId =
  | 'client.hardcoded-root'
  | 'client.version-mismatch'
  | 'client.dirty-dev-checkout'
  | 'client.uninstalled-plugin';

export interface DoctorDiagnostic {
  readonly id: DoctorDiagnosticId;
  readonly severity: 'warn' | 'error';
  readonly client: string;
  readonly configPath: string;
  readonly problem: string;
  readonly impact: string;
  readonly fix: string;
  readonly evidence: Record<string, unknown>;
}

export interface DoctorDiagnosticsInput {
  readonly root: string;
  readonly home?: string;
  readonly currentVersion?: string;
}

const TEMPLATE_PATTERN = /\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|<root>/u;
const NPX_SPEC_VERSION = /^agent-nihil-obstat@([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonicalPath(path: string): string {
  const resolved = resolve(path);
  let target = resolved;
  try { target = realpathSync(resolved); } catch { /* path may not exist on disk */ }
  return process.platform === 'win32' ? target.toLowerCase() : target;
}

function readJsonFileSafe(path: string): unknown | undefined {
  try {
    const raw = readFileSync(path, 'utf8');
    const normalized = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    return JSON.parse(normalized);
  } catch {
    return undefined;
  }
}

function walkPath(root: unknown, dottedKey: string): unknown {
  let current: unknown = root;
  for (const part of dottedKey.split('.')) {
    if (!isRecord(current) || !Object.prototype.hasOwnProperty.call(current, part)) return undefined;
    current = current[part];
  }
  return current;
}

function parseTomlStringLiteral(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return undefined;
  if (trimmed.startsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === 'string' ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return undefined;
}

/**
 * Extract ONLY the non-secret literal `ANO_ROOT` value from a client config
 * file already discovered by `src/clients/**`. Other env keys and values are
 * never copied or retained.
 */
function readConfiguredAnoRoot(config: DiscoveredClientConfig): string | undefined {
  if (config.format === 'json') {
    const parsed = readJsonFileSafe(config.configPath);
    const entry = walkPath(parsed, config.key);
    if (!isRecord(entry)) return undefined;
    for (const containerKey of ['env', 'environment'] as const) {
      const container = entry[containerKey];
      if (!isRecord(container)) continue;
      const value = container['ANO_ROOT'];
      if (typeof value === 'string' && value.trim().length > 0) return value.trim();
    }
    return undefined;
  }
  // TOML: check both `[<key>.env]` table and inline `env = { ANO_ROOT = "..." }` inside `[<key>]`.
  let text: string;
  try { text = readFileSync(config.configPath, 'utf8'); } catch { return undefined; }
  const envHeader = `[${config.key}.env]`;
  const baseHeader = `[${config.key}]`;
  let section: 'none' | 'base' | 'env' = 'none';
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      if (line === envHeader) section = 'env';
      else if (line === baseHeader) section = 'base';
      else section = 'none';
      continue;
    }
    if (section === 'env') {
      const match = /^ANO_ROOT\s*=\s*(.+?)(?:\s+#.*)?$/u.exec(line);
      if (match) {
        const value = parseTomlStringLiteral(match[1]!);
        if (value && value.trim().length > 0) return value.trim();
      }
    } else if (section === 'base' && /^env\s*=\s*\{/u.test(line)) {
      const inline = /\bANO_ROOT\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/u.exec(line);
      if (inline) {
        const value = parseTomlStringLiteral(inline[1]!);
        if (value && value.trim().length > 0) return value.trim();
      }
    }
  }
  return undefined;
}

function isConcretePath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && !TEMPLATE_PATTERN.test(trimmed);
}

interface ResolvedAnoTarget {
  readonly clientId: string;
  readonly configPath: string;
  readonly version: string | null;
  readonly packageRoot: string | null;
  readonly label: string;
}

function extractCommandTokens(entry: Record<string, unknown>): string[] {
  const tokens: string[] = [];
  if (typeof entry['command'] === 'string') tokens.push(entry['command']);
  else if (Array.isArray(entry['command'])) {
    for (const part of entry['command']) if (typeof part === 'string') tokens.push(part);
  }
  if (Array.isArray(entry['args'])) {
    for (const arg of entry['args']) if (typeof arg === 'string') tokens.push(arg);
  }
  return tokens;
}

function findAnoPackageRoot(scriptPath: string): { packageRoot: string; version: string | null } | null {
  let directory = dirname(resolve(scriptPath));
  for (let depth = 0; depth < 6; depth += 1) {
    const manifestPath = join(directory, 'package.json');
    if (existsSync(manifestPath)) {
      const manifest = readJsonFileSafe(manifestPath);
      if (isRecord(manifest) && manifest['name'] === 'agent-nihil-obstat') {
        return {
          packageRoot: directory,
          version: typeof manifest['version'] === 'string' && manifest['version'].length > 0 ? manifest['version'] : null,
        };
      }
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return null;
}

function resolveClientAnoTarget(config: DiscoveredClientConfig): ResolvedAnoTarget | null {
  const tokens = extractCommandTokens(config.entry);
  for (const token of tokens) {
    const npxMatch = NPX_SPEC_VERSION.exec(token.trim());
    if (npxMatch) {
      return {
        clientId: config.clientId,
        configPath: config.configPath,
        version: npxMatch[1]!,
        packageRoot: null,
        label: token.trim(),
      };
    }
    if (!isAbsolute(token) && !token.includes('/') && !token.includes('\\')) continue;
    const candidatePath = isAbsolute(token) ? token : resolve(dirname(config.configPath), token);
    const found = findAnoPackageRoot(candidatePath);
    if (found !== null) {
      return {
        clientId: config.clientId,
        configPath: config.configPath,
        version: found.version,
        packageRoot: found.packageRoot,
        label: found.packageRoot,
      };
    }
  }
  return null;
}

function gitDirtyFiles(directory: string): string[] | null {
  try {
    const inside = execFileSync('git', ['-C', directory, 'rev-parse', '--is-inside-work-tree'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
      windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    }).trim();
    if (inside !== 'true') return null;
    const porcelain = execFileSync('git', ['-C', directory, 'status', '--porcelain=v1'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
      windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    return porcelain
      .split(/\r?\n/u)
      .map((line) => line.trimEnd())
      .filter((line) => line.length >= 4)
      .map((line) => line.slice(3).trim());
  } catch {
    return null;
  }
}

function parseEnabledPlugins(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim());
  }
  if (isRecord(value)) {
    const enabled: string[] = [];
    for (const [id, flag] of Object.entries(value)) {
      if (flag === true && id.trim().length > 0) enabled.push(id.trim());
    }
    return enabled.sort();
  }
  return [];
}

function parseInstalledPlugins(value: unknown): Set<string> {
  const installed = new Set<string>();
  const acceptArray = (items: readonly unknown[]): void => {
    for (const item of items) {
      if (typeof item === 'string' && item.trim().length > 0) installed.add(item.trim());
      else if (isRecord(item)) {
        const id = typeof item['id'] === 'string' ? item['id'] : typeof item['name'] === 'string' ? item['name'] : undefined;
        if (id && id.trim().length > 0) installed.add(id.trim());
      }
    }
  };
  const acceptMap = (map: Record<string, unknown>): void => {
    for (const [id, entry] of Object.entries(map)) {
      if (!id.trim()) continue;
      if (Array.isArray(entry)) {
        if (entry.length > 0) installed.add(id.trim());
      } else if (entry !== null && entry !== undefined && entry !== false) {
        installed.add(id.trim());
      }
    }
  };
  if (Array.isArray(value)) acceptArray(value);
  else if (isRecord(value)) {
    if (Array.isArray(value['plugins'])) acceptArray(value['plugins']);
    else if (isRecord(value['plugins'])) acceptMap(value['plugins']);
    else {
      const rest = Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'version' && key !== 'schemaVersion'));
      acceptMap(rest);
    }
  }
  return installed;
}

function checkClaudePlugins(root: string, home: string | undefined): DoctorDiagnostic[] {
  const diagnostics: DoctorDiagnostic[] = [];
  const settingsCandidates: string[] = [
    ...(home === undefined ? [] : [join(home, '.claude', 'settings.json'), join(home, '.claude', 'settings.local.json')]),
    join(root, '.claude', 'settings.json'),
    join(root, '.claude', 'settings.local.json'),
  ];
  const installedPath = home === undefined
    ? join(root, '.claude', 'plugins', 'installed_plugins.json')
    : join(home, '.claude', 'plugins', 'installed_plugins.json');
  const installedRaw = existsSync(installedPath) ? readJsonFileSafe(installedPath) : undefined;
  const installed = parseInstalledPlugins(installedRaw);

  const seen = new Set<string>();
  for (const settingsPath of settingsCandidates) {
    const canonicalSettings = canonicalPath(settingsPath);
    if (seen.has(canonicalSettings) || !existsSync(settingsPath)) continue;
    seen.add(canonicalSettings);
    const parsed = readJsonFileSafe(settingsPath);
    if (!isRecord(parsed) || parsed['enabledPlugins'] === undefined) continue;
    const enabled = parseEnabledPlugins(parsed['enabledPlugins']);
    for (const pluginId of enabled) {
      if (installed.has(pluginId)) continue;
      diagnostics.push({
        id: 'client.uninstalled-plugin',
        severity: 'warn',
        client: 'claude-code',
        configPath: settingsPath,
        problem: `Claude Code enables plugin "${pluginId}" in ${settingsPath}, but it is not installed in ${installedPath} (${installed.size} installed).`,
        impact: `Claude Code expects hooks, commands, or MCP assets from "${pluginId}" that are absent at runtime, causing missing capabilities or startup warnings.`,
        fix: `Install "${pluginId}" into Claude Code, or remove "${pluginId}" from enabledPlugins in ${settingsPath}.`,
        evidence: {
          pluginId,
          settingsPath,
          installedPluginsPath: installedPath,
          installedCount: installed.size,
        },
      });
    }
  }
  return diagnostics;
}

/**
 * Read-only diagnostics for real-world client configuration pitfalls.
 * Discovers client configs through `src/surface/service-clients.ts` (`src/clients/**`)
 * and never echoes secret environment or header values.
 */
export function collectDoctorDiagnostics(input: DoctorDiagnosticsInput): DoctorDiagnostic[] {
  const resolvedRoot = resolve(input.root);
  const currentCanonicalRoot = canonicalPath(resolvedRoot);
  const discovered = discoverConfiguredClientEntries({
    root: resolvedRoot,
    ...(input.home === undefined ? {} : { home: input.home }),
  });

  const diagnostics: DoctorDiagnostic[] = [];
  const targets: ResolvedAnoTarget[] = [];

  for (const config of discovered) {
    // 1. Hardcoded cwd pointing to another project.
    const configuredCwd = config.entry['cwd'];
    if (isConcretePath(configuredCwd) && canonicalPath(configuredCwd) !== currentCanonicalRoot) {
      diagnostics.push({
        id: 'client.hardcoded-root',
        severity: 'warn',
        client: config.clientId,
        configPath: config.configPath,
        problem: `${config.clientId} (${config.configPath}) hardcodes cwd to ${configuredCwd}, which differs from the current project root ${resolvedRoot}.`,
        impact: `Tool calls from ${config.clientId} will target ${configuredCwd} and read or write the wrong project's ledger and notes.`,
        fix: `Remove cwd from ${config.key} in ${config.configPath} so ANO uses the active workspace directory (or pass root explicitly per call).`,
        evidence: {
          field: 'cwd',
          configuredRoot: configuredCwd,
          currentRoot: resolvedRoot,
          scope: config.scope,
        },
      });
    }

    // 1b. Hardcoded ANO_ROOT pointing to another project (reads ONLY literal ANO_ROOT).
    const configuredAnoRoot = readConfiguredAnoRoot(config);
    if (isConcretePath(configuredAnoRoot) && canonicalPath(configuredAnoRoot) !== currentCanonicalRoot) {
      diagnostics.push({
        id: 'client.hardcoded-root',
        severity: 'warn',
        client: config.clientId,
        configPath: config.configPath,
        problem: `${config.clientId} (${config.configPath}) hardcodes ANO_ROOT to ${configuredAnoRoot}, which differs from the current project root ${resolvedRoot}.`,
        impact: `Every MCP call without an explicit root argument from ${config.clientId} will operate on ${configuredAnoRoot} instead of ${resolvedRoot}.`,
        fix: `Remove ANO_ROOT from ${config.key} in ${config.configPath} so ANO follows the active client workspace.`,
        evidence: {
          field: 'ANO_ROOT',
          configuredRoot: configuredAnoRoot,
          currentRoot: resolvedRoot,
          scope: config.scope,
        },
      });
    }

    // Collect resolved ANO target for version-mismatch & dirty-dev-checkout checks.
    const target = resolveClientAnoTarget(config);
    if (target !== null) targets.push(target);
  }

  // 2. Version mismatch across clients (or between configured clients and current CLI version).
  const versionedTargets = targets.filter((target): target is ResolvedAnoTarget & { readonly version: string } => target.version !== null);
  const distinctClientVersions = new Set(versionedTargets.map((target) => target.version));
  const currentVersion = input.currentVersion && input.currentVersion !== 'unknown' ? input.currentVersion : undefined;
  const mismatchAcrossClients = distinctClientVersions.size > 1;
  const mismatchWithCurrent = currentVersion !== undefined && distinctClientVersions.size === 1 && !distinctClientVersions.has(currentVersion);
  if (mismatchAcrossClients || mismatchWithCurrent) {
    const entries = versionedTargets.map((target) => ({
      client: target.clientId,
      version: target.version,
      configPath: target.configPath,
      target: target.label,
    }));
    const summary = entries.map((entry) => `${entry.client}=${entry.version}`).join(', ');
    diagnostics.push({
      id: 'client.version-mismatch',
      severity: 'warn',
      client: entries.map((entry) => entry.client).join(','),
      configPath: entries[0]!.configPath,
      problem: mismatchAcrossClients
        ? `Configured clients point to different ANO versions (${summary}).`
        : `Configured client(s) (${summary}) do not match the running ANO version (${currentVersion}).`,
      impact: 'MCP tool schemas, response size limits, and ledger/view behavior can diverge between clients.',
      fix: `Update all client MCP configurations to point to one consistent installed ANO release${currentVersion ? ` (${currentVersion})` : ''} and restart each client.`,
      evidence: {
        ...(currentVersion === undefined ? {} : { currentVersion }),
        versions: [...distinctClientVersions].sort(),
        clients: entries,
      },
    });
  }

  // 3. Client pointing to a Git development checkout with uncommitted changes.
  const dirtyCache = new Map<string, string[] | null>();
  for (const target of targets) {
    if (target.packageRoot === null) continue;
    const key = canonicalPath(target.packageRoot);
    let dirty = dirtyCache.get(key);
    if (dirty === undefined) {
      dirty = gitDirtyFiles(target.packageRoot);
      dirtyCache.set(key, dirty);
    }
    if (dirty !== null && dirty.length > 0) {
      diagnostics.push({
        id: 'client.dirty-dev-checkout',
        severity: 'warn',
        client: target.clientId,
        configPath: target.configPath,
        problem: `${target.clientId} (${target.configPath}) launches ANO from a Git development directory with ${dirty.length} uncommitted change(s): ${target.packageRoot}.`,
        impact: 'Runtime behavior will drift with local work-in-progress edits or stale dist/ builds instead of a reproducible release.',
        fix: `Point ${target.clientId} in ${target.configPath} to a clean installed ANO release build, or commit/stash changes and rebuild dist/ before use.`,
        evidence: {
          anoPackageRoot: target.packageRoot,
          dirtyCount: dirty.length,
          sampleFiles: dirty.slice(0, 5),
        },
      });
    }
  }

  // 4. Claude Code enabledPlugins referencing plugins absent from installed_plugins.json.
  diagnostics.push(...checkClaudePlugins(resolvedRoot, input.home));

  return diagnostics;
}
