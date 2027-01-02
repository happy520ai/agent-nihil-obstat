import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { nodeEvidenceAdapter } from './adapters/node.ts';
import type { EvidenceAdapter } from './adapters/types.ts';
import type { Evidence, EvidenceCommand, EvidenceEnvironment } from './types.ts';

export { parseTestCounts } from './adapters/node.ts';

const summaryLine = /^(?:#\s*|ℹ\s+)(?:tests|pass|fail|failed|skipped|todo|cancelled)\s+\d+\s*$/i;

/**
 * Explicit environment variable allowlist inherited by verification child
 * processes (T1-G1). Host credentials, cloud keys, tokens, and arbitrary
 * process secrets are never forwarded to untrusted project test code.
 */
export const VERIFICATION_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'OS',
  'SYSTEMDRIVE',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'PROGRAMDATA',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
  'TMP',
  'TEMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'LOCALAPPDATA',
  'APPDATA',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'NO_COLOR',
  'FORCE_COLOR',
  'TERM',
  'CI',
  'GOPATH',
  'GOCACHE',
  'GOMODCACHE',
]);

const ALWAYS_STRIPPED_ENV_KEYS = new Set(['NODE_TEST_CONTEXT', 'NODE_OPTIONS']);

/**
 * Build a sanitized child environment from an explicit allowlist, applying
 * adapter `envExclude` removals and adapter `env` overrides while always
 * stripping `NODE_TEST_CONTEXT` and `NODE_OPTIONS`.
 */
export function buildVerificationEnv(
  sourceEnv: NodeJS.ProcessEnv,
  command: Pick<EvidenceCommand, 'env' | 'envExclude'>,
): NodeJS.ProcessEnv {
  const excluded = new Set((command.envExclude ?? []).map((key) => key.toUpperCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (!VERIFICATION_ENV_ALLOWLIST.has(upper)) continue;
    if (excluded.has(upper) || ALWAYS_STRIPPED_ENV_KEYS.has(upper)) continue;
    env[key] = value;
  }
  if (command.env !== undefined) {
    for (const [key, value] of Object.entries(command.env)) {
      if (value === undefined) continue;
      if (ALWAYS_STRIPPED_ENV_KEYS.has(key.toUpperCase())) continue;
      env[key] = value;
    }
  }
  for (const key of Object.keys(env)) {
    if (ALWAYS_STRIPPED_ENV_KEYS.has(key.toUpperCase())) delete env[key];
  }
  return env;
}

const SECRET_WORD_MATCH = /(?:token|secret|password|passwd|pwd|api[_-]?key|apikey|access[_-]?key|secret[_-]?access[_-]?key|client[_-]?secret|authorization|auth|bearer|private[_-]?key|credential)/i;
const MAX_KEY_LOOKBACK = 128;
const URL_CREDENTIALS = /(\/\/)[^/\s:@]+:[^/\s@]+@/g;
const PEM_PRIVATE_KEY_HEADER = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const PEM_PRIVATE_KEY_FOOTER = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const KNOWN_SECRET_SHAPES: RegExp[] = [
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\b[rsp]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bnpm_[A-Za-z0-9]{20,}\b/g,
  /\bhf_[A-Za-z0-9]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];
const BEARER_TOKEN = /\b(Bearer[ \t]+)[A-Za-z0-9._~+/-]{8,}=*/gi;
const BASIC_AUTH_TOKEN = /\b(Basic[ \t]+)[A-Za-z0-9+/]{8,}={0,2}/gi;

function isKeyChar(code: number): boolean {
  return (code >= 48 && code <= 57) // 0-9
    || (code >= 65 && code <= 90) // A-Z
    || (code >= 97 && code <= 122) // a-z
    || code === 95 // _
    || code === 45 // -
    || code === 46; // .
}

function isHorizontalSpace(code: number): boolean {
  return code === 32 || code === 9;
}

function isUnquotedValueStop(code: number): boolean {
  return code <= 32 // whitespace / control
    || code === 44 // ,
    || code === 38 // &
    || code === 59 // ;
    || code === 125 // }
    || code === 93; // ]
}

/**
 * Strictly linear-time O(n) PEM private key redaction covering both complete
 * BEGIN..END blocks and truncated excerpts that omit the END footer.
 *
 * Once a footer search returns `null`, `hasMoreFooters` flips to `false` so
 * subsequent truncated BEGIN headers never re-scan to EOF.
 */
export function redactPemPrivateKeys(text: string, stats?: { footerSearches: number }): string {
  if (!text.includes('PRIVATE KEY-----')) return text;
  PEM_PRIVATE_KEY_HEADER.lastIndex = 0;
  let result = '';
  let cursor = 0;
  let hasMoreFooters = true;
  while (true) {
    PEM_PRIVATE_KEY_HEADER.lastIndex = cursor;
    const header = PEM_PRIVATE_KEY_HEADER.exec(text);
    if (header === null) break;
    result += text.slice(cursor, header.index);
    const bodyStart = header.index + header[0].length;
    let footer: RegExpExecArray | null = null;
    if (hasMoreFooters) {
      if (stats !== undefined) stats.footerSearches += 1;
      PEM_PRIVATE_KEY_FOOTER.lastIndex = bodyStart;
      footer = PEM_PRIVATE_KEY_FOOTER.exec(text);
      if (footer === null) hasMoreFooters = false;
    }
    if (footer !== null) {
      result += '[redacted-private-key]';
      cursor = footer.index + footer[0].length;
      continue;
    }
    // Truncated PEM block without END footer: redact only PEM header metadata
    // (`Proc-Type:`, `DEK-Info:`) and base64-like body lines so partial key
    // bytes never leak without consuming unrelated trailing log lines.
    let end = bodyStart;
    if (text[end] === '\r') end += 1;
    if (text[end] === '\n') end += 1;
    while (end < text.length) {
      const nl = text.indexOf('\n', end);
      const lineEnd = nl === -1 ? text.length : nl;
      const line = text.slice(end, lineEnd).trim();
      const isPemBodyLine = /^(?:Proc-Type:|DEK-Info:|[A-Za-z0-9+/]{16,}={0,2}$)/u.test(line);
      if (!isPemBodyLine) break;
      end = nl === -1 ? text.length : nl + 1;
    }
    result += '[redacted-private-key]';
    if (end > bodyStart && end < text.length && text[end - 1] === '\n') {
      result += '\n';
    }
    cursor = end;
  }
  return cursor === 0 ? text : result + text.slice(cursor);
}

/**
 * Linear-time O(n) scanner for key=value, key: value, and JSON "key": "value"
 * secret assignments. Replaces the earlier backtracking regex that exhibited
 * O(n^2) ReDoS on long unbroken strings (T3-G1 / T3-G2).
 */
function redactSecretAssignments(text: string): string {
  if (!text.includes('=') && !text.includes(':')) return text;
  const length = text.length;
  let out = '';
  let outPos = 0;
  let pos = 0;

  while (pos < length) {
    const ch = text.charCodeAt(pos);
    if (ch !== 61 && ch !== 58) { // '=' or ':'
      pos += 1;
      continue;
    }

    // Look backward at most MAX_KEY_LOOKBACK chars for the assignment key
    // (supporting both bare `password=x` and JSON `"password": "x"`).
    let keyEnd = pos;
    while (keyEnd > outPos && isHorizontalSpace(text.charCodeAt(keyEnd - 1))) keyEnd -= 1;
    let closingQuote = 0;
    if (keyEnd > outPos) {
      const maybeQuote = text.charCodeAt(keyEnd - 1);
      if (maybeQuote === 34 || maybeQuote === 39) {
        closingQuote = maybeQuote;
        keyEnd -= 1;
      }
    }
    const minKeyStart = Math.max(outPos, keyEnd - MAX_KEY_LOOKBACK);
    let keyStart = keyEnd;
    while (keyStart > minKeyStart && isKeyChar(text.charCodeAt(keyStart - 1))) keyStart -= 1;
    const key = text.slice(keyStart, keyEnd);

    // If the key had a closing quote, require the matching opening quote right before it.
    const validQuotedKey = closingQuote === 0 || (keyStart > outPos && text.charCodeAt(keyStart - 1) === closingQuote);
    if (!validQuotedKey || key.length === 0 || !SECRET_WORD_MATCH.test(key)) {
      pos += 1;
      continue;
    }

    // Skip horizontal spaces after '=' or ':'.
    let valueStart = pos + 1;
    while (valueStart < length && isHorizontalSpace(text.charCodeAt(valueStart))) valueStart += 1;
    if (valueStart >= length) {
      pos += 1;
      continue;
    }

    const first = text.charCodeAt(valueStart);
    if (first === 10 || first === 13) {
      pos = valueStart + 1;
      continue;
    }

    let valueEnd = valueStart;
    let replacement = '[redacted]';
    if (text.startsWith('[redacted]', valueStart)) {
      valueEnd = valueStart + '[redacted]'.length;
    } else if (first === 34 || first === 39) { // quoted string value
      const quote = first;
      valueEnd = valueStart + 1;
      while (valueEnd < length) {
        const c = text.charCodeAt(valueEnd);
        if (c === 92 && valueEnd + 1 < length) { // backslash escape
          valueEnd += 2;
          continue;
        }
        if (c === quote) {
          valueEnd += 1;
          break;
        }
        if (c === 10 || c === 13) break;
        valueEnd += 1;
      }
      replacement = closingQuote !== 0 ? `${String.fromCharCode(quote)}[redacted]${String.fromCharCode(quote)}` : '[redacted]';
    } else {
      while (valueEnd < length && !isUnquotedValueStop(text.charCodeAt(valueEnd))) valueEnd += 1;
      if (valueEnd === valueStart) {
        pos = valueStart + 1;
        continue;
      }
    }

    out += text.slice(outPos, valueStart) + replacement;
    outPos = valueEnd;
    pos = valueEnd;
  }

  return outPos === 0 ? text : out + text.slice(outPos);
}

function isSecretFlag(token: string): boolean {
  if (!token.startsWith('-') || token.length > MAX_KEY_LOOKBACK) return false;
  const start = token.startsWith('--') ? 2 : 1;
  if (start >= token.length) return false;
  for (let index = start; index < token.length; index += 1) {
    if (!isKeyChar(token.charCodeAt(index))) return false;
  }
  return SECRET_WORD_MATCH.test(token.slice(start));
}

export function redactSecrets(value: string): string {
  let text = value.replace(URL_CREDENTIALS, '$1[redacted]@');
  text = redactPemPrivateKeys(text);
  text = text.replace(BEARER_TOKEN, '$1[redacted]');
  text = text.replace(BASIC_AUTH_TOKEN, '$1[redacted]');
  for (const pattern of KNOWN_SECRET_SHAPES) text = text.replace(pattern, '[redacted]');
  return redactSecretAssignments(text);
}

export function redactArgv(argv: string[]): string[] {
  const redacted: string[] = [];
  let redactNext = false;
  for (const token of argv) {
    if (redactNext) {
      redacted.push(token.length ? '[redacted]' : token);
      redactNext = false;
      continue;
    }
    redacted.push(redactSecrets(token));
    if (isSecretFlag(token) && !token.includes('=')) redactNext = true;
  }
  return redacted;
}

export function normalizeEvidencePath(value: string): string {
  return resolve(value).replaceAll('\\', '/');
}

export function outputDigest(stdout: string, stderr: string): string {
  return createHash('sha256').update(JSON.stringify({ stdout, stderr })).digest('hex');
}

export function failureExcerpt(output: string): string | undefined {
  const lines = redactSecrets(output).split(/\r?\n/).filter((line) => !summaryLine.test(line) && /fail|error|exception/i.test(line));
  if (lines.length === 0) return undefined;
  return lines.join('\n').slice(0, 4000).replace(/(?:[A-Za-z]:\\|\/)[^\s'"`]+/g, '[path]');
}

/**
 * Execution options for the evidence adapter seam (ADR-014 §4.1). Direct callers
 * keep the pre-migration behavior: without an adapter, the Node adapter parses.
 */
export interface EvidenceExecutionOptions {
  readonly adapter?: EvidenceAdapter;
  /** Must match the runId passed to `adapter.prepare` so adapter-owned artifacts resolve. */
  readonly runId?: string;
  /** Package selectors proved during adapter preparation. */
  readonly testPackages?: readonly string[];
}

export async function executeEvidence(command: EvidenceCommand, sourceFingerprint: string, graphRevision: string, environment?: EvidenceEnvironment, options: EvidenceExecutionOptions = {}): Promise<Evidence> {
  const adapter = options.adapter ?? nodeEvidenceAdapter;
  const runId = options.runId ?? randomUUID();
  const startedAt = new Date().toISOString();
  const start = performance.now();
  const result = await new Promise<{ stdout: string; stderr: string; stdoutTruncated: boolean; stderrTruncated: boolean; exitCode: number | null; signal: string | null; timedOut: boolean; error?: string }>((resolve) => {
    let child;
    try {
      const env = buildVerificationEnv(process.env, command);
      child = spawn(command.argv[0]!, command.argv.slice(1), { cwd: command.cwd, shell: false, windowsHide: true, timeout: command.timeoutMs, killSignal: 'SIGKILL', env });
    } catch (error) {
      resolve({ stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false, exitCode: null, signal: null, timedOut: false, error: String(error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length >= 1_000_000) { stdoutTruncated = true; return; }
      const remaining = 1_000_000 - stdout.length;
      if (chunk.length > remaining) { stdout += chunk.slice(0, remaining); stdoutTruncated = true; }
      else stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length >= 1_000_000) { stderrTruncated = true; return; }
      const remaining = 1_000_000 - stderr.length;
      if (chunk.length > remaining) { stderr += chunk.slice(0, remaining); stderrTruncated = true; }
      else stderr += chunk;
    });
    child.once('error', (error) => resolve({ stdout, stderr, stdoutTruncated, stderrTruncated, exitCode: null, signal: null, timedOut: false, error: String(error) }));
    child.once('close', (exitCode, signal) => {
      const windowsTimeout = process.platform === 'win32' && exitCode === 1 && performance.now() - start >= command.timeoutMs;
      resolve({ stdout, stderr, stdoutTruncated, stderrTruncated, exitCode, signal, timedOut: signal === 'SIGKILL' || windowsTimeout });
    });
  });
  const parsed = await adapter.parse({
    root: command.cwd,
    runId,
    stdout: result.stdout,
    stderr: result.stderr,
    stdoutTruncated: result.stdoutTruncated,
    stderrTruncated: result.stderrTruncated,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    ...(options.testPackages !== undefined ? { testPackages: options.testPackages } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(options.adapter !== undefined ? {} : {}),
  });
  const failure = parsed.failureExcerpt !== undefined
    ? redactSecrets(parsed.failureExcerpt).slice(0, 4000)
    : failureExcerpt(result.stdout + '\n' + result.stderr);
  const parseError = parsed.error ?? result.error;
  const baseEnvironment: EvidenceEnvironment = environment ?? { node: process.version, platform: process.platform, arch: process.arch };
  const recordedEnvironment = parsed.environment === undefined
    ? baseEnvironment
    : { ...baseEnvironment, ...parsed.environment } as EvidenceEnvironment;
  return {
    id: randomUUID(),
    argv: redactArgv(command.argv),
    cwd: normalizeEvidencePath(command.cwd),
    sourceFingerprint,
    graphRevision,
    environment: recordedEnvironment,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: performance.now() - start,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    counts: parsed.counts,
    ok: parsed.ok,
    outputDigest: outputDigest(result.stdout, result.stderr),
    ...(failure ? { failureExcerpt: failure } : {}),
    ...(parseError ? { error: redactSecrets(parseError).slice(0, 1000) } : {}),
  };
}
