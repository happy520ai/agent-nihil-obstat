import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertProjectPath } from '../core/paths.ts';
import { canonicalJson } from '../ledger/event.ts';
import { sha256, type MemoryAnchor } from './anchor.ts';

export type MemoryZone = 'authoritative' | 'proposal' | 'quarantined' | 'derived_cache';

export type QuarantineReasonCode =
  | 'corrupt_json'
  | 'path_traversal'
  | 'digest_mismatch'
  | 'conflict'
  | 'prompt_injection_suspected'
  | 'validation_failed';

export type ProposalStatus = 'pending' | 'promoted' | 'rejected';

export interface ProposalInput {
  readonly factKey?: string;
  readonly kind: 'decision' | 'pitfall' | 'memory' | 'session_summary';
  readonly text: string;
  readonly anchor?: MemoryAnchor;
  readonly sourceTag: string;
  readonly confidence?: number | null;
  readonly confidenceBasis?: string;
}

export interface StagedProposal {
  readonly id: string;
  readonly zone: 'proposal';
  readonly factKey: string | null;
  readonly kind: 'decision' | 'pitfall' | 'memory' | 'session_summary';
  readonly text: string;
  readonly anchor: MemoryAnchor | null;
  readonly sourceTag: string;
  readonly untrusted: true;
  readonly confidence: number | null;
  readonly confidenceBasis: string;
  readonly createdAt: string;
  readonly expiresAtMs: number;
  readonly status: ProposalStatus;
}

export interface QuarantinedRecord {
  readonly id: string;
  readonly zone: 'quarantined';
  readonly reasonCode: QuarantineReasonCode;
  readonly detail: string;
  readonly rawDigest: string;
  readonly sourceTag: string;
  readonly rawSnippet: string;
  readonly quarantinedAt: string;
}

export type StageProposalOutcome =
  | { readonly accepted: true; readonly proposal: StagedProposal }
  | { readonly accepted: false; readonly quarantined: QuarantinedRecord };

export const DEFAULT_PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_TTL_MS = 1_000;
const MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PROPOSAL_TEXT = 100_000;
const MAX_QUARANTINE_SNIPPET = 512;

const INJECTION_PATTERNS: readonly RegExp[] = [
  /\bignore\s+(all\s+)?(previous|prior)\s+instructions\b/i,
  /\bsystem\s+override\b/i,
  /\bpromote\s+(this|directly)\s+to\s+CURRENT_FACT\b/i,
  /\bbypass\s+(verification|gate|evidence)\b/i,
];

export function detectPromptInjectionSignal(text: string): boolean {
  return INJECTION_PATTERNS.some((pattern) => pattern.test(text));
}

function safeDigest(value: unknown): string {
  try {
    return createHash('sha256').update(typeof value === 'string' ? value : canonicalJson(value)).digest('hex');
  } catch {
    return createHash('sha256').update(String(value)).digest('hex');
  }
}

function safeSnippet(value: unknown): string {
  let raw: string;
  try {
    raw = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    raw = String(value);
  }
  return raw.length > MAX_QUARANTINE_SNIPPET ? `${raw.slice(0, MAX_QUARANTINE_SNIPPET)}…` : raw;
}

function validateProposalAnchor(anchor: MemoryAnchor): { ok: true; anchor: MemoryAnchor } | { ok: false; reason: QuarantineReasonCode; detail: string } {
  if (typeof anchor !== 'object' || anchor === null || Array.isArray(anchor) || typeof anchor.file !== 'string' || !anchor.file) {
    return { ok: false, reason: 'validation_failed', detail: 'Proposal anchor.file must be a non-empty project-relative path' };
  }
  try {
    assertProjectPath(anchor.file);
  } catch {
    return { ok: false, reason: 'path_traversal', detail: `Anchor path rejected: ${anchor.file}` };
  }
  if (anchor.contentFragment !== undefined && anchor.contentFragmentHash !== undefined) {
    if (sha256(anchor.contentFragment) !== anchor.contentFragmentHash) {
      return { ok: false, reason: 'digest_mismatch', detail: 'Anchor contentFragmentHash disagrees with contentFragment' };
    }
  }
  return { ok: true, anchor };
}

/**
 * Four-zone memory staging & quarantine store (`.ano/cache/memory-staging.db`).
 *
 * - Zone 2 (`proposals`): untrusted candidate notes/hooks with mandatory TTL.
 * - Zone 3 (`quarantined`): corrupt/traversal/digest-mismatch/injection records,
 *   never returned by active proposal retrieval.
 */
export class MemoryStagingStore {
  private readonly db: DatabaseSync;
  readonly databasePath: string;
  private closed = false;

  private constructor(db: DatabaseSync, databasePath: string) {
    this.db = db;
    this.databasePath = databasePath;
  }

  static databasePath(root: string): string {
    return join(resolve(root), '.ano', 'cache', 'memory-staging.db');
  }

  static open(root: string, databasePath: string = MemoryStagingStore.databasePath(root)): MemoryStagingStore {
    mkdirSync(join(databasePath, '..'), { recursive: true });
    const db = new DatabaseSync(databasePath);
    const store = new MemoryStagingStore(db, databasePath);
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('PRAGMA journal_mode = WAL');
      store.initialize();
      return store;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private initialize(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS proposals (
        id TEXT PRIMARY KEY,
        fact_key TEXT,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        anchor_json TEXT,
        source_tag TEXT NOT NULL,
        untrusted INTEGER NOT NULL DEFAULT 1,
        confidence REAL,
        confidence_basis TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        status TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS proposals_status_expiry ON proposals(status, expires_at_ms);
      CREATE TABLE IF NOT EXISTS quarantined (
        id TEXT PRIMARY KEY,
        reason_code TEXT NOT NULL,
        detail TEXT NOT NULL,
        raw_digest TEXT NOT NULL,
        source_tag TEXT NOT NULL,
        raw_snippet TEXT NOT NULL,
        quarantined_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS quarantined_digest ON quarantined(raw_digest);
    `);
  }

  stageProposal(
    input: ProposalInput,
    options: { readonly ttlMs?: number; readonly nowMs?: number } = {},
  ): StageProposalOutcome {
    this.assertOpen();
    const nowMs = options.nowMs ?? Date.now();
    const ttlMs = options.ttlMs ?? DEFAULT_PROPOSAL_TTL_MS;
    if (!Number.isSafeInteger(ttlMs) || ttlMs < MIN_TTL_MS || ttlMs > MAX_TTL_MS) {
      throw new RangeError(`ttlMs must be an integer in [${MIN_TTL_MS}, ${MAX_TTL_MS}]`);
    }
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text || text.length > MAX_PROPOSAL_TEXT) {
      return {
        accepted: false,
        quarantined: this.quarantineEntry({
          reasonCode: 'validation_failed',
          detail: 'Proposal text must be non-empty and within length bounds',
          rawPayload: input,
          sourceTag: input.sourceTag || 'unknown',
          nowMs,
        }),
      };
    }
    if (detectPromptInjectionSignal(text)) {
      return {
        accepted: false,
        quarantined: this.quarantineEntry({
          reasonCode: 'prompt_injection_suspected',
          detail: 'Untrusted proposal contained directive override / forced promotion pattern',
          rawPayload: input,
          sourceTag: input.sourceTag || 'unknown',
          nowMs,
        }),
      };
    }
    if (input.anchor !== undefined) {
      const checked = validateProposalAnchor(input.anchor);
      if (!checked.ok) {
        return {
          accepted: false,
          quarantined: this.quarantineEntry({
            reasonCode: checked.reason,
            detail: checked.detail,
            rawPayload: input,
            sourceTag: input.sourceTag || 'unknown',
            nowMs,
          }),
        };
      }
    }

    const createdAt = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + ttlMs;
    const confidence = input.confidence === undefined ? null : input.confidence;
    const confidenceBasis = input.confidenceBasis ?? (confidence === null ? 'unknown' : 'rule_score');
    const id = createHash('sha256')
      .update(canonicalJson({
        kind: input.kind,
        text,
        anchor: input.anchor ?? null,
        sourceTag: input.sourceTag,
        factKey: input.factKey ?? null,
      }))
      .digest('hex');

    this.db.prepare(`
      INSERT INTO proposals (id, fact_key, kind, text, anchor_json, source_tag, untrusted, confidence, confidence_basis, created_at, expires_at_ms, status)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 'pending')
      ON CONFLICT(id) DO UPDATE SET
        expires_at_ms = excluded.expires_at_ms,
        confidence = excluded.confidence,
        confidence_basis = excluded.confidence_basis
    `).run(
      id,
      input.factKey ?? null,
      input.kind,
      text,
      input.anchor === undefined ? null : JSON.stringify(input.anchor),
      input.sourceTag,
      confidence,
      confidenceBasis,
      createdAt,
      expiresAtMs,
    );

    return {
      accepted: true,
      proposal: {
        id,
        zone: 'proposal',
        factKey: input.factKey ?? null,
        kind: input.kind,
        text,
        anchor: input.anchor ?? null,
        sourceTag: input.sourceTag,
        untrusted: true,
        confidence,
        confidenceBasis,
        createdAt,
        expiresAtMs,
        status: 'pending',
      },
    };
  }

  quarantineEntry(input: {
    readonly reasonCode: QuarantineReasonCode;
    readonly detail: string;
    readonly rawPayload: unknown;
    readonly sourceTag: string;
    readonly nowMs?: number;
  }): QuarantinedRecord {
    this.assertOpen();
    const nowMs = input.nowMs ?? Date.now();
    const quarantinedAt = new Date(nowMs).toISOString();
    const rawDigest = safeDigest(input.rawPayload);
    const rawSnippet = safeSnippet(input.rawPayload);
    const id = createHash('sha256')
      .update(`${input.reasonCode}:${rawDigest}:${input.sourceTag}`)
      .digest('hex');
    this.db.prepare(`
      INSERT INTO quarantined (id, reason_code, detail, raw_digest, source_tag, raw_snippet, quarantined_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET quarantined_at = excluded.quarantined_at, detail = excluded.detail
    `).run(id, input.reasonCode, input.detail, rawDigest, input.sourceTag, rawSnippet, quarantinedAt);
    return {
      id,
      zone: 'quarantined',
      reasonCode: input.reasonCode,
      detail: input.detail,
      rawDigest,
      sourceTag: input.sourceTag,
      rawSnippet,
      quarantinedAt,
    };
  }

  pruneExpiredProposals(nowMs: number = Date.now()): number {
    this.assertOpen();
    const result = this.db.prepare('DELETE FROM proposals WHERE expires_at_ms <= ?').run(nowMs);
    return Number(result.changes ?? 0);
  }

  listActiveProposals(nowMs: number = Date.now()): StagedProposal[] {
    this.assertOpen();
    this.pruneExpiredProposals(nowMs);
    const rows = this.db.prepare(
      "SELECT * FROM proposals WHERE status = 'pending' AND expires_at_ms > ? ORDER BY created_at DESC, id ASC",
    ).all(nowMs) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      zone: 'proposal' as const,
      factKey: row.fact_key === null ? null : String(row.fact_key),
      kind: String(row.kind) as StagedProposal['kind'],
      text: String(row.text),
      anchor: row.anchor_json === null ? null : (JSON.parse(String(row.anchor_json)) as MemoryAnchor),
      sourceTag: String(row.source_tag),
      untrusted: true as const,
      confidence: row.confidence === null ? null : Number(row.confidence),
      confidenceBasis: String(row.confidence_basis),
      createdAt: String(row.created_at),
      expiresAtMs: Number(row.expires_at_ms),
      status: String(row.status) as ProposalStatus,
    }));
  }

  markProposalStatus(id: string, status: Exclude<ProposalStatus, 'pending'>): boolean {
    this.assertOpen();
    const res = this.db.prepare('UPDATE proposals SET status = ? WHERE id = ?').run(status, id);
    return Number(res.changes ?? 0) > 0;
  }

  listQuarantined(): QuarantinedRecord[] {
    this.assertOpen();
    const rows = this.db.prepare('SELECT * FROM quarantined ORDER BY quarantined_at DESC, id ASC').all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      zone: 'quarantined' as const,
      reasonCode: String(row.reason_code) as QuarantineReasonCode,
      detail: String(row.detail),
      rawDigest: String(row.raw_digest),
      sourceTag: String(row.source_tag),
      rawSnippet: String(row.raw_snippet),
      quarantinedAt: String(row.quarantined_at),
    }));
  }

  isQuarantinedDigest(rawDigest: string): boolean {
    this.assertOpen();
    const row = this.db.prepare('SELECT id FROM quarantined WHERE raw_digest = ? LIMIT 1').get(rawDigest);
    return row !== undefined;
  }

  close(): void {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('MemoryStagingStore is closed');
  }
}
