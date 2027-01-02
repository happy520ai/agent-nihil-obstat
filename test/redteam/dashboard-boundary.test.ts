import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { onCleanup } from '../helpers/cleanup.ts';
import { buildDashboardSnapshot } from '../../src/surface/dashboard-data.ts';
import { parseDashboardFilters, startDashboardServer } from '../../src/surface/dashboard-server.ts';
import { renderDashboard } from '../../src/surface/dashboard-ui.ts';

async function fixture(t: { after(callback: () => void | Promise<void>): void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano-dashboard-redteam-'));
  onCleanup(t, () => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.pm'), { recursive: true });
  await writeFile(join(root, '.pm', 'tasks.json'), JSON.stringify({ seq: 1, tasks: [{
    id: 'T-SEC', title: '</script><script>alert(1)</script>', status: 'in_progress', priority: 'P0', type: 'feature', milestone: 'M24',
    author: 'untrusted-author', tags: ['<img src=x onerror=alert(1)>'], files: ['src/<svg onload=alert(1)>.ts'],
    steps: [{ text: '<iframe src=javascript:alert(1)>', done: false }], created: '2026-11-30T00:00:00.000Z', updated: '2026-11-30T00:00:00.000Z',
    started_at: '2026-11-30T00:00:00.000Z', completed_at: null, verification: '', result_note: '',
  }] }));
  await writeFile(join(root, '.pm', 'sessions.json'), JSON.stringify({ seq: 1, sessions: [{ id: 'S-1', date: '2026-11-30T00:00:00.000Z', summary: '</script><img src=x onerror=alert(1)> T-SEC', files: [] }] }));
  await writeFile(join(root, '.pm', 'roadmap.json'), JSON.stringify({ seq: 1, milestones: [] }));
  await writeFile(join(root, '.pm', 'changelog.md'), '# fixture\n');
  return root;
}

test('dashboard rejects malformed and oversized query values', () => {
  for (const query of ['status=admin', 'granularity=minute', 'stagnant=maybe', 'limit=999999999', 'file=' + 'x'.repeat(2000)]) {
    assert.throws(() => parseDashboardFilters(new URLSearchParams(query)));
  }
});

test('malicious PM fields remain inert, bounded display text and visibly unavailable', async (t) => {
  const root = await fixture(t);
  const snapshot = buildDashboardSnapshot(root, { now: new Date('2026-11-30T12:00:00Z') });
  const html = renderDashboard(snapshot);
  assert.ok(html.includes('&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('src="/dashboard-client.js"'));
  assert.ok(!html.includes('</script><img src=x onerror=alert(1)>'));
  assert.ok(html.includes('未提供'));
  assert.deepEqual(snapshot.dataMissing, ['task.assignee']);
  assert.equal(snapshot.dataQuality.limitations.length, 1);
  assert.equal((html.match(/完整状态迁移日志未采集/gu) ?? []).length, 1);
  assert.match(html, /负责人缺失：1 \/ 1 个任务；T-SEC/u);
  assert.match(html, /不从作者推断/u);
  assert.ok(!html.includes('per-transition task status history'));
});

test('dashboard refuses a symlinked PM tasks source rather than following it', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ano-dashboard-symlink-'));
  onCleanup(t, () => rm(root, { recursive: true, force: true }));
  const outside = await mkdtemp(join(tmpdir(), 'ano-dashboard-outside-'));
  onCleanup(t, () => rm(outside, { recursive: true, force: true }));
  await mkdir(join(root, '.pm'), { recursive: true });
  const outsideTasks = join(outside, 'tasks.json');
  await writeFile(outsideTasks, JSON.stringify({ seq: 1, tasks: [{ id: 'T-OUTSIDE', status: 'done' }] }));
  await symlink(outsideTasks, join(root, '.pm', 'tasks.json'));
  const snapshot = buildDashboardSnapshot(root, { now: new Date('2026-11-30T12:00:00Z') });
  assert.deepEqual(snapshot.tasks, []);
  assert.ok(snapshot.dataMissing.includes('tasks.not_regular_file'));
});

test('read-only dashboard GET requests leave all PM files byte-identical', async (t) => {
  const root = await fixture(t);
  const files = ['tasks.json', 'sessions.json', 'roadmap.json', 'changelog.md'];
  const before = new Map(await Promise.all(files.map(async (name) => [name, await readFile(join(root, '.pm', name))] as const)));
  const server = await startDashboardServer({ root, port: 0 });
  onCleanup(t, () => server.close());
  await fetch(server.url);
  await fetch(`${server.url}api/dashboard?status=in_progress&granularity=day&period=2026-11-30`);
  await fetch(`${server.url}events?status=done`).then((response) => response.body?.cancel());
  for (const name of files) assert.deepEqual(await readFile(join(root, '.pm', name)), before.get(name), `${name} must remain read-only`);
});
