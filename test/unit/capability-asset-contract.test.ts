import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import {
  CAPABILITY_ASSET_KINDS,
  CAPABILITY_ASSET_SCHEMA,
  capabilityContentDigest,
  assertCapabilityRuntimeCompatible,
  assertCapabilityStatusTransition,
  assertCapabilityVersion,
  capabilityAssetExamples,
  capabilityAssetUsability,
  compareCapabilityVersions,
  createCapabilityAsset,
  assertDescribedOnlyContent,
  DESCRIBED_ONLY_CAPABILITY_KINDS,
  mcpAssetSchema,
  pluginAssetSchema,
  validateCapabilityAsset,
  type CapabilityAsset,
} from '../../src/capabilities/asset-contract.ts';
import {
  buildCapabilityAssetCatalog,
  isCapabilityAssetKind,
  resolveCapabilityAsset,
  writeCapabilityAssetCatalog,
  type CapabilityAssetCatalog,
} from '../../src/capabilities/asset-catalog.ts';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const NOW = '2026-12-11T00:00:00.000Z';

function knowledge(overrides: Record<string, unknown> = {}): CapabilityAsset {
  const example = capabilityAssetExamples().find(asset => asset.kind === 'knowledge')!;
  return { ...example, ...overrides } as CapabilityAsset;
}

test('all six capability kinds have strict valid, digest-bound synthetic examples', () => {
  const examples = capabilityAssetExamples();
  assert.deepEqual(examples.map(asset => asset.kind), ['knowledge', 'skill', 'tool', 'workflow', 'mcp', 'plugin']);
  assert.ok(examples.every(asset => asset.schema === CAPABILITY_ASSET_SCHEMA));
  assert.ok(examples.every(asset => /^[a-f0-9]{64}$/u.test(asset.content_digest)));
  for (const example of examples) assert.deepEqual(validateCapabilityAsset(example), example);
  assert.equal(examples.find(asset => asset.kind === 'knowledge')?.content && 'claims' in examples[0]!.content, true);
  assert.equal(examples.find(asset => asset.kind === 'tool')?.kind, 'tool');
});

type McpAsset = z.infer<typeof mcpAssetSchema>;
type PluginAsset = z.infer<typeof pluginAssetSchema>;

function mcp(overrides: Record<string, unknown> = {}): McpAsset {
  const example = capabilityAssetExamples().find(asset => asset.kind === 'mcp')!;
  return { ...example, ...overrides } as McpAsset;
}

function plugin(overrides: Record<string, unknown> = {}): PluginAsset {
  const example = capabilityAssetExamples().find(asset => asset.kind === 'plugin')!;
  return { ...example, ...overrides } as PluginAsset;
}

test('mcp and plugin assets are described-only, digest-bound and pass the shared lifecycle gates', () => {
  for (const asset of [mcp(), plugin()]) {
    assert.deepEqual(validateCapabilityAsset(asset), asset);
    assert.equal(asset.content.execution, 'described-only');
    assert.ok(asset.content.permissions.length >= 1);
    assert.ok(asset.content.side_effects.includes('none'));
    assert.doesNotThrow(() => assertCapabilityStatusTransition('draft', 'reviewed'));
    assert.deepEqual(capabilityAssetUsability({ ...asset, status: 'active' }, NOW), { usable: true, reason: 'active' });
    assert.deepEqual(assertCapabilityVersion(asset, [asset]), asset);
    assert.deepEqual(assertCapabilityRuntimeCompatible(asset, '1.0.0'), asset);
  }
});

test('mcp and plugin content never accepts secret-bearing or executable fields', () => {
  const scanIssues: Array<{ path: (string | number)[]; message: string }> = [];
  const scanCtx = { addIssue: (issue: { path: (string | number)[]; message: string }) => scanIssues.push(issue) };
  const sensitiveKeys = ['api_key', 'env_vars', 'command', 'args', 'credentials', 'auth_header', 'session_token'];
  for (const asset of [mcp(), plugin()]) {
    for (const key of sensitiveKeys) {
      // A sensitive key is refused wherever it appears: unknown top-level keys are
      // refused by the strict schema, and the described-only scan refuses them at any depth.
      assert.throws(
        () => validateCapabilityAsset({ ...asset, content: { ...asset.content, [key]: 'must-not-be-stored' } }),
        /secret-bearing or executable fields|Unrecognized key/u,
      );
      const before = scanIssues.length;
      assertDescribedOnlyContent({ [key]: 'must-not-be-stored' }, scanCtx as never);
      assert.equal(scanIssues.length, before + 1);
      assert.match(scanIssues.at(-1)!.message, /secret-bearing or executable fields/u);
    }
  }
  assert.throws(() => validateCapabilityAsset({ ...mcp(), content: { ...mcp().content, execution: 'executable' } }), /execution/u);
  assert.throws(() => validateCapabilityAsset({ ...plugin(), content: { ...plugin().content, execution: 'described-only', extra: 'ignored?' } }), /Unrecognized key/u);
});

test('described-only content scanning recurses into nested objects and arrays', () => {
  const issues: Array<{ path: (string | number)[]; message: string }> = [];
  const ctx = { addIssue: (issue: { path: (string | number)[]; message: string }) => issues.push(issue) };
  assertDescribedOnlyContent({ summary: 'ok', declared_tools: ['fixture.lookup'], nested: { command: 'run-me' } }, ctx as never);
  assert.deepEqual(issues.map(issue => issue.path), [['content', 'nested', 'command']]);
  assertDescribedOnlyContent({ a: [{ b: { api_key: 'x' } }] }, ctx as never);
  assert.equal(issues.length, 2);
  assertDescribedOnlyContent({ summary: 'ok' }, ctx as never);
  assert.equal(issues.length, 2);
});

test('mcp and plugin transport, tool and permission scopes stay within their declared bounds', () => {
  assert.throws(() => validateCapabilityAsset({ ...mcp(), content: { ...mcp().content, transport: 'websocket' } }), /transport/u);
  assert.throws(() => validateCapabilityAsset({ ...mcp(), content: { ...mcp().content, declared_tools: [] } }), /declared_tools/u);
  assert.throws(() => validateCapabilityAsset({ ...mcp(), content: { ...mcp().content, permissions: [] } }), /permissions/u);
  assert.throws(() => validateCapabilityAsset({ ...plugin(), content: { ...plugin().content, permissions: ['delete'] } }), /permissions/u);
  assert.throws(() => validateCapabilityAsset({ ...plugin(), content: { ...plugin().content, source_ref: '' } }), /source_ref/u);
});

test('the contract union narrows to the described-only kinds and rejects unknown kinds', () => {
  assert.deepEqual([...DESCRIBED_ONLY_CAPABILITY_KINDS], ['mcp', 'plugin']);
  for (const kind of DESCRIBED_ONLY_CAPABILITY_KINDS) {
    const asset = capabilityAssetExamples().find(item => item.kind === kind)!;
    if (kind === 'mcp') assert.ok(mcpAssetSchema.safeParse(asset).success);
    else assert.ok(pluginAssetSchema.safeParse(asset).success);
  }
  assert.equal(mcpAssetSchema.safeParse(plugin()).success, false);
  assert.equal(pluginAssetSchema.safeParse(mcp()).success, false);
  assert.throws(() => validateCapabilityAsset({ ...mcp(), kind: 'prompt' }), /kind/u);
  assert.throws(() => validateCapabilityAsset({ ...mcp(), kind: 'mcp', content: { ...mcp().content, summary: 'x' } }), /ASSET_DIGEST_MISMATCH/u);
});

test('shared required fields and unknown kinds or extra fields fail closed', () => {
  const valid = knowledge();
  const { content_digest: _digest, ...withoutDigest } = valid;
  assert.throws(() => validateCapabilityAsset(withoutDigest), /content_digest/u);
  assert.throws(() => validateCapabilityAsset({ ...valid, kind: 'prompt' }), /kind/u);
  assert.throws(() => validateCapabilityAsset({ ...valid, extra: 'ignored?' }), /Unrecognized key/u);
});

test('content digest is deterministic across object key order and mismatches are rejected', () => {
  const valid = knowledge();
  const content = valid.content as { claims: Array<Record<string, unknown>>; description: string; title: string };
  const reorderedContent = {
    claims: content.claims.map(claim => ({
      captured_at: claim.captured_at,
      source_digest: claim.source_digest,
      locator: claim.locator,
      source_ref: claim.source_ref,
      field: claim.field,
    })),
    description: content.description,
    title: content.title,
  };
  const reordered = createCapabilityAsset({ ...valid, content: reorderedContent } as never);
  assert.equal(reordered.content_digest, valid.content_digest);
  assert.throws(
    () => validateCapabilityAsset({ ...valid, content: { ...valid.content, description: 'tampered' } }),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'ASSET_DIGEST_MISMATCH',
  );
});

test('semantic versions compare by numeric major, minor and patch components', () => {
  assert.equal(compareCapabilityVersions('1.9.0', '1.10.0'), -1);
  assert.equal(compareCapabilityVersions('2.0.0', '1.99.99'), 1);
  assert.equal(compareCapabilityVersions('1.2.3', '1.2.3'), 0);
  assert.throws(() => compareCapabilityVersions('01.0.0', '1.0.0'), /invalid semantic version/u);
});

test('runtime compatibility requires the declared contract major and minimum runtime version', () => {
  const current = knowledge();
  assert.deepEqual(assertCapabilityRuntimeCompatible(current, '1.0.0'), current);
  assert.throws(
    () => assertCapabilityRuntimeCompatible(current, '0.9.9'),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'ASSET_RUNTIME_INCOMPATIBLE',
  );
  assert.throws(
    () => assertCapabilityRuntimeCompatible(current, '1.0.0', 2),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'ASSET_RUNTIME_INCOMPATIBLE',
  );
});

test('same id and version are immutable; exact replay is idempotent and conflicting content is rejected', () => {
  const current = knowledge();
  assert.deepEqual(assertCapabilityVersion(current, [current]), current);
  const conflicting = createCapabilityAsset({ ...current, content: { ...current.content, description: 'different' } } as never);
  assert.throws(
    () => assertCapabilityVersion(conflicting, [current]),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'ASSET_VERSION_CONFLICT',
  );
  assert.throws(
    () => assertCapabilityVersion({ ...current, version: '0.9.0' }, [current]),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'ASSET_VERSION_REGRESSION',
  );
});

test('status transitions require explicit review and approval; revocation is terminal', () => {
  assert.doesNotThrow(() => assertCapabilityStatusTransition('draft', 'reviewed'));
  assert.doesNotThrow(() => assertCapabilityStatusTransition('reviewed', 'approved'));
  assert.doesNotThrow(() => assertCapabilityStatusTransition('approved', 'active'));
  assert.doesNotThrow(() => assertCapabilityStatusTransition('active', 'revoked'));
  assert.throws(() => assertCapabilityStatusTransition('draft', 'active'), /cannot transition/u);
  assert.throws(() => assertCapabilityStatusTransition('revoked', 'active'), /cannot transition/u);
});

test('effective interval is half-open and only active assets are usable', () => {
  const active = knowledge({ status: 'active', effective_from: '2026-12-10T00:00:00.000Z', effective_to: '2026-12-12T00:00:00.000Z' });
  assert.deepEqual(capabilityAssetUsability(active, NOW), { usable: true, reason: 'active' });
  assert.deepEqual(capabilityAssetUsability(active, '2026-12-12T00:00:00.000Z'), { usable: false, reason: 'expired' });
  assert.deepEqual(capabilityAssetUsability({ ...active, status: 'revoked' }, NOW), { usable: false, reason: 'not_active' });
  assert.deepEqual(capabilityAssetUsability({ ...active, effective_from: '2026-12-13T00:00:00.000Z', effective_to: null }, NOW), { usable: false, reason: 'not_yet_effective' });
  assert.throws(() => capabilityAssetUsability({ ...active, content: { ...active.content, description: 'different' } }, NOW), /ASSET_DIGEST_MISMATCH/u);
  const badInterval = {
    ...active,
    effective_to: active.effective_from,
    content_digest: capabilityContentDigest(active.kind, active.content),
  };
  assert.throws(() => validateCapabilityAsset(badInterval), /effective_to/u);
});

test('catalog kind narrowing accepts all six contract kinds and rejects everything else', async () => {
  assert.deepEqual([...CAPABILITY_ASSET_KINDS], ['knowledge', 'skill', 'tool', 'workflow', 'mcp', 'plugin']);
  for (const kind of CAPABILITY_ASSET_KINDS) assert.ok(isCapabilityAssetKind(kind));
  assert.ok(isCapabilityAssetKind('mcp'));
  assert.ok(isCapabilityAssetKind('plugin'));
  assert.ok(!isCapabilityAssetKind('prompt'));
  assert.ok(!isCapabilityAssetKind(''));
  const root = await mkdtemp(join(tmpdir(), 'ano-capability-contract-'));
  try {
    for (const asset of capabilityAssetExamples()) {
      const path = join(root, 'capabilities', 'assets', asset.kind, asset.id, `${asset.version}.json`);
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, JSON.stringify({ ...asset, status: 'active' }));
    }
    const built = await buildCapabilityAssetCatalog(root, NOW);
    assert.equal(built.catalog.entries.length, 6);
    assert.deepEqual(built.quarantined, []);
    const catalog: CapabilityAssetCatalog = built.catalog;
    for (const entry of catalog.entries) {
      const resolved = await resolveCapabilityAsset(root, catalog, {
        project_id: catalog.project_id, kind: entry.kind, id: entry.id, version: entry.version, now: NOW,
      });
      assert.equal(resolved.asset.id, entry.id);
    }
    const persisted = await writeCapabilityAssetCatalog(root, catalog);
    assert.equal(persisted, undefined);
    const mcpEntry = catalog.entries.find(entry => entry.kind === 'mcp')!;
    const pluginEntry = catalog.entries.find(entry => entry.kind === 'plugin')!;
    assert.equal(mcpEntry.asset_path, 'capabilities/assets/mcp/example.mcp/1.0.0.json');
    assert.equal(pluginEntry.asset_path, 'capabilities/assets/plugin/example.plugin/1.0.0.json');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
