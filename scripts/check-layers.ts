import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * ADR-018 S1: the core must build and run without the client catalog or the
 * cluster. `surface` and the package entry wire everything together, so they
 * may import any part; the optional parts never import each other.
 */
const OPTIONAL = new Set(['clients', 'cluster']);
const TOP = new Set(['surface', 'index.ts', 'experimental.ts']);

/**
 * Edges that predate the rule. Each must still exist: removing the import
 * requires removing its entry, so this list can only shrink.
 */
export const KNOWN_EXCEPTIONS: readonly string[] = [
  'evolution/host-shadow.ts -> surface/tool-catalog.ts',
  'evolution/replay-evaluation.ts -> surface/tool-catalog.ts',
  'hooks/session.ts -> surface/pm-session-read.ts',
  'hooks/session.ts -> surface/pm-source-read.ts',
  'hooks/summary.ts -> surface/memory.ts',
];

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\bnew URL\(\s*)['"](\.{1,2}\/[^'"]+\.ts)['"]/gu;

/** Relative module edges of one source file, as `from -> to` paths below src. */
export function edgesOf(file: string, source: string): string[] {
  const edges = new Set<string>();
  for (const match of source.matchAll(SPECIFIER)) {
    const target = join(dirname(file), match[1]!).split(sep).join('/');
    if (!target.startsWith('..')) edges.add(`${file} -> ${target}`);
  }
  return [...edges];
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

export async function collectEdges(src: string): Promise<string[]> {
  const files = (await readdir(src, { recursive: true })).filter((file) => file.endsWith('.ts'));
  const edges = await Promise.all(files.map(async (file) => edgesOf(relative(src, resolve(src, file)).split(sep).join('/'), await readFile(join(src, file), 'utf8'))));
  return edges.flat();
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const edges = await collectEdges(fileURLToPath(new URL('../src/', import.meta.url)));
  const problems = checkEdges(edges);
  if (problems.length > 0) {
    console.error(problems.join('\n'));
    process.exitCode = 1;
  } else {
    console.log(`Layers hold: ${edges.length} imports, ${KNOWN_EXCEPTIONS.length} recorded exceptions.`);
  }
}
