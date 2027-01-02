/**
 * Structured debug logging activated by `ANO_LOG=debug`.
 *
 * Writes strictly to stderr so stdout stays clean for stdio MCP JSON-RPC frames
 * and machine-readable CLI JSON output. Sensitive field names are redacted.
 */

const SENSITIVE_KEY = /(?:^|[_-])(?:token|secret|password|passwd|api[-_]?key|auth|authorization|cookie|credential|private[-_]?key|env|headers?)(?:$|[_-])/iu;
const MAX_STRING_CHARS = 512;

export function isDebugLogEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env['ANO_LOG'];
  if (typeof raw !== 'string' || raw.trim().length === 0) return false;
  return raw
    .split(/[,\s]+/u)
    .some((token) => {
      const lower = token.trim().toLowerCase();
      return lower === 'debug' || lower === 'ano:debug' || lower === '*';
    });
}

function sanitizeValue(key: string, value: unknown): unknown {
  if (SENSITIVE_KEY.test(key)) return '[REDACTED]';
  if (typeof value === 'string') {
    return value.length <= MAX_STRING_CHARS ? value : `${value.slice(0, MAX_STRING_CHARS)}…`;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 32).map((item) => sanitizeValue(key, item));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>).slice(0, 32)) {
      if (childValue !== undefined) out[childKey] = sanitizeValue(childKey, childValue);
    }
    return out;
  }
  return String(value);
}

export function sanitizeDebugFields(fields: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) safe[key] = sanitizeValue(key, value);
  }
  return safe;
}

export interface DebugLogOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly write?: (line: string) => void;
}

export function debugLog(
  component: string,
  event: string,
  fields?: Readonly<Record<string, unknown>>,
  options: DebugLogOptions = {},
): void {
  if (!isDebugLogEnabled(options.env ?? process.env)) return;
  const payload = {
    ts: new Date().toISOString(),
    component,
    event,
    ...(fields === undefined ? {} : sanitizeDebugFields(fields)),
  };
  const line = `[ano:debug] ${JSON.stringify(payload)}\n`;
  try {
    if (options.write !== undefined) options.write(line);
    else process.stderr.write(line);
  } catch {
    /* debug logging must never break product execution */
  }
}
