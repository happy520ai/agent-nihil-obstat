import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isDirectInvocation } from '../../src/core/paths.ts';
import { judgeEvidence } from '../../src/memory/evidence-judge.ts';
import {
  EvidenceRetrievalOrchestrator,
  type EvidenceJudgeProvider,
  type EvidenceRetrievalCandidate,
  type EvidenceRetrievalReport,
  type EvidenceRetriever,
  type ExpansionTermExtractor,
  type StructureKeyExtractor,
} from '../../src/memory/evidence-retrieval.ts';
import { KnowledgeIndex, type KnowledgeSourceInput } from '../../src/memory/knowledge-index.ts';
import { tokenizeText } from '../../src/memory/tokenizer.ts';

/**
 * M42-05 (T-276): same-corpus ablation benchmark for the evidence-retrieval
 * pipeline. Runs four configurations over ONE deterministic synthetic corpus,
 * the SAME questions and the SAME gold evidence sets (see
 * test/fixtures/evidence-retrieval/manifest.json):
 *
 *   a. BM25/FTS-only            — KnowledgeIndex.search (SQLite FTS5 bm25)
 *   b. 3-lane hybrid RRF       — orchestrator, maxRounds=1, permissive judge
 *   c. RRF + 1 expansion round  — orchestrator, maxRounds=2 + extractors,
 *                                  permissive judge (isolates expansion effect)
 *   d. RRF + judge + expansion  — orchestrator, maxRounds=2 + extractors +
 *                                  the real local rule judge (T-273)
 *
 * Hard boundaries: synthetic fixture corpus only (never a real app.db), no
 * external services, no network (the vector lane is a documented deterministic
 * token-overlap stand-in), no monetary cost is fabricated — the judge is local,
 * so cost is 0 and pricing is "none".
 */

interface ManifestSlice {
  readonly slice_id: string;
  readonly text: string;
  readonly locator: string;
  readonly status: string;
  readonly files: readonly string[];
  readonly symbols: readonly string[];
  readonly evidence_payload: string;
}
interface ManifestSource {
  readonly source_key: string;
  readonly source_ref: string;
  readonly source_digest: string;
  readonly captured_at: string;
  readonly slices: readonly ManifestSlice[];
}
interface ManifestQuestion {
  readonly id: string;
  readonly query: string;
  readonly gold_slice_ids: readonly string[];
}
interface Manifest {
  readonly schemaVersion: number;
  readonly synthetic: boolean;
  readonly project_scope: string;
  readonly sources: readonly ManifestSource[];
  readonly questions: readonly ManifestQuestion[];
  readonly hashes: {
    readonly slices: Readonly<Record<string, string>>;
    readonly manifest: string;
  };
}

const REPO_ROOT = join(dirname(decodeURIComponent(new URL(import.meta.url).pathname.replace(/^\//u, ''))), '..', '..');

function loadManifest(): Manifest {
  const raw = readFileSync(join(REPO_ROOT, 'test', 'fixtures', 'evidence-retrieval', 'manifest.json'), 'utf8');
  return JSON.parse(raw) as Manifest;
}

const manifest = loadManifest();
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const CANDIDATE_PREFIX = 'slice-';
const candidateIdOf = (sliceId: string): string => `${CANDIDATE_PREFIX}${sliceId}`;
const sliceIdOf = (candidateId: string): string => candidateId.startsWith(CANDIDATE_PREFIX) ? candidateId.slice(CANDIDATE_PREFIX.length) : '';

interface CorpusSlice extends ManifestSlice {
  readonly source_key: string;
}
const slices: readonly CorpusSlice[] = manifest.sources.flatMap((source) =>
  source.slices.map((slice) => ({ ...slice, source_key: source.source_key })),
);
const sliceById = new Map<string, CorpusSlice>(slices.map((slice) => [slice.slice_id, slice]));
if (manifest.synthetic !== true) throw new Error('evidence-retrieval benchmark requires the synthetic manifest');
for (const [sliceId, digest] of Object.entries(manifest.hashes.slices)) {
  const slice = sliceById.get(sliceId);
  if (slice === undefined) throw new Error(`manifest slice hash for unknown slice ${sliceId}`);
  if (sha256(slice.text) !== digest) throw new Error(`manifest slice hash mismatch for ${sliceId}`);
}
if (sha256(JSON.stringify({ sources: manifest.sources, questions: manifest.questions })) !== manifest.hashes.manifest) {
  throw new Error('manifest self-hash mismatch');
}

const NOW = '2026-12-13T00:00:00.000Z';
const TOP_K = 10;
const CANDIDATE_BUDGET = 16;

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number((sorted[idx] ?? 0).toFixed(3));
}

function toIndexSlice(slice: ManifestSlice, source: ManifestSource): KnowledgeSourceInput['slices'][number] {
  return {
    slice_id: slice.slice_id,
    source_ref: source.source_ref,
    source_digest: source.source_digest,
    text: slice.text,
    locator: slice.locator,
    captured_at: source.captured_at,
    valid_from: NOW,
    valid_to: null,
    status: slice.status as 'active' | 'superseded' | 'revoked' | 'archived',
  };
}

function buildIndexSources(): readonly KnowledgeSourceInput[] {
  return manifest.sources.map((source) => ({
    source_key: source.source_key,
    source_ref: source.source_ref,
    source_digest: source.source_digest,
    captured_at: source.captured_at,
    slices: source.slices.map((slice) => toIndexSlice(slice, source)),
  }));
}

/** Round-aware query: expansion terms discovered in earlier rounds are appended. */
function expandedQuery(request: { readonly query: string; readonly expansionTerms?: readonly string[] }): string {
  const terms = request.expansionTerms ?? [];
  return terms.length === 0 ? request.query : `${request.query} ${terms.join(' ')}`;
}

/**
 * Structure lane: deterministic files/symbols closure score (mirrors hybrid-recall
 * structure scoring), PLUS the round-2 structure keys extracted from earlier hits:
 * a candidate whose file stem matches an extracted key scores 1.0. This is how
 * evidence-guided expansion reaches a second-hop slice that shares no token with
 * the query (the designed q12 ablation pair).
 */
function structureScore(
  query: string,
  slice: CorpusSlice,
  structureKeys: readonly string[] | undefined,
): number {
  const queryTokens = new Set(tokenizeText(query));
  let score = 0;
  for (const file of slice.files) {
    for (const token of tokenizeText(file)) if (queryTokens.has(token)) score += 0.6;
  }
  for (const symbol of slice.symbols) {
    for (const token of tokenizeText(symbol)) if (queryTokens.has(token)) score += 0.8;
  }
  if (structureKeys !== undefined) {
    for (const file of slice.files) {
      const stem = file.split('/').pop()?.replace(/\.[^.]+$/, '') ?? '';
      if (stem.length > 0 && structureKeys.includes(stem)) score += 1.0;
    }
  }
  return score;
}

/** Deterministic token-overlap stand-in for the vector lane (no embedding service). */
function vectorOverlap(query: string, slice: CorpusSlice): number {
  const queryTokens = new Set(tokenizeText(query));
  if (queryTokens.size === 0) return 0;
  let hits = 0;
  for (const token of tokenizeText(`${slice.text} ${slice.files.join(' ')} ${slice.symbols.join(' ')}`)) {
    if (queryTokens.has(token)) hits += 1;
  }
  return hits / queryTokens.size;
}

function toCandidate(slice: CorpusSlice): EvidenceRetrievalCandidate {
  const digest = manifest.hashes.slices[slice.slice_id];
  const file = slice.files[0];
  return {
    id: candidateIdOf(slice.slice_id),
    text: slice.text,
    ...(file === undefined ? {} : { file }),
    symbols: slice.symbols,
    ...(digest === undefined ? {} : { digest }),
  };
}

/** Lexical lane backed by the real SQLite FTS5 index (same backend as config a). */
function makeLexicalRetriever(index: KnowledgeIndex): EvidenceRetriever {
  return {
    kind: 'lexical',
    retrieve: async (request) => {
      const hits = index.search(expandedQuery(request), { limit: Math.max(TOP_K * 3, 20), now: NOW });
      const found = hits
        .map((hit) => sliceById.get(hit.slice_id))
        .filter((slice): slice is CorpusSlice => slice !== undefined);
      return found.map(toCandidate);
    },
  };
}

function makeStructureRetriever(): EvidenceRetriever {
  return {
    kind: 'structure',
    retrieve: async (request) => {
      const scored = slices
        .map((slice) => ({ slice, score: structureScore(expandedQuery(request), slice, request.structureKeys) }))
        .filter((entry) => entry.score > 0)
        .sort((left, right) => right.score - left.score || left.slice.slice_id.localeCompare(right.slice.slice_id))
        .slice(0, Math.max(TOP_K * 3, 20));
      return scored.map((entry) => toCandidate(entry.slice));
    },
  };
}

function makeVectorRetriever(): EvidenceRetriever {
  return {
    kind: 'vector',
    retrieve: async (request) => {
      const scored = slices
        .map((slice) => ({ slice, score: vectorOverlap(expandedQuery(request), slice) }))
        .filter((entry) => entry.score > 0)
        .sort((left, right) => right.score - left.score || left.slice.slice_id.localeCompare(right.slice.slice_id))
        .slice(0, Math.max(TOP_K * 3, 20));
      return scored.map((entry) => toCandidate(entry.slice));
    },
  };
}

/** Expansion terms: the ref-<topic> tokens that link slices into the next hop. */
const expansionExtractor: ExpansionTermExtractor = {
  extract: ({ candidate }): readonly string[] => {
    const terms: string[] = [];
    for (const match of candidate.text.matchAll(/ref-[a-z0-9-]+/gu)) {
      const term = match[0]!.toLowerCase();
      if (!terms.includes(term)) terms.push(term);
    }
    return terms.slice(0, 32);
  },
};

const structureKeyExtractor: StructureKeyExtractor = {
  extract: ({ candidate }): readonly string[] => {
    const keys: string[] = [];
    if (candidate.file !== undefined) {
      const key = candidate.file.split('/').pop()?.replace(/\.[^.]+$/, '') ?? '';
      if (key.length > 0 && !keys.includes(key)) keys.push(key);
    }
    return keys.slice(0, 32);
  },
};

/** Permissive judge: accepts everything so the judge gate cannot confound config b/c. */
const permissiveJudge: EvidenceJudgeProvider = {
  judge: async (): Promise<'accepted' | 'abstain' | 'rejected'> => 'accepted',
};

/** Real local rule judge (T-273): necessary -> accepted, uncertain -> abstain, else rejected. */
const localRuleJudge: EvidenceJudgeProvider = {
  judge: async (request): Promise<'accepted' | 'abstain' | 'rejected'> => {
    const slice = sliceById.get(sliceIdOf(request.candidate.id));
    if (slice === undefined) return 'abstain';
    const file = slice.files[0] ?? 'docs/links/unknown.md';
    const evidence = [{
      id: slice.slice_id,
      projectScope: manifest.project_scope,
      file,
      payload: slice.evidence_payload,
      digest: sha256(slice.evidence_payload),
      observedAt: NOW,
    }];
    const judgment = await judgeEvidence({
      candidate: {
        candidateId: request.candidate.id,
        text: request.candidate.text,
        scope: manifest.project_scope,
        evidenceIds: [slice.slice_id],
        contradictingEvidenceIds: [],
        observedAt: NOW,
        source: { file },
      },
      evidence,
    }, { now: NOW });
    if (judgment.outcome === 'necessary') return 'accepted';
    if (judgment.outcome === 'uncertain') return 'abstain';
    return 'rejected';
  },
};

type ConfigName = 'bm25-fts-only' | 'hybrid-rrf' | 'rrf-expansion' | 'rrf-judge-expansion';

interface QuestionMetrics {
  readonly question: string;
  readonly retrievedIds: readonly string[];
  readonly goldSliceIds: readonly string[];
  readonly firstGoldRank: number | null;
  readonly allGoldInTop10: boolean;
}

interface ConfigMetrics {
  readonly config: ConfigName;
  readonly recallAt5: number;
  readonly recallAt10: number;
  readonly mrr: number;
  readonly allEvidenceAt10: number;
  readonly questionsHit: number;
  readonly totalQuestions: number;
  readonly judgeCalls: number;
  readonly judgeAbstain: number;
  readonly judgeReject: number;
  readonly expansionTermination: string;
  readonly latencyMs: { readonly p50: number; readonly p95: number; readonly max: number };
  readonly perQuestion: readonly QuestionMetrics[];
}

interface IndexMetrics {
  readonly buildMs: number;
  readonly storageBytes: number;
  readonly sliceCount: number;
  readonly sourceCount: number;
}

interface BenchmarkRun {
  readonly configs: readonly ConfigMetrics[];
  readonly index: IndexMetrics;
  readonly cost: { readonly local: boolean; readonly cost: number; readonly pricing: 'none'; readonly note: string };
  readonly judgeProvider: string;
}

function scoreQuestion(question: ManifestQuestion, retrievedIds: readonly string[]): QuestionMetrics {
  const gold = question.gold_slice_ids.map(candidateIdOf);
  const top = retrievedIds.slice(0, TOP_K);
  const firstGoldRank = gold.findIndex((id) => top.includes(id));
  return {
    question: question.id,
    retrievedIds: top,
    goldSliceIds: question.gold_slice_ids,
    firstGoldRank: firstGoldRank === -1 ? null : firstGoldRank + 1,
    allGoldInTop10: gold.every((id) => top.includes(id)),
  };
}

function aggregate(
  config: ConfigName,
  perQuestion: readonly QuestionMetrics[],
  judgeCalls: number,
  judgeAbstain: number,
  judgeReject: number,
  termination: string,
  latencies: readonly number[],
): ConfigMetrics {
  const total = perQuestion.length;
  const recallAt5 = perQuestion.filter((q) => (q.firstGoldRank ?? Infinity) <= 5).length / total;
  const recallAt10 = perQuestion.filter((q) => q.firstGoldRank !== null).length / total;
  const mrr = perQuestion.reduce((sum, q) => sum + (q.firstGoldRank === null ? 0 : 1 / q.firstGoldRank), 0) / total;
  const allEvidenceAt10 = perQuestion.filter((q) => q.allGoldInTop10).length / total;
  return {
    config,
    recallAt5: Number(recallAt5.toFixed(4)),
    recallAt10: Number(recallAt10.toFixed(4)),
    mrr: Number(mrr.toFixed(4)),
    allEvidenceAt10: Number(allEvidenceAt10.toFixed(4)),
    questionsHit: perQuestion.filter((q) => q.firstGoldRank !== null).length,
    totalQuestions: total,
    judgeCalls,
    judgeAbstain,
    judgeReject,
    expansionTermination: termination,
    latencyMs: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      max: latencies.length === 0 ? 0 : Math.max(...latencies),
    },
    perQuestion,
  };
}

async function runOrchestratorConfig(
  config: ConfigName,
  index: KnowledgeIndex,
  judge: EvidenceJudgeProvider,
  maxRounds: number,
  withExtractors: boolean,
): Promise<ConfigMetrics> {
  const orchestrator = new EvidenceRetrievalOrchestrator({
    maxRounds,
    candidateBudget: CANDIDATE_BUDGET,
    topK: TOP_K,
  });
  const retrievers: EvidenceRetriever[] = [
    makeLexicalRetriever(index),
    makeStructureRetriever(),
    makeVectorRetriever(),
  ];
  const perQuestion: QuestionMetrics[] = [];
  const latencies: number[] = [];
  let judgeCalls = 0;
  let judgeAbstain = 0;
  let judgeReject = 0;
  const terminations = new Set<string>();
  for (const question of manifest.questions) {
    const started = performance.now();
    const report: EvidenceRetrievalReport = await orchestrator.produce({
      query: question.query,
      retrievers,
      judge,
      ...(withExtractors ? { expansionTerms: expansionExtractor, structureKeys: structureKeyExtractor } : {}),
    });
    latencies.push(performance.now() - started);
    judgeCalls += report.counts.judgeCalls;
    judgeAbstain += report.counts.judgeAbstain;
    judgeReject += report.counts.judgeReject;
    terminations.add(report.expansion.termination);
    perQuestion.push(scoreQuestion(question, report.hits.map((hit) => hit.id)));
  }
  return aggregate(config, perQuestion, judgeCalls, judgeAbstain, judgeReject, [...terminations].join('|'), latencies);
}

async function runBm25Config(index: KnowledgeIndex): Promise<ConfigMetrics> {
  const perQuestion: QuestionMetrics[] = [];
  const latencies: number[] = [];
  for (const question of manifest.questions) {
    const started = performance.now();
    const hits = index.search(question.query, { limit: TOP_K, now: NOW });
    latencies.push(performance.now() - started);
    perQuestion.push(scoreQuestion(question, hits.map((hit) => candidateIdOf(hit.slice_id))));
  }
  return aggregate('bm25-fts-only', perQuestion, 0, 0, 0, 'n/a', latencies);
}

export async function runEvidenceRetrievalBenchmark(): Promise<BenchmarkRun> {
  const workRoot = mkdtempSync(join(tmpdir(), 'ano-m42-retrieval-'));
  try {
    const index = KnowledgeIndex.open(workRoot);
    try {
      return await measureWithIndex(index);
    } finally {
      index.close();
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
}

async function measureWithIndex(index: KnowledgeIndex): Promise<BenchmarkRun> {
  const indexSources = buildIndexSources();
  const buildStarted = performance.now();
  const stats = index.rebuild(indexSources);
  const buildMs = Number((performance.now() - buildStarted).toFixed(3));
  const indexMetrics: IndexMetrics = {
    buildMs,
    storageBytes: stats.storage_bytes,
    sliceCount: stats.slice_count,
    sourceCount: stats.source_count,
  };

  const bm25 = await runBm25Config(index);
  const hybrid = await runOrchestratorConfig('hybrid-rrf', index, permissiveJudge, 1, false);
  const expansion = await runOrchestratorConfig('rrf-expansion', index, permissiveJudge, 2, true);
  const judgeExpansion = await runOrchestratorConfig('rrf-judge-expansion', index, localRuleJudge, 2, true);

  return {
    configs: [bm25, hybrid, expansion, judgeExpansion],
    index: indexMetrics,
    cost: {
      local: true,
      cost: 0,
      pricing: 'none',
      note: 'deterministic local rule judge (T-273) and local SQLite FTS5; no external service is called, so no monetary pricing is fabricated',
    },
    judgeProvider: 'local-rule',
  };
}

/** Strip latency (wall-clock) fields so two runs are comparable bit-for-bit. */
function stableMetrics(run: BenchmarkRun): unknown {
  return {
    configs: run.configs.map((config) => ({
      config: config.config,
      recallAt5: config.recallAt5,
      recallAt10: config.recallAt10,
      mrr: config.mrr,
      allEvidenceAt10: config.allEvidenceAt10,
      questionsHit: config.questionsHit,
      totalQuestions: config.totalQuestions,
      judgeCalls: config.judgeCalls,
      judgeAbstain: config.judgeAbstain,
      judgeReject: config.judgeReject,
      expansionTermination: config.expansionTermination,
      perQuestion: config.perQuestion,
    })),
    index: {
      storageBytes: run.index.storageBytes,
      sliceCount: run.index.sliceCount,
      sourceCount: run.index.sourceCount,
    },
  };
}

export async function runRepeatabilityCheck(): Promise<{ repeatable: boolean; digestA: string; digestB: string }> {
  const runA = await runEvidenceRetrievalBenchmark();
  const runB = await runEvidenceRetrievalBenchmark();
  const stableA = stableMetrics(runA);
  const stableB = stableMetrics(runB);
  const repeatable = JSON.stringify(stableA) === JSON.stringify(stableB);
  return {
    repeatable,
    digestA: sha256(JSON.stringify(stableA)),
    digestB: sha256(JSON.stringify(stableB)),
  };
}

export async function runFullBenchmark(): Promise<{
  readonly run: BenchmarkRun;
  readonly repeatability: { readonly repeatable: boolean; readonly digestA: string; readonly digestB: string };
  readonly environment: {
    readonly node: string;
    readonly platform: string;
    readonly arch: string;
    readonly commit: string | null;
  };
}> {
  const run = await runEvidenceRetrievalBenchmark();
  const repeatability = await runRepeatabilityCheck();
  let commit: string | null = null;
  try {
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    commit = null;
  }
  return {
    run,
    repeatability,
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      commit,
    },
  };
}

if (isDirectInvocation(process.argv[1], import.meta.url)) {
  const args = process.argv.slice(2);
  let outPath = join(REPO_ROOT, 'docs', 'evidence', 'm42-evidence-retrieval.json');
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--out' && args[i + 1]) outPath = args[i + 1]!;
  }
  const result = await runFullBenchmark();
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(join(outPath, '..'), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify({ schemaVersion: 1, generatedAt: new Date().toISOString(), ...result }, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    outPath,
    repeatability: result.repeatability,
    metrics: result.run.configs.map((config) => ({
      config: config.config,
      recallAt5: config.recallAt5,
      recallAt10: config.recallAt10,
      mrr: config.mrr,
      allEvidenceAt10: config.allEvidenceAt10,
      judgeCalls: config.judgeCalls,
      latencyP50: config.latencyMs.p50,
      latencyP95: config.latencyMs.p95,
    })),
    index: result.run.index,
    cost: result.run.cost,
    environment: result.environment,
  }, null, 2));
}
