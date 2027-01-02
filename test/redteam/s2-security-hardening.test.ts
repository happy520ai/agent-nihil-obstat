import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { mergeFindings, readFindingStore } from '../../src/audit/findings.ts';
import { pmMcpAdapter, DEFAULT_SCAN_LIMITS } from '../../src/connect/adapter.ts';
import { backupDir, backupProject, restoreProject, sensitiveReason, setPrivateModeIfPosix, verifyBackup } from '../../src/connect/backup.ts';
import { connectProject } from '../../src/connect/engine.ts';
import { exportConnection } from '../../src/connect/export.ts';
import { ConnectStore } from '../../src/connect/store.ts';
import { withFileLock, withFileLockSync } from '../../src/core/lock.ts';
import { assertNoSymlinkBelow, ensureSafeDirectoryBelow } from '../../src/core/paths.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
import { GraphStore } from '../../src/structure/store.ts';
import { onCleanup } from '../helpers/cleanup.ts';

function tempRoot(t: TestContext, prefix = 'ano-sec-hardening-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  onCleanup(t, () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return root;
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeDirLink(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

test('T6-G1: connect backupProject, verifyBackup, and restoreProject reject ID traversal, manifest entry.path escape, and symlinks', async (t) => {
  const container = tempRoot(t, 'ano-t6-g1-');
  const root = join(container, 'project');
  mkdirSync(join(root, '.pm'), { recursive: true });
  writeFileSync(join(root, '.pm', 'project.json'), '{"name":"safe"}\n');

  // 1. Backup ID path traversal must be refused before creating any directory outside .ano/backup.
  await assert.rejects(backupProject(root, '../escape-backup'), /invalid|traversal|escape|backup id/iu);
  assert.equal(existsSync(join(root, '.ano', 'escape-backup')), false, 'must not create directory outside .ano/backup');

  const badVerifyId = await verifyBackup(root, '../escape-backup');
  assert.equal(badVerifyId.ok, false);
  await assert.rejects(restoreProject(root, '../escape-backup'), /refusing|invalid|traversal|backup/iu);

  // 2. Tampered manifest with path traversal entry (`../../pwned.txt`) MUST fail verifyBackup and NEVER write outside projectRoot!
  const good = await backupProject(root, 'valid-backup-1');
  const bDir = join(backupDir(root), good.id);
  const evilPayload = Buffer.from('PWNED OUTSIDE PROJECT\n', 'utf8');
  const evilHash = sha256(evilPayload);
  // Place payload at the traversed source path inside backupDir so pre-fix verifyBackup would actually PASS!
  const traversedInBackup = join(bDir, '.pm', '..', '..', 'pwned.txt');
  writeFileSync(traversedInBackup, evilPayload);
  const manifestPath = join(bDir, 'manifest.json');
  const evilManifest = {
    ...good,
    pm: [{ path: '../../pwned.txt', sha256: evilHash, bytes: evilPayload.length }],
  };
  writeFileSync(manifestPath, `${JSON.stringify(evilManifest, null, 2)}\n`);

  const verifyEvil = await verifyBackup(root, good.id);
  assert.equal(verifyEvil.ok, false, 'verifyBackup MUST reject manifest entry.path traversal');
  await assert.rejects(restoreProject(root, good.id), /refusing|traversal|relative|escape/iu);
  assert.equal(existsSync(join(container, 'pwned.txt')), false, 'restoreProject MUST NEVER write outside projectRoot');

  // 3. Symlink inside .pm must be refused during backupProject (never following outside data).
  const outsideSecret = join(container, 'outside-dir');
  mkdirSync(outsideSecret, { recursive: true });
  writeFileSync(join(outsideSecret, 'data.txt'), 'outside\n');
  const symRoot = join(container, 'sym-project');
  mkdirSync(join(symRoot, '.pm'), { recursive: true });
  if (makeDirLink(outsideSecret, join(symRoot, '.pm', 'linked'))) {
    await assert.rejects(backupProject(symRoot, 'sym-backup-1'), /symlink|link|junction/iu);
  }

  // 4. Symlink planted inside restore destination `.pm/` must be refused before restoreProject writes outside!
  const restoreSymRoot = join(container, 'restore-sym-project');
  mkdirSync(join(restoreSymRoot, '.pm', 'sub'), { recursive: true });
  writeFileSync(join(restoreSymRoot, '.pm', 'sub', 'item.json'), '{"ok":true}\n');
  const restoreGood = await backupProject(restoreSymRoot, 'restore-sym-good');
  rmSync(join(restoreSymRoot, '.pm', 'sub'), { recursive: true, force: true });
  const outsideRestoreTarget = join(container, 'outside-restore');
  mkdirSync(outsideRestoreTarget, { recursive: true });
  if (makeDirLink(outsideRestoreTarget, join(restoreSymRoot, '.pm', 'sub'))) {
    await assert.rejects(restoreProject(restoreSymRoot, restoreGood.id), /symlink|link|junction/iu);
    assert.deepEqual(readdirSync(outsideRestoreTarget), [], 'restoreProject MUST NOT write through symlinked target subdir');
  }

  // 5. B1: Verify-and-restore consistency (single-pass loadAndVerifyBackup writes exact verified bytes).
  const consistentRoot = join(container, 'consistent-restore');
  mkdirSync(join(consistentRoot, '.pm'), { recursive: true });
  writeFileSync(join(consistentRoot, '.pm', 'project.json'), '{"name":"original-v1"}\n');
  const bConsistent = await backupProject(consistentRoot, 'consistent-1');
  writeFileSync(join(consistentRoot, '.pm', 'project.json'), '{"name":"mutated-v2"}\n');
  const restoredManifest = await restoreProject(consistentRoot, bConsistent.id);
  assert.equal(restoredManifest.id, bConsistent.id);
  assert.equal(readFileSync(join(consistentRoot, '.pm', 'project.json'), 'utf8'), '{"name":"original-v1"}\n');

  // Corrupting a backed-up file after creation makes BOTH verifyBackup and restoreProject refuse without modifying target.
  writeFileSync(join(consistentRoot, '.pm', 'project.json'), '{"name":"current-live"}\n');
  writeFileSync(join(backupDir(consistentRoot), bConsistent.id, '.pm', 'project.json'), '{"name":"tampered"}\n');
  assert.equal((await verifyBackup(consistentRoot, bConsistent.id)).ok, false);
  await assert.rejects(restoreProject(consistentRoot, bConsistent.id), /hash mismatch/iu);
  assert.equal(readFileSync(join(consistentRoot, '.pm', 'project.json'), 'utf8'), '{"name":"current-live"}\n');
});

test('T6-G2: Ledger, lock, GraphStore, and audit findings refuse .ano and subpath symlinks/junctions before writing outside project', async (t) => {
  const container = tempRoot(t, 'ano-t6-g2-');
  const outside = join(container, 'outside-target');
  mkdirSync(outside, { recursive: true });

  // Case A: `.ano` itself is a symlink/junction pointing outside the project!
  const rootA = join(container, 'proj-ano-link');
  mkdirSync(rootA, { recursive: true });
  const linkedAno = makeDirLink(outside, join(rootA, '.ano'));
  assert.equal(linkedAno, true, 'directory junction/symlink must be creatable in temp test root');

  await assert.rejects(Ledger.open(rootA, { sessionId: 't6' }), /symlink|link|junction/iu);
  await assert.rejects(
    withFileLock(join(rootA, '.ano', 'cache', '.views.lock'), async () => 'bad', { timeoutMs: 200 }),
    /symlink|link|junction/iu,
  );
  assert.throws(
    () => withFileLockSync(join(rootA, '.ano', 'cache', '.sync.lock'), () => 'bad', { timeoutMs: 200 }),
    /symlink|link|junction/iu,
  );
  await assert.rejects(GraphStore.open(rootA), /symlink|link|junction/iu);
  assert.throws(() => readFindingStore(rootA), /symlink|link|junction/iu);
  assert.throws(
    () => mergeFindings(rootA, [], { scope: 'security', now: '2027-01-02T00:00:00.000Z', autoResolve: false, persist: true }),
    /symlink|link|junction/iu,
  );
  assert.deepEqual(readdirSync(outside), [], 'NO file or directory may be created inside outside symlink target');

  // Case B: Sub-directories `.ano/ledger`, `.ano/cache`, `.ano/audit` are symlinks/junctions!
  for (const sub of ['ledger', 'cache', 'audit'] as const) {
    const subOut = join(container, `outside-${sub}`);
    mkdirSync(subOut, { recursive: true });
    const rootSub = join(container, `proj-${sub}-link`);
    mkdirSync(join(rootSub, '.ano'), { recursive: true });
    assert.equal(makeDirLink(subOut, join(rootSub, '.ano', sub)), true);
    if (sub === 'ledger') {
      await assert.rejects(Ledger.open(rootSub, { sessionId: 'sub-ledger' }), /symlink|link|junction/iu);
    } else if (sub === 'cache') {
      await assert.rejects(Ledger.open(rootSub, { sessionId: 'sub-cache' }), /symlink|link|junction/iu);
      await assert.rejects(GraphStore.open(rootSub), /symlink|link|junction/iu);
      await assert.rejects(withFileLock(join(rootSub, '.ano', 'cache', '.views.lock'), async () => 'bad'), /symlink|link|junction/iu);
    } else {
      assert.throws(
        () => mergeFindings(rootSub, [], { scope: 'security', now: '2027-01-02T00:00:00.000Z', autoResolve: false, persist: true }),
        /symlink|link|junction/iu,
      );
    }
    assert.deepEqual(readdirSync(subOut), [], `NO writes allowed through symlinked .ano/${sub}`);
  }
});

test('T7-G1 & T7-G2: sensitive files with extensions (tokens.json, secrets.yaml, api-token.txt, .npmrc, .netrc) are excluded from backup, adapter scan, and exportConnection', async (t) => {
  const root = tempRoot(t, 'ano-t7-sensitive-');
  const pmDir = join(root, '.pm');
  mkdirSync(pmDir, { recursive: true });

  writeFileSync(join(pmDir, 'project.json'), '{"name":"t7-proj","version":"1.0.0"}\n');
  writeFileSync(join(pmDir, 'tasks.json'), '{"tasks":[{"id":"T-1","title":"Safe task","status":"todo"}]}\n');
  writeFileSync(join(pmDir, 'tokenizer.md'), '# Not a secret token file\n');

  const sensitiveFixtures: Array<[string, string]> = [
    ['tokens.json', '{"token":"SUPER_SECRET_TOKEN_VALUE_1"}'],
    ['secrets.yaml', 'db_password: SUPER_SECRET_PASSWORD_2\n'],
    ['api-token.txt', 'SUPER_SECRET_API_TOKEN_3\n'],
    ['.npmrc', '//registry.npmjs.org/:_authToken=SUPER_SECRET_NPM_4\n'],
    ['.netrc', 'machine api.example.com login u password SUPER_SECRET_NETRC_5\n'],
    ['.pypirc', '[pypi]\npassword = SUPER_SECRET_PYPI_6\n'],
    ['.pgpass', 'localhost:5432:*:postgres:SUPER_SECRET_PG_7\n'],
    ['.htpasswd', 'admin:$apr1$SUPER_SECRET_HTPASSWD_8\n'],
    ['.env.local', 'API_KEY=SUPER_SECRET_ENV_9\n'],
  ];
  for (const [name, content] of sensitiveFixtures) {
    assert.notEqual(sensitiveReason(name), null, `sensitiveReason must classify ${name} as sensitive`);
    writeFileSync(join(pmDir, name), content);
  }
  // Also include a derived cache file so we verify warnings separate derived-cache from sensitive-file (M1).
  writeFileSync(join(pmDir, 'index.db'), 'sqlite-cache-placeholder');
  assert.equal(sensitiveReason('project.json'), null);
  assert.equal(sensitiveReason('tasks.json'), null);
  assert.equal(sensitiveReason('tokenizer.md'), null, 'word-boundary matching must not false-positive on tokenizer.md');

  // 1. T7-G1: backupProject must exclude ALL sensitive files, record them in skippedSensitive, and enforce 0o700/0o600 on POSIX!
  const manifest = await backupProject(root, 't7-backup');
  const backedUpPaths = new Set(manifest.pm.map((entry) => entry.path));
  const skippedPaths = new Set(manifest.skippedSensitive.map((entry) => entry.path));
  assert.equal(backedUpPaths.has('project.json'), true);
  assert.equal(backedUpPaths.has('tasks.json'), true);
  for (const [name] of sensitiveFixtures) {
    assert.equal(backedUpPaths.has(name), false, `${name} MUST NOT be included in backup manifest`);
    assert.equal(skippedPaths.has(name), true, `${name} MUST be recorded in skippedSensitive`);
    assert.equal(existsSync(join(backupDir(root), manifest.id, '.pm', name)), false, `${name} MUST NOT exist in backup dir`);
  }
  if (process.platform !== 'win32') {
    assert.equal(statSync(backupDir(root)).mode & 0o777, 0o700, 'backup root dir permissions must be 0o700');
    assert.equal(statSync(join(backupDir(root), manifest.id)).mode & 0o777, 0o700, 'backup subdir permissions must be 0o700');
    assert.equal(statSync(join(backupDir(root), manifest.id, 'manifest.json')).mode & 0o777, 0o600, 'manifest.json permissions must be 0o600');
    assert.equal(statSync(join(backupDir(root), manifest.id, '.pm', 'project.json')).mode & 0o777, 0o600, 'copied backup file permissions must be 0o600');
  }

  // I1: setPrivateModeIfPosix ignores explicit unsupported-FS codes (ENOTSUP) but propagates real permission/I/O errors (EACCES, EIO)!
  await setPrivateModeIfPosix('/fake/path', 0o700, 'linux', async () => {
    const err = Object.assign(new Error('not supported'), { code: 'ENOTSUP' });
    throw err;
  });
  await assert.rejects(
    setPrivateModeIfPosix('/fake/path', 0o700, 'linux', async () => {
      const err = Object.assign(new Error('permission denied'), { code: 'EACCES' });
      throw err;
    }),
    /permission denied/u,
  );
  await assert.rejects(
    setPrivateModeIfPosix('/fake/path', 0o700, 'linux', async () => {
      const err = Object.assign(new Error('io error'), { code: 'EIO' });
      throw err;
    }),
    /io error/u,
  );

  // 2. T7-G2 (adapter scan): pmMcpAdapter.scan must exclude ALL sensitive files and report separate warnings (M1)!
  const scanned = await pmMcpAdapter.scan(root, DEFAULT_SCAN_LIMITS);
  const scannedPaths = new Set(scanned.files.map((f) => f.path));
  const excludedByPath = new Map(scanned.excluded.map((e) => [e.path, e.reason]));
  assert.equal(scannedPaths.has('project.json'), true);
  assert.equal(excludedByPath.get('index.db'), 'derived-cache');
  for (const [name] of sensitiveFixtures) {
    assert.equal(scannedPaths.has(name), false, `${name} MUST NOT be included in Connect adapter scan`);
    assert.equal(excludedByPath.get(name), 'sensitive-file', `${name} MUST be recorded as sensitive-file`);
  }
  const cacheWarning = scanned.warnings.find((w) => w.includes('rebuildable derived search cache'));
  const sensitiveWarning = scanned.warnings.find((w) => w.includes('sensitive credential/secret file'));
  assert.ok(cacheWarning && cacheWarning.includes('index.db') && !cacheWarning.includes('tokens.json'), `cache warning must not include sensitive files: ${cacheWarning}`);
  assert.ok(sensitiveWarning && sensitiveWarning.includes('tokens.json') && !sensitiveWarning.includes('index.db'), `sensitive warning must report sensitive files separately: ${sensitiveWarning}`);

  // 3. T7-G2 (exportConnection): exported bundle must contain ZERO sensitive files or secret values!
  await connectProject(root);
  const exported = await exportConnection(root, () => '2027-01-02T00:01:00.000Z');
  assert.ok(exported.limitations.some((line) => /sensitive credential/iu.test(line)), 'export limitations must state sensitive-file exclusion');
  const exportJson = JSON.stringify(exported);
  for (const [name, content] of sensitiveFixtures) {
    assert.equal(
      exported.versions.some((v) => v.files.some((f) => f.path === name)),
      false,
      `${name} MUST NOT appear in exportConnection files`,
    );
    assert.equal(exportJson.includes(Buffer.from(content).toString('base64')), false, `${name} base64 MUST NOT leak in exportConnection`);
  }

  // 4. T7-G2 defense-in-depth: even if a legacy pre-fix Connect snapshot ALREADY
  //    stored a sensitive file blob in `.ano/connect/`, exportConnection MUST strip it!
  const legacyRoot = tempRoot(t, 'ano-t7-legacy-export-');
  mkdirSync(join(legacyRoot, '.pm'), { recursive: true });
  writeFileSync(join(legacyRoot, '.pm', 'project.json'), '{"name":"legacy-proj"}\n');
  await connectProject(legacyRoot);
  const store = new ConnectStore(legacyRoot);
  const cur = store.readCurrent()!;
  const man = store.readManifest(cur.connectionId)!;
  const ver = man.versions[0]!;
  const snapFull = join(legacyRoot, ...ver.snapshotPath.split('/'));
  const snap = JSON.parse(readFileSync(snapFull, 'utf8')) as {
    files: Array<{ path: string; hash: string; bytes: number; mediaType: string; binary: boolean }>;
    [k: string]: unknown;
  };
  const leakedBuf = Buffer.from('{"token":"LEGACY_STORED_SECRET"}', 'utf8');
  const leakedHash = sha256(leakedBuf);
  const blobFile = store.blobPath(leakedHash);
  mkdirSync(join(blobFile, '..'), { recursive: true });
  writeFileSync(blobFile, leakedBuf);
  snap.files.push({ path: 'tokens.json', hash: leakedHash, bytes: leakedBuf.length, mediaType: 'application/json', binary: false });
  const rewrittenSnap = Buffer.from(`${JSON.stringify(snap, null, 2)}\n`, 'utf8');
  writeFileSync(snapFull, rewrittenSnap);
  ver.snapshotHash = sha256(rewrittenSnap);
  man.current.snapshotHash = ver.snapshotHash;
  cur.snapshotHash = ver.snapshotHash;
  store.writeManifest(man);
  store.writeCurrent(cur);

  const legacyExported = await exportConnection(legacyRoot, () => '2027-01-02T00:02:00.000Z');
  assert.equal(legacyExported.versions[0]!.files.some((f) => f.path === 'tokens.json'), false, 'legacy stored tokens.json must be stripped on export');
  assert.equal(legacyExported.excluded.some((e) => e.path === 'tokens.json' && e.reason === 'sensitive-file'), true);
  assert.equal(JSON.stringify(legacyExported).includes(leakedBuf.toString('base64')), false);
});

test('I3: core/paths supports normal .ano paths, real concurrent EEXIST creation, and ancestor symlinks above workspace root', async (t) => {
  const container = tempRoot(t, 'ano-paths-i3-');

  // 1a. Deterministic fault-injection proving the `EEXIST` re-lstat branch in
  //     `ensureSafeDirectoryBelow` executes on both a benign concurrent mkdir
  //     AND a malicious TOCTOU symlink planted between lstat and mkdir!
  const fiRoot = join(container, 'fi-eexist-proj');
  mkdirSync(fiRoot, { recursive: true });
  const fiTarget = join(fiRoot, '.ano', 'cache');
  const origMkdirSync = fs.mkdirSync;
  let eexistInjected = 0;
  try {
    fs.mkdirSync = ((p: fs.PathLike, opts?: fs.MakeDirectoryOptions | fs.Mode | null) => {
      if (String(p).endsWith('.ano') && eexistInjected === 0) {
        eexistInjected += 1;
        // Simulate a peer creating `.ano` right before our mkdirSync runs.
        origMkdirSync(p, opts);
        throw Object.assign(new Error(`EEXIST: file already exists, mkdir '${String(p)}'`), { code: 'EEXIST' });
      }
      return origMkdirSync(p, opts);
    }) as typeof fs.mkdirSync;
    syncBuiltinESMExports();

    ensureSafeDirectoryBelow(fiRoot, fiTarget);
    assert.equal(eexistInjected, 1, 'deterministic EEXIST branch must have been exercised');
    assert.equal(existsSync(fiTarget), true);
  } finally {
    fs.mkdirSync = origMkdirSync;
    syncBuiltinESMExports();
  }

  // Malicious race: peer plants a symlink at `.ano` right before our mkdirSync throws EEXIST -> re-lstat MUST reject!
  const evilRaceRoot = join(container, 'fi-eexist-symlink');
  const evilRaceOut = join(container, 'fi-eexist-outside');
  mkdirSync(evilRaceRoot, { recursive: true });
  mkdirSync(evilRaceOut, { recursive: true });
  let evilInjected = 0;
  try {
    fs.mkdirSync = ((p: fs.PathLike, opts?: fs.MakeDirectoryOptions | fs.Mode | null) => {
      if (String(p).endsWith('.ano') && evilInjected === 0) {
        evilInjected += 1;
        makeDirLink(evilRaceOut, String(p));
        throw Object.assign(new Error(`EEXIST: file already exists, mkdir '${String(p)}'`), { code: 'EEXIST' });
      }
      return origMkdirSync(p, opts);
    }) as typeof fs.mkdirSync;
    syncBuiltinESMExports();

    assert.throws(
      () => ensureSafeDirectoryBelow(evilRaceRoot, join(evilRaceRoot, '.ano', 'cache')),
      /symlink|link|junction/iu,
    );
    assert.equal(evilInjected, 1);
    assert.deepEqual(readdirSync(evilRaceOut), []);
  } finally {
    fs.mkdirSync = origMkdirSync;
    syncBuiltinESMExports();
  }

  // 1b. Real multi-thread concurrent creation across 6 OS worker_threads released
  //     simultaneously via a SharedArrayBuffer barrier into a brand-new `.ano/cache/nested/deep`.
  const raceRoot = join(container, 'race-proj');
  mkdirSync(raceRoot, { recursive: true });
  const targetDir = join(raceRoot, '.ano', 'cache', 'nested', 'deep');
  const pathsModuleUrl = pathToFileURL(join(process.cwd(), 'src', 'core', 'paths.ts')).href;
  const barrier = new Int32Array(new SharedArrayBuffer(8));
  const workerCount = 6;
  const workerCode = `
    import { workerData, parentPort } from 'node:worker_threads';
    const { pathsModuleUrl, raceRoot, targetDir, barrier, workerCount } = workerData;
    const { ensureSafeDirectoryBelow, assertNoSymlinkBelow } = await import(pathsModuleUrl);
    const view = new Int32Array(barrier);
    if (Atomics.add(view, 0, 1) + 1 === workerCount) {
      Atomics.store(view, 1, 1);
      Atomics.notify(view, 1);
    } else {
      Atomics.wait(view, 1, 0, 5000);
    }
    ensureSafeDirectoryBelow(raceRoot, targetDir);
    assertNoSymlinkBelow(raceRoot, targetDir + '/file.db');
    parentPort.postMessage('ok');
  `;
  const workerResults = await Promise.all(
    Array.from({ length: workerCount }, () => new Promise<string>((resolveWorker, rejectWorker) => {
      const worker = new Worker(workerCode, {
        eval: true,
        workerData: { pathsModuleUrl, raceRoot, targetDir, barrier: barrier.buffer, workerCount },
      });
      let msg = '';
      worker.on('message', (m) => { msg = String(m); });
      worker.once('error', rejectWorker);
      worker.once('exit', (code) => {
        if (code === 0) resolveWorker(msg);
        else rejectWorker(new Error(`worker exited ${code}`));
      });
    })),
  );
  assert.deepEqual(workerResults, Array.from({ length: workerCount }, () => 'ok'));
  assert.equal(existsSync(targetDir), true);

  // 2. Normal (non-symlink) workspace works cleanly across Ledger, GraphStore, lock, and findings.
  const normalRoot = join(container, 'normal-proj');
  mkdirSync(normalRoot, { recursive: true });
  const normalLedger = await Ledger.open(normalRoot, { sessionId: 'normal' });
  try { await normalLedger.createTask('T-NORM', ['src/a.ts']); } finally { normalLedger.close(); }
  const normalGraph = await GraphStore.open(normalRoot);
  normalGraph.close();
  mergeFindings(normalRoot, [], { scope: 'security', now: '2027-01-02T00:00:00.000Z', autoResolve: false, persist: true });
  assert.equal(readFindingStore(normalRoot).corrupt, false);

  // 3. Ancestor symlink above workspace root (simulating macOS `/var` -> `/private/var`) works cleanly,
  //    while a symlink planted at `.ano` inside that aliased workspace is STILL rejected!
  const realBase = join(container, 'private-var');
  const realWorkspace = join(realBase, 'workspace');
  mkdirSync(realWorkspace, { recursive: true });
  const aliasBase = join(container, 'var-alias');
  if (!makeDirLink(realBase, aliasBase)) {
    t.diagnostic(`Skipped ancestor-symlink assertion on ${process.platform}: host environment refused directory symlink/junction creation at ${aliasBase}`);
  } else {
    const aliasedWorkspace = join(aliasBase, 'workspace');
    const aliasLedger = await Ledger.open(aliasedWorkspace, { sessionId: 'alias-ok' });
    try { await aliasLedger.createTask('T-ALIAS', ['src/a.ts']); } finally { aliasLedger.close(); }
    const aliasGraph = await GraphStore.open(aliasedWorkspace);
    aliasGraph.close();
    await withFileLock(join(aliasedWorkspace, '.ano', 'cache', '.alias.lock'), async () => 'ok');
    mergeFindings(aliasedWorkspace, [], { scope: 'security', now: '2027-01-02T00:00:00.000Z', autoResolve: false, persist: true });

    // Now plant a symlink inside a sibling aliased workspace at `.ano` -> MUST STILL REJECT!
    const evilRealWs = join(realBase, 'evil-ws');
    const outsideTarget = join(container, 'outside-evil');
    mkdirSync(evilRealWs, { recursive: true });
    mkdirSync(outsideTarget, { recursive: true });
    assert.equal(makeDirLink(outsideTarget, join(evilRealWs, '.ano')), true);
    const evilAliasedWs = join(aliasBase, 'evil-ws');
    await assert.rejects(Ledger.open(evilAliasedWs, { sessionId: 'alias-evil' }), /symlink|link|junction/iu);
    assert.deepEqual(readdirSync(outsideTarget), []);
  }
});
