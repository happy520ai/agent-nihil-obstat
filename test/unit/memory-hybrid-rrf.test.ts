import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fuseReciprocalRank, hybridRecall, type HybridCandidateRecord } from '../../src/memory/hybrid-recall.ts';
import { HashProjectionEmbeddingProvider, type EmbeddingProvider } from '../../src/memory/vector-sidecar.ts';
import { MemoryStagingStore } from '../../src/memory/staging-store.ts';
import { HistoryStore } from '../../src/memory/store.ts';
import { VectorSidecarIndex } from '../../src/memory/vector-sidecar.ts';
import { buildBilingualRecallBenchmark } from '../../scripts/bench/memory-brain-corpus.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('S3-02 three-way RRF hybrid recall & evidence gate', () => {
  it('lifts S0 bilingual benchmark Recall@5 from 0.3333 to 1.0000 with zero forbidden leaks', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-s3-rrf-'));
    tempDirs.push(root);
    const suite = buildBilingualRecallBenchmark();
    const historyStore = HistoryStore.open(root);
    const vectorSidecar = VectorSidecarIndex.create(root, { enabled: true, provider: new HashProjectionEmbeddingProvider() });
    const unitHash = createHash('sha256').update(JSON.stringify(suite.transcripts)).digest('hex');

    try {
      historyStore.indexUnit(
        {
          provider: 'bench-synthetic',
          unitId: 'u-01',
          sourcePath: 'bench/sessions.jsonl',
          sessionId: 'sess-bench-1',
          title: 'S3 Hybrid Benchmark',
          startedAt: '2026-12-10T10:00:00.000Z',
          formatVersion: '1',
          visibility: 'visible',
          contentHash: unitHash,
          mtimeMs: 1_733_824_800_000,
          size: 4096,
        },
        {
          records: suite.transcripts,
          cursor: { v: 1, unitId: 'u-01', contentHash: unitHash, line: suite.transcripts.length },
          fullReplay: true,
          skipped: [],
        },
      );

      const records: HybridCandidateRecord[] = suite.transcripts.map((t) => ({
        id: t.id,
        text: t.text,
        files: t.files,
        symbols: t.symbols,
        visibility: t.visibility,
        status: t.id === 'rec-superseded-old' ? 'superseded' : 'active',
        anchorFreshness: t.id === 'rec-stale-old' ? 'stale' : 'fresh',
        eligibility: 'governed',
        fingerprint: {
          record_ref: t.id,
          content_hash: createHash('sha256').update(t.text).digest('hex'),
          status: t.id === 'rec-superseded-old' ? 'superseded' : 'active',
        },
      }));

      await vectorSidecar.upsert(
        records
          .filter((r) => r.status === 'active' && r.visibility === 'visible')
          .map((r) => ({ id: r.id, text: r.text })),
      );

      let hits = 0;
      let forbiddenLeaks = 0;
      for (const item of suite.cases) {
        const res = await hybridRecall(
          { query: item.query, topK: 5, temporalMode: 'CURRENT' },
          { records, historyStore, vectorSidecar },
        );
        const topIds = new Set(res.hits.map((h) => h.id));
        const leaked = item.forbiddenRecordIds.some((id) => topIds.has(id));
        if (leaked) forbiddenLeaks += 1;
        const ok = item.expectedRecordIds.length === 0
          ? !leaked
          : item.expectedRecordIds.every((id) => topIds.has(id)) && !leaked;
        if (ok) hits += 1;
      }

      const recallAt5 = hits / suite.cases.length;
      assert.equal(forbiddenLeaks, 0);
      assert.equal(recallAt5, 1.0);
    } finally {
      vectorSidecar.close();
      historyStore.close();
    }
  });

  it('blocks quarantined, stale, and superseded entries and computes evidenceDigest when fingerprints exist', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-s3-gate-'));
    tempDirs.push(root);
    const staging = MemoryStagingStore.open(root);
    try {
      const qRec = staging.quarantineEntry({
        reasonCode: 'digest_mismatch',
        detail: 'bad digest',
        rawPayload: 'tampered-record',
        sourceTag: 'redteam',
      });

      const records: HybridCandidateRecord[] = [
        {
          id: 'rec-clean',
          text: 'Streaming chunk scan in src/ledger/append.ts',
          files: ['src/ledger/append.ts'],
          symbols: ['scanSegmentFile'],
          status: 'active',
          anchorFreshness: 'fresh',
          eligibility: 'governed',
          fingerprint: {
            record_ref: '01JBC000000000000000000001',
            content_hash: 'a'.repeat(64),
            status: 'active',
          },
        },
        {
          id: 'rec-quarantined',
          text: 'Streaming chunk scan tampered',
          contentDigest: qRec.rawDigest,
          status: 'active',
        },
        {
          id: 'rec-stale',
          text: 'Streaming chunk scan stale',
          status: 'active',
          anchorFreshness: 'stale',
        },
      ];

      const res = await hybridRecall(
        {
          query: 'Streaming chunk scan',
          structureTargetFiles: ['src/ledger/append.ts'],
          structureTargetSymbols: ['scanSegmentFile'],
          topK: 5,
        },
        { records, stagingStore: staging },
      );

      assert.deepEqual(res.hits.map((h) => h.id), ['rec-clean']);
      assert.equal(res.hits[0]!.lanes.includes('lexical'), true);
      assert.equal(res.hits[0]!.lanes.includes('structure'), true);
      assert.ok(res.evidenceDigest && /^[a-f0-9]{64}$/.test(res.evidenceDigest));
      assert.equal(res.filteredCounts.quarantined, 1);
      assert.equal(res.filteredCounts.stale, 1);
    } finally {
      staging.close();
    }
  });

  it('validates rrfK range in fuseReciprocalRank', () => {
    assert.throws(() => fuseReciprocalRank({ lexical: ['a'], structure: [], vector: [] }, { rrfK: 0 }), RangeError);
  });

  it('filters candidates by domain and reports domainsFiltered', async () => {
    const records: HybridCandidateRecord[] = [
      { id: 'rec-mem', text: 'ledger append streaming chunk scan', domains: ['memory'] },
      { id: 'rec-biz', text: 'ledger billing streaming chunk scan', domains: ['business'] },
      { id: 'rec-tool', text: 'ledger CLI streaming chunk scan', domains: ['tools'] },
      { id: 'rec-untagged', text: 'ledger misc streaming chunk scan' },
    ];
    const res = await hybridRecall(
      { query: 'ledger streaming chunk scan', domains: ['memory'], topK: 5 },
      { records },
    );
    assert.deepEqual(res.hits.map((h) => h.id), ['rec-mem']);
    assert.deepEqual(res.hits[0]!.domains, ['memory']);
    assert.equal(res.filteredCounts.domainsFiltered, 3);
    assert.equal(res.filteredCounts.quarantined, 0);
  });

  it('ranks joint multi-domain recall with per-domain weights', async () => {
    const records: HybridCandidateRecord[] = [
      { id: 'rec-mem', text: 'streaming chunk scan ledger', domains: ['memory'] },
      { id: 'rec-biz', text: 'streaming chunk scan billing', domains: ['business'] },
    ];
    const base = await hybridRecall({ query: 'streaming chunk scan', topK: 5 }, { records });
    const prioritized = await hybridRecall(
      { query: 'streaming chunk scan', topK: 5, domainWeights: { memory: 2.0 } },
      { records },
    );
    assert.deepEqual(new Set(base.hits.map((h) => h.id)), new Set(['rec-mem', 'rec-biz']));
    assert.equal(base.hits[0]!.id, 'rec-biz'); // tie broken by id ascending
    assert.equal(prioritized.hits[0]!.id, 'rec-mem'); // memory weight lifts it to top
  });

  it('reports vectorDegraded and provider name when the vector lane degrades', async () => {
    const records: HybridCandidateRecord[] = [
      { id: 'rec-a', text: 'streaming chunk scan ledger', domains: ['memory'] },
    ];
    const failing: EmbeddingProvider = {
      name: 'ollama-offline',
      kind: 'ollama',
      dimensions: 128,
      async embed() { throw new Error('daemon offline'); },
    };
    const sidecar = VectorSidecarIndex.create(tmpdir(), {
      enabled: true,
      provider: failing,
      databasePath: ':memory:',
    });
    try {
      const res = await hybridRecall(
        { query: 'streaming chunk scan', topK: 5 },
        { records, vectorSidecar: sidecar },
      );
      assert.equal(res.vectorDegraded, true);
      assert.equal(res.vectorProvider, 'ollama-offline');
      assert.deepEqual(res.hits.map((h) => h.id), ['rec-a']);
    } finally {
      sidecar.close();
    }
  });

  it('tagged vector sidecar hits stay eligible for domain-filtered recall', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-s3-dom-'));
    tempDirs.push(root);
    const sidecar = VectorSidecarIndex.create(root, { enabled: true, provider: new HashProjectionEmbeddingProvider() });
    try {
      const records: HybridCandidateRecord[] = [
        { id: 'rec-vec', text: 'bilingual paraphrase streaming memory heap', domains: ['memory'] },
        { id: 'rec-plain', text: 'unrelated CSS spacing grid', domains: ['tools'] },
      ];
      await sidecar.upsert(records.map((r) => ({ id: r.id, text: r.text })));
      const res = await hybridRecall(
        { query: '避免把整个日志文件一次性装进内存', domains: ['memory'], topK: 5 },
        { records, vectorSidecar: sidecar },
      );
      assert.equal(res.hits.some((h) => h.id === 'rec-vec'), true);
      assert.equal(res.hits.some((h) => h.id === 'rec-plain'), false);
    } finally {
      sidecar.close();
    }
  });
});
