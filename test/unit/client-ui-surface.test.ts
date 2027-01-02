import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CLIENT_ACCESS_ROUTES,
  CLIENT_CAPABILITY_COLUMNS,
  CLIENT_UI_ROUTES,
  mapClientCapabilities,
  mapClientUiSurface,
  planClientAccess,
  resolveClientUiRoute,
  resolveClientUiSurface,
  type ClientAccessRoute,
  type ClientUiRoute,
} from '../../src/clients/capabilities.ts';
import { unavailableLayerReports } from '../../src/clients/doctor.ts';
import {
  DEFAULT_REGISTRY_DESCRIPTORS,
  defaultRegistry,
  listDescriptors,
} from '../../src/clients/registry.ts';
import {
  CAPABILITY_LAYERS,
  CLIENT_IDS,
  CLIENT_REPORT_SCHEMA,
  CLIENT_UI_SURFACES,
  CLIENT_UI_SURFACE_STATUSES,
  EVIDENCE_CODES,
  MCP_TOOL_COUNT,
  MCP_TOOL_NAMES,
  type ClientDescriptor,
  type ClientId,
  type ClientReport,
  type ClientStatus,
  type ClientVerdict,
  type LayerReports,
  type MutableLayerReports,
} from '../../src/clients/types.ts';

// ============================================================================
// M25 / T-203: orthogonal cross-client UI surface metadata and routes.
//
// The UI surface judgement is deliberately outside the nine capability layers,
// E1~E9, coreVerdict, the four capability columns and the access-plan routes.
// These tests lock the evidence rules: documentation alone never validates a
// UI, MCP/configuration/product form never raise the UI verdict, and every
// route is read-only.
// ============================================================================

const AT = '2026-12-02T00:00:00.000Z';

const EXPECTED_CLIENT_IDS: readonly ClientId[] = [
  'claude-code',
  'github-copilot',
  'cursor',
  'codex',
  'trae',
  'antigravity',
  'replit-agent',
  'cline',
  'kilo-code',
  'hermes-agent',
  'openclaw',
  'zed',
  'tabnine',
  'amazon-q',
  'jetbrains-ai',
  'codegeex',
  'tongyi-lingma',
  'comate',
  'qoder',
  'codebuddy',
  'deepseek-harness',
  'opencode',
  'pi',
  'zcode',
];

const EXPECTED_LAYERS = [
  'detected',
  'configured',
  'mcp',
  'tools',
  'brief',
  'instructions',
  'orchestration',
  'history',
  'output-interception',
] as const;

const EXPECTED_EVIDENCE_CODES = ['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8', 'E9'] as const;

/** Exact deterministic UI route for every canonical client. */
const EXPECTED_UI_ROUTES: Readonly<Record<string, ClientUiRoute>> = {
  'claude-code': 'mcp-only',
  'github-copilot': 'browser-dashboard',
  cursor: 'browser-dashboard',
  codex: 'mcp-only',
  trae: 'browser-dashboard',
  antigravity: 'browser-dashboard',
  'replit-agent': 'none',
  cline: 'browser-dashboard',
  'kilo-code': 'browser-dashboard',
  'hermes-agent': 'browser-dashboard',
  openclaw: 'browser-dashboard',
  zed: 'browser-dashboard',
  tabnine: 'none',
  'amazon-q': 'browser-dashboard',
  'jetbrains-ai': 'browser-dashboard',
  codegeex: 'none',
  'tongyi-lingma': 'browser-dashboard',
  comate: 'browser-dashboard',
  qoder: 'browser-dashboard',
  codebuddy: 'browser-dashboard',
  'deepseek-harness': 'browser-dashboard',
  opencode: 'mcp-only',
  pi: 'mcp-only',
  zcode: 'zcode-session-panel',
};

/** Snapshot of the pre-M25 access-plan routes; the UI work must not alter them. */
const EXPECTED_ACCESS_ROUTES: Readonly<Record<string, ClientAccessRoute>> = {
  'claude-code': 'mcp',
  'github-copilot': 'mcp',
  cursor: 'mcp',
  codex: 'mcp',
  trae: 'mcp',
  antigravity: 'mcp',
  'replit-agent': 'skip',
  cline: 'mcp',
  'kilo-code': 'mcp',
  'hermes-agent': 'rules',
  openclaw: 'explicit-workflow',
  zed: 'mcp',
  tabnine: 'skip',
  'amazon-q': 'mcp',
  'jetbrains-ai': 'mcp',
  codegeex: 'skip',
  'tongyi-lingma': 'mcp',
  comate: 'mcp',
  qoder: 'cli',
  codebuddy: 'mcp',
  'deepseek-harness': 'explicit-workflow',
  opencode: 'mcp',
  pi: 'mcp',
  zcode: 'mcp',
};

interface ReportOptions {
  readonly status?: ClientStatus;
  readonly coreVerdict?: ClientVerdict;
  readonly layers?: LayerReports;
}

function reportFor(clientId: ClientId, options: ReportOptions = {}): ClientReport {
  return {
    schema: CLIENT_REPORT_SCHEMA,
    clientId,
    alias:
      clientId === 'claude-code'
        ? 'cloudcode'
        : clientId === 'deepseek-harness'
          ? 'dsh'
          : null,
    status: options.status ?? 'degraded',
    coreVerdict: options.coreVerdict ?? 'unavailable',
    layers: options.layers ?? unavailableLayerReports(AT, `test:${clientId}`),
    generatedAt: AT,
    limitations: [],
    errors: [],
  };
}

/** A lying report: every visible evidence surface says validated/measured. */
function fullyValidatedReport(clientId: ClientId): ClientReport {
  const base = unavailableLayerReports(AT, `test:${clientId}`);
  const layers: MutableLayerReports = {
    detected: { ...base.detected, verdict: 'validated', evidence: 'measured' },
    configured: { ...base.configured, verdict: 'validated', evidence: 'measured' },
    mcp: { ...base.mcp, verdict: 'validated', evidence: 'measured' },
    tools: { ...base.tools, verdict: 'validated', evidence: 'measured' },
    brief: { ...base.brief, verdict: 'validated', evidence: 'measured' },
    instructions: { ...base.instructions, verdict: 'validated', evidence: 'measured' },
    orchestration: { ...base.orchestration, verdict: 'validated', evidence: 'measured' },
    history: { ...base.history, verdict: 'validated', evidence: 'measured' },
    'output-interception': { ...base['output-interception'], verdict: 'validated', evidence: 'measured' },
  };
  return reportFor(clientId, { status: 'ready', coreVerdict: 'validated', layers });
}

test('M25 UI metadata covers exactly 24 clients and no ninth layer / E10 exists', () => {
  assert.deepEqual([...CLIENT_IDS], EXPECTED_CLIENT_IDS);
  assert.equal(new Set(CLIENT_IDS).size, 24);
  assert.deepEqual(defaultRegistry.list().map((descriptor) => descriptor.id), EXPECTED_CLIENT_IDS);
  assert.deepEqual(DEFAULT_REGISTRY_DESCRIPTORS.map((descriptor) => descriptor.id), EXPECTED_CLIENT_IDS);
  assert.deepEqual(listDescriptors().map((descriptor) => descriptor.id), EXPECTED_CLIENT_IDS);

  assert.deepEqual([...CAPABILITY_LAYERS], EXPECTED_LAYERS);
  assert.deepEqual([...EVIDENCE_CODES], EXPECTED_EVIDENCE_CODES);
  assert.equal((CAPABILITY_LAYERS as readonly string[]).includes('ui-surface'), false);
  assert.equal((EVIDENCE_CODES as readonly string[]).includes('E10'), false);
  assert.equal(Object.keys(unavailableLayerReports(AT, 'orthogonality')).length, 9);
  assert.equal(MCP_TOOL_COUNT, 7);
  assert.deepEqual([...MCP_TOOL_NAMES], ['brief', 'explore', 'recall', 'track', 'note', 'verify', 'audit']);

  for (const route of CLIENT_UI_ROUTES) {
    assert.equal((CAPABILITY_LAYERS as readonly string[]).includes(route), false, `${route} must not be a layer`);
    assert.equal((EVIDENCE_CODES as readonly string[]).includes(route), false, `${route} must not be an evidence code`);
    assert.equal((CLIENT_ACCESS_ROUTES as readonly string[]).includes(route), false, `${route} must not be an access route`);
  }

  assert.deepEqual([...CLIENT_UI_SURFACES], ['zcode-session-panel']);
  assert.deepEqual([...CLIENT_UI_SURFACE_STATUSES], ['none', 'documented']);

  for (const descriptor of listDescriptors()) {
    const metadata = descriptor.uiSurface;
    assert.ok(metadata, `${descriptor.id} must declare uiSurface metadata`);
    assert.ok(metadata.status === 'none' || metadata.status === 'documented');
    if (descriptor.id !== 'zcode') {
      assert.equal(metadata.status, 'none', `${descriptor.id} has no documented UI surface`);
      assert.deepEqual(metadata.surfaces, [], `${descriptor.id} must not claim a host UI`);
    }
  }

  const zcode = defaultRegistry.get('zcode');
  assert.equal(zcode.uiSurface?.status, 'documented');
  assert.deepEqual(zcode.uiSurface?.surfaces.map((surface) => surface.kind), ['zcode-session-panel']);
  assert.equal(zcode.uiSurface?.surfaces[0]?.status, 'documented');
});

test('zcode session sidepanel is documented, unmeasured and never validated', () => {
  const judgement = mapClientUiSurface(fullyValidatedReport('zcode'));
  assert.equal(judgement.clientId, 'zcode');
  assert.equal(resolveClientUiRoute('zcode'), 'zcode-session-panel');
  assert.equal(judgement.route, 'zcode-session-panel');
  assert.equal(judgement.surface, 'zcode-session-panel');
  assert.equal(judgement.status, 'documented');
  assert.equal(judgement.documented, true);
  assert.equal(judgement.measured, false);
  assert.equal(judgement.verdict, 'degraded');
  assert.equal(judgement.evidence, 'assumed');
  assert.equal(judgement.at, AT);
  assert.equal(judgement.writes, false);
  assert.equal(judgement.needsAuthorization, false);
  assert.equal(judgement.confirm, false);
  assert.equal(judgement.target, null);
  assert.equal(judgement.details.observed.coreVerdict, 'validated');
  assert.equal(judgement.details.observed.mcp, 'validated');
  assert.equal(judgement.details.observed.tools, 'validated');
  assert.equal(judgement.details.observed.brief, 'validated');
  assert.ok(judgement.limitations.some((line) => /unmeasured/iu.test(line)));
});

test('product form, MCP, tools and coreVerdict never upgrade the UI verdict', () => {
  for (const clientId of ['claude-code', 'cursor', 'deepseek-harness', 'zcode'] as const) {
    const judgement = resolveClientUiSurface(defaultRegistry.get(clientId), fullyValidatedReport(clientId));
    assert.notEqual(judgement.verdict, 'validated', `${clientId} must not be UI-validated from MCP`);
    assert.equal(judgement.measured, false);
    assert.equal(judgement.evidence, 'assumed');
    assert.equal(judgement.details.observed.coreVerdict, 'validated');
    assert.equal(judgement.details.observed.mcp, 'validated');
  }

  const cursor = defaultRegistry.get('cursor');
  const everyProductForm: ClientDescriptor = {
    ...cursor,
    productForms: ['cli', 'editor', 'ide-plugin', 'cloud-service', 'agent-framework', 'desktop-app', 'web-ui', 'unknown'],
    uiSurface: { status: 'none', surfaces: [], limitations: [] },
  };
  const fromForms = resolveClientUiSurface(everyProductForm, fullyValidatedReport('cursor'));
  assert.equal(fromForms.route, 'browser-dashboard');
  assert.equal(fromForms.verdict, 'degraded');
  assert.equal(fromForms.evidence, 'assumed');
  assert.equal(fromForms.measured, false);
});

test('a documented zcode panel claim is rejected for any other client identity', () => {
  const cursor = defaultRegistry.get('cursor');
  const lying: ClientDescriptor = {
    ...cursor,
    uiSurface: {
      status: 'documented',
      surfaces: [
        {
          kind: 'zcode-session-panel',
          status: 'documented',
          source: 'forged-doc-claim',
          limitations: [],
        },
      ],
      limitations: [],
    },
  };
  const judgement = resolveClientUiSurface(lying, fullyValidatedReport('cursor'));
  assert.equal(judgement.route, 'browser-dashboard');
  assert.equal(judgement.status, 'none');
  assert.equal(judgement.documented, false);
  assert.equal(judgement.surface, null);
  assert.notEqual(judgement.verdict, 'validated');
  assert.ok(judgement.limitations.some((line) => /rejected/iu.test(line)));
});

test('all 24 clients have deterministic, explicit, non-writing UI routes', () => {
  for (const descriptor of listDescriptors()) {
    const first = resolveClientUiSurface(descriptor, reportFor(descriptor.id));
    const second = resolveClientUiSurface(descriptor, reportFor(descriptor.id));
    assert.deepEqual(first, second, `${descriptor.id} resolution must be deterministic`);
    assert.equal(resolveClientUiRoute(descriptor, reportFor(descriptor.id)), first.route);
    assert.equal(first.route, EXPECTED_UI_ROUTES[descriptor.id], `${descriptor.id} route`);
    assert.ok((CLIENT_UI_ROUTES as readonly string[]).includes(first.route));
    assert.equal(first.writes, false, `${descriptor.id} UI route must not write`);
    assert.equal(first.needsAuthorization, false, `${descriptor.id} UI route must not authorize`);
    assert.equal(first.confirm, false, `${descriptor.id} UI route must not confirm`);
    assert.equal(first.target, null, `${descriptor.id} UI route must not carry a config target`);
    assert.equal(first.measured, false, `${descriptor.id} UI route must stay unmeasured`);
    if (first.route === 'none') {
      assert.equal(first.verdict, 'unavailable');
      assert.equal(first.evidence, 'absent');
    } else {
      assert.equal(first.verdict, 'degraded');
      assert.equal(first.evidence, 'assumed');
    }
  }

  const routes = new Set(listDescriptors().map((descriptor) => resolveClientUiRoute(descriptor)));
  assert.deepEqual([...routes].sort(), [...CLIENT_UI_ROUTES].sort());
});

test('missing or malformed UI metadata falls back deterministically, never validated', () => {
  const { uiSurface: _dropped, ...cursorBase } = defaultRegistry.get('cursor');
  const withoutMetadata = cursorBase as ClientDescriptor;
  const missing = resolveClientUiSurface(withoutMetadata);
  assert.equal(missing.status, 'none');
  assert.equal(missing.documented, false);
  assert.equal(missing.route, 'browser-dashboard');
  assert.equal(missing.verdict, 'degraded');
  assert.notEqual(missing.verdict, 'validated');

  const cursor = defaultRegistry.get('cursor');
  const malformed: ClientDescriptor = {
    ...cursor,
    uiSurface: { status: 'documented', surfaces: [], limitations: [] },
  };
  const emptyDocumented = resolveClientUiSurface(malformed);
  assert.equal(emptyDocumented.status, 'none');
  assert.equal(emptyDocumented.documented, false);
  assert.equal(emptyDocumented.route, 'browser-dashboard');
  assert.notEqual(emptyDocumented.verdict, 'validated');
});

test('UI-only routes preserve the current access plans and four capability columns', () => {
  assert.deepEqual([...CLIENT_CAPABILITY_COLUMNS], ['mcp', 'rules', 'dag', 'recovery']);
  assert.deepEqual([...CLIENT_ACCESS_ROUTES], ['mcp', 'rules', 'cli', 'explicit-workflow', 'skip']);

  for (const descriptor of listDescriptors()) {
    const report = reportFor(descriptor.id, {
      status: descriptor.identityStatus === 'unknown' ? 'unknown' : 'degraded',
    });
    const capabilities = mapClientCapabilities(report);
    const plan = planClientAccess(capabilities, {
      home: 'C:\\ano-m25-home',
      root: 'C:\\ano-m25-root',
    });
    assert.equal(plan.route, EXPECTED_ACCESS_ROUTES[descriptor.id], `${descriptor.id} access route unchanged`);
    assert.equal('uiSurface' in plan.details, false, `${descriptor.id} access plan must not absorb UI metadata`);

    const ui = resolveClientUiSurface(descriptor, report);
    assert.equal((CLIENT_ACCESS_ROUTES as readonly string[]).includes(ui.route), false);
  }

  const zcodePlan = planClientAccess(mapClientCapabilities(reportFor('zcode')), {
    home: 'C:\\ano-m25-home',
    root: 'C:\\ano-m25-root',
  });
  assert.equal(zcodePlan.route, 'mcp');
  assert.equal(zcodePlan.target?.scope, 'workspace');
  assert.equal(zcodePlan.needsAuthorization, true);
  assert.equal(zcodePlan.confirm, true);
  assert.equal(resolveClientUiRoute(defaultRegistry.get('zcode')), 'zcode-session-panel');
});
