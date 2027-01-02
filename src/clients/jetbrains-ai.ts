/**
 * JetBrains AI client adapter (ADR-008 §3/§5/§6, updated by ADR-018 S4).
 *
 * Official documentation (verified 2027-01-02):
 * - JetBrains AI Assistant IDE plugin supports custom STDIO/Streamable HTTP/SSE
 *   MCP servers configured in IDE Settings (`Settings | Tools | AI Assistant |
 *   Model Context Protocol (MCP)`, project or global JSON `mcpServers`;
 *   `https://www.jetbrains.com/help/ai-assistant/mcp.html`).
 * - JetBrains Junie CLI reads project `<root>/.junie/mcp/mcp.json` and user
 *   `~/.junie/mcp/mcp.json` with top-level `mcpServers`
 *   (`https://junie.jetbrains.com/docs/junie-cli-mcp-configuration.html`).
 * - JetBrains AI Free includes 3 AI credits per 30 days on IDEs 2025.1+
 *   (excluding Community Editions and Android Studio).
 *
 * Hard boundaries:
 * - read-only by default; `config()` targets `.junie/mcp/mcp.json` (project)
 *   or `~/.junie/mcp/mcp.json` (user) through `src/clients/config.ts` with
 *   `allowedRootForPath`; IDE AI Assistant UI settings are never guessed;
 * - `inspect()` redacts config entries via `redactClientConfigEntry`, never
 *   spawns configured commands, and never treats code completion as agent
 *   takeover.
 */

import { existsSync, statSync } from 'node:fs';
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

export const JETBRAINS_AI_SERVER_NAME = 'ano';
export const JETBRAINS_AI_SERVER_PATH = ['mcpServers'] as const;
export const JETBRAINS_AI_PROJECT_CONFIG = join('.junie', 'mcp', 'mcp.json');
export const JETBRAINS_AI_USER_CONFIG = join('.junie', 'mcp', 'mcp.json');

/**
 * Read-only identity sources matching the `jetbrains-ai` registry descriptor.
 */
export const JETBRAINS_AI_IDENTITY_SOURCES: readonly IdentitySource[] = Object.freeze([
  { kind: 'executable', value: 'junie', detail: 'JetBrains Junie CLI（官方 MCP 文档，未实测）' },
  { kind: 'config-path', value: '<root>/.junie/mcp/mcp.json', detail: 'Junie CLI 项目级 MCP 配置（官方 MCP 文档，未实测）' },
  { kind: 'config-path', value: '~/.junie/mcp/mcp.json', detail: 'Junie CLI 用户级 MCP 配置（官方 MCP 文档，未实测）' },
]);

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

function homeFrom(env: Record<string, string> | undefined): string {
  return resolve(envValue(env, 'HOME') ?? envValue(env, 'USERPROFILE') ?? homedir());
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

function configEnv(input: ConfigInput): Record<string, string> | undefined {
  const extra = (input as { readonly env?: unknown }).env;
  if (extra !== undefined && extra !== null && typeof extra === 'object' && !Array.isArray(extra)) {
    return extra as Record<string, string>;
  }
  return undefined;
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

interface Discovery {
  readonly path: string | null;
  readonly scope: ConfigScope | null;
  readonly exists: boolean;
  readonly resolvedEntry: unknown;
  readonly limitations: readonly string[];
  readonly errors: readonly IsolatedError[];
}

function runDetect(input: DetectInput): DetectResult {
  const at = new Date().toISOString();
  const env = input.env;
  const home = homeFrom(env);
  const root = resolve(input.cwd ?? process.cwd());
  const probePaths = input.probePaths ?? splitPath(env?.['PATH']);
  const sources: DetectionEvidence[] = [];

  const executablePath = findExecutable('junie', probePaths);
  if (executablePath !== null) {
    sources.push({
      source: 'executable:junie',
      kind: 'executable',
      executablePath,
      version: null,
      detectedAt: at,
    });
  }

  const projectConfig = join(root, JETBRAINS_AI_PROJECT_CONFIG);
  if (isFile(projectConfig)) {
    sources.push({
      source: `path:${projectConfig}`,
      kind: 'config-path',
      executablePath: null,
      version: null,
      detectedAt: at,
    });
  }

  const userConfig = join(home, JETBRAINS_AI_USER_CONFIG);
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
    clientId: 'jetbrains-ai',
    detected: sources.length > 0,
    executablePath,
    version: null,
    sources,
    errors: [],
  };
}

function discoverConfig(root: string, home: string, probePaths: readonly string[], at: string): Discovery {
  const candidates: readonly { readonly scope: ConfigScope; readonly path: string; readonly allowedRoot: string }[] = [
    { scope: 'project', path: join(root, JETBRAINS_AI_PROJECT_CONFIG), allowedRoot: root },
    { scope: 'user', path: join(home, JETBRAINS_AI_USER_CONFIG), allowedRoot: home },
  ];
  const errors: IsolatedError[] = [];
  const limitations: string[] = [];

  for (const candidate of candidates) {
    if (!existsSync(candidate.path)) continue;
    try {
      const snapshot = readClientConfig({
        clientId: 'jetbrains-ai',
        scope: candidate.scope,
        path: candidate.path,
        format: 'json',
        serverPath: [...JETBRAINS_AI_SERVER_PATH],
        serverName: JETBRAINS_AI_SERVER_NAME,
        allowedRoot: candidate.allowedRoot,
      });
      if (snapshot.anoEntry !== null) {
        const cmd = entryCommand(snapshot.anoEntry);
        if (cmd === null || !commandReachable(cmd, probePaths)) {
          limitations.push(`configured command is not reachable on PATH: ${cmd ?? '(missing)'}`);
        }
        limitations.push('configured entry found read-only; no real stdio handshake was run during inspect');
        return {
          path: candidate.path,
          scope: candidate.scope,
          exists: true,
          resolvedEntry: redactClientConfigEntry(snapshot.anoEntry),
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
  if (limitations.length === 0) {
    limitations.push('no ano MCP entry found in .junie/mcp/mcp.json; IDE AI Assistant MCP settings are GUI-managed and not guessed');
  }
  return {
    path: null,
    scope: null,
    exists: false,
    resolvedEntry: null,
    limitations,
    errors,
  };
}

function buildReport(at: string, detect: DetectResult, discovery: Discovery): ClientReport {
  const limitations: string[] = [
    'JetBrains AI Assistant documents custom STDIO/HTTP MCP in IDE Settings (GUI-managed) and Junie CLI reads .junie/mcp/mcp.json; real session is unmeasured',
    'JetBrains AI completion/chat capability is not ANO agent takeover and is never reported as such',
    'inspect is read-only and performs no stdio handshake; mcp/tools/brief stay unmeasured',
  ];

  const detected: MutableLayerReports['detected'] = {
    layer: 'detected',
    code: 'E1',
    verdict: detect.detected ? 'degraded' : 'unavailable',
    evidence: detect.detected ? 'measured' : 'absent',
    at,
    version: detect.version,
    source: detect.sources[0]?.source ?? 'client:jetbrains-ai',
    limitations: detect.detected
      ? ['Junie CLI or .junie/mcp/mcp.json existence only; IDE plugin settings are not guessed']
      : ['no declared Junie CLI binary or .junie/mcp/mcp.json was found; IDE settings are not guessed'],
    errors: detect.errors,
    details: {
      detected: detect.detected,
      executablePath: detect.executablePath,
      version: detect.version,
      sources: detect.sources,
    },
  };

  const configured: MutableLayerReports['configured'] = {
    layer: 'configured',
    code: 'E2',
    verdict: !detect.detected ? 'unavailable' : 'degraded',
    evidence: !detect.detected ? 'absent' : discovery.exists ? 'configured' : 'absent',
    at,
    version: null,
    source: discovery.path ?? 'client:jetbrains-ai',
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

  const mcp: MutableLayerReports['mcp'] = {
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

  const tools: MutableLayerReports['tools'] = {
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

  const brief: BriefLayerReport = {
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

  const instructions: InstructionsLayerReport = {
    layer: 'instructions',
    code: 'E6',
    verdict: 'unavailable',
    evidence: 'absent',
    at,
    version: null,
    source: 'adr-008:no-declared-rule-file',
    limitations: ['no public JetBrains AI rule/instruction file is declared; the path is not guessed'],
    errors: [],
    details: { rulePaths: [], formatVersion: null, hasManagedSection: false, readOnly: true },
  };

  const orchestration: OrchestrationLayerReport = {
    layer: 'orchestration',
    code: 'E7',
    verdict: 'degraded',
    evidence: 'assumed',
    at,
    version: null,
    source: 'adr-008:explicit-workflow-fallback',
    limitations: [
      'no public JetBrains AI subagent/dispatch interface was verified',
      'explicit manual workflow inside the IDE plugin or Junie CLI only; automatic ANO DAG dispatch is not claimed',
    ],
    errors: [],
    details: { publicApi: null, documented: false, mode: 'explicit-workflow', measured: false },
  };

  const history: HistoryLayerReport = {
    layer: 'history',
    code: 'E8',
    verdict: 'unavailable',
    evidence: 'absent',
    at,
    version: null,
    source: 'adr-008:no-authorized-sample',
    limitations: [
      'requires an authorized sample or a public format; synthetic fixtures do not upgrade this layer',
      'real session content and secrets are never read',
    ],
    errors: [],
    details: { source: null, formatVersion: null, sampleAuthorized: false, parsedRecords: 0, privacy: 'not-read' },
  };

  const outputInterception: OutputInterceptionLayerReport = {
    layer: 'output-interception',
    code: 'E9',
    verdict: 'unavailable',
    evidence: 'absent',
    at,
    version: null,
    source: 'adr-008:no-public-interface',
    limitations: [
      'no public JetBrains AI output-interception interface was verified',
      'tool-level hooks are not output interception',
    ],
    errors: [],
    details: { publicApi: null, hooksAreToolLevel: true, configured: false, measured: false },
  };

  const layers: MutableLayerReports = {
    detected,
    configured,
    mcp,
    tools,
    brief,
    instructions,
    orchestration,
    history,
    'output-interception': outputInterception,
  };
  const coreVerdict: ClientVerdict = weakestVerdict(CORE_LAYERS.map((layer) => layers[layer].verdict));
  for (const layer of EXTENSION_LAYERS) {
    const report = layers[layer];
    if (report.verdict === 'unavailable') {
      limitations.push(`${layer} unavailable: ${report.limitations[0] ?? 'not measured'}`);
    }
  }
  return {
    schema: CLIENT_REPORT_SCHEMA,
    clientId: 'jetbrains-ai',
    alias: null,
    status: !detect.detected ? 'unavailable' : coreVerdict === 'validated' ? 'ready' : 'degraded',
    coreVerdict,
    layers,
    generatedAt: at,
    limitations,
    errors: [...detect.errors, ...discovery.errors],
  };
}

function resolveConfigTarget(spec: ConfigTarget, root: string, home: string): ClientConfigTarget {
  const allowedRoot = allowedRootForPath(spec.scope, { home, root });
  const path =
    typeof spec.path === 'string' && spec.path.trim().length > 0
      ? resolve(spec.path)
      : spec.scope === 'user'
        ? join(home, JETBRAINS_AI_USER_CONFIG)
        : join(root, JETBRAINS_AI_PROJECT_CONFIG);
  return {
    clientId: 'jetbrains-ai',
    scope: spec.scope,
    path,
    format: spec.format ?? 'json',
    serverPath: [...JETBRAINS_AI_SERVER_PATH],
    serverName: JETBRAINS_AI_SERVER_NAME,
    allowedRoot,
  };
}

export const jetbrainsAiAdapter: ClientAdapter = {
  id: 'jetbrains-ai',
  identitySources: JETBRAINS_AI_IDENTITY_SOURCES,

  async detect(input: DetectInput): Promise<DetectResult> {
    return runDetect(input);
  },

  async inspect(input: InspectInput): Promise<ClientReport> {
    const at = new Date().toISOString();
    const env = input.env;
    const home = homeFrom(env);
    const root = resolve(input.root ?? input.cwd ?? process.cwd());
    const probePaths = splitPath(env?.['PATH']);
    const detect = runDetect({ ...(env === undefined ? {} : { env }), cwd: root, probePaths });
    const discovery = discoverConfig(root, home, probePaths, at);
    return buildReport(at, detect, discovery);
  },

  async config(input: ConfigInput): Promise<ConfigResult> {
    const env = configEnv(input);
    const home = homeFrom(env);
    const root = resolve(input.root ?? process.cwd());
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
