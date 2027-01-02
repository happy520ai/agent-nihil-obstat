import { AUDIT_SCOPES, type AuditContext, type AuditResult, type AuditScope, type OnlineScanner } from '../audit/types.ts';
import { resolve } from 'node:path';
import type { ProjectScanOptions } from '../core/project-scan.ts';
import type { VerifyStructureOptions } from '../gate/verify.ts';
import { Ledger } from '../ledger/ledger.ts';
import { frozenContextManifestSchema, verifyContextDraft, type FrozenContextManifest } from '../memory/context-verify.ts';
import { ANCHOR_PROBE_REQUEST_SCHEMA_VERSION, anchorProbeDefaultBudget, type AnchorProbeResponse, type AnchorProbeSnapshot } from '../memory/probe-contract.ts';
import { frozenProbeManifestSchema, ProbeManifestStore } from '../memory/probe-manifest.ts';
import type { GraphStore } from '../structure/store.ts';
import { parseGoTarget } from '../structure/go-target.ts';
import { anchorProbeSnapshotSampler } from './anchor-probe.ts';
import {
  assertTakeoverAllowsNativeWrite,
  memoryFactSurface,
  memoryProbeSurface,
  noteRelateSurface,
  noteReviseSurface,
  noteSurface,
  recallConnectedSurface,
  recallSurface,
  takeoverSurfaceField,
  type MemoryFactSurfaceInput,
  type MemoryProbeRunOptions,
  type MemoryRelateSurfaceInput,
  type MemoryReviseSurfaceInput,
  type NoteSurfaceInput,
  type RecallSurfaceInput,
} from './memory.ts';
import {
  existingProjectContext,
  existingProjectRoot,
  graphRootResolution,
  graphStatusOf,
  loadAuditRunner,
  loadGateVerify,
  loadGraphStore,
  loadReadinessSurface,
  prioritizeCaveats,
  resolveGraphScan,
  unavailableGraphRootResolution,
} from './service-shared.ts';
import {
  createSurfaceCapabilityBridge,
  type BridgeOptions,
  type CapabilityAssetCatalog,
  type KnowledgeSourceSpec,
  type LoadedCapability,
} from './service-capabilities.ts';
import type { HybridCandidateRecord, RecallDomainName } from '../memory/hybrid-recall.ts';
import type { CapabilityAssetKind } from '../capabilities/asset-contract.ts';

/** Host asset kind -> recall domain for the six-domain fused ranking. */
const HOST_KIND_DOMAIN: Readonly<Record<string, RecallDomainName>> = {
  mcp: 'mcp',
  skill: 'skills',
  tool: 'tools',
  plugin: 'plugins',
};

/** Catalog asset kind -> recall domain; `knowledge` maps to the business domain. */
const ASSET_KIND_DOMAIN: Readonly<Record<string, RecallDomainName>> = {
  knowledge: 'business',
  skill: 'skills',
  tool: 'tools',
  workflow: 'tools',
  mcp: 'mcp',
  plugin: 'plugins',
};

const CAPABILITY_DOMAINS: readonly RecallDomainName[] = ['memory', 'business', 'skills', 'tools', 'mcp', 'plugins'];

function capabilityDomains(value: unknown): readonly RecallDomainName[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const domains = value.filter((entry): entry is RecallDomainName =>
    typeof entry === 'string' && (CAPABILITY_DOMAINS as readonly string[]).includes(entry));
  return domains.length === 0 ? undefined : [...new Set(domains)];
}

function capabilityBridgeOptions(payload: Record<string, unknown>): BridgeOptions {
  // The bridge defaults bind to the real T-264/T-265/T-266/T-267 public
  // interfaces; capability calls never inject network scanners.
  return {};
}

function hostCandidates(entries: readonly { readonly kind: string; readonly id: string; readonly version: string | null; readonly source: string }[]): HybridCandidateRecord[] {
  return entries.map((entry) => ({
    id: `host:${entry.kind}:${entry.id}:${entry.version ?? '0'}`,
    text: `${entry.kind} ${entry.id} ${entry.version ?? ''} ${entry.source}`.trim(),
    domains: [HOST_KIND_DOMAIN[entry.kind] ?? 'tools'],
    status: 'active',
    eligibility: 'legacy_unreviewed',
  }));
}

function catalogCandidates(entries: readonly { readonly kind: string; readonly id: string; readonly version: string; readonly status: string }[]): HybridCandidateRecord[] {
  return entries.map((entry) => ({
    id: `catalog:${entry.kind}:${entry.id}:${entry.version}`,
    text: `${entry.kind} ${entry.id} ${entry.version}`,
    domains: [ASSET_KIND_DOMAIN[entry.kind] ?? 'business'],
    status: entry.status === 'active' ? 'active' : 'superseded',
    eligibility: 'governed',
  }));
}

function memoryCandidates(ledger: Ledger): HybridCandidateRecord[] {
  return ledger.listNotes().map((note) => ({
    id: `memory:${note.id}`,
    text: note.text,
    domains: ['memory'],
    status: 'active',
    eligibility: 'governed',
  }));
}

/** M41-01: capability track payload (list/load/sync/recall). */
export interface CapabilityTrackSurfaceInput {
  readonly roots?: readonly string[];
  readonly sources?: readonly { readonly kind?: string; readonly source: string; readonly roots?: readonly string[]; readonly query?: string; readonly columns?: readonly string[]; readonly params?: readonly unknown[]; readonly allowPublicNetwork?: true; readonly allowedHosts?: readonly string[]; readonly maxChars?: number; readonly overlap?: number; readonly maxRows?: number }[];
  readonly kind?: string;
  readonly id?: string;
  readonly version?: string;
  readonly project_id?: string;
  readonly query?: string;
  readonly domains?: readonly string[];
  readonly top_k?: number;
  /** T-275: bounded expansion rounds for evidence-driven recall (1..2). */
  readonly max_rounds?: number;
  /** T-275: retrieval candidate budget. */
  readonly candidate_budget?: number;
  /** T-275: retrieval token budget. */
  readonly token_budget?: number;
  readonly vector_enabled?: boolean;
  readonly facets?: { readonly category?: string; readonly platform?: string; readonly region?: string; readonly sku_model?: string; readonly related_ids?: string; readonly status?: 'active' | 'superseded' | 'revoked' | 'archived'; readonly as_of?: string };
  readonly taxonomy_map?: boolean;
  readonly allow_public_network?: true;
}

async function buildCatalogForRoot(projectRoot: string): Promise<CapabilityAssetCatalog> {
  const { buildCapabilityAssetCatalog } = await import('../capabilities/asset-catalog.ts');
  const built = await buildCapabilityAssetCatalog(projectRoot);
  return built.catalog;
}

/** Metadata-only host + catalog listing; never returns asset bodies. */
export async function capabilityListSurface(root: string, input: CapabilityTrackSurfaceInput): Promise<Record<string, unknown>> {
  const projectRoot = await existingProjectRoot(root);
  const bridge = createSurfaceCapabilityBridge(capabilityBridgeOptions({}));
  const roots = input.roots === undefined || input.roots.length === 0 ? [projectRoot] : input.roots;
  const listing = await bridge.listCapabilities(roots, await buildCatalogForRoot(projectRoot).catch(() => undefined));
  return {
    schema: 'ano.capability-track/1',
    operation: 'list',
    host: listing.host,
    catalog: listing.catalog,
    domains: CAPABILITY_DOMAINS,
    untrusted: true,
    limitations: ['Host entries are redacted metadata snapshots; catalog entries are metadata-only; no asset body is exposed through this listing.'],
  };
}

/** Exact-version capability load; fails closed on drift or non-active assets. */
export async function capabilityLoadSurface(root: string, input: CapabilityTrackSurfaceInput): Promise<Record<string, unknown>> {
  const projectRoot = await existingProjectRoot(root);
  const id = typeof input.id === 'string' ? input.id : '';
  const version = typeof input.version === 'string' ? input.version : '';
  const projectId = typeof input.project_id === 'string' ? input.project_id : '';
  if (!id || !version) throw new Error('capability load requires payload.id and payload.version');
  if (!projectId) throw new Error('capability load requires payload.project_id');
  const catalog = await buildCatalogForRoot(projectRoot);
  const bridge = createSurfaceCapabilityBridge(capabilityBridgeOptions({}));
  const loaded: LoadedCapability = await bridge.loadCapability(projectRoot, catalog, {
    project_id: projectId,
    kind: (input.kind ?? 'skill') as CapabilityAssetKind,
    id,
    version,
  });
  return {
    schema: 'ano.capability-track/1',
    operation: 'load',
    asset: loaded.asset,
    evidence: loaded.evidence,
    untrusted: true,
    limitations: ['The loaded asset is the exact pinned version resolved through the project catalog; loading never executes or transmits the asset.'],
  };
}

/** Read-only ingestion of explicit business knowledge sources; loopback-only by default. */
export async function capabilitySyncSurface(root: string, input: CapabilityTrackSurfaceInput): Promise<Record<string, unknown>> {
  const projectRoot = await existingProjectRoot(root);
  const specs: KnowledgeSourceSpec[] = (input.sources ?? []).map((source) => ({
    kind: source.kind as KnowledgeSourceSpec['kind'],
    source: source.source,
    ...(source.roots === undefined ? {} : { roots: source.roots }),
    ...(source.query === undefined ? {} : { query: source.query }),
    ...(source.columns === undefined ? {} : { columns: source.columns }),
    ...(source.params === undefined ? {} : { params: source.params }),
    ...(source.allowPublicNetwork === true ? { allowPublicNetwork: true } : {}),
    ...(source.allowedHosts === undefined ? {} : { allowedHosts: source.allowedHosts }),
    ...(source.maxChars === undefined ? {} : { maxChars: source.maxChars }),
    ...(source.overlap === undefined ? {} : { overlap: source.overlap }),
    ...(source.maxRows === undefined ? {} : { maxRows: source.maxRows }),
  }));
  if (specs.length === 0) throw new Error('capability sync requires payload.sources');
  const bridge = createSurfaceCapabilityBridge(capabilityBridgeOptions({}));
  // T-275: explicit sync is the only path that refreshes the persistent local
  // index cache; sources stay read-only and no network is implicit.
  const report = await bridge.syncKnowledgeIndexed(projectRoot, specs);
  return {
    operation: 'sync',
    schema: report.schema,
    // Backward-compatible projection of the ingested items.
    items: report.ingested,
    totalSlices: report.ingested.reduce((sum, item) => sum + item.sliceCount, 0),
    indexed: report.indexed,
    index_stats: report.index_stats,
    failures: report.failures,
    untrusted: true,
    limitations: ['Ingestion is read-only on every source; http:// sources default to loopback and require explicit allowPublicNetwork=true for public hosts.', 'Only this explicit sync writes the persistent knowledge index cache; recall paths never do.'],
  };
}

/** Six-domain fused recall over memory/business/skills/tools/mcp/plugins candidates. */
export async function capabilityRecallSurface(root: string, input: CapabilityTrackSurfaceInput): Promise<Record<string, unknown>> {
  const projectRoot = await existingProjectRoot(root);
  const query = typeof input.query === 'string' ? input.query : '';
  if (!query) throw new Error('capability recall requires payload.query');
  const ledger = await Ledger.open(projectRoot);
  try {
    const bridge = createSurfaceCapabilityBridge(capabilityBridgeOptions({}));
    const roots = input.roots === undefined || input.roots.length === 0 ? [projectRoot] : input.roots;
    const host = await bridge.listHostCapabilities(roots);
    const catalog = await buildCatalogForRoot(projectRoot).catch(() => undefined);
    const candidates: HybridCandidateRecord[] = [
      ...hostCandidates(host),
      ...(catalog === undefined ? [] : catalogCandidates(catalog.entries)),
      ...memoryCandidates(ledger),
    ];
    const domains = capabilityDomains(input.domains) ?? CAPABILITY_DOMAINS;
    const topK = typeof input.top_k === 'number' ? input.top_k : 10;
    // T-275: evidence-driven recall over the persistent knowledge index
    // (read-only) plus the assembled record set; returns citations with full
    // provenance, per-candidate judge states, bounded-expansion rounds and
    // budget flags. The legacy hybrid response fields stay for compatibility.
    const evidence = await bridge.evidenceRecall(projectRoot, {
      query,
      candidates,
      domains,
      topK,
      ...(input.max_rounds === undefined ? {} : { maxRounds: input.max_rounds }),
      ...(input.candidate_budget === undefined ? {} : { candidateBudget: input.candidate_budget }),
      ...(input.token_budget === undefined ? {} : { tokenBudget: input.token_budget }),
      ...(input.vector_enabled === true ? { vector: { enabled: true } } : {}),
      ...(input.facets === undefined ? {} : { facets: input.facets }),
      ...(input.taxonomy_map === undefined ? {} : { includeTaxonomyMap: input.taxonomy_map }),
    });
    const legacy = await bridge.hybridSearch(query, candidates, domains, topK);
    return {
      schema: 'ano.capability-track/1',
      operation: 'recall',
      query,
      domains,
      hits: legacy.hits,
      evidence_digest: legacy.evidenceDigest,
      filtered_counts: legacy.filteredCounts,
      vector_degraded: evidence.vector_degraded,
      ...(evidence.vector_degraded_reason === undefined ? {} : { vector_degraded_reason: evidence.vector_degraded_reason }),
      ...(evidence.vector_provider === undefined ? {} : { vector_provider: evidence.vector_provider }),
      candidate_domains: CAPABILITY_DOMAINS,
      // T-275 evidence-driven fields.
      citations: evidence.citations,
      judge_states: evidence.judge_states,
      rounds: evidence.rounds,
      effective_rounds: evidence.effectiveRounds,
      expansion: evidence.expansion,
      budget_exhausted: evidence.budget_exhausted,
      abstain: evidence.abstain,
      index_stats: evidence.index_stats,
      condition_rejections: evidence.condition_rejections,
      ...(evidence.coverage_receipt === undefined ? {} : { coverage_receipt: evidence.coverage_receipt }),
      ...(evidence.taxonomy_map === undefined ? {} : { taxonomy_map: evidence.taxonomy_map }),
      untrusted: true,
      limitations: ['Candidates are assembled from read-only host snapshots, the project catalog and ledger notes; the persistent index is read and never written by recall; nothing is fetched or executed implicitly.'],
    };
  } finally { ledger.close(); }
}

/** Task-only coverage tier; absent means the unchanged T1 strict default. */
function verifyTier(value: unknown): 'T0' | 'T1' | undefined {
  if (value === undefined) return undefined;
  if (value === 'T0' || value === 'T1') return value;
  throw new Error("verify tier must be 'T0' or 'T1'");
}

/** Tier is a task-verification policy; release/context are never downgraded. */
function assertTaskOnlyTier(input: Record<string, unknown>): void {
  if (input.tier !== undefined) throw new Error('tier is only allowed for task verification');
}

function taskVerificationScan(projectRoot: string, input: Record<string, unknown>): ProjectScanOptions | undefined {
  const raw = input.scan;
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('verify scan must be an object');
  const value = raw as Record<string, unknown>;
  const paths = (key: 'source_roots' | 'include' | 'exclude'): string[] | undefined => {
    const candidate = value[key];
    if (candidate === undefined) return undefined;
    if (!Array.isArray(candidate) || candidate.some((item) => typeof item !== 'string' || item.length === 0)) {
      throw new Error(`verify scan.${key} must be a non-empty string array`);
    }
    return candidate as string[];
  };
  const sourceRoots = paths('source_roots');
  const include = paths('include');
  const exclude = paths('exclude');
  return {
    ...(sourceRoots !== undefined ? { sourceRoots: sourceRoots.map((path) => resolve(projectRoot, path)) } : {}),
    ...(include !== undefined ? { include } : {}),
    ...(exclude !== undefined ? { exclude } : {}),
  };
}

export async function verifySurface(root: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const projectRoot = await existingProjectRoot(root);
  // T-072: Gate evidence writes behind the takeover state. `enforced` writes
  // ANO acceptance evidence; `recovery` and an unreadable policy fail closed.
  assertTakeoverAllowsNativeWrite(projectRoot);
  const taskId = typeof input.task_id === 'string' ? input.task_id : '';
  const argv = Array.isArray(input.argv) ? input.argv.filter((item): item is string => typeof item === 'string') : [];
  const tests = Array.isArray(input.test_files) ? input.test_files.filter((item): item is string => typeof item === 'string') : [];
  const idemKey = typeof input.idem_key === 'string' && input.idem_key ? input.idem_key : undefined;
  // Validate instead of silently defaulting an unsupported tier to T1.
  const tier = verifyTier(input.tier);
  if (!taskId || !argv.length || !tests.length) throw new Error('task_id, argv and test_files are required');
  // ADR-010 §6 opt-in structural coverage evidence. Caller review claims are
  // passed through only so verify can count them as untrusted; they never gate.
  const structure: boolean | VerifyStructureOptions | undefined =
    input.structure === true || (typeof input.structure === 'object' && input.structure !== null)
      ? input.structure as boolean | VerifyStructureOptions
      : undefined;
  const reviewItems = Array.isArray(input.review_items) ? input.review_items : undefined;
  const goTarget = input.go_target === undefined ? undefined : parseGoTarget(input.go_target);
  const targetMatrixId = typeof input.target_matrix_id === 'string' && input.target_matrix_id.length > 0 ? input.target_matrix_id : undefined;
  if (goTarget !== undefined && targetMatrixId === undefined) throw new Error('go_target requires target_matrix_id');
  if (goTarget === undefined && targetMatrixId !== undefined) throw new Error('target_matrix_id requires go_target');
  const scanInput = taskVerificationScan(projectRoot, input);
  // ADR-009 §9: resolve the scan before the ledger is opened so a failing scan
  // cannot leak an open ledger, and native verify sees the same read-only
  // `.pm/project.json` exclusions as brief/explore/rebuild.
  const scan = scanInput === undefined ? undefined : await resolveGraphScan(projectRoot, scanInput);
  const ledger = await Ledger.open(projectRoot);
  try {
    const Store = await loadGraphStore();
    const graph = await Store.open(projectRoot, scan !== undefined ? { scan } : {});
    const { verifyTask } = await loadGateVerify();
    try {
      const verdict = await verifyTask(projectRoot, taskId, {
        argv,
        testFiles: tests,
        ...(scan !== undefined ? { scan } : {}),
        ...(goTarget !== undefined ? { goTarget } : {}),
        ...(targetMatrixId !== undefined ? { targetMatrixId } : {}),
        ...(typeof input.timeout_ms === 'number' ? { timeoutMs: input.timeout_ms } : {}),
        ...(idemKey ? { idemKey } : {}),
        ...(structure !== undefined ? { structure } : {}),
        ...(reviewItems !== undefined ? { reviewItems } : {}),
      }, { ledger, graph }, { minimum: tier ?? 'T1', unknown: 'strict' });
      const caveats = prioritizeCaveats(verdict.caveats, new Set(verdict.blastRadius.uncovered), new Set(verdict.blastRadius.impacted));
      return { verdict: caveats === verdict.caveats ? verdict : { ...verdict, caveats } };
    } finally { graph.close(); }
  } finally { ledger.close(); }
}

const AUDIT_SEVERITY_RANK: Readonly<Record<string, number>> = { high: 0, medium: 1, low: 2, info: 3 };

/**
 * Runs one local audit scope. `ledger` is only opened for drift (task files),
 * `graph` only for governance (reusing the persisted Structure graph). No
 * network request is possible without an injected scanner plus confirm=true.
 */
export async function auditSurface(root: string, input: Record<string, unknown>, options: { onlineScanner?: OnlineScanner } = {}): Promise<AuditResult> {
  const projectContext = await existingProjectContext(root);
  const projectRoot = projectContext.root;
  const scope = typeof input.scope === 'string' ? input.scope as AuditScope : undefined;
  if (!scope || !AUDIT_SCOPES.includes(scope)) throw new Error(`audit requires one of: ${AUDIT_SCOPES.join(', ')}`);
  const context: AuditContext = {};
  let ledger: Ledger | undefined;
  let graph: GraphStore | undefined;
  try {
    if (scope === 'drift') {
      ledger = await Ledger.open(projectRoot);
      context.ledger = ledger;
    }
    if (scope === 'governance' && projectContext.structureUnavailable === undefined) {
      const Store = await loadGraphStore();
      graph = await Store.open(projectRoot, projectContext.scan !== undefined ? { scan: projectContext.scan } : {});
      if (!graph.revision) await graph.build();
      context.graph = graph;
    }
    const { runAudit } = await loadAuditRunner();
    const result = await runAudit(projectRoot, {
      scope,
      online: input.online === true,
      confirm: input.confirm === true,
      context: options.onlineScanner ? { ...context, onlineScanner: options.onlineScanner } : context,
    });
    if (result.findings.length <= 1) return result;
    const findings = [...result.findings].sort(
      (left, right) => (AUDIT_SEVERITY_RANK[left.severity] ?? 9) - (AUDIT_SEVERITY_RANK[right.severity] ?? 9),
    );
    return { ...result, findings };
  } finally { ledger?.close(); graph?.close(); }
}

export async function note(root: string, input: NoteSurfaceInput): Promise<Record<string, unknown>> {
  const projectRoot = await existingProjectRoot(root);
  const takeover = assertTakeoverAllowsNativeWrite(projectRoot);
  const ledger = await Ledger.open(projectRoot);
  try {
    const result = await noteSurface(ledger, input);
    return { status: result.status, duplicate: result.duplicate, eventId: result.eventId, note: result.note, ...(takeover === null ? {} : { takeover }) };
  } finally { ledger.close(); }
}

export async function recall(root: string, input: RecallSurfaceInput & {
  readonly record_ids?: readonly string[];
  /** M41-01: six-domain fused candidate filter for legacy-mode hits. */
  readonly domains?: readonly string[];
  /** M41-01: capability-hybrid recall switch. */
  readonly capability_hybrid?: true;
  /** M41-01: fused result size for capability-hybrid recall. */
  readonly top_k?: number;
  /** M41-01: explicit roots for host/catalog capability discovery. */
  readonly capability_roots?: readonly string[];
  readonly vector_enabled?: boolean;
  readonly facets?: { readonly category?: string; readonly platform?: string; readonly region?: string; readonly sku_model?: string; readonly related_ids?: string; readonly status?: 'active' | 'superseded' | 'revoked' | 'archived'; readonly as_of?: string };
  readonly taxonomy_map?: boolean;
}): Promise<Record<string, unknown>> {
  if (input.record_ids !== undefined && input.record_ids.length > 0) {
    const projectRoot = await existingProjectRoot(root);
    const ledger = await Ledger.open(projectRoot);
    try {
      const byId = new Map(ledger.listNotes().map((entry) => [entry.id, entry]));
      const seen = new Set<string>();
      const records = input.record_ids
        .filter((id) => {
          if (seen.has(id)) return false;
          seen.add(id);
          return byId.has(id);
        })
        .map((id) => {
          const n = byId.get(id)!;
          return {
            id: n.id,
            kind: n.kind,
            text: n.text,
            createdAt: n.createdAt,
            ...(n.anchor ? { anchor: n.anchor } : {}),
            untrusted: true as const,
          };
        });
      return {
        mode: 'record_fetch',
        requested: input.record_ids.length,
        returned: records.length,
        records,
        missing_ids: input.record_ids.filter((id) => !byId.has(id)),
        untrusted: true,
      };
    } finally {
      ledger.close();
    }
  }
  // Capability-hybrid is its own strict branch: its free-text query belongs to
  // the knowledge index, never to the legacy synthetic-history query parser.
  if (input.capability_hybrid === true) {
    const capabilityProjectRoot = await existingProjectRoot(root);
    const capabilityInput: CapabilityTrackSurfaceInput = {
      ...(input.query === undefined ? {} : { query: input.query }),
      ...(input.domains === undefined ? {} : { domains: input.domains }),
      ...(input.top_k === undefined ? {} : { top_k: input.top_k }),
      ...(input.capability_roots === undefined ? {} : { roots: input.capability_roots }),
      ...(input.facets === undefined ? {} : { facets: input.facets }),
      ...(input.taxonomy_map === undefined ? {} : { taxonomy_map: input.taxonomy_map }),
    };
    return await capabilityRecallSurface(capabilityProjectRoot, capabilityInput);
  }
  // Connected mode reads the imported store directly and is valid for non-Node,
  // non-Git roots; the native mode keeps its existing root validation.
  // Recall is read-only in every takeover state; it only reports the projection.
  if (input.source === 'connected') {
    const result = await recallConnectedSurface(root, input) as unknown as Record<string, unknown>;
    return { ...result, ...(takeoverSurfaceField(root) ?? {}) };
  }
  return await recallSurface(await existingProjectRoot(root), input) as unknown as Record<string, unknown>;
}

export interface RecallProbeSurfaceInput {
  readonly project_scope: string;
  readonly requirements?: readonly string[];
  readonly query?: string;
  readonly temporal_mode?: 'CURRENT' | 'AS_OF' | 'HISTORICAL';
  readonly as_of?: string;
  readonly budget?: { readonly max_candidates?: number; readonly max_nodes?: number; readonly max_depth?: number };
}

/**
 * `recall mode=probe`: a strictly read-only AnchorProbe run over the versioned
 * memory projection. It never freezes a manifest and never writes the ledger.
 */
export async function recallProbe(root: string, input: RecallProbeSurfaceInput): Promise<Record<string, unknown>> {
  const projectRoot = await existingProjectRoot(root);
  const ledger = await Ledger.open(projectRoot);
  try {
    const requiredFacts = [...(input.requirements ?? (input.query !== undefined ? [input.query] : []))];
    const request: Record<string, unknown> = {
      schema_version: ANCHOR_PROBE_REQUEST_SCHEMA_VERSION,
      request_id: 'req-recall-probe',
      root: projectRoot,
      project_scope: input.project_scope,
      required_facts: requiredFacts,
      budget: { ...anchorProbeDefaultBudget, ...(input.budget ?? {}) },
    };
    if (input.temporal_mode !== undefined) request.temporal_mode = input.temporal_mode;
    if (input.as_of !== undefined) request.as_of = input.as_of;
    const response = memoryProbeSurface(ledger, request);
    return { response, untrusted: true };
  } finally { ledger.close(); }
}

export interface ContextVerifySurfaceInput {
  readonly context_id: string;
  readonly project_scope: string;
  readonly draft: unknown;
  /**
   * Deterministic clock for the expiry check; defaults to the real time. TTL is
   * evaluated when the context is used, never backdated to the freeze instant.
   */
  readonly now?: string;
}

/**
 * `verify scope=context`: validate a draft against a frozen context manifest.
 * This branch is separate from Gate evidence: it never produces an
 * `evidence_id`, `verdict`, `done`, `approve` or `cutover` value.
 *
 * T-056 (AP-19) closed the freshness gap this branch used to have. A frozen
 * manifest is derived material, so the snapshot digests are re-sampled here and
 * handed to the validator as `current_snapshot`: a context whose ledger commit
 * moved on after the freeze is now BLOCKed with `snapshot_mismatch` instead of
 * being verified against a world that no longer exists. Only digests the frozen
 * context actually bound are compared — `ledger_digest` is mandatory, while
 * `graph_revision`/`source_fingerprint`/`connected_digest` are nullable and a
 * null frozen value means "not bound", so an unbound digest is never turned
 * into a false mismatch. If the re-sample itself fails, the branch fails closed
 * rather than skipping the comparison. `ProbeManifestStore.read`'s
 * `snapshot_fresh` flag stays an unconsumed store-level diagnostic: it compares
 * only the ledger digest, while the validator comparison below covers every
 * bound digest.
 */
export async function verifyContext(root: string, input: ContextVerifySurfaceInput): Promise<Record<string, unknown>> {
  assertTaskOnlyTier(input as unknown as Record<string, unknown>);
  const projectRoot = await existingProjectRoot(root);
  const contextId = typeof input.context_id === 'string' ? input.context_id : '';
  const projectScope = typeof input.project_scope === 'string' ? input.project_scope : '';
  if (!contextId) throw new Error('context verification requires context_id');
  if (!projectScope) throw new Error('context verification requires project_scope');
  const now = input.now ?? new Date().toISOString();
  if (Number.isNaN(Date.parse(now))) throw new Error('context verification now must be an ISO-8601 timestamp');
  const store = new ProbeManifestStore({ root: projectRoot });
  const read = store.read(contextId, projectScope, { now });
  if (read.status !== 'ok') {
    const detail = read.status === 'expired'
      ? ` (expires_at ${read.expires_at})`
      : read.status === 'cross_scope'
        ? ` (manifest scope ${read.manifest_scope})`
        : '';
    throw new Error(`context ${contextId} is not usable: ${read.status}${detail}`);
  }
  let sampled: AnchorProbeSnapshot;
  try {
    sampled = (await anchorProbeSnapshotSampler.sample(projectRoot, projectScope)).snapshot;
  } catch (error) {
    throw new Error(`context ${contextId} freshness could not be re-sampled; refusing to verify: ${error instanceof Error ? error.message : String(error)}`);
  }
  const manifest = probeManifestToFrozenContext(read.manifest);
  const frozen = manifest.snapshot;
  const currentSnapshot: AnchorProbeSnapshot = {
    project_scope: frozen.project_scope,
    ledger_digest: sampled.ledger_digest,
    graph_revision: frozen.graph_revision === null ? null : sampled.graph_revision,
    source_fingerprint: frozen.source_fingerprint === null ? null : sampled.source_fingerprint,
    connected_digest: frozen.connected_digest === null ? null : sampled.connected_digest,
  };
  return verifyContextDraft({
    manifest,
    draft: input.draft,
    root: projectRoot,
    now,
    current_snapshot: currentSnapshot,
  }) as unknown as Record<string, unknown>;
}

/**
 * Adapter from a frozen T-048 probe manifest to the flat T-049
 * FrozenContextManifest, following the field mapping in the context-verify
 * header. Missing or malformed fields raise an explicit error rather than
 * letting dirty data reach the verifier.
 */
export function probeManifestToFrozenContext(manifest: unknown): FrozenContextManifest {
  const parsed = frozenProbeManifestSchema.safeParse(manifest);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`probe manifest is not a valid frozen manifest: ${issue ? `${issue.path.join('.')}: ${issue.message}` : 'unknown schema error'}`);
  }
  const body = parsed.data;
  const projected: FrozenContextManifest = {
    schema_version: body.schema_version,
    context_id: body.context_id,
    created_at: body.freshness.frozen_at,
    expires_at: body.freshness.expires_at,
    root: body.binding.root,
    project_scope: body.binding.project_scope,
    temporal_mode: body.response.temporal_mode,
    execution_status: body.response.execution_status,
    budget_status: body.response.budget_status,
    snapshot: body.response.snapshot,
    coverage_gate: body.response.coverage_gate,
    // The v1 probe request carries no formalized parameter rules; every
    // asserted parameter is therefore reported as unformalized.
    rules: [],
    active_evidence: body.response.active_evidence,
    deprecated_tombstones: body.response.deprecated_tombstones,
  };
  const checked = frozenContextManifestSchema.safeParse(projected);
  if (!checked.success) {
    const issue = checked.error.issues[0];
    throw new Error(`probe manifest does not project to a valid frozen context: ${issue ? `${issue.path.join('.')}: ${issue.message}` : 'unknown schema error'}`);
  }
  return checked.data;
}

/**
 * Explicit versioned fact write (ADR-005 P1). Internal callable path for the
 * P2 tool contracts; it is not part of the MCP tool catalog yet, and the
 * legacy `note` branch above keeps its semantics untouched.
 */
export async function noteRevise(root: string, input: MemoryReviseSurfaceInput): Promise<Record<string, unknown>> {
  const projectRoot = await existingProjectRoot(root);
  const takeover = assertTakeoverAllowsNativeWrite(projectRoot);
  const ledger = await Ledger.open(projectRoot);
  try {
    const result = await noteReviseSurface(ledger, input);
    return { status: result.status, duplicate: result.duplicate, eventId: result.eventId, factKey: result.factKey, record: result.record, fact: result.fact, ...(takeover === null ? {} : { takeover }) };
  } finally { ledger.close(); }
}

/** Explicit typed relation write (ADR-005 §4.2); never changes fact state. */
export async function noteRelate(root: string, input: MemoryRelateSurfaceInput): Promise<Record<string, unknown>> {
  const projectRoot = await existingProjectRoot(root);
  const takeover = assertTakeoverAllowsNativeWrite(projectRoot);
  const ledger = await Ledger.open(projectRoot);
  try {
    const result = await noteRelateSurface(ledger, input);
    return { status: result.status, duplicate: result.duplicate, eventId: result.eventId, edge: result.edge, ...(takeover === null ? {} : { takeover }) };
  } finally { ledger.close(); }
}

/** Governed fact query path (ADR-005 §9): current/historical reads with versions and relations. */
export async function memoryFact(root: string, input: MemoryFactSurfaceInput): Promise<Record<string, unknown>> {
  const projectRoot = await existingProjectRoot(root);
  const ledger = await Ledger.open(projectRoot);
  try {
    return await memoryFactSurface(ledger, input) as unknown as Record<string, unknown>;
  } finally { ledger.close(); }
}

/** Read-only AnchorProbe over the versioned memory projection (P0 core, unchanged). */
export async function memoryProbe(root: string, input: Record<string, unknown>, options: MemoryProbeRunOptions = {}): Promise<AnchorProbeResponse> {
  const projectRoot = await existingProjectRoot(root);
  const ledger = await Ledger.open(projectRoot);
  try {
    return memoryProbeSurface(ledger, input, options);
  } finally { ledger.close(); }
}

export async function releaseVerification(root: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertTaskOnlyTier(input);
  const projectRoot = await existingProjectRoot(root);
  const { verifyReleaseSurface } = await loadReadinessSurface();
  return await verifyReleaseSurface(projectRoot, { ...input, idem_key: input.idem_key }) as unknown as Record<string, unknown>;
}

export async function rebuildGraph(root: string, scanInput?: ProjectScanOptions): Promise<Record<string, unknown>> {
  const context = await existingProjectContext(root);
  const projectRoot = context.root;
  if (scanInput === undefined && context.structureUnavailable !== undefined) {
    return {
      cache: 'graph',
      available: false,
      status: 'unavailable',
      reason: context.structureUnavailable.reason,
      detail: context.structureUnavailable.detail,
      partial: false,
      stale: false,
      revision: null,
      sourceFingerprint: null,
      files: null,
      symbols: null,
      edges: null,
      freshness: null,
      caveats: null,
      rootResolution: unavailableGraphRootResolution(root, projectRoot),
    };
  }
  const scan = scanInput === undefined ? context.scan : await resolveGraphScan(projectRoot, scanInput);
  const Store = await loadGraphStore();
  const graph = await Store.open(projectRoot, { ...(scan !== undefined ? { scan } : {}), rebuild: true });
  try {
    await graph.build();
    const outcome = graph.buildOutcome;
    if (outcome === undefined) throw new Error('graph build produced no outcome');
    const snapshot = graph.snapshot();
    const files = Object.keys(snapshot.files).length;
    return {
      cache: 'graph',
      status: graphStatusOf(outcome.status, files),
      partial: outcome.partial,
      stale: outcome.stale,
      ...(outcome.completed !== undefined ? { completed: outcome.completed, elapsedMs: outcome.completed.elapsedMs } : {}),
      ...(outcome.budget !== undefined ? { budget: outcome.budget } : {}),
      ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
      revision: snapshot.revision,
      sourceFingerprint: snapshot.sourceFingerprint,
      files,
      symbols: snapshot.symbols.length,
      edges: snapshot.edges.length,
      freshness: await graph.checkFreshness(),
      caveats: snapshot.caveats,
      rootResolution: scan?.rootResolution ?? graphRootResolution(undefined, projectRoot),
    };
  } finally { graph.close(); }
}

