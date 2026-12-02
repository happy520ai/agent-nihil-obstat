import type { LedgerTask } from '../ledger/ledger.ts';

/**
 * UP0-ANO-BRIEF: the narrow Gate-verdict projection carried by `brief`.
 *
 * A full Gate verdict (`src/gate/types.ts` TaskVerdict) repeats the graph
 * caveats object and the complete blast-radius file lists for every done
 * task; on a real project that made the default brief a multi-megabyte MCP
 * payload (35,677,433 bytes measured on a real PM-mcp project) which killed the
 * stdio connection. The verdict already lives durably in two places:
 * the ledger's task row (`task.verdict`) and the evidence row reachable via
 * `evidence_id` (ledger.getEvidence / listEvidence, consumed by verify and
 * session hooks). brief therefore projects only the fields a session needs
 * to resume: the verdict status/level, the evidence id to recall details,
 * freshness, and blast-radius counts (faithful `.length` semantics of the
 * underlying lists). The Gate's acceptance semantics (done/blocked, T0/T1)
 * and the stored verdict itself are never recomputed or rewritten.
 */

/** The blast-radius of a projected verdict, counts only, no file lists. */
export interface VerdictBlastCounts {
  readonly impacted: number;
  readonly covered: number;
  readonly uncovered: number;
  readonly advisory: number;
  /** Absent exactly when the stored verdict carried no `risk` summary. */
  readonly highCenters?: number;
}

/** The projected verdict shape returned by `brief` inside `tasks[].verdict`. */
export interface ProjectedTaskVerdict {
  readonly status?: unknown;
  readonly level?: unknown;
  /** Present when the stored verdict carried an evidence id; the recall handle. */
  readonly evidenceId?: unknown;
  readonly freshness?: unknown;
  readonly blastRadius: VerdictBlastCounts;
}

/**
 * Count a stored blast-radius list without trusting its shape. Absent or
 * non-array fields count as 0, mirroring how a missing list contributes no
 * entries; `risk` (optional on legacy verdicts) contributes `highCenters`
 * only when present with a real array.
 */
function countList(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

function projectedBlast(blast: unknown): VerdictBlastCounts {
  const record = blast !== null && typeof blast === 'object' && !Array.isArray(blast) ? blast as Record<string, unknown> : {};
  const risk = record['risk'];
  const riskRecord = risk !== null && typeof risk === 'object' && !Array.isArray(risk) ? risk as Record<string, unknown> : undefined;
  const highCenters = countList(riskRecord?.['highCenters']);
  return {
    impacted: countList(record['impacted']),
    covered: countList(record['covered']),
    uncovered: countList(record['uncovered']),
    advisory: countList(record['advisory']),
    ...(highCenters > 0 ? { highCenters } : {}),
  };
}

/**
 * Project one stored verdict. Field-by-field passthrough for status, level,
 * evidenceId and freshness: values keep exactly the stored semantics and are
 * `undefined`-omitted per field (JSON.stringify drops undefined, keeping the
 * wire shape honest for legacy verdicts that lack them).
 */
export function projectTaskVerdict(verdict: unknown): ProjectedTaskVerdict {
  const record = verdict !== null && typeof verdict === 'object' && !Array.isArray(verdict) ? verdict as Record<string, unknown> : {};
  const status = record['status'];
  const level = record['level'];
  const evidenceId = record['evidenceId'];
  const freshness = record['freshness'];
  return {
    ...(status !== undefined ? { status } : {}),
    ...(level !== undefined ? { level } : {}),
    ...(evidenceId !== undefined ? { evidenceId } : {}),
    ...(freshness !== undefined ? { freshness } : {}),
    blastRadius: projectedBlast(record['blastRadius']),
  };
}

/**
 * Project the task list for `brief`: every LedgerTask field passes through
 * untouched (id, status, title, declaredFiles, ...) except `verdict`, which
 * is replaced by `projectTaskVerdict` output. An absent verdict stays absent;
 * brief never invents a verdict for a non-done task.
 */
export function projectBriefTasks(tasks: readonly LedgerTask[]): LedgerTask[] {
  return tasks.map((task) => (task.verdict === undefined ? task : { ...task, verdict: projectTaskVerdict(task.verdict) }));
}
