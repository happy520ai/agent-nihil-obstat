import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectStore } from './store.ts';
import { accepted, completionTaskHash, schedule, taskPrompt, type Action, type OrchestrationPlan, type SessionObservation, type TaskSnapshot } from './dag.ts';
import { readCurrentFingerprint } from './state-command.ts';
import { replayLedger } from '../../src/ledger/replay.ts';
import { compileTaskContext, planNodeByTask, validateSchedulerContractInput } from './m28-integration.ts';
import { type PlanContract } from '../../src/orchestration/plan-contract.ts';

interface PmTasksFile { tasks: Array<TaskSnapshot & { milestone?: string }> }

export interface RoundRequest {
  root: string;
  planPath: string;
  // Optional so a plan file can be the single source of truth for its milestone;
  // when supplied it must match the plan.
  milestone?: string;
  maxConcurrency: number | null;
  sessions?: SessionObservation[];
  now?: number;
  // Trusted host/test injection; the command line always computes this locally.
  currentSourceSha256?: string;
  /** Optional M28 contract file that must bind exactly to the scheduler plan/tasks. */
  planContractPath?: string;
  /** Optional byte digests captured before activation to prevent plan TOCTOU. */
  expectedPlanSha256?: string;
  expectedPlanContractSha256?: string;
}

export function roundPlan(request: RoundRequest) {
  const planBytes = readFileSync(request.planPath);
  const planDigest = createHash('sha256').update(planBytes).digest('hex');
  if (request.expectedPlanSha256 !== undefined && planDigest !== request.expectedPlanSha256) {
    throw new Error('Scheduler plan changed after activation; request a fresh decision');
  }
  const plan = JSON.parse(planBytes.toString('utf8')) as OrchestrationPlan;
  const milestone = request.milestone ?? plan.milestone;
  if (plan.milestone !== milestone) throw new Error('Plan and requested milestone differ');
  const tasksFile = JSON.parse(readFileSync(resolve(request.root, '.pm', 'tasks.json'), 'utf8')) as PmTasksFile;
  // A plan may span several product milestones (ADR-013). Select by the plan's
  // task ids instead of dropping cross-milestone dependencies before validation.
  const plannedIds = new Set(Object.keys(plan.tasks));
  const tasks = tasksFile.tasks.filter(task => plannedIds.has(task.id));
  if (request.expectedPlanContractSha256 !== undefined) {
    if (request.planContractPath === undefined) throw new Error('Expected a plan-contract digest without a plan-contract path');
    const contractDigest = createHash('sha256').update(readFileSync(request.planContractPath)).digest('hex');
    if (contractDigest !== request.expectedPlanContractSha256) throw new Error('Plan contract changed after activation; request a fresh decision');
  }
  const planContract: PlanContract | undefined = request.planContractPath === undefined ? undefined : validateSchedulerContractInput({
    contractPath: request.planContractPath,
    plan,
    tasks,
  });
  const sessions = request.sessions ?? [];
  if (!Array.isArray(sessions)) throw new Error('Invalid session observations');
  for (const session of sessions) {
    if (!session || !/^sess_[A-Za-z0-9._-]+$/.test(session.session_id) || !['running', 'idle', 'needs_attention', 'missing'].includes(session.state)) throw new Error('Invalid session observation');
  }
  const runtime = projectStore(request.root).read();
  const hasEvidence = Object.keys(runtime.completed).length > 0 || Object.keys(runtime.gates).length > 0;
  const currentSource = hasEvidence ? request.currentSourceSha256 ?? readCurrentFingerprint(request.root) : undefined;
  if (currentSource !== undefined && !/^[a-f0-9]{64}$/.test(currentSource)) throw new Error('Invalid current source fingerprint');
  const reportDigests = new Map<string, string | undefined>();
  const reportDigest = (path: string): string | undefined => {
    if (!reportDigests.has(path)) {
      try { reportDigests.set(path, createHash('sha256').update(readFileSync(resolve(request.root, path))).digest('hex')); }
      catch { reportDigests.set(path, undefined); }
    }
    return reportDigests.get(path);
  };
  for (const [id, evidence] of Object.entries(runtime.completed)) {
    const task = tasks.find(candidate => candidate.id === id);
    if (!task || !evidence.source_sha256 || evidence.source_sha256 !== currentSource || !evidence.report_sha256 || evidence.report_sha256 !== reportDigest(evidence.verification) || evidence.task_sha256 !== completionTaskHash(task)) delete runtime.completed[id];
  }
  for (const [gateId, evidence] of Object.entries(runtime.gates)) {
    const producerId = Object.entries(plan.tasks).find(([, entry]) => entry.gate === gateId && entry.mutex_group)?.[0];
    const producer = tasks.find(task => task.id === producerId);
    const completion = producerId ? runtime.completed[producerId] : undefined;
    if (!producer || evidence.task_id !== producerId || !accepted(producer, runtime) || !completion || evidence.source_sha256 !== currentSource || !evidence.report_sha256 || evidence.report_sha256 !== reportDigest(evidence.verification) || evidence.report_sha256 !== completion.report_sha256 || evidence.verification !== completion.verification) delete runtime.gates[gateId];
  }
  const contractNodes = planContract === undefined ? undefined : planNodeByTask(planContract);
  const attemptLimits = contractNodes === undefined ? undefined : new Map([...contractNodes].map(([id, node]) => [id, node.budget.max_attempts!]));
  const actions = schedule({
    tasks, plan, runtime, sessions, now: request.now ?? Date.now(), maxConcurrency: request.maxConcurrency,
    ...(attemptLimits === undefined ? {} : { attemptLimits }),
  });
  const promptActions = actions.filter((action): action is Extract<Action, { kind: 'dispatch' | 'recover' }> =>
    action.kind === 'dispatch' || action.kind === 'recover',
  );
  if (promptActions.length === 0) return actions;
  const ledgerDirectory = join(resolve(request.root), '.ano', 'ledger');
  const events = existsSync(ledgerDirectory) ? replayLedger(ledgerDirectory).entries.map(({ event }) => event) : [];
  const projectId = createHash('sha256').update(resolve(request.root)).digest('hex');
  const now = new Date(request.now ?? Date.now()).toISOString();
  for (const action of promptActions) {
    const task = tasks.find((candidate) => candidate.id === action.task_id);
    if (!task) throw new Error(`Scheduler emitted an action for unknown task ${action.task_id}`);
    const contractNode = contractNodes?.get(task.id);
    const contextPacket = Array.isArray(task.files) && task.files.every((file) => typeof file === 'string')
      ? compileTaskContext({ root: request.root, projectId, task, plan, tasks, events, now })
      : { available: false, reason: 'task_files_missing_or_invalid', taskId: task.id };
    const prompt = taskPrompt(task, action.kind === 'recover', contextPacket, contractNode);
    action.prompt = prompt;
  }
  return actions;
}

function parse(argv: string[]): RoundRequest {
  const root = process.cwd();
  let planPath: string | undefined;
  let milestone: string | undefined;
  let maxConcurrency: number | null = null;
  let sessions: SessionObservation[] | undefined;
  let planContractPath: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[++i];
    if (next === undefined) throw new Error(`Missing value for ${arg}`);
    if (arg === '--plan') planPath = resolve(root, next);
    else if (arg === '--milestone') milestone = next;
    else if (arg === '--max-concurrency') {
      maxConcurrency = next.toLowerCase() === 'unlimited' || next === 'null' ? null : Number(next);
      if (maxConcurrency !== null && (!Number.isInteger(maxConcurrency) || maxConcurrency < 1)) throw new Error('Concurrency must be a positive integer or unlimited');
    } else if (arg === '--sessions') sessions = JSON.parse(readFileSync(resolve(root, next), 'utf8')) as SessionObservation[];
    else if (arg === '--plan-contract') planContractPath = resolve(root, next);
    else throw new Error(`Unknown option ${arg}`);
  }
  if (!planPath) throw new Error('Usage: cli.ts --plan <plan.json> [--plan-contract <contract.json>] [--milestone <id>] [--max-concurrency <positive-integer|unlimited>] [--sessions file]; the plan file declares its milestone when --milestone is omitted');
  return {
    root,
    planPath,
    ...(milestone ? { milestone } : {}),
    maxConcurrency,
    ...(sessions ? { sessions } : {}),
    ...(planContractPath === undefined ? {} : { planContractPath }),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Read-only: host tools perform actual session/PM mutations after reviewing this plan.
  const request = parse(process.argv.slice(2));
  console.log(JSON.stringify({ mode: 'dry-run', actions: roundPlan(request) }, null, 2));
}
