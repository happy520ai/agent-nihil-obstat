import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildDashboardSnapshot } from '../../src/surface/dashboard-data.ts';

async function fixture(t: { after(callback: () => void | Promise<void>): void }, tasks: unknown[] = [], sessions: unknown[] = [], roadmap: unknown[] = []): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano-dashboard-data-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.pm'), { recursive: true });
  await writeFile(join(root, '.pm', 'tasks.json'), JSON.stringify({ seq: tasks.length, tasks }));
  await writeFile(join(root, '.pm', 'sessions.json'), JSON.stringify({ seq: sessions.length, sessions }));
  await writeFile(join(root, '.pm', 'roadmap.json'), JSON.stringify({ seq: roadmap.length, milestones: roadmap }));
  await writeFile(join(root, '.pm', 'changelog.md'), '# Session summaries\n');
  return root;
}

function task(overrides: Record<string, unknown> = {}) {
  return {
    id: 'T-1', title: 'Dashboard projection', detail: 'Fixture', type: 'feature', status: 'in_progress', priority: 'P1',
    milestone: 'M24', author: 'Ada', tags: ['dashboard'], files: ['src/surface/dashboard-data.ts'],
    steps: [{ text: 'Implement projection', done: true }, { text: 'Add tests', done: false }],
    created: '2026-11-30T08:00:00.000Z', updated: '2026-11-30T10:00:00.000Z', started_at: '2026-11-30T09:00:00.000Z',
    completed_at: null, checkpoint: { at: '2026-11-30T09:30:00.000Z' }, verification: '', result_note: '', ...overrides,
  };
}

test('dashboard projects current task dimensions, today activity and file hotspots separately', async (t) => {
  const root = await fixture(t, [
    task(),
    task({ id: 'T-2', title: 'Completed today', status: 'done', priority: 'P0', author: 'Lin',
      created: '2026-11-30T07:00:00.000Z', updated: '2026-11-30T11:00:00.000Z', started_at: '2026-11-30T08:00:00.000Z',
      completed_at: '2026-11-30T11:00:00.000Z', files: ['src/surface/dashboard-data.ts', 'test/unit/dashboard-data.test.ts'],
      verification: 'npm test', result_note: 'verified' }),
    task({ id: 'T-3', title: 'Historical backlog', status: 'todo', priority: undefined, author: undefined,
      created: '2026-10-29T12:00:00.000Z', updated: '2026-10-29T12:00:00.000Z', started_at: null, completed_at: null,
      type: undefined, milestone: undefined, tags: undefined, files: undefined, steps: undefined }),
  ], [{ id: 'S-1', date: '2026-11-30T11:30:00.000Z', author: 'Ada', summary: 'Updated T-1 and its data projection', files: ['src/surface/dashboard-data.ts'] }]);
  const snapshot = buildDashboardSnapshot(root, { now: new Date('2026-11-30T12:00:00.000Z'), timeZone: 'UTC' });
  assert.equal(snapshot.schema, 'ano.dashboard.v1');
  assert.equal(snapshot.granularity, 'hour');
  assert.equal(snapshot.range.start, '2026-11-30T00:00:00.000Z');
  assert.equal(snapshot.range.end, '2026-12-01T00:00:00.000Z');
  assert.deepEqual(snapshot.statusCounts, { backlog: 0, todo: 1, in_progress: 1, blocked: 0, done: 1, cancelled: 0, unknown: 0 });
  assert.equal(snapshot.totals.tasks, 3);
  assert.equal(snapshot.totals.matchingTasks, 3);
  assert.equal(snapshot.totals.truncated, false);
  assert.equal(snapshot.totals.createdToday, 2);
  assert.equal(snapshot.totals.startedToday, 2);
  assert.equal(snapshot.totals.completedToday, 1);
  assert.equal(snapshot.totals.sessionsToday, 1);
  assert.equal(snapshot.tasks.find((entry) => entry.id === 'T-1')?.inactiveForMs, 2 * 60 * 60 * 1000);
  assert.equal(snapshot.tasks.find((entry) => entry.id === 'T-2')?.completionDurationMs, 3 * 60 * 60 * 1000);
  assert.deepEqual(snapshot.dimensions.steps, { total: 4, done: 2, incomplete: 2 });
  assert.equal(snapshot.dimensions.priorities.unavailable, 1);
  assert.equal(snapshot.dimensions.authors.Ada, 1);
  assert.equal(snapshot.fileHotspots[0]?.file, 'src/surface/dashboard-data.ts');
  assert.equal(snapshot.fileHotspots[0]?.tasks, 2);
  assert.ok(snapshot.activity.some((event) => event.kind === 'session' && event.taskId === 'T-1'));
  assert.ok(snapshot.dataMissing.some((entry) => entry === 'task.assignee'));
  assert.ok(snapshot.dataMissing.some((entry) => entry === 'task.priority'));
  assert.ok(snapshot.dataQuality.issues.some((issue) => issue.field === 'assignee' && issue.count === 3 && issue.taskIds.includes('T-1')));
  assert.ok(snapshot.dataQuality.issues.some((issue) => issue.field === 'priority' && issue.count === 1 && issue.taskIds.includes('T-3')));
  assert.equal(snapshot.dataQuality.limitations.length, 1);
  assert.match(snapshot.dataQuality.limitations[0] ?? '', /完整状态迁移日志未采集/u);
  assert.ok(!snapshot.dataMissing.some((entry) => entry.includes('historical task lifecycle timestamps')));
  assert.ok(snapshot.tasks.find((entry) => entry.id === 'T-3')?.unavailableFields.includes('priority'));
  assert.ok(!snapshot.tasks.find((entry) => entry.id === 'T-3')?.unavailableFields.includes('started_at'));
  assert.equal(snapshot.tasks.find((entry) => entry.id === 'T-1')?.assignee, null);
});

test('dashboard checks lifecycle timestamps only when task status requires them', async (t) => {
  const statuses = ['backlog', 'todo', 'in_progress', 'blocked', 'done', 'cancelled', 'unknown'];
  const root = await fixture(t, statuses.map((status) => task({ id: `T-${status}`, status, assignee: 'Recorded owner', started_at: null, completed_at: null })));
  const snapshot = buildDashboardSnapshot(root, { now: new Date('2026-11-30T12:00:00Z') });
  assert.deepEqual(snapshot.dataQuality.issues.find((issue) => issue.field === 'started_at')?.taskIds, ['T-in_progress', 'T-blocked', 'T-done']);
  assert.deepEqual(snapshot.dataQuality.issues.find((issue) => issue.field === 'completed_at')?.taskIds, ['T-done']);
  assert.ok(!snapshot.dataMissing.includes('task.assignee'));
  assert.ok(snapshot.tasks.every((entry) => entry.assignee === 'Recorded owner'));
  assert.equal(snapshot.dataQuality.scope, 'project');
  assert.equal(snapshot.dataQuality.taskCount, statuses.length);
});

test('dashboard quality counts are project-wide, bounded and never write task data', async (t) => {
  const records = Array.from({ length: 25 }, (_, index) => task({ id: `T-${index + 1}`, priority: index === 0 ? undefined : 'P1' }));
  const root = await fixture(t, records);
  const path = join(root, '.pm', 'tasks.json');
  const before = await readFile(path);
  const snapshot = buildDashboardSnapshot(root, { query: 'T-25', limit: 1, now: new Date('2026-11-30T12:00:00Z') });
  assert.equal(snapshot.tasks.length, 1);
  assert.equal(snapshot.dataQuality.taskCount, 25);
  const owners = snapshot.dataQuality.issues.find((issue) => issue.field === 'assignee');
  assert.equal(owners?.count, 25);
  assert.equal(owners?.taskIds.length, 20);
  assert.equal(owners?.omitted, 5);
  assert.deepEqual(snapshot.dataQuality.issues.find((issue) => issue.field === 'priority')?.taskIds, ['T-1']);
  assert.match(snapshot.dataQuality.messages.join('\n'), /负责人缺失：25 \/ 25 个任务/u);
  assert.match(snapshot.dataQuality.messages.join('\n'), /另 5 个/u);
  assert.ok(!snapshot.dataMissing.some((entry) => entry.includes('transition')));
  assert.deepEqual(await readFile(path), before);
});

test('dashboard reports no field gaps for recorded owners or empty task collections', async (t) => {
  const root = await fixture(t, [task({ assignee: 'Explicit owner' })]);
  const snapshot = buildDashboardSnapshot(root, { now: new Date('2026-11-30T12:00:00Z') });
  assert.deepEqual(snapshot.dataQuality.issues, []);
  assert.deepEqual(snapshot.dataMissing, []);
  assert.ok(snapshot.dataQuality.messages.every((message) => message.includes('外接能力') || message.includes('业务知识库')));
  assert.equal(snapshot.tasks[0]?.assignee, 'Explicit owner');
  assert.equal(snapshot.tasks[0]?.author, 'Ada');
  const empty = buildDashboardSnapshot(await fixture(t), { now: new Date('2026-11-30T12:00:00Z') });
  assert.equal(empty.dataQuality.taskCount, 0);
  assert.deepEqual(empty.dataQuality.issues, []);
  assert.deepEqual(empty.dataMissing, []);
  assert.equal(empty.dataQuality.limitations.length, 1);
});

test('dashboard filters tasks without changing the current status snapshot source', async (t) => {
  const root = await fixture(t, [task(), task({ id: 'T-2', status: 'blocked', priority: 'P0', tags: ['security'], files: ['src/core/lock.ts'] })]);
  const snapshot = buildDashboardSnapshot(root, { status: 'blocked', tag: 'security', file: 'src/core/lock.ts', query: 'T-2', limit: 1, now: new Date('2026-11-30T12:00:00Z') });
  assert.deepEqual(snapshot.tasks.map((entry) => entry.id), ['T-2']);
  assert.deepEqual(snapshot.statusCounts, { backlog: 0, todo: 0, in_progress: 0, blocked: 1, done: 0, cancelled: 0, unknown: 0 });
  assert.equal(snapshot.totals.tasks, 1);
});

test('dashboard ISO week buckets retain the ISO week-year across New Year', async (t) => {
  const root = await fixture(t, [
    task({ id: 'T-2020', created: '2021-01-01T12:00:00.000Z', updated: '2021-01-01T12:00:00.000Z', started_at: null }),
    task({ id: 'T-2021', created: '2021-01-04T00:00:00.000Z', updated: '2021-01-04T00:00:00.000Z', started_at: null }),
  ]);
  const snapshot = buildDashboardSnapshot(root, { start: '2021-01-01T00:00:00.000Z', end: '2021-01-05T00:00:00.000Z', granularity: 'iso-week', now: new Date('2021-01-05T00:00:00.000Z') });
  assert.deepEqual(snapshot.trend.map((bucket) => bucket.key), ['2020-W53', '2021-W01']);
  assert.equal(snapshot.trend[0]?.created, 1);
  assert.equal(snapshot.trend[1]?.created, 1);
});

test('dashboard range selection supports full year, month, ISO week, day, and hour periods', async (t) => {
  const root = await fixture(t, []);
  const now = new Date('2026-11-30T15:30:00.000Z');
  const year = buildDashboardSnapshot(root, { granularity: 'year', now });
  const month = buildDashboardSnapshot(root, { granularity: 'month', now });
  const week = buildDashboardSnapshot(root, { granularity: 'iso-week', now });
  const day = buildDashboardSnapshot(root, { granularity: 'day', now });
  const hour = buildDashboardSnapshot(root, { granularity: 'hour', now });
  assert.equal(year.range.start, '2026-01-01T00:00:00.000Z');
  assert.equal(year.range.end, '2027-01-01T00:00:00.000Z');
  assert.equal(month.range.start, '2026-11-01T00:00:00.000Z');
  assert.equal(month.range.end, '2026-12-01T00:00:00.000Z');
  assert.equal(week.trend.length, 1);
  assert.equal(day.trend.length, 1);
  assert.equal(hour.trend.length, 24);
  assert.equal(buildDashboardSnapshot(root, { granularity: 'day', period: '2026-11-22', now }).range.start, '2026-11-22T00:00:00.000Z');
  assert.equal(buildDashboardSnapshot(root, { granularity: 'hour', period: '2026-11-30T14', now }).range.start, '2026-11-30T14:00:00.000Z');
});

test('dashboard default day range follows timezone DST boundaries', async (t) => {
  const root = await fixture(t, []);
  const snapshot = buildDashboardSnapshot(root, { now: new Date('2024-03-10T12:00:00.000Z'), timeZone: 'America/Los_Angeles' });
  assert.equal(snapshot.range.start, '2024-03-10T08:00:00.000Z');
  assert.equal(snapshot.range.end, '2024-03-11T07:00:00.000Z');
  assert.equal(Date.parse(snapshot.range.end) - Date.parse(snapshot.range.start), 23 * 60 * 60 * 1000);
});

test('dashboard rejects invalid time ranges, time zones and limits', async (t) => {
  const root = await fixture(t, []);
  assert.throws(() => buildDashboardSnapshot(root, { start: 'bad-date' }), /valid ISO timestamps/u);
  assert.throws(() => buildDashboardSnapshot(root, { timeZone: 'Mars/Olympus' }), /Invalid dashboard time zone/u);
  assert.throws(() => buildDashboardSnapshot(root, { limit: 0 }), /limit must be an integer/u);
  assert.throws(() => buildDashboardSnapshot(root, { start: '2026-11-30T00:00:00Z', end: '2026-11-30T00:00:00Z' }), /end must be after/u);
});

test('dashboard reports missing or malformed PM sources without fabricating data', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ano-dashboard-missing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.pm'), { recursive: true });
  await writeFile(join(root, '.pm', 'tasks.json'), '{broken');
  const snapshot = buildDashboardSnapshot(root, { now: new Date('2026-11-30T12:00:00Z') });
  assert.equal(snapshot.tasks.length, 0);
  assert.equal(snapshot.totals.createdToday, 0);
  assert.ok(snapshot.dataMissing.includes('tasks'));
  assert.ok(snapshot.dataMissing.includes('tasks.records'));
  assert.ok(snapshot.dataMissing.includes('sessions'));
  assert.ok(snapshot.dataMissing.includes('roadmap'));
  assert.equal(snapshot.sources.tasks, false);
  assert.equal(snapshot.sources.sessions, false);
  assert.equal(snapshot.sources.roadmap, false);
  assert.equal(snapshot.sources.changelog, false);
});

test('dashboard supports verification, step, created-time and inactivity filters', async (t) => {
  const root = await fixture(t, [
    task({ id: 'T-1', verification: 'accepted', created: '2026-11-20T00:00:00Z', updated: '2026-11-20T00:00:00Z', steps: [{ text: 'done', done: true }] }),
    task({ id: 'T-2', verification: '', created: '2026-11-30T10:00:00Z', updated: '2026-11-30T11:00:00Z', steps: [{ text: 'pending', done: false }] }),
    task({ id: 'T-3', verification: undefined, created: '2026-11-25T00:00:00Z', updated: '2026-11-25T00:00:00Z', steps: [{ text: 'done', done: true }] }),
  ]);
  const options = { now: new Date('2026-11-30T12:00:00Z') };
  assert.deepEqual(buildDashboardSnapshot(root, { ...options, verification: 'present' }).tasks.map((entry) => entry.id), ['T-1']);
  assert.deepEqual(buildDashboardSnapshot(root, { ...options, verification: 'missing', stepDone: false }).tasks.map((entry) => entry.id), ['T-2']);
  assert.deepEqual(buildDashboardSnapshot(root, { ...options, verification: 'unavailable' }).tasks.map((entry) => entry.id), ['T-3']);
  assert.deepEqual(buildDashboardSnapshot(root, { ...options, createdAfter: '2026-11-30T00:00:00Z', inactiveForMsMin: 60_000 }).tasks.map((entry) => entry.id), ['T-2']);
  assert.equal(buildDashboardSnapshot(root, { ...options, stagnant: true }).tasks[0]?.id, 'T-1');
});

test('dashboard daily and hourly buckets use local day boundaries and distinguish repeated DST hours', async (t) => {
  const root = await fixture(t, [
    task({ id: 'T-before', created: '2024-11-03T07:30:00Z', updated: '2024-11-03T07:30:00Z' }),
    task({ id: 'T-dst-repeated-hour', created: '2024-11-03T09:30:00Z', updated: '2024-11-03T09:30:00Z' }),
    task({ id: 'T-after', created: '2024-11-03T08:30:00Z', updated: '2024-11-03T08:30:00Z' }),
  ]);
  const snapshot = buildDashboardSnapshot(root, {
    start: '2024-11-03T07:00:00Z', end: '2024-11-03T10:00:00Z', granularity: 'hour',
    timeZone: 'America/Los_Angeles', now: new Date('2024-11-03T10:00:00Z'),
  });
  assert.deepEqual(snapshot.trend.map((bucket) => bucket.key), ['2024-11-03T00-07:00', '2024-11-03T01-07:00', '2024-11-03T01-08:00']);
  assert.deepEqual(snapshot.trend.map((bucket) => bucket.created), [1, 1, 1]);
  assert.deepEqual(snapshot.todayActivity.filter((event) => event.kind === 'created').map((event) => event.taskId), ['T-dst-repeated-hour', 'T-after', 'T-before']);
});

test('dashboard caps source sizes and bounds hostile output text', async (t) => {
  const root = await fixture(t, [task({ title: '<script>alert(1)</script>', steps: [{ text: 'x'.repeat(5000), done: false }] })], [
    { id: 'S-1', date: '2026-11-30T11:00:00Z', summary: `<img src=x onerror=alert(1)> ${'x'.repeat(2010)} T-1` },
  ]);
  const snapshot = buildDashboardSnapshot(root, { now: new Date('2026-11-30T12:00:00Z') });
  assert.equal(snapshot.tasks[0]?.title, '<script>alert(1)</script>');
  assert.equal(snapshot.tasks[0]?.steps[0]?.text.length, 500);
  assert.equal(snapshot.todayActivity.find((event) => event.kind === 'session')?.title.length, 2000);
  assert.equal(JSON.stringify(snapshot).includes('undefined'), false);
});

test('dashboard capability and knowledge overviews are read-only projections that default to unavailable', async (t) => {
  const root = await fixture(t, []);
  const empty = buildDashboardSnapshot(root, { now: new Date('2026-11-30T12:00:00Z') });
  assert.deepEqual(empty.capabilities.counts, { knowledge: 0, mcp: 0, skills: 0, tools: 0, plugins: 0 });
  assert.equal(empty.capabilities.available, false);
  assert.ok(Object.values(empty.capabilities.health).every((health) => health === 'unavailable'));
  assert.deepEqual(empty.capabilities.unavailableReasons, ['外接能力：未注入只读能力投影，所有域均不可用']);
  assert.equal(empty.knowledge.status, 'unavailable');
  assert.equal(empty.knowledge.sources, null);
  assert.equal(empty.knowledge.chunks, null);
  assert.equal(empty.knowledge.vectorIndex, 'unavailable');
  assert.ok(empty.dataQuality.messages.some((message) => message.includes('外接能力：未注入只读能力投影')));
  assert.ok(empty.dataQuality.messages.some((message) => message.includes('业务知识库：未注入只读知识投影')));
  assert.ok(!empty.dataMissing.includes('capabilities.unavailable'));
  assert.ok(!empty.dataMissing.includes('knowledge.unavailable'));
  const injected = buildDashboardSnapshot(root, {
    now: new Date('2026-11-30T12:00:00Z'),
    capabilities: { counts: { knowledge: 12, mcp: 3, skills: 5, tools: 8, plugins: 2 }, health: { knowledge: 'available', mcp: 'available', skills: 'available', tools: 'available', plugins: 'available' }, source: 'in-memory-index', generatedAt: '2026-11-30T11:00:00.000Z' },
    knowledge: { status: 'available', sources: 12, chunks: 340, vectorIndex: 'available', model: 'bge-m3', updatedAt: '2026-11-30T11:00:00.000Z' },
  });
  assert.equal(injected.capabilities.available, true);
  assert.equal(injected.capabilities.counts.knowledge, 12);
  assert.equal(injected.capabilities.counts.plugins, 2);
  assert.equal(injected.capabilities.source, 'in-memory-index');
  assert.equal(injected.capabilities.generatedAt, '2026-11-30T11:00:00.000Z');
  assert.deepEqual(injected.capabilities.unavailableReasons, []);
  assert.equal(injected.knowledge.status, 'available');
  assert.equal(injected.knowledge.sources, 12);
  assert.equal(injected.knowledge.chunks, 340);
  assert.equal(injected.knowledge.vectorIndex, 'available');
  assert.equal(injected.knowledge.model, 'bge-m3');
  assert.ok(!injected.dataMissing.includes('capabilities.unavailable'));
  assert.ok(!injected.dataMissing.includes('knowledge.unavailable'));
});

test('dashboard rejects invalid injected capability counts without fabricating values', async (t) => {
  const root = await fixture(t, []);
  const snapshot = buildDashboardSnapshot(root, {
    now: new Date('2026-11-30T12:00:00Z'),
    capabilities: { counts: { knowledge: -1, mcp: Number.NaN, skills: 2.5, tools: 7 }, health: { tools: 'available' } },
    knowledge: { status: 'available', sources: 1.5, chunks: -3, vectorIndex: 'available', model: 'bge-m3' },
  });
  assert.equal(snapshot.capabilities.available, true);
  assert.deepEqual(snapshot.capabilities.counts, { knowledge: 0, mcp: 0, skills: 0, tools: 7, plugins: 0 });
  assert.equal(snapshot.capabilities.health.knowledge, 'unavailable');
  assert.equal(snapshot.capabilities.health.mcp, 'unavailable');
  assert.equal(snapshot.capabilities.health.skills, 'unavailable');
  assert.equal(snapshot.capabilities.health.plugins, 'unavailable');
  assert.equal(snapshot.capabilities.health.tools, 'available');
  assert.equal(snapshot.capabilities.unavailableReasons.length, 4);
  assert.equal(snapshot.knowledge.sources, null);
  assert.equal(snapshot.knowledge.chunks, null);
  assert.ok(snapshot.dataQuality.messages.some((message) => message.includes('外接能力')));
  assert.ok(snapshot.dataQuality.messages.some((message) => message.includes('业务知识库')));
});
