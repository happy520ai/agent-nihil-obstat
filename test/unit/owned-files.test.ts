import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { resolveOwnedFiles } from '../../src/gate/owned-files.ts';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function makeRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano owned files unit '));
  t.after(() => import('node:fs/promises').then(({ rm }) => rm(root, { recursive: true, force: true })));
  return root;
}

async function write(root: string, relative: string, content: string): Promise<void> {
  const absolute = join(root, relative);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content);
}

test('an owned file whose bytes still match is owned', async (t) => {
  const root = await makeRoot(t);
  await write(root, 'docs/report.md', '# report\n');
  const result = await resolveOwnedFiles(root, [{ path: 'docs/report.md', sha256: sha256('# report\n') }]);
  assert.deepEqual(result.owned, ['docs/report.md']);
  assert.deepEqual(result.changed, []);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.outside, []);
});

test('an owned file whose bytes changed is no longer owned', async (t) => {
  const root = await makeRoot(t);
  await write(root, 'docs/report.md', '# changed\n');
  const result = await resolveOwnedFiles(root, [{ path: 'docs/report.md', sha256: sha256('# report\n') }]);
  assert.deepEqual(result.owned, []);
  assert.deepEqual(result.changed, ['docs/report.md']);
});

test('an owned file that no longer exists is missing, not owned', async (t) => {
  const root = await makeRoot(t);
  const result = await resolveOwnedFiles(root, [{ path: 'docs/gone.md', sha256: sha256('x') }]);
  assert.deepEqual(result.owned, []);
  assert.deepEqual(result.missing, ['docs/gone.md']);
});

test('an owned path that escapes the project is refused', async (t) => {
  const root = await makeRoot(t);
  const result = await resolveOwnedFiles(root, [{ path: '../outside.md', sha256: sha256('x') }]);
  assert.deepEqual(result.owned, []);
  assert.deepEqual(result.outside, ['../outside.md']);
});

test('an absolute owned path is refused', async (t) => {
  const root = await makeRoot(t);
  const result = await resolveOwnedFiles(root, [{ path: '/etc/passwd', sha256: sha256('x') }]);
  assert.deepEqual(result.owned, []);
  assert.deepEqual(result.outside, ['/etc/passwd']);
});

test('an absolute owned path on another drive is refused instead of being read', async (t) => {
  if (process.platform !== 'win32') return;
  const root = await makeRoot(t);
  const drive = root.slice(0, 1).toUpperCase();
  const outsidePath = `${drive}:/Windows/win.ini`;
  const result = await resolveOwnedFiles(root, [{ path: outsidePath, sha256: sha256('x') }]);
  assert.deepEqual(result.owned, []);
  assert.deepEqual(result.changed, []);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.outside, [outsidePath], 'a cross-drive claim must land in outside, never changed');
});

test('a drive-relative owned path resolves inside the project root', async (t) => {
  if (process.platform !== 'win32') return;
  const root = await makeRoot(t);
  await write(root, 'docs/report.md', '# report\n');
  const result = await resolveOwnedFiles(root, [{ path: `${root.slice(0, 1)}:docs/report.md`, sha256: sha256('# report\n') }]);
  assert.deepEqual(result.owned, ['docs/report.md']);
  assert.deepEqual(result.outside, []);
});

test('a case-variant owned claim is recorded under its on-disk spelling', async (t) => {
  if (process.platform !== 'win32') return;
  const root = await makeRoot(t);
  await write(root, 'docs/report.md', '# report\n');
  const result = await resolveOwnedFiles(root, [{ path: 'DOCS/REPORT.MD', sha256: sha256('# report\n') }]);
  assert.deepEqual(result.owned, ['docs/report.md'], 'the canonical spelling must be recorded, not the claim spelling');
  assert.deepEqual(result.changed, []);
  assert.deepEqual(result.missing, []);
});

test('ownership resolution reports every claim it could not honor', async (t) => {
  const root = await makeRoot(t);
  await write(root, 'docs/kept.md', 'kept\n');
  await write(root, 'docs/rewritten.md', 'new\n');
  const result = await resolveOwnedFiles(root, [
    { path: 'docs/kept.md', sha256: sha256('kept\n') },
    { path: 'docs/rewritten.md', sha256: sha256('old\n') },
    { path: 'docs/gone.md', sha256: sha256('gone\n') },
    { path: '../escape.md', sha256: sha256('escape\n') },
  ]);
  assert.deepEqual(result.owned, ['docs/kept.md']);
  assert.deepEqual(result.changed, ['docs/rewritten.md']);
  assert.deepEqual(result.missing, ['docs/gone.md']);
  assert.deepEqual(result.outside, ['../escape.md']);
});
