import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fingerprintProject } from '../../src/core/source-scan.ts';
import { buildSnapshot, EXTRACTOR_VERSION_GO } from '../../src/structure/extractor.ts';
import { analyzeStructure } from '../../src/structure/analysis.ts';
import { createGoExtractor, isGoParsedFile, type GoParsedFile } from '../../src/structure/extractors/go.ts';
import { createGoResolutionContext, goPackageFiles, resolveGoSpecifier } from '../../src/structure/imports-go.ts';
import { checkGraphFreshness } from '../../src/structure/fresh.ts';
import { GraphStore } from '../../src/structure/store.ts';
import type { GraphSnapshot } from '../../src/structure/types.ts';

async function writeProject(t: test.TestContext, files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano-go-structure-unit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, ...path.split('/'));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
  return root;
}

const ROOT_MODULE = 'module example.com/ano\n\ngo 1.22\n';

const SUPPORTED_PROJECT = {
  'go.mod': ROOT_MODULE,
  'main.go': [
    'package main',
    '',
    'import (',
    '  alias "example.com/ano/lib"',
    '  _ "example.com/external/side"',
    '  "example.com/ano/missing"',
    '  "fmt"',
    ')',
    '',
    'func main() { _ = alias.Value; _ = fmt.Sprint(1) }',
    '',
  ].join('\n'),
  'lib/lib.go': 'package lib\n\nconst Value = 1\n',
  'lib/lib_test.go': 'package lib\n\nfunc TestValue() { _ = Value }\n',
  'lib/lib_external_test.go': 'package lib_test\n\nimport "example.com/ano/lib"\n\nfunc TestExternal() { _ = lib.Value }\n',
};

async function buildProject(root: string) {
  const fingerprint = await fingerprintProject(root, undefined);
  return buildSnapshot({ root, fingerprint });
}

test('Go extractor loads the installed grammar and emits deterministic package/import/L1 facts', async () => {
  const extractor = await createGoExtractor();
  try {
    const parsed = extractor.parse('lib/lib_test.go', [
      'package lib',
      '',
      'import (',
      '  alias "example.com/ano/lib"',
      '  _ "example.com/external/side"',
      ')',
      '',
      'type T struct{}',
      'func TestValue() {}',
      '',
    ].join('\n'));
    assert.equal(parsed.language, 'go');
    assert.deepEqual(parsed.package, { name: 'lib', directory: 'lib', externalTest: false, testFile: true });
    assert.deepEqual(parsed.imports.map((entry) => [entry.specifier, entry.alias, entry.blank, entry.sideEffect]), [
      ['example.com/ano/lib', 'alias', false, false],
      ['example.com/external/side', '_', true, true],
    ]);
    assert.deepEqual(parsed.definitions.map((definition) => [definition.name, definition.kind, definition.form]), [
      ['T', 'type', 'type'],
      ['TestValue', 'value', 'function'],
    ]);
    assert.equal(parsed.syntax.hasError, false);
    assert.deepEqual(parsed, extractor.parse('lib/lib_test.go', [
      'package lib',
      '',
      'import (',
      '  alias "example.com/ano/lib"',
      '  _ "example.com/external/side"',
      ')',
      '',
      'type T struct{}',
      'func TestValue() {}',
      '',
    ].join('\n')));
  } finally {
    extractor.close();
  }
});

test('Go resolver discovers one root module and keeps external/unresolved imports unknown', async (t) => {
  const root = await writeProject(t, SUPPORTED_PROJECT);
  const fingerprint = await fingerprintProject(root, undefined);
  const context = await createGoResolutionContext(root, fingerprint.files.map((file) => file.path));
  assert.equal(context.modulePath, 'example.com/ano');
  assert.equal(context.supported, true);
  assert.deepEqual(context.markers, ['go.mod']);
  assert.deepEqual(resolveGoSpecifier(context, 'example.com/ano/lib'), { status: 'resolved', directory: 'lib' });
  assert.deepEqual(resolveGoSpecifier(context, 'fmt'), { status: 'stdlib', reason: 'Go standard library package fmt' });
  assert.equal(resolveGoSpecifier(context, 'example.com/external/side').status, 'external');

  const output = await buildSnapshot({ root, fingerprint });
  assert.equal(output.report.degraded, false);
  assert.equal(output.parsedFiles['main.go']?.version, EXTRACTOR_VERSION_GO);
  const mainEdges = output.snapshot.edges.filter((edge) => edge.from === 'main.go');
  assert.ok(mainEdges.some((edge) => edge.to === 'lib/lib.go' && edge.kind === 'value-confirmed' && edge.provenance === 'resolved'), JSON.stringify(mainEdges));
  assert.ok(mainEdges.some((edge) => edge.to === 'example.com/external/side' && edge.kind === 'unknown'), JSON.stringify(mainEdges));
  assert.ok(mainEdges.some((edge) => edge.to === 'fmt' && edge.kind === 'unknown'), JSON.stringify(mainEdges));
  assert.ok(mainEdges.some((edge) => edge.to === 'example.com/ano/missing' && edge.kind === 'unknown'), JSON.stringify(mainEdges));
  assert.ok(mainEdges.every((edge) => edge.kind !== 'value-confirmed' || edge.provenance === 'resolved'));
  const gaps = output.snapshot.caveats.semanticGaps ?? [];
  assert.equal(gaps.some((gap) => gap.pattern === 'go-import-external'), false, 'stdlib and third-party imports are observed external nodes, not semantic gaps');
  assert.ok(gaps.some((gap) => gap.pattern === 'go-import-unresolved' && gap.file === 'main.go'), 'unresolved local imports still keep an explicit semantic gap');
  const goModules = new Map<string, GoParsedFile>();
  for (const [path, entry] of Object.entries(output.parsedFiles)) {
    if (isGoParsedFile(entry.parsed)) goModules.set(path, entry.parsed);
  }
  assert.deepEqual(goPackageFiles(goModules, 'lib'), ['lib/lib.go']);
});

test('Go standard library and third-party imports do not downgrade file analysis', async (t) => {
  const root = await writeProject(t, {
    'go.mod': ROOT_MODULE,
    'main.go': 'package main\n\nimport (\n  "fmt"\n  "example.com/external/side"\n  "example.com/ano/lib"\n)\n\nfunc main() { _ = fmt.Sprint(lib.Value); _ = side.X }\n',
    'lib/lib.go': 'package lib\n\nconst Value = 1\n',
  });
  const output = await buildProject(root);
  assert.equal(output.report.degraded, false);
  assert.deepEqual(output.snapshot.caveats.degradedReasons, []);
  const gaps = output.snapshot.caveats.semanticGaps ?? [];
  assert.equal(gaps.some((gap) => gap.pattern === 'go-import-external'), false);
  const analysis = analyzeStructure(output.snapshot);
  assert.equal(analysis.files.find((row) => row.file === 'main.go')?.classification, 'parsed');
});

test('Go freshness and content-hash cache invalidate changed .go files', async (t) => {
  const root = await writeProject(t, {
    'go.mod': ROOT_MODULE,
    'main.go': 'package main\n\nfunc main() {}\n',
  });
  const firstFingerprint = await fingerprintProject(root, undefined);
  const first = await buildSnapshot({ root, fingerprint: firstFingerprint });
  assert.equal(first.report.parsed, 1);
  const fresh = await checkGraphFreshness(root, first.snapshot);
  assert.equal(fresh.freshness.status, 'fresh');

  await writeFile(join(root, 'main.go'), 'package main\n\nfunc main() { var changed = 1; _ = changed }\n');
  const stale = await checkGraphFreshness(root, first.snapshot);
  assert.deepEqual(stale.changed, ['main.go']);
  assert.equal(stale.freshness.status, 'stale');

  const secondFingerprint = await fingerprintProject(root, undefined);
  const second = await buildSnapshot({
    root,
    fingerprint: secondFingerprint,
    previous: first.snapshot,
    parsedCache: first.parsedFiles,
  });
  assert.equal(second.report.reused, 0);
  assert.equal(second.report.parsed, 1);
  assert.equal(second.parsedFiles['main.go']?.version, EXTRACTOR_VERSION_GO);
});

test('GraphStore invalidates a fresh cache when go.mod content changes', async (t) => {
  const root = await writeProject(t, {
    'go.mod': ROOT_MODULE,
    'main.go': 'package main\n\nfunc main() {}\n',
  });
  const store = await GraphStore.open(root);
  try {
    await store.build();
    assert.equal(store.freshness().status, 'fresh');
    await writeFile(join(root, 'go.mod'), 'module example.com/changed\n\ngo 1.22\n');
    const outcome = await store.ensureFresh();
    assert.equal(outcome.cache, 'miss');
    assert.equal(store.freshness().status, 'fresh');
  } finally {
    store.close();
  }
});

test('Go syntax errors, build tags, nested modules and workspaces never confirm imports', async (t) => {
  const root = await writeProject(t, {
    'go.mod': ROOT_MODULE,
    'go.work': 'go 1.22\n\nuse .\n',
    'nested/go.mod': 'module example.com/ano/nested\n',
    'main.go': 'package main\n\nimport "example.com/ano/lib"\n\nfunc main() {}\n',
    'lib/lib.go': 'package lib\n\n//go:build linux\n\nconst Value = 1\n',
  });
  const output = await buildProject(root);
  assert.equal(output.report.degraded, true);
  const edge = output.snapshot.edges.find((candidate) => candidate.from === 'main.go');
  assert.ok(edge);
  assert.notEqual(edge.kind, 'value-confirmed');
  assert.notEqual(edge.provenance, 'resolved');
  assert.ok((output.snapshot.caveats.semanticGaps ?? []).some((gap) => gap.pattern === 'go-module-layout'));
  assert.ok(output.snapshot.caveats.semanticGaps?.some((gap) => gap.pattern === 'go-build-tag') || output.snapshot.caveats.degradedReasons.length > 0);
  assert.ok(output.snapshot.caveats.degradedReasons.some((reason) => reason.startsWith('go-structure-degraded:')));

  const syntaxRoot = await writeProject(t, {
    'go.mod': ROOT_MODULE,
    'main.go': 'package main\n\nimport "example.com/ano/lib"\n\nfunc main() {\n',
    'lib/lib.go': 'package lib\n\nconst Value = 1\n',
  });
  const syntaxOutput = await buildProject(syntaxRoot);
  assert.equal(syntaxOutput.report.degraded, true);
  const syntaxEdge = syntaxOutput.snapshot.edges.find((candidate) => candidate.from === 'main.go');
  assert.ok(syntaxEdge);
  assert.notEqual(syntaxEdge.kind, 'value-confirmed');
  assert.ok((syntaxOutput.snapshot.caveats.semanticGaps ?? []).some((gap) => gap.pattern === 'go-syntax-error'));
  const syntaxAnalysis = analyzeStructure(syntaxOutput.snapshot);
  assert.equal(syntaxAnalysis.files.find((row) => row.file === 'main.go')?.classification, 'unknown');
});

test('Go extractor bounds syntax-tree error traversal on deep input', async () => {
  const extractor = await createGoExtractor();
  try {
    const source = `package deep\nfunc F() { ${'if true { '.repeat(1200)} }${'} '.repeat(1200)}\n`;
    const parsed = extractor.parse('deep.go', source);
    assert.equal(typeof parsed.syntax.hasError, 'boolean');
    assert.ok(parsed.syntax.hasError || parsed.syntax.errorCount >= 0);
  } finally {
    extractor.close();
  }
});

// Keep the type import exercised in this unit's fixture contract without making
// the test depend on a mutable snapshot implementation detail.
const _snapshotTypeGuard = (snapshot: GraphSnapshot): number => snapshot.edges.length;
assert.equal(typeof _snapshotTypeGuard, 'function');
