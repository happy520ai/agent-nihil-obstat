import { canonicalJson } from '../core/canonical.ts';
import type { LedgerEvidence, LedgerTask } from '../ledger/ledger.ts';
import { GO_TARGET_NAMES, targetParts, type GoTargetName } from '../structure/go-target.ts';
import { recordedEvidenceSchema, type StoredVerification } from './recorded-evidence.ts';
import { evidenceSchema } from './types.ts';
import type { Evidence, TaskVerdict } from './types.ts';

/** The complete matrix required for an aggregate T1 result. */
export const REQUIRED_TARGETS = GO_TARGET_NAMES;

/** JSON-compatible scope fields compared canonically across target records. */
export type TargetMatrixJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly TargetMatrixJsonValue[]
  | { readonly [key: string]: TargetMatrixJsonValue };

/** Identity shared by every per-target run in one aggregate. */
export interface TargetMatrixIdentity {
  readonly taskId: string;
  readonly sourceFingerprint: string;
  readonly scanIdentity: TargetMatrixJsonValue;
  readonly matrixIdentity: TargetMatrixJsonValue;
}

function portableScan(scan: StoredVerification['scan']): string {
  if (!scan) return '{}';
  // Checkout paths are host-local. The persisted descriptor already expresses
  // every source root relative to git_root; retain all its other constraints.
  const { git_root: _root, ...scope } = scan;
  return canonicalJson(scope);
}

export function matrixIdentityFor(task: LedgerTask, sourceFingerprint: string, scan: StoredVerification['scan'], id: string): TargetMatrixIdentity {
  return {
    taskId: task.id,
    sourceFingerprint,
    scanIdentity: portableScan(scan),
    matrixIdentity: {
      id, targets: [...REQUIRED_TARGETS], cgoEnabled: '0', minimum: 'T1', unknown: 'strict',
      declared: [...task.declaredFiles].sort(),
      owned: (task.ownedFiles ?? []).map(({ path, sha256 }) => ({ path, sha256 }))
        .sort((a, b) => Buffer.from(a.path).compare(Buffer.from(b.path))),
    },
  };
}

/** Only project complete Gate records. A raw execution is not a target verdict. */
export function recordedTargets(records: LedgerEvidence[], task: LedgerTask, matrixId: string): RecordedTargetMatrixEvidence[] {
  const targets: RecordedTargetMatrixEvidence[] = [];
  for (const record of records) {
    const raw = record.evidence.verification;
    if (!raw || typeof raw !== 'object' || !('target_matrix_id' in raw) || raw.target_matrix_id !== matrixId) continue;
    const parsed = recordedEvidenceSchema.safeParse(record.evidence);
    if (!parsed.success) throw new Error(`Invalid target matrix evidence ${record.id}`);
    const { verification, ...evidence } = parsed.data;
    const verdict = verification.target_verdict;
    const target = verification.go_target;
    const identity = matrixIdentityFor(task, evidence.sourceFingerprint, verification.scan, matrixId);
    if (!verdict || !target || verdict.targetMatrix !== undefined
      || verification.task_id !== record.taskId || verification.evidence_id !== record.id
      || verification.graph_revision !== evidence.graphRevision
      || verification.go_target_proof !== evidence.environment.goTargetProofSha256
      || verification.active_files_sha256 !== evidence.environment.goActiveFilesSha256
      || canonicalJson(verification.policy) !== canonicalJson(verdict.policy)
      || canonicalJson(verification.test_files) !== canonicalJson(record.testFiles)
      || verification.target_matrix_identity !== canonicalJson(identity)) {
      throw new Error(`Inconsistent target matrix binding for evidence ${record.id}`);
    }
    targets.push({ target, ledgerRecord: record, identity, evidence, verdict });
  }
  return targets;
}

/** Gate fields needed to prove that a recorded run reached a fresh T1 verdict. */
export type TargetMatrixEvidenceVerdict = Pick<
  TaskVerdict,
  'taskId' | 'status' | 'level' | 'evidenceId' | 'sourceFingerprint' | 'graphRevision' | 'freshness' | 'policy' | 'blastRadius'
>;

/**
 * Normalized projection of one recorded ledger evidence row. The owning task and
 * evidence id come from the ledger row; the execution and Gate verdict are the
 * corresponding recorded values. `identity` carries the per-target matrix scope.
 */
export interface RecordedTargetMatrixEvidence {
  readonly target: string;
  readonly ledgerRecord: Pick<LedgerEvidence, 'id' | 'taskId'>;
  readonly identity: TargetMatrixIdentity;
  readonly evidence: Evidence;
  readonly verdict: TargetMatrixEvidenceVerdict;
}

export type TargetMatrixTargetStatus = 'passed' | 'missing' | 'failed' | 'stale' | 'ambiguous';

export interface TargetMatrixTargetResult {
  readonly target: GoTargetName;
  readonly status: TargetMatrixTargetStatus;
  readonly evidenceId?: string;
  readonly reasons: string[];
}

export interface TargetMatrixResult {
  readonly taskId: string;
  readonly sourceFingerprint: string;
  readonly status: 'done' | 'blocked';
  readonly level: 'T1' | 'none';
  readonly requiredTargets: GoTargetName[];
  readonly targets: TargetMatrixTargetResult[];
  readonly reasons: string[];
}

function sameIdentity(left: TargetMatrixIdentity, right: TargetMatrixIdentity): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function passingExecution(evidence: Evidence): boolean {
  const tests = evidence.counts.tests ?? 0;
  return evidence.ok
    && evidence.exitCode === 0
    && evidence.signal === null
    && !evidence.timedOut
    && evidence.error === undefined
    && tests > 0
    && (evidence.counts.pass ?? 0) === tests
    && (evidence.counts.fail ?? 0) === 0
    && (evidence.counts.skipped ?? 0) === 0
    && (evidence.counts.todo ?? 0) === 0
    && (evidence.counts.cancelled ?? 0) === 0
    && (evidence.counts.build ?? 0) === 0;
}

function targetResult(
  target: GoTargetName,
  status: TargetMatrixTargetStatus,
  reasons: readonly string[],
  evidenceId?: string,
): TargetMatrixTargetResult {
  return {
    target,
    status,
    ...(evidenceId !== undefined ? { evidenceId } : {}),
    reasons: [...reasons],
  };
}

function evaluateTarget(
  target: GoTargetName,
  expected: TargetMatrixIdentity,
  records: readonly RecordedTargetMatrixEvidence[],
): TargetMatrixTargetResult {
  const candidates = records.filter((record) => record.target === target);
  if (candidates.length === 0) {
    return targetResult(target, 'missing', ['no recorded evidence for required target']);
  }

  const matchingIdentity = candidates.filter((record) => sameIdentity(record.identity, expected));
  if (matchingIdentity.length === 0) {
    return targetResult(target, 'stale', ['recorded evidence has a different task, source, scan, or matrix identity']);
  }

  const matchingTask = matchingIdentity.filter((record) => record.ledgerRecord.taskId === expected.taskId);
  if (matchingTask.length === 0) {
    return targetResult(target, 'stale', ['ledger evidence belongs to a different task']);
  }
  if (matchingTask.length > 1) {
    return targetResult(target, 'ambiguous', ['multiple recorded evidence rows match the same target identity']);
  }

  const record = matchingTask[0]!;
  const parsedEvidence = evidenceSchema.safeParse(record.evidence);
  if (!parsedEvidence.success) {
    return targetResult(target, 'failed', ['recorded execution evidence is invalid'], record.ledgerRecord.id);
  }
  const evidence = parsedEvidence.data;
  const verdict = record.verdict;

  if (record.ledgerRecord.id !== evidence.id
    || verdict.taskId !== expected.taskId
    || verdict.sourceFingerprint !== expected.sourceFingerprint
    || evidence.sourceFingerprint !== expected.sourceFingerprint
    || verdict.graphRevision !== evidence.graphRevision
    || verdict.evidenceId !== evidence.id) {
    return targetResult(target, 'stale', ['recorded evidence does not bind to the expected task, source, graph, or evidence id'], evidence.id);
  }
  if (verdict.freshness.status !== 'fresh' || verdict.freshness.stale !== 0) {
    return targetResult(target, 'stale', ['recorded target verdict is not fresh'], evidence.id);
  }
  const { goos, goarch } = targetParts(target);
  const env = evidence.environment;
  if (env.goTarget !== target || !env.go || !env.goSha256 || !env.goTargetProofSha256 || !env.goActiveFilesSha256
    || env.platform !== (goos === 'windows' ? 'win32' : goos) || env.arch !== (goarch === 'amd64' ? 'x64' : goarch)
    || evidence.argv[0] !== env.go || evidence.argv[1] !== 'test'
    || evidence.argv.at(-2) !== '-json' || evidence.argv.at(-1) !== '-count=1') {
    return targetResult(target, 'failed', ['execution does not bind the native Go target proof'], evidence.id);
  }
  if (verdict.status !== 'done' || verdict.level !== 'T1' || verdict.policy.minimum !== 'T1'
    || verdict.policy.unknown !== 'strict' || verdict.blastRadius.uncovered.length > 0) {
    return targetResult(target, 'failed', ['recorded target verdict is not a passing T1 result'], evidence.id);
  }
  if (!passingExecution(evidence)) {
    return targetResult(target, 'failed', ['recorded target execution did not pass all tests'], evidence.id);
  }
  return targetResult(target, 'passed', [], evidence.id);
}

/**
 * Aggregate only evidence recorded for the exact requested task/source/scan/
 * matrix identity. Every required target must have one fresh, successful T1 run.
 */
export function aggregateTargetMatrix(
  expected: TargetMatrixIdentity,
  records: readonly RecordedTargetMatrixEvidence[],
): TargetMatrixResult {
  const targets = REQUIRED_TARGETS.map((target) => evaluateTarget(target, expected, records));
  const unexpectedTargets = [...new Set(records
    .map((record) => record.target)
    .filter((target) => !(REQUIRED_TARGETS as readonly string[]).includes(target)))].sort();
  const reasons = [
    ...targets.flatMap((result) => result.reasons.map((reason) => `${result.target}: ${reason}`)),
    ...unexpectedTargets.map((target) => `unsupported target: ${target}`),
  ];
  const passedIds = targets.filter((row) => row.status === 'passed').map((row) => row.evidenceId);
  if (new Set(passedIds).size !== passedIds.length) reasons.push('one evidence id cannot certify multiple targets');
  const status = reasons.length === 0 ? 'done' : 'blocked';
  return {
    taskId: expected.taskId,
    sourceFingerprint: expected.sourceFingerprint,
    status,
    level: status === 'done' ? 'T1' : 'none',
    requiredTargets: [...REQUIRED_TARGETS],
    targets,
    reasons,
  };
}
