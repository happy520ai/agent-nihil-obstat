import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { measureLexicalRecallBaseline, measureScaleBaseline } from '../../scripts/bench/memory-brain-baseline.ts';

describe('S0-02 memory brain baseline runner', () => {
  it('measures isolated synthetic scale baseline without workspace pollution', async () => {
    const metrics = await measureScaleBaseline('smoke', 60, { probeIterations: 5, seed: 7 });
    assert.equal(metrics.scale, 'smoke');
    assert.equal(metrics.eventCount, 60);
    assert.equal(metrics.segmentFiles, 4);
    assert.ok(metrics.ledgerBytes > 0);
    assert.ok(metrics.replayMs >= 0);
    assert.ok(metrics.storeBuildMs >= 0);
    assert.ok(metrics.briefColdMs >= 0);
    assert.equal(metrics.probeLatencyMs.iterations, 5);
  });

  it('evaluates bilingual lexical Recall@5 baseline and exposes category metrics', () => {
    const recall = measureLexicalRecallBaseline();
    assert.equal(recall.totalCases, 6);
    assert.ok(recall.recallAt5 >= 0 && recall.recallAt5 <= 1);
    assert.equal(recall.byCategory.exact_lexical.cases, 1);
    assert.equal(recall.byCategory.synonym_paraphrase.cases, 1);
    assert.equal(recall.byCategory.cross_language.cases, 2);
  });
});
