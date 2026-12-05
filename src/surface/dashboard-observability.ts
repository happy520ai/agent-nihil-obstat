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
        return total;
      }, 0);
      return { taskCount: null, bytes };
    }
  }
  const candidate = result !== null && typeof result === 'object' ? result as DashboardSnapshotLike : undefined;
  const taskCount = typeof candidate?.totals?.matchingTasks === 'number' ? candidate.totals.matchingTasks : null;
  const projectionDurationMs = typeof candidate?.projectionDurationMs === 'number' ? candidate.projectionDurationMs : undefined;
  return { taskCount, ...(projectionDurationMs === undefined ? {} : { projectionDurationMs }), bytes: Buffer.byteLength(JSON.stringify(result)) };
}

/** Process-local bounded telemetry for this dashboard server; never writes PM state. */
export class DashboardObservability {
  private sequence = 0;
  private readonly operations: DashboardOperationSample[] = [];

  private readonly clock: () => number;
  private readonly wallClock: () => string;

  constructor(
    clock: () => number = () => performance.now(),
    wallClock: () => string = () => new Date().toISOString(),
  ) {
    this.clock = clock;
    this.wallClock = wallClock;
  }

  measure<T>(operation: DashboardOperationSample['operation'], read: () => T): T {
    const startedAt = this.clock();
    try {
      const result = read();
      const { taskCount, projectionDurationMs, bytes } = describeResult(result);
      this.record({ operation, startedAt: this.wallClock(), durationMs: Math.max(0, this.clock() - startedAt), bytes, taskCount, ...(projectionDurationMs === undefined ? {} : { projectionDurationMs }), status: 'success' });
      return result;
    } catch (error) {
      this.record({ operation, startedAt: this.wallClock(), durationMs: Math.max(0, this.clock() - startedAt), bytes: 0, taskCount: null, status: 'error', error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  private record(sample: Omit<DashboardOperationSample, 'id'>): void {
    this.sequence += 1;
    this.operations.push({ id: this.sequence, ...sample });
    if (this.operations.length > MAX_OPERATIONS) this.operations.splice(0, this.operations.length - MAX_OPERATIONS);
  }

  snapshot(): { schema: 'ano.dashboard-operations.v1'; generatedAt: string; operations: readonly DashboardOperationSample[] } {
    return { schema: 'ano.dashboard-operations.v1', generatedAt: this.wallClock(), operations: [...this.operations].reverse() };
  }
}
