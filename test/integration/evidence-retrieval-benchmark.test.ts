import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runEvidenceRetrievalBenchmark, runRepeatabilityCheck } from '../../scripts/bench/evidence-retrieval.ts';

const script = fileURLToPath(new URL('../../scripts/bench/evidence-retrieval.ts', import.meta.url));
const CONFIGS = ['bm25-fts-only', 'hybrid-rrf', 'rrf-expansion', 'rrf-judge-expansion'] as const;
type ConfigName = (typeof CONFIGS)[number];

test('M42-05 T-276 evidence-retrieval benchmark: four configs over one synthetic corpus', { timeout: 180_000 }, async () => {
  const run = await runEvidenceRetrievalBenchmark();

  // Common exact corpus / query / gold: every config scores the same manifest questions.
  assert.equal(run.configs.length, 4);
  for (const config of run.configs) {
    assert.ok(CONFIGS.includes(config.config as ConfigName), `unexpected config ${String(config.config)}`);
    assert.equal(config.totalQuestions, run.configs[0]!.totalQuestions);
    assert.equal(config.totalQuestions > 0, true);
  }
  const questions = run.configs[0]!.perQuestion.map((q) => q.question);
  for (const config of run.configs.slice(1)) {
    assert.deepEqual(config.perQuestion.map((q) => q.question), questions, 'configs must score the same questions');
    assert.deepEqual(config.perQuestion.map((q) => q.goldSliceIds), run.configs[0]!.perQuestion.map((q) => q.goldSliceIds), 'configs must score the same gold sets');
  }

  // Index provenance: deterministic rebuild over the synthetic manifest only.
  assert.equal(run.index.sliceCount > 0, true);
  assert.equal(run.index.sourceCount > 0, true);
  assert.equal(run.index.storageBytes > 0, true);
  assert.ok(run.index.buildMs >= 0);

  // Cost proxy: everything is local, so cost is 0 and pricing is "none" — no
  // monetary pricing is fabricated anywhere in this benchmark.
  assert.equal(run.cost.local, true);
  assert.equal(run.cost.cost, 0);
  assert.equal(run.cost.pricing, 'none');
  assert.equal(run.judgeProvider, 'local-rule');

  // Judge accounting: config a (FTS-only) never calls a judge; config d uses the
  // real local rule judge; expansion configs call more judges than the single-round hybrid.
  const byName = new Map(run.configs.map((config) => [config.config, config]));
  assert.equal(byName.get('bm25-fts-only')!.judgeCalls, 0);
  assert.ok(byName.get('hybrid-rrf')!.judgeCalls > 0);
  assert.ok(byName.get('rrf-judge-expansion')!.judgeCalls > 0);
  assert.ok(byName.get('rrf-expansion')!.judgeCalls >= byName.get('hybrid-rrf')!.judgeCalls);

  // Ablation signal: expansion must beat the single-round hybrid on
  // allEvidence@10 (the designed q12 second-hop pair is only reachable after
  // one evidence-guided expansion hop).
  const hybrid = byName.get('hybrid-rrf')!;
  const expansion = byName.get('rrf-expansion')!;
  assert.ok(expansion.allEvidenceAt10 > hybrid.allEvidenceAt10, `expansion ${expansion.allEvidenceAt10} should beat hybrid ${hybrid.allEvidenceAt10}`);

  // Metrics are bounded and well-formed.
  for (const config of run.configs) {
    assert.ok(config.recallAt5 >= 0 && config.recallAt5 <= 1);
    assert.ok(config.recallAt10 >= 0 && config.recallAt10 <= 1);
    assert.ok(config.mrr >= 0 && config.mrr <= 1);
    assert.ok(config.allEvidenceAt10 >= 0 && config.allEvidenceAt10 <= 1);
    assert.ok(config.latencyMs.p50 >= 0);
    assert.ok(config.latencyMs.p95 >= config.latencyMs.p50);
  }
});

test('M42-05 T-276 benchmark is deterministic across runs (stable metrics)', { timeout: 180_000 }, async () => {
  const repeatability = await runRepeatabilityCheck();
  assert.equal(repeatability.repeatable, true, `stable metrics differ between runs (digestA ${repeatability.digestA} vs digestB ${repeatability.digestB})`);
  assert.equal(repeatability.digestA.length, 64);
});

test('M42-05 T-276 synthetic corpus manifest is intact and synthetic-only', { timeout: 60_000 }, () => {
  const manifestPath = fileURLToPath(new URL('../../test/fixtures/evidence-retrieval/manifest.json', import.meta.url));
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    synthetic: boolean;
    schemaVersion: number;
    sources: readonly { readonly source_ref: string; readonly slices: readonly { readonly slice_id: string; readonly text: string }[] }[];
    questions: readonly { readonly id: string; readonly gold_slice_ids: readonly string[] }[];
    hashes: { readonly slices: Record<string, string>; readonly manifest: string };
  };
  assert.equal(manifest.synthetic, true, 'the benchmark corpus must be synthetic');
  assert.equal(manifest.schemaVersion, 1);
  assert.ok(manifest.sources.length > 0 && manifest.questions.length > 0);
  // No real business database is ever referenced: every source is a fixture:// ref.
  for (const source of manifest.sources) {
    assert.ok(source.source_ref.startsWith('fixture://'), `source_ref must be a synthetic fixture ref, got ${source.source_ref}`);
  }
  // Hashed manifest integrity: slice digests and the manifest self-hash bind the corpus.
  assert.ok(Object.keys(manifest.hashes.slices).length >= manifest.sources.reduce((sum, s) => sum + s.slices.length, 0));
  assert.match(manifest.hashes.manifest, /^[a-f0-9]{64}$/u);
});

test('M42-05 T-276 CLI writes the evidence artifact without external services', { timeout: 180_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), 'ano-m42-t276-'));
  try {
    const outPath = join(root, 'm42-evidence-retrieval.json');
    const result = spawnSync(process.execPath, [script, '--out', outPath], { encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 * 1024 });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const data = JSON.parse(readFileSync(outPath, 'utf8')) as {
      schemaVersion: number;
      environment: { readonly node: string; readonly platform: string; readonly arch: string; readonly commit: string | null };
      repeatability: { readonly repeatable: boolean };
      run: { readonly cost: { readonly local: boolean; readonly cost: number; readonly pricing: string }; readonly index: { readonly sliceCount: number } };
    };
    assert.equal(data.schemaVersion, 1);
    assert.equal(data.repeatability.repeatable, true);
    assert.equal(data.run.cost.local, true);
    assert.equal(data.run.cost.cost, 0);
    assert.equal(data.run.cost.pricing, 'none');
    assert.ok(data.run.index.sliceCount > 0);
    // Run metadata is recorded: Node version, platform, arch and the git commit when available.
    assert.match(data.environment.node, /^v\d+\.\d+\.\d+/u);
    assert.ok(data.environment.platform.length > 0);
    assert.ok(data.environment.arch.length > 0);
    assert.ok(data.environment.commit === null || /^[a-f0-9]{40}$/u.test(data.environment.commit));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
