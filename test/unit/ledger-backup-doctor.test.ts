import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs, {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
import { gzipSync } from 'node:zlib';
import { fingerprintTree } from '../../src/core/fingerprint.ts';
import { isExcluded } from '../../src/core/project-scan.ts';
import {
  BACKUP_DIR_NAME,
  BACKUP_MANIFEST_SCHEMA,
  createLedgerBackup,
  DOCTOR_LEDGER_SCHEMA,
  doctorLedger,
  isAllowedBackupRelPath,
  LedgerBackupError,
  listLedgerBackups,
  redactSensitiveText,
  repairLedger,
  RESTORE_TX_FILENAME,
  restoreLedgerBackup,
  verifyLedgerBackup,
} from '../../src/ledger/backup.ts';
import { listSegmentFiles } from '../../src/ledger/append.ts';
import { ARCHIVE_DIR_NAME, CHECKPOINT_FILENAME } from '../../src/ledger/checkpoint.ts';
import { lastHash, LEDGER_EVENT_SCHEMA_VERSION, LedgerNewerVersionError } from '../../src/ledger/event.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
import { replayLedger } from '../../src/ledger/replay.ts';
import { runCli } from '../../src/surface/cli.ts';
import { onCleanup } from '../helpers/cleanup.ts';

function tempRoot(t: TestContext, prefix = 'ano-backup-test-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  onCleanup(t, () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return root;
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

test('backup create, list, verify, and confirmed restore work end-to-end with automatic pre-restore backup and zero deletion', async (t) => {
  const root = tempRoot(t, 'ano-backup-e2e-');
  const s1 = await Ledger.open(root, { sessionId: 'sess-1' });
  try {
    await s1.createTask('T-1', ['src/a.ts'], 'First task');
    await s1.append({
      kind: 'note.recorded',
      payload: {
        note_id: sha256('note-1'),
        kind: 'decision',
        text: 'Keep backup manifest sealed',
        created_at: '2027-01-02T00:00:00.000Z',
        anchor: { file: 'src/a.ts' },
      },
    }, 'note-1');
  } finally { s1.close(); }

  const coldName = listSegmentFiles(join(root, '.ano', 'ledger'))[0]!;
  const s2 = await Ledger.open(root, { sessionId: 'sess-2' });
  try {
    await s2.createTask('T-2', ['src/b.ts'], 'Second task');
    await s2.archiveColdSegments([coldName]);
  } finally { s2.close(); }

  const emptyListText = await runCli(['backup', 'list', '--root', root]);
  assert.equal(emptyListText.code, 0);
  assert.match(emptyListText.output, /No ledger backups found/u);

  const createdCli = await runCli(['backup', 'create', '--root', root, '--json']);
  assert.equal(createdCli.code, 0, createdCli.output);
  const created = JSON.parse(createdCli.output) as { id: string; path: string; manifest: { schema: string; files: Array<{ path: string; sha256: string }> } };
  assert.equal(created.manifest.schema, BACKUP_MANIFEST_SCHEMA);
  assert.ok(created.path.includes(join('.ano', BACKUP_DIR_NAME)));
  assert.ok(created.manifest.files.some((f) => f.path === `${ARCHIVE_DIR_NAME}/${coldName}.gz`));

  const listedCli = await runCli(['backup', 'list', '--root', root, '--json']);
  assert.equal(listedCli.code, 0);
  const listed = JSON.parse(listedCli.output) as { backups: Array<{ id: string; manifestValid: boolean }> };
  assert.equal(listed.backups.length, 1);
  assert.equal(listed.backups[0]!.id, created.id);
  assert.equal(listed.backups[0]!.manifestValid, true);

  const verifiedCli = await runCli(['backup', 'verify', created.id, '--root', root, '--json']);
  assert.equal(verifiedCli.code, 0, verifiedCli.output);
  assert.equal((JSON.parse(verifiedCli.output) as { ok: boolean }).ok, true);

  const verifiedText = await runCli(['backup', 'verify', created.path, '--root', root]);
  assert.equal(verifiedText.code, 0);
  assert.match(verifiedText.output, /Backup verify: OK/u);

  const healthyDoc = doctorLedger(root);
  assert.equal(healthyDoc.ok, true);
  assert.equal(healthyDoc.segments.some((s) => s.location === 'archive' && s.status === 'ok'), true);

  // Mutate the live ledger with a third task.
  const s3 = await Ledger.open(root, { sessionId: 'sess-3' });
  try { await s3.createTask('T-3', ['src/c.ts'], 'Post-backup task'); } finally { s3.close(); }

  // I1: Non-empty target restore WITHOUT --confirm must refuse and preview without touching disk!
  const dryRestoreText = await runCli(['backup', 'restore', created.id, '--root', root]);
  assert.equal(dryRestoreText.code, 1);
  assert.match(dryRestoreText.output, /confirmation required/u);
  assert.match(dryRestoreText.output, /--confirm/u);
  const dryRestoreJson = await runCli(['backup', 'restore', created.id, '--root', root, '--json']);
  assert.equal(dryRestoreJson.code, 1);
  const dryParsed = JSON.parse(dryRestoreJson.output) as { dryRun: boolean; requiresConfirm: boolean; applied: boolean };
  assert.equal(dryParsed.dryRun, true);
  assert.equal(dryParsed.requiresConfirm, true);
  assert.equal(dryParsed.applied, false);

  // Confirm live ledger was NOT modified by dry-run.
  const stillHasT3 = await Ledger.open(root, { sessionId: 'check-untouched' });
  try { assert.deepEqual(stillHasT3.getTasks().map((task) => task.id).sort(), ['T-1', 'T-2', 'T-3']); } finally { stillHasT3.close(); }

  // Confirmed restore applies cleanly.
  const restoreText = await runCli(['backup', 'restore', created.id, '--confirm', '--root', root]);
  assert.equal(restoreText.code, 0, restoreText.output);
  assert.match(restoreText.output, /Restored ledger from backup:/u);
  assert.match(restoreText.output, /preRestoreBackupId:/u);
  assert.equal(existsSync(join(root, '.ano', RESTORE_TX_FILENAME)), false, 'tx marker must be cleaned up after verified restore');

  const reopened = await Ledger.open(root, { sessionId: 'post-restore' });
  try { assert.deepEqual(reopened.getTasks().map((task) => task.id).sort(), ['T-1', 'T-2']); } finally { reopened.close(); }

  const allBackups = listLedgerBackups(root);
  assert.equal(allBackups.length, 2);
  const preRestoreItem = allBackups.find((item) => item.reason === 'pre-restore')!;
  assert.ok(preRestoreItem);
  assert.equal(verifyLedgerBackup(root, preRestoreItem.id).ok, true);

  // Restore forward to pre-restore backup with --confirm recovers T-3!
  const restoredForwardCli = await runCli(['backup', 'restore', preRestoreItem.id, '--confirm', '--root', root, '--json']);
  assert.equal(restoredForwardCli.code, 0, restoredForwardCli.output);
  const forwardOpen = await Ledger.open(root, { sessionId: 'post-forward' });
  try { assert.deepEqual(forwardOpen.getTasks().map((task) => task.id).sort(), ['T-1', 'T-2', 'T-3']); } finally { forwardOpen.close(); }

  // Custom external --out backup directory + empty-target restore without --confirm works.
  const externalOut = tempRoot(t, 'ano-backup-ext-');
  const extCreate = await runCli(['backup', 'create', '--root', root, '--out', externalOut, '--json']);
  assert.equal(extCreate.code, 0, extCreate.output);
  const extCreated = JSON.parse(extCreate.output) as { id: string; path: string };
  assert.equal(listLedgerBackups(root, { backupDir: externalOut }).length, 1);

  const freshEmptyRoot = tempRoot(t, 'ano-restore-empty-target-');
  const emptyRestore = await restoreLedgerBackup(freshEmptyRoot, extCreated.path, { confirm: false });
  assert.equal(emptyRestore.ok, true);
  assert.equal(emptyRestore.applied, true);
  const freshOpen = await Ledger.open(freshEmptyRoot, { sessionId: 'after-empty-restore' });
  try { assert.deepEqual(freshOpen.getTasks().map((task) => task.id).sort(), ['T-1', 'T-2', 'T-3']); } finally { freshOpen.close(); }
});

test('B1: restore transaction recovers automatically from crashes at every rename and marker boundary without losing or splitting history', async (t) => {
  const stages = [
    { stage: 'after-prepared' as const, expectedTasks: ['T-1', 'T-2'] },
    { stage: 'after-old-isolated-rename' as const, expectedTasks: ['T-1'] },
    { stage: 'after-old-isolated-marker' as const, expectedTasks: ['T-1'] },
    { stage: 'after-installed-rename' as const, expectedTasks: ['T-1'] },
    { stage: 'after-installed-marker' as const, expectedTasks: ['T-1'] },
  ];

  for (const { stage, expectedTasks } of stages) {
    const root = tempRoot(t, `ano-b1-${stage}-`);
    const s1 = await Ledger.open(root, { sessionId: 'base' });
    try { await s1.createTask('T-1', ['src/a.ts'], 'Baseline'); } finally { s1.close(); }
    const backup = await createLedgerBackup(root);

    const s2 = await Ledger.open(root, { sessionId: 'later' });
    try { await s2.createTask('T-2', ['src/b.ts'], 'After backup'); } finally { s2.close(); }

    await assert.rejects(
      restoreLedgerBackup(root, backup.id, {
        confirm: true,
        onRestoreStage: (hit) => {
          if (hit === stage) throw new Error(`SIMULATED_CRASH_${stage}`);
        },
      }),
      new RegExp(`SIMULATED_CRASH_${stage}`),
    );

    // Transaction marker must be present on disk right after simulated crash.
    assert.equal(existsSync(join(root, '.ano', RESTORE_TX_FILENAME)), true, `tx marker must exist after ${stage}`);
    // Read-only doctor must report INTERRUPTED_RESTORE_TX without mutating disk.
    const doc = doctorLedger(root);
    assert.equal(doc.ok, false);
    assert.ok(doc.issues.some((i) => i.code === 'INTERRUPTED_RESTORE_TX'));
    assert.equal(existsSync(join(root, '.ano', RESTORE_TX_FILENAME)), true);

    // Reopening the ledger automatically reconciles (rolls back at `after-prepared`,
    // rolls forward at `after-old-isolated-*` / `after-installed-*`) and allows new writes!
    const recovered = await Ledger.open(root, { sessionId: 'post-crash' });
    try {
      assert.deepEqual(recovered.getTasks().map((task) => task.id).sort(), expectedTasks, `stage=${stage}`);
      await recovered.createTask('T-RECOVERED', ['src/r.ts'], 'Post-reconcile write');
    } finally {
      recovered.close();
    }
    assert.equal(existsSync(join(root, '.ano', RESTORE_TX_FILENAME)), false, `tx marker must be cleared after reconcile (${stage})`);
  }
});

test('B2: sessions with consecutive dots (session..2) are fully backed up, verified, and restored without silent omission', async (t) => {
  const root = tempRoot(t, 'ano-b2-dots-');
  const ledger = await Ledger.open(root, { sessionId: 'session..2' });
  try {
    await ledger.createTask('T-DOTS', ['src/dots.ts'], 'Consecutive dots session');
  } finally {
    ledger.close();
  }

  assert.equal(isAllowedBackupRelPath('2027-01-02T00-00-00-000Z-session..2.jsonl'), true);
  assert.equal(isAllowedBackupRelPath('archive/2027-01-02T00-00-00-000Z-session..2.jsonl.gz'), true);
  assert.equal(isAllowedBackupRelPath('../escape.jsonl'), false);
  assert.equal(isAllowedBackupRelPath('archive/../escape.jsonl.gz'), false);

  const backup = await createLedgerBackup(root);
  assert.ok(
    backup.manifest.files.some((file) => file.path.includes('session..2.jsonl')),
    `session..2 segment MUST be included in backup manifest, got: ${backup.manifest.files.map((f) => f.path).join(', ')}`,
  );
  assert.equal(verifyLedgerBackup(root, backup.id).ok, true);

  const target = tempRoot(t, 'ano-b2-dots-restore-');
  const restored = await restoreLedgerBackup(target, backup.path, { confirm: true });
  assert.equal(restored.ok, true);
  const reopened = await Ledger.open(target, { sessionId: 'verify-dots' });
  try {
    assert.deepEqual(reopened.getTasks().map((task) => task.id), ['T-DOTS']);
  } finally {
    reopened.close();
  }
});

test('B3 (joint #54 + #56): LEDGER_NEWER_VERSION and OS I/O errors are never classified as corrupt or quarantined by repair', async (t) => {
  // 1. Committed batch with an unknown future event kind -> doctor reports LEDGER_NEWER_VERSION (status=newer-version), repair refuses!
  const root = tempRoot(t, 'ano-b3-future-event-');
  const ledger = await Ledger.open(root, { sessionId: 'future-seg' });
  let segPath = '';
  try {
    await ledger.createTask('T-BASE', ['src/a.ts']);
    segPath = ledger.segmentPath;
  } finally { ledger.close(); }

  const prevHash = lastHash(replayLedger(join(root, '.ano', 'ledger')).segments[0]!.events);
  const futureEvent = {
    id: '01KF0000000000000000000099',
    hlc: { physical: Date.now() + 1000, logical: 0, actor: 'future' },
    actor: 'future',
    kind: 'future.record_added',
    payload: { note: 'v2 feature' },
    prev_hash: prevHash,
  };
  const line = `${JSON.stringify(futureEvent)}\n`;
  const checksum = sha256(line);
  const batch = `${JSON.stringify({ record: 'batch.begin', batch_id: '01KF0000000000000000000098', event_count: 1 })}\n${line}${JSON.stringify({ record: 'batch.end', batch_id: '01KF0000000000000000000098', event_count: 1, checksum })}\n`;
  writeFileSync(segPath, Buffer.concat([readFileSync(segPath), Buffer.from(batch, 'utf8')]));

  const doc = doctorLedger(root);
  assert.equal(doc.ok, false);
  assert.equal(doc.segments[0]!.status, 'newer-version');
  assert.ok(doc.issues.some((i) => i.code === 'LEDGER_NEWER_VERSION'));
  assert.equal(doc.issues.some((i) => i.code === 'CORRUPT_SEGMENT'), false);

  await assert.rejects(createLedgerBackup(root), LedgerNewerVersionError);
  await assert.rejects(repairLedger(root, { confirm: true }), { code: 'REPAIR_REFUSED_NEWER_VERSION' });
  assert.equal(existsSync(segPath), true, 'newer-version segment must NEVER be quarantined or removed');
  assert.equal(existsSync(join(root, '.ano', 'quarantine')), false);

  // 2. Newer format.json (min_reader_version: 2) -> doctor reports LEDGER_NEWER_VERSION, repair refuses!
  const root2 = tempRoot(t, 'ano-b3-future-fmt-');
  const l2 = await Ledger.open(root2, { sessionId: 'fmt-test' });
  try { await l2.createTask('T-FMT', ['src/f.ts']); } finally { l2.close(); }
  writeFileSync(
    join(root2, '.ano', 'ledger', 'format.json'),
    `${JSON.stringify({ format_version: 2, min_reader_version: 2, event_schema_version: LEDGER_EVENT_SCHEMA_VERSION + 1 })}\n`,
  );
  const doc2 = doctorLedger(root2);
  assert.equal(doc2.ok, false);
  assert.ok(doc2.issues.some((i) => i.code === 'LEDGER_NEWER_VERSION'));
  await assert.rejects(repairLedger(root2, { confirm: true }), { code: 'REPAIR_REFUSED_NEWER_VERSION' });

  // 3. OS I/O error (EACCES) on reading a segment -> status='io-error', NOT 'corrupt', and repair does not quarantine it!
  const root3 = tempRoot(t, 'ano-b3-io-err-');
  const l3 = await Ledger.open(root3, { sessionId: 'io-test' });
  let seg3Path = '';
  try {
    await l3.createTask('T-IO', ['src/io.ts']);
    seg3Path = l3.segmentPath;
  } finally { l3.close(); }
  const realOpen = fs.openSync;
  const openMock = t.mock.method(fs, 'openSync', (...args: Parameters<typeof realOpen>) => {
    if (String(args[0]) === seg3Path) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    return realOpen(...args);
  });
  syncBuiltinESMExports();
  try {
    const doc3 = doctorLedger(root3);
    assert.equal(doc3.ok, false);
    assert.equal(doc3.segments[0]!.status, 'io-error');
    assert.ok(doc3.issues.some((i) => i.code === 'IO_ERROR'));
    assert.equal(doc3.issues.some((i) => i.code === 'CORRUPT_SEGMENT'), false);
    const rep3 = await repairLedger(root3, { confirm: true });
    assert.equal(rep3.repaired, false);
    assert.deepEqual(rep3.quarantined, []);
  } finally {
    openMock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(seg3Path), true);
});

test('backup verify/create reject tampered files, broken seals, traversal, sensitive --out paths, and symlinks', async (t) => {
  const root = tempRoot(t, 'ano-backup-sec-');
  const s1 = await Ledger.open(root, { sessionId: 'sec-1' });
  try { await s1.createTask('T-SEC', ['src/sec.ts'], 'Secret safe'); } finally { s1.close(); }

  const created = await createLedgerBackup(root);
  const backupLedgerDir = join(created.path, 'ledger');
  const segName = created.manifest.files.find((f) => f.path.endsWith('.jsonl'))!.path;
  const segPath = join(backupLedgerDir, segName);
  const originalBytes = readFileSync(segPath);
  const manifestPath = join(created.path, 'manifest.json');
  const originalManifest = readFileSync(manifestPath, 'utf8');

  writeFileSync(segPath, originalBytes.toString('utf8').replace('Secret safe', 'Tamper safe'), 'utf8');
  assert.ok(verifyLedgerBackup(root, created.id).issues.some((i) => i.code === 'BACKUP_SHA256_MISMATCH'));
  assert.equal((await runCli(['backup', 'verify', created.id, '--root', root])).code, 1);
  assert.equal((await runCli(['backup', 'restore', created.id, '--confirm', '--root', root, '--json'])).code, 1);
  writeFileSync(segPath, originalBytes);

  const badSeal = JSON.parse(originalManifest) as Record<string, unknown>;
  badSeal['manifestSha256'] = '0'.repeat(64);
  writeFileSync(manifestPath, JSON.stringify(badSeal));
  assert.ok(verifyLedgerBackup(root, created.id).issues.some((i) => i.code === 'MANIFEST_SEAL_MISMATCH'));
  assert.equal(listLedgerBackups(root)[0]!.manifestValid, false);

  writeFileSync(manifestPath, '{corrupt-json');
  assert.ok(verifyLedgerBackup(root, created.id).issues.some((i) => i.code === 'MANIFEST_UNREADABLE'));
  writeFileSync(manifestPath, originalManifest);

  const extraPath = join(backupLedgerDir, 'rogue.jsonl');
  writeFileSync(extraPath, '{}\n');
  mkdirSync(join(backupLedgerDir, 'unexpected-dir'));
  const withExtra = verifyLedgerBackup(root, created.id);
  assert.ok(withExtra.issues.some((i) => i.code === 'BACKUP_UNLISTED_FILE'));
  assert.ok(withExtra.issues.some((i) => i.code === 'BACKUP_UNEXPECTED_DIR'));
  rmSync(extraPath);
  rmSync(join(backupLedgerDir, 'unexpected-dir'), { recursive: true });

  const evilManifest = JSON.parse(originalManifest) as Record<string, unknown>;
  evilManifest['files'] = [{ path: '../../escape.jsonl', bytes: 1, sha256: 'a'.repeat(64) }];
  writeFileSync(manifestPath, JSON.stringify(evilManifest));
  assert.ok(verifyLedgerBackup(root, created.id).issues.some((i) => i.code === 'MANIFEST_SCHEMA_INVALID'));
  writeFileSync(manifestPath, originalManifest);

  assert.ok(verifyLedgerBackup(root, '../outside').issues.some((i) => i.code === 'BACKUP_PATH_TRAVERSAL'));
  assert.ok(verifyLedgerBackup(root, '').issues.some((i) => i.code === 'BACKUP_INVALID_ID'));
  assert.equal((await runCli(['backup', 'verify', '--root', root])).code, 2);
  assert.equal((await runCli(['backup', 'restore', '--root', root])).code, 2);
  assert.equal((await runCli(['backup', 'unknown', '--root', root])).code, 2);
  await assert.rejects(createLedgerBackup(root, { id: '../evil' }), { code: 'BACKUP_INVALID_ID' });
  await assert.rejects(createLedgerBackup(root, { id: created.id }), { code: 'BACKUP_EXISTS' });

  // I4: Sensitive custom --out paths (.ssh, .aws, .git, .env) are refused!
  const sensitiveParent = tempRoot(t, 'ano-sens-');
  for (const dirName of ['.ssh', '.aws', '.git', '.env']) {
    await assert.rejects(
      createLedgerBackup(root, { backupDir: join(sensitiveParent, dirName, 'backups') }),
      { code: 'BACKUP_SENSITIVE_PATH' },
    );
  }

  // I4: Symlinked parent directory for custom --out is refused!
  const symBase = tempRoot(t, 'ano-sym-out-');
  const realTarget = tempRoot(t, 'ano-sym-out-real-');
  let symOutOk = false;
  try {
    symlinkSync(realTarget, join(symBase, 'linked-parent'), process.platform === 'win32' ? 'junction' : 'dir');
    symOutOk = true;
  } catch { /* skip on restricted hosts */ }
  if (symOutOk) {
    await assert.rejects(
      createLedgerBackup(root, { backupDir: join(symBase, 'linked-parent', 'sub') }),
      { code: 'BACKUP_SYMLINK_REJECTED' },
    );
  }

  // Symlinked .ano directory is refused by createLedgerBackup and reported read-only by doctorLedger.
  const symRoot = tempRoot(t, 'ano-backup-sym-');
  const outsideTarget = tempRoot(t, 'ano-backup-outside-');
  let symOk = false;
  try {
    symlinkSync(outsideTarget, join(symRoot, '.ano'), process.platform === 'win32' ? 'junction' : 'dir');
    symOk = true;
  } catch { /* skip on restricted hosts */ }
  if (symOk) {
    const doc = doctorLedger(symRoot);
    assert.equal(doc.ok, false);
    assert.ok(doc.issues.some((i) => i.code === 'SYMLINK_DETECTED'));
    await assert.rejects(createLedgerBackup(symRoot), { code: 'BACKUP_SYMLINK_REJECTED' });
  }
});

test('I3 & M1: doctor ledger redacts secrets in text and JSON output, stays read-only, and unrelated commands with --out are not intercepted', async (t) => {
  assert.equal(
    redactSensitiveText('failed with Bearer eyJhbGciOi123456 and sk-secretkey999999 and password=topsecret'),
    'failed with Bearer [REDACTED] and [REDACTED_TOKEN] and password=[REDACTED]',
  );

  // Unrelated command with `--out` (M1) must NOT be intercepted by cli-backup.ts!
  const nonBackup = await runCli(['unknown-command', '--out']);
  assert.match(nonBackup.output, /Command is not implemented/u);
  assert.equal(nonBackup.output.includes('--out requires a directory path'), false);

  // Empty project: doctor ledger is 100% read-only.
  const emptyRoot = tempRoot(t, 'ano-doctor-empty-');
  const emptyCli = await runCli(['doctor', 'ledger', '--root', emptyRoot, '--json']);
  assert.equal(emptyCli.code, 0, emptyCli.output);
  const emptyReport = JSON.parse(emptyCli.output) as { schema: string; ok: boolean; readOnly: boolean; exists: boolean };
  assert.equal(emptyReport.schema, DOCTOR_LEDGER_SCHEMA);
  assert.equal(emptyReport.ok, true);
  assert.equal(emptyReport.readOnly, true);
  assert.equal(emptyReport.exists, false);
  assert.equal(existsSync(join(emptyRoot, '.ano')), false);

  // Corrupt segment whose error path/message contains synthetic secrets must be redacted in BOTH text and JSON!
  const root = tempRoot(t, 'ano-doctor-redact-');
  const ledgerDir = join(root, '.ano', 'ledger');
  mkdirSync(ledgerDir, { recursive: true });
  const secretToken = 'sk-live-secret9876543210';
  const bearerVal = 'eyJhbGciOiJIUzI1NiJ9.secretpayload';
  const secretSeg = join(ledgerDir, '2027-01-02T00-00-00-000Z-corrupt.jsonl');
  writeFileSync(
    secretSeg,
    `${JSON.stringify({ record: 'batch.begin', batch_id: `Bearer ${bearerVal} api_key=${secretToken}`, event_count: 1 })}\n{bad-json\n`,
  );

  const jsonCli = await runCli(['doctor', 'ledger', '--root', root, '--json']);
  const textCli = await runCli(['doctor', 'ledger', '--root', root]);
  assert.equal(jsonCli.code, 1);
  assert.equal(textCli.code, 1);
  assert.equal(jsonCli.output.includes(secretToken), false, 'JSON doctor output must redact sk- token');
  assert.equal(jsonCli.output.includes(bearerVal), false, 'JSON doctor output must redact Bearer token');
  assert.equal(textCli.output.includes(secretToken), false, 'text doctor output must redact sk- token');
  assert.equal(textCli.output.includes(bearerVal), false, 'text doctor output must redact Bearer token');
});

test('repair isolates corrupt live and archived segments without deleting them and respects dry-run', async (t) => {
  const root = tempRoot(t, 'ano-repair-');
  const s1 = await Ledger.open(root, { sessionId: 'good' });
  try { await s1.createTask('T-GOOD', ['src/good.ts'], 'Healthy segment'); } finally { s1.close(); }
  const s2 = await Ledger.open(root, { sessionId: 'bad' });
  try { await s2.createTask('T-BAD', ['src/bad.ts'], 'Will be corrupted'); } finally { s2.close(); }

  const ledgerDir = join(root, '.ano', 'ledger');
  const badSegName = listSegmentFiles(ledgerDir).find((name) => name.endsWith('-bad.jsonl'))!;
  const badSegPath = join(ledgerDir, badSegName);
  const corruptContent = readFileSync(badSegPath, 'utf8').replace('Will be corrupted', 'CORRUPTED BY DISK');
  writeFileSync(badSegPath, corruptContent, 'utf8');
  const corruptSha = sha256(Buffer.from(corruptContent, 'utf8'));

  const archiveDir = join(ledgerDir, ARCHIVE_DIR_NAME);
  mkdirSync(archiveDir, { recursive: true });
  const badArchivePath = join(archiveDir, '2026-01-01T00-00-00-000Z-corrupt-arch.jsonl.gz');
  writeFileSync(badArchivePath, Buffer.from('not-valid-gzip'));

  const dryRunText = await runCli(['backup', 'repair', '--root', root]);
  assert.equal(dryRunText.code, 1);
  assert.match(dryRunText.output, /dry-run/u);
  assert.equal(existsSync(badSegPath), true);
  assert.equal(existsSync(badArchivePath), true);

  const repairedText = await runCli(['backup', 'repair', '--root', root, '--confirm']);
  assert.equal(repairedText.code, 0, repairedText.output);
  assert.match(repairedText.output, /applied/u);
  assert.equal(existsSync(badSegPath), false);
  assert.equal(existsSync(badArchivePath), false);

  const preRepairItem = listLedgerBackups(root).find((b) => b.reason === 'pre-repair')!;
  assert.ok(preRepairItem);
  assert.equal(preRepairItem.corruptSnapshot, true);
  assert.ok(verifyLedgerBackup(root, preRepairItem.id).issues.some((i) => i.code === 'BACKUP_CORRUPT_SNAPSHOT'));
  await assert.rejects(restoreLedgerBackup(root, preRepairItem.id, { confirm: true }), LedgerBackupError);

  const qDirs = readdirSync(join(root, '.ano', 'quarantine'));
  assert.equal(qDirs.length, 1);
  assert.equal(sha256(readFileSync(join(root, '.ano', 'quarantine', qDirs[0]!, badSegName))), corruptSha);

  const afterRepair = await Ledger.open(root, { sessionId: 'after-repair' });
  try { assert.deepEqual(afterRepair.getTasks().map((task) => task.id), ['T-GOOD']); } finally { afterRepair.close(); }
});

test('doctor ledger detects observed-head missing, duplicate live/archive, stale checkpoint, ignored tails, and leftover locks', async (t) => {
  const root = tempRoot(t, 'ano-doctor-deep-');
  const s1 = await Ledger.open(root, { sessionId: 'first' });
  try { await s1.createTask('T-1', ['src/a.ts']); } finally { s1.close(); }
  const s2 = await Ledger.open(root, { sessionId: 'second' });
  try { await s2.createTask('T-2', ['src/b.ts']); } finally { s2.close(); }

  const ledgerDir = join(root, '.ano', 'ledger');
  const seg1Name = listSegmentFiles(ledgerDir).find((name) => name.endsWith('-first.jsonl'))!;
  const seg2Name = listSegmentFiles(ledgerDir).find((name) => name.endsWith('-second.jsonl'))!;
  const seg2Path = join(ledgerDir, seg2Name);

  mkdirSync(join(ledgerDir, ARCHIVE_DIR_NAME), { recursive: true });
  writeFileSync(join(ledgerDir, ARCHIVE_DIR_NAME, `${seg1Name}.gz`), gzipSync(readFileSync(join(ledgerDir, seg1Name))));
  appendFileSync(seg2Path, '{"record":"batch.begin","batch_id":"unclosed","event_count":1}\n{"partial');
  const rawSeg2Before = readFileSync(seg2Path);
  writeFileSync(join(root, '.ano', 'cache', CHECKPOINT_FILENAME), '{bad-checkpoint');
  writeFileSync(join(root, '.ano', 'cache', '.views.lock'), '{"pid":999999}');

  const report = doctorLedger(root);
  assert.equal(report.ok, false);
  assert.ok(report.issues.some((i) => i.code === 'DUPLICATE_LIVE_ARCHIVE'));
  assert.ok(report.issues.some((i) => i.code === 'IGNORED_TAIL'));
  assert.ok(report.issues.some((i) => i.code === 'LOCK_FILE_PRESENT'));
  assert.ok(report.issues.some((i) => i.code === 'CHECKPOINT_STALE_OR_INVALID'));
  assert.deepEqual(readFileSync(seg2Path), rawSeg2Before);

  rmSync(join(ledgerDir, seg1Name));
  rmSync(join(ledgerDir, ARCHIVE_DIR_NAME, `${seg1Name}.gz`));
  assert.ok(doctorLedger(root).issues.some((i) => i.code === 'OBSERVED_HEAD_ISSUE'));
});

test('.ano/backups/ is excluded from project scanning, source fingerprinting, and git tracking', async (t) => {
  const root = tempRoot(t, 'ano-backup-ignore-');
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, '.gitignore'), readFileSync(join(process.cwd(), '.gitignore'), 'utf8'));
  writeFileSync(join(root, 'package.json'), '{"name":"scan-check","version":"0.0.0"}\n');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'index.ts'), 'export const x = 1;\n');

  const fpBefore = await fingerprintTree(root);
  const ledger = await Ledger.open(root, { sessionId: 'ignore-test' });
  try { await ledger.createTask('T-IGN', ['src/index.ts']); } finally { ledger.close(); }
  const backup = await createLedgerBackup(root);
  const fpAfter = await fingerprintTree(root);

  assert.equal(fpAfter.hash, fpBefore.hash);
  assert.equal(isExcluded(`.ano/${BACKUP_DIR_NAME}/${backup.id}/manifest.json`), true);
  const ignored = execFileSync('git', ['check-ignore', `.ano/${BACKUP_DIR_NAME}/${backup.id}/manifest.json`], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  assert.ok(ignored.includes('.ano/backups/'));
  assert.equal((await runCli(['backup', 'create', '--root', root, '--out'])).code, 2);
  assert.equal((await runCli(['backup', 'list', '--root', root, '--backup-dir'])).code, 2);
});

test('PR #56 round-2 fixes: newer-version live ledger refuses confirmed restore, moved/copied interrupted tx reconciles via relative paths, and non-ledger files require --confirm', async (t) => {
  // 1. Confirmed restore against a newer-version live ledger MUST throw LedgerNewerVersionError
  //    (never downgraded to corruptSnapshot) and leave all live segments untouched!
  const rootNewer = tempRoot(t, 'ano-r2-newer-restore-');
  const sBase = await Ledger.open(rootNewer, { sessionId: 'base' });
  let segPath = '';
  try {
    await sBase.createTask('T-BASE', ['src/a.ts']);
    segPath = sBase.segmentPath;
  } finally { sBase.close(); }
  const goodBackup = await createLedgerBackup(rootNewer);
  const prevHash = lastHash(replayLedger(join(rootNewer, '.ano', 'ledger')).segments[0]!.events);
  const fe = {
    id: '01KF0000000000000000000099',
    hlc: { physical: Date.now() + 1000, logical: 0, actor: 'future' },
    actor: 'future',
    kind: 'future.record_added',
    payload: { note: 'v2' },
    prev_hash: prevHash,
  };
  const line = `${JSON.stringify(fe)}\n`;
  const batch = `${JSON.stringify({ record: 'batch.begin', batch_id: '01KF0000000000000000000098', event_count: 1 })}\n${line}${JSON.stringify({ record: 'batch.end', batch_id: '01KF0000000000000000000098', event_count: 1, checksum: sha256(line) })}\n`;
  const newerBytes = Buffer.concat([readFileSync(segPath), Buffer.from(batch, 'utf8')]);
  writeFileSync(segPath, newerBytes);

  await assert.rejects(restoreLedgerBackup(rootNewer, goodBackup.id, { confirm: true }), LedgerNewerVersionError);
  assert.deepEqual(readFileSync(segPath), newerBytes, 'newer-version live segment must remain untouched');
  assert.equal(listLedgerBackups(rootNewer).length, 1, 'must NOT create a corruptSnapshot pre-restore backup for newer-version ledger');
  assert.equal(existsSync(join(rootNewer, '.ano', 'quarantine')), false);

  // 2. Interrupted restore transaction stores ONLY project-relative paths and reconciles cleanly
  //    even after the project directory is moved or copied to a different location!
  const moveContainer = tempRoot(t, 'ano-r2-tx-move-');
  const origRoot = join(moveContainer, 'orig-project');
  const movedRoot = join(moveContainer, 'moved-project');
  const copiedRoot = join(moveContainer, 'copied-project');
  mkdirSync(origRoot, { recursive: true });
  const sm = await Ledger.open(origRoot, { sessionId: 'base' });
  try { await sm.createTask('T-ORIG', ['src/orig.ts']); } finally { sm.close(); }
  const backupForMove = await createLedgerBackup(origRoot);
  const sm2 = await Ledger.open(origRoot, { sessionId: 'after' });
  try { await sm2.createTask('T-AFTER', ['src/after.ts']); } finally { sm2.close(); }

  await assert.rejects(
    restoreLedgerBackup(origRoot, backupForMove.id, {
      confirm: true,
      onRestoreStage: (stage) => {
        if (stage === 'after-old-isolated-rename') throw new Error('CRASH_BEFORE_INSTALL');
      },
    }),
    /CRASH_BEFORE_INSTALL/u,
  );
  const txText = readFileSync(join(origRoot, '.ano', RESTORE_TX_FILENAME), 'utf8');
  assert.equal(txText.includes(origRoot), false, 'restore-transaction.json must not persist absolute project paths');

  // Copy before moving so we test BOTH copy and move recovery independently!
  cpSync(origRoot, copiedRoot, { recursive: true });
  renameSync(origRoot, movedRoot);

  for (const relocated of [movedRoot, copiedRoot]) {
    const recovered = await Ledger.open(relocated, { sessionId: 'reconcile-relocated' });
    try {
      assert.deepEqual(recovered.getTasks().map((task) => task.id), ['T-ORIG']);
    } finally { recovered.close(); }
    assert.equal(existsSync(join(relocated, '.ano', RESTORE_TX_FILENAME)), false);
  }

  // 3. Target `.ano/ledger/` containing ONLY non-ledger files (e.g. notes.txt) still requires `--confirm`,
  //    and with `--confirm` quarantines those files instead of losing them!
  const nonLedgerRoot = tempRoot(t, 'ano-r2-nonledger-');
  mkdirSync(join(nonLedgerRoot, '.ano', 'ledger'), { recursive: true });
  const extraNotePath = join(nonLedgerRoot, '.ano', 'ledger', 'notes.txt');
  writeFileSync(extraNotePath, 'important operator notes\n', 'utf8');

  const dryRes = await restoreLedgerBackup(nonLedgerRoot, goodBackup.path, { confirm: false });
  assert.equal(dryRes.ok, false);
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.requiresConfirm, true);
  assert.equal(dryRes.existingFilesCount, 1);
  assert.equal(readFileSync(extraNotePath, 'utf8'), 'important operator notes\n');

  const appliedRes = await restoreLedgerBackup(nonLedgerRoot, goodBackup.path, { confirm: true });
  assert.equal(appliedRes.ok, true);
  assert.equal(appliedRes.applied, true);
  assert.ok(appliedRes.quarantinedPreviousLedger);
  assert.equal(
    readFileSync(join(appliedRes.quarantinedPreviousLedger, 'notes.txt'), 'utf8'),
    'important operator notes\n',
    'non-ledger file in target directory must be preserved in quarantine',
  );
});
