---------------------------- MODULE AnoStorage2x2 ----------------------------
\* Standalone TLA+ specification for ADR-019 §6.1-§6.3 storage safety (CE-5 & CE-8):
\*   - Universal 2x2 dual-pair authoritative metadata protocol (Pair A: A0, A1; Pair B: B0, B1)
\*     initialized with Pair B = gen 0, Pair A = gen 1.
\*   - Two-step write protocol:
\*       Step 1: write X0(gNext) + fsync
\*       Step 2: write X1(gNext) + fsync -> acknowledge gNext
\*   - Two-step WAL sealing:
\*       Write aligned WAL block at sealedLen+1 + fsync -> seal 2x2 wal-meta -> acknowledge
\*   - Fault Class A (power-loss torn write during Step 1, Step 2, or unsealed WAL tail)
\*     vs Fault Class B (post-ack media bit-rot on any slot, mid-log WAL corruption inside
\*     [1, sealedLen], or EIO).
\*   - Provable recovery matrix deciding {recovered(gen, walLen), halted(CLUSTER_CORRUPT_STORAGE)}.

EXTENDS Naturals, FiniteSets, Sequences, TLC

CONSTANTS MaxGen, MaxWalLen, MaxFaults

VARIABLES
    \* 2x2 metadata slots: each slot is [ok |-> TRUE, gen |-> g, walLen |-> w] or [ok |-> FALSE]
    a0, a1, b0, b1,
    \* Simulated WAL blocks 1..MaxWalLen: "empty" | "valid" | "unsealed_torn" | "corrupt"
    walBlocks,
    \* Writer progress phase
    phase,          \* "idle" | "wal_written" | "step1_done" | "crashed" | "recovered" | "halted"
    pendingGen,
    pendingWalLen,
    \* Highest externally acknowledged generation & WAL sealed length (ground truth!)
    ackedGen,
    ackedWalLen,
    eioFault,
    faultCount,
    \* Recovery outcome & ghost witness flags
    recoveredGen,
    recoveredWalLen,
    wUnsealedTailRecovered,
    wMidLogHalted,
    wStep1TornRecovered,
    wStep2RollForward,
    wPostAckX0Halted

vars == <<a0, a1, b0, b1, walBlocks, phase, pendingGen, pendingWalLen,
          ackedGen, ackedWalLen, eioFault, faultCount,
          recoveredGen, recoveredWalLen,
          wUnsealedTailRecovered, wMidLogHalted, wStep1TornRecovered,
          wStep2RollForward, wPostAckX0Halted>>

Slot(g, w) == [ok |-> TRUE, gen |-> g, walLen |-> w]
CorruptSlot == [ok |-> FALSE, gen |-> 0, walLen |-> 0]

AbsDiff(x, y) == IF x >= y THEN x - y ELSE y - x

PairIntact(s0, s1) == s0.ok /\ s1.ok /\ s0.gen = s1.gen /\ s0.walLen = s1.walLen

HasMidLogCorruption(wLen) == \E k \in 1..wLen : walBlocks[k] /= "valid"
HasUnsealedTail(wLen) == \E k \in (wLen + 1)..MaxWalLen : walBlocks[k] /= "empty"

Init ==
    /\ a0                     = Slot(1, 0)
    /\ a1                     = Slot(1, 0)
    /\ b0                     = Slot(0, 0)
    /\ b1                     = Slot(0, 0)
    /\ walBlocks              = [k \in 1..MaxWalLen |-> "empty"]
    /\ phase                  = "idle"
    /\ pendingGen             = 1
    /\ pendingWalLen          = 0
    /\ ackedGen               = 1
    /\ ackedWalLen            = 0
    /\ eioFault               = FALSE
    /\ faultCount             = 0
    /\ recoveredGen           = 1
    /\ recoveredWalLen        = 0
    /\ wUnsealedTailRecovered = FALSE
    /\ wMidLogHalted          = FALSE
    /\ wStep1TornRecovered    = FALSE
    /\ wStep2RollForward      = FALSE
    /\ wPostAckX0Halted       = FALSE

\* Step 0 of WAL append: write aligned WAL record at ackedWalLen + 1 + fsync WAL.
WriteAndFsyncWalBlock ==
    /\ phase = "idle"
    /\ ackedGen < MaxGen
    /\ ackedWalLen < MaxWalLen
    /\ LET nextW == ackedWalLen + 1
       IN /\ walBlocks'     = [walBlocks EXCEPT ![nextW] = "valid"]
          /\ pendingGen'    = ackedGen + 1
          /\ pendingWalLen' = nextW
          /\ phase'         = "wal_written"
    /\ UNCHANGED <<a0, a1, b0, b1, ackedGen, ackedWalLen, eioFault, faultCount,
                   recoveredGen, recoveredWalLen,
                   wUnsealedTailRecovered, wMidLogHalted, wStep1TornRecovered,
                   wStep2RollForward, wPostAckX0Halted>>

\* Power loss during unsealed WAL write (torn tail beyond sealedEndOffset -> CE-5).
CrashWithTornUnsealedTail ==
    /\ phase = "idle"
    /\ ackedWalLen < MaxWalLen
    /\ faultCount < MaxFaults
    /\ LET nextW == ackedWalLen + 1
       IN /\ walBlocks'  = [walBlocks EXCEPT ![nextW] = "unsealed_torn"]
          /\ phase'      = "crashed"
          /\ faultCount' = faultCount + 1
    /\ UNCHANGED <<a0, a1, b0, b1, pendingGen, pendingWalLen, ackedGen, ackedWalLen,
                   eioFault, recoveredGen, recoveredWalLen,
                   wUnsealedTailRecovered, wMidLogHalted, wStep1TornRecovered,
                   wStep2RollForward, wPostAckX0Halted>>

\* Crash cleanly after WAL write but before meta Step 1 (valid unsealed block beyond sealedEndOffset).
CrashAfterWalBeforeMeta ==
    /\ phase = "wal_written"
    /\ faultCount < MaxFaults
    /\ phase'      = "crashed"
    /\ faultCount' = faultCount + 1
    /\ UNCHANGED <<a0, a1, b0, b1, walBlocks, pendingGen, pendingWalLen, ackedGen, ackedWalLen,
                   eioFault, recoveredGen, recoveredWalLen,
                   wUnsealedTailRecovered, wMidLogHalted, wStep1TornRecovered,
                   wStep2RollForward, wPostAckX0Halted>>

\* Step 1 of 2x2 meta write succeeds (X0 := pendingGen, fsync).
FinishMetaStep1 ==
    /\ phase = "wal_written"
    /\ LET targetA == (pendingGen % 2 = 1)
           slot == Slot(pendingGen, pendingWalLen)
       IN /\ a0'    = IF targetA THEN slot ELSE a0
          /\ b0'    = IF targetA THEN b0 ELSE slot
          /\ phase' = "step1_done"
    /\ UNCHANGED <<a1, b1, walBlocks, pendingGen, pendingWalLen, ackedGen, ackedWalLen,
                   eioFault, faultCount, recoveredGen, recoveredWalLen,
                   wUnsealedTailRecovered, wMidLogHalted, wStep1TornRecovered,
                   wStep2RollForward, wPostAckX0Halted>>

\* Fault Class A: Power loss tears Step 1 (X0 becomes corrupt while X1 remains gPrev-1).
CrashTearMetaStep1 ==
    /\ phase = "wal_written"
    /\ faultCount < MaxFaults
    /\ LET targetA == (pendingGen % 2 = 1)
       IN /\ a0'         = IF targetA THEN CorruptSlot ELSE a0
          /\ b0'         = IF targetA THEN b0 ELSE CorruptSlot
          /\ phase'      = "crashed"
          /\ faultCount' = faultCount + 1
    /\ UNCHANGED <<a1, b1, walBlocks, pendingGen, pendingWalLen, ackedGen, ackedWalLen,
                   eioFault, recoveredGen, recoveredWalLen,
                   wUnsealedTailRecovered, wMidLogHalted, wStep1TornRecovered,
                   wStep2RollForward, wPostAckX0Halted>>

\* Step 2 of 2x2 meta write succeeds (X1 := pendingGen, fsync) -> ACKNOWLEDGE to Raft!
FinishMetaStep2AndAck ==
    /\ phase = "step1_done"
    /\ LET targetA == (pendingGen % 2 = 1)
           slot == Slot(pendingGen, pendingWalLen)
       IN /\ a1'          = IF targetA THEN slot ELSE a1
          /\ b1'          = IF targetA THEN b1 ELSE slot
          /\ ackedGen'    = pendingGen
          /\ ackedWalLen' = pendingWalLen
          /\ phase'       = "idle"
    /\ UNCHANGED <<a0, b0, walBlocks, pendingGen, pendingWalLen, eioFault, faultCount,
                   recoveredGen, recoveredWalLen,
                   wUnsealedTailRecovered, wMidLogHalted, wStep1TornRecovered,
                   wStep2RollForward, wPostAckX0Halted>>

\* Fault Class A: Power loss interrupts or tears Step 2 (X0=gNext intact, X1=gOld or corrupt).
CrashTearMetaStep2(tearX1) ==
    /\ phase = "step1_done"
    /\ faultCount < MaxFaults
    /\ tearX1 \in {TRUE, FALSE}
    /\ LET targetA == (pendingGen % 2 = 1)
       IN /\ a1'         = IF targetA /\ tearX1 THEN CorruptSlot ELSE a1
          /\ b1'         = IF (~targetA) /\ tearX1 THEN CorruptSlot ELSE b1
          /\ phase'      = "crashed"
          /\ faultCount' = faultCount + 1
    /\ UNCHANGED <<a0, b0, walBlocks, pendingGen, pendingWalLen, ackedGen, ackedWalLen,
                   eioFault, recoveredGen, recoveredWalLen,
                   wUnsealedTailRecovered, wMidLogHalted, wStep1TornRecovered,
                   wStep2RollForward, wPostAckX0Halted>>

\* Fault Class B (CE-8): Post-ack silent media corruption hits one metadata slot, then crash.
InjectPostAckMetaCorruption(which) ==
    /\ phase = "idle"
    /\ faultCount < MaxFaults
    /\ which \in {"a0", "a1", "b0", "b1"}
    /\ a0'         = IF which = "a0" THEN CorruptSlot ELSE a0
    /\ a1'         = IF which = "a1" THEN CorruptSlot ELSE a1
    /\ b0'         = IF which = "b0" THEN CorruptSlot ELSE b0
    /\ b1'         = IF which = "b1" THEN CorruptSlot ELSE b1
    /\ phase'      = "crashed"
    /\ faultCount' = faultCount + 1
    /\ UNCHANGED <<walBlocks, pendingGen, pendingWalLen, ackedGen, ackedWalLen,
                   eioFault, recoveredGen, recoveredWalLen,
                   wUnsealedTailRecovered, wMidLogHalted, wStep1TornRecovered,
                   wStep2RollForward, wPostAckX0Halted>>

\* Fault Class B (CE-5): Mid-log WAL corruption inside [1, ackedWalLen], then crash.
InjectMidLogWalCorruption(k) ==
    /\ phase = "idle"
    /\ ackedWalLen >= 1
    /\ k \in 1..ackedWalLen
    /\ faultCount < MaxFaults
    /\ walBlocks'  = [walBlocks EXCEPT ![k] = "corrupt"]
    /\ phase'      = "crashed"
    /\ faultCount' = faultCount + 1
    /\ UNCHANGED <<a0, a1, b0, b1, pendingGen, pendingWalLen, ackedGen, ackedWalLen,
                   eioFault, recoveredGen, recoveredWalLen,
                   wUnsealedTailRecovered, wMidLogHalted, wStep1TornRecovered,
                   wStep2RollForward, wPostAckX0Halted>>

\* Fault Class B: EIO on storage read.
InjectReadEIO ==
    /\ phase = "idle"
    /\ faultCount < MaxFaults
    /\ eioFault'   = TRUE
    /\ phase'      = "crashed"
    /\ faultCount' = faultCount + 1
    /\ UNCHANGED <<a0, a1, b0, b1, walBlocks, pendingGen, pendingWalLen, ackedGen, ackedWalLen,
                   recoveredGen, recoveredWalLen,
                   wUnsealedTailRecovered, wMidLogHalted, wStep1TornRecovered,
                   wStep2RollForward, wPostAckX0Halted>>

\* Provable 2x2 Recovery + WAL sealed-region scan (ADR-019 §6.1-§6.3, R3, CE-5, CE-8).
Recover ==
    /\ phase = "crashed"
    /\ LET aOk == PairIntact(a0, a1)
           bOk == PairIntact(b0, b1)
           \* Case 1: both pairs intact with |gA - gB| = 1
           bothOk == aOk /\ bOk /\ AbsDiff(a0.gen, b0.gen) = 1
           winBoth == IF a0.gen > b0.gen THEN a0 ELSE b0
           \* Case 2: exactly one pair intact (Y = gPrev >= 1); inspect X = (x0, x1)
           oneOk == (aOk /\ ~bOk) \/ (~aOk /\ bOk)
           ySlot == IF aOk THEN a0 ELSE b0
           x0    == IF aOk THEN b0 ELSE a0
           x1    == IF aOk THEN b1 ELSE a1
           gPrev == ySlot.gen
           step1Torn == oneOk /\ gPrev >= 1 /\ (~x0.ok) /\ x1.ok /\ x1.gen = gPrev - 1
           step2Roll == oneOk /\ gPrev >= 1 /\ x0.ok /\ x0.gen = gPrev + 1 /\ ((~x1.ok) \/ x1.gen = gPrev - 1)
           postAckX0 == oneOk /\ gPrev >= 1 /\ (~x0.ok) /\ x1.ok /\ x1.gen = gPrev + 1
           metaOk == (~eioFault) /\ (bothOk \/ step1Torn \/ step2Roll)
           chosenGen == IF bothOk THEN winBoth.gen ELSE IF step1Torn THEN ySlot.gen ELSE x0.gen
           chosenWal == IF bothOk THEN winBoth.walLen ELSE IF step1Torn THEN ySlot.walLen ELSE x0.walLen
           walOk == metaOk /\ ~HasMidLogCorruption(chosenWal)
       IN IF walOk
          THEN /\ phase'                  = "recovered"
               /\ recoveredGen'           = chosenGen
               /\ recoveredWalLen'        = chosenWal
               /\ wUnsealedTailRecovered' = (wUnsealedTailRecovered \/ HasUnsealedTail(chosenWal))
               /\ wStep1TornRecovered'    = (wStep1TornRecovered \/ step1Torn)
               /\ wStep2RollForward'      = (wStep2RollForward \/ step2Roll)
               /\ UNCHANGED <<wMidLogHalted, wPostAckX0Halted>>
          ELSE /\ phase'            = "halted"
               /\ wMidLogHalted'    = (wMidLogHalted \/ (metaOk /\ HasMidLogCorruption(chosenWal)))
               /\ wPostAckX0Halted' = (wPostAckX0Halted \/ postAckX0)
               /\ UNCHANGED <<recoveredGen, recoveredWalLen,
                              wUnsealedTailRecovered, wStep1TornRecovered, wStep2RollForward>>
    /\ UNCHANGED <<a0, a1, b0, b1, walBlocks, pendingGen, pendingWalLen,
                   ackedGen, ackedWalLen, eioFault, faultCount>>

Next ==
    \/ WriteAndFsyncWalBlock
    \/ CrashWithTornUnsealedTail
    \/ CrashAfterWalBeforeMeta
    \/ FinishMetaStep1
    \/ CrashTearMetaStep1
    \/ FinishMetaStep2AndAck
    \/ \E t \in {TRUE, FALSE} : CrashTearMetaStep2(t)
    \/ \E s \in {"a0", "a1", "b0", "b1"} : InjectPostAckMetaCorruption(s)
    \/ \E k \in 1..MaxWalLen : InjectMidLogWalCorruption(k)
    \/ InjectReadEIO
    \/ Recover

Spec == Init /\ [][Next]_vars

----
\* Safety Invariants (CE-5 & CE-8)

\* 1. Recovery NEVER silently rolls back any externally acknowledged generation or WAL prefix!
NoAcknowledgedRollback ==
    phase = "recovered" =>
        /\ recoveredGen >= ackedGen
        /\ recoveredWalLen >= ackedWalLen

\* 2. Mid-log corruption inside [1, recoveredWalLen] NEVER recovers (must halt, never truncate!).
MidLogCorruptionMustHalt ==
    phase = "recovered" => ~HasMidLogCorruption(recoveredWalLen)

\* 3. EIO NEVER recovers.
EioMustHalt ==
    phase = "recovered" => ~eioFault

Safety ==
    /\ NoAcknowledgedRollback
    /\ MidLogCorruptionMustHalt
    /\ EioMustHalt

\* Reachability Witnesses (B3 / I2)
WitnessCE5_UnsealedTailIgnored == wUnsealedTailRecovered
NotWitnessCE5_UnsealedTailIgnored == ~WitnessCE5_UnsealedTailIgnored

WitnessCE5_MidLogHalted == wMidLogHalted
NotWitnessCE5_MidLogHalted == ~WitnessCE5_MidLogHalted

WitnessCE8_Step1TornRecovered == wStep1TornRecovered
NotWitnessCE8_Step1TornRecovered == ~WitnessCE8_Step1TornRecovered

WitnessCE8_Step2RollForward == wStep2RollForward
NotWitnessCE8_Step2RollForward == ~WitnessCE8_Step2RollForward

WitnessCE8_PostAckX0Halted == wPostAckX0Halted
NotWitnessCE8_PostAckX0Halted == ~WitnessCE8_PostAckX0Halted

===============================================================================
