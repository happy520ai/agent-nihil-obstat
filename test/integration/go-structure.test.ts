import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fingerprintProject } from '../../src/core/source-scan.ts';
import { testCoverage } from '../../src/gate/blast.ts';
import { buildSnapshot } from '../../src/structure/extractor.ts';
import { analyzeStructure } from '../../src/structure/analysis.ts';
import { createGoResolutionContext } from '../../src/structure/imports-go.ts';

async function writeProject(t: test.TestContext, files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano-go-structure-integration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, ...path.split('/'));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
  return root;
}

const moduleFile = 'module example.com/ano\n\ngo 1.22\n';

test('Go L0/L1 reaches package tests through conservative same-package membership', async (t) => {
  const root = await writeProject(t, {
    'go.mod': moduleFile,
    'lib/lib.go': 'package lib\n\nfunc Value() int { return 1 }\n',
    'lib/lib_test.go': 'package lib\n\nfunc TestValue() { _ = Value() }\n',
    'app/main.go': 'package app\n\nimport "example.com/ano/lib"\n\nfunc Run() int { return lib.Value() }\n',
  });
  const fingerprint = await fingerprintProject(root, undefined);
  const output = await buildSnapshot({ root, fingerprint });
  const samePackage = output.snapshot.edges.find((edge) => edge.from === 'lib/lib_test.go' && edge.to === 'lib/lib.go');
  assert.deepEqual(
    samePackage && [samePackage.kind, samePackage.provenance, samePackage.importedNames],
    ['value-confirmed', 'resolved', ['<same-package>']],
  );
  const appEdge = output.snapshot.edges.find((edge) => edge.from === 'app/main.go' && edge.to === 'lib/lib.go');
  assert.deepEqual(appEdge && [appEdge.kind, appEdge.provenance], ['value-confirmed', 'resolved']);

  const covered = [...testCoverage(output.snapshot, ['lib/lib_test.go'])].sort();
  assert.deepEqual(covered, ['lib/lib.go', 'lib/lib_test.go']);
  const analysis = analyzeStructure(output.snapshot, { touched: ['lib/lib.go'] });
  assert.ok(analysis.files.some((row) => row.file === 'lib/lib.go' && row.directDependents >= 1));
});

test('Go package tests with a different package name do not receive same-package confirmation', async (t) => {
  const root = await writeProject(t, {
    'go.mod': moduleFile,
    'lib/lib.go': 'package lib\n\nfunc Value() int { return 1 }\n',
    'lib/lib_external_test.go': 'package lib_test\n\nimport "example.com/ano/lib"\n\nfunc TestValue() { _ = lib.Value() }\n',
  });
  const fingerprint = await fingerprintProject(root, undefined);
  const output = await buildSnapshot({ root, fingerprint });
  assert.equal(output.snapshot.edges.some((edge) => edge.from === 'lib/lib_external_test.go' && edge.importedNames.includes('<same-package>')), false);
  assert.equal(testCoverage(output.snapshot, ['lib/lib_external_test.go']).has('lib/lib.go'), false);
});

test('Go root module discovery uses the full fingerprint file list', async (t) => {
  const root = await writeProject(t, {
    'go.mod': moduleFile,
    'pkg/a.go': 'package pkg\n',
  });
  const fingerprint = await fingerprintProject(root, undefined);
  const context = await createGoResolutionContext(root, fingerprint.files.map((file) => file.path));
  assert.equal(context.supported, true);
  assert.equal(context.modulePath, 'example.com/ano');
  assert.deepEqual(context.markers, ['go.mod']);
});
