import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileContextPacket, compileMicroProtocolCards, expandMicroProtocolItems } from '../../src/context/context-compiler.ts';
import { toMicroProtocolBrief } from '../../src/memory/brief-compact.ts';
import { brief, note, recall } from '../../src/surface/service.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function initGitRepo(root: string): void {
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'micro-fixture', version: '0.0.1' }));
  writeFileSync(join(root, 'src', 'index.ts'), 'export const micro = 1;\n');
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'micro@example.invalid'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Micro'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

describe('S3-03 micro-protocol brief index cards & lazy recall fetch', () => {
  it('shrinks payload size while allowing lossless lazy full-body fetch via recall(record_ids)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-s3-micro-'));
    tempDirs.push(root);
    initGitRepo(root);

    const longBody = 'Detailed architectural pitfall explanation. '.repeat(25);
    const n1 = await note(root, {
      kind: 'pitfall',
      text: longBody,
      anchor: { file: 'src/index.ts' },
      idem_key: 'micro-note-1',
    });
    const noteId = (n1.note as { id: string }).id;

    const fullBrief = await brief(root);
    const microBrief = await brief(root, { micro_protocol: true, context_budget: 2500 });

    assert.equal(microBrief.protocol, 'ano.micro.v1');
    assert.equal('memory_context' in microBrief, false);
    assert.equal(existsSync(join(root, '.ano', 'memory', 'probes')), false, 'micro mode must not freeze a memory context');
    const cards = microBrief.cards as Array<{ id: string; gist: string; anchor: string | null }>;
    assert.equal(cards.length, 1);
    assert.equal(cards[0]!.id, noteId);
    assert.equal(cards[0]!.anchor, 'src/index.ts');
    assert.ok(cards[0]!.gist.length < longBody.length);
    assert.ok(JSON.stringify(microBrief).length < JSON.stringify(fullBrief).length);

    const fetched = await recall(root, { record_ids: [noteId, 'missing-id'] });
    assert.equal(fetched.mode, 'record_fetch');
    assert.equal(fetched.returned, 1);
    assert.deepEqual(fetched.missing_ids, ['missing-id']);
    assert.equal((fetched.records as Array<{ text: string }>)[0]!.text, longBody.trim());
  });

  it('truncates cards cleanly when budgetChars is tight and preserves unmet_checks', () => {
    const full = {
      tasks: [{ id: 'T-1', status: 'in_progress', title: 'Active task' }],
      memory: {
        focus: 'T-1',
        knowledge: {
          relevant: [
            { id: 'n1', version: 2, eligibility: 'governed', confidence: 0.91, text: 'First relevant note ' + 'X'.repeat(60), anchor: { file: 'src/a.ts' } },
            { id: 'n2', version: 1, eligibility: 'legacy_unreviewed', confidence: null, text: 'Second note ' + 'Y'.repeat(120), anchor: { file: 'src/b.ts' } },
          ],
          stale: [],
        },
      },
      last_sessions: { unmet_checks: ['verify:T-1'] },
    };
    const compact = toMicroProtocolBrief(full, { budgetChars: 380, maxGistChars: 40 });
    assert.equal(compact.truncated, true);
    assert.equal(compact.cards.length, 1);
    assert.deepEqual(compact.unmet_checks, ['verify:T-1']);
  });

  it('compiles micro-protocol cards from context-compiler packets and expands selected ids', () => {
    const packet = compileContextPacket({
      projectId: 'p1',
      taskId: 'T-1',
      now: '2026-12-13T00:00:00.000Z',
      sources: [
        { id: 'src-1', projectId: 'p1', kind: 'decision', file: 'src/a.ts', text: 'Long decision body '.repeat(10) },
      ],
    });
    const cards = compileMicroProtocolCards(packet, 32);
    assert.equal(cards.length, 1);
    assert.equal(cards[0]!.id, 'src-1');
    assert.equal(cards[0]!.elig, 'governed');
    assert.equal(expandMicroProtocolItems(packet, ['src-1']).length, 1);
  });
});
