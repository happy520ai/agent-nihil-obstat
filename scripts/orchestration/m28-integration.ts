import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { assertProjectPath } from '../../src/core/paths.ts';
import { isSecretPath } from '../../src/core/project-scan.ts';
import { fingerprintProject, resolveProjectSourceScan } from '../../src/core/source-scan.ts';
import { compileContextPacket, type ContextPacket, type ContextSourceRef } from '../../src/context/context-compiler.ts';
import { replayLedger } from '../../src/ledger/replay.ts';
import { canonicalJson, type LedgerEvent } from '../../src/ledger/event.ts';
import { deriveMemoryProjection, Ledger } from '../../src/ledger/ledger.ts';
import { decidePromotion, validateEvidenceCandidate, type EvidenceCandidate, type EvidenceEntry } from '../../src/memory/evidence-candidate.ts';
import { validatePlanContract, type PlanContract, type PlanNode } from '../../src/orchestration/plan-contract.ts';
import type { OrchestrationPlan, TaskSnapshot } from './dag.ts';

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const MAX_CONTEXT_FILES = 128;
const MAX_CONTEXT_FILE_BYTES = 256 * 1024;
const CONTEXT_LIMITS = { maxItems: 50, maxCharsPerItem: 4_000, maxTotalChars: 20_000 } as const;
const TEXT_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.pyi', '.md', '.json', '.yaml', '.yml', '.toml', '.txt', '.sql', '.sh', '.bat', '.ps1', '.html', '.css']);

function normalizeProjectFile(root: string, value: string): string {
  const normalized = value.replaceAll('\\', '/').replace(/^\.\//u, '');
  try { assertProjectPath(normalized); }
  catch { throw new Error(`Context file is not a normalized project-relative path: ${value}`); }
  if (isSecretPath(normalized)) throw new Error(`Secret/key-material files are not eligible for task context: ${normalized}`);
  const absolute = resolve(root, normalized);
  try {
    const realRoot = realpathSync(root);
    const realFile = realpathSync(absolute);
    const relativePath = relative(realRoot, realFile);
    if (relativePath === '..' || relativePath.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || resolve(realRoot, relativePath) !== realFile) {
      throw new Error(`Context file resolves outside the project: ${value}`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('resolves outside the project')) throw error;
    // Missing declared files are retained in the task contract but have no source bytes to compile.
  }
  return normalized;
}

function addSource(sources: Map<string, ContextSourceRef>, source: ContextSourceRef): void {
  if (!sources.has(source.id)) sources.set(source.id, source);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function noteSource(event: LedgerEvent, projectId: string, scopedFiles: ReadonlySet<string>): ContextSourceRef | undefined {
  const payload = event.payload;
  const kind = payload.kind;
  const text = payload.text;
  const noteId = payload.note_id;
  if (typeof kind !== 'string' || typeof text !== 'string' || typeof noteId !== 'string') return undefined;
  const anchor = asRecord(payload.anchor);
  const file = typeof anchor?.file === 'string' ? anchor.file.replaceAll('\\', '/') : undefined;
  if (file !== undefined && !scopedFiles.has(file)) return undefined;
  const recordedAt = typeof payload.created_at === 'string' ? payload.created_at : undefined;
  // A ledger timestamp proves when a statement was recorded, not that its source
  // remains current; preserve the exact quote but do not claim source freshness.
  const sourceText = recordedAt === undefined ? text : `[Historical record; freshness against current source is unknown; recorded_at=${recordedAt}]\n${text}`;
  const contextKind: ContextSourceRef['kind'] = kind === 'decision' ? 'decision' : kind === 'pitfall' || kind === 'session_summary' ? 'unknown' : 'fact';
  return {
    id: `note-${noteId}`,
    projectId,
    kind: contextKind,
    ...(file === undefined ? {} : { file }),
    text: sourceText,
    digest: sha256(sourceText),
  };
}

function memorySource(
  event: LedgerEvent,
  ref: string,
  status: string,
  supersededBy: string | null,
  projectId: string,
  scopedFiles: ReadonlySet<string>,
): ContextSourceRef | undefined {
  let record: Record<string, unknown> | undefined;
  if (event.kind === 'memory.revised') record = asRecord(event.payload.record);
  else if (event.kind === 'memory.conflict.resolved') record = asRecord(asRecord(event.payload.outcome)?.record);
  if (!record || typeof record.text !== 'string' || typeof record.kind !== 'string') return undefined;
  const anchor = asRecord(record.anchor);
  const file = typeof anchor?.file === 'string' ? anchor.file.replaceAll('\\', '/') : undefined;
  if (file !== undefined && !scopedFiles.has(file)) return undefined;
  const effectiveTo = event.payload.effective_to;
  const outcome = asRecord(event.payload.outcome);
  const actualEffectiveTo = effectiveTo ?? outcome?.effective_to;
  const expiresAt = typeof actualEffectiveTo === 'string' ? actualEffectiveTo : undefined;
  const isConflict = status === 'conflicted';
  const historical = status === 'superseded' || status === 'retracted';
  const text = historical ? `[Historical governed memory (${status}); not a current instruction]\n${record.text}` : record.text;
  const kind: ContextSourceRef['kind'] = isConflict ? 'conflict'
    : historical || record.kind === 'pitfall' ? 'unknown'
      : record.kind === 'decision' ? 'decision' : 'fact';
  return {
    id: `memory-${ref}`,
    projectId,
    kind,
    ...(file === undefined ? {} : { file }),
    text,
    digest: sha256(text),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(supersededBy === null ? {} : { supersededBy: `memory-${supersededBy}` }),
  };
}

/** Compile a bounded, task-scoped packet from the scheduler's real PM and ANO event snapshots. */
export function compileTaskContext(options: {
  readonly root: string;
  readonly projectId: string;
  readonly task: TaskSnapshot;
  readonly plan: OrchestrationPlan;
  readonly tasks: readonly TaskSnapshot[];
  readonly events: readonly LedgerEvent[];
  readonly now: string;
  readonly limits?: { readonly maxItems?: number; readonly maxCharsPerItem?: number; readonly maxTotalChars?: number };
}): ContextPacket {
  const { root, projectId, task, plan, tasks, events, now } = options;
  const files = [...new Set(task.files.map((file) => normalizeProjectFile(root, file)))];
  if (files.length > MAX_CONTEXT_FILES) throw new Error(`Task ${task.id} exceeds the ${MAX_CONTEXT_FILES}-file context bound`);
  const dependencies = [...new Set((plan.tasks[task.id]?.depends_on ?? [])
    .flatMap((id) => tasks.find((candidate) => candidate.id === id)?.files ?? [])
    .map((file) => normalizeProjectFile(root, file)))];
  if (dependencies.length > MAX_CONTEXT_FILES) throw new Error(`Task ${task.id} exceeds the ${MAX_CONTEXT_FILES}-file dependency-context bound`);
  const scopedFiles = new Set([...files, ...dependencies]);
  const sources = new Map<string, ContextSourceRef>();
  const projection = deriveMemoryProjection(events.map((event) => ({ event, segment: 'read-only-context' })));
  const eventById = new Map(events.map((event) => [event.id, event]));

  for (const event of events) {
    if (event.kind === 'note.recorded') {
      const source = noteSource(event, projectId, scopedFiles);
      if (source) addSource(sources, source);
    }
  }
  for (const record of projection.records.values()) {
    if (record.origin !== 'governed' || record.kind === 'note.recorded') continue;
    const event = eventById.get(record.ref);
    if (!event) continue;
    const source = memorySource(event, record.ref, record.status, record.supersededBy, projectId, scopedFiles);
    if (source) addSource(sources, source);
  }

  for (const dependencyId of plan.tasks[task.id]?.depends_on ?? []) {
    const dependency = tasks.find((candidate) => candidate.id === dependencyId);
    if (!dependency || dependency.status !== 'done') continue;
    const text = `Accepted dependency ${dependency.id}: ${dependency.title}. Result: ${dependency.result_note}. Verification: ${dependency.verification}.`;
    addSource(sources, { id: `task-${sha256(dependency.id).slice(0, 48)}`, projectId, kind: 'fact', text, digest: sha256(text) });
  }

  const fileSnapshots: { readonly file: string; readonly digest: string; readonly text?: string }[] = [];
  for (const file of files) {
    if (!TEXT_EXTENSIONS.has(extname(file).toLowerCase())) continue;
    const absolute = resolve(root, file);
    let size: number;
    try { size = statSync(absolute).size; }
    catch { fileSnapshots.push({ file, digest: 'missing' }); continue; }
    try {
      const actualPath = realpathSync(absolute);
      const actualRoot = realpathSync(root);
      const pathFromRoot = relative(actualRoot, actualPath);
      if (pathFromRoot === '..' || pathFromRoot.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) throw new Error(`Context file resolves outside the project: ${file}`);
      if (size > MAX_CONTEXT_FILE_BYTES) {
        fileSnapshots.push({ file, digest: `oversize:${size}` });
        continue;
      }
      const text = readFileSync(actualPath, 'utf8');
      fileSnapshots.push({ file, digest: sha256(text), text });
    } catch (error) {
      if (error instanceof Error && error.message.includes('resolves outside the project')) throw error;
      fileSnapshots.push({ file, digest: 'unreadable' });
    }
  }
  const baselineDigest = sha256(canonicalJson(fileSnapshots.map(({ file, digest }) => ({ file, digest }))));
  for (const file of fileSnapshots) {
    const text = file.text ?? `Declared project file ${file.file} exceeds the context compiler's ${MAX_CONTEXT_FILE_BYTES}-byte source limit; inspect it through the normal project workflow.`;
    addSource(sources, {
      id: `source-${sha256(file.file).slice(0, 48)}`,
      projectId,
      kind: 'structure',
      file: file.file,
      text,
      digest: sha256(text),
      snapshotDigest: baselineDigest,
    });
  }
  if (sources.size > 10_000) throw new Error(`Task ${task.id} context source count exceeds the compiler's hard limit`);
  return compileContextPacket({
    projectId,
    taskId: task.id,
    scopeFiles: files,
    dependencies,
    sources: [...sources.values()],
    now,
    baselineDigest,
    limits: options.limits ?? CONTEXT_LIMITS,
  });
}

/** Bind a M28 versioned plan to the existing scheduler DAG and task file scopes. */
export function validatePlanContractForScheduler(contractValue: unknown, plan: OrchestrationPlan, tasks: readonly TaskSnapshot[]): PlanContract {
  const contract = validatePlanContract(contractValue);
  if (contract.milestone !== plan.milestone) throw new Error(`Plan contract milestone ${contract.milestone} does not match scheduler plan ${plan.milestone}`);
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const contractIds = Object.keys(contract.nodes).sort();
  const planIds = Object.keys(plan.tasks).sort();
  if (contractIds.length !== planIds.length || contractIds.some((id, index) => id !== planIds[index])) {
    throw new Error('Plan contract node ids must exactly match the scheduler plan task ids');
  }
  for (const id of planIds) {
    const node = contract.nodes[id]!;
    const task = taskById.get(id);
    if (!task) throw new Error(`Plan contract node ${id} has no PM task snapshot`);
    const declaredDependencies = [...new Set(plan.tasks[id]!.depends_on)].sort();
    const contractDependencies = [...new Set(node.dependencies)].sort();
    if (declaredDependencies.length !== contractDependencies.length || declaredDependencies.some((dependency, index) => dependency !== contractDependencies[index])) {
      throw new Error(`Plan contract dependencies for ${id} do not match the scheduler plan`);
    }
    const taskFiles = [...new Set(task.files.map((file) => file.replaceAll('\\', '/')))].sort();
    const contractFiles = [...new Set(node.owned_files.map((file) => file.replaceAll('\\', '/')))].sort();
    if (taskFiles.length !== contractFiles.length || taskFiles.some((file, index) => file !== contractFiles[index])) {
      throw new Error(`Plan contract owned_files for ${id} do not match the PM task files`);
    }
    const objectiveMatchesTask = node.objective === task.detail || node.objective === task.title;
    if (!objectiveMatchesTask) throw new Error(`Plan contract objective for ${id} must exactly match the PM task title or detail`);
    const acceptedId = node.acceptance.find((condition) => condition.command === 'pm.task.accepted')?.expected;
    if (acceptedId !== id) throw new Error(`Plan contract node ${id} requires acceptance command "pm.task.accepted" with expected task id ${id}`);
    const outputsMatchTask = node.deliverables.includes(`pm-task:${id}`) && node.deliverables.includes(`quality-report:${id}`);
    if (!outputsMatchTask) throw new Error(`Plan contract node ${id} must declare deliverables pm-task:${id} and quality-report:${id}`);
    if (!Number.isSafeInteger(node.budget.max_attempts) || (node.budget.max_attempts ?? 0) < 1) {
      throw new Error(`Plan contract node ${id} requires a positive integer max_attempts budget for scheduler enforcement`);
    }
    if (node.budget.max_duration_ms != null || node.budget.max_tokens != null || node.budget.max_cost_minor_units != null) {
      throw new Error(`Plan contract node ${id} declares duration/token/cost budgets that the current host scheduler cannot enforce; remove them or use a supported execution adapter`);
    }
  }
  return contract;
}

/**
 * Validate a contract against the scheduler inputs. A genesis contract is the
 * only scheduler-eligible form for now: executing a bumped plan would require a
 * human-owned review + re-approval workflow that this read-only scheduler does
 * not have, so a non-zero version fails closed rather than silently trusting
 * the caller's claim that the change was reviewed.
 */
export function validateSchedulerContractInput(options: {
  readonly contractPath: string;
  readonly plan: OrchestrationPlan;
  readonly tasks: readonly TaskSnapshot[];
}): PlanContract {
  const contract = validatePlanContractForScheduler(JSON.parse(readFileSync(options.contractPath, 'utf8')) as unknown, options.plan, options.tasks);
  if (contract.version !== 0) {
    throw new Error(`Plan contract version ${contract.version} cannot be scheduled: this scheduler has no human-reviewed plan-change approval path yet`);
  }
  return contract;
}

export function planNodeByTask(contract: PlanContract): ReadonlyMap<string, PlanNode> {
  return new Map(Object.entries(contract.nodes));
}

export interface CandidatePromotionInput {
  readonly taskId: string;
  readonly claim: string;
  readonly applicability: string;
  readonly evidenceId: string;
  readonly reviewerId: string;
  readonly sourceFile: string;
  readonly now: string;
}

export function candidateProjectScope(root: string): string {
  return `ano-${sha256(resolve(root)).slice(0, 32)}`;
}

export async function currentProjectSourceFingerprint(root: string): Promise<string> {
  const scan = await resolveProjectSourceScan(root);
  const current = await fingerprintProject(root, scan);
  if (current.status !== 'ok' || current.degraded.length > 0) throw new Error('Current project source fingerprint is degraded; refusing to review Gate evidence');
  return current.hash;
}

/** Prepare and review a candidate against one already-recorded Gate execution; never persists or promotes it. */
export async function reviewTaskEvidenceCandidate(root: string, input: CandidatePromotionInput): Promise<{
  candidate: EvidenceCandidate;
  evidence: EvidenceEntry[];
  decision: ReturnType<typeof decidePromotion>;
}> {
  const projectRoot = resolve(root);
  const sourceFile = normalizeProjectFile(projectRoot, input.sourceFile);
  const scope = candidateProjectScope(projectRoot);
  const ledgerDir = join(projectRoot, '.ano', 'ledger');
  const replay = replayLedger(ledgerDir);
  const events = replay.entries.map((entry) => entry.event);
  const taskEvent = events.find((event) => event.kind === 'task.created' && event.payload.task_id === input.taskId);
  if (!taskEvent) throw new Error(`Unknown task ${input.taskId}`);
  const taskFiles = taskEvent.payload.declared_files;
  if (!Array.isArray(taskFiles) || !taskFiles.includes(sourceFile)) throw new Error(`Candidate source ${sourceFile} is outside task ${input.taskId}'s declared files`);
  const evidenceEvent = events.find((event) => event.kind === 'evidence.recorded' && asRecord(event.payload.evidence)?.id === input.evidenceId);
  if (!evidenceEvent) throw new Error(`Gate evidence ${input.evidenceId} is not present in this project's committed ledger`);
  const record = asRecord(evidenceEvent.payload.evidence)!;
  if (evidenceEvent.payload.task_id !== input.taskId) throw new Error(`Gate evidence ${input.evidenceId} belongs to a different task`);
  const evidenceId = record.id;
  const verification = asRecord(record.verification);
  const verdict = asRecord(verification?.verdict);
  if (evidenceId !== input.evidenceId || record.ok !== true || verdict?.status !== 'done'
    || verdict.evidenceId !== input.evidenceId || verdict.taskId !== input.taskId
    || verification?.task_id !== input.taskId || !Array.isArray(evidenceEvent.payload.test_files)
    || !Array.isArray(verification.test_files)
    || canonicalJson(evidenceEvent.payload.test_files) !== canonicalJson(verification.test_files)) {
    throw new Error(`Gate evidence ${input.evidenceId} is not a successful, task-bound done verdict`);
  }
  const sourceSha256 = record.sourceFingerprint;
  const artifactSha256 = record.outputDigest;
  const startedAt = record.startedAt;
  const finishedAt = record.finishedAt;
  if (typeof sourceSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(sourceSha256)
    || typeof artifactSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(artifactSha256)
    || typeof startedAt !== 'string' || typeof finishedAt !== 'string') {
    throw new Error(`Gate evidence ${input.evidenceId} lacks valid source/artifact execution bindings`);
  }
  // The evidence row alone is not proof the task was accepted: the local ANO
  // projection must also show this exact task completed through this Gate id.
  const ledger = await Ledger.open(projectRoot, { lockTimeoutMs: 120_000 });
  try {
    const task = ledger.getTask(input.taskId);
    const taskVerdict = asRecord(task?.verdict);
    if (task?.status !== 'done' || taskVerdict?.evidenceId !== input.evidenceId || taskVerdict.taskId !== input.taskId) {
      throw new Error(`Task ${input.taskId} is not completed by Gate evidence ${input.evidenceId} in the ANO task projection`);
    }
  } finally { ledger.close(); }
  if (sourceSha256 !== await currentProjectSourceFingerprint(projectRoot)) throw new Error('Gate evidence source fingerprint is stale; rerun verification before reviewing this candidate');
  const executedBy = evidenceEvent.actor;
  if (Date.parse(finishedAt) < Date.parse(startedAt)) throw new Error(`Gate evidence ${input.evidenceId} has invalid execution timestamps`);
  const execution = { executionId: input.evidenceId, sourceSha256, artifactSha256, at: finishedAt };
  const payload = canonicalJson({
    projectScope: scope,
    evidenceId: input.evidenceId,
    taskId: input.taskId,
    testFiles: evidenceEvent.payload.test_files ?? [],
    argv: record.argv ?? null,
    cwd: record.cwd ?? null,
    sourceFingerprint: sourceSha256,
    outputDigest: artifactSha256,
    verdict: { level: verdict.level, freshness: verdict.freshness },
  });
  const evidence: EvidenceEntry[] = [{
    id: input.evidenceId,
    projectScope: scope,
    file: sourceFile,
    payload,
    digest: sha256(payload),
    observedAt: finishedAt,
    contradicting: false,
    execution,
  }];
  const candidate = validateEvidenceCandidate({
    text: input.claim,
    scope,
    source: { file: sourceFile },
    applicability: input.applicability,
    evidenceIds: [input.evidenceId],
    verifier: { id: executedBy, execution },
    observedAt: finishedAt,
  }, input.now);
  // The ledger has no governed-memory peer operand for a new candidate, so an
  // explicit conflictsWith declaration must fail closed instead of inventing a
  // peer set. An empty explicit set is honest: the caller declared no peer graph.
  // `executedBy` is the ledger actor that recorded the Gate evidence event, not
  // an authenticated human identity. The promotion contract therefore only
  // proves "reviewer string != recording actor"; the caller must treat a
  // promote=true result as a recommendation, not as identity attestation.
  const decision = decidePromotion(candidate, evidence, { reviewerId: input.reviewerId }, { now: input.now, peers: [] });
  return { candidate, evidence, decision };
}
