import { createHash } from 'node:crypto';
import { chmod, copyFile, lstat, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { assertNoSymlinkBelow, ensureSafeDirectoryBelow } from '../core/paths.ts';
import { canonicalJson } from '../ledger/event.ts';
import { MigrationError } from '../ledger/migrate.ts';
import { assertSafeRelative, safeChild } from './paths.ts';

export const BACKUP_SCHEMA = 'ano.backup-manifest/1' as const;
const BACKUP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

export interface BackupSkippedEntry {
  path: string;
  reason: string;
}

export interface BackupManifest {
  schema: typeof BACKUP_SCHEMA;
  id: string;
  root: string;
  createdAt: string;
  pm: Array<{ path: string; sha256: string; bytes: number }>;
  ledger: Array<{ path: string; sha256: string; bytes: number }>;
  /** Sensitive files excluded from the backup; recorded explicitly, never silently absent. */
  skippedSensitive: BackupSkippedEntry[];
}

/**
 * Conservative sensitive-file policy (ADR-006 §2.5 "不自动读取秘密"): the
 * takeover backup, Connect scan, and Connect export must not collect
 * credentials, tokens, private keys, or environment files even when they live
 * under `.pm/` or the committed ledger.
 */
const SENSITIVE_DIRECTORY = /^(?:secrets?|credentials?|passwords?|tokens?|private(?:-?keys?)?|\.ssh|\.aws|\.gnupg|\.kube)$/iu;
const SENSITIVE_FILE_NAME = /(?:^|[._-])(?:secret|secrets|credential|credentials|password|passwords|token|tokens|api[-_]?key|private[-_]?key)(?:$|[._-])/iu;
const SENSITIVE_DOTFILES = /^\.(?:npmrc|netrc|pypirc|pgpass|htpasswd)$/iu;
const KEY_MATERIAL = /\.(?:pem|key|p12|pfx|kdbx|ppk|jks)$/iu;

export function sensitiveReason(path: string): string | null {
  const parts = path.split('/').filter((segment) => segment.length > 0);
  const base = parts.at(-1) ?? '';
  if (/^\.env(?:[.].*)?$/iu.test(base)) return 'environment file';
  if (SENSITIVE_DOTFILES.test(base)) return 'credential dotfile';
  if (parts.slice(0, -1).some((segment) => SENSITIVE_DIRECTORY.test(segment))) return 'sensitive directory';
  if (/^credentials\.json$/iu.test(base)) return 'credential store';
  if (SENSITIVE_FILE_NAME.test(base)) return 'sensitive file name';
  if (KEY_MATERIAL.test(base)) return 'key material';
  if (/^id_(?:rsa|ed25519|ecdsa|dsa)$/iu.test(base)) return 'ssh private key';
  return null;
}

function assertValidBackupId(id: string): string {
  if (!BACKUP_ID_PATTERN.test(id) || id.includes('..')) {
    throw new MigrationError(`Invalid backup id: ${id}`);
  }
  return id;
}

function validateManifestEntryPath(entryPath: unknown): string {
  if (typeof entryPath !== 'string') {
    throw new MigrationError('Backup manifest entry path must be a string');
  }
  try {
    return assertSafeRelative(entryPath);
  } catch (error) {
    throw new MigrationError(`Invalid backup manifest entry path ${entryPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function setPrivateModeIfPosix(path: string, mode: number): Promise<void> {
  if (process.platform === 'win32') return;
  try { await chmod(path, mode); } catch { /* ignore on filesystems without POSIX chmod */ }
}

function sha256(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

interface SnapshotTreeResult {
  included: Array<{ path: string; sha256: string; bytes: number }>;
  skippedSensitive: BackupSkippedEntry[];
}

async function snapshotTree(root: string, relative: string): Promise<SnapshotTreeResult> {
  const base = safeChild(root, ...relative.split('/'));
  assertNoSymlinkBelow(root, base);
  const included: Array<{ path: string; sha256: string; bytes: number }> = [];
  const skippedSensitive: BackupSkippedEntry[] = [];
  if (!existsSync(base)) return { included, skippedSensitive };
  const baseStats = await lstat(base);
  if (baseStats.isSymbolicLink()) {
    throw new MigrationError(`Refusing to follow symbolic link/junction in backup source: ${relative}`);
  }
  if (!baseStats.isDirectory()) {
    throw new MigrationError(`Backup source is not a directory: ${relative}`);
  }
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = join(dir, entry.name);
      const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
      const stats = await lstat(full);
      if (stats.isSymbolicLink()) {
        throw new MigrationError(`Refusing to follow symbolic link/junction in backup source: ${relative}/${rel}`);
      }
      if (stats.isDirectory()) await walk(full, rel);
      else if (stats.isFile()) {
        const reason = sensitiveReason(rel);
        if (reason !== null) {
          skippedSensitive.push({ path: rel, reason });
          continue;
        }
        const bytes = await readFile(full);
        included.push({ path: rel, sha256: sha256(bytes), bytes: bytes.length });
      }
    }
  };
  await walk(base, '');
  return { included, skippedSensitive };
}

export function backupDir(root: string): string {
  return join(resolve(root), '.ano', 'backup');
}

export async function listBackups(root: string): Promise<BackupManifest[]> {
  const projectRoot = resolve(root);
  const dir = backupDir(projectRoot);
  assertNoSymlinkBelow(projectRoot, dir);
  if (!existsSync(dir)) return [];
  const manifests: BackupManifest[] = [];
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!entry.isDirectory() || !BACKUP_ID_PATTERN.test(entry.name) || entry.name.includes('..')) continue;
    try {
      const manifestPath = safeChild(dir, entry.name, 'manifest.json');
      assertNoSymlinkBelow(projectRoot, manifestPath);
      manifests.push(JSON.parse(await readFile(manifestPath, 'utf8')) as BackupManifest);
    } catch {
      // A partial backup directory is ignored, never treated as usable.
    }
  }
  return manifests;
}

/**
 * Copy `.pm` and the committed ledger into an immutable backup directory with a
 * content-hash manifest. The source tree is never modified.
 */
export async function backupProject(root: string, id = `backup-${Date.now().toString(36)}`): Promise<BackupManifest> {
  const projectRoot = resolve(root);
  const safeId = assertValidBackupId(id);
  const rootBackupDir = backupDir(projectRoot);
  assertNoSymlinkBelow(projectRoot, rootBackupDir);
  const dir = safeChild(rootBackupDir, safeId);
  assertNoSymlinkBelow(projectRoot, dir);
  if (existsSync(dir)) throw new MigrationError(`Backup already exists: ${safeId}`);
  const [pmTree, ledgerTree] = await Promise.all([snapshotTree(projectRoot, '.pm'), snapshotTree(projectRoot, '.ano/ledger')]);
  const manifest: BackupManifest = {
    schema: BACKUP_SCHEMA,
    id: safeId,
    root: projectRoot,
    createdAt: new Date().toISOString(),
    pm: pmTree.included,
    ledger: ledgerTree.included,
    skippedSensitive: [...pmTree.skippedSensitive, ...ledgerTree.skippedSensitive],
  };
  ensureSafeDirectoryBelow(projectRoot, dir, PRIVATE_DIR_MODE);
  await setPrivateModeIfPosix(rootBackupDir, PRIVATE_DIR_MODE);
  await setPrivateModeIfPosix(dir, PRIVATE_DIR_MODE);
  const manifestPath = safeChild(dir, 'manifest.json');
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: PRIVATE_FILE_MODE });
  await setPrivateModeIfPosix(manifestPath, PRIVATE_FILE_MODE);
  for (const [relative, entries] of [['.pm', manifest.pm], ['.ano/ledger', manifest.ledger]] as const) {
    const sourceBase = safeChild(projectRoot, ...relative.split('/'));
    const targetBase = safeChild(dir, ...relative.split('/'));
    for (const entry of entries) {
      const safeRel = validateManifestEntryPath(entry.path);
      const source = safeChild(sourceBase, ...safeRel.split('/'));
      const target = safeChild(targetBase, ...safeRel.split('/'));
      assertNoSymlinkBelow(projectRoot, source);
      ensureSafeDirectoryBelow(projectRoot, dirname(target), PRIVATE_DIR_MODE);
      assertNoSymlinkBelow(projectRoot, target);
      await copyFile(source, target);
      await setPrivateModeIfPosix(target, PRIVATE_FILE_MODE);
    }
  }
  const verified = await verifyBackup(projectRoot, safeId);
  if (!verified.ok) {
    await rm(dir, { recursive: true, force: true });
    throw new MigrationError(`Backup verification failed: ${verified.errors.join(', ')}`);
  }
  return manifest;
}

export interface BackupVerification {
  ok: boolean;
  id: string;
  errors: string[];
  pm: number;
  ledger: number;
}

/** Verify every backed-up file against the manifest hashes before any restore. */
export async function verifyBackup(root: string, id: string): Promise<BackupVerification> {
  const projectRoot = resolve(root);
  let safeId: string;
  let dir: string;
  try {
    safeId = assertValidBackupId(id);
    const rootBackupDir = backupDir(projectRoot);
    assertNoSymlinkBelow(projectRoot, rootBackupDir);
    dir = safeChild(rootBackupDir, safeId);
    assertNoSymlinkBelow(projectRoot, dir);
  } catch (error) {
    return { ok: false, id, errors: [error instanceof Error ? error.message : String(error)], pm: 0, ledger: 0 };
  }
  const errors: string[] = [];
  let manifest: BackupManifest;
  try {
    const manifestPath = safeChild(dir, 'manifest.json');
    assertNoSymlinkBelow(projectRoot, manifestPath);
    manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as BackupManifest;
  } catch (error) {
    return { ok: false, id: safeId, errors: [`manifest unreadable: ${error instanceof Error ? error.message : String(error)}`], pm: 0, ledger: 0 };
  }
  if (manifest.schema !== BACKUP_SCHEMA || manifest.id !== safeId) errors.push('manifest schema/id mismatch');
  if (!Array.isArray(manifest.pm) || !Array.isArray(manifest.ledger)) {
    return { ok: false, id: safeId, errors: [...errors, 'manifest pm/ledger entries must be arrays'], pm: 0, ledger: 0 };
  }
  for (const [relative, entries] of [['.pm', manifest.pm], ['.ano/ledger', manifest.ledger]] as const) {
    const sectionBackupBase = safeChild(dir, ...relative.split('/'));
    const sectionProjectBase = safeChild(projectRoot, ...relative.split('/'));
    const seen = new Set<string>();
    for (const entry of entries) {
      let safeRel: string;
      let backupFile: string;
      try {
        safeRel = validateManifestEntryPath(entry?.path);
        if (seen.has(safeRel)) throw new MigrationError(`duplicate manifest entry ${relative}/${safeRel}`);
        seen.add(safeRel);
        if (typeof entry?.sha256 !== 'string' || !SHA256_PATTERN.test(entry.sha256)) {
          throw new MigrationError(`invalid sha256 for ${relative}/${safeRel}`);
        }
        // Prove BOTH backup source path and restore destination path stay strictly contained.
        backupFile = safeChild(sectionBackupBase, ...safeRel.split('/'));
        safeChild(sectionProjectBase, ...safeRel.split('/'));
        assertNoSymlinkBelow(projectRoot, backupFile);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
        continue;
      }
      try {
        const stats = await lstat(backupFile);
        if (stats.isSymbolicLink() || !stats.isFile()) {
          errors.push(`${relative}/${safeRel} is not a regular file`);
          continue;
        }
        const bytes = await readFile(backupFile);
        if (sha256(bytes) !== entry.sha256) errors.push(`${relative}/${safeRel} hash mismatch`);
      } catch {
        errors.push(`${relative}/${safeRel} missing`);
      }
    }
  }
  return { ok: errors.length === 0, id: safeId, errors, pm: manifest.pm.length, ledger: manifest.ledger.length };
}

/**
 * Restore a verified backup. Refuses when the backup manifest or any file fails
 * verification; never follows symlinks or writes outside `.pm` / `.ano/ledger`,
 * and never deletes ledger history to fake a rollback.
 */
export async function restoreProject(root: string, id: string): Promise<BackupManifest> {
  const projectRoot = resolve(root);
  const safeId = assertValidBackupId(id);
  const verification = await verifyBackup(projectRoot, safeId);
  if (!verification.ok) throw new MigrationError(`Refusing to restore backup ${safeId}: ${verification.errors.join(', ')}`);
  const dir = safeChild(backupDir(projectRoot), safeId);
  const manifestPath = safeChild(dir, 'manifest.json');
  assertNoSymlinkBelow(projectRoot, manifestPath);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as BackupManifest;
  for (const [relative, entries] of [['.pm', manifest.pm], ['.ano/ledger', manifest.ledger]] as const) {
    const sourceBase = safeChild(dir, ...relative.split('/'));
    const targetBase = safeChild(projectRoot, ...relative.split('/'));
    for (const entry of entries) {
      const safeRel = validateManifestEntryPath(entry.path);
      const source = safeChild(sourceBase, ...safeRel.split('/'));
      const target = safeChild(targetBase, ...safeRel.split('/'));
      assertNoSymlinkBelow(projectRoot, source);
      ensureSafeDirectoryBelow(projectRoot, dirname(target));
      assertNoSymlinkBelow(projectRoot, target);
      await copyFile(source, target);
    }
  }
  return manifest;
}

/** Stable identity for a backup manifest, used in evidence and confirmations. */
export function backupHash(manifest: BackupManifest): string {
  return sha256(canonicalJson({
    pm: manifest.pm,
    ledger: manifest.ledger,
    skippedSensitive: Array.isArray(manifest.skippedSensitive) ? manifest.skippedSensitive : [],
  }));
}
