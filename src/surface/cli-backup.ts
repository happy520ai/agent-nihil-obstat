import {
  createLedgerBackup,
  doctorLedger,
  listLedgerBackups,
  repairLedger,
  restoreLedgerBackup,
  verifyLedgerBackup,
  type BackupListItem,
  type BackupVerifyResult,
  type CreateBackupResult,
  type LedgerDoctorReport,
  type RepairLedgerResult,
  type RestoreBackupResult,
} from '../ledger/backup.ts';

export interface BackupCliResult {
  readonly code: number;
  readonly output: string;
}

function hasFlag(args: readonly string[], name: string): boolean {
  return args.includes(name);
}

function flagValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const next = args[index + 1];
  return next !== undefined && !next.startsWith('--') ? next : undefined;
}

function positionalArg(args: readonly string[], startIndex: number): string | undefined {
  for (let i = startIndex; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--root' || token === '--out' || token === '--backup-dir') {
      i += 1;
      continue;
    }
    if (token.startsWith('--')) continue;
    return token;
  }
  return undefined;
}

function jsonOut(value: unknown, code = 0): BackupCliResult {
  return { code, output: `${JSON.stringify(value, null, 2)}\n` };
}

function formatCreateText(res: CreateBackupResult): string {
  return [
    `Backup created: ${res.id}`,
    `path: ${res.path}`,
    `segments: ${res.manifest.segmentCount}  events: ${res.manifest.eventCount ?? 0}  files: ${res.manifest.files.length}`,
    `viewDigest: ${res.manifest.viewDigest ?? 'null'}`,
    `manifestSha256: ${res.manifest.manifestSha256}`,
  ].join('\n') + '\n';
}

function formatVerifyText(res: BackupVerifyResult): string {
  const lines = [
    `Backup verify: ${res.ok ? 'OK' : 'FAILED'} (${res.id ?? res.path})`,
    `filesChecked: ${res.filesChecked}  segments: ${res.segmentCount}  events: ${res.eventCount ?? 'n/a'}`,
  ];
  for (const issue of res.issues) {
    lines.push(`- [${issue.code}]${issue.path ? ` ${issue.path}:` : ''} ${issue.message}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatListText(items: readonly BackupListItem[]): string {
  if (items.length === 0) return 'No ledger backups found.\n';
  return `${items.map((item) =>
    `${item.id}  reason=${item.reason ?? 'unknown'}  valid=${item.manifestValid}  segments=${item.segmentCount ?? '?'}  events=${item.eventCount ?? '?'}  corruptSnapshot=${item.corruptSnapshot}`,
  ).join('\n')}\n`;
}

function formatRestoreText(res: RestoreBackupResult): string {
  if (res.dryRun) {
    return [
      `Restore dry-run (confirmation required): ${res.restoredFrom}`,
      `targetLedgerDir: ${res.targetLedgerDir} (existingFiles=${res.existingFilesCount})`,
      `backupPath: ${res.backupPath}`,
      `plannedQuarantineDir: ${res.plannedQuarantineDir ?? 'none'}`,
      res.message ?? 'Re-run with --confirm to apply restore.',
    ].join('\n') + '\n';
  }
  return [
    `Restored ledger from backup: ${res.restoredFrom}`,
    `preRestoreBackupId: ${res.preRestoreBackupId ?? 'none'}`,
    `quarantinedPreviousLedger: ${res.quarantinedPreviousLedger ?? 'none'}`,
    `segments: ${res.segmentCount}  events: ${res.eventCount ?? 0}  filesRestored: ${res.filesRestored}`,
    `viewDigest: ${res.viewDigest ?? 'null'}`,
  ].join('\n') + '\n';
}

function formatRepairText(res: RepairLedgerResult): string {
  const lines = [
    `Ledger repair (${res.dryRun ? 'dry-run' : 'applied'}): ok=${res.ok}  quarantined=${res.quarantined.length}  remainingErrors=${res.remainingErrors}`,
  ];
  if (res.preRepairBackupId) lines.push(`preRepairBackupId: ${res.preRepairBackupId}`);
  if (res.quarantineDir) lines.push(`quarantineDir: ${res.quarantineDir}`);
  for (const item of res.quarantined) {
    lines.push(`- isolated ${item.originalRelPath} -> ${item.quarantinedPath} (${item.bytes} bytes, sha256=${item.sha256.slice(0, 12)}...): ${item.reason}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatDoctorLedgerText(report: LedgerDoctorReport): string {
  const lines = [
    `Ledger doctor (read-only): ${report.ok ? 'OK' : 'ISSUES FOUND'}`,
    `root: ${report.root}`,
    `ledgerDir: ${report.ledgerDir} (exists=${report.exists})`,
    `segments: ${report.segmentCount}  events: ${report.eventCount}  backups: ${report.backups.count} (latest=${report.backups.latestId ?? 'none'})`,
    `checkpoint: present=${report.checkpoint.present} valid=${report.checkpoint.valid ?? 'n/a'}  locks: ${report.locks.length}`,
  ];
  for (const issue of report.issues) {
    lines.push(`- [${issue.severity.toUpperCase()} ${issue.code}]${issue.path ? ` ${issue.path}:` : ''} ${issue.message}`);
  }
  return `${lines.join('\n')}\n`;
}

const BACKUP_USAGE = [
  'Usage:',
  '  ano backup create [--root <path>] [--out <dir>] [--json]',
  '  ano backup verify <id|path> [--root <path>] [--out <dir>] [--json]',
  '  ano backup restore <id|path> [--confirm] [--root <path>] [--out <dir>] [--json]',
  '  ano backup list [--root <path>] [--out <dir>] [--json]',
  '  ano backup repair [--root <path>] [--out <dir>] [--confirm] [--json]',
  '  ano doctor ledger [--root <path>] [--out <dir>] [--json]',
].join('\n') + '\n';

/**
 * Single dispatch hook called from `src/surface/cli.ts` for `ano backup ...`
 * and read-only `ano doctor ledger`. Checks command ownership FIRST before
 * parsing any backup-specific flags so unrelated commands are never intercepted.
 */
export async function dispatchBackupOrDoctorLedger(
  ownArgs: readonly string[],
  root: string,
): Promise<BackupCliResult | undefined> {
  const isDoctorLedger = ownArgs[0] === 'doctor' && ownArgs[1] === 'ledger';
  const isBackup = ownArgs[0] === 'backup';
  if (!isDoctorLedger && !isBackup) return undefined;

  const asJson = hasFlag(ownArgs, '--json');
  if (hasFlag(ownArgs, '--out') && flagValue(ownArgs, '--out') === undefined) {
    return { code: 2, output: `--out requires a directory path\n${BACKUP_USAGE}` };
  }
  if (hasFlag(ownArgs, '--backup-dir') && flagValue(ownArgs, '--backup-dir') === undefined) {
    return { code: 2, output: `--backup-dir requires a directory path\n${BACKUP_USAGE}` };
  }
  const backupDir = flagValue(ownArgs, '--out') ?? flagValue(ownArgs, '--backup-dir');

  if (isDoctorLedger) {
    const report = doctorLedger(root, backupDir === undefined ? {} : { backupDir });
    const exitCode = report.ok ? 0 : 1;
    return asJson ? jsonOut(report, exitCode) : { code: exitCode, output: formatDoctorLedgerText(report) };
  }

  const action = ownArgs[1];
  try {
    if (action === 'create') {
      const result = await createLedgerBackup(root, backupDir === undefined ? {} : { backupDir });
      return asJson ? jsonOut(result, 0) : { code: 0, output: formatCreateText(result) };
    }
    if (action === 'list') {
      const items = listLedgerBackups(root, backupDir === undefined ? {} : { backupDir });
      return asJson ? jsonOut({ backups: items }, 0) : { code: 0, output: formatListText(items) };
    }
    if (action === 'verify') {
      const target = positionalArg(ownArgs, 2);
      if (!target) return { code: 2, output: `backup verify requires <id|path>\n${BACKUP_USAGE}` };
      const result = verifyLedgerBackup(root, target, backupDir === undefined ? {} : { backupDir });
      const exitCode = result.ok ? 0 : 1;
      return asJson ? jsonOut(result, exitCode) : { code: exitCode, output: formatVerifyText(result) };
    }
    if (action === 'restore') {
      const target = positionalArg(ownArgs, 2);
      if (!target) return { code: 2, output: `backup restore requires <id|path>\n${BACKUP_USAGE}` };
      const confirm = hasFlag(ownArgs, '--confirm');
      const result = await restoreLedgerBackup(root, target, {
        confirm,
        ...(backupDir === undefined ? {} : { backupDir }),
      });
      const exitCode = result.ok && result.applied ? 0 : 1;
      return asJson ? jsonOut(result, exitCode) : { code: exitCode, output: formatRestoreText(result) };
    }
    if (action === 'repair') {
      const confirm = hasFlag(ownArgs, '--confirm');
      const result = await repairLedger(root, { confirm, ...(backupDir === undefined ? {} : { backupDir }) });
      const exitCode = result.ok || (result.dryRun && result.quarantined.length === 0) ? 0 : 1;
      return asJson ? jsonOut(result, exitCode) : { code: exitCode, output: formatRepairText(result) };
    }
    return { code: 2, output: BACKUP_USAGE };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return asJson
      ? jsonOut({ ok: false, error: message, code: typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'BACKUP_ERROR' }, 1)
      : { code: 1, output: `${message}\n` };
  }
}
