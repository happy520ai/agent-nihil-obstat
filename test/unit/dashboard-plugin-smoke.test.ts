import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { readPluginVersion, validateInstalledPlugin } from '../../scripts/smoke-dashboard-plugin.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const plugin = resolve(root, 'plugins/ano-dashboard');

interface PluginManifest {
  name?: string;
  version?: string;
  mcpServers?: Record<string, { command?: string }>;
  ui?: { surfaces?: Array<{ availability?: string; resourceUri?: string }> };
}

async function buildTarget(): Promise<string> {
  const target = await mkdtemp(join(tmpdir(), 'ano-dashboard-negative-'));
  const version = await readPluginVersion();
  const manifest = JSON.parse(await readFile(resolve(plugin, '.zcode-plugin/plugin.json'), 'utf8')) as Record<string, unknown>;
  await mkdir(resolve(target, '.zcode-plugin'), { recursive: true });
  await mkdir(resolve(target, 'dist'), { recursive: true });
  await writeFile(resolve(target, '.zcode-plugin/plugin.json'), `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
  await writeFile(resolve(target, 'dist/server.mjs'), 'export {};\n');
  await writeFile(resolve(target, 'dist/dashboard-app.html'), '<!doctype html><html></html>\n');
  await writeFile(resolve(target, 'dist/dashboard-app.bundle.js'), 'globalThis.fixture = true;\n');
  await writeFile(resolve(target, 'dist/package.json'), `${JSON.stringify({ name: '@ano/plugin-dashboard-runtime', version }, null, 2)}\n`);
  return target;
}

async function mutate(target: string, file: string, value: (data: PluginManifest & Record<string, unknown>) => void): Promise<void> {
  const path = resolve(target, file);
  const data = JSON.parse(await readFile(path, 'utf8')) as PluginManifest & Record<string, unknown>;
  value(data);
  await writeFile(path, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

test('shipped plugin directory satisfies the installed-plugin contract', async () => {
  const version = await readPluginVersion();
  const target = await buildTarget();
  try {
    await validateInstalledPlugin(target, version);
  } finally {
    await rm(target, { recursive: true, force: true });
  }
});

const cases: { name: string; mutate: (target: string) => Promise<void> }[] = [
  { name: 'manifest version drifts from plugin package.json', mutate: (t) => mutate(t, '.zcode-plugin/plugin.json', (m) => { m.version = '0.0.0-drift'; }) },
  { name: 'manifest name is wrong', mutate: (t) => mutate(t, '.zcode-plugin/plugin.json', (m) => { m.name = 'ano-dashboard-other'; }) },
  {
    name: 'mcp server command is wrong',
    mutate: (t) => mutate(t, '.zcode-plugin/plugin.json', (m) => {
      const server = m.mcpServers?.dashboard;
      if (!server) throw new Error('missing server fixture');
      server.command = 'npx';
    }),
  },
  {
    name: 'surface availability is not session',
    mutate: (t) => mutate(t, '.zcode-plugin/plugin.json', (m) => {
      const surface = m.ui?.surfaces?.[0];
      if (!surface) throw new Error('missing surface fixture');
      surface.availability = 'always';
    }),
  },
  {
    name: 'surface resourceUri is wrong',
    mutate: (t) => mutate(t, '.zcode-plugin/plugin.json', (m) => {
      const surface = m.ui?.surfaces?.[0];
      if (!surface) throw new Error('missing surface fixture');
      surface.resourceUri = 'ui://ano-dashboard/other.html';
    }),
  },
  { name: 'runtime bundle version drifts', mutate: (t) => mutate(t, 'dist/package.json', (m) => { m.version = '9.9.9'; }) },
];

for (const { name, mutate } of cases) {
  test(`broken artifact fails validation: ${name}`, async () => {
    const version = await readPluginVersion();
    const target = await buildTarget();
    try {
      await mutate(target);
      await assert.rejects(validateInstalledPlugin(target, version), /AssertionError|missing or empty/u, `expected failure: ${name}`);
    } finally {
      await rm(target, { recursive: true, force: true });
    }
  });
}

test('missing installed artifact fails validation', async () => {
  const version = await readPluginVersion();
  const target = await buildTarget();
  try {
    await rm(resolve(target, 'dist/server.mjs'));
    await assert.rejects(validateInstalledPlugin(target, version), /server\.mjs/u);
  } finally {
    await rm(target, { recursive: true, force: true });
  }
});

test('empty installed artifact fails validation', async () => {
  const version = await readPluginVersion();
  const target = await buildTarget();
  try {
    await writeFile(resolve(target, 'dist/dashboard-app.html'), '');
    await assert.rejects(validateInstalledPlugin(target, version), /dashboard-app\.html/u);
  } finally {
    await rm(target, { recursive: true, force: true });
  }
});

test('missing plugin manifest fails validation', async () => {
  const version = await readPluginVersion();
  const target = await buildTarget();
  try {
    await rm(resolve(target, '.zcode-plugin/plugin.json'));
    await assert.rejects(validateInstalledPlugin(target, version));
  } finally {
    await rm(target, { recursive: true, force: true });
  }
});

test('smoke and plugin build are wired into verify:all and CI', async () => {
  const verifyAll = await readFile(resolve(root, 'scripts/verify-all.ts'), 'utf8');
  assert.match(verifyAll, /plugins\/ano-dashboard\/build\.mjs/u, 'verify:all must build the plugin from current source');
  assert.match(verifyAll, /smoke-dashboard-plugin\.ts/u, 'verify:all must run the installed-plugin smoke');
  const ci = await readFile(resolve(root, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /build:all/u, 'CI must run build:all so the plugin is built from current source');
  assert.match(ci, /smoke-dashboard-plugin\.ts/u, 'CI must run the installed-plugin smoke against built artifacts');
});
