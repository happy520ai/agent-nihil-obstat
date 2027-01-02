import assert from 'node:assert/strict';
import test from 'node:test';
import { exploreSymbol, searchSymbols } from '../../src/structure/explore.ts';
import { emptyCaveats, type GraphSnapshot } from '../../src/structure/types.ts';
import { boundResponse, RESPONSE_LIMIT_BYTES, sliceText } from '../../src/surface/response-bounds.ts';
import { toolCatalog } from '../../src/surface/tool-catalog.ts';
import { toolError, toolResultBytes, ToolResponses } from '../../src/surface/tool-response.ts';

test('boundResponse leaves in-budget values untouched and keeps exact identity fields when cutting', () => {
  const small = { ok: true, id: 'T-1', items: ['a', 'b'] };
  const measure = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');
  const unchanged = boundResponse(small, { limitBytes: 4_000, measure, notice: (cuts) => ({ cuts }) });
  assert.equal(unchanged, small);

  const longId = 'id-'.repeat(400);
  const oversized = {
    id: longId,
    text: 'a'.repeat(10_000),
    truncated: false,
  };
  const bounded = boundResponse(oversized, {
    limitBytes: 4_000,
    measure,
    notice: (cuts) => ({ sections: cuts.sections }),
  });
  assert.ok(measure(bounded) <= 4_000);
  assert.equal(bounded.id, longId, 'identity keys are never sliced');
  assert.equal(bounded.truncated, true, 'existing truncated=false flips to true on cut');
  assert.ok('response_truncated' in bounded);
});

test('boundResponse shrinks maps with >64 keys, falls back to dropLargest, and never splits surrogate pairs', () => {
  const measure = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');
  const bigMap: Record<string, unknown> = {};
  for (let index = 0; index < 120; index += 1) bigMap[`k${index}`] = 'v'.repeat(200);
  const mapResult = boundResponse({ map: bigMap }, { limitBytes: 3_000, measure, notice: (cuts) => ({ sections: cuts.sections }) });
  assert.ok(measure(mapResult) <= 3_000);
  const cut = (mapResult.response_truncated as { sections: Array<{ path: string; unit: string; total: number }> }).sections[0]!;
  assert.equal(cut.path, '/map');
  assert.equal(cut.unit, 'keys');
  assert.equal(cut.total, 120);

  // Pathological record with many tiny fields that exceed a tight limit forces dropLargest.
  const crowded: Record<string, unknown> = {};
  for (let index = 0; index < 40; index += 1) crowded[`f${index}`] = 'x'.repeat(200);
  const dropped = boundResponse(crowded, { limitBytes: 1_500, measure, notice: (cuts) => ({ sections: cuts.sections }) });
  assert.ok(measure(dropped) <= 1_500);
  assert.ok(Object.values(dropped).includes(null));

  // Surrogate pair preservation.
  const emoji = '😀'.repeat(20);
  const sliced = sliceText(emoji, 0, 5);
  assert.equal(sliced, '😀😀', 'must not leave a dangling high surrogate');
});

test('ToolResponses paginates maps, oversized single entries, evicts old responses, and bounds errors', () => {
  const store = new ToolResponses(4_000);
  const entries: Record<string, string> = {};
  for (let index = 0; index < 90; index += 1) entries[`key/${index}~x`] = 'value-'.repeat(20);
  const first = store.render('track', { entries, list: [{ big: 'm'.repeat(8_000) }] });
  assert.ok(Buffer.byteLength(JSON.stringify(first), 'utf8') <= 4_000);
  const body = JSON.parse(first.content[0]!.text) as { response_truncated: { response_id: string } };
  const id = body.response_truncated.response_id;

  // Map paging through all 90 keys.
  let offset: number | null = 0;
  let seen = 0;
  while (offset !== null) {
    const pageResult = store.page({ id, path: '/entries', offset });
    assert.ok(Buffer.byteLength(JSON.stringify(pageResult), 'utf8') <= 4_000);
    const page = JSON.parse(pageResult.content[0]!.text).source_response as { entries: Record<string, string>; next_offset: number | null };
    seen += Object.keys(page.entries).length;
    offset = page.next_offset;
  }
  assert.equal(seen, 90);

  // Oversized single item in a list is shown truncated with item_truncated pointers.
  const itemPage = JSON.parse(store.page({ id, path: '/list', offset: 0 }).content[0]!.text).source_response as {
    items: Array<{ big: string }>; item_truncated?: { sections: Array<{ path: string }> };
  };
  assert.equal(itemPage.items.length, 1);
  assert.equal(itemPage.item_truncated?.sections[0]?.path, '/list/0/big');

  // Errors on invalid path, past-the-end offset, and evicted/unknown id.
  assert.throws(() => store.page({ id, path: '/missing', offset: 0 }), /does not exist/);
  assert.throws(() => store.page({ id, path: '/list', offset: 99 }), /past the end/);
  for (let index = 0; index < 20; index += 1) {
    store.render('audit', { seq: index, blob: 'a'.repeat(5_000) });
  }
  assert.throws(() => store.page({ id, path: '/entries', offset: 0 }), /no longer held/);

  // Oversized error messages are capped cleanly.
  const err = toolError(new Error('e'.repeat(20_000)));
  assert.equal(err.isError, true);
  assert.ok(Buffer.byteLength(JSON.stringify(err), 'utf8') <= RESPONSE_LIMIT_BYTES);
  assert.ok(toolResultBytes({ ok: true }) < 100);
});

test('brief source_response schema rules and explore offset validation are strict', () => {
  const briefTool = toolCatalog.find((tool) => tool.name === 'brief')!;
  const exploreTool = toolCatalog.find((tool) => tool.name === 'explore')!;
  const sha = 'a'.repeat(64);
  assert.equal(briefTool.input.safeParse({ source_read: true, source_response: sha }).success, true);
  assert.equal(briefTool.input.safeParse({ source_read: true, source_response: sha, source_response_path: '/symbols', source_response_offset: 10 }).success, true);
  assert.equal(briefTool.input.safeParse({ source_response: sha }).success, false, 'requires source_read=true');
  assert.equal(briefTool.input.safeParse({ source_read: true, source_response_offset: 1 }).success, false, 'offset requires source_response');
  assert.equal(briefTool.input.safeParse({ source_read: true, source_response: sha, source_file: 'a.ts' }).success, false, 'cannot mix with source_file');
  assert.equal(briefTool.input.safeParse({ source_read: true, source_response: sha, source_all_events: true }).success, false, 'cannot mix with ledger options');
  assert.equal(briefTool.input.safeParse({ source_read: true, source_response: sha, source_response_path: 'no-leading-slash' }).success, false);
  assert.equal(exploreTool.input.safeParse({ query: 'Ledger', budget: 20, offset: 40 }).success, true);
  assert.equal(exploreTool.input.safeParse({ query: 'Ledger', offset: -1 }).success, false);
});

test('structure searchSymbols ranks exact matches first and exploreSymbol bounds huge caveats', async () => {
  const snapshot: GraphSnapshot = {
    revision: 'rev-1',
    sourceFingerprint: 'f'.repeat(64),
    files: { 'a.ts': { path: 'a.ts', hash: 'a'.repeat(64), dynamicLoads: 0 } },
    symbols: [
      { id: 's1', file: 'a.ts', name: 'WrittenLedgerCorpus', qualifiedName: 'WrittenLedgerCorpus', symbolKind: 'type', startLine: 1 },
      { id: 's2', file: 'a.ts', name: 'LedgerEvent', qualifiedName: 'LedgerEvent', symbolKind: 'type', startLine: 2 },
      { id: 's3', file: 'a.ts', name: 'Ledger', qualifiedName: 'Ledger', symbolKind: 'value', startLine: 3 },
    ],
    edges: [],
    caveats: {
      ...emptyCaveats(),
      semanticGaps: Array.from({ length: 1_000 }, (_, index) => ({
        file: `src/f-${index}.ts`, line: index + 1, pattern: 'unresolved-identifier', reason: 'test gap detail',
      })),
    },
  };
  const hits = searchSymbols(snapshot, 'Ledger');
  assert.deepEqual(hits.map((symbol) => symbol.name), ['Ledger', 'LedgerEvent', 'WrittenLedgerCorpus']);

  const res = await exploreSymbol(snapshot, { text: 'Ledger' }, { freshness: { status: 'fresh', stale: 0 }, maxOutputChars: 8_000 });
  assert.ok(JSON.stringify(res.meta.caveats).length <= 10_000);
  assert.ok(res.meta.notes.includes('caveats-details-truncated'));
});
