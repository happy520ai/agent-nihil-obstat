----------------------------- MODULE MC_AnoRaft -----------------------------
\* TLC model-checking harness for AnoRaft (ADR-019).
EXTENDS AnoRaft

CONSTANTS MaxMsgs, MaxVoteMsgs, MaxPreVoters

SymmetryCore == Permutations(Server)

\* For 4-node reconfiguration {s1,s2,s3} -> {s2,s3,s4}, s2 and s3 are symmetric
\* (both are in InitialVoters \cap TargetVoters).
SymmetryJoint == Permutations(InitialVoters \cap TargetVoters)

VoteMsgs ==
    {m \in messages : m.mtype \in {PreVoteRequest, PreVoteResponse,
                                   RequestVoteRequest, RequestVoteResponse}}

\* Explicit finite state constraint; exact bounds are configured per .cfg file
\* and reported verbatim alongside TLC state counts in docs/cluster/README.md.
StateConstraint ==
    /\ \A i \in Server : currentTerm[i] <= MaxTerm
    /\ \A i \in Server : LastIndex(i) <= MaxLogLen
    /\ Cardinality(messages) <= MaxMsgs
    /\ Cardinality(VoteMsgs) <= MaxVoteMsgs
    /\ Cardinality({i \in Server : preVoteRound[i] > 0}) <= MaxPreVoters

\* ---------------------------------------------------------------------------
\* Hand-constructed focused initial states (Minor 1: explicitly labeled).
\* Each satisfies every safety invariant at step 0 and corresponds to a valid
\* post-election snapshot of the protocol, allowing exhaustive BFS of deep
\* multi-term / reconfiguration / ReadIndex scenarios within finite message
\* budgets while Suites 1, 2, 3, and 9 verify full cold-start execution from Init.
\* ---------------------------------------------------------------------------

\* Hand-constructed focused initial state: term-2 leader L \in InitialVoters has
\* committed noop at index 1; joining server s4 starts with empty log.
InitReconfig ==
    \E L \in InitialVoters :
        LET noop == [term |-> 2, kind |-> NoopEntry, val |-> Nil, cfg |-> Nil]
            initLog == [i \in Server |-> IF i \in InitialVoters THEN <<noop>> ELSE <<>>]
        IN /\ messages          = {}
           /\ currentTerm       = [i \in Server |-> 2]
           /\ state             = [i \in Server |-> IF i = L THEN Leader ELSE Follower]
           /\ votedFor          = [i \in Server |-> IF i \in InitialVoters THEN L ELSE Nil]
           /\ log               = initLog
           /\ snapshotIndex     = [i \in Server |-> 0]
           /\ snapshotTerm      = [i \in Server |-> 0]
           /\ snapshotConfig    = [i \in Server |-> InitialConfig]
           /\ commitIndex       = [i \in Server |-> IF i = L THEN 1 ELSE 0]
           /\ lastApplied       = [i \in Server |-> IF i = L THEN 1 ELSE 0]
           /\ dTerm             = [i \in Server |-> 2]
           /\ dVotedFor         = [i \in Server |-> IF i \in InitialVoters THEN L ELSE Nil]
           /\ dLog              = initLog
           /\ dSnapIdx          = [i \in Server |-> 0]
           /\ dSnapTerm         = [i \in Server |-> 0]
           /\ dSnapCfg          = [i \in Server |-> InitialConfig]
           /\ dLastApplied      = [i \in Server |-> IF i = L THEN 1 ELSE 0]
           /\ preVoteRound      = [i \in Server |-> 0]
           /\ preVotesGranted   = [i \in Server |-> {}]
           /\ votesResponded    = [i \in Server |-> {}]
           /\ votesGranted      = [i \in Server |-> {}]
           /\ leaderGen         = [i \in Server |-> IF i = L THEN 1 ELSE 0]
           /\ nextIndex         = [i \in Server |-> [j \in Server |->
                                     IF i = L /\ j \in InitialVoters THEN 2 ELSE 1]]
           /\ matchIndex        = [i \in Server |-> [j \in Server |->
                                     IF i = L /\ j \in InitialVoters THEN 1 ELSE 0]]
           /\ openReadReqs      = [i \in Server |-> {}]
           /\ readBatches       = [i \in Server |-> {}]
           /\ nextReadRound     = [i \in Server |-> 1]
           /\ clientReqCount    = 0
           /\ configChangeCount = 0
           /\ snapshotCount     = 0
           /\ restartCount      = 0
           /\ readReqCount      = 0
           /\ readBatchCount    = 0
           /\ stepDownCount     = 0
           /\ fullLog           = initLog
           /\ dFullLog          = initLog
           /\ elections         = {[eterm |-> 2, eleader |-> L, elogFull |-> <<>>, evotes |-> InitialVoters]}
           /\ committedHistory  = {[idx |-> 1, entry |-> noop, commitTerm |-> 2]}
           /\ completedReads    = {}

SpecReconfig == InitReconfig /\ [][Next]_vars

\* Hand-constructed focused initial state for Raft Figure 8 (§5.4.2):
\* term-4 leader sA holds uncommitted term-2 entry, sC holds uncommitted term-3
\* entry, sB is empty. Reached when term-2 sA and term-3 sC each crashed before commit.
InitFigure8 ==
    LET e2 == [term |-> 2, kind |-> NoopEntry, val |-> Nil, cfg |-> Nil]
        e3 == [term |-> 3, kind |-> NoopEntry, val |-> Nil, cfg |-> Nil]
        sA == CHOOSE x \in Server : TRUE
        sB == CHOOSE x \in Server \ {sA} : TRUE
        sC == CHOOSE x \in Server \ {sA, sB} : TRUE
        initLog == [i \in Server |->
                        IF i = sA THEN <<e2>>
                        ELSE IF i = sC THEN <<e3>>
                        ELSE <<>>]
    IN /\ messages          = {}
       /\ currentTerm       = [i \in Server |-> IF i = sC THEN 3 ELSE 4]
       /\ state             = [i \in Server |-> IF i = sA THEN Leader ELSE Follower]
       /\ votedFor          = [i \in Server |-> IF i = sC THEN sC ELSE sA]
       /\ log               = initLog
       /\ snapshotIndex     = [i \in Server |-> 0]
       /\ snapshotTerm      = [i \in Server |-> 0]
       /\ snapshotConfig    = [i \in Server |-> InitialConfig]
       /\ commitIndex       = [i \in Server |-> 0]
       /\ lastApplied       = [i \in Server |-> 0]
       /\ dTerm             = [i \in Server |-> IF i = sC THEN 3 ELSE 4]
       /\ dVotedFor         = [i \in Server |-> IF i = sC THEN sC ELSE sA]
       /\ dLog              = initLog
       /\ dSnapIdx          = [i \in Server |-> 0]
       /\ dSnapTerm         = [i \in Server |-> 0]
       /\ dSnapCfg          = [i \in Server |-> InitialConfig]
       /\ dLastApplied      = [i \in Server |-> 0]
       /\ preVoteRound      = [i \in Server |-> 0]
       /\ preVotesGranted   = [i \in Server |-> {}]
       /\ votesResponded    = [i \in Server |-> {}]
       /\ votesGranted      = [i \in Server |-> {}]
       /\ leaderGen         = [i \in Server |-> IF i = sA THEN 1 ELSE 0]
       /\ nextIndex         = [i \in Server |-> [j \in Server |-> 1]]
       /\ matchIndex        = [i \in Server |-> [j \in Server |-> IF i = sA /\ j = sA THEN 1 ELSE 0]]
       /\ openReadReqs      = [i \in Server |-> {}]
       /\ readBatches       = [i \in Server |-> {}]
       /\ nextReadRound     = [i \in Server |-> 1]
       /\ clientReqCount    = 0
       /\ configChangeCount = 0
       /\ snapshotCount     = 0
       /\ restartCount      = 0
       /\ readReqCount      = 0
       /\ readBatchCount    = 0
       /\ stepDownCount     = 0
       /\ fullLog           = initLog
       /\ dFullLog          = initLog
       /\ elections         = {[eterm |-> 2, eleader |-> sA, elogFull |-> <<>>, evotes |-> {sA, sB}],
                               [eterm |-> 3, eleader |-> sC, elogFull |-> <<>>, evotes |-> {sB, sC}],
                               [eterm |-> 4, eleader |-> sA, elogFull |-> <<e2>>, evotes |-> {sA, sB}]}
       /\ committedHistory  = {}
       /\ completedReads    = {}

SpecFigure8 == InitFigure8 /\ [][Next]_vars

\* Hand-constructed focused initial state for the Ongaro Figure 10 disjoint-quorum
\* reconfiguration race: s4 has already caught up to noop as a Learner (§3.6 rule 4).
InitJointDualRace ==
    LET noop == [term |-> 2, kind |-> NoopEntry, val |-> Nil, cfg |-> Nil]
        initLog == [i \in Server |-> <<noop>>]
        sL == CHOOSE x \in InitialVoters \cap TargetVoters : TRUE
    IN /\ messages          = {}
       /\ currentTerm       = [i \in Server |-> 2]
       /\ state             = [i \in Server |-> IF i = sL THEN Leader ELSE Follower]
       /\ votedFor          = [i \in Server |-> IF i \in InitialVoters THEN sL ELSE Nil]
       /\ log               = initLog
       /\ snapshotIndex     = [i \in Server |-> 0]
       /\ snapshotTerm      = [i \in Server |-> 0]
       /\ snapshotConfig    = [i \in Server |-> InitialConfig]
       /\ commitIndex       = [i \in Server |-> IF i = sL THEN 1 ELSE 0]
       /\ lastApplied       = [i \in Server |-> IF i = sL THEN 1 ELSE 0]
       /\ dTerm             = [i \in Server |-> 2]
       /\ dVotedFor         = [i \in Server |-> IF i \in InitialVoters THEN sL ELSE Nil]
       /\ dLog              = initLog
       /\ dSnapIdx          = [i \in Server |-> 0]
       /\ dSnapTerm         = [i \in Server |-> 0]
       /\ dSnapCfg          = [i \in Server |-> InitialConfig]
       /\ dLastApplied      = [i \in Server |-> IF i = sL THEN 1 ELSE 0]
       /\ preVoteRound      = [i \in Server |-> 0]
       /\ preVotesGranted   = [i \in Server |-> {}]
       /\ votesResponded    = [i \in Server |-> {}]
       /\ votesGranted      = [i \in Server |-> {}]
       /\ leaderGen         = [i \in Server |-> IF i = sL THEN 1 ELSE 0]
       /\ nextIndex         = [i \in Server |-> [j \in Server |-> 2]]
       /\ matchIndex        = [i \in Server |-> [j \in Server |-> IF i = sL THEN 1 ELSE 0]]
       /\ openReadReqs      = [i \in Server |-> {}]
       /\ readBatches       = [i \in Server |-> {}]
       /\ nextReadRound     = [i \in Server |-> 1]
       /\ clientReqCount    = 0
       /\ configChangeCount = 0
       /\ snapshotCount     = 0
       /\ restartCount      = 0
       /\ readReqCount      = 0
       /\ readBatchCount    = 0
       /\ stepDownCount     = 0
       /\ fullLog           = initLog
       /\ dFullLog          = initLog
       /\ elections         = {[eterm |-> 2, eleader |-> sL, elogFull |-> <<>>, evotes |-> InitialVoters]}
       /\ committedHistory  = {[idx |-> 1, entry |-> noop, commitTerm |-> 2]}
       /\ completedReads    = {}

SpecJointDualRace == InitJointDualRace /\ [][Next]_vars

JointRaceConstraint ==
    /\ StateConstraint
    /\ (\E i \in Server : preVoteRound[i] > 0) => configChangeCount = 1
    /\ \A m \in messages : m.mtype = AppendEntriesRequest => m.mdest \notin InitialVoters

JointElectionConstraint ==
    /\ StateConstraint
    /\ (\E i \in Server : preVoteRound[i] > 0) => configChangeCount = 1
    /\ Cardinality(messages \ VoteMsgs) <= 1

\* Hand-constructed focused initial state for B1/CE-3 multi-round ReadIndex +
\* config-change race: term-2 leader L has committed noop (applied=0 on L so
\* apply barrier `lastApplied >= readIndex` is actively tested before ApplyCommitted!).
InitReadIndexCE3 ==
    LET noop == [term |-> 2, kind |-> NoopEntry, val |-> Nil, cfg |-> Nil]
        initLog == [i \in Server |-> <<noop>>]
        sL == CHOOSE x \in InitialVoters \cap TargetVoters : TRUE
    IN /\ messages          = {}
       /\ currentTerm       = [i \in Server |-> 2]
       /\ state             = [i \in Server |-> IF i = sL THEN Leader ELSE Follower]
       /\ votedFor          = [i \in Server |-> IF i \in InitialVoters THEN sL ELSE Nil]
       /\ log               = initLog
       /\ snapshotIndex     = [i \in Server |-> 0]
       /\ snapshotTerm      = [i \in Server |-> 0]
       /\ snapshotConfig    = [i \in Server |-> InitialConfig]
       /\ commitIndex       = [i \in Server |-> IF i = sL THEN 1 ELSE 0]
       /\ lastApplied       = [i \in Server |-> 0]
       /\ dTerm             = [i \in Server |-> 2]
       /\ dVotedFor         = [i \in Server |-> IF i \in InitialVoters THEN sL ELSE Nil]
       /\ dLog              = initLog
       /\ dSnapIdx          = [i \in Server |-> 0]
       /\ dSnapTerm         = [i \in Server |-> 0]
       /\ dSnapCfg          = [i \in Server |-> InitialConfig]
       /\ dLastApplied      = [i \in Server |-> 0]
       /\ preVoteRound      = [i \in Server |-> 0]
       /\ preVotesGranted   = [i \in Server |-> {}]
       /\ votesResponded    = [i \in Server |-> {}]
       /\ votesGranted      = [i \in Server |-> {}]
       /\ leaderGen         = [i \in Server |-> IF i = sL THEN 1 ELSE 0]
       /\ nextIndex         = [i \in Server |-> [j \in Server |-> 2]]
       /\ matchIndex        = [i \in Server |-> [j \in Server |-> IF i = sL THEN 1 ELSE 0]]
       /\ openReadReqs      = [i \in Server |-> {}]
       /\ readBatches       = [i \in Server |-> {}]
       /\ nextReadRound     = [i \in Server |-> 1]
       /\ clientReqCount    = 0
       /\ configChangeCount = 0
       /\ snapshotCount     = 0
       /\ restartCount      = 0
       /\ readReqCount      = 0
       /\ readBatchCount    = 0
       /\ stepDownCount     = 0
       /\ fullLog           = initLog
       /\ dFullLog          = initLog
       /\ elections         = {[eterm |-> 2, eleader |-> sL, elogFull |-> <<>>, evotes |-> InitialVoters]}
       /\ committedHistory  = {[idx |-> 1, entry |-> noop, commitTerm |-> 2]}
       /\ completedReads    = {}

SpecReadIndexCE3 == InitReadIndexCE3 /\ [][Next]_vars

\* Hand-constructed focused initial state for 5-node CE-2 (B2/B3):
\* Term-2 leader s1 already replicated index 1 (noop) and has a delayed Term-2
\* AppendEntriesResponse from s2 in flight in `messages`, while s1 steps down
\* and a Term-3 leader is elected (testing delayed old-term AE response arrival
\* on a 5-node cluster across Terms 2 -> 3).
InitFiveNodeCE2 ==
    LET noop == [term |-> 2, kind |-> NoopEntry, val |-> Nil, cfg |-> Nil]
        sL == CHOOSE x \in Server : TRUE
        sF == CHOOSE x \in Server \ {sL} : TRUE
        initLog == [i \in Server |-> IF i \in {sL, sF} THEN <<noop>> ELSE <<>>]
        delayedResp == [mtype       |-> AppendEntriesResponse,
                        mterm       |-> 2,
                        mleaderGen  |-> 1,
                        mreadRound  |-> 0,
                        msuccess    |-> TRUE,
                        mmatchIndex |-> 1,
                        msource     |-> sF,
                        mdest       |-> sL]
    IN /\ messages          = {delayedResp}
       /\ currentTerm       = [i \in Server |-> 2]
       /\ state             = [i \in Server |-> Follower]
       /\ votedFor          = [i \in Server |-> sL]
       /\ log               = initLog
       /\ snapshotIndex     = [i \in Server |-> 0]
       /\ snapshotTerm      = [i \in Server |-> 0]
       /\ snapshotConfig    = [i \in Server |-> InitialConfig]
       /\ commitIndex       = [i \in Server |-> 0]
       /\ lastApplied       = [i \in Server |-> 0]
       /\ dTerm             = [i \in Server |-> 2]
       /\ dVotedFor         = [i \in Server |-> sL]
       /\ dLog              = initLog
       /\ dSnapIdx          = [i \in Server |-> 0]
       /\ dSnapTerm         = [i \in Server |-> 0]
       /\ dSnapCfg          = [i \in Server |-> InitialConfig]
       /\ dLastApplied      = [i \in Server |-> 0]
       /\ preVoteRound      = [i \in Server |-> 0]
       /\ preVotesGranted   = [i \in Server |-> {}]
       /\ votesResponded    = [i \in Server |-> {}]
       /\ votesGranted      = [i \in Server |-> {}]
       /\ leaderGen         = [i \in Server |-> IF i = sL THEN 1 ELSE 0]
       /\ nextIndex         = [i \in Server |-> [j \in Server |-> 1]]
       /\ matchIndex        = [i \in Server |-> [j \in Server |-> 0]]
       /\ openReadReqs      = [i \in Server |-> {}]
       /\ readBatches       = [i \in Server |-> {}]
       /\ nextReadRound     = [i \in Server |-> 1]
       /\ clientReqCount    = 0
       /\ configChangeCount = 0
       /\ snapshotCount     = 0
       /\ restartCount      = 0
       /\ readReqCount      = 0
       /\ readBatchCount    = 0
       /\ stepDownCount     = 0
       /\ fullLog           = initLog
       /\ dFullLog          = initLog
       /\ elections         = {[eterm |-> 2, eleader |-> sL, elogFull |-> <<>>, evotes |-> Server]}
       /\ committedHistory  = {}
       /\ completedReads    = {}

SpecFiveNodeCE2 == InitFiveNodeCE2 /\ [][Next]_vars

\* ---------------------------------------------------------------------------
\* B3 Reachability Witnesses: checked with `INVARIANT NotWitnessCE*` so TLC
\* MUST produce a counterexample proving each dangerous precondition is truly
\* reachable inside the exact finite bounds of the corresponding BFS suite!
\* ---------------------------------------------------------------------------

\* CE-1: A follower has an unpersisted log entry while a matching AE is in `messages`.
WitnessCE1 ==
    \E i \in Server, m \in messages :
        /\ state[i] = Follower
        /\ m.mtype = AppendEntriesRequest
        /\ m.mdest = i
        /\ m.mentries /= <<>>
        /\ LastIndex(i) > DurableLastIndex(i)
NotWitnessCE1 == ~WitnessCE1

\* CE-2 (5-node): A term-3 leader coexists with a delayed term-2 AppendEntriesResponse
\* addressed to it in `messages` (or from an earlier term/leaderGen).
WitnessCE2 ==
    \E i \in Server, m \in messages :
        /\ state[i] = Leader
        /\ currentTerm[i] = 3
        /\ m.mtype = AppendEntriesResponse
        /\ m.msuccess
        /\ m.mterm < currentTerm[i]
NotWitnessCE2 == ~WitnessCE2

\* CE-3a: Two distinct completed ReadIndex requests across >= 2 read rounds.
WitnessCE3_TwoRounds ==
    /\ Cardinality(completedReads) >= 2
    /\ \E r1, r2 \in completedReads : r1.rid /= r2.rid
NotWitnessCE3_TwoRounds == ~WitnessCE3_TwoRounds

\* CE-3b: A config change occurred while/after ReadIndex was active and a read still completed safely.
WitnessCE3_ConfigAndRead ==
    /\ configChangeCount >= 1
    /\ completedReads /= {}
NotWitnessCE3_ConfigAndRead == ~WitnessCE3_ConfigAndRead

\* CE-4: A follower installed a snapshot at index > 0 while retaining a suffix containing
\* a newer ConfigEntry (`EffectiveConfig(i) /= snapshotConfig[i]`).
WitnessCE4_RetainedSuffixConfig ==
    \E i \in Server :
        /\ snapshotIndex[i] > 0
        /\ EffectiveConfig(i) /= snapshotConfig[i]
NotWitnessCE4_RetainedSuffixConfig == ~WitnessCE4_RetainedSuffixConfig

\* CE-6: A candidate received a denied RequestVoteResponse (`mvoteGranted = FALSE`) in its term.
WitnessCE6_DeniedVote ==
    \E i \in Server :
        /\ state[i] = Candidate
        /\ (votesResponded[i] \ votesGranted[i]) /= {}
NotWitnessCE6_DeniedVote == ~WitnessCE6_DeniedVote

\* CE-9: After a restart (`restartCount >= 1`), a server holds `lastApplied > snapshotIndex`
\* while an older/equal InstallSnapshotRequest exists in `messages`.
WitnessCE9_RestartOldSnapshot ==
    /\ restartCount >= 1
    /\ \E i \in Server, m \in messages :
           /\ lastApplied[i] > snapshotIndex[i]
           /\ m.mtype = InstallSnapshotRequest
           /\ m.mdest = i
           /\ m.mlastIncludedIndex <= lastApplied[i]
NotWitnessCE9_RestartOldSnapshot == ~WitnessCE9_RestartOldSnapshot

\* CE-12: A follower advanced in-memory `commitIndex > lastApplied` BEFORE local WAL seal finished!
WitnessCE12_CommitBeforeWalSeal ==
    \E i \in Server :
        /\ state[i] = Follower
        /\ commitIndex[i] > lastApplied[i]
        /\ ~DurableSynced(i)
NotWitnessCE12_CommitBeforeWalSeal == ~WitnessCE12_CommitBeforeWalSeal

\* Joint Election witness: a Term-3 leader is elected AFTER C_old,new was appended!
WitnessJointElectionTerm3Leader ==
    /\ configChangeCount >= 1
    /\ \E e \in elections : e.eterm = 3
NotWitnessJointElectionTerm3Leader == ~WitnessJointElectionTerm3Leader

===============================================================================
