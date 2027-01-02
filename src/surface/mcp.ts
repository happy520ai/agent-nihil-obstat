#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import packageManifest from '../../package.json' with { type: 'json' };
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { RepositoryShadow } from '../evolution/host-shadow.ts';
import { resolve } from 'node:path';
import { toolCatalogForProfile } from './tool-catalog.ts';
import { isDirectInvocation } from '../core/paths.ts';
import { readConfig } from '../core/config.ts';
import { debugLog } from './debug-log.ts';
import { auditSurface, assertLegacyConnectWriteAllowed, brief, capabilityListSurface, capabilityLoadSurface, capabilityRecallSurface, capabilitySyncSurface, defaultRoot, explore, migrateApplySurface, migratePlanSurface, migrateReconcileSurface, note, noteRelate, noteRevise, recall, recallProbe, releaseVerification, takeoverApply, takeoverDisable, takeoverGrant, takeoverRecover, takeoverRevoke, takeoverStatusSurface, trackTask, trackTaskUpdate, verifyContext, verifySurface } from './service.ts';

const loadConnect = () => import('../connect/index.ts');

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function result(value: unknown, compact = false): { content: { type: 'text'; text: string }[] } {
  return { content: [{ type: 'text', text: compact ? JSON.stringify(value) : JSON.stringify(value, null, 2) }] };
}
function error(error: unknown): { isError: true; content: { type: 'text'; text: string }[] } {
  return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] };
}

/**
 * ADR-009 §9: MCP and CLI call the same service functions, so the unified graph
 * status is already shared. This guard keeps the MCP projection honest even if
 * a future service regression returns `files=0` with `status='ok'`.
 */
function withGraphStatus(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const graph = isRecord(value.graph) ? value.graph : undefined;
  if (graph !== undefined && graph.status === 'ok' && graph.files === 0) {
    return { ...value, graph: { ...graph, status: 'degraded', stale: true, reason: 'scan-empty:0-files' } };
  }
  if (value.status === 'ok' && value.files === 0) {
    return { ...value, status: 'degraded', stale: true, reason: 'scan-empty:0-files' };
  }
  return value;
}

export function createMcpServer(root = defaultRoot()): McpServer {
  const server = new McpServer({ name: 'ano', version: packageManifest.version });
  const profile = readConfig(root).profile;
  debugLog('mcp', 'server.create', { version: packageManifest.version, profile });
  for (const tool of toolCatalogForProfile(profile)) server.registerTool(tool.name, { description: tool.summary, inputSchema: tool.input }, async (args: unknown) => {
    const startedMs = performance.now();
    debugLog('mcp', 'tool.start', { tool: tool.name });
    const done = <T extends { content: { type: 'text'; text: string }[]; isError?: true }>(outcome: T): T => {
      debugLog('mcp', 'tool.done', {
        tool: tool.name,
        durationMs: Math.round(performance.now() - startedMs),
        isError: outcome.isError === true,
      });
      return outcome;
    };
    const emit = (value: unknown, compact = false) => done(result(value, compact));
    const fail = (cause: unknown) => done(error(cause));
    try {
      const input = args as Record<string, unknown>;
      const projectRoot = typeof input.root === 'string' ? resolve(input.root) : root;
      // User-scope ANO serves any explicitly selected project. Each call opens
      // that project's own ledger; existingProjectRoot rejects non-Git/invalid
      // roots before state is created. Without root, use the client's cwd.
      if (tool.name === 'brief') {
        const briefInput: {
          include_memory_context?: true; context_budget?: number; micro_protocol?: true; source_read?: true;
          source_snapshot_id?: string; source_cursor?: string; source_page_bytes?: number;
          source_task_ids?: string[]; source_all_events?: true; source_files?: string[];
          source_file?: string; source_file_snapshot_id?: string; source_file_cursor?: string;
          source_file_page_bytes?: number; source_pm_tasks?: true; source_pm_snapshot_id?: string;
          source_pm_cursor?: string; source_pm_page_bytes?: number; source_pm_task_ids?: string[];
          source_newest_first?: boolean;
        } = {};
        if (input.include_memory_context === true) briefInput.include_memory_context = true;
        if (input.micro_protocol === true) briefInput.micro_protocol = true;
        if (typeof input.context_budget === 'number') briefInput.context_budget = input.context_budget;
        if (input.source_read === true) briefInput.source_read = true;
        if (typeof input.source_snapshot_id === 'string') briefInput.source_snapshot_id = input.source_snapshot_id;
        if (typeof input.source_cursor === 'string') briefInput.source_cursor = input.source_cursor;
        if (typeof input.source_page_bytes === 'number') briefInput.source_page_bytes = input.source_page_bytes;
        if (Array.isArray(input.source_task_ids)) briefInput.source_task_ids = input.source_task_ids.filter((id): id is string => typeof id === 'string');
        if (input.source_all_events === true) briefInput.source_all_events = true;
        if (Array.isArray(input.source_files)) briefInput.source_files = input.source_files.filter((file): file is string => typeof file === 'string');
        if (typeof input.source_file === 'string') briefInput.source_file = input.source_file;
        if (typeof input.source_file_snapshot_id === 'string') briefInput.source_file_snapshot_id = input.source_file_snapshot_id;
        if (typeof input.source_file_cursor === 'string') briefInput.source_file_cursor = input.source_file_cursor;
        if (typeof input.source_file_page_bytes === 'number') briefInput.source_file_page_bytes = input.source_file_page_bytes;
        if (input.source_pm_tasks === true) briefInput.source_pm_tasks = true;
        if (typeof input.source_pm_snapshot_id === 'string') briefInput.source_pm_snapshot_id = input.source_pm_snapshot_id;
        if (typeof input.source_pm_cursor === 'string') briefInput.source_pm_cursor = input.source_pm_cursor;
        if (typeof input.source_pm_page_bytes === 'number') briefInput.source_pm_page_bytes = input.source_pm_page_bytes;
        if (Array.isArray(input.source_pm_task_ids)) briefInput.source_pm_task_ids = input.source_pm_task_ids.filter((id): id is string => typeof id === 'string');
        if (typeof input.source_newest_first === 'boolean') briefInput.source_newest_first = input.source_newest_first;
        const capabilityRoots = Array.isArray(input.capability_roots) ? input.capability_roots.filter((root): root is string => typeof root === 'string' && root.length > 0) : undefined;
        const response = await brief(projectRoot, briefInput, { ...(capabilityRoots === undefined ? {} : { capabilityRoots }) });
        return emit(withGraphStatus(response), input.source_read === true);
      }
      if (tool.name === 'explore') return emit(withGraphStatus(await explore(projectRoot, String(input.query), typeof input.budget === 'number' ? input.budget : 100)));
      if (tool.name === 'track' && input.kind === 'task' && input.operation === 'create') return emit(await trackTask(projectRoot, input.payload as Record<string, unknown>, String(input.idem_key)));
      if (tool.name === 'track' && input.kind === 'task') {
        const payload = isRecord(input.payload) ? input.payload : {};
        return emit(await trackTaskUpdate(projectRoot, { ...payload, operation: input.operation }, String(input.idem_key)));
      }
      if (tool.name === 'track' && input.kind === 'takeover') {
        const operation = typeof input.operation === 'string' ? input.operation : '';
        const payload = isRecord(input.payload) ? input.payload : {};
        const confirm = payload.confirm === true;
        switch (operation) {
          case 'grant': {
            const scope = Array.isArray(payload.scope) ? payload.scope : [];
            return emit(await takeoverGrant(projectRoot, {
              scope: scope.map((entry) => String(entry)),
              grantedBy: String(payload.granted_by ?? ''),
              role: String(payload.role ?? ''),
              statement: String(payload.statement ?? ''),
            }));
          }
          case 'apply': {
            if (!confirm) return fail('takeover apply requires payload.confirm=true');
            return emit(await takeoverApply(projectRoot, { authorizationId: String(payload.authorization_id ?? '') }));
          }
          case 'status':
            return emit(takeoverStatusSurface(projectRoot));
          case 'recover': {
            if (!confirm) return fail('takeover recover requires payload.confirm=true');
            return emit(await takeoverRecover(projectRoot));
          }
          case 'disable': {
            if (!confirm) return fail('takeover disable requires payload.confirm=true');
            return emit(await takeoverDisable(projectRoot));
          }
          case 'revoke': {
            if (!confirm) return fail('takeover revoke requires payload.confirm=true');
            return emit(await takeoverRevoke(projectRoot));
          }
          default:
            return fail(`track takeover operation ${operation} is not implemented; no mutation was performed.`);
        }
      }
      if (tool.name === 'track' && input.kind === 'connection') {
        const operation = typeof input.operation === 'string' ? input.operation : '';
        const payload = isRecord(input.payload) ? input.payload : {};
        const expectedDigest = payload.expected_digest;
        if (expectedDigest !== undefined && (typeof expectedDigest !== 'string' || expectedDigest.length === 0)) {
          return fail('track connection payload.expected_digest must be a non-empty string');
        }
        const options = typeof expectedDigest === 'string' ? { expectedDigest } : {};
        switch (operation) {
          case 'plan':
            return emit(await (await loadConnect()).planConnection(projectRoot));
          case 'connect': {
            const outcome = await (await loadConnect()).connectProject(projectRoot, options);
            if (!outcome.report.connected) {
              return fail(`track connection connect did not complete (${outcome.report.reason ?? 'source-changed'}); nothing was written.`);
            }
            return emit(outcome);
          }
          case 'status':
            return emit(await (await loadConnect()).connectionStatus(projectRoot));
          case 'export':
            return emit(await (await loadConnect()).exportConnection(projectRoot));
          case 'handoff':
            return emit(await (await loadConnect()).handoffReadiness(projectRoot));
          case 'migrate_plan':
            return emit(await migratePlanSurface(projectRoot));
          case 'migrate_apply':
            // T-072: explicit legacy-write assertion for the MCP branch; the
            // service applies the same gate, so enforced refuses the legacy
            // PM→ANO migration while recovery/disabled keep their semantics.
            assertLegacyConnectWriteAllowed(projectRoot);
            return emit(await migrateApplySurface(projectRoot, payload, String(input.idem_key)));
          case 'reconcile':
            return emit(await migrateReconcileSurface(projectRoot));
          default:
            return fail(`track connection operation ${operation} is not implemented; no mutation was performed.`);
        }
      }
      if (tool.name === 'track' && input.kind === 'capability') {
        const operation = typeof input.operation === 'string' ? input.operation : '';
        const payload = isRecord(input.payload) ? input.payload : {};
        const capabilityInput = {
          ...(Array.isArray(payload.roots) ? { roots: payload.roots.filter((entry): entry is string => typeof entry === 'string') } : {}),
          ...(Array.isArray(payload.sources) ? { sources: payload.sources as never[] } : {}),
          ...(payload.kind === undefined ? {} : { kind: String(payload.kind) }),
          ...(payload.id === undefined ? {} : { id: String(payload.id) }),
          ...(payload.version === undefined ? {} : { version: String(payload.version) }),
          ...(payload.project_id === undefined ? {} : { project_id: String(payload.project_id) }),
          ...(payload.query === undefined ? {} : { query: String(payload.query) }),
          ...(Array.isArray(payload.domains) ? { domains: payload.domains.filter((entry): entry is string => typeof entry === 'string') } : {}),
          ...(payload.top_k === undefined ? {} : { top_k: payload.top_k as number }),
          ...(payload.allow_public_network === true ? { allow_public_network: true } : {}),
        };
        switch (operation) {
          case 'list': return emit(await capabilityListSurface(projectRoot, capabilityInput as never));
          case 'load': return emit(await capabilityLoadSurface(projectRoot, capabilityInput as never));
          case 'sync': return emit(await capabilitySyncSurface(projectRoot, capabilityInput as never));
          case 'recall': return emit(await capabilityRecallSurface(projectRoot, capabilityInput as never));
          default:
            return fail(`track capability operation ${operation} is not implemented; no mutation was performed.`);
        }
      }
      if (tool.name === 'note' && input.operation === 'revise') {
        const { root: _root, operation: _operation, ...body } = input;
        return emit(await noteRevise(projectRoot, body as never));
      }
      if (tool.name === 'note' && input.operation === 'relate') {
        const { root: _root, operation: _operation, ...body } = input;
        return emit(await noteRelate(projectRoot, body as never));
      }
      if (tool.name === 'note') return emit(await note(projectRoot, input as never));
      if (tool.name === 'recall' && input.mode === 'probe') return emit(await recallProbe(projectRoot, input as never));
      if (tool.name === 'recall' && input.capability_hybrid === true) {
        const capabilityInput = {
          ...(input.query === undefined ? {} : { query: String(input.query) }),
          ...(Array.isArray(input.domains) ? { domains: input.domains.filter((entry): entry is string => typeof entry === 'string') } : {}),
          ...(typeof input.top_k === 'number' ? { top_k: input.top_k } : {}),
          ...(Array.isArray(input.capability_roots) ? { roots: input.capability_roots.filter((entry): entry is string => typeof entry === 'string') } : {}),
          ...(typeof input.vector_enabled === 'boolean' ? { vector_enabled: input.vector_enabled } : {}),
          // T-275: evidence-driven recall bounds.

          ...(typeof input.max_rounds === 'number' ? { max_rounds: input.max_rounds } : {}),
          ...(typeof input.candidate_budget === 'number' ? { candidate_budget: input.candidate_budget } : {}),
          ...(typeof input.token_budget === 'number' ? { token_budget: input.token_budget } : {}),
        };
        return emit(await capabilityRecallSurface(projectRoot, capabilityInput as never));
      }
      if (tool.name === 'recall') return emit(await recall(projectRoot, input as never));
      if (tool.name === 'verify' && input.scope === 'task') return emit(await verifySurface(projectRoot, input));
      if (tool.name === 'verify' && input.scope === 'release') return emit(await releaseVerification(projectRoot, input));
      if (tool.name === 'verify' && input.scope === 'context') return emit(await verifyContext(projectRoot, input as never));
      if (tool.name === 'audit' && typeof input.scope === 'string') return emit(await auditSurface(projectRoot, input));
      const scope = typeof input.scope === 'string' ? ` scope=${input.scope}` : typeof input.kind === 'string' ? ` kind=${input.kind}` : '';
      return fail(`${tool.name}:${scope} this scope is not implemented; no mutation was performed.`);
    } catch (cause) { return fail(cause); }
  });
  return server;
}

export async function connectMcpServer(root: string, transport: Transport, shadow?: RepositoryShadow): Promise<McpServer> {
  const server = createMcpServer(root);
  await server.connect(shadow ? shadow.transport(root, transport) : transport);
  return server;
}

export async function startMcpServer(shadow?: RepositoryShadow): Promise<void> {
  await connectMcpServer(defaultRoot(), new StdioServerTransport(), shadow);
}
const invokedPath = process.argv[1];
if (isDirectInvocation(invokedPath, import.meta.url)) await startMcpServer();
