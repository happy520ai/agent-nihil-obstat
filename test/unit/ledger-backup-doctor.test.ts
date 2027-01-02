import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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
  repairLedger,
  restoreLedgerBackup,
  verifyLedgerBackup,
} from '../../src/ledger/backup.ts';
import { listSegmentFiles } from '../../src/ledger/append.ts';
import { ARCHIVE_DIR_NAME, CHECKPOINT_FILENAME } from '../../src/ledger/checkpoint.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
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

test('backup create, list, verify, and restore work end-to-end with automatic pre-restore backup and zero deletion', async (t) => {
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

  // Archive one cold segment too so backup covers both live and archived segments.
  const coldName = listSegmentFiles(join(root, '.ano', 'ledger'))[0]!;
  const s2 = await Ledger.open(root, { sessionId: 'sess-2' });
  try {
    await s2.createTask('T-2', ['src/b.ts'], 'Second task');
    await s2.archiveColdSegments([coldName]);
  } finally { s2.close(); }

  // Empty list text mode before first backup.
  const emptyListText = await runCli(['backup', 'list', '--root', root]);
  assert.equal(emptyListText.code, 0);
  assert.match(emptyListText.output, /No ledger backups found/u);

  // 1. CLI create -> list -> verify (JSON + text modes)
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

  // Doctor on healthy archived + live ledger returns OK.
  const healthyDoc = doctorLedger(root);
  assert.equal(healthyDoc.ok, true);
  assert.equal(healthyDoc.segments.some((s) => s.location === 'archive' && s.status === 'ok'), true);

  // 2. Mutate the live ledger with a third task, then restore from backup #1 via text CLI.
  const s3 = await Ledger.open(root, { sessionId: 'sess-3' });
  try {
    await s3.createTask('T-3', ['src/c.ts'], 'Post-backup task');
  } finally { s3.close(); }

  const restoreText = await runCli(['backup', 'restore', created.id, '--root', root]);
  assert.equal(restoreText.code, 0, restoreText.output);
  assert.match(restoreText.output, /Restored ledger from backup:/u);
  assert.match(restoreText.output, /preRestoreBackupId:/u);

  // Reopened live ledger now matches backup #1 (T-1, T-2; NOT T-3), and pre-restore backup holds T-3!
  const reopened = await Ledger.open(root, { sessionId: 'post-restore' });
  try {
    assert.deepEqual(reopened.getTasks().map((task) => task.id).sort(), ['T-1', 'T-2']);
  } finally { reopened.close(); }

  const allBackups = listLedgerBackups(root);
  assert.equal(allBackups.length, 2);
  const preRestoreItem = allBackups.find((item) => item.reason === 'pre-restore')!;
  assert.ok(preRestoreItem);
  const preRestoreCheck = verifyLedgerBackup(root, preRestoreItem.id);
  assert.equal(preRestoreCheck.ok, true, JSON.stringify(preRestoreCheck.issues));

  // Restore forward to the automatic pre-restore backup via --json CLI and recover T-3!
  const restoredForwardCli = await runCli(['backup', 'restore', preRestoreItem.id, '--root', root, '--json']);
  assert.equal(restoredForwardCli.code, 0, restoredForwardCli.output);
  const forwardOpen = await Ledger.open(root, { sessionId: 'post-forward' });
  try {
    assert.deepEqual(forwardOpen.getTasks().map((task) => task.id).sort(), ['T-1', 'T-2', 'T-3']);
  } finally { forwardOpen.close(); }

  // Custom external --out backup directory works too.
  const externalOut = tempRoot(t, 'ano-backup-ext-');
  const extCreate = await runCli(['backup', 'create', '--root', root, '--out', externalOut]);
  assert.equal(extCreate.code, 0, extCreate.output);
  assert.match(extCreate.output, /Backup created:/u);
  assert.equal(listLedgerBackups(root, { backupDir: externalOut }).length, 1);
});

test('backup verify and restore reject tampered files, broken seals, manifest path traversal, extra files, and symlinks', async (t) => {
  const root = tempRoot(t, 'ano-backup-sec-');
  const s1 = await Ledger.open(root, { sessionId: 'sec-1' });
  try { await s1.createTask('T-SEC', ['src/sec.ts'], 'Secret safe'); } finally { s1.close(); }

  const created = await createLedgerBackup(root);
  const backupLedgerDir = join(created.path, 'ledger');
  const segName = created.manifest.files[0]!.path;
  const segPath = join(backupLedgerDir, segName);
  const originalBytes = readFileSync(segPath);
  const manifestPath = join(created.path, 'manifest.json');
  const originalManifest = readFileSync(manifestPath, 'utf8');

  // 1. Tampering 1 byte of a backed-up segment fails verify and blocks restore.
  writeFileSync(segPath, originalBytes.toString('utf8').replace('Secret safe', 'Tamper safe'), 'utf8');
  const badSha = verifyLedgerBackup(root, created.id);
  assert.equal(badSha.ok, false);
  assert.ok(badSha.issues.some((i) => i.code === 'BACKUP_SHA256_MISMATCH'));
  const badVerifyText = await runCli(['backup', 'verify', created.id, '--root', root]);
  assert.equal(badVerifyText.code, 1);
  assert.match(badVerifyText.output, /BACKUP_SHA256_MISMATCH/u);
  const badRestoreJson = await runCli(['backup', 'restore', created.id, '--root', root, '--json']);
  assert.equal(badRestoreJson.code, 1);
  assert.equal((JSON.parse(badRestoreJson.output) as { ok: boolean }).ok, false);
  const badRestoreText = await runCli(['backup', 'restore', created.id, '--root', root]);
  assert.equal(badRestoreText.code, 1);
  writeFileSync(segPath, originalBytes);

  // 2. Tampering manifest seal fails verify and list reports manifestValid=false.
  const badSealManifest = JSON.parse(originalManifest) as Record<string, unknown>;
  badSealManifest['manifestSha256'] = '0'.repeat(64);
  writeFileSync(manifestPath, JSON.stringify(badSealManifest));
  assert.ok(verifyLedgerBackup(root, created.id).issues.some((i) => i.code === 'MANIFEST_SEAL_MISMATCH'));
  assert.equal(listLedgerBackups(root)[0]!.manifestValid, false);

  // 3. Invalid JSON in manifest fails verify and list reports manifestValid=false.
  writeFileSync(manifestPath, '{corrupt-json');
  assert.ok(verifyLedgerBackup(root, created.id).issues.some((i) => i.code === 'MANIFEST_UNREADABLE'));
  assert.equal(listLedgerBackups(root)[0]!.manifestValid, false);
  writeFileSync(manifestPath, originalManifest);

  // 4. Unlisted extra file & unexpected subdir in backup fail verify.
  const extraPath = join(backupLedgerDir, 'rogue.jsonl');
  writeFileSync(extraPath, '{}\n');
  mkdirSync(join(backupLedgerDir, 'unexpected-dir'));
  const withExtra = verifyLedgerBackup(root, created.id);
  assert.equal(withExtra.ok, false);
  assert.ok(withExtra.issues.some((i) => i.code === 'BACKUP_UNLISTED_FILE'));
  assert.ok(withExtra.issues.some((i) => i.code === 'BACKUP_UNEXPECTED_DIR'));
  rmSync(extraPath);
  rmSync(join(backupLedgerDir, 'unexpected-dir'), { recursive: true });

  // 5. Manifest path traversal entry is rejected strictly (S6 PR #39 T7 defense).
  assert.equal(isAllowedBackupRelPath('../escape.jsonl'), false);
  assert.equal(isAllowedBackupRelPath('/etc/passwd'), false);
  assert.equal(isAllowedBackupRelPath('archive\\..\\x.jsonl'), false);
  assert.equal(isAllowedBackupRelPath('archive/sub/x.jsonl.gz'), false);
  assert.equal(isAllowedBackupRelPath('format.json'), true);
  const evilManifest = JSON.parse(originalManifest) as Record<string, unknown>;
  evilManifest['files'] = [{ path: '../../escape.jsonl', bytes: 1, sha256: 'a'.repeat(64) }];
  writeFileSync(manifestPath, JSON.stringify(evilManifest));
  const traversalCheck = verifyLedgerBackup(root, created.id);
  assert.equal(traversalCheck.ok, false);
  assert.ok(traversalCheck.issues.some((i) => i.code === 'MANIFEST_SCHEMA_INVALID'));
  writeFileSync(manifestPath, originalManifest);

  // 6. Backup ID path traversal & missing target arguments are rejected.
  assert.ok(verifyLedgerBackup(root, '../outside').issues.some((i) => i.code === 'BACKUP_PATH_TRAVERSAL'));
  assert.ok(verifyLedgerBackup(root, '').issues.some((i) => i.code === 'BACKUP_INVALID_ID'));
  assert.equal((await runCli(['backup', 'verify', '--root', root])).code, 2);
  assert.equal((await runCli(['backup', 'restore', '--root', root])).code, 2);
  assert.equal((await runCli(['backup', 'unknown', '--root', root])).code, 2);
  await assert.rejects(createLedgerBackup(root, { id: '../evil' }), { code: 'BACKUP_INVALID_ID' });
  await assert.rejects(createLedgerBackup(root, { id: created.id }), { code: 'BACKUP_EXISTS' });

  // 7. Symlinked .ano directory is refused by createLedgerBackup and reported read-only by doctorLedger (S6 PR #39 T6 defense).
  const symRoot = tempRoot(t, 'ano-backup-sym-');
  const outsideTarget = tempRoot(t, 'ano-backup-outside-');
  let symOk = false;
  try {
    symlinkSync(outsideTarget, join(symRoot, '.ano'), process.platform === 'win32' ? 'junction' : 'dir');
    symOk = true;
  } catch { /* host without symlink/junction creation skips symlink sub-case */ }
  if (symOk) {
    const doc = doctorLedger(symRoot);
    assert.equal(doc.ok, false);
    assert.ok(doc.issues.some((i) => i.code === 'SYMLINK_DETECTED'));
    await assert.rejects(createLedgerBackup(symRoot), { code: 'BACKUP_SYMLINK_REJECTED' });
  }
});

test('doctor ledger is strictly read-only and repair isolates corrupt live and archived segments without deleting them', async (t) => {
  // 1. On an empty project without .ano, `ano doctor ledger` must NOT create `.ano`.
  const emptyRoot = tempRoot(t, 'ano-doctor-empty-');
  const emptyCli = await runCli(['doctor', 'ledger', '--root', emptyRoot, '--json']);
  assert.equal(emptyCli.code, 0, emptyCli.output);
  const emptyReport = JSON.parse(emptyCli.output) as { schema: string; ok: boolean; readOnly: boolean; exists: boolean };
  assert.equal(emptyReport.schema, DOCTOR_LEDGER_SCHEMA);
  assert.equal(emptyReport.ok, true);
  assert.equal(emptyReport.readOnly, true);
  assert.equal(emptyReport.exists, false);
  assert.equal(existsSync(join(emptyRoot, '.ano')), false, 'doctor ledger must be strictly read-only');

  // Healthy repair is a no-op (dry-run & confirmed).
  const healthyRepair = await repairLedger(emptyRoot, { confirm: false });
  assert.equal(healthyRepair.ok, true);
  assert.equal(healthyRepair.repaired, false);
  const healthyRepairCli = await runCli(['backup', 'repair', '--root', emptyRoot]);
  assert.equal(healthyRepairCli.code, 0);

  // 2. Corrupt a live segment AND an archived segment; doctor detects both read-only; repair isolates both without deleting!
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

  // Doctor reports both corrupt live segment and corrupt archive, writing nothing.
  const filesBefore = readdirSync(join(root, '.ano')).sort();
  const docCli = await runCli(['doctor', 'ledger', '--root', root, '--json']);
  assert.equal(docCli.code, 1);
  const doc = JSON.parse(docCli.output) as { ok: boolean; issues: Array<{ code: string; path?: string }> };
  assert.equal(doc.ok, false);
  assert.ok(doc.issues.some((i) => i.code === 'CORRUPT_SEGMENT' && i.path?.endsWith(badSegName)));
  assert.ok(doc.issues.some((i) => i.code === 'CORRUPT_ARCHIVE'));
  assert.deepEqual(readdirSync(join(root, '.ano')).sort(), filesBefore, 'doctor ledger must not write any files');

  const docText = await runCli(['doctor', 'ledger', '--root', root]);
  assert.equal(docText.code, 1);
  assert.match(docText.output, /ISSUES FOUND/u);

  // Dry-run repair makes zero writes.
  const dryRunText = await runCli(['backup', 'repair', '--root', root]);
  assert.equal(dryRunText.code, 1);
  assert.match(dryRunText.output, /dry-run/u);
  assert.equal(existsSync(badSegPath), true);
  assert.equal(existsSync(badArchivePath), true);

  // Confirmed repair isolates both bad files to .ano/quarantine/ AND keeps a pre-repair forensic backup!
  const repairedText = await runCli(['backup', 'repair', '--root', root, '--confirm']);
  assert.equal(repairedText.code, 0, repairedText.output);
  assert.match(repairedText.output, /applied/u);
  assert.equal(existsSync(badSegPath), false);
  assert.equal(existsSync(badArchivePath), false);

  // Pre-repair backup exists as a corruptSnapshot (refused for direct restore, preserved for forensics).
  const preRepairItem = listLedgerBackups(root).find((b) => b.reason === 'pre-repair')!;
  assert.ok(preRepairItem);
  assert.equal(preRepairItem.corruptSnapshot, true);
  const preRepairVerify = verifyLedgerBackup(root, preRepairItem.id);
  assert.equal(preRepairVerify.ok, false);
  assert.ok(preRepairVerify.issues.some((i) => i.code === 'BACKUP_CORRUPT_SNAPSHOT'));
  await assert.rejects(restoreLedgerBackup(root, preRepairItem.id), LedgerBackupError);

  // Quarantined files preserve exact corrupted bytes.
  const qDirs = readdirSync(join(root, '.ano', 'quarantine'));
  assert.equal(qDirs.length, 1);
  const qDir = join(root, '.ano', 'quarantine', qDirs[0]!);
  assert.equal(sha256(readFileSync(join(qDir, badSegName))), corruptSha);

  // Ledger now opens cleanly with T-GOOD intact!
  const afterRepair = await Ledger.open(root, { sessionId: 'after-repair' });
  try {
    assert.deepEqual(afterRepair.getTasks().map((task) => task.id), ['T-GOOD']);
  } finally { afterRepair.close(); }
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

  // Add duplicate archive copy of seg1 + partial tail on seg2 + corrupt checkpoint + leftover lock.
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
  assert.deepEqual(readFileSync(seg2Path), rawSeg2Before, 'doctor ledger must never truncate tails');

  // Removing both copies of seg1 triggers OBSERVED_HEAD_ISSUE on seg2.
  rmSync(join(ledgerDir, seg1Name));
  rmSync(join(ledgerDir, ARCHIVE_DIR_NAME, `${seg1Name}.gz`));
  const reportMissing = doctorLedger(root);
  assert.equal(reportMissing.ok, false);
  assert.ok(reportMissing.issues.some((i) => i.code === 'OBSERVED_HEAD_ISSUE'));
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

  assert.equal(fpAfter.hash, fpBefore.hash, 'creating a backup in .ano/backups/ must never affect project source fingerprint');
  assert.equal(isExcluded(`.ano/${BACKUP_DIR_NAME}/${backup.id}/manifest.json`), true);

  // Verify git ignores .ano/backups/ (git check-ignore exits 0).
  const ignored = execFileSync('git', ['check-ignore', `.ano/${BACKUP_DIR_NAME}/${backup.id}/manifest.json`], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  assert.ok(ignored.includes('.ano/backups/'));

  // Verify text output mode of CLI commands too (non-JSON paths).
  const textList = await runCli(['backup', 'list', '--root', root]);
  assert.equal(textList.code, 0);
  assert.match(textList.output, new RegExp(backup.id));
  const textDoctor = await runCli(['doctor', 'ledger', '--root', root]);
  assert.equal(textDoctor.code, 0);
  assert.match(textDoctor.output, /Ledger doctor \(read-only\): OK/u);
  assert.equal((await runCli(['backup', 'create', '--root', root, '--out'])).code, 2);
  assert.equal((await runCli(['backup', 'list', '--root', root, '--backup-dir'])).code, 2);
});

test('backup verify detects missing files, missing ledger dir, broken hash chains, and duplicate event IDs in doctor', async (t) => {
  const root = tempRoot(t, 'ano-backup-edge-');
  const s1 = await Ledger.open(root, { sessionId: 'edge-1' });
  try { await s1.createTask('T-E1', ['src/e1.ts'], 'Edge 1'); } finally { s1.close(); }

  const created = await createLedgerBackup(root);
  const segRel = created.manifest.files[0]!.path;
  const backupSegPath = join(created.path, 'ledger', segRel);
  const savedSegBytes = readFileSync(backupSegPath);

  // 1. Missing backed-up file -> BACKUP_FILE_MISSING.
  rmSync(backupSegPath);
  const missingFile = verifyLedgerBackup(root, created.id);
  assert.equal(missingFile.ok, false);
  assert.ok(missingFile.issues.some((i) => i.code === 'BACKUP_FILE_MISSING'));

  // 2. Truncated file -> BACKUP_SIZE_MISMATCH + BACKUP_SHA256_MISMATCH.
  writeFileSync(backupSegPath, savedSegBytes.subarray(0, 10));
  const shortFile = verifyLedgerBackup(root, created.id);
  assert.equal(shortFile.ok, false);
  assert.ok(shortFile.issues.some((i) => i.code === 'BACKUP_SIZE_MISMATCH'));
  writeFileSync(backupSegPath, savedSegBytes);

  // 3. Missing backup ledger/ directory -> BACKUP_LEDGER_MISSING.
  rmSync(join(created.path, 'ledger'), { recursive: true, force: true });
  const missingLedgerDir = verifyLedgerBackup(root, created.id);
  assert.equal(missingLedgerDir.ok, false);
  assert.ok(missingLedgerDir.issues.some((i) => i.code === 'BACKUP_LEDGER_MISSING'));

  // 4. Duplicate event ID across two live segments -> doctorLedger reports DUPLICATE_EVENT_ID.
  const ledgerDir = join(root, '.ano', 'ledger');
  const origSeg = listSegmentFiles(ledgerDir)[0]!;
  writeFileSync(join(ledgerDir, '2027-01-02T00-00-01-000Z-dup.jsonl'), readFileSync(join(ledgerDir, origSeg)));
  const dupReport = doctorLedger(root);
  assert.equal(dupReport.ok, false);
  assert.ok(dupReport.duplicateEventIds.length > 0);
  assert.ok(dupReport.issues.some((i) => i.code === 'DUPLICATE_EVENT_ID'));

  // 5. Broken prev_hash chain in a segment -> doctorLedger reports BROKEN_HASH_CHAIN.
  rmSync(join(ledgerDir, '2027-01-02T00-00-01-000Z-dup.jsonl'));
  const lines = readFileSync(join(ledgerDir, origSeg), 'utf8').trim().split('\n');
  const headerEv = JSON.parse(lines[0]!) as Record<string, unknown>;
  headerEv['prev_hash'] = 'f'.repeat(64);
  writeFileSync(join(ledgerDir, '2027-01-02T00-00-02-000Z-badchain.jsonl'), `${JSON.stringify(headerEv)}\n`, 'utf8');
  const chainReport = doctorLedger(root);
  assert.equal(chainReport.ok, false);
  assert.ok(chainReport.issues.some((i) => i.code === 'BROKEN_HASH_CHAIN'));
});
