import type { KnowledgeFacetFilters, KnowledgeMetadataRecord } from './knowledge-index.ts';

export const KNOWLEDGE_MAP_SCHEMA = 'ano.knowledge-map/1' as const;
export const COVERAGE_RECEIPT_SCHEMA = 'ano.coverage-receipt/1' as const;
export const KNOWLEDGE_MAP_MAX_BUCKETS = 32;

export type KnowledgeMapDimension = 'category' | 'platform' | 'region' | 'prefix_cluster';

export interface KnowledgeMapBucket {
  readonly key: string;
  readonly count: number;
  readonly first_seen: string | null;
  readonly last_seen: string | null;
  readonly locator_start: string;
  readonly locator_end: string;
}

export interface KnowledgeMapDimensionProjection {
  readonly dimension: KnowledgeMapDimension;
  readonly total_buckets: number;
  readonly buckets: readonly KnowledgeMapBucket[];
  readonly omitted_bucket_count: number;
}

export interface TaxonomyMap {
  readonly schema: typeof KNOWLEDGE_MAP_SCHEMA;
  readonly total: number;
  readonly dimensions: readonly KnowledgeMapDimensionProjection[];
}

export interface OmittedKnowledgeBucket {
  readonly dimension: KnowledgeMapDimension;
  readonly key: string;
  readonly matched_count: number;
}

export interface CoverageReceipt {
  readonly schema: typeof COVERAGE_RECEIPT_SCHEMA;
  readonly matched_total: number;
  readonly returned: number;
  readonly complete: boolean;
  readonly omitted_buckets: readonly OmittedKnowledgeBucket[];
  readonly disambiguation_dimensions: readonly KnowledgeMapDimension[];
}

export interface KnowledgeReceiptInput {
  readonly matched_total: number;
  readonly returned: number;
  readonly matched: readonly KnowledgeMetadataRecord[];
  readonly returned_hits: readonly KnowledgeMetadataRecord[];
  readonly top_k: number;
  readonly facets?: KnowledgeFacetFilters;
}

function dimensionKey(row: KnowledgeMetadataRecord, dimension: KnowledgeMapDimension): string {
  if (dimension === 'prefix_cluster') {
    const title = row.title.trim();
    if (title.length === 0) return '(untitled)';
    return [...title].slice(0, 2).join('').toLocaleLowerCase();
  }
  const value = row[dimension];
  return value.trim().length === 0 ? '(unspecified)' : value.trim();
}

function summarizeBucket(key: string, rows: readonly KnowledgeMetadataRecord[]): KnowledgeMapBucket {
  const times = rows.map((row) => row.valid_from).filter((value) => Number.isFinite(Date.parse(value))).sort();
  const locators = rows.map((row) => row.locator).sort();
  return {
    key,
    count: rows.length,
    first_seen: times[0] ?? null,
    last_seen: times[times.length - 1] ?? null,
    locator_start: locators[0] ?? '',
    locator_end: locators[locators.length - 1] ?? '',
  };
}

/** Builds a bounded taxonomy projection using metadata only; no slice body is accepted. */
export function buildTaxonomyMap(
  metadata: readonly KnowledgeMetadataRecord[],
  options: { readonly max_buckets?: number } = {},
): TaxonomyMap {
  const cap = Math.max(1, Math.min(options.max_buckets ?? KNOWLEDGE_MAP_MAX_BUCKETS, KNOWLEDGE_MAP_MAX_BUCKETS));
  const dimensions: KnowledgeMapDimension[] = ['category', 'platform', 'region', 'prefix_cluster'];
  return {
    schema: KNOWLEDGE_MAP_SCHEMA,
    total: metadata.length,
    dimensions: dimensions.map((dimension) => {
      const groups = new Map<string, KnowledgeMetadataRecord[]>();
      for (const row of metadata) {
        const key = dimensionKey(row, dimension);
        const group = groups.get(key) ?? [];
        group.push(row);
        groups.set(key, group);
      }
      const all = [...groups.entries()]
        .map(([key, rows]) => summarizeBucket(key, rows))
        .sort((left, right) => right.count - left.count || left.key.localeCompare(right.key));
      return {
        dimension,
        total_buckets: all.length,
        buckets: all.slice(0, cap),
        omitted_bucket_count: Math.max(0, all.length - cap),
      };
    }),
  };
}

/** Creates an exact result-completeness receipt and identifies buckets hidden by top-k. */
export function buildCoverageReceipt(input: KnowledgeReceiptInput): CoverageReceipt {
  const complete = input.matched_total <= input.returned
    && input.matched_total === input.matched.length
    && input.returned === input.returned_hits.length
    && input.matched_total <= input.top_k;
  const dimensions: KnowledgeMapDimension[] = ['category', 'platform', 'region', 'prefix_cluster'];
  const omitted: OmittedKnowledgeBucket[] = [];
  const distinguishing: Array<{ dimension: KnowledgeMapDimension; count: number }> = [];

  for (const dimension of dimensions) {
    const totals = new Map<string, number>();
    const returned = new Map<string, number>();
    for (const row of input.matched) {
      const key = dimensionKey(row, dimension);
      totals.set(key, (totals.get(key) ?? 0) + 1);
    }
    for (const row of input.returned_hits) {
      const key = dimensionKey(row, dimension);
      returned.set(key, (returned.get(key) ?? 0) + 1);
    }
    let distinctOmitted = 0;
    for (const [key, matchedCount] of totals) {
      const omittedCount = matchedCount - (returned.get(key) ?? 0);
      if (omittedCount > 0) {
        omitted.push({ dimension, key, matched_count: omittedCount });
        distinctOmitted += 1;
      }
    }
    if (distinctOmitted > 0) distinguishing.push({ dimension, count: distinctOmitted });
  }

  const facets = input.facets ?? {};
  const disambiguationDimensions = distinguishing
    .filter(({ dimension }) => {
      if (dimension === 'prefix_cluster') return true;
      return facets[dimension] === undefined;
    })
    .sort((left, right) => right.count - left.count || left.dimension.localeCompare(right.dimension))
    .map(({ dimension }) => dimension);

  return {
    schema: COVERAGE_RECEIPT_SCHEMA,
    matched_total: input.matched_total,
    returned: input.returned,
    complete,
    omitted_buckets: omitted.sort((left, right) => left.dimension.localeCompare(right.dimension) || left.key.localeCompare(right.key)),
    disambiguation_dimensions: disambiguationDimensions,
  };
}
