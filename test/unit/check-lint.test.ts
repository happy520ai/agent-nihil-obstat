import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateBaseline,
  LINT_BASELINE_SCHEMA,
  parseBaseline,
  ratchetBaseline,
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

test('evaluateBaseline passes at or below the cap and fails on any new rule, file, or count increase', () => {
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

  // Strictly fewer issues pass and report shrinkable entries.
  const improved = evaluateBaseline([{ filename: 'src/a.ts', code: 'eslint(no-unused-vars)' }], baseline);
  assert.equal(improved.ok, true);
  assert.equal(improved.total, 1);
  assert.deepEqual(improved.shrinkable, [
    'src/a.ts [eslint(no-unused-vars)]: 2 -> 1',
    'test/b.test.ts [eslint(no-useless-escape)]: 1 -> 0',
  ]);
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
