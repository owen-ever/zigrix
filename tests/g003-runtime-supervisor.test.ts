import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DispatchContext } from '../src/orchestration/dispatch.js';
import type {
  AdapterDispatchHandle,
  RuntimeCancellationResult,
  RuntimeEffect,
  RuntimeEffectAcknowledgement,
  RuntimeAdapterCompositionIdentity,
  RuntimeObservation,
  RuntimeStartRequest,
  RuntimeTerminalResult,
  SupervisorFence,
} from '../src/runtime/adapter.js';
import { FakeRuntimeAdapter, createFakeRuntimeStore } from '../src/runtime/fake-adapter.js';
import {
  RuntimeSupervisor,
  RuntimeSupervisorLeaseError,
  runtimeSupervisorCadenceMs,
  runtimeSupervisorDeadline,
  runtimeTimeoutOperationId,
  validateRuntimeSupervisorState,
  type RuntimeAdapterRegistry,
  type RuntimeCanonicalDispatch,
  type RuntimeEffectClaimReceipt,
  type RuntimeEffectClaim,
  type RuntimeRetryDispatch,
  type RuntimeSupervisorControlPlane,
  type RuntimeSupervisorLeaseReceipt,
} from '../src/orchestration/supervisor.js';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const FIXTURE_GOAL_REVISION = 1;
const FIXTURE_FACTS_SNAPSHOT_HASH = createHash('sha256')
  .update('goal-1\u0000revision-1\u0000task-1\u0000unit-1', 'utf8')
  .digest('hex');
const RUNTIME_CAPABILITY_ID = 'argv-one-shot';
const START = '2026-07-14T12:00:00.000Z';
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

class FakeClock {
  private time = Date.parse(START);

  now(): string {
    return new Date(this.time).toISOString();
  }

  advance(milliseconds: number): void {
    this.time += milliseconds;
  }
}

function context(
  adapterId = 'fake-runtime',
  patch: Partial<DispatchContext> = {},
): DispatchContext {
  return {
    goalId: 'goal-1',
    goalRevision: FIXTURE_GOAL_REVISION,
    factsSchemaVersion: 1,
    factsSourceRevision: FIXTURE_GOAL_REVISION,
    factsSnapshotHash: FIXTURE_FACTS_SNAPSHOT_HASH,
    taskId: 'task-1',
    unitId: 'unit-1',
    dispatchId: 'dispatch-1',
    dispatchGeneration: 1,
    executionPlanHash: SHA_A,
    executionPlanVersion: 1,
    dependencySnapshot: [],
    gateSnapshot: [],
    adapterCapability: { adapterId, capabilityId: RUNTIME_CAPABILITY_ID },
    repositoryBinding: { repositoryId: 'repo-1', headSha: SHA_B },
    worktreeBinding: {
      worktreeId: 'worktree-1',
      repositoryId: 'repo-1',
      baseSha: SHA_A,
      headSha: SHA_B,
    },
    acknowledgedNextStartInstructions: ['start deterministically'],
    ...patch,
  };
}

function runtimeStartRequest(
  dispatchContext: DispatchContext,
  supervisorFence: SupervisorFence | null = null,
): RuntimeStartRequest {
  return {
    operationKey: [
      'supervisor-fixture-start',
      dispatchContext.goalId,
      dispatchContext.taskId,
      dispatchContext.unitId,
      dispatchContext.dispatchId,
      dispatchContext.dispatchGeneration,
    ].join(':'),
    context: dispatchContext,
    fence: {
      goalRevision: dispatchContext.goalRevision,
      factsSchemaVersion: dispatchContext.factsSchemaVersion,
      factsSourceRevision: dispatchContext.factsSourceRevision,
      factsSnapshotHash: dispatchContext.factsSnapshotHash,
      supervisorFence,
    },
  };
}

async function startAdapter(
  adapter: FakeRuntimeAdapter,
  dispatchContext: DispatchContext,
  supervisorFence: SupervisorFence | null = null,
): Promise<AdapterDispatchHandle> {
  return (await adapter.start(runtimeStartRequest(dispatchContext, supervisorFence))).handle;
}

function effect(handle: AdapterDispatchHandle, effectId = 'effect-1'): RuntimeEffect {
  return {
    effectId,
    goalId: handle.goalId,
    taskId: handle.taskId,
    unitId: handle.unitId,
    dispatchId: handle.dispatchId,
    dispatchGeneration: handle.dispatchGeneration,
    kind: 'instruction',
    delivery: 'live',
    instruction: 'continue from durable state',
    createdAt: START,
  };
}

function terminal(
  handle: AdapterDispatchHandle,
  status: RuntimeTerminalResult['status'] = 'succeeded',
): RuntimeTerminalResult {
  return {
    adapterId: handle.adapterId,
    handleId: handle.handleId,
    goalId: handle.goalId,
    taskId: handle.taskId,
    unitId: handle.unitId,
    dispatchId: handle.dispatchId,
    dispatchGeneration: handle.dispatchGeneration,
    resultId: `result-${handle.dispatchId}`,
    status,
    exitCode: status === 'succeeded' ? 0 : status === 'failed' ? 1 : null,
    signal: null,
    stdout: '',
    stderr: status === 'failed' ? 'failed' : '',
    stdoutTruncated: false,
    stderrTruncated: false,
    cleanupConfirmed: status !== 'cleanup_failed',
    leaked: status === 'cleanup_failed',
    attemptedSignals: status === 'cancelled' || status === 'timed_out' ? ['SIGTERM'] : [],
    observedSignal: null,
    terminationCause: status === 'cancelled'
      ? 'cancellation'
      : status === 'timed_out'
        ? 'timeout'
        : status === 'cleanup_failed'
          ? 'cleanup_failure'
          : 'exited',
    processStartedAt: handle.startedAt,
    startedAt: handle.startedAt,
    finishedAt: handle.startedAt,
  };
}

function observation(handle: AdapterDispatchHandle, observedAt = START): RuntimeObservation {
  return {
    adapterId: handle.adapterId,
    handleId: handle.handleId,
    goalId: handle.goalId,
    taskId: handle.taskId,
    unitId: handle.unitId,
    dispatchId: handle.dispatchId,
    dispatchGeneration: handle.dispatchGeneration,
    sequence: 1,
    observedAt,
    state: 'running',
    heartbeatAt: handle.startedAt,
    terminalResult: null,
  };
}

function claim(
  dispatchContext: DispatchContext,
  handle: AdapterDispatchHandle,
  runtimeEffect: RuntimeEffect,
): RuntimeEffectClaim {
  return {
    claimId: `claim-${runtimeEffect.effectId}`,
    effect: runtimeEffect,
    context: dispatchContext,
    handle,
  };
}
type Call = { name: string; operationId: string; identity: string };

class FakeControlPlane implements RuntimeSupervisorControlPlane {
  readonly calls: Call[] = [];
  readonly active = new Set<string>();
  readonly invalidated = new Set<string>();
  readonly terminal = new Set<string>();
  readonly registrations: RuntimeCanonicalDispatch[] = [];
  readonly operationPayloads = new Map<string, string>();
  readonly cancellationReceipts = new Map<string, RuntimeCancellationResult>();
  readonly effectReceipts = new Map<string, RuntimeEffectAcknowledgement>();
  readonly claimReceipts = new Map<string, RuntimeEffectClaimReceipt>();
  readonly retryReceipts = new Map<string, RuntimeRetryDispatch>();
  readonly authorityId = 'fake-runtime-control-plane';
  private supervisorLease: RuntimeSupervisorLeaseReceipt | null = null;
  private supervisorLeaseGeneration = 0;
  private projectionRevision = 0;
  failNextAcknowledgement = false;
  failNextTerminal = false;
  failNextRetry = false;
  rootLineageAvailable = true;
  startAdapterIdentityOverride: RuntimeAdapterCompositionIdentity | null = null;

  constructor(
    private readonly adapter: FakeRuntimeAdapter,
    private readonly clock: FakeClock,
    private readonly root: string,
  ) {}

  getCompositionIdentity() {
    return Object.freeze({
      kind: 'runtime-control-plane' as const,
      authorityId: this.authorityId,
      projectionFile: path.join(this.root, 'runtime-control-plane.json'),
      projectionLockFile: path.join(this.root, 'runtime-control-plane.lock'),
      supervisorStateFile: path.join(this.root, 'supervisor.json'),
      supervisorLockFile: path.join(this.root, 'supervisor.lock'),
      supervisorLeaseFile: path.join(this.root, 'supervisor.lease'),
      startAdapterIdentity: this.startAdapterIdentityOverride ?? this.adapter.getCompositionIdentity(),
    });
  }

  acquireSupervisorLease(request: Readonly<{
    ownerToken: string;
    leaseDurationMs: number;
  }>): RuntimeSupervisorLeaseReceipt {
    const now = this.clock.now();
    if (
      this.supervisorLease !== null
      && Date.parse(this.supervisorLease.expiresAt) > Date.parse(now)
    ) {
      throw new RuntimeSupervisorLeaseError('lease_busy', `canonical supervisor lease is held by generation ${this.supervisorLease.fence.generation}`);
    }
    const fence = Object.freeze({
      ownerToken: request.ownerToken,
      generation: this.supervisorLeaseGeneration + 1,
    });
    this.supervisorLeaseGeneration = fence.generation;
    this.projectionRevision += 1;
    const projectionHash = createHash('sha256')
      .update(JSON.stringify({ revision: this.projectionRevision, fence }))
      .digest('hex');
    const receipt = Object.freeze({
      schemaVersion: 1 as const,
      kind: 'runtime_supervisor_lease_receipt' as const,
      authorityId: this.authorityId,
      receiptId: createHash('sha256')
        .update(JSON.stringify({ authorityId: this.authorityId, fence, acquiredAt: now }))
        .digest('hex'),
      fence,
      acquiredAt: now,
      renewedAt: now,
      expiresAt: new Date(Date.parse(now) + request.leaseDurationMs).toISOString(),
      projectionRevision: this.projectionRevision,
      projectionHash,
    });
    this.supervisorLease = receipt;
    return receipt;
  }

  renewSupervisorLease(
    receipt: RuntimeSupervisorLeaseReceipt,
    leaseDurationMs: number,
  ): RuntimeSupervisorLeaseReceipt {
    const durable = this.assertSupervisorLease(receipt);
    const now = this.clock.now();
    const renewed = Object.freeze({
      ...durable,
      renewedAt: now,
      expiresAt: new Date(Date.parse(now) + leaseDurationMs).toISOString(),
    });
    this.supervisorLease = renewed;
    return renewed;
  }

  verifySupervisorLease(receipt: RuntimeSupervisorLeaseReceipt): SupervisorFence {
    return this.assertSupervisorLease(receipt).fence;
  }

  releaseSupervisorLease(receipt: RuntimeSupervisorLeaseReceipt): void {
    this.assertSupervisorLease(receipt);
    this.supervisorLease = null;
  }

  private assertSupervisorLease(receipt: RuntimeSupervisorLeaseReceipt): RuntimeSupervisorLeaseReceipt {
    const durable = this.supervisorLease;
    if (
      durable === null
      || durable.authorityId !== receipt.authorityId
      || durable.receiptId !== receipt.receiptId
      || durable.acquiredAt !== receipt.acquiredAt
      || JSON.stringify(durable.fence) !== JSON.stringify(receipt.fence)
      || receipt.authorityId !== this.authorityId
      || Date.parse(durable.expiresAt) <= Date.parse(this.clock.now())
    ) {
      throw Object.assign(
        new Error('lease receipt is forged, expired, or displaced'),
        { code: 'lease_displaced' as const },
      );
    }
    return durable;
  }

  identity(value: Pick<DispatchContext, 'dispatchId' | 'dispatchGeneration'>): string {
    return `${value.dispatchId}:${value.dispatchGeneration}`;
  }

  bind(contextValue: DispatchContext): void {
    this.active.add(this.identity(contextValue));
  }

  exact(name: string, operationId: string, payload: unknown): boolean {
    let durablePayload = payload;
    if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
      const operationPayload = { ...(payload as Record<string, unknown>) };
      delete operationPayload.supervisorFence;
      durablePayload = operationPayload;
    }
    const serialized = JSON.stringify(durablePayload);
    const existing = this.operationPayloads.get(operationId);
    if (existing !== undefined && existing !== serialized) throw new Error(`operation collision: ${operationId}`);
    this.operationPayloads.set(operationId, serialized);
    this.calls.push({ name, operationId, identity: serialized });
    return existing !== undefined;
  }

  enumerateActiveDispatches(_fence: SupervisorFence): readonly RuntimeCanonicalDispatch[] {
    return this.registrations;
  }

  projectDispatchRegistration(registration: RuntimeCanonicalDispatch): void {
    const existing = this.registrations.find((candidate) =>
      this.identity(candidate.context) === this.identity(registration.context));
    if (existing && JSON.stringify(existing) !== JSON.stringify(registration)) {
      throw new Error('registration collision: different payload');
    }
    if (!existing) this.registrations.push(registration);
  }

  enumerateClaimableEffects(_fence: SupervisorFence): readonly RuntimeEffectClaim[] {
    return [];
  }

  claimEffect(claimValue: RuntimeEffectClaim, _fence: SupervisorFence): RuntimeEffectClaimReceipt {
    const existing = this.claimReceipts.get(claimValue.claimId);
    const receipt = {
      claimId: claimValue.claimId,
      claimHash: createHash('sha256').update(JSON.stringify(claimValue)).digest('hex'),
      authorizationOperationId: `authorize-${claimValue.claimId}`,
      authorizationGoalRevision: claimValue.context.goalRevision,
      disposition: 'claimed' as const,
    };
    if (existing !== undefined) {
      if (
        existing.claimHash !== receipt.claimHash
        || existing.authorizationOperationId !== receipt.authorizationOperationId
        || existing.authorizationGoalRevision !== receipt.authorizationGoalRevision
      ) {
        throw new Error(`claim collision: ${claimValue.claimId}`);
      }
      return { ...existing, disposition: 'deduplicated' };
    }
    this.claimReceipts.set(claimValue.claimId, receipt);
    return receipt;
  }

  verifyDispatchGeneration(
    contextValue: DispatchContext,
    _operationId: string,
    _fence: SupervisorFence,
  ): 'active' | 'invalidated' | 'terminal' | 'stale' {
    const identity = this.identity(contextValue);
    if (this.active.has(identity)) return 'active';
    if (this.invalidated.has(identity)) return 'invalidated';
    if (this.terminal.has(identity)) return 'terminal';
    return 'stale';
  }
  recoverGoal(goalId: string, operationId: string, _fence: SupervisorFence): void {
    this.exact('recover', operationId, { goalId });
  }

  verifyActiveDispatch(contextValue: DispatchContext, operationId: string, _fence: SupervisorFence): boolean {
    this.exact('verify', operationId, {
      dispatchId: contextValue.dispatchId,
      dispatchGeneration: contextValue.dispatchGeneration,
    });
    return this.active.has(this.identity(contextValue));
  }

  invalidateDispatch(
    request: Parameters<RuntimeSupervisorControlPlane['invalidateDispatch']>[0],
  ): 'committed' | 'deduplicated' {
    const deduplicated = this.exact('invalidate', request.operationId, request);
    this.active.delete(this.identity(request.context));
    this.invalidated.add(this.identity(request.context));
    return deduplicated ? 'deduplicated' : 'committed';
  }

  recordCancellationResult(
    request: Parameters<RuntimeSupervisorControlPlane['recordCancellationResult']>[0],
  ): 'committed' | 'deduplicated' | 'stale' {
    const identity = this.identity(request.context);
    if (!this.invalidated.has(identity) && !this.terminal.has(identity)) return 'stale';
    if (request.result.operationKey !== request.operationId) {
      throw new Error('cancellation receipt does not bind its exact outbox operation');
    }
    const deduplicated = this.exact('cancel', request.operationId, request);
    this.cancellationReceipts.set(request.operationId, request.result);
    return deduplicated ? 'deduplicated' : 'committed';
  }

  recordRetryExhausted(
    request: Parameters<RuntimeSupervisorControlPlane['recordRetryExhausted']>[0],
  ): 'committed' | 'deduplicated' | 'stale' {
    const identity = this.identity(request.context);
    if (
      !this.invalidated.has(identity)
      || ![...this.cancellationReceipts.values()].some((receipt) =>
        JSON.stringify(receipt) === JSON.stringify(request.cancellationResult))
    ) return 'stale';
    const deduplicated = this.exact('exhausted', request.operationId, request);
    this.invalidated.delete(identity);
    this.terminal.add(identity);
    return deduplicated ? 'deduplicated' : 'committed';
  }

  async requestRetryDispatch(
    request: Parameters<RuntimeSupervisorControlPlane['requestRetryDispatch']>[0],
  ): Promise<RuntimeRetryDispatch> {
    this.exact('retry', request.operationId, request);
    const existing = this.retryReceipts.get(request.operationId);
    if (existing !== undefined) return existing;
    if (!this.rootLineageAvailable) throw new Error('canonical root dispatch lineage is unavailable');
    const retryContext = context(request.previousContext.adapterCapability.adapterId, {
      ...request.previousContext,
      dispatchId: `${request.previousContext.dispatchId}-retry`,
      dispatchGeneration: request.previousContext.dispatchGeneration + 1,
    });
    const handle = await startAdapter(this.adapter, retryContext, request.supervisorFence);
    const retry = Object.freeze({
      context: retryContext,
      handle,
      adapterIdentity: this.adapter.getCompositionIdentity(),
    });
    this.bind(retryContext);
    this.retryReceipts.set(request.operationId, retry);
    if (this.failNextRetry) {
      this.failNextRetry = false;
      throw new Error('crash after durable retry allocation');
    }
    return retry;
  }

  recordTerminalResult(
    request: Parameters<RuntimeSupervisorControlPlane['recordTerminalResult']>[0],
  ): 'committed' | 'deduplicated' | 'stale' {
    const identity = this.identity(request.context);
    const exactRetry = this.operationPayloads.has(request.operationId);
    if (!exactRetry && !this.active.has(identity) && !this.terminal.has(identity)) return 'stale';
    const deduplicated = this.exact('terminal', request.operationId, request);
    this.active.delete(identity);
    this.terminal.add(identity);
    if (this.failNextTerminal) {
      this.failNextTerminal = false;
      throw new Error('crash after durable terminal propagation');
    }
    return deduplicated ? 'deduplicated' : 'committed';
  }

  acknowledgeEffect(
    request: Parameters<RuntimeSupervisorControlPlane['acknowledgeEffect']>[0],
  ): 'committed' | 'deduplicated' {
    if (request.acknowledgement.operationKey !== request.operationId) {
      throw new Error('effect receipt does not bind its exact outbox operation');
    }
    const deduplicated = this.exact('effect', request.operationId, request);
    this.effectReceipts.set(request.operationId, request.acknowledgement);
    if (this.failNextAcknowledgement) {
      this.failNextAcknowledgement = false;
      throw new Error('crash after adapter acknowledgement');
    }
    return deduplicated ? 'deduplicated' : 'committed';
  }

  recomputeDagReadiness(
    goalId: string,
    operationId: string,
    _fence: SupervisorFence,
  ): 'committed' | 'deduplicated' | 'unchanged' {
    this.exact('dag', operationId, { goalId });
    return 'unchanged';
  }
}

async function harness(options: {
  heartbeatIntervalMs?: number;
  leaseDurationMs?: number;
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-supervisor-'));
  roots.push(root);
  const clock = new FakeClock();
  const store = createFakeRuntimeStore();
  const adapter = new FakeRuntimeAdapter({ store, clock, capabilityIds: [RUNTIME_CAPABILITY_ID] });
  const adapters = new Map([[adapter.adapterId, adapter]]);
  const registry = adapters satisfies RuntimeAdapterRegistry;
  const controlPlane = new FakeControlPlane(adapter, clock, root);
  const dispatchContext = context(adapter.adapterId);
  const handle = await startAdapter(adapter, dispatchContext);
  const adapterIdentity = adapter.getCompositionIdentity();
  controlPlane.bind(dispatchContext);
  const create = () => new RuntimeSupervisor({
    stateFile: path.join(root, 'supervisor.json'),
    lockFile: path.join(root, 'supervisor.lock'),
    clock,
    adapters: registry,
    controlPlane,
    leaseDurationMs: options.leaseDurationMs,
  });
  const supervisor = create();
  controlPlane.projectDispatchRegistration({
    context: dispatchContext,
    handle,
    adapterIdentity,
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 100_000,
    timeoutOverrideMs: null,
    rootDispatchId: dispatchContext.dispatchId,
    retryOrdinal: 0,
  });
  supervisor.registerDispatch({
    context: dispatchContext,
    handle,
    adapterIdentity,
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 100_000,
    timeoutOverrideMs: null,
  });
  return { root, clock, adapter, registry, controlPlane, dispatchContext, handle, supervisor, create };
}

describe('G003.3 durable runtime supervisor timing', () => {
  it('implements bounded cadence and exact deadline edges', () => {
    expect(runtimeSupervisorCadenceMs(1)).toBe(5_000);
    expect(runtimeSupervisorCadenceMs(10_001)).toBe(5_000);
    expect(runtimeSupervisorCadenceMs(60_001)).toBe(30_000);
    expect(runtimeSupervisorCadenceMs(700_000_000)).toBe(30_000);
    expect(() => runtimeSupervisorCadenceMs(0)).toThrow(/>= 1/);
    expect(() => runtimeSupervisorCadenceMs(Number.MAX_SAFE_INTEGER)).toThrow(/must be <=/);

    expect(runtimeSupervisorDeadline(START, 100_000)).toBe('2026-07-14T12:05:00.000Z');
    expect(runtimeSupervisorDeadline(START, 100_001)).toBe('2026-07-14T12:05:00.003Z');
    expect(runtimeSupervisorDeadline(START, 1, 7_000)).toBe('2026-07-14T12:00:07.000Z');
    expect(() => runtimeSupervisorDeadline(START, 1, 0)).toThrow(/>= 1/);
  });

  it('derives timeout operation identity from the complete dispatch generation and deadline', () => {
    const first = runtimeTimeoutOperationId(context(), '2026-07-14T12:05:00.000Z');
    expect(first).toBe(runtimeTimeoutOperationId(context(), '2026-07-14T12:05:00.000Z'));
    expect(first).not.toBe(runtimeTimeoutOperationId(
      context('fake-runtime', { dispatchGeneration: 2 }),
      '2026-07-14T12:05:00.000Z',
    ));
    expect(first).not.toBe(runtimeTimeoutOperationId(context(), '2026-07-14T12:05:00.001Z'));
  });

  it('polls on the bounded cadence rather than dashboard activity', async () => {
    const fixture = await harness({ heartbeatIntervalMs: 1 });
    const originalObserve = fixture.adapter.observe.bind(fixture.adapter);
    let pollSequence = 0;
    const observe = vi.spyOn(fixture.adapter, 'observe').mockImplementation(async (handleValue, fence) => {
      const observation = await originalObserve(handleValue, fence);
      pollSequence += 1;
      return { ...observation, sequence: observation.sequence + pollSequence - 1 };
    });
    await fixture.supervisor.runStartup();
    expect(observe).toHaveBeenCalledTimes(1);

    fixture.clock.advance(4_999);
    await fixture.supervisor.tick();
    expect(observe).toHaveBeenCalledTimes(1);

    fixture.clock.advance(1);
    await fixture.supervisor.tick();
    expect(observe).toHaveBeenCalledTimes(2);
  });

  it('does not time out before the deadline', async () => {
    const fixture = await harness();
    fixture.clock.advance(299_999);
    await fixture.supervisor.tick();
    expect(fixture.supervisor.getState().units[0]).toMatchObject({ status: 'active', retryCount: 0 });
    expect(fixture.controlPlane.calls.filter((call) => call.name === 'invalidate')).toHaveLength(0);
  });

  it('fails deterministically when an active dispatch adapter disappears and resumes observation after registration', async () => {
    const fixture = await harness();
    const observe = vi.spyOn(fixture.adapter, 'observe');
    fixture.registry.delete(fixture.adapter.adapterId);

    await expect(fixture.supervisor.tick()).rejects.toThrow(
      /runtime adapter fake-runtime is not registered while observing dispatch generation/,
    );

    const pending = fixture.supervisor.getState().units[0];
    expect(pending).toMatchObject({
      status: 'active',
      attempts: [{
        context: fixture.dispatchContext,
        handle: fixture.handle,
        phase: 'active',
        lastObservedAt: null,
      }],
    });
    expect(observe).not.toHaveBeenCalled();

    fixture.registry.set(fixture.adapter.adapterId, fixture.adapter);
    await fixture.supervisor.tick();

    const recovered = fixture.supervisor.getState().units[0];
    expect(recovered.attempts[0]).toMatchObject({
      context: fixture.dispatchContext,
      handle: fixture.handle,
      phase: 'active',
      lastObservedAt: START,
    });
    expect(observe).toHaveBeenCalledTimes(1);
  });
});

describe('G003.3 retry and generation fencing', () => {
  it('durably invalidates before exactly one automatic retry, then stalls', async () => {
    const fixture = await harness();
    fixture.clock.advance(300_000);
    await fixture.supervisor.tick();

    let unit = fixture.supervisor.getState().units[0];
    expect(unit.retryCount).toBe(1);
    expect(unit.status).toBe('active');
    expect(unit.attempts).toHaveLength(2);
    expect(unit.attempts[0]).toMatchObject({ phase: 'invalidated' });
    expect(unit.attempts[1].context).toMatchObject({ dispatchGeneration: 2, dispatchId: 'dispatch-1-retry' });
    const ordered = fixture.controlPlane.calls.filter((call) =>
      call.name === 'invalidate' || call.name === 'cancel' || call.name === 'retry');
    expect(ordered.map((call) => call.name)).toEqual(['invalidate', 'cancel', 'retry']);

    fixture.clock.advance(300_000);
    await fixture.supervisor.tick();
    unit = fixture.supervisor.getState().units[0];
    expect(unit).toMatchObject({ retryCount: 1, status: 'stalled' });
    expect(unit.attempts).toHaveLength(2);
    expect(fixture.controlPlane.calls.filter((call) => call.name === 'retry')).toHaveLength(1);
    expect(fixture.controlPlane.calls.filter((call) => call.name === 'invalidate')).toHaveLength(2);
  });

  it('fails closed before retry allocation when canonical root lineage is missing', async () => {
    const fixture = await harness();
    fixture.controlPlane.rootLineageAvailable = false;
    fixture.clock.advance(300_000);

    await expect(fixture.supervisor.tick()).rejects.toThrow(/root dispatch lineage/);

    const unit = fixture.supervisor.getState().units[0];
    expect(unit).toMatchObject({ retryCount: 0, status: 'active' });
    expect(unit.attempts).toHaveLength(1);
    expect(unit.attempts[0]).toMatchObject({ phase: 'retry_pending' });
    expect(Math.max(...fixture.adapter.store.latestGeneration.values())).toBe(1);
  });

  it('rejects a foreign retry start authority before successor allocation', async () => {
    const fixture = await harness();
    const identity = fixture.adapter.getCompositionIdentity();
    fixture.controlPlane.startAdapterIdentityOverride = {
      ...identity,
      durableStorePath: path.join(fixture.root, 'foreign-retry-runtime-store.json'),
    };
    fixture.clock.advance(300_000);

    await expect(fixture.create().tick())
      .rejects.toThrow(/retry allocation authority changed from the persisted adapter composition/);

    expect(fixture.controlPlane.calls.filter((call) => call.name === 'retry')).toHaveLength(0);
    expect(Math.max(...fixture.adapter.store.latestGeneration.values())).toBe(1);
  });

  it('replays invalidation and retry crash boundaries without creating a second attempt', async () => {
    const fixture = await harness();
    const originalInvalidate = fixture.controlPlane.invalidateDispatch.bind(fixture.controlPlane);
    let failAfterInvalidation = true;
    fixture.controlPlane.invalidateDispatch = async (request) => {
      const disposition = await originalInvalidate(request);
      if (failAfterInvalidation) {
        failAfterInvalidation = false;
        throw new Error('crash after durable invalidation acknowledgement');
      }
      return disposition;
    };
    fixture.clock.advance(300_000);
    await expect(fixture.supervisor.tick()).rejects.toThrow(/crash after durable invalidation/);
    expect(fixture.supervisor.getState().units[0].attempts[0].phase).toBe('invalidation_pending');

    fixture.controlPlane.failNextRetry = true;
    await expect(fixture.create().runStartup()).rejects.toThrow(/crash after durable retry/);
    expect(fixture.create().getState().units[0]).toMatchObject({ retryCount: 0, status: 'active' });

    await fixture.create().runStartup();
    const unit = fixture.create().getState().units[0];
    expect(unit.retryCount).toBe(1);
    expect(unit.attempts).toHaveLength(2);
    expect(Math.max(...fixture.adapter.store.latestGeneration.values())).toBe(2);
    const invalidations = fixture.controlPlane.calls.filter((call) => call.name === 'invalidate');
    expect(new Set(invalidations.map((call) => call.operationId)).size).toBe(1);
    const retries = fixture.controlPlane.calls.filter((call) => call.name === 'retry');
    expect(new Set(retries.map((call) => call.operationId)).size).toBe(1);
  });

  it('rejects duplicate identities with changed payload and fences effects on old generations', async () => {
    const fixture = await harness();
    expect(() => fixture.supervisor.registerDispatch({
      context: { ...fixture.dispatchContext, executionPlanVersion: 2 },
      handle: fixture.handle,
      adapterIdentity: fixture.adapter.getCompositionIdentity(),
      heartbeatIntervalMs: 100_000,
      timeoutOverrideMs: null,
    })).toThrow(/different payload/);

    fixture.supervisor.queueEffect(claim(
      fixture.dispatchContext,
      fixture.handle,
      effect(fixture.handle, 'old-effect'),
    ));
    fixture.clock.advance(300_000);
    await fixture.supervisor.tick();
    expect(fixture.supervisor.getState().effects[0]).toMatchObject({ status: 'rejected' });
    expect(fixture.adapter.store.effectAcknowledgements.has(`fake-runtime\u0000${fixture.handle.handleId}\u0000old-effect`)).toBe(false);
  });
  it('rejects a same-id adapter backed by a different durable authority after restart', async () => {
    const fixture = await harness();
    const foreign = new FakeRuntimeAdapter({
      adapterId: fixture.adapter.adapterId,
      store: createFakeRuntimeStore(),
      clock: fixture.clock,
      capabilityIds: [RUNTIME_CAPABILITY_ID],
    });
    fixture.registry.set(fixture.adapter.adapterId, foreign);

    await expect(fixture.create().runStartup())
      .rejects.toThrow(/durable authority or store path changed/);
  });
  it('rejects a same-authority adapter repointed to a foreign durable store path', async () => {
    const fixture = await harness();
    const identity = fixture.adapter.getCompositionIdentity();
    vi.spyOn(fixture.adapter, 'getCompositionIdentity').mockReturnValue({
      ...identity,
      durableStorePath: path.join(fixture.root, 'foreign-runtime-store.json'),
    });

    await expect(fixture.supervisor.tick())
      .rejects.toThrow(/store path changed/);
  });

  it('rejects forged cancellation request hashes, fences, and reasons', async () => {
    const forgeries: readonly [
      string,
      (receipt: RuntimeCancellationResult) => RuntimeCancellationResult,
    ][] = [
      ['request hash', (receipt) => ({ ...receipt, requestHash: 'f'.repeat(64) })],
      ['fence', (receipt) => ({
        ...receipt,
        fence: { ...receipt.fence, generation: receipt.fence.generation + 1 },
      })],
      ['reason', (receipt) => ({ ...receipt, reason: 'forged cancellation reason' })],
    ];
    for (const [name, forge] of forgeries) {
      const fixture = await harness();
      const cancel = fixture.adapter.cancel.bind(fixture.adapter);
      vi.spyOn(fixture.adapter, 'cancel').mockImplementation(async (...args) =>
        forge(await cancel(...args)));
      fixture.clock.advance(300_000);

      await expect(fixture.supervisor.tick(), name)
        .rejects.toThrow(/exact operation|fresh adapter receipt/);
      expect(fixture.controlPlane.cancellationReceipts.size).toBe(0);
    }
  });

  it('keeps cancellation pending when its registered adapter disappears and resumes the same operation', async () => {
    const fixture = await harness();
    const cancel = vi.spyOn(fixture.adapter, 'cancel');
    const invalidate = fixture.controlPlane.invalidateDispatch.bind(fixture.controlPlane);
    fixture.controlPlane.invalidateDispatch = async (request) => {
      const disposition = await invalidate(request);
      fixture.registry.delete(fixture.adapter.adapterId);
      return disposition;
    };
    fixture.clock.advance(300_000);

    await expect(fixture.supervisor.tick()).rejects.toThrow(
      /runtime adapter fake-runtime is not registered while cancelling operation/,
    );

    const pendingAttempt = fixture.supervisor.getState().units[0].attempts[0];
    expect(pendingAttempt).toMatchObject({
      context: fixture.dispatchContext,
      handle: fixture.handle,
      phase: 'cancellation_pending',
      timeout: {
        invalidationAcknowledged: true,
        cancellationResult: null,
      },
    });
    const cancellationOperationId = pendingAttempt.timeout!.cancellationOperationId;
    expect(cancel).not.toHaveBeenCalled();
    expect(fixture.controlPlane.cancellationReceipts.size).toBe(0);

    fixture.registry.set(fixture.adapter.adapterId, fixture.adapter);
    await fixture.supervisor.tick();

    const recoveredAttempt = fixture.supervisor.getState().units[0].attempts[0];
    expect(recoveredAttempt).toMatchObject({
      context: fixture.dispatchContext,
      handle: fixture.handle,
      phase: 'invalidated',
      timeout: {
        cancellationOperationId,
        cancellationResult: {
          operationKey: cancellationOperationId,
        },
      },
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fixture.controlPlane.cancellationReceipts.has(cancellationOperationId)).toBe(true);
  });
});

describe('G003.3 durable effects', () => {
  it('keeps a claimed effect queued when its registered adapter disappears and resumes the same delivery', async () => {
    const fixture = await harness();
    await fixture.supervisor.runStartup();
    const applyEffect = vi.spyOn(fixture.adapter, 'applyEffect');
    const runtimeEffect = effect(fixture.handle);
    fixture.supervisor.queueEffect(claim(fixture.dispatchContext, fixture.handle, runtimeEffect));
    fixture.registry.delete(fixture.adapter.adapterId);

    await expect(fixture.supervisor.tick()).rejects.toThrow(
      /runtime adapter fake-runtime is not registered while delivering effect operation/,
    );

    const pending = fixture.supervisor.getState().effects[0];
    expect(pending).toMatchObject({
      claimId: 'claim-effect-1',
      effect: runtimeEffect,
      status: 'queued',
      acknowledgement: null,
    });
    expect(pending.claimReceipt).not.toBeNull();
    const claimReceipt = pending.claimReceipt;
    const acknowledgementOperationId = pending.acknowledgementOperationId;
    expect(applyEffect).not.toHaveBeenCalled();
    expect(fixture.controlPlane.effectReceipts.size).toBe(0);

    fixture.registry.set(fixture.adapter.adapterId, fixture.adapter);
    await fixture.supervisor.tick();

    const recovered = fixture.supervisor.getState().effects[0];
    expect(recovered).toMatchObject({
      claimId: pending.claimId,
      claimReceipt,
      effect: runtimeEffect,
      status: 'applied',
      acknowledgement: {
        operationKey: acknowledgementOperationId,
        effectId: runtimeEffect.effectId,
        status: 'applied',
      },
    });
    expect(applyEffect).toHaveBeenCalledTimes(1);
    expect(fixture.controlPlane.effectReceipts.has(acknowledgementOperationId)).toBe(true);
  });
  it('recovers a queued next-start receipt after a successor generation exists', async () => {
    const fixture = await harness();
    const runtimeEffect: RuntimeEffect = {
      ...effect(fixture.handle, 'start deterministically'),
      delivery: 'next_start',
    };
    const applyEffect = vi.spyOn(fixture.adapter, 'applyEffect');
    fixture.supervisor.queueEffect(claim(fixture.dispatchContext, fixture.handle, runtimeEffect));

    await fixture.supervisor.tick();
    expect(fixture.supervisor.getState().effects[0]).toMatchObject({
      status: 'acknowledgement_pending',
      acknowledgement: { status: 'queued' },
    });
    expect(applyEffect).toHaveBeenCalledTimes(1);

    fixture.clock.advance(300_000);
    fixture.adapter.injectHeartbeat(fixture.handle, fixture.handle.startedAt);
    await fixture.supervisor.tick();

    expect(fixture.supervisor.getState().units[0]).toMatchObject({ retryCount: 1 });
    expect(fixture.supervisor.getState().effects[0]).toMatchObject({
      status: 'applied',
      acknowledgement: { status: 'applied' },
    });
    expect(applyEffect).toHaveBeenCalledTimes(1);
  });

  it('fails closed when a durable queued next-start receipt is missing', async () => {
    const fixture = await harness();
    const runtimeEffect: RuntimeEffect = {
      ...effect(fixture.handle, 'missing-next-start-receipt'),
      delivery: 'next_start',
    };
    fixture.supervisor.queueEffect(claim(fixture.dispatchContext, fixture.handle, runtimeEffect));
    await fixture.supervisor.tick();
    vi.spyOn(fixture.adapter, 'lookupEffectReceipt').mockResolvedValue(undefined);

    await expect(fixture.supervisor.tick())
      .rejects.toThrow(/durable queued effect receipt is missing/);
  });
  it('fails closed when a durable queued next-start receipt changes identity', async () => {
    const fixture = await harness();
    const runtimeEffect: RuntimeEffect = {
      ...effect(fixture.handle, 'changed-next-start-receipt'),
      delivery: 'next_start',
    };
    fixture.supervisor.queueEffect(claim(fixture.dispatchContext, fixture.handle, runtimeEffect));
    await fixture.supervisor.tick();
    const lookup = fixture.adapter.lookupEffectReceipt.bind(fixture.adapter);
    vi.spyOn(fixture.adapter, 'lookupEffectReceipt').mockImplementation(async (...args) => {
      const acknowledgement = await lookup(...args);
      return acknowledgement === undefined
        ? undefined
        : { ...acknowledgement, requestHash: 'd'.repeat(64) };
    });

    await expect(fixture.supervisor.tick())
      .rejects.toThrow(/exact operation|changed identity/);
  });

  it('rejects forged effect request hashes and fresh-call fences', async () => {
    const forgeries: readonly [
      string,
      (receipt: RuntimeEffectAcknowledgement) => RuntimeEffectAcknowledgement,
    ][] = [
      ['request hash', (receipt) => ({ ...receipt, requestHash: 'e'.repeat(64) })],
      ['fence', (receipt) => ({
        ...receipt,
        fence: { ...receipt.fence, generation: receipt.fence.generation + 1 },
      })],
    ];
    for (const [name, forge] of forgeries) {
      const fixture = await harness();
      const runtimeEffect = effect(fixture.handle, `forged-${name.replace(' ', '-')}`);
      fixture.supervisor.queueEffect(claim(fixture.dispatchContext, fixture.handle, runtimeEffect));
      const applyEffect = fixture.adapter.applyEffect.bind(fixture.adapter);
      vi.spyOn(fixture.adapter, 'applyEffect').mockImplementation(async (...args) =>
        forge(await applyEffect(...args)));

      await expect(fixture.supervisor.tick(), name)
        .rejects.toThrow(/exact operation|fresh adapter receipt/);
      expect(fixture.controlPlane.effectReceipts.size).toBe(0);
    }
  });

  it('redelivers an acknowledgement after restart without applying the effect twice', async () => {
    const fixture = await harness();
    const apply = vi.spyOn(fixture.adapter, 'applyEffect');
    fixture.supervisor.queueEffect(claim(fixture.dispatchContext, fixture.handle, effect(fixture.handle)));
    fixture.controlPlane.failNextAcknowledgement = true;
    await expect(fixture.supervisor.tick()).rejects.toThrow(/crash after adapter acknowledgement/);
    expect(fixture.supervisor.getState().effects[0].status).toBe('acknowledgement_pending');
    expect(apply).toHaveBeenCalledTimes(1);

    await fixture.create().runStartup();
    expect(fixture.create().getState().effects[0].status).toBe('applied');
    expect(apply).toHaveBeenCalledTimes(1);
    const acknowledgements = fixture.controlPlane.calls.filter((call) => call.name === 'effect');
    expect(new Set(acknowledgements.map((call) => call.operationId)).size).toBe(1);
  });

  it('keeps exact-generation effect identity and rejects a duplicate ID with changed content', async () => {
    const fixture = await harness();
    fixture.supervisor.queueEffect(claim(fixture.dispatchContext, fixture.handle, effect(fixture.handle)));
    expect(() => fixture.supervisor.queueEffect(claim(
      fixture.dispatchContext,
      fixture.handle,
      {
        ...effect(fixture.handle),
        instruction: 'different payload',
      },
    ))).toThrow(/different canonical claim/);
    await fixture.supervisor.tick();
    expect(fixture.supervisor.getState().effects).toHaveLength(1);
  });
});

describe('G003.3 startup and terminal reconciliation', () => {
  it('recovers referenced goals, observes active handles, propagates failure, and recomputes DAG readiness', async () => {
    const fixture = await harness();
    fixture.adapter.injectTerminalResult(fixture.handle, terminal(fixture.handle, 'failed'));
    await fixture.create().runStartup();

    expect(fixture.create().getState().units[0]).toMatchObject({ status: 'terminal' });
    expect(fixture.controlPlane.calls.some((call) => call.name === 'recover')).toBe(true);
    expect(fixture.controlPlane.calls.some((call) => call.name === 'verify')).toBe(true);
    expect(fixture.controlPlane.calls.some((call) => call.name === 'terminal')).toBe(true);
    expect(fixture.controlPlane.calls.some((call) => call.name === 'dag')).toBe(true);
  });

  it('replays terminal propagation after a crash without accepting a different result', async () => {
    const fixture = await harness();
    fixture.adapter.injectTerminalResult(fixture.handle, terminal(fixture.handle, 'failed'));
    fixture.controlPlane.failNextTerminal = true;
    await expect(fixture.supervisor.runStartup()).rejects.toThrow(/crash after durable terminal/);
    expect(fixture.supervisor.getState().units[0].attempts[0].phase).toBe('terminal_pending');

    await fixture.create().runStartup();
    expect(fixture.create().getState().units[0].status).toBe('terminal');
    const terminalCalls = fixture.controlPlane.calls.filter((call) => call.name === 'terminal');
    expect(new Set(terminalCalls.map((call) => call.operationId)).size).toBe(1);
  });

  it('propagates cancellation and does not accept a late terminal generation', async () => {
    const fixture = await harness();
    fixture.adapter.injectTerminalResult(fixture.handle, terminal(fixture.handle, 'cancelled'));
    await fixture.create().runStartup();
    expect(fixture.create().getState().units[0]).toMatchObject({ status: 'terminal' });
    const terminalCall = fixture.controlPlane.calls.find((call) => call.name === 'terminal');
    expect(terminalCall?.identity).toContain('cancelled');
    expect(() => fixture.adapter.injectTerminalResult(fixture.handle, terminal(fixture.handle))).toThrow(/different terminal result/);
  });

  it('fences an inactive dispatch generation before observation or terminal propagation', async () => {
    const fixture = await harness();
    const observe = vi.spyOn(fixture.adapter, 'observe');
    fixture.controlPlane.active.delete(fixture.controlPlane.identity(fixture.dispatchContext));

    await fixture.create().runStartup();
    expect(fixture.create().getState().units[0]).toMatchObject({
      status: 'stalled',
      attempts: [{ phase: 'fenced' }],
    });
    expect(observe).not.toHaveBeenCalled();
    expect(fixture.controlPlane.calls.filter((call) => call.name === 'terminal')).toHaveLength(0);
  });

  it('rejects every control plane missing a canonical authority method at construction', async () => {
    const fixture = await harness();
    const required = [
      'getCompositionIdentity',
      'acquireSupervisorLease',
      'renewSupervisorLease',
      'verifySupervisorLease',
      'releaseSupervisorLease',
      'enumerateActiveDispatches',
      'enumerateClaimableEffects',
      'recoverGoal',
      'verifyActiveDispatch',
      'verifyDispatchGeneration',
      'invalidateDispatch',
      'recordCancellationResult',
      'requestRetryDispatch',
      'recordRetryExhausted',
      'recordTerminalResult',
      'claimEffect',
      'acknowledgeEffect',
      'recomputeDagReadiness',
    ] as const;

    for (const method of required) {
      const incomplete = Object.create(fixture.controlPlane) as RuntimeSupervisorControlPlane;
      Object.defineProperty(incomplete, method, { value: undefined });
      expect(() => new RuntimeSupervisor({
        stateFile: path.join(fixture.root, `missing-${method}.json`),
        lockFile: path.join(fixture.root, `missing-${method}.lock`),
        clock: fixture.clock,
        adapters: fixture.registry,
        controlPlane: incomplete,
      })).toThrow(/controlPlane.*incomplete/);
    }
  });
  it('loads strict state, rejects extra keys, and remains idempotent across startup', async () => {
    const fixture = await harness();
    await fixture.supervisor.runStartup();
    const first = fixture.supervisor.getState();
    expect(validateRuntimeSupervisorState(first)).toEqual(first);
    expect(() => validateRuntimeSupervisorState({ ...first, dashboardSessionId: 'session-1' })).toThrow(/not part of this schema/);

    await fixture.create().runStartup();
    const state = fixture.create().getState();
    expect(state.units).toHaveLength(1);
    expect(state.units[0].attempts).toHaveLength(1);
    expect(state.effects).toHaveLength(0);
  });
  it('fences concurrent supervisors with one durable cycle lease', async () => {
    const fixture = await harness();
    const observationValue = observation(fixture.handle);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(fixture.adapter, 'observe').mockImplementation(async () => {
      await blocked;
      return observationValue;
    });

    const first = fixture.supervisor.runStartup();
    await Promise.resolve();
    await expect(fixture.create().runStartup()).rejects.toMatchObject({ code: 'lease_busy' });
    release();
    await first;
  });

  it('allows dead-owner expiry takeover and rejects the displaced adapter result', async () => {
    const fixture = await harness({ leaseDurationMs: 20 });
    const baseObservation = observation(fixture.handle);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let calls = 0;
    let takeoverObservation: RuntimeObservation | undefined;
    vi.spyOn(fixture.adapter, 'observe').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        markEntered();
        await blocked;
        return baseObservation;
      }
      takeoverObservation = { ...baseObservation, observedAt: fixture.clock.now() };
      return takeoverObservation;
    });

    const displaced = fixture.supervisor.runStartup();
    const displacedResult = displaced.then(
      () => null,
      (error: unknown) => error,
    );
    await entered;
    fixture.clock.advance(21);
    const takeover = fixture.create().runStartup();
    const displacement = await displacedResult;
    release();
    await takeover;

    expect(displacement).toMatchObject({ code: 'lease_displaced', cause: expect.any(AggregateError) });
    expect((displacement as Error).cause).toMatchObject({
      errors: [expect.objectContaining({ code: 'lease_displaced' }), expect.objectContaining({ code: 'lease_displaced' })],
    });
    const attempt = fixture.create().getState().units[0].attempts[0];
    expect(attempt.lastObservationHash).toBe(
      createHash('sha256').update(JSON.stringify(takeoverObservation!)).digest('hex'),
    );
    expect(attempt.lastObservedAt).toBe(fixture.clock.now());
  });
  it('rebuilds a lost local registration and processes an overdue deadline during startup', async () => {
    const fixture = await harness();
    fs.rmSync(path.join(fixture.root, 'supervisor.json'), { force: true });
    fixture.clock.advance(300_000);

    await fixture.create().runStartup();

    const state = fixture.create().getState();
    expect(state.units).toHaveLength(1);
    expect(state.units[0]).toMatchObject({ retryCount: 1, status: 'active' });
    const sequence = fixture.controlPlane.calls
      .filter((call) => ['invalidate', 'cancel', 'retry'].includes(call.name))
      .map((call) => call.name);
    expect(sequence).toEqual(['invalidate', 'cancel', 'retry']);
  });

  it('commits retry exhaustion before stalling when adapter cancellation is rejected', async () => {
    const fixture = await harness();
    vi.spyOn(fixture.adapter, 'cancel').mockImplementation(async (
      operationKey,
      handle,
      reason,
      fence,
    ) => ({
      adapterId: handle.adapterId,
      handleId: handle.handleId,
      goalId: handle.goalId,
      taskId: handle.taskId,
      unitId: handle.unitId,
      dispatchId: handle.dispatchId,
      dispatchGeneration: handle.dispatchGeneration,
      operationKey,
      requestHash: createHash('sha256').update(JSON.stringify({ handle, reason })).digest('hex'),
      fence,
      status: 'rejected',
      cancelledAt: new Date(Date.parse(START) + 300_000).toISOString(),
      reason,
    }));
    fixture.clock.advance(300_000);

    await fixture.supervisor.tick();

    expect(fixture.supervisor.getState().units[0]).toMatchObject({ retryCount: 0, status: 'stalled' });
    expect(fixture.controlPlane.calls.map((call) => call.name)).toEqual(expect.arrayContaining([
      'invalidate',
      'cancel',
      'exhausted',
    ]));
    expect(fixture.controlPlane.calls.some((call) => call.name === 'retry')).toBe(false);
  });

  it('durably fences stale terminal dispositions', async () => {
    const fixture = await harness();
    fixture.adapter.injectTerminalResult(fixture.handle, terminal(fixture.handle));
    vi.spyOn(fixture.controlPlane, 'recordTerminalResult').mockReturnValue('stale');

    await fixture.supervisor.runStartup();

    expect(fixture.supervisor.getState().units[0]).toMatchObject({
      status: 'stalled',
      attempts: [{ phase: 'fenced' }],
    });
  });

  it('rejects future adapter timestamps and hashes observedAt as payload', async () => {
    const fixture = await harness();
    const observationValue = observation(fixture.handle);
    vi.spyOn(fixture.adapter, 'observe').mockResolvedValue({
      ...observationValue,
      observedAt: new Date(Date.parse(START) + 1).toISOString(),
    });

    await expect(fixture.supervisor.runStartup()).rejects.toThrow(/causally bounded/);
  });

  it('rejects an applied effect when its exact generation closes during delivery', async () => {
    const fixture = await harness();
    const runtimeEffect = effect(fixture.handle);
    fixture.supervisor.queueEffect(claim(fixture.dispatchContext, fixture.handle, runtimeEffect));
    const apply = fixture.adapter.applyEffect.bind(fixture.adapter);
    vi.spyOn(fixture.adapter, 'applyEffect').mockImplementation(async (
      operationKey,
      handle,
      effectValue,
      fence,
    ) => {
      const acknowledgement = await apply(operationKey, handle, effectValue, fence);
      const identity = fixture.controlPlane.identity(fixture.dispatchContext);
      fixture.controlPlane.active.delete(identity);
      fixture.controlPlane.terminal.add(identity);
      return acknowledgement;
    });

    await fixture.supervisor.tick();

    expect(fixture.supervisor.getState().effects[0]).toMatchObject({
      status: 'applied',
      acknowledgement: { status: 'applied' },
    });
  });

  it('persists and finalizes the exact durable claim receipt for an active effect', async () => {
    const fixture = await harness();
    const runtimeEffect = effect(fixture.handle);
    fixture.supervisor.queueEffect(claim(fixture.dispatchContext, fixture.handle, runtimeEffect));

    await fixture.supervisor.tick();

    const effectRecord = fixture.supervisor.getState().effects[0];
    expect(effectRecord).toMatchObject({
      status: 'applied',
      claimReceipt: {
        claimId: `claim-${runtimeEffect.effectId}`,
        disposition: 'claimed',
      },
      acknowledgement: { status: 'applied' },
    });
    const finalization = fixture.controlPlane.calls.find((call) => call.name === 'effect');
    expect(JSON.parse(finalization!.identity)).toMatchObject({
      claimReceipt: effectRecord.claimReceipt,
      effect: runtimeEffect,
      acknowledgement: effectRecord.acknowledgement,
    });
  });
});
