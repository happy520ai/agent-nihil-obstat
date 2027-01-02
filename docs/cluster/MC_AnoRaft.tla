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

\* Reachable post-election state for exhaustive 4-node Joint Consensus &
\* InstallSnapshot BFS without spending message budget on the initial term-2
\* election (which is exhaustively checked from `Init` in Suites 1, 2, 3, and 8).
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
           /\ readBatches       = [i \in Server |-> {}]
           /\ nextReadRound     = [i \in Server |-> 1]
           /\ clientReqCount    = 0
           /\ configChangeCount = 0
           /\ snapshotCount     = 0
           /\ restartCount      = 0
           /\ readBatchCount    = 0
           /\ stepDownCount     = 0
           /\ fullLog           = initLog
           /\ dFullLog          = initLog
           /\ elections         = {[eterm |-> 2, eleader |-> L, elogFull |-> <<>>, evotes |-> InitialVoters]}
           /\ committedHistory  = {[idx |-> 1, entry |-> noop, commitTerm |-> 2]}
           /\ completedReads    = {}

SpecReconfig == InitReconfig /\ [][Next]_vars

\* Reachable 3-node Raft Figure 8 starting state (after term-2 leader s1 appended
\* uncommitted entry e_t2 and term-3 leader s3 appended uncommitted entry e_t3,
\* and s1 has been re-elected in term 4 with s2). Used to exhaustively check
\* §5.4.2 (old-term entries must not be committed by replica count alone).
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
       /\ readBatches       = [i \in Server |-> {}]
       /\ nextReadRound     = [i \in Server |-> 1]
       /\ clientReqCount    = 0
       /\ configChangeCount = 0
       /\ snapshotCount     = 0
       /\ restartCount      = 0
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

\* Reachable 4-node mid-reconfiguration split-election starting state:
\* s3 (retained) has already appended the first config-change entry (produced via
\* ProposeJointConfig) and replicated it to s4 while s1 & s2 still only hold noop.
\* Allows TWO concurrent challengers (e.g., s1 in C_old and s4 in C_new) to race
\* directly in Term 3: proves 0 ElectionSafety violations under Joint Consensus
\* and immediately catches direct C_old -> C_new mutation M4!
InitJointDualRace ==
    LET noop == [term |-> 2, kind |-> NoopEntry, val |-> Nil, cfg |-> Nil]
        \* s4 has already caught up to noop as a Catching-up Learner (§3.6 rule 4).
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
       /\ readBatches       = [i \in Server |-> {}]
       /\ nextReadRound     = [i \in Server |-> 1]
       /\ clientReqCount    = 0
       /\ configChangeCount = 0
       /\ snapshotCount     = 0
       /\ restartCount      = 0
       /\ readBatchCount    = 0
       /\ stepDownCount     = 0
       /\ fullLog           = initLog
       /\ dFullLog          = initLog
       /\ elections         = {[eterm |-> 2, eleader |-> sL, elogFull |-> <<>>, evotes |-> InitialVoters]}
       /\ committedHistory  = {[idx |-> 1, entry |-> noop, commitTerm |-> 2]}
       /\ completedReads    = {}

SpecJointDualRace == InitJointDualRace /\ [][Next]_vars

\* Focused BFS constraint for the Ongaro Figure 10 disjoint-quorum race:
\* term-3 elections start after the leader appends the config change and
\* replicates it only to the joining node (leaving {s1, s3} on C_old and
\* {s2, s4} on the newly appended config).
JointRaceConstraint ==
    /\ StateConstraint
    /\ (\E i \in Server : preVoteRound[i] > 0) => configChangeCount = 1
    /\ \A m \in messages : m.mtype = AppendEntriesRequest => m.mdest \notin InitialVoters

===============================================================================
