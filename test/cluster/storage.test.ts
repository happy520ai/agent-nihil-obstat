import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ClusterStorageError,
  FsBlockStorageIO,
  MemoryBlockStorageIO,
  RaftStorage,
  STORAGE_FILE_NAMES,
  type StorageClusterConfig,
  type StorageLogEntry,
} from '../../src/cluster/storage.ts';
import { onCleanup } from '../helpers/cleanup.ts';

const ALIGN = 4096;
const WAL_CAP = 64 * 1024; // 16 x 4 KiB blocks
const SNAP_CAP = 32 * 1024;
const INIT_CFG: StorageClusterConfig = { voters: ['n1', 'n2', 'n3'], oldVoters: null, learners: ['pc1'] };

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function initMem(opts?: { alignmentBytes?: number; walCapacityBytes?: number; snapshotCapacityBytes?: number }): {
  io: MemoryBlockStorageIO;
  storage: RaftStorage;
} {
  const io = new MemoryBlockStorageIO();
  const storage = RaftStorage.initialize(io, {
    clusterId: 'cluster-1',
    nodeId: 'n1',
    initialConfig: INIT_CFG,
    alignmentBytes: opts?.alignmentBytes ?? ALIGN,
    walCapacityBytes: opts?.walCapacityBytes ?? WAL_CAP,
    snapshotCapacityBytes: opts?.snapshotCapacityBytes ?? SNAP_CAP,
  });
  return { io, storage };
}

test('real disk FsBlockStorageIO: fixed preallocated files, zero runtime create/rename/resize, full reopen roundtrip', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ano-raft-storage-'));
  onCleanup(t, () => rmSync(dir, { recursive: true, force: true }));

  const io = new FsBlockStorageIO(dir);
  const st = RaftStorage.initialize(io, {
    clusterId: 'prod-c1',
    nodeId: 'n1',
    initialConfig: INIT_CFG,
    alignmentBytes: ALIGN,
    walCapacityBytes: WAL_CAP,
    snapshotCapacityBytes: SNAP_CAP,
    physicalSectorSizeBytes: 4096,
  });
  onCleanup(t, () => st.close());

  const filesAfterInit = readdirSync(dir).sort();
  assert.deepEqual(filesAfterInit, [...STORAGE_FILE_NAMES].sort());
  const sizesBefore = new Map(filesAfterInit.map((f) => [f, statSync(join(dir, f)).size]));
  assert.equal(sizesBefore.get('node-identity.bin'), ALIGN);
  assert.equal(sizesBefore.get('hardstate.bin'), 4 * ALIGN);
  assert.equal(sizesBefore.get('wal-meta.bin'), 4 * ALIGN);
  assert.equal(sizesBefore.get('snapshot-meta.bin'), 4 * ALIGN);
  assert.equal(sizesBefore.get('wal-a.bin'), WAL_CAP);
  assert.equal(sizesBefore.get('wal-b.bin'), WAL_CAP);
  assert.equal(sizesBefore.get('snapshot-a.bin'), SNAP_CAP);
  assert.equal(sizesBefore.get('snapshot-b.bin'), SNAP_CAP);

  // Runtime operations: HardState, WAL append (command/noop/config), truncate, re-append, snapshot publish
  st.persistHardState({ currentTerm: 1, votedFor: 'n1' });
  const entries: StorageLogEntry[] = [
    { index: 1, term: 1, kind: 'noop' },
    { index: 2, term: 1, kind: 'command', opId: 'op-1', payload: new Uint8Array([1, 2, 3, 4]) },
    { index: 3, term: 1, kind: 'config', config: { voters: ['n2', 'n3', 'n4'], oldVoters: ['n1', 'n2', 'n3'], learners: [] } },
  ];
  st.appendEntries(entries);
  st.truncateLog(2);
  st.persistHardState({ currentTerm: 2, votedFor: null });
  st.appendEntries([{ index: 3, term: 2, kind: 'command', opId: 'op-3b', payload: new Uint8Array([9, 8, 7]) }]);

  const snapPayload = new Uint8Array([10, 20, 30, 40, 50]);
  st.writeSnapshotChunk('tx-1', 0, snapPayload.subarray(0, 2));
  st.writeSnapshotChunk('tx-1', 2, snapPayload.subarray(2));
  st.publishSnapshot(
    'tx-1',
    {
      lastIncludedIndex: 2,
      lastIncludedTerm: 1,
      lastIncludedConfig: INIT_CFG,
      totalBytes: snapPayload.length,
      payloadSha256: sha256Hex(snapPayload),
    },
    [{ index: 3, term: 2, kind: 'command', opId: 'op-3b', payload: new Uint8Array([9, 8, 7]) }],
  );

  // Verify ZERO files created, renamed, deleted, or resized during runtime
  const filesAfterRun = readdirSync(dir).sort();
  assert.deepEqual(filesAfterRun, filesAfterInit);
  for (const f of filesAfterRun) {
    assert.equal(statSync(join(dir, f)).size, sizesBefore.get(f));
  }
  st.close();

  // Reopen from disk and verify full state & payload recovery
  const opened = RaftStorage.open(new FsBlockStorageIO(dir), { physicalSectorSizeBytes: 4096 });
  onCleanup(t, () => opened.storage.close());
  assert.equal(opened.recovery.identity.nodeId, 'n1');
  assert.deepEqual(opened.recovery.hardState, { currentTerm: 2, votedFor: null });
  assert.equal(opened.recovery.snapshotMeta.lastIncludedIndex, 2);
  assert.deepEqual(opened.storage.readActiveSnapshotPayload(), snapPayload);
  assert.equal(opened.recovery.entries.length, 1);
  assert.equal(opened.recovery.entries[0]!.index, 3);
  assert.equal(opened.recovery.entries[0]!.term, 2);
  assert.deepEqual(opened.recovery.repairedMetaFiles, []);
});

test('I5 alignment & startup fail-closed guards: sector size, missing file, partial re-init, and monotonicity', () => {
  const io = new MemoryBlockStorageIO();
  // Sector size > alignmentBytes rejected (I5)
  assert.throws(
    () => RaftStorage.initialize(io, {
      clusterId: 'c1',
      nodeId: 'n1',
      initialConfig: INIT_CFG,
      alignmentBytes: 4096,
      physicalSectorSizeBytes: 8192,
      walCapacityBytes: WAL_CAP,
      snapshotCapacityBytes: SNAP_CAP,
    }),
    (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_STORAGE_CONFIG_INVALID',
  );
  // Non-power-of-two alignment or too-small capacity rejected
  assert.throws(
    () => RaftStorage.initialize(io, { clusterId: 'c1', nodeId: 'n1', initialConfig: INIT_CFG, alignmentBytes: 3000 }),
    ClusterStorageError,
  );
  assert.throws(
    () => RaftStorage.initialize(io, { clusterId: 'c1', nodeId: 'n1', initialConfig: INIT_CFG, walCapacityBytes: 4096 }),
    ClusterStorageError,
  );
  assert.throws(
    () => RaftStorage.initialize(io, { clusterId: 'c1', nodeId: 'n1', initialConfig: INIT_CFG, walCapacityBytes: WAL_CAP, snapshotCapacityBytes: 100 }),
    ClusterStorageError,
  );
  assert.throws(
    () => RaftStorage.initialize(io, { clusterId: '', nodeId: 'n1', initialConfig: INIT_CFG, walCapacityBytes: WAL_CAP, snapshotCapacityBytes: SNAP_CAP }),
    ClusterStorageError,
  );

  // Initialize cleanly, then verify zero runtime create calls and re-init refusal
  const { io: io2, storage } = initMem();
  const createsAfterInit = io2.runtimeCreateCalls;
  assert.equal(createsAfterInit, STORAGE_FILE_NAMES.length);
  storage.persistHardState({ currentTerm: 2, votedFor: 'n1' });
  assert.equal(io2.runtimeCreateCalls, createsAfterInit); // ZERO runtime file creations!

  // HardState monotonicity & double-vote guard
  assert.throws(() => storage.persistHardState({ currentTerm: 1, votedFor: null }), ClusterStorageError);
  assert.throws(() => storage.persistHardState({ currentTerm: 2, votedFor: 'n2' }), ClusterStorageError);
  // Entry term > HardState term refused (HardState-before-WAL hard ordering)
  assert.throws(
    () => storage.appendEntries([{ index: 1, term: 3, kind: 'noop' }]),
    (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
  );
  storage.close();

  // Re-init on existing directory refused fail-closed
  assert.throws(
    () => RaftStorage.initialize(io2, { clusterId: 'c1', nodeId: 'n1', initialConfig: INIT_CFG, walCapacityBytes: WAL_CAP, snapshotCapacityBytes: SNAP_CAP }),
    (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
  );

  // Open rejects larger physicalSectorSizeBytes (I5)
  assert.throws(
    () => RaftStorage.open(io2, { physicalSectorSizeBytes: 8192 }),
    (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_STORAGE_CONFIG_INVALID',
  );

  // Missing required file fails closed (I5: never recreate with same node_id)
  io2.removeFile('wal-b.bin');
  assert.throws(
    () => RaftStorage.open(io2),
    (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
  );
});

test('R3 / CE-8: universal 2x2 dual-pair recovery matrix across hardstate.bin, wal-meta.bin, and snapshot-meta.bin', () => {
  // 1. Step 1 torn (X0 corrupt, X1 = gPrev-1) -> provably unacknowledged -> safely recovers gPrev & repairs X0
  {
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 1, votedFor: 'n1' }); // gen 2 -> Pair B
    // Intercept next write to Pair A X0 (offset 0) to tear half the block and throw EIO before fsync
    let intercepted = false;
    io.setWriteInterceptor((file, offset, data) => {
      if (file === 'hardstate.bin' && offset === 0 && !intercepted) {
        intercepted = true;
        // Write torn half-block directly to durable to simulate torn sector on power loss
        const torn = new Uint8Array(data.length);
        torn.set(data.subarray(0, 128), 0);
        io.corruptBytes('hardstate.bin', 0, torn);
        return 'throw_eio';
      }
      return data;
    });
    assert.throws(() => storage.persistHardState({ currentTerm: 2, votedFor: 'n2' }), ClusterStorageError);
    io.setWriteInterceptor(null);
    storage.close();

    const reopened = RaftStorage.open(io);
    assert.deepEqual(reopened.recovery.hardState, { currentTerm: 1, votedFor: 'n1' });
    assert.deepEqual(reopened.recovery.repairedMetaFiles, ['hardstate.bin']);
    reopened.storage.close();
  }

  // 2. Step 2 interrupted / torn (X0 = gNext intact, X1 = gOld or corrupt) -> rolls forward to gNext (NEVER rolls back!)
  {
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 1, votedFor: 'n1' }); // gen 2 -> Pair B
    // Let Step 1 (Pair A X0 @ offset 0) fsync cleanly, then tear Step 2 (Pair A X1 @ offset 4096)
    io.setWriteInterceptor((file, offset, data) => {
      if (file === 'hardstate.bin' && offset === ALIGN) {
        const torn = new Uint8Array(data.length);
        torn.set(data.subarray(0, 64), 0);
        io.corruptBytes('hardstate.bin', ALIGN, torn);
        return 'throw_eio';
      }
      return data;
    });
    assert.throws(() => storage.persistHardState({ currentTerm: 2, votedFor: 'n2' }), ClusterStorageError);
    io.setWriteInterceptor(null);
    storage.close();

    const reopened = RaftStorage.open(io);
    assert.deepEqual(reopened.recovery.hardState, { currentTerm: 2, votedFor: 'n2' });
    assert.deepEqual(reopened.recovery.repairedMetaFiles, ['hardstate.bin']);
    reopened.storage.close();
  }

  // 3. CE-8: Post-ack single-sector media corruption on X0 of latest committed pair (X0 corrupt, X1 = gNext) ->
  //    MUST FAIL-STOP CLUSTER_CORRUPT_STORAGE on ALL THREE meta files (NEVER roll back to gPrev!)
  for (const metaFile of ['hardstate.bin', 'wal-meta.bin', 'snapshot-meta.bin'] as const) {
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 2, votedFor: 'n1' });
    storage.appendEntries([{ index: 1, term: 2, kind: 'noop' }]);
    const payload = new Uint8Array([5, 6, 7]);
    storage.writeSnapshotChunk('s1', 0, payload);
    storage.publishSnapshot(
      's1',
      {
        lastIncludedIndex: 1,
        lastIncludedTerm: 2,
        lastIncludedConfig: INIT_CFG,
        totalBytes: payload.length,
        payloadSha256: sha256Hex(payload),
      },
      [],
    );
    storage.close();

    // Latest committed pair is Pair B (gen 2) for hardstate/snapshot-meta, or Pair A (gen 3) for wal-meta.
    // Find which pair holds the higher generation and corrupt its X0 slot!
    const bytes = io.readDurableBytes(metaFile);
    const genA = Number(new DataView(bytes.buffer).getBigUint64(8, true));
    const genB = Number(new DataView(bytes.buffer).getBigUint64(2 * ALIGN + 8, true));
    const latestX0Offset = genA > genB ? 0 : 2 * ALIGN;
    io.corruptBytes(metaFile, latestX0Offset + 24, Uint8Array.from([0xff, 0xff, 0xff]));

    assert.throws(
      () => RaftStorage.open(io),
      (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
      `expected fail-stop on ${metaFile} X0 media corruption`,
    );
  }

  // 4. CE-8: Dual-slot corruption, older-pair corruption, and read EIO -> MUST FAIL-STOP!
  {
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 1, votedFor: 'n1' }); // gen 2 -> Pair B; Pair A is gen 1 (older)
    storage.close();
    // Corrupt older pair A1 -> fail-stop
    io.corruptBytes('hardstate.bin', ALIGN + 30, Uint8Array.from([0xaa]));
    assert.throws(
      () => RaftStorage.open(io),
      (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
    );
  }
  {
    const { io, storage } = initMem();
    storage.close();
    io.setReadEio('wal-meta.bin', true);
    assert.throws(
      () => RaftStorage.open(io),
      (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
    );
  }
});

test('B6 / CE-5: torn/unsealed WAL tail ignored cleanly vs mid-log corruption fail-stop, cross-truncation chain & WAL_FULL', () => {
  // 1. Torn unsealed WAL write (power loss after WAL write, BEFORE wal-meta update) -> safely ignored!
  const { io, storage } = initMem();
  storage.persistHardState({ currentTerm: 2, votedFor: 'n1' });
  storage.appendEntries([
    { index: 1, term: 1, kind: 'noop' },
    { index: 2, term: 2, kind: 'command', opId: 'op-2', payload: new Uint8Array([11, 22]) },
  ]);

  // Simulate crash during Step 1 of appending entry 3: half-written bytes land at sealedEndOffset (8192),
  // wal-meta NEVER updated!
  io.corruptBytes('wal-a.bin', 2 * ALIGN, Uint8Array.from([0x41, 0x4e, 0x57, 0x4c, 0xde, 0xad, 0xbe, 0xef]));
  storage.close();

  const rec1 = RaftStorage.open(io);
  assert.equal(rec1.recovery.unsealedTailDetected, true);
  assert.equal(rec1.recovery.entries.length, 2);
  assert.equal(rec1.recovery.walMeta.sealedLastIndex, 2);

  // Appending entry 3 cleanly overwrites the unsealed tail and succeeds!
  rec1.storage.appendEntries([{ index: 3, term: 2, kind: 'command', opId: 'op-3', payload: new Uint8Array([33]) }]);

  // 2. Cross-truncation verification (CE-5): truncate 3 -> 1, re-append 2' under truncationGen=1, reopen verifies chain
  rec1.storage.truncateLog(1);
  rec1.storage.appendEntries([{ index: 2, term: 2, kind: 'command', opId: 'op-2b', payload: new Uint8Array([44, 55]) }]);
  rec1.storage.close();

  const rec2 = RaftStorage.open(io);
  assert.equal(rec2.recovery.walMeta.truncationGen, 1);
  assert.equal(rec2.recovery.entries.length, 2);
  assert.equal((rec2.recovery.entries[1] as Extract<StorageLogEntry, { kind: 'command' }>).opId, 'op-2b');
  rec2.storage.close();

  // 3. Mid-log corruption INSIDE [0, sealedEndOffset) (even in surviving pre-truncation prefix entry 1!) -> FAIL-STOP!
  io.corruptBytes('wal-a.bin', 80, Uint8Array.from([0x55]));
  assert.throws(
    () => RaftStorage.open(io),
    (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
  );

  // 4. WAL capacity backpressure (CLUSTER_WAL_FULL) never corrupts existing sealed entries
  const small = initMem({ walCapacityBytes: 2 * ALIGN }); // holds exactly 2 records
  small.storage.persistHardState({ currentTerm: 1, votedFor: null });
  small.storage.appendEntries([
    { index: 1, term: 1, kind: 'noop' },
    { index: 2, term: 1, kind: 'noop' },
  ]);
  assert.throws(
    () => small.storage.appendEntries([{ index: 3, term: 1, kind: 'noop' }]),
    (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_WAL_FULL',
  );
  small.storage.close();
  const smallReopen = RaftStorage.open(small.io);
  assert.equal(smallReopen.recovery.entries.length, 2);
  smallReopen.storage.close();
});

test('B4 / B6: Phase A -> Phase B snapshot/WAL crash reconciliation (matching suffix retained; divergent fork discarded) & cross-file term check', () => {
  // 1. Crash between Phase A and Phase B with MATCHING pivot term -> suffix retained cleanly on reopen!
  {
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 2, votedFor: 'n1' });
    storage.appendEntries([
      { index: 1, term: 1, kind: 'noop' },
      { index: 2, term: 2, kind: 'noop' },
      { index: 3, term: 2, kind: 'config', config: { voters: ['n2', 'n3', 'n4'], oldVoters: ['n1', 'n2', 'n3'], learners: [] } },
    ]);
    const snapBytes = new Uint8Array([1, 2, 3, 4]);
    storage.writeSnapshotChunk('pab-1', 0, snapBytes);
    storage.publishSnapshot(
      'pab-1',
      {
        lastIncludedIndex: 2,
        lastIncludedTerm: 2,
        lastIncludedConfig: INIT_CFG,
        totalBytes: snapBytes.length,
        payloadSha256: sha256Hex(snapBytes),
      },
      [{ index: 3, term: 2, kind: 'config', config: { voters: ['n2', 'n3', 'n4'], oldVoters: ['n1', 'n2', 'n3'], learners: [] } }],
      { stopAfterPhaseAForTest: true },
    );
    storage.close();

    const rec = RaftStorage.open(io);
    assert.equal(rec.recovery.reconciledSnapshotWalSwitch, true);
    assert.equal(rec.recovery.snapshotMeta.lastIncludedIndex, 2);
    assert.equal(rec.recovery.walMeta.baseIndex, 2);
    assert.equal(rec.recovery.walMeta.activeWalSlot, 1);
    assert.equal(rec.recovery.entries.length, 1);
    assert.equal(rec.recovery.entries[0]!.index, 3);
    assert.equal(rec.recovery.entries[0]!.kind, 'config');
    rec.storage.close();
  }

  // 2. Crash between Phase A and Phase B with DIVERGENT pivot term -> divergent suffix MUST BE DISCARDED!
  {
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 2, votedFor: 'n1' });
    storage.appendEntries([
      { index: 1, term: 1, kind: 'noop' },
      { index: 2, term: 1, kind: 'noop' }, // term 1 != snapshot lastIncludedTerm 2!
      { index: 3, term: 1, kind: 'command', opId: 'stale-fork', payload: new Uint8Array([9]) },
    ]);
    const snapBytes = new Uint8Array([9, 9]);
    storage.writeSnapshotChunk('pab-2', 0, snapBytes);
    storage.publishSnapshot(
      'pab-2',
      {
        lastIncludedIndex: 2,
        lastIncludedTerm: 2,
        lastIncludedConfig: INIT_CFG,
        totalBytes: snapBytes.length,
        payloadSha256: sha256Hex(snapBytes),
      },
      [],
      { stopAfterPhaseAForTest: true },
    );
    storage.close();

    const rec = RaftStorage.open(io);
    assert.equal(rec.recovery.reconciledSnapshotWalSwitch, true);
    assert.equal(rec.recovery.entries.length, 0); // Divergent fork entry 3 discarded!
    assert.equal(rec.recovery.walMeta.baseIndex, 2);
    assert.equal(rec.recovery.walMeta.sealedLastIndex, 2);
    rec.storage.close();
  }

  // 3. Corrupt snapshot payload SHA-256 on open -> fail-stop CLUSTER_CORRUPT_STORAGE
  {
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 1, votedFor: null });
    const snapBytes = new Uint8Array([7, 7, 7, 7]);
    storage.writeSnapshotChunk('bad-snap', 0, snapBytes);
    storage.publishSnapshot(
      'bad-snap',
      {
        lastIncludedIndex: 1,
        lastIncludedTerm: 1,
        lastIncludedConfig: INIT_CFG,
        totalBytes: snapBytes.length,
        payloadSha256: sha256Hex(snapBytes),
      },
      [],
    );
    const activeSnapFile = storage.snapshotMeta.activeSnapshotSlot === 0 ? 'snapshot-a.bin' : 'snapshot-b.bin';
    storage.close();

    io.corruptBytes(activeSnapFile, 1, Uint8Array.from([0x00]));
    assert.throws(
      () => RaftStorage.open(io),
      (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
    );
  }

  // 4. Snapshot staging validation errors & abortSnapshotStage
  {
    const { storage } = initMem({ snapshotCapacityBytes: ALIGN });
    storage.persistHardState({ currentTerm: 1, votedFor: null });
    assert.throws(() => storage.writeSnapshotChunk('no-zero', 4, new Uint8Array([1])), ClusterStorageError);
    assert.throws(() => storage.writeSnapshotChunk('too-big', 0, new Uint8Array(ALIGN + 1)), (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_SNAPSHOT_TOO_LARGE');
    storage.writeSnapshotChunk('tx-bad-sha', 0, new Uint8Array([1, 2]));
    assert.throws(
      () => storage.publishSnapshot(
        'tx-bad-sha',
        { lastIncludedIndex: 1, lastIncludedTerm: 1, lastIncludedConfig: INIT_CFG, totalBytes: 2, payloadSha256: 'f'.repeat(64) },
        [],
      ),
      ClusterStorageError,
    );
    // Term > HardState term rejected
    storage.writeSnapshotChunk('tx-hi-term', 0, new Uint8Array([1]));
    assert.throws(
      () => storage.publishSnapshot(
        'tx-hi-term',
        { lastIncludedIndex: 1, lastIncludedTerm: 9, lastIncludedConfig: INIT_CFG, totalBytes: 1, payloadSha256: sha256Hex(new Uint8Array([1])) },
        [],
      ),
      ClusterStorageError,
    );
    storage.abortSnapshotStage();
    assert.throws(() => storage.finalizeSnapshotStage('tx-hi-term', 1), ClusterStorageError);
    storage.close();
  }
});

test('fault matrix & power-loss coverage: un-fsynced write loss, write EIO, corrupt identity/WAL headers, cross-file contradictions & closed guards', (t) => {
  // 1. simulatePowerLoss drops un-fsynced writes while preserving fsynced bytes
  {
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 1, votedFor: 'n1' });
    // Direct un-fsynced write to wal-a disappears after power loss
    const rawHandle = io.openExisting('wal-a.bin');
    rawHandle.writeAt(0, Uint8Array.from([1, 2, 3, 4]));
    io.simulatePowerLoss();
    assert.deepEqual(rawHandle.readAt(0, 4), Uint8Array.from([0, 0, 0, 0]));
    storage.close();
  }

  // 2. Write EIO & FsBlockHandle bounds/closed guards
  {
    const { io, storage } = initMem();
    io.setWriteEio('hardstate.bin', true);
    assert.throws(() => storage.persistHardState({ currentTerm: 1, votedFor: null }), ClusterStorageError);
    io.setWriteEio('hardstate.bin', false);
    assert.deepEqual(storage.entries, []);
    assert.deepEqual(storage.readActiveSnapshotPayload(), new Uint8Array(0));
    assert.equal(storage.identity.nodeId, 'n1');
    assert.deepEqual(storage.hardState, { currentTerm: 0, votedFor: null });
    // Empty appendEntries is a no-op
    assert.equal(storage.appendEntries([]).sealedLastIndex, 0);
    // Non-contiguous append & invalid truncate bounds & invalid term rejected
    assert.throws(() => storage.persistHardState({ currentTerm: -1, votedFor: null }), ClusterStorageError);
    assert.throws(() => storage.appendEntries([{ index: 5, term: 0, kind: 'noop' }]), ClusterStorageError);
    assert.throws(() => storage.truncateLog(5), ClusterStorageError);
    storage.close();
    storage.close(); // idempotent close
    assert.throws(() => storage.persistHardState({ currentTerm: 1, votedFor: null }), ClusterStorageError);
  }

  // 3. FsBlockHandle OOB & post-close fail-closed
  {
    const dir = mkdtempSync(join(tmpdir(), 'ano-raft-fs-err-'));
    onCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
    const fio = new FsBlockStorageIO(dir);
    const h = fio.createPreallocated('node-identity.bin', ALIGN);
    assert.throws(() => h.readAt(-1, 4), ClusterStorageError);
    assert.throws(() => h.readAt(0, ALIGN + 1), ClusterStorageError);
    assert.throws(() => h.writeAt(-1, new Uint8Array(4)), ClusterStorageError);
    assert.throws(() => h.writeAt(ALIGN, new Uint8Array(4)), ClusterStorageError);
    h.close();
    assert.throws(() => h.readAt(0, 4), ClusterStorageError);
    assert.throws(() => h.writeAt(0, new Uint8Array(4)), ClusterStorageError);
    assert.throws(() => h.fsync(), ClusterStorageError);
  }

  // 4. Corrupt node-identity.bin & both metadata pairs damaged & generation gap !== 1
  {
    const { io, storage } = initMem();
    storage.close();
    io.corruptBytes('node-identity.bin', 24, Uint8Array.from([0xff, 0xee]));
    assert.throws(() => RaftStorage.open(io), (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE');
  }
  {
    const { io, storage } = initMem();
    storage.close();
    // Corrupt both Pair A (offset 0) and Pair B (offset 2*ALIGN) of hardstate.bin
    io.corruptBytes('hardstate.bin', 24, Uint8Array.from([0xff]));
    io.corruptBytes('hardstate.bin', 2 * ALIGN + 24, Uint8Array.from([0xff]));
    assert.throws(() => RaftStorage.open(io), (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE');
  }
  {
    // Clean Step 2 interruption without tear (X0=gNext intact, X1=gOld intact) -> rolls forward cleanly!
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 1, votedFor: 'n1' }); // gen 2 -> Pair B
    io.setWriteInterceptor((file, offset, data) => {
      if (file === 'hardstate.bin' && offset === ALIGN) return 'throw_eio'; // crash right before X1 write
      return data;
    });
    assert.throws(() => storage.persistHardState({ currentTerm: 2, votedFor: 'n2' }), ClusterStorageError);
    io.setWriteInterceptor(null);
    storage.close();
    const rec = RaftStorage.open(io);
    assert.deepEqual(rec.recovery.hardState, { currentTerm: 2, votedFor: 'n2' });
    assert.deepEqual(rec.recovery.repairedMetaFiles, ['hardstate.bin']);
    rec.storage.close();
  }

  // 5. Cross-file term contradiction (HardState term < WAL term) & WAL record internal field tampering
  {
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 3, votedFor: 'n1' });
    storage.appendEntries([{ index: 1, term: 3, kind: 'noop' }]);
    storage.close();
    // Swap hardstate.bin back to a fresh term=0 hardstate.bin (simulating stale backup restore!) -> MUST FAIL-STOP!
    const fresh = initMem();
    const oldHs = fresh.io.readDurableBytes('hardstate.bin');
    fresh.storage.close();
    io.corruptBytes('hardstate.bin', 0, oldHs);
    assert.throws(
      () => RaftStorage.open(io),
      (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
    );
  }

  // 6. WAL corrupt magic, corrupt version, corrupt epoch, broken prevRecordHash chain inside sealed region -> FAIL-STOP!
  const makeWalTamper = (mutate: (walBytes: Uint8Array) => void): void => {
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 2, votedFor: 'n1' });
    storage.appendEntries([
      { index: 1, term: 1, kind: 'noop' },
      { index: 2, term: 2, kind: 'command', opId: 'op-2', payload: new Uint8Array([1, 2, 3]) },
    ]);
    storage.close();
    const wal = io.readDurableBytes('wal-a.bin');
    mutate(wal);
    io.corruptBytes('wal-a.bin', 0, wal);
    assert.throws(
      () => RaftStorage.open(io),
      (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
    );
  };
  const rehashBlock = (wal: Uint8Array, blockOffset: number): void => {
    const digest = createHash('sha256').update(wal.subarray(blockOffset, blockOffset + ALIGN - 32)).digest();
    wal.set(digest, blockOffset + ALIGN - 32);
  };
  // Bad magic
  makeWalTamper((w) => { w[0] = 0x00; });
  // Bad version (even with recomputed block SHA-256!)
  makeWalTamper((w) => { new DataView(w.buffer).setUint16(4, 99, true); rehashBlock(w, 0); });
  // Bad walEpoch (with recomputed SHA-256)
  makeWalTamper((w) => { new DataView(w.buffer).setBigUint64(8, 99n, true); rehashBlock(w, 0); });
  // Bad truncationGen > meta.truncationGen (with recomputed SHA-256)
  makeWalTamper((w) => { new DataView(w.buffer).setBigUint64(16, 99n, true); rehashBlock(w, 0); });
  // Bad index discontinuity (with recomputed SHA-256)
  makeWalTamper((w) => { new DataView(w.buffer).setBigUint64(24, 99n, true); rehashBlock(w, 0); });
  // Broken prevRecordHash chain on record 2 (with recomputed SHA-256)
  makeWalTamper((w) => { w[ALIGN + 44] = (w[ALIGN + 44] ?? 0) ^ 0xff; rehashBlock(w, ALIGN); });
  // Non-zero padding byte (with recomputed SHA-256)
  makeWalTamper((w) => { w[ALIGN - 40] = 0x01; rehashBlock(w, 0); });
  // Record extending past sealedEndOffset (bodyLen inflated)
  makeWalTamper((w) => { new DataView(w.buffer).setUint32(40, ALIGN * 4, true); });
  // Corrupt command payload (opLen > bodyLen, with recomputed SHA-256)
  makeWalTamper((w) => { new DataView(w.buffer).setUint32(ALIGN + 76, 9999, true); rehashBlock(w, ALIGN); });
  // Bad kindCode=99 (with recomputed SHA-256)
  makeWalTamper((w) => { new DataView(w.buffer).setUint16(6, 99, true); rehashBlock(w, 0); });

  // 7. WAL baseIndex ahead of snapshotIndex fails closed; oversized snapshot totalBytes rejected
  {
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 1, votedFor: 'n1' });
    storage.appendEntries([{ index: 1, term: 1, kind: 'noop' }]);
    const snap = new Uint8Array([1, 2]);
    storage.writeSnapshotChunk('s', 0, snap);
    storage.publishSnapshot(
      's',
      { lastIncludedIndex: 1, lastIncludedTerm: 1, lastIncludedConfig: INIT_CFG, totalBytes: 2, payloadSha256: sha256Hex(snap) },
      [],
    );
    storage.close();
    // Overwrite snapshot-meta.bin with a fresh index=0 snapshot-meta while wal-meta has baseIndex=1 -> FAIL-STOP!
    const fresh = initMem();
    const zeroSnapMeta = fresh.io.readDurableBytes('snapshot-meta.bin');
    fresh.storage.close();
    io.corruptBytes('snapshot-meta.bin', 0, zeroSnapMeta);
    assert.throws(
      () => RaftStorage.open(io),
      (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
    );
  }
  {
    const { storage } = initMem({ snapshotCapacityBytes: ALIGN });
    storage.writeSnapshotChunk('ok', 0, new Uint8Array([1]));
    assert.throws(() => storage.finalizeSnapshotStage('ok', ALIGN + 1), (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_SNAPSHOT_TOO_LARGE');
    storage.close();
  }
});

test('deep defensive guards: meta slot corruption variants, read-back repair failure, file size mismatch, and snapshot suffix errors', () => {
  // Helper to re-sign a valid meta slot with arbitrary payload JSON or generation
  const writeSignedMetaSlot = (
    io: MemoryBlockStorageIO,
    file: 'node-identity.bin' | 'hardstate.bin' | 'wal-meta.bin' | 'snapshot-meta.bin',
    offset: number,
    magicStr: string,
    role: 0 | 1,
    gen: number,
    payloadJson: string,
  ): void => {
    const slot = new Uint8Array(ALIGN);
    const view = new DataView(slot.buffer);
    slot.set(Buffer.from(magicStr, 'ascii'), 0);
    view.setUint16(4, 1, true);
    view.setUint16(6, role, true);
    view.setBigUint64(8, BigInt(gen), true);
    const p = Buffer.from(payloadJson, 'utf8');
    view.setUint32(16, p.length, true);
    slot.set(p, 20);
    const digest = createHash('sha256').update(slot.subarray(0, ALIGN - 32)).digest();
    slot.set(digest, ALIGN - 32);
    io.corruptBytes(file, offset, slot);
  };

  // 1. MemoryBlockStorageIO bounds, missing file & fsync EIO
  {
    const mio = new MemoryBlockStorageIO();
    assert.throws(() => mio.openExisting('hardstate.bin'), ClusterStorageError);
    assert.throws(() => mio.corruptBytes('hardstate.bin', 0, new Uint8Array(1)));
    assert.throws(() => mio.readDurableBytes('hardstate.bin'));
    const h = mio.createPreallocated('hardstate.bin', ALIGN);
    assert.throws(() => h.readAt(0, ALIGN + 1), ClusterStorageError);
    assert.throws(() => h.writeAt(0, new Uint8Array(ALIGN + 1)), ClusterStorageError);
    mio.setWriteEio('hardstate.bin', true);
    assert.throws(() => h.fsync(), ClusterStorageError);
    mio.setWriteEio('hardstate.bin', false);
  }

  // 2. Meta generation gap !== 1 & intact gen 0 fail-stop & bad payload validators
  {
    const { io, storage } = initMem();
    storage.close();
    const hsJson = JSON.stringify({ currentTerm: 1, votedFor: null });
    writeSignedMetaSlot(io, 'hardstate.bin', 0, 'ANHS', 0, 5, hsJson);
    writeSignedMetaSlot(io, 'hardstate.bin', ALIGN, 'ANHS', 1, 5, hsJson);
    assert.throws(() => RaftStorage.open(io), (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE');
  }
  {
    // Both slots of Pair A valid at gen 0, Pair B corrupt -> intact pair gen < 1 -> fail-stop
    const { io, storage } = initMem();
    storage.close();
    io.corruptBytes('hardstate.bin', 0, Uint8Array.from([0x00, 0x00]));
    io.corruptBytes('hardstate.bin', ALIGN, Uint8Array.from([0x00, 0x00]));
    assert.throws(() => RaftStorage.open(io), ClusterStorageError);
  }
  {
    // Invalid payload schema inside signed meta slots (hardstate, wal-meta, snapshot-meta, identity)
    const { io, storage } = initMem();
    storage.close();
    writeSignedMetaSlot(io, 'node-identity.bin', 0, 'ANID', 0, 1, JSON.stringify({ formatVersion: 1, clusterId: '' }));
    assert.throws(() => RaftStorage.open(io), ClusterStorageError);
  }
  {
    const { io, storage } = initMem();
    storage.close();
    writeSignedMetaSlot(io, 'hardstate.bin', 0, 'ANHS', 0, 1, JSON.stringify({ currentTerm: -5, votedFor: null }));
    writeSignedMetaSlot(io, 'hardstate.bin', ALIGN, 'ANHS', 1, 1, JSON.stringify({ currentTerm: -5, votedFor: null }));
    assert.throws(() => RaftStorage.open(io), ClusterStorageError);
  }
  {
    const { io, storage } = initMem();
    storage.close();
    writeSignedMetaSlot(io, 'wal-meta.bin', 0, 'ANWM', 0, 1, JSON.stringify({ activeWalSlot: 9 }));
    writeSignedMetaSlot(io, 'wal-meta.bin', ALIGN, 'ANWM', 1, 1, JSON.stringify({ activeWalSlot: 9 }));
    assert.throws(() => RaftStorage.open(io), ClusterStorageError);
  }
  {
    const { io, storage } = initMem();
    storage.close();
    writeSignedMetaSlot(io, 'snapshot-meta.bin', 0, 'ANSM', 0, 1, JSON.stringify({ activeSnapshotSlot: 9 }));
    writeSignedMetaSlot(io, 'snapshot-meta.bin', ALIGN, 'ANSM', 1, 1, JSON.stringify({ activeSnapshotSlot: 9 }));
    assert.throws(() => RaftStorage.open(io), ClusterStorageError);
  }

  // 3. Read-back verify failure after Step-1 repair and Step-2 roll-forward
  {
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 1, votedFor: 'n1' }); // Pair B = gen 2, Pair A = gen 1
    storage.close();
    // Corrupt A0 (Step-1 torn -> repair writes A0), intercept repair write to corrupt bytes -> read-back verify fails!
    io.corruptBytes('hardstate.bin', 0, Uint8Array.from([0x00, 0x00]));
    io.setWriteInterceptor((file, offset, data) => {
      if (file === 'hardstate.bin' && offset === 0) return new Uint8Array(data.length);
      return data;
    });
    assert.throws(() => RaftStorage.open(io), ClusterStorageError);
    io.setWriteInterceptor(null);
  }
  {
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 1, votedFor: 'n1' }); // Pair B = gen 2
    io.setWriteInterceptor((file, offset, data) => {
      if (file === 'hardstate.bin' && offset === ALIGN) return 'throw_eio';
      return data;
    });
    assert.throws(() => storage.persistHardState({ currentTerm: 2, votedFor: 'n2' }), ClusterStorageError);
    storage.close();
    // Intercept Step-2 roll-forward write to A1 with corrupted zeros -> read-back verify fails!
    io.setWriteInterceptor((file, offset, data) => {
      if (file === 'hardstate.bin' && offset === ALIGN) return new Uint8Array(data.length);
      return data;
    });
    assert.throws(() => RaftStorage.open(io), ClusterStorageError);
    io.setWriteInterceptor(null);
  }

  // 4. File size mismatches (identity, hardstate, wal, snapshot) & wal-meta empty/tail mismatch
  {
    const { io, storage } = initMem();
    storage.close();
    io.createPreallocated('node-identity.bin', 100);
    assert.throws(() => RaftStorage.open(io), ClusterStorageError);
  }
  {
    const { io, storage } = initMem();
    storage.close();
    io.createPreallocated('hardstate.bin', 2 * ALIGN);
    assert.throws(() => RaftStorage.open(io), ClusterStorageError);
  }
  {
    const { io, storage } = initMem();
    storage.close();
    io.createPreallocated('wal-a.bin', ALIGN);
    assert.throws(() => RaftStorage.open(io), ClusterStorageError);
  }
  {
    const { io, storage } = initMem();
    storage.close();
    io.createPreallocated('snapshot-a.bin', ALIGN);
    assert.throws(() => RaftStorage.open(io), ClusterStorageError);
  }
  {
    // Empty WAL (sealedEndOffset=0) contradicting sealedLastIndex=5
    const { io, storage } = initMem();
    storage.close();
    const badWm = JSON.stringify({
      activeWalSlot: 0,
      walEpoch: 1,
      truncationGen: 0,
      baseIndex: 0,
      baseTerm: 0,
      sealedLastIndex: 5,
      sealedEndOffset: 0,
      sealedTailHash: '0'.repeat(64),
      lastKnownTerm: 0,
    });
    writeSignedMetaSlot(io, 'wal-meta.bin', 0, 'ANWM', 0, 1, badWm);
    writeSignedMetaSlot(io, 'wal-meta.bin', ALIGN, 'ANWM', 1, 1, badWm);
    assert.throws(() => RaftStorage.open(io), ClusterStorageError);
  }
  {
    // Snapshot meta totalBytes > snapshotCapacityBytes
    const { io, storage } = initMem();
    storage.close();
    const badSm = JSON.stringify({
      activeSnapshotSlot: 0,
      lastIncludedIndex: 1,
      lastIncludedTerm: 0,
      lastIncludedConfig: INIT_CFG,
      totalBytes: SNAP_CAP + 1024,
      payloadSha256: '0'.repeat(64),
    });
    writeSignedMetaSlot(io, 'snapshot-meta.bin', 0, 'ANSM', 0, 1, badSm);
    writeSignedMetaSlot(io, 'snapshot-meta.bin', ALIGN, 'ANSM', 1, 1, badSm);
    assert.throws(() => RaftStorage.open(io), ClusterStorageError);
  }

  // 5. publishSnapshot retainedSuffix index mismatch & WAL_FULL during switch
  {
    const { storage } = initMem({ walCapacityBytes: 2 * ALIGN });
    storage.persistHardState({ currentTerm: 1, votedFor: null });
    const p = new Uint8Array([1, 2]);
    storage.writeSnapshotChunk('s-bad-idx', 0, p);
    assert.throws(
      () => storage.publishSnapshot(
        's-bad-idx',
        { lastIncludedIndex: 1, lastIncludedTerm: 1, lastIncludedConfig: INIT_CFG, totalBytes: 2, payloadSha256: sha256Hex(p) },
        [{ index: 99, term: 1, kind: 'noop' }],
      ),
      ClusterStorageError,
    );
    storage.writeSnapshotChunk('s-full', 0, p);
    assert.throws(
      () => storage.publishSnapshot(
        's-full',
        { lastIncludedIndex: 1, lastIncludedTerm: 1, lastIncludedConfig: INIT_CFG, totalBytes: 2, payloadSha256: sha256Hex(p) },
        [
          { index: 2, term: 1, kind: 'noop' },
          { index: 3, term: 1, kind: 'noop' },
          { index: 4, term: 1, kind: 'noop' },
        ],
      ),
      (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_WAL_FULL',
    );
    storage.close();
  }
});


