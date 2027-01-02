import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { onCleanup } from '../helpers/cleanup.ts';
import {
  compareBaselines,
  evaluateBaseline,
  LINT_BASELINE_SCHEMA,
  loadBaselineFromGitRef,
  parseBaseline,
  parseOxlintProcessResult,
  ratchetBaseline,
  runOxlint,
  summarizeDiagnostics,
  type LintBaseline,
  type OxlintDiagnostic,
} from '../../scripts/check-lint.ts';

function sampleBaseline(): LintBaseline {
  return {
    schema: LINT_BASELINE_SCHEMA,
    maxTotal: 3,
    entries: {
      'src/a.ts': { 'eslint(no-unused-vars)': 2 },
      'test/b.test.ts': { 'eslint(no-useless-escape)': 1 },
    },
  };
}

test('parseBaseline rejects malformed, padded, empty, or non-positive baseline entries', () => {
  assert.throws(() => parseBaseline(null), /JSON object/u);
  assert.throws(() => parseBaseline({ schema: 'wrong', maxTotal: 0, entries: {} }), /schema/u);
  assert.throws(
    () => parseBaseline({ schema: LINT_BASELINE_SCHEMA, maxTotal: 5, entries: { 'src/a.ts': { 'eslint(no-unused-vars)': 2 } } }),
    /must equal the sum/u,
  );
  assert.throws(
    () => parseBaseline({ schema: LINT_BASELINE_SCHEMA, maxTotal: 0, entries: { 'src/a.ts': {} } }),
    /must not be empty/u,
  );
  assert.throws(
    () => parseBaseline({ schema: LINT_BASELINE_SCHEMA, maxTotal: 0, entries: { 'src/a.ts': { 'eslint(no-unused-vars)': 0 } } }),
    /positive integer/u,
  );
  assert.throws(
    () => parseBaseline({ schema: LINT_BASELINE_SCHEMA, maxTotal: 1, entries: { 'src\\a.ts': { 'eslint(no-unused-vars)': 1 } } }),
    /normalized POSIX/u,
  );
  assert.deepEqual(parseBaseline(sampleBaseline()), sampleBaseline());
});

test('evaluateBaseline enforces exact baseline match: rejects regressions AND unshrunk stale caps', () => {
  const baseline = sampleBaseline();
  const matching: OxlintDiagnostic[] = [
    { filename: 'src\\a.ts', code: 'eslint(no-unused-vars)' },
    { filename: './src/a.ts', code: 'eslint(no-unused-vars)' },
    { filename: 'test/b.test.ts', code: 'eslint(no-useless-escape)' },
  ];
  const exact = evaluateBaseline(matching, baseline);
  assert.equal(exact.ok, true);
  assert.equal(exact.total, 3);
  assert.deepEqual(exact.violations, []);
  assert.deepEqual(exact.shrinkable, []);

  // Any count increase or newly introduced file/rule fails closed.
  const regressed = evaluateBaseline(
    [...matching, { filename: 'src/c.ts', code: 'eslint(no-unsafe-finally)' }],
    baseline,
  );
  assert.equal(regressed.ok, false);
  assert.equal(regressed.violations.some((line) => line.includes('exceeds baseline cap')), true);
  assert.equal(regressed.violations.some((line) => line.includes('src/c.ts [eslint(no-unsafe-finally)]: 1 > baseline 0')), true);

  // Moving an issue from one file to another (same total) still fails.
  const shifted = evaluateBaseline(
    [
      { filename: 'src/a.ts', code: 'eslint(no-unused-vars)' },
      { filename: 'src/new.ts', code: 'eslint(no-unused-vars)' },
      { filename: 'test/b.test.ts', code: 'eslint(no-useless-escape)' },
    ],
    baseline,
  );
  assert.equal(shifted.ok, false);
  assert.equal(shifted.violations.some((line) => line.includes('src/new.ts')), true);

  // Fewer issues MUST fail default exact-match mode until --ratchet is committed.
  const stale = evaluateBaseline([{ filename: 'src/a.ts', code: 'eslint(no-unused-vars)' }], baseline);
  assert.equal(stale.ok, false);
  assert.equal(stale.total, 1);
  assert.equal(stale.violations.some((line) => line.includes('baseline is stale') && line.includes('--ratchet')), true);
  assert.deepEqual(stale.shrinkable, [
    'src/a.ts [eslint(no-unused-vars)]: 2 -> 1',
    'test/b.test.ts [eslint(no-useless-escape)]: 1 -> 0',
  ]);
});

test('compareBaselines enforces cross-commit monotonicity on total and every (file, rule) entry', () => {
  const previous = sampleBaseline();

  // Same or smaller baseline passes.
  assert.equal(compareBaselines(previous, previous).ok, true);
  assert.equal(
    compareBaselines(previous, {
      schema: LINT_BASELINE_SCHEMA,
      maxTotal: 1,
      entries: { 'src/a.ts': { 'eslint(no-unused-vars)': 1 } },
    }).ok,
    true,
  );

  // Raising maxTotal fails.
  const grewTotal = compareBaselines(previous, {
    schema: LINT_BASELINE_SCHEMA,
    maxTotal: 4,
    entries: {
      'src/a.ts': { 'eslint(no-unused-vars)': 3 },
      'test/b.test.ts': { 'eslint(no-useless-escape)': 1 },
    },
  });
  assert.equal(grewTotal.ok, false);
  assert.equal(grewTotal.violations.some((line) => line.includes('maxTotal increased: 3 -> 4')), true);
  assert.equal(grewTotal.violations.some((line) => line.includes('src/a.ts [eslint(no-unused-vars)]: 2 -> 3')), true);

  // Adding a new file/rule even while lowering total still fails.
  const smuggled = compareBaselines(previous, {
    schema: LINT_BASELINE_SCHEMA,
    maxTotal: 2,
    entries: {
      'src/a.ts': { 'eslint(no-unused-vars)': 1 },
      'src/new.ts': { 'eslint(no-unused-vars)': 1 },
    },
  });
  assert.equal(smuggled.ok, false);
  assert.equal(smuggled.violations.some((line) => line.includes('src/new.ts [eslint(no-unused-vars)]: 0 -> 1')), true);
});

test('loadBaselineFromGitRef fails closed on unknown ref, returns null before rollout, and parses existing base baseline', (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ano-lint-git-')));
  onCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'lint-test@example.invalid');
  git('config', 'user.name', 'Lint Test');
  writeFileSync(join(dir, 'README.md'), 'init\n');
  git('add', '.');
  git('commit', '-qm', 'initial commit without baseline');
  const commitWithoutBaseline = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  // Unknown ref must fail closed (never silently skip monotonicity check).
  assert.throws(() => loadBaselineFromGitRef(dir, 'refs/heads/does-not-exist'), /could not be resolved/u);

  // Non-git directory must fail closed (git failure never looks like a missing baseline file).
  const nonGitDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ano-lint-nongit-')));
  onCleanup(t, () => rmSync(nonGitDir, { recursive: true, force: true }));
  assert.throws(() => loadBaselineFromGitRef(nonGitDir, 'HEAD'), /could not be resolved|Failed to inspect/u);

  // Valid commit predating .oxlint-baseline.json returns null.
  assert.equal(loadBaselineFromGitRef(dir, commitWithoutBaseline), null);

  // Commit containing .oxlint-baseline.json parses and validates cleanly.
  writeFileSync(join(dir, '.oxlint-baseline.json'), `${JSON.stringify(sampleBaseline(), null, 2)}\n`);
  git('add', '.oxlint-baseline.json');
  git('commit', '-qm', 'add baseline');
  assert.deepEqual(loadBaselineFromGitRef(dir, 'HEAD'), sampleBaseline());
});

test('parseOxlintProcessResult strictly enforces oxlint 1.100.0 exit-code, signal, and JSON contract', () => {
  // Clean exit 0 with 0 diagnostics.
  const clean = parseOxlintProcessResult({
    status: 0,
    signal: null,
    stdout: JSON.stringify({ diagnostics: [], number_of_files: 10, number_of_rules: 85 }),
    stderr: '',
  });
  assert.equal(clean.diagnostics.length, 0);
  assert.equal(clean.numberOfFiles, 10);

  // Exit 1 with diagnostics.
  const withFindings = parseOxlintProcessResult({
    status: 1,
    signal: null,
    stdout: JSON.stringify({
      diagnostics: [{ filename: 'src/a.ts', code: 'eslint(no-unused-vars)', severity: 'error' }],
      number_of_files: 10,
      number_of_rules: 85,
    }),
    stderr: '',
  });
  assert.equal(withFindings.diagnostics.length, 1);

  // Abnormal signal, exit code 2, null exit code, spawn error, or stderr must throw.
  assert.throws(
    () => parseOxlintProcessResult({ status: null, signal: 'SIGKILL', stdout: '', stderr: '' }),
    /signal SIGKILL/u,
  );
  assert.throws(
    () => parseOxlintProcessResult({ status: 2, signal: null, stdout: '', stderr: 'config error' }),
    /exited abnormally with code 2/u,
  );
  assert.throws(
    () => parseOxlintProcessResult({ status: null, signal: null, stdout: '', stderr: '' }),
    /without a numeric exit code/u,
  );
  assert.throws(
    () => parseOxlintProcessResult({ status: null, signal: null, stdout: '', stderr: '', error: new Error('ENOENT') }),
    /Failed to execute oxlint/u,
  );
  assert.throws(
    () => parseOxlintProcessResult({
      status: 1,
      signal: null,
      stdout: JSON.stringify({ diagnostics: [{ filename: 'src/a.ts', code: 'x' }], number_of_files: 1, number_of_rules: 85 }),
      stderr: 'unexpected warning',
    }),
    /unexpected stderr/u,
  );

  // Exit 1 with 0 diagnostics, exit 0 with error diagnostics, or 0 files/rules must throw.
  assert.throws(
    () => parseOxlintProcessResult({
      status: 1,
      signal: null,
      stdout: JSON.stringify({ diagnostics: [], number_of_files: 10, number_of_rules: 85 }),
      stderr: '',
    }),
    /exited 1 with zero diagnostics/u,
  );
  assert.throws(
    () => parseOxlintProcessResult({
      status: 0,
      signal: null,
      stdout: JSON.stringify({
        diagnostics: [{ filename: 'src/a.ts', code: 'eslint(no-unsafe-finally)', severity: 'error' }],
        number_of_files: 10,
        number_of_rules: 85,
      }),
      stderr: '',
    }),
    /exited 0 despite reporting/u,
  );
  assert.throws(
    () => parseOxlintProcessResult({
      status: 0,
      signal: null,
      stdout: JSON.stringify({ diagnostics: [], number_of_files: 0, number_of_rules: 85 }),
      stderr: '',
    }),
    /invalid number_of_files/u,
  );
  assert.throws(
    () => parseOxlintProcessResult({
      status: 1,
      signal: null,
      stdout: 'No files found to lint.\n{"diagnostics":[],"number_of_files":0,"number_of_rules":85}',
      stderr: '',
    }),
    /pure JSON output/u,
  );
});

test('runOxlint fails closed when invoked on a nonexistent target path', () => {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  assert.throws(() => runOxlint(repoRoot, ['path-that-definitely-does-not-exist-xyz']), /pure JSON|number_of_files|abnormally/u);
});

test('ratchetBaseline only decreases caps and refuses any upward change', () => {
  const baseline = sampleBaseline();
  const reduced = ratchetBaseline([{ filename: 'src/a.ts', code: 'eslint(no-unused-vars)' }], baseline);
  assert.equal(reduced.maxTotal, 1);
  assert.deepEqual(reduced.entries, { 'src/a.ts': { 'eslint(no-unused-vars)': 1 } });

  assert.throws(
    () => ratchetBaseline(
      [
        { filename: 'src/a.ts', code: 'eslint(no-unused-vars)' },
        { filename: 'src/a.ts', code: 'eslint(no-unused-vars)' },
        { filename: 'src/a.ts', code: 'eslint(no-unused-vars)' },
      ],
      baseline,
    ),
    /Refusing to ratchet baseline upward/u,
  );
});

test('summarizeDiagnostics normalizes Windows paths and sorts keys deterministically', () => {
  const summary = summarizeDiagnostics([
    { filename: 'test\\z.ts', code: 'b' },
    { filename: './src\\a.ts', code: 'z' },
    { filename: 'src/a.ts', code: 'a' },
  ]);
  assert.equal(summary.total, 3);
  assert.deepEqual(Object.keys(summary.entries), ['src/a.ts', 'test/z.ts']);
  assert.deepEqual(Object.keys(summary.entries['src/a.ts']!), ['a', 'z']);
});
