import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const clusterDir = dirname(fileURLToPath(import.meta.url));
const javaBin = process.env.ANO_TLC_JAVA ?? 'java';
const tlaJar = process.env.ANO_TLC_JAR;
const workers = process.env.ANO_TLC_WORKERS ?? '2';
const heap = process.env.ANO_TLC_HEAP ?? '1536m';

if (!tlaJar) {
  console.error('Missing ANO_TLC_JAR environment variable pointing to tla2tools.jar.');
  process.exit(2);
}

export const BFS_SUITES = [
  { name: 'dual_candidate', cfg: 'MC_bfs_dual_candidate.cfg' },
  { name: 'figure8', cfg: 'MC_bfs_figure8.cfg' },
  { name: 'joint_dual_race', cfg: 'MC_bfs_joint_dual_race.cfg' },
  { name: 'election_persist', cfg: 'MC_bfs_election_persist.cfg' },
  { name: 'snapshot_read', cfg: 'MC_bfs_snapshot_read.cfg' },
  { name: 'joint_consensus', cfg: 'MC_bfs_joint_consensus.cfg' },
  { name: 'joint_snapshot', cfg: 'MC_bfs_joint_snapshot.cfg' },
  { name: 'joint_election', cfg: 'MC_bfs_joint_election.cfg' },
  { name: 'five_nodes', cfg: 'MC_bfs_five_nodes.cfg' },
];

export const MUTATIONS = [
  {
    id: 'M1_count_denied_vote',
    description: 'R1/CE-6: count RequestVoteResponse(mvoteGranted=FALSE) in votesGranted',
    cfg: 'MC_bfs_dual_candidate.cfg',
    oldStr:
      '    /\\ votesGranted\'   = IF m.mvoteGranted\n' +
      '                         THEN [votesGranted EXCEPT ![i] = votesGranted[i] \\cup {j}]\n' +
      '                         ELSE votesGranted',
    newStr:
      '    /\\ votesGranted\'   = [votesGranted EXCEPT ![i] = votesGranted[i] \\cup {j}]',
    expectedInvariants: ['ElectionSafety', 'LeaderCompleteness', 'StateMachineSafety', 'Safety'],
  },
  {
    id: 'M2_commit_old_term',
    description: 'Raft §5.4.2: commit log entry from a prior term by quorum count alone (Figure 8)',
    cfg: 'MC_bfs_figure8.cfg',
    oldStr:
      '           agreeIdxs == {idx \\in (commitIndex[i] + 1)..LastIndex(i) :\n' +
      '                            /\\ TermAt(i, idx) = currentTerm[i]\n' +
      '                            /\\ IsQuorum(Agree(idx), cfg)}',
    newStr:
      '           agreeIdxs == {idx \\in (commitIndex[i] + 1)..LastIndex(i) :\n' +
      '                            /\\ IsQuorum(Agree(idx), cfg)}',
    expectedInvariants: ['LeaderCompleteness', 'StateMachineSafety', 'Safety'],
  },
  {
    id: 'M3_vote_before_persist',
    description: 'B1/CE-1: send RequestVoteResponse before PersistHardState completes',
    cfg: 'MC_bfs_dual_candidate.cfg',
    oldStr:
      '          \\/ /\\ DurableSynced(i)\n' +
      '             /\\ (~canGrant \\/ votedFor[i] = j)\n' +
      '             /\\ Send([mtype        |-> RequestVoteResponse,',
    newStr:
      '          \\/ /\\ (~canGrant \\/ votedFor[i] = j)\n' +
      '             /\\ Send([mtype        |-> RequestVoteResponse,',
    expectedInvariants: ['VotePersistenceSafety', 'ElectionSafety', 'Safety'],
  },
  {
    id: 'M4_direct_reconfig_no_joint',
    description: '§3.6: switch directly from C_old to C_new without Joint Consensus C_old,new',
    cfg: 'MC_bfs_joint_dual_race.cfg',
    oldStr:
      '          /\\ LET jointCfg == [voters |-> TargetVoters, oldVoters |-> cfg.voters]',
    newStr:
      '          /\\ LET jointCfg == [voters |-> TargetVoters, oldVoters |-> {}]',
    expectedInvariants: ['ElectionSafety', 'LeaderCompleteness', 'StateMachineSafety', 'Safety'],
  },
  {
    id: 'M5_apply_before_wal_seal',
    description: 'Round-3 B1/CE-12: advance persistent lastApplied before local WAL seal completes',
    cfg: 'MC_bfs_snapshot_read.cfg',
    oldStr:
      'ApplyCommitted(i) ==\n' +
      '    /\\ lastApplied[i] < commitIndex[i]\n' +
      '    /\\ DurableSynced(i)\n' +
      '    /\\ commitIndex[i] <= DurableLastIndex(i)',
    newStr:
      'ApplyCommitted(i) ==\n' +
      '    /\\ lastApplied[i] < commitIndex[i]',
    expectedInvariants: ['PersistentApplySafety', 'Safety'],
  },
];

function parseStats(output) {
  const statesMatch = /(\d+) states generated, (\d+) distinct states found, (\d+) states left on queue/.exec(output);
  const depthMatch = /The depth of the complete state graph search is (\d+)/.exec(output);
  const timeMatch = /Finished in ([^\r\n]+) at/.exec(output);
  const violatedMatch = /Invariant ([A-Za-z0-9_]+) is violated/.exec(output);
  return {
    generated: statesMatch ? Number(statesMatch[1]) : null,
    distinct: statesMatch ? Number(statesMatch[2]) : null,
    left: statesMatch ? Number(statesMatch[3]) : null,
    depth: depthMatch ? Number(depthMatch[1]) : null,
    elapsed: timeMatch ? timeMatch[1].trim() : null,
    violated: violatedMatch ? violatedMatch[1] : null,
  };
}

function runCommand(args, cwd) {
  const res = spawnSync(javaBin, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  return { status: res.status ?? 1, output: `${res.stdout ?? ''}\n${res.stderr ?? ''}` };
}

function runSany() {
  console.log('=== SANY syntax & semantic check ===');
  const res = runCommand(['-Xmx1024m', '-cp', resolve(tlaJar), 'tla2sany.SANY', 'AnoRaft.tla', 'MC_AnoRaft.tla'], clusterDir);
  if (res.status !== 0) {
    console.error(res.output);
    process.exit(res.status);
  }
  console.log('SANY passed (AnoRaft.tla, MC_AnoRaft.tla).');
}

function runBfs(filterNames) {
  const workRoot = mkdtempSync(join(tmpdir(), 'ano-tlc-bfs-'));
  try {
    const selected = filterNames.length > 0
      ? BFS_SUITES.filter((s) => filterNames.includes(s.name))
      : BFS_SUITES;
    if (selected.length === 0) throw new Error(`No BFS suites matched: ${filterNames.join(', ')}`);
    for (const suite of selected) {
      const meta = join(workRoot, suite.name);
      console.log(`=== BFS: ${suite.name} (${suite.cfg}) ===`);
      const res = runCommand(
        [
          `-Xmx${heap}`,
          '-XX:+UseParallelGC',
          '-cp', resolve(tlaJar),
          'tlc2.TLC',
          '-workers', workers,
          '-deadlock',
          '-cleanup',
          '-metadir', meta,
          '-config', suite.cfg,
          'MC_AnoRaft.tla',
        ],
        clusterDir,
      );
      const stats = parseStats(res.output);
      if (res.status !== 0 || stats.left !== 0 || stats.violated !== null) {
        console.error(res.output.slice(-4000));
        console.error(`BFS FAILED for ${suite.name} (exit=${res.status}, violated=${stats.violated})`);
        process.exit(1);
      }
      console.log(
        `PASS ${suite.name}: generated=${stats.generated}, distinct=${stats.distinct}, depth=${stats.depth}, elapsed=${stats.elapsed}`,
      );
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
}

function runMutations(filterIds) {
  const baseTla = readFileSync(join(clusterDir, 'AnoRaft.tla'), 'utf8').replaceAll('\r\n', '\n');
  const selected = filterIds.length > 0
    ? MUTATIONS.filter((m) => filterIds.includes(m.id))
    : MUTATIONS;
  if (selected.length === 0) throw new Error(`No mutations matched: ${filterIds.join(', ')}`);
  for (const mut of selected) {
    const dir = mkdtempSync(join(tmpdir(), `ano-tlc-mut-${mut.id}-`));
    try {
      if (!baseTla.includes(mut.oldStr)) {
        throw new Error(`Mutation ${mut.id} oldStr did not match AnoRaft.tla`);
      }
      const mutated = baseTla.replace(mut.oldStr, mut.newStr);
      if (mutated === baseTla) throw new Error(`Mutation ${mut.id} produced identical TLA+`);
      writeFileSync(join(dir, 'AnoRaft.tla'), mutated, 'utf8');
      copyFileSync(join(clusterDir, 'MC_AnoRaft.tla'), join(dir, 'MC_AnoRaft.tla'));
      copyFileSync(join(clusterDir, mut.cfg), join(dir, mut.cfg));
      console.log(`=== MUTATION: ${mut.id} (${mut.description}) ===`);
      const res = runCommand(
        [
          `-Xmx${heap}`,
          '-XX:+UseParallelGC',
          '-cp', resolve(tlaJar),
          'tlc2.TLC',
          '-workers', workers,
          '-deadlock',
          '-cleanup',
          '-metadir', join(dir, 'meta'),
          '-config', mut.cfg,
          'MC_AnoRaft.tla',
        ],
        dir,
      );
      const stats = parseStats(res.output);
      if (res.status === 0 || !stats.violated) {
        console.error(`MUTATION ESCAPED: ${mut.id} exited ${res.status} without invariant violation!`);
        console.error(res.output.slice(-3000));
        process.exit(1);
      }
      if (!mut.expectedInvariants.includes(stats.violated)) {
        console.error(`MUTATION ${mut.id} violated unexpected invariant ${stats.violated} (expected one of ${mut.expectedInvariants.join(', ')})`);
        process.exit(1);
      }
      console.log(
        `CAUGHT ${mut.id}: violated=${stats.violated}, generated=${stats.generated}, distinct=${stats.distinct}, elapsed=${stats.elapsed}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

const args = process.argv.slice(2);
const mode = args[0] ?? 'all';
const filters = args.slice(1);

if (mode === 'sany') {
  runSany();
} else if (mode === 'bfs') {
  runSany();
  runBfs(filters);
} else if (mode === 'mutations') {
  runSany();
  runMutations(filters);
} else if (mode === 'all') {
  runSany();
  runBfs([]);
  runMutations([]);
} else {
  console.error(`Unknown mode: ${mode}. Use: sany | bfs [names...] | mutations [ids...] | all`);
  process.exit(2);
}
