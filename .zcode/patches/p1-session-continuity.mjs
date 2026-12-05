import fs from 'node:fs';
const p = 'src/memory/session-continuity.ts';
let s = fs.readFileSync(p, 'utf8');
const cut = (from, to, repl) => {
  const i = s.indexOf(from);
  if (i < 0) throw new Error('anchor not found: ' + from.slice(0, 60));
  const j = s.indexOf(to, i);
  if (j < 0) throw new Error('tail not found: ' + to.slice(0, 60));
  s = s.slice(0, i) + repl + s.slice(j + to.length);
};
cut(
  'export interface SessionContinuity {',
  '  readonly unmet_checks: readonly UnresolvedSessionCheck[];\n}',
  `/** Cap for unmet checks; the highest-priority continuity data. */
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
   * Additive: present exactly when the unmet_checks cap cut entries. \`total\`
   * is the uncapped count so truncation is never silent.
   */
  readonly unmet_truncation?: BriefUnmetTruncation;
  /**
   * Additive: present exactly when a recent summary line's unmet_checks was
   * capped. Aggregated across the shown recent lines.
   */
  readonly recent_unmet_truncation?: BriefUnmetTruncation;
}`
);
cut(
  '  const unmet: UnresolvedSessionCheck[] = [];',
  '    unmet_checks: unmet,\n  };',
  `  const unmetAll: UnresolvedSessionCheck[] = [];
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
  };`
);
fs.writeFileSync(p, s);
console.log('patched', p);
