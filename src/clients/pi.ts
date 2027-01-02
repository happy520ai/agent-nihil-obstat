/**
 * Pi coding agent client adapter (ADR-018 S4).
 *
 * Pi is no longer an `unknown` client: official documentation
 * (`https://docs.earendil.com/pi/latest/mcp`, `https://github.com/earendil-works/pi`)
 * and third-party MCP extension packages (`https://pi.dev/packages/pi-mcp-adapter`)
 * confirm the CLI executable (`pi`), built-in MCP configuration
 * (`<root>/.pi/mcp.json`, `~/.pi/agent/mcp.json`, `pi mcp add`), and
 * third-party extension loading.
 *
 * Hard boundaries:
 * - read-only by default; `config()` defaults to dry-run and delegates every
 *   authorized write to `src/clients/config.ts`;
 * - explicit `--config-path` overrides are bounded by `allowedRootForPath`;
 * - `inspect()` redacts config entries via `redactClientConfigEntry`, never
 *   spawns configured commands, and keeps `mcp/tools/brief` unavailable until
 *   real verification runs.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLIENT_REPORT_SCHEMA,
  CORE_LAYERS,
  EXTENSION_LAYERS,
  MCP_TOOL_NAMES,
  weakestVerdict,
  type BriefLayerReport,
  type ClientAdapter,
  type ClientReport,
  type ClientVerdict,
  type ConfigCandidate,
  type ConfigInput,
  type ConfigResult,
  type ConfigScope,
  type ConfigTarget,
  type DetectInput,
  type DetectResult,
  type DetectionEvidence,
  type HistoryLayerReport,
  type IdentitySource,
  type InspectInput,
  type InstructionsLayerReport,
  type IsolatedError,
  type MutableLayerReports,
  type OrchestrationLayerReport,
  type OutputInterceptionLayerReport,
  type ProposedChange,
  type VerifyInput,
  type VerifyResult,
} from './types.ts';
import { verifyStdioMcp } from './types.ts';
import {
  applyClientConfig,
  planClientConfig,
  readClientConfig,
  type ClientConfigAuthorization,
  type ClientConfigChange,
  type ClientConfigTarget,
} from './config.ts';
import { redactClientConfigEntry } from './redact.ts';
import { allowedRootForPath } from './scope.ts';

export const PI_CLIENT_ID = 'pi' as const;
export const PI_SERVER_NAME = 'ano';
export const PI_SERVER_PATH = ['mcpServers'] as const;
export const PI_PROJECT_CONFIG = join('.pi', 'mcp.json');
export const PI_USER_CONFIG = join('.pi', 'agent', 'mcp.json');
export const PI_RULE_PATHS = ['AGENTS.md', 'CLAUDE.md'] as const;

export const PI_IDENTITY_SOURCES: readonly IdentitySource[] = Object.freeze([
  { kind: 'executable', value: 'pi', detail: 'Pi coding agent CLI on PATH' },
  { kind: 'config-path', value: '<root>/.pi/mcp.json', detail: 'Pi project MCP config (built-in MCP / trusted projects)' },
  { kind: 'config-path', value: '~/.pi/agent/mcp.json', detail: 'Pi user MCP config (built-in MCP / pi-mcp-adapter)' },
]);

export const PI_CONFIG_CANDIDATES: readonly ConfigCandidate[] = Object.freeze([
  { path: '<root>/.pi/mcp.json', scope: 'project', format: 'json', key: 'mcpServers.ano' },
  { path: '~/.pi/agent/mcp.json', scope: 'user', format: 'json', key: 'mcpServers.ano' },
]);

export interface PiAdapterOptions {
  readonly home?: string;
  readonly root?: string;
  readonly env?: Record<string, string>;
  readonly probePaths?: readonly string[];
  readonly now?: () => string;
}

const MANAGED_START_MARKER = '<!-- ano:managed:start -->';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function splitPath(value: string | undefined): readonly string[] {
  if (typeof value !== 'string' || value.length === 0) return [];
  return value.split(delimiter).filter((part) => part.length > 0);
}

function envValue(env: Record<string, string> | undefined, key: string): string | null {
  if (env === undefined) return null;
  const value = env[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function homeFrom(env: Record<string, string> | undefined, fallback?: string): string {
  return resolve(envValue(env, 'HOME') ?? envValue(env, 'USERPROFILE') ?? fallback ?? homedir());
}

function findExecutable(name: string, probePaths: readonly string[]): string | null {
  const suffixes = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const directory of probePaths) {
    for (const suffix of suffixes) {
      const full = join(directory, `${name}${suffix}`);
      if (isFile(full)) return full;
    }
  }
  return null;
}

function commandReachable(command: string, probePaths: readonly string[]): boolean {
  if (command.includes('/') || command.includes('\\')) {
    return isFile(command) || isFile(`${command}.exe`) || isFile(`${command}.cmd`);
  }
  return findExecutable(command, probePaths) !== null;
}

function entryCommand(entry: unknown): string | null {
  if (entry === null || typeof entry !== 'object') return null;
  const command = (entry as Record<string, unknown>)['command'];
  return typeof command === 'string' && command.length > 0 ? command : null;
}

function anoEntry(): Record<string, unknown> {
  const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
  return { command: process.execPath, args: [join(packageRoot, 'dist', 'surface', 'mcp.js')] };
}

function proposedChanges(target: ClientConfigTarget, changes: readonly ClientConfigChange[]): ProposedChange[] {
  return changes.map((change) => ({
    path: target.path,
    scope: target.scope,
    key: [...change.serverPath, change.serverName].join('.'),
    operation:
      change.kind === 'add-server'
        ? 'add'
        : change.kind === 'update-server'
          ? 'update'
          : change.kind === 'remove-server'
            ? 'remove'
            : 'none',
    before: change.before,
    after: change.after,
  }));
}

function mapAuthorization(ref: ConfigInput['authorization']): ClientConfigAuthorization | string {
  if (ref === undefined || ref === null) return 'missing authorization credential';
  const statement = (ref as { readonly statement?: unknown }).statement;
  if (typeof statement !== 'string' || statement.trim().length === 0) {
    return 'authorization reference lacks the auditable statement required by the write path';
  }
  return {
    authorizationId: ref.authorizationId,
    root: ref.root,
    clientId: ref.clientId,
    scope: ref.scope,
    grantedBy: ref.grantedBy,
    statement,
    grantedAt: ref.grantedAt,
    ...(ref.revokedAt === undefined ? {} : { revokedAt: ref.revokedAt }),
  };
}

function configEnv(input: ConfigInput): Record<string, string> | undefined {
  const extra = (input as { readonly env?: unknown }).env;
  if (extra !== undefined && extra !== null && typeof extra === 'object' && !Array.isArray(extra)) {
    return extra as Record<string, string>;
  }
  return undefined;
}

interface Discovery {
  readonly path: string | null;
  readonly scope: ConfigScope | null;
  readonly exists: boolean;
  readonly resolvedEntry: unknown;
  readonly reachable: boolean;
  readonly limitations: readonly string[];
  readonly errors: readonly IsolatedError[];
}

function discoverConfig(root: string, home: string, probePaths: readonly string[], at: string): Discovery {
  const candidates: readonly { readonly scope: ConfigScope; readonly path: string; readonly allowedRoot: string }[] = [
    { scope: 'project', path: join(root, PI_PROJECT_CONFIG), allowedRoot: root },
    { scope: 'user', path: join(home, PI_USER_CONFIG), allowedRoot: home },
  ];
  const errors: IsolatedError[] = [];
  const limitations: string[] = [];

  for (const candidate of candidates) {
    if (!existsSync(candidate.path)) continue;
    try {
      const snapshot = readClientConfig({
        clientId: PI_CLIENT_ID,
        scope: candidate.scope,
        path: candidate.path,
        format: 'json',
        serverPath: [...PI_SERVER_PATH],
        serverName: PI_SERVER_NAME,
        allowedRoot: candidate.allowedRoot,
      });
      if (snapshot.anoEntry !== null) {
        const cmd = entryCommand(snapshot.anoEntry);
        const reachable = cmd !== null && commandReachable(cmd, probePaths);
        if (!reachable) limitations.push(`configured command is not reachable on PATH: ${cmd ?? '(missing)'}`);
        limitations.push('configured entry found read-only; no real stdio handshake was run during inspect');
        return {
          path: candidate.path,
          scope: candidate.scope,
          exists: true,
          resolvedEntry: redactClientConfigEntry(snapshot.anoEntry),
          reachable,
          limitations,
          errors,
        };
      }
      limitations.push(`no ano MCP entry in ${candidate.path}`);
    } catch (error) {
      errors.push({
        layer: 'configured',
        code: 'E2_CONFIG_READ_FAILED',
        message: errorMessage(error),
        at,
        source: candidate.path,
      });
    }
  }
  if (limitations.length === 0) limitations.push('no ano MCP entry found in declared Pi config paths');
  return {
    path: null,
    scope: null,
    exists: false,
    resolvedEntry: null,
    reachable: false,
    limitations,
    errors,
  };
}

export function createPiAdapter(options: PiAdapterOptions = {}): ClientAdapter {
  const now = options.now ?? (() => new Date().toISOString());

  function effectiveProbePaths(inputEnv: Record<string, string> | undefined, inputProbePaths?: readonly string[]): readonly string[] {
    if (inputProbePaths !== undefined) return inputProbePaths;
    if (options.probePaths !== undefined) return options.probePaths;
    return splitPath(inputEnv?.['PATH'] ?? options.env?.['PATH']);
  }

  function runDetect(input: DetectInput): DetectResult {
    const at = now();
    const env = input.env ?? options.env;
    const home = homeFrom(env, options.home);
    const root = resolve(input.cwd ?? options.root ?? process.cwd());
    const probePaths = effectiveProbePaths(env, input.probePaths);
    const sources: DetectionEvidence[] = [];

    const executablePath = findExecutable('pi', probePaths);
    if (executablePath !== null) {
      sources.push({
        source: 'executable:pi',
        kind: 'executable',
        executablePath,
        version: null,
        detectedAt: at,
      });
    }

    const projectConfig = join(root, PI_PROJECT_CONFIG);
    if (isFile(projectConfig)) {
      sources.push({
        source: `path:${projectConfig}`,
        kind: 'config-path',
        executablePath: null,
        version: null,
        detectedAt: at,
      });
    }

    const userConfig = join(home, PI_USER_CONFIG);
    if (isFile(userConfig)) {
      sources.push({
        source: `path:${userConfig}`,
        kind: 'config-path',
        executablePath: null,
        version: null,
        detectedAt: at,
      });
    }

    return {
      clientId: PI_CLIENT_ID,
      detected: sources.length > 0,
      executablePath,
      version: null,
      sources,
      errors: [],
    };
  }

  function resolveConfigTarget(spec: ConfigTarget, root: string, home: string): ClientConfigTarget {
    const allowedRoot = allowedRootForPath(spec.scope, { home, root });
    const path =
      typeof spec.path === 'string' && spec.path.trim().length > 0
        ? resolve(spec.path)
        : spec.scope === 'user'
          ? join(home, PI_USER_CONFIG)
          : join(root, PI_PROJECT_CONFIG);
    return {
      clientId: PI_CLIENT_ID,
      scope: spec.scope,
      path,
      format: spec.format ?? 'json',
      serverPath: [...PI_SERVER_PATH],
      serverName: PI_SERVER_NAME,
      allowedRoot,
    };
  }

  return {
    id: PI_CLIENT_ID,
    identitySources: PI_IDENTITY_SOURCES,

    async detect(input: DetectInput): Promise<DetectResult> {
      return runDetect(input);
    },

    async inspect(input: InspectInput): Promise<ClientReport> {
      const at = now();
      const env = input.env ?? options.env;
      const home = homeFrom(env, options.home);
      const root = resolve(input.root ?? input.cwd ?? options.root ?? process.cwd());
      const probePaths = effectiveProbePaths(env);
      const detect = runDetect({ ...(env === undefined ? {} : { env }), cwd: root, probePaths });
      const discovery = discoverConfig(root, home, probePaths, at);

      const foundRules: string[] = [];
      let hasManagedSection = false;
      for (const rel of PI_RULE_PATHS) {
        const full = join(root, rel);
        if (!isFile(full)) continue;
        foundRules.push(full);
        try {
          if (readFileSync(full, 'utf8').includes(MANAGED_START_MARKER)) hasManagedSection = true;
        } catch {
          // Read-only best effort.
        }
      }

      const detectedLayer: MutableLayerReports['detected'] = {
        layer: 'detected',
        code: 'E1',
        verdict: detect.detected ? 'degraded' : 'unavailable',
        evidence: detect.detected ? 'measured' : 'absent',
        at,
        version: detect.version,
        source: detect.sources[0]?.source ?? 'client:pi',
        limitations: detect.detected
          ? ['executable or config existence only; no real Pi session was executed during inspect']
          : ['no declared Pi executable or config file was found'],
        errors: detect.errors,
        details: {
          detected: detect.detected,
          executablePath: detect.executablePath,
          version: detect.version,
          sources: detect.sources,
        },
      };

      const configuredLayer: MutableLayerReports['configured'] = {
        layer: 'configured',
        code: 'E2',
        verdict: !detect.detected ? 'unavailable' : 'degraded',
        evidence: !detect.detected ? 'absent' : discovery.exists ? 'configured' : 'absent',
        at,
        version: null,
        source: discovery.path ?? 'client:pi',
        limitations: detect.detected ? discovery.limitations : ['detected prerequisite is unavailable'],
        errors: discovery.errors,
        details: {
          configPath: discovery.path,
          scope: discovery.scope,
          key: discovery.exists ? 'mcpServers.ano' : null,
          resolvedEntry: discovery.resolvedEntry,
          exists: discovery.exists,
        },
      };

      const mcpLayer: MutableLayerReports['mcp'] = {
        layer: 'mcp',
        code: 'E3',
        verdict: 'unavailable',
        evidence: 'absent',
        at,
        version: null,
        source: 'inspect:read-only',
        limitations: ['inspect is read-only; no real stdio MCP handshake was run'],
        errors: [],
        details: { transport: 'stdio', protocolVersion: null, serverInfo: null, latencyMs: null, startedAt: null },
      };

      const toolsLayer: MutableLayerReports['tools'] = {
        layer: 'tools',
        code: 'E4',
        verdict: 'unavailable',
        evidence: 'absent',
        at,
        version: null,
        source: 'inspect:read-only',
        limitations: ['tools/list was not called during inspect'],
        errors: [],
        details: { count: 0, names: [], missing: [...MCP_TOOL_NAMES], extra: [] },
      };

      const briefLayer: BriefLayerReport = {
        layer: 'brief',
        code: 'E5',
        verdict: 'unavailable',
        evidence: 'absent',
        at,
        version: null,
        source: 'inspect:read-only',
        limitations: ['brief was not called during inspect'],
        errors: [],
        details: { schema: null, hasProjectContext: false, takeoverProjection: false, hostCapability: null },
      };

      const instructionsLayer: InstructionsLayerReport = {
        layer: 'instructions',
        code: 'E6',
        verdict: !detect.detected ? 'unavailable' : 'degraded',
        evidence: !detect.detected ? 'absent' : foundRules.length > 0 ? 'measured' : 'absent',
        at,
        version: null,
        source: foundRules[0] ?? 'client:pi',
        limitations: !detect.detected
          ? ['detected prerequisite is unavailable']
          : ['rule detection is read-only; presence does not prove Pi loaded the file'],
        errors: [],
        details: { rulePaths: foundRules, formatVersion: null, hasManagedSection, readOnly: true },
      };

      const orchestrationLayer: OrchestrationLayerReport = {
        layer: 'orchestration',
        code: 'E7',
        verdict: 'degraded',
        evidence: 'assumed',
        at,
        version: null,
        source: 'adr-018:explicit-workflow-fallback',
        limitations: [
          'Pi supports built-in MCP (.pi/mcp.json) and third-party extensions (e.g. pi-mcp-adapter), but no automatic ANO DAG dispatch is claimed',
        ],
        errors: [],
        details: { publicApi: null, documented: false, mode: 'explicit-workflow', measured: false },
      };

      const historyLayer: HistoryLayerReport = {
        layer: 'history',
        code: 'E8',
        verdict: 'unavailable',
        evidence: 'absent',
        at,
        version: null,
        source: 'adr-007:no-authorized-sample',
        limitations: [
          'requires an authorized sample or public format; synthetic fixtures do not upgrade this layer',
          'real session content and secrets are never read',
        ],
        errors: [],
        details: { source: null, formatVersion: null, sampleAuthorized: false, parsedRecords: 0, privacy: 'not-read' },
      };

      const outputInterceptionLayer: OutputInterceptionLayerReport = {
        layer: 'output-interception',
        code: 'E9',
        verdict: 'unavailable',
        evidence: 'absent',
        at,
        version: null,
        source: 'adr-007:no-public-interface',
        limitations: ['no public Pi output-interception interface is claimed; tool-level extensions are not output interception'],
        errors: [],
        details: { publicApi: null, hooksAreToolLevel: true, configured: false, measured: false },
      };

      const layers: MutableLayerReports = {
        detected: detectedLayer,
        configured: configuredLayer,
        mcp: mcpLayer,
        tools: toolsLayer,
        brief: briefLayer,
        instructions: instructionsLayer,
        orchestration: orchestrationLayer,
        history: historyLayer,
        'output-interception': outputInterceptionLayer,
      };
      const coreVerdict: ClientVerdict = weakestVerdict(CORE_LAYERS.map((layer) => layers[layer].verdict));
      const limitations: string[] = [
        'Pi supports built-in MCP (.pi/mcp.json / ~/.pi/agent/mcp.json) and third-party MCP extensions (e.g. pi-mcp-adapter)',
        'inspect is read-only and performs no stdio handshake; mcp/tools/brief stay unmeasured',
      ];
      for (const layer of EXTENSION_LAYERS) {
        const entry = layers[layer];
        if (entry.verdict === 'unavailable') {
          limitations.push(`${layer} unavailable: ${entry.limitations[0] ?? 'not measured'}`);
        }
      }

      return {
        schema: CLIENT_REPORT_SCHEMA,
        clientId: PI_CLIENT_ID,
        alias: null,
        status: !detect.detected ? 'unavailable' : coreVerdict === 'validated' ? 'ready' : 'degraded',
        coreVerdict,
        layers,
        generatedAt: at,
        limitations,
        errors: [...detect.errors, ...discovery.errors],
      };
    },

    async config(input: ConfigInput): Promise<ConfigResult> {
      const env = configEnv(input) ?? options.env;
      const home = homeFrom(env, options.home);
      const root = resolve(input.root ?? options.root ?? process.cwd());
      const target = resolveConfigTarget(input.target, root, home);
      const entry = anoEntry();
      let plan;
      try {
        plan = planClientConfig(target, entry);
      } catch (error) {
        return {
          mode: 'dry-run',
          changes: [],
          backupPlan: null,
          warnings: [`config plan failed: ${errorMessage(error)}; zero write`],
        };
      }
      const changes = proposedChanges(target, plan.changes);
      const backupPlan =
        plan.changed && plan.afterHash !== null
          ? { backupId: `planned:${plan.afterHash.slice(0, 16)}`, path: target.path, hashAlgorithm: 'sha256' as const }
          : null;
      if (input.mode !== 'apply') {
        return { mode: 'dry-run', changes, backupPlan, warnings: [...plan.warnings] };
      }
      const authorization = mapAuthorization(input.authorization);
      if (typeof authorization === 'string') {
        return {
          mode: 'dry-run',
          changes,
          backupPlan,
          warnings: [...plan.warnings, `apply refused (${authorization}); dry-run only`],
        };
      }
      try {
        const applied = applyClientConfig(target, entry, {
          mode: 'apply',
          confirm: true,
          authorization,
          backup: input.backup ?? true,
          root,
          probePaths: effectiveProbePaths(env),
        });
        if (!applied.applied) {
          const reason = applied.changed
            ? 'apply refused; dry-run only'
            : 'configuration already matches the desired entry; zero write';
          return {
            mode: 'dry-run',
            changes,
            backupPlan,
            warnings: [...plan.warnings, ...applied.warnings, reason],
          };
        }
        return {
          mode: 'apply',
          backupId: applied.backupId ?? '',
          backupHash: applied.backupHash ?? '',
          beforeHash: applied.beforeHash ?? '',
          afterHash: applied.afterHash ?? '',
          changes,
          restoredOnFailure: applied.restoredOnFailure,
        };
      } catch (error) {
        return {
          mode: 'dry-run',
          changes,
          backupPlan,
          warnings: [...plan.warnings, `apply failed: ${errorMessage(error)}; zero write`],
        };
      }
    },

    async verify(input: VerifyInput): Promise<VerifyResult> {
      return verifyStdioMcp(input);
    },
  };
}

export const piAdapter: ClientAdapter = createPiAdapter();
