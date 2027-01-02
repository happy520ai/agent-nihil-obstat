import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { resolveProjectScan } from '../../src/core/project-scan.ts';
import { checkGraphFreshness, collectSourceMetadata, metadataMatches, snapshotMatchesContent, type SourceMetadata } from '../../src/structure/fresh.ts';
import { GraphStore } from '../../src/structure/store.ts';
import type { GraphSnapshot } from '../../src/structure/types.ts';

async function fixture(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano structure warm '));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, content] of Object.entries({
    '.git/HEAD': 'ref: refs/heads/main\n',
    '.pm/project.json': JSON.stringify({ name: 'structure-warm' }),
    'package.json': JSON.stringify({ name: 'structure-warm' }),
    'src/a.ts': 'export const a = 1;\n',
    'src/b.ts': 'export const b = 2;\n',
    'src/nested/c.ts': 'export const c = 3;\n',
    'docs/readme.md': '# readme\n',
  })) {
    const absolute = join(root, path);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
  return root;
}

async function openStore(root: string, extra: Record<string, unknown> = {}): Promise<GraphStore> {
  const scan = await resolveProjectScan({ startRoot: root, allowMissingPmRoot: true });
  return await GraphStore.open(root, { scan, ...extra });
}

function sortedEntries(map: ReadonlyMap<string, SourceMetadata>): Array<[string, SourceMetadata]> {
  return [...map.entries()].sort(([a], [b]) => Buffer.from(a).compare(Buffer.from(b)));
}

/** Test-only serial reference walk; the production collector must match it. */
async function serialMetadata(
  baseRoot: string,
  sourceRoots: readonly string[],
  excludes: (path: string, isDirectory?: boolean) => boolean,
): Promise<Map<string, SourceMetadata>> {
  const out = new Map<string, SourceMetadata>();
  const walk = async (directory: string, relativeDirectory: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => Buffer.from(a.name).compare(Buffer.from(b.name)));
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      const relativePath = relativeDirectory.length === 0 ? entry.name : `${relativeDirectory}/${entry.name}`;
      if (excludes(relativePath, entry.isDirectory())) continue;
      if (entry.isFile() && /\.pyc$/u.test(relativePath)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(absolute, relativePath);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const stats = await lstat(absolute);
        out.set(relative(baseRoot, absolute).split(sep).join('/'), {
          size: stats.size,
          mtimeMs: stats.mtimeMs,
          ino: String(stats.ino),
          ctimeMs: stats.ctimeMs,
          hash: '',
        });
      } catch {
        // vanished/unreadable entries stay absent
      }
    }
  };
  for (const sourceRoot of sourceRoots) await walk(sourceRoot, '');
  return out;
}

test('a warm graph cache answers from metadata only and reads no content', async (t) => {
  const root = await fixture(t);
  const first = await openStore(root);
  try {
    const outcome = await first.ensureFresh();
    assert.equal(outcome.cache, 'miss', 'first open builds');
    assert.equal(first.freshness().status, 'fresh');
  } finally {
    first.close();
  }

  // Reopen: the persisted manifest must answer the freshness question with
  // zero content reads. The read seam counts every disk read.
  let reads = 0;
  const second = await openStore(root, { readFile: async () => { reads += 1; return ''; } });
  try {
    const outcome = await second.ensureFresh();
    assert.equal(outcome.cache, 'hit', 'valid manifest is a cache hit');
    assert.equal(outcome.stale, false);
    assert.equal(second.freshness().status, 'fresh');
    assert.equal(reads, 0, 'warm path must not read file content');
  } finally {
    second.close();
  }
});

test('a cached snapshot with degraded caveats is reported degraded, not fresh', async (t) => {
  const root = await fixture(t);
  const first = await openStore(root);
  try {
    await first.ensureFresh();
  } finally {
    first.close();
  }

  const database = new DatabaseSync(join(root, '.ano', 'cache', 'graph.db'));
  try {
    const row = database.prepare("SELECT value FROM meta WHERE key = 'caveats'").get() as { value?: string } | undefined;
    assert.ok(row?.value);
    const caveats = JSON.parse(row.value) as { degradedReasons: string[] };
    caveats.degradedReasons = ['fingerprint-degraded:src/a.ts:EACCES'];
    database.prepare("UPDATE meta SET value = ? WHERE key = 'caveats'").run(JSON.stringify(caveats));
  } finally {
    database.close();
  }

  const second = await openStore(root);
  try {
    const freshness = second.freshness();
    assert.equal(freshness.status, 'degraded');
    if (freshness.status === 'degraded') assert.deepEqual(freshness.reasons, ['fingerprint-degraded:src/a.ts:EACCES']);
    const outcome = await second.ensureFresh();
    assert.equal(outcome.cache, 'miss', 'a degraded snapshot must be rebuilt, never answered from the cache as fresh');
    assert.equal(second.freshness().status, 'fresh', 'the healthy rebuild clears the transient degraded caveat');
  } finally {
    second.close();
  }
});

test('a same-size write with a restored mtime is still caught by ctime content recheck', async (t) => {
  const root = await fixture(t);
  // Pin the mtime to a whole-ms instant before the first build so the later
  // restore is exact (utimes truncates sub-millisecond fractions).
  const pinned = new Date(Date.now() - 120_000);
  await utimes(join(root, 'src', 'a.ts'), pinned, pinned);
  const first = await openStore(root);
  try {
    await first.ensureFresh();
  } finally {
    first.close();
  }

  // Same byte size, so a size/mtime-only shortcut would call this fresh.
  // utimes restores mtime but the write bumped ctime, which the manifest
  // records; the file is then re-verified by content and fails closed.
  await writeFile(join(root, 'src', 'a.ts'), 'export const a = 2;\n');
  await utimes(join(root, 'src', 'a.ts'), pinned, pinned);
  const touched = await lstat(join(root, 'src', 'a.ts'));
  assert.equal(touched.size, 20, 'fixture keeps the size identical');
  assert.ok(Math.abs(touched.mtimeMs - pinned.getTime()) < 1, 'mtime is restored within filesystem timestamp precision');

  const second = await openStore(root);
  try {
    assert.notEqual(second.freshness().status, 'fresh', 'restored mtime must not launder a content change');
    const outcome = await second.ensureFresh();
    assert.equal(outcome.cache, 'miss', 'untrusted metadata degrades to a rebuild');
  } finally {
    second.close();
  }
});

test('a stale graph is reported stale and never silently reused as fresh', async (t) => {
  const root = await fixture(t);
  const first = await openStore(root);
  try {
    await first.ensureFresh();
  } finally {
    first.close();
  }
  await writeFile(join(root, 'src', 'b.ts'), 'export const b = 3;\n');

  const second = await openStore(root);
  try {
    const outcome = await second.ensureFresh();
    assert.equal(outcome.stale, true, 'changed content is reported, not hidden');
    assert.equal(outcome.cache, 'miss');
    assert.equal(second.freshness().status, 'stale');
  } finally {
    second.close();
  }
});

test('scan configuration drift invalidates the warm cache and forces a rebuild', async (t) => {
  const root = await fixture(t);
  const first = await openStore(root);
  try {
    await first.ensureFresh();
  } finally {
    first.close();
  }

  // A different exclusion set changes the scan key, so the persisted manifest
  // no longer belongs to this configuration.
  const second = await openStore(root, { scan: await resolveProjectScan({ startRoot: root, allowMissingPmRoot: true, exclude: ['docs/**'] }) });
  try {
    const outcome = await second.ensureFresh();
    assert.equal(outcome.cache, 'miss', 'scan drift must not answer from the old manifest');
    assert.equal(second.freshness().status, 'fresh', 'the rebuild produces a fresh graph');
  } finally {
    second.close();
  }
});

test('added, removed and renamed files are all detected on the warm path', async (t) => {
  const root = await fixture(t);
  const first = await openStore(root);
  try {
    await first.ensureFresh();
  } finally {
    first.close();
  }
  await writeFile(join(root, 'src', 'added.ts'), 'export const added = 1;\n');
  await rm(join(root, 'src', 'b.ts'));

  const second = await openStore(root);
  try {
    const outcome = await second.ensureFresh();
    assert.equal(outcome.cache, 'miss');
    assert.equal(outcome.stale, true);
    assert.equal(second.freshness().status, 'stale');
  } finally {
    second.close();
  }
});

test('symlinks are skipped by the metadata walk and a new link cannot fake freshness', async (t) => {
  const root = await fixture(t);
  const linked = join(root, 'linked.ts');
  await writeFile(linked, 'export const linked = 1;\n');

  const first = await openStore(root);
  try {
    await first.ensureFresh();
  } finally {
    first.close();
  }
  // followLinks is off by default: the metadata collector skips links, so the
  // link is outside the graph and must not disturb the warm verdict.
  await symlink('linked.ts', join(root, 'src', 'shortcut.ts')).catch(() => undefined);

  const second = await openStore(root);
  try {
    const outcome = await second.ensureFresh();
    assert.equal(outcome.cache, 'hit', 'an unfollowed link is not graph input');
    assert.equal(second.freshness().status, 'fresh');
  } finally {
    second.close();
  }
});

test('concurrent metadata walks are order-independent and complete', async (t) => {
  const root = await fixture(t);
  const scan = await resolveProjectScan({ startRoot: root, allowMissingPmRoot: true });
  const one = await collectSourceMetadata(root, scan.sourceRoots, scan.excludes);
  const two = await collectSourceMetadata(root, scan.sourceRoots, scan.excludes);
  assert.deepEqual([...one.keys()].sort(), [...two.keys()].sort());
  assert.equal(one.get('src/a.ts')?.size, (await lstat(join(root, 'src', 'a.ts'))).size);
  assert.ok(one.get('src/a.ts')?.hash === '' && one.get('src/nested/c.ts')?.hash === '', 'metadata rows carry no content hash');
});

test('two concurrent graph stores serialize their writes without losing data', async (t) => {
  const root = await fixture(t);
  const [a, b] = await Promise.all([openStore(root), openStore(root)]);
  try {
    const [outcomeA, outcomeB] = await Promise.all([a.ensureFresh(), b.ensureFresh()]);
    assert.equal(outcomeA.cache === 'hit' || outcomeA.cache === 'miss', true);
    assert.equal(outcomeB.cache === 'hit' || outcomeB.cache === 'miss', true);
    assert.equal(a.filesList().length > 0, true);
    assert.equal(b.filesList().length > 0, true);
    assert.equal(a.revision.length > 0, true);
    assert.equal(b.revision.length > 0, true);
  } finally {
    a.close();
    b.close();
  }
});

test('content hashing stays the authority when metadata is untrustworthy', async (t) => {
  const root = await fixture(t);
  // A file whose mtime is ahead of the build instant is "touched around the
  // build": its metadata cannot be trusted, so the manifest hash must be
  // re-verified by content on every warm check.
  await utimes(join(root, 'src', 'a.ts'), new Date(0), new Date(Date.now() + 120_000));
  const readFile = async (p: string) => await import('node:fs/promises').then((fs) => fs.readFile(p, 'utf8'));
  let reads = 0;
  const countingRead = async (p: string) => { reads += 1; return readFile(p); };

  const first = await openStore(root, { readFile: countingRead });
  try {
    await first.ensureFresh();
  } finally {
    first.close();
  }

  const second = await openStore(root, { readFile: countingRead });
  try {
    const outcome = await second.ensureFresh();
    assert.equal(outcome.cache, 'hit', 'matching content verifies against the manifest hash');
    assert.equal(second.freshness().status, 'fresh');
    assert.ok(reads >= 1, 'the suspicious file forces at least one content read');
  } finally {
    second.close();
  }

  // The same recheck fails closed when the content really changed.
  await writeFile(join(root, 'src', 'a.ts'), 'export const a = 2;\n');
  const third = await openStore(root, { readFile: countingRead });
  try {
    assert.notEqual(third.freshness().status, 'fresh', 'a real content change must not pass the recheck');
    const outcome = await third.ensureFresh();
    assert.equal(outcome.cache, 'miss');
  } finally {
    third.close();
  }
});

test('briefMode is ignored and cannot bypass freshness validation', async (t) => {
  const root = await fixture(t);
  const first = await openStore(root);
  try {
    await first.ensureFresh();
  } finally {
    first.close();
  }
  await writeFile(join(root, 'src', 'a.ts'), 'export const a = 7;\n');

  const second = await openStore(root, { briefMode: true });
  try {
    assert.equal(second.freshness().status, 'stale', 'briefMode must not force a fresh verdict');
    const outcome = await second.ensureFresh();
    assert.equal(outcome.cache, 'miss');
    assert.equal(outcome.stale, true);
  } finally {
    second.close();
  }
});

test('package.json-only change on the warm path is stale, not a false content-fallback fresh', async (t) => {
  const root = await fixture(t);
  const first = await openStore(root);
  try {
    await first.ensureFresh();
  } finally {
    first.close();
  }
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'structure-warm', private: true }));

  const second = await openStore(root);
  try {
    assert.equal(second.freshness().status, 'stale', 'package.json is part of the source fingerprint');
    const outcome = await second.ensureFresh();
    assert.equal(outcome.cache, 'miss');
    assert.equal(outcome.stale, true);
  } finally {
    second.close();
  }
});

test('tsconfig.json-only change on the warm path is stale, not a false content-fallback fresh', async (t) => {
  const root = await fixture(t);
  const tsconfig = join(root, 'tsconfig.json');
  await writeFile(tsconfig, JSON.stringify({ compilerOptions: { baseUrl: '.' } }));
  const first = await openStore(root);
  try {
    await first.ensureFresh();
  } finally {
    first.close();
  }
  await writeFile(tsconfig, JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }));

  const second = await openStore(root);
  try {
    assert.equal(second.freshness().status, 'stale', 'tsconfig.json is part of the source fingerprint');
    const outcome = await second.ensureFresh();
    assert.equal(outcome.cache, 'miss');
    assert.equal(outcome.stale, true);
  } finally {
    second.close();
  }
});

test('content fallback requires the full source fingerprint and labels a full re-hash as cache miss', async (t) => {
  const root = await fixture(t);
  const scan = await resolveProjectScan({ startRoot: root, allowMissingPmRoot: true });
  let snapshot: GraphSnapshot;
  const first = await GraphStore.open(root, { scan });
  try {
    await first.ensureFresh();
    snapshot = first.snapshot();
  } finally {
    first.close();
  }

  const current = await collectSourceMetadata(root, scan.sourceRoots, scan.excludes);
  const altered = new Map(current);
  const entry = altered.get('src/a.ts');
  assert.ok(entry);
  altered.set('src/a.ts', { ...entry, mtimeMs: entry.mtimeMs + 1 });
  const check = await checkGraphFreshness(root, snapshot, {
    scan,
    sourceRoots: scan.sourceRoots,
    baseRoot: scan.gitRoot,
    manifest: altered,
    manifestBuiltAt: Date.now() + 1,
    scanKey: 'same-scan',
    storedScanKey: 'same-scan',
  });
  assert.equal(check.freshness.status, 'fresh');
  assert.equal(check.cache, 'miss', 'a full content re-hash cannot be reported as a cache hit');

  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'structure-warm', private: true }));
  const stale = await checkGraphFreshness(root, snapshot, {
    scan,
    sourceRoots: scan.sourceRoots,
    baseRoot: scan.gitRoot,
    manifest: altered,
    manifestBuiltAt: Date.now() + 1,
    scanKey: 'same-scan',
    storedScanKey: 'same-scan',
  });
  assert.equal(stale.freshness.status, 'stale', 'config-only drift must fail the full fingerprint check');
  assert.equal(stale.cache, 'miss');
});

test('content parity fails closed on degraded caveats, empty/degraded scans and content drift', async (t) => {
  const root = await fixture(t);
  const scan = await resolveProjectScan({ startRoot: root, allowMissingPmRoot: true });
  let snapshot: GraphSnapshot;
  const first = await GraphStore.open(root, { scan });
  try {
    await first.ensureFresh();
    snapshot = first.snapshot();
  } finally {
    first.close();
  }
  assert.equal(await snapshotMatchesContent(root, snapshot, { scan }), true);
  assert.equal(
    await snapshotMatchesContent(root, {
      ...snapshot,
      caveats: { ...snapshot.caveats, degradedReasons: ['parse-failed:src/a.ts:bad'] },
    }, { scan }),
    false,
    'degraded caveats must never be laundered into fresh',
  );
  assert.equal(
    await snapshotMatchesContent(root, snapshot, { sourceRoots: [root], excludes: () => true }),
    false,
    'a current-empty scan must fail closed',
  );
  assert.equal(
    await snapshotMatchesContent(root, snapshot, { sourceRoots: [join(root, 'src', 'a.ts')], excludes: () => false }),
    false,
    'a degraded current scan must fail closed',
  );
  await writeFile(join(root, 'src', 'a.ts'), 'export const a = 9;\n');
  assert.equal(await snapshotMatchesContent(root, snapshot, { scan }), false, 'content drift must fail closed');
});

test('collectSourceMetadata preserves exclusions, secret skipping, symlink skipping and serial parity', async (t) => {
  const root = await fixture(t);
  for (const [path, content] of Object.entries({
    'secrets/leak.ts': 'export const leak = 1;\n',
    '.env': 'SECRET=1\n',
    'logs/out.ts': 'export const log = 1;\n',
    'docs/readme.md': '# readme\n',
    'src/stray.pyc': 'bytecode',
  })) {
    const absolute = join(root, path);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
  await symlink('a.ts', join(root, 'src', 'link.ts')).catch(() => undefined);
  const scan = await resolveProjectScan({ startRoot: root, allowMissingPmRoot: true, exclude: ['docs/**'] });
  assert.equal(scan.excludes('secrets/leak.ts'), true);
  assert.equal(scan.excludes('.env'), true);
  assert.equal(scan.excludes('docs/readme.md'), true);
  assert.equal(scan.excludes('logs/out.ts'), true);

  const actual = await collectSourceMetadata(root, scan.sourceRoots, scan.excludes);
  const serial = await serialMetadata(root, scan.sourceRoots, scan.excludes);
  assert.deepEqual(sortedEntries(actual), sortedEntries(serial));
  assert.deepEqual([...actual.keys()].sort(), ['package.json', 'src/a.ts', 'src/b.ts', 'src/nested/c.ts']);
});

test('collectSourceMetadata is ordering-independent and keeps one global concurrency bound', async (t) => {
  const root = await fixture(t);
  for (let index = 0; index < 60; index += 1) {
    const absolute = join(root, 'deep', `d${index % 5}`, `f${String(index).padStart(2, '0')}.ts`);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, `export const v${index} = ${index};\n`);
  }
  const scan = await resolveProjectScan({ startRoot: root, allowMissingPmRoot: true });
  const sourceRoots = [join(root, 'src'), join(root, 'deep')];
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const deps = {
    readdir: async (directory: string, options: { withFileTypes: true }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const index = calls;
      calls += 1;
      try {
        await delay(1 + (index % 7));
        return await readdir(directory, options);
      } finally {
        active -= 1;
      }
    },
    lstat: async (path: string) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const index = calls;
      calls += 1;
      try {
        await delay(1 + (index % 7));
        return await lstat(path);
      } finally {
        active -= 1;
      }
    },
  };
  const deferred = await collectSourceMetadata(root, sourceRoots, scan.excludes, deps);
  const serial = await serialMetadata(root, sourceRoots, scan.excludes);
  assert.deepEqual(sortedEntries(deferred), sortedEntries(serial));
  assert.ok(maxActive > 1, 'tasks must overlap across the global queue');
  assert.ok(maxActive <= 16, 'directory and stat tasks share one bounded pool');
});

test('collectSourceMetadata omits vanished or unreadable entries and fails metadata matching closed', async (t) => {
  const root = await fixture(t);
  const scan = await resolveProjectScan({ startRoot: root, allowMissingPmRoot: true });
  const expected = await collectSourceMetadata(root, scan.sourceRoots, scan.excludes);
  const vanished = join(root, 'src', 'b.ts');
  const vanishedResult = await collectSourceMetadata(root, scan.sourceRoots, scan.excludes, {
    lstat: async (path: string) => {
      if (path === vanished) {
        throw Object.assign(new Error('vanished'), { code: 'ENOENT' });
      }
      return await lstat(path);
    },
  });
  assert.equal(vanishedResult.has('src/b.ts'), false, 'a vanished file is omitted, never fabricated');
  assert.equal(vanishedResult.has('src/a.ts'), true);
  assert.equal(metadataMatches(vanishedResult, expected), false, 'omission must fail metadata comparison');

  const first = await openStore(root);
  let snapshot: GraphSnapshot;
  try {
    await first.ensureFresh();
    snapshot = first.snapshot();
  } finally {
    first.close();
  }
  assert.equal(await snapshotMatchesContent(root, snapshot, { scan }), true, 'current full source content matches the complete snapshot');
  await rm(vanished);
  assert.equal(await snapshotMatchesContent(root, snapshot, { scan }), false, 'a removed source file cannot leave a false-fresh content parity result');

  const unreadableDirectory = join(root, 'src', 'nested');
  const unreadableResult = await collectSourceMetadata(root, scan.sourceRoots, scan.excludes, {
    readdir: async (directory: string, options: { withFileTypes: true }) => {
      if (directory === unreadableDirectory) {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      }
      return await readdir(directory, options);
    },
  });
  assert.equal(unreadableResult.has('src/nested/c.ts'), false, 'unreadable subtree is omitted');
  assert.equal(unreadableResult.has('src/a.ts'), true);
  assert.equal(metadataMatches(unreadableResult, expected), false, 'unreadable subtree must fail metadata comparison');
});
