/**
 * Deterministic C0 condition-conflict gate for Post-RAG candidate verification.
 *
 * Pure, zero-dependency, fail-closed filtering over explicit structured
 * conditions observed in a query and a candidate fact record:
 *   1. Explicit alphanumeric model/SKU codes (e.g. `MZ-200-Pro`, `LX-500A`, `BX-12V`)
 *   2. Explicit platform/channel constraints (known corpus platforms or `<X>渠道`)
 *   3. Explicit region constraints (known corpus regions)
 *
 * Design boundaries (validated by Stage 2 & C0 ablations):
 * - Checks ONLY high-precision explicit condition conflicts; never performs
 *   broad noun/suffix guessing (which caused false rejections on words like
 *   "压仓货" / "跨境保税仓" in C0_entity).
 * - Preserves candidate ordering and recall: it never alters scores or applies
 *   aggressive score-margin truncation (which hurt multi-hop AllEvidence@5).
 * - Treats all query and candidate text as untrusted data.
 */

export interface ConditionGateCandidate {
  readonly id: string;
  readonly text: string;
  readonly platform?: string | null;
  readonly region?: string | null;
  readonly skuModel?: string | null;
}

export interface ConditionGateVocabulary {
  /** Corpus-declared platform/channel names (excluding universal values). */
  readonly knownPlatforms: readonly string[];
  /** Corpus-declared region names (excluding universal values). */
  readonly knownRegions: readonly string[];
  /** Platform values that apply universally and never conflict. */
  readonly universalPlatforms?: readonly string[];
  /** Region values that apply universally and never conflict. */
  readonly universalRegions?: readonly string[];
}

export interface ConditionConflictResult {
  readonly conflict: boolean;
  readonly reasons: readonly string[];
}

export interface ConditionGateFilterReport<T> {
  readonly eligible: readonly T[];
  readonly rejected: ReadonlyArray<{ readonly id: string; readonly reasons: readonly string[] }>;
}

const DEFAULT_UNIVERSAL_PLATFORMS: readonly string[] = ['全渠道', 'all', 'ALL'];
const DEFAULT_UNIVERSAL_REGIONS: readonly string[] = ['全国', '全球', 'all', 'ALL'];
const GENERIC_CHANNEL_PREFIXES = new Set(['电商', '全', '各', '多', '该', '本', '原', '支付']);

const MODEL_CODE_RE = /\b[A-Z]{2,5}-\d{2,4}(?:-[A-Za-z0-9]+|[A-Za-z])?\b/gu;
const LEADING_CHANNEL_RE = /^([\p{Script=Han}A-Za-z0-9]{2,8})渠道/u;

/** Extract normalized uppercase alphanumeric model/SKU identifiers from text. */
export function extractExplicitModelCodes(text: string): string[] {
  const matches = text.toUpperCase().match(MODEL_CODE_RE) ?? [];
  return [...new Set(matches)];
}

/** Extract explicit platform/channel mentions from a query against known vocabulary. */
export function extractExplicitChannels(query: string, knownPlatforms: readonly string[]): string[] {
  const mentioned: string[] = [];
  for (const platform of knownPlatforms) {
    if (platform.length > 0 && query.includes(platform) && !mentioned.includes(platform)) {
      mentioned.push(platform);
    }
  }
  const leading = LEADING_CHANNEL_RE.exec(query.trim())?.[1];
  if (leading !== undefined && !GENERIC_CHANNEL_PREFIXES.has(leading) && !mentioned.includes(leading)) {
    mentioned.push(leading);
  }
  return mentioned;
}

/** Extract explicit region mentions from a query against known vocabulary. */
export function extractExplicitRegions(query: string, knownRegions: readonly string[]): string[] {
  const mentioned: string[] = [];
  for (const region of knownRegions) {
    if (region.length > 0 && query.includes(region) && !mentioned.includes(region)) {
      mentioned.push(region);
    }
  }
  return mentioned;
}

/**
 * Evaluate deterministic C0 condition conflicts between a query and one candidate.
 * Returns `conflict: true` with explicit machine-readable reasons whenever an
 * explicit model code, platform/channel, or region condition is contradicted.
 */
export function evaluateConditionConflicts(
  query: string,
  candidate: ConditionGateCandidate,
  vocabulary: ConditionGateVocabulary,
): ConditionConflictResult {
  const reasons: string[] = [];
  const universalPlatforms = vocabulary.universalPlatforms ?? DEFAULT_UNIVERSAL_PLATFORMS;
  const universalRegions = vocabulary.universalRegions ?? DEFAULT_UNIVERSAL_REGIONS;

  const requiredModels = extractExplicitModelCodes(query);
  if (requiredModels.length > 0) {
    const candidateModels = extractExplicitModelCodes(
      `${candidate.skuModel ?? ''} ${candidate.text}`,
    );
    if (!requiredModels.every((model) => candidateModels.includes(model))) {
      reasons.push(`explicit-model-mismatch:${requiredModels.join(',')}`);
    }
  }

  const mentionedChannels = extractExplicitChannels(query, vocabulary.knownPlatforms);
  const candidatePlatform = candidate.platform ?? null;
  if (
    mentionedChannels.length > 0
    && candidatePlatform !== null
    && candidatePlatform.length > 0
    && !universalPlatforms.includes(candidatePlatform)
    && !mentionedChannels.includes(candidatePlatform)
  ) {
    reasons.push(`platform-conflict:${mentionedChannels.join(',')}!=${candidatePlatform}`);
  }

  const mentionedRegions = extractExplicitRegions(query, vocabulary.knownRegions);
  const candidateRegion = candidate.region ?? null;
  if (
    mentionedRegions.length > 0
    && candidateRegion !== null
    && candidateRegion.length > 0
    && !universalRegions.includes(candidateRegion)
    && !mentionedRegions.includes(candidateRegion)
  ) {
    reasons.push(`region-conflict:${mentionedRegions.join(',')}!=${candidateRegion}`);
  }

  return { conflict: reasons.length > 0, reasons };
}

/**
 * Filter a ranked candidate list through the C0 deterministic condition gate,
 * preserving relative order of surviving candidates and recording every
 * rejection reason.
 */
export function filterByConditionGate<T>(
  query: string,
  candidates: readonly T[],
  toSubject: (candidate: T) => ConditionGateCandidate,
  vocabulary: ConditionGateVocabulary,
): ConditionGateFilterReport<T> {
  const eligible: T[] = [];
  const rejected: Array<{ id: string; reasons: readonly string[] }> = [];
  for (const candidate of candidates) {
    const subject = toSubject(candidate);
    const result = evaluateConditionConflicts(query, subject, vocabulary);
    if (result.conflict) {
      rejected.push({ id: subject.id, reasons: result.reasons });
    } else {
      eligible.push(candidate);
    }
  }
  return { eligible, rejected };
}
