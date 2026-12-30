import { lstatSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export type DashboardGranularity = 'year' | 'month' | 'iso-week' | 'day' | 'hour';
export type DashboardTaskStatus = 'backlog' | 'todo' | 'in_progress' | 'blocked' | 'done' | 'cancelled';
export type DashboardEventKind = 'created' | 'started' | 'completed' | 'updated' | 'session';

export interface DashboardTask {
  id: string;
  title: string;
  detail: string | null;
  acceptance: string | null;
  resultNote: string | null;
  checkpointNote: string | null;
  checkpointNextStep: string | null;
  status: DashboardTaskStatus | 'unknown';
  type: string | null;
  priority: string | null;
  milestone: string | null;
  author: string | null;
  assignee: string | null;
  tags: string[];
  files: string[];
  steps: { text: string; done: boolean }[];
  createdAt: string | null;
  updatedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  checkpointAt: string | null;
  verificationPresent: boolean;
  verificationStatus: 'present' | 'missing' | 'unavailable';
  resultPresent: boolean;
  completionDurationMs: number | null;
  inactiveForMs: number | null;
  stagnant: boolean | null;
  unavailableFields: string[];
}

export interface DashboardActivity {
  id: string;
  kind: DashboardEventKind;
  at: string;
  taskId: string | null;
  title: string;
  actor: string | null;
  files: string[];
}

export interface DashboardTimeBucket {
  key: string;
  label: string;
  created: number;
  started: number;
  completed: number;
  updated: number;
  sessions: number;
}

export type DashboardCapabilityDomain = 'knowledge' | 'mcp' | 'skills' | 'tools' | 'plugins';
export type DashboardCapabilityHealth = 'available' | 'unavailable';

/**
 * Optional read-only capability projection injected by the caller (e.g. the MCP
 * resource server holding the in-memory capability index). The dashboard never
 * opens an external database, reads user keys, or derives counts itself; when
 * the projection is absent every domain is reported as unavailable.
 */
export interface DashboardCapabilityProjection {
  counts: Partial<Record<DashboardCapabilityDomain, number>>;
  health?: Partial<Record<DashboardCapabilityDomain, DashboardCapabilityHealth>>;
  source?: string | null;
  generatedAt?: string | null;
}

/** Optional read-only business-knowledge projection; counts are null when unavailable. */
export interface DashboardKnowledgeProjection {
  status?: 'available' | 'unavailable';
  sources?: number | null;
  chunks?: number | null;
  vectorIndex?: 'available' | 'unavailable';
  model?: string | null;
  updatedAt?: string | null;
}

export interface DashboardCapabilityOverview {
  available: boolean;
  counts: Record<DashboardCapabilityDomain, number>;
  health: Record<DashboardCapabilityDomain, DashboardCapabilityHealth>;
  source: string | null;
  generatedAt: string | null;
  unavailableReasons: string[];
}

export interface DashboardKnowledgeOverview {
  status: 'available' | 'unavailable';
  sources: number | null;
  chunks: number | null;
  vectorIndex: 'available' | 'unavailable';
  model: string | null;
  updatedAt: string | null;
  unavailableReasons: string[];
}

export interface DashboardFilters {
  /** Read-only capability projection; absent means every domain is unavailable. */
  capabilities?: DashboardCapabilityProjection | null;
  /** Read-only business-knowledge projection; absent means unavailable. */
  knowledge?: DashboardKnowledgeProjection | null;
  start?: string;
  end?: string;
  granularity?: DashboardGranularity;
  period?: string;
  timeZone?: string;
  status?: string;
  type?: string;
  priority?: string;
  milestone?: string;
  author?: string;
  tag?: string;
  file?: string;
  query?: string;
  stepDone?: boolean;
  verification?: 'present' | 'missing' | 'unavailable';
  createdAfter?: string;
  createdBefore?: string;
  inactiveForMsMin?: number;
  inactiveForMsMax?: number;
  stagnant?: boolean;
  staleAfterMs?: number;
  limit?: number;
  now?: Date;
}

export interface DashboardSnapshot {
  schema: 'ano.dashboard.v1';
  generatedAt: string;
  timeZone: string;
  granularity: DashboardGranularity;
  range: { start: string; end: string };
  totals: { tasks: number; matchingTasks: number; truncated: boolean; createdToday: number; startedToday: number; completedToday: number; updatedToday: number; sessionsToday: number };
  statusCounts: Record<DashboardTaskStatus | 'unknown', number>;
  tasks: DashboardTask[];
  activity: DashboardActivity[];
  todayActivity: DashboardActivity[];
  trend: DashboardTimeBucket[];
  temporalAccuracy: { taskActivity: 'latest-recorded-timestamps'; sessionActivity: 'session-summaries'; fullTransitionLog: false };
  milestones: { id: string; title: string; status: string | null; tasks: number; completed: number }[];
  fileHotspots: { file: string; tasks: number; active: number; completed: number }[];
  dimensions: {
    types: Record<string, number>;
    priorities: Record<string, number>;
    milestones: Record<string, number>;
    authors: Record<string, number>;
    tags: Record<string, number>;
    steps: { total: number; done: number; incomplete: number };
  };
  capabilities: DashboardCapabilityOverview;
  knowledge: DashboardKnowledgeOverview;
  dataMissing: string[];
  dataQuality: {
    scope: 'project';
    taskCount: number;
    issues: { field: string; label: string; count: number; taskIds: string[]; omitted: number }[];
    messages: string[];
    limitations: string[];
  };
  sources: { tasks: boolean; sessions: boolean; roadmap: boolean; changelog: boolean };
  appliedFilters: {
    granularity: DashboardGranularity; period?: string; timeZone: string;
    status?: string; type?: string; priority?: string; milestone?: string; author?: string;
    tag?: string; file?: string; query?: string; stepDone?: boolean; verification?: 'present' | 'missing' | 'unavailable';
    createdAfter?: string; createdBefore?: string; inactiveForMsMin?: number; inactiveForMsMax?: number; stagnant?: boolean;
  };
}

interface TaskRecord {
  id?: unknown; title?: unknown; detail?: unknown; type?: unknown; status?: unknown; priority?: unknown;
  milestone?: unknown; author?: unknown; assignee?: unknown; tags?: unknown; files?: unknown; steps?: unknown;
  created?: unknown; updated?: unknown; started_at?: unknown; completed_at?: unknown;
  checkpoint?: unknown; verification?: unknown; result_note?: unknown; acceptance?: unknown;
}
interface SessionRecord { id?: unknown; date?: unknown; author?: unknown; summary?: unknown; files?: unknown }
interface RoadmapRecord { id?: unknown; title?: unknown; status?: unknown }
const statuses: DashboardTaskStatus[] = ['backlog', 'todo', 'in_progress', 'blocked', 'done', 'cancelled'];
const granularities: DashboardGranularity[] = ['year', 'month', 'iso-week', 'day', 'hour'];
const MAX_BUCKETS = 1000;
const MAX_TASKS = 5000;
const MAX_SESSIONS = 10000;
const MAX_TEXT = 500;
const MAX_TASKS_BYTES = 16 * 1024 * 1024;
const MAX_SESSIONS_BYTES = 32 * 1024 * 1024;
const MAX_ROADMAP_BYTES = 4 * 1024 * 1024;
const MAX_CHANGELOG_BYTES = 8 * 1024 * 1024;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function arrayAt(value: unknown, key: string): unknown[] | null {
  const found = record(value)?.[key];
  return Array.isArray(found) ? found : null;
}
function text(value: unknown, max = MAX_TEXT): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}
function listOfStrings(value: unknown, limit = 1000): string[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, limit).filter((entry): entry is string => typeof entry === 'string').map((entry) => entry.slice(0, 1024));
}
function isoDate(value: unknown): string | null {
  if (typeof value !== 'string' || value.length < 20 || value.length > 64) return null;
  const digits = (text: string): boolean => text.length > 0 && [...text].every((character) => character >= '0' && character <= '9');
  if (value[4] !== '-' || value[7] !== '-' || value[10] !== 'T' || value[13] !== ':' || value[16] !== ':') return null;
  if (!digits(value.slice(0, 4)) || !digits(value.slice(5, 7)) || !digits(value.slice(8, 10)) || !digits(value.slice(11, 13)) || !digits(value.slice(14, 16)) || !digits(value.slice(17, 19))) return null;
  let zoneIndex = 19;
  if (value[zoneIndex] === '.') {
    zoneIndex += 1;
    const fractionStart = zoneIndex;
    while (zoneIndex < value.length && digits(value[zoneIndex] ?? '')) zoneIndex += 1;
    if (zoneIndex === fractionStart || zoneIndex - fractionStart > 9) return null;
  }
  const zone = value.slice(zoneIndex);
  if (zone !== 'Z') {
    if (zone.length !== 6 || (zone[0] !== '+' && zone[0] !== '-') || !digits(zone.slice(1, 3)) || zone[3] !== ':' || !digits(zone.slice(4, 6))) return null;
  }
  const year = Number(value.slice(0, 4)); const month = Number(value.slice(5, 7)); const day = Number(value.slice(8, 10));
  const hour = Number(value.slice(11, 13)); const minute = Number(value.slice(14, 16)); const second = Number(value.slice(17, 19));
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate() || hour > 23 || minute > 59 || second > 59) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}
function safeJson(path: string, key: string, dataMissing: string[], maxBytes: number): unknown {
  try {
    if (!lstatSync(path).isFile()) { dataMissing.push(`${key}.not_regular_file`); return null; }
    if (statSync(path).size > maxBytes) { dataMissing.push(`${key}.too_large`); return null; }
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch { dataMissing.push(key); return null; }
}
function safeText(path: string, key: string, dataMissing: string[], maxBytes: number): string | null {
  try {
    if (!lstatSync(path).isFile()) { dataMissing.push(`${key}.not_regular_file`); return null; }
    if (statSync(path).size > maxBytes) { dataMissing.push(`${key}.too_large`); return null; }
    return readFileSync(path, 'utf8');
  } catch { dataMissing.push(key); return null; }
}
function dateParts(date: Date, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number } {
  const values = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(date);
  const part = (type: string): string => values.find((entry) => entry.type === type)?.value ?? '';
  const weekdays: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { year: Number(part('year')), month: Number(part('month')), day: Number(part('day')), hour: Number(part('hour')), minute: Number(part('minute')), second: Number(part('second')), weekday: weekdays[part('weekday')] ?? 0 };
}
function dateKey(parts: ReturnType<typeof dateParts>): string {
  return `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}
function isoWeekKey(parts: ReturnType<typeof dateParts>): string {
  const utc = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  const weekday = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - weekday);
  const year = utc.getUTCFullYear();
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const firstMonday = new Date(jan4);
  firstMonday.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() + 6) % 7));
  const week = 1 + Math.round((utc.getTime() - firstMonday.getTime()) / (7 * 86400000));
  return `${year}-W${String(week).padStart(2, '0')}`;
}
function keyFor(date: Date, granularity: DashboardGranularity, timeZone: string): { key: string; label: string } {
  const parts = dateParts(date, timeZone);
  if (granularity === 'year') return { key: String(parts.year), label: String(parts.year) };
  if (granularity === 'month') {
    const key = `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}`;
    return { key, label: key };
  }
  if (granularity === 'iso-week') {
    const key = isoWeekKey(parts);
    return { key, label: key };
  }
  if (granularity === 'hour') {
    const localEpoch = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const offsetMinutes = Math.round((localEpoch - date.getTime()) / 60000);
    const sign = offsetMinutes >= 0 ? '+' : '-';
    const offset = Math.abs(offsetMinutes);
    const zoneOffset = `${sign}${String(Math.floor(offset / 60)).padStart(2, '0')}:${String(offset % 60).padStart(2, '0')}`;
    const key = `${dateKey(parts)}T${String(parts.hour).padStart(2, '0')}${zoneOffset}`;
    return { key, label: `${dateKey(parts)} ${String(parts.hour).padStart(2, '0')}:00 ${zoneOffset}` };
  }
  const key = dateKey(parts);
  return { key, label: key };
}
function parsePeriod(value: string, granularity: DashboardGranularity): { year: number; month?: number; day?: number; week?: number; hour?: number; offset?: string } | null {
  const digits = (text: string): boolean => text.length > 0 && [...text].every((character) => character >= '0' && character <= '9');
  const yearPart = value.slice(0, 4);
  if (yearPart.length !== 4 || !digits(yearPart)) return null;
  const year = Number(yearPart);
  if (granularity === 'year') return value.length === 4 ? { year } : null;
  if (granularity === 'iso-week') {
    const weekPart = value.slice(6, 8);
    if (value.length !== 8 || value.slice(4, 6) !== '-W' || !digits(weekPart)) return null;
    return { year, week: Number(weekPart) };
  }
  if (value[4] !== '-') return null;
  const monthPart = value.slice(5, 7);
  if (!digits(monthPart)) return null;
  const month = Number(monthPart);
  if (granularity === 'month') return value.length === 7 ? { year, month } : null;
  if (value[7] !== '-') return null;
  const dayPart = value.slice(8, 10);
  if (!digits(dayPart)) return null;
  const day = Number(dayPart);
  if (granularity === 'day') return value.length === 10 ? { year, month, day } : null;
  if (value.length === 10) return { year, month, day };
  if (value[10] !== 'T') return null;
  const hourPart = value.slice(11, 13);
  if (!digits(hourPart)) return null;
  if (value.length === 13) return { year, month, day, hour: Number(hourPart) };
  const offset = value.slice(13);
  const digitsOnly = offset.slice(1, 3) + offset.slice(4, 6);
  if (offset.length !== 6 || (offset[0] !== '+' && offset[0] !== '-') || offset[3] !== ':' || !digits(digitsOnly)) return null;
  return { year, month, day, hour: Number(hourPart), offset };
}
function validTimeZone(value: string | undefined): string {
  const zone = value ?? 'UTC';
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(0); return zone; }
  catch { throw new Error(`Invalid dashboard time zone: ${zone}`); }
}
function localDayRange(now: Date, timeZone: string): { start: Date; end: Date } {
  const parts = dateParts(now, timeZone);
  const start = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  const next = new Date(start.getTime() + 86400000);
  return {
    start: zonedDate({ year: parts.year, month: parts.month, day: parts.day, hour: 0 }, timeZone),
    end: zonedDate({ year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate(), hour: 0 }, timeZone),
  };
}
function zonedDate(target: { year: number; month: number; day: number; hour: number }, timeZone: string): Date {
  const targetEpoch = Date.UTC(target.year, target.month - 1, target.day, target.hour);
  let guess = targetEpoch;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const parts = dateParts(new Date(guess), timeZone);
    const actualEpoch = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const delta = targetEpoch - actualEpoch;
    if (delta === 0) break;
    guess += delta;
  }
  return new Date(guess);
}
function rangeFor(filters: DashboardFilters, now: Date, timeZone: string, granularity: DashboardGranularity): { start: Date; end: Date } {
  if (filters.period !== undefined) {
    const period = parsePeriod(filters.period, granularity);
    if (!period) throw new Error(`Invalid ${granularity} period: ${filters.period}`);
    let start: Date;
    let end: Date;
    if (granularity === 'year') {
      const year = period.year; start = zonedDate({ year, month: 1, day: 1, hour: 0 }, timeZone); end = zonedDate({ year: year + 1, month: 1, day: 1, hour: 0 }, timeZone);
    } else if (granularity === 'month') {
      const year = period.year; const month = period.month!;
      if (month < 1 || month > 12) throw new Error(`Invalid ${granularity} period: ${filters.period}`);
      start = zonedDate({ year, month, day: 1, hour: 0 }, timeZone); end = zonedDate(month === 12 ? { year: year + 1, month: 1, day: 1, hour: 0 } : { year, month: month + 1, day: 1, hour: 0 }, timeZone);
    } else if (granularity === 'iso-week') {
      const year = period.year; const week = period.week!;
      if (week < 1 || week > 53) throw new Error(`Invalid ${granularity} period: ${filters.period}`);
      const jan4 = new Date(Date.UTC(year, 0, 4)); const monday = new Date(jan4); monday.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() + 6) % 7) + (week - 1) * 7);
      const parts = { year: monday.getUTCFullYear(), month: monday.getUTCMonth() + 1, day: monday.getUTCDate() };
      start = zonedDate({ ...parts, hour: 0 }, timeZone); const next = new Date(monday); next.setUTCDate(next.getUTCDate() + 7);
      end = zonedDate({ year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate(), hour: 0 }, timeZone);
    } else if (granularity === 'hour') {
      const year = period.year; const month = period.month!; const day = period.day!;
      if (month < 1 || month > 12 || day < 1 || day > 31) throw new Error(`Invalid ${granularity} period: ${filters.period}`);
      if (period.hour === undefined) {
        const localStart = zonedDate({ year, month, day, hour: 0 }, timeZone);
        const tomorrow = new Date(Date.UTC(year, month - 1, day + 1));
        start = localStart;
        end = zonedDate({ year: tomorrow.getUTCFullYear(), month: tomorrow.getUTCMonth() + 1, day: tomorrow.getUTCDate(), hour: 0 }, timeZone);
      } else {
        const hour = period.hour;
        if (hour > 23) throw new Error(`Invalid ${granularity} period: ${filters.period}`);
        start = period.offset ? new Date(`${filters.period.slice(0, 10)}T${String(hour).padStart(2, '0')}:00:00${period.offset}`) : zonedDate({ year, month, day, hour }, timeZone);
        end = new Date(start.getTime() + 60 * 60 * 1000);
      }
    } else {
      const year = period.year; const month = period.month!; const day = period.day!;
      if (month < 1 || month > 12 || day < 1 || day > 31) throw new Error(`Invalid ${granularity} period: ${filters.period}`);
      start = zonedDate({ year, month, day, hour: 0 }, timeZone); const next = new Date(Date.UTC(year, month - 1, day + 1));
      end = zonedDate({ year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate(), hour: 0 }, timeZone);
    }
    const actual = dateParts(start, timeZone);
    if (actual.year !== period.year
      || (granularity === 'month' && actual.month !== period.month)
      || (granularity === 'day' && (actual.month !== period.month || actual.day !== period.day))
      || (granularity === 'hour' && (actual.month !== period.month || actual.day !== period.day || (period.hour !== undefined && !period.offset && actual.hour !== period.hour)))) {
      throw new Error(`Invalid ${granularity} period: ${filters.period}`);
    }
    if (granularity === 'iso-week' && keyFor(start, granularity, timeZone).key !== filters.period) throw new Error(`Invalid ${granularity} period: ${filters.period}`);
    return { start, end };
  }
  if (filters.start === undefined && filters.end === undefined && ['year', 'month', 'iso-week'].includes(granularity)) {
    const parts = dateParts(now, timeZone);
    const period = granularity === 'year' ? String(parts.year)
      : granularity === 'month' ? `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}`
        : keyFor(now, 'iso-week', timeZone).key;
    return rangeFor({ ...filters, period }, now, timeZone, granularity);
  }
  const defaults = localDayRange(now, timeZone);
  const start = filters.start === undefined ? defaults.start : new Date(filters.start);
  const end = filters.end === undefined ? (filters.start === undefined ? defaults.end : new Date(filters.start)) : new Date(filters.end);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) throw new Error('Dashboard range must contain valid ISO timestamps');
  if (filters.start !== undefined && filters.end === undefined) {
    const parts = dateParts(start, timeZone);
    const localStart = zonedDate({ year: parts.year, month: parts.month, day: parts.day, hour: 0 }, timeZone);
    const next = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
    const localEnd = zonedDate({ year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate(), hour: 0 }, timeZone);
    return { start: localStart, end: localEnd };
  }
  if (filters.end !== undefined && filters.start === undefined) {
    const parts = dateParts(end, timeZone);
    const next = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
    const localStart = zonedDate({ year: parts.year, month: parts.month, day: parts.day, hour: 0 }, timeZone);
    const localEnd = zonedDate({ year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate(), hour: 0 }, timeZone);
    return { start: localStart, end: localEnd };
  }
  if (end <= start) throw new Error('Dashboard range end must be after start');
  return { start, end };
}
function matches(task: DashboardTask, filters: DashboardFilters, dates: { createdAfter?: number; createdBefore?: number }): boolean {
  if (filters.status && task.status !== filters.status) return false;
  if (filters.type && task.type !== filters.type) return false;
  if (filters.priority && task.priority !== filters.priority) return false;
  if (filters.milestone && task.milestone !== filters.milestone) return false;
  if (filters.author && task.author !== filters.author) return false;
  if (filters.tag && !task.tags.includes(filters.tag)) return false;
  if (filters.file && !task.files.includes(filters.file)) return false;
  if (filters.stepDone !== undefined && !task.steps.some((step) => step.done === filters.stepDone)) return false;
  if (filters.verification !== undefined && task.verificationStatus !== filters.verification) return false;
  if (dates.createdAfter !== undefined && (!task.createdAt || Date.parse(task.createdAt) < dates.createdAfter)) return false;
  if (dates.createdBefore !== undefined && (!task.createdAt || Date.parse(task.createdAt) >= dates.createdBefore)) return false;
  if (filters.inactiveForMsMin !== undefined && (task.inactiveForMs === null || task.inactiveForMs < filters.inactiveForMsMin)) return false;
  if (filters.inactiveForMsMax !== undefined && (task.inactiveForMs === null || task.inactiveForMs > filters.inactiveForMsMax)) return false;
  if (filters.staleAfterMs !== undefined && (task.inactiveForMs === null || task.inactiveForMs < filters.staleAfterMs)) return false;
  if (filters.stagnant !== undefined && task.stagnant !== filters.stagnant) return false;
  if (filters.query) {
    const needle = filters.query.slice(0, MAX_TEXT).toLocaleLowerCase();
    if (!`${task.id} ${task.title} ${task.files.join(' ')} ${task.steps.map((step) => step.text).join(' ')}`.toLocaleLowerCase().includes(needle)) return false;
  }
  return true;
}
function taskFrom(value: unknown, nowMs: number): DashboardTask | null {
  const raw = record(value) as TaskRecord | null;
  if (!raw || typeof raw.id !== 'string' || !raw.id.trim()) return null;
  const createdAt = isoDate(raw.created);
  const updatedAt = isoDate(raw.updated);
  const startedAt = isoDate(raw.started_at);
  const completedAt = isoDate(raw.completed_at);
  const checkpointAt = isoDate(record(raw.checkpoint)?.at);
  const status = typeof raw.status === 'string' && statuses.includes(raw.status as DashboardTaskStatus) ? raw.status as DashboardTaskStatus : 'unknown';
  const steps = Array.isArray(raw.steps) ? raw.steps.slice(0, 1000).flatMap((item) => {
    const step = record(item);
    return step && typeof step.text === 'string' ? [{ text: step.text.slice(0, MAX_TEXT), done: step.done === true }] : [];
  }) : [];
  const type = text(raw.type, 80);
  const priority = text(raw.priority, 16);
  const milestone = text(raw.milestone, 80);
  const author = text(raw.author, 120);
  const assignee = text(raw.assignee, 120);
  const tags = listOfStrings(raw.tags, 100).map((tag) => tag.slice(0, 120));
  const files = listOfStrings(raw.files, 1000);
  const unavailableFields: string[] = [];
  if (!createdAt) unavailableFields.push('created');
  if (!updatedAt) unavailableFields.push('updated');
  if (!startedAt && (status === 'in_progress' || status === 'blocked' || status === 'done')) unavailableFields.push('started_at');
  if (!completedAt && status === 'done') unavailableFields.push('completed_at');
  if (!type) unavailableFields.push('type');
  if (!priority) unavailableFields.push('priority');
  if (!milestone) unavailableFields.push('milestone');
  if (!author) unavailableFields.push('author');
  if (!assignee) unavailableFields.push('assignee');
  if (!Array.isArray(raw.tags)) unavailableFields.push('tags');
  if (!Array.isArray(raw.files)) unavailableFields.push('files');
  if (!Array.isArray(raw.steps)) unavailableFields.push('steps');
  if (status === 'unknown') unavailableFields.push('status');
  if (raw.verification === undefined || raw.verification === null) unavailableFields.push('verification');
  if (raw.result_note === undefined || raw.result_note === null) unavailableFields.push('result_note');
  if (raw.checkpoint === undefined || raw.checkpoint === null) unavailableFields.push('checkpoint');
  if (!createdAt || !updatedAt || (!startedAt && (status === 'in_progress' || status === 'blocked' || status === 'done')) || (!completedAt && status === 'done')) unavailableFields.push('task timestamps');
  const completionDurationMs = startedAt && completedAt ? Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)) : null;
  const lastActivity = updatedAt ?? startedAt ?? createdAt;
  const inactiveForMs = lastActivity ? Math.max(0, nowMs - Date.parse(lastActivity)) : null;
  const stagnant = status === 'in_progress' || status === 'blocked' ? (inactiveForMs === null ? null : inactiveForMs >= 7 * 86400000) : false;
  const verificationStatus = typeof raw.verification !== 'string' ? 'unavailable'
    : raw.verification.trim() ? 'present' : 'missing';
  if (verificationStatus === 'unavailable') unavailableFields.push('verification');
  const checkpoint = record(raw.checkpoint);
  return {
    id: raw.id.slice(0, 128), title: text(raw.title) ?? '(未命名任务)',
    detail: text(raw.detail, 4000), acceptance: text(raw.acceptance, 4000), resultNote: text(raw.result_note, 2000),
    checkpointNote: text(checkpoint?.note, 2000), checkpointNextStep: text(checkpoint?.next_step, 2000), status,
    type, priority, milestone, author, assignee, tags, files, steps,
    createdAt, updatedAt, startedAt, completedAt, checkpointAt,
    verificationPresent: verificationStatus === 'present', verificationStatus,
    resultPresent: typeof raw.result_note === 'string' && raw.result_note.trim().length > 0,
    completionDurationMs, inactiveForMs, stagnant, unavailableFields,
  };
}
function emptyBucket(key: string, label: string): DashboardTimeBucket {
  return { key, label, created: 0, started: 0, completed: 0, updated: 0, sessions: 0 };
}
function addEmptyBuckets(buckets: Map<string, DashboardTimeBucket>, range: { start: Date; end: Date }, granularity: DashboardGranularity, timeZone: string): void {
  const startParts = dateParts(range.start, timeZone);
  let calendar = new Date(Date.UTC(startParts.year, startParts.month - 1, startParts.day));
  if (granularity === 'year') calendar = new Date(Date.UTC(startParts.year, 0, 1));
  else if (granularity === 'month') calendar = new Date(Date.UTC(startParts.year, startParts.month - 1, 1));
  else if (granularity === 'iso-week') {
    const weekday = calendar.getUTCDay() || 7;
    calendar.setUTCDate(calendar.getUTCDate() - weekday + 1);
  }
  if (granularity === 'hour') {
    let cursor = new Date(range.start.getTime() - (startParts.minute * 60 + startParts.second) * 1000 - range.start.getUTCMilliseconds());
    for (let count = 0; cursor.getTime() < range.end.getTime(); count += 1) {
      if (count >= MAX_BUCKETS) throw new Error(`Dashboard range exceeds ${MAX_BUCKETS} time buckets`);
      const item = keyFor(cursor, granularity, timeZone);
      if (!buckets.has(item.key)) buckets.set(item.key, emptyBucket(item.key, item.label));
      cursor = new Date(cursor.getTime() + 60 * 60 * 1000);
    }
    return;
  }
  for (let count = 0; count < MAX_BUCKETS; count += 1) {
    const target = { year: calendar.getUTCFullYear(), month: calendar.getUTCMonth() + 1, day: calendar.getUTCDate(), hour: 0 };
    const cursor = zonedDate(target, timeZone);
    if (cursor.getTime() >= range.end.getTime()) return;
    const item = keyFor(cursor, granularity, timeZone);
    if (!buckets.has(item.key)) buckets.set(item.key, emptyBucket(item.key, item.label));
    if (granularity === 'year') calendar.setUTCFullYear(calendar.getUTCFullYear() + 1);
    else if (granularity === 'month') calendar.setUTCMonth(calendar.getUTCMonth() + 1);
    else if (granularity === 'iso-week') calendar.setUTCDate(calendar.getUTCDate() + 7);
    else calendar.setUTCDate(calendar.getUTCDate() + 1);
  }
  throw new Error(`Dashboard range exceeds ${MAX_BUCKETS} time buckets`);
}
function incrementDimension(target: Record<string, number>, key: string | null): void {
  target[key ?? 'unavailable'] = (target[key ?? 'unavailable'] ?? 0) + 1;
}

const capabilityDomains: DashboardCapabilityDomain[] = ['knowledge', 'mcp', 'skills', 'tools', 'plugins'];
const capabilityLabels: Record<DashboardCapabilityDomain, string> = { knowledge: '业务知识库', mcp: 'MCP 资产', skills: '技能资产', tools: '工具资产', plugins: '插件资产' };

/**
 * Validate an externally injected capability projection. Non-finite or negative
 * counts are rejected and reported as unavailable rather than shown as fabricated
 * values; the dashboard itself never computes counts from PM records.
 */
function buildCapabilityOverview(projection: DashboardCapabilityProjection | null | undefined): DashboardCapabilityOverview {
  const reason = (domain: DashboardCapabilityDomain, why: string): string => `外接能力 · ${capabilityLabels[domain]}：${why}`;
  const healthOf = (domain: DashboardCapabilityDomain): DashboardCapabilityHealth => {
    const health = projection?.health?.[domain];
    return health === 'available' || health === 'unavailable' ? health : 'unavailable';
  };
  const overview: DashboardCapabilityOverview = {
    available: false,
    counts: { knowledge: 0, mcp: 0, skills: 0, tools: 0, plugins: 0 },
    health: { knowledge: 'unavailable', mcp: 'unavailable', skills: 'unavailable', tools: 'unavailable', plugins: 'unavailable' },
    source: null,
    generatedAt: null,
    unavailableReasons: [],
  };
  if (!projection || typeof projection !== 'object' || !projection.counts || typeof projection.counts !== 'object' || Array.isArray(projection.counts)) {
    overview.unavailableReasons.push('外接能力：未注入只读能力投影，所有域均不可用');
    return overview;
  }
  overview.available = true;
  overview.source = typeof projection.source === 'string' ? projection.source.slice(0, 200) : null;
  overview.generatedAt = isoDate(projection.generatedAt);
  if (typeof projection.generatedAt === 'string' && !overview.generatedAt) overview.unavailableReasons.push('外接能力：投影生成时间无效，已拒绝展示');
  for (const domain of capabilityDomains) {
    const raw = projection.counts[domain];
    if (raw === undefined || raw === null) {
      overview.health[domain] = 'unavailable';
      overview.unavailableReasons.push(reason(domain, '投影未提供该域计数'));
      continue;
    }
    if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0) {
      overview.health[domain] = 'unavailable';
      overview.unavailableReasons.push(reason(domain, '投影计数值无效，已拒绝展示'));
      continue;
    }
    overview.counts[domain] = raw;
    overview.health[domain] = healthOf(domain);
    if (overview.health[domain] === 'unavailable') overview.unavailableReasons.push(reason(domain, '投影标记该域不可用'));
  }
  return overview;
}

/** Validate an externally injected business-knowledge projection; absent means unavailable. */
function buildKnowledgeOverview(projection: DashboardKnowledgeProjection | null | undefined): DashboardKnowledgeOverview {
  const overview: DashboardKnowledgeOverview = {
    status: 'unavailable', sources: null, chunks: null, vectorIndex: 'unavailable', model: null, updatedAt: null, unavailableReasons: [],
  };
  if (!projection || typeof projection !== 'object') {
    overview.unavailableReasons.push('业务知识库：未注入只读知识投影，状态不可用');
    return overview;
  }
  overview.status = projection.status === 'available' ? 'available' : 'unavailable';
  const count = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0 ? value : null);
  overview.sources = count(projection.sources);
  overview.chunks = count(projection.chunks);
  if (overview.status === 'available') {
    if (overview.sources === null) overview.unavailableReasons.push('业务知识库：来源数不可用');
    if (overview.chunks === null) overview.unavailableReasons.push('业务知识库：切片数不可用');
  }
  overview.vectorIndex = projection.vectorIndex === 'available' ? 'available' : 'unavailable';
  overview.model = typeof projection.model === 'string' ? projection.model.slice(0, 120) : null;
  overview.updatedAt = isoDate(projection.updatedAt);
  return overview;
}

/** Build a truthful, read-only projection of PM task metadata and recorded session summaries. */
export function buildDashboardSnapshot(root: string, filters: DashboardFilters = {}): DashboardSnapshot {
  const pmPath = join(root, '.pm');
  const missing: string[] = [];
  try {
    if (!lstatSync(pmPath).isDirectory()) missing.push('pm_directory.not_regular_directory');
  } catch { missing.push('pm_directory'); }
  const pmReadable = !missing.some((entry) => entry.startsWith('pm_directory'));
  const now = filters.now ?? new Date();
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid dashboard clock');
  const timeZone = validTimeZone(filters.timeZone);
  const granularity = filters.granularity ?? (filters.start === undefined && filters.end === undefined ? 'hour' : 'day');
  if (!granularities.includes(granularity)) throw new Error(`Invalid dashboard granularity: ${granularity}`);
  const range = rangeFor(filters, now, timeZone, granularity);
  const tasksDocument = pmReadable ? safeJson(join(root, '.pm', 'tasks.json'), 'tasks', missing, MAX_TASKS_BYTES) : null;
  const taskRecords = arrayAt(tasksDocument, 'tasks');
  if (!taskRecords) missing.push('tasks.records');
  const tasks = (taskRecords ?? []).slice(0, MAX_TASKS).map((entry) => taskFrom(entry, now.getTime())).filter((task): task is DashboardTask => task !== null);
  const taskDates: { createdAfter?: number; createdBefore?: number } = {};
  if (filters.createdAfter !== undefined) {
    const date = isoDate(filters.createdAfter);
    if (!date) throw new Error('createdAfter must be a valid ISO timestamp');
    taskDates.createdAfter = Date.parse(date);
  }
  if (filters.createdBefore !== undefined) {
    const date = isoDate(filters.createdBefore);
    if (!date) throw new Error('createdBefore must be a valid ISO timestamp');
    taskDates.createdBefore = Date.parse(date);
  }
  if (filters.staleAfterMs !== undefined && (!Number.isFinite(filters.staleAfterMs) || filters.staleAfterMs < 0)) throw new Error('staleAfterMs must be non-negative');
  if (filters.inactiveForMsMin !== undefined && (!Number.isFinite(filters.inactiveForMsMin) || filters.inactiveForMsMin < 0)) throw new Error('inactiveForMsMin must be non-negative');
  if (filters.inactiveForMsMax !== undefined && (!Number.isFinite(filters.inactiveForMsMax) || filters.inactiveForMsMax < 0)) throw new Error('inactiveForMsMax must be non-negative');
  if (filters.inactiveForMsMin !== undefined && filters.inactiveForMsMax !== undefined && filters.inactiveForMsMin > filters.inactiveForMsMax) throw new Error('inactiveForMsMin must not exceed inactiveForMsMax');
  const currentTasks = tasks.filter((task) => matches(task, filters, taskDates));
  const selected = currentTasks.sort((a, b) => (b.updatedAt ?? b.createdAt ?? '').localeCompare(a.updatedAt ?? a.createdAt ?? '') || a.id.localeCompare(b.id));
  const limit = filters.limit ?? 500;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TASKS) throw new Error(`Dashboard limit must be an integer between 1 and ${MAX_TASKS}`);
  const visibleTasks = selected.slice(0, limit);

  const sessionsDocument = pmReadable ? safeJson(join(root, '.pm', 'sessions.json'), 'sessions', missing, MAX_SESSIONS_BYTES) : null;
  const sessionRecords = arrayAt(sessionsDocument, 'sessions');
  if (!sessionRecords) missing.push('sessions.records');
  const roadmapDocument = pmReadable ? safeJson(join(root, '.pm', 'roadmap.json'), 'roadmap', missing, MAX_ROADMAP_BYTES) : null;
  const roadmapRecords = arrayAt(roadmapDocument, 'milestones');
  if (!roadmapRecords) missing.push('roadmap.records');
  const changelog = pmReadable ? safeText(join(root, '.pm', 'changelog.md'), 'changelog', missing, MAX_CHANGELOG_BYTES) : null;
  const limitations = ['完整状态迁移日志未采集：任务时间戳仅代表最近记录的时间，PM changelog 是会话摘要，不能据此还原每次状态变化。'];
  const tasksById = new Map(tasks.map((task) => [task.id, task]));
  const sessions: DashboardActivity[] = (sessionRecords ?? []).slice(-MAX_SESSIONS).flatMap((value, index) => {
    const session = record(value) as SessionRecord | null;
    const at = isoDate(session?.date);
    if (!session || !at) return [];
    const summary = text(session.summary, 2000);
    if (!summary) return [];
    const candidateStart = summary.indexOf('T-');
    let candidateEnd = candidateStart < 0 ? -1 : candidateStart;
    while (candidateEnd >= 0 && candidateEnd < summary.length) {
      const code = summary.charCodeAt(candidateEnd);
      if (!((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || code === 45)) break;
      candidateEnd += 1;
    }
    const mentioned = candidateStart >= 0 && candidateEnd > candidateStart ? summary.slice(candidateStart, candidateEnd) : null;
    const relatedTask = mentioned ? tasksById.get(mentioned) : undefined;
    return [{ id: text(session.id, 80) ?? `session-${index}`, kind: 'session' as const, at, taskId: relatedTask?.id ?? null,
      title: summary, actor: text(session.author, 120), files: listOfStrings(session.files, 1000) }];
  });

  const activity: DashboardActivity[] = [];
  const todayActivity: DashboardActivity[] = [];
  const today = localDayRange(now, timeZone);
  const matchingIds = new Set(selected.map((task) => task.id));
  for (const task of tasks) {
    const events: [DashboardEventKind, string | null][] = [
      ['created', task.createdAt], ['started', task.startedAt], ['completed', task.completedAt],
      ['updated', task.updatedAt && (!task.createdAt || Date.parse(task.updatedAt) > Date.parse(task.createdAt)) ? task.updatedAt : null],
    ];
    for (const [kind, at] of events) {
      if (!at) continue;
      const event: DashboardActivity = { id: `${task.id}:${kind}:${at}`, kind, at, taskId: task.id, title: task.title, actor: task.author, files: task.files };
      const time = Date.parse(at);
      if (matchingIds.has(task.id) && time >= range.start.getTime() && time < range.end.getTime()) activity.push(event);
      if (time >= today.start.getTime() && time < today.end.getTime()) todayActivity.push(event);
    }
  }
  for (const session of sessions) {
    const time = Date.parse(session.at);
    if ((!session.taskId || matchingIds.has(session.taskId)) && time >= range.start.getTime() && time < range.end.getTime()) activity.push(session);
    if (time >= today.start.getTime() && time < today.end.getTime()) todayActivity.push(session);
  }
  activity.sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
  todayActivity.sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));

  const buckets = new Map<string, DashboardTimeBucket>();
  const bucketFor = (at: string): DashboardTimeBucket => {
    const key = keyFor(new Date(at), granularity, timeZone);
    let bucket = buckets.get(key.key);
    if (!bucket) { bucket = emptyBucket(key.key, key.label); buckets.set(key.key, bucket); }
    return bucket;
  };
  for (const task of selected) {
    for (const [kind, at] of [['created', task.createdAt], ['started', task.startedAt], ['completed', task.completedAt], ['updated', task.updatedAt]] as const) {
      if (at && Date.parse(at) >= range.start.getTime() && Date.parse(at) < range.end.getTime()) bucketFor(at)[kind] += 1;
    }
  }
  for (const session of sessions) if (Date.parse(session.at) >= range.start.getTime() && Date.parse(session.at) < range.end.getTime()) bucketFor(session.at).sessions += 1;
  addEmptyBuckets(buckets, range, granularity, timeZone);
  const trend = [...buckets.values()].sort((a, b) => a.key.localeCompare(b.key));

  const statusCounts: DashboardSnapshot['statusCounts'] = { backlog: 0, todo: 0, in_progress: 0, blocked: 0, done: 0, cancelled: 0, unknown: 0 };
  const dimensions: DashboardSnapshot['dimensions'] = { types: {}, priorities: {}, milestones: {}, authors: {}, tags: {}, steps: { total: 0, done: 0, incomplete: 0 } };
  const fileMap = new Map<string, { tasks: number; active: number; completed: number }>();
  for (const task of selected) {
    statusCounts[task.status] += 1;
    incrementDimension(dimensions.types, task.type);
    incrementDimension(dimensions.priorities, task.priority);
    incrementDimension(dimensions.milestones, task.milestone);
    incrementDimension(dimensions.authors, task.author);
    if (task.tags.length) for (const tag of task.tags) incrementDimension(dimensions.tags, tag); else incrementDimension(dimensions.tags, null);
    for (const step of task.steps) { dimensions.steps.total += 1; if (step.done) dimensions.steps.done += 1; else dimensions.steps.incomplete += 1; }
    for (const file of task.files) {
      const hotspot = fileMap.get(file) ?? { tasks: 0, active: 0, completed: 0 };
      hotspot.tasks += 1;
      if (task.status === 'in_progress' || task.status === 'blocked') hotspot.active += 1;
      if (task.status === 'done') hotspot.completed += 1;
      fileMap.set(file, hotspot);
    }
  }
  const milestoneMap = new Map<string, { id: string; title: string; status: string | null; tasks: number; completed: number }>();
  for (const value of roadmapRecords ?? []) {
    const milestone = record(value) as RoadmapRecord | null;
    if (typeof milestone?.id !== 'string') continue;
    milestoneMap.set(milestone.id, { id: milestone.id, title: text(milestone.title) ?? milestone.id,
      status: text(milestone.status, 40), tasks: 0, completed: 0 });
  }
  for (const task of selected) {
    if (!task.milestone) continue;
    const milestone = milestoneMap.get(task.milestone) ?? { id: task.milestone, title: task.milestone, status: null, tasks: 0, completed: 0 };
    milestone.tasks += 1;
    if (task.status === 'done') milestone.completed += 1;
    milestoneMap.set(task.milestone, milestone);
  }
  const todayCounts = { createdToday: 0, startedToday: 0, completedToday: 0, updatedToday: 0, sessionsToday: 0 };
  for (const event of todayActivity) {
    if (event.kind === 'created') todayCounts.createdToday += 1;
    else if (event.kind === 'started') todayCounts.startedToday += 1;
    else if (event.kind === 'completed') todayCounts.completedToday += 1;
    else if (event.kind === 'updated') todayCounts.updatedToday += 1;
    else todayCounts.sessionsToday += 1;
  }
  if (taskRecords && taskRecords.length > MAX_TASKS) missing.push('tasks.records_truncated');
  if (taskRecords && tasks.length < Math.min(taskRecords.length, MAX_TASKS)) missing.push('tasks.invalid_records');
  const capabilities = buildCapabilityOverview(filters.capabilities);
  const knowledge = buildKnowledgeOverview(filters.knowledge);
  const sourceLabels: Record<string, string> = { pm_directory: 'PM 目录', tasks: '任务数据', sessions: '会话摘要', roadmap: '里程碑数据', changelog: 'PM changelog' };
  const sourceReasons: Record<string, string> = { records: '记录数组不可用', not_regular_file: '不是普通文件，已拒绝读取', not_regular_directory: '不是普通目录，已拒绝读取', too_large: '超过读取上限', records_truncated: '超过 5000 条读取上限，完整性检查仅覆盖已读取记录', invalid_records: '存在无效任务记录，已跳过' };
  const messages = [...new Set(missing)].map((entry) => {
    const [source = '', reason = ''] = entry.split('.');
    return `${sourceLabels[source] ?? source}：${sourceReasons[reason] ?? '文件不存在、不可读或格式无效'}（${entry}）`;
  });
  if (capabilities.unavailableReasons.length) {
    messages.push(`外接能力：${capabilities.unavailableReasons.join('；')}（看板不打开外部数据库、不读取用户密钥，投影缺失时不伪造计数）`);
  }
  if (knowledge.unavailableReasons.length) {
    messages.push(`业务知识库：${knowledge.unavailableReasons.join('；')}（知识投影缺失时状态明确标记不可用）`);
  }
  const issues: DashboardSnapshot['dataQuality']['issues'] = [];
  for (const [field, label] of [['created', '创建时间'], ['updated', '最近更新时间'], ['started_at', '开始时间（已开始任务）'], ['completed_at', '完成时间（已完成任务）'], ['type', '任务类型'], ['priority', '优先级'], ['assignee', '负责人']] as const) {
    const affected = tasks.filter((task) => task.unavailableFields.includes(field));
    if (!affected.length) continue;
    const taskIds = affected.slice(0, 20).map((task) => task.id);
    const omitted = affected.length - taskIds.length;
    issues.push({ field, label, count: affected.length, taskIds, omitted });
    missing.push(`task.${field}`);
    messages.push(`${label}缺失：${affected.length} / ${tasks.length} 个任务；${taskIds.join('、')}${omitted ? `，另 ${omitted} 个` : ''}。${field === 'assignee' ? '仅接受明确记录的 assignee，不从作者推断。' : '需依据原始记录核实补录，不使用默认值代填。'}`);
  }
  const generatedAt = now.toISOString();
  return {
    schema: 'ano.dashboard.v1', generatedAt, timeZone, granularity,
    range: { start: range.start.toISOString(), end: range.end.toISOString() },
    totals: { tasks: selected.length, matchingTasks: selected.length, truncated: selected.length > limit, ...todayCounts },
    statusCounts, tasks: visibleTasks, activity: activity.slice(0, 500), todayActivity: todayActivity.slice(0, 500), trend,
    temporalAccuracy: { taskActivity: 'latest-recorded-timestamps', sessionActivity: 'session-summaries', fullTransitionLog: false },
    milestones: [...milestoneMap.values()].sort((a, b) => a.id.localeCompare(b.id)),
    fileHotspots: [...fileMap].map(([file, value]) => ({ file, ...value })).sort((a, b) => b.tasks - a.tasks || a.file.localeCompare(b.file)).slice(0, 100),
    dimensions,
    dataMissing: pmReadable ? [...new Set(missing)] : [...new Set(missing)].filter((entry) => !entry.startsWith('capabilities.') && !entry.startsWith('knowledge.')),
    capabilities,
    knowledge,
    dataQuality: { scope: 'project', taskCount: tasks.length, issues, messages, limitations },
    sources: { tasks: taskRecords !== null, sessions: sessionRecords !== null, roadmap: roadmapRecords !== null, changelog: changelog !== null },
    appliedFilters: {
      granularity, timeZone,
      ...(filters.period === undefined ? {} : { period: filters.period }),
      ...(filters.status === undefined ? {} : { status: filters.status }),
      ...(filters.type === undefined ? {} : { type: filters.type }),
      ...(filters.priority === undefined ? {} : { priority: filters.priority }),
      ...(filters.milestone === undefined ? {} : { milestone: filters.milestone }),
      ...(filters.author === undefined ? {} : { author: filters.author }),
      ...(filters.tag === undefined ? {} : { tag: filters.tag }),
      ...(filters.file === undefined ? {} : { file: filters.file }),
      ...(filters.query === undefined ? {} : { query: filters.query }),
      ...(filters.stepDone === undefined ? {} : { stepDone: filters.stepDone }),
      ...(filters.verification === undefined ? {} : { verification: filters.verification }),
      ...(filters.createdAfter === undefined ? {} : { createdAfter: filters.createdAfter }),
      ...(filters.createdBefore === undefined ? {} : { createdBefore: filters.createdBefore }),
      ...(filters.inactiveForMsMin === undefined ? {} : { inactiveForMsMin: filters.inactiveForMsMin }),
      ...(filters.inactiveForMsMax === undefined ? {} : { inactiveForMsMax: filters.inactiveForMsMax }),
      ...(filters.stagnant === undefined ? {} : { stagnant: filters.stagnant }),
    },
  };
}
