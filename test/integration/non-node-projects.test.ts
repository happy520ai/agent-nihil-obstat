import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { runCli } from '../../src/surface/cli.ts';
import { createMcpServer } from '../../src/surface/mcp.ts';
import { auditSurface, brief, briefCompact, explore, note, rebuildGraph, recall, trackTask, trackTaskUpdate } from '../../src/surface/service.ts';
import { exportProject } from '../../src/surface/export.ts';
import { onCleanup } from '../helpers/cleanup.ts';

function git(root: string, args: readonly string[]): void {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
}

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    const absolute = join(root, ...relativePath.split('/'));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content, 'utf8');
  }
}

async function makeRepo(t: TestContext, prefix: string, files: Record<string, string>, initGit = true): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  onCleanup(t, () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await writeFiles(root, files);
  if (initGit) {
    for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 'ano@localhost'], ['config', 'user.name', 'ano'], ['add', '.'], ['commit', '-qm', 'base']]) {
      git(root, args);
    }
  }
  return root;
}

async function seedSyntheticRecall(root: string, text: string, file: string): Promise<void> {
  const unitDir = join(root, '.ano', 'memory', 'synthetic', 'fixture-provider', 'unit-1');
  await mkdir(unitDir, { recursive: true });
  await writeFile(join(unitDir, 'unit.json'), JSON.stringify({
    synthetic: true,
    format_version: 'synthetic-v1',
    session_id: 'S-1',
    started_at: '2027-01-02T00:00:00.000Z',
    transcript: 'transcript.jsonl',
  }), 'utf8');
  await writeFile(join(unitDir, 'transcript.jsonl'), `${JSON.stringify({
    v: 1,
    type: 'message',
    role: 'user',
    ts: '2027-01-02T00:00:01.000Z',
    text,
    files: [file],
  })}\n`, 'utf8');
}

async function connectMcp(t: TestContext, root: string): Promise<Client> {
  const server = createMcpServer(root);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'ano-non-node', version: '1.0.0' });
  await client.connect(clientTransport);
  onCleanup(t, async () => { await client.close(); await server.close(); });
  return client;
}

async function assertNoGraphWorkflow(t: TestContext, root: string, anchorFile: string, subDir: string, keyword: string): Promise<void> {
  // 1. CLI brief succeeds with exit code 0 and reports structure graph as unavailable, not empty-ok.
  const cliBrief = await runCli(['brief', '--root', root]);
  assert.equal(cliBrief.code, 0, cliBrief.output);
  const cliParsed = JSON.parse(cliBrief.output) as Record<string, unknown>;
  const cliGraph = cliParsed.graph as Record<string, unknown>;
  assert.equal(cliGraph.available, false);
  assert.equal(cliGraph.status, 'unavailable');
  assert.notEqual(cliGraph.status, 'ok');
  assert.equal(cliGraph.reason, 'no-supported-structure-root');
  assert.equal(typeof cliGraph.detail, 'string');
  assert.equal(cliGraph.files, null);
  assert.equal(cliGraph.symbols, null);
  assert.equal(existsSync(join(root, '.ano', 'cache', 'graph.db')), false, 'unavailable graph must not create graph.db');

  // 2. Tasks, notes, and recall work end-to-end (including subdirectory invocation).
  const created = await trackTask(root, { id: 'T-NONG', title: 'Track without graph', files: [anchorFile], status: 'in_progress' }, 'nong:task:1');
  assert.equal((created.task as { id: string }).id, 'T-NONG');
  await trackTaskUpdate(root, { operation: 'update', id: 'T-NONG', status: 'todo' }, 'nong:task:2');
  await trackTaskUpdate(root, { operation: 'update', id: 'T-NONG', status: 'in_progress' }, 'nong:task:3');

  const noted = await note(root, {
    idem_key: 'nong:note:1',
    kind: 'decision',
    text: `Remember ${keyword} behavior`,
    anchor: { file: anchorFile },
  });
  assert.equal(noted.status, 'recorded');
  const noteId = (noted.note as { id: string }).id;

  await seedSyntheticRecall(root, `Synthetic history mentioning ${keyword}`, anchorFile);
  const recalledSynthetic = await recall(root, { keyword });
  assert.equal(recalledSynthetic.status, 'ok');
  assert.ok((recalledSynthetic.hits as unknown[]).length >= 1, 'synthetic recall must work without package.json');

  const recalledFromSubdir = await recall(join(root, subDir), { keyword });
  assert.equal(recalledFromSubdir.status, 'ok');
  assert.ok((recalledFromSubdir.hits as unknown[]).length >= 1);

  const recalledRecord = await recall(root, { record_ids: [noteId] });
  assert.equal((recalledRecord.records as Array<{ id: string }>)[0]?.id, noteId);

  const cliRecall = await runCli(['recall', '--keyword', keyword, '--root', root]);
  assert.equal(cliRecall.code, 0, cliRecall.output);
  assert.equal((JSON.parse(cliRecall.output) as { status: string }).status, 'ok');

  // 3. Brief reflects tasks, notes, memory structure unavailability, source_read, and memory_context.
  const summary = await brief(join(root, subDir));
  assert.ok((summary.tasks as Array<{ id: string }>).some((task) => task.id === 'T-NONG'));
  const memory = summary.memory as {
    knowledge: { counts: { decision: number } };
    structure: { available?: boolean; status?: string; reason?: string };
    unexploredChanges: { available?: boolean; warning: string | null };
  };
  assert.equal(memory.knowledge.counts.decision, 1);
  assert.equal(memory.structure.available, false);
  assert.equal(memory.structure.status, 'unavailable');
  assert.equal(memory.structure.reason, 'no-supported-structure-root');
  assert.equal(memory.unexploredChanges.available, false);
  assert.equal(memory.unexploredChanges.warning, null);
  assert.equal(existsSync(join(root, subDir, '.ano')), false, '.ano must stay at the Git root');

  const fileSource = await brief(root, { source_read: true, source_file: anchorFile });
  assert.equal((fileSource.source_read as { available: boolean }).available, true);

  const memCtx = await brief(root, { include_memory_context: true });
  assert.equal((memCtx.memory_context as { available: boolean }).available, true);

  // 4. explore & rebuildGraph report explicit unavailability instead of throwing No package.json or pretending empty-ok.
  const explored = await explore(root, keyword);
  assert.equal(explored.available, false);
  assert.equal(explored.status, 'unavailable');
  assert.equal(explored.reason, 'no-supported-structure-root');
  assert.equal(explored.symbols, null);
  assert.equal(explored.total, null);
  assert.equal(explored.impact, null);

  const rebuilt = await rebuildGraph(root);
  assert.equal(rebuilt.available, false);
  assert.equal(rebuilt.status, 'unavailable');
  assert.equal(existsSync(join(root, '.ano', 'cache', 'graph.db')), false);

  // 5. MCP brief/explore/note/recall/track/audit work cleanly.
  const client = await connectMcp(t, root);
  const mcpBrief = await client.callTool({ name: 'brief', arguments: { root } });
  assert.equal(mcpBrief.isError, undefined, JSON.stringify(mcpBrief));
  const mcpBriefData = JSON.parse((mcpBrief.content as Array<{ text: string }>)[0]!.text) as { graph: { available: boolean; status: string } };
  assert.equal(mcpBriefData.graph.available, false);
  assert.equal(mcpBriefData.graph.status, 'unavailable');

  const mcpExplore = await client.callTool({ name: 'explore', arguments: { root, query: keyword } });
  assert.equal(mcpExplore.isError, undefined, JSON.stringify(mcpExplore));
  const mcpExploreData = JSON.parse((mcpExplore.content as Array<{ text: string }>)[0]!.text) as { available: boolean; status: string; symbols: unknown };
  assert.equal(mcpExploreData.available, false);
  assert.equal(mcpExploreData.status, 'unavailable');
  assert.equal(mcpExploreData.symbols, null);

  const drift = await auditSurface(root, { scope: 'drift' });
  assert.equal(drift.scope, 'drift');
  const governance = await auditSurface(root, { scope: 'governance' });
  assert.ok(governance.degraded.includes('graph-unavailable'));

  const micro = await brief(root, { micro_protocol: true });
  assert.equal(micro.protocol, 'ano.micro.v1');
  const compact = await briefCompact(root);
  assert.ok(Array.isArray(compact.tasks));
  const exported = await exportProject(root);
  assert.equal(exported.graph.available, false);
  assert.equal(exported.graph.status, 'unavailable');
}

test('pure Python Git repository works for brief/track/note/recall with explicit graph unavailability', async (t: TestContext) => {
  const root = await makeRepo(t, 'ano-pure-python-', {
    '.gitignore': '.ano/\n__pycache__/\n',
    'pyproject.toml': '[project]\nname = "pure-py-sample"\nversion = "0.1.0"\n',
    'src/app.py': 'def greet(name: str) -> str:\n    return f"hello {name}"\n',
    'tests/test_app.py': 'from src.app import greet\n\ndef test_greet():\n    assert greet("ano") == "hello ano"\n',
  });
  await assertNoGraphWorkflow(t, root, 'src/app.py', 'src', 'pygreet');

  // Also works when a package-less Git repository has a `.pm/` directory (NO_NODE_PACKAGE path).
  await writeFiles(root, { '.pm/tasks.json': JSON.stringify({ seq: 0, tasks: [] }) });
  const withPm = await brief(root);
  assert.equal((withPm.graph as { status: string }).status, 'unavailable');
  const recallWithPm = await recall(root, { keyword: 'pygreet' });
  assert.equal(recallWithPm.status, 'ok');

  // Also works from a real git worktree whose `.git` is a file pointing to a real gitdir.
  const wtParent = await mkdtemp(join(tmpdir(), 'ano-py-wt-'));
  onCleanup(t, () => rm(wtParent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const wtDir = join(wtParent, 'linked');
  git(root, ['worktree', 'add', '-q', '-b', 'wt-check', wtDir]);
  onCleanup(t, () => {
    try { git(root, ['worktree', 'remove', '--force', wtDir]); } catch { /* best-effort before dir removal */ }
  });
  const wtBrief = await brief(wtDir);
  assert.equal((wtBrief.graph as { available: boolean; status: string }).available, false);
  assert.equal((wtBrief.graph as { status: string }).status, 'unavailable');
});

test('docs-only Git repository works for brief/track/note/recall with explicit graph unavailability', async (t: TestContext) => {
  const root = await makeRepo(t, 'ano-docs-only-', {
    '.gitignore': '.ano/\n',
    'README.md': '# Handbook\n',
    'docs/guide.md': 'Operational handbook for release drills.\n',
  });
  await assertNoGraphWorkflow(t, root, 'docs/guide.md', 'docs', 'handbook');
});

test('Go Git repository keeps full structure graph support alongside brief/track/note/recall', async (t: TestContext) => {
  const root = await makeRepo(t, 'ano-go-sample-', {
    '.gitignore': '.ano/\n',
    'go.mod': 'module example.com/sample\n\ngo 1.22\n',
    'main.go': 'package main\n\nfunc ComputeTotal(x int) int {\n\treturn x + 1\n}\n\nfunc main() {\n\t_ = ComputeTotal(1)\n}\n',
  });
  const cliBrief = await runCli(['brief', '--root', root]);
  assert.equal(cliBrief.code, 0, cliBrief.output);
  const parsed = JSON.parse(cliBrief.output) as { graph: { status: string; files: number; symbols: number } };
  assert.equal(parsed.graph.status, 'ok');
  assert.ok(parsed.graph.files >= 1);
  assert.ok(parsed.graph.symbols >= 1);

  const explored = await explore(root, 'ComputeTotal');
  assert.equal(explored.status, 'ok');
  assert.ok((explored.symbols as Array<{ name: string }>).some((s) => s.name === 'ComputeTotal'));

  await trackTask(root, { id: 'T-GO', title: 'Go task', files: ['main.go'], status: 'in_progress' }, 'go:task:1');
  await note(root, { idem_key: 'go:note:1', kind: 'memory', text: 'Go note', anchor: { file: 'main.go' } });
  await seedSyntheticRecall(root, 'Go synthetic recall entry', 'main.go');
  const recalled = await recall(root, { keyword: 'synthetic' });
  assert.equal(recalled.status, 'ok');
  assert.ok((recalled.hits as unknown[]).length >= 1);
});

test('nested package.json Git repository keeps full structure graph support from both root and package directory', async (t: TestContext) => {
  const root = await makeRepo(t, 'ano-nested-pkg-', {
    '.gitignore': '.ano/\n',
    'README.md': '# Monorepo\n',
    'packages/web/package.json': JSON.stringify({ name: 'web-app', private: true, type: 'module' }),
    'packages/web/src/index.ts': 'export function renderHome() { return "home"; }\n',
  });
  assert.equal(existsSync(join(root, 'package.json')), false);

  for (const target of [root, join(root, 'packages', 'web')]) {
    const cliBrief = await runCli(['brief', '--root', target]);
    assert.equal(cliBrief.code, 0, cliBrief.output);
    const parsed = JSON.parse(cliBrief.output) as { graph: { status: string; files: number; symbols: number } };
    assert.equal(parsed.graph.status, 'ok');
    assert.ok(parsed.graph.files >= 1);
    assert.ok(parsed.graph.symbols >= 1);
  }
  const explored = await explore(root, 'renderHome');
  assert.equal(explored.status, 'ok');
  assert.ok((explored.symbols as Array<{ name: string }>).some((s) => s.name === 'renderHome'));
  assert.equal(existsSync(join(root, 'packages', 'web', '.ano')), false, '.ano must stay at the Git root');
});

test('non-Git directories and broken .git markers are still rejected without creating .ano', async (t: TestContext) => {
  const nonGitPy = await makeRepo(t, 'ano-nongit-py-', {
    'pyproject.toml': '[project]\nname = "no-git"\n',
    'src/app.py': 'x = 1\n',
  }, false);
  const brokenGit = await makeRepo(t, 'ano-broken-git-', {
    '.git': 'gitdir: nowhere\n',
    'src/app.py': 'x = 1\n',
  }, false);

  for (const dir of [nonGitPy, brokenGit]) {
    await assert.rejects(brief(dir), /No \.git found at or above|A Git work tree is required/i);
    await assert.rejects(recall(dir, { keyword: 'x' }), /No \.git found at or above|A Git work tree is required/i);
    await assert.rejects(explore(dir, 'x'), /No \.git found at or above|A Git work tree is required/i);
    assert.equal(existsSync(join(dir, '.ano')), false);
  }
});
