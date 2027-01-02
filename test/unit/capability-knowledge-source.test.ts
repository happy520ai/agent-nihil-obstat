import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createKnowledgeSource,
  createReadThroughKnowledgeSource,
  createKnowledgeSliceSource,
  isAllowedSourceRef,
  KnowledgeSourceError,
  knowledgeSourceExamples,
  knowledgeSliceExamples,
  sliceDigest,
  sourceFactDigest,
  sourceRecordDigest,
  validateKnowledgeSlice,
  validateSourceRecord,
  type KnowledgeSourceReadPort,
  type SliceLookupResult,
  type SourceFactPayload,
  type SourceReadResult,
  type SourceRecord,
} from '../../src/capabilities/knowledge-source.ts';
import {
  ingestDocsSource,
  ingestHttpSource,
  ingestKnowledgeSource,
  ingestSqliteSource,
  KnowledgeIngestError,
  type KnowledgeIngestReport,
  type SqliteIngestOptions,
} from '../../src/capabilities/knowledge-ingest.ts';

const NOW = '2026-12-11T00:00:00.000Z';

function toErrorCode(code: string) {
  return (error: unknown) => error instanceof Error && (error as { code?: string }).code === code;
}

function makeRecord(overrides: Partial<SourceRecord> = {}): SourceRecord {
  const example = knowledgeSourceExamples().find(r => r.sku === 'SKU-001')!;
  return { ...example, ...overrides };
}

test('exact hit returns deterministic evidence with source_ref, asset/version, status, capture/validity and locator', () => {
  const source = createKnowledgeSource(knowledgeSourceExamples());
  const result = source.lookup('SKU-001', NOW);
  assert.equal(result.sku, 'SKU-001');
  assert.equal(result.evidence.source_ref, 'fixture://synthetic/catalog');
  assert.equal(result.evidence.asset_id, 'knowledge.source.SKU-001');
  assert.equal(result.evidence.asset_version, '1.0.0');
  assert.equal(result.evidence.status, 'active');
  assert.equal(result.evidence.captured_at, '2026-01-01T00:00:00.000Z');
  assert.equal(result.evidence.valid_from, '2026-01-01T00:00:00.000Z');
  assert.equal(result.evidence.valid_to, null);
  assert.equal(result.evidence.locator, 'source://fixture://synthetic/catalog/SKU-001');
  assert.match(result.evidence.source_digest, /^[a-f0-9]{64}$/u);
});

test('exact hit is repeatable: same query returns identical evidence every time', () => {
  const source = createKnowledgeSource(knowledgeSourceExamples());
  const first = source.lookup('SKU-001', NOW);
  const second = source.lookup('SKU-001', NOW);
  assert.deepEqual(first, second);
});

test('unknown SKU fails closed with SOURCE_UNKNOWN', () => {
  const source = createKnowledgeSource(knowledgeSourceExamples());
  assert.throws(
    () => source.lookup('SKU-NONEXISTENT', NOW),
    toErrorCode('SOURCE_UNKNOWN'),
  );
});

test('missing record (empty source) fails closed with SOURCE_UNKNOWN', () => {
  const source = createKnowledgeSource([]);
  assert.throws(
    () => source.lookup('SKU-001', NOW),
    toErrorCode('SOURCE_UNKNOWN'),
  );
});

test('conflict: multiple active records for same SKU fails closed with SOURCE_CONFLICT', () => {
  const records = [
    makeRecord({ sku: 'SKU-CONFLICT', source_digest: 'a'.repeat(64) }),
    makeRecord({ sku: 'SKU-CONFLICT', source_digest: 'b'.repeat(64) }),
  ];
  const source = createKnowledgeSource(records);
  assert.throws(
    () => source.lookup('SKU-CONFLICT', NOW),
    toErrorCode('SOURCE_CONFLICT'),
  );
});

test('source unavailable fails closed with SOURCE_UNAVAILABLE', () => {
  const source = createKnowledgeSource(knowledgeSourceExamples());
  (source as unknown as { setUnavailable: () => void }).setUnavailable();
  assert.equal(source.isAvailable(), false);
  assert.throws(
    () => source.lookup('SKU-001', NOW),
    toErrorCode('SOURCE_UNAVAILABLE'),
  );
});

test('stale record (not yet valid) fails closed with SOURCE_STALE', () => {
  const record = makeRecord({
    sku: 'SKU-FUTURE',
    valid_from: '2026-12-12T00:00:00.000Z',
    valid_to: null,
  });
  const source = createKnowledgeSource([record]);
  assert.throws(
    () => source.lookup('SKU-FUTURE', NOW),
    toErrorCode('SOURCE_STALE'),
  );
});

test('expired record fails closed with SOURCE_EXPIRED', () => {
  const record = makeRecord({
    sku: 'SKU-EXPIRED',
    valid_from: '2026-01-01T00:00:00.000Z',
    valid_to: '2026-12-10T00:00:00.000Z',
  });
  const source = createKnowledgeSource([record]);
  assert.throws(
    () => source.lookup('SKU-EXPIRED', NOW),
    toErrorCode('SOURCE_EXPIRED'),
  );
});

test('superseded or revoked records are not returned', () => {
  const records = [
    makeRecord({ sku: 'SKU-REVOKED', status: 'revoked' }),
    makeRecord({ sku: 'SKU-SUPERSEDED', status: 'superseded' }),
    makeRecord({ sku: 'SKU-ARCHIVED', status: 'archived' }),
  ];
  const source = createKnowledgeSource(records);
  assert.throws(() => source.lookup('SKU-REVOKED', NOW), toErrorCode('SOURCE_MISSING'));
  assert.throws(() => source.lookup('SKU-SUPERSEDED', NOW), toErrorCode('SOURCE_MISSING'));
  assert.throws(() => source.lookup('SKU-ARCHIVED', NOW), toErrorCode('SOURCE_MISSING'));
});

test('source digest is deterministic across key order and binds SKU + governance metadata', () => {
  const record = makeRecord();
  const digest1 = sourceRecordDigest(record);
  const reordered = { ...record } as Record<string, unknown>;
  const keys = Object.keys(reordered);
  const shuffled: Record<string, unknown> = {};
  for (const key of keys.slice().reverse()) shuffled[key] = reordered[key];
  const digest2 = sourceRecordDigest(shuffled as unknown as SourceRecord);
  assert.equal(digest1, digest2);
  // Different SKU produces different digest
  const other = makeRecord({ sku: 'SKU-OTHER' });
  assert.notEqual(sourceRecordDigest(record), sourceRecordDigest(other));
});

test('validateSourceRecord rejects invalid shapes and extra fields', () => {
  const valid = makeRecord();
  // Missing required field
  const { sku: _sku, ...withoutSku } = valid;
  assert.throws(() => validateSourceRecord(withoutSku), /sku/u);
  // Extra field
  assert.throws(() => validateSourceRecord({ ...valid, extra: 'nope' }), /Unrecognized key/u);
  // Invalid digest
  assert.throws(() => validateSourceRecord({ ...valid, source_digest: 'not-hex' }), /source_digest/u);
  // Invalid status
  assert.throws(() => validateSourceRecord({ ...valid, status: 'bogus' }), /status/u);
});

test('synthetic examples contain no business payload beyond governance metadata', () => {
  const examples = knowledgeSourceExamples();
  assert.ok(examples.length >= 2);
  for (const record of examples) {
    assert.ok(record.sku.startsWith('SKU-'));
    assert.match(record.source_ref, /^fixture:\/\//u);
    assert.match(record.source_digest, /^[a-f0-9]{64}$/u);
    assert.ok(['active', 'superseded', 'revoked', 'archived'].includes(record.status));
  }
});

test('isAvailable returns true for a freshly created source', () => {
  const source = createKnowledgeSource(knowledgeSourceExamples());
  assert.equal(source.isAvailable(), true);
});

test('non-NE source records are rejected at validation time (cross-store binding)', () => {
  // Cross-store record: source_ref does not start with neat:// or fixture://
  const crossStoreRecord = {
    sku: 'SKU-CROSSSTORE',
    source_ref: 'other-store://somewhere',
    source_digest: 'd'.repeat(64),
    captured_at: '2026-01-01T00:00:00.000Z',
    valid_from: '2026-01-01T00:00:00.000Z',
    valid_to: null,
    status: 'active',
  };
  assert.throws(
    () => validateSourceRecord(crossStoreRecord),
    /source_ref must start with neat:\/\/.*or fixture:\/\//u,
  );
  // Attempting to create a source with cross-store records also fails
  assert.throws(
    () => createKnowledgeSource([crossStoreRecord]),
    /source_ref must start with neat:\/\/.*or fixture:\/\//u,
  );
});

test('NE-prefixed source records are accepted', () => {
  const neRecord = {
    sku: 'SKU-NE-OK',
    source_ref: 'neat://internal/catalog',
    source_digest: 'e'.repeat(64),
    captured_at: '2026-01-01T00:00:00.000Z',
    valid_from: '2026-01-01T00:00:00.000Z',
    valid_to: null,
    status: 'active',
  };
  const validated = validateSourceRecord(neRecord);
  assert.equal(validated.source_ref, 'neat://internal/catalog');
  const source = createKnowledgeSource([validated]);
  const result = source.lookup('SKU-NE-OK', NOW);
  assert.equal(result.evidence.source_ref, 'neat://internal/catalog');
});

const NE_FACTS: SourceFactPayload = {
  name: 'synthetic-name',
  spec: 'synthetic-spec',
  is_on_sale: true,
  captured_at: '2026-12-10T12:00:00.000Z',
};

function readPort(result: SourceReadResult, available = true): KnowledgeSourceReadPort {
  return {
    isAvailable: () => available,
    read: () => result,
  };
}

test('read-through source returns only approved facts with adapter-bound source, digest, version and anonymous locator', () => {
  const requested: string[] = [];
  const source = createReadThroughKnowledgeSource({
    isAvailable: () => true,
    read: request => {
      requested.push(request.sku);
      return { status: 'found', sku: request.sku, facts: NE_FACTS };
    },
  }, {
    source_ref: 'neat://approved-snapshot',
    asset_version: '3.0.0',
    valid_from: '2026-12-10T00:00:00.000Z',
  });

  const result = source.lookup('SKU-NE-001', NOW);
  assert.deepEqual(requested, ['SKU-NE-001']);
  assert.deepEqual(result.facts, NE_FACTS);
  assert.equal(result.evidence.sku, 'SKU-NE-001');
  assert.equal(result.evidence.source_ref, 'neat://approved-snapshot');
  assert.equal(result.evidence.source_digest, sourceFactDigest({
    sku: 'SKU-NE-001', source_ref: 'neat://approved-snapshot', captured_at: NE_FACTS.captured_at, facts: NE_FACTS,
  }));
  assert.equal(result.evidence.asset_version, '3.0.0');
  assert.equal(result.evidence.valid_from, '2026-12-10T00:00:00.000Z');
  assert.equal(result.evidence.locator, 'source://neat://approved-snapshot/SKU-NE-001');
  assert.doesNotMatch(result.evidence.locator, /goods_id|out_sku_sn|\d{10,}/u);
});

test('read-through source rejects unknown, conflict, unavailable, stale, expired and invalid records', () => {
  const statuses: Array<[SourceReadResult, string]> = [
    [{ status: 'missing' }, 'SOURCE_UNKNOWN'],
    [{ status: 'conflict' }, 'SOURCE_CONFLICT'],
    [{ status: 'unavailable' }, 'SOURCE_UNAVAILABLE'],
    [{ status: 'stale' }, 'SOURCE_STALE'],
    [{ status: 'expired' }, 'SOURCE_EXPIRED'],
    [{ status: 'invalid' }, 'SOURCE_INVALID'],
  ];
  for (const [result, code] of statuses) {
    const source = createReadThroughKnowledgeSource(readPort(result), {
      source_ref: 'neat://approved-snapshot', asset_version: '3.0.0',
    });
    assert.throws(() => source.lookup('SKU-NE-001', NOW), toErrorCode(code));
  }
  const unavailable = createReadThroughKnowledgeSource(readPort({ status: 'missing' }, false), {
    source_ref: 'neat://approved-snapshot', asset_version: '3.0.0',
  });
  assert.throws(() => unavailable.lookup('SKU-NE-001', NOW), toErrorCode('SOURCE_UNAVAILABLE'));
});

test('read-through source fails closed on port exceptions, non-exact keys and unapproved fields', () => {
  const options = { source_ref: 'neat://approved-snapshot', asset_version: '3.0.0' };
  const throwing = createReadThroughKnowledgeSource({
    isAvailable: () => true,
    read: () => { throw new Error('private source error'); },
  }, options);
  assert.throws(() => throwing.lookup('SKU-NE-001', NOW), error => {
    assert.ok(error instanceof KnowledgeSourceError);
    assert.equal(error.code, 'SOURCE_UNAVAILABLE');
    assert.doesNotMatch(error.message, /private source error/u);
    return true;
  });

  const nonExact = createReadThroughKnowledgeSource(readPort({ status: 'found', sku: 'SKU-NE-002', facts: NE_FACTS }), options);
  assert.throws(() => nonExact.lookup('SKU-NE-001', NOW), toErrorCode('SOURCE_INVALID'));

  const extraField = createReadThroughKnowledgeSource(readPort({
    status: 'found', sku: 'SKU-NE-001', facts: { ...NE_FACTS, goods_id: 'private-row-id' },
  } as unknown as SourceReadResult), options);
  assert.throws(() => extraField.lookup('SKU-NE-001', NOW), toErrorCode('SOURCE_INVALID'));
});

test('read-through source applies snapshot validity bounds and validates configuration', () => {
  const port = readPort({ status: 'found', sku: 'SKU-NE-001', facts: NE_FACTS });
  const stale = createReadThroughKnowledgeSource(port, {
    source_ref: 'neat://approved-snapshot', asset_version: '3.0.0', valid_from: '2026-12-12T00:00:00.000Z',
  });
  assert.throws(() => stale.lookup('SKU-NE-001', NOW), toErrorCode('SOURCE_STALE'));
  const expired = createReadThroughKnowledgeSource(port, {
    source_ref: 'neat://approved-snapshot', asset_version: '3.0.0', valid_to: '2026-12-11T00:00:00.000Z',
  });
  assert.throws(() => expired.lookup('SKU-NE-001', NOW), toErrorCode('SOURCE_EXPIRED'));
  assert.throws(() => createReadThroughKnowledgeSource(port, {
    source_ref: 'neat://approved-snapshot/SKU-NE-001', asset_version: '3.0.0',
  }), /source_ref/u);
  assert.throws(() => createReadThroughKnowledgeSource(port, {
    source_ref: 'neat://approved-snapshot', asset_version: 'latest',
  }), toErrorCode('SOURCE_INVALID'));
});

const READ_OPTIONS = { source_ref: 'neat://approved-snapshot', asset_version: '3.0.0' };

test('read-through preserves exact source text and isolates caller mutations without caching facts', () => {
  const original = { ...NE_FACTS, name: '  synthetic name  ', spec: '\tSynthetic Spec\n' };
  const portResult: SourceReadResult = { status: 'found', sku: 'SKU-NE-001', facts: original };
  const source = createReadThroughKnowledgeSource(readPort(portResult), READ_OPTIONS);
  const first = source.lookup('SKU-NE-001', NOW);
  assert.deepEqual(first.facts, original);
  assert.equal(first.evidence.valid_from, original.captured_at);
  assert.equal(first.evidence.freshness, 'snapshot-only');
  assert.equal(first.evidence.valid_to, null);
  first.facts!.name = 'caller mutation';
  assert.equal(original.name, '  synthetic name  ');
  assert.equal(source.lookup('SKU-NE-001', NOW).facts!.name, original.name);
  original.name = 'new source value';
  const second = source.lookup('SKU-NE-001', NOW);
  assert.equal(second.facts!.name, 'new source value');
  assert.notEqual(first.evidence.source_digest, second.evidence.source_digest);
});

test('read-through validates alias and clock before invoking the port', () => {
  let reads = 0;
  const source = createReadThroughKnowledgeSource({
    isAvailable: () => true,
    read: () => { reads += 1; return { status: 'missing' }; },
  }, READ_OPTIONS);
  for (const alias of ['', ' SKU-NE-001', 'SKU-NE-001 ', 'SKU-../path', 'SKU-NE-001\n', 'private-row-key', 'SKU-' + 'x'.repeat(108)]) {
    assert.throws(() => source.lookup(alias, NOW), toErrorCode('SOURCE_INVALID'));
  }
  for (const now of ['invalid', '2026-12-11', '2026-12-11T00:00:00', '2026-02-31T00:00:00.000Z']) {
    assert.throws(() => source.lookup('SKU-NE-001', now), toErrorCode('SOURCE_INVALID'));
  }
  assert.equal(reads, 0);
  assert.throws(() => source.lookup('SKU-NE-001'), toErrorCode('SOURCE_UNKNOWN'));
  assert.equal(reads, 1);
});

test('read-through rejects future captures and invalid effective windows', () => {
  const future = createReadThroughKnowledgeSource(readPort({
    status: 'found', sku: 'SKU-NE-001', facts: { ...NE_FACTS, captured_at: '2026-12-12T00:00:00.000Z' },
  }), { ...READ_OPTIONS, valid_from: '2026-01-01T00:00:00.000Z' });
  assert.throws(() => future.lookup('SKU-NE-001', NOW), toErrorCode('SOURCE_STALE'));
  const empty = createReadThroughKnowledgeSource(readPort({ status: 'found', sku: 'SKU-NE-001', facts: NE_FACTS }), {
    ...READ_OPTIONS, valid_to: NE_FACTS.captured_at,
  });
  assert.throws(() => empty.lookup('SKU-NE-001', NOW), toErrorCode('SOURCE_INVALID'));
  const valid = createReadThroughKnowledgeSource(readPort({ status: 'found', sku: 'SKU-NE-001', facts: NE_FACTS }), {
    ...READ_OPTIONS, valid_to: '2026-12-12T00:00:00.000Z',
  });
  assert.equal(valid.lookup('SKU-NE-001', NOW).evidence.valid_to, '2026-12-12T00:00:00.000Z');
});

test('read-through rejects malformed configuration without echoing supplied values', () => {
  const port = readPort({ status: 'missing' });
  for (const options of [
    { ...READ_OPTIONS, source_ref: 'other://private' },
    { ...READ_OPTIONS, source_ref: 'neat://snapshot?private=value' },
    { ...READ_OPTIONS, source_ref: 'neat://snapshot/123456789012' },
    { ...READ_OPTIONS, source_ref: 'neat://' + 'x'.repeat(513) },
    { ...READ_OPTIONS, valid_from: 'invalid' },
    { ...READ_OPTIONS, valid_to: 'invalid' },
    { ...READ_OPTIONS, valid_from: NOW, valid_to: NOW },
    { ...READ_OPTIONS, valid_from: NOW, valid_to: '2026-12-10T00:00:00.000Z' },
  ]) {
    assert.throws(() => createReadThroughKnowledgeSource(port, options), toErrorCode('SOURCE_INVALID'));
  }
});

test('read-through refuses malformed results, booleans and unapproved metadata', () => {
  for (const raw of [
    null, undefined, [], { status: 'unknown' }, { status: 'missing', reason: 'private' },
    { status: 'found', sku: 'SKU-NE-001', facts: null },
    { status: 'found', sku: 'SKU-NE-001', facts: { ...NE_FACTS, name: '  ' } },
    { status: 'found', sku: 'SKU-NE-001', facts: { ...NE_FACTS, is_on_sale: 1 } },
    { status: 'found', sku: 'SKU-NE-001', facts: { ...NE_FACTS, captured_at: 'invalid' } },
    { status: 'found', sku: 'SKU-NE-001 ', facts: NE_FACTS },
    { status: 'found', sku: 'SKU-NE-001', facts: NE_FACTS, locator: 'private-row-key' },
  ]) {
    const source = createReadThroughKnowledgeSource(readPort(raw as SourceReadResult), READ_OPTIONS);
    assert.throws(() => source.lookup('SKU-NE-001', NOW), toErrorCode('SOURCE_INVALID'));
  }
});

test('read-through availability failures never invoke the port or leak details', () => {
  let reads = 0;
  for (const isAvailable of [() => { throw new Error('private'); }, () => 'yes' as unknown as boolean]) {
    const source = createReadThroughKnowledgeSource({
      isAvailable,
      read: () => { reads += 1; return { status: 'missing' }; },
    }, READ_OPTIONS);
    assert.equal(source.isAvailable(), false);
    assert.throws(() => source.lookup('SKU-NE-001', NOW), error => {
      assert.ok(error instanceof KnowledgeSourceError);
      assert.equal(error.code, 'SOURCE_UNAVAILABLE');
      assert.doesNotMatch(error.message, /private/u);
      return true;
    });
  }
  assert.equal(reads, 0);
});

test('fact digest binds every approved field and remains deterministic across key order', () => {
  const input = { sku: 'SKU-NE-001', source_ref: READ_OPTIONS.source_ref, captured_at: NE_FACTS.captured_at, facts: NE_FACTS };
  const digest = sourceFactDigest(input);
  assert.equal(digest, sourceFactDigest({ ...input, facts: {
    captured_at: NE_FACTS.captured_at, is_on_sale: true, spec: NE_FACTS.spec, name: NE_FACTS.name,
  } }));
  for (const facts of [
    { ...NE_FACTS, name: 'other' }, { ...NE_FACTS, spec: 'other' },
    { ...NE_FACTS, is_on_sale: false }, { ...NE_FACTS, captured_at: NOW },
  ]) assert.notEqual(digest, sourceFactDigest({ ...input, facts }));
  assert.notEqual(digest, sourceFactDigest({ ...input, sku: 'SKU-NE-002' }));
  assert.notEqual(digest, sourceFactDigest({ ...input, source_ref: 'neat://other-snapshot' }));
  assert.notEqual(digest, sourceFactDigest({ ...input, captured_at: NOW }));
});

test('package barrel exposes the read-through factory and existing lifecycle type remains usable', async () => {
  const api = await import('../../src/experimental.ts');
  assert.equal(api.createReadThroughKnowledgeSource, createReadThroughKnowledgeSource);
  assert.equal(api.sourceFactDigest, sourceFactDigest);
  const options: import('../../src/experimental.ts').AssetLifecycleOptions = {
    project_id: 'a'.repeat(64),
    verifier: () => ({ reviewer_id: 'synthetic', authorization_id: 'test', scopes: ['candidate'] }),
  };
  const ledger = await api.createAssetLifecycleLedger(options);
  assert.equal(ledger.file_backed, false);
});

// ---------------------------------------------------------------------------
// M39-02: generic read-only ingest adapters (sqlite://, docs://, http://)
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import * as http from 'node:http';
import { canonicalJson } from '../../src/core/canonical.ts';

test('M39-02 isAllowedSourceRef keeps neat:// and fixture:// compatible and admits the new schemes', () => {
  for (const prefix of ['neat://', 'fixture://', 'sqlite://', 'docs://', 'http://', 'https://']) {
    assert.equal(isAllowedSourceRef(`${prefix}example`), true, prefix);
  }
  for (const ref of ['file:///etc/passwd', 'gcs://bucket/key', 'ftp://host/file', '']) {
    assert.equal(isAllowedSourceRef(ref), false, ref);
  }
});

test('M39-02 existing neat:// and fixture:// records still validate unchanged', () => {
  for (const record of knowledgeSourceExamples()) {
    assert.equal(record.source_ref.startsWith('fixture://'), true);
    const validated = validateSourceRecord(record);
    assert.equal(validated.sku, record.sku);
  }
  const neat = validateSourceRecord({
    sku: 'SKU-NE-003', source_ref: 'neat://snapshots/catalog',
    source_digest: 'a'.repeat(64),
    captured_at: NOW, valid_from: NOW, valid_to: null, status: 'active',
  });
  assert.equal(neat.source_ref, 'neat://snapshots/catalog');
});

test('M39-02 sliceDigest is deterministic and binds provenance inputs', () => {
  const input = {
    slice_id: 'slice-digest-001', source_ref: 'sqlite://data/catalog.db',
    text: 'sku=SKU-001\nname=Widget', locator: 'sqlite://data/catalog.db#row:1',
  };
  const first = sliceDigest(input);
  assert.equal(first.length, 64);
  assert.match(first, /^[a-f0-9]{64}$/u);
  assert.equal(first, sliceDigest({ ...input, fields: {} }));
  assert.notEqual(first, sliceDigest({ ...input, text: 'changed' }));
  assert.notEqual(first, sliceDigest({ ...input, locator: 'sqlite://data/catalog.db#row:2' }));
  assert.notEqual(first, sliceDigest({ ...input, source_ref: 'docs://data/catalog.db' }));
  const withFields = sliceDigest({ ...input, fields: { sku: 'SKU-001' } });
  assert.notEqual(withFields, first);
});

test('M39-02 validateKnowledgeSlice rejects unknown schemes and locator/source_ref mismatch', () => {
  const base = knowledgeSliceExamples()[0]!;
  assert.throws(() => validateKnowledgeSlice({ ...base, source_ref: 'file:///etc/passwd' }), toErrorCode('SOURCE_INVALID'));
  assert.throws(() => validateKnowledgeSlice({ ...base, locator: 'other://elsewhere#chunk-1' }), toErrorCode('SOURCE_INVALID'));
  assert.throws(() => validateKnowledgeSlice({ ...base, text: '' }), toErrorCode('SOURCE_INVALID'));
  assert.equal(validateKnowledgeSlice(base).status, 'active');
});

test('M39-02 slice source lookup returns exact evidence and fails closed on unknown/conflict/stale/expired', () => {
  const now = '2026-06-01T00:00:00.000Z';
  const slices = knowledgeSliceExamples();
  const source = createKnowledgeSliceSource(slices);
  assert.equal(source.isAvailable(), true);

  const hit = source.lookup('slice-fixture-001', now);
  assert.equal(hit.slice_id, 'slice-fixture-001');
  assert.equal(hit.evidence.source_ref, 'fixture://synthetic/slices');
  assert.equal(hit.evidence.asset_id, 'knowledge.slice.slice-fixture-001');
  assert.equal(hit.evidence.asset_version, '1.0.0');
  assert.equal(hit.evidence.freshness, 'snapshot-only');
  assert.equal(hit.evidence.source_digest, sliceDigest({
    slice_id: 'slice-fixture-001', source_ref: 'fixture://synthetic/slices',
    text: 'synthetic slice text', locator: 'fixture://synthetic/slices#slice-1',
  }));

  assert.throws(() => source.lookup('slice-missing', now), toErrorCode('SOURCE_UNKNOWN'));
  assert.throws(() => source.lookup('slice-fixture-001', 'not-a-date'), toErrorCode('SOURCE_INVALID'));

  const conflictSource = createKnowledgeSliceSource([
    { ...slices[0]!, slice_id: 'slice-conflict' },
    { ...slices[0]!, slice_id: 'slice-conflict', source_digest: sliceDigest({
      slice_id: 'slice-conflict', source_ref: 'fixture://synthetic/slices',
      text: 'synthetic slice text', locator: 'fixture://synthetic/slices#slice-1',
    }) },
  ]);
  assert.throws(() => conflictSource.lookup('slice-conflict', now), toErrorCode('SOURCE_CONFLICT'));

  const staleSource = createKnowledgeSliceSource([{ ...slices[0]!, slice_id: 'slice-stale', valid_from: '2027-01-01T00:00:00.000Z' }]);
  assert.throws(() => staleSource.lookup('slice-stale', now), toErrorCode('SOURCE_STALE'));

  const expiredSource = createKnowledgeSliceSource([{ ...slices[0]!, slice_id: 'slice-expired', valid_to: '2026-01-01T00:00:00.000Z' }]);
  assert.throws(() => expiredSource.lookup('slice-expired', now), toErrorCode('SOURCE_EXPIRED'));
});

test('M39-02 slice source honours revoked status and unavailable state', () => {
  const now = '2026-06-01T00:00:00.000Z';
  const base = knowledgeSliceExamples()[0]!;
  const revokedOnly = createKnowledgeSliceSource([{ ...base, slice_id: 'slice-revoked', status: 'revoked' }]);
  assert.throws(() => revokedOnly.lookup('slice-revoked', now), toErrorCode('SOURCE_MISSING'));

  const mixed = createKnowledgeSliceSource([
    { ...base, slice_id: 'slice-mixed', status: 'revoked' },
    { ...base, slice_id: 'slice-mixed', status: 'active' },
  ]);
  const hit = mixed.lookup('slice-mixed', now);
  assert.equal(hit.evidence.status, 'active');

  const unavailable = createKnowledgeSliceSource([base]);
  unavailable.setUnavailable();
  assert.equal(unavailable.isAvailable(), false);
  assert.throws(() => unavailable.lookup('slice-fixture-001'), toErrorCode('SOURCE_UNAVAILABLE'));
});

test('M39-02 sqlite ingest preserves absolute source paths while reading a parameterized query', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ano-m39-sqlite-'));
  const dbPath = join(dir, 'catalog.db');
  const sqlite = await import('node:sqlite');
  const writer = new sqlite.DatabaseSync(dbPath);
  writer.exec('CREATE TABLE products (sku TEXT, name TEXT)');
  writer.exec("INSERT INTO products VALUES ('SKU-001', 'Widget'), ('SKU-002', 'Gadget')");
  writer.close();

  try {
    const report = await ingestSqliteSource({
      source: `sqlite://${dbPath.replaceAll('\\', '/')}`,
      roots: [dir],
      query: 'SELECT sku, name FROM products WHERE sku > ?',
      params: ['SKU-000'],
    });
    assert.equal(report.schema, 'ano.knowledge-ingest/1');
    assert.equal(report.source_kind, 'sqlite');
    assert.equal(report.status, 'ok');
    assert.equal(report.slice_count, report.slices.length);
    assert.equal(report.slice_count, 2);
    assert.equal(new Set(report.slices.map(slice => slice.slice_id)).size, 2);
    for (const slice of report.slices) {
      assert.equal(slice.source_ref, report.source_ref);
      assert.match(slice.locator, /^sqlite:\/\/.*#row:\d+#chunk-\d+$/u);
      assert.equal(slice.source_digest, sliceDigest({
        slice_id: slice.slice_id, source_ref: slice.source_ref,
        text: slice.text, locator: slice.locator,
      }));
      assert.equal(slice.status, 'active');
    }
    assert.ok(report.slices[0]!.text.includes('sku=SKU-001'));
    assert.ok(report.slices.some(slice => slice.text.includes('name=Gadget')));

    const recomputed = createHash('sha256').update(canonicalJson({
      source_ref: report.source_ref, source_kind: 'sqlite',
      captured_at: report.captured_at, slice_digests: report.slice_digests,
    })).digest('hex');
    assert.equal(recomputed, report.source_digest);
    assert.equal(report.error, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M39-02 sqlite ingest keeps stable unique ids above 1000 rows and fails closed on row overflow', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ano-m39-sqlite-many-'));
  const dbPath = join(dir, 'catalog.db');
  const sqlite = await import('node:sqlite');
  const writer = new sqlite.DatabaseSync(dbPath);
  writer.exec('CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT)');
  const insert = writer.prepare('INSERT INTO products (id, name) VALUES (?, ?)');
  // One transaction: an implicit commit per row cost 105 s on hosted Windows.
  writer.exec('BEGIN');
  for (let id = 1; id <= 1001; id += 1) insert.run(id, `product-${id}`);
  writer.exec('COMMIT');
  writer.close();

  try {
    const report = await ingestSqliteSource({
      source: `sqlite://${dbPath}`,
      roots: [dir],
      query: 'SELECT id, name FROM products ORDER BY id',
      maxRows: 1500,
    });
    assert.equal(report.status, 'ok');
    assert.equal(report.slice_count, 1001);
    assert.equal(new Set(report.slices.map(slice => slice.slice_id)).size, 1001);
    assert.equal(report.slices[1000]!.locator, `${report.source_ref}#row:1001#chunk-1`);

    const overflow = await ingestSqliteSource({
      source: `sqlite://${dbPath}`,
      roots: [dir],
      query: 'SELECT id, name FROM products ORDER BY id',
      maxRows: 1000,
    });
    assert.equal(overflow.status, 'failed');
    assert.equal(overflow.slice_count, 0);
    assert.match(overflow.error ?? '', /row count exceeds the 1000 row limit/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M39-02 sqlite ingest rejects non-SELECT statements and reports failures without leaking payloads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ano-m39-sqlite-bad-'));
  const dbPath = join(dir, 'catalog.db');
  const sqlite = await import('node:sqlite');
  const writer = new sqlite.DatabaseSync(dbPath);
  writer.exec('CREATE TABLE t (a TEXT)');
  writer.exec("INSERT INTO t VALUES ('x')");
  writer.close();

  try {
    // Non-SELECT statements are refused before the database is ever opened.
    await assert.rejects(
      () => ingestSqliteSource({ source: `sqlite://${dbPath}`, roots: [dir], query: 'DELETE FROM t' }),
      toErrorCode('INGEST_INVALID'),
    );
    await assert.rejects(
      () => ingestSqliteSource({ source: `sqlite://${join(dir, 'absent.db')}`, roots: [dir], query: 'SELECT a FROM t' }),
      toErrorCode('INGEST_UNAVAILABLE'),
    );
    // Read failures after a successful open degrade to a redacted failed report.
    const badQuery = await ingestSqliteSource({
      source: `sqlite://${dbPath}`, roots: [dir],
      query: 'SELECT missing_column FROM t',
    });
    assert.equal(badQuery.status, 'failed');
    assert.equal(badQuery.slice_count, 0);
    assert.match(badQuery.error ?? '', /read failed/u);
    assert.ok(!badQuery.error!.includes('x'), 'failure text must not leak row payloads');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M39-02 sqlite ingest accepts an absolute source below a linked ancestor but refuses a linked file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ano-m39-sqlite-ancestor-'));
  const real = join(dir, 'real');
  const linked = join(dir, 'linked');
  const nested = join(real, 'nested');
  mkdirSync(nested, { recursive: true });
  // A junction needs no privilege on Windows and is a plain symlink elsewhere,
  // so every platform exercises the macOS /var -> /private/var layout.
  symlinkSync(real, linked, 'junction');
  const dbPath = join(nested, 'catalog.db');
  const sqlite = await import('node:sqlite');
  const writer = new sqlite.DatabaseSync(dbPath);
  writer.exec('CREATE TABLE t (a TEXT)');
  writer.exec("INSERT INTO t VALUES ('x')");
  writer.close();

  try {
    const source = `sqlite://${join(linked, 'nested', 'catalog.db')}`;
    const report = await ingestSqliteSource({ source, roots: [dir], query: 'SELECT a FROM t' });
    assert.equal(report.status, 'ok');
    assert.equal(report.slice_count, 1);
    assert.equal(report.source_ref, source, 'the report keeps the configured path, not the resolved one');

    await assert.rejects(
      () => ingestSqliteSource({ source: `sqlite://${join(linked, 'absent', 'catalog.db')}`, roots: [dir], query: 'SELECT a FROM t' }),
      toErrorCode('INGEST_UNAVAILABLE'),
    );

    const inside = join(nested, 'link-inside.db');
    const outside = join(dir, 'link-outside.db');
    try {
      symlinkSync(dbPath, inside, 'file');
      symlinkSync(dbPath, outside, 'file');
    } catch (error) {
      // File symlinks need a privilege on Windows; POSIX lanes always run this.
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return;
      throw error;
    }
    for (const link of [inside, outside]) {
      await assert.rejects(
        () => ingestSqliteSource({ source: `sqlite://${link}`, roots: [dir], query: 'SELECT a FROM t' }),
        toErrorCode('INGEST_BLOCKED'),
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M39-02 docs ingest reads text documents inside the configured root', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ano-m39-docs-'));
  try {
    writeFileSync(join(dir, 'notes.md'), '# Title\n\nWidget pricing notes\n');
    const report = ingestDocsSource({ source: 'docs://notes.md', roots: [dir] });
    assert.equal(report.status, 'ok');
    assert.equal(report.source_kind, 'docs');
    assert.ok(report.slice_count >= 1);
    assert.ok(report.slices[0]!.text.includes('Widget pricing notes'));
    assert.ok(report.slices.every(slice => slice.locator.startsWith('docs://notes.md')));

    const small = ingestDocsSource({ source: 'docs://notes.md', roots: [dir], maxChars: 256 });
    assert.ok(small.slice_count <= report.slice_count);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M39-02 docs ingest blocks root escapes and binary content, and honestly refuses PDF/Office', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ano-m39-docs-sec-'));
  try {
    writeFileSync(join(dir, 'outside.md'), 'outside root');
    assert.throws(() => ingestDocsSource({ source: 'docs://../../outside.md', roots: [dir] }), toErrorCode('INGEST_BLOCKED'));

    // A non-whitelisted extension degrades to an honest failed report.
    writeFileSync(join(dir, 'data.bin'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]));
    const bin = ingestDocsSource({ source: 'docs://data.bin', roots: [dir] });
    assert.equal(bin.status, 'failed');
    assert.match(bin.error ?? '', /unsupported document type/u);

    // Binary content inside a whitelisted text extension is refused.
    writeFileSync(join(dir, 'notes.txt'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]));
    assert.throws(() => ingestDocsSource({ source: 'docs://notes.txt', roots: [dir] }), toErrorCode('INGEST_UNSUPPORTED'));

    writeFileSync(join(dir, 'manual.pdf'), '%PDF-1.4 fake');
    const pdf = ingestDocsSource({ source: 'docs://manual.pdf', roots: [dir] });
    assert.equal(pdf.status, 'failed');
    assert.match(pdf.error ?? '', /PDF and Office extraction is not implemented/u);
    assert.equal(pdf.slice_count, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M39-02 docs ingest rejects symlinked files and parent directories inside the root', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ano-m39-docs-sym-'));
  const outside = mkdtempSync(join(tmpdir(), 'ano-m39-docs-outside-'));
  try {
    writeFileSync(join(dir, 'real.md'), 'real notes');
    writeFileSync(join(outside, 'outside.md'), 'outside notes');
    symlinkSync(join(dir, 'real.md'), join(dir, 'link.md'));
    symlinkSync(outside, join(dir, 'linked-dir'), 'junction');
    assert.throws(() => ingestDocsSource({ source: 'docs://link.md', roots: [dir] }), toErrorCode('INGEST_BLOCKED'));
    assert.throws(() => ingestDocsSource({ source: 'docs://linked-dir/outside.md', roots: [dir] }), toErrorCode('INGEST_BLOCKED'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('M39-02 http ingest allows loopback, blocks public hosts by default and rejects credentials', async () => {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('loopback catalog facts');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const ok = await ingestHttpSource({ source: `http://127.0.0.1:${port}/facts` });
    assert.equal(ok.status, 'ok');
    assert.equal(ok.source_kind, 'http');
    assert.ok(ok.slices[0]!.text.includes('loopback catalog facts'));
    assert.ok(ok.slices.every(slice => slice.locator.startsWith(ok.source_ref)));

    assert.rejects(() => ingestHttpSource({ source: 'http://example.com/facts' }), toErrorCode('INGEST_BLOCKED'));

    assert.rejects(
      () => ingestHttpSource({ source: `http://user:pass@127.0.0.1:${port}/facts` }),
      toErrorCode('INGEST_BLOCKED'),
    );

    assert.rejects(
      () => ingestHttpSource({
        source: `http://127.0.0.1:${port}/facts`, headers: { authorization: 'Bearer secret' },
      }),
      toErrorCode('INGEST_BLOCKED'),
    );
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('M39-02 http ingest re-validates every redirect hop against the network policy', async () => {
  const server = http.createServer((request, response) => {
    if (request.url === '/start') {
      response.writeHead(302, { location: '/end' });
      response.end();
    } else {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('redirected facts');
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const hops = await ingestHttpSource({ source: `http://127.0.0.1:${port}/start` });
    assert.equal(hops.status, 'ok');
    assert.ok(hops.slices[0]!.text.includes('redirected facts'));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('M39-02 http ingest drops caller headers on cross-origin redirects', async () => {
  const receivedHeaders: Array<string | string[] | undefined> = [];
  const destination = http.createServer((request, response) => {
    receivedHeaders.push(request.headers['x-private-marker']);
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('redirected facts');
  });
  await new Promise<void>(resolve => destination.listen(0, '127.0.0.1', resolve));
  const destinationPort = (destination.address() as { port: number }).port;
  const source = http.createServer((request, response) => {
    receivedHeaders.push(request.headers['x-private-marker']);
    response.writeHead(302, { location: `http://127.0.0.1:${destinationPort}/facts` });
    response.end();
  });
  await new Promise<void>(resolve => source.listen(0, '127.0.0.1', resolve));
  const sourcePort = (source.address() as { port: number }).port;
  try {
    const result = await ingestHttpSource({
      source: `http://127.0.0.1:${sourcePort}/start`,
      allowPublicNetwork: true,
      headers: { 'x-private-marker': 'private-value' },
    });
    assert.equal(result.status, 'ok');
    assert.deepEqual(receivedHeaders, ['private-value', undefined]);
  } finally {
    await Promise.all([
      new Promise<void>(resolve => source.close(() => resolve())),
      new Promise<void>(resolve => destination.close(() => resolve())),
    ]);
  }
});

test('M39-02 http ingest stops reading a chunked body once maxBytes is exceeded', async () => {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.write('x'.repeat(1024));
    response.end('y'.repeat(1024));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const result = await ingestHttpSource({ source: `http://127.0.0.1:${port}/large`, maxBytes: 1024 });
    assert.equal(result.status, 'failed');
    assert.match(result.error ?? '', /exceeds the 1024 byte read limit/u);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('M39-02 ingestKnowledgeSource dispatches on kind and rejects unknown kinds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ano-m39-dispatch-'));
  try {
    writeFileSync(join(dir, 'readme.txt'), 'dispatch facts');
    const docs = await ingestKnowledgeSource('docs', { source: 'docs://readme.txt', roots: [dir] });
    assert.equal(docs.status, 'ok');
    assert.equal(docs.source_kind, 'docs');
    await assert.rejects(() => ingestKnowledgeSource('gcs', {}), toErrorCode('INGEST_INVALID'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M39-02 KnowledgeIngestError carries its fail-closed code', () => {
  const error = new KnowledgeIngestError('INGEST_BLOCKED', 'blocked');
  assert.equal(error.code, 'INGEST_BLOCKED');
  assert.equal(error.message, '[INGEST_BLOCKED] blocked');
  assert.equal(error.name, 'KnowledgeIngestError');
});
