# Runtime Flow

## Authoritative lifecycle

Task metadata snapshots (`tasks/<taskId>.meta.json`) are authoritative. Every mutation is a typed, versioned command with an immutable audit record. The audit stream and `index.json` are diagnostics/projections; neither reconstructs or overrides a snapshot.

1. `CREATE_TASK` publishes the revision-0 `OPEN` snapshot, audit record, and index through a recoverable pending commit.
2. `BIND_ORCHESTRATOR` stores the exact orchestrator agent/session/sessionId/binding epoch.
3. The stored orchestrator issues `START`.
4. For each unit, the stored orchestrator issues `PREPARE_WORKER`, then `REGISTER_WORKER`.
5. The exactly bound worker issues `SUBMIT_UNIT_RESULT`.
6. The stored orchestrator issues `APPROVE_UNIT_RESULT` or `REJECT_UNIT_RESULT`; a rejected result may be resubmitted by the same active assignment with the next immutable ordinal.
7. After every required unit has an accepted result, the stored orchestrator issues `FINALIZE`, then `REPORT`.

Only the stored orchestrator binding may commit top-level `START`, `BLOCK`, `RESUME`, `FINALIZE`, or `REPORT`. A caller-supplied role or local identity is not authority.

## Top-level states

```text
OPEN -> IN_PROGRESS -> BLOCKED -> IN_PROGRESS
                    \-> DONE_PENDING_REPORT -> REPORTED
```

Transitions are closed and revision-checked. Workers never complete a Task or directly change a top-level status. `FINALIZE` consumes accepted unit results; it does not auto-close units by owner or by session termination.

## Unit and assignment epochs

Assignments are immutable epoch records:

```text
PREPARED -> ACTIVE -> EXPIRED
                    \-> SUPERSEDED
```

Units use:

```text
OPEN -> PREPARED -> IN_PROGRESS -> SUBMITTED -> DONE
                         ^              |
                         |              v
                         +------- BLOCKED_RESULT
```

- `PREPARE_WORKER` creates epoch N and binds the intended agent/unit and immutable prompt digest.
- `REGISTER_WORKER` activates that exact epoch with its session, run, unit, label, and project binding.
- `SUBMIT_UNIT_RESULT` requires the exact stored task/agent/session/sessionId/run/unit/assignment epoch.
- Approval and rejection reference the exact current submission id, digest, and artifact.
- Rejection preserves history. Resubmission creates ordinal N+1 on the same active epoch.
- A lost worker does not complete or release its unit. The orchestrator must issue `EXPIRE_ASSIGNMENT`, then `REASSIGN_WORKER`, which creates epoch N+1. The old worker principal can no longer submit.
- `BLOCKED`, `DONE_PENDING_REPORT`, and `REPORTED` accept no new prepare, register, submit, expire, or reassign operation. Recovery of an existing pending commit remains allowed.

## Cancellation and stale detection

Operators and the system create requests; they do not change Task status or revision:

- `BLOCK_REQUEST` is an operator request with reason `user_cancelled` or `operator_blocked`.
- `STALE_DETECTED` is a system diagnostic request for an `IN_PROGRESS` Task.
- The stored orchestrator may reject a request or acknowledge it. Acknowledgment composes the actual orchestrator-authorized `BLOCK` transition.
- If the orchestrator is unavailable, the request remains visible and the Task remains unchanged with `orchestrator_action_required`.

There is no direct `stale --apply` status mutation and no timeout-based authority escalation.

## Pending commit recovery

CREATE and every authoritative command use a deterministic command id and payload digest. Snapshot publication, optional evidence finalization, audit append, and index rebuild are tracked by `pendingCommit`.

A failure proven before snapshot rename is attempted may report the snapshot unchanged. From the instant rename is invoked, any error is `recoverable_in_doubt` with `snapshotUnchanged:false`; the same command id and identical payload must recover it. A changed payload collides, and another command cannot overtake the pending commit.

## Version boundary

Legacy v1 is normalized in memory and folded into the first v2 revision. The v2 metadata snapshot remains authoritative; legacy evidence is diagnostic only. Once any v2 snapshot exists, state is roll-forward-only: an older writer or writable downgrade must be rejected.