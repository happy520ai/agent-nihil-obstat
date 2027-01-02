import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { onCleanup } from '../helpers/cleanup.ts';

const WORKER = fileURLToPath(new URL('../fixtures/lock-process-worker.ts', import.meta.url));

async function lockPath(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano-process-lock-'));
  onCleanup(t, () => rm(root, { recursive: true, force: true }));
  return join(root, 'shared.lock');
}

function startWorker(path: string, holdMs: number, mode: 'hold' | 'contend' = 'hold', timeoutMs = 10_000): ChildProcess {
  return spawn(process.execPath, [WORKER, path, String(holdMs), mode, String(timeoutMs)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

function acquired(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`worker did not acquire lock: ${stderr}`)), 15_000);
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-1_000); });
    child.stdout!.on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.includes('acquired\n')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => {
      if (!stdout.includes('acquired\n')) {
        clearTimeout(timer);
        reject(new Error(`worker exited ${code} before acquiring lock: ${stderr}`));
      }
    });
  });
}

function exited(child: ChildProcess, timeoutMs = 15_000): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`worker exit timed out after ${timeoutMs}ms`)), timeoutMs);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); resolve(code ?? 1); });
  });
}

async function outputLine(child: ChildProcess, expected: string, exit: Promise<number>, timeoutMs = 15_000): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`worker did not print ${expected}: ${stderr}`));
    }, timeoutMs);
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-1_000); });
    child.stdout!.on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.includes(`${expected}\n`)) { clearTimeout(timer); resolve(); }
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    void exit.then(code => {
      if (!stdout.includes(`${expected}\n`)) {
        clearTimeout(timer);
        reject(new Error(`worker exited ${code} before printing ${expected}: ${stderr}`));
      }
    });
  });
}

test('independent OS processes serialize access to one shared file lock', async t => {
  const path = await lockPath(t);
  const workers = Array.from({ length: 4 }, () => startWorker(path, 80));
  const results = await Promise.all(workers.map(async child => {
    await acquired(child);
    return exited(child);
  }));
  assert.deepEqual(results, [0, 0, 0, 0]);
  assert.equal(existsSync(path), false);
});

test('a second OS process cannot reclaim a live owner lease', async t => {
  const path = await lockPath(t);
  const holder = startWorker(path, 5_000);
  onCleanup(t, () => { if (holder.exitCode === null) holder.kill('SIGKILL'); });
  await acquired(holder);
  const contenders = Array.from({ length: 2 }, () => startWorker(path, 0, 'contend', 80));
  const results = await Promise.all(contenders.map(async child => {
    const exit = exited(child, 5_000);
    await outputLine(child, 'blocked', exit, 5_000);
    return exit;
  }));
  assert.deepEqual(await Promise.all(results), [0, 0]);
  assert.equal(existsSync(path), true, 'live owner lease remains intact while contenders time out');
  assert.equal(await exited(holder), 0);
  assert.equal(existsSync(path), false);
  assert.equal(readdirSync(join(path, '..')).filter(name => name.endsWith('.reclaimed')).length, 0);
});

test('a crashed OS lock owner is reclaimed and its lease is preserved for inspection', async t => {
  const path = await lockPath(t);
  const holder = startWorker(path, 30_000);
  onCleanup(t, () => { if (holder.exitCode === null) holder.kill('SIGKILL'); });
  await acquired(holder);
  holder.kill('SIGKILL');
  const crashCode = await exited(holder);
  assert.notEqual(crashCode, 0);
  assert.equal(existsSync(path), true, 'crash leaves the lease for the next contender to assess');

  const contender = startWorker(path, 0);
  assert.equal(await exited(contender), 0);
  assert.equal(existsSync(path), false);
  assert.equal(readdirSync(join(path, '..')).filter(name => name.endsWith('.reclaimed')).length, 1);
});
