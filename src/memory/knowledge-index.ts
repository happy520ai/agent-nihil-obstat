import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { knowledgeSliceDigest } from '../core/knowledge-digest.ts';
import {
  KNOWLEDGE_FTS_TOKENIZER_VERSION,
  knowledgeFtsTokens,
  knowledgeIndexText,
} from './tokenizer.ts';

export { knowledgeSliceDigest };

/**
 * M42-01 (T-272): durable, rebuildable business knowledge derived cache.
 *
 * This module is a DERIVED cache only. It is deliberately separate from the
 * append-only ledger (`.ano/ledger`) and from the authoritative memory stores:
 * the cache lives in its own database file (`.ano/cache/knowledge.db`) and
 * never writes to, imports rows from, or opens any real business database.
 *
 * Hard boundaries:
 * - The cache is fully rebuildable: `rebuild()` deterministically recreates
 *   every row from caller-provided authoritative inputs; the same inputs
 *   always produce the same rowids and digests.
 * - Row locators disambiguate duplicate slice ids: the slice key is
 *   (source_key, slice_id) and every row keeps its locator, so two sources
 *   carrying the same slice_id never collide.
 * - Provenance per row: source_key, source_ref, source_digest, slice_digest,
 *   locator, captured_at, valid_from, valid_to, status, inserted_at,
 *   updated_at. All operations are transactional and idempotent.
 * - Path containment and read-only sources are the CALLER's responsibility:
 *   this module only accepts already-validated slice inputs and never touches
 *   the filesystem outside its own cache directory.
 */

export const KNOWLEDGE_INDEX_SCHEMA = 'ano.knowledge-index/1' as const;
export const KNOWLEDGE_INDEX_SCHEMA_VERSION = 1 as const;

export type KnowledgeSliceStatus = 'active' | 'superseded' | 'revoked' | 'archived';

export interface KnowledgeMetadataRecord {
  readonly row_id: number;
  readonly source_key: string;
  readonly slice_id: string;
  readonly source_ref: string;
  readonly locator: string;
  readonly status: KnowledgeSliceStatus;
  readonly valid_from: string;
  readonly valid_to: string | null;
  readonly captured_at: string;
  readonly title: string;
  readonly category: string;
  readonly platform: string;
  readonly region: string;
  readonly sku_model: string;
  readonly related_ids: readonly string[];
}

export interface KnowledgeIndexSliceInput {
  /** Stable slice identifier within a source; may repeat across sources. */
  readonly slice_id: string;
  /** Snapshot-level source identity, e.g. fixture://synthetic/slices. */
  readonly source_ref: string;
  /** Authoritative digest over the whole source snapshot (SHA-256 hex). */
  readonly source_digest: string;
  readonly text: string;
  /** Row locator inside the source; must start with source_ref. */
  readonly locator: string;
  readonly captured_at: string;
  readonly valid_from: string;
  readonly valid_to: string | null;
  readonly status: KnowledgeSliceStatus;
  readonly fields?: Readonly<Record<string, string>> | null;
}

export interface KnowledgeSourceInput {
  /** Caller-assigned stable source key (distinct from source_ref). */
  readonly source_key: string;
  readonly source_ref: string;
  readonly source_digest: string;
  readonly captured_at: string;
  readonly slices: readonly KnowledgeIndexSliceInput[];
}

export interface KnowledgeSliceRecord {
  readonly row_id: number;
  readonly source_key: string;
  readonly slice_id: string;
  readonly source_ref: string;
  readonly source_digest: string;
  readonly slice_digest: string;
  readonly text: string;
  readonly fields: Readonly<Record<string, string>> | null;
  readonly locator: string;
  readonly captured_at: string;
  readonly valid_from: string;
  readonly valid_to: string | null;
  readonly status: KnowledgeSliceStatus;
  readonly inserted_at: string;
  readonly updated_at: string;
}

export interface KnowledgeSourceRecord {
  readonly source_key: string;
  readonly source_ref: string;
  readonly source_digest: string;
  readonly captured_at: string;
  readonly slice_count: number;
  readonly status: string;
  readonly updated_at: string;
}

export interface KnowledgeIndexUpsertReport {
  readonly source_key: string;
  readonly source_digest: string;
  readonly source_replaced: boolean;
  readonly inserted: number;
  readonly replaced: number;
  readonly deleted: number;
  readonly unchanged: number;
  readonly slice_count: number;
}

export interface KnowledgeMetadataRecord {
  readonly row_id: number;
  readonly source_key: string;
  readonly slice_id: string;
  readonly source_ref: string;
  readonly locator: string;
  readonly status: KnowledgeSliceStatus;
  readonly valid_from: string;
  readonly valid_to: string | null;
  readonly captured_at: string;
  readonly title: string;
  readonly category: string;
  readonly platform: string;
  readonly region: string;
  readonly sku_model: string;
  readonly related_ids: readonly string[];
}

export type KnowledgeFacetField = 'title' | 'category' | 'platform' | 'region' | 'sku_model' | 'related_ids';

export interface KnowledgeFacetFilters extends Partial<Record<KnowledgeFacetField, string>> {
  readonly status?: KnowledgeSliceStatus;
  readonly as_of?: string;
}

export interface KnowledgeIndexQueryOptions {
  readonly limit?: number;
  readonly now?: string;
  readonly include_inactive?: boolean;
  readonly facets?: KnowledgeFacetFilters;
}

export interface KnowledgeSearchHit {
  readonly row_id: number;
  readonly source_key: string;
  readonly slice_id: string;
  readonly source_ref: string;
  readonly source_digest: string;
  readonly locator: string;
  readonly status: KnowledgeSliceStatus;
  readonly valid_from: string;
  readonly valid_to: string | null;
  readonly captured_at: string;
  readonly text: string;
  readonly rank: number;
  readonly match_mode: 'strict_and' | 'soft_or';
}

export interface KnowledgeIndexStats {
  readonly schema: typeof KNOWLEDGE_INDEX_SCHEMA;
  readonly schema_version: number;
  readonly source_count: number;
  readonly slice_count: number;
  readonly fts_row_count: number;
  readonly storage_bytes: number;
  readonly rebuilt_at: string | null;
}

export type KnowledgeIndexErrorCode =
  | 'INDEX_INVALID'
  | 'INDEX_CLOSED'
  | 'INDEX_CORRUPT'
  | 'INDEX_BUDGET_EXCEEDED'
  | 'INDEX_UNAVAILABLE'
  | 'INDEX_UNSUPPORTED_SCHEMA';

export class KnowledgeIndexError extends Error {
  readonly code: KnowledgeIndexErrorCode;

  constructor(code: KnowledgeIndexErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'KnowledgeIndexError';
    this.code = code;
  }
}

/** Bounds: rows, per-source slices, text length, query length, storage, results. */
export const KNOWLEDGE_INDEX_BOUNDS = {
  MAX_SOURCES: 512,
  MAX_SLICES_PER_SOURCE: 5_000,
  MAX_TOTAL_SLICE_ROWS: 50_000,
  MAX_TEXT_CHARS: 8_192,
  MAX_QUERY_CHARS: 512,
  MAX_STORAGE_BYTES: 64 * 1024 * 1024,
  MAX_SEARCH_LIMIT: 100,
} as const;

const SHA256_RE = /^[a-f0-9]{64}$/u;
const SOURCE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SLICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/u;
const STATUS_VALUES: readonly KnowledgeSliceStatus[] = ['active', 'superseded', 'revoked', 'archived'];

function requireNonEmpty(value: string, label: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed.length === 0) throw new KnowledgeIndexError('INDEX_INVALID', `${label} must be a non-empty string`);
  return trimmed;
}

function validateTimestamp(value: string, label: string): string {
  const trimmed = requireNonEmpty(value, label);
  if (!TIMESTAMP_RE.test(trimmed)) {
    throw new KnowledgeIndexError('INDEX_INVALID', `${label} must be an ISO-8601 timestamp`);
  }
  const time = Date.parse(trimmed);
  if (!Number.isFinite(time)) {
    throw new KnowledgeIndexError('INDEX_INVALID', `${label} must be a valid ISO-8601 timestamp`);
  }
  return new Date(time).toISOString();
}

function validateSourceKey(value: string): string {
  const trimmed = requireNonEmpty(value, 'source_key');
  if (!SOURCE_KEY_RE.test(trimmed)) {
    throw new KnowledgeIndexError('INDEX_INVALID', 'source_key must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}');
  }
  return trimmed;
}

/** Validate one slice input without depending on any external module. */
function validateSliceInput(slice: KnowledgeIndexSliceInput, source: KnowledgeSourceInput): KnowledgeIndexSliceInput {
  const sliceId = requireNonEmpty(slice.slice_id, 'slice_id');
  if (!SLICE_ID_RE.test(sliceId)) {
    throw new KnowledgeIndexError('INDEX_INVALID', 'slice_id must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}');
  }
  const sourceRef = requireNonEmpty(slice.source_ref, 'slice.source_ref');
  if (sourceRef !== source.source_ref) {
    throw new KnowledgeIndexError('INDEX_INVALID', 'slice.source_ref must equal the source source_ref');
  }
  if (!SHA256_RE.test(source.source_digest)) {
    throw new KnowledgeIndexError('INDEX_INVALID', 'source_digest must be a SHA-256 hex digest');
  }
  const text = typeof slice.text === 'string' ? slice.text : '';
  if (text.length === 0 || [...text].length > KNOWLEDGE_INDEX_BOUNDS.MAX_TEXT_CHARS) {
    throw new KnowledgeIndexError('INDEX_INVALID', `slice text must be non-empty and within ${KNOWLEDGE_INDEX_BOUNDS.MAX_TEXT_CHARS} characters`);
  }
  const locator = requireNonEmpty(slice.locator, 'slice.locator');
  if (!locator.startsWith(sourceRef)) {
    throw new KnowledgeIndexError('INDEX_INVALID', 'locator must start with the slice source_ref so provenance stays reproducible');
  }
  if (slice.status === undefined || !STATUS_VALUES.includes(slice.status)) {
    throw new KnowledgeIndexError('INDEX_INVALID', 'slice.status must be active, superseded, revoked or archived');
  }
  const validFrom = validateTimestamp(slice.valid_from, 'slice.valid_from');
  const validTo = slice.valid_to === null ? null : validateTimestamp(slice.valid_to, 'slice.valid_to');
  if (validTo !== null && Date.parse(validTo) <= Date.parse(validFrom)) {
    throw new KnowledgeIndexError('INDEX_INVALID', 'slice.valid_to must be after slice.valid_from');
  }
  let fields: Record<string, string> | null = null;
  if (slice.fields !== undefined && slice.fields !== null) {
    const entries = Object.entries(slice.fields);
    if (entries.length > 32) {
      throw new KnowledgeIndexError('INDEX_INVALID', 'slice.fields must contain at most 32 entries');
    }
    fields = {};
    for (const [key, value] of entries) {
      const k = requireNonEmpty(key, 'slice.fields key');
      if (k.length > 128 || typeof value !== 'string' || value.length > 512) {
        throw new KnowledgeIndexError('INDEX_INVALID', 'slice.fields entries must be short strings');
      }
      fields[k] = value;
    }
  }
  return {
    slice_id: sliceId,
    source_ref: sourceRef,
    source_digest: source.source_digest,
    text,
    locator,
    captured_at: validateTimestamp(slice.captured_at, 'slice.captured_at'),
    valid_from: validFrom,
    valid_to: validTo,
    status: slice.status,
    fields,
  };
}

function validateSourceInput(source: KnowledgeSourceInput): KnowledgeSourceInput {
  const sourceKey = validateSourceKey(source.source_key);
  const sourceRef = requireNonEmpty(source.source_ref, 'source.source_ref');
  const sourceDigest = requireNonEmpty(source.source_digest, 'source.source_digest');
  if (!SHA256_RE.test(sourceDigest)) {
    throw new KnowledgeIndexError('INDEX_INVALID', 'source_digest must be a SHA-256 hex digest');
  }
  const slices = source.slices ?? [];
  if (slices.length > KNOWLEDGE_INDEX_BOUNDS.MAX_SLICES_PER_SOURCE) {
    throw new KnowledgeIndexError(
      'INDEX_BUDGET_EXCEEDED',
      `source slice count exceeds ${KNOWLEDGE_INDEX_BOUNDS.MAX_SLICES_PER_SOURCE}`,
    );
  }
  const seen = new Set<string>();
  const validated: KnowledgeIndexSliceInput[] = slices.map((slice) => {
    const checked = validateSliceInput(slice, { ...source, source_key: sourceKey, source_digest: sourceDigest, source_ref: sourceRef, slices: [] });
    if (seen.has(checked.slice_id)) {
      throw new KnowledgeIndexError('INDEX_INVALID', `duplicate slice_id "${checked.slice_id}" within source "${sourceKey}"`);
    }
    seen.add(checked.slice_id);
    return checked;
  });
  return {
    source_key: sourceKey,
    source_ref: sourceRef,
    source_digest: sourceDigest,
    captured_at: validateTimestamp(source.captured_at, 'source.captured_at'),
    slices: validated,
  };
}

const KNOWLEDGE_FACET_FIELDS: readonly KnowledgeFacetField[] = [
  'title', 'category', 'platform', 'region', 'sku_model', 'related_ids',
];
const FACET_FIELD_SET = new Set<string>(KNOWLEDGE_FACET_FIELDS);
const KNOWLEDGE_FTS_WEIGHTS = [8, 6, 4, 1] as const;

interface ProjectedKnowledgeFields {
  readonly title: string;
  readonly category: string;
  readonly platform: string;
  readonly region: string;
  readonly sku_model: string;
  readonly related_ids: readonly string[];
  readonly meta: string;
  readonly exact: string;
}

function fieldLine(text: string, name: string): string {
  const match = new RegExp(`(?:^|\\n)\\s*${name}\\s*=\\s*([^\\r\\n]*)`, 'iu').exec(text);
  return match?.[1]?.trim() ?? '';
}

function projectKnowledgeFields(text: string, fieldsJson: string | null): ProjectedKnowledgeFields {
  let fields: Record<string, string> = {};
  if (fieldsJson !== null) {
    try {
      const parsed: unknown = JSON.parse(fieldsJson);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        fields = Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
      }
    } catch {
      // Damaged optional metadata cannot override the authoritative slice text.
    }
  }
  const read = (name: KnowledgeFacetField): string => {
    const value = fields[name];
    return (typeof value === 'string' ? value : fieldLine(text, name)).trim();
  };
  const title = read('title');
  const category = read('category');
  const platform = read('platform');
  const region = read('region');
  const skuModel = read('sku_model');
  const relatedRaw = read('related_ids');
  let relatedIds: string[];
  try {
    const parsed: unknown = JSON.parse(relatedRaw);
    relatedIds = Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === 'string').map((value) => value.trim()).filter(Boolean)
      : relatedRaw.split(/[,;|\s]+/u).map((value) => value.trim()).filter(Boolean);
  } catch {
    relatedIds = relatedRaw.split(/[,;|\s]+/u).map((value) => value.trim()).filter(Boolean);
  }
  relatedIds = [...new Set(relatedIds)];
  const known = new Set(KNOWLEDGE_FACET_FIELDS);
  const additionalMeta = Object.entries(fields)
    .filter(([key]) => !known.has(key as KnowledgeFacetField))
    .map(([key, value]) => `${key} ${value}`);
  const meta = [category, platform, region, ...additionalMeta].filter(Boolean).join(' ');
  const exact = [skuModel, ...relatedIds].filter(Boolean).join(' ');
  return { title, category, platform, region, sku_model: skuModel, related_ids: relatedIds, meta, exact };
}

function readMeta(db: DatabaseSync): Map<string, string> {
  const exists = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
  ).get() as { name?: string } | undefined;
  if (exists === undefined) return new Map();
  const rows = db.prepare('SELECT key, value FROM meta').all() as Array<Record<string, unknown>>;
  return new Map(rows.map((row) => [String(row.key), String(row.value)]));
}

function writeMeta(db: DatabaseSync, entries: Readonly<Record<string, string>>): void {
  const stmt = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const [key, value] of Object.entries(entries)) stmt.run(key, value);
}

/**
 * Durable SQLite FTS5 derived cache for business knowledge slices.
 *
 * The cache never opens or writes any source database; upserts receive only
 * already-validated slice inputs. Every mutation is one transaction, so a
 * crash leaves either the previous state or the complete new state.
 */
export class KnowledgeIndex {
  private readonly db: DatabaseSync;
  readonly databasePath: string;
  private closed = false;

  private constructor(db: DatabaseSync, databasePath: string) {
    this.db = db;
    this.databasePath = databasePath;
  }

  /** Default cache path: `.ano/cache/knowledge.db` (separate from the ledger). */
  static databasePath(root: string): string {
    return join(resolve(root), '.ano', 'cache', 'knowledge.db');
  }

  static open(root: string, databasePath: string = KnowledgeIndex.databasePath(root)): KnowledgeIndex {
    mkdirSync(join(databasePath, '..'), { recursive: true });
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(databasePath);
    } catch {
      // Unreadable or non-SQLite file: report corruption, never guess.
      throw new KnowledgeIndexError('INDEX_CORRUPT', `knowledge index cache could not be opened: ${databasePath}`);
    }
    const store = new KnowledgeIndex(db, databasePath);
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('PRAGMA journal_mode = WAL');
      store.initialize();
      return store;
    } catch (error) {
      try { db.close(); } catch { /* already closed */ }
      // A non-SQLite or damaged file surfaces here (e.g. "file is not a
      // database"); report it as corruption rather than leaking a raw error.
      if (error instanceof KnowledgeIndexError) throw error;
      throw new KnowledgeIndexError('INDEX_CORRUPT', `knowledge index cache is not a readable SQLite database: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }

  private initialize(): void {
    const meta = readMeta(this.db);
    const stored = meta.get('schema_version');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sources (
        source_key TEXT PRIMARY KEY,
        source_ref TEXT NOT NULL,
        source_digest TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        slice_count INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS slices (
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_key TEXT NOT NULL,
        slice_id TEXT NOT NULL,
        source_ref TEXT NOT NULL,
        source_digest TEXT NOT NULL,
        slice_digest TEXT NOT NULL,
        text TEXT NOT NULL,
        fields_json TEXT,
        locator TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        valid_from TEXT NOT NULL,
        valid_to TEXT,
        status TEXT NOT NULL,
        inserted_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(source_key, slice_id)
      );
      CREATE INDEX IF NOT EXISTS slices_source ON slices(source_key);
      CREATE INDEX IF NOT EXISTS slices_locator ON slices(locator);
    `);
    if (stored === undefined) {
      writeMeta(this.db, {
        schema: KNOWLEDGE_INDEX_SCHEMA,
        schema_version: String(KNOWLEDGE_INDEX_SCHEMA_VERSION),
        created_at: new Date().toISOString(),
        rebuilt_at: '',
      });
    } else {
      const version = Number(stored);
      if (!Number.isSafeInteger(version) || version !== KNOWLEDGE_INDEX_SCHEMA_VERSION) {
        throw new KnowledgeIndexError(
          'INDEX_UNSUPPORTED_SCHEMA',
          `knowledge index schema_version ${stored} is not supported (expected ${KNOWLEDGE_INDEX_SCHEMA_VERSION}); rebuild the cache`,
        );
      }
      const integrity = this.db.prepare('PRAGMA quick_check').get() as { readonly quick_check?: string } | undefined;
      const status = integrity === undefined ? '' : String(integrity.quick_check ?? '');
      if (status !== 'ok') {
        throw new KnowledgeIndexError('INDEX_CORRUPT', `knowledge index failed integrity check: ${status || 'unknown'}`);
      }
    }
    const derivedColumns = this.db.prepare("SELECT name FROM pragma_table_info('slices_fts')").all() as Array<{ name: string }>;
    const facetColumns = this.db.prepare("SELECT name FROM pragma_table_info('slice_facets')").all() as Array<{ name: string }>;
    const expectedFacetColumns = ['row_id', 'title', 'category', 'platform', 'region', 'sku_model', 'related_ids'];
    const currentDerivedSchema = ['title_txt', 'exact_txt', 'meta_txt', 'body_txt', 'row_id', 'source_key']
      .every((name) => derivedColumns.some((column) => column.name === name))
      && expectedFacetColumns.every((name) => facetColumns.some((column) => column.name === name));
    if (readMeta(this.db).get('fts_tokenizer_version') !== KNOWLEDGE_FTS_TOKENIZER_VERSION || !currentDerivedSchema) {
      this.rebuildDerivedIndexesFromStoredSlices();
    }
  }

  /** Create or replace the rebuildable FTS/facet projections without touching source slices. */
  private ensureDerivedIndexSchema(): void {
    const columns = this.db.prepare("SELECT name FROM pragma_table_info('slices_fts')").all() as Array<{ name: string }>;
    const expected = ['title_txt', 'exact_txt', 'meta_txt', 'body_txt', 'row_id', 'source_key'];
    if (columns.length > 0 && !expected.every((name) => columns.some((column) => column.name === name))) {
      this.db.exec('DROP TABLE slices_fts;');
    }
    const facetColumns = this.db.prepare("SELECT name FROM pragma_table_info('slice_facets')").all() as Array<{ name: string }>;
    const expectedFacets = ['row_id', 'title', 'category', 'platform', 'region', 'sku_model', 'related_ids'];
    if (facetColumns.length > 0 && !expectedFacets.every((name) => facetColumns.some((column) => column.name === name))) {
      this.db.exec('DROP TABLE slice_facets;');
    }
    this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS slices_fts USING fts5(
        title_txt,
        exact_txt,
        meta_txt,
        body_txt,
        row_id UNINDEXED,
        source_key UNINDEXED,
        tokenize = 'porter unicode61'
      );
      CREATE TABLE IF NOT EXISTS slice_facets (
        row_id INTEGER PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT '',
        platform TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        sku_model TEXT NOT NULL DEFAULT '',
        related_ids TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS slice_facets_category ON slice_facets(category);
      CREATE INDEX IF NOT EXISTS slice_facets_platform ON slice_facets(platform);
      CREATE INDEX IF NOT EXISTS slice_facets_region ON slice_facets(region);
      CREATE INDEX IF NOT EXISTS slice_facets_sku_model ON slice_facets(sku_model);
    `);
  }

  /**
   * Re-index FTS5 and exact facet projections from stored rows. Source slice
   * records, source digests and slice digests remain byte-for-byte unchanged.
   */
  private rebuildDerivedIndexesFromStoredSlices(): void {
    this.begin();
    try {
      this.ensureDerivedIndexSchema();
      this.db.exec('DELETE FROM slices_fts; DELETE FROM slice_facets;');
      const rows = this.db.prepare('SELECT row_id, source_key, text, fields_json FROM slices ORDER BY row_id ASC').all() as Array<{
        row_id: number;
        source_key: string;
        text: string;
        fields_json: string | null;
      }>;
      const insertFts = this.db.prepare(
        'INSERT INTO slices_fts (row_id, source_key, title_txt, exact_txt, meta_txt, body_txt) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const insertFacets = this.db.prepare(`
        INSERT INTO slice_facets (row_id, title, category, platform, region, sku_model, related_ids)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of rows) {
        const projected = projectKnowledgeFields(String(row.text), row.fields_json === null ? null : String(row.fields_json));
        insertFts.run(
          Number(row.row_id), String(row.source_key), knowledgeIndexText(projected.title),
          knowledgeIndexText(projected.exact), knowledgeIndexText(projected.meta), knowledgeIndexText(String(row.text)),
        );
        insertFacets.run(
          Number(row.row_id), projected.title, projected.category, projected.platform, projected.region,
          projected.sku_model, JSON.stringify(projected.related_ids),
        );
      }
      writeMeta(this.db, { fts_tokenizer_version: KNOWLEDGE_FTS_TOKENIZER_VERSION });
      this.commit();
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new KnowledgeIndexError('INDEX_CLOSED', 'knowledge index is closed');
  }

  private begin(): void {
    this.db.exec('BEGIN IMMEDIATE');
  }

  private commit(): void {
    this.db.exec('COMMIT');
  }

  private rollback(): void {
    try {
      this.db.exec('ROLLBACK');
    } catch {
      // Transaction was already rolled back by the failed statement.
    }
  }

  private currentSliceCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM slices').get() as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  private storageBytes(): number {
    const page = this.db.prepare('PRAGMA page_size').get() as { page_size?: number } | undefined;
    const pages = this.db.prepare('PRAGMA page_count').get() as { page_count?: number } | undefined;
    return Number(page?.page_size ?? 0) * Number(pages?.page_count ?? 0);
  }

  /**
   * Idempotent incremental upsert of one source snapshot.
   *
   * - Same source_digest as the stored snapshot: only slices whose content
   *   changed are replaced; identical slices stay untouched (zero churn).
   * - A different source_digest means the source snapshot was replaced: every
   *   stored slice for the source is deleted and the new snapshot inserted.
   * - The whole operation is one transaction; repeated calls with identical
   *   inputs are no-ops after the first.
   */
  upsertSource(source: KnowledgeSourceInput): KnowledgeIndexUpsertReport {
    this.assertOpen();
    const validated = validateSourceInput(source);
    if (this.currentSliceCount() + validated.slices.length > KNOWLEDGE_INDEX_BOUNDS.MAX_TOTAL_SLICE_ROWS) {
      throw new KnowledgeIndexError(
        'INDEX_BUDGET_EXCEEDED',
        `total slice rows would exceed ${KNOWLEDGE_INDEX_BOUNDS.MAX_TOTAL_SLICE_ROWS}`,
      );
    }
    if (this.storageBytes() > KNOWLEDGE_INDEX_BOUNDS.MAX_STORAGE_BYTES) {
      throw new KnowledgeIndexError(
        'INDEX_BUDGET_EXCEEDED',
        `cache storage exceeds ${KNOWLEDGE_INDEX_BOUNDS.MAX_STORAGE_BYTES} bytes`,
      );
    }

    this.begin();
    try {
      const now = new Date().toISOString();
      const existing = this.db.prepare(
        'SELECT source_digest FROM sources WHERE source_key = ?',
      ).get(validated.source_key) as { source_digest?: string } | undefined;
      // A source that was never stored is a first insert, not a replacement.
      const sourceReplaced = existing !== undefined && String(existing.source_digest ?? '') !== validated.source_digest;

      let inserted = 0;
      let replaced = 0;
      let deleted = 0;
      let unchanged = 0;

      if (sourceReplaced) {
        // Source snapshot replaced: drop every stored slice and its FTS row.
        const staleRows = this.db.prepare(
          'SELECT row_id FROM slices WHERE source_key = ? ORDER BY row_id',
        ).all(validated.source_key) as Array<{ row_id?: number }>;
        const deleteFts = this.db.prepare('DELETE FROM slices_fts WHERE row_id = ?');
        const deleteFacet = this.db.prepare('DELETE FROM slice_facets WHERE row_id = ?');
        const deleteSlice = this.db.prepare('DELETE FROM slices WHERE row_id = ?');
        for (const row of staleRows) {
          deleteFts.run(Number(row.row_id));
          deleteFacet.run(Number(row.row_id));
          deleteSlice.run(Number(row.row_id));
          deleted += 1;
        }
      }

      const insertSlice = this.db.prepare(`
        INSERT INTO slices (
          source_key, slice_id, source_ref, source_digest, slice_digest, text, fields_json,
          locator, captured_at, valid_from, valid_to, status, inserted_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_key, slice_id) DO UPDATE SET
          source_ref = excluded.source_ref,
          source_digest = excluded.source_digest,
          slice_digest = excluded.slice_digest,
          text = excluded.text,
          fields_json = excluded.fields_json,
          locator = excluded.locator,
          captured_at = excluded.captured_at,
          valid_from = excluded.valid_from,
          valid_to = excluded.valid_to,
          status = excluded.status,
          updated_at = excluded.updated_at
      `);
      const insertFts = this.db.prepare(
        'INSERT INTO slices_fts (row_id, source_key, title_txt, exact_txt, meta_txt, body_txt) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const insertFacet = this.db.prepare(`
        INSERT INTO slice_facets (row_id, title, category, platform, region, sku_model, related_ids)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const deletePriorFts = this.db.prepare('DELETE FROM slices_fts WHERE row_id = ?');
      const deletePriorFacet = this.db.prepare('DELETE FROM slice_facets WHERE row_id = ?');
      const selectExisting = this.db.prepare(
        'SELECT slice_digest, row_id, captured_at, valid_from, valid_to, status FROM slices WHERE source_key = ? AND slice_id = ?',
      );

      for (const slice of validated.slices) {
        const digest = knowledgeSliceDigest(slice);
        const prior = selectExisting.get(validated.source_key, slice.slice_id) as
          | { slice_digest?: string; row_id?: number; captured_at?: string; valid_from?: string; valid_to?: string | null; status?: string }
          | undefined;
        const isUnchanged = prior !== undefined
          && String(prior.slice_digest ?? '') === digest
          && String(prior.captured_at ?? '') === slice.captured_at
          && String(prior.valid_from ?? '') === slice.valid_from
          && (prior.valid_to === null ? null : String(prior.valid_to ?? '')) === slice.valid_to
          && String(prior.status ?? '') === slice.status;
        if (isUnchanged && !sourceReplaced) {
          unchanged += 1;
          continue;
        }
        const result = insertSlice.run(
          validated.source_key,
          slice.slice_id,
          slice.source_ref,
          validated.source_digest,
          digest,
          slice.text,
          slice.fields === null ? null : JSON.stringify(slice.fields),
          slice.locator,
          slice.captured_at,
          slice.valid_from,
          slice.valid_to,
          slice.status,
          now,
          now,
        );
        const rowId = prior !== undefined && !sourceReplaced
          ? Number(prior.row_id)
          : Number(result.lastInsertRowid);
        if (prior !== undefined && !sourceReplaced) {
          deletePriorFts.run(rowId);
          deletePriorFacet.run(rowId);
        }
        const projected = projectKnowledgeFields(slice.text, slice.fields === null ? null : JSON.stringify(slice.fields));
        insertFts.run(
          rowId, validated.source_key, knowledgeIndexText(projected.title), knowledgeIndexText(projected.exact),
          knowledgeIndexText(projected.meta), knowledgeIndexText(slice.text),
        );
        insertFacet.run(
          rowId, projected.title, projected.category, projected.platform, projected.region,
          projected.sku_model, JSON.stringify(projected.related_ids),
        );
        if (prior !== undefined) replaced += 1;
        else inserted += 1;
      }

      this.db.prepare(`
        INSERT INTO sources (source_key, source_ref, source_digest, captured_at, slice_count, status, updated_at)
        VALUES (?, ?, ?, ?, ?, 'active', ?)
        ON CONFLICT(source_key) DO UPDATE SET
          source_ref = excluded.source_ref,
          source_digest = excluded.source_digest,
          captured_at = excluded.captured_at,
          slice_count = excluded.slice_count,
          status = 'active',
          updated_at = excluded.updated_at
      `).run(
        validated.source_key,
        validated.source_ref,
        validated.source_digest,
        validated.captured_at,
        validated.slices.length,
        now,
      );

      writeMeta(this.db, { updated_at: now });
      this.commit();
      return {
        source_key: validated.source_key,
        source_digest: validated.source_digest,
        source_replaced: sourceReplaced,
        inserted,
        replaced,
        deleted,
        unchanged,
        slice_count: validated.slices.length,
      };
    } catch (error) {
      this.rollback();
      if (error instanceof KnowledgeIndexError) throw error;
      throw new KnowledgeIndexError('INDEX_UNAVAILABLE', `upsert failed and was rolled back: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }

  /** Remove a source and all of its slices (transactional). */
  removeSource(sourceKey: string): { removed: boolean; deleted_slices: number } {
    this.assertOpen();
    const key = validateSourceKey(sourceKey);
    this.begin();
    try {
      const rows = this.db.prepare('SELECT row_id FROM slices WHERE source_key = ?').all(key) as Array<{ row_id?: number }>;
      const deleteFts = this.db.prepare('DELETE FROM slices_fts WHERE row_id = ?');
      const deleteFacet = this.db.prepare('DELETE FROM slice_facets WHERE row_id = ?');
      const deleteSlice = this.db.prepare('DELETE FROM slices WHERE row_id = ?');
      for (const row of rows) {
        deleteFts.run(Number(row.row_id));
        deleteFacet.run(Number(row.row_id));
        deleteSlice.run(Number(row.row_id));
      }
      const result = this.db.prepare('DELETE FROM sources WHERE source_key = ?').run(key);
      writeMeta(this.db, { updated_at: new Date().toISOString() });
      this.commit();
      return { removed: Number(result.changes ?? 0) > 0, deleted_slices: rows.length };
    } catch (error) {
      this.rollback();
      if (error instanceof KnowledgeIndexError) throw error;
      throw new KnowledgeIndexError('INDEX_UNAVAILABLE', `source removal failed and was rolled back: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }

  /**
   * Deterministic rebuild: wipe the cache and re-create every row from the
   * provided authoritative snapshots. The same source list always produces the
   * same rowids, digests and FTS contents. Use after corruption or schema drift.
   */
  rebuild(sources: readonly KnowledgeSourceInput[]): KnowledgeIndexStats {
    this.assertOpen();
    if (sources.length > KNOWLEDGE_INDEX_BOUNDS.MAX_SOURCES) {
      throw new KnowledgeIndexError('INDEX_BUDGET_EXCEEDED', `source count exceeds ${KNOWLEDGE_INDEX_BOUNDS.MAX_SOURCES}`);
    }
    const validated = sources.map(validateSourceInput);
    const totalSlices = validated.reduce((sum, source) => sum + source.slices.length, 0);
    if (totalSlices > KNOWLEDGE_INDEX_BOUNDS.MAX_TOTAL_SLICE_ROWS) {
      throw new KnowledgeIndexError('INDEX_BUDGET_EXCEEDED', `total slice rows exceed ${KNOWLEDGE_INDEX_BOUNDS.MAX_TOTAL_SLICE_ROWS}`);
    }
    this.begin();
    try {
      this.db.exec(`
        DELETE FROM slices_fts;
        DELETE FROM slice_facets;
        DELETE FROM slices;
        DELETE FROM sources;
        DELETE FROM sqlite_sequence WHERE name IN ('slices');
      `);
      const now = new Date().toISOString();
      for (const source of validated) {
        this.upsertSourceInTransaction(source, now);
      }
      writeMeta(this.db, {
        rebuilt_at: now,
        updated_at: now,
        fts_tokenizer_version: KNOWLEDGE_FTS_TOKENIZER_VERSION,
      });
      this.commit();
      return this.stats();
    } catch (error) {
      this.rollback();
      if (error instanceof KnowledgeIndexError) throw error;
      throw new KnowledgeIndexError('INDEX_UNAVAILABLE', `rebuild failed and was rolled back: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }

  /** Internal upsert helper: assumes an open transaction and a fixed timestamp. */
  private upsertSourceInTransaction(source: KnowledgeSourceInput, now: string): void {
    const insertSlice = this.db.prepare(`
      INSERT INTO slices (
        source_key, slice_id, source_ref, source_digest, slice_digest, text, fields_json,
        locator, captured_at, valid_from, valid_to, status, inserted_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertFts = this.db.prepare(
      'INSERT INTO slices_fts (row_id, source_key, title_txt, exact_txt, meta_txt, body_txt) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insertFacet = this.db.prepare(`
      INSERT INTO slice_facets (row_id, title, category, platform, region, sku_model, related_ids)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const slice of source.slices) {
      const digest = knowledgeSliceDigest(slice);
      const result = insertSlice.run(
        source.source_key,
        slice.slice_id,
        slice.source_ref,
        source.source_digest,
        digest,
        slice.text,
        slice.fields === null ? null : JSON.stringify(slice.fields),
        slice.locator,
        slice.captured_at,
        slice.valid_from,
        slice.valid_to,
        slice.status,
        now,
        now,
      );
      const rowId = Number(result.lastInsertRowid);
      const projected = projectKnowledgeFields(slice.text, slice.fields === null ? null : JSON.stringify(slice.fields));
      insertFts.run(
        rowId, source.source_key, knowledgeIndexText(projected.title), knowledgeIndexText(projected.exact),
        knowledgeIndexText(projected.meta), knowledgeIndexText(slice.text),
      );
      insertFacet.run(
        rowId, projected.title, projected.category, projected.platform, projected.region,
        projected.sku_model, JSON.stringify(projected.related_ids),
      );
    }
    this.db.prepare(`
      INSERT INTO sources (source_key, source_ref, source_digest, captured_at, slice_count, status, updated_at)
      VALUES (?, ?, ?, ?, ?, 'active', ?)
    `).run(source.source_key, source.source_ref, source.source_digest, source.captured_at, source.slices.length, now);
  }

  /** Return validated and escaped facet conditions shared by search/count paths. */
  private queryFilter(options: KnowledgeIndexQueryOptions): { where: string; params: Array<string | number | bigint | null> } {
    const filters = options.facets ?? {};
    const clauses: string[] = [];
    const params: Array<string | number | bigint | null> = [];
    for (const [field, value] of Object.entries(filters)) {
      if (field === 'as_of' || field === 'status') continue;
      if (!FACET_FIELD_SET.has(field)) {
        throw new KnowledgeIndexError('INDEX_INVALID', `unsupported facet field "${field}"`);
      }
      if (typeof value !== 'string' || value.trim().length === 0 || value.length > 512) {
        throw new KnowledgeIndexError('INDEX_INVALID', `facet ${field} must be a non-empty string within 512 characters`);
      }
      const column = field as KnowledgeFacetField;
      clauses.push(column === 'related_ids'
        ? `EXISTS (SELECT 1 FROM json_each(facets.related_ids) WHERE json_each.value = ?)`
        : `facets.${column} = ?`);
      params.push(value.trim());
    }
    const requestedStatus = filters.status;
    if (requestedStatus !== undefined) {
      if (!STATUS_VALUES.includes(requestedStatus)) throw new KnowledgeIndexError('INDEX_INVALID', 'facet status is invalid');
      clauses.push('s.status = ?');
      params.push(requestedStatus);
    } else if (options.include_inactive !== true) {
      clauses.push('s.status = ?');
      params.push('active');
    }
    const asOf = filters.as_of ?? options.now;
    const filterByTime = filters.as_of !== undefined || options.now !== undefined || options.include_inactive !== true || requestedStatus !== undefined;
    if (filterByTime) {
      let nowMs = Date.now();
      if (asOf !== undefined) {
        nowMs = Date.parse(asOf);
        if (!Number.isFinite(nowMs)) throw new KnowledgeIndexError('INDEX_INVALID', 'as_of/now must be a valid timestamp');
      }
      const nowIso = new Date(nowMs).toISOString();
      clauses.push('s.valid_from <= ?');
      params.push(nowIso);
      clauses.push('(s.valid_to IS NULL OR s.valid_to > ?)');
      params.push(nowIso);
    }
    return { where: clauses.length === 0 ? '1 = 1' : clauses.join(' AND '), params };
  }

  private matchExpression(tokens: readonly string[], operator: 'AND' | 'OR'): string {
    return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(` ${operator} `);
  }

  private matchedRows(query: string, options: KnowledgeIndexQueryOptions): Array<Record<string, unknown>> {
    const tokens = knowledgeFtsTokens(query);
    if (tokens.length === 0) return [];
    const filter = this.queryFilter(options);
    const base = `
      SELECT s.row_id, s.source_key, s.slice_id, s.source_ref, s.source_digest, s.locator,
             s.status, s.valid_from, s.valid_to, s.captured_at, s.text,
             bm25(slices_fts, ${KNOWLEDGE_FTS_WEIGHTS.map((weight) => `${weight}.0`).join(', ')}) AS rank
      FROM slices_fts
      JOIN slices s ON s.row_id = slices_fts.row_id
      JOIN slice_facets facets ON facets.row_id = s.row_id
      WHERE slices_fts MATCH ? AND ${filter.where}
      ORDER BY rank ASC, s.slice_id ASC, s.source_key ASC
    `;
    const strictRows = this.db.prepare(base).all(this.matchExpression(tokens, 'AND'), ...filter.params) as Array<Record<string, unknown>>;
    if (strictRows.length >= Math.min(5, KNOWLEDGE_INDEX_BOUNDS.MAX_SEARCH_LIMIT) || tokens.length < 2) {
      return strictRows.map((row) => ({ ...row, match_mode: 'strict_and' }));
    }
    const softRows = this.db.prepare(base).all(this.matchExpression(tokens, 'OR'), ...filter.params) as Array<Record<string, unknown>>;
    const merged = strictRows.length > 0
      ? strictRows.map((row) => ({ ...row, match_mode: 'strict_and' }))
      : [];
    if (strictRows.length === 0) return softRows.map((row) => ({ ...row, match_mode: 'soft_or' }));
    const strictIds = new Set(strictRows.map((row) => Number(row.row_id)));
    for (const row of softRows) {
      if (strictIds.has(Number(row.row_id))) continue;
      merged.push({ ...row, match_mode: 'soft_or' });
    }
    return merged;
  }

  /** FTS5 BM25F search. Strict AND is relaxed to OR when it yields fewer than five filtered hits. */
  search(query: string, options: KnowledgeIndexQueryOptions = {}): KnowledgeSearchHit[] {
    this.assertOpen();
    const raw = typeof query === 'string' ? query.trim() : '';
    if (raw.length === 0) throw new KnowledgeIndexError('INDEX_INVALID', 'search query must be non-empty');
    if (raw.length > KNOWLEDGE_INDEX_BOUNDS.MAX_QUERY_CHARS) {
      throw new KnowledgeIndexError('INDEX_INVALID', `query exceeds ${KNOWLEDGE_INDEX_BOUNDS.MAX_QUERY_CHARS} characters`);
    }
    const limit = Math.max(1, Math.min(options.limit ?? 25, KNOWLEDGE_INDEX_BOUNDS.MAX_SEARCH_LIMIT));
    return this.matchedRows(raw, options).slice(0, limit).map((row) => ({
      row_id: Number(row.row_id),
      source_key: String(row.source_key),
      slice_id: String(row.slice_id),
      source_ref: String(row.source_ref),
      source_digest: String(row.source_digest),
      locator: String(row.locator),
      status: String(row.status) as KnowledgeSliceStatus,
      valid_from: String(row.valid_from),
      valid_to: row.valid_to === null ? null : String(row.valid_to),
      captured_at: String(row.captured_at),
      text: String(row.text),
      rank: Number(row.rank),
      match_mode: row.match_mode as KnowledgeSearchHit['match_mode'],
    }));
  }

  /** Exact count over the complete filtered result set; it is never limited by top_k. */
  count(query: string, options: Omit<KnowledgeIndexQueryOptions, 'limit'> = {}): number {
    this.assertOpen();
    const raw = typeof query === 'string' ? query.trim() : '';
    if (raw.length === 0) throw new KnowledgeIndexError('INDEX_INVALID', 'search query must be non-empty');
    if (raw.length > KNOWLEDGE_INDEX_BOUNDS.MAX_QUERY_CHARS) {
      throw new KnowledgeIndexError('INDEX_INVALID', `query exceeds ${KNOWLEDGE_INDEX_BOUNDS.MAX_QUERY_CHARS} characters`);
    }
    return this.matchedRows(raw, options).length;
  }

  /** Exact SQL count with optional structured filters and no lexical query. */
  countFacets(options: Omit<KnowledgeIndexQueryOptions, 'limit'> = {}): number {
    this.assertOpen();
    const filter = this.queryFilter(options);
    const row = this.db.prepare(`
      SELECT COUNT(*) AS total FROM slices s
      JOIN slice_facets facets ON facets.row_id = s.row_id
      WHERE ${filter.where}
    `).get(...filter.params) as { total?: number } | undefined;
    return Number(row?.total ?? 0);
  }

  /** Exact (source_key, slice_id) lookup with full provenance. */
  getSlice(sourceKey: string, sliceId: string): KnowledgeSliceRecord | null {
    this.assertOpen();
    const key = validateSourceKey(sourceKey);
    const id = requireNonEmpty(sliceId, 'sliceId');
    const row = this.db.prepare(`
      SELECT row_id, source_key, slice_id, source_ref, source_digest, slice_digest, text,
             fields_json, locator, captured_at, valid_from, valid_to, status, inserted_at, updated_at
      FROM slices WHERE source_key = ? AND slice_id = ?
    `).get(key, id) as Record<string, unknown> | undefined;
    if (row === undefined) return null;
    return {
      row_id: Number(row.row_id),
      source_key: String(row.source_key),
      slice_id: String(row.slice_id),
      source_ref: String(row.source_ref),
      source_digest: String(row.source_digest),
      slice_digest: String(row.slice_digest),
      text: String(row.text),
      fields: row.fields_json === null || row.fields_json === undefined
        ? null
        : (JSON.parse(String(row.fields_json)) as Record<string, string>),
      locator: String(row.locator),
      captured_at: String(row.captured_at),
      valid_from: String(row.valid_from),
      valid_to: row.valid_to === null ? null : String(row.valid_to),
      status: String(row.status) as KnowledgeSliceStatus,
      inserted_at: String(row.inserted_at),
      updated_at: String(row.updated_at),
    };
  }

  /** Zero-body metadata projection used by taxonomy and completeness receipts. */
  listMetadata(): KnowledgeMetadataRecord[] {
    this.assertOpen();
    const rows = this.db.prepare(`
      SELECT s.row_id, s.source_key, s.slice_id, s.source_ref, s.locator, s.status,
             s.valid_from, s.valid_to, s.captured_at, f.title, f.category, f.platform,
             f.region, f.sku_model, f.related_ids
      FROM slices s JOIN slice_facets f ON f.row_id = s.row_id
      ORDER BY s.row_id ASC
    `).all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      row_id: Number(row.row_id),
      source_key: String(row.source_key),
      slice_id: String(row.slice_id),
      source_ref: String(row.source_ref),
      locator: String(row.locator),
      status: String(row.status) as KnowledgeSliceStatus,
      valid_from: String(row.valid_from),
      valid_to: row.valid_to === null ? null : String(row.valid_to),
      captured_at: String(row.captured_at),
      title: String(row.title ?? ''),
      category: String(row.category ?? ''),
      platform: String(row.platform ?? ''),
      region: String(row.region ?? ''),
      sku_model: String(row.sku_model ?? ''),
      related_ids: JSON.parse(String(row.related_ids ?? '[]')) as string[],
    }));
  }

  /** Zero-body metadata for one matched lexical result set, including its exact total. */
  searchMetadata(query: string, options: KnowledgeIndexQueryOptions = {}): {
    readonly matched_total: number;
    readonly matched: readonly KnowledgeMetadataRecord[];
    readonly hits: readonly KnowledgeMetadataRecord[];
  } {
    this.assertOpen();
    const raw = typeof query === 'string' ? query.trim() : '';
    if (raw.length === 0) throw new KnowledgeIndexError('INDEX_INVALID', 'search query must be non-empty');
    if (raw.length > KNOWLEDGE_INDEX_BOUNDS.MAX_QUERY_CHARS) {
      throw new KnowledgeIndexError('INDEX_INVALID', `query exceeds ${KNOWLEDGE_INDEX_BOUNDS.MAX_QUERY_CHARS} characters`);
    }
    const filter = this.queryFilter(options);
    const tokens = knowledgeFtsTokens(raw);
    if (tokens.length === 0) return { matched_total: 0, matched: [], hits: [] };
    const strictExpr = this.matchExpression(tokens, 'AND');
    const strictCount = this.db.prepare(`
      SELECT COUNT(*) AS total FROM slices_fts
      JOIN slices s ON s.row_id = slices_fts.row_id
      JOIN slice_facets facets ON facets.row_id = s.row_id
      WHERE slices_fts MATCH ? AND ${filter.where}
    `).get(strictExpr, ...filter.params) as { total?: number } | undefined;
    const strictTotal = Number(strictCount?.total ?? 0);
    const useSoft = strictTotal < 5 && tokens.length > 1;
    const expression = useSoft ? this.matchExpression(tokens, 'OR') : strictExpr;
    const totalRow = useSoft
      ? this.db.prepare(`
          SELECT COUNT(*) AS total FROM slices_fts
          JOIN slices s ON s.row_id = slices_fts.row_id
          JOIN slice_facets facets ON facets.row_id = s.row_id
          WHERE slices_fts MATCH ? AND ${filter.where}
        `).get(expression, ...filter.params) as { total?: number } | undefined
      : strictCount;
    const metadata = (row: Record<string, unknown>): KnowledgeMetadataRecord => ({
      row_id: Number(row.row_id),
      source_key: String(row.source_key),
      slice_id: String(row.slice_id),
      source_ref: String(row.source_ref),
      locator: String(row.locator),
      status: String(row.status) as KnowledgeSliceStatus,
      valid_from: String(row.valid_from),
      valid_to: row.valid_to === null ? null : String(row.valid_to),
      captured_at: String(row.captured_at),
      title: String(row.title ?? ''),
      category: String(row.category ?? ''),
      platform: String(row.platform ?? ''),
      region: String(row.region ?? ''),
      sku_model: String(row.sku_model ?? ''),
      related_ids: JSON.parse(String(row.related_ids ?? '[]')) as string[],
    });
    const selectMatches = (match: string): Array<Record<string, unknown>> => this.db.prepare(`
      SELECT s.row_id, s.source_key, s.slice_id, s.source_ref, s.locator, s.status,
             s.valid_from, s.valid_to, s.captured_at, facets.title, facets.category, facets.platform,
             facets.region, facets.sku_model, facets.related_ids
      FROM slices_fts
      JOIN slices s ON s.row_id = slices_fts.row_id
      JOIN slice_facets facets ON facets.row_id = s.row_id
      WHERE slices_fts MATCH ? AND ${filter.where}
      ORDER BY bm25(slices_fts, ${KNOWLEDGE_FTS_WEIGHTS.map((weight) => `${weight}.0`).join(', ')}), s.slice_id, s.source_key
    `).all(match, ...filter.params) as Array<Record<string, unknown>>;
    const strictRows = selectMatches(strictExpr);
    const matchedRows = useSoft
      ? (() => {
          const strictIds = new Set(strictRows.map((row) => Number(row.row_id)));
          return [
            ...strictRows,
            ...selectMatches(expression).filter((row) => !strictIds.has(Number(row.row_id))),
          ];
        })()
      : strictRows;
    const limit = Math.max(1, Math.min(options.limit ?? 25, KNOWLEDGE_INDEX_BOUNDS.MAX_SEARCH_LIMIT));
    return {
      matched_total: Number(totalRow?.total ?? 0),
      matched: matchedRows.map(metadata),
      hits: matchedRows.slice(0, limit).map(metadata),
    };
  }

  listSources(): KnowledgeSourceRecord[] {
    this.assertOpen();
    const rows = this.db.prepare(
      'SELECT source_key, source_ref, source_digest, captured_at, slice_count, status, updated_at FROM sources ORDER BY source_key ASC',
    ).all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      source_key: String(row.source_key),
      source_ref: String(row.source_ref),
      source_digest: String(row.source_digest),
      captured_at: String(row.captured_at),
      slice_count: Number(row.slice_count),
      status: String(row.status),
      updated_at: String(row.updated_at),
    }));
  }

  stats(): KnowledgeIndexStats {
    this.assertOpen();
    const meta = readMeta(this.db);
    const sources = this.db.prepare('SELECT COUNT(*) AS n FROM sources').get() as { n?: number } | undefined;
    const slices = this.db.prepare('SELECT COUNT(*) AS n FROM slices').get() as { n?: number } | undefined;
    const fts = this.db.prepare('SELECT COUNT(*) AS n FROM slices_fts').get() as { n?: number } | undefined;
    return {
      schema: KNOWLEDGE_INDEX_SCHEMA,
      schema_version: Number(meta.get('schema_version') ?? KNOWLEDGE_INDEX_SCHEMA_VERSION),
      source_count: Number(sources?.n ?? 0),
      slice_count: Number(slices?.n ?? 0),
      fts_row_count: Number(fts?.n ?? 0),
      storage_bytes: this.storageBytes(),
      rebuilt_at: meta.get('rebuilt_at') === '' ? null : String(meta.get('rebuilt_at') ?? ''),
    };
  }

  /** PRAGMA integrity_check; throws INDEX_CORRUPT when the cache is damaged. */
  verifyIntegrity(): { ok: boolean; detail: string } {
    this.assertOpen();
    const row = this.db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
    const detail = row === undefined ? 'unknown' : String(row.integrity_check ?? '');
    if (detail === 'ok') return { ok: true, detail };
    // Fall back to quick_check wording if the long check is unavailable.
    const quick = this.db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
    const combined = detail === 'unknown' ? String(quick?.quick_check ?? 'unknown') : detail;
    if (combined !== 'ok') {
      throw new KnowledgeIndexError('INDEX_CORRUPT', `knowledge index integrity check failed: ${combined}`);
    }
    return { ok: true, detail: combined };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // Best effort close on an already-damaged handle.
    }
  }
}
