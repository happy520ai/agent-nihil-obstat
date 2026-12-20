/**
 * T-274: bounded multi-round evidence retrieval orchestration.
 *
 * This module is a pure orchestrator: it owns NO retriever, NO judge, NO
 * extractor and NO store. Every effectful capability is injected as a port,
 * so the lexical/structure/vector retrievers, the evidence judge (T-273's
 * structural interface, never its implementation) and the expansion-term /
 * structure-key extractors can be developed and tested in parallel.
 *
 * Guarantees:
 * - bounded rounds: default maxRounds=1, hard cap 2 (anything outside 1..2
 *   is a caller error and throws);
 * - bounded candidates / tokens / time / judge calls, each reported when
 *   exhausted instead of silently truncating;
 * - visited/dedup ids: a candidate id is collected at most once;
 * - deterministic ranking: Reciprocal Rank Fusion over the injected lanes, tie
 *   broken by stable id serialization, so identical inputs give identical
 *   output with no wall-clock or RNG dependence;
 * - provenance: every expanded hit carries the parent evidence id it was
 *   expanded from plus the expansion terms that produced it;
 * - abstain: a judge abstain excludes the candidate and is reported, never
 *   silently dropped or promoted;
 * - no network, no model, no business database: nothing here performs I/O or
 *   touches any store; ports decide what they do.
 */

import { tokenizeText } from './tokenizer.ts';

// ---------------------------------------------------------------------------
// Vocabularies and bounds
// ---------------------------------------------------------------------------

export const EVIDENCE_RETRIEVAL_LANES = ['lexical', 'structure', 'vector'] as const;
export type EvidenceRetrievalLane = (typeof EVIDENCE_RETRIEVAL_LANES)[number];

export const EVIDENCE_RETRIEVAL_ERROR_CODES = [
  'RETRIEVAL_INVALID',
  'RETRIEVER_INVALID',
  'RETRIEVER_TIMEOUT',
  'RETRIEVER_FAILED',
  'JUDGE_INVALID',
  'JUDGE_TIMEOUT',
  'JUDGE_FAILED',
] as const;
export type EvidenceRetrievalErrorCode = (typeof EVIDENCE_RETRIEVAL_ERROR_CODES)[number];

/** Default expansion depth: one retrieval round over the query itself. */
export const DEFAULT_MAX_ROUNDS = 1;
/** Hard cap: expansion never runs more than two rounds, whatever is asked. */
export const MAX_ROUNDS_CAP = 2;
/** Total candidates kept (seed + expansions) before the candidate budget trips. */
export const DEFAULT_CANDIDATE_BUDGET = 8;
/** Token budget for collected candidate text. */
export const DEFAULT_TOKEN_BUDGET = 4096;
/** Per-retriever call timeout (ms). */
export const DEFAULT_RETRIEVE_TIMEOUT_MS = 5_000;
/** Per-judge-call timeout (ms). */
export const DEFAULT_JUDGE_TIMEOUT_MS = 2_000;
/** Candidates sent to the judge per round batch. */
export const DEFAULT_JUDGE_BATCH = 8;
/** Final hits returned. */
export const DEFAULT_TOP_K = 8;
/** RRF constant (rank starts at 1). */
export const DEFAULT_RRF_K = 60;

export const MAX_QUERY = 4_000;
export const MAX_ID = 128;
export const MAX_TERMS = 32;
export const MAX_TERM = 64;
export const MAX_CANDIDATE_TEXT = 100_000;
export const MAX_PARENTS = 8;

export class EvidenceRetrievalError extends Error {
  readonly code: EvidenceRetrievalErrorCode;

  constructor(code: EvidenceRetrievalErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'EvidenceRetrievalError';
    this.code = code;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function assertString(value: unknown, field: string, max: number): string {
  if (!isNonEmptyString(value) || value.length > max) {
    throw new EvidenceRetrievalError('RETRIEVAL_INVALID', `${field} must be a non-empty string of at most ${String(max)} characters`);
  }
  return value;
}

function assertLane(value: unknown, field: string): EvidenceRetrievalLane {
  if (typeof value !== 'string' || !(EVIDENCE_RETRIEVAL_LANES as readonly string[]).includes(value)) {
    throw new EvidenceRetrievalError('RETRIEVAL_INVALID', `${field} must be one of ${EVIDENCE_RETRIEVAL_LANES.join(', ')}`);
  }
  return value as EvidenceRetrievalLane;
}

// ---------------------------------------------------------------------------
// Ports (structural interfaces; nothing here imports a T-273 implementation)
// ---------------------------------------------------------------------------

export interface EvidenceRetrievalCandidate {
  readonly id: string;
  readonly text: string;
  readonly file?: string;
  readonly symbols?: readonly string[];
  /** Evidence id this candidate was expanded from (seed candidates omit it). */
  readonly parent?: string | null;
  readonly digest?: string;
}

export interface EvidenceRetrievalRequest {
  readonly query: string;
  /** Expansion terms discovered so far; round 1 may carry extractor output. */
  readonly expansionTerms?: readonly string[];
  readonly structureKeys?: readonly string[];
  readonly excludeIds?: readonly string[];
}

export interface EvidenceRetriever {
  readonly kind: EvidenceRetrievalLane;
  retrieve(request: EvidenceRetrievalRequest): Promise<readonly EvidenceRetrievalCandidate[]>;
}

export type EvidenceJudgeVerdict = 'accepted' | 'abstain' | 'rejected';

export interface EvidenceJudgeRequest {
  readonly candidate: EvidenceRetrievalCandidate;
  readonly parentEvidenceId?: string | null;
  readonly expansionTerms?: readonly string[];
  readonly score: number;
}

export interface EvidenceJudgeProvider {
  judge(request: EvidenceJudgeRequest): Promise<EvidenceJudgeVerdict>;
}

export interface EvidenceExpansionInput {
  readonly candidate: EvidenceRetrievalCandidate;
  readonly query: string;
}

export interface ExpansionTermExtractor {
  extract(input: EvidenceExpansionInput): readonly string[];
}

export interface EvidenceStructureKeyInput {
  readonly candidate: EvidenceRetrievalCandidate;
  readonly query: string;
}

export interface StructureKeyExtractor {
  extract(input: EvidenceStructureKeyInput): readonly string[];
}

// ---------------------------------------------------------------------------
// Orchestration options
// ---------------------------------------------------------------------------

export interface EvidenceRetrievalOptions {
  /** Expansion rounds over the query; default 1, hard cap 2. */
  readonly maxRounds?: number;
  /** Total candidates kept before further expansion stops. */
  readonly candidateBudget?: number;
  /** Token budget for collected candidate text. */
  readonly tokenBudget?: number;
  /** Per-retriever call timeout in ms. */
  readonly retrieveTimeoutMs?: number;
  /** Per-judge-call timeout in ms. */
  readonly judgeTimeoutMs?: number;
  /** Candidates sent to the judge. */
  readonly judgeBatch?: number;
  /** Final hits returned. */
  readonly topK?: number;
  /** RRF constant. */
  readonly rrfK?: number;
}

export interface EvidenceRetrievalInput {
  readonly query: string;
  readonly retrievers: readonly EvidenceRetriever[];
  readonly judge: EvidenceJudgeProvider;
  readonly expansionTerms?: ExpansionTermExtractor;
  readonly structureKeys?: StructureKeyExtractor;
  readonly options?: EvidenceRetrievalOptions;
}

export interface EvidenceRetrievalHit {
  readonly id: string;
  readonly score: number;
  readonly rank: number;
  readonly lanes: readonly EvidenceRetrievalLane[];
  readonly laneRanks: Partial<Record<EvidenceRetrievalLane, number>>;
  readonly roundDiscovered: number;
  /** Parent evidence id for expanded hits; seed hits carry none. */
  readonly parentEvidenceId?: string | null;
  readonly expansionTerms: readonly string[];
  /** Evidence ids this hit is bound to (parent first for expansions). */
  readonly evidenceIds: readonly string[];
  readonly text: string;
}

export type EvidenceRetrievalStatus = 'complete' | 'degraded';

export interface EvidenceRetrievalBudgetExhaustion {
  readonly candidates: boolean;
  readonly token: boolean;
  readonly time: boolean;
}

export interface EvidenceRetrievalReport {
  readonly status: EvidenceRetrievalStatus;
  readonly rounds: number;
  readonly effectiveRounds: number;
  readonly degraded: boolean;
  readonly degradedReasons: readonly string[];
  readonly budgetExhausted: EvidenceRetrievalBudgetExhaustion;
  readonly abstain: { readonly count: number; readonly ids: readonly string[] };
  readonly expansion: {
    readonly terms: readonly string[];
    readonly structureKeys: readonly string[];
    readonly termination: 'none' | 'rounds_cap' | 'no_new_candidates' | 'no_new_terms' | 'candidate_budget' | 'token_budget';
  };
  readonly counts: {
    readonly candidates: number;
    readonly hits: number;
    readonly visited: number;
    readonly duplicates: number;
    readonly malformed: number;
    readonly retrieverCalls: number;
    readonly judgeCalls: number;
    readonly judgeAbstain: number;
    readonly judgeReject: number;
    readonly judgeFailure: number;
  };
  readonly hits: readonly EvidenceRetrievalHit[];
}

// ---------------------------------------------------------------------------
// Candidate shape guard (untrusted retriever payload)
// ---------------------------------------------------------------------------

const CANDIDATE_KEYS = ['id', 'text', 'file', 'symbols', 'parent', 'digest'] as const;

function isCandidateShape(value: unknown): value is EvidenceRetrievalCandidate {
  if (!isPlainObject(value)) return false;
  if (!Object.keys(value).every((key) => (CANDIDATE_KEYS as readonly string[]).includes(key))) return false;
  if (!isNonEmptyString(value.id) || value.id.length > MAX_ID) return false;
  if (!isNonEmptyString(value.text) || value.text.length > MAX_CANDIDATE_TEXT) return false;
  if (value.file !== undefined && (!isNonEmptyString(value.file) || value.file.length > MAX_ID)) return false;
  if (value.symbols !== undefined && (!Array.isArray(value.symbols) || value.symbols.length > MAX_PARENTS || value.symbols.some((s) => !isNonEmptyString(s) || s.length > MAX_ID))) return false;
  if (value.parent !== undefined && value.parent !== null && (!isNonEmptyString(value.parent) || value.parent.length > MAX_ID)) return false;
  if (value.digest !== undefined && (!isNonEmptyString(value.digest) || value.digest.length !== 64)) return false;
  return true;
}

/** Deterministic, bounded normalization of one expansion term (lowercased). */
function normalizeTerm(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const term = value.trim().toLowerCase();
  if (term.length === 0 || term.length > MAX_TERM) return null;
  return term;
}

/** Deterministic, bounded normalization of one structure key (case preserved). */
function normalizeKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  if (key.length === 0 || key.length > MAX_TERM) return null;
  return key;
}

/** Normalize one extractor payload (terms or keys) into bounded, deduped output. */
function normalizeTerms(values: readonly unknown[], normalizer: (value: unknown) => string | null): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  for (const value of values) {
    const term = normalizer(value);
    if (term === null || out.includes(term)) continue;
    out.push(term);
    if (out.length >= MAX_TERMS) break;
  }
  return out;
}

/** Token count used by the token budget: text tokens plus a fixed per-candidate overhead. */
function candidateTokenCost(candidate: EvidenceRetrievalCandidate): number {
  return tokenizeText(candidate.text).length + 8;
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

export class EvidenceRetrievalOrchestrator {
  readonly options: Required<Omit<EvidenceRetrievalOptions, 'maxRounds'>> & { readonly maxRounds: number };

  constructor(options: EvidenceRetrievalOptions = {}) {
    const maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS;
    if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > MAX_ROUNDS_CAP) {
      throw new EvidenceRetrievalError('RETRIEVAL_INVALID', `maxRounds must be an integer in 1..${MAX_ROUNDS_CAP}, got ${String(maxRounds)}`);
    }
    this.options = {
      maxRounds,
      candidateBudget: options.candidateBudget ?? DEFAULT_CANDIDATE_BUDGET,
      tokenBudget: options.tokenBudget ?? DEFAULT_TOKEN_BUDGET,
      retrieveTimeoutMs: options.retrieveTimeoutMs ?? DEFAULT_RETRIEVE_TIMEOUT_MS,
      judgeTimeoutMs: options.judgeTimeoutMs ?? DEFAULT_JUDGE_TIMEOUT_MS,
      judgeBatch: options.judgeBatch ?? DEFAULT_JUDGE_BATCH,
      topK: options.topK ?? DEFAULT_TOP_K,
      rrfK: options.rrfK ?? DEFAULT_RRF_K,
    };
  }

  /** Validate the input ports; throws on malformed configuration. */
  validate(input: EvidenceRetrievalInput): void {
    assertString(input.query, 'query', MAX_QUERY);
    if (!Array.isArray(input.retrievers) || input.retrievers.length === 0) {
      throw new EvidenceRetrievalError('RETRIEVAL_INVALID', 'retrievers must be a non-empty array');
    }
    const kinds = new Set<string>();
    for (const [index, retriever] of input.retrievers.entries()) {
      if (retriever === null || typeof retriever !== 'object') {
        throw new EvidenceRetrievalError('RETRIEVER_INVALID', `retriever ${index} must be an object`);
      }
      const kind = assertLane(retriever.kind, `retriever ${index} kind`);
      if (typeof retriever.retrieve !== 'function') {
        throw new EvidenceRetrievalError('RETRIEVER_INVALID', `retriever ${index} (${kind}) must expose retrieve()`);
      }
      if (kinds.has(kind)) {
        throw new EvidenceRetrievalError('RETRIEVAL_INVALID', `duplicate retriever lane ${kind}; each lane must appear once`);
      }
      kinds.add(kind);
    }
    if (input.judge === null || typeof input.judge !== 'object' || typeof input.judge.judge !== 'function') {
      throw new EvidenceRetrievalError('JUDGE_INVALID', 'judge must expose judge()');
    }
  }

  /**
   * Run the bounded multi-round retrieval.
   *
   * Round 1 retrieves the query (plus any extractor output the caller seeded);
   * later rounds retrieve the query again with accumulated expansion terms /
   * structure keys, so expansion is query-anchored, not candidate-anchored.
   * Candidates are deduped by id, ranked by RRF over the lanes that returned
   * them, and gated by the injected judge. Every budget exhaustion, degradation
   * and abstain is reported; nothing is silently dropped.
   */
  async produce(input: EvidenceRetrievalInput): Promise<EvidenceRetrievalReport> {
    this.validate(input);
    const opts = this.options;
    const query = input.query.trim();

    const visited = new Set<string>();
    const collected: EvidenceRetrievalCandidate[] = [];
    /** lane -> ordered candidate ids returned by that lane (for RRF ranks). */
    const laneRanks = new Map<EvidenceRetrievalLane, string[]>();
    /** candidate id -> round it was discovered in. */
    const discoveredRound = new Map<string, number>();
    /** candidate id -> expansion terms extracted from it. */
    const candidateTerms = new Map<string, readonly string[]>();
    /** candidate id -> structure keys extracted from it. */
    const candidateKeys = new Map<string, readonly string[]>();
    const seenTerms = new Set<string>();
    const seenKeys = new Set<string>();
    let tokens = 0;
    let duplicates = 0;
    let malformed = 0;
    let retrieverCalls = 0;
    let judgeCalls = 0;
    let judgeAbstain = 0;
    let judgeReject = 0;
    let judgeFailure = 0;
    const abstainIds: string[] = [];
    const degradedReasons: string[] = [];
    const exhausted = { candidates: false, token: false, time: false };

    let expansionTermination: EvidenceRetrievalReport['expansion']['termination'] = 'none';
    /** Rounds that actually ran (early termination may stop before maxRounds). */
    let effectiveRounds = 0;

    const addCandidate = (candidate: EvidenceRetrievalCandidate, lane: EvidenceRetrievalLane, round: number): boolean => {
      if (!isCandidateShape(candidate)) {
        malformed += 1;
        return false;
      }
      // Every lane hit contributes to that lane's rank list, whether the
      // candidate was newly collected or deduped against an earlier hit.
      laneRanks.set(lane, [...(laneRanks.get(lane) ?? []), candidate.id]);
      if (visited.has(candidate.id)) {
        duplicates += 1;
        return false;
      }
      const cost = candidateTokenCost(candidate);
      if (collected.length >= opts.candidateBudget) {
        exhausted.candidates = true;
        return false;
      }
      if (tokens + cost > opts.tokenBudget) {
        exhausted.token = true;
        return false;
      }
      visited.add(candidate.id);
      collected.push(candidate);
      tokens += cost;
      discoveredRound.set(candidate.id, round);
      laneRanks.set(lane, [...(laneRanks.get(lane) ?? []), candidate.id]);
      return true;
    };

    /** Run one injected port under its timeout; failures degrade, never crash the run. */
    const runPort = async <T>(scope: 'retrieval' | 'judge', fn: () => Promise<T>, timeoutMs: number, what: string): Promise<T | null> => {
      const timeoutCode = scope === 'retrieval' ? 'RETRIEVER_TIMEOUT' : 'JUDGE_TIMEOUT';
      const failureCode = scope === 'retrieval' ? 'RETRIEVER_FAILED' : 'JUDGE_FAILED';
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          fn(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new EvidenceRetrievalError(timeoutCode, `${what} exceeded ${String(timeoutMs)}ms`)), timeoutMs);
          }),
        ]);
        return result;
      } catch (error) {
        const code = error instanceof EvidenceRetrievalError ? error.code : failureCode;
        degradedReasons.push(`${what}: ${code}`);
        if (code === timeoutCode) exhausted.time = true;
        return null;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };

    const extractFrom = (
      candidate: EvidenceRetrievalCandidate,
      extractor: ExpansionTermExtractor | StructureKeyExtractor | undefined,
      sink: Map<string, readonly string[]>,
      seen: Set<string>,
      normalizer: (value: unknown) => string | null,
    ): void => {
      if (extractor === undefined) return;
      const raw = (extractor as unknown as { extract(input: { readonly candidate: EvidenceRetrievalCandidate; readonly query: string }): readonly unknown[] }).extract({ candidate, query });
      const normalized = normalizeTerms(raw, normalizer);
      if (normalized.length === 0) return;
      sink.set(candidate.id, normalized);
      for (const term of normalized) seen.add(term);
    };

    // Round 1: seed terms/keys from the caller's extractors over the query are
    // not available yet (no candidates exist); extraction happens per candidate
    // after collection. Later rounds feed the accumulated terms back in.
    /** Every term/key discovered so far (grows; drives requests and the report). */
    let accumulatedTerms: string[] = [];
    let accumulatedKeys: string[] = [];
    let roundTerms: readonly string[] = [];
    let roundKeys: readonly string[] = [];

    for (let round = 1; round <= opts.maxRounds; round += 1) {
      effectiveRounds += 1;
      const request: EvidenceRetrievalRequest = {
        query,
        // Copies, not references: the accumulators keep growing after the
        // request was issued, and a shared array would retroactively change
        // what a retriever observed.
        expansionTerms: [...accumulatedTerms],
        structureKeys: [...accumulatedKeys],
        excludeIds: [...visited],
      };
      let newCandidates = 0;
      let roundStopped = false;
      for (const retriever of input.retrievers) {
        if (roundStopped) break;
        retrieverCalls += 1;
        const batch = await runPort('retrieval', () => retriever.retrieve(request), opts.retrieveTimeoutMs, `round ${round} ${retriever.kind} retrieval`);
        if (batch === null) continue;
        if (!Array.isArray(batch)) {
          degradedReasons.push(`round ${round} ${retriever.kind} retrieval returned a non-array`);
          continue;
        }
        for (const candidate of batch) {
          if (addCandidate(candidate, retriever.kind, round)) newCandidates += 1;
          if (exhausted.candidates || exhausted.token) {
            roundStopped = true;
            break;
          }
        }
      }
      // Budget exhaustion dominates: a quiet round on an exhausted budget is
      // reported as exhaustion, not as a quiet expansion.
      if (round > 1 && newCandidates === 0 && !exhausted.candidates && !exhausted.token) {
        expansionTermination = 'no_new_candidates';
        break;
      }

      // Extract expansion terms / structure keys from the newly added
      // candidates only; extraction is deterministic and bounded per candidate.
      const newTerms: string[] = [];
      const newKeys: string[] = [];
      for (const candidate of collected) {
        if ((discoveredRound.get(candidate.id) ?? 0) !== round) continue;
        extractFrom(candidate, input.expansionTerms, candidateTerms, seenTerms, normalizeTerm);
        extractFrom(candidate, input.structureKeys, candidateKeys, seenKeys, normalizeKey);
        // Only material discovered THIS round counts as new expansion signal;
        // re-reading older candidates would make every round look productive.
        for (const term of candidateTerms.get(candidate.id) ?? []) {
          if (!newTerms.includes(term)) newTerms.push(term);
          if (!accumulatedTerms.includes(term)) accumulatedTerms.push(term);
        }
        for (const key of candidateKeys.get(candidate.id) ?? []) {
          if (!newKeys.includes(key)) newKeys.push(key);
          if (!accumulatedKeys.includes(key)) accumulatedKeys.push(key);
        }
      }

      // Precedence: budget exhaustion and the rounds cap dominate; a quiet
      // extractor only stops expansion when neither fired.
      if (exhausted.candidates) {
        expansionTermination = 'candidate_budget';
        break;
      }
      if (exhausted.token) {
        expansionTermination = 'token_budget';
        break;
      }
      if (newTerms.length === 0 && newKeys.length === 0) {
        // A quiet extractor is the stronger signal: expansion ran out of
        // material before the structural round limit did.
        expansionTermination = 'no_new_terms';
        break;
      }
      if (opts.maxRounds === MAX_ROUNDS_CAP && round === MAX_ROUNDS_CAP) {
        expansionTermination = 'rounds_cap';
      }
    }
    if (expansionTermination === 'none') {
      // maxRounds=1 ran the seed round only; maxRounds=2 used every round.
      expansionTermination = exhausted.candidates ? 'candidate_budget' : exhausted.token ? 'token_budget' : opts.maxRounds === MAX_ROUNDS_CAP ? 'rounds_cap' : 'none';
    }

    // Deterministic RRF ranking over the collected candidates (seed and
    // expansions alike): score = sum over lanes of 1/(rrfK + lane rank).
    const scoreOf = (id: string): number => {
      let score = 0;
      for (const [lane, ids] of laneRanks) {
        const rank = ids.indexOf(id);
        if (rank >= 0) score += 1 / (opts.rrfK + rank + 1);
      }
      return score;
    };
    const ranked = [...collected]
      .map((candidate) => ({ candidate, score: scoreOf(candidate.id) }))
      .sort((left, right) => (right.score - left.score) || (JSON.stringify(left.candidate.id) < JSON.stringify(right.candidate.id) ? -1 : 1));

    // Judge gate: accept, abstain (reported, excluded) or reject. Failures are
    // degradations, not votes.
    const judged: EvidenceRetrievalCandidate[] = [];
    for (const { candidate, score } of ranked.slice(0, opts.judgeBatch)) {
      judgeCalls += 1;
      const parentEvidenceId = candidate.parent ?? null;
      const terms = candidateTerms.get(candidate.id) ?? [];
      const verdict = await runPort('judge', () => input.judge.judge({ candidate, parentEvidenceId, expansionTerms: terms, score }), opts.judgeTimeoutMs, `judge for ${candidate.id}`);
      if (verdict === null) {
        judgeFailure += 1;
        continue;
      }
      if (verdict === 'abstain') {
        judgeAbstain += 1;
        abstainIds.push(candidate.id);
        continue;
      }
      if (verdict === 'rejected') {
        judgeReject += 1;
        continue;
      }
      if (verdict !== 'accepted') {
        judgeFailure += 1;
        degradedReasons.push(`judge for ${candidate.id}: invalid verdict ${JSON.stringify(verdict)}`);
        continue;
      }
      judged.push(candidate);
    }

    // Attribution: an expanded hit's parent is the previously collected
    // candidate whose extracted terms overlap the expansion terms that led to
    // it (max overlap, smallest id on ties).
    const attribution = (candidate: EvidenceRetrievalCandidate): string | null => {
      if (candidate.parent !== undefined && candidate.parent !== null) return candidate.parent;
      const round = discoveredRound.get(candidate.id) ?? 1;
      if (round <= 1) return null;
      const terms = candidateTerms.get(candidate.id) ?? [];
      let best: { id: string; overlap: number } | null = null;
      for (const other of collected) {
        if ((discoveredRound.get(other.id) ?? 0) >= round) continue;
        const otherTerms = candidateTerms.get(other.id) ?? [];
        const overlap = otherTerms.filter((term) => terms.includes(term)).length;
        if (overlap === 0) continue;
        const id = other.id;
        if (best === null || overlap > best.overlap || (overlap === best.overlap && JSON.stringify(id) < JSON.stringify(best.id))) {
          best = { id, overlap };
        }
      }
      return best?.id ?? null;
    };

    const hits: EvidenceRetrievalHit[] = judged.slice(0, opts.topK).map((candidate, index) => {
      const laneRanksForHit: Partial<Record<EvidenceRetrievalLane, number>> = {};
      for (const [lane, ids] of laneRanks) {
        const rank = ids.indexOf(candidate.id);
        if (rank >= 0) laneRanksForHit[lane] = rank + 1;
      }
      const parentEvidenceId = attribution(candidate);
      const terms = candidateTerms.get(candidate.id) ?? [];
      return {
        id: candidate.id,
        score: scoreOf(candidate.id),
        rank: index + 1,
        lanes: EVIDENCE_RETRIEVAL_LANES.filter((lane) => laneRanksForHit[lane] !== undefined),
        laneRanks: laneRanksForHit,
        roundDiscovered: discoveredRound.get(candidate.id) ?? 1,
        ...(parentEvidenceId === null ? {} : { parentEvidenceId }),
        expansionTerms: terms,
        evidenceIds: parentEvidenceId === null ? [] : [parentEvidenceId],
        text: candidate.text,
      };
    });

    return {
      status: degradedReasons.length > 0 ? 'degraded' : 'complete',
      rounds: opts.maxRounds,
      effectiveRounds,
      degraded: degradedReasons.length > 0,
      degradedReasons,
      budgetExhausted: exhausted,
      abstain: { count: judgeAbstain, ids: abstainIds },
      expansion: {
        terms: accumulatedTerms,
        structureKeys: accumulatedKeys,
        termination: expansionTermination,
      },
      counts: {
        candidates: collected.length,
        hits: hits.length,
        visited: visited.size,
        duplicates,
        malformed,
        retrieverCalls,
        judgeCalls,
        judgeAbstain,
        judgeReject,
        judgeFailure,
      },
      hits,
    };
  }
}

// ---------------------------------------------------------------------------
// Pure deterministic helpers (exported for tests and callers)
// ---------------------------------------------------------------------------

/** Reciprocal Rank Fusion score for one candidate across the given lanes. */
export function reciprocalRankFusionScore(
  laneRanks: Partial<Record<EvidenceRetrievalLane, number>>,
  rrfK = DEFAULT_RRF_K,
): number {
  let score = 0;
  for (const rank of Object.values(laneRanks)) {
    if (typeof rank === 'number' && Number.isInteger(rank) && rank >= 1) score += 1 / (rrfK + rank);
  }
  return score;
}

/**
 * Deterministic total order over scored candidates: RRF score descending,
 * then stable id serialization ascending. No wall-clock, no RNG.
 */
export function rankByRrf(
  entries: readonly { readonly id: string; readonly score: number }[],
): readonly { readonly id: string; readonly score: number }[] {
  return [...entries]
    .map((entry) => ({ ...entry }))
    .sort((left, right) => (right.score - left.score) || (JSON.stringify(left.id) < JSON.stringify(right.id) ? -1 : 1));
}
