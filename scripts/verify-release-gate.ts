import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Fail-closed helper for `.github/workflows/release.yml`.
 *
 * Enforces:
 * - strict semver tag (`refs/tags/vX.Y.Z[-pre]`) matching `package.json` version;
 * - commit ancestry on `origin/main` in real release mode;
 * - verified green `ci-ok` check-run on the exact commit SHA via GitHub Checks API;
 * - SHA-256 verification of the single built tarball and CycloneDX SBOM across jobs;
 * - smoke-report integrity (`verdict === 'passed'` and matching `tarball.sha256`).
 */

export interface ParsedReleaseTag {
  readonly tag: string;
  readonly version: string;
  readonly prerelease: boolean;
}

export interface CheckRunSummary {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly head_sha: string;
  readonly html_url?: string;
}

export interface CiOkEvaluation {
  readonly ok: boolean;
  readonly runId?: number;
  readonly htmlUrl?: string;
  readonly reason?: string;
}

export interface ReleaseGateInput {
  readonly eventName: string;
  readonly ref: string;
  readonly sha: string;
  readonly repository: string;
  readonly packageVersion: string;
  readonly expectedVersionInput?: string;
  readonly dryRunInput?: string;
  readonly token: string;
  readonly rootDir: string;
  readonly mainRef?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface ReleaseGateResult {
  readonly mode: 'release' | 'rehearsal';
  readonly tag: string;
  readonly version: string;
  readonly prerelease: boolean;
  readonly ciOkVerified: boolean;
  readonly ciOkSha: string;
  readonly ciOkRunId: number;
  readonly ciOkUrl: string;
  readonly ciOkNote: string;
}

// Strict SemVer 2.0.0 (major.minor.patch with optional pre-release; no build metadata in git tags).
const STRICT_SEMVER_CORE = '(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)';
const STRICT_PRERELEASE_ID = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
const SEMVER_VERSION_PATTERN = new RegExp(`^${STRICT_SEMVER_CORE}(?:-${STRICT_PRERELEASE_ID}(?:\\.${STRICT_PRERELEASE_ID})*)?$`, 'u');
const RELEASE_TAG_REF_PATTERN = new RegExp(`^refs/tags/(v(${STRICT_SEMVER_CORE}(?:-${STRICT_PRERELEASE_ID}(?:\\.${STRICT_PRERELEASE_ID})*)?))$`, 'u');
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u;

export function parseReleaseTag(ref: string): ParsedReleaseTag {
  const match = RELEASE_TAG_REF_PATTERN.exec(ref.trim());
  if (match === null) {
    throw new Error(`Invalid release tag ref ${JSON.stringify(ref)}; expected refs/tags/vX.Y.Z or refs/tags/vX.Y.Z-prerelease`);
  }
  const tag = match[1]!;
  const version = match[2]!;
  return { tag, version, prerelease: version.includes('-') };
}

export function assertTagMatchesPackageVersion(tagVersion: string, packageVersion: string): void {
  if (!SEMVER_VERSION_PATTERN.test(packageVersion)) {
    throw new Error(`package.json version is not valid semver: ${JSON.stringify(packageVersion)}`);
  }
  if (tagVersion !== packageVersion) {
    throw new Error(`Release tag version (${tagVersion}) does not match package.json version (${packageVersion})`);
  }
}

/**
 * Evaluate GitHub check-runs for exact `ci-ok` success on `targetSha`.
 * Requires at least one matching check-run and requires the newest check-run
 * (highest id) to be `completed` with `conclusion === 'success'`.
 */
export function evaluateCiOkCheckRuns(checkRuns: readonly CheckRunSummary[], targetSha: string): CiOkEvaluation {
  const matching = checkRuns
    .filter((run) => run.name === 'ci-ok' && run.head_sha === targetSha)
    .sort((a, b) => b.id - a.id);
  const latest = matching[0];
  if (latest === undefined) {
    return { ok: false, reason: `no ci-ok check-run found for commit ${targetSha}` };
  }
  if (latest.status !== 'completed') {
    return { ok: false, runId: latest.id, reason: `latest ci-ok check-run (${latest.id}) is ${latest.status}, not completed` };
  }
  if (latest.conclusion !== 'success') {
    return { ok: false, runId: latest.id, reason: `latest ci-ok check-run (${latest.id}) concluded ${String(latest.conclusion)}, not success` };
  }
  return {
    ok: true,
    runId: latest.id,
    ...(latest.html_url === undefined ? {} : { htmlUrl: latest.html_url }),
  };
}

export async function fetchCiOkCheckRuns(
  repository: string,
  sha: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CheckRunSummary[]> {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository)) {
    throw new Error(`Invalid repository identifier: ${repository}`);
  }
  if (!/^[a-f0-9]{40}$/iu.test(sha)) {
    throw new Error(`Invalid commit SHA: ${sha}`);
  }
  if (!token) {
    throw new Error('GITHUB_TOKEN is required to verify ci-ok check status');
  }
  const runs: CheckRunSummary[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const url = `https://api.github.com/repos/${repository}/commits/${sha}/check-runs?check_name=ci-ok&per_page=100&page=${page}`;
    const response = await fetchImpl(url, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'agent-nihil-obstat-release-gate',
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new Error(`GitHub Checks API returned HTTP ${response.status} for ${sha}`);
    }
    const body = (await response.json()) as { check_runs?: unknown };
    if (!body || !Array.isArray(body.check_runs)) {
      throw new Error('GitHub Checks API response is missing check_runs array');
    }
    for (const item of body.check_runs) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
      const record = item as Record<string, unknown>;
      if (typeof record.id !== 'number' || typeof record.name !== 'string' || typeof record.status !== 'string' || typeof record.head_sha !== 'string') {
        continue;
      }
      runs.push({
        id: record.id,
        name: record.name,
        status: record.status,
        conclusion: typeof record.conclusion === 'string' ? record.conclusion : null,
        head_sha: record.head_sha,
        ...(typeof record.html_url === 'string' ? { html_url: record.html_url } : {}),
      });
    }
    if (body.check_runs.length < 100) break;
  }
  return runs;
}

export function assertCommitOnMain(rootDir: string, commitSha: string, mainRef = 'origin/main'): void {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', commitSha, mainRef], {
      cwd: rootDir,
      stdio: 'pipe',
    });
  } catch {
    throw new Error(`Release commit ${commitSha} is not an ancestor of ${mainRef}`);
  }
}

export function resolveGitCommitSha(rootDir: string, ref: string): string {
  const stdout = execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (!/^[a-f0-9]{40}$/iu.test(stdout)) {
    throw new Error(`Could not resolve commit SHA for ${ref}`);
  }
  return stdout;
}

/** Hash a regular, non-symlink file and assert its SHA-256 matches `expectedSha256`. */
export function verifyFileSha256(filePath: string, expectedSha256: string): string {
  if (!SHA256_HEX_PATTERN.test(expectedSha256)) {
    throw new Error(`Expected SHA-256 must be 64 lowercase hex characters, got ${JSON.stringify(expectedSha256)}`);
  }
  const absolute = resolve(filePath);
  const stats = lstatSync(absolute);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`Artifact must be a regular, non-symlink file: ${absolute}`);
  }
  const actual = createHash('sha256').update(readFileSync(absolute)).digest('hex');
  if (actual !== expectedSha256) {
    throw new Error(`Artifact SHA-256 mismatch for ${absolute}: expected ${expectedSha256}, got ${actual}`);
  }
  return actual;
}

/** Verify the generated CycloneDX SBOM matches the expected package identity and is non-empty. */
export function validateCycloneDxSbom(sbomPath: string, expectedName: string, expectedVersion: string): {
  readonly bomFormat: string;
  readonly specVersion: string;
  readonly componentCount: number;
  readonly sha256: string;
} {
  const absolute = resolve(sbomPath);
  const stats = lstatSync(absolute);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`SBOM must be a regular, non-symlink file: ${absolute}`);
  }
  const raw = readFileSync(absolute);
  const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
  if (parsed.bomFormat !== 'CycloneDX') {
    throw new Error(`SBOM bomFormat must be CycloneDX, got ${String(parsed.bomFormat)}`);
  }
  if (typeof parsed.specVersion !== 'string' || parsed.specVersion.length === 0) {
    throw new Error('SBOM is missing specVersion');
  }
  const metadata = parsed.metadata as Record<string, unknown> | undefined;
  const component = metadata?.component as Record<string, unknown> | undefined;
  const expectedPurl = `pkg:npm/${expectedName}@${expectedVersion}`;
  if (component?.purl !== expectedPurl) {
    throw new Error(`SBOM metadata.component.purl mismatch: expected ${expectedPurl}, got ${String(component?.purl)}`);
  }
  if (!Array.isArray(parsed.components) || parsed.components.length === 0) {
    throw new Error('SBOM components array must be non-empty');
  }
  return {
    bomFormat: 'CycloneDX',
    specVersion: parsed.specVersion,
    componentCount: parsed.components.length,
    sha256: createHash('sha256').update(raw).digest('hex'),
  };
}

/** Verify `docs/evidence/package-smoke.json` passed against the exact built tarball hash. */
export function verifySmokeReport(reportPath: string, expectedTarballSha256: string): void {
  if (!SHA256_HEX_PATTERN.test(expectedTarballSha256)) {
    throw new Error(`Expected tarball SHA-256 must be 64 lowercase hex characters, got ${JSON.stringify(expectedTarballSha256)}`);
  }
  const report = JSON.parse(readFileSync(resolve(reportPath), 'utf8')) as {
    verdict?: unknown;
    tarball?: { sha256?: unknown };
  };
  if (report.verdict !== 'passed') {
    throw new Error(`Smoke report verdict is ${String(report.verdict)}, expected passed`);
  }
  if (report.tarball?.sha256 !== expectedTarballSha256) {
    throw new Error(`Smoke report tarball SHA-256 (${String(report.tarball?.sha256)}) does not match built tarball (${expectedTarballSha256})`);
  }
}

export async function runReleaseGate(input: ReleaseGateInput): Promise<ReleaseGateResult> {
  const mainRef = input.mainRef ?? 'origin/main';
  const isTagRelease = input.eventName === 'push' && input.ref.startsWith('refs/tags/');

  if (isTagRelease) {
    const parsed = parseReleaseTag(input.ref);
    assertTagMatchesPackageVersion(parsed.version, input.packageVersion);
    assertCommitOnMain(input.rootDir, input.sha, mainRef);
    const runs = await fetchCiOkCheckRuns(input.repository, input.sha, input.token, input.fetchImpl);
    const evaluation = evaluateCiOkCheckRuns(runs, input.sha);
    if (!evaluation.ok || evaluation.runId === undefined) {
      throw new Error(`Release blocked: ${evaluation.reason ?? 'ci-ok check did not pass'}`);
    }
    return {
      mode: 'release',
      tag: parsed.tag,
      version: parsed.version,
      prerelease: parsed.prerelease,
      ciOkVerified: true,
      ciOkSha: input.sha,
      ciOkRunId: evaluation.runId,
      ciOkUrl: evaluation.htmlUrl ?? '',
      ciOkNote: 'ci-ok passed on tagged commit',
    };
  }

  if (input.eventName !== 'workflow_dispatch' && input.eventName !== 'pull_request') {
    throw new Error(`Unsupported release workflow trigger: ${input.eventName} (${input.ref})`);
  }
  if (input.eventName === 'workflow_dispatch' && input.dryRunInput !== undefined && input.dryRunInput !== '' && input.dryRunInput !== 'true') {
    throw new Error('workflow_dispatch only supports dry_run=true rehearsal; real releases must be triggered by pushing a vX.Y.Z tag');
  }

  // Rehearsal mode: never publishes a GitHub Release; exercises the exact version
  // matching and GitHub Checks API `ci-ok` lookup before build/smoke/attest.
  const rawExpected = input.expectedVersionInput?.trim();
  const rehearsalTagRef = rawExpected
    ? (rawExpected.startsWith('refs/tags/') ? rawExpected : `refs/tags/${rawExpected.startsWith('v') ? rawExpected : `v${rawExpected}`}`)
    : `refs/tags/v${input.packageVersion}`;
  const parsed = parseReleaseTag(rehearsalTagRef);
  assertTagMatchesPackageVersion(parsed.version, input.packageVersion);

  // Query the live GitHub Checks API (validates `checks: read` permission and response
  // parsing). If `ci-ok` on HEAD is still running concurrently during PR/branch rehearsal,
  // record `ciOkVerified=false` and continue pre-approval rehearsal (`publish` is hard-gated
  // on both `mode === 'release'` and `ci_ok_verified === 'true'`).
  let targetSha = input.sha;
  const headRuns = await fetchCiOkCheckRuns(input.repository, targetSha, input.token, input.fetchImpl);
  let evaluation = evaluateCiOkCheckRuns(headRuns, targetSha);
  if (!evaluation.ok) {
    const mainSha = resolveGitCommitSha(input.rootDir, mainRef);
    if (mainSha !== targetSha) {
      const mainRuns = await fetchCiOkCheckRuns(input.repository, mainSha, input.token, input.fetchImpl);
      const mainEval = evaluateCiOkCheckRuns(mainRuns, mainSha);
      if (mainEval.ok) {
        targetSha = mainSha;
        evaluation = mainEval;
      }
    }
  }
  return {
    mode: 'rehearsal',
    tag: parsed.tag,
    version: parsed.version,
    prerelease: parsed.prerelease,
    ciOkVerified: evaluation.ok,
    ciOkSha: targetSha,
    ciOkRunId: evaluation.runId ?? 0,
    ciOkUrl: evaluation.htmlUrl ?? '',
    ciOkNote: evaluation.ok
      ? `ci-ok verified on ${targetSha}`
      : `rehearsal only (publish blocked): ${evaluation.reason ?? 'ci-ok not yet green'}`,
  };
}

function writeGithubOutput(outputs: Record<string, string>): void {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value.replaceAll(/[\r\n]/gu, ' ')}`);
  appendFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
}

async function main(): Promise<void> {
  const rootDir = fileURLToPath(new URL('../', import.meta.url));
  const [command, ...rest] = process.argv.slice(2);

  if (command === 'gate') {
    const manifest = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')) as { version?: unknown };
    if (typeof manifest.version !== 'string') throw new Error('package.json is missing version');
    const result = await runReleaseGate({
      eventName: process.env.GITHUB_EVENT_NAME ?? '',
      ref: process.env.GITHUB_REF ?? '',
      sha: process.env.GITHUB_SHA ?? '',
      repository: process.env.GITHUB_REPOSITORY ?? '',
      packageVersion: manifest.version,
      ...(process.env.EXPECTED_VERSION ? { expectedVersionInput: process.env.EXPECTED_VERSION } : {}),
      ...(process.env.DRY_RUN !== undefined ? { dryRunInput: process.env.DRY_RUN } : {}),
      token: process.env.GITHUB_TOKEN ?? '',
      rootDir,
    });
    writeGithubOutput({
      mode: result.mode,
      tag: result.tag,
      version: result.version,
      prerelease: String(result.prerelease),
      ci_ok_verified: String(result.ciOkVerified),
      ci_ok_sha: result.ciOkSha,
      ci_ok_run_id: String(result.ciOkRunId),
      ci_ok_url: result.ciOkUrl,
      ci_ok_note: result.ciOkNote,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'verify-tarball') {
    const tarballPath = rest[0] ?? process.env.TARBALL_PATH;
    const expectedSha = rest[1] ?? process.env.TARBALL_SHA256;
    if (!tarballPath || !expectedSha) throw new Error('Usage: verify-tarball <path> <sha256>');
    const sha256 = verifyFileSha256(tarballPath, expectedSha);
    console.log(`Verified tarball SHA-256: ${sha256}`);
    return;
  }

  if (command === 'verify-sbom') {
    const sbomPath = rest[0] ?? process.env.SBOM_PATH;
    const expectedVersion = rest[1] ?? process.env.EXPECTED_VERSION;
    if (!sbomPath || !expectedVersion) throw new Error('Usage: verify-sbom <sbomPath> <version>');
    const manifest = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')) as { name?: unknown };
    if (typeof manifest.name !== 'string' || !manifest.name) throw new Error('package.json is missing name');
    const info = validateCycloneDxSbom(sbomPath, manifest.name, expectedVersion);
    writeGithubOutput({ sbom_sha256: info.sha256 });
    console.log(JSON.stringify(info, null, 2));
    return;
  }

  if (command === 'verify-smoke-report') {
    const reportPath = rest[0] ?? process.env.SMOKE_REPORT_PATH;
    const expectedSha = rest[1] ?? process.env.TARBALL_SHA256;
    if (!reportPath || !expectedSha) throw new Error('Usage: verify-smoke-report <reportPath> <tarballSha256>');
    verifySmokeReport(reportPath, expectedSha);
    console.log(`Verified smoke report matches tarball ${expectedSha}`);
    return;
  }

  throw new Error(`Unknown command: ${String(command)}`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
