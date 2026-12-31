import { performance } from 'node:perf_hooks';
import { resolveProjectScan } from '../../src/core/project-scan.ts';
import { GraphStore } from '../../src/structure/store.ts';

/**
 * T-271 hot-open + ensureFresh timing on a real project.
 * Measures: open -> ensureFresh -> briefSnapshot (lightweight path).
 * Run: node --import tsx scripts/bench-timing/hot-open-brief.ts <project-root>
 */

const projectRoot = process.argv[2];
if (!projectRoot) {
  console.error('Usage: node --import tsx scripts/bench-timing/hot-open-brief.ts <project-root>');
  process.exit(1);
}

const resolvedRoot = projectRoot.replace(/\\/g, '/');

async function main(projectRoot: string) {
  const scan = await resolveProjectScan({ startRoot: projectRoot, allowMissingPmRoot: true });
  console.log(`Scan resolved: ${scan.sourceRoots.length} source roots, gitRoot=${scan.gitRoot}`);

  // Warm up: first open + build to create the cache
  const warmStore = await GraphStore.open(projectRoot, { scan });
  await warmStore.build();
  const warmFiles = Object.keys(warmStore.snapshot().files).length;
  const warmSymbols = warmStore.snapshot().symbols.length;
  warmStore.close();
  console.log(`Warm build: ${warmFiles} files, ${warmSymbols} symbols`);

  // Hot-open path: open + ensureFresh (should be cache hit)
  const iterations = 5;
  const openMs: number[] = [];
  const ensureFreshMs: number[] = [];
  const briefSnapshotMs: number[] = [];
  let lastOutcome: { cache: string; status: string; files: number } | undefined;

  for (let i = 0; i < iterations; i++) {
    let t0 = performance.now();
    const store = await GraphStore.open(projectRoot, { scan, briefMode: true });
    const openTime = performance.now() - t0;

    t0 = performance.now();
    const outcome = await store.ensureFresh();
    const ensureFreshTime = performance.now() - t0;

    t0 = performance.now();
    const brief = store.briefSnapshot();
    const briefSnapshotTime = performance.now() - t0;

    openMs.push(openTime);
    ensureFreshMs.push(ensureFreshTime);
    briefSnapshotMs.push(briefSnapshotTime);
    lastOutcome = { cache: outcome.cache, status: outcome.status, files: outcome.files };
    store.close();
  }

  function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
  }

  const totalHotOpen = openMs.map((o, i) => o + ensureFreshMs[i]! + briefSnapshotMs[i]!);
  console.log(JSON.stringify({
    project: resolvedRoot,
    iterations,
    warm: { files: warmFiles, symbols: warmSymbols },
    cache: lastOutcome?.cache,
    status: lastOutcome?.status,
    timings: {
      open: { median: median(openMs), values: openMs.map((v) => Math.round(v * 100) / 100) },
      ensureFresh: { median: median(ensureFreshMs), values: ensureFreshMs.map((v) => Math.round(v * 100) / 100) },
      briefSnapshot: { median: median(briefSnapshotMs), values: briefSnapshotMs.map((v) => Math.round(v * 100) / 100) },
      totalHotOpen: { median: median(totalHotOpen), values: totalHotOpen.map((v) => Math.round(v * 100) / 100) },
    },
    target: '~80ms',
    withinTarget: median(totalHotOpen) <= 80,
  }, null, 2));
}

main(projectRoot).catch((error) => {
  console.error(error);
  process.exit(1);
});
