import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { genesisHash, hashEvent, type LedgerEvent } from '../../src/ledger/event.ts';
import { clearViewStatementPool, initViews, preparedViewStatement, readMemoryEdges, readMemoryRecords, resetViews, viewDigest, type ViewReplayEntry } from '../../src/ledger/views.ts';
import { ProjectedProbeStore, SqliteProbeStore } from '../../src/memory/probe-store.ts';
import type { AnchorProbeSnapshot } from '../../src/memory/probe-contract.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function sampleEntries(): ViewReplayEntry[] {
  const e1: LedgerEvent = {
    id: '01JB8000000000000000000001',
    hlc: { physical: 1_730_000_001_000, logical: 0, actor: 'prep-test' },
    actor: 'prep-test',
    kind: 'memory.revised',
    payload: {
      intent: 'revise',
      fact_key: 'prep.fact.one',
      record: {
        kind: 'decision',
        text: 'Decision 1',
        anchor: { file: 'src/memory/probe-store.ts', qualifiedName: 'SqliteProbeStore' },
      },
      supersedes: [],
      reason: 'init',
      effective_from: '2026-12-13T00:00:00.000Z',
      effective_to: null,
    },
    idem_key: 'prep-1',
    prev_hash: genesisHash,
  };
  const e2: LedgerEvent = {
    id: '01JB8000000000000000000002',
    hlc: { physical: 1_730_000_002_000, logical: 0, actor: 'prep-test' },
    actor: 'prep-test',
    kind: 'memory.revised',
    payload: {
      intent: 'revise',
      fact_key: 'prep.fact.two',
      record: {
        kind: 'pitfall',
        text: 'Pitfall 2',
        anchor: { file: 'src/ledger/views.ts', qualifiedName: 'preparedViewStatement' },
      },
      supersedes: [],
      reason: 'init',
      effective_from: '2026-12-13T00:00:00.000Z',
      effective_to: null,
    },
    idem_key: 'prep-2',
    prev_hash: hashEvent(e1),
  };
  const e3: LedgerEvent = {
    id: '01JB8000000000000000000003',
    hlc: { physical: 1_730_000_003_000, logical: 0, actor: 'prep-test' },
    actor: 'prep-test',
    kind: 'memory.related',
    payload: { edge: 'explains', from_ref: e1.id, to_ref: e2.id, reason: 'link' },
    idem_key: 'prep-3',
    prev_hash: hashEvent(e2),
  };
  return [
    { event: e1, segment: 's1.jsonl' },
    { event: e2, segment: 's1.jsonl' },
    { event: e3, segment: 's1.jsonl' },
  ];
}

describe('S1-03 hot-path statement pool & covering indexes', () => {
  it('reuses prepared SQLite statements per DatabaseSync and clears cleanly on reset', () => {
    const db = new DatabaseSync(':memory:');
    try {
      initViews(db);
      const s1 = preparedViewStatement(db, 'SELECT COUNT(*) AS n FROM memory_records');
      const s2 = preparedViewStatement(db, 'SELECT COUNT(*) AS n FROM memory_records');
      assert.equal(s1, s2);
      resetViews(db);
      const s3 = preparedViewStatement(db, 'SELECT COUNT(*) AS n FROM memory_records');
      assert.notEqual(s1, s3);
      clearViewStatementPool(db);
    } finally {
      db.close();
    }
  });

  it('produces identical results between ProjectedProbeStore indexed lookups and SqliteProbeStore prepared pool', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ano-s1-prep-'));
    tempDirs.push(dir);
    const entries = sampleEntries();
    const snapshot: AnchorProbeSnapshot = {
      project_scope: 'prep-scope',
      ledger_digest: viewDigest(entries),
      graph_revision: createHash('sha256').update('rev').digest('hex'),
      source_fingerprint: null,
      connected_digest: null,
    };

    const projected = ProjectedProbeStore.create(entries, snapshot);
    const sqlite = SqliteProbeStore.open(dir);
    try {
      sqlite.rebuild(entries, snapshot);

      // Indexed file, symbol, fact_key, and ref lookups match exactly
      assert.deepEqual(
        projected.candidates({ file: 'src/memory/probe-store.ts' }),
        sqlite.candidates({ file: 'src/memory/probe-store.ts' }),
      );
      assert.deepEqual(
        projected.candidates({ symbol: 'preparedViewStatement' }),
        sqlite.candidates({ symbol: 'preparedViewStatement' }),
      );
      assert.deepEqual(
        projected.candidates({ fact_key: 'prep.fact.one' }),
        sqlite.candidates({ fact_key: 'prep.fact.one' }),
      );
      // Repeat lookups hit lazy maps / prepared pool
      assert.equal(projected.candidates({ file: 'src/missing.ts' }).length, 0);
      assert.equal(projected.candidates({ symbol: 'missingSym' }).length, 0);
      assert.equal(projected.candidates({ task_id: 'T-NONE' }).length, 0);

      const ref = entries[0]!.event.id;
      assert.deepEqual(projected.evidence(ref), sqlite.evidence(ref));
      assert.deepEqual(projected.status(ref), sqlite.status(ref));
      assert.deepEqual(projected.provenance(ref), sqlite.provenance(ref));
      assert.equal(projected.fingerprints().length, 2);
      assert.deepEqual(projected.adjacency(ref), sqlite.adjacency(ref));
      assert.equal(sqlite.refresh(entries, snapshot), 'fresh');
    } finally {
      projected.close();
      sqlite.close();
    }
  });

  it('covers readMemoryRecords and readMemoryEdges via prepared pool', () => {
    const entries = sampleEntries();
    const snapshot: AnchorProbeSnapshot = {
      project_scope: 'prep-scope',
      ledger_digest: viewDigest(entries),
      graph_revision: null,
      source_fingerprint: null,
      connected_digest: null,
    };
    const db = new DatabaseSync(':memory:');
    try {
      initViews(db);
      const store = ProjectedProbeStore.create(entries, snapshot);
      try {
        assert.equal(store.candidates().length, 2);
      } finally {
        store.close();
      }
      assert.equal(readMemoryRecords(db).length, 0);
      assert.equal(readMemoryEdges(db).length, 0);
    } finally {
      db.close();
    }
  });
});
