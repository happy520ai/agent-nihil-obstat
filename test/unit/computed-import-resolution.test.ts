import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fingerprintTree } from '../../src/core/fingerprint.ts';
import { buildSnapshot } from '../../src/structure/extractor.ts';

async function writeFixture(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano computed import unit '));
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, ...path.split('/'));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
  return root;
}

async function edgesOf(root: string): Promise<Array<{ from: string; to: string; kind: string; provenance: string }>> {
  const fingerprint = await fingerprintTree(root, { exclude: () => false });
  const { snapshot } = await buildSnapshot({ root, fingerprint });
  return snapshot.edges.map((edge) => ({ from: edge.from, to: edge.to, kind: edge.kind, provenance: edge.provenance }));
}

test('a literal path.join require becomes a value-confirmed dependency', async () => {
  const root = await writeFixture({
    'server/services/thing.js': 'module.exports = 1;\n',
    'server/tests/thing.test.js': [
      "'use strict';",
      "const path = require('node:path');",
      "const ROOT = path.resolve(__dirname, '..');",
      "const thing = require(path.join(ROOT, 'services', 'thing.js'));",
    ].join('\n'),
  });
  const edges = await edgesOf(root);
  const edge = edges.find((candidate) => candidate.from === 'server/tests/thing.test.js' && candidate.to === 'server/services/thing.js');
  assert.ok(edge, 'the computed require must resolve to the real project file');
  assert.equal(edge.kind, 'value-confirmed');
  assert.equal(edge.provenance, 'resolved');
});

test('a computed require whose target does not exist stays unknown', async () => {
  const root = await writeFixture({
    'server/services/thing.js': 'module.exports = 1;\n',
    'server/tests/thing.test.js': [
      "'use strict';",
      "const path = require('node:path');",
      "const ROOT = path.resolve(__dirname, '..');",
      "const missing = require(path.join(ROOT, 'services', 'missing.js'));",
    ].join('\n'),
  });
  const edges = await edgesOf(root);
  assert.equal(edges.some((edge) => edge.to === 'server/services/missing.js'), false);
  assert.equal(edges.some((edge) => edge.from === 'server/tests/thing.test.js' && edge.kind === 'value-confirmed'), false);
});

test('a fully dynamic require is never promoted to a dependency', async () => {
  const root = await writeFixture({
    'server/services/thing.js': 'module.exports = 1;\n',
    'server/tests/thing.test.js': [
      "'use strict';",
      "const name = process.env.TARGET;",
      "const thing = require(name);",
    ].join('\n'),
  });
  const edges = await edgesOf(root);
  assert.equal(edges.some((edge) => edge.from === 'server/tests/thing.test.js' && edge.kind === 'value-confirmed'), false);
  assert.ok(edges.some((edge) => edge.from === 'server/tests/thing.test.js' && edge.kind === 'unknown'));
});

test('a computed require that escapes the project directory is refused', async () => {
  const root = await writeFixture({
    'server/tests/thing.test.js': [
      "'use strict';",
      "const path = require('node:path');",
      "const OUT = path.resolve(__dirname, '..', '..');",
      "const outside = require(path.join(OUT, 'etc', 'passwd'));",
    ].join('\n'),
  });
  const edges = await edgesOf(root);
  assert.equal(edges.some((edge) => edge.kind === 'value-confirmed'), false);
});
