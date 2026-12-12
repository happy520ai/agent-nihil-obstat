import type { MemoryNote } from './note.ts';

export interface SessionSummaryTask {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly checkpoint: boolean;
}

export interface SessionSummaryVerify {
  readonly task: string;
  readonly ok: boolean;
  readonly evidence_id: string | null;
}

/** Mechanical session summary: metadata only, never transcript or model prose. */
export interface SessionSummary {
  readonly host_session_id: string;
  readonly client: string;
  readonly source: 'hook:auto';
  readonly started_at: string | null;
  readonly ended_at: string;
  readonly head_before: string | null;
  readonly head_after: string | null;
  readonly files_changed: readonly string[];
  readonly files_changed_count: number;
  readonly tasks: readonly SessionSummaryTask[];
  readonly tasks_count: number;
  readonly verifies: readonly SessionSummaryVerify[];
  readonly notes_recorded: Readonly<Record<'decision' | 'pitfall' | 'memory', number>>;
  readonly pre_tool: Readonly<Record<'allow' | 'ask' | 'deny' | 'degraded', number>>;
  readonly unmet_checks: readonly string[];
  readonly interrupted: boolean;
  readonly untrusted: true;
}

export interface ContinuityTask {
  readonly id: string;
  readonly declaredFiles: readonly string[];
}

export interface SessionSummaryLine {
  readonly host_session_id: string;
  readonly ended_at: string;
  readonly files_changed_count: number;
  readonly tasks_count: number;
  readonly unmet_checks: readonly string[];
  readonly interrupted: boolean;
}

export interface UnresolvedSessionCheck {
  readonly host_session_id: string;
  readonly check: string;
}

/** Cap for unmet checks; the highest-priority continuity data. */
export const BRIEF_MAX_UNMET_CHECKS = 100;

/** Additive report of how many unmet checks the projection had to cut. */
export interface BriefUnmetTruncation {
  readonly shown: number;
  readonly total: number;
}

export interface SessionContinuity {
  readonly latest: SessionSummary | null;
  readonly recent: readonly SessionSummaryLine[];
  readonly unmet_checks: readonly UnresolvedSessionCheck[];
  /**
   * Additive: present exactly when the unmet_checks cap cut entries. `total`
   * is the uncapped count so truncation is never silent.
   */
  readonly unmet_truncation?: BriefUnmetTruncation;
  /**
   * Additive: present exactly when a recent summary line's unmet_checks was
   * capped. Aggregated across the shown recent lines.
   */
  readonly recent_unmet_truncation?: BriefUnmetTruncation;
}

function isSummary(value: unknown): value is SessionSummary {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const summary = value as Partial<SessionSummary>;
  return typeof summary.host_session_id === 'string'
    && typeof summary.ended_at === 'string'
    && typeof summary.files_changed_count === 'number'
    && typeof summary.tasks_count === 'number'
    && typeof summary.interrupted === 'boolean'
    && Array.isArray(summary.files_changed)
    && summary.files_changed.every((file) => typeof file === 'string')
    && Array.isArray(summary.tasks)
    && summary.tasks.every((task) => task !== null && typeof task === 'object' && typeof task.id === 'string' && typeof task.checkpoint === 'boolean')
    && Array.isArray(summary.unmet_checks)
    && summary.unmet_checks.every((check) => typeof check === 'string');
}

/** Parse only the mechanical metadata shape; note text remains untrusted. */
export function buildSessionContinuity(
  notes: readonly Pick<MemoryNote, 'kind' | 'text' | 'createdAt'>[],
  tasks: readonly ContinuityTask[],
): SessionContinuity {
  const latestBySession = new Map<string, SessionSummary>();
  for (const note of notes) {
    if (note.kind !== 'session_summary') continue;
    try {
      const parsed: unknown = JSON.parse(note.text);
      if (isSummary(parsed)) latestBySession.set(parsed.host_session_id, parsed);
    } catch {
      // Malformed historical notes cannot become continuity facts.
    }
  }
  const summaries = [...latestBySession.values()].sort((left, right) =>
    right.ended_at.localeCompare(left.ended_at) || right.host_session_id.localeCompare(left.host_session_id));
  const ownedFiles = new Set(tasks.flatMap((task) => task.declaredFiles.map((file) => file.replaceAll('\\', '/'))));
  const checkpointTasks = new Set<string>();
  for (const summary of summaries) {
    for (const task of summary.tasks) if (task.checkpoint) checkpointTasks.add(task.id);
  }
  const unmetAll: UnresolvedSessionCheck[] = [];
  for (const summary of [...summaries].reverse()) {
    for (const check of summary.unmet_checks) {
      const separator = check.indexOf(':');
      const id = separator < 0 ? check : check.slice(0, separator);
      const items = separator < 0 ? [] : check.slice(separator + 1).split(',').filter((item) => item.length > 0);
      const resolved = id === 'C1'
        ? items.every((file) => ownedFiles.has(file))
        : (id === 'C2' || id === 'C3') && items.every((task) => checkpointTasks.has(task));
      if (!resolved) unmetAll.push({ host_session_id: summary.host_session_id, check });
    }
  }
  // Cap the highest-priority continuity data before assembly; report the cut
  // additively so a capped list is never mistaken for a complete one.
  const unmetTruncation = unmetAll.length > BRIEF_MAX_UNMET_CHECKS
    ? { shown: BRIEF_MAX_UNMET_CHECKS, total: unmetAll.length }
    : undefined;
  const unmet = unmetTruncation ? unmetAll.slice(0, BRIEF_MAX_UNMET_CHECKS) : unmetAll;
  // Recent lines carry their own unmet checks; cap each line the same way and
  // aggregate the cut so the recent section cannot grow unboundedly either.
  let recentShown = 0;
  let recentTotal = 0;
  let recentTruncated = false;
  const recent = summaries.slice(0, 3).map((summary) => {
    const lineUnmet = summary.unmet_checks;
    recentTotal += lineUnmet.length;
    const capped = lineUnmet.length > BRIEF_MAX_UNMET_CHECKS;
    if (capped) recentTruncated = true;
    recentShown += Math.min(lineUnmet.length, BRIEF_MAX_UNMET_CHECKS);
    return {
      host_session_id: summary.host_session_id,
      ended_at: summary.ended_at,
      files_changed_count: summary.files_changed_count,
      tasks_count: summary.tasks_count,
      unmet_checks: capped ? lineUnmet.slice(0, BRIEF_MAX_UNMET_CHECKS) : lineUnmet,
      interrupted: summary.interrupted,
    };
  });
  return {
    latest: summaries[0] ?? null,
    recent,
    unmet_checks: unmet,
    ...(unmetTruncation ? { unmet_truncation: unmetTruncation } : {}),
    ...(recentTruncated ? { recent_unmet_truncation: { shown: recentShown, total: recentTotal } } : {}),
  };
}
