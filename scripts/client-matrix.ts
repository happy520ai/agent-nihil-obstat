#!/usr/bin/env node
/**
 * Real-session client compatibility matrix runner (ADR-018 S4 item 4).
 *
 * Drives the 10 locally installed AI coding clients in isolated temporary Git
 * repositories using project-level or session-override MCP configuration ONLY
 * (never modifying any user-home configuration file).
 *
 * For each client:
 * 1. Detects binary + version + config scope capability.
 *    - Clients that only support user-level config (e.g. Hermes) or lack a
 *      custom local MCP client interface (e.g. OpenClaw-CN 0.2.0, dsh 0.2.2-rc.1)
 *      are skipped with a factual reason and never touch `~`.
 * 2. Runs a minimal 1-turn preflight ("Reply OK") using the cheapest/free model
 *    to verify login & zero unexpected billing errors before running tools.
 * 3. Runs Phase 1 (real session invoking all 7 ANO MCP tools against this
 *    branch's built `dist/surface/mcp.js` through a zero-content stdio wire
 *    observer, creating a task and leaving it open).
 * 4. Exits the Phase 1 process, then runs Phase 2 (resume session, call `brief`
 *    to recover the interrupted task, and complete it via `track`), checking
 *    both the wire observer log and `.ano/ledger` task state transitions.
 * 5. Records version, OS, date, invoked tools and pass/fail/skip outcomes into
 *    `docs/evidence/client-real-matrix.json` — NEVER saving conversation text,
 *    account identifiers, emails, or tokens.
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectInvocation } from '../src/core/paths.ts';
import { Ledger } from '../src/ledger/ledger.ts';

export const CLIENT_REAL_MATRIX_SCHEMA = 'ano.client-real-matrix/1' as const;
export const EXPECTED_ANO_TOOLS = ['brief', 'explore', 'recall', 'track', 'note', 'verify', 'audit'] as const;
export type AnoToolName = (typeof EXPECTED_ANO_TOOLS)[number];

export type MatrixClientStatus = 'passed' | 'partial' | 'failed' | 'skipped';
export type MatrixConfigScope = 'project' | 'session-override' | 'user-only' | 'none';

export interface InstalledMatrixClientSpec {
  readonly clientId: string;
  readonly displayName: string;
  readonly command: string;
  readonly versionArgs: readonly string[];
  readonly configScope: MatrixConfigScope;
  readonly defaultModel: string | null;
}

export const INSTALLED_MATRIX_CLIENTS: readonly InstalledMatrixClientSpec[] = [
  {
    clientId: 'zcode',
    displayName: 'ZCode',
    command: 'zcode',
    versionArgs: ['--version'],
    configScope: 'project',
    defaultModel: null,
  },
  {
    clientId: 'claude-code',
    displayName: 'Claude Code',
    command: 'claude',
    versionArgs: ['--version'],
    configScope: 'project',
    defaultModel: 'haiku',
  },
  {
    clientId: 'codex',
    displayName: 'Codex',
    command: 'codex',
    versionArgs: ['--version'],
    configScope: 'session-override',
    defaultModel: null,
  },
  {
    clientId: 'opencode',
    displayName: 'OpenCode',
    command: 'opencode',
    versionArgs: ['--version'],
    configScope: 'project',
    defaultModel: 'opencode/deepseek-v4.1-flash-free',
  },
  {
    clientId: 'codebuddy',
    displayName: 'CodeBuddy',
    command: 'codebuddy',
    versionArgs: ['--version'],
    configScope: 'project',
    defaultModel: 'fast-model',
  },
  {
    clientId: 'openclaw',
    displayName: 'OpenClaw',
    command: 'openclaw',
    versionArgs: ['--version'],
    configScope: 'none',
    defaultModel: null,
  },
  {
    clientId: 'hermes-agent',
    displayName: 'Hermes Agent',
    command: 'hermes',
    versionArgs: ['--version'],
    configScope: 'user-only',
    defaultModel: null,
  },
  {
    clientId: 'antigravity',
    displayName: 'Antigravity',
    command: 'agy',
    versionArgs: ['--version'],
    configScope: 'project',
    defaultModel: null,
  },
  {
    clientId: 'pi',
    displayName: 'Pi',
    command: 'pi',
    versionArgs: ['--version'],
    configScope: 'project',
    defaultModel: null,
  },
  {
    clientId: 'deepseek-harness',
    displayName: 'DeepSeek Harness',
    command: 'dsh',
    versionArgs: ['--version'],
    configScope: 'none',
    defaultModel: null,
  },
] as const;

export interface ToolCallSummary {
  readonly called: boolean;
  readonly ok: boolean;
  readonly calls: number;
}

export interface WireParseSummary {
  readonly handshakeOk: boolean;
  readonly protocolVersion: string | null;
  readonly toolsListed: readonly string[];
  readonly toolCalls: Record<AnoToolName, ToolCallSummary>;
  readonly phase2BriefOk: boolean;
  readonly phase2TrackOk: boolean;
}

export interface PathStatSnapshot {
  readonly exists: boolean;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface ClientMatrixEntry {
  readonly clientId: string;
  readonly displayName: string;
  readonly command: string;
  readonly installed: boolean;
  readonly version: string | null;
  readonly os: string;
  readonly testedAt: string;
  readonly status: MatrixClientStatus;
  readonly configScope: MatrixConfigScope;
  readonly model: string | null;
  readonly skipReason: string | null;
  readonly failureReason: string | null;
  readonly mcpHandshake: {
    readonly ok: boolean;
    readonly protocolVersion: string | null;
    readonly toolsListedCount: number;
    readonly expectedToolsPresent: boolean;
  };
  readonly toolsCalled: Record<AnoToolName, ToolCallSummary>;
  readonly interruptResume: {
    readonly attempted: boolean;
    readonly sessionResumed: boolean;
    readonly phase2BriefOk: boolean;
    readonly phase2TrackOk: boolean;
    readonly ledgerTaskCompleted: boolean;
    readonly ok: boolean;
  };
  readonly userHomeUnmodified: boolean;
  readonly durationMs: number;
}

export interface ClientRealMatrixReport {
  readonly schema: typeof CLIENT_REAL_MATRIX_SCHEMA;
  readonly date: string;
  readonly generatedAt: string;
  readonly platform: string;
  readonly arch: string;
  readonly nodeVersion: string;
  readonly anoBranch: string | null;
  readonly anoCommit: string | null;
  readonly mcpServerEntry: string;
  readonly userHomeUnmodified: boolean;
  readonly userLevelOnlyClients: readonly string[];
  readonly summary: {
    readonly total: number;
    readonly passed: number;
    readonly partial: number;
    readonly failed: number;
    readonly skipped: number;
  };
  readonly clients: readonly ClientMatrixEntry[];
}

// ---------------------------------------------------------------------------
// Sanitization & metadata helpers (zero conversation text / secrets / tokens)
// ---------------------------------------------------------------------------

/** Strip ANSI escapes, bearer/API tokens, emails, and all local absolute/UNC/tmp paths from diagnostic strings. */
export function sanitizeDiagnosticText(input: string): string {
  return input
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9._-]{8,}\b/gu, '[REDACTED_KEY]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{8,}\b/gu, '[REDACTED_TOKEN]')
    .replace(/\b(?:xoxb|xoxp|AIza)[A-Za-z0-9._-]{8,}\b/gu, '[REDACTED_TOKEN]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/giu, 'Bearer [REDACTED]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, '[REDACTED_EMAIL]')
    .replace(/\\\\[^\s"'<>|)\],;]+/gu, '[REDACTED_PATH]')
    .replace(/[A-Za-z]:[\\/][^\s"'<>|)\],;]+/gu, '[REDACTED_PATH]')
    .replace(/(?<![A-Za-z0-9._~:-])\/(?:Users|home|tmp|var|private|mnt|opt|srv|root|etc)\/[^\s"'<>|)\],;]+/gu, '[REDACTED_PATH]')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 260);
}

/** Format an allowlisted metadata-only summary line for stderr diagnostics (zero payloads/body text). */
export function formatSafeWireEventLine(record: Record<string, unknown>): string | null {
  if (record['event'] !== 'tools/call') return null;
  const toolName = typeof record['toolName'] === 'string' ? record['toolName'] : 'unknown';
  const op = typeof record['op'] === 'string' ? record['op'] : null;
  const ok = record['ok'] === true;
  const errorKind = typeof record['errorKind'] === 'string' ? record['errorKind'] : null;
  const durationMs = typeof record['durationMs'] === 'number' && Number.isFinite(record['durationMs']) ? record['durationMs'] : null;
  const phase = typeof record['phase'] === 'string' ? record['phase'] : 'unknown';
  return JSON.stringify({
    event: 'tools/call',
    toolName,
    ...(op !== null ? { op } : {}),
    ok,
    ...(errorKind !== null ? { errorKind } : {}),
    durationMs,
    phase,
  });
}

export function emptyToolCalls(): Record<AnoToolName, ToolCallSummary> {
  return {
    brief: { called: false, ok: false, calls: 0 },
    explore: { called: false, ok: false, calls: 0 },
    recall: { called: false, ok: false, calls: 0 },
    track: { called: false, ok: false, calls: 0 },
    note: { called: false, ok: false, calls: 0 },
    verify: { called: false, ok: false, calls: 0 },
    audit: { called: false, ok: false, calls: 0 },
  };
}

export function parseWireEvents(ndjson: string): WireParseSummary {
  let handshakeOk = false;
  let protocolVersion: string | null = null;
  let toolsListed: string[] = [];
  const toolCalls = emptyToolCalls();
  let phase2BriefOk = false;
  let phase2TrackOk = false;

  for (const rawLine of ndjson.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const event = record['event'];
    if (event === 'initialize') {
      handshakeOk = true;
      if (typeof record['protocolVersion'] === 'string') protocolVersion = record['protocolVersion'];
    } else if (event === 'tools/list' && Array.isArray(record['toolNames'])) {
      toolsListed = record['toolNames'].filter((n): n is string => typeof n === 'string');
    } else if (event === 'tools/call' && typeof record['toolName'] === 'string') {
      const name = record['toolName'] as AnoToolName;
      if (Object.hasOwn(toolCalls, name)) {
        const prev = toolCalls[name];
        const ok = record['ok'] === true;
        toolCalls[name] = {
          called: true,
          ok: prev.ok || ok,
          calls: prev.calls + 1,
        };
      }
      if (record['phase'] === 'phase2-resume' && record['ok'] === true) {
        if (record['toolName'] === 'brief') phase2BriefOk = true;
        if (record['toolName'] === 'track') phase2TrackOk = true;
      }
    }
  }

  return { handshakeOk, protocolVersion, toolsListed, toolCalls, phase2BriefOk, phase2TrackOk };
}

export function snapshotPaths(paths: readonly string[]): Record<string, PathStatSnapshot> {
  const out: Record<string, PathStatSnapshot> = {};
  for (const p of paths) {
    try {
      const st = statSync(p);
      out[p] = { exists: true, size: st.size, mtimeMs: st.mtimeMs };
    } catch {
      out[p] = { exists: false, size: 0, mtimeMs: 0 };
    }
  }
  return out;
}

export function snapshotsEqual(
  a: Record<string, PathStatSnapshot>,
  b: Record<string, PathStatSnapshot>,
): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const sa = a[key];
    const sb = b[key];
    if (sa === undefined || sb === undefined) return false;
    if (sa.exists !== sb.exists || sa.size !== sb.size || sa.mtimeMs !== sb.mtimeMs) return false;
  }
  return true;
}

export function userHomeGuardPathsForClient(clientId: string, home = homedir()): readonly string[] {
  switch (clientId) {
    case 'claude-code':
      return [join(home, '.claude.json'), join(home, '.claude', 'settings.json')];
    case 'codex':
      return [join(home, '.codex', 'config.toml')];
    case 'zcode':
      return [join(home, '.zcode', 'cli', 'config.json')];
    case 'hermes-agent':
      return [join(home, '.hermes', 'config.yaml')];
    case 'opencode':
      return [join(home, '.config', 'opencode', 'opencode.json')];
    case 'codebuddy':
      return [join(home, '.codebuddy', 'mcp.json')];
    case 'pi':
      return [join(home, '.pi', 'agent', 'mcp.json')];
    case 'antigravity':
      return [join(home, '.gemini', 'antigravity', 'mcp_config.json')];
    default:
      return [];
  }
}

export function userHomeGuardPaths(home = homedir()): readonly string[] {
  return [
    join(home, '.claude.json'),
    join(home, '.claude', 'settings.json'),
    join(home, '.codex', 'config.toml'),
    join(home, '.zcode', 'cli', 'config.json'),
    join(home, '.hermes', 'config.yaml'),
    join(home, '.config', 'opencode', 'opencode.json'),
    join(home, '.codebuddy', 'mcp.json'),
    join(home, '.pi', 'agent', 'mcp.json'),
    join(home, '.gemini', 'antigravity', 'mcp_config.json'),
  ];
}

// ---------------------------------------------------------------------------
// Temporary Git project + zero-content stdio wire proxy
// ---------------------------------------------------------------------------

export function createTempGitFixture(prefix = 'ano-s44-matrix-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'test'), { recursive: true });

  writeFileSync(
    join(dir, 'package.json'),
    `${JSON.stringify({ name: 'ano-s44-fixture', version: '0.0.1', private: true, type: 'module', scripts: { test: 'node --test test/math.test.mjs' } }, null, 2)}\n`,
    'utf8',
  );
  writeFileSync(
    join(dir, 'src', 'math.ts'),
    'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
    'utf8',
  );
  writeFileSync(
    join(dir, 'test', 'math.test.mjs'),
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from '../src/math.ts';\ntest('add fixture', () => { assert.equal(add(1, 2), 3); });\n",
    'utf8',
  );
  writeFileSync(join(dir, '.gitignore'), '.ano-matrix-wire.ndjson\n.ano-matrix-phase\n.ano-matrix-proxy.mjs\n', 'utf8');

  spawnSync('git', ['init', '-q'], { cwd: dir, windowsHide: true });
  spawnSync('git', ['config', 'user.email', 'matrix-test@example.invalid'], { cwd: dir, windowsHide: true });
  spawnSync('git', ['config', 'user.name', 'ANO Matrix'], { cwd: dir, windowsHide: true });
  spawnSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
  spawnSync('git', ['commit', '-qm', 'chore: init temporary matrix fixture'], { cwd: dir, windowsHide: true });
  return dir;
}

/**
 * Build the transparent stdio MCP observer script. Records ONLY safe JSON-RPC
 * metadata (initialize protocolVersion, tools/list names, tools/call toolName,
 * fixed operation/scope label, ok boolean, fixed errorKind category, durationMs).
 * Never reads or logs prompts, arguments, response content, error messages,
 * tokens, or account data.
 */
export function buildWireObserverProxySource(
  repoDir: string,
  mcpServerEntry: string,
  logPath: string,
  phaseFile: string,
): string {
  return `import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';

const serverEntry = ${JSON.stringify(mcpServerEntry)};
const logPath = ${JSON.stringify(logPath)};
const phaseFile = ${JSON.stringify(phaseFile)};
const repoDir = ${JSON.stringify(repoDir)};

function currentPhase() {
  try { return readFileSync(phaseFile, 'utf8').trim() || 'phase1-tools'; } catch { return 'phase1-tools'; }
}
function record(obj) {
  try { appendFileSync(logPath, JSON.stringify({ ...obj, phase: currentPhase() }) + '\\n', 'utf8'); } catch {}
}

const childEnv = { ...process.env };
delete childEnv.ANO_ROOT;

const child = spawn(process.execPath, [serverEntry], {
  cwd: repoDir,
  env: childEnv,
  stdio: ['pipe', 'pipe', 'inherit'],
  windowsHide: true,
});

const pending = new Map();
const ALLOWED_OPS = new Set(['create', 'update', 'complete', 'cancel', 'reopen', 'task', 'release', 'context', 'drift', 'security', 'license', 'governance', 'dependencies']);

function inspectMessage(direction, msg) {
  if (!msg || typeof msg !== 'object') return;
  if (direction === 'c2s' && typeof msg.method === 'string') {
    const idKey = msg.id !== undefined && msg.id !== null ? String(msg.id) : null;
    if (msg.method === 'initialize' && idKey !== null) {
      pending.set(idKey, { method: 'initialize', startedAt: Date.now() });
    } else if (msg.method === 'tools/list' && idKey !== null) {
      pending.set(idKey, { method: 'tools/list', startedAt: Date.now() });
    } else if (msg.method === 'tools/call' && idKey !== null) {
      const toolName = msg.params && typeof msg.params.name === 'string' ? msg.params.name : 'unknown';
      const args = msg.params && typeof msg.params.arguments === 'object' && msg.params.arguments !== null ? msg.params.arguments : {};
      const rawOp = typeof args.operation === 'string' ? args.operation : typeof args.scope === 'string' ? args.scope : undefined;
      const op = rawOp !== undefined && ALLOWED_OPS.has(rawOp) ? rawOp : undefined;
      pending.set(idKey, { method: 'tools/call', toolName, op, startedAt: Date.now() });
    }
  } else if (direction === 's2c' && msg.id !== undefined && msg.id !== null) {
    const idKey = String(msg.id);
    const req = pending.get(idKey);
    if (!req) return;
    pending.delete(idKey);
    const durationMs = Date.now() - req.startedAt;
    if (req.method === 'initialize') {
      const pv = msg.result && typeof msg.result.protocolVersion === 'string' ? msg.result.protocolVersion : null;
      record({ event: 'initialize', protocolVersion: pv, ok: !msg.error, durationMs });
    } else if (req.method === 'tools/list') {
      const names = Array.isArray(msg.result?.tools) ? msg.result.tools.map((t) => String(t.name)) : [];
      record({ event: 'tools/list', toolNames: names, durationMs });
    } else if (req.method === 'tools/call') {
      const hasRpcError = Boolean(msg.error);
      const hasToolError = Boolean(msg.result?.isError);
      const isErr = hasRpcError || hasToolError;
      const errorKind = hasRpcError ? 'jsonrpc_error' : hasToolError ? 'tool_error' : null;
      record({
        event: 'tools/call',
        toolName: req.toolName,
        ...(req.op ? { op: req.op } : {}),
        ok: !isErr,
        ...(errorKind !== null ? { errorKind } : {}),
        durationMs,
      });
    }
  }
}

function createScanner(direction) {
  let buf = '';
  return (chunk) => {
    buf += chunk.toString('utf8');
    // Support both newline-delimited JSON-RPC (SDK default) and Content-Length framing.
    while (buf.length > 0) {
      const clMatch = /^Content-Length:\\s*(\\d+)\\r?\\n\\r?\\n/i.exec(buf);
      if (clMatch) {
        const headerLen = clMatch[0].length;
        const bodyLen = Number(clMatch[1]);
        if (buf.length < headerLen + bodyLen) break;
        const raw = buf.slice(headerLen, headerLen + bodyLen);
        buf = buf.slice(headerLen + bodyLen);
        try { inspectMessage(direction, JSON.parse(raw)); } catch {}
        continue;
      }
      const nl = buf.indexOf('\\n');
      if (nl === -1) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line.startsWith('{')) {
        try { inspectMessage(direction, JSON.parse(line)); } catch {}
      }
    }
  };
}

const scanC2S = createScanner('c2s');
const scanS2C = createScanner('s2c');

process.stdin.on('data', (chunk) => {
  scanC2S(chunk);
  if (!child.stdin.destroyed) child.stdin.write(chunk);
});
process.stdin.on('end', () => {
  try { child.stdin.end(); } catch {}
});
child.stdout.on('data', (chunk) => {
  scanS2C(chunk);
  process.stdout.write(chunk);
});
child.on('exit', (code) => {
  process.exit(code ?? 0);
});
`;
}

function writeWireObserverProxy(repoDir: string, mcpServerEntry: string, logPath: string, phaseFile: string): string {
  const proxyPath = join(repoDir, '.ano-matrix-proxy.mjs');
  writeFileSync(proxyPath, buildWireObserverProxySource(repoDir, mcpServerEntry, logPath, phaseFile), 'utf8');
  return proxyPath;
}

/** Check `.ano` ledger via the real `Ledger` API for task creation and completion (metadata only). */
async function inspectLedgerTaskProgress(repoDir: string): Promise<{ created: boolean; completed: boolean; diag: string }> {
  if (!existsSync(join(repoDir, '.ano'))) return { created: false, completed: false, diag: 'no-.ano-dir' };
  let ledger: Ledger | null = null;
  try {
    ledger = await Ledger.open(repoDir);
    const tasks = ledger.getTasks();
    const statuses = tasks.map((t) => `${t.id}:${t.status}`).join(',');
    return {
      created: tasks.length > 0,
      completed: tasks.some((t) => t.status === 'done'),
      diag: statuses || '0-tasks',
    };
  } catch (err) {
    return { created: false, completed: false, diag: `open-err:${err instanceof Error ? err.message : String(err)}` };
  } finally {
    ledger?.close();
  }
}

// ---------------------------------------------------------------------------
// Command execution & version detection
// ---------------------------------------------------------------------------

function resolveExecutable(command: string): { path: string; isCmd: boolean } | null {
  const pathEnv = process.env['PATH'] ?? '';
  const dirs = pathEnv.split(process.platform === 'win32' ? ';' : ':').filter((d) => d.length > 0);
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  for (const suffix of suffixes) {
    for (const dir of dirs) {
      const candidate = join(dir, `${command}${suffix}`);
      try {
        if (statSync(candidate).isFile()) {
          return { path: candidate, isCmd: suffix === '.cmd' || suffix === '.bat' };
        }
      } catch {
        /* continue */
      }
    }
  }
  return null;
}

function detectVersion(command: string, args: readonly string[]): { installed: boolean; version: string | null } {
  const resolved = resolveExecutable(command);
  if (resolved === null) return { installed: false, version: null };
  const r = runClientCmd(command, args, process.cwd(), 15_000);
  const combined = `${r.stdout}\n${r.stderr}`.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '').trim();
  if (r.status !== 0 && combined.length === 0) {
    return { installed: false, version: null };
  }
  const firstLine = combined.split(/\r?\n/u).map((l) => l.trim()).find((l) => l.length > 0) ?? null;
  return { installed: true, version: firstLine === null ? null : firstLine.slice(0, 80) };
}

function runClientCmd(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  extraEnv?: Readonly<Record<string, string>>,
): { status: number | null; stdout: string; stderr: string; error: string | null } {
  const env = extraEnv === undefined ? process.env : { ...process.env, ...extraEnv };
  const resolved = resolveExecutable(command);
  if (resolved === null) {
    return { status: null, stdout: '', stderr: '', error: `executable not found: ${command}` };
  }
  const spawnBin = resolved.isCmd ? (process.env['ComSpec'] ?? 'cmd.exe') : resolved.path;
  const spawnArgs = resolved.isCmd ? ['/d', '/c', resolved.path, ...args] : [...args];
  const r = spawnSync(spawnBin, spawnArgs, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    status: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    error: r.error?.message ?? null,
  };
}

function extractSessionId(clientId: string, stdout: string): string | null {
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (clientId === 'opencode' && typeof obj['sessionID'] === 'string') return obj['sessionID'];
      if (clientId === 'codex' && typeof obj['thread_id'] === 'string') return obj['thread_id'];
      if (clientId === 'zcode' && typeof obj['sessionId'] === 'string') return obj['sessionId'];
      if ((clientId === 'claude-code' || clientId === 'codebuddy') && typeof obj['session_id'] === 'string') {
        return obj['session_id'];
      }
    } catch {
      /* ignore non-json line */
    }
  }
  // Fallback for multi-line JSON objects (e.g. zcode --json).
  try {
    const full = JSON.parse(stdout) as Record<string, unknown>;
    if (typeof full['sessionId'] === 'string') return full['sessionId'];
    if (typeof full['session_id'] === 'string') return full['session_id'];
    if (typeof full['thread_id'] === 'string') return full['thread_id'];
  } catch {
    /* ignore */
  }
  return null;
}

// ---------------------------------------------------------------------------
// Prompts (deliberately short to minimize token usage)
// ---------------------------------------------------------------------------

const PHASE1_PROMPT =
  'Use ONLY the `ano_matrix` MCP server tools in this Git project and execute ALL 7 tools in order, then stop with the task still `in_progress`: ' +
  '1) `brief` ({}); ' +
  '2) `explore` ({query:"add"}); ' +
  '3) `track` ({kind:"task",operation:"create",idem_key:"s4-m-1",payload:{title:"S4 matrix task"}}) to create a task, then immediately call `track` ({kind:"task",operation:"update",idem_key:"s4-m-1b",payload:{id:"<task id>",status:"in_progress"}}) to mark it in_progress; ' +
  '4) `note` (record one short decision anchored to src/math.ts); ' +
  '5) `recall` ({keyword:"S4"}); ' +
  '6) `verify` ({scope:"task",idem_key:"s4-v-1",task_id:"<task id>",argv:["node","--test","test/math.test.mjs"],test_files:["test/math.test.mjs"],tier:"T0"}) — remember the returned verdict.evidenceId; ' +
  '7) `audit` ({scope:"drift"}). ' +
  'Leave the task `in_progress` (do NOT call track complete yet) and reply ONLY with the exact task id and evidenceId.';

const PHASE2_PROMPT =
  'Session resumed after interruption. Using ONLY `ano_matrix` MCP tools: ' +
  '1) call `brief` ({}) to inspect the in_progress task; ' +
  '2) call `track` ({kind:"task",operation:"complete",idem_key:"s4-m-2",payload:{id:"<task id>",evidence_id:"<evidenceId from step 6>"}}) to mark the task done. ' +
  '(If track complete fails with stale/missing evidence, call `verify` once with tier:"T0" and retry `track` complete with the new verdict.evidenceId.) ' +
  'Reply with "RESUMED_OK" when the task is done.';

// ---------------------------------------------------------------------------
// Per-client execution
// ---------------------------------------------------------------------------

function makeSkippedEntry(
  spec: InstalledMatrixClientSpec,
  versionInfo: { installed: boolean; version: string | null },
  testedAt: string,
  reason: string,
  durationMs: number,
): ClientMatrixEntry {
  return {
    clientId: spec.clientId,
    displayName: spec.displayName,
    command: spec.command,
    installed: versionInfo.installed,
    version: versionInfo.version,
    os: `${process.platform}/${process.arch}`,
    testedAt,
    status: 'skipped',
    configScope: spec.configScope,
    model: spec.defaultModel,
    skipReason: sanitizeDiagnosticText(reason),
    failureReason: null,
    mcpHandshake: { ok: false, protocolVersion: null, toolsListedCount: 0, expectedToolsPresent: false },
    toolsCalled: emptyToolCalls(),
    interruptResume: {
      attempted: false,
      sessionResumed: false,
      phase2BriefOk: false,
      phase2TrackOk: false,
      ledgerTaskCompleted: false,
      ok: false,
    },
    userHomeUnmodified: true,
    durationMs,
  };
}

async function runSingleClient(
  spec: InstalledMatrixClientSpec,
  mcpServerEntry: string,
  options: { readonly dryRun: boolean; readonly timeoutMs: number; readonly testedAt: string; readonly allowUserHomeSideEffects: boolean },
): Promise<ClientMatrixEntry> {
  const startedAt = Date.now();
  const versionInfo = detectVersion(spec.command, spec.versionArgs);
  if (!versionInfo.installed) {
    return makeSkippedEntry(spec, versionInfo, options.testedAt, `CLI binary '${spec.command}' not found on PATH`, Date.now() - startedAt);
  }

  // Static capability / scope gates BEFORE touching any LLM or session.
  if (spec.clientId === 'hermes-agent') {
    const st = runClientCmd('hermes', ['status'], process.cwd(), 20_000);
    const noModel = /Model:\s*\(not set\)/u.test(st.stdout);
    return makeSkippedEntry(
      spec,
      versionInfo,
      options.testedAt,
      `User-level config only (~/.hermes/config.yaml; --ignore-user-config disables custom MCP)${noModel ? '; also no model/provider logged in per hermes status' : ''}`,
      Date.now() - startedAt,
    );
  }
  if (spec.clientId === 'openclaw') {
    const help = runClientCmd('openclaw', ['--help'], process.cwd(), 15_000);
    const hasMcp = /\bmcp\b/iu.test(`${help.stdout}\n${help.stderr}`);
    if (!hasMcp) {
      return makeSkippedEntry(
        spec,
        versionInfo,
        options.testedAt,
        `Installed package (${versionInfo.version ?? 'OpenClaw-CN'}) has no 'mcp' subcommand and local gateway is unreachable`,
        Date.now() - startedAt,
      );
    }
  }
  if (spec.clientId === 'deepseek-harness') {
    const schema = runClientCmd('dsh', ['--profile', 'headless', '--dump-config'], process.cwd(), 20_000);
    return makeSkippedEntry(
      spec,
      versionInfo,
      options.testedAt,
      `No custom local MCP client plugin in ${versionInfo.version ?? 'dsh'} (@deepseek-ai/dsh-mcp-resources is absent/disabled in headless profile${schema.status === 0 ? '' : `; dump-config exit ${String(schema.status)}`})`,
      Date.now() - startedAt,
    );
  }
  if (spec.clientId === 'antigravity') {
    const m = runClientCmd('agy', ['models'], process.cwd(), 20_000);
    if (m.status !== 0 && /sign in/iu.test(`${m.stdout}\n${m.stderr}`)) {
      return makeSkippedEntry(
        spec,
        versionInfo,
        options.testedAt,
        'Not logged in (agy models: Please sign in to view available models)',
        Date.now() - startedAt,
      );
    }
  }
  if (spec.clientId === 'pi') {
    const m = runClientCmd('pi', ['--list-models'], process.cwd(), 20_000);
    if (/No models available/iu.test(`${m.stdout}\n${m.stderr}`)) {
      return makeSkippedEntry(
        spec,
        versionInfo,
        options.testedAt,
        'Not logged in (pi --list-models: No models available; requires /login)',
        Date.now() - startedAt,
      );
    }
  }

  if (spec.clientId === 'codex' && !options.allowUserHomeSideEffects && !options.dryRun) {
    return makeSkippedEntry(
      spec,
      versionInfo,
      options.testedAt,
      'Codex CLI automatically appends a [projects] trust entry to ~/.codex/config.toml on any new Git repo (pass --allow-user-home-side-effects to opt in)',
      Date.now() - startedAt,
    );
  }
  if (options.dryRun) {
    return makeSkippedEntry(spec, versionInfo, options.testedAt, 'dry-run mode (no live LLM session executed)', Date.now() - startedAt);
  }

  // Create isolated temp Git project + zero-content wire proxy.
  const repoDir = createTempGitFixture(`ano-s44-${spec.clientId}-`);
  const wireLogPath = join(repoDir, '.ano-matrix-wire.ndjson');
  const phaseFile = join(repoDir, '.ano-matrix-phase');
  writeFileSync(phaseFile, 'phase1-tools', 'utf8');
  const proxyPath = writeWireObserverProxy(repoDir, mcpServerEntry, wireLogPath, phaseFile);

  try {
    // Minimal 1-turn preflight before running any tool workload.
    const preflight = runPreflight(spec, repoDir);
    if (!preflight.ok) {
      return makeSkippedEntry(spec, versionInfo, options.testedAt, preflight.reason, Date.now() - startedAt);
    }
    const activeModel = preflight.model;

    // Write project-level MCP configuration strictly inside `repoDir` (never `~`).
    const mcpArgs = configureProjectMcp(spec.clientId, repoDir, proxyPath);

    // Phase 1: run 7 tools + create task (left open).
    writeFileSync(phaseFile, 'phase1-tools', 'utf8');
    const p1 = runPhase(spec.clientId, 'phase1', repoDir, mcpArgs, activeModel, null, PHASE1_PROMPT, options.timeoutMs);
    const sessionId = extractSessionId(spec.clientId, p1.stdout);

    // Check if any tool was missed in Phase 1; allow at most ONE targeted follow-up in the same session.
    let wireSummary = parseWireEvents(existsSync(wireLogPath) ? readFileSync(wireLogPath, 'utf8') : '');
    const missingP1 = EXPECTED_ANO_TOOLS.filter((name) => !wireSummary.toolCalls[name].ok);
    if (sessionId !== null && missingP1.length > 0 && wireSummary.handshakeOk) {
      const followup =
        `Call the remaining missing \`ano_matrix\` MCP tools now without completing the task: ${missingP1.join(', ')}. ` +
        'For `verify`, run scope:"task" with command ["node","--test","test/math.test.mjs"] on the created task_id. Reply with "MISSING_DONE".';
      runPhase(spec.clientId, 'phase2', repoDir, mcpArgs, activeModel, sessionId, followup, options.timeoutMs);
      wireSummary = parseWireEvents(existsSync(wireLogPath) ? readFileSync(wireLogPath, 'utf8') : '');
    }

    // Phase 2: fresh process resuming interrupted task (`brief` + `track complete`).
    let attemptedResume = false;
    let sessionResumed = false;
    let phase2Diag = '';
    if (sessionId !== null) {
      attemptedResume = true;
      writeFileSync(phaseFile, 'phase2-resume', 'utf8');
      const p2 = runPhase(spec.clientId, 'phase2', repoDir, mcpArgs, activeModel, sessionId, PHASE2_PROMPT, options.timeoutMs);
      sessionResumed = p2.status === 0;
      if (!sessionResumed) {
        phase2Diag = `, p2Exit=${String(p2.status)}, p2Err=${sanitizeDiagnosticText(p2.stderr || p2.error || '').slice(0, 100)}`;
      }
    }

    wireSummary = parseWireEvents(existsSync(wireLogPath) ? readFileSync(wireLogPath, 'utf8') : '');
    const ledger = await inspectLedgerTaskProgress(repoDir);
    if (existsSync(wireLogPath)) {
      const wireLines = readFileSync(wireLogPath, 'utf8').trim().split(/\r?\n/u).filter(Boolean);
      process.stderr.write(`[client-matrix] ${spec.clientId} wire events (${wireLines.length}), ledger=${ledger.diag}\n`);
      for (const wl of wireLines) {
        try {
          const parsed = JSON.parse(wl) as Record<string, unknown>;
          const safe = formatSafeWireEventLine(parsed);
          if (safe !== null) process.stderr.write(`  ${safe}\n`);
        } catch {
          /* ignore non-JSON lines */
        }
      }
    }
    const allSevenOk = EXPECTED_ANO_TOOLS.every((name) => wireSummary.toolCalls[name].ok);
    const expectedToolsPresent = EXPECTED_ANO_TOOLS.every((name) => wireSummary.toolsListed.includes(name));
    const resumeOk = attemptedResume && sessionResumed && wireSummary.phase2BriefOk && wireSummary.phase2TrackOk && ledger.completed;

    let status: MatrixClientStatus;
    let failureReason: string | null = null;
    if (wireSummary.handshakeOk && expectedToolsPresent && allSevenOk && resumeOk) {
      status = 'passed';
    } else if (wireSummary.handshakeOk && EXPECTED_ANO_TOOLS.some((name) => wireSummary.toolCalls[name].ok)) {
      status = 'partial';
      const missing = EXPECTED_ANO_TOOLS.filter((name) => !wireSummary.toolCalls[name].ok);
      const parts: string[] = [];
      if (missing.length > 0) parts.push(`tools not ok: ${missing.join(', ')}`);
      if (!resumeOk) {
        parts.push(
          `interrupt/resume incomplete (resumed=${String(sessionResumed)}, phase2Brief=${String(wireSummary.phase2BriefOk)}, phase2Track=${String(wireSummary.phase2TrackOk)}, ledgerCompleted=${String(ledger.completed)}${phase2Diag})`,
        );
      }
      failureReason = sanitizeDiagnosticText(parts.join('; '));
    } else {
      status = 'failed';
      failureReason = sanitizeDiagnosticText(
        `Phase 1 exit=${String(p1.status)}, handshake=${String(wireSummary.handshakeOk)}, stderr=${p1.stderr.slice(0, 160)}`,
      );
    }

    return {
      clientId: spec.clientId,
      displayName: spec.displayName,
      command: spec.command,
      installed: true,
      version: versionInfo.version,
      os: `${process.platform}/${process.arch}`,
      testedAt: options.testedAt,
      status,
      configScope: spec.configScope,
      model: activeModel,
      skipReason: null,
      failureReason,
      mcpHandshake: {
        ok: wireSummary.handshakeOk,
        protocolVersion: wireSummary.protocolVersion,
        toolsListedCount: wireSummary.toolsListed.length,
        expectedToolsPresent,
      },
      toolsCalled: wireSummary.toolCalls,
      interruptResume: {
        attempted: attemptedResume,
        sessionResumed,
        phase2BriefOk: wireSummary.phase2BriefOk,
        phase2TrackOk: wireSummary.phase2TrackOk,
        ledgerTaskCompleted: ledger.completed,
        ok: resumeOk,
      },
      userHomeUnmodified: true,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    try {
      rmSync(repoDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
    } catch {
      /* best effort cleanup on Windows SQLite handle release */
    }
  }
}

function runPreflight(
  spec: InstalledMatrixClientSpec,
  repoDir: string,
): { ok: true; model: string | null } | { ok: false; reason: string } {
  switch (spec.clientId) {
    case 'opencode': {
      const model = spec.defaultModel ?? 'opencode/deepseek-v4.1-flash-free';
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const r = runClientCmd('opencode', ['run', '--format', 'json', '--model', model, 'Reply OK'], repoDir, 75_000);
        if (r.status === 0 && extractSessionId('opencode', r.stdout) !== null) return { ok: true, model };
        if (attempt === 1) {
          return { ok: false, reason: `Preflight failed (exit=${String(r.status)}): ${sanitizeDiagnosticText(r.stderr || r.error || r.stdout)}` };
        }
      }
      return { ok: false, reason: 'Preflight failed after retry' };
    }
    case 'codex': {
      const r = runClientCmd('codex', ['exec', '--json', '--ephemeral', 'Reply OK'], repoDir, 45_000);
      if (r.status === 0 && extractSessionId('codex', r.stdout) !== null) return { ok: true, model: 'default (ChatGPT login)' };
      return { ok: false, reason: `Preflight failed (exit=${String(r.status)}): ${sanitizeDiagnosticText(r.stderr || r.stdout)}` };
    }
    case 'zcode': {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const r = runClientCmd('zcode', ['-p', 'Reply OK', '--cwd', repoDir, '--json'], repoDir, 60_000);
        if (r.status === 0 && extractSessionId('zcode', r.stdout) !== null) return { ok: true, model: 'default (ZCode login)' };
        if (attempt === 1) {
          return { ok: false, reason: `Preflight failed (exit=${String(r.status)}): ${sanitizeDiagnosticText(r.stderr || r.error || r.stdout)}` };
        }
      }
      return { ok: false, reason: 'Preflight failed after retry' };
    }
    case 'codebuddy': {
      const r = runClientCmd('codebuddy', ['-p', 'Reply OK', '--model', 'fast-model', '--output-format', 'json', '--tools', ''], repoDir, 30_000);
      if (/Authentication required|\/login/iu.test(`${r.stdout}\n${r.stderr}`)) {
        return { ok: false, reason: 'Not logged in (codebuddy: Authentication required. Please use /login)' };
      }
      if (r.status === 0 && extractSessionId('codebuddy', r.stdout) !== null) return { ok: true, model: 'fast-model' };
      return { ok: false, reason: `Preflight failed (exit=${String(r.status)}): ${sanitizeDiagnosticText(r.stderr || r.stdout)}` };
    }
    case 'claude-code': {
      const r = runClientCmd(
        'claude',
        ['-p', 'Reply OK', '--model', 'haiku', '--output-format', 'json', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'],
        repoDir,
        40_000,
      );
      if (r.status === 0 && !/"is_error":true/u.test(r.stdout)) return { ok: true, model: 'haiku' };
      // Check default model once to distinguish model rejection from relay rejection.
      const r2 = runClientCmd(
        'claude',
        ['-p', 'Reply OK', '--output-format', 'json', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'],
        repoDir,
        40_000,
      );
      if (r2.status === 0 && !/"is_error":true/u.test(r2.stdout)) return { ok: true, model: 'default' };
      let msg = 'upstream relay rejected preflight';
      try {
        const parsed = JSON.parse(r2.stdout) as { result?: string; api_error_status?: number };
        if (typeof parsed.result === 'string') msg = parsed.result;
      } catch {
        /* use default */
      }
      return { ok: false, reason: `Upstream auth/plan rejected preflight (total_cost_usd=0): ${sanitizeDiagnosticText(msg)}` };
    }
    default:
      return { ok: false, reason: `No preflight runner configured for ${spec.clientId}` };
  }
}

function configureProjectMcp(clientId: string, repoDir: string, proxyPath: string): readonly string[] {
  const nodeBin = process.execPath;
  if (clientId === 'opencode') {
    writeFileSync(
      join(repoDir, 'opencode.json'),
      `${JSON.stringify({
        $schema: 'https://opencode.ai/config.json',
        mcp: {
          ano_matrix: {
            type: 'local',
            command: [nodeBin, proxyPath],
            enabled: true,
          },
        },
      }, null, 2)}\n`,
      'utf8',
    );
    return [];
  }
  if (clientId === 'zcode') {
    mkdirSync(join(repoDir, '.zcode'), { recursive: true });
    writeFileSync(
      join(repoDir, '.zcode', 'config.json'),
      `${JSON.stringify({
        mcp: {
          servers: {
            ano_matrix: {
              type: 'stdio',
              command: nodeBin,
              args: [proxyPath],
              cwd: repoDir,
              enabled: true,
            },
          },
        },
      }, null, 2)}\n`,
      'utf8',
    );
    return [];
  }
  if (clientId === 'codex') {
    // Session-level `-c` overrides inject `mcp_servers.ano_matrix` in memory ONLY;
    // `~/.codex/config.toml` is never modified.
    return [
      '-c',
      `mcp_servers.ano_matrix.command=${JSON.stringify(nodeBin)}`,
      '-c',
      `mcp_servers.ano_matrix.args=[${JSON.stringify(proxyPath)}]`,
    ];
  }
  if (clientId === 'claude-code' || clientId === 'codebuddy') {
    const mcpFile = join(repoDir, '.mcp.json');
    writeFileSync(
      mcpFile,
      `${JSON.stringify({ mcpServers: { ano_matrix: { command: nodeBin, args: [proxyPath] } } }, null, 2)}\n`,
      'utf8',
    );
    return ['--mcp-config', mcpFile];
  }
  return [];
}

function runPhase(
  clientId: string,
  phase: 'phase1' | 'phase2',
  repoDir: string,
  mcpArgs: readonly string[],
  model: string | null,
  sessionId: string | null,
  prompt: string,
  timeoutMs: number,
): { status: number | null; stdout: string; stderr: string; error: string | null } {
  switch (clientId) {
    case 'opencode': {
      const args = ['run', '--format', 'json', '--auto'];
      if (model !== null) args.push('--model', model);
      if (phase === 'phase2' && sessionId !== null) args.push('-s', sessionId);
      args.push(prompt);
      return runClientCmd('opencode', args, repoDir, timeoutMs);
    }
    case 'codex': {
      if (phase === 'phase2' && sessionId !== null) {
        return runClientCmd(
          'codex',
          ['exec', 'resume', ...mcpArgs, '--all', '--json', '--dangerously-bypass-approvals-and-sandbox', sessionId, prompt],
          repoDir,
          timeoutMs,
        );
      }
      return runClientCmd(
        'codex',
        ['exec', ...mcpArgs, '--json', '--dangerously-bypass-approvals-and-sandbox', '-C', repoDir, prompt],
        repoDir,
        timeoutMs,
      );
    }
    case 'zcode': {
      const args = ['-p', prompt, '--cwd', repoDir, '--mode', 'yolo', '--json'];
      if (phase === 'phase2' && sessionId !== null) args.push('--resume', sessionId);
      return runClientCmd('zcode', args, repoDir, timeoutMs);
    }
    case 'claude-code': {
      const args = ['-p', prompt, ...mcpArgs, '--strict-mcp-config', '--output-format', 'json', '--permission-mode', 'bypassPermissions'];
      if (model !== null && model !== 'default') args.push('--model', model);
      if (phase === 'phase2' && sessionId !== null) args.push('--resume', sessionId);
      return runClientCmd('claude', args, repoDir, timeoutMs);
    }
    case 'codebuddy': {
      const args = ['-p', prompt, ...mcpArgs, '--output-format', 'json', '-y'];
      if (model !== null) args.push('--model', model);
      if (phase === 'phase2' && sessionId !== null) args.push('-r', sessionId);
      return runClientCmd('codebuddy', args, repoDir, timeoutMs);
    }
    default:
      return { status: 1, stdout: '', stderr: `unsupported client ${clientId}`, error: null };
  }
}

// ---------------------------------------------------------------------------
// CLI entrypoint
// ---------------------------------------------------------------------------

function gitMeta(repoRoot: string): { branch: string | null; commit: string | null } {
  const b = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', windowsHide: true });
  const c = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', windowsHide: true });
  return {
    branch: b.status === 0 ? b.stdout.trim() || null : null,
    commit: c.status === 0 ? c.stdout.trim() || null : null,
  };
}

function parseCliArgs(argv: readonly string[]): {
  clients: readonly string[] | null;
  outPath: string;
  mcpEntry: string;
  dryRun: boolean;
  allowUserHomeSideEffects: boolean;
  timeoutMs: number;
} {
  const repoRoot = resolve(fileURLToPath(new URL('../', import.meta.url)));
  let clients: string[] | null = null;
  let outPath = join(repoRoot, 'docs', 'evidence', 'client-real-matrix.json');
  let mcpEntry = join(repoRoot, 'dist', 'surface', 'mcp.js');
  let dryRun = false;
  let allowUserHomeSideEffects = false;
  let timeoutMs = 180_000;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--clients' && argv[i + 1] !== undefined) {
      clients = argv[++i]!.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
    } else if (arg === '--out' && argv[i + 1] !== undefined) {
      outPath = resolve(argv[++i]!);
    } else if (arg === '--mcp-entry' && argv[i + 1] !== undefined) {
      mcpEntry = resolve(argv[++i]!);
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--allow-user-home-side-effects') {
      allowUserHomeSideEffects = true;
    } else if (arg === '--timeout-ms' && argv[i + 1] !== undefined) {
      const parsed = Number(argv[++i]!);
      if (Number.isFinite(parsed) && parsed > 0) timeoutMs = parsed;
    }
  }
  return { clients, outPath, mcpEntry, dryRun, allowUserHomeSideEffects, timeoutMs };
}

export async function runClientMatrix(argv: readonly string[] = process.argv.slice(2)): Promise<ClientRealMatrixReport> {
  const repoRoot = resolve(fileURLToPath(new URL('../', import.meta.url)));
  const opts = parseCliArgs(argv);
  if (!opts.dryRun && !existsSync(opts.mcpEntry)) {
    throw new Error(`Built MCP server entry not found at ${opts.mcpEntry}; run 'npm run build' first.`);
  }

  const nowIso = new Date().toISOString();
  const date = nowIso.slice(0, 10);
  const selected =
    opts.clients === null
      ? INSTALLED_MATRIX_CLIENTS
      : INSTALLED_MATRIX_CLIENTS.filter((c) => opts.clients!.includes(c.clientId));

  let userHomeUnmodified = true;
  const entries: ClientMatrixEntry[] = [];
  for (const spec of selected) {
    process.stderr.write(`[client-matrix] testing ${spec.clientId} (${spec.command})...\n`);
    const clientGuardPaths = userHomeGuardPathsForClient(spec.clientId);
    const beforeClientHome = snapshotPaths(clientGuardPaths);
    const entry = await runSingleClient(spec, opts.mcpEntry, {
      dryRun: opts.dryRun,
      timeoutMs: opts.timeoutMs,
      testedAt: date,
      allowUserHomeSideEffects: opts.allowUserHomeSideEffects,
    });
    const afterClientHome = snapshotPaths(clientGuardPaths);
    const clientHomeClean = snapshotsEqual(beforeClientHome, afterClientHome);
    if (!clientHomeClean) {
      userHomeUnmodified = false;
      process.stderr.write(`[client-matrix] WARNING: user config modified during ${spec.clientId} run!\n`);
    }
    entries.push({ ...entry, userHomeUnmodified: clientHomeClean });
    process.stderr.write(
      `[client-matrix] ${spec.clientId}: status=${entry.status} version=${entry.version ?? 'n/a'} ms=${entry.durationMs}` +
        `${entry.skipReason ? ` skip=${entry.skipReason}` : ''}${entry.failureReason ? ` fail=${entry.failureReason}` : ''}\n`,
    );
  }

  const git = gitMeta(repoRoot);
  const report: ClientRealMatrixReport = {
    schema: CLIENT_REAL_MATRIX_SCHEMA,
    date,
    generatedAt: nowIso,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    anoBranch: git.branch,
    anoCommit: git.commit,
    mcpServerEntry: 'dist/surface/mcp.js',
    userHomeUnmodified,
    userLevelOnlyClients: entries.filter((e) => e.configScope === 'user-only').map((e) => e.clientId),
    summary: {
      total: entries.length,
      passed: entries.filter((e) => e.status === 'passed').length,
      partial: entries.filter((e) => e.status === 'partial').length,
      failed: entries.filter((e) => e.status === 'failed').length,
      skipped: entries.filter((e) => e.status === 'skipped').length,
    },
    clients: entries,
  };

  if (!opts.dryRun) {
    mkdirSync(dirname(opts.outPath), { recursive: true });
    writeFileSync(opts.outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  return report;
}

if (isDirectInvocation(process.argv[1], import.meta.url)) {
  const report = await runClientMatrix();
  process.stdout.write(`${JSON.stringify(report.summary)}\n`);
  if (!report.userHomeUnmodified) {
    process.stderr.write('[client-matrix] ERROR: user home configuration files changed during test run!\n');
    process.exitCode = 1;
  }
}
