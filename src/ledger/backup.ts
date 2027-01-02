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
  readlinkSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { withFileLock } from '../core/lock.ts';
import { isSecretPath } from '../core/project-scan.ts';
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
import {
  canonicalJson,
  eventChain,
  hashEvent,
  LEDGER_FORMAT_FILENAME,
  LedgerIntegrityError,
  LedgerNewerVersionError,
  type LedgerEvent,
} from './event.ts';
import { assertLedgerFormatCompatible } from './format.ts';
import { replayLedger } from './replay.ts';
import { viewDigest } from './views.ts';

export const BACKUP_DIR_NAME = 'backups';
export const QUARANTINE_DIR_NAME = 'quarantine';
export const RESTORE_TX_FILENAME = 'restore-transaction.json';
export const BACKUP_MANIFEST_SCHEMA = 'ano.ledger-backup.v1' as const;
export const RESTORE_TX_SCHEMA = 'ano.restore-tx.v1' as const;
export const DOCTOR_LEDGER_SCHEMA = 'ano.doctor-ledger.v1' as const;

const sha256Regex = /^[a-f0-9]{64}$/u;
const backupIdRegex = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
// Segment names produced by `segmentFileName` / `sanitizeSessionId` may contain
// consecutive dots inside the single filename (e.g. `2027-...-session..2.jsonl`),
// while never being `.` or `..` or containing path separators.
const liveSegmentNameRegex = /^[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl$/u;
const archiveSegmentNameRegex = /^[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl\.gz$/u;

export function isAllowedBackupRelPath(relPath: string): boolean {
  if (!relPath || relPath.includes('\\') || isAbsolute(relPath)) return false;
  const parts = relPath.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return false;
  if (parts.length === 1) {
    return parts[0] === LEDGER_FORMAT_FILENAME || liveSegmentNameRegex.test(parts[0]!);
  }
  if (parts.length === 2 && parts[0] === ARCHIVE_DIR_NAME) {
    return archiveSegmentNameRegex.test(parts[1]!);
  }
  return false;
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

function isSafeAnoRelPath(relPath: string): boolean {
  if (!relPath || relPath.includes('\\') || isAbsolute(relPath)) return false;
  const parts = relPath.split('/');
  if (parts.length < 2 || parts[0] !== '.ano') return false;
  return parts.every((part) => part !== '' && part !== '.' && part !== '..');
}

const restoreTxSchema = z.object({
  schema: z.literal(RESTORE_TX_SCHEMA),
  txId: z.string().regex(/^[a-f0-9]{12,64}$/u),
  backupId: z.string().regex(backupIdRegex),
  preRestoreBackupId: z.string().regex(backupIdRegex).nullable(),
  stagingLedgerRelPath: z.string().refine(isSafeAnoRelPath, 'stagingLedgerRelPath must stay within .ano/'),
  liveLedgerRelPath: z.literal('.ano/ledger'),
  quarantinedPreviousLedgerRelPath: z.string().refine(isSafeAnoRelPath, 'quarantinedPreviousLedgerRelPath must stay within .ano/').nullable(),
  expectedViewDigest: z.string().regex(sha256Regex).nullable(),
  state: z.enum(['prepared', 'old-isolated', 'installed', 'verified']),
  updatedAt: z.string().datetime(),
}).strict();

export type BackupFileEntry = z.infer<typeof backupFileEntrySchema>;
export type LedgerBackupManifestBody = z.infer<typeof backupManifestBodySchema>;
export type LedgerBackupManifest = z.infer<typeof backupManifestSchema>;
export type RestoreTransactionRecord = z.infer<typeof restoreTxSchema>;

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

export type RestoreStageHook = (
  stage:
    | 'after-prepared'
    | 'after-old-isolated-rename'
    | 'after-old-isolated-marker'
    | 'after-installed-rename'
    | 'after-installed-marker',
) => void;

export interface RestoreBackupOptions {
  readonly backupDir?: string;
  readonly confirm?: boolean;
  readonly now?: () => number;
  /** Test-only fault-injection hook for every rename & transaction boundary. */
  readonly onRestoreStage?: RestoreStageHook;
}

export interface RestoreBackupResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly applied: boolean;
  readonly requiresConfirm: boolean;
  readonly restoredFrom: string;
  readonly backupPath: string;
  readonly targetLedgerDir: string;
  readonly existingFilesCount: number;
  readonly preRestoreBackupId: string | null;
  readonly preRestoreBackupPath: string | null;
  readonly quarantinedPreviousLedger: string | null;
  readonly plannedQuarantineDir: string | null;
  readonly eventCount: number | null;
  readonly segmentCount: number;
  readonly filesRestored: number;
  readonly viewDigest: string | null;
  readonly message?: string;
}

export interface ReconcileRestoreResult {
  readonly reconciled: boolean;
  readonly action: 'none' | 'rolled-back' | 'rolled-forward' | 'verified-cleanup';
  readonly txId?: string;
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
  readonly status: 'ok' | 'ignored-tail' | 'corrupt' | 'newer-version' | 'io-error' | 'duplicate-live-archive';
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

/**
 * Redact potential secrets/tokens from diagnostic messages so `ano doctor ledger`
 * never leaks credentials in either text or JSON output.
 */
export function redactSensitiveText(input: string): string {
  return input
    .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/gu, '[REDACTED_PEM]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/giu, '$1 [REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{16})\b/gu, '[REDACTED_TOKEN]')
    .replace(/\b(api[_-]?key|password|passwd|secret|token|authorization)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;})]+)/giu, '$1$2[REDACTED]');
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

function syncDirChain(directory: string, stopAt: string): void {
  const resolvedStop = resolve(stopAt);
  let current = resolve(directory);
  for (;;) {
    syncDirIfSupported(current);
    if (current === resolvedStop) return;
    const parent = dirname(current);
    if (parent === current) return;
    const rel = relative(resolvedStop, current);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) return;
    current = parent;
  }
}

function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
}

function writeDurablePrivateFile(filePath: string, bytes: Buffer): void {
  ensurePrivateDir(dirname(filePath));
  const fd = openSync(filePath, 'wx', 0o600);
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

function writeAtomicPrivateFile(filePath: string, bytes: Buffer, syncStopAt: string): void {
  const dir = dirname(filePath);
  ensurePrivateDir(dir);
  const tempPath = `${filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  writeDurablePrivateFile(tempPath, bytes);
  try {
    renameSync(tempPath, filePath);
  } catch (error) {
    try { unlinkSync(tempPath); } catch { /* retain error */ }
    throw error;
  }
  syncDirChain(dir, syncStopAt);
}

/** Sensitive directories/files refused as custom backup locations (T6-G1/T7-G1). */
const SENSITIVE_DIR_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.git', '.npmrc', '.netrc']);

function assertNotSensitiveDirectory(resolvedDir: string): void {
  const normalized = resolvedDir.replaceAll('\\', '/');
  const parts = normalized.split('/').filter(Boolean);
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (SENSITIVE_DIR_SEGMENTS.has(lower) || lower === '.env' || lower.startsWith('.env.')) {
      throw new LedgerBackupError('BACKUP_SENSITIVE_PATH', `Refusing sensitive path for backup storage: ${resolvedDir}`);
    }
  }
  if (/^\/etc(?:\/|$)/u.test(normalized) || isSecretPath(basename(resolvedDir))) {
    throw new LedgerBackupError('BACKUP_SENSITIVE_PATH', `Refusing sensitive path for backup storage: ${resolvedDir}`);
  }
}

/**
 * Walk EVERY existing ancestor from filesystem root down to `targetPath` via
 * `lstatSync` and refuse any symbolic link or NTFS junction (T6-G1).
 * On macOS, `/var -> private/var` and `/tmp -> private/tmp` are immutable OS
 * root aliases (returned by `os.tmpdir()`); allow only those two exact root
 * aliases while continuing to reject every symlink beneath them.
 */
function assertNoSymlinkAncestors(targetPath: string): string {
  const resolved = resolve(targetPath);
  const parsed = parse(resolved);
  const rest = resolved.slice(parsed.root.length).split(/[\\/]+/u).filter(Boolean);
  let current = parsed.root;
  for (const part of rest) {
    current = join(current, part);
    try {
      const st = lstatSync(current);
      if (st.isSymbolicLink()) {
        const isDarwinRootAlias = process.platform === 'darwin'
          && ((current === '/var' && readlinkSync(current) === 'private/var')
            || (current === '/tmp' && readlinkSync(current) === 'private/tmp'));
        if (!isDarwinRootAlias) {
          throw new LedgerBackupError('BACKUP_SYMLINK_REJECTED', `Refusing to follow symbolic link or junction: ${current}`);
        }
      }
    } catch (error) {
      if (error instanceof LedgerBackupError) throw error;
      if (errorCode(error) === 'ENOENT') break;
      throw error;
    }
  }
  return resolved;
}

/**
 * Walk every path component under `base` using `lstatSync` and refuse any
 * symbolic link or NTFS junction.
 */
function assertNoSymlinks(base: string, segments: readonly string[], allowMissing = true): string {
  let current = resolve(base);
  for (let i = 0; i < segments.length; i += 1) {
    const part = segments[i]!;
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
      if (allowMissing && errorCode(error) === 'ENOENT') return join(current, ...segments.slice(i + 1));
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
    if (customDir.trim().length === 0) {
      throw new LedgerBackupError('BACKUP_INVALID_PATH', 'Custom backup directory must be non-empty');
    }
    const resolved = resolve(customDir);
    assertNotSensitiveDirectory(resolved);
    return assertNoSymlinkAncestors(resolved);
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
  const rawParts = backupIdOrPath.split(/[\\/]+/u);
  if (rawParts.some((part) => part === '..')) {
    throw new LedgerBackupError('BACKUP_PATH_TRAVERSAL', `Refusing backup path containing '..': ${backupIdOrPath}`);
  }
  const resolvedCandidate = resolve(backupIdOrPath);
  assertNotSensitiveDirectory(resolvedCandidate);
  const candidate = assertNoSymlinkAncestors(resolvedCandidate);
  const st = lstatSync(candidate);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new LedgerBackupError('BACKUP_SYMLINK_REJECTED', `Backup path must be a regular directory: ${candidate}`);
  }
  return candidate;
}

function collectLedgerFiles(ledgerDir: string): Array<{ relPath: string; fullPath: string; bytes: Buffer; sha256: string }> {
  const files: Array<{ relPath: string; fullPath: string; bytes: Buffer; sha256: string }> = [];
  const seen = new Set<string>();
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
      seen.add(entry.name);
    }
  }
  // Ensure every live segment discovered by replay's `listSegmentFiles` is collected (B2).
  for (const segName of listSegmentFiles(ledgerDir)) {
    if (!seen.has(segName)) {
      throw new LedgerBackupError(
        'BACKUP_INCOMPLETE_COLLECTION',
        `Live ledger segment ${segName} did not satisfy backup path contract and cannot be omitted`,
      );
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
        seen.add(relPath);
      }
    }
    for (const archivedSeg of listArchivedSegmentNames(ledgerDir)) {
      const relPath = `${ARCHIVE_DIR_NAME}/${archivedSeg}.gz`;
      if (!seen.has(relPath)) {
        throw new LedgerBackupError(
          'BACKUP_INCOMPLETE_COLLECTION',
          `Archived ledger segment ${relPath} did not satisfy backup path contract and cannot be omitted`,
        );
      }
    }
  }
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return files;
}

function readRestoreTx(root: string): RestoreTransactionRecord | undefined {
  const resolvedRoot = resolve(root);
  const txPath = join(resolvedRoot, '.ano', RESTORE_TX_FILENAME);
  let st;
  try { st = lstatSync(txPath); }
  catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new LedgerIntegrityError(`Restore transaction marker must be a regular file: ${txPath}`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(txPath, 'utf8')); }
  catch { throw new LedgerIntegrityError(`Invalid JSON in restore transaction marker: ${txPath}`); }
  const result = restoreTxSchema.safeParse(parsed);
  if (!result.success) {
    throw new LedgerIntegrityError(`Malformed restore transaction marker: ${txPath}`);
  }
  return result.data;
}

function writeRestoreTx(root: string, record: RestoreTransactionRecord): void {
  const resolvedRoot = resolve(root);
  const txPath = join(resolvedRoot, '.ano', RESTORE_TX_FILENAME);
  writeAtomicPrivateFile(txPath, Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8'), resolvedRoot);
}

function removeRestoreTx(root: string): void {
  const resolvedRoot = resolve(root);
  const txPath = join(resolvedRoot, '.ano', RESTORE_TX_FILENAME);
  try { unlinkSync(txPath); } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
  syncDirChain(join(resolvedRoot, '.ano'), resolvedRoot);
}

function verifyInstalledLedger(liveLedgerDir: string, expectedViewDigest: string | null): { eventCount: number; segmentCount: number; viewDigest: string } {
  const postReplay = replayLedger(liveLedgerDir);
  for (const seg of postReplay.segments) {
    if (!eventChain(seg.events)) {
      throw new LedgerIntegrityError(`Restored segment ${seg.name} failed hash chain verification`);
    }
  }
  const postDigest = viewDigest(postReplay.entries);
  if (expectedViewDigest !== null && postDigest !== expectedViewDigest) {
    throw new LedgerIntegrityError(`Restored ledger viewDigest (${postDigest}) does not match backup (${expectedViewDigest})`);
  }
  return { eventCount: postReplay.entries.length, segmentCount: postReplay.segments.length, viewDigest: postDigest };
}

function resolveTxRelPath(resolvedRoot: string, relPath: string): string {
  if (!isSafeAnoRelPath(relPath)) {
    throw new LedgerIntegrityError(`Invalid project-relative path in restore transaction: ${relPath}`);
  }
  const reconstructed = assertNoSymlinks(resolvedRoot, relPath.split('/'), true);
  const rel = relative(resolvedRoot, reconstructed);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) || !rel.startsWith(`.ano${sep}`)) {
    throw new LedgerIntegrityError(`Restore transaction path escapes project .ano root: ${relPath}`);
  }
  return reconstructed;
}

function countDirectoryEntries(dirPath: string): number {
  try {
    return readdirSync(dirPath).length;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return 0;
    throw error;
  }
}

/**
 * Detect and complete (or roll back) an interrupted `restoreLedgerBackup`
 * transaction recorded in `.ano/restore-transaction.json` (B1). Reconstructs
 * all paths from `root` + stored project-relative `.ano/...` paths so moved or
 * copied projects still recover cleanly without referencing stale absolute paths.
 */
export function reconcileInterruptedRestore(root: string): ReconcileRestoreResult {
  const resolvedRoot = resolve(root);
  const tx = readRestoreTx(resolvedRoot);
  if (tx === undefined) return { reconciled: false, action: 'none' };

  const anoDir = assertNoSymlinks(resolvedRoot, ['.ano'], false);
  const liveLedgerDir = resolveTxRelPath(resolvedRoot, tx.liveLedgerRelPath);
  const stagingLedgerDir = resolveTxRelPath(resolvedRoot, tx.stagingLedgerRelPath);
  const quarantinedPreviousLedger = tx.quarantinedPreviousLedgerRelPath === null
    ? null
    : resolveTxRelPath(resolvedRoot, tx.quarantinedPreviousLedgerRelPath);

  const liveExists = existsSync(liveLedgerDir);
  const stagingExists = existsSync(stagingLedgerDir);
  const quarantineExists = quarantinedPreviousLedger !== null && existsSync(quarantinedPreviousLedger);
  const checkpointPath = join(anoDir, 'cache', CHECKPOINT_FILENAME);

  // Case 1: Crash happened during `prepared` BEFORE moving live -> quarantine.
  if (tx.state === 'prepared' && liveExists && !quarantineExists) {
    if (stagingExists) {
      try { rmSync(stagingLedgerDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    removeRestoreTx(resolvedRoot);
    return { reconciled: true, action: 'rolled-back', txId: tx.txId };
  }

  // Case 2: Crash happened AFTER moving live -> quarantine and BEFORE installing staging -> live.
  if (!liveExists && stagingExists) {
    renameSync(stagingLedgerDir, liveLedgerDir);
    syncDirChain(anoDir, resolvedRoot);
    writeRestoreTx(resolvedRoot, { ...tx, state: 'installed', updatedAt: new Date().toISOString() });
    try { unlinkSync(checkpointPath); } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
    verifyInstalledLedger(liveLedgerDir, tx.expectedViewDigest);
    writeRestoreTx(resolvedRoot, { ...tx, state: 'verified', updatedAt: new Date().toISOString() });
    removeRestoreTx(resolvedRoot);
    return { reconciled: true, action: 'rolled-forward', txId: tx.txId };
  }

  // Case 2b: Both live and staging are missing, but quarantined original exists -> roll back original!
  if (!liveExists && !stagingExists && quarantineExists && quarantinedPreviousLedger !== null) {
    renameSync(quarantinedPreviousLedger, liveLedgerDir);
    syncDirChain(anoDir, resolvedRoot);
    removeRestoreTx(resolvedRoot);
    return { reconciled: true, action: 'rolled-back', txId: tx.txId };
  }

  // Case 3: Staging was already renamed into live (`installed` or `verified`).
  if (liveExists) {
    try { unlinkSync(checkpointPath); } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
    verifyInstalledLedger(liveLedgerDir, tx.expectedViewDigest);
    if (stagingExists) {
      try { rmSync(stagingLedgerDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    removeRestoreTx(resolvedRoot);
    return { reconciled: true, action: 'verified-cleanup', txId: tx.txId };
  }

  throw new LedgerIntegrityError(
    `Unrecoverable interrupted restore transaction ${tx.txId}: neither live, staged, nor quarantined ledger exists`,
  );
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
  let replayedSegmentNames = new Set<string>();

  try {
    const replay = replayLedger(ledgerDir);
    for (const seg of replay.segments) {
      if (!eventChain(seg.events)) {
        throw new LedgerIntegrityError(`Invalid hash chain in segment ${seg.name}`);
      }
      replayedSegmentNames.add(seg.name);
    }
    eventCount = replay.entries.length;
    segmentCount = replay.segments.length;
    digest = viewDigest(replay.entries);
  } catch (error) {
    // Always propagate LEDGER_NEWER_VERSION unconditionally (even when
    // allowCorrupt === true) so a valid newer-version ledger is NEVER
    // downgraded to a corruptSnapshot or replaced during restore/repair.
    if (error instanceof LedgerNewerVersionError) throw error;
    if (options.allowCorrupt !== true) throw error;
    corruptSnapshot = true;
    corruptNote = redactSensitiveText(error instanceof Error ? error.message : String(error));
    eventCount = null;
    digest = null;
  }

  const collected = collectLedgerFiles(ledgerDir);
  if (!corruptSnapshot) {
    // Assert every segment participating in replay was collected (B2).
    const collectedNames = new Set(
      collected
        .filter((file) => file.relPath !== LEDGER_FORMAT_FILENAME)
        .map((file) => file.relPath.startsWith(`${ARCHIVE_DIR_NAME}/`)
          ? file.relPath.slice(ARCHIVE_DIR_NAME.length + 1, -'.gz'.length)
          : file.relPath),
    );
    for (const segName of replayedSegmentNames) {
      if (!collectedNames.has(segName)) {
        throw new LedgerBackupError('BACKUP_INCOMPLETE_COLLECTION', `Replayed segment ${segName} missing from collected backup files`);
      }
    }
  } else {
    segmentCount = collected.filter((file) => file.relPath !== LEDGER_FORMAT_FILENAME).length;
  }

  ensurePrivateDir(backupsDir);
  const finalDir = join(backupsDir, id);
  if (existsSync(finalDir)) {
    throw new LedgerBackupError('BACKUP_EXISTS', `Backup ${id} already exists at ${finalDir}`);
  }
  const stagingDir = join(backupsDir, `.${id}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const stagingLedgerDir = join(stagingDir, 'ledger');
  ensurePrivateDir(stagingLedgerDir);

  try {
    let hasArchive = false;
    for (const file of collected) {
      const target = join(stagingLedgerDir, ...file.relPath.split('/'));
      if (file.relPath.startsWith(`${ARCHIVE_DIR_NAME}/`)) hasArchive = true;
      writeDurablePrivateFile(target, file.bytes);
    }

    // Pre-publish staging replay check (B2): verify the staged copy replays identically before rename.
    if (!corruptSnapshot) {
      const stagedReplay = replayLedger(stagingLedgerDir);
      for (const seg of stagedReplay.segments) {
        if (!eventChain(seg.events)) {
          throw new LedgerBackupError('BACKUP_STAGING_INVALID', `Staged backup segment ${seg.name} failed hash chain verification`);
        }
      }
      if (stagedReplay.entries.length !== eventCount || stagedReplay.segments.length !== segmentCount) {
        throw new LedgerBackupError(
          'BACKUP_STAGING_MISMATCH',
          `Staged backup replay mismatch: events=${stagedReplay.entries.length}/${eventCount}, segments=${stagedReplay.segments.length}/${segmentCount}`,
        );
      }
      const stagedDigest = viewDigest(stagedReplay.entries);
      if (stagedDigest !== digest) {
        throw new LedgerBackupError('BACKUP_STAGING_MISMATCH', `Staged backup viewDigest mismatch: ${stagedDigest} !== ${digest}`);
      }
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
    writeDurablePrivateFile(join(stagingDir, 'manifest.json'), Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'));
    if (hasArchive) syncDirIfSupported(join(stagingLedgerDir, ARCHIVE_DIR_NAME));
    syncDirIfSupported(stagingLedgerDir);
    syncDirIfSupported(stagingDir);
    renameSync(stagingDir, finalDir);
    const syncStop = options.backupDir === undefined ? resolvedRoot : dirname(backupsDir);
    syncDirChain(backupsDir, syncStop);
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
  return withFileLock(viewsLock, async () => {
    reconcileInterruptedRestore(resolvedRoot);
    return createBackupUnlocked(resolvedRoot, options);
  });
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
        code: error instanceof LedgerNewerVersionError ? 'LEDGER_NEWER_VERSION' : 'BACKUP_REPLAY_FAILED',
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
  options: RestoreBackupOptions = {},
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

  const anoDir = join(resolvedRoot, '.ano');
  const liveLedgerDir = join(anoDir, 'ledger');
  // Non-empty target detection counts ALL entries in `.ano/ledger` (separate
  // from `collectLedgerFiles()`), so non-ledger files also require `--confirm`.
  const existingEntriesPrecheck = countDirectoryEntries(liveLedgerDir);

  // I1: Non-empty target requires explicit `--confirm` before modifying anything.
  if (existingEntriesPrecheck > 0 && options.confirm !== true) {
    const plannedQuarantineDir = join(resolvedRoot, '.ano', QUARANTINE_DIR_NAME, 'pre-restore-<timestamp>');
    return {
      ok: false,
      dryRun: true,
      applied: false,
      requiresConfirm: true,
      restoredFrom: manifest.id,
      backupPath: verification.path,
      targetLedgerDir: liveLedgerDir,
      existingFilesCount: existingEntriesPrecheck,
      preRestoreBackupId: null,
      preRestoreBackupPath: null,
      quarantinedPreviousLedger: null,
      plannedQuarantineDir,
      eventCount: manifest.eventCount,
      segmentCount: manifest.segmentCount,
      filesRestored: 0,
      viewDigest: manifest.viewDigest,
      message: `Target ledger at ${liveLedgerDir} contains ${existingEntriesPrecheck} entry/entries; re-run with --confirm to back up current state, quarantine existing ledger into ${plannedQuarantineDir}, and restore backup ${manifest.id}.`,
    };
  }

  const viewsLock = join(resolvedRoot, '.ano', 'cache', '.views.lock');
  return withFileLock(viewsLock, async () => {
    // Reconcile any prior interrupted restore before starting a new one.
    reconcileInterruptedRestore(resolvedRoot);

    // Re-verify under lock before mutating anything.
    const lockedVerify = verifyLedgerBackup(resolvedRoot, backupIdOrPath, options);
    if (!lockedVerify.ok) {
      const detail = lockedVerify.issues.map((issue) => `${issue.code}: ${issue.message}`).join('; ');
      throw new LedgerBackupError('BACKUP_VERIFY_FAILED', `Backup failed verification under lock: ${detail}`);
    }

    const nowMs = (options.now ?? Date.now)();
    const txId = randomBytes(8).toString('hex');
    const existingEntries = countDirectoryEntries(liveLedgerDir);
    if (existingEntries > 0 && options.confirm !== true) {
      const plannedQuarantineDir = join(resolvedRoot, '.ano', QUARANTINE_DIR_NAME, 'pre-restore-<timestamp>');
      return {
        ok: false,
        dryRun: true,
        applied: false,
        requiresConfirm: true,
        restoredFrom: manifest.id,
        backupPath: verification.path,
        targetLedgerDir: liveLedgerDir,
        existingFilesCount: existingEntries,
        preRestoreBackupId: null,
        preRestoreBackupPath: null,
        quarantinedPreviousLedger: null,
        plannedQuarantineDir,
        eventCount: manifest.eventCount,
        segmentCount: manifest.segmentCount,
        filesRestored: 0,
        viewDigest: manifest.viewDigest,
        message: `Target ledger became non-empty (${existingEntries} entry/entries); re-run with --confirm to restore.`,
      };
    }

    // Never overwrite or quarantine a live ledger belonging to a newer ANO version.
    if (existsSync(liveLedgerDir)) {
      assertLedgerFormatCompatible(liveLedgerDir);
    }

    // Step 1: Automatically back up current ledger state before modifying anything.
    // `createBackupUnlocked` unconditionally propagates LedgerNewerVersionError
    // even with allowCorrupt=true, so newer-version live ledgers are never replaced.
    let preRestoreBackupId: string | null = null;
    let preRestoreBackupPath: string | null = null;
    const existingLedgerFiles = existsSync(liveLedgerDir) ? collectLedgerFiles(liveLedgerDir) : [];
    if (existingLedgerFiles.length > 0) {
      const preBackup = createBackupUnlocked(resolvedRoot, {
        ...(options.backupDir === undefined ? {} : { backupDir: options.backupDir }),
        reason: 'pre-restore',
        allowCorrupt: true,
        now: () => nowMs,
      });
      preRestoreBackupId = preBackup.id;
      preRestoreBackupPath = preBackup.path;
    }

    // Step 2: Stage verified backup files into a sibling temporary directory.
    ensurePrivateDir(anoDir);
    const stagingDirName = `.ledger.restore.${process.pid}.${txId}.tmp`;
    const stagingLedgerRelPath = `.ano/${stagingDirName}`;
    const stagingLedgerDir = join(anoDir, stagingDirName);
    ensurePrivateDir(stagingLedgerDir);
    let hasArchive = false;
    try {
      for (const entry of manifest.files) {
        const src = join(verification.path, 'ledger', ...entry.path.split('/'));
        const bytes = readFileSync(src);
        if (sha256(bytes) !== entry.sha256 || bytes.length !== entry.bytes) {
          throw new LedgerBackupError('BACKUP_SHA256_MISMATCH', `Backup file ${entry.path} changed during restore`);
        }
        if (entry.path.startsWith(`${ARCHIVE_DIR_NAME}/`)) hasArchive = true;
        writeDurablePrivateFile(join(stagingLedgerDir, ...entry.path.split('/')), bytes);
      }
      if (hasArchive) syncDirIfSupported(join(stagingLedgerDir, ARCHIVE_DIR_NAME));
      syncDirIfSupported(stagingLedgerDir);
      syncDirChain(anoDir, resolvedRoot);
    } catch (error) {
      try { rmSync(stagingLedgerDir, { recursive: true, force: true }); } catch { /* retain error */ }
      throw error;
    }

    // Step 3 (B1): Persist transaction marker `prepared` using project-relative
    // paths BEFORE moving `.ano/ledger`, so moved/copied projects still reconcile.
    let quarantinedPreviousLedger: string | null = null;
    let quarantinedPreviousLedgerRelPath: string | null = null;
    let quarantineDir: string | null = null;
    if (existsSync(liveLedgerDir)) {
      const quarantineRoot = assertNoSymlinks(resolvedRoot, ['.ano', QUARANTINE_DIR_NAME], true);
      const qFolderName = `pre-restore-${new Date(nowMs).toISOString().replace(/[:.]/gu, '-')}-${txId}`;
      quarantineDir = join(quarantineRoot, qFolderName);
      ensurePrivateDir(quarantineDir);
      syncDirChain(quarantineDir, resolvedRoot);
      quarantinedPreviousLedger = join(quarantineDir, 'ledger');
      quarantinedPreviousLedgerRelPath = `.ano/${QUARANTINE_DIR_NAME}/${qFolderName}/ledger`;
    }

    const baseTx: Omit<RestoreTransactionRecord, 'state' | 'updatedAt'> = {
      schema: RESTORE_TX_SCHEMA,
      txId,
      backupId: manifest.id,
      preRestoreBackupId,
      stagingLedgerRelPath,
      liveLedgerRelPath: '.ano/ledger',
      quarantinedPreviousLedgerRelPath,
      expectedViewDigest: manifest.viewDigest,
    };

    writeRestoreTx(resolvedRoot, { ...baseTx, state: 'prepared', updatedAt: new Date(nowMs).toISOString() });
    options.onRestoreStage?.('after-prepared');

    // Step 4: Isolate (never delete!) the previous live ledger directory.
    if (quarantinedPreviousLedger !== null && quarantineDir !== null && existsSync(liveLedgerDir)) {
      renameSync(liveLedgerDir, quarantinedPreviousLedger);
      syncDirChain(quarantineDir, resolvedRoot);
      syncDirChain(anoDir, resolvedRoot);
      options.onRestoreStage?.('after-old-isolated-rename');
      writeRestoreTx(resolvedRoot, { ...baseTx, state: 'old-isolated', updatedAt: new Date().toISOString() });
      options.onRestoreStage?.('after-old-isolated-marker');
    }

    // Step 5: Atomically install staged ledger into `.ano/ledger`.
    renameSync(stagingLedgerDir, liveLedgerDir);
    syncDirChain(anoDir, resolvedRoot);
    options.onRestoreStage?.('after-installed-rename');
    writeRestoreTx(resolvedRoot, { ...baseTx, state: 'installed', updatedAt: new Date().toISOString() });
    options.onRestoreStage?.('after-installed-marker');

    // Step 6: Invalidate rebuildable checkpoint cache, verify restored ledger,
    // mark `verified`, and clean up the transaction marker.
    const checkpointPath = join(anoDir, 'cache', CHECKPOINT_FILENAME);
    try { unlinkSync(checkpointPath); } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }

    const post = verifyInstalledLedger(liveLedgerDir, manifest.viewDigest);
    writeRestoreTx(resolvedRoot, { ...baseTx, state: 'verified', updatedAt: new Date().toISOString() });
    removeRestoreTx(resolvedRoot);

    return {
      ok: true,
      dryRun: false,
      applied: true,
      requiresConfirm: false,
      restoredFrom: manifest.id,
      backupPath: verification.path,
      targetLedgerDir: liveLedgerDir,
      existingFilesCount: existingEntries,
      preRestoreBackupId,
      preRestoreBackupPath,
      quarantinedPreviousLedger,
      plannedQuarantineDir: null,
      eventCount: post.eventCount,
      segmentCount: post.segmentCount,
      filesRestored: manifest.files.length,
      viewDigest: post.viewDigest,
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

function isOsIoError(error: unknown): boolean {
  const c = errorCode(error);
  return c !== undefined && /^(EIO|EACCES|EPERM|EBUSY|EMFILE|ENFILE|ENOSPC|EROFS|ESTALE)$/u.test(c);
}

/**
 * Strictly read-only ledger diagnostics (`ano doctor ledger`).
 * Never creates `.ano`, never acquires locks, and never writes or deletes any file.
 * Strictly separates `LEDGER_NEWER_VERSION`, `LedgerIntegrityError` (`corrupt`),
 * and OS I/O errors (`io-error`), and redacts sensitive substrings.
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
          code: 'IO_ERROR',
          path: parts.join('/'),
          message: redactSensitiveText(`Unable to stat ${parts.join('/')}: ${error instanceof Error ? error.message : String(error)}`),
          recommendation: 'Check filesystem permissions and disk health.',
        });
      }
    }
  }

  // 1b. Check for an interrupted restore transaction marker read-only.
  try {
    const pendingTx = readRestoreTx(resolvedRoot);
    if (pendingTx !== undefined) {
      issues.push({
        severity: 'error',
        code: 'INTERRUPTED_RESTORE_TX',
        path: `.ano/${RESTORE_TX_FILENAME}`,
        message: `Interrupted restore transaction ${pendingTx.txId} (state=${pendingTx.state}, backup=${pendingTx.backupId})`,
        recommendation: 'Re-open the ledger or run `ano backup restore` to automatically complete/reconcile the interrupted transaction.',
      });
    }
  } catch (error) {
    issues.push({
      severity: 'error',
      code: 'CORRUPT_RESTORE_TX',
      path: `.ano/${RESTORE_TX_FILENAME}`,
      message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
      recommendation: 'Inspect .ano/restore-transaction.json and .ano/quarantine/ before proceeding.',
    });
  }

  let ledgerExists = false;
  try {
    const st = lstatSync(ledgerDir);
    ledgerExists = st.isDirectory() && !st.isSymbolicLink();
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      issues.push({
        severity: 'error',
        code: 'IO_ERROR',
        path: '.ano/ledger',
        message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
        recommendation: 'Check filesystem permissions on .ano/ledger.',
      });
    }
  }

  // 1c. Check `.ano/ledger/format.json` compatibility read-only (B3).
  if (ledgerExists) {
    try {
      assertLedgerFormatCompatible(ledgerDir);
    } catch (error) {
      if (error instanceof LedgerNewerVersionError) {
        issues.push({
          severity: 'error',
          code: 'LEDGER_NEWER_VERSION',
          path: `.ano/ledger/${LEDGER_FORMAT_FILENAME}`,
          message: redactSensitiveText(error.message),
          recommendation: 'Upgrade ANO to a newer version; do NOT run repair or quarantine ledger files.',
        });
      } else if (error instanceof LedgerIntegrityError) {
        issues.push({
          severity: 'error',
          code: 'CORRUPT_FORMAT_DESCRIPTOR',
          path: `.ano/ledger/${LEDGER_FORMAT_FILENAME}`,
          message: redactSensitiveText(error.message),
          recommendation: 'Restore from a verified backup or repair the malformed format.json.',
        });
      } else {
        issues.push({
          severity: 'error',
          code: 'IO_ERROR',
          path: `.ano/ledger/${LEDGER_FORMAT_FILENAME}`,
          message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
          recommendation: 'Check filesystem permissions and disk health.',
        });
      }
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
          recommendation: 'Verify byte equivalence or restore from a verified backup.',
        });
      }
    } catch (error) {
      let rawBytes: Buffer = Buffer.alloc(0);
      try { rawBytes = readFileSync(segPath); } catch { /* unreadable */ }
      const safeMessage = redactSensitiveText(error instanceof Error ? error.message : String(error));
      if (error instanceof LedgerNewerVersionError) {
        segments.push({
          name,
          location: 'live',
          relPath,
          bytes: rawBytes.length,
          sha256: sha256(rawBytes),
          eventCount: null,
          committedBytes: null,
          ignoredTail: false,
          hashChainValid: false,
          status: 'newer-version',
          error: safeMessage,
        });
        issues.push({
          severity: 'error',
          code: 'LEDGER_NEWER_VERSION',
          path: relPath,
          message: `Live segment ${name} requires a newer ANO version: ${safeMessage}`,
          recommendation: 'Upgrade ANO to read this ledger; do NOT run repair or quarantine this file.',
        });
      } else if (isOsIoError(error)) {
        segments.push({
          name,
          location: 'live',
          relPath,
          bytes: rawBytes.length,
          sha256: sha256(rawBytes),
          eventCount: null,
          committedBytes: null,
          ignoredTail: false,
          hashChainValid: false,
          status: 'io-error',
          error: safeMessage,
        });
        issues.push({
          severity: 'error',
          code: 'IO_ERROR',
          path: relPath,
          message: `I/O error reading live segment ${name}: ${safeMessage}`,
          recommendation: 'Resolve filesystem permission or storage I/O error before taking action.',
        });
      } else {
        segments.push({
          name,
          location: 'live',
          relPath,
          bytes: rawBytes.length,
          sha256: sha256(rawBytes),
          eventCount: null,
          committedBytes: null,
          ignoredTail: false,
          hashChainValid: false,
          status: 'corrupt',
          error: safeMessage,
        });
        issues.push({
          severity: 'error',
          code: 'CORRUPT_SEGMENT',
          path: relPath,
          message: `Live segment ${name} failed integrity check: ${safeMessage}`,
          recommendation: 'Run `ano backup repair --confirm` to isolate the damaged file into .ano/quarantine/ (never deleted) or restore from a verified backup.',
        });
      }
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
      let raw: Buffer = Buffer.alloc(0);
      try { raw = readFileSync(archivePath); } catch { /* unreadable */ }
      const safeMessage = redactSensitiveText(error instanceof Error ? error.message : String(error));
      if (error instanceof LedgerNewerVersionError) {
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
          status: 'newer-version',
          error: safeMessage,
        });
        issues.push({
          severity: 'error',
          code: 'LEDGER_NEWER_VERSION',
          path: relPath,
          message: `Archived segment ${name}.gz requires a newer ANO version: ${safeMessage}`,
          recommendation: 'Upgrade ANO to read this archived segment; do NOT run repair or quarantine it.',
        });
      } else if (isOsIoError(error)) {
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
          status: 'io-error',
          error: safeMessage,
        });
        issues.push({
          severity: 'error',
          code: 'IO_ERROR',
          path: relPath,
          message: `I/O error reading archived segment ${name}.gz: ${safeMessage}`,
          recommendation: 'Resolve filesystem permission or storage I/O error before taking action.',
        });
      } else {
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
          error: safeMessage,
        });
        issues.push({
          severity: 'error',
          code: 'CORRUPT_ARCHIVE',
          path: relPath,
          message: `Archived segment ${name}.gz failed integrity check: ${safeMessage}`,
          recommendation: 'Run `ano backup repair --confirm` to isolate the damaged archive into .ano/quarantine/ or restore from a verified backup.',
        });
      }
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
        message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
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
 * Quarantine-only ledger repair: isolates genuinely corrupt segment/archive
 * files into `.ano/quarantine/repair-<timestamp>-<token>/` after taking an
 * automatic `pre-repair` backup. NEVER deletes any ledger file, NEVER isolates
 * newer-version (`LEDGER_NEWER_VERSION`) segments, and NEVER isolates transient
 * `io-error` segments.
 *
 * Defaults to dry-run (`confirm: false`, zero writes).
 */
export async function repairLedger(
  root: string,
  options: { readonly confirm?: boolean; readonly backupDir?: string; readonly now?: () => number } = {},
): Promise<RepairLedgerResult> {
  const resolvedRoot = resolve(root);
  const initialReport = doctorLedger(resolvedRoot, options);

  // B3: Refuse repair when the ledger belongs to a newer ANO version.
  if (
    initialReport.issues.some((issue) => issue.code === 'LEDGER_NEWER_VERSION')
    || initialReport.segments.some((seg) => seg.status === 'newer-version')
  ) {
    throw new LedgerBackupError(
      'REPAIR_REFUSED_NEWER_VERSION',
      'Ledger contains format or events from a newer ANO version (LEDGER_NEWER_VERSION). Upgrade ANO instead of running repair.',
    );
  }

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
    reconcileInterruptedRestore(resolvedRoot);
    const lockedReport = doctorLedger(resolvedRoot, options);
    if (
      lockedReport.issues.some((issue) => issue.code === 'LEDGER_NEWER_VERSION')
      || lockedReport.segments.some((seg) => seg.status === 'newer-version')
    ) {
      throw new LedgerBackupError(
        'REPAIR_REFUSED_NEWER_VERSION',
        'Ledger contains format or events from a newer ANO version (LEDGER_NEWER_VERSION). Upgrade ANO instead of running repair.',
      );
    }

    const nowMs = (options.now ?? Date.now)();
    const token = randomBytes(6).toString('hex');
    const preBackup = createBackupUnlocked(resolvedRoot, {
      ...(options.backupDir === undefined ? {} : { backupDir: options.backupDir }),
      reason: 'pre-repair',
      allowCorrupt: true,
      now: () => nowMs,
    });

    const badSegments = lockedReport.segments.filter((seg) => seg.status === 'corrupt');
    const quarantineRoot = assertNoSymlinks(resolvedRoot, ['.ano', QUARANTINE_DIR_NAME], true);
    const qDir = join(quarantineRoot, `repair-${new Date(nowMs).toISOString().replace(/[:.]/gu, '-')}-${token}`);
    ensurePrivateDir(qDir);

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
    writeDurablePrivateFile(
      join(qDir, 'quarantine-manifest.json'),
      Buffer.from(`${JSON.stringify({ createdAt: new Date(nowMs).toISOString(), preRepairBackupId: preBackup.id, quarantined }, null, 2)}\n`, 'utf8'),
    );
    syncDirChain(qDir, resolvedRoot);
    syncDirChain(join(resolvedRoot, '.ano', 'ledger'), resolvedRoot);
    if (existsSync(join(resolvedRoot, '.ano', 'ledger', ARCHIVE_DIR_NAME))) {
      syncDirIfSupported(join(resolvedRoot, '.ano', 'ledger', ARCHIVE_DIR_NAME));
    }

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
