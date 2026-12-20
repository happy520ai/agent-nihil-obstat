import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyContextDraft, type ContextVerifyReport } from '../../src/memory/context-verify.ts';
import { probe, type ProbeCandidate, type ProbeCandidateSource } from '../../src/memory/probe.ts';
import {
  ANCHOR_PROBE_REQUEST_SCHEMA_VERSION,
  type AnchorProbeResponse,
  type AnchorProbeSnapshot,
} from '../../src/memory/probe-contract.ts';

export const DSH_FACT_KEY = 'client.dsh.identity';
export const DSH_DOCUMENTS = [
  'docs/evidence/client-unknowns.md',
  'docs/evidence/client-deepseek-harness.md',
] as const;

const DEMO_SCOPE = 'dsh-document-conflict-demo';
const DEMO_NOW = '2026-12-20T00:00:00.000Z';
const DEMO_EXPIRES = '2027-01-20T00:00:00.000Z';
const DEMO_BUDGET = { max_candidates: 16, max_nodes: 16, max_depth: 4 } as const;

type ParsedDocument = {
  readonly path: string;
  readonly date: string;
  readonly task: string;
  readonly excerpt: string;
  readonly text: string;
};

type Decision = {
  readonly decision: 'REFUSE' | 'NEEDS_REVIEW';
  readonly reason: 'unresolved_conflict' | 'missing_evidence' | 'semantic_support_unknown';
  readonly verifier_status: ContextVerifyReport['status'];
  readonly violations: readonly string[];
};

type ProbeView = Pick<AnchorProbeResponse, 'coverage_gate' | 'active_evidence' | 'deprecated_tombstones' | 'conflicts' | 'gaps' | 'untrusted'>;

export type DshConflictDemoResult = {
  readonly demo: 'dsh-document-conflict';
  readonly scope: string;
  readonly boundary: 'two-explicitly-supported-documents-only';
  readonly documents: readonly {
    readonly path: string;
    readonly date: string;
    readonly task: string;
    readonly excerpt: string;
    readonly record_ref: string;
    readonly content_hash: string;
    readonly version: number;
  }[];
  readonly revision_case: {
    readonly probe: ProbeView;
    readonly decision: Decision;
  };
  readonly synthetic_unresolved_conflict_case: {
    readonly probe: ProbeView;
    readonly decision: Decision;
    readonly fixture_note: string;
  };
  readonly missing_evidence_case: {
    readonly probe: ProbeView;
    readonly decision: Decision;
  };
};

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function lineStartingWith(lines: readonly string[], prefix: string, path: string): string {
  const line = lines.find((candidate) => candidate.startsWith(prefix));
  if (line === undefined) throw new Error(`demo parser could not find ${prefix} in ${path}`);
  return line.slice(prefix.length).trim();
}

function parseExcerpt(lines: readonly string[], path: string): string {
  const excerpt = lines.find((line) => line.includes('DSH/Pi：') || line.startsWith('1. DeepSeek Harness 是真实产品'));
  if (excerpt === undefined) throw new Error(`demo parser could not find the DSH conclusion in ${path}`);
  return excerpt.trim();
}

export function parseDshDocument(path: string, text: string): ParsedDocument {
  const lines = text.split(/\r?\n/u);
  const date = lineStartingWith(lines, '- 日期：', path);
  if (!/^2026-\d{2}-\d{2}$/u.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00.000Z`))) {
    throw new Error(`demo parser found an invalid document date in ${path}`);
  }
  const task = lineStartingWith(lines, '- 任务：', path);
  return { path, date, task, excerpt: parseExcerpt(lines, path), text };
}

export function candidateFromDshDocument(document: ParsedDocument, index: number, version = index + 1): ProbeCandidate {
  const content = `[${document.date}; ${document.task}] ${document.excerpt}`;
  return {
    record_ref: `dsh-doc-${index + 1}`,
    fact_key: DSH_FACT_KEY,
    task_id: document.task.split(/\s+/u)[0] ?? null,
    file: document.path,
    symbol: null,
    source: { kind: 'history', path: document.path },
    source_health: 'verified_at_snapshot',
    status: 'active',
    content,
    content_hash: sha256(content),
    recorded_at: `${document.date}T00:00:00.000Z`,
    effective_from: `${document.date}T00:00:00.000Z`,
    effective_to: null,
    superseded_by: null,
    version,
    anchor: { status: 'exact', file: document.path },
    qualifiers: ['demo_explicit_fixture_mapping'],
  };
}

function snapshot(candidates: readonly ProbeCandidate[]): AnchorProbeSnapshot {
  return {
    project_scope: DEMO_SCOPE,
    ledger_digest: sha256(candidates.map((item) => `${item.record_ref}:${item.content_hash}`).join('|')),
    graph_revision: null,
    source_fingerprint: sha256(DSH_DOCUMENTS.join('|')),
    connected_digest: null,
  };
}

function sourceOf(snapshotValue: AnchorProbeSnapshot, candidates: readonly ProbeCandidate[]): ProbeCandidateSource {
  return {
    snapshot: snapshotValue,
    entries: (query) => {
      if (query === undefined || query.fact_key === DSH_FACT_KEY) return candidates;
      return [];
    },
    edges: () => [],
  };
}

export function probeDshCandidates(root: string, candidates: readonly ProbeCandidate[], requestId: string): AnchorProbeResponse {
  return probe({
    schema_version: ANCHOR_PROBE_REQUEST_SCHEMA_VERSION,
    request_id: requestId,
    root,
    project_scope: DEMO_SCOPE,
    required_facts: [DSH_FACT_KEY],
    temporal_mode: 'CURRENT',
    budget: DEMO_BUDGET,
  }, sourceOf(snapshot(candidates), candidates), { now: DEMO_NOW });
}

function decide(root: string, response: AnchorProbeResponse): Decision {
  const unresolvedFacts = response.conflicts
    .filter((conflict) => conflict.status === 'unresolved')
    .map((conflict) => conflict.fact_key);
  const missingFacts = response.gaps
    .filter((gap) => gap.reason === 'missing' || gap.reason === 'out_of_scope')
    .map((gap) => gap.fact_key);
  const reason: Decision['reason'] = unresolvedFacts.length > 0
    ? 'unresolved_conflict'
    : missingFacts.length > 0
      ? 'missing_evidence'
      : 'semantic_support_unknown';

  const manifest = {
    schema_version: 'anchorprobe.manifest.v1',
    context_id: response.context_id,
    created_at: DEMO_NOW,
    expires_at: DEMO_EXPIRES,
    root,
    project_scope: DEMO_SCOPE,
    temporal_mode: response.temporal_mode,
    execution_status: response.execution_status,
    budget_status: response.budget_status,
    snapshot: response.snapshot,
    coverage_gate: response.coverage_gate,
    rules: [],
    active_evidence: response.active_evidence,
    deprecated_tombstones: response.deprecated_tombstones,
  };
  const draft = {
    schema_version: 'anchorprobe.draft.v1',
    context_id: response.context_id,
    project_scope: DEMO_SCOPE,
    claims: [{
      id: 'C1',
      kind: 'CURRENT_FACT',
      fact_key: DSH_FACT_KEY,
      text: 'The current DSH identity is settled.',
      evidence_refs: response.active_evidence.map((item) => item.ref),
      params: [],
    }],
    not_applicable: [],
    unresolved: [...new Set(unresolvedFacts)],
  };
  const report = verifyContextDraft({ manifest, draft, root, now: DEMO_NOW });
  const refusal = reason !== 'semantic_support_unknown';
  return {
    decision: refusal ? 'REFUSE' : 'NEEDS_REVIEW',
    reason,
    verifier_status: report.status,
    violations: report.violations.map((violation) => violation.code),
  };
}

function projectProbe(response: AnchorProbeResponse): ProbeView {
  return {
    coverage_gate: response.coverage_gate,
    active_evidence: response.active_evidence,
    deprecated_tombstones: response.deprecated_tombstones,
    conflicts: response.conflicts,
    gaps: response.gaps,
    untrusted: response.untrusted,
  };
}

export async function runDshConflictDemo(root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')): Promise<DshConflictDemoResult> {
  if (!isAbsolute(root)) throw new Error('demo root must be absolute');
  const documents = await Promise.all(DSH_DOCUMENTS.map(async (path) => parseDshDocument(path, await readFile(join(root, path), 'utf8'))));
  const versionedCandidates = documents.map((document, index) => candidateFromDshDocument(document, index, index + 1));
  // This controlled variant deliberately erases the revision order. It is a
  // synthetic conflict fixture, not a conclusion made from the source reports.
  const sameVersionCandidates = documents.map((document, index) => candidateFromDshDocument(document, index, 1));
  const revisionResponse = probeDshCandidates(root, versionedCandidates, 'dsh-revision-request');
  const conflictResponse = probeDshCandidates(root, sameVersionCandidates, 'dsh-synthetic-conflict-request');
  const missingResponse = probeDshCandidates(root, [], 'dsh-missing-request');
  return {
    demo: 'dsh-document-conflict',
    scope: DEMO_SCOPE,
    boundary: 'two-explicitly-supported-documents-only',
    documents: documents.map((document, index) => ({
      path: document.path,
      date: document.date,
      task: document.task,
      excerpt: document.excerpt,
      record_ref: versionedCandidates[index]!.record_ref,
      content_hash: versionedCandidates[index]!.content_hash,
      version: versionedCandidates[index]!.version as number,
    })),
    revision_case: {
      probe: projectProbe(revisionResponse),
      decision: decide(root, revisionResponse),
    },
    synthetic_unresolved_conflict_case: {
      probe: projectProbe(conflictResponse),
      decision: decide(root, conflictResponse),
      fixture_note: 'Synthetic red-team variant: both source documents are forced to version 1, so neither is treated as the later revision.',
    },
    missing_evidence_case: {
      probe: projectProbe(missingResponse),
      decision: decide(root, missingResponse),
    },
  };
}

function print(result: DshConflictDemoResult): void {
  process.stdout.write('DSH document revision and conflict demo (read-only)\n');
  process.stdout.write('1. Source documents and their recorded chronology\n');
  for (const document of result.documents) {
    process.stdout.write(`- v${document.version} ${document.path} | ${document.date} | ${document.task}\n  ${document.excerpt}\n`);
  }
  process.stdout.write('\n2. Revision-aware case (older M11 record superseded by later M12 record)\n');
  process.stdout.write(`- coverage: ${result.revision_case.probe.coverage_gate.status}\n`);
  process.stdout.write(`- conflicts: ${JSON.stringify(result.revision_case.probe.conflicts)}\n`);
  process.stdout.write(`- tombstones: ${JSON.stringify(result.revision_case.probe.deprecated_tombstones)}\n`);
  process.stdout.write(`- decision: ${result.revision_case.decision.decision} (${result.revision_case.decision.reason})\n`);
  process.stdout.write(`- verifier: ${result.revision_case.decision.verifier_status}; violations=${result.revision_case.decision.violations.join(',') || 'none'}\n`);
  process.stdout.write('\n3. Synthetic unresolved-conflict red-team case\n');
  process.stdout.write(`- fixture: ${result.synthetic_unresolved_conflict_case.fixture_note}\n`);
  process.stdout.write(`- coverage: ${result.synthetic_unresolved_conflict_case.probe.coverage_gate.status}\n`);
  process.stdout.write(`- conflicts: ${JSON.stringify(result.synthetic_unresolved_conflict_case.probe.conflicts)}\n`);
  process.stdout.write(`- decision: ${result.synthetic_unresolved_conflict_case.decision.decision} (${result.synthetic_unresolved_conflict_case.decision.reason})\n`);
  process.stdout.write(`- verifier: ${result.synthetic_unresolved_conflict_case.decision.verifier_status}; violations=${result.synthetic_unresolved_conflict_case.decision.violations.join(',')}\n`);
  process.stdout.write('\n4. Missing-evidence case\n');
  process.stdout.write(`- coverage: ${result.missing_evidence_case.probe.coverage_gate.status}\n`);
  process.stdout.write(`- gaps: ${JSON.stringify(result.missing_evidence_case.probe.gaps)}\n`);
  process.stdout.write(`- decision: ${result.missing_evidence_case.decision.decision} (${result.missing_evidence_case.decision.reason})\n`);
  process.stdout.write(`- verifier: ${result.missing_evidence_case.decision.verifier_status}; violations=${result.missing_evidence_case.decision.violations.join(',')}\n`);
  process.stdout.write('\nBoundary: the document adapter is specific to these two DSH reports; it is not a general Markdown semantic parser.\n');
}

const invokedDirectly = process.argv[1] !== undefined
  && resolve(process.argv[1]!) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  runDshConflictDemo().then(print).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
