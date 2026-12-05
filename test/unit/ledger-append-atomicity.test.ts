import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Ledger } from '../../src/ledger/ledger.ts';
import { replayLedger } from '../../src/ledger/replay.ts';

for (const firstAppend of [true, false]) {
  test(`failed task append fsync rolls back rows, proof, and log (first=${firstAppend})`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'ano-ledger-append-atomic-'));
    const ledger = await Ledger.open(root, { sessionId: 'atomic', clock: () => 1000 });
    t.after(async () => {
      ledger.close();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
    if (!firstAppend) await ledger.createTask('existing', []);
    const before = firstAppend ? Buffer.alloc(0) : await readFile(ledger.segmentPath);
    const open = fs.openSync;
    const fsync = fs.fsyncSync;
    let appendFd: number | undefined;
    let faulted = false;
    const openMock = t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
      const fd = open(...args);
      if (args[0] === ledger.segmentPath && args[1] === 'a') appendFd = fd;
      return fd;
    });
    const fsyncMock = t.mock.method(fs, 'fsyncSync', (fd: number) => {
      if (fd === appendFd && !faulted) {
        faulted = true;
        throw new Error('injected task append fsync failure');
      }
      fsync(fd);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(ledger.createTask('new', [], 'Atomic task', 'atomic:new'), /injected task append fsync failure/u);
    } finally {
      fsyncMock.mock.restore();
      openMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(faulted, true);
    assert.deepEqual(await readFile(ledger.segmentPath), before);
    assert.equal(ledger.getTask('new'), undefined);
    const db = new DatabaseSync(ledger.viewsPath, { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT 1 FROM idempotency WHERE idem_key = ?').get('atomic:new'), undefined);
      assert.equal(db.prepare('SELECT 1 FROM events WHERE idem_key = ?').get('atomic:new'), undefined);
      const proof = JSON.parse((db.prepare("SELECT value FROM view_meta WHERE key = 'prefix'").get() as { value: string }).value) as { count: number };
      assert.equal(proof.count, firstAppend ? 0 : 2);
    } finally { db.close(); }
    assert.equal((await ledger.createTask('new', [], 'Atomic task', 'atomic:new')).duplicate, false);
    assert.equal((await ledger.createTask('new', [], 'Atomic task', 'atomic:new')).duplicate, true);
    const replay = replayLedger(ledger.ledgerDir);
    assert.equal(replay.entries.filter(({ event }) => event.idem_key === 'atomic:new').length, 1);
  });
}

test('normal ledger appends and reopen extend views without resetting prior rows', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ano-ledger-append-prefix-'));
  let ledger = await Ledger.open(root, { sessionId: 'first', clock: () => 1000 });
  t.after(async () => {
    ledger.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  await ledger.createTask('T', []);
  const db = new DatabaseSync(ledger.viewsPath);
  try {
    db.exec("CREATE TRIGGER forbid_event_reset BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'normal append must not rebuild views'); END;");
  } finally { db.close(); }
  for (let index = 0; index < 10; index += 1) {
    await ledger.updateTask('T', { status: index % 2 === 0 ? 'in_progress' : 'todo' }, `update:${index}`);
  }
  ledger.close();
  ledger = await Ledger.open(root, { sessionId: 'second', clock: () => 2000 });
  await ledger.createTask('U', []);
  await ledger.updateTask('T', { status: 'in_progress' }, 'update:last');
  assert.equal(ledger.getTask('T')?.status, 'in_progress');
  assert.equal(ledger.getTasks().length, 2);
  const check = new DatabaseSync(ledger.viewsPath, { readOnly: true });
  try {
    const proof = JSON.parse((check.prepare("SELECT value FROM view_meta WHERE key = 'prefix'").get() as { value: string }).value) as { count: number };
    assert.equal(proof.count, replayLedger(ledger.ledgerDir).entries.length);
    assert.equal((check.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n, proof.count);
  } finally { check.close(); }
});
