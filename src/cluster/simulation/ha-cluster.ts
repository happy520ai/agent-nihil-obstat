import { randomBytes } from 'node:crypto';
import {
  HaProtocolError,
  MWHA_EVENT_SCHEMA_VERSION,
  MWHA_PROTOCOL_SCHEMA_VERSION,
  assertGateBoundary,
  contentKey,
  detectMultipleLeaders,
  evaluateFence,
  evaluatePartitions,
  isUnverifiedCapability,
  logicalVersionOfEntry,
  mwhaEventIdentitySchema,
  mwhaLeaderLeaseSchema,
  mwhaMemberSchema,
  mwhaProjectionStateSchema,
  mwhaTopologySchema,
  mwhaWriterEventSchema,
  quorumSizeForMembers,
  votingMemberCount,
  type MwhaEventIdentity,
  type MwhaLeaderLease,
  type MwhaMember,
  type MwhaProjectionState,
  type MwhaWriterEvent,
} from './ha-protocol.ts';
import {
  assertSingleLeader,
  type LeaderLeaseCommitRecord,
  type LeaderLeaseElectionResult,
} from './leader-lease.ts';
import {
  projectMultiWriterState,
  type MultiWriterAdjudicationRecord,
  type MultiWriterEntryRecord,
} from './multi-writer.ts';
import { isLoopbackHost } from './tcp-transport.ts';
import { TcpFaultProxy, type TcpFaultRule } from './tcp-fault-proxy.ts';
import { ledgerEventSchema } from '../../ledger/event.ts';
import {
  adjudicateNewestBranches,
  errorCodeOf,
  fromHaSyncItem,
  HA_CLUSTER_FAULT_INJECTION_SCOPE_NOTE,
  HA_CLUSTER_UNVERIFIED_CAPABILITIES,
  HA_CLUSTER_VERIFICATION_NOTE,
  HA_CLUSTER_VERIFICATION_SCOPE,
  HA_WIRE_KINDS,
  haProposalPayloadSchema,
  haProposalResponseSchema,
  haSyncItemSchema,
  haSyncPushResponseSchema,
  haSyncPushSchema,
  haSyncRequestSchema,
  haSyncResponseSchema,
  haWireEnvelopeSchema,
  invalid,
  positiveInt,
  toHaSyncItem,
  type HaProposalPayload,
  type HaProposalResponse,
  type HaSyncItem,
  type HaWireEnvelope,
  type HaWireKind,
} from './ha-wire.ts';
import { HaTcpClient, HaTcpServer, type HaEndpoint } from './ha-tcp.ts';
import {
  HaNode,
  MultiTenantShardRouter,
  verifyProposalAcks,
  type HaClusterOptions,
  type HaClusterProjection,
  type HaClusterStatus,
  type HaNodeOptions,
  type HaNodeStatus,
  type HaProposeInput,
  type HaProposeResult,
  type HaRejoinResult,
  type HaResourceStats,
  type TenantShardRoute,
} from './ha-node.ts';

export {
  HA_CLUSTER_FAULT_INJECTION_SCOPE_NOTE, HA_CLUSTER_UNVERIFIED_CAPABILITIES, HA_CLUSTER_VERIFICATION_NOTE, HA_CLUSTER_VERIFICATION_SCOPE, HA_WIRE_KINDS,
  HaNode, HaProtocolError, HaTcpClient, HaTcpServer, MultiTenantShardRouter, evaluatePartitions,
  haProposalPayloadSchema, haProposalResponseSchema, haSyncItemSchema, haSyncPushResponseSchema, haSyncPushSchema, haSyncRequestSchema, haSyncResponseSchema, haWireEnvelopeSchema,
  isUnverifiedCapability, mwhaProjectionStateSchema, verifyProposalAcks,
  type HaClusterOptions, type HaClusterProjection, type HaClusterStatus, type HaEndpoint, type HaNodeOptions, type HaNodeStatus,
  type HaProposalPayload, type HaProposalResponse, type HaProposeInput, type HaProposeResult, type HaRejoinResult, type HaResourceStats,
  type HaSyncItem, type HaWireEnvelope, type HaWireKind, type MwhaProjectionState, type TenantShardRoute,
};

interface PartitionState {
  readonly groups: readonly (readonly string[])[] | null;
}

export class HaCluster {
  readonly clusterId = 'ha-cluster';
  readonly members: readonly MwhaMember[];
  readonly votingCount: number;
  readonly quorumSize: number;
  readonly host: string;
  readonly sharedSecret: string | Buffer;
  readonly requestTimeoutMs: number;
  readonly connectTimeoutMs: number;
  readonly leaseDurationMs: number;
  readonly heartbeatTimeoutMs: number;

  readonly #nodes = new Map<string, HaNode>();
  readonly #proxies: TcpFaultProxy[] = [];
  readonly #clockState: { t: number };
  #partitions: PartitionState = { groups: null };
  #closed = false;

  private constructor(options: Required<HaClusterOptions>) {
    this.members = options.memberIds.map((memberId) => ({ member_id: memberId, role: 'writer' }));
    this.votingCount = votingMemberCount(this.members);
    this.quorumSize = quorumSizeForMembers(this.members);
    this.host = options.host;
    this.sharedSecret = options.sharedSecret;
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.connectTimeoutMs = options.connectTimeoutMs;
    this.leaseDurationMs = options.leaseDurationMs;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs;
    this.#clockState = { t: options.now() };
  }

  static async start(options: HaClusterOptions = {}): Promise<HaCluster> {
    const memberIds = options.memberIds ?? ['n1', 'n2', 'n3'];
    if (memberIds.length === 0) throw invalid('memberIds must be a non-empty array');
    if (new Set(memberIds).size !== memberIds.length) throw invalid('memberIds must be unique');
    for (const memberId of memberIds) {
      if (mwhaMemberSchema.safeParse({ member_id: memberId, role: 'writer' }).success === false) {
        throw invalid(`memberId ${JSON.stringify(memberId)} is not a bounded identifier`);
      }
    }
    if (!isLoopbackHost(options.host ?? '127.0.0.1')) {
      throw invalid(`cluster host ${JSON.stringify(options.host)} is not loopback; refusing external binds`);
    }
    const members: MwhaMember[] = memberIds.map((memberId) => ({ member_id: memberId, role: 'writer' }));
    mwhaTopologySchema.parse({
      schema_version: MWHA_PROTOCOL_SCHEMA_VERSION,
      cluster_id: 'ha-cluster',
      members,
      quorum_size: quorumSizeForMembers(members),
    });

    const resolved: Required<HaClusterOptions> = {
      memberIds,
      host: options.host ?? '127.0.0.1',
      now: options.now ?? Date.now,
      leaseDurationMs: positiveInt(options.leaseDurationMs, 5_000, 'leaseDurationMs'),
      heartbeatTimeoutMs: positiveInt(options.heartbeatTimeoutMs, 5_000, 'heartbeatTimeoutMs'),
      requestTimeoutMs: positiveInt(options.requestTimeoutMs, 2_000, 'requestTimeoutMs'),
      connectTimeoutMs: positiveInt(options.connectTimeoutMs, 1_500, 'connectTimeoutMs'),
      sharedSecret: options.sharedSecret ?? randomBytes(32).toString('hex'),
    };
    const cluster = new HaCluster(resolved);

    for (const memberId of memberIds) {
      const node = new HaNode({
        memberId,
        members: cluster.members,
        now: () => cluster.#clockState.t,
        leaseDurationMs: cluster.leaseDurationMs,
        heartbeatTimeoutMs: cluster.heartbeatTimeoutMs,
        host: cluster.host,
        sharedSecret: cluster.sharedSecret,
        authorizedNodes: memberIds,
        requestTimeoutMs: cluster.requestTimeoutMs,
      });
      cluster.#nodes.set(memberId, node);
    }
    for (const node of cluster.#nodes.values()) await node.start();
    await cluster.#rebuildLinks(null);
    return cluster;
  }

  get memberIds(): readonly string[] {
    return this.members.map((member) => member.member_id);
  }

  get isClosed(): boolean { return this.#closed; }

  node(memberId: string): HaNode {
    const node = this.#nodes.get(memberId);
    if (node === undefined) throw invalid(`unknown cluster member ${JSON.stringify(memberId)}`);
    return node;
  }

  advanceClock(ms: number): void {
    if (!Number.isSafeInteger(ms) || ms < 0) throw invalid(`clock advance must be a nonnegative integer, got ${String(ms)}`);
    this.#clockState.t += ms;
  }

  async elect(memberId: string): Promise<LeaderLeaseElectionResult> {
    this.#assertOpen();
    return await this.node(memberId).manager.requestVote();
  }

  async propose(input: HaProposeInput): Promise<HaProposeResult> {
    this.#assertOpen();
    const node = this.node(input.memberId);
    if (input.writerId.length === 0 || input.writerId.length > 128) throw invalid('writerId must be a bounded identifier');
    const ledgerEvent = ledgerEventSchema.parse(input.ledgerEvent);
    const identity: MwhaEventIdentity = {
      writer_id: input.writerId, epoch: input.epoch, term: input.term,
      local_seq: input.localSeq, ledger_event_hash: input.ledgerEventHash,
    };
    const parsedIdentity = mwhaEventIdentitySchema.parse(identity);
    if (parsedIdentity.ledger_event_hash !== input.ledgerEventHash) {
      throw invalid('identity ledger_event_hash must equal the caller-supplied ledgerEventHash');
    }
    const current = node.manager.currentLease;
    if (current === null) throw new HaProtocolError('FENCE_REJECTED', `${input.memberId} holds no lease; only a lease holder may propose`);
    if (current.leader_id !== input.memberId) {
      throw new HaProtocolError('FENCE_REJECTED', `${input.memberId} is not the current lease holder (leader=${current.leader_id})`);
    }
    const fenceCandidate = { term: input.term, leader_id: input.memberId, epoch: input.epoch };
    if (input.epoch > current.epoch || (input.epoch === current.epoch && input.term > current.term)) {
      throw new HaProtocolError('FENCE_REJECTED', `write epoch ${String(input.epoch)}/term ${String(input.term)} is ahead of the held lease epoch ${String(current.epoch)}/term ${String(current.term)}`);
    }
    const fence = evaluateFence(current, fenceCandidate);
    if (!fence.allowed) throw new HaProtocolError(fence.code, fence.detail);

    const event: MwhaWriterEvent = { schema_version: MWHA_EVENT_SCHEMA_VERSION, identity: parsedIdentity, leader: current };
    mwhaWriterEventSchema.parse(event);
    const ackNonce = randomBytes(32).toString('hex');
    const remotes = this.memberIds.filter((memberId) => memberId !== input.memberId);
    const outcomes = await Promise.allSettled(remotes.map(async (remoteId) => {
      const raw = await node.requestTo(remoteId, 'proposal', { schema_version: MWHA_EVENT_SCHEMA_VERSION, event, ack_nonce: ackNonce });
      const response = haProposalResponseSchema.parse(raw);
      if (response.ack_nonce !== ackNonce) throw invalid(`proposal response from ${remoteId} did not echo the per-attempt ack nonce`);
      if (response.voter_id !== remoteId) throw invalid(`proposal response voter_id ${response.voter_id} does not match target ${remoteId}`);
      return response;
    }));
    const granted: string[] = [];
    for (const [index, outcome] of outcomes.entries()) {
      const remoteId = remotes[index]!;
      if (outcome.status === 'fulfilled' && outcome.value.granted) granted.push(remoteId);
    }
    verifyProposalAcks(granted, remotes, this.votingCount);
    const grant = node.manager.assertCanCommit(parsedIdentity);
    const evidenceId = input.evidenceId ?? `ev-${parsedIdentity.ledger_event_hash.slice(0, 32)}`;
    const appended = node.log.append({
      event, ledgerEvent, ledgerEventHash: input.ledgerEventHash, commitIndex: grant.commit_index, evidenceId,
    });
    const item = toHaSyncItem(appended.entry);
    const replicationOutcomes = await Promise.allSettled(remotes.map(async (remoteId) => {
      const raw = await node.requestTo(remoteId, 'sync-push', { items: [item] });
      return haSyncPushResponseSchema.parse(raw);
    }));
    const replicatedTo: string[] = [];
    const replicationFailures: { member_id: string; code: string }[] = [];
    for (const [index, outcome] of replicationOutcomes.entries()) {
      const remoteId = remotes[index]!;
      if (outcome.status === 'fulfilled') replicatedTo.push(remoteId);
      else replicationFailures.push({ member_id: remoteId, code: errorCodeOf(outcome.reason) });
    }
    return {
      committed: true, member_id: input.memberId, commit_index: appended.entry.entry.commit_index,
      version: logicalVersionOfEntry(appended.entry.entry), evidence_id: appended.evidenceId,
      acks: [input.memberId, ...granted], quorum_size: this.quorumSize,
      replicated_to: replicatedTo, replication_failures: replicationFailures,
    };
  }

  async rejoin(memberId: string): Promise<HaRejoinResult> {
    this.#assertOpen();
    const node = this.node(memberId);
    let cachedItems: readonly HaSyncItem[] = [];
    let applyReport = { ingested: 0, duplicates: 0, conflicts: 0 };
    let madeAdjudications: MultiWriterAdjudicationRecord[] = [];
    const report = await node.manager.rejoin({
      fetchCommitted: async (peer) => {
        const raw = await node.requestTo(peer.member_id, 'sync-request', { member_id: memberId });
        const parsed = haSyncResponseSchema.parse(raw);
        cachedItems = parsed.items;
        return parsed.items.map((item): LeaderLeaseCommitRecord => ({
          identity: item.entry.identity, commit_index: item.entry.commit_index,
          leader: item.entry.leader!, version: logicalVersionOfEntry(item.entry),
        }));
      },
      apply: async () => {
        if (cachedItems.length === 0) return;
        const ingested = node.log.ingest(cachedItems.map(fromHaSyncItem));
        applyReport = { ingested: ingested.applied, duplicates: ingested.duplicates, conflicts: ingested.conflicts };
        madeAdjudications = adjudicateNewestBranches(
          node.log, new Set(cachedItems.map((item) => item.entry.identity.ledger_event_hash)),
        );
      },
    });
    return { ...report, ingested: applyReport.ingested, duplicates: applyReport.duplicates, conflicts: applyReport.conflicts, adjudications: madeAdjudications };
  }

  assertNoRivalLeader(memberId: string, lease: MwhaLeaderLease): void {
    this.#assertOpen();
    const parsed = mwhaLeaderLeaseSchema.parse(lease);
    if (parsed.leader_id !== memberId) throw invalid('assertNoRivalLeader lease leader_id must match memberId');
    assertSingleLeader([...this.#declarations(), parsed]);
    this.node(memberId).manager.observeLease(parsed);
  }

  projection(): HaClusterProjection {
    this.#assertOpen();
    const records: MultiWriterEntryRecord[] = [];
    const seenContent = new Set<string>();
    for (const node of this.#nodes.values()) {
      for (const record of node.log.getEntries()) {
        const key = contentKey(record.entry.identity);
        if (seenContent.has(key)) continue;
        seenContent.add(key);
        records.push(record);
      }
    }
    const adjudications = this.#aggregateAdjudications();
    const projection = projectMultiWriterState(records, adjudications);
    for (const state of projection.states) assertGateBoundary(state);
    return {
      ...projection, gate_ok: true,
      verification_scope: HA_CLUSTER_VERIFICATION_SCOPE, verification_note: HA_CLUSTER_VERIFICATION_NOTE,
    };
  }

  status(): HaClusterStatus {
    this.#assertOpen();
    const declarations = this.#declarations();
    const multiple = detectMultipleLeaders(declarations);
    let leader: MwhaLeaderLease | null = null;
    for (const declaration of declarations) {
      if (leader === null
        || declaration.epoch > leader.epoch
        || (declaration.epoch === leader.epoch && declaration.term > leader.term)
        || (declaration.epoch === leader.epoch && declaration.term === leader.term && declaration.leader_id > leader.leader_id)) {
        leader = declaration;
      }
    }
    return {
      cluster_id: this.clusterId, member_ids: this.memberIds, voting_count: this.votingCount, quorum_size: this.quorumSize,
      leader_id: leader?.leader_id ?? null, declarations, multiple_leaders: multiple,
      nodes: this.memberIds.map((memberId) => {
        const node = this.node(memberId);
        const snapshot = node.manager.snapshot();
        return {
          member_id: memberId, role: snapshot.role, epoch: snapshot.epoch, term: snapshot.term,
          leader_id: snapshot.leader?.leader_id ?? null, lease_expires_at_ms: snapshot.lease_expires_at_ms,
          lease_expired: snapshot.lease_expired, committed_count: snapshot.committed_count,
          max_commit_index: snapshot.max_commit_index, ha_address: node.haAddress,
          replica_address: node.replicaAddress, active_connection_count: node.activeConnectionCount,
        };
      }),
      partitions: this.#partitions.groups === null ? [] : this.#partitions.groups.map((group) => [...group]),
      verification_scope: HA_CLUSTER_VERIFICATION_SCOPE, verification_note: HA_CLUSTER_VERIFICATION_NOTE,
    };
  }

  evaluateCurrentPartitions(): ReturnType<typeof evaluatePartitions> {
    this.#assertOpen();
    return evaluatePartitions(this.#partitionSizes(), this.votingCount);
  }

  #partitionSizes(): number[] {
    const groups = this.#partitions.groups;
    if (groups === null) return [this.votingCount];
    const listed = new Set(groups.flat());
    const sizes = groups.map((group) => group.length);
    for (const memberId of this.memberIds) if (!listed.has(memberId)) sizes.push(1);
    return sizes;
  }

  async isolate(groups: readonly (readonly string[])[]): Promise<void> {
    this.#assertOpen();
    if (groups.length === 0) throw invalid('isolate requires at least one partition group');
    const seen = new Set<string>();
    for (const group of groups) {
      if (group.length === 0) throw invalid('partition groups must be non-empty');
      for (const memberId of group) {
        if (!this.#nodes.has(memberId)) throw invalid(`partition references unknown member ${JSON.stringify(memberId)}`);
        if (seen.has(memberId)) throw invalid(`member ${memberId} appears in more than one partition group`);
        seen.add(memberId);
      }
    }
    await this.#rebuildLinks(groups);
  }

  async restore(): Promise<void> {
    this.#assertOpen();
    await this.#rebuildLinks(null);
  }

  resourceStats(): HaResourceStats {
    let haServersOpen = 0;
    let replicaServersOpen = 0;
    let clientsOpen = 0;
    let activeConnections = 0;
    for (const node of this.#nodes.values()) {
      if (!node.haServer.isClosed) haServersOpen += 1;
      if (!node.replica.isClosed) replicaServersOpen += 1;
      if (!node.isClosed) clientsOpen += 1;
      activeConnections += node.activeConnectionCount;
    }
    let proxiesOpen = 0;
    let proxyConnections = 0;
    for (const proxy of this.#proxies) {
      if (!proxy.isClosed) proxiesOpen += 1;
      proxyConnections += proxy.stats().activeConnections;
    }
    return {
      nodes_open: this.#nodes.size, ha_servers_open: haServersOpen, replica_servers_open: replicaServersOpen,
      proxies_open: proxiesOpen, clients_open: clientsOpen, active_connections: activeConnections + proxyConnections,
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const node of this.#nodes.values()) { try { await node.close(); } catch { /* ignore */ } }
    for (const proxy of this.#proxies) { try { await proxy.close(); } catch { /* ignore */ } }
    this.#proxies.length = 0;
    this.#nodes.clear();
  }

  #assertOpen(): void { if (this.#closed) throw invalid('HA cluster is closed'); }

  #declarations(): MwhaLeaderLease[] {
    const all: MwhaLeaderLease[] = [];
    for (const node of this.#nodes.values()) all.push(...node.manager.collectDeclarations());
    return all;
  }

  #aggregateAdjudications(): MultiWriterAdjudicationRecord[] {
    const bySlot = new Map<string, MultiWriterAdjudicationRecord>();
    for (const node of this.#nodes.values()) {
      for (const record of node.log.getAdjudications()) {
        const key = `${record.conflict_key.writer_id}\u0000${String(record.conflict_key.epoch)}\u0000${String(record.conflict_key.local_seq)}`;
        const existing = bySlot.get(key);
        if (existing === undefined || (existing.adjudication.status === 'unresolved' && record.adjudication.status === 'resolved')) {
          bySlot.set(key, record);
        }
      }
    }
    return [...bySlot.values()].sort((left, right) => {
      const leftKey = `${left.conflict_key.writer_id}\u0000${String(left.conflict_key.epoch)}\u0000${String(left.conflict_key.local_seq)}`;
      const rightKey = `${right.conflict_key.writer_id}\u0000${String(right.conflict_key.epoch)}\u0000${String(right.conflict_key.local_seq)}`;
      return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
    });
  }

  async #rebuildLinks(groups: readonly (readonly string[])[] | null): Promise<void> {
    for (const proxy of this.#proxies) await proxy.close();
    this.#proxies.length = 0;
    const blocked = new Set<string>();
    if (groups !== null) {
      const groupOf = new Map<string, number>();
      for (const [index, group] of groups.entries()) for (const memberId of group) groupOf.set(memberId, index);
      for (const source of this.memberIds) {
        for (const target of this.memberIds) {
          if (source === target) continue;
          const sg = groupOf.get(source);
          const tg = groupOf.get(target);
          if (sg === undefined || tg === undefined || sg !== tg) blocked.add(`${source}\u0000${target}`);
        }
      }
    }
    for (const source of this.memberIds) {
      for (const target of this.memberIds) {
        if (source === target) continue;
        const targetNode = this.#nodes.get(target)!;
        const upstream = targetNode.haAddress;
        if (upstream === null) throw invalid(`node ${target} has no HA listener address`);
        const rules: TcpFaultRule[] = blocked.has(`${source}\u0000${target}`) ? [{ kind: 'drop', probability: 1, direction: 'both' }] : [];
        const proxy = await TcpFaultProxy.start({
          listen: { host: this.host, port: 0 }, upstream: { host: upstream.host, port: upstream.port },
          seed: `t139-${source}-${target}`, rules,
        });
        const address = proxy.address;
        if (address === null) throw invalid(`HA link proxy ${source}->${target} did not report an address`);
        this.#proxies.push(proxy);
        const sourceNode = this.#nodes.get(source)!;
        sourceNode.remoteTargets.set(target, { host: address.host, port: address.port });
        await sourceNode.clients.get(target)?.reset();
      }
    }
    this.#partitions = { groups: groups === null ? null : groups.map((group) => [...group]) };
  }
}
