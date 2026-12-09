import { build } from 'esbuild';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const pluginRoot = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = resolve(pluginRoot, '../..');
const dist = resolve(pluginRoot, 'dist');

// Clean rebuild: the smoke must never be satisfied by artifacts left over from
// a previous build, so the output directory is removed before producing new ones.
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

// Single source of truth for the plugin version: plugins/ano-dashboard/package.json.
// The plugin manifest is synced from it on every build so the two cannot drift.
const pluginManifestPath = resolve(pluginRoot, '.zcode-plugin/plugin.json');
const sourceVersion = JSON.parse(await readFile(resolve(pluginRoot, 'package.json'), 'utf8')).version;
const manifest = JSON.parse(await readFile(pluginManifestPath, 'utf8'));
if (manifest.version !== sourceVersion) {
  manifest.version = sourceVersion;
  await writeFile(pluginManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

const client = await build({
  absWorkingDir: workspaceRoot,
  entryPoints: ['src/surface/dashboard-app-client.ts'],
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'iife',
  target: ['es2022'],
  minify: true,
  legalComments: 'none',
  external: [],
});
const clientScript = client.outputFiles[0]?.text;
if (!clientScript || clientScript.length > 1_500_000) throw new Error('Dashboard client bundle is missing or exceeds 1.5 MiB');
await writeFile(resolve(dist, 'dashboard-app.bundle.js'), clientScript, 'utf8');

const { buildDashboardSnapshot } = await import(pathToFileURL(resolve(workspaceRoot, 'dist/surface/dashboard-data.js')).href);
const { renderDashboardApp } = await import(pathToFileURL(resolve(workspaceRoot, 'dist/surface/dashboard-app-ui.js')).href);
const appHtml = renderDashboardApp(buildDashboardSnapshot(resolve(workspaceRoot), { limit: 200 }), clientScript);
if (appHtml.length > 3_000_000) throw new Error('Dashboard MCP App HTML exceeds 3 MiB');
await writeFile(resolve(dist, 'dashboard-app.html'), appHtml, 'utf8');

await build({
  absWorkingDir: workspaceRoot,
  entryPoints: ['plugins/ano-dashboard/src/server.ts'],
  outfile: resolve(dist, 'server.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: ['node22'],
  packages: 'bundle',
  sourcemap: false,
  minify: false,
});

const packageJson = {
  name: '@ano/plugin-dashboard-runtime',
  version: sourceVersion,
  private: true,
  type: 'module',
  dependencies: {
    '@modelcontextprotocol/sdk': '1.32.2',
    zod: '4.1.12',
  },
};
await writeFile(resolve(dist, 'package.json'), `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8');

// Fail the build (instead of shipping a partial artifact set) when any required
// output is missing or empty; the smoke then has nothing stale to pass on.
for (const file of ['dashboard-app.bundle.js', 'dashboard-app.html', 'server.mjs', 'package.json']) {
  const value = await readFile(resolve(dist, file), 'utf8').catch(() => '');
  if (!value) throw new Error(`Dashboard build artifact missing or empty: ${file}`);
}
console.log(`Built self-contained ANO dashboard MCP App in ${dist}`);
