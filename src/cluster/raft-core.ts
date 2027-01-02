/**
 * Pure functional ANO-Raft consensus core (ADR-019 §3).
 *
 * Strictly deterministic and side-effect free:
 * - Never touches network, disk, wall clock, timers, or randomness.
 * - `stepRaft(state, event)` takes an immutable state and one input event and
 *   returns `{ state, effects }` without mutating the input state.
 * - Implements all ADR-019 clauses:
 *   B1 Unified persistence barrier (all outbound RPCs/responses gated);
 *   R2 Per-branch log persistence watermark (truncation resets watermark;
 *      requiredLogGen enforced even when requiredLogIndex === 0);
 *   Round-3 B1 Independent apply barrier (local WAL seal before persistent apply);
 *   R1 Complete PreCandidate -> Candidate transition, dual-majority voting,
 *      denied RequestVoteResponse never counted in votesGranted;
 *   B2 Unified 8-RPC term/role/leadershipGeneration/rpcSeq filtering;
 *   CheckQuorum (Ongaro PhD Dissertation §6.2) + silence window never blocking
 *      AppendEntries or InstallSnapshot (I2);
 *   B3 ReadIndex batch sealing at heartbeat dispatch + 4-tuple dedup;
 *   B4/R4/I6 Chunked InstallSnapshot mutex/offset continuity/pre-publish recheck
 *      (including lastApplied non-regression) and retained-suffix config rebuild;
 *   Joint Consensus two-phase reconfiguration (C_old -> C_old,new -> C_new),
 *      immediate config effect on append (I4), removed-leader step-down after
 *      C_new commit, and removed-server election without self-vote before commit.
 */

import {
  allReplicationPeers,
  allVotingMembers,
  configAtIndex,
  hasQuorum,
  isJointConfig,
  isVotingMember,
  RaftConfigError,
  recomputeEffectiveConfig,
  sameIdList,
  validateClusterConfig,
  type ClusterConfig,
  type ConfigValidationOptions,
  type NodeId,
} from './raft-config.ts';

export {
  allReplicationPeers,
  allVotingMembers,
  configAtIndex,
  hasQuorum,
  isJointConfig,
  isMajority,
  isVotingMember,
  RaftConfigError,
  recomputeEffectiveConfig,
  validateClusterConfig,
  type ClusterConfig,
  type ConfigValidationOptions,
  type NodeId,
} from './raft-config.ts';

// ---------------------------------------------------------------------------
// Core Types
// ---------------------------------------------------------------------------

export type RaftRole = 'follower' | 'pre_candidate' | 'candidate' | 'leader';

export type RaftErrorCode =
  | 'CLUSTER_NOT_LEADER'
  | 'CLUSTER_NO_QUORUM'
  | 'CLUSTER_READ_ONLY'
  | 'CLUSTER_CONFIG_CHANGE_IN_PROGRESS'
  | 'CLUSTER_NOT_READY'
  | 'CLUSTER_CONFIG_INVALID'
  | 'CLUSTER_CORRUPT_STORAGE';

export type RaftLogEntry =
  | {
      readonly index: number;
      readonly term: number;
      readonly kind: 'command';
      readonly opId: string;
      readonly payload: Uint8Array;
    }
  | {
      readonly index: number;
      readonly term: number;
      readonly kind: 'noop';
    }
  | {
      readonly index: number;
      readonly term: number;
      readonly kind: 'config';
      readonly config: ClusterConfig;
    };

export interface SnapshotMetadata {
  readonly lastIncludedIndex: number;
  readonly lastIncludedTerm: number;
  readonly lastIncludedConfig: ClusterConfig;
  readonly totalBytes: number;
  readonly payloadSha256: string;
}

export interface IncomingSnapshotTransfer {
  readonly transferId: string;
  readonly leaderId: NodeId;
  readonly term: number;
  readonly leadershipGeneration: number;
  readonly checkWindowSeq: number;
  readonly metadata: SnapshotMetadata;
  readonly expectedOffset: number;
  readonly awaitingStageConfirm: boolean;
}

export interface OutgoingSnapshotTransfer {
  readonly peerId: NodeId;
  readonly transferId: string;
  readonly lastIncludedIndex: number;
  readonly nextOffset: number;
}

export interface PersistBarrier {
  readonly requiredHardStateGen: number;
  readonly requiredLogGen: number;
  readonly requiredLogIndex: number;
  readonly requiredSnapshotGen: number;
}

export interface PendingOutboundMessage {
  readonly to: NodeId;
  readonly message: RaftRpcMessage;
  readonly barrier: PersistBarrier;
  readonly createdAtLogBranchGen: number;
  readonly createdAtSnapshotGen: number;
}

export interface SealedReadBatch {
  readonly roundId: number;
  readonly term: number;
  readonly leadershipGeneration: number;
  readonly configIndex: number;
  readonly readIndex: number;
  readonly acked: ReadonlySet<NodeId>;
  readonly requestIds: readonly string[];
}

export interface ConfirmedReadBatch {
  readonly term: number;
  readonly readIndex: number;
  readonly requestIds: readonly string[];
}

export interface InFlightRpcMeta {
  readonly peerId: NodeId;
  readonly kind: 'append_entries' | 'install_snapshot';
  readonly checkWindowSeq: number;
  readonly readRoundId: number;
  readonly transferId?: string;
}

export interface RaftTimingConfig {
  readonly heartbeatIntervalTicks: number;
  readonly minElectionTimeoutTicks: number;
  readonly maxElectionTimeoutTicks: number;
  readonly maxEntriesPerAppend: number;
}

// ---------------------------------------------------------------------------
// RPC Messages (8 types per ADR-019 §3.3.1)
// ---------------------------------------------------------------------------

export interface PreVoteRequestMsg {
  readonly type: 'pre_vote_request';
  readonly from: NodeId;
  readonly term: number;
  readonly preVoteRound: number;
  readonly lastLogIndex: number;
  readonly lastLogTerm: number;
}

export interface PreVoteResponseMsg {
  readonly type: 'pre_vote_response';
  readonly from: NodeId;
  readonly term: number;
  readonly preVoteRound: number;
  readonly granted: boolean;
}

export interface RequestVoteRequestMsg {
  readonly type: 'request_vote_request';
  readonly from: NodeId;
  readonly term: number;
  readonly lastLogIndex: number;
  readonly lastLogTerm: number;
}

export interface RequestVoteResponseMsg {
  readonly type: 'request_vote_response';
  readonly from: NodeId;
  readonly term: number;
  readonly voteGranted: boolean;
}

export interface AppendEntriesRequestMsg {
  readonly type: 'append_entries_request';
  readonly from: NodeId;
  readonly term: number;
  readonly leaderId: NodeId;
  readonly leadershipGeneration: number;
  readonly rpcSeq: number;
  readonly checkWindowSeq: number;
  readonly readRoundId: number;
  readonly prevLogIndex: number;
  readonly prevLogTerm: number;
  readonly entries: readonly RaftLogEntry[];
  readonly leaderCommit: number;
}

export interface AppendEntriesResponseMsg {
  readonly type: 'append_entries_response';
  readonly from: NodeId;
  readonly term: number;
  readonly leadershipGeneration: number;
  readonly rpcSeq: number;
  readonly checkWindowSeq: number;
  readonly readRoundId: number;
  readonly success: boolean;
  readonly matchIndex: number;
  /** Mandatory on log-mismatch rejection (0 when success or stale-term). */
  readonly conflictTerm: number;
  readonly conflictIndex: number;
}

export interface InstallSnapshotRequestMsg {
  readonly type: 'install_snapshot_request';
  readonly from: NodeId;
  readonly term: number;
  readonly leaderId: NodeId;
  readonly leadershipGeneration: number;
  readonly transferId: string;
  readonly checkWindowSeq: number;
  readonly metadata: SnapshotMetadata;
  readonly offset: number;
  readonly data: Uint8Array;
  readonly done: boolean;
}

export interface InstallSnapshotResponseMsg {
  readonly type: 'install_snapshot_response';
  readonly from: NodeId;
  readonly term: number;
  readonly leadershipGeneration: number;
  readonly transferId: string;
  readonly checkWindowSeq: number;
  readonly accepted: boolean;
  readonly nextOffset: number;
  readonly lastIncludedIndex: number;
}

export type RaftRpcMessage =
  | PreVoteRequestMsg
  | PreVoteResponseMsg
  | RequestVoteRequestMsg
  | RequestVoteResponseMsg
  | AppendEntriesRequestMsg
  | AppendEntriesResponseMsg
  | InstallSnapshotRequestMsg
  | InstallSnapshotResponseMsg;

// ---------------------------------------------------------------------------
// Input Events
// ---------------------------------------------------------------------------

export type RaftEvent =
  | { readonly type: 'tick'; readonly nextElectionTimeoutTicks?: number }
  | { readonly type: 'rpc'; readonly message: RaftRpcMessage }
  | {
      readonly type: 'persisted';
      readonly persistSeq: number;
      readonly hardStateGen: number;
      readonly logBranchGen: number;
      readonly logIndex: number;
      readonly snapshotGen: number;
      readonly snapshotIndex: number;
    }
  | { readonly type: 'applied'; readonly lastAppliedIndex: number }
  | { readonly type: 'client_propose'; readonly requestId: string; readonly opId: string; readonly payload: Uint8Array }
  | { readonly type: 'client_read'; readonly requestId: string; readonly consistency?: 'linearizable' | 'stale_local' }
  | {
      readonly type: 'client_change_config';
      readonly requestId: string;
      readonly nextVoters: readonly NodeId[];
      readonly nextLearners: readonly NodeId[];
    }
  | {
      readonly type: 'take_local_snapshot';
      readonly upToIndex: number;
      readonly totalBytes: number;
      readonly payloadSha256: string;
    }
  | {
      readonly type: 'snapshot_staged';
      readonly transferId: string;
      readonly ok: boolean;
      readonly payloadSha256: string;
    }
  | {
      readonly type: 'provide_snapshot_chunk';
      readonly peerId: NodeId;
      readonly transferId: string;
      readonly offset: number;
      readonly data: Uint8Array;
      readonly done: boolean;
    };

// ---------------------------------------------------------------------------
// Output Effects
// ---------------------------------------------------------------------------

export type RaftEffect =
  | {
      readonly type: 'persist_hard_state';
      readonly persistSeq: number;
      readonly hardStateGen: number;
      readonly currentTerm: number;
      readonly votedFor: NodeId | null;
    }
  | {
      readonly type: 'persist_entries';
      readonly persistSeq: number;
      readonly logBranchGen: number;
      readonly entries: readonly RaftLogEntry[];
      readonly lastLogIndex: number;
    }
  | {
      readonly type: 'truncate_log';
      readonly persistSeq: number;
      readonly logBranchGen: number;
      readonly keepIndex: number;
    }
  | {
      readonly type: 'persist_snapshot';
      readonly persistSeq: number;
      readonly snapshotGen: number;
      readonly logBranchGen: number;
      readonly metadata: SnapshotMetadata;
      readonly keepLogFromIndex: number;
      readonly lastLogIndex: number;
    }
  | {
      readonly type: 'write_snapshot_chunk';
      readonly transferId: string;
      readonly metadata: SnapshotMetadata;
      readonly offset: number;
      readonly data: Uint8Array;
      readonly done: boolean;
    }
  | {
      readonly type: 'abort_snapshot_stage';
      readonly transferId: string;
    }
  | {
      readonly type: 'restore_state_machine_snapshot';
      readonly metadata: SnapshotMetadata;
    }
  | {
      readonly type: 'request_snapshot_chunk';
      readonly peerId: NodeId;
      readonly transferId: string;
      readonly metadata: SnapshotMetadata;
      readonly offset: number;
    }
  | {
      readonly type: 'send_message';
      readonly to: NodeId;
      readonly message: RaftRpcMessage;
    }
  | {
      readonly type: 'apply_entries';
      readonly entries: readonly RaftLogEntry[];
    }
  | {
      readonly type: 'resolve_read';
      readonly requestId: string;
      readonly ok: true;
      readonly readIndex: number;
      readonly term: number;
      readonly consistency: 'linearizable' | 'stale_local';
      readonly canProduceGateVerdict: boolean;
    }
  | {
      readonly type: 'reject_client';
      readonly requestId: string;
      readonly errorCode: RaftErrorCode;
      readonly leaderHint: NodeId | null;
      readonly detail: string;
    }
  | {
      readonly type: 'proposal_accepted';
      readonly requestId: string;
      readonly index: number;
      readonly term: number;
    }
  | {
      readonly type: 'stepped_down';
      readonly reason: 'higher_term' | 'check_quorum_failed' | 'removed_from_config' | 'same_term_leader';
      readonly term: number;
    };

// ---------------------------------------------------------------------------
// State & Initialization
// ---------------------------------------------------------------------------

export interface RaftState {
  readonly nodeId: NodeId;
  readonly allowVoting: boolean;
  readonly validationOptions: ConfigValidationOptions;
  readonly timing: RaftTimingConfig;

  readonly role: RaftRole;
  readonly currentTerm: number;
  readonly votedFor: NodeId | null;
  readonly leaderId: NodeId | null;

  readonly snapshotIndex: number;
  readonly snapshotTerm: number;
  readonly snapshotConfig: ClusterConfig;
  readonly snapshotMetadata: SnapshotMetadata | null;
  readonly log: readonly RaftLogEntry[];

  readonly effectiveConfig: ClusterConfig;
  readonly effectiveConfigIndex: number;

  readonly commitIndex: number;
  readonly lastApplied: number;
  readonly applyEmittedIndex: number;

  // Unified persistence barrier & per-branch watermarks (B1, R2)
  readonly hardStateGen: number;
  readonly persistedHardStateGen: number;
  readonly logBranchGen: number;
  readonly persistedLogGen: number;
  readonly persistedLogIndex: number;
  readonly snapshotGen: number;
  readonly persistedSnapshotGen: number;
  readonly persistedSnapshotIndex: number;
  readonly nextPersistSeq: number;
  readonly pendingMessages: readonly PendingOutboundMessage[];

  // Election state (R1, I1, I2)
  readonly electionTicks: number;
  readonly currentElectionTimeoutTicks: number;
  readonly ticksSinceLeaderContact: number;
  readonly preVoteRound: number;
  readonly preVotesResponded: ReadonlySet<NodeId>;
  readonly preVotesGranted: ReadonlySet<NodeId>;
  readonly votesResponded: ReadonlySet<NodeId>;
  readonly votesGranted: ReadonlySet<NodeId>;

  // Leader state (B2, B3, CheckQuorum §6.2)
  readonly leadershipGeneration: number;
  readonly nextRpcSeq: number;
  readonly inFlightRpcs: ReadonlyMap<number, InFlightRpcMeta>;
  readonly heartbeatTicks: number;
  readonly checkQuorumTicks: number;
  readonly checkWindowSeq: number;
  readonly checkQuorumAcked: ReadonlySet<NodeId>;
  readonly nextIndex: ReadonlyMap<NodeId, number>;
  readonly matchIndex: ReadonlyMap<NodeId, number>;
  readonly outgoingSnapshots: ReadonlyMap<NodeId, OutgoingSnapshotTransfer>;
  readonly nextTransferSeq: number;

  // ReadIndex state (B3)
  readonly openReadRequests: readonly string[];
  readonly nextReadRoundId: number;
  readonly sealedReadBatches: readonly SealedReadBatch[];
  readonly confirmedReadBatches: readonly ConfirmedReadBatch[];

  // Incoming snapshot staging mutex (I6)
  readonly incomingSnapshot: IncomingSnapshotTransfer | null;
}

export interface CreateRaftStateOptions {
  readonly nodeId: NodeId;
  readonly allowVoting?: boolean;
  readonly currentTerm?: number;
  readonly votedFor?: NodeId | null;
  readonly snapshotIndex?: number;
  readonly snapshotTerm?: number;
  readonly snapshotConfig: ClusterConfig;
  readonly snapshotMetadata?: SnapshotMetadata | null;
  readonly log?: readonly RaftLogEntry[];
  readonly persistedLastApplied?: number;
  readonly timing?: Partial<RaftTimingConfig>;
  readonly initialElectionTimeoutTicks?: number;
  readonly validationOptions?: ConfigValidationOptions;
}

export interface StepResult {
  readonly state: RaftState;
  readonly effects: readonly RaftEffect[];
}

const DEFAULT_TIMING: RaftTimingConfig = {
  heartbeatIntervalTicks: 1,
  minElectionTimeoutTicks: 10,
  maxElectionTimeoutTicks: 20,
  maxEntriesPerAppend: 64,
};

function assertNonNegInt(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RaftConfigError('CLUSTER_CORRUPT_STORAGE', `${name} must be a non-negative integer, got ${String(value)}`);
  }
}

export function createRaftState(options: CreateRaftStateOptions): RaftState {
  const validationOptions: ConfigValidationOptions = options.validationOptions ?? {};
  const timing: RaftTimingConfig = {
    heartbeatIntervalTicks: options.timing?.heartbeatIntervalTicks ?? DEFAULT_TIMING.heartbeatIntervalTicks,
    minElectionTimeoutTicks: options.timing?.minElectionTimeoutTicks ?? DEFAULT_TIMING.minElectionTimeoutTicks,
    maxElectionTimeoutTicks: options.timing?.maxElectionTimeoutTicks ?? DEFAULT_TIMING.maxElectionTimeoutTicks,
    maxEntriesPerAppend: options.timing?.maxEntriesPerAppend ?? DEFAULT_TIMING.maxEntriesPerAppend,
  };
  if (
    !Number.isSafeInteger(timing.heartbeatIntervalTicks)
    || timing.heartbeatIntervalTicks < 1
    || !Number.isSafeInteger(timing.minElectionTimeoutTicks)
    || timing.minElectionTimeoutTicks <= timing.heartbeatIntervalTicks
    || !Number.isSafeInteger(timing.maxElectionTimeoutTicks)
    || timing.maxElectionTimeoutTicks < timing.minElectionTimeoutTicks
    || !Number.isSafeInteger(timing.maxEntriesPerAppend)
    || timing.maxEntriesPerAppend < 1
  ) {
    throw new RaftConfigError('CLUSTER_CONFIG_INVALID', 'invalid Raft timing configuration');
  }

  const initialTimeout = options.initialElectionTimeoutTicks ?? timing.minElectionTimeoutTicks;
  if (
    !Number.isSafeInteger(initialTimeout)
    || initialTimeout < timing.minElectionTimeoutTicks
    || initialTimeout > timing.maxElectionTimeoutTicks
  ) {
    throw new RaftConfigError('CLUSTER_CONFIG_INVALID', 'initialElectionTimeoutTicks out of [min, max] bounds');
  }

  const currentTerm = options.currentTerm ?? 0;
  assertNonNegInt(currentTerm, 'currentTerm');
  const snapshotIndex = options.snapshotIndex ?? 0;
  const snapshotTerm = options.snapshotTerm ?? 0;
  assertNonNegInt(snapshotIndex, 'snapshotIndex');
  assertNonNegInt(snapshotTerm, 'snapshotTerm');
  if (snapshotIndex === 0 && snapshotTerm !== 0) {
    throw new RaftConfigError('CLUSTER_CORRUPT_STORAGE', 'snapshotTerm must be 0 when snapshotIndex is 0');
  }

  const snapshotConfig = validateClusterConfig(options.snapshotConfig, validationOptions);
  const rawLog = options.log ?? [];
  const log: RaftLogEntry[] = [];
  for (let i = 0; i < rawLog.length; i += 1) {
    const entry = rawLog[i]!;
    const expectedIndex = snapshotIndex + i + 1;
    if (entry.index !== expectedIndex) {
      throw new RaftConfigError(
        'CLUSTER_CORRUPT_STORAGE',
        `log index discontinuity: expected ${String(expectedIndex)}, got ${String(entry.index)}`,
      );
    }
    assertNonNegInt(entry.term, `log[${String(entry.index)}].term`);
    if (entry.kind === 'config') {
      log.push({ ...entry, config: validateClusterConfig(entry.config, validationOptions) });
    } else {
      log.push(entry);
    }
  }

  const lastIdx = snapshotIndex + log.length;
  const persistedLastApplied = options.persistedLastApplied ?? snapshotIndex;
  assertNonNegInt(persistedLastApplied, 'persistedLastApplied');
  // ADR-019 R4: startup consistency invariant snapshotIndex <= lastApplied <= sealedLastIndex.
  if (persistedLastApplied < snapshotIndex || persistedLastApplied > lastIdx) {
    throw new RaftConfigError(
      'CLUSTER_CORRUPT_STORAGE',
      `persistedLastApplied (${String(persistedLastApplied)}) outside [snapshotIndex=${String(snapshotIndex)}, lastLogIndex=${String(lastIdx)}]`,
    );
  }

  // ADR-019 B4: rebuild effective configuration from snapshotConfig + retained log suffix before serving.
  const { config: effectiveConfig, configIndex: effectiveConfigIndex } = recomputeEffectiveConfig(
    snapshotIndex,
    snapshotConfig,
    log,
  );

  const allowVoting = options.allowVoting ?? true;
  if (!allowVoting && isVotingMember(options.nodeId, effectiveConfig)) {
    throw new RaftConfigError(
      'CLUSTER_CONFIG_INVALID',
      `non-voting node ${options.nodeId} (allowVoting=false) cannot appear in voting membership`,
    );
  }

  // ADR-019 R4: initialize commitIndex = max(snapshotIndex, persistedLastApplied).
  const initialCommit = Math.max(snapshotIndex, persistedLastApplied);
  const snapshotMetadata = options.snapshotMetadata ?? (snapshotIndex > 0
    ? {
        lastIncludedIndex: snapshotIndex,
        lastIncludedTerm: snapshotTerm,
        lastIncludedConfig: snapshotConfig,
        totalBytes: 0,
        payloadSha256: '',
      }
    : null);

  return {
    nodeId: options.nodeId,
    allowVoting,
    validationOptions,
    timing,
    role: 'follower',
    currentTerm,
    votedFor: options.votedFor ?? null,
    leaderId: null,
    snapshotIndex,
    snapshotTerm,
    snapshotConfig,
    snapshotMetadata,
    log,
    effectiveConfig,
    effectiveConfigIndex,
    commitIndex: initialCommit,
    lastApplied: persistedLastApplied,
    applyEmittedIndex: persistedLastApplied,
    hardStateGen: 0,
    persistedHardStateGen: 0,
    logBranchGen: 0,
    persistedLogGen: 0,
    persistedLogIndex: lastIdx,
    snapshotGen: 0,
    persistedSnapshotGen: 0,
    persistedSnapshotIndex: snapshotIndex,
    nextPersistSeq: 1,
    pendingMessages: [],
    electionTicks: 0,
    currentElectionTimeoutTicks: initialTimeout,
    ticksSinceLeaderContact: timing.minElectionTimeoutTicks,
    preVoteRound: 0,
    preVotesResponded: new Set<NodeId>(),
    preVotesGranted: new Set<NodeId>(),
    votesResponded: new Set<NodeId>(),
    votesGranted: new Set<NodeId>(),
    leadershipGeneration: 0,
    nextRpcSeq: 1,
    inFlightRpcs: new Map<number, InFlightRpcMeta>(),
    heartbeatTicks: 0,
    checkQuorumTicks: 0,
    checkWindowSeq: 0,
    checkQuorumAcked: new Set<NodeId>(),
    nextIndex: new Map<NodeId, number>(),
    matchIndex: new Map<NodeId, number>(),
    outgoingSnapshots: new Map<NodeId, OutgoingSnapshotTransfer>(),
    nextTransferSeq: 1,
    openReadRequests: [],
    nextReadRoundId: 1,
    sealedReadBatches: [],
    confirmedReadBatches: [],
    incomingSnapshot: null,
  };
}

// ---------------------------------------------------------------------------
// Internal Working Draft (never mutates caller's RaftState)
// ---------------------------------------------------------------------------

interface Draft {
  readonly nodeId: NodeId;
  readonly allowVoting: boolean;
  readonly validationOptions: ConfigValidationOptions;
  readonly timing: RaftTimingConfig;

  role: RaftRole;
  currentTerm: number;
  votedFor: NodeId | null;
  leaderId: NodeId | null;

  snapshotIndex: number;
  snapshotTerm: number;
  snapshotConfig: ClusterConfig;
  snapshotMetadata: SnapshotMetadata | null;
  log: RaftLogEntry[];

  effectiveConfig: ClusterConfig;
  effectiveConfigIndex: number;

  commitIndex: number;
  lastApplied: number;
  applyEmittedIndex: number;

  hardStateGen: number;
  persistedHardStateGen: number;
  logBranchGen: number;
  persistedLogGen: number;
  persistedLogIndex: number;
  snapshotGen: number;
  persistedSnapshotGen: number;
  persistedSnapshotIndex: number;
  nextPersistSeq: number;
  pendingMessages: PendingOutboundMessage[];

  electionTicks: number;
  currentElectionTimeoutTicks: number;
  ticksSinceLeaderContact: number;
  preVoteRound: number;
  preVotesResponded: Set<NodeId>;
  preVotesGranted: Set<NodeId>;
  votesResponded: Set<NodeId>;
  votesGranted: Set<NodeId>;

  leadershipGeneration: number;
  nextRpcSeq: number;
  inFlightRpcs: Map<number, InFlightRpcMeta>;
  heartbeatTicks: number;
  checkQuorumTicks: number;
  checkWindowSeq: number;
  checkQuorumAcked: Set<NodeId>;
  nextIndex: Map<NodeId, number>;
  matchIndex: Map<NodeId, number>;
  outgoingSnapshots: Map<NodeId, OutgoingSnapshotTransfer>;
  nextTransferSeq: number;

  openReadRequests: string[];
  nextReadRoundId: number;
  sealedReadBatches: SealedReadBatch[];
  confirmedReadBatches: ConfirmedReadBatch[];

  incomingSnapshot: IncomingSnapshotTransfer | null;
  readonly effects: RaftEffect[];
}

function toDraft(state: RaftState): Draft {
  return {
    nodeId: state.nodeId,
    allowVoting: state.allowVoting,
    validationOptions: state.validationOptions,
    timing: state.timing,
    role: state.role,
    currentTerm: state.currentTerm,
    votedFor: state.votedFor,
    leaderId: state.leaderId,
    snapshotIndex: state.snapshotIndex,
    snapshotTerm: state.snapshotTerm,
    snapshotConfig: state.snapshotConfig,
    snapshotMetadata: state.snapshotMetadata,
    log: [...state.log],
    effectiveConfig: state.effectiveConfig,
    effectiveConfigIndex: state.effectiveConfigIndex,
    commitIndex: state.commitIndex,
    lastApplied: state.lastApplied,
    applyEmittedIndex: state.applyEmittedIndex,
    hardStateGen: state.hardStateGen,
    persistedHardStateGen: state.persistedHardStateGen,
    logBranchGen: state.logBranchGen,
    persistedLogGen: state.persistedLogGen,
    persistedLogIndex: state.persistedLogIndex,
    snapshotGen: state.snapshotGen,
    persistedSnapshotGen: state.persistedSnapshotGen,
    persistedSnapshotIndex: state.persistedSnapshotIndex,
    nextPersistSeq: state.nextPersistSeq,
    pendingMessages: [...state.pendingMessages],
    electionTicks: state.electionTicks,
    currentElectionTimeoutTicks: state.currentElectionTimeoutTicks,
    ticksSinceLeaderContact: state.ticksSinceLeaderContact,
    preVoteRound: state.preVoteRound,
    preVotesResponded: new Set(state.preVotesResponded),
    preVotesGranted: new Set(state.preVotesGranted),
    votesResponded: new Set(state.votesResponded),
    votesGranted: new Set(state.votesGranted),
    leadershipGeneration: state.leadershipGeneration,
    nextRpcSeq: state.nextRpcSeq,
    inFlightRpcs: new Map(state.inFlightRpcs),
    heartbeatTicks: state.heartbeatTicks,
    checkQuorumTicks: state.checkQuorumTicks,
    checkWindowSeq: state.checkWindowSeq,
    checkQuorumAcked: new Set(state.checkQuorumAcked),
    nextIndex: new Map(state.nextIndex),
    matchIndex: new Map(state.matchIndex),
    outgoingSnapshots: new Map(state.outgoingSnapshots),
    nextTransferSeq: state.nextTransferSeq,
    openReadRequests: [...state.openReadRequests],
    nextReadRoundId: state.nextReadRoundId,
    sealedReadBatches: [...state.sealedReadBatches],
    confirmedReadBatches: [...state.confirmedReadBatches],
    incomingSnapshot: state.incomingSnapshot,
    effects: [],
  };
}

function freezeDraft(d: Draft): StepResult {
  const { effects, ...rest } = d;
  return { state: rest, effects };
}

// ---------------------------------------------------------------------------
// Pure Helpers over Draft / RaftState
// ---------------------------------------------------------------------------

export function lastLogIndex(state: Pick<RaftState, 'snapshotIndex' | 'log'>): number {
  return state.snapshotIndex + state.log.length;
}

export function entryAt(state: Pick<RaftState, 'snapshotIndex' | 'log'>, index: number): RaftLogEntry | undefined {
  if (index <= state.snapshotIndex) return undefined;
  return state.log[index - state.snapshotIndex - 1];
}

export function termAt(
  state: Pick<RaftState, 'snapshotIndex' | 'snapshotTerm' | 'log'>,
  index: number,
): number {
  if (index === 0) return 0;
  if (index === state.snapshotIndex) return state.snapshotTerm;
  const entry = entryAt(state, index);
  return entry === undefined ? 0 : entry.term;
}

export function lastLogTerm(state: Pick<RaftState, 'snapshotIndex' | 'snapshotTerm' | 'log'>): number {
  return termAt(state, lastLogIndex(state));
}

function isLogUpToDate(cTerm: number, cIndex: number, vTerm: number, vIndex: number): boolean {
  return cTerm > vTerm || (cTerm === vTerm && cIndex >= vIndex);
}

/**
 * Leader's safe persisted self matchIndex (ADR-019 R2 / §3.2).
 * Never retains a pre-truncation high-water mark after branch switch.
 */
export function durableSelfMatchIndex(state: RaftState | Draft): number {
  if (
    state.persistedHardStateGen === state.hardStateGen
    && state.persistedSnapshotGen === state.snapshotGen
    && state.persistedLogGen === state.logBranchGen
  ) {
    return Math.min(state.persistedLogIndex, lastLogIndex(state));
  }
  return state.persistedSnapshotIndex;
}

function hasCommittedCurrentTerm(d: Draft): boolean {
  return d.commitIndex > 0 && termAt(d, d.commitIndex) === d.currentTerm;
}

function isInLeaderSilenceWindow(d: Draft): boolean {
  if (d.role === 'follower') {
    return d.leaderId !== null && d.ticksSinceLeaderContact < d.timing.minElectionTimeoutTicks;
  }
  if (d.role === 'leader') {
    return d.checkQuorumTicks < d.timing.minElectionTimeoutTicks;
  }
  // PreCandidate and Candidate are never inside a leader silence window (I2).
  return false;
}

function canStartElection(d: Draft): boolean {
  if (!d.allowVoting) return false;
  if (isVotingMember(d.nodeId, d.effectiveConfig)) return true;
  // Dissertation §4.2.2 / ADR-019 §3.6: a removed voter may still run before C_new commits.
  return d.commitIndex < d.effectiveConfigIndex;
}

function isBarrierSatisfied(d: Draft, barrier: PersistBarrier): boolean {
  if (d.persistedHardStateGen < barrier.requiredHardStateGen) return false;
  if (d.persistedSnapshotGen < barrier.requiredSnapshotGen) return false;
  // R2: ALWAYS enforce persistedLogGen >= requiredLogGen, even when requiredLogIndex === 0.
  if (d.persistedLogGen < barrier.requiredLogGen) return false;
  if (barrier.requiredLogIndex > 0) {
    return d.persistedLogGen === barrier.requiredLogGen
      && d.persistedLogIndex >= barrier.requiredLogIndex;
  }
  return true;
}

function queueMessage(d: Draft, to: NodeId, message: RaftRpcMessage, requiredLogIndex = 0): void {
  const barrier: PersistBarrier = {
    requiredHardStateGen: d.hardStateGen,
    requiredLogGen: d.logBranchGen,
    requiredLogIndex,
    requiredSnapshotGen: d.snapshotGen,
  };
  if (isBarrierSatisfied(d, barrier)) {
    d.effects.push({ type: 'send_message', to, message });
    return;
  }
  d.pendingMessages.push({
    to,
    message,
    barrier,
    createdAtLogBranchGen: d.logBranchGen,
    createdAtSnapshotGen: d.snapshotGen,
  });
}

function flushPendingMessages(d: Draft): void {
  if (d.pendingMessages.length === 0) return;
  const remaining: PendingOutboundMessage[] = [];
  for (const pm of d.pendingMessages) {
    if (isBarrierSatisfied(d, pm.barrier)) {
      d.effects.push({ type: 'send_message', to: pm.to, message: pm.message });
    } else {
      remaining.push(pm);
    }
  }
  d.pendingMessages = remaining;
}

/** Discard un-flushed positive AppendEntriesResponses invalidated by truncation or snapshot (B1). */
function pruneStalePendingMessages(d: Draft): void {
  d.pendingMessages = d.pendingMessages.filter((pm) => {
    if (pm.message.type === 'append_entries_response' && pm.message.success) {
      return pm.createdAtLogBranchGen === d.logBranchGen && pm.createdAtSnapshotGen === d.snapshotGen;
    }
    return true;
  });
}

function persistHardState(d: Draft): void {
  d.hardStateGen += 1;
  const persistSeq = d.nextPersistSeq;
  d.nextPersistSeq += 1;
  d.effects.push({
    type: 'persist_hard_state',
    persistSeq,
    hardStateGen: d.hardStateGen,
    currentTerm: d.currentTerm,
    votedFor: d.votedFor,
  });
}

function refreshEffectiveConfig(d: Draft): boolean {
  const prevIndex = d.effectiveConfigIndex;
  const rebuilt = recomputeEffectiveConfig(d.snapshotIndex, d.snapshotConfig, d.log);
  d.effectiveConfig = rebuilt.config;
  d.effectiveConfigIndex = rebuilt.configIndex;
  return d.effectiveConfigIndex !== prevIndex;
}

function failAllPendingReads(d: Draft, errorCode: RaftErrorCode, detail: string): void {
  const ids: string[] = [...d.openReadRequests];
  for (const batch of d.sealedReadBatches) ids.push(...batch.requestIds);
  for (const batch of d.confirmedReadBatches) ids.push(...batch.requestIds);
  d.openReadRequests = [];
  d.sealedReadBatches = [];
  d.confirmedReadBatches = [];
  for (const requestId of ids) {
    d.effects.push({ type: 'reject_client', requestId, errorCode, leaderHint: d.leaderId, detail });
  }
}

/** Re-queue in-flight sealed ReadIndex batches when effectiveConfigIndex changes (B3 / CE-3). */
function requeueSealedReadsForNewConfig(d: Draft): void {
  if (d.sealedReadBatches.length === 0) return;
  for (const batch of d.sealedReadBatches) {
    d.openReadRequests.push(...batch.requestIds);
  }
  d.sealedReadBatches = [];
}

function resolveConfirmedReads(d: Draft): void {
  if (d.confirmedReadBatches.length === 0) return;
  const remaining: ConfirmedReadBatch[] = [];
  for (const batch of d.confirmedReadBatches) {
    if (d.lastApplied >= batch.readIndex) {
      for (const requestId of batch.requestIds) {
        d.effects.push({
          type: 'resolve_read',
          requestId,
          ok: true,
          readIndex: batch.readIndex,
          term: batch.term,
          consistency: 'linearizable',
          canProduceGateVerdict: true,
        });
      }
    } else {
      remaining.push(batch);
    }
  }
  d.confirmedReadBatches = remaining;
}

/**
 * Round-3 B1 Independent Apply Barrier (CE-12):
 * Local persistent apply(i) is ONLY emitted once local WAL seal & snapshot
 * persistence have completed through i (`persistedLogGen === logBranchGen &&
 * i <= persistedLogIndex`).
 */
function emitApplyReadyEntries(d: Draft): void {
  if (
    d.persistedHardStateGen !== d.hardStateGen
    || d.persistedSnapshotGen !== d.snapshotGen
    || d.persistedLogGen !== d.logBranchGen
  ) {
    return;
  }
  const safeTarget = Math.min(d.commitIndex, d.persistedLogIndex, lastLogIndex(d));
  if (safeTarget <= d.applyEmittedIndex) return;
  const startIndex = Math.max(d.applyEmittedIndex + 1, d.snapshotIndex + 1);
  const toApply: RaftLogEntry[] = [];
  for (let idx = startIndex; idx <= safeTarget; idx += 1) {
    const entry = entryAt(d, idx);
    if (entry !== undefined) toApply.push(entry);
  }
  if (toApply.length > 0) {
    d.applyEmittedIndex = safeTarget;
    d.effects.push({ type: 'apply_entries', entries: toApply });
  }
}

const MAX_IN_FLIGHT_RPCS = 512;

function recordInFlightRpc(d: Draft, rpcSeq: number, meta: InFlightRpcMeta): void {
  if (d.inFlightRpcs.size >= MAX_IN_FLIGHT_RPCS) {
    const oldestKey = d.inFlightRpcs.keys().next().value;
    if (oldestKey !== undefined) d.inFlightRpcs.delete(oldestKey);
  }
  d.inFlightRpcs.set(rpcSeq, meta);
}

function adoptHigherTerm(d: Draft, newTerm: number, leaderId: NodeId | null): void {
  const wasLeader = d.role === 'leader';
  d.currentTerm = newTerm;
  d.votedFor = null;
  d.role = 'follower';
  d.leaderId = leaderId;
  d.preVotesResponded.clear();
  d.preVotesGranted.clear();
  d.votesResponded.clear();
  d.votesGranted.clear();
  d.inFlightRpcs.clear();
  d.outgoingSnapshots.clear();
  d.checkQuorumAcked.clear();
  if (d.incomingSnapshot !== null) {
    d.effects.push({ type: 'abort_snapshot_stage', transferId: d.incomingSnapshot.transferId });
    d.incomingSnapshot = null;
  }
  failAllPendingReads(d, 'CLUSTER_NOT_LEADER', `stepped down on higher term ${String(newTerm)}`);
  persistHardState(d);
  if (wasLeader) {
    d.effects.push({ type: 'stepped_down', reason: 'higher_term', term: newTerm });
  }
}

function stepDownInCurrentTerm(
  d: Draft,
  reason: 'check_quorum_failed' | 'removed_from_config' | 'same_term_leader',
  leaderId: NodeId | null,
): void {
  const wasLeader = d.role === 'leader';
  d.role = 'follower';
  d.leaderId = leaderId;
  d.preVotesResponded.clear();
  d.preVotesGranted.clear();
  d.votesResponded.clear();
  d.votesGranted.clear();
  d.inFlightRpcs.clear();
  d.outgoingSnapshots.clear();
  d.checkQuorumAcked.clear();
  failAllPendingReads(d, 'CLUSTER_NOT_LEADER', `stepped down: ${reason}`);
  if (wasLeader) {
    d.effects.push({ type: 'stepped_down', reason, term: d.currentTerm });
  }
}

function resetElectionTimer(d: Draft, nextTimeout?: number): void {
  d.electionTicks = 0;
  if (nextTimeout !== undefined) {
    if (
      !Number.isSafeInteger(nextTimeout)
      || nextTimeout < d.timing.minElectionTimeoutTicks
      || nextTimeout > d.timing.maxElectionTimeoutTicks
    ) {
      throw new RaftConfigError('CLUSTER_CONFIG_INVALID', 'nextElectionTimeoutTicks out of [min, max] bounds');
    }
    d.currentElectionTimeoutTicks = nextTimeout;
  }
}

// ---------------------------------------------------------------------------
// Election Transitions (R1, I1, I2)
// ---------------------------------------------------------------------------

function startPreVote(d: Draft, nextTimeout?: number): void {
  d.role = 'pre_candidate';
  d.leaderId = null;
  d.preVoteRound += 1;
  d.preVotesResponded.clear();
  d.preVotesGranted.clear();
  d.votesResponded.clear();
  d.votesGranted.clear();
  resetElectionTimer(d, nextTimeout);

  if (isVotingMember(d.nodeId, d.effectiveConfig)) {
    d.preVotesResponded.add(d.nodeId);
    d.preVotesGranted.add(d.nodeId);
  }

  if (hasQuorum(d.preVotesGranted, d.effectiveConfig)) {
    startFormalElection(d, nextTimeout);
    return;
  }

  const req: PreVoteRequestMsg = {
    type: 'pre_vote_request',
    from: d.nodeId,
    term: d.currentTerm + 1,
    preVoteRound: d.preVoteRound,
    lastLogIndex: lastLogIndex(d),
    lastLogTerm: lastLogTerm(d),
  };
  for (const peer of allVotingMembers(d.effectiveConfig)) {
    if (peer !== d.nodeId) queueMessage(d, peer, req, 0);
  }
}

/**
 * Atomic PreCandidate -> Candidate transition (ADR-019 R1 / §3.3.2):
 * increments term, self-votes ONLY if member of active voting config, persists
 * HardState, and queues RequestVoteRequests behind the persistence barrier.
 */
function startFormalElection(d: Draft, nextTimeout?: number): void {
  d.role = 'candidate';
  d.leaderId = null;
  d.currentTerm += 1;
  const selfVoter = isVotingMember(d.nodeId, d.effectiveConfig);
  d.votedFor = selfVoter ? d.nodeId : null;
  d.votesResponded.clear();
  d.votesGranted.clear();
  if (selfVoter) {
    d.votesResponded.add(d.nodeId);
    d.votesGranted.add(d.nodeId);
  }
  resetElectionTimer(d, nextTimeout);
  persistHardState(d);

  if (hasQuorum(d.votesGranted, d.effectiveConfig)) {
    becomeLeader(d);
    return;
  }

  const req: RequestVoteRequestMsg = {
    type: 'request_vote_request',
    from: d.nodeId,
    term: d.currentTerm,
    lastLogIndex: lastLogIndex(d),
    lastLogTerm: lastLogTerm(d),
  };
  for (const peer of allVotingMembers(d.effectiveConfig)) {
    if (peer !== d.nodeId) queueMessage(d, peer, req, 0);
  }
}

function appendLocalEntries(d: Draft, entries: readonly RaftLogEntry[]): void {
  for (const entry of entries) d.log.push(entry);
  const persistSeq = d.nextPersistSeq;
  d.nextPersistSeq += 1;
  d.effects.push({
    type: 'persist_entries',
    persistSeq,
    logBranchGen: d.logBranchGen,
    entries,
    lastLogIndex: lastLogIndex(d),
  });
  const configChanged = refreshEffectiveConfig(d);
  if (configChanged && d.role === 'leader') {
    ensurePeerTracking(d);
    requeueSealedReadsForNewConfig(d);
  }
}

function ensurePeerTracking(d: Draft): void {
  const next = Math.max(1, lastLogIndex(d));
  for (const peer of allReplicationPeers(d.effectiveConfig, d.nodeId)) {
    if (!d.nextIndex.has(peer)) d.nextIndex.set(peer, next);
    if (!d.matchIndex.has(peer)) d.matchIndex.set(peer, 0);
  }
}

/**
 * BecomeLeader full reset (ADR-019 B2 / R2 / §3.3.2):
 * increments leadershipGeneration, resets replication progress & in-flight
 * tables, sets matchIndex[self] = durableSelfMatchIndex, appends EntryNoop.
 */
function becomeLeader(d: Draft): void {
  d.role = 'leader';
  d.leaderId = d.nodeId;
  d.leadershipGeneration += 1;
  d.heartbeatTicks = 0;
  d.checkQuorumTicks = 0;
  d.checkWindowSeq += 1;
  d.checkQuorumAcked.clear();
  if (isVotingMember(d.nodeId, d.effectiveConfig)) {
    d.checkQuorumAcked.add(d.nodeId);
  }
  d.inFlightRpcs.clear();
  d.outgoingSnapshots.clear();
  d.openReadRequests = [];
  d.sealedReadBatches = [];
  d.confirmedReadBatches = [];

  const preNoopLast = lastLogIndex(d);
  const selfMatch = durableSelfMatchIndex(d);
  d.nextIndex.clear();
  d.matchIndex.clear();
  d.matchIndex.set(d.nodeId, selfMatch);
  for (const peer of allReplicationPeers(d.effectiveConfig, d.nodeId)) {
    // Raft Figure 2: nextIndex starts at pre-noop lastLogIndex + 1 so noop replicates on first RPC.
    d.nextIndex.set(peer, preNoopLast + 1);
    d.matchIndex.set(peer, 0);
  }

  // Mandatory EntryNoop at start of every leader term (Raft §8 / ADR-019 §3.4).
  const noop: RaftLogEntry = { index: preNoopLast + 1, term: d.currentTerm, kind: 'noop' };
  appendLocalEntries(d, [noop]);
  broadcastReplication(d);
}

// ---------------------------------------------------------------------------
// Replication, Commit Advancement & ReadIndex (B2, B3, §3.4–§3.6)
// ---------------------------------------------------------------------------

function sendAppendOrSnapshotToPeer(d: Draft, peer: NodeId, forceHeartbeat: boolean): void {
  const peerNext = d.nextIndex.get(peer) ?? (lastLogIndex(d) + 1);
  if (peerNext <= d.snapshotIndex) {
    if (d.snapshotMetadata !== null && !d.outgoingSnapshots.has(peer)) {
      const transferId = `${d.nodeId}-t${String(d.currentTerm)}-g${String(d.leadershipGeneration)}-s${String(d.nextTransferSeq)}`;
      d.nextTransferSeq += 1;
      d.outgoingSnapshots.set(peer, {
        peerId: peer,
        transferId,
        lastIncludedIndex: d.snapshotIndex,
        nextOffset: 0,
      });
      d.effects.push({
        type: 'request_snapshot_chunk',
        peerId: peer,
        transferId,
        metadata: d.snapshotMetadata,
        offset: 0,
      });
    }
    return;
  }

  const lastIdx = lastLogIndex(d);
  const entries: RaftLogEntry[] = [];
  if (peerNext <= lastIdx) {
    const endIdx = Math.min(lastIdx, peerNext + d.timing.maxEntriesPerAppend - 1);
    for (let idx = peerNext; idx <= endIdx; idx += 1) {
      const entry = entryAt(d, idx);
      if (entry !== undefined) entries.push(entry);
    }
  } else if (!forceHeartbeat) {
    return;
  }

  const prevLogIndex = peerNext - 1;
  const prevLogTerm = termAt(d, prevLogIndex);
  const rpcSeq = d.nextRpcSeq;
  d.nextRpcSeq += 1;
  recordInFlightRpc(d, rpcSeq, {
    peerId: peer,
    kind: 'append_entries',
    checkWindowSeq: d.checkWindowSeq,
    readRoundId: 0,
  });

  const req: AppendEntriesRequestMsg = {
    type: 'append_entries_request',
    from: d.nodeId,
    term: d.currentTerm,
    leaderId: d.nodeId,
    leadershipGeneration: d.leadershipGeneration,
    rpcSeq,
    checkWindowSeq: d.checkWindowSeq,
    readRoundId: 0,
    prevLogIndex,
    prevLogTerm,
    entries,
    leaderCommit: d.commitIndex,
  };
  queueMessage(d, peer, req, 0);
}

function broadcastReplication(d: Draft, forceHeartbeat = true): void {
  for (const peer of allReplicationPeers(d.effectiveConfig, d.nodeId)) {
    sendAppendOrSnapshotToPeer(d, peer, forceHeartbeat);
  }
}

function dispatchOpenReadBatch(d: Draft): void {
  if (d.role !== 'leader' || d.openReadRequests.length === 0) return;
  if (!hasCommittedCurrentTerm(d)) return;

  const roundId = d.nextReadRoundId;
  d.nextReadRoundId += 1;
  const requestIds = d.openReadRequests;
  d.openReadRequests = [];

  const acked = new Set<NodeId>();
  if (isVotingMember(d.nodeId, d.effectiveConfig) && d.persistedHardStateGen === d.hardStateGen) {
    acked.add(d.nodeId);
  }
  const batch: SealedReadBatch = {
    roundId,
    term: d.currentTerm,
    leadershipGeneration: d.leadershipGeneration,
    configIndex: d.effectiveConfigIndex,
    readIndex: d.commitIndex,
    acked,
    requestIds,
  };

  if (hasQuorum(acked, d.effectiveConfig)) {
    d.confirmedReadBatches.push({ term: batch.term, readIndex: batch.readIndex, requestIds: batch.requestIds });
    resolveConfirmedReads(d);
    return;
  }

  d.sealedReadBatches.push(batch);
  for (const peer of allVotingMembers(d.effectiveConfig)) {
    if (peer === d.nodeId) continue;
    const rpcSeq = d.nextRpcSeq;
    d.nextRpcSeq += 1;
    recordInFlightRpc(d, rpcSeq, {
      peerId: peer,
      kind: 'append_entries',
      checkWindowSeq: d.checkWindowSeq,
      readRoundId: roundId,
    });
    const req: AppendEntriesRequestMsg = {
      type: 'append_entries_request',
      from: d.nodeId,
      term: d.currentTerm,
      leaderId: d.nodeId,
      leadershipGeneration: d.leadershipGeneration,
      rpcSeq,
      checkWindowSeq: d.checkWindowSeq,
      readRoundId: roundId,
      prevLogIndex: 0,
      prevLogTerm: 0,
      entries: [],
      leaderCommit: 0,
    };
    queueMessage(d, peer, req, 0);
  }
}

function advanceLeaderCommit(d: Draft): void {
  if (d.role !== 'leader') return;
  const voters = allVotingMembers(d.effectiveConfig);
  const lastIdx = lastLogIndex(d);
  let newCommit = d.commitIndex;

  for (let idx = lastIdx; idx > d.commitIndex; idx -= 1) {
    // Raft §5.4.2: NEVER commit an entry from a previous term by replica count alone!
    if (termAt(d, idx) !== d.currentTerm) continue;
    const agreed = new Set<NodeId>();
    for (const v of voters) {
      const m = v === d.nodeId ? durableSelfMatchIndex(d) : (d.matchIndex.get(v) ?? 0);
      if (m >= idx) agreed.add(v);
    }
    if (hasQuorum(agreed, d.effectiveConfig)) {
      newCommit = idx;
      break;
    }
  }

  if (newCommit > d.commitIndex) {
    d.commitIndex = newCommit;
    emitApplyReadyEntries(d);

    // Phase 2 of Joint Consensus: once C_old,new commits, automatically append C_new (§3.6).
    if (isJointConfig(d.effectiveConfig) && d.commitIndex >= d.effectiveConfigIndex) {
      const cNew: ClusterConfig = validateClusterConfig(
        {
          voters: d.effectiveConfig.voters,
          oldVoters: null,
          learners: d.effectiveConfig.learners,
        },
        d.validationOptions,
      );
      const entry: RaftLogEntry = { index: lastLogIndex(d) + 1, term: d.currentTerm, kind: 'config', config: cNew };
      appendLocalEntries(d, [entry]);
      broadcastReplication(d, false);
    } else if (
      !isJointConfig(d.effectiveConfig)
      && d.commitIndex >= d.effectiveConfigIndex
      && !d.effectiveConfig.voters.includes(d.nodeId)
    ) {
      // Removed leader steps down immediately once C_new commits (§3.6).
      stepDownInCurrentTerm(d, 'removed_from_config', null);
      return;
    }
  }

  // Dispatch any ReadIndex requests waiting for current-term commit.
  dispatchOpenReadBatch(d);
}

// ---------------------------------------------------------------------------
// RPC Handlers (Unified 8-RPC Table per ADR-019 §3.3.1)
// ---------------------------------------------------------------------------

function handlePreVoteRequest(d: Draft, req: PreVoteRequestMsg): void {
  const sendResp = (granted: boolean, term: number): void => {
    queueMessage(
      d,
      req.from,
      { type: 'pre_vote_response', from: d.nodeId, term, preVoteRound: req.preVoteRound, granted },
      0,
    );
  };
  if (!d.allowVoting || isInLeaderSilenceWindow(d)) {
    sendResp(false, d.currentTerm);
    return;
  }
  const logOk = isLogUpToDate(req.lastLogTerm, req.lastLogIndex, lastLogTerm(d), lastLogIndex(d));
  const termOk = req.term > d.currentTerm
    || (req.term === d.currentTerm && d.role === 'follower' && (d.votedFor === null || d.votedFor === req.from));
  if (termOk && logOk) {
    // Granted PreVote echoes proposed nextTerm without modifying currentTerm/votedFor (I1).
    sendResp(true, req.term);
  } else {
    // Rejected PreVote returns voter's TRUE currentTerm (I1).
    sendResp(false, d.currentTerm);
  }
}

function handlePreVoteResponse(d: Draft, resp: PreVoteResponseMsg): void {
  if (d.role !== 'pre_candidate' || resp.preVoteRound !== d.preVoteRound) return;
  if (resp.granted) {
    // Granted future term MUST NEVER trigger generic term step-down (I1).
    if (resp.term !== d.currentTerm + 1) return;
    if (!isVotingMember(resp.from, d.effectiveConfig)) return;
    d.preVotesResponded.add(resp.from);
    d.preVotesGranted.add(resp.from);
    if (hasQuorum(d.preVotesGranted, d.effectiveConfig)) {
      startFormalElection(d);
    }
    return;
  }
  // Rejected PreVote with higher true term breaks livelock (I1 / §3.3).
  if (resp.term > d.currentTerm) {
    adoptHigherTerm(d, resp.term, null);
  } else if (resp.term === d.currentTerm && isVotingMember(resp.from, d.effectiveConfig)) {
    d.preVotesResponded.add(resp.from);
  }
}

function handleRequestVoteRequest(d: Draft, req: RequestVoteRequestMsg): void {
  const sendResp = (voteGranted: boolean): void => {
    queueMessage(
      d,
      req.from,
      { type: 'request_vote_response', from: d.nodeId, term: d.currentTerm, voteGranted },
      0,
    );
  };
  if (!d.allowVoting || isInLeaderSilenceWindow(d)) {
    // Extended paper §6: disregard RequestVote within minElectionTimeout without updating term.
    sendResp(false);
    return;
  }
  if (req.term < d.currentTerm) {
    sendResp(false);
    return;
  }
  if (req.term > d.currentTerm) {
    adoptHigherTerm(d, req.term, null);
  }
  const logOk = isLogUpToDate(req.lastLogTerm, req.lastLogIndex, lastLogTerm(d), lastLogIndex(d));
  if ((d.votedFor === null || d.votedFor === req.from) && logOk) {
    if (d.votedFor !== req.from) {
      d.votedFor = req.from;
      persistHardState(d);
    }
    d.electionTicks = 0;
    sendResp(true);
    return;
  }
  sendResp(false);
}

function handleRequestVoteResponse(d: Draft, resp: RequestVoteResponseMsg): void {
  if (resp.term > d.currentTerm) {
    adoptHigherTerm(d, resp.term, null);
    return;
  }
  if (resp.term < d.currentTerm || d.role !== 'candidate') return;
  if (!isVotingMember(resp.from, d.effectiveConfig)) return;
  d.votesResponded.add(resp.from);
  // ADR-019 R1: count ONLY voteGranted === true toward votesGranted.
  if (resp.voteGranted) {
    d.votesGranted.add(resp.from);
    if (hasQuorum(d.votesGranted, d.effectiveConfig)) {
      becomeLeader(d);
    }
  }
}

function firstIndexOfTerm(d: Draft, targetTerm: number): number {
  for (const entry of d.log) {
    if (entry.term === targetTerm) return entry.index;
  }
  return d.snapshotIndex + 1;
}

function lastIndexOfTerm(d: Draft, targetTerm: number): number {
  for (let i = d.log.length - 1; i >= 0; i -= 1) {
    if (d.log[i]!.term === targetTerm) return d.log[i]!.index;
  }
  return d.snapshotIndex > 0 && d.snapshotTerm === targetTerm ? d.snapshotIndex : 0;
}

function handleAppendEntriesRequest(d: Draft, req: AppendEntriesRequestMsg): void {
  const sendReply = (
    success: boolean,
    matchIndex: number,
    conflictTerm: number,
    conflictIndex: number,
    requiredLogIndex: number,
  ): void => {
    queueMessage(
      d,
      req.from,
      {
        type: 'append_entries_response',
        from: d.nodeId,
        term: d.currentTerm,
        leadershipGeneration: req.leadershipGeneration,
        rpcSeq: req.rpcSeq,
        checkWindowSeq: req.checkWindowSeq,
        readRoundId: req.readRoundId,
        success,
        matchIndex,
        conflictTerm,
        conflictIndex,
      },
      requiredLogIndex,
    );
  };

  if (req.term < d.currentTerm) {
    sendReply(false, 0, 0, 0, 0);
    return;
  }
  // Silence window NEVER blocks AppendEntries (I2).
  if (req.term > d.currentTerm) {
    adoptHigherTerm(d, req.term, req.leaderId);
  } else {
    if (d.role === 'pre_candidate' || d.role === 'candidate') {
      stepDownInCurrentTerm(d, 'same_term_leader', req.leaderId);
    } else {
      d.leaderId = req.leaderId;
    }
  }
  d.electionTicks = 0;
  d.ticksSinceLeaderContact = 0;

  // Handle prevLogIndex below local snapshot (entries <= snapshotIndex are committed & immutable).
  let effectivePrevIndex = req.prevLogIndex;
  let effectiveEntries = req.entries;
  if (effectivePrevIndex < d.snapshotIndex) {
    const endIdx = req.prevLogIndex + req.entries.length;
    if (endIdx <= d.snapshotIndex) {
      const safeMatch = Math.min(d.snapshotIndex, endIdx);
      sendReply(true, safeMatch, 0, 0, 0);
      return;
    }
    const offset = d.snapshotIndex - req.prevLogIndex;
    const snapMatchEntry = req.entries[offset - 1];
    if (snapMatchEntry !== undefined && snapMatchEntry.term !== d.snapshotTerm) {
      sendReply(false, 0, d.snapshotTerm, d.snapshotIndex + 1, 0);
      return;
    }
    effectivePrevIndex = d.snapshotIndex;
    effectiveEntries = req.entries.slice(offset);
  }

  const lastIdx = lastLogIndex(d);
  if (effectivePrevIndex > lastIdx) {
    sendReply(false, 0, 0, lastIdx + 1, 0);
    return;
  }
  if (effectivePrevIndex > 0) {
    const expectedPrevTerm = effectivePrevIndex === req.prevLogIndex ? req.prevLogTerm : d.snapshotTerm;
    const actualPrevTerm = termAt(d, effectivePrevIndex);
    if (actualPrevTerm !== expectedPrevTerm) {
      sendReply(false, 0, actualPrevTerm, firstIndexOfTerm(d, actualPrevTerm), 0);
      return;
    }
  }

  // Figure 2 rules 3-4: truncate ONLY on term conflict; never truncate a matching suffix.
  let conflictAt = -1;
  let appendStart = effectiveEntries.length;
  for (let i = 0; i < effectiveEntries.length; i += 1) {
    const incoming = effectiveEntries[i]!;
    if (incoming.index !== effectivePrevIndex + i + 1) {
      sendReply(false, 0, 0, lastIdx + 1, 0);
      return;
    }
    const existing = entryAt(d, incoming.index);
    if (existing === undefined) {
      appendStart = i;
      break;
    }
    if (existing.term !== incoming.term) {
      if (incoming.index <= d.commitIndex) {
        sendReply(false, 0, existing.term, incoming.index, 0);
        return;
      }
      conflictAt = incoming.index;
      appendStart = i;
      break;
    }
  }

  if (conflictAt > 0) {
    const keepIndex = conflictAt - 1;
    const keepCount = keepIndex - d.snapshotIndex;
    d.log = d.log.slice(0, keepCount);
    d.logBranchGen += 1;
    pruneStalePendingMessages(d);
    const persistSeq = d.nextPersistSeq;
    d.nextPersistSeq += 1;
    d.effects.push({
      type: 'truncate_log',
      persistSeq,
      logBranchGen: d.logBranchGen,
      keepIndex,
    });
    refreshEffectiveConfig(d);
  }

  if (appendStart < effectiveEntries.length) {
    const normalized: RaftLogEntry[] = [];
    for (let i = appendStart; i < effectiveEntries.length; i += 1) {
      const entry = effectiveEntries[i]!;
      if (entry.kind === 'config') {
        normalized.push({ ...entry, config: validateClusterConfig(entry.config, d.validationOptions) });
      } else {
        normalized.push(entry);
      }
    }
    appendLocalEntries(d, normalized);
  }

  const matchedIndex = effectivePrevIndex + effectiveEntries.length;
  if (req.leaderCommit > d.commitIndex) {
    const nextCommit = Math.min(req.leaderCommit, matchedIndex);
    if (nextCommit > d.commitIndex) {
      d.commitIndex = nextCommit;
    }
  }

  // B1 / CE-1: positive response MUST wait for log persistence through matchedIndex.
  const requiredLogIdx = matchedIndex > d.snapshotIndex ? matchedIndex : 0;
  sendReply(true, matchedIndex, 0, 0, requiredLogIdx);
  // Round-3 B1 / CE-12: only emits apply if local WAL seal is already complete.
  emitApplyReadyEntries(d);
}

function handleAppendEntriesResponse(d: Draft, resp: AppendEntriesResponseMsg): void {
  if (resp.term > d.currentTerm) {
    adoptHigherTerm(d, resp.term, null);
    return;
  }
  // B2 / CE-2: strictly filter stale term, non-leader role, wrong leadershipGeneration, unknown rpcSeq.
  if (resp.term < d.currentTerm || d.role !== 'leader' || resp.leadershipGeneration !== d.leadershipGeneration) {
    return;
  }
  const meta = d.inFlightRpcs.get(resp.rpcSeq);
  if (meta === undefined || meta.peerId !== resp.from || meta.kind !== 'append_entries') {
    return;
  }
  d.inFlightRpcs.delete(resp.rpcSeq);

  if (resp.checkWindowSeq === d.checkWindowSeq && isVotingMember(resp.from, d.effectiveConfig)) {
    d.checkQuorumAcked.add(resp.from);
  }

  // B3 / CE-3: ReadIndex 4-tuple confirmation with per-peer Set dedup.
  // ReadIndex heartbeat responses never mutate replication nextIndex/matchIndex.
  if (resp.readRoundId > 0) {
    if (resp.success && isVotingMember(resp.from, d.effectiveConfig)) {
      const remaining: SealedReadBatch[] = [];
      for (const batch of d.sealedReadBatches) {
        if (
          batch.roundId === resp.readRoundId
          && batch.term === d.currentTerm
          && batch.leadershipGeneration === d.leadershipGeneration
          && batch.configIndex === d.effectiveConfigIndex
        ) {
          const nextAcked = new Set(batch.acked);
          nextAcked.add(resp.from);
          if (hasQuorum(nextAcked, d.effectiveConfig)) {
            d.confirmedReadBatches.push({
              term: batch.term,
              readIndex: batch.readIndex,
              requestIds: batch.requestIds,
            });
          } else {
            remaining.push({ ...batch, acked: nextAcked });
          }
        } else {
          remaining.push(batch);
        }
      }
      d.sealedReadBatches = remaining;
      resolveConfirmedReads(d);
    }
    return;
  }

  if (resp.success) {
    const prevMatch = d.matchIndex.get(resp.from) ?? 0;
    const prevNext = d.nextIndex.get(resp.from) ?? 1;
    const nextMatch = Math.max(prevMatch, resp.matchIndex);
    const nextIdx = Math.max(prevNext, resp.matchIndex + 1);
    d.matchIndex.set(resp.from, nextMatch);
    d.nextIndex.set(resp.from, nextIdx);
    advanceLeaderCommit(d);
    if (d.role === 'leader' && nextIdx <= lastLogIndex(d)) {
      sendAppendOrSnapshotToPeer(d, resp.from, false);
    }
  } else {
    const prevMatch = d.matchIndex.get(resp.from) ?? 0;
    const prevNext = d.nextIndex.get(resp.from) ?? 1;
    let target: number;
    if (resp.conflictTerm === 0) {
      target = resp.conflictIndex;
    } else {
      const leaderTermLast = lastIndexOfTerm(d, resp.conflictTerm);
      target = leaderTermLast > 0 ? leaderTermLast + 1 : resp.conflictIndex;
    }
    const clamped = Math.max(prevMatch + 1, Math.min(target, prevNext - 1), 1);
    d.nextIndex.set(resp.from, clamped);
    sendAppendOrSnapshotToPeer(d, resp.from, true);
  }
}

// ---------------------------------------------------------------------------
// Snapshot Transfer & Installation (B4, R4, I6)
// ---------------------------------------------------------------------------

function handleInstallSnapshotRequest(d: Draft, req: InstallSnapshotRequestMsg): void {
  const sendReply = (accepted: boolean, nextOffset: number, lastIncludedIndex: number): void => {
    queueMessage(
      d,
      req.from,
      {
        type: 'install_snapshot_response',
        from: d.nodeId,
        term: d.currentTerm,
        leadershipGeneration: req.leadershipGeneration,
        transferId: req.transferId,
        checkWindowSeq: req.checkWindowSeq,
        accepted,
        nextOffset,
        lastIncludedIndex,
      },
      0,
    );
  };

  if (req.term < d.currentTerm) {
    sendReply(false, 0, d.snapshotIndex);
    return;
  }
  // Silence window NEVER blocks InstallSnapshot (I2).
  if (req.term > d.currentTerm) {
    adoptHigherTerm(d, req.term, req.leaderId);
  } else if (d.role === 'pre_candidate' || d.role === 'candidate') {
    stepDownInCurrentTerm(d, 'same_term_leader', req.leaderId);
  } else {
    d.leaderId = req.leaderId;
  }
  d.electionTicks = 0;
  d.ticksSinceLeaderContact = 0;

  // R4: never regress snapshotIndex, commitIndex, OR persistent lastApplied!
  const floorIndex = Math.max(d.snapshotIndex, d.commitIndex, d.lastApplied);
  if (req.metadata.lastIncludedIndex <= floorIndex) {
    sendReply(true, req.metadata.totalBytes, floorIndex);
    return;
  }

  // Validate snapshot config fail-closed before staging.
  const validatedCfg = validateClusterConfig(req.metadata.lastIncludedConfig, d.validationOptions);
  if (!d.allowVoting && isVotingMember(d.nodeId, validatedCfg)) {
    sendReply(false, 0, d.snapshotIndex);
    return;
  }
  const normalizedMeta: SnapshotMetadata = { ...req.metadata, lastIncludedConfig: validatedCfg };

  // I6: single-transfer concurrency mutex & offset continuity.
  if (req.offset === 0) {
    if (d.incomingSnapshot !== null && d.incomingSnapshot.transferId !== req.transferId) {
      d.effects.push({ type: 'abort_snapshot_stage', transferId: d.incomingSnapshot.transferId });
    }
    if (d.incomingSnapshot === null || d.incomingSnapshot.transferId !== req.transferId) {
      d.incomingSnapshot = {
        transferId: req.transferId,
        leaderId: req.leaderId,
        term: req.term,
        leadershipGeneration: req.leadershipGeneration,
        checkWindowSeq: req.checkWindowSeq,
        metadata: normalizedMeta,
        expectedOffset: 0,
        awaitingStageConfirm: false,
      };
    }
  }

  const active = d.incomingSnapshot;
  if (active === null || active.transferId !== req.transferId) {
    sendReply(false, 0, d.snapshotIndex);
    return;
  }
  if (req.offset < active.expectedOffset) {
    // Duplicate earlier chunk: idempotent ack without mutating staging slot.
    sendReply(true, active.expectedOffset, d.snapshotIndex);
    return;
  }
  if (req.offset > active.expectedOffset) {
    // Out-of-order gap: ask leader to resend from expectedOffset.
    sendReply(false, active.expectedOffset, d.snapshotIndex);
    return;
  }

  const nextOffset = req.offset + req.data.length;
  if (req.done && nextOffset !== normalizedMeta.totalBytes) {
    d.effects.push({ type: 'abort_snapshot_stage', transferId: active.transferId });
    d.incomingSnapshot = null;
    sendReply(false, 0, d.snapshotIndex);
    return;
  }

  d.effects.push({
    type: 'write_snapshot_chunk',
    transferId: active.transferId,
    metadata: normalizedMeta,
    offset: req.offset,
    data: req.data,
    done: req.done,
  });

  if (!req.done) {
    d.incomingSnapshot = { ...active, expectedOffset: nextOffset };
    sendReply(true, nextOffset, d.snapshotIndex);
    return;
  }

  // Final chunk written: await host fsync + full SHA-256 verification before pre-publish recheck (I6).
  d.incomingSnapshot = { ...active, expectedOffset: nextOffset, awaitingStageConfirm: true };
}

function handleSnapshotStaged(
  d: Draft,
  event: Extract<RaftEvent, { readonly type: 'snapshot_staged' }>,
): void {
  const active = d.incomingSnapshot;
  if (active === null || active.transferId !== event.transferId || !active.awaitingStageConfirm) return;
  d.incomingSnapshot = null;

  const sendReply = (accepted: boolean, lastIncludedIndex: number): void => {
    queueMessage(
      d,
      active.leaderId,
      {
        type: 'install_snapshot_response',
        from: d.nodeId,
        term: d.currentTerm,
        leadershipGeneration: active.leadershipGeneration,
        transferId: active.transferId,
        checkWindowSeq: active.checkWindowSeq,
        accepted,
        nextOffset: accepted ? active.metadata.totalBytes : 0,
        lastIncludedIndex,
      },
      0,
    );
  };

  // I6 + R4 mandatory pre-publish re-check (term, SHA-256, and non-regression of snapshot/commit/lastApplied).
  const floorIndex = Math.max(d.snapshotIndex, d.commitIndex, d.lastApplied);
  if (
    !event.ok
    || event.payloadSha256 !== active.metadata.payloadSha256
    || active.term !== d.currentTerm
    || active.metadata.lastIncludedIndex <= floorIndex
  ) {
    d.effects.push({ type: 'abort_snapshot_stage', transferId: active.transferId });
    sendReply(active.metadata.lastIncludedIndex <= floorIndex && active.term === d.currentTerm, floorIndex);
    return;
  }

  const sIdx = active.metadata.lastIncludedIndex;
  const sTerm = active.metadata.lastIncludedTerm;
  const existing = entryAt(d, sIdx);
  if (existing !== undefined && existing.term === sTerm) {
    // Retain matching log suffix after sIdx (Figure 13 rule 6 & ADR-019 B4).
    const cut = sIdx - d.snapshotIndex;
    d.log = d.log.slice(cut);
  } else {
    d.log = [];
  }

  d.snapshotIndex = sIdx;
  d.snapshotTerm = sTerm;
  d.snapshotConfig = active.metadata.lastIncludedConfig;
  d.snapshotMetadata = active.metadata;
  d.commitIndex = Math.max(d.commitIndex, sIdx);
  d.lastApplied = Math.max(d.lastApplied, sIdx);
  d.applyEmittedIndex = Math.max(d.applyEmittedIndex, sIdx);
  d.snapshotGen += 1;
  d.logBranchGen += 1;
  pruneStalePendingMessages(d);

  // ADR-019 B4: immediately reconstruct effectiveConfig from snapshotConfig + retained suffix!
  refreshEffectiveConfig(d);

  const persistSeq = d.nextPersistSeq;
  d.nextPersistSeq += 1;
  d.effects.push({
    type: 'persist_snapshot',
    persistSeq,
    snapshotGen: d.snapshotGen,
    logBranchGen: d.logBranchGen,
    metadata: active.metadata,
    keepLogFromIndex: sIdx + 1,
    lastLogIndex: lastLogIndex(d),
  });
  d.effects.push({ type: 'restore_state_machine_snapshot', metadata: active.metadata });
  sendReply(true, sIdx);
}

function handleInstallSnapshotResponse(d: Draft, resp: InstallSnapshotResponseMsg): void {
  if (resp.term > d.currentTerm) {
    adoptHigherTerm(d, resp.term, null);
    return;
  }
  if (resp.term < d.currentTerm || d.role !== 'leader' || resp.leadershipGeneration !== d.leadershipGeneration) {
    return;
  }
  const transfer = d.outgoingSnapshots.get(resp.from);
  if (transfer === undefined || transfer.transferId !== resp.transferId) {
    return;
  }
  if (resp.checkWindowSeq === d.checkWindowSeq && isVotingMember(resp.from, d.effectiveConfig)) {
    d.checkQuorumAcked.add(resp.from);
  }

  if (resp.accepted && resp.lastIncludedIndex >= transfer.lastIncludedIndex) {
    d.outgoingSnapshots.delete(resp.from);
    const nextMatch = Math.max(d.matchIndex.get(resp.from) ?? 0, resp.lastIncludedIndex);
    const nextIdx = Math.max(d.nextIndex.get(resp.from) ?? 1, resp.lastIncludedIndex + 1);
    d.matchIndex.set(resp.from, nextMatch);
    d.nextIndex.set(resp.from, nextIdx);
    advanceLeaderCommit(d);
    if (d.role === 'leader' && nextIdx <= lastLogIndex(d)) {
      sendAppendOrSnapshotToPeer(d, resp.from, false);
    }
    return;
  }

  if (d.snapshotMetadata === null || d.snapshotIndex !== transfer.lastIncludedIndex) {
    d.outgoingSnapshots.delete(resp.from);
    sendAppendOrSnapshotToPeer(d, resp.from, false);
    return;
  }

  d.outgoingSnapshots.set(resp.from, { ...transfer, nextOffset: resp.nextOffset });
  d.effects.push({
    type: 'request_snapshot_chunk',
    peerId: resp.from,
    transferId: transfer.transferId,
    metadata: d.snapshotMetadata,
    offset: resp.nextOffset,
  });
}

// ---------------------------------------------------------------------------
// Main Pure Transition Function
// ---------------------------------------------------------------------------

export function stepRaft(state: RaftState, event: RaftEvent): StepResult {
  const d = toDraft(state);

  switch (event.type) {
    case 'tick': {
      if (d.role === 'leader') {
        d.heartbeatTicks += 1;
        d.checkQuorumTicks += 1;
        if (d.checkQuorumTicks >= d.timing.minElectionTimeoutTicks) {
          if (!hasQuorum(d.checkQuorumAcked, d.effectiveConfig)) {
            stepDownInCurrentTerm(d, 'check_quorum_failed', null);
            return freezeDraft(d);
          }
          d.checkQuorumTicks = 0;
          d.checkWindowSeq += 1;
          d.checkQuorumAcked.clear();
          if (isVotingMember(d.nodeId, d.effectiveConfig)) {
            d.checkQuorumAcked.add(d.nodeId);
          }
          d.heartbeatTicks = 0;
          broadcastReplication(d, true);
          dispatchOpenReadBatch(d);
        } else if (d.heartbeatTicks >= d.timing.heartbeatIntervalTicks) {
          d.heartbeatTicks = 0;
          broadcastReplication(d, true);
          dispatchOpenReadBatch(d);
        }
      } else {
        if (d.role === 'follower') {
          d.ticksSinceLeaderContact += 1;
        }
        d.electionTicks += 1;
        if (d.electionTicks >= d.currentElectionTimeoutTicks && canStartElection(d)) {
          // Follower -> PreCandidate; PreCandidate -> retry PreVote; Candidate -> back to PreCandidate (I2).
          startPreVote(d, event.nextElectionTimeoutTicks);
        }
      }
      return freezeDraft(d);
    }

    case 'persisted': {
      if (event.hardStateGen > d.persistedHardStateGen) {
        d.persistedHardStateGen = event.hardStateGen;
      }
      if (event.snapshotGen > d.persistedSnapshotGen) {
        d.persistedSnapshotGen = event.snapshotGen;
        d.persistedSnapshotIndex = event.snapshotIndex;
      }
      // ADR-019 R2: branch-aware watermark update (overwrite on branch switch; max within same branch; ignore stale).
      if (event.logBranchGen === d.logBranchGen) {
        if (d.persistedLogGen < event.logBranchGen) {
          d.persistedLogGen = event.logBranchGen;
          d.persistedLogIndex = event.logIndex;
        } else {
          d.persistedLogIndex = Math.max(d.persistedLogIndex, event.logIndex);
        }
      }
      if (d.role === 'leader') {
        d.matchIndex.set(d.nodeId, durableSelfMatchIndex(d));
        advanceLeaderCommit(d);
      }
      flushPendingMessages(d);
      emitApplyReadyEntries(d);
      return freezeDraft(d);
    }

    case 'applied': {
      if (event.lastAppliedIndex > d.lastApplied && event.lastAppliedIndex <= d.commitIndex) {
        d.lastApplied = event.lastAppliedIndex;
        if (d.applyEmittedIndex < d.lastApplied) {
          d.applyEmittedIndex = d.lastApplied;
        }
        resolveConfirmedReads(d);
      }
      return freezeDraft(d);
    }

    case 'client_propose': {
      if (d.role !== 'leader') {
        d.effects.push({
          type: 'reject_client',
          requestId: event.requestId,
          errorCode: d.allowVoting ? 'CLUSTER_NOT_LEADER' : 'CLUSTER_READ_ONLY',
          leaderHint: d.leaderId,
          detail: d.allowVoting ? 'only the current leader accepts writes' : 'non-voting learner is read-only',
        });
        return freezeDraft(d);
      }
      const entry: RaftLogEntry = {
        index: lastLogIndex(d) + 1,
        term: d.currentTerm,
        kind: 'command',
        opId: event.opId,
        payload: event.payload,
      };
      appendLocalEntries(d, [entry]);
      d.effects.push({
        type: 'proposal_accepted',
        requestId: event.requestId,
        index: entry.index,
        term: entry.term,
      });
      broadcastReplication(d, false);
      return freezeDraft(d);
    }

    case 'client_read': {
      const consistency = event.consistency ?? 'linearizable';
      if (consistency === 'stale_local') {
        // ADR-019 §2.3: explicit local stale read is allowed on minority/offline nodes,
        // but strictly forbidden from producing Gate completion verdicts.
        d.effects.push({
          type: 'resolve_read',
          requestId: event.requestId,
          ok: true,
          readIndex: d.lastApplied,
          term: d.currentTerm,
          consistency: 'stale_local',
          canProduceGateVerdict: false,
        });
        return freezeDraft(d);
      }
      if (d.role !== 'leader') {
        d.effects.push({
          type: 'reject_client',
          requestId: event.requestId,
          errorCode: d.allowVoting ? 'CLUSTER_NOT_LEADER' : 'CLUSTER_NO_QUORUM',
          leaderHint: d.leaderId,
          detail: 'linearizable ReadIndex requires active leader majority confirmation',
        });
        return freezeDraft(d);
      }
      d.openReadRequests.push(event.requestId);
      dispatchOpenReadBatch(d);
      return freezeDraft(d);
    }

    case 'client_change_config': {
      if (d.role !== 'leader') {
        d.effects.push({
          type: 'reject_client',
          requestId: event.requestId,
          errorCode: 'CLUSTER_NOT_LEADER',
          leaderHint: d.leaderId,
          detail: 'only the current leader can initiate membership changes',
        });
        return freezeDraft(d);
      }
      if (!hasCommittedCurrentTerm(d)) {
        d.effects.push({
          type: 'reject_client',
          requestId: event.requestId,
          errorCode: 'CLUSTER_NOT_READY',
          leaderHint: d.nodeId,
          detail: 'leader must commit an entry in its current term before changing configuration',
        });
        return freezeDraft(d);
      }
      if (d.effectiveConfigIndex > d.commitIndex || isJointConfig(d.effectiveConfig)) {
        d.effects.push({
          type: 'reject_client',
          requestId: event.requestId,
          errorCode: 'CLUSTER_CONFIG_CHANGE_IN_PROGRESS',
          leaderHint: d.nodeId,
          detail: 'another configuration change is already in progress',
        });
        return freezeDraft(d);
      }

      let targetConfig: ClusterConfig;
      try {
        const votersChanged = !sameIdList(
          [...event.nextVoters].sort(),
          d.effectiveConfig.voters,
        );
        targetConfig = validateClusterConfig(
          {
            voters: event.nextVoters,
            oldVoters: votersChanged ? d.effectiveConfig.voters : null,
            learners: event.nextLearners,
          },
          d.validationOptions,
        );
      } catch (error) {
        d.effects.push({
          type: 'reject_client',
          requestId: event.requestId,
          errorCode: 'CLUSTER_CONFIG_INVALID',
          leaderHint: d.nodeId,
          detail: error instanceof Error ? error.message : String(error),
        });
        return freezeDraft(d);
      }

      const entry: RaftLogEntry = {
        index: lastLogIndex(d) + 1,
        term: d.currentTerm,
        kind: 'config',
        config: targetConfig,
      };
      appendLocalEntries(d, [entry]);
      d.effects.push({
        type: 'proposal_accepted',
        requestId: event.requestId,
        index: entry.index,
        term: entry.term,
      });
      broadcastReplication(d, false);
      return freezeDraft(d);
    }

    case 'take_local_snapshot': {
      if (event.upToIndex <= d.snapshotIndex || event.upToIndex > d.lastApplied || event.upToIndex > lastLogIndex(d)) {
        return freezeDraft(d);
      }
      const sTerm = termAt(d, event.upToIndex);
      const sCfg = configAtIndex(d.snapshotIndex, d.snapshotConfig, d.log, event.upToIndex);
      const cut = event.upToIndex - d.snapshotIndex;
      d.log = d.log.slice(cut);
      d.snapshotIndex = event.upToIndex;
      d.snapshotTerm = sTerm;
      d.snapshotConfig = sCfg;
      d.snapshotMetadata = {
        lastIncludedIndex: event.upToIndex,
        lastIncludedTerm: sTerm,
        lastIncludedConfig: sCfg,
        totalBytes: event.totalBytes,
        payloadSha256: event.payloadSha256,
      };
      d.snapshotGen += 1;
      d.logBranchGen += 1;
      pruneStalePendingMessages(d);
      refreshEffectiveConfig(d);
      const persistSeq = d.nextPersistSeq;
      d.nextPersistSeq += 1;
      d.effects.push({
        type: 'persist_snapshot',
        persistSeq,
        snapshotGen: d.snapshotGen,
        logBranchGen: d.logBranchGen,
        metadata: d.snapshotMetadata,
        keepLogFromIndex: event.upToIndex + 1,
        lastLogIndex: lastLogIndex(d),
      });
      return freezeDraft(d);
    }

    case 'snapshot_staged': {
      handleSnapshotStaged(d, event);
      return freezeDraft(d);
    }

    case 'provide_snapshot_chunk': {
      if (d.role !== 'leader' || d.snapshotMetadata === null) return freezeDraft(d);
      const transfer = d.outgoingSnapshots.get(event.peerId);
      if (transfer === undefined || transfer.transferId !== event.transferId) return freezeDraft(d);
      const req: InstallSnapshotRequestMsg = {
        type: 'install_snapshot_request',
        from: d.nodeId,
        term: d.currentTerm,
        leaderId: d.nodeId,
        leadershipGeneration: d.leadershipGeneration,
        transferId: event.transferId,
        checkWindowSeq: d.checkWindowSeq,
        metadata: d.snapshotMetadata,
        offset: event.offset,
        data: event.data,
        done: event.done,
      };
      queueMessage(d, event.peerId, req, 0);
      return freezeDraft(d);
    }

    case 'rpc': {
      const msg = event.message;
      switch (msg.type) {
        case 'pre_vote_request':
          handlePreVoteRequest(d, msg);
          return freezeDraft(d);
        case 'pre_vote_response':
          handlePreVoteResponse(d, msg);
          return freezeDraft(d);
        case 'request_vote_request':
          handleRequestVoteRequest(d, msg);
          return freezeDraft(d);
        case 'request_vote_response':
          handleRequestVoteResponse(d, msg);
          return freezeDraft(d);
        case 'append_entries_request':
          handleAppendEntriesRequest(d, msg);
          return freezeDraft(d);
        case 'append_entries_response':
          handleAppendEntriesResponse(d, msg);
          return freezeDraft(d);
        case 'install_snapshot_request':
          handleInstallSnapshotRequest(d, msg);
          return freezeDraft(d);
        case 'install_snapshot_response':
          handleInstallSnapshotResponse(d, msg);
          return freezeDraft(d);
      }
    }
  }
}
