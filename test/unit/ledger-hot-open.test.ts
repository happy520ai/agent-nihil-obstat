import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { listSegmentFiles } from '../../src/ledger/append.ts';
import {
  buildLedgerCheckpoint,
  hashSegmentFiles,
  type HashWorkerLike,
  readVerifiedCheckpoint,
  verifyCheckpointAgainstDisk,
  verifyCheckpointAgainstDiskAsync,
  writeLedgerCheckpoint,
} from '../../src/ledger/checkpoint.ts';
import { Ledger } from '../../src/ledger/ledger.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function ledgerRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ano-hot-'));
  tempDirs.push(root);
  return root;
}

async function seedManySegments(root: string, sessions: number, perSession: number): Promise<string> {
  const ledgerDir = join(root, '.ano', 'ledger');
  for (let s = 0; s < sessions; s += 1) {
    const ledger = await Ledger.open(root, { sessionId: `seed-${s}`, clock: () => 1000 + s * 1000 });
    try {
      for (let i = 0; i < perSession; i += 1) {
        await ledger.append({
          kind: 'note.recorded',
          payload: {
            note_id: createHash('sha256').update(`seed-${s}-${i}`).digest('hex'),
            kind: 'decision',
            text: `seed note ${s}-${i} payload text`,
            created_at: '2026-12-14T00:00:00.000Z',
            anchor: { file: 'src/seed.ts' },
          },
        }, `seed-key-${s}-${i}`);
      }
    } finally {
      ledger.close();
    }
  }
  return ledgerDir;
}

describe('T-271 hot open: parallel verification is byte-identical to serial verification', () => {
  it('parallel and serial verifiers agree on a 40-segment ledger', async () => {
    const root = ledgerRoot();
    const ledgerDir = await seedManySegments(root, 40, 1);

    const writer = await Ledger.open(root, { sessionId: 'ckpt-writer' });
    try {
      const checkpoint = await writer.saveCheckpoint();
      assert.ok(checkpoint.segments.length >= 40);
      assert.equal(verifyCheckpointAgainstDisk(ledgerDir, checkpoint), true);
      assert.equal(await verifyCheckpointAgainstDiskAsync(ledgerDir, checkpoint), true);
    } finally {
      writer.close();
    }
  });

  it('parallel hashing returns the same digests as the serial stream hasher', async () => {
    const root = ledgerRoot();
    const ledgerDir = await seedManySegments(root, 36, 1);
    const paths = listSegmentFiles(ledgerDir).map((name) => join(ledgerDir, name));
    assert.ok(paths.length >= 32, 'test needs enough files to engage the worker pool');
    const parallel = await hashSegmentFiles(paths);
    for (let index = 0; index < paths.length; index += 1) {
      // Serial reference: same algorithm as checkpoint.ts streamFileSha256.
      const hash = createHash('sha256');
      const fd = openSync(paths[index]!, 'r');
      const buf = Buffer.allocUnsafe(4096);
      try {
        let length: number;
        while ((length = readSync(fd, buf, 0, buf.length, null)) !== 0) hash.update(buf.subarray(0, length));
      } finally { closeSync(fd); }
      assert.equal(parallel.get(index), hash.digest('hex'));
    }
  });

  it('byte-balanced workers keep original positions for skewed sizes and duplicate paths', async () => {
    const root = ledgerRoot();
    const paths = Array.from({ length: 37 }, (_, index) => {
      const path = join(root, `skew-${index}.jsonl`);
      writeFileSync(path, Buffer.alloc(index < 5 ? (index + 1) * 65_536 : index + 1, index));
      return path;
    });
    paths.splice(12, 0, paths[0]!);
    const hashes = await hashSegmentFiles(paths);
    assert.equal(hashes.size, paths.length);
    assert.deepEqual([...hashes.keys()], paths.map((_, index) => index));
    for (let index = 0; index < paths.length; index += 1) {
      assert.equal(hashes.get(index), createHash('sha256').update(readFileSync(paths[index]!)).digest('hex'));
    }
  });

  it('a same-size byte tamper is caught by both verifiers and fails open closed', async () => {
    const root = ledgerRoot();
    await seedManySegments(root, 40, 1);
    const ledgerDir = join(root, '.ano', 'ledger');

    const writer = await Ledger.open(root, { sessionId: 'tamper-writer' });
    try {
      const checkpoint = await writer.saveCheckpoint();
      const path = join(ledgerDir, checkpoint.segments[0]!.name);
      const original = readFileSync(path);
      // Same-size tamper: flip one byte in the middle, keep the length identical.
      const tampered = Buffer.from(original);
      const middle = Math.floor(tampered.length / 2);
      tampered[middle] = (tampered[middle] as number) ^ 0x20;
      writeFileSync(path, tampered);
      assert.equal(verifyCheckpointAgainstDisk(ledgerDir, checkpoint), false);
      assert.equal(await verifyCheckpointAgainstDiskAsync(ledgerDir, checkpoint), false);
    } finally {
      writer.close();
    }

    // Ledger.open must not trust the tampered fast path: it falls back and fails
    // closed rather than serving views derived from altered bytes.
    await assert.rejects(Ledger.open(root, { sessionId: 'tamper-reader' }), /Integrity|hash chain|checksum/i);
  });

  it('a restored-same-mtime restore of the original bytes verifies again (no metadata trust)', async () => {
    const root = ledgerRoot();
    await seedManySegments(root, 40, 1);
    const ledgerDir = join(root, '.ano', 'ledger');

    const writer = await Ledger.open(root, { sessionId: 'mtime-writer' });
    try {
      const checkpoint = await writer.saveCheckpoint();
      const name = checkpoint.segments[0]!.name;
      const path = join(ledgerDir, name);
      const original = readFileSync(path);
      const before = statSync(path);

      // Tamper, then restore the exact original bytes while preserving mtime.
      const tampered = Buffer.from(original);
      tampered[10] = (tampered[10] as number) ^ 0xff;
      writeFileSync(path, tampered);
      utimesSync(path, before.atime, before.mtime);
      assert.equal(verifyCheckpointAgainstDisk(ledgerDir, checkpoint), false);

      writeFileSync(path, original);
      utimesSync(path, before.atime, before.mtime);
      // Same size AND same mtime as the tampered state: only a byte-exact
      // verifier can tell this apart from the tampered file.
      assert.equal(verifyCheckpointAgainstDisk(ledgerDir, checkpoint), true);
      assert.equal(await verifyCheckpointAgainstDiskAsync(ledgerDir, checkpoint), true);
    } finally {
      writer.close();
    }
  });

  it('an extra segment on disk fails closed for both verifiers', async () => {
    const root = ledgerRoot();
    await seedManySegments(root, 40, 1);
    const ledgerDir = join(root, '.ano', 'ledger');

    const writer = await Ledger.open(root, { sessionId: 'shape-writer' });
    try {
      const checkpoint = await writer.saveCheckpoint();
      const name = checkpoint.segments[0]!.name;
      writeFileSync(join(ledgerDir, 'extra.jsonl'), readFileSync(join(ledgerDir, name)));
      assert.equal(verifyCheckpointAgainstDisk(ledgerDir, checkpoint), false);
      assert.equal(await verifyCheckpointAgainstDiskAsync(ledgerDir, checkpoint), false);
    } finally {
      writer.close();
    }
  });

  it('a deleted segment fails closed for both verifiers', async () => {
    const root = ledgerRoot();
    await seedManySegments(root, 40, 1);
    const ledgerDir = join(root, '.ano', 'ledger');

    const writer = await Ledger.open(root, { sessionId: 'shape-writer' });
    try {
      const checkpoint = await writer.saveCheckpoint();
      const name = checkpoint.segments[0]!.name;
      unlinkSync(join(ledgerDir, name));
      assert.equal(verifyCheckpointAgainstDisk(ledgerDir, checkpoint), false);
      assert.equal(await verifyCheckpointAgainstDiskAsync(ledgerDir, checkpoint), false);
    } finally {
      writer.close();
    }
  });
});

describe('T-271 brief projections stay semantically identical on a warmed ledger', () => {
  it('getBriefTasks matches getTasks projection and keeps total/continuity semantics', async () => {
    const root = ledgerRoot();
    const writer = await Ledger.open(root, { sessionId: 'brief-writer' });
    try {
      await writer.createTask('T-BRIEF-1', ['src/a.ts'], 'First');
      await writer.createTask('T-BRIEF-2', ['src/b.ts'], 'Second');
      const updated = await writer.updateTask('T-BRIEF-1', { status: 'in_progress' });
      assert.equal(updated.status, 'in_progress');

      const page = writer.getBriefTasks(10);
      assert.equal(page.total, 2);
      assert.equal(page.tasks.length, 2);
      assert.equal(page.tasks[0]!.id, 'T-BRIEF-1');
      // in_progress sorts before todo at equal ids; ids are ordered otherwise.
      assert.deepEqual(page.tasks.map((task) => task.id), ['T-BRIEF-1', 'T-BRIEF-2']);
      assert.equal(page.continuityTasks.length, 2);
      assert.deepEqual(page.continuityTasks.map((entry) => entry.id), ['T-BRIEF-1', 'T-BRIEF-2']);
      assert.deepEqual(page.continuityTasks[0]!.declaredFiles, ['src/a.ts']);

      // The full records still expose everything the brief projection omits.
      const full = writer.getTask('T-BRIEF-1');
      assert.deepEqual(full, updated);

      // Limit clamps the page but not the total.
      const limited = writer.getBriefTasks(1);
      assert.equal(limited.tasks.length, 1);
      assert.equal(limited.total, 2);
      assert.equal(limited.continuityTasks.length, 2);

      // Invalid limits are rejected, same as before.
      assert.throws(() => writer.getBriefTasks(-1), RangeError);
      assert.throws(() => writer.getBriefTasks(1.5), RangeError);
      assert.throws(() => writer.getBriefTasks(5001), RangeError);
    } finally {
      writer.close();
    }
  });

  it('reopens the warmed ledger and reads the same brief page', async () => {
    const root = ledgerRoot();
    const writer = await Ledger.open(root, { sessionId: 'warm-writer' });
    try {
      await writer.createTask('T-WARM-1', ['src/warm.ts'], 'Warm task');
      await writer.saveCheckpoint();
    } finally {
      writer.close();
    }

    const reader = await Ledger.open(root, { sessionId: 'warm-reader' });
    try {
      const page = reader.getBriefTasks(50);
      assert.equal(page.total, 1);
      assert.equal(page.tasks[0]!.id, 'T-WARM-1');
      assert.equal(page.tasks[0]!.status, 'todo');
      assert.equal(reader.listNotes().length, 0);
    } finally {
      reader.close();
    }
  });

  it('the checkpoint file is not rewritten by a read-only fast open', async () => {
    const root = ledgerRoot();
    const writer = await Ledger.open(root, { sessionId: 'ro-writer' });
    try {
      await writer.createTask('T-RO-1', ['src/ro.ts'], 'Read-only open task');
      await writer.saveCheckpoint();
    } finally {
      writer.close();
    }
    const before = readFileSync(join(root, '.ano', 'cache', 'views.checkpoint.json'));
    const reader = await Ledger.open(root, { sessionId: 'ro-reader' });
    try {
      assert.equal(reader.getBriefTasks(10).total, 1);
    } finally {
      reader.close();
    }
    assert.equal(readFileSync(join(root, '.ano', 'cache', 'views.checkpoint.json')).equals(before), true);
  });
});

describe('T-271 checkpoint helpers', () => {
  it('hashSegmentFiles workers do not inherit an incompatible eval input type', () => {
    const root = ledgerRoot();
    const contents = Array.from({ length: 32 }, (_, index) => `worker fixture ${index}\n`);
    const paths = contents.map((content, index) => {
      const path = join(root, `${index}.jsonl`);
      writeFileSync(path, content);
      return path;
    });
    const moduleUrl = new URL('../../src/ledger/checkpoint.ts', import.meta.url).href;
    const script = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { hashSegmentFiles } from ${JSON.stringify(moduleUrl)};
      // A correct worker path reads in worker threads, never this process.
      fs.readSync = () => { throw new Error('unexpected serial fallback'); };
      syncBuiltinESMExports();
      const hashes = await hashSegmentFiles(${JSON.stringify(paths)});
      process.stdout.write(JSON.stringify([...hashes.values()]));
    `;
    for (const args of [['--input-type=module'], ['--input-type', 'module']]) {
      const child = spawnSync(process.execPath, [...args, '--eval', script], {
        encoding: 'utf8', timeout: 30_000,
      });
      assert.equal(child.status, 0, child.stderr);
      assert.deepEqual(JSON.parse(child.stdout), contents.map((content) => createHash('sha256').update(content).digest('hex')));
    }
  });

  it('hashSegmentFiles settles exit-without-message and fail-closes on worker deadline', async () => {
    const root = ledgerRoot();
    const paths = Array.from({ length: 32 }, (_, index) => {
      const path = join(root, `exit-${index}.jsonl`);
      writeFileSync(path, `exit fixture ${index}\\n`);
      return path;
    });
    let terminated = 0;
    const exitWithoutMessage = (_source: string, _options: { eval: true; execArgv: string[]; workerData: { paths: string[] } }): HashWorkerLike => {
      const listeners = new Map<string, Array<(...args: never[]) => void>>();
      const worker = {
        once(event: 'message' | 'error' | 'exit', listener: (...args: never[]) => void) {
          const queue = listeners.get(event) ?? [];
          queue.push(listener);
          listeners.set(event, queue);
          if (event === 'exit') queueMicrotask(() => listener(0 as never));
          return worker;
        },
        async terminate() { terminated += 1; return 0; },
      };
      return worker;
    };
    const started = performance.now();
    const hashes = await hashSegmentFiles(paths, { workerFactory: exitWithoutMessage, timeoutMs: 250 });
    assert.ok(performance.now() - started < 2_000, 'exit-without-message must not hang');
    assert.equal(terminated, 0, 'already-exited workers need no termination');
    assert.equal(hashes.size, paths.length, 'missing worker result is fully rehashed serially');
    for (let index = 0; index < paths.length; index += 1) {
      assert.equal(hashes.get(index), createHash('sha256').update(readFileSync(paths[index]!)).digest('hex'));
    }

    let timeoutTerminated = 0;
    const neverSettles = (_source: string, _options: { eval: true; execArgv: string[]; workerData: { paths: string[] } }): HashWorkerLike => ({
      once() { return this; },
      async terminate() { timeoutTerminated += 1; return 1; },
    });
    const timeoutStarted = performance.now();
    await assert.rejects(hashSegmentFiles(paths, { workerFactory: neverSettles, timeoutMs: 25 }), /deadline/u);
    assert.ok(performance.now() - timeoutStarted < 2_000, 'worker deadline must settle promptly');
    assert.equal(timeoutTerminated, Math.min(8, availableParallelism(), paths.length), 'all timed-out workers are terminated');
  });

  it('hashSegmentFiles rejects partial and malformed worker maps and rehashes missing indexes', async () => {
    const root = ledgerRoot();
    const paths = Array.from({ length: 32 }, (_, index) => {
      const path = join(root, `partial-${index}.jsonl`);
      writeFileSync(path, `partial fixture ${index}\\n`);
      return path;
    });
    const workerFactory = (_source: string, options: { eval: true; execArgv: string[]; workerData: { paths: string[] } }): HashWorkerLike => {
      const workerIndex = Number(options.workerData.paths[0]?.match(/partial-(\d+)/u)?.[1] ?? 0);
      const listeners = new Map<string, Array<(...args: never[]) => void>>();
      const worker = {
        once(event: 'message' | 'error' | 'exit', listener: (...args: never[]) => void) {
          const queue = listeners.get(event) ?? [];
          queue.push(listener);
          listeners.set(event, queue);
          if (event === 'message') queueMicrotask(() => listener((workerIndex === 0 ? new Map([[0, 'bad']]) : new Map()) as never));
          if (event === 'exit') queueMicrotask(() => listener(0 as never));
          return worker;
        },
        async terminate() { return 0; },
      };
      return worker;
    };
    const hashes = await hashSegmentFiles(paths, { workerFactory, timeoutMs: 250 });
    assert.equal(hashes.size, paths.length);
    for (let index = 0; index < paths.length; index += 1) {
      assert.equal(hashes.get(index), createHash('sha256').update(readFileSync(paths[index]!)).digest('hex'));
    }
    assert.deepEqual([...hashes.keys()], paths.map((_, index) => index));
  });

  it('hashSegmentFiles handles empty and tiny sets on the calling thread', async () => {
    assert.deepEqual(await hashSegmentFiles([]), new Map());
    // Below PARALLEL_HASH_MIN_FILES the pool is skipped entirely: serial hashing
    // on the calling thread must still return correct digests.
    const root = ledgerRoot();
    const ledgerDir = await seedManySegments(root, 1, 1);
    const paths = listSegmentFiles(ledgerDir).map((name) => join(ledgerDir, name));
    const hashes = await hashSegmentFiles(paths);
    for (let index = 0; index < paths.length; index += 1) {
      const hash = createHash('sha256');
      const fd = openSync(paths[index]!, 'r');
      const buf = Buffer.allocUnsafe(4096);
      try {
        let length: number;
        while ((length = readSync(fd, buf, 0, buf.length, null)) !== 0) hash.update(buf.subarray(0, length));
      } finally { closeSync(fd); }
      assert.equal(hashes.get(index), hash.digest('hex'));
    }
  });

  it('hashSegmentFiles rejects a missing file instead of reporting a digest', async () => {
    await assert.rejects(hashSegmentFiles(['definitely-missing.jsonl']), /ENOENT|no such file/i);
  });

  it('writeLedgerCheckpoint still refuses an invalid seal', () => {
    const root = ledgerRoot();
    const body = {
      version: 1 as const,
      viewDigest: '0'.repeat(64),
      totalEvents: 0,
      lastSeq: 0,
      segments: [],
      createdAt: '2026-12-14T00:00:00.000Z',
    };
    assert.throws(
      () => writeLedgerCheckpoint(join(root, '.ano', 'cache', 'views.checkpoint.json'), { ...body, sealSha256: 'f'.repeat(64) }),
      /seal/i,
    );
  });
});
