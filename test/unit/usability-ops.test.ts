import assert from 'node:assert/strict';
import { existsSync, symlinkSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ANO_GITIGNORE_CONTENT, ensureAnoGitignore } from '../../src/surface/ano-gitignore.ts';
import { debugLog, isDebugLogEnabled, sanitizeDebugFields } from '../../src/surface/debug-log.ts';
import { buildDoctorBundle, redactBundleText, redactDoctorBundleDiagnostic } from '../../src/surface/doctor-bundle.ts';
import { runCli } from '../../src/surface/cli.ts';
import { onCleanup } from '../helpers/cleanup.ts';

test('debugLog honors ANO_LOG=debug, redacts secrets, caps long strings, and never throws', () => {
  assert.equal(isDebugLogEnabled({}), false);
  assert.equal(isDebugLogEnabled({ ANO_LOG: 'info' }), false);
  assert.equal(isDebugLogEnabled({ ANO_LOG: 'debug' }), true);
  assert.equal(isDebugLogEnabled({ ANO_LOG: 'INFO, ano:debug' }), true);

  const sanitized = sanitizeDebugFields({
    tool: 'brief',
    api_key: 'sk-1234567890',
    authorization: 'Bearer secret',
    nested: { token: 'ghp_123456', safe: 'ok' },
    longText: 'x'.repeat(1_000),
    list: ['a', 'b'],
  });
  assert.equal(sanitized.api_key, '[REDACTED]');
  assert.equal(sanitized.authorization, '[REDACTED]');
  assert.equal((sanitized.nested as { token: string; safe: string }).token, '[REDACTED]');
  assert.equal((sanitized.nested as { token: string; safe: string }).safe, 'ok');
  assert.ok((sanitized.longText as string).length < 600);

  const lines: string[] = [];
  debugLog('test', 'ignored', { a: 1 }, { env: {}, write: (line) => lines.push(line) });
  assert.equal(lines.length, 0);
  debugLog('test', 'emitted', { secret: 'hide-me', ok: true }, { env: { ANO_LOG: 'debug' }, write: (line) => lines.push(line) });
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^\[ano:debug\] /u);
  assert.equal(lines[0]!.includes('hide-me'), false);

  // Failing writer must be swallowed silently.
  assert.doesNotThrow(() => debugLog('test', 'boom', {}, { env: { ANO_LOG: 'debug' }, write: () => { throw new Error('EPIPE'); } }));
});

test('redactBundleText scrubs Windows/Unix/UNC paths and generic secrets', () => {
  const sample = [
    'Project at C:\\Users\\Alice\\repo\\secret.ts',
    'Unix /Users/alice/dev/app and \\\\server\\share\\file.json',
    'Key sk-live-secret12345678 and ghp_abcdefgh12345678 and Bearer mytoken12345',
    'api_key=supersecret999',
  ].join('\n');
  const redacted = redactBundleText(sample, [{ raw: 'C:\\Users\\Alice\\repo', token: '<PROJECT_ROOT>' }]);
  assert.equal(redacted.includes('Alice'), false, redacted);
  assert.equal(redacted.includes('alice'), false, redacted);
  assert.equal(redacted.includes('sk-live-secret12345678'), false, redacted);
  assert.equal(redacted.includes('ghp_abcdefgh12345678'), false, redacted);
  assert.equal(redacted.includes('mytoken12345'), false, redacted);
  assert.equal(redacted.includes('supersecret999'), false, redacted);
  assert.ok(redacted.includes('<PROJECT_ROOT>'));
  assert.ok(redacted.includes('[REDACTED]'));

  const diag = redactDoctorBundleDiagnostic({
    id: 'client.hardcoded-root',
    severity: 'warn',
    client: 'claude-code',
    problem: 'Hardcoded C:\\Users\\Alice\\repo with sk-live-secret12345678',
    impact: 'Targets wrong root',
    fix: 'Remove ANO_ROOT',
    evidence: {
      field: 'ANO_ROOT',
      configPath: 'C:\\Users\\Alice\\.claude.json',
      dirtyCount: 2,
      active: true,
      versions: ['0.1.0', '0.1.1'],
      nested: [{ raw: 'drop' }],
    },
  }, [{ raw: 'C:\\Users\\Alice\\repo', token: '<PROJECT_ROOT>' }]);
  assert.equal(JSON.stringify(diag).includes('Alice'), false);
  assert.equal(JSON.stringify(diag).includes('sk-live-secret12345678'), false);
  assert.equal((diag.evidence as Record<string, unknown>).configPath, undefined);
  assert.equal((diag.evidence as Record<string, unknown>).dirtyCount, 2);
  assert.deepEqual(redactDoctorBundleDiagnostic(null, []), {});
});

test('ensureAnoGitignore creates only on first .ano/ creation and doctor CLI validates bundle flags', async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), 'ano-gi-unit-'));
  onCleanup(t, () => rm(dir, { recursive: true, force: true }));

  assert.equal(ensureAnoGitignore(dir), true);
  assert.equal(await readFile(join(dir, '.ano', '.gitignore'), 'utf8'), ANO_GITIGNORE_CONTENT);
  assert.equal(ensureAnoGitignore(dir), false);

  await writeFile(join(dir, '.ano', '.gitignore'), 'custom\n', 'utf8');
  assert.equal(ensureAnoGitignore(dir), false);
  assert.equal(await readFile(join(dir, '.ano', '.gitignore'), 'utf8'), 'custom\n');

  // Symlinked .ano directory must never be followed or written into.
  const linkedProject = await mkdtemp(join(tmpdir(), 'ano-gi-link-proj-'));
  const outsideDir = await mkdtemp(join(tmpdir(), 'ano-gi-link-out-'));
  onCleanup(t, () => rm(linkedProject, { recursive: true, force: true }));
  onCleanup(t, () => rm(outsideDir, { recursive: true, force: true }));
  symlinkSync(outsideDir, join(linkedProject, '.ano'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(ensureAnoGitignore(linkedProject), false);
  assert.equal(existsSync(join(outsideDir, '.gitignore')), false);

  const badDry = await runCli(['doctor', '--dry-run', '--root', dir]);
  assert.equal(badDry.code, 2);
  const badFlag = await runCli(['doctor', '--nope', '--root', dir]);
  assert.equal(badFlag.code, 2);

  const bundle = await buildDoctorBundle(dir, { env: {} });
  assert.equal(existsSync(join(dir, 'diag.json')), false);
  assert.equal(JSON.stringify(bundle).includes(dir), false);
});
