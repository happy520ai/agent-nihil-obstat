import { canonicalJson } from '../core/canonical.ts';
import { noteSurface } from '../surface/memory.ts';
import type { Ledger } from '../ledger/ledger.ts';
import type { SessionSummary, SessionSummaryTask, SessionSummaryVerify } from '../memory/session-continuity.ts';
import { MemoryStagingStore, type QuarantinedRecord, type StagedProposal } from '../memory/staging-store.ts';

export type { SessionSummary, SessionSummaryTask, SessionSummaryVerify };

export interface SessionStartedForSummary {
  readonly host_session_id: string;
  readonly client: string;
  readonly started_at: string | null;
  readonly head_commit: string | null;
}

export interface SessionLedgerWindow {
  readonly tasks?: readonly SessionSummaryTask[];
  readonly verifies?: readonly SessionSummaryVerify[];
  readonly notes_recorded?: Partial<Record<'decision' | 'pitfall' | 'memory', number>>;
  readonly pre_tool?: Partial<Record<'allow' | 'ask' | 'deny' | 'degraded', number>>;
  readonly unmet_checks?: readonly string[];
}

export interface SessionGitNow {
  readonly head_commit: string | null;
  readonly files_changed: readonly string[];
  readonly ended_at: string;
}

export const SESSION_SUMMARY_FILES_LIMIT = 200;
export const SESSION_SUMMARY_TASKS_LIMIT = 50;

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function nonNegative(value: number | undefined): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function buildSessionSummary(
  sessionStarted: SessionStartedForSummary,
  ledgerWindow: SessionLedgerWindow,
  gitNow: SessionGitNow,
  options: { interrupted?: boolean } = {},
): SessionSummary {
  const files = uniqueSorted(gitNow.files_changed);
  const tasks = (ledgerWindow.tasks ?? []).slice(0, SESSION_SUMMARY_TASKS_LIMIT);
  const notes = ledgerWindow.notes_recorded ?? {};
  const preTool = ledgerWindow.pre_tool ?? {};
  return {
    host_session_id: sessionStarted.host_session_id,
    client: sessionStarted.client,
    source: 'hook:auto',
    started_at: sessionStarted.started_at,
    ended_at: gitNow.ended_at,
    head_before: sessionStarted.head_commit,
    head_after: gitNow.head_commit,
    files_changed: files.slice(0, SESSION_SUMMARY_FILES_LIMIT),
    files_changed_count: files.length,
    tasks,
    tasks_count: (ledgerWindow.tasks ?? []).length,
    verifies: [...(ledgerWindow.verifies ?? [])],
    notes_recorded: {
      decision: nonNegative(notes.decision),
      pitfall: nonNegative(notes.pitfall),
      memory: nonNegative(notes.memory),
    },
    pre_tool: {
      allow: nonNegative(preTool.allow),
      ask: nonNegative(preTool.ask),
      deny: nonNegative(preTool.deny),
      degraded: nonNegative(preTool.degraded),
    },
    unmet_checks: uniqueSorted(ledgerWindow.unmet_checks ?? []),
    interrupted: options.interrupted === true,
    untrusted: true,
  };
}

export function sessionSummaryText(summary: SessionSummary): string {
  return canonicalJson(summary);
}

export async function persistSessionSummary(
  ledger: Ledger,
  summary: SessionSummary,
  seq: number,
): Promise<{ duplicate: boolean; eventId: string | null }> {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error('summary seq must be a positive integer');
  const result = await noteSurface(ledger, {
    kind: 'session_summary',
    text: sessionSummaryText(summary),
    idem_key: `session-summary:${summary.host_session_id}:${seq}`,
  });
  return { duplicate: result.duplicate, eventId: result.eventId };
}

export function nextSessionSummarySeq(ledger: Ledger, hostSessionId: string): number {
  let count = 0;
  for (const note of ledger.listNotes()) {
    if (note.kind !== 'session_summary') continue;
    try {
      const parsed = JSON.parse(note.text) as { host_session_id?: unknown };
      if (parsed.host_session_id === hostSessionId) count += 1;
    } catch {
      // A malformed historical note cannot create a new identity or suppress the next sequence.
    }
  }
  return count + 1;
}

export interface HookProposalExtractionResult {
  readonly staged: readonly StagedProposal[];
  readonly quarantined: readonly QuarantinedRecord[];
}

/**
 * S3-04: extract bounded `hook:auto` candidates into Zone 2 TTL `PROPOSAL`
 * staging only. Never writes authoritative ledger facts (`memory.revised` or
 * `CURRENT_FACT`).
 */
export function stageHookProposalCandidates(
  root: string,
  summary: SessionSummary,
  options: { readonly ttlMs?: number; readonly nowMs?: number } = {},
): HookProposalExtractionResult {
  const store = MemoryStagingStore.open(root);
  const staged: StagedProposal[] = [];
  const quarantined: QuarantinedRecord[] = [];
  try {
    if (summary.files_changed_count > 0) {
      const sampleFile = summary.files_changed[0];
      const out = store.stageProposal(
        {
          factKey: `hook.session.${summary.host_session_id}.touched`,
          kind: 'memory',
          text: `Session ${summary.host_session_id} modified ${summary.files_changed_count} file(s): ${summary.files_changed.slice(0, 5).join(', ')}`,
          ...(sampleFile ? { anchor: { file: sampleFile } } : {}),
          sourceTag: 'hook:auto:precompact',
          confidence: 0.55,
          confidenceBasis: 'hook_mechanical_summary',
        },
        options,
      );
      if (out.accepted) staged.push(out.proposal);
      else quarantined.push(out.quarantined);
    }
    if (summary.unmet_checks.length > 0) {
      const out = store.stageProposal(
        {
          factKey: `hook.session.${summary.host_session_id}.unmet`,
          kind: 'pitfall',
          text: `Unmet closeout checks detected: ${summary.unmet_checks.join('; ')}`,
          sourceTag: 'hook:auto:precompact',
          confidence: 0.85,
          confidenceBasis: 'hook_mechanical_summary',
        },
        options,
      );
      if (out.accepted) staged.push(out.proposal);
      else quarantined.push(out.quarantined);
    }
    return { staged, quarantined };
  } finally {
    store.close();
  }
}
