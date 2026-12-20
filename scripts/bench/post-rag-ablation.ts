import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { isDirectInvocation } from '../../src/core/paths.ts';
import {
  bilingualLexicalTerms,
  ftsExpression,
  knowledgeFtsTokens,
  knowledgeIndexText,
} from '../../src/memory/tokenizer.ts';
import type {
  BenchmarkCategory,
  BenchmarkQuery,
  FactCard,
  FrozenPostRagBenchmark,
} from './post-rag-benchmark-data.ts';

/**
 * Stage 1 Post-RAG Ablation Harness: A (Post-RAG + BM25F/CJK) vs B (A + Bi-Encoder RRF).
 *
 * Isolates the incremental value of a local Chinese Transformer Bi-Encoder
 * (loopback Ollama `bge-m3:latest`) on IDENTICAL compiled FactCards and
 * IDENTICAL temporal/facet state filtering.
 *
 * No Cross-Encoder, no Late-Interaction, and no LLM fallback in Stage 1.
 * Every query is scored across 8 metrics + deterministic bootstrap 95% CIs
 * + explicit Stage 1 error taxonomy (missed@20 vs in@20-not@5 vs hard negatives)
 * to decide objectively whether Stage 2 (Cross-Encoder / hard-negative tuning)
 * or Stage 3 (local LLM fallback) is justified.
 */

const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
const DEFAULT_MODEL = 'bge-m3:latest';
const RRF_K = 60;

interface RankedCandidate {
  readonly id: string;
  readonly score: number;
  readonly lexRank?: number;
  readonly vecRank?: number;
  readonly vecCosine?: number;
  readonly lexCoverage?: number;
  readonly viaExpansion?: boolean;
}

interface SystemRunOutput {
  readonly candidates20: readonly RankedCandidate[];
  readonly citations5: readonly string[];
  readonly aggregatedCount: number | null;
  readonly abstained: boolean;
  readonly latencyMs: number;
}

interface PerQueryMetrics {
  readonly query_id: string;
  readonly category: BenchmarkCategory;
  readonly unanswerable: boolean;
  readonly recall_at_20: number | null;
  readonly all_evidence_at_20: number | null;
  readonly all_evidence_at_5: number | null;
  readonly ndcg_at_5: number | null;
  readonly mrr: number | null;
  readonly stale_misrecall: number | null;
  readonly hard_neg_in_top5: number | null;
  readonly state_agg_correct: number | null;
  readonly citation_precision: number | null;
  readonly ood_false_positive: number | null;
  readonly latency_ms: number;
  readonly gold_in_20_missed_5: number;
  readonly gold_missed_20: number;
}

interface MetricCI {
  readonly mean: number | null;
  readonly ci95_low: number | null;
  readonly ci95_high: number | null;
  readonly n: number;
}

/** Deterministic xorshift32 PRNG for reproducible bootstrap CIs. */
function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

function bootstrapMeanCI(values: readonly number[], resamples = 1000, seed = 20261216): MetricCI {
  if (values.length === 0) return { mean: null, ci95_low: null, ci95_high: null, n: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const rng = makeRng(seed);
  const means: number[] = [];
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0;
    for (let i = 0; i < values.length; i += 1) {
      sum += values[Math.floor(rng() * values.length)]!;
    }
    means.push(sum / values.length);
  }
  means.sort((a, b) => a - b);
  return {
    mean: Number(mean.toFixed(4)),
    ci95_low: Number(means[Math.floor(resamples * 0.025)]!.toFixed(4)),
    ci95_high: Number(means[Math.floor(resamples * 0.975)]!.toFixed(4)),
    n: values.length,
  };
}

function bootstrapDiffCI(aValues: readonly number[], bValues: readonly number[], resamples = 1000, seed = 20261217): MetricCI {
  if (aValues.length === 0 || aValues.length !== bValues.length) {
    return { mean: null, ci95_low: null, ci95_high: null, n: 0 };
  }
  const diffs = aValues.map((a, i) => bValues[i]! - a);
  return bootstrapMeanCI(diffs, resamples, seed);
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[index]!.toFixed(2));
}

function cardPassesState(card: FactCard, query: BenchmarkQuery): boolean {
  if (query.temporal_mode === 'CURRENT') {
    if (card.status !== 'active') return false;
  } else {
    const asOfMs = Date.parse(query.as_of ?? '2026-01-01T00:00:00.000Z');
    const fromMs = Date.parse(card.valid_from);
    const toMs = card.valid_to === null ? Infinity : Date.parse(card.valid_to);
    if (card.status === 'revoked') return false;
    if (!(fromMs <= asOfMs && asOfMs < toMs)) return false;
  }
  if (query.filters !== undefined) {
    if (query.filters.category !== undefined && card.category !== query.filters.category) return false;
    if (query.filters.platform !== undefined && card.platform !== query.filters.platform) return false;
    if (query.filters.region !== undefined && card.region !== query.filters.region) return false;
  }
  return true;
}

/** Extract explicit alphanumeric model/SKU codes like MZ-200-Pro, LX-500A, BX-12V, ZT-88. */
function extractExplicitModelCodes(text: string): string[] {
  const matches = text.match(/\b[A-Z]{2,5}-\d{2,4}(?:-[A-Za-z0-9]+|[A-Za-z])?\b/gu) ?? [];
  return [...new Set(matches.map((m) => m.toUpperCase()))];
}

function canonicalVectorText(card: FactCard): string {
  const meta = [
    card.category,
    card.platform !== '全渠道' ? card.platform : '',
    card.region !== '全国' ? card.region : '',
    card.sku_model ?? '',
    card.numeric_spec ?? '',
    card.negation ?? '',
  ].filter((x) => x.length > 0).join(' | ');
  return `${card.title}\n${meta}\n${card.tags.join(' ')}\n${card.body}`;
}

function cosineSim(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

/** Loopback Ollama embedder with on-disk digest cache for reproducible offline runs. */
async function embedTextsWithCache(
  items: ReadonlyArray<{ readonly key: string; readonly text: string }>,
  model: string,
  cachePath: string,
): Promise<{ vectors: Map<string, number[]>; uncachedCalls: number; uncachedMs: number }> {
  let cached: Record<string, number[]> = {};
  if (existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as { model?: string; vectors?: Record<string, number[]> };
      if (parsed.model === model && parsed.vectors) cached = parsed.vectors;
    } catch { /* rebuild cache */ }
  }
  const vectors = new Map<string, number[]>();
  const missing: Array<{ key: string; text: string }> = [];
  for (const item of items) {
    const vec = cached[item.key];
    if (Array.isArray(vec) && vec.length > 0) vectors.set(item.key, vec);
    else missing.push(item);
  }
  let uncachedCalls = 0;
  let uncachedMs = 0;
  const batchSize = 8;
  for (let i = 0; i < missing.length; i += batchSize) {
    const batch = missing.slice(i, i + batchSize);
    const t0 = performance.now();
    const res = await fetch(`${DEFAULT_OLLAMA_URL}/api/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, input: batch.map((b) => b.text) }),
    });
    if (!res.ok) throw new Error(`Ollama embed failed: HTTP ${res.status}`);
    const body = (await res.json()) as { embeddings?: number[][] };
    const embs = body.embeddings ?? [];
    if (embs.length !== batch.length) throw new Error(`Ollama returned ${embs.length} embeddings for ${batch.length} texts`);
    uncachedMs += performance.now() - t0;
    uncachedCalls += 1;
    for (let j = 0; j < batch.length; j += 1) {
      const entry = batch[j]!;
      const vec = embs[j]!;
      vectors.set(entry.key, vec);
      cached[entry.key] = vec;
    }
  }
  if (missing.length > 0) {
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, `${JSON.stringify({ model, vectors: cached })}\n`, 'utf8');
  }
  return { vectors, uncachedCalls, uncachedMs };
}

async function embedQueryLive(query: string, model: string): Promise<{ vector: number[]; ms: number }> {
  const t0 = performance.now();
  const res = await fetch(`${DEFAULT_OLLAMA_URL}/api/embed`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, input: [query] }),
  });
  if (!res.ok) throw new Error(`Ollama embed failed: HTTP ${res.status}`);
  const body = (await res.json()) as { embeddings?: number[][] };
  const vec = body.embeddings?.[0];
  if (!vec || vec.length === 0) throw new Error('Ollama returned empty query embedding');
  return { vector: vec, ms: performance.now() - t0 };
}

/** Multi-field BM25F FTS5 index over FactCards (title, tags_meta, exact_fields, body). */
class PostRagBm25fIndex {
  private readonly db: DatabaseSync;
  private readonly cardsById: Map<string, FactCard>;

  constructor(cards: readonly FactCard[]) {
    this.cardsById = new Map(cards.map((c) => [c.id, c]));
    this.db = new DatabaseSync(':memory:');
    this.db.exec(`
      CREATE TABLE cards (
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL
      );
      CREATE VIRTUAL TABLE cards_fts USING fts5(
        title_txt,
        meta_txt,
        exact_txt,
        body_txt,
        card_id UNINDEXED,
        tokenize = 'porter unicode61'
      );
    `);
    const insCard = this.db.prepare('INSERT INTO cards (id) VALUES (?)');
    const insFts = this.db.prepare('INSERT INTO cards_fts (card_id, title_txt, meta_txt, exact_txt, body_txt) VALUES (?, ?, ?, ?, ?)');
    this.db.exec('BEGIN');
    for (const card of cards) {
      insCard.run(card.id);
      const metaRaw = [card.category, card.platform, card.region, ...card.tags].join(' ');
      const exactRaw = [card.sku_model ?? '', card.numeric_spec ?? '', card.negation ?? ''].join(' ');
      insFts.run(
        card.id,
        knowledgeIndexText(card.title),
        knowledgeIndexText(metaRaw),
        knowledgeIndexText(exactRaw),
        knowledgeIndexText(card.body),
      );
    }
    this.db.exec('COMMIT');
  }

  searchBm25f(query: string, allowedIds: ReadonlySet<string>, limit = 20): Array<{ id: string; score: number; coverage: number }> {
    const tokens = knowledgeFtsTokens(query);
    if (tokens.length === 0 || allowedIds.size === 0) return [];

    // Pass 1: Strict AND over all tokens
    const strictExpr = ftsExpression(tokens);
    const runMatch = (expr: string) => this.db.prepare(`
      SELECT card_id, bm25(cards_fts, 8.0, 4.0, 6.0, 1.0) AS rank
      FROM cards_fts
      WHERE cards_fts MATCH ?
      ORDER BY rank ASC, card_id ASC
      LIMIT 200
    `).all(expr) as Array<{ card_id: string; rank: number }>;

    const strictRows = runMatch(strictExpr).filter((r) => allowedIds.has(r.card_id));
    let rows = strictRows;

    // Pass 2: Soft OR fallback ranked by BM25F when strict AND under-recalls (< 5)
    if (rows.length < 5 && tokens.length > 1) {
      const orExpr = tokens.map((t) => `"${t.replaceAll('"', '""')}"`).join(' OR ');
      const softRows = runMatch(orExpr).filter((r) => allowedIds.has(r.card_id));
      const seen = new Set(rows.map((r) => r.card_id));
      for (const r of softRows) {
        if (!seen.has(r.card_id)) {
          seen.add(r.card_id);
          rows.push(r);
        }
      }
    }

    const qTerms = bilingualLexicalTerms(query);
    const explicitModels = extractExplicitModelCodes(query);

    const scored = rows.map((row) => {
      const card = this.cardsById.get(row.card_id)!;
      const cardText = `${card.title}\n${card.category}\n${card.platform}\n${card.region}\n${card.tags.join(' ')}\n${card.sku_model ?? ''}\n${card.numeric_spec ?? ''}\n${card.negation ?? ''}\n${card.body}`;
      const cTerms = bilingualLexicalTerms(cardText);
      let overlap = 0;
      for (const t of qTerms) if (cTerms.has(t)) overlap += 1;
      const coverage = qTerms.size === 0 ? 0 : overlap / qTerms.size;

      // Explicit model/SKU exact match check: if query names an explicit SKU code
      // (e.g. MZ-200-Pro or MZ-999-Ultra), heavily penalize cards that don't carry it.
      let modelPenalty = 0;
      if (explicitModels.length > 0) {
        const upperCard = cardText.toUpperCase();
        const allModelsHit = explicitModels.every((m) => upperCard.includes(m));
        if (!allModelsHit) modelPenalty = -50;
      }

      // Convert SQLite negative BM25 (lower is better) into positive descending score
      const score = -row.rank + coverage * 4.0 + modelPenalty;
      return { id: row.card_id, score, coverage };
    });

    scored.sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : 1));
    return scored.slice(0, limit);
  }

  close(): void {
    this.db.close();
  }
}

function runSystemA(
  query: BenchmarkQuery,
  cards: readonly FactCard[],
  cardById: ReadonlyMap<string, FactCard>,
  bm25f: PostRagBm25fIndex,
): SystemRunOutput {
  const t0 = performance.now();
  const allowedCards = cards.filter((c) => cardPassesState(c, query));
  const allowedIds = new Set(allowedCards.map((c) => c.id));

  // Deterministic symbolic aggregation path when structured facet filters are specified
  if (query.category === 'aggregation_completeness' && query.filters !== undefined) {
    const candidates: RankedCandidate[] = allowedCards.map((c, idx) => ({
      id: c.id,
      score: 100 - idx,
      lexRank: idx + 1,
      lexCoverage: 1,
    }));
    const citations = allowedCards.map((c) => c.id);
    return {
      candidates20: candidates.slice(0, 20),
      citations5: citations,
      aggregatedCount: allowedCards.length,
      abstained: false,
      latencyMs: performance.now() - t0,
    };
  }

  const lexHits = bm25f.searchBm25f(query.query, allowedIds, 20);
  const candidates: RankedCandidate[] = lexHits.map((h, i) => ({
    id: h.id,
    score: h.score,
    lexRank: i + 1,
    lexCoverage: h.coverage,
  }));

  // 1-hop typed relation expansion (`related_ids`) from top-3 strong lexical hits
  const existing = new Set(candidates.map((c) => c.id));
  for (const seed of candidates.slice(0, 3)) {
    if ((seed.lexCoverage ?? 0) < 0.25) continue;
    const card = cardById.get(seed.id);
    if (!card) continue;
    for (const relId of card.related_ids) {
      if (allowedIds.has(relId) && !existing.has(relId)) {
        existing.add(relId);
        candidates.push({
          id: relId,
          score: seed.score * 0.92,
          ...(seed.lexCoverage !== undefined ? { lexCoverage: seed.lexCoverage } : {}),
          viaExpansion: true,
        });
      }
    }
  }
  candidates.sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : 1));
  const top20 = candidates.slice(0, 20);

  // Explicit model mismatch & lexical support abstention gate
  const explicitModels = extractExplicitModelCodes(query.query);
  const verified = top20.filter((cand) => {
    const card = cardById.get(cand.id)!;
    if (explicitModels.length > 0 && !cand.viaExpansion) {
      const upper = `${card.title} ${card.sku_model ?? ''} ${card.body}`.toUpperCase();
      if (!explicitModels.every((m) => upper.includes(m))) return false;
    }
    return (cand.lexCoverage ?? 0) >= 0.30;
  });

  const citations5 = verified.slice(0, 5).map((c) => c.id);
  return {
    candidates20: top20,
    citations5,
    aggregatedCount: null,
    abstained: citations5.length === 0,
    latencyMs: performance.now() - t0,
  };
}

function runSystemB(
  query: BenchmarkQuery,
  queryVector: readonly number[],
  embedLatencyMs: number,
  cards: readonly FactCard[],
  cardById: ReadonlyMap<string, FactCard>,
  cardVectors: ReadonlyMap<string, number[]>,
  bm25f: PostRagBm25fIndex,
): SystemRunOutput {
  const t0 = performance.now();
  const allowedCards = cards.filter((c) => cardPassesState(c, query));
  const allowedIds = new Set(allowedCards.map((c) => c.id));

  // Same deterministic symbolic aggregation path as System A
  if (query.category === 'aggregation_completeness' && query.filters !== undefined) {
    const candidates: RankedCandidate[] = allowedCards.map((c, idx) => ({
      id: c.id,
      score: 100 - idx,
      lexRank: idx + 1,
      lexCoverage: 1,
    }));
    return {
      candidates20: candidates.slice(0, 20),
      citations5: allowedCards.map((c) => c.id),
      aggregatedCount: allowedCards.length,
      abstained: false,
      latencyMs: performance.now() - t0,
    };
  }

  // Lane 1: BM25F/CJK (exact same as A)
  const lexHits = bm25f.searchBm25f(query.query, allowedIds, 30);
  const lexRankById = new Map<string, { rank: number; coverage: number }>();
  lexHits.forEach((h, idx) => lexRankById.set(h.id, { rank: idx + 1, coverage: h.coverage }));

  // Lane 2: State-filtered Bi-Encoder cosine search over canonical FactCard vectors
  const vecScored: Array<{ id: string; cosine: number }> = [];
  for (const card of allowedCards) {
    const vec = cardVectors.get(card.id);
    if (!vec) continue;
    vecScored.push({ id: card.id, cosine: cosineSim(queryVector, vec) });
  }
  vecScored.sort((a, b) => (b.cosine - a.cosine) || (a.id < b.id ? -1 : 1));
  const topVec = vecScored.slice(0, 30);
  const vecRankById = new Map<string, { rank: number; cosine: number }>();
  topVec.forEach((h, idx) => vecRankById.set(h.id, { rank: idx + 1, cosine: h.cosine }));

  // RRF fusion (k = 60) with explicit-SKU/model guard
  const explicitModels = extractExplicitModelCodes(query.query);
  const allIds = new Set<string>([...lexRankById.keys(), ...vecRankById.keys()]);
  const fused: RankedCandidate[] = [];
  for (const id of allIds) {
    const lex = lexRankById.get(id);
    const vec = vecRankById.get(id);
    const card = cardById.get(id)!;
    let rrf = (lex ? 1 / (RRF_K + lex.rank) : 0) + (vec ? 1 / (RRF_K + vec.rank) : 0);
    // Preserve exact SKU/model precision when query explicitly names a model code
    if (explicitModels.length > 0) {
      const upper = `${card.title} ${card.sku_model ?? ''} ${card.body}`.toUpperCase();
      if (!explicitModels.every((m) => upper.includes(m))) rrf *= 0.15;
    }
    fused.push({
      id,
      score: rrf,
      ...(lex ? { lexRank: lex.rank, lexCoverage: lex.coverage } : {}),
      ...(vec ? { vecRank: vec.rank, vecCosine: vec.cosine } : {}),
    });
  }
  fused.sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : 1));

  // 1-hop typed relation expansion (`related_ids`) from top-3 fused hits that pass floor
  const existing = new Set(fused.map((c) => c.id));
  const expanded: RankedCandidate[] = [...fused];
  for (const seed of fused.slice(0, 3)) {
    const hasSupport = (seed.lexCoverage ?? 0) >= 0.25 || (seed.vecCosine ?? 0) >= 0.56;
    if (!hasSupport) continue;
    const card = cardById.get(seed.id);
    if (!card) continue;
    for (const relId of card.related_ids) {
      if (allowedIds.has(relId) && !existing.has(relId)) {
        existing.add(relId);
        expanded.push({
          id: relId,
          score: seed.score * 0.94,
          ...(seed.lexCoverage !== undefined ? { lexCoverage: seed.lexCoverage } : {}),
          ...(seed.vecCosine !== undefined ? { vecCosine: seed.vecCosine } : {}),
          viaExpansion: true,
        });
      }
    }
  }
  expanded.sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : 1));
  const top20 = expanded.slice(0, 20);

  // Abstention gate: require EITHER lexical support >= 0.30 OR strong Bi-Encoder cosine >= 0.56
  // PLUS explicit SKU/model match when query names an explicit model code.
  const verified = top20.filter((cand) => {
    const card = cardById.get(cand.id)!;
    if (explicitModels.length > 0 && !cand.viaExpansion) {
      const upper = `${card.title} ${card.sku_model ?? ''} ${card.body}`.toUpperCase();
      if (!explicitModels.every((m) => upper.includes(m))) return false;
    }
    return (cand.lexCoverage ?? 0) >= 0.30 || (cand.vecCosine ?? 0) >= 0.56;
  });

  const citations5 = verified.slice(0, 5).map((c) => c.id);
  return {
    candidates20: top20,
    citations5,
    aggregatedCount: null,
    abstained: citations5.length === 0,
    latencyMs: embedLatencyMs + (performance.now() - t0),
  };
}

function scoreQuery(query: BenchmarkQuery, out: SystemRunOutput, cardById: ReadonlyMap<string, FactCard>): PerQueryMetrics {
  if (query.unanswerable) {
    return {
      query_id: query.id,
      category: query.category,
      unanswerable: true,
      recall_at_20: null,
      all_evidence_at_20: null,
      all_evidence_at_5: null,
      ndcg_at_5: null,
      mrr: null,
      stale_misrecall: null,
      hard_neg_in_top5: null,
      state_agg_correct: null,
      citation_precision: null,
      ood_false_positive: out.abstained ? 0 : 1,
      latency_ms: out.latencyMs,
      gold_in_20_missed_5: 0,
      gold_missed_20: 0,
    };
  }

  const goldSet = new Set(query.gold_ids);
  const forbiddenSet = new Set(query.forbidden_ids);
  const top20Ids = out.candidates20.map((c) => c.id);
  const top5Ids = out.citations5.slice(0, 5);

  const hits20 = query.gold_ids.filter((id) => top20Ids.includes(id)).length;
  const hits5 = query.gold_ids.filter((id) => top5Ids.includes(id)).length;
  const recallAt20 = hits20 / query.gold_ids.length;
  const allEv20 = hits20 === query.gold_ids.length ? 1 : 0;
  const allEv5 = hits5 === query.gold_ids.length ? 1 : 0;

  // nDCG@5 (binary relevance over top 5 citations)
  let dcg = 0;
  for (let i = 0; i < top5Ids.length; i += 1) {
    if (goldSet.has(top5Ids[i]!)) dcg += 1 / Math.log2(i + 2);
  }
  const idealK = Math.min(5, query.gold_ids.length);
  let idcg = 0;
  for (let i = 0; i < idealK; i += 1) idcg += 1 / Math.log2(i + 2);
  const ndcgAt5 = idcg === 0 ? 0 : dcg / idcg;

  // MRR over citations5 (or top20 if needed? Standard MRR over returned ranked list top20)
  const firstGoldIdx = top20Ids.findIndex((id) => goldSet.has(id));
  const mrr = firstGoldIdx < 0 ? 0 : 1 / (firstGoldIdx + 1);

  // Stale misrecall: any non-active or wrong-temporal-version forbidden card in citations5
  const staleHit = top5Ids.some((id) => {
    const c = cardById.get(id);
    if (!c) return false;
    if (query.category === 'historical_as_of') return forbiddenSet.has(id);
    return c.status !== 'active';
  }) ? 1 : 0;

  const hardNegIn5 = forbiddenSet.size === 0 ? null : (top5Ids.some((id) => forbiddenSet.has(id)) ? 1 : 0);

  let stateAggCorrect: number | null = null;
  if (query.category === 'historical_as_of') {
    stateAggCorrect = (top5Ids[0] !== undefined && goldSet.has(top5Ids[0]!) && !top5Ids.some((id) => forbiddenSet.has(id))) ? 1 : 0;
  } else if (query.category === 'aggregation_completeness') {
    const exactSet = out.citations5.length === query.gold_ids.length && query.gold_ids.every((id) => out.citations5.includes(id));
    stateAggCorrect = (exactSet && out.aggregatedCount === query.expected_count) ? 1 : 0;
  }

  // Citation precision: fraction of returned citations that are gold (0 when abstained on answerable)
  const citPrecision = out.citations5.length === 0
    ? 0
    : out.citations5.filter((id) => goldSet.has(id)).length / out.citations5.length;

  return {
    query_id: query.id,
    category: query.category,
    unanswerable: false,
    recall_at_20: recallAt20,
    all_evidence_at_20: allEv20,
    all_evidence_at_5: allEv5,
    ndcg_at_5: ndcgAt5,
    mrr,
    stale_misrecall: staleHit,
    hard_neg_in_top5: hardNegIn5,
    state_agg_correct: stateAggCorrect,
    citation_precision: citPrecision,
    ood_false_positive: null,
    latency_ms: out.latencyMs,
    gold_in_20_missed_5: hits20 - hits5,
    gold_missed_20: query.gold_ids.length - hits20,
  };
}

function summarize(rows: readonly PerQueryMetrics[]) {
  const nums = (pick: (r: PerQueryMetrics) => number | null): number[] =>
    rows.map(pick).filter((v): v is number => v !== null);
  return {
    queries: rows.length,
    recall_at_20: bootstrapMeanCI(nums((r) => r.recall_at_20)),
    all_evidence_at_20: bootstrapMeanCI(nums((r) => r.all_evidence_at_20)),
    all_evidence_at_5: bootstrapMeanCI(nums((r) => r.all_evidence_at_5)),
    ndcg_at_5: bootstrapMeanCI(nums((r) => r.ndcg_at_5)),
    mrr: bootstrapMeanCI(nums((r) => r.mrr)),
    stale_misrecall_rate: bootstrapMeanCI(nums((r) => r.stale_misrecall)),
    hard_neg_in_top5_rate: bootstrapMeanCI(nums((r) => r.hard_neg_in_top5)),
    state_agg_accuracy: bootstrapMeanCI(nums((r) => r.state_agg_correct)),
    citation_precision: bootstrapMeanCI(nums((r) => r.citation_precision)),
    ood_false_positive_rate: bootstrapMeanCI(nums((r) => r.ood_false_positive)),
    p50_latency_ms: percentile(rows.map((r) => r.latency_ms), 50),
    p95_latency_ms: percentile(rows.map((r) => r.latency_ms), 95),
    gold_missed_20_total: rows.reduce((a, r) => a + r.gold_missed_20, 0),
    gold_in_20_missed_5_total: rows.reduce((a, r) => a + r.gold_in_20_missed_5, 0),
  };
}

/** Read-only access to the Stage 1 primitives; exporting them does not alter A/B behavior. */
export const stage1HarnessInternals = {
  bootstrapDiffCI,
  cardPassesState,
  canonicalVectorText,
  embedTextsWithCache,
  embedQueryLive,
  PostRagBm25fIndex,
  runSystemA,
  runSystemB,
  scoreQuery,
  summarize,
};

export async function runStage1Ablation(options: { readonly model?: string; readonly split?: 'test' | 'dev' } = {}) {
  const model = options.model ?? DEFAULT_MODEL;
  const split = options.split ?? 'test';
  const benchmarkPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'test', 'fixtures', 'post-rag-ablation', 'benchmark.json');
  const benchmark = JSON.parse(readFileSync(benchmarkPath, 'utf8')) as FrozenPostRagBenchmark;

  const cards = benchmark.cards.filter((c) => c.split === split);
  const queries = benchmark.queries.filter((q) => q.split === split);
  const cardById = new Map(cards.map((c) => [c.id, c]));

  const bm25f = new PostRagBm25fIndex(cards);
  try {
    // 1. Offline embed canonical FactCards (cached on disk in tmpdir by content_digest)
    const cachePath = join(tmpdir(), 'ano-post-rag-ablation-vectors.json');
    const cardEmbed = await embedTextsWithCache(
      cards.map((c) => ({ key: `${model}:${c.content_digest}`, text: canonicalVectorText(c) })),
      model,
      cachePath,
    );
    const cardVectors = new Map<string, number[]>();
    for (const c of cards) {
      cardVectors.set(c.id, cardEmbed.vectors.get(`${model}:${c.content_digest}`)!);
    }

    // Warm up query embedding once (outside per-query latency)
    await embedQueryLive('预热查询', model);

    const aMetrics: PerQueryMetrics[] = [];
    const bMetrics: PerQueryMetrics[] = [];
    const bDiagnostics: Array<Record<string, unknown>> = [];

    for (const q of queries) {
      const outA = runSystemA(q, cards, cardById, bm25f);
      const qEmb = await embedQueryLive(q.query, model);
      const outB = runSystemB(q, qEmb.vector, qEmb.ms, cards, cardById, cardVectors, bm25f);

      const mA = scoreQuery(q, outA, cardById);
      const mB = scoreQuery(q, outB, cardById);
      aMetrics.push(mA);
      bMetrics.push(mB);

      if (mB.gold_missed_20 > 0 || mB.gold_in_20_missed_5 > 0 || mB.ood_false_positive === 1 || mB.hard_neg_in_top5 === 1) {
        bDiagnostics.push({
          query_id: q.id,
          category: q.category,
          hard_negative_kind: q.hard_negative_kind ?? null,
          gold_ids: q.gold_ids,
          forbidden_ids: q.forbidden_ids,
          b_top5_citations: outB.citations5,
          b_top5_candidates: outB.candidates20.slice(0, 5).map((c) => ({
            id: c.id,
            lexRank: c.lexRank ?? null,
            vecRank: c.vecRank ?? null,
            vecCosine: c.vecCosine !== undefined ? Number(c.vecCosine.toFixed(3)) : null,
            lexCoverage: c.lexCoverage !== undefined ? Number(c.lexCoverage.toFixed(3)) : null,
          })),
          gold_missed_20: mB.gold_missed_20,
          gold_in_20_missed_5: mB.gold_in_20_missed_5,
          ood_false_positive: mB.ood_false_positive,
          hard_neg_in_top5: mB.hard_neg_in_top5,
        });
      }
    }

    const categories: readonly BenchmarkCategory[] = [
      'zero_lexical_synonym',
      'near_template_disambiguation',
      'negation_number_unit_model',
      'historical_as_of',
      'aggregation_completeness',
      'multi_hop_reasoning',
      'unanswerable_ood',
    ];

    const byCategory: Record<string, unknown> = {};
    for (const cat of categories) {
      const aCat = aMetrics.filter((m) => m.category === cat);
      const bCat = bMetrics.filter((m) => m.category === cat);
      byCategory[cat] = {
        A_bm25f: summarize(aCat),
        B_plus_bi_encoder: summarize(bCat),
        delta_B_minus_A: {
          recall_at_20: bootstrapDiffCI(
            aCat.map((r) => r.recall_at_20).filter((v): v is number => v !== null),
            bCat.map((r) => r.recall_at_20).filter((v): v is number => v !== null),
          ),
          ndcg_at_5: bootstrapDiffCI(
            aCat.map((r) => r.ndcg_at_5).filter((v): v is number => v !== null),
            bCat.map((r) => r.ndcg_at_5).filter((v): v is number => v !== null),
          ),
        },
      };
    }

    const overallDelta = {
      recall_at_20: bootstrapDiffCI(
        aMetrics.map((r) => r.recall_at_20).filter((v): v is number => v !== null),
        bMetrics.map((r) => r.recall_at_20).filter((v): v is number => v !== null),
      ),
      ndcg_at_5: bootstrapDiffCI(
        aMetrics.map((r) => r.ndcg_at_5).filter((v): v is number => v !== null),
        bMetrics.map((r) => r.ndcg_at_5).filter((v): v is number => v !== null),
      ),
      mrr: bootstrapDiffCI(
        aMetrics.map((r) => r.mrr).filter((v): v is number => v !== null),
        bMetrics.map((r) => r.mrr).filter((v): v is number => v !== null),
      ),
    };

    return {
      schema: 'ano.post-rag-ablation-stage1/1',
      run_at: new Date().toISOString(),
      benchmark_sha256: benchmark.benchmark_sha256,
      split,
      model,
      cards_evaluated: cards.length,
      queries_evaluated: queries.length,
      card_embedding_build: { uncached_calls: cardEmbed.uncachedCalls, uncached_ms: Number(cardEmbed.uncachedMs.toFixed(1)) },
      peak_rss_mb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
      overall: {
        A_bm25f: summarize(aMetrics),
        B_plus_bi_encoder: summarize(bMetrics),
        delta_B_minus_A: overallDelta,
      },
      by_category: byCategory,
      stage1_error_taxonomy_B: {
        total_failure_queries: bDiagnostics.length,
        gold_missed_20_total: bMetrics.reduce((a, r) => a + r.gold_missed_20, 0),
        gold_in_20_missed_5_total: bMetrics.reduce((a, r) => a + r.gold_in_20_missed_5, 0),
        ood_false_positives: bMetrics.filter((r) => r.ood_false_positive === 1).length,
        hard_neg_in_top5_queries: bMetrics.filter((r) => r.hard_neg_in_top5 === 1).length,
        cases: bDiagnostics,
      },
    };
  } finally {
    bm25f.close();
  }
}

if (isDirectInvocation(process.argv[1], import.meta.url)) {
  const report = await runStage1Ablation();
  const outPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'evidence', 'post-rag-stage1-ablation-20261216.json');
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    saved: outPath,
    benchmark_sha256: report.benchmark_sha256,
    overall: report.overall,
    stage1_error_taxonomy_B: {
      ...report.stage1_error_taxonomy_B,
      cases: report.stage1_error_taxonomy_B.cases.slice(0, 15),
    },
  }, null, 2));
}
