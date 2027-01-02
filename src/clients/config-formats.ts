/**
 * Comment-, order-, and unknown-field-preserving config format engines
 * (ADR-018 S4 item 3).
 *
 * Supports:
 * - JSONC (`kilo.jsonc`): strips `//`, `/* ... *\/` and trailing commas for
 *   reading, and performs exact character-span splicing on write so comments,
 *   key order, trailing commas, and unknown fields survive untouched.
 * - TOML (`config.toml`): pairs with `parseTomlDocument` and performs
 *   line-span table splicing on `[serverPath.serverName]` (plus nested
 *   sub-tables like `[mcp_servers.ano.env]`), preserving comments, key order,
 *   and unknown sections.
 * - YAML (`config.yaml`): parses safe block/flow YAML mappings, sequences and
 *   scalars (rejecting anchors/aliases, custom tags, duplicate keys and tabs)
 *   and performs indentation-aware line-span splicing, preserving comments,
 *   key order, and unknown fields.
 */

export type FormatErrorFactory = (message: string) => Error;

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function detectEol(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function detectIndent(text: string): string {
  const lines = text.split(/\r?\n/u);
  for (const line of lines) {
    const match = /^( +)\S/u.exec(line);
    if (match !== null) {
      const len = match[1]!.length;
      if (len >= 2 && len <= 8) return ' '.repeat(len);
    }
  }
  return '  ';
}

// ===========================================================================
// 1. JSONC: parse + surgical span-preserving patch
// ===========================================================================

/** Strip `//`, `/* ... *\/` comments and trailing commas outside strings. */
export function stripJsonc(text: string, onError: FormatErrorFactory): string {
  // Pass 1: strip comments while keeping newlines for line-accurate errors.
  let noComments = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
      i -= 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      let closed = false;
      while (i < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          i += 1;
          closed = true;
          break;
        }
        if (text[i] === '\n') noComments += '\n';
        i += 1;
      }
      if (!closed) throw onError('unterminated block comment in JSONC');
      continue;
    }
    noComments += ch;
  }

  // Pass 2: strip trailing commas before `}` or `]` outside strings.
  let cleaned = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < noComments.length; i += 1) {
    const ch = noComments[i]!;
    if (inString) {
      cleaned += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < noComments.length && /\s/u.test(noComments[j]!)) j += 1;
      if (noComments[j] === '}' || noComments[j] === ']') {
        continue;
      }
    }
    cleaned += ch;
  }
  return cleaned;
}

export function parseJsoncDocument(text: string, onError: FormatErrorFactory): Record<string, unknown> {
  const cleaned = stripJsonc(text, onError);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned) as unknown;
  } catch (error) {
    throw onError(`invalid JSONC: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject(parsed)) {
    throw onError('JSONC document must have an object at the top level');
  }
  return parsed;
}

interface JsoncPropSpan {
  readonly key: string;
  readonly keyStart: number;
  readonly keyEnd: number;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly commaPos: number | null;
  readonly objectNode: JsoncObjectSpan | null;
}

interface JsoncObjectSpan {
  readonly start: number;
  readonly end: number;
  readonly props: readonly JsoncPropSpan[];
}

function skipJsoncTrivia(text: string, pos: number, onError: FormatErrorFactory): number {
  let i = pos;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      let closed = false;
      while (i < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) throw onError('unterminated block comment in JSONC');
      continue;
    }
    break;
  }
  return i;
}

function scanJsoncString(text: string, start: number, onError: FormatErrorFactory): { end: number; value: string } {
  let i = start + 1;
  let escaped = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      i += 1;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      const raw = text.slice(start, i + 1);
      try {
        return { end: i + 1, value: JSON.parse(raw) as string };
      } catch (error) {
        throw onError(`invalid JSONC string: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    i += 1;
  }
  throw onError('unterminated string in JSONC');
}

function scanJsoncValue(
  text: string,
  pos: number,
  onError: FormatErrorFactory,
): { start: number; end: number; objectNode: JsoncObjectSpan | null } {
  const start = skipJsoncTrivia(text, pos, onError);
  if (start >= text.length) throw onError('unexpected end of JSONC input');
  const ch = text[start]!;
  if (ch === '{') {
    const obj = scanJsoncObject(text, start, onError);
    return { start: obj.start, end: obj.end, objectNode: obj };
  }
  if (ch === '[') {
    let i = skipJsoncTrivia(text, start + 1, onError);
    while (i < text.length && text[i] !== ']') {
      const elem = scanJsoncValue(text, i, onError);
      i = skipJsoncTrivia(text, elem.end, onError);
      if (text[i] === ',') {
        i = skipJsoncTrivia(text, i + 1, onError);
      } else if (text[i] !== ']') {
        throw onError(`expected "," or "]" in JSONC array at offset ${i}`);
      }
    }
    if (text[i] !== ']') throw onError('unterminated array in JSONC');
    return { start, end: i + 1, objectNode: null };
  }
  if (ch === '"') {
    const str = scanJsoncString(text, start, onError);
    return { start, end: str.end, objectNode: null };
  }
  let i = start;
  while (i < text.length && !/[\s,\]\}/]/u.test(text[i]!)) i += 1;
  if (i === start) throw onError(`unexpected token in JSONC at offset ${start}`);
  return { start, end: i, objectNode: null };
}

function scanJsoncObject(text: string, start: number, onError: FormatErrorFactory): JsoncObjectSpan {
  const props: JsoncPropSpan[] = [];
  let i = skipJsoncTrivia(text, start + 1, onError);
  while (i < text.length && text[i] !== '}') {
    if (text[i] !== '"') throw onError(`expected property name in JSONC object at offset ${i}`);
    const keyStart = i;
    const key = scanJsoncString(text, i, onError);
    const colon = skipJsoncTrivia(text, key.end, onError);
    if (text[colon] !== ':') throw onError(`expected ":" after JSONC key at offset ${colon}`);
    const val = scanJsoncValue(text, colon + 1, onError);
    const afterVal = skipJsoncTrivia(text, val.end, onError);
    let commaPos: number | null = null;
    if (text[afterVal] === ',') {
      commaPos = afterVal;
      i = skipJsoncTrivia(text, afterVal + 1, onError);
    } else if (text[afterVal] === '}') {
      i = afterVal;
    } else {
      throw onError(`expected "," or "}" in JSONC object at offset ${afterVal}`);
    }
    props.push({
      key: key.value,
      keyStart,
      keyEnd: key.end,
      valueStart: val.start,
      valueEnd: val.end,
      commaPos,
      objectNode: val.objectNode,
    });
  }
  if (text[i] !== '}') throw onError('unterminated object in JSONC');
  return { start, end: i + 1, props };
}

function lineIndentAt(text: string, offset: number): string {
  let lineStart = offset;
  while (lineStart > 0 && text[lineStart - 1] !== '\n') lineStart -= 1;
  let i = lineStart;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
  return text.slice(lineStart, i);
}

function formatJsonValueIndented(value: unknown, baseIndent: string, indentUnit: string, eol: string): string {
  const raw = JSON.stringify(value, null, indentUnit.length);
  const lines = raw.split('\n');
  return lines.map((line, index) => (index === 0 ? line : `${baseIndent}${line}`)).join(eol);
}

function wrapNestedObject(segments: readonly string[], serverName: string, entry: Record<string, unknown>): Record<string, unknown> {
  let current: Record<string, unknown> = { [serverName]: entry };
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    current = { [segments[i]!]: current };
  }
  return current;
}

/**
 * Surgically add, update, or remove `serverPath.serverName` inside a JSONC
 * document while preserving comments, key order, and unknown fields.
 */
export function patchJsoncServerEntry(
  originalText: string,
  serverPath: readonly string[],
  serverName: string,
  entry: Record<string, unknown> | null,
  onError: FormatErrorFactory,
): string {
  const eol = detectEol(originalText);
  const indentUnit = detectIndent(originalText);
  const rootStart = skipJsoncTrivia(originalText, 0, onError);
  if (originalText[rootStart] !== '{') {
    throw onError('JSONC document must start with an object');
  }
  const rootNode = scanJsoncObject(originalText, rootStart, onError);

  let current = rootNode;
  let matchedDepth = 0;
  for (const segment of serverPath) {
    const found = current.props.find((p) => p.key === segment);
    if (found === undefined) break;
    if (found.objectNode === null) {
      throw onError(`cannot merge into non-object JSONC key ${segment}`);
    }
    current = found.objectNode;
    matchedDepth += 1;
  }

  // Removal path.
  if (entry === null) {
    if (matchedDepth < serverPath.length) return originalText;
    const propIndex = current.props.findIndex((p) => p.key === serverName);
    if (propIndex === -1) return originalText;
    const prop = current.props[propIndex]!;
    // Expand removal to the full line if nothing else precedes keyStart on its line.
    let removeStart = prop.keyStart;
    while (removeStart > 0 && (originalText[removeStart - 1] === ' ' || originalText[removeStart - 1] === '\t')) {
      removeStart -= 1;
    }
    let removeEnd = prop.commaPos !== null ? prop.commaPos + 1 : prop.valueEnd;
    // Consume trailing spaces and single newline if the property ends the line cleanly.
    let tail = removeEnd;
    while (tail < originalText.length && (originalText[tail] === ' ' || originalText[tail] === '\t')) tail += 1;
    if (originalText.slice(tail, tail + eol.length) === eol) {
      removeEnd = tail + eol.length;
    }
    let result = originalText.slice(0, removeStart) + originalText.slice(removeEnd);
    // If we removed the last entry and the previous entry now has a trailing comma
    // followed only by trivia and `}`, JSONC allows trailing commas — keep it untouched!
    parseJsoncDocument(result, onError);
    return result;
  }

  // Update existing entry in place: if existing value is an object, perform
  // field-level surgical patching so internal comments and vendor-private
  // unknown keys inside `serverName` are preserved untouched!
  if (matchedDepth === serverPath.length) {
    const existing = current.props.find((p) => p.key === serverName);
    if (existing !== undefined) {
      if (existing.objectNode !== null) {
        let updated = originalText;
        const nestedPath = [...serverPath, serverName];
        for (const [fieldKey, fieldValue] of Object.entries(entry)) {
          if (fieldValue === undefined) continue;
          updated = patchJsoncFieldValue(updated, nestedPath, fieldKey, fieldValue, onError);
        }
        parseJsoncDocument(updated, onError);
        return updated;
      }
      const propIndent = lineIndentAt(originalText, existing.keyStart);
      const formatted = formatJsonValueIndented(entry, propIndent, indentUnit, eol);
      const result = originalText.slice(0, existing.valueStart) + formatted + originalText.slice(existing.valueEnd);
      parseJsoncDocument(result, onError);
      return result;
    }
  }

  // Insert a new property into `current` (either `serverName` or the first missing container segment).
  const insertKey = matchedDepth === serverPath.length ? serverName : serverPath[matchedDepth]!;
  const insertValue: unknown =
    matchedDepth === serverPath.length
      ? entry
      : wrapNestedObject(serverPath.slice(matchedDepth + 1), serverName, entry);

  const closingBrace = current.end - 1;
  const containerIndent = lineIndentAt(originalText, closingBrace);
  const propIndent = current.props.length > 0
    ? lineIndentAt(originalText, current.props[0]!.keyStart)
    : `${containerIndent}${indentUnit}`;
  const formattedVal = formatJsonValueIndented(insertValue, propIndent, indentUnit, eol);

  let result: string;
  if (current.props.length === 0) {
    // Empty object `{}` (possibly with whitespace/comments inside).
    const inside = originalText.slice(current.start + 1, closingBrace);
    if (inside.trim().length === 0) {
      const replacement = `{${eol}${propIndent}${JSON.stringify(insertKey)}: ${formattedVal}${eol}${containerIndent}}`;
      result = originalText.slice(0, current.start) + replacement + originalText.slice(current.end);
    } else {
      let insertAt = closingBrace;
      while (insertAt > current.start + 1 && (originalText[insertAt - 1] === ' ' || originalText[insertAt - 1] === '\t')) {
        insertAt -= 1;
      }
      const prefix = originalText.slice(0, insertAt);
      const needsLeadingEol = !prefix.endsWith('\n');
      const insertion = `${needsLeadingEol ? eol : ''}${propIndent}${JSON.stringify(insertKey)}: ${formattedVal}${eol}`;
      result = prefix + insertion + originalText.slice(insertAt);
    }
  } else {
    const lastProp = current.props[current.props.length - 1]!;
    const hasTrailingComma = lastProp.commaPos !== null;
    // Place the new property right before the closing brace's line indentation,
    // inserting a comma directly after `lastProp.valueEnd` if needed so inline
    // comments on `lastProp`'s line stay intact!
    let insertAt = closingBrace;
    while (insertAt > lastProp.valueEnd && (originalText[insertAt - 1] === ' ' || originalText[insertAt - 1] === '\t')) {
      insertAt -= 1;
    }
    const between = originalText.slice(lastProp.valueEnd, insertAt);
    const needsLeadingEol = !between.endsWith('\n');
    const comma = hasTrailingComma ? ',' : '';
    const beforeLastEnd = originalText.slice(0, lastProp.valueEnd);
    const afterLastEnd = hasTrailingComma ? between : `,${between}`;
    const insertion = `${needsLeadingEol ? eol : ''}${propIndent}${JSON.stringify(insertKey)}: ${formattedVal}${comma}${eol}`;
    result = beforeLastEnd + afterLastEnd + insertion + originalText.slice(insertAt);
  }

  parseJsoncDocument(result, onError);
  return result;
}

/** Surgically upsert a single field inside an existing JSONC object at `objectPath`. */
function patchJsoncFieldValue(
  originalText: string,
  objectPath: readonly string[],
  fieldKey: string,
  fieldValue: unknown,
  onError: FormatErrorFactory,
): string {
  const eol = detectEol(originalText);
  const indentUnit = detectIndent(originalText);
  const rootStart = skipJsoncTrivia(originalText, 0, onError);
  const rootNode = scanJsoncObject(originalText, rootStart, onError);
  let current = rootNode;
  for (const segment of objectPath) {
    const found = current.props.find((p) => p.key === segment);
    if (found === undefined || found.objectNode === null) {
      throw onError(`expected JSONC object at ${objectPath.join('.')}`);
    }
    current = found.objectNode;
  }
  const existing = current.props.find((p) => p.key === fieldKey);
  if (existing !== undefined) {
    if (existing.objectNode !== null && isPlainObject(fieldValue)) {
      let updated = originalText;
      for (const [k, v] of Object.entries(fieldValue)) {
        if (v === undefined) continue;
        updated = patchJsoncFieldValue(updated, [...objectPath, fieldKey], k, v, onError);
      }
      return updated;
    }
    const propIndent = lineIndentAt(originalText, existing.keyStart);
    const formatted = formatJsonValueIndented(fieldValue, propIndent, indentUnit, eol);
    return originalText.slice(0, existing.valueStart) + formatted + originalText.slice(existing.valueEnd);
  }
  const closingBrace = current.end - 1;
  const containerIndent = lineIndentAt(originalText, closingBrace);
  const propIndent =
    current.props.length > 0 ? lineIndentAt(originalText, current.props[0]!.keyStart) : `${containerIndent}${indentUnit}`;
  const formattedVal = formatJsonValueIndented(fieldValue, propIndent, indentUnit, eol);
  if (current.props.length === 0) {
    const inside = originalText.slice(current.start + 1, closingBrace);
    if (inside.trim().length === 0) {
      return `${originalText.slice(0, current.start)}{${eol}${propIndent}${JSON.stringify(fieldKey)}: ${formattedVal}${eol}${containerIndent}}${originalText.slice(current.end)}`;
    }
    let insertAt = closingBrace;
    while (insertAt > current.start + 1 && (originalText[insertAt - 1] === ' ' || originalText[insertAt - 1] === '\t')) {
      insertAt -= 1;
    }
    const prefix = originalText.slice(0, insertAt);
    const needsLeadingEol = !prefix.endsWith('\n');
    return `${prefix}${needsLeadingEol ? eol : ''}${propIndent}${JSON.stringify(fieldKey)}: ${formattedVal}${eol}${originalText.slice(insertAt)}`;
  }
  const lastProp = current.props[current.props.length - 1]!;
  const hasTrailingComma = lastProp.commaPos !== null;
  let insertAt = closingBrace;
  while (insertAt > lastProp.valueEnd && (originalText[insertAt - 1] === ' ' || originalText[insertAt - 1] === '\t')) {
    insertAt -= 1;
  }
  const between = originalText.slice(lastProp.valueEnd, insertAt);
  const needsLeadingEol = !between.endsWith('\n');
  const comma = hasTrailingComma ? ',' : '';
  const beforeLastEnd = originalText.slice(0, lastProp.valueEnd);
  const afterLastEnd = hasTrailingComma ? between : `,${between}`;
  return `${beforeLastEnd}${afterLastEnd}${needsLeadingEol ? eol : ''}${propIndent}${JSON.stringify(fieldKey)}: ${formattedVal}${comma}${eol}${originalText.slice(insertAt)}`;
}

// ===========================================================================
// 2. TOML: surgical line-span table patcher
// ===========================================================================

const TOML_BARE_KEY = /^[A-Za-z0-9_-]+$/u;

function formatTomlKeySegment(segment: string): string {
  return TOML_BARE_KEY.test(segment) ? segment : JSON.stringify(segment);
}

function formatTomlScalar(value: unknown, onError: FormatErrorFactory): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => formatTomlScalar(item, onError)).join(', ')}]`;
  }
  throw onError(`unsupported TOML value type: ${typeof value}`);
}

function formatTomlTableLines(tableSegments: readonly string[], obj: Record<string, unknown>, onError: FormatErrorFactory): string[] {
  const lines: string[] = [`[${tableSegments.map(formatTomlKeySegment).join('.')}]`];
  const nested: Array<{ key: string; value: Record<string, unknown> }> = [];
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (isPlainObject(value)) {
      nested.push({ key, value });
    } else {
      lines.push(`${formatTomlKeySegment(key)} = ${formatTomlScalar(value, onError)}`);
    }
  }
  for (const child of nested) {
    lines.push('');
    lines.push(...formatTomlTableLines([...tableSegments, child.key], child.value, onError));
  }
  return lines;
}

function stripTomlLineComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitTomlDots(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '.') {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((p) => {
    const t = p.trim();
    if (t.startsWith('"') && t.endsWith('"')) return JSON.parse(t) as string;
    if (t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1);
    return t;
  });
}

interface TomlSectionSpan {
  readonly segments: readonly string[];
  readonly startLine: number;
  /** Exclusive end line (trimmed before comments/blank lines owned by the next header). */
  readonly endLine: number;
}

function scanTomlSections(lines: readonly string[]): TomlSectionSpan[] {
  const headers: Array<{ segments: readonly string[]; line: number }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = stripTomlLineComment(lines[i]!).trim();
    if (trimmed.startsWith('[') && !trimmed.startsWith('[[') && trimmed.endsWith(']')) {
      const inner = trimmed.slice(1, -1).trim();
      headers.push({ segments: splitTomlDots(inner), line: i });
    }
  }
  const spans: TomlSectionSpan[] = [];
  for (let idx = 0; idx < headers.length; idx += 1) {
    const current = headers[idx]!;
    let end = idx + 1 < headers.length ? headers[idx + 1]!.line : lines.length;
    // Leave trailing blank lines and comment lines immediately preceding the
    // next table header attached to that next table header!
    if (idx + 1 < headers.length) {
      while (end > current.line + 1) {
        const prev = lines[end - 1]!.trim();
        if (prev === '' || prev.startsWith('#')) {
          end -= 1;
        } else {
          break;
        }
      }
    } else {
      while (end > current.line + 1 && lines[end - 1]!.trim() === '') {
        end -= 1;
      }
    }
    spans.push({ segments: current.segments, startLine: current.line, endLine: end });
  }
  return spans;
}

function segmentsEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((seg, i) => seg === b[i]);
}

function segmentsStartWith(segs: readonly string[], prefix: readonly string[]): boolean {
  return segs.length >= prefix.length && prefix.every((seg, i) => segs[i] === seg);
}

function splitTomlAssignment(line: string): { key: string; inlineComment: string } | null {
  const code = stripTomlLineComment(line);
  const comment = line.slice(code.length);
  const trimmed = code.trim();
  if (trimmed.length === 0 || trimmed.startsWith('[')) return null;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let eqIdx = -1;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i]!;
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '=') {
      eqIdx = i;
      break;
    }
  }
  if (eqIdx === -1) return null;
  const rawKey = code.slice(0, eqIdx).trim();
  const segments = splitTomlDots(rawKey);
  if (segments.length !== 1 || !segments[0]) return null;
  return { key: segments[0], inlineComment: comment };
}

function patchTomlTableInPlace(
  rawLines: readonly string[],
  tableSegments: readonly string[],
  obj: Record<string, unknown>,
  onError: FormatErrorFactory,
): string[] {
  let lines = [...rawLines];
  const scalarEntries: Array<[string, unknown]> = [];
  const nestedEntries: Array<[string, Record<string, unknown>]> = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (isPlainObject(v)) nestedEntries.push([k, v]);
    else scalarEntries.push([k, v]);
  }

  const sections = scanTomlSections(lines);
  const primary = sections.find((s) => segmentsEqual(s.segments, tableSegments));
  if (primary !== undefined) {
    const body = lines.slice(primary.startLine + 1, primary.endLine);
    const updatedKeys = new Set<string>();
    const nextBody = body.map((line) => {
      const parsed = splitTomlAssignment(line);
      if (parsed === null) return line;
      const found = scalarEntries.find(([k]) => k === parsed.key);
      if (found === undefined) return line;
      updatedKeys.add(parsed.key);
      const suffix = parsed.inlineComment.trim().length > 0 ? ` ${parsed.inlineComment.trim()}` : '';
      return `${formatTomlKeySegment(parsed.key)} = ${formatTomlScalar(found[1], onError)}${suffix}`;
    });
    for (const [k, v] of scalarEntries) {
      if (!updatedKeys.has(k)) {
        nextBody.push(`${formatTomlKeySegment(k)} = ${formatTomlScalar(v, onError)}`);
      }
    }
    lines = [...lines.slice(0, primary.startLine + 1), ...nextBody, ...lines.slice(primary.endLine)];
  } else {
    const block = formatTomlTableLines(tableSegments, Object.fromEntries(scalarEntries), onError);
    const parentPrefix = tableSegments.slice(0, -1);
    const siblings = sections.filter((s) => segmentsStartWith(s.segments, parentPrefix));
    if (siblings.length > 0) {
      const last = siblings[siblings.length - 1]!;
      lines = [...lines.slice(0, last.endLine), '', ...block, ...lines.slice(last.endLine)];
    } else {
      while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop();
      if (lines.length > 0) lines.push('');
      lines.push(...block);
    }
  }

  for (const [nestedKey, nestedVal] of nestedEntries) {
    lines = patchTomlTableInPlace(lines, [...tableSegments, nestedKey], nestedVal, onError);
  }
  return lines;
}

/**
 * Surgically add, update, or remove `[serverPath.serverName]` (and any
 * `[serverPath.serverName.*]` sub-tables) inside a TOML document while
 * preserving comments (including internal comments), key/table order, and
 * unknown fields.
 */
export function patchTomlServerEntry(
  originalText: string,
  serverPath: readonly string[],
  serverName: string,
  entry: Record<string, unknown> | null,
  onError: FormatErrorFactory,
): string {
  const eol = detectEol(originalText);
  const hadTrailingNewline = originalText.endsWith('\n');
  const rawLines = originalText.length === 0
    ? []
    : (hadTrailingNewline ? originalText.slice(0, originalText.endsWith('\r\n') ? -2 : -1) : originalText).split(/\r?\n/u);
  const targetSegments = [...serverPath, serverName];
  const sections = scanTomlSections(rawLines);
  const matching = sections.filter((s) => segmentsStartWith(s.segments, targetSegments));

  let nextLines: string[];
  if (entry === null) {
    if (matching.length === 0) return originalText;
    const removeSet = new Set<number>();
    for (const sec of matching) {
      let start = sec.startLine;
      if (start > 0 && rawLines[start - 1]!.trim() === '') start -= 1;
      for (let l = start; l < sec.endLine; l += 1) removeSet.add(l);
    }
    nextLines = rawLines.filter((_, idx) => !removeSet.has(idx));
  } else if (matching.length > 0) {
    // Field-level update preserves internal comments and unknown vendor keys inside [mcp_servers.ano].
    nextLines = patchTomlTableInPlace(rawLines, targetSegments, entry, onError);
  } else {
    const newBlockLines = formatTomlTableLines(targetSegments, entry, onError);
    // Append right after the last sibling `[serverPath.*]` section, or at EOF.
    const siblings = sections.filter((s) => segmentsStartWith(s.segments, serverPath) && !segmentsEqual(s.segments, targetSegments));
    if (siblings.length > 0) {
      const lastSibling = siblings[siblings.length - 1]!;
      nextLines = [
        ...rawLines.slice(0, lastSibling.endLine),
        '',
        ...newBlockLines,
        ...rawLines.slice(lastSibling.endLine),
      ];
    } else {
      nextLines = [...rawLines];
      while (nextLines.length > 0 && nextLines[nextLines.length - 1]!.trim() === '') {
        nextLines.pop();
      }
      if (nextLines.length > 0) nextLines.push('');
      nextLines.push(...newBlockLines);
    }
  }

  return nextLines.length === 0 ? '' : `${nextLines.join(eol)}${eol}`;
}

// ===========================================================================
// 3. YAML: safe parser + indentation-aware surgical line-span patcher
// ===========================================================================

function stripYamlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'" && line[i + 1] === "'") {
        i += 1;
      } else if (ch === "'") {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitYamlFlow(body: string, onError: FormatErrorFactory): string[] {
  const items: string[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'" && body[i + 1] === "'") i += 1;
      else if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ']' || ch === '}') {
      depth -= 1;
      if (depth < 0) throw onError('unexpected closing bracket in YAML flow collection');
    } else if (ch === ',' && depth === 0) {
      items.push(body.slice(start, i));
      start = i + 1;
    }
  }
  if (quote !== null || depth !== 0) throw onError('unterminated YAML flow collection or string');
  items.push(body.slice(start));
  return items;
}

function findYamlColon(text: string): number {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") i += 1;
      else if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ']' || ch === '}') {
      depth -= 1;
    } else if (ch === ':' && depth === 0) {
      const next = text[i + 1];
      if (next === undefined || next === ' ' || next === '\t') return i;
    }
  }
  return -1;
}

function parseYamlKey(raw: string, lineNumber: number, onError: FormatErrorFactory): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw onError(`YAML line ${lineNumber}: empty mapping key`);
  let key: string;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      key = JSON.parse(trimmed) as string;
    } catch (error) {
      throw onError(`YAML line ${lineNumber}: invalid double-quoted key: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    key = trimmed.slice(1, -1).replaceAll("''", "'");
  } else {
    key = trimmed;
  }
  if (RESERVED_KEYS.has(key)) throw onError(`YAML line ${lineNumber}: reserved key ${key}`);
  return key;
}

function parseYamlScalar(raw: string, lineNumber: number, onError: FormatErrorFactory): unknown {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith('&') || trimmed.startsWith('*') || trimmed.startsWith('!')) {
    throw onError(`YAML line ${lineNumber}: anchors, aliases and custom tags are not supported`);
  }
  if (trimmed.startsWith('"')) {
    if (!trimmed.endsWith('"') || trimmed.length < 2) throw onError(`YAML line ${lineNumber}: unterminated double-quoted string`);
    try {
      return JSON.parse(trimmed) as string;
    } catch (error) {
      throw onError(`YAML line ${lineNumber}: invalid double-quoted string: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (trimmed.startsWith("'")) {
    if (!trimmed.endsWith("'") || trimmed.length < 2) throw onError(`YAML line ${lineNumber}: unterminated single-quoted string`);
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  if (trimmed.startsWith('[')) {
    if (!trimmed.endsWith(']')) throw onError(`YAML line ${lineNumber}: unterminated flow sequence`);
    const body = trimmed.slice(1, -1).trim();
    if (body.length === 0) return [];
    return splitYamlFlow(body, onError)
      .filter((part, idx, arr) => !(idx === arr.length - 1 && part.trim() === ''))
      .map((part) => parseYamlScalar(part, lineNumber, onError));
  }
  if (trimmed.startsWith('{')) {
    if (!trimmed.endsWith('}')) throw onError(`YAML line ${lineNumber}: unterminated flow mapping`);
    const body = trimmed.slice(1, -1).trim();
    const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    if (body.length === 0) return obj;
    for (const part of splitYamlFlow(body, onError)) {
      const piece = part.trim();
      if (piece.length === 0) continue;
      const colon = findYamlColon(piece);
      if (colon === -1) throw onError(`YAML line ${lineNumber}: expected key: value in flow mapping`);
      const k = parseYamlKey(piece.slice(0, colon), lineNumber, onError);
      if (Object.hasOwn(obj, k)) throw onError(`YAML line ${lineNumber}: duplicate key ${k}`);
      obj[k] = parseYamlScalar(piece.slice(colon + 1), lineNumber, onError);
    }
    return obj;
  }
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null' || trimmed === '~') return null;
  if (/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/u.test(trimmed)) return Number(trimmed);
  return trimmed;
}

interface YamlParsedLine {
  readonly lineNumber: number;
  readonly indent: number;
  readonly content: string;
}

function tokenizeYamlLines(text: string, onError: FormatErrorFactory): YamlParsedLine[] {
  const rawLines = text.replace(/\r\n?/gu, '\n').split('\n');
  const result: YamlParsedLine[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i]!;
    const stripped = stripYamlComment(raw).trimEnd();
    if (stripped.trim().length === 0) continue;
    const indentMatch = /^([ \t]*)/u.exec(stripped);
    const leading = indentMatch?.[1] ?? '';
    if (leading.includes('\t')) {
      throw onError(`YAML line ${i + 1}: tab indentation is not allowed`);
    }
    result.push({ lineNumber: i + 1, indent: leading.length, content: stripped.slice(leading.length) });
  }
  return result;
}

function parseYamlBlock(
  lines: readonly YamlParsedLine[],
  startIndex: number,
  expectedIndent: number,
  onError: FormatErrorFactory,
): { value: unknown; nextIndex: number } {
  const first = lines[startIndex]!;
  if (first.content === '-' || first.content.startsWith('- ')) {
    const items: unknown[] = [];
    let idx = startIndex;
    while (idx < lines.length) {
      const line = lines[idx]!;
      if (line.indent < expectedIndent) break;
      if (line.indent > expectedIndent) throw onError(`YAML line ${line.lineNumber}: unexpected indentation in sequence`);
      if (line.content !== '-' && !line.content.startsWith('- ')) break;
      const rest = line.content === '-' ? '' : line.content.slice(2).trim();
      idx += 1;
      if (rest.length > 0) {
        const colon = findYamlColon(rest);
        if (colon !== -1) {
          // Inline mapping inside sequence item (`- key: val` optionally followed by more keys).
          const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
          const k = parseYamlKey(rest.slice(0, colon), line.lineNumber, onError);
          const vRaw = rest.slice(colon + 1).trim();
          if (vRaw.length > 0) {
            obj[k] = parseYamlScalar(vRaw, line.lineNumber, onError);
          } else if (idx < lines.length && lines[idx]!.indent > expectedIndent + 2) {
            const nested = parseYamlBlock(lines, idx, lines[idx]!.indent, onError);
            obj[k] = nested.value;
            idx = nested.nextIndex;
          } else {
            obj[k] = null;
          }
          if (idx < lines.length && lines[idx]!.indent === expectedIndent + 2 && !lines[idx]!.content.startsWith('- ')) {
            const extra = parseYamlMapping(lines, idx, expectedIndent + 2, onError);
            for (const [ek, ev] of Object.entries(extra.value)) {
              if (Object.hasOwn(obj, ek)) throw onError(`YAML line ${line.lineNumber}: duplicate key ${ek}`);
              obj[ek] = ev;
            }
            idx = extra.nextIndex;
          }
          items.push(obj);
        } else {
          items.push(parseYamlScalar(rest, line.lineNumber, onError));
        }
      } else if (idx < lines.length && lines[idx]!.indent > expectedIndent) {
        const nested = parseYamlBlock(lines, idx, lines[idx]!.indent, onError);
        items.push(nested.value);
        idx = nested.nextIndex;
      } else {
        items.push(null);
      }
    }
    return { value: items, nextIndex: idx };
  }
  return parseYamlMapping(lines, startIndex, expectedIndent, onError);
}

function parseYamlMapping(
  lines: readonly YamlParsedLine[],
  startIndex: number,
  expectedIndent: number,
  onError: FormatErrorFactory,
): { value: Record<string, unknown>; nextIndex: number } {
  const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let idx = startIndex;
  while (idx < lines.length) {
    const line = lines[idx]!;
    if (line.indent < expectedIndent) break;
    if (line.indent > expectedIndent) throw onError(`YAML line ${line.lineNumber}: unexpected indentation`);
    if (line.content === '-' || line.content.startsWith('- ')) break;
    const colon = findYamlColon(line.content);
    if (colon === -1) throw onError(`YAML line ${line.lineNumber}: expected "key: value"`);
    const key = parseYamlKey(line.content.slice(0, colon), line.lineNumber, onError);
    if (Object.hasOwn(obj, key)) throw onError(`YAML line ${line.lineNumber}: duplicate key ${key}`);
    const rest = line.content.slice(colon + 1).trim();
    idx += 1;
    if (rest.length > 0) {
      obj[key] = parseYamlScalar(rest, line.lineNumber, onError);
    } else if (idx < lines.length && lines[idx]!.indent > expectedIndent) {
      const child = parseYamlBlock(lines, idx, lines[idx]!.indent, onError);
      obj[key] = child.value;
      idx = child.nextIndex;
    } else if (
      idx < lines.length &&
      lines[idx]!.indent === expectedIndent &&
      (lines[idx]!.content === '-' || lines[idx]!.content.startsWith('- '))
    ) {
      // YAML allows sequence items aligned directly under their mapping key.
      const child = parseYamlBlock(lines, idx, expectedIndent, onError);
      obj[key] = child.value;
      idx = child.nextIndex;
    } else {
      obj[key] = null;
    }
  }
  return { value: obj, nextIndex: idx };
}

/** Parse a safe subset of YAML documents used by client configs (e.g. Hermes `config.yaml`). */
export function parseYamlDocument(text: string, onError: FormatErrorFactory): Record<string, unknown> {
  const lines = tokenizeYamlLines(text, onError);
  if (lines.length === 0) return Object.create(null) as Record<string, unknown>;
  const rootIndent = lines[0]!.indent;
  if (rootIndent !== 0) throw onError(`YAML line ${lines[0]!.lineNumber}: top-level document must not be indented`);
  const parsed = parseYamlBlock(lines, 0, 0, onError);
  if (parsed.nextIndex !== lines.length) {
    throw onError(`YAML line ${lines[parsed.nextIndex]!.lineNumber}: unexpected trailing content`);
  }
  if (!isPlainObject(parsed.value)) {
    throw onError('YAML document must have a mapping at the top level');
  }
  return parsed.value;
}

const SAFE_YAML_PLAIN_STRING = /^[A-Za-z0-9_./\\:@+-][A-Za-z0-9_ ./\\:@+-]*$/u;
const YAML_AMBIGUOUS_SCALAR = /^(?:true|false|null|~|yes|no|on|off|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?)$/iu;

function formatYamlScalar(value: unknown, onError: FormatErrorFactory): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string') {
    if (
      value.length > 0 &&
      !value.startsWith(' ') &&
      !value.endsWith(' ') &&
      !value.includes(': ') &&
      !value.includes(' #') &&
      !YAML_AMBIGUOUS_SCALAR.test(value) &&
      SAFE_YAML_PLAIN_STRING.test(value)
    ) {
      return value;
    }
    return JSON.stringify(value);
  }
  throw onError(`unsupported YAML value type: ${typeof value}`);
}

function formatYamlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/u.test(key) && !YAML_AMBIGUOUS_SCALAR.test(key) ? key : JSON.stringify(key);
}

function formatYamlBlock(value: unknown, indent: number, indentUnit: string, onError: FormatErrorFactory): string[] {
  const prefix = ' '.repeat(indent);
  if (isPlainObject(value)) {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return [`${prefix}{}`];
    const lines: string[] = [];
    for (const [k, v] of entries) {
      const fk = formatYamlKey(k);
      if (isPlainObject(v)) {
        if (Object.keys(v).length === 0) {
          lines.push(`${prefix}${fk}: {}`);
        } else {
          lines.push(`${prefix}${fk}:`);
          lines.push(...formatYamlBlock(v, indent + indentUnit.length, indentUnit, onError));
        }
      } else if (Array.isArray(v)) {
        if (v.length === 0) {
          lines.push(`${prefix}${fk}: []`);
        } else {
          lines.push(`${prefix}${fk}:`);
          lines.push(...formatYamlBlock(v, indent + indentUnit.length, indentUnit, onError));
        }
      } else {
        lines.push(`${prefix}${fk}: ${formatYamlScalar(v, onError)}`);
      }
    }
    return lines;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${prefix}[]`];
    const lines: string[] = [];
    for (const item of value) {
      if (isPlainObject(item) || Array.isArray(item)) {
        lines.push(`${prefix}-`);
        lines.push(...formatYamlBlock(item, indent + indentUnit.length, indentUnit, onError));
      } else {
        lines.push(`${prefix}- ${formatYamlScalar(item, onError)}`);
      }
    }
    return lines;
  }
  return [`${prefix}${formatYamlScalar(value, onError)}`];
}

interface YamlEntrySpan {
  readonly keyLine: number;
  /** Exclusive end line (trimmed before comments/blank lines owned by the next key). */
  readonly endLine: number;
  readonly indent: number;
  readonly inlineValue: string;
  readonly inlineComment: string;
  readonly childIndent: number | null;
}

function findYamlMappingEntry(
  rawLines: readonly string[],
  rangeStart: number,
  rangeEnd: number,
  expectedIndent: number,
  targetKey: string,
  onError: FormatErrorFactory,
): YamlEntrySpan | null {
  for (let i = rangeStart; i < rangeEnd; i += 1) {
    const raw = rawLines[i]!;
    const stripped = stripYamlComment(raw);
    const trimmedEnd = stripped.trimEnd();
    if (trimmedEnd.trim().length === 0) continue;
    const indent = /^ */u.exec(trimmedEnd)![0].length;
    if (indent < expectedIndent) break;
    if (indent !== expectedIndent) continue;
    const content = trimmedEnd.slice(indent);
    if (content === '-' || content.startsWith('- ')) continue;
    const colon = findYamlColon(content);
    if (colon === -1) continue;
    const key = parseYamlKey(content.slice(0, colon), i + 1, onError);
    if (key !== targetKey) continue;

    // Found `targetKey` at line `i`; find its exclusive end line.
    let end = rangeEnd;
    let childIndent: number | null = null;
    for (let j = i + 1; j < rangeEnd; j += 1) {
      const nextStripped = stripYamlComment(rawLines[j]!).trimEnd();
      if (nextStripped.trim().length === 0) continue;
      const nextIndent = /^ */u.exec(nextStripped)![0].length;
      if (nextIndent <= expectedIndent) {
        end = j;
        break;
      }
      if (childIndent === null) childIndent = nextIndent;
    }
    // Trim trailing blank lines and comments attached to whatever follows `end`.
    while (end > i + 1) {
      const prevTrimmed = rawLines[end - 1]!.trim();
      if (prevTrimmed === '' || prevTrimmed.startsWith('#')) {
        end -= 1;
      } else {
        break;
      }
    }
    const inlineValue = content.slice(colon + 1).trim();
    const inlineComment = raw.slice(stripped.length);
    return { keyLine: i, endLine: end, indent, inlineValue, inlineComment, childIndent };
  }
  return null;
}

/**
 * Surgically add, update, or remove `serverPath.serverName` inside a YAML
 * document while preserving comments, key order, and unknown fields.
 */
export function patchYamlServerEntry(
  originalText: string,
  serverPath: readonly string[],
  serverName: string,
  entry: Record<string, unknown> | null,
  onError: FormatErrorFactory,
): string {
  const eol = detectEol(originalText);
  const indentUnit = detectIndent(originalText);
  const hadTrailingNewline = originalText.endsWith('\n');
  const rawLines = originalText.length === 0
    ? []
    : (hadTrailingNewline ? originalText.slice(0, originalText.endsWith('\r\n') ? -2 : -1) : originalText).split(/\r?\n/u);

  let rangeStart = 0;
  let rangeEnd = rawLines.length;
  let expectedIndent = 0;
  let matchedDepth = 0;
  let parentSpan: YamlEntrySpan | null = null;

  for (const segment of serverPath) {
    const found = findYamlMappingEntry(rawLines, rangeStart, rangeEnd, expectedIndent, segment, onError);
    if (found === null) break;
    parentSpan = found;
    matchedDepth += 1;
    if (found.inlineValue !== '' && found.inlineValue !== '{}') {
      throw onError(`cannot merge into non-mapping YAML key ${segment}`);
    }
    rangeStart = found.keyLine + 1;
    rangeEnd = found.endLine;
    expectedIndent = found.childIndent ?? found.indent + indentUnit.length;
  }

  let nextLines: string[];

  if (entry === null) {
    if (matchedDepth < serverPath.length) return originalText;
    const existing = findYamlMappingEntry(rawLines, rangeStart, rangeEnd, expectedIndent, serverName, onError);
    if (existing === null) return originalText;
    nextLines = [...rawLines.slice(0, existing.keyLine), ...rawLines.slice(existing.endLine)];
  } else if (matchedDepth === serverPath.length) {
    const existing = findYamlMappingEntry(rawLines, rangeStart, rangeEnd, expectedIndent, serverName, onError);
    if (existing !== null && existing.inlineValue === '') {
      // Field-level surgical merge preserves internal YAML comments and unknown vendor keys inside `serverName`.
      let workingLines = [...rawLines];
      for (const [fieldKey, fieldValue] of Object.entries(entry)) {
        if (fieldValue === undefined) continue;
        // Re-locate `serverName` span on each field splice so offsets stay exact.
        let rStart = 0;
        let rEnd = workingLines.length;
        let expInd = 0;
        for (const seg of [...serverPath, serverName]) {
          const span = findYamlMappingEntry(workingLines, rStart, rEnd, expInd, seg, onError);
          if (span === null) throw onError(`YAML mapping segment ${seg} disappeared during merge`);
          rStart = span.keyLine + 1;
          rEnd = span.endLine;
          expInd = span.childIndent ?? span.indent + indentUnit.length;
        }
        const fieldSpan = findYamlMappingEntry(workingLines, rStart, rEnd, expInd, fieldKey, onError);
        const fieldLines = formatYamlBlock({ [fieldKey]: fieldValue }, expInd, indentUnit, onError);
        if (fieldSpan !== null) {
          // Preserve inline comment on single-line scalar updates.
          if (fieldLines.length === 1 && fieldSpan.inlineComment.trim().length > 0) {
            fieldLines[0] = `${fieldLines[0]} ${fieldSpan.inlineComment.trim()}`;
          }
          workingLines = [
            ...workingLines.slice(0, fieldSpan.keyLine),
            ...fieldLines,
            ...workingLines.slice(fieldSpan.endLine),
          ];
        } else {
          workingLines = [...workingLines.slice(0, rEnd), ...fieldLines, ...workingLines.slice(rEnd)];
        }
      }
      nextLines = workingLines;
    } else if (existing !== null) {
      const entryLines = formatYamlBlock({ [serverName]: entry }, expectedIndent, indentUnit, onError);
      nextLines = [...rawLines.slice(0, existing.keyLine), ...entryLines, ...rawLines.slice(existing.endLine)];
    } else if (parentSpan !== null && parentSpan.inlineValue === '{}') {
      const entryLines = formatYamlBlock({ [serverName]: entry }, expectedIndent, indentUnit, onError);
      // Expand `mcp_servers: {}` to a block mapping while keeping any inline comment.
      const commentSuffix = parentSpan.inlineComment.trim().length > 0 ? ` ${parentSpan.inlineComment.trim()}` : '';
      const expandedHeader = `${' '.repeat(parentSpan.indent)}${formatYamlKey(serverPath[matchedDepth - 1]!)}:${commentSuffix}`;
      nextLines = [
        ...rawLines.slice(0, parentSpan.keyLine),
        expandedHeader,
        ...entryLines,
        ...rawLines.slice(parentSpan.keyLine + 1),
      ];
    } else {
      const entryLines = formatYamlBlock({ [serverName]: entry }, expectedIndent, indentUnit, onError);
      nextLines = [...rawLines.slice(0, rangeEnd), ...entryLines, ...rawLines.slice(rangeEnd)];
    }
  } else {
    // Missing one or more container segments along `serverPath`: append nested block.
    const nested = wrapNestedObject(serverPath.slice(matchedDepth), serverName, entry);
    if (parentSpan !== null) {
      const entryLines = formatYamlBlock(nested, expectedIndent, indentUnit, onError);
      if (parentSpan.inlineValue === '{}') {
        const commentSuffix = parentSpan.inlineComment.trim().length > 0 ? ` ${parentSpan.inlineComment.trim()}` : '';
        const expandedHeader = `${' '.repeat(parentSpan.indent)}${formatYamlKey(serverPath[matchedDepth - 1]!)}:${commentSuffix}`;
        nextLines = [
          ...rawLines.slice(0, parentSpan.keyLine),
          expandedHeader,
          ...entryLines,
          ...rawLines.slice(parentSpan.keyLine + 1),
        ];
      } else {
        nextLines = [...rawLines.slice(0, rangeEnd), ...entryLines, ...rawLines.slice(rangeEnd)];
      }
    } else {
      nextLines = [...rawLines];
      while (nextLines.length > 0 && nextLines[nextLines.length - 1]!.trim() === '') {
        nextLines.pop();
      }
      if (nextLines.length > 0) nextLines.push('');
      nextLines.push(...formatYamlBlock(nested, 0, indentUnit, onError));
    }
  }

  const result = nextLines.length === 0 ? '' : `${nextLines.join(eol)}${eol}`;
  parseYamlDocument(result, onError);
  return result;
}

// ===========================================================================
// 4. Quote-aware full + end-of-line comment extraction (I2)
// ===========================================================================

/**
 * Extract every comment token (both full-line and end-of-line/inline comments)
 * outside string literals for TOML, YAML, or JSONC so post-write verification
 * detects stripped inline comments as well as full-line comments.
 */
export function extractConfigComments(text: string, format: 'json' | 'jsonc' | 'toml' | 'yaml'): string[] {
  if (format === 'json') return [];
  const comments: string[] = [];

  if (format === 'toml' || format === 'yaml') {
    for (const line of text.split(/\r?\n/u)) {
      let quote: '"' | "'" | null = null;
      let escaped = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i]!;
        if (quote === '"') {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === '"') quote = null;
        } else if (quote === "'") {
          if (format === 'yaml' && ch === "'" && line[i + 1] === "'") i += 1;
          else if (ch === "'") quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '#') {
          if (format === 'toml' || i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t') {
            comments.push(line.slice(i).trim());
            break;
          }
        }
      }
    }
    return comments;
  }

  // JSONC: scan both `// ...` and `/* ... */` outside double-quoted strings.
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      const start = i;
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
      comments.push(text.slice(start, i).trim());
      i -= 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      const end = i + 2 <= text.length ? i + 2 : text.length;
      comments.push(text.slice(start, end).trim());
      i = end - 1;
    }
  }
  return comments;
}
