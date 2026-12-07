import assert from 'node:assert/strict';
import { constants } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { canonicalJson, type LedgerEvent } from '../../src/ledger/event.ts';
import { prepareViewSync, viewDigest, type ViewReplayEntry } from '../../src/ledger/views.ts';

function entry(payload: Record<string, unknown> = {}, segment = 'segment-0001'): ViewReplayEntry {
  const event: LedgerEvent = {
    id: '01J00000000000000000000000',
    hlc: { physical: 1, logical: 0, actor: 'tester' },
    actor: 'tester',
    kind: 'segment.started',
    payload,
    prev_hash: '0'.repeat(64),
  };
  return { event, segment };
}

function legacyDigest(entries: readonly ViewReplayEntry[]): string {
  return createHash('sha256').update(canonicalJson(entries.map(({ event, segment }) => ({ event, segment })))).digest('hex');
}

test('viewDigest preserves legacy hashes for empty, singleton, and nested Unicode entries', () => {
  const first = entry({ z: null, a: [true, false, 0, -0, 1.5, '中文😀', '\ud800', '\udfff', '\n"\\'] });
  const second = entry({ nested: { z: ['é', 'e\u0301'], a: { two: 2, one: 1 } } }, '分段😀');
  const extra = { ...first, ignored: 'not part of a replay entry' };
  for (const entries of [[], [first], [first, second], [second, first], [extra, second]]) {
    assert.equal(viewDigest(entries), legacyDigest(entries));
  }
  assert.equal(viewDigest([]), createHash('sha256').update('[]').digest('hex'));
});

test('viewDigest preserves canonical key ordering and detects content, segment, and order changes', () => {
  const first = entry({ z: 2, a: 1 });
  const reordered = entry({ a: 1, z: 2 });
  const second = entry({ a: 3 });
  assert.equal(viewDigest([first]), viewDigest([reordered]));
  assert.notEqual(viewDigest([first]), viewDigest([second]));
  assert.notEqual(viewDigest([first]), viewDigest([{ ...first, segment: 'segment-0002' }]));
  assert.notEqual(viewDigest([first, second]), viewDigest([second, first]));
  assert.notEqual(viewDigest([first]), viewDigest([first, first]));
});

test('viewDigest does not materialize an array of all replay entries', () => {
  const entries = [entry({ text: 'one' }), entry({ text: 'two' })];
  const expected = legacyDigest(entries);
  Object.defineProperty(entries, 'map', {
    value: () => { throw new Error('replay digest must not map the entire ledger'); },
  });
  assert.equal(viewDigest(entries), expected);
});

test('prepareViewSync preserves legacy full and prefix digests with and without a reusable prefix', () => {
  const first = entry({ z: null, a: ['中文😀', '\ud800', '\n"\\'] });
  const second = entry({ nested: { z: [2, 1], a: true } }, '分段😀');
  for (const entries of [[], [first], [first, second], [second, first]]) {
    let head = createHash('sha256').update('ano-view-prefix-chain-v1').digest('hex');
    const prefixDigests = entries.map(({ event, segment }) => {
      head = createHash('sha256').update(head).update(canonicalJson({ event, segment })).digest('hex');
      return head;
    });
    const expected = { digest: legacyDigest(entries), prefixDigests };
    assert.deepEqual(prepareViewSync(entries), expected);
    for (let count = 0; count <= entries.length; count += 1) {
      assert.deepEqual(prepareViewSync(entries, {
        entries: entries.slice(0, count), prefixDigests: prefixDigests.slice(0, count),
      }), expected);
    }
  }
});

test('prepareViewSync canonicalizes each entry only once for both digests', () => {
  let reads = 0;
  const payload = { get text() { reads += 1; return '中文😀'; } };
  const entries = [entry(payload), entry(payload, 'segment-0002')];
  const expected = legacyDigest(entries);
  for (const previous of [undefined, { entries: entries.slice(0, 1), prefixDigests: prepareViewSync(entries.slice(0, 1)).prefixDigests }]) {
    reads = 0;
    assert.equal(prepareViewSync(entries, previous).digest, expected);
    assert.equal(reads, entries.length, 'full and prefix digests must share each canonical entry');
  }
});

test('viewDigest hashes a ledger larger than the string limit within a bounded heap', { timeout: 90_000 }, () => {
  const source = new URL('../../src/ledger/views.ts', import.meta.url).href;
  const events = new URL('../../src/ledger/event.ts', import.meta.url).href;
  const fixture = entry({ text: 'x'.repeat(64 * 1024) });
  const count = Math.floor(constants.MAX_STRING_LENGTH / (canonicalJson(fixture).length + 1)) + 1;
  const result = spawnSync(process.execPath, ['--max-old-space-size=96', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { constants } from 'node:buffer';
    import { createHash } from 'node:crypto';
    import { viewDigest } from ${JSON.stringify(source)};
    import { canonicalJson } from ${JSON.stringify(events)};
    const entry = ${JSON.stringify(entry())};
    entry.event.payload = { text: 'x'.repeat(64 * 1024) };
    const chunk = canonicalJson(entry);
    const count = ${count};
    assert.ok(2 + count * chunk.length + count - 1 > constants.MAX_STRING_LENGTH);
    const expected = createHash('sha256').update('[');
    for (let index = 0; index < count; index += 1) {
      if (index > 0) expected.update(',');
      expected.update(chunk);
    }
    expected.update(']');
    assert.equal(viewDigest(Array(count).fill(entry)), expected.digest('hex'));
    process.stdout.write('large-ledger-ok');
  `], { encoding: 'utf8', timeout: 85_000, maxBuffer: 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'large-ledger-ok');
});
