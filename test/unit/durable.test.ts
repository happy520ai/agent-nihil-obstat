import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { resolveSyncRoot, syncDirectories, syncDirectory, writeFileAtomically } from '../../src/core/durable.ts';
import { withFileLockSync } from '../../src/core/lock.ts';
import { syncLedgerFiles } from '../../src/ledger/append.ts';
import { onCleanup } from '../helpers/cleanup.ts';

const windows = process.platform === 'win32';

function temporary(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'ano-durable-'));
  onCleanup(t, () => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('directory fsync really runs on POSIX and is skipped, not attempted, on Windows', (t) => {
  const root = temporary(t);
  assert.equal(syncDirectory(root), !windows);
  const missing = join(root, 'missing');
  if (windows) assert.equal(syncDirectory(missing), false);
  else assert.throws(() => syncDirectory(missing), { code: 'ENOENT' });
});

test('syncing a chain refuses a directory outside the root', (t) => {
  const root = temporary(t);
  mkdirSync(join(root, 'inside', 'deep'), { recursive: true });
  syncDirectories(join(root, 'inside', 'deep'), root);
  syncDirectories(root, root);
  assert.throws(() => syncDirectories(tmpdir(), root), /is not inside/u);
});

test('a failed atomic write keeps the old file and leaves no temporary behind', (t) => {
  const root = temporary(t);
  const path = join(root, 'nested', 'state.json');
  writeFileAtomically(path, Buffer.from('one'));
  writeFileAtomically(path, Buffer.from('two'));
  assert.equal(readFileSync(path, 'utf8'), 'two');
  const occupied = join(root, 'occupied');
  mkdirSync(join(occupied, 'child'), { recursive: true });
  assert.throws(() => writeFileAtomically(occupied, Buffer.from('x')));
  assert.deepEqual(readdirSync(root).sort(), ['nested', 'occupied']);
});

test('syncing ledger files accepts a missing ledger, live segments, and archived segments', (t) => {
  const root = temporary(t);
  const ledger = join(root, '.ano', 'ledger');
  syncLedgerFiles(ledger, root);
  mkdirSync(join(ledger, 'archive'), { recursive: true });
  writeFileSync(join(ledger, 'a.jsonl'), 'bytes');
  writeFileSync(join(ledger, 'archive', 'old.jsonl.gz'), 'gzbytes');
  syncLedgerFiles(ledger, root);
  assert.equal(readFileSync(join(ledger, 'a.jsonl'), 'utf8'), 'bytes');
  assert.equal(readFileSync(join(ledger, 'archive', 'old.jsonl.gz'), 'utf8'), 'gzbytes');
});

test('resolveSyncRoot picks the highest ancestor that received a new entry', (t) => {
  const root = temporary(t);
  const ledger = join(root, '.ano', 'ledger');
  assert.equal(resolveSyncRoot(ledger, root, undefined), root);
  assert.equal(resolveSyncRoot(ledger, null, undefined), null);
  assert.equal(resolveSyncRoot(ledger, null, join(root, '.ano')), root);
  assert.equal(resolveSyncRoot(ledger, ledger, join(root, '.ano')), root);
  assert.equal(resolveSyncRoot(ledger, root, ledger), root);
  if (windows) {
    assert.equal(resolveSyncRoot(ledger, ledger, `\\\\?\\${join(root, '.ano')}`), root);
  }
});

test('a dead owner\'s lease blocks others until the repair succeeds', (t) => {
  const path = join(temporary(t), 'mutex');
  const pid = spawnSync(process.execPath, ['-e', '']).pid;
  writeFileSync(path, JSON.stringify({ version: 2, token: 'dead', pid, startedAt: Date.now(), processIdentity: 'dead' }));
  assert.throws(() => withFileLockSync(path, () => assert.fail('must not enter'), {
    beforeReclaim: () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); },
  }), { code: 'EIO' });
  assert.ok(existsSync(path), 'a failed repair leaves the lease for the next attempt');

  const order: string[] = [];
  withFileLockSync(path, () => { order.push('operation'); }, {
    beforeReclaim: () => { order.push(existsSync(path) ? 'repair while blocked' : 'repair too late'); },
  });
  assert.deepEqual(order, ['repair while blocked', 'operation']);
  withFileLockSync(path, () => { order.push('uncontended'); }, { beforeReclaim: () => { order.push('unexpected'); } });
  assert.deepEqual(order, ['repair while blocked', 'operation', 'uncontended']);
});
