import assert from 'node:assert/strict';
import {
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
  resolveProjectIdentity,
  sameProjectIdentity,
  writeDefaultConfig,
} from '../../src/core/config.ts';
import { createAuthorization } from '../../src/connect/takeover-policy.ts';
import { TakeoverStore } from '../../src/connect/takeover-store.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
import { parseAckLog, payloadSha256, verifyPowerCutLedger, type PowerCutAckRecord } from '../../scripts/power-cut-guest.ts';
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

  // Opening/writing the ledger and calling writeDefaultConfig must never auto-rewrite legacy config.toml.
  const ledger = await Ledger.open(root, { sessionId: 'legacy' });
  try { await ledger.createTask('T-LEG', ['src/a.ts']); } finally { ledger.close(); }
  assert.equal((await writeDefaultConfig(root)).written, false);
  assert.equal(readFileSync(configPath, 'utf8'), legacyContent);

  // S5 assertProjectIdentityMatch refuses legacy projects without project_id.
  assert.throws(
    () => assertProjectIdentityMatch('proj_01kf0000000000000000000001', root),
    (err: unknown) => err instanceof ProjectIdentityError && err.code === 'PROJECT_IDENTITY_MISSING',
  );
  // Two legacy projects at different directories do not match; same path matches itself.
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

  // 1. Copy to simulate a second machine at a different path.
  cpSync(originalPath, secondHostPath, { recursive: true });
  const hostBIdentity = resolveProjectIdentity(secondHostPath);
  assert.equal(sameProjectIdentity(beforeIdentity, hostBIdentity), true);
  assert.equal(assertProjectIdentityMatch(assigned.projectId, secondHostPath).projectId, assigned.projectId);

  // 2. Move the original directory to a brand-new path.
  renameSync(originalPath, movedPath);
  const movedIdentity = resolveProjectIdentity(movedPath);
  assert.equal(sameProjectIdentity(beforeIdentity, movedIdentity), true);
  assert.equal(assertProjectIdentityMatch(assigned.projectId, movedPath).projectId, assigned.projectId);

  // Ledger opens cleanly at the moved path with all tasks intact.
  const ledgerMoved = await Ledger.open(movedPath, { sessionId: 'after-move' });
  try {
    assert.deepEqual(ledgerMoved.getTasks().map((task) => task.id), ['T-MOVE-1']);
  } finally { ledgerMoved.close(); }

  // Different project_id fails closed in S5 match check.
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

test('assignProjectId preserves existing config content, is immutable once set, and rejects invalid/symlink configs', async (t) => {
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

  // Calling again without a different ID is idempotent.
  const second = await assignProjectId(root);
  assert.equal(second.created, false);
  assert.equal(second.projectId, 'proj_custom_identity_01');
  const sameExplicit = await assignProjectId(root, { projectId: 'proj_custom_identity_01' });
  assert.equal(sameExplicit.created, false);

  // Attempting to overwrite with a different project_id fails closed.
  await assert.rejects(
    assignProjectId(root, { projectId: 'proj_different_identity_02' }),
    (err: unknown) => err instanceof ProjectIdentityError && err.code === 'PROJECT_IDENTITY_IMMUTABLE',
  );
  await assert.rejects(
    assignProjectId(root, { projectId: '../bad' }),
    (err: unknown) => err instanceof ProjectIdentityError && err.code === 'PROJECT_IDENTITY_INVALID',
  );

  // Invalid project_id in config.toml warns and resolves to null.
  const badRoot = tempRoot(t, 'ano-bad-pid-');
  mkdirSync(join(badRoot, '.ano'), { recursive: true });
  writeFileSync(join(badRoot, '.ano', 'config.toml'), 'project_id = "../escape"\nprofile = "personal"\n', 'utf8');
  const badConfig = readConfig(badRoot);
  assert.equal(badConfig.project_id, null);
  assert.ok(badConfig.warnings.some((w) => w.includes('project_id')));

  // defaultConfigText with projectId validates and formats cleanly; without projectId stays unchanged.
  assert.ok(defaultConfigText({ projectId: 'proj_default_test_01' }).includes('project_id = "proj_default_test_01"'));
  assert.throws(() => defaultConfigText({ projectId: 'bad' }), ProjectIdentityError);
  assert.equal(defaultConfigText().includes('project_id'), false);

  // Symlinked .ano is rejected by assignProjectId.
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

  // Copy the entire project (including .ano/config.toml with identical project_id and .ano/takeover/authorization.json) to rootB.
  cpSync(rootA, rootB, { recursive: true });
  assert.equal(sameProjectIdentity(resolveProjectIdentity(rootA), resolveProjectIdentity(rootB)), true);
  assert.equal(assertProjectIdentityMatch(projectId, rootB).projectId, projectId);

  // Takeover authorization MUST still fail closed at rootB because it is bound to rootA!
  const storeB = new TakeoverStore(rootB);
  assert.throws(() => storeB.loadAuthorization(), /root|bound|mismatch|different/iu);
  assert.equal(existsSync(join(rootB, '.ano', 'takeover', 'authorization.json')), true);
});

test('VM power-cut guest verifier checks every host-logged ACK and catches missing or mismatched records', async (t) => {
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

  const roundTripped = parseAckLog(`${acks.map((a) => JSON.stringify(a)).join('\n')}\n`);
  const okReport = await verifyPowerCutLedger(root, roundTripped, 1);
  assert.equal(okReport.ok, true, okReport.reason);
  assert.equal(okReport.confirmedExpected, 1);
  assert.equal(okReport.confirmedFound, 1);
  assert.equal(okReport.confirmedLost, 0);
  assert.equal(okReport.continueWriteOk, true);

  // Negative test: missing host ACK must be reported as lost!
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
});
