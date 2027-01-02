import { join, resolve } from 'node:path';
import { FileLockTimeoutError } from '../core/lock.ts';
import { gitTouchedFiles } from '../core/git.ts';
import type { ProjectScanOptions, ResolvedProjectScan } from '../core/project-scan.ts';
import { Ledger } from '../ledger/ledger.ts';
import { anchorSourceFromFileSystem, anchorSourceFromLookup, type MemoryAnchor } from '../memory/anchor.ts';
import { buildMemoryBrief, BRIEF_MAX_NOTES_PER_LIST, BRIEF_SERVICE_MAX_NOTE_CHARS, type MemoryBriefStructure } from '../memory/brief.ts';
import { compactBrief, toMicroProtocolBrief } from '../memory/brief-compact.ts';
import { ANCHOR_PROBE_REQUEST_SCHEMA_VERSION, anchorProbeDefaultBudget } from '../memory/probe-contract.ts';
import { ProbeManifestStore } from '../memory/probe-manifest.ts';
import { buildSessionContinuity } from '../memory/session-continuity.ts';
import type { GraphStore } from '../structure/store.ts';
import type { GraphSnapshot, SymbolNode } from '../structure/types.ts';
import { BRIEF_MAX_TASKS, enforceBriefByteBudget, prioritizeBriefTasks } from './brief-bounds.ts';
import { boundResponse, RESPONSE_LIMIT_BYTES } from './response-bounds.ts';
import { memoryProbeSurface, takeoverSurfaceField } from './memory.ts';
import { readPmTaskSourcePage } from './pm-source-read.ts';
import { readProjectSourcePage } from './source-read.ts';
import { toolCatalog } from './tool-catalog.ts';
import {
  connectedBriefSummary,
  connectedOnlyBrief,
  existingProjectContext,
  existingProjectRoot,
  graphRootResolution,
  graphStatusOf,
  ledgerFactKeys,
  loadGateBlast,
  loadGraphStore,
  prioritizeCaveats,
  projectScopeForRoot,
  readConnectionBriefStatus,
  readConnectionStatus,
  readStructureProjection,
  resolveGraphScan,
  unavailableGraphRootResolution,
  type BriefSurfaceInput,
  type StructureUnavailableReason,
} from './service-shared.ts';

export type { BriefSurfaceInput };

export interface ExploreSurfaceOptions {
  /** Zero-based index into relevance-ranked symbol matches. */
  readonly offset?: number;
  /** Skip the default 32 KB response cap (used by CLI `--full` and MCP's own response pager). */
  readonly full?: boolean;
  /** Override the byte cap for direct callers when `full` is not set. */
  readonly maxBytes?: number;
}

async function traceAsync<T>(
  phase: string,
  trace: ((event: { readonly phase: string; readonly startedMs: number; readonly endedMs: number }) => void) | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  const startedMs = performance.now();
  try { return await operation(); }
  finally {
    try { trace?.({ phase, startedMs, endedMs: performance.now() }); }
    catch { /* timing hooks never affect product behavior */ }
  }
}

function traceSync<T>(
  phase: string,
  trace: ((event: { readonly phase: string; readonly startedMs: number; readonly endedMs: number }) => void) | undefined,
  operation: () => T,
): T {
  const startedMs = performance.now();
  try { return operation(); }
  finally {
    try { trace?.({ phase, startedMs, endedMs: performance.now() }); }
    catch { /* timing hooks never affect product behavior */ }
  }
}

/** M41-01: read-only capability overview over explicit host roots. */
async function capabilityOverview(projectRoot: string, roots: readonly string[]): Promise<Record<string, unknown>> {
  const { createSurfaceCapabilityBridge } = await import('./service-capabilities.ts');
  const { buildCapabilityAssetCatalog } = await import('../capabilities/asset-catalog.ts');
  const bridge = createSurfaceCapabilityBridge();
  const listing = await bridge.listCapabilities(roots, await buildCapabilityAssetCatalog(projectRoot).then((built) => built.catalog).catch(() => undefined));
  return {
    schema: 'ano.capability-track/1',
    host: listing.host,
    catalog: listing.catalog,
    domains: ['memory', 'business', 'skills', 'tools', 'mcp', 'plugins'],
    source: 'explicit-roots',
    untrusted: true,
    limitations: ['The overview is assembled from read-only host snapshots and the project catalog; ingestion and loading are never triggered implicitly.'],
  };
}

export async function brief(
  root: string,
  input: BriefSurfaceInput = {},
  internal: {
    readonly lockTimeoutMs?: number;
    readonly capabilityRoots?: readonly string[];
    readonly unbounded?: boolean;
    readonly phaseTrace?: (event: { readonly phase: string; readonly startedMs: number; readonly endedMs: number }) => void;
    readonly connectionPhaseTrace?: (event: { readonly phase: string; readonly startedMs: number; readonly endedMs: number }) => void;
  } = {},
): Promise<Record<string, unknown>> {
  let projectRoot: string;
  let projectScan: ResolvedProjectScan | undefined;
  let structureUnavailable: StructureUnavailableReason | undefined;
  try {
    const context = await traceAsync('project-context-scan', internal.phaseTrace, () => existingProjectContext(root));
    projectRoot = context.root;
    projectScan = context.scan;
    structureUnavailable = context.structureUnavailable;
  } catch (nativeError) {
    // Native Ledger/Graph need a Node/Git root. A read-only Connect connection
    // may still answer; never create Graph/Ledger or scan other directories.
    const status = await readConnectionStatus(root);
    if ('error' in status) throw new Error(`Connect storage is unreadable: ${status.error}`);
    if (!status.connected) throw nativeError;
    return connectedOnlyBrief(status, root);
  }
  if (input.source_read === true && input.source_pm_tasks === true) {
    const page = readPmTaskSourcePage(projectRoot, {
      ...(input.source_pm_snapshot_id === undefined ? {} : { snapshotId: input.source_pm_snapshot_id }),
      ...(input.source_pm_cursor === undefined ? {} : { cursor: input.source_pm_cursor }),
      ...(input.source_pm_page_bytes === undefined ? {} : { pageBytes: input.source_pm_page_bytes }),
      ...(input.source_pm_task_ids === undefined ? {} : { taskIds: input.source_pm_task_ids }),
    });
    return {
      phase: 'P7',
      source_pm_tasks: page,
      source_read: { available: true, authority: 'authoritative-pm-tasks.json', snapshot_id: page.snapshot_id, complete: page.complete, has_more: page.has_more, next_cursor: page.next_cursor, untrusted: true },
    };
  }
  if (input.source_read === true && input.source_file !== undefined) {
    const allowPmFile = input.source_file === '.pm/tasks.json' || input.source_file === '.pm/sessions.json' ? input.source_file : undefined;
    const page = await readProjectSourcePage(projectRoot, {
      file: input.source_file,
      ...(allowPmFile === undefined ? {} : { allowPmFile }),
      ...(input.source_file_snapshot_id === undefined ? {} : { snapshotId: input.source_file_snapshot_id }),
      ...(input.source_file_cursor === undefined ? {} : { cursor: input.source_file_cursor }),
      ...(input.source_file_page_bytes === undefined ? {} : { pageBytes: input.source_file_page_bytes }),
    });
    return {
      phase: 'P7',
      source_file: page,
      source_read: { available: true, authority: 'project-file', snapshot_id: page.snapshot_id, complete: page.complete, has_more: page.has_more, next_cursor: page.next_cursor, untrusted: true },
    };
  }
  if (input.source_read === true) {
    const ledger = input.source_cursor === undefined && input.source_all_events !== true ? await Ledger.open(projectRoot) : undefined;
    try {
      const tasks = ledger?.getTasks() ?? [];
      const requestedIds = input.source_task_ids ?? (input.source_cursor !== undefined ? undefined : tasks.filter((task) => task.status === 'in_progress').map((task) => task.id));
      const selected = requestedIds === undefined ? tasks : requestedIds.map((id) => ledger?.getTask(id)).filter((task): task is NonNullable<typeof task> => task !== undefined && (input.source_cursor !== undefined || input.source_task_ids !== undefined || task.status === 'in_progress'));
      const missingTaskIds = input.source_all_events === true || input.source_cursor !== undefined ? [] : (requestedIds ?? []).filter((id) => !selected.some((task) => task.id === id));
      const files = input.source_files ?? [...new Set(selected.flatMap((task) => task.declaredFiles))];
      const request = {
        ...(input.source_snapshot_id === undefined ? {} : { snapshotId: input.source_snapshot_id }),
        ...(input.source_cursor === undefined ? {} : { cursor: input.source_cursor }),
        ...(input.source_page_bytes === undefined ? {} : { pageBytes: input.source_page_bytes }),
        ...(input.source_all_events === true || input.source_cursor !== undefined ? {} : { taskIds: requestedIds ?? [] }),
        ...(input.source_cursor !== undefined ? {} : { relatedFiles: files }),
        ...(input.source_all_events === true || input.source_cursor !== undefined || input.source_task_ids !== undefined ? {} : { taskStatus: 'in_progress' as const }),
        includeAllEvents: input.source_all_events === true,
        includeRelatedHistory: input.source_all_events !== true,
        missingTaskIds,
        ...(input.source_newest_first === undefined ? {} : { newestFirst: input.source_newest_first }),
      };
      const page = ledger ? await ledger.readSourcePage(request) : await Ledger.readSourcePage(projectRoot, request, internal);
      return {
        phase: 'P7',
        source_read: {
          available: true,
          authority: 'append-only-ledger',
          snapshot_id: page.snapshot_id,
          total_events: page.total_events,
          missing_task_ids: page.missing_task_ids,
          scope_complete: page.scope_complete,
          scope_hash: page.scope_hash,
          segment_count: page.segment_count,
          source_heads: page.source_heads,
          scope: page.scope,
          complete: page.complete,
          events_complete: !page.has_more,
          has_more: page.has_more,
          next_cursor: page.next_cursor,
          page_bytes: page.page_bytes,
          returned_bytes: page.returned_bytes,
          selected_task_ids: page.selected_task_ids,
          chunks: page.chunks,
          untrusted: true,
          limitations: ['This page contains exact serialized ANO ledger events only; it does not claim all project files, external PM history, or distributed replicas have been read. Use the cursor until complete=true.'],
        },
      };
    } finally { ledger?.close(); }
  }
  // A standalone budget opts into memory context unless micro_protocol owns it.
  const includeMemoryContext = input.include_memory_context === true || (input.context_budget !== undefined && input.micro_protocol !== true);
  const graphDisabled = input.scan === undefined && structureUnavailable !== undefined;
  const scan = input.scan !== undefined
    ? await traceAsync('explicit-graph-scan', internal.phaseTrace, () => resolveGraphScan(projectRoot, input.scan))
    : projectScan;
  const graphOpening = graphDisabled
    ? Promise.resolve<GraphStore | undefined>(undefined)
    : traceAsync('graph-open', internal.phaseTrace, async () => {
        const Store = await loadGraphStore();
        return Store.open(projectRoot, scan !== undefined ? { scan } : {});
      });
  const touchedReading = traceAsync('git-touched', internal.phaseTrace, () => gitTouchedFiles(projectRoot));
  const connectionReading = traceAsync('connect-brief-verification', internal.phaseTrace, () => readConnectionBriefStatus(projectRoot, internal.connectionPhaseTrace));
  // Attach handlers now (allSettled takes no callbacks) so a background
  // rejection can never surface as unhandled before its await point.
  const backgroundStartedMs = performance.now();
  const backgroundReadings = Promise.allSettled([graphOpening, touchedReading, connectionReading]);
  let ledger: Ledger;
  try {
    internal.phaseTrace?.({ phase: 'background-readings-started', startedMs: backgroundStartedMs, endedMs: performance.now() });
  } catch { /* timing hooks never affect product behavior */ }
  try { ledger = await traceAsync('ledger-open-verification', internal.phaseTrace, () => Ledger.open(projectRoot, internal)); }
  catch (error) {
    await backgroundReadings;
    const graphResult = (await Promise.allSettled([graphOpening]))[0];
    if (graphResult?.status === 'fulfilled' && graphResult.value !== undefined) graphResult.value.close();
    // A locked derived view means recovery is unknown, never an empty task list.
    // Do not read unlocked views, fall back to old PM tasks, or freeze a manifest.
    if (!(error instanceof FileLockTimeoutError) || resolve(error.path) !== join(projectRoot, '.ano', 'cache', '.views.lock')) throw error;
    return {
      phase: 'P7', tools: toolCatalog.map(tool => tool.name), tasks: null,
      task_recovery: { available: false, reason: error.code },
      degraded: {
        code: error.code, message: error.message,
        lock: { path: error.path, timeoutMs: error.timeoutMs, waitedMs: error.waitedMs, owner: error.owner },
      },
      touched: null, memory: null, last_sessions: null,
      graph: { status: 'degraded', available: false, reason: error.code },
      connected: null,
      limitations: ['Native tasks and breakpoints are unavailable while the views lock is held; do not infer that there are no unfinished tasks. Retry brief after the owner releases the lock.'],
      ...(takeoverSurfaceField(projectRoot) ?? {}),
      ...(includeMemoryContext ? { memory_context: { available: false, reason: error.code } } : {}),
    };
  }
  let graph: GraphStore | undefined;
  try {
    graph = await graphOpening;
    const touched = await touchedReading;
    let graphField: Record<string, unknown>;
    let anchorSource = anchorSourceFromFileSystem(projectRoot, [], 'unknown');
    let structureProjection: MemoryBriefStructure = { graphRevision: null, exploredFiles: [], staleFiles: [], fileQueries: 0, lastRevision: null };
    if (graph !== undefined) {
      // ADR-009 §8.3: brief reuses a valid graph cache instead of rebuilding the
      // whole tree; a stale/invalid cache is rebuilt once under the shared budget.
      const outcome = await traceAsync('graph-ensure-fresh', internal.phaseTrace, () => graph!.ensureFresh());
      const { freshness, snapshot, symbolSource } = traceSync('graph-facts-and-anchor-index', internal.phaseTrace, () => ({
        freshness: graph!.freshness(),
        snapshot: graph!.briefFacts(),
        symbolSource: graph!.briefSymbolSource(),
      }));
      const graphFiles = snapshot.fileCount;
      anchorSource = anchorSourceFromLookup(projectRoot, symbolSource, freshness.status);
      structureProjection = readStructureProjection(ledger, snapshot.revision);
      graphField = {
        freshness,
        revision: graph.revision || null,
        files: graphFiles,
        symbols: snapshot.symbolCount,
        status: graphStatusOf(outcome.status, graphFiles),
        cache: outcome.cache,
        stale: outcome.stale,
        partial: outcome.partial,
        ...(outcome.completed !== undefined ? { elapsedMs: outcome.completed.elapsedMs } : {}),
        ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
        rootResolution: scan?.rootResolution ?? graphRootResolution(undefined, projectRoot),
      };
    } else {
      const unavailable = structureUnavailable!;
      graphField = {
        available: false,
        status: 'unavailable',
        reason: unavailable.reason,
        detail: unavailable.detail,
        freshness: null,
        revision: null,
        files: null,
        symbols: null,
        cache: 'none',
        stale: false,
        partial: false,
        rootResolution: unavailableGraphRootResolution(root, projectRoot),
      };
    }
    const notes = traceSync('ledger-notes-read', internal.phaseTrace, () => ledger.listNotes());
    const briefNotes = traceSync('note-payload-projection', internal.phaseTrace, () => notes.map((note) => ({
      id: note.id, kind: note.kind as 'decision' | 'pitfall' | 'memory' | 'session_summary',
      text: note.text, createdAt: note.createdAt,
      ...(note.anchor ? { anchor: note.anchor as unknown as MemoryAnchor } : {}),
    })));
    // The SQLite view returns a status-prioritized page and projects only the
    // verdict fields the brief exposes. Full task records remain available via
    // Ledger.getTasks/source_read and are not altered.
    const taskPage = traceSync('ledger-brief-task-projection', internal.phaseTrace, () => {
      if (internal.unbounded === true) {
        const all = ledger.getTasks();
        const inProgress = all.filter((task) => task.status === 'in_progress');
        const rest = all.filter((task) => task.status !== 'in_progress');
        const ordered = [...inProgress, ...rest];
        return {
          tasks: ordered,
          total: ordered.length,
          continuityTasks: ordered.map((task) => ({ id: task.id, declaredFiles: task.declaredFiles })),
        };
      }
      return ledger.getBriefTasks(BRIEF_MAX_TASKS);
    });
    const nativeTasks = taskPage.continuityTasks;
    const taskSelection = traceSync('brief-task-prioritization', internal.phaseTrace, () =>
      internal.unbounded === true
        ? { tasks: taskPage.tasks, total: taskPage.total, truncated: false }
        : prioritizeBriefTasks(taskPage.tasks, taskPage.total));
    // UP0-ANO-BRIEF: the full Gate verdict (graph caveats + blast-radius file
    // lists, ~1.5MB per done task on a real project) is not serialized into the
    // brief payload; `tasks[].verdict` carries only status/level/evidenceId/
    // freshness plus blastRadius counts, and the full verdict/evidence stays
    // recallable by evidence_id from the ledger (getEvidence/listEvidence, also
    // behind verify). This is a projection of the same stored rows: the ledger
    // persistence and Gate acceptance semantics are untouched.
    const briefTasks = taskPage.tasks;
    const memoryAndContinuity = traceSync('memory-and-session-projection', internal.phaseTrace, () => {
      const builtMemory = buildMemoryBrief({
        notes: briefNotes,
        anchorSource,
        touchedFiles: touched,
        structure: structureProjection,
        ...(internal.unbounded === true ? {} : { limits: { maxNotes: BRIEF_MAX_NOTES_PER_LIST, maxNoteChars: BRIEF_SERVICE_MAX_NOTE_CHARS } }),
      });
      const memory = graph !== undefined
        ? builtMemory
        : {
            ...builtMemory,
            structure: {
              ...builtMemory.structure,
              available: false,
              status: 'unavailable',
              reason: structureUnavailable!.reason,
              detail: structureUnavailable!.detail,
            },
            unexploredChanges: {
              ...builtMemory.unexploredChanges,
              available: false,
              reason: structureUnavailable!.reason,
              warning: null,
            },
            limitations: [...builtMemory.limitations, structureUnavailable!.detail],
          };
      return { memory, lastSessions: buildSessionContinuity(briefNotes, nativeTasks) };
    });
    const { memory, lastSessions } = memoryAndContinuity;
    const limitations = ['track supports task/create/update/cancel/reopen and connection lifecycle incl. migrate plan/apply/reconcile', 'recall reads only explicitly imported synthetic fixtures', 'MCP cannot approve releases or attestations', 'audit findings are local and hash-only; audit ledger events are not wired'];
    if (graph === undefined && structureUnavailable !== undefined) limitations.push(structureUnavailable.detail);
    // ADR-006 §5: the takeover projection is an optional additive field. Ordinary
    // projects keep the exact legacy shape; a corrupt policy is reported, never hidden.
    const takeoverField = takeoverSurfaceField(projectRoot);
    if (takeoverField !== null) {
      const takeover = takeoverField.takeover as { state?: unknown; error?: unknown } | undefined;
      if (takeover?.state === 'unknown') {
        limitations.push(`takeover policy is unreadable: ${typeof takeover.error === 'string' ? takeover.error : 'unknown error'}`);
      }
    }
    const connected = await traceAsync('connect-result-join-and-projection', internal.phaseTrace, async () =>
      connectedBriefSummary(await connectionReading, nativeTasks.length));
    const base: Record<string, unknown> = {
      phase: 'P7', tools: toolCatalog.map((tool) => tool.name),
      ...(taskSelection.truncated ? { task_truncation: { shown: taskSelection.tasks.length, total: taskSelection.total, continuation: 'source_read' } } : {}),
      tasks: briefTasks, touched,
      memory,
      last_sessions: lastSessions,
      graph: graphField,
      connected,
      limitations,
      ...(takeoverField ?? {}),
    };
    // M41-01: additive capability overview; ordinary briefs keep their exact
    // legacy shape when no capability roots are requested.
    const capabilityRoots = internal.capabilityRoots ?? ((input as unknown as { capability_roots?: readonly string[] }).capability_roots);
    if (capabilityRoots !== undefined && capabilityRoots.length > 0) {
      base.capabilities = await capabilityOverview(projectRoot, capabilityRoots);
    }
    if (input.micro_protocol === true) {
      return toMicroProtocolBrief(base, {
        ...(typeof input.context_budget === 'number' ? { budgetChars: input.context_budget } : {}),
      }) as unknown as Record<string, unknown>;
    }
    if (!includeMemoryContext) {
      if (internal.unbounded === true) return base;
      return traceSync('brief-byte-budget', internal.phaseTrace, () => enforceBriefByteBudget(base));
    }

    // include_memory_context: freeze a derived probe manifest so a later
    // `verify scope=context` has a stable context id. The manifest is
    // cleanable cache material; it never carries Gate evidence.
    const projectScope = await projectScopeForRoot(projectRoot);
    const requiredFacts = ledgerFactKeys(ledger);
    const request = {
      schema_version: ANCHOR_PROBE_REQUEST_SCHEMA_VERSION,
      request_id: 'req-brief-context',
      root: projectRoot,
      project_scope: projectScope,
      required_facts: requiredFacts,
      temporal_mode: 'CURRENT',
      budget: {
        ...anchorProbeDefaultBudget,
        ...(typeof input.context_budget === 'number' ? { max_nodes: input.context_budget } : {}),
      },
    };
    const response = memoryProbeSurface(ledger, request);
    const frozen = new ProbeManifestStore({ root: projectRoot }).freeze({ request, response });
    const withMemoryContext: Record<string, unknown> = {
      ...base,
      memory_context: {
        available: true,
        context_id: frozen.context_id,
        body_digest: frozen.body_digest,
        project_scope: projectScope,
        root: projectRoot,
        frozen_at: frozen.frozen_at,
        expires_at: frozen.expires_at,
        duplicate: frozen.duplicate,
        required_facts: requiredFacts,
        execution_status: response.execution_status,
        coverage_gate: response.coverage_gate,
        evidence_count: response.active_evidence.length,
        untrusted: true,
        limitations: ['Frozen context is derived cache material, not an archive; it expires and never carries Gate evidence.'],
      },
    };
    return internal.unbounded === true ? withMemoryContext : enforceBriefByteBudget(withMemoryContext);
  } finally { ledger.close(); graph?.close(); }
}

/** Bounded session-start projection; unlike brief it never creates a probe manifest. */
export async function briefCompact(
  root: string,
  options: { readonly budgetChars?: number; readonly lockTimeoutMs?: number } = {},
): Promise<Record<string, unknown>> {
  return compactBrief(await brief(root, {}, options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }), options.budgetChars ?? 6000);
}

function exploreSymbolRank(symbol: SymbolNode, query: string, lower: string): number {
  if (symbol.id === query) return 0;
  if (symbol.name === query || symbol.qualifiedName === query) return 1;
  const nameLower = symbol.name.toLowerCase();
  const qualifiedLower = symbol.qualifiedName.toLowerCase();
  if (nameLower === lower || qualifiedLower === lower) return 2;
  if (nameLower.startsWith(lower)) return 3;
  if (qualifiedLower.startsWith(lower)) return 4;
  if (nameLower.includes(lower)) return 5;
  if (qualifiedLower.includes(lower)) return 6;
  return -1;
}

/** Order impacted files by reverse-import hop distance from the matched files. */
function orderImpactByRelevance(snapshot: GraphSnapshot, roots: readonly string[], impacted: readonly string[]): string[] {
  if (impacted.length <= 1) return [...impacted];
  const allowed = new Set(impacted);
  const reverse = new Map<string, string[]>();
  for (const edge of snapshot.edges) {
    if (!allowed.has(edge.from) || !allowed.has(edge.to)) continue;
    const sources = reverse.get(edge.to) ?? [];
    sources.push(edge.from);
    reverse.set(edge.to, sources);
  }
  const distance = new Map<string, number>();
  const queue: string[] = [];
  for (const file of [...new Set(roots)].sort()) {
    if (!allowed.has(file) || distance.has(file)) continue;
    distance.set(file, 0);
    queue.push(file);
  }
  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index]!;
    const nextDistance = (distance.get(current) ?? 0) + 1;
    for (const source of reverse.get(current) ?? []) {
      if (!distance.has(source)) {
        distance.set(source, nextDistance);
        queue.push(source);
      }
    }
  }
  return [...impacted].sort(
    (left, right) => (distance.get(left) ?? Number.MAX_SAFE_INTEGER) - (distance.get(right) ?? Number.MAX_SAFE_INTEGER) || left.localeCompare(right),
  );
}

export async function explore(
  root: string,
  query: string,
  budget = 100,
  scanInput?: ProjectScanOptions,
  options: ExploreSurfaceOptions = {},
): Promise<Record<string, unknown>> {
  const offset = options.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError('explore offset must be a non-negative integer');
  const context = await existingProjectContext(root);
  const projectRoot = context.root;
  if (scanInput === undefined && context.structureUnavailable !== undefined) {
    return {
      query,
      available: false,
      status: 'unavailable',
      reason: context.structureUnavailable.reason,
      detail: context.structureUnavailable.detail,
      total: null,
      symbols: null,
      impact: null,
      graphRevision: null,
      freshness: null,
      caveats: null,
      truncated: false,
      cache: 'none',
      stale: false,
      partial: false,
      rootResolution: unavailableGraphRootResolution(root, projectRoot),
    };
  }
  const scan = scanInput === undefined ? context.scan : await resolveGraphScan(projectRoot, scanInput);
  const Store = await loadGraphStore();
  const graph = await Store.open(projectRoot, scan !== undefined ? { scan } : {});
  try {
    const outcome = await graph.ensureFresh();
    const snapshot = graph.snapshot();
    const lower = query.toLowerCase();
    const ranked: Array<{ symbol: SymbolNode; rank: number }> = [];
    for (const symbol of snapshot.symbols) {
      const rank = exploreSymbolRank(symbol, query, lower);
      if (rank >= 0) ranked.push({ symbol, rank });
    }
    ranked.sort((left, right) => left.rank - right.rank
      || left.symbol.name.length - right.symbol.name.length
      || left.symbol.file.localeCompare(right.symbol.file)
      || left.symbol.startLine - right.symbol.startLine
      || left.symbol.qualifiedName.localeCompare(right.symbol.qualifiedName)
      || left.symbol.id.localeCompare(right.symbol.id));
    const matches = ranked.map((entry) => entry.symbol);
    const symbols = matches.slice(offset, offset + budget);
    const files = [...new Set(symbols.map((symbol) => symbol.file))];
    const graphFiles = Object.keys(snapshot.files).length;
    const rawImpact = files.length ? (await loadGateBlast()).impact(snapshot, files) : [];
    const impactList = orderImpactByRelevance(snapshot, files, rawImpact);
    const caveats = prioritizeCaveats(snapshot.caveats, new Set(files), new Set(impactList));
    const truncated = offset + symbols.length < matches.length;
    const nextOffset = truncated ? offset + symbols.length : null;
    const response: Record<string, unknown> = {
      query,
      total: matches.length,
      symbols,
      impact: impactList,
      graphRevision: snapshot.revision,
      freshness: graph.freshness(),
      caveats,
      truncated,
      ...(truncated || offset > 0 ? { pagination: { offset, shown: symbols.length, total: matches.length, next_offset: nextOffset } } : {}),
      status: graphStatusOf(outcome.status, graphFiles),
      cache: outcome.cache,
      stale: outcome.stale,
      partial: outcome.partial,
      rootResolution: scan?.rootResolution ?? graphRootResolution(undefined, projectRoot),
    };
    if (options.full === true) return response;
    const limitBytes = options.maxBytes ?? RESPONSE_LIMIT_BYTES;
    const measure = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');
    const fullBytes = measure(response);
    return boundResponse(response, {
      limitBytes,
      measure,
      notice: (cuts) => ({
        limit_bytes: limitBytes,
        full_bytes: fullBytes,
        sections: cuts.sections,
        ...(cuts.total > cuts.sections.length ? { sections_total: cuts.total } : {}),
        ...(nextOffset !== null ? { next_offset: nextOffset } : {}),
        how_to_read_more: 'Results are ordered by relevance. Request the next page with offset/budget, or pass full=true (CLI --full) for the complete output.',
      }),
    });
  } finally { graph.close(); }
}
