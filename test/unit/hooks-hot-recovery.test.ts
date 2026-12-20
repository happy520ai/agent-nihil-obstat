import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onPreCompact, recoverSessionHotPack } from '../../src/hooks/session.ts';
import { buildSessionSummary, stageHookProposalCandidates } from '../../src/hooks/summary.ts';
import { Ledger } from '../../src/ledger/ledger.ts';
import { replayLedger } from '../../src/ledger/replay.ts';
import { buildHotRecoveryPack, type SessionContinuity } from '../../src/memory/session-continuity.ts';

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
  it('uses fallback branches and bounds hot-recovery metadata', () => {
    const continuity = { latest: null, recent: [], unmet_checks: [] } satisfies SessionContinuity;
    const empty = buildHotRecoveryPack(continuity, [], [], '2026-12-19T00:00:00.000Z');
    assert.equal(empty.host_session_id, 'none');
    assert.equal(empty.next_action, 'Ready for next task');
    assert.deepEqual(empty.focus_tasks, []);
    assert.deepEqual(empty.pitfall_anchors, []);
    assert.deepEqual(empty.changed_files, []);

    const noAnchor = buildHotRecoveryPack(continuity, [{ id: 'T-DONE', status: 'done' }], [
      { id: 'N-1', kind: 'memory', text: 'no anchor' },
    ], '2026-12-19T00:00:00.000Z');
    assert.deepEqual(noAnchor.pitfall_anchors, []);
    assert.equal(noAnchor.next_action, 'Ready for next task');

    const longAnchorText = 'important '.repeat(12);
    const populated = buildHotRecoveryPack({
      latest: {
        ...buildSessionSummary({ host_session_id: 'S-HOT', client: 'zcode', started_at: null, head_commit: null }, { unmet_checks: [] }, { head_commit: null, files_changed: Array.from({ length: 40 }, (_, index) => `src/${index}.ts`), ended_at: '2026-12-19T00:00:00.000Z' }),
      },
      recent: [],
      unmet_checks: [{ host_session_id: 'S-HOT', check: 'C1:src/file.ts' }],
    }, [
      { id: 'T-DONE', status: 'done' },
      { id: 'T-ACTIVE', status: 'in_progress', title: 'active' },
    ], [
      { id: 'N-NO-ANCHOR', kind: 'session_summary', text: longAnchorText },
      { id: 'N-LONG', kind: 'pitfall', text: longAnchorText, anchor: { file: 'src/a.ts' } },
    ], '2026-12-19T00:00:00.000Z');
    assert.equal(populated.host_session_id, 'S-HOT');
    assert.equal(populated.changed_files.length, 32);
    assert.equal(populated.focus_tasks.length, 1);
    assert.equal(populated.pitfall_anchors.length, 1);
    assert.equal(populated.pitfall_anchors[0]!.gist.length, 80);
    assert.equal(populated.pitfall_anchors[0]!.gist.endsWith('…'), true);
    assert.equal(populated.next_action, 'Resolve unmet checks: C1:src/file.ts');

    const focusAction = buildHotRecoveryPack({ ...continuity, latest: null }, [{ id: 'T-ACTIVE', status: 'in_progress' }], [], '2026-12-19T00:00:00.000Z');
    assert.equal(focusAction.next_action, 'Resume in-progress task T-ACTIVE');
  });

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
