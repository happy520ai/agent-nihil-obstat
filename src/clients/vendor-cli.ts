/**
 * Vendor CLI MCP configuration helpers (ADR-018 S4 item 3).
 *
 * Prefers safe, non-interactive vendor CLIs when available and matching the
 * target scope:
 * - Codex (`codex mcp add|remove`) — verified non-interactive, respects
 *   `CODEX_HOME`, preserves TOML comments and sibling sections.
 * - Pi 1.10+ (`pi mcp add|remove [-l]`) — verified non-interactive, writes
 *   `<root>/.pi/mcp.json` (`-l`) or `$PI_CODING_AGENT_DIR/mcp.json`.
 *
 * Explicitly declines:
 * - Hermes (`hermes mcp add`) — prompts interactively (`Enable all 7 tools?`),
 *   spawns the configured server process during add, and strips YAML comments
 *   while rewriting defaults; handled by our surgical YAML writer instead.
 * - Kilo Code — official docs configure custom servers via `kilo.jsonc`;
 *   handled by our surgical JSONC writer instead.
 *
 * Safety: never invokes a shell (`shell: false`), never runs during dry-run,
 * and callers enforce authorization, backup, drift check, post-write
 * preservation verification, and rollback on any failure.
 */

import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import type { ClientConfigTarget } from './config.ts';

export interface VendorCliInvocation {
  readonly clientId: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly description: string;
}

export type VendorCliResolution =
  | { readonly supported: true; readonly invocation: VendorCliInvocation }
  | { readonly supported: false; readonly reason: string };

export interface VendorCliRunResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  /** True ONLY when the executable was not found / ENOENT before starting; timeout/signal/error is false. */
  readonly notFound?: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
}

export type VendorCliRunner = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
  },
) => VendorCliRunResult;

interface SimpleStdioEntry {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

function asSimpleStdioEntry(entry: Record<string, unknown>): SimpleStdioEntry | null {
  const allowedKeys = new Set(['command', 'args', 'env']);
  for (const key of Object.keys(entry)) {
    if (!allowedKeys.has(key)) return null;
  }
  const command = entry['command'];
  if (typeof command !== 'string' || command.trim().length === 0) return null;
  const rawArgs = entry['args'];
  let args: string[] = [];
  if (rawArgs !== undefined) {
    if (!Array.isArray(rawArgs) || !rawArgs.every((item) => typeof item === 'string')) return null;
    args = [...rawArgs];
  }
  const rawEnv = entry['env'];
  const env: Record<string, string> = {};
  if (rawEnv !== undefined) {
    if (rawEnv === null || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) return null;
    for (const [k, v] of Object.entries(rawEnv as Record<string, unknown>)) {
      if (typeof v !== 'string') return null;
      env[k] = v;
    }
  }
  return { command, args, env };
}

function samePath(a: string, b: string): boolean {
  const ra = resolve(a);
  const rb = resolve(b);
  return ra === rb || (process.platform === 'win32' && ra.toLowerCase() === rb.toLowerCase());
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function findVendorExecutable(command: string, probePaths?: readonly string[]): string | null {
  const paths =
    probePaths !== undefined
      ? probePaths
      : (process.env['PATH'] ?? '').split(delimiter).filter((p) => p.length > 0);
  // Prefer native executables (`shell: false` safe on every OS; Windows cannot
  // CreateProcess extensionless shell scripts).
  const suffixes = process.platform === 'win32' ? ['.exe'] : [''];
  for (const dir of paths) {
    for (const suffix of suffixes) {
      const candidate = join(dir, `${command}${suffix}`);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

function hasExtraUnknownKeys(existingEntry: unknown, nextEntry: Record<string, unknown> | null): boolean {
  if (nextEntry === null || existingEntry === null || typeof existingEntry !== 'object' || Array.isArray(existingEntry)) {
    return false;
  }
  for (const key of Object.keys(existingEntry as Record<string, unknown>)) {
    if (!Object.hasOwn(nextEntry, key)) return true;
  }
  return false;
}

/**
 * Determine whether a non-interactive vendor CLI can execute the requested
 * configuration mutation strictly against `target.path`.
 */
export function resolveVendorCliAction(
  target: ClientConfigTarget,
  entry: Record<string, unknown> | null,
  options: { readonly root?: string; readonly existingEntry?: unknown } = {},
): VendorCliResolution {
  if (hasExtraUnknownKeys(options.existingEntry, entry)) {
    return {
      supported: false,
      reason: 'existing server entry contains vendor-private unknown keys; using surgical field-level writer to preserve them',
    };
  }
  const file = resolve(target.path);
  const baseEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) baseEnv[k] = v;
  }

  if (target.clientId === 'codex') {
    if (target.format !== 'toml' || target.serverPath.length !== 1 || target.serverPath[0] !== 'mcp_servers') {
      return { supported: false, reason: 'codex CLI targets [mcp_servers.<name>] in config.toml only' };
    }
    if (basename(file).toLowerCase() !== 'config.toml') {
      return { supported: false, reason: 'codex CLI writes $CODEX_HOME/config.toml only; using surgical TOML writer' };
    }
    const codexHome = dirname(file);
    const env: Record<string, string> = {
      ...baseEnv,
      CODEX_HOME: codexHome,
      HOME: target.allowedRoot,
      USERPROFILE: target.allowedRoot,
    };
    const cwd = options.root !== undefined ? resolve(options.root) : codexHome;
    if (entry === null) {
      return {
        supported: true,
        invocation: {
          clientId: 'codex',
          command: 'codex',
          args: ['mcp', 'remove', target.serverName],
          cwd,
          env,
          description: `codex mcp remove ${target.serverName}`,
        },
      };
    }
    const stdio = asSimpleStdioEntry(entry);
    if (stdio === null) {
      return { supported: false, reason: 'entry contains fields outside codex mcp add flags; using surgical TOML writer' };
    }
    const args: string[] = ['mcp', 'add', target.serverName];
    for (const [k, v] of Object.entries(stdio.env)) {
      args.push('--env', `${k}=${v}`);
    }
    args.push('--', stdio.command, ...stdio.args);
    return {
      supported: true,
      invocation: {
        clientId: 'codex',
        command: 'codex',
        args,
        cwd,
        env,
        description: `codex mcp add ${target.serverName} -- ...`,
      },
    };
  }

  if (target.clientId === 'pi') {
    if (target.format !== 'json' || target.serverPath.length !== 1 || target.serverPath[0] !== 'mcpServers') {
      return { supported: false, reason: 'pi CLI targets mcpServers in mcp.json only' };
    }
    if (basename(file).toLowerCase() !== 'mcp.json') {
      return { supported: false, reason: 'pi CLI writes .pi/mcp.json or $PI_CODING_AGENT_DIR/mcp.json only' };
    }
    const parent = dirname(file);
    const isProjectLocal =
      target.scope !== 'user' &&
      basename(parent).toLowerCase() === '.pi' &&
      samePath(dirname(parent), target.allowedRoot);
    const isUserGlobal = target.scope === 'user';
    if (!isProjectLocal && !isUserGlobal) {
      return { supported: false, reason: 'pi CLI target does not match standard project/user mcp.json location' };
    }
    const cwd = isProjectLocal ? dirname(parent) : (options.root !== undefined ? resolve(options.root) : parent);
    // Isolate PI_CODING_AGENT_DIR so project-local `pi mcp add -l` never touches the real user home.
    const isolatedAgentDir = isUserGlobal ? parent : join(cwd, '.pi', '.ano-isolated-agent');
    const env: Record<string, string> = {
      ...baseEnv,
      HOME: isUserGlobal ? target.allowedRoot : cwd,
      USERPROFILE: isUserGlobal ? target.allowedRoot : cwd,
      PI_CODING_AGENT_DIR: isolatedAgentDir,
    };
    const scopeFlags = isProjectLocal ? ['-l'] : [];
    if (entry === null) {
      return {
        supported: true,
        invocation: {
          clientId: 'pi',
          command: 'pi',
          args: ['mcp', 'remove', target.serverName, ...scopeFlags],
          cwd,
          env,
          description: `pi mcp remove ${target.serverName}${isProjectLocal ? ' -l' : ''}`,
        },
      };
    }
    const stdio = asSimpleStdioEntry(entry);
    if (stdio === null) {
      return { supported: false, reason: 'entry contains fields outside pi mcp add flags; using file writer' };
    }
    const args: string[] = ['mcp', 'add', target.serverName, ...scopeFlags];
    for (const [k, v] of Object.entries(stdio.env)) {
      args.push('--env', `${k}=${v}`);
    }
    args.push('--', stdio.command, ...stdio.args);
    return {
      supported: true,
      invocation: {
        clientId: 'pi',
        command: 'pi',
        args,
        cwd,
        env,
        description: `pi mcp add ${target.serverName}${isProjectLocal ? ' -l' : ''} -- ...`,
      },
    };
  }

  if (target.clientId === 'hermes-agent') {
    return {
      supported: false,
      reason: 'hermes mcp add prompts interactively, spawns the server during add, and strips YAML comments; using surgical YAML writer',
    };
  }

  if (target.clientId === 'kilo-code') {
    return {
      supported: false,
      reason: 'Kilo Code documents direct kilo.jsonc editing; using surgical JSONC writer',
    };
  }

  return { supported: false, reason: `no non-interactive vendor MCP CLI configured for ${target.clientId}` };
}

/** Run a vendor CLI without a shell, returning structured stdout/stderr/exitCode. */
export function runVendorCli(
  invocation: VendorCliInvocation,
  options: {
    readonly runner?: VendorCliRunner;
    readonly probePaths?: readonly string[];
    readonly timeoutMs?: number;
  } = {},
): VendorCliRunResult {
  const timeoutMs = options.timeoutMs ?? 20_000;
  if (options.runner !== undefined) {
    return options.runner(invocation.command, invocation.args, {
      cwd: invocation.cwd,
      env: invocation.env,
      timeoutMs,
    });
  }
  const executable = findVendorExecutable(invocation.command, options.probePaths);
  if (executable === null) {
    return {
      ok: false,
      exitCode: null,
      notFound: true,
      stdout: '',
      stderr: '',
      error: `vendor executable not found on PATH: ${invocation.command}`,
    };
  }
  const result = spawnSync(executable, [...invocation.args], {
    cwd: invocation.cwd,
    env: { ...invocation.env },
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code;
    return {
      ok: false,
      exitCode: result.status,
      notFound: code === 'ENOENT',
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      error: result.error.message,
    };
  }
  if (result.signal !== null) {
    return {
      ok: false,
      exitCode: result.status,
      notFound: false,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      error: `vendor CLI terminated by signal ${result.signal}`,
    };
  }
  return {
    ok: result.status === 0,
    exitCode: result.status,
    notFound: false,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    ...(result.status === 0 ? {} : { error: `vendor CLI exited ${String(result.status)}` }),
  };
}
