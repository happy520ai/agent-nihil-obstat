import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type EvidenceJudgeProvider,
  DEFAULT_MAX_ROUNDS,
  DEFAULT_RRF_K,
  MAX_ROUNDS_CAP,
  type EvidenceRetrievalCandidate,
  type EvidenceRetrievalLane,
  type EvidenceRetrievalRequest,
  type EvidenceRetriever,
  EvidenceRetrievalError,
  EvidenceRetrievalOrchestrator,
  rankByRrf,
  reciprocalRankFusionScore,
} from '../../src/memory/evidence-retrieval.ts';

// ---------------------------------------------------------------------------
// Synthetic ports (no network, no model, no store)
// ---------------------------------------------------------------------------

interface CallRecord {
  readonly query: string;
  readonly expansionTerms: readonly string[];
  readonly structureKeys: readonly string[];
  readonly excludeIds: readonly string[];
}

class FakeRetriever implements EvidenceRetriever {
  readonly kind: EvidenceRetrievalLane;
  private batches: unknown[][];
  readonly calls: CallRecord[] = [];
  fail = false;

  constructor(kind: EvidenceRetrievalLane, batches: readonly (readonly unknown[])[]) {
    this.kind = kind;
    this.batches = batches.map((batch) => [...batch]);
  }

  async retrieve(request: EvidenceRetrievalRequest): Promise<readonly EvidenceRetrievalCandidate[]> {
    this.calls.push({
      query: request.query,
      expansionTerms: request.expansionTerms ?? [],
      structureKeys: request.structureKeys ?? [],
      excludeIds: request.excludeIds ?? [],
    });
    const batch = this.batches.shift() ?? [];
    if (this.fail) throw new Error('boom');
    // Payloads are deliberately untyped here: the orchestrator guards shapes.
    return batch as readonly EvidenceRetrievalCandidate[];
  }
}

class ScriptedJudge {
  readonly verdicts: ('accepted' | 'abstain' | 'rejected')[] = [];
  readonly requests: { readonly id: string }[] = [];

  constructor(verdicts: ('accepted' | 'abstain' | 'rejected')[]) {
    this.verdicts = verdicts;
  }

  async judge(request: { readonly candidate: { readonly id: string } }): Promise<'accepted' | 'abstain' | 'rejected'> {
    this.requests.push({ id: request.candidate.id });
    return this.verdicts.shift() ?? 'abstain';
  }
}

class TermExtractor {
  /** Deliberately `unknown[]`: the fake accepts payloads the real extractor would never emit. */
  readonly termsByCandidate = new Map<string, readonly unknown[]>();
  readonly calls: { readonly id: string }[] = [];

  extract(input: { readonly candidate: { readonly id: string; readonly text: string } }): readonly string[] {
    this.calls.push({ id: input.candidate.id });
    // The orchestrator normalizes and bounds whatever it is handed.
    return (this.termsByCandidate.get(input.candidate.id) ?? []) as readonly string[];
  }
}

class KeyExtractor {
  readonly keysByCandidate = new Map<string, readonly string[]>();
  extract(input: { readonly candidate: { readonly id: string } }): readonly string[] {
    return this.keysByCandidate.get(input.candidate.id) ?? [];
  }
}

const candidate = (id: string, text: string, parent?: string | null): unknown => ({
  id,
  text,
  ...(parent === undefined ? {} : { parent }),
});

// ---------------------------------------------------------------------------
// Rounds and expansion
// ---------------------------------------------------------------------------

test('default is a single round; the hard cap is two and both are enforced', () => {
  assert.equal(DEFAULT_MAX_ROUNDS, 1);
  assert.equal(MAX_ROUNDS_CAP, 2);
  assert.throws(() => new EvidenceRetrievalOrchestrator({ maxRounds: 0 }), EvidenceRetrievalError);
  assert.throws(() => new EvidenceRetrievalOrchestrator({ maxRounds: 3 }), EvidenceRetrievalError);
  assert.equal(new EvidenceRetrievalOrchestrator().options.maxRounds, 1);
  assert.equal(new EvidenceRetrievalOrchestrator({ maxRounds: 2 }).options.maxRounds, 2);
});

test('round 2 retrieves with accumulated expansion terms and excludes visited ids', async () => {
  const lexical = new FakeRetriever('lexical', [
    [candidate('seed-1', 'the parser stores tokens')],
    [],
  ]);
  const structure = new FakeRetriever('structure', [[candidate('sym-a', 'symbol sym-a uses the tokenizer')]]);
  const vector = new FakeRetriever('vector', [[candidate('vec-1', 'embeddings of the parser')]]);
  const terms = new TermExtractor();
  terms.termsByCandidate.set('seed-1', ['tokens']);
  const judge = new ScriptedJudge(['accepted', 'accepted', 'accepted']);

  const report = await new EvidenceRetrievalOrchestrator({ maxRounds: 2, topK: 8 })
    .produce({ query: 'parser tokens', retrievers: [lexical, structure, vector], judge, expansionTerms: terms });

  assert.equal(lexical.calls.length, 2);
  // Every retriever is called once per round.
  assert.equal(structure.calls.length, 2);
  assert.equal(vector.calls.length, 2);
  // Round 2 re-queries the same query, anchored by the extracted terms.
  assert.deepEqual(lexical.calls[1]?.expansionTerms, ['tokens']);
  assert.deepEqual(lexical.calls[0]?.expansionTerms, []);
  // Visited ids are excluded from the expansion request.
  for (const id of ['seed-1', 'sym-a', 'vec-1']) {
    assert.ok(lexical.calls[1]?.excludeIds.includes(id), `round 2 must exclude ${id}`);
  }
  // Round 2 found nothing new, so expansion stopped there.
  assert.equal(report.effectiveRounds, 2);
  assert.equal(report.expansion.termination, 'no_new_candidates');
  assert.deepEqual(report.expansion.terms, ['tokens']);
  assert.equal(report.counts.candidates, 3);
  assert.equal(report.hits.length, 3);
});

test('expansion stops with no_new_terms when round 2 finds candidates but the extractor yields nothing new', async () => {
  const lexical = new FakeRetriever('lexical', [
    [candidate('seed-1', 'the parser stores tokens')],
    [candidate('seed-2', 'the parser stores symbols')],
  ]);
  const structure = new FakeRetriever('structure', []);
  const vector = new FakeRetriever('vector', []);
  const terms = new TermExtractor();
  terms.termsByCandidate.set('seed-1', ['tokens']);
  // seed-2 contributes no terms: the term set does not grow.
  const judge = new ScriptedJudge(['accepted', 'accepted']);

  const report = await new EvidenceRetrievalOrchestrator({ maxRounds: 2, topK: 8 })
    .produce({ query: 'parser tokens', retrievers: [lexical, structure, vector], judge, expansionTerms: terms });

  assert.equal(report.expansion.termination, 'no_new_terms');
  assert.deepEqual(report.expansion.terms, ['tokens']);
  assert.equal(report.counts.candidates, 2);
});

test('expansion hits carry parent evidence and the expansion terms that produced them', async () => {
  const lexical = new FakeRetriever('lexical', [
    [candidate('seed-1', 'the parser stores tokens')],
    [candidate('expand-1', 'tokenizer splits text', 'seed-1')],
  ]);
  const structure = new FakeRetriever('structure', [[candidate('sym-a', 'symbol sym-a uses the tokenizer')]]);
  const vector = new FakeRetriever('vector', []);
  const terms = new TermExtractor();
  terms.termsByCandidate.set('seed-1', ['tokens']);
  terms.termsByCandidate.set('expand-1', ['tokenizer']);
  const judge = new ScriptedJudge(['accepted', 'accepted', 'accepted']);

  const report = await new EvidenceRetrievalOrchestrator({ maxRounds: 2, topK: 8 })
    .produce({ query: 'parser tokens', retrievers: [lexical, structure, vector], judge, expansionTerms: terms });

  const expanded = report.hits.find((hit) => hit.id === 'expand-1');
  assert.ok(expanded, 'expanded hit must survive the judge');
  assert.equal(expanded?.parentEvidenceId, 'seed-1');
  assert.deepEqual(expanded?.evidenceIds, ['seed-1']);
  assert.deepEqual(expanded?.expansionTerms, ['tokenizer']);
  assert.equal(expanded?.roundDiscovered, 2);
  // Seed hits carry no parent.
  const seed = report.hits.find((hit) => hit.id === 'seed-1');
  assert.equal(seed?.parentEvidenceId, undefined);
  assert.deepEqual(seed?.evidenceIds, []);
});

test('attribution falls back to max term overlap when the retriever omits the parent', async () => {
  const lexical = new FakeRetriever('lexical', [
    [candidate('seed-1', 'the parser stores tokens')],
    [candidate('expand-1', 'tokenizer splits text')],
  ]);
  const structure = new FakeRetriever('structure', []);
  const vector = new FakeRetriever('vector', []);
  const terms = new TermExtractor();
  terms.termsByCandidate.set('seed-1', ['tokens', 'parser']);
  terms.termsByCandidate.set('expand-1', ['tokenizer', 'tokens']);
  const judge = new ScriptedJudge(['accepted', 'accepted']);

  const report = await new EvidenceRetrievalOrchestrator({ maxRounds: 2, topK: 8 })
    .produce({ query: 'parser tokens', retrievers: [lexical, structure, vector], judge, expansionTerms: terms });

  const expanded = report.hits.find((hit) => hit.id === 'expand-1');
  assert.equal(expanded?.parentEvidenceId, 'seed-1');
});

test('rounds cap terminates expansion at two rounds', async () => {
  const lexical = new FakeRetriever('lexical', [
    [candidate('seed-1', 'the parser stores tokens')],
    [candidate('expand-1', 'tokenizer splits text')],
    // A third batch exists but can never be consumed: the cap is two rounds.
    [candidate('expand-2', 'tokenizer splits more text')],
  ]);
  const structure = new FakeRetriever('structure', []);
  const vector = new FakeRetriever('vector', []);
  const terms = new TermExtractor();
  terms.termsByCandidate.set('seed-1', ['tokens']);
  terms.termsByCandidate.set('expand-1', ['tokenizer']);
  const judge = new ScriptedJudge(['accepted', 'accepted']);

  const report = await new EvidenceRetrievalOrchestrator({ maxRounds: 2, topK: 8 })
    .produce({ query: 'parser tokens', retrievers: [lexical, structure, vector], judge, expansionTerms: terms });

  assert.equal(lexical.calls.length, 2);
  assert.equal(report.rounds, 2);
  assert.equal(report.expansion.termination, 'rounds_cap');
  // Only two rounds ran; the third batch was never requested.
  assert.equal(report.counts.candidates, 2);
});

// ---------------------------------------------------------------------------
// Dedup cycles
// ---------------------------------------------------------------------------

test('a candidate returned by every lane is collected once but ranks from all lanes', async () => {
  const shared = candidate('shared-1', 'shared candidate text');
  const lexical = new FakeRetriever('lexical', [[shared]]);
  const structure = new FakeRetriever('structure', [[shared, candidate('only-structure', 'structure-only text')]]);
  const vector = new FakeRetriever('vector', [[shared]]);
  const judge = new ScriptedJudge(['accepted', 'accepted']);

  const report = await new EvidenceRetrievalOrchestrator({ maxRounds: 1, topK: 8 })
    .produce({ query: 'shared', retrievers: [lexical, structure, vector], judge });

  assert.equal(report.counts.visited, 2);
  assert.equal(report.counts.duplicates, 2);
  assert.equal(report.counts.candidates, 2);
  const hit = report.hits.find((entry) => entry.id === 'shared-1');
  assert.ok(hit);
  assert.deepEqual(hit?.lanes, ['lexical', 'structure', 'vector']);
  // Ranks are 1-based per lane.
  assert.deepEqual(hit?.laneRanks, { lexical: 1, structure: 1, vector: 1 });
  // RRF over three lanes at rank 1: 3/(60+1).
  assert.equal(hit?.score, 3 / (DEFAULT_RRF_K + 1));
  // The single-lane candidate ranks below the three-lane one.
  const onlyStructure = report.hits.find((entry) => entry.id === 'only-structure');
  assert.ok(hit && onlyStructure && hit.rank < onlyStructure.rank);
});

test('dedup cycles stop: a retriever that always returns the same id cannot grow the collection', async () => {
  const loop = [[candidate('loop-1', 'loop')], [candidate('loop-1', 'loop')]];
  const lexical = new FakeRetriever('lexical', loop);
  const structure = new FakeRetriever('structure', loop);
  const vector = new FakeRetriever('vector', loop);
  // The extractor keeps yielding loop, so expansion keeps asking for round 2
  // even though every lane keeps returning the same already-visited id.
  const terms = new TermExtractor();
  terms.termsByCandidate.set('loop-1', ['loop']);
  const judge = new ScriptedJudge(['accepted']);

  const report = await new EvidenceRetrievalOrchestrator({ maxRounds: 2, topK: 8 })
    .produce({ query: 'loop', retrievers: [lexical, structure, vector], judge, expansionTerms: terms });

  assert.equal(report.counts.candidates, 1);
  assert.equal(report.counts.visited, 1);
  // 1 collect + 5 dedup hits across two rounds of three lanes.
  assert.equal(report.counts.duplicates, 5);
  assert.equal(report.hits.length, 1);
});

test('malformed retriever payloads are counted and never collected', async () => {
  const lexical = new FakeRetriever('lexical', [
    [{ id: 'good-1', text: 'good candidate' }, { id: '', text: 'bad id' }, { id: 'bad-1', text: 'x'.repeat(100_001) }, 'not-an-object'],
  ]);
  const structure = new FakeRetriever('structure', []);
  const vector = new FakeRetriever('vector', []);
  const judge = new ScriptedJudge(['accepted']);

  const report = await new EvidenceRetrievalOrchestrator({ maxRounds: 1, topK: 8 })
    .produce({ query: 'good', retrievers: [lexical, structure, vector], judge });

  assert.equal(report.counts.candidates, 1);
  assert.equal(report.counts.malformed, 3);
  assert.equal(report.hits.length, 1);
});

// ---------------------------------------------------------------------------
// Budget exhaustion
// ---------------------------------------------------------------------------

test('candidate budget stops expansion and is reported, not silent', async () => {
  const lexical = new FakeRetriever('lexical', [
    [candidate('c-1', 'one'), candidate('c-2', 'two')],
    [candidate('c-3', 'three'), candidate('c-4', 'four')],
  ]);
  const structure = new FakeRetriever('structure', []);
  const vector = new FakeRetriever('vector', []);
  const terms = new TermExtractor();
  terms.termsByCandidate.set('c-1', ['one']);
  terms.termsByCandidate.set('c-2', ['two']);
  const judge = new ScriptedJudge(['accepted', 'accepted']);

  const report = await new EvidenceRetrievalOrchestrator({ maxRounds: 2, candidateBudget: 2, topK: 8 })
    .produce({ query: 'one two', retrievers: [lexical, structure, vector], judge, expansionTerms: terms });

  assert.equal(report.counts.candidates, 2);
  assert.deepEqual(report.budgetExhausted, { candidates: true, token: false, time: false });
  assert.equal(report.expansion.termination, 'candidate_budget');
  assert.equal(report.hits.length, 2);
});

test('token budget stops collection and is reported', async () => {
  const lexical = new FakeRetriever('lexical', [[candidate('big-1', 'x'.repeat(2_000)), candidate('small-1', 'small')]]);
  const structure = new FakeRetriever('structure', []);
  const vector = new FakeRetriever('vector', []);
  const judge = new ScriptedJudge(['accepted']);

  const report = await new EvidenceRetrievalOrchestrator({ maxRounds: 1, tokenBudget: 8, topK: 8 })
    .produce({ query: 'big', retrievers: [lexical, structure, vector], judge });

  assert.deepEqual(report.budgetExhausted, { candidates: false, token: true, time: false });
  assert.equal(report.expansion.termination, 'token_budget');
  assert.equal(report.counts.candidates, 0);
});

test('topK bounds the final hits and the judge batch bounds judging', async () => {
  const lexical = new FakeRetriever('lexical', [
    [candidate('a-1', 'a'), candidate('a-2', 'b'), candidate('a-3', 'c')],
  ]);
  const structure = new FakeRetriever('structure', []);
  const vector = new FakeRetriever('vector', []);
  const judge = new ScriptedJudge(['accepted', 'accepted', 'accepted']);

  const report = await new EvidenceRetrievalOrchestrator({ maxRounds: 1, topK: 2, judgeBatch: 2 })
    .produce({ query: 'abc', retrievers: [lexical, structure, vector], judge });

  assert.equal(report.hits.length, 2);
  assert.equal(report.counts.judgeCalls, 2);
  assert.equal(report.counts.candidates, 3);
});

// ---------------------------------------------------------------------------
// Judge abstain / reject / failure
// ---------------------------------------------------------------------------

test('a judge abstain excludes the candidate and is reported', async () => {
  const lexical = new FakeRetriever('lexical', [[candidate('keep-1', 'keep'), candidate('abstain-1', 'abstain')]]);
  const structure = new FakeRetriever('structure', []);
  const vector = new FakeRetriever('vector', []);
  const judge = new ScriptedJudge(['accepted', 'abstain']);

  const report = await new EvidenceRetrievalOrchestrator({ maxRounds: 1, topK: 8 })
    .produce({ query: 'keep abstain', retrievers: [lexical, structure, vector], judge });

  assert.equal(report.hits.length, 1);
  assert.equal(report.hits[0]?.id, 'keep-1');
  assert.equal(report.abstain.count, 1);
  assert.deepEqual(report.abstain.ids, ['abstain-1']);
  assert.equal(report.counts.judgeAbstain, 1);
});

test('a judge rejection excludes the candidate without abstaining', async () => {
  const lexical = new FakeRetriever('lexical', [[candidate('rej-1', 'rejected'), candidate('ok-1', 'ok')]]);
  const structure = new FakeRetriever('structure', []);
  const vector = new FakeRetriever('vector', []);
  const judge = new ScriptedJudge(['rejected', 'accepted']);

  const report = await new EvidenceRetrievalOrchestrator({ maxRounds: 1, topK: 8 })
    .produce({ query: 'rej ok', retrievers: [lexical, structure, vector], judge });

  assert.deepEqual(report.hits.map((hit) => hit.id), ['ok-1']);
  assert.equal(report.abstain.count, 0);
  assert.equal(report.counts.judgeReject, 1);
});

test('a judge failure degrades the run instead of voting', async () => {
  const lexical = new FakeRetriever('lexical', [[candidate('ok-1', 'ok'), candidate('judged-1', 'judged')]]);
  const structure = new FakeRetriever('structure', []);
  const vector = new FakeRetriever('vector', []);
  const judge = {
    judge: async () => {
      throw new Error('judge exploded');
    },
  };

  const report = await new EvidenceRetrievalOrchestrator({ maxRounds: 1, topK: 8 })
    .produce({ query: 'ok judged', retrievers: [lexical, structure, vector], judge });

  assert.equal(report.status, 'degraded');
  assert.equal(report.degraded, true);
  assert.ok(report.degradedReasons.some((reason) => reason.includes('judge for judged-1')));
  // Both judge calls failed: failures are degradations, never votes.
  assert.equal(report.counts.judgeFailure, 2);
  assert.equal(report.hits.length, 0);
});

test('a retriever failure degrades the run and the surviving lanes still rank', async () => {
  const lexical = new FakeRetriever('lexical', [[candidate('a-1', 'a')]]);
  const structure = new FakeRetriever('structure', [[candidate('b-1', 'b')]]);
  const vector = new FakeRetriever('vector', []);
  vector.fail = true;
  const judge = new ScriptedJudge(['accepted', 'accepted']);

  const report = await new EvidenceRetrievalOrchestrator({ maxRounds: 1, topK: 8 })
    .produce({ query: 'ab', retrievers: [lexical, structure, vector], judge });

  assert.equal(report.status, 'degraded');
  assert.equal(report.counts.retrieverCalls, 3);
  assert.equal(report.counts.candidates, 2);
  assert.equal(report.hits.length, 2);
});

test('a slow retriever trips the time budget and degrades', async () => {
  const lexical = new FakeRetriever('lexical', [[candidate('a-1', 'a')]]);
  const structure = new FakeRetriever('structure', []);
  const vector: EvidenceRetriever = {
    kind: 'vector',
    retrieve: () => new Promise((resolve) => setTimeout(() => resolve([candidate('v-1', 'v') as EvidenceRetrievalCandidate]), 200)),
  };
  const judge = new ScriptedJudge(['accepted']);

  const report = await new EvidenceRetrievalOrchestrator({ maxRounds: 1, retrieveTimeoutMs: 20, topK: 8 })
    .produce({ query: 'a', retrievers: [lexical, structure, vector], judge });

  assert.equal(report.status, 'degraded');
  assert.ok(report.degradedReasons.some((reason) => reason.includes('RETRIEVER_TIMEOUT')));
  assert.equal(report.counts.candidates, 1);
});

// ---------------------------------------------------------------------------
// Deterministic ordering
// ---------------------------------------------------------------------------

test('RRF fusion matches the documented formula', () => {
  assert.equal(reciprocalRankFusionScore({ lexical: 1, vector: 2 }), 1 / (DEFAULT_RRF_K + 1) + 1 / (DEFAULT_RRF_K + 2));
  assert.equal(reciprocalRankFusionScore({}), 0);
  assert.equal(reciprocalRankFusionScore({ lexical: 0 }), 0);
});

test('ranking is total: equal scores break ties by stable id serialization', () => {
  const ranked = rankByRrf([
    { id: 'b', score: 0.03 },
    { id: 'a', score: 0.03 },
    { id: 'c', score: 0.05 },
  ]);
  assert.deepEqual(ranked.map((entry) => entry.id), ['c', 'a', 'b']);
});

test('identical inputs produce byte-identical reports (no wall clock, no RNG)', async () => {
  const run = async () => {
    const lexical = new FakeRetriever('lexical', [[candidate('a-1', 'a'), candidate('b-1', 'b')]]);
    const structure = new FakeRetriever('structure', [[candidate('b-1', 'b'), candidate('c-1', 'c')]]);
    const vector = new FakeRetriever('vector', [[candidate('a-1', 'a'), candidate('c-1', 'c')]]);
    const judge = new ScriptedJudge(['accepted', 'accepted', 'accepted']);
    return new EvidenceRetrievalOrchestrator({ maxRounds: 1, topK: 8 })
      .produce({ query: 'abc', retrievers: [lexical, structure, vector], judge });
  };
  const first = await run();
  const second = await run();
  assert.deepEqual(second, first);
  assert.deepEqual(first.hits.map((hit) => hit.id), ['a-1', 'b-1', 'c-1']);
  assert.deepEqual(first.hits[0]?.laneRanks, { lexical: 1, vector: 1 });
});

test('structure keys flow into later rounds when a key extractor is injected', async () => {
  const lexical = new FakeRetriever('lexical', [[candidate('seed-1', 'the parser stores tokens')], [candidate('key-1', 'the parser stores tokens again')]]);
  const structure = new FakeRetriever('structure', []);
  const vector = new FakeRetriever('vector', []);
  const keys = new KeyExtractor();
  keys.keysByCandidate.set('seed-1', ['module:parser']);
  const judge = new ScriptedJudge(['accepted', 'accepted']);

  const report = await new EvidenceRetrievalOrchestrator({ maxRounds: 2, topK: 8 })
    .produce({ query: 'parser tokens', retrievers: [lexical, structure, vector], judge, structureKeys: keys });

  assert.deepEqual(lexical.calls[1]?.structureKeys, ['module:parser']);
  assert.deepEqual(report.expansion.structureKeys, ['module:parser']);
  assert.equal(report.counts.candidates, 2);
});

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

test('malformed orchestration input throws instead of silently degrading', async () => {
  const judge = new ScriptedJudge([]);
  const orchestrator = new EvidenceRetrievalOrchestrator();
  await assert.rejects(() => orchestrator.produce({ query: '', retrievers: [new FakeRetriever('lexical', [])], judge }), EvidenceRetrievalError);
  await assert.rejects(() => orchestrator.produce({ query: 'q', retrievers: [], judge }), EvidenceRetrievalError);
  await assert.rejects(() => orchestrator.produce({ query: 'q', retrievers: [new FakeRetriever('lexical', []), { kind: 'lexical', retrieve: async () => [] }], judge }), EvidenceRetrievalError);
  await assert.rejects(() => orchestrator.produce({ query: 'q', retrievers: [{ kind: 'fts' as EvidenceRetrievalLane, retrieve: async () => [] } as EvidenceRetriever], judge }), EvidenceRetrievalError);
  await assert.rejects(() => orchestrator.produce({ query: 'q', retrievers: [new FakeRetriever('lexical', [])], judge: {} as EvidenceJudgeProvider }), EvidenceRetrievalError);
});

test('expansion terms and structure keys are normalized and bounded', async () => {
  const lexical = new FakeRetriever('lexical', [[candidate('seed-1', 'the parser stores tokens')], [candidate('expand-1', 'tokenizer splits text')]]);
  const structure = new FakeRetriever('structure', []);
  const vector = new FakeRetriever('vector', []);
  const terms = new TermExtractor();
  terms.termsByCandidate.set('seed-1', ['  Tokens ', 'tokens', 'x'.repeat(65), '', 42]);
  terms.termsByCandidate.set('expand-1', ['tokenizer']);
  const judge = new ScriptedJudge(['accepted', 'accepted']);

  const report = await new EvidenceRetrievalOrchestrator({ maxRounds: 2, topK: 8 })
    .produce({ query: 'parser tokens', retrievers: [lexical, structure, vector], judge, expansionTerms: terms });

  assert.deepEqual(report.expansion.terms, ['tokens', 'tokenizer']);
  // Round 2's request is issued before round 2 extraction runs, so it carries
  // only round 1's terms; the final report accumulates everything.
  assert.deepEqual(lexical.calls[1]?.expansionTerms, ['tokens']);
});
