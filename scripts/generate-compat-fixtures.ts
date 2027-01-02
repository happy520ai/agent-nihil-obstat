import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Reproducible generator for `test/fixtures/ledger-compat/{v0.1.0-alpha.0,v0.1.0}`
 * and real `v0.1.0` forward-compatibility reproduction (ADR-018 S2 Item 3).
 *
 * CI regression tests run 100% offline against the committed fixtures under
 * `test/fixtures/ledger-compat/`. Run this script manually only when verifying
 * or regenerating fixtures against the published GitHub Release tarballs.
 */

export const RELEASE_TARBALLS = [
  {
    version: 'v0.1.0-alpha.0',
    tarball: 'agent-nihil-obstat-0.1.0-alpha.0.tgz',
    url: 'https://github.com/happy520ai/agent-nihil-obstat/releases/download/v0.1.0-alpha.0/agent-nihil-obstat-0.1.0-alpha.0.tgz',
    expectedSha256: '77c298e01b186c2a937a71cc7694daa55fec42da322dc68500de5472d5c9b076',
    baseTimeMs: 1767225600000, // 2026-01-01T00:00:00.000Z
  },
  {
    version: 'v0.1.0',
    tarball: 'agent-nihil-obstat-0.1.0.tgz',
    url: 'https://github.com/happy520ai/agent-nihil-obstat/releases/download/v0.1.0/agent-nihil-obstat-0.1.0.tgz',
    expectedSha256: 'b5fa6ae7df267465c301b8161f70ada08dd4ff510146585e98a3af7b3fee09ed',
    baseTimeMs: 1767312000000, // 2026-01-02T00:00:00.000Z
  },
] as const;

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function downloadTarball(url: string, destination: string): void {
  execFileSync('curl', ['-fsSL', '-o', destination, url], { stdio: 'inherit' });
}

interface ReleaseApi {
  Ledger: {
    open(root: string, options: { sessionId: string; clock: () => number }): Promise<{
      createTask(id: string, files: string[], title?: string, idemKey?: string): Promise<unknown>;
      updateTask(id: string, patch: { status?: string; title?: string; files?: string[] }, idemKey?: string): Promise<unknown>;
      append(event: Record<string, unknown>, idemKey?: string): Promise<unknown>;
      segmentPath: string;
      close(): void;
    }>;
  };
}

interface ReleaseReplay {
  replayLedger(dir: string): { entries: Array<{ event: { id: string; kind: string } }>; segments: Array<{ events: unknown[] }> };
}

interface ReleaseEvent {
  hashEvent(event: unknown): string;
  lastHash(events: unknown[]): string;
}

async function generateFixture(
  repoRoot: string,
  workDir: string,
  release: (typeof RELEASE_TARBALLS)[number],
  tarballPath: string,
): Promise<void> {
  const actualSha = sha256File(tarballPath);
  if (actualSha !== release.expectedSha256) {
    throw new Error(`Tarball SHA-256 mismatch for ${release.version}: expected ${release.expectedSha256}, got ${actualSha}`);
  }
  const installDir = join(workDir, `inst-${release.version}`);
  mkdirSync(installDir, { recursive: true });
  writeFileSync(join(installDir, 'package.json'), '{"name":"compat-fixture-gen","private":true}\n');
  if (process.platform === 'win32') {
    execFileSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', 'npm', 'install', '--no-audit', '--no-fund', '--ignore-scripts', tarballPath], {
      cwd: installDir,
      stdio: 'inherit',
    });
  } else {
    execFileSync('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', tarballPath], {
      cwd: installDir,
      stdio: 'inherit',
    });
  }

  const pkgDist = join(installDir, 'node_modules', 'agent-nihil-obstat', 'dist');
  const api = (await import(pathToFileURL(join(pkgDist, 'index.js')).href)) as ReleaseApi;
  const replayMod = (await import(pathToFileURL(join(pkgDist, 'ledger', 'replay.js')).href)) as ReleaseReplay;
  const eventMod = (await import(pathToFileURL(join(pkgDist, 'ledger', 'event.js')).href)) as ReleaseEvent;

  const sampleRoot = join(workDir, `sample-${release.version}`);
  mkdirSync(sampleRoot, { recursive: true });
  let clock = release.baseTimeMs;
  const tick = (): number => { clock += 1000; return clock; };

  const s1 = await api.Ledger.open(sampleRoot, { sessionId: `fixture-${release.version}-s1`, clock: tick });
  await s1.createTask(`T-${release.version}-1`, ['src/a.ts'], `Task from ${release.version}`);
  await s1.updateTask(`T-${release.version}-1`, { status: 'in_progress' });
  await s1.append({
    kind: 'note.recorded',
    payload: {
      note_id: createHash('sha256').update(`fixture-note-${release.version}`).digest('hex'),
      kind: 'decision',
      text: `Decision recorded by ${release.version}`,
      created_at: new Date(release.baseTimeMs).toISOString(),
      anchor: { file: 'src/a.ts' },
    },
  });
  s1.close();

  const s2 = await api.Ledger.open(sampleRoot, { sessionId: `fixture-${release.version}-s2`, clock: tick });
  await s2.createTask(`T-${release.version}-2`, ['src/b.ts'], `Second session task from ${release.version}`);
  s2.close();

  const sampleLedgerDir = join(sampleRoot, '.ano', 'ledger');
  const targetDir = join(repoRoot, 'test', 'fixtures', 'ledger-compat', release.version);
  const ledgerTarget = join(targetDir, 'ledger');
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(ledgerTarget, { recursive: true });

  const files = readdirSync(sampleLedgerDir).filter((name) => name.endsWith('.jsonl')).sort();
  const segments = files.map((name) => {
    const src = join(sampleLedgerDir, name);
    const bytes = readFileSync(src);
    copyFileSync(src, join(ledgerTarget, name));
    return { name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  });

  const replay = replayMod.replayLedger(sampleLedgerDir);
  const manifest = {
    releaseTag: release.version,
    tarball: release.tarball,
    tarballSha256: release.expectedSha256,
    eventCount: replay.entries.length,
    eventHashes: replay.entries.map((entry) => ({
      id: entry.event.id,
      kind: entry.event.kind,
      hash: eventMod.hashEvent(entry.event),
    })),
    segments,
  };
  writeFileSync(join(targetDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  process.stdout.write(`Generated fixture ${release.version}: ${segments.length} segments, ${manifest.eventCount} events\n`);
}

function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const download = args.includes('--download');
  const alphaPath = flag(args, '--tarball-alpha');
  const v010Path = flag(args, '--tarball-v010');
  if (!download && (!alphaPath || !v010Path)) {
    process.stderr.write(
      'Usage: node scripts/generate-compat-fixtures.ts (--download | --tarball-alpha <tgz> --tarball-v010 <tgz>)\n',
    );
    process.exitCode = 2;
  } else {
    const repoRoot = resolve(dirnameFromUrl(import.meta.url), '..');
    const workDir = mkdtempSync(join(tmpdir(), 'ano-compat-gen-'));
    try {
      for (const release of RELEASE_TARBALLS) {
        const localTarball = release.version === 'v0.1.0-alpha.0' ? alphaPath : v010Path;
        const tarballPath = localTarball ? resolve(localTarball) : join(workDir, release.tarball);
        if (!localTarball) downloadTarball(release.url, tarballPath);
        await generateFixture(repoRoot, workDir, release, tarballPath);
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
}

function dirnameFromUrl(url: string): string {
  return resolve(fileURLToPath(url), '..');
}
