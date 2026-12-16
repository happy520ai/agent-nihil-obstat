import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { extractSemanticSignals } from './tokenizer.ts';

export interface EmbeddingProvider {
  readonly name: string;
  readonly dimensions: number;
  embed(texts: readonly string[]): Promise<readonly Float32Array[]>;
}

export interface VectorSearchHit {
  readonly id: string;
  readonly score: number;
  readonly basis: 'vector_sidecar';
}

export interface VectorSidecarOptions {
  readonly enabled: boolean;
  readonly provider?: EmbeddingProvider;
  readonly databasePath?: string;
}

export interface VectorSearchResult {
  readonly hits: readonly VectorSearchHit[];
  readonly enabled: boolean;
  readonly degraded: boolean;
  readonly reason?: string;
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
  private readonly provider: EmbeddingProvider | undefined;
  private readonly databasePath: string;
  private db: DatabaseSync | null = null;
  private closed = false;

  private constructor(enabled: boolean, provider: EmbeddingProvider | undefined, databasePath: string) {
    this.enabled = enabled;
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
    const provider = options.provider ?? new HashProjectionEmbeddingProvider();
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
        vec_q BLOB NOT NULL
      );
    `);
    this.db = db;
    return db;
  }

  async upsert(items: ReadonlyArray<{ readonly id: string; readonly text: string }>): Promise<number> {
    if (!this.enabled || !this.provider || items.length === 0) return 0;
    const db = this.ensureDb();
    const embeddings = await this.provider.embed(items.map((item) => item.text));
    const stmt = db.prepare(`
      INSERT INTO sidecar_vectors (id, dims, scale, sign_hex, vec_q)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        dims = excluded.dims,
        scale = excluded.scale,
        sign_hex = excluded.sign_hex,
        vec_q = excluded.vec_q
    `);
    db.exec('BEGIN IMMEDIATE');
    try {
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i]!;
        const vec = embeddings[i]!;
        const { q, scale, signHex } = quantizeInt8(vec);
        stmt.run(item.id, vec.length, scale, signHex, q);
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
    return items.length;
  }

  async search(query: string, topK = 5): Promise<VectorSearchResult> {
    if (!this.enabled || !this.provider) {
      return { hits: [], enabled: false, degraded: false };
    }
    if (!query.trim() || topK <= 0) {
      return { hits: [], enabled: true, degraded: false };
    }
    try {
      const db = this.ensureDb();
      const [qVec] = await this.provider.embed([query]);
      if (!qVec) return { hits: [], enabled: true, degraded: true, reason: 'empty-embedding' };
      const rows = db.prepare('SELECT id, dims, scale, vec_q FROM sidecar_vectors').all() as Array<{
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
      return { hits: scored.slice(0, topK), enabled: true, degraded: false };
    } catch (error) {
      return {
        hits: [],
        enabled: true,
        degraded: true,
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
