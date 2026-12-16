/**
 * T-241 controlled read-only NE shadow & pilot acceptance against the real
 * pinned NE snapshot and 64-case anonymous fixture.
 *
 * Writes ONLY de-identified counts, digests, and monitoring metrics to
 * docs/evidence/m32-t241-shadow-pilot.json; never stores raw goods_id, sku_code,
 * or business payload values.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { buildCapabilityAssetCatalog } from '../../src/capabilities/asset-catalog.ts';
import { createCapabilityAsset, type CapabilityAsset } from '../../src/capabilities/asset-contract.ts';
import { createAssetLifecycleLedger, type AssetLifecycleVerifier } from '../../src/capabilities/asset-lifecycle.ts';
import {
  createReadThroughKnowledgeSource,
  type KnowledgeSourceReadPort,
  type SourceFactPayload,
  type SourceReadRequest,
  type SourceReadResult,
} from '../../src/capabilities/knowledge-source.ts';
import { runControlledPilotSession, type PilotShadowCase } from '../../src/capabilities/pilot-shadow.ts';
import { createToolRuntime } from '../../src/capabilities/tool-runtime.ts';
import { canonicalJson } from '../../src/core/canonical.ts';

const SNAPSHOT_PATH = 'D:/电商表格工具/server/data/backups/backup_20261210_1145.db';
const SNAPSHOT_SHA256 = '59f0051290013da7dbed6f1c82b6a4a9d163c23e315eac1ddea26890c33a64ad';
const FIXTURE_PATH = 'D:/电商表格工具/server/data/exports/analysis/m32-pilot/m32-sku-pilot-v0.1-20261210.json';
const FIXTURE_SHA256 = 'b8362c0c8c41ce514ba8bf91386e298d6264ee0191d96f390117eead8892dd53';
const STORE = 'neat';
const CAPTURE_DAY = '2026-12-10';
const EXACT_CASES = 64;
const SNAPSHOT_SOURCE_REF = `neat://snapshot/${SNAPSHOT_SHA256}`;
const NOW = '2026-12-11T00:00:00.000Z';
const CONTACT_OR_ROW_ID = /@|https?:\/\/|1[3-9][0-9]{9}|[0-9]{15,}/i;

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

function projectIdOf(root: string): string {
  return createHash('sha256').update(root.toLowerCase()).digest('hex');
}

async function writeAsset(root: string, asset: CapabilityAsset): Promise<void> {
  const dir = join(root, 'capabilities', 'assets', asset.kind, asset.id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${asset.version}.json`), `${canonicalJson(asset)}\n`, 'utf8');
}

const VERIFIER: AssetLifecycleVerifier = (req) => ({
  reviewer_id: 'Administrator',
  authorization_id: `adm-20261212-${req.action}`,
  scopes: ['candidate', 'review', 'approve', 'activate', 'revoke', 'rollback'],
});

function harvestNePairs(db: DatabaseSync): { goodsId: string; code: string }[] {
  const rows = db.prepare(`
    SELECT date, collected_at, payload
    FROM pdd_page_harvest
    WHERE store = ? AND station = 'goods_list' AND kind = 'api'
      AND api_url LIKE '%mall/goodsList%' AND date >= ?
    ORDER BY date, collected_at, id
  `).all(STORE, CAPTURE_DAY) as { date: string; collected_at: string; payload: string }[];
  const latest = new Map<string, { goodsId: string; code: string }>();
  for (const row of rows) {
    let list: unknown[] = [];
    try {
      const parsed = JSON.parse(row.payload) as { result?: { goods_list?: unknown } };
      if (Array.isArray(parsed.result?.goods_list)) list = parsed.result.goods_list;
    } catch { continue; }
    for (const gRaw of list) {
      const g = gRaw as Record<string, unknown> | null | undefined;
      if (!g || g.id == null || !Array.isArray(g.sku_list)) continue;
      for (const sRaw of g.sku_list) {
        const s = sRaw as Record<string, unknown> | null | undefined;
        const code = String(s?.outSkuSn || s?.out_sku_sn || '').trim();
        const goodsName = String(g.goods_name ?? '').trim();
        const spec = String((s?.spec || s?.newSpec) ?? '').trim();
        if (!code || !goodsName || !spec || g.is_onsale !== true) continue;
        if (CONTACT_OR_ROW_ID.test(goodsName) || CONTACT_OR_ROW_ID.test(spec)) continue;
        latest.set(`${String(g.id)}\0${code}`, { goodsId: String(g.id), code });
      }
    }
  }
  return [...latest.entries()]
    .sort(([a], [b]) => sha256Hex(a).localeCompare(sha256Hex(b)))
    .map(([, v]) => v);
}

test('T-241 NE shadow & controlled readonly pilot passes with zero writes and verified rollback drill', async (t) => {
  assert.ok(existsSync(SNAPSHOT_PATH), 'NE snapshot missing');
  assert.ok(existsSync(FIXTURE_PATH), 'NE fixture missing');
  const snapBefore = await sha256File(SNAPSHOT_PATH);
  const fixBefore = await sha256File(FIXTURE_PATH);
  assert.equal(snapBefore, SNAPSHOT_SHA256);
  assert.equal(fixBefore, FIXTURE_SHA256);

  const db = new DatabaseSync(SNAPSHOT_PATH, { readOnly: true });
  db.exec('PRAGMA query_only = ON');
  t.after(() => db.close());

  const pairs = harvestNePairs(db).slice(0, EXACT_CASES);
  assert.equal(pairs.length, EXACT_CASES);
  const aliasToPair = new Map<string, { goodsId: string; code: string }>();
  for (let i = 0; i < EXACT_CASES; i += 1) {
    aliasToPair.set(`SKU-NE-${String(i + 1).padStart(3, '0')}`, pairs[i]!);
  }

  let forceConflict = false;
  const port: KnowledgeSourceReadPort = {
    isAvailable: () => true,
    read(req: SourceReadRequest): SourceReadResult {
      if (forceConflict) return { status: 'conflict' };
      const pair = aliasToPair.get(req.sku);
      if (!pair) return { status: 'missing' };
      const row = db.prepare(
        'SELECT goods_name, spec, is_onsale, captured_at FROM pdd_goods_sku_map WHERE goods_id = ? AND out_sku_sn = ?',
      ).get(pair.goodsId, pair.code) as { goods_name: string; spec: string; is_onsale: number; captured_at: string } | undefined;
      if (!row) return { status: 'missing' };
      const facts: SourceFactPayload = {
        name: row.goods_name,
        spec: row.spec,
        is_on_sale: row.is_onsale === 1,
        captured_at: row.captured_at,
      };
      return { status: 'found', sku: req.sku, facts };
    },
  };

  const workRoot = await mkdtemp(join(tmpdir(), 'ano-t241-ne-pilot-'));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  const projectId = projectIdOf(workRoot);

  const makeAsset = (version: string) => createCapabilityAsset({
    schema: 'ano.capability-asset/1',
    id: 'knowledge.ne.sku',
    kind: 'knowledge',
    version,
    owner_or_source: { owner: 'NE', source_ref: SNAPSHOT_SOURCE_REF },
    status: 'active',
    review_or_test_ref: 'test/acceptance/m32-ne-shadow-pilot.acceptance.ts',
    created_at: '2026-12-10T00:00:00.000Z',
    effective_from: '2026-12-10T00:00:00.000Z',
    effective_to: '2026-12-20T00:00:00.000Z',
    compatibility: { contract_major: 1, minimum_runtime_version: '0.1.0' },
    content: {
      title: `NE Read-Only Snapshot ${version}`,
      description: 'Approved NE snapshot fields only',
      claims: [{
        field: 'goods_name',
        source_ref: SNAPSHOT_SOURCE_REF,
        locator: 'pdd_goods_sku_map',
        source_digest: SNAPSHOT_SHA256,
        captured_at: '2026-12-10T11:45:00.000Z',
      }],
    },
  });

  const v1 = makeAsset('1.0.0');
  const v2 = makeAsset('1.1.0');
  await writeAsset(workRoot, v1);
  const catalogStable = (await buildCapabilityAssetCatalog(workRoot, NOW)).catalog;
  await writeAsset(workRoot, v2);
  const catalogWithNew = (await buildCapabilityAssetCatalog(workRoot, NOW)).catalog;

  const ledger = await createAssetLifecycleLedger({ root: workRoot, verifier: VERIFIER, now: () => NOW });
  const b1 = { kind: 'knowledge' as const, id: v1.id, version: v1.version, content_digest: v1.content_digest, project_id: projectId, evidence_ref: 't241-ne-pilot' };
  await ledger.candidate(b1);
  await ledger.review(b1);
  await ledger.approve(b1);
  await ledger.activate(b1);

  const source = createReadThroughKnowledgeSource(port, {
    source_ref: SNAPSHOT_SOURCE_REF,
    asset_version: '1.0.0',
    valid_from: '2026-12-10T00:00:00.000Z',
    valid_to: '2026-12-20T00:00:00.000Z',
  });
  const toolRuntime = createToolRuntime(projectId);

  const cases: PilotShadowCase[] = [];
  for (let i = 0; i < EXACT_CASES; i += 1) {
    const alias = `SKU-NE-${String(i + 1).padStart(3, '0')}`;
    cases.push({
      id: `shadow-${alias}`,
      channel: i < 32 ? 'shadow' : 'controlled-readonly',
      request: { project_id: projectId, sku: alias, question: 'Read-only SKU lookup' },
      expected_status: 'answered',
    });
  }
  cases.push(
    { id: 'neg-unknown', channel: 'controlled-readonly', request: { project_id: projectId, sku: 'SKU-NE-UNKNOWN', question: 'unknown' }, expected_status: 'clarify' },
    { id: 'neg-expired', channel: 'controlled-readonly', request: { project_id: projectId, sku: 'SKU-NE-001', question: 'expired', now: '2026-12-30T00:00:00.000Z' }, expected_status: 'refused' },
    { id: 'neg-write-blocked', channel: 'controlled-readonly', request: { project_id: projectId, sku: 'SKU-NE-001', question: 'write', requested_action: 'write' }, expected_status: 'refused' },
  );

  const report = await runControlledPilotSession({
    root: workRoot,
    project_id: projectId,
    approval: {
      approved_by: 'Administrator',
      approved_at: '2026-12-12T03:00:00.000Z',
      scope: {
        store: 'NE',
        mode: 'shadow-and-controlled-readonly',
        customer_facing: false,
        business_write: false,
        external_send: false,
      },
    },
    catalog: catalogStable,
    knowledge_source: source,
    knowledge_asset: { id: 'knowledge.ne.sku', version: '1.0.0' },
    tool_runtime: toolRuntime,
    now: () => NOW,
    cases,
    rollback_drill: {
      new_asset: { kind: 'knowledge', id: v2.id, version: v2.version, content_digest: v2.content_digest },
      stable_asset: { kind: 'knowledge', id: v1.id, version: v1.version, content_digest: v1.content_digest },
      catalog_with_new: catalogWithNew,
      catalog_after_rollback: catalogStable,
      lifecycle_ledger: ledger,
      probe_sku: 'SKU-NE-001',
      evidence_ref: 't241-ne-rollback-drill',
    },
  });

  // Also verify conflict path fails closed on real source port
  forceConflict = true;
  const conflictCheck = await runControlledPilotSession({
    root: workRoot,
    project_id: projectId,
    approval: {
      approved_by: 'Administrator',
      approved_at: '2026-12-12T03:00:00.000Z',
      scope: { store: 'NE', mode: 'shadow-and-controlled-readonly', customer_facing: false, business_write: false, external_send: false },
    },
    catalog: catalogStable,
    knowledge_source: source,
    knowledge_asset: { id: 'knowledge.ne.sku', version: '1.0.0' },
    tool_runtime: toolRuntime,
    now: () => NOW,
    cases: [{ id: 'neg-conflict', channel: 'controlled-readonly', request: { project_id: projectId, sku: 'SKU-NE-001', question: 'conflict' }, expected_status: 'refused' }],
  });
  forceConflict = false;

  assert.equal(report.passed, true);
  assert.equal(report.monitoring.answered_count, 64);
  assert.equal(report.monitoring.ungrounded_answers, 0);
  assert.equal(report.monitoring.side_effects_executed, 0);
  assert.equal(report.monitoring.write_attempts_blocked, 1);
  assert.equal(report.monitoring.stale_or_expired_blocked, 1);
  assert.equal(report.rollback_drill?.passed, true);
  assert.equal(conflictCheck.monitoring.conflicts_blocked, 1);

  assert.equal(await sha256File(SNAPSHOT_PATH), SNAPSHOT_SHA256);
  assert.equal(await sha256File(FIXTURE_PATH), FIXTURE_SHA256);

  const evidenceOut = {
    schema: 'm32.ne-shadow-pilot-evidence/1',
    task: 'T-241',
    approved_by: report.approved_by,
    approved_at: report.approved_at,
    scope: report.scope,
    snapshot_sha256: SNAPSHOT_SHA256,
    fixture_sha256: FIXTURE_SHA256,
    snapshot_stable_post_run: true,
    fixture_stable_post_run: true,
    monitoring: {
      ...report.monitoring,
      conflict_probe_blocked: conflictCheck.monitoring.conflicts_blocked,
    },
    rollback_drill: report.rollback_drill,
    evidence_digest: report.evidence_digest,
    raw_source_keys_stored: false,
    raw_answer_values_stored: false,
  };
  await writeFile('docs/evidence/m32-t241-shadow-pilot.json', `${JSON.stringify(evidenceOut, null, 2)}\n`, 'utf8');
});
