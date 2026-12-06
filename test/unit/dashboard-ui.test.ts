import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildDashboardSnapshot } from '../../src/surface/dashboard-data.ts';
import { DASHBOARD_CSP, escapeDashboardHtml, renderDashboard } from '../../src/surface/dashboard-ui.ts';

async function page(t: { after(callback: () => void | Promise<void>): void }, task: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ano-dashboard-ui-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.pm'), { recursive: true });
  const tasks = [{ id: 'T-42', title: 'Dashboard task', status: 'in_progress', type: 'feature', priority: 'P1', milestone: 'M24', author: 'Ada', tags: ['dashboard'], files: ['src/surface/dashboard-data.ts'], steps: [{ text: 'projection', done: true }], created: '2026-11-30T09:00:00.000Z', updated: '2026-11-30T10:00:00.000Z', started_at: '2026-11-30T09:30:00.000Z', completed_at: null, verification: '', result_note: '', ...task }];
  await writeFile(join(root, '.pm', 'tasks.json'), JSON.stringify({ seq: 1, tasks }));
  await writeFile(join(root, '.pm', 'sessions.json'), JSON.stringify({ seq: 0, sessions: [] }));
  await writeFile(join(root, '.pm', 'roadmap.json'), JSON.stringify({ seq: 1, milestones: [{ id: 'M24', title: 'Dashboard', status: 'active' }] }));
  await writeFile(join(root, '.pm', 'changelog.md'), '# test changelog\n');
  return renderDashboard(buildDashboardSnapshot(root, { now: new Date('2026-11-30T12:00:00Z'), timeZone: 'UTC' }));
}

test('dashboard renders a responsive Chinese single page with working time and task filters', async (t) => {
  const html = await page(t);
  assert.match(html, /<html lang="zh-CN"/u);
  assert.match(html, /任务观测台/u);
  assert.match(html, /name="granularity"/u);
  assert.match(html, /name="period"/u);
  assert.match(html, /name="timeZone"/u);
  assert.match(html, /name="verification"/u);
  assert.match(html, /name="stepDone"/u);
  assert.match(html, /name="createdAfter"/u);
  assert.match(html, /name="stagnant"/u);
  assert.match(html, /data-chart/u);
  assert.match(html, /data-task-rows/u);
  assert.match(html, /data-hotspot-rows/u);
  assert.match(html, /src="\/dashboard-client\.js"/u);
  assert.match(html, /data-last-event/u);
  assert.doesNotMatch(html, /setInterval\(/u);
  assert.doesNotMatch(html, /https?:\/\//u);
});

test('dashboard renders counted field gaps separately from collection limitations', async (t) => {
  const html = await page(t, { status: 'todo', started_at: null, priority: undefined });
  assert.match(html, /数据质量与能力限制 <b>3<\/b>/u);
  assert.match(html, /优先级缺失：1 \/ 1 个任务；T-42/u);
  assert.match(html, /负责人缺失：1 \/ 1 个任务；T-42/u);
  assert.match(html, /能力限制：完整状态迁移日志未采集/u);
  assert.match(html, /开始：尚未开始/u);
  assert.match(html, /完成：尚未完成/u);
  assert.doesNotMatch(html, /开始时间（已开始任务）缺失/u);
});

test('dashboard shows explicit assignees without inferring from record authors', async (t) => {
  const html = await page(t, { assignee: '<Owner>' });
  assert.match(html, /负责人：&lt;Owner&gt;/u);
  assert.doesNotMatch(html, /负责人缺失/u);
  assert.match(html, /数据质量与能力限制 <b>1<\/b>/u);
  assert.match(html, /数据来源可用/u);
});

test('dashboard escapes hostile PM strings and keeps page script-free under CSP', async (t) => {
  const html = await page(t, { title: '</script><img src=x onerror=alert(1)>' });
  assert.ok(html.includes('&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!html.includes('</script><img src=x onerror=alert(1)>'));
  assert.ok(html.includes('Content-Security-Policy') === false);
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('dashboard-snapshot'));
  assert.match(DASHBOARD_CSP, /script-src 'self'/u);
  assert.equal(escapeDashboardHtml(`&<>"'`), '&amp;&lt;&gt;&quot;&#39;');
  assert.match(DASHBOARD_CSP, /default-src 'none'/u);
  assert.match(DASHBOARD_CSP, /script-src 'self'/u);
  assert.match(DASHBOARD_CSP, /connect-src 'self'/u);
  assert.match(DASHBOARD_CSP, /frame-ancestors 'none'/u);
});
