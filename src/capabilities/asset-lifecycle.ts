import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { canonicalJson } from '../core/canonical.ts';
import type { CapabilityAssetStatus } from './asset-contract.ts';
import {
  ACTION_SCOPES,
  ACTION_TO_STATUS,
  ALLOWED_TRANSITIONS,
  AssetLifecycleError,
  CAPABILITY_ASSET_LIFECYCLE_SCHEMA,
  LIFECYCLE_ACTIONS,
  assetBindingSchema,
  assetLifecycleLedgerSchema,
  assetLifecycleRecordSchema,
  assetLifecycleStatusOf,
  bindingMatches,
  recordBody,
  recordDigest,
  sha256HexSchema,
  verifiedReviewerSchema,
  verifyAssetLifecycleChain,
  type AssetBinding,
  type AssetLifecycleAction,
  type AssetLifecycleDecisionInput,
  type AssetLifecycleLedger,
  type AssetLifecycleLedgerDoc,
  type AssetLifecycleLedgerOptions,
  type AssetLifecycleOptions,
  type AssetLifecycleRecord,
  type AssetLifecycleRollbackInput,
  type AssetLifecycleVerifier,
  type AssetLifecycleVerifierRequest,
  type RecordBody,
  type VerifiedReviewer,
} from './asset-lifecycle-schema.ts';

export {
  CAPABILITY_ASSET_LIFECYCLE_SCHEMA,
  LIFECYCLE_ACTIONS,
  assetBindingSchema,
  assetLifecycleRecordSchema,
  assetLifecycleLedgerSchema,
  AssetLifecycleError,
  assetLifecycleStatusOf,
  verifyAssetLifecycleChain,
};
export type {
  AssetLifecycleAction,
  AssetBinding,
  VerifiedReviewer,
  AssetLifecycleVerifierRequest,
  AssetLifecycleVerifier,
  AssetLifecycleLedgerDoc,
  AssetLifecycleDecisionInput,
  AssetLifecycleRollbackInput,
  AssetLifecycleLedgerOptions,
  AssetLifecycleOptions,
  AssetLifecycleRecord,
  AssetLifecycleLedger,
};

function ledgerPath(root: string): string {
  return join(resolve(root), '.ano', 'capability-assets', 'lifecycle.json');
}

function projectIdOf(root: string): string {
  return createHash('sha256').update(resolve(root).toLowerCase()).digest('hex');
}

/**
 * Canonicalize the project root the same way the asset catalog does. macOS
 * system links (`/var` -> `/private/var`) and Windows 8.3 temp names otherwise
 * yield a different project id for the same directory and the runtime cannot
 * find records written by the file-backed ledger.
 */
async function canonicalRoot(root: string): Promise<string> {
  const absolute = resolve(root);
  try { return await realpath(absolute); }
  catch { return absolute; }
}

async function persistAtomically(path: string, doc: AssetLifecycleLedgerDoc): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${canonicalJson(doc)}\n`, { encoding: 'utf8', flag: 'wx' });
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function loadFromDisk(root: string): Promise<AssetLifecycleRecord[]> {
  const path = ledgerPath(root);
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new AssetLifecycleError('LIFECYCLE_INVALID', `lifecycle ledger is unreadable: ${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new AssetLifecycleError('LEDGER_TAMPERED', `lifecycle ledger is not valid JSON: ${(error as Error).message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AssetLifecycleError('LEDGER_TAMPERED', 'lifecycle ledger root must be a JSON object');
  }
  const doc = parsed as { schema?: unknown; project_id?: unknown; records?: unknown };
  if (doc.schema !== CAPABILITY_ASSET_LIFECYCLE_SCHEMA || doc.project_id !== projectIdOf(root)) {
    throw new AssetLifecycleError('LIFECYCLE_SCOPE_MISMATCH', 'lifecycle ledger belongs to another project');
  }
  return verifyAssetLifecycleChain(doc.records);
}

async function verifyReviewer(
  verifier: AssetLifecycleVerifier,
  request: AssetLifecycleVerifierRequest,
): Promise<VerifiedReviewer> {
  let result: VerifiedReviewer | undefined;
  try {
    result = await verifier(request);
  } catch (error) {
    throw new AssetLifecycleError('LIFECYCLE_VERIFIER_FAILED', `trusted verifier failed: ${(error as Error).message}`);
  }
  const parsed = verifiedReviewerSchema.safeParse(result);
  if (!parsed.success) {
    throw new AssetLifecycleError('REVIEWER_UNAUTHENTICATED', 'trusted verifier did not return a verified reviewer identity');
  }
  const required = ACTION_SCOPES[request.action];
  if (!parsed.data.scopes.includes(required)) {
    throw new AssetLifecycleError('REVIEWER_UNAUTHORIZED', `reviewer ${parsed.data.reviewer_id} is not authorized for ${request.action} (requires scope ${required})`);
  }
  return parsed.data;
}

function normalizeBinding(input: AssetLifecycleDecisionInput, projectId: string): AssetBinding {
  const parsed = assetBindingSchema.safeParse({
    project_id: projectId,
    kind: input.kind,
    id: input.id,
    version: input.version,
    content_digest: input.content_digest,
  });
  if (!parsed.success) {
    throw new AssetLifecycleError('LIFECYCLE_INVALID', `binding is invalid: ${parsed.error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`);
  }
  return parsed.data;
}

/**
 * T-238: append-only governance ledger for capability asset lifecycle
 * decisions (candidate -> review -> approve -> activate, plus revoke and
 * rollback).
 */
export async function createAssetLifecycleLedger(options: AssetLifecycleLedgerOptions): Promise<AssetLifecycleLedger> {
  const fileBacked = options.root !== undefined;
  const root = fileBacked ? await canonicalRoot(options.root!) : '';
  let projectId: string;
  if (fileBacked) {
    projectId = projectIdOf(root);
  } else if (options.project_id !== undefined) {
    if (!sha256HexSchema.safeParse(options.project_id).success) {
      throw new AssetLifecycleError('LIFECYCLE_INVALID', 'in-memory ledger requires a valid project_id');
    }
    projectId = options.project_id;
  } else {
    throw new AssetLifecycleError('LIFECYCLE_INVALID', 'a project_id or file-backed root is required');
  }

  const records: AssetLifecycleRecord[] = fileBacked ? await loadFromDisk(root) : [];
  const now = options.now ?? (() => new Date().toISOString());

  const buildRecord = (
    seq: number,
    action: AssetLifecycleAction,
    binding: AssetBinding,
    reviewer: VerifiedReviewer,
    fromStatus: CapabilityAssetStatus | null,
    toStatus: CapabilityAssetStatus,
    evidenceRef: string,
    reason: string | null,
    at: string,
    prevDigest: string | null,
  ): AssetLifecycleRecord => {
    const body: RecordBody = {
      seq,
      action,
      at,
      binding,
      reviewer: { reviewer_id: reviewer.reviewer_id, authorization_id: reviewer.authorization_id },
      from_status: fromStatus,
      to_status: toStatus,
      evidence_ref: evidenceRef,
      reason,
      prev_digest: prevDigest,
    };
    return {
      schema: CAPABILITY_ASSET_LIFECYCLE_SCHEMA,
      ...body,
      record_digest: recordDigest(body),
    } as AssetLifecycleRecord;
  };

  const append = async (
    action: AssetLifecycleAction,
    binding: AssetBinding,
    reviewer: VerifiedReviewer,
    fromStatus: CapabilityAssetStatus | null,
    toStatus: CapabilityAssetStatus,
    evidenceRef: string,
    reason: string | null,
    at: string,
  ): Promise<AssetLifecycleRecord> => {
    const record = buildRecord(
      records.length + 1,
      action,
      binding,
      reviewer,
      fromStatus,
      toStatus,
      evidenceRef,
      reason,
      at,
      records.at(-1)?.record_digest ?? null,
    );
    const next = [...records, record];
    if (fileBacked) {
      await persistAtomically(ledgerPath(root), {
        schema: CAPABILITY_ASSET_LIFECYCLE_SCHEMA,
        project_id: projectId,
        records: next,
      });
    }
    records.length = 0;
    records.push(...next);
    return record;
  };

  const decide = async (
    action: AssetLifecycleAction,
    input: AssetLifecycleDecisionInput,
  ): Promise<AssetLifecycleRecord> => {
    const binding = normalizeBinding(input, projectId);
    const at = input.at ?? now();
    const verified = await verifyReviewer(options.verifier, {
      action,
      binding,
      reviewer_claim: input.reviewer_claim ?? null,
      at,
    });
    const current = assetLifecycleStatusOf(records, binding);
    const toStatus = ACTION_TO_STATUS[action];

    if (action === 'candidate') {
      if (current !== undefined) {
        throw new AssetLifecycleError('ASSET_TRANSITION_INVALID', `binding ${binding.kind}/${binding.id}@${binding.version} already has lifecycle records`);
      }
      return append(action, binding, verified, null, toStatus, input.evidence_ref, input.reason ?? null, at);
    }

    if (current === undefined) {
      throw new AssetLifecycleError('ASSET_BINDING_MISMATCH', `no lifecycle record for ${binding.kind}/${binding.id}@${binding.version}; candidate it first`);
    }
    if (current === 'revoked' && action === 'activate') {
      throw new AssetLifecycleError('ASSET_REVOKED', `cannot activate ${binding.kind}/${binding.id}@${binding.version}: the version is revoked and revocation is terminal`);
    }
    if (!ALLOWED_TRANSITIONS[current].includes(toStatus)) {
      throw new AssetLifecycleError('ASSET_TRANSITION_INVALID', `status cannot transition from ${current} to ${toStatus} for ${binding.kind}/${binding.id}@${binding.version}`);
    }
    return append(action, binding, verified, current, toStatus, input.evidence_ref, input.reason ?? null, at);
  };

  const ledger: AssetLifecycleLedger = {
    project_id: projectId,
    file_backed: fileBacked,
    candidate: input => decide('candidate', input),
    review: input => decide('review', input),
    approve: input => decide('approve', input),
    activate: input => decide('activate', input),
    revoke: input => decide('revoke', input),
    rollback: async (input: AssetLifecycleRollbackInput) => {
      const binding = normalizeBinding(input, projectId);
      const at = input.at ?? now();
      const verified = await verifyReviewer(options.verifier, {
        action: 'rollback',
        binding,
        reviewer_claim: input.reviewer_claim ?? null,
        at,
      });
      const current = assetLifecycleStatusOf(records, binding);
      if (current !== 'active') {
        throw new AssetLifecycleError('ASSET_TRANSITION_INVALID', `rollback requires an active source; ${binding.kind}/${binding.id}@${binding.version} is ${current ?? 'unknown'}`);
      }
      const targetBinding = normalizeBinding({ ...input, version: input.target_version, content_digest: input.target_content_digest }, projectId);
      if (bindingMatches(targetBinding, binding)) {
        throw new AssetLifecycleError('ROLLBACK_TARGET_UNKNOWN', 'rollback target must be a different version of the same asset');
      }
      const targetHistory = records.filter(record => bindingMatches(record.binding, targetBinding));
      const targetWasActivated = targetHistory.some(record => record.action === 'activate');
      if (targetHistory.length === 0 || !targetWasActivated) {
        throw new AssetLifecycleError('ROLLBACK_TARGET_UNKNOWN', `rollback target ${binding.kind}/${binding.id}@${targetBinding.version} is not a previously activated version`);
      }
      const targetCurrent = targetHistory.at(-1)?.to_status ?? 'draft';
      const targetRecord = await append(
        'rollback',
        targetBinding,
        verified,
        targetCurrent,
        'active',
        input.evidence_ref,
        input.reason ?? null,
        at,
      );
      const sourceRecord = await append(
        'rollback',
        binding,
        verified,
        'active',
        'revoked',
        input.evidence_ref,
        input.reason ?? null,
        at,
      );
      return [targetRecord, sourceRecord];
    },
    records: () => [...records],
    status: input => assetLifecycleStatusOf(records, normalizeBinding(input, projectId)),
    replay: () => {
      verifyAssetLifecycleChain(records);
      return [...records];
    },
  };

  return ledger;
}

/** Read and re-verify a persisted ledger; rebuild is deterministic for identical bytes. */
export async function readAssetLifecycleLedger(root: string): Promise<AssetLifecycleRecord[]> {
  return loadFromDisk(await canonicalRoot(root));
}
