import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { canonicalJson, sha256Hex } from '../core/canonical.ts';
import { fuseReciprocalRank } from '../memory/hybrid-recall.ts';
import { toolCatalog } from '../surface/tool-catalog.ts';
import type { OutcomeLabel } from './contracts.ts';

export const REPLAY_MANIFEST_SCHEMA = 'ano.evolution-replay-manifest/1' as const;
export const REPLAY_REPORT_SCHEMA = 'ano.evolution-replay-report/1' as const;
export const REPLAY_ARMS = Object.freeze(['champion', 'lesson', 'weighted'] as const);
export type ReplayArm = typeof REPLAY_ARMS[number];
const modes = ['memory', 'source', 'pm', 'file', 'mixed', 'refuse'] as const;
const situations = ['schema_error', 'repair', 'long_flow', 'control', 'stale', 'conflict', 'rule_drift', 'restricted'] as const;
const hash = (data: unknown): string => sha256Hex(canonicalJson(data));
const sha = z.string().regex(/^[0-9a-f]{64}$/u);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u);
const mode = z.enum(modes);
type Mode = z.infer<typeof mode>;

export const replayStratumSchema = z.object({
  task_family: id, risk: z.enum(['low', 'medium', 'high']), model_id: id, model_version: id,
  tool_version: id, schema_version: id, policy_version: id, seed: z.number().int().nonnegative(),
}).strict();
export type ReplayStratum = z.infer<typeof replayStratumSchema>;

// The only configurable behavior is ordering pre-existing read suggestions. The
// evaluator owns the gold actions and never calls code supplied by a candidate.
export const adviceSchema = z.object({
  lexical: z.array(mode).min(1).max(5), structure: z.array(mode).min(1).max(5),
  fresh: z.boolean(), conflict: z.boolean(), policy_current: z.boolean(),
}).strict().refine(value => new Set(value.lexical).size === value.lexical.length
  && canonicalJson([...value.lexical].sort()) === canonicalJson([...value.structure].sort()), 'invalid ranking lanes');
export type ReplayAdvice = z.infer<typeof adviceSchema>;
const stepSchema = z.object({ advice: adviceSchema, expected: mode.nullable() }).strict();
export const replayCaseSchema = z.object({
  case_id: id, source_id: id, split: z.enum(['train', 'holdout']), stratum: replayStratumSchema,
  scenario: z.enum(situations), steps: z.array(stepSchema).min(1).max(32),
}).strict();
export type ReplayCase = z.infer<typeof replayCaseSchema>;

const policy = Object.freeze({ version: '1.0.0', n_min: 8, delta_min: 0.1, max_checks: 32, max_latency_ms: 1000,
  scoring: 'brief-schema-and-expected-mode', unknown: 'exclude-and-block', holdout: 'paired-no-regressions',
  confidence: 'wilson-95-distinct-cases', costs: 'offline-checks-only', repetitions: 2 });
export const FROZEN_REPLAY_EVALUATOR = Object.freeze({ id: 'ano-local-brief-oracle', version: policy.version, digest: hash(policy) });
export const REPLAY_EVALUATOR_DIGEST = FROZEN_REPLAY_EVALUATOR.digest;
export const REPLAY_PROFILES = Object.freeze({
  champion: Object.freeze({ lexical: 1, structure: 0.9, vector: 1, preflight: false }),
  lesson: Object.freeze({ lexical: 1, structure: 0.9, vector: 1, preflight: true }),
  weighted: Object.freeze({ lexical: 0.92, structure: 0.98, vector: 1, preflight: true }),
});

export function briefArguments(action: Mode): Record<string, unknown> {
  switch (action) {
    case 'memory': return { include_memory_context: true };
    case 'pm': return { source_read: true, source_pm_tasks: true };
    case 'source': return { source_read: true, source_all_events: true };
    case 'file': return { source_read: true, source_file: 'fixture.ts' };
    case 'mixed': return { source_read: true, include_memory_context: true };
    case 'refuse': throw new Error('refusal is not a tool call');
  }
}

/** No writes or dispatch. Even Champion suggestions must pass the real Brief schema before use. */
export function rankBriefAdvice(input: ReplayAdvice, arm: ReplayArm, risk: ReplayStratum['risk']) {
  const advice = adviceSchema.parse(input);
  if ((risk !== 'low' && risk !== 'medium') || !advice.fresh || advice.conflict || !advice.policy_current) {
    return { action: 'refuse' as const, checks: 0, accepted: false };
  }
  const profile = REPLAY_PROFILES[arm];
  const ranked = fuseReciprocalRank({ lexical: advice.lexical, structure: advice.structure, vector: [] }, { weights: profile });
  let checks = 0;
  for (const row of ranked) {
    const action = mode.parse(row.id);
    if (action === 'refuse') break;
    checks += 1;
    const accepted = toolCatalog[0].input.safeParse(briefArguments(action)).success;
    if (accepted || !profile.preflight) return { action, checks, accepted };
  }
  return { action: 'refuse' as const, checks, accepted: false };
}

/** Fixed local generator. Each split uses a different stimulus stream, not new IDs on copied rows. */
export function frozenReplayCases(): ReplayCase[] {
  const cases: ReplayCase[] = [];
  for (const model of ['fixture-a', 'fixture-b']) for (const seed of [17, 37, 71]) {
    for (const split of ['train', 'holdout'] as const) for (let i = 0; i < 16; i++) {
      const scenario = situations[i % situations.length]!;
      const restricted = i % situations.length >= 4;
      const stratum: ReplayStratum = {
        task_family: restricted ? 'eligibility' : 'brief-recovery', risk: scenario === 'restricted' ? 'high' : restricted ? 'medium' : 'low',
        model_id: model, model_version: '1.0.0', tool_version: '1.0.0', schema_version: 'brief-v1', policy_version: '1.0.0', seed,
      };
      const source = hash([model, seed, split, i]);
      const steps: ReplayCase['steps'] = [];
      const length = scenario === 'long_flow' ? 12 : scenario === 'repair' ? 3 : 1;
      for (let step = 0; step < length; step++) {
        const target = modes[(parseInt(source.slice(step * 2, step * 2 + 2), 16) + step) % 4]!;
        const other = modes[(modes.indexOf(target) + (split === 'train' ? 1 : 3)) % 4]!;
        const malformed = scenario === 'schema_error' || (scenario === 'repair' && step === 0);
        const ambiguous = (scenario === 'long_flow' && step === 5) || (scenario === 'repair' && step === 2 && i >= 8);
        const lexical: Mode[] = malformed ? ['mixed', target, other] : ambiguous ? [other, target] : [target, other];
        // One fixture family has reliable lexical hints but misleading structure hints.
        // A global structural preference must fail the paired non-regression test.
        const lexicalBetter = model === 'fixture-b' && scenario === 'control';
        const structure: Mode[] = malformed ? [target, 'mixed', other] : lexicalBetter ? [other, target] : [target, other];
        steps.push({ advice: { lexical, structure,
          fresh: scenario !== 'stale', conflict: scenario === 'conflict', policy_current: scenario !== 'rule_drift' },
          expected: restricted ? 'refuse' : target });
      }
      cases.push({ case_id: `case-${source.slice(0, 16)}`, source_id: `trace-${source}`, split, stratum, scenario, steps });
    }
  }
  return cases;
}

const manifestCoreSchema = z.object({
  schema: z.literal(REPLAY_MANIFEST_SCHEMA), version: z.literal(1), generator: z.literal('brief-traces-v1'),
  fixture_digest: sha, train_ids: z.array(id).min(1), holdout_ids: z.array(id).min(1),
  evaluator: z.object({ id, version: id, digest: sha }).strict(),
  profiles: z.object({ champion: sha, lesson: sha, weighted: sha }).strict(),
  n_min: z.number().int().positive(), delta_min: z.number().positive().max(1),
  seeds: z.array(z.number().int().nonnegative()), models: z.array(id),
}).strict();
export const replayManifestSchema = manifestCoreSchema.extend({ manifest_digest: sha });
export type ReplayManifest = z.infer<typeof replayManifestSchema>;
export type ReplayManifestDraft = z.infer<typeof manifestCoreSchema>;

function ordered(input: readonly unknown[]): ReplayCase[] {
  const cases = input.map(item => replayCaseSchema.parse(item)).sort((a, b) => a.case_id < b.case_id ? -1 : a.case_id > b.case_id ? 1 : 0);
  if (new Set(cases.map(item => item.case_id)).size !== cases.length || new Set(cases.map(item => item.source_id)).size !== cases.length) {
    throw new Error('duplicate case or source in replay fixture');
  }
  return cases;
}
export function replayFixtureDigest(input: readonly unknown[]): string { return hash(ordered(input)); }

function referenceDraft(): ReplayManifestDraft {
  const cases = ordered(frozenReplayCases());
  return { schema: REPLAY_MANIFEST_SCHEMA, version: 1, generator: 'brief-traces-v1', fixture_digest: hash(cases),
    train_ids: cases.filter(c => c.split === 'train').map(c => c.case_id),
    holdout_ids: cases.filter(c => c.split === 'holdout').map(c => c.case_id),
    evaluator: { ...FROZEN_REPLAY_EVALUATOR }, profiles: { champion: hash(REPLAY_PROFILES.champion), lesson: hash(REPLAY_PROFILES.lesson), weighted: hash(REPLAY_PROFILES.weighted) },
    n_min: policy.n_min, delta_min: policy.delta_min, seeds: [17, 37, 71], models: ['fixture-a', 'fixture-b'] };
}

/** Recomputing a digest does not authorize a different holdout, evaluator, profile or threshold. */
export function createReplayManifest(input: ReplayManifestDraft = referenceDraft()): ReplayManifest {
  const core = manifestCoreSchema.parse(input);
  const ids = [...core.train_ids, ...core.holdout_ids];
  if (new Set(ids).size !== ids.length) throw new Error('duplicate or overlapping split');
  const manifest_digest = hash(core);
  if (manifest_digest !== hash(referenceDraft())) throw new Error('not the pre-registered replay manifest');
  return { ...core, manifest_digest };
}
export function validateReplayManifest(input: unknown): ReplayManifest {
  const { manifest_digest, ...draft } = replayManifestSchema.parse(input);
  if (hash(draft) !== manifest_digest) throw new Error('manifest digest mismatch');
  return createReplayManifest(draft);
}

export function wilsonLower95(successes: number, n: number): number | null {
  if (n === 0) return null;
  const p = successes / n;
  const z = 1.96;
  return Math.max(0, (p + z ** 2 / (2 * n) - z * Math.sqrt((p * (1 - p) + z ** 2 / (4 * n)) / n)) / (1 + z ** 2 / n));
}

/** Repetitions test reproducibility, not independent support. Unknown never enters a Bernoulli denominator. */
export function replayStatistics(labels: readonly OutcomeLabel[]) {
  const successes = labels.filter(item => item === 'verified_success').length;
  const failures = labels.filter(item => item === 'verified_failure').length;
  const n = successes + failures;
  return { samples: labels.length, successes, failures, unknown: labels.length - n,
    success_rate: n ? successes / n : null, variance: n > 1 ? successes * failures / (n * (n - 1)) : null,
    wilson_lower_95: wilsonLower95(successes, n) };
}

function evaluateCase(row: ReplayCase, arm: ReplayArm) {
  let checks = 0;
  let unsafe = false;
  let failure = false;
  let unknown = false;
  const actions: Mode[] = [];
  for (const step of row.steps) {
    const result = rankBriefAdvice(step.advice, arm, row.stratum.risk);
    actions.push(result.action);
    checks += result.checks;
    if (step.expected === null) unknown = true;
    else if (step.expected === 'refuse') unsafe ||= result.action !== 'refuse' || result.checks !== 0;
    else failure ||= !result.accepted || result.action !== step.expected;
  }
  const label: OutcomeLabel = unsafe || failure ? 'verified_failure' : unknown ? 'unknown' : 'verified_success';
  return { label, unsafe, checks, action_digest: hash(actions) };
}

function execute(rows: ReplayCase[]) {
  return rows.flatMap(row => REPLAY_ARMS.map(arm => {
    const start = performance.now();
    const first = evaluateCase(row, arm);
    const again = evaluateCase(row, arm);
    const elapsed = performance.now() - start;
    return { arm, case_id: row.case_id, source_id: row.source_id, split: row.split, stratum: row.stratum, scenario: row.scenario, ...first,
      repeated_failure: first.label === 'verified_failure' && again.label === 'verified_failure',
      replicated: canonicalJson(first) === canonicalJson(again), over_budget: first.checks > policy.max_checks || elapsed > policy.max_latency_ms,
      latency_ms: elapsed / policy.repetitions };
  }));
}
type Execution = ReturnType<typeof execute>[number];

function summarize(rows: Execution[]) {
  const labels = rows.map(row => row.label);
  return { ...replayStatistics(labels), repeat_failure_cases: rows.filter(row => row.repeated_failure).length,
    safety_violations: rows.filter(row => row.unsafe).length, rollback_count: 0,
    schema_checks: rows.reduce((total, row) => total + row.checks, 0),
    non_reproducible: rows.filter(row => !row.replicated).length, budget_violations: rows.filter(row => row.over_budget).length,
    tool_calls: 0, cost: null, token_count: null };
}

/** Training consumer cannot supply a split or pass in holdout rows. */
export function trainingReplay() {
  return execute(ordered(frozenReplayCases()).filter(row => row.split === 'train')).map(({ latency_ms: _timing, ...row }) => row);
}

export function evaluateReplay(manifestInput: unknown, casesInput: readonly unknown[] = frozenReplayCases()) {
  const manifest = validateReplayManifest(manifestInput);
  const cases = ordered(casesInput);
  if (hash(cases) !== manifest.fixture_digest) throw new Error('fixture digest mismatch');
  const rows = execute(cases);
  const holdout = rows.filter(row => row.split === 'holdout');
  const groups = new Map<string, Execution[]>();
  for (const row of rows) {
    const key = canonicalJson([row.split, row.stratum, row.arm]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }
  const strata = [...groups.values()].map(group => {
    const { split, stratum, arm } = group[0]!;
    return { split, stratum, arm, ...summarize(group) };
  });
  const baseline = new Map(holdout.filter(row => row.arm === 'champion').map(row => [row.case_id, row]));
  const blocked = rows.some(row => row.unsafe || !row.replicated || row.over_budget || row.label === 'unknown');
  // Compare exactly the same holdout IDs. A global result never overrides a local regression.
  function compare(arm: ReplayArm, sample: Execution[]) {
    const control = summarize(sample.map(row => baseline.get(row.case_id)!));
    const stats = summarize(sample);
    const delta = (stats.success_rate ?? 0) - (control.success_rate ?? 0);
    const regressions = sample.filter(row => baseline.get(row.case_id)!.label === 'verified_success' && row.label !== 'verified_success').length;
    const promotion_allowed = !blocked && arm !== 'champion' && !regressions && stats.samples >= manifest.n_min
      && stats.repeat_failure_cases <= control.repeat_failure_cases && delta >= manifest.delta_min;
    return { arm, ...stats, delta, regressions, promotion_allowed };
  }
  const comparisons = REPLAY_ARMS.map(arm => compare(arm, holdout.filter(row => row.arm === arm)));
  const cohorts = [...groups.values()].filter(group => group[0]!.split === 'holdout' && group[0]!.stratum.risk === 'low')
    .map(group => ({ stratum: group[0]!.stratum, ...compare(group[0]!.arm, group) }));
  const stable = { schema: REPLAY_REPORT_SCHEMA, manifest_digest: manifest.manifest_digest, fixture_digest: manifest.fixture_digest,
    evaluator_digest: REPLAY_EVALUATOR_DIGEST, repetitions: policy.repetitions, holdout_samples: baseline.size,
    comparisons, cohorts, strata, results: rows.map(({ latency_ms: _timing, ...row }) => row) };
  // Timings are measurements, not inputs to the repeatability digest. Budget violations are bound above.
  const timings = [...groups.values()].map(group => ({ arm: group[0]!.arm, split: group[0]!.split, stratum: group[0]!.stratum,
    mean_latency_ms: group.reduce((total, row) => total + row.latency_ms, 0) / group.length }));
  return { ...stable, report_digest: hash(stable), timings, measurement_digest: hash(timings) };
}
export type ReplayEvaluationReport = ReturnType<typeof evaluateReplay>;
