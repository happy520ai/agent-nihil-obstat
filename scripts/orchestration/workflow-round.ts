import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { roundPlan } from './cli.ts';
import { runDagActivation, type DagActivationRunner } from '../../src/orchestration/pm-adapter.ts';
import type { DagActivationModelAdapter } from '../../src/orchestration/dag-activation.ts';
import type { SessionObservation } from './dag.ts';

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
  readonly actions: { kind: string; task_id: string; reason?: string }[];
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
  const activation = await runDagActivation({
    root,
    planPath,
    sessions,
    hostCapability: request.hostCapability ?? null,
    hostDispatchAvailable: request.hostDispatchAvailable ?? false,
    now: new Date(now).toISOString(),
  }, request.model === undefined ? {} : { model: request.model, now: new Date(now).toISOString() });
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
    return index < 0 ? undefined : argv[index + 1];
  };
  const plan = value('--plan');
  if (!plan) throw new Error('Usage: node scripts/orchestration/workflow-round.ts --plan <plan.json> [--root <path>] [--milestone <id>] [--max-concurrency <positive-integer|unlimited>] [--sessions <file>] [--host-capability <full|degraded>] [--host-dispatch]');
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
