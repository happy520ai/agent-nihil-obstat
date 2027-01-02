/**
 * Client registry (T-080, extended by T-092 / ADR-008 and ADR-018 S4).
 *
 * Registers the 24 canonical clients: the 21 ADR-008 §3 tools plus the three
 * M11 legacy non-catalog clients (`opencode`/`pi`/`zcode`). The registry is
 * pure metadata: it never probes the filesystem, spawns processes or reads
 * configuration content. Unknown ids are rejected.
 *
 * ADR-018 S4: every descriptor carries an explicit `support` record
 * (`tested` / `untested` / `unsupported`) with `testedAt` and `clientVersion`.
 * Evidence older than 90 days automatically resolves to `needs-retest` (需重测).
 * Clients without an open local MCP interface or free tier (`codegeex`,
 * `tabnine`, `replit-agent`) are explicitly marked `unsupported` rather than
 * claimed as supported or pending verification.
 */

import {
  CLIENT_ALIAS_TARGET,
  CLIENT_IDS,
  CLIENT_SUPPORT_LABELS,
  CLIENT_SUPPORT_MAX_AGE_DAYS,
  CLIENT_SUPPORT_MAX_AGE_MS,
  type ClientDescriptor,
  type ClientId,
  type ClientSupportMetadata,
  type ClientUiSurfaceMetadata,
  type ConfigCandidate,
  type ConfigFormat,
  type ConfigScope,
  type EffectiveClientSupportStatus,
  type IdentitySource,
  type IdentitySourceKind,
  type ResolvedClientSupport,
} from './types.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

export class UnknownClientError extends Error {
  readonly clientId: string;

  constructor(clientId: string) {
    super(`unknown client id: ${clientId}`);
    this.name = 'UnknownClientError';
    this.clientId = clientId;
  }
}

function executable(value: string, detail: string | null = null): IdentitySource {
  return { kind: 'executable' as IdentitySourceKind, value, detail };
}

function configPath(value: string, detail: string | null = null): IdentitySource {
  return { kind: 'config-path' as IdentitySourceKind, value, detail };
}

function env(name: string, detail: string | null = null): IdentitySource {
  return { kind: 'env' as IdentitySourceKind, value: name, detail };
}

function candidate(
  path: string,
  scope: ConfigScope,
  format: ConfigFormat,
  key: string,
): ConfigCandidate {
  return { path, scope, format, key };
}

function untestedSupport(reason: string | null = null): ClientSupportMetadata {
  return {
    status: 'untested',
    testedAt: null,
    clientVersion: null,
    reason,
    evidence: [],
  };
}

function unsupportedSupport(reason: string, evidence: readonly string[] = ['docs/client-free-tiers.md']): ClientSupportMetadata {
  return {
    status: 'unsupported',
    testedAt: null,
    clientVersion: null,
    reason,
    evidence,
  };
}

function testedSupport(
  testedAt: string,
  clientVersion: string,
  reason: string,
  evidence: readonly string[],
): ClientSupportMetadata {
  return {
    status: 'tested',
    testedAt,
    clientVersion,
    reason,
    evidence,
  };
}

/**
 * M25/T-203: no documented host UI surface. This is the explicit `none` label,
 * not a measurement and not a claim that the host has no UI at all.
 */
const NO_UI_SURFACE: ClientUiSurfaceMetadata = {
  status: 'none',
  surfaces: [],
  limitations: [
    'no documented ANO host UI surface for this client; the independent UI resolver falls back by product form and interface evidence',
    'an absent UI declaration is not a runtime measurement of the host UI',
  ],
};

/**
 * M25/T-203: the only documented host UI surface in current scope. ZCode's
 * plugin manifest (`ui.surfaces`) and MCP Apps `ui://` resource document a
 * session sidepanel for Desktop local workspaces; nothing is measured here.
 */
const ZCODE_SESSION_PANEL_UI_SURFACE: ClientUiSurfaceMetadata = {
  status: 'documented',
  surfaces: [
    {
      kind: 'zcode-session-panel',
      status: 'documented',
      source: 'zcode-official-plugin-docs:ui.surfaces + MCP Apps ui:// resource',
      limitations: [
        'documented only; no runtime measurement of the ZCode panel exists in this repository',
        'documented scope is the ZCode Desktop local-workspace session sidepanel; editor-docked, web, mobile and remote-workspace panels are not claimed',
        'a documented panel never upgrades ANO MCP, coreVerdict or the nine capability layers',
      ],
    },
  ],
  limitations: [
    'documented but unmeasured: the UI verdict stays degraded/assumed until a real host runtime measurement is recorded',
    'the panel is a presentation surface only; it performs no writes and grants no authorization',
  ],
};

/**
 * Declared sources only. Every entry is a probe candidate, not a verified
 * fact; local verification stays `unverified` until a real probe runs.
 *
 * Order matches `CLIENT_IDS` so the default doctor report and the id list stay
 * aligned.
 */
const DESCRIPTORS: readonly ClientDescriptor[] = [
  {
    id: 'claude-code',
    alias: 'cloudcode',
    identityStatus: 'declared',
    identitySources: [
      executable('claude', 'Claude Code CLI on PATH'),
      configPath('~/.claude/', 'user configuration directory'),
      configPath('CLAUDE.md', 'project instruction file'),
    ],
    configCandidates: [
      candidate('~/.claude/settings.json', 'user', 'json', 'mcpServers.ano'),
      candidate('~/.claude.json', 'user', 'json', 'mcpServers.ano'),
      candidate('<root>/.mcp.json', 'project', 'json', 'mcpServers.ano'),
    ],
    rulePaths: ['CLAUDE.md'],
    notes: ['cloudcode is reported under claude-code with alias=cloudcode'],
    uiSurface: NO_UI_SURFACE,
    support: untestedSupport('installed locally; pending S4 real-session 7-tool and interrupt/resume test'),
    productForms: ['cli'],
    interfaceCarriers: ['mcp', 'rules'],
    officialSources: ['https://code.claude.com/docs'],
    initialVerdict: 'unverified',
  },
  {
    id: 'github-copilot',
    alias: null,
    identityStatus: 'declared',
    identitySources: [
      executable('copilot', 'GitHub Copilot CLI（待核实）'),
      configPath('~/.copilot/mcp-config.json', 'MCP 配置候选（待核实）'),
      configPath('~/.copilot/copilot-instructions.md', '指令文件候选（待核实）'),
    ],
    configCandidates: [
      candidate('~/.copilot/mcp-config.json', 'user', 'json', 'mcpServers.ano'),
      candidate('<root>/.mcp.json', 'project', 'json', 'mcpServers.ano'),
    ],
    rulePaths: [
      '~/.copilot/copilot-instructions.md',
      '~/.copilot/instructions',
      '.github/copilot-instructions.md',
      '.github/instructions',
    ],
    notes: [
      'ADR-008 §3：IDE 插件 + CLI + 云端 agent；配置路径为探测候选，待核实',
      'T-101 修正：补齐工作区 `.mcp.json` 候选与仓库级 `.github/` 指令路径（E1）',
      '初始 verdict=unverified：未实测，能力层默认 unavailable',
    ],
    uiSurface: NO_UI_SURFACE,
    support: untestedSupport('Copilot Free tier and custom local MCP confirmed (2027-01-02); not yet tested in a real session'),
    productForms: ['ide-plugin', 'cli', 'cloud-service'],
    interfaceCarriers: ['mcp', 'rules'],
    officialSources: [
      'https://docs.github.com/en/copilot',
      'https://docs.github.com/en/copilot/concepts/copilot-surfaces/copilot-cli',
      'https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers',
    ],
    initialVerdict: 'unverified',
  },
  {
    id: 'cursor',
    alias: null,
    identityStatus: 'declared',
    identitySources: [
      executable('cursor', 'Cursor CLI on PATH'),
      configPath('~/.cursor/', 'user configuration directory'),
      configPath('.cursor/rules', 'project rule directory'),
    ],
    configCandidates: [
      candidate('~/.cursor/mcp.json', 'user', 'json', 'mcpServers.ano'),
      candidate('<root>/.cursor/mcp.json', 'project', 'json', 'mcpServers.ano'),
    ],
    rulePaths: ['.cursorrules', '.cursor/rules'],
    notes: [
      'Cursor was renamed Grok Build on 2026-11-30; `.cursor/mcp.json` remains supported by both Agents Window and Grok Build TUI',
    ],
    uiSurface: NO_UI_SURFACE,
    support: untestedSupport('Free plan and `.cursor/mcp.json` confirmed (2027-01-02); not yet tested in a real session'),
    productForms: ['editor'],
    interfaceCarriers: ['mcp', 'rules'],
    officialSources: [
      'https://cursor.com/docs',
      'https://docs.grok.com/build/agents-window/mcp',
      'https://grok.com/news/cursor-is-now-grok-build',
    ],
    initialVerdict: 'unverified',
  },
  {
    id: 'codex',
    alias: null,
    identityStatus: 'declared',
    identitySources: [
      executable('codex', 'Codex CLI on PATH'),
      configPath('~/.codex/', 'user configuration directory'),
      configPath('AGENTS.md', 'project instruction file'),
    ],
    configCandidates: [candidate('~/.codex/config.toml', 'user', 'toml', 'mcp_servers.ano')],
    rulePaths: ['AGENTS.md'],
    notes: [],
    uiSurface: NO_UI_SURFACE,
    support: {
      status: 'tested',
      testedAt: '2027-01-02',
      clientVersion: 'codex-cli 0.167.2',
      reason: '2027-01-02 在临时 Git 项目经会话级 -c 覆盖实测通过全部 7 个 MCP 工具与中断后恢复任务',
      evidence: ['docs/evidence/client-real-matrix.json'],
    },
    productForms: ['cli'],
    interfaceCarriers: ['mcp', 'rules'],
    officialSources: ['https://developers.openai.com/codex/cli/'],
    initialVerdict: 'unverified',
  },
  {
    id: 'trae',
    alias: null,
    identityStatus: 'declared',
    identitySources: [configPath('.trae/mcp.json', 'project MCP config（官方 Trae 文档，E1）')],
    configCandidates: [candidate('<root>/.trae/mcp.json', 'project', 'json', 'mcpServers.ano')],
    rulePaths: [],
    notes: [
      'ADR-008 §3：编辑器 + 云端 Web；T-101 按官方文档补齐项目级 `.trae/mcp.json` 候选（E1）',
      '全局 `mcp.json` 目录未公开，不声明 user 候选、不猜路径',
      '初始 verdict=unverified：接口已公开核实（E1），未实测',
    ],
    uiSurface: NO_UI_SURFACE,
    support: untestedSupport('Free plan and project `.trae/mcp.json` confirmed (2027-01-02); GUI-only manual test pending'),
    productForms: ['editor', 'cloud-service'],
    interfaceCarriers: ['mcp'],
    officialSources: ['https://www.trae.ai/', 'https://docs.trae.cn/', 'https://work.trae.ai'],
    initialVerdict: 'unverified',
  },
  {
    id: 'antigravity',
    alias: null,
    identityStatus: 'declared',
    identitySources: [
      executable('agy', 'Antigravity CLI（待核实）'),
      configPath('~/.gemini/config/mcp_config.json', 'MCP 配置候选（待核实）'),
      configPath('<root>/.agents/mcp_config.json', '工作区 MCP 配置候选（待核实）'),
    ],
    configCandidates: [
      candidate('~/.gemini/config/mcp_config.json', 'user', 'json', 'mcpServers.ano'),
      candidate('<root>/.agents/mcp_config.json', 'project', 'json', 'mcpServers.ano'),
    ],
    rulePaths: [],
    notes: [
      'ADR-008 §3：编辑器 + CLI + SDK + 云端 App；CLI `agy` 与配置路径待核实',
      '初始 verdict=unverified：未实测，能力层默认 unavailable',
    ],
    uiSurface: NO_UI_SURFACE,
    support: untestedSupport('installed locally (`agy`); pending S4 real-session test'),
    productForms: ['editor', 'cli', 'cloud-service'],
    interfaceCarriers: ['mcp', 'plugin', 'cli'],
    officialSources: [
      'https://antigravity.google/',
      'https://antigravity.google/docs/mcp/',
      'https://antigravity.google/docs/plugins/',
    ],
    initialVerdict: 'unverified',
  },
  {
    id: 'replit-agent',
    alias: null,
    identityStatus: 'declared',
    identitySources: [],
    configCandidates: [],
    rulePaths: [],
    notes: [
      'S4 核实（2027-01-02）：Replit 已有官方 MCP 文档（connect-via-mcp），但自定义 MCP 仅支持远程 URL，不支持启动本地 stdio 服务',
      '2026-11 起免费 Starter 版不再对新用户开放（仅 3 天 Core 试用）；按 ADR-018 标记为不支持（未实测，云端能力不冒充本地接管）',
    ],
    uiSurface: NO_UI_SURFACE,
    support: unsupportedSupport(
      'official custom MCP is remote URL-only (no local stdio process) and free Starter tier closed to new builders in 2026-11; dropped under ADR-018',
    ),
    productForms: ['cloud-service'],
    interfaceCarriers: ['mcp'],
    officialSources: [
      'https://replit.com/site/agent',
      'https://docs.replit.com/features/mcp/overview',
      'https://docs.replit.com/build/connect-via-mcp',
      'https://docs.replit.com/billing/plans/starter-plan',
    ],
    initialVerdict: 'unavailable',
  },
  {
    id: 'cline',
    alias: null,
    identityStatus: 'declared',
    identitySources: [
      configPath('~/.cline/data/settings/cline_mcp_settings.json', 'MCP 设置候选（待核实）'),
      env('CLINE_MCP_SETTINGS_PATH', 'MCP 设置路径覆写环境变量（待核实）'),
    ],
    configCandidates: [
      candidate('~/.cline/data/settings/cline_mcp_settings.json', 'user', 'json', 'mcpServers.ano'),
    ],
    rulePaths: [],
    notes: [
      'ADR-008 §3：IDE 插件 + CLI；配置路径待核实',
      'S4 核实（2027-01-02）：开源免费，支持 `cline mcp add`，但 Cline 账号/额度 2027-01-15 停用，需自备模型密钥或本地模型',
      '初始 verdict=unverified：未实测，能力层默认 unavailable',
    ],
    uiSurface: NO_UI_SURFACE,
    support: untestedSupport('open-source free client with custom MCP confirmed (2027-01-02); requires BYOK or local model after 2027-01-15'),
    productForms: ['ide-plugin', 'cli'],
    interfaceCarriers: ['mcp'],
    officialSources: [
      'https://cline.bot/',
      'https://docs.cline.bot/mcp/mcp-overview',
      'https://docs.cline.bot/joining-replit',
    ],
    initialVerdict: 'unverified',
  },
  {
    id: 'kilo-code',
    alias: null,
    identityStatus: 'declared',
    identitySources: [
      executable('kilo', 'Kilo Code CLI（待核实）'),
      configPath('~/.config/kilo/kilo.jsonc', 'MCP 配置候选（待核实）'),
    ],
    configCandidates: [
      candidate('~/.config/kilo/kilo.jsonc', 'user', 'jsonc', 'mcp.ano'),
      candidate('<root>/kilo.jsonc', 'project', 'jsonc', 'mcp.ano'),
      candidate('<root>/.kilo/kilo.jsonc', 'project', 'jsonc', 'mcp.ano'),
    ],
    rulePaths: [],
    notes: [
      'ADR-008 §3：IDE 插件 + CLI；配置路径待核实',
      '初始 verdict=unverified：未实测，能力层默认 unavailable',
    ],
    uiSurface: NO_UI_SURFACE,
    support: untestedSupport('open-source free client and `kilo-auto/free` with JSONC MCP config confirmed (2027-01-02); not yet tested'),
    productForms: ['ide-plugin', 'cli'],
    interfaceCarriers: ['mcp', 'cli'],
    officialSources: [
      'https://kilo.ai/',
      'https://github.com/Kilo-Org/kilocode',
      'https://kilo.ai/docs/automate/mcp/using-in-kilo-code',
    ],
    initialVerdict: 'unverified',
  },
  {
    id: 'hermes-agent',
    alias: null,
    identityStatus: 'declared',
    identitySources: [
      executable('hermes', 'Hermes Agent CLI（待核实）'),
      configPath('~/.hermes/config.yaml', '配置候选（YAML，待核实）'),
      configPath('~/.hermes/SOUL.md', '规则文件候选（待核实）'),
    ],
    configCandidates: [candidate('~/.hermes/config.yaml', 'user', 'yaml', 'mcp_servers.ano')],
    rulePaths: ['~/.hermes/SOUL.md'],
    notes: [
      'ADR-008 §3 / S4.3：CLI + 桌面 App + 云端 Portal；配置载体为 YAML（~/.hermes/config.yaml, mcp_servers），由注释保留 YAML 写入路径维护',
      '初始 verdict=unverified：未实测，能力层默认 unavailable',
    ],
    uiSurface: NO_UI_SURFACE,
    support: untestedSupport('installed locally (`hermes`); pending S4 YAML/CLI config and real-session test'),
    productForms: ['cli', 'desktop-app', 'cloud-service'],
    interfaceCarriers: ['mcp', 'rules', 'cli'],
    officialSources: [
      'https://hermes-agent.nousresearch.com/',
      'https://github.com/NousResearch/hermes-agent',
    ],
    initialVerdict: 'unverified',
  },
  {
    id: 'openclaw',
    alias: null,
    identityStatus: 'declared',
    identitySources: [
      executable('openclaw', 'OpenClaw CLI on PATH'),
      configPath('~/.openclaw/openclaw.json', 'OpenClaw 用户配置（E1: docs.openclaw.ai/tools/mcp）'),
    ],
    configCandidates: [candidate('~/.openclaw/openclaw.json', 'user', 'json', 'mcp.servers.ano')],
    rulePaths: [],
    notes: [
      'ADR-008 §3：自托管代理框架 / CLI / 桌面 App；T-095 E1 核实 `mcp.servers.<name>` 键，未实测',
      'T-101 修正：补配置候选；接口按 E1 记录但能力层未握手，绝不 validated',
      '初始 verdict=unverified：未实测，能力层默认 unavailable',
    ],
    uiSurface: NO_UI_SURFACE,
    support: untestedSupport('installed locally (`openclaw`); pending S4 real-session test'),
    productForms: ['agent-framework', 'cli', 'desktop-app'],
    interfaceCarriers: ['mcp', 'plugin'],
    officialSources: [
      'https://openclaw.ai/',
      'https://github.com/openclaw/openclaw',
      'https://docs.openclaw.ai/',
    ],
    initialVerdict: 'unverified',
  },
  {
    id: 'zed',
    alias: null,
    identityStatus: 'declared',
    identitySources: [
      configPath('~/.config/zed/settings.json', 'Agent Settings 候选（路径待核实）'),
      configPath('~/AppData/Roaming/Zed/settings.json', 'Windows Agent Settings 候选（路径待核实）'),
      configPath('~/Library/Application Support/Zed/settings.json', 'macOS Agent Settings 候选（路径待核实）'),
    ],
    configCandidates: [candidate('~/.config/zed/settings.json', 'user', 'json', 'context_servers.ano')],
    rulePaths: [],
    notes: [
      'ADR-008 §3：编辑器；settings 文件路径官方未明示，待核实',
      '初始 verdict=unverified：未实测，能力层默认 unavailable',
    ],
    uiSurface: NO_UI_SURFACE,
    support: untestedSupport('free editor with `context_servers` MCP confirmed (2027-01-02); requires BYOK or external agent, GUI-only'),
    productForms: ['editor'],
    interfaceCarriers: ['mcp'],
    officialSources: ['https://zed.dev/', 'https://zed.dev/docs/ai/mcp', 'https://zed.dev/docs/account/plans-and-pricing'],
    initialVerdict: 'unverified',
  },
  {
    id: 'tabnine',
    alias: null,
    identityStatus: 'declared',
    identitySources: [],
    configCandidates: [],
    rulePaths: [],
    notes: [
      'ADR-018 S4（2027-01-02）：Tabnine 已无免费版，按委托人决定放弃支持、移除支持声明（未实测）',
    ],
    uiSurface: NO_UI_SURFACE,
    support: unsupportedSupport('no free tier available; support claim removed under ADR-018'),
    productForms: ['ide-plugin', 'cloud-service'],
    interfaceCarriers: ['none'],
    officialSources: ['https://www.tabnine.com/', 'https://docs.tabnine.com/'],
    initialVerdict: 'unavailable',
  },
  {
    id: 'amazon-q',
    alias: null,
    identityStatus: 'declared',
    identitySources: [
      executable('kiro-cli', 'Kiro CLI v3+ standalone binary（E1: kiro.dev/docs/cli）'),
      executable('kiro', 'registry 旧名/待核实候选'),
      configPath('~/.kiro/settings/mcp.json', 'Kiro 用户级 MCP 配置（E1: kiro.dev/docs/mcp/configuration）'),
      configPath('<root>/.kiro/settings/mcp.json', 'Kiro 工作区 MCP 配置（E1: kiro.dev/docs/mcp/configuration）'),
      env('KIRO_HOME', 'Kiro home 覆写环境变量（待核实）'),
    ],
    configCandidates: [
      candidate('~/.kiro/settings/mcp.json', 'user', 'json', 'mcpServers.ano'),
      candidate('<root>/.kiro/settings/mcp.json', 'project', 'json', 'mcpServers.ano'),
    ],
    rulePaths: ['~/.kiro/steering', '<root>/.kiro/steering'],
    notes: [
      'ADR-008 §3：IDE 插件 + CLI（Kiro 血统）+ 云端；IDE 插件 2027-04-30 终止支持',
      'T-101 修正：CLI 主名 kiro→kiro-cli（E1），kiro 保留为待核实旧名',
      '初始 verdict=unverified：未实测，能力层默认 unavailable',
    ],
    uiSurface: NO_UI_SURFACE,
    support: untestedSupport('Kiro Free (50 credits/mo) and `.kiro/settings/mcp.json` confirmed (2027-01-02); Amazon Q IDE plugins EOL 2027-04-30'),
    productForms: ['ide-plugin', 'cli', 'cloud-service'],
    interfaceCarriers: ['mcp', 'cli', 'rules'],
    officialSources: [
      'https://aws.amazon.com/q/developer/',
      'https://kiro.dev/docs/cli',
      'https://kiro.dev/docs/mcp/configuration/',
      'https://kiro.dev/docs/billing/',
    ],
    initialVerdict: 'unverified',
  },
  {
    id: 'jetbrains-ai',
    alias: null,
    identityStatus: 'declared',
    identitySources: [
      executable('junie', 'JetBrains Junie CLI（官方 MCP 文档，未实测）'),
      configPath('<root>/.junie/mcp/mcp.json', 'Junie CLI 项目级 MCP 配置（官方 MCP 文档，未实测）'),
      configPath('~/.junie/mcp/mcp.json', 'Junie CLI 用户级 MCP 配置（官方 MCP 文档，未实测）'),
    ],
    configCandidates: [
      candidate('<root>/.junie/mcp/mcp.json', 'project', 'json', 'mcpServers.ano'),
      candidate('~/.junie/mcp/mcp.json', 'user', 'json', 'mcpServers.ano'),
    ],
    rulePaths: [],
    notes: [
      'S4 核实（2027-01-02）：JetBrains AI Assistant 官方文档支持自定义 STDIO/HTTP MCP（IDE Settings > Tools > AI Assistant > MCP），Junie CLI 支持项目级 `.junie/mcp/mcp.json` 与用户级 `~/.junie/mcp/mcp.json`',
      'AI Free 套餐每 30 天提供 3 AI credits（IDE 2025.1+，不含社区版与 Android Studio）；初始 verdict=unverified，未实测',
    ],
    uiSurface: NO_UI_SURFACE,
    support: untestedSupport('official MCP docs (AI Assistant IDE + Junie CLI `.junie/mcp/mcp.json`) and AI Free tier confirmed (2027-01-02); not yet tested'),
    productForms: ['ide-plugin', 'cli'],
    interfaceCarriers: ['mcp', 'cli'],
    officialSources: [
      'https://www.jetbrains.com/ai/',
      'https://www.jetbrains.com/help/ai-assistant/mcp.html',
      'https://www.jetbrains.com/help/ai-assistant/licensing-and-subscriptions.html',
      'https://junie.jetbrains.com/docs/junie-cli-mcp-configuration.html',
    ],
    initialVerdict: 'unverified',
  },
  {
    id: 'codegeex',
    alias: null,
    identityStatus: 'declared',
    identitySources: [],
    configCandidates: [],
    rulePaths: [],
    notes: [
      'ADR-018 S4（2027-01-02）：未找到开放 MCP 接口，按委托人决定放弃支持、移除支持声明（未实测）',
    ],
    uiSurface: NO_UI_SURFACE,
    support: unsupportedSupport('no open MCP interface found; support claim removed under ADR-018'),
    productForms: ['ide-plugin'],
    interfaceCarriers: ['none'],
    officialSources: [
      'https://codegeex.cn/',
      'https://github.com/zai-org/CodeGeeX',
      'https://github.com/CodeGeeX/codegeex-vscode-extension',
    ],
    initialVerdict: 'unavailable',
  },
  {
    id: 'tongyi-lingma',
    alias: null,
    identityStatus: 'declared',
    identitySources: [
      executable('qodercn', 'Qoder CN CLI 官方命令（E1: docs.qoder.cn/cli/installation）'),
      executable('qoder', 'registry 候选；与国际版 Qoder CLI 命令相同，待核实'),
      configPath('~/.qoder-cn/settings.json', 'Qoder CN 用户级设置（E1: docs.qoder.cn/cli/settings-reference）'),
      configPath('<root>/.qoder/settings.json', 'Qoder CN 项目级设置（E1；与国际版 Qoder 共用路径）'),
      configPath('<root>/.mcp.json', 'Qoder CN 项目级 MCP 设置（E1: docs.qoder.cn/cli/mcp-reference）'),
      env('QODERCN_CONFIG_DIR', 'Qoder CN 配置目录覆写变量（E1）'),
    ],
    configCandidates: [
      candidate('~/.qoder-cn/settings.json', 'user', 'json', 'mcpServers.ano'),
      candidate('<root>/.qoder/settings.json', 'project', 'json', 'mcpServers.ano'),
      candidate('<root>/.mcp.json', 'project', 'json', 'mcpServers.ano'),
      candidate('<root>/.qoder/settings.local.json', 'workspace', 'json', 'mcpServers.ano'),
    ],
    rulePaths: ['AGENTS.md'],
    notes: [
      'ADR-008 §3：IDE 插件 + IDE + CLI（Qoder CN）；与国际版 qoder 是不同产品，不得合并',
      'T-101 修正：CLI 主名 qoder→qodercn（E1），qoder 保留为待核实歧名',
      '初始 verdict=unverified：未实测，能力层默认 unavailable',
    ],
    uiSurface: NO_UI_SURFACE,
    support: untestedSupport('Qoder CN trial/free tier and custom MCP confirmed (2027-01-02); not yet tested'),
    productForms: ['ide-plugin', 'editor', 'cli'],
    interfaceCarriers: ['mcp', 'rules', 'cli'],
    officialSources: [
      'https://lingma.aliyun.com/',
      'https://docs.qoder.cn/',
      'https://help.aliyun.com/zh/lingma/',
    ],
    initialVerdict: 'unverified',
  },
  {
    id: 'comate',
    alias: null,
    identityStatus: 'declared',
    identitySources: [
      executable('comatecli', 'Comate CLI（待核实）'),
      configPath('~/.comate/mcp.json', 'MCP 配置候选（待核实）'),
    ],
    configCandidates: [
      candidate('~/.comate/mcp.json', 'user', 'json', 'mcpServers.ano'),
      candidate('<root>/.comate/mcp.json', 'project', 'json', 'mcpServers.ano'),
    ],
    rulePaths: ['.comate'],
    notes: [
      'ADR-008 §3：IDE + IDE 插件 + CLI；配置路径待核实；企业/云权限限制明示',
      '初始 verdict=unverified：未实测，能力层默认 unavailable',
    ],
    uiSurface: NO_UI_SURFACE,
    support: untestedSupport('personal free tier and `.comate/mcp.json` confirmed (2027-01-02); not yet tested'),
    productForms: ['editor', 'ide-plugin', 'cli'],
    interfaceCarriers: ['mcp', 'cli', 'rules'],
    officialSources: ['https://comate.baidu.com/zh', 'https://cloud.baidu.com/doc/COMATE/'],
    initialVerdict: 'unverified',
  },
  {
    id: 'qoder',
    alias: null,
    identityStatus: 'unverified',
    // Public interface unconfirmed (T-084); no path may be assumed.
    identitySources: [],
    configCandidates: [],
    rulePaths: [],
    notes: [
      'public interface pending verification (T-084); no config path assumed',
      'measured facts and configuration facts are recorded separately',
    ],
    uiSurface: NO_UI_SURFACE,
    support: untestedSupport('Free tier and `qoder mcp add` confirmed (2027-01-02); not yet tested locally'),
    productForms: ['editor', 'agent-framework', 'cli', 'cloud-service'],
    interfaceCarriers: ['mcp', 'cli'],
    officialSources: ['https://qoder.com/', 'https://docs.qoder.com/cli/mcp-servers', 'https://docs.qoder.com/'],
    initialVerdict: 'unverified',
  },
  {
    id: 'codebuddy',
    alias: null,
    identityStatus: 'declared',
    identitySources: [
      executable('codebuddy', 'CodeBuddy CLI（待核实）'),
      executable('cbc', 'CodeBuddy CLI 命令别名 cbc（待核实）'),
      configPath('~/.codebuddy/.mcp.json', 'MCP 配置候选（待核实）'),
      configPath('~/.codebuddy/mcp.json', 'MCP 配置候选（待核实）'),
    ],
    configCandidates: [
      candidate('~/.codebuddy/.mcp.json', 'user', 'json', 'mcpServers.ano'),
      candidate('~/.codebuddy/mcp.json', 'user', 'json', 'mcpServers.ano'),
      candidate('<root>/.mcp.json', 'project', 'json', 'mcpServers.ano'),
    ],
    rulePaths: ['CODEBUDDY.md', 'rules'],
    notes: [
      'ADR-008 §3：IDE + IDE 插件 + CLI；`cbc` 是 CLI 命令别名，不是 ClientId 别名',
      '初始 verdict=unverified：未实测，能力层默认 unavailable',
    ],
    uiSurface: NO_UI_SURFACE,
    support: untestedSupport('installed locally (`codebuddy`/`cbc`); pending S4 real-session test'),
    productForms: ['editor', 'ide-plugin', 'cli'],
    interfaceCarriers: ['mcp', 'cli', 'rules'],
    officialSources: ['https://www.codebuddy.cn/', 'https://www.codebuddy.ai/', 'https://copilot.tencent.com/ide/'],
    initialVerdict: 'unverified',
  },
  {
    id: 'deepseek-harness',
    alias: 'dsh',
    identityStatus: 'declared',
    identitySources: [
      executable('dsh', 'DeepSeek Harness CLI on PATH'),
      env('DSH_HOME', 'DeepSeek Harness home directory'),
      configPath('cordis.yml', 'Cordis 配置候选（待核实）'),
      configPath('$DSH_HOME/cordis.patch.yml', '用户 patch 候选（待核实）'),
    ],
    configCandidates: [],
    rulePaths: [],
    notes: [
      'ADR-008 §8：dsh 是 deepseek-harness 的别名；身份与公开接口已核实（declared），不再是 unknown',
      '能力层按证据判定：未实测一律 unverified，绝不因旧规则压低，也不得无证据抬高',
      '本机未发现 dsh 可执行与 $DSH_HOME（待核实）；配置载体为 Cordis cordis.patch.yml',
      'ACP/SDK 握手不得当作 ANO MCP 七工具验证',
    ],
    uiSurface: NO_UI_SURFACE,
    support: untestedSupport('installed locally (`dsh`); pending S4 real-session test'),
    productForms: ['agent-framework', 'cli', 'desktop-app', 'web-ui'],
    interfaceCarriers: ['cordis', 'mcp', 'acp', 'sdk', 'cli'],
    officialSources: [
      'https://deepseek.com/harness',
      'https://github.com/deepseek-ai/deepseek-harness',
      'https://deepseek-harness.github.io/deepseek-harness/',
    ],
    initialVerdict: 'unverified',
  },
  {
    id: 'opencode',
    alias: null,
    identityStatus: 'declared',
    identitySources: [
      executable('opencode', 'OpenCode CLI on PATH'),
      configPath('~/.config/opencode/', 'user configuration directory'),
      configPath('AGENTS.md', 'project instruction file'),
    ],
    configCandidates: [
      candidate('~/.config/opencode/opencode.json', 'user', 'json', 'mcp.ano'),
      candidate('<root>/opencode.json', 'project', 'json', 'mcp.ano'),
      candidate('<root>/.opencode.json', 'project', 'json', 'mcp.ano'),
    ],
    rulePaths: ['AGENTS.md'],
    notes: [],
    uiSurface: NO_UI_SURFACE,
    support: {
      status: 'tested',
      testedAt: '2027-01-02',
      clientVersion: '1.19.6',
      reason: '2027-01-02 在临时 Git 项目经项目级 opencode.json 与免费模型 opencode/deepseek-v4.1-flash-free 实测通过全部 7 个 MCP 工具与中断后恢复任务',
      evidence: ['docs/evidence/client-real-matrix.json'],
    },
    productForms: ['cli'],
    interfaceCarriers: ['mcp', 'rules'],
    officialSources: ['https://opencode.ai/docs/mcp-servers/'],
    initialVerdict: 'unverified',
  },
  {
    id: 'pi',
    alias: null,
    identityStatus: 'declared',
    identitySources: [
      executable('pi', 'Pi coding agent CLI on PATH'),
      configPath('<root>/.pi/mcp.json', 'Pi project MCP config (built-in MCP / trusted projects)'),
      configPath('~/.pi/agent/mcp.json', 'Pi user MCP config (built-in MCP / pi-mcp-adapter)'),
    ],
    configCandidates: [
      candidate('<root>/.pi/mcp.json', 'project', 'json', 'mcpServers.ano'),
      candidate('~/.pi/agent/mcp.json', 'user', 'json', 'mcpServers.ano'),
    ],
    rulePaths: ['AGENTS.md', 'CLAUDE.md'],
    notes: [
      'S4 核实（2027-01-02）：Pi coding agent 身份与 MCP 接口已核实（declared），不再是 unknown；支持内置 MCP（`pi mcp add`、`.pi/mcp.json` / `~/.pi/agent/mcp.json`）及第三方扩展接入（如 `pi-mcp-adapter`）',
      '初始 verdict=unverified：未实测，能力层默认 unavailable',
    ],
    uiSurface: NO_UI_SURFACE,
    support: untestedSupport('built-in MCP (`.pi/mcp.json` / `pi mcp add`) and third-party MCP extensions (`pi-mcp-adapter`) confirmed; pending S4 real-session test'),
    productForms: ['cli'],
    interfaceCarriers: ['mcp', 'plugin', 'cli', 'rules'],
    officialSources: [
      'https://github.com/earendil-works/pi',
      'https://docs.earendil.com/pi/latest/mcp',
      'https://docs.earendil.com/pi/latest/extensions',
      'https://pi.dev/packages/pi-mcp-adapter',
    ],
    initialVerdict: 'unverified',
  },
  {
    id: 'zcode',
    alias: null,
    identityStatus: 'declared',
    identitySources: [
      executable('zcode', 'ZCode CLI on PATH'),
      configPath('~/.zcode/cli/config.json', 'effective user configuration'),
      configPath('~/.zcode/v2/config.json', 'legacy user configuration'),
      configPath('<root>/.zcode/config.json', 'workspace configuration'),
      configPath('AGENTS.md', 'project instruction file'),
    ],
    configCandidates: [
      candidate('~/.zcode/cli/config.json', 'user', 'json', 'mcp.servers.ano'),
      candidate('~/.zcode/v2/config.json', 'user', 'json', 'mcp.servers.ano'),
      candidate('<root>/.zcode/config.json', 'workspace', 'json', 'mcp.servers.ano'),
    ],
    rulePaths: ['AGENTS.md'],
    notes: [
      'user-level configuration is read-only for clients; never modified',
      'workspace-level <root>/.zcode/config.json declares project MCP entries under mcp.servers',
      'host capability was proven degraded by T-055',
    ],
    uiSurface: ZCODE_SESSION_PANEL_UI_SURFACE,
    support: testedSupport(
      '2026-11-26',
      '0.18.0',
      'verified in real ZCode 0.18.0 session (T-168 hooks 2026-11-26) and configured stdio 7-tool check (2026-12-17); user-level ~/.zcode/cli/config.json stays read-only',
      [
        'docs/evidence/m19-zcode-hooks-validation.json',
        'docs/evidence/zcode-mcp.json',
        'docs/evidence/host-capability-investigation.md',
      ],
    ),
    productForms: ['cli'],
    interfaceCarriers: ['mcp', 'rules'],
    officialSources: [
      'https://zcode.z.ai/en/docs/mcp-services',
      'https://github.com/zai-org/ZCode',
    ],
    initialVerdict: 'unverified',
  },
];

export const DEFAULT_REGISTRY_DESCRIPTORS: readonly ClientDescriptor[] = Object.freeze(DESCRIPTORS);

export function isClientId(value: string): value is ClientId {
  return (CLIENT_IDS as readonly string[]).includes(value);
}

/** Resolves a known id or alias (`cloudcode` -> `claude-code`, `dsh` -> `deepseek-harness`); null otherwise. */
export function resolveClientId(value: string): ClientId | null {
  if (isClientId(value)) return value;
  if ((CLIENT_ALIAS_TARGET as Readonly<Record<string, ClientId>>)[value] !== undefined) {
    return (CLIENT_ALIAS_TARGET as Readonly<Record<string, ClientId>>)[value] ?? null;
  }
  return null;
}

function supportOf(input: ClientDescriptor | ClientSupportMetadata | undefined): ClientSupportMetadata {
  if (input === undefined) {
    return untestedSupport();
  }
  if ('id' in input) {
    return input.support ?? untestedSupport();
  }
  return input;
}

/**
 * Resolve a client's effective support status against `now`.
 *
 * `tested` entries older than 90 days (or with missing/invalid `testedAt`)
 * automatically transition to `needs-retest` (需重测).
 */
export function resolveClientSupportStatus(
  descriptorOrSupport: ClientDescriptor | ClientSupportMetadata | undefined,
  now: string | Date = new Date(),
): ResolvedClientSupport {
  const support = supportOf(descriptorOrSupport);
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (support.status !== 'tested') {
    const effectiveStatus: EffectiveClientSupportStatus = support.status;
    return {
      declaredStatus: support.status,
      effectiveStatus,
      label: CLIENT_SUPPORT_LABELS[effectiveStatus],
      testedAt: support.testedAt,
      clientVersion: support.clientVersion,
      ageDays: null,
      stale: false,
      maxAgeDays: CLIENT_SUPPORT_MAX_AGE_DAYS,
      reason: support.reason,
      evidence: support.evidence,
    };
  }
  const testedMs = support.testedAt === null ? Number.NaN : Date.parse(support.testedAt);
  if (!Number.isFinite(testedMs) || !Number.isFinite(nowMs)) {
    return {
      declaredStatus: 'tested',
      effectiveStatus: 'needs-retest',
      label: CLIENT_SUPPORT_LABELS['needs-retest'],
      testedAt: support.testedAt,
      clientVersion: support.clientVersion,
      ageDays: null,
      stale: true,
      maxAgeDays: CLIENT_SUPPORT_MAX_AGE_DAYS,
      reason: support.reason ?? 'missing or invalid testedAt timestamp; requires retest',
      evidence: support.evidence,
    };
  }
  const ageMs = nowMs - testedMs;
  const ageDays = ageMs <= 0 ? 0 : Math.floor(ageMs / DAY_MS);
  const stale = ageMs > CLIENT_SUPPORT_MAX_AGE_MS;
  const effectiveStatus: EffectiveClientSupportStatus = stale ? 'needs-retest' : 'tested';
  return {
    declaredStatus: 'tested',
    effectiveStatus,
    label: CLIENT_SUPPORT_LABELS[effectiveStatus],
    testedAt: support.testedAt,
    clientVersion: support.clientVersion,
    ageDays,
    stale,
    maxAgeDays: CLIENT_SUPPORT_MAX_AGE_DAYS,
    reason: support.reason,
    evidence: support.evidence,
  };
}

export interface ClientRegistry {
  readonly descriptors: readonly ClientDescriptor[];
  list(): readonly ClientDescriptor[];
  get(id: string): ClientDescriptor;
  has(id: string): boolean;
}

export function createRegistry(descriptors: readonly ClientDescriptor[] = DEFAULT_REGISTRY_DESCRIPTORS): ClientRegistry {
  const byId = new Map<string, ClientDescriptor>();
  for (const descriptor of descriptors) {
    byId.set(descriptor.id, descriptor);
    if (descriptor.alias !== null) byId.set(descriptor.alias, descriptor);
  }
  return {
    descriptors,
    list: () => descriptors,
    get: (id: string): ClientDescriptor => {
      const found = byId.get(id);
      if (!found) throw new UnknownClientError(id);
      return found;
    },
    has: (id: string): boolean => byId.has(id),
  };
}

export const defaultRegistry: ClientRegistry = createRegistry();

/** Convenience wrapper over the default registry; rejects unknown ids. */
export function getDescriptor(id: string): ClientDescriptor {
  return defaultRegistry.get(id);
}

export function listDescriptors(): readonly ClientDescriptor[] {
  return defaultRegistry.list();
}

/** Return only descriptors whose support status is not `unsupported` (ADR-018 S4). */
export function listSupportedDescriptors(registry: ClientRegistry = defaultRegistry): readonly ClientDescriptor[] {
  return registry.list().filter((descriptor) => descriptor.support?.status !== 'unsupported');
}
