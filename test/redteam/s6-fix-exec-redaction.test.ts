import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import test from 'node:test';
import { onCleanup } from '../helpers/cleanup.ts';
import { gitTouchedFiles } from '../../src/core/git.ts';
import { validateNodeTestCommand } from '../../src/gate/adapters/node.ts';
import { executeEvidence, failureExcerpt, redactSecrets } from '../../src/gate/evidence.ts';
import { isGitWorkTree } from '../../src/hooks/session.ts';
import { runReadinessChecks } from '../../src/readiness/checks.ts';
import type { Requirement } from '../../src/readiness/types.ts';

function gitInit(root: string, ...args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
}

test('T1-G1: executeEvidence isolates child env to explicit allowlist and strips host secrets', async (t) => {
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

test('T1-G2: validateNodeTestCommand refuses --env-file, --test-global-setup, and non-allowlisted flags', (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ano-fix-t1g2-')));
  onCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'test'), { recursive: true });
  writeFileSync(join(dir, 'test', 'a.test.ts'), "import test from 'node:test'; test('ok', () => {});\n");

  const forbiddenCases: Array<{ label: string; argv: string[] }> = [
    { label: '--env-file separate', argv: [process.execPath, '--test', '--env-file', '.env', 'test/a.test.ts'] },
    { label: '--env-file inline', argv: [process.execPath, '--test', '--env-file=.env', 'test/a.test.ts'] },
    { label: '--env-file-if-exists separate', argv: [process.execPath, '--test', '--env-file-if-exists', '.env', 'test/a.test.ts'] },
    { label: '--env-file-if-exists inline', argv: [process.execPath, '--test', '--env-file-if-exists=.env', 'test/a.test.ts'] },
    { label: '--test-global-setup inline', argv: [process.execPath, '--test', '--test-global-setup=evil.mjs', 'test/a.test.ts'] },
    { label: '--test-global-setup separate', argv: [process.execPath, '--test', '--test-global-setup', 'evil.mjs', 'test/a.test.ts'] },
    { label: '--test-preload inline', argv: [process.execPath, '--test', '--test-preload=evil.mjs', 'test/a.test.ts'] },
    { label: '--experimental-policy inline', argv: [process.execPath, '--test', '--experimental-policy=p.json', 'test/a.test.ts'] },
    { label: '--inspect inline', argv: [process.execPath, '--test', '--inspect=127.0.0.1:9229', 'test/a.test.ts'] },
    { label: 'unknown inline flag', argv: [process.execPath, '--test', '--not-allowlisted=1', 'test/a.test.ts'] },
    { label: 'unknown boolean flag', argv: [process.execPath, '--test', '--not-allowlisted', 'test/a.test.ts'] },
  ];

  for (const item of forbiddenCases) {
    assert.throws(
      () => validateNodeTestCommand(dir, item.argv, ['test/a.test.ts']),
      /refusing|not allowed|not selected|preload|env-file/iu,
      `expected refusal for ${item.label}`,
    );
  }

  // Safe allowlisted flags continue working cleanly.
  assert.doesNotThrow(() =>
    validateNodeTestCommand(
      dir,
      [
        process.execPath,
        '--no-warnings',
        '--test',
        '--test-reporter=spec',
        '--test-timeout=5000',
        '--test-concurrency=2',
        '--test-name-pattern',
        'ok',
        'test/a.test.ts',
      ],
      ['test/a.test.ts'],
    ),
  );
});

test('T1-G3: read-only git runners neutralize repo clean filters, textconv, fsmonitor, and cwd git hijack', async (t) => {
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

  // Drop a bogus project-local git executable to test cwd hijack resistance on Windows.
  writeFileSync(join(dir, process.platform === 'win32' ? 'git.exe' : 'git'), 'not-a-real-git-binary');

  // Modify tracked file to trigger git status filter evaluation if unhardened.
  writeFileSync(join(dir, 'src.txt'), 'modified\n');

  const touched = await gitTouchedFiles(dir);
  assert.ok(touched.includes('src.txt'), `expected src.txt in touched files: ${JSON.stringify(touched)}`);
  assert.equal(existsSync(marker), false, 'gitTouchedFiles must never execute repository-configured filters/fsmonitor');

  assert.equal(await isGitWorkTree(dir), true);
  assert.equal(existsSync(marker), false, 'isGitWorkTree must never execute repository-configured hooks/fsmonitor');

  // Readiness check scans git history (`git log -p`) without triggering textconv/diff.external/filters.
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
  const gitMod = await import('../../src/core/git.ts');
  const resolveGit = (gitMod as Record<string, unknown>).resolveSystemGitExecutable as ((root?: string) => string) | undefined;
  assert.equal(typeof resolveGit, 'function', 'src/core/git.ts must export resolveSystemGitExecutable');
  const resolved = resolveGit!(dir);
  assert.equal(isAbsolute(resolved), true);
  const rel = relative(dir, resolved);
  assert.ok(rel.startsWith('..') || isAbsolute(rel), `resolved git must be outside repo root, got ${resolved}`);
});

test('T3-G1: redactSecrets and failureExcerpt redact Basic auth, JSON passwords, PEM blocks, and npm/hf/stripe tokens', () => {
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

  const input = [
    `Error: Authorization: Basic ${basicPayload}`,
    `Error: {"password":"json-secret-value-42","client_secret":"cs-998877","apiKey":"ak-112233","ok":true}`,
    `Error: key follows\n${pemKey}`,
    `Error: truncated key\n${truncatedPem}`,
    `Error: tokens ${npmTok} ${hfTok} ${stripeTest} ${stripePub}`,
  ].join('\n');

  const redacted = redactSecrets(input);
  for (const leak of [basicPayload, 'json-secret-value-42', 'cs-998877', 'ak-112233', pemBody, truncatedPemBody, npmTok, hfTok, stripeTest, stripePub]) {
    assert.equal(redacted.includes(leak), false, `redactSecrets leaked ${leak} in:\n${redacted}`);
  }
  assert.equal(redacted.includes('"ok":true'), true, 'non-secret JSON fields must stay intact');

  const excerpt = failureExcerpt(input) ?? '';
  for (const leak of [basicPayload, 'json-secret-value-42', 'cs-998877', 'ak-112233', pemBody, truncatedPemBody, npmTok, hfTok, stripeTest, stripePub]) {
    assert.equal(excerpt.includes(leak), false, `failureExcerpt leaked ${leak}`);
  }
});

test('T3-G2: redactSecrets runs in linear time without quadratic backtracking on 100 KB inputs', () => {
  const longAlpha = 'a'.repeat(100_000);
  const longEq = '='.repeat(100_000);
  const longWord = 'token'.repeat(20_000);

  const start = performance.now();
  assert.equal(redactSecrets(longAlpha), longAlpha);
  assert.equal(redactSecrets(longEq), longEq);
  assert.equal(redactSecrets(longWord), longWord);
  const elapsedMs = performance.now() - start;

  // Linear scanning over 300 KB takes a few milliseconds; quadratic backtracking
  // on 100 KB alone exceeded 12,000 ms before the fix.
  assert.ok(elapsedMs < 1_500, `expected linear redaction < 1500ms on 300KB adversarial inputs, took ${elapsedMs.toFixed(2)}ms`);
});
