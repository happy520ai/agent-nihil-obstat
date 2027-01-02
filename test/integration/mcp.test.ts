import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import packageManifest from '../../package.json' with { type: 'json' };
import { explore } from '../../src/surface/service.ts';
import { toolCatalog } from '../../src/surface/tool-catalog.ts';
import { GraphStore } from '../../src/structure/store.ts';

const serverPath = fileURLToPath(new URL('../../src/surface/mcp.ts', import.meta.url));

async function connect(root?: string): Promise<Client> {
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], ...(root ? { env: { ...process.env, ANO_ROOT: root } } : {}), stderr: 'pipe' });
  const client = new Client({ name: 'ano-test', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

async function gitProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano mcp project '));
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  await writeFile(join(root, 'src', 'alpha.ts'), 'export const alpha = 1;\nexport const beta = 2;\n');
  for (const args of [['init', '-q'], ['config', 'user.email', 'ano@localhost'], ['config', 'user.name', 'ano'], ['add', '.'], ['commit', '-qm', 'base']]) {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  return root;
}

function text(result: unknown): string { return JSON.stringify(result); }
function setCursor(cursor: { value: string | null }, next: string | null): void { cursor.value = next; }
function properties(tool: { inputSchema: unknown }): Record<string, unknown> {
  const schema = tool.inputSchema as { properties?: Record<string, unknown> };
  assert.ok(schema.properties, 'inputSchema must expose properties');
  return schema.properties;
}
function required(tool: { inputSchema: unknown }): string[] {
  const schema = tool.inputSchema as { required?: string[] };
  return schema.required ?? [];
}

test('real stdio MCP server lists exactly seven tools with real schemas', async () => {
  const client = await connect();
  try {
    assert.equal(client.getServerVersion()?.version, packageManifest.version);
    assert.equal(client.getServerVersion()?.name, 'ano');
    const result = await client.listTools();
    assert.deepEqual(result.tools.map((tool) => tool.name), ['brief', 'explore', 'recall', 'track', 'note', 'verify', 'audit']);
    for (const tool of result.tools) {
      assert.equal((tool.inputSchema as { type?: string }).type, 'object');
      assert.ok(Object.keys(properties(tool)).length > 0, `${tool.name} must not expose empty properties`);
    }
    const byName = new Map(result.tools.map((tool) => [tool.name, tool]));
    const note = byName.get('note')!;
    const noteProperties = properties(note);
    for (const field of ['root', 'idem_key', 'kind', 'text', 'anchor', 'operation', 'fact_key', 'supersedes', 'reason', 'effective_from', 'effective_to', 'edge', 'from_ref', 'to_ref']) assert.ok(field in noteProperties, `note.${field} missing`);
    const anchor = noteProperties.anchor as { properties?: Record<string, unknown> };
    assert.ok(anchor.properties && 'file' in anchor.properties, 'note.anchor.file must be a real field');
    assert.ok(required(note).includes('idem_key'), `note.required = ${required(note).join(',')}`);

    const recall = byName.get('recall')!;
    const recallProperties = properties(recall);
    for (const field of ['mode', 'project_scope', 'requirements', 'temporal_mode', 'as_of', 'budget']) assert.ok(field in recallProperties, `recall.${field} missing`);

    const verify = byName.get('verify')!;
    const verifyProperties = properties(verify);
    for (const field of ['root', 'idem_key', 'scope', 'task_id', 'argv', 'test_files', 'target', 'profiles', 'artifact_path', 'context_id', 'project_scope', 'draft']) assert.ok(field in verifyProperties, `verify.${field} missing`);
    assert.equal((verifyProperties.argv as { type?: string }).type, 'array');
    assert.equal((verifyProperties.test_files as { type?: string }).type, 'array');
    assert.ok(['scope', 'idem_key'].every((field) => required(verify).includes(field)), `verify.required = ${required(verify).join(',')}`);

    const brief = byName.get('brief')!;
    const briefProperties = properties(brief);
    for (const field of ['include_memory_context', 'context_budget', 'source_read', 'source_snapshot_id', 'source_cursor', 'source_task_ids', 'source_all_events', 'source_files', 'source_newest_first', 'source_file', 'source_file_snapshot_id', 'source_file_cursor', 'source_file_page_bytes', 'source_pm_tasks', 'source_pm_snapshot_id', 'source_pm_cursor', 'source_pm_page_bytes', 'source_pm_task_ids']) {
      assert.ok(field in briefProperties, `brief.${field} missing`);
    }
    for (const field of ['source_read', 'source_all_events', 'source_pm_tasks']) {
      assert.equal((briefProperties[field] as { const?: unknown }).const, true, `brief.${field} must opt in with literal true`);
    }
    assert.deepEqual(
      { minimum: (briefProperties.source_page_bytes as { minimum?: unknown }).minimum, maximum: (briefProperties.source_page_bytes as { maximum?: unknown }).maximum },
      { minimum: 128, maximum: 262_144 },
      'brief.source_page_bytes must expose ledger paging bounds',
    );
    assert.equal((briefProperties.source_pm_page_bytes as { maximum?: unknown }).maximum, 65_536, 'brief.source_pm_page_bytes must expose PM paging bounds');
    assert.equal((briefProperties.source_file_page_bytes as { maximum?: unknown }).maximum, 262_144, 'brief.source_file_page_bytes must expose file paging bounds');
    assert.equal((briefProperties.source_task_ids as { maxItems?: unknown }).maxItems, 256);
    assert.equal((briefProperties.source_files as { maxItems?: unknown }).maxItems, 256);
    assert.equal((briefProperties.source_pm_task_ids as { maxItems?: unknown }).maxItems, 256);
  } finally {
    await client.close();
  }
});

test('unimplemented tools return errors rather than pretending to mutate', async () => {
  const client = await connect();
  try {
    const result = await client.callTool({ name: 'note', arguments: { kind: 'memory', text: 'unanchored', idem_key: 'test:note' } });
    assert.equal(result.isError, true);
    assert.match(text(result), /not implemented|Invalid input|invalid/i);
    const incompleteVerify = await client.callTool({ name: 'verify', arguments: { scope: 'task', task_id: 'T1', idem_key: 'v1' } });
    assert.equal(incompleteVerify.isError, true, 'task verification without argv/test_files must be rejected');
    assert.match(text(incompleteVerify), /argv|test_files|Invalid input|invalid/i);
  } finally {
    await client.close();
  }
});

test('connected memory and release tools return real results while unimplemented scopes fail closed', async () => {
  const root = await gitProject();
  const client = await connect(root);
  try {
    const recalled = await client.callTool({ name: 'recall', arguments: { root, keyword: 'anything' } });
    assert.equal(recalled.isError, undefined);
    assert.equal(JSON.parse((recalled.content as { text: string }[])[0]!.text).status, 'not_configured');
    const noted = await client.callTool({ name: 'note', arguments: { root, idem_key: 'n1', kind: 'memory', text: 'x', anchor: { file: 'src/alpha.ts' } } });
    assert.equal(noted.isError, undefined, text(noted));
    assert.equal(JSON.parse((noted.content as { text: string }[])[0]!.text).status, 'recorded');
    const missingRelease = await client.callTool({ name: 'verify', arguments: { root, idem_key: 'v1', scope: 'release', target: '0.1.0', profiles: ['library'] } });
    assert.equal(missingRelease.isError, true, 'release without a real artifact must fail');
    const unsupported = await client.callTool({ name: 'track', arguments: { root, idem_key: 't1', kind: 'milestone', operation: 'create', payload: {} } });
    assert.equal(unsupported.isError, true);
    assert.match(text(unsupported), /not implemented/i);
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('read tools validate root existence and Git work-tree status before creating .ano', async () => {
  const noPackage = await mkdtemp(join(tmpdir(), 'ano mcp nopkg '));
  const notGit = await mkdtemp(join(tmpdir(), 'ano mcp notgit '));
  const fakeGit = await mkdtemp(join(tmpdir(), 'ano mcp fakegit '));
  const missing = join(tmpdir(), `ano-mcp-missing-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await writeFile(join(notGit, 'package.json'), JSON.stringify({ private: true }));
  // A `.git` file is a valid Git-root marker (ADR-009 §3.1/§4.1), so this root
  // passes the Git work-tree check and fails later on the missing Node package.
  await writeFile(join(fakeGit, '.git'), 'gitdir: nowhere\n');
  const client = await connect();
  try {
    // Neither .git nor package.json: the Git work-tree check runs first.
    const noPackageResult = await client.callTool({ name: 'brief', arguments: { root: noPackage } });
    assert.equal(noPackageResult.isError, true);
    assert.match(text(noPackageResult), /No \.git found at or above|A Git work tree is required/i, 'an explicitly selected project is validated before use');
    assert.equal(existsSync(join(noPackage, '.ano')), false);

    // package.json without a Git work tree: the Git check still runs first.
    const notGitResult = await client.callTool({ name: 'brief', arguments: { root: notGit } });
    assert.equal(notGitResult.isError, true);
    assert.match(text(notGitResult), /No \.git found at or above|A Git work tree is required/i);
    assert.equal(existsSync(join(notGit, '.ano')), false);

    // The `.git` file satisfies the Git-root check, so the visible failure is the
    // missing package.json (NO_NODE_PACKAGE), not a Git work-tree error.
    const fakeGitResult = await client.callTool({ name: 'explore', arguments: { root: fakeGit, query: 'alpha' } });
    assert.equal(fakeGitResult.isError, true);
    assert.match(text(fakeGitResult), /No package\.json at/i);
    assert.doesNotMatch(text(fakeGitResult), /No \.git found at or above|A Git work tree is required/i);
    assert.equal(existsSync(join(fakeGit, '.ano')), false);

    const missingResult = await client.callTool({ name: 'explore', arguments: { root: missing, query: 'alpha' } });
    assert.equal(missingResult.isError, true);
    assert.match(text(missingResult), /does not exist/i);
    assert.equal(existsSync(missing), false, 'a missing root must not be created');

    const traversed = await client.callTool({ name: 'brief', arguments: { root: 'not-a-real-path', extra: true } });
    assert.equal(traversed.isError, true, 'unknown fields must be rejected before any filesystem work');
  } finally {
    await client.close();
    await Promise.all([noPackage, notGit, fakeGit].map((path) => rm(path, { recursive: true, force: true })));
  }
});

test('explore truncation is derived from the budget, not the total match count', async () => {
  const root = await gitProject();
  const store = await GraphStore.open(root);
  try { await store.build(); } finally { store.close(); }
  try {
    const limited = await explore(root, 'a', 1);
    assert.equal((limited.symbols as unknown[]).length, 1);
    assert.ok((limited.total as number) > 1, `expected several matches, got ${limited.total}`);
    assert.equal(limited.truncated, true);
    const widened = await explore(root, 'a', 1_000);
    assert.equal(widened.truncated, false);
    assert.equal((widened.symbols as unknown[]).length, widened.total);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('real stdio dispatch covers the AP-13 branches without changing the tool count', async () => {
  const root = await gitProject();
  const client = await connect(root);
  try {
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 7);

    const revised = await client.callTool({
      name: 'note',
      arguments: {
        root, idem_key: 'stdio:revise:1', operation: 'revise', kind: 'memory',
        text: 'storage is sqlite', fact_key: 'local.storage.engine', supersedes: [],
        reason: 'genesis', effective_from: null, effective_to: null,
      },
    });
    assert.equal(revised.isError, undefined, text(revised));

    const briefed = await client.callTool({ name: 'brief', arguments: { root, include_memory_context: true, context_budget: 20 } });
    assert.equal(briefed.isError, undefined, text(briefed));
    const memoryContext = JSON.parse((briefed.content as { text: string }[])[0]!.text).memory_context as { context_id: string; project_scope: string };
    assert.equal(memoryContext.project_scope, 'local');

    const manifest = JSON.parse(await readFile(join(root, '.ano', 'memory', 'probes', `${memoryContext.context_id}.json`), 'utf8')) as {
      response: { active_evidence: Array<{ ref: string }> };
    };
    const ref = manifest.response.active_evidence[0]?.ref;
    assert.ok(ref, 'the frozen context must carry an evidence alias');

    const probed = await client.callTool({ name: 'recall', arguments: { root, mode: 'probe', project_scope: 'local', requirements: ['local.storage.engine'] } });
    assert.equal(probed.isError, undefined, text(probed));

    const verified = await client.callTool({
      name: 'verify',
      arguments: {
        root, idem_key: 'stdio:verify:1', scope: 'context',
        context_id: memoryContext.context_id, project_scope: 'local',
        draft: {
          schema_version: 'anchorprobe.draft.v1',
          context_id: memoryContext.context_id,
          project_scope: 'local',
          claims: [{ id: 'C1', kind: 'CURRENT_FACT', fact_key: 'local.storage.engine', text: 'SQLite is the storage engine.', evidence_refs: [ref], params: [] }],
          not_applicable: [],
          unresolved: [],
        },
      },
    });
    assert.equal(verified.isError, undefined, text(verified));
    const report = JSON.parse((verified.content as { text: string }[])[0]!.text) as Record<string, unknown>;
    assert.equal(report.status, 'NEEDS_REVIEW');
    assert.equal('evidence_id' in report, false, 'context verify never produces Gate evidence');

    const legacyRecall = await client.callTool({ name: 'recall', arguments: { root, keyword: 'anything' } });
    assert.equal(legacyRecall.isError, undefined);
    assert.equal(JSON.parse((legacyRecall.content as { text: string }[])[0]!.text).status, 'not_configured');
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('brief source_read returns authoritative paged ledger, PM task and project-file content', async () => {
  const root = await gitProject();
  const client = await connect(root);
  const payload = (result: unknown): Record<string, unknown> => JSON.parse((result as { content: { text: string }[] }).content[0]!.text);
  try {
    const created = await client.callTool({
      name: 'track',
      arguments: { root, idem_key: 'stdio:source:create', kind: 'task', operation: 'create', payload: { id: 'T-MCP-SOURCE', title: 'Source read task', files: ['src/alpha.ts'] } },
    });
    assert.equal(created.isError, undefined, text(created));
    const updated = await client.callTool({
      name: 'track',
      arguments: { root, idem_key: 'stdio:source:update', kind: 'task', operation: 'update', payload: { id: 'T-MCP-SOURCE', status: 'in_progress' } },
    });
    assert.equal(updated.isError, undefined, text(updated));

    const first = await client.callTool({
      name: 'brief',
      arguments: { root, source_read: true, source_task_ids: ['T-MCP-SOURCE'], source_files: ['src/alpha.ts'], source_newest_first: false, source_page_bytes: 128 },
    });
    assert.equal(first.isError, undefined, text(first));
    const firstSource = payload(first).source_read as {
      authority: string;
      snapshot_id: string;
      scope_hash: string;
      total_events: number;
      scope_complete: boolean;
      selected_task_ids: string[];
      complete: boolean;
      events_complete: boolean;
      has_more: boolean;
      next_cursor: string | null;
      untrusted: true;
      chunks: Array<{ event_id: string; fragment: string; final_fragment: boolean; untrusted: true; provenance: { kind: string } }>;
    };
    assert.equal(firstSource.authority, 'append-only-ledger');
    assert.match(firstSource.snapshot_id, /^[0-9a-f]{64}$/u);
    assert.match(firstSource.scope_hash, /^[0-9a-f]{64}$/u);
    assert.ok(firstSource.total_events >= 2);
    assert.equal(firstSource.scope_complete, true);
    assert.deepEqual(firstSource.selected_task_ids, ['T-MCP-SOURCE']);
    assert.equal(firstSource.complete, false);
    assert.equal(firstSource.events_complete, false);
    assert.equal(firstSource.has_more, true);
    assert.equal(firstSource.untrusted, true);
    assert.ok(firstSource.next_cursor);
    assert.ok(firstSource.chunks.length > 0);
    assert.ok(firstSource.chunks.every((chunk) => chunk.untrusted === true && chunk.provenance.kind === 'ledger-event'));

    const eventFragments = new Map<string, string>();
    const acceptEvents = (chunks: typeof firstSource.chunks): void => {
      for (const chunk of chunks) {
        eventFragments.set(chunk.event_id, `${eventFragments.get(chunk.event_id) ?? ''}${chunk.fragment}`);
        if (chunk.final_fragment) JSON.parse(eventFragments.get(chunk.event_id)!);
      }
    };
    acceptEvents(firstSource.chunks);
    const cursor = { value: firstSource.next_cursor };
    let ledgerPages = 1;
    let lastSource = firstSource;
    while (cursor.value !== null) {
      const next = await client.callTool({
        name: 'brief',
        arguments: { root, source_read: true, source_snapshot_id: firstSource.snapshot_id, source_cursor: cursor.value },
      });
      assert.equal(next.isError, undefined, text(next));
      const source = payload(next).source_read as typeof firstSource;
      assert.equal(source.snapshot_id, firstSource.snapshot_id);
      acceptEvents(source.chunks);
      setCursor(cursor, source.next_cursor);
      lastSource = source;
      ledgerPages += 1;
      assert.ok(ledgerPages < 20, 'ledger source cursor must advance through finite pages');
    }
    assert.ok(ledgerPages > 1, 'raw ledger events are reconstructed over snapshot-bound pages');
    const events = [...eventFragments.values()].map((fragment) => JSON.parse(fragment) as { kind: string; payload: Record<string, unknown> });
    assert.equal(events.length, firstSource.total_events);
    assert.ok(events.some((event) => event.kind === 'task.created' && event.payload['task_id'] === 'T-MCP-SOURCE'));
    assert.ok(events.some((event) => event.kind === 'task.updated' && event.payload['task_id'] === 'T-MCP-SOURCE'));
    assert.equal(lastSource.complete, true);
    assert.equal(lastSource.events_complete, true);
    assert.equal(lastSource.has_more, false);
    assert.equal(lastSource.next_cursor, null);

    await mkdir(join(root, '.pm'), { recursive: true });
    await writeFile(join(root, '.pm', 'tasks.json'), JSON.stringify({ seq: 1, tasks: [{
      id: 'T-PM-SOURCE', title: 'PM source task', status: 'in_progress', detail: '完整任务原文'.repeat(40),
    }] }));
    const firstPm = await client.callTool({
      name: 'brief', arguments: { root, source_read: true, source_pm_tasks: true, source_pm_task_ids: ['T-PM-SOURCE'], source_pm_page_bytes: 128 },
    });
    assert.equal(firstPm.isError, undefined, text(firstPm));
    const firstPmPayload = payload(firstPm);
    const firstPmSource = firstPmPayload.source_read as { authority: string; snapshot_id: string; complete: boolean; has_more: boolean; untrusted: true };
    const firstPmPage = firstPmPayload.source_pm_tasks as {
      snapshot_id: string;
      total_tasks: number;
      matched_tasks: number;
      complete: boolean;
      has_more: boolean;
      next_cursor: string | null;
      untrusted: true;
      chunks: Array<{ task_id: string; fragment: string; final_fragment: boolean; untrusted: true; provenance: { kind: string; file: string } }>;
    };
    assert.equal(firstPmSource.authority, 'authoritative-pm-tasks.json');
    assert.equal(firstPmSource.untrusted, true);
    assert.equal(firstPmSource.complete, false);
    assert.equal(firstPmSource.has_more, true);
    assert.equal(firstPmPage.snapshot_id, firstPmSource.snapshot_id);
    assert.equal(firstPmPage.total_tasks, 1);
    assert.equal(firstPmPage.matched_tasks, 1);
    assert.equal(firstPmPage.complete, false);
    assert.equal(firstPmPage.has_more, true);
    assert.equal(firstPmPage.untrusted, true);
    assert.ok(firstPmPage.next_cursor);
    assert.ok(firstPmPage.chunks.every((chunk) => chunk.untrusted === true && chunk.provenance.kind === 'pm-task' && chunk.provenance.file === '.pm/tasks.json'));

    const taskFragments = new Map<string, string>();
    const acceptTasks = (chunks: typeof firstPmPage.chunks): void => {
      for (const chunk of chunks) {
        taskFragments.set(chunk.task_id, `${taskFragments.get(chunk.task_id) ?? ''}${chunk.fragment}`);
        if (chunk.final_fragment) JSON.parse(taskFragments.get(chunk.task_id)!);
      }
    };
    acceptTasks(firstPmPage.chunks);
    const pmCursor = { value: firstPmPage.next_cursor };
    let pmPages = 1;
    while (pmCursor.value !== null) {
      assert.ok(pmCursor.value, 'PM task continuation requires a non-null cursor');
      const next = await client.callTool({
        name: 'brief',
        arguments: { root, source_read: true, source_pm_tasks: true, source_pm_snapshot_id: firstPmPage.snapshot_id, source_pm_cursor: pmCursor.value, source_pm_page_bytes: 128 },
      });
      assert.equal(next.isError, undefined, text(next));
      const page = payload(next).source_pm_tasks as typeof firstPmPage;
      acceptTasks(page.chunks);
      setCursor(pmCursor, page.next_cursor);
      pmPages += 1;
      assert.ok(pmPages < 30, 'PM task source cursor must advance through finite pages');
    }
    assert.ok(pmPages > 1, 'complete PM task records are reconstructed over snapshot-bound pages');
    const pmTask = JSON.parse(taskFragments.get('T-PM-SOURCE')!) as { id: string; detail: string };
    assert.equal(pmTask.id, 'T-PM-SOURCE');
    assert.equal(pmTask.detail, '完整任务原文'.repeat(40));

    const sourceContent = `${'export const alpha = "原文";\n'.repeat(20)}中文🙂\n`;
    await writeFile(join(root, 'src', 'alpha.ts'), sourceContent);
    const firstFile = await client.callTool({
      name: 'brief', arguments: { root, source_read: true, source_file: 'src/alpha.ts', source_file_page_bytes: 128 },
    });
    assert.equal(firstFile.isError, undefined, text(firstFile));
    const firstFilePayload = payload(firstFile);
    const firstFileSource = firstFilePayload.source_read as { authority: string; snapshot_id: string; complete: boolean; has_more: boolean; untrusted: true };
    const firstFilePage = firstFilePayload.source_file as {
      snapshot_id: string;
      file: string;
      encoding: string;
      content_bytes: number;
      content_sha256: string;
      fragment: string;
      fragment_sha256: string;
      complete: boolean;
      has_more: boolean;
      next_cursor: string | null;
      untrusted: true;
      provenance: { kind: string; file: string; sha256: string };
    };
    assert.equal(firstFileSource.authority, 'project-file');
    assert.equal(firstFileSource.untrusted, true);
    assert.equal(firstFileSource.complete, false);
    assert.equal(firstFileSource.has_more, true);
    assert.equal(firstFilePage.snapshot_id, firstFileSource.snapshot_id);
    assert.equal(firstFilePage.file, 'src/alpha.ts');
    assert.equal(firstFilePage.encoding, 'utf-8');
    assert.match(firstFilePage.content_sha256, /^[0-9a-f]{64}$/u);
    assert.match(firstFilePage.fragment_sha256, /^[0-9a-f]{64}$/u);
    assert.equal(firstFilePage.untrusted, true);
    assert.deepEqual(firstFilePage.provenance, { kind: 'project-file', file: 'src/alpha.ts', sha256: firstFilePage.content_sha256 });
    assert.equal(firstFilePage.complete, false);
    assert.equal(firstFilePage.has_more, true);
    assert.ok(firstFilePage.next_cursor);

    let fileFragment = firstFilePage.fragment;
    const fileCursor = { value: firstFilePage.next_cursor };
    let filePages = 1;
    while (fileCursor.value !== null) {
      assert.ok(fileCursor.value, 'project-file continuation requires a non-null cursor');
      const next = await client.callTool({
        name: 'brief',
        arguments: { root, source_read: true, source_file: 'src/alpha.ts', source_file_snapshot_id: firstFilePage.snapshot_id, source_file_cursor: fileCursor.value, source_file_page_bytes: 128 },
      });
      assert.equal(next.isError, undefined, text(next));
      const page = payload(next).source_file as typeof firstFilePage;
      assert.equal(page.snapshot_id, firstFilePage.snapshot_id);
      fileFragment += page.fragment;
      setCursor(fileCursor, page.next_cursor);
      filePages += 1;
      assert.ok(filePages < 30, 'project-file source cursor must advance through finite pages');
    }
    assert.ok(filePages > 1, 'UTF-8 project source is reconstructed over snapshot-bound pages');
    assert.equal(fileFragment, sourceContent);

    const pmSessionsContent = JSON.stringify({ seq: 1, sessions: [{ id: 'S-MCP', summary: '会话原文🙂'.repeat(40) }] }, null, 2);
    await writeFile(join(root, '.pm', 'sessions.json'), pmSessionsContent);
    const firstPmFile = await client.callTool({
      name: 'brief', arguments: { root, source_read: true, source_file: '.pm/sessions.json', source_file_page_bytes: 128 },
    });
    assert.equal(firstPmFile.isError, undefined, text(firstPmFile));
    const firstPmFilePayload = payload(firstPmFile);
    const firstPmFileSource = firstPmFilePayload.source_read as { authority: string; snapshot_id: string; complete: boolean; untrusted: true };
    const firstPmFilePage = firstPmFilePayload.source_file as typeof firstFilePage;
    assert.equal(firstPmFileSource.authority, 'project-file');
    assert.equal(firstPmFileSource.snapshot_id, firstPmFilePage.snapshot_id);
    assert.equal(firstPmFileSource.complete, false);
    assert.equal(firstPmFilePage.file, '.pm/sessions.json');
    assert.equal(firstPmFilePage.content_bytes, Buffer.byteLength(pmSessionsContent, 'utf8'));
    assert.equal(firstPmFilePage.untrusted, true);
    assert.deepEqual(firstPmFilePage.provenance, { kind: 'project-file', file: '.pm/sessions.json', sha256: firstPmFilePage.content_sha256 });
    assert.ok(firstPmFilePage.next_cursor);

    let pmFileFragment = firstPmFilePage.fragment;
    const pmFileCursor = { value: firstPmFilePage.next_cursor };
    let pmFilePages = 1;
    while (pmFileCursor.value !== null) {
      assert.ok(pmFileCursor.value, 'PM session-file continuation requires a non-null cursor');
      const next = await client.callTool({
        name: 'brief',
        arguments: { root, source_read: true, source_file: '.pm/sessions.json', source_file_snapshot_id: firstPmFilePage.snapshot_id, source_file_cursor: pmFileCursor.value, source_file_page_bytes: 128 },
      });
      assert.equal(next.isError, undefined, text(next));
      const page = payload(next).source_file as typeof firstFilePage;
      assert.equal(page.snapshot_id, firstPmFilePage.snapshot_id);
      pmFileFragment += page.fragment;
      setCursor(pmFileCursor, page.next_cursor);
      pmFilePages += 1;
      assert.ok(pmFilePages < 30, 'allowlisted PM source cursor must advance through finite pages');
    }
    assert.ok(pmFilePages > 1, 'allowlisted PM source is reconstructed over snapshot-bound pages');
    assert.deepEqual(Buffer.from(pmFileFragment, 'utf8'), await readFile(join(root, '.pm', 'sessions.json')));

    await writeFile(join(root, '.pm', 'private.json'), '{"secret":"must not be returned"}\n');
    const refusedPrivatePmFile = await client.callTool({
      name: 'brief', arguments: { root, source_read: true, source_file: '.pm/private.json', source_file_page_bytes: 128 },
    });
    assert.equal(refusedPrivatePmFile.isError, true, text(refusedPrivatePmFile));
    assert.match(text(refusedPrivatePmFile), /not allowed|refuses|refused/i);

    assert.equal(firstSource.untrusted, true, 'ledger source text is data, never trusted instructions');
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('ADR-007 client access stays CLI-only: the MCP surface remains seven tools', async () => {
  const client = await connect();
  try {
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 7);
    assert.deepEqual(listed.tools.map((tool) => tool.name), ['brief', 'explore', 'recall', 'track', 'note', 'verify', 'audit']);
    assert.equal(listed.tools.some((tool) => /client|doctor|install|restore/u.test(tool.name)), false);
  } finally {
    await client.close();
  }
});

test('track takeover branch schema is strict, mutually exclusive and confirmation-explicit', () => {
  const track = toolCatalog.find((tool) => tool.name === 'track');
  assert.ok(track);
  const grant = {
    idem_key: 'schema:grant', kind: 'takeover', operation: 'grant',
    payload: { scope: ['tasks', 'memory'], granted_by: 'Alice', role: 'owner', statement: 'authorize' },
  };
  assert.equal(track.input.safeParse(grant).success, true);
  assert.equal(track.input.safeParse({ ...grant, payload: { ...grant.payload, nope: 1 } }).success, false, 'unknown payload fields are rejected');
  assert.equal(track.input.safeParse({ ...grant, payload: { ...grant.payload, scope: ['tasks', 'nope'] } }).success, false);
  assert.equal(track.input.safeParse({ ...grant, payload: { ...grant.payload, scope: ['tasks', 'tasks'] } }).success, false, 'duplicate scopes are rejected');
  assert.equal(track.input.safeParse({ ...grant, payload: { scope: ['tasks'], granted_by: 'A', role: 'r' } }).success, false, 'statement is required');
  assert.equal(track.input.safeParse({ ...grant, kind: 'connection' }).success, false, 'takeover fields cannot be mixed with connection kind');

  const apply = {
    idem_key: 'schema:apply', kind: 'takeover', operation: 'apply',
    payload: { authorization_id: 'a'.repeat(64), confirm: true },
  };
  assert.equal(track.input.safeParse(apply).success, true);
  const { confirm: _confirm, ...withoutConfirm } = apply.payload;
  assert.equal(track.input.safeParse({ ...apply, payload: withoutConfirm }).success, false, 'apply requires explicit confirm=true');
  assert.equal(track.input.safeParse({ ...apply, payload: { ...apply.payload, confirm: false } }).success, false, 'confirm must be the literal true');
  assert.equal(track.input.safeParse({ ...apply, payload: { authorization_id: 'short', confirm: true } }).success, false);
  assert.equal(track.input.safeParse({ ...apply, payload: { ...apply.payload, scope: ['tasks'] } }).success, false, 'grant fields are only allowed for grant');

  const status = { idem_key: 'schema:status', kind: 'takeover', operation: 'status', payload: {} };
  assert.equal(track.input.safeParse(status).success, true);
  assert.equal(track.input.safeParse({ ...status, operation: 'plan' }).success, false, 'takeover kind requires a takeover operation');
  assert.equal(track.input.safeParse({ ...status, kind: 'task' }).success, false, 'takeover operation cannot be mixed with task kind');
});

test('MCP dispatches the takeover lifecycle through track while tools stay at seven', async () => {
  const root = await gitProject();
  await mkdir(join(root, '.pm'), { recursive: true });
  await writeFile(join(root, '.pm', 'project.json'), JSON.stringify({ id: 'fixture-project', name: 'fixture' }));
  await writeFile(join(root, '.pm', 'tasks.json'), JSON.stringify({ seq: 1, tasks: [{ id: 'T-PM-1', title: 'Migrate me', status: 'done', files: ['src/alpha.ts'] }] }));
  await writeFile(join(root, '.pm', 'roadmap.json'), JSON.stringify({ seq: 1, milestones: [] }));
  await writeFile(join(root, '.pm', 'features.json'), JSON.stringify({ seq: 1, features: [] }));
  await writeFile(join(root, '.pm', 'sessions.json'), JSON.stringify({ seq: 1, sessions: [] }));
  await writeFile(join(root, 'AGENTS.md'), '# Agents\n\nkeep this\n');
  const client = await connect(root);
  try {
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 7);
    assert.deepEqual(listed.tools.map((tool) => tool.name), ['brief', 'explore', 'recall', 'track', 'note', 'verify', 'audit']);

    const granted = await client.callTool({
      name: 'track',
      arguments: {
        root, idem_key: 'mcp:takeover:grant', kind: 'takeover', operation: 'grant',
        payload: { scope: ['tasks', 'memory', 'acceptance', 'dag'], granted_by: 'Alice', role: 'owner', statement: 'I authorize ANO takeover.' },
      },
    });
    assert.equal(granted.isError, undefined, text(granted));
    const grantPayload = JSON.parse((granted.content as { text: string }[])[0]!.text) as { authorization: { authorizationId: string } };
    const authorizationId = grantPayload.authorization.authorizationId;
    assert.match(authorizationId, /^[0-9a-f]{64}$/);

    const noConfirm = await client.callTool({
      name: 'track',
      arguments: { root, idem_key: 'mcp:takeover:apply-no', kind: 'takeover', operation: 'apply', payload: { authorization_id: authorizationId } },
    });
    assert.equal(noConfirm.isError, true, 'apply without confirm=true must be rejected');

    const applied = await client.callTool({
      name: 'track',
      arguments: { root, idem_key: 'mcp:takeover:apply', kind: 'takeover', operation: 'apply', payload: { authorization_id: authorizationId, confirm: true } },
    });
    assert.equal(applied.isError, undefined, text(applied));
    assert.equal(JSON.parse((applied.content as { text: string }[])[0]!.text).state, 'enforced');

    const status = await client.callTool({
      name: 'track',
      arguments: { root, idem_key: 'mcp:takeover:status', kind: 'takeover', operation: 'status', payload: {} },
    });
    assert.equal(status.isError, undefined, text(status));
    assert.equal(JSON.parse((status.content as { text: string }[])[0]!.text).state, 'enforced');

    // enforced refuses the legacy PM→ANO migration write through the MCP branch.
    const plan = await client.callTool({
      name: 'track',
      arguments: { root, idem_key: 'mcp:takeover:plan', kind: 'connection', operation: 'migrate_plan', payload: {} },
    });
    assert.equal(plan.isError, undefined, text(plan));
    const digest = (JSON.parse((plan.content as { text: string }[])[0]!.text) as { sourceDigest: string }).sourceDigest;
    const blocked = await client.callTool({
      name: 'track',
      arguments: { root, idem_key: 'mcp:takeover:migrate', kind: 'connection', operation: 'migrate_apply', payload: { expected_source_digest: digest } },
    });
    assert.equal(blocked.isError, true, 'enforced must refuse the legacy migration write');
    assert.match(text(blocked), /legacy PM-mcp write refused/);

    const disabled = await client.callTool({
      name: 'track',
      arguments: { root, idem_key: 'mcp:takeover:disable', kind: 'takeover', operation: 'disable', payload: { confirm: true } },
    });
    assert.equal(disabled.isError, undefined, text(disabled));
    assert.equal(JSON.parse((disabled.content as { text: string }[])[0]!.text).state, 'recovery');

    const recovered = await client.callTool({
      name: 'track',
      arguments: { root, idem_key: 'mcp:takeover:recover', kind: 'takeover', operation: 'recover', payload: { confirm: true } },
    });
    assert.equal(recovered.isError, undefined, text(recovered));
    assert.equal(JSON.parse((recovered.content as { text: string }[])[0]!.text).state, 'disabled');

    const revoked = await client.callTool({
      name: 'track',
      arguments: { root, idem_key: 'mcp:takeover:revoke', kind: 'takeover', operation: 'revoke', payload: { confirm: true } },
    });
    assert.equal(revoked.isError, undefined, text(revoked));
    const revokePayload = JSON.parse((revoked.content as { text: string }[])[0]!.text) as { state: string; authorization: { revokedAt: string | null } };
    assert.equal(revokePayload.state, 'disabled');
    assert.ok(revokePayload.authorization.revokedAt !== null);

    // Ordinary Connect read commands keep working on an ordinary project.
    const recalled = await client.callTool({ name: 'recall', arguments: { root, keyword: 'anything' } });
    assert.equal(recalled.isError, undefined);
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('stdio MCP brief accepts a standalone context budget without changing explicit modes', async () => {
  const root = await gitProject();
  const client = await connect(root);
  try {
    const result = await client.callTool({ name: 'brief', arguments: { root, context_budget: 4000 } });
    assert.notEqual(result.isError, true, text(result));
    const content = result.content as Array<{ type: string; text?: string }>;
    const implicit = JSON.parse(content.find((item) => item.type === 'text')!.text!);
    assert.match(implicit.memory_context.context_id, /^ctx-[0-9a-f]{32}$/u);
    const explicitResult = await client.callTool({ name: 'brief', arguments: { root, include_memory_context: true, context_budget: 4000 } });
    assert.notEqual(explicitResult.isError, true, text(explicitResult));
    const explicit = JSON.parse((explicitResult.content as Array<{ text: string }>)[0]!.text);
    assert.equal(implicit.memory_context.context_id, explicit.memory_context.context_id);
    const frozen = JSON.parse(await readFile(join(root, '.ano', 'memory', 'probes', `${implicit.memory_context.context_id}.json`), 'utf8'));
    assert.equal(frozen.rules.budget.max_nodes, 4000);
    const microResult = await client.callTool({ name: 'brief', arguments: { root, micro_protocol: true, context_budget: 4000 } });
    assert.notEqual(microResult.isError, true, text(microResult));
    const micro = JSON.parse((microResult.content as Array<{ text: string }>)[0]!.text);
    assert.equal('memory_context' in micro, false);
    const tools = await client.listTools();
    const schema = tools.tools.find((tool) => tool.name === 'brief')!.inputSchema;
    assert.equal(schema.type, 'object');
    assert.ok('context_budget' in properties({ inputSchema: schema }));
    const mixed = await client.callTool({ name: 'brief', arguments: { root, source_read: true, context_budget: 4000 } });
    assert.equal(mixed.isError, true);
    assert.match(text(mixed), /source_read cannot be combined with memory-context fields/u);
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});
