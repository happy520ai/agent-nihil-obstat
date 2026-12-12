import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { Ledger } from '../../src/ledger/ledger.ts';
import { GraphStore } from '../../src/structure/store.ts';
import { verifyTask } from '../../src/gate/verify.ts';

/**
 * D2 regression: a task that narrows its blast radius through an owned_files
 * claim must produce the identical verdict when its verification is retried
 * with the same idempotency key. Before the fix the retry recomputed the
 * verdict over the uncurated touched set and refused to trust the stored one.
 */

const SOURCE = 'export const a = 1;\n';
const OTHER = 'export const b = 2;\n';
const TEST = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { a } from '../src/a.ts';\ntest('a', () => assert.equal(a, 1));\n";

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano owned idempotency '));
  await write(root, '.gitignore', '.ano/\n');
  await write(root, 'package.json', JSON.stringify({ private: true, type: 'module' }));
  await write(root, 'src/a.ts', SOURCE);
  await write(root, 'src/b.ts', OTHER);
  await write(root, 'test/a.test.ts', TEST);
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 'ano@localhost'], ['config', 'user.name', 'ano'], ['add', '.'], ['commit', '-qm', 'base']]) git(root, args);
  return root;
}

async function write(root: string, relative: string, content: string): Promise<void> {
  const target = join(root, ...relative.split('/'));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}

function git(root: string, args: string[]): void {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
}

test('a retry with the same idempotency key recomputes the ownership-narrowed verdict identically', async () => {
  const root = await project();
  const ledger = await Ledger.open(root, { sessionId: 'OWNED-IDEMPOTENCY' });
  const graph = await GraphStore.open(root);
  await ledger.createTask('T', ['src/b.ts']);
  await ledger.updateTask('T', { status: 'in_progress' });
  // The task declares an unrelated file and claims the file its test
  // actually reaches; the claim must narrow the blast radius and survive
  // a retry byte-for-byte.
  await ledger.updateTask('T', {
    ownedFiles: [{ path: 'src/a.ts', sha256: sha256(SOURCE) }],
  });
  const argv = [process.execPath, '--test', 'test/a.test.ts'];
  // T0 keeps the uncovered declared file from blocking on its own; the retry
  // consistency of the ownership-narrowed verdict is what this test asserts.
  const policy = { minimum: 'T0' as const, unknown: 'strict' as const };
  try {
    const first = await verifyTask(root, 'T', { argv, testFiles: ['test/a.test.ts'], idemKey: 'owned-idem' }, { ledger, graph }, policy);
    assert.equal(first.status, 'done', JSON.stringify(first.reasons));
    assert.deepEqual(first.ownership, { owned: ['src/a.ts'], changed: [], missing: [], outside: [] }, 'the first run must resolve the ownership claim');

    const second = await verifyTask(root, 'T', { argv, testFiles: ['test/a.test.ts'], idemKey: 'owned-idem' }, { ledger, graph }, policy);
    assert.equal(second.status, 'done', 'a retry with the same key must not refuse the stored verdict');
    assert.deepEqual(second.ownership, first.ownership, 'the retry must recompute the same ownership resolution');
    assert.deepEqual(second.blastRadius.impacted, first.blastRadius.impacted, 'the retry must recompute the same narrowed blast radius');
    assert.deepEqual(second.level, first.level);
    assert.deepEqual(second.reasons, first.reasons);
  } finally {
    ledger.close();
    graph.close();
  }
});

test('an owned-file claim keeps another session dirty file out of the task blast radius', async () => {
  const root = await project();
  const taskSource = 'export const a = 2;\n';
  const taskTest = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { a } from '../src/a.ts';\ntest('a', () => assert.equal(a, 2));\n";
  await write(root, 'src/a.ts', taskSource);
  await write(root, 'test/a.test.ts', taskTest);
  await write(root, 'src/b.ts', 'export const b = 3;\n');
  const ledger = await Ledger.open(root, { sessionId: 'OWNED-DIRTY-ISOLATION' });
  const graph = await GraphStore.open(root);
  await ledger.createTask('T', ['src/a.ts']);
  await ledger.updateTask('T', { status: 'in_progress' });
  await ledger.updateTask('T', {
    ownedFiles: [
      { path: 'src/a.ts', sha256: sha256(taskSource) },
      { path: 'test/a.test.ts', sha256: sha256(taskTest) },
    ],
  });

  try {
    const request = {
      argv: [process.execPath, '--test', 'test/a.test.ts'],
      testFiles: ['test/a.test.ts'],
      idemKey: 'owned-dirty-isolation',
    };
    const first = await verifyTask(root, 'T', request, { ledger, graph }, { minimum: 'T1', unknown: 'strict' });

    assert.equal(first.status, 'done', JSON.stringify(first.reasons));
    assert.ok(!first.blastRadius.impacted.includes('src/b.ts'), 'another session\'s dirty source file must not inflate this task\'s impact closure');
    assert.deepEqual(first.ownership, { owned: ['src/a.ts', 'test/a.test.ts'], changed: [], missing: [], outside: [] });

    const retry = await verifyTask(root, 'T', request, { ledger, graph }, { minimum: 'T1', unknown: 'strict' });
    assert.equal(retry.status, 'done', 'retrying must preserve the task-scoped verdict while unrelated changes remain dirty');
    assert.deepEqual(retry.blastRadius.impacted, first.blastRadius.impacted);
  } finally {
    ledger.close();
    graph.close();
  }
});

test('an empty ownership claim cannot narrow the task blast radius', async () => {
  const root = await project();
  await write(root, 'src/b.ts', 'export const b = 3;\n');
  const ledger = await Ledger.open(root, { sessionId: 'OWNED-DIRTY-EMPTY' });
  const graph = await GraphStore.open(root);
  await ledger.createTask('T', ['src/a.ts']);
  await ledger.updateTask('T', { status: 'in_progress' });
  await assert.rejects(ledger.updateTask('T', { ownedFiles: [] }), /non-empty/u);

  try {
    const verdict = await verifyTask(root, 'T', {
      argv: [process.execPath, '--test', 'test/a.test.ts'],
      testFiles: ['test/a.test.ts'],
      idemKey: 'owned-dirty-empty',
    }, { ledger, graph }, { minimum: 'T0', unknown: 'strict' });

    assert.ok(verdict.blastRadius.impacted.includes('src/b.ts'));
  } finally {
    ledger.close();
    graph.close();
  }
});

test('without an ownership claim, unassigned dirty files remain in the task blast radius', async () => {
  const root = await project();
  await write(root, 'src/b.ts', 'export const b = 3;\n');
  const ledger = await Ledger.open(root, { sessionId: 'OWNED-DIRTY-UNCLAIMED' });
  const graph = await GraphStore.open(root);
  await ledger.createTask('T', ['src/a.ts']);
  await ledger.updateTask('T', { status: 'in_progress' });

  try {
    const verdict = await verifyTask(root, 'T', {
      argv: [process.execPath, '--test', 'test/a.test.ts'],
      testFiles: ['test/a.test.ts'],
      idemKey: 'owned-dirty-unclaimed',
    }, { ledger, graph }, { minimum: 'T0', unknown: 'strict' });

    assert.equal(verdict.status, 'done', JSON.stringify(verdict.reasons));
    assert.ok(verdict.blastRadius.impacted.includes('src/b.ts'), 'unclaimed dirty files must remain visible rather than being silently ignored');
  } finally {
    ledger.close();
    graph.close();
  }
});
