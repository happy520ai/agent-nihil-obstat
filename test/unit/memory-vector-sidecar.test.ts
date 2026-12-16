import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractSemanticSignals } from '../../src/memory/tokenizer.ts';
import { HashProjectionEmbeddingProvider, quantizeInt8, VectorSidecarIndex, type EmbeddingProvider } from '../../src/memory/vector-sidecar.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('S3-01 pluggable EmbeddingProvider & lightweight vector sidecar', () => {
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
    const sidecar = VectorSidecarIndex.create(root, { enabled: true });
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

  it('validates provider dimension bounds and int8 quantization round-trip', async () => {
    assert.throws(() => new HashProjectionEmbeddingProvider(8), RangeError);
    const provider = new HashProjectionEmbeddingProvider(64);
    const [vec] = await provider.embed(['hello']);
    const q = quantizeInt8(vec!);
    assert.equal(q.q.length, 64);
    assert.ok(extractSemanticSignals('中文分词流式内存').includes('concept:memory_heap'));
  });
});
