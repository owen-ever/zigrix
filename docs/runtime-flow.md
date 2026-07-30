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

## Native gateway golden path

`zigrix runtime codex-demo` starts or attaches to the single `NativeGatewaySupervisor`, authenticates its loopback IPC with a private token, and runs the W1 Codex path entirely on the native gateway runtime. The token remains under the configured runtime directory. The Unix socket uses `runtime/supervisor.sock` when the path fits the platform limit and otherwise uses a deterministic, user-private `/tmp/zigrix-supervisor-<uid>/` endpoint. The demo uses one shared checkout guarded by a single writer lease, one room, and exactly two distinct Codex app-server threads: one orchestrator session and one worker session.

The terminal room log records `ROOM_CREATED`, `ORCHESTRATOR_SESSION`, `TASK_BOUND`, `TASK_STARTED`, `WORKER_PREPARED`, `WORKER_SPAWNED`, `WORKER_REGISTERED`, `UNIT_SUBMITTED`, `UNIT_APPROVED`, `TASK_FINALIZED`, and `TASK_REPORTED` in order. The authoritative Task snapshot and accepted evidence remain the source of truth; the room log is an append-only observability surface.
Room manifest publication and room-event append/read share one per-room lock. Every append must match the current manifest's task and lease epoch. Supervisor adoption advances the manifest lease; only a typed `ROOM_ADOPTED` record carrying the previous epoch may roll the event log onto the newer lease, so stale writers cannot append after adoption.

Codex authentication is checked before orchestrator binding. A missing login leaves the new Task `OPEN`, records an unresolved System `BLOCK_REQUEST(provider_auth)`, and records `ROOM_BLOCKED` with `stage: pre_bind`. Mutating Codex app-server requests are at-most-once: transport loss after a write records `DELIVERY_UNKNOWN`, stops the room, and is never replayed automatically. Successful execution persists `_merged.json` and `_report.md`; the SHA-256 digest of the exact report bytes is bound into the `REPORT` command before the Task reaches `REPORTED`.
## W2 scenario rooms

`zigrix runtime scenario-demo` runs two independent rooms in parallel against separate linked worktrees. Each worktree is created under the repository lock, recorded with its repository identity and immutable base SHA before room creation, and used as the provider working directory. Scheduler admission occurs before every orchestrator or worker session opens; provider-auth failures block only that scheduled room and append `ROOM_BLOCKED`.

Before `FINALIZE`, the rendered report is extended with repository identity, base SHA, branch, worktree HEAD SHA, and worktree path. Those exact bytes are persisted as `_report.md` and digest-bound to `REPORT`. Live provider sessions are registered by `transport:sessionId` only for their lifetime, which is the boundary used by room steering.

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
The native coordinator retries only recoverable CREATE/BIND/START outcomes. On retry, the pipeline recognizes an exact persisted orchestrator binding or `IN_PROGRESS` state and skips the already committed BIND or START effect; mismatched persisted identity fails closed.

## Version boundary

Legacy v1 is normalized in memory and folded into the first v2 revision. The v2 metadata snapshot remains authoritative; legacy evidence is diagnostic only. Once any v2 snapshot exists, state is roll-forward-only: an older writer or writable downgrade must be rejected.