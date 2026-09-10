import { randomUUID } from 'node:crypto';
import { writeRuntimeEvidenceFixture } from './g003-evidence-fixture.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import {
  CanonicalRuntimeService,
  type CanonicalDispatchFactsProvider,
  type CanonicalDispatchFactsReceipt,
  type CanonicalDispatchFactsReceiptStore,
} from '../src/orchestration/canonical-runtime.js';
import {
  buildCanonicalDispatchContext,
  buildCanonicalDispatchFacts,
  buildCanonicalRepositoryFact,
  buildCanonicalWorktreeFact,
  canonicalDispatchFactsReceiptContent,
  type CanonicalDispatchFacts,
} from '../src/orchestration/dispatch.js';
import {
  CanonicalRuntimeSupervisorControlPlane,
  type CanonicalRetryDispatchAuthority,
  type RuntimeControlPlaneCapabilityProvider,
  type RuntimeControlPlaneCapabilityRequest,
} from '../src/orchestration/runtime-control-plane.js';
import { RuntimeSupervisor } from '../src/orchestration/supervisor.js';
import {
  DefaultWorktreeManager,
  MutationCoordinatorWorktreeOperationAuthority,
  type GitInvocation,
} from '../src/orchestration/worktree-manager.js';
import { FakeRuntimeAdapter } from '../src/runtime/fake-adapter.js';
import type {
  RuntimeAdapterStartAuthority,
  RuntimeStartReceipt,
  RuntimeStartRequest,
} from '../src/runtime/adapter.js';
import {
  ActorContextAuthority,
  deriveActorAuthorityFloorFile,
} from '../src/state/actor-context.js';
import type { ActorContext } from '../src/state/control-plane-schema.js';
import { CONTROL_PLANE_SCHEMA_VERSION } from '../src/state/control-plane-schema.js';
import { readDispatchAttemptRecord } from '../src/state/dispatch-attempts.js';
import { EventSequencer } from '../src/state/event-sequencer.js';
import { bootstrapGoalRecord, type GoalRecord, readGoalRecord } from '../src/state/goals.js';
import { MutationCoordinator, mutationOperationReference } from '../src/state/mutation-coordinator.js';
import { ensureBaseState, resolvePaths, type ZigrixPaths } from '../src/state/paths.js';
import { readRepositoryRecord, readWorktreeRecord } from '../src/state/worktrees.js';

const roots: string[] = [];
const NOW = '2026-07-14T12:00:00.000Z';
const GOAL_ID = 'goal-production-runtime';
const TASK_ID = 'TASK-20260714-900';
const UNIT_ID = 'unit-production';
const PLAN_HASH = 'a'.repeat(64);
const FACTS_AUTHORITY_ID = 'canonical-facts:production-runtime';

class Clock {
  value = Date.parse(NOW);
  now = (): string => new Date(this.value).toISOString();
}

type FactsReceiptState = Readonly<{
  schemaVersion: 1;
  kind: 'canonical_dispatch_facts_receipts';
  authorityId: string;
  receipts: Readonly<Record<string, CanonicalDispatchFactsReceipt>>;
}>;

class DurableFactsReceiptStore implements CanonicalDispatchFactsReceiptStore {
  readonly storePath: string;

  constructor(
    private readonly paths: ZigrixPaths,
    private readonly authorityId: string,
  ) {
    this.storePath = path.join(paths.baseDir, 'canonical-facts-receipts.json');
    if (fs.existsSync(this.storePath)) {
      this.read();
    } else {
      this.persist({
        schemaVersion: 1,
        kind: 'canonical_dispatch_facts_receipts',
        authorityId,
        receipts: {},
      });
    }
  }

  getCompositionIdentity() {
    return Object.freeze({
      kind: 'canonical-facts-store' as const,
      authorityId: this.authorityId,
      baseDir: fs.realpathSync.native(this.paths.baseDir),
      durableStorePath: this.storePath,
    });
  }

  readCompleteFactsReceipt(factsSnapshotHash: string): CanonicalDispatchFactsReceipt | null {
    return this.read().receipts[factsSnapshotHash] ?? null;
  }

  record(facts: CanonicalDispatchFacts): CanonicalDispatchFactsReceipt {
    const state = this.read();
    const content = canonicalDispatchFactsReceiptContent(facts);
    const receipt: CanonicalDispatchFactsReceipt = Object.freeze({
      receiptId: `facts-${facts.snapshotHash}`,
      authorityId: this.authorityId,
      ...content,
    });
    const existing = state.receipts[facts.snapshotHash];
    if (existing !== undefined) {
      if (JSON.stringify(existing) !== JSON.stringify(receipt)) {
        throw new Error('durable facts receipt replay changed its canonical content');
      }
      return existing;
    }
    this.persist({
      ...state,
      receipts: { ...state.receipts, [facts.snapshotHash]: receipt },
    });
    return receipt;
  }

  private read(): FactsReceiptState {
    const state = JSON.parse(fs.readFileSync(this.storePath, 'utf8')) as Partial<FactsReceiptState>;
    if (
      state.schemaVersion !== 1
      || state.kind !== 'canonical_dispatch_facts_receipts'
      || state.authorityId !== this.authorityId
      || state.receipts === null
      || typeof state.receipts !== 'object'
      || Array.isArray(state.receipts)
    ) {
      throw new Error('durable facts receipt store identity or content is invalid');
    }
    return state as FactsReceiptState;
  }

  private persist(state: FactsReceiptState): void {
    const temporaryPath = `${this.storePath}.${randomUUID()}.tmp`;
    const descriptor = fs.openSync(temporaryPath, 'wx', 0o600);
    try {
      fs.writeFileSync(descriptor, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    fs.renameSync(temporaryPath, this.storePath);
    const directory = fs.openSync(path.dirname(this.storePath), 'r');
    try {
      fs.fsyncSync(directory);
    } finally {
      fs.closeSync(directory);
    }
  }
}
type FactsProviderInput = Parameters<CanonicalDispatchFactsProvider['getFacts']>[0];

function buildProductionFacts(input: FactsProviderInput): CanonicalDispatchFacts {
  return buildCanonicalDispatchFacts({
    schemaVersion: 1,
    sourceRevision: input.goal.revision,
    goal: input.goal,
    taskId: input.taskId,
    unitId: input.unitId,
    decisionGates: [],
    declaredDecisionGateIds: [],
    adapterCapability: {
      adapterId: input.adapterId,
      capabilityId: 'fake-production-v1',
      supported: true,
    },
    executionUnits: [{ unitId: input.unitId, status: 'ready', dependsOn: [] }],
    repositories: input.repositories.map((record) =>
      buildCanonicalRepositoryFact(record, input.goal.goalId, input.taskId)),
    worktrees: input.worktrees.map((record) =>
      buildCanonicalWorktreeFact(record, input.goal.goalId, input.taskId)),
    requiredNextStartInstructionIds: [],
    acknowledgedNextStartInstructionIds: [],
  });
}

class DurableCanonicalFactsAuthority implements CanonicalRetryDispatchAuthority {
  constructor(
    private readonly paths: ZigrixPaths,
    private readonly receiptStore: DurableFactsReceiptStore,
  ) {}

  getCompositionIdentity() {
    const storeIdentity = this.receiptStore.getCompositionIdentity();
    return Object.freeze({
      kind: 'canonical-retry-dispatch-authority' as const,
      authorityId: storeIdentity.authorityId,
      baseDir: storeIdentity.baseDir,
      durableStorePath: storeIdentity.durableStorePath,
    });
  }

  certify(facts: CanonicalDispatchFacts): CanonicalDispatchFactsReceipt {
    return this.receiptStore.record(facts);
  }

  derive(input: Parameters<CanonicalRetryDispatchAuthority['derive']>[0]) {
    const membership = input.goal.taskMemberships.find(({ taskId }) =>
      taskId === input.previousContext.taskId);
    if (membership === undefined) {
      throw new Error('retry facts authority requires the exact current Goal membership');
    }
    const repositoryIds = input.previousContext.repositories?.map(({ repositoryId }) => repositoryId);
    const worktreeIds = input.previousContext.worktrees?.map(({ worktreeId }) => worktreeId);
    if (repositoryIds === undefined || worktreeIds === undefined) {
      throw new Error('retry facts authority requires complete physical bindings');
    }
    const repositories = repositoryIds.map((repositoryId) => {
      const record = readRepositoryRecord(this.paths, repositoryId);
      if (record === null) throw new Error(`retry repository ${repositoryId} is missing`);
      return buildCanonicalRepositoryFact(
        record,
        input.previousContext.goalId,
        input.previousContext.taskId,
      );
    });
    const worktrees = worktreeIds.map((worktreeId) => {
      const record = readWorktreeRecord(this.paths, worktreeId);
      if (record === null) throw new Error(`retry worktree ${worktreeId} is missing`);
      return buildCanonicalWorktreeFact(
        record,
        input.previousContext.goalId,
        input.previousContext.taskId,
      );
    });
    const facts = buildCanonicalDispatchFacts({
      schemaVersion: 1,
      sourceRevision: input.goal.revision,
      goal: input.goal,
      taskId: input.previousContext.taskId,
      unitId: input.previousContext.unitId,
      decisionGates: [],
      declaredDecisionGateIds: [],
      adapterCapability: {
        ...input.previousContext.adapterCapability,
        supported: true,
      },
      executionUnits: membership.requiredUnitIds.map((unitId) => ({
        unitId,
        status: unitId === input.previousContext.unitId ? 'ready' as const : 'completed' as const,
        dependsOn: [],
      })),
      repositories,
      worktrees,
      requiredNextStartInstructionIds: input.previousContext.acknowledgedNextStartInstructions,
      acknowledgedNextStartInstructionIds: input.previousContext.acknowledgedNextStartInstructions,
    });
    const receipt = this.receiptStore.record(facts);
    const context = buildCanonicalDispatchContext({
      facts,
      dispatchId: input.dispatchId,
      dispatchGeneration: input.dispatchGeneration,
      worktreeId: input.previousContext.worktreeBinding.worktreeId,
    });
    return Object.freeze({
      context,
      receipt: Object.freeze({
        receiptId: receipt.receiptId,
        authorityId: receipt.authorityId,
        sourceRevision: receipt.sourceRevision,
        completeFactsHash: receipt.completeFactsHash,
      }),
    });
  }
}

class Capabilities implements RuntimeControlPlaneCapabilityProvider {
  readonly issued = new Map<string, ActorContext>();

  constructor(private readonly authority: ActorContextAuthority) {}

  issue(request: RuntimeControlPlaneCapabilityRequest): ActorContext {
    const existing = this.issued.get(request.operationId);
    if (existing) return existing;
    const context = this.authority.issue({
      issuer: 'production-runtime-test',
      actorKind: 'coordinator',
      principalId: 'coordinator-production',
      bindingGeneration: 1,
      goalId: request.goalId,
      allowedOperation: request.allowedOperation,
      operationId: request.operationId,
      ttlMs: 300_000,
    });
    this.issued.set(request.operationId, context);
    return context;
  }
}

function storePaths(): ZigrixPaths {
  const baseDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'zigrix-g003-production-'));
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
  const paths = resolvePaths(config);
  ensureBaseState(paths);
  return paths;
}

function git(cwd: string, argv: readonly string[]) {
  const result = spawnSync('git', argv, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Zigrix Test',
      GIT_AUTHOR_EMAIL: 'zigrix@example.test',
      GIT_COMMITTER_NAME: 'Zigrix Test',
      GIT_COMMITTER_EMAIL: 'zigrix@example.test',
    },
  });
  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function repository(): { path: string; sha: string } {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'zigrix-g003-repository-'));
  roots.push(root);
  expect(git(root, ['init']).exitCode).toBe(0);
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'canonical\n');
  expect(git(root, ['add', 'tracked.txt']).exitCode).toBe(0);
  expect(git(root, ['commit', '-m', 'canonical base']).exitCode).toBe(0);
  return { path: root, sha: git(root, ['rev-parse', 'HEAD']).stdout.trim() };
}

function goal(): GoalRecord {
  const operationId = randomUUID();
  const addedBy = {
    operationId,
    goalId: GOAL_ID,
    allowedOperation: 'create_goal' as const,
    actor: { actorKind: 'service' as const, principalId: 'bootstrap', bindingGeneration: 0 },
    expectedGoalRevision: 0,
    ingressSeq: null,
    submittedAt: NOW,
  };
  return {
    schemaVersion: CONTROL_PLANE_SCHEMA_VERSION,
    kind: 'goal',
    goalId: GOAL_ID,
    revision: 0,
    status: 'open',
    taskMemberships: [],
    dagEdges: [],
    coordinatorBinding: {
      coordinatorAgentId: 'coordinator-production',
      bindingGeneration: 1,
      changedBy: addedBy,
      changedAt: NOW,
    },
    administratorBindingGeneration: 1,
    approvals: [],
    legacyProvenance: [],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function addTaskMembership(
  coordinator: MutationCoordinator,
  capabilityProvider: RuntimeControlPlaneCapabilityProvider,
): void {
  const operationId = randomUUID();
  const actor = capabilityProvider.issue({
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
    payload: { kind: 'production_runtime_task_membership' },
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
          requiredUnitIds: [UNIT_ID],
          addedBy: changedBy,
          executionPlan: {
            executionPlanHash: PLAN_HASH,
            executionPlanVersion: 1,
            changedBy,
          },
          addedAt: NOW,
        }],
        updatedAt: NOW,
      },
      childWrites: [],
      result: { status: 'task_added' },
      event: { type: 'production_runtime_task_membership_added' },
    };
  }, operationId);
  expect(outcomes.find((outcome) => outcome.operationId === operationId)?.status).toBe('committed');
}

beforeEach(async () => {
  await new Promise<void>((resolve) => setImmediate(resolve));
});
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('G003 production canonical runtime composition', () => {
  it('converges Goal, Git worktree, queued/start/running, effects, restart, and supervisor result', async () => {
    const paths = storePaths();
    const repo = repository();
    const clock = new Clock();
    const cleanupAuthorityToken = Object.freeze({});
    // Exercise the real durable sequencer store in the same production paths.
    const sequencer = new EventSequencer(paths, { now: clock.now });
    expect(sequencer.paths).toBe(paths);
    sequencer.state();
    bootstrapGoalRecord(paths, goal());
    const nonceLedgerFile = path.join(paths.ingressDir, 'production-runtime-nonces.json');
    const actorAuthority = new ActorContextAuthority({
      issuers: {
        'production-runtime-test': {
          secret: 'production-runtime-test-secret-at-least-32-bytes',
          allowedActorKinds: ['coordinator'],
        },
      },
      nonceLedgerFile,
      authorityFloorFile: deriveActorAuthorityFloorFile(nonceLedgerFile),
      now: () => new Date(clock.value),
      nonceFactory: () => randomUUID(),
    });
    const capabilityProvider = new Capabilities(actorAuthority);
    const coordinator = new MutationCoordinator({
      paths,
      actorAuthority,
      sequencingMode: 'canonical',
      eventSequencer: sequencer,
      now: () => new Date(clock.value),
      cleanupAuthorityToken,
    });
    const coordinatorIdentity = coordinator.getCompositionIdentity();
    expect(coordinatorIdentity).toMatchObject({
      kind: 'mutation-coordinator',
      baseDir: path.resolve(paths.baseDir),
      authorityId: expect.any(String),
    });
    addTaskMembership(coordinator, capabilityProvider);
    const adapter = new FakeRuntimeAdapter({
      adapterId: 'fake-production',
      capabilityIds: ['fake-production-v1'],
      clock,
    });
    const adapterIdentity = adapter.getCompositionIdentity();
    expect(adapterIdentity).toEqual({
      kind: 'runtime-adapter',
      adapterId: adapter.adapterId,
      adapterAuthorityId: `${adapter.adapterId}:${adapter.store.authorityId}`,
      durableStorePath: adapter.store.durableStorePath,
    });
    const startStatuses: string[] = [];
    const adapterStart = adapter.start.bind(adapter);
    const interceptStart = async (request: RuntimeStartRequest): Promise<RuntimeStartReceipt> => {
      startStatuses.push(
        readDispatchAttemptRecord(
          paths,
          request.context.dispatchId,
          request.context.dispatchGeneration,
        )?.status ?? 'missing',
      );
      return adapterStart(request);
    };
    adapter.start = (value: unknown) => interceptStart(value as RuntimeStartRequest);
    const startAuthority: RuntimeAdapterStartAuthority = adapter;
    const adapters = { get: (adapterId: string) => adapterId === adapter.adapterId ? adapter : undefined };
    expect(() => new MutationCoordinatorWorktreeOperationAuthority({
      paths,
      coordinator,
      capabilityProvider,
      clock,
      cleanupAuthorityToken: Object.freeze({}),
    })).toThrow(/does not match MutationCoordinator composition/);
    const worktreeAuthority = new MutationCoordinatorWorktreeOperationAuthority({
      paths,
      coordinator,
      capabilityProvider,
      clock,
      cleanupAuthorityToken,
    });
    const manager = new DefaultWorktreeManager({
      runner: (invocation: GitInvocation) => {
        invocation.effectAuthority.assertOwned();
        return invocation.execute();
      },
      worktreeRoot: path.join(paths.baseDir, 'runtime-worktrees'),
      authority: worktreeAuthority,
      now: () => new Date(clock.value),
      readRepositoryRecord: (repositoryId) => readRepositoryRecord(paths, repositoryId),
      readWorktreeRecord: (worktreeId) => readWorktreeRecord(paths, worktreeId),
    });
    expect(manager.getCompositionIdentity()).toMatchObject({
      kind: 'worktree-manager',
      authorityId: coordinatorIdentity.authorityId,
      baseDir: path.resolve(paths.baseDir),
      worktreeRoot: path.resolve(paths.baseDir, 'runtime-worktrees'),
      repositoryEffectLockRoot: expect.any(String),
    });
    const factsReceiptStore = new DurableFactsReceiptStore(paths, FACTS_AUTHORITY_ID);
    expect(factsReceiptStore.getCompositionIdentity()).toEqual({
      kind: 'canonical-facts-store',
      authorityId: FACTS_AUTHORITY_ID,
      baseDir: fs.realpathSync.native(paths.baseDir),
      durableStorePath: path.join(paths.baseDir, 'canonical-facts-receipts.json'),
    });
    const factsAuthority = new DurableCanonicalFactsAuthority(paths, factsReceiptStore);
    expect(factsAuthority.getCompositionIdentity()).toEqual({
      kind: 'canonical-retry-dispatch-authority',
      authorityId: FACTS_AUTHORITY_ID,
      baseDir: fs.realpathSync.native(paths.baseDir),
      durableStorePath: path.join(paths.baseDir, 'canonical-facts-receipts.json'),
    });
    const controlPlane = new CanonicalRuntimeSupervisorControlPlane({
      paths,
      mutationCoordinator: coordinator,
      capabilityProvider,
      clock,
      startAuthority,
      recomputeDag: () => null,
      retryDispatchAuthority: factsAuthority,
    });
    expect(controlPlane.getCompositionIdentity()).toEqual({
      kind: 'runtime-control-plane',
      authorityId: coordinatorIdentity.authorityId,
      baseDir: path.resolve(paths.baseDir),
      projectionFile: path.resolve(paths.baseDir, 'runtime-control-plane.json'),
      projectionLockFile: path.resolve(paths.locksDir, 'runtime-control-plane.lock'),
      supervisorStateFile: path.resolve(paths.baseDir, 'runtime-supervisor.json'),
      supervisorLockFile: path.resolve(paths.locksDir, 'runtime-supervisor.lock'),
      supervisorLeaseFile: path.resolve(paths.baseDir, 'runtime-supervisor.lease'),
      factsAuthorityId: FACTS_AUTHORITY_ID,
      factsStorePath: path.resolve(paths.baseDir, 'canonical-facts-receipts.json'),
      startAdapterIdentity: adapterIdentity,
    });
    const supervisor = new RuntimeSupervisor({
      stateFile: path.join(paths.baseDir, 'runtime-supervisor.json'),
      lockFile: path.join(paths.locksDir, 'runtime-supervisor.lock'),
      clock,
      adapters,
      controlPlane,
    });
    expect(supervisor.getCompositionIdentity()).toMatchObject({
      kind: 'runtime-supervisor',
      authorityId: coordinatorIdentity.authorityId,
      stateFile: path.resolve(paths.baseDir, 'runtime-supervisor.json'),
      lockFile: path.resolve(paths.locksDir, 'runtime-supervisor.lock'),
    });
    const factsProvider: CanonicalDispatchFactsProvider = Object.freeze({
      getFacts(input) {
        const facts = buildProductionFacts(input);
        factsAuthority.certify(facts);
        return facts;
      },
    });
    const reconciledStates: Array<ReturnType<RuntimeSupervisor['getState']>> = [];
    let reconciliationFailure: Error | null = null;
    const loopAbort = new AbortController();
    let triggerTick: () => void = () => { throw new Error('tick was not scheduled'); };
    let notifyScheduled: () => void = () => { throw new Error('scheduling observer was not installed'); };
    const tickScheduled = new Promise<void>((resolve) => { notifyScheduled = resolve; });
    const service = new CanonicalRuntimeService({
      paths,
      coordinator,
      controlPlane,
      worktreeManager: manager,
      supervisor,
      adapters,
      capabilityProvider,
      factsProvider,
      factsReceiptStore,
      clock,
      timers: {
        setTimeout(callback) { triggerTick = callback; notifyScheduled(); return callback; },
        clearTimeout() {},
      },
      afterSupervisorTick: async (state) => {
        reconciledStates.push(state);
        if (reconciledStates.length === 3) loopAbort.abort();
        if (reconciliationFailure) throw reconciliationFailure;
      },
    });
    const operationId = randomUUID();
    const request = {
      operationId,
      goalId: GOAL_ID,
      taskId: TASK_ID,
      unitId: UNIT_ID,
      dispatchId: 'dispatch-production-1',
      dispatchGeneration: 1,
      ownerAgentId: 'worker-production',
      adapterId: adapter.adapterId,
      repositories: [{
        goalId: GOAL_ID,
        taskId: TASK_ID,
        path: repo.path,
        baseSha: repo.sha,
        isolationRequired: true,
      }],
      heartbeatIntervalMs: 10_000,
    } as const;

    // Synchronous durable I/O cannot be kept alive by an event-loop timer.
    // Advance the clock at exact coordinator boundaries, not by waiting.
    const commitPhases: string[] = [];
    let runningCommit = false;
    const markRunning = controlPlane.markDispatchRunning.bind(controlPlane);
    controlPlane.markDispatchRunning = (input) => {
      runningCommit = true;
      try { return markRunning(input); } finally { runningCommit = false; }
    };
    for (const method of ['submit', 'drainGoal', 'getCommittedReceipt'] as const) {
      const original = coordinator[method].bind(coordinator);
      Object.defineProperty(coordinator, method, {
        configurable: true,
        value: (...args: Parameters<typeof original>) => {
          const result = Reflect.apply(original, coordinator, args);
          if (runningCommit) {
            commitPhases.push(method);
            clock.value += 12_000;
          }
          return result;
        },
      });
    }
    const first = await service.prepareAndDispatch(request);
    controlPlane.markDispatchRunning = markRunning;
    for (const method of ['submit', 'drainGoal', 'getCommittedReceipt'] as const) {
      Reflect.deleteProperty(coordinator, method);
    }
    expect(commitPhases).toEqual(['submit', 'drainGoal', 'getCommittedReceipt']);
    expect(readDispatchAttemptRecord(paths, request.dispatchId, 1)?.status).toBe('running');
    expect(first.preparation.worktrees[0]?.lifecycle).toBe('ready');
    expect(startStatuses[0]).toBe('queued');
    expect([...adapter.store.startReceipts.values()]).toHaveLength(1);
    expect([...adapter.store.startReceipts.values()][0]?.adapterIdentity).toEqual(adapterIdentity);
    expect(supervisor.getState().units[0]?.attempts[0]?.adapterIdentity).toEqual(adapterIdentity);
    const recoveredFactsStore = new DurableFactsReceiptStore(paths, FACTS_AUTHORITY_ID);
    expect(recoveredFactsStore.readCompleteFactsReceipt(first.context.factsSnapshotHash)).toMatchObject({
      authorityId: FACTS_AUTHORITY_ID,
      sourceRevision: first.context.factsSourceRevision,
      completeFactsHash: first.context.factsSnapshotHash,
    });
    const replay = await service.prepareAndDispatch(request);
    expect(replay.handle).toEqual(first.handle);
    expect(adapter.store.executions.size).toBe(1);
    expect(startStatuses).toEqual(['queued']);
    const currentGoal = readGoalRecord(paths, GOAL_ID)!;
    const canonicalRepository = readRepositoryRecord(paths, first.context.repositoryBinding.repositoryId)!;
    const canonicalWorktree = readWorktreeRecord(paths, first.context.worktreeBinding.worktreeId)!;
    expect(() => buildCanonicalDispatchFacts({
      schemaVersion: 1,
      sourceRevision: currentGoal.revision,
      goal: currentGoal,
      taskId: TASK_ID,
      unitId: UNIT_ID,
      declaredDecisionGateIds: ['omitted-required-gate'],
      decisionGates: [],
      adapterCapability: {
        adapterId: adapter.adapterId,
        capabilityId: 'fake-production-v1',
        supported: true,
      },
      executionUnits: [{ unitId: UNIT_ID, status: 'ready', dependsOn: [] }],
      repositories: [buildCanonicalRepositoryFact(canonicalRepository, GOAL_ID, TASK_ID)],
      worktrees: [buildCanonicalWorktreeFact(canonicalWorktree, GOAL_ID, TASK_ID)],
      requiredNextStartInstructionIds: [],
      acknowledgedNextStartInstructionIds: [],
    })).toThrow(/exactly cover every independently declared DecisionGate/);

    let authorizationCommitted = false;
    const authorizeEffect = controlPlane.authorizeEffect.bind(controlPlane);
    controlPlane.authorizeEffect = (claim) => {
      authorizeEffect(claim);
      authorizationCommitted = true;
    };
    let authorizedBeforeQueue = false;
    const queueEffect = supervisor.queueEffect.bind(supervisor);
    supervisor.queueEffect = (claim: unknown) => {
      authorizedBeforeQueue = authorizationCommitted;
      return queueEffect(claim);
    };

    await service.authorizeAndQueueEffect({
      claimId: 'claim-production-1',
      context: first.context,
      handle: first.handle,
      effect: {
        effectId: 'effect-production-1',
        goalId: GOAL_ID,
        taskId: TASK_ID,
        unitId: UNIT_ID,
        dispatchId: first.context.dispatchId,
        dispatchGeneration: first.context.dispatchGeneration,
        kind: 'instruction',
        delivery: 'live',
        instruction: 'continue canonical execution',
        createdAt: clock.now(),
      },
    });
    expect(supervisor.getState().effects).toHaveLength(1);
    expect(authorizedBeforeQueue).toBe(true);

    writeRuntimeEvidenceFixture(paths, first.handle);
    adapter.injectTerminalResult(first.handle, {
      adapterId: first.handle.adapterId,
      handleId: first.handle.handleId,
      goalId: first.handle.goalId,
      taskId: first.handle.taskId,
      unitId: first.handle.unitId,
      dispatchId: first.handle.dispatchId,
      dispatchGeneration: first.handle.dispatchGeneration,
      resultId: 'result-production-1',
      status: 'succeeded',
      exitCode: 0,
      signal: null,
      stdout: 'done',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      cleanupConfirmed: true,
      leaked: false,
      attemptedSignals: [],
      terminationCause: 'exited',
      processStartedAt: first.handle.startedAt,
      observedSignal: null,
      startedAt: first.handle.startedAt,
      finishedAt: clock.now(),
    });
    const supervisorAbort = new AbortController();
    supervisorAbort.abort();
    await service.runSupervisor(supervisorAbort.signal);
    expect(readDispatchAttemptRecord(paths, request.dispatchId, 1)?.status).toBe('success');
    expect(supervisor.getState().units[0]?.status).toBe('terminal');
    expect(reconciledStates).toHaveLength(1);
    expect(reconciledStates[0]).toEqual(supervisor.getState());
    const loop = service.runSupervisor(loopAbort.signal);
    await tickScheduled;
    expect(reconciledStates).toHaveLength(2);
    triggerTick();
    await loop;
    expect(reconciledStates).toHaveLength(3);
    reconciliationFailure = new Error('observable receipt reconciliation failed');
    await expect(service.tick()).rejects.toThrow(reconciliationFailure);
    expect(reconciledStates).toHaveLength(4);
  }, 480_000);

  it('imports the CLI module without parsing argv', async () => {
    const originalArgv = process.argv;
    process.argv = ['node', '--definitely-not-a-zigrix-command'];
    try {
      const imported = await import('../src/index.js');
      expect(imported.isExecutableEntrypoint(import.meta.url, process.argv[1])).toBe(false);
      expect(typeof imported.CanonicalRuntimeService).toBe('function');
    } finally {
      process.argv = originalArgv;
    }
  });
});
