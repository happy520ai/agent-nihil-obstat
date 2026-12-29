import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { createCapabilityAsset } from '../../src/capabilities/asset-contract.ts';
import { ToolRuntime, ToolRuntimeError } from '../../src/capabilities/tool-runtime.ts';
import { canonicalJson, sha256Hex } from '../../src/core/canonical.ts';
import { LocalEvolutionCandidateRegistry } from '../../src/evolution/candidate-registry.ts';
import { createEvolutionContext, type EvolutionContext } from '../../src/evolution/contracts.ts';
import { LocalObservationRecorder, type ObservationCaptureStatus } from '../../src/evolution/observation-recorder.ts';
import { attributeBoundOutcome, deduplicateOutcomeAttributions } from '../../src/evolution/outcome-attribution.ts';
import { briefArguments, evaluateReplay, rankBriefAdvice, REPLAY_ARMS, replayStatistics, validateReplayManifest,
  type ReplayAdvice, type ReplayEvaluationReport } from '../../src/evolution/replay-evaluation.ts';
import { CANARY_RULES, LocalCanary, type CanaryApproval, type CanaryControls } from '../../src/evolution/rollout.ts';
import { ShadowRouter, type ShadowRouterOptions } from '../../src/evolution/router.ts';
import { BRIEF_LESSON_DIGEST, CHAMPION_BINDING, selectEvolutionCandidate } from '../../src/evolution/weights.ts';
import { toolCatalog } from '../../src/surface/tool-catalog.ts';

const hash = (value: unknown) => sha256Hex(canonicalJson(value));
const now = () => '2026-12-28T12:00:00.000Z';
const expires_at = '2026-12-28T12:05:00.000Z';
const lesson = 'brief-recovery-v1';
const scope = { project_id: 'pilot-synthetic', tenant_id: 'pilot-local' };
const modes = ['mixed', 'pm', 'file'] as const;
type Mode = typeof modes[number];

function advice(target: 'pm' | 'file'): ReplayAdvice {
  return { lexical: ['mixed', target], structure: [target, 'mixed'], fresh: true, conflict: false, policy_current: true };
}

// The registered tool runs the real parser, not the Brief service. It cannot read a project or PM ledger.
function openTool(root: string) {
  const runtime = new ToolRuntime(scope.project_id, LocalObservationRecorder.open(root, scope), scope.tenant_id);
  const shape = { type: 'object', additionalProperties: false, properties: {
    source_read: { type: 'boolean' }, include_memory_context: { type: 'boolean' },
    source_pm_tasks: { type: 'boolean' }, source_file: { type: 'string' },
  } };
  const asset = createCapabilityAsset({ schema: 'ano.capability-asset/1', id: 'fixture.brief-parse', kind: 'tool', version: '1.0.0',
    owner_or_source: { owner: 'pilot-fixture', source_ref: 'fixture://brief/parser' }, status: 'active',
    review_or_test_ref: 'test://evolution-pilot', created_at: now(), effective_from: now(), effective_to: null,
    compatibility: { contract_major: 1, minimum_runtime_version: '1.0.0' },
    content: { summary: 'Local Brief schema only', input_schema: shape, output_schema: shape,
      permissions: ['read'], side_effects: ['none'] } });
  runtime.register({ asset, dispatch: input => toolCatalog[0].input.parse(input) });
  return { runtime, asset };
}

async function observe(tool: ReturnType<typeof openTool>, context: EvolutionContext, mode: Mode) {
  const { runtime, asset } = tool;
  const arm = mode === 'mixed' ? 'champion' : 'lesson';
  const choice = rankBriefAdvice(advice(mode === 'file' ? 'file' : 'pm'), arm, context.risk);
  assert.equal(choice.action, mode);
  const input = briefArguments(choice.action);
  const call = { tool_id: asset.id, version: asset.version };
  let status: ObservationCaptureStatus | undefined;
  let metadata;
  try {
    const result = await runtime.call({ ...call, input, caller: { project_id: context.project_id } }, now(), context);
    // Independent gold outputs: a schema-valid response in the wrong mode is still a failed run.
    assert.notEqual(mode, 'mixed');
    assert.equal(choice.accepted, true);
    const expected = mode === 'pm' ? { source_read: true, source_pm_tasks: true } : { source_read: true, source_file: 'fixture.ts' };
    assert.deepEqual(result.value, expected);
    assert.equal(result.evidence.replayed, false);
    assert.equal(result.evidence.input_digest, hash(expected));
    assert.equal(result.evidence.output_digest, hash(expected));
    metadata = { ...call, content_digest: asset.content_digest, input_digest: hash(input), output_digest: hash(expected) };
    status = result.evidence.observation_status;
  } catch (error) {
    if (mode !== 'mixed' || !(error instanceof ToolRuntimeError)) throw error;
    assert.equal(choice.accepted, false);
    assert.deepEqual(input, { source_read: true, include_memory_context: true });
    assert.equal(error.code, 'TOOL_EXECUTION_FAILED');
    assert.match(error.message, /source_read cannot be combined with memory-context fields/);
    metadata = { ...call, error_code: error.code };
    status = error.observation_status;
  }
  assert.ok(status?.status === 'stored');
  const event_kind = mode === 'mixed' ? 'tool_failed' : 'tool_succeeded';
  return { mode, arm, status, event_kind, source_digest: hash({ event_kind, metadata }) };
}

async function collect(root: string, context: EvolutionContext) {
  const tool = openTool(root);
  const calls = [];
  for (const mode of modes) calls.push(await observe(tool, context, mode));
  const records = await LocalObservationRecorder.open(root, scope).replay();
  assert.equal(records.length, calls.length);
  const { task_id, run_id, correlation_id, snapshot_digest, context_digest } = context;
  return calls.map(({ mode, arm, status, event_kind, source_digest }, index) => {
    const { observation, record_hash, previous_hash, sequence, context: recorded } = records[index]!;
    assert.deepEqual(recorded, context);
    assert.equal(record_hash, status.record_hash);
    assert.equal(observation.observation_id, status.observation_id);
    assert.equal(observation.event_kind, event_kind);
    assert.equal(observation.source_ref.source_digest, source_digest);
    const candidate_id = mode === 'mixed' ? 'original-champion' : lesson;
    const proposed_label = mode === 'mixed' ? 'verified_failure' as const : 'verified_success' as const;
    const verifier_id = `fixture-${mode}-contract`;
    const proof = { context_digest, record_hash, mode, verifier_id, candidate_id, proposed_label,
      claim_digest: mode === 'mixed' ? hash(CHAMPION_BINDING) : BRIEF_LESSON_DIGEST };
    const evidence_ref = { evidence_id: `test-${hash(proof)}`, evidence_digest: hash(proof), verifier_id, mature_at: now(), expires_at };
    const signal = { scope: { ...scope, task_id, run_id, correlation_id, snapshot_digest, context_digest },
      source_kind: 'test' as const, step_count: 1, source_ref: observation.source_ref, candidate_id, proposed_label, evidence_ref };
    const expected = { ...observation, candidate_id, outcome_label: proposed_label, evidence_ref };
    const outcome = attributeBoundOutcome({ context, observation, candidate_id, signal },
      (ref, bound) => hash(ref) === hash(evidence_ref) && ref.evidence_digest === hash(proof) && hash(bound) === hash(expected), now());
    assert.equal(outcome.label, proposed_label);
    assert.equal(outcome.reason, 'verified');
    return { sequence, previous_hash, record_hash, observation, arm, proof, outcome };
  });
}

async function review(root: string, context: EvolutionContext) {
  const attempts = await collect(root, context);
  const unique = deduplicateOutcomeAttributions(attempts.map(step => step.outcome));
  assert.equal(unique.records.length, modes.length);
  const evidence = unique.records.filter(row => row.candidate_id === lesson && row.label === 'verified_success');
  assert.equal(evidence.length, 2);
  const reviewer_id = 'fixture-experience-review';
  const registry = LocalEvolutionCandidateRegistry.open(root, context.project_id, context.tenant_id, {
    context, now, verifyAttribution: row => evidence.some(item => hash(item) === hash(row)),
    verifyTransitionReviewer: (id, transition) => id === reviewer_id && transition.candidate_id === lesson
      && hash(transition.evidence) === hash(evidence),
  });
  const proposal = await registry.propose({ scope: registry.scope, candidate_id: lesson, recorded_at: now(),
    claim_digest: BRIEF_LESSON_DIGEST, source_attributions: evidence });
  const states = [proposal.candidate.state];
  for (const [from, to] of [['candidate', 'validated'], ['validated', 'confirmed']] as const) {
    const result = await registry.transition({ event_id: `fixture-${to}`, candidate_id: lesson,
      reviewer_id, from, to, evidence, recorded_at: now() });
    states.push(result.candidate.state);
  }
  const candidate = await registry.confirmed(lesson);
  assert.ok(candidate && candidate.unique_verified_sources === 2 && candidate.verifier_ids.length === 2);
  const gate = { context_digest: context.context_digest, snapshot_digest: context.snapshot_digest, evidence_digest: hash(evidence),
    operation: 'read', authorized: true, freshness: 'fresh', conflict: false, evidence_covered: true, confidence: 1 };
  const options: ShadowRouterOptions = { registry, context, candidate_id: lesson, readGate: () => gate };
  const candidate_events = await registry.history(lesson);
  assert.equal(candidate_events.at(-1)?.event_hash, candidate.head_digest);
  return { attempts, states, candidate, candidate_events, options };
}

async function exerciseCanary(options: ShadowRouterOptions) {
  let stopped = false;
  let issued: CanaryApproval | undefined;
  const controls: CanaryControls = {
    now, killSwitch: () => stopped,
    verifyApproval: (grant, subject) => !!issued && hash(issued) === hash(grant) && hash(subject) === issued.subject_digest,
    checkAdvice: row => row.shadow.accepted && row.shadow.action === 'pm'
      && toolCatalog[0].input.safeParse(briefArguments(row.shadow.action)).success,
  };
  const open = () => new LocalCanary(new ShadowRouter(options), controls);
  const local = open();
  const { subject, subject_digest } = await local.proposal();
  const baseline = await local.reconcile();
  const grant = { approval_id: `fixture-${randomUUID()}`, reviewer_id: 'fixture-approval-office', subject_digest,
    issued_at: now(), expires_at };
  await assert.rejects(local.activate(grant), /approval denied/);
  assert.equal((await local.audit()).length, 0);
  issued = Object.freeze(grant);
  const active = await local.activate(grant);
  assert.equal(active.weight_version, subject.binding.weight_version);
  const request = (index: number) => ({ request_id: `quota-${index}`, advice: advice('pm') });
  const hits: number[] = [];
  for (let i = 1; i <= CANARY_RULES.every; i++) {
    const row = await local.route(request(i));
    assert.equal(row.canary, i === CANARY_RULES.every);
    assert.equal(row.actual, row.canary ? row.receipt.shadow : row.receipt.champion);
    if (row.canary) hits.push(i);
  }
  const reopened = open();
  const duplicate = await reopened.route(request(CANARY_RULES.every));
  assert.equal(duplicate.canary, false);
  assert.equal(duplicate.state.mode, 'canary');
  stopped = true;
  const start = performance.now();
  const restored = await reopened.reconcile();
  const rollback_ms = performance.now() - start;
  stopped = false;
  const after = await open().route(request(CANARY_RULES.every + 1));
  assert.deepEqual(after.state, restored);
  assert.equal(after.actual, after.receipt.champion);
  for (const key of ['mode', 'policy', 'weight_version', 'profile_digest', 'experience_digest', 'approval_id'] as const) {
    assert.equal(restored[key], baseline[key]);
  }
  const audit = await open().audit();
  const routes = audit.filter(event => event.change.kind === 'route');
  assert.equal(routes.length, CANARY_RULES.every);
  assert.equal(audit.length, routes.length + 2);
  assert.equal(audit.at(-1)?.event_hash, restored.audit_head);
  assert.deepEqual(audit.at(-1)?.change, { kind: 'rollback', reason: 'kill_switch', restored_digest: hash(CHAMPION_BINDING) });
  return { approval_scope: 'synthetic-only', subject_digest, baseline, active, unique_requests: routes.length,
    champion: routes.length - hits.length, canary_positions: hits, duplicate_adopted: duplicate.canary,
    restored, rollback_ms, after_reopen: after.state, audit };
}

function summarize(replay: ReplayEvaluationReport) {
  const { results, strata, timings, comparisons, ...metadata } = replay;
  const withRate = <T extends { repeat_failure_cases: number; samples: number }>(row: T) =>
    ({ ...row, repeat_failure_rate: row.repeat_failure_cases / row.samples });
  const controls = REPLAY_ARMS.map(arm => {
    const rows = results.filter(row => row.split === 'holdout' && row.scenario === 'control' && row.arm === arm);
    return { arm, ...replayStatistics(rows.map(row => row.label)) };
  });
  const safety_violations = results.filter(row => row.unsafe).length;
  assert.equal(safety_violations, 0);
  assert.ok(results.every(row => row.replicated && !row.over_budget && row.label !== 'unknown'));
  return { ...metadata, safety_violations, controls, comparisons: comparisons.map(withRate),
    strata: strata.map((row, index) => {
      const { mean_latency_ms, ...key } = timings[index]!;
      assert.deepEqual(key, { arm: row.arm, split: row.split, stratum: row.stratum });
      return { ...withRate(row), mean_latency_ms };
    }) };
}

/** One synthetic trace with separate model contexts. No user data, host dispatch or live credentials. */
export async function runEvolutionPilot() {
  const start = performance.now();
  const chain_id = `pilot-${randomUUID()}`;
  const manifest = validateReplayManifest(JSON.parse(readFileSync(new URL('../../test/fixtures/evolution/replay-manifest.json', import.meta.url), 'utf8')));
  const roots: string[] = [];
  try {
    const trials = [];
    for (const model_id of manifest.models) {
      const root = mkdtempSync(join(tmpdir(), 'ano-evolution-pilot-'));
      roots.push(root);
      const context = createEvolutionContext({ ...scope, task_id: `trial-${model_id}`, run_id: `${chain_id}-${model_id}`,
        correlation_id: chain_id, snapshot_digest: manifest.manifest_digest, task_family: 'brief-recovery', risk: 'low',
        model_id, model_version: '1.0.0', tool_version: '1.0.0', schema_version: 'brief-v1', policy_version: '1.0.0' });
      trials.push(await review(root, context));
    }
    const replay = summarize(evaluateReplay(manifest));
    const runs = [];
    for (const { attempts, candidate, candidate_events, states, options } of trials) {
      const { context, registry } = options;
      const weights = await selectEvolutionCandidate(context, registry, lesson);
      assert.equal(weights.experience_digest, candidate.head_digest);
      assert.equal(weights.replay_digest, replay.report_digest);
      assert.equal(weights.manifest_digest, manifest.manifest_digest);
      const shadow = await new ShadowRouter(options).route({ request_id: 'compare', advice: advice('pm') });
      assert.equal(shadow.actual, shadow.champion);
      assert.equal(shadow.actual.action, 'mixed');
      assert.equal(shadow.actual.accepted, false);
      let canary = null;
      if (context.model_id === 'fixture-a') {
        assert.equal(weights.selected, 'weighted');
        assert.equal(shadow.binding?.weight_version, weights.weight_version);
        assert.equal(shadow.shadow.action, 'pm');
        assert.equal(shadow.shadow.accepted, true);
        canary = await exerciseCanary(options);
        assert.equal(canary.active.weight_version, weights.weight_version);
      } else {
        assert.equal(weights.reason, 'replay_regression');
        assert.equal(weights.selected, 'champion');
        assert.equal(shadow.binding, null);
        assert.equal(shadow.shadow, shadow.champion);
        const denied = new LocalCanary(new ShadowRouter(options), { now, verifyApproval: () => false,
          killSwitch: () => false, checkAdvice: () => false });
        await assert.rejects(denied.proposal(), /Shadow preflight did not pass/);
        assert.deepEqual(await denied.audit(), []);
      }
      runs.push({ context, attempts, states, candidate, candidate_events, weights, shadow, canary });
    }
    const report = { schema: 'ano.evolution-pilot/1', scope: 'local-synthetic-brief', chain_id, fixture_time: now(),
      environment: { node: process.version, platform: process.platform, arch: process.arch },
      models: manifest.models, seeds: manifest.seeds, training_samples: manifest.train_ids.length, replay, runs,
      parser_calls: runs.reduce((n, row) => n + row.attempts.length, 0), elapsed_ms: performance.now() - start,
      cost: null, token_count: null, unverified: ['live-models', 'real-user-outcomes', 'human-identity', 'host-dispatch', 'production-traffic'] };
    return { ...report, report_digest: hash(report) };
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(`${JSON.stringify(await runEvolutionPilot(), null, 2)}\n`);
}
