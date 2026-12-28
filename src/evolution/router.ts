import { z } from 'zod';
import { canonicalJson, sha256Hex } from '../core/canonical.ts';
import type { LocalEvolutionCandidateRegistry } from './candidate-registry.ts';
import { validateEvolutionContext, type EvolutionContext } from './contracts.ts';
import { adviceSchema, rankBriefAdvice } from './replay-evaluation.ts';
import { selectEvolutionCandidate, type WeightDecision } from './weights.ts';

const hash = (value: unknown) => sha256Hex(canonicalJson(value));
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const gateSchema = z.object({
  context_digest: digest, snapshot_digest: digest, evidence_digest: digest,
  operation: z.literal('read'), authorized: z.literal(true), evidence_covered: z.literal(true),
  freshness: z.literal('fresh'), conflict: z.literal(false), confidence: z.number().finite().min(0).max(1),
}).strict();
export type RouteGate = z.infer<typeof gateSchema>;
export type ReadGateProvider = (context: Readonly<EvolutionContext>) => unknown;
export interface ShadowRouterOptions {
  readonly registry: LocalEvolutionCandidateRegistry;
  readonly context: EvolutionContext;
  readonly candidate_id: string;
  /** Trusted host check, not part of route input. No callback means no authority. */
  readonly readGate: ReadGateProvider;
}
export interface RouteBinding {
  readonly context_digest: string;
  readonly candidate_id: string;
  readonly version: number;
  readonly policy: string;
  readonly profile_digest: string;
  readonly weight_version: string;
  readonly experience_digest: string;
  readonly replay_digest: string;
  readonly evidence_digest: string;
  readonly snapshot_digest: string;
  readonly fallback_digest: string;
}
const routeSchema = z.object({ request_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u), advice: adviceSchema }).strict();
export type ShadowRequest = z.infer<typeof routeSchema>;
export type AdviceResult = ReturnType<typeof rankBriefAdvice>;
export interface ShadowReceipt {
  readonly schema: 'ano.evolution-shadow/1';
  readonly request_digest: string;
  readonly context_digest: string;
  readonly correlation_id: string;
  readonly disposition: WeightDecision['reason'] | 'denied' | 'low_confidence' | 'ineligible';
  readonly champion: AdviceResult;
  readonly shadow: AdviceResult;
  readonly actual: AdviceResult;
  readonly binding: RouteBinding | null;
  readonly estimates: readonly { arm: string; score: number; uncertainty: number; samples: number }[];
  readonly receipt_digest: string;
}

function gateFor(context: EvolutionContext, read: ReadGateProvider): RouteGate | null {
  try {
    const gate = gateSchema.parse(read(context));
    return gate.context_digest === context.context_digest && gate.snapshot_digest === context.snapshot_digest ? gate : null;
  } catch { return null; }
}

function bind(d: WeightDecision, gate: RouteGate): RouteBinding | null {
  if (!d.candidate_id || !d.candidate_version || !d.experience_digest || !d.replay_digest || d.selected === 'champion') return null;
  return Object.freeze({ context_digest: d.context_digest, candidate_id: d.candidate_id, version: d.candidate_version,
    policy: d.policy, profile_digest: d.profile_digest, weight_version: d.weight_version, experience_digest: d.experience_digest,
    replay_digest: d.replay_digest, evidence_digest: gate.evidence_digest, snapshot_digest: d.snapshot_digest, fallback_digest: d.fallback_digest });
}

/** Explicit, local Brief advice only. Never calls a tool, rewrites retrieved records or emits Gate evidence. */
export class ShadowRouter {
  readonly #registry: LocalEvolutionCandidateRegistry;
  readonly #candidateId: string;
  readonly #readGate: ReadGateProvider;
  readonly #context: EvolutionContext;
  readonly #receipts = new Map<string, ShadowReceipt>();

  constructor(options: ShadowRouterOptions) {
    this.#context = Object.freeze(validateEvolutionContext(options.context));
    this.#registry = options.registry;
    this.#candidateId = options.candidate_id;
    this.#readGate = options.readGate;
  }
  get context(): Readonly<EvolutionContext> { return this.#context; }
  get root(): string { return this.#registry.root; }
  history(): readonly ShadowReceipt[] { return [...this.#receipts.values()]; }

  async route(input: ShadowRequest): Promise<ShadowReceipt> {
    if (this.#registry.context.context_digest !== this.#context.context_digest) throw new Error('Shadow registry context mismatch');
    const request = routeSchema.parse(input);
    const context = this.#context;
    const gate = gateFor(context, this.#readGate);
    const refuse: AdviceResult = { action: 'refuse', accepted: false, checks: 0 };
    const champion = gate ? rankBriefAdvice(request.advice, 'champion', context.risk) : refuse;
    let shadow = champion;
    let binding: RouteBinding | null = null;
    let disposition: ShadowReceipt['disposition'] = 'denied';
    let estimates: ShadowReceipt['estimates'] = [];
    if (gate) {
      if (context.risk !== 'low') disposition = 'risk';
      else if (gate.confidence < 0.8) disposition = 'low_confidence';
      else if (!request.advice.fresh || request.advice.conflict || !request.advice.policy_current) disposition = 'ineligible';
      else {
        const decision = await selectEvolutionCandidate(context, this.#registry, this.#candidateId);
        if (canonicalJson(gateFor(context, this.#readGate)) !== canonicalJson(gate)) throw new Error('Route authorization or evidence changed during selection');
        disposition = decision.reason;
        estimates = decision.estimates.map(({ arm, score, uncertainty, samples }) => Object.freeze({ arm, score, uncertainty, samples }));
        binding = bind(decision, gate);
        if (binding) shadow = rankBriefAdvice(request.advice, decision.selected, context.risk);
      }
    }
    const request_digest = hash(request);
    const core = { schema: 'ano.evolution-shadow/1' as const, request_digest, context_digest: context.context_digest,
      correlation_id: context.correlation_id, disposition, champion: Object.freeze(champion), shadow: Object.freeze(shadow),
      actual: champion, binding, estimates: Object.freeze(estimates) };
    const receipt = Object.freeze({ ...core, receipt_digest: hash(core) });
    const key = hash([context.context_digest, request.request_id]);
    const prior = this.#receipts.get(key);
    if (prior && prior.request_digest !== request_digest) throw new Error('Shadow request identity conflict');
    if (this.#receipts.size >= 4096 && !prior) throw new Error('Shadow session history limit reached');
    this.#receipts.set(key, receipt);
    return receipt;
  }
}
