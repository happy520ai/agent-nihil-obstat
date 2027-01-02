---------------------------- MODULE AnoGateDedup ----------------------------
\* Standalone TLA+ specification for ADR-019 §5.1 deterministic replicated state
\* machine rules (CE-10, CE-11, CE-13) plus reviewer's A -> B -> A lease ID
\* non-reuse invariant:
\*   1. Gate Dual-Command Contract (R5 / Round-3 B2 & I3 / CE-10 / CE-13):
\*      - Contract A (`evidence.recorded`): records ok=TRUE and ok=FALSE facts
\*        with zero circular prerequisite (no prior ok=TRUE evidence required).
\*      - Contract A (`verify.finished`): records summary, allows evidenceId=Nil
\*        on abort, and NEVER authorizes task completion.
\*      - Contract B (`task.updated(done)`): requires committed evidence with
\*        evidence.ok=TRUE, payloadVerdict="done", evidence.verdict="done",
\*        matching evidenceId/taskId, and 3-way equal ownedFiles.
\*   2. Persistent Dedup Outcome Table with Composite Key `(dedupEpoch, opId)`
\*      (B8 / Round-3 I2 / CE-11):
\*      - Persists BOTH `applied` and `rejected` outcomes across snapshots/restarts;
\*      - Same `(epoch, opId)` with different `reqHash` -> `IDEMPOTENCY_CONFLICT`;
\*      - Any `epoch < currentDedupEpoch` -> fail-closed `CLUSTER_STALE_DEDUP_EPOCH`
\*        (never re-executes or flips a historical rejection into success!).
\*   3. Deterministic Run Lease Non-Reuse (Round-3 I1 + reviewer A -> B -> A note):
\*      - Tracks all previously used lease IDs so `A -> B -> A` reuse across
\*        multiple rotations is deterministically rejected!

EXTENDS Naturals, FiniteSets, TLC

CONSTANTS OpIds, LeaseIds, OwnedSets, MaxEpoch, MaxSteps

VARIABLES
    stepCount,
    currentDedupEpoch,
    \* Composite key <<epoch, opId>> -> [reqHash, outcome ("applied"|"rejected"), code]
    opOutcomes,
    \* Snapshot-saved copy of opOutcomes (models snapshot + restart/install recovery)
    snapOutcomes,
    snapEpoch,
    \* Task & Gate state
    taskStatus,         \* "in_progress" | "done"
    taskOwned,          \* current task ownedFiles set tag
    \* Committed evidence table: eid -> [ok, verdict ("done"|"blocked"), owned]
    evidences,
    verifyFinishedSeen, \* TRUE if verify.finished(evidenceId=Nil) was recorded
    \* Deterministic lease state + monotonic usedLeaseIds (prevents A -> B -> A reuse!)
    activeLease,        \* "none" | l \in LeaseIds
    usedLeaseIds,       \* Subset of LeaseIds ever granted
    \* Ghost history of observed outcomes per <<epoch, opId, reqHash>> & witness flags
    outcomeHistory,     \* Set of [epoch, opId, reqHash, outcome]
    leaseHistory,       \* Sequence-like set of [step, leaseId] grants
    wFirstEvidenceOk,
    wVerifyNullRecorded,
    wRejectedAcrossSnap,
    wStaleEpochFenced,
    wBlockedVerdictRejected,
    wLeaseABARejected

vars == <<stepCount, currentDedupEpoch, opOutcomes, snapOutcomes, snapEpoch,
          taskStatus, taskOwned, evidences, verifyFinishedSeen,
          activeLease, usedLeaseIds, outcomeHistory, leaseHistory,
          wFirstEvidenceOk, wVerifyNullRecorded, wRejectedAcrossSnap,
          wStaleEpochFenced, wBlockedVerdictRejected, wLeaseABARejected>>

Nil == "nil"

Init ==
    /\ stepCount               = 0
    /\ currentDedupEpoch       = 1
    /\ opOutcomes              = [k \in {} |-> Nil]
    /\ snapOutcomes            = [k \in {} |-> Nil]
    /\ snapEpoch               = 1
    /\ taskStatus              = "in_progress"
    /\ taskOwned               = CHOOSE o \in OwnedSets : TRUE
    /\ evidences               = [e \in {} |-> Nil]
    /\ verifyFinishedSeen      = FALSE
    /\ activeLease             = Nil
    /\ usedLeaseIds            = {}
    /\ outcomeHistory          = {}
    /\ leaseHistory            = {}
    /\ wFirstEvidenceOk        = FALSE
    /\ wVerifyNullRecorded     = FALSE
    /\ wRejectedAcrossSnap     = FALSE
    /\ wStaleEpochFenced       = FALSE
    /\ wBlockedVerdictRejected = FALSE
    /\ wLeaseABARejected       = FALSE

\* Contract A1 (CE-10): evidence.recorded allows first-time ok=TRUE or ok=FALSE
\* (and verdict="done" or "blocked") without requiring any prior ok=TRUE evidence!
RecordEvidence(eid, ok, verdict, owned) ==
    /\ stepCount < MaxSteps
    /\ eid \in {"ev1", "ev2"}
    /\ ok \in {TRUE, FALSE}
    /\ verdict \in {"done", "blocked"}
    /\ owned \in OwnedSets
    /\ eid \notin DOMAIN evidences
    \* Consistent evidence fact: ok=FALSE cannot claim verdict="done"
    /\ (~ok => verdict = "blocked")
    /\ evidences'        = (eid :> [ok |-> ok, verdict |-> verdict, owned |-> owned]) @@ evidences
    /\ wFirstEvidenceOk' = (wFirstEvidenceOk \/ (DOMAIN evidences = {}))
    /\ stepCount'        = stepCount + 1
    /\ UNCHANGED <<currentDedupEpoch, opOutcomes, snapOutcomes, snapEpoch,
                   taskStatus, taskOwned, verifyFinishedSeen,
                   activeLease, usedLeaseIds, outcomeHistory, leaseHistory,
                   wVerifyNullRecorded, wRejectedAcrossSnap, wStaleEpochFenced,
                   wBlockedVerdictRejected, wLeaseABARejected>>

\* Contract A2 (Round-3 I3): verify.finished allows evidenceId=Nil on abort and
\* NEVER marks taskStatus="done".
RecordVerifyFinishedNull ==
    /\ stepCount < MaxSteps
    /\ ~verifyFinishedSeen
    /\ verifyFinishedSeen'  = TRUE
    /\ wVerifyNullRecorded' = TRUE
    /\ stepCount'           = stepCount + 1
    /\ UNCHANGED <<currentDedupEpoch, opOutcomes, snapOutcomes, snapEpoch,
                   taskStatus, taskOwned, evidences,
                   activeLease, usedLeaseIds, outcomeHistory, leaseHistory,
                   wFirstEvidenceOk, wRejectedAcrossSnap, wStaleEpochFenced,
                   wBlockedVerdictRejected, wLeaseABARejected>>

\* Contract B (Round-3 B2 / CE-11 / CE-13): task.updated(status="done") with
\* composite (dedupEpoch, opId) outcome persistence and strict Gate validation.
SubmitTaskDone(epoch, opId, eid, payloadVerdict, reqOwned) ==
    /\ stepCount < MaxSteps
    /\ epoch \in 1..MaxEpoch
    /\ opId \in OpIds
    /\ eid \in {"ev1", "ev2"}
    /\ payloadVerdict \in {"done", "blocked"}
    /\ reqOwned \in OwnedSets
    /\ LET key == <<epoch, opId>>
           reqHash == <<eid, payloadVerdict, reqOwned>>
       IN IF epoch < currentDedupEpoch
          THEN \* Round-3 I2 / CE-11: single strict fence — ANY older epoch is fail-closed rejected!
               /\ wStaleEpochFenced' = TRUE
               /\ outcomeHistory'    = outcomeHistory \cup {[step |-> stepCount + 1, seenEpoch |-> currentDedupEpoch, epoch |-> epoch, opId |-> opId, reqHash |-> reqHash, outcome |-> "stale_epoch_rejected"]}
               /\ stepCount'         = stepCount + 1
               /\ UNCHANGED <<currentDedupEpoch, opOutcomes, snapOutcomes, snapEpoch,
                              taskStatus, taskOwned, evidences, verifyFinishedSeen,
                              activeLease, usedLeaseIds, leaseHistory,
                              wFirstEvidenceOk, wVerifyNullRecorded, wRejectedAcrossSnap,
                              wBlockedVerdictRejected, wLeaseABARejected>>
          ELSE IF epoch > currentDedupEpoch
               THEN UNCHANGED vars
          ELSE IF key \in DOMAIN opOutcomes
               THEN \* Duplicate (dedupEpoch, opId) in current epoch:
                    LET prev == opOutcomes[key]
                        out  == IF prev.reqHash /= reqHash THEN "rejected" ELSE prev.outcome
                    IN /\ outcomeHistory'      = outcomeHistory \cup {[step |-> stepCount + 1, seenEpoch |-> currentDedupEpoch, epoch |-> epoch, opId |-> opId, reqHash |-> reqHash, outcome |-> out]}
                       /\ wRejectedAcrossSnap' = (wRejectedAcrossSnap \/ (prev.outcome = "rejected" /\ key \in DOMAIN snapOutcomes))
                       /\ stepCount'           = stepCount + 1
                       /\ UNCHANGED <<currentDedupEpoch, opOutcomes, snapOutcomes, snapEpoch,
                                      taskStatus, taskOwned, evidences, verifyFinishedSeen,
                                      activeLease, usedLeaseIds, leaseHistory,
                                      wFirstEvidenceOk, wVerifyNullRecorded, wStaleEpochFenced,
                                      wBlockedVerdictRejected, wLeaseABARejected>>
               ELSE \* First execution of (epoch, opId): enforce ALL Contract B conditions (CE-13)!
                    LET validGate ==
                            /\ eid \in DOMAIN evidences
                            /\ evidences[eid].ok = TRUE
                            /\ payloadVerdict = "done"
                            /\ evidences[eid].verdict = "done"
                            /\ evidences[eid].owned = taskOwned
                            /\ reqOwned = taskOwned
                        outcome == IF validGate THEN "applied" ELSE "rejected"
                        okButBlocked ==
                            /\ eid \in DOMAIN evidences
                            /\ evidences[eid].ok = TRUE
                            /\ evidences[eid].verdict = "blocked"
                    IN /\ opOutcomes'              = (key :> [reqHash |-> reqHash, outcome |-> outcome]) @@ opOutcomes
                       /\ taskStatus'              = IF validGate THEN "done" ELSE taskStatus
                       /\ outcomeHistory'          = outcomeHistory \cup {[step |-> stepCount + 1, seenEpoch |-> currentDedupEpoch, epoch |-> epoch, opId |-> opId, reqHash |-> reqHash, outcome |-> outcome]}
                       /\ wBlockedVerdictRejected' = (wBlockedVerdictRejected \/ (okButBlocked /\ ~validGate))
                       /\ stepCount'               = stepCount + 1
                       /\ UNCHANGED <<currentDedupEpoch, snapOutcomes, snapEpoch,
                                      taskOwned, evidences, verifyFinishedSeen,
                                      activeLease, usedLeaseIds, leaseHistory,
                                      wFirstEvidenceOk, wVerifyNullRecorded, wRejectedAcrossSnap,
                                      wStaleEpochFenced, wLeaseABARejected>>

\* Snapshot persistence & recovery preserves opOutcomes (including rejected outcomes!).
TakeSnapshotAndRecover ==
    /\ stepCount < MaxSteps
    /\ DOMAIN opOutcomes /= {}
    /\ snapOutcomes' = opOutcomes
    /\ snapEpoch'    = currentDedupEpoch
    /\ opOutcomes'   = opOutcomes
    /\ stepCount'    = stepCount + 1
    /\ UNCHANGED <<currentDedupEpoch, taskStatus, taskOwned, evidences, verifyFinishedSeen,
                   activeLease, usedLeaseIds, outcomeHistory, leaseHistory,
                   wFirstEvidenceOk, wVerifyNullRecorded, wRejectedAcrossSnap,
                   wStaleEpochFenced, wBlockedVerdictRejected, wLeaseABARejected>>

\* Explicit operator dedup epoch bump archives old table; old-epoch requests become fenced!
AdvanceDedupEpoch ==
    /\ stepCount < MaxSteps
    /\ currentDedupEpoch < MaxEpoch
    /\ DOMAIN opOutcomes /= {}
    /\ currentDedupEpoch' = currentDedupEpoch + 1
    /\ opOutcomes'        = [k \in {} |-> Nil]
    /\ stepCount'         = stepCount + 1
    /\ UNCHANGED <<snapOutcomes, snapEpoch, taskStatus, taskOwned, evidences, verifyFinishedSeen,
                   activeLease, usedLeaseIds, outcomeHistory, leaseHistory,
                   wFirstEvidenceOk, wVerifyNullRecorded, wRejectedAcrossSnap,
                   wStaleEpochFenced, wBlockedVerdictRejected, wLeaseABARejected>>

\* Deterministic run lease acquire / reclaim enforcing global non-reuse across A -> B -> A!
AcquireOrReclaimLease(lid) ==
    /\ stepCount < MaxSteps
    /\ lid \in LeaseIds
    /\ IF lid \in usedLeaseIds
       THEN \* Reject reusing ANY previously granted leaseId (including A -> B -> A!)
            /\ wLeaseABARejected' = (wLeaseABARejected \/ (activeLease /= Nil /\ activeLease /= lid))
            /\ stepCount'         = stepCount + 1
            /\ UNCHANGED <<activeLease, usedLeaseIds, leaseHistory>>
       ELSE /\ activeLease'       = lid
            /\ usedLeaseIds'      = usedLeaseIds \cup {lid}
            /\ leaseHistory'      = leaseHistory \cup {[step |-> stepCount + 1, lid |-> lid]}
            /\ stepCount'         = stepCount + 1
            /\ UNCHANGED wLeaseABARejected
    /\ UNCHANGED <<currentDedupEpoch, opOutcomes, snapOutcomes, snapEpoch,
                   taskStatus, taskOwned, evidences, verifyFinishedSeen,
                   outcomeHistory, wFirstEvidenceOk, wVerifyNullRecorded,
                   wRejectedAcrossSnap, wStaleEpochFenced, wBlockedVerdictRejected>>

Next ==
    \/ \E eid \in {"ev1", "ev2"}, ok \in {TRUE, FALSE}, v \in {"done", "blocked"}, o \in OwnedSets :
           RecordEvidence(eid, ok, v, o)
    \/ RecordVerifyFinishedNull
    \/ \E ep \in 1..MaxEpoch, op \in OpIds, eid \in {"ev1", "ev2"}, pv \in {"done", "blocked"}, o \in OwnedSets :
           SubmitTaskDone(ep, op, eid, pv, o)
    \/ TakeSnapshotAndRecover
    \/ AdvanceDedupEpoch
    \/ \E l \in LeaseIds : AcquireOrReclaimLease(l)

Spec == Init /\ [][Next]_vars

----
\* Safety Invariants (CE-10, CE-11, CE-13 & A -> B -> A lease non-reuse)

\* 1. Task can NEVER be marked "done" unless committed evidence has ok=TRUE,
\*    verdict="done", and matching ownedFiles (blocks CE-13 & verify.finished).
NoDoneWithoutDoneVerdictAndOwnedFiles ==
    taskStatus = "done" =>
        \E eid \in DOMAIN evidences :
            /\ evidences[eid].ok = TRUE
            /\ evidences[eid].verdict = "done"
            /\ evidences[eid].owned = taskOwned

\* 2. CE-11: Within the same epoch retries return identical outcomes; a historically
\*    rejected (epoch, opId, reqHash) NEVER flips to "applied" across snapshots or
\*    dedupEpoch switches; any epoch < currentDedupEpoch returns "stale_epoch_rejected".
NoRejectedOutcomeFlip ==
    \A h1, h2 \in outcomeHistory :
        /\ (h1.epoch < h1.seenEpoch => h1.outcome = "stale_epoch_rejected")
        /\ (h1.epoch = h2.epoch /\ h1.opId = h2.opId /\ h1.reqHash = h2.reqHash) =>
               /\ (h1.seenEpoch = h2.seenEpoch => h1.outcome = h2.outcome)
               /\ (h1.outcome = "rejected" /\ h2.step > h1.step => h2.outcome /= "applied")

\* 3. Reviewer A -> B -> A lease non-reuse invariant: no leaseId is ever granted twice!
NoLeaseIdReuseAcrossRotations ==
    \A g1, g2 \in leaseHistory :
        g1.lid = g2.lid => g1.step = g2.step

Safety ==
    /\ NoDoneWithoutDoneVerdictAndOwnedFiles
    /\ NoRejectedOutcomeFlip
    /\ NoLeaseIdReuseAcrossRotations

\* Reachability Witnesses (B3 / I2)
WitnessCE10_FirstEvidenceRecorded == wFirstEvidenceOk /\ wVerifyNullRecorded
NotWitnessCE10_FirstEvidenceRecorded == ~WitnessCE10_FirstEvidenceRecorded

WitnessCE11_RejectedPreservedAndEpochFenced == wRejectedAcrossSnap /\ wStaleEpochFenced
NotWitnessCE11_RejectedPreservedAndEpochFenced == ~WitnessCE11_RejectedPreservedAndEpochFenced

WitnessCE13_OkButBlockedRejected == wBlockedVerdictRejected
NotWitnessCE13_OkButBlockedRejected == ~WitnessCE13_OkButBlockedRejected

WitnessLeaseABARejected == wLeaseABARejected
NotWitnessLeaseABARejected == ~WitnessLeaseABARejected

===============================================================================
