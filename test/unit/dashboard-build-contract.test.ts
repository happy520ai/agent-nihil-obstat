import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const plugin = resolve(root, 'plugins/ano-dashboard');

interface Sandbox {
  dir: string;
  pluginDir: string;
  workspace: string;
}

async function mkdtempUnderRepo(): Promise<string> {
  const base = join(root, '.tmp-dashboard-build-test');
  await mkdir(base, { recursive: true });
  return mkdtemp(join(base, 'sandbox-'));
}

async function makeSandbox(mutate?: (sb: Sandbox) => Promise<void>): Promise<Sandbox> {
  // Sandbox layout mirrors the repo: <root>/plugins/ano-dashboard + <root>/src + <root>/dist,
  // because build.mjs derives workspaceRoot from its own location (pluginRoot/../..).
  // The sandbox lives under the repo so esbuild and MCP SDK resolution still walk up
  // to the root node_modules; nothing outside the sandbox is written.
  const dir = await mkdtempUnderRepo();
  const workspace = dir;
  const pluginDir = join(dir, 'plugins', 'ano-dashboard');
  await cp(plugin, pluginDir, { recursive: true });
  await mkdir(join(workspace, 'src', 'surface'), { recursive: true });
  await mkdir(join(workspace, 'dist', 'surface'), { recursive: true });
  await writeFile(join(workspace, 'src', 'surface', 'dashboard-app-client.ts'), 'export const dashboardAppClientStub = true;\n');
  await writeFile(join(workspace, 'dist', 'surface', 'dashboard-data.js'), 'export function buildDashboardSnapshot() { return { stub: true }; }\n');
  await writeFile(join(workspace, 'dist', 'surface', 'dashboard-app-ui.js'), 'export function renderDashboardApp() { return "<html></html>"; }\n');
  await writeFile(join(pluginDir, 'src', 'server.ts'), 'await new Promise(() => {});\n');
  if (mutate) await mutate({ dir, pluginDir, workspace });
  return { dir, pluginDir, workspace };
}

async function runBuild(pluginDir: string): Promise<{ status: number; stdout: string; stderr: string }> {
  const result = spawnSync(process.execPath, [join(pluginDir, 'build.mjs')], { cwd: pluginDir, encoding: 'utf8' });
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

test('clean build removes stale artifacts and rebuilds from current source', async (t) => {
  const sb = await makeSandbox(async ({ pluginDir }) => {
    await mkdir(join(pluginDir, 'dist'), { recursive: true });
    await writeFile(join(pluginDir, 'dist', 'stale-from-previous-build.js'), 'stale');
  });
  t.after(async () => { await rm(sb.dir, { recursive: true, force: true }); });
  const result = await runBuild(sb.pluginDir);
  assert.equal(result.status, 0, `clean build failed: ${result.stdout}${result.stderr}`);
  await assert.rejects(readFile(join(sb.pluginDir, 'dist', 'stale-from-previous-build.js')));
  for (const file of ['dashboard-app.bundle.js', 'dashboard-app.html', 'server.mjs', 'package.json']) {
    const value = await readFile(join(sb.pluginDir, 'dist', file), 'utf8');
    assert.ok(value.length > 0, `clean build artifact missing or empty: ${file}`);
  }
});

test('build syncs plugin manifest version from package.json', async (t) => {
  const sb = await makeSandbox(async ({ pluginDir }) => {
    const manifestPath = join(pluginDir, '.zcode-plugin', 'plugin.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.version = '0.0.0-drifted';
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  });
  t.after(async () => { await rm(sb.dir, { recursive: true, force: true }); });
  const result = await runBuild(sb.pluginDir);
  assert.equal(result.status, 0, `build failed: ${result.stdout}${result.stderr}`);
  const sourceVersion = JSON.parse(await readFile(join(sb.pluginDir, 'package.json'), 'utf8')).version;
  const manifest = JSON.parse(await readFile(join(sb.pluginDir, '.zcode-plugin', 'plugin.json'), 'utf8'));
  assert.equal(manifest.version, sourceVersion, 'build must sync plugin manifest version from package.json');
  const runtime = JSON.parse(await readFile(join(sb.pluginDir, 'dist', 'package.json'), 'utf8'));
  assert.equal(runtime.version, sourceVersion, 'runtime bundle version must come from plugin package.json');
});

test('build fails when workspace dist input dashboard-data.js is missing', async (t) => {
  const sb = await makeSandbox(async ({ workspace }) => {
    await rm(join(workspace, 'dist', 'surface', 'dashboard-data.js'));
  });
  t.after(async () => { await rm(sb.dir, { recursive: true, force: true }); });
  const result = await runBuild(sb.pluginDir);
  assert.notEqual(result.status, 0, 'build must fail when workspace dist input is missing');
});

test('build fails when workspace dist input dashboard-app-ui.js is missing', async (t) => {
  const sb = await makeSandbox(async ({ workspace }) => {
    await rm(join(workspace, 'dist', 'surface', 'dashboard-app-ui.js'));
  });
  t.after(async () => { await rm(sb.dir, { recursive: true, force: true }); });
  const result = await runBuild(sb.pluginDir);
  assert.notEqual(result.status, 0, 'build must fail when workspace dist input dashboard-app-ui.js is missing');
});
