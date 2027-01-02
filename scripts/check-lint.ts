import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Correctness and code-hygiene lint gate backed by pinned `oxlint@1.100.0`
 * (`.oxlintrc.json`) and a strictly monotonic-decreasing baseline
 * (`.oxlint-baseline.json`).
 *
 * Contract:
 * - Every diagnostic must match the committed baseline exactly: regressions
 *   fail, and reductions also fail until `node scripts/check-lint.ts --ratchet`
 *   is committed so the cap stays tight.
 * - With `--base-ref <git-ref>` (used in CI), the committed baseline is also
 *   compared against `<git-ref>:.oxlint-baseline.json` so neither `maxTotal`
 *   nor any `(file, rule)` cap can increase across commits.
 * - `oxlint@1.100.0` exit codes are validated fail-closed: exit 0 means clean
 *   (0 error diagnostics), exit 1 with non-empty JSON diagnostics and clean
 *   stderr means lint findings were reported, and any other exit code, signal,
 *   stderr output, or zero-file/zero-rule run fails as a tool error.
 */

export const LINT_BASELINE_SCHEMA = 'ano.oxlint-baseline/1' as const;
export const LINT_TARGETS: readonly string[] = ['src', 'scripts', 'test', 'plugins'];

export interface OxlintDiagnostic {
  readonly code?: string;
  readonly filename?: string;
  readonly message?: string;
  readonly severity?: string;
}

export interface OxlintProcessResult {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}

export interface OxlintRunResult {
  readonly diagnostics: readonly OxlintDiagnostic[];
  readonly numberOfFiles: number;
  readonly numberOfRules: number;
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

export interface BaselineMonotonicityResult {
  readonly ok: boolean;
  readonly violations: readonly string[];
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
 * Compare live diagnostics against the committed baseline.
 *
 * When `requireExact` is true (default), reductions below the committed cap
 * are also reported as violations so contributors commit the ratcheted
 * baseline (`node scripts/check-lint.ts --ratchet`).
 */
export function evaluateBaseline(
  diagnostics: readonly OxlintDiagnostic[],
  baseline: LintBaseline,
  options: { readonly requireExact?: boolean } = {},
): LintComparison {
  const requireExact = options.requireExact ?? true;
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

  if (requireExact && shrinkable.length > 0) {
    violations.push(
      `baseline is stale (${total} < cap ${baseline.maxTotal}, ${shrinkable.length} shrinkable entries); run "node scripts/check-lint.ts --ratchet" and commit the reduced baseline`,
    );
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

/**
 * Cross-commit monotonicity guard: verify that `current` never raises
 * `maxTotal` or any per-(file, rule) count relative to `previous` (e.g.
 * `origin/main:.oxlint-baseline.json`).
 */
export function compareBaselines(previous: LintBaseline, current: LintBaseline): BaselineMonotonicityResult {
  const violations: string[] = [];
  if (current.maxTotal > previous.maxTotal) {
    violations.push(`baseline maxTotal increased: ${previous.maxTotal} -> ${current.maxTotal}`);
  }
  for (const [file, rules] of Object.entries(current.entries)) {
    const prevRules = previous.entries[file];
    for (const [rule, count] of Object.entries(rules)) {
      const prevCount = prevRules?.[rule] ?? 0;
      if (count > prevCount) {
        violations.push(`baseline entry increased: ${file} [${rule}]: ${prevCount} -> ${count}`);
      }
    }
  }
  return { ok: violations.length === 0, violations: violations.sort() };
}

/** Produce a strictly non-increasing ratcheted baseline; throws if any count would grow. */
export function ratchetBaseline(diagnostics: readonly OxlintDiagnostic[], previous: LintBaseline): LintBaseline {
  const comparison = evaluateBaseline(diagnostics, previous, { requireExact: false });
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

/**
 * Strictly validate an `oxlint@1.100.0` process result against its exit-code
 * contract so crashes, signals, invalid flags/configs, or zero-file scans can
 * never masquerade as a clean lint run.
 */
export function parseOxlintProcessResult(result: OxlintProcessResult): OxlintRunResult {
  if (result.error !== undefined) {
    throw new Error(`Failed to execute oxlint: ${result.error.message}`);
  }
  if (result.signal !== null) {
    throw new Error(`oxlint was terminated abnormally by signal ${result.signal}`);
  }
  if (result.status === null) {
    throw new Error('oxlint exited without a numeric exit code');
  }
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`oxlint exited abnormally with code ${result.status}: ${result.stderr.trim() || result.stdout.trim()}`);
  }
  if (result.stderr.trim().length > 0) {
    throw new Error(`oxlint wrote unexpected stderr (exit ${result.status}): ${result.stderr.trim()}`);
  }
  const trimmed = result.stdout.trim();
  if (!trimmed.startsWith('{')) {
    throw new Error(`oxlint did not emit pure JSON output (exit ${result.status}): ${trimmed.slice(0, 200)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(`oxlint emitted invalid JSON (exit ${result.status}): ${error instanceof Error ? error.message : String(error)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('oxlint JSON output must be an object');
  }
  const payload = parsed as Record<string, unknown>;
  if (!Array.isArray(payload.diagnostics)) {
    throw new Error('oxlint JSON output is missing diagnostics array');
  }
  const numberOfFiles = payload.number_of_files;
  const numberOfRules = payload.number_of_rules;
  if (typeof numberOfFiles !== 'number' || !Number.isSafeInteger(numberOfFiles) || numberOfFiles <= 0) {
    throw new Error(`oxlint reported invalid number_of_files (${String(numberOfFiles)}); refusing empty scan`);
  }
  if (typeof numberOfRules !== 'number' || !Number.isSafeInteger(numberOfRules) || numberOfRules <= 0) {
    throw new Error(`oxlint reported invalid number_of_rules (${String(numberOfRules)}); refusing empty rule set`);
  }
  const diagnostics = payload.diagnostics as OxlintDiagnostic[];
  const errorDiagnostics = diagnostics.filter((item) => item.severity === undefined || item.severity === 'error');
  if (result.status === 0 && errorDiagnostics.length > 0) {
    throw new Error(`oxlint exited 0 despite reporting ${errorDiagnostics.length} error diagnostic(s)`);
  }
  if (result.status === 1 && diagnostics.length === 0) {
    throw new Error('oxlint exited 1 with zero diagnostics; treating as an abnormal tool failure');
  }
  return { diagnostics, numberOfFiles, numberOfRules };
}

export function runOxlint(rootDir: string, targets: readonly string[] = LINT_TARGETS): OxlintRunResult {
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
  return parseOxlintProcessResult({
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    ...(result.error === undefined ? {} : { error: result.error }),
  });
}

/**
 * Load `.oxlint-baseline.json` from a git ref (e.g. `origin/main`).
 * Fails closed when the git ref itself cannot be resolved; returns `null` only
 * when the commit exists and predates `.oxlint-baseline.json` (initial rollout).
 */
export function loadBaselineFromGitRef(rootDir: string, baseRef: string, baselineFile = '.oxlint-baseline.json'): LintBaseline | null {
  const verifyRef = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], {
    cwd: rootDir,
    shell: false,
    encoding: 'utf8',
  });
  if (verifyRef.error !== undefined || verifyRef.status !== 0) {
    throw new Error(`Base git ref ${JSON.stringify(baseRef)} could not be resolved; fetch target branch before running --base-ref`);
  }
  const listed = spawnSync('git', ['ls-tree', '--name-only', baseRef, '--', baselineFile], {
    cwd: rootDir,
    shell: false,
    encoding: 'utf8',
  });
  if (listed.error !== undefined || listed.signal !== null || listed.status !== 0) {
    throw new Error(
      `Failed to inspect ${baselineFile} on ${baseRef}: ${listed.stderr?.trim() || listed.error?.message || `exit ${String(listed.status)}`}`,
    );
  }
  const matched = listed.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (!matched.includes(baselineFile)) {
    return null;
  }
  const shown = spawnSync('git', ['show', `${baseRef}:${baselineFile}`], {
    cwd: rootDir,
    shell: false,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  if (shown.error !== undefined || shown.status !== 0) {
    throw new Error(`Failed to read ${baselineFile} from ${baseRef}: ${shown.stderr?.trim() || shown.error?.message || `exit ${String(shown.status)}`}`);
  }
  return parseBaseline(JSON.parse(shown.stdout));
}

function readBaseRefArg(argv: readonly string[]): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === '--base-ref') {
      const value = argv[index + 1];
      if (!value) throw new Error('--base-ref requires a git ref value');
      return value;
    }
    if (token.startsWith('--base-ref=')) {
      const value = token.slice('--base-ref='.length);
      if (!value) throw new Error('--base-ref requires a non-empty git ref value');
      return value;
    }
  }
  return undefined;
}

function main(): void {
  const rootDir = fileURLToPath(new URL('../', import.meta.url));
  const baselinePath = join(rootDir, '.oxlint-baseline.json');
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  const baseRef = readBaseRefArg(argv);
  const run = runOxlint(rootDir);

  if (args.has('--init')) {
    const { total, entries } = summarizeDiagnostics(run.diagnostics);
    const created: LintBaseline = { schema: LINT_BASELINE_SCHEMA, maxTotal: total, entries };
    writeFileSync(baselinePath, `${JSON.stringify(created, null, 2)}\n`, 'utf8');
    console.log(`Wrote lint baseline with maxTotal=${total} across ${Object.keys(entries).length} files (${run.numberOfFiles} files, ${run.numberOfRules} rules).`);
    return;
  }

  const baseline = parseBaseline(JSON.parse(readFileSync(baselinePath, 'utf8')));

  if (args.has('--ratchet')) {
    const next = ratchetBaseline(run.diagnostics, baseline);
    writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    console.log(`Ratcheted lint baseline: maxTotal ${baseline.maxTotal} -> ${next.maxTotal}.`);
    return;
  }

  const failures: string[] = [];

  if (baseRef !== undefined) {
    const previous = loadBaselineFromGitRef(rootDir, baseRef);
    if (previous === null) {
      console.log(`No .oxlint-baseline.json on ${baseRef}; initial baseline introduction.`);
    } else {
      const monotonicity = compareBaselines(previous, baseline);
      if (!monotonicity.ok) {
        failures.push(...monotonicity.violations);
      } else {
        console.log(`Baseline monotonicity holds against ${baseRef}: maxTotal ${previous.maxTotal} -> ${baseline.maxTotal}.`);
      }
    }
  }

  const comparison = evaluateBaseline(run.diagnostics, baseline, { requireExact: true });
  if (!comparison.ok) {
    failures.push(...comparison.violations);
    if (comparison.shrinkable.length > 0) {
      failures.push(...comparison.shrinkable.map((entry) => `shrinkable: ${entry}`));
    }
  }

  if (failures.length > 0) {
    console.error(`Lint baseline check failed (${comparison.total}/${comparison.maxTotal}):`);
    for (const failure of failures) console.error(`- ${failure}`);
    process.exitCode = 1;
    return;
  }

  console.log(`Lint holds: ${comparison.total}/${comparison.maxTotal} diagnostics across ${run.numberOfFiles} files (${run.numberOfRules} rules).`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
