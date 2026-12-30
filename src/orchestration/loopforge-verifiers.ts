import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { canonicalJson, sha256Hex } from '../connect/canonical.ts';
import type {
  HostAcceptance,
  HostAcceptanceVerifier,
  HostApiEvidence,
  HostCapabilityEvidenceVerifier,
  HostExecutionObservation,
  HostExecutionReceipt,
} from './host-executor.ts';

export const LOOPFORGE_PROBE_ARTIFACT_SCHEMA = 'ano.loopforge-runtime-probe/1' as const;
export const LOOPFORGE_ACCEPTANCE_REPORT_SCHEMA = 'ano.loopforge-acceptance-report/1' as const;

const DIGEST_PATTERN = /^[a-f0-9]{64}$/u;
const REQUIRED_PROBE_OPERATIONS = ['create', 'dispatch', 'observe', 'cancel', 'permissionBridge'] as const;
type ProbeOperation = (typeof REQUIRED_PROBE_OPERATIONS)[number];
type JsonRecord = Record<string, unknown>;

export interface LoopForgeArtifactOptions {
  /** Optional directory used to resolve relative artifact references. */
  readonly artifactRoot?: string;
}

export interface LoopForgeAcceptanceReport extends JsonRecord {
  readonly schema: typeof LOOPFORGE_ACCEPTANCE_REPORT_SCHEMA;
  readonly status: 'success';
  readonly taskId: string;
  readonly executionId: string;
  readonly planDigest: string;
  readonly sourceDigest: string;
  readonly verifierId: string;
  readonly executorId: string;
  readonly createdAt: string;
  readonly observation: JsonRecord;
  readonly receipt: JsonRecord;
}

export interface LoopForgeAcceptance extends HostAcceptance {
  /** Path to the independent report JSON artifact. */
  readonly reportReference: string;
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function digest(value: unknown): value is string {
  return typeof value === 'string' && DIGEST_PATTERN.test(value);
}

function readArtifact(reference: string, options: LoopForgeArtifactOptions): unknown | null {
  if (!nonEmpty(reference) || reference.includes('://')) return null;
  const root = resolve(options.artifactRoot ?? process.cwd());
  let realRoot: string | null = null;
  if (options.artifactRoot !== undefined) {
    try {
      realRoot = realpathSync(root);
      if (!statSync(realRoot).isDirectory()) return null;
    } catch {
      return null;
    }
  }
  const candidate = isAbsolute(reference) ? resolve(reference) : resolve(root, reference);
  let path: string;
  try {
    path = realpathSync(candidate);
    if (!statSync(path).isFile()) return null;
  } catch {
    return null;
  }
  if (realRoot !== null) {
    const relativePath = relative(realRoot, path);
    if (relativePath.startsWith('..') || isAbsolute(relativePath)) return null;
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

function operationSucceeded(value: unknown): boolean {
  if (value === true) return true;
  if (!isRecord(value)) return false;
  return value['success'] === true || value['ok'] === true || value['status'] === 'success' || value['status'] === 'succeeded';
}

function operationsFromArtifact(artifact: JsonRecord): Map<string, unknown> {
  const value = artifact['operations'] ?? artifact['checks'] ?? artifact['capabilities'];
  const result = new Map<string, unknown>();
  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) result.set(key, entry);
    return result;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (!isRecord(entry) || !nonEmpty(entry['name'])) continue;
      result.set(entry['name'], entry);
    }
  }
  return result;
}

/**
 * Verify runtime-probe evidence by opening the referenced JSON artifact. A
 * syntactically plausible reference or a string saying "success" is never
 * enough: the artifact must exist, parse, identify LoopForge and record all
 * five required probe operations as successful.
 */
export function createLoopForgeCapabilityEvidenceVerifier(
  options: LoopForgeArtifactOptions = {},
): HostCapabilityEvidenceVerifier {
  return (input: { readonly provider: string; readonly authorizationScope: string; readonly evidence: HostApiEvidence }): boolean => {
    if (input.evidence.kind !== 'runtime-probe' || input.provider !== 'loopforge') return false;
    const artifact = readArtifact(input.evidence.reference, options);
    if (!isRecord(artifact)) return false;
    if (artifact['schema'] !== LOOPFORGE_PROBE_ARTIFACT_SCHEMA) return false;
    if (artifact['status'] !== 'success') return false;
    if (artifact['provider'] !== input.provider) return false;
    if (artifact['authorizationScope'] !== input.authorizationScope) return false;
    const observedAt = artifact['observedAt'];
    if (observedAt !== undefined && observedAt !== input.evidence.observedAt) return false;
    const operations = operationsFromArtifact(artifact);
    return REQUIRED_PROBE_OPERATIONS.every(operation => operationSucceeded(operations.get(operation)));
  };
}

function reportString(report: JsonRecord, field: string): string | null {
  return nonEmpty(report[field]) ? report[field] : null;
}

function sameDigest(report: JsonRecord, field: string, expected: string): boolean {
  const value = report[field];
  return digest(value) && value === expected;
}

function nestedDigest(report: JsonRecord, section: string, field: string, expected: string): boolean {
  const value = report[section];
  return isRecord(value) && sameDigest(value, field, expected);
}

function reportDigest(report: JsonRecord): string {
  return sha256Hex(canonicalJson(report));
}

function reportReference(acceptance: HostAcceptance): string | null {
  const value = (acceptance as HostAcceptance & { readonly reportReference?: unknown }).reportReference;
  return nonEmpty(value) ? value : null;
}

/**
 * Verify a LoopForge acceptance report independently of the executor. The
 * report is a separate JSON artifact whose canonical digest is bound by the
 * HostAcceptance record; task, execution, plan and source bindings are checked
 * against both the receipt and the observation.
 */
export function createLoopForgeAcceptanceVerifier(
  options: LoopForgeArtifactOptions = {},
): HostAcceptanceVerifier {
  return (input: { readonly receipt: HostExecutionReceipt; readonly observation: HostExecutionObservation; readonly acceptance: HostAcceptance }): boolean => {
    const reference = reportReference(input.acceptance);
    if (reference === null || !digest(input.acceptance.reportDigest)) return false;
    const raw = readArtifact(reference, options);
    if (!isRecord(raw)) return false;
    const report = raw;
    if (report['schema'] !== LOOPFORGE_ACCEPTANCE_REPORT_SCHEMA || report['status'] !== 'success') return false;
    if (reportDigest(report) !== input.acceptance.reportDigest) return false;

    const reportCreatedAt = reportString(report, 'createdAt');
    if (reportCreatedAt === null || reportCreatedAt !== input.acceptance.reportCreatedAt) return false;
    if (Number.isNaN(Date.parse(reportCreatedAt))) return false;
    const taskId = reportString(report, 'taskId');
    const executionId = reportString(report, 'executionId');
    const verifierId = reportString(report, 'verifierId');
    const executorId = reportString(report, 'executorId');
    if (taskId !== input.receipt.taskId || executionId !== input.receipt.executionId) return false;
    if (verifierId === null || executorId === null || verifierId === executorId) return false;
    if (verifierId !== input.acceptance.verifierId || executorId !== input.receipt.executorId || executorId !== input.observation.executorId) return false;
    if (input.acceptance.verifierId === input.observation.executorId) return false;
    if (!sameDigest(report, 'planDigest', input.receipt.planDigest) || !sameDigest(report, 'sourceDigest', input.receipt.sourceDigest)) return false;
    if (input.acceptance.planDigest !== input.receipt.planDigest || input.acceptance.sourceDigest !== input.receipt.sourceDigest) return false;
    if (input.observation.executionId !== input.receipt.executionId || input.observation.state !== 'succeeded') return false;
    if (input.observation.planDigest !== input.receipt.planDigest || input.observation.sourceDigest !== input.receipt.sourceDigest) return false;
    if (!nestedDigest(report, 'observation', 'planDigest', input.observation.planDigest) || !nestedDigest(report, 'observation', 'sourceDigest', input.observation.sourceDigest)) return false;
    if (!nestedDigest(report, 'receipt', 'planDigest', input.receipt.planDigest) || !nestedDigest(report, 'receipt', 'sourceDigest', input.receipt.sourceDigest)) return false;
    const reportObservation = report['observation'];
    const reportReceipt = report['receipt'];
    if (!isRecord(reportObservation) || !isRecord(reportReceipt)) return false;
    if (reportObservation['executionId'] !== input.observation.executionId || reportObservation['state'] !== 'succeeded') return false;
    if (reportReceipt['taskId'] !== input.receipt.taskId || reportReceipt['executionId'] !== input.receipt.executionId) return false;
    return true;
  };
}

export function createLoopForgeAcceptanceVerifierForReport(
  reportReferenceValue: string,
  options: LoopForgeArtifactOptions = {},
): HostAcceptanceVerifier {
  const verifier = createLoopForgeAcceptanceVerifier(options);
  return input => verifier({
    ...input,
    acceptance: { ...input.acceptance, reportReference: reportReferenceValue } as LoopForgeAcceptance,
  });
}

export const LOOPFORGE_REQUIRED_PROBE_OPERATIONS: readonly ProbeOperation[] = REQUIRED_PROBE_OPERATIONS;
