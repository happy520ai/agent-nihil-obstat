import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Ledger } from '../../src/ledger/ledger.ts';
import { createMcpServer } from '../../src/surface/mcp.ts';
import { noteSurface } from '../../src/surface/memory.ts';
import { onCleanup } from './cleanup.ts';

/** Sizes that push every tool far past the 32 KB default on purpose. */
export const LARGE = {
  modules: 300, functionsPerModule: 6, packages: 1_200, ledgerTasks: 260, pmTasks: 600, notes: 48, noteChars: 3_000, hugeNoteChars: 100_000,
} as const;

const moduleId = (index: number): string => String(index).padStart(3, '0');

function git(root: string, args: readonly string[]): void {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

async function write(root: string, path: string, content: string): Promise<void> {
  const absolute = join(root, ...path.split('/'));
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content);
}

/** Every call goes through an undeclared name, so each one is a recorded semantic gap. */
function moduleSource(index: number): string {
  const lines = ["import { sharedRecord } from '../shared.ts';"];
  for (let item = 0; item < LARGE.functionsPerModule; item += 1) {
    lines.push(`export function buildRecord${moduleId(index)}x${item}(input: unknown) { return sharedRecord(undeclared${item}.lookup(input)); }`);
  }
  return `${lines.join('\n')}\n`;
}

/** A project whose graph, ledger, notes, PM store and lockfile are all large. */
export async function largeProject(t: TestContext): Promise<{ root: string; noteIds: string[] }> {
  const root = await mkdtemp(join(tmpdir(), 'ano-large-project-'));
  onCleanup(t, () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const packages: Record<string, unknown> = { '': { name: 'large-fixture', version: '1.0.0' } };
  for (let index = 0; index < LARGE.packages; index += 1) packages[`node_modules/dependency-${index}`] = { version: '1.0.0' };
  packages['node_modules/zzz-strong-copyleft'] = { version: '1.0.0', license: 'AGPL-3.0-only' };
  await write(root, '.gitignore', '.ano/\n.pm/\nnode_modules/\n');
  await write(root, 'package.json', JSON.stringify({ name: 'large-fixture', version: '1.0.0', private: true, type: 'module' }));
  await write(root, 'package-lock.json', JSON.stringify({ name: 'large-fixture', version: '1.0.0', lockfileVersion: 3, packages }));
  await write(root, 'src/shared.ts', 'export function sharedRecord(input: unknown) { return input; }\n');
  await write(root, 'test/shared.test.ts', "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sharedRecord } from '../src/shared.ts';\ntest('shared', () => assert.equal(sharedRecord(1), 1));\n");
  await Promise.all(Array.from({ length: LARGE.modules }, (_, index) => write(root, `src/modules/module-${moduleId(index)}.ts`, moduleSource(index))));
  await write(root, '.pm/project.json', JSON.stringify({ name: 'large-fixture' }));
  await write(root, '.pm/sessions.json', JSON.stringify({ seq: 0, sessions: [] }));
  await write(root, '.pm/tasks.json', JSON.stringify({
    seq: LARGE.pmTasks,
    tasks: Array.from({ length: LARGE.pmTasks }, (_, index) => ({
      id: `T-${String(index + 1).padStart(3, '0')}`,
      title: `imported task ${index + 1} ${'detail '.repeat(20)}`,
      status: 'todo',
      files: [`src/modules/module-${moduleId(index % LARGE.modules)}.ts`],
    })),
  }));
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 'ano@localhost'], ['config', 'user.name', 'ano'], ['add', '.'], ['commit', '-qm', 'base']]) git(root, args);
  await write(root, 'src/shared.ts', 'export function sharedRecord(input: unknown) { return input ?? 0; }\n');

  const noteIds: string[] = [];
  const ledger = await Ledger.open(root, { sessionId: 'SEED', actor: 'A' });
  try {
    await ledger.createTask('T-VERIFY', ['src/shared.ts'], 'verify the shared record');
    await ledger.updateTask('T-VERIFY', { status: 'in_progress' });
    for (let index = 0; index < LARGE.ledgerTasks; index += 1) {
      await ledger.createTask(`T-LARGE-${index}`, [`src/modules/module-${moduleId(index % LARGE.modules)}.ts`], `native task ${index} ${'detail '.repeat(20)}`);
    }
    for (let index = 0; index < LARGE.notes; index += 1) {
      const recorded = await noteSurface(ledger, {
        kind: 'pitfall', text: `pitfall ${index}: ${'y'.repeat(LARGE.noteChars)}`, anchor: { file: 'src/shared.ts' }, idem_key: `note-${index}`,
      });
      noteIds.push(recorded.note.id);
    }
  } finally { ledger.close(); }
  return { root, noteIds };
}

/** An in-process MCP client; cleanup closes it before the fixture directory goes. */
export async function connectClient(t: TestContext, root: string): Promise<Client> {
  const server = createMcpServer(root);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'ano-response-size', version: '1.0.0' });
  await client.connect(clientTransport);
  onCleanup(t, async () => { await client.close(); await server.close(); });
  return client;
}
