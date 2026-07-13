# State Layout

## Directory shape

```text
~/.zigrix/zigrix.config.json
<paths.baseDir>/
├─ tasks/
│  ├─ <taskId>.meta.json          # authoritative metadata snapshot
│  └─ <taskId>.md                 # human-readable task specification
├─ evidence/
│  └─ <taskId>/
│     └─ <unitId>/                # immutable submitted artifacts
├─ prompts/
├─ rules/
├─ runs/
├─ tasks.jsonl                    # typed/versioned audit diagnostics
└─ index.json                     # rebuildable metadata projection
```

Runtime locations are resolved from `zigrix.config.json` `paths.*`; persisted diagnostic paths are not authority.

## Authority and projections

- `tasks/<taskId>.meta.json` is the authoritative Task snapshot. It contains schema version, revision, top-level status, stored orchestrator binding, units, immutable assignment epochs, submissions/decisions, operational requests, and any `pendingCommit`.
- `tasks/<taskId>.md` is the human-readable specification. Editing it does not grant transition authority.
- Submitted evidence is immutable and addressed by the submission id/digest recorded in metadata. Only orchestrator-accepted evidence enters the merged/report view.
- `tasks.jsonl` is a typed, versioned audit stream. It is not a source of truth and is not replayed to reconstruct Task state.
- `index.json` is rebuilt from authoritative metadata snapshots and may be regenerated.
- Prompt and run records are execution support files, not Task authority.

## Pending publication

A command publishes one semantic revision through these durable phases:

```text
SNAPSHOT_WRITTEN
  -> EVIDENCE_DURABLE       # SUBMIT_UNIT_RESULT only
  -> AUDIT_DURABLE
  -> INDEX_DURABLE
  -> pending cleared
```

`CREATE_TASK` starts with a revision-0 pending snapshot and uses the same audit/index recovery model. Any operation taking the Task lock first recovers a pending CREATE or command; later commands cannot overtake it.

Snapshot rename invocation is the point of no return. Failures before that syscall boundary may be proven unchanged. Rename attempted/succeeded/unknown and all later failures are in-doubt and require same-command recovery. Pending state and artifacts must be preserved for diagnosis; do not manually edit metadata, audit, evidence, or index to clear it.

## Assignment and submission records

- Every assignment has an immutable epoch and a current pointer.
- `PREPARE_WORKER` creates a `PREPARED` epoch; `REGISTER_WORKER` makes it `ACTIVE`.
- Worker submission is valid only for the exact stored task/agent/session/sessionId/run/unit/epoch binding.
- Approval/rejection records and submission ordinals are immutable.
- `EXPIRE_ASSIGNMENT` preserves the old epoch. `REASSIGN_WORKER` creates the next epoch and invalidates the old worker principal.

## Legacy and recovery guidance

Legacy v1 snapshots are read only for bounded normalization. The first valid typed command folds normalization into one v2 revision and audit record. Legacy evidence remains diagnostic and cannot establish acceptance. A v2 snapshot makes the store roll-forward-only; use the same or newer writer to recover it.

If `index.json` is stale, rebuild it from metadata. Do not treat `tasks.jsonl` as authoritative, use a generic metadata setter, directly edit status/revision/bindings, or wipe state to bypass an in-doubt commit.