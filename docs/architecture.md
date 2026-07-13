# Architecture

## Layers

### 1. CLI layer
- Parses arguments and emits strict text or JSON results.
- Resolves invocation identity into closed bootstrap, orchestrator, worker, operator, or system principals.
- Exposes typed Task commands; it does not expose a generic status or metadata setter.

### 2. Task command layer
- Validates command schema/version, command id, payload digest, expected revision, authority, and the closed transition table.
- Resolves authority from stored bindings under the Task lock. Caller role strings are never authority.
- Allows only the stored `OrchestratorPrincipal` to decide top-level `START`, `BLOCK`, `RESUME`, `FINALIZE`, and `REPORT`.
- Allows a `WorkerPrincipal` only to submit a result for its exact active task/agent/session/sessionId/run/unit/assignment epoch.
- Records operator `BLOCK_REQUEST` and system `STALE_DETECTED` as operational requests without changing snapshot status or revision.
- Owns assignment `PREPARE_WORKER`, `REGISTER_WORKER`, `EXPIRE_ASSIGNMENT`, and `REASSIGN_WORKER`, plus submission approval/rejection/resubmission.

### 3. Store and evidence layer
- Persists the authoritative `<taskId>.meta.json` snapshot and human-readable `<taskId>.md` specification.
- Serializes same-Task changes with a Task lock, then serializes typed audit and index publication with a global lock.
- Uses deterministic pending receipts for CREATE, ordinary commands, evidence finalization, audit, and index recovery.
- Stages submission evidence, finalizes it without overwrite, and records immutable id/ordinal/digest/length/artifact identity.
- Treats `tasks.jsonl` as a typed/versioned audit diagnostic and `index.json` as a rebuildable projection, not as sources of truth.

### 4. Integration layer
- Bridges dispatch, workers, evidence, finalization, reporting, dashboard cancellation, and stale detection through typed commands.
- Dashboard cancellation invokes `BLOCK_REQUEST`; stale policy emits `STALE_DETECTED`. Neither writes Task metadata.
- Finalization consumes orchestrator-approved unit results and never auto-completes a unit from ownership or session exit.

## Runtime state model

```text
~/.zigrix/zigrix.config.json
<paths.baseDir>/
├─ tasks/
│  ├─ <taskId>.meta.json    # authoritative versioned snapshot
│  └─ <taskId>.md           # human-readable specification
├─ evidence/                # immutable unit submissions
├─ prompts/
├─ rules/
├─ runs/
├─ tasks.jsonl              # typed/versioned audit diagnostics
└─ index.json               # metadata-derived projection
```

Zigrix state is global because one Task may span projects. Project paths are stored as assignment context, not as authority.

## Authority model

- `BootstrapPrincipal`: private composition capability for CREATE and initial orchestrator binding.
- `OrchestratorPrincipal`: exact stored agent/session/sessionId/binding epoch.
- `WorkerPrincipal`: exact active task/agent/session/sessionId/run/unit/assignment epoch.
- `OperatorPrincipal`: local boundary for constrained repair and `BLOCK_REQUEST` only.
- `SystemPrincipal`: private stale-detection and recovery capability; it emits `STALE_DETECTED` only.

A request does not become a transition. Only the current stored orchestrator can acknowledge a block request and compose the actual `BLOCK` command. When that orchestrator is absent, status remains unchanged.

## Commit and compatibility model

The metadata snapshot is authoritative. CREATE and every later authoritative command publish snapshot, immutable typed/versioned audit, and fresh index through `pendingCommit`. Once snapshot rename is invoked, failure is recoverable in-doubt rather than safely unchanged. Retry requires the same command id and payload.

Legacy v1 normalization is folded into the first v2 command. Any v2 snapshot establishes a roll-forward-only boundary: older writers may read diagnostics but must not mutate or downgrade the state.