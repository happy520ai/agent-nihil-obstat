import type { DashboardFilters, DashboardGranularity, DashboardTaskStatus } from './dashboard-data.ts';

const statuses = new Set<DashboardTaskStatus>(['backlog', 'todo', 'in_progress', 'blocked', 'done', 'cancelled']);
const granularities = new Set<DashboardGranularity>(['year', 'month', 'iso-week', 'day', 'hour']);
export const DASHBOARD_FILTER_KEYS = new Set([
  'start', 'end', 'granularity', 'period', 'timeZone', 'status', 'type', 'priority', 'milestone', 'author', 'tag', 'file', 'query',
  'stepDone', 'verification', 'createdAfter', 'createdBefore', 'inactiveForMsMin', 'inactiveForMsMax', 'stagnant', 'limit',
]);

function bounded(value: string | null, name: string, max = 512): string | undefined {
  if (value === null || value === '') return undefined;
  if (value.length > max) throw new Error(`${name} is too long`);
  return value;
}
function finiteNumber(value: string | null, name: string): number | undefined {
  if (value === null || value === '') return undefined;
  if (!/^\d{1,15}$/u.test(value)) throw new Error(`${name} must be a non-negative integer`);
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error(`${name} must be a safe integer`);
  return number;
}
export function parseDashboardFilters(search: URLSearchParams): DashboardFilters {
  const granularity = search.get('granularity') ?? undefined;
  const status = search.get('status') ?? undefined;
  const verification = search.get('verification') ?? undefined;
  const bool = (key: string): boolean | undefined => {
    const value = search.get(key);
    if (value === null || value === '') return undefined;
    if (value !== 'true' && value !== 'false') throw new Error(`${key} must be true or false`);
    return value === 'true';
  };
  if (granularity && !granularities.has(granularity as DashboardGranularity)) throw new Error('Invalid granularity');
  if (status && !statuses.has(status as DashboardTaskStatus)) throw new Error('Invalid status');
  if (verification && !['present', 'missing', 'unavailable'].includes(verification)) throw new Error('Invalid verification filter');
  const limit = finiteNumber(search.get('limit'), 'limit');
  if (limit !== undefined && (limit < 1 || limit > 5000)) throw new Error('limit must be between 1 and 5000');
  const inactiveForMsMin = finiteNumber(search.get('inactiveForMsMin'), 'inactiveForMsMin');
  const inactiveForMsMax = finiteNumber(search.get('inactiveForMsMax'), 'inactiveForMsMax');
  return {
    ...(search.has('start') ? { start: bounded(search.get('start'), 'start')! } : {}),
    ...(search.has('end') ? { end: bounded(search.get('end'), 'end')! } : {}),
    ...(granularity ? { granularity: granularity as DashboardGranularity } : {}),
    ...(search.has('period') ? { period: bounded(search.get('period'), 'period', 32)! } : {}),
    ...(search.has('timeZone') ? { timeZone: bounded(search.get('timeZone'), 'timeZone', 80)! } : {}),
    ...(status ? { status } : {}),
    ...(search.has('type') ? { type: bounded(search.get('type'), 'type', 80)! } : {}),
    ...(search.has('priority') ? { priority: bounded(search.get('priority'), 'priority', 16)! } : {}),
    ...(search.has('milestone') ? { milestone: bounded(search.get('milestone'), 'milestone', 80)! } : {}),
    ...(search.has('author') ? { author: bounded(search.get('author'), 'author', 120)! } : {}),
    ...(search.has('tag') ? { tag: bounded(search.get('tag'), 'tag', 120)! } : {}),
    ...(search.has('file') ? { file: bounded(search.get('file'), 'file', 1024)! } : {}),
    ...(search.has('query') ? { query: bounded(search.get('query'), 'query', 500)! } : {}),
    ...(bool('stepDone') === undefined ? {} : { stepDone: bool('stepDone')! }),
    ...(verification ? { verification: verification as 'present' | 'missing' | 'unavailable' } : {}),
    ...(search.has('createdAfter') ? { createdAfter: bounded(search.get('createdAfter'), 'createdAfter', 64)! } : {}),
    ...(search.has('createdBefore') ? { createdBefore: bounded(search.get('createdBefore'), 'createdBefore', 64)! } : {}),
    ...(inactiveForMsMin === undefined ? {} : { inactiveForMsMin }),
    ...(inactiveForMsMax === undefined ? {} : { inactiveForMsMax }),
    ...(bool('stagnant') === undefined ? {} : { stagnant: bool('stagnant')! }),
    ...(limit === undefined ? {} : { limit }),
  };
}
