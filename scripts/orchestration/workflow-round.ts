import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { roundPlan } from './cli.ts';
import { runDagActivation, type DagActivationRunner } from '../../src/orchestration/pm-adapter.ts';
import type { DagActivationModelAdapter } from '../../src/orchestration/dag-activation.ts';
import type { OrchestrationPlan, SessionObservation, TaskSnapshot } from './dag.ts';
import { validateSchedulerContractInput } from './m28-integration.ts';

/**
 * Read-only workflow draft for one scheduled DAG round.
 *
 * It reads the project state, asks the activation decision whether this round
 * may start, and reports the actions the existing scheduler would take. It
 * writes nothing: `.pm/orchestrator.json`, `.pm/orchestration-state.json` and
 * every task record stay byte-identical. Opening the round, creating sessions
 * and recording evidence remain the host workflow's job.
 */
export interface WorkflowRoundRequest {
  readonly root: string;
  readonly planPath: string;
  /** Optional M28 versioned-plan contract; when supplied it is bound before activation. */
  readonly planContractPath?: string;
  readonly milestone?: string;
  readonly maxConcurrency: number | null;
  readonly sessions?: SessionObservation[];
  readonly hostCapability?: 'full' | 'degraded' | null;
  readonly hostDispatchAvailable?: boolean;
  readonly model?: DagActivationModelAdapter;
  readonly now?: number;
}

export interface WorkflowRoundReport {
  readonly schema: 'ano.dag-workflow-round/1';
  readonly verdict: 'activate' | 'hold';
  readonly decisionId: string | null;
  readonly blockers: { code: string; detail: string }[];
  readonly actions: { kind: string; task_id: string; reason?: string; prompt?: string }[];
  readonly limitations: readonly string[];
}

function toSessionObservations(value: unknown): SessionObservation[] {
  if (!Array.isArray(value)) throw new Error('The session observation file must contain an array');
  return value as SessionObservation[];
}

export async function planWorkflowRound(request: WorkflowRoundRequest): Promise<WorkflowRoundReport> {
  const root = resolve(request.root);
  const planPath = resolve(request.planPath);
  const now = request.now ?? Date.now();
  const sessions = request.sessions ?? [];
  const planBytes = readFileSync(planPath);
  const planSha256 = createHash('sha256').update(planBytes).digest('hex');
  let contractBytesDigest: string | undefined;
  if (request.planContractPath !== undefined) {
    const contractBytes = readFileSync(resolve(request.planContractPath));
    contractBytesDigest = createHash('sha256').update(contractBytes).digest('hex');
    const rawPlan = JSON.parse(planBytes.toString('utf8')) as OrchestrationPlan;
    const planTasksFile = JSON.parse(readFileSync(resolve(root, '.pm', 'tasks.json'), 'utf8')) as { tasks: Array<TaskSnapshot & { milestone?: string }> };
    const plannedIds = new Set(Object.keys(rawPlan.tasks));
    const tasks = planTasksFile.tasks.filter((task) => plannedIds.has(task.id));
    validateSchedulerContractInput({ contractPath: resolve(request.planContractPath), plan: rawPlan, tasks });
  }
  const activation = await runDagActivation({
    root,
    planPath,
    sessions,
    hostCapability: request.hostCapability ?? null,
    hostDispatchAvailable: request.hostDispatchAvailable ?? false,
    now: new Date(now).toISOString(),
  }, request.model === undefined ? {} : { model: request.model, now: new Date(now).toISOString() });
  if (request.planContractPath !== undefined && contractBytesDigest !== undefined) {
    // The activation decision binds the scheduler plan and source but has no
    // contract slot. Re-read the contract bytes immediately before producing
    // actions; roundPlan then re-checks the same digest before dispatch.
    const currentBytesDigest = createHash('sha256').update(readFileSync(resolve(request.planContractPath))).digest('hex');
    if (contractBytesDigest !== currentBytesDigest) throw new Error('Plan contract changed during activation; request a fresh workflow-round decision');
  }
  if (activation.verdict !== 'activate') {
    return {
      schema: 'ano.dag-workflow-round/1',
      verdict: 'hold',
      decisionId: activation.decisionId,
      blockers: activation.blockers,
      actions: [],
      limitations: [
        ...activation.limitations,
        'No round is opened and no scheduler action is produced while the activation decision holds.',
      ],
    };
  }
  // The scheduler dry-run is read-only: it trims stale evidence in memory and
  // never writes the runtime state file.
  const actions = roundPlan({
    root,
    planPath,
    ...(request.milestone === undefined ? {} : { milestone: request.milestone }),
    ...(request.planContractPath === undefined ? {} : { planContractPath: resolve(request.planContractPath) }),
    ...(contractBytesDigest === undefined ? {} : { expectedPlanContractSha256: contractBytesDigest }),
    expectedPlanSha256: planSha256,
    maxConcurrency: request.maxConcurrency,
    sessions,
    now,
  });
  return {
    schema: 'ano.dag-workflow-round/1',
    verdict: 'activate',
    decisionId: activation.decisionId,
    blockers: activation.blockers,
    actions: actions.map(action => ({
      kind: action.kind,
      task_id: action.task_id,
      ...('reason' in action ? { reason: action.reason } : {}),
      ...('prompt' in action && typeof action.prompt === 'string' ? { prompt: action.prompt } : {}),
    })),
    limitations: [
      ...activation.limitations,
      'The actions are a plan only; the host workflow still opens the round, creates sessions and records evidence.',
    ],
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const value = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    if (index < 0) return undefined;
    if (argv.indexOf(flag, index + 1) !== -1) throw new Error(`Duplicate option ${flag}`);
    const entry = argv[index + 1];
    if (entry === undefined || entry.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return entry;
  };
  const allowed = new Set(['--plan', '--plan-contract', '--root', '--milestone', '--max-concurrency', '--sessions', '--host-capability', '--host-dispatch']);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!allowed.has(arg)) throw new Error(`Unknown option ${arg}`);
    if (arg === '--host-dispatch') continue;
    if (argv[index + 1] === undefined || argv[index + 1]!.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    index += 1;
  }
  const plan = value('--plan');
  if (!plan) throw new Error('Usage: node scripts/orchestration/workflow-round.ts --plan <plan.json> [--plan-contract <contract.json>] [--root <path>] [--milestone <id>] [--max-concurrency <positive-integer|unlimited>] [--sessions <file>] [--host-capability <full|degraded>] [--host-dispatch]');
  const root = value('--root') ?? process.cwd();
  const milestone = value('--milestone');
  const sessionsPath = value('--sessions');
  const rawMaxConcurrency = value('--max-concurrency');
  const maxConcurrency = rawMaxConcurrency === undefined || rawMaxConcurrency.toLowerCase() === 'unlimited' || rawMaxConcurrency === 'null' ? null : Number(rawMaxConcurrency);
  if (maxConcurrency !== null && (!Number.isInteger(maxConcurrency) || maxConcurrency < 1)) throw new Error('--max-concurrency must be a positive integer or unlimited');
  const hostCapability = value('--host-capability');
  if (hostCapability !== undefined && hostCapability !== 'full' && hostCapability !== 'degraded') throw new Error('--host-capability must be full or degraded');
  const sessions = sessionsPath === undefined ? [] : toSessionObservations(JSON.parse(readFileSync(resolve(sessionsPath), 'utf8')) as unknown);
  const report = await planWorkflowRound({
    root,
    planPath: plan,
    ...(value('--plan-contract') === undefined ? {} : { planContractPath: resolve(value('--plan-contract')!) }),
    ...(milestone === undefined ? {} : { milestone }),
    maxConcurrency,
    sessions,
    hostCapability: hostCapability ?? null,
    hostDispatchAvailable: argv.includes('--host-dispatch'),
  });
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.verdict === 'activate' && report.actions.length > 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
