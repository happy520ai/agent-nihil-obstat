import { createHash } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { resolveRoot } from '../connect/paths.ts';
import { buildDashboardSnapshot, type DashboardFilters, type DashboardSnapshot } from './dashboard-data.ts';
import { parseDashboardFilters } from './dashboard-filters.ts';
import { DASHBOARD_CSP, renderDashboard } from './dashboard-ui.ts';
import { DASHBOARD_CLIENT_SCRIPT } from './dashboard-client.ts';
import { DashboardOperationStore } from './dashboard-operation-store.ts';
import { DashboardObservability } from './dashboard-observability.ts';
import { UI_HOST, isLoopbackHostHeader } from './ui.ts';

const PM_FILES = new Set(['tasks.json', 'sessions.json', 'roadmap.json', 'changelog.md']);
const MAX_CLIENTS = 64;
const MAX_URL_LENGTH = 4096;
const CLIENT_HEARTBEAT_MS = 25_000;
const FILE_DEBOUNCE_MS = 120;

export interface DashboardServerOptions { root: string; port?: number; host?: string; operationStore?: DashboardOperationStore }
export interface DashboardServerHandle { server: Server; port: number; url: string; close: () => Promise<void> }
interface DashboardClient { response: ServerResponse; filters: DashboardFilters; lastDigest: string }

function headers(response: ServerResponse): void {
  response.setHeader('Content-Security-Policy', DASHBOARD_CSP);
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}
function send(response: ServerResponse, status: number, type: string, body: string): void {
  response.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'content-length': Buffer.byteLength(body) });
  response.end(body);
}
export { parseDashboardFilters } from './dashboard-filters.ts';
function snapshot(root: string, filters: DashboardFilters): DashboardSnapshot {
  return buildDashboardSnapshot(root, filters);
}
function digest(data: DashboardSnapshot): string {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}
function eventFrame(data: DashboardSnapshot): string {
  return `id: ${data.generatedAt}\nevent: snapshot\ndata: ${JSON.stringify(data)}\n\n`;
}
async function dashboardClientAsset(): Promise<string> {
  return DASHBOARD_CLIENT_SCRIPT;
}

/** Loopback-only, GET-only dashboard with bounded SSE clients and read-only PM file watching. */
export async function startDashboardServer(options: DashboardServerOptions): Promise<DashboardServerHandle> {
  if (options.host !== undefined && options.host !== UI_HOST) throw new Error(`Dashboard must bind ${UI_HOST}; refusing ${options.host}`);
  const root = resolveRoot(options.root);
  const pmDirectory = join(root, '.pm');
  const operationStore = options.operationStore ?? new DashboardOperationStore(root);
  const observability = new DashboardObservability(() => performance.now(), () => new Date().toISOString(), operationStore);
  const clients = new Set<DashboardClient>();
  let watcher: FSWatcher | undefined;
  let debounce: NodeJS.Timeout | undefined;
  let closed = false;
  const server = createServer((request, response) => {
    void handleRequest(root, observability, request, response, clients).catch(() => {
      if (!response.headersSent) headers(response);
      send(response, 500, 'text/plain', 'Dashboard request failed\n');
    });
  });
  const notify = (): void => {
    if (closed) return;
    for (const client of clients) {
      if (client.response.destroyed || client.response.writableEnded) { clients.delete(client); continue; }
      try {
        const current = snapshot(root, client.filters);
        const currentDigest = digest(current);
        if (currentDigest === client.lastDigest) continue;
        client.lastDigest = currentDigest;
        if (!client.response.write(eventFrame(current))) {
          clients.delete(client);
          client.response.end();
        }
      } catch {
        if (!client.response.destroyed) client.response.write('event: unavailable\ndata: {}\n\n');
      }
    }
  };
  try {
    watcher = watch(pmDirectory, { persistent: false }, (_event, filename) => {
      if (filename && !PM_FILES.has(String(filename))) return;
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(notify, FILE_DEBOUNCE_MS);
      debounce.unref();
    });
  } catch {
    // A missing .pm directory is a valid empty-project state; the read API still works.
  }
  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (client.response.destroyed || client.response.writableEnded) clients.delete(client);
      else client.response.write(': keep-alive\n\n');
    }
  }, CLIENT_HEARTBEAT_MS);
  heartbeat.unref();
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => { server.off('listening', onListening); reject(error); };
    const onListening = (): void => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(options.port ?? 0, UI_HOST);
  });
  const address = server.address() as AddressInfo | null;
  if (!address) throw new Error('Dashboard server did not expose an address');
  return {
    server,
    port: address.port,
    url: `http://${UI_HOST}:${address.port}/`,
    close: async () => {
      if (closed) return;
      closed = true;
      if (debounce) clearTimeout(debounce);
      clearInterval(heartbeat);
      watcher?.close();
      for (const client of clients) { client.response.end(); }
      clients.clear();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
      await operationStore.settled();
    },
  };
}

async function handleRequest(root: string, observability: DashboardObservability, request: IncomingMessage, response: ServerResponse, clients: Set<DashboardClient>): Promise<void> {
  headers(response);
  if (!isLoopbackHostHeader(request.headers.host)) { send(response, 403, 'text/plain', 'Forbidden host\n'); return; }
  if (request.method !== 'GET') { response.setHeader('Allow', 'GET'); send(response, 405, 'text/plain', 'Method not allowed\n'); return; }
  const target = request.url ?? '/';
  if (target.length > MAX_URL_LENGTH) { send(response, 414, 'text/plain', 'URI too long\n'); return; }
  let url: URL;
  try { url = new URL(target, 'http://127.0.0.1'); }
  catch { send(response, 400, 'text/plain', 'Bad request\n'); return; }
  const isSse = url.pathname === '/events';
  const isApi = url.pathname === '/api/dashboard';
  if (url.pathname === '/api/dashboard/operations') {
    const limits = url.searchParams.getAll('limit');
    const rawLimit = limits[0];
    const limit = rawLimit === undefined ? 100 : Number(rawLimit);
    if (limits.length > 1 || (rawLimit !== undefined && !/^\d+$/u.test(rawLimit))
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000
      || [...url.searchParams.keys()].some((key) => key !== 'limit')) {
      send(response, 400, 'application/json', '{"error":"invalid operations options"}\n');
      return;
    }
    const payload = observability.measure('dashboard-operations', () => observability.snapshotV2(limit, { activeSseClients: clients.size }));
    const body = JSON.stringify(payload).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026');
    send(response, 200, 'application/json', body);
    return;
  }
  if (url.pathname === '/dashboard-client.js') {
    try { send(response, 200, 'text/javascript', await dashboardClientAsset()); }
    catch { send(response, 404, 'text/plain', 'Dashboard client asset unavailable\n'); }
    return;
  }
  if (url.pathname !== '/' && !isApi && !isSse) { send(response, 404, 'text/plain', 'Not found\n'); return; }
  let filters: DashboardFilters;
  try { filters = parseDashboardFilters(url.searchParams); }
  catch (error) { send(response, 400, 'text/plain', `${error instanceof Error ? error.message : 'Invalid query'}\n`); return; }
  if (isSse) {
    if (clients.size >= MAX_CLIENTS) { send(response, 503, 'text/plain', 'Too many dashboard streams\n'); return; }
    const data = observability.measure('dashboard-snapshot', () => snapshot(root, filters));
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const client: DashboardClient = { response, filters, lastDigest: digest(data) };
    clients.add(client);
    response.write(`retry: 2000\n${eventFrame(data)}`);
    response.on('close', () => clients.delete(client));
    return;
  }
  let data: DashboardSnapshot;
  try { data = observability.measure(isApi ? 'dashboard-current' : 'ui-resource', () => snapshot(root, filters)); }
  catch { send(response, 400, 'text/plain', 'Invalid dashboard query\n'); return; }
  if (isApi || url.searchParams.get('format') === 'json') {
    const body = JSON.stringify(data).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026');
    send(response, 200, 'application/json', body);
    return;
  }
  const html = renderDashboard(data);
  send(response, 200, 'text/html', html);
}
