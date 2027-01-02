import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { resolveSyncRoot, syncDirectories, syncDirectory, writeFileAtomically } from '../../src/core/durable.ts';
import { withFileLockSync } from '../../src/core/lock.ts';
import { syncLedgerFiles } from '../../src/ledger/append.ts';
import { onCleanup } from '../helpers/cleanup.ts';

function temporary(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'ano-durable-'));
  onCleanup(t, () => rmSync(root, { recursive: true, force: true }));
  return root;
}

function withPlatform(t: TestContext, value: NodeJS.Platform): void {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...original, value });
  onCleanup(t, () => Object.defineProperty(process, 'platform', original));
}

test('directory fsync explicitly skips Windows without calling openSync/fsyncSync', (t) => {
  const root = temporary(t);
  withPlatform(t, 'win32');
  const openMock = t.mock.method(fs, 'openSync', () => assert.fail('Windows must not attempt directory openSync'));
  const fsyncMock = t.mock.method(fs, 'fsyncSync', () => assert.fail('Windows must not attempt directory fsyncSync'));
  syncBuiltinESMExports();
  onCleanup(t, () => {
    openMock.mock.restore();
    fsyncMock.mock.restore();
    syncBuiltinESMExports();
  });
  assert.equal(syncDirectory(root), false);
  assert.equal(syncDirectory(join(root, 'missing')), false);
  assert.equal(openMock.mock.callCount(), 0);
  assert.equal(fsyncMock.mock.callCount(), 0);
});

test('directory fsync on POSIX handles success, EINVAL/ENOTSUP skip, and rethrows EPERM/EIO/ENOENT', (t) => {
  const root = temporary(t);
  withPlatform(t, 'linux');
  assert.throws(() => syncDirectory(join(root, 'missing')), { code: 'ENOENT' });

  let mode: 'ok' | 'EINVAL' | 'ENOTSUP' | 'EPERM' | 'EIO' = 'ok';
  const fsyncMock = t.mock.method(fs, 'fsyncSync', () => {
    if (mode === 'ok') return;
    throw Object.assign(new Error(`${mode}: injected`), { code: mode });
  });
  syncBuiltinESMExports();
  onCleanup(t, () => {
    fsyncMock.mock.restore();
    syncBuiltinESMExports();
  });

  mode = 'ok';
  assert.equal(syncDirectory(root), true);
  mode = 'EINVAL';
  assert.equal(syncDirectory(root), false);
  mode = 'ENOTSUP';
  assert.equal(syncDirectory(root), false);
  mode = 'EPERM';
  assert.throws(() => syncDirectory(root), { code: 'EPERM' });
  mode = 'EIO';
  assert.throws(() => syncDirectory(root), { code: 'EIO' });
});

test('syncing a chain validates root containment before syncing any directory', (t) => {
  const root = temporary(t);
  const outside = temporary(t);
  mkdirSync(join(root, 'inside', 'deep'), { recursive: true });
  withPlatform(t, 'linux');

  const fsyncCalls: number[] = [];
  const fsyncMock = t.mock.method(fs, 'fsyncSync', (fd: number) => { fsyncCalls.push(fd); });
  syncBuiltinESMExports();
  onCleanup(t, () => {
    fsyncMock.mock.restore();
    syncBuiltinESMExports();
  });

  // Out-of-root must throw BEFORE calling fsyncSync on anything.
  assert.throws(() => syncDirectories(outside, root), /is not inside/u);
  assert.equal(fsyncCalls.length, 0, 'out-of-root syncDirectories must not sync any directory');

  syncDirectories(join(root, 'inside', 'deep'), root);
  assert.equal(fsyncCalls.length, 3);
  syncDirectories(root, root);
  assert.equal(fsyncCalls.length, 4);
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

test('Windows recovery flush never swallows EPERM on regular segment files and keeps the dead lock', (t) => {
  const root = temporary(t);
  const ledger = join(root, '.ano', 'ledger');
  const segment = join(ledger, 'a.jsonl');
  mkdirSync(ledger, { recursive: true });
  writeFileSync(segment, 'unflushed');
  const lockPath = join(root, '.ano', 'cache', '.views.lock');
  mkdirSync(join(root, '.ano', 'cache'), { recursive: true });
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  writeFileSync(lockPath, JSON.stringify({ version: 2, token: 'dead', pid: deadPid, startedAt: Date.now(), processIdentity: 'dead' }));

  withPlatform(t, 'win32');
  const realOpen = fs.openSync;
  const openMock = t.mock.method(fs, 'openSync', (...args: Parameters<typeof realOpen>) => {
    if (String(args[0]) === segment) throw Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM' });
    return realOpen(...args);
  });
  syncBuiltinESMExports();
  onCleanup(t, () => {
    openMock.mock.restore();
    syncBuiltinESMExports();
  });

  assert.throws(() => syncLedgerFiles(ledger, root), { code: 'EPERM' });
  assert.throws(() => withFileLockSync(lockPath, () => assert.fail('must not reclaim lock'), {
    beforeReclaim: () => syncLedgerFiles(ledger, root),
  }), { code: 'EPERM' });
  assert.equal(existsSync(lockPath), true, 'dead lock must remain in place when segment flush fails with EPERM');
});

test('syncLedgerFiles propagates non-ENOENT readdir errors on ledger and archive directories', (t) => {
  const root = temporary(t);
  const ledger = join(root, '.ano', 'ledger');
  const archive = join(ledger, 'archive');
  mkdirSync(archive, { recursive: true });

  const realReaddir = fs.readdirSync;
  let blockedPath = ledger;
  const readdirMock = t.mock.method(fs, 'readdirSync', (...args: Parameters<typeof realReaddir>) => {
    if (String(args[0]) === blockedPath) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    return realReaddir(...args);
  });
  syncBuiltinESMExports();
  onCleanup(t, () => {
    readdirMock.mock.restore();
    syncBuiltinESMExports();
  });

  assert.throws(() => syncLedgerFiles(ledger, root), { code: 'EACCES' });
  blockedPath = archive;
  assert.throws(() => syncLedgerFiles(ledger, root), { code: 'EACCES' });
});

test('resolveSyncRoot picks the highest ancestor that received a new entry', (t) => {
  const root = temporary(t);
  const ledger = join(root, '.ano', 'ledger');
  assert.equal(resolveSyncRoot(ledger, root, undefined), root);
  assert.equal(resolveSyncRoot(ledger, null, undefined), null);
  assert.equal(resolveSyncRoot(ledger, null, join(root, '.ano')), root);
  assert.equal(resolveSyncRoot(ledger, ledger, join(root, '.ano')), root);
  assert.equal(resolveSyncRoot(ledger, root, ledger), root);
  if (process.platform === 'win32') {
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
