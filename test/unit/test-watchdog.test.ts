import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseTestProcesses, watchTestFiles } from '../../scripts/test-watchdog.ts';
import { onCleanup } from '../helpers/cleanup.ts';

test('the watchdog recognises test files and ignores every other child', () => {
  assert.deepEqual(parseTestProcesses([
    '101 /usr/bin/node --test-reporter=v8 test/unit/a.test.ts',
    '102 "C:\\Program Files\\nodejs\\node.exe" "C:\\with space\\b.test.mjs"',
    '103 /usr/bin/node scripts/worker.ts',
    'not a process row',
    '',
  ].join('\n')).map((entry) => entry.pid), [101, 102]);
});

test('a file that passes but never exits is stopped, named and failed while others still run', { timeout: 120_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ano-watchdog-'));
  onCleanup(t, () => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'leaky.test.mjs'), "import test from 'node:test';\ntest('passes but leaks a handle', () => { setInterval(() => {}, 1000); });\n");
  await writeFile(join(root, 'healthy.test.mjs'), "import test from 'node:test';\ntest('healthy file still runs', () => {});\n");

  // A nested runner must not inherit this run's reporter protocol.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_V8_COVERAGE;
  const runner = spawn(process.execPath, ['--test', '--test-reporter=tap', 'leaky.test.mjs', 'healthy.test.mjs'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  onCleanup(t, () => { runner.kill('SIGKILL'); });
  const messages: string[] = [];
  const stop = watchTestFiles(runner.pid!, 4000, (message) => messages.push(message));
  let output = '';
  runner.stdout.on('data', (chunk) => { output += String(chunk); });
  const code = await new Promise<number | null>((resolve) => runner.once('exit', resolve));
  stop();

  assert.notEqual(code, 0, 'a leaked process must fail the run');
  assert.ok(messages.some((message) => message.includes('leaky.test.mjs')), messages.join('\n'));
  assert.ok(messages.every((message) => !message.includes('healthy.test.mjs')), messages.join('\n'));
  assert.match(output, /^ok \d+ - healthy file still runs/mu);
  assert.match(output, /^not ok \d+ - .*leaky\.test\.mjs/mu);
});
