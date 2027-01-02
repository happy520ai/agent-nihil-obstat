import { gitTouchedFiles } from '../core/git.ts';
import { assertProjectPath } from '../core/paths.ts';
import type { ProjectScanOptions } from '../core/project-scan.ts';
import { canonicalJson, sha256Hex } from '../connect/canonical.ts';
import { Ledger } from '../ledger/ledger.ts';
import type { CoverageClassification, FileImpact, FileOutline } from '../structure/analysis.ts';
import type { RiskPlan } from '../structure/risk.ts';
import type { Freshness } from '../structure/types.ts';
import { ensureAnoGitignore } from './ano-gitignore.ts';
import { assertTakeoverAllowsNativeWrite } from './memory.ts';
import {
  existingProjectRoot,
  graphRootResolution,
  loadGraphStore,
  loadStructureAnalysis,
  loadStructureRisk,
  resolveGraphScan,
} from './service-shared.ts';

export interface StructureFileQueryInput {
  readonly file: string;
  readonly kind: 'outline' | 'impact';
  /** Optional symbol id/qualifiedName: a symbol-level query, never file coverage. */
  readonly ref?: string;
  readonly maxDepth?: number;
  readonly scan?: ProjectScanOptions;
}

/** ADR-010 §3.2: durable ledger evidence for one query. */
export interface StructureQueryEvidence {
  readonly eventId: string;
  /** The same idempotency key and parameters were already committed. */
  readonly duplicate: boolean;
}

export interface StructureFileQueryResult {
  /** Stable query identifier (`outline:<file>` / `impact:<file>`). */
  readonly query: string;
  readonly file: string;
  readonly ref?: string;
  readonly graphRevision: string;
  readonly classification: CoverageClassification;
  readonly total: number;
  readonly returned: number;
  readonly truncated: boolean;
  readonly impact: readonly string[];
  readonly outline?: FileOutline;
  readonly impactDetail?: FileImpact;
  readonly status: 'ok' | 'degraded' | 'timeout';
  readonly cache: 'hit' | 'miss';
  readonly stale: boolean;
  readonly partial: boolean;
  readonly freshness?: Freshness;
  /**
   * ADR-010 §3.2: committed evidence for this query. Absent only when
   * persistence failed (see `evidenceError`).
   */
  readonly evidence?: StructureQueryEvidence;
  /**
   * ADR-010 §3.2: recording `structure.queried` failed. The query result is
   * still returned unchanged; the failure is surfaced, never swallowed.
   */
  readonly evidenceError?: string;
}

/** ADR-010 §3.2: `file` is a bounded relative POSIX path. */
function structureEvidenceFile(file: string): string {
  const normalized = file.replaceAll('\\', '/').replace(/^\.\//u, '');
  if (normalized.length === 0 || normalized.length > 1024) throw new Error(`structure query file must be a non-empty relative POSIX path: ${file}`);
  return normalized;
}

/**
 * ADR-010 §3.5: derive the idempotency key from the whole evidence tuple
 * (`revision`, `granularity`, `file`, `query`, optional `ref`). The literal ADR
 * template concatenates raw components and exceeds the ledger's 128-character
 * idem_key bound once a sha256 revision and a realistic path are combined, so
 * the same components are canonicalised into a bounded digest. The mapping is
 * deterministic: an identical tuple returns the committed event as
 * `duplicate:true`; any different component is a new event.
 */
function structureQueryIdemKey(parts: {
  readonly revision: string;
  readonly granularity: 'file' | 'symbol';
  readonly file: string;
  readonly query: string;
  readonly ref?: string;
}): string {
  const digest = sha256Hex(canonicalJson({
    revision: parts.revision,
    granularity: parts.granularity,
    file: parts.file,
    query: parts.query,
    ...(parts.ref !== undefined ? { ref: parts.ref } : {}),
  }));
  return `structure:query:v1:${parts.granularity}:${digest}`;
}

interface StructureEvidenceRecord {
  readonly granularity: 'file' | 'symbol';
  readonly file: string;
  readonly ref?: string;
  readonly graphRevision: string;
  readonly query: string;
  readonly total: number;
  readonly returned: number;
  readonly truncated: boolean;
  readonly impact: readonly string[];
  readonly classification: CoverageClassification;
}

/**
 * ADR-010 §3.2: append one `structure.queried` event. Native-write policy
 * (takeover recovery/unreadable policy) is enforced before any mutation, and a
 * persistence failure is returned to the caller instead of failing the
 * read-only query. No evidence is returned only when nothing was recorded.
 */
async function recordStructureQuery(root: string, record: StructureEvidenceRecord): Promise<{ evidence?: StructureQueryEvidence; error?: string }> {
  try {
    assertTakeoverAllowsNativeWrite(root);
    const file = structureEvidenceFile(record.file);
    const payload = {
      granularity: record.granularity,
      file,
      ...(record.ref !== undefined ? { ref: record.ref } : {}),
      graph_revision: record.graphRevision,
      query: record.query,
      result: {
        total: record.total,
        returned: record.returned,
        truncated: record.truncated,
        impact: [...record.impact],
        classification: record.classification,
      },
    };
    const idemKey = structureQueryIdemKey({
      revision: record.graphRevision,
      granularity: record.granularity,
      file,
      query: record.query,
      ...(record.ref !== undefined ? { ref: record.ref } : {}),
    });
    const ledger = await Ledger.open(root);
    try {
      const appended = await ledger.append({ kind: 'structure.queried', payload }, idemKey);
      if (!appended.event) return { error: 'structure.queried append returned no event' };
      return { evidence: { eventId: appended.event.id, duplicate: appended.duplicate } };
    } finally { ledger.close(); }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * File-level outline/impact over the shared snapshot. The graph store is opened
 * once per call and the analyzer session is closed in `finally`; the batch
 * analysis and every later query reuse that one snapshot.
 */
export async function structureFileQuery(root: string, input: StructureFileQueryInput): Promise<StructureFileQueryResult> {
  const projectRoot = await existingProjectRoot(root);
  const scan = await resolveGraphScan(projectRoot, input.scan);
  const { openStructureAnalyzer } = await loadStructureAnalysis();
  const session = await openStructureAnalyzer(projectRoot, {
    ...(input.maxDepth !== undefined ? { maxDepth: input.maxDepth } : {}),
    ...(scan !== undefined ? { storeOptions: { scan } } : {}),
  });
  try {
    const outline = session.outline(input.file);
    const impact = session.impact(input.file);
    const classification = outline?.classification ?? impact?.classification ?? 'unknown';
    const impacted = impact === null ? [] : [...new Set([...impact.direct, ...impact.transitive])].sort();
    const total = input.kind === 'outline' ? (outline?.symbols.length ?? 0) : impacted.length;
    const outcome = session.outcome;
    const result: StructureFileQueryResult = {
      query: `${input.kind}:${input.file}`,
      file: input.file,
      ...(input.ref !== undefined ? { ref: input.ref } : {}),
      graphRevision: session.analysis.revision,
      classification,
      total,
      returned: total,
      truncated: false,
      impact: impacted,
      ...(input.kind === 'outline' && outline !== null ? { outline } : {}),
      ...(input.kind === 'impact' && impact !== null ? { impactDetail: impact } : {}),
      status: outcome?.status === 'timeout' ? 'timeout' : outcome?.status === 'degraded' ? 'degraded' : 'ok',
      cache: outcome?.cache ?? 'miss',
      stale: outcome?.stale ?? false,
      partial: outcome?.partial ?? false,
      ...(session.freshness !== undefined ? { freshness: session.freshness } : {}),
    };
    // ADR-010 §3.2: every real query is persisted; a symbol-level query is
    // recorded too but can never contribute file coverage.
    const recorded = await recordStructureQuery(projectRoot, {
      granularity: input.ref !== undefined ? 'symbol' : 'file',
      file: input.file,
      ...(input.ref !== undefined ? { ref: input.ref } : {}),
      graphRevision: result.graphRevision,
      query: result.query,
      total: result.total,
      returned: result.returned,
      truncated: result.truncated,
      impact: result.impact,
      classification: result.classification,
    });
    return {
      ...result,
      ...(recorded.evidence !== undefined ? { evidence: recorded.evidence } : {}),
      ...(recorded.error !== undefined ? { evidenceError: recorded.error } : {}),
    };
  } finally { session.close(); }
}

export interface StructureAnalysisSurfaceInput {
  /** Defaults to `gitTouchedFiles`; an empty set is used when Git is unusable. */
  readonly touched?: readonly string[];
  readonly maxDepth?: number;
  readonly fanoutTop?: number;
  readonly scan?: ProjectScanOptions;
}

/**
 * Batch structure report for Gate/T-117/T-119 consumers. One store open, one
 * snapshot; the returned rows are path-sorted (`files`) and risk-sorted
 * (`risks`).
 */
export async function structureAnalysis(root: string, input: StructureAnalysisSurfaceInput = {}): Promise<Record<string, unknown>> {
  const projectRoot = await existingProjectRoot(root);
  const scan = await resolveGraphScan(projectRoot, input.scan);
  let touched = input.touched;
  if (touched === undefined) {
    try { touched = await gitTouchedFiles(projectRoot); } catch { touched = []; }
  }
  const { openStructureAnalyzer } = await loadStructureAnalysis();
  const session = await openStructureAnalyzer(projectRoot, {
    touched,
    ...(input.maxDepth !== undefined ? { maxDepth: input.maxDepth } : {}),
    ...(input.fanoutTop !== undefined ? { fanoutTop: input.fanoutTop } : {}),
    ...(scan !== undefined ? { storeOptions: { scan } } : {}),
  });
  try {
    const { analysis } = session;
    const outcome = session.outcome;
    return {
      revision: analysis.revision,
      status: outcome?.status === 'timeout' ? 'timeout' : outcome?.status === 'degraded' ? 'degraded' : 'ok',
      cache: outcome?.cache ?? 'miss',
      stale: outcome?.stale ?? false,
      partial: outcome?.partial ?? false,
      ...(session.freshness !== undefined ? { freshness: session.freshness } : {}),
      maxDepth: analysis.maxDepth,
      depthLimited: analysis.depthLimited,
      elapsedMs: analysis.elapsedMs,
      metrics: analysis.metrics,
      counts: analysis.counts,
      closure: analysis.closure,
      inScope: analysis.inScopeFiles.length,
      files: analysis.files.length,
      notes: analysis.notes,
      rows: analysis.files,
      risks: analysis.risks,
      rootResolution: scan?.rootResolution ?? graphRootResolution(undefined, projectRoot),
    };
  } finally { session.close(); }
}

/**
 * ADR-010 §5 risk plan exposed to task planning consumers: graded rows,
 * reverse-mapped test recommendations and manual-review items. Read-only input
 * for humans/Gate; it never becomes execution evidence or an `evidence_id`.
 */
export async function structureRiskPlan(root: string, touched?: readonly string[]): Promise<RiskPlan> {
  const projectRoot = await existingProjectRoot(root);
  const Store = await loadGraphStore();
  const graph = await Store.open(projectRoot);
  try {
    if (!graph.revision) await graph.build();
    let roots = touched;
    if (roots === undefined) {
      try { roots = await gitTouchedFiles(projectRoot); } catch { roots = []; }
    }
    const snapshot = graph.snapshot();
    const { analyzeStructure } = await loadStructureAnalysis();
    const { assessRisk } = await loadStructureRisk();
    const analysis = analyzeStructure(snapshot, { touched: roots });
    return assessRisk(analysis, { snapshot });
  } finally { graph.close(); }
}

/** True when a caller asked for the optional structural risk plan on track. */
function wantsStructureRisk(input: Record<string, unknown>): boolean {
  return input.with_structure_risk === true || input.structure_risk === true;
}

export async function trackTask(root: string, input: Record<string, unknown>, idemKey: string): Promise<Record<string, unknown>> {
  const projectRoot = await existingProjectRoot(root);
  const takeover = assertTakeoverAllowsNativeWrite(projectRoot);
  ensureAnoGitignore(projectRoot);
  const ledger = await Ledger.open(projectRoot);
  try {
    const id = typeof input.id === 'string' && input.id ? input.id : `T-${Date.now().toString(36)}`;
    const files = Array.isArray(input.files) ? input.files.filter((file): file is string => typeof file === 'string' && file.length > 0) : [];
    const title = typeof input.title === 'string' ? input.title : undefined;
    const result = await ledger.createTask(id, files, title, idemKey);
    if (input.status === 'in_progress') await ledger.updateTask(id, { status: 'in_progress' }, `${idemKey}:start`);
    const base = { duplicate: result.duplicate, task: ledger.getTask(id), ...(takeover === null ? {} : { takeover }) };
    if (!wantsStructureRisk(input)) return base;
    return { ...base, structureRisk: await structureRiskPlan(projectRoot) };
  } finally { ledger.close(); }
}

const TASK_STATUSES = ['todo', 'in_progress', 'done', 'cancelled'] as const;

/**
 * Native task lifecycle used by ANO after a project is taken over.
 *
 * `complete` is the only path that may set `done`, and it requires a recorded
 * Gate evidence id; the ledger recomputes the verdict against the current
 * source fingerprint. `update`/`cancel` never invent completion evidence and
 * reject an explicit `done` payload.
 */
export async function trackTaskUpdate(root: string, input: Record<string, unknown>, idemKey: string): Promise<Record<string, unknown>> {
  const projectRoot = await existingProjectRoot(root);
  const operation = typeof input.operation === 'string' ? input.operation : '';
  const id = typeof input.id === 'string' ? input.id : '';
  if (!id) throw new Error('task id is required');
  if (!['update', 'complete', 'cancel', 'reopen'].includes(operation)) {
    throw new Error(`track task operation ${operation} is not implemented; no mutation was performed.`);
  }
  const takeover = assertTakeoverAllowsNativeWrite(projectRoot);
  const takeoverField = takeover === null ? {} : { takeover };
  ensureAnoGitignore(projectRoot);
  const ledger = await Ledger.open(projectRoot);
  const structureField = async (): Promise<Record<string, unknown>> =>
    wantsStructureRisk(input) ? { structureRisk: await structureRiskPlan(projectRoot) } : {};
  try {
    const task = ledger.getTask(id);
    if (!task) throw new Error(`Unknown task: ${id}`);
    if (operation === 'reopen') {
      const reopened = await ledger.reopenTask(id, idemKey);
      return { duplicate: false, task: reopened, ...takeoverField, ...(await structureField()) };
    }
    if (operation === 'complete') {
      const evidenceId = typeof input.evidence_id === 'string' ? input.evidence_id : '';
      const completed = await ledger.completeTaskWithEvidence(id, evidenceId, idemKey);
      return { duplicate: false, task: completed, ...takeoverField, ...(await structureField()) };
    }
    if (operation === 'cancel') {
      if (task.status === 'cancelled') return { duplicate: true, task, ...takeoverField, ...(await structureField()) };
      const cancelled = await ledger.updateTask(id, { status: 'cancelled' }, idemKey);
      return { duplicate: false, task: cancelled, ...takeoverField, ...(await structureField()) };
    }
    const status = typeof input.status === 'string' ? input.status : undefined;
    if (status !== undefined && !(TASK_STATUSES as readonly string[]).includes(status)) {
      throw new Error(`Invalid task status: ${status}`);
    }
    if (status === 'done') throw new Error('task update cannot set done; use complete with a recorded Gate evidence_id');
    const ownedFiles = readOwnedFilesClaim(input);
    const declaredFiles = readDeclaredFiles(input);
    const patch: { status?: 'todo' | 'in_progress' | 'cancelled'; ownedFiles?: { path: string; sha256: string }[]; declaredFiles?: string[] } = {};
    if (status !== undefined) patch.status = status as 'todo' | 'in_progress' | 'cancelled';
    if (ownedFiles !== undefined) patch.ownedFiles = ownedFiles;
    if (declaredFiles !== undefined) patch.declaredFiles = declaredFiles;
    if (Object.keys(patch).length === 0) throw new Error('task update requires a non-done status, owned_files or declared_files');
    const updated = await ledger.updateTask(id, patch, idemKey);
    return { duplicate: false, task: updated, ...takeoverField, ...(await structureField()) };
  } finally { ledger.close(); }
}

/**
 * Reads an explicit correction to a task's declared file list.
 *
 * The ledger is append-only, so a historical path typo cannot be edited in
 * place. This accepted update appends the corrected list while preserving the
 * original `task.created` event and its hash chain.
 */
function readDeclaredFiles(input: Record<string, unknown>): string[] | undefined {
  const value = input.declared_files;
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) throw new Error('declared_files must be a non-empty array');
  const declared: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) throw new Error('declared_files entries must be non-empty paths');
    try {
      assertProjectPath(item);
    } catch {
      throw new Error(`declared_files path must be project-relative: ${item}`);
    }
    if (seen.has(item)) throw new Error(`declared_files paths must be unique: ${item}`);
    seen.add(item);
    declared.push(item);
  }
  return declared;
}

/**
 * Reads the optional `owned_files` claim of a task update.
 *
 * A claim names a project-relative path and the SHA-256 the file had at claim
 * time. The Gate re-checks those bytes, so a claim that no longer matches
 * blocks completion instead of quietly shrinking the scope.
 */
function readOwnedFilesClaim(input: Record<string, unknown>): { path: string; sha256: string }[] | undefined {
  const value = input.owned_files;
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) throw new Error('owned_files must be a non-empty array');
  const owned: { path: string; sha256: string }[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('owned_files entries must be objects');
    const row = item as { path?: unknown; sha256?: unknown };
    if (typeof row.path !== 'string' || row.path.length === 0) throw new Error('owned_files entries need a path');
    try {
      assertProjectPath(row.path);
    } catch {
      throw new Error(`owned_files path must be project-relative: ${row.path}`);
    }
    if (typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256)) {
      throw new Error(`owned_files entry needs a 64-hex sha256: ${row.path}`);
    }
    if (seen.has(row.path)) throw new Error(`owned_files paths must be unique: ${row.path}`);
    seen.add(row.path);
    owned.push({ path: row.path, sha256: row.sha256 });
  }
  return owned;
}
