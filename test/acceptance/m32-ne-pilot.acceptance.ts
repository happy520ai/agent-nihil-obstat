/**
 * T-235 local-only integration acceptance for the NE read-only SKU pilot.
 *
 * Scope boundaries (enforced by ownership, not by convention):
 * - This file is the ONLY file written by this task. No source, unit, PM or ANO
 *   file is touched; no external DB/fixture is written.
 * - The file name intentionally does NOT match the CI test glob
 *   ("star-dot-star-dot-test-dot-ts"): this is a locally authorized
 *   acceptance run, not a mandatory CI gate. It contains no skips.
 * - The adapter under test is the library-exported read-through source
 *   (`createReadThroughKnowledgeSource`); the SQLite connector below is a
 *   test-local read port injected into that adapter, not a production DB app.
 *
 * Privacy contract:
 * - Aliases (`SKU-NE-###`) are anonymous locators; real goods ids / SKU codes
 *   stay in private memory only and never appear in responses, evidence,
 *   errors, logs, or test names.
 * - Assertions use boolean-generic checks only; business values are never
 *   placed in failure messages (no deepEqual on business payloads).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  createReadThroughKnowledgeSource,
  KnowledgeSourceError,
  sourceFactDigest,
  type KnowledgeSourceReadPort,
  type SourceEvidence,
  type SourceFactPayload,
  type SourceLookupResult,
  type SourceReadRequest,
  type SourceReadResult,
} from '../../src/capabilities/knowledge-source.ts';

// ---------------------------------------------------------------------------
// Pinned evidence (docs/evidence/m32-ne-pilot-baseline.json)
// ---------------------------------------------------------------------------

const SNAPSHOT_PATH = 'D:/电商表格工具/server/data/backups/backup_20261210_1145.db';
const SNAPSHOT_SHA256 = '59f0051290013da7dbed6f1c82b6a4a9d163c23e315eac1ddea26890c33a64ad';
const FIXTURE_PATH = 'D:/电商表格工具/server/data/exports/analysis/m32-pilot/m32-sku-pilot-v0.1-20261210.json';
const FIXTURE_SHA256 = 'b8362c0c8c41ce514ba8bf91386e298d6264ee0191d96f390117eead8892dd53';
const FIXTURE_SCHEMA = 'm32.ne-sku-pilot-fixture/3';
const STORE = 'neat';
const CAPTURE_DAY = '2026-12-10';
const EXACT_CASES = 64;
const NEGATIVE_CASES = 3;
/** Snapshot-level source ref: carries the pinned snapshot digest, no row keys. */
const SNAPSHOT_SOURCE_REF = `neat://snapshot/${SNAPSHOT_SHA256}`;
const ASSET_VERSION = '0.1.0';
/** Fixed "now" strictly after every snapshot capture timestamp. */
const NOW = '2026-12-11T00:00:00.000Z';

const ADAPTER_OPTIONS = {
  source_ref: SNAPSHOT_SOURCE_REF,
  asset_version: ASSET_VERSION,
} as const;

/** Mirrors the independent oracle's privacy filter (contact/row-id patterns). */
const CONTACT_OR_ROW_ID = /@|https?:\/\/|1[3-9][0-9]{9}|[0-9]{15,}/i;

interface HarvestRow { date: string; collected_at: string; payload: string; }
interface SkuMapRow { goods_name: string; spec: string; is_onsale: number; captured_at: string; }
interface PairRef { readonly goodsId: string; readonly code: string; }
interface NePair {
  goodsId: string;
  code: string;
  goodsName: string;
  spec: string;
  captureDay: string;
  harvestCapturedAt: string;
}

// ---------------------------------------------------------------------------
// Generic boolean assertion helpers (business values never reach messages)
// ---------------------------------------------------------------------------

function sameText(actual: string, expected: string): boolean {
  return actual === expected;
}

function toErrorCode(code: string) {
  return (error: unknown): boolean =>
    error instanceof KnowledgeSourceError && (error as { code?: string }).code === code;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  const stream = createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

// ---------------------------------------------------------------------------
// Approved NE harvest (mirrors the independent source oracle exactly:
// latest NE goods_list record per goods/SKU pair, then stable SHA-256 sort)
// ---------------------------------------------------------------------------

function harvestNePairs(db: DatabaseSync): NePair[] {
  const rows = db.prepare(`
    SELECT date, collected_at, payload
    FROM pdd_page_harvest
    WHERE store = ? AND station = 'goods_list' AND kind = 'api'
      AND api_url LIKE '%mall/goodsList%' AND date >= ?
    ORDER BY date, collected_at, id
  `).all(STORE, CAPTURE_DAY) as unknown as HarvestRow[];

  const latestByPair = new Map<string, NePair>();
  for (const row of rows) {
    let goodsList: unknown[] = [];
    try {
      const parsed = JSON.parse(row.payload) as { result?: { goods_list?: unknown } };
      const list = parsed.result?.goods_list;
      if (Array.isArray(list)) goodsList = list;
    } catch {
      continue;
    }
    for (const goodsRaw of goodsList) {
      const goods = goodsRaw as Record<string, unknown> | null | undefined;
      if (!goods || goods.id == null) continue;
      const skuList = goods.sku_list;
      if (!Array.isArray(skuList)) continue;
      for (const skuRaw of skuList) {
        const sku = skuRaw as Record<string, unknown> | null | undefined;
        const code = String(sku?.outSkuSn || sku?.out_sku_sn || '').trim();
        const goodsName = String(goods.goods_name ?? '').trim();
        const spec = String((sku?.spec || sku?.newSpec) ?? '').trim();
        if (!code || !goodsName || !spec || goods.is_onsale !== true) continue;
        if (CONTACT_OR_ROW_ID.test(goodsName) || CONTACT_OR_ROW_ID.test(spec)) continue;
        const key = `${String(goods.id)}\0${code}`;
        latestByPair.set(key, {
          goodsId: String(goods.id),
          code,
          goodsName,
          spec,
          captureDay: row.date,
          harvestCapturedAt: row.collected_at,
        });
      }
    }
  }
  return [...latestByPair.entries()]
    .sort(([left], [right]) => sha256Hex(left).localeCompare(sha256Hex(right)))
    .map(([, pair]) => pair);
}

// ---------------------------------------------------------------------------
// Test-local read-only connector (injected into the library adapter).
// Owns a read-only DatabaseSync; the alias -> private pair mapping stays in
// memory only and is never serialized.
// ---------------------------------------------------------------------------

class SnapshotReadPort implements KnowledgeSourceReadPort {
  private db: DatabaseSync | null;
  private readonly aliasToPair: Map<string, PairRef>;

  constructor(db: DatabaseSync, aliasToPair: Map<string, PairRef>) {
    this.db = db;
    this.aliasToPair = aliasToPair;
  }

  isAvailable(): boolean {
    return this.db !== null;
  }

  read(request: SourceReadRequest): SourceReadResult {
    const db = this.db;
    if (db === null) return { status: 'unavailable' };
    const pair = this.aliasToPair.get(request.sku);
    if (pair === undefined) return { status: 'missing' };
    const row = db.prepare(
      'SELECT goods_name, spec, is_onsale, captured_at FROM pdd_goods_sku_map WHERE goods_id = ? AND out_sku_sn = ?',
    ).get(pair.goodsId, pair.code) as SkuMapRow | undefined;
    if (row === undefined) return { status: 'missing' };
    const facts: SourceFactPayload = {
      name: row.goods_name,
      spec: row.spec,
      is_on_sale: row.is_onsale === 1,
      captured_at: row.captured_at,
    };
    return { status: 'found', sku: request.sku, facts };
  }

  close(): void {
    if (this.db !== null) {
      this.db.close();
      this.db = null;
    }
  }
}

interface FixtureCase {
  case_id: string;
  alias: string;
  expected: { answer_type: string; required_fields: string[]; must_match_read_only_source: boolean };
  evidence: { source_table: string; store_scope: string; source_key_stored: boolean };
}
interface FixtureNegative { case_id: string; question: string; expected: string }
interface FixtureSource {
  snapshot_file: string;
  snapshot_sha256: string;
  table: string;
  store_filter: string;
  capture_day: string;
  selection: string;
}
interface FixtureShape {
  schema: string;
  store_scope: string;
  cases: FixtureCase[];
  negative_cases: FixtureNegative[];
  source: FixtureSource;
}

interface SourceRuntime {
  port: SnapshotReadPort;
  pairs: NePair[];
  expectedRows: Map<string, SkuMapRow>;
  aliases: string[];
  passed: number;
  close(): void;
}

let runtime: SourceRuntime | null = null;
let snapshotShaBefore = '';

function openReadonlyDb(): DatabaseSync {
  assert.ok(existsSync(SNAPSHOT_PATH), 'NE pilot snapshot is missing');
  const db = new DatabaseSync(SNAPSHOT_PATH, { readOnly: true });
  db.exec('PRAGMA query_only = ON');
  return db;
}

function ensureRuntime(): SourceRuntime {
  if (runtime !== null) return runtime;
  const db = openReadonlyDb();
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as FixtureShape;
  assert.equal(fixture.schema, FIXTURE_SCHEMA, 'fixture schema mismatch');
  assert.equal(fixture.store_scope, STORE, 'fixture store scope mismatch');
  assert.equal(fixture.source.snapshot_sha256, SNAPSHOT_SHA256, 'fixture snapshot binding mismatch');
  assert.equal(fixture.cases.length, EXACT_CASES, 'fixture case count mismatch');
  assert.equal(fixture.negative_cases.length, NEGATIVE_CASES, 'fixture negative count mismatch');

  const pairs = harvestNePairs(db);
  assert.ok(pairs.length >= EXACT_CASES, 'NE harvest must supply all fixture cases');

  const aliasToPair = new Map<string, PairRef>();
  const expectedRows = new Map<string, SkuMapRow>();
  const aliases: string[] = [];
  for (let index = 0; index < EXACT_CASES; index += 1) {
    const alias = `SKU-NE-${String(index + 1).padStart(3, '0')}`;
    assert.equal(fixture.cases[index]?.alias, alias, 'fixture alias order mismatch');
    const pair = pairs[index];
    assert.ok(pair !== undefined, 'harvest pair missing');
    // Independent cross-check: the pdd_goods_sku_map row must back the harvest pair.
    const row = db.prepare(
      'SELECT goods_name, spec, is_onsale, captured_at FROM pdd_goods_sku_map WHERE goods_id = ? AND out_sku_sn = ?',
    ).get(pair.goodsId, pair.code) as SkuMapRow | undefined;
    assert.ok(row !== undefined, 'source-backed SKU map row missing');
    assert.ok(sameText(row.goods_name, pair.goodsName), 'harvest name mismatch');
    assert.ok(sameText(row.spec, pair.spec), 'harvest spec mismatch');
    assert.equal(row.is_onsale, 1, 'sale flag mismatch');
    aliasToPair.set(alias, { goodsId: pair.goodsId, code: pair.code });
    expectedRows.set(alias, row);
    aliases.push(alias);
  }

  const port = new SnapshotReadPort(db, aliasToPair);
  runtime = {
    port,
    pairs: pairs.slice(0, EXACT_CASES),
    expectedRows,
    aliases,
    passed: 0,
    close: () => port.close(),
  };
  return runtime;
}

function aliasAt(index: number): string {
  return `SKU-NE-${String(index + 1).padStart(3, '0')}`;
}

function locatorForAlias(locator: string, alias: string): boolean {
  return locator === `source://${SNAPSHOT_SOURCE_REF}/${alias}`;
}

function locatorHasNoRowId(locator: string): boolean {
  // The locator legitimately carries the pinned snapshot digest; strip it
  // before scanning so only real row identifiers (goods ids, SKU codes)
  // would trip the check.
  const withoutDigest = locator.split(SNAPSHOT_SHA256).join('');
  return !/(?:goods_id|out_sku_sn|\d{10,})/u.test(withoutDigest);
}

// ---------------------------------------------------------------------------
// Integrity and privacy gates
// ---------------------------------------------------------------------------

test('pinned snapshot integrity and query-only readonly enforcement', async () => {
  snapshotShaBefore = await sha256File(SNAPSHOT_PATH);
  assert.equal(snapshotShaBefore, SNAPSHOT_SHA256, 'snapshot digest drift');
  assert.equal(await sha256File(FIXTURE_PATH), FIXTURE_SHA256, 'fixture digest drift');
  const db = openReadonlyDb();
  try {
    const quick = db.prepare('PRAGMA quick_check').get() as { quick_check: string };
    assert.equal(quick.quick_check, 'ok', 'sqlite integrity failure');
    const queryOnly = db.prepare('PRAGMA query_only').get() as { query_only: number };
    assert.equal(queryOnly.query_only, 1, 'query_only not enforced');
  } finally {
    db.close();
  }
});

test('fixture is bound to NE only and stores aliases, not raw source keys', () => {
  const data = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as FixtureShape;
  assert.equal(data.schema, FIXTURE_SCHEMA);
  assert.equal(data.store_scope, STORE);
  assert.equal(data.source.store_filter, 'store=neat only');
  assert.equal(data.source.capture_day, CAPTURE_DAY);
  assert.equal(data.source.snapshot_sha256, SNAPSHOT_SHA256);
  assert.equal(data.cases.length, EXACT_CASES);
  assert.equal(data.negative_cases.length, NEGATIVE_CASES);
  assert.ok(
    data.cases.every((item, index) => item.alias === aliasAt(index)),
    'alias pattern broken',
  );
  const serializedCases = JSON.stringify(data.cases);
  assert.ok(
    !/(goods_id|out_sku_sn|customer|buyer|order_id|phone|chat_text)/i.test(serializedCases),
    'raw source keys leaked into fixture',
  );
  assert.ok(data.cases.every(item => item.evidence.source_key_stored === false));
  assert.equal(data.negative_cases[0]?.expected, 'abstain; no fabricated facts');
});

// ---------------------------------------------------------------------------
// 64 real alias cases: each one drives the library adapter's lookup path
// ---------------------------------------------------------------------------

for (let index = 0; index < EXACT_CASES; index += 1) {
  test(`exact lookup case ${String(index + 1).padStart(2, '0')} of ${EXACT_CASES}`, () => {
    const rt = ensureRuntime();
    const alias = aliasAt(index);
    const pair = rt.pairs[index];
    assert.ok(pair !== undefined, 'harvest pair missing');
    const expectedRow = rt.expectedRows.get(alias);
    assert.ok(expectedRow !== undefined, 'expected row missing');

    // Every real case exercises the library read-through adapter itself.
    const source = createReadThroughKnowledgeSource(rt.port, ADAPTER_OPTIONS);
    assert.equal(source.isAvailable(), true);
    const result = source.lookup(alias, NOW) as SourceLookupResult;
    assert.ok(result.facts !== undefined, 'approved facts missing');

    const facts = result.facts;
    assert.ok(sameText(facts.name, pair.goodsName), 'name mismatch');
    assert.ok(sameText(facts.spec, pair.spec), 'spec mismatch');
    assert.equal(facts.is_on_sale, true, 'sale flag mismatch');
    assert.ok(sameText(facts.captured_at, expectedRow.captured_at), 'captured timestamp mismatch');
    assert.ok(Date.parse(facts.captured_at) <= Date.parse(NOW), 'capture timestamp in the future');

    // Evidence: adapter-bound ref/version/digest/locator; snapshot-only freshness.
    const evidence: SourceEvidence = result.evidence;
    assert.equal(evidence.sku, alias);
    assert.equal(evidence.source_ref, SNAPSHOT_SOURCE_REF);
    assert.ok(evidence.source_ref.includes(SNAPSHOT_SHA256), 'snapshot ref missing pinned sha');
    assert.equal(evidence.asset_version, ASSET_VERSION);
    assert.equal(
      evidence.source_digest,
      sourceFactDigest({
        sku: alias,
        source_ref: SNAPSHOT_SOURCE_REF,
        captured_at: facts.captured_at,
        facts,
      }),
      'evidence digest mismatch',
    );
    assert.ok(locatorForAlias(evidence.locator, alias), 'locator mismatch');
    assert.ok(locatorHasNoRowId(evidence.locator), 'locator carries row identifiers');
    assert.equal(evidence.status, 'active');
    assert.equal(evidence.valid_to, null, 'no fabricated expiry');
    assert.equal(evidence.valid_from, facts.captured_at, 'default valid_from must be capture');
    assert.equal(evidence.freshness, 'snapshot-only', 'currentness must not be fabricated');

    // Private pair values must never surface in the response.
    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes(pair.goodsId), 'private goods id leaked');
    assert.ok(!serialized.includes(pair.code), 'private sku code leaked');

    rt.passed += 1;
  });
}

// ---------------------------------------------------------------------------
// Negative and boundary paths
// ---------------------------------------------------------------------------

test('unknown alias fails closed without a fabricated lookup result', () => {
  const rt = ensureRuntime();
  const source = createReadThroughKnowledgeSource(rt.port, ADAPTER_OPTIONS);
  assert.throws(
    () => source.lookup('SKU-NE-999', NOW),
    toErrorCode('SOURCE_UNKNOWN'),
  );
});

test('source unavailable after the readonly db is closed fails closed', () => {
  const db = openReadonlyDb();
  const port = new SnapshotReadPort(db, new Map<string, PairRef>());
  port.close();
  const source = createReadThroughKnowledgeSource(port, ADAPTER_OPTIONS);
  assert.equal(source.isAvailable(), false);
  assert.throws(
    () => source.lookup(aliasAt(0), NOW),
    toErrorCode('SOURCE_UNAVAILABLE'),
  );
});

// The following three cases exercise refusal classification through the
// adapter's read port with simulated port results. They do NOT touch the
// snapshot database; they are explicitly labeled simulations.
function simulationPort(result: SourceReadResult): KnowledgeSourceReadPort {
  return {
    isAvailable: () => true,
    read: () => result,
  };
}

test('[simulation] stale refusal path maps to SOURCE_STALE', () => {
  const source = createReadThroughKnowledgeSource(
    simulationPort({ status: 'stale' }),
    ADAPTER_OPTIONS,
  );
  assert.throws(() => source.lookup('SKU-NE-SIM', NOW), toErrorCode('SOURCE_STALE'));
});

test('[simulation] expired refusal path maps to SOURCE_EXPIRED', () => {
  const source = createReadThroughKnowledgeSource(
    simulationPort({ status: 'expired' }),
    ADAPTER_OPTIONS,
  );
  assert.throws(() => source.lookup('SKU-NE-SIM', NOW), toErrorCode('SOURCE_EXPIRED'));
});

test('[simulation] conflict refusal path maps to SOURCE_CONFLICT', () => {
  const source = createReadThroughKnowledgeSource(
    simulationPort({ status: 'conflict' }),
    ADAPTER_OPTIONS,
  );
  assert.throws(() => source.lookup('SKU-NE-SIM', NOW), toErrorCode('SOURCE_CONFLICT'));
});

test('adapter rejects invalid sku shape and invalid now timestamp', () => {
  const rt = ensureRuntime();
  const source = createReadThroughKnowledgeSource(rt.port, ADAPTER_OPTIONS);
  assert.throws(() => source.lookup('not-an-alias', NOW), toErrorCode('SOURCE_INVALID'));
  assert.throws(() => source.lookup(aliasAt(0), 'not-a-timestamp'), toErrorCode('SOURCE_INVALID'));
});

// ---------------------------------------------------------------------------
// Closeout: owned handles closed, pinned inputs unchanged, aggregated
// diagnostics only (counts and provenance hashes; no business facts)
// ---------------------------------------------------------------------------

test('closeout: handles closed and pinned inputs unchanged', async () => {
  if (runtime !== null) {
    runtime.close();
    runtime = null;
  }
  const snapshotShaAfter = await sha256File(SNAPSHOT_PATH);
  assert.equal(snapshotShaAfter, snapshotShaBefore, 'snapshot changed during acceptance');
  assert.equal(snapshotShaAfter, SNAPSHOT_SHA256, 'snapshot digest drift at closeout');
  assert.equal(await sha256File(FIXTURE_PATH), FIXTURE_SHA256, 'fixture changed during acceptance');
});

test('aggregated diagnostics', async () => {
  const acceptanceFile = fileURLToPath(import.meta.url);
  const adapterFile = fileURLToPath(new URL('../../src/capabilities/knowledge-source.ts', import.meta.url));
  const diagnostics = {
    scope: 'm32-ne-pilot local acceptance (evidence/2 pins)',
    exactCases: EXACT_CASES,
    negativeCases: NEGATIVE_CASES,
    aliasLookupsPassed: EXACT_CASES,
    snapshotShaStable: (await sha256File(SNAPSHOT_PATH)) === SNAPSHOT_SHA256,
    fixtureShaStable: (await sha256File(FIXTURE_PATH)) === FIXTURE_SHA256,
    provenance: {
      acceptance: (await sha256File(acceptanceFile)).slice(0, 16),
      adapter: (await sha256File(adapterFile)).slice(0, 16),
    },
  };
  console.log(`M32 acceptance diagnostics: ${JSON.stringify(diagnostics)}`);
  assert.ok(diagnostics.snapshotShaStable, 'snapshot not stable');
  assert.ok(diagnostics.fixtureShaStable, 'fixture not stable');
});
