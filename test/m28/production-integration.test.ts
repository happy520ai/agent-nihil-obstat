import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { roundPlan } from '../../scripts/orchestration/cli.ts';
import { candidateProjectScope, compileTaskContext, reviewTaskEvidenceCandidate, validateSchedulerContractInput } from '../../scripts/orchestration/m28-integration.ts';
import { runCandidateReview } from '../../scripts/orchestration/memory-candidate-review.ts';
import { emptyRuntime, schedule, type OrchestrationPlan, type TaskSnapshot } from '../../scripts/orchestration/dag.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
import type { LedgerEvent } from '../../src/ledger/event.ts';
import type { PlanContract } from '../../src/orchestration/plan-contract.ts';
import { fingerprintProject, resolveProjectSourceScan } from '../../src/core/source-scan.ts';

function git(cwd: string, args: string[]): void {
  execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });
}

function project(prefix = 'ano-m28-production-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(root, '.pm'), { recursive: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  const task: TaskSnapshot = {
    id: 'T-1', title: 'test task', detail: 'Fix the task-scoped example', status: 'backlog',
    files: ['src/a.ts'], steps: [], acceptance: 'The declared test passes', result_note: '', verification: '',
  };
  const plan: OrchestrationPlan = { schema_version: 1, milestone: 'M28', description: 'fixture', tasks: { 'T-1': { depends_on: [] } } };
  writeFileSync(join(root, 'src', 'a.ts'), 'export const answer = "quoted source";\n');
  writeFileSync(join(root, '.gitignore'), '.ano/\n');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  writeFileSync(join(root, '.pm', 'tasks.json'), JSON.stringify({ tasks: [task] }));
  writeFileSync(join(root, 'plan.json'), JSON.stringify(plan));
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 'ano@localhost'], ['config', 'user.name', 'ano'], ['add', '.'], ['commit', '-qm', 'base']]) git(root, args);
  return { root, task, plan };
}

function contract(task: TaskSnapshot, overrides: Partial<PlanContract> = {}): PlanContract {
  return {
    schema: 'ano.plan-contract/1', version: 0, milestone: 'M28', description: 'versioned scheduler binding', author: 'human-owner',
    nodes: {
      [task.id]: {
        id: task.id,
        objective: task.detail,
        inputs: [],
        deliverables: [`pm-task:${task.id}`, `quality-report:${task.id}`],
        owned_files: [...task.files], interfaces: [],
        acceptance: [{ command: 'pm.task.accepted', expected: task.id, evidence: `quality-report:${task.id}` }],
        dependencies: [], owner: 'human-owner', budget: { basis: 'bounded scheduler retries', max_attempts: 2 },
      },
    },
    ...overrides,
  };
}

async function gateEvidence(root: string, task: TaskSnapshot, actor: string) {
  const ledger = await Ledger.open(root, { actor, sessionId: `gate-${actor}` });
  await ledger.createTask(task.id, task.files, task.title, `task-${actor}`);
  const scan = await resolveProjectSourceScan(root);
  const fingerprint = await fingerprintProject(root, scan);
  if (fingerprint.status !== 'ok' || fingerprint.degraded.length > 0) throw new Error('Test fixture source fingerprint is degraded');
  const at = new Date().toISOString();
  const evidenceId = '123e4567-e89b-42d3-a456-426614174000';
  const verdict = {
    taskId: task.id, status: 'done', level: 'T1', evidenceId, sourceFingerprint: fingerprint.hash,
    freshness: { status: 'fresh', stale: 0 }, blastRadius: { impacted: [], covered: [], uncovered: [], advisory: [] },
    policy: { minimum: 'T1', unknown: 'strict' }, caveats: {}, reasons: ['gate test'],
  };
  const payload: Record<string, unknown> = {
    id: evidenceId, argv: [process.execPath, '--test', 'test/a.test.ts'], cwd: root,
    sourceFingerprint: fingerprint.hash, graphRevision: 'graph-test', environment: { node: process.version, platform: process.platform, arch: process.arch },
    startedAt: at, finishedAt: at, durationMs: 1, exitCode: 0, signal: null, timedOut: false,
    counts: { tests: 1, pass: 1 }, ok: true, outputDigest: 'c'.repeat(64),
    verification: { idem_key: `verify-${actor}`, params: 'params', identity: 'identity', task_id: task.id, graph_revision: 'graph-test', test_files: ['test/a.test.ts'], policy: { minimum: 'T1', unknown: 'strict' }, verdict },
  };
  await ledger.append({ kind: 'evidence.recorded', payload: { task_id: task.id, evidence: payload, test_files: ['test/a.test.ts'] } }, `evidence-${actor}`);
  await ledger.updateTask(task.id, { status: 'done', verdict }, `complete-${actor}`);
  ledger.close();
  return { evidenceId, fingerprint: fingerprint.hash };
}

test('production task context is scoped, bounded, reproducible and carried as untrusted data', () => {
  const fixture = project();
  try {
    const now = '2026-12-08T00:00:00.000Z';
    const packet = compileTaskContext({ root: fixture.root, projectId: 'project-m28-test', task: fixture.task, plan: fixture.plan, tasks: [fixture.task], events: [], now });
    assert.equal(packet.taskId, 'T-1');
    assert.equal(packet.projectId, 'project-m28-test');
    assert.equal(packet.items.length, 1);
    assert.equal(packet.items[0]?.file, 'src/a.ts');
    assert.equal(packet.items[0]?.untrusted, true);
    assert.match(packet.items[0]?.text ?? '', /quoted source/u);
    const again = compileTaskContext({ root: fixture.root, projectId: 'project-m28-test', task: fixture.task, plan: fixture.plan, tasks: [fixture.task], events: [], now });
    assert.equal(again.digest, packet.digest);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test('task context refuses secret paths and root escapes', () => {
  const fixture = project();
  try {
    assert.throws(() => compileTaskContext({ root: fixture.root, projectId: 'project-m28-test', task: { ...fixture.task, files: ['.env.local'] }, plan: fixture.plan, tasks: [fixture.task], events: [], now: '2026-12-08T00:00:00.000Z' }), /Secret\/key-material/u);
    assert.throws(() => compileTaskContext({ root: fixture.root, projectId: 'project-m28-test', task: { ...fixture.task, files: ['../outside.ts'] }, plan: fixture.plan, tasks: [fixture.task], events: [], now: '2026-12-08T00:00:00.000Z' }), /normalized project-relative/u);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test('versioned plan contract validates against PM dependencies, ownership, acceptance and enforceable budget', () => {
  const fixture = project();
  try {
    const contractPath = join(fixture.root, 'contract.json');
    const valid = contract(fixture.task);
    writeFileSync(contractPath, JSON.stringify(valid));
    assert.equal(validateSchedulerContractInput({ contractPath, plan: fixture.plan, tasks: [fixture.task] }).version, 0);
    const wrongFiles = contract(fixture.task, { nodes: { 'T-1': { ...valid.nodes['T-1']!, owned_files: ['src/other.ts'] } } });
    writeFileSync(contractPath, JSON.stringify(wrongFiles));
    assert.throws(() => validateSchedulerContractInput({ contractPath, plan: fixture.plan, tasks: [fixture.task] }), /owned_files/u);
    const badAcceptance = contract(fixture.task, { nodes: { 'T-1': { ...valid.nodes['T-1']!, acceptance: [{ command: 'npm test', expected: 'pass', evidence: 'report.json' }] } } });
    writeFileSync(contractPath, JSON.stringify(badAcceptance));
    assert.throws(() => validateSchedulerContractInput({ contractPath, plan: fixture.plan, tasks: [fixture.task] }), /pm\.task\.accepted/u);
    const unsupportedBudget = contract(fixture.task, { nodes: { 'T-1': { ...valid.nodes['T-1']!, budget: { basis: 'duration', max_attempts: 2, max_duration_ms: 1000 } } } });
    writeFileSync(contractPath, JSON.stringify(unsupportedBudget));
    assert.throws(() => validateSchedulerContractInput({ contractPath, plan: fixture.plan, tasks: [fixture.task] }), /cannot enforce/u);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test('roundPlan injects the task packet and contract node and blocks a contract-exhausted retry', () => {
  const fixture = project();
  try {
    const contractPath = join(fixture.root, 'contract.json');
    writeFileSync(contractPath, JSON.stringify(contract(fixture.task)));
    const actions = roundPlan({ root: fixture.root, planPath: join(fixture.root, 'plan.json'), planContractPath: contractPath, maxConcurrency: 1, now: 1 });
    assert.equal(actions[0]?.kind, 'dispatch');
    if (actions[0]?.kind === 'dispatch') {
      assert.match(actions[0].prompt, /M28 任务上下文包/u);
      assert.match(actions[0].prompt, /quoted source/u);
      assert.match(actions[0].prompt, /M28 版本化计划节点/u);
    }
    writeFileSync(join(fixture.root, '.pm', 'orchestration-state.json'), JSON.stringify({ schema_version: 1, revision: 0, leases: {}, completed: {}, gates: {}, attempts: { 'T-1': 2 } }));
    const exhausted = roundPlan({ root: fixture.root, planPath: join(fixture.root, 'plan.json'), planContractPath: contractPath, maxConcurrency: 1, now: 1 });
    assert.equal(exhausted[0]?.kind, 'blocked');
    assert.match(exhausted[0]?.kind === 'blocked' ? exhausted[0].reason : '', /attempt budget exhausted/u);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test('roundPlan refuses a plan-contract dependency mismatch before dispatch', () => {
  const fixture = project();
  try {
    const valid = contract(fixture.task);
    const bad = contract(fixture.task, { nodes: { 'T-1': { ...valid.nodes['T-1']!, dependencies: ['T-2'] } } });
    const contractPath = join(fixture.root, 'contract.json');
    writeFileSync(contractPath, JSON.stringify(bad));
    assert.throws(() => roundPlan({ root: fixture.root, planPath: join(fixture.root, 'plan.json'), planContractPath: contractPath, maxConcurrency: 1, now: 1 }), /unknown node/u);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test('candidate review consumes committed Gate evidence, binds current source, and never persists promotion', async () => {
  const fixture = project();
  try {
    const { evidenceId } = await gateEvidence(fixture.root, fixture.task, 'gate-executor');
    const result = await reviewTaskEvidenceCandidate(fixture.root, {
      taskId: fixture.task.id, claim: 'The reviewed task artifact is reproducible', applicability: 'task verification',
      evidenceId, reviewerId: 'human-reviewer', sourceFile: 'src/a.ts', now: new Date().toISOString(),
    });
    assert.equal(result.decision.promote, true, 'a distinct reviewer may receive a read-only recommendation');
    assert.equal(result.candidate.verifier?.id, 'gate-executor', 'verifier comes from the committed event actor, not caller input');
    assert.equal(result.evidence[0]?.projectScope, candidateProjectScope(fixture.root));
    const changed = readFileSync(join(fixture.root, 'src/a.ts'), 'utf8') + '\n// changed after Gate evidence\n';
    writeFileSync(join(fixture.root, 'src/a.ts'), changed);
    await assert.rejects(() => reviewTaskEvidenceCandidate(fixture.root, {
      taskId: fixture.task.id, claim: 'The reviewed task artifact is reproducible', applicability: 'task verification',
      evidenceId, reviewerId: 'human-reviewer', sourceFile: 'src/a.ts', now: new Date().toISOString(),
    }), /stale/u);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test('candidate review rejects an executor acting as the independent reviewer', async () => {
  const fixture = project();
  try {
    const { evidenceId } = await gateEvidence(fixture.root, fixture.task, 'same-human');
    const result = await reviewTaskEvidenceCandidate(fixture.root, {
      taskId: fixture.task.id, claim: 'claim', applicability: 'test', evidenceId,
      reviewerId: 'same-human', sourceFile: 'src/a.ts', now: new Date().toISOString(),
    });
    assert.equal(result.decision.promote, false);
    assert.equal(result.decision.promote === false ? result.decision.code : null, 'REVIEWER_NOT_INDEPENDENT');
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test('the read-only candidate CLI wrapper never reports a persisted or promoted candidate', async () => {
  const fixture = project();
  try {
    const { evidenceId } = await gateEvidence(fixture.root, fixture.task, 'gate-executor');
    const report = await runCandidateReview({
      root: fixture.root, taskId: fixture.task.id, evidenceId,
      claim: 'wrapper claim', applicability: 'wrapper applicability',
      sourceFile: 'src/a.ts', reviewerId: 'human-reviewer',
    }, new Date().toISOString());
    assert.equal(report.schema, 'ano.memory-candidate-review/1');
    assert.equal(report.persisted, false);
    assert.equal(report.promotionPerformed, false);
    assert.ok(report.limitations.some((line) => /not written to the ledger/u.test(line)));
    assert.ok(report.limitations.some((line) => /not authenticated/u.test(line)));
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test('legacy scheduler calls keep their action shape when no M28 contract is supplied', () => {
  const task: TaskSnapshot = { id: 'T-legacy', title: 'legacy task', detail: 'existing plan', status: 'backlog', files: [], steps: [], acceptance: 'legacy', result_note: '', verification: '' };
  const plan: OrchestrationPlan = { schema_version: 1, milestone: 'M8', description: '', tasks: { 'T-legacy': { depends_on: [] } } };
  const actions = schedule({ tasks: [task], plan, runtime: emptyRuntime(), sessions: [], now: 1, maxConcurrency: 1 });
  assert.equal(actions[0]?.kind, 'dispatch');
  assert.equal(actions[0]?.kind === 'dispatch' ? actions[0].prompt.includes('M28 任务上下文包') : false, false);
});
