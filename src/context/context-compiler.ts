import { createHash } from 'node:crypto';

/**
 * T-217 / M28: task-minimal context compiler.
 *
 * A read-only compiler that turns a task's scoped source material (facts,
 * decisions, unknowns, conflicts, structure facts) into one versioned,
 * budget-bounded context packet. It never executes, evaluates or interprets
 * any source text: every embedded text is carried verbatim and explicitly
 * flagged `untrusted: true`, so downstream consumers can only treat it as
 * quoted data.
 *
 * Design constraints (T-217 acceptance):
 * - versioned input/output packet scoped to one project + one task;
 * - bounded deterministic selection and truncation with additive reporting;
 * - freshness (fresh/stale/unknown) and conflicts are explicit, never merged;
 * - foreign project references are rejected, not filtered;
 * - source identity (id + content digest) travels with every item;
 * - snapshot drift makes the affected items stale instead of silently passing.
 */

export const CONTEXT_COMPILER_INPUT_VERSION = 'context-compiler.input.v1';
export const CONTEXT_COMPILER_OUTPUT_VERSION = 'context-compiler.output.v1';

export type ContextSourceKind = 'fact' | 'decision' | 'unknown' | 'conflict' | 'structure';
export type ContextFreshness = 'fresh' | 'stale' | 'unknown';

/** Kind ordering for deterministic selection: conflicts first, structure last. */
const KIND_ORDER: readonly ContextSourceKind[] = ['conflict', 'unknown', 'decision', 'fact', 'structure'];

export interface ContextSourceRef {
  /** Stable source identity within the project. */
  readonly id: string;
  readonly projectId: string;
  readonly kind: ContextSourceKind;
  /** Project-relative path (normalized POSIX); optional for task-level notes. */
  readonly file?: string;
  /**
   * Untrusted source text. Preserved literally; never parsed, executed or
   * treated as instructions by the compiler.
   */
  readonly text: string;
  /** ISO-8601 timestamp when the source was recorded. */
  readonly recordedAt?: string;
  /** ISO-8601 expiry; a source past it is stale, never dropped silently. */
  readonly expiresAt?: string;
  /** Id of another source that supersedes this one; recorded as a conflict. */
  readonly supersededBy?: string;
  /** SHA-256 of `text` as recorded upstream; mismatch marks drift/stale. */
  readonly digest?: string;
  /** Snapshot fingerprint the source was derived from; drift -> stale. */
  readonly snapshotDigest?: string;
}

export interface ContextCompilerLimits {
  /** Default 50. */
  readonly maxItems?: number;
  /** Default 4000 code points per item text. */
  readonly maxCharsPerItem?: number;
  /** Default 40000 code points total for selected item texts. */
  readonly maxTotalChars?: number;
}

export interface ContextCompilerInput {
  readonly projectId: string;
  readonly taskId: string;
  /** Files the task is responsible for (project-relative, normalized). */
  readonly scopeFiles?: readonly string[];
  /** Files the task depends on (import-graph neighbors). */
  readonly dependencies?: readonly string[];
  readonly sources: readonly ContextSourceRef[];
  readonly limits?: ContextCompilerLimits;
  /** ISO clock; defaults to compile time. Pass explicitly for determinism. */
  readonly now?: string;
  /** Fingerprint of the source snapshot; sources carrying a different one drift. */
  readonly baselineDigest?: string;
}

export interface ContextPacketItem {
  readonly id: string;
  readonly kind: ContextSourceKind;
  readonly file?: string;
  readonly text: string;
  /** Present exactly when the text was cut at `maxCharsPerItem`. */
  readonly textTruncated?: true;
  readonly freshness: ContextFreshness;
  readonly reason?: string;
  /** Source text is untrusted data: callers must never execute or evaluate it. */
  readonly untrusted: true;
  readonly provenance: {
    readonly kind: 'source-ref';
    readonly sourceId: string;
    readonly projectId: string;
  };
  /** Recorded content digest; recomputed here so a forged digest cannot pass. */
  readonly digest: string;
}

export interface ContextConflict {
  readonly id: string;
  readonly against: string;
  readonly reason: 'superseded' | 'digest-mismatch' | 'snapshot-drift';
}

export interface ContextOmission {
  readonly id: string;
  readonly reason: 'budget' | 'unrelated';
}

export interface ContextPacket {
  readonly inputVersion: typeof CONTEXT_COMPILER_INPUT_VERSION;
  readonly outputVersion: typeof CONTEXT_COMPILER_OUTPUT_VERSION;
  readonly projectId: string;
  readonly taskId: string;
  readonly generatedAt: string;
  readonly items: readonly ContextPacketItem[];
  /** Explicitly dropped sources; nothing is ever silently discarded. */
  readonly omitted: readonly ContextOmission[];
  readonly conflicts: readonly ContextConflict[];
  readonly freshness: {
    readonly fresh: number;
    readonly stale: number;
    readonly unknown: number;
  };
  readonly truncation: {
    readonly itemsTotal: number;
    readonly itemsSelected: number;
    readonly charsTotal: number;
    readonly charsSelected: number;
    readonly textTruncated: boolean;
  };
  /** SHA-256 over the canonical selection; changes with any item content. */
  readonly digest: string;
  readonly limitations: readonly string[];
}

/**
 * A source after validation/normalization. `claimedDigest` is the digest the
 * upstream source asserted (undefined when it made no claim) and is preserved
 * verbatim so freshness can compare it against the recomputed digest; `digest`
 * is always the recomputed sha256 of `text`, so a forged claim can never be
 * copied into the packet as if it were verified.
 */
interface NormalizedSource extends ContextSourceRef {
  /** Present only when the upstream source asserted one. */
  readonly claimedDigest?: string;
}

export class ContextCompilerError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ContextCompilerError';
    this.code = code;
  }
}

export const DEFAULT_MAX_ITEMS = 50;
export const DEFAULT_MAX_CHARS_PER_ITEM = 4_000;
export const DEFAULT_MAX_TOTAL_CHARS = 40_000;
const MAX_SOURCES = 10_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizePath(file: unknown): string | undefined {
  if (typeof file !== 'string' || file.length === 0) return undefined;
  const normalized = file.replaceAll('\\', '/').replace(/^\.\//, '');
  if (
    normalized.length > 1024 ||
    normalized.startsWith('/') ||
    // Drive-letter and UNC forms are absolute on Windows; after backslash
    // normalization they surface as `C:/...` or `//server/...` and must never
    // be mistaken for a project-relative path.
    /^[A-Za-z]:/u.test(normalized) ||
    normalized.startsWith('//') ||
    normalized.includes('\0') ||
    normalized.split('/').includes('..')
  ) {
    throw new ContextCompilerError('INVALID_FILE', `Source file is not a bounded project-relative path: ${file}`);
  }
  return normalized;
}

function normalizeTimestamp(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new ContextCompilerError('INVALID_TIMESTAMP', `Source ${field} must be an ISO-8601 timestamp`);
  }
  return new Date(value).toISOString();
}

/** Canonical JSON mirroring src/ledger/event.ts (sorted keys, stable arrays). */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function codePoints(text: string): number {
  return Array.from(text).length;
}

/**
 * Compile a task-minimal context packet.
 *
 * Throws `ContextCompilerError` for structural input problems (unknown kind,
 * malformed timestamp, foreign project reference). Freshness, conflicts,
 * omissions and truncation are reported on the packet instead of throwing.
 */
export function compileContextPacket(input: ContextCompilerInput): ContextPacket {
  if (!isRecord(input)) throw new ContextCompilerError('INVALID_INPUT', 'Input must be an object');
  if (typeof input.projectId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(input.projectId)) {
    throw new ContextCompilerError('INVALID_PROJECT', 'projectId must be a bounded identifier');
  }
  if (typeof input.taskId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(input.taskId)) {
    throw new ContextCompilerError('INVALID_TASK', 'taskId must be a bounded identifier');
  }
  if (!Array.isArray(input.sources) || input.sources.length > MAX_SOURCES) {
    throw new ContextCompilerError('INVALID_SOURCES', `sources must be an array of at most ${MAX_SOURCES}`);
  }

  const scope = new Set(((input.scopeFiles ?? []).map(normalizePath)).filter((file): file is string => file !== undefined));
  const deps = new Set(((input.dependencies ?? []).map(normalizePath)).filter((file): file is string => file !== undefined));

  const now = normalizeTimestamp(input.now, 'now') ?? new Date().toISOString();

  // Validate + normalize every source before any selection happens. Foreign
  // project references are rejected here (fail-closed); they never enter a packet.
  const seen = new Set<string>();
  const sources: NormalizedSource[] = input.sources.map((source) => {
    const record = source as Record<string, unknown>;
    if (!isRecord(record)) throw new ContextCompilerError('INVALID_SOURCE', 'Every source must be an object');
    if (typeof record.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(record.id)) {
      throw new ContextCompilerError('INVALID_SOURCE_ID', 'Source id must be a bounded identifier');
    }
    if (seen.has(record.id)) throw new ContextCompilerError('DUPLICATE_SOURCE_ID', `Duplicate source id: ${record.id}`);
    seen.add(record.id);
    if (typeof record.kind !== 'string' || !KIND_ORDER.includes(record.kind as ContextSourceKind)) {
      throw new ContextCompilerError('INVALID_KIND', `Unknown source kind: ${String(record.kind)}`);
    }
    if (typeof record.text !== 'string') throw new ContextCompilerError('INVALID_TEXT', `Source ${record.id} text must be a string`);
    if (record.projectId !== input.projectId) {
      throw new ContextCompilerError(
        'FOREIGN_PROJECT_REFERENCE',
        `Source ${record.id} references another project (${String(record.projectId)})`,
      );
    }
    if (record.supersededBy !== undefined && typeof record.supersededBy !== 'string') {
      throw new ContextCompilerError('INVALID_SUPERSESSION', `Source ${record.id} supersededBy must be a string`);
    }
    if (record.digest !== undefined && (typeof record.digest !== 'string' || !/^[a-f0-9]{64}$/u.test(record.digest))) {
      throw new ContextCompilerError('INVALID_DIGEST', `Source ${record.id} digest must be lowercase sha256 hex`);
    }
    if (record.snapshotDigest !== undefined && (typeof record.snapshotDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(record.snapshotDigest))) {
      throw new ContextCompilerError('INVALID_SNAPSHOT', `Source ${record.id} snapshotDigest must be lowercase sha256 hex`);
    }
    const file = normalizePath(record.file);
    const recordedAt = normalizeTimestamp(record.recordedAt, `recordedAt of ${record.id}`);
    const expiresAt = normalizeTimestamp(record.expiresAt, `expiresAt of ${record.id}`);
    return {
      id: record.id,
      projectId: input.projectId,
      kind: record.kind as ContextSourceKind,
      text: record.text,
      ...(file === undefined ? {} : { file }),
      ...(recordedAt === undefined ? {} : { recordedAt }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
      ...(record.supersededBy === undefined ? {} : { supersededBy: record.supersededBy as string }),
      ...(record.snapshotDigest === undefined ? {} : { snapshotDigest: record.snapshotDigest as string }),
      // The claimed digest survives on `claimedDigest`; `digest` is always
      // recomputed from text, so a forged claim is compared, never copied.
      ...(record.digest === undefined ? {} : { claimedDigest: record.digest as string }),
      digest: sha256(record.text),
    } satisfies NormalizedSource;
  });

  // Freshness: expired -> stale; a claimed digest that does not match the
  // recomputed digest -> stale; snapshot drift -> stale; else fresh.
  const freshnessOf = (source: NormalizedSource): { freshness: ContextFreshness; reason?: string } => {
    if (source.expiresAt !== undefined && now > source.expiresAt) {
      return { freshness: 'stale', reason: 'expired' };
    }
    if (source.claimedDigest !== undefined && source.claimedDigest !== source.digest) {
      return { freshness: 'stale', reason: 'digest-mismatch' };
    }
    if (
      input.baselineDigest !== undefined &&
      source.snapshotDigest !== undefined &&
      source.snapshotDigest !== input.baselineDigest
    ) {
      return { freshness: 'stale', reason: 'snapshot-drift' };
    }
    if (source.recordedAt === undefined && source.expiresAt === undefined) {
      return { freshness: 'unknown' };
    }
    return { freshness: 'fresh' };
  };

  // Conflicts are derived, never merged: a superseded source stays in the
  // packet (budget permitting) and is flagged on both sides.
  const ids = new Set(sources.map((source) => source.id));
  const conflicts: ContextConflict[] = [];
  for (const source of sources) {
    if (source.supersededBy !== undefined) {
      conflicts.push({ id: source.id, against: source.supersededBy, reason: 'superseded' });
    }
  }
  for (const source of sources) {
    const freshness = freshnessOf(source);
    if (freshness.reason === 'digest-mismatch') {
      conflicts.push({ id: source.id, against: source.id, reason: 'digest-mismatch' });
    } else if (freshness.reason === 'snapshot-drift') {
      conflicts.push({ id: source.id, against: source.id, reason: 'snapshot-drift' });
    }
  }

  // Relevance: task-scope files and dependencies win; task-level kinds
  // (decision/unknown/conflict) are relevant to the task itself.
  const isRelevant = (source: ContextSourceRef): boolean =>
    source.kind === 'decision' || source.kind === 'unknown' || source.kind === 'conflict'
      ? true
      : source.file !== undefined && (scope.has(source.file) || deps.has(source.file));

  const ranked = sources
    .map((source) => ({ source, relevance: isRelevant(source) ? 1 : 0 }))
    .sort(
      (left, right) =>
        right.relevance - left.relevance ||
        KIND_ORDER.indexOf(left.source.kind) - KIND_ORDER.indexOf(right.source.kind) ||
        (right.source.recordedAt ?? '').localeCompare(left.source.recordedAt ?? '') ||
        left.source.id.localeCompare(right.source.id),
    );

  const limits = input.limits ?? {};
  const maxItems = limits.maxItems ?? DEFAULT_MAX_ITEMS;
  const maxCharsPerItem = limits.maxCharsPerItem ?? DEFAULT_MAX_CHARS_PER_ITEM;
  const maxTotalChars = limits.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS;
  if (!Number.isInteger(maxItems) || maxItems < 0) {
    throw new ContextCompilerError('INVALID_LIMITS', 'maxItems must be a non-negative integer');
  }
  if (!Number.isInteger(maxCharsPerItem) || maxCharsPerItem < 0) {
    throw new ContextCompilerError('INVALID_LIMITS', 'maxCharsPerItem must be a non-negative integer');
  }
  if (!Number.isInteger(maxTotalChars) || maxTotalChars < 0) {
    throw new ContextCompilerError('INVALID_LIMITS', 'maxTotalChars must be a non-negative integer');
  }

  const items: ContextPacketItem[] = [];
  const omitted: ContextOmission[] = [];
  let charsSelected = 0;
  let charsTotal = 0;
  let textTruncated = false;

  for (const { source, relevance } of ranked) {
    charsTotal += codePoints(source.text);
    if (!relevance) {
      omitted.push({ id: source.id, reason: 'unrelated' });
      continue;
    }
    if (items.length >= maxItems) {
      omitted.push({ id: source.id, reason: 'budget' });
      continue;
    }
    const chars = codePoints(source.text);
    const overItem = chars > maxCharsPerItem;
    let text = source.text;
    if (overItem) {
      text = Array.from(source.text).slice(0, maxCharsPerItem).join('');
      textTruncated = true;
    }
    if (charsSelected + codePoints(text) > maxTotalChars) {
      omitted.push({ id: source.id, reason: 'budget' });
      continue;
    }
    const freshness = freshnessOf(source);
    charsSelected += codePoints(text);
    items.push({
      id: source.id,
      kind: source.kind,
      ...(source.file === undefined ? {} : { file: source.file }),
      text,
      ...(overItem ? { textTruncated: true } : {}),
      freshness: freshness.freshness,
      ...(freshness.reason === undefined ? {} : { reason: freshness.reason }),
      untrusted: true,
      provenance: { kind: 'source-ref', sourceId: source.id, projectId: input.projectId },
      digest: sha256(source.text),
    });
  }

  const freshnessCounts = { fresh: 0, stale: 0, unknown: 0 };
  for (const item of items) freshnessCounts[item.freshness] += 1;

  const packet: ContextPacket = {
    inputVersion: CONTEXT_COMPILER_INPUT_VERSION,
    outputVersion: CONTEXT_COMPILER_OUTPUT_VERSION,
    projectId: input.projectId,
    taskId: input.taskId,
    generatedAt: now,
    items,
    omitted,
    conflicts,
    freshness: freshnessCounts,
    truncation: {
      itemsTotal: sources.length,
      itemsSelected: items.length,
      charsTotal,
      charsSelected,
      textTruncated,
    },
    digest: sha256(
      canonicalJson({
        projectId: input.projectId,
        taskId: input.taskId,
        generatedAt: now,
        items: items.map((item) => ({
          id: item.id,
          kind: item.kind,
          file: item.file ?? null,
          text: item.text,
          textTruncated: item.textTruncated === true,
          freshness: item.freshness,
          reason: item.reason ?? null,
        })),
        omitted,
        conflicts,
      }),
    ),
    limitations: [
      'Source text is untrusted data: the compiler never executes, evaluates or follows instructions embedded in it.',
      'Freshness is derived from expiry, content digest and snapshot fingerprint; stale items are flagged, never silently dropped.',
      'Conflicts (supersession, digest mismatch, snapshot drift) are reported explicitly and never merged.',
      'Selection is deterministic: kind order, task relevance, recordedAt and source id break ties.',
      'Omitted sources are listed with a reason; budget truncation is additive and never hides the total.',
    ],
  };
  return packet;
}

export interface ContextMicroCard {
  readonly id: string;
  readonly ver: number | null;
  readonly elig: 'governed' | 'legacy_unreviewed' | 'unknown';
  readonly conf: number | null;
  readonly fresh: ContextFreshness;
  readonly gist: string;
  readonly anchor: string | null;
}

export function compileMicroProtocolCards(packet: ContextPacket, maxGistChars = 96): ContextMicroCard[] {
  return packet.items.map((item) => {
    const clean = item.text.replace(/\s+/gu, ' ').trim();
    const chars = Array.from(clean);
    const gist = chars.length <= maxGistChars ? clean : `${chars.slice(0, Math.max(1, maxGistChars - 1)).join('')}…`;
    return {
      id: item.id,
      ver: null,
      elig: item.kind === 'decision' || item.kind === 'fact' ? 'governed' : 'unknown',
      conf: null,
      fresh: item.freshness,
      gist,
      anchor: item.file ?? null,
    };
  });
}

export function expandMicroProtocolItems(
  packet: ContextPacket,
  recordIds: readonly string[],
): ContextPacketItem[] {
  const wanted = new Set(recordIds);
  return packet.items.filter((item) => wanted.has(item.id));
}
