import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { extractSemanticSignals } from './tokenizer.ts';

export type EmbeddingProviderKind = 'hash-projection' | 'ollama';

export interface EmbeddingProvider {
  readonly name: string;
  readonly dimensions: number;
  readonly kind?: EmbeddingProviderKind;
  embed(texts: readonly string[]): Promise<readonly Float32Array[]>;
}

export interface VectorSearchHit {
  readonly id: string;
  readonly score: number;
  readonly basis: 'vector_sidecar';
}

export interface OllamaEmbeddingProviderOptions {
  readonly baseUrl?: string;
  readonly model?: string;
  readonly dimensions?: number;
  readonly timeoutMs?: number;
  readonly batchSize?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface VectorSidecarOptions {
  readonly enabled: boolean;
  readonly provider?: EmbeddingProvider;
  readonly ollama?: OllamaEmbeddingProviderOptions;
  readonly embeddingTimeoutMs?: number;
  readonly autoDegrade?: boolean;
  readonly databasePath?: string;
}

export interface VectorSearchResult {
  readonly hits: readonly VectorSearchHit[];
  readonly enabled: boolean;
  readonly degraded: boolean;
  readonly provider?: string;
  readonly reason?: string;
}

export interface VectorSidecarSyncItem {
  readonly id: string;
  readonly text: string;
  readonly contentDigest: string;
  readonly active: boolean;
}

export interface VectorSidecarSyncReport {
  readonly indexed: number;
  readonly removed: number;
  readonly active: number;
  readonly failed: boolean;
  readonly degraded: boolean;
  readonly provider?: string;
  readonly reason?: string;
}

export interface VectorRecallSidecar {
  readonly enabled: boolean;
  syncActive(items: readonly VectorSidecarSyncItem[]): Promise<VectorSidecarSyncReport>;
  search(query: string, topK?: number): Promise<VectorSearchResult>;
  close(): void;
}

export interface VectorRecallConfig {
  readonly enabled: boolean;
  readonly provider?: EmbeddingProvider;
  readonly ollama?: OllamaEmbeddingProviderOptions;
  readonly embeddingTimeoutMs?: number;
  readonly autoDegrade?: boolean;
}

export type EmbeddingFailureKind = 'timeout' | 'http' | 'empty' | 'bad_response' | 'provider_error';

export class EmbeddingRequestError extends Error {
  readonly kind: EmbeddingFailureKind;
  readonly provider: string;
  readonly attempted: readonly string[];

  constructor(kind: EmbeddingFailureKind, provider: string, attempted: readonly string[], message: string) {
    super(message);
    this.name = 'EmbeddingRequestError';
    this.kind = kind;
    this.provider = provider;
    this.attempted = attempted;
  }
}

function fnv1a32(text: string, seed = 2_166_136_261): number {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16_777_619) >>> 0;
  }
  return hash;
}

/**
 * Zero-dependency deterministic feature-hashed embedding provider over
 * `extractSemanticSignals`, usable when no external neural embedding runtime is
 * configured. Never loads ML weights into the main process.
 */
export class HashProjectionEmbeddingProvider implements EmbeddingProvider {
  readonly name = 'hash-projection-bilingual-v1';
  readonly kind: EmbeddingProviderKind = 'hash-projection';
  readonly dimensions: number;

  constructor(dimensions = 128) {
    if (!Number.isSafeInteger(dimensions) || dimensions < 32 || dimensions > 2048) {
      throw new RangeError('dimensions must be an integer in [32, 2048]');
    }
    this.dimensions = dimensions;
  }

  async embed(texts: readonly string[]): Promise<readonly Float32Array[]> {
    return texts.map((text) => {
      const vec = new Float32Array(this.dimensions);
      const signals = extractSemanticSignals(text);
      for (const sig of signals) {
        const weight = sig.startsWith('concept:') ? 2.5 : 1.0;
        const h1 = fnv1a32(sig, 2_166_136_261);
        const h2 = fnv1a32(sig, 3_735_928_559);
        const idx1 = h1 % this.dimensions;
        const idx2 = h2 % this.dimensions;
        const sign1 = (h1 & 1) === 0 ? 1 : -1;
        const sign2 = (h2 & 1) === 0 ? 1 : -1;
        vec[idx1] = (vec[idx1] ?? 0) + sign1 * weight;
        vec[idx2] = (vec[idx2] ?? 0) + sign2 * weight * 0.7;
      }
      let normSq = 0;
      for (let i = 0; i < vec.length; i += 1) normSq += vec[i]! * vec[i]!;
      const norm = Math.sqrt(normSq);
      if (norm > 0) {
        for (let i = 0; i < vec.length; i += 1) vec[i] = vec[i]! / norm;
      }
      return vec;
    });
  }
}

/**
 * Optional Ollama-backed neural embedding provider (default model bge-m3).
 *
 * Security posture:
 * - Requests are confined to loopback/localhost origins only; any other base URL
 *   is rejected before any network I/O, so the provider can never be pointed at
 *   an external host.
 * - All HTTP traffic is injected via `fetchImpl` (default global fetch) so
 *   tests never touch the real Ollama daemon or the network.
 * - Every request carries an explicit timeout (`AbortSignal.timeout`); a hung
 *   daemon cannot block the caller.
 * - Uses Ollama's native batched `/api/embed` (one request for N texts).
 */
export class OllamaEmbeddingProvider implements EmbeddingProvider {
  readonly kind: EmbeddingProviderKind = 'ollama';
  readonly name: string;
  readonly dimensions: number;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly batchSize: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OllamaEmbeddingProviderOptions = {}) {
    const baseUrl = (options.baseUrl ?? 'http://127.0.0.1:11434').replace(/\/+$/, '');
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      throw new RangeError(`Ollama baseUrl must be an absolute URL: ${baseUrl}`);
    }
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost' && url.hostname !== '::1') {
      throw new RangeError('OllamaEmbeddingProvider only allows loopback endpoints for security');
    }
    this.baseUrl = url.origin;
    const model = options.model ?? 'bge-m3';
    const dimensions = options.dimensions ?? 1024;
    if (!Number.isSafeInteger(dimensions) || dimensions < 1) {
      throw new RangeError('OllamaEmbeddingProvider dimensions must be a positive integer');
    }
    this.name = `ollama:${model}:${dimensions}`;
    this.model = model;
    this.dimensions = dimensions;
    const timeoutMs = options.timeoutMs ?? 3000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new RangeError('OllamaEmbeddingProvider timeoutMs must be a positive integer');
    }
    this.timeoutMs = timeoutMs;
    const batchSize = options.batchSize ?? 32;
    if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
      throw new RangeError('OllamaEmbeddingProvider batchSize must be a positive integer');
    }
    this.batchSize = batchSize;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async embed(texts: readonly string[]): Promise<readonly Float32Array[]> {
    if (texts.length === 0) return [];
    const out: Float32Array[] = [];
    for (let start = 0; start < texts.length; start += this.batchSize) {
      const batch = texts.slice(start, start + this.batchSize);
      const body = JSON.stringify({ model: this.model, input: batch, truncate: true });
      const res = await this.fetchImpl(`${this.baseUrl}/api/embed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) {
        throw new EmbeddingRequestError('http', this.name, [this.name], `Ollama HTTP ${res.status}`);
      }
      const payload = (await res.json()) as { embeddings?: unknown };
      if (!payload || !Array.isArray(payload.embeddings) || payload.embeddings.length !== batch.length) {
        throw new EmbeddingRequestError('bad_response', this.name, [this.name], 'Ollama response missing embeddings array');
      }
      for (const raw of payload.embeddings) {
        if (!Array.isArray(raw) || raw.length !== this.dimensions) {
          throw new EmbeddingRequestError('bad_response', this.name, [this.name], 'Ollama embedding dimension mismatch');
        }
        const vec = new Float32Array(this.dimensions);
        for (let i = 0; i < this.dimensions; i += 1) {
          const v = Number(raw[i]);
          if (!Number.isFinite(v)) {
            throw new EmbeddingRequestError('bad_response', this.name, [this.name], 'Ollama embedding contains non-finite value');
          }
          vec[i] = v;
        }
        out.push(vec);
      }
    }
    if (out.length !== texts.length) {
      throw new EmbeddingRequestError('bad_response', this.name, [this.name], 'Ollama returned incomplete embeddings');
    }
    return out;
  }
}

/**
 * Auto-degrading embedding provider: the primary (neural, e.g. Ollama) is
 * attempted first; on ANY failure (timeout, HTTP error, malformed response,
 * provider crash) it transparently falls back to the deterministic
 * HashProjectionEmbeddingProvider so the sidecar degrades to offline
 * keyword-hash recall with zero errors surfaced to callers. The fallback is
 * explicitly NOT a neural semantic vector; see HashProjectionEmbeddingProvider.
 */
export class AutoDegradeEmbeddingProvider implements EmbeddingProvider {
  readonly name: string;
  readonly kind: EmbeddingProviderKind;
  readonly dimensions: number;
  readonly primary: EmbeddingProvider;
  readonly fallback: EmbeddingProvider;
  lastFailure: EmbeddingRequestError | null = null;

  constructor(primary: EmbeddingProvider, fallback: EmbeddingProvider = new HashProjectionEmbeddingProvider()) {
    this.primary = primary;
    this.fallback = fallback;
    this.name = primary.name;
    this.kind = primary.kind ?? 'hash-projection';
    this.dimensions = primary.dimensions;
  }

  async embed(texts: readonly string[]): Promise<readonly Float32Array[]> {
    try {
      const vecs = await this.primary.embed(texts);
      if (vecs.length !== texts.length) {
        throw new EmbeddingRequestError('empty', this.primary.name, [this.primary.name], 'provider returned fewer vectors than texts');
      }
      this.lastFailure = null;
      return vecs;
    } catch (error) {
      const err = error instanceof EmbeddingRequestError
        ? error
        : new EmbeddingRequestError('provider_error', this.primary.name, [this.primary.name], error instanceof Error ? error.message : String(error));
      this.lastFailure = err;
      return this.fallback.embed(texts);
    }
  }
}

/**
 * Chooses the active embedding provider for a sidecar: an explicitly injected
 * provider always wins; otherwise an optional Ollama provider is built from
 * `options.ollama`, wrapped in the auto-degrade adapter whose offline
 * fallback is the hash projection. Auto-degrade is opt-in via
 * `options.autoDegrade` (default true when an Ollama provider is configured).
 */
export function createEmbeddingProvider(options: VectorSidecarOptions): EmbeddingProvider | undefined {
  if (options.provider) return options.provider;
  if (options.ollama === undefined) return undefined;
  const timeoutMs = options.embeddingTimeoutMs ?? options.ollama.timeoutMs ?? 3000;
  const ollama = new OllamaEmbeddingProvider({ ...options.ollama, timeoutMs });
  if (options.autoDegrade === false) return ollama;
  return new AutoDegradeEmbeddingProvider(ollama);
}

export function quantizeInt8(vector: Float32Array): { readonly q: Buffer; readonly scale: number; readonly signHex: string } {
  let maxAbs = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const abs = Math.abs(vector[i]!);
    if (abs > maxAbs) maxAbs = abs;
  }
  const scale = maxAbs === 0 ? 1 : maxAbs / 127;
  const q = Buffer.allocUnsafe(vector.length);
  const signBytes = Buffer.alloc(Math.ceil(vector.length / 8));
  for (let i = 0; i < vector.length; i += 1) {
    const val = Math.max(-127, Math.min(127, Math.round(vector[i]! / scale)));
    q.writeInt8(val, i);
    if (vector[i]! >= 0) {
      const byteIdx = i >> 3;
      signBytes[byteIdx] = (signBytes[byteIdx] ?? 0) | (1 << (i & 7));
    }
  }
  return { q, scale, signHex: signBytes.toString('hex') };
}

function cosineInt8(query: Float32Array, qBuf: Buffer, scale: number): number {
  const len = Math.min(query.length, qBuf.length);
  let dot = 0;
  let qNormSq = 0;
  let cNormSq = 0;
  for (let i = 0; i < len; i += 1) {
    const qv = query[i]!;
    const cv = qBuf.readInt8(i) * scale;
    dot += qv * cv;
    qNormSq += qv * qv;
    cNormSq += cv * cv;
  }
  const denom = Math.sqrt(qNormSq) * Math.sqrt(cNormSq);
  return denom === 0 ? 0 : Math.max(0, Math.min(1, (dot / denom + 1) / 2));
}

/**
 * Lightweight optional vector sidecar index.
 *
 * When `enabled: false`, zero SQLite handles, buffers, or providers are opened
 * so main-process RSS overhead is strictly zero.
 */
export class VectorSidecarIndex {
  readonly enabled: boolean;
  readonly providerAvailable: boolean;
  private readonly provider: EmbeddingProvider | undefined;
  private readonly databasePath: string;
  private db: DatabaseSync | null = null;
  private closed = false;

  private constructor(enabled: boolean, provider: EmbeddingProvider | undefined, databasePath: string) {
    this.enabled = enabled;
    this.providerAvailable = provider !== undefined;
    this.provider = provider;
    this.databasePath = databasePath;
  }

  static databasePath(root: string): string {
    return join(resolve(root), '.ano', 'cache', 'vector-sidecar.db');
  }

  static create(root: string, options: VectorSidecarOptions): VectorSidecarIndex {
    const dbPath = options.databasePath ?? VectorSidecarIndex.databasePath(root);
    if (!options.enabled) {
      return new VectorSidecarIndex(false, undefined, dbPath);
    }
    const provider = options.provider ?? createEmbeddingProvider(options);
    return new VectorSidecarIndex(true, provider, dbPath);
  }

  private ensureDb(): DatabaseSync {
    if (this.closed) throw new Error('VectorSidecarIndex is closed');
    if (this.db !== null) return this.db;
    if (this.databasePath !== ':memory:') mkdirSync(join(this.databasePath, '..'), { recursive: true });
    const db = new DatabaseSync(this.databasePath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS sidecar_vectors (
        id TEXT PRIMARY KEY,
        dims INTEGER NOT NULL,
        scale REAL NOT NULL,
        sign_hex TEXT NOT NULL,
        vec_q BLOB NOT NULL,
        content_digest TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
      );
    `);
    const columns = db.prepare("SELECT name FROM pragma_table_info('sidecar_vectors')").all() as Array<{ name: string }>;
    const names = new Set(columns.map((column) => column.name));
    if (!names.has('content_digest')) db.exec("ALTER TABLE sidecar_vectors ADD COLUMN content_digest TEXT NOT NULL DEFAULT '';");
    if (!names.has('active')) db.exec('ALTER TABLE sidecar_vectors ADD COLUMN active INTEGER NOT NULL DEFAULT 1;');
    db.exec(`
      CREATE INDEX IF NOT EXISTS sidecar_vectors_active ON sidecar_vectors(active);
      CREATE INDEX IF NOT EXISTS sidecar_vectors_active_digest ON sidecar_vectors(active, content_digest);
    `);
    this.db = db;
    return db;
  }

  async upsert(items: ReadonlyArray<{ readonly id: string; readonly text: string }>): Promise<number> {
    if (!this.enabled || !this.provider || items.length === 0) return 0;
    const normalized = items.map((item) => ({
      ...item,
      contentDigest: createHash('sha256').update(item.text).digest('hex'),
      active: true,
    }));
    return (await this.syncActive(normalized)).indexed;
  }

  /** Reconcile all vector rows to the supplied active fact snapshot. */
  async syncActive(items: readonly VectorSidecarSyncItem[]): Promise<VectorSidecarSyncReport> {
    if (!this.enabled) return { indexed: 0, removed: 0, active: 0, failed: false, degraded: false };
    const active = items.filter((item) => item.active);
    if (this.provider === undefined) {
      return { indexed: 0, removed: 0, active: active.length, failed: true, degraded: true, reason: 'no embedding provider configured' };
    }
    const db = this.ensureDb();
    try {
      const currentRows = db.prepare('SELECT id, content_digest, active FROM sidecar_vectors').all() as Array<{ id: string; content_digest: string; active: number }>;
      const current = new Map(currentRows.map((row) => [row.id, row]));
      const changed = active.filter((item) => current.get(item.id)?.content_digest !== item.contentDigest || Number(current.get(item.id)?.active ?? 0) !== 1);
      const embeddings = changed.length === 0 ? [] : await this.provider!.embed(changed.map((item) => item.text));
      const statement = db.prepare(`
        INSERT INTO sidecar_vectors (id, dims, scale, sign_hex, vec_q, content_digest, active)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          dims = excluded.dims,
          scale = excluded.scale,
          sign_hex = excluded.sign_hex,
          vec_q = excluded.vec_q,
          content_digest = excluded.content_digest,
          active = excluded.active
      `);
      const deactivate = db.prepare('UPDATE sidecar_vectors SET active = 0 WHERE id = ?');
      const seen = new Set(active.map((item) => item.id));
      let removed = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (let i = 0; i < changed.length; i += 1) {
          const item = changed[i]!;
          const vector = embeddings[i];
          if (vector === undefined || vector.length !== this.provider!.dimensions) {
            throw new EmbeddingRequestError('bad_response', this.provider!.name, [this.provider!.name], 'embedding count or dimensions do not match active items');
          }
          const { q, scale, signHex } = quantizeInt8(vector);
          statement.run(item.id, vector.length, scale, signHex, q, item.contentDigest, 1);
        }
        for (const row of currentRows) {
          if (Number(row.active) === 1 && !seen.has(row.id)) {
            removed += Number(deactivate.run(row.id).changes ?? 0);
          }
        }
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw error;
      }
      const degraded = this.provider instanceof AutoDegradeEmbeddingProvider && this.provider.lastFailure !== null;
      return {
        indexed: changed.length,
        removed,
        active: active.length,
        failed: false,
        degraded,
        provider: this.provider!.name,
        ...(degraded ? { reason: `degraded-to-hash-projection: ${this.provider!.lastFailure!.kind}` } : {}),
      };
    } catch (error) {
      const degraded = this.provider instanceof AutoDegradeEmbeddingProvider && this.provider.lastFailure !== null;
      return {
        indexed: 0,
        removed: 0,
        active: active.length,
        failed: true,
        degraded: true,
        ...(this.provider === undefined ? {} : { provider: this.provider.name }),
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async search(query: string, topK = 5): Promise<VectorSearchResult> {
    if (!this.enabled) {
      return { hits: [], enabled: false, degraded: false };
    }
    if (!this.provider) {
      return { hits: [], enabled: true, degraded: true, reason: 'no embedding provider configured' };
    }
    if (!query.trim() || topK <= 0) {
      return { hits: [], enabled: true, degraded: false };
    }
    try {
      const db = this.ensureDb();
      const [qVec] = await this.provider.embed([query]);
      if (!qVec) return { hits: [], enabled: true, degraded: true, reason: 'empty-embedding' };
      const rows = db.prepare('SELECT id, dims, scale, vec_q FROM sidecar_vectors WHERE active = 1').all() as Array<{
        id: string;
        dims: number;
        scale: number;
        vec_q: Uint8Array;
      }>;
      const scored: VectorSearchHit[] = [];
      for (const row of rows) {
        if (row.dims !== qVec.length) continue;
        const score = cosineInt8(qVec, Buffer.from(row.vec_q), row.scale);
        scored.push({ id: row.id, score: Number(score.toFixed(6)), basis: 'vector_sidecar' });
      }
      scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
      const degraded = this.provider instanceof AutoDegradeEmbeddingProvider && this.provider.lastFailure !== null;
      return {
        hits: scored.slice(0, topK),
        enabled: true,
        degraded,
        provider: this.provider.name,
        ...(degraded ? { reason: `degraded-to-hash-projection: ${this.provider.lastFailure!.kind}` } : {}),
      };
    } catch (error) {
      return {
        hits: [],
        enabled: true,
        degraded: true,
        provider: this.provider.name,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  close(): void {
    if (this.closed) return;
    this.db?.close();
    this.db = null;
    this.closed = true;
  }
}
