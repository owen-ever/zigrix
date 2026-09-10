import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildDefaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { createLocalControlPlane } from '../src/orchestration/local-control-plane.js';
import { CanonicalRuntimeSupervisorControlPlane, canonicalRuntimeOperationId } from '../src/orchestration/runtime-control-plane.js';
import type { DispatchContext } from '../src/orchestration/dispatch.js';
import { RuntimeSupervisor, validateRuntimeSupervisorState } from '../src/orchestration/supervisor.js';
import { FakeRuntimeAdapter } from '../src/runtime/fake-adapter.js';
import { createLocalExecutionStore } from '../src/runtime/local-process-adapter.js';
import { resolvePaths } from '../src/state/paths.js';
import { buildTaskPlanChildWrite, readCanonicalTaskPlan, validateCanonicalTaskPlanRecord, validateTaskPlanOwnerReassignment,
  type CanonicalTaskPlanRecord } from '../src/state/task-plans.js';
import { bindGoalControl, buildGoalControlChildWrite, readGoalControl, validateGoalControlRecord, type GoalControlRecord } from '../src/state/goal-controls.js';
import { canonicalExecutionPlanHash } from '../src/state/verify.js';
import { mutationOperationReference } from '../src/state/mutation-coordinator.js';
import type { AdapterDispatchHandle, RuntimeTerminalResult } from '../src/runtime/adapter.js';
import { readDispatchAttemptRecord } from '../src/state/dispatch-attempts.js';

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function terminal(handle: AdapterDispatchHandle, cleanupFailed = false): RuntimeTerminalResult {
  return { adapterId: handle.adapterId, handleId: handle.handleId, goalId: handle.goalId, taskId: handle.taskId, unitId: handle.unitId,
    dispatchId: handle.dispatchId, dispatchGeneration: handle.dispatchGeneration, resultId: 'late-result',
    status: cleanupFailed ? 'cleanup_failed' : 'succeeded', exitCode: cleanupFailed ? null : 0, signal: null,
    stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false, cleanupConfirmed: !cleanupFailed, leaked: cleanupFailed,
    attemptedSignals: [], terminationCause: cleanupFailed ? 'cleanup_failure' : 'exited', processStartedAt: handle.startedAt,
    observedSignal: null, startedAt: handle.startedAt, finishedAt: handle.startedAt };
}

async function fixture() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-manual-controls-'));
  roots.push(root);
  const paths = resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig(path.join(root, 'state'))));
  const now = new Date('2026-09-06T12:00:00.000Z');
  const core = createLocalControlPlane({ paths, now: () => now });
  const goalId = 'manual-controls';
  const taskId = 'TASK-20260906-101';
  core.createGoal(goalId, 'coordinator');
  core.addTask(goalId, taskId, [{ id: 'unit', title: 'work', kind: 'implementation', owner: 'worker',
    workPackage: 'work', dependsOn: [], parallel: false, status: 'pending', dod: 'check', requiredTests: ['check'] }], 0);
  const adapter = new FakeRuntimeAdapter({ clock: core.clock, durableStorePath: path.join(root, 'adapter.json') });
  const plan = readCanonicalTaskPlan(paths, goalId, taskId)!;
  const base: DispatchContext = {
    goalId, taskId, unitId: 'unit', goalRevision: 1, factsSchemaVersion: 1, factsSourceRevision: 1,
    factsSnapshotHash: 'd'.repeat(64), dispatchId: 'initial', dispatchGeneration: 1,
    executionPlanHash: plan.executionPlanHash, executionPlanVersion: plan.executionPlanVersion,
    dependencySnapshot: [], gateSnapshot: [], adapterCapability: { adapterId: adapter.adapterId, capabilityId: adapter.capabilityIds[0]! },
    repositoryBinding: { repositoryId: 'repo', headSha: 'a'.repeat(40) },
    worktreeBinding: { repositoryId: 'repo', worktreeId: 'tree', baseSha: 'a'.repeat(40), headSha: 'a'.repeat(40) },
    acknowledgedNextStartInstructions: [],
    repositories: [{ repositoryId: 'repo', baseSha: 'a'.repeat(40), gitTopLevel: '/fake/repo', gitCommonDir: '/fake/repo/.git',
      repositoryInstanceId: 'instance', repositoryAnchorDev: '1', repositoryAnchorIno: '2' }],
    worktrees: [{ repositoryId: 'repo', worktreeId: 'tree', path: '/fake/tree', branch: 'work', baseSha: 'a'.repeat(40),
      headSha: 'a'.repeat(40), gitWorktreeId: 'tree', lifecycle: 'in_use' }],
  };
  const options = { paths, mutationCoordinator: core.coordinator, capabilityProvider: core.authority, clock: core.clock,
    startAuthority: adapter, recomputeDag: () => null,
    manualReassignmentEligibility: ({ targetAgentId }: { targetAgentId: string }) => {
      if (!['worker', 'eligible-worker'].includes(targetAgentId)) throw new Error('ineligible_runtime_owner');
    },
    retryDispatchAuthority: {
      getCompositionIdentity: () => ({ kind: 'canonical-retry-dispatch-authority' as const, authorityId: 'manual-facts',
        baseDir: paths.baseDir, durableStorePath: path.join(paths.baseDir, 'manual-facts.json') }),
      derive: (input: { goal: ReturnType<typeof core.inspect>['goal']; previousContext: DispatchContext; dispatchId: string; dispatchGeneration: number }) => {
        const currentPlan = readCanonicalTaskPlan(paths, goalId, taskId)!;
        const context = { ...input.previousContext, goalRevision: input.goal.revision, factsSourceRevision: input.goal.revision,
          factsSnapshotHash: hash(input.goal), dispatchId: input.dispatchId, dispatchGeneration: input.dispatchGeneration,
          executionPlanHash: currentPlan.executionPlanHash, executionPlanVersion: currentPlan.executionPlanVersion };
        const receipt = { receiptId: hash(context), authorityId: 'manual-facts', sourceRevision: input.goal.revision, completeFactsHash: context.factsSnapshotHash };
        fs.writeFileSync(path.join(paths.baseDir, 'manual-facts.json'), JSON.stringify({ context, receipt }));
        return { context, receipt };
      },
    },
  };
  let control = new CanonicalRuntimeSupervisorControlPlane(options);
  let lease = control.acquireSupervisorLease({ ownerToken: 'manual-test', leaseDurationMs: 30_000 });
  const operationId = randomUUID();
  const startPlan = { logicalOperationId: operationId, adapterIdentity: adapter.getCompositionIdentity(), context: base,
    ownerAgentId: 'worker', heartbeatIntervalMs: 10_000, timeoutOverrideMs: null, rootDispatchId: base.dispatchId, retryOrdinal: 0 as const };
  control.planDispatchStart(startPlan);
  control.createInitialDispatch({ operationId, context: base, ownerAgentId: 'worker' });
  const context = options.retryDispatchAuthority.derive({ goal: core.inspect(goalId).goal, previousContext: base, dispatchId: base.dispatchId, dispatchGeneration: 1 }).context;
  control.planDispatchStart({ ...startPlan, context });
  const started = await control.executeAdapterStart(context, lease.fence);
  control.markDispatchRunning({ operationId, context, handle: started.handle!, supervisorFence: lease.fence });
  control.projectDispatchRegistration({ context, handle: started.handle!, adapterIdentity: startPlan.adapterIdentity,
    heartbeatIntervalMs: startPlan.heartbeatIntervalMs, timeoutOverrideMs: null, rootDispatchId: context.dispatchId, retryOrdinal: 0 }, lease.fence);
  control.markDispatchStartRegistered(context, lease.fence);
  function authorize(kind: 'pause' | 'resume' | 'retry' | 'reassign_runtime', previousContext = context, targetAgentId?: string) {
    const operationId = randomUUID();
    const authorizationOperationId = canonicalRuntimeOperationId(operationId, 'authorization');
    const goal = core.inspect(goalId).goal;
    const payload = { kind: 'runtime_manual_control_authorization', operationId, controlKind: kind, previousContext, targetAgentId: targetAgentId ?? null };
    const actor = core.authority.administrator(goalId, kind, authorizationOperationId);
    core.coordinator.submit({ operationId: authorizationOperationId, goalId, expectedGoalRevision: goal.revision, allowedOperation: kind,
      payload: JSON.parse(JSON.stringify(payload)) }, actor);
    expect(core.coordinator.drainGoal(goalId, (current, intent) => ({ goal: { ...current, revision: current.revision + 1, updatedAt: intent.submittedAt },
      result: JSON.parse(JSON.stringify(payload)), event: { type: 'runtime_manual_control_authorized' } }), authorizationOperationId)[0]?.status).toBe('committed');
    return { operationId, authorizationOperationId, kind, previousContext, supervisorFence: lease.fence, ...(targetAgentId ? { targetAgentId } : {}) };
  }
  function assignOwner(ownerAgentId: string) {
    const goal = core.inspect(goalId).goal;
    const oldPlan = readCanonicalTaskPlan(paths, goalId, taskId)!;
    const executionUnits = oldPlan.executionUnits.map((unit) => ({ ...unit, owner: ownerAgentId }));
    const executionPlanHash = canonicalExecutionPlanHash({ taskId, executionUnits }, oldPlan.requiredUnitIds)!;
    const operationId = randomUUID();
    const actor = core.authority.administrator(goalId, 'reassign_runtime', operationId);
    core.coordinator.submit({ operationId, goalId, allowedOperation: 'reassign_runtime', expectedGoalRevision: goal.revision,
      payload: { taskId, ownerAgentId, runtimeId: ownerAgentId } }, actor);
    expect(core.coordinator.drainGoal(goalId, (current, intent, verifiedActor) => {
      const changedBy = mutationOperationReference(intent, verifiedActor);
      const executionPlanVersion = oldPlan.executionPlanVersion + 1;
      const previous = readGoalControl(paths, goalId);
      const controls: GoalControlRecord = { schemaVersion: 1, kind: 'goal_control', goalId, version: (previous?.version ?? 0) + 1,
        pause: previous?.pause ?? { state: 'running', commandId: null }, gates: previous?.gates ?? [], changedBy,
        runtimeAssignments: [{ taskId, runtimeId: ownerAgentId, changedBy }] };
      return { goal: { ...current, revision: current.revision + 1, updatedAt: intent.submittedAt, controlState: bindGoalControl(controls),
        taskMemberships: current.taskMemberships.map((membership) => ({ ...membership,
          executionPlan: { executionPlanHash, executionPlanVersion, changedBy } })) },
        childWrites: [buildTaskPlanChildWrite(paths, { ...oldPlan, executionUnits, executionPlanHash, executionPlanVersion, changedBy }),
          buildGoalControlChildWrite(paths, controls)], result: { ownerAgentId }, event: { type: 'manual_owner_reassigned' } };
    }, operationId)[0]?.status).toBe('committed');
    return executionPlanHash;
  }
  return { core, paths, adapter, context, get lease() { return lease; }, authorize, assignOwner, get control() { return control; },
    advance(ms: number) { now.setTime(now.getTime() + ms); },
    restart() { control = new CanonicalRuntimeSupervisorControlPlane(options); return control; },
    turnover() {
      control.releaseSupervisorLease(lease);
      lease = control.acquireSupervisorLease({ ownerToken: 'manual-test-recovered', leaseDurationMs: 30_000 });
    },
    async supervise(advanceMs = 0) {
      control.releaseSupervisorLease(lease);
      now.setTime(now.getTime() + advanceMs);
      const supervisor = new RuntimeSupervisor({ stateFile: path.join(paths.baseDir, 'runtime-supervisor.json'),
        lockFile: path.join(paths.locksDir, 'runtime-supervisor.lock'), clock: core.clock,
        adapters: { get: (adapterId) => adapterId === adapter.adapterId ? adapter : undefined }, controlPlane: control });
      const state = await supervisor.runStartup();
      lease = control.acquireSupervisorLease({ ownerToken: 'manual-test', leaseDurationMs: 30_000 });
      return state;
    } };
}

describe('canonical manual runtime controls', () => {
  it('binds the exact canonical control child bytes regardless of object construction order', () => {
    const paths = resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig(path.join(os.tmpdir(), 'manual-binding-schema'))));
    const canonical = validateGoalControlRecord({ schemaVersion: 1, kind: 'goal_control', goalId: 'binding-goal', version: 1,
      pause: { state: 'running', commandId: null }, gates: [], runtimeAssignments: [], changedBy: { operationId: randomUUID(),
        goalId: 'binding-goal', allowedOperation: 'reassign_runtime', actor: { actorKind: 'administrator', principalId: 'admin', bindingGeneration: 1 },
        expectedGoalRevision: 1, ingressSeq: '1', submittedAt: '2026-09-06T12:00:00.000Z' } });
    const { changedBy, ...rest } = canonical;
    const reordered = { changedBy, ...rest };
    const child = buildGoalControlChildWrite(paths, reordered);
    expect(bindGoalControl(reordered).sha256).toBe(createHash('sha256').update(child.content).digest('hex'));
  });

  it('admits only an exact owner-only execution-plan change', () => {
    const units: CanonicalTaskPlanRecord['executionUnits'] = [{ id: 'unit', title: 'work', kind: 'implementation', owner: 'old',
      workPackage: 'work', dependsOn: [], parallel: false, status: 'pending', dod: 'unchanged', requiredTests: ['check'] },
    { id: 'peer', title: 'peer', kind: 'implementation', owner: 'peer-owner', workPackage: 'peer', dependsOn: [],
      parallel: true, status: 'pending', dod: 'peer unchanged', requiredTests: ['peer check'] }];
    const plan = (executionUnits: CanonicalTaskPlanRecord['executionUnits'], version: number, requiredUnitIds = ['unit', 'peer']) =>
      validateCanonicalTaskPlanRecord({ schemaVersion: 1, kind: 'canonical_task_plan', goalId: 'owner-goal', taskId: 'owner-task',
        executionUnits, requiredUnitIds, executionPlanVersion: version,
        executionPlanHash: canonicalExecutionPlanHash({ taskId: 'owner-task', executionUnits }, requiredUnitIds),
        changedBy: { operationId: randomUUID(), goalId: 'owner-goal', allowedOperation: version === 1 ? 'add_task' : 'reassign_runtime',
          actor: { actorKind: 'administrator', principalId: 'admin', bindingGeneration: 1 }, expectedGoalRevision: version - 1,
          ingressSeq: String(version), submittedAt: '2026-09-06T12:00:00.000Z' } });
    const previous = plan(units, 1);
    const reassigned = units.map((unit) => unit.id === 'unit' ? { ...unit, owner: 'new' } : unit);
    expect(validateTaskPlanOwnerReassignment(previous, plan(reassigned, 2), 'new')).toEqual(['unit']);
    expect(() => validateTaskPlanOwnerReassignment(previous, plan(reassigned, 2), 'foreign')).toThrow();
    expect(() => validateTaskPlanOwnerReassignment(previous, plan(reassigned.map((unit) => ({ ...unit, dod: 'weakened' })), 2), 'new')).toThrow();
    expect(() => validateTaskPlanOwnerReassignment(previous, plan(reassigned, 2, ['unit']), 'new')).toThrow();
    expect(() => validateTaskPlanOwnerReassignment(previous, plan([...reassigned].reverse(), 2), 'new')).toThrow();
  });

  it('commits the owner-only runtime plan and starts its exact fenced successor', async () => {
    const f = await fixture();
    const request = f.authorize('reassign_runtime', f.context, 'eligible-worker');
    expect((await f.control.cancelManualControl(request, f.adapter)).phase).toBe('cancelled');
    const executionPlanHash = f.assignOwner('eligible-worker');
    const plan = readCanonicalTaskPlan(f.paths, f.context.goalId, f.context.taskId)!;
    expect(plan.changedBy.allowedOperation).toBe('reassign_runtime');
    expect(plan.executionUnits[0]!.owner).toBe('eligible-worker');
    expect(readGoalControl(f.paths, f.context.goalId)!.runtimeAssignments[0]!.changedBy).toEqual(plan.changedBy);
    const started = await f.control.requestManualControl(request, f.adapter);
    expect(started.phase).toBe('registered');
    expect(started.automaticRetryCount).toBe(0);
    expect(started.successorContext!.executionPlanHash).toBe(executionPlanHash);
    expect(readDispatchAttemptRecord(f.paths, started.successorContext!.dispatchId, 2)?.ownerAgentId).toBe('eligible-worker');
    f.control.releaseSupervisorLease(f.lease);
  }, 600_000);

  it('rejects runtime ownership mutation while the prior generation remains active', async () => {
    const f = await fixture();
    const revision = f.core.inspect(f.context.goalId).goal.revision;
    expect(() => f.control.acquireSupervisorLease({ ownerToken: 'another-owner', leaseDurationMs: 30_000 }))
      .toThrowError(expect.objectContaining({ code: 'lease_busy' }));
    expect(() => f.assignOwner('eligible-worker')).toThrow();
    expect(f.core.inspect(f.context.goalId).goal.revision).toBe(revision);
    expect(readCanonicalTaskPlan(f.paths, f.context.goalId, f.context.taskId)!.executionPlanVersion).toBe(1);
    expect(readGoalControl(f.paths, f.context.goalId)).toBeNull();
    expect(readDispatchAttemptRecord(f.paths, f.context.dispatchId, 1)?.status).toBe('running');
    f.control.releaseSupervisorLease(f.lease);
  }, 600_000);

  it('renews the exact lease between synchronous timeout commit phases', async () => {
    const f = await fixture();
    const deadlineAt = f.core.clock.now();
    for (const method of ['submit', 'drainGoal', 'getCommittedReceipt'] as const) {
      const original = f.core.coordinator[method].bind(f.core.coordinator);
      vi.spyOn(f.core.coordinator, method).mockImplementation((...args: unknown[]) => {
        const result = Reflect.apply(original, f.core.coordinator, args);
        f.advance(12_000);
        return result;
      });
    }
    expect(f.control.invalidateDispatch({ operationId: 'slow-invalidation', context: f.context,
      deadlineAt, supervisorFence: f.lease.fence })).toBe('committed');
    expect(readDispatchAttemptRecord(f.paths, f.context.dispatchId, 1)?.status).toBe('invalidated');
    expect(f.control.verifySupervisorLease(f.lease)).toEqual(f.lease.fence);
    const cancelled = await f.adapter.cancel('slow-cancellation', f.control.getDispatchStart(f.context.dispatchId, 1)!.handle!,
      'durable supervisor timeout', f.lease.fence);
    expect(f.control.recordCancellationResult({ operationId: 'slow-cancellation', context: f.context,
      result: cancelled, supervisorFence: f.lease.fence })).toBe('committed');
    expect(f.control.recordRetryExhausted({ operationId: 'slow-exhaustion', context: f.context, deadlineAt,
      cancellationResult: cancelled, supervisorFence: f.lease.fence })).toBe('committed');
    expect(readDispatchAttemptRecord(f.paths, f.context.dispatchId, 1)).toMatchObject({ status: 'invalidated',
      fence: { invalidatedAt: deadlineAt } });
    expect(f.core.inspect(f.context.goalId).goal.taskMemberships[0]!.lifecycle).toBe('failed');
    expect(f.control.recordRetryExhausted({ operationId: 'slow-exhaustion', context: f.context, deadlineAt,
      cancellationResult: cancelled, supervisorFence: f.lease.fence })).toBe('deduplicated');
    expect(f.control.verifySupervisorLease(f.lease)).toEqual(f.lease.fence);
    const lease = JSON.parse(fs.readFileSync(f.control.getCompositionIdentity().supervisorLeaseFile, 'utf8'));
    expect(Date.parse(lease.expiresAt) - Date.parse(lease.renewedAt)).toBe(30_000);
    f.control.releaseSupervisorLease(f.lease);
  });

  it('validates manual lineage independently from the one automatic retry', () => {
    const now = '2026-09-06T12:00:00.000Z';
    const attempts = [0, 1, 1, 2].map((manualGeneration, index) => {
      const context: DispatchContext = { goalId: 'schema-goal', taskId: 'schema-task', unitId: 'unit', goalRevision: 1,
        factsSchemaVersion: 1, factsSourceRevision: 1, factsSnapshotHash: 'a'.repeat(64), dispatchId: `dispatch-${index + 1}`,
        dispatchGeneration: index + 1, executionPlanHash: 'b'.repeat(64), executionPlanVersion: 1, dependencySnapshot: [], gateSnapshot: [],
        adapterCapability: { adapterId: 'fake-runtime', capabilityId: 'argv-one-shot' },
        repositoryBinding: { repositoryId: 'repo', headSha: 'c'.repeat(40) },
        worktreeBinding: { repositoryId: 'repo', worktreeId: 'tree', baseSha: 'c'.repeat(40), headSha: 'c'.repeat(40) }, acknowledgedNextStartInstructions: [] };
      return { context, handle: { adapterId: 'fake-runtime', handleId: `handle-${index + 1}`, goalId: context.goalId,
        taskId: context.taskId, unitId: context.unitId, dispatchId: context.dispatchId, dispatchGeneration: context.dispatchGeneration,
        repositoryId: 'repo', worktreeId: 'tree', startedAt: now },
        adapterIdentity: { kind: 'runtime-adapter', adapterId: 'fake-runtime', adapterAuthorityId: 'fake-runtime:schema',
          durableStorePath: path.join(fs.realpathSync(os.tmpdir()), 'manual-schema-store') },
        ...(manualGeneration ? { manualGeneration } : {}), phase: index === 3 ? 'active' : 'fenced', lastHeartbeatAt: now,
        lastObservedAt: null, lastObservationSequence: 0, lastObservationHash: null, terminalResult: null, terminalOperationId: null, timeout: null };
    });
    const unit = { goalId: 'schema-goal', taskId: 'schema-task', unitId: 'unit', heartbeatIntervalMs: 10_000,
      timeoutOverrideMs: null, retryCount: 1, status: 'active', attempts };
    const state = { schemaVersion: 1, kind: 'runtime_supervisor_state', revision: 1, updatedAt: now, units: [unit], effects: [] };
    expect(validateRuntimeSupervisorState(state).units[0]!.attempts).toHaveLength(4);
    expect(() => validateRuntimeSupervisorState({ ...state, units: [{ ...unit, retryCount: 0 }] })).toThrow();
    expect(() => validateRuntimeSupervisorState({ ...state, units: [{ ...unit,
      attempts: attempts.map((attempt, index) => index === 3 ? { ...attempt, manualGeneration: 1 } : attempt) }] })).toThrow();
    expect(() => validateRuntimeSupervisorState({ ...state, units: [{ ...unit,
      attempts: attempts.map((attempt, index) => index === 3 ? { ...attempt, manualGeneration: 3 } : attempt) }] })).toThrow();
  });

  it('has independent manual cancellation and replacement APIs', () => {
    expect(typeof CanonicalRuntimeSupervisorControlPlane.prototype.requestManualControl).toBe('function');
    expect(typeof CanonicalRuntimeSupervisorControlPlane.prototype.cancelManualControl).toBe('function');
  });

  it('pause fences and reaps without retry, resume creates a manual generation, and repeated manual retries preserve the automatic budget', async () => {
    const f = await fixture();
    const pause = f.authorize('pause');
    const paused = await f.control.requestManualControl(pause, f.adapter);
    expect(paused.phase).toBe('paused');
    expect(paused.startReceipt).toBeNull();
    expect(paused.cancellationResult?.status).toBe('cancelled');
    expect(readDispatchAttemptRecord(f.paths, f.context.dispatchId, 1)?.status).toBe('invalidated');
    expect(f.adapter.store.startReceipts.size).toBe(1);
    expect(f.control.isManualDispatchFenced(f.context)).toBe(true);
    expect(await f.restart().requestManualControl(pause, f.adapter)).toEqual(paused);
    const pausedSupervision = await f.supervise();
    expect(pausedSupervision.units[0]).toMatchObject({ status: 'stalled', retryCount: 0 });
    expect(pausedSupervision.units[0]!.attempts).toHaveLength(1);
    expect(f.adapter.store.startReceipts.size).toBe(1);
    const resume = f.authorize('resume');
    const resumed = await f.control.requestManualControl(resume, f.adapter);
    expect(resumed.phase).toBe('registered');
    expect(resumed.manualGeneration).toBe(1);
    expect(resumed.automaticRetryCount).toBe(0);
    expect(resumed.startReceipt?.handle.dispatchGeneration).toBe(2);
    expect(f.adapter.store.cancellationReceipts.size).toBe(2);
    let previous = resumed.successorContext!;
    for (const generation of [3, 4]) {
      const request = f.authorize('retry', previous);
      const result = await f.control.requestManualControl(request, f.adapter);
      expect(result.startReceipt?.handle.dispatchGeneration).toBe(generation);
      expect(result.automaticRetryCount).toBe(0);
      expect(await f.control.requestManualControl(request, f.adapter)).toEqual(result);
      previous = result.successorContext!;
    }
    expect(f.adapter.store.startReceipts.size).toBe(4);
    const timeoutState = await f.supervise(300_000);
    const automatic = timeoutState.units[0]!.attempts.at(-1)!;
    const deadlineAt = f.core.clock.now();
    expect(timeoutState.units[0]!.retryCount).toBe(1);
    expect(automatic.manualGeneration).toBe(3);
    expect(automatic.context.dispatchGeneration).toBe(5);
    const afterBudget = await f.control.requestManualControl(f.authorize('retry', automatic.context), f.adapter);
    expect(afterBudget.automaticRetryCount).toBe(1);
    expect(afterBudget.startReceipt?.handle.dispatchGeneration).toBe(6);
    await expect(f.control.requestRetryDispatch({ operationId: 'illegal-extra-auto', previousContext: afterBudget.successorContext!,
      deadlineAt, retryCount: 1, supervisorFence: f.lease.fence })).rejects.toThrow(/budget/);
    const beforeIneligible = f.adapter.store.cancellationReceipts.size;
    await expect(f.control.requestManualControl(f.authorize('reassign_runtime', afterBudget.successorContext!, 'disabled-worker'), f.adapter))
      .rejects.toThrow('ineligible_runtime_owner');
    expect(f.adapter.store.cancellationReceipts.size).toBe(beforeIneligible);
    expect(readDispatchAttemptRecord(f.paths, afterBudget.successorContext!.dispatchId, 6)?.status).toBe('running');
    const reassign = f.authorize('reassign_runtime', afterBudget.successorContext!, 'eligible-worker');
    const cancelled = await f.control.cancelManualControl(reassign, f.adapter);
    expect(cancelled.phase).toBe('cancelled');
    expect(readDispatchAttemptRecord(f.paths, afterBudget.successorContext!.dispatchId, 6)?.status).toBe('invalidated');
    const executionPlanHash = f.assignOwner('eligible-worker');
    const reassigned = await f.control.requestManualControl(reassign, f.adapter);
    expect(reassigned.automaticRetryCount).toBe(1);
    expect(reassigned.startReceipt?.handle.dispatchGeneration).toBe(7);
    expect(readDispatchAttemptRecord(f.paths, reassigned.successorContext!.dispatchId, 7)?.ownerAgentId).toBe('eligible-worker');
    expect(reassigned.successorContext!.executionPlanHash).toBe(executionPlanHash);
    expect(f.control.recordTerminalResult({ operationId: 'late-old-owner', context: afterBudget.successorContext!,
      result: terminal(afterBudget.startReceipt!.handle), supervisorFence: f.lease.fence })).toBe('stale');
    await expect(f.control.requestManualControl({ ...resume, kind: 'retry', supervisorFence: f.lease.fence }, f.adapter)).rejects.toThrow();
    await expect(f.control.requestManualControl(f.authorize('retry', f.context), f.adapter)).rejects.toThrow(/stale|latest|generation/);
    const recoveredSupervision = await f.supervise();
    expect(recoveredSupervision.units[0]).toMatchObject({ status: 'active', retryCount: 1 });
    expect(recoveredSupervision.units[0]!.attempts).toHaveLength(7);
    expect(recoveredSupervision.units[0]!.attempts.at(-1)!.context.dispatchGeneration).toBe(7);
    f.control.releaseSupervisorLease(f.lease);
  }, 3_600_000);

  it('runs pause, resume, retry, and a different owner through the native local Dashboard bridge', async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-native-manual-controls-'));
    roots.push(root);
    const phaseStartedAt = performance.now();
    const progress = (phase: string) => console.info('Native manual control phase:', phase, Math.round(performance.now() - phaseStartedAt), 'ms');
    progress('setup');
    const paths = resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig(path.join(root, 'state'))));
    const repository = path.join(root, 'repo');
    fs.mkdirSync(repository);
    const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
      { cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main');
    fs.writeFileSync(path.join(repository, 'tracked'), 'native manual fixture\n');
    git('add', 'tracked'); git('commit', '-m', 'isolated fixture');
    const fifo = path.join(root, 'input.fifo');
    execFileSync('/usr/bin/mkfifo', [fifo]);
    const bootstrap = createLocalControlPlane({ paths });
    const goalId = 'native-manual'; const taskId = 'TASK-20260906-102';
    bootstrap.createGoal(goalId, 'coordinator');
    bootstrap.addTask(goalId, taskId, [{ id: 'unit', title: 'native', kind: 'implementation', owner: 'initial-owner',
      workPackage: 'native', dependsOn: [], parallel: false, status: 'pending', dod: 'native controls', requiredTests: ['native controls'] }], 0);
    const agentConfiguration = zigrixConfigSchema.shape.agents.parse({ registry: {
      coordinator: { label: 'Coordinator', role: 'orchestrator', runtime: 'local-process', enabled: true },
      'initial-owner': { label: 'Initial owner', role: 'backend', runtime: 'local-process', enabled: true },
      'alternate-owner': { label: 'Alternate owner', role: 'backend', runtime: 'local-process', enabled: true },
    }, orchestration: { orchestratorId: 'coordinator', participants: ['coordinator', 'initial-owner', 'alternate-owner'], excluded: [] } });
    const control = createLocalControlPlane({ paths, agentConfiguration, runtimeManifest: { schemaVersion: 1, goalId, taskId, unitId: 'unit',
      repositories: [{ path: repository, baseSha: git('rev-parse', 'HEAD') }],
      assignments: [{ runtimeId: 'alternate-assignment', ownerAgentId: 'alternate-owner' }],
      command: { executable: '/bin/cat', kind: 'native', args: [fifo], timeoutMs: 3_600_000 } } });
    const runtime = control.activeRuntime!;
    try {
      progress('start');
      const initial = await runtime.start();
      progress('started');
      const heartbeatLease = runtime.controlPlane.acquireSupervisorLease({ ownerToken: randomUUID(), leaseDurationMs: 30_000 });
      try {
        const observation = await runtime.adapter.observe(initial.handle, heartbeatLease.fence);
        expect(observation.heartbeatAt).not.toBeNull();
        expect(Date.parse(observation.heartbeatAt!)).toBeGreaterThanOrEqual(Date.parse(initial.handle.startedAt));
      } finally { runtime.controlPlane.releaseSupervisorLease(heartbeatLease); }
      const submit = async (kind: 'pause' | 'resume' | 'retry' | 'reassign_runtime', payload = {}) => {
        const request = { schemaVersion: 1, commandId: randomUUID(), goalId, taskId: kind === 'pause' || kind === 'resume' ? null : taskId,
          expectedRevision: control.inspect(goalId).goal.revision, kind, payload };
        progress(kind + ':submit');
        expect(control.submitDashboard(request).status).toBe('delivered');
        progress(kind + ':reconcile');
        await control.reconcileCommands();
        progress(kind + ':reconciled');
        const applied = control.dashboard.get(request.commandId)!;
        expect(applied.status, JSON.stringify(applied.diagnostic)).toBe('applied');
        expect(control.runtimeBridge!.verifyApplied(applied, applied.acknowledgement!.effectProof!)).toBe(true);
        expect(control.submitDashboard(request)).toEqual(applied);
        progress(kind + ':verified');
        return applied;
      };
      await submit('pause');
      expect(control.inspect(goalId).controls?.pause.state).toBe('paused');
      expect(runtime.supervisor.getState().units[0]).toMatchObject({ status: 'stalled', retryCount: 0 });
      const store = () => createLocalExecutionStore(runtime.adapter.getCompositionIdentity().durableStorePath).recordsForAdapter(runtime.adapter.adapterId);
      expect(store()).toHaveLength(1);
      expect(store()[0]!.rawResult?.targetStarted).toBe(true);
      expect(store()[0]!.cleanupConfirmed).toBe(true);
      expect(store()[0]!.reapEvidence).not.toBeNull();
      await submit('resume');
      expect(runtime.supervisor.getState().units[0]!.attempts.at(-1)!.context.dispatchGeneration).toBe(2);
      await submit('retry');
      expect(runtime.supervisor.getState().units[0]!.attempts.at(-1)!.context.dispatchGeneration).toBe(3);
      await submit('reassign_runtime', { runtimeId: 'alternate-assignment' });
      const plan = readCanonicalTaskPlan(paths, goalId, taskId)!;
      expect(plan.executionUnits[0]!.owner).toBe('alternate-owner');
      const attempt = control.inspect(goalId).attempts.find((candidate) => candidate.dispatchGeneration === 4)!;
      expect(attempt.ownerAgentId).toBe('alternate-owner');
      expect(attempt.fence.executionPlanHash).toBe(plan.executionPlanHash);
      expect(runtime.supervisor.getState().units[0]).toMatchObject({ status: 'active', retryCount: 0 });
      expect(runtime.supervisor.getState().units[0]!.attempts).toHaveLength(4);
      expect(store().filter((execution) => execution.cleanupConfirmed)).toHaveLength(3);
      expect(store().filter((execution) => execution.cleanupConfirmed)
        .every((execution) => execution.reapEvidence !== null && execution.rawResult?.targetStarted === true)).toBe(true);
      expect(store().find((execution) => execution.handle.dispatchGeneration === 4)!.context?.executionPlanHash).toBe(plan.executionPlanHash);
      expect(control.inspect(goalId).goal.approvals).toEqual([]);
    } finally {
      progress('teardown');
      const unfinished = createLocalExecutionStore(runtime.adapter.getCompositionIdentity().durableStorePath).recordsForAdapter(runtime.adapter.adapterId)
        .filter((execution) => !execution.cleanupConfirmed);
      if (unfinished.length) {
        const lease = runtime.controlPlane.acquireSupervisorLease({ ownerToken: randomUUID(), leaseDurationMs: 30_000 });
        try {
          for (const execution of unfinished) {
            const receipt = await runtime.adapter.cancel(randomUUID(), execution.handle, 'native manual teardown', lease.fence);
            expect(['cancelled', 'already_terminal']).toContain(receipt.status);
          }
        } finally { runtime.controlPlane.releaseSupervisorLease(lease); }
      }
      await runtime.waitForExecution();
      progress('complete');
    }
  }, 3_600_000);

  it('recovers cancellation and start crashes from exact durable adapter receipts and refuses forged or failed cleanup', async () => {
    const f = await fixture();
    const request = f.authorize('retry');
    const originalCancel = f.adapter.cancel.bind(f.adapter);
    const cancel = vi.spyOn(f.adapter, 'cancel').mockImplementationOnce(async (...args) => {
      await originalCancel(...args);
      throw new Error('crash_after_cancel_receipt');
    });
    await expect(f.control.requestManualControl(request, f.adapter)).rejects.toThrow('crash_after_cancel_receipt');
    expect(f.adapter.store.startReceipts.size).toBe(1);
    cancel.mockRestore();
    f.turnover();
    request.supervisorFence = f.lease.fence;
    const originalStart = f.adapter.start.bind(f.adapter);
    const start = vi.spyOn(f.adapter, 'start').mockImplementationOnce(async (...args) => {
      await originalStart(...args);
      throw new Error('crash_after_start_receipt');
    });
    await expect(f.restart().requestManualControl(request, f.adapter)).rejects.toThrow('crash_after_start_receipt');
    start.mockRestore();
    f.turnover();
    request.supervisorFence = f.lease.fence;
    const restarted = f.restart();
    const registration = vi.spyOn(restarted, 'markDispatchStartRegistered').mockImplementationOnce(() => {
      throw new Error('crash_after_registration');
    });
    await expect(restarted.requestManualControl(request, f.adapter)).rejects.toThrow('crash_after_registration');
    registration.mockRestore();
    expect(f.control.getManualControl(request.operationId)?.phase).toBe('cancelled');
    const recovered = await f.restart().requestManualControl(request, f.adapter);
    expect(recovered.phase).toBe('registered');
    expect(f.adapter.store.startReceipts.size).toBe(2);
    expect(f.adapter.store.cancellationReceipts.size).toBe(1);
    expect(recovered.cancellationResult!.fence.generation).toBe(1);
    expect(recovered.cancellationFences.map((fence) => fence.generation)).toEqual([1, 2]);
    expect(recovered.startReceipt!.fence.supervisorFence!.generation).toBe(2);
    expect(f.lease.fence.generation).toBe(3);
    expect(f.control.listRecoverableManualControls()).toEqual([]);
    const forged = f.authorize('retry', recovered.successorContext!);
    const lookup = vi.spyOn(f.adapter, 'lookupCancellationReceipt').mockResolvedValue({ ...recovered.cancellationResult!, operationKey: 'foreign' });
    await expect(f.control.requestManualControl(forged, f.adapter)).rejects.toMatchObject({ code: 'invalid_runtime_contract' });
    expect(f.adapter.store.startReceipts.size).toBe(2);
    lookup.mockRestore();
    f.adapter.injectTerminalResult(recovered.startReceipt!.handle, terminal(recovered.startReceipt!.handle, true));
    await expect(f.control.requestManualControl(forged, f.adapter)).rejects.toThrow('manual_control_cleanup_unconfirmed:cleanup_failed');
    expect(f.adapter.store.startReceipts.size).toBe(2);
    expect(f.control.getManualControl(forged.operationId)?.phase).toBe('planned');
    f.control.releaseSupervisorLease(f.lease);
  }, 600_000);
});
