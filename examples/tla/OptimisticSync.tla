---- MODULE OptimisticSync ----
EXTENDS Integers

VARIABLES diskRev, uiBase, botBase, uiSaved, botSaved, lostUpdates

vars == <<diskRev, uiBase, botBase, uiSaved, botSaved, lostUpdates>>

Init ==
  /\ diskRev = 0
  /\ uiBase = 0
  /\ botBase = -1
  /\ uiSaved = FALSE
  /\ botSaved = FALSE
  /\ lostUpdates = 0

BotRead ==
  /\ (~botSaved /\ botBase = -1)
  /\ botBase' = diskRev
  /\ UNCHANGED <<diskRev, uiBase, uiSaved, botSaved, lostUpdates>>

UiCommitOk ==
  /\ (~uiSaved /\ uiBase = diskRev)
  /\ diskRev' = diskRev + 1
  /\ uiSaved' = TRUE
  /\ UNCHANGED <<uiBase, botBase, botSaved, lostUpdates>>

UiConflictReload ==
  /\ (~uiSaved /\ uiBase < diskRev)
  /\ uiBase' = diskRev
  /\ UNCHANGED <<diskRev, botBase, uiSaved, botSaved, lostUpdates>>

BotCommitOk ==
  /\ (~botSaved /\ botBase = diskRev)
  /\ diskRev' = diskRev + 1
  /\ botSaved' = TRUE
  /\ UNCHANGED <<uiBase, botBase, uiSaved, lostUpdates>>

BotConflictReload ==
  /\ (~botSaved /\ botBase >= 0 /\ botBase < diskRev)
  /\ botBase' = diskRev
  /\ UNCHANGED <<diskRev, uiBase, uiSaved, botSaved, lostUpdates>>

Next ==
  \/ BotRead
  \/ UiCommitOk
  \/ UiConflictReload
  \/ BotCommitOk
  \/ BotConflictReload

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ diskRev \in {0, 1, 2}
  /\ uiBase \in {0, 1}
  /\ botBase \in {-1, 0, 1}
  /\ uiSaved \in {FALSE, TRUE}
  /\ botSaved \in {FALSE, TRUE}
  /\ lostUpdates \in {0, 1}

NoLostUpdates == lostUpdates = 0
RevisionMatchesCommits == diskRev = (IF uiSaved THEN 1 ELSE 0) + (IF botSaved THEN 1 ELSE 0)

====
