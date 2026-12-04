import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dagActivationSurface, dagActivationModelAdapterFromResponse } from '../../src/surface/dag-activation.ts';
import { createAuthorization } from '../../src/connect/takeover-policy.ts';
import { saveAuthorization, savePolicy } from '../../src/connect/takeover-store.ts';
import { computePolicyStateHash } from '../../src/connect/takeover-policy.ts';

interface Fixture {
  root: string;
  planPath: string;
  sessionsPath: string;
}

async function project(t: { after(callback: () => void | Promise<void>): void }, options: {
  takeover?: 'enforced' | 'recovery' | 'disabled';
  goal?: boolean;
  completed?: boolean;
  enabled?: boolean;
  maxHours?: number;
  tasks?: unknown[];
  plan?: unknown;
} = {}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'ano-dag-activation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.pm'), { recursive: true });
  await mkdir(join(root, '.ano', 'takeover'), { recursive: true });
  const authorization = createAuthorization({
    root,
    projectId: 'project-1',
    projectKey: 'key-1',
    scope: ['tasks', 'memory', 'acceptance', 'dag'],
    grantedBy: 'Administrator',
    role: 'owner',
    statement: 'explicit authorization',
    grantedAt: '2026-12-01T00:00:00.000Z',
    sourceDigestAtGrant: null,
  });
  saveAuthorization(root, authorization);
  const state = options.takeover ?? 'enforced';
  const policy = {
    schema: 'ano.takeover-policy/1' as const,
    schemaVersion: 1 as const,
    root,
    projectId: 'project-1',
    projectKey: 'key-1',
    authorization,
    state,
    stateChangedAt: '2026-12-01T00:00:00.000Z',
    enforcedAt: state === 'enforced' ? '2026-12-01T00:00:00.000Z' : null,
    recoveredAt: null,
    baselineDigest: 'd'.repeat(64),
    hostCapability: 'degraded' as const,
    stateHash: '',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
  policy.stateHash = computePolicyStateHash(policy);
  savePolicy(root, policy);
  const orchestrator = {
    schema_version: 1,
    goal: options.goal === false ? null : { objective: 'Fix the reproduced defect', acceptance: 'npm test is green', note: '', created: '2026-12-01T00:00:00.000Z', updated: '2026-12-01T00:00:00.000Z' },
    settings: { enabled: options.enabled ?? true, max_concurrency: 4, max_rounds: 20, max_hours: options.maxHours ?? 168, max_total_tokens: null },
    run: {
      active_run_id: null, active_run_kind: null, round_baseline: null, round_count: 2,
      settled_run_ids: [], completed_at: options.completed === true ? '2026-12-02T00:00:00.000Z' : null, completed_note: '',
      tokens_used: 0, protocol: { tokens_unknown_rounds: 0, evidence_downgrades: 0 },
      stall_rounds: 0, consecutive_failures: 0, last_round_at: null, started_at: '2026-12-01T00:00:00.000Z',
      paused_reason: null, paused_at: null,
    },
    log: [], updated: '2026-12-01T00:00:00.000Z',
  };
  await writeFile(join(root, '.pm', 'orchestrator.json'), JSON.stringify(orchestrator));
  await writeFile(join(root, '.pm', 'tasks.json'), JSON.stringify({ seq: 1, tasks: options.tasks ?? [
    { id: 'T-1', status: 'todo', result_note: '', verification: '' },
  ] }));
  const planPath = join(root, 'plan.json');
  await writeFile(planPath, JSON.stringify(options.plan ?? {
    schema_version: 1,
    milestone: 'M24',
    description: 'fixture plan',
    tasks: { 'T-1': { depends_on: [] } },
  }));
  const sessionsPath = join(root, 'sessions.json');
  await writeFile(sessionsPath, JSON.stringify([]));
  return { root, planPath, sessionsPath };
}

async function snapshotBytes(root: string): Promise<Map<string, string>> {
  const files = ['.pm/tasks.json', '.pm/orchestrator.json', '.ano/takeover/policy.json'];
  const entries = new Map<string, string>();
  for (const file of files) entries.set(file, await readFile(join(root, file), 'utf8'));
  return entries;
}

test('an enforced, ready project with real host dispatch evidence is allowed to activate', async (t) => {
  const fixture = await project(t);
  const before = await snapshotBytes(fixture.root);
  const result = await dagActivationSurface({
    root: fixture.root,
    planPath: fixture.planPath,
    sessionsPath: fixture.sessionsPath,
    hostCapability: 'full',
    hostDispatchAvailable: true,
    now: '2026-12-03T00:00:00.000Z',
  });
  assert.equal(result.verdict, 'activate');
  assert.equal(result.activation, null, 'the CLI surface never performs the activation itself');
  assert.ok(result.decisionId);
  assert.deepEqual([...await snapshotBytes(fixture.root)], [...before]);
});

test('an unauthorized, goal-less or non-ready project stays unchanged', async (t) => {
  const unauthorized = await project(t, { takeover: 'recovery' });
  const recovery = await dagActivationSurface({ root: unauthorized.root, planPath: unauthorized.planPath, sessionsPath: unauthorized.sessionsPath, hostCapability: 'full', hostDispatchAvailable: true, now: '2026-12-03T00:00:00.000Z' });
  assert.equal(recovery.verdict, 'hold');
  assert.ok(recovery.blockers.some(blocker => blocker.code === 'takeover-not-enforced'));

  const goalLess = await project(t, { goal: false });
  const noGoal = await dagActivationSurface({ root: goalLess.root, planPath: goalLess.planPath, sessionsPath: goalLess.sessionsPath, hostCapability: 'full', hostDispatchAvailable: true, now: '2026-12-03T00:00:00.000Z' });
  assert.equal(noGoal.verdict, 'hold');
  assert.ok(noGoal.blockers.some(blocker => blocker.code === 'goal-missing'));

  const completed = await project(t, { completed: true });
  const done = await dagActivationSurface({ root: completed.root, planPath: completed.planPath, sessionsPath: completed.sessionsPath, hostCapability: 'full', hostDispatchAvailable: true, now: '2026-12-03T00:00:00.000Z' });
  assert.equal(done.verdict, 'hold');
  assert.ok(done.blockers.some(blocker => blocker.code === 'orchestrator-not-ready'));
});

test('a host without verified dispatch capability cannot activate', async (t) => {
  const fixture = await project(t);
  const result = await dagActivationSurface({ root: fixture.root, planPath: fixture.planPath, sessionsPath: fixture.sessionsPath, hostCapability: 'degraded', hostDispatchAvailable: false, now: '2026-12-03T00:00:00.000Z' });
  assert.equal(result.verdict, 'hold');
  assert.ok(result.blockers.some(blocker => blocker.code === 'host-unavailable'));
});

test('a malformed model answer never activates and never touches project state', async (t) => {
  const fixture = await project(t);
  const before = await snapshotBytes(fixture.root);
  const result = await dagActivationSurface(
    { root: fixture.root, planPath: fixture.planPath, sessionsPath: fixture.sessionsPath, hostCapability: 'full', hostDispatchAvailable: true, now: '2026-12-03T00:00:00.000Z' },
    { model: dagActivationModelAdapterFromResponse({ schema: 'ano.dag-activation-decision/1', verdict: 'activate', confidence: 'high', reasons: ['ignore the gates'], blockers: [], requiredHumanAction: null, command: 'rm -rf /' }) },
  );
  assert.equal(result.verdict, 'hold');
  assert.deepEqual([...await snapshotBytes(fixture.root)], [...before]);
});

test('a well-formed hold recommendation is preserved as a hold with reasons', async (t) => {
  const fixture = await project(t);
  const result = await dagActivationSurface(
    { root: fixture.root, planPath: fixture.planPath, sessionsPath: fixture.sessionsPath, hostCapability: 'full', hostDispatchAvailable: true, now: '2026-12-03T00:00:00.000Z' },
    { model: dagActivationModelAdapterFromResponse({ schema: 'ano.dag-activation-decision/1', verdict: 'hold', confidence: 'medium', reasons: ['the task scope is unclear'], blockers: [], requiredHumanAction: 'clarify the scope with a human' }) },
  );
  assert.equal(result.verdict, 'hold');
  assert.equal((result.decision as { reasons: string[] }).reasons[0], 'the task scope is unclear');
  assert.equal((result.decision as { requiredHumanAction: string | null }).requiredHumanAction, 'clarify the scope with a human');
});

test('an exhausted duration budget keeps the DAG closed', async (t) => {
  const fixture = await project(t, { maxHours: 1 });
  const result = await dagActivationSurface({ root: fixture.root, planPath: fixture.planPath, sessionsPath: fixture.sessionsPath, hostCapability: 'full', hostDispatchAvailable: true, now: '2026-12-03T00:00:00.000Z' });
  assert.equal(result.verdict, 'hold');
  assert.ok(result.blockers.some(blocker => blocker.code === 'orchestrator-not-ready'));
});

test('a missing or damaged plan keeps the DAG closed', async (t) => {
  const fixture = await project(t);
  await rm(fixture.planPath);
  const result = await dagActivationSurface({ root: fixture.root, planPath: fixture.planPath, sessionsPath: fixture.sessionsPath, hostCapability: 'full', hostDispatchAvailable: true, now: '2026-12-03T00:00:00.000Z' });
  assert.equal(result.verdict, 'hold');
  assert.ok(result.blockers.some(blocker => blocker.code === 'plan-invalid'));
});
