import { createHash } from 'node:crypto';
import { boundResponse, isRecord, RESPONSE_LIMIT_BYTES, sliceText, type ReportedCuts } from './response-bounds.ts';

/**
 * Serializes MCP tool results within the default size limit and keeps the full
 * result in memory, so that `brief(source_read:true, source_response:<id>)` can
 * return the rest without running the tool again. Nothing is written to disk.
 */

const MAX_HELD_RESPONSES = 16;
const MAX_HELD_BYTES = 64 * 1024 * 1024;
const MAX_ERROR_CHARACTERS = 4_000;
/** Room for the fields around the entries of a page. */
const PAGE_ENVELOPE_BYTES = 2_500;
/** Room for source-page bookkeeping next to an explicitly requested page size. */
const SOURCE_ENVELOPE_BYTES = 8_000;
const MIN_SOURCE_PAGE_BYTES = 128;

export interface ToolResult {
  // The SDK result type carries an index signature.
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  isError?: true;
}

export interface ResponsePageRequest {
  readonly id: string;
  /** JSON Pointer from `response_truncated.sections[].path`; empty for the whole result. */
  readonly path?: string;
  readonly offset?: number;
}

interface HeldResponse { readonly tool: string; readonly value: Record<string, unknown>; readonly bytes: number }

const textResult = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8');
/** Size of a value inside the serialized result: JSON text escaped once more as a JSON string. */
const nestedBytes = (value: unknown): number => byteLength(JSON.stringify(JSON.stringify(value) ?? 'null')) - 2;

/** Bytes of the complete serialized tool result, not only of its text. */
export function toolResultBytes(value: unknown): number {
  return byteLength(JSON.stringify(textResult(JSON.stringify(value))));
}

export function toolError(error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  const text = message.length <= MAX_ERROR_CHARACTERS
    ? message
    : `${sliceText(message, 0, MAX_ERROR_CHARACTERS)}… [${MAX_ERROR_CHARACTERS} of ${message.length} characters shown]`;
  return { isError: true, ...textResult(text) };
}

function resolvePointer(value: unknown, path: string): unknown {
  let current = value;
  for (const segment of path === '' ? [] : path.slice(1).split('/')) {
    const key = segment.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(current) ? !/^(?:0|[1-9]\d*)$/u.test(key) || Number(key) >= current.length : !isRecord(current) || !Object.hasOwn(current, key)) {
      throw new Error(`source_response_path ${JSON.stringify(path)} does not exist in this response`);
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

export class ToolResponses {
  readonly #held = new Map<string, HeldResponse>();
  readonly #limit: number;

  constructor(limitBytes = RESPONSE_LIMIT_BYTES) { this.#limit = limitBytes; }

  /** `root` is the explicit root argument of the call, repeated in the continuation. */
  render(tool: string, value: Record<string, unknown>, root?: string): ToolResult {
    const fullBytes = toolResultBytes(value);
    if (fullBytes <= this.#limit) return textResult(JSON.stringify(value));
    const id = this.#hold(tool, value);
    return textResult(JSON.stringify(boundResponse(value, {
      limitBytes: this.#limit,
      measure: toolResultBytes,
      notice: (cuts) => this.#notice(id, fullBytes, cuts, root),
    })));
  }

  /**
   * Source pages keep their own protocol: fragments and cursors are returned
   * exactly. Only the bookkeeping lists around them may be cut, and a page
   * whose size the caller did not choose is read again with a smaller size
   * when its encoded form does not fit.
   */
  async renderSource(read: (pageBytes?: number) => Promise<Record<string, unknown>>, root?: string, requestedPageBytes?: number): Promise<ToolResult> {
    const keep = ['chunks', 'fragment'];
    let value = await read(requestedPageBytes);
    let limit = this.#limit;
    for (;;) {
      if (toolResultBytes(value) <= limit) return textResult(JSON.stringify(value));
      const exact = exactBytes(value, keep);
      if (requestedPageBytes !== undefined) { limit = Math.max(limit, exact.bytes + SOURCE_ENVELOPE_BYTES); break; }
      const available = this.#limit - SOURCE_ENVELOPE_BYTES;
      if (exact.bytes <= available || exact.pageBytes === undefined || exact.pageBytes <= MIN_SOURCE_PAGE_BYTES) break;
      value = await read(Math.max(MIN_SOURCE_PAGE_BYTES, Math.floor(exact.pageBytes * available / exact.bytes * 0.9)));
    }
    const fullBytes = toolResultBytes(value);
    if (fullBytes <= limit) return textResult(JSON.stringify(value));
    const id = this.#hold('brief', value);
    return textResult(JSON.stringify(boundResponse(value, {
      limitBytes: limit, measure: toolResultBytes, keep, notice: (cuts) => this.#notice(id, fullBytes, cuts, root),
    })));
  }

  /** One page of a held response: list items, map entries or text starting at `offset`. */
  page(request: ResponsePageRequest, root?: string): ToolResult {
    const held = this.#held.get(request.id);
    if (held === undefined) {
      throw new Error('This response is no longer held by the server: it keeps only the latest ones and loses them on restart. Repeat the original call.');
    }
    const path = request.path ?? '';
    const offset = request.offset ?? 0;
    const target = resolvePointer(held.value, path);
    const page = this.#slice(target, path, offset, request.id, held.tool, root);
    const next = page.nextOffset;
    return textResult(JSON.stringify({
      phase: 'P7',
      source_response: {
        response_id: request.id, tool: held.tool, path, offset, ...page.fields,
        next_offset: next, complete: next === null, untrusted: true,
        ...(next === null ? {} : { next_page: continuation(request.id, path, next, root) }),
      },
    }));
  }

  #slice(target: unknown, path: string, offset: number, id: string, tool: string, root?: string): { fields: Record<string, unknown>; nextOffset: number | null } {
    const wrap = (fields: Record<string, unknown>, nextOffset: number | null): Record<string, unknown> => ({
      phase: 'P7',
      source_response: {
        response_id: id, tool, path, offset, ...fields,
        next_offset: nextOffset, complete: nextOffset === null, untrusted: true,
        ...(nextOffset === null ? {} : { next_page: continuation(id, path, nextOffset, root) }),
      },
    });
    const budget = Math.max(256, this.#limit - PAGE_ENVELOPE_BYTES);
    if (typeof target === 'string') {
      assertOffset(offset, target.length);
      let length = Math.min(target.length - offset, budget);
      let text = sliceText(target, offset, length);
      for (;;) {
        const end = offset + text.length;
        const nextOffset = end < target.length ? end : null;
        const fields = { unit: 'characters', returned: text.length, total: target.length, text };
        const totalBytes = toolResultBytes(wrap(fields, nextOffset));
        if (totalBytes <= this.#limit || length <= 1) return { fields, nextOffset };
        length = Math.max(1, Math.min(length - 1, Math.floor(length * (this.#limit - 128) / totalBytes * 0.95)));
        text = sliceText(target, offset, length);
      }
    }
    if (target === null || typeof target !== 'object') return { fields: { unit: 'value', returned: 1, total: 1, value: target }, nextOffset: null };

    const list = Array.isArray(target);
    const entries = Object.entries(target);
    assertOffset(offset, entries.length);
    const kept: [string, unknown][] = [];
    let bytes = 0;
    let sections: ReportedCuts | undefined;
    for (const [key, item] of entries.slice(offset)) {
      const size = nestedBytes(item) + (list ? 1 : nestedBytes(key) + 4);
      if (bytes + size > budget) {
        if (kept.length > 0) break;
        // One entry larger than a page: show its start and where its parts continue.
        const itemPath = `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
        const wrapped = boundResponse({ item }, {
          limitBytes: budget, measure: nestedBytes,
          notice: (cuts) => { sections = { total: cuts.total, sections: cuts.sections.map((cut) => ({ ...cut, path: `${itemPath}${cut.path.slice('/item'.length)}` })) }; return { ...sections }; },
        });
        kept.push([key, wrapped['item']]);
        break;
      }
      kept.push([key, item]);
      bytes += size;
    }
    // Verify the assembled envelope fits the exact byte limit; trim trailing items if needed.
    const buildFields = (): { fields: Record<string, unknown>; nextOffset: number | null } => {
      const end = offset + kept.length;
      return {
        fields: {
          unit: list ? 'items' : 'keys', returned: kept.length, total: entries.length,
          ...(list ? { items: kept.map(([, item]) => item) } : { entries: Object.fromEntries(kept) }),
          ...(sections === undefined ? {} : { item_truncated: sections }),
        },
        nextOffset: end < entries.length ? end : null,
      };
    };
    let result = buildFields();
    while (kept.length > 1 && toolResultBytes(wrap(result.fields, result.nextOffset)) > this.#limit) {
      kept.pop();
      result = buildFields();
    }
    return result;
  }

  #hold(tool: string, value: Record<string, unknown>): string {
    const text = JSON.stringify(value);
    const id = createHash('sha256').update(text).digest('hex');
    this.#held.delete(id);
    this.#held.set(id, { tool, value: JSON.parse(text) as Record<string, unknown>, bytes: byteLength(text) });
    let total = [...this.#held.values()].reduce((sum, entry) => sum + entry.bytes, 0);
    for (const [oldest, entry] of this.#held) {
      // The newest response stays even when it alone exceeds the byte budget.
      if (oldest === id || (this.#held.size <= MAX_HELD_RESPONSES && total <= MAX_HELD_BYTES)) break;
      this.#held.delete(oldest);
      total -= entry.bytes;
    }
    return id;
  }

  #notice(id: string, fullBytes: number, cuts: ReportedCuts, root?: string): Record<string, unknown> {
    const first = cuts.sections[0];
    return {
      limit_bytes: this.#limit,
      full_bytes: fullBytes,
      sections: cuts.sections,
      ...(cuts.total > cuts.sections.length ? { sections_total: cuts.total } : {}),
      response_id: id,
      ...(first === undefined ? {} : { next_page: continuation(id, first.path, first.shown, root) }),
      how_to_read_more: 'Lists keep their most relevant entries. Call next_page for the rest; for another section use its path and its shown count as the offset.',
    };
  }
}

function continuation(id: string, path: string, offset: number, root?: string): Record<string, unknown> {
  return {
    tool: 'brief',
    arguments: { ...(root === undefined ? {} : { root }), source_read: true, source_response: id, source_response_path: path, source_response_offset: offset },
  };
}

function assertOffset(offset: number, total: number): void {
  if (offset > total) throw new Error(`source_response_offset ${offset} is past the end (${total})`);
}

/** Encoded size of the values that must stay exact, and the page size that produced them. */
function exactBytes(value: Record<string, unknown>, keys: readonly string[]): { bytes: number; pageBytes: number | undefined } {
  let bytes = 0;
  let pageBytes: number | undefined;
  for (const section of Object.values(value)) {
    if (!isRecord(section)) continue;
    for (const key of keys) if (section[key] !== undefined) bytes += nestedBytes(section[key]);
    if (typeof section['page_bytes'] === 'number') pageBytes = section['page_bytes'];
  }
  return { bytes, pageBytes };
}
