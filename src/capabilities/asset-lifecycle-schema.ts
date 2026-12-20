import { z } from 'zod';
import { canonicalJson, sha256Hex } from '../core/canonical.ts';
import { CAPABILITY_ASSET_KINDS, type CapabilityAssetKind, type CapabilityAssetStatus } from './asset-contract.ts';

/**
 * T-238 schemas, error definitions and pure hash-chain verification helpers for
 * the capability asset lifecycle governance ledger.
 */

export const CAPABILITY_ASSET_LIFECYCLE_SCHEMA = 'ano.capability-asset-lifecycle/1' as const;

export const LIFECYCLE_ACTIONS = ['candidate', 'review', 'approve', 'activate', 'revoke', 'rollback'] as const;
export type AssetLifecycleAction = (typeof LIFECYCLE_ACTIONS)[number];

export const sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u);
const version = z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u);
const text = (max = 4000) => z.string().trim().min(1).max(max);
const timestamp = z.string().datetime({ offset: true });

/** Shared capability kind source: lifecycle bindings accept every contract kind, including mcp and plugin. */
const capabilityKindSchema = z.enum(CAPABILITY_ASSET_KINDS);

export const assetBindingSchema = z.object({
  project_id: sha256HexSchema,
  kind: capabilityKindSchema,
  id,
  version,
  content_digest: sha256HexSchema,
}).strict();

export type AssetBinding = z.infer<typeof assetBindingSchema>;

export const verifiedReviewerSchema = z.object({
  reviewer_id: text(128),
  authorization_id: text(128),
  /** Scopes the host vouches for; each action requires its own scope. */
  scopes: z.array(text(64)).min(1).max(32),
}).strict();

export type VerifiedReviewer = z.infer<typeof verifiedReviewerSchema>;

export interface AssetLifecycleVerifierRequest {
  action: AssetLifecycleAction;
  binding: AssetBinding;
  /** Optional caller claim; the callback decides what it means, if anything. */
  reviewer_claim: string | null;
  at: string;
}

/**
 * Trusted host callback that vouches for reviewer identity and authorization.
 * The ledger calls it for every decision and fails closed when it throws,
 * returns nothing, or omits the scope required by the action.
 */
export type AssetLifecycleVerifier = (
  request: AssetLifecycleVerifierRequest,
) => VerifiedReviewer | Promise<VerifiedReviewer>;

export const ACTION_SCOPES: Readonly<Record<AssetLifecycleAction, string>> = {
  candidate: 'candidate',
  review: 'review',
  approve: 'approve',
  activate: 'activate',
  revoke: 'revoke',
  rollback: 'rollback',
};

export const ACTION_TO_STATUS: Readonly<Record<AssetLifecycleAction, CapabilityAssetStatus>> = {
  candidate: 'draft',
  review: 'reviewed',
  approve: 'approved',
  activate: 'active',
  revoke: 'revoked',
  rollback: 'active',
};

/** Status path enforced on the ledger state; revocation is terminal. */
export const ALLOWED_TRANSITIONS: Readonly<Record<CapabilityAssetStatus, readonly CapabilityAssetStatus[]>> = {
  draft: ['reviewed', 'revoked'],
  reviewed: ['approved', 'revoked'],
  approved: ['active', 'revoked'],
  active: ['revoked'],
  revoked: [],
};

/** Hash-chained, append-only audit record. No asset body is ever embedded. */
export const assetLifecycleRecordSchema = z.object({
  schema: z.literal(CAPABILITY_ASSET_LIFECYCLE_SCHEMA),
  seq: z.number().int().min(1),
  action: z.enum(LIFECYCLE_ACTIONS),
  at: timestamp,
  binding: assetBindingSchema,
  reviewer: z.object({
    reviewer_id: text(128),
    authorization_id: text(128),
  }).strict(),
  from_status: z.enum(['draft', 'reviewed', 'approved', 'active', 'revoked']).nullable(),
  to_status: z.enum(['draft', 'reviewed', 'approved', 'active', 'revoked']),
  evidence_ref: text(1024),
  reason: text(1024).nullable(),
  prev_digest: sha256HexSchema.nullable(),
  record_digest: sha256HexSchema,
}).strict();

export type AssetLifecycleRecord = z.infer<typeof assetLifecycleRecordSchema>;

export interface RecordBody {
  seq: number;
  action: AssetLifecycleAction;
  at: string;
  binding: AssetBinding;
  reviewer: { reviewer_id: string; authorization_id: string };
  from_status: CapabilityAssetStatus | null;
  to_status: CapabilityAssetStatus;
  evidence_ref: string;
  reason: string | null;
  prev_digest: string | null;
}

export function recordBody(record: AssetLifecycleRecord): RecordBody {
  return {
    seq: record.seq,
    action: record.action,
    at: record.at,
    binding: record.binding,
    reviewer: record.reviewer,
    from_status: record.from_status,
    to_status: record.to_status,
    evidence_ref: record.evidence_ref,
    reason: record.reason,
    prev_digest: record.prev_digest,
  };
}

export function recordDigest(body: RecordBody): string {
  return sha256Hex(canonicalJson(body));
}

export const assetLifecycleLedgerSchema = z.object({
  schema: z.literal(CAPABILITY_ASSET_LIFECYCLE_SCHEMA),
  project_id: sha256HexSchema,
  records: z.array(assetLifecycleRecordSchema).max(100_000),
}).strict().superRefine((ledger, ctx) => {
  let prev: string | null = null;
  ledger.records.forEach((record, index) => {
    if (record.seq !== index + 1) {
      ctx.addIssue({ code: 'custom', path: ['records', index, 'seq'], message: 'sequence numbers must be contiguous from 1' });
    }
    if (record.prev_digest !== prev) {
      ctx.addIssue({ code: 'custom', path: ['records', index, 'prev_digest'], message: 'record does not link to its predecessor' });
    }
    if (record.record_digest !== recordDigest(recordBody(record))) {
      ctx.addIssue({ code: 'custom', path: ['records', index, 'record_digest'], message: 'record digest does not match its contents (tampered record)' });
    }
    prev = record.record_digest;
  });
});

export type AssetLifecycleLedgerDoc = z.infer<typeof assetLifecycleLedgerSchema>;

export class AssetLifecycleError extends Error {
  readonly code:
    | 'LIFECYCLE_INVALID'
    | 'LIFECYCLE_SCOPE_MISMATCH'
    | 'LIFECYCLE_VERIFIER_FAILED'
    | 'REVIEWER_UNAUTHENTICATED'
    | 'REVIEWER_UNAUTHORIZED'
    | 'ASSET_BINDING_MISMATCH'
    | 'ASSET_TRANSITION_INVALID'
    | 'ASSET_REVOKED'
    | 'ROLLBACK_TARGET_UNKNOWN'
    | 'LEDGER_TAMPERED';

  constructor(code: AssetLifecycleError['code'], message: string) {
    super(`[${code}] ${message}`);
    this.name = 'AssetLifecycleError';
    this.code = code;
  }
}

export function bindingMatches(a: AssetBinding, b: AssetBinding): boolean {
  return a.project_id === b.project_id
    && a.kind === b.kind
    && a.id === b.id
    && a.version === b.version
    && a.content_digest === b.content_digest;
}

/** Pure status derivation: the last recorded to_status for a binding. */
export function assetLifecycleStatusOf(records: readonly AssetLifecycleRecord[], binding: AssetBinding): CapabilityAssetStatus | undefined {
  let current: CapabilityAssetStatus | undefined;
  for (const record of records) {
    if (bindingMatches(record.binding, binding)) current = record.to_status;
  }
  return current;
}

/** Pure chain verification: schema, contiguity, linkage and per-record digests. */
export function verifyAssetLifecycleChain(records: unknown): AssetLifecycleRecord[] {
  const parsed = assetLifecycleLedgerSchema.safeParse({
    schema: CAPABILITY_ASSET_LIFECYCLE_SCHEMA,
    project_id: '0'.repeat(64),
    records,
  });
  if (!parsed.success) {
    throw new AssetLifecycleError('LEDGER_TAMPERED', `lifecycle chain is invalid: ${parsed.error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`);
  }
  return parsed.data.records;
}

export interface AssetLifecycleDecisionInput {
  kind: CapabilityAssetKind;
  id: string;
  version: string;
  content_digest: string;
  project_id: string;
  evidence_ref: string;
  reviewer_claim?: string | null;
  reason?: string | null;
  /** Fixed timestamp; overrides the clock so replay stays deterministic. */
  at?: string;
}

export interface AssetLifecycleRollbackInput extends AssetLifecycleDecisionInput {
  /** Version of the same asset to roll back to; must have been activated before. */
  target_version: string;
  target_content_digest: string;
}

export interface AssetLifecycleLedgerOptions {
  /** File-backed when provided; otherwise the ledger lives only in memory. */
  root?: string;
  project_id?: string;
  verifier: AssetLifecycleVerifier;
  now?: () => string;
}

/** Public compatibility name used by the package barrel. */
export type AssetLifecycleOptions = AssetLifecycleLedgerOptions;

export interface AssetLifecycleLedger {
  readonly project_id: string;
  readonly file_backed: boolean;
  candidate(input: AssetLifecycleDecisionInput): Promise<AssetLifecycleRecord>;
  review(input: AssetLifecycleDecisionInput): Promise<AssetLifecycleRecord>;
  approve(input: AssetLifecycleDecisionInput): Promise<AssetLifecycleRecord>;
  activate(input: AssetLifecycleDecisionInput): Promise<AssetLifecycleRecord>;
  revoke(input: AssetLifecycleDecisionInput): Promise<AssetLifecycleRecord>;
  rollback(input: AssetLifecycleRollbackInput): Promise<AssetLifecycleRecord[]>;
  records(): readonly AssetLifecycleRecord[];
  status(input: AssetLifecycleDecisionInput): CapabilityAssetStatus | undefined;
  /** Re-verify the chain from the current records; deterministic and side-effect free. */
  replay(): readonly AssetLifecycleRecord[];
}
