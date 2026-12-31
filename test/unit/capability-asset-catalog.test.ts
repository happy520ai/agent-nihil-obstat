import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  CapabilityAssetCatalogError,
  buildCapabilityAssetCatalog,
  discoverCapabilityAssets,
  readCapabilityAssetCatalog,
  resolveCapabilityAsset,
  writeCapabilityAssetCatalog,
} from '../../src/capabilities/asset-catalog.ts';
import { capabilityAssetExamples, capabilityContentDigest, type CapabilityAsset } from '../../src/capabilities/asset-contract.ts';

const NOW = '2026-12-11T00:00:00.000Z';

async function fixture(): Promise<{ root: string; assets: CapabilityAsset[]; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'ano-capability-catalog-'));
  const assets = capabilityAssetExamples().map(asset => ({ ...asset, status: 'active' as const }));
  for (const asset of assets) {
    const path = join(root, 'capabilities', 'assets', asset.kind, asset.id, `${asset.version}.json`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify(asset)}\n`);
  }
  return { root, assets, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function toErrorCode(code: string) {
  return (error: unknown) => error instanceof Error && (error as { code?: string }).code === code;
}

test('catalog is rebuildable, metadata-only and deterministic for the same source files', async () => {
  const f = await fixture();
  try {
    const first = await buildCapabilityAssetCatalog(f.root, NOW);
    const second = await buildCapabilityAssetCatalog(f.root, NOW);
    assert.deepEqual(first.catalog, second.catalog);
    assert.equal(first.catalog.entries.length, f.assets.length);
    const serialized = JSON.stringify(first.catalog);
    for (const asset of f.assets) {
      assert.ok(serialized.includes(asset.content_digest));
      assert.ok(!serialized.includes(JSON.stringify(asset.content)));
    }
    assert.deepEqual(first.quarantined, []);
  } finally { await f.cleanup(); }
});

test('persisted index is project-bound and can be rebuilt from authoritative asset files', async () => {
  const f = await fixture();
  const other = await mkdtemp(join(tmpdir(), 'ano-capability-other-'));
  try {
    const built = await buildCapabilityAssetCatalog(f.root, NOW);
    await writeCapabilityAssetCatalog(f.root, built.catalog);
    const persisted = await readCapabilityAssetCatalog(f.root);
    assert.deepEqual(persisted, built.catalog);
    await assert.rejects(() => readCapabilityAssetCatalog(other), toErrorCode('CATALOG_INVALID'));
    await assert.rejects(() => writeCapabilityAssetCatalog(other, built.catalog), toErrorCode('CATALOG_SCOPE_MISMATCH'));
    const rebuilt = await buildCapabilityAssetCatalog(f.root, NOW);
    assert.deepEqual(rebuilt.catalog.entries, persisted.entries);
  } finally {
    await f.cleanup();
    await rm(other, { recursive: true, force: true });
  }
});

test('discover filters metadata and exact resolution binds project, path, version, source and status', async () => {
  const f = await fixture();
  try {
    const built = await buildCapabilityAssetCatalog(f.root, NOW);
    const discovered = discoverCapabilityAssets(built.catalog, { kind: 'tool', status: 'active' });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0]!.id, 'example.tool');
    const entry = discovered[0]!;
    const resolved = await resolveCapabilityAsset(f.root, built.catalog, {
      project_id: built.catalog.project_id, kind: entry.kind, id: entry.id, version: entry.version, now: NOW,
    });
    assert.equal(resolved.evidence.content_digest, entry.content_digest);
    assert.equal(resolved.evidence.source_ref, f.assets.find(asset => asset.id === entry.id)!.owner_or_source.source_ref);
    assert.equal(resolved.evidence.status, 'active');
    await assert.rejects(() => resolveCapabilityAsset(f.root, built.catalog, {
      project_id: '0'.repeat(64), kind: entry.kind, id: entry.id, version: entry.version, now: NOW,
    }), toErrorCode('CATALOG_SCOPE_MISMATCH'));
    await assert.rejects(() => resolveCapabilityAsset(f.root, built.catalog, {
      project_id: built.catalog.project_id, kind: entry.kind, id: entry.id, version: '2.0.0', now: NOW,
    }), toErrorCode('ASSET_NOT_FOUND'));
  } finally { await f.cleanup(); }
});

test('unreviewed, revoked, future and expired assets are indexed but never resolved as usable', async () => {
  const f = await fixture();
  try {
    const cases: Array<[number, Partial<CapabilityAsset>, string]> = [
      [0, { status: 'draft' }, 'ASSET_NOT_USABLE'],
      [1, { status: 'revoked' }, 'ASSET_NOT_USABLE'],
      [2, { effective_from: '2026-12-12T00:00:00.000Z' }, 'ASSET_NOT_USABLE'],
      [3, { effective_from: '2026-01-01T00:00:00.000Z', effective_to: '2026-12-10T00:00:00.000Z' }, 'ASSET_NOT_USABLE'],
    ];
    for (const [index, patch, expected] of cases) {
      const asset = f.assets[index]!;
      const changed = { ...asset, ...patch, content_digest: capabilityContentDigest(asset.kind, asset.content) };
      const path = join(f.root, 'capabilities', 'assets', asset.kind, asset.id, `${asset.version}.json`);
      await writeFile(path, JSON.stringify(changed));
      const built = await buildCapabilityAssetCatalog(f.root, NOW);
      const entry = built.catalog.entries.find(item => item.id === asset.id)!;
      await assert.rejects(() => resolveCapabilityAsset(f.root, built.catalog, {
        project_id: built.catalog.project_id, kind: entry.kind, id: entry.id, version: entry.version, now: NOW,
      }), toErrorCode(expected));
      await writeFile(path, JSON.stringify(asset));
    }
  } finally { await f.cleanup(); }
});

test('digest drift after indexing is refused instead of returning stale metadata', async () => {
  const f = await fixture();
  try {
    const built = await buildCapabilityAssetCatalog(f.root, NOW);
    const asset = f.assets[0]!;
    const path = join(f.root, 'capabilities', 'assets', asset.kind, asset.id, `${asset.version}.json`);
    await writeFile(path, JSON.stringify({ ...asset, content_digest: '0'.repeat(64) }));
    const entry = built.catalog.entries.find(item => item.id === asset.id)!;
    await assert.rejects(() => resolveCapabilityAsset(f.root, built.catalog, {
      project_id: built.catalog.project_id, kind: entry.kind, id: entry.id, version: entry.version, now: NOW,
    }), toErrorCode('ASSET_SOURCE_DRIFT'));
  } finally { await f.cleanup(); }
});

test('a non-directory asset root fails closed with an unsafe-path error', async () => {
  const f = await fixture();
  try {
    const assetDirectory = join(f.root, 'capabilities', 'assets');
    await rm(assetDirectory, { recursive: true, force: true });
    await writeFile(assetDirectory, 'not a directory');
    await assert.rejects(() => buildCapabilityAssetCatalog(f.root, NOW), toErrorCode('UNSAFE_PATH'));
  } finally { await f.cleanup(); }
});

test('invalid source files and identity-mismatched paths are quarantined', async () => {
  const f = await fixture();
  try {
    const invalidPath = join(f.root, 'capabilities', 'assets', 'skill', 'malformed.json');
    await mkdir(dirname(invalidPath), { recursive: true });
    await writeFile(invalidPath, '{bad json');
    const wrongPathAsset = { ...f.assets[0]! };
    const wrongPath = join(f.root, 'capabilities', 'assets', wrongPathAsset.kind, 'different.identity', `${wrongPathAsset.version}.json`);
    await mkdir(dirname(wrongPath), { recursive: true });
    await writeFile(wrongPath, JSON.stringify({ ...wrongPathAsset, content_digest: capabilityContentDigest(wrongPathAsset.kind, wrongPathAsset.content) }));
    const built = await buildCapabilityAssetCatalog(f.root, NOW);
    assert.ok(built.quarantined.some(item => item.path.endsWith('malformed.json') && item.code === 'INVALID_ASSET'));
    assert.ok(built.quarantined.some(item => item.path.includes('different.identity') && item.code === 'PATH_MISMATCH'));
    assert.ok(!built.catalog.entries.some(item => item.asset_path.includes('different.identity')));
  } finally { await f.cleanup(); }
});

test('symlinked asset files are refused and the catalog never follows them outside authority root', async () => {
  const f = await fixture();
  const outside = await mkdtemp(join(tmpdir(), 'ano-capability-outside-'));
  try {
    const asset = f.assets[0]!;
    const source = join(outside, 'outside.json');
    await writeFile(source, JSON.stringify(asset));
    const link = join(f.root, 'capabilities', 'assets', asset.kind, asset.id, 'link.json');
    await symlink(source, link);
    const built = await buildCapabilityAssetCatalog(f.root, NOW);
    assert.ok(built.quarantined.some(item => item.path.endsWith('link.json') && item.code === 'SYMLINK'));
    assert.equal(built.catalog.entries.length, f.assets.length);
  } finally {
    await f.cleanup();
    await rm(outside, { recursive: true, force: true });
  }
});

test('a catalog copied from another project is rejected before resolving files', async () => {
  const f = await fixture();
  const other = await fixture();
  try {
    const catalog = (await buildCapabilityAssetCatalog(f.root, NOW)).catalog;
    const entry = catalog.entries[0]!;
    await assert.rejects(() => resolveCapabilityAsset(other.root, catalog, {
      project_id: catalog.project_id, kind: entry.kind, id: entry.id, version: entry.version, now: NOW,
    }), toErrorCode('CATALOG_SCOPE_MISMATCH'));
  } finally {
    await f.cleanup();
    await other.cleanup();
  }
});
