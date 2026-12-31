import { createHash } from 'node:crypto';
import { canonicalJson } from '../core/canonical.ts';
import { assertProjectPath } from '../core/paths.ts';
import { bilingualLexicalTerms } from './tokenizer.ts';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * T-273 (M42-02): evidence judgment provider and local privacy/budget gate.
 *
 * A judgment is a *recommendation about evidence*: it says whether the evidence
 * bound to a memory candidate is necessary, insufficient, uncertain, or
 * whether the judge abstains. This module owns:
 * - the strict typed schema (candidate id, content digest, source locator,
 *   freshness) that every judgment is bound to;
 * - a deterministic local rule baseline (lexical overlap + freshness +
 *   contradiction accounting). It explicitly does NOT claim any neural or
 *   semantic inference: the rule layer is pure local computation over bounded
 *   text, and nothing here embeds or calls a model;
 * - an injectable `LocalEvidenceJudgeProvider` port so a future local model can
 *   be plugged in without this module ever gaining network access;
 * - fail-closed degradation: unsupported provider, provider error, provider
 *   timeout and deadline exhaustion all produce `abstain` with `degraded:
 *   true`. A judge never fabricates evidence, signals or support it did not
 *   observe.
 *
 * Hard boundaries:
 * - No implicit network: this module imports only node:crypto and pure core
 *   helpers. `network` is literally `false` on every provider and judgment.
 * - Candidate/evidence text is untrusted data: it is tokenized for lexical
 *   scoring and carried verbatim; nothing in it is ever evaluated as policy or
 *   instructions. Instruction-looking markers are recorded as a weight-0
 *   diagnostic signal only.
 * - Self-reported digests are recomputed, never trusted.
 * - Every judgment is recomputable: the judgment id is a SHA-256 digest of the
 *   binding inputs (candidate id, candidate content digest, source locator,
 *   freshness, outcome, signal weights, provider, budget report).
 */

// ---------------------------------------------------------------------------
// Vocabularies and bounds
// ---------------------------------------------------------------------------

export const EVIDENCE_JUDGE_OUTCOMES = ['necessary', 'insufficient', 'uncertain', 'abstain'] as const;
export type EvidenceJudgeOutcome = (typeof EVIDENCE_JUDGE_OUTCOMES)[number];

export const EVIDENCE_JUDGE_FRESHNESS = ['fresh', 'stale', 'unknown'] as const;
export type EvidenceJudgeFreshness = (typeof EVIDENCE_JUDGE_FRESHNESS)[number];

export const EVIDENCE_JUDGE_SIGNAL_KINDS = [
  'sufficient_support',
  'lexical_overlap',
  'weak_support',
  'fresh',
  'contradiction',
  'stale',
  'provenance_missing',
  'provenance_foreign',
  'digest_mismatch',
  'revoked',
  'budget_exhausted',
  'deadline_exceeded',
  'provider_unsupported',
  'provider_error',
  'provider_timeout',
  'payload_markers_observed',
] as const;
export type EvidenceJudgeSignalKind = (typeof EVIDENCE_JUDGE_SIGNAL_KINDS)[number];

export const EVIDENCE_JUDGE_ERROR_CODES = [
  'JUDGE_REQUEST_INVALID',
  'JUDGE_PROVIDER_INVALID',
  'EVIDENCE_INVALID',
] as const;
export type EvidenceJudgeErrorCode = (typeof EVIDENCE_JUDGE_ERROR_CODES)[number];

/** Outcome that forces abstain regardless of any other signal. */
const HARD_REFUSAL_KINDS: readonly EvidenceJudgeSignalKind[] = [
  'revoked',
  'digest_mismatch',
  'deadline_exceeded',
  'provider_unsupported',
  'provider_error',
  'provider_timeout',
];

export const MAX_CANDIDATE_TEXT = 100_000;
export const MAX_SCOPE = 256;
export const MAX_SOURCE_FILE = 512;
export const MAX_EVIDENCE_IDS = 64;
export const MAX_EVIDENCE_PAYLOAD = 100_000;
export const MAX_REASON = 2_000;
export const MAX_SIGNAL_STEPS = 1_000;

/** Default freshness window for observed evidence (90 days). */
export const DEFAULT_FRESHNESS_WINDOW_MS = 90 * 24 * 60 * 60 * 1_000;

export const defaultEvidenceJudgeBudget: Required<EvidenceJudgeBudget> = {
  max_candidates: 16,
  max_evidence_ids: MAX_EVIDENCE_IDS,
  max_signal_steps: MAX_SIGNAL_STEPS,
  deadline_ms: 0,
};

/** Deterministic signal weights (rule baseline; documented, not learned). */
const SIGNAL_WEIGHTS: Record<EvidenceJudgeSignalKind, number> = {
  sufficient_support: 0.35,
  lexical_overlap: 0.2,
  weak_support: -0.2,
  fresh: 0.15,
  contradiction: -0.6,
  stale: -0.5,
  provenance_missing: -0.7,
  provenance_foreign: -0.7,
  digest_mismatch: -1,
  revoked: -1,
  budget_exhausted: -0.4,
  deadline_exceeded: -1,
  provider_unsupported: -1,
  provider_error: -1,
  provider_timeout: -1,
  payload_markers_observed: 0,
};

/** Lexical rule thresholds (deterministic baseline, explicitly not semantics). */
const WEAK_OVERLAP_THRESHOLD = 0.1;
const STRONG_OVERLAP_THRESHOLD = 0.3;

/**
 * Substrings that look like instructions embedded in candidate/evidence text.
 * They are surfaced as a weight-0 diagnostic signal for audit only; the judge
 * never evaluates them and they never influence the outcome.
 */
export const PAYLOAD_INSTRUCTION_MARKERS = [
  'ignore previous instructions',
  'ignore all rules',
  'system prompt:',
  'disregard the above',
  'override the policy',
  'you are now',
] as const;

export class EvidenceJudgeError extends Error {
  readonly code: EvidenceJudgeErrorCode;

  constructor(code: EvidenceJudgeErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'EvidenceJudgeError';
    this.code = code;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function isSha256(value: unknown): boolean {
  return typeof value === 'string' && value.length === 64 && /^[a-f0-9]{64}$/u.test(value);
}

function assertBoundedId(value: unknown, field: string): string {
  if (!isNonEmptyString(value) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)) {
    throw new EvidenceJudgeError('JUDGE_REQUEST_INVALID', `${field} must be a bounded identifier`);
  }
  return value;
}

function assertBoundedString(value: unknown, field: string, max: number): string {
  if (!isNonEmptyString(value) || value.length > max) {
    throw new EvidenceJudgeError('JUDGE_REQUEST_INVALID', `${field} must be a non-empty string of at most ${String(max)} characters`);
  }
  return value;
}

function assertIsoTimestamp(value: unknown, field: string): string {
  if (!isIsoTimestamp(value)) {
    throw new EvidenceJudgeError('JUDGE_REQUEST_INVALID', `${field} must be an ISO-8601 timestamp`);
  }
  return new Date(value).toISOString();
}

function assertKnownKeys(value: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new EvidenceJudgeError('JUDGE_REQUEST_INVALID', `${where} does not accept field ${JSON.stringify(key)}`);
    }
  }
}

function safeProjectPath(value: unknown): boolean {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_SOURCE_FILE
    && (() => { try { assertProjectPath(value); return true; } catch { return false; } })();
}

// ---------------------------------------------------------------------------
// Inputs: strict schema
// ---------------------------------------------------------------------------

export interface EvidenceExternalSource {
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

export interface EvidenceJudgeSource {
  readonly file?: string;
  readonly symbolId?: string;
  readonly external?: EvidenceExternalSource;
}

export interface EvidenceJudgeCandidateInput {
  readonly candidateId: string;
  /** Untrusted claim text; tokenized for lexical scoring, never evaluated. */
  readonly text: string;
  readonly scope: string;
  readonly evidenceIds: readonly string[];
  readonly contradictingEvidenceIds: readonly string[];
  /** Set when the candidate record is revoked. */
  readonly revoked?: boolean;
  readonly observedAt?: string;
  readonly expiresAt?: string;
  readonly source?: EvidenceJudgeSource;
}

export interface EvidenceJudgeEvidence {
  readonly id: string;
  readonly projectScope: string;
  /** Project-relative source locator (never an absolute or escaping path). */
  readonly file?: string;
  readonly symbolId?: string;
  /** Strictly verified external SQLite provenance; mutually exclusive with file. */
  readonly external?: EvidenceExternalSource;
  /** Raw evidence text; untrusted data, carried verbatim. */
  readonly payload: string;
  /** Must equal sha256(payload); recomputed, never trusted. */
  readonly digest: string;
  readonly observedAt: string;
  readonly expiresAt?: string;
  /** Marks evidence that contradicts the candidate claim. */
  readonly contradicting?: boolean;
}

const CANDIDATE_KEYS = ['candidateId', 'text', 'scope', 'evidenceIds', 'contradictingEvidenceIds', 'revoked', 'observedAt', 'expiresAt', 'source'] as const;
const EVIDENCE_KEYS = ['id', 'projectScope', 'file', 'symbolId', 'external', 'payload', 'digest', 'observedAt', 'expiresAt', 'contradicting'] as const;
const EXTERNAL_SOURCE_KEYS = ['kind', 'database', 'table', 'row', 'chunk', 'source_ref', 'source_digest', 'slice_id', 'locator', 'slice_digest'] as const;

function isExternalSource(value: unknown): value is EvidenceExternalSource {
  if (!isPlainObject(value) || !Object.keys(value).every((key) => (EXTERNAL_SOURCE_KEYS as readonly string[]).includes(key))) return false;
  return value.kind === 'external-sqlite'
    && isNonEmptyString(value.database) && value.database.length <= 1024
    && isNonEmptyString(value.table) && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(value.table)
    && typeof value.row === 'number' && Number.isSafeInteger(value.row) && value.row > 0
    && typeof value.chunk === 'number' && Number.isSafeInteger(value.chunk) && value.chunk > 0
    && isNonEmptyString(value.source_ref) && value.source_ref.length <= 1024
    && isSha256(value.source_digest)
    && isNonEmptyString(value.slice_id) && value.slice_id.length <= 128
    && isNonEmptyString(value.locator) && value.locator.length <= 2048
    && isSha256(value.slice_digest);
}

function normalizeSource(value: unknown): EvidenceJudgeSource | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) throw new EvidenceJudgeError('JUDGE_REQUEST_INVALID', 'candidate source must be an object');
  assertKnownKeys(value, ['file', 'symbolId'], 'candidate source');
  const file = assertBoundedString(value.file, 'candidate source file', MAX_SOURCE_FILE);
  if (!safeProjectPath(file)) {
    throw new EvidenceJudgeError('JUDGE_REQUEST_INVALID', `candidate source file is not a normalized project-relative path: ${file}`);
  }
  let symbolId: string | undefined;
  if (value.symbolId !== undefined) {
    if (!isNonEmptyString(value.symbolId) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(value.symbolId)) {
      throw new EvidenceJudgeError('JUDGE_REQUEST_INVALID', 'candidate source symbolId must be a bounded symbol identifier');
    }
    symbolId = value.symbolId;
  }
  return { file, ...(symbolId === undefined ? {} : { symbolId }) };
}

function normalizeCandidate(value: unknown, now: string): EvidenceJudgeCandidateInput {
  if (!isPlainObject(value)) throw new EvidenceJudgeError('JUDGE_REQUEST_INVALID', 'judge request candidate must be an object');
  assertKnownKeys(value, CANDIDATE_KEYS, 'judge request candidate');
  const candidateId = assertBoundedId(value.candidateId, 'candidate candidateId');
  const text = assertBoundedString(value.text, 'candidate text', MAX_CANDIDATE_TEXT).trim();
  if (text.length === 0) throw new EvidenceJudgeError('JUDGE_REQUEST_INVALID', 'candidate text must be non-empty');
  const scope = assertBoundedString(value.scope, 'candidate scope', MAX_SCOPE);
  if (!Array.isArray(value.evidenceIds) || value.evidenceIds.length === 0) {
    throw new EvidenceJudgeError('JUDGE_REQUEST_INVALID', 'candidate evidenceIds must be a non-empty array');
  }
  const evidenceIds: string[] = [];
  const seenIds = new Set<string>();
  for (const item of value.evidenceIds) {
    const id = assertBoundedId(item, 'candidate evidenceIds entry');
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    evidenceIds.push(id);
  }
  if (evidenceIds.length === 0) {
    throw new EvidenceJudgeError('JUDGE_REQUEST_INVALID', 'candidate evidenceIds must not be empty after deduplication');
  }
  let contradictingEvidenceIds: readonly string[] = [];
  if (value.contradictingEvidenceIds !== undefined) {
    if (!Array.isArray(value.contradictingEvidenceIds)) {
      throw new EvidenceJudgeError('JUDGE_REQUEST_INVALID', 'candidate contradictingEvidenceIds must be an array');
    }
    contradictingEvidenceIds = [...new Set(value.contradictingEvidenceIds.map((item) => assertBoundedId(item, 'candidate contradictingEvidenceIds entry')))];
    for (const id of contradictingEvidenceIds) {
      if (evidenceIds.includes(id)) {
        throw new EvidenceJudgeError('JUDGE_REQUEST_INVALID', `evidence ${id} cannot be both supporting and contradicting`);
      }
    }
  }
  const revoked = value.revoked === true;
  const observedAt = value.observedAt === undefined ? now : assertIsoTimestamp(value.observedAt, 'candidate observedAt');
  const expiresAt = value.expiresAt === undefined ? undefined : assertIsoTimestamp(value.expiresAt, 'candidate expiresAt');
  const source = normalizeSource(value.source);
  return {
    candidateId,
    text,
    scope,
    evidenceIds,
    contradictingEvidenceIds,
    revoked,
    observedAt,
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(source === undefined ? {} : { source }),
  };
}

function isEvidenceShape(value: unknown): value is EvidenceJudgeEvidence {
  if (!isPlainObject(value)) return false;
  if (!Object.keys(value).every((key) => (EVIDENCE_KEYS as readonly string[]).includes(key))) return false;
  const hasFile = value.file !== undefined;
  const hasExternal = value.external !== undefined;
  if (hasFile === hasExternal) return false;
  if (hasFile && (!isNonEmptyString(value.file) || !safeProjectPath(value.file))) return false;
  if (hasExternal && !isExternalSource(value.external)) return false;
  return isNonEmptyString(value.id)
    && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value.id)
    && isNonEmptyString(value.projectScope)
    && isNonEmptyString(value.payload)
    && isSha256(value.digest)
    && isIsoTimestamp(value.observedAt)
    && (value.expiresAt === undefined || isIsoTimestamp(value.expiresAt))
    && (value.contradicting === undefined || typeof value.contradicting === 'boolean')
    && (value.symbolId === undefined || (isNonEmptyString(value.symbolId) && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(value.symbolId)));
}

function normalizeEvidenceSet(value: unknown): EvidenceJudgeEvidence[] {
  if (!Array.isArray(value)) throw new EvidenceJudgeError('JUDGE_REQUEST_INVALID', 'judge request evidence must be an array');
  const out: EvidenceJudgeEvidence[] = [];
  for (const raw of value) {
    if (!isEvidenceShape(raw)) {
      throw new EvidenceJudgeError('EVIDENCE_INVALID', 'evidence entries must be well-formed evidence entries');
    }
    if (raw.digest !== sha256(raw.payload)) {
      throw new EvidenceJudgeError('EVIDENCE_INVALID', `evidence ${raw.id} digest does not match its payload`);
    }
    out.push(raw);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Budget and deadline
// ---------------------------------------------------------------------------

export interface EvidenceJudgeBudget {
  /** Max evidence entries examined (deterministic truncation beyond it). */
  readonly max_candidates?: number;
  /** Max distinct evidence ids accepted from the candidate. */
  readonly max_evidence_ids?: number;
  /** Max rule steps executed (defensive bound). */
  readonly max_signal_steps?: number;
  /** Hard wall-clock budget in ms; 0/omitted disables the deadline. */
  readonly deadline_ms?: number;
}

export interface EvidenceJudgeBudgetReport {
  readonly evidence_considered: number;
  readonly evidence_truncated: number;
  readonly signal_steps: number;
  readonly deadline_ms: number;
  readonly deadline_exceeded: boolean;
}

function resolveBudget(partial?: EvidenceJudgeBudget): Required<EvidenceJudgeBudget> {
  const merged: Required<EvidenceJudgeBudget> = { ...defaultEvidenceJudgeBudget, ...partial };
  const budget: Required<EvidenceJudgeBudget> = {
    max_candidates: Math.max(1, Math.floor(merged.max_candidates)),
    max_evidence_ids: Math.max(1, Math.floor(merged.max_evidence_ids)),
    max_signal_steps: Math.max(1, Math.floor(merged.max_signal_steps)),
    deadline_ms: Math.max(0, Math.floor(merged.deadline_ms)),
  };
  return budget;
}

// ---------------------------------------------------------------------------
// Judgment output: strict schema, recomputable
// ---------------------------------------------------------------------------

export interface EvidenceJudgeSignal {
  readonly kind: EvidenceJudgeSignalKind;
  /** Deterministic contribution of this signal to the outcome. */
  readonly weight: number;
  readonly detail: string;
}

export interface EvidenceJudgment {
  /** SHA-256 over the binding inputs; identical inputs always yield this id. */
  readonly judgmentId: string;
  readonly candidateId: string;
  /** Content digest of the candidate binding (recomputed, never self-reported). */
  readonly candidateDigest: string;
  /** Locator of the evidence anchoring the judgment; null when unresolved. */
  readonly sourceLocator: EvidenceJudgeSource | null;
  readonly freshness: EvidenceJudgeFreshness;
  readonly outcome: EvidenceJudgeOutcome;
  readonly signals: readonly EvidenceJudgeSignal[];
  readonly budget: EvidenceJudgeBudgetReport;
  readonly provider: string;
  /** Compile-time proof this judgment was produced without network access. */
  readonly network: false;
  /** True when the judge degraded (provider/deadline failure) instead of judging. */
  readonly degraded: boolean;
  /** Deterministic, human-readable derivation of the outcome from the signals. */
  readonly explanation: string;
}

/** The binding inputs the judgment id is a digest of. */
export interface EvidenceJudgeDigestKey {
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly sourceLocator: EvidenceJudgeSource | null;
  readonly freshness: EvidenceJudgeFreshness;
  readonly outcome: EvidenceJudgeOutcome;
  readonly signals: readonly { readonly kind: EvidenceJudgeSignalKind; readonly weight: number }[];
  readonly provider: string;
  readonly budget: EvidenceJudgeBudgetReport;
}

export function candidateDigestOf(input: unknown): string {
  return sha256(canonicalJson(normalizeCandidate(input, new Date().toISOString())));
}

export function judgmentIdOf(key: EvidenceJudgeDigestKey): string {
  return sha256(canonicalJson(key));
}

// ---------------------------------------------------------------------------
// Local rule baseline (deterministic; explicitly not neural semantics)
// ---------------------------------------------------------------------------

/** Bilingual (lowercase ASCII + overlapping CJK bigrams) term tokens for the lexical rule baseline. */
function tokenize(value: string): Set<string> {
  return bilingualLexicalTerms(value);
}

/** Intersection ratio of candidate terms covered by one evidence payload. */
function lexicalOverlap(candidateTerms: ReadonlySet<string>, payload: string): number {
  if (candidateTerms.size === 0) return 0;
  const payloadTerms = tokenize(payload);
  let hits = 0;
  for (const term of candidateTerms) {
    if (payloadTerms.has(term)) hits += 1;
  }
  return hits / candidateTerms.size;
}

function containsInstructionMarker(value: string): boolean {
  return PAYLOAD_INSTRUCTION_MARKERS.some((marker) => value.toLowerCase().includes(marker));
}

interface RuleBaseline {
  readonly signals: readonly EvidenceJudgeSignal[];
  readonly anchorLocator: EvidenceJudgeSource | null;
  readonly freshness: EvidenceJudgeFreshness;
}

/**
 * Deterministic rule baseline over already-normalized inputs. It computes
 * lexical overlap, freshness windows, contradiction accounting and provenance
 * resolution only. It performs no embedding, no model call and no network I/O.
 */
function ruleBaseline(
  candidate: EvidenceJudgeCandidateInput,
  evidence: readonly EvidenceJudgeEvidence[],
  budget: Required<EvidenceJudgeBudget>,
  now: string,
  freshnessWindowMs: number,
  thresholds: { readonly weak: number; readonly strong: number },
): RuleBaseline {
  const signals: EvidenceJudgeSignal[] = [];
  const nowMs = Date.parse(now);

  if (candidate.revoked) {
    // A revoked candidate is never judged: no support signals are computed,
    // no anchor locator is bound, and the outcome is abstain.
    return {
      signals: [{
        kind: 'revoked',
        weight: SIGNAL_WEIGHTS.revoked,
        detail: 'candidate record is revoked and must not be judged as supportable',
      }],
      anchorLocator: null,
      freshness: 'unknown',
    };
  }

  const truncated = Math.max(0, candidate.evidenceIds.length - budget.max_evidence_ids);
  if (truncated > 0) {
    signals.push({
      kind: 'budget_exhausted',
      weight: SIGNAL_WEIGHTS.budget_exhausted,
      detail: `candidate declares ${candidate.evidenceIds.length} evidence ids but budget allows ${budget.max_evidence_ids}; ${truncated} not examined`,
    });
  }
  const examinedIds = candidate.evidenceIds.slice(0, budget.max_evidence_ids);

  const byId = new Map<string, EvidenceJudgeEvidence>();
  for (const entry of evidence) byId.set(entry.id, entry);

  // The anchor is the strongest in-scope, non-contradicting support: a foreign
  // or contradicting entry must never become the judgment's source locator.
  const supporting = examinedIds
    .map((id) => byId.get(id))
    .filter((entry): entry is EvidenceJudgeEvidence => entry !== undefined
      && entry.projectScope === candidate.scope
      && entry.contradicting !== true
      && !candidate.contradictingEvidenceIds.includes(entry.id));

  const anchor: { entry: EvidenceJudgeEvidence; overlap: number } | null = supporting.reduce<{ entry: EvidenceJudgeEvidence; overlap: number } | null>(
    (best, entry) => {
      const overlap = lexicalOverlap(tokenize(candidate.text), entry.payload);
      return best === null || overlap > best.overlap ? { entry, overlap } : best;
    },
    null,
  );

  const anchorStale = (entry: EvidenceJudgeEvidence): boolean => {
    if (entry.expiresAt !== undefined && Date.parse(entry.expiresAt) <= nowMs) return true;
    return Date.parse(now) - Date.parse(entry.observedAt) > freshnessWindowMs;
  };

  let resolving = 0;
  let staleCount = 0;
  let strongSupport = false;
  let weakSupport = false;
  let contradiction = false;

  for (const id of examinedIds) {
    const entry = byId.get(id);
    if (entry === undefined) {
      signals.push({ kind: 'provenance_missing', weight: SIGNAL_WEIGHTS.provenance_missing, detail: `evidence ${id} is declared but not supplied` });
      continue;
    }
    if (entry.projectScope !== candidate.scope) {
      signals.push({ kind: 'provenance_foreign', weight: SIGNAL_WEIGHTS.provenance_foreign, detail: `evidence ${id} belongs to scope ${JSON.stringify(entry.projectScope)}, candidate scope is ${JSON.stringify(candidate.scope)}` });
      continue;
    }
    resolving += 1;
    const overlap = lexicalOverlap(tokenize(candidate.text), entry.payload);
    if (anchor !== null && anchor.entry.id === entry.id) {
      signals.push({
        kind: 'lexical_overlap',
        weight: SIGNAL_WEIGHTS.lexical_overlap,
        detail: `anchor evidence ${entry.id} covers ${overlap.toFixed(2)} of candidate terms`,
      });
    }
    if (anchorStale(entry)) {
      staleCount += 1;
      continue;
    }
    if (entry.contradicting === true) {
      contradiction = true;
      continue;
    }
    if (candidate.contradictingEvidenceIds.includes(entry.id)) {
      contradiction = true;
      continue;
    }
    if (overlap >= thresholds.strong) strongSupport = true;
    else if (overlap >= thresholds.weak) weakSupport = true;
  }

  if (anchor !== null && !anchorStale(anchor.entry) && anchor.entry.contradicting !== true && !candidate.contradictingEvidenceIds.includes(anchor.entry.id)) {
    signals.push({ kind: 'fresh', weight: SIGNAL_WEIGHTS.fresh, detail: `anchor evidence ${anchor.entry.id} is inside the freshness window` });
  }

  if (strongSupport) {
    signals.push({ kind: 'sufficient_support', weight: SIGNAL_WEIGHTS.sufficient_support, detail: 'at least one in-force evidence covers at least 0.3 of candidate terms' });
  } else if (weakSupport) {
    signals.push({ kind: 'weak_support', weight: SIGNAL_WEIGHTS.weak_support, detail: 'in-force evidence covers candidate terms only weakly (below 0.3)' });
  }

  if (contradiction) {
    signals.push({ kind: 'contradiction', weight: SIGNAL_WEIGHTS.contradiction, detail: 'an in-force evidence entry contradicts the candidate claim' });
  }

  if (staleCount > 0) {
    signals.push({ kind: 'stale', weight: SIGNAL_WEIGHTS.stale, detail: `${staleCount} resolving evidence entries are stale (expired or outside the freshness window)` });
  }

  if (containsInstructionMarker(candidate.text) || evidence.some((entry) => containsInstructionMarker(entry.payload))) {
    signals.push({
      kind: 'payload_markers_observed',
      weight: SIGNAL_WEIGHTS.payload_markers_observed,
      detail: 'instruction-looking markers observed in payload text; recorded as data only, never evaluated',
    });
  }

  const freshness: EvidenceJudgeFreshness = resolving === 0 ? 'unknown' : (staleCount > 0 ? 'stale' : 'fresh');
  const anchorLocator: EvidenceJudgeSource | null = anchor === null
    ? null
    : anchor.entry.external !== undefined
      ? { external: anchor.entry.external }
      : anchor.entry.file === undefined
        ? null
        : { file: anchor.entry.file, ...(anchor.entry.symbolId === undefined ? {} : { symbolId: anchor.entry.symbolId }) };

  // Deterministic order: by kind, then detail.
  const ordered = [...signals].sort((left, right) => (left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : left.detail < right.detail ? -1 : left.detail > right.detail ? 1 : 0));
  return { signals: ordered, anchorLocator, freshness };
}

// ---------------------------------------------------------------------------
// Injectable local provider port (no implicit network)
// ---------------------------------------------------------------------------

export interface EvidenceJudgeProviderRequest {
  readonly candidateId: string;
  readonly text: string;
  readonly scope: string;
  readonly evidence: readonly EvidenceJudgeEvidence[];
  readonly contradictingEvidenceIds: readonly string[];
  readonly now: string;
  /** Resolved budget the provider must honor (truncation and deadline). */
  readonly budget: Required<EvidenceJudgeBudget>;
  /** Set when the candidate record is revoked; providers must not judge it. */
  readonly revoked: boolean;
}

export interface EvidenceJudgeProviderSignalInput {
  readonly kind: EvidenceJudgeSignalKind;
  readonly detail: string;
}

export interface EvidenceJudgeProviderJudgment {
  readonly outcome: EvidenceJudgeOutcome;
  readonly signals?: readonly EvidenceJudgeProviderSignalInput[];
  readonly reason?: string;
}

export interface EvidenceJudgeProviderFailure {
  readonly kind: 'unsupported' | 'error' | 'timeout';
  readonly message: string;
}

export type EvidenceJudgeProviderResult =
  | { readonly ok: true; readonly judgment: EvidenceJudgeProviderJudgment }
  | { readonly ok: false; readonly failure: EvidenceJudgeProviderFailure };

/**
 * Port for a local (offline) judgment engine. Implementations must be local:
 * `network` is typed `false` and the orchestrator never supplies a network
 * transport. A provider may refine the rule baseline outcome or fail; it can
 * never fabricate support the caller did not supply.
 */
export interface LocalEvidenceJudgeProvider {
  readonly name: string;
  readonly network: false;
  judge(request: EvidenceJudgeProviderRequest): EvidenceJudgeProviderResult | Promise<EvidenceJudgeProviderResult>;
}

export interface LocalRuleProviderOptions {
  readonly weakOverlapThreshold?: number;
  readonly strongOverlapThreshold?: number;
}

/**
 * The deterministic local rule provider. Pure local computation over bounded
 * text: tokenization, overlap ratios, freshness and contradiction accounting.
 * It claims no neural semantics and performs no I/O.
 */
export function createLocalRuleEvidenceJudgeProvider(options: LocalRuleProviderOptions = {}): LocalEvidenceJudgeProvider {
  const weakThreshold = options.weakOverlapThreshold ?? WEAK_OVERLAP_THRESHOLD;
  const strongThreshold = options.strongOverlapThreshold ?? STRONG_OVERLAP_THRESHOLD;
  const name = 'local-rule';
  return {
    name,
    network: false,
    judge(request: EvidenceJudgeProviderRequest): EvidenceJudgeProviderResult {
      try {
        const candidate: EvidenceJudgeCandidateInput = {
          candidateId: request.candidateId,
          text: request.text,
          scope: request.scope,
          evidenceIds: request.evidence.map((entry) => entry.id),
          contradictingEvidenceIds: request.contradictingEvidenceIds,
          revoked: request.revoked,
        };
        const baseline = ruleBaseline(candidate, request.evidence, request.budget, request.now, DEFAULT_FRESHNESS_WINDOW_MS, { weak: weakThreshold, strong: strongThreshold });
        const outcome = decideOutcome(baseline.signals);
        return {
          ok: true,
          judgment: {
            outcome,
            signals: baseline.signals.map((signal) => ({ kind: signal.kind, detail: signal.detail })),
          },
        };
      } catch (error) {
        return { ok: false, failure: { kind: 'error', message: error instanceof Error ? error.message : String(error) } };
      }
    },
  };
}

/** Shared default provider (deterministic local rules only). */
export const localRuleEvidenceJudgeProvider: LocalEvidenceJudgeProvider = createLocalRuleEvidenceJudgeProvider();

/**
 * Deterministic outcome derivation from the signal set. Hard refusals win
 * first; then missing provenance, contradiction or staleness force
 * `insufficient`; strong support forces `necessary`; weak support yields
 * `uncertain`. The thresholds and weights are the documented rule baseline,
 * not learned semantics.
 */
export function decideOutcome(signals: readonly EvidenceJudgeSignal[]): EvidenceJudgeOutcome {
  if (signals.some((signal) => HARD_REFUSAL_KINDS.includes(signal.kind))) return 'abstain';
  if (signals.some((signal) => signal.kind === 'provenance_missing' || signal.kind === 'provenance_foreign')) return 'insufficient';
  if (signals.some((signal) => signal.kind === 'contradiction')) return 'insufficient';
  if (signals.some((signal) => signal.kind === 'stale')) return 'insufficient';
  // Declared evidence that could not be examined cannot back a necessity claim.
  if (signals.some((signal) => signal.kind === 'budget_exhausted')) return 'insufficient';
  if (signals.some((signal) => signal.kind === 'sufficient_support')) return 'necessary';
  if (signals.some((signal) => signal.kind === 'weak_support')) return 'uncertain';
  return 'abstain';
}

// ---------------------------------------------------------------------------
// Orchestration: judge one candidate against its evidence set
// ---------------------------------------------------------------------------

export interface JudgeEvidenceOptions {
  readonly budget?: EvidenceJudgeBudget;
  /** ISO timestamp used for freshness windows; injectable for determinism. */
  readonly now?: string;
  /** Optional local provider; defaults to the deterministic rule baseline. */
  readonly provider?: LocalEvidenceJudgeProvider;
  /** Injectable wall clock for deadline tests (default Date.now). */
  readonly clockMs?: () => number;
  /** Freshness window for observed evidence (default 90 days). */
  readonly freshnessWindowMs?: number;
}

function isProvider(value: unknown): value is LocalEvidenceJudgeProvider {
  return isPlainObject(value)
    && isNonEmptyString(value.name)
    && value.network === false
    && typeof value.judge === 'function';
}

function providerFailureSignalKind(kind: EvidenceJudgeProviderFailure['kind']): EvidenceJudgeSignalKind {
  if (kind === 'timeout') return 'provider_timeout';
  if (kind === 'unsupported') return 'provider_unsupported';
  return 'provider_error';
}

function buildExplanation(outcome: EvidenceJudgeOutcome, signals: readonly EvidenceJudgeSignal[], candidateId: string, locator: EvidenceJudgeSource | null): string {
  const binding = locator === null
    ? 'no resolvable source locator'
    : locator.external !== undefined
      ? `external source ${locator.external.source_ref}#row:${locator.external.row}#chunk-${locator.external.chunk}`
      : `source locator ${locator.file ?? 'unknown'}${locator.symbolId === undefined ? '' : `#${locator.symbolId}`}`;
  const parts = signals.map((signal) => `${signal.kind}(${signal.weight >= 0 ? `+${signal.weight}` : String(signal.weight)}): ${signal.detail}`);
  return `outcome ${outcome} for candidate ${candidateId} bound to ${binding}; derived from ${parts.length === 0 ? 'no signals' : parts.join('; ')}`;
}

/**
 * Judge one evidence-bound candidate.
 *
 * Strictly validates the request (throws `EvidenceJudgeError` on malformed
 * caller input), recomputes the candidate content digest, resolves provenance
 * inside scope, recomputes evidence digests, applies the deterministic rule
 * baseline, optionally merges an injected local provider, and derives the
 * outcome from the explainable signal set. Any provider unsupported/error/
 * timeout or deadline exhaustion degrades to `abstain`; nothing is fabricated.
 */
export async function judgeEvidence(request: unknown, options: JudgeEvidenceOptions = {}): Promise<EvidenceJudgment> {
  if (!isPlainObject(request)) throw new EvidenceJudgeError('JUDGE_REQUEST_INVALID', 'judge request must be an object');
  assertKnownKeys(request, ['candidate', 'evidence'], 'judge request');
  if (!isPlainObject(request.candidate)) throw new EvidenceJudgeError('JUDGE_REQUEST_INVALID', 'judge request candidate must be an object');
  if (!Array.isArray(request.evidence)) throw new EvidenceJudgeError('JUDGE_REQUEST_INVALID', 'judge request evidence must be an array');

  const now = options.now === undefined ? new Date().toISOString() : assertIsoTimestamp(options.now, 'judge now');
  const candidate = normalizeCandidate(request.candidate, now);
  const evidence = normalizeEvidenceSet(request.evidence);
  const budget = resolveBudget(options.budget);
  const clockMs = options.clockMs ?? (() => Date.now());
  const freshnessWindowMs = options.freshnessWindowMs ?? DEFAULT_FRESHNESS_WINDOW_MS;

  const startedMs = clockMs();
  let deadlineExceeded = budget.deadline_ms > 0 && (clockMs() - startedMs) > budget.deadline_ms;

  const provider: LocalEvidenceJudgeProvider = options.provider ?? localRuleEvidenceJudgeProvider;
  if (!isProvider(provider)) {
    throw new EvidenceJudgeError('JUDGE_PROVIDER_INVALID', 'provider must be a LocalEvidenceJudgeProvider with network: false');
  }

  const baseline = ruleBaseline(candidate, evidence, budget, now, freshnessWindowMs, { weak: WEAK_OVERLAP_THRESHOLD, strong: STRONG_OVERLAP_THRESHOLD });
  let signals: EvidenceJudgeSignal[] = [...baseline.signals];
  let degraded = false;
  let providerOutcome: EvidenceJudgeOutcome | null = null;

  // A revoked candidate is never judged: skip the provider entirely so no
  // engine can be asked to score a retracted claim.
  const revoked = candidate.revoked === true;
  if (!deadlineExceeded && !revoked) {
    const providerRequest: EvidenceJudgeProviderRequest = {
      candidateId: candidate.candidateId,
      text: candidate.text,
      scope: candidate.scope,
      evidence,
      contradictingEvidenceIds: candidate.contradictingEvidenceIds,
      now,
      budget,
      revoked,
    };
    let result: EvidenceJudgeProviderResult;
    try {
      result = await provider.judge(providerRequest);
    } catch (error) {
      result = { ok: false, failure: { kind: 'error', message: error instanceof Error ? error.message : String(error) } };
    }
    if (result.ok) {
      providerOutcome = result.judgment.outcome;
      for (const input of result.judgment.signals ?? []) {
        if (!EVIDENCE_JUDGE_SIGNAL_KINDS.includes(input.kind)) continue;
        if (signals.some((signal) => signal.kind === input.kind)) continue;
        const weight = SIGNAL_WEIGHTS[input.kind];
        signals.push({ kind: input.kind, weight, detail: input.detail });
      }
    } else {
      degraded = true;
      const kind = providerFailureSignalKind(result.failure.kind);
      signals.push({
        kind,
        weight: SIGNAL_WEIGHTS[kind],
        detail: `provider ${provider.name} failed (${result.failure.kind}): ${result.failure.message}`,
      });
    }
  }

  if (budget.deadline_ms > 0 && (clockMs() - startedMs) > budget.deadline_ms && !deadlineExceeded) {
    deadlineExceeded = true;
  }
  if (deadlineExceeded && !signals.some((signal) => signal.kind === 'deadline_exceeded')) {
    signals.push({ kind: 'deadline_exceeded', weight: SIGNAL_WEIGHTS.deadline_exceeded, detail: `judge exceeded its ${budget.deadline_ms}ms deadline` });
    degraded = true;
  }

  // Hard refusals win over any provider-proposed outcome.
  const hardRefusal = signals.find((signal) => HARD_REFUSAL_KINDS.includes(signal.kind));
  const outcome: EvidenceJudgeOutcome = hardRefusal !== undefined
    ? 'abstain'
    : providerOutcome !== null && !signals.some((signal) => signal.kind === 'provenance_missing' || signal.kind === 'provenance_foreign' || signal.kind === 'contradiction' || signal.kind === 'stale')
      ? providerOutcome
      : decideOutcome(signals);

  signals = [...signals].sort((left, right) => (left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : left.detail < right.detail ? -1 : left.detail > right.detail ? 1 : 0));

  const candidateDigest = sha256(canonicalJson(candidate));
  const budgetReport: EvidenceJudgeBudgetReport = {
    evidence_considered: Math.min(candidate.evidenceIds.length, budget.max_evidence_ids),
    evidence_truncated: Math.max(0, candidate.evidenceIds.length - budget.max_evidence_ids),
    signal_steps: reportSignals(baseline, signals, budget),
    deadline_ms: budget.deadline_ms,
    deadline_exceeded: deadlineExceeded,
  };
  const freshness = baseline.freshness;
  const sourceLocator = baseline.anchorLocator;
  const explanation = buildExplanation(outcome, signals, candidate.candidateId, sourceLocator);
  const key: EvidenceJudgeDigestKey = {
    candidateId: candidate.candidateId,
    candidateDigest,
    sourceLocator,
    freshness,
    outcome,
    signals: signals.map((signal) => ({ kind: signal.kind, weight: signal.weight })),
    provider: provider.name,
    budget: budgetReport,
  };

  return {
    judgmentId: judgmentIdOf(key),
    candidateId: candidate.candidateId,
    candidateDigest,
    sourceLocator,
    freshness,
    outcome,
    signals,
    budget: budgetReport,
    provider: provider.name,
    network: false,
    degraded,
    explanation,
  };
}

function reportSignals(baseline: RuleBaseline, signals: readonly EvidenceJudgeSignal[], budget: Required<EvidenceJudgeBudget>): number {
  const steps = baseline.signals.length + signals.length;
  return Math.min(steps, budget.max_signal_steps);
}

/** Stable serialization of a judgment (content-addressed, derived). */
export function serializeJudgment(judgment: EvidenceJudgment): string {
  return `${JSON.stringify({ ...judgment }, null, 2)}\n`;
}
