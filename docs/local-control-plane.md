# Local Goal control plane

The local factory is `createLocalControlPlane({ paths, runtimeManifest? })`.
Dashboard configuration uses `ZIGRIX_LOCAL_RUNTIME_MANIFEST` to select a local JSON
manifest. There is one production adapter: `local-process`. Docker is only a test
environment; it is not a product adapter or remote backend.

## Executable boundary

- Linux runs an explicitly allowlisted native executable from a verified, sealed
  descriptor snapshot. User-owned compiled ELF programs are supported. The
  durable broker requires Landlock ABI 3 or later and fails closed if unavailable.
- Darwin admits native Mach-O executables only when the executable and every
  ancestor are root-owned and not group/world-writable. System-native paths that
  satisfy this policy are admitted. User-owned Mach-O paths are rejected with
  `unsafe_invocation` by product admission; the broker independently checks again
  before exec. The Darwin target cannot fork. Installing a trusted native program
  is an operator responsibility.
- Interpreter profiles and script-as-native bypasses are unsupported. No shell
  evaluation, interpreter fallback, or relaxed containment is added.

Compiled worker/QA integration tests run on non-root Linux. On a Darwin test
host, the same assertions run in a local Linux test container. That evidence is
explicitly Linux-container evidence, not native Darwin execution. Separate native
admission tests exercise Darwin rejection and a supported system-native start.
Admission alone does not establish successful worker execution. The integration
tests below exercise the runtime lifecycle with compiled test workers, not AI agents.

## CLI

```sh
zigrix goal create my-goal --coordinator coordinator-id --json
zigrix goal add-task my-goal TASK-20260906-001 --units units.json --expected-revision 0 --json
zigrix goal run launch.json --json
zigrix goal inspect my-goal --json
zigrix goal verify my-goal TASK-20260906-001 --expected-revision REVISION --json
zigrix goal propose my-goal TASK-20260906-001 --expected-revision REVISION --json
zigrix goal approve my-goal TASK-20260906-001 --proposal OPERATION_ID --expected-revision REVISION --yes --json
zigrix goal cleanup WORKTREE_ID --yes --json
```

Each required unit declares id, title, kind, owner, workPackage, dependsOn,
parallel, status, dod, and non-empty requiredTests. A launch manifest declares
schemaVersion 1, goalId, taskId, unitId, explicit repositories with path/baseSha,
and command executable/args/kind. Use the latest observed Goal revision for each
new mutation. Approval and cleanup require explicit confirmation; neither commits,
pushes, merges, deletes branches, stashes, nor resets Git work.

Ordinary worktree cleanup additionally requires its owning Task to be canonically
completed with a matching persisted Coordinator approval and verification/plan
proof. `--yes` or a current Coordinator capability alone is insufficient.
Historical valid approval survives Coordinator replacement. Unused partial-prepare
compensation remains a separate, guarded recovery operation.

## Isolation policy

New tasks may record a canonical `executionPolicy`:

```json
{ "scale": "simple", "isolation": "auto" }
```

The existing `simple` scale is the approved small-task case. Normal, risky and
large work, parallel execution, and explicit `isolation: "required"` use managed
worktrees. A simple sequential task with `auto` runs in its original checkout.
Parallel risk includes independently runnable units and a newly admitted Task
beside an incomplete independent Task. An already admitted checkout stays in place;
new parallel work receives its own worktree rather than borrowing that checkout.

```sh
zigrix goal add-task my-goal TASK-20260906-002 --units units.json --expected-revision REVISION --scale simple --json
zigrix goal add-task my-goal TASK-20260906-003 --units units.json --expected-revision REVISION --scale simple --isolation required --json
```

CLI defaults remain `normal` and `auto`. An old canonical plan with no policy
retains its isolated behavior. The policy is part of the execution-plan hash;
an optional launch-manifest policy is an exact-match assertion, not an override.
Non-isolated execution creates no managed Worktree record, task branch or extra
Git worktree registration, and cleanup cannot remove the original checkout.

The same Task may continue from its own tracked or untracked edits into dependent
QA. Unmerged state, foreign ownership and pending/blocked cleanup still prevent
admission. Dirty cleanup remains blocked; execution does not commit or stash edits.

## Coordinator takeover during cleanup

An Administrator's controlled `bind_coordinator` operation must supply the exact
active-claim manifest returned by `listActiveCleanupEffectClaims`. Implicit or
changed claim manifests are rejected. The transition uses the same repository
effect locks as cleanup, preserves the immutable claim and historical approval,
and fences the displaced generation.
It does not create a missing completion approval or make an unapproved Task
eligible for cleanup.

The new current Coordinator may reconcile or terminalize the inherited claim,
but cannot issue another removal for that claim. If the original worktree is
still present, recovery records a block rather than guessing whether a removal
already occurred. A subsequent cleanup is a separate explicit retry.

## Execution assignments

An optional top-level `assignments` field declares eligible reassignment targets:

```json
{
  "assignments": [{ "runtimeId": "review-worker", "ownerAgentId": "worker-secondary" }]
}
```

Both identifier sets must be unique, nonempty, unpadded, and contain no NUL.
The parser rejects extra entry fields such as adapter overrides. Runtime IDs name
execution assignments within the same `local-process` adapter; they do not create
another adapter. A selected reassignment must use a different eligible owner.

The runtime exposes a frozen snapshot of the validated pairs. Mutating the input
manifest or attempting to replace the published list does not change that
snapshot. Omitting `assignments` means `[]`: no eligible reassignment target, not
an implicit self-restart. Initial execution still uses its canonical task-plan
owner. Unknown runtime IDs are rejected by the command bridge.

Reassignment additionally requires the actual Zigrix agent configuration. Shared
composition supplies `agentConfiguration: config.agents`; direct factory callers
pass it as the third argument to `createLocalRuntime`. The callback captures that
registry and rejects missing, disabled, excluded, nonparticipant, incompatible-role
or incompatible-runtime owners. Verification units require the QA role. The source
owner's registered role/runtime and the exact Goal/task/unit/dispatch/profile must
match; an assignment string alone is never sufficient authority.

Before cancellation, the canonical plan must still name the old owner. After
confirmed cancellation, the callback accepts the committed new plan version for
the configured different owner. The original dispatch remains immutable. Missing
registry configuration is `runtime_agent_registry_unavailable`, not default success.

## Worker evidence

Workers receive the immutable `ZIGRIX_DISPATCH_CONTEXT_PATH` and
`ZIGRIX_TASK_PLANS_DIR`. Select the exact Goal/task/plan hash/version from that
context, not whichever task-plan file is newest. `ZIGRIX_REPOSITORIES` describes
effective execution paths and their `checkout` or `worktree` mode.
`ZIGRIX_WORKTREES` contains only managed children and is empty for checkout mode.

The default `evidenceOutput: "manifest"` mode expects worker-authored evidence
files and a generation-bound manifest in `ZIGRIX_EVIDENCE_DIR`. Alternatively,
`evidenceOutput: "stdout_json"` copies a worker-authored completion_evidence JSON
report from stdout verbatim and records its content hash. Truncated, malformed,
or foreign-generation output is rejected. No passing tests, QA, or approvals are
manufactured from exit status. The independent completion verifier and explicit
Coordinator approval remain mandatory.

## Verification

### Authority recovery boundary

Actor ledger, marker, anchor and recovery-floor files, together with their direct
parent directories, require durable user extended attributes. Their creation-only
generation attributes are part of persistent identity; they must not be stripped.
The independent floor's bytes and generation metadata remain outside restoration
of the other authority domains. Unsupported filesystems fail closed.

Pre-fix canonical authority identities without generation evidence are rejected
rather than silently reseeded. An automatic upgrade cannot distinguish a valid
old authority object from an identical replacement whose inode was reused;
recovery requires a separately trusted checkpoint. No files are deleted or
re-provisioned automatically. This does not change the supported legacy Task
import, which creates new authority state instead of trusting an existing
canonical authority identity.

`tests/production-local-flow.test.ts` exercises the CLI lifecycle with compiled
worker/QA processes, Coordinator approvals, dirty cleanup blocking and safe
cleanup with retained branches.

Linux integration tests require a C++17 compiler, Git and Python 3. Darwin test
runs use local Docker for the same compiled-ELF integration. Runtime state stays
on the container's native filesystem; only reports/transcripts are bind-mounted.
Darwin system-native admission and execution are covered separately by
`tests/production-native-admission.test.ts`. Linux-container results do not
establish native Darwin general-worker execution.

The Dashboard runs canonical mutations and supervisor cycles in a forked local
OS process. HTTP, snapshots and SSE remain in the Next process so synchronous
file transactions cannot starve the SSE renewal timer. The packaged CLI supplies
the absolute compiled worker entrypoint; development use requires a root build.
No additional adapter or remote backend is introduced.

Dashboard runtime controls and language switching are exercised by
`tests/dashboard-runtime-controls-browser.e2e.ts` and
`tests/dashboard-i18n-browser.e2e.ts`. Risk-based isolation and controlled
cleanup takeover are covered by `tests/production-isolation-policy.test.ts`,
`tests/production-isolation-cli.test.ts` and
`tests/cleanup-coordinator-takeover.test.ts`.
