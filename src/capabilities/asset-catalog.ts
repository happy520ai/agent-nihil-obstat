import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { canonicalJson } from '../core/canonical.ts';
import { assertProjectPath } from '../core/paths.ts';
import {
  CAPABILITY_ASSET_KINDS,
  capabilityAssetUsability,
  validateCapabilityAsset,
  type CapabilityAsset,
  type CapabilityAssetKind,
  type CapabilityAssetStatus,
} from './asset-contract.ts';

/** Rebuildable metadata-only index over authoritative capability asset files. */
export const CAPABILITY_ASSET_CATALOG_SCHEMA = 'ano.capability-asset-catalog/1' as const;
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const idSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u);
const timestampSchema = z.string().datetime({ offset: true });

/** Single source of truth for catalog kinds; keeps the entry schema in sync with the contract union. */
const capabilityKindSchema = z.enum(CAPABILITY_ASSET_KINDS);

/** Runtime narrowing: only contract kinds are catalog-indexable; anything else fails closed. */
export function isCapabilityAssetKind(value: string): value is CapabilityAssetKind {
  return (CAPABILITY_ASSET_KINDS as readonly string[]).includes(value);
}

export const capabilityAssetCatalogEntrySchema = z.object({
  id: idSchema,
  kind: capabilityKindSchema,
  version: z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u),
  content_digest: digestSchema,
  owner_or_source: z.object({ owner: z.string().min(1), source_ref: z.string().min(1) }).strict(),
  status: z.enum(['draft', 'reviewed', 'approved', 'active', 'revoked']),
  review_or_test_ref: z.string().min(1),
  effective_from: timestampSchema,
  effective_to: timestampSchema.nullable(),
  asset_path: z.string().min(1),
}).strict();

export const capabilityAssetCatalogSchema = z.object({
  schema: z.literal(CAPABILITY_ASSET_CATALOG_SCHEMA),
  project_id: digestSchema,
  built_at: timestampSchema,
  entries: z.array(capabilityAssetCatalogEntrySchema).max(100_000),
}).strict().superRefine((catalog, ctx) => {
  const seen = new Map<string, number>();
  catalog.entries.forEach((entry, index) => {
    const key = `${entry.kind}\\0${entry.id}\\0${entry.version}`;
    const previous = seen.get(key);
    if (previous !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['entries', index], message: `duplicate immutable asset version (first at ${previous})` });
    } else seen.set(key, index);
    const expected = `capabilities/assets/${entry.kind}/${entry.id}/${entry.version}.json`;
    if (entry.asset_path !== expected) {
      ctx.addIssue({ code: 'custom', path: ['entries', index, 'asset_path'], message: 'asset path does not match its immutable identity' });
    }
  });
});

export type CapabilityAssetCatalogEntry = z.infer<typeof capabilityAssetCatalogEntrySchema>;
export type CapabilityAssetCatalog = z.infer<typeof capabilityAssetCatalogSchema>;
export interface CapabilityAssetQuarantine {
  path: string;
  code: 'UNSAFE_PATH' | 'SYMLINK' | 'INVALID_ASSET' | 'PATH_MISMATCH' | 'VERSION_CONFLICT';
}
export interface CapabilityAssetCatalogBuild {
  catalog: CapabilityAssetCatalog;
  quarantined: CapabilityAssetQuarantine[];
}

export class CapabilityAssetCatalogError extends Error {
  readonly code: 'CATALOG_INVALID' | 'CATALOG_SCOPE_MISMATCH' | 'ASSET_NOT_FOUND' | 'ASSET_NOT_USABLE' | 'ASSET_SOURCE_DRIFT' | 'UNSAFE_PATH';

  constructor(code: CapabilityAssetCatalogError['code'], message: string) {
    super(`[${code}] ${message}`);
    this.name = 'CapabilityAssetCatalogError';
    this.code = code;
  }
}

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function canonicalRoot(root: string): Promise<string> {
  try { return await realpath(resolve(root)); }
  catch (error) { throw new CapabilityAssetCatalogError('UNSAFE_PATH', `project root is unavailable: ${(error as Error).message}`); }
}

function projectId(root: string): string {
  return createHash('sha256').update(resolve(root).toLowerCase()).digest('hex');
}

function metadata(asset: CapabilityAsset, assetPath: string): CapabilityAssetCatalogEntry {
  if (!isCapabilityAssetKind(asset.kind)) {
    throw new CapabilityAssetCatalogError('CATALOG_INVALID', `unsupported asset kind ${asset.kind}`);
  }
  return {
    id: asset.id,
    kind: asset.kind,
    version: asset.version,
    content_digest: asset.content_digest,
    owner_or_source: asset.owner_or_source,
    status: asset.status,
    review_or_test_ref: asset.review_or_test_ref,
    effective_from: asset.effective_from,
    effective_to: asset.effective_to,
    asset_path: assetPath,
  };
}

async function collectAssetFiles(root: string, directory: string, found: string[], quarantined: CapabilityAssetQuarantine[]): Promise<void> {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    quarantined.push({ path: relative(join(root, 'capabilities', 'assets'), directory).split(sep).join('/'), code: 'UNSAFE_PATH' });
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const absolute = join(directory, entry.name);
    const rel = relative(join(root, 'capabilities', 'assets'), absolute).split(sep).join('/');
    try { assertProjectPath(rel); }
    catch { quarantined.push({ path: rel, code: 'UNSAFE_PATH' }); continue; }
    if (entry.isSymbolicLink()) { quarantined.push({ path: rel, code: 'SYMLINK' }); continue; }
    if (entry.isDirectory()) {
      await collectAssetFiles(root, absolute, found, quarantined);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.json')) found.push(`capabilities/assets/${rel}`);
  }
}

function expectedAssetPath(asset: CapabilityAsset): string {
  return `capabilities/assets/${asset.kind}/${asset.id}/${asset.version}.json`;
}

function sortEntries(entries: CapabilityAssetCatalogEntry[]): CapabilityAssetCatalogEntry[] {
  return entries.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id) || a.version.localeCompare(b.version));
}

/** Scan and validate authority files; the returned index contains metadata and file references only. */
export async function buildCapabilityAssetCatalog(root: string, now = new Date().toISOString()): Promise<CapabilityAssetCatalogBuild> {
  const canonical = await canonicalRoot(root);
  const assetDirectory = join(canonical, 'capabilities', 'assets');
  const quarantined: CapabilityAssetQuarantine[] = [];
  let realAssets: string;
  try {
    const assetInfo = await lstat(assetDirectory);
    if (!assetInfo.isDirectory() || assetInfo.isSymbolicLink()) throw new CapabilityAssetCatalogError('UNSAFE_PATH', 'capability asset root must be a real directory');
    realAssets = await realpath(assetDirectory);
  } catch (error) {
    if (error instanceof CapabilityAssetCatalogError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') realAssets = assetDirectory;
    else throw new CapabilityAssetCatalogError('UNSAFE_PATH', 'capability asset root could not be resolved');
  }
  if (!within(canonical, realAssets) || resolve(realAssets).toLowerCase() !== resolve(assetDirectory).toLowerCase()) {
    throw new CapabilityAssetCatalogError('UNSAFE_PATH', 'capability asset directory escapes the project root');
  }
  const files: string[] = [];
  await collectAssetFiles(canonical, realAssets, files, quarantined);
  const entries: CapabilityAssetCatalogEntry[] = [];
  for (const path of files.sort()) {
    try {
      const absolute = resolve(canonical, path);
      const fileStat = await lstat(absolute);
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) throw new CapabilityAssetCatalogError('UNSAFE_PATH', 'asset file is not a regular file');
      const realFile = await realpath(absolute);
      if (!within(realAssets, realFile)) throw new CapabilityAssetCatalogError('UNSAFE_PATH', 'asset file escapes the asset directory');
      const asset = validateCapabilityAsset(JSON.parse(await readFile(realFile, 'utf8')));
      const expected = expectedAssetPath(asset);
      if (path !== expected) {
        quarantined.push({ path, code: 'PATH_MISMATCH' });
        continue;
      }
      entries.push(metadata(asset, path));
    } catch (error) {
      const code = error instanceof CapabilityAssetCatalogError && error.code === 'UNSAFE_PATH' ? 'UNSAFE_PATH' : 'INVALID_ASSET';
      quarantined.push({ path, code });
    }
  }
  const byVersion = new Map<string, CapabilityAssetCatalogEntry[]>();
  for (const entry of entries) {
    const key = `${entry.kind}\0${entry.id}\0${entry.version}`;
    byVersion.set(key, [...(byVersion.get(key) ?? []), entry]);
  }
  const conflicts = new Set([...byVersion.values()].filter(group => group.length > 1).flatMap(group => group.map(item => item.asset_path)));
  for (const path of conflicts) quarantined.push({ path, code: 'VERSION_CONFLICT' });
  const filtered = entries.filter(entry => !conflicts.has(entry.asset_path));
  const catalog = capabilityAssetCatalogSchema.parse({ schema: CAPABILITY_ASSET_CATALOG_SCHEMA, project_id: projectId(canonical), built_at: now, entries: sortEntries(filtered) });
  return { catalog, quarantined: quarantined.sort((a, b) => a.path.localeCompare(b.path) || a.code.localeCompare(b.code)) };
}

function catalogPath(root: string): string {
  return join(resolve(root), '.ano', 'capability-assets', 'catalog.json');
}

async function catalogDirectory(root: string, create: boolean): Promise<string> {
  const expectedAno = join(root, '.ano');
  const expectedDirectory = join(expectedAno, 'capability-assets');
  for (const target of [expectedAno, expectedDirectory]) {
    try {
      const info = await lstat(target);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new CapabilityAssetCatalogError('UNSAFE_PATH', 'catalog path contains a symlink or non-directory');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !create) {
        if (!create && (error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new CapabilityAssetCatalogError('CATALOG_INVALID', 'catalog directory does not exist');
        }
        throw error;
      }
      await mkdir(target);
    }
    const canonicalTarget = await realpath(target);
    const parent = target === expectedAno ? root : expectedAno;
    if (!within(parent, canonicalTarget) || resolve(canonicalTarget).toLowerCase() !== resolve(target).toLowerCase()) {
      throw new CapabilityAssetCatalogError('UNSAFE_PATH', 'catalog path resolves outside its expected project directory');
    }
  }
  return expectedDirectory;
}

/** Persist only a rebuildable metadata index; never store the source asset body here. */
export async function writeCapabilityAssetCatalog(root: string, catalogInput: unknown): Promise<void> {
  const canonical = await canonicalRoot(root);
  const parsed = capabilityAssetCatalogSchema.safeParse(catalogInput);
  if (!parsed.success) throw new CapabilityAssetCatalogError('CATALOG_INVALID', 'catalog schema is invalid');
  if (parsed.data.project_id !== projectId(canonical)) throw new CapabilityAssetCatalogError('CATALOG_SCOPE_MISMATCH', 'catalog belongs to another project');
  for (const entry of parsed.data.entries) {
    try { assertProjectPath(entry.asset_path); }
    catch { throw new CapabilityAssetCatalogError('UNSAFE_PATH', `invalid asset path ${entry.asset_path}`); }
  }
  const destination = catalogPath(canonical);
  const directory = await catalogDirectory(canonical, true);
  if (dirname(destination) !== directory) throw new CapabilityAssetCatalogError('UNSAFE_PATH', 'unexpected catalog destination');
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${canonicalJson(parsed.data)}\n`, { encoding: 'utf8', flag: 'wx' });
    await rename(temporary, destination);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/** Read a persisted index only when it is bound to this canonical project root. */
export async function readCapabilityAssetCatalog(root: string): Promise<CapabilityAssetCatalog> {
  const canonical = await canonicalRoot(root);
  await catalogDirectory(canonical, false);
  let parsed: unknown;
  try { parsed = JSON.parse(await readFile(catalogPath(canonical), 'utf8')); }
  catch (error) { throw new CapabilityAssetCatalogError('CATALOG_INVALID', `catalog is missing or unreadable: ${(error as Error).message}`); }
  const result = capabilityAssetCatalogSchema.safeParse(parsed);
  if (!result.success) throw new CapabilityAssetCatalogError('CATALOG_INVALID', 'catalog schema is invalid');
  if (result.data.project_id !== projectId(canonical)) throw new CapabilityAssetCatalogError('CATALOG_SCOPE_MISMATCH', 'catalog belongs to another project');
  return result.data;
}

export interface CapabilityAssetQuery {
  project_id: string;
  kind: CapabilityAssetKind;
  id: string;
  version: string;
  now?: string;
}

export interface CapabilityAssetResolution {
  asset: CapabilityAsset;
  evidence: {
    project_id: string;
    kind: CapabilityAssetKind;
    id: string;
    version: string;
    content_digest: string;
    source_ref: string;
    asset_path: string;
    status: CapabilityAssetStatus;
    effective_from: string;
    effective_to: string | null;
  };
}

/** Exact-version lookup re-reads the authority file and rejects stale indexes or non-active assets. */
export async function resolveCapabilityAsset(root: string, catalog: CapabilityAssetCatalog, query: CapabilityAssetQuery): Promise<CapabilityAssetResolution> {
  const canonical = await canonicalRoot(root);
  const localProjectId = projectId(canonical);
  if (catalog.project_id !== localProjectId || query.project_id !== localProjectId) {
    throw new CapabilityAssetCatalogError('CATALOG_SCOPE_MISMATCH', 'asset query or catalog belongs to another project');
  }
  const entry = catalog.entries.find(item => item.kind === query.kind && item.id === query.id && item.version === query.version);
  if (!entry) throw new CapabilityAssetCatalogError('ASSET_NOT_FOUND', `no ${query.kind} asset ${query.id}@${query.version}`);
  try { assertProjectPath(entry.asset_path); }
  catch { throw new CapabilityAssetCatalogError('UNSAFE_PATH', 'catalog entry path is not project-relative'); }
  const absolute = resolve(canonical, entry.asset_path);
  if (!within(canonical, absolute)) throw new CapabilityAssetCatalogError('UNSAFE_PATH', 'catalog entry escapes the project root');
  let asset: CapabilityAsset;
  try {
    const fileInfo = await lstat(absolute);
    if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) throw new Error('authority asset is not a regular file');
    const realFile = await realpath(absolute);
    if (!within(join(canonical, 'capabilities', 'assets'), realFile)) throw new Error('asset file escaped its authority directory');
    asset = validateCapabilityAsset(JSON.parse(await readFile(realFile, 'utf8')));
  } catch (error) {
    throw new CapabilityAssetCatalogError('ASSET_SOURCE_DRIFT', `authority asset cannot be validated: ${(error as Error).message}`);
  }
  if (asset.id !== entry.id || asset.kind !== entry.kind || asset.version !== entry.version || asset.content_digest !== entry.content_digest) {
    throw new CapabilityAssetCatalogError('ASSET_SOURCE_DRIFT', 'authority asset no longer matches its catalog binding');
  }
  const usability = capabilityAssetUsability(asset, query.now);
  if (!usability.usable) throw new CapabilityAssetCatalogError('ASSET_NOT_USABLE', `asset is ${usability.reason}; active reviewed version required`);
  return {
    asset,
    evidence: {
      project_id: localProjectId,
      kind: asset.kind,
      id: asset.id,
      version: asset.version,
      content_digest: asset.content_digest,
      source_ref: asset.owner_or_source.source_ref,
      asset_path: entry.asset_path,
      status: asset.status,
      effective_from: asset.effective_from,
      effective_to: asset.effective_to,
    },
  };
}

/** Metadata-only discovery; it never reads or returns asset bodies. */
export function discoverCapabilityAssets(catalog: CapabilityAssetCatalog, filter: { kind?: CapabilityAssetKind; id?: string; status?: CapabilityAssetStatus } = {}): CapabilityAssetCatalogEntry[] {
  const parsed = capabilityAssetCatalogSchema.safeParse(catalog);
  if (!parsed.success) throw new CapabilityAssetCatalogError('CATALOG_INVALID', 'catalog schema is invalid');
  return parsed.data.entries
    .filter(entry => (filter.kind === undefined || entry.kind === filter.kind)
      && (filter.id === undefined || entry.id === filter.id)
      && (filter.status === undefined || entry.status === filter.status))
    .map(entry => ({ ...entry, owner_or_source: { ...entry.owner_or_source } }));
}
