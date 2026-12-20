import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  KNOWLEDGE_INDEX_BOUNDS,
  KNOWLEDGE_INDEX_SCHEMA,
  KnowledgeIndex,
  KnowledgeIndexError,
  knowledgeSliceDigest,
  type KnowledgeIndexSliceInput,
  type KnowledgeSourceInput,
} from '../../src/memory/knowledge-index.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), `ano-m42-${prefix}-`));
  tempDirs.push(root);
  return root;
}

const NOW = '2026-12-13T00:00:00.000Z';

function slice(
  sourceKey: string,
  sliceId: string,
  text: string,
  overrides: {
    readonly locator?: string;
    readonly sourceRef?: string;
    readonly status?: KnowledgeIndexSliceInput['status'];
    readonly validTo?: string | null;
    readonly validFrom?: string;
    readonly fields?: Readonly<Record<string, string>> | null;
  } = {},
) {
  const sourceRef = overrides.sourceRef ?? `fixture://${sourceKey}/snapshot`;
  return {
    slice_id: sliceId,
    source_ref: sourceRef,
    source_digest: 'f'.repeat(64),
    text,
    locator: overrides.locator ?? `${sourceRef}#chunk-${sliceId}`,
    captured_at: NOW,
    valid_from: overrides.validFrom ?? NOW,
    valid_to: overrides.validTo ?? null,
    status: overrides.status ?? 'active',
    fields: overrides.fields ?? null,
  };
}

function source(
  sourceKey: string,
  slices: KnowledgeSourceInput['slices'],
  overrides: { readonly sourceRef?: string; readonly sourceDigest?: string } = {},
): KnowledgeSourceInput {
  const sourceRef = overrides.sourceRef ?? `fixture://${sourceKey}/snapshot`;
  return {
    source_key: sourceKey,
    source_ref: sourceRef,
    source_digest: overrides.sourceDigest ?? 'a'.repeat(64),
    captured_at: NOW,
    slices,
  };
}

describe('M42-01 (T-272) durable SQLite FTS5 knowledge index', () => {
  it('persists across reopen and keeps schema/version metadata', () => {
    const root = makeRoot('reopen-');
    const path = KnowledgeIndex.databasePath(root);
    const first = KnowledgeIndex.open(root);
    const report = first.upsertSource(source('alpha', [slice('alpha', 's1', 'first slice text')]));
    assert.equal(report.inserted, 1);
    first.close();

    const second = KnowledgeIndex.open(root);
    try {
      assert.equal(second.getSlice('alpha', 's1')?.text, 'first slice text');
      assert.equal(second.stats().slice_count, 1);
      assert.equal(second.stats().fts_row_count, 1);
      assert.equal(second.stats().schema, KNOWLEDGE_INDEX_SCHEMA);
      assert.equal(second.stats().schema_version, 1);
      assert.equal(second.stats().source_count, 1);
    } finally {
      second.close();
    }
    assert.ok(existsSync(path));
  });

  it('is idempotent: the same source digest re-imported produces zero duplicates and zero churn', () => {
    const root = makeRoot('idempotent-');
    const index = KnowledgeIndex.open(root);
    try {
      const input = source('alpha', [slice('alpha', 's1', 'stable text'), slice('alpha', 's2', 'second stable text')]);
      const first = index.upsertSource(input);
      assert.equal(first.inserted, 2);
      assert.equal(first.source_replaced, false);

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const again = index.upsertSource(input);
        assert.equal(again.inserted, 0, `attempt ${attempt} must insert nothing`);
        assert.equal(again.replaced, 0);
        assert.equal(again.deleted, 0);
        assert.equal(again.unchanged, 2);
        assert.equal(again.source_replaced, false);
      }
      assert.equal(index.stats().slice_count, 2);
      assert.equal(index.stats().fts_row_count, 2);
      assert.deepEqual(index.listSources().map((item) => item.source_key), ['alpha']);
      const row = index.getSlice('alpha', 's1');
      assert.equal(row?.slice_digest, knowledgeSliceDigest(input.slices[0]!));
    } finally {
      index.close();
    }
  });

  it('updates only the slices whose content changed (incremental update)', () => {
    const root = makeRoot('incremental-');
    const index = KnowledgeIndex.open(root);
    try {
      const before = source('alpha', [
        slice('alpha', 's1', 'unchanged slice'),
        slice('alpha', 's2', 'will change'),
        slice('alpha', 's3', 'also unchanged'),
      ]);
      index.upsertSource(before);
      // Snapshot the rows before the incremental update so identity can be
      // proven deterministically, without relying on wall-clock separation.
      const s1Before = index.getSlice('alpha', 's1');
      const s2Before = index.getSlice('alpha', 's2');

      const after = source('alpha', [
        slice('alpha', 's1', 'unchanged slice'),
        slice('alpha', 's2', 'changed slice body'),
        slice('alpha', 's3', 'also unchanged'),
      ]);
      const report = index.upsertSource(after);
      assert.equal(report.inserted, 0);
      assert.equal(report.replaced, 1);
      assert.equal(report.unchanged, 2);
      assert.equal(report.deleted, 0);
      assert.equal(index.stats().slice_count, 3);

      const changed = index.getSlice('alpha', 's2');
      assert.equal(changed?.text, 'changed slice body');
      assert.equal(changed?.slice_digest, knowledgeSliceDigest(after.slices[1]!));
      // A replaced slice keeps its original inserted_at (same row, updated in place).
      assert.equal(changed?.inserted_at, s2Before?.inserted_at);
      // updated_at is monotonic and never precedes inserted_at; equality within
      // the same millisecond is allowed, so only the ordering is asserted here.
      assert.ok(
        changed !== null && changed.inserted_at !== undefined && changed.updated_at !== undefined,
        'changed slice must carry both timestamps',
      );
      assert.ok(changed.updated_at >= changed.inserted_at, 'updated_at must not precede inserted_at');

      // Unchanged slice rows are byte-identical: zero churn at the row level.
      const untouched = index.getSlice('alpha', 's1');
      assert.deepEqual(untouched, s1Before);
      assert.equal(untouched?.text, 'unchanged slice');
    } finally {
      index.close();
    }
  });

  it('replaces a source snapshot when its digest changes and removes deleted slices', () => {
    const root = makeRoot('replace-');
    const index = KnowledgeIndex.open(root);
    try {
      index.upsertSource(source('alpha', [slice('alpha', 's1', 'old text')], { sourceDigest: '1'.repeat(64) }));

      const next = source('alpha', [slice('alpha', 's1', 'replacement text'), slice('alpha', 's2', 'new slice')], { sourceDigest: '2'.repeat(64) });
      const report = index.upsertSource(next);
      assert.equal(report.source_replaced, true);
      assert.equal(report.deleted, 1);
      assert.equal(report.inserted, 2);
      assert.equal(index.stats().slice_count, 2);

      // Same digest again: no further churn.
      const again = index.upsertSource(next);
      assert.equal(again.source_replaced, false);
      assert.equal(again.inserted, 0);
      assert.equal(again.replaced, 0);
      assert.equal(again.unchanged, 2);
    } finally {
      index.close();
    }
  });

  it('removes a source and all of its slices transactionally', () => {
    const root = makeRoot('remove-');
    const index = KnowledgeIndex.open(root);
    try {
      index.upsertSource(source('alpha', [slice('alpha', 's1', 'alpha one')]));
      index.upsertSource(source('beta', [slice('beta', 's1', 'beta one'), slice('beta', 's2', 'beta two')]));
      assert.equal(index.stats().slice_count, 3);

      const result = index.removeSource('alpha');
      assert.equal(result.removed, true);
      assert.equal(result.deleted_slices, 1);
      assert.equal(index.stats().slice_count, 2);
      assert.equal(index.stats().fts_row_count, 2);
      assert.equal(index.getSlice('alpha', 's1'), null);
      assert.equal(index.search('alpha').length, 0);
      assert.notEqual(index.getSlice('beta', 's1'), null);

      // Removing an unknown source is a no-op, not an error.
      const missing = index.removeSource('alpha');
      assert.equal(missing.removed, false);
      assert.equal(missing.deleted_slices, 0);
    } finally {
      index.close();
    }
  });

  it('retrieves hits via FTS5 with rank, locator and provenance', () => {
    const root = makeRoot('fts-');
    const index = KnowledgeIndex.open(root);
    try {
      index.upsertSource(source('alpha', [
        slice('alpha', 's1', 'inventory reorder point safety stock'),
        slice('alpha', 's2', 'shipping carrier tracking numbers'),
        slice('alpha', 's3', 'supplier invoice payment terms'),
      ]));

      const hits = index.search('safety stock');
      assert.ok(hits.length >= 1);
      const hit = hits[0]!;
      assert.equal(hit.slice_id, 's1');
      assert.equal(hit.source_key, 'alpha');
      assert.equal(hit.source_ref, 'fixture://alpha/snapshot');
      assert.equal(hit.locator, 'fixture://alpha/snapshot#chunk-s1');
      assert.equal(hit.status, 'active');
      assert.equal(hit.source_digest, 'a'.repeat(64));
      assert.equal(typeof hit.rank, 'number');

      // Multi-term AND query excludes unrelated slices.
      const narrow = index.search('safety stock inventory');
      assert.ok(narrow.length >= 1);
      assert.ok(narrow.every((candidate) => candidate.slice_id === 's1'));
      assert.equal(index.search('carrier tracking').length, 1);
      assert.equal(index.search('zzz-no-match-token').length, 0);
    } finally {
      index.close();
    }
  });

  it('hides expired, superseded and revoked slices from search but keeps them retrievable', () => {
    const root = makeRoot('provenance-');
    const index = KnowledgeIndex.open(root);
    try {
      const expiredRef = 'fixture://alpha/snapshot';
      index.upsertSource(source('alpha', [
        slice('alpha', 'active-one', 'active slice body'),
        slice('alpha', 'expired-one', 'expired slice body', { validFrom: '2025-01-01T00:00:00.000Z', validTo: '2026-01-01T00:00:00.000Z' }),
        slice('alpha', 'revoked-one', 'revoked slice body', { status: 'revoked' }),
      ]));
      assert.equal(index.search('slice body').length, 1);
      assert.equal(index.search('slice body', { include_inactive: true }).length, 3);
      assert.equal(index.getSlice('alpha', 'expired-one')?.status, 'active');
      assert.equal(index.getSlice('alpha', 'expired-one')?.valid_to, '2026-01-01T00:00:00.000Z');

      // Not-yet-valid slices are also hidden until their valid_from.
      index.upsertSource(source('beta', [
        { ...slice('beta', 'future-one', 'future slice body'), valid_from: '2027-01-01T00:00:00.000Z' },
      ]));
      assert.equal(index.search('future', { now: NOW }).length, 0);
      assert.equal(index.search('future', { now: '2027-01-02T00:00:00.000Z' }).length, 1);
    } finally {
      index.close();
    }
  });

  it('disambiguates duplicate slice ids across sources via row locators and source keys', () => {
    const root = makeRoot('dup-');
    const index = KnowledgeIndex.open(root);
    try {
      index.upsertSource(source('alpha', [slice('alpha', 'shared', 'alpha wording')], { sourceRef: 'fixture://alpha/snapshot' }));
      index.upsertSource(source('beta', [slice('beta', 'shared', 'beta wording')], { sourceRef: 'fixture://beta/snapshot' }));

      assert.equal(index.stats().slice_count, 2);
      const alphaRow = index.getSlice('alpha', 'shared');
      const betaRow = index.getSlice('beta', 'shared');
      assert.notEqual(alphaRow, null);
      assert.notEqual(betaRow, null);
      assert.equal(alphaRow!.locator, 'fixture://alpha/snapshot#chunk-shared');
      assert.equal(betaRow!.locator, 'fixture://beta/snapshot#chunk-shared');
      assert.notEqual(alphaRow!.row_id, betaRow!.row_id);

      const hits = index.search('wording');
      assert.equal(hits.length, 2);
      assert.ok(hits.every((hit) => hit.locator.startsWith(hit.source_ref)));
    } finally {
      index.close();
    }
  });

  it('rebuilds deterministically from synthetic fixtures and restores a corrupted cache', () => {
    const root = makeRoot('rebuild-');
    const path = KnowledgeIndex.databasePath(root);
    const index = KnowledgeIndex.open(root);
    try {
      index.upsertSource(source('alpha', [slice('alpha', 's1', 'rebuildable text')]));
      index.close();

      // Corrupt the cache file behind the module's back.
      writeFileSync(path, Buffer.from('not a sqlite database at all'));

      assert.throws(
        () => KnowledgeIndex.open(root),
        (error: unknown) => error instanceof KnowledgeIndexError && error.code === 'INDEX_CORRUPT',
      );

      // Rebuild is the recovery path: replace the corrupt file with a fresh
      // cache and deterministically recreate every row from the fixtures.
      rmSync(path, { force: true });
      const fresh = KnowledgeIndex.open(root);
      try {
        const stats = fresh.rebuild([source('alpha', [slice('alpha', 's1', 'rebuildable text')])]);
        assert.equal(stats.slice_count, 1);
        assert.equal(stats.fts_row_count, 1);
        assert.notEqual(stats.rebuilt_at, null);
        assert.equal(fresh.getSlice('alpha', 's1')?.text, 'rebuildable text');
        assert.equal(fresh.search('rebuildable').length, 1);
        assert.equal(fresh.verifyIntegrity().ok, true);
      } finally {
        fresh.close();
      }
    } finally {
      try { index.close(); } catch { /* already closed */ }
    }
  });

  it('rebuild is deterministic: identical inputs produce identical rowids and digests', () => {
    const rootA = makeRoot('det-a-');
    const rootB = makeRoot('det-b-');
    const fixtures = [source('alpha', [slice('alpha', 's1', 'det text')]), source('beta', [slice('beta', 's1', 'det text')])];
    const a = KnowledgeIndex.open(rootA);
    const b = KnowledgeIndex.open(rootB);
    try {
      a.rebuild(fixtures);
      b.rebuild(fixtures);
      const rowA = a.getSlice('alpha', 's1');
      const rowB = b.getSlice('alpha', 's1');
      // Rowids and content digests are deterministic; wall-clock timestamps are not.
      assert.equal(rowA?.row_id, rowB?.row_id);
      assert.equal(rowA?.slice_digest, rowB?.slice_digest);
      assert.equal(rowA?.text, rowB?.text);
      assert.deepEqual(a.search('det text'), b.search('det text'));
    } finally {
      a.close();
      b.close();
    }
  });

  it('rejects invalid inputs, closed handles and unsupported schema versions', () => {
    const root = makeRoot('invalid-');
    const index = KnowledgeIndex.open(root);
    try {
      assert.throws(
        () => index.upsertSource(source('alpha', [{ ...slice('alpha', 's1', 'x'), locator: 'other://bad#loc' }])),
        (error: unknown) => error instanceof KnowledgeIndexError && error.code === 'INDEX_INVALID',
      );
      assert.throws(
        () => index.upsertSource(source('bad key!', [slice('bad key!', 's1', 'x')])),
        (error: unknown) => error instanceof KnowledgeIndexError && error.code === 'INDEX_INVALID',
      );
      assert.throws(
        () => index.upsertSource(source('alpha', [slice('alpha', 's1', 'x'), slice('alpha', 's1', 'dup')])),
        (error: unknown) => error instanceof KnowledgeIndexError && error.code === 'INDEX_INVALID',
      );
      assert.throws(() => index.search(''), (error: unknown) => error instanceof KnowledgeIndexError && error.code === 'INDEX_INVALID');
      index.close();
      assert.throws(() => index.upsertSource(source('alpha', [slice('alpha', 's1', 'x')])), (error: unknown) => error instanceof KnowledgeIndexError && error.code === 'INDEX_CLOSED');
    } finally {
      try { index.close(); } catch { /* already closed */ }
    }
  });

  it('enforces row and text budgets', () => {
    const root = makeRoot('budget-');
    const index = KnowledgeIndex.open(root);
    try {
      assert.throws(
        () => index.upsertSource(source('alpha', new Array(KNOWLEDGE_INDEX_BOUNDS.MAX_SLICES_PER_SOURCE + 1).fill(slice('alpha', 's1', 'x')))),
        (error: unknown) => error instanceof KnowledgeIndexError && error.code === 'INDEX_BUDGET_EXCEEDED',
      );
      assert.throws(
        () => index.upsertSource(source('alpha', [slice('alpha', 's1', 'x'.repeat(KNOWLEDGE_INDEX_BOUNDS.MAX_TEXT_CHARS + 1))])),
        (error: unknown) => error instanceof KnowledgeIndexError && error.code === 'INDEX_INVALID',
      );
      assert.equal(index.stats().slice_count, 0);
    } finally {
      index.close();
    }
  });

  it('never touches a real business database: fixtures stay synthetic and read-only', () => {
    const root = makeRoot('readonly-');
    // A synthetic source database used purely as an object the module must not
    // open or write. The module only ever receives validated slice inputs.
    const fixtureDb = join(root, 'fixture-source.db');
    const db = new DatabaseSync(fixtureDb);
    try {
      db.exec('CREATE TABLE business (id INTEGER PRIMARY KEY, note TEXT)');
      db.prepare('INSERT INTO business (note) VALUES (?)').run('synthetic fixture row');
    } finally {
      db.close();
    }
    const countRows = () => {
      const readOnly = new DatabaseSync(fixtureDb, { readOnly: true });
      try {
        return Number((readOnly.prepare('SELECT COUNT(*) AS n FROM business').get() as { n: number }).n);
      } finally {
        readOnly.close();
      }
    };
    assert.equal(countRows(), 1);

    const index = KnowledgeIndex.open(root);
    try {
      index.upsertSource(source('alpha', [slice('alpha', 's1', 'synthetic slice body')]));
      assert.equal(countRows(), 1);
      assert.equal(index.search('synthetic').length, 1);
    } finally {
      index.close();
    }
  });

  it('indexes and searches Chinese contiguous business phrases and mixed CJK/ASCII text symmetrically', () => {
    const root = makeRoot('cjk-fts-');
    const index = KnowledgeIndex.open(root);
    try {
      index.upsertSource(source('biz', [
        slice('biz', 's1', '本规则说明供应商发货与售后处理流程，包含运费结算SKU-1002规则'),
        slice('biz', 's2', '月度毛利报表汇总广告投放与库存周转指标'),
      ]));

      assert.equal(index.search('供应商').length, 1);
      assert.equal(index.search('供应商')[0]?.slice_id, 's1');
      assert.equal(index.search('发货')[0]?.slice_id, 's1');
      assert.equal(index.search('售后')[0]?.slice_id, 's1');
      assert.equal(index.search('发货与售后处理')[0]?.slice_id, 's1');
      assert.equal(index.search('运费 SKU-1002')[0]?.slice_id, 's1');
      assert.equal(index.search('毛利报表 广告')[0]?.slice_id, 's2');
      // Single-character CJK unigram fallback on a 1-char CJK run and non-matching CJK queries.
      index.upsertSource(source('single', [slice('single', 'c1', 'SKU 仓 101')]));
      assert.equal(index.search('仓')[0]?.slice_id, 'c1');
      assert.equal(index.search('量子引力超对称方程').length, 0);
    } finally {
      index.close();
    }
  });

  it('replaces FTS rows cleanly on incremental slice updates without leaving stale search matches', () => {
    const root = makeRoot('fts-replace-');
    const index = KnowledgeIndex.open(root);
    try {
      index.upsertSource(source('alpha', [
        slice('alpha', 's1', '旧版供应商发货说明'),
        slice('alpha', 's2', '保留库存规则'),
      ]));
      assert.equal(index.search('旧版供应商').length, 1);

      const report = index.upsertSource(source('alpha', [
        slice('alpha', 's1', '新版售后退款规范'),
        slice('alpha', 's2', '保留库存规则'),
      ]));
      assert.equal(report.replaced, 1);
      assert.equal(report.unchanged, 1);
      assert.equal(index.stats().slice_count, 2);
      assert.equal(index.stats().fts_row_count, 2);
      assert.equal(index.search('旧版供应商').length, 0, 'replaced slice must not leave stale FTS tokens');
      assert.equal(index.search('售后退款')[0]?.slice_id, 's1');
    } finally {
      index.close();
    }
  });

  it('rebuilds the legacy single-column FTS cache and facets without changing source slice rows or digests', () => {
    const root = makeRoot('fts-upgrade-');
    const first = KnowledgeIndex.open(root);
    first.upsertSource(source('biz', [slice('biz', 's1', 'title=供应商规则\\ncategory=shipping\\nplatform=storefront\\nregion=north\\nsku_model=SKU-77\\nrelated_ids=card-1,card-2\\nbody=发货与售后时效', {
      fields: { title: '供应商规则', category: 'shipping', platform: 'storefront', region: 'north', sku_model: 'SKU-77', related_ids: 'card-1,card-2' },
    })]));
    const beforeSlice = first.getSlice('biz', 's1');
    const beforeSource = first.listSources();
    first.close();

    // Restore the prior schema_version=1 single-column FTS shape and drop derived facets.
    const rawDb = new DatabaseSync(KnowledgeIndex.databasePath(root));
    try {
      rawDb.exec(`
        DROP TABLE slices_fts;
        DROP TABLE slice_facets;
        CREATE VIRTUAL TABLE slices_fts USING fts5(slice_text, row_id UNINDEXED, source_key UNINDEXED, tokenize = 'porter unicode61');
        INSERT INTO slices_fts (row_id, source_key, slice_text) SELECT row_id, source_key, text FROM slices;
        DELETE FROM meta WHERE key = 'fts_tokenizer_version';
      `);
    } finally {
      rawDb.close();
    }

    const reopened = KnowledgeIndex.open(root);
    try {
      assert.deepEqual(reopened.getSlice('biz', 's1'), beforeSlice, 'source slice row, fields, timestamps and digest must remain unchanged');
      assert.deepEqual(reopened.listSources(), beforeSource, 'source snapshot metadata must remain unchanged');
      assert.equal(reopened.search('供应商')[0]?.slice_id, 's1');
      assert.equal(reopened.search('发货')[0]?.slice_id, 's1');
      assert.equal(reopened.search('SKU-77', { facets: { category: 'shipping', platform: 'storefront', region: 'north' } })[0]?.slice_id, 's1');
      assert.equal(reopened.countFacets({ facets: { related_ids: 'card-2', status: 'active', as_of: NOW } }), 1);
      assert.equal(reopened.stats().fts_row_count, 1);
    } finally {
      reopened.close();
    }
  });

  it('normalizes timezone variants and fractional precision before temporal filtering', () => {
    const root = makeRoot('time-normalize-');
    const index = KnowledgeIndex.open(root);
    try {
      index.upsertSource(source('time', [
        slice('time', 'same-instant', 'anchor phrase', {
          validFrom: '2026-12-13T08:00:00+08:00',
          validTo: '2026-12-14T00:00:00Z',
        }),
      ]));
      assert.equal(index.getSlice('time', 'same-instant')?.valid_from, '2026-12-13T00:00:00.000Z');
      assert.equal(index.search('anchor', { facets: { as_of: '2026-12-13T00:00:00Z' } }).length, 1);
      assert.equal(index.search('anchor', { facets: { as_of: '2026-12-14T00:00:00.000Z' } }).length, 0);
    } finally {
      index.close();
    }
  });

  it('updates status and validity metadata even when the source slice digest is unchanged', () => {
    const root = makeRoot('metadata-update-');
    const index = KnowledgeIndex.open(root);
    try {
      const original = slice('time', 'card', 'stable digest body');
      index.upsertSource(source('time', [original]));
      const digest = index.getSlice('time', 'card')?.slice_digest;
      const update = index.upsertSource(source('time', [
        { ...original, status: 'revoked', valid_from: '2026-12-14T00:00:00Z' },
      ]));
      assert.equal(update.replaced, 1);
      assert.equal(update.unchanged, 0);
      assert.equal(index.getSlice('time', 'card')?.slice_digest, digest);
      assert.equal(index.getSlice('time', 'card')?.status, 'revoked');
      assert.equal(index.getSlice('time', 'card')?.valid_from, '2026-12-14T00:00:00.000Z');
      assert.equal(index.search('stable digest', { facets: { as_of: NOW } }).length, 0);
    } finally {
      index.close();
    }
  });

  it('repairs a partial legacy facet projection table without changing source rows', () => {
    const root = makeRoot('facet-repair-');
    const first = KnowledgeIndex.open(root);
    first.upsertSource(source('biz', [slice('biz', 's1', 'title=Repairable\ncategory=shipping\nplatform=web')]));
    const before = first.getSlice('biz', 's1');
    first.close();
    const rawDb = new DatabaseSync(KnowledgeIndex.databasePath(root));
    try {
      rawDb.exec(`
        DROP TABLE slice_facets;
        CREATE TABLE slice_facets (row_id INTEGER PRIMARY KEY, category TEXT NOT NULL DEFAULT '');
        INSERT INTO slice_facets (row_id, category) SELECT row_id, 'stale' FROM slices;
      `);
    } finally {
      rawDb.close();
    }
    const reopened = KnowledgeIndex.open(root);
    try {
      assert.deepEqual(reopened.getSlice('biz', 's1'), before);
      assert.equal(reopened.search('Repairable', { facets: { category: 'shipping' } })[0]?.slice_id, 's1');
    } finally {
      reopened.close();
    }
  });

  it('weights title, exact and metadata columns above body and reports exact filtered counts', () => {
    const root = makeRoot('bm25f-facets-');
    const index = KnowledgeIndex.open(root);
    try {
      index.upsertSource(source('biz', [
        slice('biz', 'title-hit', 'neutral body content', { fields: { title: 'alpha beacon' } }),
        slice('biz', 'exact-hit', 'neutral exact body', { fields: { sku_model: 'SKU-77' } }),
        slice('biz', 'meta-hit', 'neutral metadata body', { fields: { category: 'catalog', platform: 'marketplace', region: 'north' } }),
        slice('biz', 'body-hit', 'alpha beacon only in body', { fields: { category: 'catalog', platform: 'marketplace', region: 'north' } }),
        slice('biz', 'other-category', 'alpha beacon SKU-77 north only in body', { fields: { category: 'operations', platform: 'marketplace', region: 'north' } }),
        slice('biz', 'soft-alpha', 'garnet only'),
        slice('biz', 'soft-beta', 'quartz only'),
        slice('biz', 'soft-both', 'garnet and quartz'),
        slice('biz', 'soft-east', 'garnet with east', { fields: { category: 'catalog', platform: 'storefront', region: 'east' } }),
      ]));

      const titleRanks = index.search('alpha beacon', { include_inactive: true });
      assert.equal(titleRanks[0]?.slice_id, 'title-hit', 'title column weight 8 should outrank body-only text');
      const exactRanks = index.search('SKU-77', { include_inactive: true });
      assert.equal(exactRanks[0]?.slice_id, 'exact-hit', 'exact column weight 6 should outrank body-only text');
      const metaRanks = index.search('north', { include_inactive: true });
      assert.equal(metaRanks[0]?.slice_id, 'meta-hit', 'meta column weight 4 should outrank body-only text');

      const exactFacetHits = index.search('alpha beacon', { limit: 1, facets: { category: 'catalog', platform: 'marketplace', region: 'north' } });
      assert.equal(exactFacetHits.length, 1);
      assert.equal(exactFacetHits[0]?.slice_id, 'body-hit');
      assert.equal(index.count('alpha beacon', { facets: { category: 'catalog', platform: 'marketplace', region: 'north' } }), 1);
      assert.equal(index.countFacets({ facets: { category: 'catalog', platform: 'marketplace', region: 'north', status: 'active', as_of: NOW } }), 2);
      assert.equal(index.countFacets({ facets: { category: 'catalog', status: 'active', as_of: NOW } }), 3);
      assert.equal(index.countFacets({ facets: { status: 'revoked', as_of: NOW } }), 0);

      const softHits = index.search('garnet quartz', { include_inactive: true });
      assert.deepEqual(softHits.map((hit) => hit.slice_id).sort(), ['soft-alpha', 'soft-beta', 'soft-both', 'soft-east']);
      assert.equal(softHits.find((hit) => hit.slice_id === 'soft-both')?.match_mode, 'strict_and');
      assert.ok(softHits.filter((hit) => hit.slice_id !== 'soft-both').every((hit) => hit.match_mode === 'soft_or'));
      assert.equal(index.count('garnet quartz', { include_inactive: true }), 4);
      assert.equal(index.search('garnet quartz', { facets: { region: 'east' } })[0]?.slice_id, 'soft-east');
      assert.equal(index.search('garnet quartz', { facets: { region: 'west' } }).length, 0);
    } finally {
      index.close();
    }
  });
});
