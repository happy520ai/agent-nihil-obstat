import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import childProcess, { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { goEvidenceAdapter, goExecutablePathMatches, parseGoJsonOutput } from '../../src/gate/adapters/go.ts';
import { isGoExecutablePath } from '../../src/structure/go-target.ts';
import type { EvidenceParseContext } from '../../src/gate/adapters/types.ts';

function context(stdout: string, overrides: Partial<EvidenceParseContext> = {}): EvidenceParseContext {
  return {
    root: '/tmp/go-adapter',
    runId: 'go-unit',
    stdout,
    stderr: '',
    exitCode: 0,
    signal: null,
    timedOut: false,
    testPackages: ['example.com/project/pkg'],
    ...overrides,
  };
}

function event(action: string, packageName = 'example.com/project/pkg', testName?: string): string {
  return JSON.stringify({ Time: '2026-12-21T00:00:00Z', Action: action, Package: packageName, ...(testName === undefined ? {} : { Test: testName }) });
}

async function fixture(): Promise<{ root: string; go: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'ano-go-adapter-'));
  const goLookup = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['go'], { encoding: 'utf8' });
  const go = goLookup.status === 0 ? goLookup.stdout.split(/\r?\n/u).find(Boolean)!.trim() : undefined;
  if (!go) throw new Error('Go executable is required for Go adapter unit fixtures');
  await writeFile(join(root, 'go.mod'), 'module example.com/project\n\ngo 1.23\n');
  await mkdir(join(root, 'pkg', 'calc'), { recursive: true });
  await writeFile(join(root, 'pkg', 'calc', 'calc.go'), 'package calc\nfunc Add(a, b int) int { return a + b }\n');
  await writeFile(join(root, 'pkg', 'calc', 'calc_test.go'), 'package calc\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(2, 3) != 5 { t.Fatal("wrong result") } }\n');
  return { root, go: realpathSync(go), cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('detect only claims the absolute go test command shape', async (t) => {
  const fixtureData = await fixture();
  const { root, go } = fixtureData;
  t.after(() => fixtureData.cleanup());
  assert.equal(goEvidenceAdapter.detect([go, 'test', './pkg/calc']), true);
  assert.equal(goEvidenceAdapter.detect(['/usr/local/go/bin/go', 'run', './pkg/calc']), false);
  assert.equal(goEvidenceAdapter.detect(['/usr/local/go/bin/node', 'test', './pkg/calc']), false);
});

test('Go executable path helpers accept Go names and compare canonical paths', async (t) => {
  const fixtureData = await fixture();
  const { go } = fixtureData;
  t.after(() => fixtureData.cleanup());
  assert.equal(isGoExecutablePath(go), true);
  assert.equal(isGoExecutablePath('node'), false);
  assert.equal(goExecutablePathMatches(go, realpathSync(go)), true);
  assert.equal(goExecutablePathMatches(go, join(dirname(go), 'not-go')), false);
});

test('prepare accepts only package directories, owns output/count, and sanitizes Go environment', async (t) => {
  const fixtureData = await fixture();
  const { root, go } = fixtureData;
  t.after(() => fixtureData.cleanup());
  const prepared = goEvidenceAdapter.prepare({
    root,
    argv: [go, 'test', './pkg/calc'],
    testFiles: ['pkg/calc/calc_test.go'],
    runId: 'prepare',
  });
  const resolvedGo = realpathSync(go);
  assert.deepEqual(prepared.argv, [resolvedGo, 'test', './pkg/calc', '-json', '-count=1']);
  assert.deepEqual(prepared.testPackages, ['example.com/project/pkg/calc']);
  assert.deepEqual(prepared.env, {
    GOFLAGS: '', GOENV: 'off', GO111MODULE: 'on', GOWORK: 'off', GOTOOLCHAIN: 'local', GOROOT: '',
    GOOS: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : process.platform,
    GOARCH: process.arch === 'x64' ? 'amd64' : process.arch === 'ia32' ? '386' : process.arch,
    CGO_ENABLED: '0', GOEXPERIMENT: '',
  });
  assert.equal(prepared.environment?.go, resolvedGo);
  assert.match(prepared.environment?.goSha256 ?? '', /^[a-f0-9]{64}$/u);
  assert.throws(
    () => goEvidenceAdapter.prepare({ root, argv: [go, 'test', 'pkg/calc/calc_test.go'], testFiles: ['pkg/calc/calc_test.go'], runId: 'file-mode' }),
    /package-directory selectors/,
  );
});

test('prepare shares one bounded go list per package with the proof and rejects a fresh probe timeout', async (t) => {
  const { root, go, cleanup } = await fixture();
  t.after(cleanup);
  const request = { root, argv: [go, 'test', './pkg/calc'], testFiles: ['pkg/calc/calc_test.go'], runId: 'manifest' };
  const nativeSpawn = spawnSync;
  let timedOut = false;
  const probe = t.mock.method(childProcess, 'spawnSync', (command: string, args: readonly string[], options: SpawnSyncOptionsWithStringEncoding) => {
    const result = nativeSpawn(command, args, options);
    // Even usable stdout must not override a process error.
    return timedOut ? { ...result, error: new Error('spawnSync go ETIMEDOUT') } : result;
  });
  syncBuiltinESMExports();
  try {
    const prepared = goEvidenceAdapter.prepare(request);
    assert.equal(probe.mock.callCount(), 1);
    const [command, args, options] = probe.mock.calls[0]!.arguments;
    assert.equal(command, go);
    assert.deepEqual(args, ['list', '-json', '-test', './pkg/calc']);
    assert.equal(options?.timeout, 120_000);
    assert.deepEqual(prepared.goTargetProof?.activeFiles, ['pkg/calc/calc.go', 'pkg/calc/calc_test.go']);

    timedOut = true;
    assert.throws(() => goEvidenceAdapter.prepare(request), /could not prove the active file set for pkg\/calc: .*ETIMEDOUT/u);
    assert.equal(probe.mock.callCount(), 2);
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

test('prepare rejects declared inactive build-constrained/platform files but accepts the active host package set', async (t) => {
  const fixtureData = await fixture();
  const { root, go } = fixtureData;
  t.after(() => fixtureData.cleanup());
  await writeFile(join(root, 'pkg', 'calc', 'conditional_test.go'), '//go:build integration\n\npackage calc\nfunc TestConditional() {}\n');
  assert.throws(
    () => goEvidenceAdapter.prepare({ root, argv: [go, 'test', './pkg/calc'], testFiles: ['pkg/calc/calc_test.go', 'pkg/calc/conditional_test.go'], runId: 'build-tag' }),
    /build-constrained/,
  );
  await rm(join(root, 'pkg', 'calc', 'conditional_test.go'));
  await writeFile(join(root, 'pkg', 'calc', 'late_constraint_test.go'), `${Array.from({ length: 24 }, (_, index) => `// header ${index}`).join('\n')}\n//go:build integration\n\npackage calc\nfunc TestLateConstraint() {}\n`);
  assert.throws(
    () => goEvidenceAdapter.prepare({ root, argv: [go, 'test', './pkg/calc'], testFiles: ['pkg/calc/calc_test.go', 'pkg/calc/late_constraint_test.go'], runId: 'late-build-tag' }),
    /build-constrained/u,
  );
  await rm(join(root, 'pkg', 'calc', 'late_constraint_test.go'));
  const hostSuffix = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : process.platform;
  const inactiveSuffix = hostSuffix === 'windows' ? 'darwin' : 'windows';
  const activeFile = `pkg/calc/platform_${hostSuffix}_test.go`;
  await writeFile(join(root, ...activeFile.split('/')), `package calc\nimport "testing"\nfunc TestPlatform(t *testing.T) {}\n`);
  assert.doesNotThrow(() => goEvidenceAdapter.prepare({ root, argv: [go, 'test', './pkg/calc'], testFiles: ['pkg/calc/calc_test.go', activeFile], runId: 'active-platform' }));
  const inactiveFile = `pkg/calc/platform_${inactiveSuffix}_test.go`;
  await writeFile(join(root, ...inactiveFile.split('/')), `package calc\nimport "testing"\nfunc TestInactivePlatform(t *testing.T) {}\n`);
  assert.throws(
    () => goEvidenceAdapter.prepare({ root, argv: [go, 'test', './pkg/calc'], testFiles: ['pkg/calc/calc_test.go', inactiveFile], runId: 'inactive-platform' }),
    new RegExp('inactive under the fixed GOOS/GOARCH target'),
  );
});

test('prepare rejects output/filter flags, wildcard packages, and project-local Go shims', async (t) => {
  const fixtureData = await fixture();
  const { root, go } = fixtureData;
  t.after(() => fixtureData.cleanup());
  for (const token of ['-run=TestOther', '-skip=TestAdd', '-json', '-count=2', '-coverprofile=out']) {
    assert.throws(
      () => goEvidenceAdapter.prepare({ root, argv: [go, 'test', token, './pkg/calc'], testFiles: ['pkg/calc/calc_test.go'], runId: `flag-${token}` }),
      /Go test flags|filter flags|owns the Go test output/u,
      token,
    );
  }
  assert.throws(
    () => goEvidenceAdapter.prepare({ root, argv: [go, 'test', './...'], testFiles: ['pkg/calc/calc_test.go'], runId: 'wildcard' }),
    /wildcard/u,
  );
  const projectGo = join(root, process.platform === 'win32' ? 'go.exe' : 'go');
  await writeFile(projectGo, 'local shim');
  assert.throws(
    () => goEvidenceAdapter.prepare({ root, argv: [projectGo, 'test', './pkg/calc'], testFiles: ['pkg/calc/calc_test.go'], runId: 'local-executable' }),
    /inside the project/u,
  );
});

test('prepare rejects CGO-selected packages as well as build-constrained files', async (t) => {
  const fixtureData = await fixture();
  const { root, go } = fixtureData;
  t.after(() => fixtureData.cleanup());
  await writeFile(join(root, 'pkg', 'calc', 'cgo.go'), 'package calc\nimport "C"\n');
  assert.throws(
    () => goEvidenceAdapter.prepare({ root, argv: [go, 'test', './pkg/calc'], testFiles: ['pkg/calc/calc_test.go'], runId: 'cgo' }),
    /CGO-selected/u,
  );
});

test('parse counts passing tests only after complete package and test terminal events', () => {
  const stdout = [
    event('start'),
    event('run', 'example.com/project/pkg', 'TestAdd'),
    event('pass', 'example.com/project/pkg', 'TestAdd'),
    event('pass'),
  ].join('\n');
  assert.deepEqual(parseGoJsonOutput(context(stdout)), { counts: { tests: 1, pass: 1, fail: 0, skipped: 0, build: 0 }, ok: true });
});

test('parse separates failed tests from build failures and rejects skip/no-tests', () => {
  const failed = parseGoJsonOutput(context([
    event('start'), event('run', 'example.com/project/pkg', 'TestAdd'), event('fail', 'example.com/project/pkg', 'TestAdd'), event('fail'),
  ].join('\n'), { exitCode: 1 }));
  assert.deepEqual(failed.counts, { tests: 1, pass: 0, fail: 1, skipped: 0, build: 0 });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'go test reported a package failure');

  const skipped = parseGoJsonOutput(context([
    event('start'), event('run', 'example.com/project/pkg', 'TestAdd'), event('skip', 'example.com/project/pkg', 'TestAdd'), event('pass'),
  ].join('\n')));
  assert.deepEqual(skipped.counts, { tests: 1, pass: 0, fail: 0, skipped: 1, build: 0 });
  assert.equal(skipped.ok, false);

  const noTests = parseGoJsonOutput(context([event('start'), JSON.stringify({ Action: 'output', Package: 'example.com/project/pkg', Output: 'testing: warning: no tests to run\n' }), event('pass')].join('\n')));
  assert.deepEqual(noTests.counts, { tests: 0, pass: 0, fail: 0, skipped: 0, build: 0 });
  assert.equal(noTests.ok, false);
  assert.match(noTests.error ?? '', /no tests/);

  const buildFailure = parseGoJsonOutput(context([
    JSON.stringify({ ImportPath: 'example.com/project/pkg.test', Action: 'build-fail' }),
    event('start'), event('fail'),
  ].join('\n'), { exitCode: 1 }));
  assert.deepEqual(buildFailure.counts, { tests: 0, pass: 0, fail: 0, skipped: 0, build: 1 });
  assert.equal(buildFailure.ok, false);
  assert.match(buildFailure.error ?? '', /build failure/);

  const buildFailureOnly = parseGoJsonOutput(context(
    JSON.stringify({ ImportPath: 'example.com/project/pkg [example.com/project/pkg.test]', Action: 'build-fail' }),
    { exitCode: 1 },
  ));
  assert.deepEqual(buildFailureOnly.counts, { tests: 0, pass: 0, fail: 0, skipped: 0, build: 1 });
  assert.equal(buildFailureOnly.ok, false);
  assert.match(buildFailureOnly.error ?? '', /build failure/);
});

test('parse rejects incomplete, contradictory, malformed, truncated, and signaled streams', () => {
  const complete = [event('start'), event('run', 'example.com/project/pkg', 'TestAdd'), event('pass', 'example.com/project/pkg', 'TestAdd'), event('pass')].join('\n');
  const wrongPackageSet = parseGoJsonOutput(context(complete, { testPackages: ['example.com/project/other'] }));
  assert.equal(wrongPackageSet.ok, false);
  assert.match(wrongPackageSet.error ?? '', /package set mismatch/u);

  const incompletePackage = parseGoJsonOutput(context([event('start'), event('run', 'example.com/project/pkg', 'TestAdd'), event('pass', 'example.com/project/pkg', 'TestAdd')].join('\n')));
  assert.equal(incompletePackage.ok, false);
  assert.match(incompletePackage.error ?? '', /package .* completed/);

  const malformed = parseGoJsonOutput(context('{"Action":"start"'));
  assert.equal(malformed.ok, false);
  assert.match(malformed.error ?? '', /malformed|incomplete/);

  const truncated = parseGoJsonOutput(context('', { stdoutTruncated: true }));
  assert.equal(truncated.ok, false);
  assert.match(truncated.error ?? '', /truncated/);

  const signaled = parseGoJsonOutput(context('', { signal: 'SIGTERM', exitCode: 0 }));
  assert.equal(signaled.ok, false);
});
