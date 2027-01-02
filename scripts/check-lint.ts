import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LINT_BASELINE_SCHEMA = 'ano.oxlint-baseline/1' as const;
export const LINT_TARGETS: readonly string[] = ['src', 'scripts', 'test', 'plugins'];

export interface OxlintDiagnostic {
  readonly code?: string;
  readonly filename?: string;
  readonly message?: string;
}

export interface LintBaseline {
  readonly schema: typeof LINT_BASELINE_SCHEMA;
  readonly maxTotal: number;
  /** Map of POSIX file path -> (rule code -> maximum allowed diagnostic count). */
  readonly entries: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

export interface LintComparison {
  readonly ok: boolean;
  readonly total: number;
  readonly maxTotal: number;
  readonly violations: readonly string[];
  readonly shrinkable: readonly string[];
  readonly actual: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

export function normalizeLintPath(filePath: string): string {
  const posix = filePath.replaceAll('\\', '/');
  return posix.startsWith('./') ? posix.slice(2) : posix;
}

/** Group oxlint diagnostics into deterministic sorted `file -> rule -> count` maps. */
export function summarizeDiagnostics(diagnostics: readonly OxlintDiagnostic[]): {
  readonly total: number;
  readonly entries: Record<string, Record<string, number>>;
} {
  const raw = new Map<string, Map<string, number>>();
  let total = 0;
  for (const diagnostic of diagnostics) {
    const file = normalizeLintPath(diagnostic.filename ?? '<unknown>');
    const rule = diagnostic.code ?? '<unknown>';
    let rules = raw.get(file);
    if (rules === undefined) {
      rules = new Map<string, number>();
      raw.set(file, rules);
    }
    rules.set(rule, (rules.get(rule) ?? 0) + 1);
    total += 1;
  }
  const entries: Record<string, Record<string, number>> = {};
  for (const file of [...raw.keys()].sort()) {
    const rules = raw.get(file)!;
    const sortedRules: Record<string, number> = {};
    for (const rule of [...rules.keys()].sort()) sortedRules[rule] = rules.get(rule)!;
    entries[file] = sortedRules;
  }
  return { total, entries };
}

/** Strictly validate the baseline file so padding, zero counts, or malformed caps fail closed. */
export function parseBaseline(raw: unknown): LintBaseline {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Lint baseline must be a JSON object');
  }
  const record = raw as Record<string, unknown>;
  if (record.schema !== LINT_BASELINE_SCHEMA) {
    throw new Error(`Lint baseline schema must be ${LINT_BASELINE_SCHEMA}`);
  }
  if (typeof record.maxTotal !== 'number' || !Number.isSafeInteger(record.maxTotal) || record.maxTotal < 0) {
    throw new Error('Lint baseline maxTotal must be a non-negative integer');
  }
  if (record.entries === null || typeof record.entries !== 'object' || Array.isArray(record.entries)) {
    throw new Error('Lint baseline entries must be an object');
  }
  const entries: Record<string, Record<string, number>> = {};
  let sum = 0;
  for (const [file, rawRules] of Object.entries(record.entries as Record<string, unknown>)) {
    const normalized = normalizeLintPath(file);
    if (!normalized || normalized !== file) {
      throw new Error(`Lint baseline file path must be normalized POSIX: ${file}`);
    }
    if (rawRules === null || typeof rawRules !== 'object' || Array.isArray(rawRules)) {
      throw new Error(`Lint baseline entry for ${file} must be a rule-count object`);
    }
    const rules = Object.entries(rawRules as Record<string, unknown>);
    if (rules.length === 0) {
      throw new Error(`Lint baseline entry for ${file} must not be empty`);
    }
    const parsedRules: Record<string, number> = {};
    for (const [rule, count] of rules) {
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0) {
        throw new Error(`Lint baseline count for ${file} [${rule}] must be a positive integer`);
      }
      parsedRules[rule] = count;
      sum += count;
    }
    entries[file] = parsedRules;
  }
  if (sum !== record.maxTotal) {
    throw new Error(`Lint baseline maxTotal (${record.maxTotal}) must equal the sum of entry counts (${sum})`);
  }
  return { schema: LINT_BASELINE_SCHEMA, maxTotal: record.maxTotal, entries };
}

/**
 * Compare live diagnostics against the monotonic-decreasing baseline.
 *
 * Any unlisted file/rule, any per-(file, rule) count increase, or any total
 * exceeding `maxTotal` fails. Lower counts pass and are reported as shrinkable
 * so the baseline can be ratcheted downward without breaking unrelated PRs.
 */
export function evaluateBaseline(diagnostics: readonly OxlintDiagnostic[], baseline: LintBaseline): LintComparison {
  const { total, entries: actual } = summarizeDiagnostics(diagnostics);
  const violations: string[] = [];
  const shrinkable: string[] = [];

  if (total > baseline.maxTotal) {
    violations.push(`total diagnostics ${total} exceeds baseline cap ${baseline.maxTotal}`);
  }

  for (const [file, rules] of Object.entries(actual)) {
    const allowedRules = baseline.entries[file];
    for (const [rule, count] of Object.entries(rules)) {
      const allowed = allowedRules?.[rule] ?? 0;
      if (count > allowed) {
        violations.push(`${file} [${rule}]: ${count} > baseline ${allowed}`);
      }
    }
  }

  for (const [file, rules] of Object.entries(baseline.entries)) {
    const actualRules = actual[file];
    for (const [rule, allowed] of Object.entries(rules)) {
      const count = actualRules?.[rule] ?? 0;
      if (count < allowed) {
        shrinkable.push(`${file} [${rule}]: ${allowed} -> ${count}`);
      }
    }
  }

  return {
    ok: violations.length === 0,
    total,
    maxTotal: baseline.maxTotal,
    violations: violations.sort(),
    shrinkable: shrinkable.sort(),
    actual,
  };
}

/** Produce a strictly non-increasing ratcheted baseline; throws if any count would grow. */
export function ratchetBaseline(diagnostics: readonly OxlintDiagnostic[], previous: LintBaseline): LintBaseline {
  const comparison = evaluateBaseline(diagnostics, previous);
  if (!comparison.ok) {
    throw new Error(`Refusing to ratchet baseline upward:\n- ${comparison.violations.join('\n- ')}`);
  }
  const { total, entries } = summarizeDiagnostics(diagnostics);
  if (total > previous.maxTotal) {
    throw new Error(`Refusing to raise maxTotal from ${previous.maxTotal} to ${total}`);
  }
  return {
    schema: LINT_BASELINE_SCHEMA,
    maxTotal: total,
    entries,
  };
}

export function runOxlint(rootDir: string, targets: readonly string[] = LINT_TARGETS): OxlintDiagnostic[] {
  const oxlintBin = join(rootDir, 'node_modules', 'oxlint', 'bin', 'oxlint');
  const configPath = join(rootDir, '.oxlintrc.json');
  const result = spawnSync(
    process.execPath,
    [oxlintBin, '-c', configPath, '--format', 'json', ...targets],
    {
      cwd: rootDir,
      shell: false,
      encoding: 'utf8',
      maxBuffer: 50 * 1024 * 1024,
    },
  );
  if (result.error !== undefined) {
    throw new Error(`Failed to run oxlint: ${result.error.message}`);
  }
  if (!result.stdout || !result.stdout.trim().startsWith('{')) {
    throw new Error(`oxlint did not return JSON output (exit ${String(result.status)}): ${result.stderr || result.stdout}`);
  }
  const parsed = JSON.parse(result.stdout) as { diagnostics?: unknown };
  if (!Array.isArray(parsed.diagnostics)) {
    throw new Error('oxlint JSON output is missing diagnostics array');
  }
  return parsed.diagnostics as OxlintDiagnostic[];
}

function main(): void {
  const rootDir = fileURLToPath(new URL('../', import.meta.url));
  const baselinePath = join(rootDir, '.oxlint-baseline.json');
  const args = new Set(process.argv.slice(2));
  const diagnostics = runOxlint(rootDir);

  if (args.has('--init')) {
    const { total, entries } = summarizeDiagnostics(diagnostics);
    const created: LintBaseline = { schema: LINT_BASELINE_SCHEMA, maxTotal: total, entries };
    writeFileSync(baselinePath, `${JSON.stringify(created, null, 2)}\n`, 'utf8');
    console.log(`Wrote lint baseline with maxTotal=${total} across ${Object.keys(entries).length} files.`);
    return;
  }

  const baseline = parseBaseline(JSON.parse(readFileSync(baselinePath, 'utf8')));

  if (args.has('--ratchet')) {
    const next = ratchetBaseline(diagnostics, baseline);
    writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    console.log(`Ratcheted lint baseline: maxTotal ${baseline.maxTotal} -> ${next.maxTotal}.`);
    return;
  }

  const comparison = evaluateBaseline(diagnostics, baseline);
  if (!comparison.ok) {
    console.error(`Lint baseline check failed (${comparison.total}/${comparison.maxTotal}):`);
    for (const violation of comparison.violations) console.error(`- ${violation}`);
    process.exitCode = 1;
    return;
  }

  console.log(`Lint holds: ${comparison.total}/${comparison.maxTotal} diagnostics within baseline.`);
  if (comparison.shrinkable.length > 0) {
    console.log(`Baseline can shrink (${comparison.shrinkable.length} entries improved); run "node scripts/check-lint.ts --ratchet" to lower the cap.`);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
