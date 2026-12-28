import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { canonicalJson, sha256Hex } from '../../src/core/canonical.ts';
import { readQualityCorpus } from '../../src/evolution/quality-source.ts';

const now = Date.parse('2026-12-28T12:00:00.000Z');
const environment = { platform: 'win32', arch: 'x64', node: 'v24.14.0' };
const fp = { algorithm: 'sha256-tree-v1', sha256: sha256Hex('project'), files: 25, bytes: 2048 };
const source = { stable: true, before: fp, after: fp };

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ano-evidence-source-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, '.pm', 'quality-runs');
  mkdirSync(directory, { recursive: true });
  const result = (kind: 'test' | 'coverage', failed = false) => ({
    unit_root: root, command: process.execPath, args: [join(root, 'npm-cli.js'), 'run', kind], kind,
    status: failed ? 'failed' : 'passed', exit_code: Number(failed), signal: null, duration_ms: 125, output_truncated: false,
    output_summary: { tests: 8, passed: 8 - Number(failed), failed: Number(failed), skipped: 0, cancelled: 0, todo: 0,
      counter_source: 'node_test_summary', output_sha256: sha256Hex(`${kind}-${failed}`) },
  });
  const write = (index: number, patch: Record<string, unknown> = {}) => {
    const at = new Date(now - 10_000 + index).toISOString();
    const path = join(directory, `quality-20261228-115950-${String(index).padStart(3, '0')}-0000.json`);
    const data = { schema_version: 2, execute: true, ok: true, reported_ok: true, run_at: at, source, environment,
      results: [result('test'), result('coverage')], marker: 'unexported-data', ...patch };
    writeFileSync(path, JSON.stringify(data), { flag: 'wx' });
    return { at, path, report_sha256: sha256Hex(readFileSync(path)) };
  };
  return { root, directory, result, write };
}

test('canonical, path-free projection is chronological and independent of process cwd', t => {
  const { root, write } = fixture(t);
  const other = { ...fp, sha256: sha256Hex('independent') };
  write(2, { source: { stable: true, before: other, after: other } });
  const first = write(1);
  const corpus = readQualityCorpus(root, now);
  assert.deepEqual(corpus.samples.map(row => row.kind), ['test', 'coverage', 'test', 'coverage']);
  assert.deepEqual(corpus.samples[0], { kind: 'test', environment: 'win32:x64:v24.14.0', source_sha256: fp.sha256,
    report_sha256: first.report_sha256, output_sha256: sha256Hex('test-false'), duration_ms: 125, failed: false, at: first.at });
  assert.equal(corpus.corpus_digest, sha256Hex(canonicalJson(corpus.samples)));
  assert.doesNotMatch(JSON.stringify(corpus), /npm-cli|unexported-data|ano-evidence-source/);
});

test('a failed test still counts if coverage is blocked, and a foreign unit cannot vote', t => {
  const { root, write, result } = fixture(t);
  write(1, { ok: false, reported_ok: false, results: [result('test', true),
    { kind: 'coverage', status: 'blocked', unit_root: root }, { ...result('test'), unit_root: join(root, 'child') }] });
  write(2, { results: [result('coverage')] });
  const corpus = readQualityCorpus(root, now);
  assert.deepEqual(corpus.samples.map(row => [row.kind, row.failed]), [['test', true], ['coverage', false]]);
  assert.equal(corpus.counts.rejected, 0);
});

test('same independent snapshot has one vote despite timing differences; contradictory labels remove the group', t => {
  const { root, write, result } = fixture(t);
  const first = write(1);
  const rerun = result('test');
  rerun.output_summary.output_sha256 = sha256Hex('changed-time');
  write(2, { results: [rerun, result('coverage')] });
  const unique = readQualityCorpus(root, now);
  assert.equal(unique.counts.duplicates, 2);
  assert.ok(unique.samples.every(row => row.report_sha256 === first.report_sha256));
  write(3, { ok: false, reported_ok: false, results: [result('test', true)] });
  write(4, { results: [result('test')] });
  write(5, { environment: { ...environment, node: 'v22.18.0' } });
  const merged = readQualityCorpus(root, now);
  assert.deepEqual(merged.counts, { reports: 5, duplicates: 2, conflicts: 1, rejected: 0 });
  assert.equal(merged.samples.length, 3);
  assert.equal(merged.samples.filter(row => row.kind === 'test')[0]?.environment, 'win32:x64:v22.18.0');
});

test('opposing history is exposed as a non-voting rolling policy veto', t => {
  const { root, write, result } = fixture(t);
  const first = write(1);
  const failed = write(2, { ok: false, reported_ok: false, results: [result('test', true)] });
  const latest = write(3, { results: [result('test'), result('coverage')] });
  const corpus = readQualityCorpus(root, now);
  assert.equal(corpus.counts.rejected, 0);
  assert.deepEqual(corpus.samples.map(row => [row.kind, row.report_sha256]), [['coverage', first.report_sha256]]);
  assert.equal(corpus.conflicts.length, 1);
  const pair = corpus.conflicts[0]!;
  assert.equal(pair.find(row => row.failed)?.report_sha256, failed.report_sha256);
  assert.equal(pair.find(row => !row.failed)?.report_sha256, latest.report_sha256);
  assert.ok(pair.every(row => row.kind === 'test' && row.source_sha256 === fp.sha256));
  assert.equal(JSON.stringify(corpus).includes('unexported-data'), false);
});

test('missing, malformed, inconsistent, future or unexecuted reports are never positive evidence', t => {
  const { root, directory, write, result } = fixture(t);
  for (const data of [readQualityCorpus(root, now), readQualityCorpus(root, NaN), readQualityCorpus(join(root, 'absent'), now)]) {
    assert.deepEqual(data.samples, []);
    assert.equal(data.counts.rejected, 1);
  }
  const row = result('test');
  const invalid = [
    { execute: false }, { schema_version: 1 }, { ok: false }, { reported_ok: false }, { ok: false, reported_ok: false },
    { run_at: '2026-12-27T01:00:00.000Z' }, { source: { ...source, stable: false } },
    { source: { ...source, before: { ...fp, bytes: 99 } } }, { environment: { ...environment, node: 'unrecognized' } },
    { results: [row, row] }, { results: [{ ...row, status: 'blocked' }] },
    ...[{ exit_code: 1 }, { signal: 'SIGTERM' }, { output_truncated: true }, { unit_root: 'relative' }, { command: 'node' },
      { args: [join(root, 'script.js'), 'run', 'test'] }, { args: [join(root, 'npm-cli.js'), 'run', 'coverage'] },
      ...[{ skipped: 1 }, { passed: 7 }, { tests: 0 }, { failed: 1, passed: 7 }, { output_sha256: 'invalid' },
        { counter_source: 'unverified' }].map(patch => ({ output_summary: { ...row.output_summary, ...patch } })),
    ].map(patch => ({ results: [{ ...row, ...patch }] })),
  ];
  invalid.forEach((patch, index) => write(index, patch));
  writeFileSync(join(directory, 'quality-20261228-115950-800-0000.json'), '{');
  writeFileSync(join(directory, 'quality-20261228-115950-801-0000.json'), Buffer.alloc(1024 * 1024 + 1));
  const { path } = write(802);
  linkSync(path, join(directory, 'quality-20261228-115950-803-0000.json'));
  write(999);
  const corpus = readQualityCorpus(root, now - 9100);
  assert.deepEqual(corpus.samples, []);
  assert.equal(corpus.counts.reports, invalid.length + 5);
  assert.equal(corpus.counts.rejected, corpus.counts.reports);
});
