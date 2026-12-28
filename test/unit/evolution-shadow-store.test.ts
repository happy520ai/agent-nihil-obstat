import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ShadowStore, type ShadowEntry, type ShadowStoreOptions } from '../../src/evolution/shadow-store.ts';

interface Fixture {
  directory: string;
  key: Uint8Array;
  options: ShadowStoreOptions;
}

function fixture(t: TestContext, now: () => number = () => 1_000): Fixture {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'ano-shadow-store-')));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));
  const key = randomBytes(32);
  return {
    directory,
    key,
    options: { directory, scope: 'a'.repeat(64), key, now },
  };
}

function entry(overrides: Partial<ShadowEntry> = {}): ShadowEntry {
  return {
    kind: 'quality',
    id: '1'.repeat(64),
    at_ms: 1_000,
    evidence_digest: '2'.repeat(64),
    decision_digest: '3'.repeat(64),
    metric: 'test',
    outcome: 'success',
    recommendation: 'champion',
    score: 0.75,
    ...overrides,
  };
}

const stateFile = (directory: string): string => join(directory, '.shadow-store.json');

function childOperation(payload: Record<string, unknown>): Promise<string> {
  const moduleUrl = new URL('../../src/evolution/shadow-store.ts', import.meta.url).href;
  const script = `import { ShadowStore } from ${JSON.stringify(moduleUrl)};\n`
    + `let raw=''; for await (const chunk of process.stdin) raw += chunk;\n`
    + `const input=JSON.parse(raw);\n`
    + `const store=await ShadowStore.open({directory:input.directory,scope:input.scope,key:Buffer.from(input.key,'hex')});\n`
    + `const result=input.operation==='record' ? await store.record(input.entry,input.expectedHead) : await store.snapshot();\n`
    + `process.stdout.write(JSON.stringify(result));\n`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve(stdout) : reject(new Error(`child exited ${code}: ${stderr}`)));
    child.stdin.end(JSON.stringify(payload));
  });
}

test('creates, records, authenticates, and reopens a private host-keyed shadow store', async t => {
  let now = 1_000;
  const f = fixture(t, () => now);
  const store = await ShadowStore.create(f.options);
  const before = await store.snapshot();
  assert.equal(before.stopped, false);
  assert.deepEqual(before.entries, []);

  const row = entry();
  const head = await store.record(row, before.head);
  assert.notEqual(head, before.head);
  assert.deepEqual(await store.snapshot(), { head, stopped: false, entries: [row] });

  const bytes = readFileSync(stateFile(f.directory));
  assert.equal(bytes.includes(Buffer.from(f.key)), false, 'raw host key must not be persisted');
  assert.equal(bytes.includes(Buffer.from(f.key).toString('hex')), false, 'hex host key must not be persisted');

  now = 1_001;
  const reopened = await ShadowStore.open(f.options);
  const onDiskBeforeReads = readFileSync(stateFile(f.directory), 'utf8');
  const reopenedSnapshot = await reopened.snapshot();
  assert.deepEqual(reopenedSnapshot, { head, stopped: false, entries: [row] });
  assert.equal(readFileSync(stateFile(f.directory), 'utf8'), onDiskBeforeReads, 'open and snapshot must not alter the authenticated head or state');
});

test('record uses a serialized CAS across store instances and retries identical ids idempotently', async t => {
  const f = fixture(t);
  const first = await ShadowStore.create(f.options);
  const second = await ShadowStore.open(f.options);
  const initialHead = (await first.snapshot()).head;
  const left = entry({ id: '4'.repeat(64) });
  const right = entry({ id: '5'.repeat(64) });
  const results = await Promise.allSettled([
    first.record(left, initialHead),
    second.record(right, initialHead),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  const current = await first.snapshot();
  assert.equal(current.entries.length, 1);

  const committed = current.entries[0]!;
  assert.equal(await second.record(committed, initialHead), current.head);
  await assert.rejects(first.record({ ...committed, outcome: 'failure' }, current.head), /different content/u);
  assert.equal((await second.snapshot()).head, current.head);
});

test('a separate process can reopen and authenticate the same pinned head', async t => {
  const f = fixture(t);
  const store = await ShadowStore.create(f.options);
  const head = await store.record(entry(), (await store.snapshot()).head);
  const output = await childOperation({
    operation: 'snapshot',
    directory: f.directory,
    scope: f.options.scope,
    key: Buffer.from(f.key).toString('hex'),
  });
  assert.deepEqual(JSON.parse(output), { head, stopped: false, entries: [entry()] });
  assert.equal((await store.snapshot()).head, head);
});

test('two separate processes serialize CAS writes against the same pinned head', async t => {
  const f = fixture(t, () => Date.now());
  const store = await ShadowStore.create(f.options);
  const initialHead = (await store.snapshot()).head;
  const key = Buffer.from(f.key).toString('hex');
  const results = await Promise.allSettled([
    childOperation({ operation: 'record', directory: f.directory, scope: f.options.scope, key,
      expectedHead: initialHead, entry: entry({ id: '9'.repeat(64) }) }),
    childOperation({ operation: 'record', directory: f.directory, scope: f.options.scope, key,
      expectedHead: initialHead, entry: entry({ id: 'a'.repeat(64) }) }),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  assert.equal((await store.snapshot()).entries.length, 1);
});

test('segments history at the fixed bound and preserves order after reopening', async t => {
  const f = fixture(t);
  const store = await ShadowStore.create(f.options);
  let head = (await store.snapshot()).head;
  for (let index = 0; index < 65; index += 1) {
    head = await store.record(entry({
      id: index.toString(16).padStart(64, '0'),
      at_ms: 1_000,
    }), head);
  }
  const persisted = JSON.parse(readFileSync(stateFile(f.directory), 'utf8')) as { segments: Array<{ records: unknown[] }> };
  assert.deepEqual(persisted.segments.map(segment => segment.records.length), [64, 1]);
  const reopened = await ShadowStore.open(f.options);
  const snapshot = await reopened.snapshot();
  assert.equal(snapshot.head, head);
  assert.equal(snapshot.entries.length, 65);
  assert.equal(snapshot.entries[0]?.id, '0'.repeat(64));
  assert.equal(snapshot.entries[64]?.id, '40'.padStart(64, '0'));
});

test('rejects malformed fields, metric-kind mismatches, unsafe scores, future and backward entries', async t => {
  const f = fixture(t);
  const store = await ShadowStore.create(f.options);
  const initial = (await store.snapshot()).head;
  const malformed = [
    { ...entry(), unexpected: true },
    { ...entry(), id: 'A'.repeat(64) },
    { ...entry(), evidence_digest: 'z'.repeat(64) },
    { ...entry(), kind: 'brief' as const, metric: 'test' as const },
    { ...entry(), score: Number.NaN },
    { ...entry(), score: 1.01 },
    { ...entry(), at_ms: 1_001 },
  ];
  for (const invalid of malformed) await assert.rejects(store.record(invalid as ShadowEntry, initial));
  assert.equal((await store.snapshot()).head, initial);

  const after = await store.record(entry(), initial);
  await assert.rejects(store.record(entry({ id: '6'.repeat(64), at_ms: 999 }), after), /moved backwards/u);
});

test('fails closed for wrong scope, wrong key, tampering, and missing state without recreation', async t => {
  const f = fixture(t);
  const store = await ShadowStore.create(f.options);
  await store.record(entry(), (await store.snapshot()).head);
  await assert.rejects(ShadowStore.open({ ...f.options, key: randomBytes(32) }), /mismatch|authentication failed/u);
  await assert.rejects(ShadowStore.open({ ...f.options, scope: 'b'.repeat(64) }), /scope mismatch|marker authentication failed/u);

  const path = stateFile(f.directory);
  const saved = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  saved.head = 'f'.repeat(64);
  writeFileSync(path, `${JSON.stringify(saved)}\n`);
  await assert.rejects(ShadowStore.open(f.options), /authentication failed/u);

  const missing = fixture(t);
  await assert.rejects(ShadowStore.open(missing.options), /state is missing|creation marker is missing/u);
  assert.equal(existsSync(stateFile(missing.directory)), false);
  await assert.rejects(ShadowStore.create(f.options), /already exists/u);
});

test('clock rollback, stale CAS, and stopped state are fail-closed across reopen', async t => {
  let now = 1_000;
  const f = fixture(t, () => now);
  const store = await ShadowStore.create(f.options);
  const initial = (await store.snapshot()).head;
  const head = await store.record(entry(), initial);
  await assert.rejects(store.record(entry({ id: '7'.repeat(64) }), initial), /CAS head mismatch/u);

  now = 999;
  await assert.rejects(store.snapshot(), /clock moved backwards/u);
  await assert.rejects(ShadowStore.open(f.options), /clock moved backwards/u);

  now = 1_001;
  const resumed = await ShadowStore.open(f.options);
  const stoppedHead = await resumed.stop(head);
  assert.notEqual(stoppedHead, head);
  const stopped = await ShadowStore.open(f.options);
  assert.equal((await stopped.snapshot()).stopped, true);
  await assert.rejects(stopped.record(entry({ id: '8'.repeat(64) }), stoppedHead), /stopped/u);
  await assert.rejects(stopped.stop(stoppedHead), /already stopped/u);
});

test('open refuses an absent sidecar and create never silently resets an existing store', async t => {
  const f = fixture(t);
  await assert.rejects(ShadowStore.open(f.options), /state is missing|creation marker is missing/u);
  assert.equal(existsSync(stateFile(f.directory)), false);
  const store = await ShadowStore.create(f.options);
  const before = readFileSync(stateFile(f.directory), 'utf8');
  await assert.rejects(ShadowStore.create(f.options), /already exists/u);
  assert.equal(readFileSync(stateFile(f.directory), 'utf8'), before);
  await store.snapshot();
});

test('missing state after creation is not reconstructed', async t => {
  const f = fixture(t);
  const store = await ShadowStore.create(f.options);
  unlinkSync(stateFile(f.directory));
  await assert.rejects(store.snapshot(), /state is missing/u);
  assert.equal(existsSync(stateFile(f.directory)), false);
  await assert.rejects(ShadowStore.create(f.options), /already exists/u);
});

test('brief entries accept mixed/pm/file/memory/other and quality accepts only test/coverage', async t => {
  const f = fixture(t);
  const store = await ShadowStore.create(f.options);
  let head = (await store.snapshot()).head;
  for (const [index, metric] of (['mixed', 'pm', 'file', 'memory', 'other'] as const).entries()) {
    head = await store.record(entry({ kind: 'brief', metric, id: (index + 10).toString(16).padStart(64, '0') }), head);
  }
  for (const [index, metric] of (['test', 'coverage'] as const).entries()) {
    head = await store.record(entry({ kind: 'quality', metric, id: (index + 20).toString(16).padStart(64, '0') }), head);
  }
  assert.equal((await store.snapshot()).entries.length, 7);
  await assert.rejects(store.record(entry({ kind: 'quality', metric: 'mixed', id: 'f'.repeat(64) }), head), /quality entries/u);
});
