import { readdirSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { canonicalJson, sha256Hex } from '../core/canonical.ts';
import { assertSafeExistingDirectory, resolveRoot, safeChild } from '../connect/paths.ts';
import { readRegularFile } from './local-journal.ts';

const REPORT_NAME = /^quality-\d{8}-\d{6}-\d{3}-\d{4}\.json$/u;
const MAX_REPORT_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * MAX_REPORT_BYTES;
const MAX_REPORTS = 4096;
const MAX_DIRECTORY_ENTRIES = 8192;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const count = z.number().int().safe().nonnegative();
const platform = z.string().regex(/^[a-zA-Z0-9._-]{1,32}$/u);
const environment = z.object({ platform, arch: platform, node: z.string().regex(/^v\d{1,8}\.\d{1,8}\.\d{1,8}(?:-[a-zA-Z0-9.-]{1,16})?$/u) }).strict();
const fingerprint = z.object({ algorithm: z.literal('sha256-tree-v1'), sha256: digest, bytes: count.positive(), files: count.positive() });
const envelope = z.object({
  schema_version: z.literal(2), execute: z.literal(true), run_at: z.string().datetime({ precision: 3 }),
  ok: z.boolean(), reported_ok: z.boolean(), environment,
  source: z.object({ stable: z.literal(true), before: fingerprint, after: fingerprint }),
  results: z.array(z.object({ kind: z.string(), unit_root: z.string(), status: z.enum(['passed', 'failed', 'blocked', 'missing', 'timed_out']) }).passthrough()).min(1).max(1024),
});
const executed = z.object({
  kind: z.enum(['test', 'coverage']), command: z.string(), args: z.tuple([z.string(), z.literal('run'), z.string()]),
  output_truncated: z.literal(false), signal: z.null(), duration_ms: z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER),
  exit_code: z.number().int().nonnegative(), status: z.enum(['passed', 'failed']),
  output_summary: z.object({ counter_source: z.literal('node_test_summary'), output_sha256: digest,
    tests: count.positive(), passed: count, failed: count, skipped: z.literal(0), cancelled: z.literal(0), todo: z.literal(0) }),
});

export type QualitySample = {
  kind: 'test' | 'coverage'; source_sha256: string; report_sha256: string; output_sha256: string;
  at: string; environment: string; failed: boolean; duration_ms: number;
};
export type QualityCorpus = {
  samples: QualitySample[];
  /** Opposite labels retained for the policy veto only, never votes. */
  conflicts: [QualitySample, QualitySample][];
  corpus_digest: string;
  counts: { reports: number; duplicates: number; conflicts: number; rejected: number };
};

function emptyCorpus(reports = 0): QualityCorpus {
  return { samples: [], conflicts: [], corpus_digest: sha256Hex('[]'), counts: { reports, duplicates: 0, conflicts: 0, rejected: reports || 1 } };
}

function samePath(path: string, root: string) {
  if (!isAbsolute(path)) return false;
  return process.platform === 'win32' ? resolve(path).toLowerCase() === root.toLowerCase() : resolve(path) === root;
}

function parseReport(bytes: Buffer, name: string, root: string, nowMs: number): QualitySample[] {
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const { run_at, source, environment, results, ok, reported_ok } = envelope.parse(data);
  const time = Date.parse(run_at);
  const stamp = run_at.replace(/[-:]/gu, '').replace('T', '-').replace('.', '-').slice(0, -1);
  if (time > nowMs || new Date(time).toISOString() !== run_at || !name.startsWith(`quality-${stamp}-`)
    || canonicalJson(source.before) !== canonicalJson(source.after) || reported_ok !== ok
    || ok !== results.every(row => row.status === 'passed')) return [];
  const samples: QualitySample[] = [];
  const seen = new Set<string>();
  const report_sha256 = sha256Hex(bytes);
  for (const row of results) {
    if ((row.kind !== 'test' && row.kind !== 'coverage') || !samePath(row.unit_root, root)) continue;
    if (seen.has(row.kind)) return [];
    seen.add(row.kind);
    // A failed test may block later commands. Never condition a vote on its
    // sibling having run; never turn an unexecuted command into a result.
    if (row.status !== 'passed' && row.status !== 'failed') continue;
    const { kind, command, args, output_summary: summary, exit_code, duration_ms } = executed.parse(row);
    const failed = summary.failed > 0;
    if (!isAbsolute(command) || !/^node(?:\.exe)?$/iu.test(basename(command))
      || !isAbsolute(args[0]) || basename(args[0]) !== 'npm-cli.js' || args[2] !== kind
      || summary.tests !== summary.passed + summary.failed
      || failed !== (row.status === 'failed') || failed !== (exit_code !== 0)) return [];
    samples.push({ kind, source_sha256: source.after.sha256, report_sha256, output_sha256: summary.output_sha256,
      at: run_at, environment: `${environment.platform}:${environment.arch}:${environment.node}`, failed, duration_ms });
  }
  return samples;
}

/** Only the selected root's bounded local PM reports. A digest identifies bytes, not an issuer. */
export function readQualityCorpus(root: string, nowMs: number = Date.now()): QualityCorpus {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return emptyCorpus();
  let projectRoot: string;
  let directory: string;
  let names: string[];
  try {
    projectRoot = resolveRoot(root);
    directory = safeChild(projectRoot, '.pm', 'quality-runs');
    assertSafeExistingDirectory(directory, projectRoot);
    const all = readdirSync(directory);
    if (all.length > MAX_DIRECTORY_ENTRIES) return emptyCorpus();
    names = all.filter(name => REPORT_NAME.test(name)).sort();
    if (!names.length || names.length > MAX_REPORTS) return emptyCorpus(names.length);
  } catch { return emptyCorpus(); }

  const bySource = new Map<string, { first: QualitySample; latest: QualitySample; opposite?: QualitySample }>();
  const counts = { reports: names.length, conflicts: 0, duplicates: 0, rejected: 0 };
  let total = 0;
  for (const name of names) {
    try {
      const bytes = readRegularFile(safeChild(directory, name), MAX_REPORT_BYTES, () => assertSafeExistingDirectory(directory, projectRoot));
      if (!bytes) { counts.rejected++; continue; }
      total += bytes.length;
      if (total > MAX_TOTAL_BYTES) return emptyCorpus(names.length);
      const rows = parseReport(bytes, name, projectRoot, nowMs);
      if (!rows.length) counts.rejected++;
      for (const row of rows) {
        const id = canonicalJson([row.source_sha256, row.environment, row.kind]);
        const prior = bySource.get(id);
        if (!prior) bySource.set(id, { first: row, latest: row });
        else if (prior.first.failed !== row.failed) {
          if (!prior.opposite) counts.conflicts++;
          prior.opposite = row;
        } else {
          if (!prior.opposite) counts.duplicates++;
          prior.latest = row;
        }
      }
    } catch { counts.rejected++; }
  }
  // Keep the first vote stable, but use the latest occurrence of each opposing
  // label for the rolling veto. Contradictions never enter the voting corpus.
  const samples: QualitySample[] = [];
  const conflicts: QualityCorpus['conflicts'] = [];
  for (const { first, latest, opposite } of bySource.values()) {
    if (opposite) conflicts.push([latest, opposite]);
    else samples.push(first);
  }
  return { samples, conflicts, corpus_digest: sha256Hex(canonicalJson(samples)), counts };
}
