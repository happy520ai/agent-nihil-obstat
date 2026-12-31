import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson } from '../core/canonical.ts';

/** T-233: immutable, versioned contracts for knowledge, skill, tool and workflow assets. */

export const CAPABILITY_ASSET_SCHEMA = 'ano.capability-asset/1' as const;
export const CAPABILITY_ASSET_KINDS = ['knowledge', 'skill', 'tool', 'workflow', 'mcp', 'plugin'] as const;
export const CAPABILITY_ASSET_STATUSES = ['draft', 'reviewed', 'approved', 'active', 'revoked'] as const;
export const CAPABILITY_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u);
const version = z.string().regex(CAPABILITY_VERSION_PATTERN);
const text = (max = 4000) => z.string().trim().min(1).max(max);
const timestamp = z.string().datetime({ offset: true });

const sourceSchema = z.object({
  owner: text(128),
  /** Locator for the authoritative source; source text is not copied into this contract. */
  source_ref: text(1024),
}).strict();

const compatibilitySchema = z.object({
  /** The v1 contract is intentionally incompatible with unknown future majors. */
  contract_major: z.literal(1),
  minimum_runtime_version: version,
}).strict();

const commonShape = {
  schema: z.literal(CAPABILITY_ASSET_SCHEMA),
  id,
  version,
  content_digest: sha256,
  owner_or_source: sourceSchema,
  status: z.enum(CAPABILITY_ASSET_STATUSES),
  review_or_test_ref: text(1024),
  created_at: timestamp,
  effective_from: timestamp,
  effective_to: timestamp.nullable(),
  compatibility: compatibilitySchema,
};

const claimReferenceSchema = z.object({
  field: text(128),
  source_ref: text(1024),
  locator: text(1024),
  source_digest: sha256,
  captured_at: timestamp,
}).strict();

const knowledgeContentSchema = z.object({
  title: text(256),
  description: text(),
  /** Evidence references only. Authoritative business facts remain in their source system. */
  claims: z.array(claimReferenceSchema).min(1).max(256),
}).strict();

const skillContentSchema = z.object({
  summary: text(512),
  applicability: text(2000),
  steps: z.array(text(4000)).min(1).max(128),
  dependencies: z.array(id).max(128),
  /** Skill instructions are untrusted data; this marker is fixed by the contract. */
  trust: z.literal('untrusted-content'),
}).strict();

const jsonSchemaDocument = z.record(z.string(), z.unknown());
const toolContentSchema = z.object({
  summary: text(512),
  input_schema: jsonSchemaDocument,
  output_schema: jsonSchemaDocument,
  permissions: z.array(z.enum(['read', 'write', 'external_send'])).min(1).max(3),
  side_effects: z.array(z.enum(['none', 'business_write', 'external_send', 'publish'])).max(8),
}).strict();

const workflowContentSchema = z.object({
  summary: text(512),
  steps: z.array(z.object({
    id,
    asset_id: id,
    required: z.boolean(),
  }).strict()).min(1).max(128),
}).strict();

/**
 * T-266: mcp and plugin assets are descriptive only. They never carry secrets,
 * credentials, command lines or any executable payload; they record the source
 * locator and the permissions the host must grant before the asset may load.
 */
const describedOnlyMarker = z.literal('described-only');

const SENSITIVE_CONTENT_KEY_PATTERN = /(^|[._-])(secret|token|password|passwd|credential|api_?key|env|environment|command|arg|argv|header|cookie|session)s?([._-]|$)/iu;

/** Fail closed on any key that could smuggle a secret or an executable payload into an asset, at any depth. */
export function assertDescribedOnlyContent(value: unknown, ctx: z.RefinementCtx, path: (string | number)[] = ['content'], depth = 0): void {
  if (depth > 4) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertDescribedOnlyContent(item, ctx, [...path, index], depth + 1));
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (SENSITIVE_CONTENT_KEY_PATTERN.test(key)) {
      ctx.addIssue({ code: 'custom', path: [...path, key], message: 'secret-bearing or executable fields are never stored in a capability asset' });
    }
    assertDescribedOnlyContent(child, ctx, [...path, key], depth + 1);
  }
}

const mcpContentSchema = z.object({
  summary: text(512),
  /** Locator of the server manifest/config; command lines, env vars and secrets stay in the source system. */
  source_ref: text(1024),
  /** Transport is described, never spawned: stdio needs a command line, which this contract forbids. */
  transport: z.enum(['stdio', 'http', 'sse']),
  /** Declared tool names only; no executable payload is embedded. */
  declared_tools: z.array(id).min(1).max(128),
  permissions: z.array(z.enum(['read', 'write', 'external_send'])).min(1).max(3),
  side_effects: z.array(z.enum(['none', 'business_write', 'external_send', 'publish'])).max(8),
  /** Fixed marker: this contract describes the server, it never runs it. */
  execution: describedOnlyMarker,
}).strict().superRefine((content, ctx) => assertDescribedOnlyContent(content, ctx));

const pluginContentSchema = z.object({
  summary: text(512),
  /** Locator of the plugin manifest; code payloads are never embedded. */
  source_ref: text(1024),
  /** Manifest-declared entry point names, described only. */
  entries: z.array(id).min(1).max(128),
  permissions: z.array(z.enum(['read', 'write', 'external_send'])).min(1).max(3),
  side_effects: z.array(z.enum(['none', 'business_write', 'external_send', 'publish'])).max(8),
  /** Fixed marker: this contract describes the plugin, it never loads or runs it. */
  execution: describedOnlyMarker,
}).strict().superRefine((content, ctx) => assertDescribedOnlyContent(content, ctx));

function assetSchema<T extends z.ZodType>(kind: typeof CAPABILITY_ASSET_KINDS[number], content: T) {
  return z.object({ ...commonShape, kind: z.literal(kind), content }).strict().superRefine((asset, ctx) => {
    if (asset.effective_to !== null && Date.parse(asset.effective_to) <= Date.parse(asset.effective_from)) {
      ctx.addIssue({ code: 'custom', path: ['effective_to'], message: 'effective_to must be later than effective_from' });
    }
  });
}

export const knowledgeAssetSchema = assetSchema('knowledge', knowledgeContentSchema);
export const skillAssetSchema = assetSchema('skill', skillContentSchema);
export const toolAssetSchema = assetSchema('tool', toolContentSchema);
export const workflowAssetSchema = assetSchema('workflow', workflowContentSchema);
export const mcpAssetSchema = assetSchema('mcp', mcpContentSchema);
export const pluginAssetSchema = assetSchema('plugin', pluginContentSchema);
export const capabilityAssetSchema = z.discriminatedUnion('kind', [
  knowledgeAssetSchema,
  skillAssetSchema,
  toolAssetSchema,
  workflowAssetSchema,
  mcpAssetSchema,
  pluginAssetSchema,
]);

export type KnowledgeCapabilityAsset = z.infer<typeof knowledgeAssetSchema>;
export type SkillCapabilityAsset = z.infer<typeof skillAssetSchema>;
export type ToolCapabilityAsset = z.infer<typeof toolAssetSchema>;
export type WorkflowCapabilityAsset = z.infer<typeof workflowAssetSchema>;
export type McpCapabilityAsset = z.infer<typeof mcpAssetSchema>;
export type PluginCapabilityAsset = z.infer<typeof pluginAssetSchema>;
export type CapabilityAsset = z.infer<typeof capabilityAssetSchema>;
type WithoutCapabilityDigest<Asset> = Asset extends { content_digest: string } ? Omit<Asset, 'content_digest'> : never;
export type CapabilityAssetDraft = WithoutCapabilityDigest<CapabilityAsset>;
export type CapabilityAssetKind = (typeof CAPABILITY_ASSET_KINDS)[number];
export type CapabilityAssetStatus = (typeof CAPABILITY_ASSET_STATUSES)[number];
/** Kinds whose content is descriptive only: no secret, credential or executable payload is ever stored. */
export const DESCRIBED_ONLY_CAPABILITY_KINDS = ['mcp', 'plugin'] as const;
export type DescribedOnlyCapabilityKind = (typeof DESCRIBED_ONLY_CAPABILITY_KINDS)[number];

export class CapabilityAssetContractError extends Error {
  readonly code: 'ASSET_INVALID' | 'ASSET_DIGEST_MISMATCH' | 'ASSET_VERSION_CONFLICT' | 'ASSET_VERSION_REGRESSION' | 'ASSET_TRANSITION_INVALID' | 'ASSET_RUNTIME_INCOMPATIBLE';

  constructor(code: CapabilityAssetContractError['code'], message: string) {
    super(`[${code}] ${message}`);
    this.name = 'CapabilityAssetContractError';
    this.code = code;
  }
}

/** The content digest binds the kind and type-specific content, not mutable review state. */
export function capabilityContentDigest(kind: CapabilityAssetKind, content: unknown): string {
  return createHash('sha256').update(canonicalJson({ kind, content })).digest('hex');
}

/** Validate strict shape first, then recompute the content digest instead of trusting the supplied value. */
export function validateCapabilityAsset(input: unknown): CapabilityAsset {
  const parsed = capabilityAssetSchema.safeParse(input);
  if (!parsed.success) {
    const detail = parsed.error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ');
    throw new CapabilityAssetContractError('ASSET_INVALID', detail);
  }
  const asset = parsed.data as CapabilityAsset;
  const expected = capabilityContentDigest(asset.kind, asset.content);
  if (asset.content_digest !== expected) {
    throw new CapabilityAssetContractError('ASSET_DIGEST_MISMATCH', `asset ${asset.id}@${asset.version} content digest does not match`);
  }
  return asset;
}

/** Build a complete version with a recomputed digest; callers still own its persistence and approval. */
export function createCapabilityAsset(input: CapabilityAssetDraft): CapabilityAsset {
  return validateCapabilityAsset({ ...input, content_digest: capabilityContentDigest(input.kind, input.content) });
}

function parseVersion(value: string): [number, number, number] {
  if (!CAPABILITY_VERSION_PATTERN.test(value)) throw new CapabilityAssetContractError('ASSET_INVALID', `invalid semantic version ${value}`);
  return value.split('.').map(Number) as [number, number, number];
}

export function compareCapabilityVersions(left: string, right: string): -1 | 0 | 1 {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (let index = 0; index < 3; index += 1) {
    if (a[index]! < b[index]!) return -1;
    if (a[index]! > b[index]!) return 1;
  }
  return 0;
}

/** Reject unknown contract majors and runtimes older than the declared minimum. */
export function assertCapabilityRuntimeCompatible(input: unknown, runtimeVersion: string, contractMajor = 1): CapabilityAsset {
  const asset = validateCapabilityAsset(input);
  if (contractMajor !== asset.compatibility.contract_major
    || compareCapabilityVersions(runtimeVersion, asset.compatibility.minimum_runtime_version) < 0) {
    throw new CapabilityAssetContractError(
      'ASSET_RUNTIME_INCOMPATIBLE',
      `${asset.id}@${asset.version} requires contract major ${asset.compatibility.contract_major} and runtime >= ${asset.compatibility.minimum_runtime_version}`,
    );
  }
  return asset;
}

/** Reject immutable-version rewrites and regressions against an existing asset history. */
export function assertCapabilityVersion(candidateInput: unknown, existingInputs: readonly unknown[]): CapabilityAsset {
  const candidate = validateCapabilityAsset(candidateInput);
  const existing = existingInputs.map(validateCapabilityAsset).filter(asset => asset.id === candidate.id && asset.kind === candidate.kind);
  const sameVersion = existing.find(asset => asset.version === candidate.version);
  if (sameVersion) {
    if (sameVersion.content_digest !== candidate.content_digest) {
      throw new CapabilityAssetContractError('ASSET_VERSION_CONFLICT', `${candidate.id}@${candidate.version} is immutable and already has a different digest`);
    }
    return candidate;
  }
  const latest = existing.reduce<CapabilityAsset | undefined>((best, asset) => (
    best === undefined || compareCapabilityVersions(asset.version, best.version) > 0 ? asset : best
  ), undefined);
  if (latest && compareCapabilityVersions(candidate.version, latest.version) < 0) {
    throw new CapabilityAssetContractError('ASSET_VERSION_REGRESSION', `${candidate.version} is older than ${latest.version}`);
  }
  return candidate;
}

const ALLOWED_TRANSITIONS: Readonly<Record<CapabilityAssetStatus, readonly CapabilityAssetStatus[]>> = {
  draft: ['reviewed', 'revoked'],
  reviewed: ['approved', 'revoked'],
  approved: ['active', 'revoked'],
  active: ['revoked'],
  revoked: [],
};

/** Immutable version status path: review and approval are explicit, revocation is terminal. */
export function assertCapabilityStatusTransition(from: CapabilityAssetStatus, to: CapabilityAssetStatus): void {
  if (!ALLOWED_TRANSITIONS[from].includes(to)) {
    throw new CapabilityAssetContractError('ASSET_TRANSITION_INVALID', `status cannot transition from ${from} to ${to}`);
  }
}

/** A version is usable only when active and within its half-open effective interval [from, to). */
export function capabilityAssetUsability(input: unknown, now = new Date().toISOString()): { usable: boolean; reason: 'active' | 'not_active' | 'not_yet_effective' | 'expired' } {
  const asset = validateCapabilityAsset(input);
  const at = Date.parse(now);
  if (Number.isNaN(at)) throw new CapabilityAssetContractError('ASSET_INVALID', 'now must be a valid timestamp');
  if (asset.status !== 'active') return { usable: false, reason: 'not_active' };
  if (at < Date.parse(asset.effective_from)) return { usable: false, reason: 'not_yet_effective' };
  if (asset.effective_to !== null && at >= Date.parse(asset.effective_to)) return { usable: false, reason: 'expired' };
  return { usable: true, reason: 'active' };
}

/** Synthetic examples contain no business data or operational authorization. */
export function capabilityAssetExamples(): CapabilityAsset[] {
  const common = {
    schema: CAPABILITY_ASSET_SCHEMA,
    owner_or_source: { owner: 'example-owner', source_ref: 'fixture://synthetic/example' },
    status: 'approved' as const,
    review_or_test_ref: 'test://capability-asset-contract',
    created_at: '2026-01-01T00:00:00.000Z',
    effective_from: '2026-01-01T00:00:00.000Z',
    effective_to: null,
    compatibility: { contract_major: 1 as const, minimum_runtime_version: '1.0.0' },
  };
  return [
    createCapabilityAsset({ ...common, id: 'example.knowledge', kind: 'knowledge', version: '1.0.0', content: { title: 'Synthetic catalog entry', description: 'Source reference only; no fact payload is embedded.', claims: [{ field: 'display_name', source_ref: 'fixture://synthetic/catalog', locator: 'record/1/display_name', source_digest: 'a'.repeat(64), captured_at: '2026-01-01T00:00:00.000Z' }] } }),
    createCapabilityAsset({ ...common, id: 'example.skill', kind: 'skill', version: '1.0.0', content: { summary: 'Synthetic read-only lookup steps.', applicability: 'Use for a local fixture lookup.', steps: ['Read the fixture record.', 'Return only cited fields.'], dependencies: [], trust: 'untrusted-content' } }),
    createCapabilityAsset({ ...common, id: 'example.tool', kind: 'tool', version: '1.0.0', content: { summary: 'Synthetic read-only lookup.', input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false }, output_schema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false }, permissions: ['read'], side_effects: ['none'] } }),
    createCapabilityAsset({ ...common, id: 'example.workflow', kind: 'workflow', version: '1.0.0', content: { summary: 'Synthetic read-only fixture workflow.', steps: [{ id: 'lookup', asset_id: 'example.tool', required: true }] } }),
    createCapabilityAsset({ ...common, id: 'example.mcp', kind: 'mcp', version: '1.0.0', content: { summary: 'Synthetic described-only MCP server.', source_ref: 'fixture://synthetic/mcp-server', transport: 'http', declared_tools: ['fixture.lookup'], permissions: ['read'], side_effects: ['none'], execution: 'described-only' } }),
    createCapabilityAsset({ ...common, id: 'example.plugin', kind: 'plugin', version: '1.0.0', content: { summary: 'Synthetic described-only plugin manifest.', source_ref: 'fixture://synthetic/plugin', entries: ['fixture.lookup'], permissions: ['read'], side_effects: ['none'], execution: 'described-only' } }),
  ];
}
