import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson } from '../core/canonical.ts';

/** T-235: NE-only local read-only SKU/product lookup source adapter. */

export const KNOWLEDGE_SOURCE_SCHEMA = 'ano.knowledge-source/1' as const;

/**
 * Approved NE internal store key (docs/evidence/m32-ne-pilot-baseline.json: sourceStoreKey="neat").
 * Only records whose source_ref carries this prefix are accepted as authoritative.
 * Synthetic fixtures use "fixture://" for compatibility; cross-store records are rejected.
 */
export const NE_SOURCE_PREFIX = 'neat://';
export const SYNTHETIC_SOURCE_PREFIX = 'fixture://';

/**
 * M39-02 (T-264): scheme prefixes accepted for ingested read-only knowledge slices.
 * sqlite://, docs:// and http:// slices are produced by knowledge-ingest.ts from
 * explicitly configured local SQLite files, document roots and HTTP targets; they
 * are never accepted as authoritative NE store records, only as ingested slices.
 */
export const INGEST_SOURCE_PREFIXES = ['sqlite://', 'docs://', 'http://', 'https://'] as const;
export const ALLOWED_SOURCE_PREFIXES = [NE_SOURCE_PREFIX, SYNTHETIC_SOURCE_PREFIX, ...INGEST_SOURCE_PREFIXES] as const;

const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u);
const version = z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u);
const timestamp = z.string().datetime({ offset: true });
const sku = z.string().trim().min(1).max(128);

/** Whether a source_ref identifies an approved NE store, synthetic fixture or ingested slice. */
export function isAllowedSourceRef(sourceRef: string): boolean {
  return ALLOWED_SOURCE_PREFIXES.some(prefix => sourceRef.startsWith(prefix));
}

/** Structured authoritative record: governance metadata only, no raw business payload. */
const sourceRecordSchema = z.object({
  sku,
  source_ref: z.string().trim().min(1).max(1024),
  source_digest: sha256,
  captured_at: timestamp,
  valid_from: timestamp,
  valid_to: timestamp.nullable(),
  status: z.enum(['active', 'superseded', 'revoked', 'archived']),
}).strict().superRefine((record, ctx) => {
  if (!isAllowedSourceRef(record.source_ref)) {
    ctx.addIssue({
      code: 'custom',
      path: ['source_ref'],
      message: 'source_ref must start with neat:// (NE store) or fixture:// (synthetic fixture) or sqlite:// / docs:// / http:// (read-only ingested slice); cross-store records are rejected',
    });
  }
});

/** Evidence returned on a successful exact-key lookup. */
const sourceEvidenceSchema = z.object({
  sku,
  source_ref: z.string().trim().min(1).max(1024),
  source_digest: sha256,
  captured_at: timestamp,
  valid_from: timestamp,
  valid_to: timestamp.nullable(),
  status: z.enum(['active', 'superseded', 'revoked', 'archived']),
  locator: z.string().trim().min(1).max(1024),
  asset_id: id,
  asset_version: version,
  /** Validity applies to a snapshot, not a promise of business currentness. */
  freshness: z.literal('snapshot-only').optional(),
}).strict();

export type SourceRecord = z.infer<typeof sourceRecordSchema>;
export type SourceEvidence = z.infer<typeof sourceEvidenceSchema>;

export interface SourceLookupResult {
  sku: string;
  evidence: SourceEvidence;
  /** Approved read-only business fields; present only for a read-through source. */
  facts?: SourceFactPayload;
}

export interface KnowledgeSourceAdapter {
  /** Exact key/SKU lookup; fails closed on any governance violation. */
  lookup(sku: string, now?: string): SourceLookupResult;
  /** Whether the source is currently available for queries. */
  isAvailable(): boolean;
}

/** Business fields approved for the NE local read-only pilot; never normalize facts. */
const factText = z.string().min(1).max(512).refine(value => value.trim().length > 0);
const exactSku = z.string().min(1).max(111).regex(/^SKU-[A-Za-z0-9][A-Za-z0-9._-]*$/u);
export const sourceFactPayloadSchema = z.object({
  name: factText,
  spec: factText,
  is_on_sale: z.boolean(),
  captured_at: timestamp,
}).strict();

export type SourceFactPayload = z.infer<typeof sourceFactPayloadSchema>;

const sourceRefSchema = z.string().trim().min(1).max(512).regex(
  /^(?:neat|fixture):\/\/[A-Za-z0-9][A-Za-z0-9._/-]*$/u,
  'source_ref must be a snapshot-level neat:// or fixture:// URI without row identifiers',
).refine(value => !/(?:^|\/)(?:SKU-[A-Za-z0-9._-]+|\d{10,})$/u.test(value), {
  message: 'source_ref must not end with a SKU alias or row identifier',
});
const sourceReadResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('found'),
    sku: exactSku,
    facts: sourceFactPayloadSchema,
  }).strict(),
  z.object({
    status: z.enum(['missing', 'conflict', 'stale', 'expired', 'unavailable', 'invalid']),
  }).strict(),
]);

/** A single exact-key read request; anonymous aliases are accepted as exact keys. */
export interface SourceReadRequest {
  sku: string;
  now: string;
}

/**
 * Read-only source port. Implementations must not write to the source. They only
 * return approved fields or a refusal status; source identity, digest, version
 * and locator are derived by the adapter from trusted snapshot configuration.
 */
export interface KnowledgeSourceReadPort {
  isAvailable(): boolean;
  read(request: SourceReadRequest): SourceReadResult;
}

export type SourceReadResult = z.infer<typeof sourceReadResultSchema>;

export interface ReadThroughKnowledgeSourceOptions {
  /** Snapshot-level source identity; never a real row key. */
  source_ref: string;
  /** Authoritative source/fixture version. */
  asset_version: string;
  /** Validity window applied to records returned by this snapshot. */
  valid_from?: string;
  valid_to?: string | null;
}

export type SourceErrorCode =
  | 'SOURCE_UNKNOWN'
  | 'SOURCE_MISSING'
  | 'SOURCE_CONFLICT'
  | 'SOURCE_UNAVAILABLE'
  | 'SOURCE_STALE'
  | 'SOURCE_EXPIRED'
  | 'SOURCE_INVALID';

export class KnowledgeSourceError extends Error {
  readonly code: SourceErrorCode;

  constructor(code: SourceErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'KnowledgeSourceError';
    this.code = code;
  }
}

/** Deterministic digest binding approved facts to their source/capture context. */
export function sourceFactDigest(input: {
  sku: string;
  source_ref: string;
  captured_at: string;
  facts: SourceFactPayload;
}): string {
  return createHash('sha256').update(canonicalJson({
    sku: input.sku,
    source_ref: input.source_ref,
    captured_at: input.captured_at,
    facts: input.facts,
  })).digest('hex');
}
export function sourceRecordDigest(record: SourceRecord): string {
  return createHash('sha256').update(canonicalJson({
    sku: record.sku,
    source_ref: record.source_ref,
    captured_at: record.captured_at,
    valid_from: record.valid_from,
    valid_to: record.valid_to,
    status: record.status,
  })).digest('hex');
}

/**
 * M39-02 (T-264): a read-only knowledge slice produced by knowledge-ingest.ts
 * from a sqlite://, docs:// or http:// source. Slices are never authoritative
 * store records: they carry an ingested source_ref and a SHA-256 binding over
 * their locator + text + approved scalar fields, all reproducible from the
 * ingest report.
 */
export const KNOWLEDGE_SLICE_SCHEMA = 'ano.knowledge-slice/1' as const;

const sliceText = z.string().min(1).max(8192);
const sliceFields = z.record(z.string().min(1).max(128), z.string().min(1).max(512)).refine(
  fields => Object.keys(fields).length <= 32,
  { message: 'fields must contain at most 32 entries' },
);

export const knowledgeSliceSchema = z.object({
  slice_id: id,
  source_ref: z.string().trim().min(1).max(1024),
  source_digest: sha256,
  text: sliceText,
  /** Approved scalar business fields from the ingested row/response, if any. */
  fields: sliceFields.optional(),
  locator: z.string().trim().min(1).max(2048),
  captured_at: timestamp,
  valid_from: timestamp,
  valid_to: timestamp.nullable(),
  status: z.enum(['active', 'superseded', 'revoked', 'archived']),
}).strict().superRefine((slice, ctx) => {
  if (!isAllowedSourceRef(slice.source_ref)) {
    ctx.addIssue({
      code: 'custom',
      path: ['source_ref'],
      message: 'ingested slice source_ref must start with neat://, fixture://, sqlite://, docs:// or http://',
    });
  }
  if (!slice.locator.startsWith(slice.source_ref)) {
    ctx.addIssue({
      code: 'custom',
      path: ['locator'],
      message: 'locator must start with the slice source_ref so provenance stays reproducible',
    });
  }
});

export type KnowledgeSlice = z.infer<typeof knowledgeSliceSchema>;

/** Evidence returned on a successful exact slice lookup. */
export const knowledgeSliceEvidenceSchema = z.object({
  slice_id: id,
  source_ref: z.string().trim().min(1).max(1024),
  source_digest: sha256,
  text: sliceText,
  fields: sliceFields.optional(),
  locator: z.string().trim().min(1).max(2048),
  captured_at: timestamp,
  valid_from: timestamp,
  valid_to: timestamp.nullable(),
  status: z.enum(['active', 'superseded', 'revoked', 'archived']),
  asset_id: id,
  asset_version: version,
  /** Validity applies to a snapshot, not a promise of business currentness. */
  freshness: z.literal('snapshot-only').optional(),
}).strict();

export type KnowledgeSliceEvidence = z.infer<typeof knowledgeSliceEvidenceSchema>;

export interface SliceLookupResult {
  slice_id: string;
  evidence: KnowledgeSliceEvidence;
}

export interface KnowledgeSliceSourceAdapter {
  /** Exact slice_id lookup; fails closed on any governance violation. */
  lookup(sliceId: string, now?: string): SliceLookupResult;
  /** Whether the source is currently available for queries. */
  isAvailable(): boolean;
  /** Mark the source unavailable (e.g., network/disk failure); lookups then fail closed. */
  setUnavailable(): void;
}

/** Inputs covered by the deterministic slice digest (provenance binding). */
export interface SliceDigestInput {
  slice_id: string;
  source_ref: string;
  text: string;
  locator: string;
  fields?: Record<string, string> | null | undefined;
}

/** Deterministic digest binding a slice to its ingest provenance. */
export function sliceDigest(input: SliceDigestInput): string {
  return createHash('sha256').update(canonicalJson({
    slice_id: input.slice_id,
    source_ref: input.source_ref,
    text: input.text,
    fields: input.fields ?? {},
    locator: input.locator,
  })).digest('hex');
}

/** Validate a raw ingested knowledge slice. */
export function validateKnowledgeSlice(input: unknown): KnowledgeSlice {
  const parsed = knowledgeSliceSchema.safeParse(input);
  if (!parsed.success) {
    const detail = parsed.error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ');
    throw new KnowledgeSourceError('SOURCE_INVALID', detail);
  }
  return parsed.data;
}

/** In-memory slice adapter for ingested read-only slices (governance metadata + locator only). */
class InMemoryKnowledgeSliceSource implements KnowledgeSliceSourceAdapter {
  private slices: Map<string, KnowledgeSlice[]> = new Map();
  private available = true;

  constructor(rawSlices: readonly unknown[]) {
    for (const raw of rawSlices) {
      const slice = validateKnowledgeSlice(raw);
      const existing = this.slices.get(slice.slice_id) ?? [];
      existing.push(slice);
      this.slices.set(slice.slice_id, existing);
    }
  }

  isAvailable(): boolean {
    return this.available;
  }

  /** Mark the source as unavailable (e.g., network/disk failure). Fails closed on subsequent lookups. */
  setUnavailable(): void {
    this.available = false;
  }

  lookup(querySliceId: string, now = new Date().toISOString()): SliceLookupResult {
    if (!this.available) {
      throw new KnowledgeSourceError('SOURCE_UNAVAILABLE', 'knowledge slice source is unavailable');
    }

    const candidates = this.slices.get(querySliceId);
    if (!candidates || candidates.length === 0) {
      throw new KnowledgeSourceError('SOURCE_UNKNOWN', `no slice found for slice_id "${querySliceId}"`);
    }

    const at = Date.parse(now);
    if (Number.isNaN(at)) {
      throw new KnowledgeSourceError('SOURCE_INVALID', 'now must be a valid timestamp');
    }

    // Conflict: multiple active slices for the same slice_id
    const activeSlices = candidates.filter(s => s.status === 'active');
    if (activeSlices.length > 1) {
      throw new KnowledgeSourceError('SOURCE_CONFLICT', `multiple active slices found for slice_id "${querySliceId}"`);
    }

    const usable = candidates.find(s => {
      if (s.status !== 'active') return false;
      if (at < Date.parse(s.valid_from)) return false;
      if (s.valid_to !== null && at >= Date.parse(s.valid_to)) return false;
      return true;
    });

    if (!usable) {
      const first = candidates[0]!;
      if (first.valid_to !== null && at >= Date.parse(first.valid_to)) {
        throw new KnowledgeSourceError('SOURCE_EXPIRED', `slice for slice_id "${querySliceId}" has expired`);
      }
      if (at < Date.parse(first.valid_from)) {
        throw new KnowledgeSourceError('SOURCE_STALE', `slice for slice_id "${querySliceId}" is not yet valid`);
      }
      throw new KnowledgeSourceError('SOURCE_MISSING', `no usable slice found for slice_id "${querySliceId}"`);
    }

    const evidence: KnowledgeSliceEvidence = {
      slice_id: usable.slice_id,
      source_ref: usable.source_ref,
      source_digest: usable.source_digest,
      text: usable.text,
      fields: usable.fields,
      locator: usable.locator,
      captured_at: usable.captured_at,
      valid_from: usable.valid_from,
      valid_to: usable.valid_to,
      status: usable.status,
      asset_id: `knowledge.slice.${usable.slice_id}`,
      asset_version: '1.0.0',
      freshness: 'snapshot-only',
    };

    return { slice_id: usable.slice_id, evidence };
  }
}

/** Factory: create a knowledge slice source adapter from ingested slices. */
export function createKnowledgeSliceSource(slices: readonly unknown[]): KnowledgeSliceSourceAdapter {
  return new InMemoryKnowledgeSliceSource(slices);
}

/** Synthetic example slices containing no business data. */
export function knowledgeSliceExamples(): KnowledgeSlice[] {
  const NOW = '2026-01-01T00:00:00.000Z';
  return [
    validateKnowledgeSlice({
      slice_id: 'slice-fixture-001',
      source_ref: 'fixture://synthetic/slices',
      source_digest: sliceDigest({
        slice_id: 'slice-fixture-001',
        source_ref: 'fixture://synthetic/slices',
        text: 'synthetic slice text',
        locator: 'fixture://synthetic/slices#slice-1',
      }),
      text: 'synthetic slice text',
      locator: 'fixture://synthetic/slices#slice-1',
      captured_at: NOW,
      valid_from: NOW,
      valid_to: null,
      status: 'active',
    }),
    validateKnowledgeSlice({
      slice_id: 'slice-fixture-002',
      source_ref: 'sqlite://synthetic/catalog.db',
      source_digest: sliceDigest({
        slice_id: 'slice-fixture-002',
        source_ref: 'sqlite://synthetic/catalog.db',
        text: 'synthetic sqlite slice text',
        locator: 'sqlite://synthetic/catalog.db#table:products#row:1',
      }),
      text: 'synthetic sqlite slice text',
      locator: 'sqlite://synthetic/catalog.db#table:products#row:1',
      captured_at: NOW,
      valid_from: NOW,
      valid_to: null,
      status: 'active',
    }),
  ];
}

/** Validate a raw structured authoritative record. */
export function validateSourceRecord(input: unknown): SourceRecord {
  const parsed = sourceRecordSchema.safeParse(input);
  if (!parsed.success) {
    const detail = parsed.error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ');
    throw new KnowledgeSourceError('SOURCE_INVALID', detail);
  }
  return parsed.data;
}

/** In-memory source adapter for structured authoritative records (no business data copied). */
class InMemoryKnowledgeSource implements KnowledgeSourceAdapter {
  private records: Map<string, SourceRecord[]> = new Map();
  private available = true;

  constructor(rawRecords: readonly unknown[]) {
    for (const raw of rawRecords) {
      const record = validateSourceRecord(raw);
      const existing = this.records.get(record.sku) ?? [];
      existing.push(record);
      this.records.set(record.sku, existing);
    }
  }

  isAvailable(): boolean {
    return this.available;
  }

  /** Mark the source as unavailable (e.g., network/disk failure). Fails closed on subsequent lookups. */
  setUnavailable(): void {
    this.available = false;
  }

  lookup(querySku: string, now = new Date().toISOString()): SourceLookupResult {
    if (!this.available) {
      throw new KnowledgeSourceError('SOURCE_UNAVAILABLE', 'knowledge source is unavailable');
    }

    const candidates = this.records.get(querySku);
    if (!candidates || candidates.length === 0) {
      throw new KnowledgeSourceError('SOURCE_UNKNOWN', `no record found for SKU "${querySku}"`);
    }

    const at = Date.parse(now);
    if (Number.isNaN(at)) {
      throw new KnowledgeSourceError('SOURCE_INVALID', 'now must be a valid timestamp');
    }

    // Conflict: multiple active records for the same SKU
    const activeRecords = candidates.filter(r => r.status === 'active');
    if (activeRecords.length > 1) {
      throw new KnowledgeSourceError('SOURCE_CONFLICT', `multiple active records found for SKU "${querySku}"`);
    }

    // Find the single usable (active + within validity window) record
    const usable = candidates.find(r => {
      if (r.status !== 'active') return false;
      if (at < Date.parse(r.valid_from)) return false;
      if (r.valid_to !== null && at >= Date.parse(r.valid_to)) return false;
      return true;
    });

    if (!usable) {
      // Classify the failure precisely
      const first = candidates[0]!;
      if (first.valid_to !== null && at >= Date.parse(first.valid_to)) {
        throw new KnowledgeSourceError('SOURCE_EXPIRED', `record for SKU "${querySku}" has expired`);
      }
      if (at < Date.parse(first.valid_from)) {
        throw new KnowledgeSourceError('SOURCE_STALE', `record for SKU "${querySku}" is not yet valid`);
      }
      throw new KnowledgeSourceError('SOURCE_MISSING', `no usable record found for SKU "${querySku}"`);
    }

    // Deterministic evidence: no raw business payload, only governance metadata + locator
    const evidence: SourceEvidence = {
      sku: usable.sku,
      source_ref: usable.source_ref,
      source_digest: usable.source_digest,
      captured_at: usable.captured_at,
      valid_from: usable.valid_from,
      valid_to: usable.valid_to,
      status: usable.status,
      locator: `source://${usable.source_ref}/${usable.sku}`,
      asset_id: `knowledge.source.${usable.sku}`,
      asset_version: '1.0.0',
    };

    return { sku: usable.sku, evidence };
  }
}

/**
 * Read-through adapter for a live or fixture-backed read port. It composes the
 * existing evidence contract with fact fields returned only after validation.
 * The port cannot mutate the source; failures are redacted and fail closed.
 */
class ReadThroughKnowledgeSource implements KnowledgeSourceAdapter {
  private readonly port: KnowledgeSourceReadPort;
  private readonly sourceRef: string;
  private readonly assetVersion: string;
  private readonly validFrom: string | undefined;
  private readonly validTo: string | null;

  constructor(port: KnowledgeSourceReadPort, options: ReadThroughKnowledgeSourceOptions) {
    this.port = port;
    const sourceRef = sourceRefSchema.safeParse(options.source_ref);
    if (!sourceRef.success) {
      throw new KnowledgeSourceError('SOURCE_INVALID', 'source_ref must identify an approved snapshot');
    }
    this.sourceRef = sourceRef.data;
    this.assetVersion = options.asset_version;
    this.validFrom = options.valid_from;
    this.validTo = options.valid_to ?? null;
    if (!version.safeParse(this.assetVersion).success) {
      throw new KnowledgeSourceError('SOURCE_INVALID', 'asset_version must be a semantic version');
    }
    if ((this.validFrom !== undefined && !timestamp.safeParse(this.validFrom).success)
      || (this.validTo !== null && !timestamp.safeParse(this.validTo).success)) {
      throw new KnowledgeSourceError('SOURCE_INVALID', 'validity bounds must be timestamps');
    }
    if (this.validFrom !== undefined && this.validTo !== null && Date.parse(this.validTo) <= Date.parse(this.validFrom)) {
      throw new KnowledgeSourceError('SOURCE_INVALID', 'valid_to must be after valid_from');
    }
  }

  isAvailable(): boolean {
    try {
      return this.port.isAvailable() === true;
    } catch {
      return false;
    }
  }

  lookup(querySku: string, now = new Date().toISOString()): SourceLookupResult {
    if (!exactSku.safeParse(querySku).success || !timestamp.safeParse(now).success) {
      throw new KnowledgeSourceError('SOURCE_INVALID', 'lookup requires an anonymous SKU alias and a valid timestamp');
    }
    const at = Date.parse(now);
    if (!this.isAvailable()) {
      throw new KnowledgeSourceError('SOURCE_UNAVAILABLE', 'knowledge source is unavailable');
    }

    let rawResult: SourceReadResult;
    try {
      rawResult = this.port.read({ sku: querySku, now });
    } catch {
      throw new KnowledgeSourceError('SOURCE_UNAVAILABLE', 'knowledge source read failed');
    }
    const result = sourceReadResultSchema.safeParse(rawResult);
    if (!result.success) {
      throw new KnowledgeSourceError('SOURCE_INVALID', 'knowledge source returned an invalid record');
    }
    if (result.data.status !== 'found') {
      if (result.data.status === 'conflict') {
        throw new KnowledgeSourceError('SOURCE_CONFLICT', `multiple active records found for SKU "${querySku}"`);
      }
      if (result.data.status === 'stale') {
        throw new KnowledgeSourceError('SOURCE_STALE', `record for SKU "${querySku}" is not yet valid`);
      }
      if (result.data.status === 'expired') {
        throw new KnowledgeSourceError('SOURCE_EXPIRED', `record for SKU "${querySku}" has expired`);
      }
      if (result.data.status === 'unavailable') {
        throw new KnowledgeSourceError('SOURCE_UNAVAILABLE', 'knowledge source is unavailable');
      }
      if (result.data.status === 'invalid') {
        throw new KnowledgeSourceError('SOURCE_INVALID', 'knowledge source returned an invalid record');
      }
      throw new KnowledgeSourceError('SOURCE_UNKNOWN', `no record found for SKU "${querySku}"`);
    }

    if (result.data.sku !== querySku) {
      throw new KnowledgeSourceError('SOURCE_INVALID', 'knowledge source returned a non-exact key');
    }
    const facts = result.data.facts;
    const validFrom = this.validFrom ?? facts.captured_at;
    if (at < Date.parse(validFrom) || at < Date.parse(facts.captured_at)) {
      throw new KnowledgeSourceError('SOURCE_STALE', 'record is not yet valid at the requested time');
    }
    if (this.validTo !== null && Date.parse(this.validTo) <= Date.parse(validFrom)) {
      throw new KnowledgeSourceError('SOURCE_INVALID', 'record validity window is empty');
    }
    if (this.validTo !== null && at >= Date.parse(this.validTo)) {
      throw new KnowledgeSourceError('SOURCE_EXPIRED', 'snapshot has expired');
    }
    const evidence = sourceEvidenceSchema.parse({
      sku: querySku,
      source_ref: this.sourceRef,
      source_digest: sourceFactDigest({ sku: querySku, source_ref: this.sourceRef, captured_at: facts.captured_at, facts }),
      captured_at: facts.captured_at,
      valid_from: validFrom,
      valid_to: this.validTo,
      status: 'active',
      locator: `source://${this.sourceRef}/${querySku}`,
      asset_id: `knowledge.source.${querySku}`,
      asset_version: this.assetVersion,
      freshness: 'snapshot-only',
    });
    return { sku: querySku, evidence, facts };
  }
}

/** Factory for a fail-closed read-through source. */
export function createReadThroughKnowledgeSource(
  port: KnowledgeSourceReadPort,
  options: ReadThroughKnowledgeSourceOptions,
): KnowledgeSourceAdapter {
  return new ReadThroughKnowledgeSource(port, options);
}

/** Factory: create a knowledge source adapter from structured authoritative records. */
export function createKnowledgeSource(records: readonly unknown[]): KnowledgeSourceAdapter {
  return new InMemoryKnowledgeSource(records);
}

/** Synthetic example records containing no business data. */
export function knowledgeSourceExamples(): SourceRecord[] {
  const NOW = '2026-01-01T00:00:00.000Z';
  return [
    validateSourceRecord({
      sku: 'SKU-001',
      source_ref: 'fixture://synthetic/catalog',
      source_digest: 'a'.repeat(64),
      captured_at: NOW,
      valid_from: NOW,
      valid_to: null,
      status: 'active',
    }),
    validateSourceRecord({
      sku: 'SKU-002',
      source_ref: 'fixture://synthetic/catalog',
      source_digest: 'b'.repeat(64),
      captured_at: NOW,
      valid_from: NOW,
      valid_to: '2026-06-01T00:00:00.000Z',
      status: 'active',
    }),
    validateSourceRecord({
      sku: 'SKU-003',
      source_ref: 'fixture://synthetic/catalog',
      source_digest: 'c'.repeat(64),
      captured_at: NOW,
      valid_from: '2026-06-01T00:00:00.000Z',
      valid_to: null,
      status: 'active',
    }),
  ];
}
