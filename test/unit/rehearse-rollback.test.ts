import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { onCleanup } from '../helpers/cleanup.ts';
import { DEFAULT_PREVIOUS_RELEASE, missingIds, snapshotLedgerOnDisk } from '../../scripts/rehearse-rollback.ts';

test('DEFAULT_PREVIOUS_RELEASE pins the published v0.1.0 GitHub Release asset and SHA-256', () => {
  assert.equal(DEFAULT_PREVIOUS_RELEASE.tag, 'v0.1.0');
  assert.equal(DEFAULT_PREVIOUS_RELEASE.version, '0.1.0');
  assert.match(DEFAULT_PREVIOUS_RELEASE.sha256, /^[a-f0-9]{64}$/u);
  assert.equal(
    DEFAULT_PREVIOUS_RELEASE.url,
    'https://github.com/happy520ai/agent-nihil-obstat/releases/download/v0.1.0/agent-nihil-obstat-0.1.0.tgz',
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
