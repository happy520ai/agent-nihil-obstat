import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { resolveProjectScan } from '../../src/core/project-scan.ts';
import { GraphStore } from '../../src/structure/store.ts';

async function writeFixture(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano graph-brief '));
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, ...path.split('/'));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
  return root;
}

const FIXTURE = {
  '.git/HEAD': 'ref: refs/heads/main\n',
  '.pm/project.json': JSON.stringify({ name: 'graph-brief-fixture' }),
  'package.json': JSON.stringify({ name: 'graph-brief-fixture', private: true }),
  'src/keep.ts': 'export const keep = 1;\n',
  'src/extra.ts': 'export const extra = 2;\n',
  'src/consumer.ts': "import { keep } from './keep.js';\nexport const v = keep;\n",
};

test('briefSnapshot returns the same symbols, revision and caveats as snapshot', async () => {
  const root = await writeFixture(FIXTURE);
  const scan = await resolveProjectScan({ startRoot: root });
  const store = await GraphStore.open(root, { scan });
  try {
    await store.build();
    const full = store.snapshot();
    const brief = store.briefSnapshot();
    assert.equal(brief.revision, full.revision);
    assert.equal(brief.sourceFingerprint, full.sourceFingerprint);
    assert.equal(brief.fileCount, Object.keys(full.files).length);
    assert.deepEqual(brief.symbols, full.symbols);
    assert.deepEqual(brief.caveats, full.caveats);
  } finally { store.close(); }
});

test('briefSnapshot does not clone edges or calls', async () => {
  const root = await writeFixture(FIXTURE);
  const scan = await resolveProjectScan({ startRoot: root });
  const store = await GraphStore.open(root, { scan });
  try {
    await store.build();
    const brief = store.briefSnapshot();
    assert.equal(brief.symbols.length > 0, true);
    assert.equal(typeof brief.fileCount, 'number');
    assert.equal((brief as Record<string, unknown>).edges, undefined);
    assert.equal((brief as Record<string, unknown>).calls, undefined);
    assert.equal((brief as Record<string, unknown>).files, undefined);
  } finally { store.close(); }
});

test('ensureFresh cache hit does not re-read source content', async () => {
  const root = await writeFixture(FIXTURE);
  const scan = await resolveProjectScan({ startRoot: root });
  const first = await GraphStore.open(root, { scan });
  await first.build();
  const revision = first.revision;
  first.close();

  let reads = 0;
  const second = await GraphStore.open(root, {
    scan,
    readFile: async (path) => {
      reads += 1;
      return await import('node:fs/promises').then(({ readFile }) => readFile(path, 'utf8'));
    },
  });
  try {
    const outcome = await second.ensureFresh();
    assert.equal(outcome.cache, 'hit');
    assert.equal(outcome.status, 'ok');
    assert.equal(reads, 0, 'a cache hit must not traverse file contents');
    assert.equal(second.revision, revision);
    const brief = second.briefSnapshot();
    assert.equal(brief.revision, revision);
    assert.ok(brief.fileCount > 0);
  } finally { second.close(); }
});

test('briefSnapshot on an empty graph returns zero fileCount', async () => {
  const root = await writeFixture({
    '.git/HEAD': 'ref: refs/heads/main\n',
    '.pm/project.json': JSON.stringify({ name: 'empty-brief' }),
    'package.json': JSON.stringify({ name: 'empty-brief', private: true }),
  });
  const scan = await resolveProjectScan({ startRoot: root });
  const store = await GraphStore.open(root, { scan });
  try {
    await store.build();
    const brief = store.briefSnapshot();
    assert.equal(brief.fileCount, 0);
    assert.equal(brief.symbols.length, 0);
  } finally { store.close(); }
});

test('briefSnapshot symbols are independent copies (mutation safe)', async () => {
  const root = await writeFixture(FIXTURE);
  const scan = await resolveProjectScan({ startRoot: root });
  const store = await GraphStore.open(root, { scan });
  try {
    await store.build();
    const brief1 = store.briefSnapshot();
    const brief2 = store.briefSnapshot();
    assert.notEqual(brief1.symbols, brief2.symbols, 'symbols arrays must be independent');
    if (brief1.symbols.length > 0) {
      brief1.symbols[0]!.name = 'mutated';
      assert.notEqual(brief2.symbols[0]!.name, 'mutated', 'mutation must not leak across calls');
    }
  } finally { store.close(); }
});

test('briefFacts reports counts without materializing symbols; briefSymbolSource point lookups match snapshot symbols', async () => {
  const root = await writeFixture(FIXTURE);
  const scan = await resolveProjectScan({ startRoot: root });
  const store = await GraphStore.open(root, { scan });
  try {
    await store.build();
    const snapshot = store.snapshot();
    const facts = store.briefFacts();
    assert.equal(facts.revision, snapshot.revision);
    assert.equal(facts.sourceFingerprint, snapshot.sourceFingerprint);
    assert.equal(facts.fileCount, Object.keys(snapshot.files).length);
    assert.equal(facts.symbolCount, snapshot.symbols.length);
    assert.deepEqual(facts.caveats, snapshot.caveats);

    const byName = snapshot.symbols.find((symbol) => symbol.name === 'keep');
    assert.ok(byName, 'fixture should expose the keep symbol');
    const source = store.briefSymbolSource();
    assert.equal(source.symbolCount, snapshot.symbols.length);
    assert.deepEqual(source.findSymbolById(byName!.id), byName);
    assert.deepEqual(source.findSymbolByQualifiedName(byName!.qualifiedName, byName!.file), byName);
    assert.equal(source.findSymbolById('missing-symbol-id'), undefined);
    assert.equal(source.findSymbolByQualifiedName('missing-qualified', 'src/keep.ts'), undefined);
  } finally { store.close(); }
});
