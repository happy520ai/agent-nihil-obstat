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
  existingProjectRoot,
  graphRootResolution,
  graphStatusOf,
  loadAuditRunner,
  loadGateVerify,
  loadGraphStore,
  loadReadinessSurface,
  resolveGraphScan,
} from './service-shared.ts';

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
      return {
        verdict: await verifyTask(projectRoot, taskId, {
          argv,
          testFiles: tests,
          ...(scan !== undefined ? { scan } : {}),
          ...(goTarget !== undefined ? { goTarget } : {}),
          ...(targetMatrixId !== undefined ? { targetMatrixId } : {}),
          ...(typeof input.timeout_ms === 'number' ? { timeoutMs: input.timeout_ms } : {}),
          ...(idemKey ? { idemKey } : {}),
          ...(structure !== undefined ? { structure } : {}),
          ...(reviewItems !== undefined ? { reviewItems } : {}),
        }, { ledger, graph }, { minimum: tier ?? 'T1', unknown: 'strict' }),
      };
    } finally { graph.close(); }
  } finally { ledger.close(); }
}

/**
 * Runs one local audit scope. `ledger` is only opened for drift (task files),
 * `graph` only for governance (reusing the persisted Structure graph). No
 * network request is possible without an injected scanner plus confirm=true.
 */
export async function auditSurface(root: string, input: Record<string, unknown>, options: { onlineScanner?: OnlineScanner } = {}): Promise<AuditResult> {
  const projectRoot = await existingProjectRoot(root);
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
    if (scope === 'governance') {
      const Store = await loadGraphStore();
      graph = await Store.open(projectRoot);
      if (!graph.revision) await graph.build();
      context.graph = graph;
    }
    const { runAudit } = await loadAuditRunner();
    return await runAudit(projectRoot, {
      scope,
      online: input.online === true,
      confirm: input.confirm === true,
      context: options.onlineScanner ? { ...context, onlineScanner: options.onlineScanner } : context,
    });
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

export async function recall(root: string, input: RecallSurfaceInput & { readonly record_ids?: readonly string[] }): Promise<Record<string, unknown>> {
  if (input.record_ids !== undefined && input.record_ids.length > 0) {
    const projectRoot = await existingProjectRoot(root);
    const ledger = await Ledger.open(projectRoot);
    try {
      const wanted = new Set(input.record_ids);
      const records = ledger.listNotes()
        .filter((n) => wanted.has(n.id))
        .map((n) => ({
          id: n.id,
          kind: n.kind,
          text: n.text,
          createdAt: n.createdAt,
          ...(n.anchor ? { anchor: n.anchor } : {}),
          untrusted: true as const,
        }));
      return {
        mode: 'record_fetch',
        requested: input.record_ids.length,
        returned: records.length,
        records,
        missing_ids: input.record_ids.filter((id) => !records.some((r) => r.id === id)),
        untrusted: true,
      };
    } finally {
      ledger.close();
    }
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
  const projectRoot = await existingProjectRoot(root);
  const scan = await resolveGraphScan(projectRoot, scanInput);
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

