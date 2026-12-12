import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { assertSafeTargetPath } from '../../src/clients/config.ts';
import { ensureSafeDirectory } from '../../src/connect/paths.ts';
import { anchoredPath, isDirectInvocation } from '../../src/core/paths.ts';

/**
 * Regression coverage for the macOS `/var` -> `/private/var` system symlink:
 * hardening must canonicalize links above a trusted project root but keep
 * refusing links at or below it.
 */

function linkDirectory(target: string, path: string): boolean {
  try {
    symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

function fixture(t: test.TestContext): string {
  const base = mkdtempSync(join(tmpdir(), 'ano-anchor-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

test('an anchored chain resolves a link above the trusted root and lists only components below it', (t) => {
  const base = fixture(t);
  const realParent = join(base, 'real-parent');
  mkdirSync(join(realParent, 'root'), { recursive: true });
  const alias = join(base, 'alias');
  if (!linkDirectory(realParent, alias)) {
    t.skip('platform cannot create a directory link');
    return;
  }
  const anchored = anchoredPath(join(alias, 'root'), join(alias, 'root', '.ano', 'connect'));
  assert.ok(anchored !== undefined);
  assert.equal(anchored.base, realpathSync(join(realParent, 'root')));
  assert.deepEqual(anchored.parts, ['.ano', 'connect']);
  // The trusted root itself is a symlink: identity is not silently trusted.
  assert.equal(anchoredPath(alias, join(alias, 'root')), undefined);
  // A target outside the trusted root never gets the anchor treatment.
  assert.equal(anchoredPath(join(alias, 'root'), join(base, 'elsewhere')), undefined);
});

test('connect directory creation works through a link above the root but still refuses links below it', (t) => {
  const base = fixture(t);
  const realParent = join(base, 'real-parent');
  mkdirSync(join(realParent, 'root'), { recursive: true });
  const alias = join(base, 'alias');
  if (!linkDirectory(realParent, alias)) {
    t.skip('platform cannot create a directory link');
    return;
  }
  const trustedRoot = join(alias, 'root');
  ensureSafeDirectory(join(trustedRoot, '.ano', 'connect'), trustedRoot);
  assert.ok(existsSync(join(realParent, 'root', '.ano', 'connect')));

  const outside = join(base, 'outside');
  mkdirSync(outside);
  assert.ok(linkDirectory(outside, join(realParent, 'root', 'linked')));
  assert.throws(
    () => ensureSafeDirectory(join(trustedRoot, 'linked', 'nested'), trustedRoot),
    /Refusing to write through a symbolic link\/junction/u,
  );
});

test('client config scope anchoring accepts a link above allowedRoot and refuses a link inside it', (t) => {
  const base = fixture(t);
  const realParent = join(base, 'real-parent');
  mkdirSync(join(realParent, 'root'), { recursive: true });
  const alias = join(base, 'alias');
  if (!linkDirectory(realParent, alias)) {
    t.skip('platform cannot create a directory link');
    return;
  }
  const allowedRoot = join(alias, 'root');
  const target = {
    clientId: 'claude-code',
    scope: 'project' as const,
    path: join(allowedRoot, '.mcp.json'),
    format: 'json' as const,
    serverPath: ['mcpServers'],
    serverName: 'ano',
    allowedRoot,
  };
  assert.equal(assertSafeTargetPath(target), target.path);

  const outside = join(base, 'outside');
  mkdirSync(outside);
  assert.ok(linkDirectory(outside, join(realParent, 'root', 'linked-dir')));
  assert.throws(
    () => assertSafeTargetPath({ ...target, path: join(allowedRoot, 'linked-dir', 'config.json') }),
    /Refusing to traverse a symbolic link\/junction/u,
  );
});

test('entrypoint detection recognizes a module reached through a link above it', (t) => {
  const base = fixture(t);
  const realDir = join(base, 'real-entry');
  mkdirSync(realDir);
  const realFile = join(realDir, 'cli.js');
  writeFileSync(realFile, 'export const loaded = true;\n');
  const alias = join(base, 'alias-entry');
  if (!linkDirectory(realDir, alias)) {
    t.skip('platform cannot create a directory link');
    return;
  }
  // The module URL may stay lexical when the entrypoint is reached through an
  // ancestor link; argv[1] may use either spelling. Both must be recognized.
  const moduleUrl = pathToFileURL(realpathSync(realFile)).href;
  assert.equal(isDirectInvocation(join(alias, 'cli.js'), moduleUrl), true);
  assert.equal(isDirectInvocation(realFile, moduleUrl), true);
  assert.equal(isDirectInvocation(join(realDir, 'other.js'), moduleUrl), false);
  assert.equal(isDirectInvocation(undefined, moduleUrl), false);
});
