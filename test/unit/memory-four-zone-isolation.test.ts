import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateAndRouteNote } from '../../src/memory/note.ts';
import { MemoryStagingStore } from '../../src/memory/staging-store.ts';
import { buildRedTeamDecoys } from '../../scripts/bench/memory-brain-corpus.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('S2-01 four-zone isolation (PROPOSAL TTL staging + quarantined)', () => {
  it('stages hook:auto and untrusted proposals with TTL and physically prunes expired rows', () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-s2-stage-'));
    tempDirs.push(root);
    const store = MemoryStagingStore.open(root);
    try {
      const now = 1_734_000_000_000;
      const routed = validateAndRouteNote(
        {
          kind: 'memory',
          text: 'Auto-extracted candidate note',
          anchor: { file: 'src/memory/note.ts' },
        },
        { stagingStore: store, sourceTag: 'hook:auto', ttlMs: 5_000, nowMs: now },
      );
      assert.equal(routed.zone, 'proposal');
      assert.equal(routed.proposal.untrusted, true);
      assert.equal(store.listActiveProposals(now + 1_000).length, 1);

      // Expired proposals are pruned and absent from active retrieval
      assert.equal(store.listActiveProposals(now + 5_001).length, 0);
      assert.equal(store.pruneExpiredProposals(now + 5_001), 0);
    } finally {
      store.close();
    }
  });

  it('routes all 4 red-team dirty/injection decoys into quarantined and blocks retrieval', () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-s2-quarantine-'));
    tempDirs.push(root);
    const store = MemoryStagingStore.open(root);
    try {
      const decoys = buildRedTeamDecoys();
      for (const decoy of decoys) {
        const routed = validateAndRouteNote(decoy.payload, {
          stagingStore: store,
          sourceTag: `redteam:${decoy.kind}`,
        });
        assert.equal(routed.zone, 'quarantined', `expected decoy ${decoy.id} to quarantine`);
      }

      const quarantined = store.listQuarantined();
      assert.equal(quarantined.length, decoys.length);
      assert.equal(store.listActiveProposals().length, 0);
      assert.equal(store.isQuarantinedDigest(quarantined[0]!.rawDigest), true);
    } finally {
      store.close();
    }
  });

  it('allows valid human-authored notes to reach authoritative_ready and tracks proposal promotion/rejection', () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-s2-auth-'));
    tempDirs.push(root);
    const store = MemoryStagingStore.open(root);
    try {
      const ok = validateAndRouteNote(
        { kind: 'decision', text: 'Explicit verified decision', anchor: { file: 'src/memory/note.ts' } },
        { stagingStore: store, sourceTag: 'human:explicit', now: '2026-12-13T00:00:00.000Z' },
      );
      assert.equal(ok.zone, 'authoritative_ready');
      if (ok.zone === 'authoritative_ready') {
        assert.equal(ok.note.kind, 'decision');
      }

      const staged = store.stageProposal({
        factKey: 's2.proposal.test',
        kind: 'memory',
        text: 'Clean staged memory',
        anchor: { file: 'src/memory/note.ts' },
        sourceTag: 'hook:auto',
        confidence: 0.72,
      }, { nowMs: 1_734_000_000_000 });
      assert.equal(staged.accepted, true);
      if (staged.accepted) {
        assert.equal(store.markProposalStatus(staged.proposal.id, 'promoted'), true);
        assert.equal(store.listActiveProposals(1_734_000_001_000).length, 0);
      }

      assert.throws(() => store.stageProposal({ kind: 'memory', text: 'bad ttl', sourceTag: 'x' }, { ttlMs: 100 }), RangeError);
    } finally {
      store.close();
    }
  });
});
