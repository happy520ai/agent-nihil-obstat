import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ingestKnowledgeSource } from '../../src/capabilities/knowledge-ingest.ts';
import {
  AuthorizedSqliteAttestor,
  authorizedSqliteSourceRefs,
  sqliteSourceRef,
  type AuthorizedSqliteSourcePolicy,
} from '../../src/capabilities/sqlite-source-attestation.ts';
import { KnowledgeIndex } from '../../src/memory/knowledge-index.ts';
import { createSurfaceCapabilityBridge } from '../../src/surface/service-capabilities.ts';

const COLUMNS = ['id', 'title', 'category', 'tags', 'content', 'source', 'created_at', 'updated_at'] as const;
const NOW = '2026-12-16T00:00:00.000Z';

async function fixture(): Promise<{ root: string; dbPath: string; policy: AuthorizedSqliteSourcePolicy; close: () => Promise<void> }> {
  const temporaryRoot = await mkdtemp(join(tmpdir(), 'ano-sqlite-attest-'));
  // macOS resolves /var/folders through a symlink to /private/var; the
  // attestor deliberately rejects symlink-aliased paths, so fixtures must use
  // the canonical path just like the configured production policy does.
  const root = await realpath(temporaryRoot);
  const dbPath = join(root, 'fixture.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE knowledge (
      id INTEGER PRIMARY KEY, title TEXT NOT NULL, category TEXT NOT NULL, tags TEXT NOT NULL,
      content TEXT NOT NULL, source TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    const insert = db.prepare('INSERT INTO knowledge (id, title, category, tags, content, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    insert.run(1, 'alpha beta gamma', 'catalog', 'a,b', 'alpha beta gamma delta epsilon zeta eta theta iota kappa', 'fixture://one', NOW, NOW);
    insert.run(2, 'other record', 'ops', 'c', `${'omega '.repeat(80)}`, 'fixture://two', NOW, NOW);
    insert.run(3, '供应商发货规则', 'ops', '物流,售后', '本条目规定供应商发货时效与售后退款核验标准，适用于常规订单。', 'fixture://three', NOW, NOW);
  } finally {
    db.close();
  }
  const policy: AuthorizedSqliteSourcePolicy = {
    databasePath: dbPath,
    table: 'knowledge',
    columns: [...COLUMNS],
    orderBy: 'id',
    maxRows: 5000,
    maxChars: 256,
    overlap: 50,
  };
  return { root, dbPath, policy, close: () => rm(root, { recursive: true, force: true }) };
}

async function ingestedIndex(root: string, dbPath: string, policy: AuthorizedSqliteSourcePolicy): Promise<KnowledgeIndex> {
  const sourceRef = sqliteSourceRef(dbPath);
  const report = await ingestKnowledgeSource('sqlite', {
    source: sourceRef,
    roots: [root],
    query: 'SELECT id, title, category, tags, content, source, created_at, updated_at FROM knowledge ORDER BY id',
    columns: [...COLUMNS],
    maxChars: policy.maxChars,
    overlap: policy.overlap,
    maxRows: policy.maxRows,
  });
  assert.equal(report.status, 'ok');
  const index = KnowledgeIndex.open(root);
  index.upsertSource({
    source_key: 'src-fixture',
    source_ref: report.source_ref,
    source_digest: report.source_digest,
    captured_at: report.captured_at,
    slices: report.slices.map(slice => ({
      slice_id: slice.slice_id,
      source_ref: slice.source_ref,
      source_digest: report.source_digest,
      text: slice.text,
      locator: slice.locator,
      captured_at: slice.captured_at,
      valid_from: slice.valid_from,
      valid_to: slice.valid_to,
      status: slice.status,
    })),
  });
  return index;
}

test('authorized SQLite attestation reproduces source digest, row, chunk and slice digest', async () => {
  const f = await fixture();
  const index = await ingestedIndex(f.root, f.dbPath, f.policy);
  try {
    const attester = new AuthorizedSqliteAttestor(index, f.policy);
    const hits = index.search('alpha beta gamma', { limit: 5 });
    assert.equal(hits.length, 1);
    const hit = hits[0]!;
    const proof = attester.attest(hit);
    assert.ok(proof);
    assert.equal(proof.kind, 'external-sqlite');
    assert.equal(proof.row, 1);
    assert.equal(proof.chunk, 1);
    assert.equal(proof.source_ref, sqliteSourceRef(f.dbPath));
    assert.equal(proof.source_digest, hit.source_digest);
    assert.equal(proof.slice_digest, index.getSlice(hit.source_key, hit.slice_id)?.slice_digest);
    assert.equal(proof.locator, hit.locator);
    assert.equal(attester.attest({ ...hit, locator: `${hit.source_ref}#row:2#chunk-1` }), null);
    assert.equal(attester.attest({ ...hit, text: `${hit.text} tampered` }), null);
    assert.equal(attester.matches({ source_ref: 'sqlite:///different.db' }), false);
  } finally {
    index.close();
    await f.close();
  }
});

test('authorized SQLite attestation fails closed on source content change and schema/table drift', async () => {
  const f = await fixture();
  const index = await ingestedIndex(f.root, f.dbPath, f.policy);
  try {
    const attester = new AuthorizedSqliteAttestor(index, f.policy);
    const hit = index.search('alpha beta gamma', { limit: 5 })[0]!;
    assert.ok(attester.attest(hit));

    const db = new DatabaseSync(f.dbPath);
    try { db.prepare('UPDATE knowledge SET content = ? WHERE id = 1').run('changed content'); } finally { db.close(); }
    const changed = new AuthorizedSqliteAttestor(index, f.policy);
    assert.equal(changed.attest(hit), null);

    const wrongTable = new AuthorizedSqliteAttestor(index, { ...f.policy, table: 'not_knowledge' });
    assert.equal(wrongTable.attest(hit), null);
    const wrongColumns = new AuthorizedSqliteAttestor(index, { ...f.policy, columns: [...COLUMNS, 'missing_column'] });
    assert.equal(wrongColumns.attest(hit), null);
    assert.equal(new AuthorizedSqliteAttestor(index, { ...f.policy, databasePath: f.root }).attest(hit), null);
  } finally {
    index.close();
    await f.close();
  }
});

test('authorized SQLite attestation cannot trust a tampered index slice digest', async () => {
  const f = await fixture();
  const index = await ingestedIndex(f.root, f.dbPath, f.policy);
  const hit = index.search('alpha beta gamma', { limit: 5 })[0]!;
  index.close();
  try {
    const indexDb = new DatabaseSync(join(f.root, '.ano', 'cache', 'knowledge.db'));
    try {
      indexDb.prepare('UPDATE slices SET slice_digest = ? WHERE slice_id = ?').run('0'.repeat(64), hit.slice_id);
    } finally {
      indexDb.close();
    }
    const reopened = KnowledgeIndex.open(f.root);
    try {
      const attester = new AuthorizedSqliteAttestor(reopened, f.policy);
      assert.equal(attester.attest(hit), null);
    } finally {
      reopened.close();
    }
  } finally {
    await f.close();
  }
});

test('evidenceRecall uses authorized external SQLite proof and abstains after source drift', async () => {
  const f = await fixture();
  const index = await ingestedIndex(f.root, f.dbPath, f.policy);
  index.close();
  try {
    const bridge = createSurfaceCapabilityBridge({ sqlitePolicies: [f.policy] });
    const report = await bridge.evidenceRecall(f.root, { query: 'alpha beta gamma', candidates: [], topK: 5 });
    assert.ok(report.citations.length > 0, 'attested external hit must produce a citation');
    assert.ok(report.citations.every(citation => citation.source_ref === sqliteSourceRef(f.dbPath)));
    assert.ok(report.judge_states.some(state => state.outcome === 'necessary'));

    const db = new DatabaseSync(f.dbPath);
    try { db.prepare('UPDATE knowledge SET content = ? WHERE id = 1').run('changed content'); } finally { db.close(); }
    const afterDrift = await bridge.evidenceRecall(f.root, { query: 'alpha beta gamma', candidates: [], topK: 5 });
    assert.equal(afterDrift.citations.length, 0);
    assert.ok(afterDrift.judge_states.some(state => state.signals.some(signal => signal.kind === 'provenance_missing')));
  } finally {
    await f.close();
  }
});

test('evidenceRecall cites Chinese business-body phrases via authorized external SQLite proof', async () => {
  const f = await fixture();
  const index = await ingestedIndex(f.root, f.dbPath, f.policy);
  index.close();
  try {
    const bridge = createSurfaceCapabilityBridge({ sqlitePolicies: [f.policy] });
    for (const query of ['供应商', '发货', '售后退款核验']) {
      const report = await bridge.evidenceRecall(f.root, { query, candidates: [], topK: 5 });
      assert.equal(report.citations.length, 1, `expected attested citation for Chinese query ${query}`);
      assert.equal(report.citations[0]?.locator, `${sqliteSourceRef(f.dbPath)}#row:3#chunk-1`);
      assert.ok(report.judge_states.some(state => state.outcome === 'necessary'));
    }
  } finally {
    await f.close();
  }
});

test('authorized SQLite attestation rejects invalid policies, missing files, row-cap overflow, and unindexed sources', async () => {
  const f = await fixture();
  const index = await ingestedIndex(f.root, f.dbPath, f.policy);
  try {
    const hit = index.search('alpha beta gamma', { limit: 5 })[0]!;
    assert.deepEqual(authorizedSqliteSourceRefs([f.policy]), [sqliteSourceRef(f.dbPath)]);
    const invalidPolicies: AuthorizedSqliteSourcePolicy[] = [
      { ...f.policy, databasePath: 'relative/path.db' },
      { ...f.policy, table: 'bad-table!' },
      { ...f.policy, orderBy: 'bad-order!' },
      { ...f.policy, columns: [] },
      { ...f.policy, columns: ['id', 'id'] },
      { ...f.policy, columns: ['id', 'bad-col!'] },
      { ...f.policy, orderBy: 'missing_order_col' },
      { ...f.policy, databasePath: join(f.root, 'does-not-exist.db') },
      { ...f.policy, maxRows: 1 },
    ];
    assert.deepEqual(authorizedSqliteSourceRefs(invalidPolicies.slice(0, 7)), []);
    for (const bad of invalidPolicies) {
      assert.equal(new AuthorizedSqliteAttestor(index, bad).attest(hit), null);
    }

    // Unindexed / removed source fails closed
    index.removeSource('src-fixture');
    assert.equal(new AuthorizedSqliteAttestor(index, f.policy).attest(hit), null);
  } finally {
    index.close();
    await f.close();
  }
});
