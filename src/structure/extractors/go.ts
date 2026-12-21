import { createRequire } from 'node:module';
import { basename, join, posix } from 'node:path';
import { Language, Parser, type Node } from 'web-tree-sitter';
import type { BlindSpotType } from '../types.ts';
import type {
  LocalDefinition,
  ParsedBlindSpot,
  ParsedFile,
  ParsedImport,
  ScopeExtraction,
  SymbolKind,
} from './ts.ts';

export interface GoPackageInfo {
  name: string;
  directory: string;
  /** True when the file is a Go external test package (`foo_test`). */
  externalTest: boolean;
  /** True for the conventional `_test.go` file form. */
  testFile: boolean;
}

export interface GoDefinition extends LocalDefinition {
  form: 'type' | 'function' | 'method' | 'const' | 'var';
}

export interface GoImportRecord extends ParsedImport {
  specifier: string;
  localName: string;
  /** `_` is a side-effect import; `.` is a dot import. */
  alias: string | undefined;
  blank: boolean;
  dot: boolean;
}

export interface GoSyntaxInfo {
  hasError: boolean;
  errorCount: number;
  firstErrorLine?: number;
}

export interface GoParsedFile extends ParsedFile {
  language: 'go';
  package: GoPackageInfo;
  definitions: GoDefinition[];
  imports: GoImportRecord[];
  syntax: GoSyntaxInfo;
  /** Build constraints make the active package set environment-dependent. */
  buildTagSensitive: boolean;
}

export interface GoExtractor {
  parse(file: string, source: string): GoParsedFile;
  close(): void;
}

export interface GoExtractorOptions {
  wasmDirectory?: string;
}

const require = createRequire(import.meta.url);
const GO_GRAMMAR = 'tree-sitter-go.wasm';
export const GO_EXTENSIONS = Object.freeze(['.go']);
const GO_DECLARATION_NODES = new Set(['function_declaration', 'method_declaration', 'type_declaration', 'const_declaration', 'var_declaration']);
const GO_TYPE_NODES = new Set(['type_declaration', 'type_spec', 'type_alias']);
const GO_SYNTAX_PATTERN = 'go-syntax-error';
const GO_BUILD_TAG_PATTERN = 'go-build-tag';
const GOOS_SUFFIXES = new Set(['aix', 'android', 'darwin', 'dragonfly', 'freebsd', 'hurd', 'illumos', 'ios', 'js', 'linux', 'netbsd', 'openbsd', 'plan9', 'solaris', 'wasip1', 'windows', 'zos']);
const GOARCH_SUFFIXES = new Set(['386', 'amd64', 'arm', 'arm64', 'loong64', 'mips', 'mips64', 'mips64le', 'mipsle', 'ppc64', 'ppc64le', 'riscv64', 's390x', 'wasm']);
const GO_ERROR_WALK_MAX_NODES = 200_000;
const GO_ERROR_WALK_MAX_DEPTH = 1000;

function children(node: Node): Node[] {
  return node.namedChildren.filter((child): child is Node => child !== null);
}

function field(node: Node, name: string): Node | undefined {
  return node.childForFieldName(name) ?? undefined;
}

function lineOf(node: Node): number {
  return node.startPosition.row + 1;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function stringLiteral(node: Node | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (node.type === 'raw_string_literal') return node.text.slice(1, -1);
  if (node.type !== 'interpreted_string_literal') return undefined;
  try {
    const value = JSON.parse(node.text) as unknown;
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

function identifierName(node: Node | undefined): string | undefined {
  if (node === undefined) return undefined;
  return ['identifier', 'field_identifier', 'type_identifier', 'package_identifier', 'blank_identifier'].includes(node.type)
    ? node.text
    : undefined;
}

function testFileOf(file: string): boolean {
  return basename(file).endsWith('_test.go');
}

function packageInfo(file: string, name: string): GoPackageInfo {
  return {
    name,
    directory: posix.dirname(file) === '.' ? '' : posix.dirname(file),
    externalTest: name.endsWith('_test'),
    testFile: testFileOf(file),
  };
}

function hasBuildTags(source: string): boolean {
  // Go build constraints are only meaningful in the leading comment section.
  const prefix = source.slice(0, Math.min(source.length, 8192));
  const packageOffset = prefix.search(/^\s*package\s+/mu);
  const header = packageOffset >= 0 ? prefix.slice(0, packageOffset) : prefix;
  return /^\s*\/\/\s*go:build\b/mu.test(header) || /^\s*\/\/\s*\+build\b/mu.test(header);
}

function hasConditionalFilename(file: string): boolean {
  let stem = posix.basename(file, '.go');
  if (stem.endsWith('_test')) stem = stem.slice(0, -'_test'.length);
  const parts = stem.split('_');
  const last = parts.at(-1);
  const previous = parts.at(-2);
  return (last !== undefined && (GOOS_SUFFIXES.has(last) || GOARCH_SUFFIXES.has(last)))
    || (last !== undefined && previous !== undefined && GOARCH_SUFFIXES.has(last) && GOOS_SUFFIXES.has(previous));
}

function errorInfo(root: Node): GoSyntaxInfo {
  let errorCount = 0;
  let firstErrorLine: number | undefined;
  let visited = 0;
  const stack: Array<{ node: Node; depth: number }> = [{ node: root, depth: 0 }];
  while (stack.length > 0 && visited < GO_ERROR_WALK_MAX_NODES) {
    const item = stack.pop();
    if (item === undefined) break;
    visited += 1;
    const node = item.node;
    if (node.type === 'ERROR' || node.isMissing) {
      errorCount += 1;
      if (firstErrorLine === undefined) firstErrorLine = lineOf(node);
    }
    if (item.depth >= GO_ERROR_WALK_MAX_DEPTH) continue;
    const childNodes = children(node);
    for (let index = childNodes.length - 1; index >= 0; index -= 1) {
      const child = childNodes[index];
      if (child !== undefined) stack.push({ node: child, depth: item.depth + 1 });
    }
  }
  const truncated = stack.length > 0;
  if (truncated && firstErrorLine === undefined) firstErrorLine = root.startPosition.row + 1;
  return { hasError: root.hasError || truncated, errorCount, ...(firstErrorLine !== undefined ? { firstErrorLine } : {}) };
}

function pushDefinition(definitions: Map<string, GoDefinition>, definition: GoDefinition): void {
  const existing = definitions.get(definition.qualifiedName);
  if (existing === undefined) {
    definitions.set(definition.qualifiedName, definition);
    return;
  }
  existing.startLine = Math.min(existing.startLine, definition.startLine);
  if (definition.kind === 'value') existing.kind = 'value';
}

function declarationNames(node: Node): string[] {
  if (node.type === 'function_declaration' || node.type === 'method_declaration') {
    const name = identifierName(field(node, 'name'));
    return name === undefined ? [] : [name];
  }
  if (node.type === 'type_declaration') {
    return children(node).flatMap((child) => {
      if (child.type === 'type_spec' || child.type === 'type_alias') {
        const name = identifierName(field(child, 'name'));
        return name === undefined ? [] : [name];
      }
      return [];
    });
  }
  if (node.type === 'const_declaration' || node.type === 'var_declaration') {
    return children(node).flatMap((child) => child.type === 'const_spec' || child.type === 'var_spec'
      ? children(child).filter((item) => item.type === 'identifier').map((item) => item.text)
      : []);
  }
  return [];
}

function definitionForm(node: Node): GoDefinition['form'] {
  if (node.type === 'function_declaration') return 'function';
  if (node.type === 'method_declaration') return 'method';
  if (node.type === 'type_declaration') return 'type';
  if (node.type === 'const_declaration') return 'const';
  return 'var';
}

function definitionKind(form: GoDefinition['form']): SymbolKind {
  return form === 'type' ? 'type' : 'value';
}

function importSpecs(node: Node): Node[] {
  const list = children(node).find((child) => child.type === 'import_spec_list');
  if (list !== undefined) return children(list).filter((child) => child.type === 'import_spec');
  return children(node).filter((child) => child.type === 'import_spec');
}

function importRecord(spec: Node): GoImportRecord | undefined {
  const pathNode = children(spec).find((child) => child.type === 'interpreted_string_literal' || child.type === 'raw_string_literal');
  const specifier = stringLiteral(pathNode);
  if (specifier === undefined || specifier.length === 0) return undefined;
  const aliasNode = field(spec, 'name');
  const alias = identifierName(aliasNode) ?? (aliasNode?.type === 'dot' ? '.' : undefined);
  const blank = alias === '_';
  const dot = alias === '.';
  const localName = alias ?? posix.basename(specifier);
  return {
    specifier,
    localName,
    alias,
    blank,
    dot,
    importedNames: [localName],
    localNames: [localName],
    typeOnlyNames: [],
    typeOnly: false,
    sideEffect: blank,
    namespace: dot,
    dynamic: false,
    require: false,
    literal: true,
    line: lineOf(spec),
  };
}

function parsedBlindSpots(syntax: GoSyntaxInfo, buildTagSensitive: boolean): ParsedBlindSpot[] {
  const spots: ParsedBlindSpot[] = [];
  if (syntax.hasError) {
    spots.push({
      kind: 'unknown' as BlindSpotType,
      tier: 'unknown',
      line: syntax.firstErrorLine ?? 1,
      pattern: GO_SYNTAX_PATTERN,
      reason: 'Go syntax is incomplete; package imports cannot prove coverage',
    });
  }
  if (buildTagSensitive) {
    spots.push({
      kind: 'unknown' as BlindSpotType,
      tier: 'unknown',
      line: 1,
      pattern: GO_BUILD_TAG_PATTERN,
      reason: 'Go build constraints make the active package set environment-dependent',
    });
  }
  return spots;
}

function parseFile(parser: Parser, file: string, source: string): GoParsedFile {
  const tree = parser.parse(source);
  if (tree === null) throw new Error('Go parser returned no syntax tree');
  try {
    const root = tree.rootNode;
    const packageClause = children(root).find((child) => child.type === 'package_clause');
    const packageName = identifierName(packageClause === undefined ? undefined : children(packageClause)[0]) ?? '<unknown>';
    const definitions = new Map<string, GoDefinition>();
    const imports: GoImportRecord[] = [];
    for (const child of children(root)) {
      if (child.type === 'import_declaration') {
        for (const spec of importSpecs(child)) {
          const record = importRecord(spec);
          if (record !== undefined) imports.push(record);
        }
        continue;
      }
      if (!GO_DECLARATION_NODES.has(child.type)) continue;
      const form = definitionForm(child);
      for (const name of declarationNames(child)) {
        pushDefinition(definitions, {
          name,
          qualifiedName: `${packageName}.${name}`,
          kind: definitionKind(form),
          startLine: lineOf(child),
          form,
        });
      }
    }
    const syntax = errorInfo(root);
    const buildTagSensitive = hasBuildTags(source) || hasConditionalFilename(file);
    const scope: ScopeExtraction = {
      iifeCount: 0,
      localDefinitions: 0,
      localMembers: 0,
      zeroDeclaration: definitions.size === 0,
      zeroStaticDependency: definitions.size > 0 && imports.length === 0,
      semanticGaps: [],
    };
    return {
      file,
      language: 'go',
      package: packageInfo(file, packageName),
      definitions: [...definitions.values()].sort((left, right) => left.startLine - right.startLine || compareText(left.qualifiedName, right.qualifiedName)),
      namedExports: [],
      imports: imports.sort((left, right) => left.line - right.line || compareText(left.specifier, right.specifier)),
      dynamicLoads: 0,
      unresolvedDynamicLoads: 0,
      syntax,
      buildTagSensitive,
      scope,
      blindSpots: parsedBlindSpots(syntax, buildTagSensitive),
    };
  } finally {
    tree.delete();
  }
}

export async function createGoExtractor(options: GoExtractorOptions = {}): Promise<GoExtractor> {
  await Parser.init(options.wasmDirectory ? { locateFile: (name: string) => join(options.wasmDirectory!, name) } : undefined);
  const wasmPath = options.wasmDirectory ? join(options.wasmDirectory, GO_GRAMMAR) : require.resolve(`tree-sitter-wasms/out/${GO_GRAMMAR}`);
  const language = await Language.load(wasmPath);
  const parser = new Parser();
  parser.setLanguage(language);
  return {
    parse(file, source) {
      if (!GO_EXTENSIONS.some((extension) => file.toLowerCase().endsWith(extension))) throw new Error(`Unsupported extension: ${file}`);
      return parseFile(parser, file, source);
    },
    close() {
      parser.delete();
    },
  };
}

export const GO_SYNTAX_CAVEAT = GO_SYNTAX_PATTERN;
export const GO_BUILD_TAG_CAVEAT = GO_BUILD_TAG_PATTERN;
export const isGoTestFile = testFileOf;
export const isGoParsedFile = (parsed: ParsedFile): parsed is GoParsedFile => (parsed as { language?: unknown }).language === 'go';
export const isGoDegraded = (parsed: GoParsedFile): boolean => parsed.syntax.hasError || parsed.buildTagSensitive;
export const goPackageDirectory = (parsed: GoParsedFile): string => parsed.package.directory;
export const goPackageName = (parsed: GoParsedFile): string => parsed.package.name;
export const goPackageIsExternalTest = (parsed: GoParsedFile): boolean => parsed.package.externalTest;
export const goPackageIsTestFile = (parsed: GoParsedFile): boolean => parsed.package.testFile;
export const goTypeDeclaration = (parsed: GoParsedFile): boolean => parsed.definitions.some((definition) => GO_TYPE_NODES.has(definition.form));
