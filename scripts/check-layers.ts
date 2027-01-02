import { execFileSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Node } from 'web-tree-sitter';

/**
 * ADR-018 S1: the core must build and run without the client catalog or the
 * cluster. `surface` and the package entry wire everything together, so they
 * may import any part; the optional parts never import each other.
 */
const OPTIONAL = new Set(['clients', 'cluster']);
const TOP = new Set(['surface', 'index.ts', 'experimental.ts']);

/**
 * Edges that predate the rule. Each must still exist: removing the import
 * requires removing its entry, and PR checks enforce that this set is a subset
 * of the base branch's list so exceptions can only shrink.
 */
export const KNOWN_EXCEPTIONS: readonly string[] = [
  'evolution/host-shadow.ts -> surface/tool-catalog.ts',
  'evolution/replay-evaluation.ts -> surface/tool-catalog.ts',
  'hooks/session.ts -> surface/pm-session-read.ts',
  'hooks/session.ts -> surface/pm-source-read.ts',
  'hooks/summary.ts -> surface/memory.ts',
];

// Resolve both from the repository root so scripts/node_modules (when present
// for spike tools) cannot shadow root web-tree-sitter with an incompatible ABI.
const rootRequire = createRequire(new URL('../package.json', import.meta.url));
const { Language, Parser } = await import(pathToFileURL(rootRequire.resolve('web-tree-sitter')).href) as typeof import('web-tree-sitter');
await Parser.init();
const tsLanguage = await Language.load(rootRequire.resolve('tree-sitter-wasms/out/tree-sitter-typescript.wasm'));

function withTsRoot<T>(source: string, fn: (root: Node) => T): T {
  const parser = new Parser();
  parser.setLanguage(tsLanguage);
  const tree = parser.parse(source);
  try {
    if (tree === null) throw new Error('tree-sitter returned a null parse tree');
    return fn(tree.rootNode);
  } finally {
    tree?.delete();
    parser.delete();
  }
}

function stringText(node: Node | null | undefined): string | undefined {
  if (node?.type !== 'string') return undefined;
  const fragment = node.namedChildren.find((child) => child?.type === 'string_fragment');
  return fragment ? fragment.text : node.text.slice(1, -1);
}

function firstArgString(node: Node): string | undefined {
  const args = node.childForFieldName('arguments') ?? node.namedChildren.find((child) => child?.type === 'arguments');
  return stringText(args?.namedChildren.find((child) => child !== null && child.type !== 'comment'));
}

function recordSpecifier(file: string, specifier: string | undefined, edges: Set<string>): void {
  if (!specifier || !specifier.endsWith('.ts') || (!specifier.startsWith('./') && !specifier.startsWith('../'))) return;
  const target = join(dirname(file), specifier).split(sep).join('/');
  if (!target.startsWith('..')) edges.add(`${file} -> ${target}`);
}

/**
 * Relative module edges of one TypeScript file, extracted from its tree-sitter
 * AST so comments and ordinary string literals are never misclassified as edges.
 */
export function edgesOf(file: string, source: string): string[] {
  return withTsRoot(source, (root) => {
    const edges = new Set<string>();
    const visit = (node: Node): void => {
      if (node.type === 'import_statement') {
        recordSpecifier(file, stringText(node.childForFieldName('source')), edges);
        const reqClause = node.namedChildren.find((child) => child?.type === 'import_require_clause');
        if (reqClause) recordSpecifier(file, stringText(reqClause.childForFieldName('source') ?? reqClause.namedChildren.find((child) => child?.type === 'string')), edges);
      } else if (node.type === 'export_statement') {
        recordSpecifier(file, stringText(node.childForFieldName('source')), edges);
      } else if (node.type === 'call_expression') {
        const fn = node.childForFieldName('function');
        if (fn && (fn.type === 'import' || (fn.type === 'identifier' && fn.text === 'require'))) {
          recordSpecifier(file, firstArgString(node), edges);
        }
      } else if (node.type === 'new_expression') {
        const ctor = node.childForFieldName('constructor');
        if (ctor?.type === 'identifier' && ctor.text === 'URL') {
          recordSpecifier(file, firstArgString(node), edges);
        }
      } else if (node.type === 'parenthesized_expression') {
        // Older tree-sitter TypeScript grammars split `import('...').Foo` type
        // references after an `import` token instead of emitting `import_type`.
        const inner = node.namedChildren.find((child) => child !== null && child.type !== 'comment');
        const before = source.slice(Math.max(0, node.startIndex - 32), node.startIndex);
        if (inner?.type === 'string' && /\bimport\s*$/u.test(before)) {
          recordSpecifier(file, stringText(inner), edges);
        }
      }
      for (const child of node.namedChildren) if (child) visit(child);
    };
    visit(root);
    return [...edges];
  });
}

const moduleOf = (path: string): string => path.split('/')[0]!;

/** Whether an edge crosses a layer in a direction ADR-018 forbids. */
export function isForbidden(edge: string): boolean {
  const [from, to] = edge.split(' -> ').map(moduleOf) as [string, string];
  if (from === to || TOP.has(from)) return false;
  return OPTIONAL.has(to) || TOP.has(to);
}

export function checkEdges(edges: readonly string[], exceptions: readonly string[] = KNOWN_EXCEPTIONS): string[] {
  const forbidden = new Set(edges.filter(isForbidden));
  return [
    ...[...forbidden].filter((edge) => !exceptions.includes(edge)).map((edge) => `forbidden import: ${edge}`),
    ...exceptions.filter((edge) => !forbidden.has(edge)).map((edge) => `stale exception, remove it: ${edge}`),
  ].sort();
}

/** Extract the string-literal entries of `KNOWN_EXCEPTIONS` from a TypeScript file's AST. */
export function extractKnownExceptions(source: string): string[] | null {
  return withTsRoot(source, (root) => {
    let found: string[] | null = null;
    const visit = (node: Node): void => {
      if (node.type === 'variable_declarator') {
        const name = node.childForFieldName('name');
        const value = node.childForFieldName('value');
        if (name?.text === 'KNOWN_EXCEPTIONS' && value?.type === 'array') {
          const items: string[] = [];
          for (const el of value.namedChildren) {
            if (!el || el.type === 'comment') continue;
            const text = stringText(el);
            if (text === undefined) return;
            items.push(text);
          }
          found = items;
        }
      }
      if (found === null) for (const child of node.namedChildren) if (child) visit(child);
    };
    visit(root);
    return found;
  });
}

/** Enforce that exceptions are a subset of the base branch's exceptions (can only shrink). */
export function checkExceptionMonotonicity(current: readonly string[], base: readonly string[]): string[] {
  const allowed = new Set(base);
  return current.filter((entry) => !allowed.has(entry)).map((entry) => `new layer exception forbidden (must only shrink): ${entry}`).sort();
}

export async function collectEdges(src: string): Promise<string[]> {
  const files = (await readdir(src, { recursive: true })).filter((file) => file.endsWith('.ts'));
  const edges = await Promise.all(files.map(async (file) => edgesOf(relative(src, resolve(src, file)).split(sep).join('/'), await readFile(join(src, file), 'utf8'))));
  return edges.flat();
}

export function readBaseExceptions(baseRef: string): string[] | null {
  // Verify the base commit exists first so a bad ref or git failure never gets
  // misclassified as "the file does not exist on the base branch yet".
  execFileSync('git', ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const listed = execFileSync('git', ['ls-tree', '--name-only', baseRef, '--', 'scripts/check-layers.ts'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  if (listed === '') return null;
  const content = execFileSync('git', ['show', `${baseRef}:scripts/check-layers.ts`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const parsed = extractKnownExceptions(content);
  if (parsed === null) throw new Error(`Could not parse KNOWN_EXCEPTIONS from ${baseRef}:scripts/check-layers.ts`);
  return parsed;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const baseIdx = process.argv.indexOf('--base');
  const baseRef = baseIdx >= 0 ? process.argv[baseIdx + 1] : undefined;
  if (baseIdx >= 0 && (!baseRef || baseRef.startsWith('-'))) {
    console.error('--base requires a git ref');
    process.exitCode = 2;
  } else {
    const edges = await collectEdges(fileURLToPath(new URL('../src/', import.meta.url)));
    const problems = checkEdges(edges);
    let baseNote = '';
    if (baseRef !== undefined) {
      const baseExceptions = readBaseExceptions(baseRef);
      if (baseExceptions === null) {
        baseNote = ` (base ${baseRef} has no scripts/check-layers.ts yet; monotonicity skipped)`;
      } else {
        problems.push(...checkExceptionMonotonicity(KNOWN_EXCEPTIONS, baseExceptions));
        baseNote = ` (subset of ${baseRef}'s ${baseExceptions.length} exceptions)`;
      }
    }
    if (problems.length > 0) {
      console.error(problems.join('\n'));
      process.exitCode = 1;
    } else {
      console.log(`Layers hold: ${edges.length} imports, ${KNOWN_EXCEPTIONS.length} recorded exceptions.${baseNote}`);
    }
  }
}
