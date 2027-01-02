import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { resolveProjectScan } from '../../src/core/project-scan.ts';
import { fingerprintSourceRoots } from '../../src/core/source-scan.ts';
import { canonicalJson } from '../../src/ledger/event.ts';
import { buildSnapshot } from '../../src/structure/extractor.ts';
import { createTsExtractor } from '../../src/structure/extractors/ts.ts';
import { onCleanup } from '../helpers/cleanup.ts';

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    const absolute = join(root, ...relativePath.split('/'));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content, 'utf8');
  }
}

test('single-pass TreeCursor TS extractor preserves exact scopes, calls, instances, IIFEs, CJS, blind spots, assets, and depth bounds', async () => {
  const extractor = await createTsExtractor();
  try {
    const complexSource = [
      'import path from "node:path";',
      'import fs from "node:fs";',
      'const ROOT = path.resolve(__dirname, "..");',
      'function helper(x: number) { return x + 1; }',
      'function makeBase() { return Object; }',
      'export class Service extends makeBase() {',
      '  handler = () => helper(1);',
      '  run() {',
      '    const worker = new WorkerClient();',
      '    const nsObj = new ns.SubClient();',
      '    worker.ping();',
      '    return nsObj.stop();',
      '  }',
      '}',
      'const arrowFn = () => helper(2);',
      'const { destructured = ignoredDefault() } = getInput();',
      'export async function loadDynamic(name: string) {',
      '  await import("./literal.js");',
      '  await import(path.join(ROOT, "plugins", "ext.js"));',
      '  const mod = require("./cjs-dep.js");',
      '  eval("1+1");',
      '  Function("return 1")();',
      '  new Function("return 2")();',
      '  Reflect.apply(helper, null, [3]);',
      '  fs.readdirSync("./dir");',
      '  readdir("./dir2");',
      '  mod[name]();',
      '  return arrowFn();',
      '}',
      '(function () {',
      '  const hidden = () => helper(4);',
      '  hidden();',
      '  module.exports.fromIife = hidden;',
      '})();',
      'new (function () {',
      '  helper(5);',
      '})();',
    ].join('\n');

    const parsed = extractor.parse('src/complex.ts', complexSource);
    // Class heritage call `makeBase()` stays outside `Service` class scope.
    const makeBaseCall = parsed.calls?.find((c) => c.callee === 'makeBase');
    assert.ok(makeBaseCall);
    assert.equal(makeBaseCall.callerClassName, undefined);

    // Public field arrow member & method member keep exact qualified names and scopes.
    assert.ok(parsed.members?.some((m) => m.qualifiedName === 'Service.handler'));
    assert.ok(parsed.members?.some((m) => m.qualifiedName === 'Service.run'));
    assert.ok(parsed.calls?.some((c) => c.callee === 'helper' && c.callerQualifiedName === 'Service.handler'));
    assert.ok(parsed.calls?.some((c) => c.callee === 'ping' && c.receiver === 'worker' && c.callerQualifiedName === 'Service.run'));
    assert.ok(parsed.calls?.some((c) => c.callee === 'helper' && c.callerQualifiedName === 'arrowFn'));

    // Destructuring default call in `name` is not emitted as an analyzed call site, while `getInput()` in `value` is.
    assert.equal(parsed.calls?.some((c) => c.callee === 'ignoredDefault'), false);
    assert.ok(parsed.calls?.some((c) => c.callee === 'getInput'));

    // Instances from `new WorkerClient()` and `new ns.SubClient()`.
    assert.ok(parsed.instances?.some((i) => i.name === 'worker' && i.className === 'WorkerClient'));
    assert.ok(parsed.instances?.some((i) => i.name === 'nsObj' && i.className === 'ns.SubClient'));

    // Dynamic imports & lazy `collectPathConstants` resolution.
    assert.equal(parsed.dynamicLoads, 3);
    assert.equal(parsed.unresolvedDynamicLoads, 1);
    assert.ok(parsed.imports.some((i) => i.dynamic && i.specifier === './literal.js'));
    assert.ok(parsed.imports.some((i) => i.dynamic && i.candidate === 'plugins/ext.js'));
    assert.ok(parsed.imports.some((i) => i.require && i.specifier === './cjs-dep.js'));

    // IIFEs (both call and new) + CJS export inside IIFE.
    assert.equal(parsed.scope?.iifeCount, 2);
    assert.ok(parsed.definitions.some((d) => d.qualifiedName === 'src/complex.ts#<iife>.hidden'));
    assert.ok(parsed.calls?.some((c) => c.callee === 'helper' && c.callerQualifiedName === 'src/complex.ts#<iife>.hidden'));
    assert.ok(parsed.calls?.some((c) => c.callee === 'helper' && c.callerQualifiedName === undefined && c.line === 36));
    assert.ok(parsed.commonjsExports?.some((item) => item.name === 'fromIife'));

    // All blind-spot patterns present.
    const patterns = new Set(parsed.blindSpots?.map((b) => b.pattern));
    for (const expected of ['dynamic-import', 'computed-require', 'require', 'eval', 'reflection', 'registry-scan', 'computed-member']) {
      assert.ok(patterns.has(expected as never), `missing blind spot pattern ${expected}: ${JSON.stringify(parsed.blindSpots)}`);
    }

    // Test asset reads & manifests are collected only inside test()/it() in test files.
    const sha = 'a'.repeat(64);
    const testSource = [
      'function unusedHelper() { assertAssetSha256("ignored.bin", "' + sha + '"); }',
      'test("covers asset", () => {',
      '  assertAssetSha256("assets/logo.png", "' + sha + '");',
      '  assertAssetSha256Manifest("assets/manifest.json");',
      '});',
      'suite.it("covers member test", () => {',
      '  assertFileDigest("assets/other.bin", "' + sha + '");',
      '});',
    ].join('\n');
    const parsedTest = extractor.parse('test/assets.test.ts', testSource);
    assert.deepEqual(parsedTest.assetReads?.map((r) => r.path), ['assets/logo.png', 'assets/other.bin']);
    assert.deepEqual(parsedTest.assetManifests?.map((m) => m.manifest), ['assets/manifest.json']);
    const parsedNonTest = extractor.parse('src/assets.ts', testSource);
    assert.deepEqual(parsedNonTest.assetReads, []);
    assert.deepEqual(parsedNonTest.assetManifests, []);

    // Adversarial nesting depth > 1000 degrades cleanly with explicit depth-limit gap.
    const deep = `const x = ${'('.repeat(1050)}1${')'.repeat(1050)};\n`;
    const parsedDeep = extractor.parse('src/deep.ts', deep);
    assert.ok(parsedDeep.scope?.semanticGaps.some((g) => g.pattern === 'depth-limit' && g.reason.includes('STRUCTURE_BUDGET_EXCEEDED')));
  } finally {
    extractor.close();
  }
});

test('buildSnapshot produces byte-identical canonical JSON across repeated builds', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'ano-cursor-equiv-'));
  onCleanup(t, () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await writeFiles(root, {
    'package.json': JSON.stringify({ name: 'equiv-fixture', private: true, type: 'module' }),
    'src/a.ts': 'export function add(a: number, b: number) { return a + b; }\nexport class Calc { run() { return add(1, 2); } }\n',
    'src/b.ts': 'import { Calc } from "./a.ts";\nexport const runAll = () => { const c = new Calc(); return c.run(); };\n',
  });
  const scan = await resolveProjectScan({ startRoot: root, allowMissingPmRoot: true, requireGit: false });
  const fp = await fingerprintSourceRoots(root, scan.sourceRoots, { scan });
  const first = await buildSnapshot({ root, fingerprint: fp });
  const second = await buildSnapshot({ root, fingerprint: fp });
  const hash1 = createHash('sha256').update(canonicalJson(first.snapshot)).digest('hex');
  const hash2 = createHash('sha256').update(canonicalJson(second.snapshot)).digest('hex');
  assert.equal(hash1, hash2);
  assert.equal(first.snapshot.revision, second.snapshot.revision);
  assert.ok(first.snapshot.symbols.some((s) => s.qualifiedName === 'Calc.run'));
  assert.ok((first.snapshot.calls?.length ?? 0) >= 2);
});
