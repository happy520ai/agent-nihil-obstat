/**
 * Generated client compatibility matrix & consistency checker (ADR-018 S4 item 5).
 *
 * Single source of truth:
 * - Real-session test evidence: `docs/evidence/client-real-matrix.json`
 * - Historical ZCode M19 stdio evidence: `docs/evidence/zcode-mcp.json`
 * - Client registry & support metadata: `src/clients/registry.ts`
 * - Access routes: `src/clients/capabilities.ts`
 *
 * Deterministic output (no wall-clock timestamps):
 * - `docs/evidence/client-support-matrix.json` (`ano.client-support-matrix/1`)
 * - Bounded generated section in `docs/client-compatibility.md`
 *
 * `scripts/check-docs.ts` runs `verifyClientCompatibilityDocs()` and fails
 * whenever either artifact diverges from the real evidence + registry.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planClientAccess, type ClientAccessRoute } from '../src/clients/capabilities.ts';
import { defaultRegistry, resolveClientSupportStatus } from '../src/clients/registry.ts';
import { CLIENT_IDS, type ClientDescriptor, type ClientId } from '../src/clients/types.ts';
import { EXPECTED_ANO_TOOLS, type ClientMatrixEntry, type ClientRealMatrixReport } from './client-matrix.ts';

export const COMPAT_MATRIX_BEGIN = '<!-- BEGIN GENERATED: client-compatibility-matrix -->';
export const COMPAT_MATRIX_END = '<!-- END GENERATED: client-compatibility-matrix -->';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_REAL_MATRIX_PATH = join(REPO_ROOT, 'docs', 'evidence', 'client-real-matrix.json');
export const DEFAULT_SUPPORT_MATRIX_PATH = join(REPO_ROOT, 'docs', 'evidence', 'client-support-matrix.json');
export const DEFAULT_COMPAT_DOC_PATH = join(REPO_ROOT, 'docs', 'client-compatibility.md');
const ZCODE_M19_EVIDENCE = 'docs/evidence/zcode-mcp.json';

const LEGACY_M11_IDS = new Set<ClientId>(['opencode', 'pi', 'zcode']);

export interface HistoricalTestedRecord {
  readonly version: string;
  readonly verifiedAt: string;
  readonly scope: string;
  readonly evidence: string;
}

/**
 * Strict full-pass predicate shared by matrix generation and `check-docs`.
 * Never trusts a hand-edited `status === 'passed'` without verifying handshake,
 * all 7 required ANO tools (`called && ok && calls >= 1`), and Phase 2
 * interrupt/resume ledger completion.
 */
export function isFullRealPass(entry: ClientMatrixEntry | null | undefined): boolean {
  if (entry === null || entry === undefined) return false;
  if (entry.status !== 'passed') return false;
  if (!entry.mcpHandshake.ok || !entry.mcpHandshake.expectedToolsPresent) return false;
  if (entry.mcpHandshake.toolsListedCount < EXPECTED_ANO_TOOLS.length) return false;
  for (const tool of EXPECTED_ANO_TOOLS) {
    const rec = entry.toolsCalled[tool];
    if (rec === undefined || !rec.called || !rec.ok || rec.calls < 1) return false;
  }
  const ir = entry.interruptResume;
  return (
    ir.attempted === true &&
    ir.sessionResumed === true &&
    ir.phase2BriefOk === true &&
    ir.phase2TrackOk === true &&
    ir.ledgerTaskCompleted === true &&
    ir.ok === true
  );
}

/**
 * Parse and validate the historical ZCode M19 stdio-handshake evidence file.
 * Never trusts `existsSync` alone and never promotes ZCode to current `tested`
 * or `validated` when the latest real-session test failed.
 */
function loadVerifiedHistoricalZcodeEvidence(repoRoot = REPO_ROOT): HistoricalTestedRecord | null {
  const fullPath = join(repoRoot, ZCODE_M19_EVIDENCE);
  if (!existsSync(fullPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(fullPath, 'utf8')) as {
      schema?: unknown;
      generatedAt?: unknown;
      initialized?: unknown;
      tools?: unknown;
      briefPhase?: unknown;
      verified?: unknown;
    };
    if (parsed.schema !== 'ano.zcode-integration.v1') return null;
    if (parsed.initialized !== true) return null;
    if (parsed.briefPhase !== 'P7') return null;
    if (typeof parsed.generatedAt !== 'string' || parsed.generatedAt.trim().length < 10) return null;
    if (!Array.isArray(parsed.tools)) return null;
    const toolSet = new Set(parsed.tools.filter((t): t is string => typeof t === 'string'));
    if (!EXPECTED_ANO_TOOLS.every((t) => toolSet.has(t))) return null;
    return {
      version: '0.18.0',
      verifiedAt: parsed.generatedAt.slice(0, 10),
      scope: typeof parsed.verified === 'string' ? parsed.verified : 'configured-stdio-command',
      evidence: ZCODE_M19_EVIDENCE,
    };
  } catch {
    return null;
  }
}

function loadRealMatrix(realMatrixPath: string): ClientRealMatrixReport {
  if (!existsSync(realMatrixPath)) {
    throw new Error(`Real client matrix evidence missing: ${realMatrixPath}`);
  }
  const parsed = JSON.parse(readFileSync(realMatrixPath, 'utf8')) as ClientRealMatrixReport;
  if (parsed.schema !== 'ano.client-real-matrix/1' || !Array.isArray(parsed.clients)) {
    throw new Error(`Unexpected real client matrix schema in ${realMatrixPath}: ${String(parsed.schema)}`);
  }
  return parsed;
}

function resolveRouteFor(descriptor: ClientDescriptor, generatedAt: string): ClientAccessRoute {
  const placeholder: Parameters<typeof planClientAccess>[0] = {
    clientId: descriptor.id,
    alias: descriptor.alias,
    status: descriptor.identityStatus === 'unknown' ? 'unknown' : 'unavailable',
    mcp: { verdict: 'unavailable', evidence: 'absent', mode: 'mcp-stdio', source: `client:${descriptor.id}`, at: generatedAt, version: null, limitations: [], details: {} },
    rules: { verdict: 'unavailable', evidence: 'absent', mode: 'detected-only', source: `client:${descriptor.id}`, at: generatedAt, version: null, limitations: [], details: {} },
    dag: { verdict: 'unavailable', evidence: 'absent', mode: 'explicit-workflow', source: `client:${descriptor.id}`, at: generatedAt, version: null, limitations: [], details: {} },
    recovery: { verdict: 'unavailable', evidence: 'absent', mode: 'verified-backup-restore', source: `client:${descriptor.id}`, at: generatedAt, version: null, limitations: [], details: {} },
    outputInterception: { verdict: 'unavailable', evidence: 'absent', mode: 'none', source: `client:${descriptor.id}`, at: generatedAt, version: null, limitations: [], details: {} },
    hostCapability: 'degraded',
    generatedAt,
    limitations: [],
  };
  return planClientAccess(placeholder).route;
}

function rulesVerdictFor(descriptor: ClientDescriptor): 'degraded' | 'unavailable' {
  if (descriptor.support?.status === 'unsupported') return 'unavailable';
  return descriptor.rulePaths.length > 0 ? 'degraded' : 'unavailable';
}

function dagVerdictFor(descriptor: ClientDescriptor): 'degraded' | 'unavailable' {
  if (descriptor.support?.status === 'unsupported') return 'unavailable';
  return 'degraded';
}

function buildSupportMatrixObject(realMatrix: ClientRealMatrixReport): Record<string, unknown> {
  const realById = new Map<string, ClientMatrixEntry>(realMatrix.clients.map((c) => [c.clientId, c]));
  const descriptors = new Map<ClientId, ClientDescriptor>(defaultRegistry.list().map((d) => [d.id, d]));
  const historicalZcode = loadVerifiedHistoricalZcodeEvidence();

  const clients = CLIENT_IDS.map((id) => {
    const descriptor = descriptors.get(id)!;
    const real = realById.get(id) ?? null;
    const resolvedSupport = resolveClientSupportStatus(descriptor, realMatrix.generatedAt);
    const route = resolveRouteFor(descriptor, realMatrix.generatedAt);
    const catalog = LEGACY_M11_IDS.has(id) ? 'legacy-m11' : 'adr-008-21';

    const realPassed = isFullRealPass(real);
    const historicalTested: HistoricalTestedRecord | null = id === 'zcode' && !realPassed ? historicalZcode : null;
    const mcpValidated = realPassed;

    const mcp: 'validated' | 'unavailable' = mcpValidated ? 'validated' : 'unavailable';
    const mcpEvidence: 'measured' | 'absent' = mcpValidated ? 'measured' : 'absent';
    const rules = rulesVerdictFor(descriptor);
    const dag = dagVerdictFor(descriptor);

    let localTier: 'measured' | 'assumed' | 'absent' = 'absent';
    let localDetail = '本机未实测（待实测）';
    let executableState = 'not-found';
    if (real !== null) {
      executableState = real.installed ? (real.version ?? 'found') : 'not-found';
      if (realPassed) {
        localTier = 'measured';
        localDetail = `${real.testedAt} 实测通过（${real.version ?? real.command}，${real.model ?? 'default'}，7/7 工具 + 中断恢复完成）`;
      } else if (historicalTested !== null) {
        localTier = 'assumed';
        localDetail = `${real.testedAt} 本机实测未通过（${real.version ?? real.command}，status=${real.status}）；历史 M19 ${historicalTested.version} stdio 握手记录保留在 historicalTested（不计入当前已实测）`;
      } else {
        localTier = 'assumed';
        localDetail = `${real.testedAt} 本机已安装（${real.version ?? real.command}），实测结果：${real.status}（${real.failureReason ?? real.skipReason ?? ''}）`;
      }
    } else if (descriptor.support?.status === 'unsupported') {
      localTier = 'absent';
      localDetail = `不支持：${descriptor.support.reason}`;
    } else if (historicalTested !== null) {
      localTier = 'assumed';
      localDetail = `仅存历史 ${historicalTested.version} stdio 握手记录（${historicalTested.verifiedAt}），无当前完整 7 工具+中断恢复实测`;
    }

    const evidenceList: string[] = [];
    if (real !== null) evidenceList.push('docs/evidence/client-real-matrix.json');
    for (const ref of descriptor.support?.evidence ?? []) {
      if (!evidenceList.includes(ref)) evidenceList.push(ref);
    }

    const realSession =
      real === null
        ? null
        : {
            testedAt: real.testedAt,
            version: real.version,
            os: real.os,
            status: real.status,
            configScope: real.configScope,
            model: real.model,
            handshakeOk: real.mcpHandshake.ok,
            toolsOkCount: Object.values(real.toolsCalled).filter((t) => t.ok).length,
            interruptResumeOk: real.interruptResume.ok,
            userHomeUnmodified: real.userHomeUnmodified,
            reason: real.failureReason ?? real.skipReason,
          };

    return {
      clientId: id,
      alias: descriptor.alias,
      clientStatus: descriptor.identityStatus,
      catalog,
      supportStatus: resolvedSupport.effectiveStatus,
      supportLabel: resolvedSupport.label,
      testedAt: resolvedSupport.testedAt,
      clientVersion: resolvedSupport.clientVersion,
      historicalTested,
      mcp,
      rules,
      dag,
      history: 'unavailable' as const,
      outputInterception: 'unavailable' as const,
      columnEvidence: {
        mcp: mcpEvidence,
        rules: rules === 'degraded' ? ('assumed' as const) : ('absent' as const),
        dag: dag === 'degraded' ? ('assumed' as const) : ('absent' as const),
        history: 'absent' as const,
        outputInterception: 'absent' as const,
      },
      identityEvidence: descriptor.identityStatus === 'declared' ? ('declared' as const) : ('absent' as const),
      publicSources: [...descriptor.officialSources],
      localMeasurement: {
        executable: executableState,
        configPath: descriptor.configCandidates[0]?.path ?? 'none',
        tier: localTier,
        detail: localDetail,
      },
      route,
      realSession,
      evidence: evidenceList,
    };
  });

  return {
    schema: 'ano.client-support-matrix/1',
    generatedAt: realMatrix.generatedAt,
    generatedFrom: 'docs/evidence/client-real-matrix.json',
    task: 'ADR-018 S4 item 5: generated client compatibility matrix',
    contract: 'docs/adr/ADR-018-production-readiness.md',
    machine: {
      platform: realMatrix.platform,
      arch: realMatrix.arch,
      node: realMatrix.nodeVersion,
    },
    evidenceTiers: {
      measured: '真实会话或真实 stdio 七工具握手实测通过，含日期/版本/来源。',
      assumed: '已安装但实测未完全通过/跳过，或仅有公开文档/候选路径；不得宣称已支持。',
      declared: '客户端身份已由公开来源核实（registry identityStatus=declared）；只证明身份，不证明实测通过。',
      absent: '无实测证据、未安装或不支持。',
    },
    verdictTerms: {
      layers: [
        'detected',
        'configured',
        'mcp',
        'tools',
        'brief',
        'instructions',
        'orchestration',
        'history',
        'output-interception',
      ],
      verdicts: ['validated', 'degraded', 'unavailable'],
      clientStatus: ['declared', 'unknown'],
      supportStatus: ['tested', 'needs-retest', 'untested', 'unsupported'],
    },
    summary: {
      total: clients.length,
      tested: clients.filter((c) => c.supportStatus === 'tested').length,
      needsRetest: clients.filter((c) => c.supportStatus === 'needs-retest').length,
      untested: clients.filter((c) => c.supportStatus === 'untested').length,
      unsupported: clients.filter((c) => c.supportStatus === 'unsupported').length,
      realSessionSummary: realMatrix.summary,
    },
    clients,
  };
}

export function renderClientSupportMatrixJson(realMatrixPath = DEFAULT_REAL_MATRIX_PATH): string {
  const realMatrix = loadRealMatrix(realMatrixPath);
  return `${JSON.stringify(buildSupportMatrixObject(realMatrix), null, 2)}\n`;
}

function escapeCell(text: string): string {
  return text.replaceAll('|', '\\|').replaceAll('\n', ' ');
}

export function renderClientCompatibilitySection(realMatrixPath = DEFAULT_REAL_MATRIX_PATH): string {
  const realMatrix = loadRealMatrix(realMatrixPath);
  const supportMatrix = buildSupportMatrixObject(realMatrix) as {
    summary: { total: number; tested: number; needsRetest: number; untested: number; unsupported: number };
    clients: ReadonlyArray<{
      clientId: string;
      alias: string | null;
      supportStatus: string;
      supportLabel: string;
      testedAt: string | null;
      clientVersion: string | null;
      mcp: string;
      route: string;
      realSession: {
        status: string;
        version: string | null;
        toolsOkCount: number;
        interruptResumeOk: boolean;
        reason: string | null;
      } | null;
    }>;
  };

  const lines: string[] = [
    COMPAT_MATRIX_BEGIN,
    '## 0. 自动生成的实时兼容矩阵（S4 实测驱动，禁止手工修改）',
    '',
    '<!-- 由 `npm run gen-docs` 根据 `docs/evidence/client-real-matrix.json` 与 `src/clients/registry.ts` 生成；`npm run check-docs` 发现不一致时失败。 -->',
    '',
    `- 实测数据源：\`docs/evidence/client-real-matrix.json\`（日期：${realMatrix.date}，环境：\`${realMatrix.platform}/${realMatrix.arch}\` / Node \`${realMatrix.nodeVersion}\`，被测服务：\`${realMatrix.mcpServerEntry}\`）`,
    `- 机器可读矩阵：\`docs/evidence/client-support-matrix.json\`（schema \`ano.client-support-matrix/1\`）`,
    `- 24 客户端汇总：**已实测 ${supportMatrix.summary.tested}** / 需重测 ${supportMatrix.summary.needsRetest} / 待实测 ${supportMatrix.summary.untested} / 不支持 ${supportMatrix.summary.unsupported}（超过 90 天自动转为需重测）`,
    `- 10 个本机已安装客户端当轮结果：通过 **${realMatrix.summary.passed}**、部分通过 **${realMatrix.summary.partial}**、失败 **${realMatrix.summary.failed}**、跳过 **${realMatrix.summary.skipped}**；仅用户级配置客户端：${realMatrix.userLevelOnlyClients.length > 0 ? realMatrix.userLevelOnlyClients.map((id) => `\`${id}\``).join('、') : '无'}`,
    '- 图形界面客户端人工验收清单见：`docs/client-gui-checklist.md`；免费版核实见：`docs/client-free-tiers.md`。',
    '',
    '### 0.1 本机已安装 10 客户端真实会话实测明细',
    '',
    '| 客户端 | 版本 | 配置作用域 | 实测结论 | 握手 | 七工具通过 | 中断恢复 | 主目录未改 | 原因 / 说明 |',
    '|---|---|---|---|---|---|---|---|---|',
  ];

  for (const c of realMatrix.clients) {
    const toolsOk = Object.values(c.toolsCalled).filter((t) => t.ok).length;
    const reason = c.failureReason ?? c.skipReason ?? (c.model ? `模型 ${c.model}` : '通过');
    lines.push(
      `| ${escapeCell(c.displayName)} (\`${c.clientId}\`) | ${escapeCell(c.version ?? '—')} | \`${c.configScope}\` | \`${c.status}\` | ${c.mcpHandshake.ok ? '是' : '否'} | ${toolsOk}/7 | ${c.interruptResume.ok ? '通过' : '未通过'} | ${c.userHomeUnmodified ? '是' : '否'} | ${escapeCell(reason)} |`,
    );
  }

  lines.push(
    '',
    '### 0.2 全目录 24 客户端支持状态总表',
    '',
    '| 客户端 | 支持状态 | 实测日期 | 实测版本 | MCP 列 | 接入路线 | 最新实测摘要 |',
    '|---|---|---|---|---|---|---|',
  );

  for (const c of supportMatrix.clients) {
    const name = c.alias ? `\`${c.clientId}\` (${c.alias})` : `\`${c.clientId}\``;
    const latest =
      c.realSession !== null
        ? `${c.realSession.status}（${c.realSession.toolsOkCount}/7 工具，中断恢复 ${c.realSession.interruptResumeOk ? '通过' : '未通过'}）`
        : c.supportStatus === 'unsupported'
          ? '已放弃 / 不支持'
          : '未在本机实测';
    lines.push(
      `| ${name} | \`${c.supportStatus}\`（${c.supportLabel}） | ${c.testedAt ?? '—'} | ${escapeCell(c.clientVersion ?? '—')} | \`${c.mcp}\` | \`${c.route}\` | ${escapeCell(latest)} |`,
    );
  }

  lines.push('', COMPAT_MATRIX_END);
  return lines.join('\n');
}

export function applyClientCompatibilitySection(existingMarkdown: string, section: string): string {
  const normalized = existingMarkdown.replaceAll('\r\n', '\n');
  const startIdx = normalized.indexOf(COMPAT_MATRIX_BEGIN);
  const endIdx = normalized.indexOf(COMPAT_MATRIX_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error(`Missing generated compatibility matrix markers (${COMPAT_MATRIX_BEGIN} ... ${COMPAT_MATRIX_END})`);
  }
  const before = normalized.slice(0, startIdx);
  const after = normalized.slice(endIdx + COMPAT_MATRIX_END.length);
  return `${before}${section}${after}`;
}

export function verifyClientCompatibilityDocs(paths: {
  readonly realMatrixPath?: string;
  readonly supportMatrixPath?: string;
  readonly compatDocPath?: string;
} = {}): { ok: boolean; errors: string[] } {
  const realMatrixPath = paths.realMatrixPath ?? DEFAULT_REAL_MATRIX_PATH;
  const supportMatrixPath = paths.supportMatrixPath ?? DEFAULT_SUPPORT_MATRIX_PATH;
  const compatDocPath = paths.compatDocPath ?? DEFAULT_COMPAT_DOC_PATH;
  const errors: string[] = [];

  let realMatrix: ClientRealMatrixReport;
  try {
    realMatrix = loadRealMatrix(realMatrixPath);
  } catch (error) {
    return { ok: false, errors: [error instanceof Error ? error.message : String(error)] };
  }

  // 1. Validate that no entry in real evidence claims `status === 'passed'` without satisfying `isFullRealPass`.
  for (const entry of realMatrix.clients) {
    if (entry.status === 'passed' && !isFullRealPass(entry)) {
      errors.push(
        `real evidence marks '${entry.clientId}' as passed, but fails strict isFullRealPass (handshake + all 7 tools + interrupt/resume ledger completion required)`,
      );
    }
  }

  // 2. Cross-check registry `tested` claims against strict full-pass real evidence (historical files never override a failed/missing current run).
  const realById = new Map(realMatrix.clients.map((c) => [c.clientId, c]));
  for (const descriptor of defaultRegistry.list()) {
    if (descriptor.support?.status === 'tested') {
      const real = realById.get(descriptor.id);
      if (!isFullRealPass(real)) {
        errors.push(`registry marks '${descriptor.id}' as tested, but real evidence does not satisfy isFullRealPass (status=${real?.status ?? 'missing'})`);
      }
    }
  }

  // 2. Check docs/evidence/client-support-matrix.json matches generated output.
  const expectedJson = renderClientSupportMatrixJson(realMatrixPath).replaceAll('\r\n', '\n');
  if (!existsSync(supportMatrixPath)) {
    errors.push(`Missing generated support matrix: ${supportMatrixPath}`);
  } else {
    const actualJson = readFileSync(supportMatrixPath, 'utf8').replaceAll('\r\n', '\n');
    if (actualJson !== expectedJson) {
      errors.push('docs/evidence/client-support-matrix.json is out of sync with docs/evidence/client-real-matrix.json and src/clients/registry.ts; run npm run gen-docs');
    }
  }

  // 3. Check docs/client-compatibility.md generated matrix block matches generated output.
  const expectedSection = renderClientCompatibilitySection(realMatrixPath).replaceAll('\r\n', '\n');
  if (!existsSync(compatDocPath)) {
    errors.push(`Missing compatibility doc: ${compatDocPath}`);
  } else {
    const actualDoc = readFileSync(compatDocPath, 'utf8').replaceAll('\r\n', '\n');
    const startIdx = actualDoc.indexOf(COMPAT_MATRIX_BEGIN);
    const endIdx = actualDoc.indexOf(COMPAT_MATRIX_END);
    if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
      errors.push('docs/client-compatibility.md is missing generated matrix markers; run npm run gen-docs');
    } else {
      const actualSection = actualDoc.slice(startIdx, endIdx + COMPAT_MATRIX_END.length);
      if (actualSection !== expectedSection) {
        errors.push('docs/client-compatibility.md generated matrix is out of sync with docs/evidence/client-real-matrix.json; run npm run gen-docs');
      }
    }
  }

  return { ok: errors.length === 0, errors };
}
