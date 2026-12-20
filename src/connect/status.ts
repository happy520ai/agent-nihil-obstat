import { existsSync } from 'node:fs';
import { ConnectStoreError } from './errors.ts';
import { resolveRoot } from './paths.ts';
import { toConnectedTask } from './records.ts';
import { assertCurrentConsistent, readActiveConnection } from './active.ts';
import { CONNECT_NOTICE, emptyStatus } from './read.ts';
import { ConnectStore } from './store.ts';
import { CONNECT_SCHEMA } from './types.ts';
import type { ConnectionStatus, ConnectionSummary, StoredSnapshot } from './types.ts';

interface SnapshotLoadLike {
  snapshot: StoredSnapshot;
  hash: string;
  path: string;
}


export interface ConnectionBriefTraceEvent {
  readonly phase: string;
  readonly startedMs: number;
  readonly endedMs: number;
}

async function traceAsync<T>(
  phase: string,
  trace: ((event: ConnectionBriefTraceEvent) => void) | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  const startedMs = performance.now();
  try { return await operation(); }
  finally {
    try { trace?.({ phase, startedMs, endedMs: performance.now() }); }
    catch { /* tracing must never affect verification behavior */ }
  }
}

function traceSync<T>(
  phase: string,
  trace: ((event: ConnectionBriefTraceEvent) => void) | undefined,
  operation: () => T,
): T {
  const startedMs = performance.now();
  try { return operation(); }
  finally {
    try { trace?.({ phase, startedMs, endedMs: performance.now() }); }
    catch { /* tracing must never affect verification behavior */ }
  }
}

function summaryFromLoad(connectionId: string, manifest: { current: { sourceDigest: string; version: number; snapshotPath: string; createdAt: string }; createdAt: string; updatedAt: string; versions: readonly unknown[] }, load: SnapshotLoadLike): ConnectionSummary {
  return {
    connectionId,
    source: 'pm-mcp',
    sourceDigest: manifest.current.sourceDigest,
    currentVersion: manifest.current.version,
    versionCount: manifest.versions.length,
    snapshotPath: manifest.current.snapshotPath,
    createdAt: manifest.createdAt,
    updatedAt: manifest.updatedAt,
    files: load.snapshot.files.length,
    tasks: load.snapshot.records.filter((record) => record.kind === 'task').length,
    recordCounts: load.snapshot.recordCounts,
  };
}

/**
 * Same facts as connectionStatus, with snapshot/blob verification on the
 * bounded async pool. Every call re-parses the current snapshot, checks its
 * SHA-256 against the active manifest proof, and re-hashes every blob.
 * Timestamp-only memoization is intentionally not used as byte evidence.
 */
export async function connectionBriefStatus(
  root: string,
  options: { readonly phaseTrace?: (event: ConnectionBriefTraceEvent) => void } = {},
): Promise<ConnectionStatus> {
  const canonical = resolveRoot(root);
  const store = new ConnectStore(canonical);
  if (!existsSync(store.baseDir)) return emptyStatus(canonical);
  try {
    const current = traceSync('connect-current-pointer-read', options.phaseTrace, () => store.readCurrent());
    if (current === null) return connectionStatus(canonical);
    const manifest = traceSync('connect-current-manifest-read', options.phaseTrace, () => store.readManifest(current.connectionId));
    if (
      current.connectionId !== manifest.connectionId
      || current.sourceDigest !== manifest.current.sourceDigest
      || current.snapshotHash !== manifest.current.snapshotHash
      || current.snapshotPath !== manifest.current.snapshotPath
    ) return connectionStatus(canonical);

    let currentLoad: SnapshotLoadLike | undefined;
    const connections: ConnectionSummary[] = [];
    const ids = store.listConnectionIds();
    const entries = await Promise.all(ids.map(async (connectionId) => {
      const entryManifest = connectionId === current.connectionId
        ? manifest
        : traceSync('connect-version-manifest-read', options.phaseTrace, () => store.readManifest(connectionId));
      const verified = await traceAsync('connect-snapshot-and-blobs', options.phaseTrace, () =>
        store.verifySnapshotVersionAsync(connectionId, entryManifest.current,
          options.phaseTrace === undefined ? {} : { phaseTrace: options.phaseTrace }));
      return { connectionId, entryManifest, load: { snapshot: verified.snapshot, hash: verified.hash, path: verified.path } };
    }));
    traceSync('connect-summary-projection', options.phaseTrace, () => {
      for (const entry of entries) {
        if (entry.connectionId === current.connectionId) currentLoad = entry.load;
        connections.push(summaryFromLoad(entry.connectionId, entry.entryManifest, entry.load));
      }
    });
    if (currentLoad === undefined) throw new ConnectStoreError(`Connect current pointer references unknown connection ${current.connectionId}`);
    const snapshot = currentLoad.snapshot;
    return {
      schema: CONNECT_SCHEMA,
      connected: true,
      root: canonical,
      source: 'pm-mcp',
      connections,
      tasks: snapshot.records.filter((record) => record.kind === 'task').map(toConnectedTask),
      recordCounts: snapshot.recordCounts,
      excluded: snapshot.excluded,
      identity: snapshot.identity,
      warnings: snapshot.warnings,
      untrusted: true,
      notice: CONNECT_NOTICE,
    };
  } catch {
    return connectionStatus(canonical);
  }
}

export async function connectionStatus(root: string): Promise<ConnectionStatus> {
  const canonical = resolveRoot(root);
  const store = new ConnectStore(canonical);
  if (!existsSync(store.baseDir)) return emptyStatus(canonical);
  const active = readActiveConnection(store, false);
  if (!active) return emptyStatus(canonical);
  const { current, manifest } = active;
  assertCurrentConsistent(store, current, manifest);

  const connections: ConnectionSummary[] = [];
  for (const connectionId of store.listConnectionIds()) {
    const entryManifest = connectionId === current.connectionId ? manifest : store.readManifest(connectionId);
    const loads = store.verifyManifestVersions(connectionId, entryManifest);
    const entryLoad = loads[loads.length - 1];
    if (!entryLoad) throw new ConnectStoreError(`Connect manifest has no versions for ${connectionId}`);
    connections.push({
      connectionId,
      source: 'pm-mcp',
      sourceDigest: entryManifest.current.sourceDigest,
      currentVersion: entryManifest.current.version,
      versionCount: entryManifest.versions.length,
      snapshotPath: entryManifest.current.snapshotPath,
      createdAt: entryManifest.createdAt,
      updatedAt: entryManifest.updatedAt,
      files: entryLoad.snapshot.files.length,
      tasks: entryLoad.snapshot.records.filter((record) => record.kind === 'task').length,
      recordCounts: entryLoad.snapshot.recordCounts,
    });
  }

  const load = store.verifySnapshotVersion(current.connectionId, manifest.current);
  const tasks = load.snapshot.records.filter((record) => record.kind === 'task').map(toConnectedTask);
  return {
    schema: CONNECT_SCHEMA,
    connected: true,
    root: canonical,
    source: 'pm-mcp',
    connections,
    tasks,
    recordCounts: load.snapshot.recordCounts,
    excluded: load.snapshot.excluded,
    identity: load.snapshot.identity,
    warnings: load.snapshot.warnings,
    untrusted: true,
    notice: CONNECT_NOTICE,
  };
}
