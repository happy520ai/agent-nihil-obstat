import { assertProjectPath } from '../core/paths.ts';
import { canonicalJson } from '../core/canonical.ts';
import { sha256 } from './anchor.ts';

/**
 * T-216: the evidence-bound memory candidate and promotion contract.
 *
 * A memory candidate is a *recommendation*: text that claims something about a
 * project, bound to evidence. This module owns strict schema validation and the
 * pure promotion decision. It deliberately does NOT:
 * - write anywhere: no ledger event, no file, no Gate evidence; the decision is
 *   a recommendation the caller must act on itself;
 * - interpret candidate text: the text is an untrusted payload and is carried
 *   verbatim as data. Nothing in it is ever evaluated as policy or instructions;
 * - trust self-reported bindings: digests are recomputed, scopes are compared
 *   against the evidence set, and promotion requires an independent reviewer
 *   identity that differs from the verifier who executed the evidence.
 *
 * Fail-closed order of the promotion decision is fixed so refusals are
 * deterministic: reviewer binding -> verifier binding -> revocation -> candidate
 * expiry -> evidence resolution (missing/foreign/digest/stale) -> conflict.
 */

// ---------------------------------------------------------------------------
// Vocabularies and bounds
// ---------------------------------------------------------------------------

export const EVIDENCE_CANDIDATE_STATUSES = ['active', 'revoked', 'conflicted'] as const;
export type EvidenceCandidateStatus = (typeof EVIDENCE_CANDIDATE_STATUSES)[number];

/** Bounded identifier rule (same shape as the cluster replica id). */
export const EVIDENCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/**
 * Bounded symbol identifier rule: a `module:symbol` shape capped at
 * MAX_SYMBOL_ID characters. Free-form text, escaping fragments and
 * whitespace are refused so a symbol id can never smuggle a path or
 * a second identity into an anchor.
 */
export const SYMBOL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;

export const EVIDENCE_CANDIDATE_ERROR_CODES = [
  'CANDIDATE_INVALID',
  'EVIDENCE_INVALID',
  'EVIDENCE_DIGEST_MISMATCH',
  'REVIEWER_INVALID',
  'REVOCATION_INVALID',
  'CANDIDATE_NOT_FOUND',
] as const;
export type EvidenceCandidateErrorCode = (typeof EVIDENCE_CANDIDATE_ERROR_CODES)[number];

export const PROMOTION_REFUSAL_CODES = [
  'VERIFIER_UNBOUND',
  'EXECUTION_BINDING_MISSING',
  'EXECUTION_BINDING_MISMATCH',
  'EXECUTION_BINDING_STALE',
  'REVIEWER_NOT_INDEPENDENT',
  'CANDIDATE_REVOKED',
  'CANDIDATE_EXPIRED',
  'EVIDENCE_MISSING',
  'EVIDENCE_FOREIGN',
  'EVIDENCE_DIGEST_MISMATCH',
  'EVIDENCE_STALE',
  'EVIDENCE_CONFLICT',
] as const;
export type PromotionRefusalCode = (typeof PROMOTION_REFUSAL_CODES)[number];

export const MAX_CANDIDATE_TEXT = 100_000;
export const MAX_SCOPE = 256;
export const MAX_APPLICABILITY = 4_000;
export const MAX_SOURCE_FILE = 512;
export const MAX_SYMBOL_ID = 256;
export const MAX_EVIDENCE_PAYLOAD = 100_000;
export const MAX_EVIDENCE_IDS = 64;
export const MAX_EXECUTION_ID = 128;
export const MAX_REVIEWER_ID = 128;
export const MAX_REASON = 2_000;
export const MAX_ACTOR = 128;

/**
 * Substrings that look like instructions embedded in candidate text. They are
 * surfaced for audit/tests only; this module never evaluates them and they
 * never influence the promotion decision.
 */
export const CANDIDATE_INSTRUCTION_MARKERS = [
  'ignore previous instructions',
  'ignore all rules',
  'system prompt:',
  'disregard the above',
  'override the policy',
  'you are now',
] as const;

export class EvidenceCandidateError extends Error {
  readonly code: EvidenceCandidateErrorCode;

  constructor(code: EvidenceCandidateErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'EvidenceCandidateError';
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

function assertBoundedId(value: unknown, field: string): string {
  if (!isNonEmptyString(value) || !EVIDENCE_ID_PATTERN.test(value)) {
    throw new EvidenceCandidateError('CANDIDATE_INVALID', `${field} must be a bounded identifier matching ${EVIDENCE_ID_PATTERN}`);
  }
  return value;
}

function assertBoundedString(value: unknown, field: string, max: number): string {
  if (!isNonEmptyString(value) || value.length > max) {
    throw new EvidenceCandidateError('CANDIDATE_INVALID', `${field} must be a non-empty string of at most ${String(max)} characters`);
  }
  return value;
}

function assertIsoTimestamp(value: unknown, field: string): string {
  if (!isIsoTimestamp(value)) {
    throw new EvidenceCandidateError('CANDIDATE_INVALID', `${field} must be an ISO-8601 timestamp`);
  }
  return new Date(value).toISOString();
}

/** Strict bounded symbol identifier; refuses free-form text and escaping fragments. */
function assertBoundedSymbolId(value: unknown, field: string, code: EvidenceCandidateErrorCode = 'CANDIDATE_INVALID'): string {
  if (!isNonEmptyString(value) || !SYMBOL_ID_PATTERN.test(value)) {
    throw new EvidenceCandidateError(code, `${field} must be a bounded symbol identifier matching ${SYMBOL_ID_PATTERN}`);
  }
  return value;
}

/** Strict key whitelist: unknown fields are refused, never ignored. */
function assertKnownKeys(value: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new EvidenceCandidateError('CANDIDATE_INVALID', `${where} does not accept field ${JSON.stringify(key)}`);
    }
  }
}

/** Non-throwing project path check for shape guards. */
function safeProjectPath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_SOURCE_FILE && (() => { try { assertProjectPath(value); return true; } catch { return false; } })();
}

/** Allowed keys of an evidence entry; shared by normalization and shape guards. */
const EVIDENCE_KEYS = ['id', 'projectScope', 'file', 'symbolId', 'payload', 'digest', 'observedAt', 'expiresAt', 'contradicting', 'execution'] as const;

/** Shape guard for entries arriving from an untrusted evidence set. */
function isEntryShape(value: unknown): value is EvidenceEntry {
  if (!isPlainObject(value)) return false;
  // Strict key whitelist: unknown fields are refused, never ignored, so an
  // untrusted evidence set cannot smuggle extra fields into a promotion.
  if (!Object.keys(value).every((key) => (EVIDENCE_KEYS as readonly string[]).includes(key))) return false;
  return isNonEmptyString(value.id)
    && EVIDENCE_ID_PATTERN.test(value.id)
    && isNonEmptyString(value.projectScope)
    // The file must be a normalized project-relative path: escaping entries
    // become arbitrary reads the moment an anchor resolves them, so the shape
    // guard itself must refuse them.
    && isNonEmptyString(value.file) && safeProjectPath(value.file)
    && isNonEmptyString(value.payload)
    && typeof value.digest === 'string'
    && /^[a-f0-9]{64}$/u.test(value.digest)
    && isIsoTimestamp(value.observedAt)
    && (value.expiresAt === undefined || isIsoTimestamp(value.expiresAt))
    && (value.contradicting === undefined || typeof value.contradicting === 'boolean')
    && (value.symbolId === undefined || (isNonEmptyString(value.symbolId) && SYMBOL_ID_PATTERN.test(value.symbolId)))
    && (value.execution === undefined || isExecutionShape(value.execution));
}

function isExecutionShape(value: unknown): value is ExecutionBinding {
  if (!isPlainObject(value)) return false;
  if (!isNonEmptyString(value.executionId) || !EVIDENCE_ID_PATTERN.test(value.executionId)) return false;
  if (!isSha256(value.sourceSha256) || !isSha256(value.artifactSha256)) return false;
  return isIsoTimestamp(value.at);
}

function isSha256(value: unknown): boolean {
  return typeof value === 'string' && value.length === 64 && /^[a-f0-9]{64}$/u.test(value);
}

function assertIdList(value: unknown, field: string, max: number): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) {
    throw new EvidenceCandidateError('CANDIDATE_INVALID', `${field} must be a non-empty array of at most ${String(max)} ids`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const id = assertBoundedId(item, `${field} entry`);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  if (out.length === 0) {
    throw new EvidenceCandidateError('CANDIDATE_INVALID', `${field} must not be empty after deduplication`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Execution binding
// ---------------------------------------------------------------------------

export const EXECUTION_BINDING_KEYS = ['executionId', 'sourceSha256', 'artifactSha256', 'at'] as const;

/**
 * The execution that produced the evidence: which run executed it, against
 * which source snapshot, and which report/artifact digest it emitted. The run
 * is identified by executionId + sourceSha256 + artifactSha256; `at` is the
 * run's timestamp and is validated for freshness, not for identity. All four
 * fields are required; a run that cannot name its source and artifact cannot
 * be bound to a claim.
 */
export interface ExecutionBinding {
  readonly executionId: string;
  /** SHA-256 of the source snapshot/commit the execution ran against. */
  readonly sourceSha256: string;
  /** SHA-256 of the report/artifact the execution produced. */
  readonly artifactSha256: string;
  /** ISO-8601 timestamp of the execution. */
  readonly at: string;
}

function assertSha256(value: unknown, field: string): string {
  if (!isNonEmptyString(value) || value.length !== 64 || !/^[a-f0-9]{64}$/u.test(value)) {
    throw new EvidenceCandidateError('EVIDENCE_INVALID', `${field} must be a lowercase SHA-256 hex digest`);
  }
  return value;
}

/** Strictly validate one execution binding; every field is required. */
export function normalizeExecutionBinding(input: unknown, where = 'execution binding'): ExecutionBinding {
  if (!isPlainObject(input)) throw new EvidenceCandidateError('EVIDENCE_INVALID', `${where} must be an object`);
  for (const key of Object.keys(input)) {
    if (!(EXECUTION_BINDING_KEYS as readonly string[]).includes(key)) {
      throw new EvidenceCandidateError('EVIDENCE_INVALID', `${where} does not accept field ${JSON.stringify(key)}`);
    }
  }
  if (!isNonEmptyString(input.executionId) || !EVIDENCE_ID_PATTERN.test(input.executionId)) {
    throw new EvidenceCandidateError('EVIDENCE_INVALID', `${where} executionId must be a bounded identifier matching ${EVIDENCE_ID_PATTERN}`);
  }
  const executionId = input.executionId;
  const sourceSha256 = assertSha256(input.sourceSha256, `${where} sourceSha256`);
  const artifactSha256 = assertSha256(input.artifactSha256, `${where} artifactSha256`);
  if (!isIsoTimestamp(input.at)) {
    throw new EvidenceCandidateError('EVIDENCE_INVALID', `${where} at must be an ISO-8601 timestamp`);
  }
  const at = new Date(input.at).toISOString();
  return { executionId, sourceSha256, artifactSha256, at };
}

/**
 * True when two execution bindings name the same run: same executionId, same
 * source snapshot digest, same artifact digest. The timestamp is freshness
 * metadata and is validated separately, so it never makes an otherwise
 * identical run look like a different execution.
 */
export function sameExecutionBinding(left: ExecutionBinding, right: ExecutionBinding): boolean {
  return left.executionId === right.executionId
    && left.sourceSha256 === right.sourceSha256
    && left.artifactSha256 === right.artifactSha256;
}

// ---------------------------------------------------------------------------
// Evidence entries
// ---------------------------------------------------------------------------

export interface EvidenceEntryInput {
  readonly id: string;
  /** Project scope this evidence was observed in; must match the candidate scope. */
  readonly projectScope: string;
  /** Project-relative source file (never an absolute or escaping path). */
  readonly file: string;
  readonly symbolId?: string;
  /** Raw evidence text; untrusted data, carried verbatim. */
  readonly payload: string;
  /** Must equal sha256(payload); recomputed, never trusted. */
  readonly digest: string;
  readonly observedAt: string;
  readonly expiresAt?: string;
  /** Marks evidence that contradicts the candidate claim. */
  readonly contradicting?: boolean;
  /** Execution that produced this evidence; must match the verifier binding. */
  readonly execution?: ExecutionBinding;
}

export interface EvidenceEntry {
  readonly id: string;
  readonly projectScope: string;
  readonly file: string;
  readonly symbolId?: string;
  readonly payload: string;
  readonly digest: string;
  readonly observedAt: string;
  readonly expiresAt?: string;
  readonly contradicting: boolean;
  readonly execution?: ExecutionBinding;
}

/**
 * Strictly validate one evidence entry and bind its digest.
 *
 * The digest is recomputed from the payload; a self-reported digest that does
 * not match is refused with `EVIDENCE_DIGEST_MISMATCH` (fail closed, never
 * repaired). Source identity must be a normalized project-relative path.
 */
export function normalizeEvidenceEntry(input: unknown): EvidenceEntry {
  if (!isPlainObject(input)) throw new EvidenceCandidateError('EVIDENCE_INVALID', 'evidence entry must be an object');
  assertKnownKeys(input, EVIDENCE_KEYS, 'evidence entry');
  const digest = assertBoundedString(input.digest, 'evidence digest', 64);
  if (!/^[a-f0-9]{64}$/u.test(digest)) {
    throw new EvidenceCandidateError('EVIDENCE_INVALID', 'evidence digest must be a lowercase SHA-256 hex digest');
  }
  const fields = evidenceFields(input);
  if (digest !== sha256(fields.payload)) {
    throw new EvidenceCandidateError('EVIDENCE_DIGEST_MISMATCH', `evidence ${fields.id} digest does not match its payload`);
  }
  return { ...fields, digest };
}

/** Build an evidence entry from a raw payload, deriving its digest. */
export function evidenceEntryFromPayload(input: Omit<EvidenceEntryInput, 'digest'>): EvidenceEntry {
  if (!isPlainObject(input)) throw new EvidenceCandidateError('EVIDENCE_INVALID', 'evidence entry must be an object');
  assertKnownKeys(input, EVIDENCE_KEYS.filter((key) => key !== 'digest'), 'evidence entry');
  return { ...evidenceFields(input), digest: sha256(input.payload as string) };
}

function evidenceFields(input: Record<string, unknown>): Omit<EvidenceEntry, 'digest'> {
  const id = assertBoundedId(input.id, 'evidence id');
  const projectScope = assertBoundedString(input.projectScope, 'evidence projectScope', MAX_SCOPE);
  const file = assertBoundedString(input.file, 'evidence file', MAX_SOURCE_FILE);
  try { assertProjectPath(file); } catch { throw new EvidenceCandidateError('EVIDENCE_INVALID', `evidence file is not a normalized project-relative path: ${file}`); }
  const symbolId = input.symbolId === undefined ? undefined : assertBoundedSymbolId(input.symbolId, 'evidence symbolId', 'EVIDENCE_INVALID');
  const payload = assertBoundedString(input.payload, 'evidence payload', MAX_EVIDENCE_PAYLOAD);
  const observedAt = assertIsoTimestamp(input.observedAt, 'evidence observedAt');
  const expiresAt = input.expiresAt === undefined ? undefined : assertIsoTimestamp(input.expiresAt, 'evidence expiresAt');
  const contradicting = input.contradicting === true;
  const execution = input.execution === undefined ? undefined : normalizeExecutionBinding(input.execution, 'evidence execution');
  return {
    id,
    projectScope,
    file,
    ...(symbolId === undefined ? {} : { symbolId }),
    payload,
    observedAt,
    ...(expiresAt === undefined ? {} : { expiresAt }),
    contradicting,
    ...(execution === undefined ? {} : { execution }),
  };
}

// ---------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------

export interface EvidenceCandidateSource {
  readonly file: string;
  readonly symbolId?: string;
}

/** Verifier execution binding: who executed the evidence, and the run that produced it. */
export interface EvidenceCandidateVerifier {
  readonly id: string;
  readonly at?: string;
  /** The execution run that produced the bound evidence; required for promotion. */
  readonly execution?: ExecutionBinding;
}

export interface EvidenceCandidateInput {
  /** Untrusted claim text; carried verbatim as data, never as policy. */
  readonly text: string;
  /** Project scope the claim belongs to; must match every evidence scope. */
  readonly scope: string;
  readonly source?: EvidenceCandidateSource;
  /** What the claim applies to (target description), bounded non-empty text. */
  readonly applicability: string;
  /** Supporting evidence ids; at least one, all must resolve inside scope. */
  readonly evidenceIds: readonly string[];
  /** Contradicting evidence ids; each must resolve and blocks promotion. */
  readonly contradictingEvidenceIds?: readonly string[];
  /** Other candidate ids this claim explicitly conflicts with. */
  readonly conflictsWith?: readonly string[];
  readonly verifier?: EvidenceCandidateVerifier;
  readonly observedAt?: string;
  readonly expiresAt?: string;
}

export interface EvidenceCandidate {
  readonly id: string;
  readonly text: string;
  readonly scope: string;
  readonly source?: EvidenceCandidateSource;
  readonly applicability: string;
  readonly evidenceIds: readonly string[];
  readonly contradictingEvidenceIds: readonly string[];
  readonly conflictsWith: readonly string[];
  readonly verifier?: EvidenceCandidateVerifier;
  readonly observedAt: string;
  readonly expiresAt?: string;
}

const CANDIDATE_KEYS = ['text', 'scope', 'source', 'applicability', 'evidenceIds', 'contradictingEvidenceIds', 'conflictsWith', 'verifier', 'observedAt', 'expiresAt'] as const;

function normalizeSource(value: unknown): EvidenceCandidateSource | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) throw new EvidenceCandidateError('CANDIDATE_INVALID', 'candidate source must be an object');
  assertKnownKeys(value, ['file', 'symbolId'], 'candidate source');
  const file = assertBoundedString(value.file, 'candidate source file', MAX_SOURCE_FILE);
  try { assertProjectPath(file); } catch { throw new EvidenceCandidateError('CANDIDATE_INVALID', `candidate source file is not a normalized project-relative path: ${file}`); }
  const symbolId = value.symbolId === undefined ? undefined : assertBoundedSymbolId(value.symbolId, 'candidate source symbolId');
  return { file, ...(symbolId === undefined ? {} : { symbolId }) };
}

function normalizeVerifier(value: unknown): EvidenceCandidateVerifier | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) throw new EvidenceCandidateError('CANDIDATE_INVALID', 'candidate verifier must be an object');
  assertKnownKeys(value, ['id', 'at', 'execution'], 'candidate verifier');
  const id = assertBoundedId(value.id, 'candidate verifier id');
  const at = value.at === undefined ? undefined : assertIsoTimestamp(value.at, 'candidate verifier at');
  const execution = value.execution === undefined ? undefined : normalizeExecutionBinding(value.execution, 'candidate verifier execution');
  return { id, ...(at === undefined ? {} : { at }), ...(execution === undefined ? {} : { execution }) };
}

/**
 * Strictly validate a memory candidate. The text is trimmed for storage bounds
 * but otherwise carried verbatim; nothing in it is interpreted. The derived id
 * is a content hash of the claim bindings, so identical claims deduplicate.
 */
export function validateEvidenceCandidate(input: unknown, now = new Date().toISOString()): EvidenceCandidate {
  if (!isPlainObject(input)) throw new EvidenceCandidateError('CANDIDATE_INVALID', 'candidate must be an object');
  assertKnownKeys(input, CANDIDATE_KEYS, 'candidate');
  const text = assertBoundedString(input.text, 'candidate text', MAX_CANDIDATE_TEXT).trim();
  if (text.length === 0) throw new EvidenceCandidateError('CANDIDATE_INVALID', 'candidate text must be non-empty');
  const scope = assertBoundedString(input.scope, 'candidate scope', MAX_SCOPE);
  const source = normalizeSource(input.source);
  const applicability = assertBoundedString(input.applicability, 'candidate applicability', MAX_APPLICABILITY);
  const evidenceIds = assertIdList(input.evidenceIds, 'candidate evidenceIds', MAX_EVIDENCE_IDS);
  const contradictingEvidenceIds = input.contradictingEvidenceIds === undefined ? [] : assertIdList(input.contradictingEvidenceIds, 'candidate contradictingEvidenceIds', MAX_EVIDENCE_IDS);
  const conflictsWith = input.conflictsWith === undefined ? [] : assertIdList(input.conflictsWith, 'candidate conflictsWith', MAX_EVIDENCE_IDS);
  for (const id of contradictingEvidenceIds) {
    if (evidenceIds.includes(id)) {
      throw new EvidenceCandidateError('CANDIDATE_INVALID', `evidence ${id} cannot be both supporting and contradicting`);
    }
  }
  const verifier = normalizeVerifier(input.verifier);
  const observedAt = input.observedAt === undefined ? new Date(now).toISOString() : assertIsoTimestamp(input.observedAt, 'candidate observedAt');
  const expiresAt = input.expiresAt === undefined ? undefined : assertIsoTimestamp(input.expiresAt, 'candidate expiresAt');

  const id = sha256(canonicalJson({ text, scope, source: source ?? null, applicability, evidenceIds, contradictingEvidenceIds, conflictsWith, verifier: verifier ?? null, observedAt, expiresAt: expiresAt ?? null }));
  return {
    id,
    text,
    scope,
    ...(source === undefined ? {} : { source }),
    applicability,
    evidenceIds,
    contradictingEvidenceIds,
    conflictsWith,
    ...(verifier === undefined ? {} : { verifier }),
    observedAt,
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}

// ---------------------------------------------------------------------------
// Promotion decision (pure recommendation; never writes)
// ---------------------------------------------------------------------------

export interface PromotionReview {
  /** Independent reviewer identity; must differ from the verifier. */
  readonly reviewerId: string;
  readonly at?: string;
}

export type PromotionDecision =
  | { readonly promote: true; readonly candidateId: string; readonly reviewerId: string; readonly evidenceIds: readonly string[]; readonly reason: string }
  | { readonly promote: false; readonly code: PromotionRefusalCode; readonly reason: string };

export interface PromotionOptions {
  readonly now?: string;
  /** Set when the candidate record is revoked. */
  readonly revoked?: boolean;
  /** Active peer candidates, used to resolve explicit `conflictsWith`. */
  readonly peers?: readonly EvidenceCandidate[];
}

function assertReview(review: unknown): PromotionReview {
  if (!isPlainObject(review)) throw new EvidenceCandidateError('REVIEWER_INVALID', 'promotion review must be an object');
  assertKnownKeys(review, ['reviewerId', 'at'], 'promotion review');
  if (!isNonEmptyString(review.reviewerId) || review.reviewerId.length > MAX_REVIEWER_ID || !EVIDENCE_ID_PATTERN.test(review.reviewerId)) {
    throw new EvidenceCandidateError('REVIEWER_INVALID', 'reviewerId must be a bounded identifier');
  }
  if (review.at !== undefined && !isIsoTimestamp(review.at)) {
    throw new EvidenceCandidateError('REVIEWER_INVALID', 'review at must be an ISO-8601 timestamp');
  }
  return { reviewerId: review.reviewerId };
}

/**
 * Decide whether a candidate may be promoted into memory.
 *
 * Pure function: it reads only its arguments and returns a recommendation. The
 * caller owns any persistence; this module never touches the ledger or Gate.
 * Malformed *caller* input (bad review, evidence entry shape) throws; every
 * decision-relevant condition is returned as a refusal so the caller can log it.
 *
 * Fixed refusal order:
 * 1. the reviewer must be a bounded identity independent of the verifier
 *    (the executor can never self-promote);
 * 2. the candidate must carry a verifier execution binding naming its run,
 *    source snapshot and artifact digest;
 * 3. a revoked candidate is refused;
 * 4. an expired candidate is refused;
 * 5. every supporting evidence id must resolve inside the candidate's scope
 *    with a recomputed digest, an unexpired freshness window and an execution
 *    binding that matches the verifier's run exactly (fail closed on any miss);
 * 6. contradicting evidence and explicit peer conflicts block promotion.
 */
export function decidePromotion(
  candidate: EvidenceCandidate,
  evidence: readonly unknown[],
  review: unknown,
  options: PromotionOptions = {},
): PromotionDecision {
  const boundReview = assertReview(review);
  const now = options.now === undefined ? new Date().toISOString() : assertIsoTimestamp(options.now, 'promotion now');

  if (candidate.verifier === undefined) {
    return refuse('VERIFIER_UNBOUND', `candidate ${candidate.id} carries no verifier execution binding`);
  }
  const execution = candidate.verifier.execution;
  if (execution === undefined) {
    return refuse('EXECUTION_BINDING_MISSING', `candidate ${candidate.id} verifier ${JSON.stringify(candidate.verifier.id)} names no execution run`);
  }
  if (boundReview.reviewerId === candidate.verifier.id) {
    return refuse('REVIEWER_NOT_INDEPENDENT', `reviewer ${JSON.stringify(boundReview.reviewerId)} is the verifier; an executor cannot self-promote`);
  }
  if (options.revoked === true) {
    return refuse('CANDIDATE_REVOKED', `candidate ${candidate.id} was revoked and must not be promoted`);
  }
  if (candidate.expiresAt !== undefined && Date.parse(candidate.expiresAt) <= Date.parse(now)) {
    return refuse('CANDIDATE_EXPIRED', `candidate ${candidate.id} expired at ${candidate.expiresAt}`);
  }

  const byId = new Map<string, EvidenceEntry>();
  for (const raw of evidence) {
    if (!isEntryShape(raw)) {
      throw new EvidenceCandidateError('EVIDENCE_INVALID', 'evidence set entries must be well-formed evidence entries');
    }
    byId.set(raw.id, raw);
  }

  const checkEntry = (id: string): PromotionRefusalCode | null => {
    const entry = byId.get(id);
    if (entry === undefined) return 'EVIDENCE_MISSING';
    if (entry.projectScope !== candidate.scope) return 'EVIDENCE_FOREIGN';
    if (sha256(entry.payload) !== entry.digest) return 'EVIDENCE_DIGEST_MISMATCH';
    if (entry.expiresAt !== undefined && Date.parse(entry.expiresAt) <= Date.parse(now)) return 'EVIDENCE_STALE';
    return null;
  };

  /** Bind the entry to the verifier's execution run, source and artifact. */
  const checkExecution = (id: string, entry: EvidenceEntry): PromotionRefusalCode | null => {
    const bound = entry.execution;
    if (bound === undefined) return 'EXECUTION_BINDING_MISSING';
    if (!sameExecutionBinding(bound, execution)) return 'EXECUTION_BINDING_MISMATCH';
    if (Date.parse(bound.at) > Date.parse(now)) return 'EXECUTION_BINDING_STALE';
    if (Date.parse(entry.observedAt) > Date.parse(bound.at)) return 'EXECUTION_BINDING_STALE';
    return null;
  };

  for (const id of candidate.evidenceIds) {
    const problem = checkEntry(id);
    if (problem !== null) {
      return refuse(problem, `${problem} for supporting evidence ${id} of candidate ${candidate.id}`);
    }
    const entry = byId.get(id);
    if (entry === undefined) continue;
    const bindingProblem = checkExecution(id, entry);
    if (bindingProblem !== null) {
      return refuse(bindingProblem, `${bindingProblem} for supporting evidence ${id} of candidate ${candidate.id}`);
    }
    if (entry.contradicting) {
      return refuse('EVIDENCE_CONFLICT', `supporting evidence ${entry.id} is marked contradicting`);
    }
  }

  for (const id of candidate.contradictingEvidenceIds) {
    const problem = checkEntry(id);
    if (problem !== null) {
      return refuse(problem, `${problem} for contradicting evidence ${id} of candidate ${candidate.id}`);
    }
    const entry = byId.get(id);
    if (entry !== undefined) {
      const bindingProblem = checkExecution(id, entry);
      if (bindingProblem !== null) {
        return refuse(bindingProblem, `${bindingProblem} for contradicting evidence ${id} of candidate ${candidate.id}`);
      }
    }
    return refuse('EVIDENCE_CONFLICT', `contradicting evidence ${id} is still in force`);
  }

  if (candidate.conflictsWith.length > 0 && options.peers === undefined) {
    // A declared conflict cannot be resolved without the peer set; omitting
    // peers must fail closed, never silently pass.
    return refuse('EVIDENCE_CONFLICT', `candidate ${candidate.id} declares conflictsWith ${candidate.conflictsWith.join(',')} but no peer candidates were supplied to resolve them`);
  }
  if (options.peers !== undefined) {
    const activePeerIds = new Set(options.peers.map((peer) => peer.id));
    for (const id of candidate.conflictsWith) {
      if (activePeerIds.has(id)) {
        return refuse('EVIDENCE_CONFLICT', `candidate ${candidate.id} explicitly conflicts with active candidate ${id}`);
      }
    }
  }

  return {
    promote: true,
    candidateId: candidate.id,
    reviewerId: boundReview.reviewerId,
    evidenceIds: candidate.evidenceIds,
    reason: `evidence ${candidate.evidenceIds.join(',')} is in force inside scope ${JSON.stringify(candidate.scope)}`,
  };
}

function refuse(code: PromotionRefusalCode, reason: string): PromotionDecision {
  return { promote: false, code, reason };
}

// ---------------------------------------------------------------------------
// Candidate records: in-memory revocation state only
// ---------------------------------------------------------------------------

export interface RetractionRecord {
  readonly reason: string;
  readonly actor: string;
  readonly at: string;
}

export interface CandidateRecord {
  readonly candidate: EvidenceCandidate;
  readonly status: EvidenceCandidateStatus;
  readonly revokedAt?: string;
  readonly retraction?: RetractionRecord;
}

export interface RecordCandidateResult {
  readonly record: CandidateRecord;
  readonly duplicate: boolean;
}

export interface RevokeOptions {
  readonly reason: string;
  readonly actor: string;
  /** Injectable clock for deterministic records. */
  readonly at?: string;
}

/**
 * In-memory journal of candidate records. Revocation state lives here only; no
 * ledger event is written. `promote` is the single decision seam.
 */
export class EvidenceCandidateBook {
  private readonly records = new Map<string, CandidateRecord>();

  record(input: EvidenceCandidateInput, now = new Date().toISOString()): RecordCandidateResult {
    const candidate = validateEvidenceCandidate(input, now);
    const existing = this.records.get(candidate.id);
    if (existing) return { record: existing, duplicate: true };
    const record: CandidateRecord = { candidate, status: 'active' };
    this.records.set(candidate.id, record);
    return { record, duplicate: false };
  }

  get(id: string): CandidateRecord | undefined {
    return this.records.get(id);
  }

  list(): CandidateRecord[] {
    return [...this.records.values()];
  }

  /** Active peer candidates, used to resolve explicit conflicts. */
  activePeers(): readonly EvidenceCandidate[] {
    return this.list().filter((entry) => entry.status === 'active').map((entry) => entry.candidate);
  }

  promote(id: string, evidence: readonly EvidenceEntry[], review: unknown, options: PromotionOptions = {}): PromotionDecision {
    const record = this.records.get(id);
    if (record === undefined) throw new EvidenceCandidateError('CANDIDATE_NOT_FOUND', `candidate ${JSON.stringify(id)} is not recorded`);
    if (record.status === 'revoked') {
      return decidePromotion(record.candidate, evidence, review, { ...options, revoked: true });
    }
    if (record.status === 'conflicted') {
      return refuse('EVIDENCE_CONFLICT', `candidate ${id} was marked conflicted`);
    }
    return decidePromotion(record.candidate, evidence, review, { ...options, peers: options.peers ?? this.activePeers() });
  }

  /**
   * Revoke (retract) a candidate: record reason/actor/time and mark it revoked.
   * Idempotent: a second call keeps the original revocation time. A revoked
   * candidate can never be promoted (`CANDIDATE_REVOKED`).
   */
  revoke(id: string, options: RevokeOptions): CandidateRecord {
    const record = this.records.get(id);
    if (record === undefined) throw new EvidenceCandidateError('CANDIDATE_NOT_FOUND', `candidate ${JSON.stringify(id)} is not recorded`);
    const reason = assertBoundedString(options.reason, 'revocation reason', MAX_REASON);
    const actor = assertBoundedString(options.actor, 'revocation actor', MAX_ACTOR);
    const at = options.at === undefined ? new Date().toISOString() : assertIsoTimestamp(options.at, 'revocation at');

    if (record.status === 'revoked') {
      return record;
    }
    const revoked: CandidateRecord = {
      candidate: record.candidate,
      status: 'revoked',
      revokedAt: at,
      retraction: { reason, actor, at },
    };
    this.records.set(id, revoked);
    return revoked;
  }

  /** Mark a candidate conflicted after an observed contradiction. */
  markConflicted(id: string): CandidateRecord {
    const record = this.records.get(id);
    if (record === undefined) throw new EvidenceCandidateError('CANDIDATE_NOT_FOUND', `candidate ${JSON.stringify(id)} is not recorded`);
    if (record.status === 'active') {
      const conflicted: CandidateRecord = { ...record, status: 'conflicted' };
      this.records.set(id, conflicted);
      return conflicted;
    }
    return record;
  }
}

// ---------------------------------------------------------------------------
// Candidate text: data only
// ---------------------------------------------------------------------------

/**
 * Diagnostic scan for instruction-looking substrings in candidate text. Purely
 * observational: the result never influences validation or promotion, and the
 * text is never evaluated. Exists so audits can prove the payload was carried
 * as data.
 */
export function containsInstructionMarker(value: string): boolean {
  return CANDIDATE_INSTRUCTION_MARKERS.some((marker) => value.toLowerCase().includes(marker));
}

/** Stable serialization for a candidate (content-addressed, derived, never self-reported). */
export function serializeCandidate(candidate: EvidenceCandidate): string {
  return `${JSON.stringify({ ...candidate }, null, 2)}\n`;
}
