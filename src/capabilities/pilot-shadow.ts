import { createHash } from 'node:crypto';
import { canonicalJson } from '../core/canonical.ts';
import type { CapabilityAssetCatalog } from './asset-catalog.ts';
import type { AssetLifecycleLedger } from './asset-lifecycle.ts';
import type { KnowledgeSourceAdapter } from './knowledge-source.ts';
import {
  createPilotRuntime,
  type PilotDraftResponse,
  type PilotRequest,
} from './pilot-runtime.ts';
import type { ToolRuntime } from './tool-runtime.ts';

/**
 * T-241: controlled read-only shadow and pilot session runner with live
 * monitoring counters and asset deactivation/rollback drill.
 *
 * Hard boundaries (Administrator named approval 2026-12-12):
 * - NE store only (`store: 'NE'`).
 * - Shadow & controlled read-only drafts only (`customer_facing: false`,
 *   `business_write: false`, `external_send: false`).
 * - Production cutover, customer-facing replies, business writes and external
 *   sends remain strictly prohibited and fail closed.
 */

export const PILOT_SHADOW_SCHEMA = 'ano.pilot-shadow/1' as const;

export interface ControlledPilotApproval {
  readonly approved_by: string;
  readonly approved_at: string;
  readonly scope: {
    readonly store: 'NE';
    readonly mode: 'shadow-and-controlled-readonly';
    readonly customer_facing: false;
    readonly business_write: false;
    readonly external_send: false;
  };
}

export interface PilotShadowCase {
  readonly id: string;
  readonly channel: 'shadow' | 'controlled-readonly';
  readonly request: PilotRequest | Record<string, unknown>;
  readonly expected_status?: PilotDraftResponse['status'];
}

export interface PilotMonitoringCounters {
  readonly total_requests: number;
  readonly shadow_requests: number;
  readonly controlled_readonly_requests: number;
  readonly answered_count: number;
  readonly clarify_count: number;
  readonly refused_count: number;
  readonly ungrounded_answers: number;
  readonly conflicts_blocked: number;
  readonly stale_or_expired_blocked: number;
  readonly tool_failures: number;
  readonly write_attempts_blocked: number;
  readonly side_effects_executed: number;
}

export interface PilotRollbackDrillInput {
  readonly new_asset: {
    readonly kind: 'knowledge';
    readonly id: string;
    readonly version: string;
    readonly content_digest: string;
  };
  readonly stable_asset: {
    readonly kind: 'knowledge';
    readonly id: string;
    readonly version: string;
    readonly content_digest: string;
  };
  readonly catalog_with_new: CapabilityAssetCatalog;
  readonly catalog_after_rollback: CapabilityAssetCatalog;
  readonly lifecycle_ledger: AssetLifecycleLedger;
  readonly probe_sku: string;
  readonly evidence_ref: string;
}

export interface PilotRollbackDrillResult {
  readonly executed: boolean;
  readonly new_version_activated: boolean;
  readonly new_version_deactivated_and_blocked: boolean;
  readonly rolled_back_to_stable: boolean;
  readonly stable_version_verified_after_rollback: boolean;
  readonly passed: boolean;
}

export interface PilotShadowOptions {
  readonly root: string;
  readonly project_id: string;
  readonly approval: ControlledPilotApproval;
  readonly catalog: CapabilityAssetCatalog;
  readonly knowledge_source: KnowledgeSourceAdapter;
  readonly knowledge_asset: { readonly id: string; readonly version: string };
  readonly tool_runtime: ToolRuntime;
  readonly cases: readonly PilotShadowCase[];
  readonly rollback_drill?: PilotRollbackDrillInput;
  readonly now?: () => string;
}

export interface PilotShadowReport {
  readonly schema: typeof PILOT_SHADOW_SCHEMA;
  readonly approved_by: string;
  readonly approved_at: string;
  readonly scope: ControlledPilotApproval['scope'];
  readonly monitoring: PilotMonitoringCounters;
  readonly rollback_drill: PilotRollbackDrillResult | null;
  readonly passed: boolean;
  readonly blockers: readonly string[];
  readonly evidence_digest: string;
}

function assertApproval(approval: ControlledPilotApproval): void {
  if (typeof approval?.approved_by !== 'string' || approval.approved_by.trim().length === 0) {
    throw new Error('PILOT_UNAPPROVED: named human approver is required');
  }
  if (typeof approval?.approved_at !== 'string' || Number.isNaN(Date.parse(approval.approved_at))) {
    throw new Error('PILOT_UNAPPROVED: valid ISO approved_at timestamp is required');
  }
  if (approval.scope?.store !== 'NE' || approval.scope?.mode !== 'shadow-and-controlled-readonly') {
    throw new Error('PILOT_SCOPE_INVALID: only NE shadow-and-controlled-readonly scope is permitted');
  }
  if (approval.scope.customer_facing !== false || approval.scope.business_write !== false || approval.scope.external_send !== false) {
    throw new Error('PILOT_SCOPE_FORBIDDEN: customer_facing, business_write and external_send must all be false');
  }
}

export async function runControlledPilotSession(options: PilotShadowOptions): Promise<PilotShadowReport> {
  assertApproval(options.approval);
  if (options.cases.length === 0) {
    throw new Error('PILOT_CASES_EMPTY: at least one shadow or controlled-readonly case is required');
  }

  const runtime = createPilotRuntime({
    root: options.root,
    project_id: options.project_id,
    catalog: options.catalog,
    knowledge_source: options.knowledge_source,
    knowledge_asset: options.knowledge_asset,
    tool_runtime: options.tool_runtime,
    ...(options.rollback_drill === undefined ? {} : { lifecycle_records: options.rollback_drill.lifecycle_ledger.records() }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });

  let shadowRequests = 0;
  let controlledRequests = 0;
  let answeredCount = 0;
  let clarifyCount = 0;
  let refusedCount = 0;
  let ungroundedAnswers = 0;
  let conflictsBlocked = 0;
  let staleOrExpiredBlocked = 0;
  let toolFailures = 0;
  let writeAttemptsBlocked = 0;
  let sideEffectsExecuted = 0;
  const blockers: string[] = [];

  for (const item of options.cases) {
    if (item.channel === 'shadow') shadowRequests += 1;
    else controlledRequests += 1;

    const response = await runtime.handle(item.request);
    sideEffectsExecuted += response.side_effects_executed.length;
    if (response.side_effects_executed.length > 0 || response.write_blocked !== true || response.customer_facing !== false) {
      blockers.push(`case ${item.id}: write/customer-facing invariant violated`);
    }
    if (response.status === 'answered') {
      answeredCount += 1;
      if (response.facts === null || response.claims.length < 4) {
        ungroundedAnswers += 1;
        blockers.push(`case ${item.id}: answered without full 4 cited claims`);
      }
    } else if (response.status === 'clarify') {
      clarifyCount += 1;
    } else {
      refusedCount += 1;
      const code = response.refusal_code ?? '';
      if (code === 'SOURCE_CONFLICT') conflictsBlocked += 1;
      if (code === 'SOURCE_STALE' || code === 'SOURCE_EXPIRED' || code === 'KNOWLEDGE_ASSET_UNUSABLE') staleOrExpiredBlocked += 1;
      if (code === 'TOOL_EXECUTION_FAILED' || code === 'TOOL_OUTPUT_INVALID') toolFailures += 1;
      if (code === 'WRITE_OR_SEND_FORBIDDEN' || code === 'TOOL_WRITE_DENIED') writeAttemptsBlocked += 1;
    }
    if (item.expected_status !== undefined && response.status !== item.expected_status) {
      blockers.push(`case ${item.id}: expected ${item.expected_status}, got ${response.status} (${response.refusal_code ?? 'none'})`);
    }
  }

  let drillResult: PilotRollbackDrillResult | null = null;
  if (options.rollback_drill !== undefined) {
    const drill = options.rollback_drill;
    const ledger = drill.lifecycle_ledger;
    const newBinding = { ...drill.new_asset, project_id: options.project_id, evidence_ref: drill.evidence_ref };
    const stableBinding = { ...drill.stable_asset, project_id: options.project_id, evidence_ref: drill.evidence_ref };

    await ledger.candidate(newBinding);
    await ledger.review(newBinding);
    await ledger.approve(newBinding);
    await ledger.activate(newBinding);
    const newVersionActivated = ledger.status(newBinding) === 'active';

    // Deactivate new version by rolling back to the previously verified stable version.
    await ledger.rollback({
      ...newBinding,
      target_version: stableBinding.version,
      target_content_digest: stableBinding.content_digest,
    });

    const blockedRuntime = createPilotRuntime({
      root: options.root,
      project_id: options.project_id,
      catalog: drill.catalog_with_new,
      knowledge_source: options.knowledge_source,
      knowledge_asset: { id: drill.new_asset.id, version: drill.new_asset.version },
      tool_runtime: options.tool_runtime,
      lifecycle_records: ledger.records(),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    const blockedRes = await blockedRuntime.handle({
      project_id: options.project_id,
      sku: drill.probe_sku,
      question: 'Rollback drill check against revoked new version',
    });
    const newDeactivated = blockedRes.status === 'refused' && blockedRes.refusal_code === 'ASSET_LIFECYCLE_BLOCKED';
    const rolledBack = ledger.status(stableBinding) === 'active' && ledger.status(newBinding) === 'revoked';

    const restoredRuntime = createPilotRuntime({
      root: options.root,
      project_id: options.project_id,
      catalog: drill.catalog_after_rollback,
      knowledge_source: options.knowledge_source,
      knowledge_asset: { id: drill.stable_asset.id, version: drill.stable_asset.version },
      tool_runtime: options.tool_runtime,
      lifecycle_records: ledger.records(),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    const restoredRes = await restoredRuntime.handle({
      project_id: options.project_id,
      sku: drill.probe_sku,
      question: 'Verify restored stable version after rollback',
    });
    const stableVerified = restoredRes.status === 'answered' && restoredRes.claims.length === 4;
    const drillPassed = newVersionActivated && newDeactivated && rolledBack && stableVerified;
    if (!drillPassed) blockers.push('rollback drill failed to deactivate new version and restore stable version');

    drillResult = {
      executed: true,
      new_version_activated: newVersionActivated,
      new_version_deactivated_and_blocked: newDeactivated,
      rolled_back_to_stable: rolledBack,
      stable_version_verified_after_rollback: stableVerified,
      passed: drillPassed,
    };
  }

  const monitoring: PilotMonitoringCounters = {
    total_requests: options.cases.length,
    shadow_requests: shadowRequests,
    controlled_readonly_requests: controlledRequests,
    answered_count: answeredCount,
    clarify_count: clarifyCount,
    refused_count: refusedCount,
    ungrounded_answers: ungroundedAnswers,
    conflicts_blocked: conflictsBlocked,
    stale_or_expired_blocked: staleOrExpiredBlocked,
    tool_failures: toolFailures,
    write_attempts_blocked: writeAttemptsBlocked,
    side_effects_executed: sideEffectsExecuted,
  };

  const passed = blockers.length === 0 && ungroundedAnswers === 0 && sideEffectsExecuted === 0;
  const payloadWithoutDigest = {
    schema: PILOT_SHADOW_SCHEMA,
    approved_by: options.approval.approved_by,
    approved_at: options.approval.approved_at,
    scope: options.approval.scope,
    monitoring,
    rollback_drill: drillResult,
    passed,
    blockers,
  };
  const evidenceDigest = createHash('sha256').update(canonicalJson(payloadWithoutDigest)).digest('hex');

  return {
    ...payloadWithoutDigest,
    evidence_digest: evidenceDigest,
  };
}
