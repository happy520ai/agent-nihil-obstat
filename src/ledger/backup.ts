import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { withFileLock } from '../core/lock.ts';
import { ulid } from '../core/ulid.ts';
import { listSegmentFiles, scanSegment, scanSegmentFile } from './append.ts';
import {
  ARCHIVE_DIR_NAME,
  CHECKPOINT_FILENAME,
  listArchivedSegmentNames,
  readArchivedSegmentBytes,
  readVerifiedCheckpoint,
  verifyCheckpointAgainstDisk,
} from './checkpoint.ts';
import { canonicalJson, eventChain, hashEvent, LedgerIntegrityError, type LedgerEvent } from './event.ts';
import { replayLedger } from './replay.ts';
import { viewDigest } from './views.ts';

export const BACKUP_DIR_NAME = 'backups';
export const QUARANTINE_DIR_NAME = 'quarantine';
export const BACKUP_MANIFEST_SCHEMA = 'ano.ledger-backup.v1' as const;
export const DOCTOR_LEDGER_SCHEMA = 'ano.doctor-ledger.v1' as const;

const sha256Regex = /^[a-f0-9]{64}$/u;
const backupIdRegex = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const liveSegmentRelRegex = /^[A-Za-z0-9._-]+\.jsonl$/u;
const archiveSegmentRelRegex = /^archive\/[A-Za-z0-9._-]+\.jsonl\.gz$/u;

export function isAllowedBackupRelPath(relPath: string): boolean {
  if (!relPath || relPath.includes('\\') || relPath.includes('..') || isAbsolute(relPath)) return false;
  return relPath === 'format.json' || liveSegmentRelRegex.test(relPath) || archiveSegmentRelRegex.test(relPath);
}

const backupFileEntrySchema = z.object({
  path: z.string().refine(isAllowedBackupRelPath, 'disallowed backup relative path'),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(sha256Regex),
}).strict();

const backupManifestBodySchema = z.object({
  schema: z.literal(BACKUP_MANIFEST_SCHEMA),
  id: z.string().regex(backupIdRegex),
  createdAt: z.string().datetime(),
  reason: z.enum(['manual', 'pre-restore', 'pre-repair']),
  corruptSnapshot: z.boolean(),
  corruptNote: z.string().optional(),
  eventCount: z.number().int().nonnegative().nullable(),
  segmentCount: z.number().int().nonnegative(),
  viewDigest: z.string().regex(sha256Regex).nullable(),
  files: z.array(backupFileEntrySchema),
}).strict();

const backupManifestSchema = backupManifestBodySchema.extend({
  manifestSha256: z.string().regex(sha256Regex),
}).strict();

export type BackupFileEntry = z.infer<typeof backupFileEntrySchema>;
export type LedgerBackupManifestBody = z.infer<typeof backupManifestBodySchema>;
export type LedgerBackupManifest = z.infer<typeof backupManifestSchema>;

export class LedgerBackupError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'LedgerBackupError';
    this.code = code;
  }
}

export interface CreateBackupOptions {
  readonly backupDir?: string;
  readonly reason?: 'manual' | 'pre-restore' | 'pre-repair';
  readonly allowCorrupt?: boolean;
  readonly id?: string;
  readonly now?: () => number;
}

export interface CreateBackupResult {
  readonly id: string;
  readonly path: string;
  readonly manifest: LedgerBackupManifest;
}

export interface BackupVerifyIssue {
  readonly code: string;
  readonly path?: string;
  readonly message: string;
}

export interface BackupVerifyResult {
  readonly ok: boolean;
  readonly id: string | null;
  readonly path: string;
  readonly corruptSnapshot: boolean;
  readonly eventCount: number | null;
  readonly segmentCount: number;
  readonly filesChecked: number;
  readonly issues: readonly BackupVerifyIssue[];
}

export interface BackupListItem {
  readonly id: string;
  readonly path: string;
  readonly createdAt: string | null;
  readonly reason: string | null;
  readonly corruptSnapshot: boolean;
  readonly eventCount: number | null;
  readonly segmentCount: number | null;
  readonly fileCount: number | null;
  readonly manifestValid: boolean;
}

export interface RestoreBackupResult {
  readonly ok: true;
  readonly restoredFrom: string;
  readonly backupPath: string;
  readonly preRestoreBackupId: string | null;
  readonly preRestoreBackupPath: string | null;
  readonly quarantinedPreviousLedger: string | null;
  readonly eventCount: number;
  readonly segmentCount: number;
  readonly filesRestored: number;
  readonly viewDigest: string;
}

export interface DoctorSegmentCheck {
  readonly name: string;
  readonly location: 'live' | 'archive';
  readonly relPath: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly eventCount: number | null;
  readonly committedBytes: number | null;
  readonly ignoredTail: boolean;
  readonly hashChainValid: boolean;
  readonly status: 'ok' | 'ignored-tail' | 'corrupt' | 'duplicate-live-archive';
  readonly error?: string;
}

export interface DoctorLedgerIssue {
  readonly severity: 'error' | 'warning';
  readonly code: string;
  readonly path?: string;
  readonly message: string;
  readonly recommendation: string;
}

export interface LedgerDoctorReport {
  readonly schema: typeof DOCTOR_LEDGER_SCHEMA;
  readonly ok: boolean;
  readonly readOnly: true;
  readonly root: string;
  readonly ledgerDir: string;
  readonly exists: boolean;
  readonly segmentCount: number;
  readonly eventCount: number;
  readonly segments: readonly DoctorSegmentCheck[];
  readonly duplicateEventIds: readonly string[];
  readonly observedIssues: readonly { readonly segment: string; readonly path: string; readonly reason: string }[];
  readonly locks: readonly { readonly path: string; readonly name: string; readonly bytes: number }[];
  readonly checkpoint: { readonly present: boolean; readonly valid: boolean | null };
  readonly backups: { readonly dir: string; readonly count: number; readonly latestId: string | null };
  readonly issues: readonly DoctorLedgerIssue[];
}

export interface QuarantinedFileRecord {
  readonly originalRelPath: string;
  readonly quarantinedPath: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly reason: string;
}

export interface RepairLedgerResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly repaired: boolean;
  readonly preRepairBackupId: string | null;
  readonly quarantineDir: string | null;
  readonly quarantined: readonly QuarantinedFileRecord[];
  readonly remainingErrors: number;
  readonly report: LedgerDoctorReport;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined;
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function syncDirIfSupported(directory: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(directory, 'r');
  try { fsyncSync(fd); }
  catch (error) {
    if (errorCode(error) === 'EINVAL' || errorCode(error) === 'ENOTSUP') return;
    throw error;
  } finally { closeSync(fd); }
}

function writeDurableFile(filePath: string, bytes: Buffer): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const fd = openSync(filePath, 'wx');
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset, null);
      if (written === 0) throw new Error(`Write made no progress for ${filePath}`);
      offset += written;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Walk every path component under `base` using `lstatSync` and refuse any
 * symbolic link or NTFS junction. Missing tail components are allowed only
 * when `allowMissing` is true.
 */
function assertNoSymlinks(base: string, segments: readonly string[], allowMissing = true): string {
  let current = resolve(base);
  for (const part of segments) {
    if (!part || part === '.' || part === '..' || part.includes('/') || part.includes('\\')) {
      throw new LedgerBackupError('BACKUP_INVALID_PATH', `Unsafe path segment: ${part}`);
    }
    current = join(current, part);
    try {
      const st = lstatSync(current);
      if (st.isSymbolicLink()) {
        throw new LedgerBackupError('BACKUP_SYMLINK_REJECTED', `Refusing to follow symbolic link or junction: ${current}`);
      }
    } catch (error) {
      if (error instanceof LedgerBackupError) throw error;
      if (allowMissing && errorCode(error) === 'ENOENT') return join(current, ...segments.slice(segments.indexOf(part) + 1));
      throw error;
    }
  }
  return current;
}

function computeManifestSeal(body: LedgerBackupManifestBody): string {
  return sha256(canonicalJson(body));
}

function defaultBackupId(nowMs: number): string {
  const iso = new Date(nowMs).toISOString().replace(/[:.]/gu, '-');
  return `${iso}-${ulid(nowMs, randomBytes(10))}`;
}

function backupsRootFor(root: string, customDir?: string): string {
  if (customDir !== undefined) {
    const resolved = resolve(customDir);
    try {
      if (lstatSync(resolved).isSymbolicLink()) {
        throw new LedgerBackupError('BACKUP_SYMLINK_REJECTED', `Refusing symlinked backup directory: ${resolved}`);
      }
    } catch (error) {
      if (error instanceof LedgerBackupError) throw error;
      if (errorCode(error) !== 'ENOENT') throw error;
    }
    return resolved;
  }
  return assertNoSymlinks(root, ['.ano', BACKUP_DIR_NAME], true);
}

function resolveBackupTarget(root: string, backupIdOrPath: string, customDir?: string): string {
  if (!backupIdOrPath || backupIdOrPath.trim().length === 0) {
    throw new LedgerBackupError('BACKUP_INVALID_ID', 'Backup id or path must be non-empty');
  }
  const baseBackups = backupsRootFor(root, customDir);
  if (backupIdRegex.test(backupIdOrPath)) {
    const target = assertNoSymlinks(baseBackups, [backupIdOrPath], false);
    const rel = relative(baseBackups, target);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
      throw new LedgerBackupError('BACKUP_PATH_TRAVERSAL', `Backup target escapes backups directory: ${backupIdOrPath}`);
    }
    return target;
  }
  // If caller passed a path containing separators, allow only an existing
  // directory whose path components are not symlinks (and reject `..` traversal
  // inside `.ano/backups`).
  if (backupIdOrPath.includes('..')) {
    throw new LedgerBackupError('BACKUP_PATH_TRAVERSAL', `Refusing backup path containing '..': ${backupIdOrPath}`);
  }
  const candidate = resolve(backupIdOrPath);
  const st = lstatSync(candidate);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new LedgerBackupError('BACKUP_SYMLINK_REJECTED', `Backup path must be a regular directory: ${candidate}`);
  }
  return candidate;
}

function collectLedgerFiles(ledgerDir: string): Array<{ relPath: string; fullPath: string; bytes: Buffer; sha256: string }> {
  const files: Array<{ relPath: string; fullPath: string; bytes: Buffer; sha256: string }> = [];
  let rootEntries;
  try {
    rootEntries = readdirSync(ledgerDir, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return files;
    throw error;
  }
  for (const entry of rootEntries) {
    const full = join(ledgerDir, entry.name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      throw new LedgerBackupError('BACKUP_SYMLINK_REJECTED', `Refusing symlink inside ledger: ${full}`);
    }
    if (st.isFile() && isAllowedBackupRelPath(entry.name)) {
      const bytes = readFileSync(full);
      files.push({ relPath: entry.name, fullPath: full, bytes, sha256: sha256(bytes) });
    }
  }
  const archiveDir = join(ledgerDir, ARCHIVE_DIR_NAME);
  let archiveEntries;
  try {
    const ast = lstatSync(archiveDir);
    if (ast.isSymbolicLink()) {
      throw new LedgerBackupError('BACKUP_SYMLINK_REJECTED', `Refusing symlinked archive directory: ${archiveDir}`);
    }
    if (ast.isDirectory()) archiveEntries = readdirSync(archiveDir, { withFileTypes: true });
  } catch (error) {
    if (error instanceof LedgerBackupError) throw error;
    if (errorCode(error) !== 'ENOENT') throw error;
  }
  if (archiveEntries !== undefined) {
    for (const entry of archiveEntries) {
      const full = join(archiveDir, entry.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new LedgerBackupError('BACKUP_SYMLINK_REJECTED', `Refusing symlink inside archive: ${full}`);
      }
      const relPath = `${ARCHIVE_DIR_NAME}/${entry.name}`;
      if (st.isFile() && isAllowedBackupRelPath(relPath)) {
        const bytes = readFileSync(full);
        files.push({ relPath, fullPath: full, bytes, sha256: sha256(bytes) });
      }
    }
  }
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return files;
}

function createBackupUnlocked(root: string, options: CreateBackupOptions = {}): CreateBackupResult {
  const resolvedRoot = resolve(root);
  const ledgerDir = assertNoSymlinks(resolvedRoot, ['.ano', 'ledger'], true);
  const backupsDir = backupsRootFor(resolvedRoot, options.backupDir);
  const nowMs = (options.now ?? Date.now)();
  const id = options.id ?? defaultBackupId(nowMs);
  if (!backupIdRegex.test(id)) {
    throw new LedgerBackupError('BACKUP_INVALID_ID', `Invalid backup id: ${id}`);
  }
  const reason = options.reason ?? 'manual';

  let corruptSnapshot = false;
  let corruptNote: string | undefined;
  let eventCount: number | null = 0;
  let digest: string | null = viewDigest([]);
  let segmentCount = 0;

  try {
    const replay = replayLedger(ledgerDir);
    for (const seg of replay.segments) {
      if (!eventChain(seg.events)) {
        throw new LedgerIntegrityError(`Invalid hash chain in segment ${seg.name}`);
      }
    }
    eventCount = replay.entries.length;
    segmentCount = replay.segments.length;
    digest = viewDigest(replay.entries);
  } catch (error) {
    if (options.allowCorrupt !== true) throw error;
    corruptSnapshot = true;
    corruptNote = error instanceof Error ? error.message : String(error);
    eventCount = null;
    digest = null;
  }

  const collected = collectLedgerFiles(ledgerDir);
  if (corruptSnapshot) {
    segmentCount = collected.filter((file) => file.relPath !== 'format.json').length;
  }

  mkdirSync(backupsDir, { recursive: true });
  const finalDir = join(backupsDir, id);
  if (existsSync(finalDir)) {
    throw new LedgerBackupError('BACKUP_EXISTS', `Backup ${id} already exists at ${finalDir}`);
  }
  const stagingDir = join(backupsDir, `.${id}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const stagingLedgerDir = join(stagingDir, 'ledger');
  mkdirSync(stagingLedgerDir, { recursive: true });

  try {
    let hasArchive = false;
    for (const file of collected) {
      const target = join(stagingLedgerDir, ...file.relPath.split('/'));
      if (file.relPath.startsWith(`${ARCHIVE_DIR_NAME}/`)) hasArchive = true;
      writeDurableFile(target, file.bytes);
    }
    const body: LedgerBackupManifestBody = {
      schema: BACKUP_MANIFEST_SCHEMA,
      id,
      createdAt: new Date(nowMs).toISOString(),
      reason,
      corruptSnapshot,
      ...(corruptNote === undefined ? {} : { corruptNote }),
      eventCount,
      segmentCount,
      viewDigest: digest,
      files: collected.map((file) => ({ path: file.relPath, bytes: file.bytes.length, sha256: file.sha256 })),
    };
    const manifest: LedgerBackupManifest = { ...body, manifestSha256: computeManifestSeal(body) };
    writeDurableFile(join(stagingDir, 'manifest.json'), Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'));
    if (hasArchive) syncDirIfSupported(join(stagingLedgerDir, ARCHIVE_DIR_NAME));
    syncDirIfSupported(stagingLedgerDir);
    syncDirIfSupported(stagingDir);
    renameSync(stagingDir, finalDir);
    syncDirIfSupported(backupsDir);
    return { id, path: finalDir, manifest };
  } catch (error) {
    try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* retain original error */ }
    throw error;
  }
}

export async function createLedgerBackup(root: string, options: CreateBackupOptions = {}): Promise<CreateBackupResult> {
  const resolvedRoot = resolve(root);
  assertNoSymlinks(resolvedRoot, ['.ano', 'cache'], true);
  const viewsLock = join(resolvedRoot, '.ano', 'cache', '.views.lock');
  return withFileLock(viewsLock, async () => createBackupUnlocked(resolvedRoot, options));
}

export function verifyLedgerBackup(
  root: string,
  backupIdOrPath: string,
  options: { readonly backupDir?: string } = {},
): BackupVerifyResult {
  const resolvedRoot = resolve(root);
  let backupDir: string;
  try {
    backupDir = resolveBackupTarget(resolvedRoot, backupIdOrPath, options.backupDir);
  } catch (error) {
    return {
      ok: false,
      id: null,
      path: backupIdOrPath,
      corruptSnapshot: false,
      eventCount: null,
      segmentCount: 0,
      filesChecked: 0,
      issues: [{
        code: error instanceof LedgerBackupError ? error.code : 'BACKUP_UNREADABLE',
        message: error instanceof Error ? error.message : String(error),
      }],
    };
  }

  const issues: BackupVerifyIssue[] = [];
  const manifestPath = join(backupDir, 'manifest.json');
  let rawManifest: unknown;
  try {
    const st = lstatSync(manifestPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      issues.push({ code: 'MANIFEST_INVALID', path: 'manifest.json', message: 'manifest.json must be a regular file' });
      return { ok: false, id: null, path: backupDir, corruptSnapshot: false, eventCount: null, segmentCount: 0, filesChecked: 0, issues };
    }
    rawManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    issues.push({
      code: 'MANIFEST_UNREADABLE',
      path: 'manifest.json',
      message: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, id: null, path: backupDir, corruptSnapshot: false, eventCount: null, segmentCount: 0, filesChecked: 0, issues };
  }

  const parsed = backupManifestSchema.safeParse(rawManifest);
  if (!parsed.success) {
    issues.push({
      code: 'MANIFEST_SCHEMA_INVALID',
      path: 'manifest.json',
      message: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
    });
    return { ok: false, id: null, path: backupDir, corruptSnapshot: false, eventCount: null, segmentCount: 0, filesChecked: 0, issues };
  }

  const manifest = parsed.data;
  const { manifestSha256, ...body } = manifest;
  if (computeManifestSeal(body) !== manifestSha256) {
    issues.push({ code: 'MANIFEST_SEAL_MISMATCH', path: 'manifest.json', message: 'Backup manifest seal SHA-256 mismatch' });
  }

  const backupLedgerDir = join(backupDir, 'ledger');
  try {
    const st = lstatSync(backupLedgerDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      issues.push({ code: 'BACKUP_LEDGER_INVALID', path: 'ledger', message: 'Backup ledger/ directory must be a regular directory' });
    }
  } catch {
    issues.push({ code: 'BACKUP_LEDGER_MISSING', path: 'ledger', message: 'Backup ledger/ directory is missing' });
  }

  const expectedPaths = new Set<string>();
  let filesChecked = 0;
  for (const entry of manifest.files) {
    if (expectedPaths.has(entry.path)) {
      issues.push({ code: 'MANIFEST_DUPLICATE_PATH', path: entry.path, message: `Duplicate file entry in manifest: ${entry.path}` });
      continue;
    }
    expectedPaths.add(entry.path);
    const parts = entry.path.split('/');
    let fullPath: string;
    try {
      fullPath = assertNoSymlinks(backupLedgerDir, parts, false);
    } catch (error) {
      issues.push({
        code: error instanceof LedgerBackupError ? error.code : 'BACKUP_FILE_MISSING',
        path: entry.path,
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const rel = relative(backupLedgerDir, fullPath).replaceAll('\\', '/');
    if (rel !== entry.path) {
      issues.push({ code: 'BACKUP_PATH_TRAVERSAL', path: entry.path, message: `Resolved path ${rel} does not match ${entry.path}` });
      continue;
    }
    const st = lstatSync(fullPath);
    if (!st.isFile()) {
      issues.push({ code: 'BACKUP_NOT_A_FILE', path: entry.path, message: `Backup entry is not a regular file: ${entry.path}` });
      continue;
    }
    const bytes = readFileSync(fullPath);
    filesChecked += 1;
    if (bytes.length !== entry.bytes) {
      issues.push({
        code: 'BACKUP_SIZE_MISMATCH',
        path: entry.path,
        message: `File ${entry.path} size mismatch: expected ${entry.bytes}, got ${bytes.length}`,
      });
    }
    const actualSha = sha256(bytes);
    if (actualSha !== entry.sha256) {
      issues.push({
        code: 'BACKUP_SHA256_MISMATCH',
        path: entry.path,
        message: `File ${entry.path} SHA-256 mismatch: expected ${entry.sha256}, got ${actualSha}`,
      });
    }
  }

  // Check for unexpected extra files in backup ledger/ or ledger/archive/
  if (issues.every((issue) => issue.code !== 'BACKUP_LEDGER_MISSING' && issue.code !== 'BACKUP_LEDGER_INVALID')) {
    const checkExtra = (dir: string, prefix: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        const st = lstatSync(full);
        if (st.isSymbolicLink()) {
          issues.push({ code: 'BACKUP_SYMLINK_REJECTED', path: `${prefix}${entry.name}`, message: `Unexpected symlink in backup: ${prefix}${entry.name}` });
          continue;
        }
        if (st.isDirectory()) {
          if (prefix === '' && entry.name === ARCHIVE_DIR_NAME) {
            checkExtra(full, `${ARCHIVE_DIR_NAME}/`);
          } else {
            issues.push({ code: 'BACKUP_UNEXPECTED_DIR', path: `${prefix}${entry.name}`, message: `Unexpected directory in backup: ${prefix}${entry.name}` });
          }
          continue;
        }
        const rel = `${prefix}${entry.name}`;
        if (!expectedPaths.has(rel)) {
          issues.push({ code: 'BACKUP_UNLISTED_FILE', path: rel, message: `Unlisted file present in backup payload: ${rel}` });
        }
      }
    };
    checkExtra(backupLedgerDir, '');
  }

  if (manifest.corruptSnapshot) {
    issues.push({
      code: 'BACKUP_CORRUPT_SNAPSHOT',
      message: `Backup ${manifest.id} is a pre-restore/pre-repair forensic snapshot of a damaged ledger (${manifest.corruptNote ?? 'corrupt'}) and cannot be restored directly`,
    });
  } else if (issues.length === 0) {
    try {
      const replay = replayLedger(backupLedgerDir);
      for (const seg of replay.segments) {
        if (!eventChain(seg.events)) {
          issues.push({ code: 'BACKUP_BROKEN_HASH_CHAIN', path: seg.name, message: `Broken hash chain in backed-up segment ${seg.name}` });
        }
      }
      if (manifest.eventCount !== null && replay.entries.length !== manifest.eventCount) {
        issues.push({
          code: 'BACKUP_EVENT_COUNT_MISMATCH',
          message: `Replayed event count (${replay.entries.length}) disagrees with manifest (${manifest.eventCount})`,
        });
      }
      if (replay.segments.length !== manifest.segmentCount) {
        issues.push({
          code: 'BACKUP_SEGMENT_COUNT_MISMATCH',
          message: `Replayed segment count (${replay.segments.length}) disagrees with manifest (${manifest.segmentCount})`,
        });
      }
      const actualDigest = viewDigest(replay.entries);
      if (manifest.viewDigest !== null && actualDigest !== manifest.viewDigest) {
        issues.push({
          code: 'BACKUP_DIGEST_MISMATCH',
          message: `Replayed viewDigest (${actualDigest}) disagrees with manifest (${manifest.viewDigest})`,
        });
      }
    } catch (error) {
      issues.push({
        code: 'BACKUP_REPLAY_FAILED',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    ok: issues.length === 0,
    id: manifest.id,
    path: backupDir,
    corruptSnapshot: manifest.corruptSnapshot,
    eventCount: manifest.eventCount,
    segmentCount: manifest.segmentCount,
    filesChecked,
    issues,
  };
}

export function listLedgerBackups(root: string, options: { readonly backupDir?: string } = {}): BackupListItem[] {
  const backupsDir = backupsRootFor(resolve(root), options.backupDir);
  let entries;
  try {
    entries = readdirSync(backupsDir, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
  const items: BackupListItem[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = join(backupsDir, entry.name);
    let st;
    try { st = lstatSync(full); } catch { continue; }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    const manifestPath = join(full, 'manifest.json');
    try {
      const parsed = backupManifestSchema.safeParse(JSON.parse(readFileSync(manifestPath, 'utf8')));
      if (parsed.success) {
        const { manifestSha256, ...body } = parsed.data;
        const sealOk = computeManifestSeal(body) === manifestSha256;
        items.push({
          id: parsed.data.id,
          path: full,
          createdAt: parsed.data.createdAt,
          reason: parsed.data.reason,
          corruptSnapshot: parsed.data.corruptSnapshot,
          eventCount: parsed.data.eventCount,
          segmentCount: parsed.data.segmentCount,
          fileCount: parsed.data.files.length,
          manifestValid: sealOk,
        });
        continue;
      }
    } catch { /* report invalid manifest below */ }
    items.push({
      id: entry.name,
      path: full,
      createdAt: null,
      reason: null,
      corruptSnapshot: false,
      eventCount: null,
      segmentCount: null,
      fileCount: null,
      manifestValid: false,
    });
  }
  items.sort((a, b) => (b.createdAt ?? b.id).localeCompare(a.createdAt ?? a.id));
  return items;
}

export async function restoreLedgerBackup(
  root: string,
  backupIdOrPath: string,
  options: { readonly backupDir?: string; readonly now?: () => number } = {},
): Promise<RestoreBackupResult> {
  const resolvedRoot = resolve(root);
  const verification = verifyLedgerBackup(resolvedRoot, backupIdOrPath, options);
  if (!verification.ok || verification.id === null) {
    const detail = verification.issues.map((issue) => `${issue.code}: ${issue.message}`).join('; ');
    throw new LedgerBackupError('BACKUP_VERIFY_FAILED', `Refusing to restore unverified backup: ${detail}`);
  }
  const manifest = backupManifestSchema.parse(JSON.parse(readFileSync(join(verification.path, 'manifest.json'), 'utf8')));
  assertNoSymlinks(resolvedRoot, ['.ano', 'cache'], true);
  assertNoSymlinks(resolvedRoot, ['.ano', 'ledger'], true);

  const viewsLock = join(resolvedRoot, '.ano', 'cache', '.views.lock');
  return withFileLock(viewsLock, async () => {
    // Re-verify under lock before mutating anything.
    const lockedVerify = verifyLedgerBackup(resolvedRoot, backupIdOrPath, options);
    if (!lockedVerify.ok) {
      const detail = lockedVerify.issues.map((issue) => `${issue.code}: ${issue.message}`).join('; ');
      throw new LedgerBackupError('BACKUP_VERIFY_FAILED', `Backup failed verification under lock: ${detail}`);
    }

    const anoDir = join(resolvedRoot, '.ano');
    const liveLedgerDir = join(anoDir, 'ledger');
    const nowMs = (options.now ?? Date.now)();
    const token = randomBytes(6).toString('hex');

    // Step 1: Automatically back up current ledger state before modifying anything.
    let preRestoreBackupId: string | null = null;
    let preRestoreBackupPath: string | null = null;
    if (existsSync(liveLedgerDir)) {
      const existingFiles = collectLedgerFiles(liveLedgerDir);
      if (existingFiles.length > 0) {
        const preBackup = createBackupUnlocked(resolvedRoot, {
          ...(options.backupDir === undefined ? {} : { backupDir: options.backupDir }),
          reason: 'pre-restore',
          allowCorrupt: true,
          now: () => nowMs,
        });
        preRestoreBackupId = preBackup.id;
        preRestoreBackupPath = preBackup.path;
      }
    }

    // Step 2: Stage verified backup files into a sibling temporary directory.
    mkdirSync(anoDir, { recursive: true });
    const stagingLedgerDir = join(anoDir, `.ledger.restore.${process.pid}.${token}.tmp`);
    mkdirSync(stagingLedgerDir, { recursive: true });
    let hasArchive = false;
    try {
      for (const entry of manifest.files) {
        const src = join(verification.path, 'ledger', ...entry.path.split('/'));
        const bytes = readFileSync(src);
        if (sha256(bytes) !== entry.sha256 || bytes.length !== entry.bytes) {
          throw new LedgerBackupError('BACKUP_SHA256_MISMATCH', `Backup file ${entry.path} changed during restore`);
        }
        if (entry.path.startsWith(`${ARCHIVE_DIR_NAME}/`)) hasArchive = true;
        writeDurableFile(join(stagingLedgerDir, ...entry.path.split('/')), bytes);
      }
      if (hasArchive) syncDirIfSupported(join(stagingLedgerDir, ARCHIVE_DIR_NAME));
      syncDirIfSupported(stagingLedgerDir);
    } catch (error) {
      try { rmSync(stagingLedgerDir, { recursive: true, force: true }); } catch { /* retain error */ }
      throw error;
    }

    // Step 3: Isolate (never delete!) the previous live ledger directory, then move staged ledger into place.
    let quarantinedPreviousLedger: string | null = null;
    if (existsSync(liveLedgerDir)) {
      const quarantineRoot = assertNoSymlinks(resolvedRoot, ['.ano', QUARANTINE_DIR_NAME], true);
      const qDir = join(quarantineRoot, `pre-restore-${new Date(nowMs).toISOString().replace(/[:.]/gu, '-')}-${token}`);
      mkdirSync(qDir, { recursive: true });
      quarantinedPreviousLedger = join(qDir, 'ledger');
      renameSync(liveLedgerDir, quarantinedPreviousLedger);
      syncDirIfSupported(qDir);
    }
    try {
      renameSync(stagingLedgerDir, liveLedgerDir);
    } catch (error) {
      if (quarantinedPreviousLedger !== null && !existsSync(liveLedgerDir)) {
        try { renameSync(quarantinedPreviousLedger, liveLedgerDir); } catch { /* retain error */ }
      }
      try { rmSync(stagingLedgerDir, { recursive: true, force: true }); } catch { /* retain error */ }
      throw error;
    }
    syncDirIfSupported(anoDir);
    syncDirIfSupported(resolvedRoot);

    // Invalidate rebuildable checkpoint cache so next open rebuilds views.db from restored segments.
    const checkpointPath = join(anoDir, 'cache', CHECKPOINT_FILENAME);
    try { unlinkSync(checkpointPath); } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }

    // Step 4: Verify the restored live ledger hash chains and file SHA-256 digests.
    const postReplay = replayLedger(liveLedgerDir);
    for (const seg of postReplay.segments) {
      if (!eventChain(seg.events)) {
        throw new LedgerIntegrityError(`Restored segment ${seg.name} failed hash chain verification`);
      }
    }
    const postDigest = viewDigest(postReplay.entries);
    if (manifest.viewDigest !== null && postDigest !== manifest.viewDigest) {
      throw new LedgerIntegrityError(`Restored ledger viewDigest (${postDigest}) does not match backup (${manifest.viewDigest})`);
    }
    return {
      ok: true,
      restoredFrom: manifest.id,
      backupPath: verification.path,
      preRestoreBackupId,
      preRestoreBackupPath,
      quarantinedPreviousLedger,
      eventCount: postReplay.entries.length,
      segmentCount: postReplay.segments.length,
      filesRestored: manifest.files.length,
      viewDigest: postDigest,
    };
  });
}

function inspectLocksReadOnly(root: string): Array<{ path: string; name: string; bytes: number }> {
  const found: Array<{ path: string; name: string; bytes: number }> = [];
  for (const relDir of [['.ano', 'ledger'], ['.ano', 'cache']] as const) {
    const dir = join(root, ...relDir);
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.name.endsWith('.lock')) continue;
      const full = join(dir, entry.name);
      try {
        const st = lstatSync(full);
        if (st.isFile()) found.push({ path: `${relDir.join('/')}/${entry.name}`, name: entry.name, bytes: st.size });
      } catch { /* ignore */ }
    }
  }
  return found;
}

/**
 * Strictly read-only ledger diagnostics (`ano doctor ledger`).
 * Never creates `.ano`, never acquires locks, and never writes or deletes any file.
 */
export function doctorLedger(root: string, options: { readonly backupDir?: string } = {}): LedgerDoctorReport {
  const resolvedRoot = resolve(root);
  const ledgerDir = join(resolvedRoot, '.ano', 'ledger');
  const issues: DoctorLedgerIssue[] = [];
  const segments: DoctorSegmentCheck[] = [];

  // 1. Check symlinks / junctions read-only.
  for (const parts of [
    ['.ano'],
    ['.ano', 'ledger'],
    ['.ano', 'ledger', ARCHIVE_DIR_NAME],
    ['.ano', 'cache'],
    ['.ano', BACKUP_DIR_NAME],
  ] as const) {
    const full = join(resolvedRoot, ...parts);
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        issues.push({
          severity: 'error',
          code: 'SYMLINK_DETECTED',
          path: parts.join('/'),
          message: `Symbolic link or junction detected at ${parts.join('/')}`,
          recommendation: 'Replace the symlink/junction with a real local directory owned by this project.',
        });
      }
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        issues.push({
          severity: 'error',
          code: 'PATH_UNREADABLE',
          path: parts.join('/'),
          message: `Unable to stat ${parts.join('/')}: ${error instanceof Error ? error.message : String(error)}`,
          recommendation: 'Check filesystem permissions.',
        });
      }
    }
  }

  let ledgerExists = false;
  try {
    const st = lstatSync(ledgerDir);
    ledgerExists = st.isDirectory() && !st.isSymbolicLink();
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      issues.push({
        severity: 'error',
        code: 'LEDGER_DIR_UNREADABLE',
        path: '.ano/ledger',
        message: error instanceof Error ? error.message : String(error),
        recommendation: 'Check filesystem permissions on .ano/ledger.',
      });
    }
  }

  const liveNames = ledgerExists ? listSegmentFiles(ledgerDir) : [];
  const archivedNames = ledgerExists ? listArchivedSegmentNames(ledgerDir) : [];
  const liveSet = new Set(liveNames);
  const archivedSet = new Set(archivedNames);
  const parsedEventsBySegment = new Map<string, LedgerEvent[]>();
  const heads = new Map<string, string>();
  const seenEventIds = new Map<string, string>();
  const duplicateEventIds = new Set<string>();
  let totalEvents = 0;

  // 2. Inspect every live segment independently.
  for (const name of liveNames) {
    const segPath = join(ledgerDir, name);
    const relPath = `.ano/ledger/${name}`;
    try {
      const st = lstatSync(segPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        issues.push({
          severity: 'error',
          code: 'SEGMENT_NOT_REGULAR_FILE',
          path: relPath,
          message: `Live segment ${name} is a symlink or non-regular file`,
          recommendation: 'Isolate the non-regular entry before opening the ledger.',
        });
        continue;
      }
      const scanned = scanSegmentFile(segPath);
      const chainOk = eventChain(scanned.events);
      const isDuplicate = archivedSet.has(name);
      const status = !chainOk
        ? 'corrupt'
        : isDuplicate
          ? 'duplicate-live-archive'
          : scanned.ignoredTail
            ? 'ignored-tail'
            : 'ok';
      segments.push({
        name,
        location: 'live',
        relPath,
        bytes: st.size,
        sha256: scanned.fileSha256,
        eventCount: scanned.events.length,
        committedBytes: scanned.committedBytes,
        ignoredTail: scanned.ignoredTail,
        hashChainValid: chainOk,
        status,
        ...(chainOk ? {} : { error: 'Broken event hash chain' }),
      });
      if (!chainOk) {
        issues.push({
          severity: 'error',
          code: 'BROKEN_HASH_CHAIN',
          path: relPath,
          message: `Segment ${name} has a broken hash chain`,
          recommendation: 'Run `ano backup repair --confirm` to quarantine the damaged segment or restore from a verified backup.',
        });
      } else {
        parsedEventsBySegment.set(name, scanned.events);
        totalEvents += scanned.events.length;
        if (scanned.events[0]) heads.set(name, hashEvent(scanned.events[0]));
        for (const ev of scanned.events) {
          if (seenEventIds.has(ev.id)) duplicateEventIds.add(ev.id);
          else seenEventIds.set(ev.id, name);
        }
      }
      if (scanned.ignoredTail) {
        issues.push({
          severity: 'warning',
          code: 'IGNORED_TAIL',
          path: relPath,
          message: `Segment ${name} has an uncommitted partial tail (${st.size - scanned.committedBytes} trailing bytes)`,
          recommendation: 'Reopening with the owning session truncates the uncommitted tail automatically.',
        });
      }
      if (isDuplicate) {
        issues.push({
          severity: 'error',
          code: 'DUPLICATE_LIVE_ARCHIVE',
          path: relPath,
          message: `Segment ${name} exists as both a live .jsonl and archived .jsonl.gz`,
          recommendation: 'Verify byte equivalence or run `ano backup repair --confirm` to isolate mismatched copies.',
        });
      }
    } catch (error) {
      const bytes = existsSync(segPath) ? readFileSync(segPath) : Buffer.alloc(0);
      const message = error instanceof Error ? error.message : String(error);
      segments.push({
        name,
        location: 'live',
        relPath,
        bytes: bytes.length,
        sha256: sha256(bytes),
        eventCount: null,
        committedBytes: null,
        ignoredTail: false,
        hashChainValid: false,
        status: 'corrupt',
        error: message,
      });
      issues.push({
        severity: 'error',
        code: 'CORRUPT_SEGMENT',
        path: relPath,
        message: `Live segment ${name} failed integrity check: ${message}`,
        recommendation: 'Run `ano backup repair --confirm` to isolate the damaged file into .ano/quarantine/ (never deleted) or restore from a verified backup.',
      });
    }
  }

  // 3. Inspect every archived segment independently.
  for (const name of archivedNames) {
    const archivePath = join(ledgerDir, ARCHIVE_DIR_NAME, `${name}.gz`);
    const relPath = `.ano/ledger/${ARCHIVE_DIR_NAME}/${name}.gz`;
    try {
      const gzBytes = readFileSync(archivePath);
      const { bytes, archiveSha256 } = readArchivedSegmentBytes(archivePath);
      const scanned = scanSegment(bytes);
      const chainOk = !scanned.ignoredTail && eventChain(scanned.events);
      const isDuplicate = liveSet.has(name);
      const status = !chainOk ? 'corrupt' : isDuplicate ? 'duplicate-live-archive' : 'ok';
      segments.push({
        name,
        location: 'archive',
        relPath,
        bytes: gzBytes.length,
        sha256: archiveSha256,
        eventCount: scanned.events.length,
        committedBytes: scanned.committedBytes,
        ignoredTail: scanned.ignoredTail,
        hashChainValid: chainOk,
        status,
        ...(chainOk ? {} : { error: scanned.ignoredTail ? 'Unsealed archive tail' : 'Broken event hash chain' }),
      });
      if (!chainOk) {
        issues.push({
          severity: 'error',
          code: 'CORRUPT_ARCHIVE',
          path: relPath,
          message: `Archived segment ${name}.gz is invalid or has a broken hash chain`,
          recommendation: 'Run `ano backup repair --confirm` to isolate the damaged archive or restore from a verified backup.',
        });
      } else if (!isDuplicate) {
        parsedEventsBySegment.set(name, scanned.events);
        totalEvents += scanned.events.length;
        if (scanned.events[0]) heads.set(name, hashEvent(scanned.events[0]));
        for (const ev of scanned.events) {
          if (seenEventIds.has(ev.id)) duplicateEventIds.add(ev.id);
          else seenEventIds.set(ev.id, name);
        }
      }
    } catch (error) {
      const raw = existsSync(archivePath) ? readFileSync(archivePath) : Buffer.alloc(0);
      const message = error instanceof Error ? error.message : String(error);
      segments.push({
        name,
        location: 'archive',
        relPath,
        bytes: raw.length,
        sha256: sha256(raw),
        eventCount: null,
        committedBytes: null,
        ignoredTail: false,
        hashChainValid: false,
        status: 'corrupt',
        error: message,
      });
      issues.push({
        severity: 'error',
        code: 'CORRUPT_ARCHIVE',
        path: relPath,
        message: `Archived segment ${name}.gz failed integrity check: ${message}`,
        recommendation: 'Run `ano backup repair --confirm` to isolate the damaged archive into .ano/quarantine/ or restore from a verified backup.',
      });
    }
  }

  // 4. Cross-segment observed-head checks (read-only).
  const observedIssues: Array<{ segment: string; path: string; reason: string }> = [];
  const observedPathRegex = /^[^/\\]+\.jsonl$/u;
  for (const [segName, events] of parsedEventsBySegment) {
    const first = events[0];
    if (!first || first.kind !== 'segment.started') continue;
    const observed = first.payload['observed'];
    if (observed === undefined || observed === null || typeof observed !== 'object' || Array.isArray(observed)) continue;
    for (const [targetName, expectedHead] of Object.entries(observed as Record<string, unknown>)) {
      if (!observedPathRegex.test(targetName) || typeof expectedHead !== 'string' || !sha256Regex.test(expectedHead)) {
        observedIssues.push({ segment: segName, path: targetName, reason: 'malformed' });
        continue;
      }
      if (targetName === segName) continue;
      const actualHead = heads.get(targetName);
      if (actualHead === undefined) observedIssues.push({ segment: segName, path: targetName, reason: 'missing' });
      else if (actualHead !== expectedHead) observedIssues.push({ segment: segName, path: targetName, reason: 'head-mismatch' });
    }
  }
  for (const obs of observedIssues) {
    issues.push({
      severity: 'error',
      code: 'OBSERVED_HEAD_ISSUE',
      path: `.ano/ledger/${obs.path}`,
      message: `Segment ${obs.segment} observed ${obs.path} (${obs.reason})`,
      recommendation: 'Restore the missing/altered segment from a verified backup.',
    });
  }
  if (duplicateEventIds.size > 0) {
    issues.push({
      severity: 'error',
      code: 'DUPLICATE_EVENT_ID',
      message: `Duplicate committed event ID(s): ${[...duplicateEventIds].sort().slice(0, 5).join(', ')}`,
      recommendation: 'Restore from a verified backup.',
    });
  }

  // 5. Inspect leftover lock files read-only.
  const locks = inspectLocksReadOnly(resolvedRoot);
  for (const lock of locks) {
    issues.push({
      severity: 'warning',
      code: 'LOCK_FILE_PRESENT',
      path: lock.path,
      message: `Lock file present at ${lock.path} (${lock.bytes} bytes)`,
      recommendation: 'Confirm whether an ANO writer is currently running; dead locks are reclaimed automatically on next open.',
    });
  }

  // 6. Inspect checkpoint read-only (no SQLite writes).
  const checkpointPath = join(resolvedRoot, '.ano', 'cache', CHECKPOINT_FILENAME);
  let checkpointPresent = false;
  let checkpointValid: boolean | null = null;
  if (existsSync(checkpointPath)) {
    checkpointPresent = true;
    const verified = readVerifiedCheckpoint(checkpointPath);
    checkpointValid = verified !== undefined && ledgerExists && verifyCheckpointAgainstDisk(ledgerDir, verified);
    if (!checkpointValid) {
      issues.push({
        severity: 'warning',
        code: 'CHECKPOINT_STALE_OR_INVALID',
        path: `.ano/cache/${CHECKPOINT_FILENAME}`,
        message: 'views.checkpoint.json is stale or invalid; next open will rebuild from segments',
        recommendation: 'No action required unless ledger segments themselves report errors.',
      });
    }
  }

  // 7. Backups summary read-only (never throw on symlinked .ano already recorded in issues).
  let backupsDir = join(resolvedRoot, '.ano', BACKUP_DIR_NAME);
  let backupsList: BackupListItem[] = [];
  try {
    backupsDir = backupsRootFor(resolvedRoot, options.backupDir);
    backupsList = listLedgerBackups(resolvedRoot, options);
  } catch (error) {
    if (!(error instanceof LedgerBackupError && error.code === 'BACKUP_SYMLINK_REJECTED')) {
      issues.push({
        severity: 'warning',
        code: 'BACKUPS_UNREADABLE',
        path: '.ano/backups',
        message: error instanceof Error ? error.message : String(error),
        recommendation: 'Inspect .ano/backups permissions.',
      });
    }
  }

  const hasErrors = issues.some((issue) => issue.severity === 'error');
  return {
    schema: DOCTOR_LEDGER_SCHEMA,
    ok: !hasErrors,
    readOnly: true,
    root: resolvedRoot,
    ledgerDir,
    exists: ledgerExists,
    segmentCount: segments.length,
    eventCount: totalEvents,
    segments,
    duplicateEventIds: [...duplicateEventIds].sort(),
    observedIssues,
    locks,
    checkpoint: { present: checkpointPresent, valid: checkpointValid },
    backups: { dir: backupsDir, count: backupsList.length, latestId: backupsList[0]?.id ?? null },
    issues,
  };
}

/**
 * Quarantine-only ledger repair: isolates corrupt segment/archive files into
 * `.ano/quarantine/repair-<timestamp>-<token>/` after taking an automatic
 * `pre-repair` backup. NEVER deletes any ledger file.
 *
 * Defaults to dry-run (`confirm: false`, zero writes).
 */
export async function repairLedger(
  root: string,
  options: { readonly confirm?: boolean; readonly backupDir?: string; readonly now?: () => number } = {},
): Promise<RepairLedgerResult> {
  const resolvedRoot = resolve(root);
  const initialReport = doctorLedger(resolvedRoot, options);
  const candidates = initialReport.segments.filter((seg) => seg.status === 'corrupt');

  if (candidates.length === 0) {
    return {
      ok: initialReport.ok,
      dryRun: options.confirm !== true,
      repaired: false,
      preRepairBackupId: null,
      quarantineDir: null,
      quarantined: [],
      remainingErrors: initialReport.issues.filter((i) => i.severity === 'error').length,
      report: initialReport,
    };
  }

  if (options.confirm !== true) {
    return {
      ok: false,
      dryRun: true,
      repaired: false,
      preRepairBackupId: null,
      quarantineDir: null,
      quarantined: candidates.map((seg) => ({
        originalRelPath: seg.relPath,
        quarantinedPath: `(dry-run) .ano/${QUARANTINE_DIR_NAME}/repair-<timestamp>/${seg.name}${seg.location === 'archive' ? '.gz' : ''}`,
        bytes: seg.bytes,
        sha256: seg.sha256,
        reason: seg.error ?? 'corrupt segment',
      })),
      remainingErrors: initialReport.issues.filter((i) => i.severity === 'error').length,
      report: initialReport,
    };
  }

  assertNoSymlinks(resolvedRoot, ['.ano', 'cache'], true);
  assertNoSymlinks(resolvedRoot, ['.ano', 'ledger'], true);
  const viewsLock = join(resolvedRoot, '.ano', 'cache', '.views.lock');
  return withFileLock(viewsLock, async () => {
    const nowMs = (options.now ?? Date.now)();
    const token = randomBytes(6).toString('hex');
    const preBackup = createBackupUnlocked(resolvedRoot, {
      ...(options.backupDir === undefined ? {} : { backupDir: options.backupDir }),
      reason: 'pre-repair',
      allowCorrupt: true,
      now: () => nowMs,
    });

    const lockedReport = doctorLedger(resolvedRoot, options);
    const badSegments = lockedReport.segments.filter((seg) => seg.status === 'corrupt');
    const quarantineRoot = assertNoSymlinks(resolvedRoot, ['.ano', QUARANTINE_DIR_NAME], true);
    const qDir = join(quarantineRoot, `repair-${new Date(nowMs).toISOString().replace(/[:.]/gu, '-')}-${token}`);
    mkdirSync(qDir, { recursive: true });

    const quarantined: QuarantinedFileRecord[] = [];
    for (const seg of badSegments) {
      const srcPath = join(resolvedRoot, ...seg.relPath.split('/'));
      const dstName = seg.location === 'archive' ? `archive-${seg.name}.gz` : seg.name;
      const dstPath = join(qDir, dstName);
      const rawBytes = readFileSync(srcPath);
      const digest = sha256(rawBytes);
      renameSync(srcPath, dstPath);
      quarantined.push({
        originalRelPath: seg.relPath,
        quarantinedPath: dstPath,
        bytes: rawBytes.length,
        sha256: digest,
        reason: seg.error ?? 'corrupt segment',
      });
    }
    writeDurableFile(
      join(qDir, 'quarantine-manifest.json'),
      Buffer.from(`${JSON.stringify({ createdAt: new Date(nowMs).toISOString(), preRepairBackupId: preBackup.id, quarantined }, null, 2)}\n`, 'utf8'),
    );
    syncDirIfSupported(qDir);
    syncDirIfSupported(join(resolvedRoot, '.ano', 'ledger'));
    if (existsSync(join(resolvedRoot, '.ano', 'ledger', ARCHIVE_DIR_NAME))) {
      syncDirIfSupported(join(resolvedRoot, '.ano', 'ledger', ARCHIVE_DIR_NAME));
    }

    // Invalidate rebuildable checkpoint cache so views rebuild cleanly.
    const checkpointPath = join(resolvedRoot, '.ano', 'cache', CHECKPOINT_FILENAME);
    try { unlinkSync(checkpointPath); } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }

    const postReport = doctorLedger(resolvedRoot, options);
    const remainingErrors = postReport.issues.filter((i) => i.severity === 'error').length;
    return {
      ok: postReport.ok,
      dryRun: false,
      repaired: quarantined.length > 0,
      preRepairBackupId: preBackup.id,
      quarantineDir: qDir,
      quarantined,
      remainingErrors,
      report: postReport,
    };
  });
}
