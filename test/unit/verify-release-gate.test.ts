import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { onCleanup } from '../helpers/cleanup.ts';
import {
  assertCommitOnMain,
  assertTagMatchesPackageVersion,
  evaluateCiOkCheckRuns,
  parseReleaseTag,
  runReleaseGate,
  validateCycloneDxSbom,
  verifyFileSha256,
  verifySmokeReport,
} from '../../scripts/verify-release-gate.ts';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function createTempRepo(t: { after(cb: () => void | Promise<void>): void }): { dir: string; mainSha: string; sideSha: string } {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ano-release-gate-')));
  onCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'release-test@example.invalid');
  git('config', 'user.name', 'Release Test');
  writeFileSync(join(dir, 'a.txt'), 'main\n');
  git('add', '.');
  git('commit', '-qm', 'main commit');
  const mainSha = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', mainSha);
  git('checkout', '-qb', 'side');
  writeFileSync(join(dir, 'b.txt'), 'side\n');
  git('add', '.');
  git('commit', '-qm', 'side commit');
  const sideSha = git('rev-parse', 'HEAD');
  return { dir, mainSha, sideSha };
}

function fakeFetch(bySha: Record<string, Array<Record<string, unknown>>>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    const match = /\/commits\/([a-f0-9]{40})\/check-runs/u.exec(url);
    const sha = match?.[1] ?? '';
    return new Response(JSON.stringify({ check_runs: bySha[sha] ?? [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

test('parseReleaseTag and assertTagMatchesPackageVersion enforce strict SemVer 2.0.0 tags', () => {
  assert.deepEqual(parseReleaseTag('refs/tags/v1.0.0'), { tag: 'v1.0.0', version: '1.0.0', prerelease: false });
  assert.deepEqual(parseReleaseTag('refs/tags/v0.1.0-alpha.0'), { tag: 'v0.1.0-alpha.0', version: '0.1.0-alpha.0', prerelease: true });
  assert.deepEqual(parseReleaseTag('refs/tags/v0.9.0-rc.1'), { tag: 'v0.9.0-rc.1', version: '0.9.0-rc.1', prerelease: true });
  // Alphanumeric pre-release identifier with leading digits is valid per SemVer 2.0.0.
  assert.deepEqual(parseReleaseTag('refs/tags/v1.2.3-0.alpha.01a'), { tag: 'v1.2.3-0.alpha.01a', version: '1.2.3-0.alpha.01a', prerelease: true });

  // Non-tag refs, missing prefix, incomplete version, build metadata.
  assert.throws(() => parseReleaseTag('refs/heads/main'), /Invalid release tag ref/u);
  assert.throws(() => parseReleaseTag('refs/tags/1.0.0'), /Invalid release tag ref/u);
  assert.throws(() => parseReleaseTag('refs/tags/v1.0'), /Invalid release tag ref/u);
  assert.throws(() => parseReleaseTag('refs/tags/v1.0.0+meta'), /Invalid release tag ref/u);

  // Leading zeros in numeric core or numeric pre-release identifiers are invalid SemVer 2.0.0.
  assert.throws(() => parseReleaseTag('refs/tags/v01.0.0'), /Invalid release tag ref/u);
  assert.throws(() => parseReleaseTag('refs/tags/v1.02.0'), /Invalid release tag ref/u);
  assert.throws(() => parseReleaseTag('refs/tags/v1.0.03'), /Invalid release tag ref/u);
  assert.throws(() => parseReleaseTag('refs/tags/v1.0.0-01'), /Invalid release tag ref/u);
  assert.throws(() => parseReleaseTag('refs/tags/v1.0.0-rc.01'), /Invalid release tag ref/u);

  // Empty or illegal pre-release segments.
  assert.throws(() => parseReleaseTag('refs/tags/v1.0.0-'), /Invalid release tag ref/u);
  assert.throws(() => parseReleaseTag('refs/tags/v1.0.0-.rc'), /Invalid release tag ref/u);
  assert.throws(() => parseReleaseTag('refs/tags/v1.0.0-rc.'), /Invalid release tag ref/u);
  assert.throws(() => parseReleaseTag('refs/tags/v1.0.0-rc..1'), /Invalid release tag ref/u);
  assert.throws(() => parseReleaseTag('refs/tags/v1.0.0-rc_1'), /Invalid release tag ref/u);

  assert.doesNotThrow(() => assertTagMatchesPackageVersion('0.9.0', '0.9.0'));
  assert.throws(() => assertTagMatchesPackageVersion('0.9.0', '0.1.1'), /does not match package\.json/u);
  assert.throws(() => assertTagMatchesPackageVersion('0.9.0', '01.9.0'), /not valid semver/u);
});

test('evaluateCiOkCheckRuns requires the newest ci-ok check-run on the exact SHA to succeed', () => {
  const sha = 'a'.repeat(40);
  const otherSha = 'b'.repeat(40);

  assert.equal(evaluateCiOkCheckRuns([], sha).ok, false);
  assert.equal(
    evaluateCiOkCheckRuns([{ id: 1, name: 'ci-ok', status: 'completed', conclusion: 'success', head_sha: otherSha }], sha).ok,
    false,
  );
  assert.equal(
    evaluateCiOkCheckRuns([{ id: 2, name: 'ci-ok', status: 'in_progress', conclusion: null, head_sha: sha }], sha).ok,
    false,
  );
  assert.equal(
    evaluateCiOkCheckRuns([
      { id: 10, name: 'ci-ok', status: 'completed', conclusion: 'success', head_sha: sha },
      { id: 11, name: 'ci-ok', status: 'completed', conclusion: 'failure', head_sha: sha },
    ], sha).ok,
    false,
  );
  const passed = evaluateCiOkCheckRuns([
    { id: 10, name: 'ci-ok', status: 'completed', conclusion: 'failure', head_sha: sha },
    { id: 12, name: 'ci-ok', status: 'completed', conclusion: 'success', head_sha: sha, html_url: 'https://example.invalid/run/12' },
  ], sha);
  assert.equal(passed.ok, true);
  assert.equal(passed.runId, 12);
  assert.equal(passed.htmlUrl, 'https://example.invalid/run/12');
});

test('runReleaseGate enforces main ancestry and exact-SHA ci-ok in release mode, and never publishes in rehearsal mode', async (t) => {
  const { dir, mainSha, sideSha } = createTempRepo(t);

  // Release mode passes when tag matches package.json, commit is on origin/main, and ci-ok succeeded.
  const okRelease = await runReleaseGate({
    eventName: 'push',
    ref: 'refs/tags/v0.1.1',
    sha: mainSha,
    repository: 'happy520ai/agent-nihil-obstat',
    packageVersion: '0.1.1',
    token: 'synthetic-token',
    rootDir: dir,
    fetchImpl: fakeFetch({
      [mainSha]: [{ id: 99, name: 'ci-ok', status: 'completed', conclusion: 'success', head_sha: mainSha }],
    }),
  });
  assert.equal(okRelease.mode, 'release');
  assert.equal(okRelease.ciOkVerified, true);
  assert.equal(okRelease.tag, 'v0.1.1');
  assert.equal(okRelease.prerelease, false);

  // Release mode MUST refuse a tag on an unmerged side branch.
  assert.throws(() => assertCommitOnMain(dir, sideSha), /not an ancestor/u);
  await assert.rejects(
    () => runReleaseGate({
      eventName: 'push',
      ref: 'refs/tags/v0.1.1',
      sha: sideSha,
      repository: 'happy520ai/agent-nihil-obstat',
      packageVersion: '0.1.1',
      token: 'synthetic-token',
      rootDir: dir,
      fetchImpl: fakeFetch({
        [sideSha]: [{ id: 100, name: 'ci-ok', status: 'completed', conclusion: 'success', head_sha: sideSha }],
      }),
    }),
    /not an ancestor/u,
  );

  // Release mode MUST refuse when ci-ok failed or is absent (no fallback to origin/main).
  await assert.rejects(
    () => runReleaseGate({
      eventName: 'push',
      ref: 'refs/tags/v0.1.1',
      sha: mainSha,
      repository: 'happy520ai/agent-nihil-obstat',
      packageVersion: '0.1.1',
      token: 'synthetic-token',
      rootDir: dir,
      fetchImpl: fakeFetch({ [mainSha]: [] }),
    }),
    /Release blocked: no ci-ok/u,
  );

  // Rehearsal mode refuses dry_run=false on workflow_dispatch (real releases require a vX.Y.Z tag).
  await assert.rejects(
    () => runReleaseGate({
      eventName: 'workflow_dispatch',
      ref: 'refs/heads/main',
      sha: mainSha,
      repository: 'happy520ai/agent-nihil-obstat',
      packageVersion: '0.1.1',
      dryRunInput: 'false',
      token: 'synthetic-token',
      rootDir: dir,
      fetchImpl: fakeFetch({
        [mainSha]: [{ id: 101, name: 'ci-ok', status: 'completed', conclusion: 'success', head_sha: mainSha }],
      }),
    }),
    /dry_run=true/u,
  );

  // Rehearsal mode on workflow_dispatch / pull_request returns mode='rehearsal' and validates Checks API.
  const rehearsal = await runReleaseGate({
    eventName: 'workflow_dispatch',
    ref: 'refs/heads/side',
    sha: sideSha,
    repository: 'happy520ai/agent-nihil-obstat',
    packageVersion: '0.1.1',
    token: 'synthetic-token',
    rootDir: dir,
    fetchImpl: fakeFetch({
      [sideSha]: [],
      [mainSha]: [{ id: 101, name: 'ci-ok', status: 'completed', conclusion: 'success', head_sha: mainSha }],
    }),
  });
  assert.equal(rehearsal.mode, 'rehearsal');
  assert.equal(rehearsal.ciOkVerified, true);
  assert.equal(rehearsal.ciOkSha, mainSha);

  // When ci-ok is still pending during a PR rehearsal, rehearsal continues with ciOkVerified=false (publish stays hard-blocked).
  const rehearsalPending = await runReleaseGate({
    eventName: 'pull_request',
    ref: 'refs/pull/47/merge',
    sha: sideSha,
    repository: 'happy520ai/agent-nihil-obstat',
    packageVersion: '0.1.1',
    token: 'synthetic-token',
    rootDir: dir,
    fetchImpl: fakeFetch({ [sideSha]: [], [mainSha]: [] }),
  });
  assert.equal(rehearsalPending.mode, 'rehearsal');
  assert.equal(rehearsalPending.ciOkVerified, false);
  assert.match(rehearsalPending.ciOkNote, /publish blocked/u);
});

test('verifyFileSha256, validateCycloneDxSbom, and verifySmokeReport reject mismatches and symlinks', (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ano-release-artifacts-')));
  onCleanup(t, () => rmSync(dir, { recursive: true, force: true }));

  const tarball = join(dir, 'agent-nihil-obstat-0.1.1.tgz');
  writeFileSync(tarball, 'tarball-bytes');
  const expected = sha256('tarball-bytes');
  assert.equal(verifyFileSha256(tarball, expected), expected);
  assert.throws(() => verifyFileSha256(tarball, '0'.repeat(64)), /SHA-256 mismatch/u);

  const link = join(dir, 'link.tgz');
  try {
    symlinkSync(tarball, link);
    assert.throws(() => verifyFileSha256(link, expected), /non-symlink/u);
  } catch (error) {
    // Windows without Developer Mode may disallow file symlinks (EPERM); regular-file checks still ran.
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
  }

  const sbomPath = join(dir, 'sbom.cdx.json');
  writeFileSync(sbomPath, JSON.stringify({
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    metadata: { component: { purl: 'pkg:npm/agent-nihil-obstat@0.1.1' } },
    components: [{ name: 'zod', version: '4.1.12' }],
  }));
  const sbom = validateCycloneDxSbom(sbomPath, 'agent-nihil-obstat', '0.1.1');
  assert.equal(sbom.componentCount, 1);
  assert.throws(() => validateCycloneDxSbom(sbomPath, 'agent-nihil-obstat', '9.9.9'), /purl mismatch/u);

  const reportPath = join(dir, 'package-smoke.json');
  writeFileSync(reportPath, JSON.stringify({ verdict: 'passed', tarball: { sha256: expected } }));
  assert.doesNotThrow(() => verifySmokeReport(reportPath, expected));
  assert.throws(() => verifySmokeReport(reportPath, 'f'.repeat(64)), /does not match built tarball/u);
});
