import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  dagActivationBlockers,
  evaluateDagActivationInput,
  parseDagActivationInput,
} from '../../src/orchestration/dag-activation.ts';
import {
  collectDagActivationInput,
  dagActivationPlanDigest,
} from '../../src/orchestration/pm-adapter.ts';
import { createAuthorization, computePolicyStateHash } from '../../src/connect/takeover-policy.ts';
import { saveAuthorization, savePolicy } from '../../src/connect/takeover-store.ts';

const AUTHORIZATION = 'a'.repeat(64);

/** A minimal valid activation input; overrides drive the invalid cases. */
function validInput(): Record<string, unknown> {
  return {
    root: 'F:/project',
    projectId: 'project-1',
    goal: { objective: 'Fix the reproduced defect', acceptance: 'npm test is green' },
    orchestratorStatus: 'ready',
    orchestratorReason: 'A round may start',
    takeover: { state: 'enforced', authorizationId: AUTHORIZATION, scopes: ['tasks', 'memory', 'acceptance', 'dag'] },
    sourceSha256: 'b'.repeat(64),
    planSha256: 'c'.repeat(64),
    plan: { milestone: 'M28', tasks: [{ id: 'T-1', status: 'todo', dependencies: [], blockers: [] }] },
    sessions: [],
    hostCapability: 'full',
    hostDispatchAvailable: true,
    budgets: { maxConcurrency: 4, finiteCostBudget: true, remainingRounds: 12, remainingHours: 40 },
  };
}

test('parseDagActivationInput accepts a complete input and rejects an incomplete one', () => {
  const parsed = parseDagActivationInput(validInput());
  assert.equal(parsed.root, 'F:/project');
  assert.equal(parsed.takeover.scopes.includes('dag'), true);

  assert.throws(
    () => parseDagActivationInput({ ...validInput(), root: '' }),
    (error: unknown) => error instanceof Error,
  );
  assert.throws(() => parseDagActivationInput(null), Error);
});

test('an unparsable activation input is reported as an input blocker, not a crash', () => {
  const checked = evaluateDagActivationInput({ ...validInput(), takeover: { state: 'enforced' } });
  assert.equal(checked.input, null);
  assert.equal(checked.blockers.length, 1);
  assert.equal(checked.blockers[0]?.code, 'input-invalid');
  assert.match(checked.blockers[0]?.detail ?? '', /takeover/u);
});

test('duplicate host session observations are refused before any activation', () => {
  const checked = evaluateDagActivationInput({
    ...validInput(),
    sessions: [
      { session_id: 'sess_dup', state: 'idle' },
      { session_id: 'sess_dup', state: 'idle' },
    ],
  });
  assert.ok(checked.input);
  assert.ok(checked.blockers.some(blocker => blocker.code === 'plan-invalid' && /duplicate host session observations/ui.test(blocker.detail)));
});

test('the exported blocker factories carry their documented codes', () => {
  assert.deepEqual(dagActivationBlockers.root('root moved'), { code: 'root-mismatch', detail: 'root moved' });
  assert.deepEqual(dagActivationBlockers.takeover('not enforced'), { code: 'takeover-not-enforced', detail: 'not enforced' });
  assert.deepEqual(dagActivationBlockers.plan('plan changed'), { code: 'plan-changed', detail: 'plan changed' });
  assert.deepEqual(dagActivationBlockers.host('no dispatch'), { code: 'host-unavailable', detail: 'no dispatch' });
});

interface Fixture {
  root: string;
  planPath: string;
}

async function project(t: { after(callback: () => void | Promise<void>): void }, options: {
  policy?: boolean;
  plan?: boolean;
  sessions?: unknown[];
} = {}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'ano-m28-collect-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const planPath = join(root, 'plan.json');
  if (options.policy !== false) {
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
    const policy = {
      schema: 'ano.takeover-policy/1' as const,
      schemaVersion: 1 as const,
      root,
      projectId: 'project-1',
      projectKey: 'key-1',
      authorization,
      state: 'enforced' as const,
      stateChangedAt: '2026-12-01T00:00:00.000Z',
      enforcedAt: '2026-12-01T00:00:00.000Z',
      recoveredAt: null,
      baselineDigest: 'd'.repeat(64),
      hostCapability: 'full' as const,
      stateHash: '',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    policy.stateHash = computePolicyStateHash(policy);
    savePolicy(root, policy);
  }
  await mkdir(join(root, '.pm'), { recursive: true });
  await writeFile(join(root, '.pm', 'orchestrator.json'), JSON.stringify({
    schema_version: 1,
    goal: { objective: 'Fix the reproduced defect', acceptance: 'npm test is green', note: '', created: '2026-12-01T00:00:00.000Z', updated: '2026-12-01T00:00:00.000Z' },
    settings: { enabled: true, max_concurrency: 4, max_rounds: 20, max_hours: 168, max_total_tokens: null },
    run: {
      active_run_id: null, active_run_kind: null, round_baseline: null, round_count: 2,
      settled_run_ids: [], completed_at: null, completed_note: '',
      tokens_used: 0, protocol: { tokens_unknown_rounds: 0, evidence_downgrades: 0 },
      stall_rounds: 0, consecutive_failures: 0, last_round_at: null, started_at: '2026-12-01T00:00:00.000Z',
      paused_reason: null, paused_at: null,
    },
    log: [], updated: '2026-12-01T00:00:00.000Z',
  }));
  await writeFile(join(root, '.pm', 'tasks.json'), JSON.stringify({
    seq: 1,
    tasks: [
      { id: 'T-1', status: 'done', result_note: 'covered', verification: 'npm test green' },
      { id: 'T-2', status: 'todo', result_note: '', verification: '' },
      { id: 'T-3', status: 'todo', result_note: '', verification: '' },
      { id: 'T-4', status: 'todo', result_note: '', verification: '' },
    ],
  }));
  const plan = options.plan === false ? null : {
    schema_version: 1,
    milestone: 'M28',
    description: 'fixture plan',
    tasks: {
      'T-1': { depends_on: [] },
      'T-2': { depends_on: ['T-1'] },
      'T-3': { depends_on: [] },
      'T-4': { depends_on: [] },
    },
    task_specs: [{ id: 'T-3', blocked_by: ['Manual gate requires a named owner: T-900'] }],
    execution_policy: { never_auto_start: ['T-4'] },
  };
  if (plan !== null) await writeFile(planPath, JSON.stringify(plan));
  return { root, planPath };
}

test('collectDagActivationInput assembles the input from real project state', async (t) => {
  const fixture = await project(t);
  const collected = await collectDagActivationInput({
    root: fixture.root,
    planPath: fixture.planPath,
    sessions: [],
    hostCapability: 'full',
    hostDispatchAvailable: true,
    sourceSha256: 'e'.repeat(64),
    now: '2026-12-03T00:00:00.000Z',
  });
  assert.deepEqual(collected.blockers, [], 'an enforced, ready project collects cleanly');
  const input = collected.input as {
    root: string;
    goal: { objective: string; acceptance: string };
    orchestratorStatus: string;
    takeover: { state: string; scopes: string[] };
    plan: { milestone: string; tasks: { id: string; status: string; dependencies: string[]; blockers: string[] }[] };
    budgets: { maxConcurrency: number; finiteCostBudget: boolean; remainingRounds: number; remainingHours: number };
  };
  assert.equal(input.root, fixture.root);
  assert.equal(input.goal.objective, 'Fix the reproduced defect');
  assert.equal(input.orchestratorStatus, 'ready');
  assert.equal(input.takeover.state, 'enforced');
  assert.equal(input.takeover.scopes.includes('dag'), true);
  assert.equal(input.plan.milestone, 'M28');
  const byId = new Map(input.plan.tasks.map(task => [task.id, task]));
  assert.deepEqual(byId.get('T-1')?.dependencies, [], 'a done dependency is accepted');
  assert.deepEqual(byId.get('T-1')?.blockers, []);
  assert.deepEqual(byId.get('T-2')?.dependencies, ['T-1']);
  assert.ok(byId.get('T-3')?.blockers.some(blocker => /Manual gate requires a named owner: T-900/u.test(blocker)), 'an external manual gate stays a blocker');
  assert.ok(byId.get('T-4')?.blockers.some(blocker => /Execution policy requires a named owner/u.test(blocker)), 'never_auto_start stays a blocker');
  assert.equal(input.budgets.finiteCostBudget, true);
  assert.equal(input.budgets.remainingRounds, 18);
});

test('collectDagActivationInput reports missing policy and unreadable plan', async (t) => {
  const noPolicy = await project(t, { policy: false });
  const withoutPolicy = await collectDagActivationInput({ root: noPolicy.root, planPath: noPolicy.planPath, now: '2026-12-03T00:00:00.000Z' });
  assert.ok(withoutPolicy.blockers.some(blocker => blocker.code === 'takeover-not-enforced'));

  const noPlan = await project(t);
  await rm(noPlan.planPath);
  const withoutPlan = await collectDagActivationInput({ root: noPlan.root, planPath: noPlan.planPath, now: '2026-12-03T00:00:00.000Z' });
  assert.ok(withoutPlan.blockers.some(blocker => blocker.code === 'plan-invalid'));
});

test('collectDagActivationInput flags a dependency whose PM task is not accepted yet', async (t) => {
  const fixture = await project(t);
  await writeFile(fixture.planPath, JSON.stringify({
    schema_version: 1,
    milestone: 'M28',
    description: 'fixture plan with an unaccepted dependency',
    tasks: {
      'T-1': { depends_on: [] },
      'T-2': { depends_on: ['T-3'] },
      'T-3': { depends_on: [] },
    },
  }));
  const collected = await collectDagActivationInput({
    root: fixture.root,
    planPath: fixture.planPath,
    sessions: [],
    hostCapability: 'full',
    hostDispatchAvailable: true,
    sourceSha256: 'e'.repeat(64),
    now: '2026-12-03T00:00:00.000Z',
  });
  assert.ok(
    (collected.input as { plan: { tasks: { id: string; blockers: string[] }[] } }).plan.tasks
      .flatMap(task => task.blockers)
      .some(blocker => /T-3 is not accepted yet/u.test(blocker)),
    'a todo dependency with empty result_note/verification is not an accepted dependency',
  );
});

test('dagActivationPlanDigest is the sha256 of the plan bytes', async (t) => {
  const fixture = await project(t);
  const bytes = createHash('sha256').update(await readFile(fixture.planPath)).digest('hex');
  assert.equal(dagActivationPlanDigest(fixture.planPath), bytes);
  assert.match(dagActivationPlanDigest(fixture.planPath), /^[a-f0-9]{64}$/u);
});
