import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CAPABILITY_ASSET_SCHEMA,
  capabilityContentDigest,
  assertCapabilityRuntimeCompatible,
  assertCapabilityStatusTransition,
  assertCapabilityVersion,
  capabilityAssetExamples,
  capabilityAssetUsability,
  compareCapabilityVersions,
  createCapabilityAsset,
  validateCapabilityAsset,
  type CapabilityAsset,
} from '../../src/capabilities/asset-contract.ts';

const NOW = '2026-12-11T00:00:00.000Z';

function knowledge(overrides: Record<string, unknown> = {}): CapabilityAsset {
  const example = capabilityAssetExamples().find(asset => asset.kind === 'knowledge')!;
  return { ...example, ...overrides } as CapabilityAsset;
}

test('all four capability kinds have strict valid, digest-bound synthetic examples', () => {
  const examples = capabilityAssetExamples();
  assert.deepEqual(examples.map(asset => asset.kind), ['knowledge', 'skill', 'tool', 'workflow']);
  assert.ok(examples.every(asset => asset.schema === CAPABILITY_ASSET_SCHEMA));
  assert.ok(examples.every(asset => /^[a-f0-9]{64}$/u.test(asset.content_digest)));
  for (const example of examples) assert.deepEqual(validateCapabilityAsset(example), example);
  assert.equal(examples.find(asset => asset.kind === 'knowledge')?.content && 'claims' in examples[0]!.content, true);
  assert.equal(examples.find(asset => asset.kind === 'tool')?.kind, 'tool');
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
