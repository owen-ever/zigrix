# CLI Specification

> Zigrix is a multi-project parallel task orchestration CLI.
> Runtime paths come from `zigrix.config.json` (`paths.*`).

## Design goals
- Typed, versioned commands with strict `--json` automation output
- Authoritative metadata snapshots and recoverable mutation flows
- Stored-principal authorization rather than caller role claims
- A closed Task, assignment, unit, and result-decision lifecycle
- Clear separation between requests and top-level transitions

## Task command model

Executable command hierarchy:

```text
zigrix task
├─ create
├─ list
├─ status <taskId>
├─ bind-orchestrator
├─ events [taskId]
├─ progress
├─ stale
├─ start <taskId>
├─ block <taskId>
├─ resume <taskId>
├─ finalize <taskId>
├─ report <taskId>
├─ block-request <taskId>
├─ requests <taskId>
├─ ack-block-request <taskId>
└─ reject-block-request <taskId>

zigrix worker
├─ prepare
├─ register
├─ submit
├─ resubmit
├─ approve
├─ reject
├─ expire
└─ reassign
```

Transport-specific flags are not part of this document until their integration signatures are stable. JSON command payloads use the binding fields below; clients must not synthesize missing values from role names or local configuration.

## Native runtime commands

```text
zigrix runtime
├─ codex-demo
├─ scenario-demo
└─ room-tail
```

`runtime codex-demo` requires `--title`, `--description`, and `--prompt`. It accepts `--project-dir`, `--task-id`, `--room-id`, `--codex-bin`, repeatable `--codex-arg`, `--timeout-ms` (1–600000 ms), and `--json`. Omitting `--codex-arg` invokes the configured Codex binary with `app-server`. Human mode prints the ordered room lifecycle and final result to stdout while the leader supervisor owns the provider child. JSON mode suppresses progress and emits exactly one final result object to stdout; stderr remains reserved for actionable failures.

A successful demo creates one Task and one room, opens exactly one orchestrator and one worker Codex session, persists accepted evidence and the digest-bound report, and reaches `REPORTED`. Authentication failure is a pre-bind outcome: the Task stays `OPEN`, the supervisor records an unresolved provider-auth request, the room records `ROOM_BLOCKED`, and the command returns an integration failure. Ambiguous provider delivery is fail-closed and is never retried automatically.
`runtime scenario-demo` requires `--title`, `--description`, and `--prompt`; `--repo` defaults to the current directory. It accepts `--codex-bin`, `--claude-bin`, `--timeout-ms` (1–600000 ms), and `--json`. It requires the local leader supervisor because its scheduler, live-session registry, and recovery handle are not available to an attached IPC client. It runs a Codex room and a Claude room in isolated worktrees, prints one result per room, and exits 5 when either room fails.

`runtime room-tail --room-id <id>` reads the append-only room observability log. It does not reconstruct or mutate authoritative Task or evidence state.

## Authority and binding fields

### Stored orchestrator commands

`START`, `BLOCK`, `RESUME`, `FINALIZE`, `REPORT`, worker preparation/registration, result decisions, expiry, and reassignment require:

```json
{
  "taskId": "DEV-20260713-001",
  "agentId": "orchestrator-agent",
  "sessionKey": "agent:orchestrator:main",
  "sessionId": "session-001",
  "bindingEpoch": 1
}
```

All values must exactly match the current stored orchestrator binding. A supplied `role` field is never authority.

### Worker result submission

`SUBMIT_UNIT_RESULT` carries result evidence and requires this exact active-assignment identity envelope:

```json
{
  "command": "SUBMIT_UNIT_RESULT",
  "taskId": "DEV-20260713-001",
  "agentId": "worker-agent",
  "sessionKey": "agent:worker:unit-01",
  "sessionId": "session-101",
  "runId": "run-101",
  "unitId": "unit-01",
  "assignmentEpoch": 2
}
```

Evidence bytes are supplied with this envelope through the integration transport; their transport field is intentionally not specified until that signature is stable. The store derives the immutable submission id, ordinal, canonical digest, byte length, and final artifact path. Clients do not choose or overwrite these values. A rejected current result may be resubmitted only by the same active epoch; the new submission gets the next ordinal and preserves prior history.

Workers cannot issue `START`, `BLOCK`, `RESUME`, `FINALIZE`, `REPORT`, approval/rejection, expiry, or reassignment.

## Assignment lifecycle

- `PREPARE_WORKER` is orchestrator-authorized and creates a `PREPARED` assignment epoch with immutable agent/unit/prompt identity.
- `REGISTER_WORKER` is orchestrator-authorized, activates that exact epoch, and records the session, run, unit, label, and project binding.
- `EXPIRE_ASSIGNMENT` is an orchestrator decision for a dead/missing or explicitly retired prepared/active assignment. It cannot erase a submitted result.
- `REASSIGN_WORKER` requires an expired epoch and creates epoch N+1. The prior worker binding remains immutable and invalid.
- No prepare/register/submit/expire/reassign command is accepted while the Task is `BLOCKED`, `DONE_PENDING_REPORT`, or `REPORTED`; pending recovery is still permitted.

## Result decisions and finalization

`APPROVE_UNIT_RESULT` and `REJECT_UNIT_RESULT` require the exact current submission id, digest, and artifact identity. Decisions are immutable. `FINALIZE` succeeds only when required units have orchestrator-accepted results and readiness/QA/security guards pass. It does not infer completion from worker ownership, session exit, or the existence of unapproved evidence.

## Operational requests

`block-request` and `stale-detected` append typed operational requests. They never change Task status or revision.

- `BLOCK_REQUEST` is operator-only and accepts `user_cancelled` or `operator_blocked`.
- `STALE_DETECTED` is emitted only by the private system stale detector with diagnostic/session facts.
- `ACK_BLOCK_REQUEST` is orchestrator-only and composes the real `BLOCK` transition.
- `REJECT_BLOCK_REQUEST` is orchestrator-only and resolves the request without a top-level transition.
- If the orchestrator is unavailable, status remains unchanged and status output reports `orchestrator_action_required`.

There is no direct stale-apply, force-status, worker-complete, or generic Task metadata setter.

## Idempotency and recovery

Every mutation carries a deterministic command id, payload digest, schema version, and expected revision. The store checks pending receipt/audit identity before revision validation.

- Same command id and payload resumes or returns the original receipt without a new revision.
- Same id with a different payload is `command_id_collision`.
- A different command while a pending commit exists is `pending_commit_conflict`.
- Failure proven before snapshot rename invocation may return `snapshotUnchanged:true`.
- Rename attempted/succeeded/unknown or any later evidence/audit/index/clear failure returns `recoverable_in_doubt`, `snapshotUnchanged:false`, and retry metadata.
- Recovery uses the immutable principal and event stored in `pendingCommit`; a caller cannot replace them.

## Storage and version policy

`<taskId>.meta.json` is the authoritative snapshot. `tasks.jsonl` is a typed/versioned audit diagnostic, and `index.json` is a rebuildable metadata projection. Neither is a source of truth.

Legacy v1 state is normalized in memory and folded into the first revision-1 v2 command. Legacy evidence is diagnostic only. Once a v2 snapshot exists, writable downgrade is unsupported; recovery and mutation require the same or a newer writer.

## Output and exit rules

- Human mode is concise and outcome-first.
- `--json` writes one valid JSON value to stdout.
- stderr is reserved for actionable diagnostics.
- `0`: success
- `1`: runtime/readiness failure
- `2`: configuration error
- `3`: validation error
- `4`: not found
- `5`: integration or recoverable in-doubt error