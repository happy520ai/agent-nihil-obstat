/**
 * Pure configuration, quorum, and effective-configuration helpers for ANO-Raft
 * (ADR-019 §2, §3.3, §3.6, §3.7).
 *
 * Strictly pure: no I/O, no clocks, no randomness, no imports outside pure JS.
 */

export type NodeId = string;

export interface ClusterConfig {
  /** Active voting members (or C_new voters during joint consensus). Sorted, unique. */
  readonly voters: readonly NodeId[];
  /** Previous voting members C_old during joint consensus; null in single-config mode. */
  readonly oldVoters: readonly NodeId[] | null;
  /** Non-voting learners (catching-up servers and personal PC clients). Sorted, unique. */
  readonly learners: readonly NodeId[];
}

export interface ConfigValidationOptions {
  /**
   * Formal production clusters only allow 3 or 5 voting members (ADR-019 §2.1).
   * Unit tests / formal-model parity tests may opt in to other positive sizes.
   */
  readonly allowNonStandardVoterCounts?: boolean;
}

export class RaftConfigError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'RaftConfigError';
    this.code = code;
  }
}

const NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

function normalizeUniqueIds(ids: readonly NodeId[], label: string): readonly NodeId[] {
  const seen = new Set<NodeId>();
  const out: NodeId[] = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !NODE_ID_RE.test(id)) {
      throw new RaftConfigError('CLUSTER_CONFIG_INVALID', `${label} contains invalid node id ${JSON.stringify(id)}`);
    }
    if (seen.has(id)) {
      throw new RaftConfigError('CLUSTER_CONFIG_INVALID', `${label} contains duplicate node id ${JSON.stringify(id)}`);
    }
    seen.add(id);
    out.push(id);
  }
  out.sort();
  return out;
}

function assertValidVoterCount(count: number, label: string, allowNonStandard: boolean): void {
  if (allowNonStandard) {
    if (count < 1) {
      throw new RaftConfigError('CLUSTER_CONFIG_INVALID', `${label} must contain at least 1 voting member`);
    }
    return;
  }
  if (count !== 3 && count !== 5) {
    throw new RaftConfigError(
      'CLUSTER_CONFIG_INVALID',
      `${label} must contain 3 or 5 voting members (ADR-019 §2.1), got ${String(count)}`,
    );
  }
}

/**
 * Validate and canonicalize a ClusterConfig fail-closed:
 * - bounded unique node IDs;
 * - voters size in {3, 5} (and oldVoters size in {3, 5} when joint) unless test opt-in;
 * - strict disjointness: (voters U oldVoters) ∩ learners = ∅ (ADR-019 §2.2 / I3).
 */
export function validateClusterConfig(
  config: ClusterConfig,
  options: ConfigValidationOptions = {},
): ClusterConfig {
  const allowNonStandard = options.allowNonStandardVoterCounts === true;
  const voters = normalizeUniqueIds(config.voters, 'voters');
  const learners = normalizeUniqueIds(config.learners, 'learners');
  const oldVoters = config.oldVoters === null
    ? null
    : normalizeUniqueIds(config.oldVoters, 'oldVoters');

  assertValidVoterCount(voters.length, 'voters', allowNonStandard);
  if (oldVoters !== null) {
    assertValidVoterCount(oldVoters.length, 'oldVoters', allowNonStandard);
  }

  const learnerSet = new Set(learners);
  for (const id of voters) {
    if (learnerSet.has(id)) {
      throw new RaftConfigError('CLUSTER_CONFIG_INVALID', `node ${id} cannot appear in both voters and learners`);
    }
  }
  if (oldVoters !== null) {
    for (const id of oldVoters) {
      if (learnerSet.has(id)) {
        throw new RaftConfigError('CLUSTER_CONFIG_INVALID', `node ${id} cannot appear in both oldVoters and learners`);
      }
    }
  }

  return { voters, oldVoters, learners };
}

export function isJointConfig(config: ClusterConfig): boolean {
  return config.oldVoters !== null;
}

export function isMajority(members: ReadonlySet<NodeId>, voterSet: readonly NodeId[]): boolean {
  if (voterSet.length === 0) return false;
  let count = 0;
  for (const id of voterSet) {
    if (members.has(id)) count += 1;
  }
  return count * 2 > voterSet.length;
}

/**
 * Dual-majority quorum check for both normal and joint configurations (R1, §3.3).
 * Members outside the target voter set(s) are never counted.
 */
export function hasQuorum(members: ReadonlySet<NodeId>, config: ClusterConfig): boolean {
  if (config.oldVoters === null) {
    return isMajority(members, config.voters);
  }
  return isMajority(members, config.oldVoters) && isMajority(members, config.voters);
}

/** Union of voters and oldVoters (sorted, unique). */
export function allVotingMembers(config: ClusterConfig): readonly NodeId[] {
  if (config.oldVoters === null) return config.voters;
  const merged = new Set<NodeId>(config.voters);
  for (const id of config.oldVoters) merged.add(id);
  return [...merged].sort();
}

export function isVotingMember(nodeId: NodeId, config: ClusterConfig): boolean {
  if (config.voters.includes(nodeId)) return true;
  return config.oldVoters !== null && config.oldVoters.includes(nodeId);
}

/** All remote peers (voters U oldVoters U learners) excluding selfId. */
export function allReplicationPeers(config: ClusterConfig, selfId: NodeId): readonly NodeId[] {
  const merged = new Set<NodeId>();
  for (const id of config.voters) if (id !== selfId) merged.add(id);
  if (config.oldVoters !== null) {
    for (const id of config.oldVoters) if (id !== selfId) merged.add(id);
  }
  for (const id of config.learners) if (id !== selfId) merged.add(id);
  return [...merged].sort();
}

/** Structural equality of two canonical ClusterConfigs. */
export function sameIdList(left: readonly NodeId[], right: readonly NodeId[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export interface ConfigBearingEntry {
  readonly index: number;
  readonly kind: 'command' | 'noop' | 'config';
  readonly config?: ClusterConfig;
}

/**
 * Reconstruct the effective Raft configuration by starting from `snapshotConfig`
 * at `snapshotIndex` and scanning every retained log entry in ascending index
 * order (ADR-019 B4 / I4).
 */
export function recomputeEffectiveConfig(
  snapshotIndex: number,
  snapshotConfig: ClusterConfig,
  entries: readonly ConfigBearingEntry[],
): { readonly config: ClusterConfig; readonly configIndex: number } {
  let config = snapshotConfig;
  let configIndex = snapshotIndex;
  for (const entry of entries) {
    if (entry.kind === 'config' && entry.config !== undefined) {
      config = entry.config;
      configIndex = entry.index;
    }
  }
  return { config, configIndex };
}

/**
 * Compute the latest configuration effective at or before `upToIndex`
 * (used when recording `lastIncludedConfig` in a local snapshot).
 */
export function configAtIndex(
  snapshotIndex: number,
  snapshotConfig: ClusterConfig,
  entries: readonly ConfigBearingEntry[],
  upToIndex: number,
): ClusterConfig {
  let config = snapshotConfig;
  for (const entry of entries) {
    if (entry.index > upToIndex) break;
    if (entry.kind === 'config' && entry.config !== undefined) {
      config = entry.config;
    }
  }
  return config;
}
