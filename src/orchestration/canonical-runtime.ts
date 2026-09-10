import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';

import {
  type AdapterDispatchHandle,
  type RuntimeAdapter,
  type RuntimeAdapterCompositionIdentity,
  sameRuntimeAdapterCompositionIdentity,
  validateRuntimeAdapterCompositionIdentity,
} from '../runtime/adapter.js';
import {
  MutationCoordinatorError,
  type MutationCoordinator,
} from '../state/mutation-coordinator.js';
import { type GoalRecord, readGoalRecord } from '../state/goals.js';
import { readDispatchAttemptRecord } from '../state/dispatch-attempts.js';
import type { ZigrixPaths } from '../state/paths.js';
import { readCanonicalTaskIsolationRequired } from './canonical-task-isolation.js';
import {
  type RepositoryRecord,
  type WorktreeRecord,
  readRepositoryRecord,
  readWorktreeRecord,
} from '../state/worktrees.js';
import {
  bootstrapCanonicalDispatch,
  buildCanonicalDispatchContext,
  buildCanonicalRepositoryFact,
  buildCanonicalWorktreeFact,
  canonicalDispatchFactsReceiptContent,
  type CanonicalDispatchFacts,
  type DispatchContext,
} from './dispatch.js';
import {
  type CanonicalDispatchStartSaga,
  type CanonicalRuntimeSupervisorControlPlane,
  type RuntimeControlPlaneCapabilityProvider,
} from './runtime-control-plane.js';
import {
  type RuntimeAdapterRegistry,
  type RuntimeEffectClaim,
  type RuntimeSupervisor,
  type RuntimeSupervisorState,
  RuntimeSupervisorLeaseError,
  runtimeSupervisorCadenceMs,
  runtimeSupervisorDeadline,
} from './supervisor.js';
import type {
  PreparedWorktreeResult,
  RepositoryRequest,
  WorktreeManager,
} from './worktree-manager.js';

export type CanonicalDispatchFactsReceipt = Readonly<{
  receiptId: string;
  authorityId: string;
  sourceRevision: number;
  goalHash: string;
  decisionGatesHash: string;
  executionUnitsHash: string;
  nextStartInstructionsHash: string;
  completeFactsHash: string;
}>;
export type CanonicalDispatchFactsProvider = Readonly<{
  getFacts(input: Readonly<{
    goal: GoalRecord;
    taskId: string;
    unitId: string;
    adapterId: string;
    repositories: readonly RepositoryRecord[];
    worktrees: readonly WorktreeRecord[];
  }>): CanonicalDispatchFacts;
}>;

export type CanonicalDispatchFactsReceiptStore = Readonly<{
  getCompositionIdentity(): Readonly<{
    kind: 'canonical-facts-store';
    authorityId: string;
    baseDir: string;
    durableStorePath: string;
  }>;
  readCompleteFactsReceipt(factsSnapshotHash: string): CanonicalDispatchFactsReceipt | null;
}>;

export type RuntimeServiceTimers = Readonly<{
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}>;

export type CanonicalRuntimeServiceOptions = Readonly<{
  paths: ZigrixPaths;
  coordinator: MutationCoordinator;
  controlPlane: CanonicalRuntimeSupervisorControlPlane;
  worktreeManager: WorktreeManager;
  supervisor: RuntimeSupervisor;
  adapters: RuntimeAdapterRegistry;
  capabilityProvider: RuntimeControlPlaneCapabilityProvider;
  factsProvider: CanonicalDispatchFactsProvider;
  factsReceiptStore: CanonicalDispatchFactsReceiptStore;
  clock: Readonly<{ now(): string }>;
  timers?: RuntimeServiceTimers;
  afterSupervisorTick?: (state: RuntimeSupervisorState) => void | Promise<void>;
}>;

export type CanonicalDispatchRequest = Readonly<{
  operationId: string;
  goalId: string;
  taskId: string;
  unitId: string;
  dispatchId: string;
  dispatchGeneration: number;
  ownerAgentId: string;
  adapterId: string;
  repositories: readonly RepositoryRequest[];
  worktreeId?: string | null;
  repositoryId?: string;
  heartbeatIntervalMs: number;
  timeoutOverrideMs?: number | null;
}>;

export type CanonicalDispatchResult = Readonly<{
  context: DispatchContext;
  handle: AdapterDispatchHandle;
  preparation: PreparedWorktreeResult;
}>;


function canonicalPath(value: string): string {
  const absolute = path.resolve(value);
  let ancestor = absolute;
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const canonicalAncestor = fs.realpathSync.native(ancestor);
  return path.join(canonicalAncestor, path.relative(ancestor, absolute));
}
function canonicalHash(value: unknown): string {
  return createHash('sha256').update(`${JSON.stringify(value, null, 2)}\n`, 'utf8').digest('hex');
}

function isCanonicalContention(error: unknown): error is MutationCoordinatorError | RuntimeSupervisorLeaseError {
  return error instanceof MutationCoordinatorError
    && (error.code === 'goal_lock_busy' || error.code === 'ingress_lock_busy')
    || error instanceof RuntimeSupervisorLeaseError && error.code === 'lease_busy';
}

function requiredString(value: unknown, location: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${location} must be a non-empty string`);
  return value;
}

export class CanonicalRuntimeService {
  readonly paths: Readonly<ZigrixPaths>;
  private readonly coordinator: MutationCoordinator;
  private readonly controlPlane: CanonicalRuntimeSupervisorControlPlane;
  private readonly worktreeManager: WorktreeManager;
  private readonly supervisor: RuntimeSupervisor;
  private readonly adapters: RuntimeAdapterRegistry;
  private readonly capabilityProvider: RuntimeControlPlaneCapabilityProvider;
  private readonly factsProvider: CanonicalDispatchFactsProvider;
  private readonly factsReceiptStore: CanonicalDispatchFactsReceiptStore;
  private readonly clock: Readonly<{ now(): string }>;
  private readonly timers: RuntimeServiceTimers;
  private readonly afterSupervisorTick: CanonicalRuntimeServiceOptions['afterSupervisorTick'];
  private readonly startLeaseOwnerToken = randomUUID();

  constructor(options: CanonicalRuntimeServiceOptions) {
    if (!options.paths || typeof options.paths !== 'object') throw new Error('canonical runtime paths are required');
    if (!options.coordinator || typeof options.coordinator.recoverGoal !== 'function') {
      throw new Error('canonical runtime requires MutationCoordinator');
    }
    if (!options.controlPlane || typeof options.controlPlane.createInitialDispatch !== 'function') {
      throw new Error('canonical runtime requires the canonical control plane');
    }
    if (!options.worktreeManager || typeof options.worktreeManager.prepare !== 'function') {
      throw new Error('canonical runtime requires WorktreeManager');
    }
    if (!options.supervisor || typeof options.supervisor.runStartup !== 'function') {
      throw new Error('canonical runtime requires RuntimeSupervisor');
    }
    if (!options.adapters || typeof options.adapters.get !== 'function') {
      throw new Error('canonical runtime requires an adapter registry');
    }
    if (!options.capabilityProvider || typeof options.capabilityProvider.issue !== 'function') {
      throw new Error('canonical runtime requires a capability provider');
    }
    if (!options.factsProvider || typeof options.factsProvider.getFacts !== 'function') {
      throw new Error('canonical runtime requires canonical fact providers');
    }
    if (
      !options.factsReceiptStore
      || typeof options.factsReceiptStore.getCompositionIdentity !== 'function'
      || typeof options.factsReceiptStore.readCompleteFactsReceipt !== 'function'
      || Object.is(options.factsReceiptStore as unknown, options.factsProvider as unknown)
    ) {
      throw new Error('canonical runtime requires an independent durable complete-facts receipt store');
    }
    if (!options.clock || typeof options.clock.now !== 'function') {
      throw new Error('canonical runtime requires an injected clock');
    }
    const coordinatorIdentity = (options.coordinator as unknown as {
      getCompositionIdentity?: () => Readonly<{
        kind: 'mutation-coordinator';
        authorityId: string;
        baseDir: string;
      }>;
    }).getCompositionIdentity?.();
    const worktreeIdentity = (options.worktreeManager as unknown as {
      getCompositionIdentity?: () => Readonly<{
        kind: 'worktree-manager';
        authorityId: string;
        baseDir: string;
        worktreeRoot: string;
        repositoryEffectLockRoot: string;
      }>;
    }).getCompositionIdentity?.();
    const controlPlaneIdentity = options.controlPlane.getCompositionIdentity();
    const supervisorIdentity = options.supervisor.getCompositionIdentity();
    const factsIdentity = options.factsReceiptStore.getCompositionIdentity();
    const canonicalBaseDir = canonicalPath(options.paths.baseDir);
    if (
      coordinatorIdentity?.kind !== 'mutation-coordinator'
      || worktreeIdentity?.kind !== 'worktree-manager'
      || factsIdentity?.kind !== 'canonical-facts-store'
      || supervisorIdentity?.kind !== 'runtime-supervisor'
      || canonicalPath(coordinatorIdentity.baseDir) !== canonicalBaseDir
      || canonicalPath(worktreeIdentity.baseDir) !== canonicalBaseDir
      || canonicalPath(factsIdentity.baseDir) !== canonicalBaseDir
      || controlPlaneIdentity.baseDir !== canonicalBaseDir
      || controlPlaneIdentity.authorityId !== coordinatorIdentity.authorityId
      || supervisorIdentity.authorityId !== coordinatorIdentity.authorityId
      || supervisorIdentity.stateFile !== controlPlaneIdentity.supervisorStateFile
      || supervisorIdentity.lockFile !== controlPlaneIdentity.supervisorLockFile
      || supervisorIdentity.leaseFile !== controlPlaneIdentity.supervisorLeaseFile
      || supervisorIdentity.controlPlaneProjectionFile !== controlPlaneIdentity.projectionFile
      || supervisorIdentity.controlPlaneProjectionLockFile !== controlPlaneIdentity.projectionLockFile
      || controlPlaneIdentity.factsAuthorityId !== factsIdentity.authorityId
      || canonicalPath(controlPlaneIdentity.factsStorePath) !== canonicalPath(factsIdentity.durableStorePath)
      || !canonicalPath(factsIdentity.durableStorePath).startsWith(`${canonicalBaseDir}${path.sep}`)
      || !canonicalPath(worktreeIdentity.worktreeRoot).startsWith(`${canonicalBaseDir}${path.sep}`)
      || !canonicalPath(worktreeIdentity.repositoryEffectLockRoot).startsWith(`${canonicalBaseDir}${path.sep}`)
    ) {
      throw new Error('canonical runtime dependencies do not share one durable immutable composition identity');
    }
    const timers = options.timers ?? {
      setTimeout: (callback: () => void, delayMs: number) => setTimeout(callback, delayMs),
      clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    if (typeof timers.setTimeout !== 'function' || typeof timers.clearTimeout !== 'function') {
      throw new Error('canonical runtime timers are invalid');
    }
    this.paths = Object.freeze({ ...options.paths });
    this.coordinator = options.coordinator;
    this.controlPlane = options.controlPlane;
    this.worktreeManager = options.worktreeManager;
    this.supervisor = options.supervisor;
    this.adapters = options.adapters;
    this.capabilityProvider = options.capabilityProvider;
    this.factsProvider = options.factsProvider;
    this.factsReceiptStore = options.factsReceiptStore;
    this.clock = options.clock;
    this.timers = timers;
    this.afterSupervisorTick = options.afterSupervisorTick;
    this.now();
  }

  async prepareAndDispatch(request: CanonicalDispatchRequest): Promise<CanonicalDispatchResult> {
    const operationId = requiredString(request.operationId, 'request.operationId');
    const goalId = requiredString(request.goalId, 'request.goalId');
    const taskId = requiredString(request.taskId, 'request.taskId');
    const unitId = requiredString(request.unitId, 'request.unitId');
    const adapterId = requiredString(request.adapterId, 'request.adapterId');
    requiredString(request.dispatchId, 'request.dispatchId');
    const ownerAgentId = requiredString(request.ownerAgentId, 'request.ownerAgentId');
    if (!Array.isArray(request.repositories) || request.repositories.length === 0) {
      throw new Error('request.repositories must contain at least one canonical repository request');
    }
    if (request.repositories.some((item) => item.goalId !== goalId || item.taskId !== taskId)) {
      throw new Error('repository requests must belong to the exact Goal and task');
    }
    const adapter = this.adapters.get(adapterId);
    if (!adapter || adapter.adapterId !== adapterId) {
      throw new Error(`canonical adapter ${adapterId} is unavailable`);
    }
    const adapterIdentity = this.assertAdapterComposition(adapter);
    const timeoutOverrideMs = request.timeoutOverrideMs ?? null;
    runtimeSupervisorDeadline(this.now(), request.heartbeatIntervalMs, timeoutOverrideMs);
    this.coordinator.recoverGoal(goalId);
    this.goal(goalId);
    const isolationRequired = readCanonicalTaskIsolationRequired(this.paths as ZigrixPaths, goalId, taskId);
    if (request.repositories.some(repository => repository.isolationRequired !== isolationRequired)) {
      throw new Error('execution_policy_mismatch: repository admission must match canonical task risk');
    }

    const preflight = this.worktreeManager.preflight(request.repositories);
    const expectedCanonicalHashes = Object.fromEntries(preflight.repositories.map((repository) => {
      const current = repository.checkout === undefined ? repository.currentWorktreeRecord : repository.currentRepositoryRecord;
      return [repository.worktreeId ?? repository.identity.repositoryId, current === null ? null : canonicalHash(current)];
    }));
    const preparation = this.worktreeManager.prepare(preflight, {
      operationId: `${operationId}:prepare`,
      expectedCanonicalHashes,
    });
    if (preparation.status !== 'ready') {
      throw new Error(`canonical worktree preparation failed: ${preparation.error ?? preparation.status}`);
    }

    this.coordinator.recoverGoal(goalId);
    const goal = this.goal(goalId);
    const repositories = preflight.repositories.map((prepared) => {
      const record = readRepositoryRecord(this.paths as ZigrixPaths, prepared.identity.repositoryId);
      if (record === null) throw new Error(`canonical repository ${prepared.identity.repositoryId} is missing`);
      return record;
    });
    const worktrees = preparation.worktrees.map((prepared) => {
      const record = readWorktreeRecord(this.paths as ZigrixPaths, prepared.worktreeId);
      if (record === null) throw new Error(`canonical worktree ${prepared.worktreeId} is missing`);
      return record;
    });
    const expectedRepositories = repositories
      .map((record) => buildCanonicalRepositoryFact(record, goalId, taskId))
      .sort((left, right) => left.repositoryId.localeCompare(right.repositoryId));
    const expectedWorktrees = worktrees
      .map((record) => buildCanonicalWorktreeFact(record, goalId, taskId))
      .sort((left, right) => left.worktreeId.localeCompare(right.worktreeId));
    for (let rebase = 0; rebase < 8; rebase += 1) {
      this.coordinator.recoverGoal(goalId);
      const liveGoal = this.goal(goalId);
      const existingSaga = this.controlPlane.getDispatchStart(
        request.dispatchId,
        request.dispatchGeneration,
      );
      let saga: CanonicalDispatchStartSaga;
      if (
        existingSaga !== null
        && (existingSaga.phase !== 'planned' || existingSaga.context.goalRevision === liveGoal.revision)
      ) {
        if (
          existingSaga.logicalOperationId !== operationId
          || existingSaga.ownerAgentId !== ownerAgentId
          || existingSaga.context.goalId !== goalId
          || existingSaga.context.taskId !== taskId
          || existingSaga.context.unitId !== unitId
          || existingSaga.context.adapterCapability.adapterId !== adapterId
          || !sameRuntimeAdapterCompositionIdentity(existingSaga.adapterIdentity, adapterIdentity)
          || (request.worktreeId !== undefined
            && existingSaga.context.worktreeBinding.worktreeId !== request.worktreeId)
          || existingSaga.heartbeatIntervalMs !== request.heartbeatIntervalMs
          || existingSaga.timeoutOverrideMs !== timeoutOverrideMs
          || JSON.stringify(existingSaga.context.repositories) !== JSON.stringify(expectedRepositories)
          || JSON.stringify(existingSaga.context.worktrees) !== JSON.stringify(expectedWorktrees)
        ) {
          throw new Error('dispatch replay does not exactly match its durable canonical start saga');
        }
        saga = existingSaga;
      } else {
        const facts = this.factsProvider.getFacts({
          goal: liveGoal,
          taskId,
          unitId,
          adapterId,
          repositories,
          worktrees,
        });
        this.verifyFactsReceipt(facts);
        if (
          facts.goal.goalId !== goalId
          || facts.sourceRevision !== liveGoal.revision
          || canonicalHash(facts.goal) !== canonicalHash(liveGoal)
          || JSON.stringify(facts.repositories) !== JSON.stringify(expectedRepositories)
          || JSON.stringify(facts.worktrees) !== JSON.stringify(expectedWorktrees)
        ) {
          throw new Error('canonical fact provider returned a stale, partial, or foreign snapshot');
        }
        if (facts.adapterCapability.adapterId !== adapterId) {
          throw new Error('canonical adapter capability does not match the requested adapter');
        }
        const selectedWorktreeId = request.worktreeId
          ?? (facts.worktrees.length === 1 ? facts.worktrees[0]!.worktreeId : null);
        if (selectedWorktreeId === null && isolationRequired) {
          throw new Error('request.worktreeId is required when dispatch has multiple canonical worktrees');
        }
        const context = buildCanonicalDispatchContext({
          facts,
          dispatchId: request.dispatchId,
          dispatchGeneration: request.dispatchGeneration,
          worktreeId: selectedWorktreeId,
          repositoryId: request.repositoryId,
        });
        bootstrapCanonicalDispatch({ facts, dispatchContext: context });
        saga = this.controlPlane.planDispatchStart({
          logicalOperationId: operationId,
          adapterIdentity,
          context,
          ownerAgentId,
          heartbeatIntervalMs: request.heartbeatIntervalMs,
          timeoutOverrideMs,
          rootDispatchId: context.dispatchId,
          retryOrdinal: 0,
        });
      }
      try {
        const handle = await this.resumeInitialStartSaga(saga, adapter);
        const registeredSaga = this.controlPlane.getDispatchStart(
          request.dispatchId,
          request.dispatchGeneration,
        );
        if (
          registeredSaga === null
          || registeredSaga.phase !== 'registered'
          || registeredSaga.handle === null
          || canonicalHash(registeredSaga.handle) !== canonicalHash(handle)
        ) {
          throw new Error('adapter start completed without its exact durable registered saga');
        }
        return Object.freeze({ context: registeredSaga.context, handle, preparation });
      } catch (error) {
        if (
          !(error instanceof MutationCoordinatorError)
          || error.code !== 'planned_goal_invalid'
          || saga.phase !== 'planned'
        ) {
          throw error;
        }
      }
    }
    throw new Error('initial dispatch did not converge after bounded Goal/fact-source rebases');
  }

  private async resumeInitialStartSaga(
    sagaValue: CanonicalDispatchStartSaga,
    adapter: RuntimeAdapter,
  ): Promise<AdapterDispatchHandle> {
    let saga = sagaValue;
    if (saga.retryOrdinal !== 0 && saga.rootDispatchId === saga.context.dispatchId) {
      throw new Error('retry start saga has invalid canonical lineage');
    }
    const adapterIdentity = this.assertAdapterComposition(adapter);
    if (!sameRuntimeAdapterCompositionIdentity(saga.adapterIdentity, adapterIdentity)) {
      throw new Error('selected adapter changed the immutable durable start identity');
    }
    let attempt = readDispatchAttemptRecord(
      this.paths as ZigrixPaths,
      saga.context.dispatchId,
      saga.context.dispatchGeneration,
    );
    if (attempt === null) {
      if (saga.retryOrdinal !== 0 || saga.phase !== 'planned') {
        throw new Error('durable retry or claimed start exists without its canonical queued attempt');
      }
      this.controlPlane.createInitialDispatch({
        operationId: saga.logicalOperationId,
        context: saga.context,
        ownerAgentId: saga.ownerAgentId,
      });
      attempt = readDispatchAttemptRecord(
        this.paths as ZigrixPaths,
        saga.context.dispatchId,
        saga.context.dispatchGeneration,
      );
    }
    if (attempt === null || (attempt.status !== 'queued' && attempt.status !== 'running')) {
      throw new Error('terminal, invalidated, or unavailable dispatch generation cannot be started');
    }
    if (attempt.status === 'running' && saga.phase !== 'started' && saga.phase !== 'registered') {
      throw new Error('running attempt is missing its durable start result and cannot be replay-started');
    }
    if (attempt.status === 'queued' && saga.phase === 'planned') {
      saga = this.refreshPlannedStartSaga(saga);
      attempt = readDispatchAttemptRecord(
        this.paths as ZigrixPaths,
        saga.context.dispatchId,
        saga.context.dispatchGeneration,
      );
      if (attempt?.status !== 'queued') {
        throw new Error('dispatch generation changed while refreshing complete canonical facts');
      }
    }
    let startLease = this.controlPlane.acquireSupervisorLease({
      ownerToken: this.startLeaseOwnerToken,
      leaseDurationMs: 30_000,
    });
    try {
      saga = await this.controlPlane.executeAdapterStart(saga.context, startLease.fence);
      startLease = this.controlPlane.renewSupervisorLease(startLease, 30_000);
      if (
        saga.startReceipt === null
        || !sameRuntimeAdapterCompositionIdentity(saga.startReceipt.adapterIdentity, adapterIdentity)
      ) {
        throw new Error('adapter start receipt changed the immutable adapter composition identity');
      }
      if (saga.handle === null) {
        throw new Error('durable start saga did not produce an exact adapter handle');
      }
      if (attempt.status === 'queued') {
        this.controlPlane.markDispatchRunning({
          operationId: saga.logicalOperationId,
          context: saga.context,
          handle: saga.handle,
          supervisorFence: startLease.fence,
        });
      } else if (attempt.startedAt !== saga.handle.startedAt) {
        throw new Error('running attempt does not match the durable adapter start receipt');
      }
      startLease = this.controlPlane.renewSupervisorLease(startLease, 30_000);
      this.controlPlane.projectDispatchRegistration({
        context: saga.context,
        handle: saga.handle,
        adapterIdentity,
        heartbeatIntervalMs: saga.heartbeatIntervalMs,
        timeoutOverrideMs: saga.timeoutOverrideMs,
        rootDispatchId: saga.rootDispatchId,
        retryOrdinal: saga.retryOrdinal,
        ...(saga.manualGeneration === undefined ? {} : { manualGeneration: saga.manualGeneration }),
      }, startLease.fence);
      startLease = this.controlPlane.renewSupervisorLease(startLease, 30_000);
      this.controlPlane.markDispatchStartRegistered(saga.context, startLease.fence);
    } finally {
      this.controlPlane.releaseSupervisorLease(startLease);
    }
    if (saga.retryOrdinal === 0 && (saga.manualGeneration ?? 0) === 0) {
      this.supervisor.registerDispatch({
        context: saga.context,
        handle: saga.handle,
        adapterIdentity,
        heartbeatIntervalMs: saga.heartbeatIntervalMs,
        timeoutOverrideMs: saga.timeoutOverrideMs,
      });
    }
    return saga.handle;
  }
  async authorizeAndQueueEffect(claim: RuntimeEffectClaim): Promise<void> {
    this.controlPlane.authorizeEffect(claim);
    this.supervisor.queueEffect(claim);
  }

  async tick(): Promise<RuntimeSupervisorState> {
    const state = await this.supervisor.tick();
    await this.afterSupervisorTick?.(state);
    return this.supervisor.reconcileDispatches();
  }

  async runSupervisor(signal: AbortSignal, executeCycle: (cycle: () => Promise<void>) => Promise<void> = cycle => cycle()): Promise<void> {
    if (!signal || typeof signal.aborted !== 'boolean') throw new Error('runSupervisor requires an AbortSignal');
    let startupComplete = false;
    for (;;) {
      try {
        await executeCycle(async () => {
          if (!startupComplete) {
            await this.recoverSupervisorStartup();
            startupComplete = true;
          } else await this.tick();
        });
      } catch (error) {
        if (!isCanonicalContention(error)) throw error;
        // A contended cycle is not a successful tick and produces no synthetic
        // state/acknowledgement. The existing cadence owns its next attempt.
        console.warn('Canonical runtime cycle deferred for lock contention', { code: error.code, message: error.message });
      }
      if (signal.aborted) return;
      const heartbeatIntervals = this.supervisor.getState().units.map((unit) => unit.heartbeatIntervalMs);
      const heartbeatIntervalMs = heartbeatIntervals.length === 0 ? 100_000 : Math.min(...heartbeatIntervals);
      const elapsed = await this.delay(runtimeSupervisorCadenceMs(heartbeatIntervalMs), signal);
      if (!elapsed || signal.aborted) return;
    }
  }

  private async recoverSupervisorStartup(): Promise<void> {
    let recoveryError: unknown = null;
    for (const saga of this.controlPlane.listRecoverableDispatchStarts()) {
      // Manual commands own cancellation, owner mutation, and their start saga.
      // Their durable consumer runs through afterSupervisorTick below.
      if (this.controlPlane.getManualControl(saga.logicalOperationId) !== null) continue;
      // A planned automatic retry without a queued child is recovered by the
      // timeout outbox during the startup cycle, not as an initial dispatch.
      if (saga.retryOrdinal === 1 && saga.phase === 'planned'
        && readDispatchAttemptRecord(this.paths as ZigrixPaths, saga.context.dispatchId, saga.context.dispatchGeneration) === null) continue;
      const adapter = this.adapters.get(saga.context.adapterCapability.adapterId);
      if (!adapter || adapter.adapterId !== saga.context.adapterCapability.adapterId) {
        if (recoveryError === null || isCanonicalContention(recoveryError)) {
          recoveryError = new Error(`canonical adapter ${saga.context.adapterCapability.adapterId} is unavailable during recovery`);
        }
        continue;
      }
      this.assertAdapterComposition(adapter);
      try {
        await this.resumeInitialStartSaga(saga, adapter);
      } catch (error) {
        if (recoveryError === null || isCanonicalContention(recoveryError) && !isCanonicalContention(error)) recoveryError = error;
      }
    }
    let startupState: RuntimeSupervisorState;
    try { startupState = await this.supervisor.runStartup(); }
    catch (error) {
      if (recoveryError !== null && (!isCanonicalContention(recoveryError) || !isCanonicalContention(error))) {
        throw new AggregateError([recoveryError, error], 'Canonical startup recovery and supervisor reconciliation failed');
      }
      throw error;
    }
    if (recoveryError !== null) throw recoveryError;
    await this.afterSupervisorTick?.(startupState);
    await this.supervisor.reconcileDispatches();
  }

  private delay(delayMs: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      let handle: unknown;
      const aborted = () => {
        this.timers.clearTimeout(handle);
        signal.removeEventListener('abort', aborted);
        resolve(false);
      };
      handle = this.timers.setTimeout(() => {
        signal.removeEventListener('abort', aborted);
        resolve(true);
      }, delayMs);
      signal.addEventListener('abort', aborted, { once: true });
    });
  }

  private refreshPlannedStartSaga(saga: CanonicalDispatchStartSaga): CanonicalDispatchStartSaga {
    this.coordinator.recoverGoal(saga.context.goalId);
    const goal = this.goal(saga.context.goalId);
    const repositoryIds = saga.context.repositories?.map((fact) => fact.repositoryId) ?? [];
    const worktreeIds = saga.context.worktrees?.map((fact) => fact.worktreeId) ?? [];
    if (repositoryIds.length === 0 || worktreeIds.length === 0 && saga.context.worktreeBinding.worktreeId !== null) {
      throw new Error('planned start lacks complete canonical repository and worktree identities');
    }
    const repositories = repositoryIds.map((repositoryId) => {
      const record = readRepositoryRecord(this.paths as ZigrixPaths, repositoryId);
      if (record === null) throw new Error(`canonical repository ${repositoryId} is missing before adapter start`);
      return record;
    });
    const worktrees = worktreeIds.map((worktreeId) => {
      const record = readWorktreeRecord(this.paths as ZigrixPaths, worktreeId);
      if (record === null) throw new Error(`canonical worktree ${worktreeId} is missing before adapter start`);
      return record;
    });
    const expectedRepositories = repositories
      .map((record) => buildCanonicalRepositoryFact(
        record,
        saga.context.goalId,
        saga.context.taskId,
      ))
      .sort((left, right) => left.repositoryId.localeCompare(right.repositoryId));
    const expectedWorktrees = worktrees
      .map((record) => buildCanonicalWorktreeFact(
        record,
        saga.context.goalId,
        saga.context.taskId,
      ))
      .sort((left, right) => left.worktreeId.localeCompare(right.worktreeId));
    const facts = this.factsProvider.getFacts({
      goal,
      taskId: saga.context.taskId,
      unitId: saga.context.unitId,
      adapterId: saga.context.adapterCapability.adapterId,
      repositories,
      worktrees,
    });
    this.verifyFactsReceipt(facts);
    if (
      facts.goal.goalId !== goal.goalId
      || facts.sourceRevision !== goal.revision
      || canonicalHash(facts.goal) !== canonicalHash(goal)
      || facts.adapterCapability.adapterId !== saga.context.adapterCapability.adapterId
      || facts.adapterCapability.capabilityId !== saga.context.adapterCapability.capabilityId
      || JSON.stringify(facts.repositories) !== JSON.stringify(expectedRepositories)
      || JSON.stringify(facts.worktrees) !== JSON.stringify(expectedWorktrees)
    ) {
      throw new Error(
        'adapter start facts are stale relative to the durable adapter capability or current canonical Goal, repositories, or worktrees',
      );
    }
    const context = buildCanonicalDispatchContext({
      facts,
      dispatchId: saga.context.dispatchId,
      dispatchGeneration: saga.context.dispatchGeneration,
      worktreeId: saga.context.worktreeBinding.worktreeId,
      repositoryId: saga.context.repositoryBinding.repositoryId,
    });
    bootstrapCanonicalDispatch({ facts, dispatchContext: context });
    return this.controlPlane.planDispatchStart({
      logicalOperationId: saga.logicalOperationId,
      adapterIdentity: saga.adapterIdentity,
      context,
      ownerAgentId: saga.ownerAgentId,
      heartbeatIntervalMs: saga.heartbeatIntervalMs,
      timeoutOverrideMs: saga.timeoutOverrideMs,
      rootDispatchId: saga.rootDispatchId,
      retryOrdinal: saga.retryOrdinal,
      ...(saga.manualGeneration === undefined ? {} : { manualGeneration: saga.manualGeneration }),
    });
  }
  private verifyFactsReceipt(facts: CanonicalDispatchFacts): void {
    const identity = this.factsReceiptStore.getCompositionIdentity();
    const receipt = this.factsReceiptStore.readCompleteFactsReceipt(facts.snapshotHash);
    if (receipt === null) {
      throw new Error('canonical fact snapshot has no durable complete-facts receipt');
    }
    const expected = canonicalDispatchFactsReceiptContent(facts);
    if (
      requiredString(receipt.receiptId, 'factsReceipt.receiptId').length === 0
      || receipt.authorityId !== identity.authorityId
      || receipt.sourceRevision !== expected.sourceRevision
      || receipt.goalHash !== expected.goalHash
      || receipt.decisionGatesHash !== expected.decisionGatesHash
      || receipt.executionUnitsHash !== expected.executionUnitsHash
      || receipt.nextStartInstructionsHash !== expected.nextStartInstructionsHash
      || receipt.completeFactsHash !== expected.completeFactsHash
    ) {
      throw new Error('canonical fact snapshot is not covered by its independent durable complete-facts receipt');
    }
  }

  private assertAdapterComposition(adapter: RuntimeAdapter): RuntimeAdapterCompositionIdentity {
    const identity = validateRuntimeAdapterCompositionIdentity(
      adapter.getCompositionIdentity(),
      `canonicalAdapter.${adapter.adapterId}.identity`,
    );
    const controlPlaneIdentity = this.controlPlane.getCompositionIdentity().startAdapterIdentity;
    if (
      identity.adapterId !== adapter.adapterId
      || !sameRuntimeAdapterCompositionIdentity(identity, controlPlaneIdentity)
    ) {
      throw new Error(
        `canonical adapter ${adapter.adapterId} does not match the immutable control-plane start authority`,
      );
    }
    return identity;
  }
  private goal(goalId: string): GoalRecord {
    const goal = readGoalRecord(this.paths as ZigrixPaths, goalId);
    if (goal === null) throw new Error(`canonical Goal ${goalId} does not exist`);
    return goal;
  }

  private now(): string {
    const now = this.clock.now();
    if (typeof now !== 'string' || !Number.isFinite(Date.parse(now))) {
      throw new Error('canonical runtime clock returned an invalid timestamp');
    }
    return new Date(Date.parse(now)).toISOString();
  }
}
