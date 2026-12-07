import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertFiniteBudget,
  assertPlanContract,
  comparePlanVersions,
  diffPlans,
  isPlanChangeAccepted,
  planDigest,
  reviewPlanChange,
  validatePlanContract,
  type PlanContract,
  type PlanRuntime,
} from '../../src/orchestration/plan-contract.ts';

/** Minimal valid single-node plan; overrides drive each violation case. */
function node(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'T-1',
    objective: 'Implement the feature described by the milestone',
    inputs: [],
    deliverables: ['feature-flag-on'],
    owned_files: ['src/feature.ts'],
    interfaces: ['FeaturePort'],
    acceptance: [{ command: 'npm test -- feature', expected: 'exit 0', evidence: 'test-report.json' }],
    dependencies: [],
    owner: 'engineer',
    budget: { max_duration_ms: 3600_000, basis: 'one hour per node' },
    ...overrides,
  };
}

function plan(nodes: Record<string, unknown>[] = [node()], version = 1): Record<string, unknown> {
  return {
    schema: 'ano.plan-contract/1',
    version,
    milestone: 'M28',
    description: 'Versioned DAG plan contract test plan',
    author: 'test-author',
    nodes: Object.fromEntries(nodes.map(entry => [String(entry.id), entry])),
  };
}

function contract(overrides: Record<string, unknown> = {}, nodes: Record<string, unknown>[] = [node()]): PlanContract {
  return validatePlanContract(plan(nodes, typeof overrides.version === 'number' ? overrides.version : 1)) as PlanContract;
}

function twoNodePlan(): { old: PlanContract; new: PlanContract } {
  const build = (version: number, secondNode: Record<string, unknown>): PlanContract =>
    validatePlanContract(plan([
      node({ id: 'T-1', deliverables: ['spec-done'], dependencies: [] }),
      node({
        id: 'T-2',
        objective: 'Build on the spec',
        inputs: ['spec-done'],
        deliverables: ['feature-flag-on'],
        dependencies: ['T-1'],
        ...secondNode,
      }),
    ], version)) as PlanContract;
  return { old: build(1, {}), new: build(2, {}) };
}

test('valid plan validates and digests canonically', () => {
  const first = contract();
  const reordered = validatePlanContract({
    ...plan(),
    nodes: { 'T-1': node() },
  }) as PlanContract;
  assert.equal(planDigest(first), planDigest(reordered));
  assert.match(planDigest(first), /^[a-f0-9]{64}$/u);
  assertPlanContract(first);
  assertFiniteBudget(first.nodes['T-1']!.budget);
});

test('dependency cycle is rejected', () => {
  const cyclic = plan([
    node({ id: 'T-1', dependencies: ['T-2'] }),
    node({ id: 'T-2', dependencies: ['T-1'] }),
  ]);
  assert.throws(() => validatePlanContract(cyclic), /Dependency cycle includes/u);
});

test('self dependency is rejected', () => {
  assert.throws(() => validatePlanContract(plan([node({ dependencies: ['T-1'] })])), /depends on itself/u);
});

test('hidden dependency on unknown node is rejected', () => {
  const hidden = plan([node({ id: 'T-1', dependencies: ['T-ghost'] })]);
  assert.throws(() => validatePlanContract(hidden), /unknown node T-ghost/u);
});

test('unknown input reference is rejected', () => {
  const danglingInput = plan([node({ inputs: ['ghost-deliverable'] })]);
  assert.throws(() => validatePlanContract(danglingInput), /unknown input ghost-deliverable/u);
});

test('node without owned files is rejected', () => {
  assert.throws(() => validatePlanContract(plan([node({ owned_files: [] })])), /owns no files/u);
});

test('node without machine-checkable acceptance is rejected', () => {
  assert.throws(() => validatePlanContract(plan([node({ acceptance: [] })])), /acceptance/u);
});

test('unbounded budget is rejected even with unlimited concurrency', () => {
  assert.throws(
    () => validatePlanContract(plan([node({ budget: { basis: 'whatever', max_duration_ms: null, max_tokens: null, max_cost_minor_units: null, max_attempts: null } })])),
    /no numeric bound/u,
  );
  assert.throws(() => assertFiniteBudget({ basis: 'x', max_tokens: null, max_duration_ms: null, max_cost_minor_units: null, max_attempts: null }), /no numeric bound/u);
});

test('non-finite budget values are rejected by the schema', () => {
  assert.throws(
    () => validatePlanContract(plan([node({ budget: { max_duration_ms: Number.POSITIVE_INFINITY, basis: 'x' } })])),
    /Invalid plan contract/u,
  );
});

test('diff detects removed, added, altered and dependency changes', () => {
  const { old, new: newer } = twoNodePlan();
  const withAltered = validatePlanContract({
    ...plan([
      node({ id: 'T-1', deliverables: ['spec-done'] }),
      node({ id: 'T-2', objective: 'Changed objective', inputs: ['spec-done'], dependencies: ['T-1'] }),
      node({ id: 'T-3', objective: 'New node', inputs: ['feature-flag-on'], deliverables: ['release'], dependencies: ['T-2'] }),
    ], 3),
  }) as PlanContract;
  const change = diffPlans(old, withAltered);
  assert.deepEqual(change.added, ['T-3']);
  assert.deepEqual(change.altered, ['T-2']);
  assert.deepEqual(change.dependency_changed, []);
  assert.deepEqual(change.removed, []);
});

test('dependency edge change alone is reported', () => {
  const { old } = twoNodePlan();
  const dependencyShift = validatePlanContract({
    ...plan([
      node({ id: 'T-1', deliverables: ['spec-done'] }),
      node({ id: 'T-2', inputs: ['spec-done'], dependencies: ['T-1', 'T-3'] }),
      node({ id: 'T-3', objective: 'Parallel track', inputs: ['spec-done'], deliverables: ['extra'], dependencies: ['T-1'] }),
    ], 2),
  }) as PlanContract;
  const change = diffPlans(old, dependencyShift);
  assert.deepEqual(change.dependency_changed, ['T-2']);
  assert.deepEqual(change.altered, ['T-2']);
  assert.deepEqual(change.added, ['T-3']);
  assert.deepEqual(change.removed, []);
});

test('version regression is rejected', () => {
  const { old, new: newer } = twoNodePlan();
  const regression = validatePlanContract({
    ...plan([
      node({ id: 'T-1', deliverables: ['spec-done'] }),
      node({ id: 'T-2', inputs: ['spec-done'], dependencies: ['T-1'] }),
    ], 0),
  }) as PlanContract;
  const review = reviewPlanChange(newer, regression);
  assert.equal(review.relation, 'regression');
  assert.ok(review.rejections.some(rejection => /Version regressed/u.test(rejection)));
});

test('bump without explicit reason is rejected', () => {
  const { old, new: newer } = twoNodePlan();
  const noReason = validatePlanContract({ ...plan([node({ id: 'T-1', deliverables: ['spec-done'] }), node({ id: 'T-2', inputs: ['spec-done'], dependencies: ['T-1'] })], 2) }) as PlanContract;
  const review = reviewPlanChange(old, noReason);
  assert.equal(review.relation, 'bump');
  assert.ok(review.rejections.some(rejection => /explicit reason/u.test(rejection)));
});

test('bump without explicit author is rejected', () => {
  const { old, new: newer } = twoNodePlan();
  const noAuthor = validatePlanContract({
    ...plan([node({ id: 'T-1', deliverables: ['spec-done'] }), node({ id: 'T-2', inputs: ['spec-done'], dependencies: ['T-1'] })], 2),
  }) as PlanContract;
  delete noAuthor.change_author;
  const review = reviewPlanChange(old, noAuthor);
  assert.ok(review.rejections.some(rejection => /explicit author/u.test(rejection)));
});

test('authorized bump with reason and author is accepted', () => {
  const { old, new: newer } = twoNodePlan();
  newer.change_reason = 'Split T-2 acceptance into two commands';
  newer.change_author = 'reviewer';
  const review = reviewPlanChange(old, newer);
  assert.equal(review.relation, 'bump');
  assert.deepEqual(review.rejections, []);
  assert.equal(review.reason, 'Split T-2 acceptance into two commands');
  assert.equal(review.author, 'reviewer');
  assert.equal(review.digest, planDigest(newer));
});

test('unauthorized silent expansion is rejected', () => {
  const { old, new: newer } = twoNodePlan();
  const expanded = validatePlanContract({
    ...plan([
      node({ id: 'T-1', deliverables: ['spec-done'] }),
      node({ id: 'T-2', inputs: ['spec-done'], dependencies: ['T-1'] }),
      node({ id: 'T-9', objective: 'Quietly added scope', inputs: ['feature-flag-on'], deliverables: ['scope'], dependencies: ['T-2'] }),
    ], 2),
  }) as PlanContract;
  const review = reviewPlanChange(old, expanded);
  assert.ok(review.rejections.some(rejection => /Unauthorized silent expansion/u.test(rejection)));
  assert.ok(review.rejections.some(rejection => /T-9 is not authorized/u.test(rejection)));
});

test('authorized addition is accepted', () => {
  const { old, new: newer } = twoNodePlan();
  const expanded = validatePlanContract({
    ...plan([
      node({ id: 'T-1', deliverables: ['spec-done'] }),
      node({ id: 'T-2', objective: 'Build on the spec', inputs: ['spec-done'], dependencies: ['T-1'] }),
      node({ id: 'T-9', objective: 'Approved scope', inputs: ['feature-flag-on'], deliverables: ['scope'], dependencies: ['T-2'] }),
    ], 2),
  }) as PlanContract;
  expanded.change_reason = 'Registered new scope node';
  expanded.change_author = 'reviewer';
  const review = reviewPlanChange(old, expanded, { authorized: new Set(['T-9']) });
  assert.deepEqual(review.rejections, []);
});

test('same-version content change without authorization is rejected', () => {
  const { old, new: newer } = twoNodePlan();
  const sameVersion = validatePlanContract({
    ...plan([
      node({ id: 'T-1', deliverables: ['spec-done'] }),
      node({ id: 'T-2', objective: 'Silently rewrote objective', inputs: ['spec-done'], dependencies: ['T-1'] }),
    ], 1),
  }) as PlanContract;
  sameVersion.change_reason = 'silent';
  sameVersion.change_author = 'reviewer';
  const review = reviewPlanChange(old, sameVersion);
  assert.equal(review.relation, 'same');
  assert.ok(review.rejections.some(rejection => /T-2 is not authorized/u.test(rejection)));
});

test('running node mutation is rejected', () => {
  const { old, new: newer } = twoNodePlan();
  const tampered = validatePlanContract({
    ...plan([
      node({ id: 'T-1', deliverables: ['spec-done'] }),
      node({ id: 'T-2', objective: 'Altered while running', inputs: ['spec-done'], dependencies: ['T-1'] }),
    ], 2),
  }) as PlanContract;
  tampered.change_reason = 'revision';
  tampered.change_author = 'reviewer';
  const runtime: PlanRuntime = { states: { 'T-1': 'done', 'T-2': 'running' } };
  const review = reviewPlanChange(old, tampered, { runtime });
  assert.ok(review.rejections.some(rejection => /Running node T-2 was altered/u.test(rejection)));
});

test('hidden dependency added to a running node is rejected', () => {
  const { old } = twoNodePlan();
  const widened = validatePlanContract({
    ...plan([
      node({ id: 'T-1', deliverables: ['spec-done'] }),
      node({ id: 'T-2', inputs: ['spec-done'], dependencies: ['T-1', 'T-9'] }),
      node({ id: 'T-9', objective: 'Hidden dependency', inputs: ['spec-done'], deliverables: ['extra'], dependencies: ['T-1'] }),
    ], 2),
  }) as PlanContract;
  widened.change_reason = 'added input';
  widened.change_author = 'reviewer';
  const runtime: PlanRuntime = { states: { 'T-1': 'done', 'T-2': 'running' } };
  const review = reviewPlanChange(old, widened, { runtime });
  assert.ok(review.rejections.some(rejection => /Running node T-2 gained or lost dependencies/u.test(rejection)));
});

test('altering a node a running node depends on is rejected', () => {
  const { old, new: newer } = twoNodePlan();
  const upstream = validatePlanContract({
    ...plan([
      node({ id: 'T-1', objective: 'Altered spec', deliverables: ['spec-done'] }),
      node({ id: 'T-2', inputs: ['spec-done'], dependencies: ['T-1'] }),
    ], 2),
  }) as PlanContract;
  upstream.change_reason = 'spec clarification';
  upstream.change_author = 'reviewer';
  const runtime: PlanRuntime = { states: { 'T-1': 'done', 'T-2': 'running' } };
  const review = reviewPlanChange(old, upstream, { runtime });
  assert.ok(review.rejections.some(rejection => /depends on altered or removed node T-1/u.test(rejection)));
});

test('removing a node a running node depends on is rejected', () => {
  const { old } = twoNodePlan();
  const pruned = validatePlanContract({
    ...plan([
      node({ id: 'T-2', objective: 'Orphaned', inputs: [], deliverables: ['orphan'], dependencies: [] }),
    ], 2),
  }) as PlanContract;
  pruned.change_reason = 'cleanup';
  pruned.change_author = 'reviewer';
  const runtime: PlanRuntime = { states: { 'T-2': 'running' } };
  const review = reviewPlanChange(old, pruned, { runtime });
  assert.ok(review.rejections.some(rejection => /depends on removed node T-1/u.test(rejection)));
});

test('input producer must be declared as a dependency (hidden edge rejected)', () => {
  const hiddenEdge = plan([
    node({ id: 'T-1', deliverables: ['spec-done'] }),
    node({ id: 'T-2', inputs: ['spec-done'], dependencies: [] }),
  ]);
  assert.throws(() => validatePlanContract(hiddenEdge), /without declaring it as a dependency/u);
});

test('input whose producer is declared as a dependency is accepted', () => {
  const declared = plan([
    node({ id: 'T-1', deliverables: ['spec-done'] }),
    node({ id: 'T-2', inputs: ['spec-done'], dependencies: ['T-1'] }),
  ]);
  assert.doesNotThrow(() => validatePlanContract(declared));
});

test('hidden input edge smuggled on a bump is rejected', () => {
  const { old, new: newer } = twoNodePlan();
  const smuggled = {
    ...plan([
      node({ id: 'T-1', deliverables: ['spec-done'] }),
      node({ id: 'T-2', objective: 'Build on the spec', inputs: ['spec-done'], dependencies: ['T-1'] }),
      node({ id: 'T-9', objective: 'Undocumented consumer', inputs: ['feature-flag-on'], deliverables: ['extra'], dependencies: [] }),
    ], 2),
  };
  smuggled.change_reason = 'add node';
  smuggled.change_author = 'reviewer';
  const review = reviewPlanChange(old, smuggled as unknown as PlanContract, { authorized: new Set(['T-9']) });
  assert.ok(review.rejections.some(rejection => /without declaring it as a dependency/u.test(rejection)));
});

test('same-version content mutation is rejected even when authorized', () => {
  const { old, new: newer } = twoNodePlan();
  const sameVersion = validatePlanContract({
    ...plan([
      node({ id: 'T-1', deliverables: ['spec-done'] }),
      node({ id: 'T-2', objective: 'Rewritten at the same version', inputs: ['spec-done'], dependencies: ['T-1'] }),
    ], 1),
  }) as PlanContract;
  sameVersion.change_reason = 'cosmetic';
  sameVersion.change_author = 'reviewer';
  const review = reviewPlanChange(old, sameVersion, { authorized: new Set(['T-2']) });
  assert.equal(review.relation, 'same');
  assert.ok(review.rejections.some(rejection => /without a version bump/u.test(rejection)));
});

test('same-version dependency mutation is rejected even when authorized', () => {
  const { old } = twoNodePlan();
  const sameVersion = validatePlanContract({
    ...plan([
      node({ id: 'T-1', deliverables: ['spec-done'] }),
      node({ id: 'T-2', objective: 'Build on the spec', inputs: [], deliverables: ['feature-flag-on'], dependencies: [] }),
    ], 1),
  }) as PlanContract;
  const review = reviewPlanChange(old, sameVersion, { authorized: new Set(['T-2']) });
  assert.ok(review.rejections.some(rejection => /without a version bump/u.test(rejection)));
});

test('same-version plan with no content change is still accepted', () => {
  const { old, new: newer } = twoNodePlan();
  const identical = validatePlanContract({
    ...plan([
      node({ id: 'T-1', deliverables: ['spec-done'] }),
      node({ id: 'T-2', objective: 'Build on the spec', inputs: ['spec-done'], dependencies: ['T-1'] }),
    ], 1),
  }) as PlanContract;
  const review = reviewPlanChange(old, identical);
  assert.deepEqual(review.rejections, []);
  assert.equal(review.relation, 'same');
  assert.deepEqual(review.change, { removed: [], added: [], altered: [], dependency_changed: [], dangling_removed: [], dangling_added: [] });
});

test('node record key must match the node id', () => {
  const mismatched = {
    schema: 'ano.plan-contract/1',
    version: 1,
    milestone: 'M28',
    description: 'Plan with a mismatched key',
    author: 'test-author',
    nodes: { 'T-9': { ...node({ id: 'T-1' }) } },
  };
  assert.throws(() => validatePlanContract(mismatched), /record key T-9 does not match node id T-1/u);
});

test('a budget with a negative or infinite bound smuggled past the schema is rejected', () => {
  for (const value of [-1, Number.POSITIVE_INFINITY, Number.NaN]) {
    assert.throws(
      () => assertFiniteBudget({ basis: 'x', max_tokens: value as number }),
      /budget-invalid/u,
      `bound ${String(value)} must be rejected`,
    );
  }
  assert.doesNotThrow(() => assertFiniteBudget({ basis: 'x', max_tokens: 0 }), 'a zero bound is finite');
});

test('diff ignores node key order (canonical comparison)', () => {
  const { old } = twoNodePlan();
  // Identical content to T-2 with the record keys written in reverse order;
  // a JSON.stringify diff would report a phantom alteration.
  const reordered = validatePlanContract({
    ...plan([
      node({ id: 'T-1', deliverables: ['spec-done'] }),
      {
        budget: { basis: 'one hour per node', max_duration_ms: 3600_000 },
        owner: 'engineer',
        dependencies: ['T-1'],
        acceptance: [{ command: 'npm test -- feature', expected: 'exit 0', evidence: 'test-report.json' }],
        interfaces: ['FeaturePort'],
        owned_files: ['src/feature.ts'],
        deliverables: ['feature-flag-on'],
        inputs: ['spec-done'],
        objective: 'Build on the spec',
        id: 'T-2',
      },
    ], 1),
  }) as PlanContract;
  const change = diffPlans(old, reordered);
  assert.deepEqual(change.altered, [], `key reordering must not alter the node: ${JSON.stringify(change)}`);
  assert.deepEqual(change.dependency_changed, []);
  assert.deepEqual(change.removed, []);
  assert.deepEqual(change.added, []);
});

test('a same-version change envelope never leaks into the review', () => {
  const { old } = twoNodePlan();
  const sameVersion = validatePlanContract({
    ...plan([
      node({ id: 'T-1', deliverables: ['spec-done'] }),
      node({ id: 'T-2', objective: 'Build on the spec', inputs: ['spec-done'], dependencies: ['T-1'] }),
    ], 1),
  }) as PlanContract;
  sameVersion.change_reason = 'cosmetic';
  sameVersion.change_author = 'reviewer';
  const review = reviewPlanChange(old, sameVersion);
  assert.equal(review.relation, 'same');
  assert.equal(review.reason, null, 'reason must not leak on a non-bump review');
  assert.equal(review.author, null, 'author must not leak on a non-bump review');
});

test('plan boundaries are enforced: id length, string length, list size', () => {
  assert.throws(() => validatePlanContract(plan([node({ id: 'x'.repeat(129) })])), /Invalid plan contract/u, 'id over 128 chars');
  assert.throws(() => validatePlanContract(plan([node({ objective: 'x'.repeat(4001) })])), /Invalid plan contract/u, 'objective over 4000 chars');
  assert.throws(() => validatePlanContract(plan([node({ inputs: Array.from({ length: 257 }, (_, i) => `i-${i}`) })])), /Invalid plan contract/u, 'over 256 inputs');
  assert.throws(() => validatePlanContract(plan([node({ acceptance: Array.from({ length: 17 }, () => ({ command: 'c', expected: 'e', evidence: 'f' })) })])), /Invalid plan contract/u, 'over 16 acceptance conditions');
  assert.throws(() => validatePlanContract({ ...plan(), milestone: 'x'.repeat(129) }), /Invalid plan contract/u, 'milestone over 128 chars');
  assert.doesNotThrow(() => validatePlanContract(plan([node({ id: 'x'.repeat(128), objective: 'x'.repeat(4000) })])), 'bounds are inclusive');
});

test('comparePlanVersions maps relations', () => {
  assert.equal(comparePlanVersions(1, 2), 'bump');
  assert.equal(comparePlanVersions(2, 2), 'same');
  assert.equal(comparePlanVersions(2, 1), 'regression');
});

test('bump that smuggles a cycle into the new plan is rejected', () => {
  const { old, new: newer } = twoNodePlan();
  const raw = plan([
    node({ id: 'T-1', deliverables: ['spec-done'] }),
    node({ id: 'T-2', objective: 'Build on the spec', inputs: ['spec-done'], dependencies: ['T-1'] }),
    node({ id: 'T-3', dependencies: ['T-4'] }),
    node({ id: 'T-4', dependencies: ['T-3'] }),
  ], 3);
  (raw as Record<string, unknown>).change_reason = 'add parallel track';
  (raw as Record<string, unknown>).change_author = 'reviewer';
  const cyclic = raw as unknown as PlanContract;
  const review = reviewPlanChange(old, cyclic, { authorized: new Set(['T-3', 'T-4']) });
  assert.ok(review.rejections.some(rejection => /Dependency cycle/u.test(rejection)));
});

test('isPlanChangeAccepted mirrors an empty rejection list', () => {
  const { old, new: newer } = twoNodePlan();
  newer.change_reason = 'Split T-2 acceptance into two commands';
  newer.change_author = 'reviewer';
  const accepted = reviewPlanChange(old, newer);
  assert.equal(isPlanChangeAccepted(accepted), true);
  const rejected = reviewPlanChange(old, {
    ...newer,
    nodes: {
      'T-1': newer.nodes['T-1'],
      'T-2': { ...newer.nodes['T-2'], objective: 'Altered while running' },
    },
  } as PlanContract, { runtime: { states: { 'T-1': 'done', 'T-2': 'running' } } });
  assert.equal(isPlanChangeAccepted(rejected), false);
});

test('a reviewed contract carries no rejection codes of its own', () => {
  const { old, new: newer } = twoNodePlan();
  newer.change_reason = 'split acceptance';
  newer.change_author = 'reviewer';
  const before = Object.keys(newer);
  const review = reviewPlanChange(old, newer, { authorized: new Set(['T-2']) });
  assert.equal(review.rejections.length, 0);
  assert.deepEqual(Object.keys(newer), before, 'reviewing must not attach rejection codes or any other field to the contract');
  assert.equal((newer as unknown as Record<string, unknown>).rejections, undefined);
  assert.equal((newer as unknown as Record<string, unknown>).review, undefined);
});

test('plan versions must be non-negative integers, not merely finite', () => {
  for (const version of [-1, 1.5, Number.NaN, '2' as unknown as number, null as unknown as number]) {
    assert.throws(
      () => validatePlanContract({ ...plan([node()], version) }),
      (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'plan-invalid',
      `version ${String(version)} must be rejected`,
    );
  }
  assert.doesNotThrow(() => validatePlanContract({ ...plan([node()], 0) }), 'version 0 is a valid first version');
});

test('a fractional version handed to review is rejected, not silently bumped', () => {
  const { old, new: newer } = twoNodePlan();
  newer.change_reason = 'bump';
  newer.change_author = 'reviewer';
  assert.equal(reviewPlanChange(old, newer).relation, 'bump');
  // A contract that bypassed validation must still be refused by the review:
  // version monotonicity is checked on integers, not on raw numbers.
  const fractional = {
    ...newer,
    version: 2.5,
  } as unknown as PlanContract;
  assert.throws(() => reviewPlanChange(old, fractional), /plan-invalid/u);
});

test('a runtime state for an unknown node is rejected as noise', () => {
  const { old, new: newer } = twoNodePlan();
  newer.change_reason = 'bump';
  newer.change_author = 'reviewer';
  const review = reviewPlanChange(old, newer, {
    runtime: { states: { 'T-1': 'done', 'T-2': 'running', 'T-ghost': 'running' } },
  });
  assert.equal(isPlanChangeAccepted(review), false);
  assert.ok(
    review.rejections.some((rejection) => /Runtime state references unknown node T-ghost/u.test(rejection)),
    `expected the unknown-node rejection, got: ${review.rejections.join(' | ')}`,
  );
});
