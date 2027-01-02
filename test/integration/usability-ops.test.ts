import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { runCli } from '../../src/surface/cli.ts';
import { brief, note, trackTask } from '../../src/surface/service.ts';
import { onCleanup } from '../helpers/cleanup.ts';

const mcpEntry = fileURLToPath(new URL('../../src/surface/mcp.ts', import.meta.url));
const cliEntry = fileURLToPath(new URL('../../src/surface/cli.ts', import.meta.url));

function git(root: string, args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  return spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
}

async function makeGitRepo(t: TestContext, prefix: string, files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  onCleanup(t, () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [relativePath, content] of Object.entries(files)) {
    const absolute = join(root, ...relativePath.split('/'));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content, 'utf8');
  }
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 'ano@localhost'], ['config', 'user.name', 'ano'], ['add', '.'], ['commit', '-qm', 'base']]) {
    const res = git(root, args);
    assert.equal(res.status, 0, res.stderr || res.stdout);
  }
  return root;
}

test('.ano/.gitignore is written on first .ano/ creation, ignores caches, keeps ledger, and preserves existing file', async (t: TestContext) => {
  const root = await makeGitRepo(t, 'ano-gitignore-fresh-', {
    'package.json': JSON.stringify({ name: 'gitignore-fixture', private: true, type: 'module' }),
    'src/app.ts': 'export const value = 1;\n',
  });
  assert.equal(existsSync(join(root, '.ano')), false);

  await brief(root);
  const gitignorePath = join(root, '.ano', '.gitignore');
  assert.equal(existsSync(gitignorePath), true, '.ano/.gitignore must be created on first .ano/ creation');

  // Verify real git check-ignore behavior: caches/probes/locks ignored, ledger & config kept.
  assert.equal(git(root, ['check-ignore', '-q', '.ano/cache/graph.db']).status, 0, 'cache/graph.db must be ignored');
  assert.equal(git(root, ['check-ignore', '-q', '.ano/cache/views.db']).status, 0, 'cache/views.db must be ignored');
  assert.equal(git(root, ['check-ignore', '-q', '.ano/cache/.views.lock']).status, 0, '.views.lock must be ignored');
  assert.equal(git(root, ['check-ignore', '-q', '.ano/memory/probes/ctx-123.json']).status, 0, 'memory/probes/ must be ignored');
  assert.equal(git(root, ['check-ignore', '-q', '.ano/ledger/0001.jsonl']).status, 1, 'ledger segments must NOT be ignored');
  assert.equal(git(root, ['check-ignore', '-q', '.ano/config.json']).status, 1, 'config.json must NOT be ignored');

  // Existing .ano/.gitignore must never be overwritten or modified.
  const custom = '# user custom rules\ncache/\nmy-custom-temp/\n';
  await writeFile(gitignorePath, custom, 'utf8');
  await brief(root);
  await trackTask(root, { id: 'T-GI', title: 'Keep custom gitignore', files: ['src/app.ts'] }, 'gi:task:1');
  await note(root, { idem_key: 'gi:note:1', kind: 'memory', text: 'keep gitignore', anchor: { file: 'src/app.ts' } });
  assert.equal(await readFile(gitignorePath, 'utf8'), custom);

  // Pre-existing .ano/.gitignore before first ANO tool call is also preserved.
  const preRoot = await makeGitRepo(t, 'ano-gitignore-pre-', {
    'package.json': JSON.stringify({ name: 'gitignore-pre', private: true, type: 'module' }),
    'src/app.ts': 'export const value = 2;\n',
    '.ano/.gitignore': '# pre-existing\ncache/\n',
  });
  await brief(preRoot);
  assert.equal(await readFile(join(preRoot, '.ano', '.gitignore'), 'utf8'), '# pre-existing\ncache/\n');
});

test('ANO_LOG=debug writes structured debug logs strictly to stderr without corrupting stdio MCP or CLI stdout', async (t: TestContext) => {
  const root = await makeGitRepo(t, 'ano-debug-log-', {
    '.gitignore': '.ano/\n',
    'package.json': JSON.stringify({ name: 'debug-log-fixture', private: true, type: 'module' }),
    'src/app.ts': 'export const ok = true;\n',
  });

  // 1. Real stdio MCP server with ANO_LOG=debug: JSON-RPC stays intact and stderr carries debug lines.
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpEntry],
    env: { ...process.env, ANO_ROOT: root, ANO_LOG: 'debug', NODE_NO_WARNINGS: '1' },
    stderr: 'pipe',
  });
  const stderrChunks: string[] = [];
  transport.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')));
  const client = new Client({ name: 'ano-debug-test', version: '1.0.0' });
  await client.connect(transport);
  onCleanup(t, async () => { await client.close(); });

  const listed = await client.listTools();
  assert.equal(listed.tools.length, 7);
  const briefed = await client.callTool({ name: 'brief', arguments: { root } });
  assert.equal(briefed.isError, undefined, JSON.stringify(briefed));
  const parsedBrief = JSON.parse((briefed.content as Array<{ text: string }>)[0]!.text) as { phase: string };
  assert.equal(parsedBrief.phase, 'P7');

  const stderrText = stderrChunks.join('');
  assert.match(stderrText, /\[ano:debug\]/u, `expected [ano:debug] on stderr, got: ${stderrText}`);
  assert.match(stderrText, /"tool":"brief"/u);

  // 2. Real CLI subprocess with ANO_LOG=debug: stdout remains pure JSON and stderr has debug logs.
  const cliProc = spawnSync(process.execPath, [cliEntry, 'brief', '--root', root], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ANO_LOG: 'debug', NODE_NO_WARNINGS: '1' },
  });
  assert.equal(cliProc.status, 0, cliProc.stderr);
  const cliJson = JSON.parse(cliProc.stdout) as { phase: string };
  assert.equal(cliJson.phase, 'P7');
  assert.match(cliProc.stderr, /\[ano:debug\]/u);

  // 3. Without ANO_LOG=debug: stderr has zero [ano:debug] lines.
  const quietEnv: NodeJS.ProcessEnv = { ...process.env, NODE_NO_WARNINGS: '1' };
  delete quietEnv['ANO_LOG'];
  const quietProc = spawnSync(process.execPath, [cliEntry, 'brief', '--root', root], {
    encoding: 'utf8',
    windowsHide: true,
    env: quietEnv,
  });
  assert.equal(quietProc.status, 0, quietProc.stderr);
  assert.doesNotMatch(quietProc.stderr, /\[ano:debug\]/u);
});

test('ano doctor --bundle lists included items before generating and strips paths, content, and secrets by default', async (t: TestContext) => {
  const secretTitle = 'TOP_SECRET_TASK_TITLE_XYZ';
  const secretNote = 'CONFIDENTIAL_NOTE_BODY_ABC';
  const secretCode = 'PROPRIETARY_ALGORITHM_BODY_789';
  const secretToken = 'sk-bundle-secret-token-55555';

  const root = await makeGitRepo(t, 'ano-bundle-proj-', {
    '.gitignore': '.ano/\n',
    'package.json': JSON.stringify({ name: 'bundle-fixture', private: true, type: 'module' }),
    'src/secret-logic.ts': `export const logic = ${JSON.stringify(secretCode)};\n`,
  });
  await trackTask(root, { id: 'T-BUNDLE', title: secretTitle, files: ['src/secret-logic.ts'] }, 'bundle:task:1');
  await note(root, { idem_key: 'bundle:note:1', kind: 'decision', text: secretNote, anchor: { file: 'src/secret-logic.ts' } });

  const home = await mkdtemp(join(tmpdir(), 'ano-bundle-home-'));
  onCleanup(t, () => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await writeFile(join(home, '.claude.json'), JSON.stringify({
    mcpServers: {
      ano: {
        command: 'node',
        args: [join(root, 'dist', 'surface', 'mcp.js')],
        env: { ANTHROPIC_API_KEY: secretToken },
      },
    },
  }), 'utf8');

  // 1. --dry-run lists included/excluded sections before generating, writes nothing, and leaks no local paths.
  const outPath = join(home, 'nested', 'diag-bundle.json');
  const dryRun = await runCli(['doctor', '--bundle', '--dry-run', '--out', outPath, '--root', root, '--home', home]);
  assert.equal(dryRun.code, 0, dryRun.output);
  assert.equal(existsSync(outPath), false, '--dry-run must not write the bundle file');
  const dryParsed = JSON.parse(dryRun.output) as { included: unknown[]; excluded: string[]; dryRun: boolean; output: string };
  assert.equal(dryParsed.dryRun, true);
  assert.equal(dryParsed.output, '<OUTPUT>');
  assert.ok(Array.isArray(dryParsed.included) && dryParsed.included.length >= 4);
  assert.ok(dryParsed.excluded.length >= 3);

  // 2. Default --bundle lists included items first and produces a redacted diagnostic bundle.
  const inline = await runCli(['doctor', '--bundle', '--root', root, '--home', home]);
  assert.equal(inline.code, 0, inline.output);
  const keys = Object.keys(JSON.parse(inline.output) as Record<string, unknown>);
  assert.ok(keys.indexOf('included') >= 0 && keys.indexOf('bundle') > keys.indexOf('included'), 'included manifest must appear before bundle payload');
  const inlineParsed = JSON.parse(inline.output) as {
    schema: string;
    included: Array<{ section: string; description: string }>;
    redaction: { paths: string; content: string; secrets: string };
    bundle: { package: { version: string }; node: { version: string }; project: { gitWorkTree: boolean; ledgerSegments: number }; checks: Array<{ id: string; detail: string }>; tools: { count: number } };
  };
  assert.equal(inlineParsed.schema, 'ano.doctor-bundle.v1');
  assert.equal(inlineParsed.redaction.paths, 'removed');
  assert.equal(inlineParsed.redaction.content, 'excluded');
  assert.equal(inlineParsed.redaction.secrets, 'removed');
  assert.equal(inlineParsed.bundle.project.gitWorkTree, true);
  assert.ok(inlineParsed.bundle.project.ledgerSegments >= 1);
  assert.equal(inlineParsed.bundle.tools.count, 7);

  // 3. --out writes the redacted bundle file safely and prints only redacted manifest on stdout.
  const written = await runCli(['doctor', '--bundle', '--out', outPath, '--root', root, '--home', home]);
  assert.equal(written.code, 0, written.output);
  assert.equal(existsSync(outPath), true);
  const writtenParsed = JSON.parse(written.output) as { written: boolean; output: string };
  assert.equal(writtenParsed.written, true);
  assert.equal(writtenParsed.output, '<OUTPUT>');
  const fileText = await readFile(outPath, 'utf8');

  // Every stdout output (dryRun, inline, written) and the written file must not leak local paths, folder names, content, or secrets.
  const forbiddenValues = [
    root,
    root.replaceAll('\\', '/'),
    basename(root),
    home,
    home.replaceAll('\\', '/'),
    basename(home),
    outPath,
    outPath.replaceAll('\\', '/'),
    secretTitle,
    secretNote,
    secretCode,
    secretToken,
  ];
  for (const [label, payload] of [
    ['dryRun.output', dryRun.output],
    ['inline.output', inline.output],
    ['written.output', written.output],
    ['fileText', fileText],
  ] as const) {
    for (const forbidden of forbiddenValues) {
      assert.equal(payload.includes(forbidden), false, `${label} leaked sensitive value: ${forbidden}`);
    }
  }

  // 4. --out refuses overwriting an existing file without truncating it.
  const existingTarget = join(home, 'keep-me.json');
  const sentinel = '{"keep":"untouched"}\n';
  await writeFile(existingTarget, sentinel, 'utf8');
  const overwriteAttempt = await runCli(['doctor', '--bundle', '--out', existingTarget, '--root', root, '--home', home]);
  assert.equal(overwriteAttempt.code, 1);
  assert.match(overwriteAttempt.output, /overwrite/iu);
  assert.equal(await readFile(existingTarget, 'utf8'), sentinel);

  // 5. --out refuses symlinked parent directory (and symlinked file target when supported), leaving victim untouched.
  const victimDir = await mkdtemp(join(tmpdir(), 'ano-bundle-victim-'));
  onCleanup(t, () => rm(victimDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const victimFile = join(victimDir, 'victim.txt');
  await writeFile(victimFile, 'VICTIM_ORIGINAL_BYTES', 'utf8');

  const linkDir = join(home, 'linked-out-dir');
  symlinkSync(victimDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  const dirLinkAttempt = await runCli(['doctor', '--bundle', '--out', join(linkDir, 'sub', 'bundle.json'), '--root', root, '--home', home]);
  assert.equal(dirLinkAttempt.code, 1);
  assert.match(dirLinkAttempt.output, /symlink/iu);
  assert.equal(existsSync(join(victimDir, 'sub', 'bundle.json')), false);

  const fileLink = join(home, 'linked-bundle.json');
  let fileLinkCreated = false;
  try {
    symlinkSync(victimFile, fileLink, 'file');
    fileLinkCreated = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
  }
  if (fileLinkCreated) {
    const fileLinkAttempt = await runCli(['doctor', '--bundle', '--out', fileLink, '--root', root, '--home', home]);
    assert.equal(fileLinkAttempt.code, 1);
    assert.match(fileLinkAttempt.output, /symlink/iu);
    assert.equal(await readFile(victimFile, 'utf8'), 'VICTIM_ORIGINAL_BYTES');
  }
});
