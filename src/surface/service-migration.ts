import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { backupHash, backupProject, listBackups, restoreProject, verifyBackup } from '../connect/backup.ts';
import { assertLegacyWriteAllowed } from '../connect/capabilities.ts';
import { sha256Hex } from '../connect/canonical.ts';
import { readCutover, writeCutover } from '../connect/cutover.ts';
import { removeManagedInstructions, renderDefaultManagedInstructions, updateManagedInstructions } from '../connect/managed-instructions.ts';
import { resolveRoot } from '../connect/paths.ts';
import { runTakeover, TAKEOVER_STATUS_SCHEMA, takeoverStatus } from '../connect/takeover.ts';
import { createAuthorization, TAKEOVER_SCOPES, type TakeoverScope } from '../connect/takeover-policy.ts';
import { applyStateTransition, loadAuthorization, loadPolicy, saveAuthorization } from '../connect/takeover-store.ts';
import { detectLegacyDrift } from '../connect/watch.ts';
import { migrateProject, planMigration, reconcileMigration, resolveMigrationPmRoot, resolveMigrationRoot, type MigrationOptions } from '../ledger/migrate.ts';
import { assertTakeoverAllowsNativeWrite, readTakeoverSurface } from './memory.ts';

/**
 * Read-only migration preview; never opens or creates a ledger.
 *
 * The PM source is the repository-root `.pm`; a `.pm` below a discovered Node
 * package (`server/.pm`) is reported in `ignoredPmRoots` and never read.
 */
export async function migratePlanSurface(root: string): Promise<Record<string, unknown>> {
  const resolved = await resolveMigrationRoot(root);
  return {
    ...planMigration(resolved.pmRoot),
    rootResolution: resolved.rootResolution,
    ignoredPmRoots: resolved.ignoredPmRoots,
  };
}

/** Read-only reconciliation of PM task ids against committed ledger tasks. */
export async function migrateReconcileSurface(root: string): Promise<Record<string, unknown>> {
  const resolved = await resolveMigrationRoot(root);
  return {
    ...reconcileMigration(resolved.pmRoot),
    rootResolution: resolved.rootResolution,
    ignoredPmRoots: resolved.ignoredPmRoots,
  };
}

/**
 * Apply a migration plan. `expected_source_digest` must be the digest returned
 * by a prior plan; the source is re-hashed before any ledger write and a stale
 * plan is refused. The ledger is created at the repository-root PM root.
 */
export async function migrateApplySurface(root: string, input: Record<string, unknown>, idemKey: string): Promise<Record<string, unknown>> {
  const resolved = await resolveMigrationRoot(root);
  const projectRoot = resolved.pmRoot;
  // T-072: the legacy PM→ANO migration write is gated by the takeover state.
  // `recovery` and an unreadable policy fail closed; `enforced` refuses the
  // legacy migration path because ANO is already the primary writer.
  assertTakeoverAllowsNativeWrite(projectRoot);
  assertLegacyConnectWriteAllowed(projectRoot);
  const options: MigrationOptions = {
    actor: 'ano-migrate',
    sessionId: idemKey,
    ...(typeof input.expected_source_digest === 'string' ? { expectedSourceDigest: input.expected_source_digest } : {}),
    ...(input.on_conflict === 'skip' ? { onConflict: 'skip' as const } : {}),
  };
  const result = await migrateProject(projectRoot, options);
  return {
    ...result,
    reconciled: reconcileMigration(projectRoot),
    rootResolution: resolved.rootResolution,
    ignoredPmRoots: resolved.ignoredPmRoots,
  };
}

/** Create a verified local backup of the repository-root `.pm` and ledger. */
export async function migrateBackupSurface(root: string, input: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const projectRoot = resolveMigrationPmRoot(resolveRoot(root));
  const manifest = await backupProject(projectRoot, typeof input.id === 'string' && input.id ? input.id : undefined);
  return { ...manifest, hash: backupHash(manifest), verification: await verifyBackup(projectRoot, manifest.id) };
}

export async function migrateRestoreSurface(root: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const projectRoot = resolveMigrationPmRoot(resolveRoot(root));
  const id = typeof input.backup_id === 'string' ? input.backup_id : '';
  if (!id) throw new Error('backup_id is required');
  const manifest = await restoreProject(projectRoot, id);
  return { ...manifest, hash: backupHash(manifest), restored: true };
}

export async function migrateBackupsSurface(root: string): Promise<Record<string, unknown>> {
  const projectRoot = resolveMigrationPmRoot(resolveRoot(root));
  const backups = await listBackups(projectRoot);
  return {
    backups: await Promise.all(backups.map(async (manifest) => ({
      id: manifest.id,
      createdAt: manifest.createdAt,
      hash: backupHash(manifest),
      pm: manifest.pm.length,
      ledger: manifest.ledger.length,
      verification: await verifyBackup(projectRoot, manifest.id),
    }))),
  };
}

export async function cutoverStatusSurface(root: string): Promise<Record<string, unknown>> {
  const projectRoot = resolveMigrationPmRoot(resolveRoot(root));
  const cutover = await readCutover(projectRoot);
  return { confirmed: cutover !== undefined, ...(cutover ?? {}) };
}

/** Named human confirmation binding a source digest and backup; never disables pm-mcp. */
export async function cutoverConfirmSurface(root: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const projectRoot = resolveMigrationPmRoot(resolveRoot(root));
  const name = typeof input.name === 'string' ? input.name : '';
  const role = typeof input.role === 'string' ? input.role : '';
  const statement = typeof input.statement === 'string' ? input.statement : '';
  const sourceDigest = typeof input.source_digest === 'string' ? input.source_digest : '';
  const backupId = typeof input.backup_id === 'string' ? input.backup_id : '';
  if (!name || !role || !statement) throw new Error('name, role and statement are required');
  if (!/^[0-9a-f]{64}$/iu.test(sourceDigest)) throw new Error('source_digest must be a sha256 hex digest');
  if (!backupId) throw new Error('backup_id is required');
  const verification = await verifyBackup(projectRoot, backupId);
  if (!verification.ok) throw new Error(`Refusing cutover: backup ${backupId} failed verification (${verification.errors.join(', ')})`);
  const manifest = (await listBackups(projectRoot)).find((item) => item.id === backupId);
  if (!manifest) throw new Error(`Unknown backup: ${backupId}`);
  const confirmation = await writeCutover(projectRoot, {
    sourceDigest,
    backupId,
    backupHash: backupHash(manifest),
    name,
    role,
    statement,
  });
  return { ...confirmation };
}

// ============================================================================
// ADR-006 / T-072: explicit takeover lifecycle surfaces for the CLI and MCP.
//
// These functions only compose the frozen T-066/T-067/T-068 primitives
// (policy/store/authorization/managed-instructions/backup). They never read
// `runtime`/`stopAfterPhase`, never infer confirmation from the environment,
// and never write `.pm/` except through the verified backup restore.
// ============================================================================

const PROJECT_IDENTITY_FIELDS = ['id', 'project_id', 'projectId', 'uuid', 'key'] as const;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Reuse Connect's stable project identity rules (`src/connect/adapter.ts`):
 * a stable `.pm/project.json` id field wins, otherwise the canonical root is
 * the identity. This is project identity, not an authorization default: the
 * scope/grant fields still come only from explicit caller input.
 */
async function connectProjectIdentity(root: string): Promise<{ readonly projectId: string; readonly projectKey: string }> {
  let project: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(await readFile(join(root, '.pm', 'project.json'), 'utf8')) as unknown;
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) project = raw as Record<string, unknown>;
  } catch {
    // Absent or malformed project.json: fall back to the canonical root identity.
  }
  let projectKey = `root:${root}`;
  for (const field of PROJECT_IDENTITY_FIELDS) {
    const value = project[field];
    if (typeof value === 'string' && value.trim().length > 0) {
      projectKey = `field:${field}:${value.trim()}`;
      break;
    }
  }
  return { projectId: sha256Hex(projectKey).slice(0, 12), projectKey };
}

function parseTakeoverScopes(scope: readonly string[]): TakeoverScope[] {
  if (scope.length === 0) throw new Error('takeover grant requires an explicit scope subset');
  const scopes: TakeoverScope[] = [];
  for (const entry of scope) {
    if (!(TAKEOVER_SCOPES as readonly string[]).includes(entry)) {
      throw new Error(`takeover scope contains an unknown value: ${entry}`);
    }
    if (!scopes.includes(entry as TakeoverScope)) scopes.push(entry as TakeoverScope);
  }
  return scopes;
}

export interface TakeoverGrantSurfaceInput {
  readonly scope: readonly string[];
  readonly grantedBy: string;
  readonly role: string;
  readonly statement: string;
  /** Deterministic clock for tests; defaults to now. */
  readonly grantedAt?: string;
}

/** `takeover grant`: write `.ano/takeover/authorization.json` only. */
export async function takeoverGrant(root: string, input: TakeoverGrantSurfaceInput): Promise<Record<string, unknown>> {
  const canonical = resolveMigrationPmRoot(resolveRoot(root));
  const scopes = parseTakeoverScopes(input.scope);
  const grantedBy = input.grantedBy.trim();
  const role = input.role.trim();
  const statement = input.statement.trim();
  if (!grantedBy || !role || !statement) throw new Error('takeover grant requires grantedBy, role and statement');
  const grantedAt = input.grantedAt ?? new Date().toISOString();
  if (Number.isNaN(Date.parse(grantedAt))) throw new Error('takeover grant grantedAt must be an ISO-8601 timestamp');
  const identity = await connectProjectIdentity(canonical);
  let sourceDigestAtGrant: string | null = null;
  try {
    sourceDigestAtGrant = planMigration(canonical).sourceDigest;
  } catch {
    sourceDigestAtGrant = null;
  }
  const authorization = createAuthorization({
    root: canonical,
    projectId: identity.projectId,
    projectKey: identity.projectKey,
    scope: scopes,
    grantedBy,
    role,
    statement,
    grantedAt,
    sourceDigestAtGrant,
  });
  const saved = saveAuthorization(canonical, authorization);
  return {
    schema: 'ano.takeover-grant/1',
    root: canonical,
    state: loadPolicy(canonical)?.state ?? 'disabled',
    authorization: saved,
  };
}

export interface TakeoverApplySurfaceInput {
  readonly authorizationId: string;
  /** Deterministic clock for tests; defaults to now. */
  readonly now?: string;
}

/** `takeover apply`: run the six-phase transaction with explicit confirmation. */
export async function takeoverApply(root: string, input: TakeoverApplySurfaceInput): Promise<Record<string, unknown>> {
  if (!/^[0-9a-f]{64}$/iu.test(input.authorizationId)) {
    throw new Error('takeover apply authorizationId must be a 64-character sha256 hex digest');
  }
  const result = await runTakeover(resolveRoot(root), {
    confirm: true,
    authorizationId: input.authorizationId,
    hostCapability: 'degraded',
    ...(input.now === undefined ? {} : { now: input.now }),
  });
  return { ...result };
}

/**
 * `takeover status`: the authoritative combined view plus a read-only drift
 * report while enforced. A corrupt policy is reported as `state: "unknown"`
 * with the concrete error; it is never guessed as `disabled`.
 */
export function takeoverStatusSurface(root: string): Record<string, unknown> {
  const canonical = resolveMigrationPmRoot(resolveRoot(root));
  try {
    const status = takeoverStatus(canonical);
    if (status.state !== 'enforced') return { ...status };
    let drift: unknown;
    try {
      drift = detectLegacyDrift(canonical);
    } catch (error) {
      drift = { error: errorMessage(error) };
    }
    return { ...status, drift };
  } catch (error) {
    return { schema: TAKEOVER_STATUS_SCHEMA, root: canonical, state: 'unknown', error: errorMessage(error) };
  }
}

/** `takeover disable`: enforced → recovery, and the managed section stops declaring enforcement. */
export async function takeoverDisable(root: string): Promise<Record<string, unknown>> {
  const canonical = resolveMigrationPmRoot(resolveRoot(root));
  const policy = loadPolicy(canonical);
  if (policy === null) throw new Error('no takeover policy exists; run `takeover grant` and `takeover apply` first');
  if (policy.state !== 'enforced') throw new Error(`takeover state is ${policy.state}; disable requires enforced`);
  // Flip the declaration before the authoritative transition so a failure
  // leaves the project enforced with an honest (or rolled-back) declaration.
  updateManagedInstructions(
    canonical,
    renderDefaultManagedInstructions('recovery'),
    { confirm: policy.authorization },
  );
  let next;
  try {
    next = applyStateTransition(canonical, { from: 'enforced', to: 'recovery' });
  } catch (error) {
    try {
      updateManagedInstructions(canonical, renderDefaultManagedInstructions('enforced'), { confirm: policy.authorization });
    } catch {
      // The transition failure is authoritative; the section stays recoverable.
    }
    throw error;
  }
  return { schema: 'ano.takeover-disable/1', root: canonical, state: next.state, policy: next };
}

/** `takeover recover`: verified backup restore + managed-section removal + recovery → disabled. */
export async function takeoverRecover(root: string): Promise<Record<string, unknown>> {
  const canonical = resolveMigrationPmRoot(resolveRoot(root));
  const status = takeoverStatus(canonical);
  if (status.state !== 'recovery') throw new Error(`takeover state is ${status.state}; recover requires recovery`);
  const backupId = status.transaction?.backupId;
  if (backupId === undefined) throw new Error('no takeover transaction backup exists to recover');
  const verification = await verifyBackup(canonical, backupId);
  if (!verification.ok) throw new Error(`takeover backup ${backupId} failed verification: ${verification.errors.join(', ')}`);
  const manifest = await restoreProject(canonical, backupId);
  const authorization = loadAuthorization(canonical);
  if (authorization === null) throw new Error('no takeover authorization exists');
  // `revoke` is an explicit exit action, not a new takeover: a revoked grant
  // must still permit the managed section to be removed during recovery
  // (ADR-006 §3.4/§7). install/update never accept this opt-in.
  const managed = removeManagedInstructions(canonical, { confirm: authorization, allowRevokedRemoval: true });
  const policy = applyStateTransition(canonical, { from: 'recovery', to: 'disabled' });
  return {
    schema: 'ano.takeover-recover/1',
    root: canonical,
    state: policy.state,
    backupId,
    backupHash: backupHash(manifest),
    restored: true,
    managed,
    policy,
  };
}

/** `takeover revoke`: write `revokedAt`; enforced → recovery. */
export async function takeoverRevoke(root: string): Promise<Record<string, unknown>> {
  const canonical = resolveMigrationPmRoot(resolveRoot(root));
  const authorization = loadAuthorization(canonical);
  if (authorization === null) throw new Error('no takeover authorization exists; run `takeover grant` first');
  if (authorization.revokedAt !== null) throw new Error('takeover authorization is already revoked');
  const policy = loadPolicy(canonical);
  if (policy !== null && policy.state === 'recovery') throw new Error('takeover is in recovery; run `takeover recover` before revoking');
  const now = new Date().toISOString();
  let state = policy?.state ?? 'disabled';
  if (policy?.state === 'enforced') {
    // Declare the exit before performing it, then make the grant permanent
    // last: a crash between the two leaves a recoverable `recovery` state with
    // a still-live grant instead of an irreversible dead end.
    updateManagedInstructions(
      canonical,
      renderDefaultManagedInstructions('recovery'),
      { confirm: policy.authorization },
    );
    const next = applyStateTransition(canonical, { from: 'enforced', to: 'recovery', now });
    state = next.state;
  }
  const revoked = saveAuthorization(canonical, { ...authorization, revokedAt: now });
  return { schema: 'ano.takeover-revoke/1', root: canonical, state, authorization: revoked };
}

/**
 * Fail-closed gate for legacy PM business writes (T-071 guard). Ordinary
 * projects have no policy and keep the legacy path; `recovery`/`disabled`
 * allow it; `enforced` refuses with an actionable error.
 */
export function assertLegacyConnectWriteAllowed(root: string): void {
  const snapshot = readTakeoverSurface(root);
  if (snapshot.kind === 'unreadable') {
    throw new Error(`takeover policy is unreadable (${snapshot.error}); refusing the legacy Connect write`);
  }
  if (snapshot.kind === 'absent') return;
  assertLegacyWriteAllowed(snapshot.status.state, 'all');
}
