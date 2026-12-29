import { z } from 'zod';
import { policySchema } from './policy.ts';
import { blastRadiusSchema, evidenceSchema, ownershipSchema, structureEvidenceSchema, targetMatrixSummarySchema, type Evidence, type TaskVerdict } from './types.ts';

const freshnessSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('fresh'), stale: z.literal(0) }).strict(),
  z.object({ status: z.literal('stale'), stale: z.number().int().nonnegative() }).strict(),
  z.object({ status: z.literal('degraded'), stale: z.number().int().nonnegative(), reasons: z.array(z.string()) }).strict(),
]);
const graphCaveatsSchema = z.object({
  edgeCounts: z.object({
    'value-confirmed': z.number().int().nonnegative(),
    'type-only': z.number().int().nonnegative(),
    unknown: z.number().int().nonnegative(),
  }).strict(),
  heuristicEdges: z.number().int().nonnegative(),
  unknownRatio: z.number().nonnegative(),
  filesWithUnresolvableDynamicLoads: z.number().int().nonnegative(),
  dynamicLoadCount: z.number().int().nonnegative(),
  degradedReasons: z.array(z.string()),
  callEdges: z.number().int().nonnegative().optional(),
  resolvedCallEdges: z.number().int().nonnegative().optional(),
  heuristicCallEdges: z.number().int().nonnegative().optional(),
  typeOnlyCallSites: z.number().int().nonnegative().optional(),
  unresolvedCallSites: z.number().int().nonnegative().optional(),
  // Symbols produced by CommonJS export extraction (ADR-010 §7.1); counts only, no payload data.
  commonjsExports: z.number().int().nonnegative().optional(),
  // ADR-010 §7.3 blind-spot evidence: zero unresolved loads never implies zero blind spots.
  semanticGaps: z.array(z.object({
    file: z.string(),
    line: z.number().int().nonnegative(),
    pattern: z.string(),
    reason: z.string(),
  }).strict()).optional(),
  dynamicLoadKinds: z.object({
    resolved: z.number().int().nonnegative(),
    heuristic: z.number().int().nonnegative(),
    unknown: z.number().int().nonnegative(),
  }).strict().optional(),
  dynamicLoadSites: z.array(z.object({
    file: z.string(),
    line: z.number().int().nonnegative(),
    pattern: z.enum(['dynamic-import', 'require', 'computed-require', 'registry-scan', 'reflection', 'eval']),
    tier: z.enum(['resolved', 'heuristic', 'unknown']),
    reason: z.string(),
    target: z.string().optional(),
  }).strict()).optional(),
  registryFiles: z.array(z.string()).optional(),
  reflectionFiles: z.array(z.string()).optional(),
  zeroSymbolFiles: z.array(z.string()).optional(),
}).strict();
// The schema validates the wire shape strictly; the cast only aligns zod's
// optional-field inference (`T | undefined`) with the interface under
// exactOptionalPropertyTypes. Runtime validation is unchanged.
export const taskVerdictSchema = z.object({
  taskId: z.string().min(1),
  status: z.enum(['done', 'blocked']),
  level: z.enum(['T0', 'T1', 'none']),
  evidenceId: z.string().uuid().optional(),
  sourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  graphRevision: z.string().min(1),
  freshness: freshnessSchema,
  blastRadius: blastRadiusSchema,
  policy: policySchema,
  caveats: graphCaveatsSchema,
  reasons: z.array(z.string()),
  ownership: ownershipSchema.optional(),
  structure: structureEvidenceSchema.optional(),
  warnings: z.array(z.string()).optional(),
  targetMatrix: targetMatrixSummarySchema.optional(),
}).strict() as unknown as z.ZodType<TaskVerdict>;

/**
 * Metadata persisted with the evidence so a retry can reuse the exact run.
 * Every field is revalidated against the current ledger, source, graph and
 * policy before reuse; a stored verdict is never returned on its own.
 */
const persistedSourceScanSchema = z.object({
  git_root: z.string().min(1),
  source_roots: z.array(z.string().min(1)).min(1),
  include_globs: z.array(z.string()),
  exclude_globs: z.array(z.string()),
  follow_links: z.boolean(),
  max_file_bytes: z.number().int().nonnegative(),
  timeout_ms: z.number().int().nonnegative(),
  max_files: z.number().int().nonnegative(),
  max_total_bytes: z.number().int().nonnegative().optional(),
  max_discover_depth: z.number().int().nonnegative(),
  on_ambiguity: z.enum(['nearest-layer', 'error']),
  require_git: z.boolean(),
  reuse: z.enum(['auto', 'always', 'never']),
}).strict();

const storedVerificationSchema = z.object({
  idem_key: z.string().min(1).max(128),
  params: z.string().min(1),
  identity: z.string().min(1),
  root: z.string().min(1),
  task_id: z.string().min(1),
  evidence_id: z.string().uuid(),
  test_files: z.array(z.string().min(1)),
  policy: policySchema,
  go_target: z.enum(['windows/amd64', 'linux/amd64', 'darwin/arm64']).optional(),
  target_matrix_id: z.string().min(1).optional(),
  go_target_proof: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  active_files_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  target_verdict: taskVerdictSchema.optional(),
  target_matrix_identity: z.string().min(1).optional(),
  scan: persistedSourceScanSchema.optional(),
  graph_revision: z.string().min(1),
  touched: z.array(z.string()),
  verdict: taskVerdictSchema,
}).strict();
export const recordedEvidenceSchema = evidenceSchema.extend({ verification: storedVerificationSchema }).strict();

export type StoredVerification = z.infer<typeof storedVerificationSchema>;
export type RecordedEvidence = Evidence & { verification: StoredVerification };
