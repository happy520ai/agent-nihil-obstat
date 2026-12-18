import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCoverageReceipt, buildTaxonomyMap } from '../../src/memory/knowledge-map.ts';
import { KnowledgeIndex, type KnowledgeMetadataRecord, type KnowledgeSourceInput } from '../../src/memory/knowledge-index.ts';

const roots: string[] = [];
const NOW = '2026-12-17T00:00:00.000Z';

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function root(): string {
  const value = mkdtempSync(join(tmpdir(), 'ano-map-'));
  roots.push(value);
  return value;
}

function source(rows: readonly { id: string; text: string; title: string; category: string; platform: string; region: string; locator: string }[]): KnowledgeSourceInput {
  const sourceRef = 'fixture://taxonomy/snapshot';
  return {
    source_key: 'taxonomy',
    source_ref: sourceRef,
    source_digest: 'a'.repeat(64),
    captured_at: NOW,
    slices: rows.map((row) => ({
      slice_id: row.id,
      source_ref: sourceRef,
      source_digest: 'a'.repeat(64),
      text: row.text,
      locator: row.locator,
      captured_at: NOW,
      valid_from: NOW,
      valid_to: null,
      status: 'active',
      fields: { title: row.title, category: row.category, platform: row.platform, region: row.region },
    })),
  };
}

function metadata(index: KnowledgeIndex): KnowledgeMetadataRecord[] {
  return index.listMetadata();
}

describe('T278 knowledge taxonomy map and coverage receipt', () => {
  it('projects exact dimension counts, time spans and locator ranges without slice bodies', () => {
    const index = KnowledgeIndex.open(root());
    try {
      index.upsertSource(source([
        { id: '1', text: 'PRIVATE BODY ONE', title: 'Alpha title', category: 'catalog', platform: 'web', region: 'north', locator: 'fixture://taxonomy/snapshot#1' },
        { id: '2', text: 'PRIVATE BODY TWO', title: 'Alpha detail', category: 'catalog', platform: 'web', region: 'south', locator: 'fixture://taxonomy/snapshot#2' },
        { id: '3', text: 'PRIVATE BODY THREE', title: 'Beta title', category: 'operations', platform: 'store', region: 'north', locator: 'fixture://taxonomy/snapshot#3' },
      ]));
      const map = buildTaxonomyMap(metadata(index));
      assert.equal(map.total, 3);
      assert.deepEqual(map.dimensions.find((item) => item.dimension === 'category')?.buckets.map((bucket) => [bucket.key, bucket.count]), [['catalog', 2], ['operations', 1]]);
      assert.deepEqual(map.dimensions.find((item) => item.dimension === 'platform')?.buckets.map((bucket) => [bucket.key, bucket.count]), [['web', 2], ['store', 1]]);
      assert.equal(map.dimensions.find((item) => item.dimension === 'region')?.buckets.reduce((sum, bucket) => sum + bucket.count, 0), 3);
      const catalog = map.dimensions.find((item) => item.dimension === 'category')?.buckets[0];
      assert.equal(catalog?.first_seen, NOW);
      assert.equal(catalog?.locator_start, 'fixture://taxonomy/snapshot#1');
      assert.equal(catalog?.locator_end, 'fixture://taxonomy/snapshot#2');
      const json = JSON.stringify(map);
      assert.ok(!json.includes('PRIVATE BODY'), 'taxonomy output must not include slice body text');
      assert.ok(Buffer.byteLength(json) < 16_384);
    } finally {
      index.close();
    }
  });

  it('returns exact omitted bucket counts when matched results exceed top-k', () => {
    const index = KnowledgeIndex.open(root());
    try {
      index.upsertSource(source([
        { id: '1', text: 'needle common', title: 'Alpha one', category: 'a', platform: 'web', region: 'north', locator: 'fixture://taxonomy/snapshot#1' },
        { id: '2', text: 'needle common', title: 'Beta two', category: 'b', platform: 'web', region: 'south', locator: 'fixture://taxonomy/snapshot#2' },
        { id: '3', text: 'needle common', title: 'Gamma three', category: 'c', platform: 'store', region: 'east', locator: 'fixture://taxonomy/snapshot#3' },
        { id: '4', text: 'needle common', title: 'Delta four', category: 'a', platform: 'store', region: 'west', locator: 'fixture://taxonomy/snapshot#4' },
      ]));
      const all = metadata(index);
      const result = index.searchMetadata('needle', { limit: 2 });
      assert.equal(result.matched_total, 4);
      assert.equal(result.matched.length, result.matched_total);
      assert.deepEqual(result.hits, result.matched.slice(0, 2));
      assert.ok(!Object.hasOwn(result.matched[0]!, 'text'), 'metadata projection must not include slice body text');
      const receipt = buildCoverageReceipt({
        matched_total: result.matched_total,
        returned: result.hits.length,
        matched: result.matched,
        returned_hits: result.hits,
        top_k: 2,
      });
      assert.equal(receipt.complete, false);
      assert.equal(receipt.matched_total, 4);
      assert.equal(receipt.returned, 2);
      const categoryTotals = new Map<string, number>();
      const categoryReturned = new Map<string, number>();
      for (const row of all) categoryTotals.set(row.category, (categoryTotals.get(row.category) ?? 0) + 1);
      for (const row of result.hits) categoryReturned.set(row.category, (categoryReturned.get(row.category) ?? 0) + 1);
      const expectedOmissions = [...categoryTotals].flatMap(([key, count]) => {
        const omittedCount = count - (categoryReturned.get(key) ?? 0);
        return omittedCount > 0 ? [{ key, count: omittedCount }] : [];
      }).sort((left, right) => left.key.localeCompare(right.key)).map(({ key, count }) => [key, count]);
      assert.deepEqual(
        receipt.omitted_buckets.filter((item) => item.dimension === 'category').map((item) => [item.key, item.matched_count]),
        expectedOmissions,
      );
      assert.ok(receipt.omitted_buckets.some((item) => item.dimension === 'region' && item.matched_count > 0));
    } finally {
      index.close();
    }
  });

  it('bounds bucket growth and emits a complete receipt when the full result set fits', () => {
    const records: KnowledgeMetadataRecord[] = Array.from({ length: 80 }, (_, i) => ({
      row_id: i + 1,
      source_key: 'fixture',
      slice_id: String(i + 1),
      source_ref: 'fixture://metadata',
      locator: `fixture://metadata#${String(i).padStart(3, '0')}`,
      status: 'active',
      valid_from: NOW,
      valid_to: null,
      captured_at: NOW,
      title: `Title ${i}`,
      category: `category-${i}`,
      platform: `platform-${i}`,
      region: `region-${i}`,
      sku_model: '',
      related_ids: [],
    }));
    const map = buildTaxonomyMap(records);
    assert.ok(map.dimensions.every((dimension) => dimension.buckets.length <= 32));
    const highCardinalityDimensions = map.dimensions.filter((dimension) => dimension.dimension !== 'prefix_cluster');
    assert.ok(highCardinalityDimensions.every((dimension) => dimension.omitted_bucket_count >= 48));
    assert.equal(map.dimensions.find((dimension) => dimension.dimension === 'prefix_cluster')?.omitted_bucket_count, 0);
    const receipt = buildCoverageReceipt({ matched_total: 2, returned: 2, matched: records.slice(0, 2), returned_hits: records.slice(0, 2), top_k: 10 });
    assert.equal(receipt.complete, true);
    assert.deepEqual(receipt.omitted_buckets, []);
  });
});
