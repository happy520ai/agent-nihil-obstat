import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMemoryBrief } from '../../src/memory/brief.ts';
import type { AnchorSource } from '../../src/memory/anchor.ts';
import { extractSemanticSignals } from '../../src/memory/tokenizer.ts';
import {
  AutoDegradeEmbeddingProvider,
  createEmbeddingProvider,
  HashProjectionEmbeddingProvider,
  OllamaEmbeddingProvider,
  quantizeInt8,
  VectorSidecarIndex,
  type EmbeddingProvider,
} from '../../src/memory/vector-sidecar.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('S3-01 pluggable EmbeddingProvider & lightweight vector sidecar', () => {
  it('keeps the Brief module import graph free of vector sidecar/provider modules', () => {
    const briefSource = readFileSync(new URL('../../src/memory/brief.ts', import.meta.url), 'utf8');
    const surfaceBriefSource = readFileSync(new URL('../../src/surface/service-brief.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(briefSource, /vector-sidecar|EmbeddingProvider|Ollama/u);
    assert.doesNotMatch(surfaceBriefSource, /vector-sidecar|EmbeddingProvider|Ollama/u);
  });

  it('assembles Brief without importing or creating vector sidecar resources', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-brief-vector-isolation-'));
    tempDirs.push(root);
    const anchorSource: AnchorSource = {
      findSymbolById() { return undefined; },
      findSymbolByQualifiedName() { return undefined; },
      readFile() { return undefined; },
    };
    const brief = buildMemoryBrief({ notes: [], anchorSource });
    assert.ok(brief.knowledge);
    assert.equal(existsSync(VectorSidecarIndex.databasePath(root)), false);
    const briefSource = readFileSync(new URL('../../src/memory/brief.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(briefSource, /vector-sidecar|EmbeddingProvider|Ollama/u);
  });

  it('allocates zero SQLite files or memory when disabled', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-s3-vec-off-'));
    tempDirs.push(root);
    const sidecar = VectorSidecarIndex.create(root, { enabled: false });
    try {
      assert.equal(sidecar.enabled, false);
      assert.equal(await sidecar.upsert([{ id: '1', text: 'hello' }]), 0);
      const res = await sidecar.search('hello', 5);
      assert.equal(res.enabled, false);
      assert.equal(res.hits.length, 0);
      assert.equal(existsSync(VectorSidecarIndex.databasePath(root)), false);
    } finally {
      sidecar.close();
    }
  });

  it('matches bilingual paraphrases via quantized int8 sidecar ANN search', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-s3-vec-on-'));
    tempDirs.push(root);
    const sidecar = VectorSidecarIndex.create(root, { enabled: true, provider: new HashProjectionEmbeddingProvider() });
    try {
      await sidecar.upsert([
        { id: 'rec-stream', text: '使用 64KB 滑动窗口分块流式读取账本段，防止 V8 堆内存随历史体积线性膨胀' },
        { id: 'rec-stage', text: 'Untrusted model proposals must stay in TTL staging and never write directly to authoritative ledger facts' },
        { id: 'rec-unrelated', text: 'UI theme CSS spacing uses 8px grid tokens' },
      ]);
      const zhRes = await sidecar.search('避免把整个日志文件一次性装进内存', 3);
      assert.equal(zhRes.enabled, true);
      assert.equal(zhRes.degraded, false);
      assert.equal(zhRes.hits[0]!.id, 'rec-stream');

      const xlangRes = await sidecar.search('未核验模型草稿隔离机制', 3);
      assert.equal(xlangRes.hits[0]!.id, 'rec-stage');
    } finally {
      sidecar.close();
    }
  });

  it('degrades fail-safe when an external EmbeddingProvider throws or returns empty', async () => {
    const failingProvider: EmbeddingProvider = {
      name: 'failing',
      dimensions: 64,
      async embed() { throw new Error('provider offline'); },
    };
    const sidecar = VectorSidecarIndex.create(tmpdir(), {
      enabled: true,
      provider: failingProvider,
      databasePath: ':memory:',
    });
    try {
      const res = await sidecar.search('test', 5);
      assert.equal(res.degraded, true);
      assert.equal(res.hits.length, 0);
      assert.match(res.reason ?? '', /provider offline/);
      assert.equal((await sidecar.search('   ', 5)).hits.length, 0);
    } finally {
      sidecar.close();
    }
  });

  it('keeps an explicit Ollama provider without the auto-degrade wrapper when requested', () => {
    const provider = createEmbeddingProvider({ enabled: true, ollama: { dimensions: 4 }, autoDegrade: false });
    assert.ok(provider instanceof OllamaEmbeddingProvider);
    assert.equal(provider instanceof AutoDegradeEmbeddingProvider, false);
    assert.equal(createEmbeddingProvider({ enabled: true }), undefined);
  });

  it('returns an empty reconciliation result when disabled and a degraded result on sync provider failure', async () => {
    const disabled = VectorSidecarIndex.create(tmpdir(), { enabled: false });
    assert.deepEqual(await disabled.syncActive([{ id: 'x', text: 'x', contentDigest: 'x', active: true }]), {
      indexed: 0, removed: 0, active: 0, failed: false, degraded: false,
    });
    disabled.close();

    const provider: EmbeddingProvider = { name: 'throw-sync', dimensions: 2, async embed() { throw new Error('sync offline'); } };
    const sidecar = VectorSidecarIndex.create(tmpdir(), { enabled: true, provider, databasePath: ':memory:' });
    try {
      const report = await sidecar.syncActive([{ id: 'x', text: 'x', contentDigest: 'x', active: true }]);
      assert.equal(report.failed, true);
      assert.equal(report.degraded, true);
      assert.match(report.reason ?? '', /sync offline/);
    } finally { sidecar.close(); }
  });

  it('skips sidecar rows whose stored embedding dimensions differ from the query', async () => {
    let calls = 0;
    const provider: EmbeddingProvider = {
      name: 'dimension-switch',
      dimensions: 2,
      async embed(texts) {
        calls += 1;
        const size = calls === 1 ? 2 : 3;
        return texts.map(() => new Float32Array(size).fill(1));
      },
    };
    const sidecar = VectorSidecarIndex.create(tmpdir(), { enabled: true, provider, databasePath: ':memory:' });
    try {
      await sidecar.upsert([{ id: 'fact', text: 'stored fact' }]);
      const result = await sidecar.search('query', 5);
      assert.equal(result.degraded, false);
      assert.deepEqual(result.hits, []);
    } finally { sidecar.close(); }
  });

  it('returns degraded search for empty embeddings, empty query, zero topK, and a closed handle', async () => {
    const emptyProvider: EmbeddingProvider = { name: 'empty-vector', dimensions: 2, async embed() { return []; } };
    const sidecar = VectorSidecarIndex.create(tmpdir(), { enabled: true, provider: emptyProvider, databasePath: ':memory:' });
    const noQuery = await sidecar.search('   ', 1);
    assert.equal(noQuery.degraded, false);
    const noResults = await sidecar.search('query', 0);
    assert.equal(noResults.hits.length, 0);
    const empty = await sidecar.search('query', 5);
    assert.equal(empty.degraded, true);
    assert.equal(empty.reason, 'empty-embedding');
    sidecar.close();
    const closed = await sidecar.search('query', 1);
    assert.equal(closed.degraded, true);
    assert.match(closed.reason ?? '', /closed/);
  });

  it('reconciles active records incrementally and removes deactivated vectors from search', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-s3-sync-'));
    tempDirs.push(root);
    let embedCalls = 0;
    const provider: EmbeddingProvider = {
      name: 'counting-test-provider',
      dimensions: 64,
      kind: 'ollama',
      async embed(texts) {
        embedCalls += 1;
        return new HashProjectionEmbeddingProvider(64).embed(texts);
      },
    };
    const sidecar = VectorSidecarIndex.create(root, { enabled: true, provider });
    const active = { id: 'active:one', text: 'orchidkey semantic record', contentDigest: 'a'.repeat(64), active: true };
    try {
      const first = await sidecar.syncActive([active]);
      assert.equal(first.indexed, 1);
      assert.equal(first.active, 1);
      assert.equal(embedCalls, 1);
      const repeat = await sidecar.syncActive([active]);
      assert.equal(repeat.indexed, 0, 'unchanged digest must skip embedding');
      assert.equal(embedCalls, 1);
      const removed = await sidecar.syncActive([]);
      assert.equal(removed.removed, 1);
      assert.equal(removed.active, 0);
      assert.equal((await sidecar.search('orchidkey', 5)).hits.length, 0, 'inactive record must not be searchable');
    } finally {
      sidecar.close();
    }
  });

  it('fails degraded without opening a database when vector is enabled but provider/weights are absent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-s3-no-provider-'));
    tempDirs.push(root);
    const sidecar = VectorSidecarIndex.create(root, { enabled: true });
    try {
      assert.equal(sidecar.enabled, true);
      assert.equal(sidecar.providerAvailable, false);
      const sync = await sidecar.syncActive([
        { id: 'fact:one', text: 'private fixture fact', contentDigest: 'b'.repeat(64), active: true },
      ]);
      assert.equal(sync.failed, true);
      assert.equal(sync.degraded, true);
      assert.match(sync.reason ?? '', /no embedding provider configured/);
      const result = await sidecar.search('paraphrase', 5);
      assert.equal(result.degraded, true);
      assert.equal(result.enabled, true);
      assert.match(result.reason ?? '', /no embedding provider configured/);
      assert.equal(existsSync(VectorSidecarIndex.databasePath(root)), false, 'missing weights must not create a sidecar DB');
    } finally {
      sidecar.close();
    }
  });

  it('validates provider dimension bounds, normalization, and int8 quantization', async () => {
    assert.throws(() => new HashProjectionEmbeddingProvider(8), RangeError);
    const provider = new HashProjectionEmbeddingProvider(64);
    const [vec, empty] = await provider.embed(['hello', '']);
    const q = quantizeInt8(vec!);
    assert.equal(q.q.length, 64);
    const zero = quantizeInt8(new Float32Array(4));
    assert.equal(zero.scale, 1);
    assert.equal(zero.q.length, 4);
    assert.equal(empty?.every((value) => value === 0), true);
    assert.ok(extractSemanticSignals('中文分词流式内存').includes('concept:memory_heap'));

    const emptyProvider: EmbeddingProvider = { name: 'empty', dimensions: 2, async embed() { return []; } };
    const auto = new AutoDegradeEmbeddingProvider(emptyProvider, { name: 'fallback', dimensions: 2, async embed() { return [new Float32Array([1, 0])]; } });
    assert.equal((await auto.embed(['query'])).length, 1);
    assert.equal(auto.lastFailure?.kind, 'empty');
  });

  it('OllamaEmbeddingProvider posts batched /api/embed to loopback only and parses responses', async () => {
    const calls: string[] = [];
    const fetchImpl = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls.push(String(url));
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[]; model: string };
      const vecs = body.input.map(() => new Array(512).fill(0.5));
      return new Response(JSON.stringify({ embeddings: vecs }), { status: 200 });
    };
    const provider = new OllamaEmbeddingProvider({ baseUrl: 'http://localhost:11434', model: 'bge-m3', dimensions: 512, fetchImpl: fetchImpl as typeof fetch });
    const [vec] = await provider.embed(['hello', 'world']);
    assert.equal(vec!.length, 512);
    assert.equal(calls[0], 'http://localhost:11434/api/embed');
  });

  it('OllamaEmbeddingProvider rejects non-loopback baseUrl before any I/O and validates option bounds', () => {
    assert.throws(() => new OllamaEmbeddingProvider({ baseUrl: 'http://evil.example.com' }), RangeError);
    assert.throws(() => new OllamaEmbeddingProvider({ baseUrl: 'not-a-url' }), RangeError);
    assert.throws(() => new OllamaEmbeddingProvider({ dimensions: 0 }), RangeError);
    assert.throws(() => new OllamaEmbeddingProvider({ timeoutMs: 0 }), RangeError);
    assert.throws(() => new OllamaEmbeddingProvider({ batchSize: 0 }), RangeError);
  });

  it('OllamaEmbeddingProvider classifies HTTP, JSON, batch, shape, and value errors', async () => {
    const httpErr = async () => new Response('boom', { status: 500 });
    const p1 = new OllamaEmbeddingProvider({ fetchImpl: httpErr as typeof fetch });
    await assert.rejects(() => p1.embed(['x']), (e: unknown) => e instanceof Error && /Ollama HTTP 500/.test(e.message));

    const malformed = async () => new Response('{not-json', { status: 200 });
    const malformedProvider = new OllamaEmbeddingProvider({ dimensions: 2, fetchImpl: malformed as typeof fetch });
    await assert.rejects(() => malformedProvider.embed(['x']), SyntaxError);

    const incomplete = async () => new Response(JSON.stringify({ embeddings: [] }), { status: 200 });
    const incompleteProvider = new OllamaEmbeddingProvider({ dimensions: 2, fetchImpl: incomplete as typeof fetch });
    await assert.rejects(() => incompleteProvider.embed(['x']), /missing embeddings array/);

    const missingArray = async () => new Response(JSON.stringify({ embeddings: 'bad' }), { status: 200 });
    const missingProvider = new OllamaEmbeddingProvider({ dimensions: 2, fetchImpl: missingArray as typeof fetch });
    await assert.rejects(() => missingProvider.embed(['x']), /missing embeddings array/);
    const nullPayload = async () => new Response('null', { status: 200 });
    const nullProvider = new OllamaEmbeddingProvider({ dimensions: 2, fetchImpl: nullPayload as typeof fetch });
    await assert.rejects(() => nullProvider.embed(['x']), /missing embeddings array/);

    const wrongLength = async () => new Response(JSON.stringify({ embeddings: [[1, 2, 3]] }), { status: 200 });
    const wrongLengthProvider = new OllamaEmbeddingProvider({ dimensions: 2, fetchImpl: wrongLength as typeof fetch });
    await assert.rejects(() => wrongLengthProvider.embed(['x']), /dimension mismatch/);

    const badType = async () => new Response(JSON.stringify({ embeddings: [['a', 1]] }), { status: 200 });
    const badTypeProvider = new OllamaEmbeddingProvider({ dimensions: 2, fetchImpl: badType as typeof fetch });
    await assert.rejects(() => badTypeProvider.embed(['x']), /non-finite/);

    assert.deepEqual(await missingProvider.embed([]), [], 'empty batch should not call the provider');
  });

  it('AutoDegradeEmbeddingProvider falls back to hash projection on failure and marks degraded search', async () => {
    const offlineFetch = async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:11434');
    };
    const offline = new OllamaEmbeddingProvider({
      dimensions: 128,
      fetchImpl: offlineFetch as typeof fetch,
      timeoutMs: 500,
    });
    const wrapper = new AutoDegradeEmbeddingProvider(offline);
    const vecs = await wrapper.embed(['内存泄漏排查']);
    assert.equal(vecs.length, 1);
    assert.equal(vecs[0]!.length, wrapper.dimensions);
    assert.equal(wrapper.lastFailure !== null, true);
    assert.equal(wrapper.kind, 'ollama');

    const sidecar = VectorSidecarIndex.create(tmpdir(), {
      enabled: true,
      provider: wrapper,
      databasePath: ':memory:',
    });
    try {
      await sidecar.upsert([{ id: 'rec-1', text: '内存泄漏排查' }]);
      const res = await sidecar.search('内存泄漏', 3);
      assert.equal(res.degraded, true);
      assert.equal(res.hits.length, 1);
      assert.equal(res.provider, wrapper.name);
      assert.match(res.reason ?? '', /degraded-to-hash-projection/);
    } finally {
      sidecar.close();
    }
  });

  it('AutoDegradeEmbeddingProvider stays silent-OK when primary succeeds', async () => {
    const okFetch = async () => new Response(JSON.stringify({ embeddings: [[0.1, 0.2]] }), { status: 200 });
    const primary = new OllamaEmbeddingProvider({ dimensions: 2, fetchImpl: okFetch as typeof fetch });
    const wrapper = new AutoDegradeEmbeddingProvider(primary);
    const vecs = await wrapper.embed(['x']);
    const first = vecs[0]?.[0] ?? 0;
    assert.ok(Math.abs(first - 0.1) < 1e-6);
    assert.equal(wrapper.lastFailure, null);
  });

  it('createEmbeddingProvider wires ollama options into an auto-degrading provider', () => {
    const p = createEmbeddingProvider({
      enabled: true,
      ollama: { baseUrl: 'http://127.0.0.1:11434', model: 'bge-m3', dimensions: 1024 },
    });
    assert.ok(p instanceof AutoDegradeEmbeddingProvider);
    assert.equal(p.kind, 'ollama');
    assert.equal(p.dimensions, 1024);

    const explicitProvider = new HashProjectionEmbeddingProvider(64);
    const explicit = createEmbeddingProvider({ enabled: true, provider: explicitProvider });
    assert.equal(explicit, explicitProvider);
  });
});
