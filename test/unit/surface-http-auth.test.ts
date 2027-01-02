import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import packageManifest from '../../package.json' with { type: 'json' };
import { assertTlsTransportConfig, HttpTransportConfigError, verifyBearerToken } from '../../src/surface/http-auth.ts';
import { startAnoHttpServer, type HttpMcpServerHandle } from '../../src/surface/http-server.ts';

const tempDirs: string[] = [];
const handles: HttpMcpServerHandle[] = [];

afterEach(async () => {
  while (handles.length > 0) await handles.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function initGitRepo(root: string): void {
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'http-fixture', version: '0.0.1' }));
  writeFileSync(join(root, 'src', 'index.ts'), 'export const ok = true;\n');
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'http@example.invalid'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Http'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

describe('S4-02 TLS/Token auth & optional MCP-over-HTTP/SSE server', () => {
  it('validates bearer tokens in constant time and enforces requireTls config fail-closed', () => {
    assert.equal(verifyBearerToken('Bearer secret-token-123456', 'secret-token-123456'), true);
    assert.equal(verifyBearerToken('Bearer wrong-token-1234567', 'secret-token-123456'), false);
    assert.equal(verifyBearerToken('bearer   secret-token-123456', 'secret-token-123456'), true);
    assert.equal(verifyBearerToken('Bearer\tsecret-token-123456', 'secret-token-123456'), true);
    assert.equal(verifyBearerToken(' Bearer secret-token-123456', 'secret-token-123456'), false);
    assert.equal(verifyBearerToken('Bearer secret-token-123456 ', 'secret-token-123456'), false);
    assert.equal(verifyBearerToken('Bearer secret-token-123456\r\n', 'secret-token-123456'), false);
    assert.equal(verifyBearerToken('\u00a0Bearer secret-token-123456', 'secret-token-123456'), false);
    assert.equal(verifyBearerToken('Bearer secret-token-123456\u00a0', 'secret-token-123456'), false);
    assert.equal(verifyBearerToken('Bearer secret token', 'secret token'), false);
    assert.equal(verifyBearerToken('Bearer', 'secret-token-123456'), false);
    assert.equal(verifyBearerToken('Bearer   ', 'secret-token-123456'), false);
    assert.equal(verifyBearerToken('BearerX secret-token-123456', 'secret-token-123456'), false);
    assert.equal(verifyBearerToken(`Bearer${' '.repeat(50_000)}\n`, 'secret-token-123456'), false);
    assert.equal(verifyBearerToken('Basic abc', 'secret-token-123456'), false);
    assert.equal(verifyBearerToken(undefined, 'secret-token-123456'), false);

    assert.doesNotThrow(() => assertTlsTransportConfig({ requireTls: false }));
    assert.doesNotThrow(() => assertTlsTransportConfig({ requireTls: true, tls: { key: 'k', cert: 'c' } }));
    assert.throws(
      () => assertTlsTransportConfig({ requireTls: true }),
      (err: unknown) => err instanceof HttpTransportConfigError && err.code === 'TLS_CONFIG_INVALID',
    );
  });

  it('rejects unauthorized requests with 401 and serves authenticated MCP JSON-RPC + SSE over loopback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-s4-http-'));
    tempDirs.push(root);
    initGitRepo(root);

    const authSecret = randomBytes(16).toString('hex');
    await assert.rejects(() => startAnoHttpServer({ root, authToken: 'short' }), /16 characters/);
    await assert.rejects(() => startAnoHttpServer({ root, host: '0.0.0.0', authToken: authSecret }), /non-loopback/);
    await assert.rejects(
      () => startAnoHttpServer({ root, host: '0.0.0.0', allowRemote: true, authToken: authSecret }),
      /without TLS/u,
    );

    const server = await startAnoHttpServer({ root, authToken: authSecret, maxBodyBytes: 4096 });
    handles.push(server);

    const health = await fetch(`${server.url}/health`);
    assert.equal(health.status, 200);

    // Unauthenticated and wrong-token calls return 401
    assert.equal((await fetch(`${server.url}/mcp`, { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await fetch(`${server.url}/sse`, { headers: { authorization: 'Bearer invalid-0000000000000000' } })).status, 401);

    // Authenticated tools/list & tools/call work
    const headers = {
      authorization: `Bearer ${authSecret}`,
      'content-type': 'application/json',
    };
    const initRes = await fetch(`${server.url}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    assert.equal(initRes.status, 200);
    const initJson = (await initRes.json()) as { result: { serverInfo: { name: string; version: string } } };
    assert.equal(initJson.result.serverInfo.name, 'ano-http');
    assert.equal(initJson.result.serverInfo.version, packageManifest.version);

    const listRes = await fetch(`${server.url}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    assert.equal(listJson.result.tools.length, 7);

    const noteRes = await fetch(`${server.url}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'note',
          arguments: { kind: 'memory', text: 'HTTP authenticated note', anchor: { file: 'src/index.ts' }, idem_key: 'http-note-1' },
        },
      }),
    });
    assert.equal(noteRes.status, 200);
    const noteJson = (await noteRes.json()) as { result: { content: Array<{ text: string }> } };
    assert.match(noteJson.result.content[0]!.text, /"status":"recorded"/);

    // SSE handshake returns endpoint event
    const sseController = new AbortController();
    const sseRes = await fetch(`${server.url}/sse`, {
      headers: { authorization: `Bearer ${authSecret}` },
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const chunk = await reader.read();
    const sseText = new TextDecoder().decode(chunk.value);
    assert.match(sseText, /event: endpoint\ndata: \/messages\?sessionId=/);
    const sessionMatch = /sessionId=([a-z0-9-]+)/i.exec(sseText);
    assert.ok(sessionMatch);

    // Dispatch brief via SSE /messages?sessionId=...
    const briefMsgRes = await fetch(`${server.url}/messages?sessionId=${sessionMatch[1]!}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'brief', arguments: { micro_protocol: true } },
      }),
    });
    assert.equal(briefMsgRes.status, 200);
    const sseMsgChunk = await reader.read();
    assert.match(new TextDecoder().decode(sseMsgChunk.value), /event: message/);
    sseController.abort();

    // Exercise recall, explore, track, audit & unsupported tool dispatch error
    for (const [id, name, args] of [
      [6, 'recall', { keyword: 'HTTP' }],
      [7, 'explore', { query: 'ok' }],
      [8, 'track', { kind: 'task', operation: 'create', payload: { task_id: 'T-HTTP-1', declared_files: ['src/index.ts'] }, idem_key: 'http-t1' }],
      [9, 'track', { kind: 'task', operation: 'update', payload: { task_id: 'T-HTTP-1', status: 'in_progress' }, idem_key: 'http-t1-upd' }],
      [10, 'audit', { scope: 'drift' }],
    ] as const) {
      const r = await fetch(`${server.url}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      });
      assert.equal(r.status, 200);
    }

    const unsupported = await fetch(`${server.url}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } }),
    });
    assert.equal(unsupported.status, 200);
    assert.match(await unsupported.text(), /Unsupported HTTP MCP dispatch/);

    // Non-object JSON-RPC, unknown method / route, invalid JSON & oversized payload fail closed
    assert.equal((await fetch(`${server.url}/mcp`, { method: 'POST', headers, body: '[]' })).status, 400);
    const badJson = await fetch(`${server.url}/mcp`, { method: 'POST', headers, body: '{bad' });
    assert.equal(badJson.status, 400);
    const badMethod = await fetch(`${server.url}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'unknown/method' }),
    });
    assert.equal(badMethod.status, 404);
    assert.equal((await fetch(`${server.url}/unknown-path`, { headers })).status, 404);
    const tooLarge = await fetch(`${server.url}/mcp`, {
      method: 'POST',
      headers,
      body: 'x'.repeat(5000),
    });
    assert.equal(tooLarge.status, 413);
  });
});
