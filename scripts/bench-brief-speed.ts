#!/usr/bin/env node
/**
 * Repeatable ADR-018 S3 speed measurement for `brief`.
 *
 * Clones the current repository into isolated temporary directories so each
 * cold run starts with no `.ano/` cache, then measures warm runs on the same
 * clone. Reports cold median/max (gate <= 10,000 ms), warm p50/p95/max
 * (gate <= 500 ms), cold phase breakdown, and graph snapshot identity.
 *
 * Usage:
 *   node scripts/bench-brief-speed.ts [--cold 3] [--warm 20] [--check]
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '../src/ledger/event.ts';
import { GraphStore } from '../src/structure/store.ts';
import { brief } from '../src/surface/service.ts';

const COLD_GATE_MS = 10_000;
const WARM_P95_GATE_MS = 500;

function intFlag(argv: readonly string[], name: string, fallback: number): number {
  const index = argv.indexOf(name);
  if (index < 0 || argv[index + 1] === undefined) return fallback;
  const parsed = Number(argv[index + 1]);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[index]!;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : Number(((sorted[mid - 1]! + sorted[mid]!) / 2).toFixed(1));
}

async function cloneRepo(sourceRoot: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano-brief-speed-'));
  execFileSync('git', ['clone', '--quiet', '--no-hardlinks', sourceRoot, root], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return root;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const coldRuns = intFlag(argv, '--cold', 3);
  const warmRuns = intFlag(argv, '--warm', 20);
  const enforceGate = argv.includes('--check');
  const sourceRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

  const coldMs: number[] = [];
  let lastColdPhases: Array<{ phase: string; ms: number }> = [];
  let snapshotSummary: { revision: string; canonicalSha256: string; files: number; symbols: number; edges: number; calls: number } | undefined;
  const warmMs: number[] = [];

  for (let run = 0; run < coldRuns; run += 1) {
    const cloneRoot = await cloneRepo(sourceRoot);
    const keepForWarm = run === coldRuns - 1;
    try {
      const phases: Array<{ phase: string; ms: number }> = [];
      const started = performance.now();
      await brief(cloneRoot, {}, {
        phaseTrace: (event) => {
          phases.push({ phase: event.phase, ms: Number((event.endedMs - event.startedMs).toFixed(1)) });
        },
      });
      const elapsed = Number((performance.now() - started).toFixed(1));
      coldMs.push(elapsed);
      lastColdPhases = phases;

      if (keepForWarm) {
        const store = await GraphStore.open(cloneRoot);
        try {
          const snapshot = store.snapshot();
          snapshotSummary = {
            revision: snapshot.revision,
            canonicalSha256: createHash('sha256').update(canonicalJson(snapshot)).digest('hex'),
            files: Object.keys(snapshot.files).length,
            symbols: snapshot.symbols.length,
            edges: snapshot.edges.length,
            calls: snapshot.calls?.length ?? 0,
          };
        } finally { store.close(); }

        for (let warm = 0; warm < warmRuns; warm += 1) {
          const warmStart = performance.now();
          await brief(cloneRoot);
          warmMs.push(Number((performance.now() - warmStart).toFixed(1)));
        }
      }
    } finally {
      await rm(cloneRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  const coldMedianMs = median(coldMs);
  const coldMaxMs = Math.max(...coldMs);
  const warmP50Ms = percentile(warmMs, 0.5);
  const warmP95Ms = percentile(warmMs, 0.95);
  const warmMaxMs = Math.max(...warmMs);

  const report = {
    schema: 'ano.brief-speed.v1',
    measuredAt: new Date().toISOString(),
    node: process.versions.node,
    platform: `${process.platform}/${process.arch}`,
    cold: {
      runs: coldRuns,
      ms: coldMs,
      medianMs: coldMedianMs,
      maxMs: coldMaxMs,
      gateMs: COLD_GATE_MS,
      pass: coldMedianMs <= COLD_GATE_MS && coldMaxMs <= COLD_GATE_MS,
      lastPhases: lastColdPhases,
    },
    warm: {
      runs: warmRuns,
      ms: warmMs,
      p50Ms: warmP50Ms,
      p95Ms: warmP95Ms,
      maxMs: warmMaxMs,
      gateP95Ms: WARM_P95_GATE_MS,
      pass: warmP95Ms <= WARM_P95_GATE_MS,
    },
    snapshot: snapshotSummary,
  };
  console.log(JSON.stringify(report, null, 2));
  if (enforceGate && (!report.cold.pass || !report.warm.pass)) {
    process.exitCode = 1;
  }
}

await main();
