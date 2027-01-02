import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { onCleanup } from '../helpers/cleanup.ts';

test('S4.4 client-matrix module exposes schema, wire-log evaluation, sanitization, and temp git/home guards', async (t) => {
  const mod = (await import('../../scripts/client-matrix.ts')) as {
    CLIENT_REAL_MATRIX_SCHEMA: string;
    INSTALLED_MATRIX_CLIENTS: readonly { readonly clientId: string }[];
    sanitizeDiagnosticText: (input: string) => string;
    parseWireEvents: (ndjson: string) => {
      handshakeOk: boolean;
      protocolVersion: string | null;
      toolsListed: readonly string[];
      toolCalls: Record<string, { called: boolean; ok: boolean; calls: number }>;
      phase2BriefOk: boolean;
      phase2TrackOk: boolean;
    };
    createTempGitFixture: (prefix?: string) => string;
    snapshotPaths: (paths: readonly string[]) => Record<string, { exists: boolean; size: number; mtimeMs: number }>;
    snapshotsEqual: (
      a: Record<string, { exists: boolean; size: number; mtimeMs: number }>,
      b: Record<string, { exists: boolean; size: number; mtimeMs: number }>,
    ) => boolean;
  };

  assert.equal(mod.CLIENT_REAL_MATRIX_SCHEMA, 'ano.client-real-matrix/1');
  assert.equal(mod.INSTALLED_MATRIX_CLIENTS.length, 10, 'must cover all 10 installed clients');

  // Sanitization strips tokens, emails, and all local absolute/UNC/tmp paths before recording any reason.
  const sanitized = mod.sanitizeDiagnosticText(
    'Failed for alice@example.com with Bearer sk-proj-secret1234567890, ghp_abc123456789, D:\\zcode\\resources\\app.cjs, \\\\fileserver\\share\\secret.txt, /tmp/ano-run-123/out.log and /var/folders/ab/cd/tmp.json',
  );
  assert.equal(sanitized.includes('alice@example.com'), false);
  assert.equal(sanitized.includes('sk-proj-secret1234567890'), false);
  assert.equal(sanitized.includes('ghp_abc123456789'), false);
  assert.equal(sanitized.includes('D:\\zcode'), false, 'non-Users Windows drive path must be redacted');
  assert.equal(sanitized.includes('\\\\fileserver\\share'), false, 'UNC path must be redacted');
  assert.equal(sanitized.includes('/tmp/ano-run-123'), false, '/tmp path must be redacted');
  assert.equal(sanitized.includes('/var/folders'), false, '/var/folders path must be redacted');

  // Review I1: wire observer proxy must never read or log tool response text / error messages.
  const extra = mod as unknown as {
    buildWireObserverProxySource?: (a: string, b: string, c: string, d: string) => string;
    formatSafeWireEventLine?: (record: Record<string, unknown>) => string | null;
  };
  assert.equal(typeof extra.buildWireObserverProxySource, 'function', 'buildWireObserverProxySource must be exported');
  const proxySrc = extra.buildWireObserverProxySource!('/repo', '/mcp.js', '/wire.ndjson', '/phase');
  assert.equal(proxySrc.includes('errHint'), false, 'proxy must not capture errHint');
  assert.equal(proxySrc.includes('error?.message'), false, 'proxy must not read msg.error.message');
  assert.equal(proxySrc.includes('result?.content'), false, 'proxy must not read msg.result.content');
  assert.equal(typeof extra.formatSafeWireEventLine, 'function', 'formatSafeWireEventLine must be exported');
  const safeLine = extra.formatSafeWireEventLine!({
    event: 'tools/call',
    toolName: 'verify',
    op: 'task',
    ok: false,
    errorKind: 'tool_error',
    durationMs: 42,
    phase: 'phase1-tools',
    leakedSecret: 'TOP_SECRET_BODY_DO_NOT_PRINT',
  });
  assert.ok(safeLine !== null && safeLine.includes('verify') && safeLine.includes('tool_error'));
  assert.equal(safeLine.includes('TOP_SECRET_BODY_DO_NOT_PRINT'), false, 'stderr formatter must only emit allowlisted fields');

  // Wire log evaluation accurately detects 7 tools + phase2 resume without storing payloads.
  const sampleWire = [
    JSON.stringify({ event: 'initialize', protocolVersion: '2025-03-26', phase: 'phase1-tools' }),
    JSON.stringify({
      event: 'tools/list',
      toolNames: ['brief', 'explore', 'recall', 'track', 'note', 'verify', 'audit'],
      phase: 'phase1-tools',
    }),
    ...['brief', 'explore', 'recall', 'track', 'note', 'verify', 'audit'].map((toolName) =>
      JSON.stringify({ event: 'tools/call', toolName, ok: true, durationMs: 12, phase: 'phase1-tools' }),
    ),
    JSON.stringify({ event: 'tools/call', toolName: 'brief', ok: true, durationMs: 8, phase: 'phase2-resume' }),
    JSON.stringify({ event: 'tools/call', toolName: 'track', ok: true, durationMs: 9, phase: 'phase2-resume' }),
  ].join('\n');
  const parsed = mod.parseWireEvents(sampleWire);
  assert.equal(parsed.handshakeOk, true);
  assert.equal(parsed.protocolVersion, '2025-03-26');
  assert.equal(parsed.toolsListed.length, 7);
  for (const name of ['brief', 'explore', 'recall', 'track', 'note', 'verify', 'audit']) {
    assert.equal(parsed.toolCalls[name]?.ok, true, `${name} must be ok`);
  }
  assert.equal(parsed.phase2BriefOk, true);
  assert.equal(parsed.phase2TrackOk, true);

  // Temp git project creation and home-snapshot guard.
  const repo = mod.createTempGitFixture('ano-s44-unit-');
  onCleanup(t, () => rm(repo, { recursive: true, force: true }));
  assert.equal(existsSync(join(repo, '.git')), true);
  assert.equal(existsSync(join(repo, 'src', 'math.ts')), true);
  assert.equal(existsSync(join(repo, 'test', 'math.test.mjs')), true);

  const probeDir = await mkdtemp(join(tmpdir(), 'ano-s44-snap-'));
  onCleanup(t, () => rm(probeDir, { recursive: true, force: true }));
  const sentinel = join(probeDir, 'user-config.json');
  writeFileSync(sentinel, '{"keep":true}\n', 'utf8');
  const before = mod.snapshotPaths([sentinel]);
  assert.equal(mod.snapshotsEqual(before, mod.snapshotPaths([sentinel])), true);
  writeFileSync(sentinel, '{"keep":false,"extra":1}\n', 'utf8');
  assert.equal(mod.snapshotsEqual(before, mod.snapshotPaths([sentinel])), false);
});

test('S4.4 real evidence artifact (when present) contains no conversation text, emails, or tokens', () => {
  const evidencePath = join(process.cwd(), 'docs', 'evidence', 'client-real-matrix.json');
  if (!existsSync(evidencePath)) return;
  const raw = readFileSync(evidencePath, 'utf8');
  assert.doesNotMatch(raw, /sk-[A-Za-z0-9_-]{12,}/u);
  assert.doesNotMatch(raw, /gh[pou]_[A-Za-z0-9_-]{12,}/u);
  assert.doesNotMatch(raw, /Bearer\s+[A-Za-z0-9._-]{12,}/iu);
  assert.doesNotMatch(raw, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u);
  const parsed = JSON.parse(raw) as {
    schema: string;
    userHomeUnmodified: boolean;
    clients: ReadonlyArray<{ clientId: string; status: string; userHomeUnmodified: boolean }>;
  };
  assert.equal(parsed.schema, 'ano.client-real-matrix/1');
  assert.equal(parsed.clients.length, 10);
  // Every project-scoped or skipped client must leave user home configs unmodified.
  for (const client of parsed.clients) {
    if (client.clientId !== 'codex') {
      assert.equal(client.userHomeUnmodified, true, `${client.clientId} must not modify user home configs`);
    }
  }
  assert.doesNotMatch(raw, /[A-Za-z]:\\Users\\[^\\\s"']+/u, 'must not leak local user profile path');
  assert.doesNotMatch(raw, /[A-Za-z]:\\[^\s"']+/u, 'must not leak any Windows drive absolute path');
  assert.doesNotMatch(raw, /\\\\[^\s"']+/u, 'must not leak UNC paths');
  assert.doesNotMatch(raw, /\/(?:Users|home|tmp|var\/folders|private\/var)\/[^\s"']+/u, 'must not leak Unix temp/home paths');
});
