import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  assertProjectIdentityMatch,
  assignProjectId,
  defaultConfigText,
  generateProjectId,
  isValidProjectId,
  ProjectIdentityError,
  readConfig,
  readConfigStrict,
  resolveProjectIdentity,
  sameProjectIdentity,
  writeDefaultConfig,
} from '../../src/core/config.ts';
import { createAuthorization } from '../../src/connect/takeover-policy.ts';
import { TakeoverStore } from '../../src/connect/takeover-store.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
import { parseAckLog, payloadSha256, verifyPowerCutLedger, type PowerCutAckRecord } from '../../scripts/power-cut-guest.ts';
import { runHostCoordinator } from '../../scripts/power-cut-host.ts';
import { onCleanup } from '../helpers/cleanup.ts';

function tempRoot(t: TestContext, prefix = 'ano-proj-id-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  onCleanup(t, () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return root;
}

test('project_id validation and generator enforce path-safe 8-128 char identifiers', () => {
  const generated = generateProjectId(1767312000000);
  assert.ok(generated.startsWith('proj_'));
  assert.equal(isValidProjectId(generated), true);
  assert.equal(isValidProjectId('550e8400-e29b-41d4-a716-446655440000'), true);
  assert.equal(isValidProjectId('short'), false);
  assert.equal(isValidProjectId('../traversal'), false);
  assert.equal(isValidProjectId('proj..badid'), false);
  assert.equal(isValidProjectId('proj/slash'), false);
  assert.equal(isValidProjectId('proj\\slash'), false);
  assert.equal(isValidProjectId(''), false);
  assert.equal(isValidProjectId(12345), false);
});

test('B1: transient EIO/EACCES reading config.toml propagates from assignProjectId and writeDefaultConfig without overwriting original file', async (t) => {
  for (const errCode of ['EIO', 'EACCES'] as const) {
    const root = tempRoot(t, `ano-pid-b1-${errCode}-`);
    mkdirSync(join(root, '.ano'), { recursive: true });
    const configPath = join(root, '.ano', 'config.toml');
    const original = 'profile = "full"\n[hooks]\nmode = "strict"\n';
    writeFileSync(configPath, original, 'utf8');

    const realRead = fs.readFileSync;
    const readMock = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof realRead>) => {
      if (String(args[0]) === configPath) {
        throw Object.assign(new Error(`${errCode}: transient config read failure`), { code: errCode });
      }
      return realRead(...args);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => readConfigStrict(root), { code: errCode });
      await assert.rejects(assignProjectId(root), { code: errCode });
      await assert.rejects(writeDefaultConfig(root), { code: errCode });
    } finally {
      readMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(readFileSync(configPath, 'utf8'), original, `original config must survive ${errCode} untouched`);
  }
});

test('B2: assignProjectId refuses invalid or duplicate existing project_id lines instead of prepending a second line', async (t) => {
  // 1. Existing invalid project_id -> must reject and leave file untouched!
  const badRoot = tempRoot(t, 'ano-pid-b2-invalid-');
  mkdirSync(join(badRoot, '.ano'), { recursive: true });
  const badPath = join(badRoot, '.ano', 'config.toml');
  const badContent = 'profile = "personal"\nproject_id = "../escape"\n';
  writeFileSync(badPath, badContent, 'utf8');
  assert.equal(readConfig(badRoot).project_id, null);
  await assert.rejects(
    assignProjectId(badRoot),
    (err: unknown) => err instanceof ProjectIdentityError && err.code === 'PROJECT_IDENTITY_INVALID',
  );
  assert.equal(readFileSync(badPath, 'utf8'), badContent, 'invalid config must remain untouched for operator repair');

  // 2. Existing duplicate project_id lines -> readConfig resolves null with warning and assignProjectId rejects!
  const dupRoot = tempRoot(t, 'ano-pid-b2-dup-');
  mkdirSync(join(dupRoot, '.ano'), { recursive: true });
  const dupPath = join(dupRoot, '.ano', 'config.toml');
  const dupContent = 'project_id = "proj_00000001"\nproject_id = "proj_00000002"\nprofile = "full"\n';
  writeFileSync(dupPath, dupContent, 'utf8');
  const parsedDup = readConfig(dupRoot);
  assert.equal(parsedDup.project_id, null);
  assert.ok(parsedDup.warnings.some((w) => w.includes('duplicate project_id')));
  await assert.rejects(
    assignProjectId(dupRoot),
    (err: unknown) => err instanceof ProjectIdentityError && err.code === 'PROJECT_IDENTITY_DUPLICATE',
  );
  assert.equal(readFileSync(dupPath, 'utf8'), dupContent, 'duplicate config must remain untouched');
});

test('I1: concurrent writeDefaultConfig (setup) and assignProjectId serialize cleanly via shared config lock', async (t) => {
  for (let i = 0; i < 4; i += 1) {
    const root = tempRoot(t, `ano-pid-i1-race-${i}-`);
    const [setupRes, assignRes] = await Promise.all([
      writeDefaultConfig(root),
      assignProjectId(root, { projectId: `proj_concurrent_000${i}` }),
    ]);
    assert.equal(assignRes.projectId, `proj_concurrent_000${i}`);
    assert.ok(existsSync(setupRes.path));
    const finalCfg = readConfigStrict(root);
    assert.equal(finalCfg.project_id, `proj_concurrent_000${i}`);
    assert.equal(finalCfg.profile, 'personal');
    assert.deepEqual(finalCfg.warnings, []);
    assert.equal(resolveProjectIdentity(root).source, 'configured');
  }
});

test('legacy projects without project_id keep legacy-path-only behaviour and are never auto-rewritten', async (t) => {
  const root = tempRoot(t, 'ano-legacy-id-');
  const legacyContent = 'profile = "full"\n[hooks]\nmode = "strict"\n';
  mkdirSync(join(root, '.ano'), { recursive: true });
  const configPath = join(root, '.ano', 'config.toml');
  writeFileSync(configPath, legacyContent, 'utf8');

  const config = readConfig(root);
  assert.equal(config.project_id, null);
  assert.deepEqual(config.warnings, []);

  const identity = resolveProjectIdentity(root);
  assert.equal(identity.projectId, null);
  assert.equal(identity.source, 'legacy-path-only');
  assert.equal(identity.configExists, true);

  const ledger = await Ledger.open(root, { sessionId: 'legacy' });
  try { await ledger.createTask('T-LEG', ['src/a.ts']); } finally { ledger.close(); }
  assert.equal((await writeDefaultConfig(root)).written, false);
  assert.equal(readFileSync(configPath, 'utf8'), legacyContent);

  assert.throws(
    () => assertProjectIdentityMatch('proj_01kf0000000000000000000001', root),
    (err: unknown) => err instanceof ProjectIdentityError && err.code === 'PROJECT_IDENTITY_MISSING',
  );
  const otherLegacy = tempRoot(t, 'ano-legacy-other-');
  assert.equal(sameProjectIdentity(identity, resolveProjectIdentity(root)), true);
  assert.equal(sameProjectIdentity(identity, resolveProjectIdentity(otherLegacy)), false);
});

test('a project with project_id is recognized after moving directory or copying to another host path', async (t) => {
  const container = tempRoot(t, 'ano-move-container-');
  const originalPath = join(container, 'checkout-host-a');
  const movedPath = join(container, 'renamed-checkout-a');
  const secondHostPath = join(container, 'checkout-host-b');
  mkdirSync(originalPath, { recursive: true });

  const assigned = await assignProjectId(originalPath);
  assert.equal(assigned.created, true);
  assert.equal(isValidProjectId(assigned.projectId), true);
  assert.equal(readConfig(originalPath).project_id, assigned.projectId);

  const ledgerA = await Ledger.open(originalPath, { sessionId: 'host-a' });
  try { await ledgerA.createTask('T-MOVE-1', ['src/a.ts'], 'Before move'); } finally { ledgerA.close(); }

  const beforeIdentity = resolveProjectIdentity(originalPath);
  assert.equal(beforeIdentity.source, 'configured');

  cpSync(originalPath, secondHostPath, { recursive: true });
  const hostBIdentity = resolveProjectIdentity(secondHostPath);
  assert.equal(sameProjectIdentity(beforeIdentity, hostBIdentity), true);
  assert.equal(assertProjectIdentityMatch(assigned.projectId, secondHostPath).projectId, assigned.projectId);

  renameSync(originalPath, movedPath);
  const movedIdentity = resolveProjectIdentity(movedPath);
  assert.equal(sameProjectIdentity(beforeIdentity, movedIdentity), true);
  assert.equal(assertProjectIdentityMatch(assigned.projectId, movedPath).projectId, assigned.projectId);

  const ledgerMoved = await Ledger.open(movedPath, { sessionId: 'after-move' });
  try { assert.deepEqual(ledgerMoved.getTasks().map((task) => task.id), ['T-MOVE-1']); } finally { ledgerMoved.close(); }

  const otherProject = tempRoot(t, 'ano-other-proj-');
  const otherAssigned = await assignProjectId(otherProject);
  assert.equal(sameProjectIdentity(movedIdentity, resolveProjectIdentity(otherProject)), false);
  assert.throws(
    () => assertProjectIdentityMatch(assigned.projectId, otherProject),
    (err: unknown) => err instanceof ProjectIdentityError && err.code === 'PROJECT_IDENTITY_MISMATCH',
  );
  assert.notEqual(otherAssigned.projectId, assigned.projectId);
  assert.throws(
    () => assertProjectIdentityMatch('../bad', movedPath),
    (err: unknown) => err instanceof ProjectIdentityError && err.code === 'PROJECT_IDENTITY_INVALID',
  );
});

test('assignProjectId preserves existing config content, is immutable once set, and rejects symlinks', async (t) => {
  const root = tempRoot(t, 'ano-assign-preserve-');
  mkdirSync(join(root, '.ano'), { recursive: true });
  const configPath = join(root, '.ano', 'config.toml');
  const existing = '# custom comment\nprofile = "full"\n\n[hooks]\nmode = "strict"\nexempt = ["docs/**"]\n';
  writeFileSync(configPath, existing, 'utf8');

  const first = await assignProjectId(root, { projectId: 'proj_custom_identity_01' });
  assert.equal(first.created, true);
  assert.equal(first.projectId, 'proj_custom_identity_01');
  const parsed = readConfig(root);
  assert.equal(parsed.project_id, 'proj_custom_identity_01');
  assert.equal(parsed.profile, 'full');
  assert.equal(parsed.hooks.mode, 'strict');
  assert.deepEqual(parsed.hooks.exempt, ['docs/**']);
  assert.ok(readFileSync(configPath, 'utf8').includes('# custom comment'));

  assert.equal((await assignProjectId(root)).created, false);
  assert.equal((await assignProjectId(root, { projectId: 'proj_custom_identity_01' })).created, false);

  await assert.rejects(
    assignProjectId(root, { projectId: 'proj_different_identity_02' }),
    (err: unknown) => err instanceof ProjectIdentityError && err.code === 'PROJECT_IDENTITY_IMMUTABLE',
  );
  await assert.rejects(
    assignProjectId(root, { projectId: '../bad' }),
    (err: unknown) => err instanceof ProjectIdentityError && err.code === 'PROJECT_IDENTITY_INVALID',
  );

  assert.ok(defaultConfigText({ projectId: 'proj_default_test_01' }).includes('project_id = "proj_default_test_01"'));
  assert.throws(() => defaultConfigText({ projectId: 'bad' }), ProjectIdentityError);
  assert.equal(defaultConfigText().includes('project_id'), false);

  const symRoot = tempRoot(t, 'ano-sym-pid-');
  const target = tempRoot(t, 'ano-sym-target-');
  let symCreated = false;
  try {
    symlinkSync(target, join(symRoot, '.ano'), process.platform === 'win32' ? 'junction' : 'dir');
    symCreated = true;
  } catch { /* skip symlink check on restricted Windows hosts */ }
  if (symCreated) {
    await assert.rejects(
      assignProjectId(symRoot),
      (err: unknown) => err instanceof ProjectIdentityError && err.code === 'PROJECT_IDENTITY_SYMLINK',
    );
  }
});

test('takeover authorization remains strictly bound to localRoot even when project_id matches across moved directories', async (t) => {
  const container = tempRoot(t, 'ano-takeover-bind-');
  const rootA = join(container, 'dir-a');
  const rootB = join(container, 'dir-b');
  mkdirSync(rootA, { recursive: true });

  const { projectId } = await assignProjectId(rootA);
  const storeA = new TakeoverStore(rootA);
  const auth = createAuthorization({
    root: rootA,
    projectId,
    projectKey: 'takeover-bind-test',
    scope: ['tasks'],
    grantedBy: 'tester',
    role: 'owner',
    statement: 'Grant takeover on dir-a only',
    grantedAt: '2027-01-02T00:00:00.000Z',
  });
  storeA.saveAuthorization(auth);
  assert.equal(storeA.loadAuthorization()?.authorizationId, auth.authorizationId);

  cpSync(rootA, rootB, { recursive: true });
  assert.equal(sameProjectIdentity(resolveProjectIdentity(rootA), resolveProjectIdentity(rootB)), true);
  assert.equal(assertProjectIdentityMatch(projectId, rootB).projectId, projectId);

  const storeB = new TakeoverStore(rootB);
  assert.throws(() => storeB.loadAuthorization(), /root|bound|mismatch|different/iu);
  assert.equal(existsSync(join(rootB, '.ano', 'takeover', 'authorization.json')), true);
});

test('I3/I4: VM power-cut guest verifier binds ACK digest/count and host coordinator persists failure reports even on exit 1 or timeout', async (t) => {
  const root = tempRoot(t, 'ano-powercut-verify-');
  const ledger = await Ledger.open(root, { sessionId: 'guest-r1' });
  const acks: PowerCutAckRecord[] = [];
  try {
    const r1 = await ledger.createTask('PC-R1-S1', ['src/power-cut.ts'], 'First write', 'power-cut:1:1');
    acks.push({
      round: 1,
      seq: 1,
      kind: 'task.created',
      key: 'PC-R1-S1',
      eventId: r1.event!.id,
      idemKey: 'power-cut:1:1',
      payloadSha256: payloadSha256(r1.event!.payload),
    });
  } finally { ledger.close(); }

  const serialized = `${acks.map((a) => JSON.stringify(a)).join('\n')}\n`;
  const ackSha = createHash('sha256').update(serialized).digest('hex');
  const roundTripped = parseAckLog(serialized);

  // 1. Valid bound verification passes.
  const okReport = await verifyPowerCutLedger(root, roundTripped, 1, {
    ackFileSha256: ackSha,
    expectedAckSha256: ackSha,
    expectedCount: 1,
  });
  assert.equal(okReport.ok, true, okReport.reason);
  assert.equal(okReport.ackFileSha256, ackSha);
  assert.equal(okReport.continueWriteOk, true);

  // 2. ACK digest mismatch or count mismatch fails closed before declaring green!
  const badSha = await verifyPowerCutLedger(root, roundTripped, 1, {
    ackFileSha256: ackSha,
    expectedAckSha256: '0'.repeat(64),
    expectedCount: 1,
  });
  assert.equal(badSha.ok, false);
  assert.match(badSha.reason ?? '', /digest mismatch/u);

  const badCount = await verifyPowerCutLedger(root, roundTripped, 1, {
    ackFileSha256: ackSha,
    expectedAckSha256: ackSha,
    expectedCount: 2,
  });
  assert.equal(badCount.ok, false);
  assert.match(badCount.reason ?? '', /count mismatch/u);

  // 3. Missing host ACK is reported as lost!
  const missingReport = await verifyPowerCutLedger(root, [
    ...roundTripped,
    {
      round: 1,
      seq: 2,
      kind: 'task.created',
      key: 'PC-R1-S2',
      eventId: '01KF0000000000000000000099',
      idemKey: 'power-cut:1:2',
      payloadSha256: '0'.repeat(64),
    },
  ], 2);
  assert.equal(missingReport.ok, false);
  assert.equal(missingReport.confirmedLost, 1);
  assert.deepEqual(missingReport.missingKeys, ['PC-R1-S2']);

  // 4. Host coordinator handles ACK wait timeout cleanly and persists failure summary JSON to --out!
  const hostDir = tempRoot(t, 'ano-powercut-host-');
  const outPath = join(hostDir, 'summary.json');
  const noopCmd = process.platform === 'win32' ? 'exit /b 0' : 'true';
  const prevExitCode = process.exitCode;
  try {
    const summary = await runHostCoordinator({
      rounds: 1,
      seed: 20270102,
      listenHost: '127.0.0.1',
      listenPort: 0,
      ackLogPath: join(hostDir, 'acks.jsonl'),
      outPath,
      startGuestWriteCmd: noopCmd,
      powerCutCmd: noopCmd,
      bootAndVerifyCmd: noopCmd,
      maxJitterMs: 0,
      waitAckTimeoutMs: 120,
      stepTimeoutMs: 5_000,
    });
    assert.equal(summary.ok, false);
    assert.equal(summary.failures.length, 1);
    assert.match(summary.failures[0]!.reason, /Timed out/u);
    assert.equal(existsSync(outPath), true, 'host coordinator MUST persist failure summary JSON on timeout');
    const persisted = JSON.parse(readFileSync(outPath, 'utf8')) as { ok: boolean; failures: unknown[] };
    assert.equal(persisted.ok, false);
    assert.equal(persisted.failures.length, 1);

    // 5. Host-level strict verdict negative tests:
    //    (a) missing ackFileSha256 even when report.ok=true & exit=0 -> MUST fail!
    //    (b) confirmedFound < totalConfirmed even when report.ok=true & exit=0 -> MUST fail!
    //    (c) guest exits with code 1 and confirmedLost=1 -> host catches exit 1, records lost=1, persists report!
    const sendAcksHelper = join(hostDir, 'send-acks.mjs');
    writeFileSync(sendAcksHelper, `
      const url = process.env.ANO_POWERCUT_ACK_URL;
      const round = Number(process.env.ANO_POWERCUT_ROUND);
      for (let seq = 1; seq <= 5; seq += 1) {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            round, seq, kind: 'task.created', key: 'PC-' + seq,
            eventId: '01KF000000000000000000000' + seq, idemKey: 'pc:' + seq, payloadSha256: 'a'.repeat(64),
          }),
        });
        if (!res.ok) break;
      }
    `);
    const writeReportHelper = join(hostDir, 'write-report.mjs');
    writeFileSync(writeReportHelper, `
      import { writeFileSync } from 'node:fs';
      const mode = process.argv[2];
      const round = Number(process.env.ANO_POWERCUT_ROUND);
      const expected = Number(process.env.ANO_POWERCUT_EXPECTED_COUNT);
      const sha = process.env.ANO_POWERCUT_ACK_SHA256;
      const out = process.env.ANO_POWERCUT_VERIFY_OUT;
      const base = {
        schema: 'ano.power-cut-verify.v1', ok: true, platform: process.platform, arch: process.arch,
        node: process.version, round, root: '/tmp/vm', ackFileSha256: sha,
        confirmedExpected: expected, confirmedFound: expected, confirmedLost: 0,
        missingKeys: [], mismatchedKeys: [], continueWriteOk: true,
      };
      if (mode === 'missing-sha') delete base.ackFileSha256;
      else if (mode === 'short-found') base.confirmedFound = Math.max(0, expected - 1);
      else if (mode === 'exit-1-lost') { base.ok = false; base.confirmedFound = Math.max(0, expected - 1); base.confirmedLost = 1; base.missingKeys = ['PC-1']; }
      writeFileSync(out, JSON.stringify(base));
      if (mode === 'exit-1-lost') process.exit(1);
    `);

    const quoteArg = (val: string): string => `"${val}"`;
    const nodeBin = quoteArg(process.execPath);
    for (const [mode, expectedPattern, expectedLost] of [
      ['missing-sha', /ackFileSha256=undefined/u, 0],
      ['short-found', /confirmedFound=/u, 0],
      ['exit-1-lost', /confirmedLost=1\/0/u, 1],
    ] as const) {
      const caseOut = join(hostDir, `summary-${mode}.json`);
      const caseAck = join(hostDir, `acks-${mode}.jsonl`);
      const res = await runHostCoordinator({
        rounds: 1,
        seed: 20270102,
        listenHost: '127.0.0.1',
        listenPort: 0,
        ackLogPath: caseAck,
        outPath: caseOut,
        startGuestWriteCmd: `${nodeBin} ${quoteArg(sendAcksHelper)}`,
        powerCutCmd: noopCmd,
        bootAndVerifyCmd: `${nodeBin} ${quoteArg(writeReportHelper)} ${mode}`,
        maxJitterMs: 0,
        waitAckTimeoutMs: 5_000,
        stepTimeoutMs: 10_000,
      });
      assert.equal(res.ok, false, `host verdict MUST fail for ${mode}`);
      assert.equal(res.lostConfirmedWrites, expectedLost, `lost count mismatch for ${mode}`);
      assert.match(res.failures[0]?.reason ?? '', expectedPattern);
      assert.equal(existsSync(caseOut), true, `failure report MUST persist to --out for ${mode}`);
    }
  } finally {
    process.exitCode = prevExitCode;
  }
});
