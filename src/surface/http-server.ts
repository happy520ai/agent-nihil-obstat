import { randomUUID } from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import packageManifest from '../../package.json' with { type: 'json' };
import { resolve } from 'node:path';
import { readConfig } from '../core/config.ts';
import { assertTlsTransportConfig, verifyBearerToken } from './http-auth.ts';
import { isRecord } from './response-bounds.ts';
import { auditSurface, brief, defaultRoot, explore, note, recall, releaseVerification, trackTask, trackTaskUpdate, verifyContext, verifySurface } from './service.ts';
import { toolCatalogForProfile } from './tool-catalog.ts';
import { ToolResponses, type ToolResult } from './tool-response.ts';
import { z } from 'zod';

export interface HttpMcpServerOptions {
  readonly root?: string;
  readonly host?: string;
  readonly port?: number;
  readonly authToken: string;
  readonly allowRemote?: boolean;
  readonly requireTls?: boolean;
  readonly tls?: {
    readonly key: string | Buffer;
    readonly cert: string | Buffer;
    readonly ca?: string | Buffer;
  };
  readonly maxBodyBytes?: number;
}

export interface HttpMcpServerHandle {
  readonly url: string;
  readonly port: number;
  readonly tls: boolean;
  close(): Promise<void>;
}

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(text, 'utf8')),
  });
  res.end(text);
}

function readJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        rejectPromise(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolvePromise(text.length === 0 ? {} : JSON.parse(text));
      } catch {
        rejectPromise(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    });
  });
}

type ToolDispatcher = (projectRoot: string, input: Record<string, unknown>) => Promise<unknown>;

const HTTP_TOOL_DISPATCHERS: Readonly<Record<string, ToolDispatcher>> = {
  brief: (projectRoot, input) => brief(projectRoot, input as never),
  explore: (projectRoot, input) => explore(
    projectRoot,
    String(input.query ?? ''),
    typeof input.budget === 'number' ? input.budget : 100,
    undefined,
    { offset: typeof input.offset === 'number' ? input.offset : 0, full: true },
  ),
  recall: (projectRoot, input) => recall(projectRoot, input as never),
  note: (projectRoot, input) => note(projectRoot, input as never),
  track: (projectRoot, input) => {
    const payload = (input.payload && typeof input.payload === 'object' ? input.payload : {}) as Record<string, unknown>;
    if (input.kind === 'task' && input.operation === 'create') {
      return trackTask(projectRoot, payload, String(input.idem_key ?? ''));
    }
    return trackTaskUpdate(projectRoot, { ...payload, operation: input.operation }, String(input.idem_key ?? ''));
  },
  verify: (projectRoot, input) => (
    input.scope === 'release'
      ? releaseVerification(projectRoot, input)
      : input.scope === 'context'
        ? verifyContext(projectRoot, input as never)
        : verifySurface(projectRoot, input)
  ),
  audit: (projectRoot, input) => auditSurface(projectRoot, input),
};

async function dispatchMcpCall(defaultProjectRoot: string, name: string, rawArgs: unknown, responses: ToolResponses): Promise<ToolResult> {
  const input = (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {}) as Record<string, unknown>;
  const explicitRoot = typeof input.root === 'string' ? resolve(input.root) : undefined;
  const projectRoot = explicitRoot ?? defaultProjectRoot;
  if (name === 'brief' && input.source_read === true && typeof input.source_response === 'string') {
    return responses.page({
      id: input.source_response,
      ...(typeof input.source_response_path === 'string' ? { path: input.source_response_path } : {}),
      ...(typeof input.source_response_offset === 'number' ? { offset: input.source_response_offset } : {}),
    }, explicitRoot);
  }
  const handler = HTTP_TOOL_DISPATCHERS[name];
  if (!handler) throw new Error(`Unsupported HTTP MCP dispatch for tool ${name}`);
  if (name === 'brief' && input.source_read === true) {
    const requestedPageBytes = input.source_pm_tasks === true
      ? (typeof input.source_pm_page_bytes === 'number' ? input.source_pm_page_bytes : undefined)
      : input.source_file !== undefined
        ? (typeof input.source_file_page_bytes === 'number' ? input.source_file_page_bytes : undefined)
        : (typeof input.source_page_bytes === 'number' ? input.source_page_bytes : undefined);
    return responses.renderSource(async (pageBytes) => {
      const pageInput = pageBytes === undefined
        ? input
        : input.source_pm_tasks === true
          ? { ...input, source_pm_page_bytes: pageBytes }
          : input.source_file !== undefined
            ? { ...input, source_file_page_bytes: pageBytes }
            : { ...input, source_page_bytes: pageBytes };
      const value = await handler(projectRoot, pageInput);
      return isRecord(value) ? value : { value };
    }, explicitRoot, requestedPageBytes);
  }
  const data = await handler(projectRoot, input);
  return responses.render(name, isRecord(data) ? data : { value: data }, explicitRoot);
}

/**
 * S4-02 optional authenticated MCP-over-HTTP/SSE transport.
 * Default single-machine stdio MCP (`src/surface/mcp.ts`) stays unchanged.
 */
export async function startAnoHttpServer(options: HttpMcpServerOptions): Promise<HttpMcpServerHandle> {
  if (!options.authToken || options.authToken.length < 16) {
    throw new Error('authToken must be at least 16 characters');
  }
  const host = options.host ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(host) && options.allowRemote !== true) {
    throw new Error(`Refusing non-loopback HTTP bind (${host}) without allowRemote=true`);
  }
  if (!LOOPBACK_HOSTS.has(host) && options.tls === undefined) {
    throw new Error(`Refusing non-loopback HTTP bind (${host}) without TLS`);
  }
  assertTlsTransportConfig({
    ...(options.requireTls === undefined ? {} : { requireTls: options.requireTls }),
    ...(options.tls === undefined ? {} : { tls: options.tls }),
  });

  const projectRoot = resolve(options.root ?? defaultRoot());
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const sseClients = new Map<string, http.ServerResponse>();
  const responses = new ToolResponses();

  const requestListener = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
    if (req.method === 'GET' && urlPath === '/health') {
      sendJson(res, 200, { ok: true, protocol: 'ano.mcp-http-sse.v1' });
      return;
    }

    if (!verifyBearerToken(req.headers.authorization, options.authToken)) {
      sendJson(res, 401, { error: 'unauthorized', message: 'Valid Bearer token required' });
      return;
    }

    if (req.method === 'GET' && urlPath === '/sse') {
      const sessionId = randomUUID();
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });
      res.write(`event: endpoint\ndata: /messages?sessionId=${sessionId}\n\n`);
      sseClients.set(sessionId, res);
      req.on('close', () => { sseClients.delete(sessionId); });
      return;
    }

    if (req.method === 'POST' && (urlPath === '/mcp' || urlPath === '/messages')) {
      let rpc: Record<string, unknown>;
      try {
        const parsed = await readJsonBody(req, maxBodyBytes);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
          return;
        }
        rpc = parsed as Record<string, unknown>;
      } catch (err) {
        const code = typeof err === 'object' && err !== null && 'statusCode' in err ? Number((err as { statusCode: number }).statusCode) : 400;
        sendJson(res, code, { jsonrpc: '2.0', id: null, error: { code: -32700, message: err instanceof Error ? err.message : 'Parse error' } });
        return;
      }

      const id = rpc.id ?? null;
      const method = typeof rpc.method === 'string' ? rpc.method : '';
      try {
        let resultPayload: unknown;
        if (method === 'initialize') {
          resultPayload = {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'ano-http', version: packageManifest.version },
          };
        } else if (method === 'tools/list') {
          const catalog = toolCatalogForProfile(readConfig(projectRoot).profile);
          resultPayload = {
            tools: catalog.map((t) => ({
              name: t.name,
              description: t.summary,
              inputSchema: z.toJSONSchema(t.input, { io: 'input' }),
            })),
          };
        } else if (method === 'tools/call') {
          const params = (rpc.params && typeof rpc.params === 'object' ? rpc.params : {}) as Record<string, unknown>;
          const toolName = String(params.name ?? '');
          resultPayload = await dispatchMcpCall(projectRoot, toolName, params.arguments, responses);
        } else {
          sendJson(res, 404, { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
          return;
        }

        const responseObj = { jsonrpc: '2.0', id, result: resultPayload };
        const querySession = new URL(req.url ?? '/', 'http://localhost').searchParams.get('sessionId');
        const sse = querySession ? sseClients.get(querySession) : undefined;
        if (sse && !sse.writableEnded) {
          sse.write(`event: message\ndata: ${JSON.stringify(responseObj)}\n\n`);
        }
        sendJson(res, 200, responseObj);
      } catch (err) {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
        });
      }
      return;
    }

    sendJson(res, 404, { error: 'not_found' });
  };

  const server = options.tls
    ? https.createServer(options.tls, (req, res) => { void requestListener(req, res); })
    : http.createServer((req, res) => { void requestListener(req, res); });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(options.port ?? 0, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr !== null ? addr.port : (options.port ?? 0);
  const scheme = options.tls ? 'https' : 'http';
  const formattedHost = host.includes(':') ? `[${host}]` : host;

  return {
    url: `${scheme}://${formattedHost}:${actualPort}`,
    port: actualPort,
    tls: Boolean(options.tls),
    async close(): Promise<void> {
      for (const client of sseClients.values()) {
        try { client.end(); } catch { /* ignore */ }
      }
      sseClients.clear();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
