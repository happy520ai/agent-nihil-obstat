import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { canonicalJson, sha256Hex } from '../connect/canonical.ts';
import { loadPolicy } from '../connect/takeover-store.ts';
import { resolveRoot } from '../connect/paths.ts';
import { fingerprintTree } from '../core/fingerprint.ts';
import {
  assertDagActivationUsable,
  dagActivationDecisionSchema,
  dagActivationInputSchema,
  decideDagActivation,
  evaluateDagActivationInput,
  parseDagActivationInput,
  type DagActivationBlocker,
  type DagActivationDecision,
  type DagActivationEvidence,
  type DagActivationInput,
  type DagActivationModelAdapter,
  type DagActivationModelOptions,
  type ParsedDagActivationInput,
} from './dag-activation.ts';

/**
 * Read-only assembly of the activation input for a project.
 *
 * Every value here is project-local evidence: the persisted takeover policy,
 * the PM orchestrator ledger, the milestone plan file and the host session
 * observations the caller supplies. Nothing in this module writes state.
 */
export interface DagActivationEnvironment {
  readonly root: string;
  readonly planPath: string;
  readonly sessions?: DagActivationInput['sessions'];
  readonly hostCapability?: DagActivationInput['hostCapability'];
  readonly hostDispatchAvailable?: boolean;
  readonly sourceSha256?: string;
  readonly now?: string;
  readonly sourceFingerprint?: () => Promise<string> | string;
}

interface OrchestratorLedger {
  goal: { objective: string; acceptance: string; note?: string } | null;
  settings: { enabled: boolean; max_concurrency: number | null; max_rounds: number | null; max_hours: number | null; max_total_tokens: number | null };
  run: {
    active_run_id: string | null;
    round_count: number;
    completed_at: string | null;
    stall_rounds: number;
    consecutive_failures: number;
    tokens_used: number;
    started_at: string | null;
  };
}

interface PlanFile {
  schema_version: number;
  milestone: string;
  tasks: Record<string, { depends_on?: string[]; gate?: string; mutex_group?: string; session_id?: string }>;
  task_specs?: { id: string; blocked_by?: string[] }[];
  execution_policy?: { open_now?: string[]; never_auto_start?: string[] };
}

interface PmTasksFile {
  tasks: { id: string; status: string; result_note?: string; verification?: string }[];
}

const ORCHESTRATOR_STATUSES = ['no-goal', 'disabled', 'running', 'completed', 'budget-exhausted', 'stalled', 'failed-out', 'ready'] as const;
type OrchestratorStatus = (typeof ORCHESTRATOR_STATUSES)[number];

const STALL_THRESHOLD = 3;
const FAIL_EXIT_THRESHOLD = 2;

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

/** Default source binding: the same tree fingerprint the DAG uses for evidence. */
export async function defaultSourceFingerprint(root: string): Promise<string> {
  const fingerprint = await fingerprintTree(root);
  return fingerprint.hash;
}

/** Mirror of pm-mcp's single source of truth for whether a round may start. */
export function readOrchestratorStatus(ledger: OrchestratorLedger, nowMs: number): { status: OrchestratorStatus; reason: string } {
  if (ledger.run.active_run_id) return { status: 'running', reason: `A round is already running: ${ledger.run.active_run_id}` };
  if (ledger.run.completed_at) return { status: 'completed', reason: `The goal was completed and verified at ${ledger.run.completed_at}` };
  if (!ledger.goal) return { status: 'no-goal', reason: 'No goal is set (set_goal first)' };
  if (!ledger.settings.enabled) return { status: 'disabled', reason: 'Automatic orchestration is disabled (set_orchestrator)' };
  if (ledger.run.consecutive_failures >= FAIL_EXIT_THRESHOLD) return { status: 'failed-out', reason: `${ledger.run.consecutive_failures} consecutive failed rounds; a human must re-enable it` };
  if (ledger.run.stall_rounds >= STALL_THRESHOLD) return { status: 'stalled', reason: `${ledger.run.stall_rounds} rounds produced no new evidence` };
  if (ledger.settings.max_rounds !== null && ledger.run.round_count >= ledger.settings.max_rounds) return { status: 'budget-exhausted', reason: `Round budget exhausted: ${ledger.run.round_count}/${ledger.settings.max_rounds}` };
  if (ledger.settings.max_total_tokens !== null && ledger.run.tokens_used >= ledger.settings.max_total_tokens) return { status: 'budget-exhausted', reason: 'Token budget exhausted' };
  const startedAt = ledger.run.started_at ? new Date(ledger.run.started_at).getTime() : NaN;
  if (ledger.settings.max_hours !== null && Number.isFinite(startedAt)) {
    const usedHours = (nowMs - startedAt) / 3_600_000;
    if (usedHours >= ledger.settings.max_hours) return { status: 'budget-exhausted', reason: `Duration budget exhausted: ${usedHours.toFixed(1)}/${ledger.settings.max_hours}h` };
  }
  return { status: 'ready', reason: 'A round may start' };
}

function readOrchestrator(root: string): OrchestratorLedger | null {
  try {
    const value = readJson(join(root, '.pm', 'orchestrator.json')) as OrchestratorLedger;
    if (value === null || typeof value !== 'object' || value.goal === undefined || value.settings === undefined || value.run === undefined) return null;
    return value;
  } catch {
    return null;
  }
}

function planBlockers(plan: PlanFile): Map<string, string[]> {
  const blockers = new Map<string, string[]>();
  for (const spec of plan.task_specs ?? []) {
    blockers.set(spec.id, [...(blockers.get(spec.id) ?? []), ...(spec.blocked_by ?? [])]);
  }
  return blockers;
}

/**
 * Assemble the activation input from real project state. Missing or damaged
 * sources become explicit blockers instead of silently assumed readiness.
 */
export async function collectDagActivationInput(environment: DagActivationEnvironment): Promise<{ input: unknown; blockers: DagActivationBlocker[] }> {
  const root = resolveRoot(resolve(environment.root));
  const blockers: DagActivationBlocker[] = [];
  const policy = loadPolicy(root);
  const orchestrator = readOrchestrator(root);
  const now = environment.now ?? new Date().toISOString();
  if (policy === null) blockers.push({ code: 'takeover-not-enforced', detail: 'No takeover policy exists for this project' });
  if (orchestrator === null) blockers.push({ code: 'orchestrator-not-ready', detail: 'No readable orchestrator ledger exists at .pm/orchestrator.json' });
  let plan: PlanFile | null = null;
  try {
    const value = readJson(environment.planPath) as PlanFile;
    if (value === null || typeof value !== 'object' || value.milestone === undefined || value.tasks === undefined) blockers.push({ code: 'plan-invalid', detail: 'The plan file does not declare a milestone and tasks' });
    else plan = value;
  } catch (error) {
    blockers.push({ code: 'plan-invalid', detail: `The plan file is unreadable: ${error instanceof Error ? error.message : String(error)}` });
  }
  let tasks: PmTasksFile['tasks'] = [];
  try {
    const value = readJson(join(root, '.pm', 'tasks.json')) as PmTasksFile;
    if (value === null || typeof value !== 'object' || !Array.isArray(value.tasks)) blockers.push({ code: 'plan-invalid', detail: 'The PM task ledger is unreadable' });
    else tasks = value.tasks;
  } catch (error) {
    blockers.push({ code: 'plan-invalid', detail: `The PM task ledger is unreadable: ${error instanceof Error ? error.message : String(error)}` });
  }
  const status = orchestrator === null ? { status: 'no-goal' as const, reason: 'No readable orchestrator ledger exists at .pm/orchestrator.json' } : readOrchestratorStatus(orchestrator, new Date(now).getTime());
  const planTasks = plan === null ? [] : Object.entries(plan.tasks).map(([id, entry]) => {
    const task = tasks.find(candidate => candidate.id === id);
    const manual = planBlockers(plan).get(id) ?? [];
    const external = manual.filter(blocker => !(plan?.tasks[blocker] !== undefined));
    const neverAutoStart = plan?.execution_policy?.never_auto_start?.includes(id) ?? false;
    const dependencies = (entry.depends_on ?? []).map(dependency => {
      const required = tasks.find(candidate => candidate.id === dependency);
      const accepted = required !== undefined && required.status === 'done' && (required.result_note ?? '').trim() !== '' && (required.verification ?? '').trim() !== '';
      return { dependency, accepted };
    });
    const blockersForTask = [
      ...external.map(blocker => `Manual gate requires a named owner: ${blocker}`),
      ...(neverAutoStart ? ['Execution policy requires a named owner to release this task'] : []),
      ...dependencies.filter(dependency => !dependency.accepted).map(dependency => `Dependency ${dependency.dependency} is not accepted yet`),
    ];
    return {
      id,
      status: (task?.status ?? 'todo') as 'todo' | 'backlog' | 'in_progress' | 'done' | 'blocked' | 'cancelled',
      dependencies: dependencies.map(dependency => dependency.dependency),
      blockers: blockersForTask,
    };
  });
  let sourceSha256 = environment.sourceSha256;
  if (sourceSha256 === undefined) {
    const fingerprint = await (environment.sourceFingerprint ?? defaultSourceFingerprint)(root);
    sourceSha256 = fingerprint;
  }
  const input: DagActivationInput = {
    root,
    projectId: policy?.projectId ?? sha256Hex(root),
    goal: orchestrator?.goal === null || orchestrator?.goal === undefined ? null : { objective: orchestrator.goal.objective, acceptance: orchestrator.goal.acceptance },
    orchestratorStatus: status.status,
    orchestratorReason: status.reason,
    takeover: {
      state: policy?.state ?? 'disabled',
      authorizationId: policy?.authorization.authorizationId ?? null,
      scopes: policy?.authorization.scope ?? [],
    },
    sourceSha256,
    planSha256: sha256Hex(canonicalJson(plan ?? null)),
    plan: { milestone: plan?.milestone ?? 'unknown', tasks: planTasks },
    sessions: environment.sessions ?? [],
    hostCapability: environment.hostCapability ?? null,
    hostDispatchAvailable: environment.hostDispatchAvailable ?? false,
    budgets: {
      maxConcurrency: orchestrator === null ? 1 : orchestrator.settings.max_concurrency,
      finiteCostBudget: orchestrator !== null && (orchestrator.settings.max_rounds !== null || orchestrator.settings.max_hours !== null || orchestrator.settings.max_total_tokens !== null),
      remainingRounds: orchestrator === null || orchestrator.settings.max_rounds === null ? null : Math.max(0, orchestrator.settings.max_rounds - orchestrator.run.round_count),
      remainingHours: orchestrator === null || orchestrator.settings.max_hours === null ? null : Math.max(0, orchestrator.settings.max_hours),
    },
  };
  const checked = evaluateDagActivationInput(input);
  return { input: checked.input ?? input, blockers: [...blockers, ...checked.blockers] };
}

export interface DagActivationRunner {
  /**
   * Performs one already-authorized DAG activation. The runner owns session
   * creation and the PM round bookkeeping; ANO only decides whether it may run.
   */
  activate(input: DagActivationInput, decision: DagActivationEvidence): Promise<{ ok: boolean; detail: string }>;
}

export interface DagActivationResult {
  readonly schema: 'ano.dag-activation-result/1';
  readonly verdict: DagActivationDecision['verdict'];
  readonly decision: DagActivationDecision | null;
  readonly decisionId: string | null;
  readonly blockers: DagActivationBlocker[];
  readonly activation: { ok: boolean; detail: string } | null;
  readonly limitations: readonly string[];
}

/**
 * Decide whether an existing DAG may start, and optionally let an explicit
 * runner perform it. Without a runner nothing is started and no state is
 * written: the decision is advice for the host workflow.
 */
export async function runDagActivation(
  environment: DagActivationEnvironment,
  options: { readonly model?: DagActivationModelAdapter; readonly now?: string; readonly ttlMs?: number; readonly runner?: DagActivationRunner } = {},
): Promise<DagActivationResult> {
  const now = options.now ?? environment.now ?? new Date().toISOString();
  const collected = await collectDagActivationInput(environment);
  const limitations = [
    'This decision never creates sessions, edits tasks, approves permissions, opens gates, publishes or performs a cutover.',
    'Activation advice only enables the existing PM DAG workflow; the host still owns session creation and human approval.',
  ] as const;
  if (collected.blockers.length > 0) {
    const decision: DagActivationDecision = {
      schema: 'ano.dag-activation-decision/1',
      verdict: 'hold',
      confidence: 'high',
      reasons: ['Activation stays disabled because the machine gates are not satisfied.'],
      blockers: collected.blockers,
      requiredHumanAction: 'Resolve the reported blockers, then request a fresh activation decision.',
    };
    return { schema: 'ano.dag-activation-result/1', verdict: 'hold', decision, decisionId: null, blockers: collected.blockers, activation: null, limitations };
  }
  const modelOptions: DagActivationModelOptions | undefined = options.model === undefined ? undefined : { adapter: options.model, now, ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }) };
  const evidence = await decideDagActivation(collected.input, modelOptions);
  if (evidence === null) {
    const blockers: DagActivationBlocker[] = [{ code: 'decision-invalid', detail: 'The activation input could not be parsed' }];
    return { schema: 'ano.dag-activation-result/1', verdict: 'hold', decision: null, decisionId: null, blockers, activation: null, limitations };
  }
  const parsedDecision = dagActivationDecisionSchema.parse(evidence.decision);
  if (parsedDecision.verdict !== 'activate' || options.runner === undefined) {
    return { schema: 'ano.dag-activation-result/1', verdict: parsedDecision.verdict, decision: parsedDecision, decisionId: evidence.decisionId, blockers: parsedDecision.blockers, activation: null, limitations };
  }
  const parsedInput = dagActivationInputSchema.parse(collected.input);
  assertDagActivationUsable(evidence, parsedInput, now);
  const activation = await options.runner.activate(parsedInput, evidence);
  return { schema: 'ano.dag-activation-result/1', verdict: 'activate', decision: parsedDecision, decisionId: evidence.decisionId, blockers: parsedDecision.blockers, activation, limitations };
}

export { parseDagActivationInput };
export type { ParsedDagActivationInput };
export function dagActivationPlanDigest(planPath: string): string {
  return createHash('sha256').update(readFileSync(planPath)).digest('hex');
}
