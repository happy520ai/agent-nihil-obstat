import { closeSync, constants, lstatSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { doctor, type DoctorCheck, type DoctorReport, type InstallationInput } from './doctor.ts';

export const DOCTOR_BUNDLE_SCHEMA = 'ano.doctor-bundle.v1' as const;

export interface DoctorBundleSection {
  readonly section: string;
  readonly description: string;
}

export const DOCTOR_BUNDLE_INCLUDED: readonly DoctorBundleSection[] = [
  { section: 'package', description: 'ANO package name, version, and Node engine range' },
  { section: 'node', description: 'Node.js runtime version, platform, architecture, and engine compatibility' },
  { section: 'installation', description: 'Install mode (local/npx/source/unknown) and entry presence booleans without file paths' },
  { section: 'project', description: 'Project presence booleans and ledger segment count without paths or repository names' },
  { section: 'checks', description: 'Doctor check IDs, statuses, and path-/secret-redacted details' },
  { section: 'diagnostics', description: 'Client configuration diagnostic IDs, severities, and redacted problem/impact/fix summaries' },
  { section: 'tools', description: 'Registered MCP tool count/names and read-only safety posture metadata' },
];

export const DOCTOR_BUNDLE_EXCLUDED: readonly string[] = [
  'absolute_paths',
  'home_and_project_paths',
  'source_file_contents',
  'task_titles_and_notes',
  'secrets_tokens_and_env_values',
  'raw_client_config_files',
];

export interface DoctorBundleRedactionPolicy {
  readonly paths: 'removed';
  readonly content: 'excluded';
  readonly secrets: 'removed';
}

export interface RedactedDoctorBundlePayload {
  readonly package: DoctorReport['package'];
  readonly node: DoctorReport['node'] & { readonly platform: string; readonly arch: string };
  readonly installation: {
    readonly mode: DoctorReport['installation']['mode'];
    readonly localDistExists: boolean;
    readonly npxCacheExists: boolean;
    readonly underNpxCache: boolean;
  };
  readonly project: {
    readonly packageJson: boolean;
    readonly gitWorkTree: boolean;
    readonly anoDirectory: boolean;
    readonly ledgerSegments: number;
    readonly graphCache: boolean;
    readonly auditStore: boolean;
  };
  readonly checks: readonly DoctorCheck[];
  readonly diagnostics: readonly Record<string, unknown>[];
  readonly tools: DoctorReport['tools'];
  readonly human: DoctorReport['human'];
  readonly network: DoctorReport['network'];
  readonly schemaCheck: DoctorReport['schemaCheck'];
  readonly caveats: readonly string[];
}

export interface DoctorBundleDocument {
  readonly schema: typeof DOCTOR_BUNDLE_SCHEMA;
  readonly generatedAt: string;
  readonly included: readonly DoctorBundleSection[];
  readonly excluded: readonly string[];
  readonly redaction: DoctorBundleRedactionPolicy;
  readonly bundle: RedactedDoctorBundlePayload;
}

interface PathReplacement {
  readonly raw: string;
  readonly token: string;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function buildPathReplacements(known: ReadonlyArray<readonly [string | undefined, string]>): PathReplacement[] {
  const seen = new Set<string>();
  const replacements: PathReplacement[] = [];
  for (const [value, token] of known) {
    if (!value || value.length < 2) continue;
    const resolved = resolve(value);
    for (const variant of [resolved, resolved.replaceAll('\\', '/'), resolved.replaceAll('/', '\\')]) {
      const key = variant.toLowerCase();
      if (variant.length < 2 || seen.has(key)) continue;
      seen.add(key);
      replacements.push({ raw: variant, token });
    }
  }
  replacements.sort((left, right) => right.raw.length - left.raw.length);
  return replacements;
}

const GENERIC_SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/gu,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}\b/gu,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/giu,
  /\b(?:api[-_]?key|secret|token|password|passwd)\s*[:=]\s*["']?[^\s"',;)}\]]+/giu,
];

const GENERIC_PATH_PATTERNS: readonly RegExp[] = [
  /[A-Za-z]:[\\/][^\s"'`,;)}\]]+/gu,
  /\\\\[^\s"'`,;)}\]]+/gu,
  /\/(?:Users|home|var|tmp|private|opt|etc|mnt|root|srv|Volumes)\/[^\s"'`,;)}\]]+/gu,
];

export function redactBundleText(text: string, replacements: readonly PathReplacement[]): string {
  let out = text;
  for (const { raw, token } of replacements) {
    const flags = process.platform === 'win32' ? 'giu' : 'gu';
    out = out.replace(new RegExp(escapeRegExp(raw), flags), token);
  }
  for (const pattern of GENERIC_SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  for (const pattern of GENERIC_PATH_PATTERNS) {
    out = out.replace(pattern, '<PATH>');
  }
  return out;
}

const PATH_EVIDENCE_KEYS = new Set([
  'configPath', 'configuredRoot', 'currentRoot', 'anoPackageRoot', 'target', 'settingsPath', 'installedPluginsPath', 'sampleFiles',
]);

export function redactDoctorBundleDiagnostic(entry: unknown, replacements: readonly PathReplacement[]): Record<string, unknown> {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return {};
  const record = entry as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ['id', 'severity', 'client'] as const) {
    if (typeof record[key] === 'string') out[key] = redactBundleText(record[key] as string, replacements);
  }
  for (const key of ['problem', 'impact', 'fix'] as const) {
    if (typeof record[key] === 'string') out[key] = redactBundleText(record[key] as string, replacements);
  }
  if (record['evidence'] !== null && typeof record['evidence'] === 'object' && !Array.isArray(record['evidence'])) {
    const safeEvidence: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record['evidence'] as Record<string, unknown>)) {
      if (PATH_EVIDENCE_KEYS.has(k)) continue;
      if (typeof v === 'string') safeEvidence[k] = redactBundleText(v, replacements);
      else if (typeof v === 'number' || typeof v === 'boolean') safeEvidence[k] = v;
      else if (Array.isArray(v)) {
        safeEvidence[k] = v.map((item) => (typeof item === 'string' ? redactBundleText(item, replacements) : typeof item === 'number' || typeof item === 'boolean' ? item : '<REDACTED>'));
      }
    }
    if (Object.keys(safeEvidence).length > 0) out['evidence'] = safeEvidence;
  }
  return out;
}

export function describeDoctorBundle(): {
  readonly schema: typeof DOCTOR_BUNDLE_SCHEMA;
  readonly included: readonly DoctorBundleSection[];
  readonly excluded: readonly string[];
  readonly redaction: DoctorBundleRedactionPolicy;
} {
  return {
    schema: DOCTOR_BUNDLE_SCHEMA,
    included: DOCTOR_BUNDLE_INCLUDED,
    excluded: DOCTOR_BUNDLE_EXCLUDED,
    redaction: { paths: 'removed', content: 'excluded', secrets: 'removed' },
  };
}

/**
 * Build a shareable diagnostic bundle that removes filesystem paths,
 * repository/note/task contents, and secrets by default.
 */
export async function buildDoctorBundle(
  root: string,
  input: InstallationInput & { readonly home?: string } = {},
): Promise<DoctorBundleDocument> {
  const report = await doctor(root, input);
  const replacements = buildPathReplacements([
    [root, '<PROJECT_ROOT>'],
    [report.project.root, '<PROJECT_ROOT>'],
    [report.installation.packageRoot, '<PACKAGE_ROOT>'],
    [input.home ?? homedir(), '<HOME>'],
    [tmpdir(), '<TMPDIR>'],
  ]);
  const rawDiagnostics = (report as unknown as { diagnostics?: readonly unknown[] }).diagnostics;
  const checks: DoctorCheck[] = report.checks.map((check) => ({
    id: check.id,
    status: check.status,
    detail: redactBundleText(check.detail, replacements),
  }));
  const diagnostics = Array.isArray(rawDiagnostics)
    ? rawDiagnostics.map((item) => redactDoctorBundleDiagnostic(item, replacements))
    : [];
  return {
    ...describeDoctorBundle(),
    generatedAt: new Date().toISOString(),
    bundle: {
      package: report.package,
      node: {
        ...report.node,
        platform: process.platform,
        arch: process.arch,
      },
      installation: {
        mode: report.installation.mode,
        localDistExists: report.installation.localDistExists,
        npxCacheExists: report.installation.npxCacheExists,
        underNpxCache: report.installation.underNpxCache,
      },
      project: {
        packageJson: report.project.packageJson,
        gitWorkTree: report.project.gitWorkTree,
        anoDirectory: report.project.anoDirectory,
        ledgerSegments: report.project.ledgerSegments,
        graphCache: report.project.graphCache,
        auditStore: report.project.auditStore,
      },
      checks,
      diagnostics,
      tools: report.tools,
      human: report.human,
      network: report.network,
      schemaCheck: report.schemaCheck,
      caveats: [
        ...report.caveats.map((line) => redactBundleText(line, replacements)),
        'diagnostic bundle strips absolute paths, source/task/note content, and secrets by default',
      ],
    },
  };
}

const DARWIN_SYSTEM_SYMLINKS = new Set(['/var', '/tmp', '/etc']);

function assertNoSymlinkedAncestors(directory: string): void {
  let current = resolve(directory);
  for (;;) {
    const stat = lstatSync(current);
    if (stat.isSymbolicLink()) {
      if (!(process.platform === 'darwin' && DARWIN_SYSTEM_SYMLINKS.has(current))) {
        throw new Error('Refusing to write doctor bundle through a symlinked parent directory');
      }
    } else if (!stat.isDirectory()) {
      throw new Error('Doctor bundle parent path is not a directory');
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

/**
 * Safely write a diagnostic bundle to a new file without following symlinks
 * along the target or parent directory chain and without overwriting/truncating
 * an existing file. Compatible with macOS `/var` -> `/private/var` temp paths.
 */
export function writeDoctorBundleFile(outPath: string, bundleDoc: DoctorBundleDocument): void {
  const targetPath = resolve(outPath);
  try {
    const existing = lstatSync(targetPath);
    if (existing.isSymbolicLink()) {
      throw new Error('Refusing to write doctor bundle through a symlink target');
    }
    throw new Error('Refusing to overwrite existing doctor bundle target; choose a new file path');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  // Locate the deepest existing parent directory and collect missing segments.
  const missingSegments: string[] = [];
  let cursor = dirname(targetPath);
  for (;;) {
    try {
      const stat = lstatSync(cursor);
      if (stat.isSymbolicLink()) {
        if (!(process.platform === 'darwin' && DARWIN_SYSTEM_SYMLINKS.has(cursor))) {
          throw new Error('Refusing to write doctor bundle through a symlinked parent directory');
        }
      } else if (!stat.isDirectory()) {
        throw new Error('Doctor bundle parent path is not a directory');
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(cursor);
      if (parent === cursor) {
        throw new Error('Doctor bundle parent directory does not exist');
      }
      missingSegments.push(cursor.slice(parent.length).replace(/^[\\/]+/u, ''));
      cursor = parent;
    }
  }

  assertNoSymlinkedAncestors(cursor);

  let createdDir = cursor;
  for (const segment of missingSegments.reverse()) {
    createdDir = join(createdDir, segment);
    try {
      mkdirSync(createdDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const stat = lstatSync(createdDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('Refusing to write doctor bundle through a symlinked parent directory');
    }
  }

  const content = `${JSON.stringify(bundleDoc, null, 2)}\n`;
  const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(targetPath, flags, 0o600);
    writeFileSync(fd, content, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      throw new Error('Refusing to overwrite existing doctor bundle target; choose a new file path');
    }
    if (code === 'ELOOP') {
      throw new Error('Refusing to write doctor bundle through a symlink target');
    }
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
