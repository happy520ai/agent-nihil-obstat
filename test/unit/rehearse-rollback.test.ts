import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { onCleanup } from '../helpers/cleanup.ts';
import {
  assertRollbackVersionOrder,
  classifyNewerLedgerRejection,
  compareSemver,
  DEFAULT_PREVIOUS_RELEASE,
  missingIds,
  snapshotLedgerOnDisk,
} from '../../scripts/rehearse-rollback.ts';

test('DEFAULT_PREVIOUS_RELEASE pins the published v0.1.0 GitHub Release asset and SHA-256', () => {
  assert.equal(DEFAULT_PREVIOUS_RELEASE.tag, 'v0.1.0');
  assert.equal(DEFAULT_PREVIOUS_RELEASE.version, '0.1.0');
  assert.match(DEFAULT_PREVIOUS_RELEASE.sha256, /^[a-f0-9]{64}$/u);
  assert.equal(
    DEFAULT_PREVIOUS_RELEASE.url,
    'https://github.com/happy520ai/agent-nihil-obstat/releases/download/v0.1.0/agent-nihil-obstat-0.1.0.tgz',
  );
});

test('compareSemver and assertRollbackVersionOrder strictly enforce N > N-1 version precedence', () => {
  assert.equal(compareSemver('0.1.1', '0.1.0'), 1);
  assert.equal(compareSemver('0.1.0', '0.1.0-alpha.0'), 1);
  assert.equal(compareSemver('0.1.0-alpha.1', '0.1.0-alpha.0'), 1);
  assert.equal(compareSemver('0.1.0-rc.1', '0.1.0-beta.2'), 1);
  assert.equal(compareSemver('1.0.0', '0.9.9'), 1);
  assert.equal(compareSemver('0.1.0', '0.1.0'), 0);
  assert.equal(compareSemver('0.1.0', '0.1.1'), -1);

  assert.throws(() => compareSemver('01.0.0', '0.1.0'), /Invalid SemVer/u);
  assert.throws(() => compareSemver('1.0.0-01', '0.1.0'), /Invalid SemVer/u);

  assert.doesNotThrow(() => assertRollbackVersionOrder('0.1.1', '0.1.0'));
  assert.throws(() => assertRollbackVersionOrder('0.1.0', '0.1.0'), /distinct versions/u);
  assert.throws(() => assertRollbackVersionOrder('0.1.0', '0.1.1'), /requires current version/u);
});

test('classifyNewerLedgerRejection distinguishes business rejection from crashes and unrelated exits', () => {
  // Clean business rejection matching newer-ledger contract passes classification.
  assert.equal(
    classifyNewerLedgerRejection({
      status: 1,
      signal: null,
      stdout: '',
      stderr: 'Error [LEDGER_NEWER_VERSION]: ledger format version 4 requires upgrading ano',
    }).kind,
    'business-rejection',
  );

  // Process crashes, signals, spawn errors, and missing modules must NEVER be treated as valid rejections.
  assert.equal(
    classifyNewerLedgerRejection({ status: null, signal: 'SIGKILL', stdout: '', stderr: '' }).kind,
    'process-crash',
  );
  assert.equal(
    classifyNewerLedgerRejection({ status: null, signal: null, stdout: '', stderr: '', error: new Error('ENOENT') }).kind,
    'process-crash',
  );
  assert.equal(
    classifyNewerLedgerRejection({
      status: 1,
      signal: null,
      stdout: '',
      stderr: 'TypeError: Cannot read properties of undefined (reading ledger_version)',
    }).kind,
    'process-crash',
  );
  assert.equal(
    classifyNewerLedgerRejection({
      status: 1,
      signal: null,
      stdout: '',
      stderr: 'Error [ERR_MODULE_NOT_FOUND]: Cannot find package',
    }).kind,
    'process-crash',
  );

  // Exit 0 or generic unrelated non-zero exits are rejected as unexpected.
  assert.equal(
    classifyNewerLedgerRejection({ status: 0, signal: null, stdout: '{}', stderr: '' }).kind,
    'unexpected-exit',
  );
  assert.equal(
    classifyNewerLedgerRejection({ status: 1, signal: null, stdout: '', stderr: 'Unknown flag --foo' }).kind,
    'unexpected-exit',
  );
});

test('snapshotLedgerOnDisk hashes segment files and collects unique sorted event ids', (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ano-rb-snap-')));
  onCleanup(t, () => rmSync(root, { recursive: true, force: true }));

  assert.deepEqual(snapshotLedgerOnDisk(root), { segmentFiles: [], eventIds: [], segmentDigests: {} });

  const ledgerDir = join(root, '.ano', 'ledger');
  mkdirSync(ledgerDir, { recursive: true });
  writeFileSync(
    join(ledgerDir, '001.jsonl'),
    `${JSON.stringify({ id: 'EVT-B' })}\n${JSON.stringify({ id: 'EVT-A' })}\n`,
  );
  writeFileSync(
    join(ledgerDir, '002.jsonl'),
    `${JSON.stringify({ id: 'EVT-C' })}\n${JSON.stringify({ id: 'EVT-A' })}\n`,
  );

  const snapshot = snapshotLedgerOnDisk(root);
  assert.deepEqual(snapshot.segmentFiles, ['001.jsonl', '002.jsonl']);
  assert.deepEqual(snapshot.eventIds, ['EVT-A', 'EVT-B', 'EVT-C']);
  assert.match(snapshot.segmentDigests['001.jsonl'] ?? '', /^[a-f0-9]{64}$/u);
  assert.match(snapshot.segmentDigests['002.jsonl'] ?? '', /^[a-f0-9]{64}$/u);
});

test('missingIds reports lost task or event ids deterministically', () => {
  assert.deepEqual(missingIds(['A', 'B'], ['A', 'B', 'C']), []);
  assert.deepEqual(missingIds(['C', 'A', 'B'], ['B']), ['A', 'C']);
});
