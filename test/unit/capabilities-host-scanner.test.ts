import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalJson } from '../../src/core/canonical.ts';
import {
  HostScannerError,
  redactHostConfigEntry,
  scanHostCapabilities,
  type HostCapabilitySnapshot,
} from '../../src/capabilities/host-scanner.ts';
import { createCapabilityAsset, type CapabilityAssetDraft } from '../../src/capabilities/asset-contract.ts';

/** Build a valid tool asset draft; createCapabilityAsset recomputes the digest. */
function toolAssetDraft(id: string): CapabilityAssetDraft {
  return {
    schema: 'ano.capability-asset/1',
    id,
    kind: 'tool',
    version: '1.0.0',
    content: {
      summary: `Synthetic read-only tool ${id}`,
      input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false },
      output_schema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
      permissions: ['read'],
      side_effects: ['none'],
    },
    owner_or_source: { owner: 'example-owner', source_ref: 'fixture://synthetic/tool' },
    status: 'active',
    review_or_test_ref: 'test://capabilities-host-scanner',
    created_at: '2026-01-01T00:00:00.000Z',
    effective_from: '2026-01-01T00:00:00.000Z',
    effective_to: null,
    compatibility: { contract_major: 1, minimum_runtime_version: '1.0.0' },
  };
}

async function writeFixture(root: string, relativePath: string, content: string | unknown): Promise<void> {
  const absolute = join(root, relativePath);
  await mkdir(join(absolute, '..'), { recursive: true });
  await writeFile(absolute, typeof content === 'string' ? content : `${JSON.stringify(content)}\n`);
}

async function fixtureWith(files: Array<[string, string | unknown]>): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'ano-host-scanner-'));
  for (const [relativePath, content] of files) await writeFixture(root, relativePath, content);
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

/** Create a directory symlink; resolves to null when the host forbids symlinks. */
async function trySymlink(target: string, link: string): Promise<boolean> {
  try {
    await symlink(target, link, 'dir');
    return true;
  } catch {
    return false;
  }
}

test('redaction collapses credential containers to key names only', () => {
  const redacted = redactHostConfigEntry({
    command: 'node',
    args: ['server.js'],
    url: 'https://example.invalid/mcp',
    env: { API_TOKEN: 'super-secret-token-value', HOME: '/home/fixture' },
    headers: { Authorization: 'Bearer abc123' },
    authentication: { clientSecret: 'another-secret' },
    credentials: { password: 'hunter2' },
    secrets: { apiKey: 'key-value' },
    tokens: { access: 'access-value' },
    unknownField: 'dropped',
  });
  assert.deepEqual(redacted, {
    command: 'node',
    args: ['server.js'],
    url: 'https://example.invalid/mcp',
    envKeys: ['API_TOKEN', 'HOME'],
    headersKeys: ['Authorization'],
    authenticationKeys: ['clientSecret'],
    credentialsKeys: ['password'],
    secretsKeys: ['apiKey'],
    tokensKeys: ['access'],
    redacted: true,
  });
  // No credential value survives anywhere in the serialized redacted entry.
  const serialized = JSON.stringify(redacted);
  for (const secret of ['super-secret-token-value', 'abc123', 'another-secret', 'hunter2', 'key-value', 'access-value', 'unknownField']) {
    assert.ok(!serialized.includes(secret), `redacted entry must not contain "${secret}"`);
  }
});

test('non-object entries are summarized as valueKind, never echoed', () => {
  assert.deepEqual(redactHostConfigEntry(null), { valueKind: 'null', redacted: true });
  assert.deepEqual(redactHostConfigEntry('plain-string'), { valueKind: 'string', redacted: true });
  assert.deepEqual(redactHostConfigEntry([1, 2]), { valueKind: 'array', redacted: true });
});

test('discovers SKILL.md frontmatter, MCP servers, plugin manifests and tool assets with digests', async () => {
  const f = await fixtureWith([
    ['skills/deploy/SKILL.md', '---\nid: skill.deploy\nname: Deploy\nversion: 1.2.3\ndescription: Runs the deploy checklist\n---\n# Deploy\nBody text.\n'],
    ['.mcp.json', {
      mcpServers: {
        'fixture.remote': { url: 'https://example.invalid/mcp', transport: 'http', headers: { Authorization: 'Bearer fixture-bearer-token' } },
        'fixture.local': { command: 'node', args: ['server.js'], env: { TOKEN: 'fixture-token-value' } },
        'fixture.disabled': { command: 'node', enabled: false },
      },
    }],
    ['plugins/fixture.plugin/manifest.json', { id: 'plugin.fixture', name: 'Fixture Plugin', version: '2.0.0', description: 'Synthetic plugin', main: 'index.js' }],
    ['capabilities/assets/tool/tool.lookup/1.0.0.json', createCapabilityAsset(toolAssetDraft('tool.lookup'))],
  ]);
  try {
    const snapshot = await scanHostCapabilities([f.root]);
    assert.equal(snapshot.schema, 'ano.host-scanner/1');
    assert.equal(snapshot.entries.length, 6);

    const skill = snapshot.entries.find(e => e.kind === 'skill')!;
    assert.equal(skill.id, 'skill.deploy');
    assert.equal(skill.version, '1.2.3');
    assert.equal(skill.status, 'active');
    assert.equal(skill.summary.description, 'Runs the deploy checklist');
    assert.match(skill.digest, /^[a-f0-9]{64}$/u);

    const remote = snapshot.entries.find(e => e.kind === 'mcp' && e.id === 'fixture.remote')!;
    assert.equal(remote.status, 'active');
    assert.deepEqual(remote.summary, {
      url: 'https://example.invalid/mcp',
      transport: 'http',
      headersKeys: ['Authorization'],
      redacted: true,
    });

    const local = snapshot.entries.find(e => e.kind === 'mcp' && e.id === 'fixture.local')!;
    assert.equal(local.status, 'active');
    assert.deepEqual(local.summary.envKeys, ['TOKEN']);

    const disabled = snapshot.entries.find(e => e.kind === 'mcp' && e.id === 'fixture.disabled')!;
    assert.equal(disabled.status, 'inactive');

    const plugin = snapshot.entries.find(e => e.kind === 'plugin')!;
    assert.equal(plugin.id, 'plugin.fixture');
    assert.equal(plugin.version, '2.0.0');
    assert.equal(plugin.status, 'active');

    const tool = snapshot.entries.find(e => e.kind === 'tool')!;
    assert.equal(tool.id, 'tool.lookup');
    assert.equal(tool.version, '1.0.0');
    assert.equal(tool.status, 'active');
    assert.deepEqual(tool.summary.permissions, ['read']);

    // No secret value survives anywhere in the snapshot.
    const serialized = JSON.stringify(snapshot);
    for (const secret of ['fixture-bearer-token', 'fixture-token-value']) {
      assert.ok(!serialized.includes(secret), `snapshot must not contain "${secret}"`);
    }
    // Entries are sorted by kind, id, source.
    const keys = snapshot.entries.map(e => `${e.kind}/${e.id}`);
    assert.deepEqual(keys, [...keys].sort());
  } finally { await f.cleanup(); }
});

test('unknown MCP entry shapes are never guessed as active', async () => {
  const f = await fixtureWith([
    ['.mcp.json', { mcpServers: { 'fixture.weird': { mystery: 'value' }, 'fixture.null': null } }],
  ]);
  try {
    const snapshot = await scanHostCapabilities([f.root]);
    const weird = snapshot.entries.find(e => e.id === 'fixture.weird')!;
    const nullEntry = snapshot.entries.find(e => e.id === 'fixture.null')!;
    assert.equal(weird.status, 'unknown');
    assert.equal(nullEntry.status, 'unknown');
    assert.ok(snapshot.entries.every(e => e.status === 'unknown' || e.status === 'inactive'));
    assert.equal(snapshot.limitations.length, 0);
  } finally { await f.cleanup(); }
});

test('MCP config without an mcpServers container is skipped, not guessed', async () => {
  const f = await fixtureWith([
    ['.mcp.json', { servers: { 'fixture.x': { command: 'node' } } }],
  ]);
  try {
    const snapshot = await scanHostCapabilities([f.root]);
    assert.equal(snapshot.entries.length, 0);
    assert.ok(snapshot.limitations.some(l => l.includes('without an mcpServers container')));
  } finally { await f.cleanup(); }
});

test('invalid tool assets are quarantined as invalid and produce no entry', async () => {
  const f = await fixtureWith([
    ['capabilities/assets/tool/tool.broken/1.0.0.json', { id: 'tool.broken', kind: 'tool', version: '1.0.0' }],
  ]);
  try {
    const snapshot = await scanHostCapabilities([f.root]);
    assert.equal(snapshot.entries.length, 0);
    assert.ok(snapshot.limitations.some(l => l.startsWith('invalid tool asset')));
  } finally { await f.cleanup(); }
});

test('scan is strictly read-only: no files are created', async () => {
  const f = await fixtureWith([
    ['.mcp.json', { mcpServers: { 'fixture.a': { command: 'node' } } }],
  ]);
  try {
    const before = await readFile(join(f.root, '.mcp.json'), 'utf8');
    await scanHostCapabilities([f.root]);
    const after = await readFile(join(f.root, '.mcp.json'), 'utf8');
    assert.equal(before, after);
    // No scanner-owned artifacts exist after the scan.
    assert.deepEqual(await readdir(f.root), ['.mcp.json']);
  } finally { await f.cleanup(); }
});

test('symlinks are skipped and reported, never followed or escaped', async (t) => {
  const f = await fixtureWith([
    ['skills/real/SKILL.md', '---\nid: skill.real\nversion: 1.0.0\n---\nbody\n'],
  ]);
  const outside = await fixtureWith([
    ['SKILL.md', '---\nid: skill.outside\nversion: 1.0.0\n---\nbody\n'],
  ]);
  // The link target lives in a *sibling* root, outside the scanned tree.
  const linked = join(f.root, 'skills', 'linked');
  if (!(await trySymlink(outside.root, linked))) {
    await f.cleanup();
    await outside.cleanup();
    t.skip('symlink creation unavailable on this host');
    return;
  }
  try {
    const snapshot = await scanHostCapabilities([f.root]);
    assert.ok(!snapshot.entries.some(e => e.id === 'skill.outside'), 'symlinked skill outside the root must not be discovered');
    assert.equal(snapshot.entries.filter(e => e.kind === 'skill').length, 1);
    assert.equal(snapshot.entries[0]!.id, 'skill.real');
    assert.ok(snapshot.limitations.some(l => l.includes('symlink skipped')));
  } finally {
    await f.cleanup();
    await outside.cleanup();
  }
});

test('a symlinked root fails closed with HOST_ROOT_SYMLINK', async (t) => {
  const target = await mkdtemp(join(tmpdir(), 'ano-host-scanner-target-'));
  const link = join(tmpdir(), `ano-host-scanner-link-${process.pid}-${Date.now()}`);
  if (!(await trySymlink(target, link))) {
    await rm(target, { recursive: true, force: true });
    t.skip('symlink creation unavailable on this host');
    return;
  }
  try {
    await assert.rejects(() => scanHostCapabilities([link]), (error: unknown) =>
      error instanceof HostScannerError && error.code === 'HOST_ROOT_SYMLINK');
  } finally {
    await rm(target, { recursive: true, force: true });
    await rm(link, { recursive: true, force: true });
  }
});

test('missing and non-directory roots fail closed', async () => {
  const missing = join(tmpdir(), `ano-host-scanner-missing-${process.pid}-${Date.now()}`);
  await assert.rejects(() => scanHostCapabilities([missing]), (error: unknown) =>
    error instanceof HostScannerError && error.code === 'HOST_ROOT_NOT_FOUND');
  const f = await fixtureWith([]);
  try {
    const file = join(f.root, 'plain.txt');
    await writeFile(file, 'not a directory');
    await assert.rejects(() => scanHostCapabilities([file]), (error: unknown) =>
      error instanceof HostScannerError && error.code === 'HOST_ROOT_NOT_DIRECTORY');
    await assert.rejects(() => scanHostCapabilities([]), (error: unknown) =>
      error instanceof HostScannerError && error.code === 'HOST_ROOT_NOT_FOUND');
  } finally { await f.cleanup(); }
});

test('scan stays strictly inside the explicit roots', async () => {
  const project = await fixtureWith([
    ['skills/project/SKILL.md', '---\nid: skill.project\nversion: 1.0.0\n---\nbody\n'],
  ]);
  const other = await fixtureWith([
    ['skills/other/SKILL.md', '---\nid: skill.other\nversion: 1.0.0\n---\nbody\n'],
    ['.mcp.json', { mcpServers: { 'other.server': { command: 'node' } } }],
  ]);
  try {
    const onlyProject = await scanHostCapabilities([project.root]);
    assert.deepEqual(onlyProject.entries.map(e => e.id), ['skill.project']);
    // The second root is scanned independently; nothing from project leaks in.
    const onlyOther = await scanHostCapabilities([other.root]);
    assert.deepEqual(onlyOther.entries.map(e => e.id), ['other.server', 'skill.other']);
    // Passing both roots discovers both, each confined to its own root.
    const both = await scanHostCapabilities([project.root, other.root]);
    assert.deepEqual(both.entries.map(e => e.id).sort(), ['other.server', 'skill.other', 'skill.project']);
    assert.equal(both.roots.length, 2);
  } finally {
    await project.cleanup();
    await other.cleanup();
  }
});

test('a root passed twice is scanned once', async () => {
  const f = await fixtureWith([
    ['.mcp.json', { mcpServers: { 'fixture.a': { command: 'node' } } }],
  ]);
  try {
    const snapshot = await scanHostCapabilities([f.root, f.root]);
    assert.equal(snapshot.entries.length, 1);
    assert.equal(snapshot.roots.length, 1);
  } finally { await f.cleanup(); }
});

test('snapshot digest is deterministic over the same roots', async () => {
  const f = await fixtureWith([
    ['skills/deploy/SKILL.md', '---\nid: skill.deploy\nversion: 1.0.0\n---\nbody\n'],
    ['.mcp.json', { mcpServers: { 'fixture.a': { command: 'node', env: { TOKEN: 'v' } } } }],
    ['plugins/p/manifest.json', { id: 'plugin.p', version: '1.0.0' }],
  ]);
  try {
    const first = await scanHostCapabilities([f.root]);
    const second = await scanHostCapabilities([f.root]);
    assert.deepEqual(first, second);
    assert.equal(first.snapshot_digest, second.snapshot_digest);
    assert.match(first.snapshot_digest, /^[a-f0-9]{64}$/u);
    // The digest binds roots, entries and limitations; tampering changes it.
    const recomputedTampered = createHash('sha256')
      .update(canonicalJson({ roots: first.roots, entries: [], limitations: first.limitations }))
      .digest('hex');
    assert.notEqual(recomputedTampered, first.snapshot_digest);
  } finally { await f.cleanup(); }
});

test('entry digests bind the summary payload', async () => {
  const f = await fixtureWith([
    ['.mcp.json', { mcpServers: { 'fixture.a': { command: 'node' } } }],
  ]);
  try {
    const first = await scanHostCapabilities([f.root]);
    const second = await scanHostCapabilities([f.root]);
    const entry = first.entries[0]!;
    assert.equal(entry.digest.length, 64);
    assert.equal(second.entries[0]!.digest, entry.digest);
  } finally { await f.cleanup(); }
});

test('depth and file limits bound the walk', async () => {
  const deep: Array<[string, string]> = [];
  for (let level = 0; level < 8; level += 1) {
    deep.push([`a/b/c/d${level}/SKILL.md`, `---\nid: skill.deep\nversion: 1.0.0\n---\nbody\n`]);
  }
  const f = await fixtureWith(deep);
  try {
    const limited = await scanHostCapabilities([f.root], { maxDepth: 2 });
    assert.equal(limited.entries.length, 0);
  } finally { await f.cleanup(); }

  const many: Array<[string, string]> = [];
  for (let index = 0; index < 12; index += 1) {
    many.push([`files/f${index}/SKILL.md`, `---\nid: skill.f${index}\nversion: 1.0.0\n---\nbody\n`]);
  }
  const f2 = await fixtureWith(many);
  try {
    const capped = await scanHostCapabilities([f2.root], { maxFiles: 3 });
    assert.equal(capped.entries.length, 3);
    assert.ok(capped.limitations.some(l => l.includes('scan limit reached')));
  } finally { await f2.cleanup(); }
});

test('unparseable configs are quarantined as limitations, not entries', async () => {
  const f = await fixtureWith([
    ['.mcp.json', '{ not json'],
    ['skills/bad/SKILL.md', 'no frontmatter here\n'],
  ]);
  try {
    const snapshot = await scanHostCapabilities([f.root]);
    assert.equal(snapshot.entries.length, 1);
    const skill = snapshot.entries.find(e => e.kind === 'skill')!;
    assert.equal(skill.id, 'skills.bad');
    assert.ok(snapshot.limitations.some(l => l.includes('unparseable MCP config')));
  } finally { await f.cleanup(); }
});
