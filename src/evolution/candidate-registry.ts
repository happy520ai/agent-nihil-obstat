import { chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { canonicalJson, sha256Hex } from '../core/canonical.ts';
import { ensureSafeDirectory, resolveRoot, safeChild } from '../connect/paths.ts';
import { assertCandidateTransition, candidateStateSchema, validateEvolutionContext, type EvolutionContext, type EvolutionCandidateState } from './contracts.ts';
import { deduplicateOutcomeAttributions, outcomeAttributionSchema, type OutcomeAttribution } from './outcome-attribution.ts';
import { withLocalJournal } from './local-journal.ts';

export const CANDIDATE_REGISTRY_SCHEMA = 'ano.evolution-candidate-registry/1' as const;
export const CANDIDATE_EVENT_SCHEMA = 'ano.evolution-candidate-event/1' as const;
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const timestamp = z.string().datetime({ offset: true });
const hash = (value: unknown) => sha256Hex(canonicalJson(value));
const zero = '0'.repeat(64);
export type CandidateAttribution = OutcomeAttribution;
export type CandidateEvidenceRef = OutcomeAttribution['evidence_ref'];
export type CandidateRegistryErrorCode = 'INVALID' | 'SCOPE_MISMATCH' | 'CANDIDATE_MISSING' | 'TRANSITION_INVALID'
  | 'INSUFFICIENT_EVIDENCE' | 'CONFLICT' | 'JOURNAL_INTEGRITY' | 'JOURNAL_IO';
export class CandidateRegistryError extends Error {
  readonly code: CandidateRegistryErrorCode;
  constructor(code: CandidateRegistryErrorCode, detail: string) {
    super(`[${code}] ${detail}`);
    this.name = 'CandidateRegistryError';
    this.code = code;
  }
}

export const candidateRegistryScopeSchema = z.object({ project_id: id, tenant_id: id, task_id: id, context_digest: digest }).strict();
export type CandidateRegistryScope = z.infer<typeof candidateRegistryScopeSchema>;
const proofList = z.array(outcomeAttributionSchema).min(1).max(64);
export const candidateProposalSchema = z.object({
  candidate_id: id, scope: candidateRegistryScopeSchema, claim_digest: digest, source_attributions: proofList,
  recorded_at: timestamp, version: z.number().int().positive().optional(), supersedes: id.nullable().optional(),
  context_version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/u).optional(),
  effective_from: timestamp.optional(), effective_to: timestamp.nullable().optional(),
}).strict();
export type CandidateProposal = z.infer<typeof candidateProposalSchema>;
export const candidateTransitionInputSchema = z.object({
  event_id: id, candidate_id: id, from: candidateStateSchema, to: candidateStateSchema, evidence: proofList,
  reviewer_id: id, recorded_at: timestamp,
}).strict();
export type CandidateTransitionInput = z.infer<typeof candidateTransitionInputSchema>;

export interface CandidateRegistryOptions {
  readonly context: EvolutionContext;
  readonly minimumIndependentSources?: number;
  readonly verifyAttribution?: (outcome: OutcomeAttribution) => boolean;
  readonly verifyTransitionReviewer?: (reviewerId: string, transition: CandidateTransitionInput) => boolean;
  readonly now?: () => string;
}
export interface CandidateReadOptions { readonly mode?: 'current' | 'historical'; readonly as_of?: string }
export interface CandidateStateRecord {
  readonly candidate_id: string;
  readonly scope: CandidateRegistryScope;
  readonly claim_digest: string;
  readonly version: number;
  readonly revision: number;
  readonly created_at: string;
  readonly context_version: string;
  readonly effective_from: string;
  readonly effective_to: string | null;
  readonly supersedes_event_id: string | null;
  readonly state: EvolutionCandidateState;
  readonly unique_verified_sources: number;
  readonly verified_successes: number;
  readonly verified_failures: number;
  readonly unknown_count: number;
  readonly evidence_ids: string[];
  readonly verifier_ids: string[];
  readonly last_event_id: string;
  readonly head_digest: string;
}

const proposal = candidateProposalSchema.required({ version: true, supersedes: true, context_version: true, effective_from: true, effective_to: true });
const changeSchema = z.discriminatedUnion('event_type', [
  z.object({ event_type: z.literal('candidate.proposed'), candidate: proposal }).strict(),
  z.object({ event_type: z.literal('candidate.transitioned'), transition: candidateTransitionInputSchema, proposal_id: id }).strict(),
]);
const eventSchema = z.object({ schema: z.literal(CANDIDATE_EVENT_SCHEMA), event_id: id, sequence: z.number().int().positive(),
  scope: candidateRegistryScopeSchema, previous_hash: digest, event_hash: digest, change: changeSchema }).strict();
type RegistryEvent = z.infer<typeof eventSchema>;
type Change = RegistryEvent['change'];
type Proposal = z.infer<typeof proposal>;
interface Head {
  proposal: Proposal;
  proposalId: string;
  last: RegistryEvent;
  state: EvolutionCandidateState;
  evidence: CandidateAttribution[];
  review?: CandidateTransitionInput;
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const part of Object.values(value)) freeze(part);
    Object.freeze(value);
  }
  return value;
}
function bodyOf(change: Change) {
  return change.event_type === 'candidate.proposed' ? change.candidate : change.transition;
}
function eventId(change: Change): string {
  if (change.event_type === 'candidate.transitioned') return change.transition.event_id;
  const p = change.candidate;
  return `proposal-${hash([p.scope, p.candidate_id, p.version, p.claim_digest])}`;
}
function applicable(p: Proposal, now: number): boolean {
  return Date.parse(p.effective_from) <= now && (p.effective_to === null || now <= Date.parse(p.effective_to));
}
function fresh(row: CandidateAttribution, now: number): boolean {
  return row.label !== 'unknown' && row.evidence_ref !== null && Date.parse(row.attributed_at) <= now
    && Date.parse(row.evidence_ref.mature_at) <= now && now < Date.parse(row.evidence_ref.expires_at);
}
function combine(rows: readonly CandidateAttribution[]): CandidateAttribution[] {
  const { records, conflicts } = deduplicateOutcomeAttributions(rows);
  if (conflicts.length) throw new CandidateRegistryError('CONFLICT', 'ambiguous source or evidence');
  const digests = records.flatMap(row => row.evidence_ref ? [row.evidence_ref.evidence_digest] : []);
  if (new Set(digests).size !== digests.length) throw new CandidateRegistryError('CONFLICT', 'one proof cannot be counted under multiple ids');
  return [...records];
}
function trusted(check: () => boolean): boolean {
  try { return check() === true; } catch { return false; }
}

/** Local metadata-only projections. A historical read never authorizes a live route. */
export class LocalEvolutionCandidateRegistry {
  readonly root: string;
  readonly context: EvolutionContext;
  readonly journalPath: string;
  readonly lockPath: string;
  readonly scope: CandidateRegistryScope;
  readonly #options: CandidateRegistryOptions;
  readonly #minimum: number;

  private constructor(root: string, context: EvolutionContext, options: CandidateRegistryOptions) {
    this.root = root;
    this.context = freeze(context);
    const { project_id, tenant_id, task_id, context_digest } = context;
    this.scope = freeze({ project_id, tenant_id, task_id, context_digest });
    this.#options = { ...options };
    this.#minimum = z.number().int().positive().parse(options.minimumIndependentSources ?? 2);
    const dir = safeChild(root, '.ano', 'evolution', hash(this.scope));
    ensureSafeDirectory(dir, root);
    if (process.platform !== 'win32') chmodSync(dir, 0o700);
    this.journalPath = safeChild(dir, 'candidates.ndjson');
    this.lockPath = safeChild(dir, 'candidates.lock');
    this.#time();
  }

  static open(root: string, projectId: string, tenantId: string, options: CandidateRegistryOptions) {
    let context: EvolutionContext;
    try { context = validateEvolutionContext(options.context); }
    catch { throw new CandidateRegistryError('INVALID', 'trusted evolution context is invalid'); }
    if (context.project_id !== projectId || context.tenant_id !== tenantId) throw new CandidateRegistryError('SCOPE_MISMATCH', 'foreign project or tenant');
    return new LocalEvolutionCandidateRegistry(resolveRoot(root), context, options);
  }

  #time(): number { return Date.parse(timestamp.parse(this.#options.now?.() ?? new Date().toISOString())); }

  #checkSupport(transition: CandidateTransitionInput, rows: CandidateAttribution[], at: number): void {
    if (transition.reviewer_id === transition.candidate_id || rows.some(row => row.evidence_ref?.verifier_id === transition.reviewer_id)) {
      throw new CandidateRegistryError('INSUFFICIENT_EVIDENCE', 'reviewer is not independent');
    }
    if (transition.to === 'retired' || transition.to === 'quarantined') return;
    if (transition.to === 'contradicted') {
      if (transition.evidence.some(row => row.label === 'verified_failure' && fresh(row, at))) return;
      throw new CandidateRegistryError('INSUFFICIENT_EVIDENCE', 'new counterevidence required');
    }
    const minimum = transition.to === 'confirmed' ? Math.max(2, this.#minimum) : this.#minimum;
    const independent = new Set(rows.map(row => row.evidence_ref?.verifier_id));
    if (rows.some(row => row.label !== 'verified_success' || !fresh(row, at)) || independent.size < minimum) {
      throw new CandidateRegistryError('INSUFFICIENT_EVIDENCE', 'independent, current, uncontradicted support required');
    }
  }

  #checkTrust(transition: CandidateTransitionInput, rows: CandidateAttribution[], at: number): void {
    this.#checkSupport(transition, rows, at);
    if (!trusted(() => this.#options.verifyTransitionReviewer?.(transition.reviewer_id, transition) === true)) {
      throw new CandidateRegistryError('INSUFFICIENT_EVIDENCE', 'no independent review');
    }
    const required = transition.to === 'contradicted' ? transition.evidence : rows;
    if (transition.to !== 'retired' && transition.to !== 'quarantined'
      && !required.every(row => trusted(() => this.#options.verifyAttribution?.(row) === true))) {
      throw new CandidateRegistryError('INSUFFICIENT_EVIDENCE', 'outcome verification rejected');
    }
  }

  #apply(heads: Map<string, Head>, event: RegistryEvent): void {
    const change = event.change;
    const body = bodyOf(change);
    const prior = heads.get(body.candidate_id);
    const at = Date.parse(body.recorded_at);
    const refs = change.event_type === 'candidate.proposed' ? change.candidate.source_attributions : change.transition.evidence;
    if (canonicalJson(event.scope) !== canonicalJson(this.scope) || refs.some(row => row.context_digest !== this.scope.context_digest || row.candidate_id !== body.candidate_id)) {
      throw new CandidateRegistryError('SCOPE_MISMATCH', 'foreign context or candidate');
    }
    if (refs.some(row => Date.parse(row.attributed_at) > at) || (prior && Date.parse(bodyOf(prior.last.change).recorded_at) > at)) {
      throw new CandidateRegistryError('INVALID', 'event predates evidence or previous event');
    }
    if (change.event_type === 'candidate.proposed') {
      const p = change.candidate;
      if (canonicalJson(p.scope) !== canonicalJson(this.scope) || p.context_version !== this.context.schema_version) {
        throw new CandidateRegistryError('SCOPE_MISMATCH', 'wrong scope or schema version');
      }
      if (p.version !== (prior?.proposal.version ?? 0) + 1 || p.supersedes !== (prior?.proposalId ?? null)) {
        throw new CandidateRegistryError('CONFLICT', 'correction must supersede the current proposal');
      }
      if (p.effective_to !== null && Date.parse(p.effective_to) <= Date.parse(p.effective_from)) throw new CandidateRegistryError('INVALID', 'invalid applicability');
      heads.set(p.candidate_id, { proposal: p, proposalId: event.event_id, last: event, state: 'candidate', evidence: combine(refs) });
      return;
    }
    if (!prior) throw new CandidateRegistryError('CANDIDATE_MISSING', 'no proposal');
    const tr = change.transition;
    if (prior.state !== tr.from || prior.proposalId !== change.proposal_id || !applicable(prior.proposal, at)) {
      throw new CandidateRegistryError('TRANSITION_INVALID', 'stale proposal or wrong state');
    }
    try { assertCandidateTransition(tr.from, tr.to); }
    catch { throw new CandidateRegistryError('TRANSITION_INVALID', 'illegal transition'); }
    const evidence = combine(prior.evidence.concat(refs));
    this.#checkSupport(tr, evidence, at);
    heads.set(tr.candidate_id, { ...prior, evidence, state: tr.to, review: tr, last: event });
  }

  #snapshot(head: Head, at: number): CandidateStateRecord {
    const p = head.proposal;
    const verified = head.evidence.filter(row => fresh(row, at) && trusted(() => this.#options.verifyAttribution?.(row) === true));
    const successes = verified.filter(row => row.label === 'verified_success').length;
    return freeze({ candidate_id: p.candidate_id, scope: p.scope, claim_digest: p.claim_digest, created_at: p.recorded_at,
      context_version: p.context_version, version: p.version, revision: p.version, supersedes_event_id: p.supersedes,
      effective_from: p.effective_from, effective_to: p.effective_to, state: head.state, last_event_id: head.last.event_id,
      head_digest: head.last.event_hash, unique_verified_sources: verified.length, verified_successes: successes,
      verified_failures: verified.length - successes, unknown_count: head.evidence.length - verified.length,
      evidence_ids: verified.map(row => row.evidence_ref!.evidence_id).sort(),
      verifier_ids: [...new Set(verified.map(row => row.evidence_ref!.verifier_id))].sort() });
  }

  async #transaction<T>(operation: (events: RegistryEvent[], heads: Map<string, Head>, append: (event: RegistryEvent) => void) => T): Promise<T> {
    try {
      return await withLocalJournal(this.root, this.journalPath, this.lockPath, (lines, append) => {
        const events: RegistryEvent[] = [];
        const heads = new Map<string, Head>();
        const ids = new Set<string>();
        for (const line of lines) {
          const event = freeze(eventSchema.parse(JSON.parse(line)));
          const { event_hash, ...core } = event;
          if (event.sequence !== events.length + 1 || event.previous_hash !== (events.at(-1)?.event_hash ?? zero)
            || event.event_id !== eventId(event.change) || ids.has(event.event_id) || hash(core) !== event_hash) throw new Error('bad chain');
          this.#apply(heads, event);
          ids.add(event.event_id);
          events.push(event);
        }
        return operation(events, heads, append);
      });
    } catch (error) {
      if (error instanceof CandidateRegistryError) throw error;
      throw new CandidateRegistryError('JOURNAL_INTEGRITY', 'journal could not be validated');
    }
  }

  async #record(input: Change | CandidateTransitionInput) {
    freeze(input);
    return this.#transaction((events, heads, append) => {
      const change: Change = 'event_type' in input ? input : { event_type: 'candidate.transitioned',
        proposal_id: heads.get(input.candidate_id)?.proposalId ?? 'missing', transition: input };
      const body = bodyOf(change);
      const event_id = eventId(change);
      const at = this.#time();
      const prior = events.find(row => row.event_id === event_id);
      if (prior) {
        if (canonicalJson(prior.change) !== canonicalJson(change)) throw new CandidateRegistryError('CONFLICT', 'event identity was already used');
        return { status: 'duplicate' as const, candidate: this.#snapshot(heads.get(body.candidate_id)!, at), event_id };
      }
      if (Date.parse(body.recorded_at) > at) throw new CandidateRegistryError('INVALID', 'future event');
      const core = { schema: CANDIDATE_EVENT_SCHEMA, scope: this.scope, change, event_id, sequence: events.length + 1,
        previous_hash: events.at(-1)?.event_hash ?? zero };
      const event = freeze(eventSchema.parse({ ...core, event_hash: hash(core) }));
      // Validate the complete next projection before appending any bytes.
      this.#apply(heads, event);
      const head = heads.get(body.candidate_id)!;
      if (head.review) {
        if (!applicable(head.proposal, at)) throw new CandidateRegistryError('TRANSITION_INVALID', 'outside effective window');
        this.#checkTrust(head.review, head.evidence, at);
      }
      const candidate = this.#snapshot(head, at);
      try { append(event); } catch { throw new CandidateRegistryError('JOURNAL_IO', 'append failed'); }
      return { status: 'stored' as const, candidate, event_id };
    });
  }

  async propose(input: CandidateProposal) {
    const p = candidateProposalSchema.parse(input);
    return this.#record({ event_type: 'candidate.proposed', candidate: { ...p, version: p.version ?? 1,
      supersedes: p.supersedes ?? null, context_version: p.context_version ?? this.context.schema_version,
      effective_from: p.effective_from ?? p.recorded_at, effective_to: p.effective_to ?? null } });
  }

  async transition(input: CandidateTransitionInput) {
    return this.#record(candidateTransitionInputSchema.parse(input));
  }

  async history(candidateId: string) {
    return this.#transaction(events => freeze(events.filter(row => bodyOf(row.change).candidate_id === candidateId)));
  }

  async replay(options: CandidateReadOptions = {}) {
    if ((options.mode === 'historical') !== (options.as_of !== undefined)) throw new CandidateRegistryError('INVALID', 'historical reads require as_of');
    const now = this.#time();
    const at = options.as_of ? Date.parse(timestamp.parse(options.as_of)) : now;
    if (at > now) throw new CandidateRegistryError('INVALID', 'future read');
    return this.#transaction((events, current) => {
      const heads = options.as_of ? new Map<string, Head>() : current;
      if (options.as_of) for (const event of events) {
        if (Date.parse(bodyOf(event.change).recorded_at) <= at) this.#apply(heads, event);
      }
      // As in resolveMemoryFact, expiry of the head never revives its predecessor.
      return freeze([...heads.values()].filter(head => applicable(head.proposal, at)).map(head => this.#snapshot(head, at)));
    });
  }

  async get(candidateId: string, options: CandidateReadOptions = {}) {
    return (await this.replay(options)).find(item => item.candidate_id === candidateId);
  }

  /** Recheck authority, revocation, freshness and current head for each live decision. */
  async confirmed(candidateId: string): Promise<CandidateStateRecord | undefined> {
    return this.#transaction((_events, heads) => {
      const head = heads.get(candidateId);
      const at = this.#time();
      if (!head?.review || head.state !== 'confirmed' || !applicable(head.proposal, at)) return undefined;
      try { this.#checkTrust(head.review, head.evidence, at); } catch { return undefined; }
      return this.#snapshot(head, at);
    });
  }
}
