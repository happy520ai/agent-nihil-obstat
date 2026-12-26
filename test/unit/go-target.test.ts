import assert from 'node:assert/strict';
import test from 'node:test';
import {
  activeFilesDigest,
  createGoTargetProof,
  GO_TARGET_NAMES,
  nativeGoTarget,
  parseGoTarget,
  targetName,
  targetParts,
} from '../../src/structure/go-target.ts';

test('Go target names are closed and map to their exact GOOS/GOARCH parts', () => {
  assert.deepEqual(GO_TARGET_NAMES, ['windows/amd64', 'linux/amd64', 'darwin/arm64']);

  const expected = {
    'windows/amd64': { goos: 'windows', goarch: 'amd64' },
    'linux/amd64': { goos: 'linux', goarch: 'amd64' },
    'darwin/arm64': { goos: 'darwin', goarch: 'arm64' },
  } as const;

  for (const target of GO_TARGET_NAMES) {
    assert.equal(parseGoTarget(target), target);
    assert.equal(targetName(expected[target].goos, expected[target].goarch), target);
    assert.deepEqual(targetParts(target), expected[target]);
  }

  assert.equal(targetName('linux', 'arm64'), undefined);
  assert.equal(targetName('windows', '386'), undefined);
  assert.throws(() => parseGoTarget('linux/arm64'), /Unsupported Go target/u);
  assert.throws(() => parseGoTarget(null), /Unsupported Go target/u);
});

test('native Go target maps the current host to the supported target or refuses it', () => {
  const goos = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : process.platform;
  const goarch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : process.arch;
  const expected = targetName(goos, goarch);

  if (expected === undefined) {
    assert.throws(() => nativeGoTarget(), /Current host is not supported/u);
  } else {
    assert.equal(nativeGoTarget(), expected);
  }
});

test('active-file digests are deterministic across ordering, duplicates, and separators', () => {
  const digest = activeFilesDigest(['pkg/z.go', 'pkg/a.go', 'pkg/a.go']);
  assert.equal(digest, activeFilesDigest(['pkg/a.go', 'pkg/z.go']));
  assert.equal(digest, activeFilesDigest(['pkg\\z.go', 'pkg\\a.go']));
  assert.match(digest, /^[a-f0-9]{64}$/u);
  assert.notEqual(digest, activeFilesDigest(['pkg/a.go', 'pkg/z.go', 'pkg/new.go']));
});

test('Go target proofs canonicalize the active-file manifest and bind target and executable facts', () => {
  const baseInput = {
    target: 'linux/amd64' as const,
    executable: 'toolchain/go' as const,
    executableSha256: 'a'.repeat(64),
    activeFiles: ['pkg/z.go', 'pkg/a.go'] as const,
  };
  const base = createGoTargetProof(baseInput);
  const reordered = createGoTargetProof({ ...baseInput, activeFiles: ['pkg/a.go', 'pkg/z.go'] });
  const manifestWithDuplicateAndBackslash = createGoTargetProof({
    ...baseInput,
    activeFiles: ['pkg\\z.go', 'pkg/a.go', 'pkg/a.go'],
  });

  assert.deepEqual(base.activeFiles, ['pkg/a.go', 'pkg/z.go']);
  assert.deepEqual(manifestWithDuplicateAndBackslash.activeFiles, ['pkg/a.go', 'pkg/z.go']);
  assert.equal(base.activeFilesSha256, activeFilesDigest(base.activeFiles));
  assert.equal(base.proofSha256, reordered.proofSha256);
  assert.equal(base.proofSha256, manifestWithDuplicateAndBackslash.proofSha256);
  assert.equal(base.cgoEnabled, '0');
  assert.match(base.executableSha256, /^[a-f0-9]{64}$/u);
  assert.match(base.proofSha256, /^[a-f0-9]{64}$/u);

  const targetChanged = createGoTargetProof({ ...baseInput, target: 'windows/amd64' });
  const manifestChanged = createGoTargetProof({ ...baseInput, activeFiles: ['pkg/a.go', 'pkg/changed.go'] });
  const executablePathChanged = createGoTargetProof({ ...baseInput, executable: 'toolchain/other-go' });
  const executableDigestChanged = createGoTargetProof({ ...baseInput, executableSha256: 'b'.repeat(64) });

  assert.notEqual(base.proofSha256, targetChanged.proofSha256);
  assert.notEqual(base.proofSha256, manifestChanged.proofSha256);
  assert.notEqual(base.activeFilesSha256, manifestChanged.activeFilesSha256);
  assert.notEqual(base.proofSha256, executablePathChanged.proofSha256);
  assert.notEqual(base.proofSha256, executableDigestChanged.proofSha256);
});
