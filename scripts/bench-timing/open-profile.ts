import { performance } from 'node:perf_hooks';
import { resolveProjectScan } from '../../src/core/project-scan.ts';
import { GraphStore } from '../../src/structure/store.ts';

const projectRoot = process.argv[2]!;
if (!projectRoot) { console.error('Usage: node scripts/bench-timing/open-profile.ts <project-root>'); process.exit(1); }

async function main() {
  const scan = await resolveProjectScan({ startRoot: projectRoot, allowMissingPmRoot: true });
  const warm = await GraphStore.open(projectRoot, { scan });
  await warm.build();
  warm.close();

  const t0 = performance.now();
  const store = await GraphStore.open(projectRoot, { scan, briefMode: true });
  const t1 = performance.now();
  const outcome = await store.ensureFresh();
  const t2 = performance.now();
  const brief = store.briefSnapshot();
  const t3 = performance.now();
  store.close();

  console.log(JSON.stringify({
    openMs: Math.round(t1 - t0),
    ensureFreshMs: Math.round(t2 - t1),
    briefSnapshotMs: Math.round(t3 - t2),
    totalMs: Math.round(t3 - t0),
    cache: outcome.cache,
    files: outcome.files,
    symbols: brief.symbols.length,
  }, null, 2));
}
main().catch((e) => { console.error(e); process.exit(1); });
