import { lstat, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { CaveatSemanticGap, EdgeKind, EdgeProvenance, GraphEdge } from './types.ts';
import type { GoImportRecord, GoParsedFile } from './extractors/go.ts';

export type GoResolutionStatus = 'resolved' | 'stdlib' | 'external' | 'unresolved' | 'ambiguous' | 'unsupported';

export interface GoPackageGroup {
  directory: string;
  names: Map<string, GoParsedFile[]>;
}

export interface GoModuleBoundary {
  directory: string;
  reason: string;
}

export interface GoResolutionContext {
  root: string;
  modulePath?: string;
  files: Set<string>;
  supported: boolean;
  caveats: string[];
  markers: string[];
  nestedBoundaries: GoModuleBoundary[];
}

export interface GoResolution {
  status: GoResolutionStatus;
  directory?: string;
  reason?: string;
}

const MAX_GO_MOD_BYTES = 1_048_576;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._+:/~-]*$/u;

function normalize(path: string): string {
  const normalized = posix.normalize(path.replaceAll('\\', '/')).replace(/^\.\//u, '');
  return normalized === '.' ? '' : normalized;
}

function cleanModuleLine(line: string): string {
  return line.replace(/\/\/.*$/u, '').trim();
}

function parseModulePath(text: string): string | undefined {
  const directives = text.split(/\r?\n/u)
    .map(cleanModuleLine)
    .filter((line) => line.startsWith('module '))
    .map((line) => line.slice('module '.length).trim())
    .filter((value) => value.length > 0 && IDENTIFIER.test(value));
  return directives.length === 1 ? directives[0] : undefined;
}

/**
 * The supported Go model is deliberately smaller than the Go toolchain:
 * exactly one root go.mod, no nested modules, and no workspace file anywhere
 * under the root. No module cache, vendor tree or build command is consulted.
 */
export async function createGoResolutionContext(root: string, files: Iterable<string>): Promise<GoResolutionContext> {
  const fileSet = new Set([...files].map(normalize).filter((file) => file.length > 0 && !file.startsWith('../')));
  const markers = [...fileSet]
    .filter((file) => file === 'go.mod' || file === 'go.work' || file.endsWith('/go.mod') || file.endsWith('/go.work'))
    .sort();
  const rootMod = markers.filter((marker) => marker === 'go.mod');
  const nestedModules = markers.filter((marker) => marker.endsWith('/go.mod'));
  const workspaces = markers.filter((marker) => marker === 'go.work' || marker.endsWith('/go.work'));
  const caveats: string[] = [];
  const nestedBoundaries = nestedModules.map((marker) => {
    const directory = posix.dirname(marker);
    const reason = `Nested Go module is unsupported: ${marker}`;
    return { directory, reason };
  });
  if (rootMod.length !== 1) caveats.push('Go structure requires exactly one root go.mod');
  if (workspaces.length > 0) caveats.push(`Go workspaces are unsupported: ${workspaces.join(', ')}`);
  let modulePath: string | undefined;
  if (rootMod.length === 1) {
    try {
      const absolute = join(root, 'go.mod');
      const stat = await lstat(absolute);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_GO_MOD_BYTES) {
        caveats.push('Root go.mod is not a regular supported file');
      } else {
        modulePath = parseModulePath(await readFile(absolute, 'utf8'));
        if (modulePath === undefined) caveats.push('Root go.mod has no unique valid module directive');
      }
    } catch {
      caveats.push('Root go.mod could not be read');
    }
  }
  return {
    root,
    files: fileSet,
    ...(modulePath !== undefined ? { modulePath } : {}),
    supported: caveats.length === 0 && modulePath !== undefined,
    caveats,
    markers,
    nestedBoundaries,
  };
}

/**
 * Go's standard library uses import paths without a dot in the first element
 * (`fmt`, `net/http`, ...); module-local paths are checked first so a dotless
 * module path such as `agentflow` still resolves locally. `C` is the cgo
 * pseudo-package, not a standard library package.
 */
function isStandardLibraryImport(specifier: string): boolean {
  const first = specifier.split('/')[0] ?? '';
  return first.length > 0 && first !== 'C' && !first.includes('.');
}

function packageDirectory(context: GoResolutionContext, specifier: string): GoResolution {
  if (!context.supported || context.modulePath === undefined) return { status: 'unsupported', reason: context.caveats.join('; ') };
  if (specifier !== context.modulePath && !specifier.startsWith(`${context.modulePath}/`)) {
    if (isStandardLibraryImport(specifier)) {
      return { status: 'stdlib', reason: `Go standard library package ${specifier}` };
    }
    return { status: 'external', reason: `Go package ${specifier} is outside module ${context.modulePath}` };
  }
  const suffix = specifier === context.modulePath ? '' : specifier.slice(context.modulePath.length + 1);
  if (suffix.split('/').some((part) => part === '' || part === '.' || part === '..')) return { status: 'unresolved', reason: `Invalid Go package path ${specifier}` };
  return { status: 'resolved', directory: normalize(suffix) };
}

export function resolveGoSpecifier(context: GoResolutionContext, specifier: string): GoResolution {
  if (!specifier || /[\x00-\x1f\x7f]/u.test(specifier)) return { status: 'unresolved', reason: 'Invalid Go import path' };
  return packageDirectory(context, specifier);
}

function addEdge(accumulated: Map<string, GraphEdge>, edge: GraphEdge): void {
  const key = [edge.from, edge.to, edge.kind, edge.provenance, edge.label ?? ''].join('\0');
  const previous = accumulated.get(key);
  if (previous === undefined) {
    accumulated.set(key, { ...edge, importedNames: [...new Set(edge.importedNames)].sort() });
    return;
  }
  previous.importedNames = [...new Set([...previous.importedNames, ...edge.importedNames])].sort();
}

function groupsOf(modules: Map<string, GoParsedFile>): Map<string, GoPackageGroup> {
  const groups = new Map<string, GoPackageGroup>();
  for (const [file, parsed] of modules) {
    const directory = parsed.package.directory;
    let group = groups.get(directory);
    if (group === undefined) {
      group = { directory, names: new Map() };
      groups.set(directory, group);
    }
    const members = group.names.get(parsed.package.name) ?? [];
    members.push(parsed);
    group.names.set(parsed.package.name, members);
  }
  for (const group of groups.values()) {
    for (const members of group.names.values()) members.sort((left, right) => left.file.localeCompare(right.file));
  }
  return groups;
}

function productionMembers(group: GoPackageGroup, packageName?: string): GoParsedFile[] {
  const candidates = packageName === undefined
    ? [...group.names.entries()].filter(([name]) => !name.endsWith('_test')).flatMap(([, members]) => members)
    : (group.names.get(packageName) ?? []);
  return candidates.filter((parsed) => !parsed.package.testFile).sort((left, right) => left.file.localeCompare(right.file));
}

function groupStatus(group: GoPackageGroup | undefined): { status: 'resolved' | 'ambiguous' | 'unresolved'; members: GoParsedFile[]; reason?: string } {
  if (group === undefined) return { status: 'unresolved', members: [], reason: 'No parsed Go package directory for import' };
  const production = [...group.names.entries()].filter(([name]) => !name.endsWith('_test'));
  if (production.length !== 1) {
    return production.length === 0
      ? { status: 'unresolved', members: [], reason: 'Go package has no non-test source files' }
      : { status: 'ambiguous', members: production.flatMap(([, members]) => members), reason: 'Go directory contains multiple production package names' };
  }
  const members = productionMembers(group, production[0]?.[0]);
  return members.length === 0 ? { status: 'unresolved', members: [], reason: 'Go package has no production files' } : { status: 'resolved', members };
}

function packageDegraded(members: readonly GoParsedFile[]): GoParsedFile | undefined {
  return members.find((member) => member.syntax.hasError || member.buildTagSensitive);
}

function addUnknownImport(
  accumulated: Map<string, GraphEdge>,
  from: string,
  record: GoImportRecord,
  targets: readonly GoParsedFile[],
  reason: string,
): void {
  const names = [record.alias ?? record.localName];
  if (targets.length === 0) {
    addEdge(accumulated, { from, to: record.specifier, kind: 'unknown', provenance: 'parsed', importedNames: names, label: 'unresolved' });
  } else {
    for (const target of targets) addEdge(accumulated, { from, to: target.file, kind: 'unknown', provenance: 'parsed', importedNames: names, label: 'unresolved' });
  }
  void reason;
}

function importCaveat(file: string, record: GoImportRecord, pattern: string, reason: string): CaveatSemanticGap {
  return { file, line: record.line, pattern, reason };
}

/**
 * Resolves only package-level facts proven by one root module. It never follows
 * Go's module cache, vendor tree, build tags, generated files, or workspace
 * replacement rules. L2 call extraction is intentionally absent.
 */
export function buildGoImportEdges(
  context: GoResolutionContext,
  modules: Map<string, GoParsedFile>,
): { edges: GraphEdge[]; caveats: CaveatSemanticGap[] } {
  const accumulated = new Map<string, GraphEdge>();
  const caveats: CaveatSemanticGap[] = context.caveats.map((reason) => ({ file: 'go.mod', line: 1, pattern: 'go-module-layout', reason }));
  for (const boundary of context.nestedBoundaries) {
    for (const file of modules.keys()) {
      if (file === boundary.directory || file.startsWith(`${boundary.directory}/`)) {
        caveats.push({ file, line: 1, pattern: 'go-module-layout', reason: boundary.reason });
      }
    }
  }
  const groups = groupsOf(modules);

  const addMembership = (parsed: GoParsedFile): void => {
    if (!context.supported || !parsed.package.testFile || parsed.package.externalTest) return;
    const group = groups.get(parsed.package.directory);
    const production = group?.names.get(parsed.package.name)?.filter((member) => !member.package.testFile) ?? [];
    if (production.length === 0) return;
    const degraded = parsed.syntax.hasError || parsed.buildTagSensitive || production.some((member) => member.syntax.hasError || member.buildTagSensitive);
    for (const target of production) {
      if (target.file === parsed.file) continue;
      addEdge(accumulated, {
        from: parsed.file,
        to: target.file,
        kind: degraded ? 'unknown' : 'value-confirmed',
        provenance: degraded ? 'parsed' : 'resolved',
        importedNames: ['<same-package>'],
        ...(degraded ? { label: 'unresolved' as const } : {}),
      });
    }
    if (degraded) caveats.push({ file: parsed.file, line: 1, pattern: 'go-same-package-test', reason: 'Same-package Go test membership is degraded by syntax/build constraints' });
  };

  for (const [file, parsed] of [...modules].sort(([left], [right]) => left.localeCompare(right))) {
    if (parsed.syntax.hasError) {
      caveats.push({ file, line: parsed.syntax.firstErrorLine ?? 1, pattern: 'go-syntax-error', reason: 'Go syntax is incomplete; package imports cannot prove coverage' });
    }
    if (parsed.buildTagSensitive) {
      caveats.push({ file, line: 1, pattern: 'go-build-tag', reason: 'Go build constraints make the active package set environment-dependent' });
    }
    addMembership(parsed);
    for (const record of parsed.imports) {
      const resolution = resolveGoSpecifier(context, record.specifier);
      if (resolution.status === 'stdlib' || resolution.status === 'external') {
        // Standard library and third-party imports are observed external
        // nodes, not semantic gaps. They must not downgrade every Go file
        // that imports `fmt` or a dependency to `unknown`.
        addUnknownImport(accumulated, file, record, [], resolution.reason ?? `Go import ${record.specifier} is ${resolution.status}`);
        continue;
      }
      if (resolution.status !== 'resolved' || resolution.directory === undefined) {
        addUnknownImport(accumulated, file, record, [], resolution.reason ?? `Go import ${record.specifier} is ${resolution.status}`);
        caveats.push(importCaveat(file, record, `go-import-${resolution.status}`, resolution.reason ?? `Go import ${record.specifier} is ${resolution.status}`));
        continue;
      }
      const group = groups.get(resolution.directory);
      const status = groupStatus(group);
      if (status.status !== 'resolved') {
        addUnknownImport(accumulated, file, record, status.members, status.reason ?? `Go package ${record.specifier} is ${status.status}`);
        caveats.push(importCaveat(file, record, `go-import-${status.status}`, status.reason ?? `Go package ${record.specifier} is ${status.status}`));
        continue;
      }
      const degraded = parsed.syntax.hasError || parsed.buildTagSensitive || packageDegraded(status.members) !== undefined;
      if (parsed.package.externalTest) {
        addUnknownImport(accumulated, file, record, status.members, 'External Go package tests are not same-package evidence');
        caveats.push(importCaveat(file, record, 'go-external-test-import', 'External Go package tests remain conservative and do not confirm package coverage'));
        continue;
      }
      if (degraded) {
        addUnknownImport(accumulated, file, record, status.members, 'Go importer or imported package is syntax/build-tag sensitive');
        caveats.push(importCaveat(file, record, 'go-import-degraded', 'Go importer or imported package is syntax/build-tag sensitive'));
        continue;
      }
      for (const target of status.members) {
        addEdge(accumulated, {
          from: file,
          to: target.file,
          kind: 'value-confirmed' as EdgeKind,
          provenance: 'resolved' as EdgeProvenance,
          importedNames: [record.alias ?? record.localName],
        });
      }
    }
  }
  return {
    edges: [...accumulated.values()].sort((left, right) => Buffer.from(JSON.stringify(left)).compare(Buffer.from(JSON.stringify(right)))),
    caveats,
  };
}

export function goPackageFiles(modules: Map<string, GoParsedFile>, directory: string): string[] {
  const group = groupsOf(modules).get(normalize(directory));
  return group === undefined ? [] : productionMembers(group).map((parsed) => parsed.file);
}
