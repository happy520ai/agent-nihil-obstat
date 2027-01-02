import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { watchTestFiles } from './test-watchdog.ts';

const root = fileURLToPath(new URL('../', import.meta.url));

async function run(argv: string[], label: string, fileLimitMs?: number): Promise<void> {
  const code = await new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, argv, { shell: false, stdio: 'inherit', cwd: root });
    const stopWatching = fileLimitMs !== undefined && child.pid !== undefined
      ? watchTestFiles(child.pid, fileLimitMs, (message) => console.error(message))
      : undefined;
    child.once('error', reject);
    child.once('exit', (exitCode, signal) => {
      stopWatching?.();
      resolve(exitCode ?? (signal ? 1 : 0));
    });
  });
  if (code !== 0) throw new Error(`${label} exited ${code}: ${argv.join(' ')}`);
}

/** Read `index/total`; a malformed or out-of-range shard must never run a partial suite silently. */
function readShard(value: string | undefined): { index: number; total: number } | undefined {
  if (value === undefined || value === '') return undefined;
  const match = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(value);
  const index = Number(match?.[1]);
  const total = Number(match?.[2]);
  if (match === null || index > total) throw new Error(`ANO_TEST_SHARD must be index/total with index <= total, got ${value}`);
  return { index, total };
}

// Core suite: cap cross-file concurrency so protocol/process timing tests do not
// starve one another on loaded Windows hosts. Every test still runs; callers can
// raise this explicitly with ANO_TEST_CONCURRENCY when the host has capacity.
const testConcurrency = process.env.ANO_TEST_CONCURRENCY ?? '4';
// A test file whose process never exits otherwise blocks the whole run without
// naming itself. The watchdog stops it after this limit; the runner then reports
// that file as failed.
const fileTimeoutMs = process.env.ANO_TEST_FILE_TIMEOUT_MS ?? '1200000';
if (!/^[1-9]\d*$/u.test(fileTimeoutMs)) throw new Error(`ANO_TEST_FILE_TIMEOUT_MS must be a positive integer, got ${fileTimeoutMs}`);
// CI splits slow hosts into shards and measures coverage in its own job.
const shard = readShard(process.env.ANO_TEST_SHARD);
const coverage = process.env.ANO_TEST_COVERAGE !== '0';
await run([
  '--test',
  `--test-concurrency=${testConcurrency}`,
  ...(shard !== undefined ? [`--test-shard=${shard.index}/${shard.total}`] : []),
  ...(coverage ? ['--experimental-test-coverage'] : []),
  'test/**/*.test.ts',
], shard !== undefined ? `core tests (shard ${shard.index}/${shard.total})` : 'core tests', Number(fileTimeoutMs));

// The remaining checks are not sharded: exactly one shard runs them.
if (shard === undefined || shard.index === 1) {
  // Spike mechanism tests need the isolated scripts/node_modules toolchain.
  // CI installs only root dependencies, so they are skipped explicitly (not silently
  // passed) when that toolchain is absent; the skip is printed and therefore visible.
  const spikeDir = join(root, 'scripts', 'spikes');
  const spikeToolchain = join(root, 'scripts', 'node_modules', 'web-tree-sitter');
  const spikeTests = (await readdir(spikeDir)).filter((file) => file.endsWith('.test.mjs')).map((file) => `scripts/spikes/${file}`);
  if (spikeTests.length > 0) {
    if (existsSync(spikeToolchain)) {
      await run(['--test', ...spikeTests], 'spike tests');
    } else {
      console.log(`SKIP spike tests: scripts/node_modules is not installed (${spikeTests.length} files). Run "npm --prefix scripts ci" to enable.`);
    }
  }

  await run(['scripts/check-docs.ts'], 'docs check');
}
