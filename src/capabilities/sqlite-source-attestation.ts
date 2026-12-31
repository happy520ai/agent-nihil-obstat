import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJson } from '../core/canonical.ts';
import { knowledgeSliceDigest } from '../core/knowledge-digest.ts';
import { sliceDigest } from './knowledge-source.ts';
import { chunkText, scalarCell } from './knowledge-ingest.ts';

/**
 * Project-owner-authorized external SQLite provenance policy.
 *
 * This policy is intentionally narrow: one exact database path, one table and
 * its explicit, ordered column projection. It is not a generic SQLite reader.
 */
export interface AuthorizedSqliteSourcePolicy {
  readonly databasePath: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly orderBy: string;
  readonly maxRows?: number;
  readonly maxChars?: number;
  readonly overlap?: number;
}

/**
 * Public builds ship no hard-coded external database path. A trusted host may
 * opt in by setting `ANO_AUTHORIZED_SQLITE_DATABASE` to an exact local path, or
 * by injecting an explicit policy through `SurfaceCapabilityBridge`.
 */
function configuredSqlitePolicies(): readonly AuthorizedSqliteSourcePolicy[] {
  const databasePath = process.env.ANO_AUTHORIZED_SQLITE_DATABASE;
  if (databasePath === undefined || databasePath.length === 0) return [];
  return [{
    databasePath,
    table: 'knowledge',
    columns: ['id', 'title', 'category', 'tags', 'content', 'source', 'created_at', 'updated_at'],
    orderBy: 'id',
    maxRows: 5000,
  }];
}

export const AUTHORIZED_SQLITE_SOURCE_POLICIES: readonly AuthorizedSqliteSourcePolicy[] = configuredSqlitePolicies();

export interface ExternalSqliteAttestation {
  readonly kind: 'external-sqlite';
  readonly database: string;
  readonly table: string;
  readonly row: number;
  readonly chunk: number;
  readonly source_ref: string;
  readonly source_digest: string;
  readonly slice_id: string;
  readonly locator: string;
  readonly slice_digest: string;
}

interface IndexSourceLike {
  readonly source_key: string;
  readonly source_ref: string;
  readonly source_digest: string;
  readonly captured_at: string;
  readonly slice_count: number;
  readonly status?: string;
}

interface IndexSliceLike {
  readonly source_key: string;
  readonly slice_id: string;
  readonly source_ref: string;
  readonly source_digest: string;
  readonly slice_digest: string;
  readonly text: string;
  readonly locator: string;
  readonly status: string;
}

interface IndexSessionLike {
  listSources(): readonly IndexSourceLike[];
  getSlice(sourceKey: string, sliceId: string): IndexSliceLike | null;
}

interface SearchHitLike {
  readonly source_key: string;
  readonly slice_id: string;
  readonly source_ref: string;
  readonly source_digest: string;
  readonly locator: string;
  readonly status: string;
  readonly captured_at: string;
  readonly text: string;
}

interface RebuiltSlice {
  readonly row: number;
  readonly chunk: number;
  readonly text: string;
  readonly locator: string;
  /** Digest used by the ingest report's source digest. */
  readonly source_slice_digest: string;
  /** Digest stored by KnowledgeIndex.upsertSource for the slice row. */
  readonly index_slice_digest: string;
}

interface VerifiedSnapshot {
  readonly source: IndexSourceLike;
  readonly slices: ReadonlyMap<string, RebuiltSlice>;
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/u;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function normalizeDatabasePath(path: string): string {
  return resolve(path);
}

/** The exact source_ref used by the read-only ingestion path. */
export function sqliteSourceRef(databasePath: string): string {
  const normalized = normalizeDatabasePath(databasePath).replaceAll('\\', '/');
  return `sqlite://${normalized.startsWith('/') ? normalized : `/${normalized}`}`;
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function validPolicy(policy: AuthorizedSqliteSourcePolicy): boolean {
  if (!isAbsolute(policy.databasePath)) return false;
  if (!IDENTIFIER.test(policy.table) || !IDENTIFIER.test(policy.orderBy)) return false;
  if (!Array.isArray(policy.columns) || policy.columns.length === 0) return false;
  if (new Set(policy.columns).size !== policy.columns.length) return false;
  if (!policy.columns.every(column => IDENTIFIER.test(column))) return false;
  return policy.columns.includes(policy.orderBy);
}

function checkSafeDatabasePath(databasePath: string): string | null {
  const absolute = normalizeDatabasePath(databasePath);
  let stat;
  try { stat = lstatSync(absolute); }
  catch { return null; }
  if (!stat.isFile() || stat.isSymbolicLink()) return null;
  try {
    const real = realpathSync(absolute);
    if (!samePath(real, absolute)) return null;
  } catch { return null; }
  return absolute;
}

function buildQuery(policy: AuthorizedSqliteSourcePolicy): string {
  const columns = policy.columns.map(quoteIdentifier).join(', ');
  return ['SELECT', columns, 'FROM', quoteIdentifier(policy.table), 'ORDER BY', quoteIdentifier(policy.orderBy)].join(' ');
}

function buildSlicesForPolicy(
  sourceRef: string,
  rows: readonly Record<string, unknown>[],
  policy: AuthorizedSqliteSourcePolicy,
): { readonly slices: ReadonlyMap<string, RebuiltSlice>; readonly sliceDigests: readonly string[] } {
  const slices = new Map<string, RebuiltSlice>();
  const sliceDigests: string[] = [];
  const maxRows = Math.max(1, Math.min(policy.maxRows ?? 5000, 5000));
  if (rows.length > maxRows) return { slices, sliceDigests };
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex] ?? {};
    const text = policy.columns
      .map(column => `${column}=${scalarCell(row[column])}`)
      .join('\n');
    if (text.trim().length === 0) continue;
    const locatorPrefix = `${sourceRef}#row:${rowIndex + 1}`;
    const chunks = chunkText(text, policy.maxChars, policy.overlap);
    const fingerprint = sha256(`${sourceRef}\u0000${locatorPrefix}`).slice(0, 16);
    for (let index = 0; index < chunks.length; index += 1) {
      const sliceText = chunks[index]!;
      const sliceId = `slice-${fingerprint}-${index + 1}`;
      const locator = `${locatorPrefix}#chunk-${index + 1}`;
      const sourceSliceDigest = sliceDigest({ slice_id: sliceId, source_ref: sourceRef, text: sliceText, locator });
      const indexSliceDigest = knowledgeSliceDigest({
        slice_id: sliceId,
        source_ref: sourceRef,
        source_digest: '',
        text: sliceText,
        locator,
        captured_at: '1970-01-01T00:00:00.000Z',
        valid_from: '1970-01-01T00:00:00.000Z',
        valid_to: null,
        status: 'active',
      });
      slices.set(sliceId, {
        row: rowIndex + 1,
        chunk: index + 1,
        text: sliceText,
        locator,
        source_slice_digest: sourceSliceDigest,
        index_slice_digest: indexSliceDigest,
      });
      sliceDigests.push(sourceSliceDigest);
    }
  }
  return { slices, sliceDigests };
}

function rebuildAuthorizedSnapshot(
  session: IndexSessionLike,
  policy: AuthorizedSqliteSourcePolicy,
): VerifiedSnapshot | null {
  if (!validPolicy(policy)) return null;
  const databasePath = checkSafeDatabasePath(policy.databasePath);
  if (databasePath === null) return null;
  const sourceRef = sqliteSourceRef(databasePath);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    db.exec('PRAGMA query_only = ON');
    const tableInfo = db.prepare(`PRAGMA table_info(${quoteIdentifier(policy.table)})`).all() as Array<Record<string, unknown>>;
    const actualColumns = tableInfo.map(entry => String(entry.name ?? ''));
    if (actualColumns.length === 0 || !policy.columns.every(column => actualColumns.includes(column))) return null;
    const rows = db.prepare(buildQuery(policy)).all() as Array<Record<string, unknown>>;
    const built = buildSlicesForPolicy(sourceRef, rows, policy);
    if (rows.length > Math.max(1, Math.min(policy.maxRows ?? 5000, 5000))) return null;

    const sources = session.listSources();
    const source = sources.find(entry => entry.source_ref === sourceRef);
    if (source === undefined || source.status !== undefined && source.status !== 'active') return null;
    if (source.slice_count !== built.slices.size || source.slice_count !== built.sliceDigests.length) return null;
    const expectedSourceDigest = sha256(canonicalJson({
      source_ref: sourceRef,
      source_kind: 'sqlite',
      captured_at: source.captured_at,
      slice_digests: built.sliceDigests,
    }));
    if (expectedSourceDigest !== source.source_digest) return null;
    return { source, slices: built.slices };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore close failure */ }
  }
}

/**
 * Verifies an index hit against the currently readable authorized SQLite
 * source. The whole authorized projection is rebuilt and digest-matched once
 * per attester instance; it is never cached across evidenceRecall calls.
 */
export class AuthorizedSqliteAttestor {
  private readonly session: IndexSessionLike;
  private readonly policy: AuthorizedSqliteSourcePolicy;
  private loaded = false;
  private snapshot: VerifiedSnapshot | null = null;

  constructor(
    session: IndexSessionLike,
    policy: AuthorizedSqliteSourcePolicy,
  ) {
    this.session = session;
    this.policy = policy;
  }

  /** Whether this hit belongs to the policy's authorized source reference. */
  matches(hit: Pick<SearchHitLike, 'source_ref'>): boolean {
    return hit.source_ref === sqliteSourceRef(this.policy.databasePath);
  }

  private load(): VerifiedSnapshot | null {
    if (!this.loaded) {
      this.loaded = true;
      this.snapshot = rebuildAuthorizedSnapshot(this.session, this.policy);
    }
    return this.snapshot;
  }

  attest(hit: SearchHitLike): ExternalSqliteAttestation | null {
    const snapshot = this.load();
    if (snapshot === null || !this.matches(hit)) return null;
    const { source } = snapshot;
    if (hit.source_key !== source.source_key || hit.source_digest !== source.source_digest) return null;
    if (hit.status !== 'active' || hit.captured_at !== source.captured_at) return null;
    const sourceRef = source.source_ref;
    const prefix = `${sourceRef}#row:`;
    if (!hit.locator.startsWith(prefix)) return null;
    const match = /^#row:([1-9]\d*)#chunk-([1-9]\d*)$/u.exec(hit.locator.slice(sourceRef.length));
    if (match === null) return null;
    const row = Number(match[1]);
    const chunk = Number(match[2]);
    if (!Number.isSafeInteger(row) || !Number.isSafeInteger(chunk)) return null;
    const rebuilt = snapshot.slices.get(hit.slice_id);
    if (rebuilt === undefined || rebuilt.row !== row || rebuilt.chunk !== chunk) return null;
    if (rebuilt.locator !== hit.locator || rebuilt.text !== hit.text) return null;
    const record = this.session.getSlice(hit.source_key, hit.slice_id);
    if (record === null) return null;
    if (record.source_key !== hit.source_key || record.source_ref !== sourceRef
      || record.source_digest !== source.source_digest || record.slice_digest !== rebuilt.index_slice_digest
      || record.text !== rebuilt.text || record.locator !== rebuilt.locator || record.status !== 'active') return null;
    return {
      kind: 'external-sqlite',
      database: sourceRef,
      table: this.policy.table,
      row,
      chunk,
      source_ref: sourceRef,
      source_digest: source.source_digest,
      slice_id: hit.slice_id,
      locator: hit.locator,
      slice_digest: rebuilt.index_slice_digest,
    };
  }
}

/** Return the applicable policy source references, for safe source filtering. */
export function authorizedSqliteSourceRefs(policies: readonly AuthorizedSqliteSourcePolicy[] = AUTHORIZED_SQLITE_SOURCE_POLICIES): readonly string[] {
  return policies.filter(validPolicy).map(policy => sqliteSourceRef(policy.databasePath));
}
