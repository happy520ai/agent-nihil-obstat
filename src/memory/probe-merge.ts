import { createHash } from 'node:crypto';
import {
  ANCHOR_PROBE_CONTEXT_SCHEMA_VERSION,
  PROBE_EVIDENCE_DIGEST_MAX_RECORDS,
  computeEvidenceDigestDetailed,
  type AnchorProbeConflict,
  type AnchorProbeRecordStatus,
  type AnchorProbeRequest,
  type AnchorProbeResponse,
  type AnchorProbeSnapshot,
  type ProbeCandidate,
  type ProbeEdge,
  type ProbeEntryQuery,
  type ProbeEvidenceFingerprint,
} from './probe-contract.ts';
import type { ProbeStore } from './probe-store.ts';

export type DistributedProbeMode = 'LOCAL' | 'AS_OF' | 'COMMITTED' | 'QUORUM';
export type DistributedReplicaState = 'ACTIVE' | 'LAGGING' | 'JOINING' | 'SUSPECT' | 'FAILED' | 'REVOKED';
export type DistributedProbeConsistency = 'CONSISTENT' | 'PARTIAL' | 'UNKNOWN' | 'DEGRADED';
export type DistributedProbeOutcome = 'CONSISTENT' | 'PARTIAL' | 'UNKNOWN' | 'CANCELLED' | 'FAILED';
export type DistributedProbeStopReason =
  | 'NONE'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'NODE_UNAVAILABLE'
  | 'NODE_LAGGING'
  | 'QUORUM_UNMET'
  | 'SCOPE_DENIED';
export type DistributedNodeOutcome =
  | 'OK'
  | 'SCOPE_DENIED'
  | 'CLUSTER_EPOCH_MISMATCH'
  | 'VIEW_DIGEST_MISMATCH'
  | 'NODE_UNAVAILABLE'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'NOT_QUERIED'
  | 'LATE_DISCARDED';

export interface DistributedNodeQueryContext {
  readonly request: AnchorProbeRequest;
  readonly signal: AbortSignal;
  readonly nodeTimeoutMs: number;
}

export interface DistributedNodeResponse {
  readonly candidates: readonly ProbeCandidate[];
  readonly edges?: readonly ProbeEdge[];
  readonly commitIndex?: number;
  readonly viewDigest?: string;
  readonly evidenceDigest?: string;
  readonly state?: DistributedReplicaState;
  readonly clusterEpoch?: string | number;
}

export type DistributedNodeQuery = (
  request: AnchorProbeRequest,
  context: DistributedNodeQueryContext,
) => DistributedNodeResponse | Promise<DistributedNodeResponse>;

export interface DistributedReplicaNode {
  readonly replicaId: string;
  readonly store: ProbeStore;
  readonly projectScope?: string;
  readonly clusterEpoch?: string | number;
  readonly commitIndex?: number;
  readonly viewDigest?: string;
  readonly state?: DistributedReplicaState;
  readonly evidenceDigest?: string;
  readonly query?: DistributedNodeQuery;
}

export interface DistributedProbePartial {
  readonly coverage: number;
  readonly considered: number;
  readonly requested: number;
  readonly gaps: readonly string[];
  readonly failed_nodes: readonly string[];
  readonly stop_reason: DistributedProbeStopReason;
}

export interface DistributedProbeConflict {
  readonly conflict_id: string;
  readonly kind: 'content_hash' | 'status' | 'commit' | 'cluster_epoch';
  readonly fact_key: string | null;
  readonly record_ref: string | null;
  readonly nodes: readonly string[];
  readonly content_hashes: readonly string[];
  readonly statuses: readonly string[];
  readonly commits: readonly number[];
  readonly epochs: readonly string[];
  readonly status: 'unresolved';
}

export interface DistributedCandidateFingerprint {
  readonly record_ref: string;
  readonly content_hash: string;
  readonly fact_key: string | null;
  readonly status: AnchorProbeRecordStatus;
  readonly sources: readonly string[];
}

export interface DistributedNodeReport {
  readonly replica_id: string;
  readonly outcome: DistributedNodeOutcome;
  readonly commit_index: number | null;
  readonly evidence_digest: string | null;
  readonly latency_ms: number;
  readonly detail: string;
  readonly used: boolean;
}

export interface DistributedProbeMetadata {
  readonly mode: DistributedProbeMode;
  readonly requested_mode: DistributedProbeMode;
  readonly consistency: DistributedProbeConsistency;
  readonly evidence_origin: 'local' | 'primary' | 'replica';
  readonly cluster_epoch: string | number;
  readonly commit_index?: number;
  readonly primary_commit_index?: number;
  readonly evidence_digest: string;
  readonly quorum_size: number;
  readonly quorum_count: number;
  readonly quorum_digests: readonly string[];
  readonly stale: boolean;
  readonly historical: boolean;
  readonly degraded: boolean;
  readonly degradation_reason?: string;
  readonly max_lag: number | null;
  readonly partial: boolean;
  readonly stop_reason: DistributedProbeStopReason;
}

export interface DistributedProbeAnswer {
  readonly request_id: string;
  readonly outcome: DistributedProbeOutcome;
  readonly mode: DistributedProbeMode;
  readonly requested_mode: DistributedProbeMode;
  readonly consistency: DistributedProbeConsistency;
  readonly degraded: boolean;
  readonly evidence_origin: 'local' | 'primary' | 'replica';
  readonly metadata: DistributedProbeMetadata;
  readonly response: AnchorProbeResponse;
  readonly candidates: readonly DistributedCandidateFingerprint[];
  readonly conflicts: readonly DistributedProbeConflict[];
  readonly partial: DistributedProbePartial;
  readonly nodes: readonly DistributedNodeReport[];
  readonly elapsed_ms: number;
  readonly resources_released: boolean;
}

/**
 * T-147 / CV-05 extraction: scatter/gather merge, dedupe, conflict detection,
 * consistency/degradation computation and answer assembly.
 *
 * Pure boundary: the functions here take values in and return values out; the
 * only I/O primitive is `createHash` for context ids/digests. The store
 * adapter (`MergedProbeStore`) and the socket/transport-free coordinator live
 * in `distributed-probe.ts`, which re-exports nothing from here because these
 * helpers were never part of its public surface.
 */

export interface NodeInfo {
  readonly node: DistributedReplicaNode;
  readonly id: string;
}

export interface NodeSuccess {
  readonly id: string;
  readonly snapshot: AnchorProbeSnapshot;
  readonly candidates: readonly ProbeCandidate[];
  readonly edges: readonly ProbeEdge[];
  readonly commitIndex: number;
  readonly digest: string;
  readonly viewDigest: string | null;
  readonly state: DistributedReplicaState;
  readonly epoch: string | number;
  readonly latencyMs: number;
}

export interface NodeFailure {
  readonly id: string;
  readonly code: Exclude<DistributedNodeOutcome, 'OK' | 'NOT_QUERIED'>;
  readonly detail: string;
  readonly latencyMs: number;
}

export type NodeOutcome =
  | { readonly status: 'ok'; readonly success: NodeSuccess }
  | { readonly status: 'failed'; readonly failure: NodeFailure };

export interface ScatterResult {
  readonly outcomes: readonly NodeOutcome[];
  readonly aborted: boolean;
  readonly elapsedMs: number;
}

// ---------------------------------------------------------------------------
// Small value helpers
// ---------------------------------------------------------------------------

export function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareStrings);
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function fallbackSnapshot(request: AnchorProbeRequest): AnchorProbeSnapshot {
  return {
    project_scope: request.project_scope,
    ledger_digest: '0'.repeat(64),
    graph_revision: null,
    source_fingerprint: null,
    connected_digest: null,
  };
}

function contextIdFor(request: AnchorProbeRequest, snapshot: AnchorProbeSnapshot): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([request.request_id, request.project_scope, snapshot.ledger_digest, snapshot.graph_revision, snapshot.source_fingerprint, snapshot.connected_digest]))
    .digest('hex');
  return `ctx-${digest.slice(0, 32)}`;
}
// ---------------------------------------------------------------------------
// Candidate gathering: dedup, stable order, explicit conflicts
// ---------------------------------------------------------------------------

interface Observation {
  readonly candidate: ProbeCandidate;
  readonly source: string;
}

interface DedupedObservation {
  readonly candidate: ProbeCandidate;
  sources: string[];
}

interface GatherResult {
  readonly merged: readonly ProbeCandidate[];
  readonly fingerprints: readonly DistributedCandidateFingerprint[];
  readonly conflicts: readonly DistributedProbeConflict[];
  readonly requested: number;
  readonly considered: number;
  readonly edges: readonly ProbeEdge[];
}

export const DEDUPE_SEPARATOR = '\u0000';

function observationSortKey(observation: Observation): string {
  return [
    observation.candidate.record_ref,
    observation.candidate.content_hash,
    observation.candidate.status,
    observation.source,
  ].join(DEDUPE_SEPARATOR);
}

export function gatherCandidates(successes: readonly NodeSuccess[]): GatherResult {
  const observations: Observation[] = [];
  const edges: ProbeEdge[] = [];
  for (const success of successes) {
    for (const candidate of success.candidates) observations.push({ candidate, source: success.id });
    edges.push(...success.edges);
  }

  // Stable order first so dedup keeps a deterministic variant regardless of
  // node completion order; exact duplicates collapse, conflicting variants stay.
  //
  // The sort key is computed once per observation and reused, instead of being
  // rebuilt inside the comparator (which the engine calls O(n log n) times).
  // The key bytes and therefore the resulting order are unchanged.
  const keyed = observations.map((observation) => ({ observation, key: observationSortKey(observation) }));
  keyed.sort((left, right) => compareStrings(left.key, right.key));

  // Dedupe by (record_ref, content_hash, status) using nested maps instead of
  // a joined key string.
  //
  // A joined string would need the separator to be unambiguous, but a remote
  // payload's `record_ref` is only checked for being a string — it may legally
  // contain the separator itself. Nested maps make each field its own key, so
  // no escaping or separator assumption is needed.
  //
  // Insertion order is preserved, which keeps the merged order identical to
  // the previous string-key implementation.
  const dedupeByRef = new Map<string, Map<string, Map<string, DedupedObservation>>>();
  for (const { observation } of keyed) {
    const { record_ref: recordRef, content_hash: contentHash, status } = observation.candidate;
    let byHash = dedupeByRef.get(recordRef);
    if (byHash === undefined) {
      byHash = new Map();
      dedupeByRef.set(recordRef, byHash);
    }
    let byStatus = byHash.get(contentHash);
    if (byStatus === undefined) {
      byStatus = new Map();
      byHash.set(contentHash, byStatus);
    }
    const existing = byStatus.get(status);
    if (existing === undefined) {
      byStatus.set(status, { candidate: observation.candidate, sources: [observation.source] });
    } else if (!existing.sources.includes(observation.source)) {
      existing.sources.push(observation.source);
    }
  }
  const deduped: DedupedObservation[] = [];
  for (const byHash of dedupeByRef.values()) {
    for (const byStatus of byHash.values()) {
      for (const entry of byStatus.values()) deduped.push(entry);
    }
  }
  const merged = deduped.map((entry) => entry.candidate);

  const fingerprints: DistributedCandidateFingerprint[] = [];
  type PairFingerprint = {
    record_ref: string;
    content_hash: string;
    fact_key: string | null;
    status: AnchorProbeRecordStatus;
    sources: string[];
  };
  const byPair = new Map<string, Map<string, PairFingerprint>>();
  for (const entry of deduped) {
    const candidate = entry.candidate;
    // The pair key is the record reference plus the content hash. Building a
    // joined string for it allocates one long string per candidate; a nested
    // map keeps each field its own key and allocates nothing.
    let byHash = byPair.get(candidate.record_ref);
    if (byHash === undefined) {
      byHash = new Map();
      byPair.set(candidate.record_ref, byHash);
    }
    const existing = byHash.get(candidate.content_hash);
    if (existing === undefined) {
      byHash.set(candidate.content_hash, {
        record_ref: candidate.record_ref,
        content_hash: candidate.content_hash,
        fact_key: candidate.fact_key,
        status: candidate.status,
        sources: [...entry.sources],
      });
    } else if (!existing.sources.includes(entry.sources[0] as string)) {
      existing.sources.push(entry.sources[0] as string);
    }
  }
  for (const byHash of byPair.values()) {
    for (const fingerprint of byHash.values()) {
      fingerprints.push({ ...fingerprint, sources: uniqueSorted(fingerprint.sources) });
    }
  }
  fingerprints.sort((left, right) =>
    compareStrings(left.record_ref, right.record_ref) || compareStrings(left.content_hash, right.content_hash));

  const conflicts: DistributedProbeConflict[] = [];
  const byRef = new Map<string, DedupedObservation[]>();
  for (const entry of deduped) {
    const list = byRef.get(entry.candidate.record_ref);
    if (list === undefined) byRef.set(entry.candidate.record_ref, [entry]);
    else list.push(entry);
  }
  // The requested set is the number of distinct (record_ref, content_hash)
  // pairs, which is exactly what `byPair` indexes. It is counted here so the
  // nested map's size is not needed (its outer size counts references only).
  let requestedCount = 0;
  for (const byHash of byPair.values()) requestedCount += byHash.size;
  for (const [recordRef, variants] of [...byRef.entries()].sort((left, right) => compareStrings(left[0], right[0]))) {
    // A single variant can never conflict: the dedupe key already made
    // (record_ref, content_hash, status) unique, so one variant carries one
    // content hash, one status and one fact key, and the general path below
    // would push nothing. The common case is therefore answered without
    // allocating the four arrays and four sets that path needs.
    if (variants.length === 1) continue;
    const hashes = uniqueSorted(variants.map((variant) => variant.candidate.content_hash));
    const statuses = uniqueSorted(variants.map((variant) => variant.candidate.status));
    const factKeys = uniqueSorted(variants.map((variant) => variant.candidate.fact_key).filter((key): key is string => key !== null));
    const nodes = uniqueSorted(variants.flatMap((variant) => variant.sources));
    const factKey = factKeys.length === 1 ? (factKeys[0] as string) : null;
    if (hashes.length > 1) {
      conflicts.push({
        conflict_id: '',
        kind: 'content_hash',
        fact_key: factKey,
        record_ref: recordRef,
        nodes,
        content_hashes: hashes,
        statuses,
        commits: [],
        epochs: [],
        status: 'unresolved',
      });
    }
    if (statuses.length > 1) {
      conflicts.push({
        conflict_id: '',
        kind: 'status',
        fact_key: factKey,
        record_ref: recordRef,
        nodes,
        content_hashes: hashes,
        statuses,
        commits: [],
        epochs: [],
        status: 'unresolved',
      });
    }
  }

  return {
    merged,
    fingerprints,
    conflicts: assignConflictIds(conflicts),
    // The requested set is exactly the set of distinct (record_ref,
    // content_hash) pairs, which is what `byPair` already indexes — no second
    // pass is needed to count it.
    requested: requestedCount,
    considered: deduped.length,
    edges: dedupeEdges(edges),
  };
}

export function assignConflictIds(conflicts: readonly DistributedProbeConflict[]): DistributedProbeConflict[] {
  return conflicts.map((conflict, index) => ({ ...conflict, conflict_id: `dist-conflict-${index + 1}` }));
}

export function commitConflicts(successes: readonly NodeSuccess[]): DistributedProbeConflict[] {
  const conflicts: DistributedProbeConflict[] = [];
  const commits = [...new Set(successes.map((success) => success.commitIndex))].sort((left, right) => left - right);
  if (commits.length > 1) {
    conflicts.push({
      conflict_id: '',
      kind: 'commit',
      fact_key: 'distributed.commit',
      record_ref: null,
      nodes: uniqueSorted(successes.map((success) => success.id)),
      content_hashes: [],
      statuses: [],
      commits,
      epochs: [],
      status: 'unresolved',
    });
  }
  const epochs = uniqueSorted(successes.map((success) => String(success.epoch)));
  if (epochs.length > 1) {
    conflicts.push({
      conflict_id: '',
      kind: 'cluster_epoch',
      fact_key: 'distributed.cluster_epoch',
      record_ref: null,
      nodes: uniqueSorted(successes.map((success) => success.id)),
      content_hashes: [],
      statuses: [],
      commits: [],
      epochs,
      status: 'unresolved',
    });
  }
  return conflicts;
}

function dedupeEdges(edges: readonly ProbeEdge[]): ProbeEdge[] {
  const seen = new Set<string>();
  const result: ProbeEdge[] = [];
  for (const edge of edges) {
    const key = `${edge.from}${DEDUPE_SEPARATOR}${edge.to}${DEDUPE_SEPARATOR}${edge.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(edge);
  }
  result.sort((left, right) =>
    compareStrings(left.from, right.from)
    || compareStrings(left.to, right.to)
    || compareStrings(left.kind, right.kind));
  return result;
}

/**
 * Evidence digest of a candidate array, memoized by array identity.
 *
 * This is a pure function of the array contents, so a memo is only sound if
 * the array's contents cannot change between calls. The contract here is
 * explicit rather than inferred:
 *
 *   A candidate array obtained from a ProbeStore or from the replica
 *   transport is read-only for the lifetime of that array. It is never
 *   mutated in place; a new state produces a new array.
 *
 * The merge path honours this by construction — it builds its own arrays and
 * never edits a node's. A caller that mutates a shared candidate array in
 * place would violate the ProbeStore contract and make any identity-keyed
 * memo unsound; that is why the memo is keyed on the array rather than on a
 * caller-supplied "unchanged" flag that could be asserted without being true.
 *
 * Why this is safe to use on the verification path: the coordinator recomputes
 * the digest from the candidate contents to check a remote node's declared
 * digest (ADR-011 §8.1). A cache hit can only occur for an array that was
 * already digested once, which means the contents were validated and hashed;
 * identical contents must produce the identical digest. Any content change
 * produces a different array (no memo entry) and is recomputed.
 */
const digestByCandidateArray = new WeakMap<readonly ProbeCandidate[], string>();

export function digestCandidates(candidates: readonly ProbeCandidate[]): string {
  const cached = digestByCandidateArray.get(candidates);
  if (cached !== undefined) return cached;
  const digest = computeEvidenceDigestDetailed(
    candidates.map((candidate) => ({
      record_ref: candidate.record_ref,
      content_hash: candidate.content_hash,
      ...(candidate.fact_key === null ? {} : { fact_key: candidate.fact_key }),
      status: candidate.status,
    })),
    { limit: PROBE_EVIDENCE_DIGEST_MAX_RECORDS, allowTruncation: true },
  ).digest;
  digestByCandidateArray.set(candidates, digest);
  return digest;
}

/**
 * Digest memo, keyed on the identity of the fingerprint array.
 *
 * Only an immutable store hands out a stable array reference (see
 * `ProjectedProbeStore.fingerprints`, which is built once and never mutated),
 * so an identity hit means the very same tuples are being hashed again and the
 * previously computed digest is still correct. A mutable store returns a fresh
 * array on every call and therefore never hits; a caller that mutates an array
 * it did not get from such a store would be breaking the ProbeStore contract.
 *
 * The cache is weak so a discarded store does not pin its tuples in memory.
 */
const digestByFingerprintArray = new WeakMap<readonly ProbeEvidenceFingerprint[], string>();

/**
 * Evidence digest of a store's whole record set.
 *
 * When the store can produce the identity tuples directly (see
 * `ProbeStore.fingerprints`), the free-text body is never materialised. The
 * hashed set is the FULL candidate set either way — this changes how the
 * tuples are obtained, never which records are hashed (ADR-011 §18.2).
 */
export function digestStore(store: ProbeStore): string {
  if (typeof store.fingerprints === 'function') {
    const fingerprints = store.fingerprints();
    // Identity-keyed memo: an immutable store returns the same array for the
    // same committed state, so the digest need not be recomputed per query.
    const cached = digestByFingerprintArray.get(fingerprints);
    if (cached !== undefined) return cached;
    const digest = computeEvidenceDigestDetailed(
      fingerprints,
      { limit: PROBE_EVIDENCE_DIGEST_MAX_RECORDS, allowTruncation: true },
    ).digest;
    digestByFingerprintArray.set(fingerprints, digest);
    return digest;
  }
  const fingerprints = store.candidates().map((candidate) => ({
    record_ref: candidate.record_ref,
    content_hash: candidate.content_hash,
    ...(candidate.fact_key === null ? {} : { fact_key: candidate.fact_key }),
    status: candidate.status,
  }));
  return computeEvidenceDigestDetailed(
    fingerprints,
    { limit: PROBE_EVIDENCE_DIGEST_MAX_RECORDS, allowTruncation: true },
  ).digest;
}
export function matchesEntryQuery(candidate: ProbeCandidate, query: ProbeEntryQuery): boolean {
  if (query.fact_key !== undefined && candidate.fact_key !== query.fact_key) return false;
  if (query.task_id !== undefined && candidate.task_id !== query.task_id) return false;
  if (query.file !== undefined && candidate.file !== query.file) return false;
  if (query.symbol !== undefined && candidate.symbol !== query.symbol) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Answer assembly
// ---------------------------------------------------------------------------

export function consistencyFromResponse(response: AnchorProbeResponse): DistributedProbeConsistency {
  if (response.execution_status === 'FAILED') return 'UNKNOWN';
  if (response.budget_status.retrieval_completeness === 'COMPLETE_WITHIN_DECLARED_SCOPE') return 'CONSISTENT';
  if (response.budget_status.retrieval_completeness === 'UNKNOWN') return 'UNKNOWN';
  return 'PARTIAL';
}
interface AssembleInput {
  readonly request: AnchorProbeRequest;
  readonly response: AnchorProbeResponse;
  readonly candidates: readonly DistributedCandidateFingerprint[];
  readonly conflicts: readonly DistributedProbeConflict[];
  readonly failedNodes: readonly string[];
  readonly nodeReports: readonly DistributedNodeReport[];
  readonly mode: DistributedProbeMode;
  readonly requestedMode: DistributedProbeMode;
  readonly consistency: DistributedProbeConsistency;
  readonly degraded: boolean;
  readonly degradationReason?: string;
  readonly stopReason: DistributedProbeStopReason;
  readonly origin: 'local' | 'primary' | 'replica';
  readonly evidenceDigest: string;
  readonly clusterEpoch: string | number;
  readonly commitIndex?: number;
  readonly primaryCommitIndex?: number;
  readonly quorumSize: number;
  readonly quorumCount: number;
  readonly quorumDigests: readonly string[];
  readonly stale: boolean;
  readonly historical: boolean;
  readonly maxLag: number | null;
  readonly considered: number;
  readonly requested: number;
  readonly gaps: readonly string[];
  readonly elapsedMs: number;
  readonly resourcesReleased: boolean;
}

export function assembleAnswer(input: AssembleInput): DistributedProbeAnswer {
  const coverage = input.requested === 0
    ? (input.considered === 0 ? 0 : 1)
    : Math.min(1, input.considered / input.requested);
  const partialFlag = input.degraded
    || input.failedNodes.length > 0
    || input.conflicts.length > 0
    || input.stopReason !== 'NONE'
    || input.response.execution_status !== 'OK'
    || input.response.budget_status.retrieval_completeness !== 'COMPLETE_WITHIN_DECLARED_SCOPE';
  const outcome: DistributedProbeOutcome = input.stopReason === 'CANCELLED'
    ? 'CANCELLED'
    : input.response.execution_status === 'FAILED'
      ? 'FAILED'
      : input.consistency === 'DEGRADED'
        ? 'PARTIAL'
        : input.consistency;
  const metadata: DistributedProbeMetadata = {
    mode: input.mode,
    requested_mode: input.requestedMode,
    consistency: input.consistency,
    evidence_origin: input.origin,
    cluster_epoch: input.clusterEpoch,
    ...(input.commitIndex === undefined ? {} : { commit_index: input.commitIndex }),
    ...(input.primaryCommitIndex === undefined ? {} : { primary_commit_index: input.primaryCommitIndex }),
    evidence_digest: input.evidenceDigest,
    quorum_size: input.quorumSize,
    quorum_count: input.quorumCount,
    quorum_digests: input.quorumDigests,
    stale: input.stale,
    historical: input.historical,
    degraded: input.degraded,
    ...(input.degradationReason === undefined ? {} : { degradation_reason: input.degradationReason }),
    max_lag: input.maxLag,
    partial: partialFlag,
    stop_reason: input.stopReason,
  };
  return {
    request_id: input.request.request_id,
    outcome,
    mode: input.mode,
    requested_mode: input.requestedMode,
    consistency: input.consistency,
    degraded: input.degraded,
    evidence_origin: input.origin,
    metadata,
    response: input.response,
    candidates: input.candidates,
    conflicts: input.conflicts,
    partial: {
      coverage,
      considered: input.considered,
      requested: input.requested,
      gaps: input.gaps,
      failed_nodes: input.failedNodes,
      stop_reason: input.stopReason,
    },
    nodes: input.nodeReports,
    elapsed_ms: input.elapsedMs,
    resources_released: input.resourcesReleased,
  };
}
export function nodeReports(
  infos: readonly NodeInfo[],
  outcomes: readonly NodeOutcome[],
  usedIds: ReadonlySet<string>,
  local: { outcome: DistributedNodeOutcome; detail: string; used: boolean },
): DistributedNodeReport[] {
  const byId = new Map(outcomes.map((outcome) => [
    outcome.status === 'ok' ? outcome.success.id : outcome.failure.id,
    outcome,
  ]));
  const reports: DistributedNodeReport[] = [{
    replica_id: 'local',
    outcome: local.outcome,
    commit_index: null,
    evidence_digest: null,
    latency_ms: 0,
    detail: local.detail,
    used: local.used,
  }];
  for (const info of infos) {
    const outcome = byId.get(info.id);
    if (outcome === undefined) {
      reports.push({
        replica_id: info.id,
        outcome: 'NOT_QUERIED',
        commit_index: null,
        evidence_digest: null,
        latency_ms: 0,
        detail: 'node was not queried',
        used: false,
      });
      continue;
    }
    if (outcome.status === 'ok') {
      reports.push({
        replica_id: info.id,
        outcome: 'OK',
        commit_index: outcome.success.commitIndex,
        evidence_digest: outcome.success.digest,
        latency_ms: outcome.success.latencyMs,
        detail: `commit=${String(outcome.success.commitIndex)} state=${outcome.success.state}`,
        used: usedIds.has(info.id),
      });
    } else {
      reports.push({
        replica_id: info.id,
        outcome: outcome.failure.code,
        commit_index: null,
        evidence_digest: null,
        latency_ms: outcome.failure.latencyMs,
        detail: outcome.failure.detail,
        used: false,
      });
    }
  }
  return reports;
}
export function cancelledResponse(request: AnchorProbeRequest, snapshot: AnchorProbeSnapshot | null): AnchorProbeResponse {
  const resolved = snapshot ?? fallbackSnapshot(request);
  const required = request.required_facts ?? [];
  return {
    schema_version: ANCHOR_PROBE_CONTEXT_SCHEMA_VERSION,
    request_id: request.request_id,
    context_id: contextIdFor(request, resolved),
    snapshot: resolved,
    execution_status: 'FAILED',
    temporal_mode: request.temporal_mode,
    budget_status: {
      stop_reason: 'ERROR',
      retrieval_completeness: 'UNKNOWN',
      nodes_visited: 0,
      frontier_remaining: 0,
    },
    coverage_gate: {
      status: 'UNKNOWN',
      required_facts: required,
      missing_facts: [],
      unresolved_conflicts: [],
      requirements_origin: required.length > 0 ? 'caller_declared' : 'unknown',
    },
    l1_invariants: [{ invariant_id: 'probe.execution', status: 'violated', detail: 'distributed probe cancelled by caller' }],
    active_evidence: [],
    deprecated_tombstones: [],
    gaps: [],
    conflicts: [],
    untrusted: true,
  };
}

// ---------------------------------------------------------------------------
// Fingerprint helpers and distributed-conflict injection
// ---------------------------------------------------------------------------

export function safeFingerprints(candidates: readonly ProbeCandidate[]): DistributedCandidateFingerprint[] {
  const byPair = new Map<string, DistributedCandidateFingerprint>();
  for (const candidate of candidates) {
    const key = `${candidate.record_ref}${DEDUPE_SEPARATOR}${candidate.content_hash}`;
    const existing = byPair.get(key);
    if (existing === undefined) {
      byPair.set(key, {
        record_ref: candidate.record_ref,
        content_hash: candidate.content_hash,
        fact_key: candidate.fact_key,
        status: candidate.status,
        sources: ['local'],
      });
    }
  }
  return [...byPair.values()].sort((left, right) =>
    compareStrings(left.record_ref, right.record_ref) || compareStrings(left.content_hash, right.content_hash));
}

export function digestOrEmpty(fingerprints: readonly DistributedCandidateFingerprint[]): string {
  try {
    return computeEvidenceDigestDetailed(
      fingerprints.map((fingerprint) => ({
        record_ref: fingerprint.record_ref,
        content_hash: fingerprint.content_hash,
        ...(fingerprint.fact_key === null ? {} : { fact_key: fingerprint.fact_key }),
        status: fingerprint.status,
      })),
      { limit: PROBE_EVIDENCE_DIGEST_MAX_RECORDS, allowTruncation: true },
    ).digest;
  } catch {
    return computeEvidenceDigestDetailed([], { limit: PROBE_EVIDENCE_DIGEST_MAX_RECORDS, allowTruncation: true }).digest;
  }
}

/**
 * Surface distributed conflicts inside the unchanged AP-02 response so the
 * coverage gate can never report SUFFICIENT while a version/commit divergence
 * is unresolved. Shape and field vocabulary stay identical.
 */
export function injectDistributedConflicts(response: AnchorProbeResponse, conflicts: readonly DistributedProbeConflict[]): AnchorProbeResponse {
  if (conflicts.length === 0) return response;
  const known = new Set(response.conflicts.map((conflict) => conflict.conflict_id));
  const additions: AnchorProbeConflict[] = [];
  for (const conflict of conflicts) {
    if (known.has(conflict.conflict_id)) continue;
    const refs = conflict.record_ref === null
      ? (conflict.nodes.length > 0 ? conflict.nodes.slice(0, 64) : ['distributed'])
      : [conflict.record_ref];
    additions.push({
      conflict_id: conflict.conflict_id,
      fact_key: conflict.fact_key ?? (conflict.kind === 'commit' ? 'distributed.commit' : conflict.kind === 'cluster_epoch' ? 'distributed.cluster_epoch' : 'distributed.record'),
      record_refs: refs,
      status: 'unresolved',
    });
  }
  if (additions.length === 0) return response;
  const unresolved = [...response.coverage_gate.unresolved_conflicts];
  for (const addition of additions) {
    if (!unresolved.includes(addition.conflict_id)) unresolved.push(addition.conflict_id);
  }
  const status = response.coverage_gate.status === 'SUFFICIENT' ? 'INSUFFICIENT' : response.coverage_gate.status;
  return {
    ...response,
    conflicts: [...response.conflicts, ...additions],
    coverage_gate: {
      ...response.coverage_gate,
      status,
      unresolved_conflicts: unresolved,
    },
  };
}
