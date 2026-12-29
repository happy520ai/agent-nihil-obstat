import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage, RequestId } from '@modelcontextprotocol/sdk/types.js';
import { canonicalJson, sha256Hex } from '../core/canonical.ts';
import { toolCatalog } from '../surface/tool-catalog.ts';
import { ShadowStore, type ShadowEntry } from './shadow-store.ts';
import { evaluateQualityShadow, type QualityShadowEvaluation } from './quality-shadow.ts';

export type RepositoryShadowResult = {
  status: 'observed';
  corpus: Omit<QualityShadowEvaluation, 'layers'>;
  layers: (Omit<QualityShadowEvaluation['layers'][number], 'prefixes'> & {
    samples: number;
    forward: { scored: number; failures: number; brier: number | null };
  })[];
  head: string;
} | { status: 'stopped' | 'unavailable' | 'withdrawn'; layers: [] };

const hash = (value: unknown) => sha256Hex(canonicalJson(value));
const WINDOW = 7 * 86_400_000;
const MAX_PENDING = 128;
const VERSION = 'brief-shadow/1';
type Mode = Exclude<ShadowEntry['metric'], 'test' | 'coverage'>;
type RequestMeta = { metric: Mode; received_ms: number };
type Signal = RequestMeta & { refused: boolean };

export interface ShadowHostOptions {
  readonly root: string;
  readonly directory: string;
  readonly tenantDigest: string;
  readonly key: Uint8Array;
  /** Last trusted head kept by the host outside this store, if available. */
  readonly expectedHead?: string;
  readonly now?: () => number;
}

function isInside(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
}

function matchesRoot(path: string, root: string): boolean {
  const candidate = resolve(path);
  if (candidate === root) return true;
  // Keep case-sensitive Windows directories distinct. Never probe unrelated roots.
  if (process.platform !== 'win32' || candidate.toLowerCase() !== root.toLowerCase()) return false;
  return realpathSync.native(candidate) === realpathSync.native(root);
}

function modeOf(input: unknown, root: string): Mode | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const data = input as Record<string, unknown>;
  if (data.root !== undefined && (typeof data.root !== 'string' || !data.root || !matchesRoot(data.root, root))) return undefined;
  if (data.source_read === true && data.include_memory_context === true) {
    return Object.keys(data).every(key => ['root', 'source_read', 'include_memory_context'].includes(key)) ? 'mixed' : 'other';
  }
  if (data.source_pm_tasks === true) return 'pm';
  if (typeof data.source_file === 'string') return 'file';
  if (data.include_memory_context === true) return 'memory';
  return 'other';
}

// A negative rule, not an intent predictor. Recheck the public schema against
// constant mode flags; neither the user's argument values nor error text enter it.
function confirmsConflict() {
  const schema = toolCatalog[0].input;
  return !schema.safeParse({ source_read: true, include_memory_context: true }).success
    && schema.safeParse({ source_read: true }).success && schema.safeParse({ include_memory_context: true }).success;
}

/** Explicit trusted bootstrap only. The MCP client cannot supply a store, scope, key or policy. */
export class RepositoryShadow {
  readonly root: string;
  readonly scope: string;
  readonly #store: ShadowStore;
  readonly #now: () => number;
  #pending = 0;
  #written = 0;
  #dropped = 0;
  #tail = Promise.resolve();
  #refresh: Promise<RepositoryShadowResult> | undefined;
  #stopping: Promise<string> | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;

  private constructor(root: string, scope: string, store: ShadowStore, now: () => number) {
    this.root = root;
    this.scope = scope;
    this.#store = store;
    this.#now = now;
  }

  static async attach(options: ShadowHostOptions, mode: 'create' | 'open') {
    if (mode !== 'create' && mode !== 'open') throw new TypeError('Invalid shadow attach mode');
    const root = realpathSync(options.root);
    const directory = realpathSync(options.directory);
    if (isInside(root, directory) || isInside(directory, root) || !/^[0-9a-f]{64}$/u.test(options.tenantDigest)) {
      throw new Error('Shadow needs an isolated private directory and tenant binding');
    }
    const scope = hash(['ano.repository-shadow/1', root, options.tenantDigest]);
    const now = options.now ?? Date.now;
    const config = { directory: options.directory, key: options.key, scope, now };
    if (mode === 'create' && options.expectedHead !== undefined) throw new Error('Cannot recreate a pinned shadow store');
    const store = mode === 'create' ? await ShadowStore.create(config) : await ShadowStore.open(config);
    if (options.expectedHead !== undefined && (await store.snapshot()).head !== options.expectedHead) {
      throw new Error('Shadow head differs from external pin');
    }
    return new RepositoryShadow(root, scope, store, now);
  }

  async flush() {
    await this.#tail;
    return { written: this.#written, dropped: this.#dropped, pending: this.#pending };
  }

  async snapshot() { return this.#store.snapshot(); }

  /** Pre-request, read-only hint for the trusted host. Never guess which source the caller wanted. */
  async previewBrief() {
    const fallback = { recommendation: 'champion' as const, evidence_digest: null };
    if (this.#stopping) return fallback;
    try {
      const { stopped, entries } = await this.snapshot();
      if (stopped || !confirmsConflict()) return fallback;
      const now = this.#now();
      const last = entries.findLast(row => row.kind === 'brief' && row.metric === 'mixed' && row.outcome === 'failure');
      if (!last || last.at_ms > now || now - last.at_ms >= WINDOW) return fallback;
      return { recommendation: 'preflight' as const, evidence_digest: last.evidence_digest };
    } catch { return fallback; }
  }

  stop(): Promise<string> {
    this.pause();
    this.#stopping ??= this.#drainAndStop();
    return this.#stopping;
  }

  async #drainAndStop() {
    await Promise.all([this.#tail, this.#refresh]);
    const state = await this.snapshot();
    if (state.stopped) return state.head;
    try { return await this.#store.stop(state.head); }
    catch (error) {
      // A separate process may have committed a final event under the same lock.
      const latest = await this.snapshot();
      if (latest.stopped) return latest.head;
      if (latest.head === state.head) throw error;
      return this.#store.stop(latest.head);
    }
  }

  /** Start explicitly in a trusted host, never from an MCP call or workspace config. */
  watch(report: (state: RepositoryShadowResult) => void, intervalMs = 300_000) {
    if (this.#timer || !Number.isSafeInteger(intervalMs) || intervalMs < 60_000 || intervalMs > 86_400_000) {
      throw new Error('Shadow watch already active or interval invalid');
    }
    const tick = () => {
      const timer = this.#timer;
      void this.refresh().then(result => {
        if (this.#timer !== timer) return;
        if (result.status === 'stopped' || result.status === 'withdrawn') this.pause();
        report(result);
      }).catch(() => { this.#dropped++; });
    };
    this.#timer = setInterval(tick, intervalMs);
    this.#timer.unref();
    tick();
  }

  pause() {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  refresh(): Promise<RepositoryShadowResult> {
    if (this.#stopping) return this.#stopping.then(() => ({ status: 'stopped' as const, layers: [] as [] }));
    this.#refresh ??= this.#evaluate().catch((): RepositoryShadowResult => ({ status: 'unavailable', layers: [] }))
      .finally(() => { this.#refresh = undefined; });
    return this.#refresh;
  }

  async #evaluate(): Promise<RepositoryShadowResult> {
    const initial = await this.snapshot();
    if (initial.stopped || this.#stopping) return { status: 'stopped', layers: [] };
    const time = this.#now();
    const { layers, ...corpus } = await evaluateQualityShadow(this.root, time);
    const state = await this.snapshot();
    if (state.stopped || this.#stopping) return { status: 'stopped', layers: [] };
    if (state.head !== initial.head || this.#now() < time) return { status: 'unavailable', layers: [] };
    // Never silently refit to deleted/replaced history. A new reviewed scope is
    // required after withdrawal; identity is per independent evidence prefix.
    const history = state.entries.filter(entry => entry.kind === 'quality');
    const prefixes = new Map(layers.map(row => [row.decision.kind, new Set(row.prefixes.map(input => input.digest))]));
    if (history.some(row => !prefixes.get(row.metric as 'test' | 'coverage')?.has(row.evidence_digest))) {
      await this.#store.stop(state.head);
      return { status: 'withdrawn', layers: [] };
    }
    if (!layers.length) return { status: 'unavailable', layers: [] };
    let head = state.head;
    const output = [];
    for (const { prefixes: inputs, ...layer } of layers) {
      const { decision, decision_digest, evidence_digest } = layer;
      const metric = decision.kind;
      const prior = history.filter(row => row.metric === metric);
      const previous = prior.at(-1);
      const prefixPositions = new Map(inputs.map((row, index) => [row.digest, index]));
      let scored = 0;
      let failures = 0;
      let loss = 0;
      let next = 0;
      for (const [index, proof] of inputs.entries()) {
        // Both histories are chronological. Score at most the last prediction
        // made before this outcome and on an earlier prefix, never a backfill.
        while (next < prior.length && prior[next]!.at_ms < proof.at
          && (prefixPositions.get(prior[next]!.evidence_digest) ?? Infinity) < index) next++;
        const forecast = prior[next - 1];
        if (!forecast || forecast.score === null || proof.at - forecast.at_ms > WINDOW) continue;
        scored++;
        failures += Number(proof.failed);
        loss += (forecast.score - Number(proof.failed)) ** 2;
      }
      if (previous?.decision_digest !== decision_digest || previous.evidence_digest !== evidence_digest) {
        const id = hash([this.scope, metric, evidence_digest, decision_digest, head]);
        const usable = decision.candidate_risk !== null;
        head = await this.#store.record({ kind: 'quality', metric, id, at_ms: this.#now(), evidence_digest,
          decision_digest, outcome: 'unknown', recommendation: decision.selected, score: usable ? decision.shadow_risk : null }, head);
      }
      output.push({ ...layer, samples: inputs.length, forward: { scored, failures, brier: scored ? loss / scored : null } });
    }
    const current = await this.snapshot();
    if (current.head !== head || current.stopped) return { status: 'unavailable', layers: [] };
    return { status: 'observed', layers: output, head, corpus };
  }

  async #capture({ metric, refused, received_ms }: Signal) {
    const { stopped, head, entries } = await this.snapshot();
    if (stopped) { this.#dropped++; return; }
    const at_ms = this.#now();
    if (at_ms < received_ms || at_ms - received_ms > 60_000) throw new Error('Shadow evidence outside receipt window');
    const mixed = metric === 'mixed' && confirmsConflict();
    const conflict = mixed && refused;
    const previous = mixed ? entries.findLast(row => row.kind === 'brief' && row.metric === 'mixed'
      && row.outcome === 'failure' && row.at_ms < received_ms && row.at_ms > at_ms - WINDOW) : undefined;
    const id = hash([this.scope, randomUUID()]);
    const evidence_digest = hash({ id, metric, refused, conflict, version: VERSION });
    // Repeated errors refresh one expiring counterexample, never a success count.
    const recommendation = previous ? 'preflight' : 'champion';
    const decision_digest = hash({ version: VERSION, evidence_digest, prior: previous?.evidence_digest ?? null, recommendation });
    await this.#store.record({ kind: 'brief', id, at_ms, evidence_digest, decision_digest, metric,
      outcome: conflict ? 'failure' : 'unknown', recommendation, score: null }, head);
    this.#written++;
  }

  #enqueue(signal: Signal) {
    if (this.#stopping || this.#pending >= MAX_PENDING) { this.#dropped++; return; }
    this.#pending++;
    this.#tail = this.#tail.then(() => this.#capture(signal)).catch(() => { this.#dropped++; })
      .finally(() => { this.#pending--; });
  }

  /** Observe below SDK validation, so even a rejected tools/call is visible. Never dispatch a second call. */
  transport(root: string, inner: Transport): Transport {
    if (realpathSync(root) !== this.root) throw new Error('Shadow server root mismatch');
    const pending = new Map<RequestId, RequestMeta>();
    const receive = (message: JSONRPCMessage) => {
      if (!('method' in message) || !('id' in message)) return;
      if (pending.delete(message.id)) { this.#dropped++; return; }
      if (message.method !== 'tools/call' || message.params?.name !== 'brief') return;
      const metric = modeOf(message.params.arguments ?? {}, this.root);
      if (!metric) return;
      if (pending.size >= MAX_PENDING || (typeof message.id === 'string' && message.id.length > 128)) { this.#dropped++; return; }
      pending.set(message.id, { metric, received_ms: this.#now() });
    };
    const wrapper: Transport = {
      get sessionId() { return inner.sessionId; },
      setProtocolVersion: version => inner.setProtocolVersion?.(version),
      start: async () => {
        inner.onmessage = (message, extra) => {
          try { receive(message); } catch { this.#dropped++; }
          wrapper.onmessage?.(message, extra);
        };
        inner.onerror = error => wrapper.onerror?.(error);
        inner.onclose = () => { pending.clear(); wrapper.onclose?.(); };
        await inner.start();
      },
      send: async (message, options) => {
        const id = 'result' in message || 'error' in message ? message.id : undefined;
        const meta = id == null ? undefined : pending.get(id);
        if (id != null) pending.delete(id);
        await inner.send(message, options);
        if (meta) this.#enqueue({ ...meta, refused: 'result' in message && message.result.isError === true });
      },
      close: async () => { pending.clear(); await inner.close(); await this.flush(); },
    };
    return wrapper;
  }
}
