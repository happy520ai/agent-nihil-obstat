import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { recordedEvidenceSchema } from '../../src/gate/recorded-evidence.ts';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import test from 'node:test';
import type { CoveragePolicy } from '../../src/gate/blast.ts';
import type { Evidence } from '../../src/gate/types.ts';
import { verifyTask } from '../../src/gate/verify.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
import { resolveProjectSourceScan } from '../../src/core/source-scan.ts';
import { nativeGoTarget } from '../../src/structure/go-target.ts';
import { runCli } from '../../src/surface/cli.ts';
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
    assert.equal(evidence.environment.go, realpathSync(GO!));
    assert.match(String(evidence.environment.goSha256), /^[a-f0-9]{64}$/u);
    assert.ok(evidence.argv.includes('-json'), 'ANO owns the machine-readable Go result channel');
    assert.ok(evidence.argv.includes('-count=1'), 'ANO disables Go test cache reuse');
  }
});

test('Go T1 requires an explicit matrix; a local execution alone cannot complete the task', { skip: SKIP }, async (t) => {
  const root = await project(SCENARIOS[0].source);
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  await assert.rejects(run(root, 'go-t1-coverage', T1), /Go T1 requires/);
});

test('verify precheck reports the degraded graph reasons', { skip: SKIP }, async (t) => {
  const root = await project(SCENARIOS[0].source);
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  await write(root, 'go.work', 'go 1.23\n\nuse .\n');
  const ledger = await Ledger.open(root, { sessionId: 'GO-DEGRADED' });
  const graph = await GraphStore.open(root);
  try {
    await ledger.createTask('T-GO', ['pkg/calc/calc.go']);
    await ledger.updateTask('T-GO', { status: 'in_progress' });
    await assert.rejects(
      verifyTask(root, 'T-GO', {
        argv: [GO!, 'test', './pkg/calc'],
        testFiles: ['pkg/calc/calc_test.go'],
        idemKey: 'degraded-precheck',
      }, { ledger, graph }, T0),
      /Graph is degraded before verification: .*go-structure-degraded:go-module-layout:go\.mod:1/,
    );
  } finally {
    ledger.close();
    graph.close();
  }
});

test('CLI accepts a pure Go Git root and reports the two missing native targets', { skip: SKIP }, async (t) => {
  const root = await project(SCENARIOS[0].source);
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const created = await runCli(['track', 'create', '--root', root, '--id', 'T-GO', '--file', 'pkg/calc/calc.go']);
  assert.equal(created.code, 0, created.output);
  const started = await runCli(['track', 'update', '--root', root, '--id', 'T-GO', '--status', 'in_progress']);
  assert.equal(started.code, 0, started.output);
  const result = await runCli(['verify', 'T-GO', '--root', root, '--go-target', nativeGoTarget(),
    '--target-matrix-id', 'cli-native', '--test', 'pkg/calc/calc_test.go', '--', GO!, 'test', './pkg/calc']);
  assert.equal(result.code, 0, result.output);
  const { verdict } = JSON.parse(result.output);
  assert.equal(verdict.status, 'blocked');
  assert.equal(verdict.targetMatrix.targets.filter((row: { status: string }) => row.status === 'missing').length, 2);
  assert.equal(verdict.targetMatrix.targets.find((row: { target: string }) => row.target === nativeGoTarget()).status, 'passed');
  assert.equal(existsSync(join(root, 'package.json')), false);
});

test('Ledger rechecks a claimed Go matrix under lock rather than counting three copies of a native id', { skip: SKIP }, async (t) => {
  const root = await project(SCENARIOS[0].source);
  const ledger = await Ledger.open(root, { sessionId: 'GO-RECHECK' });
  const graph = await GraphStore.open(root);
  t.after(async () => {
    ledger.close();
    graph.close();
    await rm(root, { recursive: true, force: true });
  });
  await ledger.createTask('T-GO', ['pkg/calc/calc.go']);
  await ledger.updateTask('T-GO', { status: 'in_progress' });
  const verdict = await verifyTask(root, 'T-GO', {
    argv: [GO!, 'test', './pkg/calc'], testFiles: ['pkg/calc/calc_test.go'],
    goTarget: nativeGoTarget(), targetMatrixId: 'ledger-regression',
  }, { ledger, graph }, T1);
  assert.ok(verdict.targetMatrix && verdict.evidenceId);
  const record = recordedEvidenceSchema.parse(ledger.getEvidence(verdict.evidenceId)?.evidence);
  const id = randomUUID();
  const verification = record.verification;
  assert.ok(verification.target_verdict);
  const single = { ...verification.target_verdict, evidenceId: id };
  const claim = {
    ...single,
    targetMatrix: {
      ...verdict.targetMatrix, status: 'done' as const, level: 'T1' as const, reasons: [],
      targets: verdict.targetMatrix.requiredTargets.map((target) => ({ target, status: 'passed' as const, evidenceId: id, reasons: [] })),
    },
  };
  // An inconsistent row in this disposable ledger must never justify completion.
  const evidence = { ...record, id, verification: { ...verification, evidence_id: id, target_verdict: single, verdict: claim } };
  await ledger.append({ kind: 'evidence.recorded', payload: { task_id: 'T-GO', evidence, test_files: verification.test_files } });
  await assert.rejects(ledger.updateTask('T-GO', { status: 'done', verdict: single }), /exact recorded Go target matrix/);
  await assert.rejects(ledger.updateTask('T-GO', { status: 'done', verdict: claim }), /fresh evidence for each native Go target/);
  assert.equal(ledger.getTask('T-GO')?.status, 'in_progress');
});

for (const scoped of [false, true]) {
  test(`real Go T1 retains native coverage and replays the ${scoped ? 'explicit' : 'default'} scan matrix`, { skip: SKIP }, async (t) => {
    const root = await project(SCENARIOS[0].source);
    const ledger = await Ledger.open(root, { sessionId: 'GO-MATRIX' });
    const graph = await GraphStore.open(root);
    t.after(async () => {
      ledger.close();
      graph.close();
      await rm(root, { recursive: true, force: true });
    });
    await ledger.createTask('T-GO', ['pkg/calc/calc.go']);
    await ledger.updateTask('T-GO', { status: 'in_progress' });
    const scan = await resolveProjectSourceScan(root);
    assert.ok(scan);
    const goTarget = nativeGoTarget();
    const verify = (idemKey: string, explicit = scoped) => verifyTask(root, 'T-GO', {
      argv: [GO!, 'test', './pkg/calc'], testFiles: ['pkg/calc/calc_test.go'],
      idemKey, goTarget, targetMatrixId: 'native-regression', ...(explicit ? { scan } : {}),
    }, { ledger, graph }, T1);
    const verdict = await verify('first');
    assert.ok(verdict.blastRadius.covered.includes('pkg/calc/calc.go'));
    assert.deepEqual(verdict.blastRadius.uncovered, []);
    assert.equal(verdict.status, 'blocked');
    assert.equal(verdict.level, 'none');
    assert.equal(verdict.targetMatrix?.targets.filter((row) => row.status === 'missing').length, 2);
    const native = verdict.targetMatrix?.targets.find((row) => row.target === goTarget);
    assert.equal(native?.status, 'passed');
    assert.equal(native?.evidenceId, verdict.evidenceId);
    assert.equal(ledger.getTask('T-GO')?.status, 'in_progress');
    if (scoped) {
      assert.deepEqual(await verify('first'), verdict);
      assert.equal(ledger.listEvidence('T-GO').length, 1);
    }
    const duplicate = await verify('second', !scoped);
    assert.equal(duplicate.targetMatrix?.targets.find((row) => row.target === goTarget)?.status, 'ambiguous');
    assert.equal(duplicate.status, 'blocked');
    assert.equal(ledger.getTask('T-GO')?.status, 'in_progress');
  });
}
