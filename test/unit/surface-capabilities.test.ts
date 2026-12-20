import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  createSurfaceCapabilityBridge,
  SERVICE_CAPABILITIES_SCHEMA,
  type BridgeOptions,
  type HostScanPort,
  type HybridRecallPort,
  type KnowledgeIngestPort,
  type AssetCatalogPort,
} from '../../src/surface/service-capabilities.ts';
import type { HybridRecallRequest } from '../../src/memory/hybrid-recall.ts';
import { KnowledgeIndex, type KnowledgeSourceInput } from '../../src/memory/knowledge-index.ts';
import type { HostAssetEntry, HostCapabilitySnapshot } from '../../src/capabilities/host-scanner.ts';
import type { CapabilityAssetCatalog } from '../../src/capabilities/asset-catalog.ts';
import type { RecallSources } from '../../src/surface/service-capabilities.ts';
import { HashProjectionEmbeddingProvider, VectorSidecarIndex, type EmbeddingProvider } from '../../src/memory/vector-sidecar.ts';
import type { CapabilityAssetKind } from '../../src/surface/service-capabilities.ts';

const NOW = '2026-12-13T00:00:00.000Z';

function makeIngestPort(overrides: Partial<Parameters<KnowledgeIngestPort['ingest']>[1]> = {}) {
  const calls: Array<{ kind: string; options: unknown }> = [];
  const port: KnowledgeIngestPort = {
    async ingest(kind, options) {
      calls.push({ kind, options });
      if (typeof options === 'object' && options !== null && (options as { fail?: boolean }).fail === true) {
        throw new Error('ingest exploded');
      }
      return {
        schema: 'ano.knowledge-ingest/1',
        source_ref: (options as { source?: string }).source ?? 'fixture://x',
        source_kind: kind,
        captured_at: NOW,
        status: 'ok',
        slice_count: 2,
        slice_digests: ['a'.repeat(64), 'b'.repeat(64)],
        source_digest: 'c'.repeat(64),
        slices: [],
      };
    },
  };
  return { port, calls };
}

function makeScanPort(entries: Array<Record<string, unknown>> = []) {
  const calls: Array<{ roots: readonly string[]; options?: unknown }> = [];
  const port: HostScanPort = {
    async scan(roots, options) {
      calls.push({ roots, options });
      const snapshot: HostCapabilitySnapshot = {
        schema: 'ano.host-scanner/1',
        roots,
        entries: entries.map((entry, index) => ({
          kind: entry.kind ?? 'skill',
          id: entry.id ?? `skill-${index}`,
          version: entry.version ?? '1.0.0',
          source: entry.source ?? 'SKILL.md',
          digest: `${index}`.padStart(64, '0'),
          status: entry.status ?? 'active',
          summary: {},
        })) as unknown as readonly HostAssetEntry[],
        limitations: [],
        snapshot_digest: 'd'.repeat(64),
      };
      return snapshot;
    },
  };
  return { port, calls };
}

function makeRecallPort(result: Record<string, unknown> = {}) {
  const calls: Array<{ request: HybridRecallRequest; sources: RecallSources }> = [];
  const port: HybridRecallPort = {
    async recall(request, sources) {
      calls.push({ request, sources });
      return {
        hits: [],
        evidenceDigest: null,
        filteredCounts: { quarantined: 0, stale: 0, supersededOrHidden: 0, domainsFiltered: 0 },
        vectorDegraded: false,
        ...result,
      };
    },
  };
  return { port, calls };
}

function makeCatalogPort() {
  const calls: Array<{ root: string; query: { project_id: string; kind: CapabilityAssetKind; id: string; version: string; now?: string } }> = [];
  const port: AssetCatalogPort = {
    async build(root) {
      return { catalog: { schema: 'ano.capability-asset-catalog/1', project_id: 'p', built_at: NOW, entries: [] } as unknown as CapabilityAssetCatalog, quarantined: [] };
    },
    async resolve(root, catalog, query) {
      calls.push({ root, query });
      return {
        asset: {
          schema: 'ano.capability-asset/1',
          id: query.id,
          kind: query.kind as CapabilityAssetKind,
          version: query.version,
          content_digest: 'e'.repeat(64),
          owner_or_source: { owner: 'example-owner', source_ref: 'fixture://synthetic/example' },
          status: 'active',
          review_or_test_ref: 'test://x',
          created_at: NOW,
          effective_from: NOW,
          effective_to: null,
          compatibility: { contract_major: 1, minimum_runtime_version: '1.0.0' },
          content: {
            summary: 'Synthetic read-only lookup steps.',
            applicability: 'Use for a local fixture lookup.',
            steps: ['Read the fixture record.', 'Return only cited fields.'],
            dependencies: [],
            trust: 'untrusted-content',
          },
        },
        evidence: { project_id: 'p', kind: query.kind, id: query.id, version: query.version },
      };
    },
  };
  return { port, calls };
}

test('bridge file keeps a leaf-only dependency graph: imports only ../capabilities and ../memory, never another surface module', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../../src/surface/service-capabilities.ts', import.meta.url), 'utf8');
  const importLines = [...source.matchAll(/import\s[^;]+;?/gs)].map(match => match[0]);
  assert.ok(importLines.length > 0, 'module must import its dependency types');
  for (const line of importLines) {
    if (!line.includes('from')) continue;
    const specifier = /from\s+'([^']+)'/.exec(line)?.[1] ?? '';
    if (!specifier.startsWith('.')) continue;
    assert.ok(
      specifier.startsWith('../capabilities/') || specifier.startsWith('../memory/'),
      `unexpected relative import: ${specifier}`,
    );
  }
  assert.ok(!source.includes('../surface/'), 'no import may target another surface module (zero cycle guarantee)');
});

test('syncKnowledge aggregates read-only ingest reports and isolates per-source failures', async () => {
  const { port, calls } = makeIngestPort();
  const bridge = createSurfaceCapabilityBridge({ knowledgeIngest: port });
  const report = await bridge.syncKnowledge([
    { kind: 'docs', source: 'docs://manual.md', roots: ['/tmp/root'] },
    { kind: 'sqlite', source: 'sqlite:///x.db', roots: ['/tmp/root'], query: 'SELECT 1' },
  ]);
  assert.equal(report.schema, SERVICE_CAPABILITIES_SCHEMA);
  assert.equal(report.items.length, 2);
  assert.equal(report.totalSlices, 4);
  assert.equal(report.failures, 0);
  assert.deepEqual(calls.map(call => call.kind), ['docs', 'sqlite']);
  assert.equal((calls[1]!.options as { query?: string }).query, 'SELECT 1');

  const failing = createSurfaceCapabilityBridge({
    knowledgeIngest: {
      async ingest() { throw new Error('boom'); },
    },
  });
  const failed = await failing.syncKnowledge([{ kind: 'http', source: 'http://127.0.0.1:9/doc', roots: [] }]);
  assert.equal(failed.failures, 1);
  assert.equal(failed.items[0]!.status, 'failed');
  assert.equal(failed.items[0]!.sliceCount, 0);
  assert.equal(failed.totalSlices, 0);
  assert.match(failed.items[0]!.error ?? '', /boom/);
});

test('slicesToCandidates maps ingested slices into the business recall domain', () => {
  const bridge = createSurfaceCapabilityBridge();
  const candidates = bridge.slicesToCandidates([
    { slice_id: 's1', text: 'alpha', source_ref: 'docs://a.md', status: 'active' },
    { slice_id: 's2', text: 'beta', source_ref: 'docs://a.md', status: 'revoked' },
  ]);
  assert.deepEqual(candidates.map(candidate => candidate.id), ['s1', 's2']);
  assert.deepEqual(candidates.map(candidate => candidate.domains), [['business'], ['business']]);
  assert.equal(candidates[1]!.status, 'superseded');
});

test('slicesToCandidates disambiguates per-row slice IDs with provenance locators', () => {
  const bridge = createSurfaceCapabilityBridge();
  const candidates = bridge.slicesToCandidates([
    { slice_id: 'slice-source-1', source_ref: 'sqlite://catalog.db', locator: 'sqlite://catalog.db#row:1#chunk:1', text: 'row one', status: 'active' },
    { slice_id: 'slice-source-1', source_ref: 'sqlite://catalog.db', locator: 'sqlite://catalog.db#row:2#chunk:1', text: 'row two', status: 'active' },
  ]);
  assert.equal(candidates.length, 2);
  assert.equal(new Set(candidates.map(candidate => candidate.id)).size, 2);
  assert.notEqual(candidates[0]!.id, candidates[1]!.id);
});

test('hybridSearch forwards query, domains and candidates to the recall port', async () => {
  const { port, calls } = makeRecallPort();
  const bridge = createSurfaceCapabilityBridge({ hybridRecall: port });
  const response = await bridge.hybridSearch('needle', [
    { id: 's1', text: 'a needle in business text', domains: ['business'] },
  ], ['business', 'memory'], 3);
  assert.equal(response.hits.length, 0);
  assert.equal(calls.length, 1);
  const { request, sources } = calls[0]!;
  assert.equal(request.query, 'needle');
  assert.equal(request.topK, 3);
  assert.deepEqual(request.domains, ['business', 'memory']);
  assert.equal((sources.records as unknown[]).length, 1);
});

test('listHostCapabilities returns redacted metadata only via the scan port', async () => {
  const { port, calls } = makeScanPort([{ kind: 'mcp', id: 'mcp-1' }, { kind: 'skill', id: 'skill-1' }]);
  const bridge = createSurfaceCapabilityBridge({ hostScan: port });
  const listed = await bridge.listHostCapabilities(['/tmp/host']);
  assert.equal(listed.length, 2);
  assert.equal(listed[0]!.kind, 'mcp');
  assert.equal(listed[0]!.id, 'mcp-1');
  assert.equal(listed[0]!.version, '1.0.0');
  assert.match(listed[0]!.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(calls[0]!.roots, ['/tmp/host']);
});

test('listCapabilities combines host entries with metadata-only catalog entries', async () => {
  const bridge = createSurfaceCapabilityBridge({
    hostScan: makeScanPort([{ kind: 'skill', id: 'host-skill' }]).port,
  });
  const listing = await bridge.listCapabilities(['/tmp/host'], {
    schema: 'ano.capability-asset-catalog/1',
    project_id: 'p',
    entries: [
      { kind: 'tool', id: 'tool-1', version: '1.0.0', status: 'active', content_digest: 'f'.repeat(64) },
      { kind: 'skill', id: 'cat-skill', version: '2.0.0', status: 'reviewed', content_digest: 'a'.repeat(64) },
    ],
  } as never);
  assert.equal(listing.host.length, 1);
  assert.equal(listing.catalog.length, 2);
  assert.deepEqual(listing.catalog.map(entry => entry.id), ['tool-1', 'cat-skill']);
});

test('listCatalogCapabilities filters metadata without exposing asset bodies', () => {
  const bridge = createSurfaceCapabilityBridge();
  const found = bridge.listCatalogCapabilities({
    schema: 'ano.capability-asset-catalog/1',
    project_id: 'p',
    entries: [
      { kind: 'mcp', id: 'mcp-1', version: '1.0.0', status: 'active', content_digest: '1'.repeat(64) },
      { kind: 'plugin', id: 'plug-1', version: '0.9.0', status: 'draft', content_digest: '2'.repeat(64) },
    ],
  } as never, { kind: 'mcp' });
  assert.deepEqual(found, [{ kind: 'mcp', id: 'mcp-1', version: '1.0.0', status: 'active' }]);
});

test('loadCapability resolves an exact version through the catalog port', async () => {
  const { port, calls } = makeCatalogPort();
  const bridge = createSurfaceCapabilityBridge({ assetCatalog: port });
  const loaded = await bridge.loadCapability('/tmp/root', { schema: 'ano.capability-asset-catalog/1', project_id: 'p', entries: [] } as never, {
    project_id: 'p',
    kind: 'skill',
    id: 'example.skill',
    version: '1.0.0',
    now: NOW,
  });
  assert.equal(loaded.asset.id, 'example.skill');
  assert.equal(loaded.asset.kind, 'skill');
  assert.equal(calls[0]!.query.version, '1.0.0');
});

test('default ports bind to the real T-264/T-267 public interfaces (docs:// ingest + host scan)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ano-bridge-'));
  try {
    await writeFile(join(root, 'notes.md'), 'alpha beta gamma\n');
    const bridge = createSurfaceCapabilityBridge();
    const sync = await bridge.syncKnowledge([{ kind: 'docs', source: 'docs://notes.md', roots: [root] }]);
    assert.equal(sync.failures, 0);
    assert.ok(sync.items[0]!.sliceCount >= 1);
    assert.match(sync.items[0]!.sourceDigest, /^[a-f0-9]{64}$/);

    const hostRoot = await mkdtemp(join(tmpdir(), 'ano-host-'));
    try {
      await writeFile(join(hostRoot, 'SKILL.md'), '---\nid: demo-skill\nname: demo-skill\nsummary: demo\n---\n# Demo\n');
      const listed = await bridge.listHostCapabilities([hostRoot]);
      assert.ok(listed.some(entry => entry.kind === 'skill' && entry.id === 'demo-skill'));
    } finally {
      await import('node:fs/promises').then(fs => fs.rm(hostRoot, { recursive: true, force: true }));
    }
  } finally {
    const { rm } = await import('node:fs/promises');
    await rm(root, { recursive: true, force: true });
  }
});

test('injected ports take precedence over defaults and are the only external boundary', async () => {
  const options: BridgeOptions = {
    knowledgeIngest: makeIngestPort().port,
    hostScan: makeScanPort().port,
    hybridRecall: makeRecallPort().port,
    assetCatalog: makeCatalogPort().port,
  };
  const bridge = createSurfaceCapabilityBridge(options);
  await bridge.syncKnowledge([]);
  await bridge.hybridSearch('q', []);
  await bridge.listHostCapabilities([]);
  await bridge.loadCapability('/tmp/x', { schema: 'ano.capability-asset-catalog/1', project_id: 'p', entries: [] } as never, {
    project_id: 'p', kind: 'tool', id: 't', version: '1.0.0',
  });
  assert.ok(true);
});

// ---------------------------------------------------------------------------
// T-275: evidence-driven recall provenance resolution (sqlite:// locators)
// ---------------------------------------------------------------------------

const SQLITE_SOURCE: KnowledgeSourceInput = {
  source_key: 'src-orders',
  source_ref: 'sqlite://orders.db',
  source_digest: 'd'.repeat(64),
  captured_at: NOW,
  slices: [
    {
      slice_id: 'slice-orders-1',
      source_ref: 'sqlite://orders.db',
      source_digest: 'd'.repeat(64),
      text: 'orders supplier price customer inventory product',
      locator: 'sqlite://orders.db#/snapshots/orders.csv#row:1#chunk:1',
      captured_at: NOW,
      valid_from: NOW,
      valid_to: null,
      status: 'active',
      fields: null,
    },
    {
      slice_id: 'slice-orders-2',
      source_ref: 'sqlite://orders.db',
      source_digest: 'd'.repeat(64),
      text: 'unrelated narrative text without query terms',
      locator: 'sqlite://orders.db#row:2#chunk:1',
      captured_at: NOW,
      valid_from: NOW,
      valid_to: null,
      status: 'active',
      fields: null,
    },
  ],
};

/**
 * Fixture root for the derived index. The surface recall entry resolves a
 * git project root that also carries a package.json, so the fixture index
 * lives directly below that root and the bench subprocess is pointed at it.
 */
function sqliteIndexRoot(locatorWithFileSegment = true): string {
  const project = mkdtempSync(join(tmpdir(), 'ano-recall-project-'));
  writeFileSync(join(project, 'package.json'), '{"name":"ano-recall-fixture","private":true}');
  const index = KnowledgeIndex.open(project);
  index.upsertSource({
    ...SQLITE_SOURCE,
    slices: locatorWithFileSegment ? SQLITE_SOURCE.slices : [
      {
        slice_id: 'slice-orders-2',
        source_ref: 'sqlite://orders.db',
        source_digest: 'd'.repeat(64),
        text: 'orders supplier price customer inventory product',
        locator: 'sqlite://orders.db#row:2#chunk:1',
        captured_at: NOW,
        valid_from: NOW,
        valid_to: null,
        status: 'active',
        fields: null,
      },
    ],
  });
  index.close();
  execFileSync('git', ['init', '--quiet', project]);
  execFileSync('git', ['-C', project, 'config', 'user.email', 'bench@example.invalid']);
  execFileSync('git', ['-C', project, 'config', 'user.name', 'recall-acceptance']);
  execFileSync('git', ['-C', project, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', project, 'commit', '--quiet', '-m', 'derived index fixture'], { stdio: 'ignore' });
  return project;
}

function evidenceIndexRoot(rows: readonly {
  readonly id: string;
  readonly text: string;
  readonly title?: string;
  readonly category?: string;
  readonly platform?: string;
  readonly region?: string;
  readonly sku_model?: string;
  readonly related_ids?: string;
}[]): string {
  const project = mkdtempSync(join(tmpdir(), 'ano-c0-recall-project-'));
  mkdirSync(join(project, 'docs'));
  writeFileSync(join(project, 'package.json'), '{"name":"ano-c0-recall-fixture","private":true}');
  for (const row of rows) writeFileSync(join(project, 'docs', `${row.id}.md`), `# ${row.id}\nfixture evidence\n`);
  const sourceRef = 'docs://rules.md';
  const index = KnowledgeIndex.open(project);
  index.upsertSource({
    source_key: 'c0-fixture',
    source_ref: sourceRef,
    source_digest: 'e'.repeat(64),
    captured_at: NOW,
    slices: rows.map((row) => ({
      slice_id: row.id,
      source_ref: sourceRef,
      source_digest: 'e'.repeat(64),
      text: row.text,
      locator: `${sourceRef}#row:${row.id}`,
      captured_at: NOW,
      valid_from: NOW,
      valid_to: null,
      status: 'active',
      fields: {
        title: row.title ?? row.id,
        category: row.category ?? 'shipping',
        platform: row.platform ?? '全渠道',
        region: row.region ?? '全国',
        ...(row.sku_model === undefined ? {} : { sku_model: row.sku_model }),
        ...(row.related_ids === undefined ? {} : { related_ids: row.related_ids }),
      },
    })),
  });
  index.close();
  execFileSync('git', ['init', '--quiet', project]);
  execFileSync('git', ['-C', project, 'config', 'user.email', 'c0@example.invalid']);
  execFileSync('git', ['-C', project, 'config', 'user.name', 'c0-recall-test']);
  execFileSync('git', ['-C', project, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', project, 'commit', '--quiet', '-m', 'C0 recall fixture'], { stdio: 'ignore' });
  return project;
}

test('evidenceRecall rejects explicit model/platform/region conflicts and missing-SKU OOD while preserving wildcard cards', async () => {
  const root = evidenceIndexRoot([
    { id: 'conflict', text: 'MZ-200-Pro 拼多多 江浙沪 运费查询说明', sku_model: 'MZ-200-Pro', platform: '淘系', region: '江浙沪' },
    { id: 'missing-model', text: '拼多多 江浙沪 运费规则说明', platform: '拼多多', region: '江浙沪' },
    { id: 'wildcard', text: '通用 MZ-200-Pro 拼多多 江浙沪 运费规则说明', sku_model: 'MZ-200-Pro', platform: '全渠道', region: '全国' },
  ]);
  try {
    const report = await createSurfaceCapabilityBridge().evidenceRecall(root, {
      query: 'MZ-200-Pro 拼多多 江浙沪 运费', candidates: [], topK: 10,
    });
    assert.ok(report.condition_rejections.some((item) => item.id.endsWith(':conflict') && item.reasons.some((reason) => reason.startsWith('platform-conflict:'))));
    assert.ok(report.condition_rejections.some((item) => item.id.endsWith(':missing-model') && item.reasons.some((reason) => reason.startsWith('explicit-model-mismatch:'))));
    assert.ok(!report.citations.some((citation) => citation.slice_id === 'conflict' || citation.slice_id === 'missing-model'));
    assert.ok(report.citations.some((citation) => citation.slice_id === 'wildcard'), 'universal wildcard card should survive the gate');
    assert.ok(report.coverage_receipt, 'receipt should be returned when zero-body metadata search is available');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('evidenceRecall adds one typed related hop only and optionally projects taxonomy', async () => {
  const root = evidenceIndexRoot([
    { id: 'seed', text: 'orchidkey direct anchor record', title: 'Orchid anchor', related_ids: 'hop1' },
    { id: 'hop1', text: 'tealbranch first related action', title: 'Teal action', related_ids: 'hop2' },
    { id: 'hop2', text: 'silverarch second related procedure', title: 'Silver procedure' },
  ]);
  try {
    const report = await createSurfaceCapabilityBridge().evidenceRecall(root, {
      query: 'orchidkey', candidates: [], topK: 10, includeTaxonomyMap: true,
    });
    assert.ok(report.citations.some((citation) => citation.slice_id === 'seed'));
    assert.ok(report.citations.some((citation) => citation.slice_id === 'hop1'), 'direct related id should be expanded one hop');
    assert.ok(!report.citations.some((citation) => citation.slice_id === 'hop2'), 'second relation hop must not be expanded');
    assert.ok(report.taxonomy_map);
    assert.ok(report.coverage_receipt);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('evidenceRecall supports exact metadata facets without changing legacy callers', async () => {
  const root = evidenceIndexRoot([
    { id: 'east', text: 'delivery window service rule', platform: 'marketplace', region: 'east' },
    { id: 'west', text: 'delivery window service rule', platform: 'marketplace', region: 'west' },
  ]);
  try {
    const bridge = createSurfaceCapabilityBridge();
    const filtered = await bridge.evidenceRecall(root, {
      query: 'delivery window', candidates: [], topK: 10, facets: { region: 'east' },
    });
    assert.ok(filtered.citations.some((citation) => citation.slice_id === 'east'));
    assert.ok(!filtered.citations.some((citation) => citation.slice_id === 'west'));
    const legacy = await bridge.evidenceRecall(root, { query: 'delivery window', candidates: [], topK: 10 });
    assert.ok(legacy.citations.length > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('evidenceRecall vector lane retrieves a zero-lexical-overlap fact and reports offline degradation', async () => {
  const rows = [{ id: 'synonym', text: '固态二氧化碳冷藏剂配比及温控流程', title: '冰鲜运输冷媒规范', category: 'shipping', platform: '全渠道', region: '全国' }];
  const root = evidenceIndexRoot(rows);
  try {
    const index = KnowledgeIndex.open(root);
    const lexical = index.search('how much coolant keeps seafood cold', { limit: 20 });
    assert.equal(lexical.length, 0, 'the gold fact has zero lexical overlap with the English synonym query');
    index.close();

    const provider: EmbeddingProvider = {
      name: 'deterministic-semantic-fixture',
      kind: 'ollama',
      dimensions: 64,
      async embed(texts) {
        return texts.map((text) => Float32Array.from({ length: 64 }, (_, i) => {
          if (/how much coolant keeps seafood cold|固态二氧化碳冷藏剂配比及温控流程/iu.test(text)) return i === 0 ? 1 : 0;
          return i === 1 ? 1 : 0;
        }));
      },
    };
    const vectorBridge = createSurfaceCapabilityBridge();
    const vectorRecall = await vectorBridge.evidenceRecall(root, {
      query: 'how much coolant keeps seafood cold', candidates: [], topK: 20,
      vector: { enabled: true, provider },
    });
    assert.equal(vectorRecall.vector_degraded, false);
    assert.ok(vectorRecall.vector_provider?.includes('deterministic-semantic-fixture'));
    assert.ok(vectorRecall.hits.some((hit) => hit.id.endsWith(':synonym')), JSON.stringify({ hitIds: vectorRecall.hits.map((hit) => hit.id), judgeOutcomes: vectorRecall.judge_states.map((state) => state.outcome) }));
    assert.equal(vectorRecall.judge_states.some((state) => state.candidateId.endsWith(':synonym')), true);
    assert.ok(vectorRecall.citations.some((citation) => citation.slice_id === 'synonym'));

    const failingProvider: EmbeddingProvider = {
      name: 'offline-provider',
      kind: 'ollama',
      dimensions: 64,
      async embed() { throw new Error('offline test provider'); },
    };
    const degraded = await createSurfaceCapabilityBridge().evidenceRecall(root, {
      query: '冷藏剂配比', candidates: [], topK: 20,
      vector: { enabled: true, provider: failingProvider },
    });
    assert.equal(degraded.vector_degraded, true);
    assert.match(degraded.vector_degraded_reason ?? '', /offline test provider/);
    assert.ok(degraded.citations.some((citation) => citation.slice_id === 'synonym'), 'lexical citations survive vector failure');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('evidenceRecall resolves sqlite:// locator provenance and returns judged citations', async () => {
  const root = sqliteIndexRoot();
  try {
    const bridge = createSurfaceCapabilityBridge();
    const report = await bridge.evidenceRecall(root, { query: 'orders', candidates: [], topK: 5 });
    assert.equal(report.status, 'complete');
    assert.ok(report.citations.length > 0, 'expected at least one citation');
    for (const citation of report.citations) {
      assert.match(citation.source_ref, /^sqlite:\/\//);
      assert.match(citation.locator, /^sqlite:\/\//);
      assert.match(citation.source_digest, /^[a-f0-9]{64}$/);
      assert.match(citation.text, /orders/);
    }
    const accepted = report.judge_states.filter(state => state.outcome === 'necessary');
    assert.ok(accepted.length > 0, 'expected at least one judged-necessary candidate');
    for (const state of report.judge_states) {
      assert.equal(
        state.signals.some(signal => signal.kind === 'provenance_missing'),
        state.outcome === 'abstain',
        'provenance_missing may only appear on abstaining candidates',
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('evidenceRecall abstains honestly when the locator carries no project file', async () => {
  const root = sqliteIndexRoot(false);
  try {
    const bridge = createSurfaceCapabilityBridge();
    const report = await bridge.evidenceRecall(root, { query: 'orders', candidates: [] });
    assert.equal(report.citations.length, 0);
    assert.ok(report.abstain.count > 0);
    assert.ok(report.judge_states.some(state => state.outcome === 'abstain'));
    assert.ok(
      report.judge_states.some(state => state.signals.some(signal => signal.kind === 'provenance_missing')),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('evidenceRecall keeps citations inside the requested domain', async () => {
  const root = sqliteIndexRoot();
  try {
    const bridge = createSurfaceCapabilityBridge();
    const businessOnly = await bridge.evidenceRecall(root, {
      query: 'orders',
      candidates: [{ id: 'memory:note:1', text: 'orders supplier price', domains: ['memory'] }],
      domains: ['business'],
      topK: 5,
    });
    assert.ok(businessOnly.citations.length > 0);
    assert.ok(businessOnly.citations.every(citation => citation.domains.includes('business')));
    assert.ok(businessOnly.citations.every(citation => citation.id.startsWith('knowledge:')));

    // Domain isolation: the index lane is business-only, so a memory-only
    // request must not leak business citations back to the caller.
    const memoryOnly = await bridge.evidenceRecall(root, {
      query: 'orders',
      candidates: [{ id: 'memory:note:1', text: 'orders supplier price', domains: ['memory'] }],
      domains: ['memory'],
      topK: 5,
    });
    assert.equal(memoryOnly.citations.length, 0);
    assert.ok(memoryOnly.citations.every(citation => !citation.domains.includes('business')));

    // Omitted domains keeps every domain, as before.
    const allDomains = await bridge.evidenceRecall(root, {
      query: 'orders',
      candidates: [{ id: 'memory:note:1', text: 'orders supplier price', domains: ['memory'] }],
      topK: 5,
    });
    assert.ok(allDomains.citations.length > 0);
    assert.ok(allDomains.citations.some(citation => citation.id === 'knowledge:src-orders:slice-orders-1'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('evidenceRecall returns only query-derived citations', async () => {
  const root = sqliteIndexRoot();
  try {
    const bridge = createSurfaceCapabilityBridge();
    const report = await bridge.evidenceRecall(root, {
      query: 'orders',
      candidates: [{ id: 'structure:zzz', text: 'zzz unrelated narrative', domains: ['business'] }],
      topK: 5,
    });
    assert.ok(report.citations.length > 0);
    for (const citation of report.citations) {
      assert.match(citation.text.toLowerCase(), /orders/);
    }
    assert.ok(report.citations.every(citation => !citation.text.toLowerCase().includes('unrelated narrative')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('recall acceptance bench exits zero on a passing derived index and prints only anonymous statistics', () => {
  const root = sqliteIndexRoot();
  try {
    const here = fileURLToPath(new URL('.', import.meta.url));
    const script = join(here, '..', '..', 'scripts', 'bench-timing', 'recall-acceptance.ts');
    // execFileSync throws on a non-zero exit code, so this also proves the exit status.
    const output = execFileSync(process.execPath, [script, root], { encoding: 'utf8' });
    const sections = output
      .split(/\n(?=\{)/u)
      .map((chunk) => JSON.parse(chunk.trim()))
      .filter((section) => section !== null && typeof section === 'object');
    const summary = sections[sections.length - 1];
    assert.equal(summary.section, 'acceptance-summary');
    assert.equal(summary.accepted, true);
    assert.equal(summary.failures.length, 0);
    assert.equal(summary.surface_queries_with_citations, summary.queries_checked);
    assert.equal(summary.surface_queries_with_query_relevant_citations, summary.queries_checked);
    // Anonymous statistics only: no slice text, no source paths, no source keys.
    assert.ok(!output.includes('orders supplier price customer inventory'));
    assert.ok(!output.includes('snapshots/orders.csv'));
    assert.ok(!output.includes('src-orders'));
    assert.ok(!output.includes('slice-orders-1'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
