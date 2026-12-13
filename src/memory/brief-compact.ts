export const BRIEF_COMPACT_MIN_BUDGET = 74;

type BriefRecord = Record<string, unknown>;
type Section = { readonly name: string; readonly value: BriefRecord };

function codePoints(value: string): number {
  return Array.from(value).length;
}

function encoded(value: BriefRecord): string {
  return JSON.stringify(value);
}

function focusSection(full: BriefRecord): BriefRecord {
  const tasks = Array.isArray(full['tasks']) ? full['tasks'] as BriefRecord[] : [];
  const focus = tasks.filter((task) => task['status'] === 'in_progress');
  const memory = full['memory'] !== null && typeof full['memory'] === 'object'
    ? full['memory'] as BriefRecord
    : {};
  return {
    tasks: focus.length > 0 ? focus : tasks.slice(0, 5),
    memory: { focus: memory['focus'] ?? null },
  };
}

function lastSessionSection(full: BriefRecord, part: 'unmet_checks' | 'summaries'): BriefRecord {
  const sessions = full['last_sessions'] !== null && typeof full['last_sessions'] === 'object'
    ? full['last_sessions'] as BriefRecord
    : {};
  return {
    last_sessions: part === 'unmet_checks'
      ? { unmet_checks: sessions['unmet_checks'] ?? [] }
      : { latest: sessions['latest'] ?? null, recent: sessions['recent'] ?? [] },
  };
}

function memoryPart(full: BriefRecord, key: string): BriefRecord {
  const memory = full['memory'] !== null && typeof full['memory'] === 'object'
    ? full['memory'] as BriefRecord
    : {};
  return { memory: { [key]: memory[key] ?? null } };
}

function mergeSections(sections: readonly Section[], truncated: readonly string[]): BriefRecord {
  const out: BriefRecord = {};
  for (const section of sections) {
    for (const [key, value] of Object.entries(section.value)) {
      if (key === 'memory' || key === 'last_sessions') {
        out[key] = { ...(out[key] as BriefRecord | undefined), ...(value as BriefRecord) };
      } else if (key === 'truncated' && Array.isArray(out['truncated']) && Array.isArray(value)) {
        out[key] = [...new Set([...(out['truncated'] as string[]), ...(value as string[])])] as string[];
      } else out[key] = value;
    }
  }
  if (truncated.length > 0) {
    // Union with any truncation report already merged from the sections; the
    // compact-level report must never silently erase the upstream markers.
    const existing = Array.isArray(out['truncated']) ? (out['truncated'] as string[]) : [];
    out['truncated'] = [...new Set([...existing, ...truncated])];
  }
  return out;
}

/** Upstream byte-budget markers are diagnostic metadata, not a compact section. */
function upstreamTruncated(full: BriefRecord): readonly string[] {
  if (!Array.isArray(full['truncated'])) return [];
  return (full['truncated'] as unknown[]).filter((item): item is string => typeof item === 'string');
}

/** Additive, bounded projection. Budget counts Unicode code points, not UTF-16 units. */
export function compactBrief(full: BriefRecord, budgetChars = 6000): BriefRecord {
  if (!Number.isSafeInteger(budgetChars) || budgetChars < BRIEF_COMPACT_MIN_BUDGET) {
    throw new RangeError(`budgetChars must be an integer >= ${BRIEF_COMPACT_MIN_BUDGET}`);
  }
  const recovery = full['task_recovery'];
  if (recovery !== null && typeof recovery === 'object' && (recovery as BriefRecord)['available'] === false) {
    // Never let truncation turn unavailable native state into empty tasks or
    // empty unmet checks. The recovery marker outranks every other section.
    const result: BriefRecord = { tasks: null, task_recovery: recovery };
    if (codePoints(encoded(result)) > budgetChars) throw new RangeError('budgetChars cannot fit the task recovery marker');
    for (const [key, value] of Object.entries(full)) {
      if (key === 'tasks' || key === 'task_recovery') continue;
      const candidate = { ...result, [key]: value };
      if (codePoints(encoded(candidate)) <= budgetChars) result[key] = value;
    }
    return result;
  }
  const sections: readonly Section[] = [
    { name: 'focus_tasks_and_breakpoints', value: focusSection(full) },
    { name: 'last_session_summary', value: lastSessionSection(full, 'summaries') },
    { name: 'knowledge', value: memoryPart(full, 'knowledge') },
    { name: 'freshness', value: { graph: full['graph'] ?? null } },
    { name: 'structure', value: memoryPart(full, 'structure') },
    { name: 'unexplored_changes', value: memoryPart(full, 'unexploredChanges') },
    { name: 'caches', value: memoryPart(full, 'caches') },
    { name: 'limitations', value: { limitations: full['limitations'] ?? [] } },
    { name: 'other', value: Object.fromEntries(Object.entries(full).filter(([key]) => !['tasks', 'memory', 'last_sessions', 'graph', 'limitations', 'truncated'].includes(key))) },
  ];
  // Upstream byte-budget markers are hoisted out of the lowest-priority section
  // so compact can never lose them by dropping `other` or by overwriting the
  // report. They stay part of the budget accounting on every code path.
  const upstream = upstreamTruncated(full);
  // The unmet-check section is separate so it outranks session summaries.
  const ordered = [sections[0]!, { name: 'unmet_checks', value: lastSessionSection(full, 'unmet_checks') }, ...sections.slice(1)];
  const selected: Section[] = [];
  const selectedNames = new Set<string>();
  for (const section of ordered) {
    const candidate = [...selected, section];
    if (codePoints(encoded(mergeSections(candidate, upstream))) <= budgetChars) {
      selected.push(section);
      selectedNames.add(section.name);
    }
  }
  // Reserve room for explicit truncation by discarding lowest-priority sections.
  while (selected.length > 0) {
    const dropped = ordered.filter((item) => !selectedNames.has(item.name)).map((item) => item.name);
    const result = mergeSections(selected, [...upstream, ...dropped]);
    if (codePoints(encoded(result)) <= budgetChars) return result;
    const removed = selected.pop();
    if (removed) selectedNames.delete(removed.name);
  }
  return mergeSections([], [...upstream, 'all']);
}

export interface MicroProtocolCard {
  readonly id: string;
  readonly ver: number | null;
  readonly elig: 'governed' | 'legacy_unreviewed' | 'unknown';
  readonly conf: number | null;
  readonly fresh: 'fresh' | 'stale' | 'unknown';
  readonly gist: string;
  readonly anchor: string | null;
}

export interface MicroProtocolBrief {
  readonly protocol: 'ano.micro.v1';
  readonly focus: string | null;
  readonly tasks: ReadonlyArray<{ readonly id: string; readonly status: string; readonly title: string }>;
  readonly cards: readonly MicroProtocolCard[];
  readonly unmet_checks: readonly string[];
  readonly lazy_fetch: { readonly tool: 'recall'; readonly field: 'record_ids' };
  readonly truncated: boolean;
}

function truncateGist(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/gu, ' ').trim();
  const chars = Array.from(clean);
  return chars.length <= maxChars ? clean : `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

/**
 * S3-03 micro-protocol projection: index cards first (`id|ver|elig|conf|fresh|gist|anchor`),
 * leaving full record bodies for lazy on-demand `recall(record_ids=...)`.
 */
export function toMicroProtocolBrief(
  full: BriefRecord,
  options: { readonly budgetChars?: number; readonly maxGistChars?: number } = {},
): MicroProtocolBrief {
  const budgetChars = options.budgetChars ?? 2500;
  const maxGistChars = options.maxGistChars ?? 96;
  const rawTasks = Array.isArray(full['tasks']) ? (full['tasks'] as BriefRecord[]) : [];
  const focusTasks = rawTasks.filter((t) => t['status'] === 'in_progress');
  const selectedTasks = (focusTasks.length > 0 ? focusTasks : rawTasks.slice(0, 5)).map((t) => ({
    id: String(t['id'] ?? ''),
    status: String(t['status'] ?? 'unknown'),
    title: truncateGist(String(t['title'] ?? ''), 64),
  }));

  const memory = full['memory'] !== null && typeof full['memory'] === 'object' ? (full['memory'] as BriefRecord) : {};
  const knowledge = memory['knowledge'] !== null && typeof memory['knowledge'] === 'object'
    ? (memory['knowledge'] as BriefRecord)
    : {};
  const relevant = Array.isArray(knowledge['relevant']) ? (knowledge['relevant'] as BriefRecord[]) : [];
  const stale = Array.isArray(knowledge['stale']) ? (knowledge['stale'] as BriefRecord[]) : [];

  const allNotes = [
    ...relevant.map((n) => ({ note: n, fresh: 'fresh' as const })),
    ...stale.map((n) => ({ note: n, fresh: 'stale' as const })),
  ];

  const cards: MicroProtocolCard[] = [];
  let truncated = false;

  const sessions = full['last_sessions'] !== null && typeof full['last_sessions'] === 'object'
    ? (full['last_sessions'] as BriefRecord)
    : {};
  const unmet = Array.isArray(sessions['unmet_checks'])
    ? (sessions['unmet_checks'] as unknown[]).map((item) => (
      typeof item === 'string' ? item : JSON.stringify(item)
    ))
    : [];

  for (const entry of allNotes) {
    const n = entry.note;
    const anchorObj = n['anchor'] !== null && typeof n['anchor'] === 'object' ? (n['anchor'] as BriefRecord) : null;
    const anchorFile = anchorObj && typeof anchorObj['file'] === 'string' ? anchorObj['file'] : null;
    const resolution = n['resolution'] !== null && typeof n['resolution'] === 'object' ? (n['resolution'] as BriefRecord) : null;
    const card: MicroProtocolCard = {
      id: String(n['id'] ?? ''),
      ver: typeof n['version'] === 'number' ? n['version'] : null,
      elig: n['eligibility'] === 'governed' ? 'governed' : n['eligibility'] === 'legacy_unreviewed' ? 'legacy_unreviewed' : 'unknown',
      conf: typeof n['confidence'] === 'number' ? n['confidence'] : null,
      fresh: resolution?.['status'] === 'stale' ? 'stale' : entry.fresh,
      gist: truncateGist(String(n['text'] ?? ''), maxGistChars),
      anchor: anchorFile,
    };
    const candidate: MicroProtocolBrief = {
      protocol: 'ano.micro.v1',
      focus: typeof memory['focus'] === 'string' ? memory['focus'] : (selectedTasks[0]?.id ?? null),
      tasks: selectedTasks,
      cards: [...cards, card],
      unmet_checks: unmet,
      lazy_fetch: { tool: 'recall', field: 'record_ids' },
      truncated: false,
    };
    if (codePoints(JSON.stringify(candidate)) > budgetChars) {
      truncated = true;
      break;
    }
    cards.push(card);
  }

  return {
    protocol: 'ano.micro.v1',
    focus: typeof memory['focus'] === 'string' ? memory['focus'] : (selectedTasks[0]?.id ?? null),
    tasks: selectedTasks,
    cards,
    unmet_checks: unmet,
    lazy_fetch: { tool: 'recall', field: 'record_ids' },
    truncated,
  };
}
