/**
 * T-271：connectionBriefStatus 的并行验证与完整性回退语义。
 *
 * 覆盖：重复读取与 connectionStatus 事实一致、blob 篡改/删除时 fail closed、
 * 无存储时返回 emptyStatus、崩溃窗口与指针不一致时回退完整读、
 * 版本推进后读取当前证明、并行读时延低于完整历史读。
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import test, { type TestContext } from 'node:test';
import {
  connectProject,
  connectionStatus,
  connectionBriefStatus,
  ConnectStore,
  ConnectStoreError,
  ConnectTamperError,
} from '../../src/connect/index.ts';

async function rootFor(t: TestContext, prefix = 'ano-brief-status-'): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  return root;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function makeFixture(root: string, extraFiles: number): Promise<void> {
  const pm = join(root, '.pm');
  await mkdir(join(pm, 'decisions'), { recursive: true });
  await writeJson(join(pm, 'project.json'), { name: 'Brief Fixture', exposure: 'local' });
  await writeJson(join(pm, 'tasks.json'), { seq: 1, tasks: [
    { id: 'T-1', title: 'First task', status: 'done', detail: 'needle-one' },
    { id: 'T-2', title: 'Second task', status: 'in_progress', detail: 'needle-two' },
  ] });
  for (let i = 0; i < extraFiles; i++) {
    await writeFile(join(pm, 'decisions', `ADR-${i}.md`), `# ADR ${i}\n\nbody ${i}\n`, 'utf8');
  }
}

function facts(status: { connected: boolean; tasks: readonly unknown[]; connections: readonly { connectionId: string; files: number; tasks: number; versionCount: number }[]; recordCounts: Record<string, number> }) {
  return {
    connected: status.connected,
    tasks: status.tasks.length,
    connectionCount: status.connections.length,
    files: status.connections[0]?.files ?? 0,
    importedTasks: status.connections[0]?.tasks ?? 0,
    versions: status.connections[0]?.versionCount ?? 0,
    recordCounts: { ...status.recordCounts },
  };
}

test('warm connectionBriefStatus matches full connectionStatus facts', async (t) => {
  const root = await rootFor(t);
  await makeFixture(root, 40);
  await connectProject(root);

  const cold = await connectionBriefStatus(root);
  assert.equal(cold.connected, true);
  assert.equal(cold.tasks.length, 2);
  assert.equal(cold.connections.length, 1);
  assert.ok((cold.connections[0]?.files ?? 0) > 0, 'verified snapshot reports archived files');

  const warm = await connectionBriefStatus(root);
  assert.deepEqual(facts(warm), facts(cold));
  assert.deepEqual(warm.tasks.map((task) => task.sourceId).sort(), ['T-1', 'T-2']);
  assert.equal(warm.untrusted, true);
  assert.equal(warm.notice.length > 0, true);
});

test('warm read reports 338-style imported counts instead of 0', async (t) => {
  const root = await rootFor(t);
  await makeFixture(root, 0);
  await connectProject(root);
  const status = await connectionBriefStatus(root);
  assert.equal(status.connections[0]?.tasks, 2, 'imported task count comes from the verified snapshot');
  assert.equal(status.recordCounts.task, 2);
});

test('tampered blob after warm read falls back to full verification and fails closed', async (t) => {
  const root = await rootFor(t);
  await makeFixture(root, 10);
  await connectProject(root);
  const warm = await connectionBriefStatus(root);
  assert.equal(warm.connected, true);

  const store = new ConnectStore(root);
  const manifest = store.readManifest(warm.connections[0]?.connectionId ?? '');
  const load = store.loadSnapshot(warm.connections[0]?.connectionId ?? '', manifest.current.sourceDigest);
  const blobPath = store.blobPath(load.snapshot.files[0]?.hash ?? '');
  const original = await readFile(blobPath);
  await writeFile(blobPath, Buffer.from([...original].map((byte) => (byte + 1) % 256)));

  await assert.rejects(connectionBriefStatus(root), (error: unknown) => {
    assert.ok(error instanceof ConnectTamperError, `expected ConnectTamperError, got ${String(error)}`);
    return true;
  });
});

test('deleted blob after warm read fails closed with ConnectStoreError', async (t) => {
  const root = await rootFor(t);
  await makeFixture(root, 5);
  await connectProject(root);
  const warm = await connectionBriefStatus(root);
  assert.equal(warm.connected, true);

  const store = new ConnectStore(root);
  const manifest = store.readManifest(warm.connections[0]?.connectionId ?? '');
  const load = store.loadSnapshot(warm.connections[0]?.connectionId ?? '', manifest.current.sourceDigest);
  const blobPath = store.blobPath(load.snapshot.files[0]?.hash ?? '');
  await rm(blobPath);

  await assert.rejects(connectionBriefStatus(root), (error: unknown) => {
    assert.ok(error instanceof ConnectStoreError, `expected ConnectStoreError, got ${String(error)}`);
    return true;
  });
});

test('missing connect store returns emptyStatus without throwing', async (t) => {
  const root = await rootFor(t);
  await makeFixture(root, 0);
  const status = await connectionBriefStatus(root);
  assert.equal(status.connected, false);
  assert.deepEqual(status.connections, []);
  assert.deepEqual(status.tasks, []);
});

test('crash window (manifests without current) still answers via full read', async (t) => {
  const root = await rootFor(t);
  await makeFixture(root, 3);
  await connectProject(root);
  const store = new ConnectStore(root);
  await rm(store.currentPath);

  const status = await connectionBriefStatus(root);
  assert.equal(status.connected, true, 'crash-window projection keeps the connection readable');
  assert.equal(status.tasks.length, 2);
  assert.equal(existsSync(store.currentPath), false, 'read path never repairs the pointer');
});

test('inconsistent current pointer falls back to full read and fails closed', async (t) => {
  const root = await rootFor(t);
  await makeFixture(root, 3);
  await connectProject(root);
  const store = new ConnectStore(root);
  const current = store.readCurrent();
  assert.ok(current);
  await writeJson(store.currentPath, { ...current, snapshotHash: 'f'.repeat(64) });

  await assert.rejects(connectionBriefStatus(root), (error: unknown) => {
    assert.ok(error instanceof ConnectStoreError, `expected ConnectStoreError, got ${String(error)}`);
    return true;
  });
});

test('new version after repeated reads uses the current snapshot proof', async (t) => {
  const root = await rootFor(t);
  await makeFixture(root, 3);
  await connectProject(root);
  const first = await connectionBriefStatus(root);
  assert.equal(first.connections[0]?.currentVersion, 1);

  await writeJson(join(root, '.pm', 'tasks.json'), { seq: 2, tasks: [
    { id: 'T-1', title: 'First task', status: 'done', detail: 'needle-one' },
    { id: 'T-2', title: 'Second task', status: 'in_progress', detail: 'needle-two' },
    { id: 'T-3', title: 'Third task', status: 'todo' },
  ] });
  await connectProject(root);

  const second = await connectionBriefStatus(root);
  assert.equal(second.connections[0]?.currentVersion, 2);
  assert.deepEqual(second.tasks.map((task) => task.sourceId).sort(), ['T-1', 'T-2', 'T-3']);
});

test('warm read is faster than the full read on a mid-size store', async (t) => {
  const root = await rootFor(t);
  await makeFixture(root, 300);
  await connectProject(root);

  const fullStart = performance.now();
  const full = await connectionStatus(root);
  const fullMs = performance.now() - fullStart;
  assert.equal(full.connected, true);

  await connectionBriefStatus(root); // initialize the async verification path
  const warmRuns: number[] = [];
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    const warm = await connectionBriefStatus(root);
    warmRuns.push(performance.now() - start);
    assert.deepEqual(facts(warm), facts(full));
  }
  const warmMs = Math.min(...warmRuns);
  assert.ok(warmMs < fullMs, `warm ${Math.round(warmMs)}ms should beat full ${Math.round(fullMs)}ms`);
  assert.ok(warmMs < 100, `warm read should stay well under 100ms, measured ${Math.round(warmMs)}ms`);
});

test('unrelated file activity outside the connect store leaves snapshot facts unchanged', async (t) => {
  const root = await rootFor(t);
  await makeFixture(root, 20);
  await connectProject(root);
  const first = await connectionBriefStatus(root);
  assert.equal(first.connected, true);

  // A new project file after connect is not part of the imported snapshot.
  await writeFile(join(root, '.pm', 'decisions', 'ADR-late.md'), '# Late\n\ncreated after connect\n', 'utf8');
  const second = await connectionBriefStatus(root);
  assert.deepEqual(facts(second), facts(first));
});

test('blob verifier uses the worker path when available and checks its assignments', async (t) => {
  const root = await rootFor(t);
  await makeFixture(root, 150);
  await connectProject(root);
  const status = await connectionBriefStatus(root);
  const store = new ConnectStore(root);
  const manifest = store.readManifest(status.connections[0]!.connectionId);
  const snapshot = store.loadSnapshot(status.connections[0]!.connectionId, manifest.current.sourceDigest).snapshot;
  let created = 0;
  const workerFactory = (_source: string, options: { workerData: { entries: readonly { index: number; path: string; hash: string }[] } }) => {
    created += 1;
    const worker = new EventEmitter() as EventEmitter & { terminate(): Promise<number> };
    worker.terminate = async () => 0;
    queueMicrotask(() => {
      const entry = options.workerData.entries[0];
      if (entry === undefined) worker.emit('message', { ok: true });
      else worker.emit('message', { ok: false, index: entry.index, kind: 'hash' });
    });
    return worker;
  };
  await assert.rejects(
    store.verifySnapshotFilesAsync(snapshot, { workerFactory }),
    (error: unknown) => error instanceof ConnectTamperError,
  );
  assert.equal(created, 8, 'workerFactory must be used once per bounded worker assignment');

  for (const failure of ['malformed', 'error', 'exit', 'throw'] as const) {
    const fallbackWorkerFactory = (_source: string, _options: { workerData: { entries: readonly { index: number; path: string; hash: string }[] } }) => {
      if (failure === 'throw') throw new Error('worker construction failed');
      const worker = new EventEmitter() as EventEmitter & { terminate(): Promise<number> };
      worker.terminate = async () => 0;
      queueMicrotask(() => {
        if (failure === 'malformed') worker.emit('message', { ok: false, index: 999, kind: 'hash' });
        else if (failure === 'error') worker.emit('error', new Error('worker failed'));
        else worker.emit('exit', 0);
      });
      return worker;
    };
    await store.verifySnapshotFilesAsync(snapshot, { workerFactory: fallbackWorkerFactory });
  }
});

test('worker-backed blob verification still catches tampering beyond the worker threshold', async (t) => {
  const root = await rootFor(t);
  await makeFixture(root, 160);
  await connectProject(root);
  const status = await connectionBriefStatus(root);
  assert.equal(status.connected, true);
  const store = new ConnectStore(root);
  const manifest = store.readManifest(status.connections[0]?.connectionId ?? '');
  const snapshot = store.loadSnapshot(status.connections[0]?.connectionId ?? '', manifest.current.sourceDigest).snapshot;
  const hashes = [...new Set(snapshot.files.map(file => file.hash))];
  assert.ok(hashes.length >= 128, 'fixture must take the worker verification path');
  const tamperedHash = hashes.at(-1)!;
  const path = store.blobPath(tamperedHash);
  const original = await readFile(path);
  try {
    await writeFile(path, Buffer.from([...original].map(byte => (byte + 1) % 256)));
    await assert.rejects(connectionBriefStatus(root), (error: unknown) => error instanceof ConnectTamperError);
  } finally {
    await writeFile(path, original);
  }
  assert.equal((await connectionBriefStatus(root)).connected, true);

  const outside = join(root, 'outside-worker-blob.bin');
  await writeFile(outside, original);
  await rm(path);
  try {
    const { symlink } = await import('node:fs/promises');
    await symlink(outside, path, 'file');
  } catch (error) {
    t.skip(`symlink unavailable in this environment: ${String(error)}`);
    return;
  }
  await assert.rejects(connectionBriefStatus(root), (error: unknown) => error instanceof ConnectStoreError && /symbolic link/i.test(String(error)));
});

test('bounded blob verifier still checks hashes beyond one worker window', async (t) => {
  const root = await rootFor(t);
  await makeFixture(root, 40);
  await connectProject(root);
  const status = await connectionBriefStatus(root);
  const store = new ConnectStore(root);
  const manifest = store.readManifest(status.connections[0]?.connectionId ?? '');
  const load = store.loadSnapshot(status.connections[0]?.connectionId ?? '', manifest.current.sourceDigest);
  const hashes = [...new Set(load.snapshot.files.map(file => file.hash))];
  assert.ok(hashes.length > 16, 'fixture must exceed the bounded async verification window');

  const last = load.snapshot.files.at(-1);
  assert.ok(last);
  await rm(store.blobPath(last.hash));
  await assert.rejects(connectionBriefStatus(root), (error: unknown) => error instanceof ConnectStoreError);
});
