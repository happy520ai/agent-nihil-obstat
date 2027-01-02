import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import { SHELL_EXECUTABLES } from './node.ts';
import { buildVerificationEnv } from '../evidence.ts';
import { createGoTargetProof, nativeGoTarget, parseGoTarget, targetParts, type GoTargetName } from '../../structure/go-target.ts';
import type { EvidenceEnvironment } from '../types.ts';
import type { EvidenceAdapter, EvidenceParseContext, EvidenceParseResult, EvidencePrepareRequest, PreparedEvidenceCommand } from './types.ts';

/**
 * Conservative `go test` evidence adapter.
 *
 * Go's file/package selection is deliberately kept explicit: package arguments
 * are project-local directories and must account for every direct `_test.go`
 * file in those directories. File-list mode is refused because it omits production
 * package sources. ANO owns the JSON result channel and the test repeat count.
 */
const GO_EXECUTABLES = new Set(['go', 'go.exe']);
const GO_TEST_ACTIONS = new Set(['start', 'run', 'pause', 'cont', 'pass', 'bench', 'fail', 'skip', 'output', 'build-output', 'build-fail']);
const TERMINAL_TEST_ACTIONS = new Set(['pass', 'bench', 'fail', 'skip']);
const SANITIZED_ENVIRONMENT = /^(?:GOFLAGS|GOENV|GO111MODULE|GOWORK|GOTOOLCHAIN|GOROOT|GOOS|GOARCH|CGO_ENABLED|GOEXPERIMENT|GOAMD64|GOARM|GOARM64|GO386|GOMIPS|GOMIPS64|GOPPC64|GORISCV64)$/i;
// A cold Go build cache can make the first list -test slow on Windows CI.
const GO_LIST_TIMEOUT_MS = 120_000;
const MAX_GO_OUTPUT_BYTES = 1_000_000;
const MAX_GO_JSON_LINE_BYTES = 256 * 1024;
/** Go's filename-selected build dimensions. Unknown suffixes are not guessed. */
const GOOS_SUFFIXES = new Set(['aix', 'android', 'darwin', 'dragonfly', 'freebsd', 'hurd', 'illumos', 'ios', 'js', 'linux', 'netbsd', 'openbsd', 'plan9', 'solaris', 'wasip1', 'windows', 'zos']);
const GOARCH_SUFFIXES = new Set(['386', 'amd64', 'arm', 'arm64', 'loong64', 'mips', 'mips64', 'mips64le', 'mipsle', 'ppc64', 'ppc64le', 'riscv64', 's390x', 'wasm']);

function fail(message: string): never { throw new Error(message); }

function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function normalizeProjectPath(root: string, candidate: string): string {
  const absolute = resolve(root, candidate);
  const path = relative(resolve(root), absolute).replaceAll('\\', '/');
  if (!path || path === '..' || path.startsWith('../') || isAbsolute(path)) fail(`Test path resolves outside the project: ${candidate}`);
  return path;
}

function normalizeProjectDirectory(root: string, candidate: string): string {
  const absolute = resolve(root, candidate);
  const path = relative(resolve(root), absolute).replaceAll('\\', '/');
  if (path === '..' || path.startsWith('../') || isAbsolute(path)) fail(`Package path resolves outside the project: ${candidate}`);
  return path;
}

function isWildcard(value: string): boolean {
  return /[*?\[\]]/u.test(value) || value.includes('...');
}

function isGoTestFile(path: string): boolean {
  return path.endsWith('_test.go') && basename(path) !== '_test.go';
}

function regularFile(path: string, description: string): void {
  let info;
  try { info = lstatSync(path); } catch { fail(`${description} does not exist: ${path}`); }
  if (!info.isFile()) fail(`${description} is not a regular file: ${path}`);
}

function regularDirectory(path: string, description: string): void {
  let info;
  try { info = lstatSync(path); } catch { fail(`${description} does not exist: ${path}`); }
  if (!info.isDirectory()) fail(`${description} is not a regular directory: ${path}`);
}

function hasGoBuildConstraint(source: string): boolean {
  const packageOffset = /^\s*package\s+/mu.exec(source)?.index ?? source.length;
  const header = source.slice(0, packageOffset);
  return /^\s*\/\/go:build\b/mu.test(header) || /^\s*\/\/\s*\+build\b/mu.test(header);
}

function hasCgoImport(source: string): boolean {
  if (/^\s*import\s+"C"\s*$/mu.test(source)) return true;
  const blocks = source.matchAll(/^\s*import\s*\(([\s\S]*?)^\s*\)/gmu);
  for (const match of blocks) {
    if ((match[1] ?? '').split(/\r?\n/u).some((line) => line.trim() === '"C"')) return true;
  }
  return false;
}

function packageManifest(root: string, directory: string, executable: string, target: { goos: string; goarch: string }): { activeFiles: string[]; testFiles: string[] } {
  const absolute = resolve(root, directory || '.');
  regularDirectory(absolute, 'Selected Go package directory');
  const activeFiles = activeGoFiles(root, directory, executable, target);
  const activeTestFiles = new Set(activeFiles.filter(isGoTestFile));
  const testFiles: string[] = [];
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.go')) continue;
    const path = directory ? `${directory}/${entry.name}` : entry.name;
    const source = readFileSync(resolve(absolute, entry.name), 'utf8');
    if (hasCgoImport(source)) {
      fail(`Go package contains CGO-selected source; refusing package selection: ${path}`);
    }
    if (activeTestFiles.has(path)) testFiles.push(path);
  }
  return { activeFiles, testFiles: testFiles.sort() };
}

function validateGoExecutable(root: string, rawExecutable: string): string {
  const name = basename(rawExecutable).toLowerCase();
  if (SHELL_EXECUTABLES.has(name)) fail(`Verification must not execute through a shell; the declared test file is not selected by argv: ${name}`);
  if (!isAbsolute(rawExecutable)) fail(`Verification must use an absolute Go executable path; refusing executable: ${rawExecutable}`);
  if (!GO_EXECUTABLES.has(name)) fail(`Verification must use the supported Go executable (go/go.exe); refusing executable: ${rawExecutable}`);
  const projectRoot = (() => {
    try { return realpathSync(resolve(root)); }
    catch { fail(`Project root cannot be resolved for Go executable containment: ${root}`); }
  })();
  const candidate = resolve(rawExecutable);
  const candidateReal = (() => {
    try { return realpathSync(candidate); }
    catch { fail(`Go executable does not exist or cannot be resolved: ${candidate}`); }
  })();
  const fromRoot = relative(projectRoot, candidateReal).replaceAll('\\', '/');
  if (fromRoot && fromRoot !== '..' && !fromRoot.startsWith('../') && !isAbsolute(fromRoot)) {
    fail('Go executable must not resolve inside the project under test');
  }
  let info;
  try { info = statSync(candidateReal); } catch { fail(`Go executable does not exist: ${candidateReal}`); }
  if (!info.isFile()) fail(`Go executable is not a regular file: ${candidateReal}`);
  return candidateReal;
}

function validateNoUserFlags(argv: readonly string[]): string[] {
  if (argv[1] !== 'test') fail(`Verification requires the exact Go subcommand 'test'; refusing subcommand: ${argv[1] ?? ''}`);
  const positionals: string[] = [];
  for (const token of argv.slice(2)) {
    if (token === '--') fail('Verification must not use the Go positional separator');
    if (token.startsWith('-')) {
      const lower = token.toLowerCase();
      if (/(?:^|=)(?:run|skip|bench|fuzz|list|test\.run|test\.skip|test\.bench|test\.fuzz|test\.list)(?:=|$)/u.test(lower)
        || /^(?:-run|-skip|-bench|-fuzz|-list|-test\.(?:run|skip|bench|fuzz|list))(?:=|$)/u.test(lower)) {
        fail(`Verification must not use Go test filter flags; refusing flag: ${token}`);
      }
      if (/^(?:-json|-v|-x|-o(?:=|$)|-exec(?:=|$)|-cover(?:profile|pkg|mode)?(?:=|$)|-outputdir(?:=|$)|-test\.(?:v|json|outputdir|timeout|count)|-count(?:=|$))/u.test(lower)) {
        fail(`Verification owns the Go test output and count; refusing flag: ${token}`);
      }
      fail(`Verification does not allow Go test flags; refusing flag: ${token}`);
    }
    if (!token || isWildcard(token)) fail(`Verification must not use wildcard or empty Go package/test arguments: ${token}`);
    positionals.push(token);
  }
  if (!positionals.length) fail('Verification requires at least one Go package or test file argument');
  return positionals;
}

function assertDeclaredTestFiles(root: string, tests: readonly string[]): string[] {
  if (!tests.length) fail('Verification requires at least one declared test file');
  const declared: string[] = [];
  const seen = new Set<string>();
  for (const test of tests) {
    if (isWildcard(test) || !isGoTestFile(test)) fail(`Declared Go test must be a complete _test.go file: ${test}`);
    const path = normalizeProjectPath(root, test);
    if (seen.has(path)) fail(`Declared Go test file is duplicated: ${path}`);
    seen.add(path);
    regularFile(resolve(root, path), 'Declared Go test file');
    declared.push(path);
  }
  return declared.sort();
}

function assertSelection(root: string, positionals: readonly string[], declared: readonly string[], executable: string, target: { goos: string; goarch: string }): { directories: string[]; activeFiles: string[] } {
  const declaredSet = new Set(declared);
  if (positionals.some((token) => isGoTestFile(token))) {
    fail('Verification only supports Go package-directory selectors; explicit _test.go argv omits production sources');
  }
  const selectedDirectories = positionals.map((token) => normalizeProjectDirectory(root, token));
  const uniqueDirectories = [...new Set(selectedDirectories)].sort();
  if (uniqueDirectories.length !== selectedDirectories.length) fail('Go package directories must not be duplicated');
  const manifests = uniqueDirectories.map((directory) => packageManifest(root, directory, executable, target));
  const allFiles = manifests.flatMap((manifest) => manifest.testFiles);
  const selectedSet = new Set(allFiles);
  for (const declaredFile of declared) {
    if (selectedSet.has(declaredFile)) continue;
    const source = readFileSync(resolve(root, declaredFile), 'utf8');
    if (hasGoBuildConstraint(source)) fail(`Declared Go test is not active under the fixed Go target; refusing build-constrained file: ${declaredFile}`);
    const stem = basename(declaredFile).slice(0, -'.go'.length);
    const suffixes = stem.split('_').slice(1);
    if (suffixes.some((suffix) => GOOS_SUFFIXES.has(suffix) || GOARCH_SUFFIXES.has(suffix))) {
      fail(`Declared Go test is inactive under the fixed GOOS/GOARCH target: ${declaredFile}`);
    }
  }
  if (selectedSet.size !== declaredSet.size || allFiles.some((path) => !declaredSet.has(path)) || declared.some((path) => !selectedSet.has(path))) {
    fail('Declared Go test files must be complete _test.go files for every selected package directory');
  }
  return { directories: uniqueDirectories, activeFiles: manifests.flatMap((manifest) => manifest.activeFiles) };
}

function readGoModulePath(root: string): string {
  const goMod = resolve(root, 'go.mod');
  regularFile(goMod, 'Go module file');
  const source = readFileSync(goMod, 'utf8');
  const modules = source.split(String.fromCharCode(10))
    .map((line) => line.replace(/\/\/.*$/u, '').trim())
    .filter((line) => line.startsWith('module '))
    .map((line) => line.slice('module '.length).trim());
  if (modules.length !== 1 || !modules[0] || !/^[A-Za-z0-9][A-Za-z0-9._+:/~-]*$/u.test(modules[0])) {
    fail('Verification requires exactly one valid module path in the project go.mod');
  }
  return modules[0];
}

function packageImportPaths(root: string, directories: readonly string[]): string[] {
  const modulePath = readGoModulePath(root);
  return directories.map((directory) => directory === '' ? modulePath : `${modulePath}/${directory}`);
}

function hostGoTarget(): { goos: string; goarch: string } {
  const target = nativeGoTarget();
  return targetParts(target);
}

function jsonObjects(text: string): Array<Record<string, unknown>> {
  const objects: Array<Record<string, unknown>> = [];
  let start = -1;
  let depth = 0;
  let string = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (string) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') string = false;
      continue;
    }
    if (char === '"') { string = true; continue; }
    if (char === '{') {
      if (depth === 0) start = index;
      depth += 1;
    } else if (char === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const value: unknown = JSON.parse(text.slice(start, index + 1));
        if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('Go list returned a non-object package metadata record');
        objects.push(value as Record<string, unknown>);
        start = -1;
      }
    }
  }
  return objects;
}

function activeGoFiles(root: string, directory: string, executable: string, target: { goos: string; goarch: string }): string[] {
  const envExclude = Object.keys(process.env).filter((key) => SANITIZED_ENVIRONMENT.test(key));
  const env = buildVerificationEnv(process.env, {
    envExclude,
    env: { GOFLAGS: '', GOENV: 'off', GO111MODULE: 'on', GOWORK: 'off', GOTOOLCHAIN: 'local', CGO_ENABLED: '0', GOOS: target.goos, GOARCH: target.goarch },
  });
  const result = spawnSync(executable, ['list', '-json', '-test', `./${directory || '.'}`], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    env,
    timeout: GO_LIST_TIMEOUT_MS,
  });
  if (result.error !== undefined || result.status !== 0) {
    fail(`Go list could not prove the active file set for ${directory || '.'}: ${result.stderr || result.error?.message || `exit ${result.status}`}`);
  }
  let records: Array<Record<string, unknown>>;
  try { records = jsonObjects(String(result.stdout)); }
  catch (error) { fail(`Go list returned malformed package metadata for ${directory || '.'}: ${error instanceof Error ? error.message : String(error)}`); }
  const primary = records.find((record) => typeof record.ImportPath === 'string' && !String(record.ImportPath).includes('.test') && record.ForTest === undefined);
  if (primary === undefined) fail(`Go list returned no primary package metadata for ${directory || '.'}`);
  const files = [
    ...(Array.isArray(primary.GoFiles) ? primary.GoFiles : []),
    ...(Array.isArray(primary.TestGoFiles) ? primary.TestGoFiles : []),
    ...(Array.isArray(primary.XTestGoFiles) ? primary.XTestGoFiles : []),
  ];
  if (files.some((file) => typeof file !== 'string')) fail(`Go list returned invalid file metadata for ${directory || '.'}`);
  return [...new Set((files as string[]).map((file) => directory ? `${directory}/${file}` : file))].sort();
}

function sha256File(path: string): string {
  try { return createHash('sha256').update(readFileSync(path)).digest('hex'); }
  catch { fail(`Go executable is not readable: ${path}`); }
}

interface GoEvent {
  readonly Action: string;
  readonly Package?: string;
  readonly ImportPath?: string;
  readonly Test?: string;
  readonly Output?: string;
  readonly Elapsed?: number;
  readonly Time?: string;
}

function validString(value: unknown): value is string { return typeof value === 'string' && value.length > 0; }

function parseEvent(line: string, lineNumber: number): GoEvent {
  if (Buffer.byteLength(line, 'utf8') > MAX_GO_JSON_LINE_BYTES) fail(`Go test JSON record exceeds the ${MAX_GO_JSON_LINE_BYTES}-byte limit at line ${lineNumber}`);
  let raw: unknown;
  try { raw = JSON.parse(line); }
  catch { fail(`Go test JSON output contains malformed or incomplete record at line ${lineNumber}`); }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail(`Go test JSON record is not an object at line ${lineNumber}`);
  const record = raw as Record<string, unknown>;
  if (!validString(record.Action) || !GO_TEST_ACTIONS.has(record.Action)) fail(`Go test JSON record has an unsupported action at line ${lineNumber}`);
  if (record.Package !== undefined && typeof record.Package !== 'string') fail(`Go test JSON record has an invalid package at line ${lineNumber}`);
  if (record.ImportPath !== undefined && typeof record.ImportPath !== 'string') fail(`Go test JSON record has an invalid import path at line ${lineNumber}`);
  if (record.Test !== undefined && !validString(record.Test)) fail(`Go test JSON record has an invalid test name at line ${lineNumber}`);
  if (record.Output !== undefined && typeof record.Output !== 'string') fail(`Go test JSON record has invalid output at line ${lineNumber}`);
  if (record.Elapsed !== undefined && (typeof record.Elapsed !== 'number' || !Number.isFinite(record.Elapsed) || record.Elapsed < 0)) fail(`Go test JSON record has an invalid elapsed value at line ${lineNumber}`);
  if (record.Time !== undefined && typeof record.Time !== 'string') fail(`Go test JSON record has an invalid timestamp at line ${lineNumber}`);
  if ((record.Action === 'output' || record.Action === 'build-output') && record.Output === undefined) fail(`Go test JSON output record is missing Output at line ${lineNumber}`);
  if (record.Action === 'run' || record.Action === 'pause' || record.Action === 'cont' || record.Action === 'bench') {
    if (!validString(record.Test)) fail(`Go test ${record.Action} record is missing Test at line ${lineNumber}`);
  }
  return record as unknown as GoEvent;
}

function parseGoJsonOutput(context: EvidenceParseContext): EvidenceParseResult {
  const transcript = context as EvidenceParseContext & { readonly stdoutTruncated?: boolean; readonly stderrTruncated?: boolean };
  if (transcript.stdoutTruncated === true || transcript.stderrTruncated === true) {
    return { counts: {}, ok: false, error: 'Go test output was truncated before a complete JSON event stream was captured' };
  }
  if (Buffer.byteLength(context.stdout, 'utf8') > MAX_GO_OUTPUT_BYTES || Buffer.byteLength(context.stderr, 'utf8') > MAX_GO_OUTPUT_BYTES) {
    return { counts: {}, ok: false, error: `Go test output exceeds the ${MAX_GO_OUTPUT_BYTES}-byte limit` };
  }

  if (context.stderr.trim().length > 0) {
    return { counts: {}, ok: false, error: 'go test wrote unexpected non-JSON data to stderr' };
  }

  const tests = new Map<string, 'pass' | 'fail' | 'skip' | 'bench'>();
  const startedTests = new Set<string>();
  const startedPackages = new Set<string>();
  const terminalPackages = new Map<string, 'pass' | 'fail'>();
  let build = 0;
  let packageFailures = 0;
  let lineNumber = 0;
  try {
    const lines = context.stdout.split(/\r?\n/u);
    for (const rawLine of lines) {
      if (!rawLine.trim()) continue;
      lineNumber += 1;
      const event = parseEvent(rawLine, lineNumber);
      const packageName = event.Package;
      const testKey = packageName === undefined || event.Test === undefined
        ? undefined
        : `${packageName}\0${event.Test}`;

      if (event.Action === 'build-fail') {
        build += 1;
        continue;
      }
      if (event.Action === 'start') {
        if (!validString(packageName) || event.Test !== undefined) fail(`Go test package start record is missing a package at line ${lineNumber}`);
        if (startedPackages.has(packageName)) fail(`Go test JSON output has duplicate package start for ${packageName}`);
        startedPackages.add(packageName);
        continue;
      }
      if (event.Action === 'run' || event.Action === 'pause' || event.Action === 'cont') {
        if (!validString(packageName) || testKey === undefined || !startedPackages.has(packageName)) {
          fail(`Go test ${event.Action} record does not belong to a selected package at line ${lineNumber}`);
        }
        if (event.Action === 'run') {
          if (startedTests.has(testKey)) fail(`Go test JSON output has duplicate test start for ${event.Test}`);
          startedTests.add(testKey);
        }
        continue;
      }
      if (event.Action === 'output' || event.Action === 'build-output') {
        if (packageName !== undefined && !startedPackages.has(packageName)) {
          fail(`Go test output record references an unselected package at line ${lineNumber}`);
        }
        continue;
      }
      if (!TERMINAL_TEST_ACTIONS.has(event.Action)) continue;

      if (event.Test === undefined) {
        if (!validString(packageName) || !startedPackages.has(packageName)) {
          fail(`Go test package terminal record does not belong to a selected package at line ${lineNumber}`);
        }
        if (terminalPackages.has(packageName)) fail(`Go test JSON output has duplicate package terminal event for ${packageName}`);
        if (event.Action === 'bench') fail(`Go test package terminal event has unsupported bench action for ${packageName}`);
        const packageAction = event.Action === 'fail' ? 'fail' : 'pass';
        terminalPackages.set(packageName, packageAction);
        if (packageAction === 'fail') packageFailures += 1;
        continue;
      }

      if (!validString(packageName) || testKey === undefined || !startedPackages.has(packageName)) {
        fail(`Go test terminal record does not belong to a selected package at line ${lineNumber}`);
      }
      if (!startedTests.has(testKey)) fail(`Go test terminal record has no matching test start for ${event.Test}`);
      if (tests.has(testKey)) fail(`Go test JSON output has duplicate terminal events for ${event.Test}`);
      tests.set(testKey, event.Action as 'pass' | 'bench' | 'fail' | 'skip');
    }
    const expectedPackages = context.testPackages;
    if (expectedPackages === undefined || expectedPackages.length === 0 || expectedPackages.some((packageName) => !validString(packageName))) {
      fail('Go test expected package set is missing or invalid');
    }
    if (startedPackages.size === 0) {
      if (build === 0) fail('Go test JSON output contains no selected package');
      // Go can emit a build-fail record before any package start record. This
      // stream remains fail-closed below, but its build count is useful evidence.
    } else {
      const expectedPackageSet = new Set(expectedPackages);
      const missingPackages = [...expectedPackageSet].filter((packageName) => !startedPackages.has(packageName));
      const extraPackages = [...startedPackages].filter((packageName) => !expectedPackageSet.has(packageName));
      if (missingPackages.length > 0 || extraPackages.length > 0 || expectedPackageSet.size !== startedPackages.size) {
        fail(`Go test package set mismatch; missing: ${missingPackages.join(', ') || 'none'}; extra: ${extraPackages.join(', ') || 'none'}`);
      }
      for (const packageName of startedPackages) {
        if (!terminalPackages.has(packageName)) fail(`Go test output ended before package ${packageName} completed`);
      }
      for (const packageName of terminalPackages.keys()) {
        if (!startedPackages.has(packageName)) fail(`Go test output contains an unselected package terminal event: ${packageName}`);
      }
      for (const testKey of startedTests) {
        if (!tests.has(testKey)) fail(`Go test JSON output ended before test ${testKey.replace('\\0', ':')} completed`);
      }
    }
  } catch (error) {
    return { counts: {}, ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  let pass = 0;
  let failed = 0;
  let skipped = 0;
  for (const status of tests.values()) {
    if (status === 'pass' || status === 'bench') pass += 1;
    else if (status === 'fail') failed += 1;
    else skipped += 1;
  }
  const counts: Record<string, number> = {
    tests: tests.size,
    pass,
    fail: failed,
    skipped,
    build,
  };
  const noTests = tests.size === 0 && build === 0 && packageFailures === 0;
  if (context.error !== undefined) return { counts, ok: false };
  if (context.timedOut) return { counts, ok: false, error: 'go test timed out before producing a complete JSON result' };
  if (context.signal !== null) return { counts, ok: false, error: 'go test terminated by a signal' };
  if (context.exitCode === null) return { counts, ok: false, error: 'go test did not exit normally' };
  if (build > 0) return { counts, ok: false, error: 'go test reported a build failure' };
  if (noTests) return { counts, ok: false, error: 'go test reported no tests' };
  if (packageFailures > 0) return { counts, ok: false, error: 'go test reported a package failure' };
  if (context.exitCode === 0 && (failed > 0 || skipped > 0)) return { counts, ok: false, error: 'go test exited 0 but the JSON result reports failures or skipped tests' };
  if (context.exitCode !== 0) return { counts, ok: false };
  return { counts, ok: pass === tests.size && failed === 0 && skipped === 0 };
}

export const goEvidenceAdapter: EvidenceAdapter = {
  id: 'go',
  detect(argv: readonly string[]): boolean {
    if (argv.length < 2 || !isAbsolute(argv[0]!)) return false;
    return GO_EXECUTABLES.has(basename(argv[0]!).toLowerCase()) && argv[1] === 'test';
  },
  prepare(request: EvidencePrepareRequest): PreparedEvidenceCommand {
    const executable = validateGoExecutable(request.root, request.argv[0] ?? '');
    const positionals = validateNoUserFlags(request.argv);
    const declared = assertDeclaredTestFiles(request.root, request.testFiles);
    const target = request.goTarget === undefined ? nativeGoTarget() : parseGoTarget(request.goTarget);
    if (target !== nativeGoTarget()) fail(`Go target ${target} is not natively executable on this host; cross-builds cannot count as test evidence`);
    const targetPartsValue = targetParts(target);
    const { directories, activeFiles } = assertSelection(request.root, positionals, declared, executable, targetPartsValue);
    const testPackages = packageImportPaths(request.root, directories);
    const executableSha256 = sha256File(executable);
    const goTargetProof = createGoTargetProof({ target, executable, executableSha256, activeFiles });
    const envExclude = Object.keys(process.env).filter((key) => SANITIZED_ENVIRONMENT.test(key)).sort();
    return {
      argv: [executable, ...request.argv.slice(1), '-json', '-count=1'],
      persistedArgv: [executable, ...request.argv.slice(1)],
      testFiles: [...request.testFiles],
      testPackages,
      environment: {
        go: executable,
        goSha256: executableSha256,
        goTarget: target,
        goTargetProofSha256: goTargetProof.proofSha256,
        goActiveFilesSha256: goTargetProof.activeFilesSha256,
      } as unknown as Readonly<Partial<EvidenceEnvironment>>,
      goTargetProof,
      env: {
        GOFLAGS: '', GOENV: 'off', GO111MODULE: 'on', GOWORK: 'off', GOTOOLCHAIN: 'local', GOROOT: '',
        GOOS: targetPartsValue.goos, GOARCH: targetPartsValue.goarch, CGO_ENABLED: '0', GOEXPERIMENT: '',
      },
      ...(envExclude.length > 0 ? { envExclude } : {}),
    };
  },
  parse(context: EvidenceParseContext): EvidenceParseResult {
    return parseGoJsonOutput(context);
  },
};

export { parseGoJsonOutput };
export const GO_TEST_SANITIZED_VARIABLES = ['GOFLAGS', 'GOENV', 'GO111MODULE', 'GOWORK', 'GOTOOLCHAIN'] as const;
export const goExecutablePathMatches = (left: string, right: string): boolean => samePath(left, right);
