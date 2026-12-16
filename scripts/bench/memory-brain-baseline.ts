import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, release, tmpdir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isDirectInvocation } from '../../src/core/paths.ts';
import { replayLedger } from '../../src/ledger/replay.ts';
import { viewDigest } from '../../src/ledger/views.ts';
import { ANCHOR_PROBE_REQUEST_SCHEMA_VERSION, type AnchorProbeRequest, type AnchorProbeSnapshot } from '../../src/memory/probe-contract.ts';
import { ProjectedProbeStore } from '../../src/memory/probe-store.ts';
import { probe } from '../../src/memory/probe.ts';
import { HistoryStore } from '../../src/memory/store.ts';
import { brief } from '../../src/surface/service.ts';
import {
  buildBilingualRecallBenchmark,
  CORPUS_SCALE_COUNTS,
  type CorpusScaleName,
  type RecallCategory,
  writeSyntheticLedgerDirectory,
} from './memory-brain-corpus.ts';

export interface ScaleBaselineMetrics {
  readonly scale: string;
  readonly eventCount: number;
  readonly segmentFiles: number;
  readonly ledgerBytes: number;
  readonly replayMs: number;
  readonly storeBuildMs: number;
  readonly probeLatencyMs: {
    readonly iterations: number;
    readonly p50: number;
    readonly p95: number;
    readonly p99: number;
  };
  readonly briefColdMs: number;
  readonly memoryBytes: {
    readonly rssBefore: number;
    readonly rssAfterReplay: number;
    readonly rssAfterStore: number;
    readonly heapBefore: number;
    readonly heapAfterReplay: number;
    readonly heapAfterStore: number;
  };
}

export interface RecallBaselineMetrics {
  readonly totalCases: number;
  readonly recallAt5: number;
  readonly hits: number;
  readonly forbiddenLeakCount: number;
  readonly byCategory: Readonly<Record<RecallCategory, { readonly cases: number; readonly hits: number; readonly forbiddenLeaks: number }>>;
}

export interface MemoryBrainBaselineReport {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly environment: {
    readonly node: string;
    readonly platform: string;
    readonly arch: string;
    readonly release: string;
    readonly cpuCount: number;
    readonly totalMemBytes: number;
  };
  readonly scales: readonly ScaleBaselineMetrics[];
  readonly lexicalRecall: RecallBaselineMetrics;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number((sorted[idx] ?? 0).toFixed(3));
}

function makeSnapshot(ledgerDigest: string): AnchorProbeSnapshot {
  const rev = createHash('sha256').update(`rev:${ledgerDigest}`).digest('hex');
  return {
    project_scope: 's0-baseline',
    ledger_digest: ledgerDigest,
    graph_revision: rev,
    source_fingerprint: null,
    connected_digest: null,
  };
}

function makeProbeRequest(idx: number): AnchorProbeRequest {
  return {
    schema_version: ANCHOR_PROBE_REQUEST_SCHEMA_VERSION,
    request_id: `s0-req-${idx}`,
    project_scope: 's0-baseline',
    root: '.',
    temporal_mode: 'CURRENT',
    required_facts: [`bench.ledger.streaming.${idx % 32}`],
    budget: { max_candidates: 16, max_nodes: 12, max_depth: 3 },
  };
}

function initTempGitProject(root: string): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 's0-bench-fixture', version: '0.0.1' }));
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'index.ts'), 'export const s0Fixture = 1;\n');
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'bench@example.invalid'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Bench'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

export async function measureScaleBaseline(
  scaleLabel: string,
  eventCount: number,
  options: { readonly probeIterations?: number; readonly seed?: number } = {},
): Promise<ScaleBaselineMetrics> {
  const probeIterations = options.probeIterations ?? 20;
  const seed = options.seed ?? 20261213;
  const workRoot = mkdtempSync(join(tmpdir(), `ano-s0-scale-${scaleLabel}-`));
  try {
    initTempGitProject(workRoot);
    const ledgerDir = join(workRoot, '.ano', 'ledger');
    const written = writeSyntheticLedgerDirectory(ledgerDir, { eventCount, seed, segmentCount: 4 });

    const memBefore = process.memoryUsage();
    const t0 = performance.now();
    const replayed = replayLedger(ledgerDir);
    const replayMs = Number((performance.now() - t0).toFixed(3));
    const memAfterReplay = process.memoryUsage();

    const digest = viewDigest(replayed.entries);
    const snapshot = makeSnapshot(digest);
    const t1 = performance.now();
    const store = ProjectedProbeStore.create(replayed.entries, snapshot);
    const storeBuildMs = Number((performance.now() - t1).toFixed(3));
    const memAfterStore = process.memoryUsage();

    const probeLatencies: number[] = [];
    try {
      for (let i = 0; i < probeIterations; i += 1) {
        const req = makeProbeRequest(i);
        const pStart = performance.now();
        const res = probe(req, store, { now: '2026-12-13T00:00:00.000Z' });
        if (res.execution_status === 'FAILED') throw new Error(`probe failed: ${res.execution_status}`);
        probeLatencies.push(performance.now() - pStart);
      }
    } finally {
      store.close();
    }

    const bStart = performance.now();
    await brief(workRoot, { context_budget: 2000 });
    const briefColdMs = Number((performance.now() - bStart).toFixed(3));

    return {
      scale: scaleLabel,
      eventCount,
      segmentFiles: written.segmentFiles.length,
      ledgerBytes: written.totalBytes,
      replayMs,
      storeBuildMs,
      probeLatencyMs: {
        iterations: probeIterations,
        p50: percentile(probeLatencies, 50),
        p95: percentile(probeLatencies, 95),
        p99: percentile(probeLatencies, 99),
      },
      briefColdMs,
      memoryBytes: {
        rssBefore: memBefore.rss,
        rssAfterReplay: memAfterReplay.rss,
        rssAfterStore: memAfterStore.rss,
        heapBefore: memBefore.heapUsed,
        heapAfterReplay: memAfterReplay.heapUsed,
        heapAfterStore: memAfterStore.heapUsed,
      },
    };
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
}

export function measureLexicalRecallBaseline(): RecallBaselineMetrics {
  const workRoot = mkdtempSync(join(tmpdir(), 'ano-s0-recall-'));
  try {
    const suite = buildBilingualRecallBenchmark();
    const store = HistoryStore.open(workRoot);
    const unitHash = createHash('sha256').update(JSON.stringify(suite.transcripts)).digest('hex');
    try {
      store.indexUnit(
        {
          provider: 'bench-synthetic',
          unitId: 'u-01',
          sourcePath: 'bench/sessions.jsonl',
          sessionId: 'sess-bench-1',
          title: 'S0 Bilingual Benchmark',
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

      const categories: Record<RecallCategory, { cases: number; hits: number; forbiddenLeaks: number }> = {
        exact_lexical: { cases: 0, hits: 0, forbiddenLeaks: 0 },
        synonym_paraphrase: { cases: 0, hits: 0, forbiddenLeaks: 0 },
        cross_language: { cases: 0, hits: 0, forbiddenLeaks: 0 },
        stale_anchored: { cases: 0, hits: 0, forbiddenLeaks: 0 },
        superseded_history: { cases: 0, hits: 0, forbiddenLeaks: 0 },
      };

      let totalHits = 0;
      let totalForbiddenLeaks = 0;

      for (const item of suite.cases) {
        const res = store.recall({ keyword: item.query, limit: 5 });
        const topIds = new Set(res.hits.map((h) => h.id));
        const cat = categories[item.category];
        cat.cases += 1;

        const hasLeak = item.forbiddenRecordIds.some((id) => topIds.has(id));
        if (hasLeak) {
          cat.forbiddenLeaks += 1;
          totalForbiddenLeaks += 1;
        }
        const hit = item.expectedRecordIds.length === 0
          ? !hasLeak
          : item.expectedRecordIds.every((id) => topIds.has(id)) && !hasLeak;
        if (hit) {
          cat.hits += 1;
          totalHits += 1;
        }
      }

      return {
        totalCases: suite.cases.length,
        recallAt5: Number((totalHits / Math.max(1, suite.cases.length)).toFixed(4)),
        hits: totalHits,
        forbiddenLeakCount: totalForbiddenLeaks,
        byCategory: categories,
      };
    } finally {
      store.close();
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
}

export async function runMemoryBrainBaseline(
  scales: readonly CorpusScaleName[] = ['1k', '10k'],
): Promise<MemoryBrainBaselineReport> {
  const scaleResults: ScaleBaselineMetrics[] = [];
  for (const scale of scales) {
    scaleResults.push(await measureScaleBaseline(scale, CORPUS_SCALE_COUNTS[scale]));
  }
  const lexicalRecall = measureLexicalRecallBaseline();
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: platform(),
      arch: arch(),
      release: release(),
      cpuCount: cpus().length,
      totalMemBytes: totalmem(),
    },
    scales: scaleResults,
    lexicalRecall,
  };
}

if (isDirectInvocation(process.argv[1], import.meta.url)) {
  const args = process.argv.slice(2);
  let outPath = resolve('docs/evidence/s0-memory-brain-baseline.json');
  let scales: CorpusScaleName[] = ['1k', '10k', '100k'];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--out' && args[i + 1]) outPath = resolve(args[++i]!);
    else if (args[i] === '--scales' && args[i + 1]) {
      scales = args[++i]!.split(',').filter((s): s is CorpusScaleName => s === '1k' || s === '10k' || s === '100k');
    }
  }
  const report = await runMemoryBrainBaseline(scales);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({ outPath, scales: report.scales.map((s) => ({ scale: s.scale, replayMs: s.replayMs, briefColdMs: s.briefColdMs, probeP50: s.probeLatencyMs.p50 })), lexicalRecall: report.lexicalRecall }, null, 2));
}
