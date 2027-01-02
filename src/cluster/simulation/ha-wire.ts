import { z } from 'zod';
import {
  HaProtocolError,
  MWHA_ADJUDICATION_SCHEMA_VERSION,
  MWHA_EVENT_SCHEMA_VERSION,
  MWHA_PROTOCOL_SCHEMA_VERSION,
  MWHA_UNVERIFIED_CAPABILITIES,
  MWHA_VERIFICATION_SCOPE,
  assertAdjudicationComplete,
  compareLogicalVersion,
  logicalVersionOfEntry,
  makeBranchId,
  mwhaAdjudicationSchema,
  mwhaEventIdentitySchema,
  mwhaLeaderLeaseSchema,
  mwhaWriterEventSchema,
  type MwhaAdjudication,
  type MwhaClusterLogEntry,
} from './ha-protocol.ts';
import type { MultiWriterAdjudicationRecord, MultiWriterEntryRecord, MultiWriterIngestItem, MultiWriterLog } from './multi-writer.ts';
import {
  encodeTcpReplicaFrame,
  TCP_REPLICA_MAX_FRAME_BYTES,
  type TcpReplicaWireMessage,
} from './tcp-transport.ts';
import { ledgerEventSchema } from '../../ledger/event.ts';

export const HA_CLUSTER_VERIFICATION_SCOPE = MWHA_VERIFICATION_SCOPE;
export const HA_CLUSTER_UNVERIFIED_CAPABILITIES = MWHA_UNVERIFIED_CAPABILITIES;

export const HA_CLUSTER_VERIFICATION_NOTE =
  'T-139 本地 TCP 集群：真实 loopback TCP 帧 + TcpFaultProxy 协议层故障注入。'
  + '本地 TCP + 代理 ≠ OS 真分区；物理三机部署、OS 级网络分区、跨机时钟回拨、'
  + '生产 HA 故障切换与可用性 SLA 均为未验证能力，不得宣称。';

export const HA_CLUSTER_FAULT_INJECTION_SCOPE_NOTE =
  'TCP 协议层故障注入 ≠ OS 真分区；OS 级网络分区、内核协议栈故障与物理链路中断均未验证。';

export const HA_WIRE_KINDS = [
  'vote-request',
  'vote-response',
  'heartbeat-request',
  'heartbeat-response',
  'proposal',
  'proposal-response',
  'sync-request',
  'sync-push',
] as const;
export type HaWireKind = (typeof HA_WIRE_KINDS)[number];

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const identifierSchema = z.string().regex(ID_PATTERN, 'expected a bounded identifier');
const uintSchema = z.number().int().min(0);
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u, 'expected a lowercase sha256 hex digest');

const haWireRequestSchema = z.object({
  schema_version: z.literal(MWHA_PROTOCOL_SCHEMA_VERSION),
  kind: z.enum(HA_WIRE_KINDS),
  id: identifierSchema,
  payload: z.unknown(),
}).strict();

const haWireSuccessSchema = z.object({
  schema_version: z.literal(MWHA_PROTOCOL_SCHEMA_VERSION),
  kind: z.enum(HA_WIRE_KINDS),
  id: identifierSchema,
  ok: z.literal(true),
  payload: z.unknown(),
}).strict();

const haWireFailureSchema = z.object({
  schema_version: z.literal(MWHA_PROTOCOL_SCHEMA_VERSION),
  kind: z.enum(HA_WIRE_KINDS),
  id: identifierSchema,
  ok: z.literal(false),
  error: z.object({
    code: z.string().min(1).max(128),
    message: z.string().min(1).max(2_000),
  }).strict(),
}).strict();

export const haWireEnvelopeSchema = z.union([
  haWireRequestSchema,
  haWireSuccessSchema,
  haWireFailureSchema,
]);
export type HaWireEnvelope = z.infer<typeof haWireEnvelopeSchema>;

export const haProposalPayloadSchema = z.object({
  schema_version: z.literal(MWHA_EVENT_SCHEMA_VERSION),
  event: mwhaWriterEventSchema,
  ack_nonce: z.string().regex(/^[a-f0-9]{64}$/u, 'expected a 64-char hex ack nonce'),
}).strict();
export type HaProposalPayload = z.infer<typeof haProposalPayloadSchema>;

export const haProposalResponseSchema = z.object({
  granted: z.boolean(),
  term: uintSchema,
  epoch: uintSchema,
  voter_id: identifierSchema,
  leader_id: identifierSchema.nullable(),
  ack_nonce: z.string().regex(/^[a-f0-9]{64}$/u),
  detail: z.string().min(1).max(500),
}).strict();
export type HaProposalResponse = z.infer<typeof haProposalResponseSchema>;

export const haSyncItemSchema = z.object({
  entry: z.object({
    schema_version: z.literal('mwha.cluster-log-entry.v1' as const),
    identity: mwhaEventIdentitySchema,
    status: z.enum(['proposed', 'committed', 'conflicted', 'adjudicated'] as const),
    leader: mwhaLeaderLeaseSchema.nullable(),
    commit_index: uintSchema,
    conflict_key: z.object({
      writer_id: identifierSchema,
      epoch: uintSchema,
      local_seq: uintSchema,
    }).strict().nullable(),
  }).strict().superRefine((value, context) => {
    if (value.status === 'committed' || value.status === 'adjudicated') {
      if (value.commit_index < 1) {
        context.addIssue({ code: 'custom', message: `${value.status} entry must carry a positive commit_index`, path: ['commit_index'] });
      }
      if (value.leader === null) {
        context.addIssue({ code: 'custom', message: `${value.status} entry must carry a leader lease`, path: ['leader'] });
      }
    } else if (value.commit_index !== 0) {
      context.addIssue({ code: 'custom', message: `${value.status} entry must keep commit_index = 0`, path: ['commit_index'] });
    }
  }),
  ledger_event: ledgerEventSchema,
  ledger_event_hash: sha256Schema,
  evidence_id: identifierSchema.nullable().optional(),
}).strict();
export type HaSyncItem = z.infer<typeof haSyncItemSchema>;

export const haSyncRequestSchema = z.object({
  member_id: identifierSchema,
}).strict();

export const haSyncResponseSchema = z.object({
  items: z.array(haSyncItemSchema).max(4_096),
}).strict();

export const haSyncPushSchema = z.object({
  items: z.array(haSyncItemSchema).max(4_096),
}).strict();

export const haSyncPushResponseSchema = z.object({
  applied: uintSchema,
  duplicates: uintSchema,
  conflicts: uintSchema,
}).strict();

export function invalid(message: string, cause?: unknown): HaProtocolError {
  return new HaProtocolError('HA_INPUT_INVALID', message, cause === undefined ? undefined : { cause });
}

export function issueText(error: z.ZodError): string {
  return error.issues.map((issue) => issue.message).join('; ');
}

export function positiveInt(value: number | undefined, fallback: number, field: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw invalid(`${field} must be a positive integer, got ${String(value)}`);
  }
  return value;
}

export function encodeHaFrame(message: HaWireEnvelope): Buffer {
  return encodeTcpReplicaFrame(
    message as unknown as TcpReplicaWireMessage,
    TCP_REPLICA_MAX_FRAME_BYTES,
  );
}

export interface DecodedHaFrames {
  readonly frames: readonly HaWireEnvelope[];
  readonly error: HaProtocolError | null;
}

export class HaFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): DecodedHaFrames {
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const frames: HaWireEnvelope[] = [];
    for (;;) {
      if (this.buffer.length < 4) return { frames, error: null };
      const length = this.buffer.readUInt32BE(0);
      if (length <= 0) {
        this.buffer = Buffer.alloc(0);
        return { frames, error: invalid(`frame length ${String(length)} is not positive`) };
      }
      if (length > TCP_REPLICA_MAX_FRAME_BYTES) {
        this.buffer = Buffer.alloc(0);
        return {
          frames,
          error: invalid(`frame length ${String(length)} exceeds the ${String(TCP_REPLICA_MAX_FRAME_BYTES)} byte limit`),
        };
      }
      if (this.buffer.length < 4 + length) return { frames, error: null };
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      let raw: unknown;
      try {
        raw = JSON.parse(body.toString('utf8'));
      } catch (error) {
        this.buffer = Buffer.alloc(0);
        return { frames, error: invalid('frame body is not valid JSON', error) };
      }
      const parsed = haWireEnvelopeSchema.safeParse(raw);
      if (!parsed.success) {
        this.buffer = Buffer.alloc(0);
        return { frames, error: invalid(`frame violates the HA envelope (${issueText(parsed.error)})`) };
      }
      frames.push(parsed.data);
    }
  }
}

export function toHaSyncItem(record: MultiWriterEntryRecord): HaSyncItem {
  return {
    entry: record.entry,
    ledger_event: record.ledgerEvent,
    ledger_event_hash: record.ledgerEventHash,
    ...(record.evidenceId === null ? {} : { evidence_id: record.evidenceId }),
  };
}

export function fromHaSyncItem(item: HaSyncItem): MultiWriterIngestItem {
  return {
    entry: item.entry,
    ledgerEvent: item.ledger_event,
    ledgerEventHash: item.ledger_event_hash,
    ...(item.evidence_id === undefined ? {} : { evidenceId: item.evidence_id }),
  };
}

export function errorCodeOf(error: unknown): string {
  if (error instanceof HaProtocolError) return error.code;
  if (typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return 'UNKNOWN';
}

function isCommittedStatus(status: MwhaClusterLogEntry['status']): boolean {
  return status === 'committed' || status === 'adjudicated';
}

export function adjudicateNewestBranches(
  log: MultiWriterLog,
  preferredHashes: ReadonlySet<string> = new Set(),
): MultiWriterAdjudicationRecord[] {
  const made: MultiWriterAdjudicationRecord[] = [];
  for (const conflict of log.forkReport().conflicts) {
    const records = log.getEntries().filter((record) => (
      isCommittedStatus(record.entry.status)
      && record.entry.identity.writer_id === conflict.conflict_key.writer_id
      && record.entry.identity.epoch === conflict.conflict_key.epoch
      && record.entry.identity.local_seq === conflict.conflict_key.local_seq
    ));
    const byHash = new Map<string, MultiWriterEntryRecord>();
    for (const record of records) {
      if (!byHash.has(record.entry.identity.ledger_event_hash)) {
        byHash.set(record.entry.identity.ledger_event_hash, record);
      }
    }
    if (byHash.size < 2) continue;
    const ordered = [...byHash.entries()].sort(([leftHash, left], [rightHash, right]) => {
      const order = compareLogicalVersion(logicalVersionOfEntry(left.entry), logicalVersionOfEntry(right.entry));
      if (order !== 0) return order;
      const leftPreferred = preferredHashes.has(leftHash) ? 1 : 0;
      const rightPreferred = preferredHashes.has(rightHash) ? 1 : 0;
      if (leftPreferred !== rightPreferred) return leftPreferred - rightPreferred;
      return leftHash < rightHash ? -1 : leftHash > rightHash ? 1 : 0;
    });
    const winner = ordered.at(-1);
    if (winner === undefined) continue;
    const branches = ordered.map(([hash, record]) => ({
      branch_id: makeBranchId(record.entry.identity, hash),
      identity: record.entry.identity,
      ledger_event_hash: hash,
    }));
    const adjudication: MwhaAdjudication = {
      schema_version: MWHA_ADJUDICATION_SCHEMA_VERSION,
      conflict_key: conflict.conflict_key,
      branches,
      branch_hashes: branches.map((branch) => branch.ledger_event_hash),
      status: 'resolved',
      selected_branch_id: makeBranchId(winner[1].entry.identity, winner[0]),
      resolution_reason: 'T-139 rejoin adopts the newest logical version deterministically without dropping any branch',
    };
    mwhaAdjudicationSchema.parse(adjudication);
    assertAdjudicationComplete(adjudication, branches);
    made.push(log.adjudicate(adjudication, { evidenceId: null }));
  }
  return made;
}
