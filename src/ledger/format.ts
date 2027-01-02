import { randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  LEDGER_EVENT_SCHEMA_VERSION,
  LEDGER_FORMAT_FILENAME,
  LEDGER_FORMAT_VERSION,
  LedgerIntegrityError,
  LedgerNewerVersionError,
} from './event.ts';

export interface LedgerFormatMetadata {
  readonly format_version: number;
  readonly min_reader_version: number;
  readonly event_schema_version: number;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function syncDirBestEffortOnUnsupportedFs(directory: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(directory, 'r');
  try {
    fsyncSync(fd);
  } catch (error) {
    if (errorCode(error) === 'EINVAL' || errorCode(error) === 'ENOTSUP') return;
    throw error;
  } finally {
    closeSync(fd);
  }
}

/**
 * Read `.ano/ledger/format.json` if present. Returns `undefined` only when the
 * file does not exist (legacy v0.1.0-alpha.0 / v0.1.0 ledgers). Symlinks,
 * non-regular files, invalid JSON, and malformed version numbers fail closed
 * with `LedgerIntegrityError`. Extra unknown fields are tolerated so future
 * additive metadata does not break older readers when `min_reader_version` is
 * still supported.
 */
export function readLedgerFormat(ledgerDir: string): LedgerFormatMetadata | undefined {
  const formatPath = join(ledgerDir, LEDGER_FORMAT_FILENAME);
  let stat;
  try {
    stat = lstatSync(formatPath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new LedgerIntegrityError(`Ledger format descriptor must be a regular file: ${formatPath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(formatPath, 'utf8'));
  } catch {
    throw new LedgerIntegrityError(`Invalid JSON in ledger format descriptor: ${formatPath}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LedgerIntegrityError(`Ledger format descriptor must be a JSON object: ${formatPath}`);
  }
  const record = parsed as Record<string, unknown>;
  const formatVersion = record['format_version'];
  const minReaderVersion = record['min_reader_version'];
  const eventSchemaVersion = record['event_schema_version'];
  if (!isPositiveInt(formatVersion) || !isPositiveInt(minReaderVersion) || !isPositiveInt(eventSchemaVersion)) {
    throw new LedgerIntegrityError(`Malformed version numbers in ledger format descriptor: ${formatPath}`);
  }
  if (minReaderVersion > formatVersion) {
    throw new LedgerIntegrityError(
      `Invalid ledger format descriptor (${formatPath}): min_reader_version (${minReaderVersion}) exceeds format_version (${formatVersion})`,
    );
  }
  return {
    format_version: formatVersion,
    min_reader_version: minReaderVersion,
    event_schema_version: eventSchemaVersion,
  };
}

/**
 * Verify that this ANO release supports reading the ledger directory's
 * `format.json`. Throws `LedgerNewerVersionError` (with an explicit upgrade
 * prompt) when the ledger requires a newer reader or event schema version.
 */
export function assertLedgerFormatCompatible(ledgerDir: string): LedgerFormatMetadata | undefined {
  const metadata = readLedgerFormat(ledgerDir);
  if (metadata === undefined) return undefined;
  if (metadata.min_reader_version > LEDGER_FORMAT_VERSION) {
    throw new LedgerNewerVersionError(
      `Ledger requires format version ${metadata.min_reader_version} (format_version=${metadata.format_version}), `
      + `but this version of ANO supports up to format version ${LEDGER_FORMAT_VERSION}. Please upgrade ANO.`,
      {
        reason: 'format_version',
        foundFormatVersion: metadata.min_reader_version,
        supportedFormatVersion: LEDGER_FORMAT_VERSION,
        foundEventSchemaVersion: metadata.event_schema_version,
        supportedEventSchemaVersion: LEDGER_EVENT_SCHEMA_VERSION,
      },
    );
  }
  if (metadata.event_schema_version > LEDGER_EVENT_SCHEMA_VERSION) {
    throw new LedgerNewerVersionError(
      `Ledger uses event schema version ${metadata.event_schema_version}, `
      + `but this version of ANO supports up to event schema version ${LEDGER_EVENT_SCHEMA_VERSION}. Please upgrade ANO.`,
      {
        reason: 'event_schema_version',
        foundFormatVersion: metadata.format_version,
        supportedFormatVersion: LEDGER_FORMAT_VERSION,
        foundEventSchemaVersion: metadata.event_schema_version,
        supportedEventSchemaVersion: LEDGER_EVENT_SCHEMA_VERSION,
      },
    );
  }
  return metadata;
}

/** Ledger directories whose format.json entry has been directory-synced in this process. */
const durableFormatDirs = new Set<string>();

/**
 * Persist `.ano/ledger/format.json` atomically on ledger writes if absent.
 * Never downgrades or overwrites an existing compatible descriptor with higher
 * `format_version`, and refuses to write when `format.json` requires a newer
 * reader.
 */
export function ensureLedgerFormatWritten(ledgerDir: string): void {
  const resolvedDir = resolve(ledgerDir);
  const existing = assertLedgerFormatCompatible(resolvedDir);
  if (
    existing !== undefined
    && existing.format_version >= LEDGER_FORMAT_VERSION
    && existing.min_reader_version >= LEDGER_FORMAT_VERSION
    && existing.event_schema_version >= LEDGER_EVENT_SCHEMA_VERSION
  ) {
    if (!durableFormatDirs.has(resolvedDir)) {
      syncDirBestEffortOnUnsupportedFs(resolvedDir);
      durableFormatDirs.add(resolvedDir);
    }
    return;
  }
  durableFormatDirs.delete(resolvedDir);
  const formatPath = join(resolvedDir, LEDGER_FORMAT_FILENAME);
  const payload = Buffer.from(
    `${JSON.stringify({
      format_version: Math.max(existing?.format_version ?? 0, LEDGER_FORMAT_VERSION),
      min_reader_version: Math.max(existing?.min_reader_version ?? 0, LEDGER_FORMAT_VERSION),
      event_schema_version: Math.max(existing?.event_schema_version ?? 0, LEDGER_EVENT_SCHEMA_VERSION),
    }, null, 2)}\n`,
    'utf8',
  );
  mkdirSync(dirname(formatPath), { recursive: true });
  const tempPath = `${formatPath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const fd = openSync(tempPath, 'wx');
  try {
    try {
      let offset = 0;
      while (offset < payload.length) {
        const written = writeSync(fd, payload, offset, payload.length - offset, null);
        if (written === 0) throw new Error(`Atomic write wrote zero bytes to ${tempPath}`);
        offset += written;
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, formatPath);
  } catch (error) {
    try { unlinkSync(tempPath); } catch { /* retain original error */ }
    throw error;
  }
  syncDirBestEffortOnUnsupportedFs(resolvedDir);
  durableFormatDirs.add(resolvedDir);
}
