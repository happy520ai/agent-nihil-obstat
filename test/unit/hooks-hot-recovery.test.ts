import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onPreCompact, recoverSessionHotPack } from '../../src/hooks/session.ts';
import { stageHookProposalCandidates } from '../../src/hooks/summary.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
import { replayLedger } from '../../src/ledger/replay.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function initGitRepo(root: string): void {
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'hook-hot-fixture', version: '0.0.1' }));
  writeFileSync(join(root, 'src', 'app.ts'), 'export const app = 1;\n');
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'hook@example.invalid'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Hook'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

describe('S3-04 hooks hot-recovery pack & PROPOSAL candidate extraction', () => {
  it('generates hot-recovery pack and stages untrusted PROPOSALs without writing CURRENT_FACTs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-s3-hooks-'));
    tempDirs.push(root);
    initGitRepo(root);

    const ledger = await Ledger.open(root, { sessionId: 'hook-init' });
    try {
      await ledger.createTask('T-HOT-1', ['src/app.ts'], 'Active hot recovery task');
      await ledger.updateTask('T-HOT-1', { status: 'in_progress' });
      await ledger.append({
        kind: 'note.recorded',
        payload: {
          note_id: createHash('sha256').update('pitfall-1').digest('hex'),
          kind: 'pitfall',
          text: 'Always verify anchor digest before promoting proposals',
          created_at: '2026-12-13T00:00:00.000Z',
          anchor: { file: 'src/app.ts' },
        },
      }, 'pitfall-hot-1');
    } finally {
      ledger.close();
    }

    // Dirty worktree change for pre-compact summary extraction
    writeFileSync(join(root, 'src', 'app.ts'), 'export const app = 2;\n');

    const compact = await onPreCompact(
      {
        event: 'stop',
        client: 'zcode',
        hostSessionId: 'sess-hot-1',
        cwd: root,
      },
      { now: () => 1_734_050_000_000 },
    );

    assert.equal(compact.decision.kind, 'ok');
    assert.equal(compact.hotRecovery.version, 'ano.hot-recovery.v1');
    assert.equal(compact.hotRecovery.untrusted, true);
    assert.equal(compact.hotRecovery.focus_tasks[0]!.id, 'T-HOT-1');
    assert.equal(compact.hotRecovery.pitfall_anchors[0]!.file, 'src/app.ts');
    assert.ok(compact.extraction.staged.length >= 1);
    assert.ok(compact.extraction.staged.every((p) => p.untrusted === true && p.zone === 'proposal'));

    // Hard redline: hook:auto must never write memory.revised into the authoritative ledger
    const events = replayLedger(join(root, '.ano', 'ledger')).entries.map((e) => e.event);
    assert.equal(events.some((e) => e.kind === 'memory.revised'), false);

    // Next session recovers focus & staged proposals in one call
    const recovered = await recoverSessionHotPack(root, { nowMs: 1_734_050_005_000 });
    assert.equal(recovered.hotRecovery.host_session_id, 'sess-hot-1');
    assert.equal(recovered.hotRecovery.focus_tasks[0]!.id, 'T-HOT-1');
    assert.ok(recovered.stagedProposals.length >= 1);
  });

  it('quarantines unsafe file paths during hook proposal extraction', () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-s3-hooks-q-'));
    tempDirs.push(root);
    const out = stageHookProposalCandidates(root, {
      host_session_id: 's-q',
      client: 'zcode',
      source: 'hook:auto',
      started_at: null,
      ended_at: '2026-12-13T00:00:00.000Z',
      head_before: null,
      head_after: null,
      files_changed: ['../../escape.ts'],
      files_changed_count: 1,
      tasks: [],
      tasks_count: 0,
      verifies: [],
      notes_recorded: { decision: 0, pitfall: 0, memory: 0 },
      pre_tool: { allow: 0, ask: 0, deny: 0, degraded: 0 },
      unmet_checks: [],
      interrupted: false,
      untrusted: true,
    });
    assert.equal(out.staged.length, 0);
    assert.equal(out.quarantined.length, 1);
    assert.equal(out.quarantined[0]!.reasonCode, 'path_traversal');
  });
});
