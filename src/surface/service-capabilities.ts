/**
 * T-268 / M40-03: Surface capability and business-brain runtime bridge.
 *
 * A thin bridge that connects the surface layer to the M39/M40 capability
 * building blocks (knowledge ingest, host scanner, capability catalog and
 * multi-domain hybrid recall). It owns no business data and no authority
 * files: ingestion is read-only, discovery is a redacted snapshot, catalog
 * access is metadata-only, and recall is delegated to hybridRecall.
 *
 * Dependency strategy: every external dependency enters through a small
 * structural port (interface + default binding). A port that is not yet
 * stable can be replaced by a structured injection without touching this
 * module, so the bridge never imports a half-finished dependency directly.
 *
 * Safety contract:
 *   - knowledge ingestion is read-only (sqlite:// / docs:// / http:// slices);
 *   - host scanning is the read-only, redacted, SHA-256-fingerprinted scan;
 *   - catalog access returns metadata/evidence only, never asset bodies;
 *   - no network, database or business-DB access happens implicitly: every
 *     operation is driven by explicit structured input or an injected port.
 *
 * Dependency graph: this module imports only from ../capabilities and
 * ../memory (leaf modules); it never imports another surface module, so no
 * cycle can form through the surface layer.
 */

import type { HybridCandidateRecord, HybridRecallRequest, HybridRecallResponse, RecallDomainName } from '../memory/hybrid-recall.ts';
import type { EmbeddingProvider, OllamaEmbeddingProviderOptions, VectorRecallConfig, VectorRecallSidecar, VectorSidecarSyncReport } from '../memory/vector-sidecar.ts';
import type { HostCapabilitySnapshot, HostScannerOptions } from '../capabilities/host-scanner.ts';
import type {
  CapabilityAsset,
  CapabilityAssetKind,
  CapabilityAssetStatus,
} from '../capabilities/asset-contract.ts';
import type { CapabilityAssetCatalog } from '../capabilities/asset-catalog.ts';
import type { HostAssetKind } from '../capabilities/host-scanner.ts';
import type { IngestSourceKind, KnowledgeIngestReport } from '../capabilities/knowledge-ingest.ts';
import type {
  KnowledgeFacetFilters,
  KnowledgeIndexSliceInput,
  KnowledgeMetadataRecord,
  KnowledgeSearchHit,
  KnowledgeSourceInput,
} from '../memory/knowledge-index.ts';
import type {
  EvidenceJudgeEvidence,
  EvidenceJudgeOutcome,
  EvidenceJudgment,
  JudgeEvidenceOptions,
} from '../memory/evidence-judge.ts';
import type {
  EvidenceRetrievalCandidate,
  EvidenceRetrievalHit,
  EvidenceRetrievalInput,
  EvidenceRetrievalLane,
  EvidenceRetrievalOptions,
  EvidenceRetrievalReport,
  EvidenceRetrievalRequest,
  EvidenceRetriever,
  ExpansionTermExtractor,
  StructureKeyExtractor,
} from '../memory/evidence-retrieval.ts';
import { createHash } from 'node:crypto';
import { bilingualLexicalTerms } from '../memory/tokenizer.ts';
import { filterByConditionGate, type ConditionGateVocabulary } from '../memory/condition-gate.ts';
import { buildCoverageReceipt, buildTaxonomyMap, type CoverageReceipt, type TaxonomyMap } from '../memory/knowledge-map.ts';
import {
  AuthorizedSqliteAttestor,
  AUTHORIZED_SQLITE_SOURCE_POLICIES,
  sqliteSourceRef,
  type AuthorizedSqliteSourcePolicy,
  type ExternalSqliteAttestation,
} from '../capabilities/sqlite-source-attestation.ts';

export const SERVICE_CAPABILITIES_SCHEMA = 'ano.service-capabilities/1' as const;

/** Bound for a project-relative source file derived from provenance. */
const MAX_SOURCE_FILE = 512;

// Re-exported so surface consumers (e.g. service-ops) can name the six-kind
// asset vocabulary through this module without reaching into ../capabilities.
export type { CapabilityAssetKind } from '../capabilities/asset-contract.ts';
export type { CapabilityAssetCatalog } from '../capabilities/asset-catalog.ts';

// ---------------------------------------------------------------------------
// Ports (structural injection; defaults bind to the current public APIs)
// ---------------------------------------------------------------------------

/** Read-only business knowledge ingestion (sqlite:// / docs:// / http://). */
export interface KnowledgeIngestPort {
  ingest(kind: IngestSourceKind, options: unknown): Promise<KnowledgeIngestReport>;
}

/** Read-only host capability discovery (MCP / Skill / Plugin / Tool). */
export interface HostScanPort {
  scan(roots: readonly string[], options?: HostScannerOptions): Promise<HostCapabilitySnapshot>;
}

/** Candidate set plus optional stores for the three recall lanes. */
export interface RecallSources {
  readonly records: readonly HybridCandidateRecord[];
  readonly historyStore?: unknown;
  readonly vectorSidecar?: {
    readonly enabled: boolean;
    syncActive(items: readonly { readonly id: string; readonly text: string; readonly contentDigest: string; readonly active: boolean }[]): Promise<VectorSidecarSyncReport>;
    search(query: string, topK?: number): Promise<{ readonly hits: readonly { readonly id: string; readonly score: number }[]; readonly enabled: boolean; readonly degraded: boolean; readonly provider?: string; readonly reason?: string }>;
    close(): void;
  };
  readonly stagingStore?: unknown;
}

/** Multi-domain hybrid recall (lexical + structure + optional vector). */
export interface HybridRecallPort {
  recall(request: HybridRecallRequest, sources: RecallSources): Promise<HybridRecallResponse>;
}

/** Metadata-only capability catalog access (build/discover/resolve). */
export interface AssetCatalogPort {
  build(root: string, now?: string): Promise<{ catalog: CapabilityAssetCatalog; quarantined: readonly unknown[] }>;
  resolve(root: string, catalog: CapabilityAssetCatalog, query: {
    project_id: string;
    kind: CapabilityAssetKind;
    id: string;
    version: string;
    now?: string;
  }): Promise<{ asset: CapabilityAsset; evidence: Record<string, unknown> }>;
}

/** T-272: incremental business knowledge index session (SQLite FTS5 cache). */
export interface KnowledgeIndexSession {
  readonly databasePath: string;
  upsertSource(source: KnowledgeSourceInput): {
    readonly source_key: string;
    readonly source_digest: string;
    readonly source_replaced: boolean;
    readonly inserted: number;
    readonly replaced: number;
    readonly deleted: number;
    readonly unchanged: number;
    readonly slice_count: number;
  };
  /** FTS5 lexical search with full provenance; read-only. */
  search(query: string, options?: { readonly limit?: number; readonly now?: string; readonly include_inactive?: boolean; readonly facets?: KnowledgeFacetFilters }): readonly KnowledgeSearchHit[];
  /** Exact zero-body match metadata for coverage receipts and condition gates. */
  searchMetadata?(query: string, options?: { readonly limit?: number; readonly now?: string; readonly include_inactive?: boolean; readonly facets?: KnowledgeFacetFilters }): {
    readonly matched_total: number;
    readonly matched: readonly KnowledgeMetadataRecord[];
    readonly hits: readonly KnowledgeMetadataRecord[];
  };
  /** Zero-body projection of all slice metadata for vocabulary and navigation. */
  listMetadata?(): readonly KnowledgeMetadataRecord[];
  getSlice(sourceKey: string, sliceId: string): {
    readonly source_key: string;
    readonly slice_id: string;
    readonly source_ref: string;
    readonly source_digest: string;
    readonly slice_digest: string;
    readonly text: string;
    readonly locator: string;
    readonly status: string;
  } | null;
  listSources(): readonly {
    readonly source_key: string;
    readonly source_ref: string;
    readonly source_digest: string;
    readonly captured_at: string;
    readonly slice_count: number;
    readonly status: string;
  }[];
  stats(): {
    readonly source_count: number;
    readonly slice_count: number;
    readonly fts_row_count: number;
    readonly storage_bytes: number;
    readonly rebuilt_at: string | null;
  };
  close(): void;
}

/** T-272: opens the persistent index for one project root (cache only, sources stay read-only). */
export interface KnowledgeIndexPort {
  open(root: string): Promise<KnowledgeIndexSession>;
}

/** T-273: local evidence judge (offline rule provider; network: false). */
export interface EvidenceJudgePort {
  judge(request: unknown, options?: JudgeEvidenceOptions): Promise<EvidenceJudgment>;
}

/** T-274: bounded evidence-driven multi-round retrieval orchestrator. */
export interface EvidenceRetrievalPort {
  produce(input: EvidenceRetrievalInput, options?: EvidenceRetrievalOptions): Promise<EvidenceRetrievalReport>;
}

/** T-275: citation + provenance projection of one knowledge hit. */
export interface KnowledgeCitation {
  readonly id: string;
  readonly text: string;
  readonly domains: readonly RecallDomainName[];
  readonly source_key: string;
  readonly slice_id: string;
  readonly source_ref: string;
  readonly source_digest: string;
  readonly locator: string;
  readonly captured_at: string;
  readonly status: string;
  readonly rank: number;
}

/** T-275: judge state projection attached to one accepted hit. */
export interface EvidenceJudgeStateProjection {
  readonly judgmentId: string;
  readonly outcome: EvidenceJudgeOutcome;
  readonly freshness: string;
  readonly degraded: boolean;
  readonly signals: readonly { readonly kind: string; readonly weight: number }[];
  readonly provider: string;
}

/** T-275: evidence-driven recall report (citations, provenance, judge states). */
export interface EvidenceRecallReport {
  readonly schema: typeof SERVICE_CAPABILITIES_SCHEMA;
  readonly query: string;
  readonly status: EvidenceRetrievalReport['status'];
  readonly hits: readonly EvidenceRetrievalHit[];
  readonly citations: readonly KnowledgeCitation[];
  readonly judge_states: readonly (EvidenceJudgeStateProjection & { readonly candidateId: string })[];
  readonly rounds: number;
  readonly effectiveRounds: number;
  readonly expansion: EvidenceRetrievalReport['expansion'];
  readonly budget_exhausted: EvidenceRetrievalReport['budgetExhausted'];
  readonly abstain: EvidenceRetrievalReport['abstain'];
  readonly counts: EvidenceRetrievalReport['counts'];
  readonly condition_rejections: readonly { readonly id: string; readonly reasons: readonly string[] }[];
  readonly coverage_receipt?: CoverageReceipt;
  readonly taxonomy_map?: TaxonomyMap;
  readonly vector_degraded: boolean;
  readonly vector_degraded_reason?: string;
  readonly vector_provider?: string;
  readonly index_stats: { readonly source_count: number; readonly slice_count: number };
}

/** Default bindings to the current public interfaces of T-264..T-274. */
export function defaultPorts(): {
  readonly knowledgeIngest: KnowledgeIngestPort;
  readonly hostScan: HostScanPort;
  readonly hybridRecall: HybridRecallPort;
  readonly assetCatalog: AssetCatalogPort;
  readonly knowledgeIndex: KnowledgeIndexPort;
  readonly evidenceJudge: EvidenceJudgePort;
  readonly evidenceRetrieval: EvidenceRetrievalPort;
} {
  // Lazy dynamic imports keep the bridge import-cycle free at module load and
  // let each dependency bind only when its port is actually used. These are
  // the same public functions the tests target directly.
  const ingest = async (kind: IngestSourceKind, options: unknown): Promise<KnowledgeIngestReport> => {
    const { ingestKnowledgeSource } = await import('../capabilities/knowledge-ingest.ts');
    return ingestKnowledgeSource(kind, options);
  };
  const scan = async (roots: readonly string[], options?: HostScannerOptions): Promise<HostCapabilitySnapshot> => {
    const { scanHostCapabilities } = await import('../capabilities/host-scanner.ts');
    return scanHostCapabilities(roots, options ?? {});
  };
  const recall = async (request: HybridRecallRequest, sources: RecallSources): Promise<HybridRecallResponse> => {
    const { hybridRecall } = await import('../memory/hybrid-recall.ts');
    return hybridRecall(request, sources as Parameters<typeof hybridRecall>[1]);
  };
  const assetCatalog: AssetCatalogPort = {
    async build(root, now) {
      const { buildCapabilityAssetCatalog } = await import('../capabilities/asset-catalog.ts');
      const build = await buildCapabilityAssetCatalog(root, now);
      return { catalog: build.catalog, quarantined: build.quarantined };
    },
    async resolve(root, catalog, query) {
      const { resolveCapabilityAsset } = await import('../capabilities/asset-catalog.ts');
      return resolveCapabilityAsset(root, catalog, query as Parameters<typeof resolveCapabilityAsset>[2]);
    },
  };
  const knowledgeIndex: KnowledgeIndexPort = {
    async open(root) {
      const { KnowledgeIndex } = await import('../memory/knowledge-index.ts');
      return KnowledgeIndex.open(root);
    },
  };
  const evidenceJudge: EvidenceJudgePort = {
    async judge(request, options) {
      const { judgeEvidence } = await import('../memory/evidence-judge.ts');
      return judgeEvidence(request, options);
    },
  };
  const evidenceRetrieval: EvidenceRetrievalPort = {
    async produce(input, options) {
      const { EvidenceRetrievalOrchestrator } = await import('../memory/evidence-retrieval.ts');
      const orchestrator = new EvidenceRetrievalOrchestrator(options ?? {});
      return orchestrator.produce(input);
    },
  };
  return { knowledgeIngest: { ingest }, hostScan: { scan }, hybridRecall: { recall }, assetCatalog, knowledgeIndex, evidenceJudge, evidenceRetrieval };
}

// ---------------------------------------------------------------------------
// Bridge service
// ---------------------------------------------------------------------------

export interface KnowledgeSourceSpec {
  readonly kind: IngestSourceKind;
  readonly source: string;
  readonly roots?: readonly string[];
  readonly query?: string;
  readonly columns?: readonly string[];
  readonly params?: readonly unknown[];
  readonly allowPublicNetwork?: boolean;
  readonly allowedHosts?: readonly string[];
  readonly maxChars?: number;
  readonly overlap?: number;
  readonly maxRows?: number;
}

export interface KnowledgeSyncItem {
  readonly source: string;
  readonly status: KnowledgeIngestReport['status'];
  readonly sliceCount: number;
  readonly sourceDigest: string;
  readonly error?: string;
}

export interface KnowledgeSyncReport {
  readonly schema: typeof SERVICE_CAPABILITIES_SCHEMA;
  readonly items: readonly KnowledgeSyncItem[];
  readonly totalSlices: number;
  readonly failures: number;
}

export interface CapabilitySummary {
  readonly kind: HostAssetKind;
  readonly id: string;
  readonly version: string | null;
  readonly status: string;
  readonly digest: string;
  readonly source: string;
}

export interface CapabilityListing {
  readonly schema: typeof SERVICE_CAPABILITIES_SCHEMA;
  readonly host: readonly CapabilitySummary[];
  readonly catalog: readonly { readonly kind: CapabilityAssetKind; readonly id: string; readonly version: string; readonly status: CapabilityAssetStatus }[];
}

export interface LoadedCapability {
  readonly asset: CapabilityAsset;
  readonly evidence: Record<string, unknown>;
}

/** T-272: one ingested source snapshot projected into the persistent index. */
export interface IndexedKnowledgeSource {
  readonly source_key: string;
  readonly source_ref: string;
  readonly source_digest: string;
  readonly slice_count: number;
  readonly upserted: {
    readonly inserted: number;
    readonly replaced: number;
    readonly deleted: number;
    readonly unchanged: number;
  };
}

/** T-272: report of an explicit capability sync that also refreshes the local index cache. */
export interface KnowledgeIndexSyncReport {
  readonly schema: typeof SERVICE_CAPABILITIES_SCHEMA;
  readonly ingested: readonly KnowledgeSyncItem[];
  readonly indexed: readonly IndexedKnowledgeSource[];
  readonly index_stats: { readonly source_count: number; readonly slice_count: number };
  readonly failures: number;
}

/** T-275: evidence-driven recall input assembled from read-only candidate sets. */
export interface EvidenceRecallInput {
  readonly query: string;
  readonly candidates: readonly HybridCandidateRecord[];
  readonly indexSession?: KnowledgeIndexSession | null;
  readonly domains?: readonly RecallDomainName[];
  readonly topK?: number;
  readonly maxRounds?: number;
  readonly candidateBudget?: number;
  readonly tokenBudget?: number;
  readonly vectorSidecar?: VectorRecallSidecar;
  readonly facets?: KnowledgeFacetFilters;
  readonly includeTaxonomyMap?: boolean;
  /** Deterministic clock for judge freshness; injectable for tests. */
  readonly now?: string;
  readonly vector?: VectorRecallConfig;
}

/** Deterministic source key derived from a source ref (bounded, stable across syncs). */
function knowledgeSourceKey(sourceRef: string): string {
  const key = createHash('sha256').update(sourceRef).digest('hex').slice(0, 32);
  return `src-${key}`;
}

/**
 * Map a docs:// source ref to a normalized project-relative file path. Only
 * docs:// slices inside the project root carry judge-usable file provenance;
 * sqlite:// and http:// slices have no project file and yield null so the judge
 * abstains honestly instead of being fed a fabricated locator.
 */
function projectFileOfSourceRef(sourceRef: string): string | null {
  if (!sourceRef.startsWith('docs://')) return null;
  const relative = sourceRef.slice('docs://'.length).replace(/^\/+/, '');
  if (relative.length === 0 || relative.includes('\0') || relative.includes('\\')) return null;
  const parts = relative.split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..')) return null;
  if (parts.some(part => /^[A-Za-z]:/u.test(part))) return null;
  return parts.join('/');
}

/** Source-ref schemes whose locator carries a project-relative file path. */
const LOCATOR_FILED_SCHEMES: readonly string[] = ['sqlite://', 'http://'];

function isLocatorFiledSourceRef(sourceRef: string): boolean {
  return LOCATOR_FILED_SCHEMES.some(prefix => sourceRef.startsWith(prefix));
}

/** Longest locator prefix that is also a prefix of the source ref. */
function locatorFilePrefix(sourceRef: string, locator: string): number {
  const bound = Math.min(sourceRef.length, locator.length);
  let index = 0;
  while (index < bound && locator[index] === sourceRef[index]) index += 1;
  return index;
}

/**
 * Project-relative file for a non-docs:// source: walk the `#`-separated
 * segments of the locator remainder (the part after the source ref) and take
 * the first segment that is a usable project-relative path. A locator carries
 * the file before the row/chunk boundary (`#path/to/file#row:1#chunk:1`), so
 * a row marker such as `row:1` is never mistaken for a file. Leading `/` on
 * the segment is stripped; an absolute or drive-qualified segment, a segment
 * with no directory component, or a locator carrying no path segment at all
 * yields null, so the judge abstains honestly instead of being fed a
 * fabricated locator.
 */
function locatorRelativeFile(sourceRef: string, locator: string): string | null {
  if (!isLocatorFiledSourceRef(sourceRef)) return null;
  const prefix = locatorFilePrefix(sourceRef, locator);
  if (prefix < sourceRef.length) return null;
  const segments = locator.slice(prefix).split('#');
  for (const segment of segments) {
    if (segment.length === 0) continue;
    const relative = segment.replace(/^\/+/, '');
    if (relative.length === 0 || relative.includes('\0') || relative.includes('\\')) continue;
    const parts = relative.split('/');
    if (parts.length < 2) continue;
    if (parts.some(part => part === '' || part === '.' || part === '..')) continue;
    if (parts.some(part => /^[A-Za-z]:/u.test(part))) continue;
    if (relative.length > MAX_SOURCE_FILE) continue;
    return relative;
  }
  return null;
}

/** Project-relative source file for one persistent-index hit. */
function knowledgeFileOfHit(hit: KnowledgeSearchHit): string | null {
  const relative = projectFileOfSourceRef(hit.source_ref);
  if (relative !== null) return relative;
  return locatorRelativeFile(hit.source_ref, hit.locator);
}

/** Project scope for judge evidence: the candidate's file directory, or the domain default. */
function projectScopeOf(candidate: { readonly file?: string | null }): string {
  if (candidate.file === undefined || candidate.file === null) return 'business-knowledge';
  const parts = candidate.file.split('/');
  parts.pop();
  return parts.length === 0 ? 'business-knowledge' : parts.join('/');
}

/** Project one index hit into a retrieval candidate (id + text only). */
function evidenceCandidateFromHit(hit: KnowledgeSearchHit): EvidenceRetrievalCandidate | null {
  if (hit.text.trim().length === 0) return null;
  const file = knowledgeFileOfHit(hit);
  return {
    id: `knowledge:${hit.source_key}:${hit.slice_id}`,
    text: hit.text,
    ...(file === null ? {} : { file }),
  };
}

/** Project one index hit into a full citation with provenance. */
function citationFromHit(hit: KnowledgeSearchHit): KnowledgeCitation {
  return {
    id: `knowledge:${hit.source_key}:${hit.slice_id}`,
    text: hit.text,
    domains: ['business'] as readonly RecallDomainName[],
    source_key: hit.source_key,
    slice_id: hit.slice_id,
    source_ref: hit.source_ref,
    source_digest: hit.source_digest,
    locator: hit.locator,
    captured_at: hit.captured_at,
    status: hit.status,
    rank: hit.rank,
  };
}

/** Deterministic expansion-term extractor: bilingual query tokens (ASCII + CJK). */
const evidenceExpansionExtractor: ExpansionTermExtractor = {
  extract(input) {
    const terms: string[] = [];
    for (const term of bilingualLexicalTerms(input.query)) {
      if (term.length === 0 || term.length > 64) continue;
      terms.push(term);
      if (terms.length >= 32) break;
    }
    return terms;
  },
};

/** Deterministic structure-key extractor: candidate id prefix + file tokens. */
const evidenceStructureKeyExtractor: StructureKeyExtractor = {
  extract(input) {
    const keys: string[] = [];
    const seen = new Set<string>();
    const push = (value: string | undefined) => {
      if (value === undefined || value === null || value.length === 0 || value.length > 64) return;
      if (seen.has(value)) return;
      seen.add(value);
      keys.push(value);
    };
    push(input.candidate.file);
    push(input.candidate.id.split(':')[0]);
    return keys;
  },
};

/** Map a judge outcome to the retrieval judge verdict. */
function verdictOf(judgment: EvidenceJudgment): 'accepted' | 'abstain' | 'rejected' {
  if (judgment.outcome === 'abstain' || judgment.degraded) return 'abstain';
  if (judgment.outcome === 'insufficient' || judgment.outcome === 'uncertain') return 'rejected';
  return 'accepted';
}

/** Empty-but-valid evidence recall report when no retriever lane exists. */
function emptyEvidenceReport(input: EvidenceRecallInput, now: string): EvidenceRecallReport {
  return {
    schema: SERVICE_CAPABILITIES_SCHEMA,
    query: input.query,
    status: 'complete',
    hits: [],
    citations: [],
    judge_states: [],
    rounds: 0,
    effectiveRounds: 0,
    expansion: { terms: [], structureKeys: [], termination: 'none' },
    budget_exhausted: { candidates: false, token: false, time: false },
    abstain: { count: 0, ids: [] },
    counts: {
      candidates: 0,
      hits: 0,
      visited: 0,
      duplicates: 0,
      malformed: 0,
      retrieverCalls: 0,
      judgeCalls: 0,
      judgeAbstain: 0,
      judgeReject: 0,
      judgeFailure: 0,
    },
    condition_rejections: [],
    vector_degraded: false,
    index_stats: { source_count: 0, slice_count: 0 },
  };
}

export interface BridgeOptions {
  readonly knowledgeIngest?: KnowledgeIngestPort;
  readonly hostScan?: HostScanPort;
  readonly hybridRecall?: HybridRecallPort;
  readonly assetCatalog?: AssetCatalogPort;
  readonly knowledgeIndex?: KnowledgeIndexPort;
  readonly evidenceJudge?: EvidenceJudgePort;
  readonly evidenceRetrieval?: EvidenceRetrievalPort;
  /** Explicit authorization policies for external SQLite provenance proofs. */
  readonly sqlitePolicies?: readonly AuthorizedSqliteSourcePolicy[];
}

/**
 * Surface bridge over knowledge ingestion, host/project capability discovery,
 * metadata-only catalog access and multi-domain hybrid recall.
 */
export class SurfaceCapabilityBridge {
  private readonly ingest: KnowledgeIngestPort;
  private readonly scan: HostScanPort;
  private readonly recall: HybridRecallPort;
  private readonly catalog: AssetCatalogPort;
  private readonly knowledgeIndex: KnowledgeIndexPort;
  private readonly evidenceJudge: EvidenceJudgePort;
  private readonly evidenceRetrieval: EvidenceRetrievalPort;
  private readonly sqlitePolicies: readonly AuthorizedSqliteSourcePolicy[];

  constructor(options: BridgeOptions = {}) {
    const defaults = defaultPorts();
    this.ingest = options.knowledgeIngest ?? defaults.knowledgeIngest;
    this.scan = options.hostScan ?? defaults.hostScan;
    this.recall = options.hybridRecall ?? defaults.hybridRecall;
    this.catalog = options.assetCatalog ?? defaults.assetCatalog;
    this.knowledgeIndex = options.knowledgeIndex ?? defaults.knowledgeIndex;
    this.evidenceJudge = options.evidenceJudge ?? defaults.evidenceJudge;
    this.evidenceRetrieval = options.evidenceRetrieval ?? defaults.evidenceRetrieval;
    this.sqlitePolicies = options.sqlitePolicies ?? AUTHORIZED_SQLITE_SOURCE_POLICIES;
  }

  /** Ingest a batch of read-only knowledge sources; never throws per source. */
  async syncKnowledge(sources: readonly KnowledgeSourceSpec[]): Promise<KnowledgeSyncReport> {
    const items: KnowledgeSyncItem[] = [];
    let totalSlices = 0;
    let failures = 0;
    for (const spec of sources) {
      const options: Record<string, unknown> = { source: spec.source, roots: spec.roots ?? [] };
      if (spec.query !== undefined) options.query = spec.query;
      if (spec.columns !== undefined) options.columns = spec.columns;
      if (spec.params !== undefined) options.params = spec.params;
      if (spec.allowPublicNetwork !== undefined) options.allowPublicNetwork = spec.allowPublicNetwork;
      if (spec.allowedHosts !== undefined) options.allowedHosts = spec.allowedHosts;
      if (spec.maxChars !== undefined) options.maxChars = spec.maxChars;
      if (spec.overlap !== undefined) options.overlap = spec.overlap;
      if (spec.maxRows !== undefined) options.maxRows = spec.maxRows;
      let report: KnowledgeIngestReport;
      try {
        report = await this.ingest.ingest(spec.kind, options);
      } catch (error) {
        failures += 1;
        items.push({
          source: spec.source,
          status: 'failed',
          sliceCount: 0,
          sourceDigest: '0'.repeat(64),
          error: error instanceof Error ? error.message.slice(0, 300) : 'unknown failure',
        });
        continue;
      }
      totalSlices += report.slice_count;
      if (report.status !== 'ok') failures += 1;
      items.push({
        source: report.source_ref,
        status: report.status,
        sliceCount: report.slice_count,
        sourceDigest: report.source_digest,
        ...(report.error === undefined ? {} : { error: report.error }),
      });
    }
    return { schema: SERVICE_CAPABILITIES_SCHEMA, items, totalSlices, failures };
  }

  /** Convert ingested slices into business-domain recall candidates. */
  slicesToCandidates(slices: readonly { readonly slice_id: string; readonly text: string; readonly source_ref: string; readonly status?: string; readonly locator?: string }[]) {
    const seen = new Set<string>();
    return slices.map(slice => {
      // SQLite ingestion currently allocates chunk ids per row, so two rows can
      // share slice-<source>-1. The locator carries the row boundary. Preserve
      // every slice without silently overwriting earlier rows in recall.
      const base = slice.locator ? `${slice.slice_id}:${slice.locator}` : slice.slice_id;
      const id = seen.has(base) ? `${base}:${createHash('sha256').update(`${base}\u0000${slice.text}`).digest('hex').slice(0, 16)}` : base;
      seen.add(id);
      return {
        id,
        text: slice.text,
        domains: ['business'] as readonly RecallDomainName[],
        status: slice.status === 'active' || slice.status === undefined ? 'active' as const : 'superseded' as const,
      };
    }) as readonly HybridCandidateRecord[];
  }

  /** Full-brain hybrid recall across memory/business/skills/tools/mcp/plugins. */
  async hybridSearch(
    query: string,
    candidates: readonly HybridCandidateRecord[],
    domains?: readonly RecallDomainName[],
    topK?: number,
  ): Promise<HybridRecallResponse> {
    const request: HybridRecallRequest = {
      query,
      ...(topK === undefined ? {} : { topK }),
      ...(domains === undefined ? {} : { domains }),
    };
    return this.recall.recall(request, { records: candidates } satisfies RecallSources);
  }

  /** Read-only host snapshot listing (metadata + digests only, redacted). */
  async listHostCapabilities(roots: readonly string[], options?: HostScannerOptions): Promise<readonly CapabilitySummary[]> {
    const snapshot = await this.scan.scan(roots, options);
    return snapshot.entries.map(entry => ({
      kind: entry.kind,
      id: entry.id,
      version: entry.version,
      status: entry.status,
      digest: entry.digest,
      source: entry.source,
    }));
  }

  /** Combined host + catalog capability listing; catalog metadata only. */
  async listCapabilities(
    roots: readonly string[],
    catalog?: CapabilityAssetCatalog,
  ): Promise<CapabilityListing> {
    const host = await this.listHostCapabilities(roots);
    const catalogEntries = catalog === undefined ? [] : catalog.entries.map(entry => ({
      kind: entry.kind,
      id: entry.id,
      version: entry.version,
      status: entry.status,
    }));
    return { schema: SERVICE_CAPABILITIES_SCHEMA, host, catalog: catalogEntries };
  }

  /** Metadata-only discovery from an already-built catalog. */
  listCatalogCapabilities(catalog: CapabilityAssetCatalog, filter: { kind?: CapabilityAssetKind; id?: string; status?: CapabilityAssetStatus } = {}) {
    return catalog.entries
      .filter(entry => (filter.kind === undefined || entry.kind === filter.kind)
        && (filter.id === undefined || entry.id === filter.id)
        && (filter.status === undefined || entry.status === filter.status))
      .map(entry => ({ kind: entry.kind, id: entry.id, version: entry.version, status: entry.status }));
  }

  /** On-demand exact-version load; fails closed on drift or non-active assets. */
  async loadCapability(root: string, catalog: CapabilityAssetCatalog, query: {
    project_id: string;
    kind: CapabilityAssetKind;
    id: string;
    version: string;
    now?: string;
  }): Promise<LoadedCapability> {
    const resolved = await this.catalog.resolve(root, catalog, query);
    return { asset: resolved.asset, evidence: resolved.evidence as Record<string, unknown> };
  }

  // -------------------------------------------------------------------------
  // T-272: explicit sync refreshes the persistent local index cache only
  // -------------------------------------------------------------------------

  /**
   * Explicit capability sync: ingest each source read-only, then upsert the
   * snapshot into the persistent knowledge index cache. Recall paths never
   * call this; only an explicit sync mutates the cache, and sources stay
   * read-only throughout.
   */
  async syncKnowledgeIndexed(root: string, sources: readonly KnowledgeSourceSpec[]): Promise<KnowledgeIndexSyncReport> {
    const session = await this.knowledgeIndex.open(root);
    try {
      const ingested: KnowledgeSyncItem[] = [];
      const indexed: IndexedKnowledgeSource[] = [];
      let failures = 0;
      for (const spec of sources) {
        const options: Record<string, unknown> = { source: spec.source, roots: spec.roots ?? [] };
        if (spec.query !== undefined) options.query = spec.query;
        if (spec.columns !== undefined) options.columns = spec.columns;
        if (spec.params !== undefined) options.params = spec.params;
        if (spec.allowPublicNetwork !== undefined) options.allowPublicNetwork = spec.allowPublicNetwork;
        if (spec.allowedHosts !== undefined) options.allowedHosts = spec.allowedHosts;
        if (spec.maxChars !== undefined) options.maxChars = spec.maxChars;
        if (spec.overlap !== undefined) options.overlap = spec.overlap;
        if (spec.maxRows !== undefined) options.maxRows = spec.maxRows;
        let report: KnowledgeIngestReport;
        try {
          report = await this.ingest.ingest(spec.kind, options);
        } catch (error) {
          failures += 1;
          ingested.push({
            source: spec.source,
            status: 'failed',
            sliceCount: 0,
            sourceDigest: '0'.repeat(64),
            error: error instanceof Error ? error.message.slice(0, 300) : 'unknown failure',
          });
          continue;
        }
        ingested.push({
          source: report.source_ref,
          status: report.status,
          sliceCount: report.slice_count,
          sourceDigest: report.source_digest,
          ...(report.error === undefined ? {} : { error: report.error }),
        });
        if (report.status !== 'ok' || report.slices.length === 0) continue;
        try {
          const sourceKey = knowledgeSourceKey(report.source_ref);
          // The index requires locator to start with source_ref; ingest
          // locators already carry the source prefix, so bind provenance as-is.
          const snapshot: KnowledgeSourceInput = {
            source_key: sourceKey,
            source_ref: report.source_ref,
            source_digest: report.source_digest,
            captured_at: report.captured_at,
            slices: report.slices.map(slice => ({
              slice_id: slice.slice_id,
              source_ref: slice.source_ref,
              source_digest: report.source_digest,
              text: slice.text,
              locator: slice.locator,
              captured_at: slice.captured_at,
              valid_from: slice.valid_from,
              valid_to: slice.valid_to,
              status: slice.status as KnowledgeIndexSliceInput['status'],
            })),
          };
          const upserted = session.upsertSource(snapshot);
          indexed.push({
            source_key: sourceKey,
            source_ref: report.source_ref,
            source_digest: report.source_digest,
            slice_count: upserted.slice_count,
            upserted: {
              inserted: upserted.inserted,
              replaced: upserted.replaced,
              deleted: upserted.deleted,
              unchanged: upserted.unchanged,
            },
          });
        } catch (error) {
          failures += 1;
          indexed.push({
            source_key: knowledgeSourceKey(report.source_ref),
            source_ref: report.source_ref,
            source_digest: report.source_digest,
            slice_count: 0,
            upserted: { inserted: 0, replaced: 0, deleted: 0, unchanged: 0 },
          });
          ingested[ingested.length - 1] = {
            ...ingested[ingested.length - 1]!,
            status: 'failed',
            error: error instanceof Error ? error.message.slice(0, 300) : 'index upsert failed',
          };
        }
      }
      return {
        schema: SERVICE_CAPABILITIES_SCHEMA,
        ingested,
        indexed,
        index_stats: { source_count: session.stats().source_count, slice_count: session.stats().slice_count },
        failures,
      };
    } finally {
      session.close();
    }
  }

  /** Read-only FTS5 search over the persistent index; full provenance. */
  async searchKnowledgeIndex(root: string, query: string, limit?: number): Promise<readonly KnowledgeSearchHit[]> {
    const session = await this.knowledgeIndex.open(root);
    try {
      return session.search(query, { ...(limit === undefined ? {} : { limit }) });
    } finally {
      session.close();
    }
  }

  // -------------------------------------------------------------------------
  // T-273 / T-274: evidence-driven recall (judge states, bounded expansion)
  // -------------------------------------------------------------------------

  /**
   * Evidence-driven recall: lexical candidates come from the persistent index
   * (read-only), structure candidates from the caller's assembled record set,
   * ranking is bounded RRF multi-round expansion, and every surviving hit is
   * judged by the local offline judge. No network, no hosted model, no
   * implicit writes.
   */
  async evidenceRecall(root: string, input: EvidenceRecallInput): Promise<EvidenceRecallReport> {
    const ownsSession = input.indexSession === undefined || input.indexSession === null;
    const session = ownsSession ? await this.knowledgeIndex.open(root).catch(() => null) : input.indexSession;
    let ownedVectorSidecar: VectorRecallSidecar | null = null;
    try {
      const now = input.now ?? new Date().toISOString();
      // Evidence entries exist only where provenance resolves to a normalized
      // project-relative file (docs:// slices inside the project root, or
      // sqlite/http slices whose locator carries the source file). Slices
      // whose provenance cannot be resolved yield no candidate, so the judge
      // honestly abstains for them instead of being fed a fabricated locator.
      const lexicalHitsRaw = session === null ? [] : session.search(input.query, { limit: 25, ...(input.facets === undefined ? {} : { facets: input.facets }) });
      const metadataSearch = session?.searchMetadata?.(input.query, {
        limit: 25,
        ...(input.facets === undefined ? {} : { facets: input.facets }),
      });
      const allMetadata = session?.listMetadata?.() ?? metadataSearch?.matched ?? [];
      const requestedAsOf = input.facets?.as_of ?? now;
      const requestedAsOfMs = Date.parse(requestedAsOf);
      const isCurrentMetadata = (row: KnowledgeMetadataRecord | undefined): row is KnowledgeMetadataRecord => row !== undefined
        && row.status === (input.facets?.status ?? 'active')
        && Date.parse(row.valid_from) <= requestedAsOfMs
        && (row.valid_to === null || Date.parse(row.valid_to) > requestedAsOfMs);
      const metadataById = new Map(allMetadata.map((row) => [`${row.source_key}\u0000${row.slice_id}`, row]));
      let vectorDegraded = false;
      let vectorDegradedReason: string | undefined;
      let vectorProvider: string | undefined;
      let vectorRanks = new Map<string, number>();
      if (input.vector?.enabled === true) {
        try {
          const { VectorSidecarIndex } = await import('../memory/vector-sidecar.ts');
          const sidecar = input.vectorSidecar ?? VectorSidecarIndex.create(root, {
            enabled: true,
            ...(input.vector.provider === undefined ? {} : { provider: input.vector.provider }),
            ...(input.vector.ollama === undefined ? {} : { ollama: input.vector.ollama }),
            ...(input.vector.embeddingTimeoutMs === undefined ? {} : { embeddingTimeoutMs: input.vector.embeddingTimeoutMs }),
            ...(input.vector.autoDegrade === undefined ? {} : { autoDegrade: input.vector.autoDegrade }),
          });
          if (input.vectorSidecar === undefined) ownedVectorSidecar = sidecar;
          const activeItems = allMetadata
            .filter((row) => isCurrentMetadata(row))
            .map((row) => {
              const record = session?.getSlice(row.source_key, row.slice_id);
              if (record === null || record === undefined) return null;
              return {
                id: `knowledge:${row.source_key}:${row.slice_id}`,
                text: `${row.title} ${row.category} ${row.platform} ${row.region} ${row.sku_model} ${record.text}`.trim(),
                contentDigest: record.slice_digest,
                active: true,
              };
            })
            .filter((item): item is NonNullable<typeof item> => item !== null);
          const synced = await sidecar.syncActive(activeItems);
          vectorDegraded = synced.degraded || synced.failed;
          vectorDegradedReason = synced.reason;
          vectorProvider = synced.provider;
          if (!synced.failed) {
            const result = await sidecar.search(input.query, 100);
            vectorDegraded ||= result.degraded;
            vectorDegradedReason ??= result.reason;
            vectorProvider ??= result.provider;
            vectorRanks = new Map(result.hits.map((hit, index) => [hit.id, index + 1]));
          }
        } catch (error) {
          vectorDegraded = true;
          vectorDegradedReason = error instanceof Error ? error.message : String(error);
        }
      }
      const knownPlatforms = [...new Set(allMetadata.map((row) => row.platform).filter(Boolean))];
      const knownRegions = [...new Set(allMetadata.map((row) => row.region).filter(Boolean))];
      const vocabulary: ConditionGateVocabulary = { knownPlatforms, knownRegions };
      const bm25Ranks = new Map(lexicalHitsRaw.map((hit, index) => [`${hit.source_key}\u0000${hit.slice_id}`, index + 1]));
      const vectorOnlyHits: KnowledgeSearchHit[] = [];
      if (vectorRanks.size > 0 && session !== null) {
        for (const [id, vectorRank] of vectorRanks) {
          if (!id.startsWith('knowledge:')) continue;
          const [, sourceKey, sliceId] = id.split(':');
          if (sourceKey === undefined || sliceId === undefined) continue;
          const key = `${sourceKey}\u0000${sliceId}`;
          if (bm25Ranks.has(key)) continue;
          const row = metadataById.get(key);
          if (!isCurrentMetadata(row)) continue;
          const record = session.getSlice(sourceKey, sliceId);
          if (record === null) continue;
          vectorOnlyHits.push({
            row_id: row.row_id,
            source_key: row.source_key,
            slice_id: row.slice_id,
            source_ref: row.source_ref,
            source_digest: record.source_digest,
            locator: row.locator,
            status: row.status,
            valid_from: row.valid_from,
            valid_to: row.valid_to,
            captured_at: row.captured_at,
            text: record.text,
            rank: 1 / 61 + 1 / (60 + vectorRank),
            match_mode: 'strict_and',
          });
        }
      }
      const lexicalHitsWithVector = [
        ...lexicalHitsRaw.map((hit, index) => ({
          ...hit,
          rank: 1 / (60 + index + 1) + (vectorRanks.has(`${hit.source_key}\u0000${hit.slice_id}`)
            ? 1 / (60 + vectorRanks.get(`${hit.source_key}\u0000${hit.slice_id}`)!)
            : 0),
        })),
        ...vectorOnlyHits,
      ].sort((left, right) => right.rank - left.rank || left.slice_id.localeCompare(right.slice_id));
      const directGate = filterByConditionGate(
        input.query,
        lexicalHitsWithVector,
        (hit) => {
          const row = metadataById.get(`${hit.source_key}\u0000${hit.slice_id}`);
          return {
            id: `knowledge:${hit.source_key}:${hit.slice_id}`,
            text: hit.text,
            platform: row?.platform ?? null,
            region: row?.region ?? null,
            skuModel: row?.sku_model ?? null,
          };
        },
        vocabulary,
      );
      const conditionRejections = [...directGate.rejected];
      const directHits = [...directGate.eligible].sort((left, right) => right.rank - left.rank || left.slice_id.localeCompare(right.slice_id));
      const directIds = new Set(directHits.map((hit) => `${hit.source_key}\u0000${hit.slice_id}`));
      const relationHits: KnowledgeSearchHit[] = [];
      if (session?.getSlice !== undefined && allMetadata.length > 0) {
        const metadataBySourceAndId = new Map(allMetadata.map((row) => [`${row.source_key}\u0000${row.slice_id}`, row]));
        const visited = new Set(directIds);
        for (const seed of directHits.slice(0, 3)) {
          const seedMetadata = metadataById.get(`${seed.source_key}\u0000${seed.slice_id}`);
          for (const relatedId of seedMetadata?.related_ids ?? []) {
            const key = `${seed.source_key}\u0000${relatedId}`;
            const related = metadataBySourceAndId.get(key);
            if (!isCurrentMetadata(related) || visited.has(key)) continue;
            visited.add(key);
            const record = session.getSlice(seed.source_key, related.slice_id);
            if (record === null) continue;
            relationHits.push({
              row_id: related.row_id,
              source_key: related.source_key,
              slice_id: related.slice_id,
              source_ref: related.source_ref,
              source_digest: record.source_digest,
              locator: related.locator,
              status: related.status,
              valid_from: related.valid_from,
              valid_to: related.valid_to,
              captured_at: related.captured_at,
              text: record.text,
              rank: seed.rank * 0.94,
              match_mode: 'soft_or',
            });
          }
        }
      }
      const relationMetadataById = new Map(relationHits.map((hit) => [`${hit.source_key}\u0000${hit.slice_id}`, metadataById.get(`${hit.source_key}\u0000${hit.slice_id}`)]));
      const relationGate = filterByConditionGate(
        input.query,
        relationHits,
        (hit) => {
          const row = relationMetadataById.get(`${hit.source_key}\u0000${hit.slice_id}`);
          return {
            id: `knowledge:${hit.source_key}:${hit.slice_id}`,
            text: hit.text,
            platform: row?.platform ?? null,
            region: row?.region ?? null,
            skuModel: row?.sku_model ?? null,
          };
        },
        vocabulary,
      );
      conditionRejections.push(...relationGate.rejected);
      const lexicalHits = [...directHits, ...relationGate.eligible];
      const vectorMatchedMetadata = vectorRanks.size === 0
        ? []
        : [...vectorRanks.keys()]
          .map((id) => {
            const parts = id.split(':');
            const row = metadataById.get(`${parts[1]}\u0000${parts[2]}`);
            return isCurrentMetadata(row) ? row : undefined;
          })
          .filter((row): row is KnowledgeMetadataRecord => row !== undefined);
      const matchedById = new Map<string, KnowledgeMetadataRecord>();
      for (const row of [...(metadataSearch?.matched ?? []), ...vectorMatchedMetadata]) {
        matchedById.set(`${row.source_key}\u0000${row.slice_id}`, row);
      }
      const survivingMatchedMetadata = [...matchedById.values()]
        .filter((row) => !conditionRejections.some((item) => item.id === `knowledge:${row.source_key}:${row.slice_id}`));
      const returnedMetadata = directHits.slice(0, input.topK ?? 10)
        .map((hit) => metadataById.get(`${hit.source_key}\u0000${hit.slice_id}`))
        .filter((row): row is KnowledgeMetadataRecord => row !== undefined);
      const coverageReceipt = metadataSearch === undefined ? undefined : buildCoverageReceipt({
        matched_total: survivingMatchedMetadata.length,
        returned: returnedMetadata.length,
        matched: survivingMatchedMetadata,
        returned_hits: returnedMetadata,
        top_k: input.topK ?? 10,
        ...(input.facets === undefined ? {} : { facets: input.facets }),
      });
      const taxonomyMap = input.includeTaxonomyMap && allMetadata.length > 0 ? buildTaxonomyMap(allMetadata) : undefined;
      // Authorized external SQLite sources are verified read-only and bound to
      // the current index snapshot; any mismatch excludes that hit entirely.
      const sqliteAttestors = session === null ? [] : this.sqlitePolicies.map(policy => new AuthorizedSqliteAttestor(session, policy));
      const authorizedSourceRefs = new Set(this.sqlitePolicies.map(policy => sqliteSourceRef(policy.databasePath)));
      const attestationCache = new Map<string, ExternalSqliteAttestation | null>();
      const isAuthorizedSource = (hit: Pick<KnowledgeSearchHit, 'source_ref'>): boolean => authorizedSourceRefs.has(hit.source_ref);
      const attestationFor = (hit: KnowledgeSearchHit): ExternalSqliteAttestation | null => {
        const key = `${hit.source_key}\u0000${hit.slice_id}\u0000${hit.locator}`;
        if (attestationCache.has(key)) return attestationCache.get(key) ?? null;
        let proof: ExternalSqliteAttestation | null = null;
        for (const attestor of sqliteAttestors) {
          if (attestor.matches(hit)) {
            proof = attestor.attest(hit);
            break;
          }
        }
        attestationCache.set(key, proof);
        return proof;
      };
      const acceptedHit = (hit: KnowledgeSearchHit): boolean => !isAuthorizedSource(hit) || attestationFor(hit) !== null;
      const knownLexicalCandidateIds = new Set(lexicalHits.map(hit => `knowledge:${hit.source_key}:${hit.slice_id}`));
      const evidence: EvidenceJudgeEvidence[] = [];
      const evidenceByCandidate = new Map<string, EvidenceJudgeEvidence[]>();
      for (const hit of lexicalHits) {
        const candidateId = `knowledge:${hit.source_key}:${hit.slice_id}`;
        if (!acceptedHit(hit)) {
          // Keep the candidate out of citations, but give the judge an explicit
          // empty evidence set so it records a provenance_missing abstention.
          evidenceByCandidate.set(candidateId, []);
          continue;
        }
        const id = `ev-${createHash('sha256').update(`${hit.source_key}\u0000${hit.slice_id}`).digest('hex').slice(0, 20)}`;
        if (isAuthorizedSource(hit)) {
          const proof = attestationFor(hit)!;
          const entry: EvidenceJudgeEvidence = {
            id,
            projectScope: 'business-knowledge',
            external: proof,
            payload: hit.text,
            digest: createHash('sha256').update(hit.text).digest('hex'),
            observedAt: hit.captured_at,
          };
          evidence.push(entry);
          evidenceByCandidate.set(candidateId, [entry]);
          continue;
        }
        const file = knowledgeFileOfHit(hit);
        if (file === null) continue;
        const entry: EvidenceJudgeEvidence = {
          id,
          // The judge requires evidence scope to equal the candidate scope;
          // both derive from the same project-relative file.
          projectScope: projectScopeOf({ id: '', text: '', file } as EvidenceRetrievalCandidate),
          file,
          payload: hit.text,
          digest: createHash('sha256').update(hit.text).digest('hex'),
          observedAt: hit.captured_at,
        };
        evidence.push(entry);
        evidenceByCandidate.set(candidateId, [entry]);
      }
      const structureCandidates: EvidenceRetrievalCandidate[] = input.candidates
        .filter(candidate => candidate.text.trim().length > 0)
        .map(candidate => {
          const file = candidate.files?.[0];
          return {
            id: candidate.id,
            text: candidate.text,
            ...(file === undefined ? {} : { file }),
          };
        });
      const retrievers: EvidenceRetriever[] = [];
      if (session !== null) {
        retrievers.push({
          kind: 'lexical',
          async retrieve(request) {
            const terms = request.expansionTerms ?? [];
            const query = terms.length === 0 ? input.query : `${input.query} ${terms.join(' ')}`;
            const searched = session.search(query, { limit: 25, ...(input.facets === undefined ? {} : { facets: input.facets }) });
            const filtered = filterByConditionGate(
              query,
              searched,
              (hit) => {
                const row = metadataById.get(`${hit.source_key}\u0000${hit.slice_id}`);
                return {
                  id: `knowledge:${hit.source_key}:${hit.slice_id}`,
                  text: hit.text,
                  platform: row?.platform ?? null,
                  region: row?.region ?? null,
                  skuModel: row?.sku_model ?? null,
                };
              },
              vocabulary,
            );
            conditionRejections.push(...filtered.rejected);
            const byId = new Set<string>();
            const candidates = [
              ...filtered.eligible,
              ...(terms.length === 0 ? [...vectorOnlyHits, ...relationGate.eligible] : []),
            ];
            return candidates
              .filter((hit) => {
                const id = `knowledge:${hit.source_key}:${hit.slice_id}`;
                if (byId.has(id)) return false;
                byId.add(id);
                return !conditionRejections.some((item) => item.id === id)
                  && (!isAuthorizedSource(hit) || knownLexicalCandidateIds.has(id));
              })
              .map(hit => evidenceCandidateFromHit(hit))
              .filter((hit): hit is EvidenceRetrievalCandidate => hit !== null);
          },
        });
      }
      if (structureCandidates.length > 0) {
        retrievers.push({
          kind: 'structure',
          async retrieve() { return structureCandidates; },
        });
      }
      if (retrievers.length === 0) return emptyEvidenceReport(input, now);
      const bridge = this;
      const judgments = new Map<string, EvidenceJudgment>();
      const report = await this.evidenceRetrieval.produce({
        query: input.query,
        retrievers,
        judge: {
          async judge(request) {
            const ownEvidence = evidenceByCandidate.get(request.candidate.id);
            const usableEvidence = ownEvidence ?? (request.candidate.id.startsWith('knowledge:')
              ? []
              : evidence.filter(entry => entry.external === undefined));
            const judgment = await bridge.judgeEvidence(request.candidate, usableEvidence, now);
            judgments.set(request.candidate.id, judgment);
            return verdictOf(judgment);
          },
        },
        expansionTerms: evidenceExpansionExtractor,
        structureKeys: evidenceStructureKeyExtractor,
      }, {
        ...(input.maxRounds === undefined ? {} : { maxRounds: input.maxRounds }),
        ...(input.candidateBudget === undefined ? {} : { candidateBudget: input.candidateBudget }),
        ...(input.tokenBudget === undefined ? {} : { tokenBudget: input.tokenBudget }),
        topK: input.topK ?? 10,
      });
      const citations: KnowledgeCitation[] = [];
      const citationById = new Map<string, KnowledgeCitation>();
      if (session !== null) {
        for (const hit of lexicalHits) {
          if (!acceptedHit(hit)) continue;
          const citation = citationFromHit(hit);
          citationById.set(citation.id, citation);
        }
      }
      /** Domain isolation: a citation is returned only when its own domain is requested. */
      const domainsRequested = input.domains === undefined;
      const citationAllowed = (citation: KnowledgeCitation): boolean => {
        if (domainsRequested) return true;
        if (citation.domains.length === 0) return false;
        return citation.domains.some(domain => (input.domains ?? []).includes(domain));
      };
      for (const hit of report.hits) {
        const citation = citationById.get(hit.id);
        if (citation !== undefined) {
          if (citationAllowed(citation)) citations.push(citation);
          continue;
        }
        // Structure-lane hits carry their own files/symbols as provenance.
        const record = input.candidates.find(candidate => candidate.id === hit.id);
        const files = record?.files ?? [];
        const domains = record?.domains ?? ['business'];
        if (!domainsRequested && !domains.some(domain => (input.domains ?? []).includes(domain))) continue;
        citations.push({
          id: hit.id,
          text: hit.text,
          domains,
          source_key: 'structure',
          slice_id: hit.id,
          source_ref: files.length > 0 ? files[0]! : 'structure-lane',
          source_digest: '',
          locator: files.length > 0 ? files.join(';') : 'structure-lane',
          captured_at: now,
          status: 'active',
          rank: hit.rank,
        });
      }
      const judgeStates = [...judgments.entries()].map(([candidateId, judgment]) => ({
        candidateId,
        judgmentId: judgment.judgmentId,
        outcome: judgment.outcome,
        freshness: judgment.freshness,
        degraded: judgment.degraded,
        signals: judgment.signals.map(signal => ({ kind: signal.kind, weight: signal.weight })),
        provider: judgment.provider,
      }));
      return {
        schema: SERVICE_CAPABILITIES_SCHEMA,
        query: input.query,
        status: report.status,
        hits: report.hits,
        citations,
        judge_states: judgeStates,
        rounds: report.rounds,
        effectiveRounds: report.effectiveRounds,
        expansion: report.expansion,
        budget_exhausted: report.budgetExhausted,
        abstain: report.abstain,
        counts: report.counts,
        condition_rejections: conditionRejections,
        ...(coverageReceipt === undefined ? {} : { coverage_receipt: coverageReceipt }),
        ...(taxonomyMap === undefined ? {} : { taxonomy_map: taxonomyMap }),
        vector_degraded: vectorDegraded,
        ...(vectorDegradedReason === undefined ? {} : { vector_degraded_reason: vectorDegradedReason }),
        ...(vectorProvider === undefined ? {} : { vector_provider: vectorProvider }),
        index_stats: session === null ? { source_count: 0, slice_count: 0 } : { source_count: session.stats().source_count, slice_count: session.stats().slice_count },
      };
    } finally {
      ownedVectorSidecar?.close();
      if (ownsSession) session?.close();
    }
  }

  /**
   * Local judge call for one candidate against the read-only evidence set.
   * When no project-relative evidence exists (e.g. sqlite/http slices or a
   * candidate without a file), the bridge records an honest abstain: it never
   * feeds the judge synthesized self-evidence, which would let a candidate
   * judge against its own text.
   */
  private async judgeEvidence(candidate: EvidenceRetrievalCandidate, evidence: readonly EvidenceJudgeEvidence[], now: string): Promise<EvidenceJudgment> {
    const projectScope = projectScopeOf(candidate);
    if (evidence.length === 0) {
      const signals: EvidenceJudgment['signals'] = [{
        kind: 'provenance_missing',
        weight: -0.7,
        detail: 'no project-relative evidence exists for this candidate; the bridge abstains instead of synthesizing evidence',
      }];
      return {
        judgmentId: createHash('sha256').update(JSON.stringify({
          candidateId: candidate.id,
          candidateDigest: createHash('sha256').update(candidate.text).digest('hex'),
          sourceLocator: null,
          freshness: 'unknown',
          outcome: 'abstain',
          signals: signals.map(signal => ({ kind: signal.kind, weight: signal.weight })),
          provider: 'surface-bridge-abstain',
          budget: { evidence_considered: 0, evidence_truncated: 0, signal_steps: signals.length, deadline_ms: 0, deadline_exceeded: false },
        })).digest('hex'),
        candidateId: candidate.id,
        candidateDigest: createHash('sha256').update(candidate.text).digest('hex'),
        sourceLocator: null,
        freshness: 'unknown',
        outcome: 'abstain',
        signals,
        budget: { evidence_considered: 0, evidence_truncated: 0, signal_steps: signals.length, deadline_ms: 0, deadline_exceeded: false },
        provider: 'surface-bridge-abstain',
        network: false,
        degraded: false,
        explanation: `abstain for candidate ${candidate.id}: no resolvable project-relative evidence; judge never fed synthesized evidence`,
      };
    }
    return this.evidenceJudge.judge({
      candidate: {
        // The local judge requires a bounded identifier without ':' segments;
        // the retrieval candidate id (knowledge:<key>:<slice>) is projected to
        // a judge-safe id while the adapter keeps the full id for state.
        candidateId: candidate.id.replace(/[^A-Za-z0-9._-]/gu, '_').slice(0, 128),
        text: candidate.text,
        scope: projectScope,
        evidenceIds: evidence.map(entry => entry.id),
        contradictingEvidenceIds: [],
        observedAt: now,
      },
      evidence,
    }, { now });
  }
}

/** Convenience factory mirroring the surface service style. */
export function createSurfaceCapabilityBridge(options?: BridgeOptions): SurfaceCapabilityBridge {
  return new SurfaceCapabilityBridge(options);
}
