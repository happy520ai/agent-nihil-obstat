import { createHash } from 'node:crypto';
import { basename, resolve } from 'node:path';

export const GO_TARGET_NAMES = ['windows/amd64', 'linux/amd64', 'darwin/arm64'] as const;
export type GoTargetName = (typeof GO_TARGET_NAMES)[number];

export interface GoTargetProof {
  readonly target: GoTargetName;
  readonly goos: 'windows' | 'linux' | 'darwin';
  readonly goarch: 'amd64' | 'arm64';
  readonly cgoEnabled: '0';
  readonly executable: string;
  readonly executableSha256: string;
  readonly activeFiles: readonly string[];
  readonly activeFilesSha256: string;
  readonly proofSha256: string;
}

export function targetName(goos: string, goarch: string): GoTargetName | undefined {
  const value = `${goos}/${goarch}`;
  return (GO_TARGET_NAMES as readonly string[]).includes(value) ? value as GoTargetName : undefined;
}

export function parseGoTarget(value: unknown): GoTargetName {
  if (typeof value !== 'string' || !(GO_TARGET_NAMES as readonly string[]).includes(value)) {
    throw new Error(`Unsupported Go target: ${String(value)}; expected ${GO_TARGET_NAMES.join(', ')}`);
  }
  return value as GoTargetName;
}

export function targetParts(target: GoTargetName): { goos: 'windows' | 'linux' | 'darwin'; goarch: 'amd64' | 'arm64' } {
  const [goos, goarch] = target.split('/') as ['windows' | 'linux' | 'darwin', 'amd64' | 'arm64'];
  return { goos, goarch };
}

export function nativeGoTarget(): GoTargetName {
  const goos = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : process.platform;
  const goarch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : process.arch;
  const target = targetName(goos, goarch);
  if (target === undefined) throw new Error(`Current host is not supported by the Go evidence adapter: ${goos}/${goarch}`);
  return target;
}

export function normalizeGoExecutable(path: string): string {
  return resolve(path).replaceAll('\\', '/');
}

export function activeFilesDigest(files: readonly string[]): string {
  const hash = createHash('sha256');
  for (const file of [...new Set(files)].sort()) hash.update(file.replaceAll('\\', '/')).update('\0');
  return hash.digest('hex');
}

function proofDigest(input: Omit<GoTargetProof, 'proofSha256'>): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export function createGoTargetProof(input: {
  target: GoTargetName;
  executable: string;
  executableSha256: string;
  activeFiles: readonly string[];
}): GoTargetProof {
  const parts = targetParts(input.target);
  const activeFiles = [...new Set(input.activeFiles.map((file) => file.replaceAll('\\', '/')))].sort();
  const base = {
    target: input.target,
    goos: parts.goos,
    goarch: parts.goarch,
    cgoEnabled: '0' as const,
    executable: normalizeGoExecutable(input.executable),
    executableSha256: input.executableSha256,
    activeFiles,
    activeFilesSha256: activeFilesDigest(activeFiles),
  };
  return { ...base, proofSha256: proofDigest(base) };
}

export function isGoExecutablePath(path: string): boolean {
  const name = basename(path).toLowerCase();
  return name === 'go' || name === 'go.exe';
}
