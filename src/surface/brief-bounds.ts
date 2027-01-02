import type { LedgerTask } from '../ledger/ledger.ts';
export { BRIEF_MAX_UNMET_CHECKS } from '../memory/session-continuity.ts';

/** Default brief projections stay under the 32 KB MCP response cap; source_read pages remain byte-exact. */
export const BRIEF_DEFAULT_BUDGET_BYTES = 30 * 1024;
export const BRIEF_MAX_TASKS = 200;

export interface BriefTaskSelection {
  readonly tasks: readonly LedgerTask[];
  readonly total: number;
  readonly truncated: boolean;
}

/** Preserve ledger order unless a cap requires prioritizing in-progress tasks. */
export function selectBriefTasks(tasks: readonly LedgerTask[], maxTasks = BRIEF_MAX_TASKS): BriefTaskSelection {
  const total = tasks.length;
  if (total <= maxTasks) return { tasks, total, truncated: false };
  const inProgress = tasks.filter((task) => task.status === 'in_progress');
  const rest = tasks.filter((task) => task.status !== 'in_progress');
  return { tasks: [...inProgress, ...rest].slice(0, maxTasks), total, truncated: true };
}

/** Build the same bounded brief selection from a database-prioritized page. */
export function prioritizeBriefTasks(tasks: readonly LedgerTask[], total: number, maxTasks = BRIEF_MAX_TASKS): BriefTaskSelection {
  if (tasks.length > maxTasks || total < tasks.length || total < 0) throw new RangeError('Invalid brief task page');
  return { tasks, total, truncated: total > tasks.length };
}

type KeyPath = readonly string[];
const DETAIL_DROP_PLAN: readonly KeyPath[] = [
  ['memory', 'knowledge', 'relevant'],
  ['memory', 'knowledge', 'stale'],
  ['last_sessions', 'recent'],
  ['last_sessions', 'unmet_checks'],
  ['last_sessions', 'latest'],
  ['memory_context', 'required_facts'],
  ['touched'],
  ['memory'],
];
const SUMMARY_DROP_PLAN: readonly KeyPath[] = [
  ['graph'],
  ['connected'],
  ['memory_context'],
];
const CONTINUATION = 'Brief response exceeded its byte budget; full task, memory and touched-file detail is readable via brief(source_read:true) continuation pages.';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Copy only the changed branch: bounding must not mutate a caller's record. */
function dropPath(record: Record<string, unknown>, path: KeyPath): boolean {
  const key = path[0]!;
  if (!(key in record)) return false;
  if (path.length === 1) {
    delete record[key];
    return true;
  }
  const child = record[key];
  if (!isRecord(child)) return false;
  const copy = { ...child };
  if (!dropPath(copy, path.slice(1))) return false;
  record[key] = copy;
  return true;
}

/**
 * Count JSON tokens with an early exit, never stringify the assembled payload.
 * A string longer than the remaining budget cannot fit even before escaping;
 * only budget-sized strings are ever handed to JSON.stringify. Brief records
 * contain plain JSON data, not objects with custom serialization behavior.
 */
function fitsByteBudget(value: unknown, budget: number): boolean {
  let bytes = 0;
  const ancestors = new Set<object>();
  const add = (count: number): boolean => (bytes += count) <= budget;
  const string = (text: string): boolean => text.length <= budget - bytes
    && add(Buffer.byteLength(JSON.stringify(text), 'utf8'));
  const visit = (item: unknown, depth: number): boolean => {
    if (typeof item === 'string') return string(item);
    if (item === null || item === undefined || typeof item === 'function' || typeof item === 'symbol') return add(4);
    if (typeof item === 'boolean') return add(item ? 4 : 5);
    if (typeof item === 'number') return add(String(Number.isFinite(item) ? item : null).length);
    if (typeof item !== 'object' || depth > 64 || ancestors.has(item)) return false;
    if (!add(2)) return false;
    ancestors.add(item);
    let first = true;
    if (Array.isArray(item)) {
      for (const child of item) {
        if ((!first && !add(1)) || !visit(child, depth + 1)) return false;
        first = false;
      }
    } else {
      for (const key in item) {
        if (!Object.hasOwn(item, key)) continue;
        const child: unknown = (item as Record<string, unknown>)[key];
        if (child === undefined || typeof child === 'function' || typeof child === 'symbol') continue;
        if ((!first && !add(1)) || !string(key) || !add(1) || !visit(child, depth + 1)) return false;
        first = false;
      }
    }
    ancestors.delete(item);
    return true;
  };
  return visit(value, 0);
}

/** Preserve exact IDs; an ID must never be shortened into a different task. */
function minimalTasks(tasks: unknown[], withVerdict: boolean): unknown[] {
  return tasks.map((task) => {
    if (!isRecord(task)) return task;
    return {
      id: task['id'],
      status: task['status'],
      ...(withVerdict && task['verdict'] !== undefined ? { verdict: task['verdict'] } : {}),
    };
  });
}

/**
 * Keep small responses unchanged. Oversized projections lose detail in priority
 * order and report every cut. If even exact task identities cannot fit, tasks
 * are explicitly unavailable (null), never an empty or fabricated task list.
 * The 1KiB minimum reserves room for the recovery and continuation metadata.
 */
export function enforceBriefByteBudget<T extends Record<string, unknown>>(record: T, budgetBytes = BRIEF_DEFAULT_BUDGET_BYTES): T {
  if (!Number.isSafeInteger(budgetBytes) || budgetBytes < 1024) throw new RangeError('Brief byte budget must be at least 1024 bytes');
  if (fitsByteBudget(record, budgetBytes)) return record;
  const out: Record<string, unknown> = { ...record };
  const truncated = new Set<string>();
  if (Array.isArray(record['truncated'])) {
    for (const section of record['truncated'].slice(0, 64)) {
      if (typeof section === 'string' && section.length <= 128) truncated.add(section);
      else truncated.add('truncated');
    }
    if (record['truncated'].length > 64) truncated.add('truncated');
  }
  const originalLimitations = Array.isArray(record['limitations']) ? record['limitations'] : [];
  const limitations = originalLimitations.slice(0, 7).filter((item): item is string => typeof item === 'string').map((item) => item.slice(0, 512));
  if (originalLimitations.length !== limitations.length || originalLimitations.some((item) => typeof item !== 'string' || item.length > 512)) truncated.add('limitations');
  out['limitations'] = [...limitations, CONTINUATION];
  const annotate = (): void => { out['truncated'] = [...truncated].sort(); };
  annotate();
  for (const path of DETAIL_DROP_PLAN) {
    if (fitsByteBudget(out, budgetBytes)) return out as T;
    if (path.length === 1 && path[0] === 'memory' && isRecord(out['memory'])) {
      const knowledge = out['memory']['knowledge'];
      const counts = isRecord(knowledge) ? knowledge['counts'] : undefined;
      out['memory'] = { knowledge: counts === undefined ? {} : { counts } };
      truncated.add('memory_detail');
    } else if (dropPath(out, path)) truncated.add(path.join('.'));
    annotate();
  }
  if (fitsByteBudget(out, budgetBytes)) return out as T;
  if (Array.isArray(out['tasks'])) {
    out['tasks'] = minimalTasks(out['tasks'], true);
    truncated.add('task_fields');
    annotate();
    if (fitsByteBudget(out, budgetBytes)) return out as T;
    out['tasks'] = minimalTasks(out['tasks'] as unknown[], false);
    truncated.add('task_verdicts');
    annotate();
    if (fitsByteBudget(out, budgetBytes)) return out as T;
  }
  for (const path of SUMMARY_DROP_PLAN) {
    if (fitsByteBudget(out, budgetBytes)) return out as T;
    if (dropPath(out, path)) truncated.add(path.join('.'));
    annotate();
  }
  if (fitsByteBudget(out, budgetBytes)) return out as T;

  // Unknown/additive sections and diagnostic metadata must not escape the cap.
  const essential = new Set(['phase', 'tools', 'tasks', 'task_truncation', 'task_recovery', 'memory', 'limitations', 'truncated']);
  for (const key of Object.keys(out)) {
    if (essential.has(key)) continue;
    delete out[key];
    truncated.add(key.length <= 128 ? key : 'response');
  }
  for (const key of ['phase', 'tools', 'memory', 'task_truncation']) {
    if (!(key in out) || fitsByteBudget(out[key], 2048)) continue;
    delete out[key];
    truncated.add(key);
  }
  annotate();
  if (fitsByteBudget(out, budgetBytes)) return out as T;
  const previousRecovery = out['task_recovery'];
  const recovery = isRecord(previousRecovery) && previousRecovery['available'] === false && fitsByteBudget(previousRecovery, 512)
    ? previousRecovery
    : { available: false, reason: 'BRIEF_BYTE_BUDGET' };
  const tasks = out['tasks'];
  const total = isRecord(out['task_truncation']) ? out['task_truncation']['total'] : Array.isArray(tasks) ? tasks.length : undefined;
  out['tasks'] = null;
  out['task_recovery'] = recovery;
  if (typeof total === 'number' && Number.isSafeInteger(total) && total >= 0) out['task_truncation'] = { shown: 0, total };
  truncated.add('tasks');
  annotate();
  if (fitsByteBudget(out, budgetBytes)) return out as T;
  // A pathological diagnostic alone can consume the minimum budget. Collapse
  // the projection, not its authoritative data or existing lock-failure marker.
  return {
    tasks: null,
    task_recovery: recovery,
    ...(typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 ? { task_truncation: { shown: 0, total } } : {}),
    truncated: ['response'],
    limitations: [CONTINUATION],
  } as unknown as T;
}
