import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { isDirectInvocation } from '../../src/core/paths.ts';
import { evaluateConditionConflicts } from '../../src/memory/condition-gate.ts';
import { stage1HarnessInternals } from './post-rag-ablation.ts';
import type {
  BenchmarkCategory,
  BenchmarkQuery,
  FactCard,
  FrozenPostRagBenchmark,
} from './post-rag-benchmark-data.ts';

/**
 * Stage 2.5 C0 ablation on the frozen Post-RAG benchmark (`0932170c...`).
 *
 * Isolates the deterministic condition-conflict gate that produced HardNeg@5=0
 * inside Stage 2 arm C — WITHOUT any generative scorer — and tests two
 * incremental deterministic refinements cleanly separated as distinct arms:
 *
 *   A:         Post-RAG + BM25F/CJK (unchanged Stage 1 implementation).
 *   B:         A + bge-m3 Bi-Encoder RRF (unchanged Stage 1 implementation).
 *   C0:        B + exact Stage 2 `conditionConflicts` gate ONLY (no generative
 *              scorer, unchanged B citation floor). Directly answers: "does the
 *              deterministic gate alone eliminate hard negatives while keeping
 *              B's recall, nDCG@5, and 50ms latency?"
 *   C0-margin: C0 + relative-margin citation cutoff (keep #1 above calibrated
 *              floor + close ties + 1-hop typed expansions from kept seeds) to
 *              eliminate tail citation bloat without hurting multi-hop or
 *              zero-lexical synonyms.
 *   C0-entity: C0-margin + general deterministic numeric/unit conflict and
 *              in-domain missing-entity (warehouse/region/period/channel) OOD
 *              gate. Explicitly labelled exploratory on this synthetic set;
 *              requires new template families or real queries to confirm
 *              generalization.
 */

const EMBED_MODEL = 'bge-m3:latest';
const EXPECTED_BENCHMARK_SHA256 = '0932170c79710e778315ac7ac494bf28653a883a096c171d7230aa2831f14b04';

const {
  bootstrapDiffCI,
  canonicalVectorText,
  embedTextsWithCache,
  embedQueryLive,
  PostRagBm25fIndex,
  runSystemA,
  runSystemB,
  scoreQuery,
  summarize,
} = stage1HarnessInternals;

type SystemRunOutput = ReturnType<typeof runSystemB>;
type PerQueryMetrics = ReturnType<typeof scoreQuery>;
type RankedCandidate = SystemRunOutput['candidates20'][number];
type ArmKey = 'A' | 'B' | 'C0' | 'C0_margin' | 'C0_entity';
type MetricName =
  | 'recall_at_20'
  | 'all_evidence_at_5'
  | 'ndcg_at_5'
  | 'mrr'
  | 'citation_precision'
  | 'hard_neg_in_top5'
  | 'ood_false_positive';

interface GateDiagnostic {
  readonly conflicts: ReadonlyArray<{ readonly id: string; readonly reasons: readonly string[] }>;
  readonly oodReasons: readonly string[];
  readonly droppedByMargin: readonly string[];
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Delegates directly to the production C0 deterministic condition-conflict gate. */
function stage2ConditionConflicts(
  query: BenchmarkQuery,
  card: FactCard,
  knownPlatforms: readonly string[],
  knownRegions: readonly string[],
): string[] {
  return [...evaluateConditionConflicts(
    query.query,
    {
      id: card.id,
      text: `${card.title} ${card.body}`,
      platform: card.platform,
      region: card.region,
      skuModel: card.sku_model,
    },
    { knownPlatforms, knownRegions },
  ).reasons];
}

interface QuantitySpec {
  readonly value: number;
  readonly unit: string;
}

/** Extract explicit numeric+unit quantities (e.g. 99元, 199元, 365天, 180天, 12V, 220V). */
function extractQuantities(text: string): QuantitySpec[] {
  const out: QuantitySpec[] = [];
  const seen = new Set<string>();
  const re = /(\d+(?:\.\d+)?)\s*(元\/kg|元\/件|元\/单|元|天|小时|分钟|kg|cm|%|V|W|折)/giu;
  for (const m of text.matchAll(re)) {
    const value = Number(m[1]);
    const unit = m[2]!.toLowerCase();
    const key = `${value}:${unit}`;
    if (!Number.isFinite(value) || seen.has(key)) continue;
    seen.add(key);
    out.push({ value, unit });
  }
  return out;
}

/** Extract explicit 4-digit year mentions (e.g. 2023年, 2025年, 2026年). */
function extractYears(text: string): number[] {
  const years: number[] = [];
  for (const m of text.matchAll(/(20\d{2})年/gu)) {
    const y = Number(m[1]);
    if (!years.includes(y)) years.push(y);
  }
  return years;
}

/** Extract explicit destination/warehouse/channel phrases for entity-existence check. */
export function extractExplicitEntities(
  query: string,
  knownPlatforms: readonly string[],
  knownRegions: readonly string[],
): {
  readonly channels: readonly string[];
  readonly destinations: readonly string[];
  readonly warehouses: readonly string[];
  readonly years: readonly number[];
  readonly quantities: readonly QuantitySpec[];
} {
  const channels = knownPlatforms.filter((p) => query.includes(p));
  for (const m of query.matchAll(/([\p{Script=Han}A-Za-z0-9]{2,8})渠道/gu)) {
    const name = m[1]!;
    if (name !== '电商' && name !== '全' && !channels.includes(name)) channels.push(name);
  }

  const destinations = knownRegions.filter((r) => query.includes(r));
  for (const m of query.matchAll(/发往([\p{Script=Han}]{2,6}?)(?:地区|的|运费|包裹|$)/gu)) {
    const place = m[1]!;
    if (place !== '全国' && !destinations.includes(place)) destinations.push(place);
  }

  const warehouses: string[] = [];
  const explicitWarehousePrefixes = ['华东', '华南', '华北', '华中', '东北', '西北', '西南', '华东地区', '华南地区', '华北地区'];
  for (const m of query.matchAll(/([\p{Script=Han}]{2,8}冷库)/gu)) {
    const warehouse = m[1]!;
    if (!warehouses.includes(warehouse)) warehouses.push(warehouse);
  }
  for (const prefix of explicitWarehousePrefixes) {
    if (query.includes(`${prefix}仓`) && !warehouses.includes(`${prefix}仓`)) warehouses.push(`${prefix}仓`);
  }

  return {
    channels,
    destinations,
    warehouses,
    years: extractYears(query),
    quantities: extractQuantities(query),
  };
}

/** Additional general deterministic entity/unit/period conflict checks for C0_entity. */
function extendedEntityConflicts(
  query: BenchmarkQuery,
  card: FactCard,
  knownPlatforms: readonly string[],
  knownRegions: readonly string[],
): string[] {
  const reasons = stage2ConditionConflicts(query, card, knownPlatforms, knownRegions);
  const entities = extractExplicitEntities(query.query, knownPlatforms, knownRegions);
  const cardAllText = `${card.title}\n${card.category}\n${card.platform}\n${card.region}\n${card.tags.join(' ')}\n${card.sku_model ?? ''}\n${card.numeric_spec ?? ''}\n${card.negation ?? ''}\n${card.body}`;

  // Unknown channel mentioned in query (e.g. 小红书渠道) must exist in the card
  for (const ch of entities.channels) {
    if (!knownPlatforms.includes(ch) && !cardAllText.includes(ch)) {
      reasons.push(`missing-channel-entity:${ch}`);
    }
  }

  // Unknown destination mentioned in query (e.g. 澳门) must exist in the card
  for (const dest of entities.destinations) {
    if (!knownRegions.includes(dest) && !cardAllText.includes(dest)) {
      reasons.push(`missing-destination-entity:${dest}`);
    }
  }

  // Explicit warehouse/cold-storage name (e.g. 华东仓, 东北沈阳冷库) must match card
  for (const wh of entities.warehouses) {
    if (!cardAllText.includes(wh)) {
      reasons.push(`warehouse-mismatch:${wh}`);
    }
  }

  // Explicit year mention (e.g. 2023年) must fall within card's validity window or appear in card text
  if (entities.years.length > 0) {
    const validFromYear = new Date(card.valid_from).getUTCFullYear();
    const validToYear = card.valid_to === null ? 9999 : new Date(card.valid_to).getUTCFullYear();
    for (const year of entities.years) {
      const inWindow = year >= validFromYear && year < validToYear;
      const inText = cardAllText.includes(`${year}`);
      if (!inWindow && !inText) {
        reasons.push(`year-out-of-window:${year}`);
      }
    }
  }

  // Same-unit numeric threshold conflict (e.g. query asks 满99元, card only has 199元)
  if (entities.quantities.length > 0) {
    const cardQtys = extractQuantities(cardAllText);
    for (const qQty of entities.quantities) {
      const sameUnitInCard = cardQtys.filter((c) => c.unit === qQty.unit);
      if (sameUnitInCard.length > 0 && !sameUnitInCard.some((c) => c.value === qQty.value)) {
        reasons.push(`quantity-conflict:${qQty.value}${qQty.unit}`);
      }
    }
  }

  return reasons;
}

function runC0Exact(
  query: BenchmarkQuery,
  outB: SystemRunOutput,
  cardById: ReadonlyMap<string, FactCard>,
  knownPlatforms: readonly string[],
  knownRegions: readonly string[],
): { out: SystemRunOutput; diagnostic: GateDiagnostic } {
  if (query.category === 'aggregation_completeness' && query.filters !== undefined) {
    return { out: { ...outB }, diagnostic: { conflicts: [], oodReasons: [], droppedByMargin: [] } };
  }
  const t0 = performance.now();
  const conflicts: Array<{ id: string; reasons: readonly string[] }> = [];
  const conflictIds = new Set<string>();
  const eligible: RankedCandidate[] = [];
  for (const cand of outB.candidates20) {
    const reasons = stage2ConditionConflicts(query, cardById.get(cand.id)!, knownPlatforms, knownRegions);
    if (reasons.length > 0) {
      conflicts.push({ id: cand.id, reasons });
      conflictIds.add(cand.id);
    } else {
      eligible.push(cand);
    }
  }
  // Keep B's exact citation selection, only removing conflicted cards
  const citations5 = outB.citations5.filter((id) => !conflictIds.has(id)).slice(0, 5);
  return {
    out: {
      candidates20: eligible,
      citations5,
      aggregatedCount: null,
      abstained: citations5.length === 0,
      latencyMs: outB.latencyMs + (performance.now() - t0),
    },
    diagnostic: { conflicts, oodReasons: [], droppedByMargin: [] },
  };
}

/**
 * Relative-margin + expansion-preserving citation selector over gated candidates.
 *
 * Prevents low-scoring tail siblings from riding into citations5 behind a high-confidence #1,
 * while rescuing isolated clear-margin vector #1 hits (e.g. Q-SYN-06: cosine=0.504, margin=+0.075)
 * and preserving 1-hop typed relations (`viaExpansion`) attached to kept seeds.
 */
function selectCitationsWithMargin(
  eligible: readonly RankedCandidate[],
  cardById: ReadonlyMap<string, FactCard>,
): { citations5: string[]; droppedByMargin: string[]; oodReasons: string[] } {
  if (eligible.length === 0) return { citations5: [], droppedByMargin: [], oodReasons: ['no-eligible-candidates'] };

  const nonExpanded = eligible.filter((c) => !c.viaExpansion);
  const top = nonExpanded[0] ?? eligible[0]!;
  const second = nonExpanded[1];
  const topLex = top.lexCoverage ?? 0;
  const topCos = top.vecCosine ?? 0;
  const cosMargin = second ? topCos - (second.vecCosine ?? 0) : topCos;

  // Entry floor for #1:
  //   - strong lexical support (>= 0.30), OR
  //   - strong semantic cosine (>= 0.56), OR
  //   - clear standalone semantic winner (cosine >= 0.48 AND margin over #2 >= 0.05)
  const topPasses = topLex >= 0.30 || topCos >= 0.56 || (topCos >= 0.48 && cosMargin >= 0.05);
  if (!topPasses) {
    return {
      citations5: [],
      droppedByMargin: eligible.map((c) => c.id),
      oodReasons: [`top-below-calibrated-floor:lex=${topLex.toFixed(3)},cos=${topCos.toFixed(3)},margin=${cosMargin.toFixed(3)}`],
    };
  }

  const kept: string[] = [top.id];
  const droppedByMargin: string[] = [];

  // Keep additional non-expanded candidates only when they are genuine close contenders
  // (strong lexical AND near-top cosine, or near-top RRF score within 5% of #1).
  const topScore = top.score;
  for (const cand of eligible.slice(1)) {
    if (kept.length >= 5) break;
    if (cand.viaExpansion) {
      // Keep 1-hop typed relation expansion ONLY if its linked seed is already kept
      const card = cardById.get(cand.id);
      const linkedToKept = card !== undefined && card.related_ids.some((rel) => kept.includes(rel));
      if (linkedToKept) {
        kept.push(cand.id);
      } else {
        droppedByMargin.push(cand.id);
      }
      continue;
    }
    const lex = cand.lexCoverage ?? 0;
    const cos = cand.vecCosine ?? 0;
    const closeLex = topLex >= 0.30 && lex >= Math.max(0.30, topLex - 0.10);
    const closeCos = cos >= Math.max(0.56, topCos - 0.04);
    const closeScore = topScore > 0 && cand.score >= topScore * 0.95;
    if ((closeLex && closeCos) || (topLex === 0 && closeCos && closeScore)) {
      kept.push(cand.id);
    } else {
      droppedByMargin.push(cand.id);
    }
  }

  return { citations5: kept.slice(0, 5), droppedByMargin, oodReasons: [] };
}

function runC0Margin(
  query: BenchmarkQuery,
  outB: SystemRunOutput,
  cardById: ReadonlyMap<string, FactCard>,
  knownPlatforms: readonly string[],
  knownRegions: readonly string[],
): { out: SystemRunOutput; diagnostic: GateDiagnostic } {
  if (query.category === 'aggregation_completeness' && query.filters !== undefined) {
    return { out: { ...outB }, diagnostic: { conflicts: [], oodReasons: [], droppedByMargin: [] } };
  }
  const t0 = performance.now();
  const conflicts: Array<{ id: string; reasons: readonly string[] }> = [];
  const eligible: RankedCandidate[] = [];
  for (const cand of outB.candidates20) {
    const reasons = stage2ConditionConflicts(query, cardById.get(cand.id)!, knownPlatforms, knownRegions);
    if (reasons.length > 0) conflicts.push({ id: cand.id, reasons });
    else eligible.push(cand);
  }
  const selected = selectCitationsWithMargin(eligible, cardById);
  return {
    out: {
      candidates20: eligible,
      citations5: selected.citations5,
      aggregatedCount: null,
      abstained: selected.citations5.length === 0,
      latencyMs: outB.latencyMs + (performance.now() - t0),
    },
    diagnostic: { conflicts, oodReasons: selected.oodReasons, droppedByMargin: selected.droppedByMargin },
  };
}

function runC0Entity(
  query: BenchmarkQuery,
  outB: SystemRunOutput,
  cardById: ReadonlyMap<string, FactCard>,
  knownPlatforms: readonly string[],
  knownRegions: readonly string[],
): { out: SystemRunOutput; diagnostic: GateDiagnostic } {
  if (query.category === 'aggregation_completeness' && query.filters !== undefined) {
    return { out: { ...outB }, diagnostic: { conflicts: [], oodReasons: [], droppedByMargin: [] } };
  }
  const t0 = performance.now();
  const conflicts: Array<{ id: string; reasons: readonly string[] }> = [];
  const eligible: RankedCandidate[] = [];
  for (const cand of outB.candidates20) {
    const reasons = extendedEntityConflicts(query, cardById.get(cand.id)!, knownPlatforms, knownRegions);
    if (reasons.length > 0) conflicts.push({ id: cand.id, reasons });
    else eligible.push(cand);
  }
  const selected = selectCitationsWithMargin(eligible, cardById);
  return {
    out: {
      candidates20: eligible,
      citations5: selected.citations5,
      aggregatedCount: null,
      abstained: selected.citations5.length === 0,
      latencyMs: outB.latencyMs + (performance.now() - t0),
    },
    diagnostic: { conflicts, oodReasons: selected.oodReasons, droppedByMargin: selected.droppedByMargin },
  };
}

function pairedDelta(left: readonly PerQueryMetrics[], right: readonly PerQueryMetrics[], metric: MetricName) {
  const a: number[] = [];
  const b: number[] = [];
  for (let i = 0; i < left.length; i += 1) {
    const av = left[i]![metric];
    const bv = right[i]![metric];
    if (av !== null && bv !== null) {
      a.push(av);
      b.push(bv);
    }
  }
  return bootstrapDiffCI(a, b);
}

function deltaBlock(left: readonly PerQueryMetrics[], right: readonly PerQueryMetrics[]) {
  return {
    recall_at_20: pairedDelta(left, right, 'recall_at_20'),
    all_evidence_at_5: pairedDelta(left, right, 'all_evidence_at_5'),
    ndcg_at_5: pairedDelta(left, right, 'ndcg_at_5'),
    mrr: pairedDelta(left, right, 'mrr'),
    citation_precision: pairedDelta(left, right, 'citation_precision'),
    hard_neg_in_top5: pairedDelta(left, right, 'hard_neg_in_top5'),
    ood_false_positive: pairedDelta(left, right, 'ood_false_positive'),
  };
}

function compactSummary(summary: ReturnType<typeof summarize>) {
  return {
    recall_at_20: summary.recall_at_20,
    all_evidence_at_5: summary.all_evidence_at_5,
    ndcg_at_5: summary.ndcg_at_5,
    mrr: summary.mrr,
    citation_precision: summary.citation_precision,
    hard_neg_in_top5_rate: summary.hard_neg_in_top5_rate,
    ood_false_positive_rate: summary.ood_false_positive_rate,
    stale_misrecall_rate: summary.stale_misrecall_rate,
    state_agg_accuracy: summary.state_agg_accuracy,
    p50_latency_ms: summary.p50_latency_ms,
    p95_latency_ms: summary.p95_latency_ms,
    gold_missed_20_total: summary.gold_missed_20_total,
    gold_in_20_missed_5_total: summary.gold_in_20_missed_5_total,
  };
}

function assertStage1Fidelity(aRows: readonly PerQueryMetrics[], bRows: readonly PerQueryMetrics[], repoRoot: string): void {
  const frozenPath = join(repoRoot, 'docs', 'evidence', 'post-rag-stage1-ablation-20261216.json');
  if (!existsSync(frozenPath)) return;
  const frozen = JSON.parse(readFileSync(frozenPath, 'utf8')) as {
    benchmark_sha256: string;
    overall: { A_bm25f: ReturnType<typeof summarize>; B_plus_bi_encoder: ReturnType<typeof summarize> };
  };
  if (frozen.benchmark_sha256 !== EXPECTED_BENCHMARK_SHA256) throw new Error('Frozen Stage 1 benchmark digest mismatch');
  const current = { A: summarize(aRows), B: summarize(bRows) };
  for (const [arm, frozenSummary] of [['A', frozen.overall.A_bm25f], ['B', frozen.overall.B_plus_bi_encoder]] as const) {
    const currentSummary = current[arm];
    for (const metric of ['recall_at_20', 'all_evidence_at_5', 'ndcg_at_5', 'mrr', 'citation_precision', 'hard_neg_in_top5_rate', 'ood_false_positive_rate'] as const) {
      if (currentSummary[metric].mean !== frozenSummary[metric].mean) {
        throw new Error(`Stage 1 fidelity failure: ${arm}.${metric} ${currentSummary[metric].mean} != ${frozenSummary[metric].mean}`);
      }
    }
  }
}

export async function runC0Ablation(options: { readonly split?: 'dev' | 'test' } = {}) {
  const split = options.split ?? 'test';
  const scriptPath = fileURLToPath(import.meta.url);
  const repoRoot = join(dirname(scriptPath), '..', '..');
  const benchmarkPath = join(repoRoot, 'test', 'fixtures', 'post-rag-ablation', 'benchmark.json');
  const benchmark = JSON.parse(readFileSync(benchmarkPath, 'utf8')) as FrozenPostRagBenchmark;
  if (benchmark.benchmark_sha256 !== EXPECTED_BENCHMARK_SHA256) {
    throw new Error('Benchmark content digest changed; refusing C0 ablation');
  }

  const cards = benchmark.cards.filter((c) => c.split === split);
  const queries = benchmark.queries.filter((q) => q.split === split);
  const cardById = new Map(cards.map((c) => [c.id, c]));
  const knownPlatforms = [...new Set(cards.map((c) => c.platform).filter((v) => v !== '全渠道'))].sort();
  const knownRegions = [...new Set(cards.map((c) => c.region).filter((v) => v !== '全国'))].sort();
  const bm25f = new PostRagBm25fIndex(cards);

  try {
    const cardEmbed = await embedTextsWithCache(
      cards.map((c) => ({ key: `${EMBED_MODEL}:${c.content_digest}`, text: canonicalVectorText(c) })),
      EMBED_MODEL,
      join(tmpdir(), 'ano-post-rag-ablation-vectors.json'),
    );
    const cardVectors = new Map<string, number[]>();
    for (const c of cards) cardVectors.set(c.id, cardEmbed.vectors.get(`${EMBED_MODEL}:${c.content_digest}`)!);

    await embedQueryLive('预热查询', EMBED_MODEL);

    const arms: readonly ArmKey[] = ['A', 'B', 'C0', 'C0_margin', 'C0_entity'];
    const outputs: Record<ArmKey, SystemRunOutput[]> = { A: [], B: [], C0: [], C0_margin: [], C0_entity: [] };
    const metrics: Record<ArmKey, PerQueryMetrics[]> = { A: [], B: [], C0: [], C0_margin: [], C0_entity: [] };
    const diagnostics: Record<'C0' | 'C0_margin' | 'C0_entity', GateDiagnostic[]> = { C0: [], C0_margin: [], C0_entity: [] };

    for (const q of queries) {
      const a = runSystemA(q, cards, cardById, bm25f);
      const qEmb = await embedQueryLive(q.query, EMBED_MODEL);
      const b = runSystemB(q, qEmb.vector, qEmb.ms, cards, cardById, cardVectors, bm25f);
      const c0 = runC0Exact(q, b, cardById, knownPlatforms, knownRegions);
      const c0m = runC0Margin(q, b, cardById, knownPlatforms, knownRegions);
      const c0e = runC0Entity(q, b, cardById, knownPlatforms, knownRegions);

      outputs.A.push(a);
      outputs.B.push(b);
      outputs.C0.push(c0.out);
      outputs.C0_margin.push(c0m.out);
      outputs.C0_entity.push(c0e.out);
      diagnostics.C0.push(c0.diagnostic);
      diagnostics.C0_margin.push(c0m.diagnostic);
      diagnostics.C0_entity.push(c0e.diagnostic);

      for (const arm of arms) {
        const out = outputs[arm][outputs[arm].length - 1]!;
        metrics[arm].push(scoreQuery(q, out, cardById));
      }
    }

    if (split === 'test') assertStage1Fidelity(metrics.A, metrics.B, repoRoot);

    const categories: readonly BenchmarkCategory[] = [
      'zero_lexical_synonym',
      'near_template_disambiguation',
      'negation_number_unit_model',
      'historical_as_of',
      'aggregation_completeness',
      'multi_hop_reasoning',
      'unanswerable_ood',
    ];

    const overall: Record<string, unknown> = {};
    for (const arm of arms) overall[arm] = compactSummary(summarize(metrics[arm]));

    const byCategory: Record<string, unknown> = {};
    for (const cat of categories) {
      const block: Record<string, unknown> = {};
      for (const arm of arms) {
        block[arm] = compactSummary(summarize(metrics[arm].filter((r) => r.category === cat)));
      }
      byCategory[cat] = block;
    }

    const residualFailures = queries
      .map((q, i) => ({ q, m: metrics.C0_entity[i]!, out: outputs.C0_entity[i]!, diag: diagnostics.C0_entity[i]! }))
      .filter(({ m }) => m.gold_missed_20 > 0 || m.gold_in_20_missed_5 > 0 || m.hard_neg_in_top5 === 1 || m.ood_false_positive === 1 || (m.citation_precision !== null && m.citation_precision < 1))
      .map(({ q, m, out, diag }) => ({
        query_id: q.id,
        category: q.category,
        gold_ids: q.gold_ids,
        forbidden_ids: q.forbidden_ids,
        citations5: out.citations5,
        metrics: {
          ndcg_at_5: m.ndcg_at_5,
          mrr: m.mrr,
          citation_precision: m.citation_precision,
          hard_neg_in_top5: m.hard_neg_in_top5,
          ood_false_positive: m.ood_false_positive,
          gold_in_20_missed_5: m.gold_in_20_missed_5,
        },
        conflicts_count: diag.conflicts.length,
        ood_reasons: diag.oodReasons,
      }));

    return {
      schema: 'ano.post-rag-ablation-c0/1',
      run_at: new Date().toISOString(),
      benchmark_sha256: benchmark.benchmark_sha256,
      benchmark_file_sha256: sha256(readFileSync(benchmarkPath, 'utf8')),
      script_sha256: sha256(readFileSync(scriptPath, 'utf8')),
      split,
      model: EMBED_MODEL,
      cards_evaluated: cards.length,
      queries_evaluated: queries.length,
      peak_rss_mb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
      overall,
      paired_deltas: {
        C0_minus_B: deltaBlock(metrics.B, metrics.C0),
        C0_margin_minus_B: deltaBlock(metrics.B, metrics.C0_margin),
        C0_entity_minus_B: deltaBlock(metrics.B, metrics.C0_entity),
        C0_entity_minus_C0: deltaBlock(metrics.C0, metrics.C0_entity),
      },
      by_category: byCategory,
      residual_imperfect_C0_entity: residualFailures,
      per_query: queries.map((q, i) => ({
        query_id: q.id,
        category: q.category,
        A: { citations: outputs.A[i]!.citations5, metrics: metrics.A[i] },
        B: { citations: outputs.B[i]!.citations5, metrics: metrics.B[i] },
        C0: { citations: outputs.C0[i]!.citations5, metrics: metrics.C0[i], diagnostic: diagnostics.C0[i] },
        C0_margin: { citations: outputs.C0_margin[i]!.citations5, metrics: metrics.C0_margin[i], diagnostic: diagnostics.C0_margin[i] },
        C0_entity: { citations: outputs.C0_entity[i]!.citations5, metrics: metrics.C0_entity[i], diagnostic: diagnostics.C0_entity[i] },
      })),
    };
  } finally {
    bm25f.close();
  }
}

if (isDirectInvocation(process.argv[1], import.meta.url)) {
  const split = process.argv[2] === 'dev' ? 'dev' : 'test';
  const report = await runC0Ablation({ split });
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const outPath = join(repoRoot, 'docs', 'evidence', `post-rag-c0-ablation-${split}-20261216.json`);
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    saved: outPath,
    split,
    benchmark_sha256: report.benchmark_sha256,
    overall: report.overall,
    paired_deltas: report.paired_deltas,
    residual_imperfect_C0_entity_count: report.residual_imperfect_C0_entity.length,
    residual_imperfect_C0_entity: report.residual_imperfect_C0_entity,
  }, null, 2));
}
