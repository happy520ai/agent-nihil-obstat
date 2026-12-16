import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { genesisHash, type LedgerEvent } from '../../src/ledger/event.ts';
import { viewDigest, type ViewReplayEntry } from '../../src/ledger/views.ts';
import { ANCHOR_PROBE_REQUEST_SCHEMA_VERSION, type AnchorProbeSnapshot } from '../../src/memory/probe-contract.ts';
import { ProjectedProbeStore } from '../../src/memory/probe-store.ts';
import { assessProbeEvidenceConfidence, probe } from '../../src/memory/probe.ts';
import { classifyRelationPair, dualTrackForDecision, type RelationRecord } from '../../src/memory/relation-classifier.ts';

function makeRecord(overrides: Partial<RelationRecord> = {}): RelationRecord {
  return {
    record_ref: '01JBA000000000000000000001',
    scope: 's2-conf',
    fact_key: 's2.conf.fact',
    kind: 'decision',
    text: 'Use dual-track confidence output',
    symbol: null,
    file: 'src/memory/probe.ts',
    status: 'active',
    eligibility: 'governed',
    recorded_at: '2026-12-13T00:00:00.000Z',
    effective_from: '2026-12-13T00:00:00.000Z',
    effective_to: null,
    ...overrides,
  };
}

describe('S2-03 unified dual-track confidence (eligibility + confidence|null + basis)', () => {
  it('never fabricates confidence when basis is unknown and demotes low confidence or non-governed records', () => {
    const crossScope = classifyRelationPair(
      makeRecord({ record_ref: '01JBA000000000000000000001', scope: 'a' }),
      makeRecord({ record_ref: '01JBA000000000000000000002', scope: 'b' }),
    );
    const unknownTrack = dualTrackForDecision(crossScope, 'governed');
    assert.equal(unknownTrack.confidence, null);
    assert.equal(unknownTrack.confidence_basis, 'unknown');
    assert.equal(unknownTrack.review_status, 'needs_review');

    const sameFact = classifyRelationPair(
      makeRecord({ record_ref: '01JBA000000000000000000001' }),
      makeRecord({ record_ref: '01JBA000000000000000000002' }),
    );
    const governedHigh = dualTrackForDecision(sameFact, 'governed', 0.65);
    assert.equal(governedHigh.eligibility, 'governed');
    assert.equal(governedHigh.review_status, 'pass');
    assert.ok(typeof governedHigh.confidence === 'number');

    const legacyHigh = dualTrackForDecision(sameFact, 'legacy_unreviewed', 0.65);
    assert.equal(legacyHigh.eligibility, 'legacy_unreviewed');
    assert.equal(legacyHigh.review_status, 'needs_review');

    const thresholdDemoted = dualTrackForDecision(sameFact, 'governed', 0.999);
    assert.equal(thresholdDemoted.review_status, 'needs_review');
    assert.equal(thresholdDemoted.reasons.includes('below_confidence_threshold'), true);
  });

  it('assesses probe active_evidence with explicit null when unscored and demotes weak/unreviewed scores', () => {
    const revEvent: LedgerEvent = {
      id: '01JBB000000000000000000001',
      hlc: { physical: 1_734_000_000_000, logical: 0, actor: 's2-test' },
      actor: 's2-test',
      kind: 'memory.revised',
      payload: {
        intent: 'revise',
        fact_key: 's2.conf.key',
        record: {
          kind: 'decision',
          text: 'Governed decision for dual-track confidence',
          anchor: { file: 'src/memory/probe.ts' },
        },
        supersedes: [],
        reason: 'init',
        effective_from: '2026-12-13T00:00:00.000Z',
        effective_to: null,
      },
      idem_key: 's2-conf-1',
      prev_hash: genesisHash,
    };
    const entries: ViewReplayEntry[] = [{ event: revEvent, segment: 's1.jsonl' }];
    const snapshot: AnchorProbeSnapshot = {
      project_scope: 's2-conf',
      ledger_digest: viewDigest(entries),
      graph_revision: createHash('sha256').update('rev').digest('hex'),
      source_fingerprint: null,
      connected_digest: null,
    };
    const store = ProjectedProbeStore.create(entries, snapshot);
    try {
      const response = probe({
        schema_version: ANCHOR_PROBE_REQUEST_SCHEMA_VERSION,
        request_id: 'req-s2-conf',
        root: '.',
        project_scope: 's2-conf',
        required_facts: ['s2.conf.key'],
        temporal_mode: 'CURRENT',
      }, store, { now: '2026-12-13T01:00:00.000Z' });

      const unscored = assessProbeEvidenceConfidence(response, store);
      assert.equal(unscored.length, 1);
      assert.equal(unscored[0]!.eligibility, 'governed');
      assert.equal(unscored[0]!.confidence, null);
      assert.equal(unscored[0]!.confidence_basis, 'unknown');
      assert.equal(unscored[0]!.review_status, 'pass');

      const lowScored = assessProbeEvidenceConfidence(response, store, {
        lowConfidenceThreshold: 0.7,
        scoreBasis: 'lexical+graph+vector',
        scoreByRecordRef: new Map([[revEvent.id, 0.42]]),
      });
      assert.equal(lowScored[0]!.confidence, 0.42);
      assert.equal(lowScored[0]!.confidence_basis, 'lexical+graph+vector');
      assert.equal(lowScored[0]!.review_status, 'needs_review');
      assert.equal(lowScored[0]!.reasons.includes('below_confidence_threshold'), true);
    } finally {
      store.close();
    }
  });
});
