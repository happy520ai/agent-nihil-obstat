import assert from 'node:assert/strict';
import test from 'node:test';

class FakeSelectElement { value = ''; options: Array<{ value: string }> = []; }
class FakeInputElement { name = ''; value = ''; }
class FakeFormData {
  constructor(_form: unknown) {}
  entries() { return [['status', 'done'], ['inactiveForMsMin', '2'], ['createdAfter', '2026-12-01'], ['period', '']][Symbol.iterator](); }
  get(name: string) { return name === 'period' ? '' : null; }
}
const nodeRegistry = new Map<string, FakeNode>();
let clientModule: typeof import('../../src/surface/dashboard-app-client.ts') | undefined;

class FakeNode {
  dataset: Record<string, string> = {};
  style = { height: '', setProperty() {} };
  getBoundingClientRect() { return { height: 0 }; }
  children: FakeNode[] = [];
  textContent = '';
  innerHTML = '';
  hidden = false;
  colSpan = 0;
  value = '';
  href = '';
  download = '';
  className = '';
  attributes = new Map<string, string>();
  handlers = new Map<string, (event: any) => void>();
  options: FakeNode[] = [];
  elements: { namedItem: (_name: string) => unknown } = { namedItem: (_name: string) => null };
  append(...nodes: FakeNode[]) { this.children.push(...nodes); }
  appendChild(node: FakeNode) { this.children.push(node); return node; }
  replaceChildren(...nodes: FakeNode[]) { this.children = [...nodes]; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  querySelector(selector: string) { const key = `root:${selector}`; const existing = nodeRegistry.get(key); if (existing) return existing; const node = new FakeNode(); nodeRegistry.set(key, node); return node; }
  addEventListener(name: string, handler: (event: any) => void) { this.handlers.set(name, handler); }
  click() {}
  reset() {}
}

function snapshotText(): string {
  const task = {
    id: 'T-1', title: 'Example task', detail: 'details', acceptance: 'accepted', resultNote: 'done', checkpointNote: null,
    checkpointNextStep: null, status: 'done', type: 'feature', priority: 'P1', milestone: 'M27', author: 'Tester',
    assignee: null, tags: ['smoke'], files: ['src/example.ts'], steps: [{ text: 'implement', done: true }],
    createdAt: '2026-12-05T00:00:00.000Z', updatedAt: '2026-12-05T00:00:00.000Z', startedAt: '2026-12-05T00:00:00.000Z',
    completedAt: '2026-12-05T00:00:00.000Z', checkpointAt: null, verificationPresent: true, verificationStatus: 'present',
    resultPresent: true, completionDurationMs: 1000, inactiveForMs: 0, stagnant: false, unavailableFields: [],
  };
  const event = { id: 'E-1', kind: 'completed', at: '2026-12-05T00:00:00.000Z', taskId: 'T-1', title: 'Example task', actor: 'Tester', files: ['src/example.ts'] };
  const bucket = { key: '2026-12-05', label: '2026-12-05', created: 0, started: 0, completed: 1, updated: 0, sessions: 0 };
  return JSON.stringify({
    schema: 'ano.dashboard.v1', generatedAt: '2026-12-05T00:00:00.000Z', timeZone: 'UTC', granularity: 'day',
    range: { start: '2026-12-05', end: '2026-12-05' },
    totals: { tasks: 1, matchingTasks: 1, truncated: false, createdToday: 0, startedToday: 0, completedToday: 1, updatedToday: 0, sessionsToday: 0 },
    statusCounts: { backlog: 0, todo: 0, in_progress: 0, blocked: 0, done: 1, cancelled: 0, unknown: 0 },
    tasks: [task], activity: [event], todayActivity: [event], trend: [bucket],
    temporalAccuracy: { taskActivity: 'latest-recorded-timestamps', sessionActivity: 'session-summaries', fullTransitionLog: false },
    milestones: [{ id: 'M27', title: 'Scheduler', status: 'active', tasks: 1, completed: 1 }],
    fileHotspots: [{ file: 'src/example.ts', tasks: 1, active: 0, completed: 1 }],
    dimensions: { types: { feature: 1 }, priorities: { P1: 1 }, milestones: { M27: 1 }, authors: { Tester: 1 }, tags: { smoke: 1 }, steps: { total: 1, done: 1, incomplete: 0 } },
    dataMissing: [], dataQuality: { scope: 'project', taskCount: 1, issues: [{ field: 'assignee', label: '负责人', count: 1, taskIds: ['T-1'], omitted: 0 }], messages: ['fixture gap'], limitations: ['snapshot only'] },
    sources: { tasks: true, sessions: true, roadmap: true, changelog: true },
    appliedFilters: { granularity: 'day', timeZone: 'UTC' },
  });
}

function installBrowserGlobals(): { requests: string[]; nodes: Map<string, FakeNode>; timers: Array<{ delay: number; run: () => void }>; zone: FakeSelectElement; restore: () => void } {
  const original = {
    document: globalThis.document, window: globalThis.window, HTMLSelectElement: globalThis.HTMLSelectElement,
    HTMLInputElement: globalThis.HTMLInputElement, FormData: globalThis.FormData, ResizeObserver: globalThis.ResizeObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout,
  };
  const listeners = new Set<(event: { source: unknown; data: unknown }) => void>();
  const requests: string[] = [];
  const timers: Array<{ delay: number; run: () => void }> = [];
  const nodes = new Map<string, FakeNode>();
  nodeRegistry.clear();
  const zone = new FakeSelectElement();
  zone.value = '';
  zone.options = [{ value: 'UTC' }];
  const appRoot = new FakeNode();
  const filters = new FakeNode();
  filters.elements = { namedItem: (name: string) => name === 'timeZone' ? zone : null };
  appRoot.querySelector = (selector: string) => {
    const key = `root:${selector}`;
    const node = nodeRegistry.get(key) ?? new FakeNode();
    nodeRegistry.set(key, node);
    return node;
  };
  nodes.set('[data-dashboard-mode="mcp-app"]', appRoot);
  nodes.set('[data-dashboard-filters]', filters);
  for (const metric of ['当前任务', '匹配任务', '今日新建', '今日完成', '今日更新', '今日会话']) {
    const node = new FakeNode();
    node.dataset.metric = metric;
    nodes.set(`metric:${metric}`, node);
  }
  nodeRegistry.set('root:[data-dashboard-mode="mcp-app"]', appRoot);
  nodeRegistry.set('root:[data-dashboard-filters]', filters);
  const parent = {
    postMessage(message: { id?: number; method?: string; params?: Record<string, unknown> }) {
      if (message.method) requests.push(message.method); else requests.push(JSON.stringify(message));
      if (message.method === 'resources/read' && message.id !== undefined) {
        const uri = String(message.params?.uri ?? 'ano://dashboard/current');
        const text = uri.startsWith('ano://dashboard/operations') ? JSON.stringify({
          schema: 'ano.dashboard-operations.v2', generatedAt: '2026-12-08T00:00:00.000Z',
          health: { status: 'ok', recordCount: 1, storageBytes: 200, skippedBadLines: 0, writeFailures: 0, readFailures: 0 }, operations: [],
        }) : snapshotText();
        queueMicrotask(() => listeners.forEach((listener) => listener({ source: parent, data: { jsonrpc: '2.0', id: message.id, result: { contents: [{ uri, text }] } } })));
      } else if (message.method === 'ui/initialize' && message.id !== undefined) {
        queueMicrotask(() => listeners.forEach((listener) => listener({ source: parent, data: { jsonrpc: '2.0', id: message.id, result: {
          protocolVersion: '2026-01-26', hostInfo: { name: 'test-host', version: '1' }, hostCapabilities: { serverResources: { listChanged: true } }, hostContext: { platform: 'web', timeZone: 'America/Los_Angeles' },
        } } })));
      }
    },
    addEventListener(_type: string, listener: (event: { source: unknown; data: unknown }) => void) { listeners.add(listener); },
    removeEventListener(_type: string, listener: (event: { source: unknown; data: unknown }) => void) { listeners.delete(listener); },
  };
  globalThis.HTMLSelectElement = FakeSelectElement as unknown as typeof HTMLSelectElement;
  globalThis.HTMLInputElement = FakeInputElement as unknown as typeof HTMLInputElement;
  globalThis.FormData = FakeFormData as unknown as typeof FormData;
  globalThis.requestAnimationFrame = (callback) => { callback(0); return 0; };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} } as unknown as typeof ResizeObserver;
  globalThis.document = {
    querySelector(selector: string) { const node = nodes.get(selector); if (node) return node; const created = new FakeNode(); nodes.set(selector, created); return created; },
    querySelectorAll(selector: string) { return selector === '[data-metric]' ? [...nodes.entries()].filter(([key]) => key.startsWith('metric:')).map(([, node]) => node) : []; }, documentElement: new FakeNode(), body: new FakeNode(), head: new FakeNode(), createElement: () => new FakeNode(), createTextNode: (text: string) => Object.assign(new FakeNode(), { textContent: text }),
  } as unknown as Document;
  globalThis.window = { parent, addEventListener: parent.addEventListener, removeEventListener: parent.removeEventListener } as unknown as Window & typeof globalThis;
  globalThis.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
    if ((delay ?? 0) >= 1000) {
      timers.push({ delay: delay ?? 0, run: () => { if (typeof callback === 'function') callback(...args); } });
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return original.setTimeout(callback, delay, ...args);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((timer: ReturnType<typeof setTimeout>) => { if ((timer as unknown as number) !== 0) original.clearTimeout(timer); }) as typeof clearTimeout;
  return { requests, nodes, timers, zone, restore() {
    globalThis.document = original.document; globalThis.window = original.window; globalThis.HTMLSelectElement = original.HTMLSelectElement;
    globalThis.HTMLInputElement = original.HTMLInputElement; globalThis.FormData = original.FormData;
    globalThis.ResizeObserver = original.ResizeObserver; globalThis.requestAnimationFrame = original.requestAnimationFrame;
    globalThis.setTimeout = original.setTimeout; globalThis.clearTimeout = original.clearTimeout;
  } };
}

test('MCP dashboard client reads and renders a host snapshot through the resource bridge', async () => {
  const browser = installBrowserGlobals();
  try {
    clientModule ??= await import('../../src/surface/dashboard-app-client.ts');
    const form = nodeRegistry.get('root:[data-dashboard-filters]')!;
    const zone = browser.zone;
    zone.options = [{ value: 'America/Los_Angeles' }];
    form.elements = { namedItem: (name: string) => name === 'timeZone' ? zone : null };
    clientModule.applyHostContext({ theme: 'dark', platform: 'web' });
    await clientModule.load('ano://dashboard/current');
    const resource = await clientModule.readDashboardResource('ano://dashboard/current');
    const snapshot = JSON.parse(resource.contents[0] && 'text' in resource.contents[0] ? resource.contents[0].text : snapshotText());
    clientModule.renderDashboardSnapshot(snapshot);
    assert.match(clientModule.queryFromForm(), /status=done/u);
    await clientModule.correlateOperationLogs();
    assert.match(nodeRegistry.get('root:[data-storage-health]')?.textContent ?? '', /持久化遥测：正常 · 恢复 1 条/u);
    await clientModule.monitorCycle();
    clientModule.scheduleMonitor();
    browser.timers.filter((timer) => timer.delay >= 3000).forEach((timer) => timer.run());
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal((globalThis.document as unknown as { documentElement: { dataset: Record<string, string> } }).documentElement.dataset.hostTheme, 'dark');
    assert.equal(nodeRegistry.get('root:[data-live-label]')?.textContent, '当前平台仅支持只读快照');
    assert.equal(zone.value, 'America/Los_Angeles');
    assert.equal(browser.nodes.get('[data-task-rows]')?.children.length, 1);
    assert.equal(browser.nodes.get('[data-activity]')?.children.length, 1);
    assert.equal(browser.nodes.get('[data-chart]')?.children.length, 1);
    assert.equal(browser.nodes.get('[data-status-rows]')?.children.length, 7);

    const filters = nodeRegistry.get('root:[data-dashboard-filters]')!;
    filters.elements = { namedItem: () => Object.assign(new FakeInputElement(), { value: '' }) };
    filters.handlers.get('change')?.({ target: { name: 'granularity' } });
    filters.handlers.get('submit')?.({ preventDefault() {} });
    filters.handlers.get('reset')?.({ preventDefault() {} });

    const monitorToggle = nodeRegistry.get('root:[data-monitor-toggle]')!;
    monitorToggle.handlers.get('click')?.({});
    const monitorInterval = nodeRegistry.get('root:[data-monitor-interval]')!;
    monitorInterval.value = '0';
    monitorInterval.handlers.get('change')?.({});
    nodeRegistry.get('root:[data-monitor-export]')!.handlers.get('click')?.({});
    const period = new FakeInputElement() as FakeInputElement & { value: string };
    period.value = '2026-12-05';
    nodeRegistry.get('root:[data-dashboard-filters]')!.elements = { namedItem: () => period };
    nodeRegistry.get('root:[data-dashboard-filters]')!.handlers.get('change')?.({ target: { name: 'granularity' } });
    assert.equal(period.value, '');
  } finally { browser.restore(); }
});

test('operation cursor resets when the server run changes and ignores empty reads', async () => {
  if (!clientModule) {
    const browser = installBrowserGlobals();
    try { clientModule = await import('../../src/surface/dashboard-app-client.ts'); }
    finally { browser.restore(); }
  }
  const sample = (id: number, runId: string) => ({
    id, runId, operation: 'dashboard-current' as const, startedAt: '2026-12-08T00:00:00.000Z',
    durationMs: 1, bytes: 10, taskCount: 1, status: 'success' as const,
  });
  const firstRun = clientModule!.correlateOperationCursor([sample(2, 'run-a'), sample(1, 'run-a')], { runId: undefined, sequence: 0 });
  assert.deepEqual(firstRun.unseen.map((entry) => entry.id), [1, 2]);
  assert.deepEqual(firstRun.cursor, { runId: 'run-a', sequence: 2 });

  const sameRun = clientModule!.correlateOperationCursor([sample(3, 'run-a'), sample(2, 'run-a')], firstRun.cursor);
  assert.deepEqual(sameRun.unseen.map((entry) => entry.id), [3]);
  assert.deepEqual(sameRun.cursor, { runId: 'run-a', sequence: 3 });

  // A new server process starts ids over at one; the previous sequence must not hide them.
  const restarted = clientModule!.correlateOperationCursor([sample(2, 'run-b'), sample(1, 'run-b')], sameRun.cursor);
  assert.deepEqual(restarted.unseen.map((entry) => entry.id), [1, 2]);
  assert.deepEqual(restarted.cursor, { runId: 'run-b', sequence: 2 });

  const empty = clientModule!.correlateOperationCursor([], restarted.cursor);
  assert.deepEqual(empty.unseen, []);
  assert.deepEqual(empty.cursor, restarted.cursor);
});
