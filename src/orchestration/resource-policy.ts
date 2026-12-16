/**
 * T-219 / M29: bounded resource policy for a host execution adapter.
 *
 * The policy is deliberately independent of any host API. It only accounts for
 * dispatch attempts, reserved tokens, wall-clock time, active executions and a
 * bounded wait queue, so a caller can fail closed before touching a host. It
 * does not create sessions, approve permissions or know about task DAG edges.
 */

export const RESOURCE_POLICY_SCHEMA = 'ano.resource-policy/1' as const;

export interface ResourceLimits {
  /** Maximum simultaneously active reservations. At least 1. */
  readonly maxConcurrency: number;
  /** Maximum dispatch attempts over the policy lifetime. */
  readonly maxDispatches: number;
  /** Maximum tokens reserved by active executions. */
  readonly maxTokens: number;
  /** Maximum wall-clock duration from policy creation. */
  readonly maxDurationMs: number;
  /** Maximum tasks waiting for a concurrency slot. */
  readonly queueLimit: number;
}

export const DEFAULT_RESOURCE_LIMITS: ResourceLimits = Object.freeze({
  maxConcurrency: 4,
  maxDispatches: 100,
  maxTokens: 1_000_000,
  maxDurationMs: 60 * 60_000,
  queueLimit: 32,
});

export type ResourceRejectionCode =
  | 'DISPATCH_BUDGET_EXHAUSTED'
  | 'TOKEN_BUDGET_EXHAUSTED'
  | 'TIME_BUDGET_EXHAUSTED'
  | 'QUEUE_FULL';

export type ResourceAcquireResult =
  | {
      readonly status: 'acquired';
      readonly reservationId: string;
      readonly taskId: string;
      readonly tokens: number;
    }
  | {
      readonly status: 'queued';
      readonly taskId: string;
      readonly position: number;
    }
  | {
      readonly status: 'rejected';
      readonly code: ResourceRejectionCode;
      readonly detail: string;
    };

export interface ResourceState {
  readonly schema: typeof RESOURCE_POLICY_SCHEMA;
  readonly limits: ResourceLimits;
  readonly active: number;
  readonly queued: readonly string[];
  readonly dispatches: number;
  readonly tokensReserved: number;
  readonly tokensUsed: number;
  readonly elapsedMs: number;
}

interface Reservation {
  readonly reservationId: string;
  readonly taskId: string;
  readonly tokens: number;
  released: boolean;
}

function finiteNonNegative(value: number, field: string): number {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${field} must be a finite non-negative number`);
  return value;
}

function nonNegativeInteger(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${field} must be a non-negative integer`);
  return value;
}

export class ResourcePolicy {
  private readonly limits: ResourceLimits;
  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly reservations = new Map<string, Reservation>();
  private readonly waitQueue: string[] = [];
  private dispatches = 0;
  private tokensReserved = 0;
  private tokensUsed = 0;
  private nextReservation = 1;

  constructor(limits: Partial<ResourceLimits> = {}, options: { readonly now?: () => number } = {}) {
    const merged: ResourceLimits = { ...DEFAULT_RESOURCE_LIMITS, ...limits };
    if (!Number.isInteger(merged.maxConcurrency) || merged.maxConcurrency < 1) {
      throw new Error('maxConcurrency must be an integer >= 1');
    }
    this.limits = Object.freeze({
      maxConcurrency: merged.maxConcurrency,
      maxDispatches: nonNegativeInteger(merged.maxDispatches, 'maxDispatches'),
      maxTokens: finiteNonNegative(merged.maxTokens, 'maxTokens'),
      maxDurationMs: finiteNonNegative(merged.maxDurationMs, 'maxDurationMs'),
      queueLimit: nonNegativeInteger(merged.queueLimit, 'queueLimit'),
    });
    this.now = options.now ?? (() => Date.now());
    this.startedAt = this.now();
  }

  get state(): ResourceState {
    return {
      schema: RESOURCE_POLICY_SCHEMA,
      limits: this.limits,
      active: this.activeCount(),
      queued: [...this.waitQueue],
      dispatches: this.dispatches,
      tokensReserved: this.tokensReserved,
      tokensUsed: this.tokensUsed,
      elapsedMs: Math.max(0, this.now() - this.startedAt),
    };
  }

  /**
   * Reserve a concurrency slot and token budget. A full concurrency pool returns
   * `queued` up to the bounded queue limit; budget exhaustion rejects outright.
   * A queued task never counts as dispatched.
   */
  tryAcquire(taskId: string, tokens: number): ResourceAcquireResult {
    if (typeof taskId !== 'string' || taskId.trim().length === 0) {
      throw new Error('taskId must be a non-empty string');
    }
    finiteNonNegative(tokens, 'tokens');
    if (this.dispatches >= this.limits.maxDispatches) {
      return { status: 'rejected', code: 'DISPATCH_BUDGET_EXHAUSTED', detail: `dispatch budget ${this.limits.maxDispatches} exhausted` };
    }
    if (this.tokensReserved + tokens > this.limits.maxTokens) {
      return { status: 'rejected', code: 'TOKEN_BUDGET_EXHAUSTED', detail: `token budget ${this.limits.maxTokens} exhausted` };
    }
    if (Math.max(0, this.now() - this.startedAt) >= this.limits.maxDurationMs) {
      return { status: 'rejected', code: 'TIME_BUDGET_EXHAUSTED', detail: `time budget ${this.limits.maxDurationMs}ms exhausted` };
    }
    if (this.activeCount() >= this.limits.maxConcurrency) {
      const existing = this.waitQueue.indexOf(taskId);
      if (existing >= 0) return { status: 'queued', taskId, position: existing + 1 };
      if (this.waitQueue.length >= this.limits.queueLimit) {
        return { status: 'rejected', code: 'QUEUE_FULL', detail: `queue limit ${this.limits.queueLimit} reached` };
      }
      this.waitQueue.push(taskId);
      return { status: 'queued', taskId, position: this.waitQueue.length };
    }
    const queuedIndex = this.waitQueue.indexOf(taskId);
    if (queuedIndex >= 0) this.waitQueue.splice(queuedIndex, 1);
    this.dispatches += 1;
    this.tokensReserved += tokens;
    const reservationId = `reservation-${this.nextReservation}`;
    this.nextReservation += 1;
    this.reservations.set(reservationId, { reservationId, taskId, tokens, released: false });
    return { status: 'acquired', reservationId, taskId, tokens };
  }

  /** Release a reservation. Actual token use is clamped to the reserved amount. */
  release(reservationId: string, tokensUsed?: number): boolean {
    const reservation = this.reservations.get(reservationId);
    if (reservation === undefined || reservation.released) return false;
    reservation.released = true;
    this.tokensReserved -= reservation.tokens;
    const used = tokensUsed === undefined ? reservation.tokens : Math.min(finiteNonNegative(tokensUsed, 'tokensUsed'), reservation.tokens);
    this.tokensUsed += used;
    const queuedIndex = this.waitQueue.indexOf(reservation.taskId);
    if (queuedIndex >= 0) this.waitQueue.splice(queuedIndex, 1);
    return true;
  }

  /** Remove and return the next queued task, or null when the queue is empty. */
  dequeue(): string | null {
    return this.waitQueue.shift() ?? null;
  }

  private activeCount(): number {
    let count = 0;
    for (const reservation of this.reservations.values()) if (!reservation.released) count += 1;
    return count;
  }
}
