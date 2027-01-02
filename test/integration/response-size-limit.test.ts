import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCli } from '../../src/surface/cli.ts';
import { startAnoHttpServer } from '../../src/surface/http-server.ts';
import { RESPONSE_LIMIT_BYTES } from '../../src/surface/response-bounds.ts';
import { onCleanup } from '../helpers/cleanup.ts';
import { connectClient, LARGE, largeProject } from '../helpers/large-project.ts';

/** ADR-018: no MCP tool returns more than 32 KB by default. Measured on the whole serialized result. */
const LIMIT = 32 * 1024;
const payloadOf = (result: unknown): Record<string, unknown> => JSON.parse(
  (result as { content: Array<{ text: string }> }).content[0]!.text,
) as Record<string, unknown>;

test('all seven MCP tools stay within 32 KB on a large project, rank by relevance, and paginate cleanly', async (t: TestContext) => {
  const { root, noteIds } = await largeProject(t);
  // Add a quote-heavy file so default source_file reads exercise JSON-in-JSON escaping shrinkage.
  const quoteHeavy = `${'"quoted\\line"\n'.repeat(1_800)}`;
  await writeFile(join(root, 'quote-heavy.txt'), quoteHeavy, 'utf8');

  const client = await connectClient(t, root);
  const calls: readonly (readonly [string, string, Record<string, unknown>])[] = [
    ['track', 'connect', { kind: 'connection', operation: 'connect', payload: {}, idem_key: 'large:connect' }],
    ['brief', 'default', {}],
    ['brief', 'memory context', { include_memory_context: true }],
    ['brief', 'ledger source page', { source_read: true }],
    ['brief', 'all ledger events', { source_read: true, source_all_events: true }],
    ['brief', 'file source page', { source_read: true, source_file: 'package-lock.json' }],
    ['brief', 'quote-heavy source page', { source_read: true, source_file: 'quote-heavy.txt' }],
    ['explore', 'broad query', { query: 'record' }],
    ['explore', 'large budget', { query: 'record', budget: 5_000 }],
    ['recall', 'records', { record_ids: noteIds }],
    ['recall', 'connected', { source: 'connected', query: 'imported', limit: 100 }],
    ['track', 'export', { kind: 'connection', operation: 'export', payload: {}, idem_key: 'large:export' }],
    ['track', 'migrate plan', { kind: 'connection', operation: 'migrate_plan', payload: {}, idem_key: 'large:plan' }],
    ['note', 'huge note', { kind: 'memory', text: 'z'.repeat(LARGE.hugeNoteChars), anchor: { file: 'src/shared.ts' }, idem_key: 'large:note' }],
    ['verify', 'task', { scope: 'task', task_id: 'T-VERIFY', argv: [process.execPath, '--test', 'test/shared.test.ts'], test_files: ['test/shared.test.ts'], idem_key: 'large:verify' }],
    ['audit', 'license', { scope: 'license', idem_key: 'large:audit' }],
  ];
  const results = new Map<string, Record<string, unknown>>();
  const over: string[] = [];
  for (const [name, label, args] of calls) {
    const result = await client.callTool({ name, arguments: { root, ...args } });
    assert.equal(result.isError, undefined, `${name} ${label}: ${JSON.stringify(result).slice(0, 500)}`);
    const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    t.diagnostic(`${name} (${label}): ${bytes} bytes`);
    if (bytes > LIMIT) over.push(`${name} (${label}) ${bytes}`);
    results.set(`${name}:${label}`, payloadOf(result));
  }
  assert.deepEqual(over, [], `responses above ${LIMIT} bytes`);

  // 1. brief keeps in_progress task first, preserves memory_context, and points at source_read.
  const briefDefault = results.get('brief:default')!;
  assert.equal((briefDefault.tasks as Array<{ id: string }>)[0]?.id, 'T-VERIFY');
  assert.ok(Array.isArray(briefDefault.truncated) && (briefDefault.truncated as string[]).length > 0);
  const briefMem = results.get('brief:memory context')!;
  const memoryContext = briefMem.memory_context as { available?: boolean; context_id?: string } | undefined;
  assert.equal(memoryContext?.available, true);
  assert.match(memoryContext?.context_id ?? '', /^ctx-[0-9a-f]{32}$/u);

  // 2. explore ranks exact/shorter matches first, keeps direct files first in impact, and paginates via both source_response and offset.
  const exploreExact = await client.callTool({ name: 'explore', arguments: { root, query: 'sharedRecord' } });
  assert.equal(exploreExact.isError, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(exploreExact), 'utf8') <= LIMIT);
  const exploreExactData = payloadOf(exploreExact);
  assert.equal((exploreExactData.symbols as Array<{ name: string }>)[0]?.name, 'sharedRecord');
  assert.equal((exploreExactData.impact as string[])[0], 'src/shared.ts');

  const exploreBroad = results.get('explore:broad query')!;
  const exploreTrunc = exploreBroad.response_truncated as {
    limit_bytes: number; full_bytes: number; response_id: string;
    sections: Array<{ path: string; shown: number; total: number; unit: string }>;
    next_page: { tool: string; arguments: Record<string, unknown> };
  };
  assert.equal(exploreTrunc.limit_bytes, RESPONSE_LIMIT_BYTES);
  assert.ok(exploreTrunc.full_bytes > LIMIT);
  assert.ok(exploreTrunc.sections.length > 0);
  assert.equal(exploreTrunc.next_page.tool, 'brief');

  // Offset paging on explore returns the next non-overlapping slice of matches.
  const page1 = payloadOf(await client.callTool({ name: 'explore', arguments: { root, query: 'record', budget: 5, offset: 0 } }));
  const page2 = payloadOf(await client.callTool({ name: 'explore', arguments: { root, query: 'record', budget: 5, offset: 5 } }));
  const ids1 = new Set((page1.symbols as Array<{ id: string }>).map((s) => s.id));
  const ids2 = (page2.symbols as Array<{ id: string }>).map((s) => s.id);
  assert.equal(ids1.size, 5);
  assert.equal(ids2.length, 5);
  assert.ok(ids2.every((id) => !ids1.has(id)), 'explore offset pages must not repeat earlier symbols');

  // 3. note truncation reports /note/text and next_page reconstructs the exact 100,000-character body.
  const hugeNote = results.get('note:huge note')!;
  const noteTrunc = hugeNote.response_truncated as {
    response_id: string;
    sections: Array<{ path: string; shown: number; total: number; unit: string }>;
    next_page: { tool: string; arguments: Record<string, unknown> };
  };
  assert.equal(noteTrunc.sections[0]?.path, '/note/text');
  assert.equal(noteTrunc.sections[0]?.total, LARGE.hugeNoteChars);
  let rebuilt = ((hugeNote.note as { text: string }).text).slice(0, noteTrunc.sections[0]!.shown);
  let nextArgs: Record<string, unknown> | undefined = noteTrunc.next_page.arguments;
  let notePages = 0;
  while (nextArgs !== undefined) {
    const pageResult = await client.callTool({ name: 'brief', arguments: nextArgs });
    assert.equal(pageResult.isError, undefined, JSON.stringify(pageResult));
    assert.ok(Buffer.byteLength(JSON.stringify(pageResult), 'utf8') <= LIMIT);
    const page = payloadOf(pageResult).source_response as { text: string; complete: boolean; next_page?: { arguments: Record<string, unknown> } };
    rebuilt += page.text;
    nextArgs = page.complete ? undefined : page.next_page?.arguments;
    notePages += 1;
    assert.ok(notePages < 10);
  }
  assert.equal(rebuilt.length, LARGE.hugeNoteChars);
  assert.equal(rebuilt, 'z'.repeat(LARGE.hugeNoteChars));

  // 4. audit ranks high-severity findings first, reports /findings, and paginates all remaining findings within 32 KB per page.
  const auditPayload = results.get('audit:license')!;
  const shownFindings = auditPayload.findings as Array<{ severity: string; message: string }>;
  assert.equal(shownFindings[0]?.severity, 'high', 'highest-severity findings must appear first before truncation');
  assert.match(shownFindings[0]?.message ?? '', /zzz-strong-copyleft/u);
  const auditTrunc = auditPayload.response_truncated as {
    sections: Array<{ path: string; shown: number; total: number; unit: string }>;
    next_page: { arguments: Record<string, unknown> };
  };
  const findingsCut = auditTrunc.sections.find((s) => s.path === '/findings');
  assert.ok(findingsCut && findingsCut.total >= LARGE.packages);
  let collectedFindings = (auditPayload.findings as unknown[]).length;
  assert.equal(collectedFindings, findingsCut.shown);
  let auditNext: Record<string, unknown> | undefined = auditTrunc.next_page.arguments;
  let auditPages = 0;
  while (auditNext !== undefined) {
    const pageResult = await client.callTool({ name: 'brief', arguments: auditNext });
    assert.equal(pageResult.isError, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(pageResult), 'utf8') <= LIMIT);
    const page = payloadOf(pageResult).source_response as { items: unknown[]; complete: boolean; next_page?: { arguments: Record<string, unknown> } };
    collectedFindings += page.items.length;
    auditNext = page.complete ? undefined : page.next_page?.arguments;
    auditPages += 1;
    assert.ok(auditPages < 40);
  }
  assert.equal(collectedFindings, findingsCut.total);

  // 5. Quote-heavy source_file keeps exact UTF-8 fragments, SHA-256 and cursors intact while staying <= 32 KB.
  const firstQuote = results.get('brief:quote-heavy source page')!.source_file as {
    snapshot_id: string; content_sha256: string; fragment: string; complete: boolean; next_cursor: string | null;
  };
  let reconstructedFile = firstQuote.fragment;
  let fileCursor = firstQuote.next_cursor;
  let filePages = 1;
  while (fileCursor !== null) {
    const nextFileRes = await client.callTool({
      name: 'brief',
      arguments: { root, source_read: true, source_file: 'quote-heavy.txt', source_file_snapshot_id: firstQuote.snapshot_id, source_file_cursor: fileCursor },
    });
    assert.equal(nextFileRes.isError, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(nextFileRes), 'utf8') <= LIMIT);
    const nextFile = payloadOf(nextFileRes).source_file as typeof firstQuote;
    reconstructedFile += nextFile.fragment;
    fileCursor = nextFile.next_cursor;
    filePages += 1;
    assert.ok(filePages < 20);
  }
  assert.equal(createHash('sha256').update(reconstructedFile, 'utf8').digest('hex'), firstQuote.content_sha256);
  assert.equal(reconstructedFile, quoteHeavy);

  // 6. recall(record_ids) keeps caller-requested order.
  const reversedSubset = [noteIds[5]!, noteIds[1]!, noteIds[0]!];
  const orderedRecall = payloadOf(await client.callTool({ name: 'recall', arguments: { root, record_ids: reversedSubset } }));
  assert.deepEqual((orderedRecall.records as Array<{ id: string }>).map((record) => record.id), reversedSubset);
});

test('CLI defaults to 32 KB output, offers --full for the complete result, and HTTP MCP matches the 32 KB cap', async (t: TestContext) => {
  const { root } = await largeProject(t);

  const boundedExplore = await runCli(['explore', 'record', '--root', root]);
  assert.equal(boundedExplore.code, 0);
  assert.ok(Buffer.byteLength(boundedExplore.output, 'utf8') <= LIMIT, `CLI explore default was ${Buffer.byteLength(boundedExplore.output, 'utf8')} bytes`);
  const parsedBounded = JSON.parse(boundedExplore.output) as Record<string, unknown>;
  assert.ok(parsedBounded.response_truncated);

  const fullExplore = await runCli(['explore', 'record', '--full', '--root', root]);
  assert.equal(fullExplore.code, 0);
  assert.ok(Buffer.byteLength(fullExplore.output, 'utf8') > LIMIT, 'CLI explore --full must return the full untruncated payload');
  assert.equal('response_truncated' in (JSON.parse(fullExplore.output) as Record<string, unknown>), false);

  const pagedExplore = await runCli(['explore', 'record', '--budget', '3', '--offset', '3', '--root', root]);
  assert.equal(pagedExplore.code, 0);
  const parsedPaged = JSON.parse(pagedExplore.output) as { symbols: unknown[]; pagination: { offset: number; shown: number } };
  assert.equal(parsedPaged.symbols.length, 3);
  assert.equal(parsedPaged.pagination.offset, 3);

  const badExplore = await runCli(['explore', 'record', '--offset', '-1', '--root', root]);
  assert.equal(badExplore.code, 2);

  const boundedAudit = await runCli(['audit', 'license', '--root', root]);
  assert.equal(boundedAudit.code, 0);
  assert.ok(Buffer.byteLength(boundedAudit.output, 'utf8') <= LIMIT);
  const fullAudit = await runCli(['audit', 'license', '--full', '--root', root]);
  assert.equal(fullAudit.code, 0);
  assert.ok(Buffer.byteLength(fullAudit.output, 'utf8') > LIMIT);

  const boundedBrief = await runCli(['brief', '--root', root]);
  assert.equal(boundedBrief.code, 0);
  assert.ok(Buffer.byteLength(boundedBrief.output, 'utf8') <= LIMIT);
  const fullBrief = await runCli(['brief', '--full', '--root', root]);
  assert.equal(fullBrief.code, 0);
  assert.ok(Buffer.byteLength(fullBrief.output, 'utf8') > LIMIT);

  // HTTP MCP enforces the same 32 KB limit and supports source_response paging.
  const token = 's3-http-response-size-token';
  const httpServer = await startAnoHttpServer({ root, authToken: token });
  onCleanup(t, () => httpServer.close());
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const rpc = async (id: number, name: string, args: Record<string, unknown>) => {
    const res = await fetch(`${httpServer.url}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as { result: { content: Array<{ text: string }> } };
  };
  const httpExplore = await rpc(1, 'explore', { query: 'record' });
  assert.ok(Buffer.byteLength(JSON.stringify(httpExplore.result), 'utf8') <= LIMIT);
  const httpExploreBody = JSON.parse(httpExplore.result.content[0]!.text) as {
    response_truncated: { next_page: { arguments: Record<string, unknown> } };
  };
  const httpNext = await rpc(2, 'brief', httpExploreBody.response_truncated.next_page.arguments);
  assert.ok(Buffer.byteLength(JSON.stringify(httpNext.result), 'utf8') <= LIMIT);
  const httpPage = JSON.parse(httpNext.result.content[0]!.text) as { source_response: { returned: number } };
  assert.ok(httpPage.source_response.returned > 0);
});
