import { createHash } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { resolveRoot } from '../connect/paths.ts';
import { buildDashboardSnapshot, type DashboardFilters, type DashboardGranularity, type DashboardSnapshot, type DashboardTaskStatus } from './dashboard-data.ts';
import { DASHBOARD_CSP, renderDashboard } from './dashboard-ui.ts';
import { DASHBOARD_CLIENT_SCRIPT } from './dashboard-client.ts';
import { UI_HOST, isLoopbackHostHeader } from './ui.ts';

const PM_FILES = new Set(['tasks.json', 'sessions.json', 'roadmap.json', 'changelog.md']);
const MAX_CLIENTS = 64;
const MAX_URL_LENGTH = 4096;
const CLIENT_HEARTBEAT_MS = 25_000;
const FILE_DEBOUNCE_MS = 120;
const statuses = new Set<DashboardTaskStatus>(['backlog', 'todo', 'in_progress', 'blocked', 'done', 'cancelled']);
const granularities = new Set<DashboardGranularity>(['year', 'month', 'iso-week', 'day', 'hour']);

export interface DashboardServerOptions { root: string; port?: number; host?: string }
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
function bounded(value: string | null, name: string, max = 512): string | undefined {
  if (value === null || value === '') return undefined;
  if (value.length > max) throw new Error(`${name} is too long`);
  return value;
}
function finiteNumber(value: string | null, name: string): number | undefined {
  if (value === null || value === '') return undefined;
  if (!/^\d{1,15}$/u.test(value)) throw new Error(`${name} must be a non-negative integer`);
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error(`${name} must be a safe integer`);
  return number;
}
export function parseDashboardFilters(search: URLSearchParams): DashboardFilters {
  const granularity = search.get('granularity') ?? undefined;
  const status = search.get('status') ?? undefined;
  const verification = search.get('verification') ?? undefined;
  const bool = (key: string): boolean | undefined => {
    const value = search.get(key);
    if (value === null || value === '') return undefined;
    if (value !== 'true' && value !== 'false') throw new Error(`${key} must be true or false`);
    return value === 'true';
  };
  if (granularity && !granularities.has(granularity as DashboardGranularity)) throw new Error('Invalid granularity');
  if (status && !statuses.has(status as DashboardTaskStatus)) throw new Error('Invalid status');
  if (verification && !['present', 'missing', 'unavailable'].includes(verification)) throw new Error('Invalid verification filter');
  const limit = finiteNumber(search.get('limit'), 'limit');
  if (limit !== undefined && (limit < 1 || limit > 5000)) throw new Error('limit must be between 1 and 5000');
  const inactiveForMsMin = finiteNumber(search.get('inactiveForMsMin'), 'inactiveForMsMin');
  const inactiveForMsMax = finiteNumber(search.get('inactiveForMsMax'), 'inactiveForMsMax');
  const filters: DashboardFilters = {
    ...(search.has('start') ? { start: bounded(search.get('start'), 'start')! } : {}),
    ...(search.has('end') ? { end: bounded(search.get('end'), 'end')! } : {}),
    ...(granularity ? { granularity: granularity as DashboardGranularity } : {}),
    ...(search.has('period') ? { period: bounded(search.get('period'), 'period', 32)! } : {}),
    ...(search.has('timeZone') ? { timeZone: bounded(search.get('timeZone'), 'timeZone', 80)! } : {}),
    ...(status ? { status } : {}),
    ...(search.has('type') ? { type: bounded(search.get('type'), 'type', 80)! } : {}),
    ...(search.has('priority') ? { priority: bounded(search.get('priority'), 'priority', 16)! } : {}),
    ...(search.has('milestone') ? { milestone: bounded(search.get('milestone'), 'milestone', 80)! } : {}),
    ...(search.has('author') ? { author: bounded(search.get('author'), 'author', 120)! } : {}),
    ...(search.has('tag') ? { tag: bounded(search.get('tag'), 'tag', 120)! } : {}),
    ...(search.has('file') ? { file: bounded(search.get('file'), 'file', 1024)! } : {}),
    ...(search.has('query') ? { query: bounded(search.get('query'), 'query', 500)! } : {}),
    ...(bool('stepDone') === undefined ? {} : { stepDone: bool('stepDone')! }),
    ...(verification ? { verification: verification as 'present' | 'missing' | 'unavailable' } : {}),
    ...(search.has('createdAfter') ? { createdAfter: bounded(search.get('createdAfter'), 'createdAfter', 64)! } : {}),
    ...(search.has('createdBefore') ? { createdBefore: bounded(search.get('createdBefore'), 'createdBefore', 64)! } : {}),
    ...(inactiveForMsMin === undefined ? {} : { inactiveForMsMin }),
    ...(inactiveForMsMax === undefined ? {} : { inactiveForMsMax }),
    ...(bool('stagnant') === undefined ? {} : { stagnant: bool('stagnant')! }),
    ...(limit === undefined ? {} : { limit }),
  };
  return filters;
}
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
  const clients = new Set<DashboardClient>();
  let watcher: FSWatcher | undefined;
  let debounce: NodeJS.Timeout | undefined;
  let closed = false;
  const server = createServer((request, response) => {
    void handleRequest(root, request, response, clients).catch(() => {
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
    },
  };
}

async function handleRequest(root: string, request: IncomingMessage, response: ServerResponse, clients: Set<DashboardClient>): Promise<void> {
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
    const data = snapshot(root, filters);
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
  try { data = snapshot(root, filters); }
  catch (error) { send(response, 400, 'text/plain', `${error instanceof Error ? error.message : 'Invalid dashboard query'}\n`); return; }
  if (isApi || url.searchParams.get('format') === 'json') {
    const body = JSON.stringify(data).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026');
    send(response, 200, 'application/json', body);
    return;
  }
  const html = renderDashboard(data);
  send(response, 200, 'text/html', html);
}
