import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { defaultConfigText, writeDefaultConfig } from '../../src/core/config.ts';
import { appendAtomically, listSegmentFiles } from '../../src/ledger/append.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
import { ledgerSourceCursorKey } from '../../src/ledger/source-read.ts';
import { onCleanup } from '../helpers/cleanup.ts';
import { modelPowerLoss, type PowerLossModel } from '../helpers/power-loss.ts';

function project(t: TestContext): { root: string; scratch: string } {
  const base = mkdtempSync(join(tmpdir(), 'ano-power-loss-'));
  onCleanup(t, () => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'project');
  const scratch = join(base, 'states');
  mkdirSync(root);
  mkdirSync(scratch);
  return { root, scratch };
}

function model(t: TestContext, root: string, scratch: string): PowerLossModel {
  const powerLoss = modelPowerLoss(root, scratch);
  onCleanup(t, () => powerLoss.stop());
  return powerLoss;
}

async function openLedger(t: TestContext, root: string, sessionId: string): Promise<Ledger> {
  const ledger = await Ledger.open(root, { sessionId });
  onCleanup(t, () => ledger.close());
  return ledger;
}

/** Each possible disk state must hold every acknowledged task and accept new ones. */
async function assertSurvives(states: readonly string[], expected: readonly string[]): Promise<void> {
  assert.ok(states.length > 0);
  for (const state of states) {
    const ledger = await Ledger.open(state, { sessionId: 'after-power-loss' });
    try {
      const found = ledger.getTasks().map((task) => task.id).sort();
      assert.deepEqual(found, [...expected].sort(), `acknowledged tasks after power loss in ${state}`);
      await ledger.createTask('T-AFTER', ['src/after.ts']);
      assert.equal(ledger.getTasks().length, expected.length + 1);
    } finally { ledger.close(); }
  }
}

test('an acknowledged record survives power loss: new project, next append and new session', async (t) => {
  const { root, scratch } = project(t);
  const powerLoss = model(t, root, scratch);
  const first = await openLedger(t, root, 'session-a');
  await first.createTask('T-1', ['src/a.ts']);
  await assertSurvives(powerLoss.crash(), ['T-1']);

  const afterFirst = powerLoss.directorySyncs();
  await first.createTask('T-2', ['src/b.ts']);
  await assertSurvives(powerLoss.crash(), ['T-1', 'T-2']);
  assert.deepEqual(powerLoss.directorySyncs(), afterFirst, 'only the first append of an instance pays for directory fsyncs');

  const second = await openLedger(t, root, 'session-b');
  await second.createTask('T-3', ['src/c.ts']);
  await assertSurvives(powerLoss.crash(), ['T-1', 'T-2', 'T-3']);
});

test('archiving a segment never leaves a state without either copy', async (t) => {
  const { root, scratch } = project(t);
  const cold = await openLedger(t, root, 'cold');
  await cold.createTask('T-COLD', ['src/a.ts']);
  cold.close();
  const active = await openLedger(t, root, 'active');
  await active.createTask('T-LIVE', ['src/b.ts']);
  const coldName = listSegmentFiles(active.ledgerDir).find((name) => name.endsWith('-cold.jsonl'))!;

  const powerLoss = model(t, root, scratch);
  await active.archiveColdSegments([coldName]);
  await assertSurvives(powerLoss.crash(), ['T-COLD', 'T-LIVE']);
});

test('a retry answered from a killed writer\'s batch is durable before it is acknowledged', async (t) => {
  const { root, scratch } = project(t);
  const writer = await openLedger(t, root, 'killed');
  await writer.createTask('T-1', ['src/a.ts']);
  writer.close();
  const bytes = readFileSync(writer.segmentPath);
  const donor = await openLedger(t, root, 'killed');
  await donor.createTask('T-2', ['src/b.ts']);
  donor.close();
  const batch = readFileSync(writer.segmentPath).subarray(bytes.length);
  writeFileSync(writer.segmentPath, bytes);

  // The writer was killed after write() and before fsync(), still holding its lock.
  const powerLoss = model(t, root, scratch);
  appendFileSync(writer.segmentPath, batch);
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  writeFileSync(join(root, '.ano', 'cache', '.views.lock'), JSON.stringify({ version: 2, token: 'dead', pid: dead, startedAt: Date.now(), processIdentity: 'dead' }));

  const retry = await openLedger(t, root, 'retry');
  assert.equal((await retry.createTask('T-2', ['src/b.ts'])).duplicate, true);
  await assertSurvives(powerLoss.crash(), ['T-1', 'T-2']);
});

test('a failed directory fsync rejects the record, and the retry succeeds', async (t) => {
  const { root, scratch } = project(t);
  const powerLoss = model(t, root, scratch);
  const ledger = await openLedger(t, root, 'session-a');
  powerLoss.failDirectorySync(Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' }));
  await assert.rejects(ledger.createTask('T-1', ['src/a.ts']), { code: 'EIO' });
  assert.deepEqual(ledger.getTasks(), []);

  powerLoss.failDirectorySync(undefined);
  await ledger.createTask('T-1', ['src/a.ts']);
  await assertSurvives(powerLoss.crash(), ['T-1']);
});

test('a filesystem without directory fsync still accepts records', async (t) => {
  const { root, scratch } = project(t);
  const powerLoss = model(t, root, scratch);
  const ledger = await openLedger(t, root, 'session-a');
  powerLoss.failDirectorySync(Object.assign(new Error('EINVAL: invalid argument, fsync'), { code: 'EINVAL' }));
  await ledger.createTask('T-1', ['src/a.ts']);
  assert.equal(ledger.getTasks().length, 1);
});

test('the default config is complete after power loss', async (t) => {
  const { root, scratch } = project(t);
  const powerLoss = model(t, root, scratch);
  assert.equal((await writeDefaultConfig(root)).written, true);
  for (const state of powerLoss.crash()) {
    assert.equal(readFileSync(join(state, '.ano', 'config.toml'), 'utf8'), defaultConfigText());
  }
  assert.deepEqual(readdirSync(join(root, '.ano')), ['config.toml']);
});

test('the source-read cursor key survives power loss', (t) => {
  const { root, scratch } = project(t);
  const powerLoss = model(t, root, scratch);
  const key = ledgerSourceCursorKey(root);
  assert.equal(key.length, 32);
  for (const state of powerLoss.crash()) {
    assert.deepEqual(ledgerSourceCursorKey(state), key);
  }
});

test('a direct appendAtomically into new directories syncs every created parent', (t) => {
  const { root, scratch } = project(t);
  const powerLoss = model(t, root, scratch);
  const segment = join(root, '.ano', 'ledger', '2027-01-02T00-00-00-000Z-direct.jsonl');
  const payload = Buffer.from('{"hello":1}\n', 'utf8');
  appendAtomically(segment, payload);
  for (const state of powerLoss.crash()) {
    assert.deepEqual(readFileSync(join(state, '.ano', 'ledger', '2027-01-02T00-00-00-000Z-direct.jsonl')), payload);
  }
});

