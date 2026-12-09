import { randomUUID } from 'node:crypto';
import type { DashboardOperationHealth, DashboardOperationRecord, DashboardOperationStore } from './dashboard-operation-store.ts';
import { classifyDashboardError } from './dashboard-operation-store.ts';

export interface DashboardOperationSample {
  id: number;
  operation: 'ui-resource' | 'dashboard-current' | 'dashboard-snapshot' | 'dashboard-operations';
  startedAt: string;
  durationMs: number;
  bytes: number;
  projectionDurationMs?: number;
  taskCount: number | null;
  status: 'success' | 'error';
  error?: string;
}

export interface DashboardHealth extends DashboardOperationHealth {
  activeSseClients: number | null;
  lastReadSuccessAt: string | null;
  lastReadErrorAt: string | null;
  lastReadErrorCategory: string | null;
}

export interface DashboardOperationsV2 {
  schema: 'ano.dashboard-operations.v2';
  generatedAt: string;
  health: DashboardHealth;
  operations: readonly DashboardOperationRecord[];
}

const MAX_OPERATIONS = 100;

interface DashboardSnapshotLike {
  totals?: { matchingTasks?: unknown };
  projectionDurationMs?: unknown;
}
function describeResult(result: unknown): { taskCount: number | null; projectionDurationMs?: number; bytes: number } {
  if (result !== null && typeof result === 'object' && 'contents' in result) {
    const contents = (result as { contents: unknown }).contents;
    if (Array.isArray(contents)) {
      const bytes = contents.reduce((total, item) => {
        if (item !== null && typeof item === 'object' && 'text' in item && typeof (item as { text?: unknown }).text === 'string') return total + Buffer.byteLength((item as { text: string }).text);
        if (item !== null && typeof item === 'object' && 'blob' in item && typeof (item as { blob?: unknown }).blob === 'string') return total + Math.floor(((item as { blob: string }).blob.length * 3) / 4);
        return 0;
      }, 0);
      return { taskCount: null, bytes };
    }
  }
  const candidate = result !== null && typeof result === 'object' ? result as DashboardSnapshotLike : undefined;
  const taskCount = typeof candidate?.totals?.matchingTasks === 'number' ? candidate.totals.matchingTasks : null;
  const projectionDurationMs = typeof candidate?.projectionDurationMs === 'number' ? candidate.projectionDurationMs : undefined;
  return { taskCount, ...(projectionDurationMs === undefined ? {} : { projectionDurationMs }), bytes: Buffer.byteLength(JSON.stringify(result)) };
}

/** Process-local v1 compatibility plus optional bounded v2 persistence. */
export class DashboardObservability {
  private sequence = 0;
  private readonly operations: DashboardOperationSample[] = [];
  private readonly runId: string = randomUUID();
  private lastReadSuccessAt: string | null = null;
  private lastReadErrorAt: string | null = null;
  private lastReadErrorCategory: string | null = null;
  private readonly clock: () => number;
  private readonly wallClock: () => string;
  private readonly store: DashboardOperationStore | undefined;

  constructor(clock: () => number = () => performance.now(), wallClock: () => string = () => new Date().toISOString(), store?: DashboardOperationStore) {
    this.clock = clock;
    this.wallClock = wallClock;
    this.store = store;
  }

  measure<T>(operation: DashboardOperationSample['operation'], read: () => T): T {
    const startedAt = this.clock();
    try {
      const result = read();
      const { taskCount, projectionDurationMs, bytes } = describeResult(result);
      const sample = { operation, startedAt: this.wallClock(), durationMs: Math.max(0, this.clock() - startedAt), bytes, taskCount, ...(projectionDurationMs === undefined ? {} : { projectionDurationMs }), status: 'success' as const };
      this.lastReadSuccessAt = sample.startedAt;
      this.record(sample);
      return result;
    } catch (error) {
      const { category } = classifyDashboardError(error instanceof Error ? error.message : String(error));
      const sample = { operation, startedAt: this.wallClock(), durationMs: Math.max(0, this.clock() - startedAt), bytes: 0, taskCount: null, status: 'error' as const, error: error instanceof Error ? error.message : String(error) };
      this.lastReadErrorAt = sample.startedAt;
      this.lastReadErrorCategory = category;
      this.record(sample);
      throw error;
    }
  }

  private record(sample: Omit<DashboardOperationSample, 'id'>): void {
    this.sequence += 1;
    const entry: DashboardOperationSample = { id: this.sequence, ...sample };
    this.operations.push(entry);
    if (this.operations.length > MAX_OPERATIONS) this.operations.splice(0, this.operations.length - MAX_OPERATIONS);
    this.store?.record(this.toRecord(entry));
  }

  private toRecord(sample: DashboardOperationSample): DashboardOperationRecord {
    const record: DashboardOperationRecord = {
      schema: 'ano.dashboard-operation.v2', id: sample.id, runId: this.runId, timestamp: sample.startedAt,
      operation: sample.operation, durationMs: Math.round(sample.durationMs), bytes: sample.bytes, taskCount: sample.taskCount,
      ...(sample.projectionDurationMs === undefined ? {} : { projectionDurationMs: Math.round(sample.projectionDurationMs) }), status: sample.status,
    };
    if (sample.status === 'error') {
      const { category, code } = classifyDashboardError(sample.error ?? 'unknown error');
      return { ...record, errorCategory: category, errorCode: code };
    }
    return record;
  }

  /** Legacy in-process view; kept byte-compatible for existing v1 consumers. */
  snapshot(): { schema: 'ano.dashboard-operations.v1'; generatedAt: string; operations: readonly DashboardOperationSample[] } {
    return { schema: 'ano.dashboard-operations.v1', generatedAt: this.wallClock(), operations: [...this.operations].reverse() };
  }

  /** Versioned payload with persisted records, storage health and optional HTTP surface state. */
  snapshotV2(limit = 100, surface: { activeSseClients?: number } = {}): DashboardOperationsV2 {
    const storage = this.store?.healthState() ?? {
      status: 'ok' as const, recordCount: 0, storageBytes: 0, writeFailures: 0, readFailures: 0, skippedBadLines: 0, truncatedLoads: 0,
      lastSuccessAt: null, lastErrorAt: null, lastErrorCategory: null,
    };
    return {
      schema: 'ano.dashboard-operations.v2', generatedAt: this.wallClock(),
      health: {
        ...storage,
        status: storage.status === 'degraded' || this.lastReadErrorAt !== null && (this.lastReadSuccessAt === null || this.lastReadErrorAt > this.lastReadSuccessAt) ? 'degraded' : 'ok',
        activeSseClients: surface.activeSseClients ?? null,
        lastReadSuccessAt: this.lastReadSuccessAt,
        lastReadErrorAt: this.lastReadErrorAt,
        lastReadErrorCategory: this.lastReadErrorCategory,
      },
      operations: this.store?.snapshot(limit) ?? [],
    };
  }
}
