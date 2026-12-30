import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeIndex } from '../../src/memory/knowledge-index.ts';
import { bilingualLexicalTerms } from '../../src/memory/tokenizer.ts';
import { AUTHORIZED_SQLITE_SOURCE_POLICIES, sqliteSourceRef } from '../../src/capabilities/sqlite-source-attestation.ts';
import { recall } from '../../src/surface/service.ts';

/**
 * T-271 recall acceptance over the local derived knowledge index.
 *
 * Read-only: opens .ano/cache/knowledge.db via the product's own read paths
 * (KnowledgeIndex.open + the surface `recall(capability_hybrid: true)` entry
 * from src/surface/service.ts). Nothing is written, nothing is fetched, no
 * network is used.
 *
 * SAFETY: output is counts, booleans, signal kinds and termination reasons
 * only. It never prints slice text, source paths, source keys, digests or
 * business identifiers. Queries are generic domain vocabulary chosen in
 * memory; they are a sample, not an exhaustive sweep of the corpus.
 *
 * Exit code: 0 when every query passes the acceptance checks below, 1 when
 * any check fails (details are printed as anonymous statistics only).
 *
 * Run: node scripts/bench-timing/recall-acceptance.ts [project-root]
 */

const scriptDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = process.argv[2] ?? join(scriptDir, '..', '..');

/** Generic vocabulary only; safe to print. */
const QUERIES = ['supplier', 'order', 'product', 'inventory', 'customer', 'price'] as const;

/** Locator remainder segment that names a project-relative source file. */
const FILE_RE = /^[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)+\/?$/u;

/** True when a locator's first `#`-segment after the source ref is a path-like file segment. */
function locatorCarriesFile(locator: string, sourceRef: string): boolean {
  const bound = Math.min(sourceRef.length, locator.length);
  let index = 0;
  while (index < bound && locator[index] === sourceRef[index]) index += 1;
  if (index < sourceRef.length) return false;
  for (const segment of locator.slice(index).split('#')) {
    if (segment.length === 0) continue;
    const relative = segment.replace(/^\/+/, '');
    if (FILE_RE.test(relative)) return true;
  }
  return false;
}

const TERMINATION_REASONS = [
  'none',
  'rounds_cap',
  'no_new_candidates',
  'no_new_terms',
  'candidate_budget',
  'token_budget',
] as const;

function safeSourceScheme(sourceRef: string): string {
  const match = /^([a-z]+):\/\//.exec(sourceRef);
  return match?.[1] ?? 'unknown';
}

function provenanceComplete(hits: ReadonlyArray<{ source_ref: string; locator: string; slice_id: string; source_digest: string }>): boolean {
  return hits.length > 0 && hits.every(
    (h) => h.source_ref.length > 0 && h.locator.length > 0 && h.slice_id.length > 0 && /^[a-f0-9]{64}$/u.test(h.source_digest),
  );
}

/** Query tokens used for the query-relevance check (bilingual ASCII + CJK). */
function queryTokens(query: string): string[] {
  const tokens: string[] = [];
  for (const token of bilingualLexicalTerms(query)) {
    if (token.length === 0 || token.length > 64) continue;
    tokens.push(token);
  }
  return tokens;
}

/**
 * A citation must be derived from the query: at least one bilingual query token
 * occurs in the citation's lexical terms. This rejects unrelated corpus slices
 * that happen to be reachable through the structure lane.
 */
function citationQueryRelevant(citation: { text: string }, query: string): boolean {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return false;
  const haystack = citation.text.toLowerCase();
  return tokens.some(token => haystack.includes(token));
}

/** Per-source safe profile via a separate read-only connection: scheme + counts only. */
function sourceProfile(databasePath: string): Array<{ scheme: string; slice_count: number; status: string }> {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const rows = db.prepare(
      'SELECT source_ref, slice_count, status FROM sources ORDER BY source_key',
    ).all() as Array<{ source_ref: string; slice_count: number; status: string }>;
    return rows.map((row) => ({
      scheme: safeSourceScheme(row.source_ref),
      slice_count: row.slice_count,
      status: row.status,
    }));
  } finally {
    db.close();
  }
}

/** Locator-shape profile via a separate read-only connection: counts only, no locator values. */
function locatorShapeProfile(databasePath: string): {
  total: number;
  with_file_segment: number;
  distinct_source_refs: number;
} {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const rows = db.prepare(
      'SELECT source_ref, locator FROM slices',
    ).all() as Array<{ source_ref: string; locator: string }>;
    let withFileSegment = 0;
    for (const row of rows) {
      if (locatorCarriesFile(row.locator, row.source_ref)) withFileSegment += 1;
    }
    return {
      total: rows.length,
      with_file_segment: withFileSegment,
      distinct_source_refs: new Set(rows.map((row) => row.source_ref)).size,
    };
  } finally {
    db.close();
  }
}

function terminationReason(value: unknown): string {
  return typeof value === 'string' && (TERMINATION_REASONS as readonly string[]).includes(value) ? value : 'unknown';
}

interface DirectQueryResult {
  readonly direct_hits: number;
  readonly query_token_match_hits: number;
  readonly query_token_match_rate: number | null;
  readonly query_token_coverage: number | null;
  readonly first_query_token_match_rank: number | null;
  readonly top_hit_query_token_match: boolean | null;
  readonly direct_provenance_complete: boolean;
  readonly distinct_locators: number;
}

interface QueryResult {
  readonly direct_hits: number;
  readonly direct_provenance_complete: boolean;
  readonly citations: number;
  readonly citation_provenance_complete: boolean;
  readonly citations_query_relevant: boolean;
  readonly judge_state_counts: Record<string, number>;
  readonly judge_signal_kinds: Record<string, number>;
  readonly abstain_count: number;
  readonly rounds: number;
  readonly effective_rounds: number;
  readonly expansion_termination: string;
  readonly budget_exhausted: { readonly candidates: boolean; readonly token: boolean; readonly time: boolean };
  readonly index_stats: { readonly source_count: number; readonly slice_count: number };
  readonly failures: readonly string[];
}

async function main(): Promise<boolean> {
  const databasePath = KnowledgeIndex.databasePath(projectRoot);
  const index = KnowledgeIndex.open(projectRoot);

  // --- Index coverage profile (safe: counts + scheme only, no paths) ---
  const stats = index.stats();
  const locatorShapes = locatorShapeProfile(databasePath);
  const locatorFileSlices = locatorShapes.with_file_segment > 0;
  const authorizedSourceRefs = new Set(AUTHORIZED_SQLITE_SOURCE_POLICIES.map(policy => sqliteSourceRef(policy.databasePath)));
  const authorizedExternal = index.listSources().some(source => authorizedSourceRefs.has(source.source_ref));
  console.log(JSON.stringify({
    section: 'index-coverage',
    database: 'project-local .ano/cache/knowledge.db (derived cache; not the external source)',
    schema_version: stats.schema_version,
    source_count: stats.source_count,
    slice_count: stats.slice_count,
    fts_row_count: stats.fts_row_count,
    storage_bytes: stats.storage_bytes,
    sources_by_scheme: sourceProfile(databasePath),
    locator_shapes: {
      total: locatorShapes.total,
      with_file_segment: locatorShapes.with_file_segment,
      without_file_segment: locatorShapes.total - locatorShapes.with_file_segment,
      distinct_source_refs: locatorShapes.distinct_source_refs,
    },
    authorized_external_source: authorizedExternal,
    coverage_note: 'single external sqlite:// source; slices ingested read-only from an authorized snapshot; query set is a small generic-domain sample, not an exhaustive corpus sweep',
    locator_file_segment_note: locatorFileSlices
      ? 'at least one locator carries a project-relative file segment; sqlite:// provenance can bind to a project file'
      : 'no locator carries a project-relative file segment; sqlite:// provenance stays unbound and the evidence judge abstains honestly',
  }, null, 2));

  const results: Record<string, QueryResult> = {};
  const aggregateFailures: string[] = [];

  // --- Direct FTS5 retrieval: hit counts + provenance completeness ---
  const direct: Record<string, DirectQueryResult> = {};
  for (const query of QUERIES) {
    const hits = index.search(query, { limit: 25 });
    const tokens = queryTokens(query);
    const hitTokenMatches = hits.map((hit) => {
      const hitTokens = new Set(queryTokens(hit.text));
      return tokens.filter((token) => hitTokens.has(token)).length;
    });
    const relevantHits = hitTokenMatches.filter((count) => count > 0).length;
    const firstRelevantIndex = hitTokenMatches.findIndex(count => count > 0);
    const matchedQueryTokens = new Set<string>();
    for (const hit of hits) {
      const hitTokens = new Set(queryTokens(hit.text));
      for (const token of tokens) if (hitTokens.has(token)) matchedQueryTokens.add(token);
    }
    direct[query] = {
      direct_hits: hits.length,
      query_token_match_hits: relevantHits,
      query_token_match_rate: hits.length === 0 ? null : Number((relevantHits / hits.length).toFixed(3)),
      query_token_coverage: tokens.length === 0 ? null : Number((matchedQueryTokens.size / tokens.length).toFixed(3)),
      first_query_token_match_rank: firstRelevantIndex < 0 ? null : firstRelevantIndex + 1,
      top_hit_query_token_match: hitTokenMatches.length === 0 ? null : hitTokenMatches[0]! > 0,
      direct_provenance_complete: provenanceComplete(hits),
      distinct_locators: new Set(hits.map((h) => h.locator)).size,
    };
    if (hits.length === 0) aggregateFailures.push(`direct-fts5: no hits for query ${query}`);
    if (hits.length > 0 && provenanceComplete(hits) === false) {
      aggregateFailures.push(`direct-fts5: incomplete provenance for query ${query}`);
    }
  }
  console.log(JSON.stringify({ section: 'direct-fts5', results: direct }, null, 2));

  // --- Product surface entry: recall(capability_hybrid: true) ---
  // Acceptance is provenance-aware: when the derived index's locators carry a
  // project-relative file segment, citations must exist with complete,
  // query-derived provenance; when they do not, the judge must abstain honestly
  // (zero citations, abstain count > 0, provenance_missing observed) instead
  // of being fed a fabricated locator.
  const surface: Record<string, unknown> = {};
  for (const query of QUERIES) {
    const result = await recall(projectRoot, {
      capability_hybrid: true,
      query,
      domains: ['business'],
      top_k: 5,
    }) as Record<string, unknown>;

    const citations = (result.citations ?? []) as Array<Record<string, unknown>>;
    const judgeStates = (result.judge_states ?? []) as Array<Record<string, unknown>>;
    const outcomeCounts: Record<string, number> = {};
    const signalKinds: Record<string, number> = {};
    for (const state of judgeStates) {
      const outcome = String(state.outcome ?? 'unknown');
      outcomeCounts[outcome] = (outcomeCounts[outcome] ?? 0) + 1;
      for (const signal of (state.signals ?? []) as Array<Record<string, unknown>>) {
        const kind = String(signal.kind ?? 'unknown');
        signalKinds[kind] = (signalKinds[kind] ?? 0) + 1;
      }
    }
    const abstain = (result.abstain ?? {}) as { count?: number };
    const budget = (result.budget_exhausted ?? {}) as { candidates?: boolean; token?: boolean; time?: boolean };
    const expansion = (result.expansion ?? {}) as { termination?: unknown };

    const failures: string[] = [];
    if (locatorFileSlices || authorizedExternal) {
      if (citations.length === 0) failures.push('no citations returned');
      if (citations.length > 0 && provenanceComplete(citations as never) === false) {
        failures.push('citation provenance incomplete');
      }
      const relevant = citations.length > 0
        && citations.every((citation) => citationQueryRelevant(
          { text: String(citation.text ?? '') },
          query,
        ));
      if (citations.length > 0 && relevant === false) failures.push('citation is not query-derived');
      surface[query] = {
        citations: citations.length,
        citation_provenance_complete: citations.length > 0 && provenanceComplete(citations as never),
        citations_query_relevant: relevant,
        expected_citations: true,
      };
    } else {
      if (citations.length > 0) failures.push('citations returned for provenance-unbound index');
      if ((abstain.count ?? 0) === 0) failures.push('no honest abstain for provenance-unbound index');
      if ((signalKinds.provenance_missing ?? 0) === 0) {
        failures.push('provenance_missing not observed for provenance-unbound index');
      }
      surface[query] = {
        citations: citations.length,
        citation_provenance_complete: false,
        citations_query_relevant: false,
        expected_citations: false,
        abstain_count: abstain.count ?? 0,
      };
    }

    surface[query] = {
      ...(surface[query] as Record<string, unknown>),
      judge_state_counts: outcomeCounts,
      judge_signal_kinds: signalKinds,
      rounds: result.rounds,
      effective_rounds: result.effective_rounds,
      expansion_termination: terminationReason(expansion.termination),
      budget_exhausted: {
        candidates: budget.candidates === true,
        token: budget.token === true,
        time: budget.time === true,
      },
      index_stats: result.index_stats,
      failures,
    };
    aggregateFailures.push(...failures.map(failure => `recall-surface: ${failure} for query ${query}`));
  }
  console.log(JSON.stringify({ section: 'recall-surface-capability-hybrid', results: surface }, null, 2));

  index.close();

  const accepted = aggregateFailures.length === 0;
  console.log(JSON.stringify({
    section: 'acceptance-summary',
    queries_checked: QUERIES.length,
    direct_queries_with_hits: QUERIES.filter(query => (direct[query] as { direct_hits: number }).direct_hits > 0).length,
    surface_queries_with_citations: QUERIES.filter(query => ((surface[query] as { citations: number }).citations ?? 0) > 0).length,
    surface_queries_with_complete_citations: QUERIES.filter(
      query => ((surface[query] as { citation_provenance_complete: boolean }).citation_provenance_complete ?? false) === true,
    ).length,
    surface_queries_with_query_relevant_citations: QUERIES.filter(
      query => ((surface[query] as { citations_query_relevant: boolean }).citations_query_relevant ?? false) === true,
    ).length,
    accepted,
    failures: aggregateFailures,
  }, null, 2));
  return accepted;
}

main().then((accepted) => {
  process.exitCode = accepted ? 0 : 1;
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
