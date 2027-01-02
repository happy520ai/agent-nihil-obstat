import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const clusterDir = dirname(fileURLToPath(import.meta.url));
const javaBin = process.env.ANO_TLC_JAVA ?? 'java';
const tlaJar = process.env.ANO_TLC_JAR;
const workers = process.env.ANO_TLC_WORKERS ?? '2';
const heap = process.env.ANO_TLC_HEAP ?? '1536m';
const artifactDir = process.env.ANO_TLC_ARTIFACTS ? resolve(process.env.ANO_TLC_ARTIFACTS) : null;

if (!tlaJar) {
  console.error('Missing ANO_TLC_JAR environment variable pointing to tla2tools.jar.');
  process.exit(2);
}

export const SANY_MODULES = [
  'AnoRaft.tla',
  'MC_AnoRaft.tla',
  'AnoRaftPersistR2.tla',
  'AnoStorage2x2.tla',
  'AnoGateDedup.tla',
];

export const BFS_SUITES = [
  // Base 9 exhaustive BFS regression suites (AnoRaft.tla)
  { name: 'dual_candidate', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_dual_candidate.cfg' },
  { name: 'figure8', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_figure8.cfg' },
  { name: 'joint_dual_race', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_joint_dual_race.cfg' },
  { name: 'election_persist', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_election_persist.cfg' },
  { name: 'snapshot_read', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_snapshot_read.cfg' },
  { name: 'joint_consensus', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_joint_consensus.cfg' },
  { name: 'joint_snapshot', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_joint_snapshot.cfg' },
  { name: 'joint_election', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_joint_election.cfg' },
  { name: 'five_nodes', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_five_nodes.cfg' },
  // Focused AnoRaft suites added for B1/B3 reachability (CE-2, CE-3, CE-4+Restart)
  { name: 'readindex_ce3', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_readindex_ce3.cfg' },
  { name: 'readindex_config_ce3', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_readindex_config_ce3.cfg' },
  { name: 'five_nodes_ce2', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_five_nodes_ce2.cfg' },
  { name: 'joint_snapshot_restart', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_joint_snapshot_restart.cfg' },
  // Standalone companion models closing B2 (CE-7) and I2 (CE-5, CE-8, CE-10, CE-11, CE-13)
  { name: 'persist_r2', module: 'AnoRaftPersistR2.tla', cfg: 'MC_AnoRaftPersistR2.cfg' },
  { name: 'storage_2x2', module: 'AnoStorage2x2.tla', cfg: 'MC_AnoStorage2x2.cfg' },
  { name: 'gate_dedup', module: 'AnoGateDedup.tla', cfg: 'MC_AnoGateDedup.cfg' },
];

// B3 Reachability Witnesses: TLC checks `INVARIANT <notWitness>` and MUST find
// a counterexample trace proving the dangerous precondition IS reachable inside
// the exact finite bounds of the corresponding BFS suite!
export const WITNESSES = [
  { id: 'W_CE1_unpersisted_ae', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_election_persist.cfg', notWitness: 'NotWitnessCE1' },
  { id: 'W_CE2_five_node_old_ae', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_five_nodes_ce2.cfg', notWitness: 'NotWitnessCE2' },
  { id: 'W_CE3_two_read_rounds', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_readindex_ce3.cfg', notWitness: 'NotWitnessCE3_TwoRounds' },
  { id: 'W_CE3_config_and_read', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_readindex_config_ce3.cfg', notWitness: 'NotWitnessCE3_ConfigAndRead' },
  { id: 'W_CE4_retained_suffix_cfg', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_joint_snapshot_restart.cfg', notWitness: 'NotWitnessCE4_RetainedSuffixConfig' },
  { id: 'W_CE6_denied_vote', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_dual_candidate.cfg', notWitness: 'NotWitnessCE6_DeniedVote' },
  { id: 'W_CE9_restart_old_snap', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_snapshot_read.cfg', notWitness: 'NotWitnessCE9_RestartOldSnapshot' },
  { id: 'W_CE12_commit_before_wal', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_snapshot_read.cfg', notWitness: 'NotWitnessCE12_CommitBeforeWalSeal' },
  { id: 'W_Joint_term3_leader', module: 'MC_AnoRaft.tla', cfg: 'MC_bfs_joint_election.cfg', notWitness: 'NotWitnessJointElectionTerm3Leader' },
  { id: 'W_CE7_delayed_stale_ack', module: 'AnoRaftPersistR2.tla', cfg: 'MC_AnoRaftPersistR2.cfg', notWitness: 'NotWitnessCE7_DelayedStaleAck' },
  { id: 'W_CE7_truncate_zero', module: 'AnoRaftPersistR2.tla', cfg: 'MC_AnoRaftPersistR2.cfg', notWitness: 'NotWitnessCE7_TruncateZeroBlocked' },
  { id: 'W_CE7_leader_after_trunc', module: 'AnoRaftPersistR2.tla', cfg: 'MC_AnoRaftPersistR2.cfg', notWitness: 'NotWitnessCE7_LeaderAfterTruncate' },
  { id: 'W_CE5_unsealed_tail', module: 'AnoStorage2x2.tla', cfg: 'MC_AnoStorage2x2.cfg', notWitness: 'NotWitnessCE5_UnsealedTailIgnored' },
  { id: 'W_CE5_midlog_halted', module: 'AnoStorage2x2.tla', cfg: 'MC_AnoStorage2x2.cfg', notWitness: 'NotWitnessCE5_MidLogHalted' },
  { id: 'W_CE8_step1_torn', module: 'AnoStorage2x2.tla', cfg: 'MC_AnoStorage2x2.cfg', notWitness: 'NotWitnessCE8_Step1TornRecovered' },
  { id: 'W_CE8_step2_rollforward', module: 'AnoStorage2x2.tla', cfg: 'MC_AnoStorage2x2.cfg', notWitness: 'NotWitnessCE8_Step2RollForward' },
  { id: 'W_CE8_postack_x0_halted', module: 'AnoStorage2x2.tla', cfg: 'MC_AnoStorage2x2.cfg', notWitness: 'NotWitnessCE8_PostAckX0Halted' },
  { id: 'W_CE10_first_evidence', module: 'AnoGateDedup.tla', cfg: 'MC_AnoGateDedup.cfg', notWitness: 'NotWitnessCE10_FirstEvidenceRecorded' },
  { id: 'W_CE11_rejected_and_fenced', module: 'AnoGateDedup.tla', cfg: 'MC_AnoGateDedup.cfg', notWitness: 'NotWitnessCE11_RejectedPreservedAndEpochFenced' },
  { id: 'W_CE13_ok_but_blocked', module: 'AnoGateDedup.tla', cfg: 'MC_AnoGateDedup.cfg', notWitness: 'NotWitnessCE13_OkButBlockedRejected' },
  { id: 'W_Lease_ABA_rejected', module: 'AnoGateDedup.tla', cfg: 'MC_AnoGateDedup.cfg', notWitness: 'NotWitnessLeaseABARejected' },
];

export const MUTATIONS = [
  {
    id: 'M1_count_denied_vote',
    description: 'R1/CE-6: count RequestVoteResponse(mvoteGranted=FALSE) in votesGranted',
    targetFile: 'AnoRaft.tla',
    module: 'MC_AnoRaft.tla',
    cfg: 'MC_bfs_dual_candidate.cfg',
    oldStr:
      '    /\\ votesGranted\'   = IF m.mvoteGranted\n' +
      '                         THEN [votesGranted EXCEPT ![i] = votesGranted[i] \\cup {j}]\n' +
      '                         ELSE votesGranted',
    newStr:
      '    /\\ votesGranted\'   = [votesGranted EXCEPT ![i] = votesGranted[i] \\cup {j}]',
    expectedInvariants: ['ElectionSafety', 'LeaderCompleteness', 'StateMachineSafety'],
  },
  {
    id: 'M2_commit_old_term',
    description: 'Raft §5.4.2: commit log entry from a prior term by quorum count alone (Figure 8)',
    targetFile: 'AnoRaft.tla',
    module: 'MC_AnoRaft.tla',
    cfg: 'MC_bfs_figure8.cfg',
    oldStr:
      '           agreeIdxs == {idx \\in (commitIndex[i] + 1)..LastIndex(i) :\n' +
      '                            /\\ TermAt(i, idx) = currentTerm[i]\n' +
      '                            /\\ IsQuorum(Agree(idx), cfg)}',
    newStr:
      '           agreeIdxs == {idx \\in (commitIndex[i] + 1)..LastIndex(i) :\n' +
      '                            /\\ IsQuorum(Agree(idx), cfg)}',
    expectedInvariants: ['LeaderCompleteness', 'StateMachineSafety'],
  },
  {
    id: 'M3_vote_before_persist',
    description: 'B1: send RequestVoteResponse before PersistHardState completes',
    targetFile: 'AnoRaft.tla',
    module: 'MC_AnoRaft.tla',
    cfg: 'MC_bfs_dual_candidate.cfg',
    oldStr:
      '          \\/ /\\ DurableSynced(i)\n' +
      '             /\\ (~canGrant \\/ votedFor[i] = j)\n' +
      '             /\\ Send([mtype        |-> RequestVoteResponse,',
    newStr:
      '          \\/ /\\ (~canGrant \\/ votedFor[i] = j)\n' +
      '             /\\ Send([mtype        |-> RequestVoteResponse,',
    expectedInvariants: ['VotePersistenceSafety', 'ElectionSafety'],
  },
  {
    id: 'M4_direct_reconfig_no_joint',
    description: '§3.6: switch directly from C_old to C_new without Joint Consensus C_old,new',
    targetFile: 'AnoRaft.tla',
    module: 'MC_AnoRaft.tla',
    cfg: 'MC_bfs_joint_dual_race.cfg',
    oldStr:
      '          /\\ LET jointCfg == [voters |-> TargetVoters, oldVoters |-> cfg.voters]',
    newStr:
      '          /\\ LET jointCfg == [voters |-> TargetVoters, oldVoters |-> {}]',
    expectedInvariants: ['ElectionSafety', 'LeaderCompleteness', 'StateMachineSafety'],
  },
  {
    id: 'M5_apply_before_wal_seal',
    description: 'Round-3 B1/CE-12: advance persistent lastApplied before local WAL seal completes',
    targetFile: 'AnoRaft.tla',
    module: 'MC_AnoRaft.tla',
    cfg: 'MC_bfs_snapshot_read.cfg',
    oldStr:
      'ApplyCommitted(i) ==\n' +
      '    /\\ lastApplied[i] < commitIndex[i]\n' +
      '    /\\ DurableSynced(i)\n' +
      '    /\\ commitIndex[i] <= DurableLastIndex(i)',
    newStr:
      'ApplyCommitted(i) ==\n' +
      '    /\\ lastApplied[i] < commitIndex[i]',
    expectedInvariants: ['PersistentApplySafety'],
  },
  {
    id: 'M6_read_before_apply',
    description: 'B1/CE-3: complete ReadIndex batch before lastApplied >= b.readIndex',
    targetFile: 'AnoRaft.tla',
    module: 'MC_AnoRaft.tla',
    cfg: 'MC_bfs_readindex_ce3.cfg',
    oldStr:
      '    /\\ IsQuorum(b.acked, EffectiveConfig(i))\n' +
      '    /\\ lastApplied[i] >= b.readIndex',
    newStr:
      '    /\\ IsQuorum(b.acked, EffectiveConfig(i))',
    expectedInvariants: ['ReadIndexSafety'],
  },
  {
    id: 'M7_late_read_rides_old_batch',
    description: 'B1/CE-3: allow late-arriving read request to piggyback on an already-sealed ReadIndex batch',
    targetFile: 'AnoRaft.tla',
    module: 'MC_AnoRaft.tla',
    cfg: 'MC_bfs_readindex_ce3.cfg',
    oldStr:
      '       IN /\\ openReadReqs\' = [openReadReqs EXCEPT ![i] = openReadReqs[i] \\cup {req}]\n' +
      '          /\\ readReqCount\' = rid\n' +
      '    /\\ UNCHANGED <<messages, serverVars, logVars, persistVars, candidateVars,\n' +
      '                   leaderGen, nextIndex, matchIndex, readBatches, nextReadRound,',
    newStr:
      '       IN /\\ IF readBatches[i] /= {}\n' +
      '             THEN /\\ readBatches\' = [readBatches EXCEPT ![i] = {[b EXCEPT !.reqs = b.reqs \\cup {req}] : b \\in readBatches[i]}]\n' +
      '                  /\\ UNCHANGED openReadReqs\n' +
      '             ELSE /\\ openReadReqs\' = [openReadReqs EXCEPT ![i] = openReadReqs[i] \\cup {req}]\n' +
      '                  /\\ UNCHANGED readBatches\n' +
      '          /\\ readReqCount\' = rid\n' +
      '    /\\ UNCHANGED <<messages, serverVars, logVars, persistVars, candidateVars,\n' +
      '                   leaderGen, nextIndex, matchIndex, nextReadRound,',
    expectedInvariants: ['ReadIndexSafety'],
  },
  {
    id: 'M8_r2_max_watermark_after_truncate',
    description: 'B2/CE-7: use monotonic Max instead of branch overwrite on persistedLogIndex after truncation',
    targetFile: 'AnoRaftPersistR2.tla',
    module: 'AnoRaftPersistR2.tla',
    cfg: 'MC_AnoRaftPersistR2.cfg',
    oldStr:
      '            THEN \\* Branch switch: OVERWRITE persistedLogIndex (can decrease 3 -> 1 or 3 -> 0!)\n' +
      '                 /\\ diskLog\'           = p.diskSnap\n' +
      '                 /\\ persistedLogGen\'   = p.branchGen\n' +
      '                 /\\ persistedLogIndex\' = p.logIdx',
    newStr:
      '            THEN \\* BUG: monotonic Max retains pre-truncation high-water mark!\n' +
      '                 /\\ diskLog\'           = p.diskSnap\n' +
      '                 /\\ persistedLogGen\'   = p.branchGen\n' +
      '                 /\\ persistedLogIndex\' = Max(persistedLogIndex, p.logIdx)',
    expectedInvariants: ['NoStaleWatermarkPollution'],
  },
  {
    id: 'M9_r2_skip_gen_at_zero',
    description: 'B2/CE-7: bypass persistedLogGen >= reqLogGen check when reqLogIdx = 0 (after truncate-to-0)',
    targetFile: 'AnoRaftPersistR2.tla',
    module: 'AnoRaftPersistR2.tla',
    cfg: 'MC_AnoRaftPersistR2.cfg',
    oldStr:
      'BarrierSatisfied(pm) ==\n' +
      '    /\\ persistedLogGen >= pm.reqLogGen\n' +
      '    /\\ (pm.reqLogIdx > 0 => (persistedLogGen = pm.reqLogGen /\\ persistedLogIndex >= pm.reqLogIdx))',
    newStr:
      'BarrierSatisfied(pm) ==\n' +
      '    pm.reqLogIdx > 0 => (persistedLogGen = pm.reqLogGen /\\ persistedLogIndex >= pm.reqLogIdx)',
    expectedInvariants: ['NoPrematureReplyAfterTruncateZero'],
  },
  {
    id: 'M10_storage_rollback_on_corrupt',
    description: 'I2/CE-8: roll back to older pair gPrev when post-ack X0 is corrupted (X0=corrupt, X1=gNext)',
    targetFile: 'AnoStorage2x2.tla',
    module: 'AnoStorage2x2.tla',
    cfg: 'MC_AnoStorage2x2.cfg',
    oldStr:
      '           step1Torn == oneOk /\\ gPrev >= 1 /\\ (~x0.ok) /\\ x1.ok /\\ x1.gen = gPrev - 1',
    newStr:
      '           step1Torn == oneOk /\\ gPrev >= 1 /\\ (~x0.ok) /\\ x1.ok',
    expectedInvariants: ['NoAcknowledgedRollback'],
  },
  {
    id: 'M11_gate_allow_blocked_verdict',
    description: 'I2/CE-13: allow task.updated(done) when evidence.ok=TRUE without enforcing verdict=done',
    targetFile: 'AnoGateDedup.tla',
    module: 'AnoGateDedup.tla',
    cfg: 'MC_AnoGateDedup.cfg',
    oldStr:
      '                            /\\ evidences[eid].ok = TRUE\n' +
      '                            /\\ payloadVerdict = "done"\n' +
      '                            /\\ evidences[eid].verdict = "done"',
    newStr:
      '                            /\\ evidences[eid].ok = TRUE',
    expectedInvariants: ['NoDoneWithoutDoneVerdictAndOwnedFiles'],
  },
  {
    id: 'M12_dedup_evict_rejected_across_epoch',
    description: 'I2/CE-11: re-execute old-epoch request after epoch switch instead of fail-closed CLUSTER_STALE_DEDUP_EPOCH',
    targetFile: 'AnoGateDedup.tla',
    module: 'AnoGateDedup.tla',
    cfg: 'MC_AnoGateDedup.cfg',
    oldStr:
      '       IN IF epoch < currentDedupEpoch\n' +
      '          THEN \\* Round-3 I2 / CE-11: single strict fence — ANY older epoch is fail-closed rejected!\n' +
      '               /\\ wStaleEpochFenced\' = TRUE\n' +
      '               /\\ outcomeHistory\'    = outcomeHistory \\cup {[step |-> stepCount + 1, seenEpoch |-> currentDedupEpoch, epoch |-> epoch, opId |-> opId, reqHash |-> reqHash, outcome |-> "stale_epoch_rejected"]}\n' +
      '               /\\ stepCount\'         = stepCount + 1\n' +
      '               /\\ UNCHANGED <<currentDedupEpoch, opOutcomes, snapOutcomes, snapEpoch,\n' +
      '                              taskStatus, taskOwned, evidences, verifyFinishedSeen,\n' +
      '                              activeLease, usedLeaseIds, leaseHistory,\n' +
      '                              wFirstEvidenceOk, wVerifyNullRecorded, wRejectedAcrossSnap,\n' +
      '                              wBlockedVerdictRejected, wLeaseABARejected>>\n' +
      '          ELSE IF epoch > currentDedupEpoch',
    newStr:
      '       IN IF epoch > currentDedupEpoch',
    expectedInvariants: ['NoRejectedOutcomeFlip'],
  },
  {
    id: 'M13_ce1_duplicate_ae_bypass',
    description: 'I4/CE-1: duplicate AppendEntries replies success=TRUE without waiting for DurableSynced(i)',
    targetFile: 'AnoRaft.tla',
    module: 'MC_AnoRaft.tla',
    cfg: 'MC_bfs_election_persist.cfg',
    oldStr:
      '                         IN /\\ DurableSynced(i)\n' +
      '                            /\\ (newCommit > commitIndex[i] \\/ resp \\notin messages)',
    newStr:
      '                         IN /\\ (newCommit > commitIndex[i] \\/ resp \\notin messages)',
    expectedInvariants: ['DurableAckSafety'],
  },
  {
    id: 'M14_ce4_snapshot_drops_suffix_config',
    description: 'I4/CE-4: InstallSnapshot discards retained log suffix containing newer ConfigEntry',
    targetFile: 'AnoRaft.tla',
    module: 'MC_AnoRaft.tla',
    cfg: 'MC_bfs_joint_snapshot_restart.cfg',
    oldStr:
      '                 newLog == IF hasMatch /\\ relStart <= Len(log[i])\n' +
      '                           THEN SubSeq(log[i], relStart, Len(log[i]))\n' +
      '                           ELSE <<>>\n' +
      '                 newFull == IF hasMatch /\\ relStart <= Len(log[i])\n' +
      '                            THEN m.mghostPrefix \\o newLog\n' +
      '                            ELSE m.mghostPrefix',
    newStr:
      '                 newLog == <<>>\n' +
      '                 newFull == IF hasMatch /\\ relStart <= Len(log[i])\n' +
      '                            THEN m.mghostPrefix \\o SubSeq(log[i], relStart, Len(log[i]))\n' +
      '                            ELSE m.mghostPrefix',
    expectedInvariants: ['EffectiveConfigMatchesHistory', 'SnapshotConsistency'],
  },
];

function parseStats(output) {
  const statesMatch = /(\d+) states generated, (\d+) distinct states found, (\d+) states left on queue/.exec(output);
  const depthMatch = /The depth of the complete state graph search is (\d+)/.exec(output);
  const timeMatch = /Finished in ([^\r\n]+) at/.exec(output);
  const violatedMatch = /Invariant ([A-Za-z0-9_]+) is violated/.exec(output);
  const traceStart = output.indexOf('Error: The behavior up to this point is:');
  const traceEnd = traceStart >= 0 ? output.indexOf('Finished in ', traceStart) : -1;
  const trace = traceStart >= 0
    ? output.slice(traceStart, traceEnd > traceStart ? traceEnd : undefined).trim()
    : '';
  return {
    generated: statesMatch ? Number(statesMatch[1]) : null,
    distinct: statesMatch ? Number(statesMatch[2]) : null,
    left: statesMatch ? Number(statesMatch[3]) : null,
    depth: depthMatch ? Number(depthMatch[1]) : null,
    elapsed: timeMatch ? timeMatch[1].trim() : null,
    violated: violatedMatch ? violatedMatch[1] : null,
    trace,
  };
}

function saveArtifact(subdir, filename, content) {
  if (!artifactDir) return;
  const dir = join(artifactDir, subdir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, filename), content, 'utf8');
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
  const res = runCommand(['-Xmx1024m', '-cp', resolve(tlaJar), 'tla2sany.SANY', ...SANY_MODULES], clusterDir);
  if (res.status !== 0) {
    console.error(res.output);
    process.exit(res.status);
  }
  console.log(`SANY passed (${SANY_MODULES.join(', ')}).`);
}

function runBfs(filterNames) {
  const workRoot = mkdtempSync(join(tmpdir(), 'ano-tlc-bfs-'));
  const results = [];
  try {
    const selected = filterNames.length > 0
      ? filterNames.map((n) => BFS_SUITES.find((s) => s.name === n)).filter((s) => s !== undefined)
      : BFS_SUITES;
    if (selected.length === 0) throw new Error(`No BFS suites matched: ${filterNames.join(', ')}`);
    for (const suite of selected) {
      const meta = join(workRoot, suite.name);
      console.log(`=== BFS: ${suite.name} (${suite.module} / ${suite.cfg}) ===`);
      const res = runCommand(
        [
          `-Xmx${heap}`,
          '-XX:+UseParallelGC',
          '-cp', resolve(tlaJar),
          'tlc2.TLC',
          '-workers', workers,
          '-deadlock',
          '-cleanup',
          '-noGenerateSpecTE',
          '-metadir', meta,
          '-config', suite.cfg,
          suite.module,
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
      results.push({ name: suite.name, module: suite.module, cfg: suite.cfg, ...stats, trace: undefined });
    }
    saveArtifact('.', 'bfs-summary.json', JSON.stringify(results, null, 2));
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
}

function runWitnesses(filterIds) {
  const selected = filterIds.length > 0
    ? WITNESSES.filter((w) => filterIds.includes(w.id))
    : WITNESSES;
  if (selected.length === 0) throw new Error(`No witnesses matched: ${filterIds.join(', ')}`);
  const results = [];
  for (const w of selected) {
    const dir = mkdtempSync(join(tmpdir(), `ano-tlc-wit-${w.id}-`));
    try {
      for (const f of SANY_MODULES) copyFileSync(join(clusterDir, f), join(dir, f));
      const baseCfg = readFileSync(join(clusterDir, w.cfg), 'utf8').replaceAll('\r\n', '\n');
      const witCfg = `${baseCfg}\nINVARIANT ${w.notWitness}\n`;
      writeFileSync(join(dir, w.cfg), witCfg, 'utf8');
      console.log(`=== WITNESS: ${w.id} (expect ${w.notWitness} counterexample on ${w.cfg}) ===`);
      const res = runCommand(
        [
          `-Xmx${heap}`,
          '-XX:+UseParallelGC',
          '-cp', resolve(tlaJar),
          'tlc2.TLC',
          '-workers', workers,
          '-deadlock',
          '-cleanup',
          '-noGenerateSpecTE',
          '-metadir', join(dir, 'meta'),
          '-config', w.cfg,
          w.module,
        ],
        dir,
      );
      const stats = parseStats(res.output);
      if (res.status === 0 || stats.violated !== w.notWitness) {
        console.error(`WITNESS UNREACHABLE: ${w.id} exited ${res.status}, violated=${stats.violated} (expected ${w.notWitness})`);
        console.error(res.output.slice(-3000));
        process.exit(1);
      }
      console.log(
        `REACHED ${w.id}: witness=${w.notWitness}, generated=${stats.generated}, distinct=${stats.distinct}, elapsed=${stats.elapsed}`,
      );
      saveArtifact('witnesses', `${w.id}.trace.txt`, `Witness: ${w.id}\nViolated: ${stats.violated}\n\n${stats.trace}\n`);
      results.push({ id: w.id, cfg: w.cfg, violated: stats.violated, generated: stats.generated, distinct: stats.distinct, elapsed: stats.elapsed });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  saveArtifact('.', 'witnesses-summary.json', JSON.stringify(results, null, 2));
}

function runMutations(filterIds) {
  const selected = filterIds.length > 0
    ? MUTATIONS.filter((m) => filterIds.includes(m.id))
    : MUTATIONS;
  if (selected.length === 0) throw new Error(`No mutations matched: ${filterIds.join(', ')}`);
  const results = [];
  for (const mut of selected) {
    const dir = mkdtempSync(join(tmpdir(), `ano-tlc-mut-${mut.id}-`));
    try {
      for (const f of SANY_MODULES) copyFileSync(join(clusterDir, f), join(dir, f));
      const baseSrc = readFileSync(join(clusterDir, mut.targetFile), 'utf8').replaceAll('\r\n', '\n');
      if (!baseSrc.includes(mut.oldStr)) {
        throw new Error(`Mutation ${mut.id} oldStr did not match ${mut.targetFile}`);
      }
      const mutated = baseSrc.replace(mut.oldStr, mut.newStr);
      if (mutated === baseSrc) throw new Error(`Mutation ${mut.id} produced identical TLA+`);
      writeFileSync(join(dir, mut.targetFile), mutated, 'utf8');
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
          '-noGenerateSpecTE',
          '-metadir', join(dir, 'meta'),
          '-config', mut.cfg,
          mut.module,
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
      saveArtifact(
        'mutations',
        `${mut.id}.trace.txt`,
        `Mutation: ${mut.id}\nDescription: ${mut.description}\nTarget: ${mut.targetFile} (${mut.cfg})\nViolated Invariant: ${stats.violated}\n\n${stats.trace}\n`,
      );
      results.push({
        id: mut.id,
        description: mut.description,
        targetFile: mut.targetFile,
        cfg: mut.cfg,
        violated: stats.violated,
        generated: stats.generated,
        distinct: stats.distinct,
        elapsed: stats.elapsed,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  saveArtifact('.', 'mutations-summary.json', JSON.stringify(results, null, 2));
}

const args = process.argv.slice(2);
const mode = args[0] ?? 'all';
const filters = args.slice(1);

if (mode === 'sany') {
  runSany();
} else if (mode === 'bfs') {
  runSany();
  runBfs(filters);
} else if (mode === 'witnesses') {
  runSany();
  runWitnesses(filters);
} else if (mode === 'mutations') {
  runSany();
  runMutations(filters);
} else if (mode === 'all') {
  runSany();
  runBfs([]);
  runWitnesses([]);
  runMutations([]);
} else {
  console.error(`Unknown mode: ${mode}. Use: sany | bfs [names...] | witnesses [ids...] | mutations [ids...] | all`);
  process.exit(2);
}
