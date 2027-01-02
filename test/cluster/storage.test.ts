import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ClusterStorageError,
  crc32c,
  FsBlockStorageIO,
  MemoryBlockStorageIO,
  RaftStorage,
  STORAGE_FILE_NAMES,
  walBaseHash,
  type StorageClusterConfig,
  type StorageLogEntry,
  type StorageSnapshotMetadata,
} from '../../src/cluster/storage.ts';
import { onCleanup } from '../helpers/cleanup.ts';

const ALIGN = 4096;
const WAL_CAP = 64 * 1024;
const SNAP_CAP = 32 * 1024;
const INIT_CFG: StorageClusterConfig = { voters: ['n1', 'n2', 'n3'], oldVoters: null, learners: ['pc1'] };
const ZERO_HASH = '0'.repeat(64);

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function makeSnapMeta(
  lastIncludedIndex: number,
  lastIncludedTerm: number,
  payload: Uint8Array,
  overrides?: Partial<StorageSnapshotMetadata>,
): StorageSnapshotMetadata {
  return {
    lastIncludedIndex,
    lastIncludedTerm,
    lastIncludedConfig: INIT_CFG,
    lastEventHash: sha256Hex(Buffer.from(`ev-${String(lastIncludedIndex)}`)),
    leaseClockMs: lastIncludedIndex * 1000,
    currentDedupEpoch: 1,
    totalBytes: payload.length,
    payloadSha256: sha256Hex(payload),
    ...overrides,
  };
}

function initMem(opts?: {
  alignmentBytes?: number;
  walCapacityBytes?: number;
  snapshotCapacityBytes?: number;
  physicalSectorSizeBytes?: number;
  allowVoting?: boolean;
}): {
  io: MemoryBlockStorageIO;
  storage: RaftStorage;
} {
  const io = new MemoryBlockStorageIO({ physicalSectorSizeBytes: opts?.physicalSectorSizeBytes ?? 4096 });
  const storage = RaftStorage.initialize(io, {
    clusterId: 'cluster-1',
    nodeId: 'n1',
    allowVoting: opts?.allowVoting ?? true,
    initialConfig: INIT_CFG,
    alignmentBytes: opts?.alignmentBytes ?? ALIGN,
    walCapacityBytes: opts?.walCapacityBytes ?? WAL_CAP,
    snapshotCapacityBytes: opts?.snapshotCapacityBytes ?? SNAP_CAP,
    ...(opts?.physicalSectorSizeBytes !== undefined ? { physicalSectorSizeBytes: opts.physicalSectorSizeBytes } : {}),
  });
  return { io, storage };
}

test('real disk FsBlockStorageIO: fixed preallocated files, identity written last, zero runtime create/rename/resize, single-writer lock & reopen', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ano-raft-storage-'));
  onCleanup(t, () => rmSync(dir, { recursive: true, force: true }));

  const io = new FsBlockStorageIO(dir);
  const st = RaftStorage.initialize(io, {
    clusterId: 'prod-c1',
    nodeId: 'n1',
    allowVoting: true,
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

  // I2: concurrent second open on the same directory MUST fail closed with CLUSTER_STORAGE_LOCKED!
  assert.throws(
    () => RaftStorage.open(new FsBlockStorageIO(dir), { persistedLastApplied: 0 }),
    (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_STORAGE_LOCKED',
  );

  // Runtime operations: HardState, WAL append (command/noop/config), truncate, re-append, snapshot publish
  st.persistHardState({ currentTerm: 1, votedFor: 'n1' });
  st.appendEntries([
    { index: 1, term: 1, kind: 'noop' },
    { index: 2, term: 1, kind: 'command', opId: 'op-1', payload: new Uint8Array([1, 2, 3, 4]) },
    { index: 3, term: 1, kind: 'config', config: { voters: ['n2', 'n3', 'n4'], oldVoters: ['n1', 'n2', 'n3'], learners: [] } },
  ]);
  st.truncateLog(2);
  st.persistHardState({ currentTerm: 2, votedFor: null });
  st.appendEntries([{ index: 3, term: 2, kind: 'command', opId: 'op-3b', payload: new Uint8Array([9, 8, 7]) }]);

  const snapPayload = new Uint8Array([10, 20, 30, 40, 50]);
  st.writeSnapshotChunk('tx-1', 0, snapPayload.subarray(0, 2));
  st.writeSnapshotChunk('tx-1', 2, snapPayload.subarray(2));
  const snapMeta = makeSnapMeta(2, 1, snapPayload, { leaseClockMs: 55_000, currentDedupEpoch: 3 });
  st.publishSnapshot('tx-1', snapMeta);

  // Verify ZERO files created, renamed, deleted, or resized during runtime
  const filesAfterRun = readdirSync(dir).sort();
  assert.deepEqual(filesAfterRun, filesAfterInit);
  for (const f of filesAfterRun) {
    assert.equal(statSync(join(dir, f)).size, sizesBefore.get(f));
  }
  st.close();

  // Reopen with expectedIdentity verification (B6) and R4 persistedLastApplied
  const opened = RaftStorage.open(new FsBlockStorageIO(dir), {
    persistedLastApplied: 2,
    expectedIdentity: { clusterId: 'prod-c1', nodeId: 'n1', allowVoting: true },
  });
  onCleanup(t, () => opened.storage.close());
  assert.equal(opened.recovery.identity.initComplete, true);
  assert.equal(opened.recovery.identity.physicalSectorSizeBytes, 4096);
  assert.deepEqual(opened.recovery.hardState, { currentTerm: 2, votedFor: null });
  assert.equal(opened.recovery.snapshotMeta.lastIncludedIndex, 2);
  assert.equal(opened.recovery.snapshotMeta.leaseClockMs, 55_000);
  assert.equal(opened.recovery.snapshotMeta.currentDedupEpoch, 3);
  assert.equal(opened.recovery.snapshotMeta.lastEventHash, snapMeta.lastEventHash);
  assert.deepEqual(opened.storage.readActiveSnapshotPayload(), snapPayload);
  // B2: publishSnapshot preserved matching suffix entry 3 automatically!
  assert.equal(opened.recovery.entries.length, 1);
  assert.equal(opened.recovery.entries[0]!.index, 3);
  // R4: initialCommitIndex = persistedLastApplied (2), NOT sealedLastIndex (3)!
  assert.equal(opened.recovery.initialCommitIndex, 2);
  assert.equal(opened.recovery.effectiveLastApplied, 2);
  assert.equal(opened.recovery.requiresStateMachineSnapshotRestore, false);
  assert.deepEqual(opened.recovery.repairedMetaFiles, []);
});

test('B1 regression: cross-file (maxHardStateTerm, maxHardStateGen) blocks stale HardState swap same-term double vote across append, truncate, and snapshot', () => {
  for (const op of ['append', 'truncate', 'snapshot'] as const) {
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 5, votedFor: null }); // gen 2
    const hsBeforeVote = io.readDurableBytes('hardstate.bin'); // valid {term:5, votedFor:null} at gen 2!
    if (op === 'truncate') {
      storage.appendEntries([{ index: 1, term: 5, kind: 'noop' }]);
    }
    // Vote for n2 in term 5 -> gen 3!
    storage.persistHardState({ currentTerm: 5, votedFor: 'n2' });
    if (op === 'append') {
      storage.appendEntries([{ index: 1, term: 5, kind: 'noop' }]);
    } else if (op === 'truncate') {
      storage.truncateLog(0);
    } else {
      const p = new Uint8Array([1, 2, 3]);
      storage.writeSnapshotChunk('s1', 0, p);
      storage.publishSnapshot('s1', makeSnapMeta(1, 5, p));
    }
    storage.close();

    // Swap hardstate.bin back to the earlier valid {term:5, votedFor:null} (gen 2 < evidence gen 3)!
    io.corruptBytes('hardstate.bin', 0, hsBeforeVote);
    assert.throws(
      () => RaftStorage.open(io, { persistedLastApplied: 0 }),
      (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
      `expected cross-file HardState gen regression halt after ${op}`,
    );
    assert.equal(io.totalOpenHandles, 0);
    assert.equal(io.isLocked, false);
  }
});

test('B2 & B3 regressions: unified snapshot suffix derivation, deep-copy buffer isolation, no snapshot regression, same-base term check & R4 lastApplied barrier', () => {
  // 1. B2: publishSnapshot automatically retains matching suffix [2, 3] AND isolates mutable caller Uint8Array
  const { io, storage } = initMem();
  storage.persistHardState({ currentTerm: 2, votedFor: 'n1' });
  const callerBuf = new Uint8Array([11, 22, 33]);
  storage.appendEntries([
    { index: 1, term: 1, kind: 'noop' },
    { index: 2, term: 2, kind: 'command', opId: 'op-2', payload: callerBuf },
    { index: 3, term: 2, kind: 'noop' },
  ]);
  // Mutate caller's buffer AFTER appendEntries -> MUST NOT corrupt storage!
  callerBuf[0] = 0xff;
  const exposed = storage.entries;
  ((exposed[1] as Extract<StorageLogEntry, { kind: 'command' }>).payload)[1] = 0xee;

  const snap1 = new Uint8Array([7, 8]);
  storage.writeSnapshotChunk('s1', 0, snap1);
  const pub = storage.publishSnapshot('s1', makeSnapMeta(1, 1, snap1));
  assert.equal(pub.walMeta.baseIndex, 1);
  assert.equal(pub.walMeta.sealedLastIndex, 3); // entries 2 and 3 preserved!
  const recoveredEntries = storage.entries;
  assert.equal(recoveredEntries.length, 2);
  assert.deepEqual((recoveredEntries[0] as Extract<StorageLogEntry, { kind: 'command' }>).payload, new Uint8Array([11, 22, 33]));

  // Mutating readActiveSnapshotPayload() output does NOT alter durable snapshot
  const readSnap = storage.readActiveSnapshotPayload();
  readSnap[0] = 0xaa;
  assert.deepEqual(storage.readActiveSnapshotPayload(), new Uint8Array([7, 8]));

  // 2. B3: snapshot index regression (1 -> 1 or 5 -> 2) MUST be rejected!
  storage.writeSnapshotChunk('s-high', 0, new Uint8Array([9]));
  storage.publishSnapshot('s-high', makeSnapMeta(5, 2, new Uint8Array([9])));
  storage.writeSnapshotChunk('s-reg', 0, new Uint8Array([4]));
  assert.throws(
    () => storage.publishSnapshot('s-reg', makeSnapMeta(2, 2, new Uint8Array([4]))),
    (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
  );
  storage.abortSnapshotStage();
  storage.close();

  // 3. B3 / R4: persistedLastApplied > sealedLastIndex MUST fail-stop; < snapshotIndex signals restore
  assert.throws(
    () => RaftStorage.open(io, { persistedLastApplied: 9 }),
    (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
  );
  const below = RaftStorage.open(io, { persistedLastApplied: 1 });
  assert.equal(below.recovery.requiresStateMachineSnapshotRestore, true);
  assert.equal(below.recovery.effectiveLastApplied, 5);
  assert.equal(below.recovery.initialCommitIndex, 5);
  below.storage.close();

  // 4. B3: same-base term contradiction (snapshotIndex === walMeta.baseIndex && baseTerm !== lastIncludedTerm) -> fail-stop
  {
    const { io: ioB, storage: stB } = initMem();
    stB.persistHardState({ currentTerm: 2, votedFor: null });
    stB.writeSnapshotChunk('sb', 0, new Uint8Array([1]));
    stB.publishSnapshot('sb', makeSnapMeta(2, 2, new Uint8Array([1])));
    stB.close();
    // Replace wal-meta with baseIndex=2, baseTerm=1 (mismatches snapshot lastIncludedTerm=2!)
    const { io: ioC, storage: stC } = initMem();
    stC.persistHardState({ currentTerm: 2, votedFor: null });
    stC.writeSnapshotChunk('sc', 0, new Uint8Array([1]));
    stC.publishSnapshot('sc', makeSnapMeta(2, 1, new Uint8Array([1])));
    const mismatchedWm = ioC.readDurableBytes('wal-meta.bin');
    stC.close();
    ioB.corruptBytes('wal-meta.bin', 0, mismatchedWm);
    assert.throws(
      () => RaftStorage.open(ioB, { persistedLastApplied: 2 }),
      (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
    );
  }
});

test('B4 & B5 regressions: Phase B EIO enters permanent faulted state (no lost acks), Phase A->B reconciliation via real EIO, and 3-phase recovery writes ZERO bytes on failure', () => {
  // 1. B4: Phase B EIO during publishSnapshot -> permanent #faulted state, handles closed, lock released,
  //    subsequent appendEntries refused, and reopen reconciles Phase A->B cleanly (BOTH matching & divergent)!
  for (const divergent of [false, true]) {
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 2, votedFor: 'n1' });
    storage.appendEntries([
      { index: 1, term: 1, kind: 'noop' },
      { index: 2, term: divergent ? 1 : 2, kind: 'noop' },
      { index: 3, term: 2, kind: 'command', opId: 'tail-3', payload: new Uint8Array([5, 6]) },
    ]);
    const snap = new Uint8Array([1, 2, 3]);
    storage.writeSnapshotChunk('pab', 0, snap);
    // Inject EIO on wal-b.bin (Phase B!) — zero test-only hooks in production API!
    io.setWriteEio('wal-b.bin', true);
    assert.throws(
      () => storage.publishSnapshot('pab', makeSnapMeta(2, 2, snap)),
      (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
    );
    io.setWriteEio('wal-b.bin', false);

    // Instance MUST be permanently faulted: refuses further writes even after EIO clears!
    assert.equal(storage.isFaulted, true);
    assert.equal(io.totalOpenHandles, 0);
    assert.equal(io.isLocked, false);
    assert.throws(
      () => storage.appendEntries([{ index: 4, term: 2, kind: 'noop' }]),
      (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
    );
    assert.throws(() => storage.persistHardState({ currentTerm: 3, votedFor: null }), ClusterStorageError);

    // Reopen cleanly finishes Phase B WAL switch using the exact same pivot rule
    const rec = RaftStorage.open(io, { persistedLastApplied: 2 });
    assert.equal(rec.recovery.reconciledSnapshotWalSwitch, true);
    assert.equal(rec.recovery.walMeta.baseIndex, 2);
    assert.equal(rec.recovery.walMeta.activeWalSlot, 1);
    assert.equal(rec.recovery.entries.length, divergent ? 0 : 1);
    if (!divergent) assert.equal(rec.recovery.entries[0]!.index, 3);
    rec.storage.close();
  }

  // 2. B5: 3-phase recovery writes ZERO bytes to wal-meta.bin when WAL integrity fails!
  {
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 2, votedFor: 'n1' });
    // Intercept Step 2 of wal-meta write so wal-meta has a valid Step-2 roll-forward candidate (X0=gen2, X1=gen0)
    io.setWriteInterceptor((file, offset, data) => {
      if (file === 'wal-meta.bin' && offset === 3 * ALIGN) return 'throw_eio';
      return data;
    });
    assert.throws(() => storage.appendEntries([{ index: 1, term: 2, kind: 'noop' }]), ClusterStorageError);
    io.setWriteInterceptor(null);

    // Corrupt a byte inside WAL entry 1 BEFORE opening!
    io.corruptBytes('wal-a.bin', 90, Uint8Array.from([0x77]));
    const walMetaBeforeOpen = io.readDurableBytes('wal-meta.bin');
    const writesBefore = io.writeCalls;

    assert.throws(
      () => RaftStorage.open(io, { persistedLastApplied: 0 }),
      (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
    );
    // ZERO writes occurred during failed open() — wal-meta.bin is bit-for-bit untouched!
    assert.equal(io.writeCalls, writesBefore);
    assert.deepEqual(io.readDurableBytes('wal-meta.bin'), walMetaBeforeOpen);
    assert.equal(io.totalOpenHandles, 0);
  }
});

test('B6 & I1-I5 regressions: sector checks, identity-last init, POSIX dir fsync propagation, FD leak check, pre-write numeric checks, CRC32C, walBaseHash, keepIndex no-op & contiguous snapshot chunks', (t) => {
  // 1. B6: invalid sector sizes (-1, 0, 3000, 8192 > 4096) rejected at init and open
  for (const badSector of [-1, 0, 3000, 8192]) {
    assert.throws(
      () => initMem({ physicalSectorSizeBytes: badSector }),
      (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_STORAGE_CONFIG_INVALID',
    );
  }
  const { io: ioSec, storage: stSec } = initMem();
  stSec.close();
  assert.throws(
    () => RaftStorage.open(ioSec, { persistedLastApplied: 0, physicalSectorSizeBytes: -1 }),
    (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_STORAGE_CONFIG_INVALID',
  );
  assert.throws(
    () => RaftStorage.open(ioSec, { persistedLastApplied: 0, physicalSectorSizeBytes: 8192 }),
    (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_STORAGE_CONFIG_INVALID',
  );

  // B6: expectedIdentity mismatch rejected fail-closed
  assert.throws(
    () => RaftStorage.open(ioSec, { persistedLastApplied: 0, expectedIdentity: { clusterId: 'wrong', nodeId: 'n1' } }),
    (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
  );

  // B6: crash before node-identity.bin written -> open() refuses partial dir AND zero leaked handles (I1)
  {
    const ioPartial = new MemoryBlockStorageIO();
    ioPartial.setWriteInterceptor((file, _off, data) => (file === 'node-identity.bin' ? 'throw_eio' : data));
    assert.throws(
      () => RaftStorage.initialize(ioPartial, {
        clusterId: 'c1',
        nodeId: 'n1',
        initialConfig: INIT_CFG,
        walCapacityBytes: WAL_CAP,
        snapshotCapacityBytes: SNAP_CAP,
      }),
      ClusterStorageError,
    );
    assert.equal(ioPartial.totalOpenHandles, 0);
    assert.equal(ioPartial.isLocked, false);
    ioPartial.setWriteInterceptor(null);
    assert.throws(() => RaftStorage.open(ioPartial, { persistedLastApplied: 0 }), ClusterStorageError);
    assert.equal(ioPartial.totalOpenHandles, 0);
  }

  // B6: POSIX directory fsync error propagation (simulated on nonexistent dir with platformForTest='linux')
  {
    const missingDir = join(tmpdir(), `ano-nonexistent-posix-${String(Date.now())}`);
    const posixIo = new FsBlockStorageIO(missingDir, { platformForTest: 'linux', physicalSectorSizeBytes: 4096 });
    assert.throws(() => posixIo.syncDirectoryInitOnly(), ClusterStorageError);
    const badFsSector = new FsBlockStorageIO(missingDir, { physicalSectorSizeBytes: -1 });
    assert.throws(() => badFsSector.detectPhysicalSectorSizeBytes(), ClusterStorageError);
  }

  // I2: MemoryBlockStorageIO single-writer lock prevents dual-instance double voting
  {
    const { io, storage } = initMem();
    assert.throws(
      () => RaftStorage.open(io, { persistedLastApplied: 0 }),
      (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_STORAGE_LOCKED',
    );
    storage.close();
  }

  // I3: pre-write numeric validation (truncateLog(0.5), NaN, invalid term) writes ZERO bytes!
  {
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 2, votedFor: 'n1' });
    storage.appendEntries([{ index: 1, term: 2, kind: 'noop' }]);
    const writesBefore = io.writeCalls;
    assert.throws(() => storage.truncateLog(0.5), (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_STORAGE_CONFIG_INVALID');
    assert.throws(() => storage.truncateLog(Number.NaN), (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_STORAGE_CONFIG_INVALID');
    assert.throws(() => storage.persistHardState({ currentTerm: 2.5, votedFor: null }), ClusterStorageError);
    assert.throws(() => storage.persistHardState({ currentTerm: 3, votedFor: '' }), ClusterStorageError);
    assert.equal(io.writeCalls, writesBefore);

    // I5: truncateLog(sealedLastIndex) is a clean no-op without bumping truncationGen or writing disk!
    const genBefore = storage.walMeta.truncationGen;
    const sameMeta = storage.truncateLog(1);
    assert.equal(sameMeta.truncationGen, genBefore);
    assert.equal(io.writeCalls, writesBefore);

    // I4: truncateLog(0) resets sealedTailHash to non-zero walBaseHash(0, 0)
    const emptyMeta = storage.truncateLog(0);
    assert.equal(emptyMeta.sealedTailHash, walBaseHash(0, 0));
    assert.notEqual(emptyMeta.sealedTailHash, ZERO_HASH);

    // I5: snapshot chunk contiguous offset enforcement (rejects skip, overlap, and mismatched totalBytes)
    storage.writeSnapshotChunk('chk', 0, new Uint8Array([1, 2]));
    assert.throws(() => storage.writeSnapshotChunk('chk', 4, new Uint8Array([3])), ClusterStorageError); // skip
    assert.throws(() => storage.writeSnapshotChunk('chk', 1, new Uint8Array([3])), ClusterStorageError); // overlap
    assert.throws(() => storage.finalizeSnapshotStage('chk', 4), ClusterStorageError); // stale residue length
    storage.abortSnapshotStage();
    storage.close();
  }

  // I4: CRC32C known standard check value ('123456789' -> 0xe3069283)
  assert.equal(crc32c(new TextEncoder().encode('123456789')), 0xe3069283);

  // Real FS handle cleanup + OOB + closed guards + cause preservation
  {
    const dir = mkdtempSync(join(tmpdir(), 'ano-raft-fs-err-'));
    onCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
    const fio = new FsBlockStorageIO(dir);
    const h = fio.createPreallocated('node-identity.bin', ALIGN);
    onCleanup(t, () => h.close());
    // Exclusive wx+ rejects duplicate create
    assert.throws(() => fio.createPreallocated('node-identity.bin', ALIGN), (e: unknown) => e instanceof ClusterStorageError && e.cause !== undefined);
    assert.throws(() => h.readAt(-1, 4), ClusterStorageError);
    assert.throws(() => h.writeAt(ALIGN, new Uint8Array(4)), ClusterStorageError);
    h.close();
    assert.throws(() => h.readAt(0, 4), ClusterStorageError);
    assert.throws(() => h.writeAt(0, new Uint8Array(4)), ClusterStorageError);
    assert.throws(() => h.fsync(), ClusterStorageError);
  }
});

test('I6 parameterized 2x2 crash & media-corruption matrix across all 3 authoritative meta files x both pairs + WAL CE-5', () => {
  // Parameterized over all 3 authoritative meta files x both target pairs (gen 2 = Pair B, gen 3 = Pair A)
  const metaFiles = ['hardstate.bin', 'wal-meta.bin', 'snapshot-meta.bin'] as const;

  const advanceTarget = (st: RaftStorage, metaFile: (typeof metaFiles)[number], step: number): void => {
    if (metaFile === 'hardstate.bin') {
      st.persistHardState({ currentTerm: step, votedFor: `n${String(step)}` });
    } else if (metaFile === 'wal-meta.bin') {
      if (st.hardState.currentTerm < step) st.persistHardState({ currentTerm: step, votedFor: null });
      st.appendEntries([{ index: step, term: step, kind: 'noop' }]);
    } else {
      if (st.hardState.currentTerm < step) st.persistHardState({ currentTerm: step, votedFor: null });
      const payload = new Uint8Array([step, step + 1]);
      st.writeSnapshotChunk(`s-${String(step)}`, 0, payload);
      st.publishSnapshot(`s-${String(step)}`, makeSnapMeta(step, step, payload));
    }
  };

  for (const metaFile of metaFiles) {
    for (const targetPair of ['PairB_gen2', 'PairA_gen3'] as const) {
      const setupToPrior = (): { io: MemoryBlockStorageIO; storage: RaftStorage; x0Off: number; x1Off: number; nextStep: number } => {
        const { io, storage } = initMem();
        if (targetPair === 'PairA_gen3') {
          advanceTarget(storage, metaFile, 1); // brings target meta to gen 2 (Pair B); next write targets Pair A (gen 3)
          return { io, storage, x0Off: 0, x1Off: ALIGN, nextStep: 2 };
        }
        return { io, storage, x0Off: 2 * ALIGN, x1Off: 3 * ALIGN, nextStep: 1 };
      };

      // Case 1: Step-1 torn (X0 torn, X1=gOld) -> recovers gPrev & repairs X0!
      {
        const { io, storage, x0Off, nextStep } = setupToPrior();
        let fired = false;
        io.setWriteInterceptor((file, offset, data) => {
          if (file === metaFile && offset === x0Off && !fired) {
            fired = true;
            const torn = new Uint8Array(data.length);
            torn.set(data.subarray(0, 64), 0);
            io.corruptBytes(metaFile, x0Off, torn);
            return 'throw_eio';
          }
          return data;
        });
        assert.throws(() => advanceTarget(storage, metaFile, nextStep), ClusterStorageError);
        io.setWriteInterceptor(null);
        const rec = RaftStorage.open(io, { persistedLastApplied: 0 });
        assert.ok(rec.recovery.repairedMetaFiles.includes(metaFile));
        rec.storage.close();
      }

      // Case 2: Step-2 interrupted (X0=gNext fsynced, X1 still gOld or torn) -> rolls forward to gNext!
      for (const tearX1 of [false, true]) {
        const { io, storage, x1Off, nextStep } = setupToPrior();
        io.setWriteInterceptor((file, offset, data) => {
          if (file === metaFile && offset === x1Off) {
            if (tearX1) {
              const torn = new Uint8Array(data.length);
              torn.set(data.subarray(0, 64), 0);
              io.corruptBytes(metaFile, x1Off, torn);
            }
            return 'throw_eio';
          }
          return data;
        });
        assert.throws(() => advanceTarget(storage, metaFile, nextStep), ClusterStorageError);
        io.setWriteInterceptor(null);
        const rec = RaftStorage.open(io, { persistedLastApplied: 0 });
        assert.ok(rec.recovery.repairedMetaFiles.includes(metaFile));
        rec.storage.close();
      }

      // Case 3: Post-ack X0 media corruption (X0 corrupt, X1=gNext) -> MUST FAIL-STOP!
      {
        const { io, storage, x0Off, nextStep } = setupToPrior();
        advanceTarget(storage, metaFile, nextStep);
        storage.close();
        io.corruptBytes(metaFile, x0Off + 28, Uint8Array.from([0xff, 0xaa]));
        assert.throws(
          () => RaftStorage.open(io, { persistedLastApplied: 0 }),
          (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
        );
      }

      // Case 4: Older-pair X1 corruption (impossible from any power loss) & dual-slot corruption -> MUST FAIL-STOP!
      {
        const { io, storage, x0Off, nextStep } = setupToPrior();
        advanceTarget(storage, metaFile, nextStep);
        storage.close();
        const olderOff = x0Off === 0 ? 2 * ALIGN : 0;
        io.corruptBytes(metaFile, olderOff + ALIGN + 28, Uint8Array.from([0xee]));
        assert.throws(
          () => RaftStorage.open(io, { persistedLastApplied: 0 }),
          (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
        );
      }
      {
        const { io, storage, x0Off, nextStep } = setupToPrior();
        advanceTarget(storage, metaFile, nextStep);
        storage.close();
        io.corruptBytes(metaFile, x0Off + 28, Uint8Array.from([0xdd]));
        io.corruptBytes(metaFile, x0Off + ALIGN + 28, Uint8Array.from([0xcc]));
        assert.throws(
          () => RaftStorage.open(io, { persistedLastApplied: 0 }),
          (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
        );
      }
    }
  }

  // CE-5: unsealed tail detected even 2 blocks past sealedEndOffset, safely ignored; mid-log corruption halts!
  {
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 2, votedFor: null });
    storage.appendEntries([{ index: 1, term: 2, kind: 'noop' }]);
    // Write out-of-order unsealed noise at block 3 (2 blocks past sealedEndOffset=4096)
    io.corruptBytes('wal-a.bin', 3 * ALIGN, Uint8Array.from([0x41, 0x4e, 0x57, 0x4c, 0xde, 0xad]));
    storage.close();
    const rec = RaftStorage.open(io, { persistedLastApplied: 0 });
    assert.equal(rec.recovery.unsealedTailDetected, true);
    assert.equal(rec.recovery.entries.length, 1);
    rec.storage.close();

    // Corrupt byte inside sealed entry 1 -> FAIL-STOP!
    io.corruptBytes('wal-a.bin', 12, Uint8Array.from([0xff]));
    assert.throws(
      () => RaftStorage.open(io, { persistedLastApplied: 0 }),
      (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
    );
  }
});

test('deep WAL & metadata decoder guards: uint64 overflow, CRC32C tamper, WAL_FULL, EIO, and read-back verify failure', () => {
  const { io, storage } = initMem({ walCapacityBytes: 2 * ALIGN });
  storage.persistHardState({ currentTerm: 2, votedFor: 'n1' });
  storage.appendEntries([
    { index: 1, term: 1, kind: 'noop' },
    { index: 2, term: 2, kind: 'command', opId: 'o2', payload: new Uint8Array([1, 2]) },
  ]);
  // WAL_FULL leaves storage healthy (pre-write check — B4!)
  assert.throws(
    () => storage.appendEntries([{ index: 3, term: 2, kind: 'noop' }]),
    (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_WAL_FULL',
  );
  assert.equal(storage.isFaulted, false);
  storage.close();

  // Reopen works cleanly after pre-write WAL_FULL
  const okReopen = RaftStorage.open(io, { persistedLastApplied: 0 });
  assert.equal(okReopen.recovery.entries.length, 2);
  okReopen.storage.close();

  // WAL internal tamper helper (recomputes SHA-256 while optionally leaving CRC32C tampered or recomputed)
  const rehashWal = (w: Uint8Array, off: number, recomputeCrc: boolean): void => {
    const view = new DataView(w.buffer, w.byteOffset + off, ALIGN);
    if (recomputeCrc) {
      const bodyLen = view.getUint32(40, true);
      const crcBuf = new Uint8Array(44 + 32 + bodyLen);
      crcBuf.set(w.subarray(off, off + 44), 0);
      crcBuf.set(w.subarray(off + 48, off + 80), 44);
      crcBuf.set(w.subarray(off + 80, off + 80 + bodyLen), 76);
      view.setUint32(44, crc32c(crcBuf), true);
    }
    const digest = createHash('sha256').update(w.subarray(off, off + ALIGN - 32)).digest();
    w.set(digest, off + ALIGN - 32);
  };
  const testWalTamper = (mutate: (w: Uint8Array) => void): void => {
    const { io: tio, storage: tst } = initMem();
    tst.persistHardState({ currentTerm: 2, votedFor: 'n1' });
    tst.appendEntries([
      { index: 1, term: 1, kind: 'noop' },
      { index: 2, term: 2, kind: 'command', opId: 'o2', payload: new Uint8Array([1, 2]) },
    ]);
    tst.close();
    const w = tio.readDurableBytes('wal-a.bin');
    mutate(w);
    tio.corruptBytes('wal-a.bin', 0, w);
    assert.throws(
      () => RaftStorage.open(tio, { persistedLastApplied: 0 }),
      (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_CORRUPT_STORAGE',
    );
  };

  // Tamper CRC32C only (with valid SHA-256) -> rejected!
  testWalTamper((w) => { new DataView(w.buffer).setUint32(44, 0x12345678, true); rehashWal(w, 0, false); });
  // uint64 overflow (> MAX_SAFE_INTEGER) in recEpoch -> rejected!
  testWalTamper((w) => { new DataView(w.buffer).setBigUint64(8, (1n << 60n), true); rehashWal(w, 0, true); });
  // Bad version, bad epoch, bad truncGen, bad index, broken prevHash, non-zero padding, bad kind, bad opLen
  testWalTamper((w) => { new DataView(w.buffer).setUint16(4, 9, true); rehashWal(w, 0, true); });
  testWalTamper((w) => { new DataView(w.buffer).setBigUint64(8, 99n, true); rehashWal(w, 0, true); });
  testWalTamper((w) => { new DataView(w.buffer).setBigUint64(16, 99n, true); rehashWal(w, 0, true); });
  testWalTamper((w) => { new DataView(w.buffer).setBigUint64(24, 99n, true); rehashWal(w, 0, true); });
  testWalTamper((w) => { w[ALIGN + 48] = (w[ALIGN + 48] ?? 0) ^ 0xff; rehashWal(w, ALIGN, true); });
  testWalTamper((w) => { w[ALIGN - 40] = 0x01; rehashWal(w, 0, true); });
  testWalTamper((w) => { new DataView(w.buffer).setUint16(6, 99, true); rehashWal(w, 0, true); });
  testWalTamper((w) => { new DataView(w.buffer).setUint32(ALIGN + 80, 9999, true); rehashWal(w, ALIGN, true); });
  testWalTamper((w) => { new DataView(w.buffer).setUint32(40, ALIGN * 4, true); });

  // Read-back full-byte verify failure during Phase 3 repair
  {
    const { io: rio, storage: rst } = initMem();
    rst.persistHardState({ currentTerm: 1, votedFor: 'n1' }); // Pair B = gen 2, Pair A = gen 1
    rst.close();
    rio.corruptBytes('hardstate.bin', 0, Uint8Array.from([0x00, 0x00])); // Step 1 torn
    rio.setWriteInterceptor((file, offset, data) => (file === 'hardstate.bin' && offset === 0 ? new Uint8Array(data.length) : data));
    assert.throws(() => RaftStorage.open(rio, { persistedLastApplied: 0 }), ClusterStorageError);
    rio.setWriteInterceptor(null);
  }

  // Corrupt snapshot payload SHA-256, read EIO, fsync EIO, file size mismatch
  {
    const { io: sio, storage: sst } = initMem();
    sst.persistHardState({ currentTerm: 1, votedFor: null });
    const p = new Uint8Array([3, 4, 5]);
    sst.writeSnapshotChunk('s1', 0, p);
    sst.publishSnapshot('s1', makeSnapMeta(1, 1, p));
    const slotFile = sst.snapshotMeta.activeSnapshotSlot === 0 ? 'snapshot-a.bin' : 'snapshot-b.bin';
    sst.close();
    sio.corruptBytes(slotFile, 0, Uint8Array.from([0xff]));
    assert.throws(() => RaftStorage.open(sio, { persistedLastApplied: 1 }), ClusterStorageError);
  }
  {
    const { io: eio, storage: est } = initMem();
    est.close();
    eio.setReadEio('hardstate.bin', true);
    assert.throws(() => RaftStorage.open(eio, { persistedLastApplied: 0 }), ClusterStorageError);
    eio.setReadEio('hardstate.bin', false);
    eio.replaceFileForTest('wal-a.bin', new Uint8Array(ALIGN));
    assert.throws(() => RaftStorage.open(eio, { persistedLastApplied: 0 }), ClusterStorageError);
  }
  {
    const { io: fio, storage: fst } = initMem();
    fio.setFsyncInterceptor(() => 'throw_eio');
    assert.throws(() => fst.persistHardState({ currentTerm: 1, votedFor: null }), ClusterStorageError);
    assert.equal(fst.isFaulted, true);
    fio.setFsyncInterceptor(null);
  }
  {
    const { io: zio, storage: zst } = initMem();
    zst.close();
    zio.simulatePowerLoss();
    zio.replaceFileForTest('node-identity.bin', new Uint8Array(100));
    assert.throws(() => RaftStorage.open(zio, { persistedLastApplied: 0 }), ClusterStorageError);
  }
  {
    const { io: sio2, storage: sst2 } = initMem();
    sst2.close();
    sio2.replaceFileForTest('snapshot-a.bin', new Uint8Array(ALIGN));
    assert.throws(() => RaftStorage.open(sio2, { persistedLastApplied: 0 }), ClusterStorageError);
  }
});

test('exhaustive validation & defensive branches: init/open bad options, meta slot CRC/gap/size, WAL/snapshot boundary errors & aggregated close', (t) => {
  // Helper to write a valid signed 2x2 meta slot (with CRC32C + SHA-256)
  const writeSignedMeta = (
    io: MemoryBlockStorageIO,
    file: 'hardstate.bin' | 'wal-meta.bin' | 'snapshot-meta.bin',
    offset: number,
    magicStr: string,
    role: 0 | 1,
    gen: number,
    payloadJson: string,
    tamperCrc = false,
  ): void => {
    const slot = new Uint8Array(ALIGN);
    const view = new DataView(slot.buffer);
    slot.set(Buffer.from(magicStr, 'ascii'), 0);
    view.setUint16(4, 1, true);
    view.setUint16(6, role, true);
    view.setBigUint64(8, BigInt(gen), true);
    const p = Buffer.from(payloadJson, 'utf8');
    view.setUint32(16, p.length, true);
    const crcIn = new Uint8Array(20 + p.length);
    crcIn.set(slot.subarray(0, 20), 0);
    crcIn.set(p, 20);
    view.setUint32(20, tamperCrc ? 0xdeadbeef : crc32c(crcIn), true);
    slot.set(p, 24);
    const digest = createHash('sha256').update(slot.subarray(0, ALIGN - 32)).digest();
    slot.set(digest, ALIGN - 32);
    io.corruptBytes(file, offset, slot);
  };

  // 1. Init bad config options + existing file + FS openExisting missing file + override sector size
  const mio = new MemoryBlockStorageIO();
  assert.throws(() => RaftStorage.initialize(mio, { clusterId: 'c', nodeId: 'n', initialConfig: INIT_CFG, alignmentBytes: 3000 }), ClusterStorageError);
  assert.throws(() => RaftStorage.initialize(mio, { clusterId: 'c', nodeId: 'n', initialConfig: INIT_CFG, walCapacityBytes: ALIGN }), ClusterStorageError);
  assert.throws(() => RaftStorage.initialize(mio, { clusterId: 'c', nodeId: 'n', initialConfig: INIT_CFG, walCapacityBytes: WAL_CAP, snapshotCapacityBytes: 100 }), ClusterStorageError);
  assert.throws(() => RaftStorage.initialize(mio, { clusterId: '', nodeId: 'n', initialConfig: INIT_CFG, walCapacityBytes: WAL_CAP, snapshotCapacityBytes: SNAP_CAP }), ClusterStorageError);
  assert.throws(() => RaftStorage.initialize(mio, { clusterId: 'c', nodeId: 'n', initialConfig: { voters: [], oldVoters: null, learners: [] }, walCapacityBytes: WAL_CAP, snapshotCapacityBytes: SNAP_CAP }), ClusterStorageError);
  assert.throws(() => mio.openExisting('hardstate.bin'), ClusterStorageError);
  assert.throws(() => mio.corruptBytes('hardstate.bin', 0, new Uint8Array(1)));
  assert.throws(() => mio.readDurableBytes('hardstate.bin'));
  const mh = mio.createPreallocated('hardstate.bin', ALIGN);
  assert.throws(() => mio.createPreallocated('hardstate.bin', ALIGN), ClusterStorageError);
  assert.throws(() => mh.readAt(0, ALIGN + 1), ClusterStorageError);
  assert.throws(() => mh.writeAt(0, new Uint8Array(ALIGN + 1)), ClusterStorageError);
  mio.setWriteEio('hardstate.bin', true);
  assert.throws(() => mh.fsync(), ClusterStorageError);
  mio.setWriteEio('hardstate.bin', false);
  mh.close();
  assert.throws(() => mh.readAt(0, 4), ClusterStorageError);
  assert.throws(() => mh.writeAt(0, new Uint8Array(4)), ClusterStorageError);
  assert.throws(() => mh.fsync(), ClusterStorageError);

  const dir = mkdtempSync(join(tmpdir(), 'ano-raft-fs-extra-'));
  onCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const fio = new FsBlockStorageIO(dir, { physicalSectorSizeBytes: 4096 });
  assert.equal(fio.detectPhysicalSectorSizeBytes(), 4096);
  assert.throws(() => fio.openExisting('hardstate.bin'), (e: unknown) => e instanceof ClusterStorageError && e.cause !== undefined);

  // 2. Runtime validation errors on RaftStorage (monotonic term, double vote, bad entries, bad snapshot metadata, removeFile)
  {
    const { io, storage } = initMem({ snapshotCapacityBytes: ALIGN });
    assert.equal(storage.identity.clusterId, 'cluster-1');
    assert.equal(storage.appendEntries([]).sealedLastIndex, 0);
    assert.deepEqual(storage.readActiveSnapshotPayload(), new Uint8Array(0));
    storage.persistHardState({ currentTerm: 2, votedFor: 'n1' });
    assert.throws(() => storage.persistHardState({ currentTerm: 1, votedFor: null }), ClusterStorageError);
    assert.throws(() => storage.persistHardState({ currentTerm: 2, votedFor: 'n2' }), ClusterStorageError);
    assert.throws(() => storage.appendEntries([{ index: 5, term: 2, kind: 'noop' }]), ClusterStorageError);
    assert.throws(() => storage.appendEntries([{ index: 1, term: 9, kind: 'noop' }]), ClusterStorageError);
    assert.throws(() => storage.appendEntries([{ index: 1, term: 2, kind: 'command', opId: '', payload: new Uint8Array() }]), ClusterStorageError);
    assert.throws(() => storage.appendEntries([{ index: 1, term: 2, kind: 'config', config: { voters: [], oldVoters: null, learners: [] } }]), ClusterStorageError);
    assert.throws(() => storage.truncateLog(99), ClusterStorageError);
    assert.throws(() => storage.writeSnapshotChunk('', 0, new Uint8Array([1])), ClusterStorageError);
    assert.throws(() => storage.writeSnapshotChunk('big', 0, new Uint8Array(ALIGN + 1)), (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_SNAPSHOT_TOO_LARGE');
    assert.throws(() => storage.finalizeSnapshotStage('missing', 1), ClusterStorageError);
    storage.writeSnapshotChunk('ok', 0, new Uint8Array([1, 2]));
    assert.throws(() => storage.finalizeSnapshotStage('ok', ALIGN + 1), (e: unknown) => e instanceof ClusterStorageError && e.code === 'CLUSTER_SNAPSHOT_TOO_LARGE');
    assert.throws(() => storage.publishSnapshot('ok', makeSnapMeta(1, 2, new Uint8Array([1, 2]), { lastEventHash: 'bad' })), ClusterStorageError);
    assert.throws(() => storage.publishSnapshot('ok', makeSnapMeta(1, 2, new Uint8Array([1, 2]), { lastIncludedConfig: { voters: [], oldVoters: null, learners: [] } })), ClusterStorageError);
    assert.throws(() => storage.publishSnapshot('ok', makeSnapMeta(1, 9, new Uint8Array([1, 2]))), ClusterStorageError);
    assert.throws(() => storage.publishSnapshot('ok', makeSnapMeta(1, 2, new Uint8Array([1, 2]), { payloadSha256: 'f'.repeat(64) })), ClusterStorageError);
    storage.close();
    storage.close(); // idempotent
    assert.throws(() => storage.persistHardState({ currentTerm: 3, votedFor: null }), ClusterStorageError);

    // Re-init on existing files rejected; missing file on open rejected
    assert.throws(() => RaftStorage.initialize(io, { clusterId: 'c1', nodeId: 'n1', initialConfig: INIT_CFG, walCapacityBytes: WAL_CAP, snapshotCapacityBytes: ALIGN }), ClusterStorageError);
    io.removeFile('wal-b.bin');
    assert.throws(() => RaftStorage.open(io, { persistedLastApplied: 0 }), ClusterStorageError);
  }

  // 3. Meta slot CRC32C tamper, bad generation gap, intact gen 0, bad file size, bad schema validators,
  //    cross-file term contradiction, WAL baseIndex > snapshotIndex, and snapshot totalBytes > capacity
  {
    const { io, storage } = initMem();
    storage.close();
    const hs = JSON.stringify({ currentTerm: 1, votedFor: null });
    writeSignedMeta(io, 'hardstate.bin', 0, 'ANHS', 0, 1, hs, true); // tampered CRC32C with valid SHA-256!
    writeSignedMeta(io, 'hardstate.bin', ALIGN, 'ANHS', 1, 1, hs, true);
    assert.throws(() => RaftStorage.open(io, { persistedLastApplied: 0 }), ClusterStorageError);
  }
  {
    const { io, storage } = initMem();
    storage.close();
    const hs = JSON.stringify({ currentTerm: 1, votedFor: null });
    writeSignedMeta(io, 'hardstate.bin', 0, 'ANHS', 0, 5, hs); // gap 5 vs 0 !== 1
    writeSignedMeta(io, 'hardstate.bin', ALIGN, 'ANHS', 1, 5, hs);
    assert.throws(() => RaftStorage.open(io, { persistedLastApplied: 0 }), ClusterStorageError);
  }
  {
    const { io, storage } = initMem();
    storage.close();
    io.corruptBytes('hardstate.bin', 0, Uint8Array.from([0, 0])); // Pair A corrupt, Pair B intact at gen 0 -> fail-stop
    io.corruptBytes('hardstate.bin', ALIGN, Uint8Array.from([0, 0]));
    assert.throws(() => RaftStorage.open(io, { persistedLastApplied: 0 }), ClusterStorageError);
  }
  {
    const { io, storage } = initMem();
    storage.close();
    io.replaceFileForTest('hardstate.bin', new Uint8Array(2 * ALIGN));
    assert.throws(() => RaftStorage.open(io, { persistedLastApplied: 0 }), ClusterStorageError);
  }
  {
    const { io, storage } = initMem();
    storage.close();
    writeSignedMeta(io, 'hardstate.bin', 0, 'ANHS', 0, 1, JSON.stringify({ currentTerm: -1, votedFor: null }));
    writeSignedMeta(io, 'hardstate.bin', ALIGN, 'ANHS', 1, 1, JSON.stringify({ currentTerm: -1, votedFor: null }));
    assert.throws(() => RaftStorage.open(io, { persistedLastApplied: 0 }), ClusterStorageError);
  }
  {
    const { io, storage } = initMem();
    storage.close();
    writeSignedMeta(io, 'wal-meta.bin', 0, 'ANWM', 0, 1, JSON.stringify({ activeWalSlot: 9 }));
    writeSignedMeta(io, 'wal-meta.bin', ALIGN, 'ANWM', 1, 1, JSON.stringify({ activeWalSlot: 9 }));
    assert.throws(() => RaftStorage.open(io, { persistedLastApplied: 0 }), ClusterStorageError);
  }
  {
    const { io, storage } = initMem();
    storage.close();
    writeSignedMeta(io, 'snapshot-meta.bin', 0, 'ANSM', 0, 1, JSON.stringify({ activeSnapshotSlot: 9 }));
    writeSignedMeta(io, 'snapshot-meta.bin', ALIGN, 'ANSM', 1, 1, JSON.stringify({ activeSnapshotSlot: 9 }));
    assert.throws(() => RaftStorage.open(io, { persistedLastApplied: 0 }), ClusterStorageError);
  }
  {
    const { io, storage } = initMem();
    storage.close();
    const badSm = JSON.stringify({
      activeSnapshotSlot: 0,
      lastIncludedIndex: 1,
      lastIncludedTerm: 0,
      lastIncludedConfig: INIT_CFG,
      lastEventHash: ZERO_HASH,
      leaseClockMs: 0,
      currentDedupEpoch: 1,
      totalBytes: SNAP_CAP + ALIGN,
      payloadSha256: ZERO_HASH,
      maxHardStateTerm: 0,
      maxHardStateGen: 1,
    });
    writeSignedMeta(io, 'snapshot-meta.bin', 0, 'ANSM', 0, 1, badSm);
    writeSignedMeta(io, 'snapshot-meta.bin', ALIGN, 'ANSM', 1, 1, badSm);
    assert.throws(() => RaftStorage.open(io, { persistedLastApplied: 0 }), ClusterStorageError);
  }
  {
    // Empty WAL contradicting sealedLastIndex > baseIndex & WAL baseIndex > snapshotIndex
    const { io, storage } = initMem();
    storage.close();
    const badWm = JSON.stringify({
      activeWalSlot: 0,
      walEpoch: 1,
      truncationGen: 0,
      baseIndex: 2,
      baseTerm: 0,
      sealedLastIndex: 2,
      sealedEndOffset: 0,
      sealedTailHash: walBaseHash(2, 0),
      lastKnownTerm: 0,
      maxHardStateTerm: 0,
      maxHardStateGen: 1,
    });
    writeSignedMeta(io, 'wal-meta.bin', 0, 'ANWM', 0, 1, badWm);
    writeSignedMeta(io, 'wal-meta.bin', ALIGN, 'ANWM', 1, 1, badWm);
    assert.throws(() => RaftStorage.open(io, { persistedLastApplied: 0 }), ClusterStorageError);
  }
  {
    // Cross-file HardState term contradiction (HardState term 0 < WAL term 2)
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 2, votedFor: null });
    storage.appendEntries([{ index: 1, term: 2, kind: 'noop' }]);
    storage.close();
    const hsZero = JSON.stringify({ currentTerm: 0, votedFor: null });
    writeSignedMeta(io, 'hardstate.bin', 2 * ALIGN, 'ANHS', 0, 2, hsZero);
    writeSignedMeta(io, 'hardstate.bin', 3 * ALIGN, 'ANHS', 1, 2, hsZero);
    assert.throws(() => RaftStorage.open(io, { persistedLastApplied: 0 }), ClusterStorageError);
  }
  {
    // Faulted state during truncateLog & writeSnapshotChunk & finalizeSnapshotStage
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 1, votedFor: null });
    storage.appendEntries([{ index: 1, term: 1, kind: 'noop' }]);
    io.setWriteEio('wal-meta.bin', true);
    assert.throws(() => storage.truncateLog(0), ClusterStorageError);
    assert.equal(storage.isFaulted, true);
    io.setWriteEio('wal-meta.bin', false);
  }
  {
    const { io, storage } = initMem();
    io.setWriteEio('snapshot-b.bin', true);
    assert.throws(() => storage.writeSnapshotChunk('f', 0, new Uint8Array([1])), ClusterStorageError);
    assert.equal(storage.isFaulted, true);
    io.setWriteEio('snapshot-b.bin', false);
  }
  {
    const { io, storage } = initMem();
    storage.writeSnapshotChunk('f', 0, new Uint8Array([1]));
    io.setFsyncInterceptor(() => 'throw_eio');
    assert.throws(() => storage.finalizeSnapshotStage('f', 1), ClusterStorageError);
    assert.equal(storage.isFaulted, true);
    io.setFsyncInterceptor(null);
  }
  {
    // Snapshot term regression (term 2 -> term 1) refused (B3) + setPhysicalSectorSizeBytes
    const { io, storage } = initMem();
    io.setPhysicalSectorSizeBytes(4096);
    storage.persistHardState({ currentTerm: 2, votedFor: null });
    const p = new Uint8Array([1]);
    storage.writeSnapshotChunk('s1', 0, p);
    storage.publishSnapshot('s1', makeSnapMeta(1, 2, p));
    storage.writeSnapshotChunk('s2', 0, p);
    assert.throws(() => storage.publishSnapshot('s2', makeSnapMeta(2, 1, p)), ClusterStorageError);
    storage.abortSnapshotStage();
    storage.close();
  }
  {
    // Unaligned sealedEndOffset & mismatched sealedTailHash & corrupt config JSON inside WAL
    const { io, storage } = initMem();
    storage.close();
    const unalignedWm = JSON.stringify({
      activeWalSlot: 0,
      walEpoch: 1,
      truncationGen: 0,
      baseIndex: 0,
      baseTerm: 0,
      sealedLastIndex: 1,
      sealedEndOffset: 123,
      sealedTailHash: walBaseHash(0, 0),
      lastKnownTerm: 0,
      maxHardStateTerm: 0,
      maxHardStateGen: 1,
    });
    writeSignedMeta(io, 'wal-meta.bin', 0, 'ANWM', 0, 1, unalignedWm);
    writeSignedMeta(io, 'wal-meta.bin', ALIGN, 'ANWM', 1, 1, unalignedWm);
    assert.throws(() => RaftStorage.open(io, { persistedLastApplied: 0 }), ClusterStorageError);
  }
  {
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 1, votedFor: null });
    storage.appendEntries([{ index: 1, term: 1, kind: 'noop' }]);
    storage.close();
    // Overwrite wal-meta with wrong sealedTailHash while sealedEndOffset=ALIGN
    const badTailWm = JSON.stringify({
      activeWalSlot: 0,
      walEpoch: 1,
      truncationGen: 0,
      baseIndex: 0,
      baseTerm: 0,
      sealedLastIndex: 1,
      sealedEndOffset: ALIGN,
      sealedTailHash: 'a'.repeat(64),
      lastKnownTerm: 1,
      maxHardStateTerm: 1,
      maxHardStateGen: 2,
    });
    writeSignedMeta(io, 'wal-meta.bin', 2 * ALIGN, 'ANWM', 0, 2, badTailWm);
    writeSignedMeta(io, 'wal-meta.bin', 3 * ALIGN, 'ANWM', 1, 2, badTailWm);
    assert.throws(() => RaftStorage.open(io, { persistedLastApplied: 0 }), ClusterStorageError);
  }
  {
    // Corrupt JSON inside a WAL config entry (with recomputed CRC32C + SHA-256)
    const { io, storage } = initMem();
    storage.persistHardState({ currentTerm: 1, votedFor: null });
    storage.appendEntries([{ index: 1, term: 1, kind: 'config', config: INIT_CFG }]);
    storage.close();
    const w = io.readDurableBytes('wal-a.bin');
    w[80] = 0x7b; // '{' followed by invalid JSON
    w[81] = 0x7b;
    const view = new DataView(w.buffer);
    const bodyLen = view.getUint32(40, true);
    const crcBuf = new Uint8Array(44 + 32 + bodyLen);
    crcBuf.set(w.subarray(0, 44), 0);
    crcBuf.set(w.subarray(48, 80), 44);
    crcBuf.set(w.subarray(80, 80 + bodyLen), 76);
    view.setUint32(44, crc32c(crcBuf), true);
    w.set(createHash('sha256').update(w.subarray(0, ALIGN - 32)).digest(), ALIGN - 32);
    io.corruptBytes('wal-a.bin', 0, w);
    assert.throws(() => RaftStorage.open(io, { persistedLastApplied: 0 }), ClusterStorageError);
  }
  {
    // Aggregated close error when multiple handles throw on close()
    const baseIo = new MemoryBlockStorageIO();
    const initSt = RaftStorage.initialize(baseIo, {
      clusterId: 'c1',
      nodeId: 'n1',
      initialConfig: INIT_CFG,
      walCapacityBytes: WAL_CAP,
      snapshotCapacityBytes: SNAP_CAP,
    });
    initSt.close();
    const throwingIo: typeof baseIo = Object.assign(Object.create(Object.getPrototypeOf(baseIo)), baseIo);
    const origOpen = baseIo.openExisting.bind(baseIo);
    throwingIo.openExisting = (name) => {
      const h = origOpen(name);
      if (name === 'wal-a.bin' || name === 'wal-b.bin') {
        return {
          readAt: (o, l) => h.readAt(o, l),
          writeAt: (o, d) => h.writeAt(o, d),
          fsync: () => h.fsync(),
          size: () => h.size(),
          close: () => {
            h.close();
            throw new Error(`close fail ${name}`);
          },
        };
      }
      return h;
    };
    throwingIo.exists = (n) => baseIo.exists(n);
    throwingIo.detectPhysicalSectorSizeBytes = () => baseIo.detectPhysicalSectorSizeBytes();
    throwingIo.acquireExclusiveLock = () => baseIo.acquireExclusiveLock();
    throwingIo.releaseExclusiveLock = () => baseIo.releaseExclusiveLock();
    const opened = RaftStorage.open(throwingIo, { persistedLastApplied: 0 });
    assert.throws(() => opened.storage.close(), (e: unknown) => e instanceof ClusterStorageError && e.cause instanceof AggregateError);
  }
});

