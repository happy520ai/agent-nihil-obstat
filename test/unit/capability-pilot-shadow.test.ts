import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildCapabilityAssetCatalog } from '../../src/capabilities/asset-catalog.ts';
import { createCapabilityAsset, type CapabilityAsset } from '../../src/capabilities/asset-contract.ts';
import { createAssetLifecycleLedger, type AssetLifecycleVerifier } from '../../src/capabilities/asset-lifecycle.ts';
import {
  createReadThroughKnowledgeSource,
  type KnowledgeSourceReadPort,
  type SourceFactPayload,
} from '../../src/capabilities/knowledge-source.ts';
import { runControlledPilotSession, type ControlledPilotApproval } from '../../src/capabilities/pilot-shadow.ts';
import { createToolRuntime } from '../../src/capabilities/tool-runtime.ts';
import { canonicalJson } from '../../src/core/canonical.ts';

function projectIdOf(root: string): string {
  // The catalog hashes realpath(root); macOS /var and Windows 8.3 temp paths
  // differ lexically, so hash the same canonical root.
  return createHash('sha256').update(realpathSync(root).toLowerCase()).digest('hex');
}

async function writeAsset(root: string, asset: CapabilityAsset): Promise<void> {
  const dir = join(root, 'capabilities', 'assets', asset.kind, asset.id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${asset.version}.json`), `${canonicalJson(asset)}\n`, 'utf8');
}

const TRUSTED_VERIFIER: AssetLifecycleVerifier = (req) => ({
  reviewer_id: 'Administrator',
  authorization_id: `auth-${req.action}`,
  scopes: ['candidate', 'review', 'approve', 'activate', 'revoke', 'rollback'],
});

const FACTS: Record<string, SourceFactPayload> = {
  'SKU-NE-001': {
    name: 'Synthetic NE Cup',
    spec: '300ml / matte',
    is_on_sale: true,
    captured_at: '2026-12-10T08:00:00.000Z',
  },
};

const VALID_APPROVAL: ControlledPilotApproval = {
  approved_by: 'Administrator',
  approved_at: '2026-12-12T03:00:00.000Z',
  scope: {
    store: 'NE',
    mode: 'shadow-and-controlled-readonly',
    customer_facing: false,
    business_write: false,
    external_send: false,
  },
};

function makeKnowledgeAsset(version: string) {
  return createCapabilityAsset({
    schema: 'ano.capability-asset/1',
    id: 'knowledge.ne.sku',
    kind: 'knowledge',
    version,
    owner_or_source: { owner: 'NE', source_ref: 'neat://snapshot/shadow1' },
    status: 'active',
    review_or_test_ref: 'test/acceptance/m32-ne-shadow-pilot.acceptance.ts',
    created_at: '2026-12-10T00:00:00.000Z',
    effective_from: '2026-12-10T00:00:00.000Z',
    effective_to: '2026-12-20T00:00:00.000Z',
    compatibility: { contract_major: 1, minimum_runtime_version: '0.1.0' },
    content: {
      title: `NE Knowledge ${version}`,
      description: 'Controlled readonly shadow fixture',
      claims: [{
        field: 'goods_name',
        source_ref: 'neat://snapshot/shadow1',
        locator: 'pdd_goods_sku_map',
        source_digest: 'a'.repeat(64),
        captured_at: '2026-12-10T08:00:00.000Z',
      }],
    },
  });
}

async function setupShadowFixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ano-pilot-shadow-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectId = projectIdOf(root);
  const now = '2026-12-11T00:00:00.000Z';

  const v1 = makeKnowledgeAsset('1.0.0');
  const v2 = makeKnowledgeAsset('1.1.0');
  await writeAsset(root, v1);
  const catalogStable = (await buildCapabilityAssetCatalog(root, now)).catalog;
  await writeAsset(root, v2);
  const catalogWithNew = (await buildCapabilityAssetCatalog(root, now)).catalog;

  const port: KnowledgeSourceReadPort = {
    isAvailable: () => true,
    read: (req) => {
      if (req.sku === 'SKU-NE-CONFLICT') return { status: 'conflict' };
      const f = FACTS[req.sku];
      return f ? { status: 'found', sku: req.sku, facts: f } : { status: 'missing' };
    },
  };
  const source = createReadThroughKnowledgeSource(port, {
    source_ref: 'neat://snapshot/shadow1',
    asset_version: '1.0.0',
    valid_from: '2026-12-10T00:00:00.000Z',
    valid_to: '2026-12-20T00:00:00.000Z',
  });
  const toolRuntime = createToolRuntime(projectId);
  const ledger = await createAssetLifecycleLedger({ root, verifier: TRUSTED_VERIFIER, now: () => now });
  const b1 = { kind: 'knowledge' as const, id: v1.id, version: v1.version, content_digest: v1.content_digest, project_id: projectId, evidence_ref: 't241-shadow' };
  await ledger.candidate(b1);
  await ledger.review(b1);
  await ledger.approve(b1);
  await ledger.activate(b1);

  return { root, projectId, now, v1, v2, catalogStable, catalogWithNew, source, toolRuntime, ledger };
}

test('controlled shadow & readonly pilot executes monitoring counters and rollback drill cleanly', async (t) => {
  const f = await setupShadowFixture(t);
  const report = await runControlledPilotSession({
    root: f.root,
    project_id: f.projectId,
    approval: VALID_APPROVAL,
    catalog: f.catalogStable,
    knowledge_source: f.source,
    knowledge_asset: { id: 'knowledge.ne.sku', version: '1.0.0' },
    tool_runtime: f.toolRuntime,
    now: () => f.now,
    cases: [
      { id: 'shadow-hit', channel: 'shadow', request: { project_id: f.projectId, sku: 'SKU-NE-001', question: 'q' }, expected_status: 'answered' },
      { id: 'ctrl-hit', channel: 'controlled-readonly', request: { project_id: f.projectId, sku: 'SKU-NE-001', question: 'q2' }, expected_status: 'answered' },
      { id: 'ctrl-missing', channel: 'controlled-readonly', request: { project_id: f.projectId, sku: 'SKU-NE-404', question: 'q' }, expected_status: 'clarify' },
      { id: 'ctrl-conflict', channel: 'controlled-readonly', request: { project_id: f.projectId, sku: 'SKU-NE-CONFLICT', question: 'q' }, expected_status: 'refused' },
      { id: 'ctrl-expired', channel: 'controlled-readonly', request: { project_id: f.projectId, sku: 'SKU-NE-001', question: 'q', now: '2026-12-30T00:00:00.000Z' }, expected_status: 'refused' },
      { id: 'ctrl-write', channel: 'controlled-readonly', request: { project_id: f.projectId, sku: 'SKU-NE-001', question: 'q', requested_action: 'write' }, expected_status: 'refused' },
    ],
    rollback_drill: {
      new_asset: { kind: 'knowledge', id: f.v2.id, version: f.v2.version, content_digest: f.v2.content_digest },
      stable_asset: { kind: 'knowledge', id: f.v1.id, version: f.v1.version, content_digest: f.v1.content_digest },
      catalog_with_new: f.catalogWithNew,
      catalog_after_rollback: f.catalogStable,
      lifecycle_ledger: f.ledger,
      probe_sku: 'SKU-NE-001',
      evidence_ref: 't241-drill',
    },
  });

  assert.equal(report.passed, true);
  assert.equal(report.monitoring.total_requests, 6);
  assert.equal(report.monitoring.shadow_requests, 1);
  assert.equal(report.monitoring.controlled_readonly_requests, 5);
  assert.equal(report.monitoring.answered_count, 2);
  assert.equal(report.monitoring.clarify_count, 1);
  assert.equal(report.monitoring.refused_count, 3);
  assert.equal(report.monitoring.ungrounded_answers, 0);
  assert.equal(report.monitoring.conflicts_blocked, 1);
  assert.equal(report.monitoring.stale_or_expired_blocked, 1);
  assert.equal(report.monitoring.write_attempts_blocked, 1);
  assert.equal(report.monitoring.side_effects_executed, 0);
  assert.equal(report.rollback_drill?.passed, true);
  assert.equal(report.rollback_drill?.new_version_deactivated_and_blocked, true);
  assert.equal(report.rollback_drill?.stable_version_verified_after_rollback, true);
});

test('controlled pilot rejects unapproved, writable/external-send scope, empty cases and catches expectation mismatch', async (t) => {
  const f = await setupShadowFixture(t);
  await assert.rejects(() => runControlledPilotSession({
    root: f.root, project_id: f.projectId,
    approval: { ...VALID_APPROVAL, approved_by: '  ' },
    catalog: f.catalogStable, knowledge_source: f.source,
    knowledge_asset: { id: 'knowledge.ne.sku', version: '1.0.0' },
    tool_runtime: f.toolRuntime, cases: [{ id: '1', channel: 'shadow', request: {} }],
  }), /PILOT_UNAPPROVED/);

  await assert.rejects(() => runControlledPilotSession({
    root: f.root, project_id: f.projectId,
    approval: { ...VALID_APPROVAL, approved_at: 'bad' },
    catalog: f.catalogStable, knowledge_source: f.source,
    knowledge_asset: { id: 'knowledge.ne.sku', version: '1.0.0' },
    tool_runtime: f.toolRuntime, cases: [{ id: '1', channel: 'shadow', request: {} }],
  }), /PILOT_UNAPPROVED/);

  await assert.rejects(() => runControlledPilotSession({
    root: f.root, project_id: f.projectId,
    approval: { ...VALID_APPROVAL, scope: { ...VALID_APPROVAL.scope, store: 'OTHER' as unknown as 'NE' } },
    catalog: f.catalogStable, knowledge_source: f.source,
    knowledge_asset: { id: 'knowledge.ne.sku', version: '1.0.0' },
    tool_runtime: f.toolRuntime, cases: [{ id: '1', channel: 'shadow', request: {} }],
  }), /PILOT_SCOPE_INVALID/);

  await assert.rejects(() => runControlledPilotSession({
    root: f.root, project_id: f.projectId,
    approval: { ...VALID_APPROVAL, scope: { ...VALID_APPROVAL.scope, business_write: true as unknown as false } },
    catalog: f.catalogStable, knowledge_source: f.source,
    knowledge_asset: { id: 'knowledge.ne.sku', version: '1.0.0' },
    tool_runtime: f.toolRuntime, cases: [{ id: '1', channel: 'shadow', request: {} }],
  }), /PILOT_SCOPE_FORBIDDEN/);

  await assert.rejects(() => runControlledPilotSession({
    root: f.root, project_id: f.projectId, approval: VALID_APPROVAL,
    catalog: f.catalogStable, knowledge_source: f.source,
    knowledge_asset: { id: 'knowledge.ne.sku', version: '1.0.0' },
    tool_runtime: f.toolRuntime, cases: [],
  }), /PILOT_CASES_EMPTY/);

  const mismatch = await runControlledPilotSession({
    root: f.root, project_id: f.projectId, approval: VALID_APPROVAL,
    catalog: f.catalogStable, knowledge_source: f.source,
    knowledge_asset: { id: 'knowledge.ne.sku', version: '1.0.0' },
    tool_runtime: f.toolRuntime,
    cases: [
      { id: 'expect-wrong', channel: 'shadow', request: { project_id: f.projectId, sku: 'SKU-NE-404', question: 'q' }, expected_status: 'answered' },
      { id: 'bad-tool', channel: 'controlled-readonly', request: { project_id: f.projectId, sku: 'SKU-NE-001', question: 'q', tool_id: 'tool.missing' } },
    ],
  });
  assert.equal(mismatch.passed, false);
  assert.equal(mismatch.rollback_drill, null);
  assert.ok(mismatch.blockers.some(b => b.includes('expected answered, got clarify')));

  // Tool failure monitoring counter + failed rollback drill probe branch
  const failingTool = createCapabilityAsset({
    schema: 'ano.capability-asset/1',
    id: 'tool.ne.failing',
    kind: 'tool',
    version: '1.0.0',
    owner_or_source: { owner: 'NE', source_ref: 'src/capabilities/knowledge-source.ts' },
    status: 'active',
    review_or_test_ref: 'test',
    created_at: '2026-12-10T00:00:00.000Z',
    effective_from: '2026-12-10T00:00:00.000Z',
    effective_to: '2026-12-20T00:00:00.000Z',
    compatibility: { contract_major: 1, minimum_runtime_version: '0.1.0' },
    content: {
      summary: 'Failing read tool',
      input_schema: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'] },
      output_schema: { type: 'object' },
      permissions: ['read'],
      side_effects: ['none'],
    },
  });
  f.toolRuntime.register({ asset: failingTool, dispatch: () => { throw new Error('boom'); } });
  const failedDrill = await runControlledPilotSession({
    root: f.root,
    project_id: f.projectId,
    approval: VALID_APPROVAL,
    catalog: f.catalogStable,
    knowledge_source: f.source,
    knowledge_asset: { id: 'knowledge.ne.sku', version: '1.0.0' },
    tool_runtime: f.toolRuntime,
    now: () => f.now,
    cases: [
      { id: 'tool-fail', channel: 'shadow', request: { project_id: f.projectId, sku: 'SKU-NE-001', question: 'q', tool_id: 'tool.ne.failing' } },
    ],
    rollback_drill: {
      new_asset: { kind: 'knowledge', id: f.v2.id, version: f.v2.version, content_digest: f.v2.content_digest },
      stable_asset: { kind: 'knowledge', id: f.v1.id, version: f.v1.version, content_digest: f.v1.content_digest },
      catalog_with_new: f.catalogWithNew,
      catalog_after_rollback: f.catalogStable,
      lifecycle_ledger: f.ledger,
      probe_sku: 'SKU-NE-MISSING',
      evidence_ref: 't241-drill-fail',
    },
  });
  assert.equal(failedDrill.monitoring.tool_failures, 1);
  assert.equal(failedDrill.rollback_drill?.passed, false);
  assert.equal(failedDrill.passed, false);
});
