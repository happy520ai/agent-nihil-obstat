import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

interface AnchorGraphSnapshot {
  readonly symbols: readonly AnchorSymbol[];
}

/**
 * Anchor relocation has three decreasing-confidence levels:
 *   1. symbol_id                -> exact
 *   2. qualified_name + file    -> renamed symbol id, same definition
 *   3. file + content fragment  -> renamed/moved within the same file
 * Any failure is reported as `stale`; we never silently point at a different
 * file or an unrelated symbol.
 */
export interface MemoryAnchor {
  readonly file: string;
  readonly symbolId?: string;
  readonly qualifiedName?: string;
  readonly contentFragmentHash?: string;
  /** Internal relocation material; optional and not required by the tool schema. */
  readonly contentFragment?: string;
  /** S2-02 dual-lock content binding: file content SHA-256 at anchor time. */
  readonly fileSha256?: string;
  /** S2-02 dual-lock structural binding: graph revision at anchor time. */
  readonly graphRevision?: string;
}

export interface AnchorSymbol {
  readonly id: string;
  readonly file: string;
  readonly name: string;
  readonly qualifiedName: string;
}

export interface AnchorSource {
  findSymbolById(id: string): AnchorSymbol | undefined;
  findSymbolByQualifiedName(qualifiedName: string, file: string): AnchorSymbol | undefined;
  readFile(file: string): string | undefined;
  /**
   * Freshness of the symbol table behind this source. Omitted means the table
   * is trusted (historical behaviour). Only `fresh` may back an `exact` or
   * symbol-table `relocated` result; a stale/degraded table is reported as
   * `stale` so an outdated symbol hit never masquerades as fresh evidence.
   */
  readonly symbolFreshness?: AnchorSymbolFreshness;
  /** Optional current graph revision for immediate revision drift checks. */
  readonly currentGraphRevision?: string;
  /** Optional file SHA-256 reader; falls back to `sha256(readFile(file))`. */
  fileSha256?(file: string): string | undefined;
  /** Optional metadata-only existence check, avoiding reads when no hash proof is needed. */
  fileExists?(file: string): boolean;
}

/** Graph freshness projected onto the symbol table. */
export type AnchorSymbolFreshness = 'fresh' | 'stale' | 'degraded' | 'unknown';

export type AnchorResolution =
  | { readonly status: 'exact'; readonly level: 1; readonly file: string; readonly symbol: AnchorSymbol; readonly anchor: MemoryAnchor }
  | { readonly status: 'relocated'; readonly level: 2 | 3; readonly file: string; readonly symbol?: AnchorSymbol; readonly anchor: MemoryAnchor; readonly reason: 'renamed-symbol-id' | 'fragment-match' | 'file-hash-match' }
  | { readonly status: 'stale'; readonly level: 0; readonly file: string | null; readonly anchor: MemoryAnchor; readonly reason: 'file-missing' | 'relocation-failed' | 'insufficient-anchor-evidence' | 'stale-symbol-table' | 'file-hash-drift' | 'graph-revision-drift' };

export function resolveAnchor(anchor: MemoryAnchor, source: AnchorSource): AnchorResolution {
  // Dual-lock content fingerprint check runs first: if the bound file bytes
  // drifted or vanished, the anchor is immediately stale regardless of symbol names.
  if (anchor.fileSha256 !== undefined) {
    const currentHash = source.fileSha256?.(anchor.file) ?? (() => {
      const text = source.readFile(anchor.file);
      return text === undefined ? undefined : sha256(text);
    })();
    if (currentHash === undefined) {
      return { status: 'stale', level: 0, file: null, anchor, reason: 'file-missing' };
    }
    if (currentHash !== anchor.fileSha256) {
      return { status: 'stale', level: 0, file: anchor.file, anchor, reason: 'file-hash-drift' };
    }
  }

  if (
    anchor.fileSha256 === undefined
    && anchor.graphRevision !== undefined
    && source.currentGraphRevision !== undefined
    && anchor.graphRevision !== source.currentGraphRevision
    && !anchor.contentFragmentHash
  ) {
    return { status: 'stale', level: 0, file: anchor.file, anchor, reason: 'graph-revision-drift' };
  }

  const symbolTableFresh = source.symbolFreshness === undefined || source.symbolFreshness === 'fresh';

  if (symbolTableFresh && anchor.symbolId) {
    const symbol = source.findSymbolById(anchor.symbolId);
    if (symbol) return { status: 'exact', level: 1, file: symbol.file, symbol, anchor };
  }

  if (symbolTableFresh && anchor.qualifiedName) {
    const symbol = source.findSymbolByQualifiedName(anchor.qualifiedName, anchor.file);
    if (symbol) return { status: 'relocated', level: 2, file: symbol.file, symbol, anchor, reason: 'renamed-symbol-id' };
  }

  const hasContentEvidence = anchor.contentFragmentHash !== undefined;
  let content: string | undefined;
  if (hasContentEvidence) {
    content = source.readFile(anchor.file);
    if (content === undefined) return { status: 'stale', level: 0, file: null, anchor, reason: 'file-missing' };

    // Content evidence is read from the current file, so it stays trustworthy
    // even when the symbol table is stale.
    if (anchor.contentFragment && anchor.contentFragmentHash) {
      if (sha256(anchor.contentFragment) === anchor.contentFragmentHash && content.includes(anchor.contentFragment)) {
        return { status: 'relocated', level: 3, file: anchor.file, anchor, reason: 'fragment-match' };
      }
    }
    if (sha256(content) === anchor.contentFragmentHash) {
      return { status: 'relocated', level: 3, file: anchor.file, anchor, reason: 'file-hash-match' };
    }
  } else {
    // When there is no content-bound evidence, only existence matters. In
    // particular, do not read/hash a large or binary file just to distinguish
    // a missing path from an insufficient or stale anchor.
    const exists = source.fileExists?.(anchor.file) ?? source.readFile(anchor.file) !== undefined;
    if (!exists) return { status: 'stale', level: 0, file: null, anchor, reason: 'file-missing' };
  }

  if (!symbolTableFresh && (anchor.symbolId || anchor.qualifiedName)) {
    return { status: 'stale', level: 0, file: anchor.file, anchor, reason: 'stale-symbol-table' };
  }
  if (!anchor.symbolId && !anchor.qualifiedName && !anchor.contentFragmentHash) {
    return { status: 'stale', level: 0, file: anchor.file, anchor, reason: 'insufficient-anchor-evidence' };
  }
  return { status: 'stale', level: 0, file: anchor.file, anchor, reason: 'relocation-failed' };
}

/** Build a source from a structure snapshot plus a project-relative file reader. */
export function anchorSourceFromGraph(
  snapshot: AnchorGraphSnapshot,
  readFile: (file: string) => string | undefined,
  symbolFreshness?: AnchorSymbolFreshness,
): AnchorSource {
  const byId = new Map<string, AnchorSymbol>();
  const byNameAndFile = new Map<string, AnchorSymbol>();
  for (const symbol of snapshot.symbols) {
    const entry: AnchorSymbol = { id: symbol.id, file: symbol.file, name: symbol.name, qualifiedName: symbol.qualifiedName };
    byId.set(entry.id, entry);
    byNameAndFile.set(`${entry.file}\0${entry.qualifiedName}`, entry);
  }
  return {
    findSymbolById: (id) => byId.get(id),
    findSymbolByQualifiedName: (qualifiedName, file) => byNameAndFile.get(`${file}\0${qualifiedName}`),
    readFile,
    ...(symbolFreshness === undefined ? {} : { symbolFreshness }),
  };
}

/** File-system adapter for local briefs; reads only project-relative paths. */
export function anchorSourceFromFileSystem(root: string, symbols: readonly AnchorSymbol[] = [], symbolFreshness?: AnchorSymbolFreshness): AnchorSource {
  const byId = new Map(symbols.map((symbol) => [symbol.id, symbol]));
  const byNameAndFile = new Map(symbols.map((symbol) => [`${symbol.file}\0${symbol.qualifiedName}`, symbol]));
  return anchorSourceWithLookup(
    root,
    {
      findSymbolById: (id) => byId.get(id),
      findSymbolByQualifiedName: (qualifiedName, file) => byNameAndFile.get(`${file}\0${qualifiedName}`),
    },
    symbolFreshness,
  );
}

/**
 * Anchor source backed by a point-lookup adapter (e.g. GraphStore's SQL lookup)
 * instead of a materialized symbol array. Same file-system read semantics as
 * `anchorSourceFromFileSystem`.
 */
export function anchorSourceFromLookup(
  root: string,
  lookup: {
    findSymbolById(id: string): AnchorSymbol | undefined;
    findSymbolByQualifiedName(qualifiedName: string, file: string): AnchorSymbol | undefined;
  },
  symbolFreshness?: AnchorSymbolFreshness,
): AnchorSource {
  return anchorSourceWithLookup(root, lookup, symbolFreshness);
}

function anchorSourceWithLookup(
  root: string,
  lookup: {
    findSymbolById(id: string): AnchorSymbol | undefined;
    findSymbolByQualifiedName(qualifiedName: string, file: string): AnchorSymbol | undefined;
  },
  symbolFreshness?: AnchorSymbolFreshness,
): AnchorSource {
  return {
    findSymbolById: (id) => lookup.findSymbolById(id),
    findSymbolByQualifiedName: (qualifiedName, file) => lookup.findSymbolByQualifiedName(qualifiedName, file),
    readFile: (file) => {
      try { return readFileSync(join(root, file), 'utf8'); } catch { return undefined; }
    },
    fileExists: (file) => {
      try { return statSync(join(root, file)).isFile(); } catch { return false; }
    },
    ...(symbolFreshness === undefined ? {} : { symbolFreshness }),
  };
}

export function bindAnchorFingerprint(
  anchor: MemoryAnchor,
  root: string,
  graphRevision?: string,
): MemoryAnchor {
  let fileSha256: string | undefined;
  try {
    fileSha256 = sha256(readFileSync(join(root, anchor.file), 'utf8'));
  } catch {
    fileSha256 = undefined;
  }
  return {
    ...anchor,
    ...(fileSha256 === undefined ? {} : { fileSha256 }),
    ...(graphRevision === undefined ? {} : { graphRevision }),
  };
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
