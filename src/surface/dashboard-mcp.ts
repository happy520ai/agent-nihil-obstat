import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListToolsRequestSchema, ReadResourceRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerAppResource, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { buildDashboardSnapshot, type DashboardSnapshot } from './dashboard-data.ts';
import { DASHBOARD_FILTER_KEYS, parseDashboardFilters } from './dashboard-filters.ts';
import { renderDashboardApp } from './dashboard-app-ui.ts';
import { resolveRoot } from '../connect/paths.ts';
import { DashboardObservability, type DashboardOperationSample } from './dashboard-observability.ts';
import { DashboardOperationStore } from './dashboard-operation-store.ts';

export const DASHBOARD_APP_URI = 'ui://ano-dashboard/dashboard.html';
export const DASHBOARD_CURRENT_URI = 'ano://dashboard/current';
export const DASHBOARD_SNAPSHOT_URI = 'ano://dashboard/snapshot';
export const DASHBOARD_OPERATIONS_URI = 'ano://dashboard/operations';
export const DASHBOARD_SNAPSHOT_TEMPLATE = 'ano://dashboard/snapshot{?granularity,period,timeZone,status,type,priority,milestone,author,tag,file,query,stepDone,verification,createdAfter,createdBefore,inactiveForMsMin,inactiveForMsMax,stagnant,limit}';
export const DASHBOARD_RESOURCE_MAX_URI = 2048;
export const DASHBOARD_RESOURCE_MAX_JSON_BYTES = 2 * 1024 * 1024;
const APP_BUILD_PATH = new URL('../../plugins/ano-dashboard/dist/dashboard-app.bundle.js', import.meta.url);

export interface DashboardResourceServerOptions {
  root?: string;
  observability?: DashboardObservability;
  /** Test hook: when supplied, the current shared dashboard UI renders a temporary project snapshot. */
  appScript?: string;
  /** Optional persistence sink for versioned operation telemetry. */
  operationStore?: DashboardOperationStore;
}

export function resolveDashboardRoot(input?: string): string {
  const value = input ?? process.env.ZCODE_WORKSPACE_ROOT ?? process.env.ZCODE_PROJECT_DIR ?? process.cwd();
  return resolveRoot(resolve(value));
}

function parsedFilters(url: URL) {
  if (url.protocol !== 'ano:' || url.hostname !== 'dashboard') throw new Error('Invalid dashboard resource URI');
  if (!['/current', '/snapshot', '/operations'].includes(url.pathname)) throw new Error('Unknown dashboard resource');
  if (url.href.length > DASHBOARD_RESOURCE_MAX_URI) throw new Error('Dashboard resource URI exceeds 2048 characters');
  const seen = new Set<string>();
  for (const key of url.searchParams.keys()) {
    if (!DASHBOARD_FILTER_KEYS.has(key)) throw new Error(`Unknown dashboard filter: ${key}`);
    if (seen.has(key)) throw new Error(`Duplicate dashboard filter: ${key}`);
    seen.add(key);
  }
  return parseDashboardFilters(url.searchParams);
}

function jsonContent(uri: string, value: unknown): { uri: string; mimeType: string; text: string } {
  const text = JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026');
  if (Buffer.byteLength(text) > DASHBOARD_RESOURCE_MAX_JSON_BYTES) throw new Error('Dashboard resource response exceeds 2 MiB');
  return { uri, mimeType: 'application/json', text };
}

function appHtmlClientScript(): string {
  for (const candidate of [new URL('./dashboard-app.bundle.js', import.meta.url), APP_BUILD_PATH]) {
    try { return readFileSync(candidate, 'utf8'); } catch { /* next installation layout */ }
  }
  throw new Error('Dashboard MCP App bundle is missing; run npm run build:plugin first');
}
function appHtmlFor(root: string, clientScript: string): string {
  if (clientScript.length > 2 * 1024 * 1024) throw new Error('Dashboard MCP App bundle exceeds 2 MiB');
  return renderDashboardApp(buildDashboardSnapshot(root, { limit: 200 }), clientScript);
}

/** A companion MCP server with UI/data resources and zero tools. */
export function createDashboardResourceServer(options: DashboardResourceServerOptions = {}): McpServer {
  const root = resolveDashboardRoot(options.root);
  const operationStore = options.operationStore ?? new DashboardOperationStore(root);
  const observability = options.observability ?? new DashboardObservability(() => performance.now(), () => new Date().toISOString(), operationStore);
  const server = new McpServer({ name: 'ano-dashboard-ui', version: '0.1.0' }, { capabilities: { tools: {}, resources: {} } });
  const closeServer = server.close.bind(server);
  server.close = async () => { await closeServer(); await operationStore.settled(); };
  server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  const clientScript = options.appScript ?? appHtmlClientScript();
  const readAppHtml = () => appHtmlFor(root, clientScript);
  server.server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = new URL(request.params.uri);
    if (request.params.uri === DASHBOARD_APP_URI) {
      return observability.measure('ui-resource', () => ({ contents: [{ uri: DASHBOARD_APP_URI, mimeType: RESOURCE_MIME_TYPE, text: readAppHtml() }] }));
    }
    if (request.params.uri === DASHBOARD_CURRENT_URI) {
      const startedAt = performance.now();
      const filters = parsedFilters(uri);
      const snapshot = buildDashboardSnapshot(root, { ...filters, limit: filters.limit ?? 200 });
      const measured = { ...snapshot, projectionDurationMs: performance.now() - startedAt };
      return observability.measure('dashboard-current', () => ({ contents: [jsonContent(DASHBOARD_CURRENT_URI, measured)] }));
    }
    if (uri.protocol === 'ano:' && uri.hostname === 'dashboard' && uri.pathname === '/operations') {
      // Default stays v1 for field compatibility; v2 is bounded and explicitly requested.
      const params = uri.searchParams;
      for (const key of params.keys()) if (key !== 'schema' && key !== 'limit') throw new Error('Unknown dashboard operations option');
      for (const key of ['schema', 'limit']) if (params.getAll(key).length > 1) throw new Error('Duplicate dashboard operations option');
      const schema = params.get('schema');
      if (schema !== null && schema !== 'v2') throw new Error('Unsupported dashboard operations schema');
      const rawLimit = params.get('limit');
      const limit = rawLimit === null ? 100 : Number(rawLimit);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('Dashboard operations limit is out of range');
      const versioned = schema === 'v2';
      return observability.measure('dashboard-operations', () => ({ contents: [jsonContent(DASHBOARD_OPERATIONS_URI, versioned ? observability.snapshotV2(limit) : observability.snapshot())] }));
    }
    if (uri.protocol === 'ano:' && uri.hostname === 'dashboard' && uri.pathname === '/snapshot') {
      const startedAt = performance.now();
      const filters = parsedFilters(uri);
      const snapshot = buildDashboardSnapshot(root, { ...filters, limit: filters.limit ?? 200 });
      const measured = { ...snapshot, projectionDurationMs: performance.now() - startedAt };
      return observability.measure('dashboard-snapshot', () => ({ contents: [jsonContent(uri.href, measured)] }));
    }
    throw new Error(`Dashboard resource not found: ${request.params.uri}`);
  });
  registerAppResource(server, 'ANO Task Dashboard', DASHBOARD_APP_URI, {
    description: '只读项目任务与历史性能看板（ZCode Desktop 本地工作区）',
    _meta: { ui: { prefersBorder: true } },
  }, async () => ({ contents: [{ uri: DASHBOARD_APP_URI, mimeType: RESOURCE_MIME_TYPE, text: readAppHtml() }] }));

  server.registerResource('dashboard-current', DASHBOARD_CURRENT_URI, {
    title: '当前任务与性能看板快照',
    description: '基于当前工作区 .pm/ 的有界只读快照',
    mimeType: 'application/json',
  }, async (uri) => {
    const filters = parsedFilters(uri);
    const snapshot = buildDashboardSnapshot(root, { ...filters, limit: filters.limit ?? 200 });
    return { contents: [jsonContent(DASHBOARD_CURRENT_URI, snapshot)] };
  });

  server.registerResource('dashboard-snapshot', DASHBOARD_SNAPSHOT_URI, {
    title: '筛选任务与性能看板快照（入口）',
    description: '查询参数由模板读取；此入口用于资源枚举',
    mimeType: 'application/json',
  }, async (uri) => observability.measure('dashboard-snapshot', () => {
    const filters = parsedFilters(uri);
    const snapshot = buildDashboardSnapshot(root, { ...filters, limit: filters.limit ?? 200 });
    return { contents: [jsonContent(uri.href, snapshot)] };
  }));

  server.registerResource('dashboard-operations', DASHBOARD_OPERATIONS_URI, {
    title: '看板操作性能日志',
    description: '进程内最多保留100条；仅覆盖看板资源读取，不是宿主完整 APM',
    mimeType: 'application/json',
  }, async () => ({ contents: [jsonContent(DASHBOARD_OPERATIONS_URI, observability.snapshot())] }));

  server.registerResource('dashboard-snapshot-template', new ResourceTemplate(DASHBOARD_SNAPSHOT_TEMPLATE, { list: undefined }), {
    title: '筛选任务与性能看板快照',
    description: '允许的 dashboard filters 会在服务端严格校验；root/path 参数不被接受',
    mimeType: 'application/json',
  }, async (uri) => {
    const filters = parsedFilters(uri);
    const snapshot = buildDashboardSnapshot(root, { ...filters, limit: filters.limit ?? 200 });
    return { contents: [jsonContent(uri.href, snapshot)] };
  });
  return server;
}

export async function startDashboardResourceServer(options: DashboardResourceServerOptions = {}): Promise<void> {
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const server = createDashboardResourceServer(options);
  await server.connect(new StdioServerTransport());
}
