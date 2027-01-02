import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkEdges, checkExceptionMonotonicity, collectEdges, edgesOf, extractKnownExceptions, isForbidden, readBaseExceptions } from '../../scripts/check-layers.ts';

test('the source tree respects the core, clients and cluster layers', async () => {
  const edges = await collectEdges(fileURLToPath(new URL('../../src/', import.meta.url)));
  assert.ok(edges.length > 500, 'the scanner must see the real tree, not an empty one');
  assert.deepEqual(checkEdges(edges), []);
});

test('AST scanner extracts every real import form and ignores comments and strings', () => {
  assert.deepEqual(edgesOf('gate/a.ts', [
    "import { x } from '../clients/static.ts';",
    "import type { T } from '../clients/types.ts';",
    "import '../clients/side-effect.ts';",
    "import {\n  multiLine,\n} from '../clients/multiline.ts';",
    "export * from '../cluster/reexport.ts';",
    "export { a as b } from '../cluster/named-reexport.ts';",
    "const y = await import('../cluster/dynamic.ts');",
    "const y2 = await import(/* webpackIgnore: true */ '../cluster/commented-dynamic.ts');",
    "type Inline = import('../clients/inline-type.ts').Foo;",
    "type InlineComment = import(/* type-only */ '../clients/commented-inline-type.ts').Bar;",
    "const w = new URL('../cluster/worker.ts', import.meta.url);",
    "const w2 = new URL(/* worker */ '../cluster/commented-worker.ts', import.meta.url);",
    "import local from './local.ts';",
    "import fs from 'node:fs';",
    "// import { fake } from '../clients/in-comment.ts';",
    "/* export * from '../cluster/in-block-comment.ts'; */",
    "const doc = \"import { s } from '../clients/in-string.ts';\";",
    "const tpl = `await import('../cluster/in-template.ts')`;",
  ].join('\n')).sort(), [
    'gate/a.ts -> clients/commented-inline-type.ts',
    'gate/a.ts -> clients/inline-type.ts',
    'gate/a.ts -> clients/multiline.ts',
    'gate/a.ts -> clients/side-effect.ts',
    'gate/a.ts -> clients/static.ts',
    'gate/a.ts -> clients/types.ts',
    'gate/a.ts -> cluster/commented-dynamic.ts',
    'gate/a.ts -> cluster/commented-worker.ts',
    'gate/a.ts -> cluster/dynamic.ts',
    'gate/a.ts -> cluster/named-reexport.ts',
    'gate/a.ts -> cluster/reexport.ts',
    'gate/a.ts -> cluster/worker.ts',
    'gate/a.ts -> gate/local.ts',
  ]);
});

test('optional parts may use the core but never each other, and exceptions can only shrink', () => {
  for (const edge of ['ledger/a.ts -> cluster/b.ts', 'gate/a.ts -> clients/b.ts', 'memory/a.ts -> surface/b.ts', 'clients/a.ts -> cluster/b.ts', 'cluster/a.ts -> clients/b.ts', 'cluster/a.ts -> index.ts']) {
    assert.equal(isForbidden(edge), true, edge);
  }
  for (const edge of ['cluster/a.ts -> ledger/b.ts', 'clients/a.ts -> connect/b.ts', 'surface/a.ts -> cluster/b.ts', 'experimental.ts -> clients/b.ts', 'cluster/a.ts -> cluster/simulation/b.ts']) {
    assert.equal(isForbidden(edge), false, edge);
  }
  assert.deepEqual(checkEdges(['gate/a.ts -> clients/b.ts'], ['gate/old.ts -> surface/c.ts']), [
    'forbidden import: gate/a.ts -> clients/b.ts',
    'stale exception, remove it: gate/old.ts -> surface/c.ts',
  ]);
  assert.deepEqual(checkExceptionMonotonicity(['a -> b'], ['a -> b', 'c -> d']), []);
  assert.deepEqual(checkExceptionMonotonicity(['a -> b', 'e -> f'], ['a -> b', 'c -> d']), [
    'new layer exception forbidden (must only shrink): e -> f',
  ]);
  assert.deepEqual(
    extractKnownExceptions("export const KNOWN_EXCEPTIONS: readonly string[] = ['a -> b', 'c -> d'];"),
    ['a -> b', 'c -> d'],
  );
  assert.throws(() => readBaseExceptions('refs/heads/does-not-exist-999999'), 'an invalid base ref must fail rather than skipping monotonicity');
});
