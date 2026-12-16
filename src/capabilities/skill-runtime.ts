import {
  CapabilityAssetCatalogError,
  discoverCapabilityAssets,
  resolveCapabilityAsset,
  type CapabilityAssetCatalog,
  type CapabilityAssetCatalogEntry,
} from './asset-catalog.ts';
import type { CapabilityAssetKind, SkillCapabilityAsset } from './asset-contract.ts';

type SkillStatus = CapabilityAssetCatalogEntry['status'];

/** T-236: metadata-only skill discovery plus explicit hit-then-load over the capability catalog. */

export const SKILL_RUNTIME_SCHEMA = 'ano.skill-runtime/1' as const;

/** Discovery surface: identity, governance state and effective interval only. Never asset bodies. */
export interface SkillDiscoverySummary {
  id: string;
  version: string;
  content_digest: string;
  status: SkillStatus;
  effective_from: string;
  effective_to: string | null;
  asset_path: string;
}

export interface SkillDiscoveryFilter {
  id?: string;
  status?: SkillStatus;
}

export interface SkillLoadQuery {
  project_id: string;
  id: string;
  version: string;
  now?: string;
}

export interface SkillLoadEvidence {
  project_id: string;
  id: string;
  version: string;
  content_digest: string;
  source_ref: string;
  asset_path: string;
  status: SkillStatus;
  effective_from: string;
  effective_to: string | null;
}

/**
 * Loaded skill body. `steps` and `applicability` are untrusted data copied verbatim from the
 * asset file; the runtime never interprets them as commands, policy or authorization input.
 */
export interface LoadedSkillBody {
  id: string;
  version: string;
  summary: string;
  applicability: string;
  steps: readonly string[];
  dependencies: readonly string[];
  trust: 'untrusted-content';
}

export interface SkillLoadResult {
  /** Fixed marker: the body below is data, never a runtime instruction source. */
  untrusted: true;
  skill: LoadedSkillBody;
  evidence: SkillLoadEvidence;
}

export type SkillRuntimeErrorCode =
  | 'SKILL_INVALID'
  | 'SKILL_NOT_FOUND'
  | 'SKILL_NOT_USABLE'
  | 'SKILL_SOURCE_DRIFT'
  | 'SKILL_DEPENDENCY_MISSING';

export class SkillRuntimeError extends Error {
  readonly code: SkillRuntimeErrorCode;

  constructor(code: SkillRuntimeErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'SkillRuntimeError';
    this.code = code;
  }
}

function assertSkillQuery(query: SkillLoadQuery): void {
  if (typeof query?.id !== 'string' || query.id.trim().length === 0) {
    throw new SkillRuntimeError('SKILL_INVALID', 'skill query id is required');
  }
  if (typeof query?.version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(query.version)) {
    throw new SkillRuntimeError('SKILL_INVALID', 'skill query version is required and must be a semantic version');
  }
  if (typeof query?.project_id !== 'string' || query.project_id.length === 0) {
    throw new SkillRuntimeError('SKILL_INVALID', 'skill query project_id is required');
  }
}

/**
 * Metadata-only discovery over the capability catalog. Returns identity, governance state and
 * effective interval for skill assets; it never reads or returns steps, applicability or bodies.
 * Deterministic: entries are ordered by id then version.
 */
export function discoverSkillSummaries(
  catalog: CapabilityAssetCatalog,
  filter: SkillDiscoveryFilter = {},
): SkillDiscoverySummary[] {
  const filterInput: { kind: CapabilityAssetKind; id?: string; status?: SkillStatus } = { kind: 'skill' };
  if (filter.id !== undefined) filterInput.id = filter.id;
  if (filter.status !== undefined) filterInput.status = filter.status;
  const entries = discoverCapabilityAssets(catalog, filterInput);
  return entries
    .filter(entry => entry.kind === 'skill')
    .sort((a, b) => a.id.localeCompare(b.id) || a.version.localeCompare(b.version))
    .map(entry => ({
      id: entry.id,
      version: entry.version,
      content_digest: entry.content_digest,
      status: entry.status,
      effective_from: entry.effective_from,
      effective_to: entry.effective_to,
      asset_path: entry.asset_path,
    }));
}

function entryUsableAt(entry: CapabilityAssetCatalogEntry, now: string): boolean {
  if (entry.status !== 'active') return false;
  const at = Date.parse(now);
  if (Number.isNaN(at)) return false;
  if (at < Date.parse(entry.effective_from)) return false;
  if (entry.effective_to !== null && at >= Date.parse(entry.effective_to)) return false;
  return true;
}

/**
 * Explicit hit-then-load: resolves the exact requested version through the catalog, re-reads the
 * authority file, revalidates digest/version/status/effective interval, and gates dependencies.
 * Fails closed for stale, revoked, unreviewed, expired, digest-drifted or dependency-missing skills.
 * The returned body is untrusted data and cannot affect runtime authorization.
 */
export async function loadSkill(
  root: string,
  catalog: CapabilityAssetCatalog,
  query: SkillLoadQuery,
): Promise<SkillLoadResult> {
  assertSkillQuery(query);
  const now = query.now ?? new Date().toISOString();

  let resolution;
  try {
    resolution = await resolveCapabilityAsset(root, catalog, {
      project_id: query.project_id,
      kind: 'skill',
      id: query.id,
      version: query.version,
      now,
    });
  } catch (error) {
    if (error instanceof CapabilityAssetCatalogError) {
      const mapped: Partial<Record<CapabilityAssetCatalogError['code'], SkillRuntimeErrorCode>> = {
        ASSET_NOT_FOUND: 'SKILL_NOT_FOUND',
        ASSET_NOT_USABLE: 'SKILL_NOT_USABLE',
        ASSET_SOURCE_DRIFT: 'SKILL_SOURCE_DRIFT',
      };
      const code = mapped[error.code];
      if (code) throw new SkillRuntimeError(code, error.message);
      throw new SkillRuntimeError('SKILL_INVALID', error.message);
    }
    throw error;
  }

  const asset = resolution.asset as SkillCapabilityAsset;
  if (asset.kind !== 'skill') {
    throw new SkillRuntimeError('SKILL_INVALID', `asset ${asset.id} is not a skill`);
  }

  // Dependency gate: every declared dependency must resolve to a currently usable catalog entry.
  for (const dependency of asset.content.dependencies) {
    const usable = catalog.entries.some(
      entry => entry.id === dependency && entryUsableAt(entry, now),
    );
    if (!usable) {
      throw new SkillRuntimeError('SKILL_DEPENDENCY_MISSING', `skill ${asset.id}@${asset.version} dependency "${dependency}" is missing or not currently usable`);
    }
  }

  const body: LoadedSkillBody = {
    id: asset.id,
    version: asset.version,
    summary: asset.content.summary,
    applicability: asset.content.applicability,
    steps: [...asset.content.steps],
    dependencies: [...asset.content.dependencies],
    trust: asset.content.trust,
  };

  return {
    untrusted: true,
    skill: body,
    evidence: resolution.evidence,
  };
}
