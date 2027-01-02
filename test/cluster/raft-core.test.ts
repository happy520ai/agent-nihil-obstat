import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  allReplicationPeers,
  allVotingMembers,
  configAtIndex,
  createRaftState,
  durableSelfMatchIndex,
  entryAt,
  hasQuorum,
  isJointConfig,
  isMajority,
  isVotingMember,
  lastLogIndex,
  lastLogTerm,
  RaftConfigError,
  recomputeEffectiveConfig,
  stepRaft,
  termAt,
  validateClusterConfig,
  type AppendEntriesRequestMsg,
  type AppendEntriesResponseMsg,
  type ClusterConfig,
  type PreVoteRequestMsg,
  type PreVoteResponseMsg,
  type RaftEffect,
  type RaftEvent,
  type RaftLogEntry,
  type RaftRpcMessage,
  type RaftState,
  type RequestVoteRequestMsg,
  type RequestVoteResponseMsg,
  type SnapshotMetadata,
} from '../../src/cluster/raft-core.ts';

const THREE_CFG: ClusterConfig = { voters: ['n1', 'n2', 'n3'], oldVoters: null, learners: [] };
const FIVE_CFG: ClusterConfig = { voters: ['n1', 'n2', 'n3', 'n4', 'n5'], oldVoters: null, learners: [] };
const TEST_TIMING = {
  heartbeatIntervalTicks: 1,
  minElectionTimeoutTicks: 5,
  maxElectionTimeoutTicks: 10,
  maxEntriesPerAppend: 4,
};

function flushPersist(state: RaftState, effects: readonly RaftEffect[]): { state: RaftState; effects: RaftEffect[] } {
  let cur = state;
  const allEffects: RaftEffect[] = [...effects];
  const queue = [...effects];
  while (queue.length > 0) {
    const eff = queue.shift()!;
    if (
      eff.type === 'persist_hard_state'
      || eff.type === 'persist_entries'
      || eff.type === 'truncate_log'
      || eff.type === 'persist_snapshot'
    ) {
      const ack: RaftEvent = {
        type: 'persisted',
        persistSeq: eff.persistSeq,
        hardStateGen: cur.hardStateGen,
        logBranchGen: cur.logBranchGen,
        logIndex: lastLogIndex(cur),
        snapshotGen: cur.snapshotGen,
        snapshotIndex: cur.snapshotIndex,
      };
      const next = stepRaft(cur, ack);
      cur = next.state;
      for (const e of next.effects) {
        allEffects.push(e);
        queue.push(e);
      }
    }
  }
  return { state: cur, effects: allEffects };
}

function sentMessages(effects: readonly RaftEffect[]): Array<{ to: string; message: RaftRpcMessage }> {
  return effects
    .filter((e): e is Extract<RaftEffect, { type: 'send_message' }> => e.type === 'send_message')
    .map((e) => ({ to: e.to, message: e.message }));
}

function electThreeNodeLeader(leaderId: 'n1' | 'n2' | 'n3' = 'n1'): {
  nodes: Map<string, RaftState>;
  commitNoop: () => void;
  deliverAll: (outbound: Array<{ to: string; message: RaftRpcMessage }>) => RaftEffect[];
} {
  const nodes = new Map<string, RaftState>();
  for (const id of THREE_CFG.voters) {
    nodes.set(id, createRaftState({
      nodeId: id,
      snapshotConfig: THREE_CFG,
      timing: TEST_TIMING,
      initialElectionTimeoutTicks: id === leaderId ? 5 : 10,
    }));
  }

  const deliverAll = (initial: Array<{ to: string; message: RaftRpcMessage }>): RaftEffect[] => {
    const queue = [...initial];
    const collected: RaftEffect[] = [];
    while (queue.length > 0) {
      const item = queue.shift()!;
      const target = nodes.get(item.to);
      if (target === undefined) continue;
      const step = stepRaft(target, { type: 'rpc', message: item.message });
      const flushed = flushPersist(step.state, step.effects);
      nodes.set(item.to, flushed.state);
      collected.push(...flushed.effects);
      for (const m of sentMessages(flushed.effects)) queue.push(m);
    }
    return collected;
  };

  let outbound: Array<{ to: string; message: RaftRpcMessage }> = [];
  for (let t = 0; t < 5; t += 1) {
    const cur = nodes.get(leaderId)!;
    const step = stepRaft(cur, { type: 'tick', nextElectionTimeoutTicks: 6 });
    const flushed = flushPersist(step.state, step.effects);
    nodes.set(leaderId, flushed.state);
    outbound.push(...sentMessages(flushed.effects));
  }
  const commitNoop = (): void => {
    deliverAll(outbound);
    outbound = [];
    // Also flush apply on all nodes so lastApplied catches up
    for (const [id, st] of nodes.entries()) {
      if (st.applyEmittedIndex > st.lastApplied) {
        const applied = stepRaft(st, { type: 'applied', lastAppliedIndex: st.applyEmittedIndex });
        nodes.set(id, applied.state);
      }
    }
  };
  commitNoop();
  return { nodes, commitNoop, deliverAll };
}

test('purity & immutability: raft-config.ts and raft-core.ts contain zero I/O, clock, timer, or random calls', () => {
  for (const path of ['src/cluster/raft-config.ts', 'src/cluster/raft-core.ts']) {
    const source = readFileSync(path, 'utf8');
    assert.doesNotMatch(source, /\bnode:|Date\.now|Math\.random|setTimeout|setInterval|performance\.now/u);
  }

  const s0 = createRaftState({ nodeId: 'n1', snapshotConfig: THREE_CFG, timing: TEST_TIMING, initialElectionTimeoutTicks: 5 });
  const snapBefore = JSON.stringify({
    role: s0.role,
    term: s0.currentTerm,
    ticks: s0.electionTicks,
    logLen: s0.log.length,
  });
  const r1 = stepRaft(s0, { type: 'tick' });
  const r2 = stepRaft(s0, { type: 'tick' });
  assert.equal(JSON.stringify({ role: s0.role, term: s0.currentTerm, ticks: s0.electionTicks, logLen: s0.log.length }), snapBefore);
  assert.equal(r1.state.electionTicks, 1);
  assert.equal(r2.state.electionTicks, 1);
  assert.deepEqual(r1.effects, r2.effects);
});

test('config validation & quorum helpers enforce {3,5} voters, disjointness, and dual-majority', () => {
  const c3 = validateClusterConfig({ voters: ['n3', 'n1', 'n2'], oldVoters: null, learners: ['pc1'] });
  assert.deepEqual(c3.voters, ['n1', 'n2', 'n3']);
  assert.deepEqual(c3.learners, ['pc1']);
  assert.equal(isJointConfig(c3), false);
  assert.deepEqual(allReplicationPeers(c3, 'n1'), ['n2', 'n3', 'pc1']);

  const c5 = validateClusterConfig(FIVE_CFG);
  assert.equal(c5.voters.length, 5);

  // Formal cluster rejects 1, 2, 4, 6 voting nodes
  for (const badVoters of [[], ['n1'], ['n1', 'n2'], ['n1', 'n2', 'n3', 'n4']]) {
    assert.throws(() => validateClusterConfig({ voters: badVoters, oldVoters: null, learners: [] }), RaftConfigError);
  }
  assert.throws(
    () => validateClusterConfig({ voters: ['n1', 'n2', 'n3'], oldVoters: ['n1', 'n2'], learners: [] }),
    RaftConfigError,
  );
  // Test opt-in allows 1 voter but still rejects 0
  assert.equal(validateClusterConfig({ voters: ['n1'], oldVoters: null, learners: [] }, { allowNonStandardVoterCounts: true }).voters.length, 1);
  assert.throws(() => validateClusterConfig({ voters: [], oldVoters: null, learners: [] }, { allowNonStandardVoterCounts: true }), RaftConfigError);

  // Invalid / duplicate node IDs & learner overlaps (I3)
  assert.throws(() => validateClusterConfig({ voters: ['', 'n2', 'n3'], oldVoters: null, learners: [] }), RaftConfigError);
  assert.throws(() => validateClusterConfig({ voters: ['n1', 'n1', 'n2'], oldVoters: null, learners: [] }), RaftConfigError);
  assert.throws(() => validateClusterConfig({ voters: ['n1', 'n2', 'n3'], oldVoters: null, learners: ['n2'] }), RaftConfigError);
  assert.throws(
    () => validateClusterConfig({ voters: ['n2', 'n3', 'n4'], oldVoters: ['n1', 'n2', 'n3'], learners: ['n1'] }),
    RaftConfigError,
  );

  // Dual-majority quorum check (R1)
  const joint = validateClusterConfig({ voters: ['n2', 'n3', 'n4'], oldVoters: ['n1', 'n2', 'n3'], learners: ['pc1'] });
  assert.equal(isJointConfig(joint), true);
  assert.deepEqual(allVotingMembers(joint), ['n1', 'n2', 'n3', 'n4']);
  assert.deepEqual(allReplicationPeers(joint, 'n2'), ['n1', 'n3', 'n4', 'pc1']);
  assert.equal(isMajority(new Set(), []), false);
  assert.equal(hasQuorum(new Set(['n1', 'n2', 'pc1']), joint), false); // only 1 of C_new
  assert.equal(hasQuorum(new Set(['n3', 'n4']), joint), false); // only 1 of C_old
  assert.equal(hasQuorum(new Set(['n2', 'n3']), joint), true); // 2 of C_old AND 2 of C_new
  assert.equal(hasQuorum(new Set(['n1', 'n2', 'n4']), joint), true);
  assert.equal(isVotingMember('n1', joint), true);
  assert.equal(isVotingMember('pc1', joint), false);

  const entries: RaftLogEntry[] = [
    { index: 1, term: 1, kind: 'noop' },
    { index: 2, term: 1, kind: 'config', config: joint },
  ];
  assert.deepEqual(recomputeEffectiveConfig(0, THREE_CFG, entries), { config: joint, configIndex: 2 });
  assert.deepEqual(configAtIndex(0, THREE_CFG, entries, 1), THREE_CFG);
  assert.deepEqual(configAtIndex(0, THREE_CFG, entries, 2), joint);
});

test('createRaftState enforces startup integrity invariants (R4, B4, I3)', () => {
  assert.throws(
    () => createRaftState({ nodeId: 'n1', snapshotConfig: THREE_CFG, timing: { heartbeatIntervalTicks: 5, minElectionTimeoutTicks: 5 } }),
    RaftConfigError,
  );
  assert.throws(
    () => createRaftState({ nodeId: 'n1', snapshotConfig: THREE_CFG, timing: TEST_TIMING, initialElectionTimeoutTicks: 99 }),
    RaftConfigError,
  );
  assert.throws(
    () => createRaftState({ nodeId: 'n1', snapshotConfig: THREE_CFG, snapshotIndex: 0, snapshotTerm: 1 }),
    RaftConfigError,
  );
  assert.throws(
    () => createRaftState({ nodeId: 'n1', snapshotConfig: THREE_CFG, currentTerm: -1 }),
    RaftConfigError,
  );
  assert.throws(
    () => createRaftState({
      nodeId: 'n1',
      snapshotConfig: THREE_CFG,
      log: [{ index: 2, term: 1, kind: 'noop' }],
    }),
    RaftConfigError,
  );
  // R4: persistedLastApplied > lastLogIndex or < snapshotIndex must fail-stop
  assert.throws(
    () => createRaftState({ nodeId: 'n1', snapshotConfig: THREE_CFG, persistedLastApplied: 5 }),
    RaftConfigError,
  );
  assert.throws(
    () => createRaftState({ nodeId: 'n1', snapshotConfig: THREE_CFG, snapshotIndex: 5, snapshotTerm: 2, persistedLastApplied: 3 }),
    RaftConfigError,
  );
  // I3: non-voting personal PC cannot appear in voting membership
  assert.throws(
    () => createRaftState({ nodeId: 'n1', allowVoting: false, snapshotConfig: THREE_CFG }),
    RaftConfigError,
  );

  // Valid recovery rebuilds effectiveConfig from retained log suffix (B4) and sets commitIndex >= lastApplied (R4)
  const joint: ClusterConfig = { voters: ['n2', 'n3', 'n4'], oldVoters: ['n1', 'n2', 'n3'], learners: [] };
  const recovered = createRaftState({
    nodeId: 'n2',
    currentTerm: 3,
    snapshotIndex: 5,
    snapshotTerm: 2,
    snapshotConfig: THREE_CFG,
    log: [
      { index: 6, term: 2, kind: 'noop' },
      { index: 7, term: 3, kind: 'config', config: joint },
    ],
    persistedLastApplied: 6,
  });
  assert.equal(recovered.commitIndex, 6);
  assert.equal(recovered.lastApplied, 6);
  assert.equal(recovered.effectiveConfigIndex, 7);
  assert.deepEqual(recovered.effectiveConfig.oldVoters, ['n1', 'n2', 'n3']);
  assert.equal(termAt(recovered, 0), 0);
  assert.equal(termAt(recovered, 5), 2);
  assert.equal(termAt(recovered, 7), 3);
  assert.equal(termAt(recovered, 99), 0);
  assert.equal(entryAt(recovered, 5), undefined);
  assert.equal(lastLogTerm(recovered), 3);
});

test('B1 / CE-1 & Round-3 B1 / CE-12: persistence barrier holds votes, duplicate AE, and local apply until persisted', () => {
  // 1. Vote persistence barrier: RequestVoteResponse waits for PersistHardState
  let follower = createRaftState({ nodeId: 'n2', snapshotConfig: THREE_CFG, timing: TEST_TIMING });
  const rvReq: RequestVoteRequestMsg = {
    type: 'request_vote_request',
    from: 'n1',
    term: 1,
    lastLogIndex: 0,
    lastLogTerm: 0,
  };
  const r1 = stepRaft(follower, { type: 'rpc', message: rvReq });
  assert.equal(r1.state.votedFor, 'n1');
  assert.equal(sentMessages(r1.effects).length, 0); // NOT sent before PersistHardState!
  assert.equal(r1.state.pendingMessages.length, 1);
  assert.ok(r1.effects.some((e) => e.type === 'persist_hard_state'));
  const r1Flushed = flushPersist(r1.state, r1.effects);
  follower = r1Flushed.state;
  const voteReplies = sentMessages(r1Flushed.effects);
  assert.equal(voteReplies.length, 1);
  assert.equal((voteReplies[0]!.message as RequestVoteResponseMsg).voteGranted, true);

  // 2. CE-1 & CE-12: AppendEntries with leaderCommit=1 + duplicate AE before WAL persist
  const ae1: AppendEntriesRequestMsg = {
    type: 'append_entries_request',
    from: 'n1',
    term: 1,
    leaderId: 'n1',
    leadershipGeneration: 1,
    rpcSeq: 1,
    checkWindowSeq: 1,
    readRoundId: 0,
    prevLogIndex: 0,
    prevLogTerm: 0,
    entries: [{ index: 1, term: 1, kind: 'noop' }],
    leaderCommit: 1,
  };
  const a1 = stepRaft(follower, { type: 'rpc', message: ae1 });
  assert.equal(a1.state.commitIndex, 1); // in-memory commitIndex advanced
  // CE-1: response NOT released yet
  assert.equal(sentMessages(a1.effects).length, 0);
  // CE-12: apply_entries NOT emitted before WAL seal!
  assert.equal(a1.effects.filter((e) => e.type === 'apply_entries').length, 0);
  assert.equal(a1.state.applyEmittedIndex, 0);

  // Duplicate AE arrives BEFORE Persisted! Must STILL be held behind persistence barrier!
  const dup = stepRaft(a1.state, { type: 'rpc', message: { ...ae1, rpcSeq: 2 } });
  assert.equal(sentMessages(dup.effects).length, 0);
  assert.equal(dup.effects.filter((e) => e.type === 'apply_entries').length, 0);
  assert.equal(dup.state.pendingMessages.length, 2);

  // Now Persisted arrives -> both responses release AND apply_entries emits!
  const p = stepRaft(dup.state, {
    type: 'persisted',
    persistSeq: 99,
    hardStateGen: dup.state.hardStateGen,
    logBranchGen: dup.state.logBranchGen,
    logIndex: 1,
    snapshotGen: dup.state.snapshotGen,
    snapshotIndex: 0,
  });
  assert.equal(sentMessages(p.effects).length, 2);
  const appliedEff = p.effects.filter((e) => e.type === 'apply_entries');
  assert.equal(appliedEff.length, 1);
  assert.equal(p.state.applyEmittedIndex, 1);
});

test('R2 / CE-7: conflict truncation overwrites persistedLogIndex downward and enforces requiredLogGen at index 0', () => {
  // Start with persisted indices 1..3 in term 1
  const initialLog: RaftLogEntry[] = [
    { index: 1, term: 1, kind: 'noop' },
    { index: 2, term: 1, kind: 'command', opId: 'op1', payload: new Uint8Array([1]) },
    { index: 3, term: 1, kind: 'command', opId: 'op2', payload: new Uint8Array([2]) },
  ];
  let node = createRaftState({
    nodeId: 'n2',
    currentTerm: 1,
    snapshotConfig: THREE_CFG,
    log: initialLog,
    persistedLastApplied: 0,
    timing: TEST_TIMING,
  });
  assert.equal(node.persistedLogIndex, 3);
  assert.equal(durableSelfMatchIndex(node), 3);

  // Conflict at index 1 in term 2 -> truncates all 3 entries and appends 1 new entry (branch 0 -> 1)
  const aeTrunc: AppendEntriesRequestMsg = {
    type: 'append_entries_request',
    from: 'n1',
    term: 2,
    leaderId: 'n1',
    leadershipGeneration: 1,
    rpcSeq: 10,
    checkWindowSeq: 1,
    readRoundId: 0,
    prevLogIndex: 0,
    prevLogTerm: 0,
    entries: [{ index: 1, term: 2, kind: 'noop' }],
    leaderCommit: 0,
  };
  const s1 = stepRaft(node, { type: 'rpc', message: aeTrunc });
  assert.equal(s1.state.logBranchGen, 1);
  assert.equal(lastLogIndex(s1.state), 1);
  assert.ok(s1.effects.some((e) => e.type === 'truncate_log' && e.keepIndex === 0));
  // Before branch-1 persist, durableSelfMatchIndex falls back to persistedSnapshotIndex (0), NOT stale 3!
  assert.equal(durableSelfMatchIndex(s1.state), 0);

  // Stale Persisted from old branch 0 MUST be ignored
  const staleAck = stepRaft(s1.state, {
    type: 'persisted',
    persistSeq: 1,
    hardStateGen: s1.state.hardStateGen,
    logBranchGen: 0,
    logIndex: 3,
    snapshotGen: 0,
    snapshotIndex: 0,
  });
  assert.equal(staleAck.state.persistedLogGen, 0);
  assert.equal(sentMessages(staleAck.effects).length, 0);

  // Even an empty heartbeat with matchIndex=0 MUST wait for logBranchGen=1!
  const hb0 = stepRaft(staleAck.state, {
    type: 'rpc',
    message: { ...aeTrunc, rpcSeq: 11, entries: [] },
  });
  assert.equal(sentMessages(hb0.effects).length, 0);

  // Branch-1 Persisted arrives -> persistedLogIndex OVERWRITTEN from 3 down to 1!
  const branchAck = stepRaft(hb0.state, {
    type: 'persisted',
    persistSeq: 2,
    hardStateGen: hb0.state.hardStateGen,
    logBranchGen: 1,
    logIndex: 1,
    snapshotGen: 0,
    snapshotIndex: 0,
  });
  assert.equal(branchAck.state.persistedLogGen, 1);
  assert.equal(branchAck.state.persistedLogIndex, 1);
  assert.equal(durableSelfMatchIndex(branchAck.state), 1);
  assert.equal(sentMessages(branchAck.effects).length, 2);

  // Defense-in-depth: conflicting entry at index <= commitIndex is rejected, never truncated
  const committedNode = createRaftState({
    nodeId: 'n2',
    currentTerm: 2,
    snapshotConfig: THREE_CFG,
    log: [{ index: 1, term: 2, kind: 'noop' }],
    persistedLastApplied: 1,
    timing: TEST_TIMING,
  });
  const badConflict = stepRaft(committedNode, {
    type: 'rpc',
    message: {
      ...aeTrunc,
      term: 3,
      entries: [{ index: 1, term: 3, kind: 'noop' }],
    },
  });
  const badFlushed = flushPersist(badConflict.state, badConflict.effects);
  assert.equal((sentMessages(badFlushed.effects)[0]!.message as AppendEntriesResponseMsg).success, false);
  assert.equal(termAt(badFlushed.state, 1), 2);
});

test('R1 / I1 / I2 / CE-6: Pre-Vote round binding, denied votes never count, timeouts, silence window & CheckQuorum', () => {
  // 1. CE-6: Candidate receiving voteGranted=false MUST NOT count it in votesGranted
  let cand = createRaftState({ nodeId: 'n1', snapshotConfig: THREE_CFG, timing: TEST_TIMING, initialElectionTimeoutTicks: 5 });
  for (let i = 0; i < 5; i += 1) cand = stepRaft(cand, { type: 'tick' }).state;
  assert.equal(cand.role, 'pre_candidate');
  const pvRound = cand.preVoteRound;

  // Mismatched preVoteRound or wrong future term ignored; rejected with equal term only records responded
  cand = stepRaft(cand, {
    type: 'rpc',
    message: { type: 'pre_vote_response', from: 'n2', term: 1, preVoteRound: pvRound + 99, granted: true },
  }).state;
  assert.equal(cand.preVotesGranted.size, 1);
  cand = stepRaft(cand, {
    type: 'rpc',
    message: { type: 'pre_vote_response', from: 'n2', term: 5, preVoteRound: pvRound, granted: true },
  }).state;
  assert.equal(cand.role, 'pre_candidate'); // granted wrong term never bumps term!
  cand = stepRaft(cand, {
    type: 'rpc',
    message: { type: 'pre_vote_response', from: 'n3', term: 0, preVoteRound: pvRound, granted: false },
  }).state;
  assert.equal(cand.preVotesResponded.has('n3'), true);

  // Grant PreVote from n2 -> transitions to Candidate at term 1
  const toCand = stepRaft(cand, {
    type: 'rpc',
    message: { type: 'pre_vote_response', from: 'n2', term: 1, preVoteRound: pvRound, granted: true },
  });
  cand = flushPersist(toCand.state, toCand.effects).state;
  assert.equal(cand.role, 'candidate');
  assert.equal(cand.currentTerm, 1);

  // Denied formal RequestVoteResponse from n2 and n3 -> MUST stay candidate (NOT become leader!)
  cand = stepRaft(cand, {
    type: 'rpc',
    message: { type: 'request_vote_response', from: 'n2', term: 1, voteGranted: false },
  }).state;
  cand = stepRaft(cand, {
    type: 'rpc',
    message: { type: 'request_vote_response', from: 'n3', term: 1, voteGranted: false },
  }).state;
  assert.equal(cand.role, 'candidate');
  assert.equal(cand.votesResponded.size, 3);
  assert.equal(cand.votesGranted.size, 1);

  // Candidate timeout -> reverts to PreCandidate while preserving persisted votedFor (I2)
  for (let i = 0; i < 5; i += 1) cand = stepRaft(cand, { type: 'tick', nextElectionTimeoutTicks: 6 }).state;
  assert.equal(cand.role, 'pre_candidate');
  assert.equal(cand.votedFor, 'n1');

  // PreCandidate timeout retries PreVote
  const prevRound = cand.preVoteRound;
  for (let i = 0; i < 6; i += 1) cand = stepRaft(cand, { type: 'tick', nextElectionTimeoutTicks: 5 }).state;
  assert.equal(cand.preVoteRound, prevRound + 1);

  // I1: Rejected PreVoteResponse with higher true term steps down and adopts term (livelock breaker)
  const lv = stepRaft(cand, {
    type: 'rpc',
    message: { type: 'pre_vote_response', from: 'n2', term: 4, preVoteRound: cand.preVoteRound, granted: false },
  });
  const lvFlushed = flushPersist(lv.state, lv.effects);
  assert.equal(lvFlushed.state.role, 'follower');
  assert.equal(lvFlushed.state.currentTerm, 4);
  assert.equal(lvFlushed.state.votedFor, null);

  // I2: Silence window blocks PreVote/RequestVote without bumping term, NEVER blocks AppendEntries/InstallSnapshot
  const { nodes } = electThreeNodeLeader('n1');
  const f2 = nodes.get('n2')!;
  const blockedPv = stepRaft(f2, {
    type: 'rpc',
    message: { type: 'pre_vote_request', from: 'n3', term: 99, preVoteRound: 1, lastLogIndex: 99, lastLogTerm: 99 },
  });
  assert.equal((sentMessages(blockedPv.effects)[0]!.message as PreVoteResponseMsg).granted, false);
  assert.equal(blockedPv.state.currentTerm, f2.currentTerm);

  const blockedRv = stepRaft(f2, {
    type: 'rpc',
    message: { type: 'request_vote_request', from: 'n3', term: 99, lastLogIndex: 99, lastLogTerm: 99 },
  });
  assert.equal((sentMessages(blockedRv.effects)[0]!.message as RequestVoteResponseMsg).voteGranted, false);
  assert.equal(blockedRv.state.currentTerm, f2.currentTerm);

  // Higher-term AppendEntries bypasses silence window immediately
  const bypassAe = stepRaft(f2, {
    type: 'rpc',
    message: {
      type: 'append_entries_request',
      from: 'n3',
      term: f2.currentTerm + 1,
      leaderId: 'n3',
      leadershipGeneration: 1,
      rpcSeq: 1,
      checkWindowSeq: 1,
      readRoundId: 0,
      prevLogIndex: 0,
      prevLogTerm: 0,
      entries: [],
      leaderCommit: 0,
    },
  });
  assert.equal(bypassAe.state.currentTerm, f2.currentTerm + 1);
  assert.equal(bypassAe.state.leaderId, 'n3');

  // CheckQuorum (§6.2): isolated leader steps down after minElectionTimeoutTicks without majority acks
  let leader = nodes.get('n1')!;
  // First window: leader had acks from commitNoop -> checkQuorumTicks reaches 5 -> stays leader and resets window
  for (let i = 0; i < 5; i += 1) leader = stepRaft(leader, { type: 'tick' }).state;
  assert.equal(leader.role, 'leader');
  // Second window: zero peer responses arrive -> steps down on tick 5!
  let steppedDown = false;
  for (let i = 0; i < 5; i += 1) {
    const step = stepRaft(leader, { type: 'tick' });
    leader = step.state;
    if (step.effects.some((e) => e.type === 'stepped_down' && e.reason === 'check_quorum_failed')) {
      steppedDown = true;
    }
  }
  assert.equal(steppedDown, true);
  assert.equal(leader.role, 'follower');

  // Personal PC Learner (allowVoting=false): never starts elections, read-only, stale_local canProduceGateVerdict=false
  let pc = createRaftState({
    nodeId: 'pc1',
    allowVoting: false,
    snapshotConfig: { voters: ['n1', 'n2', 'n3'], oldVoters: null, learners: ['pc1'] },
    timing: TEST_TIMING,
  });
  for (let i = 0; i < 20; i += 1) pc = stepRaft(pc, { type: 'tick' }).state;
  assert.equal(pc.role, 'follower');
  const pcProp = stepRaft(pc, { type: 'client_propose', requestId: 'p1', opId: 'o1', payload: new Uint8Array([1]) });
  assert.ok(pcProp.effects.some((e) => e.type === 'reject_client' && e.errorCode === 'CLUSTER_READ_ONLY'));
  const pcLinRead = stepRaft(pc, { type: 'client_read', requestId: 'r1', consistency: 'linearizable' });
  assert.ok(pcLinRead.effects.some((e) => e.type === 'reject_client' && e.errorCode === 'CLUSTER_NO_QUORUM'));
  const pcStaleRead = stepRaft(pc, { type: 'client_read', requestId: 'r2', consistency: 'stale_local' });
  assert.ok(pcStaleRead.effects.some((e) => e.type === 'resolve_read' && e.consistency === 'stale_local' && e.canProduceGateVerdict === false));
});

test('B2 / CE-2 & §5.4.2: 5-node stale AppendEntriesResponse dropped, fast backtrack, and old-term commit prohibited', () => {
  // 5-node cluster: elect n1
  const nodes = new Map<string, RaftState>();
  for (const id of FIVE_CFG.voters) {
    nodes.set(id, createRaftState({
      nodeId: id,
      snapshotConfig: FIVE_CFG,
      timing: TEST_TIMING,
      initialElectionTimeoutTicks: id === 'n1' ? 5 : 10,
    }));
  }
  const deliver = (msgs: Array<{ to: string; message: RaftRpcMessage }>): void => {
    const q = [...msgs];
    while (q.length > 0) {
      const m = q.shift()!;
      const s = stepRaft(nodes.get(m.to)!, { type: 'rpc', message: m.message });
      const f = flushPersist(s.state, s.effects);
      nodes.set(m.to, f.state);
      q.push(...sentMessages(f.effects));
    }
  };
  const out: Array<{ to: string; message: RaftRpcMessage }> = [];
  for (let i = 0; i < 5; i += 1) {
    const s = stepRaft(nodes.get('n1')!, { type: 'tick' });
    const f = flushPersist(s.state, s.effects);
    nodes.set('n1', f.state);
    out.push(...sentMessages(f.effects));
  }
  deliver(out);
  let leader = nodes.get('n1')!;
  assert.equal(leader.role, 'leader');
  assert.equal(leader.commitIndex, 1);

  // Propose entry at index 2, do NOT deliver to peers yet
  const prop = stepRaft(leader, { type: 'client_propose', requestId: 'req-2', opId: 'op-2', payload: new Uint8Array([42]) });
  const propFlushed = flushPersist(prop.state, prop.effects);
  leader = propFlushed.state;
  const aeMsgs = sentMessages(propFlushed.effects).filter((m) => m.message.type === 'append_entries_request');
  assert.equal(aeMsgs.length, 4);

  // CE-2: Stale term, wrong leadershipGeneration, and unknown rpcSeq MUST be dropped!
  const firstAe = aeMsgs[0]!.message as AppendEntriesRequestMsg;
  for (const stale of [
    { ...firstAe, term: leader.currentTerm - 1, leadershipGeneration: leader.leadershipGeneration, rpcSeq: firstAe.rpcSeq },
    { ...firstAe, term: leader.currentTerm, leadershipGeneration: leader.leadershipGeneration - 1, rpcSeq: firstAe.rpcSeq },
    { ...firstAe, term: leader.currentTerm, leadershipGeneration: leader.leadershipGeneration, rpcSeq: 999_999 },
  ]) {
    leader = stepRaft(leader, {
      type: 'rpc',
      message: {
        type: 'append_entries_response',
        from: aeMsgs[0]!.to,
        term: stale.term,
        leadershipGeneration: stale.leadershipGeneration,
        rpcSeq: stale.rpcSeq,
        checkWindowSeq: leader.checkWindowSeq,
        readRoundId: 0,
        success: true,
        matchIndex: 2,
        conflictTerm: 0,
        conflictIndex: 0,
      },
    }).state;
  }
  assert.equal(leader.matchIndex.get(aeMsgs[0]!.to), 1);
  assert.equal(leader.commitIndex, 1);

  // §5.4.2: Leader in term 4 MUST NOT commit a term-2 entry by majority replica count alone
  let fig8Leader = createRaftState({
    nodeId: 'n1',
    currentTerm: 3,
    snapshotConfig: THREE_CFG,
    log: [{ index: 1, term: 2, kind: 'command', opId: 'old', payload: new Uint8Array([9]) }],
    persistedLastApplied: 0,
    timing: TEST_TIMING,
  });
  for (let i = 0; i < 5; i += 1) fig8Leader = stepRaft(fig8Leader, { type: 'tick' }).state;
  const pvWin = stepRaft(fig8Leader, {
    type: 'rpc',
    message: { type: 'pre_vote_response', from: 'n2', term: 4, preVoteRound: fig8Leader.preVoteRound, granted: true },
  });
  fig8Leader = flushPersist(pvWin.state, pvWin.effects).state;
  const rvWin = stepRaft(fig8Leader, {
    type: 'rpc',
    message: { type: 'request_vote_response', from: 'n2', term: 4, voteGranted: true },
  });
  const rvFlushed = flushPersist(rvWin.state, rvWin.effects);
  fig8Leader = rvFlushed.state;
  assert.equal(fig8Leader.role, 'leader');
  assert.equal(fig8Leader.currentTerm, 4);
  // Suppose n2 acks ONLY index 1 (term 2), NOT index 2 (term 4 noop)
  const aeToN2 = sentMessages(rvFlushed.effects).find((m) => m.to === 'n2' && m.message.type === 'append_entries_request')!.message as AppendEntriesRequestMsg;
  fig8Leader = stepRaft(fig8Leader, {
    type: 'rpc',
    message: {
      type: 'append_entries_response',
      from: 'n2',
      term: 4,
      leadershipGeneration: fig8Leader.leadershipGeneration,
      rpcSeq: aeToN2.rpcSeq,
      checkWindowSeq: aeToN2.checkWindowSeq,
      readRoundId: 0,
      success: true,
      matchIndex: 1,
      conflictTerm: 0,
      conflictIndex: 0,
    },
  }).state;
  // Index 1 is from term 2 < 4, so commitIndex MUST STAY 0!
  assert.equal(fig8Leader.commitIndex, 0);

  // Conflict fast-backtrack: follower rejects with conflictTerm/conflictIndex
  const aeToN3 = sentMessages(rvFlushed.effects).find((m) => m.to === 'n3' && m.message.type === 'append_entries_request')!.message as AppendEntriesRequestMsg;
  const backtracked = stepRaft(fig8Leader, {
    type: 'rpc',
    message: {
      type: 'append_entries_response',
      from: 'n3',
      term: 4,
      leadershipGeneration: fig8Leader.leadershipGeneration,
      rpcSeq: aeToN3.rpcSeq,
      checkWindowSeq: aeToN3.checkWindowSeq,
      readRoundId: 0,
      success: false,
      matchIndex: 0,
      conflictTerm: 2,
      conflictIndex: 1,
    },
  });
  assert.ok((backtracked.state.nextIndex.get('n3') ?? 99) <= 2);
});

test('B3 / CE-3: ReadIndex batch sealing, post-dispatch isolation, dedup, config-change rerun, and step-down failure', () => {
  const { nodes } = electThreeNodeLeader('n1');
  let leader = nodes.get('n1')!;
  assert.equal(leader.commitIndex, 1);
  assert.equal(leader.lastApplied, 1);

  // Request R1 seals round 1 immediately
  const s1 = stepRaft(leader, { type: 'client_read', requestId: 'R1' });
  leader = s1.state;
  assert.equal(leader.sealedReadBatches.length, 1);
  const round1Id = leader.sealedReadBatches[0]!.roundId;
  const r1Heartbeats = sentMessages(s1.effects).filter((m) => m.message.type === 'append_entries_request');
  assert.equal(r1Heartbeats.length, 2);

  // CE-3: Request R2 arrives AFTER round 1 dispatched -> MUST seal fresh round 2, NEVER ride round 1!
  const s2 = stepRaft(leader, { type: 'client_read', requestId: 'R2' });
  leader = s2.state;
  assert.equal(leader.sealedReadBatches.length, 2);
  const round2Id = leader.sealedReadBatches[1]!.roundId;
  assert.ok(round2Id > round1Id);

  // Confirm round 1 from n2 -> R1 resolves immediately (lastApplied >= readIndex), R2 STILL pending!
  const hb1ToN2 = r1Heartbeats.find((m) => m.to === 'n2')!.message as AppendEntriesRequestMsg;
  const r1Resp = stepRaft(leader, {
    type: 'rpc',
    message: {
      type: 'append_entries_response',
      from: 'n2',
      term: leader.currentTerm,
      leadershipGeneration: leader.leadershipGeneration,
      rpcSeq: hb1ToN2.rpcSeq,
      checkWindowSeq: hb1ToN2.checkWindowSeq,
      readRoundId: round1Id,
      success: true,
      matchIndex: 0,
      conflictTerm: 0,
      conflictIndex: 0,
    },
  });
  leader = r1Resp.state;
  assert.ok(r1Resp.effects.some((e) => e.type === 'resolve_read' && e.requestId === 'R1' && e.canProduceGateVerdict === true));
  assert.equal(r1Resp.effects.some((e) => e.type === 'resolve_read' && e.requestId === 'R2'), false);
  assert.equal(leader.sealedReadBatches.length, 1);

  // Config change mid-round invalidates round 2 and re-queues R2 into openReadRequests (CE-3)
  const cfgStep = stepRaft(leader, {
    type: 'client_change_config',
    requestId: 'cfg-1',
    nextVoters: ['n1', 'n2', 'n3'],
    nextLearners: ['pc1'],
  });
  assert.equal(cfgStep.state.sealedReadBatches.length, 0);
  assert.deepEqual(cfgStep.state.openReadRequests, ['R2']);
  // After persistence ack, leader automatically re-seals R2 under a fresh round bound to the new configIndex
  leader = flushPersist(cfgStep.state, cfgStep.effects).state;
  assert.equal(leader.sealedReadBatches.length, 1);
  assert.ok(leader.sealedReadBatches[0]!.roundId > round2Id);
  assert.equal(leader.sealedReadBatches[0]!.configIndex, leader.effectiveConfigIndex);

  // Leader step-down on higher term fails sealed R2 with CLUSTER_NOT_LEADER
  const down = stepRaft(leader, {
    type: 'rpc',
    message: {
      type: 'request_vote_response',
      from: 'n2',
      term: leader.currentTerm + 5,
      voteGranted: false,
    },
  });
  assert.ok(down.effects.some((e) => e.type === 'reject_client' && e.requestId === 'R2' && e.errorCode === 'CLUSTER_NOT_LEADER'));
  assert.ok(down.effects.some((e) => e.type === 'stepped_down' && e.reason === 'higher_term'));
});

test('Joint Consensus (I4 / §3.6): two-phase C_old -> C_old,new -> C_new, removed-leader step-down & learner-only change', () => {
  const { nodes, deliverAll } = electThreeNodeLeader('n1');
  // Add catching-up server n4
  nodes.set('n4', createRaftState({ nodeId: 'n4', snapshotConfig: THREE_CFG, timing: TEST_TIMING }));

  let leader = nodes.get('n1')!;
  // Reject invalid voter count (4 voters)
  const badCfg = stepRaft(leader, {
    type: 'client_change_config',
    requestId: 'bad-cfg',
    nextVoters: ['n1', 'n2', 'n3', 'n4'],
    nextLearners: [],
  });
  assert.ok(badCfg.effects.some((e) => e.type === 'reject_client' && e.errorCode === 'CLUSTER_CONFIG_INVALID'));

  // Phase 1: replace n1 with n4 ({n1,n2,n3} -> {n2,n3,n4})
  const p1 = stepRaft(leader, {
    type: 'client_change_config',
    requestId: 'replace-n1',
    nextVoters: ['n2', 'n3', 'n4'],
    nextLearners: [],
  });
  const p1Flushed = flushPersist(p1.state, p1.effects);
  leader = p1Flushed.state;
  nodes.set('n1', leader);
  // I4: effectiveConfig switched IMMEDIATELY on append!
  assert.equal(isJointConfig(leader.effectiveConfig), true);
  assert.deepEqual(leader.effectiveConfig.oldVoters, ['n1', 'n2', 'n3']);
  assert.deepEqual(leader.effectiveConfig.voters, ['n2', 'n3', 'n4']);

  // Concurrent config change rejected while in progress
  const dupCfg = stepRaft(leader, {
    type: 'client_change_config',
    requestId: 'dup-cfg',
    nextVoters: ['n1', 'n2', 'n3'],
    nextLearners: [],
  });
  assert.ok(dupCfg.effects.some((e) => e.type === 'reject_client' && e.errorCode === 'CLUSTER_CONFIG_CHANGE_IN_PROGRESS'));

  // Deliver all replication messages -> C_old,new commits -> leader auto-appends C_new ->
  // C_new commits on {n2, n3, n4} -> removed leader n1 steps down automatically!
  const allEff = deliverAll(sentMessages(p1Flushed.effects));
  const n1After = nodes.get('n1')!;
  assert.equal(isJointConfig(n1After.effectiveConfig), false);
  assert.deepEqual(n1After.effectiveConfig.voters, ['n2', 'n3', 'n4']);
  assert.equal(n1After.role, 'follower');
  assert.ok(allEff.some((e) => e.type === 'stepped_down' && e.reason === 'removed_from_config'));
  // After C_new commits, removed node n1 MUST NOT start new elections on timeout
  let n1Tick = n1After;
  for (let i = 0; i < 20; i += 1) n1Tick = stepRaft(n1Tick, { type: 'tick' }).state;
  assert.equal(n1Tick.role, 'follower');

  // Removed server BEFORE C_new commits CAN still start election without counting self vote (Dissertation §4.2.2)
  let uncommittedRemoved = createRaftState({
    nodeId: 'n1',
    currentTerm: 2,
    snapshotConfig: THREE_CFG,
    log: [
      { index: 1, term: 2, kind: 'noop' },
      { index: 2, term: 2, kind: 'config', config: { voters: ['n2', 'n3', 'n4'], oldVoters: null, learners: [] } },
    ],
    persistedLastApplied: 1,
    timing: TEST_TIMING,
    initialElectionTimeoutTicks: 5,
  });
  for (let i = 0; i < 5; i += 1) uncommittedRemoved = stepRaft(uncommittedRemoved, { type: 'tick' }).state;
  assert.equal(uncommittedRemoved.role, 'pre_candidate');
  assert.equal(uncommittedRemoved.preVotesGranted.has('n1'), false);
});

test('Snapshots, chunked InstallSnapshot (I6), B4/CE-4 retained-suffix config rebuild & R4/CE-9 non-regression', () => {
  const { nodes, deliverAll } = electThreeNodeLeader('n1');
  let leader = nodes.get('n1')!;

  // Commit command at index 2 and apply on leader
  const p = stepRaft(leader, { type: 'client_propose', requestId: 'w2', opId: 'op2', payload: new Uint8Array([7, 8]) });
  const pf = flushPersist(p.state, p.effects);
  nodes.set('n1', pf.state);
  deliverAll(sentMessages(pf.effects));
  leader = nodes.get('n1')!;
  leader = stepRaft(leader, { type: 'applied', lastAppliedIndex: leader.commitIndex }).state;
  assert.equal(leader.lastApplied, 2);

  // Take local snapshot up to index 2
  const payloadBytes = new Uint8Array([10, 20, 30, 40]);
  const snap = stepRaft(leader, {
    type: 'take_local_snapshot',
    upToIndex: 2,
    totalBytes: payloadBytes.length,
    payloadSha256: 'a'.repeat(64),
  });
  leader = flushPersist(snap.state, snap.effects).state;
  assert.equal(leader.snapshotIndex, 2);
  assert.equal(leader.snapshotTerm, 1);
  assert.equal(leader.log.length, 0);

  // Add a fresh lagging learner pc1 (nextIndex=1 <= snapshotIndex=2) via learners-only config change
  const addPc = stepRaft(leader, {
    type: 'client_change_config',
    requestId: 'add-pc1',
    nextVoters: ['n1', 'n2', 'n3'],
    nextLearners: ['pc1'],
  });
  const addPcF = flushPersist(addPc.state, addPc.effects);
  leader = addPcF.state;
  // Rewind pc1 nextIndex to 1 to force InstallSnapshot path
  let pc = createRaftState({
    nodeId: 'pc1',
    allowVoting: false,
    snapshotConfig: { voters: ['n1', 'n2', 'n3'], oldVoters: null, learners: ['pc1'] },
    timing: TEST_TIMING,
  });
  const trig = stepRaft(leader, {
    type: 'rpc',
    message: {
      type: 'append_entries_response',
      from: 'pc1',
      term: leader.currentTerm,
      leadershipGeneration: leader.leadershipGeneration,
      rpcSeq: (sentMessages(addPcF.effects).find((m) => m.to === 'pc1')!.message as AppendEntriesRequestMsg).rpcSeq,
      checkWindowSeq: leader.checkWindowSeq,
      readRoundId: 0,
      success: false,
      matchIndex: 0,
      conflictTerm: 0,
      conflictIndex: 1,
    },
  });
  leader = trig.state;
  const reqChunk = trig.effects.find((e) => e.type === 'request_snapshot_chunk');
  assert.ok(reqChunk && reqChunk.type === 'request_snapshot_chunk');

  // Stream 2 chunks to pc1, testing out-of-order rejection, duplicate chunk idempotency, and final stage confirm
  const c1 = stepRaft(leader, {
    type: 'provide_snapshot_chunk',
    peerId: 'pc1',
    transferId: reqChunk.transferId,
    offset: 0,
    data: payloadBytes.subarray(0, 2),
    done: false,
  });
  leader = c1.state;
  const chunk1Msg = sentMessages(c1.effects)[0]!.message;
  assert.equal(chunk1Msg.type, 'install_snapshot_request');

  // Deliver chunk 1 to pc1
  const pc1Step = stepRaft(pc, { type: 'rpc', message: chunk1Msg });
  const pc1Flushed = flushPersist(pc1Step.state, pc1Step.effects);
  pc = pc1Flushed.state;
  assert.equal(pc.incomingSnapshot?.expectedOffset, 2);

  // Out-of-order chunk (offset 3 > expectedOffset 2) rejected with nextOffset=2 (I6)
  const ooo = stepRaft(pc, {
    type: 'rpc',
    message: { ...chunk1Msg, offset: 3, data: payloadBytes.subarray(3, 4), done: true },
  });
  assert.equal((sentMessages(ooo.effects)[0]!.message as { accepted: boolean; nextOffset: number }).accepted, false);
  assert.equal((sentMessages(ooo.effects)[0]!.message as { nextOffset: number }).nextOffset, 2);

  // Duplicate chunk 1 (offset 0 < expectedOffset 2) idempotently acked
  const dupC1 = stepRaft(pc, { type: 'rpc', message: chunk1Msg });
  assert.equal((sentMessages(dupC1.effects)[0]!.message as { accepted: boolean; nextOffset: number }).accepted, true);

  // Final chunk 2 (offset 2..4, done=true) -> staged -> snapshot_staged(ok=true) installs snapshot!
  const pc2Step = stepRaft(pc, {
    type: 'rpc',
    message: { ...chunk1Msg, offset: 2, data: payloadBytes.subarray(2, 4), done: true },
  });
  pc = pc2Step.state;
  assert.equal(pc.incomingSnapshot?.awaitingStageConfirm, true);
  const staged = stepRaft(pc, {
    type: 'snapshot_staged',
    transferId: reqChunk.transferId,
    ok: true,
    payloadSha256: 'a'.repeat(64),
  });
  const stagedF = flushPersist(staged.state, staged.effects);
  pc = stagedF.state;
  assert.equal(pc.snapshotIndex, 2);
  assert.equal(pc.lastApplied, 2);
  assert.ok(stagedF.effects.some((e) => e.type === 'restore_state_machine_snapshot'));

  // CE-4: InstallSnapshot retaining a log suffix that contains a newer config entry MUST rebuild effectiveConfig!
  const newerCfg: ClusterConfig = { voters: ['n2', 'n3', 'n4'], oldVoters: ['n1', 'n2', 'n3'], learners: [] };
  let suffixFollower = createRaftState({
    nodeId: 'n2',
    currentTerm: 2,
    snapshotConfig: THREE_CFG,
    log: [
      { index: 1, term: 2, kind: 'noop' },
      { index: 2, term: 2, kind: 'config', config: newerCfg },
    ],
    persistedLastApplied: 0,
    timing: TEST_TIMING,
  });
  const snapMeta1: SnapshotMetadata = {
    lastIncludedIndex: 1,
    lastIncludedTerm: 2,
    lastIncludedConfig: THREE_CFG,
    totalBytes: 2,
    payloadSha256: 'b'.repeat(64),
  };
  const ce4Chunk = stepRaft(suffixFollower, {
    type: 'rpc',
    message: {
      type: 'install_snapshot_request',
      from: 'n1',
      term: 2,
      leaderId: 'n1',
      leadershipGeneration: 1,
      transferId: 'ce4-tx',
      checkWindowSeq: 1,
      metadata: snapMeta1,
      offset: 0,
      data: new Uint8Array([1, 2]),
      done: true,
    },
  });
  const ce4Done = stepRaft(ce4Chunk.state, {
    type: 'snapshot_staged',
    transferId: 'ce4-tx',
    ok: true,
    payloadSha256: 'b'.repeat(64),
  });
  suffixFollower = flushPersist(ce4Done.state, ce4Done.effects).state;
  assert.equal(suffixFollower.snapshotIndex, 1);
  assert.deepEqual(suffixFollower.snapshotConfig, THREE_CFG);
  // Retained suffix entry 2 MUST keep effectiveConfig = newerCfg (NOT reverted to THREE_CFG!)
  assert.equal(suffixFollower.log.length, 1);
  assert.equal(suffixFollower.effectiveConfigIndex, 2);
  assert.deepEqual(suffixFollower.effectiveConfig, newerCfg);

  // CE-9 / R4: Restarted node with persistedLastApplied=2 ignores stale InstallSnapshot(lastIncludedIndex=1)
  const restarted = createRaftState({
    nodeId: 'n2',
    currentTerm: 2,
    snapshotConfig: THREE_CFG,
    log: [
      { index: 1, term: 2, kind: 'noop' },
      { index: 2, term: 2, kind: 'command', opId: 'x', payload: new Uint8Array([1]) },
    ],
    persistedLastApplied: 2,
    timing: TEST_TIMING,
  });
  assert.equal(restarted.commitIndex, 2);
  const staleSnap = stepRaft(restarted, {
    type: 'rpc',
    message: {
      type: 'install_snapshot_request',
      from: 'n1',
      term: 2,
      leaderId: 'n1',
      leadershipGeneration: 1,
      transferId: 'stale-tx',
      checkWindowSeq: 1,
      metadata: snapMeta1,
      offset: 0,
      data: new Uint8Array([1, 2]),
      done: true,
    },
  });
  assert.equal(staleSnap.state.snapshotIndex, 0);
  assert.equal(staleSnap.state.lastApplied, 2);
  assert.equal(staleSnap.state.commitIndex, 2);
  assert.equal(staleSnap.effects.some((e) => e.type === 'write_snapshot_chunk'), false);
});

test('edge cases: 1-node auto-quorum, delayed apply ReadIndex, stale AE/RV/PV, overlap snapshot AE, snapshot error paths & inherited C_old,new', () => {
  // 1. 1-node opt-in auto-elects, auto-confirms ReadIndex, delays resolve until applied catches up
  const oneCfg: ClusterConfig = { voters: ['n1'], oldVoters: null, learners: [] };
  let solo = createRaftState({
    nodeId: 'n1',
    snapshotConfig: oneCfg,
    timing: TEST_TIMING,
    initialElectionTimeoutTicks: 5,
    validationOptions: { allowNonStandardVoterCounts: true },
  });
  for (let i = 0; i < 4; i += 1) solo = stepRaft(solo, { type: 'tick' }).state;
  assert.throws(() => stepRaft(solo, { type: 'tick', nextElectionTimeoutTicks: 999 }), RaftConfigError);
  const elec = stepRaft(solo, { type: 'tick', nextElectionTimeoutTicks: 6 });
  solo = flushPersist(elec.state, elec.effects).state;
  assert.equal(solo.role, 'leader');
  assert.equal(solo.commitIndex, 1);
  assert.equal(solo.lastApplied, 0);
  // ReadIndex immediately confirms on 1-node leader but waits in confirmedReadBatches until applied(1)
  const rWait = stepRaft(solo, { type: 'client_read', requestId: 'solo-r1' });
  solo = rWait.state;
  assert.equal(solo.confirmedReadBatches.length, 1);
  assert.equal(rWait.effects.some((e) => e.type === 'resolve_read'), false);
  const rDone = stepRaft(solo, { type: 'applied', lastAppliedIndex: 1 });
  solo = rDone.state;
  assert.ok(rDone.effects.some((e) => e.type === 'resolve_read' && e.requestId === 'solo-r1' && e.ok === true));

  // Leader silence window blocks incoming PreVote and RequestVote
  const pvBlocked = stepRaft(solo, {
    type: 'rpc',
    message: { type: 'pre_vote_request', from: 'n2', term: 10, preVoteRound: 1, lastLogIndex: 10, lastLogTerm: 10 },
  });
  assert.equal((sentMessages(pvBlocked.effects)[0]!.message as PreVoteResponseMsg).granted, false);
  const rvBlocked = stepRaft(solo, {
    type: 'rpc',
    message: { type: 'request_vote_request', from: 'n2', term: 10, lastLogIndex: 10, lastLogTerm: 10 },
  });
  assert.equal((sentMessages(rvBlocked.effects)[0]!.message as RequestVoteResponseMsg).voteGranted, false);

  // take_local_snapshot out-of-bounds is a safe no-op
  const noopSnap = stepRaft(solo, { type: 'take_local_snapshot', upToIndex: 99, totalBytes: 1, payloadSha256: '0'.repeat(64) });
  assert.equal(noopSnap.effects.length, 0);

  // 2. Follower stale/mismatch AppendEntries, PreVote/RequestVote rejections, and stale pending positive AE pruning
  let fol = createRaftState({
    nodeId: 'n2',
    currentTerm: 3,
    votedFor: 'n1',
    snapshotIndex: 2,
    snapshotTerm: 2,
    snapshotConfig: THREE_CFG,
    log: [
      { index: 3, term: 2, kind: 'noop' },
      { index: 4, term: 3, kind: 'noop' },
    ],
    persistedLastApplied: 2,
    timing: TEST_TIMING,
  });
  // Follower rejects client_propose and client_change_config
  assert.ok(stepRaft(fol, { type: 'client_propose', requestId: 'fp', opId: 'o', payload: new Uint8Array() })
    .effects.some((e) => e.type === 'reject_client' && e.errorCode === 'CLUSTER_NOT_LEADER'));
  assert.ok(stepRaft(fol, { type: 'client_change_config', requestId: 'fc', nextVoters: ['n1', 'n2', 'n3'], nextLearners: [] })
    .effects.some((e) => e.type === 'reject_client' && e.errorCode === 'CLUSTER_NOT_LEADER'));

  // Stale-term PreVote & RequestVote & AppendEntries & InstallSnapshot rejected
  const stalePv = stepRaft(fol, { type: 'rpc', message: { type: 'pre_vote_request', from: 'n3', term: 2, preVoteRound: 1, lastLogIndex: 0, lastLogTerm: 0 } });
  assert.equal((sentMessages(stalePv.effects)[0]!.message as PreVoteResponseMsg).granted, false);
  const staleRv = stepRaft(fol, { type: 'rpc', message: { type: 'request_vote_request', from: 'n3', term: 2, lastLogIndex: 0, lastLogTerm: 0 } });
  assert.equal((sentMessages(staleRv.effects)[0]!.message as RequestVoteResponseMsg).voteGranted, false);
  // Same-term RequestVote from another candidate rejected because votedFor='n1'
  const votedOther = stepRaft(fol, { type: 'rpc', message: { type: 'request_vote_request', from: 'n3', term: 3, lastLogIndex: 99, lastLogTerm: 99 } });
  assert.equal((sentMessages(votedOther.effects)[0]!.message as RequestVoteResponseMsg).voteGranted, false);
  const staleAe = stepRaft(fol, {
    type: 'rpc',
    message: {
      type: 'append_entries_request',
      from: 'n1',
      term: 2,
      leaderId: 'n1',
      leadershipGeneration: 1,
      rpcSeq: 1,
      checkWindowSeq: 1,
      readRoundId: 0,
      prevLogIndex: 0,
      prevLogTerm: 0,
      entries: [],
      leaderCommit: 0,
    },
  });
  assert.equal((sentMessages(staleAe.effects)[0]!.message as AppendEntriesResponseMsg).success, false);

  // prevLogIndex < snapshotIndex cases: fully behind snapshot, mismatched snapshotTerm, and matching overlap
  const behindSnap = stepRaft(fol, {
    type: 'rpc',
    message: {
      type: 'append_entries_request',
      from: 'n1',
      term: 3,
      leaderId: 'n1',
      leadershipGeneration: 1,
      rpcSeq: 2,
      checkWindowSeq: 1,
      readRoundId: 0,
      prevLogIndex: 0,
      prevLogTerm: 0,
      entries: [{ index: 1, term: 1, kind: 'noop' }],
      leaderCommit: 0,
    },
  });
  assert.equal((sentMessages(behindSnap.effects)[0]!.message as AppendEntriesResponseMsg).matchIndex, 1);

  const badOverlap = stepRaft(fol, {
    type: 'rpc',
    message: {
      type: 'append_entries_request',
      from: 'n1',
      term: 3,
      leaderId: 'n1',
      leadershipGeneration: 1,
      rpcSeq: 3,
      checkWindowSeq: 1,
      readRoundId: 0,
      prevLogIndex: 1,
      prevLogTerm: 1,
      entries: [{ index: 2, term: 99, kind: 'noop' }, { index: 3, term: 2, kind: 'noop' }],
      leaderCommit: 0,
    },
  });
  assert.equal((sentMessages(badOverlap.effects)[0]!.message as AppendEntriesResponseMsg).success, false);

  const okOverlap = stepRaft(fol, {
    type: 'rpc',
    message: {
      type: 'append_entries_request',
      from: 'n1',
      term: 3,
      leaderId: 'n1',
      leadershipGeneration: 1,
      rpcSeq: 4,
      checkWindowSeq: 1,
      readRoundId: 0,
      prevLogIndex: 1,
      prevLogTerm: 1,
      entries: [{ index: 2, term: 2, kind: 'noop' }, { index: 3, term: 2, kind: 'noop' }],
      leaderCommit: 0,
    },
  });
  assert.equal((sentMessages(okOverlap.effects)[0]!.message as AppendEntriesResponseMsg).success, true);

  // prevLogIndex > lastLogIndex, prevLogTerm mismatch (hits firstIndexOfTerm), and index discontinuity
  const tooHigh = stepRaft(fol, {
    type: 'rpc',
    message: {
      type: 'append_entries_request',
      from: 'n1',
      term: 3,
      leaderId: 'n1',
      leadershipGeneration: 1,
      rpcSeq: 5,
      checkWindowSeq: 1,
      readRoundId: 0,
      prevLogIndex: 9,
      prevLogTerm: 3,
      entries: [],
      leaderCommit: 0,
    },
  });
  assert.equal((sentMessages(tooHigh.effects)[0]!.message as AppendEntriesResponseMsg).conflictIndex, 5);

  const termMismatch = stepRaft(fol, {
    type: 'rpc',
    message: {
      type: 'append_entries_request',
      from: 'n1',
      term: 3,
      leaderId: 'n1',
      leadershipGeneration: 1,
      rpcSeq: 6,
      checkWindowSeq: 1,
      readRoundId: 0,
      prevLogIndex: 4,
      prevLogTerm: 2,
      entries: [],
      leaderCommit: 0,
    },
  });
  const tmMsg = sentMessages(termMismatch.effects)[0]!.message as AppendEntriesResponseMsg;
  assert.equal(tmMsg.success, false);
  assert.equal(tmMsg.conflictTerm, 3);
  assert.equal(tmMsg.conflictIndex, 4);

  const badSeq = stepRaft(fol, {
    type: 'rpc',
    message: {
      type: 'append_entries_request',
      from: 'n1',
      term: 3,
      leaderId: 'n1',
      leadershipGeneration: 1,
      rpcSeq: 7,
      checkWindowSeq: 1,
      readRoundId: 0,
      prevLogIndex: 4,
      prevLogTerm: 3,
      entries: [{ index: 99, term: 3, kind: 'noop' }],
      leaderCommit: 0,
    },
  });
  assert.equal((sentMessages(badSeq.effects)[0]!.message as AppendEntriesResponseMsg).success, false);

  // Un-flushed positive AE response pruned when conflict truncation arrives before persist (B1)
  const unFlushed = stepRaft(fol, {
    type: 'rpc',
    message: {
      type: 'append_entries_request',
      from: 'n1',
      term: 3,
      leaderId: 'n1',
      leadershipGeneration: 1,
      rpcSeq: 8,
      checkWindowSeq: 1,
      readRoundId: 0,
      prevLogIndex: 4,
      prevLogTerm: 3,
      entries: [{ index: 5, term: 3, kind: 'noop' }],
      leaderCommit: 0,
    },
  });
  assert.equal(unFlushed.state.pendingMessages.length, 1);
  const pruned = stepRaft(unFlushed.state, {
    type: 'rpc',
    message: {
      type: 'append_entries_request',
      from: 'n3',
      term: 4,
      leaderId: 'n3',
      leadershipGeneration: 2,
      rpcSeq: 9,
      checkWindowSeq: 1,
      readRoundId: 0,
      prevLogIndex: 3,
      prevLogTerm: 2,
      entries: [{ index: 4, term: 4, kind: 'noop' }],
      leaderCommit: 0,
    },
  });
  // Old rpcSeq=8 positive AE response was pruned; only new rpcSeq=9 remains
  assert.equal(pruned.state.pendingMessages.length, 1);
  assert.equal((pruned.state.pendingMessages[0]!.message as AppendEntriesResponseMsg).rpcSeq, 9);

  // 3. InstallSnapshot error/edge paths + leader InstallSnapshotResponse multi-chunk & step-down
  const snapMeta: SnapshotMetadata = {
    lastIncludedIndex: 10,
    lastIncludedTerm: 4,
    lastIncludedConfig: THREE_CFG,
    totalBytes: 4,
    payloadSha256: 'c'.repeat(64),
  };
  // Stale-term InstallSnapshot rejected
  const staleSnap = stepRaft(fol, {
    type: 'rpc',
    message: {
      type: 'install_snapshot_request',
      from: 'n1',
      term: 1,
      leaderId: 'n1',
      leadershipGeneration: 1,
      transferId: 't-stale',
      checkWindowSeq: 1,
      metadata: snapMeta,
      offset: 0,
      data: new Uint8Array([1, 2]),
      done: false,
    },
  });
  assert.equal((sentMessages(staleSnap.effects)[0]!.message as { accepted: boolean }).accepted, false);

  // Same-term InstallSnapshot reverts PreCandidate to Follower; non-matching transferId rejected;
  // concurrent transfer at offset=0 aborts old transfer; wrong totalBytes aborts; bad SHA-256 aborts
  let pcCand = createRaftState({ nodeId: 'n2', currentTerm: 4, snapshotConfig: THREE_CFG, timing: TEST_TIMING, initialElectionTimeoutTicks: 5 });
  for (let i = 0; i < 5; i += 1) pcCand = stepRaft(pcCand, { type: 'tick' }).state;
  assert.equal(pcCand.role, 'pre_candidate');
  const sA = stepRaft(pcCand, {
    type: 'rpc',
    message: {
      type: 'install_snapshot_request',
      from: 'n1',
      term: 4,
      leaderId: 'n1',
      leadershipGeneration: 1,
      transferId: 'tx-A',
      checkWindowSeq: 1,
      metadata: snapMeta,
      offset: 0,
      data: new Uint8Array([1, 2]),
      done: false,
    },
  });
  assert.equal(sA.state.role, 'follower');
  // Non-matching transferId at offset > 0 rejected
  const wrongTx = stepRaft(sA.state, {
    type: 'rpc',
    message: {
      type: 'install_snapshot_request',
      from: 'n1',
      term: 4,
      leaderId: 'n1',
      leadershipGeneration: 1,
      transferId: 'tx-OTHER',
      checkWindowSeq: 1,
      metadata: snapMeta,
      offset: 2,
      data: new Uint8Array([3, 4]),
      done: true,
    },
  });
  assert.equal((sentMessages(wrongTx.effects)[0]!.message as { accepted: boolean }).accepted, false);
  // Concurrent transfer tx-B at offset=0 aborts tx-A; done=true with bad length aborts tx-B
  const sB = stepRaft(sA.state, {
    type: 'rpc',
    message: {
      type: 'install_snapshot_request',
      from: 'n1',
      term: 4,
      leaderId: 'n1',
      leadershipGeneration: 1,
      transferId: 'tx-B',
      checkWindowSeq: 1,
      metadata: snapMeta,
      offset: 0,
      data: new Uint8Array([1]),
      done: true,
    },
  });
  assert.ok(sB.effects.some((e) => e.type === 'abort_snapshot_stage' && e.transferId === 'tx-A'));
  assert.ok(sB.effects.some((e) => e.type === 'abort_snapshot_stage' && e.transferId === 'tx-B'));
  assert.equal(sB.state.incomingSnapshot, null);

  // Bad SHA-256 on snapshot_staged aborts cleanly
  const sC = stepRaft(sA.state, {
    type: 'rpc',
    message: {
      type: 'install_snapshot_request',
      from: 'n1',
      term: 4,
      leaderId: 'n1',
      leadershipGeneration: 1,
      transferId: 'tx-A',
      checkWindowSeq: 1,
      metadata: snapMeta,
      offset: 2,
      data: new Uint8Array([3, 4]),
      done: true,
    },
  });
  const badSha = stepRaft(sC.state, { type: 'snapshot_staged', transferId: 'tx-A', ok: true, payloadSha256: 'd'.repeat(64) });
  assert.ok(badSha.effects.some((e) => e.type === 'abort_snapshot_stage' && e.transferId === 'tx-A'));
  assert.equal((sentMessages(badSha.effects)[0]!.message as { accepted: boolean }).accepted, false);

  // Personal PC (allowVoting=false) rejects InstallSnapshot placing self into voters
  const pcNode = createRaftState({
    nodeId: 'n1',
    allowVoting: false,
    snapshotConfig: { voters: ['n2', 'n3', 'n4'], oldVoters: null, learners: ['n1'] },
    timing: TEST_TIMING,
  });
  const pcBadSnap = stepRaft(pcNode, {
    type: 'rpc',
    message: {
      type: 'install_snapshot_request',
      from: 'n2',
      term: 4,
      leaderId: 'n2',
      leadershipGeneration: 1,
      transferId: 'tx-pc',
      checkWindowSeq: 1,
      metadata: snapMeta, // puts n1 into voters!
      offset: 0,
      data: new Uint8Array([1, 2, 3, 4]),
      done: true,
    },
  });
  const pcBadSnapF = flushPersist(pcBadSnap.state, pcBadSnap.effects);
  assert.equal((sentMessages(pcBadSnapF.effects)[0]!.message as { accepted: boolean }).accepted, false);

  // 4. Leader InstallSnapshotResponse multi-chunk continuation, completion, superseded snapshot, and higher-term step-down
  const { nodes: snapNodes, deliverAll: snapDeliver } = electThreeNodeLeader('n1');
  let sl = snapNodes.get('n1')!;
  sl = stepRaft(sl, { type: 'applied', lastAppliedIndex: 1 }).state;
  const ls = stepRaft(sl, { type: 'take_local_snapshot', upToIndex: 1, totalBytes: 4, payloadSha256: 'e'.repeat(64) });
  sl = flushPersist(ls.state, ls.effects).state;
  // Add pc1 -> rewind to trigger snapshot transfer
  const addP = stepRaft(sl, { type: 'client_change_config', requestId: 'a1', nextVoters: ['n1', 'n2', 'n3'], nextLearners: ['pc1'] });
  const addPF = flushPersist(addP.state, addP.effects);
  sl = addPF.state;
  const pcAe = sentMessages(addPF.effects).find((m) => m.to === 'pc1')!.message as AppendEntriesRequestMsg;
  const startSnap = stepRaft(sl, {
    type: 'rpc',
    message: {
      type: 'append_entries_response',
      from: 'pc1',
      term: sl.currentTerm,
      leadershipGeneration: sl.leadershipGeneration,
      rpcSeq: pcAe.rpcSeq,
      checkWindowSeq: sl.checkWindowSeq,
      readRoundId: 0,
      success: false,
      matchIndex: 0,
      conflictTerm: 0,
      conflictIndex: 1,
    },
  });
  sl = startSnap.state;
  const txId = (startSnap.effects.find((e) => e.type === 'request_snapshot_chunk') as { transferId: string }).transferId;
  // Intermediate InstallSnapshotResponse requests next offset
  const midResp = stepRaft(sl, {
    type: 'rpc',
    message: {
      type: 'install_snapshot_response',
      from: 'pc1',
      term: sl.currentTerm,
      leadershipGeneration: sl.leadershipGeneration,
      transferId: txId,
      checkWindowSeq: sl.checkWindowSeq,
      accepted: true,
      nextOffset: 2,
      lastIncludedIndex: 0,
    },
  });
  assert.ok(midResp.effects.some((e) => e.type === 'request_snapshot_chunk' && e.offset === 2));
  // Final InstallSnapshotResponse completes transfer and resumes AppendEntries
  const finResp = stepRaft(midResp.state, {
    type: 'rpc',
    message: {
      type: 'install_snapshot_response',
      from: 'pc1',
      term: sl.currentTerm,
      leadershipGeneration: sl.leadershipGeneration,
      transferId: txId,
      checkWindowSeq: sl.checkWindowSeq,
      accepted: true,
      nextOffset: 4,
      lastIncludedIndex: 1,
    },
  });
  assert.equal(finResp.state.outgoingSnapshots.has('pc1'), false);
  assert.equal(finResp.state.matchIndex.get('pc1'), 1);
  // Higher-term AppendEntriesResponse & InstallSnapshotResponse step down leader
  const aeHi = stepRaft(finResp.state, {
    type: 'rpc',
    message: {
      type: 'append_entries_response',
      from: 'n2',
      term: finResp.state.currentTerm + 3,
      leadershipGeneration: 1,
      rpcSeq: 1,
      checkWindowSeq: 1,
      readRoundId: 0,
      success: false,
      matchIndex: 0,
      conflictTerm: 0,
      conflictIndex: 0,
    },
  });
  assert.equal(aeHi.state.role, 'follower');
  const snapHi = stepRaft(finResp.state, {
    type: 'rpc',
    message: {
      type: 'install_snapshot_response',
      from: 'n2',
      term: finResp.state.currentTerm + 3,
      leadershipGeneration: 1,
      transferId: 'any',
      checkWindowSeq: 1,
      accepted: false,
      nextOffset: 0,
      lastIncludedIndex: 0,
    },
  });
  assert.equal(snapHi.state.role, 'follower');

  // 5. Leader not-ready config rejection & inherited committed C_old,new auto-appending C_new on noop commit
  const jointCfg: ClusterConfig = { voters: ['n2', 'n3', 'n4'], oldVoters: ['n1', 'n2', 'n3'], learners: [] };
  let inhLeader = createRaftState({
    nodeId: 'n2',
    currentTerm: 2,
    snapshotConfig: THREE_CFG,
    log: [
      { index: 1, term: 2, kind: 'noop' },
      { index: 2, term: 2, kind: 'config', config: jointCfg },
    ],
    persistedLastApplied: 2,
    timing: TEST_TIMING,
    initialElectionTimeoutTicks: 5,
  });
  for (let i = 0; i < 5; i += 1) inhLeader = stepRaft(inhLeader, { type: 'tick' }).state;
  const pvI = stepRaft(inhLeader, { type: 'rpc', message: { type: 'pre_vote_response', from: 'n3', term: 3, preVoteRound: inhLeader.preVoteRound, granted: true } });
  inhLeader = flushPersist(pvI.state, pvI.effects).state;
  const rvI = stepRaft(inhLeader, { type: 'rpc', message: { type: 'request_vote_response', from: 'n3', term: 3, voteGranted: true } });
  const rvIF = flushPersist(rvI.state, rvI.effects);
  inhLeader = rvIF.state;
  assert.equal(inhLeader.role, 'leader');
  // Before noop commits, client_change_config is rejected with CLUSTER_NOT_READY
  assert.ok(stepRaft(inhLeader, { type: 'client_change_config', requestId: 'nr', nextVoters: ['n2', 'n3', 'n4'], nextLearners: [] })
    .effects.some((e) => e.type === 'reject_client' && e.errorCode === 'CLUSTER_NOT_READY'));
  // Once n3 acks term-3 noop at index 3, inherited committed C_old,new automatically appends C_new at index 4!
  const aeN3 = sentMessages(rvIF.effects).find((m) => m.to === 'n3')!.message as AppendEntriesRequestMsg;
  const ackN3 = stepRaft(inhLeader, {
    type: 'rpc',
    message: {
      type: 'append_entries_response',
      from: 'n3',
      term: 3,
      leadershipGeneration: inhLeader.leadershipGeneration,
      rpcSeq: aeN3.rpcSeq,
      checkWindowSeq: aeN3.checkWindowSeq,
      readRoundId: 0,
      success: true,
      matchIndex: 3,
      conflictTerm: 0,
      conflictIndex: 0,
    },
  });
  assert.equal(isJointConfig(ackN3.state.effectiveConfig), false);
  assert.equal(lastLogIndex(ackN3.state), 4);
  assert.deepEqual(ackN3.state.effectiveConfig.voters, ['n2', 'n3', 'n4']);

  // 6. adoptHigherTerm aborts active incomingSnapshot, and inFlightRpcs stays bounded <= 512
  const hiOnSnap = stepRaft(sA.state, {
    type: 'rpc',
    message: {
      type: 'append_entries_request',
      from: 'n3',
      term: 10,
      leaderId: 'n3',
      leadershipGeneration: 2,
      rpcSeq: 1,
      checkWindowSeq: 1,
      readRoundId: 0,
      prevLogIndex: 0,
      prevLogTerm: 0,
      entries: [],
      leaderCommit: 0,
    },
  });
  assert.ok(hiOnSnap.effects.some((e) => e.type === 'abort_snapshot_stage' && e.transferId === 'tx-A'));
  assert.equal(hiOnSnap.state.incomingSnapshot, null);

  let capLeader = electThreeNodeLeader('n1').nodes.get('n1')!;
  for (let i = 0; i < 300; i += 1) {
    // 2 heartbeats per tick; reset checkQuorum via n2 ack? Just send 600 client_read batches in 1 tick!
    capLeader = stepRaft(capLeader, { type: 'client_read', requestId: `cap-${String(i)}` }).state;
  }
  assert.ok(capLeader.inFlightRpcs.size <= 512);
  void snapDeliver;
});

