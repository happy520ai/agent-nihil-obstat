import type { App } from '@modelcontextprotocol/ext-apps';
import type { DashboardSnapshot, DashboardTask } from './dashboard-data.ts';
import type { DashboardOperationSample } from './dashboard-observability.ts';

type ReadResourceResult = Awaited<ReturnType<App['readServerResource']>>;
interface DashboardOperationLog extends DashboardOperationSample {
  clientId: number;
  uri: string;
  hostDurationMs: number;
}
const operationLog: DashboardOperationLog[] = [];
let operationSequence = 0;
let serverOperationSequence = 0;
let serverRunId: string | undefined;
let serverOperations: Array<DashboardOperationSample & { runId: string }> = [];
let correlationTimer: ReturnType<typeof setTimeout> | undefined;
let correlating = false;
let monitorTimer: ReturnType<typeof setTimeout> | undefined;
let monitorInterval = 3000;
let monitorPaused = false;
let activeRequest: Promise<void> | undefined;

export function applyHostContext(context: { theme?: string; platform?: string }): void {
  if (context.theme === 'dark' || context.theme === 'light') document.documentElement.dataset.hostTheme = context.theme;
  if (context.platform) {
    hostDesktop = context.platform === 'desktop';
    setConnection(hostDesktop ? '实时操作监控已连接' : '当前平台仅支持只读快照');
  }
}

async function connectApp(): Promise<App> {
  const { App, PostMessageTransport } = await import('@modelcontextprotocol/ext-apps');
  const app = new App({ name: 'ANO Task Dashboard', version: '0.2.3' }, {});
  app.onhostcontextchanged = applyHostContext;
  await app.connect(new PostMessageTransport(window.parent, window.parent));
  const context = app.getHostContext();
  if (context?.platform && context.platform !== 'desktop') {
    hostDesktop = false;
    setConnection('当前平台仅支持只读快照；不承诺交互侧栏');
  }
  if (form && context?.timeZone && Intl.supportedValuesOf('timeZone').includes(context.timeZone)) {
    const zone = form.elements.namedItem('timeZone');
    if (zone instanceof HTMLSelectElement && Array.from(zone.options).some((option) => option.value === context.timeZone)) zone.value = context.timeZone;
  }
  return app;
}

let app: App | undefined;
export async function readDashboardResource(uri: string): Promise<ReadResourceResult> {
  app ??= await connectApp();
  return app.readServerResource({ uri });
}

const root = document.querySelector<HTMLElement>('[data-dashboard-mode="mcp-app"]');
const form = root?.querySelector<HTMLFormElement>('[data-dashboard-filters]');
const liveLabel = root?.querySelector<HTMLElement>('[data-live-label]');
let resourceUri = 'ano://dashboard/current';
let hostDesktop = true;
const refreshButton = root?.querySelector<HTMLButtonElement>('[data-dashboard-refresh]');
const monitorToggle = root?.querySelector<HTMLButtonElement>('[data-monitor-toggle]');
const monitorIntervalSelect = root?.querySelector<HTMLSelectElement>('[data-monitor-interval]');
const monitorExport = root?.querySelector<HTMLButtonElement>('[data-monitor-export]');

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: unknown, className?: string): HTMLElementTagNameMap[K] {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = String(text);
  if (className) item.className = className;
  return item;
}
function setConnection(text: string): void {
  if (liveLabel) liveLabel.textContent = text;
}
function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} 分钟`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时`;
  return `${Math.floor(minutes / 1440)} 天`;
}
function updateMetrics(snapshot: DashboardSnapshot): void {
  const values: Record<string, number> = {
    当前任务: Object.values(snapshot.statusCounts).reduce((sum, count) => sum + count, 0),
    匹配任务: snapshot.totals.matchingTasks,
    今日新建: snapshot.totals.createdToday,
    今日完成: snapshot.totals.completedToday,
    今日更新: snapshot.totals.updatedToday,
    今日会话: snapshot.totals.sessionsToday,
  };
  document.querySelectorAll<HTMLElement>('[data-metric]').forEach((node) => {
    const label = node.dataset.metric;
    const value = label ? values[label] : undefined;
    if (value !== undefined) node.textContent = value.toLocaleString('zh-CN');
  });
  const setText = (selector: string, value: string | number): void => {
    const node = document.querySelector<HTMLElement>(selector);
    if (node) node.textContent = String(value);
  };
  setText('[data-range]', `${snapshot.range.start} → ${snapshot.range.end}`);
  setText('[data-granularity]', snapshot.granularity);
  setText('[data-generated-at]', snapshot.generatedAt);
  setText('[data-task-count]', snapshot.totals.matchingTasks);
  setText('[data-task-visible]', snapshot.tasks.length);
  setText('[data-dim-types]', Object.keys(snapshot.dimensions.types).length);
  setText('[data-dim-priorities]', Object.keys(snapshot.dimensions.priorities).length);
  setText('[data-dim-milestones]', snapshot.milestones.length);
  setText('[data-dim-steps]', `${snapshot.dimensions.steps.done}/${snapshot.dimensions.steps.total}`);
}
function updateChart(snapshot: DashboardSnapshot): void {
  const chart = document.querySelector<HTMLElement>('[data-chart]');
  if (!chart) return;
  chart.replaceChildren();
  const totals = snapshot.trend.map((bucket) => bucket.created + bucket.started + bucket.completed + bucket.updated + bucket.sessions);
  const max = Math.max(1, ...totals);
  if (!snapshot.trend.length) {
    chart.append(element('p', '此范围没有已记录活动。', 'empty'));
    return;
  }
  snapshot.trend.forEach((bucket, index) => {
    const total = totals[index] ?? 0;
    const column = element('div', undefined, 'bar-column');
    column.setAttribute('aria-label', `${bucket.label}：${total} 项活动`);
    const bar = element('span', undefined, 'bar');
    bar.style.setProperty('--bar-height', `${Math.max(3, Math.round(total / max * 100))}%`);
    column.append(element('span', total, 'bar-value'), bar, element('span', bucket.label, 'bar-label'));
    chart.append(column);
  });
}
function updateStatus(snapshot: DashboardSnapshot): void {
  const host = document.querySelector<HTMLElement>('[data-status-rows]');
  if (!host) return;
  host.replaceChildren();
  const labels: Record<string, string> = { backlog: '待排期', todo: '待处理', in_progress: '进行中', blocked: '受阻', done: '已完成', cancelled: '已取消', unknown: '未知' };
  const total = Math.max(1, Object.values(snapshot.statusCounts).reduce((sum, count) => sum + count, 0));
  for (const [status, count] of Object.entries(snapshot.statusCounts)) {
    const row = element('div', undefined, 'status-row');
    const track = element('div', undefined, 'status-track');
    const fill = element('i');
    fill.style.setProperty('--fill', `${Math.round(count / total * 100)}%`);
    track.append(fill);
    row.append(element('span', labels[status] ?? status), track, element('b', count));
    host.append(row);
  }
  const statusTotal = document.querySelector<HTMLElement>('[data-status-total]');
  if (statusTotal) statusTotal.textContent = String(total);
}
function taskDetail(task: DashboardTask): HTMLDetailsElement {
  const details = element('details');
  details.append(element('summary', '完整维度'));
  const list = element('ul');
  const fields: Array<[string, string]> = [
    ['创建', task.createdAt ?? '未提供'], ['最近更新', task.updatedAt ?? '未提供'],
    ['开始', task.startedAt ?? (['backlog', 'todo'].includes(task.status) ? '尚未开始' : '未提供')],
    ['完成', task.completedAt ?? (['backlog', 'todo', 'in_progress', 'blocked'].includes(task.status) ? '尚未完成' : '未提供')],
    ...(task.assignee ? [['负责人', task.assignee] as [string, string]] : []),
    ['验证', task.verificationStatus],
    ['完成耗时', task.completionDurationMs === null ? '不可用' : duration(task.completionDurationMs)],
    ['未更新', task.inactiveForMs === null ? '不可用' : duration(task.inactiveForMs)],
    ['标签', task.tags.join('、') || '未提供'], ['声明文件', task.files.join('、') || '未提供'],
    ['步骤', task.steps.map((step) => `${step.done ? '完成' : '未完成'} — ${step.text}`).join('；') || '未提供'],
    ['详情', task.detail ?? '未提供'], ['验收标准', task.acceptance ?? '未提供'],
    ['完成记录', task.resultNote ?? '未提供'], ['断点', task.checkpointNote ?? '未提供'],
    ['下一步', task.checkpointNextStep ?? '未提供'], ['缺失字段', task.unavailableFields.join('、') || '无'],
  ];
  for (const [label, value] of fields) {
    const item = element('li');
    item.append(element('strong', `${label}：`), document.createTextNode(value));
    list.append(item);
  }
  details.append(list);
  return details;
}
function updateTasks(snapshot: DashboardSnapshot): void {
  const body = document.querySelector<HTMLTableSectionElement>('[data-task-rows]');
  if (!body) return;
  body.replaceChildren();
  const labels: Record<string, string> = { backlog: '待排期', todo: '待处理', in_progress: '进行中', blocked: '受阻', done: '已完成', cancelled: '已取消', unknown: '未知' };
  for (const task of snapshot.tasks) {
    const row = element('tr');
    const id = element('td', task.id, 'mono');
    const status = element('td');
    status.append(element('span', labels[task.status] ?? task.status, `status status-${task.status}`));
    const title = element('td');
    title.append(element('strong', task.title), element('small', task.files.slice(0, 2).join(' · ') || '文件维度未提供'), taskDetail(task));
    row.append(id, status, title, element('td', task.type ?? '未提供'), element('td', task.priority ?? '未提供'),
      element('td', task.milestone ?? '未提供'), element('td', task.author ?? '未提供'),
      element('td', task.inactiveForMs === null ? '—' : duration(task.inactiveForMs)));
    body.append(row);
  }
  if (snapshot.tasks.length === 0) {
    const row = element('tr');
    const cell = element('td', '没有符合筛选条件的任务', 'empty');
    cell.colSpan = 8;
    row.append(cell);
    body.append(row);
  }
}
function updateHotspots(snapshot: DashboardSnapshot): void {
  const body = document.querySelector<HTMLTableSectionElement>('[data-hotspot-rows]');
  if (!body) return;
  body.replaceChildren();
  for (const file of snapshot.fileHotspots.slice(0, 8)) {
    const row = element('tr');
    row.append(element('td', file.file, 'mono'), element('td', file.tasks), element('td', file.active), element('td', file.completed));
    body.append(row);
  }
  if (snapshot.fileHotspots.length === 0) {
    const row = element('tr');
    const cell = element('td', '尚无文件维度数据', 'empty');
    cell.colSpan = 4;
    row.append(cell);
    body.append(row);
  }
}
function updateActivity(snapshot: DashboardSnapshot): void {
  const list = document.querySelector<HTMLOListElement>('[data-activity]');
  if (!list) return;
  list.replaceChildren();
  for (const event of snapshot.todayActivity.slice(0, 12)) {
    const row = element('li');
    const time = element('time', new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', timeZone: snapshot.timeZone }).format(new Date(event.at)));
    time.dateTime = event.at;
    row.append(time, element('span', event.kind, `activity-kind kind-${event.kind}`), element('span', event.title));
    list.append(row);
  }
  if (snapshot.todayActivity.length === 0) list.append(element('li', '今天还没有已记录活动。', 'empty'));
}
function updateMissing(snapshot: DashboardSnapshot): void {
  const details = document.querySelector<HTMLDetailsElement>('[data-missing]');
  if (!details) return;
  const items = [...snapshot.dataQuality.messages, ...snapshot.dataQuality.limitations.map((message) => `能力限制：${message}`)];
  details.hidden = items.length === 0;
  const counter = details.querySelector<HTMLElement>('summary b');
  if (counter) counter.textContent = String(items.length);
  const list = details.querySelector('ul');
  if (list) list.replaceChildren(...items.map((value) => element('li', value)));
}
export function renderDashboardSnapshot(snapshot: DashboardSnapshot): void {
  updateMetrics(snapshot);
  updateChart(snapshot);
  updateStatus(snapshot);
  updateTasks(snapshot);
  updateHotspots(snapshot);
  updateActivity(snapshot);
  updateMissing(snapshot);
  setConnection(hostDesktop ? '实时操作监控已连接' : '当前平台仅支持只读快照');
}
export function queryFromForm(): string {
  if (!form) return 'ano://dashboard/current';
  const query = new URLSearchParams();
  for (const [key, raw] of new FormData(form).entries()) {
    const value = String(raw).trim();
    if (!value || key === 'period') continue;
    if (key === 'inactiveForMsMin') {
      const hours = Number(value);
      if (Number.isFinite(hours) && hours >= 0) query.set(key, String(Math.round(hours * 3_600_000)));
    } else if (key === 'createdAfter' || key === 'createdBefore') {
      const date = new Date(value);
      if (Number.isFinite(date.getTime())) query.set(key, date.toISOString());
    } else {
      query.set(key, value);
    }
  }
  const period = String(new FormData(form).get('period') ?? '').trim();
  if (period) query.set('period', period);
  return query.size === 0 ? 'ano://dashboard/current' : `ano://dashboard/snapshot?${query.toString()}`;
}
function defaultResourceUri(): string {
  const zone = form?.elements.namedItem('timeZone');
  const timeZone = zone instanceof HTMLSelectElement ? zone.value : '';
  return timeZone && timeZone !== 'UTC' ? `ano://dashboard/snapshot?timeZone=${encodeURIComponent(timeZone)}` : 'ano://dashboard/current';
}
export async function load(uri: string): Promise<void> {
  if (!uri.startsWith('ano://dashboard/')) throw new Error('Invalid dashboard resource');
  resourceUri = uri;
  setConnection('正在读取只读快照…');
  const startedAt = performance.now();
  const clientId = ++operationSequence;
  try {
    const result = await readDashboardResource(uri);
    const hostDurationMs = performance.now() - startedAt;
    const text = result.contents.find((content) => 'text' in content)?.text;
    if (!text) throw new Error('Dashboard resource is empty');
    const snapshot = JSON.parse(text) as DashboardSnapshot;
    renderDashboardSnapshot(snapshot);
    recordOperation({ id: 0, clientId, uri, operation: uri.includes('/snapshot') ? 'dashboard-snapshot' : 'dashboard-current', startedAt: new Date().toISOString(), durationMs: 0, bytes: new TextEncoder().encode(text).length, taskCount: snapshot.totals.matchingTasks, status: 'success', hostDurationMs });
    queueCorrelation();
    scheduleMonitor();
  } catch (error) {
    recordOperation({ id: 0, clientId, uri, operation: uri.includes('/snapshot') ? 'dashboard-snapshot' : 'dashboard-current', startedAt: new Date().toISOString(), durationMs: 0, bytes: 0, taskCount: null, status: 'error', error: error instanceof Error ? error.message : String(error), hostDurationMs: performance.now() - startedAt });
    setConnection('读取失败 · 已写入本次性能日志');
    queueCorrelation();
    scheduleMonitor();
    throw error;
  }
}
function recordOperation(entry: DashboardOperationLog): void {
  const same = operationLog.find((item) => item.clientId === entry.clientId);
  if (same) Object.assign(same, entry);
  else operationLog.unshift(entry);
  if (operationLog.length > 100) operationLog.length = 100;
  renderOperations();
}
function renderStorageHealth(health: { status: string; recordCount: number; storageBytes: number; skippedBadLines: number; writeFailures: number; readFailures: number } | 'unknown'): void {
  const node = root?.querySelector<HTMLElement>('[data-storage-health]');
  if (!node) return;
  if (health === 'unknown') {
    node.textContent = '持久化遥测状态：未知（健康资源不可用，不代表写入成功）';
    return;
  }
  node.textContent = `持久化遥测：${health.status === 'ok' ? '正常' : '降级'} · 恢复 ${health.recordCount} 条 · ${health.storageBytes} 字节 · 坏行 ${health.skippedBadLines} · 写失败 ${health.writeFailures} · 读失败 ${health.readFailures}`;
}
function renderOperations(): void {
  const body = root?.querySelector<HTMLTableSectionElement>('[data-operation-log]');
  const latest = operationLog[0];
  const average = operationLog.length ? operationLog.reduce((sum, entry) => sum + entry.hostDurationMs, 0) / operationLog.length : null;
  const set = (selector: string, value: string): void => {
    const node = root?.querySelector<HTMLElement>(selector);
    if (node) node.textContent = value;
  };
  set('[data-live-last]', latest ? `${latest.hostDurationMs.toFixed(1)} / ${latest.durationMs.toFixed(1)} ms` : '—');
  set('[data-live-average]', average === null ? '—' : `${average.toFixed(1)} ms`);
  set('[data-live-bytes]', latest ? latest.bytes.toLocaleString('zh-CN') : '—');
  set('[data-live-count]', String(operationLog.length));
  set('[data-monitor-status]', monitorPaused || monitorInterval === 0 ? `手动模式 · ${operationLog.length} 条` : `每 ${monitorInterval / 1000} 秒 · ${operationLog.length} 条`);
  if (!body) return;
  body.replaceChildren();
  if (!operationLog.length) {
    const row = element('tr');
    const cell = element('td', '尚无本次会话日志；打开或刷新页面后开始记录。', 'empty');
    cell.colSpan = 7;
    row.append(cell);
    body.append(row);
    return;
  }
  for (const entry of operationLog) {
    const row = element('tr');
    row.append(element('td', entry.startedAt), element('td', entry.operation), element('td', entry.hostDurationMs.toFixed(1)), element('td', entry.durationMs.toFixed(1)), element('td', entry.bytes), element('td', entry.taskCount ?? '—'), element('td', entry.status === 'success' ? '成功' : '失败'));
    body.append(row);
  }
}
export function scheduleMonitor(): void {
  if (monitorTimer) clearTimeout(monitorTimer);
  monitorTimer = undefined;
  if (monitorPaused || monitorInterval === 0 || !app) return;
  monitorTimer = setTimeout(() => { void monitorCycle(); }, monitorInterval);
}
export async function monitorCycle(): Promise<void> {
  if (activeRequest) return;
  activeRequest = load(resourceUri).catch(() => undefined);
  await activeRequest.finally(() => { activeRequest = undefined; });
  await correlateOperationLogs();
}
function queueCorrelation(): void {
  if (correlationTimer) clearTimeout(correlationTimer);
  correlationTimer = setTimeout(() => { void correlateOperationLogs().catch(() => undefined); }, 20);
}
export interface DashboardCorrelationCursor { runId: string | undefined; sequence: number }
/**
 * Correlation is scoped to the newest server run. A process restart reuses ids from
 * zero, so carrying the old sequence across runs would silently drop new records.
 */
export function correlateOperationCursor(
  operations: readonly (DashboardOperationSample & { runId: string })[],
  cursor: DashboardCorrelationCursor,
): { cursor: DashboardCorrelationCursor; unseen: Array<DashboardOperationSample & { runId: string }> } {
  const latestRunId = operations[0]?.runId;
  const runChanged = cursor.runId !== undefined && latestRunId !== undefined && cursor.runId !== latestRunId;
  const sequence = runChanged ? 0 : cursor.sequence;
  const currentRunRecords = latestRunId === undefined ? [...operations] : operations.filter((entry) => entry.runId === latestRunId);
  const unseen = currentRunRecords.filter((entry) => entry.id > sequence && entry.operation !== 'dashboard-operations').reverse();
  const nextSequence = unseen.length > 0 ? Math.max(sequence, ...unseen.map((entry) => entry.id)) : sequence;
  return { cursor: { runId: latestRunId ?? cursor.runId, sequence: nextSequence }, unseen };
}
export async function correlateOperationLogs(): Promise<void> {
  if (!app || correlating || activeRequest) return;
  correlating = true;
  try {
    const result = await readDashboardResource('ano://dashboard/operations?schema=v2&limit=100');
    const text = result.contents.find((content) => 'text' in content)?.text;
    if (!text) { renderStorageHealth('unknown'); return; }
    const payload = JSON.parse(text) as { health?: { status: string; recordCount: number; storageBytes: number; skippedBadLines: number; writeFailures: number; readFailures: number }; operations: Array<DashboardOperationSample & { runId: string }> };
    if (!payload.health) { renderStorageHealth('unknown'); return; }
    renderStorageHealth(payload.health);
    serverOperations = payload.operations;
    const pending = [...operationLog].reverse().filter((item) => item.id === 0);
    const correlated = correlateOperationCursor(serverOperations, { runId: serverRunId, sequence: serverOperationSequence });
    serverRunId = correlated.cursor.runId;
    serverOperationSequence = correlated.cursor.sequence;
    for (let index = 0; index < Math.min(pending.length, correlated.unseen.length); index++) {
      const client = pending[index];
      const server = correlated.unseen[index];
      if (client && server) Object.assign(client, { id: server.id, durationMs: server.durationMs, bytes: server.bytes, projectionDurationMs: server.projectionDurationMs });
    }
    renderOperations();
  } catch {
    renderStorageHealth('unknown');
  } finally {
    correlating = false;
  }
}
function exportOperationLog(): void {
  const payload = { schema: 'ano.dashboard-session-operations.v1', exportedAt: new Date().toISOString(), scope: 'dashboard-resource-and-host-bridge', operations: operationLog };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = `ano-dashboard-operations-${new Date().toISOString().replaceAll(':', '-')}.json`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(href), 0);
}
monitorToggle?.addEventListener('click', () => {
  monitorPaused = !monitorPaused;
  monitorToggle.textContent = monitorPaused ? '恢复自动刷新' : '暂停自动刷新';
  monitorToggle.setAttribute('aria-pressed', String(monitorPaused));
  renderOperations();
  scheduleMonitor();
});
monitorIntervalSelect?.addEventListener('change', () => {
  monitorInterval = Number(monitorIntervalSelect.value);
  if (monitorPaused && monitorInterval > 0) {
    monitorPaused = false;
    if (monitorToggle) {
      monitorToggle.textContent = '暂停自动刷新';
      monitorToggle.setAttribute('aria-pressed', 'false');
    }
  }
  renderOperations();
  scheduleMonitor();
});
monitorExport?.addEventListener('click', exportOperationLog);
void correlateOperationLogs().catch(() => undefined);
renderOperations();

form?.addEventListener('submit', (event) => {
  event.preventDefault();
  void load(queryFromForm()).catch(() => setConnection('筛选失败 · 保留当前快照'));
});
form?.addEventListener('reset', (event) => {
  event.preventDefault();
  form.reset();
  void load(defaultResourceUri()).catch(() => setConnection('刷新失败 · 保留当前快照'));
});
form?.addEventListener('change', (event) => {
  if ((event.target as HTMLInputElement).name === 'granularity') {
    const period = form.elements.namedItem('period');
    if (period instanceof HTMLInputElement) period.value = '';
  }
});
if (app) app.onhostcontextchanged = applyHostContext;
void load(defaultResourceUri()).catch(() => setConnection('资源桥接不可用 · 当前数据为初始快照')).finally(() => { void correlateOperationLogs(); scheduleMonitor(); });
