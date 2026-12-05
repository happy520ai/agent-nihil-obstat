import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { FileLockTimeoutError, withFileLock, withFileLockSync } from '../src/core/lock.ts';
import { readProcessIdentity } from '../src/core/process-identity.ts';

async function pathFor(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano-lock-process-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'mutex');
}

for (const mode of ['sync', 'async'] as const) {
  test(`${mode} immediately reclaims a fresh lease when its owner PID is confirmed dead`, async t => {
    const path = await pathFor(t);
    const pid = 2_147_483_647;
    const owner = JSON.stringify({ version: 2, token: 'dead-owner', pid, startedAt: Date.now(), processIdentity: 'dead-process-instance' });
    writeFileSync(path, owner);
    const kill = process.kill;
    t.mock.method(process, 'kill', (target: number, signal?: number | NodeJS.Signals) => {
      if (target === pid) throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      return kill(target, signal);
    });
    const operation = async () => 'recovered';
    const result = mode === 'sync'
      ? withFileLockSync(path, () => 'recovered', { timeoutMs: 0, staleAfterMs: 60_000 })
      : await withFileLock(path, operation, { timeoutMs: 0, staleAfterMs: 60_000 });
    assert.equal(result, 'recovered');
    assert.equal(existsSync(path), false);
    const quarantined = readdirSync(join(path, '..')).filter(name => name.endsWith('.reclaimed'));
    assert.equal(quarantined.length, 1);
    assert.equal(readFileSync(join(path, '..', quarantined[0]!), 'utf8'), owner);
  });

  test(`${mode} reclaims a stale lease when its PID belongs to a different process instance`, async t => {
    const path = await pathFor(t);
    const owner = JSON.stringify({ version: 2, token: 'abandoned', pid: process.pid, startedAt: Date.now() - 120_000, processIdentity: 'different-process-instance' });
    writeFileSync(path, owner);
    let calls = 0;
    const operation = () => { calls += 1; return 'recovered'; };
    const options = { timeoutMs: 2_000, staleAfterMs: 1 };
    const result = mode === 'sync' ? withFileLockSync(path, operation, options) : await withFileLock(path, async () => operation(), options);
    assert.equal(result, 'recovered');
    assert.equal(calls, 1);
    assert.equal(existsSync(path), false);
    const quarantined = readdirSync(join(path, '..')).filter(name => name.endsWith('.reclaimed'));
    assert.equal(quarantined.length, 1);
    assert.equal(readFileSync(join(path, '..', quarantined[0]!), 'utf8'), owner);
    assert.doesNotThrow(() => process.kill(process.pid, 0), 'recovery never terminates the unrelated process');
  });

  test(`${mode} records a process instance and never steals its live lease because it is old`, async t => {
    const path = await pathFor(t);
    let owner!: string;
    withFileLockSync(path, () => { owner = readFileSync(path, 'utf8'); });
    const metadata = JSON.parse(owner) as { version?: number; processIdentity?: string; startedAt: number };
    assert.equal(metadata.version, 2);
    assert.equal(typeof metadata.processIdentity, 'string');
    assert.ok(metadata.processIdentity!.length > 0);
    metadata.startedAt = 0;
    owner = JSON.stringify(metadata);
    writeFileSync(path, owner);
    const check = (error: unknown): boolean => {
      assert.ok(error instanceof FileLockTimeoutError);
      assert.equal(error.owner.alive, true);
      assert.equal(error.owner.identity, 'matching');
      assert.equal(error.owner.recovery, 'wait');
      assert.ok(!JSON.stringify(error).includes(metadata.processIdentity!));
      return true;
    };
    const options = { timeoutMs: 30, staleAfterMs: 1 };
    if (mode === 'sync') assert.throws(() => withFileLockSync(path, () => assert.fail('live owner must not be stolen'), options), check);
    else await assert.rejects(withFileLock(path, async () => assert.fail('live owner must not be stolen'), options), check);
    assert.equal(readFileSync(path, 'utf8'), owner);
  });
}

test('legacy PID reuse is recoverable only when both lease time and file time predate the current process', async t => {
  const path = await pathFor(t);
  const old = Date.now() - Math.ceil(process.uptime() * 1_000) - 120_000;
  const owner = JSON.stringify({ token: 'legacy', pid: process.pid, startedAt: old });
  writeFileSync(path, owner);
  utimesSync(path, old / 1_000, old / 1_000);
  assert.equal(await withFileLock(path, async () => 'legacy recovered', { timeoutMs: 2_000, staleAfterMs: 1 }), 'legacy recovered');
  assert.equal(existsSync(path), false);
  const quarantined = readdirSync(join(path, '..')).find(name => name.endsWith('.reclaimed'))!;
  assert.equal(readFileSync(join(path, '..', quarantined), 'utf8'), owner);
});

test('a legacy live PID with an old metadata timestamp but a current file is not proof of PID reuse', async t => {
  const path = await pathFor(t);
  const owner = JSON.stringify({ token: 'legacy-live', pid: process.pid, startedAt: 0 });
  writeFileSync(path, owner);
  await assert.rejects(withFileLock(path, async () => assert.fail('ambiguous legacy owner'), { timeoutMs: 30, staleAfterMs: 1 }), (error: unknown) => {
    assert.ok(error instanceof FileLockTimeoutError);
    assert.equal(error.owner.identity, 'unknown');
    assert.equal(error.owner.recovery, 'manual-verification');
    return true;
  });
  assert.equal(readFileSync(path, 'utf8'), owner);
});

test('an aged malformed lock with no verifiable owner is not automatically quarantined', async t => {
  const path = await pathFor(t);
  const raw = '{truncated';
  writeFileSync(path, raw);
  const old = (Date.now() - 120_000) / 1_000;
  utimesSync(path, old, old);
  await assert.rejects(withFileLock(path, async () => assert.fail('unverifiable owner'), { timeoutMs: 30, staleAfterMs: 1 }), FileLockTimeoutError);
  assert.equal(readFileSync(path, 'utf8'), raw);
  assert.deepEqual(readdirSync(join(path, '..')), ['mutex']);
});

test('an unsupported future lease format is unknown and left untouched', async t => {
  const path = await pathFor(t);
  const owner = JSON.stringify({ version: 3, token: 'future', pid: process.pid, startedAt: 0, processIdentity: 'unknown-format' });
  writeFileSync(path, owner);
  await assert.rejects(withFileLock(path, async () => assert.fail('unknown lease version'), { timeoutMs: 30, staleAfterMs: 1 }), (error: unknown) => {
    assert.ok(error instanceof FileLockTimeoutError);
    assert.equal(error.owner.identity, 'unknown');
    assert.equal(error.owner.recovery, 'manual-verification');
    return true;
  });
  assert.equal(readFileSync(path, 'utf8'), owner);
});

for (const errorCode of ['EPERM', 'EIO']) {
  test(`${errorCode} is not evidence of a dead owner`, async t => {
    const path = await pathFor(t);
    const pid = 2_147_483_647;
    const owner = JSON.stringify({ version: 2, token: 'permission', pid, startedAt: 0, processIdentity: 'unavailable' });
    writeFileSync(path, owner);
    const kill = process.kill;
    t.mock.method(process, 'kill', (target: number, signal?: number | NodeJS.Signals) => {
      if (target === pid) throw Object.assign(new Error('unavailable'), { code: errorCode });
      return kill(target, signal);
    });
    await assert.rejects(withFileLock(path, async () => assert.fail('owner identity is unavailable'), { timeoutMs: 80, staleAfterMs: 1 }), (error: unknown) => {
      assert.ok(error instanceof FileLockTimeoutError);
      assert.equal(error.owner.alive, errorCode === 'EPERM' ? true : null);
      assert.equal(error.owner.identity, 'unknown');
      assert.equal(error.owner.recovery, 'manual-verification');
      return true;
    });
    assert.equal(readFileSync(path, 'utf8'), owner);
  });
}

test('a lock replaced while its former owner is inspected is not quarantined', async t => {
  const path = await pathFor(t);
  const identity = readProcessIdentity(process.pid);
  assert.ok(identity);
  const old = JSON.stringify({ version: 2, token: 'former', pid: process.pid, startedAt: 0, processIdentity: 'former-instance' });
  const replacement = JSON.stringify({ version: 2, token: 'replacement', pid: process.pid, startedAt: Date.now(), processIdentity: identity.key });
  writeFileSync(path, old);
  const kill = process.kill;
  let changed = false;
  t.mock.method(process, 'kill', (pid: number, signal?: number | NodeJS.Signals) => {
    if (!changed) { changed = true; writeFileSync(path, replacement); }
    return kill(pid, signal);
  });
  await assert.rejects(withFileLock(path, async () => assert.fail('replacement owner is live'), { timeoutMs: 30, staleAfterMs: 1 }), FileLockTimeoutError);
  assert.equal(changed, true);
  assert.equal(readFileSync(path, 'utf8'), replacement);
  assert.deepEqual(readdirSync(join(path, '..')), ['mutex']);
});
