import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import test from 'node:test';
import type { CoveragePolicy } from '../../src/gate/blast.ts';
import type { Evidence } from '../../src/gate/types.ts';
import { verifyTask } from '../../src/gate/verify.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
import { GraphStore } from '../../src/structure/store.ts';

const T0: CoveragePolicy = { minimum: 'T0', unknown: 'strict' };
const T1: CoveragePolicy = { minimum: 'T1', unknown: 'strict' };
const GIT_AVAILABLE = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;

function locateGo(): string | undefined {
  const required = process.env.ANO_TEST_GO_REQUIRED === '1';
  const candidates: string[] = [];
  if (process.env.ANO_TEST_GO) candidates.push(process.env.ANO_TEST_GO);
  const lookup = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['go'], { encoding: 'utf8' });
  if (lookup.status === 0) candidates.push(...lookup.stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean));
  for (const candidate of new Set(candidates)) {
    if (!isAbsolute(candidate) || !existsSync(candidate)) continue;
    const version = spawnSync(candidate, ['version'], { encoding: 'utf8', timeout: 10_000 });
    if (version.status === 0 && /^go version go\d+\.\d+/u.test(version.stdout.trim())) return resolve(candidate);
  }
  if (required) throw new Error('ANO_TEST_GO_REQUIRED=1 but no absolute Go executable could be resolved and verified');
  return undefined;
}

const GO = locateGo();
const SKIP = GO === undefined || !GIT_AVAILABLE
  ? `real Go${GIT_AVAILABLE ? '' : ' and git'} unavailable on this host`
  : false;

const SCENARIOS = [
  { name: 'pass', source: 'package calc\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) { if Add(2, 3) != 5 { t.Fatal("wrong result") } }\n', ok: true, counts: { tests: 1, pass: 1, fail: 0, skipped: 0, build: 0 } },
  { name: 'fail', source: 'package calc\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) { if Add(2, 3) != 6 { t.Fatal("wrong result") } }\n', ok: false, counts: { tests: 1, pass: 0, fail: 1, skipped: 0, build: 0 } },
  { name: 'skip', source: 'package calc\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) { t.Skip("not ready") }\n', ok: false, counts: { tests: 1, pass: 0, fail: 0, skipped: 1, build: 0 } },
  { name: 'no-tests', source: 'package calc\n\nfunc helper() int { return Add(2, 3) }\n', ok: false, counts: { tests: 0, pass: 0, fail: 0, skipped: 0, build: 0 } },
  { name: 'build-fail', source: 'package calc\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) { unknownSymbol() }\n', ok: false, counts: { tests: 0, pass: 0, fail: 0, skipped: 0, build: 1 } },
] as const;

async function write(root: string, path: string, source: string): Promise<void> {
  const target = join(root, ...path.split('/'));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, source);
}

function git(root: string, args: readonly string[]): void {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

async function project(testSource: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano-verify-go-'));
  await write(root, '.gitignore', '.ano/\n');
  await write(root, 'package.json', '{"private":true,"type":"module"}\n');
  await write(root, 'go.mod', 'module example.com/ano-verify-go\n\ngo 1.23\n');
  await write(root, 'pkg/calc/calc.go', 'package calc\n\nfunc Add(left, right int) int { return left + right }\n');
  await write(root, 'pkg/calc/calc_test.go', testSource);
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 'ano@localhost'], ['config', 'user.name', 'ano'], ['add', '.'], ['commit', '-qm', 'base']]) git(root, args);
  return root;
}

interface RunResult {
  verdict: Awaited<ReturnType<typeof verifyTask>>;
  evidence: Evidence;
}

async function run(root: string, key: string, policy: CoveragePolicy): Promise<RunResult> {
  const ledger = await Ledger.open(root, { sessionId: `GO-${key}` });
  const graph = await GraphStore.open(root);
  try {
    await ledger.createTask('T-GO', ['pkg/calc/calc.go']);
    await ledger.updateTask('T-GO', { status: 'in_progress' });
    const verdict = await verifyTask(root, 'T-GO', {
      argv: [GO!, 'test', './pkg/calc'],
      testFiles: ['pkg/calc/calc_test.go'],
      idemKey: key,
    }, { ledger, graph }, policy);
    const [record] = ledger.listEvidence('T-GO');
    assert.ok(record, 'Go verification must record execution evidence');
    return { verdict, evidence: record.evidence as unknown as Evidence };
  } finally {
    ledger.close();
    graph.close();
  }
}

test('real go test evidence is fail-closed for pass, fail, skip and no-tests', { skip: SKIP }, async (t) => {
  for (const scenario of SCENARIOS) {
    const root = await project(scenario.source);
    t.after(async () => { await rm(root, { recursive: true, force: true }); });
    const { verdict, evidence } = await run(root, `go-${scenario.name}`, T0);
    assert.equal(evidence.ok, scenario.ok, scenario.name);
    assert.equal(evidence.exitCode, scenario.ok ? 0 : scenario.name === 'fail' || scenario.name === 'build-fail' ? 1 : 0, scenario.name);
    assert.deepEqual(evidence.counts, scenario.counts, scenario.name);
    assert.equal(verdict.status, scenario.ok ? 'done' : 'blocked', JSON.stringify(verdict.reasons));
    assert.equal(verdict.level, scenario.ok ? 'T0' : 'none');
    assert.equal(evidence.environment.go, resolve(GO!));
    assert.match(String(evidence.environment.goSha256), /^[a-f0-9]{64}$/u);
    assert.ok(evidence.argv.includes('-json'), 'ANO owns the machine-readable Go result channel');
    assert.ok(evidence.argv.includes('-count=1'), 'ANO disables Go test cache reuse');
  }
});

test('real Go test-to-package structure reaches changed Go source under T1', { skip: SKIP }, async (t) => {
  const root = await project(SCENARIOS[0].source);
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const { verdict, evidence } = await run(root, 'go-t1-coverage', T1);
  assert.equal(evidence.ok, true);
  assert.equal(verdict.status, 'done', JSON.stringify(verdict.reasons));
  assert.equal(verdict.level, 'T1');
  assert.ok(verdict.blastRadius.covered.includes('pkg/calc/calc.go'));
  assert.deepEqual(verdict.blastRadius.uncovered, []);
});
