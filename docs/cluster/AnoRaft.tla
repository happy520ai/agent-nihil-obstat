-------------------------------- MODULE AnoRaft --------------------------------
\* Formal TLA+ specification for ANO-Raft (ADR-019).
\*
\* Derived from Diego Ongaro's official Raft TLA+ specification:
\*   https://github.com/ongardie/raft.tla
\*   Commit: 6ecbdbcf1bcde2910367cdfd67f31b0bae447ddd
\*   Copyright 2014 Diego Ongaro.
\*   Licensed under Creative Commons Attribution 4.0 International (CC BY 4.0):
\*   https://creativecommons.org/licenses/by/4.0/
\*
\* ANO-Raft extensions modeled per ADR-019:
\*   1. Unified Persistence Barrier & Truncation Watermark (B1, R2, CE-1, CE-7, CE-12):
\*      - Explicit durable vs volatile state (`dTerm`, `dVotedFor`, `dLog`,
\*        `dSnapIdx`, `dSnapTerm`, `dSnapCfg`, `dLastApplied`).
\*      - Hard ordering: `PersistHardState` strictly precedes `PersistLogAndSnapshot`.
\*      - Every outbound RPC and response requires `DurableSynced(i)` (`dTerm =
\*        currentTerm`, `dVotedFor = votedFor`, `dLog = log`, `dSnap* = snapshot*`),
\*        blocking duplicate AppendEntries before flush (CE-1) and blocking replies
\*        even when `matchIdx = 0` after truncation to 0 (R2/CE-7).
\*      - `DurableSelfMatchIndex(i)` derives directly from durable state and never
\*        retains a pre-truncation high-water mark (R2/CE-7).
\*      - Persistent `ApplyCommitted(i)` independently requires local WAL seal
\*        before advancing `lastApplied`/`dLastApplied` (Round-3 B1 / CE-12).
\*   2. Unified RPC Term Handling & Leadership-Generation Filtering (B2, CE-2):
\*      - Stale-term / stale-`leaderGen` responses are discarded; `BecomeLeader`
\*        increments `leaderGen`, resets replication state, and appends `NoopEntry`.
\*   3. Complete Pre-Vote & Formal Election Rules (R1, I1, I2, CE-6):
\*      - Pre-Vote (Ongaro PhD Dissertation §9.6) bound to `preVoteRound`; granted
\*        PreVote never triggers generic term bump; rejected PreVote returns true
\*        `currentTerm`.
\*      - Atomic `PreCandidate -> Candidate` transition on joint dual-majority,
\*        self-vote only when member of corresponding voter set, persist HardState
\*        before sending `RequestVote`.
\*      - `HandleRequestVoteResponse` tracks `votesResponded` vs `votesGranted`
\*        and counts ONLY `mvoteGranted = TRUE` toward `votesGranted`.
\*      - CheckQuorum step-down (Ongaro PhD Dissertation §6.2).
\*   4. ReadIndex Batch Sealing & Linearizable Read Invariant (B3, CE-3):
\*      - Heartbeat batch sealed atomically at dispatch with `(term, leaderGen,
\*        configIdx, readIndex, acked, globalCommitAtSeal)`; config changes or
\*        step-down invalidate in-flight batches.
\*   5. Two-Phase Joint Consensus Reconfiguration (I4, §3.6):
\*      - `C_old -> C_old,new -> C_new`, immediate `EffectiveConfig` switch on
\*        append, dual-majority quorum `IsQuorum`, removed-leader step-down after
\*        `C_new` commits, removed-server election without self-vote before `C_new`
\*        commits (Dissertation §4.2.2 / §4.3).
\*   6. Log Compaction, InstallSnapshot & Persistent State Machine `lastApplied`
\*      (B4, R4, CE-4, CE-9):
\*      - `Restart` restores `lastApplied = dLastApplied` and `commitIndex =
\*        Max({dSnapIdx, dLastApplied})`, maintaining `commitIndex >= lastApplied
\*        >= snapshotIndex`, and NEVER applies uncommitted local WAL entries.
\*      - `InstallSnapshot` rejects any snapshot with `lastIncludedIndex <=
\*        Max({snapshotIndex, commitIndex, lastApplied})`, retains matching log
\*        suffix, and reconstructs `EffectiveConfig` from `snapshotConfig` +
\*        retained log suffix.
\*   7. Strictly monotonic `commitIndex` on followers (tightening `raft.tla`).
\*
\* Network model (following Jin Li's PR #4 recommended in raft.tla/README.md):
\*   `messages` is a set of all sent messages; messages are never removed on
\*   receive, modeling arbitrary packet drop, duplication, and reordering.

EXTENDS Naturals, FiniteSets, Sequences, TLC

CONSTANTS Server
CONSTANTS InitialVoters
CONSTANTS TargetVoters
CONSTANTS Value

CONSTANTS Follower, PreCandidate, Candidate, Leader
CONSTANTS Nil
CONSTANTS CmdEntry, NoopEntry, ConfigEntry

CONSTANTS PreVoteRequest, PreVoteResponse,
          RequestVoteRequest, RequestVoteResponse,
          AppendEntriesRequest, AppendEntriesResponse,
          InstallSnapshotRequest, InstallSnapshotResponse

\* Model-checking bounds (configured per .cfg and reported verbatim).
CONSTANTS MaxTerm, MaxLogLen, MaxClientRequests, MaxConfigChanges,
          MaxSnapshots, MaxRestarts, MaxReadBatches, MaxStepDowns,
          MaxPreVoteRounds

----
\* Network (set of messages already released through persistence barriers)
VARIABLE messages

\* Per-server in-memory consensus state
VARIABLE currentTerm, state, votedFor
serverVars == <<currentTerm, state, votedFor>>

\* Per-server compacted log, snapshot metadata, commitIndex & persistent lastApplied (R4)
VARIABLE log, snapshotIndex, snapshotTerm, snapshotConfig, commitIndex, lastApplied
logVars == <<log, snapshotIndex, snapshotTerm, snapshotConfig, commitIndex, lastApplied>>

\* Per-server durable (fsynced) storage state (B1, R2, R4, CE-12)
VARIABLE dTerm, dVotedFor, dLog, dSnapIdx, dSnapTerm, dSnapCfg, dLastApplied
persistVars == <<dTerm, dVotedFor, dLog, dSnapIdx, dSnapTerm, dSnapCfg, dLastApplied>>

\* Pre-Vote & Candidate variables (R1, I1, I2)
VARIABLE preVoteRound, preVotesGranted, votesResponded, votesGranted
candidateVars == <<preVoteRound, preVotesGranted, votesResponded, votesGranted>>

\* Leader variables (B2, B3)
VARIABLE leaderGen, nextIndex, matchIndex, readBatches, nextReadRound
leaderVars == <<leaderGen, nextIndex, matchIndex, readBatches, nextReadRound>>

\* Model-checking counters (bounding finite exploration)
VARIABLE clientReqCount, configChangeCount, snapshotCount, restartCount,
         readBatchCount, stepDownCount
boundVars == <<clientReqCount, configChangeCount, snapshotCount, restartCount,
               readBatchCount, stepDownCount>>

\* Ghost / history variables used ONLY by invariants (never read by transitions)
VARIABLE fullLog, dFullLog, elections, committedHistory, completedReads
historyVars == <<fullLog, dFullLog, elections, committedHistory, completedReads>>

vars == <<messages, serverVars, logVars, persistVars, candidateVars,
          leaderVars, boundVars, historyVars>>

----
\* Helpers

Min(S) == CHOOSE x \in S : \A y \in S : x <= y
Max(S) == CHOOSE x \in S : \A y \in S : x >= y

InitialConfig == [voters |-> InitialVoters, oldVoters |-> {}]

IsMajority(S, M) == M /= {} /\ Cardinality(S \cap M) * 2 > Cardinality(M)

\* Joint consensus dual-majority quorum predicate (R1, §3.3, §3.6).
IsQuorum(S, cfg) ==
    IF cfg.oldVoters = {}
    THEN IsMajority(S, cfg.voters)
    ELSE IsMajority(S, cfg.oldVoters) /\ IsMajority(S, cfg.voters)

VotersOf(cfg) == cfg.voters \cup cfg.oldVoters

LastIndex(i) == snapshotIndex[i] + Len(log[i])
DurableLastIndex(i) == dSnapIdx[i] + Len(dLog[i])

TermAt(i, idx) ==
    IF idx = 0 THEN 0
    ELSE IF idx = snapshotIndex[i] THEN snapshotTerm[i]
    ELSE IF idx > snapshotIndex[i] /\ idx <= LastIndex(i)
         THEN log[i][idx - snapshotIndex[i]].term
    ELSE 0

LastTerm(i) == TermAt(i, LastIndex(i))

LogUpToDate(cLastTerm, cLastIdx, vLastTerm, vLastIdx) ==
    \/ cLastTerm > vLastTerm
    \/ (cLastTerm = vLastTerm /\ cLastIdx >= vLastIdx)

\* Pure function reconstructing effective configuration from snapshotConfig +
\* retained log suffix (enforces both B4 and I4).
ConfigPositions(xlog) == {k \in 1..Len(xlog) : xlog[k].kind = ConfigEntry}

EffectiveConfigIndexFrom(sIdx, xlog) ==
    LET pos == ConfigPositions(xlog)
    IN IF pos = {} THEN sIdx ELSE sIdx + Max(pos)

EffectiveConfigFrom(sCfg, xlog) ==
    LET pos == ConfigPositions(xlog)
    IN IF pos = {} THEN sCfg ELSE xlog[Max(pos)].cfg

EffectiveConfigIndex(i) == EffectiveConfigIndexFrom(snapshotIndex[i], log[i])
EffectiveConfig(i) == EffectiveConfigFrom(snapshotConfig[i], log[i])

ConfigUpTo(i, k) ==
    LET prefixLen == k - snapshotIndex[i]
        prefix == IF prefixLen <= 0 THEN <<>> ELSE SubSeq(log[i], 1, prefixLen)
    IN EffectiveConfigFrom(snapshotConfig[i], prefix)

\* Whether server i has committed an entry from its current term (ReadIndex §3.5).
CurrentTermCommitted(i) ==
    /\ commitIndex[i] > 0
    /\ TermAt(i, commitIndex[i]) = currentTerm[i]

\* Maximum commitIndex currently held by any server (ghost helper for ReadIndexSafety).
MaxGlobalCommit == Max({commitIndex[s] : s \in Server})

\* Whether server i is allowed to start an election (Dissertation §4.2.2 / ADR-019 §3.6).
CanStartElection(i) ==
    LET cfg == EffectiveConfig(i)
        cfgIdx == EffectiveConfigIndex(i)
    IN \/ i \in VotersOf(cfg)
       \/ commitIndex[i] < cfgIdx

\* Unified Persistence Barrier predicates (B1, R2, CE-1, CE-7, CE-12):
HardStatePersisted(i) ==
    /\ dTerm[i] = currentTerm[i]
    /\ dVotedFor[i] = votedFor[i]

LogAndSnapPersisted(i) ==
    /\ dLog[i] = log[i]
    /\ dSnapIdx[i] = snapshotIndex[i]
    /\ dSnapTerm[i] = snapshotTerm[i]
    /\ dSnapCfg[i] = snapshotConfig[i]

\* Full durability sync: HardState + Snapshot + current Log branch (including truncation to 0!).
DurableSynced(i) ==
    /\ HardStatePersisted(i)
    /\ LogAndSnapPersisted(i)

\* Leader's safe persisted self matchIndex (R2: never polluted by pre-truncation high-water mark).
DurableSelfMatchIndex(i) ==
    IF DurableSynced(i)
    THEN LastIndex(i)
    ELSE dSnapIdx[i]

Send(m) ==
    /\ m \notin messages
    /\ messages' = messages \cup {m}

SendAll(M) ==
    /\ M \ messages /= {}
    /\ messages' = messages \cup M

MaybeSend(m) ==
    IF m \in messages THEN UNCHANGED messages ELSE messages' = messages \cup {m}

NewCommittedEntries(oldCommit, newCommit, fLog, term) ==
    {[idx |-> k, entry |-> fLog[k], commitTerm |-> term] : k \in (oldCommit + 1)..newCommit}

----
\* Initial state

Init ==
    /\ messages          = {}
    /\ currentTerm       = [i \in Server |-> 1]
    /\ state             = [i \in Server |-> Follower]
    /\ votedFor          = [i \in Server |-> Nil]
    /\ log               = [i \in Server |-> <<>>]
    /\ snapshotIndex     = [i \in Server |-> 0]
    /\ snapshotTerm      = [i \in Server |-> 0]
    /\ snapshotConfig    = [i \in Server |-> InitialConfig]
    /\ commitIndex       = [i \in Server |-> 0]
    /\ lastApplied       = [i \in Server |-> 0]
    /\ dTerm             = [i \in Server |-> 1]
    /\ dVotedFor         = [i \in Server |-> Nil]
    /\ dLog              = [i \in Server |-> <<>>]
    /\ dSnapIdx          = [i \in Server |-> 0]
    /\ dSnapTerm         = [i \in Server |-> 0]
    /\ dSnapCfg          = [i \in Server |-> InitialConfig]
    /\ dLastApplied      = [i \in Server |-> 0]
    /\ preVoteRound      = [i \in Server |-> 0]
    /\ preVotesGranted   = [i \in Server |-> {}]
    /\ votesResponded    = [i \in Server |-> {}]
    /\ votesGranted      = [i \in Server |-> {}]
    /\ leaderGen         = [i \in Server |-> 0]
    /\ nextIndex         = [i \in Server |-> [j \in Server |-> 1]]
    /\ matchIndex        = [i \in Server |-> [j \in Server |-> 0]]
    /\ readBatches       = [i \in Server |-> {}]
    /\ nextReadRound     = [i \in Server |-> 1]
    /\ clientReqCount    = 0
    /\ configChangeCount = 0
    /\ snapshotCount     = 0
    /\ restartCount      = 0
    /\ readBatchCount    = 0
    /\ stepDownCount     = 0
    /\ fullLog           = [i \in Server |-> <<>>]
    /\ dFullLog          = [i \in Server |-> <<>>]
    /\ elections         = {}
    /\ committedHistory  = {}
    /\ completedReads    = {}

----
\* Explicit asynchronous persistence steps (B1, R2, B5+B6 hard ordering, CE-12 apply barrier)

PersistHardState(i) ==
    /\ ~HardStatePersisted(i)
    /\ dTerm'     = [dTerm EXCEPT ![i] = currentTerm[i]]
    /\ dVotedFor' = [dVotedFor EXCEPT ![i] = votedFor[i]]
    /\ UNCHANGED <<messages, serverVars, logVars,
                   dLog, dSnapIdx, dSnapTerm, dSnapCfg, dLastApplied,
                   candidateVars, leaderVars, boundVars, historyVars>>

PersistLogAndSnapshot(i) ==
    \* Hard ordering (ADR-019 §6.1/§6.3): HardState fsync strictly precedes WAL/Snapshot meta.
    /\ HardStatePersisted(i)
    /\ ~LogAndSnapPersisted(i)
    /\ dLog'         = [dLog EXCEPT ![i] = log[i]]
    /\ dSnapIdx'     = [dSnapIdx EXCEPT ![i] = snapshotIndex[i]]
    /\ dSnapTerm'    = [dSnapTerm EXCEPT ![i] = snapshotTerm[i]]
    /\ dSnapCfg'     = [dSnapCfg EXCEPT ![i] = snapshotConfig[i]]
    /\ dLastApplied' = [dLastApplied EXCEPT ![i] = Max({dLastApplied[i], snapshotIndex[i]})]
    /\ dFullLog'     = [dFullLog EXCEPT ![i] = fullLog[i]]
    \* R2: on branch flush (including truncation), matchIndex[self] reflects actual LastIndex(i) (never stale high-water).
    /\ matchIndex'   = IF state[i] = Leader
                       THEN [matchIndex EXCEPT ![i][i] = LastIndex(i)]
                       ELSE matchIndex
    /\ UNCHANGED <<messages, serverVars, logVars,
                   dTerm, dVotedFor,
                   candidateVars, leaderGen, nextIndex, readBatches, nextReadRound,
                   boundVars, fullLog, elections, committedHistory, completedReads>>

\* Persistent state machine application (Round-3 B1 / CE-12):
\* Strictly gated by DurableSynced(i) (local WAL seal precedes persistent apply!).
ApplyCommitted(i) ==
    /\ lastApplied[i] < commitIndex[i]
    /\ DurableSynced(i)
    /\ commitIndex[i] <= DurableLastIndex(i)
    /\ lastApplied'  = [lastApplied EXCEPT ![i] = commitIndex[i]]
    /\ dLastApplied' = [dLastApplied EXCEPT ![i] = commitIndex[i]]
    /\ UNCHANGED <<messages, serverVars,
                   log, snapshotIndex, snapshotTerm, snapshotConfig, commitIndex,
                   dTerm, dVotedFor, dLog, dSnapIdx, dSnapTerm, dSnapCfg,
                   candidateVars, leaderVars, boundVars, historyVars>>

----
\* Crash and restart (loses unpersisted state; maintains commitIndex >= lastApplied >= snapshotIndex: R4)

Restart(i) ==
    /\ restartCount < MaxRestarts
    /\ restartCount'    = restartCount + 1
    /\ state'           = [state EXCEPT ![i] = Follower]
    /\ currentTerm'     = [currentTerm EXCEPT ![i] = dTerm[i]]
    /\ votedFor'        = [votedFor EXCEPT ![i] = dVotedFor[i]]
    /\ log'             = [log EXCEPT ![i] = dLog[i]]
    /\ snapshotIndex'   = [snapshotIndex EXCEPT ![i] = dSnapIdx[i]]
    /\ snapshotTerm'    = [snapshotTerm EXCEPT ![i] = dSnapTerm[i]]
    /\ snapshotConfig'  = [snapshotConfig EXCEPT ![i] = dSnapCfg[i]]
    \* R4: persistent state machine preserves dLastApplied and sets commitIndex = Max({dSnapIdx, dLastApplied});
    \* NEVER applies uncommitted local WAL entries above commitIndex!
    /\ lastApplied'     = [lastApplied EXCEPT ![i] = dLastApplied[i]]
    /\ commitIndex'     = [commitIndex EXCEPT ![i] = Max({dSnapIdx[i], dLastApplied[i]})]
    /\ preVotesGranted' = [preVotesGranted EXCEPT ![i] = {}]
    /\ votesResponded'  = [votesResponded EXCEPT ![i] = {}]
    /\ votesGranted'    = [votesGranted EXCEPT ![i] = {}]
    /\ nextIndex'       = [nextIndex EXCEPT ![i] = [j \in Server |-> 1]]
    /\ matchIndex'      = [matchIndex EXCEPT ![i] = [j \in Server |-> 0]]
    /\ readBatches'     = [readBatches EXCEPT ![i] = {}]
    /\ fullLog'         = [fullLog EXCEPT ![i] = dFullLog[i]]
    /\ UNCHANGED <<messages, persistVars,
                   preVoteRound, leaderGen, nextReadRound,
                   clientReqCount, configChangeCount, snapshotCount, readBatchCount,
                   stepDownCount, dFullLog, elections, committedHistory, completedReads>>

----
\* Pre-Vote & Election transitions (R1, I1, I2, §3.3, §3.6)

\* Start Pre-Vote and broadcast PreVoteRequests atomically (does not mutate HardState or Log).
StartPreVote(i) ==
    /\ state[i] \in {Follower, PreCandidate, Candidate}
    /\ CanStartElection(i)
    /\ DurableSynced(i)
    /\ currentTerm[i] < MaxTerm
    /\ preVoteRound[i] < MaxPreVoteRounds
    /\ LET r == preVoteRound[i] + 1
           cfg == EffectiveConfig(i)
           selfVote == IF i \in VotersOf(cfg) THEN {i} ELSE {}
           msgs == {[mtype         |-> PreVoteRequest,
                     mterm         |-> currentTerm[i] + 1,
                     mpreVoteRound |-> r,
                     mlastLogTerm  |-> LastTerm(i),
                     mlastLogIndex |-> LastIndex(i),
                     msource       |-> i,
                     mdest         |-> j] : j \in VotersOf(cfg) \ {i}}
       IN /\ state'           = [state EXCEPT ![i] = PreCandidate]
          /\ preVoteRound'    = [preVoteRound EXCEPT ![i] = r]
          /\ preVotesGranted' = [preVotesGranted EXCEPT ![i] = selfVote]
          /\ votesResponded'  = [votesResponded EXCEPT ![i] = {}]
          /\ votesGranted'    = [votesGranted EXCEPT ![i] = {}]
          /\ messages'        = messages \cup msgs
    /\ UNCHANGED <<currentTerm, votedFor, logVars, persistVars,
                   leaderVars, boundVars, historyVars>>

\* Atomic PreCandidate -> Candidate transition on joint dual-majority (R1).
\* Increments term & self-votes in memory; SendRequestVotes waits for PersistHardState (B1).
StartElection(i) ==
    /\ state[i] = PreCandidate
    /\ currentTerm[i] < MaxTerm
    /\ LET cfg == EffectiveConfig(i)
           newTerm == currentTerm[i] + 1
           isVoter == i \in VotersOf(cfg)
       IN /\ IsQuorum(preVotesGranted[i], cfg)
          /\ state'          = [state EXCEPT ![i] = Candidate]
          /\ currentTerm'    = [currentTerm EXCEPT ![i] = newTerm]
          /\ votedFor'       = [votedFor EXCEPT ![i] = IF isVoter THEN i ELSE Nil]
          /\ votesResponded' = [votesResponded EXCEPT ![i] = IF isVoter THEN {i} ELSE {}]
          /\ votesGranted'   = [votesGranted EXCEPT ![i] = IF isVoter THEN {i} ELSE {}]
    /\ UNCHANGED <<messages, logVars, persistVars,
                   preVoteRound, preVotesGranted, leaderVars, boundVars, historyVars>>

SendRequestVotes(i) ==
    /\ state[i] = Candidate
    \* B1 + R2 barrier: self-vote, term, and any prior truncation MUST hit disk first.
    /\ DurableSynced(i)
    /\ LET targets == (VotersOf(EffectiveConfig(i)) \ {i}) \ votesResponded[i]
           msgs == {[mtype         |-> RequestVoteRequest,
                     mterm         |-> currentTerm[i],
                     mlastLogTerm  |-> LastTerm(i),
                     mlastLogIndex |-> LastIndex(i),
                     msource       |-> i,
                     mdest         |-> j] : j \in targets}
       IN SendAll(msgs)
    /\ UNCHANGED <<serverVars, logVars, persistVars, candidateVars,
                   leaderVars, boundVars, historyVars>>

\* Candidate wins election -> become Leader, reset replication state (B2, R2), append No-op (§3.4).
BecomeLeader(i) ==
    /\ state[i] = Candidate
    /\ DurableSynced(i)
    /\ LastIndex(i) < MaxLogLen
    /\ LET cfg == EffectiveConfig(i)
           oldLast == LastIndex(i)
           noop == [term |-> currentTerm[i], kind |-> NoopEntry, val |-> Nil, cfg |-> Nil]
           newLog == Append(log[i], noop)
           newFull == Append(fullLog[i], noop)
           selfMatch == DurableSelfMatchIndex(i)
       IN /\ IsQuorum(votesGranted[i], cfg)
          /\ state'       = [state EXCEPT ![i] = Leader]
          /\ leaderGen'   = [leaderGen EXCEPT ![i] = leaderGen[i] + 1]
          /\ log'         = [log EXCEPT ![i] = newLog]
          /\ fullLog'     = [fullLog EXCEPT ![i] = newFull]
          /\ nextIndex'   = [nextIndex EXCEPT ![i] = [j \in Server |-> oldLast + 1]]
          /\ matchIndex'  = [matchIndex EXCEPT ![i] = [j \in Server |-> IF j = i THEN selfMatch ELSE 0]]
          /\ readBatches' = [readBatches EXCEPT ![i] = {}]
          /\ elections'   = elections \cup
                              {[eterm    |-> currentTerm[i],
                                eleader  |-> i,
                                elogFull |-> fullLog[i],
                                evotes   |-> votesGranted[i]]}
    /\ UNCHANGED <<messages, currentTerm, votedFor,
                   snapshotIndex, snapshotTerm, snapshotConfig, commitIndex, lastApplied,
                   persistVars, candidateVars, nextReadRound, boundVars,
                   dFullLog, committedHistory, completedReads>>

\* CheckQuorum step-down (Ongaro Dissertation §6.2).
CheckQuorumStepDown(i) ==
    /\ state[i] = Leader
    /\ stepDownCount < MaxStepDowns
    /\ stepDownCount' = stepDownCount + 1
    /\ state'         = [state EXCEPT ![i] = Follower]
    /\ readBatches'   = [readBatches EXCEPT ![i] = {}]
    /\ UNCHANGED <<messages, currentTerm, votedFor, logVars, persistVars,
                   candidateVars, leaderGen, nextIndex, matchIndex, nextReadRound,
                   clientReqCount, configChangeCount, snapshotCount, restartCount,
                   readBatchCount, historyVars>>

----
\* Client request, Joint Consensus reconfiguration & Commit advancement

ClientRequest(i, v) ==
    /\ state[i] = Leader
    /\ clientReqCount < MaxClientRequests
    /\ LastIndex(i) < MaxLogLen
    /\ LET entry == [term |-> currentTerm[i], kind |-> CmdEntry, val |-> v, cfg |-> Nil]
       IN /\ log'            = [log EXCEPT ![i] = Append(log[i], entry)]
          /\ fullLog'        = [fullLog EXCEPT ![i] = Append(fullLog[i], entry)]
          /\ clientReqCount' = clientReqCount + 1
    /\ UNCHANGED <<messages, serverVars,
                   snapshotIndex, snapshotTerm, snapshotConfig, commitIndex, lastApplied,
                   persistVars, candidateVars, leaderVars,
                   configChangeCount, snapshotCount, restartCount, readBatchCount,
                   stepDownCount, dFullLog, elections, committedHistory, completedReads>>

\* Phase 1 of Joint Consensus: append C_old,new; EffectiveConfig switches immediately (I4).
ProposeJointConfig(i) ==
    /\ state[i] = Leader
    /\ configChangeCount < MaxConfigChanges
    /\ InitialVoters /= TargetVoters
    /\ LastIndex(i) < MaxLogLen
    /\ LET cfg == EffectiveConfig(i)
           cfgIdx == EffectiveConfigIndex(i)
       IN /\ cfg.oldVoters = {}
          /\ cfg.voters = InitialVoters
          /\ commitIndex[i] >= cfgIdx
          /\ LET jointCfg == [voters |-> TargetVoters, oldVoters |-> cfg.voters]
                 entry == [term |-> currentTerm[i], kind |-> ConfigEntry, val |-> Nil, cfg |-> jointCfg]
             IN /\ log'               = [log EXCEPT ![i] = Append(log[i], entry)]
                /\ fullLog'           = [fullLog EXCEPT ![i] = Append(fullLog[i], entry)]
                /\ configChangeCount' = configChangeCount + 1
                \* Config change invalidates in-flight ReadIndex batches (B3).
                /\ readBatches'       = [readBatches EXCEPT ![i] = {}]
    /\ UNCHANGED <<messages, serverVars,
                   snapshotIndex, snapshotTerm, snapshotConfig, commitIndex, lastApplied,
                   persistVars, candidateVars, leaderGen, nextIndex, matchIndex, nextReadRound,
                   clientReqCount, snapshotCount, restartCount, readBatchCount, stepDownCount,
                   dFullLog, elections, committedHistory, completedReads>>

\* Phase 2 of Joint Consensus: once C_old,new commits, append C_new automatically (§3.6).
AppendNewConfig(i) ==
    /\ state[i] = Leader
    /\ LastIndex(i) < MaxLogLen
    /\ LET cfg == EffectiveConfig(i)
           cfgIdx == EffectiveConfigIndex(i)
       IN /\ cfg.oldVoters /= {}
          /\ commitIndex[i] >= cfgIdx
          /\ LET finalCfg == [voters |-> cfg.voters, oldVoters |-> {}]
                 entry == [term |-> currentTerm[i], kind |-> ConfigEntry, val |-> Nil, cfg |-> finalCfg]
             IN /\ log'         = [log EXCEPT ![i] = Append(log[i], entry)]
                /\ fullLog'     = [fullLog EXCEPT ![i] = Append(fullLog[i], entry)]
                \* Config change invalidates in-flight ReadIndex batches (B3).
                /\ readBatches' = [readBatches EXCEPT ![i] = {}]
    /\ UNCHANGED <<messages, serverVars,
                   snapshotIndex, snapshotTerm, snapshotConfig, commitIndex, lastApplied,
                   persistVars, candidateVars, leaderGen, nextIndex, matchIndex, nextReadRound,
                   boundVars, dFullLog, elections, committedHistory, completedReads>>

\* Leader advances commitIndex strictly under currentTerm & EffectiveConfig (I4, §5.4.2).
AdvanceCommitIndex(i) ==
    /\ state[i] = Leader
    /\ LET cfg == EffectiveConfig(i)
           cfgIdx == EffectiveConfigIndex(i)
           Agree(idx) == {k \in VotersOf(cfg) : matchIndex[i][k] >= idx}
           agreeIdxs == {idx \in (commitIndex[i] + 1)..LastIndex(i) :
                            /\ TermAt(i, idx) = currentTerm[i]
                            /\ IsQuorum(Agree(idx), cfg)}
       IN /\ agreeIdxs /= {}
          /\ LET newCommit == Max(agreeIdxs)
                 removedSelf == /\ cfg.oldVoters = {}
                                /\ i \notin cfg.voters
                                /\ newCommit >= cfgIdx
             IN /\ commitIndex'      = [commitIndex EXCEPT ![i] = newCommit]
                /\ committedHistory' = committedHistory \cup
                                       NewCommittedEntries(commitIndex[i], newCommit, fullLog[i], currentTerm[i])
                /\ state'            = IF removedSelf THEN [state EXCEPT ![i] = Follower] ELSE state
                /\ readBatches'      = IF removedSelf THEN [readBatches EXCEPT ![i] = {}] ELSE readBatches
    /\ UNCHANGED <<messages, currentTerm, votedFor,
                   log, snapshotIndex, snapshotTerm, snapshotConfig, lastApplied,
                   persistVars, candidateVars, leaderGen, nextIndex, matchIndex, nextReadRound,
                   boundVars, fullLog, dFullLog, elections, completedReads>>

----
\* ReadIndex batch sealing & completion (B3)

SealReadBatch(i) ==
    /\ state[i] = Leader
    /\ CurrentTermCommitted(i)
    /\ readBatchCount < MaxReadBatches
    /\ DurableSynced(i)
    /\ LET r == nextReadRound[i]
           cfg == EffectiveConfig(i)
           cfgIdx == EffectiveConfigIndex(i)
           selfAck == IF i \in VotersOf(cfg) THEN {i} ELSE {}
           batch == [roundId            |-> r,
                     term               |-> currentTerm[i],
                     leaderGen          |-> leaderGen[i],
                     configIdx          |-> cfgIdx,
                     readIndex          |-> commitIndex[i],
                     acked              |-> selfAck,
                     globalCommitAtSeal |-> MaxGlobalCommit]
           msgs == {[mtype         |-> AppendEntriesRequest,
                     mterm         |-> currentTerm[i],
                     mleaderGen    |-> leaderGen[i],
                     mreadRound    |-> r,
                     mprevLogIndex |-> 0,
                     mprevLogTerm  |-> 0,
                     mentries      |-> <<>>,
                     mcommitIndex  |-> 0,
                     msource       |-> i,
                     mdest         |-> j] : j \in VotersOf(cfg) \ {i}}
       IN /\ readBatches'    = [readBatches EXCEPT ![i] = readBatches[i] \cup {batch}]
          /\ nextReadRound'  = [nextReadRound EXCEPT ![i] = r + 1]
          /\ readBatchCount' = readBatchCount + 1
          /\ messages'       = messages \cup msgs
    /\ UNCHANGED <<serverVars, logVars, persistVars, candidateVars,
                   leaderGen, nextIndex, matchIndex,
                   clientReqCount, configChangeCount, snapshotCount, restartCount,
                   stepDownCount, historyVars>>

CompleteReadBatch(i, b) ==
    /\ state[i] = Leader
    /\ b \in readBatches[i]
    /\ b.term = currentTerm[i]
    /\ b.leaderGen = leaderGen[i]
    /\ b.configIdx = EffectiveConfigIndex(i)
    /\ IsQuorum(b.acked, EffectiveConfig(i))
    /\ readBatches'    = [readBatches EXCEPT ![i] = readBatches[i] \ {b}]
    /\ completedReads' = completedReads \cup
                         {[leader |-> i, term |-> b.term, readIndex |-> b.readIndex,
                           globalCommitAtSeal |-> b.globalCommitAtSeal]}
    /\ UNCHANGED <<messages, serverVars, logVars, persistVars, candidateVars,
                   leaderGen, nextIndex, matchIndex, nextReadRound,
                   boundVars, fullLog, dFullLog, elections, committedHistory>>

----
\* Log replication & Snapshots (B4, R4, §3.4, §3.7)

SendAppendEntries(i, j) ==
    /\ i /= j
    /\ state[i] = Leader
    /\ HardStatePersisted(i)
    /\ nextIndex[i][j] > snapshotIndex[i]
    /\ LET prevIdx == nextIndex[i][j] - 1
           prevTerm == TermAt(i, prevIdx)
           lastEntry == Min({LastIndex(i), nextIndex[i][j]})
           relStart == nextIndex[i][j] - snapshotIndex[i]
           relEnd   == lastEntry - snapshotIndex[i]
           entries  == IF nextIndex[i][j] <= lastEntry
                       THEN SubSeq(log[i], relStart, relEnd)
                       ELSE <<>>
       IN /\ (entries /= <<>> \/ commitIndex[i] > 0)
          /\ Send([mtype         |-> AppendEntriesRequest,
                mterm         |-> currentTerm[i],
                mleaderGen    |-> leaderGen[i],
                mreadRound    |-> 0,
                mprevLogIndex |-> prevIdx,
                mprevLogTerm  |-> prevTerm,
                mentries      |-> entries,
                mcommitIndex  |-> Min({commitIndex[i], lastEntry}),
                msource       |-> i,
                mdest         |-> j])
    /\ UNCHANGED <<serverVars, logVars, persistVars, candidateVars,
                   leaderVars, boundVars, historyVars>>

\* Local snapshot compaction at any applied index k <= lastApplied[i] <= commitIndex[i].
TakeSnapshot(i, k) ==
    /\ snapshotCount < MaxSnapshots
    /\ k > snapshotIndex[i]
    /\ k <= lastApplied[i]
    /\ k <= LastIndex(i)
    /\ LET newTerm == TermAt(i, k)
           newCfg  == ConfigUpTo(i, k)
           suffixStart == k - snapshotIndex[i] + 1
           newLog == IF suffixStart <= Len(log[i])
                     THEN SubSeq(log[i], suffixStart, Len(log[i]))
                     ELSE <<>>
       IN /\ snapshotIndex'  = [snapshotIndex EXCEPT ![i] = k]
          /\ snapshotTerm'   = [snapshotTerm EXCEPT ![i] = newTerm]
          /\ snapshotConfig' = [snapshotConfig EXCEPT ![i] = newCfg]
          /\ log'            = [log EXCEPT ![i] = newLog]
          /\ snapshotCount'  = snapshotCount + 1
    /\ UNCHANGED <<messages, serverVars, commitIndex, lastApplied, persistVars,
                   candidateVars, leaderVars,
                   clientReqCount, configChangeCount, restartCount, readBatchCount,
                   stepDownCount, historyVars>>

SendInstallSnapshot(i, j) ==
    /\ i /= j
    /\ state[i] = Leader
    /\ DurableSynced(i)
    /\ snapshotIndex[i] > 0
    /\ nextIndex[i][j] <= snapshotIndex[i]
    /\ Send([mtype              |-> InstallSnapshotRequest,
             mterm              |-> currentTerm[i],
             mleaderGen         |-> leaderGen[i],
             mlastIncludedIndex |-> snapshotIndex[i],
             mlastIncludedTerm  |-> snapshotTerm[i],
             mlastIncludedCfg   |-> snapshotConfig[i],
             mghostPrefix       |-> SubSeq(fullLog[i], 1, snapshotIndex[i]),
             msource            |-> i,
             mdest              |-> j])
    /\ UNCHANGED <<serverVars, logVars, persistVars, candidateVars,
                   leaderVars, boundVars, historyVars>>

----
\* Message Handlers (Unified RPC rules B1, B2, B3, B4, R1, R2, R4, I1, I2)

\* Generic step-down on higher term for all non-PreVote RPCs (B2).
UpdateTerm(i, m) ==
    /\ m.mtype \notin {PreVoteRequest, PreVoteResponse}
    /\ m.mterm > currentTerm[i]
    /\ currentTerm'     = [currentTerm EXCEPT ![i] = m.mterm]
    /\ state'           = [state EXCEPT ![i] = Follower]
    /\ votedFor'        = [votedFor EXCEPT ![i] = Nil]
    /\ preVotesGranted' = [preVotesGranted EXCEPT ![i] = {}]
    /\ votesResponded'  = [votesResponded EXCEPT ![i] = {}]
    /\ votesGranted'    = [votesGranted EXCEPT ![i] = {}]
    /\ readBatches'     = [readBatches EXCEPT ![i] = {}]
    /\ UNCHANGED <<messages, logVars, persistVars,
                   preVoteRound, leaderGen, nextIndex, matchIndex, nextReadRound,
                   boundVars, historyVars>>

HandlePreVoteRequest(i, j, m) ==
    /\ DurableSynced(i)
    /\ LET logOk == LogUpToDate(m.mlastLogTerm, m.mlastLogIndex, LastTerm(i), LastIndex(i))
           termOk == \/ m.mterm > currentTerm[i]
                     \/ (m.mterm = currentTerm[i] /\ state[i] = Follower /\ votedFor[i] \in {Nil, j})
           grant == termOk /\ logOk
           respTerm == IF grant THEN m.mterm ELSE currentTerm[i]
       IN Send([mtype         |-> PreVoteResponse,
                mterm         |-> respTerm,
                mpreVoteRound |-> m.mpreVoteRound,
                mvoteGranted  |-> grant,
                msource       |-> i,
                mdest         |-> j])
    /\ UNCHANGED <<serverVars, logVars, persistVars, candidateVars,
                   leaderVars, boundVars, historyVars>>

HandlePreVoteResponse(i, j, m) ==
    /\ state[i] = PreCandidate
    /\ m.mpreVoteRound = preVoteRound[i]
    /\ \/ /\ m.mvoteGranted
          /\ m.mterm = currentTerm[i] + 1
          /\ j \in VotersOf(EffectiveConfig(i))
          /\ j \notin preVotesGranted[i]
          /\ preVotesGranted' = [preVotesGranted EXCEPT ![i] = preVotesGranted[i] \cup {j}]
          /\ UNCHANGED <<serverVars, votesResponded, votesGranted, readBatches>>
       \/ /\ ~m.mvoteGranted
          /\ m.mterm > currentTerm[i]
          /\ currentTerm'     = [currentTerm EXCEPT ![i] = m.mterm]
          /\ state'           = [state EXCEPT ![i] = Follower]
          /\ votedFor'        = [votedFor EXCEPT ![i] = Nil]
          /\ preVotesGranted' = [preVotesGranted EXCEPT ![i] = {}]
          /\ votesResponded'  = [votesResponded EXCEPT ![i] = {}]
          /\ votesGranted'    = [votesGranted EXCEPT ![i] = {}]
          /\ readBatches'     = [readBatches EXCEPT ![i] = {}]
    /\ UNCHANGED <<messages, logVars, persistVars,
                   preVoteRound, leaderGen, nextIndex, matchIndex, nextReadRound,
                   boundVars, historyVars>>

\* Two-step vote handling: record vote in memory (crashable), reply ONLY after DurableSynced (B1, R2).
HandleRequestVoteRequest(i, j, m) ==
    /\ m.mterm <= currentTerm[i]
    /\ LET logOk == LogUpToDate(m.mlastLogTerm, m.mlastLogIndex, LastTerm(i), LastIndex(i))
           canGrant == /\ m.mterm = currentTerm[i]
                       /\ logOk
                       /\ votedFor[i] \in {Nil, j}
       IN \/ /\ canGrant
             /\ votedFor[i] = Nil
             /\ votedFor' = [votedFor EXCEPT ![i] = j]
             /\ UNCHANGED <<messages, currentTerm, state, logVars, persistVars,
                            candidateVars, leaderVars, boundVars, historyVars>>
          \/ /\ DurableSynced(i)
             /\ (~canGrant \/ votedFor[i] = j)
             /\ Send([mtype        |-> RequestVoteResponse,
                      mterm        |-> currentTerm[i],
                      mvoteGranted |-> (canGrant /\ votedFor[i] = j),
                      msource      |-> i,
                      mdest        |-> j])
             /\ UNCHANGED <<serverVars, logVars, persistVars,
                            candidateVars, leaderVars, boundVars, historyVars>>

\* R1: explicitly track votesResponded and add to votesGranted ONLY when mvoteGranted = TRUE.
HandleRequestVoteResponse(i, j, m) ==
    /\ state[i] = Candidate
    /\ m.mterm = currentTerm[i]
    /\ j \in VotersOf(EffectiveConfig(i))
    /\ j \notin votesResponded[i]
    /\ votesResponded' = [votesResponded EXCEPT ![i] = votesResponded[i] \cup {j}]
    /\ votesGranted'   = IF m.mvoteGranted
                         THEN [votesGranted EXCEPT ![i] = votesGranted[i] \cup {j}]
                         ELSE votesGranted
    /\ UNCHANGED <<messages, serverVars, logVars, persistVars,
                   preVoteRound, preVotesGranted, leaderVars, boundVars, historyVars>>

HandleAppendEntriesRequest(i, j, m) ==
    /\ m.mterm <= currentTerm[i]
    /\ LET logOk == \/ m.mprevLogIndex = 0
                    \/ (m.mprevLogIndex = snapshotIndex[i] /\ m.mprevLogTerm = snapshotTerm[i])
                    \/ /\ m.mprevLogIndex > snapshotIndex[i]
                       /\ m.mprevLogIndex <= LastIndex(i)
                       /\ TermAt(i, m.mprevLogIndex) = m.mprevLogTerm
       IN \/ \* Reject -> requires DurableSynced(i) even when matchIdx = 0 (B1, R2).
             /\ DurableSynced(i)
             /\ \/ m.mterm < currentTerm[i]
                \/ (m.mterm = currentTerm[i] /\ state[i] = Follower /\ ~logOk)
             /\ Send([mtype       |-> AppendEntriesResponse,
                      mterm       |-> currentTerm[i],
                      mleaderGen  |-> m.mleaderGen,
                      mreadRound  |-> m.mreadRound,
                      msuccess    |-> FALSE,
                      mmatchIndex |-> 0,
                      msource     |-> i,
                      mdest       |-> j])
             /\ UNCHANGED <<serverVars, logVars, persistVars,
                            candidateVars, leaderVars, boundVars, historyVars>>
          \/ \* Same-term valid leader arrives at PreCandidate or Candidate -> revert to Follower (I2).
             /\ m.mterm = currentTerm[i]
             /\ state[i] \in {PreCandidate, Candidate}
             /\ state'           = [state EXCEPT ![i] = Follower]
             /\ preVotesGranted' = [preVotesGranted EXCEPT ![i] = {}]
             /\ votesResponded'  = [votesResponded EXCEPT ![i] = {}]
             /\ votesGranted'    = [votesGranted EXCEPT ![i] = {}]
             /\ UNCHANGED <<messages, currentTerm, votedFor, logVars, persistVars,
                            preVoteRound, leaderVars, boundVars, historyVars>>
          \/ \* Accept on Follower with matching prevLogIndex/prevLogTerm.
             /\ m.mterm = currentTerm[i]
             /\ state[i] = Follower
             /\ logOk
             /\ LET nextIdx == m.mprevLogIndex + 1
                    hasEntry == m.mentries /= <<>>
                    alreadyMatches ==
                        \/ ~hasEntry
                        \/ (hasEntry /\ nextIdx <= LastIndex(i) /\ TermAt(i, nextIdx) = m.mentries[1].term)
                    conflict ==
                        hasEntry /\ nextIdx <= LastIndex(i) /\ TermAt(i, nextIdx) /= m.mentries[1].term
                    canAppend ==
                        hasEntry /\ LastIndex(i) = m.mprevLogIndex
                IN \/ \* Case 1: Already matches -> NEVER truncate suffix, monotonic commitIndex,
                      \* require DurableSynced(i) before replying (CE-1 / B1 / R2!).
                      /\ alreadyMatches
                      /\ LET matchIdx == m.mprevLogIndex + Len(m.mentries)
                             newCommit == Max({commitIndex[i], Min({m.mcommitIndex, matchIdx})})
                             resp == [mtype       |-> AppendEntriesResponse,
                                      mterm       |-> currentTerm[i],
                                      mleaderGen  |-> m.mleaderGen,
                                      mreadRound  |-> m.mreadRound,
                                      msuccess    |-> TRUE,
                                      mmatchIndex |-> matchIdx,
                                      msource     |-> i,
                                      mdest       |-> j]
                         IN /\ DurableSynced(i)
                            /\ (newCommit > commitIndex[i] \/ resp \notin messages)
                            /\ commitIndex'      = [commitIndex EXCEPT ![i] = newCommit]
                            /\ committedHistory' = IF newCommit > commitIndex[i]
                                                   THEN committedHistory \cup
                                                        NewCommittedEntries(commitIndex[i], newCommit, fullLog[i], currentTerm[i])
                                                   ELSE committedHistory
                            /\ MaybeSend(resp)
                      /\ UNCHANGED <<serverVars, log, snapshotIndex, snapshotTerm, snapshotConfig, lastApplied,
                                     persistVars, candidateVars, leaderVars, boundVars,
                                     fullLog, dFullLog, elections, completedReads>>
                   \/ \* Case 2: Conflict at nextIdx -> truncate suffix & append in memory (crashable!).
                      /\ conflict
                      /\ nextIdx > snapshotIndex[i]
                      /\ nextIdx <= MaxLogLen
                      /\ LET keepLen == m.mprevLogIndex - snapshotIndex[i]
                             baseLog == IF keepLen = 0 THEN <<>> ELSE SubSeq(log[i], 1, keepLen)
                             baseFull == IF m.mprevLogIndex = 0 THEN <<>> ELSE SubSeq(fullLog[i], 1, m.mprevLogIndex)
                         IN /\ log'     = [log EXCEPT ![i] = Append(baseLog, m.mentries[1])]
                            /\ fullLog' = [fullLog EXCEPT ![i] = Append(baseFull, m.mentries[1])]
                      /\ UNCHANGED <<messages, serverVars,
                                     snapshotIndex, snapshotTerm, snapshotConfig, commitIndex, lastApplied,
                                     persistVars, candidateVars, leaderVars, boundVars,
                                     dFullLog, elections, committedHistory, completedReads>>
                   \/ \* Case 3: No conflict, append entry in memory (crashable before PersistLogAndSnapshot!).
                      /\ canAppend
                      /\ LastIndex(i) < MaxLogLen
                      /\ LET newLog == Append(log[i], m.mentries[1])
                             newFull == Append(fullLog[i], m.mentries[1])
                             \* Follower may advance in-memory commitIndex before WAL seal;
                             \* CE-12 guarantees ApplyCommitted waits for DurableSynced(i)!
                             newCommit == Max({commitIndex[i], Min({m.mcommitIndex, nextIdx})})
                         IN /\ log'              = [log EXCEPT ![i] = newLog]
                            /\ fullLog'          = [fullLog EXCEPT ![i] = newFull]
                            /\ commitIndex'      = [commitIndex EXCEPT ![i] = newCommit]
                            /\ committedHistory' = IF newCommit > commitIndex[i]
                                                   THEN committedHistory \cup
                                                        NewCommittedEntries(commitIndex[i], newCommit, newFull, currentTerm[i])
                                                   ELSE committedHistory
                      /\ UNCHANGED <<messages, serverVars,
                                     snapshotIndex, snapshotTerm, snapshotConfig, lastApplied,
                                     persistVars, candidateVars, leaderVars, boundVars,
                                     dFullLog, elections, completedReads>>

HandleAppendEntriesResponse(i, j, m) ==
    /\ state[i] = Leader
    /\ m.mterm = currentTerm[i]
    /\ m.mleaderGen = leaderGen[i]
    /\ \/ /\ m.msuccess
          /\ LET newNext == Max({nextIndex[i][j], m.mmatchIndex + 1})
                 newMatch == Max({matchIndex[i][j], m.mmatchIndex})
                 newReads == {IF m.mreadRound > 0
                                 /\ b.roundId = m.mreadRound
                                 /\ b.term = currentTerm[i]
                                 /\ b.leaderGen = leaderGen[i]
                                 /\ b.configIdx = EffectiveConfigIndex(i)
                                 /\ j \in VotersOf(EffectiveConfig(i))
                              THEN [b EXCEPT !.acked = b.acked \cup {j}]
                              ELSE b : b \in readBatches[i]}
             IN /\ (newNext /= nextIndex[i][j] \/ newMatch /= matchIndex[i][j] \/ newReads /= readBatches[i])
                /\ nextIndex'   = [nextIndex EXCEPT ![i][j] = newNext]
                /\ matchIndex'  = [matchIndex EXCEPT ![i][j] = newMatch]
                /\ readBatches' = [readBatches EXCEPT ![i] = newReads]
       \/ /\ ~m.msuccess
          /\ LET newNext == Max({matchIndex[i][j] + 1, nextIndex[i][j] - 1})
             IN /\ newNext /= nextIndex[i][j]
                /\ nextIndex' = [nextIndex EXCEPT ![i][j] = newNext]
          /\ UNCHANGED <<matchIndex, readBatches>>
    /\ UNCHANGED <<messages, serverVars, logVars, persistVars, candidateVars,
                   leaderGen, nextReadRound, boundVars, historyVars>>

\* InstallSnapshot with R4 no-regression guard (including lastApplied!), retained-suffix & config rebuild (B4).
HandleInstallSnapshotRequest(i, j, m) ==
    /\ m.mterm <= currentTerm[i]
    /\ \/ \* Stale term -> reject (gated by DurableSynced).
          /\ m.mterm < currentTerm[i]
          /\ DurableSynced(i)
          /\ Send([mtype              |-> InstallSnapshotResponse,
                   mterm              |-> currentTerm[i],
                   mleaderGen         |-> m.mleaderGen,
                   maccepted          |-> FALSE,
                   mlastIncludedIndex |-> snapshotIndex[i],
                   msource            |-> i,
                   mdest              |-> j])
          /\ UNCHANGED <<serverVars, logVars, persistVars,
                         candidateVars, leaderVars, boundVars, historyVars>>
       \/ \* Same-term valid leader arrives at PreCandidate/Candidate -> revert to Follower (I2).
          /\ m.mterm = currentTerm[i]
          /\ state[i] \in {PreCandidate, Candidate}
          /\ state'           = [state EXCEPT ![i] = Follower]
          /\ preVotesGranted' = [preVotesGranted EXCEPT ![i] = {}]
          /\ votesResponded'  = [votesResponded EXCEPT ![i] = {}]
          /\ votesGranted'    = [votesGranted EXCEPT ![i] = {}]
          /\ UNCHANGED <<messages, currentTerm, votedFor, logVars, persistVars,
                         preVoteRound, leaderVars, boundVars, historyVars>>
       \/ \* Ignore stale/regressive snapshot (lastIncludedIndex <= snapshotIndex, commitIndex, OR lastApplied: R4).
          /\ m.mterm = currentTerm[i]
          /\ state[i] = Follower
          /\ m.mlastIncludedIndex <= Max({snapshotIndex[i], commitIndex[i], lastApplied[i]})
          /\ DurableSynced(i)
          /\ Send([mtype              |-> InstallSnapshotResponse,
                   mterm              |-> currentTerm[i],
                   mleaderGen         |-> m.mleaderGen,
                   maccepted          |-> TRUE,
                   mlastIncludedIndex |-> Max({snapshotIndex[i], commitIndex[i], lastApplied[i]}),
                   msource            |-> i,
                   mdest              |-> j])
          /\ UNCHANGED <<serverVars, logVars, persistVars,
                         candidateVars, leaderVars, boundVars, historyVars>>
       \/ \* Install newer snapshot strictly advancing snapshotIndex, commitIndex & lastApplied;
          \* retains matching suffix so EffectiveConfig rebuilds automatically (B4, R4).
          /\ m.mterm = currentTerm[i]
          /\ state[i] = Follower
          /\ m.mlastIncludedIndex > Max({snapshotIndex[i], commitIndex[i], lastApplied[i]})
          /\ LET sIdx == m.mlastIncludedIndex
                 sTerm == m.mlastIncludedTerm
                 hasMatch == sIdx <= LastIndex(i) /\ TermAt(i, sIdx) = sTerm
                 relStart == sIdx - snapshotIndex[i] + 1
                 newLog == IF hasMatch /\ relStart <= Len(log[i])
                           THEN SubSeq(log[i], relStart, Len(log[i]))
                           ELSE <<>>
                 newFull == IF hasMatch /\ relStart <= Len(log[i])
                            THEN m.mghostPrefix \o newLog
                            ELSE m.mghostPrefix
             IN /\ snapshotIndex'    = [snapshotIndex EXCEPT ![i] = sIdx]
                /\ snapshotTerm'     = [snapshotTerm EXCEPT ![i] = sTerm]
                /\ snapshotConfig'   = [snapshotConfig EXCEPT ![i] = m.mlastIncludedCfg]
                /\ log'              = [log EXCEPT ![i] = newLog]
                /\ fullLog'          = [fullLog EXCEPT ![i] = newFull]
                /\ commitIndex'      = [commitIndex EXCEPT ![i] = sIdx]
                /\ lastApplied'      = [lastApplied EXCEPT ![i] = sIdx]
                /\ committedHistory' = committedHistory \cup
                                       NewCommittedEntries(commitIndex[i], sIdx, newFull, currentTerm[i])
          /\ UNCHANGED <<messages, serverVars, persistVars,
                         candidateVars, leaderVars, boundVars,
                         dFullLog, elections, completedReads>>

HandleInstallSnapshotResponse(i, j, m) ==
    /\ state[i] = Leader
    /\ m.mterm = currentTerm[i]
    /\ m.mleaderGen = leaderGen[i]
    /\ m.maccepted
    /\ LET newMatch == Max({matchIndex[i][j], m.mlastIncludedIndex})
           newNext  == Max({nextIndex[i][j], m.mlastIncludedIndex + 1})
       IN /\ (newMatch /= matchIndex[i][j] \/ newNext /= nextIndex[i][j])
          /\ matchIndex' = [matchIndex EXCEPT ![i][j] = newMatch]
          /\ nextIndex'  = [nextIndex EXCEPT ![i][j] = newNext]
    /\ UNCHANGED <<messages, serverVars, logVars, persistVars, candidateVars,
                   leaderGen, readBatches, nextReadRound, boundVars, historyVars>>

Receive(m) ==
    LET i == m.mdest
        j == m.msource
    IN \/ UpdateTerm(i, m)
       \/ (m.mtype = PreVoteRequest          /\ HandlePreVoteRequest(i, j, m))
       \/ (m.mtype = PreVoteResponse         /\ HandlePreVoteResponse(i, j, m))
       \/ (m.mtype = RequestVoteRequest      /\ HandleRequestVoteRequest(i, j, m))
       \/ (m.mtype = RequestVoteResponse     /\ HandleRequestVoteResponse(i, j, m))
       \/ (m.mtype = AppendEntriesRequest    /\ HandleAppendEntriesRequest(i, j, m))
       \/ (m.mtype = AppendEntriesResponse   /\ HandleAppendEntriesResponse(i, j, m))
       \/ (m.mtype = InstallSnapshotRequest  /\ HandleInstallSnapshotRequest(i, j, m))
       \/ (m.mtype = InstallSnapshotResponse /\ HandleInstallSnapshotResponse(i, j, m))

----
\* Next-state relation

Next ==
    \/ \E i \in Server : PersistHardState(i)
    \/ \E i \in Server : PersistLogAndSnapshot(i)
    \/ \E i \in Server : ApplyCommitted(i)
    \/ \E i \in Server : Restart(i)
    \/ \E i \in Server : StartPreVote(i)
    \/ \E i \in Server : StartElection(i)
    \/ \E i \in Server : SendRequestVotes(i)
    \/ \E i \in Server : BecomeLeader(i)
    \/ \E i \in Server : CheckQuorumStepDown(i)
    \/ \E i \in Server, v \in Value : ClientRequest(i, v)
    \/ \E i \in Server : ProposeJointConfig(i)
    \/ \E i \in Server : AppendNewConfig(i)
    \/ \E i \in Server : AdvanceCommitIndex(i)
    \/ \E i \in Server : SealReadBatch(i)
    \/ \E i \in Server : \E b \in readBatches[i] : CompleteReadBatch(i, b)
    \/ \E i, j \in Server : SendAppendEntries(i, j)
    \/ \E i \in Server : \E k \in (snapshotIndex[i] + 1)..lastApplied[i] : TakeSnapshot(i, k)
    \/ \E i, j \in Server : SendInstallSnapshot(i, j)
    \/ \E m \in messages : Receive(m)

Spec == Init /\ [][Next]_vars

----
\* Safety Invariants (ADR-019 §9.1 & Raft Figure 3)

\* 1. Election Safety: at most one leader can be elected in a given term.
ElectionSafety ==
    \A e1, e2 \in elections :
        e1.eterm = e2.eterm => e1.eleader = e2.eleader

\* 2. Log Matching: if two logs contain an entry with the same index and term,
\*    then the logs are identical in all entries up through that index.
LogMatching ==
    \A s1, s2 \in Server :
        \A idx \in 1..Min({Len(fullLog[s1]), Len(fullLog[s2])}) :
            fullLog[s1][idx].term = fullLog[s2][idx].term =>
                SubSeq(fullLog[s1], 1, idx) = SubSeq(fullLog[s2], 1, idx)

\* 2b. Snapshot & compacted log faithfully preserve fullLog anchor (no term loss).
SnapshotConsistency ==
    \A s \in Server :
        /\ snapshotIndex[s] <= Len(fullLog[s])
        /\ (snapshotIndex[s] > 0 => snapshotTerm[s] = fullLog[s][snapshotIndex[s]].term)
        /\ SubSeq(fullLog[s], snapshotIndex[s] + 1, Len(fullLog[s])) = log[s]
        /\ snapshotConfig[s] =
             IF snapshotIndex[s] = 0 THEN InitialConfig
             ELSE EffectiveConfigFrom(InitialConfig, SubSeq(fullLog[s], 1, snapshotIndex[s]))

\* 3. Leader Completeness: any entry committed in term T is present in the log
\*    of every leader elected in any term > T.
LeaderCompleteness ==
    \A c \in committedHistory :
        \A e \in elections :
            e.eterm > c.commitTerm =>
                /\ c.idx <= Len(e.elogFull)
                /\ e.elogFull[c.idx] = c.entry

\* 4. State Machine Safety: no two servers ever commit different entries at the
\*    same log index (across all time, including restarts and snapshots).
StateMachineSafety ==
    /\ \A c1, c2 \in committedHistory :
           c1.idx = c2.idx => c1.entry = c2.entry
    /\ \A s1, s2 \in Server :
           \A idx \in 1..Min({commitIndex[s1], commitIndex[s2]}) :
               fullLog[s1][idx] = fullLog[s2][idx]

\* 5. ReadIndex Linearizability Safety (B3): every completed ReadIndex covers
\*    every entry already committed anywhere in the cluster when the batch sealed.
ReadIndexSafety ==
    \A r \in completedReads : r.readIndex >= r.globalCommitAtSeal

\* 6. Effective Config Reconstruction Invariant (B4): EffectiveConfig(s) ALWAYS
\*    equals the latest configuration across the entire conceptual log history.
EffectiveConfigMatchesHistory ==
    \A s \in Server :
        EffectiveConfig(s) = EffectiveConfigFrom(InitialConfig, fullLog[s])

\* 7. Persistence-before-Send Invariant (B1): no granted RequestVoteResponse in
\*    `messages` can contradict the voter's durable HardState.
VotePersistenceSafety ==
    \A m \in messages :
        (m.mtype = RequestVoteResponse /\ m.mvoteGranted) =>
            /\ dTerm[m.msource] >= m.mterm
            /\ (dTerm[m.msource] = m.mterm => dVotedFor[m.msource] = m.mdest)

\* 8. Persistent Apply & WAL Seal-before-Apply Invariant (R2, R4, CE-7, CE-9, CE-12).
PersistentApplySafety ==
    \A s \in Server :
        /\ commitIndex[s] >= lastApplied[s]
        /\ lastApplied[s] >= snapshotIndex[s]
        /\ lastApplied[s] <= LastIndex(s)
        /\ dLastApplied[s] >= dSnapIdx[s]
        /\ dLastApplied[s] <= DurableLastIndex(s)
        /\ DurableSelfMatchIndex(s) <= LastIndex(s)
        /\ (state[s] = Leader => matchIndex[s][s] <= LastIndex(s))

\* Combined safety invariant checked by TLC.
Safety ==
    /\ ElectionSafety
    /\ LogMatching
    /\ SnapshotConsistency
    /\ LeaderCompleteness
    /\ StateMachineSafety
    /\ ReadIndexSafety
    /\ EffectiveConfigMatchesHistory
    /\ VotePersistenceSafety
    /\ PersistentApplySafety

===============================================================================
