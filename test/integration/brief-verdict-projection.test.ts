import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { runCli } from '../../src/surface/cli.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
import { completeTaskViaGate } from '../helpers/gate-complete.ts';

/**
 * UP0-ANO-BRIEF integration regression.
 *
 * Proves, against a real git project with a Gate-completed task:
 *  1. the brief payload (CLI and MCP, which share `surface/service.ts brief`)
 *     carries the projected verdict: no caveats, no impacted/covered/uncovered/
 *     advisory file lists, no reasons/warnings/policy/sourceFingerprint;
 *  2. the projected status/level/evidenceId/freshness and blast-radius counts
 *     are faithful to the stored verdict;
 *  3. the stored ledger rows (task verdict, evidence) are untouched by brief
 *     and remain fully readable via the evidence id (`ledger.getEvidence`),
 *     which is the documented recall path for details.
 */

const mcpPath = fileURLToPath(new URL('../../src/surface/mcp.ts', import.meta.url));
const PASSING = "import test from 'node:test';import assert from 'node:assert/strict';test('a', () => assert.equal(1, 1));\n";

async function temp(prefix: string): Promise<string> { return mkdtemp(join(tmpdir(), prefix)); }
async function write(root: string, path: string, source: string): Promise<void> {
  const target = join(root, ...path.split('/'));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, source);
}
function git(root: string, args: string[]): void {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
}
async function gitProject(prefix: string): Promise<string> {
  const root = await temp(prefix);
  await write(root, '.gitignore', '.ano/\n');
  await write(root, 'package.json', JSON.stringify({ private: true, type: 'module', name: 'fixture' }));
  await write(root, 'src/alpha.ts', 'export const alpha = 1;\n');
  await write(root, 'test/a.test.ts', PASSING);
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 'ano@localhost'], ['config', 'user.name', 'ano'], ['add', '.'], ['commit', '-qm', 'base']]) git(root, args);
  return root;
}

/** A Gate-shaped verdict with deliberately large caveats/impacted payloads. */
function heavyVerdict(taskId: string, evidenceId: string): Record<string, unknown> {
  return {
    taskId,
    status: 'done',
    level: 'T1',
    evidenceId,
    sourceFingerprint: 'b'.repeat(64),
    graphRevision: 'test-graph-1',
    freshness: { status: 'stale', stale: 3 },
    blastRadius: {
      impacted: ['src/alpha.ts', 'test/a.test.ts', 'src/beta.ts', 'src/gamma.ts'],
      covered: ['src/alpha.ts', 'test/a.test.ts'],
      uncovered: ['src/gamma.ts'],
      advisory: ['src/beta.ts'],
    },
    policy: { minimum: 'T1', unknown: 'strict' },
    caveats: { edgeCounts: { 'value-confirmed': 1, 'type-only': 0, unknown: 4 }, semanticGaps: [{ file: 'src/dyn.ts', line: 1, pattern: 'dynamic-import' }] },
    reasons: ['legacy full verdict reason'],
  };
}

async function completedProject(prefix: string): Promise<{ root: string; verdict: Record<string, unknown>; evidenceId: string }> {
  const root = await gitProject(prefix);
  const ledger = await Ledger.open(root, { sessionId: 'S1', actor: 'A' });
  try {
    await ledger.createTask('T-BRIEF', ['src/alpha.ts'], 'brief verdict projection');
    // Persist a full (heavy) Gate verdict exactly the way the ledger stores
    // completions: the evidence row first (which itself embeds a full Gate
    // verdict under verification.verdict), then a task.updated completion whose
    // verdict claims the same evidence id, task id and source fingerprint the
    // ledger recomputes. The heavy caveats/blast-radius payload rides in the
    // completion verdict, which is the row brief projects.
    const gate = await completeTaskViaGate(root, ledger, 'T-BRIEF', { idemKey: 'ev-heavy', updateIdemKey: 'upd-heavy' });
    const heavy = { ...heavyVerdict('T-BRIEF', gate.evidenceId), sourceFingerprint: (gate.verdict as Record<string, unknown>).sourceFingerprint };
    await ledger.updateTask('T-BRIEF', { verdict: heavy }, 'upd-heavy-2');
    return { root, verdict: heavy, evidenceId: gate.evidenceId };
  } finally { ledger.close(); }
}

function assertProjectedVerdict(projected: unknown, expected: Record<string, unknown>, evidenceId: string): void {
  assert.ok(projected !== null && typeof projected === 'object', 'tasks[].verdict must stay an object');
  const record = projected as Record<string, unknown>;
  assert.equal(record.status, 'done');
  assert.equal(record.level, 'T1');
  assert.equal(record.evidenceId, evidenceId);
  assert.deepEqual(record.freshness, { status: 'stale', stale: 3 });
  assert.deepEqual(record.blastRadius, { impacted: 4, covered: 2, uncovered: 1, advisory: 1 });
}

function assertNoFullVerdictLeak(serialized: string): void {
  // Scope the leak scan to the tasks array: the brief body legitimately
  // carries graph.revision / memory.structure.graphRevision, but no task
  // verdict may carry graphRevision, sourceFingerprint or the file lists.
  const brief = JSON.parse(serialized) as Record<string, unknown>;
  const tasksSerialized = JSON.stringify(brief.tasks);
  for (const field of ['caveats', 'reasons', 'warnings', 'policy', 'sourceFingerprint', 'graphRevision', '"taskId"', '"impacted":[', '"covered":[', '"uncovered":[', '"advisory":[']) {
    assert.equal(tasksSerialized.includes(field), false, `full-verdict field ${field} leaked into brief tasks`);
  }
  for (const file of ['src/beta.ts', 'src/gamma.ts', 'src/dyn.ts']) {
    assert.equal(tasksSerialized.includes(file), false, `blast-radius/caveat file ${file} leaked into brief tasks`);
  }
}

test('CLI brief projects tasks[].verdict and the full evidence stays recallable by evidence id', async (t) => {
  const { root, verdict, evidenceId } = await completedProject('ano brief-verdict cli ');
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const briefed = await runCli(['brief', '--root', root]);
  assert.equal(briefed.code, 0, briefed.output);
  const brief = JSON.parse(briefed.output) as Record<string, unknown>;
  const tasks = brief.tasks as Array<Record<string, unknown>>;
  const task = tasks.find((item) => item.id === 'T-BRIEF');
  assert.ok(task, 'task list preserved');
  assert.equal(task.status, 'done');
  assert.deepEqual(task.declaredFiles, ['src/alpha.ts']);
  assert.equal(task.title, 'brief verdict projection');
  assertProjectedVerdict(task.verdict, verdict, evidenceId);
  assertNoFullVerdictLeak(briefed.output);

  // The ledger row still carries the full verdict; the evidence row is fully
  // readable by the projected evidence id. brief mutated nothing on disk.
  const ledger = await Ledger.open(root, { sessionId: 'S2', actor: 'A' });
  try {
    const stored = ledger.getTask('T-BRIEF');
    assert.deepEqual(stored?.verdict, verdict, 'stored verdict must be untouched by brief');
    const evidence = ledger.getEvidence(evidenceId);
    assert.ok(evidence, 'evidence row recallable by the projected evidenceId');
    assert.equal(evidence.taskId, 'T-BRIEF');
    assert.ok(evidence.evidence.ok === true);
    const evidenceVerdict = (evidence.evidence.verification as Record<string, unknown>).verdict as Record<string, unknown>;
    assert.equal(evidenceVerdict.status, 'done');
    assert.equal(evidenceVerdict.evidenceId, evidenceId);
  } finally { ledger.close(); }
});

test('MCP stdio brief returns the same projected verdict without dropping the connection', async (t) => {
  const { root, verdict, evidenceId } = await completedProject('ano brief-verdict mcp ');
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const transport = new StdioClientTransport({ command: process.execPath, args: [mcpPath], env: { ...process.env, ANO_ROOT: root }, stderr: 'pipe' });
  const client = new Client({ name: 'ano-brief-verdict-test', version: '1.0.0' });
  try {
    await client.connect(transport);
    const first = await client.callTool({ name: 'brief', arguments: { root } });
    assert.equal(first.isError, undefined, JSON.stringify(first));
    const text = (first.content as { type: string; text?: string }[]).find((item) => item.type === 'text')?.text;
    assert.ok(text, 'MCP brief text payload present');
    const brief = JSON.parse(text) as Record<string, unknown>;
    const task = (brief.tasks as Array<Record<string, unknown>>).find((item) => item.id === 'T-BRIEF');
    assert.ok(task, 'task list preserved over MCP');
    assertProjectedVerdict(task.verdict, verdict, evidenceId);
    assertNoFullVerdictLeak(text);
    // A second round-trip proves the connection survived the payload: the
    // pre-fix 35MB response killed the stdio connection here.
    const second = await client.callTool({ name: 'brief', arguments: { root } });
    assert.equal(second.isError, undefined, JSON.stringify(second));
  } finally {
    await client.close();
  }
});
