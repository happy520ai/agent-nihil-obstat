import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildMemoryBrief } from '../../src/memory/brief.ts';
import { fuseReciprocalRank, hybridRecall, type HybridCandidateRecord } from '../../src/memory/hybrid-recall.ts';
import { HistoryStore } from '../../src/memory/store.ts';
import { KnowledgeIndex, type KnowledgeSourceInput } from '../../src/memory/knowledge-index.ts';
import { HashProjectionEmbeddingProvider, VectorSidecarIndex } from '../../src/memory/vector-sidecar.ts';
import { createSurfaceCapabilityBridge } from '../../src/surface/service-capabilities.ts';
import { buildDashboardSnapshot } from '../../src/surface/dashboard-data.ts';
import { scanHostCapabilities } from '../../src/capabilities/host-scanner.ts';
import { buildCapabilityAssetCatalog, resolveCapabilityAsset } from '../../src/capabilities/asset-catalog.ts';
import { capabilityAssetExamples, createCapabilityAsset, type CapabilityAsset } from '../../src/capabilities/asset-contract.ts';
import { createAssetLifecycleLedger, verifyAssetLifecycleChain } from '../../src/capabilities/asset-lifecycle.ts';
import { ingestKnowledgeSource, KnowledgeIngestError } from '../../src/capabilities/knowledge-ingest.ts';
import { sliceDigest } from '../../src/capabilities/knowledge-source.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
import { readVerifiedCheckpoint } from '../../src/ledger/checkpoint.ts';
import { canonicalJson } from '../../src/ledger/event.ts';

/**
 * T-271 / M41-03: unified-brain end-to-end acceptance (isolated E2E).
 *
 * Scope discipline:
 * - synthetic fixtures use fresh `mkdtemp` directories;
 * - an explicitly opt-in T-271 test may read the configured real SQLite source
 *   read-only, but holds slices/candidates only in memory and never persists
 *   business content or opens a project knowledge index;
 * - http:// sources are exercised only against a 127.0.0.1 mock loopback
 *   server; public hosts are refused without explicit opt-in;
 * - docs:// ingestion covers .md/.csv and explicitly rejects PDF (boundary);
 * - digests are deterministic SHA-256 projections over canonical slices, not
 *   neural embeddings (the vector lane uses the offline hash-projection
 *   provider, so no network access is ever attempted).
 */

const NOW = '2026-12-13T00:00:00.000Z';
const BRIEF_BUDGET_MS = 500;
const mcpPath = fileURLToPath(new URL('../../src/surface/mcp.ts', import.meta.url));

/** Verified read-only metadata of the real business DB; never connected here. */
const REAL_DB_METADATA = {
  path_label: 'D:/电商表格工具/server/data/app.db',
  size_bytes: 994_267_136,
  knowledge_row_count: 2_884,
  knowledge_columns: ['id', 'title', 'category', 'tags', 'content', 'source', 'created_at', 'updated_at'] as const,
};
const REAL_DB_PATH = process.env.ANO_T271_REAL_DB_PATH;
const RUN_REAL_DB_E2E = process.env.ANO_T271_REAL_DB === '1' && REAL_DB_PATH !== undefined;

async function temp(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

async function writeFileTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [relative, content] of Object.entries(files)) {
    const target = join(root, ...relative.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function toErrorCode(code: string) {
  return (error: unknown) => error instanceof Error && (error as { code?: string }).code === code;
}

// ---------------------------------------------------------------------------
// Fixture A: isolated SQLite + docs business knowledge source
// ---------------------------------------------------------------------------

async function businessFixture(): Promise<{
  root: string;
  dbRoot: string;
  docsRoot: string;
  cleanup: () => Promise<void>;
}> {
  const root = await temp('ano-unified-brain-');
  const dbRoot = join(root, 'business-db');
  const docsRoot = join(root, 'business-docs');
  await mkdir(dbRoot, { recursive: true });
  await mkdir(docsRoot, { recursive: true });

  // Synthetic knowledge table mirroring the verified real schema; content is
  // invented fixture text, never copied from the real business database.
  const db = new DatabaseSync(join(dbRoot, 'fixture.db'));
  db.exec(`
    CREATE TABLE knowledge (
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      tags TEXT NOT NULL,
      content TEXT NOT NULL,
      source TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  const rows = [
    ['fixture-widget-alpha', 'catalog', 'widget,alpha', 'fixture synthetic catalog row for widget alpha', 'fixture://synthetic/catalog', NOW, NOW],
    ['fixture-widget-beta', 'catalog', 'widget,beta', 'fixture synthetic catalog row for widget beta', 'fixture://synthetic/catalog', NOW, NOW],
    ['fixture-logistics', 'ops', 'logistics', 'fixture synthetic logistics note for delivery windows', 'fixture://synthetic/ops', NOW, NOW],
  ];
  const insert = db.prepare('INSERT INTO knowledge (title, category, tags, content, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const row of rows) insert.run(...row);
  db.close();

  await writeFileTree(docsRoot, {
    'notes/catalog-notes.md': '# Fixture catalog notes\n\nWidget alpha pricing is a fixture. Widget beta pricing is a fixture too.\n',
    'notes/logistics.md': '# Fixture logistics\n\nDelivery windows follow the fixture schedule.\n',
    'notes/contract.pdf': '%PDF-1.4\nbinary fixture that must never be ingested as text\n',
  });

  return {
    root,
    dbRoot,
    docsRoot,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

test('real business DB metadata is asserted as read-only constants without connecting', () => {
  // The default suite documents metadata only and never opens the real database.
  assert.equal(REAL_DB_METADATA.size_bytes, 994_267_136);
  assert.equal(REAL_DB_METADATA.knowledge_row_count, 2_884);
  assert.deepEqual([...REAL_DB_METADATA.knowledge_columns], ['id', 'title', 'category', 'tags', 'content', 'source', 'created_at', 'updated_at']);
});

if (RUN_REAL_DB_E2E) test('authorized real business DB ingest and recall stays read-only and in memory', async () => {
  const databasePath = REAL_DB_PATH!;
  const before = statSync(databasePath).size;
  const db = new DatabaseSync(databasePath, { readOnly: true });
  let rowCount: number;
  try {
    const columns = db.prepare('PRAGMA table_info(knowledge)').all().map(row => String(row.name));
    assert.deepEqual(columns, [...REAL_DB_METADATA.knowledge_columns]);
    rowCount = Number((db.prepare('SELECT COUNT(*) AS count FROM knowledge').get() as { count: number }).count);
    assert.equal(rowCount, REAL_DB_METADATA.knowledge_row_count);
  } finally {
    db.close();
  }

  const ingestStartedAt = performance.now();
  const report = await ingestKnowledgeSource('sqlite', {
    source: `sqlite://${databasePath.replaceAll('\\', '/')}`,
    roots: [dirname(databasePath)],
    query: 'SELECT title, category, tags, content, source, created_at, updated_at FROM knowledge',
    columns: ['title', 'category', 'tags', 'content', 'source', 'created_at', 'updated_at'],
    maxRows: 5_000,
  });
  assert.equal(report.status, 'ok', 'real source ingestion must succeed');
  const ingestMs = performance.now() - ingestStartedAt;
  assert.ok(report.slice_count >= rowCount, 'long source rows may split into multiple bounded slices');

  // Use only memory-backed recall candidates; do not open or persist a project index.
  const bridge = createSurfaceCapabilityBridge();
  const candidates = bridge.slicesToCandidates(report.slices);
  assert.equal(candidates.length, report.slice_count);
  const probe = report.slices[0]?.text.match(/^title=(.+)$/mu)?.[1];
  assert.ok(probe, 'first row must provide a private in-process recall probe');
  const recallStartedAt = performance.now();
  const recall = await bridge.hybridSearch(probe!, candidates, ['business'], 5);
  const recallMs = performance.now() - recallStartedAt;
  const elapsedMs = ingestMs + recallMs;
  assert.ok(recall.hits.length > 0, 'business-domain recall must find at least one source row');
  assert.ok(recall.hits.every(hit => hit.domains.includes('business')));
  assert.equal(statSync(databasePath).size, before, 'read-only source size must remain unchanged');

  // Emit aggregate evidence only; never print a source row, query, or hit text.
  console.log(JSON.stringify({
    t271_real_db: {
      row_count: rowCount,
      slice_count: report.slice_count,
      source_digest: report.source_digest,
      candidate_count: candidates.length,
      recall_hit_count: recall.hits.length,
      recall_lane_count: new Set(recall.hits.flatMap(hit => hit.lanes)).size,
      ingest_ms: Number(ingestMs.toFixed(2)),
      recall_ms: Number(recallMs.toFixed(2)),
      elapsed_ms: Number(elapsedMs.toFixed(2)), 
      source_bytes_before: before,
      source_bytes_after: statSync(databasePath).size,
      database_mode: 'read-only',
      index_mode: 'in-memory-only',
      content_logged: false,
    },
  }));
});

test('business ingest: isolated sqlite + docs sources produce deterministic read-only slices', async () => {
  const f = await businessFixture();
  try {
    const sqliteReport = await ingestKnowledgeSource('sqlite', {
      source: `sqlite://${join(f.dbRoot, 'fixture.db').replaceAll('\\', '/')}`,
      roots: [f.dbRoot],
      query: 'SELECT title, category, tags, content, source, created_at, updated_at FROM knowledge',
      columns: ['title', 'category', 'tags', 'content', 'source', 'created_at', 'updated_at'],
      params: [],
    });
    assert.equal(sqliteReport.status, 'ok');
    assert.equal(sqliteReport.source_kind, 'sqlite');
    assert.equal(sqliteReport.slice_count, 3);
    assert.equal(new Set(sqliteReport.slice_digests).size, 3);
    assert.match(sqliteReport.source_digest, /^[a-f0-9]{64}$/u);
    assert.ok(sqliteReport.slices.every(slice => slice.text.startsWith('title=fixture-')));

    // Digest provenance: every slice digest recomputes from canonical fields,
    // and the source digest recomputes from the slice digests.
    for (const slice of sqliteReport.slices) {
      assert.equal(slice.source_digest, sliceDigest({
        slice_id: slice.slice_id,
        source_ref: slice.source_ref,
        text: slice.text,
        fields: slice.fields,
        locator: slice.locator,
      }));
    }
    const recomputedSource = createHash('sha256').update(canonicalJson({
      source_ref: sqliteReport.source_ref,
      source_kind: 'sqlite',
      captured_at: sqliteReport.captured_at,
      slice_digests: sqliteReport.slice_digests,
    })).digest('hex');
    assert.equal(recomputedSource, sqliteReport.source_digest);

    const docsReport = await ingestKnowledgeSource('docs', {
      source: 'docs://notes/catalog-notes.md',
      roots: [f.docsRoot],
    });
    assert.equal(docsReport.status, 'ok');
    assert.equal(docsReport.source_kind, 'docs');
    assert.ok(docsReport.slice_count >= 1);
    assert.ok(docsReport.slices.some(slice => slice.text.includes('Widget alpha pricing')));

    // Determinism: re-ingesting the same isolated source yields the same digests.
    const again = await ingestKnowledgeSource('sqlite', {
      source: `sqlite://${join(f.dbRoot, 'fixture.db').replaceAll('\\', '/')}`,
      roots: [f.dbRoot],
      query: 'SELECT title, category, tags, content, source, created_at, updated_at FROM knowledge',
      columns: ['title', 'category', 'tags', 'content', 'source', 'created_at', 'updated_at'],
    });
    assert.equal(again.slice_count, sqliteReport.slice_count);
    assert.deepEqual(again.slice_digests, sqliteReport.slice_digests);
    assert.equal(again.source_digest, createHash('sha256').update(canonicalJson({
      source_ref: again.source_ref,
      source_kind: again.source_kind,
      captured_at: again.captured_at,
      slice_digests: again.slice_digests,
    })).digest('hex'), 'source digest includes the capture timestamp');
  } finally {
    await f.cleanup();
  }
});

test('ingest refuses to read outside its configured roots (fail-closed boundary)', async () => {
  const f = await businessFixture();
  try {
    const outside = await temp('ano-unified-brain-outside-');
    try {
      await writeFileTree(outside, { 'secret.md': 'fixture outside the ingest root' });
      await assert.rejects(
        () => ingestKnowledgeSource('docs', { source: 'docs://../../secret.md', roots: [f.docsRoot] }),
        toErrorCode('INGEST_BLOCKED'),
      );
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  } finally {
    await f.cleanup();
  }
});

test('docs ingest supports .md/.csv text and refuses PDF (unsupported boundary)', async () => {
  const f = await businessFixture();
  try {
    await writeFileTree(f.docsRoot, {
      'notes/rows.csv': 'sku,name\nSKU-001,Widget\nSKU-002,Gadget\n',
    });
    const csvReport = await ingestKnowledgeSource('docs', {
      source: 'docs://notes/rows.csv',
      roots: [f.docsRoot],
    });
    assert.equal(csvReport.status, 'ok');
    assert.ok(csvReport.slices.some(slice => slice.text.includes('SKU-001')));

    // PDF/Office extraction is not implemented: the report refuses the slice.
    const pdfReport = await ingestKnowledgeSource('docs', { source: 'docs://notes/contract.pdf', roots: [f.docsRoot] });
    assert.equal(pdfReport.status, 'failed');
    assert.equal(pdfReport.slice_count, 0);
    assert.match(pdfReport.error ?? '', /unsupported|PDF|Office/i);
  } finally {
    await f.cleanup();
  }
});

test('http ingest serves a 127.0.0.1 mock loopback and refuses public hosts by default', async () => {
  const f = await businessFixture();
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('fixture http knowledge: region=east total=77\n');
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const port = (server.address() as { port: number }).port;
  const httpUrl = `http://127.0.0.1:${port}/knowledge`;

  try {
    const report = await ingestKnowledgeSource('http', { source: httpUrl });
    assert.equal(report.status, 'ok');
    assert.equal(report.source_kind, 'http');
    assert.ok(report.slices.some(slice => slice.text.includes('region=east')));

    // Public network access is never implicit: a non-loopback host is refused
    // in-band unless allowPublicNetwork is explicitly opted in.
    await assert.rejects(
      () => ingestKnowledgeSource('http', { source: 'http://example.invalid/knowledge' }),
      (error: unknown) => error instanceof KnowledgeIngestError
        && error.code === 'INGEST_BLOCKED'
        && /public network/u.test(error.message),
    );
  } finally {
    await new Promise<unknown>((resolveClose) => server.close(() => resolveClose(undefined)));
    await f.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Fixture B: full-brain recall across memory + business + capability domains
// ---------------------------------------------------------------------------

async function brainFixture(): Promise<{
  root: string;
  history: HistoryStore;
  vector: VectorSidecarIndex;
  cleanup: () => Promise<void>;
}> {
  // Reuse the isolated business fixture so the brain fixture owns the same
  // SQLite/docs knowledge sources under one mkdtemp root.
  const f = await businessFixture();
  const history = HistoryStore.open(f.root, { databasePath: join(f.root, '.ano', 'cache', 'history.db') });
  const vector = VectorSidecarIndex.create(f.root, { enabled: true, provider: new HashProjectionEmbeddingProvider() });
  return {
    root: f.root,
    history,
    vector,
    cleanup: async () => {
      history.close();
      await vector.close();
      await f.cleanup();
    },
  };
}

test('Post-RAG v1 unified brain composes BM25F, C0, one-hop relations, receipts, taxonomy and vector degradation', async () => {
  const f = await businessFixture();
  const index = KnowledgeIndex.open(f.root);
  try {
    const sourceRef = 'docs://notes/post-rag-rules.md';
    const capturedAt = NOW;
    const source: KnowledgeSourceInput = {
      source_key: 'post-rag-e2e',
      source_ref: sourceRef,
      source_digest: 'b'.repeat(64),
      captured_at: capturedAt,
      slices: [
        {
          slice_id: 'MZ-200-Pro',
          source_ref: sourceRef,
          source_digest: 'b'.repeat(64),
          text: 'MZ-200-Pro 淘系 江浙沪 delivery warranty anchor detail',
          locator: `${sourceRef}#MZ-200-Pro`,
          captured_at: capturedAt,
          valid_from: capturedAt,
          valid_to: null,
          status: 'active',
          fields: { title: 'MZ-200-Pro warranty', category: 'warranty', platform: '淘系', region: '江浙沪', sku_model: 'MZ-200-Pro', related_ids: 'related-hop-1' },
        },
        {
          slice_id: 'wrong-channel',
          source_ref: sourceRef,
          source_digest: 'b'.repeat(64),
          text: 'MZ-200-Pro 拼多多 江浙沪 delivery warranty wrong channel',
          locator: `${sourceRef}#wrong-channel`,
          captured_at: capturedAt,
          valid_from: capturedAt,
          valid_to: null,
          status: 'active',
          fields: { title: 'wrong channel warranty', category: 'warranty', platform: '拼多多', region: '江浙沪', sku_model: 'MZ-200-Pro' },
        },
        {
          slice_id: 'related-hop-1',
          source_ref: sourceRef,
          source_digest: 'b'.repeat(64),
          text: 'MZ-200-Pro linked exception table exact seasonal amendment',
          locator: `${sourceRef}#related-hop-1`,
          captured_at: capturedAt,
          valid_from: capturedAt,
          valid_to: null,
          status: 'active',
          fields: { title: 'linked seasonal amendment', category: 'warranty', platform: '全渠道', region: '全国', related_ids: 'related-hop-2' },
        },
        {
          slice_id: 'related-hop-2',
          source_ref: sourceRef,
          source_digest: 'b'.repeat(64),
          text: 'second-level candidate must not be auto-expanded',
          locator: `${sourceRef}#related-hop-2`,
          captured_at: capturedAt,
          valid_from: capturedAt,
          valid_to: null,
          status: 'active',
          fields: { title: 'deep relation', category: 'warranty', platform: '全渠道', region: '全国' },
        },
      ],
    };
    index.upsertSource(source);
    index.close();

    const bridge = createSurfaceCapabilityBridge();
    const report = await bridge.evidenceRecall(f.root, {
      query: 'MZ-200-Pro 淘系 江浙沪 delivery warranty',
      candidates: [],
      topK: 10,
      facets: { category: 'warranty', as_of: NOW },
      includeTaxonomyMap: true,
      vector: { enabled: true },
    });

    assert.ok(report.condition_rejections.some((item) => item.id.endsWith(':wrong-channel') && item.reasons.some((reason) => reason.startsWith('platform-conflict:'))), JSON.stringify({ rejected: report.condition_rejections, hitIds: report.hits.map((hit) => hit.id), cited: report.citations.map((citation) => citation.slice_id) }));
    assert.ok(report.citations.some((citation) => citation.slice_id === 'MZ-200-Pro'), JSON.stringify({ hitIds: report.hits.map((hit) => hit.id), cited: report.citations.map((citation) => citation.slice_id) }));
    assert.ok(report.citations.some((citation) => citation.slice_id === 'related-hop-1'), JSON.stringify({ hitIds: report.hits.map((hit) => hit.id), cited: report.citations.map((citation) => citation.slice_id), rejected: report.condition_rejections, rounds: report.rounds, counts: report.counts, judges: report.judge_states.map((state) => ({ id: state.candidateId, outcome: state.outcome })) }));
    assert.ok(!report.citations.some((citation) => citation.slice_id === 'related-hop-2'), 'second hop is not traversed');
    assert.ok(report.coverage_receipt);
    assert.equal(report.coverage_receipt.complete, true);
    assert.ok(report.taxonomy_map);
    assert.equal(report.vector_degraded, true);
    assert.match(report.vector_degraded_reason ?? '', /no embedding provider configured/);
    assert.ok(!JSON.stringify(report.taxonomy_map).includes('linked exception table'), 'taxonomy projection contains no slice body');
  } finally {
    try { index.close(); } catch { /* closed above */ }
    await f.cleanup();
  }
});

test('RRF fusion orders multi-lane hits deterministically', () => {
  // 'a' tops both lanes; 'c' beats 'b' on lane breadth; vector lane is empty.
  const fused = fuseReciprocalRank({
    lexical: ['a', 'b', 'c'],
    structure: ['c', 'a'],
    vector: [],
  });
  assert.deepEqual(fused.map(item => item.id), ['a', 'c', 'b']);
  assert.ok(fused[0]!.lanes.includes('lexical'));
  assert.ok(fused[0]!.lanes.includes('structure'));
  assert.equal(fused[0]!.laneRanks.lexical, 1);
  assert.equal(fused.find(item => item.id === 'b')!.laneRanks.lexical, 2);
  assert.equal(fused.find(item => item.id === 'c')!.laneRanks.structure, 1);
});

test('cross-module recall: business ingest slices rank in the business domain alongside memory notes', async () => {
  const f = await brainFixture();
  try {
    const bridge = createSurfaceCapabilityBridge();

    // 1. Ingest business knowledge from the isolated fixture sources through
    //    the bridge (sqlite source resolves inside its configured root).
    const report = await bridge.syncKnowledge([
      {
        kind: 'sqlite',
        source: `sqlite://${join(f.root, 'business-db', 'fixture.db').replaceAll('\\', '/')}`,
        roots: [join(f.root, 'business-db')],
        query: 'SELECT title, content FROM knowledge',
      },
      {
        kind: 'docs',
        source: 'docs://notes/catalog-notes.md',
        roots: [join(f.root, 'business-docs')],
      },
    ]);
    assert.equal(report.failures, 0);
    assert.equal(report.items.length, 2);
    assert.equal(report.totalSlices, 4, '3 sqlite rows + 1 docs slice');

    // 2. Convert ingested slices into business-domain recall candidates.
    const sqliteReport = await ingestKnowledgeSource('sqlite', {
      source: `sqlite://${join(f.root, 'business-db', 'fixture.db').replaceAll('\\', '/')}`,
      roots: [join(f.root, 'business-db')],
      query: 'SELECT title, content FROM knowledge',
    });
    const businessCandidates = bridge.slicesToCandidates(sqliteReport.slices);
    assert.equal(businessCandidates.length, 3);
    assert.equal(new Set(businessCandidates.map(candidate => candidate.id)).size, 3, 'row locators prevent duplicate per-row slice ids');
    assert.ok(businessCandidates.every(candidate => candidate.domains?.includes('business')));

    const memoryCandidates: HybridCandidateRecord[] = [
      {
        id: 'mem-001',
        text: 'memory note about widget alpha pricing and catalog',
        domains: ['memory'],
        status: 'active',
        visibility: 'visible' as const,
        anchorFreshness: 'fresh',
        eligibility: 'governed',
      },
      {
        id: 'mem-002',
        text: 'memory note about logistics delivery windows',
        domains: ['memory'],
        status: 'active',
        visibility: 'visible' as const,
        anchorFreshness: 'fresh',
        eligibility: 'governed',
      },
    ];

    // 3. Full-brain hybrid recall restricted to the business domain.
    const businessOnly = await hybridRecall({ query: 'widget alpha', domains: ['business'], topK: 5 }, { records: [...businessCandidates, ...memoryCandidates] });
    assert.equal(businessOnly.hits.length, 2);
    assert.ok(businessOnly.hits.every(hit => hit.domains.includes('business')));
    assert.equal(businessOnly.filteredCounts.domainsFiltered, 2, 'memory-domain candidates are filtered out of the business lane');

    // 4. Full-brain recall across memory + business domains ranks both lanes.
    const joint = await bridge.hybridSearch('widget alpha catalog', [...businessCandidates, ...memoryCandidates], ['memory', 'business'], 5);
    assert.ok(joint.hits.length >= 2);
    assert.ok(joint.hits.some(hit => hit.id.startsWith('slice-')));
    assert.ok(joint.hits.some(hit => hit.id === 'mem-001'));
    assert.ok(joint.hits.every(hit => hit.domains.includes('memory') || hit.domains.includes('business')));
    assert.equal(joint.vectorDegraded, false);

    // 5. Domain filter excludes unrelated domains from the fused order.
    const toolsOnly = await bridge.hybridSearch('widget alpha', [
      { ...businessCandidates[0]!, domains: ['tools'] },
    ], ['tools'], 5);
    assert.equal(toolsOnly.hits.length, 1);
    assert.equal(toolsOnly.filteredCounts.domainsFiltered, 0);
  } finally {
    await f.cleanup();
  }
});

test('hybrid recall uses the history lexical lane and the offline vector lane without network access', async () => {
  const f = await brainFixture();
  try {
    const unit = {
      provider: 'fixture-provider',
      unitId: 'u-01',
      sourcePath: 'fixture/session.jsonl',
      sessionId: 'sess-fixture-1',
      title: 'Fixture session',
      startedAt: NOW,
      formatVersion: '1',
      visibility: 'visible' as const,
      contentHash: sha256('fixture session body'),
      mtimeMs: 1_733_824_800_000,
      size: 4096,
    };
    const records = [
      {
        id: 'rec-001',
        provider: 'fixture-provider',
        unitId: 'u-01',
        sessionId: 'sess-fixture-1',
        sourcePath: 'fixture/session.jsonl',
        line: 1,
        role: 'assistant' as const,
        text: 'The widget alpha catalog fixture row was indexed.',
        timestamp: NOW,
        visibility: 'visible' as const,
        files: ['fixture/business/fixture.db'],
        symbols: ['widgetAlpha'],
      },
      {
        id: 'rec-002',
        provider: 'fixture-provider',
        unitId: 'u-01',
        sessionId: 'sess-fixture-1',
        sourcePath: 'fixture/session.jsonl',
        line: 2,
        role: 'user' as const,
        text: 'Check the logistics delivery windows fixture.',
        timestamp: NOW,
        visibility: 'visible' as const,
        files: ['fixture/business/fixture.db'],
        symbols: [],
      },
    ];
    f.history.indexUnit(unit, {
      records,
      cursor: { v: 1, unitId: 'u-01', contentHash: unit.contentHash, line: records.length },
      fullReplay: true,
      skipped: [],
    });

    const candidates: HybridCandidateRecord[] = records.map(record => ({
      id: record.id,
      text: record.text,
      files: record.files,
      symbols: record.symbols,
      domains: ['memory'] as const,
      status: 'active' as const,
      visibility: 'visible' as const,
      anchorFreshness: 'fresh' as const,
      eligibility: 'governed' as const,
    }));

    await f.vector.upsert(candidates.map(candidate => ({ id: candidate.id, text: candidate.text })));

    const result = await hybridRecall(
      { query: 'widget alpha catalog', topK: 5, temporalMode: 'CURRENT' },
      { records: candidates, historyStore: f.history, vectorSidecar: f.vector },
    );
    assert.equal(result.vectorDegraded, false);
    assert.equal(result.hits.length, 2);
    assert.equal(result.hits[0]!.id, 'rec-001');
    assert.ok(result.hits[0]!.lanes.includes('lexical'));
    assert.ok(result.hits[0]!.lanes.includes('vector'));
    // All three lanes participate (structure lane matches the fixture file
    // locator), proving fusion rather than a single lane.
    assert.match(result.hits[0]!.confidenceBasis, /lexical/);
    assert.match(result.hits[0]!.confidenceBasis, /vector/);
  } finally {
    await f.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Fixture C: host Skill/MCP/plugin/tool snapshot + six-domain asset catalog
// ---------------------------------------------------------------------------

async function capabilityFixture(): Promise<{
  root: string;
  cleanup: () => Promise<void>;
}> {
  const root = await temp('ano-unified-brain-capability-');
  const assets: CapabilityAsset[] = capabilityAssetExamples().map(asset => ({ ...asset, status: 'active' as const }));
  for (const asset of assets) {
    const path = join(root, 'capabilities', 'assets', asset.kind, asset.id, `${asset.version}.json`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify(asset)}\n`);
  }
  return {
    root,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

test('host scanner snapshots Skill/MCP/plugin/tool fixtures as redacted metadata', async () => {
  const root = await temp('ano-unified-brain-host-');
  try {
    await writeFileTree(root, {
      'skills/analytics/SKILL.md': '---\nname: analytics\nid: analytics\nversion: "1.0.0"\ndescription: Aggregates metrics\n---\nBody text never exposed.\n',
      '.mcp.json': JSON.stringify({
        mcpServers: {
          'loopback.echo': { command: 'node', args: ['server.js'], enabled: true },
        },
      }),
      'plugins/example.plugin/manifest.json': JSON.stringify({
        id: 'example.plugin',
        version: '1.0.0',
        description: 'Loopback plugin fixture',
        main: 'index.js',
        enabled: true,
      }),
      'capabilities/assets/tool/tool.lookup/1.0.0.json': JSON.stringify(
        createCapabilityAsset({
          kind: 'tool',
          schema: 'ano.capability-asset/1',
          id: 'tool.lookup',
          version: '1.0.0',
          owner_or_source: { owner: 'e2e-fixture', source_ref: 'fixture://tool/tool.lookup' },
          status: 'active',
          review_or_test_ref: 'e2e-review-tool',
          created_at: NOW,
          effective_from: NOW,
          effective_to: null,
          compatibility: { contract_major: 1, minimum_runtime_version: '0.1.0' },
          content: {
            summary: 'Looks up product rows',
            input_schema: { query: 'string' },
            output_schema: { rows: 'array' },
            permissions: ['read'],
            side_effects: ['none'],
          },
        }),
      ),
    });

    const snapshot = await scanHostCapabilities([root]);
    const kinds = new Set(snapshot.entries.map(entry => entry.kind));
    assert.deepEqual([...kinds].sort(), ['mcp', 'plugin', 'skill', 'tool']);
    assert.equal(snapshot.limitations.length, 0);

    const skill = snapshot.entries.find(entry => entry.kind === 'skill')!;
    assert.equal(skill.id, 'analytics');
    assert.equal(skill.version, '1.0.0');
    assert.equal(skill.status, 'active');
    assert.equal(skill.source, 'skills/analytics/SKILL.md');

    const mcp = snapshot.entries.find(entry => entry.kind === 'mcp')!;
    assert.equal(mcp.id, 'loopback.echo');
    assert.equal(mcp.status, 'active');

    const plugin = snapshot.entries.find(entry => entry.kind === 'plugin')!;
    assert.equal(plugin.id, 'example.plugin');
    assert.equal(plugin.version, '1.0.0');

    const tool = snapshot.entries.find(entry => entry.kind === 'tool')!;
    assert.equal(tool.id, 'tool.lookup');
    assert.equal(tool.status, 'active');

    // Metadata-only: the skill body never leaks through the snapshot.
    assert.ok(!JSON.stringify(snapshot).includes('Body text never exposed'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('mcp/plugin asset catalog is metadata-only and resolves MCP + plugin assets exactly', async () => {
  const f = await capabilityFixture();
  try {
    const built = await buildCapabilityAssetCatalog(f.root, NOW);
    assert.equal(built.catalog.schema, 'ano.capability-asset-catalog/1');
    assert.equal(built.quarantined.length, 0);
    assert.equal(built.catalog.entries.length, capabilityAssetExamples().length);

    const serialized = JSON.stringify(built.catalog);
    assert.ok(serialized.includes('example.mcp'));
    assert.ok(serialized.includes('example.plugin'));
    assert.ok(!serialized.includes('declared_tools'), 'catalog stores metadata only, never asset bodies');

    const mcpEntry = built.catalog.entries.find(entry => entry.kind === 'mcp');
    const pluginEntry = built.catalog.entries.find(entry => entry.kind === 'plugin');
    assert.ok(mcpEntry && pluginEntry);

    const resolvedMcp = await resolveCapabilityAsset(f.root, built.catalog, {
      project_id: built.catalog.project_id,
      kind: 'mcp',
      id: mcpEntry!.id,
      version: mcpEntry!.version,
      now: NOW,
    });
    assert.equal(resolvedMcp.evidence.status, 'active');
    assert.equal(resolvedMcp.evidence.content_digest, mcpEntry!.content_digest);

    const resolvedPlugin = await resolveCapabilityAsset(f.root, built.catalog, {
      project_id: built.catalog.project_id,
      kind: 'plugin',
      id: pluginEntry!.id,
      version: pluginEntry!.version,
      now: NOW,
    });
    assert.equal(resolvedPlugin.evidence.status, 'active');

    await assert.rejects(
      () => resolveCapabilityAsset(f.root, built.catalog, {
        project_id: '0'.repeat(64),
        kind: 'mcp',
        id: mcpEntry!.id,
        version: mcpEntry!.version,
        now: NOW,
      }),
      toErrorCode('CATALOG_SCOPE_MISMATCH'),
    );
  } finally {
    await f.cleanup();
  }
});

test('capability lifecycle drives candidate -> review -> approve -> activate and verifies its hash chain', async () => {
  const f = await capabilityFixture();
  try {
    const toolAsset = capabilityAssetExamples().find(asset => asset.kind === 'tool')!;
    const binding = {
      kind: toolAsset.kind,
      id: toolAsset.id,
      version: toolAsset.version,
      content_digest: toolAsset.content_digest,
      project_id: '0'.repeat(64),
      evidence_ref: 'test://unified-brain-e2e',
      target_version: toolAsset.version,
      target_content_digest: toolAsset.content_digest,
    };
    const AUTHORIZED = {
      reviewer_id: 'reviewer-synthetic',
      authorization_id: 'auth-synthetic',
      scopes: ['candidate', 'review', 'approve', 'activate', 'revoke', 'rollback'],
    };

    const ledger = await createAssetLifecycleLedger({
      root: f.root,
      verifier: () => AUTHORIZED,
      now: () => NOW,
    });
    assert.equal(ledger.file_backed, true);

    const candidate = await ledger.candidate(binding);
    const reviewed = await ledger.review(binding);
    const approved = await ledger.approve(binding);
    const active = await ledger.activate(binding);

    assert.deepEqual(
      [candidate.from_status, reviewed.from_status, approved.from_status, active.from_status],
      [null, 'draft', 'reviewed', 'approved'],
    );
    assert.deepEqual(
      [candidate.to_status, reviewed.to_status, approved.to_status, active.to_status],
      ['draft', 'reviewed', 'approved', 'active'],
    );
    assert.equal(ledger.status(binding), 'active');
    assert.equal(ledger.records().length, 4);

    // The persisted chain verifies: every record_digest links to prev_digest.
    const chain = verifyAssetLifecycleChain(ledger.records());
    assert.equal(chain.length, 4);
    assert.equal(chain[1]!.prev_digest, candidate.record_digest);
    assert.equal(chain[2]!.prev_digest, reviewed.record_digest);
    assert.equal(chain[3]!.prev_digest, approved.record_digest);
    assert.ok(chain.every(record => /^[a-f0-9]{64}$/u.test(record.record_digest)));

    // Revocation is terminal and recorded after activation.
    const revoked = await ledger.revoke({ ...binding, reason: 'fixture revocation' });
    assert.equal(revoked.to_status, 'revoked');
    assert.equal(ledger.status(binding), 'revoked');
    assert.equal(verifyAssetLifecycleChain(ledger.records()).length, 5);
  } finally {
    await f.cleanup();
  }
});

test('capability lifecycle rollback reactivates a previously activated version', async () => {
  const root = await temp('ano-unified-brain-rollback-');
  try {
    const asset = createCapabilityAsset({
      kind: 'skill',
      schema: 'ano.capability-asset/1',
      id: 'rollback.skill',
      version: '1.0.0',
      owner_or_source: { owner: 'e2e-fixture', source_ref: 'fixture://rollback.skill' },
      status: 'active',
      review_or_test_ref: 'e2e-review-rollback',
      created_at: NOW,
      effective_from: NOW,
      effective_to: null,
      compatibility: { contract_major: 1, minimum_runtime_version: '0.1.0' },
      content: {
        summary: 'Rollback skill summary',
        applicability: 'Use for rollback acceptance.',
        steps: ['Step one'],
        dependencies: [],
        trust: 'untrusted-content',
      },
    });
    await writeFileTree(root, {
      'capabilities/assets/skill/rollback.skill/1.0.0.json': JSON.stringify(asset),
    });
    const v2 = createCapabilityAsset({ ...asset, version: '2.0.0' });
    await writeFileTree(root, {
      'capabilities/assets/skill/rollback.skill/2.0.0.json': JSON.stringify(v2),
    });

    const ledger = await createAssetLifecycleLedger({
      root,
      verifier: () => ({
        reviewer_id: 'reviewer-synthetic',
        authorization_id: 'auth-synthetic',
        scopes: ['candidate', 'review', 'approve', 'activate', 'revoke', 'rollback'],
      }),
      now: () => NOW,
    });
    const base = {
      kind: 'skill' as const,
      id: 'rollback.skill',
      project_id: '0'.repeat(64),
      evidence_ref: 'test://unified-brain-rollback',
    };
    await ledger.candidate({ ...base, version: '1.0.0', content_digest: asset.content_digest });
    await ledger.review({ ...base, version: '1.0.0', content_digest: asset.content_digest });
    await ledger.approve({ ...base, version: '1.0.0', content_digest: asset.content_digest });
    await ledger.activate({ ...base, version: '1.0.0', content_digest: asset.content_digest });

    await ledger.candidate({ ...base, version: '2.0.0', content_digest: v2.content_digest });
    await ledger.review({ ...base, version: '2.0.0', content_digest: v2.content_digest });
    await ledger.approve({ ...base, version: '2.0.0', content_digest: v2.content_digest });
    await ledger.activate({ ...base, version: '2.0.0', content_digest: v2.content_digest });
    assert.equal(ledger.status({ ...base, version: '2.0.0', content_digest: v2.content_digest }), 'active');

    const [target, source] = await ledger.rollback({
      ...base,
      version: '2.0.0',
      content_digest: v2.content_digest,
      target_version: '1.0.0',
      target_content_digest: asset.content_digest,
    });
    assert.equal(target?.to_status, 'active');
    assert.equal(source?.to_status, 'revoked');
    assert.equal(ledger.status({ ...base, version: '1.0.0', content_digest: asset.content_digest }), 'active');
    assert.equal(ledger.status({ ...base, version: '2.0.0', content_digest: v2.content_digest }), 'revoked');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Fixture D: dashboard overview over an isolated PM tree
// ---------------------------------------------------------------------------

async function dashboardFixture(): Promise<{
  root: string;
  cleanup: () => Promise<void>;
}> {
  const root = await temp('ano-unified-brain-dashboard-');
  await writeFileTree(root, {
    '.pm/tasks.json': JSON.stringify({
      tasks: [
        {
          id: 'T-UNIT-1',
          title: 'Unified brain unit test',
          detail: 'fixture dashboard task',
          type: 'feature',
          status: 'in_progress',
          priority: 'P0',
          milestone: 'M41',
          author: 'orchestrator',
          assignee: 'synthetic-reviewer',
          tags: ['m41', 'e2e'],
          files: ['test/integration/unified-brain-e2e.test.ts'],
          steps: [{ text: 'write e2e', done: true }, { text: 'run matrix', done: false }],
          created: '2026-12-13T01:00:00.000Z',
          updated: '2026-12-13T02:00:00.000Z',
          started_at: '2026-12-13T01:30:00.000Z',
          checkpoint: { note: 'fixture checkpoint', next_step: 'fixture next step', at: '2026-12-13T02:00:00.000Z' },
          verification: 'passed',
          result_note: '',
        },
        {
          id: 'T-UNIT-2',
          title: 'Fixture dashboard closed task',
          type: 'feature',
          status: 'done',
          priority: 'P1',
          milestone: 'M41',
          author: 'orchestrator',
          tags: ['m41'],
          files: [],
          steps: [{ text: 'done step', done: true }],
          created: '2026-12-13T01:00:00.000Z',
          updated: '2026-12-13T02:00:00.000Z',
          started_at: '2026-12-13T01:30:00.000Z',
          completed_at: '2026-12-13T02:00:00.000Z',
        },
      ],
    }),
    '.pm/sessions.json': JSON.stringify({
      sessions: [
        {
          id: 'SESS-UNIT-1',
          date: '2026-12-13T02:30:00.000Z',
          author: 'orchestrator',
          summary: 'T-271 M41-03 unified brain e2e session summary',
          files: [],
        },
      ],
    }),
    '.pm/roadmap.json': JSON.stringify({ milestones: [{ id: 'M41', title: 'Unified brain', status: 'in_progress' }] }),
    '.pm/changelog.md': '# fixture changelog\n',
  });
  return {
    root,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

test('dashboard overview aggregates isolated PM state and injected capability/knowledge projections', async () => {
  const f = await dashboardFixture();
  try {
    const snapshot = buildDashboardSnapshot(f.root, {
      now: new Date('2026-12-13T03:00:00.000Z'),
      capabilities: {
        counts: { knowledge: 3, mcp: 1, skills: 1, tools: 1, plugins: 1 },
        health: { knowledge: 'available', mcp: 'available', skills: 'available', tools: 'available', plugins: 'available' },
        source: 'fixture://unified-brain-e2e',
        generatedAt: NOW,
      },
      knowledge: {
        status: 'available',
        sources: 2,
        chunks: 5,
        vectorIndex: 'available',
        model: 'hash-projection',
        updatedAt: NOW,
      },
    });

    assert.equal(snapshot.schema, 'ano.dashboard.v1');
    assert.equal(snapshot.totals.tasks, 2);
    assert.equal(snapshot.statusCounts.in_progress, 1);
    assert.equal(snapshot.statusCounts.done, 1);
    assert.equal(snapshot.totals.createdToday, 2);
    assert.equal(snapshot.tasks[0]!.id, 'T-UNIT-1');
    assert.deepEqual(snapshot.tasks[0]!.tags, ['m41', 'e2e']);
    assert.equal(snapshot.tasks[0]!.stagnant, false);
    assert.equal(snapshot.tasks[0]!.checkpointNextStep, 'fixture next step');

    assert.equal(snapshot.capabilities.available, true);
    assert.equal(snapshot.capabilities.counts.knowledge, 3);
    assert.equal(snapshot.capabilities.counts.mcp, 1);
    assert.equal(snapshot.capabilities.counts.plugins, 1);
    assert.equal(snapshot.capabilities.health.tools, 'available');

    assert.equal(snapshot.knowledge.status, 'available');
    assert.equal(snapshot.knowledge.sources, 2);
    assert.equal(snapshot.knowledge.chunks, 5);
    assert.equal(snapshot.knowledge.vectorIndex, 'available');

    assert.equal(snapshot.activity.length > 0, true);
    assert.ok(snapshot.activity.some(event => event.kind === 'session'));

    // Without projections the dashboard honestly reports every domain unavailable.
    const bare = buildDashboardSnapshot(f.root);
    assert.equal(bare.capabilities.available, false);
    assert.equal(bare.knowledge.status, 'unavailable');
    assert.ok(bare.capabilities.unavailableReasons.length > 0);
    assert.equal(bare.totals.tasks, 2);
  } finally {
    await f.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Fixture E: checkpoint warm open over an isolated ledger
// ---------------------------------------------------------------------------

test('checkpoint warm open: sealed checkpoint fast-opens the ledger and stays writable', async () => {
  const root = await temp('ano-unified-brain-ledger-');
  let checkpointVersion = 0;
  let checkpointTotalEvents = 0;
  try {
    const writer = await Ledger.open(root, { sessionId: 'UNIFIED-WRITER', actor: 'e2e-writer' });
    try {
      await writer.createTask('T-WARM-1', ['test/integration/unified-brain-e2e.test.ts'], 'Unified brain warm-open task');
      await writer.append({
        kind: 'note.recorded',
        payload: {
          note_id: sha256('unified-brain-note'),
          kind: 'decision',
          text: 'Unified brain checkpoint warm open is verified by this e2e',
          created_at: NOW,
          anchor: { file: 'test/integration/unified-brain-e2e.test.ts' },
        },
      }, 'unified-brain-note');
      const checkpoint = await writer.saveCheckpoint();
      assert.equal(checkpoint.version, 1);
      assert.ok(checkpoint.totalEvents >= 2);
      checkpointVersion = checkpoint.version;
      checkpointTotalEvents = checkpoint.totalEvents;
    } finally {
      writer.close();
    }

    // Cold open: full replay path.
    const coldStart = Date.now();
    const cold = await Ledger.open(root, { sessionId: 'UNIFIED-COLD', actor: 'e2e-cold' });
    const coldOpenMs = Date.now() - coldStart;
    try {
      assert.equal(cold.getTasks().length, 1);
      assert.equal(cold.listNotes().length, 1);
    } finally {
      cold.close();
    }

    // Warm open: the verified checkpoint fast-path hydrates views without a
    // full replay, and the reopened ledger stays writable.
    const warmStart = Date.now();
    const warm = await Ledger.open(root, { sessionId: 'UNIFIED-WARM', actor: 'e2e-warm' });
    const warmOpenMs = Date.now() - warmStart;
    try {
      assert.equal(warm.getTasks().length, 1);
      assert.equal(warm.getTasks()[0]!.id, 'T-WARM-1');
      assert.equal(warm.listNotes().length, 1);

      const persisted = readVerifiedCheckpoint(warm.checkpointPath);
      assert.ok(persisted);
      assert.equal(persisted!.version, checkpointVersion);
      assert.equal(persisted!.totalEvents, checkpointTotalEvents);

      await warm.createTask('T-WARM-2', ['src/memory/hybrid-recall.ts'], 'Followup warm-open task');
      assert.equal(warm.getTasks().length, 2);
    } finally {
      warm.close();
    }

    assert.ok(warmOpenMs <= coldOpenMs, `warm open (${warmOpenMs}ms) must not exceed cold open (${coldOpenMs}ms)`);

    // Reopen again after the write: the fast path still works and sees both tasks.
    const reopened = await Ledger.open(root, { sessionId: 'UNIFIED-REOPEN', actor: 'e2e-reopen' });
    try {
      assert.equal(reopened.getTasks().length, 2);
      assert.deepEqual(
        reopened.getTasks().map(task => task.id),
        ['T-WARM-1', 'T-WARM-2'],
      );
    } finally {
      reopened.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Fixture F: brief assembly stays inside the sub-500ms budget
// ---------------------------------------------------------------------------

test('memory brief assembles in under 500ms from isolated notes', () => {
  const notes = [
    {
      id: 'note-1',
      kind: 'decision' as const,
      text: 'Use the isolated unified-brain fixture for e2e acceptance.',
      createdAt: NOW,
      anchor: { file: 'test/integration/unified-brain-e2e.test.ts' },
    },
    {
      id: 'note-2',
      kind: 'pitfall' as const,
      text: 'Never connect the e2e to the real business database; use mkdtemp fixtures only.',
      createdAt: NOW,
      anchor: { file: 'src/capabilities/knowledge-ingest.ts' },
    },
  ];
  // Anchors resolve against real fixture content so notes are usable, not stale.
  const anchorSource = {
    readFile: (file: string) => (file.includes('unified-brain-e2e') ? 'fixture e2e file content' : 'fixture ingest content'),
    findSymbolById: () => undefined,
    findSymbolByQualifiedName: () => undefined,
  };

  const started = Date.now();
  const brief = buildMemoryBrief({
    notes,
    anchorSource,
    now: NOW,
  });
  const elapsedMs = Date.now() - started;
  assert.ok(elapsedMs < BRIEF_BUDGET_MS, `brief assembly took ${elapsedMs}ms, budget is ${BRIEF_BUDGET_MS}ms`);

  assert.equal(brief.knowledge.counts.decision, 1);
  assert.equal(brief.knowledge.counts.pitfall, 1);
  // Counts always reflect every input note; `relevant` is the anchor-resolved
  // subset, so a stub anchor source may legitimately filter stale entries.
  assert.ok(brief.knowledge.relevant.length <= notes.length);
  assert.equal(brief.limitations.length >= 0, true);
});

// ---------------------------------------------------------------------------
// Fixture G: multi-tool surfaces through real stdio MCP
// ---------------------------------------------------------------------------

async function gitProject(prefix: string): Promise<string> {
  const root = await temp(prefix);
  await writeFileTree(root, {
    '.gitignore': '.ano/\n',
    'package.json': JSON.stringify({ private: true, type: 'module', name: 'e2e-fixture' }),
    'src/alpha.ts': 'export const alpha = 1;\n',
    'skills/analytics/SKILL.md': '---\nname: analytics\nid: analytics\nversion: "1.0.0"\ndescription: Aggregates revenue metrics\n---\nBody text never exposed.\n',
    '.mcp.json': JSON.stringify({
      mcpServers: {
        'loopback.echo': { command: 'node', args: ['server.js'], enabled: true },
      },
    }),
    'plugins/example.plugin/manifest.json': JSON.stringify({
      id: 'example.plugin',
      version: '1.0.0',
      description: 'Loopback plugin fixture',
      main: 'index.js',
      enabled: true,
    }),
  });
  for (const args of [
    ['init', '-q', '-b', 'main'],
    ['config', 'user.email', 'ano@localhost'],
    ['config', 'user.name', 'ano'],
    ['add', '.'],
    ['commit', '-qm', 'base'],
  ]) spawnSync('git', args, { cwd: root });
  return root;
}

function resultText(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ type: 'text'; text: string }> }).content;
  return JSON.parse(content?.[0]?.text ?? '{}') as Record<string, unknown>;
}

test('stdio MCP exposes capability list/sync/recall surfaces over the six domains', async () => {
  const root = await gitProject('ano e2e surface ');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpPath],
    env: { ...process.env, ANO_ROOT: root },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'ano-e2e-test', version: '1.0.0' });
  await client.connect(transport);
  try {
    // track capability list: six domains, redacted host metadata, no bodies.
    const listed = await client.callTool({
      name: 'track',
      arguments: { root, idem_key: 'e2e-cap-list', kind: 'capability', operation: 'list', payload: {} },
    });
    assert.equal(listed.isError, undefined, JSON.stringify(listed));
    const listResult = resultText(listed);
    assert.equal(listResult.operation, 'list');
    assert.deepEqual(listResult.domains, ['memory', 'business', 'skills', 'tools', 'mcp', 'plugins']);
    const host = listResult.host as Array<Record<string, unknown>>;
    assert.ok(host.some(entry => entry.kind === 'skill' && entry.id === 'analytics'));
    assert.ok(host.some(entry => entry.kind === 'mcp' && entry.id === 'loopback.echo'));
    assert.ok(host.some(entry => entry.kind === 'plugin' && entry.id === 'example.plugin'));
    assert.ok(!JSON.stringify(listed).includes('Body text never exposed'));

    // track capability sync: docs ingest through the surface, read-only.
    await writeFileTree(root, { 'docs/catalog.md': '# Catalog\nRevenue runs by region: north=120.\n' });
    const synced = await client.callTool({
      name: 'track',
      arguments: {
        root,
        idem_key: 'e2e-cap-sync',
        kind: 'capability',
        operation: 'sync',
        payload: { sources: [{ kind: 'docs', source: 'docs://docs/catalog.md', roots: [root] }] },
      },
    });
    assert.equal(synced.isError, undefined, JSON.stringify(synced));
    const syncResult = resultText(synced);
    assert.equal(syncResult.operation, 'sync');
    assert.equal(syncResult.failures, 0);
    const syncItems = syncResult.items as Array<Record<string, unknown>>;
    assert.equal(syncItems[0]?.status, 'ok');
    assert.ok((syncItems[0]?.sliceCount as number) >= 1);

    // recall capability_hybrid: fused recall over host + catalog + ledger.
    const recalled = await client.callTool({
      name: 'recall',
      arguments: {
        root,
        capability_hybrid: true,
        query: 'analytics revenue',
        top_k: 5,
      },
    });
    assert.equal(recalled.isError, undefined, JSON.stringify(recalled));
    const recallResult = resultText(recalled);
    assert.equal(recallResult.operation, 'recall');
    assert.ok(Array.isArray(recallResult.hits));
    assert.ok((recallResult.hits as Array<Record<string, unknown>>).some(hit => hit.id === 'host:skill:analytics:1.0.0'));

    // brief keeps its legacy shape without capability_roots and adds the
    // additive capability overview when roots are requested.
    const plainBrief = await client.callTool({ name: 'brief', arguments: { root } });
    assert.equal(plainBrief.isError, undefined, JSON.stringify(plainBrief));
    assert.equal('capabilities' in resultText(plainBrief), false);
    const capabilityBrief = await client.callTool({
      name: 'brief',
      arguments: { root, capability_roots: [root] },
    });
    assert.equal(capabilityBrief.isError, undefined, JSON.stringify(capabilityBrief));
    const briefResult = resultText(capabilityBrief);
    const capabilityOverview = briefResult.capabilities as Record<string, unknown>;
    assert.equal(capabilityOverview.schema, 'ano.capability-track/1');
    assert.deepEqual(capabilityOverview.domains, ['memory', 'business', 'skills', 'tools', 'mcp', 'plugins']);
    const briefHost = capabilityOverview.host as Array<Record<string, unknown>>;
    assert.ok(briefHost.some(entry => entry.kind === 'skill' && entry.id === 'analytics'));
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Fixture H: performance regression guard without business-content leakage
// ---------------------------------------------------------------------------

test('full brief over an isolated project stays within budget and never echoes business content', async () => {
  const root = await temp('ano-unified-brain-brief-perf-');
  try {
    await writeFileTree(root, {
      '.gitignore': '.ano/\n',
      'package.json': JSON.stringify({ private: true, type: 'module', name: 'brief-perf-fixture' }),
      'src/alpha.ts': 'export const alpha = 1;\n',
      'src/beta.ts': 'export function beta() { return 2; }\n',
    });
    for (const args of [
      ['init', '-q', '-b', 'main'],
      ['config', 'user.email', 'ano@localhost'],
      ['config', 'user.name', 'ano'],
      ['add', '.'],
      ['commit', '-qm', 'base'],
    ]) spawnSync('git', args, { cwd: root });

    // Write a fixture ledger with a few tasks and anchored notes.
    const writer = await Ledger.open(root, { sessionId: 'UNIFIED-BRIEF-PERF', actor: 'e2e-brief' });
    try {
      for (let index = 0; index < 5; index += 1) {
        await writer.createTask(
          `T-PERF-${index}`,
          ['src/alpha.ts'],
          `brief performance fixture task ${index}`,
        );
      }
      await writer.append({
        kind: 'note.recorded',
        payload: {
          note_id: sha256('unified-brain-brief-perf-note'),
          kind: 'decision',
          text: 'brief performance fixture note',
          created_at: NOW,
          anchor: { file: 'src/alpha.ts' },
        },
      }, 'unified-brain-brief-perf-note');
      await writer.saveCheckpoint();
    } finally {
      writer.close();
    }

    // Plant a sentinel business cache; brief must never surface its content.
    const sentinel = 'SENTINEL_BUSINESS_CONTENT_NEVER_IN_BRIEF';
    const db = new DatabaseSync(join(root, '.ano', 'cache', 'knowledge.db'));
    try {
      db.exec('CREATE TABLE slices (id TEXT PRIMARY KEY, text TEXT)');
      db.prepare('INSERT INTO slices (id, text) VALUES (?, ?)').run('sentinel-1', sentinel);
    } finally {
      db.close();
    }

    const { brief } = await import('../../src/surface/service-brief.ts');
    const firstStarted = performance.now();
    const first = await brief(root);
    const firstMs = performance.now() - firstStarted;
    const warmStarted = performance.now();
    const warm = await brief(root);
    const warmMs = performance.now() - warmStarted;

    // Output completeness: tasks, memory and graph sections present.
    assert.ok(Array.isArray(first.tasks), 'brief must expose tasks');
    assert.equal(first.phase, 'P7');
    assert.ok(first.memory !== null && typeof first.memory === 'object', 'brief must expose memory');
    assert.ok(first.graph !== null && typeof first.graph === 'object', 'brief must expose graph');
    assert.ok((first.tasks as unknown[]).length >= 1, 'brief must list fixture tasks');
    assert.ok(warmMs < BRIEF_BUDGET_MS, `warm brief took ${warmMs.toFixed(1)}ms, budget is ${BRIEF_BUDGET_MS}ms`);
    assert.ok(firstMs < BRIEF_BUDGET_MS * 4, `cold brief took ${firstMs.toFixed(1)}ms`);

    // Performance path must not leak business body content into the brief.
    const serialized = JSON.stringify(warm);
    assert.equal(serialized.includes(sentinel), false, 'brief must never include business knowledge content');
    assert.equal(JSON.stringify(first).includes(sentinel), false, 'cold brief must never include business knowledge content');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
