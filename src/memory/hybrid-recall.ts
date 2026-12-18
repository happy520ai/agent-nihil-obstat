import {
  computeEvidenceDigest,
  type ProbeEvidenceFingerprint,
} from './probe-contract.ts';
import type { MemoryStagingStore } from './staging-store.ts';
import type { HistoryStore } from './store.ts';
import { tokenizeText } from './tokenizer.ts';
import type { VectorSidecarIndex } from './vector-sidecar.ts';

export type RecallLaneName = 'lexical' | 'structure' | 'vector';

/** Multi-domain tagging: memory / business / skills / tools / mcp / plugins. */
export type RecallDomainName = 'memory' | 'business' | 'skills' | 'tools' | 'mcp' | 'plugins';

export const RECALL_DOMAINS: readonly RecallDomainName[] = ['memory', 'business', 'skills', 'tools', 'mcp', 'plugins'];

export function isRecallDomainName(value: string): value is RecallDomainName {
  return (RECALL_DOMAINS as readonly string[]).includes(value);
}

export interface HybridCandidateRecord {
  readonly id: string;
  readonly text: string;
  readonly files?: readonly string[];
  readonly symbols?: readonly string[];
  readonly status?: 'active' | 'superseded' | 'conflicted' | 'retracted';
  readonly visibility?: 'visible' | 'inactive' | 'hidden';
  readonly anchorFreshness?: 'fresh' | 'stale' | 'unknown';
  readonly contentDigest?: string;
  readonly eligibility?: 'governed' | 'legacy_unreviewed' | 'unknown';
  readonly fingerprint?: ProbeEvidenceFingerprint;
  readonly domains?: readonly RecallDomainName[];
}

export interface HybridRecallRequest {
  readonly query: string;
  readonly topK?: number;
  readonly rrfK?: number;
  readonly temporalMode?: 'CURRENT' | 'HISTORICAL';
  readonly structureTargetFiles?: readonly string[];
  readonly structureTargetSymbols?: readonly string[];
  readonly weights?: Partial<Record<RecallLaneName, number>>;
  readonly lowConfidenceThreshold?: number;
  /** Restrict candidates to these domains; 'all' or omission keeps every domain. */
  readonly domains?: readonly RecallDomainName[];
  /** Per-domain multipliers applied to fused RRF scores for joint multi-domain ranking. */
  readonly domainWeights?: Partial<Record<RecallDomainName, number>>;
}

export interface HybridRecallHit {
  readonly id: string;
  readonly rrfScore: number;
  readonly confidence: number;
  readonly confidenceBasis: string;
  readonly eligibility: 'governed' | 'legacy_unreviewed' | 'unknown';
  readonly reviewStatus: 'pass' | 'needs_review';
  readonly lanes: readonly RecallLaneName[];
  readonly laneRanks: Partial<Record<RecallLaneName, number>>;
  readonly domains: readonly RecallDomainName[];
}

export interface HybridRecallResponse {
  readonly hits: readonly HybridRecallHit[];
  readonly evidenceDigest: string | null;
  readonly filteredCounts: {
    readonly quarantined: number;
    readonly stale: number;
    readonly supersededOrHidden: number;
    readonly domainsFiltered: number;
  };
  readonly vectorDegraded: boolean;
  readonly vectorProvider?: string;
}

function isEligibleForCurrent(
  record: HybridCandidateRecord,
  temporalMode: 'CURRENT' | 'HISTORICAL',
  stagingStore?: MemoryStagingStore,
): { ok: true } | { ok: false; reason: 'quarantined' | 'stale' | 'superseded' } {
  if (record.contentDigest !== undefined && stagingStore?.isQuarantinedDigest(record.contentDigest)) {
    return { ok: false, reason: 'quarantined' };
  }
  if (temporalMode === 'CURRENT') {
    if (record.visibility === 'inactive' || record.visibility === 'hidden') {
      return { ok: false, reason: 'superseded' };
    }
    if (record.status === 'superseded' || record.status === 'retracted') {
      return { ok: false, reason: 'superseded' };
    }
    if (record.anchorFreshness === 'stale') {
      return { ok: false, reason: 'stale' };
    }
  }
  return { ok: true };
}

function structureMatchScore(
  record: HybridCandidateRecord,
  queryTokens: ReadonlySet<string>,
  targetFiles: ReadonlySet<string>,
  targetSymbols: ReadonlySet<string>,
): number {
  let score = 0;
  for (const file of record.files ?? []) {
    if (targetFiles.has(file)) score += 2.0;
    else {
      for (const tok of tokenizeText(file)) {
        if (queryTokens.has(tok)) score += 0.6;
      }
    }
  }
  for (const sym of record.symbols ?? []) {
    if (targetSymbols.has(sym)) score += 2.5;
    else {
      for (const tok of tokenizeText(sym)) {
        if (queryTokens.has(tok)) score += 0.8;
      }
    }
  }
  return score;
}

export function fuseReciprocalRank(
  lanes: Readonly<Record<RecallLaneName, readonly string[]>>,
  options: {
    readonly rrfK?: number;
    readonly weights?: Partial<Record<RecallLaneName, number>>;
  } = {},
): Array<{ readonly id: string; readonly rrfScore: number; readonly lanes: readonly RecallLaneName[]; readonly laneRanks: Partial<Record<RecallLaneName, number>> }> {
  const k = options.rrfK ?? 60;
  if (!Number.isSafeInteger(k) || k < 1) throw new RangeError('rrfK must be a positive integer');
  const weights: Record<RecallLaneName, number> = {
    lexical: options.weights?.lexical ?? 1.0,
    structure: options.weights?.structure ?? 0.9,
    vector: options.weights?.vector ?? 1.0,
  };
  const byId = new Map<string, { score: number; lanes: RecallLaneName[]; ranks: Partial<Record<RecallLaneName, number>> }>();

  for (const laneName of ['lexical', 'structure', 'vector'] as const) {
    const ids = lanes[laneName];
    const weight = weights[laneName];
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i]!;
      const rank = i + 1;
      const contrib = weight / (k + rank);
      let entry = byId.get(id);
      if (!entry) {
        entry = { score: 0, lanes: [], ranks: {} };
        byId.set(id, entry);
      }
      entry.score += contrib;
      if (!entry.lanes.includes(laneName)) {
        entry.lanes.push(laneName);
        entry.ranks[laneName] = rank;
      }
    }
  }

  return [...byId.entries()]
    .map(([id, entry]) => ({
      id,
      rrfScore: Number(entry.score.toFixed(8)),
      lanes: entry.lanes,
      laneRanks: entry.ranks,
    }))
    .sort((a, b) => b.rrfScore - a.rrfScore || a.id.localeCompare(b.id));
}

/**
 * Three-way RRF hybrid recall (FTS5 lexical + structure closure + optional
 * vector sidecar) followed by four-zone / freshness / evidence-digest gating.
 */
export async function hybridRecall(
  request: HybridRecallRequest,
  sources: {
    readonly records: readonly HybridCandidateRecord[];
    readonly historyStore?: HistoryStore;
    readonly vectorSidecar?: VectorSidecarIndex;
    readonly stagingStore?: MemoryStagingStore;
  },
): Promise<HybridRecallResponse> {
  const topK = request.topK ?? 5;
  const rrfK = request.rrfK ?? 60;
  const temporalMode = request.temporalMode ?? 'CURRENT';
  const threshold = request.lowConfidenceThreshold ?? 0.35;
  const domainFilter = (request.domains ?? ['all'] as readonly string[])
    .filter((d) => d === 'all' || isRecallDomainName(d));

  const byId = new Map<string, HybridCandidateRecord>();
  const filteredCounts = { quarantined: 0, stale: 0, supersededOrHidden: 0, domainsFiltered: 0 };
  const eligibleIds = new Set<string>();

  for (const record of sources.records) {
    byId.set(record.id, record);
    if (domainFilter[0] !== 'all') {
      const domains = record.domains ?? [];
      if (!domains.some((d) => domainFilter.includes(d))) {
        filteredCounts.domainsFiltered += 1;
        continue;
      }
    }
    const gate = isEligibleForCurrent(record, temporalMode, sources.stagingStore);
    if (gate.ok) {
      eligibleIds.add(record.id);
    } else if (gate.reason === 'quarantined') {
      filteredCounts.quarantined += 1;
    } else if (gate.reason === 'stale') {
      filteredCounts.stale += 1;
    } else {
      filteredCounts.supersededOrHidden += 1;
    }
  }

  // 1. Lexical lane (FTS5 via HistoryStore if provided, plus token fallback)
  const lexicalIds: string[] = [];
  if (sources.historyStore) {
    const fts = sources.historyStore.recall({ keyword: request.query, limit: Math.max(topK * 3, 20) });
    for (const hit of fts.hits) {
      if (eligibleIds.has(hit.id)) lexicalIds.push(hit.id);
    }
  }
  const qTokens = new Set(tokenizeText(request.query));
  if (qTokens.size > 0) {
    const scoredLex: Array<{ id: string; overlap: number }> = [];
    for (const id of eligibleIds) {
      if (lexicalIds.includes(id)) continue;
      const rec = byId.get(id)!;
      const recTokens = new Set(tokenizeText(rec.text));
      let overlap = 0;
      for (const tok of qTokens) if (recTokens.has(tok)) overlap += 1;
      if (overlap > 0) scoredLex.push({ id, overlap });
    }
    scoredLex.sort((a, b) => b.overlap - a.overlap || a.id.localeCompare(b.id));
    for (const item of scoredLex) lexicalIds.push(item.id);
  }

  // 2. Structure lane (files/symbols closure)
  const targetFiles = new Set(request.structureTargetFiles ?? []);
  const targetSymbols = new Set(request.structureTargetSymbols ?? []);
  const scoredStruct: Array<{ id: string; score: number }> = [];
  for (const id of eligibleIds) {
    const score = structureMatchScore(byId.get(id)!, qTokens, targetFiles, targetSymbols);
    if (score > 0) scoredStruct.push({ id, score });
  }
  scoredStruct.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const structureIds = scoredStruct.map((item) => item.id);

  // 3. Vector sidecar lane (optional)
  let vectorIds: string[] = [];
  let vectorDegraded = false;
  let vectorProvider: string | undefined;
  if (sources.vectorSidecar && sources.vectorSidecar.enabled) {
    const vecRes = await sources.vectorSidecar.search(request.query, Math.max(topK * 3, 15));
    vectorDegraded = vecRes.degraded || !sources.vectorSidecar.providerAvailable;
    vectorProvider = vecRes.provider;
    vectorIds = vecRes.hits.map((h) => h.id).filter((id) => eligibleIds.has(id));
  }

  const fused = fuseReciprocalRank(
    { lexical: lexicalIds, structure: structureIds, vector: vectorIds },
    { rrfK, ...(request.weights === undefined ? {} : { weights: request.weights }) },
  );

  // Joint multi-domain ranking: a record's strongest configured domain weight
  // scales its fused RRF score, so domain-filtered candidates rank within one
  // shared fused order. A plain fused ranking is preserved when no weights
  // are configured (all defaults are 1.0).
  const domainWeights: Record<RecallDomainName, number> = {
    memory: request.domainWeights?.memory ?? 1.0,
    business: request.domainWeights?.business ?? 1.0,
    skills: request.domainWeights?.skills ?? 1.0,
    tools: request.domainWeights?.tools ?? 1.0,
    mcp: request.domainWeights?.mcp ?? 1.0,
    plugins: request.domainWeights?.plugins ?? 1.0,
  };

  const fusedRanked = fused
    .map((item) => {
      const record = byId.get(item.id)!;
      const domains = record.domains ?? [];
      const domainBoost = domains.reduce((best, d) => Math.max(best, domainWeights[d] ?? 1.0), 1.0);
      return { item, domains, domainBoost };
    })
    .sort((a, b) =>
      b.item.rrfScore * b.domainBoost - a.item.rrfScore * a.domainBoost || a.item.id.localeCompare(b.item.id),
    )
    .slice(0, topK);

  const weights = {
    lexical: request.weights?.lexical ?? 1.0,
    structure: request.weights?.structure ?? 0.9,
    vector: request.weights?.vector ?? 1.0,
  };
  const maxPossibleRrf = (weights.lexical + weights.structure + weights.vector) / (rrfK + 1);

  const hits: HybridRecallHit[] = fusedRanked.map(({ item, domains }) => {
    const record = byId.get(item.id)!;
    const eligibility = record.eligibility ?? 'unknown';
    const confidence = Number(Math.min(1, item.rrfScore / maxPossibleRrf).toFixed(4));
    const reviewStatus: 'pass' | 'needs_review' = eligibility !== 'governed' || confidence < threshold ? 'needs_review' : 'pass';
    return {
      id: item.id,
      rrfScore: item.rrfScore,
      confidence,
      confidenceBasis: item.lanes.join('+'),
      eligibility,
      reviewStatus,
      lanes: item.lanes,
      laneRanks: item.laneRanks,
      domains,
    };
  });

  const fingerprints = hits
    .map((h) => byId.get(h.id)?.fingerprint)
    .filter((fp): fp is ProbeEvidenceFingerprint => fp !== undefined);
  const evidenceDigest = fingerprints.length > 0 ? computeEvidenceDigest(fingerprints) : null;

  return { hits, evidenceDigest, filteredCounts, vectorDegraded, ...(vectorProvider === undefined ? {} : { vectorProvider }) };
}
