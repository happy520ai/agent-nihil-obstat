import type { z } from 'zod';
import {
  ClusterPolicyError,
  assertTenantScopeMatch,
  tenantShardKey,
  validateTenantBinding,
  type TenantIsolationBinding,
} from './cluster-policy.ts';
import {
  assertQuorum,
  evaluateFence,
  type MwhaLogicalVersion,
  type MwhaLeaderLease,
  type MwhaMember,
  type MwhaMultipleLeader,
} from './ha-protocol.ts';
import {
  LeaderLeaseManager,
  mwhaHeartbeatRequestSchema,
  mwhaVoteRequestSchema,
  type LeaderLeaseRejoinReport,
  type VoterRpc,
} from './leader-lease.ts';
import {
  MultiWriterLog,
  type MultiWriterAdjudicationRecord,
  type MultiWriterProjection,
} from './multi-writer.ts';
import type { AnchorProbeSnapshot } from '../../memory/probe-contract.ts';
import { TcpReplicaServer, type TcpReplicaService } from './tcp-transport.ts';
import type { LedgerEvent } from '../../ledger/event.ts';
import {
  HaTcpClient,
  HaTcpServer,
  TcpHaVoterRpc,
  type HaEndpoint,
  type HaReply,
} from './ha-tcp.ts';
import {
  fromHaSyncItem,
  HA_CLUSTER_VERIFICATION_SCOPE,
  haProposalPayloadSchema,
  haSyncPushResponseSchema,
  haSyncPushSchema,
  haSyncRequestSchema,
  invalid,
  toHaSyncItem,
  type HaProposalResponse,
  type HaWireKind,
} from './ha-wire.ts';

export function verifyProposalAcks(
  acks: readonly string[],
  expectedRemoteIds: readonly string[],
  votingCount: number,
): void {
  const seen = new Set<string>();
  for (const ack of acks) {
    if (!expectedRemoteIds.includes(ack)) {
      throw invalid(`ack from ${JSON.stringify(ack)} is not a verified real-TCP response from an expected voter`);
    }
    if (seen.has(ack)) {
      throw invalid(`duplicate ack from ${JSON.stringify(ack)}; a voter cannot grant two votes in one attempt`);
    }
    seen.add(ack);
  }
  assertQuorum(seen.size + 1, votingCount);
}

export interface HaNodeOptions {
  readonly memberId: string;
  readonly members: readonly MwhaMember[];
  readonly now: () => number;
  readonly leaseDurationMs: number;
  readonly heartbeatTimeoutMs: number;
  readonly host: string;
  readonly sharedSecret: string | Buffer;
  readonly authorizedNodes: readonly string[];
  readonly requestTimeoutMs: number;
}

export class HaNode {
  readonly memberId: string;
  readonly manager: LeaderLeaseManager;
  readonly log: MultiWriterLog;
  readonly replica: TcpReplicaServer;
  readonly haServer: HaTcpServer;
  readonly remoteTargets = new Map<string, HaEndpoint>();
  readonly clients = new Map<string, HaTcpClient>();
  readonly clock: () => number;
  readonly host: string;
  #haAddress: HaEndpoint | null = null;
  #replicaAddress: HaEndpoint | null = null;
  #started = false;
  #closed = false;

  constructor(options: HaNodeOptions) {
    this.memberId = options.memberId;
    this.clock = options.now;
    this.host = options.host;
    this.log = new MultiWriterLog();

    const others = options.members.filter((member) => member.member_id !== options.memberId);
    for (const other of others) {
      const client = new HaTcpClient(
        () => this.remoteTargets.get(other.member_id),
        { requestTimeoutMs: options.requestTimeoutMs },
      );
      this.clients.set(other.member_id, client);
    }
    const voters: VoterRpc[] = others.map((other) => new TcpHaVoterRpc(
      options.memberId,
      other.member_id,
      this.clients.get(other.member_id)!,
    ));

    this.manager = new LeaderLeaseManager({
      member_id: options.memberId,
      members: options.members,
      voters,
      now: options.now,
      leaseDurationMs: options.leaseDurationMs,
      heartbeatTimeoutMs: options.heartbeatTimeoutMs,
    });

    this.haServer = new HaTcpServer((kind, payload) => this.#handleHa(kind, payload));

    const service: TcpReplicaService = {
      status: () => ({
        replicaId: this.memberId,
        commitIndex: this.log.maxCommitIndex,
        viewDigest: 'ha-cluster-view',
        evidenceDigest: 'ha-cluster-evidence',
        state: 'ACTIVE',
        snapshot: {
          project_scope: 'ha-cluster',
          ledger_digest: 'ha-cluster-ledger',
          graph_revision: null,
          source_fingerprint: null,
          connected_digest: null,
        } satisfies AnchorProbeSnapshot,
      }),
    };
    this.replica = new TcpReplicaServer({
      host: options.host,
      port: 0,
      sharedSecret: options.sharedSecret,
      nodeId: options.memberId,
      authorizedNodes: options.authorizedNodes,
      service,
      idleTimeoutMs: 0,
    });
  }

  get haAddress(): HaEndpoint | null {
    return this.#haAddress === null ? null : { ...this.#haAddress };
  }

  get replicaAddress(): HaEndpoint | null {
    return this.#replicaAddress === null ? null : { ...this.#replicaAddress };
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  get activeConnectionCount(): number {
    let total = this.haServer.activeConnectionCount + this.replica.activeConnectionCount;
    for (const client of this.clients.values()) total += client.activeConnectionCount;
    return total;
  }

  async start(): Promise<void> {
    if (this.#closed) throw invalid(`node ${this.memberId} is closed`);
    if (this.#started) return;
    this.#haAddress = await this.haServer.listen(this.host, 0);
    this.#replicaAddress = await this.replica.listen();
    this.#started = true;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const client of this.clients.values()) await client.close();
    await this.haServer.close();
    await this.replica.close();
    this.#haAddress = null;
    this.#replicaAddress = null;
  }

  requestTo(targetMemberId: string, kind: HaWireKind, payload: unknown, timeoutMs?: number): Promise<unknown> {
    const client = this.clients.get(targetMemberId);
    if (client === undefined) throw invalid(`node ${this.memberId} has no HA link to ${targetMemberId}`);
    return client.request(kind, payload, timeoutMs);
  }

  #handleHa(kind: HaWireKind, payload: unknown): HaReply {
    switch (kind) {
      case 'vote-request': {
        return { ok: true, payload: this.manager.handleVoteRequest(mwhaVoteRequestSchema.parse(payload)) };
      }
      case 'heartbeat-request': {
        return { ok: true, payload: this.manager.handleHeartbeat(mwhaHeartbeatRequestSchema.parse(payload)) };
      }
      case 'proposal': {
        const request = haProposalPayloadSchema.parse(payload);
        const baseline = this.manager.currentLease;
        const candidate = request.event.leader;
        const fence = candidate === null
          ? { allowed: false as const, code: 'FENCE_REJECTED' as const, detail: 'proposal carries no leader lease' }
          : baseline === null
            ? { allowed: true as const, code: 'FENCE_OK' as const, detail: 'no local lease baseline' }
            : evaluateFence(baseline, candidate);
        return {
          ok: true,
          payload: {
            granted: fence.allowed,
            term: this.manager.term,
            epoch: this.manager.epoch,
            voter_id: this.memberId,
            leader_id: this.manager.leaderId,
            ack_nonce: request.ack_nonce,
            detail: fence.detail,
          } satisfies HaProposalResponse,
        };
      }
      case 'sync-request': {
        haSyncRequestSchema.parse(payload);
        return { ok: true, payload: { items: this.log.getEntries().map(toHaSyncItem) } };
      }
      case 'sync-push': {
        const parsed = haSyncPushSchema.parse(payload);
        const report = this.log.ingest(parsed.items.map(fromHaSyncItem));
        return {
          ok: true,
          payload: {
            applied: report.applied,
            duplicates: report.duplicates,
            conflicts: report.conflicts,
          } satisfies z.infer<typeof haSyncPushResponseSchema>,
        };
      }
      default:
        return { ok: false, code: 'HA_INPUT_INVALID', message: `unsupported HA wire kind ${JSON.stringify(kind)}` };
    }
  }
}

export interface TenantShardRoute {
  readonly shardKey: string;
  readonly binding: TenantIsolationBinding;
  readonly ledgerDir: string;
  readonly leaderId: string;
}

export class MultiTenantShardRouter {
  private readonly shards = new Map<string, TenantShardRoute>();

  registerShard(binding: TenantIsolationBinding, target: { readonly ledgerDir: string; readonly leaderId: string }): TenantShardRoute {
    const valid = validateTenantBinding(binding);
    const shardKey = tenantShardKey(valid);
    const route: TenantShardRoute = {
      shardKey,
      binding: valid,
      ledgerDir: target.ledgerDir,
      leaderId: target.leaderId,
    };
    this.shards.set(shardKey, route);
    return route;
  }

  resolveShard(
    requestScope: TenantIsolationBinding,
    boundContext?: TenantIsolationBinding,
  ): TenantShardRoute {
    const validReq = validateTenantBinding(requestScope);
    if (boundContext !== undefined) {
      assertTenantScopeMatch(boundContext, validReq);
    }
    const key = tenantShardKey(validReq);
    const route = this.shards.get(key);
    if (route === undefined) {
      throw new ClusterPolicyError('SCOPE_DENIED', `no shard registered for ${validReq.tenant_id}/${validReq.project_id}`);
    }
    assertTenantScopeMatch(route.binding, validReq);
    return route;
  }

  assertCitationsWithinTenant(
    expectedScope: TenantIsolationBinding,
    citations: ReadonlyArray<{ readonly ref: string; readonly tenant_id?: string; readonly project_id?: string }>,
  ): void {
    for (const citation of citations) {
      assertTenantScopeMatch(expectedScope, citation);
    }
  }
}

export interface HaClusterOptions {
  readonly memberIds?: readonly string[];
  readonly host?: string;
  readonly now?: () => number;
  readonly leaseDurationMs?: number;
  readonly heartbeatTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly sharedSecret?: string | Buffer;
}

export interface HaProposeInput {
  readonly memberId: string;
  readonly writerId: string;
  readonly epoch: number;
  readonly term: number;
  readonly localSeq: number;
  readonly ledgerEvent: LedgerEvent;
  readonly ledgerEventHash: string;
  readonly evidenceId?: string | null;
}

export interface HaProposeResult {
  readonly committed: true;
  readonly member_id: string;
  readonly commit_index: number;
  readonly version: MwhaLogicalVersion;
  readonly evidence_id: string | null;
  readonly acks: readonly string[];
  readonly quorum_size: number;
  readonly replicated_to: readonly string[];
  readonly replication_failures: readonly { readonly member_id: string; readonly code: string }[];
}

export interface HaNodeStatus {
  readonly member_id: string;
  readonly role: 'follower' | 'leader';
  readonly epoch: number;
  readonly term: number;
  readonly leader_id: string | null;
  readonly lease_expires_at_ms: number | null;
  readonly lease_expired: boolean;
  readonly committed_count: number;
  readonly max_commit_index: number;
  readonly ha_address: HaEndpoint | null;
  readonly replica_address: HaEndpoint | null;
  readonly active_connection_count: number;
}

export interface HaClusterStatus {
  readonly cluster_id: string;
  readonly member_ids: readonly string[];
  readonly voting_count: number;
  readonly quorum_size: number;
  readonly leader_id: string | null;
  readonly declarations: readonly MwhaLeaderLease[];
  readonly multiple_leaders: readonly MwhaMultipleLeader[];
  readonly nodes: readonly HaNodeStatus[];
  readonly partitions: readonly (readonly string[])[];
  readonly verification_scope: typeof HA_CLUSTER_VERIFICATION_SCOPE;
  readonly verification_note: string;
}

export interface HaClusterProjection extends MultiWriterProjection {
  readonly gate_ok: true;
  readonly verification_scope: typeof HA_CLUSTER_VERIFICATION_SCOPE;
  readonly verification_note: string;
}

export interface HaRejoinResult extends LeaderLeaseRejoinReport {
  readonly ingested: number;
  readonly duplicates: number;
  readonly conflicts: number;
  readonly adjudications: readonly MultiWriterAdjudicationRecord[];
}

export interface HaResourceStats {
  readonly nodes_open: number;
  readonly ha_servers_open: number;
  readonly replica_servers_open: number;
  readonly proxies_open: number;
  readonly clients_open: number;
  readonly active_connections: number;
}
