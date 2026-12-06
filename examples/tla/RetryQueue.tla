---- MODULE RetryQueue ----
EXTENDS Integers

VARIABLES status, attempts, maxAttempts

vars == <<status, attempts, maxAttempts>>

Init ==
  /\ status = "queued"
  /\ attempts = 0
  /\ maxAttempts = 3

Dispatch ==
  /\ (status = "queued" /\ attempts < maxAttempts)
  /\ status' = "running"
  /\ attempts' = attempts + 1
  /\ UNCHANGED maxAttempts

Succeed ==
  /\ (status = "running")
  /\ status' = "done"
  /\ UNCHANGED <<attempts, maxAttempts>>

FailAndRetry ==
  /\ (status = "running" /\ attempts < maxAttempts)
  /\ status' = "queued"
  /\ UNCHANGED <<attempts, maxAttempts>>

MoveToDeadLetter ==
  /\ (status = "running" /\ attempts >= maxAttempts)
  /\ status' = "dead"
  /\ UNCHANGED <<attempts, maxAttempts>>

Next ==
  \/ Dispatch
  \/ Succeed
  \/ FailAndRetry
  \/ MoveToDeadLetter

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ status \in {"queued", "running", "done", "dead"}
  /\ attempts \in {0, 1, 2, 3}

AttemptsWithinBound == attempts >= 0 /\ attempts <= maxAttempts
DeadLetterOnlyWhenExhausted == status = "dead" => attempts = maxAttempts

====
