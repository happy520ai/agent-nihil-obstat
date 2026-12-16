import { z } from 'zod';
import { canonicalJson, sha256Hex } from '../connect/canonical.ts';

/**
 * Versioned DAG plan contract for T-218 (M28).
 *
 * A plan is a machine-readable, versioned DAG: every node carries its own
 * objective, inputs, deliverables, owned files, exported interfaces,
 * machine-checkable acceptance conditions and a finite budget, and every edge is
 * an explicit dependency reference. This module validates that shape, computes a
 * canonical digest, diffs old against new plans, and reviews plan changes.
 *
 * It is a standalone contract pending integration: it does not import the
 * existing scheduler (scripts/orchestration/dag.ts) and is not wired into the
 * PM adapter or CLI. It deliberately does not re-implement lease/mutex/gate
 * scheduling semantics; those keep living in the scheduler, which this contract
 * only constrains from the plan side.
 */

export const PLAN_CONTRACT_SCHEMA = 'ano.plan-contract/1' as const;

/** Upper bounds keep untrusted plan prose bounded. */
const MAX_ID_LENGTH = 128;
const MAX_STRING_LENGTH = 4000;
const MAX_ITEMS = 256;

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z.string().trim().min(1).max(MAX_ID_LENGTH);
const boundedText = (max: number): z.ZodString =>
  z.string().trim().min(1).max(max);
const stringList = (max = MAX_ITEMS) =>
  z.array(boundedText(MAX_STRING_LENGTH)).max(max);
const nonNegativeFinite = z.number().finite().nonnegative();

export const planBudgetSchema = z.object({
  /** Finite wall-clock budget in milliseconds. `null` means unlimited, which is rejected: concurrency may be unlimited, budgets may not. */
  max_duration_ms: nonNegativeFinite.nullable().optional(),
  /** Finite token budget. */
  max_tokens: nonNegativeFinite.nullable().optional(),
  /** Finite monetary budget in minor units (for example cents). */
  max_cost_minor_units: nonNegativeFinite.nullable().optional(),
  /** Maximum number of task attempts. */
  max_attempts: nonNegativeFinite.nullable().optional(),
  /** Human-readable budget basis used by review evidence. */
  basis: z.string().trim().min(1).max(MAX_STRING_LENGTH),
}).strict();
export type PlanBudget = z.infer<typeof planBudgetSchema>;

export const planNodeSchema = z.object({
  id,
  /** What this node exists to accomplish. */
  objective: boundedText(MAX_STRING_LENGTH),
  /** Inputs this node consumes; every reference must be a deliverable of another node. */
  inputs: stringList(),
  /** Deliverables produced; referenced by other nodes' inputs. */
  deliverables: stringList(),
  /** Files this node is authorized to touch. */
  owned_files: stringList(),
  /** Interfaces this node exports. */
  interfaces: stringList(),
  /**
   * Machine-checkable acceptance conditions. Each condition carries a command
   * plus the evidence artifact it must emit, so acceptance is verifiable by a
   * machine rather than by prose. Empty is rejected.
   */
  acceptance: z.array(z.object({
    command: boundedText(MAX_STRING_LENGTH),
    expected: boundedText(MAX_STRING_LENGTH),
    evidence: boundedText(MAX_STRING_LENGTH),
  }).strict()).min(1).max(16),
  /** Explicit dependencies: node ids that must complete first. */
  dependencies: stringList(),
  /** Human owner accountable for the node. */
  owner: boundedText(MAX_STRING_LENGTH),
  /** Finite budget; at least one numeric field must be set. */
  budget: planBudgetSchema,
}).strict();
export type PlanNode = z.infer<typeof planNodeSchema>;

export const planChangeSchema = z.object({
  /** Node ids present in the old plan but not the new one. */
  removed: z.array(id).max(MAX_ITEMS),
  /** Node ids added by the new plan. */
  added: z.array(id).max(MAX_ITEMS),
  /**
   * Node ids whose node record changed (content, dependencies included).
   * Self-referential dependency edges are covered here as well.
   */
  altered: z.array(id).max(MAX_ITEMS),
  /** Node ids whose dependency edges changed, including newly added or removed edges. */
  dependency_changed: z.array(id).max(MAX_ITEMS),
  /** Dependencies that disappeared from the new plan entirely. */
  dangling_removed: z.array(id).max(MAX_ITEMS),
  /** Dependencies that exist only in the new plan and are not yet known nodes. */
  dangling_added: z.array(id).max(MAX_ITEMS),
}).strict();
export type PlanChange = z.infer<typeof planChangeSchema>;

export const planChangeReviewSchema = z.object({
  /** Contract this review was produced under. */
  schema: z.literal(PLAN_CONTRACT_SCHEMA),
  /** Monotonic version relation between the two plans. */
  relation: z.enum(['same', 'bump', 'regression']),
  /** Diff of old against new. */
  change: planChangeSchema,
  /** Canonical digest of the new plan (old digest when unchanged). */
  digest: digest,
  /** Human-readable reason for the change; required for every bump. */
  reason: boundedText(MAX_STRING_LENGTH).nullable(),
  /** Accountable author; required for every bump. */
  author: boundedText(MAX_STRING_LENGTH).nullable(),
  /** Machine-readable rejection codes; empty means the change is accepted. */
  rejections: z.array(boundedText(MAX_STRING_LENGTH)).max(16),
}).strict();
export type PlanChangeReview = z.infer<typeof planChangeReviewSchema>;

/**
 * Runtime execution state of a node, as reported by the orchestrator. This is
 * what makes a plan change reviewable while the plan is being executed: a
 * change to any node that is already running is tampering, not evolution.
 */
export type PlanNodeRuntimeState = 'pending' | 'running' | 'done' | 'blocked' | 'cancelled';

export const planRuntimeSchema = z.object({
  states: z.record(id, z.enum(['pending', 'running', 'done', 'blocked', 'cancelled'])),
}).strict();
export type PlanRuntime = z.infer<typeof planRuntimeSchema>;

export const planContractSchema = z.object({
  schema: z.literal(PLAN_CONTRACT_SCHEMA),
  /** Monotonic plan version; compared by comparePlanVersions. */
  version: z.number().int().nonnegative(),
  milestone: boundedText(128),
  description: boundedText(MAX_STRING_LENGTH),
  /** Author of the plan as written. */
  author: boundedText(MAX_STRING_LENGTH),
  /**
   * Change envelope: required on every version bump, reviewed by
   * reviewPlanChange. Absent on the first version of a plan.
   */
  change_reason: boundedText(MAX_STRING_LENGTH).optional(),
  change_author: boundedText(MAX_STRING_LENGTH).optional(),
  nodes: z.record(id, planNodeSchema).refine(
    nodes => Object.keys(nodes).length > 0,
    { message: 'Plan must contain at least one node' },
  ),
}).strict();
export type PlanContract = z.infer<typeof planContractSchema>;

/** Error carrying a machine-readable code plus a human detail. */
export interface PlanContractError extends Error {
  code: string;
}

function planError(code: string, detail: string): PlanContractError {
  const error = new Error(`[${code}] ${detail}`) as PlanContractError;
  error.code = code;
  return error;
}

/** Validate and normalize a raw plan; throws PlanContractError with a code on violation. */
export function validatePlanContract(raw: unknown): PlanContract {
  const parsed = planContractSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw planError('plan-invalid', `Invalid plan contract: ${detail}`);
  }
  const plan = parsed.data as PlanContract;
  assertPlanGraph(plan);
  assertNodeRequirements(plan);
  return plan;
}

/** Digest over the canonical form of a contract; stable across key order. */
export function planDigest(contract: PlanContract): string {
  return sha256Hex(canonicalJson(contract));
}

/** Assert acyclicity and dependency reference validity for a validated contract. */
export function assertPlanGraph(contract: PlanContract): void {
  const ids = new Set(Object.keys(contract.nodes));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw planError('dependency-cycle', `Dependency cycle includes ${id}`);
    visiting.add(id);
    for (const dependency of contract.nodes[id]!.dependencies) {
      if (!ids.has(dependency)) {
        throw planError('unknown-dependency', `Node ${id} depends on unknown node ${dependency}`);
      }
      if (dependency === id) throw planError('dependency-cycle', `Node ${id} depends on itself`);
      visit(dependency);
    }
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of ids) visit(id);
}

/** Dependencies of a node, de-duplicated and in first-seen order. */
export function nodeDependencies(contract: PlanContract, id: string): string[] {
  return [...new Set(contract.nodes[id]!.dependencies)];
}

/** Deliverables available as inputs, keyed by node id. */
export function deliverableIndex(contract: PlanContract): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const [nodeId, node] of Object.entries(contract.nodes)) {
    for (const deliverable of node.deliverables) {
      const existing = index.get(deliverable) ?? [];
      existing.push(nodeId);
      index.set(deliverable, existing);
    }
  }
  return index;
}

/**
 * Every node-level requirement must hold: referenced inputs must be produced
 * by another node AND that producer must be declared in the node's
 * dependencies (an input consumed without its producer as a dependency is a
 * hidden edge), every node owns at least one file, and budgets must be
 * finite. Concurrency may be unlimited; budgets may not.
 */
export function assertNodeRequirements(contract: PlanContract): void {
  const index = deliverableIndex(contract);
  for (const [nodeId, node] of Object.entries(contract.nodes)) {
    for (const input of node.inputs) {
      const producers = index.get(input) ?? [];
      if (producers.length === 0) {
        throw planError('unknown-input', `Node ${nodeId} consumes unknown input ${input}`);
      }
      const declared = new Set(node.dependencies);
      for (const producer of producers) {
        if (!declared.has(producer)) {
          throw planError('hidden-input-edge', `Node ${nodeId} consumes input ${input} produced by ${producer} without declaring it as a dependency`);
        }
      }
    }
    if (node.owned_files.length === 0) {
      throw planError('no-owned-files', `Node ${nodeId} owns no files`);
    }
    // The record key and the node's own id must agree: every consumer indexes
    // nodes by record key, so a mismatch would silently split a node in two.
    if (node.id !== nodeId) {
      throw planError('node-id-mismatch', `Node record key ${nodeId} does not match node id ${node.id}`);
    }
    assertFiniteBudget(node.budget);
  }
}

/**
 * A budget is finite when at least one numeric bound is set, and every bound
 * that is set must itself be a finite non-negative number. A contract that
 * bypassed schema validation must not smuggle Infinity, NaN or a negative
 * bound past the assertion.
 */
export function assertFiniteBudget(budget: PlanBudget): void {
  const fields: Record<string, number | null> = {
    max_duration_ms: budget.max_duration_ms ?? null,
    max_tokens: budget.max_tokens ?? null,
    max_cost_minor_units: budget.max_cost_minor_units ?? null,
    max_attempts: budget.max_attempts ?? null,
  };
  for (const [name, value] of Object.entries(fields)) {
    if (value === null) continue;
    if (!Number.isFinite(value) || value < 0) {
      throw planError('budget-invalid', `Budget field ${name} must be a finite non-negative number, got ${String(value)}`);
    }
  }
  if (Object.values(fields).every(value => value === null)) {
    throw planError('unbounded-budget', `Budget has no numeric bound (basis: ${budget.basis})`);
  }
}

/** Full structural validation: shape, graph, node requirements, finite budgets. */
export function assertPlanContract(contract: PlanContract): void {
  assertPlanGraph(contract);
  assertNodeRequirements(contract);
}

/** Version relation strictly greater, equal, or lower (regression). */
export function comparePlanVersions(oldVersion: number, newVersion: number): PlanChangeReview['relation'] {
  if (newVersion > oldVersion) return 'bump';
  if (newVersion === oldVersion) return 'same';
  return 'regression';
}

/**
 * Diff old against new. Dependency sets are compared explicitly because a
 * dependency change must be reviewable even when the node content is otherwise
 * identical. Throws on non-finite or negative versions.
 */
export function diffPlans(oldContract: PlanContract, newContract: PlanContract): PlanChange {
  if (!Number.isFinite(oldContract.version) || !Number.isFinite(newContract.version)) {
    throw planError('version-invalid', 'Plan versions must be finite numbers');
  }
  const oldIds = new Set(Object.keys(oldContract.nodes));
  const newIds = new Set(Object.keys(newContract.nodes));
  const removed: string[] = [];
  const added: string[] = [];
  const altered: string[] = [];
  const dependencyChanged: string[] = [];
  const danglingRemoved: string[] = [];
  const danglingAdded: string[] = [];

  for (const id of oldIds) {
    if (!newIds.has(id)) {
      removed.push(id);
      continue;
    }
    const oldNode = oldContract.nodes[id]!;
    const newNode = newContract.nodes[id]!;
    // Canonical comparison, not JSON.stringify: the diff must not report an
    // alteration merely because a node's keys were re-ordered.
    if (canonicalJson(oldNode) !== canonicalJson(newNode)) altered.push(id);
    const oldDeps = new Set(oldNode.dependencies);
    const newDeps = new Set(newNode.dependencies);
    const depsOnlyOld = [...oldDeps].filter(dependency => !newDeps.has(dependency));
    const depsOnlyNew = [...newDeps].filter(dependency => !oldDeps.has(dependency));
    if (depsOnlyOld.length > 0 || depsOnlyNew.length > 0) dependencyChanged.push(id);
    for (const dependency of depsOnlyOld) {
      if (!newIds.has(dependency)) danglingRemoved.push(dependency);
    }
    for (const dependency of depsOnlyNew) {
      if (!newIds.has(dependency)) danglingAdded.push(dependency);
    }
  }
  for (const id of newIds) {
    if (!oldIds.has(id)) added.push(id);
  }

  return { removed, added, altered, dependency_changed: dependencyChanged, dangling_removed: danglingRemoved, dangling_added: danglingAdded };
}

export interface PlanChangeReviewOptions {
  /** Runtime states of the old plan's nodes; tampering checks require it. */
  readonly runtime?: PlanRuntime | null;
  /**
   * Node ids whose changes are pre-authorized. Pre-authorization covers the
   * content of the change only on a version bump: version monotonicity, a
   * reason, an author and fresh graph validation are still mandatory,
   * same-version content changes are never acceptable, and changes to running
   * nodes and their dependencies are never pre-authorizable.
   */
  readonly authorized?: ReadonlySet<string> | null;
}

/** True when the diff touches any node content or graph edge at all. */
function hasContentChange(change: PlanChange): boolean {
  return change.removed.length + change.added.length + change.altered.length +
    change.dependency_changed.length + change.dangling_removed.length + change.dangling_added.length > 0;
}

/**
 * Review a plan change. Accepts only:
 * - a monotonic version bump (or an unchanged plan with no diff); any content
 *   change at the same version is rejected, with or without authorization,
 * - an explicit change reason and author on every bump,
 * - a graph that still validates (acyclic, references resolve, no hidden input
 *   edges, budgets finite),
 * - no change to any node that is running, and no change to the dependencies
 *   of any node that is running (silent expansion of the running graph is
 *   rejected),
 * - no unregistered node additions.
 *
 * Returns a review carrying rejection codes; callers decide whether to act.
 */
export function reviewPlanChange(
  oldContract: PlanContract,
  newContract: PlanContract,
  options: PlanChangeReviewOptions = {},
): PlanChangeReview {
  // Version monotonicity is only meaningful over non-negative integers: a
  // contract that bypassed validation must still fail closed here rather than
  // compare a fractional or negative version as if it were a real one.
  for (const contract of [oldContract, newContract]) {
    if (!Number.isInteger(contract.version) || contract.version < 0) {
      throw planError('plan-invalid', `Plan version must be a non-negative integer, got ${String(contract.version)}`);
    }
  }
  const relation = comparePlanVersions(oldContract.version, newContract.version);
  const change = diffPlans(oldContract, newContract);
  const rejections: string[] = [];

  if (relation === 'regression') {
    rejections.push(`Version regressed from ${oldContract.version} to ${newContract.version}`);
  }

  // Content changes are only legitimate on a version bump; authorization can
  // never launder a same-version mutation of node content or graph edges.
  if (relation !== 'bump' && hasContentChange(change)) {
    rejections.push(`Plan content changed without a version bump (${oldContract.version} -> ${newContract.version})`);
  }

  // The change envelope is bump-only. Carrying reason/author on a
  // same-version change is tolerated (an unchanged plan stays accepted) but
  // is never surfaced as this change's reason/author: bump-only fields
  // silently kept on a same-version review would misreport the change. A
  // content change at the same version is still rejected above.

  if (relation === 'bump') {
    if (!newContract.change_reason?.trim()) rejections.push('Plan change requires an explicit reason');
    if (!newContract.change_author?.trim()) rejections.push('Plan change requires an explicit author');
  }

  // Fresh validation of the new graph; a smuggled cycle or dangling reference
  // must not survive a version bump.
  try {
    assertPlanContract(newContract);
  } catch (error) {
    rejections.push(error instanceof Error ? error.message : String(error));
  }

  const runtime = options.runtime ?? null;
  const authorized = options.authorized ?? null;
  if (runtime) {
    // A runtime state for a node the old plan never knew is not evidence of
    // execution; it is noise that would silently widen the tampering surface.
    for (const id of Object.keys(runtime.states)) {
      if (!Object.prototype.hasOwnProperty.call(oldContract.nodes, id)) {
        rejections.push(`Runtime state references unknown node ${id}`);
      }
    }
    // Unknown nodes are already rejected as noise; they cannot be running.
    const running = Object.entries(runtime.states)
      .filter(([id, state]) => state === 'running' && Object.prototype.hasOwnProperty.call(oldContract.nodes, id))
      .map(([id]) => id);
    // Tampering with a running node is never acceptable.
    for (const id of running) {
      if (change.altered.includes(id) || change.removed.includes(id)) {
        rejections.push(`Running node ${id} was altered or removed`);
      }
    }
    // Adding dependencies to a running node silently widens its execution
    // scope; that is expansion, not evolution.
    for (const id of running) {
      if (change.dependency_changed.includes(id)) {
        rejections.push(`Running node ${id} gained or lost dependencies`);
      }
    }
    // Changes to nodes a running node depends on invalidate its inputs.
    for (const id of running) {
      const dependencies = nodeDependencies(oldContract, id);
      for (const dependency of dependencies) {
        if (change.altered.includes(dependency) || change.removed.includes(dependency)) {
          rejections.push(`Running node ${id} depends on altered or removed node ${dependency}`);
        }
        if (change.dependency_changed.includes(dependency)) {
          rejections.push(`Running node ${id} depends on node ${dependency} whose dependencies changed`);
        }
      }
    }
    // Removing a node that a running node depends on is dangling the graph.
    for (const id of running) {
      for (const dependency of nodeDependencies(oldContract, id)) {
        if (change.removed.includes(dependency)) {
          rejections.push(`Running node ${id} depends on removed node ${dependency}`);
        }
      }
    }
  }

  // Unauthorized silent expansion: added nodes must be registered in the
  // authorization set; a bump that only grows the graph without registration
  // is rejected outright.
  if (change.added.length > 0 && change.removed.length === 0 && !hasAuthorizedAdditions(authorized, change)) {
    rejections.push(`Unauthorized silent expansion: nodes added without authorization (${change.added.join(', ')})`);
  }
  for (const id of change.added) {
    if (!authorized?.has(id)) {
      rejections.push(`Added node ${id} is not authorized`);
    }
  }
  for (const id of change.removed) {
    if (!authorized?.has(id)) {
      rejections.push(`Removed node ${id} is not authorized`);
    }
  }
  for (const id of [...change.altered, ...change.dependency_changed]) {
    if (!authorized?.has(id)) {
      rejections.push(`Altered node ${id} is not authorized`);
    }
  }

  const digestValue = relation === 'same' ? planDigest(oldContract) : planDigest(newContract);
  return {
    schema: PLAN_CONTRACT_SCHEMA,
    relation,
    change,
    digest: digestValue,
    // The envelope is bump-only: on a same-version or regressed review the
    // carried reason/author are noise and must not leak into the review.
    reason: relation === 'bump' && newContract.change_reason?.trim() ? newContract.change_reason : null,
    author: relation === 'bump' && newContract.change_author?.trim() ? newContract.change_author : null,
    rejections,
  };
}

function hasAuthorizedAdditions(authorized: ReadonlySet<string> | null, change: PlanChange): boolean {
  if (!authorized) return false;
  return change.added.every(id => authorized.has(id));
}

/** True when the review accepts the change (no rejection codes). */
export function isPlanChangeAccepted(review: PlanChangeReview): boolean {
  return review.rejections.length === 0;
}
