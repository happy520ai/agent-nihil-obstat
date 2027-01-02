/**
 * Byte bounds for tool responses (ADR-018: at most 32 KB per MCP tool by
 * default). Producers order their lists by relevance; this module keeps the
 * start of every oversized list and reports what it cut, so nothing is dropped
 * silently. It works on plain JSON and knows nothing about individual tools.
 */

/** Below both 32,000 and 32,768 bytes, so either reading of "32 KB" holds. */
export const RESPONSE_LIMIT_BYTES = 32_000;

/** One list, map or text that is shorter in the response than in the full result. */
export interface ResponseCut {
  /** JSON Pointer (RFC 6901) into the full result. */
  readonly path: string;
  readonly shown: number;
  readonly total: number;
  readonly unit: 'items' | 'keys' | 'characters';
}

export interface ReportedCuts {
  /** Outermost and largest cuts first. */
  readonly sections: readonly ResponseCut[];
  readonly total: number;
}

const SMALLEST_SHARE = 64;
/** Shorter strings are names, paths and hashes; cutting them saves nothing. */
const SHORT_TEXT = 512;
/** Objects with more keys than this are maps keyed by data, not records. */
const RECORD_KEYS = 64;
const MAX_REPORTED_CUTS = 12;
/** Blind-spot listings qualify an answer but are not the answer. */
const CAVEAT_SHARE = 1_500;
/** A shortened identifier would name something else, so these stay whole. */
const IDENTITY_KEY = /^(?:id|ref)$|_(?:id|ref|cursor)$|[a-z]Id$/u;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? 'null', 'utf8');
const pointer = (parent: string, key: string | number): string => `${parent}/${String(key).replaceAll('~', '~0').replaceAll('/', '~1')}`;

/** Cut text without splitting a surrogate pair. */
export function sliceText(text: string, start: number, length: number): string {
  let end = Math.min(text.length, start + length);
  const last = text.charCodeAt(end - 1);
  if (end < text.length && end - start > 1 && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(start, end);
}

interface Shrunk { readonly value: unknown; readonly bytes: number }

class Shrinker {
  readonly cuts: ResponseCut[] = [];
  readonly #share: number;
  readonly #keep: ReadonlySet<string>;

  constructor(share: number, keep: ReadonlySet<string>) {
    this.#share = share;
    this.#keep = keep;
  }

  shrink(value: unknown, path: string, key = '', share = this.#share): Shrunk {
    if (this.#keep.has(key)) return { value, bytes: jsonBytes(value) };
    if (typeof value === 'string') return this.#text(value, path, key, share);
    if (Array.isArray(value)) return this.#list(value, path, share);
    if (isRecord(value)) return this.#object(value, path, key, share);
    return { value, bytes: jsonBytes(value) };
  }

  #text(text: string, path: string, key: string, share: number): Shrunk {
    const bytes = jsonBytes(text);
    const allowed = Math.max(SHORT_TEXT, share);
    if (bytes <= allowed || text.length <= SHORT_TEXT || IDENTITY_KEY.test(key)) return { value: text, bytes };
    const kept = sliceText(text, 0, Math.max(SHORT_TEXT, Math.floor(text.length * allowed / bytes)));
    this.cuts.push({ path, shown: kept.length, total: text.length, unit: 'characters' });
    const value = `${kept}… [${kept.length} of ${text.length} characters shown]`;
    return { value, bytes: jsonBytes(value) };
  }

  #list(items: readonly unknown[], path: string, share: number): Shrunk {
    const kept: unknown[] = [];
    let bytes = 2;
    const itemShare = items.length <= 1 ? share : Math.max(SMALLEST_SHARE, Math.floor(share / Math.min(4, items.length)));
    for (const [index, item] of items.entries()) {
      const child = this.#child(item, pointer(path, index), '', share, bytes, itemShare);
      if (child === undefined) break;
      kept.push(child.value);
      bytes += child.bytes + 1;
    }
    if (kept.length === items.length) return { value: kept, bytes };
    this.cuts.push({ path, shown: kept.length, total: items.length, unit: 'items' });
    // An empty list would read as "there are none"; null says "not shown".
    return kept.length === 0 ? { value: null, bytes: 4 } : { value: kept, bytes };
  }

  #object(record: Record<string, unknown>, path: string, key: string, share: number): Shrunk {
    const keys = Object.keys(record);
    const isMap = keys.length > RECORD_KEYS;
    const childShare = key === 'caveats' ? Math.min(share, CAVEAT_SHARE) : share;
    const entryShare = Math.max(SMALLEST_SHARE, Math.floor(childShare / 4));
    const kept: Record<string, unknown> = {};
    let bytes = 2;
    let shown = 0;
    for (const name of keys) {
      const nameBytes = jsonBytes(name) + 2;
      const child = isMap
        ? this.#child(record[name], pointer(path, name), name, childShare, bytes + nameBytes, entryShare)
        : this.shrink(record[name], pointer(path, name), name, childShare);
      if (child === undefined) break;
      kept[name] = child.value;
      bytes += child.bytes + nameBytes;
      shown += 1;
    }
    if (shown < keys.length) this.cuts.push({ path, shown, total: keys.length, unit: 'keys' });
    return { value: kept, bytes };
  }

  /** Shrink one entry of a list or map; undefined, without its cuts, when it does not fit. */
  #child(value: unknown, path: string, key: string, share: number, used: number, entryShare: number): Shrunk | undefined {
    const mark = this.cuts.length;
    const child = this.shrink(value, path, key, entryShare);
    if (used + child.bytes + 1 <= share) return child;
    this.cuts.length = mark;
    return undefined;
  }
}

function report(cuts: readonly ResponseCut[]): ReportedCuts {
  const depth = (cut: ResponseCut): number => cut.path.split('/').length;
  const ordered = [...cuts].sort((left, right) => depth(left) - depth(right) || (right.total - right.shown) - (left.total - left.shown));
  return { sections: ordered.slice(0, MAX_REPORTED_CUTS), total: cuts.length };
}

export interface BoundOptions {
  readonly limitBytes?: number;
  /** Size of the response as the caller will receive it. */
  readonly measure: (value: unknown) => number;
  /** The `response_truncated` block that tells the reader how to get the rest. */
  readonly notice: (cuts: ReportedCuts) => Record<string, unknown>;
  /** Keys whose values are returned exactly, whatever they cost. */
  readonly keep?: readonly string[];
}

/**
 * Return `value` unchanged when it fits. Otherwise give every list, map and
 * text the same byte share, as large as the limit allows, and put the notice
 * first so that it survives a reader that stops early.
 */
export function boundResponse(value: Record<string, unknown>, options: BoundOptions): Record<string, unknown> {
  const limit = options.limitBytes ?? RESPONSE_LIMIT_BYTES;
  if (options.measure(value) <= limit) return value;
  // Class instances and undefined fields serialize differently from how they read.
  const plain = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  const keep = new Set(options.keep ?? []);
  const compose = (share: number): Record<string, unknown> => {
    const shrinker = new Shrinker(share, keep);
    const shrunk = shrinker.shrink(plain, '').value as Record<string, unknown>;
    return finish(shrunk, shrinker.cuts, options.notice);
  };
  let best: Record<string, unknown> | undefined;
  let low = SMALLEST_SHARE;
  let high = limit;
  while (high - low > 32) {
    const share = Math.floor((low + high) / 2);
    const candidate = compose(share);
    if (options.measure(candidate) <= limit) { best = candidate; low = share; } else high = share;
  }
  return best ?? dropLargest(plain, limit, keep, options);
}

function finish(shrunk: Record<string, unknown>, cuts: readonly ResponseCut[], notice: BoundOptions['notice']): Record<string, unknown> {
  // Some results already carry their own flag; it must not contradict the cut.
  const own = shrunk['truncated'] === false && cuts.length > 0 ? { truncated: true } : {};
  return { response_truncated: notice(report(cuts)), ...shrunk, ...own };
}

/** Last resort for shapes no share can fit: replace whole top-level values with null. */
function dropLargest(plain: Record<string, unknown>, limit: number, keep: ReadonlySet<string>, options: BoundOptions): Record<string, unknown> {
  const shrinker = new Shrinker(SMALLEST_SHARE, keep);
  const shrunk = { ...shrinker.shrink(plain, '').value as Record<string, unknown> };
  const cuts = [...shrinker.cuts];
  const bySize = Object.keys(shrunk).filter((key) => !keep.has(key)).sort((left, right) => jsonBytes(shrunk[right]) - jsonBytes(shrunk[left]));
  for (const key of bySize) {
    const candidate = finish(shrunk, cuts, options.notice);
    if (options.measure(candidate) <= limit) return candidate;
    const full = plain[key];
    const path = pointer('', key);
    shrunk[key] = null;
    for (let index = cuts.length - 1; index >= 0; index -= 1) {
      if (cuts[index]!.path === path || cuts[index]!.path.startsWith(`${path}/`)) cuts.splice(index, 1);
    }
    cuts.push({
      path, shown: 0,
      total: Array.isArray(full) ? full.length : isRecord(full) ? Object.keys(full).length : String(full).length,
      unit: Array.isArray(full) ? 'items' : isRecord(full) ? 'keys' : 'characters',
    });
  }
  return finish(shrunk, cuts, options.notice);
}
