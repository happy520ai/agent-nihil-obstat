import { redactSecrets } from '../../src/gate/evidence.ts';

/**
 * Standalone micro-benchmark demonstrating quadratic backtracking in
 * `SECRET_ASSIGNMENT` (`src/gate/evidence.ts`) on long unbroken ASCII inputs
 * (threat model gap T3-G2).
 *
 * Kept separate from `test/redteam/s6-threat-model-repro.test.ts` so CI never
 * depends on wall-clock timing thresholds.
 */
const SIZES = [2_000, 10_000, 20_000, 40_000] as const;

// Warm up V8 / RegExp engine.
redactSecrets('a'.repeat(500));

const samples = SIZES.map((length) => {
  const input = 'a'.repeat(length);
  const start = performance.now();
  const output = redactSecrets(input);
  const elapsedMs = Number((performance.now() - start).toFixed(2));
  return { length, elapsedMs, unchanged: output.length === input.length };
});

const base = samples[0]!;
const ratios = samples.map((sample) => ({
  length: sample.length,
  elapsedMs: sample.elapsedMs,
  sizeRatio: Number((sample.length / base.length).toFixed(1)),
  timeRatio: base.elapsedMs > 0 ? Number((sample.elapsedMs / base.elapsedMs).toFixed(1)) : null,
}));

console.log(JSON.stringify({
  benchmark: 'T3-G2 redactSecrets ReDoS scaling',
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  samples: ratios,
}, null, 2));
