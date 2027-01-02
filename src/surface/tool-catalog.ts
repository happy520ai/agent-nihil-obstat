import { z } from 'zod';

const root = z.string().min(1).optional();
const idempotencyKey = z.string().min(1).max(128);

/**
 * AP-13 strict branch extensions. Every tool keeps one object schema (the MCP
 * SDK only advertises object schemas in `tools/list`), so the new branches are
 * optional fields plus `superRefine` cross-field rules. Legacy calls without
 * the new fields keep their exact validation and result shapes; a call that
 * mixes legacy and branch-only fields is rejected instead of silently ignoring
 * half of its input.
 */

const noteAnchor = z.object({
  file: z.string().min(1),
  symbol_id: z.string().min(1).optional(),
  qualified_name: z.string().min(1).optional(),
  content_fragment_hash: z.string().min(1).optional(),
}).strict();

const noteSchema = z.object({
  root, idem_key: idempotencyKey,
  kind: z.enum(['decision', 'pitfall', 'memory', 'session_summary']).optional(),
  text: z.string().min(1).optional(),
  anchor: noteAnchor.optional(),
  operation: z.enum(['revise', 'relate']).optional(),
  fact_key: z.string().min(1).max(128).optional(),
  supersedes: z.array(z.string().min(1).max(64)).max(1).optional(),
  reason: z.string().min(1).max(2000).optional(),
  effective_from: z.string().datetime().nullable().optional(),
  effective_to: z.string().datetime().nullable().optional(),
  edge: z.enum(['depends_on', 'explains', 'related_to']).optional(),
  from_ref: z.string().min(1).max(64).optional(),
  to_ref: z.string().min(1).max(64).optional(),
}).strict().superRefine((value, context) => {
  if (value.operation === 'revise') {
    if (value.kind === undefined) context.addIssue({ code: 'custom', path: ['kind'], message: 'revise requires a fact kind (decision|pitfall|memory)' });
    if (value.kind === 'session_summary') context.addIssue({ code: 'custom', path: ['kind'], message: 'session_summary cannot be governed as a fact' });
    if (value.text === undefined) context.addIssue({ code: 'custom', path: ['text'], message: 'revise requires text' });
    if (!value.fact_key) context.addIssue({ code: 'custom', path: ['fact_key'], message: 'revise requires fact_key' });
    if (value.supersedes === undefined) context.addIssue({ code: 'custom', path: ['supersedes'], message: 'revise requires an explicit supersedes array ([] declares a genesis version)' });
    if (value.reason === undefined) context.addIssue({ code: 'custom', path: ['reason'], message: 'revise requires reason' });
    if (value.effective_from === undefined || value.effective_to === undefined) context.addIssue({ code: 'custom', path: ['effective_from'], message: 'revise requires explicit effective_from and effective_to' });
    if (value.edge !== undefined || value.from_ref !== undefined || value.to_ref !== undefined) context.addIssue({ code: 'custom', path: ['edge'], message: 'relate fields are not allowed for revise' });
    return;
  }
  if (value.operation === 'relate') {
    if (!value.edge) context.addIssue({ code: 'custom', path: ['edge'], message: 'relate requires edge' });
    if (!value.from_ref) context.addIssue({ code: 'custom', path: ['from_ref'], message: 'relate requires from_ref' });
    if (!value.to_ref) context.addIssue({ code: 'custom', path: ['to_ref'], message: 'relate requires to_ref' });
    for (const key of ['kind', 'text', 'anchor', 'fact_key', 'supersedes', 'effective_from', 'effective_to'] as const) {
      if (value[key] !== undefined) context.addIssue({ code: 'custom', path: [key], message: `${key} is not allowed for relate` });
    }
    return;
  }
  // Legacy record branch: unchanged behaviour, and branch-only fields are
  // rejected so a caller cannot half-opt into revise/relate.
  for (const key of ['fact_key', 'supersedes', 'reason', 'effective_from', 'effective_to', 'edge', 'from_ref', 'to_ref'] as const) {
    if (value[key] !== undefined) context.addIssue({ code: 'custom', path: [key], message: `${key} requires operation revise or relate` });
  }
  if (value.kind === undefined) context.addIssue({ code: 'custom', path: ['kind'], message: 'kind is required' });
  if (value.text === undefined) context.addIssue({ code: 'custom', path: ['text'], message: 'text is required' });
  if (value.kind !== 'session_summary' && !value.anchor) context.addIssue({ code: 'custom', path: ['anchor'], message: 'Decision, pitfall and memory require an anchor' });
  if (value.kind === 'session_summary' && value.anchor) context.addIssue({ code: 'custom', path: ['anchor'], message: 'Session summary must not carry an anchor' });
});

const probeBudget = z.object({
  max_candidates: z.number().int().positive().max(10_000).optional(),
  max_nodes: z.number().int().positive().max(10_000).optional(),
  max_depth: z.number().int().positive().max(100).optional(),
}).strict();

const recallSchema = z.object({
  root,
  session: z.string().min(1).optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  file: z.string().min(1).optional(),
  symbol: z.string().min(1).optional(),
  keyword: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  query: z.string().min(1).optional(),
  limit: z.number().int().positive().max(100).optional(),
  record_ids: z.array(z.string().min(1).max(128)).min(1).max(64).optional(),
  source: z.enum(['connected']).optional(),
  mode: z.enum(['probe']).optional(),
  project_scope: z.string().min(1).max(128).optional(),
  requirements: z.array(z.string().min(1).max(128)).max(256).optional(),
  temporal_mode: z.enum(['CURRENT', 'AS_OF', 'HISTORICAL']).optional(),
  as_of: z.string().datetime().optional(),
  budget: probeBudget.optional(),
  /** M41-01: restrict the fused candidate set to recall domains. */
  domains: z.array(z.enum(['memory', 'business', 'skills', 'tools', 'mcp', 'plugins'])).max(6).optional(),
  /** M41-01: capability-hybrid recall over host/catalog/business slices. */
  capability_hybrid: z.literal(true).optional(),
  /** M41-01: fused result size for capability-hybrid recall (1..100). */
  top_k: z.number().int().positive().max(100).optional(),
  /** M41-01: explicit roots for host/catalog capability discovery. */
  capability_roots: z.array(z.string().min(1)).max(256).optional(),
  /** T-275: bounded expansion rounds for evidence-driven recall (1..2). */
  max_rounds: z.number().int().min(1).max(2).optional(),
  /** T-275: retrieval candidate budget for evidence-driven recall. */
  candidate_budget: z.number().int().positive().max(10_000).optional(),
  /** T-275: retrieval token budget for evidence-driven recall. */
  token_budget: z.number().int().positive().max(1_000_000).optional(),
  /** T-280: explicitly opt in to the lazy loopback Bi-Encoder vector lane. */
  vector_enabled: z.boolean().optional(),
  /** T-279: exact structured filters for capability-hybrid business recall. */
  facets: z.object({
    category: z.string().min(1).max(512).optional(),
    platform: z.string().min(1).max(512).optional(),
    region: z.string().min(1).max(512).optional(),
    sku_model: z.string().min(1).max(512).optional(),
    related_ids: z.string().min(1).max(512).optional(),
    status: z.enum(['active', 'superseded', 'revoked', 'archived']).optional(),
    as_of: z.string().datetime().optional(),
  }).strict().optional(),
  /** T-279: request zero-body taxonomy projection with the receipt. */
  taxonomy_map: z.boolean().optional(),
}).strict().superRefine((value, context) => {
  if (value.capability_hybrid === true) {
    // Capability-hybrid recall replaces the legacy/probe query modes; mixing
    // them would silently half-apply two different retrieval strategies.
    for (const key of ['mode', 'source', 'session', 'from', 'to', 'file', 'symbol', 'keyword', 'provider', 'record_ids', 'limit'] as const) {
      if (value[key] !== undefined) context.addIssue({ code: 'custom', path: [key], message: `${key} is not allowed with capability_hybrid=true` });
    }
    if (!value.query) context.addIssue({ code: 'custom', path: ['query'], message: 'capability_hybrid requires query' });
  } else {
    // T-275 evidence-driven bounds only apply to capability-hybrid recall.
    for (const key of ['max_rounds', 'candidate_budget', 'token_budget'] as const) {
      if (value[key] !== undefined) context.addIssue({ code: 'custom', path: [key], message: `${key} requires capability_hybrid=true` });
    }
    // T-279 metadata options only apply to capability-hybrid recall.
    for (const key of ['facets', 'taxonomy_map', 'vector_enabled'] as const) {
      if (value[key] !== undefined) context.addIssue({ code: 'custom', path: [key], message: `${key} requires capability_hybrid=true` });
    }
  }
  const probeOnly = ['project_scope', 'requirements', 'temporal_mode', 'as_of', 'budget'] as const;
  if (value.mode === 'probe') {
    if (!value.project_scope) context.addIssue({ code: 'custom', path: ['project_scope'], message: 'probe requires project_scope' });
    if (!value.query && !(value.requirements?.length)) context.addIssue({ code: 'custom', path: ['query'], message: 'probe requires query or requirements' });
    for (const key of ['session', 'from', 'to', 'file', 'symbol', 'keyword', 'provider', 'source', 'limit', 'record_ids'] as const) {
      if (value[key] !== undefined) context.addIssue({ code: 'custom', path: [key], message: `${key} is a legacy recall field and cannot be mixed with mode=probe` });
    }
    return;
  }
  if (value.record_ids !== undefined && value.source === 'connected') {
    context.addIssue({ code: 'custom', path: ['record_ids'], message: 'record_ids is not allowed with source=connected' });
  }
  for (const key of probeOnly) {
    if (value[key] !== undefined) context.addIssue({ code: 'custom', path: [key], message: `${key} requires mode=probe` });
  }
});

const briefSchema = z.object({
  root,
  include_memory_context: z.literal(true).optional(),
  context_budget: z.number().int().positive().max(10_000).optional().describe('Budget from 1 to 10000. By itself, enables memory context and limits AnchorProbe candidate nodes (not tokens). With micro_protocol=true, limits characters instead. Cannot be combined with source_read=true.'),
  micro_protocol: z.literal(true).optional(),
  source_read: z.literal(true).optional(),
  source_snapshot_id: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  source_cursor: z.string().min(1).max(4096).optional(),
  source_page_bytes: z.number().int().min(128).max(262_144).optional(),
  source_task_ids: z.array(z.string().min(1).max(128)).max(256).optional(),
  source_all_events: z.literal(true).optional(),
  source_files: z.array(z.string().min(1).max(1024)).max(256).optional(),
  source_file: z.string().min(1).max(1024).optional(),
  source_file_snapshot_id: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  source_file_cursor: z.string().min(1).max(4096).optional(),
  source_file_page_bytes: z.number().int().min(128).max(262_144).optional(),
  source_pm_tasks: z.literal(true).optional(),
  source_pm_snapshot_id: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  source_pm_cursor: z.string().min(1).max(4096).optional(),
  source_pm_page_bytes: z.number().int().min(128).max(65_536).optional(),
  source_pm_task_ids: z.array(z.string().min(1).max(128)).max(256).optional(),
  source_newest_first: z.boolean().optional(),
  /** S3: read the next page of an oversized tool response held by this server. */
  source_response: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  source_response_path: z.string().regex(/^(?:|\/.*)$/u).max(1024).optional(),
  source_response_offset: z.number().int().min(0).optional(),
  /** M41-01: read-only capability overview over explicit host roots. */
  capability_roots: z.array(z.string().min(1)).max(256).optional(),
}).strict().superRefine((value, context) => {
  // A budget alone opts into memory context in the service. Keep this schema
  // an object (not a transform) so MCP lists its properties and constraints.
  const ledgerSourceOptions = value.source_snapshot_id !== undefined || value.source_cursor !== undefined || value.source_page_bytes !== undefined
    || value.source_task_ids !== undefined || value.source_all_events !== undefined || value.source_files !== undefined
    || value.source_newest_first !== undefined;
  const fileSourceOptions = value.source_file !== undefined || value.source_file_snapshot_id !== undefined
    || value.source_file_cursor !== undefined || value.source_file_page_bytes !== undefined;
  const pmSourceOptions = value.source_pm_tasks !== undefined || value.source_pm_snapshot_id !== undefined
    || value.source_pm_cursor !== undefined || value.source_pm_page_bytes !== undefined || value.source_pm_task_ids !== undefined;
  const responseSourceOptions = value.source_response !== undefined || value.source_response_path !== undefined || value.source_response_offset !== undefined;
  const sourceOptions = ledgerSourceOptions || fileSourceOptions || pmSourceOptions || responseSourceOptions;
  if (value.source_read !== true && sourceOptions) {
    context.addIssue({ code: 'custom', path: ['source_read'], message: 'source-read options require source_read=true' });
  }
  if (value.source_read === true && (value.include_memory_context !== undefined || value.context_budget !== undefined || value.micro_protocol !== undefined)) {
    context.addIssue({ code: 'custom', path: ['source_read'], message: 'source_read cannot be combined with memory-context fields' });
  }
  if (value.source_all_events === true && (value.source_task_ids !== undefined || value.source_files !== undefined)) {
    context.addIssue({ code: 'custom', path: ['source_all_events'], message: 'source_all_events cannot be combined with scoped source fields' });
  }
  if (value.source_file === undefined && (value.source_file_snapshot_id !== undefined || value.source_file_cursor !== undefined || value.source_file_page_bytes !== undefined)) {
    context.addIssue({ code: 'custom', path: ['source_file'], message: 'file paging options require source_file' });
  }
  if (value.source_pm_tasks !== true && (value.source_pm_snapshot_id !== undefined || value.source_pm_cursor !== undefined || value.source_pm_page_bytes !== undefined || value.source_pm_task_ids !== undefined)) {
    context.addIssue({ code: 'custom', path: ['source_pm_tasks'], message: 'PM task page options require source_pm_tasks=true' });
  }
  if (value.source_response === undefined && (value.source_response_path !== undefined || value.source_response_offset !== undefined)) {
    context.addIssue({ code: 'custom', path: ['source_response'], message: 'response paging options require source_response' });
  }
  if (value.source_response !== undefined && (ledgerSourceOptions || fileSourceOptions || pmSourceOptions)) {
    context.addIssue({ code: 'custom', path: ['source_response'], message: 'source_response cannot be combined with ledger, file or PM source options' });
  }
  if (value.source_file !== undefined && value.source_all_events === true) {
    context.addIssue({ code: 'custom', path: ['source_file'], message: 'source_file cannot be combined with source_all_events' });
  }
  if (value.source_pm_tasks === true && (value.source_file !== undefined || value.source_all_events === true)) {
    context.addIssue({ code: 'custom', path: ['source_pm_tasks'], message: 'PM task reading cannot be combined with project-file or all-ledger reads' });
  }
});

const verifyScanSchema = z.object({
  source_roots: z.array(z.string().min(1)).min(1).optional(),
  include: z.array(z.string().min(1)).min(1).optional(),
  exclude: z.array(z.string().min(1)).min(1).optional(),
}).strict();

const verifySchema = z.object({
  root, idem_key: idempotencyKey,
  scope: z.enum(['task', 'release', 'context']),
  task_id: z.string().min(1).optional(), argv: z.array(z.string()).min(1).optional(), test_files: z.array(z.string().min(1)).min(1).optional(),
  // Opt-in task-only coverage tier. Absent keeps the T1 strict default; T0 is
  // explicitly requested per maintenance task and is never available to
  // release/context verification.
  tier: z.enum(['T0', 'T1']).optional(),
  scan: verifyScanSchema.optional(),
  go_target: z.enum(['windows/amd64', 'linux/amd64', 'darwin/arm64']).optional(),
  target_matrix_id: z.string().min(1).optional(),
  target: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u).optional(), profiles: z.array(z.enum(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'])).min(1).optional(),
  /** A real artifact to hash locally; caller-provided hashes are not evidence. */
  artifact_path: z.string().min(1).optional(),
  // AP-13 context branch: the manifest is read server-side by context_id, so
  // the caller never supplies the manifest bytes or a Gate evidence id.
  context_id: z.string().min(1).max(128).optional(),
  project_scope: z.string().min(1).max(128).optional(),
  draft: z.record(z.string(), z.unknown()).optional(),
}).strict().superRefine((value, context) => {
  if (value.scope === 'task') {
    if (!value.task_id || !value.argv?.length || !value.test_files?.length) context.addIssue({ code: 'custom', message: 'Task verification requires task_id, argv and actual test_files' });
    if (value.target !== undefined || value.profiles !== undefined) context.addIssue({ code: 'custom', message: 'Release fields are not allowed for task verification' });
    if (value.scan !== undefined && typeof value.scan !== 'object') context.addIssue({ code: 'custom', path: ['scan'], message: 'Task scan must be an object' });
    if ((value.go_target !== undefined) !== (value.target_matrix_id !== undefined)) context.addIssue({ code: 'custom', message: 'go_target and target_matrix_id must be supplied together' });
    for (const key of ['context_id', 'project_scope', 'draft'] as const) {
      if (value[key] !== undefined) context.addIssue({ code: 'custom', path: [key], message: 'Context fields are not allowed for task verification' });
    }
    return;
  }
  if (value.scope === 'release') {
    if (!value.target || !value.profiles?.length || !value.artifact_path) context.addIssue({ code: 'custom', message: 'Release verification requires target, profiles and a real artifact_path' });
    if (value.task_id !== undefined || value.argv !== undefined || value.test_files !== undefined || value.scan !== undefined || value.go_target !== undefined || value.target_matrix_id !== undefined) context.addIssue({ code: 'custom', message: 'Task fields are not allowed for release verification' });
    if (value.tier !== undefined) context.addIssue({ code: 'custom', path: ['tier'], message: 'tier is only allowed for task verification' });
    for (const key of ['context_id', 'project_scope', 'draft'] as const) {
      if (value[key] !== undefined) context.addIssue({ code: 'custom', path: [key], message: 'Context fields are not allowed for release verification' });
    }
    return;
  }
  if (!value.context_id) context.addIssue({ code: 'custom', path: ['context_id'], message: 'Context verification requires context_id' });
  if (!value.project_scope) context.addIssue({ code: 'custom', path: ['project_scope'], message: 'Context verification requires project_scope' });
  if (value.draft === undefined) context.addIssue({ code: 'custom', path: ['draft'], message: 'Context verification requires a structured draft' });
  if (value.tier !== undefined) context.addIssue({ code: 'custom', path: ['tier'], message: 'tier is only allowed for task verification' });
  for (const key of ['task_id', 'argv', 'test_files', 'scan', 'go_target', 'target_matrix_id', 'target', 'profiles', 'artifact_path'] as const) {
    if (value[key] !== undefined) context.addIssue({ code: 'custom', path: [key], message: 'Task/release fields are not allowed for context verification' });
  }
});

const taskOperations = ['create', 'update', 'complete', 'cancel', 'reopen'] as const;
const connectionOperations = ['plan', 'connect', 'status', 'export', 'handoff', 'migrate_plan', 'migrate_apply', 'reconcile'] as const;
// T-072: the takeover lifecycle is a strict branch of `track`, mirroring the
// connection branch. It is not an eighth tool.
const takeoverOperations = ['grant', 'apply', 'status', 'recover', 'disable', 'revoke'] as const;
// M41-01: capability asset management rides the same `track` tool; the tool
// count stays at seven.
const capabilityOperations = ['list', 'load', 'sync', 'recall'] as const;
const capabilityAssetKinds = ['knowledge', 'skill', 'tool', 'workflow', 'mcp', 'plugin'] as const;
const capabilityPayloadKeys = ['roots', 'sources', 'kind', 'id', 'version', 'project_id', 'query', 'domains', 'top_k', 'allow_public_network'] as const;
const takeoverScopeValues = ['tasks', 'memory', 'acceptance', 'dag'] as const;
const takeoverPayloadKeys = ['scope', 'granted_by', 'role', 'statement', 'authorization_id', 'confirm'] as const;
const taskPayloadKeys = ['id', 'title', 'files', 'status', 'evidence_id', 'owned_files', 'declared_files'] as const;
const connectionPayloadKeys = ['expected_digest', 'expected_source_digest', 'on_conflict'] as const;
const sha256 = /^[0-9a-f]{64}$/iu;
const ownedFileClaimSchema = z.object({ path: z.string().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/u) }).strict();
const trackSchema = z.object({
  root, idem_key: idempotencyKey,
  kind: z.enum(['task', 'milestone', 'checkpoint', 'feature', 'connection', 'takeover', 'capability']),
  operation: z.enum([...taskOperations, ...connectionOperations, ...takeoverOperations, ...capabilityOperations]),
  payload: z.record(z.string(), z.unknown()),
}).strict().superRefine((value, context) => {
  if (value.kind === 'connection') {
    if (!(connectionOperations as readonly string[]).includes(value.operation)) {
      context.addIssue({ code: 'custom', path: ['operation'], message: `connection kind requires operation ${connectionOperations.join('|')}` });
    }
    for (const key of Object.keys(value.payload)) {
      if (!(connectionPayloadKeys as readonly string[]).includes(key)) {
        context.addIssue({ code: 'custom', path: ['payload', key], message: `connection payload does not accept field ${JSON.stringify(key)}` });
      }
    }
    const digest = value.payload.expected_digest;
    if (digest !== undefined && (typeof digest !== 'string' || digest.length === 0)) {
      context.addIssue({ code: 'custom', path: ['payload', 'expected_digest'], message: 'connection payload.expected_digest must be a non-empty string' });
    }
    const sourceDigest = value.payload.expected_source_digest;
    if (sourceDigest !== undefined && (typeof sourceDigest !== 'string' || !sha256.test(sourceDigest))) {
      context.addIssue({ code: 'custom', path: ['payload', 'expected_source_digest'], message: 'expected_source_digest must be a 64-character sha256 hex digest' });
    }
    if (value.operation === 'migrate_apply' && (typeof sourceDigest !== 'string' || !sha256.test(sourceDigest))) {
      context.addIssue({ code: 'custom', path: ['payload', 'expected_source_digest'], message: 'migrate_apply requires the expected_source_digest from a prior migrate_plan' });
    }
    if (value.payload.on_conflict !== undefined && value.payload.on_conflict !== 'skip') {
      context.addIssue({ code: 'custom', path: ['payload', 'on_conflict'], message: 'on_conflict only accepts "skip"' });
    }
    return;
  }
  if (value.kind === 'takeover') {
    if (!(takeoverOperations as readonly string[]).includes(value.operation)) {
      context.addIssue({ code: 'custom', path: ['operation'], message: `takeover kind requires operation ${takeoverOperations.join('|')}` });
    }
    for (const key of Object.keys(value.payload)) {
      if (!(takeoverPayloadKeys as readonly string[]).includes(key)) {
        context.addIssue({ code: 'custom', path: ['payload', key], message: `takeover payload does not accept field ${JSON.stringify(key)}` });
      }
    }
    const confirm = value.payload.confirm;
    if (confirm !== undefined && confirm !== true) {
      context.addIssue({ code: 'custom', path: ['payload', 'confirm'], message: 'takeover confirm must be the literal true' });
    }
    if (['apply', 'recover', 'disable', 'revoke'].includes(value.operation) && confirm !== true) {
      context.addIssue({ code: 'custom', path: ['payload', 'confirm'], message: `${value.operation} requires payload.confirm=true` });
    }
    if (value.operation === 'grant') {
      const scope = value.payload.scope;
      const validScope = Array.isArray(scope)
        && scope.length > 0
        && scope.length <= takeoverScopeValues.length
        && scope.every((entry) => typeof entry === 'string' && (takeoverScopeValues as readonly string[]).includes(entry))
        && new Set(scope).size === scope.length;
      if (!validScope) {
        context.addIssue({ code: 'custom', path: ['payload', 'scope'], message: 'grant requires an explicit unique scope subset of tasks|memory|acceptance|dag' });
      }
      for (const key of ['granted_by', 'role', 'statement'] as const) {
        const entry = value.payload[key];
        if (typeof entry !== 'string' || entry.length === 0) {
          context.addIssue({ code: 'custom', path: ['payload', key], message: `grant requires payload.${key}` });
        }
      }
    } else {
      for (const key of ['scope', 'granted_by', 'role', 'statement'] as const) {
        if (value.payload[key] !== undefined) context.addIssue({ code: 'custom', path: ['payload', key], message: `${key} is only allowed for grant` });
      }
    }
    if (value.operation !== 'apply' && value.payload.authorization_id !== undefined) {
      context.addIssue({ code: 'custom', path: ['payload', 'authorization_id'], message: 'authorization_id is only allowed for apply' });
    }
    if (value.operation === 'apply') {
      const authorizationId = value.payload.authorization_id;
      if (typeof authorizationId !== 'string' || !sha256.test(authorizationId)) {
        context.addIssue({ code: 'custom', path: ['payload', 'authorization_id'], message: 'apply requires the 64-character authorization_id' });
      }
    }
    return;
  }
  if (value.kind === 'capability') {
    if (!(capabilityOperations as readonly string[]).includes(value.operation)) {
      context.addIssue({ code: 'custom', path: ['operation'], message: `capability kind requires operation ${capabilityOperations.join('|')}` });
    }
    for (const key of Object.keys(value.payload)) {
      if (!(capabilityPayloadKeys as readonly string[]).includes(key)) {
        context.addIssue({ code: 'custom', path: ['payload', key], message: `capability payload does not accept field ${JSON.stringify(key)}` });
      }
    }
    const payload = value.payload;
    if (payload.roots !== undefined && (!Array.isArray(payload.roots) || payload.roots.length === 0 || payload.roots.some((entry) => typeof entry !== 'string' || entry.length === 0))) {
      context.addIssue({ code: 'custom', path: ['payload', 'roots'], message: 'capability payload.roots must be a non-empty string array' });
    }
    if (payload.sources !== undefined) {
      const validSources = Array.isArray(payload.sources) && payload.sources.length > 0
        && payload.sources.every((entry) => {
          if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
          const record = entry as Record<string, unknown>;
          return typeof record.source === 'string' && record.source.length > 0
            && typeof record.kind === 'string' && record.kind.length > 0;
        });
      if (!validSources) {
        context.addIssue({ code: 'custom', path: ['payload', 'sources'], message: 'capability payload.sources must be a non-empty array of { kind, source } specs' });
      }
    }
    if (payload.kind !== undefined && typeof payload.kind === 'string' && !(capabilityAssetKinds as readonly string[]).includes(payload.kind)) {
      context.addIssue({ code: 'custom', path: ['payload', 'kind'], message: `capability payload.kind must be one of ${capabilityAssetKinds.join('|')}` });
    }
    if (payload.id !== undefined && (typeof payload.id !== 'string' || payload.id.length === 0)) {
      context.addIssue({ code: 'custom', path: ['payload', 'id'], message: 'capability payload.id must be a non-empty string' });
    }
    if (payload.version !== undefined && (typeof payload.version !== 'string' || payload.version.length === 0)) {
      context.addIssue({ code: 'custom', path: ['payload', 'version'], message: 'capability payload.version must be a non-empty string' });
    }
    if (payload.project_id !== undefined && (typeof payload.project_id !== 'string' || payload.project_id.length === 0)) {
      context.addIssue({ code: 'custom', path: ['payload', 'project_id'], message: 'capability payload.project_id must be a non-empty string' });
    }
    if (payload.domains !== undefined) {
      const validDomains = Array.isArray(payload.domains) && payload.domains.length > 0
        && payload.domains.every((entry) => typeof entry === 'string' && ['memory', 'business', 'skills', 'tools', 'mcp', 'plugins'].includes(entry));
      if (!validDomains) {
        context.addIssue({ code: 'custom', path: ['payload', 'domains'], message: 'capability payload.domains must be a non-empty domain subset' });
      }
    }
    if (payload.top_k !== undefined && typeof payload.top_k === 'number' && (!Number.isInteger(payload.top_k) || payload.top_k < 1 || payload.top_k > 100)) {
      context.addIssue({ code: 'custom', path: ['payload', 'top_k'], message: 'capability payload.top_k must be an integer between 1 and 100' });
    }
    if (payload.max_rows !== undefined && typeof payload.max_rows === 'number' && (!Number.isInteger(payload.max_rows) || payload.max_rows < 1 || payload.max_rows > 5000)) {
      context.addIssue({ code: 'custom', path: ['payload', 'max_rows'], message: 'capability payload.max_rows must be an integer between 1 and 5000' });
    }
    if (payload.allow_public_network !== undefined && payload.allow_public_network !== true) {
      context.addIssue({ code: 'custom', path: ['payload', 'allow_public_network'], message: 'capability payload.allow_public_network must be the literal true' });
    }
    if (value.operation === 'sync' && payload.sources === undefined) {
      context.addIssue({ code: 'custom', path: ['payload', 'sources'], message: 'capability sync requires payload.sources' });
    }
    if (value.operation === 'load' && (typeof payload.id !== 'string' || payload.id.length === 0 || typeof payload.version !== 'string' || payload.version.length === 0)) {
      context.addIssue({ code: 'custom', path: ['payload'], message: 'capability load requires payload.id and payload.version' });
    }
    return;
  }
  if (value.kind !== 'task') {
    context.addIssue({ code: 'custom', path: ['kind'], message: `${value.kind} kind is not implemented; no mutation was performed.` });
    return;
  }
  if (!(taskOperations as readonly string[]).includes(value.operation)) {
    context.addIssue({ code: 'custom', path: ['operation'], message: `task kind requires operation ${taskOperations.join('|')}` });
  }
  for (const key of Object.keys(value.payload)) {
    if (!(taskPayloadKeys as readonly string[]).includes(key)) {
      context.addIssue({ code: 'custom', path: ['payload', key], message: `task payload does not accept field ${JSON.stringify(key)}` });
    }
  }
  const ownedFiles = value.payload.owned_files;
  if (ownedFiles !== undefined) {
    if (value.operation !== 'update') {
      context.addIssue({ code: 'custom', path: ['payload', 'owned_files'], message: 'owned_files is only allowed for task update' });
    }
    const claims = z.array(ownedFileClaimSchema).min(1).safeParse(ownedFiles);
    if (!claims.success) {
      context.addIssue({ code: 'custom', path: ['payload', 'owned_files'], message: 'owned_files must be a non-empty array of { path, sha256 } claims' });
    }
  }
  const declaredFiles = value.payload.declared_files;
  if (declaredFiles !== undefined) {
    if (value.operation !== 'update') {
      context.addIssue({ code: 'custom', path: ['payload', 'declared_files'], message: 'declared_files is only allowed for task update' });
    }
    const paths = z.array(z.string().min(1)).min(1).safeParse(declaredFiles);
    if (!paths.success) {
      context.addIssue({ code: 'custom', path: ['payload', 'declared_files'], message: 'declared_files must be a non-empty array of paths' });
    }
  }
  const id = value.payload.id;
  if (value.operation !== 'create' && (typeof id !== 'string' || id.length === 0)) {
    context.addIssue({ code: 'custom', path: ['payload', 'id'], message: 'task payload.id must be a non-empty string' });
  }
  if (value.operation === 'create') return;
  const status = value.payload.status;
  if (status !== undefined) {
    if (!['todo', 'in_progress', 'done', 'cancelled'].includes(String(status))) {
      context.addIssue({ code: 'custom', path: ['payload', 'status'], message: 'invalid task status' });
    } else if (status === 'done' && value.operation !== 'complete') {
      context.addIssue({ code: 'custom', path: ['payload', 'status'], message: 'done requires operation complete with a recorded Gate evidence_id' });
    }
  }
  if (value.operation === 'complete') {
    const evidence = value.payload.evidence_id;
    if (typeof evidence !== 'string' || evidence.length === 0) {
      context.addIssue({ code: 'custom', path: ['payload', 'evidence_id'], message: 'complete requires the evidence_id of a recorded Gate verdict' });
    }
  }
  if (value.operation === 'update' && status === undefined && ownedFiles === undefined && declaredFiles === undefined) {
    context.addIssue({ code: 'custom', path: ['payload', 'status'], message: 'task update requires a non-done status, owned_files or declared_files' });
  }
});

export const toolCatalog = [
  { name: 'brief', access: 'read', summary: '恢复项目当前视图；source_read=true 可按权威账本快照读取原始事件并续页，source_file 可按源文件快照读取原文，source_response 可分页续读被截断的工具响应；未读全会显式标记。', input: briefSchema },
  { name: 'explore', access: 'read', summary: '按相关性返回符号、调用路径、影响范围及结构降级说明（支持 budget/offset 翻页）；文件级 outline/impact 查询与九类覆盖分类经结构分析投影提供（ADR-010）。', input: z.object({ root, query: z.string().min(1), budget: z.number().int().positive().optional(), offset: z.number().int().min(0).optional() }).strict() },
  { name: 'recall', access: 'read', summary: '按固定结构化条件检索合成会话历史；source=connected 时检索已接入的 pm-mcp 记录，不执行脚本、不自动记录为 note；结果附接管状态（只读）。', input: recallSchema },
  { name: 'track', access: 'write', summary: '管理原生任务（create/update/complete/cancel/reopen；多会话工作区应在 task/update 提交非空 hash-backed owned_files；已创建任务的历史声明路径可用 declared_files 追加更正；complete 必须携带已记录的 Gate evidence_id）与 Connect 接入（plan/connect/status/export/handoff）及 PM→ANO 迁移（migrate_plan/migrate_apply/reconcile，写操作幂等）；接管生命周期 grant/apply/status/recover/disable/revoke（apply/recover/disable/revoke 必须显式 confirm=true）；接管项目按策略路由（enforced=ANO 主写，recovery 拒绝写）。', input: trackSchema },
  { name: 'note', access: 'write', summary: '记录带 Anchor 的 Decision、Pitfall、Memory 或会话摘要到账本；接管项目按策略路由（enforced=ANO 主写，recovery 拒绝写）。', input: noteSchema },
  { name: 'verify', access: 'write', summary: '采集外部执行证据并计算任务或发布裁决，不代替人工放行。', input: verifySchema },
  { name: 'audit', access: 'read+findings', summary: '执行本地漂移、安全、许可证、治理或依赖审计；Finding 只存指纹与位置，联网需 confirm=true。', input: z.object({ root, idem_key: idempotencyKey, scope: z.enum(['drift', 'security', 'license', 'governance', 'deps']), confirm: z.literal(true).optional(), online: z.boolean().optional() }).strict() },
] as const;

/** Personal-mode descriptions answer "when to call"; input schemas stay identical. */
export const personalToolSummaries: Readonly<Record<(typeof toolCatalog)[number]['name'], string>> = {
  brief: '开工时先调用：先读焦点状态；需要源记录时使用 source_read=true 按快照续读 ledger 事件，需读取项目文件时用 source_file。',
  explore: '改代码前调用：查询符号、调用路径和影响范围，避免未检查就编辑。',
  recall: '需要旧决策、踩坑或历史会话时调用：按文件、符号、关键词或已接入来源只读检索。',
  track: '任务有进展、需要断点或完成时调用：complete 必须携带已记录的 Gate evidence_id。',
  note: '形成决策、发现踩坑或需要跨会话记住事实时调用：写入带 Anchor 的持久记忆。',
  verify: '声称任务完成前调用：执行真实测试命令并取得 Gate 裁决与 evidence_id。',
  audit: '需要检查漂移、安全、许可证、治理或依赖风险时调用：默认本地只读。',
};

export function toolCatalogForProfile(profile: 'personal' | 'full'): typeof toolCatalog {
  if (profile === 'full') return toolCatalog;
  return toolCatalog.map((tool) => ({ ...tool, summary: personalToolSummaries[tool.name] })) as unknown as typeof toolCatalog;
}

export const cliCommands = ['init', 'doctor', 'doctor clients', 'doctor client', 'clients plan', 'clients install', 'clients restore', 'rebuild', 'migrate', 'takeover', 'baseline', 'ui', 'export', 'connect'] as const;
export const humanOnlyCommands = ['baseline approve'] as const;
