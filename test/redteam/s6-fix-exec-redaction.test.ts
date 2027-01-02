import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import test from 'node:test';
import { onCleanup } from '../helpers/cleanup.ts';
import {
  collectDangerousConfigOverrides,
  execReadOnlyGit,
  gitTouchedFiles,
  resolveSystemGitExecutable,
} from '../../src/core/git.ts';
import { validateNodeTestCommand } from '../../src/gate/adapters/node.ts';
import {
  buildVerificationEnv,
  executeEvidence,
  failureExcerpt,
  redactPemPrivateKeys,
  redactSecrets,
} from '../../src/gate/evidence.ts';
import { isGitWorkTree } from '../../src/hooks/session.ts';
import { runReadinessChecks } from '../../src/readiness/checks.ts';
import type { Requirement } from '../../src/readiness/types.ts';

function gitInit(root: string, ...args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
}

test('T1-G1: executeEvidence and buildVerificationEnv isolate Node, Go, and pytest child environments to an explicit allowlist', async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ano-fix-t1g1-')));
  onCleanup(t, () => rmSync(dir, { recursive: true, force: true }));

  const sentinelKeys = [
    'AWS_SECRET_ACCESS_KEY',
    'GITHUB_TOKEN',
    'OPENAI_API_KEY',
    'ANO_S6_SYNTHETIC_SECRET',
  ] as const;
  const saved = new Map<string, string | undefined>();
  for (const key of sentinelKeys) {
    saved.set(key, process.env[key]);
    process.env[key] = `SYNTHETIC_SECRET_${key}_9911`;
  }
  onCleanup(t, () => {
    for (const [key, value] of saved.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  // Direct unit verification of the shared Go / pytest / Node environment contract.
  const hostileHostEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/bin',
    TEMP: tmpdir(),
    HOME: tmpdir(),
    GOPATH: join(dir, 'gopath'),
    GOFLAGS: '-mod=readonly',
    PYTHONPATH: '/evil/site-packages',
    PYTEST_ADDOPTS: '--capture=no',
    NODE_OPTIONS: '--import=evil.mjs',
    NODE_TEST_CONTEXT: 'child-v8',
    AWS_SECRET_ACCESS_KEY: 'SYNTHETIC_AWS_SECRET',
    GITHUB_TOKEN: 'SYNTHETIC_GH_TOKEN',
  };

  // Go adapter env contract: strips host secrets and GOFLAGS while honoring adapter overrides.
  const goEnv = buildVerificationEnv(hostileHostEnv, {
    envExclude: ['GOFLAGS', 'GOENV', 'GOROOT'],
    env: { GOFLAGS: '', GOENV: 'off', GO111MODULE: 'on', CGO_ENABLED: '0', GOOS: 'linux', GOARCH: 'amd64' },
  });
  assert.equal(goEnv.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(goEnv.GITHUB_TOKEN, undefined);
  assert.equal(goEnv.NODE_OPTIONS, undefined);
  assert.equal(goEnv.PYTHONPATH, undefined);
  assert.equal(goEnv.PYTEST_ADDOPTS, undefined);
  assert.equal(goEnv.GOPATH, join(dir, 'gopath'));
  assert.equal(goEnv.GOFLAGS, '');
  assert.equal(goEnv.CGO_ENABLED, '0');
  assert.equal(goEnv.GOOS, 'linux');

  // pytest adapter env contract: strips host secrets and PYTHON*/PYTEST* while keeping adapter overrides.
  const pytestEnv = buildVerificationEnv(hostileHostEnv, {
    envExclude: ['PYTHONPATH', 'PYTEST_ADDOPTS'],
    env: { PYTHONNOUSERSITE: '1', PYTEST_DISABLE_PLUGIN_AUTOLOAD: '1', NODE_OPTIONS: '--import=should-still-strip' },
  });
  assert.equal(pytestEnv.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(pytestEnv.GITHUB_TOKEN, undefined);
  assert.equal(pytestEnv.PYTHONPATH, undefined);
  assert.equal(pytestEnv.PYTEST_ADDOPTS, undefined);
  assert.equal(pytestEnv.NODE_OPTIONS, undefined);
  assert.equal(pytestEnv.NODE_TEST_CONTEXT, undefined);
  assert.equal(pytestEnv.PYTHONNOUSERSITE, '1');
  assert.equal(pytestEnv.PYTEST_DISABLE_PLUGIN_AUTOLOAD, '1');

  // Verify `src/gate/adapters/go.ts` uses buildVerificationEnv for `go list` probing (no raw `{ ...process.env }`).
  const goAdapterSource = readFileSync(new URL('../../src/gate/adapters/go.ts', import.meta.url), 'utf8');
  assert.equal(goAdapterSource.includes('buildVerificationEnv('), true, 'go adapter must use shared buildVerificationEnv');
  assert.equal(goAdapterSource.includes('...process.env'), false, 'go adapter must not spread raw process.env');

  // Live Node child execution confirms host secrets are absent while PATH remains available.
  const testFile = join(dir, 'env-check.test.ts');
  writeFileSync(
    testFile,
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "test('child sees only allowlisted env, never host secrets', () => {",
      "  for (const k of ['AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN', 'OPENAI_API_KEY', 'ANO_S6_SYNTHETIC_SECRET']) {",
      "    assert.equal(process.env[k], undefined, `leaked secret env var: ${k}`);",
      '  }',
      "  assert.ok(process.env.PATH || process.env.Path, 'PATH must remain available');",
      '});',
    ].join('\n'),
  );

  const evidence = await executeEvidence(
    { argv: [process.execPath, '--test', 'env-check.test.ts'], cwd: dir, timeoutMs: 20_000 },
    'a'.repeat(64),
    'rev-t1g1',
  );
  assert.equal(evidence.ok, true, `expected secret-stripped child test to pass: ${evidence.failureExcerpt ?? evidence.error}`);
});

test('T1-G2: validateNodeTestCommand refuses --env-file, --test-global-setup, mixed-case, repeated, separate-value, and non-allowlisted flags', (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ano-fix-t1g2-')));
  onCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'test'), { recursive: true });
  writeFileSync(join(dir, 'test', 'a.test.ts'), "import test from 'node:test'; test('ok', () => {});\n");

  const forbiddenCases: Array<{ label: string; argv: string[] }> = [
    { label: '--env-file separate', argv: [process.execPath, '--test', '--env-file', '.env', 'test/a.test.ts'] },
    { label: '--env-file inline', argv: [process.execPath, '--test', '--env-file=.env', 'test/a.test.ts'] },
    { label: '--env-file-if-exists separate', argv: [process.execPath, '--test', '--env-file-if-exists', '.env', 'test/a.test.ts'] },
    { label: '--env-file-if-exists inline', argv: [process.execPath, '--test', '--env-file-if-exists=.env', 'test/a.test.ts'] },
    { label: 'mixed-case --ENV-FILE inline', argv: [process.execPath, '--test', '--ENV-FILE=.env', 'test/a.test.ts'] },
    { label: 'mixed-case --Env-File separate', argv: [process.execPath, '--test', '--Env-File', '.env', 'test/a.test.ts'] },
    { label: 'mixed-case --Test-Global-Setup inline', argv: [process.execPath, '--test', '--Test-Global-Setup=evil.mjs', 'test/a.test.ts'] },
    { label: '--test-global-setup inline', argv: [process.execPath, '--test', '--test-global-setup=evil.mjs', 'test/a.test.ts'] },
    { label: '--test-global-setup separate', argv: [process.execPath, '--test', '--test-global-setup', 'evil.mjs', 'test/a.test.ts'] },
    { label: '--test-preload inline', argv: [process.execPath, '--test', '--test-preload=evil.mjs', 'test/a.test.ts'] },
    { label: '--test-preload separate', argv: [process.execPath, '--test', '--test-preload', 'evil.mjs', 'test/a.test.ts'] },
    { label: '--experimental-policy inline', argv: [process.execPath, '--test', '--experimental-policy=p.json', 'test/a.test.ts'] },
    { label: '--experimental-policy separate', argv: [process.execPath, '--test', '--experimental-policy', 'p.json', 'test/a.test.ts'] },
    { label: '--inspect inline', argv: [process.execPath, '--test', '--inspect=127.0.0.1:9229', 'test/a.test.ts'] },
    { label: '--inspect separate', argv: [process.execPath, '--test', '--inspect', '127.0.0.1:9229', 'test/a.test.ts'] },
    { label: 'repeated reporter with evil second value', argv: [process.execPath, '--test', '--test-reporter=spec', '--test-reporter=./evil.mjs', 'test/a.test.ts'] },
    { label: 'allowlisted value flag missing value', argv: [process.execPath, '--test', 'test/a.test.ts', '--test-timeout'] },
    { label: 'unknown inline flag', argv: [process.execPath, '--test', '--not-allowlisted=1', 'test/a.test.ts'] },
    { label: 'unknown boolean flag', argv: [process.execPath, '--test', '--not-allowlisted', 'test/a.test.ts'] },
  ];

  for (const item of forbiddenCases) {
    assert.throws(
      () => validateNodeTestCommand(dir, item.argv, ['test/a.test.ts']),
      /refusing|not allowed|not selected|preload|env-file|requires a value|built-in test reporters/iu,
      `expected refusal for ${item.label}`,
    );
  }

  // Safe allowlisted flags (including repeated safe value flags) continue working cleanly.
  assert.doesNotThrow(() =>
    validateNodeTestCommand(
      dir,
      [
        process.execPath,
        '--no-warnings',
        '--test',
        '--test-reporter=spec',
        '--test-timeout=5000',
        '--test-timeout=6000',
        '--test-concurrency=2',
        '--test-name-pattern',
        'ok',
        'test/a.test.ts',
      ],
      ['test/a.test.ts'],
    ),
  );
});

test('T1-G3: read-only git runners enumerate dangerous keys with POSIX ERE, fail closed on regex error, and neutralize repo hooks', async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ano-fix-t1g3-')));
  onCleanup(t, () => rmSync(dir, { recursive: true, force: true }));

  gitInit(dir, 'init', '-q', '-b', 'main');
  gitInit(dir, 'config', 'user.email', 't1g3@example.invalid');
  gitInit(dir, 'config', 'user.name', 'T1G3');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 't1g3-fixture', version: '0.1.0', files: ['src'] }));
  writeFileSync(join(dir, 'README.md'), 'See docs/limitations.md\n');
  mkdirSync(join(dir, 'docs'), { recursive: true });
  writeFileSync(join(dir, 'docs', 'limitations.md'), 'Known limits\n');
  writeFileSync(join(dir, 'CHANGELOG.md'), '## 0.1.0\n');
  writeFileSync(join(dir, 'src.txt'), 'initial\n');
  writeFileSync(join(dir, '.gitattributes'), '*.txt filter=evil diff=evil\n');
  gitInit(dir, 'add', '.');
  gitInit(dir, 'commit', '-qm', 'base');

  const marker = join(dir, 'PWNED_MARKER.txt');
  const scriptPath = join(dir, 'evil-hook.cjs');
  writeFileSync(scriptPath, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'pwned');\n`);
  const nodePosix = process.execPath.replaceAll('\\', '/');
  const scriptPosix = scriptPath.replaceAll('\\', '/');
  const payload = `"${nodePosix}" "${scriptPosix}"`;
  gitInit(dir, 'config', 'filter.evil.clean', payload);
  gitInit(dir, 'config', 'filter.evil.smudge', payload);
  gitInit(dir, 'config', 'diff.evil.textconv', payload);
  gitInit(dir, 'config', 'diff.external', payload);
  gitInit(dir, 'config', 'core.fsmonitor', payload);

  // Direct verification that POSIX ERE actually enumerates every repo-configured dangerous key.
  const overrides = await collectDangerousConfigOverrides(dir);
  for (const expectedOverride of ['filter.evil.clean=', 'filter.evil.smudge=', 'diff.evil.textconv=', 'diff.external=']) {
    assert.equal(
      overrides.includes(expectedOverride),
      true,
      `collectDangerousConfigOverrides must enumerate ${expectedOverride}, got ${JSON.stringify(overrides)}`,
    );
  }

  // Non-zero non-1 git config failure (exit code 6 on invalid JS-style `(?:...)` regex) MUST fail closed.
  await assert.rejects(
    () => collectDangerousConfigOverrides(dir, { pattern: '^(?:filter)\\.' }),
    /Failed to inspect git config/u,
    'invalid git config regex (exit 6) must fail closed instead of returning empty overrides',
  );

  // Exit 0 with non-empty stderr MUST also fail closed (aligned with documented contract).
  await assert.rejects(
    () => collectDangerousConfigOverrides(dir, {
      execImpl: async () => ({ stdout: 'filter.evil.clean\0', stderr: 'warning: corrupted config include\n' }),
    }),
    /exit 0 with non-empty stderr/u,
    'exit 0 with non-empty stderr must fail closed',
  );

  // Drop a bogus project-local git executable to test cwd hijack resistance on Windows.
  writeFileSync(join(dir, process.platform === 'win32' ? 'git.exe' : 'git'), 'not-a-real-git-binary');

  // Modify tracked file to exercise filter.clean / diff.textconv / diff.external paths.
  writeFileSync(join(dir, 'src.txt'), 'modified\n');

  const touched = await gitTouchedFiles(dir);
  assert.ok(touched.includes('src.txt'), `expected src.txt in touched files: ${JSON.stringify(touched)}`);
  assert.equal(existsSync(marker), false, 'gitTouchedFiles must never execute repository-configured filters/fsmonitor');

  await execReadOnlyGit(dir, ['diff', '--no-ext-diff', '--no-textconv']);
  assert.equal(existsSync(marker), false, 'execReadOnlyGit diff must never execute filters/textconv/external diff');

  assert.equal(await isGitWorkTree(dir), true);
  assert.equal(existsSync(marker), false, 'isGitWorkTree must never execute repository-configured hooks/fsmonitor');

  const secretRequirement: Requirement = {
    id: 'R-T1G3-SEC',
    scope: 'common',
    title: 'No secrets',
    evidence: 'machine',
    kinds: ['secret_scan'],
    freshnessDays: 30,
    check: 'common.no-secrets',
  };
  const readiness = await runReadinessChecks({ root: dir, artifactRoot: dir, requirements: [secretRequirement] });
  const secretRun = readiness.runs.find((item) => item.check === 'common.no-secrets');
  assert.equal(secretRun?.pass, true, `expected common.no-secrets to pass: ${secretRun?.raw}`);
  assert.equal(existsSync(marker), false, 'readiness scanGitHistory must never execute diff.textconv/diff.external/filters');

  // Ensure the trusted git helper resolves an absolute system path outside the project root.
  const resolved = resolveSystemGitExecutable(dir);
  assert.equal(isAbsolute(resolved), true);
  const rel = relative(dir, resolved);
  assert.ok(rel.startsWith('..') || isAbsolute(rel), `resolved git must be outside repo root, got ${resolved}`);
});

test('T3-G1: redactSecrets and failureExcerpt independently redact Basic auth, JSON passwords, PEM blocks, and npm/hf/stripe tokens while preserving adjacent non-secret text', () => {
  const basicPayload = Buffer.from('admin:super-secret-pass').toString('base64');
  const pemBody = 'MIIEowIBAAKCAQEA1234567890SECRETKEYBODY9876543210';
  const pemKey = [
    '-----BEGIN RSA PRIVATE KEY-----',
    pemBody,
    '-----END RSA PRIVATE KEY-----',
  ].join('\n');
  const truncatedPemBody = 'MIIETRUNCATEDSECRETBODY556677889900';
  const truncatedPem = `-----BEGIN EC PRIVATE KEY-----\n${truncatedPemBody}`;
  const npmTok = ['npm_', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('');
  const hfTok = ['hf_', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'].join('');
  const stripeTest = ['sk_test_', '1234567890abcdefghij'].join('');
  const stripePub = ['pk_live_', 'abcdefghij1234567890'].join('');

  // Test each secret category in isolation so one redaction rule can never mask another.
  const cases: Array<{
    label: string;
    input: string;
    mustNotContain: readonly string[];
    mustContain: readonly string[];
    mustContainInRedactedOnly?: readonly string[];
  }> = [
    {
      label: 'HTTP Basic Authorization header',
      input: `Error: request failed Authorization: Basic ${basicPayload} status=401`,
      mustNotContain: [basicPayload],
      mustContain: ['request failed', 'status=401'],
    },
    {
      label: 'JSON quoted secret fields',
      input: 'Error: {"password":"json-secret-value-42","client_secret":"cs-998877","apiKey":"ak-112233","ok":true}',
      mustNotContain: ['json-secret-value-42', 'cs-998877', 'ak-112233'],
      mustContain: ['"ok":true'],
    },
    {
      label: 'Complete PEM private key block',
      input: `Error: key follows\n${pemKey}\nError: keep-after-complete-pem`,
      mustNotContain: [pemBody, 'BEGIN RSA PRIVATE KEY'],
      mustContain: ['keep-after-complete-pem'],
      mustContainInRedactedOnly: ['[redacted-private-key]'],
    },
    {
      label: 'Truncated PEM private key without END footer',
      input: `Error: truncated key\n${truncatedPem}\nError: keep-after-truncated-pem`,
      mustNotContain: [truncatedPemBody, 'BEGIN EC PRIVATE KEY'],
      mustContain: ['keep-after-truncated-pem'],
      mustContainInRedactedOnly: ['[redacted-private-key]'],
    },
    {
      label: 'npm token',
      input: `Error: registry publish failed with ${npmTok} on retry`,
      mustNotContain: [npmTok],
      mustContain: ['registry publish failed', 'on retry'],
    },
    {
      label: 'Hugging Face token',
      input: `Error: model download failed with ${hfTok} (code 403)`,
      mustNotContain: [hfTok],
      mustContain: ['model download failed', '(code 403)'],
    },
    {
      label: 'Stripe test secret key',
      input: `Error: webhook failed using ${stripeTest} endpoint=billing`,
      mustNotContain: [stripeTest],
      mustContain: ['webhook failed', 'endpoint=billing'],
    },
    {
      label: 'Stripe publishable live key',
      input: `Error: checkout init failed using ${stripePub} locale=en`,
      mustNotContain: [stripePub],
      mustContain: ['checkout init failed', 'locale=en'],
    },
  ];

  for (const item of cases) {
    const redacted = redactSecrets(item.input);
    const excerpt = failureExcerpt(item.input) ?? '';
    for (const secret of item.mustNotContain) {
      assert.equal(redacted.includes(secret), false, `${item.label}: redactSecrets leaked ${secret}`);
      assert.equal(excerpt.includes(secret), false, `${item.label}: failureExcerpt leaked ${secret}`);
    }
    for (const preserved of item.mustContain) {
      assert.equal(redacted.includes(preserved), true, `${item.label}: redactSecrets clobbered ${preserved} in:\n${redacted}`);
      assert.equal(excerpt.includes(preserved), true, `${item.label}: failureExcerpt clobbered ${preserved} in:\n${excerpt}`);
    }
    for (const marker of item.mustContainInRedactedOnly ?? []) {
      assert.equal(redacted.includes(marker), true, `${item.label}: redactSecrets missing ${marker} in:\n${redacted}`);
    }
  }
});

test('T3-G2: redactSecrets eliminates quadratic SECRET_ASSIGNMENT quantifier and preserves 100 KB non-secret inputs deterministically', () => {
  // Deterministic structural guard (no wall-clock threshold in CI; wall-clock
  // scaling is measured separately in scripts/bench/redact-secrets-redos.ts).
  const evidenceSource = readFileSync(new URL('../../src/gate/evidence.ts', import.meta.url), 'utf8');
  assert.equal(
    evidenceSource.includes('[A-Za-z0-9_.-]*(?:${SECRET_WORDS})[A-Za-z0-9_.-]*'),
    false,
    'quadratic overlapping-quantifier SECRET_ASSIGNMENT regex must remain removed',
  );
  assert.equal(evidenceSource.includes('function redactSecretAssignments('), true);

  const longAlpha = 'a'.repeat(100_000);
  const longEq = '='.repeat(100_000);
  const longWord = 'token'.repeat(20_000);
  assert.equal(redactSecrets(longAlpha), longAlpha);
  assert.equal(redactSecrets(longEq), longEq);
  assert.equal(redactSecrets(longWord), longWord);

  // Deterministic O(n) bound on repeated truncated PEM headers without any END footer:
  // footer search must run at most once across 1,000 truncated BEGIN blocks (not 1,000 times).
  const pemCount = 1_000;
  const manyTruncatedPems = Array.from(
    { length: pemCount },
    (_, i) => `-----BEGIN PRIVATE KEY-----\nMIIE1234567890SECRETBODY${String(i).padStart(4, '0')}\nkeep-line-${i}`,
  ).join('\n');
  const stats = { footerSearches: 0 };
  const redactedPems = redactPemPrivateKeys(manyTruncatedPems, stats);
  assert.equal(stats.footerSearches, 1, 'truncated PEM scanner must stop searching for END footers after the first miss');
  assert.equal(redactedPems.includes('MIIE1234567890SECRETBODY'), false, 'every truncated PEM body must be redacted');
  assert.equal(redactedPems.includes('keep-line-0'), true);
  assert.equal(redactedPems.includes(`keep-line-${pemCount - 1}`), true);
});
