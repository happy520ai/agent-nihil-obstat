import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clientAccessPlans, type ClientAccessPlanReport } from '../clients/capabilities.ts';
import { CLAUDE_CODE_SERVER_NAME, CLAUDE_CODE_SERVER_PATH } from '../clients/claude-code.ts';
import { CODEX_SERVER_NAME, CODEX_SERVER_PATH } from '../clients/codex.ts';
import { CLIENT_CONFIG_SCOPES, readClientConfigBackup, resolveClientConfigRoot, verifyClientConfigBackup, type ClientConfigAuthorization, type ClientConfigResult, type ClientConfigTarget } from '../clients/config.ts';
import { CURSOR_PROJECT_CONFIG, CURSOR_SERVER_NAME, CURSOR_SERVER_PATH, CURSOR_USER_CONFIG } from '../clients/cursor.ts';
import { doctorClient, doctorClients, registerAllClientAdapters, type DoctorReport } from '../clients/doctor.ts';
import { installClientConfig, restoreClientConfig as restoreClientConfigBase, type ClientInstallResult } from '../clients/install.ts';
import { OPENCODE_PROJECT_ALT_CONFIG, OPENCODE_PROJECT_CONFIG, OPENCODE_SERVER_NAME, OPENCODE_SERVER_PATH, OPENCODE_USER_CONFIG } from '../clients/opencode.ts';
import { HERMES_SERVER_NAME, HERMES_SERVER_PATH, HERMES_USER_CONFIG } from '../clients/hermes-agent.ts';
import { KILO_PROJECT_CONFIGS, KILO_SERVER_NAME, KILO_SERVER_PATH, KILO_USER_CONFIG } from '../clients/kilo-code.ts';
import { PI_PROJECT_CONFIG, PI_SERVER_NAME, PI_SERVER_PATH, PI_USER_CONFIG } from '../clients/pi.ts';
import { defaultRegistry, UnknownClientError } from '../clients/registry.ts';
import { type ClientAdapter, type ClientId, type ClientReport, type ConfigScope } from '../clients/types.ts';
import { canonicalJson, sha256Hex } from '../connect/canonical.ts';
import { errorMessage } from './service-shared.ts';

export interface ClientSurfaceEnvironment {
  readonly root?: string;
  readonly home?: string;
  readonly env?: Record<string, string>;
  readonly probePaths?: readonly string[];
  readonly timeoutMs?: number;
}

export interface ClientDoctorOptions extends ClientSurfaceEnvironment {
  /** Restrict the report to these registered ids/aliases. */
  readonly clientIds?: readonly string[];
}

function clientAdapterOptions(options: ClientSurfaceEnvironment): {
  readonly home?: string;
  readonly root?: string;
  readonly env?: Record<string, string>;
  readonly probePaths?: readonly string[];
} {
  return {
    ...(options.home === undefined ? {} : { home: options.home }),
    ...(options.root === undefined ? {} : { root: resolve(options.root) }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.probePaths === undefined ? {} : { probePaths: options.probePaths }),
  };
}

function createClientAdapters(options: ClientSurfaceEnvironment): Partial<Record<ClientId, ClientAdapter>> {
  return registerAllClientAdapters(clientAdapterOptions(options));
}

function clientProbeEnv(options: ClientSurfaceEnvironment): Record<string, string> | undefined {
  if (options.home === undefined) return options.env;
  const env = { ...(options.env ?? {}) };
  if (env['HOME'] === undefined) env['HOME'] = options.home;
  if (env['USERPROFILE'] === undefined) env['USERPROFILE'] = options.home;
  return env;
}

export async function clientDoctorReport(options: ClientDoctorOptions = {}): Promise<DoctorReport> {
  const env = clientProbeEnv(options);
  return doctorClients({
    ...(options.root === undefined ? {} : { root: resolve(options.root) }),
    ...(options.home === undefined ? {} : { home: options.home }),
    ...(env === undefined ? {} : { env }),
    ...(options.probePaths === undefined ? {} : { probePaths: options.probePaths }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.clientIds === undefined ? {} : { clientIds: options.clientIds }),
    adapters: createClientAdapters(options),
  });
}

/** Read-only single-client report (`ano.client-report/1`); aliases resolve. */
export async function clientDoctorSingle(id: string, options: ClientSurfaceEnvironment = {}): Promise<ClientReport> {
  const descriptor = defaultRegistry.get(id);
  const env = clientProbeEnv(options);
  return doctorClient(descriptor, {
    ...(options.root === undefined ? {} : { root: resolve(options.root) }),
    ...(options.home === undefined ? {} : { home: options.home }),
    ...(env === undefined ? {} : { env }),
    ...(options.probePaths === undefined ? {} : { probePaths: options.probePaths }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    adapters: createClientAdapters(options),
  });
}

/**
 * Read-only unified access plan (`ano.client-access-plan/1`, T-098/T-099).
 *
 * Runs the doctor orchestration through the unified adapter assembly and maps
 * every requested client into an executable access route. It never writes a
 * client configuration; the plan is a dry-run proposal.
 */
export async function clientAccessPlanReport(options: ClientDoctorOptions = {}): Promise<ClientAccessPlanReport> {
  const env = clientProbeEnv(options);
  return clientAccessPlans({
    ...(options.root === undefined ? {} : { root: resolve(options.root) }),
    ...(options.home === undefined ? {} : { home: options.home }),
    ...(env === undefined ? {} : { env }),
    ...(options.probePaths === undefined ? {} : { probePaths: options.probePaths }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.clientIds === undefined ? {} : { clientIds: options.clientIds }),
  });
}

// ---------------------------------------------------------------------------
// Install / restore targets
// ---------------------------------------------------------------------------

export interface ClientTargetOptions {
  readonly scope: ConfigScope;
  readonly home: string;
  readonly root: string;
  readonly path?: string;
}

export type ClientTargetResolution =
  | { readonly ok: true; readonly target: ClientConfigTarget }
  | { readonly ok: false; readonly reason: string };

function unsupportedClientReason(clientId: ClientId): string {
  switch (clientId) {
    case 'qoder':
      return 'qoder public interface is unverified (T-084) and its adapter never writes configuration; refusing to install';
    case 'dsh':
      return 'deepseek-harness uses Cordis YAML configuration and has no writable JSON target; refusing to guess';
    case 'codegeex':
      return 'codegeex is unsupported under ADR-018 (no open MCP interface); refusing to install';
    case 'tabnine':
      return 'tabnine is unsupported under ADR-018 (no free tier); refusing to install';
    case 'replit-agent':
      return 'replit-agent is unsupported under ADR-018 (remote URL-only MCP, free Starter tier closed); refusing to install';
    case 'zcode':
      return 'ZCode user-level configuration is read-only for clients (M5/M10); use --config-scope workspace for <root>/.zcode/config.json';
    default:
      return `client ${clientId} has no declared writable configuration target`;
  }
}

/**
 * Map a supported client to its declared JSON/TOML configuration target.
 * Paths come only from adapter-declared candidates or an explicit --config-path
 * override; nothing is guessed. Qoder/DSH/Pi/ZCode refuse the write honestly.
 */
function isWithin(parent: string, child: string): boolean {
  const relativePath = relative(resolve(parent), resolve(child));
  return relativePath === '' || (!relativePath.startsWith('..') && !isAbsolute(relativePath));
}

/**
 * Conservative sensitive-path policy for `--config-path` overrides (T-088/O-01).
 * Mirrors `src/connect/backup.ts` (ADR-006 §2.5) so an explicit override cannot
 * point the write at an environment file, credential store, token store or key
 * material. Declared default targets are fixed constants and are not affected.
 */
const SENSITIVE_CONFIG_DIRECTORY = /^(?:secrets?|credentials?|passwords?|tokens?|private(?:-?keys?)?)$/iu;
const SENSITIVE_CONFIG_FILE = /(?:^|[._-])(?:secret|secrets|credential|credentials|password|passwords|token|tokens|api[-_]?key|private[-_]?key)$/iu;
const SENSITIVE_KEY_MATERIAL = /\.(?:pem|key|p12|pfx|kdbx|ppk)$/iu;

function sensitiveConfigPathReason(path: string): string | null {
  const segments = path.split(/[\\/]/u);
  const base = segments.at(-1) ?? '';
  if (/^\.env(?:[.].*)?$/u.test(base)) return 'environment file';
  if (segments.some((segment) => SENSITIVE_CONFIG_DIRECTORY.test(segment))) return 'sensitive directory';
  if (/^credentials\.json$/iu.test(base)) return 'credential store';
  if (SENSITIVE_CONFIG_FILE.test(base)) return 'sensitive file name';
  if (SENSITIVE_KEY_MATERIAL.test(base)) return 'key material';
  if (base === 'id_rsa' || base === 'id_ed25519') return 'ssh private key';
  return null;
}

/**
 * T-081 renders an empty refusal reason as `refused ()` when the caller simply
 * did not request apply. Keep the payload identical but make the CLI-facing
 * warning honest and readable instead of showing an empty parenthesis.
 */
function clarifyRefusal(warnings: readonly string[]): readonly string[] {
  return warnings.map((line) => {
    if (line === 'install refused (); dry-run only' || line === 'restore refused (); dry-run only') {
      return 'apply requires an explicit --confirm; dry-run preview, zero write';
    }
    return line.replace('refused ();', 'refused (no confirmed apply)');
  });
}

export function resolveClientTarget(clientId: ClientId, options: ClientTargetOptions): ClientTargetResolution {
  const home = resolve(options.home);
  const root = resolve(options.root);
  const allowedRoot = options.scope === 'user' ? home : root;
  const explicit = options.path === undefined ? undefined : resolve(options.path);
  if (explicit !== undefined && !isWithin(allowedRoot, explicit)) {
    return { ok: false, reason: `config path escapes the declared scope: ${explicit}` };
  }
  if (explicit !== undefined) {
    const sensitive = sensitiveConfigPathReason(explicit);
    if (sensitive !== null) {
      return { ok: false, reason: `config path points at a sensitive location (${sensitive}); refusing to write: ${explicit}` };
    }
  }
  switch (clientId) {
    case 'claude-code': {
      const path = explicit ?? (options.scope === 'user' ? join(home, '.claude.json') : join(root, '.mcp.json'));
      return {
        ok: true,
        target: {
          clientId,
          scope: options.scope,
          path,
          format: 'json',
          serverPath: [...CLAUDE_CODE_SERVER_PATH],
          serverName: CLAUDE_CODE_SERVER_NAME,
          allowedRoot,
        },
      };
    }
    case 'codex': {
      if (options.scope !== 'user' && explicit === undefined) {
        return { ok: false, reason: 'codex declares only user-scope ~/.codex/config.toml; refusing to guess a project/workspace path' };
      }
      const path = explicit ?? join(home, '.codex', 'config.toml');
      return {
        ok: true,
        target: {
          clientId,
          scope: options.scope,
          path,
          format: 'toml',
          serverPath: [...CODEX_SERVER_PATH],
          serverName: CODEX_SERVER_NAME,
          allowedRoot,
        },
      };
    }
    case 'cursor': {
      const path = explicit ?? (options.scope === 'user' ? join(home, CURSOR_USER_CONFIG) : join(root, CURSOR_PROJECT_CONFIG));
      return {
        ok: true,
        target: {
          clientId,
          scope: options.scope,
          path,
          format: 'json',
          serverPath: [...CURSOR_SERVER_PATH],
          serverName: CURSOR_SERVER_NAME,
          allowedRoot,
        },
      };
    }
    case 'opencode': {
      let path: string;
      if (explicit !== undefined) path = explicit;
      else if (options.scope === 'user') path = join(home, OPENCODE_USER_CONFIG);
      else {
        const primary = join(root, OPENCODE_PROJECT_CONFIG);
        const alternate = join(root, OPENCODE_PROJECT_ALT_CONFIG);
        path = !existsSync(primary) && existsSync(alternate) ? alternate : primary;
      }
      return {
        ok: true,
        target: {
          clientId,
          scope: options.scope,
          path,
          format: 'json',
          serverPath: [...OPENCODE_SERVER_PATH],
          serverName: OPENCODE_SERVER_NAME,
          allowedRoot,
        },
      };
    }
    case 'hermes-agent': {
      if (options.scope !== 'user' && explicit === undefined) {
        return { ok: false, reason: 'hermes-agent declares user-scope ~/.hermes/config.yaml; refusing to guess a project path' };
      }
      const path = explicit ?? join(home, HERMES_USER_CONFIG);
      return {
        ok: true,
        target: {
          clientId,
          scope: options.scope,
          path,
          format: 'yaml',
          serverPath: [...HERMES_SERVER_PATH],
          serverName: HERMES_SERVER_NAME,
          allowedRoot,
        },
      };
    }
    case 'kilo-code': {
      let path: string;
      if (explicit !== undefined) path = explicit;
      else if (options.scope === 'user') path = join(home, KILO_USER_CONFIG);
      else {
        const primary = join(root, KILO_PROJECT_CONFIGS[0]!);
        const alt = join(root, KILO_PROJECT_CONFIGS[1]!);
        path = !existsSync(primary) && existsSync(alt) ? alt : primary;
      }
      return {
        ok: true,
        target: {
          clientId,
          scope: options.scope,
          path,
          format: 'jsonc',
          serverPath: [...KILO_SERVER_PATH],
          serverName: KILO_SERVER_NAME,
          allowedRoot,
        },
      };
    }
    case 'pi': {
      const path = explicit ?? (options.scope === 'user' ? join(home, PI_USER_CONFIG) : join(root, PI_PROJECT_CONFIG));
      return {
        ok: true,
        target: {
          clientId,
          scope: options.scope,
          path,
          format: 'json',
          serverPath: [...PI_SERVER_PATH],
          serverName: PI_SERVER_NAME,
          allowedRoot,
        },
      };
    }
    case 'zcode': {
      if (options.scope !== 'workspace') {
        return { ok: false, reason: unsupportedClientReason('zcode') };
      }
      const path = explicit ?? join(root, '.zcode', 'config.json');
      return {
        ok: true,
        target: {
          clientId,
          scope: options.scope,
          path,
          format: 'json',
          serverPath: ['mcp', 'servers'],
          serverName: 'ano',
          allowedRoot,
        },
      };
    }
    default:
      return { ok: false, reason: unsupportedClientReason(clientId) };
  }
}

/** ANO package root, mirroring the frozen adapters' entry construction. */
const CLIENT_PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/**
 * The desired MCP entry declared by each writable adapter (T-082/T-083).
 * Claude Code/Codex resolve the command against the target project root;
 * Cursor/OpenCode publish the installed package's dist entry. Keeping this
 * table here lets an idempotent replay reuse the exact entry even when the
 * adapter's dry-run plan already reports `changed:false`.
 */
function declaredInstallEntry(clientId: ClientId, root: string): Record<string, unknown> | null {
  const projectEntry = join(root, 'dist', 'surface', 'mcp.js');
  const packageEntry = join(CLIENT_PACKAGE_ROOT, 'dist', 'surface', 'mcp.js');
  switch (clientId) {
    case 'claude-code':
    case 'codex':
      return { command: process.execPath, args: [projectEntry] };
    case 'cursor':
      return { command: 'node', args: [packageEntry] };
    case 'opencode':
      return { type: 'local', command: ['node', packageEntry] };
    case 'hermes-agent':
      return { command: process.execPath, args: [packageEntry] };
    case 'kilo-code':
      return { type: 'local', command: [process.execPath, packageEntry], enabled: true };
    case 'pi':
      return { command: process.execPath, args: [packageEntry] };
    case 'zcode':
      return { type: 'stdio', command: process.execPath, args: [packageEntry], enabled: true };
    default:
      return null;
  }
}

export interface ClientAuthorizationGrantInput {
  readonly scope: readonly string[];
  readonly grantedBy: string;
  readonly statement: string;
  readonly role?: string;
  readonly grantedAt?: string;
}

/**
 * Build the full project-local authorization credential required by T-081.
 * The T-080 `ClientAuthorizationRef` has no `statement`; the CLI therefore
 * derives the id over the complete auditable tuple instead of inventing one.
 */
export function createClientAuthorization(root: string, clientId: ClientId, grant: ClientAuthorizationGrantInput): ClientConfigAuthorization {
  const grantedBy = grant.grantedBy.trim();
  const statement = grant.statement.trim();
  if (!grantedBy) throw new Error('grantedBy must be a non-empty string');
  if (!statement) throw new Error('statement must be a non-empty string');
  const scope: string[] = [];
  for (const entry of grant.scope) {
    const value = entry.trim();
    if (!(CLIENT_CONFIG_SCOPES as readonly string[]).includes(value)) {
      throw new Error(`authorization scope contains an unknown value: ${entry}`);
    }
    if (!scope.includes(value)) scope.push(value);
  }
  if (scope.length === 0) throw new Error('authorization scope must be a non-empty array');
  const grantedAt = grant.grantedAt ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(grantedAt))) throw new Error('grantedAt must be an ISO 8601 timestamp');
  const role = grant.role?.trim();
  const canonicalRoot = resolve(root);
  const authorizationId = sha256Hex(canonicalJson({
    root: canonicalRoot,
    clientId,
    scope,
    grantedBy,
    ...(role === undefined || role.length === 0 ? {} : { role }),
    statement,
    grantedAt,
  }));
  return {
    authorizationId,
    root: canonicalRoot,
    clientId,
    scope,
    grantedBy,
    statement,
    grantedAt,
    revokedAt: null,
  };
}

export interface ClientInstallSurfaceInput {
  readonly id: string;
  readonly root: string;
  readonly configScope: ConfigScope;
  readonly home?: string;
  readonly configPath?: string;
  readonly apply: boolean;
  readonly grant: ClientAuthorizationGrantInput;
}

export type ClientInstallSurfaceResult =
  | { readonly ok: true; readonly clientId: ClientId; readonly alias: string | null; readonly result: ClientInstallResult }
  | { readonly ok: false; readonly exitCode: 1 | 2; readonly message: string };

/**
 * Explicit-authorization install. Default is dry-run: `apply:false` writes
 * nothing. When `apply:true` the write still requires a valid authorization
 * (config+install scopes), a safe target, a verified backup and a drift-free
 * beforeHash; every guarantee is enforced by the frozen T-081 primitives.
 */
export async function clientInstallSurface(input: ClientInstallSurfaceInput): Promise<ClientInstallSurfaceResult> {
  let descriptor;
  try {
    descriptor = defaultRegistry.get(input.id);
  } catch (error) {
    if (error instanceof UnknownClientError) return { ok: false, exitCode: 2, message: error.message };
    throw error;
  }
  let projectRoot: string;
  try {
    projectRoot = resolveClientConfigRoot(input.root);
  } catch (error) {
    return { ok: false, exitCode: 2, message: errorMessage(error) };
  }
  const home = input.home === undefined ? homedir() : resolve(input.home);
  const targetOptions: ClientTargetOptions = {
    scope: input.configScope,
    home,
    root: projectRoot,
    ...(input.configPath === undefined ? {} : { path: resolve(input.configPath) }),
  };
  const resolvedTarget = resolveClientTarget(descriptor.id, targetOptions);
  if (!resolvedTarget.ok) return { ok: false, exitCode: 2, message: resolvedTarget.reason };
  let authorization: ClientConfigAuthorization;
  try {
    authorization = createClientAuthorization(projectRoot, descriptor.id, input.grant);
  } catch (error) {
    return { ok: false, exitCode: 2, message: errorMessage(error) };
  }
  const entry = declaredInstallEntry(descriptor.id, projectRoot);
  if (entry === null) return { ok: false, exitCode: 2, message: unsupportedClientReason(descriptor.id) };
  try {
    const result = installClientConfig(resolvedTarget.target, entry, {
      mode: input.apply ? 'apply' : 'dry-run',
      confirm: input.apply,
      authorization,
      backup: true,
      root: projectRoot,
    });
    return { ok: true, clientId: descriptor.id, alias: descriptor.alias, result: { ...result, warnings: clarifyRefusal(result.warnings) } };
  } catch (error) {
    return { ok: false, exitCode: 1, message: errorMessage(error) };
  }
}

export interface ClientRestoreSurfaceInput {
  readonly id: string;
  readonly root: string;
  readonly configScope: ConfigScope;
  readonly home?: string;
  readonly configPath?: string;
  readonly backupId: string;
  readonly apply: boolean;
  readonly grant: ClientAuthorizationGrantInput;
}

export type ClientRestoreSurfaceResult =
  | { readonly ok: true; readonly clientId: ClientId; readonly alias: string | null; readonly result: ClientConfigResult }
  | { readonly ok: false; readonly exitCode: 1 | 2; readonly message: string };

/** Restore only from a verified backup whose manifest binds the same target. */
export async function clientRestoreSurface(input: ClientRestoreSurfaceInput): Promise<ClientRestoreSurfaceResult> {
  let descriptor;
  try {
    descriptor = defaultRegistry.get(input.id);
  } catch (error) {
    if (error instanceof UnknownClientError) return { ok: false, exitCode: 2, message: error.message };
    throw error;
  }
  let projectRoot: string;
  try {
    projectRoot = resolveClientConfigRoot(input.root);
  } catch (error) {
    return { ok: false, exitCode: 2, message: errorMessage(error) };
  }
  const home = input.home === undefined ? homedir() : resolve(input.home);
  const targetOptions: ClientTargetOptions = {
    scope: input.configScope,
    home,
    root: projectRoot,
    ...(input.configPath === undefined ? {} : { path: resolve(input.configPath) }),
  };
  const resolvedTarget = resolveClientTarget(descriptor.id, targetOptions);
  if (!resolvedTarget.ok) return { ok: false, exitCode: 2, message: resolvedTarget.reason };
  let authorization: ClientConfigAuthorization;
  try {
    authorization = createClientAuthorization(projectRoot, descriptor.id, input.grant);
  } catch (error) {
    return { ok: false, exitCode: 2, message: errorMessage(error) };
  }
  const verification = verifyClientConfigBackup(projectRoot, descriptor.id, input.backupId);
  if (!verification.ok) {
    return { ok: false, exitCode: 1, message: `backup ${input.backupId} failed verification: ${verification.errors.join(', ')}` };
  }
  try {
    const { manifest } = readClientConfigBackup(projectRoot, descriptor.id, input.backupId);
    const manifestTarget = typeof manifest['targetPath'] === 'string' ? manifest['targetPath'] : null;
    if (manifestTarget !== null) {
      const expected = resolve(manifestTarget);
      const actual = resolve(resolvedTarget.target.path);
      const same = expected === actual || (process.platform === 'win32' && expected.toLowerCase() === actual.toLowerCase());
      if (!same) {
        return {
          ok: false,
          exitCode: 1,
          message: `backup ${input.backupId} belongs to ${manifestTarget}, not ${resolvedTarget.target.path}; refusing to restore into a different target`,
        };
      }
    }
  } catch (error) {
    return { ok: false, exitCode: 1, message: errorMessage(error) };
  }
  try {
    const result = restoreClientConfigBase(resolvedTarget.target, {
      mode: input.apply ? 'apply' : 'dry-run',
      confirm: input.apply,
      authorization,
      root: projectRoot,
      backupId: input.backupId,
    });
    return { ok: true, clientId: descriptor.id, alias: descriptor.alias, result: { ...result, warnings: clarifyRefusal(result.warnings) } };
  } catch (error) {
    return { ok: false, exitCode: 1, message: errorMessage(error) };
  }
}
