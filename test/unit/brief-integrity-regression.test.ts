/**
 * Brief-integrity regression suite (scoped review of the T-271 performance
 * optimizations in fingerprint.ts / checkpoint.ts / connect store+status).
 *
 * Pins the integrity contracts that the optimizations must preserve:
 *  - fingerprint tree digest stays deterministic and order-independent with
 *    batched (concurrent) hashing across multiple 64-file batches;
 *  - checkpoint async verification agrees with the serial verifier on
 *    live AND archived segments and fails closed on tamper/shape changes;
 *  - connect async blob verification keeps symlink/type/missing/hash proofs;
 *  - connectionBriefStatus warm memo serves exactly the cold-verified facts
 *    and fails closed when an input file's mtime changes.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  connectProject,
  connectionBriefStatus,
  connectionStatus,
  ConnectStore,
  ConnectStoreError,
  ConnectTamperError,
} from '../../src/connect/index.ts';
import { listSegmentFiles } from '../../src/ledger/append.ts';
import {
  archiveColdSegments,
  verifyCheckpointAgainstDisk,
  verifyCheckpointAgainstDiskAsync,
} from '../../src/ledger/checkpoint.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
import { fingerprintTree } from '../../src/core/fingerprint.ts';

async function rootFor(t: TestContext, prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  return root;
}

function legacyTreeHash(files: { path: string; hash: string; size: number }[]): string {
  const tree = createHash('sha256');
  for (const file of [...files].sort((a, b) => Buffer.from(a.path).compare(Buffer.from(b.path)))) {
    tree.update(file.path).update('\0').update(file.hash).update('\0').update(String(file.size)).update('\n');
  }
  return tree.digest('hex');
}

test('batched fingerprint hashing keeps the tree digest deterministic and identical to the serial algorithm', async (t) => {
  const root = await rootFor(t, 'ano-brief-fp-batch-');
  // 240 files across 12 directories: forces several 64-file hash batches and
  // exercises the concurrent drain path, not a single-batch short circuit.
  for (let dir = 0; dir < 12; dir += 1) {
    await mkdir(join(root, `d${dir}`), { recursive: true });
    for (let file = 0; file < 20; file += 1) {
      const name = `f${String(file).padStart(3, '0')}.txt`;
      await writeFile(join(root, `d${dir}`, name), `content ${dir}-${file}\n`, 'utf8');
    }
  }
  const first = await fingerprintTree(root);
  const second = await fingerprintTree(root);
  assert.equal(first.files.length, 240);
  assert.deepEqual(
    first.files.map((file) => file.path),
    [...first.files].sort((a, b) => Buffer.from(a.path).compare(Buffer.from(b.path))).map((file) => file.path),
    'file records are sorted regardless of hash completion order',
  );
  assert.equal(first.hash, second.hash, 'repeated scans are byte-identical');
  const expected = legacyTreeHash(
    first.files.map((file) => ({ path: file.path, hash: file.hash, size: file.size })),
  );
  assert.equal(first.hash, expected, 'digest still matches the unchanged serial tree algorithm');
  assert.equal(first.status, 'ok');
  assert.deepEqual(first.degraded, []);
});

test('async checkpoint verification agrees with the serial verifier on archived segments and fails closed on tamper', async (t) => {
  const root = await rootFor(t, 'ano-brief-ckpt-arch-');
  const ledgerDir = join(root, '.ano', 'ledger');
  // Seed 40 live segments first.
  for (let s = 0; s < 40; s += 1) {
    const ledger = await Ledger.open(root, { sessionId: `seed-${s}`, clock: () => 1000 + s * 1000 });
    try {
      await ledger.append({
        kind: 'note.recorded',
        payload: {
          note_id: createHash('sha256').update(`seed-${s}`).digest('hex'),
          kind: 'decision',
          text: `seed note ${s}`,
          created_at: '2026-12-14T00:00:00.000Z',
          anchor: { file: 'src/seed.ts' },
        },
      }, `seed-key-${s}`);
    } finally {
      ledger.close();
    }
  }
  // Archive the oldest 36 segments BEFORE the checkpoint is written, so the
  // checkpoint records archiveSha256 for them (the archived verification path).
  const liveNames = listSegmentFiles(ledgerDir);
  assert.ok(liveNames.length >= 40);
  const archived = archiveColdSegments(ledgerDir, liveNames.slice(0, 36));
  assert.equal(archived.length, 36);

  const writer = await Ledger.open(root, { sessionId: 'ckpt-writer' });
  let checkpoint;
  try {
    checkpoint = await writer.saveCheckpoint();
  } finally {
    writer.close();
  }
  const archivedEntries = checkpoint.segments.filter((entry) => entry.archived);
  assert.ok(archivedEntries.length >= 36, 'checkpoint must record the archived segments');
  assert.equal(verifyCheckpointAgainstDisk(ledgerDir, checkpoint), true, 'serial verifier accepts live+archived mix');
  assert.equal(await verifyCheckpointAgainstDiskAsync(ledgerDir, checkpoint), true, 'async verifier agrees');

  // Tamper one archived .gz: both verifiers must fail closed.
  const victim = join(ledgerDir, 'archive', `${archivedEntries[0]!.name}.gz`);
  const originalGz = readFileSync(victim);
  const tamperedGz = Buffer.from(originalGz);
  tamperedGz[Math.floor(tamperedGz.length / 2)] = (tamperedGz[Math.floor(tamperedGz.length / 2)] ?? 0) ^ 0x20;
  writeFileSync(victim, tamperedGz);
  assert.equal(verifyCheckpointAgainstDisk(ledgerDir, checkpoint), false, 'serial verifier catches archived tamper');
  assert.equal(await verifyCheckpointAgainstDiskAsync(ledgerDir, checkpoint), false, 'async verifier catches archived tamper');

  // Delete an archive: shape change fails closed for both.
  rmSync(join(ledgerDir, 'archive', `${archivedEntries[1]!.name}.gz`));
  assert.equal(verifyCheckpointAgainstDisk(ledgerDir, checkpoint), false);
  assert.equal(await verifyCheckpointAgainstDiskAsync(ledgerDir, checkpoint), false);
});

test('connect async blob verification keeps the missing/symlink/type/hash proofs of the sync path', async (t) => {
  const root = await rootFor(t, 'ano-brief-blob-proof-');
  await mkdir(join(root, '.pm', 'decisions'), { recursive: true });
  await writeFile(join(root, '.pm', 'project.json'), JSON.stringify({ name: 'Blob Proof', exposure: 'local' }), 'utf8');
  await writeFile(join(root, '.pm', 'tasks.json'), JSON.stringify({ seq: 1, tasks: [
    { id: 'T-1', title: 'First task', status: 'done' },
  ] }), 'utf8');
  await writeFile(join(root, '.pm', 'decisions', 'ADR-0.md'), '# ADR 0\n', 'utf8');
  await connectProject(root);

  const store = new ConnectStore(root);
  const manifest = store.readManifest((await connectionBriefStatus(root)).connections[0]!.connectionId);
  const loadSync = store.verifySnapshotVersion(manifest.connectionId, manifest.current);
  const loadAsync = await store.verifySnapshotVersionAsync(manifest.connectionId, manifest.current);
  assert.equal(loadAsync.hash, loadSync.hash);
  assert.equal(loadAsync.path, loadSync.path);
  assert.equal(loadAsync.snapshot.connectionId, manifest.connectionId);

  const blobPath = store.blobPath(loadAsync.snapshot.files[0]!.hash);
  const original = await readFile(blobPath);

  // Hash mismatch fails closed with the tamper error.
  await writeFile(blobPath, Buffer.from([...original].map((byte) => (byte + 1) % 256)));
  await assert.rejects(
    store.verifySnapshotVersionAsync(manifest.connectionId, manifest.current),
    (error: unknown) => error instanceof ConnectTamperError,
  );

  // Missing blob fails closed.
  await rm(blobPath);
  await assert.rejects(
    store.verifySnapshotVersionAsync(manifest.connectionId, manifest.current),
    (error: unknown) => error instanceof ConnectStoreError,
  );

  // A symlinked blob is refused even when the target content hashes correctly.
  const outside = join(root, 'outside-target.bin');
  await writeFile(outside, original);
  try {
    const { symlink } = await import('node:fs/promises');
    await symlink(outside, blobPath, 'file');
  } catch (error) {
    t.skip(`symlink unavailable in this environment: ${String(error)}`);
    return;
  }
  await assert.rejects(
    store.verifySnapshotVersionAsync(manifest.connectionId, manifest.current),
    (error: unknown) =>
      error instanceof ConnectStoreError && /symbolic link/i.test(String(error)),
  );
  await writeFile(blobPath, original);
});

test('repeated connectionBriefStatus reads serve exactly the cold-verified facts and fail closed on input change', async (t) => {
  const root = await rootFor(t, 'ano-brief-memo-');
  await mkdir(join(root, '.pm', 'decisions'), { recursive: true });
  await writeFile(join(root, '.pm', 'project.json'), JSON.stringify({ name: 'Memo Fixture', exposure: 'local' }), 'utf8');
  await writeFile(join(root, '.pm', 'tasks.json'), JSON.stringify({ seq: 1, tasks: [
    { id: 'T-1', title: 'First task', status: 'done', detail: 'needle-one' },
    { id: 'T-2', title: 'Second task', status: 'in_progress', detail: 'needle-two' },
  ] }), 'utf8');
  for (let i = 0; i < 30; i += 1) {
    await writeFile(join(root, '.pm', 'decisions', `ADR-${i}.md`), `# ADR ${i}\n`, 'utf8');
  }
  await connectProject(root);

  const cold = await connectionBriefStatus(root);
  assert.equal(cold.connected, true);
  const warm = await connectionBriefStatus(root);
  assert.deepEqual(
    {
      tasks: warm.tasks.map((task) => task.sourceId).sort(),
      connections: warm.connections.map((entry) => ({
        connectionId: entry.connectionId,
        files: entry.files,
        tasks: entry.tasks,
        versions: entry.versionCount,
      })),
      recordCounts: warm.recordCounts,
    },
    {
      tasks: cold.tasks.map((task) => task.sourceId).sort(),
      connections: cold.connections.map((entry) => ({
        connectionId: entry.connectionId,
        files: entry.files,
        tasks: entry.tasks,
        versions: entry.versionCount,
      })),
      recordCounts: cold.recordCounts,
    },
    'warm memo output is factually identical to the cold-verified read',
  );

  // Any blob mtime change invalidates the memo and the next call re-verifies
  // from scratch, failing closed on the tampered content.
  const store = new ConnectStore(root);
  const manifest = store.readManifest(cold.connections[0]!.connectionId);
  const load = store.loadSnapshot(cold.connections[0]!.connectionId, manifest.current.sourceDigest);
  const blobPath = store.blobPath(load.snapshot.files[0]!.hash);
  const original = await readFile(blobPath);
  await writeFile(blobPath, Buffer.from([...original].map((byte) => (byte + 1) % 256)));
  await assert.rejects(connectionBriefStatus(root), (error: unknown) => {
    assert.ok(error instanceof ConnectTamperError, `expected ConnectTamperError, got ${String(error)}`);
    return true;
  });
  await writeFile(blobPath, original);
  const healed = await connectionBriefStatus(root);
  assert.equal(healed.connected, true);
});

test('missing connect store keeps the brief surface empty without throwing', async (t) => {
  const root = await rootFor(t, 'ano-brief-empty-');
  const status = await connectionBriefStatus(root);
  assert.equal(status.connected, false);
  assert.deepEqual(status.connections, []);
  assert.deepEqual(status.tasks, []);
  assert.equal(existsSync(join(root, '.ano', 'connect')), false);
});

async function warmStore(t: TestContext, files: number): Promise<{ root: string; connectionId: string; blobPath: string }> {
  const root = await rootFor(t, 'ano-brief-strict-');
  await mkdir(join(root, '.pm', 'decisions'), { recursive: true });
  await writeFile(join(root, '.pm', 'project.json'), JSON.stringify({ name: 'Strict Fixture', exposure: 'local' }), 'utf8');
  await writeFile(join(root, '.pm', 'tasks.json'), JSON.stringify({ seq: 1, tasks: [
    { id: 'T-1', title: 'First task', status: 'done', detail: 'needle-one' },
  ] }), 'utf8');
  for (let i = 0; i < files; i += 1) {
    await writeFile(join(root, '.pm', 'decisions', `ADR-${i}.md`), `# ADR ${i}\n`, 'utf8');
  }
  await connectProject(root);
  const cold = await connectionBriefStatus(root);
  assert.equal(cold.connected, true);
  const store = new ConnectStore(root);
  const manifest = store.readManifest(cold.connections[0]!.connectionId);
  const load = store.loadSnapshot(cold.connections[0]!.connectionId, manifest.current.sourceDigest);
  const blobPath = store.blobPath(load.snapshot.files[0]!.hash);
  return { root, connectionId: cold.connections[0]!.connectionId, blobPath };
}

test('same-size tamper with restored mtime after a warm read is still caught (no mtime-only trust)', async (t) => {
  const { root, blobPath } = await warmStore(t, 10);
  const { stat, utimes } = await import('node:fs/promises');
  // Whole seconds round-trip exactly on Windows and POSIX filesystems.
  const seconds = 1_577_836_800;
  await utimes(blobPath, seconds, seconds);
  await connectionBriefStatus(root);
  const before = await stat(blobPath);
  const original = await readFile(blobPath);
  const tampered = Buffer.from([...original].map((byte) => (byte + 1) % 256));
  await writeFile(blobPath, tampered);
  await utimes(blobPath, seconds, seconds);
  const after = await stat(blobPath);
  assert.equal(after.size, before.size, 'same-size tamper');
  assert.equal(after.mtimeMs, before.mtimeMs, 'mtime must match exactly to exercise the old memo bypass');

  await assert.rejects(connectionBriefStatus(root), (error: unknown) => {
    assert.ok(error instanceof ConnectTamperError, `expected ConnectTamperError, got ${String(error)}`);
    return true;
  });
});

test('a symlinked blob replacing a verified blob on a warm cache is refused, not served from the memo', async (t) => {
  const { root, blobPath } = await warmStore(t, 10);
  const original = await readFile(blobPath);
  const outside = join(root, 'outside-target.bin');
  await writeFile(outside, original);
  const { symlink } = await import('node:fs/promises');
  await rm(blobPath);
  await symlink(outside, blobPath, 'file');

  await assert.rejects(connectionBriefStatus(root), (error: unknown) => {
    assert.ok(
      error instanceof ConnectStoreError && /symbolic link/i.test(String(error)),
      `expected symlink refusal, got ${String(error)}`,
    );
    return true;
  });
});

test('a symlinked blobs directory cannot serve a memo hit with tampered content', async (t) => {
  const { root, blobPath } = await warmStore(t, 10);
  const store = new ConnectStore(root);
  const original = await readFile(blobPath);
  const tampered = Buffer.from([...original].map((byte) => (byte + 1) % 256));
  const realBlobs = join(store.baseDir, 'blobs');
  const { rename, symlink } = await import('node:fs/promises');
  await rm(blobPath);
  await writeFile(join(realBlobs, basename(blobPath)), tampered);
  await rename(realBlobs, `${realBlobs}.real`);
  await symlink(`${realBlobs}.real`, realBlobs, 'dir');

  await assert.rejects(connectionBriefStatus(root), (error: unknown) => {
    assert.ok(
      error instanceof ConnectStoreError && /symbolic link/i.test(String(error)),
      `expected symlinked blobs-dir refusal, got ${String(error)}`,
    );
    return true;
  });
});

test('a changed manifest proof (snapshotHash) after a warm read never serves memo facts', async (t) => {
  const { root, connectionId } = await warmStore(t, 10);
  const store = new ConnectStore(root);
  const manifest = store.readManifest(connectionId);
  const rewritten = {
    ...manifest,
    current: { ...manifest.current, snapshotHash: '0'.repeat(64) },
  };
  await writeFile(store.manifestPath(connectionId), `${JSON.stringify(rewritten, null, 2)}\n`, 'utf8');

  await assert.rejects(connectionBriefStatus(root), (error: unknown) => {
    assert.ok(error instanceof ConnectStoreError, `expected ConnectStoreError, got ${String(error)}`);
    return true;
  });
});
