import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const plugin = resolve(root, 'plugins/ano-dashboard');
const pluginPackageJsonPath = resolve(plugin, 'package.json');

/** Single source of truth for the installed-plugin version: plugins/ano-dashboard/package.json. */
export async function readPluginVersion(): Promise<string> {
  return JSON.parse(await readFile(pluginPackageJsonPath, 'utf8')).version;
}

/**
 * Contract checks for an installed (dist-form) plugin directory: manifest shape,
 * version agreement with the plugin package.json, and presence of the built
 * artifacts the MCP server serves. Exported so negative tests can reuse them.
 */
export async function validateInstalledPlugin(target: string, expectedVersion: string): Promise<void> {
  const manifest = JSON.parse(await readFile(resolve(target, '.zcode-plugin/plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'ano-dashboard');
  assert.equal(manifest.version, expectedVersion, 'plugin manifest version must match plugins/ano-dashboard/package.json');
  const server = manifest.mcpServers.dashboard;
  assert.equal(server.command, 'node');
  assert.equal(manifest.ui.surfaces[0].availability, 'session');
  assert.equal(manifest.ui.surfaces[0].resourceUri, 'ui://ano-dashboard/dashboard.html');
  for (const file of ['dist/server.mjs', 'dist/dashboard-app.html', 'dist/dashboard-app.bundle.js', 'dist/package.json']) {
    const value = await readFile(resolve(target, file), 'utf8').catch(() => null);
    assert.ok(value && value.length > 0, `installed plugin artifact missing or empty: ${file}`);
  }
  const runtimePackage = JSON.parse(await readFile(resolve(target, 'dist/package.json'), 'utf8'));
  assert.equal(runtimePackage.version, expectedVersion, 'runtime bundle version must match plugins/ano-dashboard/package.json');
}

async function writePmFixture(work: string): Promise<void> {
  await mkdir(join(work, '.pm'));
  await writeFile(join(work, '.pm/tasks.json'), JSON.stringify({ seq: 1, tasks: [{ id: 'T-PLUGIN', title: 'Installed plugin resource', status: 'in_progress', files: ['src/surface/dashboard-mcp.ts'], created: '2026-12-02T00:00:00Z', updated: '2026-12-02T00:00:00Z' }] }));
  await writeFile(join(work, '.pm/sessions.json'), JSON.stringify({ seq: 0, sessions: [] }));
  await writeFile(join(work, '.pm/roadmap.json'), JSON.stringify({ seq: 0, milestones: [] }));
  await writeFile(join(work, '.pm/changelog.md'), '# test\n');
}

async function main(): Promise<void> {
  const target = await mkdtemp(join(tmpdir(), 'ano-installed-dashboard-'));
  const work = await mkdtemp(join(tmpdir(), 'ano-dashboard-workspace-'));
  let client: Client | undefined;
  try {
    const version = await readPluginVersion();
    await cp(resolve(plugin, '.zcode-plugin'), resolve(target, '.zcode-plugin'), { recursive: true });
    await cp(resolve(plugin, 'dist'), resolve(target, 'dist'), { recursive: true });
    await validateInstalledPlugin(target, version);
    const manifest = JSON.parse(await readFile(resolve(target, '.zcode-plugin/plugin.json'), 'utf8'));
    const expand = (value: string) => value.replaceAll('${ZCODE_PLUGIN_ROOT}', target).replaceAll('${ZCODE_PROJECT_DIR}', work);
    const script = expand(manifest.mcpServers.dashboard.args[0]);
    const projectDir = expand(manifest.mcpServers.dashboard.cwd);
    await writePmFixture(work);
    client = new Client({ name: 'dashboard-installed-smoke', version: '1.0.0' });
    const startup = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify('file://' + script.replaceAll('\\', '/'))})`], { cwd: projectDir, env: { ...process.env, ZCODE_WORKSPACE_ROOT: projectDir }, encoding: 'utf8' });
    assert.equal(startup.status, 0, `Plugin module load failed: ${startup.stderr}`);
    const child = spawn(process.execPath, [script], { cwd: projectDir, env: { ...process.env, ZCODE_WORKSPACE_ROOT: projectDir }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); resolve(); }, 2000);
      child.once('error', reject);
      child.once('exit', (code, signal) => { clearTimeout(timer); reject(new Error(`Plugin child exited before stdio smoke: code=${code} signal=${signal} stderr=${stderr}`)); });
    });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [script],
      cwd: projectDir,
      env: { ...process.env, ZCODE_WORKSPACE_ROOT: projectDir },
      stderr: 'pipe',
    });
    transport.stderr?.on('data', (chunk) => process.stderr.write(chunk));
    const transportStdin = (transport as unknown as { stdin?: NodeJS.WritableStream }).stdin;
    transportStdin?.on('error', (error: unknown) => console.error('Plugin stdin error', String(error)));
    try {
      await client.connect(transport);
    } catch (error) {
      console.error('Plugin stdio startup failed', { script, projectDir, error: String(error) });
      throw error;
    }
    assert.deepEqual((await client.listTools()).tools, []);
    const app = await client.readResource({ uri: manifest.ui.surfaces[0].resourceUri });
    assert.equal(app.contents[0]?.mimeType, 'text/html;profile=mcp-app');
    const content = app.contents[0];
    assert.ok(content && 'text' in content);
    assert.match(content.text, /data-dashboard-mode="mcp-app"/u);
    assert.match(content.text, /T-PLUGIN/u, 'installed MCP App page renders the current workspace, not the build workspace');
    assert.match(content.text, /<strong data-metric="当前任务">1<\/strong>/u);
    assert.doesNotMatch(content.text, /new EventSource/u);
    assert.match(content.text, /实时操作监控/u);
    assert.match(content.text, /data-operation-log/u);
    assert.match(content.text, /data-monitor-export/u);
    const current = await client.readResource({ uri: 'ano://dashboard/current' });
    assert.match(JSON.stringify(current), /T-PLUGIN/u);
    const currentContent = current.contents[0];
    assert.ok(currentContent && 'text' in currentContent);
    const snapshot = JSON.parse(currentContent.text);
    assert.equal(snapshot.dataQuality.scope, 'project');
    assert.equal(snapshot.dataQuality.taskCount, 1);
    assert.equal(snapshot.dataQuality.issues.find((issue: { field: string }) => issue.field === 'started_at')?.count, 1);
    assert.equal(snapshot.dataQuality.issues.find((issue: { field: string }) => issue.field === 'assignee')?.count, 1);
    assert.ok(!snapshot.dataQuality.issues.some((issue: { field: string }) => issue.field === 'completed_at'));
    assert.equal(snapshot.dataQuality.limitations.length, 1);
    assert.ok(!snapshot.dataMissing.some((message: string) => message.includes('transition')));
    const operations = await client.readResource({ uri: 'ano://dashboard/operations' });
    const log = JSON.parse(operations.contents[0] && 'text' in operations.contents[0] ? operations.contents[0].text : '{}');
    assert.equal(log.schema, 'ano.dashboard-operations.v1');
    assert.ok(log.operations.some((entry: { operation: string }) => entry.operation === 'dashboard-current'));
    assert.ok(log.operations.every((entry: { durationMs: number }) => Number.isFinite(entry.durationMs)));
    console.log('Installed dashboard plugin smoke passed: zero tools, MCP App HTML, current snapshot and per-operation performance log');
  } finally {
    await client?.close();
    await rm(target, { recursive: true, force: true });
    await rm(work, { recursive: true, force: true });
  }
}

// Run as a script (node scripts/smoke-dashboard-plugin.ts); importable for tests.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
