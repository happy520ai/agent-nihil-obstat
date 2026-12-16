import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createKnowledgeSource,
  createReadThroughKnowledgeSource,
  KnowledgeSourceError,
  knowledgeSourceExamples,
  sourceFactDigest,
  sourceRecordDigest,
  validateSourceRecord,
  type KnowledgeSourceReadPort,
  type SourceFactPayload,
  type SourceReadResult,
  type SourceRecord,
} from '../../src/capabilities/knowledge-source.ts';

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
  const api = await import('../../src/index.ts');
  assert.equal(api.createReadThroughKnowledgeSource, createReadThroughKnowledgeSource);
  assert.equal(api.sourceFactDigest, sourceFactDigest);
  const options: import('../../src/index.ts').AssetLifecycleOptions = {
    project_id: 'a'.repeat(64),
    verifier: () => ({ reviewer_id: 'synthetic', authorization_id: 'test', scopes: ['candidate'] }),
  };
  const ledger = await api.createAssetLifecycleLedger(options);
  assert.equal(ledger.file_backed, false);
});
