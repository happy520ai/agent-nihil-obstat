import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { planWorkflowRound } from '../../scripts/orchestration/workflow-round.ts';
import { createAuthorization, computePolicyStateHash } from '../../src/connect/takeover-policy.ts';
import { saveAuthorization, savePolicy } from '../../src/connect/takeover-store.ts';

const STATE_FILES = ['.pm/orchestrator.json', '.pm/orchestration-state.json', '.pm/tasks.json'];

async function digest(root: string): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  for (const file of STATE_FILES) {
    try {
      entries.set(file, await readFile(join(root, file), 'utf8'));
    } catch {
      entries.set(file, '');
    }
  }
  return entries;
}

async function sandbox(t: { after(callback: () => void | Promise<void>): void }, options: {
  takeover?: 'enforced' | 'recovery';
  goal?: boolean;
  completed?: boolean;
  taskStatus?: 'todo' | 'done' | 'in_progress';
} = {}): Promise<{ root: string; planPath: string }> {
  const root = resolve(await mkdtemp(join(tmpdir(), 'ano-workflow-round-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.pm'), { recursive: true });
  const now = new Date().toISOString();
  const authorization = createAuthorization({
    root, projectId: 'workflow-project', projectKey: 'workflow-key',
    scope: ['tasks', 'memory', 'acceptance', 'dag'],
    grantedBy: 'Administrator', role: 'owner', statement: 'workflow draft authorization',
    grantedAt: now, sourceDigestAtGrant: null,
  });
  saveAuthorization(root, authorization);
  const state = options.takeover ?? 'enforced';
  const policy = {
    schema: 'ano.takeover-policy/1' as const, schemaVersion: 1 as const,
    root, projectId: 'workflow-project', projectKey: 'workflow-key', authorization,
    state, stateChangedAt: now, enforcedAt: state === 'enforced' ? now : null, recoveredAt: null,
    baselineDigest: 'b'.repeat(64), hostCapability: 'degraded' as const, stateHash: '', updatedAt: now,
  };
  policy.stateHash = computePolicyStateHash(policy);
  savePolicy(root, policy);
  await writeFile(join(root, '.pm', 'orchestrator.json'), JSON.stringify({
    schema_version: 1,
    goal: options.goal === false ? null : { objective: 'Deliver the workflow draft', acceptance: 'the round plan is produced without writing state', note: '', created: now, updated: now },
    settings: { enabled: true, max_concurrency: 4, max_rounds: 20, max_hours: 72, max_total_tokens: null },
    run: {
      active_run_id: null, active_run_kind: null, round_baseline: null, round_count: 1, settled_run_ids: [],
      completed_at: options.completed === true ? now : null, completed_note: '', tokens_used: 0,
      protocol: { tokens_unknown_rounds: 0, evidence_downgrades: 0 },
      stall_rounds: 0, consecutive_failures: 0, last_round_at: null, started_at: now,
      paused_reason: null, paused_at: null,
    },
    log: [], updated: now,
  }, null, 2));
  const taskStatus = options.taskStatus ?? 'todo';
  await writeFile(join(root, '.pm', 'tasks.json'), JSON.stringify({ seq: 1, tasks: [
    { id: 'T-1', title: 'First task', status: taskStatus, result_note: taskStatus === 'done' ? 'done' : '', verification: taskStatus === 'done' ? 'verified' : '' },
  ] }, null, 2));
  const planPath = join(root, 'plan.json');
  await writeFile(planPath, JSON.stringify({
    schema_version: 1, milestone: 'DEMO', description: 'workflow draft plan',
    tasks: { 'T-1': { depends_on: [] } },
  }, null, 2));
  return { root, planPath };
}

test('an activated project yields a scheduler plan without writing any state', async (t) => {
  const { root, planPath } = await sandbox(t);
  const before = await digest(root);
  const report = await planWorkflowRound({
    root, planPath, maxConcurrency: 4, hostCapability: 'full', hostDispatchAvailable: true,
  });
  assert.equal(report.schema, 'ano.dag-workflow-round/1');
  assert.equal(report.verdict, 'activate');
  assert.ok(report.decisionId);
  assert.equal(report.blockers.length, 0);
  assert.ok(report.actions.some(action => action.kind === 'dispatch' && action.task_id === 'T-1'));
  const after = await digest(root);
  for (const [file, content] of before) assert.equal(after.get(file), content, `${file} must stay byte-identical`);
});

test('a held decision produces no scheduler action and no state change', async (t) => {
  const { root, planPath } = await sandbox(t, { takeover: 'recovery' });
  const before = await digest(root);
  const report = await planWorkflowRound({
    root, planPath, maxConcurrency: 4, hostCapability: 'full', hostDispatchAvailable: true,
  });
  assert.equal(report.verdict, 'hold');
  assert.deepEqual(report.actions, []);
  assert.ok(report.blockers.some(blocker => blocker.code === 'takeover-not-enforced'));
  const after = await digest(root);
  for (const [file, content] of before) assert.equal(after.get(file), content, `${file} must stay byte-identical`);
});

test('a completed goal, a missing goal and an unverifiable host all keep the round closed', async (t) => {
  const completed = await sandbox(t, { completed: true });
  const completedReport = await planWorkflowRound({ root: completed.root, planPath: completed.planPath, maxConcurrency: 4, hostCapability: 'full', hostDispatchAvailable: true });
  assert.equal(completedReport.verdict, 'hold');
  assert.ok(completedReport.blockers.some(blocker => blocker.code === 'orchestrator-not-ready'));

  const goalLess = await sandbox(t, { goal: false });
  const goalReport = await planWorkflowRound({ root: goalLess.root, planPath: goalLess.planPath, maxConcurrency: 4, hostCapability: 'full', hostDispatchAvailable: true });
  assert.equal(goalReport.verdict, 'hold');
  assert.ok(goalReport.blockers.some(blocker => blocker.code === 'goal-missing'));

  const unverifiable = await sandbox(t);
  const hostReport = await planWorkflowRound({ root: unverifiable.root, planPath: unverifiable.planPath, maxConcurrency: 4, hostCapability: 'degraded', hostDispatchAvailable: false });
  assert.equal(hostReport.verdict, 'hold');
  assert.ok(hostReport.blockers.some(blocker => blocker.code === 'host-unavailable'));
});

test('a task that is not startable never produces a dispatch action', async (t) => {
  const { root, planPath } = await sandbox(t, { taskStatus: 'done' });
  const report = await planWorkflowRound({
    root, planPath, maxConcurrency: 4, hostCapability: 'full', hostDispatchAvailable: true,
  });
  assert.equal(report.verdict, 'hold');
  assert.ok(report.blockers.some(blocker => blocker.code === 'no-ready-task'));
  assert.deepEqual(report.actions, []);
});
