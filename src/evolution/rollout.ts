import { dirname } from 'node:path';
import { z } from 'zod';
import { canonicalJson, sha256Hex } from '../core/canonical.ts';
import { ensureSafeDirectory, safeChild } from '../connect/paths.ts';
import { withLocalJournal } from './local-journal.ts';
import { ShadowRouter, type RouteBinding, type ShadowReceipt, type ShadowRequest } from './router.ts';
import { CHAMPION_BINDING as baseline, WEIGHT_POLICY_VERSION } from './weights.ts';

const hash = (value: unknown) => sha256Hex(canonicalJson(value));
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u);
const instant = z.string().datetime({ offset: true });
const target = 'local-synthetic-brief';
const approvalSchema = z.object({
  approval_id: id, reviewer_id: id, subject_digest: digest, issued_at: instant, expires_at: instant,
}).strict();
export type CanaryApproval = z.infer<typeof approvalSchema>;
export const CANARY_RULES = Object.freeze({ every: 20, cooldown_ms: 60_000, max_approval_ms: 900_000, max_requests: 400 });
const bindingSchema = z.object({
  context_digest: digest, candidate_id: id, version: z.number().int().positive(), policy: z.literal(WEIGHT_POLICY_VERSION),
  profile_digest: digest, weight_version: digest, experience_digest: digest, replay_digest: digest,
  evidence_digest: digest, snapshot_digest: digest, fallback_digest: digest,
}).strict();
const subjectSchema = z.object({
  target: z.literal(target), root_digest: digest, binding: bindingSchema, shadow_digest: digest, rules_digest: digest,
}).strict();
export type CanarySubject = z.infer<typeof subjectSchema>;
const reasonSchema = z.enum(['operator', 'kill_switch', 'approval', 'binding', 'degraded', 'limit']);
const changeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('activate'), subject: subjectSchema, approval: approvalSchema }).strict(),
  z.object({ kind: z.literal('route'), request_key: digest, request_digest: digest, receipt_digest: digest, canary: z.boolean() }).strict(),
  z.object({ kind: z.literal('rollback'), reason: reasonSchema, restored_digest: digest }).strict(),
]);
const auditSchema = z.object({ schema: z.literal('ano.local-canary/1'), sequence: z.number().int().positive(),
  previous_hash: digest, at: instant, change: changeSchema, event_hash: digest }).strict();
type Audit = z.infer<typeof auditSchema>;
type Activation = Extract<Audit['change'], { kind: 'activate' }>;
export interface CanaryControls {
  /** Supplied only by the trusted host. An identifier or an agent's text is not a grant. */
  readonly verifyApproval: (approval: CanaryApproval, subject: CanarySubject) => boolean;
  readonly killSwitch: () => boolean;
  readonly checkAdvice: (receipt: ShadowReceipt) => boolean;
  readonly now?: () => string;
}
const baselineDigest = hash(baseline);

function approvedAt(grant: CanaryApproval, subject: CanarySubject, now: number): boolean {
  const start = Date.parse(grant.issued_at);
  const end = Date.parse(grant.expires_at);
  return grant.subject_digest === hash(subject) && grant.reviewer_id !== subject.binding.candidate_id
    && start <= now && now < end && end - start <= CANARY_RULES.max_approval_ms;
}

/** The append-only log is the state: a rollback event restores all bindings together. */
function project(events: Audit[], contextDigest: string, rootDigest: string) {
  let active: Activation | undefined;
  let cooldown = 0;
  let at = 0;
  let previous = '0'.repeat(64);
  const approvals = new Set<string>();
  const requests = new Map<string, string>();
  for (const [index, event] of events.entries()) {
    const { event_hash, ...body } = event;
    const change = event.change;
    const time = Date.parse(event.at);
    if (time < at || index + 1 !== event.sequence || previous !== event.previous_hash || event_hash !== hash(body)) throw new Error('Invalid canary audit chain');
    at = time;
    previous = event_hash;
    if (change.kind === 'activate') {
      const { subject, approval } = change;
      if (active || at < cooldown || approvals.has(approval.approval_id) || !approvedAt(approval, subject, at)
        || subject.root_digest !== rootDigest || subject.binding.context_digest !== contextDigest
        || subject.rules_digest !== hash(CANARY_RULES) || subject.binding.fallback_digest !== baselineDigest) throw new Error('Invalid canary activation');
      approvals.add(approval.approval_id);
      active = change;
      requests.clear();
    } else {
      if (!active) throw new Error('Missing canary activation');
      if (change.kind === 'rollback') {
        if (change.restored_digest !== baselineDigest) throw new Error('Unknown rollback point');
        cooldown = at + CANARY_RULES.cooldown_ms;
        active = undefined;
      } else {
        if (requests.has(change.request_key) || requests.size >= CANARY_RULES.max_requests
          || change.canary !== ((requests.size + 1) % CANARY_RULES.every === 0) || !approvedAt(active.approval, active.subject, at)) {
          throw new Error('Invalid canary traffic history');
        }
        requests.set(change.request_key, change.request_digest);
      }
    }
  }
  return { active, approvals, requests, cooldown, at, previous };
}
type State = ReturnType<typeof project>;
type Append = (change: Audit['change']) => State;

function snapshot(state: State) {
  const binding = state.active?.subject.binding;
  return { mode: binding ? 'canary' as const : 'champion' as const, cooldown_until_ms: state.cooldown,
    policy: baseline.policy, weight_version: binding?.weight_version ?? baselineDigest,
    profile_digest: binding?.profile_digest ?? hash(baseline.profile), experience_digest: binding?.experience_digest ?? null,
    approval_id: state.active?.approval.approval_id ?? null, audit_head: state.previous };
}

function checked(check: () => boolean): boolean {
  try { return check() === true; } catch { return false; }
}

/** Local read-only routing drill only. No network, tool dispatch, task write or release path. */
export class LocalCanary {
  readonly #router: ShadowRouter;
  readonly #controls: CanaryControls;
  readonly #path: string;
  readonly #rootDigest: string;
  constructor(router: ShadowRouter, controls: CanaryControls) {
    this.#router = router;
    this.#controls = { ...controls };
    this.#rootDigest = hash(router.root);
    this.#path = safeChild(router.root, '.ano', 'evolution', router.context.context_digest, 'rollout.ndjson');
    ensureSafeDirectory(dirname(this.#path), router.root);
  }

  #locked<T>(run: (state: State, append: Append, events: readonly Audit[], now: number) => T): Promise<T> {
    return withLocalJournal(this.#router.root, this.#path, `${this.#path}.lock`, (lines, write) => {
      const events = lines.map(line => auditSchema.parse(JSON.parse(line)));
      const context = this.#router.context.context_digest;
      const state = project(events, context, this.#rootDigest);
      const at = instant.parse(this.#controls.now?.() ?? new Date().toISOString());
      const now = Date.parse(at);
      if (now < state.at) throw new Error('Canary clock moved backwards');
      return run(state, change => {
        const core = { schema: 'ano.local-canary/1', at, change, sequence: events.length + 1, previous_hash: state.previous };
        const event = auditSchema.parse({ ...core, event_hash: hash(core) });
        const next = project([...events, event], context, this.#rootDigest);
        write(event);
        return next;
      }, events, now);
    });
  }

  async #probe(): Promise<CanarySubject> {
    const receipts: string[] = [];
    let binding: RouteBinding | undefined;
    for (const expected of ['pm', 'file', 'memory'] as const) {
      const row = await this.#router.route({ request_id: `preflight-${expected}`, advice: {
        lexical: ['mixed', expected], structure: [expected, 'mixed'], fresh: true, conflict: false, policy_current: true,
      } });
      if (!row.binding || (binding && hash(binding) !== hash(row.binding)) || row.actual !== row.champion
        || !row.shadow.accepted || row.shadow.action !== expected) throw new Error('Shadow preflight did not pass');
      receipts.push(row.receipt_digest);
      binding = row.binding;
    }
    return subjectSchema.parse({ target, root_digest: this.#rootDigest, binding, shadow_digest: hash(receipts), rules_digest: hash(CANARY_RULES) });
  }

  async proposal() {
    const subject = await this.#probe();
    return { subject, subject_digest: hash(subject) };
  }

  #trusted(activation: Activation, now: number) {
    const { approval, subject } = activation;
    return approvedAt(approval, subject, now) && checked(() => this.#controls.verifyApproval(structuredClone(approval), structuredClone(subject)));
  }

  async activate(grant: CanaryApproval) {
    const approval = approvalSchema.parse(grant);
    const subject = await this.#probe();
    return this.#locked((state, append, _events, now) => {
      const change: Activation = { kind: 'activate', subject, approval };
      if (state.approvals.has(approval.approval_id)) throw new Error('Approval was already consumed');
      if (state.active || now < state.cooldown || Date.parse(approval.issued_at) < state.cooldown) throw new Error('Active or cooling down');
      if (!checked(() => this.#controls.killSwitch() === false) || !this.#trusted(change, now)) throw new Error('Canary approval denied');
      return snapshot(append(change));
    });
  }

  #rollback(append: Append, reason: z.infer<typeof reasonSchema>) {
    return snapshot(append({ kind: 'rollback', restored_digest: baselineDigest, reason }));
  }

  async stop() {
    return this.#locked((state, append) => state.active ? this.#rollback(append, 'operator') : snapshot(state));
  }

  async audit() { return this.#locked((_state, _append, events) => events); }

  async reconcile() {
    let subject: CanarySubject | undefined;
    try { subject = await this.#probe(); } catch { /* lost authority */ }
    return this.#locked((state, append, _events, now) => {
      if (!state.active) return snapshot(state);
      if (!checked(() => this.#controls.killSwitch() === false)) return this.#rollback(append, 'kill_switch');
      if (!this.#trusted(state.active, now)) return this.#rollback(append, 'approval');
      if (!subject || hash(subject) !== state.active.approval.subject_digest) return this.#rollback(append, 'binding');
      return snapshot(state);
    });
  }

  async route(input: ShadowRequest) {
    const request = structuredClone(input);
    let receipt: ShadowReceipt;
    try { receipt = await this.#router.route(request); }
    catch (error) { await this.stop(); throw error; }
    return this.#locked((state, append, _events, now) => {
      const fallback = (reason?: z.infer<typeof reasonSchema>) => ({
        receipt, canary: false, actual: receipt.champion, state: reason ? this.#rollback(append, reason) : snapshot(state),
      });
      if (!state.active) return fallback();
      if (!checked(() => this.#controls.killSwitch() === false)) return fallback('kill_switch');
      if (!this.#trusted(state.active, now)) return fallback('approval');
      if (hash(receipt.binding) !== hash(state.active.subject.binding)) return fallback('binding');
      const request_key = hash([receipt.context_digest, request.request_id]);
      const previous = state.requests.get(request_key);
      if (previous) return previous === receipt.request_digest ? fallback() : fallback('degraded');
      if (state.requests.size >= CANARY_RULES.max_requests) return fallback('limit');
      const canary = (state.requests.size + 1) % CANARY_RULES.every === 0;
      if (canary && (!receipt.shadow.accepted || !checked(() => this.#controls.checkAdvice(receipt)))) return fallback('degraded');
      const next = append({ kind: 'route', request_key, request_digest: receipt.request_digest, receipt_digest: receipt.receipt_digest, canary });
      return { receipt, canary, actual: canary ? receipt.shadow : receipt.champion, state: snapshot(next) };
    });
  }
}
