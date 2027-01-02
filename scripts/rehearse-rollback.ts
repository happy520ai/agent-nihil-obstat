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
 * Installs two real `.tgz` packages (current version N and previous release N-1)
 * into isolated prefixes, executes real CLI workflows on one shared Git+Node
 * project workspace across N -> N-1 -> N, and verifies zero lost tasks, zero
 * lost notes, and zero lost ledger events.
 *
 * Defaults:
 * - Version N: packs the current repository (`npm pack --ignore-scripts`) unless
 *   `--current-tarball` / `ANO_ROLLBACK_CURRENT_TARBALL` is supplied.
 * - Version N-1: downloads published `v0.1.0` from GitHub Releases and verifies
 *   its pinned SHA-256 unless `--previous-tarball` / `ANO_ROLLBACK_PREVIOUS_TARBALL`
 *   is supplied (for offline runs or testing other N-1 packages).
 */

export const DEFAULT_PREVIOUS_RELEASE = {
  tag: 'v0.1.0',
  version: '0.1.0',
  assetName: 'agent-nihil-obstat-0.1.0.tgz',
  url: 'https://github.com/happy520ai/agent-nihil-obstat/releases/download/v0.1.0/agent-nihil-obstat-0.1.0.tgz',
  sha256: 'b5fa6ae7df267465c301b8161f70ada08dd4ff510146585e98a3af7b3fee09ed',
} as const;

export interface RollbackRehearsalOptions {
  readonly currentTarball?: string;
  readonly previousTarball?: string;
  readonly previousSha256?: string;
  readonly expectPreviousRejectNewer?: boolean;
  readonly repoRoot?: string;
}

export interface LedgerDiskSnapshot {
  readonly segmentFiles: readonly string[];
  readonly eventIds: readonly string[];
  readonly segmentDigests: Readonly<Record<string, string>>;
}

export interface RollbackRehearsalReport {
  readonly schema: 'ano.rollback-rehearsal/1';
  readonly generatedAt: string;
  readonly node: string;
  readonly platform: string;
  readonly arch: string;
  readonly current: { readonly version: string; readonly tarball: string; readonly sha256: string };
  readonly previous: { readonly version: string; readonly tarball: string; readonly sha256: string };
  readonly expectPreviousRejectNewer: boolean;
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
      readonly eventCount: number;
      readonly taskIds: readonly string[];
      readonly lostEventIds: readonly string[];
      readonly lostTaskIds: readonly string[];
      readonly notesPreserved: boolean;
    };
  };
  readonly verdict: 'passed' | 'failed';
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
    // Developer hosts behind a proxy may route `gh` but not Node's default fetch.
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

function runCli(cliPath: string, args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    shell: false,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, ANO_SELFHOST: '0' },
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function parseJsonOutput(label: string, output: { status: number | null; stdout: string; stderr: string }): Record<string, unknown> {
  if (output.status !== 0) {
    throw new Error(`${label} failed (exit ${String(output.status)}): ${output.stderr || output.stdout}`);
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
    // Prepare tarball N (current version).
    let currentTarballPath: string;
    if (options.currentTarball) {
      currentTarballPath = resolve(options.currentTarball);
    } else {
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
    }
    const currentSha256 = sha256File(currentTarballPath);

    // Prepare tarball N-1 (previous release).
    let previousTarballPath: string;
    if (options.previousTarball) {
      previousTarballPath = resolve(options.previousTarball);
      const actualSha = sha256File(previousTarballPath);
      if (options.previousSha256 && actualSha !== options.previousSha256) {
        throw new Error(`Previous tarball SHA-256 mismatch: expected ${options.previousSha256}, got ${actualSha}`);
      }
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
    }
    const previousSha256 = sha256File(previousTarballPath);

    // Install both packages in isolated prefixes.
    const currentPkg = installTarball(npmCli, currentTarballPath, join(workDir, 'install-current'));
    const previousPkg = installTarball(npmCli, previousTarballPath, join(workDir, 'install-previous'));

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
      assert.notEqual(prevBrief.status, 0, 'expected N-1 to refuse newer incompatible ledger format fail-closed');
      step2Ledger = snapshotLedgerOnDisk(fixtureRoot);
      ledgerUnchangedOnReject = JSON.stringify(step2Ledger.segmentDigests) === JSON.stringify(step1Ledger.segmentDigests);
      assert.equal(ledgerUnchangedOnReject, true, 'N-1 must not mutate or truncate ledger segments when refusing newer format');
      step2Outcome = 'rejected-newer-fail-closed';
      rejectDetail = (prevBrief.stderr || prevBrief.stdout).trim().slice(0, 300);
    } else {
      const step2Export = parseJsonOutput('N-1 export', runCli(previousPkg.cliPath, ['export', '--root', fixtureRoot]));
      const step2Tasks = taskSummaryMap(step2Export);
      assert.equal(step2Tasks.get('RB-T1'), 'done', 'N-1 must preserve RB-T1 done status');
      assert.equal(step2Tasks.get('RB-T2'), 'in_progress', 'N-1 must preserve RB-T2 in_progress status');
      const step2Brief = parseJsonOutput('N-1 brief', runCli(previousPkg.cliPath, ['brief', '--json', '--root', fixtureRoot]));
      assert.equal(JSON.stringify(step2Brief).includes('Rollback rehearsal decision written on N'), true, 'N-1 brief must see note written on N');

      // Record additional work while rolled back on N-1.
      parseJsonOutput('N-1 track create RB-T3', runCli(previousPkg.cliPath, ['track', 'create', '--id', 'RB-T3', '--title', 'Task created during N-1 rollback', '--file', 'src/a.ts', '--root', fixtureRoot]));
      parseJsonOutput('N-1 note memory', runCli(previousPkg.cliPath, ['note', 'memory', '--text', 'Note written during N-1 rollback', '--file', 'src/a.ts', '--root', fixtureRoot]));

      step2Ledger = snapshotLedgerOnDisk(fixtureRoot);
      assert.deepEqual(missingIds(step1Ledger.eventIds, step2Ledger.eventIds), [], 'N-1 must not lose any event from N');
      assert.ok(step2Ledger.eventIds.length > step1Ledger.eventIds.length, 'N-1 writes must append new events');
      step2TaskIds = ['RB-T1', 'RB-T2', 'RB-T3'];
      step2Outcome = 'read-write-ok';
    }

    // ---- Step 3: Re-upgrade back to Version N ----
    const step3Export = parseJsonOutput('N re-upgrade export', runCli(currentPkg.cliPath, ['export', '--root', fixtureRoot]));
    const step3Tasks = taskSummaryMap(step3Export);
    const expectedTaskIds = expectPreviousRejectNewer ? ['RB-T1', 'RB-T2'] : ['RB-T1', 'RB-T2', 'RB-T3'];
    const actualTaskIds = [...step3Tasks.keys()].sort();
    const lostTaskIds = missingIds(expectedTaskIds, actualTaskIds);
    assert.deepEqual(lostTaskIds, [], `lost tasks after N -> N-1 -> N: ${lostTaskIds.join(', ')}`);
    assert.equal(step3Tasks.get('RB-T1'), 'done');
    assert.equal(step3Tasks.get('RB-T2'), 'in_progress');
    if (!expectPreviousRejectNewer) assert.equal(step3Tasks.get('RB-T3'), 'in_progress');

    const step3Brief = parseJsonOutput('N re-upgrade brief', runCli(currentPkg.cliPath, ['brief', '--json', '--root', fixtureRoot]));
    const briefText = JSON.stringify(step3Brief);
    const notesPreserved = briefText.includes('Rollback rehearsal decision written on N')
      && (expectPreviousRejectNewer || briefText.includes('Note written during N-1 rollback'));
    assert.equal(notesPreserved, true, 'all notes written before and during rollback must survive re-upgrade');

    // Verify writes continue working cleanly after re-upgrade.
    parseJsonOutput('N post-reupgrade track create RB-T4', runCli(currentPkg.cliPath, ['track', 'create', '--id', 'RB-T4', '--title', 'Post re-upgrade task on N', '--file', 'src/a.ts', '--root', fixtureRoot]));

    const step3Ledger = snapshotLedgerOnDisk(fixtureRoot);
    const expectedEventIds = expectPreviousRejectNewer ? step1Ledger.eventIds : step2Ledger.eventIds;
    const lostEventIds = missingIds(expectedEventIds, step3Ledger.eventIds);
    assert.deepEqual(lostEventIds, [], `lost ledger events after N -> N-1 -> N: ${lostEventIds.join(', ')}`);

    return {
      schema: 'ano.rollback-rehearsal/1',
      generatedAt: new Date().toISOString(),
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      current: { version: currentPkg.version, tarball: basename(currentTarballPath), sha256: currentSha256 },
      previous: { version: previousPkg.version, tarball: basename(previousTarballPath), sha256: previousSha256 },
      expectPreviousRejectNewer,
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
          eventCount: step3Ledger.eventIds.length,
          taskIds: actualTaskIds,
          lostEventIds,
          lostTaskIds,
          notesPreserved,
        },
      },
      verdict: 'passed',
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
  const outputPath = readArgValue(argv, '--output');
  const expectPreviousRejectNewer = argv.includes('--expect-previous-reject-newer');

  const report = await runRollbackRehearsal({
    ...(currentTarball === undefined ? {} : { currentTarball }),
    ...(previousTarball === undefined ? {} : { previousTarball }),
    ...(previousSha256 === undefined ? {} : { previousSha256 }),
    expectPreviousRejectNewer,
  });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (outputPath !== undefined) writeFileSync(resolve(outputPath), text, 'utf8');
  process.stdout.write(text);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
