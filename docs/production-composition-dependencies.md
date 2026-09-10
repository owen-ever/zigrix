# Production composition and verification

The local composition includes risk-based isolation, controlled cleanup takeover
and prior-completion approval. Platform and authority-generation boundaries are
documented in `docs/local-control-plane.md`.

## Shared boundary

`createLocalControlPlane({ paths, runtimeManifest? })` composes the existing
MutationCoordinator, EventSequencer, canonical facts provider/independent receipt
store, WorktreeManager, local one-shot adapter, RuntimeSupervisor, and canonical
runtime service. It exposes Goal create/add-task/edge/inspect/verify/propose/
approve/cleanup methods, `activeRuntime`, `dashboard`, `runtimeBridge` and `tick()`.
The CLI has corresponding `goal` subcommands, plus `goal run <manifest>`. CLI and
Dashboard must share durable store identities and generation-bound authority.
No runtimeManifest means no effectful runtime consumers; unsupported commands
remain unsupported. `capabilities()` adds stable `reasonCode` values
(`runtime_not_configured` or `capability_unsupported`) without rewriting raw reasons.

## Implemented interfaces

1. **Runtime evidence ingestion: implemented by runtime-recovery and connected.**
   `runtime/evidence-manifest.ts` resolves existing, hashed evidence before terminal
   persistence. The composition uses the production default. A real worker reads
   `ZIGRIX_DISPATCH_CONTEXT_PATH`, `ZIGRIX_TASK_PLANS_DIR` and
   `ZIGRIX_EVIDENCE_DIR` and publishes its own evidence/manifest. The fixture runs
   repository checks in separate worker and QA processes; the core never creates
   passing evidence from an exit code.

2. **Completion fence semantics: implemented and integration-verified.**
   `verifyCompletionEligibility` now accepts an immutable issuance revision between
   the committed execution-plan binding and the current Goal revision. The issuance
   reference must still equal that immutable fence revision. Current-revision CAS,
   exact active generation, plan hash/version, evidence checks and approval-time
   revalidation remain in place; callers must not rewrite fences. The focused
   immutable-issuance and pre-plan/stale-generation negatives passed. Eligibility
   accepts terminal_pending_report before proposal as well as terminal_reported;
   active tasks remain ineligible. The Goal transition contract still rejects
   completion directly from terminal_pending_report, so approval cannot skip the
   verified proposal transition.

3. **Canonical task execution-plan persistence: implemented and integration-verified.**
   Import `buildTaskPlanChildWrite`, `readCanonicalTaskPlan`, `readTaskExecutionPlan`
   and `CanonicalTaskPlanRecord` from `src/state/task-plans.ts`. In an authenticated
   `add_task` or `update_goal` planner, include the `task_plan` child alongside the
   Goal membership change. The record contains schemaVersion 1, kind
   `canonical_task_plan`, goalId, taskId, executionPlanHash, executionPlanVersion,
   requiredUnitIds, executionUnits, and changedBy from
   `mutationOperationReference(intent, actor)`. Its hash/version/required units and
   provenance must exactly match the planned membership. Versions are immutable;
   the committed Goal pointer selects the visible version. Creation is a separate
   `create_goal` operation followed by `add_task`, not an unjournaled task write.
   The verifier and completion decision snapshot now use this reader. Canonical
   cutover disallows legacy fallback for non-grandfathered tasks. Direct publication,
   crash-before-Goal visibility, restart recovery, tamper rejection and verification
   with no legacy task files passed targeted tests. Existing legacy adoption retains
   its explicit provenance-based compatibility path.

4. **Local restart containment: implemented by runtime-recovery and connected.**
   `createBrokerBackedOneShotRuntime` supplies both the real runner and its matching
   inspect/reap reconciler. The composition does not use PID absence as proof.

5. **Live-clock planned start and lease renewal: fixed.**
   Capability issuance precedes invocation sampling. Supervised commits renew
   the exact verified lease between synchronous phases without increasing its
   duration. Production liveness uses a fresh authenticated broker response,
   not observation timestamps or stale receipt files.

6. **Additional state seams: implemented and regression-verified.** The first
   authenticated create_goal commit initializes native authority marker-last under
   the migration epoch lock, then records the business-mutation boundary. Existing
   legacy business files or a rolled-back marker require explicit migration and
   remain untouched. No factory workaround or synthetic legacy Goal is needed.
   A built CLI create/add-task/inspect exercise produced goal-v1 authority, one
   canonical task plan, zero legacy task files, and zero approvals.
   Pause/resume command-ledger phases may leave Goal status unchanged; real status
   changes remain operation-constrained. Generic event recovery now leaves
   complete_cleanup reserved until token-scoped physical recovery; both existing
   goal_commit cleanup regressions passed unchanged. Later-unit readiness within
   an active task is implemented. Do not rewrite fences, synthesize
   terminal_reported state, or bypass physical cleanup recovery to get green.

## Dashboard integration contract

The new `LocalDashboardRuntimeBridge` implements synchronous durable handoff and
later acknowledgement of real next-start effects. It checks both canonical
effect receipts and the adapter's consumed successor receipt before applied.
It supports follow-up, pause/resume, independent manual retry and configured
different-owner runtime reassignment. Core owner metadata and DecisionGate
operations remain available without a runtime. `tick()` and the existing
after-supervisor observer reconcile exact durable acknowledgements; no second
polling loop or fabricated success is used.

The adapter exposes the immutable next-start input consumer. The HTTP process
keeps the read side and delegates mutations to the compiled canonical worker over
versioned local IPC. The worker owns the shared factory and serializes commands
with complete runtime cycles. Authenticated session-generation checks and
server-derived principals remain in place. Locale rendering uses `reasonCode`
while retaining the raw diagnostic.

## Verification

Run directly (no npm pretest/prebuild):

```sh
./node_modules/.bin/vitest run tests/production-composition-seam.test.ts --maxWorkers=1 --minWorkers=1
```

The CLI uses fresh temporary HOME/base directories. The full
`production-local-flow.test.ts` covers two repository identities, a real Task
edge, worker/QA units, approval-gated successor dispatch, explicit approval, dirty
preservation, and retained-branch cleanup. Each command is fsynced to a unique
`zigrix-real-flow-*.cli.jsonl` outside fixture authority state, and Vitest emits a
JSON reporter artifact. `production-dashboard-bridge.test.ts` uses actual broker
processes and pre-subscribed atomic file-publication signals, never sleeps or fake
successful consumers. These tests exercise compiled test workers and runtime
contracts; they do not establish real AI agent execution.
