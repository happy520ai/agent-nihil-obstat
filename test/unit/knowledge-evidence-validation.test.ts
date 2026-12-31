import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import {
  KNOWLEDGE_INDEX_BOUNDS,
  KnowledgeIndex,
  KnowledgeIndexError,
  type KnowledgeIndexSliceInput,
  type KnowledgeSourceInput,
} from '../../src/memory/knowledge-index.ts';
import {
  ingestDocsSource,
  ingestHttpSource,
  ingestSqliteSource,
  scalarCell,
  KnowledgeIngestError,
} from '../../src/capabilities/knowledge-ingest.ts';
import {
  EvidenceJudgeError,
  judgeEvidence,
  type EvidenceJudgeEvidence,
} from '../../src/memory/evidence-judge.ts';

const NOW = '2026-12-13T00:00:00.000Z';

function expectIndexError(fn: () => void, code: string): void {
  assert.throws(fn, (error: unknown) => error instanceof KnowledgeIndexError && error.code === code);
}

function expectIngestError(fn: () => void, code: string): void {
  assert.throws(fn, (error: unknown) => error instanceof KnowledgeIngestError && error.code === code);
}

function ingestFailure(fn: () => Promise<unknown>, code: string): Promise<void> {
  return assert.rejects(fn, (error: unknown) => error instanceof KnowledgeIngestError && error.code === code);
}

function slice(
  sourceKey: string,
  sliceId: string,
  text: string,
  overrides: Partial<KnowledgeIndexSliceInput> = {},
): KnowledgeIndexSliceInput {
  const sourceRef = overrides.source_ref ?? `fixture://${sourceKey}/snapshot`;
  return {
    slice_id: sliceId,
    source_ref: sourceRef,
    source_digest: overrides.source_digest ?? 'f'.repeat(64),
    text,
    locator: overrides.locator ?? `${sourceRef}#chunk-${sliceId}`,
    captured_at: overrides.captured_at ?? NOW,
    valid_from: overrides.valid_from ?? NOW,
    valid_to: overrides.valid_to ?? null,
    status: overrides.status ?? 'active',
    fields: overrides.fields ?? null,
  };
}

function source(
  sourceKey: string,
  slices: readonly KnowledgeIndexSliceInput[],
  overrides: Partial<KnowledgeSourceInput> = {},
): KnowledgeSourceInput {
  const sourceRef = overrides.source_ref ?? `fixture://${sourceKey}/snapshot`;
  return {
    source_key: sourceKey,
    source_ref: sourceRef,
    source_digest: overrides.source_digest ?? 'a'.repeat(64),
    captured_at: overrides.captured_at ?? NOW,
    slices,
  };
}

test('M42-01 rejects malformed source, slice, field and query inputs', () => {
  const root = mkdtempSync(join(tmpdir(), 'ano-pr33-index-invalid-'));
  const index = KnowledgeIndex.open(root);
  try {
    expectIndexError(() => index.upsertSource({ ...source('alpha', []), source_ref: 123 as unknown as string }), 'INDEX_INVALID');
    expectIndexError(() => index.upsertSource({ ...source('alpha', []), source_ref: '   ' }), 'INDEX_INVALID');
    expectIndexError(() => index.upsertSource({ ...source('alpha', []), captured_at: '2026-01-01' }), 'INDEX_INVALID');
    expectIndexError(() => index.upsertSource({ ...source('alpha', []), captured_at: '2026-13-45T99:99:99Z' }), 'INDEX_INVALID');
    expectIndexError(() => index.upsertSource({ ...source('alpha', []), source_digest: 'z'.repeat(64) }), 'INDEX_INVALID');
    expectIndexError(() => index.upsertSource({ ...source('alpha', []), source_key: 'bad key!' }), 'INDEX_INVALID');

    expectIndexError(() => index.upsertSource(source('alpha', [slice('alpha', 'bad id!', 'text')])), 'INDEX_INVALID');
    expectIndexError(() => index.upsertSource(source('alpha', [slice('alpha', 's1', '')])), 'INDEX_INVALID');
    expectIndexError(() => index.upsertSource(source('alpha', [{ ...slice('alpha', 's1', 'text'), source_ref: 'other://x' }])), 'INDEX_INVALID');
    expectIndexError(() => index.upsertSource(source('alpha', [slice('alpha', 's1', 'text', { locator: 'bad-locator' })])), 'INDEX_INVALID');
    expectIndexError(() => index.upsertSource(source('alpha', [slice('alpha', 's1', 'text', { status: 'bogus' as never })])), 'INDEX_INVALID');
    expectIndexError(() => index.upsertSource(source('alpha', [slice('alpha', 's1', 'text', { valid_from: 'not-a-timestamp' })])), 'INDEX_INVALID');
    expectIndexError(() => index.upsertSource(source('alpha', [slice('alpha', 's1', 'text', { valid_to: '2026-12-13T00:00:00.000Z' })])), 'INDEX_INVALID');

    const tooManyFields = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, 'v']));
    expectIndexError(() => index.upsertSource(source('alpha', [slice('alpha', 's1', 'text', { fields: tooManyFields })])), 'INDEX_INVALID');
    expectIndexError(() => index.upsertSource(source('alpha', [slice('alpha', 's1', 'text', { fields: { '  ': 'v' } })])), 'INDEX_INVALID');
    expectIndexError(() => index.upsertSource(source('alpha', [slice('alpha', 's1', 'text', { fields: { ['k'.repeat(129)]: 'v' } })])), 'INDEX_INVALID');
    expectIndexError(() => index.upsertSource(source('alpha', [slice('alpha', 's1', 'text', { fields: { k: 5 } as unknown as Record<string, string> })])), 'INDEX_INVALID');

    const noSlices = {
      source_key: 'empty-source',
      source_ref: 'fixture://empty-source/snapshot',
      source_digest: 'a'.repeat(64),
      captured_at: NOW,
      slices: undefined,
    } as unknown as KnowledgeSourceInput;
    const emptyReport = index.upsertSource(noSlices);
    assert.equal(emptyReport.inserted, 0);
    assert.equal(emptyReport.slice_count, 0);

    expectIndexError(() => index.search('   '), 'INDEX_INVALID');
    expectIndexError(() => index.search('x'.repeat(KNOWLEDGE_INDEX_BOUNDS.MAX_QUERY_CHARS + 1)), 'INDEX_INVALID');
    expectIndexError(() => index.search(42 as unknown as string), 'INDEX_INVALID');
    expectIndexError(() => index.count(''), 'INDEX_INVALID');
    expectIndexError(() => index.count('x'.repeat(KNOWLEDGE_INDEX_BOUNDS.MAX_QUERY_CHARS + 1)), 'INDEX_INVALID');
    expectIndexError(() => index.count(42 as unknown as string), 'INDEX_INVALID');
    expectIndexError(() => index.searchMetadata('   '), 'INDEX_INVALID');
    expectIndexError(() => index.searchMetadata('x'.repeat(KNOWLEDGE_INDEX_BOUNDS.MAX_QUERY_CHARS + 1)), 'INDEX_INVALID');
    expectIndexError(() => index.searchMetadata(42 as unknown as string), 'INDEX_INVALID');
    assert.deepEqual(index.searchMetadata('!!!'), { matched_total: 0, matched: [], hits: [] });
    assert.deepEqual(index.search('!!!'), []);
    expectIndexError(() => index.search('x', { facets: { bogus: 'v' } as never }), 'INDEX_INVALID');
    expectIndexError(() => index.search('x', { facets: { category: '   ' } }), 'INDEX_INVALID');
    assert.ok(index.search('x', { limit: 0 }).length <= 1);
  } finally {
    index.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('M42-01 metadata projections, integrity verification and idempotent close', () => {
  const root = mkdtempSync(join(tmpdir(), 'ano-pr33-index-metadata-'));
  const index = KnowledgeIndex.open(root);
  try {
    index.upsertSource(source('biz', [
      slice('biz', 's1', 'title=Widget\ncategory=shipping\nplatform=web\nregion=north\nsku_model=SKU-1\nrelated_ids=a,b', {
        fields: { title: 'Widget', category: 'shipping', platform: 'web', region: 'north', sku_model: 'SKU-1', related_ids: 'a, b' },
      }),
    ]));
    assert.equal(index.listMetadata()[0]?.slice_id, 's1');
    assert.equal(index.searchMetadata('Widget').matched_total, 1);
    assert.equal(index.countFacets(), 1);
    assert.equal(index.getSlice('biz', 'missing'), null);
    assert.equal(index.removeSource('missing-source').removed, false);
    assert.deepEqual(index.verifyIntegrity(), { ok: true, detail: 'ok' });
    index.close();
    index.close();
    expectIndexError(() => index.search('Widget'), 'INDEX_CLOSED');
  } finally {
    try { index.close(); } catch { /* already closed */ }
    rmSync(root, { recursive: true, force: true });
  }
});

test('M39-02 ingest rejects invalid roots, paths, encodings and empty content', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ano-pr33-ingest-'));
  const okFile = join(dir, 'ok.txt');
  writeFileSync(okFile, 'ok text');
  const rootLink = join(dir, 'root-link');
  symlinkSync(dir, rootLink, 'junction');
  mkdirSync(join(dir, 'folder.md'));
  writeFileSync(join(dir, 'invalid-utf8.txt'), Buffer.from([0xff, 0xfe, 0xfd]));
  writeFileSync(join(dir, 'empty.md'), '   ');
  writeFileSync(join(dir, 'long.md'), 'a'.repeat(500));
  try {
    expectIngestError(() => ingestDocsSource({ source: 'other://x', roots: [dir] }), 'INGEST_INVALID');
    expectIngestError(() => ingestDocsSource({ source: 'docs://ok.txt', roots: [] }), 'INGEST_INVALID');
    expectIngestError(() => ingestDocsSource({ source: 'docs://ok.txt', roots: ['relative-root'] }), 'INGEST_INVALID');
    expectIngestError(() => ingestDocsSource({ source: 'docs://ok.txt', roots: [join(dir, 'missing-root')] }), 'INGEST_UNAVAILABLE');
    expectIngestError(() => ingestDocsSource({ source: 'docs://ok.txt', roots: [okFile] }), 'INGEST_INVALID');
    expectIngestError(() => ingestDocsSource({ source: 'docs://ok.txt', roots: [rootLink] }), 'INGEST_BLOCKED');
    expectIngestError(() => ingestDocsSource({ source: 'docs://', roots: [dir] }), 'INGEST_INVALID');
    expectIngestError(() => ingestDocsSource({ source: 'docs://ok\0.txt', roots: [dir] }), 'INGEST_INVALID');
    expectIngestError(() => ingestDocsSource({ source: 'docs://absent.txt', roots: [dir] }), 'INGEST_UNAVAILABLE');
    expectIngestError(() => ingestDocsSource({ source: 'docs://folder.md', roots: [dir] }), 'INGEST_INVALID');
    expectIngestError(() => ingestDocsSource({ source: 'docs://invalid-utf8.txt', roots: [dir] }), 'INGEST_UNSUPPORTED');

    const empty = ingestDocsSource({ source: 'docs://empty.md', roots: [dir] });
    assert.equal(empty.status, 'skipped');
    assert.equal(empty.slice_count, 0);
    const overlapped = ingestDocsSource({ source: 'docs://long.md', roots: [dir], maxChars: 256, overlap: 50 });
    assert.ok(overlapped.slice_count >= 1);

    assert.equal(scalarCell(null), '');
    assert.equal(scalarCell(undefined), '');
    assert.equal(scalarCell('x'), 'x');
    assert.equal(scalarCell(12), '12');
    assert.equal(scalarCell(false), 'false');
    assert.equal(scalarCell(12n), '12');
    expectIngestError(() => scalarCell({}), 'INGEST_INVALID');

    const dbFile = join(dir, 'catalog.db');
    const sqlite = await import('node:sqlite');
    const writer = new sqlite.DatabaseSync(dbFile);
    writer.exec('CREATE TABLE t (a TEXT, b TEXT)');
    writer.exec("INSERT INTO t VALUES ('x', 'y'), ('', NULL)");
    writer.close();

    await ingestFailure(() => ingestSqliteSource({ source: 'other://x', roots: [dir], query: 'SELECT a FROM t' }), 'INGEST_INVALID');
    await ingestFailure(() => ingestSqliteSource({ source: 'sqlite://', roots: [dir], query: 'SELECT a FROM t' }), 'INGEST_INVALID');
    await ingestFailure(() => ingestSqliteSource({ source: `sqlite://${dbFile}`, roots: [], query: 'SELECT a FROM t' }), 'INGEST_INVALID');
    await ingestFailure(() => ingestSqliteSource({ source: `sqlite://${dbFile}\0`, roots: [dir], query: 'SELECT a FROM t' }), 'INGEST_INVALID');

    const relative = await ingestSqliteSource({
      source: 'sqlite://catalog.db', roots: [dir], query: 'SELECT a, b FROM t', columns: ['a'], maxChars: 256, overlap: 10,
    });
    assert.equal(relative.status, 'ok');
    const skipped = await ingestSqliteSource({
      source: 'sqlite://catalog.db', roots: [dir], query: 'SELECT a, b FROM t', columns: ['nonexistent'],
    });
    assert.equal(skipped.status, 'skipped');
    const drivePath = `sqlite:///${dbFile.split('\\').join('/')}`;
    const drive = await ingestSqliteSource({ source: drivePath, roots: [dir], query: 'SELECT a FROM t' });
    assert.equal(drive.status, 'ok');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M39-02 http ingest handles invalid targets, blocked headers and failure reports', async () => {
  const server = createServer((request, response) => {
    if (request.url === '/404') {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('missing');
      return;
    }
    if (request.url === '/empty') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('');
      return;
    }
    if (request.url === '/big') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('x'.repeat(2048));
      return;
    }
    if (request.url === '/redirect-ftp') {
      response.writeHead(302, { location: 'ftp://127.0.0.1/file' });
      response.end();
      return;
    }
    if (request.url === '/loop') {
      response.writeHead(302, { location: '/loop' });
      response.end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('loopback facts');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await ingestFailure(() => ingestHttpSource({ source: 'http://' }), 'INGEST_INVALID');
    await ingestFailure(() => ingestHttpSource({ source: 'ftp://127.0.0.1/x' }), 'INGEST_INVALID');
    await ingestFailure(() => ingestHttpSource({ source: `http://127.0.0.1:${port}/ok`, headers: { '   ': 'v' } }), 'INGEST_BLOCKED');

    const notFound = await ingestHttpSource({ source: `http://127.0.0.1:${port}/404` });
    assert.equal(notFound.status, 'failed');
    assert.match(notFound.error ?? '', /response status 404/u);
    const empty = await ingestHttpSource({ source: `http://127.0.0.1:${port}/empty` });
    assert.equal(empty.status, 'failed');
    assert.match(empty.error ?? '', /response body is empty/u);
    const big = await ingestHttpSource({ source: `http://127.0.0.1:${port}/big`, maxBytes: 1024 });
    assert.equal(big.status, 'failed');
    assert.match(big.error ?? '', /exceeds the 1024 byte read limit/u);
    const protocol = await ingestHttpSource({ source: `http://127.0.0.1:${port}/redirect-ftp` });
    assert.equal(protocol.status, 'failed');
    assert.match(protocol.error ?? '', /redirects must keep the same protocol/u);
    const loop = await ingestHttpSource({ source: `http://127.0.0.1:${port}/loop` });
    assert.equal(loop.status, 'failed');
    assert.match(loop.error ?? '', /response body is empty/u);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function evidence(payload: string, overrides: Partial<EvidenceJudgeEvidence> = {}): EvidenceJudgeEvidence {
  return {
    id: 'ev-001',
    projectScope: 's1',
    file: 'src/a.ts',
    payload,
    digest: digest(payload),
    observedAt: '2026-11-13T00:00:00.000Z',
    ...overrides,
  };
}

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    candidateId: 'cand-001',
    text: 'The ledger append path is fail-closed.',
    scope: 's1',
    evidenceIds: ['ev-001'],
    ...overrides,
  };
}

test('M42-02 evidence judge rejects malformed shapes and validates external provenance', async () => {
  const payload = 'The ledger append path rejects out-of-scope writes.';
  const base = evidence(payload);
  await assert.rejects(() => judgeEvidence(null), EvidenceJudgeError);
  await assert.rejects(() => judgeEvidence({ candidate: 'x', evidence: [base] }), EvidenceJudgeError);
  await assert.rejects(() => judgeEvidence({ candidate: candidate(), evidence: 'x' }), EvidenceJudgeError);

  await assert.rejects(() => judgeEvidence({ candidate: candidate({ source: 'x' }), evidence: [base] }), EvidenceJudgeError);
  await assert.rejects(() => judgeEvidence({ candidate: candidate({ source: { file: 'src/a.ts', extra: true } }), evidence: [base] }), EvidenceJudgeError);
  await assert.rejects(() => judgeEvidence({ candidate: candidate({ source: { file: 'C:\\evil\\a.ts' } }), evidence: [base] }), EvidenceJudgeError);
  await assert.rejects(() => judgeEvidence({ candidate: candidate({ source: { file: 'src/a.ts', symbolId: 123 } }), evidence: [base] }), EvidenceJudgeError);
  await assert.rejects(() => judgeEvidence({ candidate: candidate({ source: { file: 'src/a.ts', symbolId: 'bad symbol' } }), evidence: [base] }), EvidenceJudgeError);

  const withSource = await judgeEvidence({ candidate: candidate({ source: { file: 'src/a.ts', symbolId: 'foo.bar' } }), evidence: [base] }, { now: NOW });
  assert.equal(withSource.outcome, 'necessary');
  const duplicateIds = await judgeEvidence({ candidate: candidate({ evidenceIds: ['ev-001', 'ev-001'] }), evidence: [base] }, { now: NOW });
  assert.equal(duplicateIds.outcome, 'necessary');
  await assert.rejects(() => judgeEvidence({ candidate: candidate({ contradictingEvidenceIds: 'ev-001' }), evidence: [base] }), EvidenceJudgeError);
  await assert.rejects(() => judgeEvidence({ candidate: candidate({ observedAt: 'not-time' }), evidence: [base] }), EvidenceJudgeError);
  await assert.rejects(() => judgeEvidence({ candidate: candidate({ expiresAt: 'not-time' }), evidence: [base] }), EvidenceJudgeError);
  const withExpiry = await judgeEvidence({ candidate: candidate({ expiresAt: '2026-12-31T00:00:00.000Z' }), evidence: [base] }, { now: NOW });
  assert.ok(withExpiry);

  await assert.rejects(() => judgeEvidence({ candidate: candidate(), evidence: [null] }), EvidenceJudgeError);
  await assert.rejects(() => judgeEvidence({ candidate: candidate(), evidence: [{ ...base, file: undefined }] }), EvidenceJudgeError);
  await assert.rejects(() => judgeEvidence({ candidate: candidate(), evidence: [{ ...base, external: {} as never }] }), EvidenceJudgeError);

  const external = {
    kind: 'external-sqlite', database: 'D:/db.sqlite', table: 'knowledge', row: 1, chunk: 1,
    source_ref: 'sqlite://x', source_digest: 'a'.repeat(64), slice_id: 's1',
    locator: 'sqlite://x#row:1#chunk-1', slice_digest: 'b'.repeat(64),
  };
  const externalEvidence = {
    id: 'ev-001', projectScope: 's1', external, payload, digest: digest(payload), observedAt: '2026-11-13T00:00:00.000Z',
  } as EvidenceJudgeEvidence;
  const externalJudgment = await judgeEvidence({ candidate: candidate(), evidence: [externalEvidence] }, { now: NOW });
  assert.equal(externalJudgment.sourceLocator?.external?.source_ref, 'sqlite://x');
  assert.match(externalJudgment.explanation, /external source/u);

  for (const malformed of [
    { ...external, extra: true },
    { ...external, kind: 'other' },
    { ...external, row: 0 },
    { ...external, table: 'bad-table' },
    { ...external, source_digest: 'z'.repeat(64) },
    { ...external, locator: '' },
  ]) {
    await assert.rejects(() => judgeEvidence({ candidate: candidate(), evidence: [{ ...externalEvidence, external: malformed }] }), EvidenceJudgeError);
  }
  await assert.rejects(() => judgeEvidence({ candidate: candidate(), evidence: [{ ...externalEvidence, file: 'src/a.ts' }] }), EvidenceJudgeError);
});
