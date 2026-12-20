import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  AssetLifecycleError,
  createAssetLifecycleLedger,
  readAssetLifecycleLedger,
  verifyAssetLifecycleChain,
  type AssetLifecycleDecisionInput,
  type AssetLifecycleVerifier,
  type AssetLifecycleVerifierRequest,
  type VerifiedReviewer,
} from '../../src/capabilities/asset-lifecycle.ts';

const NOW = '2026-12-11T00:00:00.000Z';
const PROJECT_ID = 'a'.repeat(64);

function binding(
  overrides: Partial<AssetLifecycleDecisionInput> & { target_version?: string; target_content_digest?: string } = {},
): AssetLifecycleDecisionInput & { target_version: string; target_content_digest: string } {
  return {
    kind: 'tool',
    id: 'example.tool',
    version: '1.0.0',
    content_digest: 'b'.repeat(64),
    project_id: PROJECT_ID,
    evidence_ref: 'test://capability-asset-lifecycle',
    target_version: '1.0.0',
    target_content_digest: 'b'.repeat(64),
    ...overrides,
  };
}

function verifier(
  behavior: (request: AssetLifecycleVerifierRequest) => VerifiedReviewer | Promise<VerifiedReviewer>,
): AssetLifecycleVerifier {
  return behavior;
}

const AUTHORIZED: VerifiedReviewer = {
  reviewer_id: 'reviewer-synthetic',
  authorization_id: 'auth-synthetic',
  scopes: ['candidate', 'review', 'approve', 'activate', 'revoke', 'rollback'],
};

const REVIEW_ONLY: VerifiedReviewer = { ...AUTHORIZED, scopes: ['review'] };

function toErrorCode(code: string) {
  return (error: unknown) => error instanceof AssetLifecycleError && error.code === code;
}

async function ledgerFixture() {
  const root = await mkdtemp(join(tmpdir(), 'ano-capability-lifecycle-'));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('happy path records candidate, review, approve and activate with a verifier-vouched reviewer', async () => {
  const f = await ledgerFixture();
  try {
    const calls: AssetLifecycleVerifierRequest[] = [];
    const ledger = await createAssetLifecycleLedger({
      root: f.root,
      verifier: async request => {
        calls.push(request);
        return AUTHORIZED;
      },
      now: () => NOW,
    });
    assert.equal(ledger.file_backed, true);
    const candidate = await ledger.candidate(binding());
    const reviewed = await ledger.review(binding());
    const approved = await ledger.approve(binding());
    const active = await ledger.activate(binding());
    assert.deepEqual([candidate.from_status, reviewed.from_status, approved.from_status, active.from_status], [null, 'draft', 'reviewed', 'approved']);
    assert.deepEqual([candidate.to_status, reviewed.to_status, approved.to_status, active.to_status], ['draft', 'reviewed', 'approved', 'active']);
    assert.deepEqual(calls.map(call => call.action), ['candidate', 'review', 'approve', 'activate']);
    assert.equal(calls[0]!.binding.content_digest, 'b'.repeat(64));
    assert.equal(ledger.status(binding()), 'active');
    assert.equal(ledger.records().length, 4);
    assert.deepEqual(ledger.replay(), ledger.records());
    const persisted = await readAssetLifecycleLedger(f.root);
    assert.deepEqual(persisted, ledger.records());
    const raw = JSON.parse(await readFile(join(f.root, '.ano', 'capability-assets', 'lifecycle.json'), 'utf8'));
    const keys = Object.keys(raw.records[0]!);
    assert.deepEqual(keys, [
      'action', 'at', 'binding', 'evidence_ref', 'from_status', 'prev_digest', 'reason', 'record_digest', 'reviewer', 'schema', 'seq', 'to_status',
    ]);
    assert.deepEqual(Object.keys(raw.records[0]!.binding).sort(), ['content_digest', 'id', 'kind', 'project_id', 'version']);
    assert.ok(!('content' in raw.records[0]!.binding));
  } finally { await f.cleanup(); }
});

test('unauthenticated or unauthorized reviewers fail closed before any record is appended', async () => {
  const f = await ledgerFixture();
  try {
    const throwing = await createAssetLifecycleLedger({ root: f.root, verifier: () => { throw new Error('no host identity'); } });
    await assert.rejects(() => throwing.candidate(binding()), toErrorCode('LIFECYCLE_VERIFIER_FAILED'));

    const anonymous = await createAssetLifecycleLedger({ root: f.root, verifier: () => ({ reviewer_id: 'x', authorization_id: 'y', scopes: [] }) });
    await assert.rejects(() => anonymous.candidate(binding()), toErrorCode('REVIEWER_UNAUTHENTICATED'));

    const unverifiable = await createAssetLifecycleLedger({ root: f.root, verifier: () => undefined as unknown as VerifiedReviewer });
    await assert.rejects(() => unverifiable.candidate(binding()), toErrorCode('REVIEWER_UNAUTHENTICATED'));

    const restricted = await createAssetLifecycleLedger({ root: f.root, verifier: async () => REVIEW_ONLY });
    await assert.rejects(() => restricted.candidate(binding()), toErrorCode('REVIEWER_UNAUTHORIZED'));
    await assert.rejects(() => restricted.approve(binding()), toErrorCode('REVIEWER_UNAUTHORIZED'));
    await assert.rejects(() => restricted.rollback(binding({ target_version: '0.9.0', target_content_digest: 'c'.repeat(64) })), toErrorCode('REVIEWER_UNAUTHORIZED'));
    assert.equal(restricted.records().length, 0);
    assert.deepEqual(await readAssetLifecycleLedger(f.root), []);
  } finally { await f.cleanup(); }
});

test('binding tamper (digest or version mismatch) is refused and never mutates the ledger', async () => {
  const f = await ledgerFixture();
  try {
    const ledger = await createAssetLifecycleLedger({ root: f.root, verifier: async () => AUTHORIZED, now: () => NOW });
    await ledger.candidate(binding());
    await assert.rejects(
      () => ledger.review(binding({ content_digest: 'd'.repeat(64) })),
      toErrorCode('ASSET_BINDING_MISMATCH'),
    );
    await assert.rejects(
      () => ledger.review(binding({ version: '2.0.0' })),
      toErrorCode('ASSET_BINDING_MISMATCH'),
    );
    await assert.rejects(
      () => ledger.review(binding({ kind: 'knowledge' as const })),
      toErrorCode('ASSET_BINDING_MISMATCH'),
    );
    await assert.rejects(
      () => ledger.review(binding({ id: 'other.tool' })),
      toErrorCode('ASSET_BINDING_MISMATCH'),
    );
    assert.equal(ledger.records().length, 1);
    assert.equal(ledger.status(binding()), 'draft');
    const raw = JSON.parse(await readFile(join(f.root, '.ano', 'capability-assets', 'lifecycle.json'), 'utf8'));
    assert.equal(raw.records.length, 1);
  } finally { await f.cleanup(); }
});

test('invalid transitions fail closed: activate before approve, candidate twice, rollback to unknown target', async () => {
  const f = await ledgerFixture();
  try {
    const ledger = await createAssetLifecycleLedger({ root: f.root, verifier: async () => AUTHORIZED, now: () => NOW });
    await ledger.candidate(binding());
    await assert.rejects(() => ledger.activate(binding()), toErrorCode('ASSET_TRANSITION_INVALID'));
    await assert.rejects(() => ledger.candidate(binding()), toErrorCode('ASSET_TRANSITION_INVALID'));
    await assert.rejects(() => ledger.rollback(binding({ target_version: '0.9.0', target_content_digest: 'c'.repeat(64) })), toErrorCode('ASSET_TRANSITION_INVALID'));
    await ledger.review(binding());
    await assert.rejects(() => ledger.review(binding()), toErrorCode('ASSET_TRANSITION_INVALID'));
    await ledger.approve(binding());
    await ledger.activate(binding());
    await assert.rejects(() => ledger.rollback(binding({ target_version: '0.9.0', target_content_digest: 'c'.repeat(64) })), toErrorCode('ROLLBACK_TARGET_UNKNOWN'));
    await assert.rejects(() => ledger.rollback({ ...binding(), target_version: '1.0.0', target_content_digest: 'b'.repeat(64) }), toErrorCode('ROLLBACK_TARGET_UNKNOWN'));
    assert.equal(ledger.records().length, 4);
  } finally { await f.cleanup(); }
});

test('revoke is terminal and a revoked version can never be activated again', async () => {
  const f = await ledgerFixture();
  try {
    const ledger = await createAssetLifecycleLedger({ root: f.root, verifier: async () => AUTHORIZED, now: () => NOW });
    await ledger.candidate(binding());
    await ledger.review(binding());
    await ledger.approve(binding());
    await ledger.activate(binding());
    const revoked = await ledger.revoke(binding({ reason: 'superseded' }));
    assert.equal(revoked.to_status, 'revoked');
    assert.equal(ledger.status(binding()), 'revoked');
    await assert.rejects(() => ledger.activate(binding()), toErrorCode('ASSET_REVOKED'));
    await assert.rejects(() => ledger.review(binding()), toErrorCode('ASSET_TRANSITION_INVALID'));
    await assert.rejects(() => ledger.rollback(binding({ target_version: '1.0.0', target_content_digest: 'b'.repeat(64) })), toErrorCode('ASSET_TRANSITION_INVALID'));
    assert.equal(ledger.records().length, 5);
  } finally { await f.cleanup(); }
});

test('rollback reactivates a previously activated version and revokes the active one atomically', async () => {
  const f = await ledgerFixture();
  try {
    const ledger = await createAssetLifecycleLedger({ root: f.root, verifier: async () => AUTHORIZED, now: () => NOW });
    const v1 = binding({ version: '1.0.0', content_digest: 'b'.repeat(64) });
    const v2 = binding({ version: '2.0.0', content_digest: 'c'.repeat(64) });
    for (const version of [v1, v2]) {
      await ledger.candidate(version);
      await ledger.review(version);
      await ledger.approve(version);
      await ledger.activate(version);
    }
    assert.equal(ledger.status(v2), 'active');
    const rolled = await ledger.rollback({
      ...v2,
      target_version: '1.0.0',
      target_content_digest: 'b'.repeat(64),
      reason: 'v2 regression',
    });
    assert.equal(rolled.length, 2);
    assert.equal(ledger.status(v1), 'active');
    assert.equal(ledger.status(v2), 'revoked');
    const persisted = await readAssetLifecycleLedger(f.root);
    assert.deepEqual(persisted, ledger.records());
    await assert.rejects(
      () => ledger.rollback({ ...v2, target_version: '1.0.0', target_content_digest: 'b'.repeat(64) }),
      toErrorCode('ASSET_TRANSITION_INVALID'),
    );
  } finally { await f.cleanup(); }
});

test('audit records are hash-chained, tamper-evident and deterministic on replay', async () => {
  const f = await ledgerFixture();
  try {
    const ledger = await createAssetLifecycleLedger({ root: f.root, verifier: async () => AUTHORIZED, now: () => NOW });
    await ledger.candidate(binding());
    await ledger.review(binding());
    const records = ledger.records();
    assert.equal(records[0]!.prev_digest, null);
    assert.equal(records[1]!.prev_digest, records[0]!.record_digest);
    assert.deepEqual(ledger.replay(), records);

    const path = join(f.root, '.ano', 'capability-assets', 'lifecycle.json');
    const raw = JSON.parse(await readFile(path, 'utf8'));
    raw.records[1]!.binding.content_digest = 'e'.repeat(64);
    await writeFile(path, JSON.stringify(raw));
    await assert.rejects(() => readAssetLifecycleLedger(f.root), toErrorCode('LEDGER_TAMPERED'));
    assert.throws(() => verifyAssetLifecycleChain(raw.records), toErrorCode('LEDGER_TAMPERED'));
    assert.deepEqual(ledger.records().length, 2);
    assert.deepEqual(ledger.replay(), records);
    assert.equal(ledger.status(binding()), 'reviewed');
  } finally { await f.cleanup(); }
});

test('a ledger copied from another project root is rejected before records are trusted', async () => {
  const a = await ledgerFixture();
  const b = await ledgerFixture();
  try {
    const source = await createAssetLifecycleLedger({ root: a.root, verifier: async () => AUTHORIZED, now: () => NOW });
    await source.candidate(binding());
    const path = join(b.root, '.ano', 'capability-assets', 'lifecycle.json');
    await mkdir(join(b.root, '.ano', 'capability-assets'), { recursive: true });
    await writeFile(path, JSON.stringify({
      schema: 'ano.capability-asset-lifecycle/1',
      project_id: source.project_id,
      records: [],
    }));
    await assert.rejects(() => readAssetLifecycleLedger(b.root), toErrorCode('LIFECYCLE_SCOPE_MISMATCH'));
  } finally {
    await a.cleanup();
    await b.cleanup();
  }
});

test('mcp and plugin bindings complete candidate, review, approve and activate through the shared chain', async () => {
  for (const kind of ['mcp', 'plugin'] as const) {
    const f = await ledgerFixture();
    try {
      const ledger = await createAssetLifecycleLedger({ root: f.root, verifier: async () => AUTHORIZED, now: () => NOW });
      const input = binding({ kind, id: `example.${kind}`, evidence_ref: `test://capability-asset-lifecycle/${kind}` });
      await ledger.candidate(input);
      await ledger.review(input);
      await ledger.approve(input);
      const active = await ledger.activate(input);
      assert.equal(active.binding.kind, kind);
      assert.equal(ledger.status(input), 'active');
      assert.deepEqual(ledger.replay(), ledger.records());
      assert.deepEqual(await readAssetLifecycleLedger(f.root), ledger.records());
      assert.deepEqual(verifyAssetLifecycleChain(ledger.records()), ledger.records());
      const revoked = await ledger.revoke(input);
      assert.equal(revoked.to_status, 'revoked');
      await assert.rejects(() => ledger.activate(input), toErrorCode('ASSET_REVOKED'));
    } finally { await f.cleanup(); }
  }
});

test('unknown capability kinds are refused before any record is appended', async () => {
  const f = await ledgerFixture();
  try {
    const ledger = await createAssetLifecycleLedger({ root: f.root, verifier: async () => AUTHORIZED, now: () => NOW });
    await assert.rejects(() => ledger.candidate(binding({ kind: 'prompt' as never })), toErrorCode('LIFECYCLE_INVALID'));
    assert.equal(ledger.records().length, 0);
    assert.deepEqual(await readAssetLifecycleLedger(f.root), []);
  } finally { await f.cleanup(); }
});

test('in-memory ledger keeps the same fail-closed rules without touching disk', async () => {
  const calls: AssetLifecycleVerifierRequest[] = [];
  const ledger = await createAssetLifecycleLedger({
    project_id: PROJECT_ID,
    verifier: async request => {
      calls.push(request);
      return AUTHORIZED;
    },
    now: () => NOW,
  });
  assert.equal(ledger.file_backed, false);
  await ledger.candidate(binding());
  await ledger.review(binding());
  await ledger.approve(binding());
  assert.deepEqual(calls.map(call => call.action), ['candidate', 'review', 'approve']);
  await ledger.activate(binding());
  await assert.rejects(() => ledger.activate(binding({ version: '9.9.9' })), toErrorCode('ASSET_BINDING_MISMATCH'));
  assert.equal(ledger.records().length, 4);
  assert.deepEqual(ledger.replay(), ledger.records());
});
