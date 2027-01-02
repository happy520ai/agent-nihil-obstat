import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCli } from '../../src/surface/cli.ts';
import { doctor, type DoctorDiagnostic } from '../../src/surface/doctor.ts';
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

async function makeGitRepo(t: TestContext, prefix: string, files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  onCleanup(t, () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await writeFiles(root, files);
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 'ano@localhost'], ['config', 'user.name', 'ano'], ['add', '.'], ['commit', '-qm', 'base']]) {
    git(root, args);
  }
  return root;
}

async function makeTempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onCleanup(t, () => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

test('ano doctor detects hardcoded ANO_ROOT/cwd, version mismatch, dirty dev checkout, and uninstalled plugins without leaking secrets', async (t: TestContext) => {
  const projectA = await makeGitRepo(t, 'ano-doc-proj-a-', {
    'package.json': JSON.stringify({ name: 'project-a', version: '1.0.0' }),
    'src/index.ts': 'export const a = 1;\n',
  });
  const projectB = await makeGitRepo(t, 'ano-doc-proj-b-', {
    'package.json': JSON.stringify({ name: 'project-b', version: '1.0.0' }),
    'src/index.ts': 'export const b = 2;\n',
  });
  // Clean ANO install v0.1.0 (not a git checkout).
  const anoV010 = await makeTempDir(t, 'ano-install-010-');
  await writeFiles(anoV010, {
    'package.json': JSON.stringify({ name: 'agent-nihil-obstat', version: '0.1.0' }),
    'dist/surface/mcp.js': '// mcp 0.1.0\n',
  });
  // Dirty ANO dev checkout v0.1.1 (has uncommitted modification).
  const anoDirtyDev = await makeGitRepo(t, 'ano-dev-dirty-011-', {
    'package.json': JSON.stringify({ name: 'agent-nihil-obstat', version: '0.1.1' }),
    'dist/surface/mcp.js': '// mcp 0.1.1\n',
    'src/surface/mcp.ts': '// source\n',
  });
  await writeFile(join(anoDirtyDev, 'src', 'surface', 'mcp.ts'), '// dirty uncommitted edit\n', 'utf8');

  // Isolated synthetic user home with all four real-world misconfigurations + dummy secret values.
  const home = await makeTempDir(t, 'ano-doc-home-');
  const secrets = [
    'sk-secret-claude-token-99999',
    'ghp_codexSecretToken88888',
    'cursor-bearer-secret-77777',
  ];
  await writeFiles(home, {
    // 1. Claude Code: hardcoded ANO_ROOT to projectB, pointing to v0.1.0, plus secrets in env/headers.
    '.claude.json': JSON.stringify({
      mcpServers: {
        ano: {
          command: 'node',
          args: [join(anoV010, 'dist', 'surface', 'mcp.js')],
          env: {
            ANO_ROOT: projectB,
            ANTHROPIC_API_KEY: secrets[0],
          },
          headers: {
            Authorization: `Bearer ${secrets[0]}`,
          },
        },
      },
    }, null, 2),
    // 2. Claude Code settings enables ano@local while installed_plugins.json is empty.
    '.claude/settings.json': JSON.stringify({
      enabledPlugins: {
        'ano@local': true,
        'disabled-plugin@local': false,
      },
    }, null, 2),
    '.claude/plugins/installed_plugins.json': JSON.stringify({ version: 2, plugins: {} }, null, 2),
    // 3. Codex: hardcoded cwd to projectB, pointing to dirty dev checkout v0.1.1, plus secret in [mcp_servers.ano.env].
    '.codex/config.toml': [
      '[mcp_servers.ano]',
      'command = "node"',
      `args = ${JSON.stringify([join(anoDirtyDev, 'dist', 'surface', 'mcp.js')])}`,
      `cwd = ${JSON.stringify(projectB)}`,
      '',
      '[mcp_servers.ano.env]',
      `ANO_ROOT = ${JSON.stringify(projectB)}`,
      `GITHUB_TOKEN = ${JSON.stringify(secrets[1])}`,
      '',
    ].join('\n'),
    // 4. Cursor: secret in env pointing to same projectA (no hardcoded mismatch), clean v0.1.0.
    '.cursor/mcp.json': JSON.stringify({
      mcpServers: {
        ano: {
          command: 'node',
          args: [join(anoV010, 'dist', 'surface', 'mcp.js')],
          env: {
            CURSOR_API_KEY: secrets[2],
          },
        },
      },
    }, null, 2),
  });

  const report = await doctor(projectA, { home, packageRoot: anoDirtyDev });
  const diagnostics: readonly DoctorDiagnostic[] = (report as unknown as { diagnostics?: readonly DoctorDiagnostic[] }).diagnostics ?? [];

  // Every diagnostic must provide problem, impact, and fix.
  assert.ok(diagnostics.length >= 4, `expected at least 4 diagnostics, got ${diagnostics.length}: ${JSON.stringify(diagnostics)}`);
  for (const diag of diagnostics) {
    assert.ok(diag.problem.length > 0, `${diag.id} must describe the problem`);
    assert.ok(diag.impact.length > 0, `${diag.id} must describe the impact`);
    assert.ok(diag.fix.length > 0, `${diag.id} must describe the fix`);
  }

  // 1. Hardcoded ANO_ROOT (Claude Code + Codex) and cwd (Codex) pointing to projectB instead of projectA.
  const hardcoded = diagnostics.filter((d) => d.id === 'client.hardcoded-root');
  assert.ok(hardcoded.some((d) => d.client === 'claude-code' && d.evidence.field === 'ANO_ROOT'), `missing claude-code ANO_ROOT diagnostic: ${JSON.stringify(hardcoded)}`);
  assert.ok(hardcoded.some((d) => d.client === 'codex' && d.evidence.field === 'cwd'), `missing codex cwd diagnostic: ${JSON.stringify(hardcoded)}`);
  assert.ok(hardcoded.some((d) => d.client === 'codex' && d.evidence.field === 'ANO_ROOT'), `missing codex ANO_ROOT diagnostic: ${JSON.stringify(hardcoded)}`);
  assert.equal(hardcoded.some((d) => d.client === 'cursor'), false, 'cursor did not hardcode ANO_ROOT or cwd');

  // 2. Version mismatch across clients (0.1.0 vs 0.1.1).
  const mismatch = diagnostics.find((d) => d.id === 'client.version-mismatch');
  assert.ok(mismatch, `missing client.version-mismatch diagnostic: ${JSON.stringify(diagnostics)}`);
  assert.match(mismatch.problem, /0\.1\.0/u);
  assert.match(mismatch.problem, /0\.1\.1/u);

  // 3. Dirty dev checkout detected for codex, not for clean non-git v0.1.0 install.
  const dirty = diagnostics.filter((d) => d.id === 'client.dirty-dev-checkout');
  assert.equal(dirty.length, 1, `expected exactly 1 dirty-dev-checkout diagnostic, got ${JSON.stringify(dirty)}`);
  assert.equal(dirty[0]!.client, 'codex');

  // 4. Uninstalled plugin `ano@local` detected; disabled plugin ignored.
  const plugins = diagnostics.filter((d) => d.id === 'client.uninstalled-plugin');
  assert.equal(plugins.length, 1, `expected exactly 1 uninstalled-plugin diagnostic, got ${JSON.stringify(plugins)}`);
  assert.equal(plugins[0]!.evidence.pluginId, 'ano@local');

  // 5. CLI `ano doctor --root <projectA> --home <home>` surfaces the same diagnostics and never leaks secrets.
  const cli = await runCli(['doctor', '--root', projectA, '--home', home]);
  assert.equal(cli.code, 0, cli.output);
  const fullJson = JSON.stringify(report) + cli.output;
  for (const secret of secrets) {
    assert.equal(fullJson.includes(secret), false, `secret value must never be echoed by doctor: ${secret}`);
  }
  // 6. Strictly read-only: doctor never creates .ano in either project.
  assert.equal(existsSync(join(projectA, '.ano')), false);
  assert.equal(existsSync(join(projectB, '.ano')), false);
  const badFlag = await runCli(['doctor', '--root', projectA, '--nope']);
  assert.equal(badFlag.code, 2);
});

test('ano doctor handles template placeholders, opencode array commands, npx specs, inline TOML env, and missing installed_plugins.json', async (t: TestContext) => {
  const projectA = await makeGitRepo(t, 'ano-doc-edge-a-', {
    'package.json': JSON.stringify({ name: 'edge-a', version: '1.0.0' }),
    'src/index.ts': 'export const a = 1;\n',
  });
  const projectB = await makeGitRepo(t, 'ano-doc-edge-b-', {
    'package.json': JSON.stringify({ name: 'edge-b', version: '1.0.0' }),
    'src/index.ts': 'export const b = 2;\n',
  });
  const anoV011 = await makeTempDir(t, 'ano-edge-011-');
  await writeFiles(anoV011, {
    'package.json': JSON.stringify({ name: 'agent-nihil-obstat', version: '0.1.1' }),
    'dist/surface/mcp.js': '// 0.1.1\n',
  });
  const home = await makeTempDir(t, 'ano-doc-edge-home-');
  await writeFiles(home, {
    // Claude Code with template placeholders -> must NOT trigger hardcoded-root; npx v0.1.0 -> version mismatch vs opencode v0.1.1.
    '.claude.json': JSON.stringify({
      mcpServers: {
        ano: {
          command: 'npx',
          args: ['-y', 'agent-nihil-obstat@0.1.0'],
          cwd: '${workspaceFolder}',
          env: { ANO_ROOT: '$PWD', SECRET_KEY: 'super-secret-edge-123' },
        },
      },
    }),
    // Array-form enabledPlugins with no installed_plugins.json on disk at all.
    '.claude/settings.json': JSON.stringify({ enabledPlugins: ['ano@local'] }),
    // OpenCode array command pointing to v0.1.1.
    '.config/opencode/opencode.json': JSON.stringify({
      mcp: {
        ano: {
          type: 'local',
          command: ['node', join(anoV011, 'dist', 'surface', 'mcp.js')],
          environment: { ANO_ROOT: projectB, TOKEN: 'opencode-secret-456' },
        },
      },
    }),
    // Codex with inline env table in TOML.
    '.codex/config.toml': [
      '[mcp_servers.ano]',
      'command = "node"',
      `args = ${JSON.stringify([join(anoV011, 'dist', 'surface', 'mcp.js')])}`,
      `env = { ANO_ROOT = ${JSON.stringify(projectB)}, API_KEY = "toml-secret-789" }`,
      '',
    ].join('\n'),
  });

  const report = await doctor(projectA, { home, packageRoot: anoV011 });
  const serialized = JSON.stringify(report);
  for (const secret of ['super-secret-edge-123', 'opencode-secret-456', 'toml-secret-789']) {
    assert.equal(serialized.includes(secret), false, `must not leak ${secret}`);
  }
  const hardcoded = report.diagnostics.filter((d) => d.id === 'client.hardcoded-root');
  assert.equal(hardcoded.some((d) => d.client === 'claude-code'), false, 'template placeholders must not trigger hardcoded-root');
  assert.ok(hardcoded.some((d) => d.client === 'opencode' && d.evidence.field === 'ANO_ROOT'));
  assert.ok(hardcoded.some((d) => d.client === 'codex' && d.evidence.field === 'ANO_ROOT'));
  assert.ok(report.diagnostics.some((d) => d.id === 'client.version-mismatch'));
  assert.ok(report.diagnostics.some((d) => d.id === 'client.uninstalled-plugin' && d.evidence.pluginId === 'ano@local'));
});

test('ano doctor reports zero client diagnostics when configs are clean, consistent, and plugins are installed', async (t: TestContext) => {
  const project = await makeGitRepo(t, 'ano-doc-clean-proj-', {
    'package.json': JSON.stringify({ name: 'clean-proj', version: '1.0.0' }),
    'src/index.ts': 'export const ok = true;\n',
  });
  const anoClean = await makeGitRepo(t, 'ano-clean-checkout-', {
    'package.json': JSON.stringify({ name: 'agent-nihil-obstat', version: '0.1.1' }),
    'dist/surface/mcp.js': '// clean 0.1.1\n',
  });
  const home = await makeTempDir(t, 'ano-doc-clean-home-');
  await writeFiles(home, {
    '.claude.json': JSON.stringify({
      mcpServers: { ano: { command: 'node', args: [join(anoClean, 'dist', 'surface', 'mcp.js')] } },
    }),
    '.claude/settings.json': JSON.stringify({ enabledPlugins: { 'ano@local': true } }),
    '.claude/plugins/installed_plugins.json': JSON.stringify({
      version: 2,
      plugins: { 'ano@local': [{ scope: 'user', installPath: anoClean, version: '0.1.1' }] },
    }),
    '.cursor/mcp.json': JSON.stringify({
      mcpServers: { ano: { command: 'node', args: [join(anoClean, 'dist', 'surface', 'mcp.js')] } },
    }),
  });

  const report = await doctor(project, { home, packageRoot: anoClean });
  const diagnostics: readonly DoctorDiagnostic[] = (report as unknown as { diagnostics?: readonly DoctorDiagnostic[] }).diagnostics ?? [];
  assert.deepEqual(diagnostics, []);
});
