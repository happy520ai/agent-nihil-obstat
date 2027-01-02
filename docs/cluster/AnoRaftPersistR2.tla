-------------------------- MODULE AnoRaftPersistR2 --------------------------
\* Focused TLA+ refinement model for ADR-019 R2 / CE-7:
\*   - Per-branch log persistence watermark `(logBranchGen, persistedLogGen, persistedLogIndex)`
\*   - Explicit in-flight asynchronous persistence requests & out-of-order acks
\*   - Split `ConflictTruncate` (including truncate-to-0 WITHOUT appending!) vs `AppendEntry`
\*   - Outbound reply barrier enforcing `persistedLogGen >= reqLogGen` even when `reqLogIdx = 0`
\*   - Safe post-truncation `DurableSelfMatchIndex` on `BecomeLeader`
\*
\* Directly proves all 3 CE-7 scenarios:
\*   1. Delayed stale-branch Persisted ack arriving after truncation;
\*   2. Truncate-to-0 without subsequent append still blocks replies until branch flush;
\*   3. Becoming leader after truncation never inherits pre-truncation high-water mark.

EXTENDS Naturals, FiniteSets, Sequences, TLC

CONSTANTS MaxLogLen, MaxBranchGen, MaxTerm

VARIABLES
    role,               \* "Follower" | "Leader"
    term,
    log,                \* Sequence of terms (length 0..MaxLogLen)
    diskLog,            \* Last flushed log on disk
    logBranchGen,       \* Current in-memory log branch generation (0..MaxBranchGen)
    persistedLogGen,    \* Highest branch generation confirmed flushed
    persistedLogIndex,  \* Persisted index watermark within persistedLogGen
    inFlightPersists,   \* Set of [branchGen |-> g, logIdx |-> k, diskSnap |-> L]
    pendingMsgs,        \* Set of [id |-> n, reqLogGen |-> g, reqLogIdx |-> k, kind |-> "ae_ok"|"trunc_ack"]
    sentMsgs,           \* Set of released messages (with snapshot of durable state at send)
    nextMsgId,
    selfMatchIndex,     \* Leader's matchIndex[self]
    staleAckObserved,   \* Ghost witness flag: delayed stale-branch ack arrived and was ignored
    truncZeroBlocked,   \* Ghost witness flag: reply queued at reqLogIdx=0 was blocked until branch flush
    leaderAfterTrunc    \* Ghost witness flag: node became leader after a conflict truncation

vars == <<role, term, log, diskLog, logBranchGen, persistedLogGen, persistedLogIndex,
          inFlightPersists, pendingMsgs, sentMsgs, nextMsgId, selfMatchIndex,
          staleAckObserved, truncZeroBlocked, leaderAfterTrunc>>

Max(a, b) == IF a >= b THEN a ELSE b
Min(a, b) == IF a <= b THEN a ELSE b

\* ADR-019 R2: safe leader self matchIndex derived strictly from current branch durability.
DurableSelfMatchIndex ==
    IF persistedLogGen = logBranchGen
    THEN Min(persistedLogIndex, Len(log))
    ELSE 0

\* ADR-019 R2: barrier ALWAYS checks persistedLogGen >= reqLogGen, even when reqLogIdx = 0!
BarrierSatisfied(pm) ==
    /\ persistedLogGen >= pm.reqLogGen
    /\ (pm.reqLogIdx > 0 => (persistedLogGen = pm.reqLogGen /\ persistedLogIndex >= pm.reqLogIdx))

Init ==
    /\ role              = "Follower"
    /\ term              = 1
    /\ log               = <<>>
    /\ diskLog           = <<>>
    /\ logBranchGen      = 0
    /\ persistedLogGen   = 0
    /\ persistedLogIndex = 0
    /\ inFlightPersists  = {}
    /\ pendingMsgs       = {}
    /\ sentMsgs          = {}
    /\ nextMsgId         = 1
    /\ selfMatchIndex    = 0
    /\ staleAckObserved  = FALSE
    /\ truncZeroBlocked  = FALSE
    /\ leaderAfterTrunc  = FALSE

\* Append one entry on the current log branch and enqueue an async persist request + reply.
AppendEntry ==
    /\ Len(log) < MaxLogLen
    /\ nextMsgId <= 5
    /\ LET newLog == Append(log, term)
           newIdx == Len(newLog)
           req == [branchGen |-> logBranchGen, logIdx |-> newIdx, diskSnap |-> newLog]
           pm  == [id |-> nextMsgId, reqLogGen |-> logBranchGen, reqLogIdx |-> newIdx, kind |-> "ae_ok"]
       IN /\ log'              = newLog
          /\ inFlightPersists' = inFlightPersists \cup {req}
          /\ pendingMsgs'      = pendingMsgs \cup {pm}
          /\ nextMsgId'        = nextMsgId + 1
    /\ UNCHANGED <<role, term, diskLog, logBranchGen, persistedLogGen, persistedLogIndex,
                   sentMsgs, selfMatchIndex, staleAckObserved, truncZeroBlocked, leaderAfterTrunc>>

\* Split ConflictTruncate action (explicitly allows keepIdx = 0 WITHOUT appending any entry!).
\* Bumps logBranchGen, prunes stale positive AE replies from older branches, and queues a
\* truncate-ack message with reqLogIdx = keepIdx (including reqLogIdx = 0!).
ConflictTruncate(keepIdx) ==
    /\ role = "Follower"
    /\ Len(log) > 0
    /\ keepIdx \in 0..(Len(log) - 1)
    /\ logBranchGen < MaxBranchGen
    /\ nextMsgId <= 5
    /\ LET newBranch == logBranchGen + 1
           newLog    == IF keepIdx = 0 THEN <<>> ELSE SubSeq(log, 1, keepIdx)
           req       == [branchGen |-> newBranch, logIdx |-> keepIdx, diskSnap |-> newLog]
           pruned    == {m \in pendingMsgs : ~(m.kind = "ae_ok" /\ m.reqLogGen < newBranch)}
           pm        == [id |-> nextMsgId, reqLogGen |-> newBranch, reqLogIdx |-> keepIdx, kind |-> "trunc_ack"]
       IN /\ log'              = newLog
          /\ logBranchGen'     = newBranch
          /\ inFlightPersists' = inFlightPersists \cup {req}
          /\ pendingMsgs'      = pruned \cup {pm}
          /\ nextMsgId'        = nextMsgId + 1
          /\ truncZeroBlocked' = (truncZeroBlocked \/ (keepIdx = 0 /\ ~BarrierSatisfied(pm)))
    /\ UNCHANGED <<role, term, diskLog, persistedLogGen, persistedLogIndex,
                   sentMsgs, selfMatchIndex, staleAckObserved, leaderAfterTrunc>>

\* Asynchronous out-of-order completion of ANY in-flight persist request `p`.
\* ADR-019 R2 branch-aware watermark rule:
\*   - If p.branchGen < logBranchGen: stale branch -> IGNORE!
\*   - If p.branchGen = logBranchGen:
\*       * First ack on this branch (persistedLogGen < p.branchGen): OVERWRITE persistedLogIndex!
\*       * Same branch (persistedLogGen = p.branchGen): monotonic Max!
CompletePersist(p) ==
    /\ p \in inFlightPersists
    /\ inFlightPersists' = inFlightPersists \ {p}
    /\ IF p.branchGen < logBranchGen
       THEN \* Delayed stale-branch ack arrives after truncation -> ignore completely!
            /\ staleAckObserved' = TRUE
            /\ UNCHANGED <<diskLog, persistedLogGen, persistedLogIndex, selfMatchIndex>>
       ELSE IF persistedLogGen < p.branchGen
            THEN \* Branch switch: OVERWRITE persistedLogIndex (can decrease 3 -> 1 or 3 -> 0!)
                 /\ diskLog'           = p.diskSnap
                 /\ persistedLogGen'   = p.branchGen
                 /\ persistedLogIndex' = p.logIdx
                 /\ selfMatchIndex'    = IF role = "Leader" THEN Min(p.logIdx, Len(log)) ELSE selfMatchIndex
                 /\ UNCHANGED staleAckObserved
            ELSE \* Same branch: monotonic Max
                 /\ LET nextIdx == Max(persistedLogIndex, p.logIdx)
                    IN /\ diskLog'           = IF p.logIdx >= persistedLogIndex THEN p.diskSnap ELSE diskLog
                       /\ persistedLogIndex' = nextIdx
                       /\ selfMatchIndex'    = IF role = "Leader" THEN Min(nextIdx, Len(log)) ELSE selfMatchIndex
                 /\ UNCHANGED <<persistedLogGen, staleAckObserved>>
    /\ UNCHANGED <<role, term, log, logBranchGen, pendingMsgs, sentMsgs, nextMsgId,
                   truncZeroBlocked, leaderAfterTrunc>>

\* Release a pending outbound message once its R2 barrier is satisfied.
ReleasePendingMsg(pm) ==
    /\ pm \in pendingMsgs
    /\ BarrierSatisfied(pm)
    /\ pendingMsgs' = pendingMsgs \ {pm}
    /\ sentMsgs'    = sentMsgs \cup
                        {[id               |-> pm.id,
                          reqLogGen        |-> pm.reqLogGen,
                          reqLogIdx        |-> pm.reqLogIdx,
                          kind             |-> pm.kind,
                          persistedGenAtTx |-> persistedLogGen,
                          persistedIdxAtTx |-> persistedLogIndex,
                          diskLenAtTx      |-> Len(diskLog)]}
    /\ UNCHANGED <<role, term, log, diskLog, logBranchGen, persistedLogGen, persistedLogIndex,
                   inFlightPersists, nextMsgId, selfMatchIndex,
                   staleAckObserved, truncZeroBlocked, leaderAfterTrunc>>

\* Node wins election in next term; initializes selfMatchIndex via DurableSelfMatchIndex (R2!).
BecomeLeader ==
    /\ role = "Follower"
    /\ term < MaxTerm
    /\ role'             = "Leader"
    /\ term'             = term + 1
    /\ selfMatchIndex'   = DurableSelfMatchIndex
    /\ leaderAfterTrunc' = (leaderAfterTrunc \/ logBranchGen > 0)
    /\ UNCHANGED <<log, diskLog, logBranchGen, persistedLogGen, persistedLogIndex,
                   inFlightPersists, pendingMsgs, sentMsgs, nextMsgId,
                   staleAckObserved, truncZeroBlocked>>

Next ==
    \/ AppendEntry
    \/ \E k \in 0..MaxLogLen : ConflictTruncate(k)
    \/ \E p \in inFlightPersists : CompletePersist(p)
    \/ \E pm \in pendingMsgs : ReleasePendingMsg(pm)
    \/ BecomeLeader

Spec == Init /\ [][Next]_vars

----
\* Safety Invariants (ADR-019 R2 / CE-7)

\* 1. Watermark never retains a pre-truncation high-water mark after branch switch,
\*    and leader selfMatchIndex never exceeds durable disk log length or in-memory log length.
NoStaleWatermarkPollution ==
    /\ (persistedLogGen = logBranchGen => persistedLogIndex <= Len(log))
    /\ DurableSelfMatchIndex <= Len(log)
    /\ (persistedLogGen = logBranchGen => DurableSelfMatchIndex <= Len(diskLog))
    /\ (role = "Leader" => (selfMatchIndex <= Len(log) /\ selfMatchIndex <= Len(diskLog)))

\* 2. Even when reqLogIdx = 0 (truncate to 0), NO message can be sent before persistedLogGen >= reqLogGen.
NoPrematureReplyAfterTruncateZero ==
    \A m \in sentMsgs :
        /\ m.persistedGenAtTx >= m.reqLogGen
        /\ (m.reqLogIdx > 0 => (m.persistedIdxAtTx >= m.reqLogIdx /\ m.diskLenAtTx >= m.reqLogIdx))

\* 3. Persisted branch gen never exceeds current branch gen.
MonotonicBranchGen ==
    persistedLogGen <= logBranchGen

Safety ==
    /\ NoStaleWatermarkPollution
    /\ NoPrematureReplyAfterTruncateZero
    /\ MonotonicBranchGen

\* Reachability Witnesses (B3 / CE-7: checked via ~Witness to prove all 3 CE-7 scenarios occur!)
WitnessCE7_DelayedStaleAck == staleAckObserved
NotWitnessCE7_DelayedStaleAck == ~WitnessCE7_DelayedStaleAck

WitnessCE7_TruncateZeroBlocked == truncZeroBlocked /\ (\E m \in sentMsgs : m.kind = "trunc_ack" /\ m.reqLogIdx = 0)
NotWitnessCE7_TruncateZeroBlocked == ~WitnessCE7_TruncateZeroBlocked

WitnessCE7_LeaderAfterTruncate == leaderAfterTrunc /\ role = "Leader"
NotWitnessCE7_LeaderAfterTruncate == ~WitnessCE7_LeaderAfterTruncate

===============================================================================
