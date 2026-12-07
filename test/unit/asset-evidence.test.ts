import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fingerprintTree } from '../../src/core/fingerprint.ts';
import { buildSnapshot } from '../../src/structure/extractor.ts';
import { testCoverage } from '../../src/gate/blast.ts';

const ASSET = 'docs/report.md';

async function writeFixture(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano asset evidence unit '));
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, ...path.split('/'));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
  return root;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function snapshotOf(root: string) {
  const fingerprint = await fingerprintTree(root, { exclude: () => false });
  const { snapshot } = await buildSnapshot({ root, fingerprint });
  return { snapshot, fingerprint };
}

const TEST_FILE = 'server/tests/asset.test.js';

function testSource(assetPath: string, hash: string): string {
  return [
    "'use strict';",
    "const { test } = require('node:test');",
    `test('asset digest is verified', () => {`,
    `  assertAssetSha256('${assetPath}', '${hash}');`,
    `});`,
  ].join('\n');
}

test('an asserted asset digest becomes a value-confirmed asset edge', async () => {
  const content = '# report\n';
  const hash = sha256(content);
  const root = await writeFixture({
    [ASSET]: content,
    [TEST_FILE]: testSource(ASSET, hash),
  });
  const { snapshot } = await snapshotOf(root);
  const edge = snapshot.edges.find((candidate) => candidate.from === TEST_FILE && candidate.to === ASSET);
  assert.ok(edge, 'the asserted asset must produce an edge');
  assert.equal(edge.kind, 'value-confirmed');
  assert.equal(edge.provenance, 'resolved');
  assert.equal(edge.label, 'asset_read');
  assert.equal(edge.assetSha256, hash);
});

test('an asset edge covers the asset only while the content hash still matches', async () => {
  const content = '# report\n';
  const hash = sha256(content);
  const root = await writeFixture({
    [ASSET]: content,
    [TEST_FILE]: testSource(ASSET, hash),
  });
  const { snapshot, fingerprint } = await snapshotOf(root);
  const hashes = new Map(fingerprint.files.map((file) => [file.path, file.hash]));
  const covered = testCoverage(snapshot, [TEST_FILE], hashes);
  assert.ok(covered.has(ASSET), 'an unchanged, asserted asset is covered');

  const changed = testCoverage(snapshot, [TEST_FILE], new Map([[ASSET, sha256('# other\n')]]));
  assert.equal(changed.has(ASSET), false, 'a rewritten asset is not covered');

  const missing = testCoverage(snapshot, [TEST_FILE], new Map());
  assert.equal(missing.has(ASSET), false, 'a missing asset is not covered');
});

test('an asset edge from a test that was not executed never covers the asset', async () => {
  const content = '# report\n';
  const hash = sha256(content);
  const root = await writeFixture({
    [ASSET]: content,
    [TEST_FILE]: testSource(ASSET, hash),
  });
  const { snapshot, fingerprint } = await snapshotOf(root);
  const hashes = new Map(fingerprint.files.map((file) => [file.path, file.hash]));
  const covered = testCoverage(snapshot, ['server/tests/other.test.js'], hashes);
  assert.equal(covered.has(ASSET), false, 'an unexecuted test proves nothing');
});

test('an assertion about a file outside the project creates no edge', async () => {
  const content = '# report\n';
  const hash = sha256(content);
  const root = await writeFixture({
    [TEST_FILE]: testSource('../outside/secret.md', hash),
  });
  const { snapshot } = await snapshotOf(root);
  const edge = snapshot.edges.find((candidate) => candidate.from === TEST_FILE && candidate.label === 'asset_read');
  assert.equal(edge, undefined, 'an out-of-project assertion must not create an edge');
});

test('an assertion about a missing file creates no edge', async () => {
  const hash = sha256('# nothing\n');
  const root = await writeFixture({
    [TEST_FILE]: testSource('docs/missing.md', hash),
  });
  const { snapshot } = await snapshotOf(root);
  const edge = snapshot.edges.find((candidate) => candidate.from === TEST_FILE && candidate.label === 'asset_read');
  assert.equal(edge, undefined, 'an assertion about a missing file must not create an edge');
});

test('a non-literal assertion path is never turned into an asset edge', async () => {
  const content = '# report\n';
  const hash = sha256(content);
  const root = await writeFixture({
    [ASSET]: content,
    [TEST_FILE]: [
      "'use strict';",
      "const { test } = require('node:test');",
      "test('dynamic path', () => {",
      "  const name = process.env.ASSET;",
      `  assertAssetSha256(name, '${hash}');`,
      '});',
    ].join('\n'),
  });
  const { snapshot } = await snapshotOf(root);
  const edge = snapshot.edges.find((candidate) => candidate.from === TEST_FILE && candidate.label === 'asset_read');
  assert.equal(edge, undefined, 'a computed assertion path must not create an edge');
});

test('a manifest assertion expands into one edge per listed asset', async () => {
  const first = '# one\n';
  const second = '# two\n';
  const firstHash = sha256(first);
  const secondHash = sha256(second);
  const root = await writeFixture({
    'docs/one.md': first,
    'docs/two.md': second,
    'docs/manifest.json': JSON.stringify({ assets: [{ path: 'docs/one.md', sha256: firstHash }, { path: 'docs/two.md', sha256: secondHash }] }),
    [TEST_FILE]: [
      "'use strict';",
      "const { test } = require('node:test');",
      "test('manifest', () => {",
      "  assertAssetSha256Manifest('docs/manifest.json');",
      '});',
    ].join('\n'),
  });
  const { snapshot } = await snapshotOf(root);
  const edges = snapshot.edges.filter((candidate) => candidate.from === TEST_FILE && candidate.label === 'asset_read');
  assert.equal(edges.length, 2, 'every listed asset must produce an edge');
  assert.deepEqual(
    edges.map((edge) => edge.to).sort(),
    ['docs/one.md', 'docs/two.md'],
  );
  assert.deepEqual(
    edges.map((edge) => edge.assetSha256).sort(),
    [firstHash, secondHash].sort(),
  );
});

test('a manifest that lists a missing file only covers the files that exist', async () => {
  const content = '# one\n';
  const hash = sha256(content);
  const root = await writeFixture({
    'docs/one.md': content,
    'docs/manifest.json': JSON.stringify({ assets: [{ path: 'docs/one.md', sha256: hash }, { path: 'docs/gone.md', sha256: hash }] }),
    [TEST_FILE]: [
      "'use strict';",
      "const { test } = require('node:test');",
      "test('manifest', () => {",
      "  assertAssetSha256Manifest('docs/manifest.json');",
      '});',
    ].join('\n'),
  });
  const { snapshot } = await snapshotOf(root);
  const edges = snapshot.edges.filter((candidate) => candidate.from === TEST_FILE && candidate.label === 'asset_read');
  assert.deepEqual(edges.map((edge) => edge.to), ['docs/one.md']);
});

test('a malformed manifest grants no coverage', async () => {
  const content = '# one\n';
  const hash = sha256(content);
  const root = await writeFixture({
    'docs/one.md': content,
    'docs/manifest.json': '{ not json',
    [TEST_FILE]: [
      "'use strict';",
      "const { test } = require('node:test');",
      "test('manifest', () => {",
      "  assertAssetSha256Manifest('docs/manifest.json');",
      '});',
    ].join('\n'),
  });
  const { snapshot } = await snapshotOf(root);
  const edges = snapshot.edges.filter((candidate) => candidate.from === TEST_FILE && candidate.label === 'asset_read');
  assert.equal(edges.length, 0, 'a malformed manifest must grant no coverage');
});
