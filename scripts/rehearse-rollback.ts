import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Real-tarball N -> N-1 -> N rollback rehearsal (`docs/release.md`, S6 item 5).
 *
 * Installs two real `.tgz` packages (current version N and previous release N-1,
 * asserting strict SemVer ordering `N > N-1`) into isolated prefixes, executes
 * real CLI workflows on one shared Git+Node project workspace across
 * N -> N-1 -> N, and verifies zero lost tasks, zero lost notes, and zero lost
 * ledger events (including fresh-process readback after post-reupgrade writes).
 *
 * Defaults:
 * - Version N: runs `npm run build:all` and packs the current workspace unless
 *   `--current-tarball` / `ANO_ROLLBACK_CURRENT_TARBALL` is supplied.
 * - Version N-1: downloads published `v0.1.0` from GitHub Releases and verifies
 *   its pinned SHA-256 unless `--previous-tarball` / `ANO_ROLLBACK_PREVIOUS_TARBALL`
 *   is supplied (local tarball mode; note `npm install` may still resolve
 *   runtime dependencies from the npm registry unless an offline npm cache is used).
 */

export const DEFAULT_PREVIOUS_RELEASE = {
  tag: 'v0.1.0',
  version: '0.1.0',
  assetName: 'agent-nihil-obstat-0.1.0.tgz',
  url: 'https://github.com/happy520ai/agent-nihil-obstat/releases/download/v0.1.0/agent-nihil-obstat-0.1.0.tgz',
  sha256: 'b5fa6ae7df267465c301b8161f70ada08dd4ff510146585e98a3af7b3fee09ed',
} as const;

export const DEFAULT_NEWER_LEDGER_REJECT_PATTERN =
  /LEDGER_NEWER_VERSION|newer ledger|unsupported.*ledger.*version|ledger.*format.*version/iu;

const PROCESS_CRASH_PATTERN =
  /\b(?:SyntaxError|ReferenceError|TypeError|RangeError|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|AssertionError|ENOENT|EACCES|EPERM)\b|Segmentation fault|UnhandledPromiseRejection/u;

const STRICT_SEMVER_CORE = '(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)';
const STRICT_PRERELEASE_ID = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
const STRICT_SEMVER_REGEX = new RegExp(`^${STRICT_SEMVER_CORE}(?:-(${STRICT_PRERELEASE_ID}(?:\\.${STRICT_PRERELEASE_ID})*))?$`, 'u');

export interface CliExecutionResult {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}

export interface RejectClassification {
  readonly kind: 'business-rejection' | 'process-crash' | 'unexpected-exit';
  readonly reason: string;
  readonly excerpt: string;
}

export interface RollbackRehearsalOptions {
  readonly currentTarball?: string;
  readonly previousTarball?: string;
  readonly previousSha256?: string;
  readonly expectPreviousRejectNewer?: boolean;
  readonly expectedRejectPattern?: RegExp;
  readonly repoRoot?: string;
}

export interface LedgerDiskSnapshot {
  readonly segmentFiles: readonly string[];
  readonly eventIds: readonly string[];
  readonly segmentDigests: Readonly<Record<string, string>>;
}

export interface RollbackRehearsalReport {
  readonly schema: 'ano.rollback-rehearsal/2';
  readonly generatedAt: string;
  readonly node: string;
  readonly platform: string;
  readonly arch: string;
  readonly current: {
    readonly version: string;
    readonly tarball: string;
    readonly sha256: string;
    readonly source: 'built-from-source' | 'supplied-tarball';
  };
  readonly previous: {
    readonly version: string;
    readonly tarball: string;
    readonly sha256: string;
    readonly source: 'downloaded-release' | 'supplied-tarball';
  };
  readonly versionOrder: {
    readonly current: string;
    readonly previous: string;
    readonly relation: 'current > previous';
  };
  readonly expectPreviousRejectNewer: boolean;
  readonly compatibilityContractStatus: 'verified-same-ledger-format' | 'unverified-pending-s2-3';
  readonly phases: {
    readonly step1_current: { readonly eventCount: number; readonly taskIds: readonly string[]; readonly verifiedTaskStatus: string };
    readonly step2_previous: {
      readonly outcome: 'read-write-ok' | 'rejected-newer-fail-closed';
      readonly eventCount: number;
      readonly taskIds: readonly string[];
      readonly ledgerUnchangedOnReject?: boolean;
      readonly rejectDetail?: string;
    };
    readonly step3_current_again: {
      readonly eventCountBeforeWrite: number;
      readonly eventCountAfterWrite: number;
      readonly taskIds: readonly string[];
      readonly postReupgradeWriteVerified: boolean;
      readonly lostEventIds: readonly string[];
      readonly lostTaskIds: readonly string[];
      readonly notesPreserved: boolean;
    };
  };
  readonly verdict: 'passed' | 'unverified-pending-s2-3' | 'failed';
}

/** Parse and compare strict SemVer 2.0.0 versions per SemVer precedence rules. */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const parse = (raw: string): { major: number; minor: number; patch: number; pre: string[] } => {
    const match = STRICT_SEMVER_REGEX.exec(raw.trim());
    if (match === null) throw new Error(`Invalid SemVer 2.0.0 version: ${JSON.stringify(raw)}`);
    return {
      major: Number(match[1]),
      minor: Number(match[2]),
      patch: Number(match[3]),
      pre: match[4] ? match[4].split('.') : [],
    };
  };
  const va = parse(a);
  const vb = parse(b);
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (va[key] !== vb[key]) return va[key] < vb[key] ? -1 : 1;
  }
  if (va.pre.length === 0 && vb.pre.length === 0) return 0;
  if (va.pre.length === 0) return 1;
  if (vb.pre.length === 0) return -1;
  const maxLen = Math.max(va.pre.length, vb.pre.length);
  for (let i = 0; i < maxLen; i += 1) {
    const idA = va.pre[i];
    const idB = vb.pre[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;
    const numA = /^(?:0|[1-9]\d*)$/u.test(idA);
    const numB = /^(?:0|[1-9]\d*)$/u.test(idB);
    if (numA && numB) return Number(idA) < Number(idB) ? -1 : 1;
    if (numA !== numB) return numA ? -1 : 1;
    return idA < idB ? -1 : 1;
  }
  return 0;
}

export function assertRollbackVersionOrder(currentVersion: string, previousVersion: string): void {
  if (currentVersion === previousVersion) {
    throw new Error(`Rollback rehearsal requires distinct versions (current and previous are both ${currentVersion})`);
  }
  if (compareSemver(currentVersion, previousVersion) <= 0) {
    throw new Error(`Rollback rehearsal requires current version (${currentVersion}) > previous version (${previousVersion})`);
  }
}

/**
 * Distinguish a clean business rejection (matching the newer-ledger upgrade
 * contract) from process crashes, signals, or unrelated CLI failures.
 */
export function classifyNewerLedgerRejection(
  result: CliExecutionResult,
  expectedPattern: RegExp = DEFAULT_NEWER_LEDGER_REJECT_PATTERN,
): RejectClassification {
  const combined = `${result.stderr}\n${result.stdout}`.trim();
  const excerpt = combined.slice(0, 300);
  if (result.error !== undefined) {
    return { kind: 'process-crash', reason: `spawn error: ${result.error.message}`, excerpt };
  }
  if (result.signal !== null) {
    return { kind: 'process-crash', reason: `terminated by signal ${result.signal}`, excerpt };
  }
  if (result.status === 0 || result.status === null) {
    return { kind: 'unexpected-exit', reason: `expected non-zero business rejection exit code, got ${String(result.status)}`, excerpt };
  }
  if (PROCESS_CRASH_PATTERN.test(combined)) {
    return { kind: 'process-crash', reason: 'runtime or module failure detected instead of business ledger-version rejection', excerpt };
  }
  if (!expectedPattern.test(combined)) {
    return {
      kind: 'unexpected-exit',
      reason: `non-zero exit (${result.status}) did not match expected newer-ledger rejection pattern ${String(expectedPattern)}`,
      excerpt,
    };
  }
  return { kind: 'business-rejection', reason: `matched newer-ledger rejection contract (exit ${result.status})`, excerpt };
}

function resolveNpmCli(): string {
  const candidates = [
    process.env.npm_execpath,
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].filter((candidate): candidate is string => typeof candidate === 'string' && candidate.length > 0);
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) throw new Error(`npm CLI not found; tried ${candidates.join(', ')}`);
  return found;
}

function sha256File(filePath: string): string {
  const stats = lstatSync(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`Tarball must be a regular, non-symlink file: ${filePath}`);
  }
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function snapshotLedgerOnDisk(projectRoot: string): LedgerDiskSnapshot {
  const ledgerDir = join(projectRoot, '.ano', 'ledger');
  if (!existsSync(ledgerDir)) {
    return { segmentFiles: [], eventIds: [], segmentDigests: {} };
  }
  const segmentFiles = readdirSync(ledgerDir)
    .filter((name) => name.endsWith('.jsonl'))
    .sort();
  const eventIds: string[] = [];
  const segmentDigests: Record<string, string> = {};
  for (const name of segmentFiles) {
    const raw = readFileSync(join(ledgerDir, name));
    segmentDigests[name] = createHash('sha256').update(raw).digest('hex');
    for (const line of raw.toString('utf8').split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = JSON.parse(trimmed) as { id?: unknown };
      if (typeof parsed.id === 'string' && parsed.id.length > 0) {
        eventIds.push(parsed.id);
      }
    }
  }
  return { segmentFiles, eventIds: [...new Set(eventIds)].sort(), segmentDigests };
}

export function missingIds(expected: readonly string[], actual: readonly string[]): string[] {
  const actualSet = new Set(actual);
  return expected.filter((id) => !actualSet.has(id)).sort();
}

async function downloadPinnedTarball(
  tag: string,
  assetName: string,
  url: string,
  expectedSha256: string,
  destination: string,
): Promise<string> {
  let bytes: Buffer | undefined;
  let fetchError: unknown;
  try {
    const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(60_000) });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    bytes = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    fetchError = error;
    const ghDownload = spawnSync(
      'gh',
      ['release', 'download', tag, '--repo', 'happy520ai/agent-nihil-obstat', '--pattern', assetName, '--output', destination],
      { shell: false, encoding: 'utf8', timeout: 60_000 },
    );
    if (ghDownload.status === 0 && existsSync(destination)) {
      bytes = readFileSync(destination);
    } else {
      const ghDetail = ghDownload.stderr?.trim() || ghDownload.error?.message || `exit ${String(ghDownload.status)}`;
      throw new Error(`Failed to download ${url} via fetch (${fetchError instanceof Error ? fetchError.message : String(fetchError)}) and gh (${ghDetail})`);
    }
  }
  const actualSha256 = createHash('sha256').update(bytes).digest('hex');
  if (actualSha256 !== expectedSha256) {
    rmSync(destination, { force: true });
    throw new Error(`Downloaded tarball SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actualSha256}`);
  }
  writeFileSync(destination, bytes);
  return destination;
}

function installTarball(npmCli: string, tarballPath: string, installDir: string): { cliPath: string; version: string } {
  mkdirSync(installDir, { recursive: true });
  writeFileSync(join(installDir, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  const installed = spawnSync(
    process.execPath,
    [npmCli, 'install', '--ignore-scripts', '--no-audit', '--no-fund', tarballPath],
    { cwd: installDir, shell: false, encoding: 'utf8', timeout: 120_000 },
  );
  if (installed.status !== 0) {
    throw new Error(`npm install failed for ${tarballPath}: ${installed.stderr || installed.stdout}`);
  }
  const packageDir = join(installDir, 'node_modules', 'agent-nihil-obstat');
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as { version?: unknown };
  if (typeof manifest.version !== 'string' || !manifest.version) {
    throw new Error(`Installed package is missing version: ${packageDir}`);
  }
  const cliPath = join(packageDir, 'dist', 'surface', 'cli.js');
  const versionRun = spawnSync(process.execPath, [cliPath, '--version'], { encoding: 'utf8', timeout: 30_000 });
  if (versionRun.status !== 0 || versionRun.stdout.trim() !== manifest.version) {
    throw new Error(`CLI --version (${versionRun.stdout.trim()}) does not match package.json (${manifest.version})`);
  }
  return { cliPath, version: manifest.version };
}

function runCli(cliPath: string, args: readonly string[]): CliExecutionResult {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    shell: false,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, ANO_SELFHOST: '0' },
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    ...(result.error === undefined ? {} : { error: result.error }),
  };
}

function parseJsonOutput(label: string, output: CliExecutionResult): Record<string, unknown> {
  if (output.error !== undefined || output.signal !== null || output.status !== 0) {
    throw new Error(`${label} failed (exit ${String(output.status)}, signal ${String(output.signal)}): ${output.stderr || output.stdout || output.error?.message}`);
  }
  return JSON.parse(output.stdout) as Record<string, unknown>;
}

function createFixtureRepo(root: string): void {
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'test'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), '.ano/\n');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'rollback-fixture', private: true, type: 'module' }));
  writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(
    join(root, 'test', 'a.test.ts'),
    "import assert from 'node:assert/strict';import test from 'node:test';import { a } from '../src/a.ts';test('a', () => assert.equal(a, 1));\n",
  );
  for (const args of [
    ['init', '-q', '-b', 'main'],
    ['config', 'user.email', 'rollback@example.invalid'],
    ['config', 'user.name', 'ANO Rollback'],
    ['config', 'core.autocrlf', 'false'],
    ['add', '.'],
    ['commit', '-qm', 'baseline'],
  ]) {
    const git = spawnSync('git', ['-C', root, ...args], { shell: false, encoding: 'utf8' });
    if (git.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${git.stderr}`);
  }
  writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 2;\n');
  writeFileSync(
    join(root, 'test', 'a.test.ts'),
    "import assert from 'node:assert/strict';import test from 'node:test';import { a } from '../src/a.ts';test('a', () => assert.equal(a, 2));\n",
  );
}

function taskSummaryMap(exportPayload: Record<string, unknown>): Map<string, string> {
  const tasks = Array.isArray(exportPayload.tasks) ? exportPayload.tasks as Array<{ id?: unknown; status?: unknown }> : [];
  const map = new Map<string, string>();
  for (const task of tasks) {
    if (typeof task.id === 'string' && typeof task.status === 'string') map.set(task.id, task.status);
  }
  return map;
}

export async function runRollbackRehearsal(options: RollbackRehearsalOptions = {}): Promise<RollbackRehearsalReport> {
  const repoRoot = resolve(options.repoRoot ?? fileURLToPath(new URL('../', import.meta.url)));
  const npmCli = resolveNpmCli();
  const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ano-rollback-rehearsal-')));
  const expectPreviousRejectNewer = options.expectPreviousRejectNewer === true;

  try {
    // Prepare tarball N (current version): always build fresh from source when no tarball is supplied.
    let currentTarballPath: string;
    let currentSource: 'built-from-source' | 'supplied-tarball';
    if (options.currentTarball) {
      currentTarballPath = resolve(options.currentTarball);
      currentSource = 'supplied-tarball';
    } else {
      const built = spawnSync(process.execPath, [npmCli, 'run', 'build:all'], {
        cwd: repoRoot,
        shell: false,
        encoding: 'utf8',
        timeout: 180_000,
      });
      if (built.status !== 0) throw new Error(`npm run build:all failed before packing N: ${built.stderr || built.stdout}`);
      const packDir = join(workDir, 'pack-current');
      mkdirSync(packDir, { recursive: true });
      const pack = spawnSync(process.execPath, [npmCli, 'pack', '--ignore-scripts', '--pack-destination', packDir], {
        cwd: repoRoot,
        shell: false,
        encoding: 'utf8',
        timeout: 120_000,
      });
      if (pack.status !== 0) throw new Error(`npm pack failed: ${pack.stderr || pack.stdout}`);
      const name = pack.stdout.trim().split(/\r?\n/u).at(-1)!;
      currentTarballPath = join(packDir, name);
      currentSource = 'built-from-source';
    }
    const currentSha256 = sha256File(currentTarballPath);

    // Prepare tarball N-1 (previous release).
    let previousTarballPath: string;
    let previousSource: 'downloaded-release' | 'supplied-tarball';
    if (options.previousTarball) {
      previousTarballPath = resolve(options.previousTarball);
      const actualSha = sha256File(previousTarballPath);
      if (options.previousSha256 && actualSha !== options.previousSha256) {
        throw new Error(`Previous tarball SHA-256 mismatch: expected ${options.previousSha256}, got ${actualSha}`);
      }
      previousSource = 'supplied-tarball';
    } else {
      const downloadDir = join(workDir, 'download-previous');
      mkdirSync(downloadDir, { recursive: true });
      previousTarballPath = await downloadPinnedTarball(
        DEFAULT_PREVIOUS_RELEASE.tag,
        DEFAULT_PREVIOUS_RELEASE.assetName,
        DEFAULT_PREVIOUS_RELEASE.url,
        DEFAULT_PREVIOUS_RELEASE.sha256,
        join(downloadDir, DEFAULT_PREVIOUS_RELEASE.assetName),
      );
      previousSource = 'downloaded-release';
    }
    const previousSha256 = sha256File(previousTarballPath);

    // Install both packages in isolated prefixes and enforce strict version order N > N-1.
    const currentPkg = installTarball(npmCli, currentTarballPath, join(workDir, 'install-current'));
    const previousPkg = installTarball(npmCli, previousTarballPath, join(workDir, 'install-previous'));
    assertRollbackVersionOrder(currentPkg.version, previousPkg.version);

    // Create shared test workspace.
    const fixtureRoot = join(workDir, 'fixture');
    createFixtureRepo(fixtureRoot);

    // ---- Step 1: Version N ----
    parseJsonOutput('N track create RB-T1', runCli(currentPkg.cliPath, ['track', 'create', '--id', 'RB-T1', '--title', 'Verified task on N', '--file', 'src/a.ts', '--file', 'test/a.test.ts', '--root', fixtureRoot]));
    const verified = parseJsonOutput('N verify RB-T1', runCli(currentPkg.cliPath, ['verify', 'RB-T1', '--test', 'test/a.test.ts', '--root', fixtureRoot, '--', process.execPath, '--test', 'test/a.test.ts']));
    const verifiedStatus = String((verified.verdict as { status?: unknown } | undefined)?.status ?? '');
    assert.equal(verifiedStatus, 'done', `expected RB-T1 done on N, got ${JSON.stringify(verified)}`);

    parseJsonOutput('N track create RB-T2', runCli(currentPkg.cliPath, ['track', 'create', '--id', 'RB-T2', '--title', 'Active task across rollback', '--file', 'src/a.ts', '--root', fixtureRoot]));
    parseJsonOutput('N track update RB-T2', runCli(currentPkg.cliPath, ['track', 'update', '--id', 'RB-T2', '--status', 'in_progress', '--root', fixtureRoot]));
    parseJsonOutput('N note decision', runCli(currentPkg.cliPath, ['note', 'decision', '--text', 'Rollback rehearsal decision written on N', '--file', 'src/a.ts', '--root', fixtureRoot]));

    const step1Export = parseJsonOutput('N export', runCli(currentPkg.cliPath, ['export', '--root', fixtureRoot]));
    const step1Tasks = taskSummaryMap(step1Export);
    assert.equal(step1Tasks.get('RB-T1'), 'done');
    assert.equal(step1Tasks.get('RB-T2'), 'in_progress');
    const step1Ledger = snapshotLedgerOnDisk(fixtureRoot);
    assert.ok(step1Ledger.eventIds.length >= 5, 'expected committed ledger events after Step 1');

    // ---- Step 2: Rollback to Version N-1 ----
    let step2Outcome: 'read-write-ok' | 'rejected-newer-fail-closed';
    let step2TaskIds: string[] = [];
    let step2Ledger: LedgerDiskSnapshot;
    let ledgerUnchangedOnReject: boolean | undefined;
    let rejectDetail: string | undefined;

    if (expectPreviousRejectNewer) {
      const prevBrief = runCli(previousPkg.cliPath, ['brief', '--json', '--root', fixtureRoot]);
      const classification = classifyNewerLedgerRejection(prevBrief, options.expectedRejectPattern);
      assert.equal(
        classification.kind,
        'business-rejection',
        `N-1 failed with ${classification.kind} (${classification.reason}): ${classification.excerpt}`,
      );
      step2Ledger = snapshotLedgerOnDisk(fixtureRoot);
      ledgerUnchangedOnReject = JSON.stringify(step2Ledger.segmentDigests) === JSON.stringify(step1Ledger.segmentDigests);
      assert.equal(ledgerUnchangedOnReject, true, 'N-1 must not mutate or truncate ledger segments when refusing newer format');
      step2Outcome = 'rejected-newer-fail-closed';
      rejectDetail = `${classification.reason}: ${classification.excerpt}`;
    } else {
      const step2Export = parseJsonOutput('N-1 export', runCli(previousPkg.cliPath, ['export', '--root', fixtureRoot]));
      const step2Tasks = taskSummaryMap(step2Export);
      assert.equal(step2Tasks.get('RB-T1'), 'done', 'N-1 must preserve RB-T1 done status');
      assert.equal(step2Tasks.get('RB-T2'), 'in_progress', 'N-1 must preserve RB-T2 in_progress status');
      const step2Brief = parseJsonOutput('N-1 brief', runCli(previousPkg.cliPath, ['brief', '--json', '--root', fixtureRoot]));
      assert.equal(JSON.stringify(step2Brief).includes('Rollback rehearsal decision written on N'), true, 'N-1 brief must see note written on N');

      parseJsonOutput('N-1 track create RB-T3', runCli(previousPkg.cliPath, ['track', 'create', '--id', 'RB-T3', '--title', 'Task created during N-1 rollback', '--file', 'src/a.ts', '--root', fixtureRoot]));
      parseJsonOutput('N-1 note memory', runCli(previousPkg.cliPath, ['note', 'memory', '--text', 'Note written during N-1 rollback', '--file', 'src/a.ts', '--root', fixtureRoot]));

      step2Ledger = snapshotLedgerOnDisk(fixtureRoot);
      assert.deepEqual(missingIds(step1Ledger.eventIds, step2Ledger.eventIds), [], 'N-1 must not lose any event from N');
      assert.ok(step2Ledger.eventIds.length > step1Ledger.eventIds.length, 'N-1 writes must append new events');
      step2TaskIds = ['RB-T1', 'RB-T2', 'RB-T3'];
      step2Outcome = 'read-write-ok';
    }

    // ---- Step 3: Re-upgrade back to Version N ----
    const step3BeforeWriteExport = parseJsonOutput('N re-upgrade export (before write)', runCli(currentPkg.cliPath, ['export', '--root', fixtureRoot]));
    const step3BeforeWriteTasks = taskSummaryMap(step3BeforeWriteExport);
    const expectedBeforeWriteTaskIds = expectPreviousRejectNewer ? ['RB-T1', 'RB-T2'] : ['RB-T1', 'RB-T2', 'RB-T3'];
    assert.deepEqual(missingIds(expectedBeforeWriteTaskIds, [...step3BeforeWriteTasks.keys()].sort()), []);
    const step3BeforeWriteLedger = snapshotLedgerOnDisk(fixtureRoot);

    // Perform a post-reupgrade write on N, then start a fresh CLI process to verify
    // persistence of all tasks (including RB-T4) and strictly grown event count.
    parseJsonOutput('N post-reupgrade track create RB-T4', runCli(currentPkg.cliPath, ['track', 'create', '--id', 'RB-T4', '--title', 'Post re-upgrade task on N', '--file', 'src/a.ts', '--root', fixtureRoot]));

    const step3AfterWriteExport = parseJsonOutput('N fresh export (after RB-T4 write)', runCli(currentPkg.cliPath, ['export', '--root', fixtureRoot]));
    const step3Tasks = taskSummaryMap(step3AfterWriteExport);
    const expectedAllTaskIds = expectPreviousRejectNewer ? ['RB-T1', 'RB-T2', 'RB-T4'] : ['RB-T1', 'RB-T2', 'RB-T3', 'RB-T4'];
    const actualTaskIds = [...step3Tasks.keys()].sort();
    const lostTaskIds = missingIds(expectedAllTaskIds, actualTaskIds);
    assert.deepEqual(lostTaskIds, [], `lost tasks after N -> N-1 -> N + write: ${lostTaskIds.join(', ')}`);
    assert.equal(step3Tasks.get('RB-T1'), 'done');
    assert.equal(step3Tasks.get('RB-T2'), 'in_progress');
    if (!expectPreviousRejectNewer) assert.equal(step3Tasks.get('RB-T3'), 'in_progress');
    assert.equal(step3Tasks.get('RB-T4'), 'in_progress');

    const step3Brief = parseJsonOutput('N fresh brief (after RB-T4 write)', runCli(currentPkg.cliPath, ['brief', '--json', '--root', fixtureRoot]));
    const briefText = JSON.stringify(step3Brief);
    const notesPreserved = briefText.includes('Rollback rehearsal decision written on N')
      && (expectPreviousRejectNewer || briefText.includes('Note written during N-1 rollback'));
    assert.equal(notesPreserved, true, 'all notes written before and during rollback must survive re-upgrade');

    const step3AfterWriteLedger = snapshotLedgerOnDisk(fixtureRoot);
    assert.ok(
      step3AfterWriteLedger.eventIds.length > step3BeforeWriteLedger.eventIds.length,
      `expected ledger event count to grow after RB-T4 write (${step3BeforeWriteLedger.eventIds.length} -> ${step3AfterWriteLedger.eventIds.length})`,
    );
    const expectedEventIds = expectPreviousRejectNewer ? step1Ledger.eventIds : step2Ledger.eventIds;
    const lostEventIds = missingIds(expectedEventIds, step3AfterWriteLedger.eventIds);
    assert.deepEqual(lostEventIds, [], `lost ledger events after N -> N-1 -> N: ${lostEventIds.join(', ')}`);

    // Until S2 item 3 finalizes the newer-ledger error-code contract, do not emit
    // `verdict: 'passed'` for the incompatible-ledger rejection mode.
    const compatibilityContractStatus = expectPreviousRejectNewer
      ? 'unverified-pending-s2-3'
      : 'verified-same-ledger-format';
    const verdict = expectPreviousRejectNewer ? 'unverified-pending-s2-3' : 'passed';

    return {
      schema: 'ano.rollback-rehearsal/2',
      generatedAt: new Date().toISOString(),
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      current: { version: currentPkg.version, tarball: basename(currentTarballPath), sha256: currentSha256, source: currentSource },
      previous: { version: previousPkg.version, tarball: basename(previousTarballPath), sha256: previousSha256, source: previousSource },
      versionOrder: { current: currentPkg.version, previous: previousPkg.version, relation: 'current > previous' },
      expectPreviousRejectNewer,
      compatibilityContractStatus,
      phases: {
        step1_current: {
          eventCount: step1Ledger.eventIds.length,
          taskIds: [...step1Tasks.keys()].sort(),
          verifiedTaskStatus: verifiedStatus,
        },
        step2_previous: {
          outcome: step2Outcome,
          eventCount: step2Ledger.eventIds.length,
          taskIds: step2TaskIds,
          ...(ledgerUnchangedOnReject === undefined ? {} : { ledgerUnchangedOnReject }),
          ...(rejectDetail === undefined ? {} : { rejectDetail }),
        },
        step3_current_again: {
          eventCountBeforeWrite: step3BeforeWriteLedger.eventIds.length,
          eventCountAfterWrite: step3AfterWriteLedger.eventIds.length,
          taskIds: actualTaskIds,
          postReupgradeWriteVerified: true,
          lostEventIds,
          lostTaskIds,
          notesPreserved,
        },
      },
      verdict,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function readArgValue(argv: readonly string[], flag: string): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === flag) return argv[index + 1];
    if (token.startsWith(`${flag}=`)) return token.slice(flag.length + 1);
  }
  return undefined;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const currentTarball = readArgValue(argv, '--current-tarball') ?? process.env.ANO_ROLLBACK_CURRENT_TARBALL;
  const previousTarball = readArgValue(argv, '--previous-tarball') ?? process.env.ANO_ROLLBACK_PREVIOUS_TARBALL;
  const previousSha256 = readArgValue(argv, '--previous-sha256') ?? process.env.ANO_ROLLBACK_PREVIOUS_SHA256;
  const rejectCodeArg = readArgValue(argv, '--expected-reject-code');
  const outputPath = readArgValue(argv, '--output');
  const expectPreviousRejectNewer = argv.includes('--expect-previous-reject-newer');

  const report = await runRollbackRehearsal({
    ...(currentTarball === undefined ? {} : { currentTarball }),
    ...(previousTarball === undefined ? {} : { previousTarball }),
    ...(previousSha256 === undefined ? {} : { previousSha256 }),
    ...(rejectCodeArg === undefined ? {} : { expectedRejectPattern: new RegExp(rejectCodeArg.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u') }),
    expectPreviousRejectNewer,
  });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (outputPath !== undefined) writeFileSync(resolve(outputPath), text, 'utf8');
  process.stdout.write(text);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
