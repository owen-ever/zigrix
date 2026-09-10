import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import {
  buildDispatchAttemptChildWrite,
  type DispatchContext,
} from '../src/orchestration/dispatch.js';
import {
  CanonicalRuntimeSupervisorControlPlane,
  canonicalRuntimeOperationId,
  type RuntimeControlPlaneCapabilityProvider,
  type RuntimeControlPlaneCapabilityRequest,
} from '../src/orchestration/runtime-control-plane.js';
import type {
  AdapterDispatchHandle,
  RuntimeAdapterCompositionIdentity,
  RuntimeStartReceipt,
  RuntimeStartRequest,
  RuntimeEffectAcknowledgement,
  RuntimeTerminalResult,
  SupervisorFence,
} from '../src/runtime/adapter.js';
import type { RuntimeSupervisorLeaseReceipt } from '../src/orchestration/supervisor.js';
import {
  ActorContextAuthority,
  deriveActorAuthorityFloorFile,
} from '../src/state/actor-context.js';
import type { ActorContext } from '../src/state/control-plane-schema.js';
import { CONTROL_PLANE_SCHEMA_VERSION } from '../src/state/control-plane-schema.js';
import {
  listDispatchAttemptRecords,
  readDispatchAttemptRecord,
  writeDispatchAttemptRecord,
  type DispatchAttemptRecord,
} from '../src/state/dispatch-attempts.js';
import { bootstrapGoalRecord, readGoalRecord, type GoalRecord } from '../src/state/goals.js';
import {
  MutationCoordinator,
  mutationOperationReference,
  type MutationEventSequencer,
} from '../src/state/mutation-coordinator.js';
import { EventSequencer } from '../src/state/event-sequencer.js';
import { ensureBaseState, resolvePaths, type ZigrixPaths } from '../src/state/paths.js';
import { saveTask, type ZigrixTask } from '../src/state/tasks.js';
import { writeRuntimeEvidenceFixture } from './g003-evidence-fixture.js';
import { runtimeEvidenceManifestPath } from '../src/runtime/evidence-manifest.js';

const START = Date.parse('2026-07-14T12:00:00.000Z');
const PLAN_HASH = 'a'.repeat(64);
const REPOSITORY_HEAD = 'b'.repeat(64);
const WORKTREE_BASE = 'c'.repeat(64);
const GOAL_ID = 'goal-runtime-integration';
const TASK_ID = 'TASK-20260714-001';
const UNIT_ID = 'unit-1';
const SUPERVISOR_FENCE = Object.freeze({ ownerToken: 'integration-supervisor', generation: 1 });
const roots: string[] = [];
const ADAPTER_ID = 'fake-runtime';
const ADAPTER_AUTHORITY_ID = 'fake-runtime:runtime-integration-authority';

function runtimeAdapterIdentity(storePaths: ZigrixPaths) {
  return Object.freeze({
    kind: 'runtime-adapter' as const,
    adapterId: ADAPTER_ID,
    adapterAuthorityId: ADAPTER_AUTHORITY_ID,
    durableStorePath: path.join(fs.realpathSync(storePaths.baseDir), 'integration-runtime-adapter.json'),
  });
}

function runtimeStartAuthority(
  storePaths: ZigrixPaths,
  clock: Readonly<{ now(): string }>,
  receipts: ReadonlyMap<string, RuntimeStartReceipt>,
  start: (request: RuntimeStartRequest) => RuntimeStartReceipt,
) {
  return {
    getCompositionIdentity: () => runtimeAdapterIdentity(storePaths),
    inspectStart: async ({
      operationKey,
      adapterIdentity,
      currentFence,
    }: Readonly<{
      operationKey: string;
      adapterIdentity: RuntimeAdapterCompositionIdentity;
      currentFence: SupervisorFence;
    }>) => {
      const receipt = lookupStartReceipt(receipts, operationKey);
      return receipt
        ? {
            kind: 'runtime-started-inspection' as const,
            operationKey,
            adapterIdentity,
            currentFence,
            inspectedAt: clock.now(),
            receipt,
          }
        : {
            kind: 'runtime-start-absence-proof' as const,
            operationKey,
            adapterIdentity,
            currentFence,
            inspectedAt: clock.now(),
          };
    },
    start: async (request: RuntimeStartRequest) => start(request),
  };
}

function runtimeStartReceiptKey(
  operationKey: string,
  fence: RuntimeStartRequest['fence'],
): string {
  return JSON.stringify([
    operationKey,
    fence.goalRevision,
    fence.factsSchemaVersion,
    fence.factsSourceRevision,
    fence.factsSnapshotHash,
    fence.supervisorFence?.ownerToken ?? null,
    fence.supervisorFence?.generation ?? null,
  ]);
}

function receiptForRequest(
  receipts: ReadonlyMap<string, RuntimeStartReceipt>,
  request: RuntimeStartRequest,
): RuntimeStartReceipt | undefined {
  return receipts.get(runtimeStartReceiptKey(request.operationKey, request.fence));
}
function lookupStartReceipt(
  receipts: ReadonlyMap<string, RuntimeStartReceipt>,
  operationKey: string,
): RuntimeStartReceipt | undefined {
  return [...receipts.values()].find((receipt) => receipt.operationKey === operationKey);
}

beforeEach(async () => {
  await new Promise<void>((resolve) => setImmediate(resolve));
});
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

class Clock {
  value = START + 1_000;

  now = (): string => new Date(this.value).toISOString();

  advance(milliseconds: number): void {
    this.value += milliseconds;
  }
}

class CachedCapabilityProvider implements RuntimeControlPlaneCapabilityProvider {
  readonly contexts = new Map<string, ActorContext>();

  constructor(
    private readonly authority: ActorContextAuthority,
    private readonly clock: Clock,
  ) {}

  issue(request: RuntimeControlPlaneCapabilityRequest): ActorContext {
    const key = `${request.operationId}\0${request.goalId}\0${request.allowedOperation}`;
    const existing = this.contexts.get(key);
    if (existing !== undefined) return existing;
    const context = this.authority.issue({
      issuer: 'runtime-control-plane',
      actorKind: 'coordinator',
      principalId: 'coordinator-1',
      bindingGeneration: 1,
      goalId: request.goalId,
      allowedOperation: request.allowedOperation,
      operationId: request.operationId,
      ttlMs: 300_000,
    });
    expect(context.issuedAt).toBe(this.clock.now());
    this.contexts.set(key, context);
    return context;
  }
}

type Harness = {
  paths: ZigrixPaths;
  clock: Clock;
  coordinator: MutationCoordinator;
  authority: ActorContextAuthority;
  provider: CachedCapabilityProvider;
  context: DispatchContext;
  handle: AdapterDispatchHandle;
  starts: Map<string, AdapterDispatchHandle>;
  startReceipts: Map<string, RuntimeStartReceipt>;
  controlPlane: CanonicalRuntimeSupervisorControlPlane;
  failNextStart: { value: boolean };
  futureNextStart: { value: boolean };
  dagCalls: string[];
  lease: RuntimeSupervisorLeaseReceipt;
};

function paths(): ZigrixPaths {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-g003-runtime-integration-'));
  roots.push(baseDir);
  const config = zigrixConfigSchema.parse({
    ...structuredClone(defaultConfig),
    paths: {
      baseDir,
      tasksDir: path.join(baseDir, 'tasks'),
      evidenceDir: path.join(baseDir, 'evidence'),
      promptsDir: path.join(baseDir, 'prompts'),
      eventsFile: path.join(baseDir, 'events.jsonl'),
      indexFile: path.join(baseDir, 'index.json'),
      runsDir: path.join(baseDir, 'runs'),
      rulesDir: path.join(baseDir, 'rules'),
    },
  });
  const resolved = resolvePaths(config);
  ensureBaseState(resolved);
  return resolved;
}

function bootstrapReference(goalId: string, submittedAt: string) {
  return {
    operationId: randomUUID(),
    goalId,
    allowedOperation: 'create_goal' as const,
    actor: {
      actorKind: 'service' as const,
      principalId: 'bootstrap-service',
      bindingGeneration: 0,
    },
    expectedGoalRevision: 0,
    ingressSeq: null,
    submittedAt,
  };
}

function goal(): GoalRecord {
  const created = new Date(START).toISOString();
  const addedBy = bootstrapReference(GOAL_ID, created);
  return {
    schemaVersion: CONTROL_PLANE_SCHEMA_VERSION,
    kind: 'goal',
    goalId: GOAL_ID,
    revision: 0,
    status: 'open',
    taskMemberships: [],
    dagEdges: [],
    coordinatorBinding: {
      coordinatorAgentId: 'coordinator-1',
      bindingGeneration: 1,
      changedBy: addedBy,
      changedAt: created,
    },
    administratorBindingGeneration: 1,
    approvals: [],
    legacyProvenance: [],
    createdAt: created,
    updatedAt: created,
  };
}

function addTaskMembership(
  coordinator: MutationCoordinator,
  provider: RuntimeControlPlaneCapabilityProvider,
  clock: Clock,
  requiredUnitIds: readonly string[],
): void {
  const operationId = randomUUID();
  const actor = provider.issue({
    operationId,
    goalId: GOAL_ID,
    allowedOperation: 'add_task',
    expectedGoalRevision: 0,
  });
  coordinator.submit({
    operationId,
    goalId: GOAL_ID,
    allowedOperation: 'add_task',
    expectedGoalRevision: 0,
    payload: { kind: 'integration_task_membership' },
  }, actor);
  const outcomes = coordinator.drainGoal(GOAL_ID, (current, intent, verifiedActor) => {
    const changedBy = mutationOperationReference(intent, verifiedActor);
    return {
      goal: {
        ...current,
        revision: current.revision + 1,
        taskMemberships: [{
          taskId: TASK_ID,
          lifecycle: 'pending' as const,
          requiredUnitIds: [...requiredUnitIds],
          addedBy: changedBy,
          executionPlan: {
            executionPlanHash: PLAN_HASH,
            executionPlanVersion: 1,
            changedBy,
          },
          addedAt: clock.now(),
        }],
        updatedAt: clock.now(),
      },
      childWrites: [],
      result: { status: 'task_added' },
      event: { type: 'integration_task_membership_added' },
    };
  }, operationId);
  expect(outcomes.find((outcome) => outcome.operationId === operationId)?.status).toBe('committed');
}

function task(clock: Clock, includeSecondUnit = false): ZigrixTask {
  return {
    taskId: TASK_ID,
    title: 'Runtime integration',
    description: 'Exercise canonical runtime mutations',
    scale: 'normal',
    status: 'OPEN',
    createdAt: clock.now(),
    updatedAt: clock.now(),
    requiredAgents: includeSecondUnit ? ['worker-1', 'worker-2'] : ['worker-1'],
    workerSessions: {},
    executionUnits: [
      {
        id: UNIT_ID,
        title: 'Runtime unit',
        kind: 'implementation',
        owner: 'worker-1',
        workPackage: 'wp-1',
        dependsOn: [],
        parallel: false,
        status: 'IN_PROGRESS',
        dod: 'Runtime result is durable',
        requiredTests: ['runtime integration'],
      },
      ...(includeSecondUnit
        ? [{
            id: 'unit-2',
            title: 'Second runtime unit',
            kind: 'implementation' as const,
            owner: 'worker-2',
            workPackage: 'wp-2',
            dependsOn: [],
            parallel: false,
            status: 'IN_PROGRESS' as const,
            dod: 'Second runtime result is durable',
            requiredTests: ['runtime integration'] as const,
          }]
        : []),
    ],
  };
}

function dispatchContext(goalRevision: number): DispatchContext {
  return {
    goalId: GOAL_ID,
    goalRevision,
    factsSchemaVersion: 1,
    factsSourceRevision: goalRevision,
    factsSnapshotHash: 'd'.repeat(64),
    taskId: TASK_ID,
    unitId: UNIT_ID,
    dispatchId: 'dispatch-initial',
    dispatchGeneration: 1,
    executionPlanHash: PLAN_HASH,
    executionPlanVersion: 1,
    dependencySnapshot: [],
    gateSnapshot: [],
    adapterCapability: { adapterId: 'fake-runtime', capabilityId: 'fake-runtime-v1' },
    repositoryBinding: { repositoryId: 'repository-1', headSha: REPOSITORY_HEAD },
    worktreeBinding: {
      worktreeId: 'worktree-1',
      repositoryId: 'repository-1',
      baseSha: WORKTREE_BASE,
      headSha: REPOSITORY_HEAD,
    },
    acknowledgedNextStartInstructions: ['resume the exact durable unit'],
    repositories: [{
      repositoryId: 'repository-1',
      baseSha: WORKTREE_BASE,
      gitTopLevel: '/canonical/repository-1',
      gitCommonDir: '/canonical/repository-1/.git',
      repositoryInstanceId: 'repository-instance-1',
      repositoryAnchorDev: '1',
      repositoryAnchorIno: '2',
    }],
    worktrees: [{
      worktreeId: 'worktree-1',
      repositoryId: 'repository-1',
      path: '/canonical/worktree-1',
      branch: 'zigrix/runtime-integration',
      baseSha: WORKTREE_BASE,
      headSha: REPOSITORY_HEAD,
      gitWorktreeId: 'git-worktree-1',
      lifecycle: 'in_use',
    }],
  };
}
function retryDispatchAuthority(storePaths: ZigrixPaths) {
  const authorityId = 'integration-complete-facts-authority';
  return {
    getCompositionIdentity: () => ({
      kind: 'canonical-retry-dispatch-authority' as const,
      authorityId,
      baseDir: storePaths.baseDir,
      durableStorePath: path.join(storePaths.ingressDir, 'complete-facts-receipts.json'),
    }),
    derive: (input: {
      operationId: string;
      goal: GoalRecord;
      previousContext: DispatchContext;
      dispatchId: string;
      dispatchGeneration: number;
    }) => {
      const context = {
        ...input.previousContext,
        goalRevision: input.goal.revision,
        factsSourceRevision: input.goal.revision,
        factsSnapshotHash: createHash('sha256')
          .update(JSON.stringify({ goal: input.goal, operationId: input.operationId }))
          .digest('hex'),
        dispatchId: input.dispatchId,
        dispatchGeneration: input.dispatchGeneration,
      };
      return {
        context,
        receipt: {
          receiptId: createHash('sha256').update(JSON.stringify(context)).digest('hex'),
          authorityId,
          sourceRevision: input.goal.revision,
          completeFactsHash: context.factsSnapshotHash,
        },
      };
    },
  };
}

function terminal(
  handle: AdapterDispatchHandle,
  status: RuntimeTerminalResult['status'],
  finishedAt: string,
  resultId = `result-${status}`,
): RuntimeTerminalResult {
  return {
    adapterId: handle.adapterId,
    handleId: handle.handleId,
    goalId: handle.goalId,
    taskId: handle.taskId,
    unitId: handle.unitId,
    dispatchId: handle.dispatchId,
    dispatchGeneration: handle.dispatchGeneration,
    resultId,
    status,
    exitCode: status === 'succeeded' ? 0 : 1,
    signal: null,
    stdout: status === 'succeeded' ? 'ok' : '',
    stderr: status === 'succeeded' ? '' : status,
    stdoutTruncated: false,
    stderrTruncated: false,
    cleanupConfirmed: status !== 'cleanup_failed',
    leaked: status === 'cleanup_failed',
    attemptedSignals: [],
    terminationCause: status === 'cleanup_failed' ? 'cleanup_failure' : 'exited',
    processStartedAt: status === 'cleanup_failed' ? null : handle.startedAt,
    observedSignal: null,
    startedAt: handle.startedAt,
    finishedAt,
  };
}

function commitInitialAttempt(harness: Omit<Harness, 'controlPlane' | 'lease'>): void {
  const queueOperationId = randomUUID();
  const queueActor = harness.provider.issue({
    operationId: queueOperationId,
    goalId: GOAL_ID,
    allowedOperation: 'create_dispatch',
    expectedGoalRevision: harness.context.goalRevision,
  });
  harness.coordinator.submit({
    operationId: queueOperationId,
    goalId: GOAL_ID,
    allowedOperation: 'create_dispatch',
    expectedGoalRevision: harness.context.goalRevision,
    payload: { kind: 'integration_initial_dispatch_queued' },
  }, queueActor);
  const queueOutcomes = harness.coordinator.drainGoal(GOAL_ID, (current, intent, verifiedActor) => {
    const queued: DispatchAttemptRecord = {
      schemaVersion: 1,
      kind: 'dispatch_attempt',
      goalId: GOAL_ID,
      taskId: TASK_ID,
      unitId: UNIT_ID,
      dispatchId: harness.context.dispatchId,
      dispatchGeneration: harness.context.dispatchGeneration,
      status: 'queued',
      ownerAgentId: 'worker-1',
      adapterId: 'fake-runtime',
      fence: {
        goalRevision: current.revision,
        dispatchId: harness.context.dispatchId,
        dispatchGeneration: harness.context.dispatchGeneration,
        executionPlanHash: PLAN_HASH,
        executionPlanVersion: 1,
        issuedBy: mutationOperationReference(intent, verifiedActor),
        issuedAt: harness.handle.startedAt,
        invalidatedByOperationId: null,
        invalidatedAt: null,
      },
      result: null,
      createdAt: harness.handle.startedAt,
      startedAt: null,
      lastHeartbeatAt: null,
      updatedAt: harness.handle.startedAt,
    };
    return {
      goal: { ...current, revision: current.revision + 1, updatedAt: harness.handle.startedAt },
      childWrites: [buildDispatchAttemptChildWrite(queued)],
      result: { status: 'queued' },
      event: { type: 'integration_initial_dispatch_queued' },
    };
  }, queueOperationId);
  expect(queueOutcomes.find((outcome) => outcome.operationId === queueOperationId)?.status).toBe('committed');

  const queued = readDispatchAttemptRecord(
    harness.paths,
    harness.context.dispatchId,
    harness.context.dispatchGeneration,
  )!;
  expect(queued.status).toBe('queued');
}

async function makeHarness(options: Readonly<{ includeSecondUnit?: boolean }> = {}): Promise<Harness> {
  const storePaths = paths();
  const clock = new Clock();
  const nonceLedgerFile = path.join(storePaths.ingressDir, 'runtime-actor-nonces.json');
  const authority = new ActorContextAuthority({
    issuers: {
      'runtime-control-plane': {
        secret: 'runtime-control-plane-secret-at-least-32-bytes',
        allowedActorKinds: ['coordinator'],
      },
    },
    nonceLedgerFile,
    authorityFloorFile: deriveActorAuthorityFloorFile(nonceLedgerFile),
    now: () => new Date(clock.value),
    nonceFactory: () => randomUUID(),
  });
  const provider = new CachedCapabilityProvider(authority, clock);
  const eventSequencer = new EventSequencer(
    storePaths,
    { now: () => clock.now() },
  ) satisfies MutationEventSequencer;
  eventSequencer.state();
  bootstrapGoalRecord(storePaths, goal());
  saveTask(storePaths, task(clock, options.includeSecondUnit === true));
  const coordinator = new MutationCoordinator({
    paths: storePaths,
    actorAuthority: authority,
    sequencingMode: 'canonical',
    eventSequencer,
    now: () => new Date(clock.value),
  });
  addTaskMembership(
    coordinator,
    provider,
    clock,
    options.includeSecondUnit ? [UNIT_ID, 'unit-2'] : [UNIT_ID],
  );
  let context = dispatchContext(readGoalRecord(storePaths, GOAL_ID)!.revision);
  const handle: AdapterDispatchHandle = {
    adapterId: ADAPTER_ID,
    handleId: 'fake-initial',
    goalId: GOAL_ID,
    taskId: TASK_ID,
    unitId: UNIT_ID,
    dispatchId: context.dispatchId,
    dispatchGeneration: context.dispatchGeneration,
    repositoryId: context.repositoryBinding.repositoryId,
    worktreeId: context.worktreeBinding.worktreeId,
    startedAt: clock.now(),
  };
  const starts = new Map<string, AdapterDispatchHandle>();
  const startReceipts = new Map<string, RuntimeStartReceipt>();
  starts.set(context.dispatchId, handle);
  const failNextStart = { value: false };
  const futureNextStart = { value: false };
  const dagCalls: string[] = [];
  const partial = {
    paths: storePaths,
    clock,
    authority,
    coordinator,
    provider,
    context,
    handle,
    starts,
    startReceipts,
    failNextStart,
    futureNextStart,
    dagCalls,
  };
  commitInitialAttempt(partial);
  context = dispatchContext(readGoalRecord(storePaths, GOAL_ID)!.revision);
  partial.context = context;
  const startRetry = (request: RuntimeStartRequest): RuntimeStartReceipt => {
    const retryContext = request.context;
    const queued = readDispatchAttemptRecord(
      storePaths,
      retryContext.dispatchId,
      retryContext.dispatchGeneration,
    );
    expect(queued?.status).toBe('queued');
    if (failNextStart.value) {
      failNextStart.value = false;
      throw new Error('simulated crash after queued commit');
    }
    const existingReceipt = receiptForRequest(startReceipts, request);
    if (existingReceipt !== undefined) return existingReceipt;
    const existing = starts.get(retryContext.dispatchId);
    const retryHandle: AdapterDispatchHandle = existing ?? {
      adapterId: retryContext.adapterCapability.adapterId,
      handleId: `fake-${retryContext.dispatchId}`,
      goalId: retryContext.goalId,
      taskId: retryContext.taskId,
      unitId: retryContext.unitId,
      dispatchId: retryContext.dispatchId,
      dispatchGeneration: retryContext.dispatchGeneration,
      repositoryId: retryContext.repositoryBinding.repositoryId,
      worktreeId: retryContext.worktreeBinding.worktreeId,
      startedAt: futureNextStart.value
        ? new Date(clock.value + 1_000).toISOString()
        : clock.now(),
    };
    starts.set(retryContext.dispatchId, retryHandle);
    const receipt: RuntimeStartReceipt = {
      operationKey: request.operationKey,
      fence: request.fence,
      adapterIdentity: runtimeAdapterIdentity(storePaths),
      externalExecutionId: `execution-${retryHandle.handleId}`,
      handle: retryHandle,
      invokedAt: retryHandle.startedAt,
      completedAt: retryHandle.startedAt,
    };
    startReceipts.set(runtimeStartReceiptKey(request.operationKey, request.fence), receipt);
    futureNextStart.value = false;
    return receipt;
  };
  const controlPlane = new CanonicalRuntimeSupervisorControlPlane({
    paths: storePaths,
    mutationCoordinator: coordinator,
    capabilityProvider: provider,
    clock,
    startAuthority: runtimeStartAuthority(storePaths, clock, startReceipts, startRetry),
    recomputeDag: (current, operationId) => {
      dagCalls.push(operationId);
      return null;
    },
    retryDispatchAuthority: retryDispatchAuthority(storePaths),
  });
  const lease = controlPlane.acquireSupervisorLease({
    ownerToken: SUPERVISOR_FENCE.ownerToken,
    leaseDurationMs: 2_000_000_000,
  });
  expect(lease.fence).toEqual(SUPERVISOR_FENCE);
  const initialStartOperationId = 'integration-initial-start';
  controlPlane.planDispatchStart({
    logicalOperationId: initialStartOperationId,
    adapterIdentity: runtimeAdapterIdentity(storePaths),
    context,
    ownerAgentId: 'worker-1',
    heartbeatIntervalMs: 100_000,
    timeoutOverrideMs: null,
    rootDispatchId: context.dispatchId,
    retryOrdinal: 0,
  });
  const initialStart = await controlPlane.executeAdapterStart(context, lease.fence);
  expect(initialStart.handle).toEqual(handle);
  expect(initialStart.startReceipt).not.toBeNull();
  controlPlane.markDispatchRunning({
    operationId: initialStartOperationId,
    context,
    handle,
    supervisorFence: lease.fence,
  });
  controlPlane.projectDispatchRegistration({
    context,
    handle,
    adapterIdentity: runtimeAdapterIdentity(storePaths),
    heartbeatIntervalMs: 100_000,
    timeoutOverrideMs: null,
    rootDispatchId: context.dispatchId,
    retryOrdinal: 0,
  }, lease.fence);
  controlPlane.markDispatchStartRegistered(context, lease.fence);
  writeRuntimeEvidenceFixture(storePaths, handle);
  return { ...partial, controlPlane, lease };
}

describe('G003 canonical runtime/control-plane integration', () => {
  it('commits terminal success atomically without self-completing the Goal', async () => {
    const harness = await makeHarness();
    expect(harness.controlPlane.verifyActiveDispatch(
      harness.context,
      'verify-initial',
      SUPERVISOR_FENCE,
    )).toBe(true);

    harness.clock.advance(1_000);
    harness.controlPlane.recordTerminalResult({
      operationId: 'terminal-success',
      context: harness.context,
      result: terminal(harness.handle, 'succeeded', harness.clock.now()),
      supervisorFence: SUPERVISOR_FENCE,
    });

    const attempt = readDispatchAttemptRecord(harness.paths, harness.context.dispatchId, 1);
    expect(attempt).toMatchObject({
      status: 'success',
      result: { status: 'success', resultHash: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    const committedGoal = readGoalRecord(harness.paths, GOAL_ID);
    expect(committedGoal?.taskMemberships[0]?.lifecycle).toBe('terminal_pending_report');
    expect(committedGoal?.status).toBe('open');
    expect(attempt?.result?.evidenceRefs).toHaveLength(1);
    expect(harness.controlPlane.verifyActiveDispatch(
      harness.context,
      'verify-terminal',
      SUPERVISOR_FENCE,
    )).toBe(false);
  });

  it('keeps a missing success manifest retryable before submitting the terminal operation', async () => {
    const harness = await makeHarness();
    fs.unlinkSync(runtimeEvidenceManifestPath(harness.paths, harness.handle));
    const request = { operationId: 'terminal-awaiting-evidence', context: harness.context,
      result: terminal(harness.handle, 'succeeded', harness.clock.now()), supervisorFence: SUPERVISOR_FENCE };
    expect(() => harness.controlPlane.recordTerminalResult(request)).toThrow(/evidence.*pending/i);
    expect(readDispatchAttemptRecord(harness.paths, harness.context.dispatchId, 1)?.status).toBe('running');
    expect(harness.coordinator.getOutcome(GOAL_ID, canonicalRuntimeOperationId(request.operationId, 'terminal'))).toBeNull();
    writeRuntimeEvidenceFixture(harness.paths, harness.handle);
    expect(harness.controlPlane.recordTerminalResult(request)).toBe('committed');
    expect(readDispatchAttemptRecord(harness.paths, harness.context.dispatchId, 1)?.result?.evidenceRefs).toHaveLength(1);
    expect(harness.controlPlane.recordTerminalResult(request)).toBe('deduplicated');
  });

  it('invalidates before one retry and converges across a queued/start crash and restart', async () => {
    const harness = await makeHarness();
    harness.clock.advance(60_000);
    const deadlineAt = harness.clock.now();
    harness.controlPlane.invalidateDispatch({
      operationId: 'timeout-invalidation',
      context: harness.context,
      deadlineAt,
      supervisorFence: SUPERVISOR_FENCE,
    });
    harness.controlPlane.recordCancellationResult({
      operationId: 'timeout-cancellation',
      context: harness.context,
      result: {
        adapterId: harness.handle.adapterId,
        handleId: harness.handle.handleId,
        goalId: harness.handle.goalId,
        taskId: harness.handle.taskId,
        unitId: harness.handle.unitId,
        dispatchId: harness.handle.dispatchId,
        dispatchGeneration: harness.handle.dispatchGeneration,
        operationKey: 'timeout-cancellation',
        requestHash: '1'.repeat(64),
        fence: SUPERVISOR_FENCE,
        status: 'cancelled',
        cancelledAt: deadlineAt,
        reason: 'durable supervisor timeout',
      },
      supervisorFence: SUPERVISOR_FENCE,
    });
    expect(readDispatchAttemptRecord(harness.paths, harness.context.dispatchId, 1)?.status).toBe('invalidated');

    harness.failNextStart.value = true;
    await expect(harness.controlPlane.requestRetryDispatch({
      operationId: 'one-runtime-retry',
      previousContext: harness.context,
      deadlineAt,
      retryCount: 1,
      supervisorFence: SUPERVISOR_FENCE,
    })).rejects.toThrow('simulated crash');
    const retryId = `runtime-retry-${createHash('sha256')
      .update('one-runtime-retry')
      .digest('hex')}`;
    expect(readDispatchAttemptRecord(harness.paths, retryId, 2)?.status).toBe('queued');
    expect(harness.starts.size).toBe(1);
    harness.futureNextStart.value = true;
    await expect(harness.controlPlane.requestRetryDispatch({
      operationId: 'one-runtime-retry',
      previousContext: harness.context,
      deadlineAt,
      retryCount: 1,
      supervisorFence: SUPERVISOR_FENCE,
    })).rejects.toThrow(/exact adapter identity and local invocation bounds|causally bounded/);
    expect(harness.starts.size).toBe(2);

    harness.clock.advance(1_000);
    const retry = await harness.controlPlane.requestRetryDispatch({
      operationId: 'one-runtime-retry',
      previousContext: harness.context,
      deadlineAt,
      retryCount: 1,
      supervisorFence: SUPERVISOR_FENCE,
    });
    expect(retry.context).toMatchObject({
      dispatchId: retryId,
      dispatchGeneration: 2,
      repositoryBinding: harness.context.repositoryBinding,
      worktreeBinding: harness.context.worktreeBinding,
    });
    expect(retry.adapterIdentity).toEqual(runtimeAdapterIdentity(harness.paths));
    expect(readDispatchAttemptRecord(harness.paths, retryId, 2)).toMatchObject({
      status: 'running',
      startedAt: retry.handle.startedAt,
      lastHeartbeatAt: retry.handle.startedAt,
    });
    expect(harness.starts.size).toBe(2);
    expect(harness.controlPlane.verifyActiveDispatch(
      harness.context,
      'verify-old',
      SUPERVISOR_FENCE,
    )).toBe(false);
    expect(harness.controlPlane.verifyActiveDispatch(
      retry.context,
      'verify-retry',
      SUPERVISOR_FENCE,
    )).toBe(true);

    const restarted = new CanonicalRuntimeSupervisorControlPlane({
      paths: harness.paths,
      mutationCoordinator: harness.coordinator,
      capabilityProvider: harness.provider,
      clock: harness.clock,
      startAuthority: runtimeStartAuthority(
        harness.paths,
        harness.clock,
        harness.startReceipts,
        (request) => receiptForRequest(harness.startReceipts, request)!,
      ),
      recomputeDag: () => null,
      retryDispatchAuthority: retryDispatchAuthority(harness.paths),
    });
    const recovered = await restarted.requestRetryDispatch({
      operationId: 'one-runtime-retry',
      previousContext: harness.context,
      deadlineAt,
      retryCount: 1,
      supervisorFence: SUPERVISOR_FENCE,
    });
    expect(recovered).toEqual(retry);
    expect(recovered.adapterIdentity).toEqual(runtimeAdapterIdentity(harness.paths));
    expect(harness.starts.size).toBe(2);

    const revisionBeforeLateResult = readGoalRecord(harness.paths, GOAL_ID)!.revision;
    expect(restarted.recordTerminalResult({
      operationId: 'late-old-result',
      context: harness.context,
      result: terminal(harness.handle, 'succeeded', harness.clock.now(), 'late-result'),
      supervisorFence: SUPERVISOR_FENCE,
    })).toBe('stale');
    expect(readGoalRecord(harness.paths, GOAL_ID)?.revision).toBe(revisionBeforeLateResult);

    harness.clock.advance(1_000);
    restarted.recordTerminalResult({
      operationId: 'retry-failed',
      context: retry.context,
      result: terminal(retry.handle, 'failed', harness.clock.now()),
      supervisorFence: SUPERVISOR_FENCE,
    });
    expect(readGoalRecord(harness.paths, GOAL_ID)?.taskMemberships[0]?.lifecycle).toBe('failed');
    expect(listDispatchAttemptRecords(harness.paths)
      .sort((left, right) => left.dispatchGeneration - right.dispatchGeneration)
      .map((attempt) => attempt.status)).toEqual([
      'invalidated',
      'failed',
    ]);
  });

  it('recovers a planned retry saga when queue submission never occurred', async () => {
    const harness = await makeHarness();
    harness.clock.advance(60_000);
    const deadlineAt = harness.clock.now();
    harness.controlPlane.invalidateDispatch({ operationId: 'planned-invalidation', context: harness.context,
      deadlineAt, supervisorFence: SUPERVISOR_FENCE });
    harness.controlPlane.recordCancellationResult({ operationId: 'planned-cancellation', context: harness.context,
      result: { adapterId: harness.handle.adapterId, handleId: harness.handle.handleId,
        goalId: GOAL_ID, taskId: TASK_ID, unitId: UNIT_ID,
        dispatchId: harness.context.dispatchId, dispatchGeneration: 1,
        operationKey: 'planned-cancellation', requestHash: createHash('sha256').update(JSON.stringify({ handle: harness.handle, reason: 'durable supervisor timeout' })).digest('hex'),
        fence: SUPERVISOR_FENCE, status: 'cancelled', cancelledAt: deadlineAt, reason: 'durable supervisor timeout' },
      supervisorFence: SUPERVISOR_FENCE });
    const request = { operationId: 'planned-retry', previousContext: harness.context, deadlineAt,
      retryCount: 1 as const, supervisorFence: SUPERVISOR_FENCE };
    const submit = harness.coordinator.submit.bind(harness.coordinator);
    const intercepted = vi.spyOn(harness.coordinator, 'submit').mockImplementation((intent, actor) => {
      if (typeof intent.payload === 'object' && intent.payload !== null && !Array.isArray(intent.payload)
        && intent.payload.kind === 'runtime_retry_dispatch_queued') throw new Error('crash before retry queue submission');
      return submit(intent, actor);
    });
    await expect(harness.controlPlane.requestRetryDispatch(request)).rejects.toThrow('crash before retry queue submission');
    intercepted.mockRestore();
    expect(harness.controlPlane.listRecoverableDispatchStarts()).toMatchObject([{ phase: 'planned', retryOrdinal: 1 }]);
    expect(listDispatchAttemptRecords(harness.paths)).toHaveLength(1);
    const retry = await harness.controlPlane.requestRetryDispatch(request);
    expect(retry.context.dispatchGeneration).toBe(2);
    expect(readDispatchAttemptRecord(harness.paths, retry.context.dispatchId, 2)?.status).toBe('running');
    expect(harness.starts.size).toBe(2);
    expect(await harness.controlPlane.requestRetryDispatch(request)).toEqual(retry);
  });

  it('records deterministic effect receipts without treating unsupported as applied', async () => {
    const harness = await makeHarness();
    const effect = {
      effectId: 'effect-unsupported',
      goalId: GOAL_ID,
      taskId: TASK_ID,
      unitId: UNIT_ID,
      dispatchId: harness.context.dispatchId,
      dispatchGeneration: harness.context.dispatchGeneration,
      kind: 'instruction' as const,
      delivery: 'live' as const,
      instruction: 'continue',
      createdAt: harness.clock.now(),
    };
    const acknowledgement: RuntimeEffectAcknowledgement = {
      adapterId: harness.handle.adapterId,
      handleId: harness.handle.handleId,
      goalId: GOAL_ID,
      taskId: TASK_ID,
      unitId: UNIT_ID,
      dispatchId: harness.context.dispatchId,
      dispatchGeneration: harness.context.dispatchGeneration,
      effectId: effect.effectId,
      operationKey: 'unsupported-effect-receipt',
      requestHash: '4'.repeat(64),
      fence: SUPERVISOR_FENCE,
      status: 'capability_unsupported',
      acknowledgedAt: harness.clock.now(),
      reason: 'live instructions are unsupported',
    };
    const claim = {
      claimId: 'claim-unsupported',
      effect,
      context: harness.context,
      handle: harness.handle,
    };
    harness.controlPlane.authorizeEffect(claim);
    const authorizationRevision = readGoalRecord(harness.paths, GOAL_ID)!.revision;
    harness.clock.advance(1_000);
    harness.controlPlane.authorizeEffect(claim);
    expect(readGoalRecord(harness.paths, GOAL_ID)!.revision).toBe(authorizationRevision);
    const claimReceipt = harness.controlPlane.claimEffect(claim, SUPERVISOR_FENCE);
    harness.controlPlane.acknowledgeEffect({
      operationId: 'unsupported-effect-receipt',
      claimReceipt,
      effect,
      acknowledgement,
      supervisorFence: SUPERVISOR_FENCE,
    });
    harness.controlPlane.acknowledgeEffect({
      operationId: 'unsupported-effect-receipt',
      claimReceipt,
      effect,
      acknowledgement,
      supervisorFence: SUPERVISOR_FENCE,
    });
    const outcome = harness.coordinator.getOutcome(
      GOAL_ID,
      canonicalRuntimeOperationId('unsupported-effect-receipt', 'effect-acknowledgement'),
    );
    expect(outcome).toMatchObject({
      status: 'committed',
      result: {
        effectId: effect.effectId,
        acknowledgementStatus: 'capability_unsupported',
        applied: false,
      },
      deduplicated: true,
    });

    harness.clock.advance(1_000);
    const dagControlPlane = new CanonicalRuntimeSupervisorControlPlane({
      paths: harness.paths,
      mutationCoordinator: harness.coordinator,
      capabilityProvider: harness.provider,
      clock: harness.clock,
      startAuthority: runtimeStartAuthority(
        harness.paths,
        harness.clock,
        harness.startReceipts,
        (request) => receiptForRequest(harness.startReceipts, request)!,
      ),
      recomputeDag: (current) => ({
        ...current,
        revision: current.revision + 1,
        taskMemberships: current.taskMemberships.map((membership) => ({
          ...membership,
          lifecycle: membership.taskId === TASK_ID ? 'blocked' as const : membership.lifecycle,
        })),
        updatedAt: harness.clock.now(),
      }),
      retryDispatchAuthority: retryDispatchAuthority(harness.paths),
    });
    dagControlPlane.recomputeDagReadiness(GOAL_ID, 'dag-readiness', SUPERVISOR_FENCE);
    expect(readGoalRecord(harness.paths, GOAL_ID)?.taskMemberships[0]?.lifecycle).toBe('blocked');
  });
  it('rejects future-dated effect authority before projection', async () => {
    const harness = await makeHarness();
    const effect = {
      effectId: 'effect-future',
      goalId: GOAL_ID,
      taskId: TASK_ID,
      unitId: UNIT_ID,
      dispatchId: harness.context.dispatchId,
      dispatchGeneration: harness.context.dispatchGeneration,
      kind: 'instruction' as const,
      delivery: 'live' as const,
      instruction: 'must not be authorized',
      createdAt: new Date(harness.clock.value + 60_000).toISOString(),
    };
    expect(() => harness.controlPlane.authorizeEffect({
      claimId: 'claim-future',
      effect,
      context: harness.context,
      handle: harness.handle,
    })).toThrow(/authorization future/);
  });

  it('rejects revoked effect authority before projection', async () => {
    const harness = await makeHarness();
    harness.authority.revokeBeforeGeneration(
      GOAL_ID,
      'coordinator',
      'coordinator-1',
      2,
    );
    expect(() => harness.controlPlane.authorizeEffect({
      claimId: 'claim-revoked',
      effect: {
        effectId: 'effect-revoked',
        goalId: GOAL_ID,
        taskId: TASK_ID,
        unitId: UNIT_ID,
        dispatchId: harness.context.dispatchId,
        dispatchGeneration: harness.context.dispatchGeneration,
        kind: 'instruction' as const,
        delivery: 'live' as const,
        instruction: 'must not be authorized',
        createdAt: harness.clock.now(),
      },
      context: harness.context,
      handle: harness.handle,
    })).toThrow(/revoked|rejected/);
    expect(harness.controlPlane.enumerateClaimableEffects(SUPERVISOR_FENCE)).toEqual([]);
  });
  it('rejects forged and displaced supervisor generations at the control-plane boundary', async () => {
    const harness = await makeHarness();
    const forgedFence = Object.freeze({
      ownerToken: 'replacement-supervisor',
      generation: SUPERVISOR_FENCE.generation + 1,
    });
    expect(harness.controlPlane.enumerateActiveDispatches(SUPERVISOR_FENCE)).toHaveLength(1);
    expect(() => harness.controlPlane.enumerateActiveDispatches(forgedFence))
      .toThrow(/current durable lease receipt/);
    harness.controlPlane.releaseSupervisorLease(harness.lease);
    const replacementLease = harness.controlPlane.acquireSupervisorLease({
      ownerToken: forgedFence.ownerToken,
      leaseDurationMs: 2_000_000_000,
    });
    expect(harness.controlPlane.enumerateActiveDispatches(replacementLease.fence)).toHaveLength(1);
    expect(() => harness.controlPlane.verifyActiveDispatch(
      harness.context,
      'stale-supervisor-operation',
      SUPERVISOR_FENCE,
    )).toThrow(/stale|displaced|durable lease receipt/);
  });
  it('reissues fresh fence-scoped coordinator authority for claim-only recovery after lease turnover', async () => {
    const harness = await makeHarness({ includeSecondUnit: true });
    const currentGoal = readGoalRecord(harness.paths, GOAL_ID)!;
    const secondBase: DispatchContext = {
      ...harness.context,
      unitId: 'unit-2',
      dispatchId: 'dispatch-claim-recovery',
    };
    const secondContext = retryDispatchAuthority(harness.paths).derive({
      operationId: 'claim-recovery-facts',
      goal: currentGoal,
      previousContext: secondBase,
      dispatchId: secondBase.dispatchId,
      dispatchGeneration: secondBase.dispatchGeneration,
    }).context;
    const initialAttempt = readDispatchAttemptRecord(
      harness.paths,
      harness.context.dispatchId,
      harness.context.dispatchGeneration,
    )!;
    writeDispatchAttemptRecord(harness.paths, {
      ...initialAttempt,
      unitId: secondContext.unitId,
      dispatchId: secondContext.dispatchId,
      status: 'queued',
      startedAt: null,
      lastHeartbeatAt: null,
      ownerAgentId: 'worker-2',
      fence: {
        ...initialAttempt.fence,
        goalRevision: currentGoal.revision,
        dispatchId: secondContext.dispatchId,
        issuedBy: {
          ...initialAttempt.fence.issuedBy,
          expectedGoalRevision: currentGoal.revision,
        },
      },
    });
    harness.controlPlane.planDispatchStart({
      logicalOperationId: 'claim-only-start',
      adapterIdentity: runtimeAdapterIdentity(harness.paths),
      context: secondContext,
      ownerAgentId: 'worker-2',
      heartbeatIntervalMs: 100_000,
      timeoutOverrideMs: null,
      rootDispatchId: secondContext.dispatchId,
      retryOrdinal: 0,
    });

    const capabilityKeysBeforeClaim = new Set(harness.provider.contexts.keys());
    const claimed = harness.controlPlane.claimDispatchStart(
      secondContext,
      harness.lease.fence,
    );
    expect(claimed.phase).toBe('starting');
    const initialClaimCapability = [...harness.provider.contexts]
      .find(([key]) => !capabilityKeysBeforeClaim.has(key))?.[1];
    expect(initialClaimCapability).toMatchObject({
      actorKind: 'coordinator',
      issuedAt: harness.clock.now(),
    });

    harness.clock.advance(300_001);
    expect(Date.parse(initialClaimCapability!.expiresAt)).toBeLessThanOrEqual(harness.clock.value);
    harness.controlPlane.releaseSupervisorLease(harness.lease);
    const replacementLease = harness.controlPlane.acquireSupervisorLease({
      ownerToken: 'claim-recovery-supervisor',
      leaseDurationMs: 2_000_000_000,
    });
    const capabilityKeysBeforeRecovery = new Set(harness.provider.contexts.keys());

    const recovered = await harness.controlPlane.executeAdapterStart(
      secondContext,
      replacementLease.fence,
    );
    const recoveryCapability = [...harness.provider.contexts]
      .find(([key]) => !capabilityKeysBeforeRecovery.has(key))?.[1];
    expect(recoveryCapability).toMatchObject({
      actorKind: 'coordinator',
      issuedAt: harness.clock.now(),
    });
    expect(recoveryCapability?.operationId).not.toBe(initialClaimCapability?.operationId);
    expect(Date.parse(recoveryCapability!.expiresAt)).toBeGreaterThan(harness.clock.value);
    expect(recovered).toMatchObject({
      phase: 'started',
      startSupervisorFence: replacementLease.fence,
      startReceipt: {
        fence: {
          supervisorFence: replacementLease.fence,
        },
      },
    });
  });
  it('rejects retry-of-retry lineage after the sole canonical retry', async () => {
    const harness = await makeHarness();
    harness.clock.advance(60_000);
    const firstDeadline = harness.clock.now();
    harness.controlPlane.invalidateDispatch({
      operationId: 'root-timeout',
      context: harness.context,
      deadlineAt: firstDeadline,
      supervisorFence: SUPERVISOR_FENCE,
    });
    harness.controlPlane.recordCancellationResult({
      operationId: 'root-cancel',
      context: harness.context,
      result: {
        adapterId: harness.handle.adapterId,
        handleId: harness.handle.handleId,
        goalId: harness.handle.goalId,
        taskId: harness.handle.taskId,
        unitId: harness.handle.unitId,
        dispatchId: harness.handle.dispatchId,
        dispatchGeneration: harness.handle.dispatchGeneration,
        operationKey: 'root-cancel',
        requestHash: '2'.repeat(64),
        fence: SUPERVISOR_FENCE,
        status: 'cancelled',
        cancelledAt: firstDeadline,
        reason: 'root timeout',
      },
      supervisorFence: SUPERVISOR_FENCE,
    });
    const retry = await harness.controlPlane.requestRetryDispatch({
      operationId: 'root-retry',
      previousContext: harness.context,
      deadlineAt: firstDeadline,
      retryCount: 1,
      supervisorFence: SUPERVISOR_FENCE,
    });

    harness.clock.advance(60_000);
    const retryDeadline = harness.clock.now();
    harness.controlPlane.invalidateDispatch({
      operationId: 'retry-timeout',
      context: retry.context,
      deadlineAt: retryDeadline,
      supervisorFence: SUPERVISOR_FENCE,
    });
    harness.controlPlane.recordCancellationResult({
      operationId: 'retry-cancel',
      context: retry.context,
      result: {
        adapterId: retry.handle.adapterId,
        handleId: retry.handle.handleId,
        goalId: retry.handle.goalId,
        taskId: retry.handle.taskId,
        unitId: retry.handle.unitId,
        dispatchId: retry.handle.dispatchId,
        dispatchGeneration: retry.handle.dispatchGeneration,
        operationKey: 'retry-cancel',
        requestHash: '3'.repeat(64),
        fence: SUPERVISOR_FENCE,
        status: 'cancelled',
        cancelledAt: retryDeadline,
        reason: 'retry timeout',
      },
      supervisorFence: SUPERVISOR_FENCE,
    });

    await expect(harness.controlPlane.requestRetryDispatch({
      operationId: 'forbidden-second-retry',
      previousContext: retry.context,
      deadlineAt: retryDeadline,
      retryCount: 1,
      supervisorFence: SUPERVISOR_FENCE,
    })).rejects.toThrow(/retry-of-retry/);
  });

  it('reuses byte-identical actor authorization after a fresh provider restart', async () => {
    const harness = await makeHarness();
    harness.clock.advance(1_000);
    const result = terminal(harness.handle, 'succeeded', harness.clock.now());
    expect(harness.controlPlane.recordTerminalResult({
      operationId: 'restart-terminal',
      context: harness.context,
      result,
      supervisorFence: SUPERVISOR_FENCE,
    })).toBe('committed');

    const restarted = new CanonicalRuntimeSupervisorControlPlane({
      paths: { ...harness.paths },
      mutationCoordinator: harness.coordinator,
      capabilityProvider: {
        issue() {
          throw new Error('fresh provider must not reissue a committed actor envelope');
        },
      },
      clock: harness.clock,
      startAuthority: runtimeStartAuthority(
        harness.paths,
        harness.clock,
        harness.startReceipts,
        (request) => receiptForRequest(harness.startReceipts, request)!,
      ),
      recomputeDag: () => null,
      retryDispatchAuthority: retryDispatchAuthority(harness.paths),
    });

    expect(restarted.recordTerminalResult({
      operationId: 'restart-terminal',
      context: harness.context,
      result,
      supervisorFence: SUPERVISOR_FENCE,
    })).toBe('deduplicated');
  });

  it('rejects a paths/coordinator store identity mismatch', async () => {
    const harness = await makeHarness();
    const otherPaths = paths();
    expect(() => new CanonicalRuntimeSupervisorControlPlane({
      paths: otherPaths,
      mutationCoordinator: harness.coordinator,
      capabilityProvider: harness.provider,
      clock: harness.clock,
      startAuthority: runtimeStartAuthority(
        otherPaths,
        harness.clock,
        harness.startReceipts,
        (request) => receiptForRequest(harness.startReceipts, request)!,
      ),
      recomputeDag: () => null,
      retryDispatchAuthority: retryDispatchAuthority(otherPaths),
    })).toThrow(/durable canonical authority identity/);
  });
  it('aggregates mixed multi-unit terminal order without success masking failure', async () => {
    const harness = await makeHarness({ includeSecondUnit: true });
    const currentGoal = readGoalRecord(harness.paths, GOAL_ID)!;
    const secondBase: DispatchContext = {
      ...harness.context,
      unitId: 'unit-2',
      dispatchId: 'dispatch-second',
    };
    const secondContext = retryDispatchAuthority(harness.paths).derive({
      operationId: 'second-unit-facts',
      goal: currentGoal,
      previousContext: secondBase,
      dispatchId: secondBase.dispatchId,
      dispatchGeneration: secondBase.dispatchGeneration,
    }).context;
    const secondHandle: AdapterDispatchHandle = {
      ...harness.handle,
      unitId: 'unit-2',
      dispatchId: 'dispatch-second',
      handleId: 'fake-second',
    };
    const initial = readDispatchAttemptRecord(harness.paths, harness.context.dispatchId, 1)!;
    writeDispatchAttemptRecord(harness.paths, {
      ...initial,
      unitId: 'unit-2',
      dispatchId: 'dispatch-second',
      status: 'queued',
      startedAt: null,
      lastHeartbeatAt: null,
      ownerAgentId: 'worker-2',
      fence: {
        ...initial.fence,
        goalRevision: currentGoal.revision,
        dispatchId: 'dispatch-second',
        issuedBy: {
          ...initial.fence.issuedBy,
          expectedGoalRevision: currentGoal.revision,
        },
      },
    });
    harness.controlPlane.planDispatchStart({
      logicalOperationId: 'second-unit-start',
      adapterIdentity: runtimeAdapterIdentity(harness.paths),
      context: secondContext,
      ownerAgentId: 'worker-2',
      heartbeatIntervalMs: 100_000,
      timeoutOverrideMs: null,
      rootDispatchId: secondContext.dispatchId,
      retryOrdinal: 0,
    });
    harness.starts.set(secondContext.dispatchId, secondHandle);
    const secondStart = await harness.controlPlane.executeAdapterStart(
      secondContext,
      SUPERVISOR_FENCE,
    );
    expect(secondStart.handle).toEqual(secondHandle);
    expect(secondStart.startReceipt).not.toBeNull();
    harness.controlPlane.markDispatchRunning({
      operationId: 'second-unit-start',
      context: secondContext,
      handle: secondHandle,
      supervisorFence: SUPERVISOR_FENCE,
    });
    harness.controlPlane.projectDispatchRegistration({
      context: secondContext,
      handle: secondHandle,
      adapterIdentity: runtimeAdapterIdentity(harness.paths),
      heartbeatIntervalMs: 100_000,
      timeoutOverrideMs: null,
      rootDispatchId: secondContext.dispatchId,
      retryOrdinal: 0,
    }, SUPERVISOR_FENCE);
    harness.controlPlane.markDispatchStartRegistered(secondContext, SUPERVISOR_FENCE);
    const unrelatedRevision = readGoalRecord(harness.paths, GOAL_ID)!;
    const unrelatedOperationId = randomUUID();
    const unrelatedActor = harness.provider.issue({
      operationId: unrelatedOperationId,
      goalId: GOAL_ID,
      allowedOperation: 'update_goal',
      expectedGoalRevision: unrelatedRevision.revision,
    });
    harness.coordinator.submit({
      operationId: unrelatedOperationId,
      goalId: GOAL_ID,
      allowedOperation: 'update_goal',
      expectedGoalRevision: unrelatedRevision.revision,
      payload: { kind: 'test_unrelated_goal_revision' },
    }, unrelatedActor);
    const unrelatedOutcomes = harness.coordinator.drainGoal(
      GOAL_ID,
      (current) => ({
        goal: {
          ...current,
          revision: current.revision + 1,
          updatedAt: harness.clock.now(),
        },
        result: { revised: true },
        event: { type: 'test_unrelated_goal_revised' },
      }),
      unrelatedOperationId,
    );
    expect(unrelatedOutcomes.find(
      (outcome) => outcome.operationId === unrelatedOperationId,
    )?.status).toBe('committed');
    harness.controlPlane.markDispatchRunning({
      operationId: 'second-unit-start',
      context: secondContext,
      handle: secondHandle,
    });
    harness.controlPlane.projectDispatchRegistration({
      context: secondContext,
      handle: secondHandle,
      adapterIdentity: runtimeAdapterIdentity(harness.paths),
      heartbeatIntervalMs: 100_000,
      timeoutOverrideMs: null,
      rootDispatchId: secondContext.dispatchId,
      retryOrdinal: 0,
    });
    harness.controlPlane.markDispatchStartRegistered(secondContext);

    harness.clock.advance(1_000);
    expect(harness.controlPlane.recordTerminalResult({
      operationId: 'second-failed',
      context: secondContext,
      result: terminal(secondHandle, 'failed', harness.clock.now()),
      supervisorFence: SUPERVISOR_FENCE,
    })).toBe('committed');
    harness.clock.advance(1_000);
    expect(harness.controlPlane.recordTerminalResult({
      operationId: 'first-succeeded-after-failure',
      context: harness.context,
      result: terminal(harness.handle, 'succeeded', harness.clock.now()),
      supervisorFence: SUPERVISOR_FENCE,
    })).toBe('committed');

    expect(readGoalRecord(harness.paths, GOAL_ID)?.taskMemberships[0]?.lifecycle).toBe('failed');
  });
  it('rebases one logical DAG operation across a Goal revision race', async () => {
    const harness = await makeHarness();
    let raced = false;
    const operationIds: string[] = [];
    const raceOperationId = randomUUID();
    const controlPlane = new CanonicalRuntimeSupervisorControlPlane({
      paths: harness.paths,
      mutationCoordinator: harness.coordinator,
      capabilityProvider: harness.provider,
      clock: harness.clock,
      startAuthority: runtimeStartAuthority(
        harness.paths,
        harness.clock,
        harness.startReceipts,
        (request) => receiptForRequest(harness.startReceipts, request)!,
      ),
      recomputeDag: (current, operationId) => {
        operationIds.push(operationId);
        if (!raced) {
          raced = true;
          const actor = harness.provider.issue({
            operationId: raceOperationId,
            goalId: GOAL_ID,
            allowedOperation: 'update_goal',
            expectedGoalRevision: current.revision,
          });
          harness.coordinator.submit({
            operationId: raceOperationId,
            goalId: GOAL_ID,
            allowedOperation: 'update_goal',
            expectedGoalRevision: current.revision,
            payload: { kind: 'test_goal_revision_race' },
          }, actor);
          harness.coordinator.drainGoal(GOAL_ID, (goalValue) => ({
            goal: {
              ...goalValue,
              revision: goalValue.revision + 1,
              updatedAt: harness.clock.now(),
            },
            result: { raced: true },
            event: { type: 'test_goal_revision_raced' },
          }), raceOperationId);
        }
        return {
          ...current,
          revision: current.revision + 1,
          taskMemberships: current.taskMemberships.map((membership) => ({
            ...membership,
            lifecycle: 'blocked' as const,
          })),
          updatedAt: harness.clock.now(),
        };
      },
      retryDispatchAuthority: retryDispatchAuthority(harness.paths),
    });

    controlPlane.recomputeDagReadiness(GOAL_ID, 'logical-race', SUPERVISOR_FENCE);

    expect(operationIds).toHaveLength(2);
    expect(new Set(operationIds).size).toBe(2);
    expect(readGoalRecord(harness.paths, GOAL_ID)?.taskMemberships[0]?.lifecycle).toBe('blocked');
  });
  it('finalizes a claimed outbox receipt after dispatch generation closure', async () => {
    const harness = await makeHarness();
    const runtimeEffect = {
      effectId: 'effect-after-close',
      goalId: GOAL_ID,
      taskId: TASK_ID,
      unitId: UNIT_ID,
      dispatchId: harness.context.dispatchId,
      dispatchGeneration: harness.context.dispatchGeneration,
      kind: 'instruction' as const,
      delivery: 'live' as const,
      instruction: 'apply exactly once',
      createdAt: harness.clock.now(),
    };
    const claim = {
      claimId: 'claim-after-close',
      effect: runtimeEffect,
      context: harness.context,
      handle: harness.handle,
    };
    expect(harness.controlPlane.verifyActiveDispatch(
      harness.context,
      'verify-before-effect-claim',
      SUPERVISOR_FENCE,
    )).toBe(true);
    harness.controlPlane.authorizeEffect(claim);
    expect(harness.controlPlane.enumerateClaimableEffects(SUPERVISOR_FENCE)).toEqual([claim]);
    const claimReceipt = harness.controlPlane.claimEffect(claim, SUPERVISOR_FENCE);
    expect(claimReceipt.disposition).toBe('claimed');
    expect(harness.controlPlane.claimEffect(claim, SUPERVISOR_FENCE).disposition).toBe('deduplicated');

    harness.clock.advance(1_000);
    harness.controlPlane.invalidateDispatch({
      operationId: 'close-before-effect-ack',
      context: harness.context,
      deadlineAt: harness.clock.now(),
      supervisorFence: SUPERVISOR_FENCE,
    });
    expect(harness.controlPlane.verifyDispatchGeneration(
      harness.context,
      'verify-closed-before-effect-receipt',
      SUPERVISOR_FENCE,
    )).toBe('invalidated');
    const acknowledgement: RuntimeEffectAcknowledgement = {
      adapterId: harness.handle.adapterId,
      handleId: harness.handle.handleId,
      goalId: GOAL_ID,
      taskId: TASK_ID,
      unitId: UNIT_ID,
      dispatchId: harness.context.dispatchId,
      dispatchGeneration: harness.context.dispatchGeneration,
      effectId: runtimeEffect.effectId,
      operationKey: 'effect-after-close-ack',
      requestHash: '5'.repeat(64),
      fence: SUPERVISOR_FENCE,
      status: 'applied',
      acknowledgedAt: harness.clock.now(),
      reason: null,
    };
    harness.controlPlane.acknowledgeEffect({
      operationId: 'effect-after-close-ack',
      claimReceipt,
      effect: runtimeEffect,
      acknowledgement,
      supervisorFence: SUPERVISOR_FENCE,
    });

    expect(harness.controlPlane.enumerateClaimableEffects(SUPERVISOR_FENCE)).toEqual([]);
  });
  it('rejects forged and displaced supervisor lease authority', async () => {
    const harness = await makeHarness();
    expect(() => harness.controlPlane.verifyActiveDispatch(
      harness.context,
      'forged-lease',
      { ownerToken: 'forged-owner', generation: SUPERVISOR_FENCE.generation },
    )).toThrow(/durable lease receipt/);
    expect(() => harness.controlPlane.acquireSupervisorLease({
      ownerToken: 'displacing-owner',
      leaseDurationMs: 30_000,
    })).toThrow(/held by generation/);
  });

  it('fails closed when the anchored runtime projection is lost', async () => {
    const harness = await makeHarness();
    fs.unlinkSync(path.join(harness.paths.baseDir, 'runtime-control-plane.json'));
    expect(() => harness.controlPlane.verifyDispatchGeneration(
      harness.context,
      'projection-loss',
      SUPERVISOR_FENCE,
    )).toThrow(/projection revision and hash/);
  });

  it('rejects a duplicate full effect identity under a different claim', async () => {
    const harness = await makeHarness();
    const effect = {
      effectId: 'duplicate-full-effect',
      goalId: GOAL_ID,
      taskId: TASK_ID,
      unitId: UNIT_ID,
      dispatchId: harness.context.dispatchId,
      dispatchGeneration: harness.context.dispatchGeneration,
      kind: 'instruction' as const,
      delivery: 'live' as const,
      instruction: 'apply exactly once',
      createdAt: harness.clock.now(),
    };
    harness.controlPlane.authorizeEffect({
      claimId: 'duplicate-effect-claim-a',
      effect,
      context: harness.context,
      handle: harness.handle,
    });
    expect(() => harness.controlPlane.authorizeEffect({
      claimId: 'duplicate-effect-claim-b',
      effect,
      context: harness.context,
      handle: harness.handle,
    })).toThrow(/full effect identity/);
  });

  it('does not terminalize or retry from caller-supplied cancellation without durable cleanup proof', async () => {
    const harness = await makeHarness();
    harness.clock.advance(60_000);
    const deadlineAt = harness.clock.now();
    harness.controlPlane.invalidateDispatch({
      operationId: 'unproven-cleanup-invalidation',
      context: harness.context,
      deadlineAt,
      supervisorFence: SUPERVISOR_FENCE,
    });
    expect(harness.controlPlane.recordRetryExhausted({
      operationId: 'unproven-cleanup-terminal',
      context: harness.context,
      deadlineAt,
      cancellationResult: {
        adapterId: harness.handle.adapterId,
        handleId: harness.handle.handleId,
        goalId: harness.handle.goalId,
        taskId: harness.handle.taskId,
        unitId: harness.handle.unitId,
        dispatchId: harness.handle.dispatchId,
        dispatchGeneration: harness.handle.dispatchGeneration,
        operationKey: 'invented-cleanup',
        requestHash: '6'.repeat(64),
        fence: SUPERVISOR_FENCE,
        status: 'cancelled',
        cancelledAt: deadlineAt,
        reason: 'caller assertion without adapter outbox receipt',
      },
      supervisorFence: SUPERVISOR_FENCE,
    })).toBe('stale');
    expect(readDispatchAttemptRecord(
      harness.paths,
      harness.context.dispatchId,
      harness.context.dispatchGeneration,
    )?.status).toBe('invalidated');
  });
});
