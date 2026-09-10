import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import type { DispatchContext } from '../src/orchestration/dispatch.js';
import { buildDefaultConfig } from '../src/config/defaults.js';
import {
  type RuntimeAdapter,
  type AdapterDispatchHandle,
  type RuntimeStartRequest,
  type RuntimeEffect,
  type RuntimeTerminalResult,
  type SupervisorFence,
  validateRuntimeTerminalResult,
  validateRuntimeStartInspection,
  validateRuntimeAdapterCompositionIdentity,
  validateSupervisorFence,
} from '../src/runtime/adapter.js';
import { FakeRuntimeAdapter, createFakeRuntimeStore } from '../src/runtime/fake-adapter.js';
import {
  LocalProcessRuntimeAdapter,
  createLocalExecutionStore,
  validateLocalLaunch,
  type LocalExecutionStore,
  type LocalLaunchProfile,
  type LocalWorktreeVerification,
  type LocalProcessRestartReconciler,
} from '../src/runtime/local-process-adapter.js';
import {
  createArgvOneShotRunner,
  runWorkflow,
  validateOneShotProcessRequest,
  type OneShotBrokerAuthority,
  type OneShotProcessIdentity,
  type OneShotProcessRequest,
  type OneShotProcessResult,
} from '../src/runner/run.js';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const NOW = '2026-07-14T12:00:00.000Z';
const STALE_PROCESS_BIRTH_TOKEN = process.platform === 'linux'
  ? 'linux-proc-stat:00000000-0000-0000-0000-000000000000:1'
  : process.platform === 'darwin'
    ? 'darwin-proc-bsdinfo:1:000000'
    : 'windows-creation-filetime:1';
const WORKTREE = fs.realpathSync(process.cwd());
const ECHO = fs.realpathSync('/bin/echo');
const PROCESS_IDENTITY: OneShotProcessIdentity = Object.freeze({ pid: 424_242, pgid: 424_242, startToken: 'start-1' });
const BROKER_AUTHORITY: OneShotBrokerAuthority = Object.freeze({
  processIdentity: PROCESS_IDENTITY,
  containmentId: 'containment-1',
});
const PRESTART_BROKER_AUTHORITY: OneShotBrokerAuthority = Object.freeze({
  processIdentity: PROCESS_IDENTITY,
  containmentId: 'prestart-containment-1',
});
const REAP_EVIDENCE = Object.freeze({
  processIdentity: PROCESS_IDENTITY,
  observedAt: NOW,
  backend: 'injected-containment' as const,
  containmentId: 'containment-1',
});
const PRESTART_REAP_EVIDENCE = Object.freeze({
  processIdentity: PROCESS_IDENTITY,
  observedAt: NOW,
  backend: 'darwin-fork-sandbox' as const,
  containmentId: 'prestart-containment-1',
});
const PRESTART_NO_START_EVIDENCE = Object.freeze({
  ...PRESTART_REAP_EVIDENCE,
  reason: 'prestart_failed' as const,
});
const FENCE = Object.freeze({ ownerToken: 'supervisor-a', generation: 1 });
function durableLocalStore(): LocalExecutionStore {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-local-store-'));
  return createLocalExecutionStore(path.join(directory, 'executions.json'));
}


function context(adapterId: string, patch: Partial<DispatchContext> = {}): DispatchContext {
  return {
    goalId: 'goal-1', taskId: 'task-1', unitId: 'unit-1', dispatchId: 'dispatch-1', dispatchGeneration: 1,
    goalRevision: 0, factsSchemaVersion: 1, factsSourceRevision: 0, factsSnapshotHash: SHA_B,
    executionPlanHash: SHA_A, executionPlanVersion: 1, dependencySnapshot: [], gateSnapshot: [],
    adapterCapability: { adapterId, capabilityId: 'argv-one-shot' },
    repositoryBinding: { repositoryId: 'repo-1', headSha: SHA_B },
    worktreeBinding: { worktreeId: 'worktree-1', repositoryId: 'repo-1', baseSha: SHA_A, headSha: SHA_B },
    acknowledgedNextStartInstructions: [],
    ...patch,
  };
}
function runtimeStartRequest(dispatchContext: DispatchContext, operationKey = `start:${dispatchContext.dispatchId}`): RuntimeStartRequest {
  return {
    operationKey,
    context: dispatchContext,
    fence: {
      goalRevision: dispatchContext.goalRevision,
      factsSchemaVersion: dispatchContext.factsSchemaVersion,
      factsSourceRevision: dispatchContext.factsSourceRevision,
      factsSnapshotHash: dispatchContext.factsSnapshotHash,
      supervisorFence: FENCE,
    },
  };
}
function startInspectionRequest(
  adapter: RuntimeAdapter,
  operationKey: string,
  currentFence: SupervisorFence = FENCE,
) {
  return {
    operationKey,
    adapterIdentity: adapter.getCompositionIdentity(),
    currentFence,
  };
}

async function start(adapter: RuntimeAdapter, dispatchContext: DispatchContext, operationKey?: string): Promise<AdapterDispatchHandle> {
  return (await adapter.start(runtimeStartRequest(dispatchContext, operationKey))).handle;
}

function effect(handle: AdapterDispatchHandle, patch: Partial<RuntimeEffect> = {}): RuntimeEffect {
  return {
    effectId: 'effect-1', goalId: handle.goalId, taskId: handle.taskId, unitId: handle.unitId,
    dispatchId: handle.dispatchId, dispatchGeneration: handle.dispatchGeneration, kind: 'instruction', delivery: 'live',
    instruction: 'continue deterministically', createdAt: NOW, ...patch,
  } as RuntimeEffect;
}

function terminal(handle: AdapterDispatchHandle): RuntimeTerminalResult {
  return {
    adapterId: handle.adapterId, handleId: handle.handleId, goalId: handle.goalId, taskId: handle.taskId,
    unitId: handle.unitId, dispatchId: handle.dispatchId, dispatchGeneration: handle.dispatchGeneration,
    resultId: `result-${handle.handleId}`, status: 'succeeded', exitCode: 0, signal: null,
    stdout: 'done\n', stderr: '', stdoutTruncated: false, stderrTruncated: false,
    cleanupConfirmed: true, leaked: false, attemptedSignals: [], observedSignal: null,
    terminationCause: 'exited', processStartedAt: NOW,
    startedAt: NOW, finishedAt: NOW,
  };
}

function ancestry(cwd = WORKTREE) {
  const stat = fs.statSync(cwd, { bigint: true });
  return [{ path: cwd, dev: stat.dev.toString(), ino: stat.ino.toString() }];
}
function witness(patch: Partial<LocalWorktreeVerification> = {}): LocalWorktreeVerification {
  return {
    canonicalCwd: WORKTREE, repositoryId: 'repo-1', worktreeId: 'worktree-1', repositoryHeadSha: SHA_B,
    baseSha: SHA_A, headSha: SHA_B, clean: true, registered: true, ancestry: ancestry(), ...patch,
  };
}
function profile(patch: Partial<LocalLaunchProfile> = {}): LocalLaunchProfile {
  const executable = patch.executable ?? ECHO;
  const realpath = fs.realpathSync(executable);
  const executableStat = fs.statSync(realpath, { bigint: true });
  const contentSha256 = createHash('sha256').update(fs.readFileSync(realpath)).digest('hex');
  return {
    profileId: 'echo-worker',
    executable,
    executableIdentity: {
      realpath,
      dev: executableStat.dev.toString(),
      ino: executableStat.ino.toString(),
      contentSha256,
    },
    executableKind: 'native',
    allowedArgumentVectors: [['worker']],
    fixedEnv: { LANG: 'C' },
    allowedWorktreeRoots: [WORKTREE],
    ...patch,
  };
}
function cancelledResult(request: OneShotProcessRequest): OneShotProcessResult {
  const validated = validateOneShotProcessRequest(request);
  return {
    argv: validated.argv,
    cwd: validated.cwd,
    allowedCwds: validated.allowedCwds,
    env: validated.env,
    envAllowlist: validated.envAllowlist,
    status: 'cancelled',
    exitCode: null,
    signal: 'SIGTERM',
    stdout: '',
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    startedAt: NOW,
    finishedAt: NOW,
    durationMs: 0,
    timeoutMs: validated.timeoutMs,
    killGraceMs: validated.killGraceMs,
    maxOutputBytes: validated.maxOutputBytes,
    processIdentity: PROCESS_IDENTITY,
    terminationSignals: ['SIGTERM'],
    signalAttempts: [{ signal: 'SIGTERM', accepted: true }],
    treeReaped: true,
    leaked: false,
    observedSignal: 'SIGTERM',
    reapEvidence: REAP_EVIDENCE,
    targetStarted: true,
    noStartEvidence: null,
    launchIdentity: request.launchAuthority?.identity ?? null,
  };
}

function localHarness(options: {
  store?: LocalExecutionStore;
  adapterId?: string;
  launchProfile?: LocalLaunchProfile;
  verifyLive?: boolean;
  verifyWorktree?: () => LocalWorktreeVerification;
  runner?: (request: OneShotProcessRequest) => Promise<OneShotProcessResult>;
  reconcile?: 'reaped' | 'live' | 'unknown';
  restartReconciler?: LocalProcessRestartReconciler;
  omitRestartReconciler?: boolean;
  now?: () => string;
  maxOutputBytes?: number;
} = {}) {
  const requests: OneShotProcessRequest[] = [];
  const defaultRunner = async (request: OneShotProcessRequest) => {
    requests.push(request);
    await request.onBrokerReady?.(BROKER_AUTHORITY);
    request.onSpawn?.(PROCESS_IDENTITY);
    return new Promise<OneShotProcessResult>((resolve) => {
      request.signal?.addEventListener('abort', () => resolve(cancelledResult(request)), { once: true });
    });
  };
  const adapter = new LocalProcessRuntimeAdapter({
    adapterId: options.adapterId,
    bindings: [{ repositoryId: 'repo-1', worktreeId: 'worktree-1', cwd: WORKTREE }],
    profiles: [options.launchProfile ?? profile()],
    resolveInvocation: () => ({ profileId: 'echo-worker', args: ['worker'], killGraceMs: 5, maxOutputBytes: options.maxOutputBytes }),
    verifyWorktree: options.verifyWorktree ?? (() => witness()),
    store: options.store ?? durableLocalStore(),
    runner: options.runner ?? defaultRunner,
    verifyProcessLive: () => options.verifyLive === true,
    restartReconciler: options.omitRestartReconciler
      ? undefined as unknown as LocalProcessRestartReconciler
      : options.restartReconciler ?? Object.freeze({
        inspect: (authority: OneShotBrokerAuthority) => Object.freeze({
          status: 'matching' as const,
          brokerAuthority: authority,
          observedAt: NOW,
        }),
        reap: (authority: OneShotBrokerAuthority) => Object.freeze({
          status: options.reconcile ?? 'unknown',
          brokerAuthority: authority,
          observedAt: NOW,
          reapEvidence: options.reconcile === 'reaped'
            ? Object.freeze({
              ...REAP_EVIDENCE,
              processIdentity: authority.processIdentity,
              containmentId: authority.containmentId,
            })
            : null,
        }),
      }),
    now: options.now ?? (() => NOW),
  });
  return { adapter, requests };
}

function childProcess() {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.pid = PROCESS_IDENTITY.pid;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => true);
  return child;
}

describe('FakeRuntimeAdapter durable exact replay', () => {
  it('keeps the fake handle start inside its invocation interval with an advancing clock', async () => {
    let now = Date.parse(NOW);
    const adapter = new FakeRuntimeAdapter({ clock: { now: () => new Date(now++).toISOString() } });
    const receipt = await adapter.start(runtimeStartRequest(context(adapter.adapterId)));
    expect(Date.parse(receipt.handle.startedAt)).toBeGreaterThanOrEqual(Date.parse(receipt.invokedAt));
    expect(Date.parse(receipt.handle.startedAt)).toBeLessThanOrEqual(Date.parse(receipt.completedAt));
  });

  it('assigns distinct durable observation sequences when the clock advances without a heartbeat', async () => {
    let now = NOW;
    const adapter = new FakeRuntimeAdapter({ clock: { now: () => now } });
    const handle = await start(adapter, context(adapter.adapterId));
    const first = await adapter.observe(handle, FENCE);
    now = new Date(Date.parse(now) + 1000).toISOString();
    const second = await adapter.observe(handle, FENCE);
    expect(second.sequence).toBeGreaterThan(first.sequence);
    expect(second.heartbeatAt).toBe(first.heartbeatAt);
  });

  it('rejects an empty adapter authority suffix', () => {
    const adapter = new FakeRuntimeAdapter();
    expect(() => validateRuntimeAdapterCompositionIdentity({
      ...adapter.getCompositionIdentity(), adapterAuthorityId: `${adapter.adapterId}:`,
    })).toThrow(/authority/);
  });

  it('keys generations by adapter and rejects changed same-generation context', async () => {
    const store = createFakeRuntimeStore();
    const first = new FakeRuntimeAdapter({ adapterId: 'fake-a', store, clock: { now: () => NOW } });
    const second = new FakeRuntimeAdapter({ adapterId: 'fake-b', store, clock: { now: () => NOW } });
    const handle = await start(first, context('fake-a'));
    expect((await start(second, context('fake-b'))).adapterId).toBe('fake-b');
    expect(await start(first, context('fake-a'))).toEqual(handle);
    await expect(start(first, context('fake-a', { executionPlanHash: SHA_B }))).rejects.toThrow(/changed its canonical request/);
  });

  it('persists effect and acknowledgement and rejects changed effectId payload', async () => {
    const store = createFakeRuntimeStore();
    const adapter = new FakeRuntimeAdapter({ store, clock: { now: () => NOW } });
    const handle = await start(adapter, context('fake-runtime'));
    const original = effect(handle);
    const acknowledgement = await adapter.applyEffect('effect-op-1', handle, original, FENCE);
    expect([...store.effectRecords.values()][0]).toEqual(expect.objectContaining({ effect: original, queueReceipt: acknowledgement }));
    await expect(adapter.applyEffect('effect-op-1', handle, { ...original, instruction: 'changed payload' }, FENCE)).rejects.toThrow(/changed/);
  });

  it('scopes equal effect IDs to the complete dispatch attempt identity', async () => {
    const adapter = new FakeRuntimeAdapter({ clock: { now: () => NOW } });
    const first = await start(adapter, context('fake-runtime'));
    expect((await adapter.applyEffect('effect-op-first', first, effect(first), FENCE)).status).toBe('applied');
    await adapter.cancel('cancel-op-first', first, 'advance generation', FENCE);
    const second = await start(adapter, context('fake-runtime', {
      dispatchId: 'dispatch-2',
      dispatchGeneration: 2,
    }));
    expect((await adapter.applyEffect('effect-op-second', second, effect(second), FENCE)).status).toBe('applied');
  });
  it('validates exact supervisor fences and persists monotonic ownership across reconstruction', async () => {
    expect(validateSupervisorFence(FENCE)).toEqual(FENCE);
    expect(() => validateSupervisorFence({ ...FENCE, extra: true })).toThrow(/not part of this schema/);
    expect(() => validateSupervisorFence({ ownerToken: '', generation: 1 })).toThrow(/non-empty/);
    expect(() => validateSupervisorFence({ ownerToken: 'supervisor-a', generation: 0 })).toThrow(/>= 1/);

    const store = createFakeRuntimeStore();
    const first = new FakeRuntimeAdapter({ store, clock: { now: () => NOW } });
    const handle = await start(first, context('fake-runtime'));
    await first.observe(handle, { ownerToken: 'supervisor-a', generation: 2 });
    await expect(first.cancel('cancel-stale', handle, 'stale owner', FENCE))
      .rejects.toMatchObject({ code: 'stale_generation' });
    await expect(first.applyEffect('effect-conflict', handle, effect(handle), {
      ownerToken: 'supervisor-b',
      generation: 2,
    })).rejects.toMatchObject({ code: 'stale_generation' });

    const restarted = new FakeRuntimeAdapter({ store, clock: { now: () => NOW } });
    await expect(restarted.observe(handle, FENCE)).rejects.toMatchObject({ code: 'stale_generation' });
    await expect(restarted.observe(handle, {
      ownerToken: 'supervisor-b',
      generation: 2,
    })).rejects.toMatchObject({ code: 'stale_generation' });
    await expect(restarted.observe(handle, {
      ownerToken: 'supervisor-b',
      generation: 3,
    })).resolves.toMatchObject({ handleId: handle.handleId });
    await expect(restarted.start({
      ...runtimeStartRequest(context('fake-runtime'), 'null-fence-start'),
      fence: {
        ...runtimeStartRequest(context('fake-runtime')).fence,
        supervisorFence: null,
      },
    })).rejects.toMatchObject({ code: 'stale_generation' });
  });


  it('rejects a capability ID the adapter did not declare', async () => {
    const adapter = new FakeRuntimeAdapter({ clock: { now: () => NOW } });
    await expect(start(adapter, context('fake-runtime', {
      adapterCapability: { adapterId: 'fake-runtime', capabilityId: 'forged-capability' },
    }))).rejects.toMatchObject({ code: 'capability_unsupported' });
  });

  it('reports next-start support only for durable queueing and applies only after exact later context binding', async () => {
    const unsupported = new FakeRuntimeAdapter({
      store: createFakeRuntimeStore({ supportsDurableNextStartQueue: false }), clock: { now: () => NOW },
    });
    const unsupportedHandle = await start(unsupported, context('fake-runtime'));
    expect(unsupported.capabilities.nextStartInstructions).toBe(false);
    expect((await unsupported.applyEffect(
      'effect-unsupported',
      unsupportedHandle,
      effect(unsupportedHandle, { delivery: 'next_start' }),
      FENCE,
    )).status)
      .toBe('capability_unsupported');

    const store = createFakeRuntimeStore();
    const adapter = new FakeRuntimeAdapter({ store, clock: { now: () => NOW } });
    const first = await start(adapter, context('fake-runtime'));
    const queued = effect(first, { effectId: 'next-1', delivery: 'next_start', instruction: 'bind me' });
    const acceptance = await adapter.applyEffect('effect-next-1', first, queued, FENCE);
    await adapter.cancel('cancel-next-1', first, 'generation fence', FENCE);
    await start(adapter, context('fake-runtime', {
      dispatchId: 'dispatch-2', dispatchGeneration: 2, acknowledgedNextStartInstructions: ['next-1'],
    }));
    expect(acceptance.status).toBe('queued');
    expect([...store.effectRecords.values()][0]?.queueReceipt?.status).toBe('queued');
    expect([...store.effectRecords.values()][0]?.appliedReceipt?.status).toBe('applied');
    expect((await adapter.lookupEffectReceipt('effect-next-1', FENCE))?.status).toBe('applied');
    expect([...store.effectRecords.values()][0]?.consumedByContextDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('preserves deterministic terminal injection', async () => {
    const adapter = new FakeRuntimeAdapter({ clock: { now: () => NOW } });
    const handle = await start(adapter, context('fake-runtime'));
    expect(adapter.injectTerminalResult(handle, terminal(handle))).toEqual(terminal(handle));
    expect(validateRuntimeTerminalResult(terminal(handle)).status).toBe('succeeded');
  });
  it('rejects terminal success without exact exit and cleanup proof', async () => {
    const adapter = new FakeRuntimeAdapter({ clock: { now: () => NOW } });
    const handle = await start(adapter, context('fake-runtime'));
    const valid = terminal(handle);
    const legacyWithoutCleanupProof: Partial<RuntimeTerminalResult> = { ...valid };
    delete legacyWithoutCleanupProof.cleanupConfirmed;
    expect(() => validateRuntimeTerminalResult(legacyWithoutCleanupProof)).toThrow(/is required/);
    expect(() => validateRuntimeTerminalResult({ ...valid, exitCode: 9 })).toThrow(/matrix/);
    expect(() => validateRuntimeTerminalResult({ ...valid, cleanupConfirmed: false })).toThrow(/cleanup_failed/);
    expect(() => validateRuntimeTerminalResult({ ...valid, leaked: true })).toThrow(/cleanup_failed/);
    expect(() => validateRuntimeTerminalResult({ ...valid, attemptedSignals: ['SIGKILL'] })).toThrow(/matrix|SIGTERM/);
    expect(() => validateRuntimeTerminalResult({ ...valid, exitCode: 0, signal: 'SIGTERM', observedSignal: 'SIGTERM' }))
      .toThrow(/mutually exclusive/);
    expect(() => validateRuntimeTerminalResult({ ...valid, status: 'failed', terminationCause: 'exited' }))
      .toThrow(/matrix/);
    expect(() => validateRuntimeTerminalResult({ ...valid, status: 'timed_out', terminationCause: 'cancellation' }))
      .toThrow(/matrix/);
  });

  it('durably recovers the exact start receipt and rejects operation or fence drift', async () => {
    const store = createFakeRuntimeStore();
    const adapter = new FakeRuntimeAdapter({ store, clock: { now: () => NOW } });
    const request = runtimeStartRequest(context('fake-runtime'), 'logical-operation-1');
    expect(await adapter.inspectStart(startInspectionRequest(adapter, request.operationKey))).toEqual({
      kind: 'runtime-start-absence-proof',
      operationKey: request.operationKey,
      adapterIdentity: adapter.getCompositionIdentity(),
      currentFence: FENCE,
      inspectedAt: NOW,
    });
    await expect(adapter.inspectStart({
      ...startInspectionRequest(adapter, request.operationKey),
      adapterIdentity: {
        ...adapter.getCompositionIdentity(),
        adapterAuthorityId: 'fake-runtime:foreign-authority',
      },
    })).rejects.toThrow(/foreign adapter composition identity/);
    const receipt = await adapter.start(request);
    expect(await adapter.start(request)).toEqual(receipt);
    expect(store.executions.size).toBe(1);
    await expect(adapter.start({ ...request, operationKey: 'changed-operation' }))
      .rejects.toThrow(/operation key or fence/);
    await expect(adapter.start({
      ...request,
      fence: { ...request.fence, factsSourceRevision: request.fence.factsSourceRevision + 1 },
    })).rejects.toThrow(/does not match/);
    expect(await adapter.inspectStart(startInspectionRequest(adapter, request.operationKey))).toMatchObject({
      kind: 'runtime-started-inspection',
      operationKey: request.operationKey,
      adapterIdentity: adapter.getCompositionIdentity(),
      currentFence: FENCE,
      receipt,
    });
    await expect(adapter.inspectStart({
      ...startInspectionRequest(adapter, request.operationKey),
      currentFence: { ownerToken: 'conflicting-owner', generation: FENCE.generation },
    })).rejects.toMatchObject({ code: 'stale_generation' });
  });
  it('rejects a started inspection whose receipt completes after the inspection', async () => {
    const adapter = new FakeRuntimeAdapter({ clock: { now: () => NOW } });
    const request = runtimeStartRequest(context('fake-runtime'), 'future-completion-inspection');
    const receipt = await adapter.start(request);
    const inspectionRequest = startInspectionRequest(adapter, request.operationKey);
    expect(() => validateRuntimeStartInspection({
      kind: 'runtime-started-inspection',
      operationKey: request.operationKey,
      adapterIdentity: adapter.getCompositionIdentity(),
      currentFence: FENCE,
      inspectedAt: NOW,
      receipt: {
        ...receipt,
        completedAt: new Date(Date.parse(NOW) + 1).toISOString(),
      },
    }, inspectionRequest)).toThrow(/completedAt|inspection/);
  });

  it('rejects an orphan checksummed fake start receipt during hydration', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-fake-orphan-'));
    const durableStorePath = path.join(directory, 'fake.json');
    const adapter = new FakeRuntimeAdapter({ durableStorePath, clock: { now: () => NOW } });
    await adapter.start(runtimeStartRequest(context('fake-runtime'), 'orphan-start'));

    const snapshot = JSON.parse(fs.readFileSync(durableStorePath, 'utf8')) as Record<string, unknown>;
    snapshot.executions = [];
    const { checksum: _checksum, ...base } = snapshot;
    snapshot.checksum = createHash('sha256').update(JSON.stringify(base), 'utf8').digest('hex');
    fs.writeFileSync(durableStorePath, `${JSON.stringify(snapshot)}\n`, 'utf8');

    expect(() => createFakeRuntimeStore({ durableStorePath }))
      .toThrow(/orphan|exactly one matching execution/);
  });

  it('hydrates complete fake authority from a fresh store object and recovers under a newer owner fence', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-fake-reopen-'));
    const durableStorePath = path.join(directory, 'fake.json');
    const first = new FakeRuntimeAdapter({ durableStorePath, clock: { now: () => NOW } });
    const request = runtimeStartRequest(context('fake-runtime'), 'reopen-start');
    const startReceipt = await first.start(request);
    const applied = await first.applyEffect('reopen-effect', startReceipt.handle, effect(startReceipt.handle), FENCE);
    const cancelled = await first.cancel('reopen-cancel', startReceipt.handle, 'durable cancellation', FENCE);

    const reopenedStore = createFakeRuntimeStore({ durableStorePath });
    const reopened = new FakeRuntimeAdapter({ store: reopenedStore, clock: { now: () => NOW } });
    const recoveryFence = { ownerToken: 'supervisor-b', generation: 2 };
    expect(await reopened.inspectStart(
      startInspectionRequest(reopened, 'reopen-start', recoveryFence),
    )).toMatchObject({
      kind: 'runtime-started-inspection',
      operationKey: 'reopen-start',
      adapterIdentity: reopened.getCompositionIdentity(),
      currentFence: recoveryFence,
      receipt: startReceipt,
    });
    expect(await reopened.lookupEffectReceipt('reopen-effect', recoveryFence)).toEqual(applied);
    expect(await reopened.lookupCancellationReceipt('reopen-cancel', recoveryFence)).toEqual(cancelled);
    expect((await reopened.observe(startReceipt.handle, recoveryFence)).state).toBe('cancelled');
    expect(reopenedStore.nextHandleNumber).toBe(2);
  });

  it('compares repository, worktree, and start-time handle identity fields', async () => {
    const adapter = new FakeRuntimeAdapter({ clock: { now: () => NOW } });
    const handle = await start(adapter, context('fake-runtime'));
    for (const forged of [
      { ...handle, repositoryId: 'forged-repository' },
      { ...handle, worktreeId: 'forged-worktree' },
      { ...handle, startedAt: '2026-07-14T12:00:01.000Z' },
    ]) {
      await expect(adapter.observe(forged, FENCE)).rejects.toMatchObject({ code: 'invalid_runtime_contract' });
    }
  });
});

describe('LocalProcessRuntimeAdapter hardened production boundary', () => {
  it('advances observation identity independently from verified heartbeat progress', async () => {
    let now = NOW;
    const fixture = localHarness({ now: () => now });
    const handle = await start(fixture.adapter, context('local-process'));
    const first = await fixture.adapter.observe(handle, FENCE);
    now = new Date(Date.parse(now) + 1000).toISOString();
    const second = await fixture.adapter.observe(handle, FENCE);
    expect(second.sequence).toBeGreaterThan(first.sequence);
    expect(second.heartbeatAt).toBeNull();
    await fixture.adapter.cancel('observation-finish', handle, 'done', FENCE);
  });

  it('rejects construction without mandatory restart containment authority', () => {
    expect(() => localHarness({ omitRestartReconciler: true }))
      .toThrow(/requires an exact inspect-then-reap restart containment reconciler/);
  });

  it('serializes, reloads, and never relaunches a durable adapter fence', async () => {
    const store = durableLocalStore();
    const first = localHarness({ store });
    const handle = await start(first.adapter, context('local-process'));
    expect(store.executions.size).toBe(1);
    await expect(start(first.adapter, context('local-process', { executionPlanHash: SHA_B }), 'changed-context-replay'))
      .rejects.toThrow(/changed the canonical DispatchContext/);
    const reloaded = createLocalExecutionStore(store.filePath);
    const restarted = localHarness({ store: reloaded, reconcile: 'unknown' });
    expect(await start(restarted.adapter, context('local-process'))).toEqual(handle);
    await expect(start(restarted.adapter, context('local-process', { dispatchId: 'dispatch-2', dispatchGeneration: 2 })))
      .rejects.toThrow(/not confirmed reaped/);
    expect(first.requests).toHaveLength(1);
    expect(restarted.requests).toHaveLength(0);
  });

  it('records exact reaping of a started execution without inventing its lost terminal result', async () => {
    const store = durableLocalStore();
    const first = localHarness({ store });
    const handle = await start(first.adapter, context('local-process'));
    const restarted = localHarness({ store: createLocalExecutionStore(store.filePath), reconcile: 'reaped' });
    expect(await restarted.adapter.observe(handle, FENCE)).toMatchObject({
      state: 'terminal', terminalResult: { status: 'failed', terminationCause: 'reconciliation',
        cleanupConfirmed: true, leaked: false, processStartedAt: null },
    });
    expect(restarted.requests).toHaveLength(0);
  });

  it('durably replays local effect and cancellation operations without repeating side effects', async () => {
    const store = durableLocalStore();
    const first = localHarness({ store });
    const handle = await start(first.adapter, context('local-process'));
    const effectReceipt = await first.adapter.applyEffect('local-effect-op', handle, effect(handle), FENCE);
    const cancelReceipt = await first.adapter.cancel('local-cancel-op', handle, 'stop once', FENCE);
    const recoveryFence = { ownerToken: 'supervisor-b', generation: 2 };
    const restarted = localHarness({ store: createLocalExecutionStore(store.filePath) });
    expect(await restarted.adapter.lookupEffectReceipt('local-effect-op', recoveryFence)).toEqual(effectReceipt);
    expect(await restarted.adapter.lookupCancellationReceipt('local-cancel-op', recoveryFence)).toEqual(cancelReceipt);
    await expect(restarted.adapter.applyEffect(
      'local-effect-op',
      handle,
      effect(handle, { instruction: 'changed bytes' }),
      recoveryFence,
    )).rejects.toThrow(/changed its canonical request/);
    await expect(restarted.adapter.cancel('local-cancel-op', handle, 'changed reason', recoveryFence))
      .rejects.toThrow(/changed its canonical request/);
    expect(restarted.requests).toHaveLength(0);
  });

  it('delivers exact next-start instructions and applies only the exact consumer acknowledgement', async () => {
    const store = durableLocalStore();
    const first = localHarness({ store });
    const handle = await start(first.adapter, context('local-process'));
    const instruction = effect(handle, { delivery: 'next_start' });
    const queued = await first.adapter.applyEffect('next-start-op', handle, instruction, FENCE);
    expect(queued.status).toBe('queued');
    expect(first.adapter.capabilities.nextStartInstructions).toBe(true);
    expect(await first.adapter.lookupEffectReceipt('next-start-op', FENCE)).toEqual(queued);
    await first.adapter.cancel('next-start-cancel', handle, 'restart with instruction', FENCE);
    const restarted = localHarness({ store: createLocalExecutionStore(store.filePath) });
    const nextContext = context('local-process', {
      dispatchId: 'dispatch-2', dispatchGeneration: 2,
      acknowledgedNextStartInstructions: [instruction.effectId],
    });
    const nextHandle = await start(restarted.adapter, nextContext);
    const inputPath = restarted.requests[0]?.env.ZIGRIX_DISPATCH_CONTEXT_PATH;
    expect(typeof inputPath).toBe('string');
    const input = JSON.parse(fs.readFileSync(inputPath!, 'utf8'));
    expect(input.context).toEqual(nextContext);
    expect(input.instructions).toEqual([{ effectId: instruction.effectId, instruction: 'continue deterministically' }]);
    expect((fs.statSync(inputPath!).mode & 0o222)).toBe(0);
    expect(await restarted.adapter.lookupEffectReceipt('next-start-op', FENCE)).toEqual(queued);
    const acknowledgementPath = restarted.requests[0]!.env.ZIGRIX_DISPATCH_ACK_PATH!;
    fs.writeFileSync(acknowledgementPath, '{}');
    await expect(restarted.adapter.lookupEffectReceipt('next-start-op', FENCE)).rejects.toThrow(/immutable input bytes/);
    fs.copyFileSync(inputPath!, acknowledgementPath);
    expect(await restarted.adapter.lookupEffectReceipt('next-start-op', FENCE)).toEqual({ ...queued, status: 'applied' });
    await restarted.adapter.cancel('finish-next-start', nextHandle, 'done', FENCE);
    const recovered = localHarness({ store: createLocalExecutionStore(store.filePath) });
    expect((await recovered.adapter.lookupEffectReceipt('next-start-op', FENCE))?.status).toBe('applied');
    expect(recovered.requests).toHaveLength(0);
  });

  it('keeps a next-start receipt queued while broker launch is pending and rejects an unbound instruction', async () => {
    const store = durableLocalStore();
    const first = localHarness({ store });
    const handle = await start(first.adapter, context('local-process'));
    const instruction = effect(handle, { delivery: 'next_start' });
    const queued = await first.adapter.applyEffect('pending-next-start', handle, instruction, FENCE);
    await first.adapter.cancel('pending-next-cancel', handle, 'restart', FENCE);
    const events = new EventEmitter();
    const release = Promise.withResolvers<void>();
    const ready = once(events, 'broker-ready', { signal: AbortSignal.timeout(5000) });
    const runner = vi.fn(async (request: OneShotProcessRequest) => {
      await request.onBrokerReady?.(BROKER_AUTHORITY);
      events.emit('broker-ready');
      await release.promise;
      request.onSpawn?.(PROCESS_IDENTITY);
      return new Promise<OneShotProcessResult>((resolve) => {
        request.signal?.addEventListener('abort', () => resolve(cancelledResult(request)), { once: true });
      });
    });
    const restarted = localHarness({ store: createLocalExecutionStore(store.filePath), runner });
    const next = context('local-process', { dispatchId: 'dispatch-2', dispatchGeneration: 2,
      acknowledgedNextStartInstructions: ['unknown-instruction'] });
    await expect(start(restarted.adapter, next)).rejects.toThrow(/exact durable consumer binding/);
    expect(runner).not.toHaveBeenCalled();
    const starting = start(restarted.adapter, { ...next, acknowledgedNextStartInstructions: [instruction.effectId] });
    await ready;
    expect(await restarted.adapter.lookupEffectReceipt('pending-next-start', FENCE)).toEqual(queued);
    release.resolve();
    const nextHandle = await starting;
    expect(await restarted.adapter.lookupEffectReceipt('pending-next-start', FENCE)).toEqual(queued);
    const request = runner.mock.calls[0]![0];
    fs.copyFileSync(request.env.ZIGRIX_DISPATCH_CONTEXT_PATH!, request.env.ZIGRIX_DISPATCH_ACK_PATH!);
    expect((await restarted.adapter.lookupEffectReceipt('pending-next-start', FENCE))?.status).toBe('applied');
    await restarted.adapter.cancel('pending-next-finish', nextHandle, 'done', FENCE);
  });

  it('atomically rejects a stale same-key reservation before a second runner starts', async () => {
    const store = durableLocalStore();
    const launches: OneShotProcessRequest[] = [];
    const operationKey = 'concurrent-different-request';
    const secondRequest = runtimeStartRequest(context('local-process', {
      dispatchId: 'dispatch-2',
      dispatchGeneration: 2,
    }), operationKey);
    const second = localHarness({
      store: createLocalExecutionStore(store.filePath),
      runner: async (request) => {
        launches.push(request);
        return new Promise<OneShotProcessResult>(() => undefined);
      },
    });
    let verificationCount = 0;
    const first = localHarness({
      store,
      verifyWorktree: () => {
        verificationCount += 1;
        if (verificationCount === 2) void second.adapter.start(secondRequest);
        return witness();
      },
      runner: async (request) => {
        launches.push(request);
        return new Promise<OneShotProcessResult>(() => undefined);
      },
    });
    const firstRequest = runtimeStartRequest(context('local-process'), operationKey);

    await expect(first.adapter.start(firstRequest))
      .rejects.toThrow(/changed its canonical request during durable reservation/);
    expect(launches).toHaveLength(1);
    expect(createLocalExecutionStore(store.filePath).executions.size).toBe(1);
  });
  it('rejects a null-fenced start when durable authority advances before reservation', async () => {
    const store = durableLocalStore();
    const launches: OneShotProcessRequest[] = [];
    let verificationCount = 0;
    const fixture = localHarness({
      store,
      verifyWorktree: () => {
        verificationCount += 1;
        if (verificationCount === 2) store.acceptSupervisorFence('local-process', FENCE);
        return witness();
      },
      runner: async (request) => {
        launches.push(request);
        return new Promise<OneShotProcessResult>(() => undefined);
      },
    });
    const request = runtimeStartRequest(context('local-process'), 'null-fence-race');
    const unfencedRequest: RuntimeStartRequest = {
      ...request,
      fence: { ...request.fence, supervisorFence: null },
    };

    await expect(fixture.adapter.start(unfencedRequest))
      .rejects.toMatchObject({ code: 'stale_generation' });
    expect(launches).toHaveLength(0);
    expect(createLocalExecutionStore(store.filePath).executions.size).toBe(0);
  });
  it('recovers the last checksummed receipt after a torn journal append', async () => {
    const store = durableLocalStore();
    const fixture = localHarness({ store });
    const request = runtimeStartRequest(context('local-process'), 'torn-journal-start');
    expect(await fixture.adapter.inspectStart(
      startInspectionRequest(fixture.adapter, request.operationKey),
    )).toEqual({
      kind: 'runtime-start-absence-proof',
      operationKey: request.operationKey,
      adapterIdentity: fixture.adapter.getCompositionIdentity(),
      currentFence: FENCE,
      inspectedAt: NOW,
    });
    const receipt = await fixture.adapter.start(request);
    fs.appendFileSync(store.filePath, '{"version":5,"sequence":');
    const recovered = createLocalExecutionStore(store.filePath);
    const restarted = localHarness({ store: recovered, reconcile: 'unknown' });
    expect(await restarted.adapter.inspectStart(
      startInspectionRequest(restarted.adapter, request.operationKey),
    )).toMatchObject({
      kind: 'runtime-started-inspection',
      receipt,
    });
    expect(await restarted.adapter.start(request)).toEqual(receipt);
    expect(restarted.requests).toHaveLength(0);
  });

  it('rejects a checksummed but older valid journal prefix behind the monotonic head', async () => {
    const store = durableLocalStore();
    const oldPrefix = fs.readFileSync(store.filePath);
    const fixture = localHarness({ store });
    await fixture.adapter.start(runtimeStartRequest(context('local-process'), 'rollback-start'));
    fs.writeFileSync(store.filePath, oldPrefix);
    expect(() => createLocalExecutionStore(store.filePath)).toThrow(/older than|divergent/);
  });

  it('persists supervisor fencing across local store reload', async () => {
    const store = durableLocalStore();
    const first = localHarness({ store });
    const handle = await start(first.adapter, context('local-process'));
    await first.adapter.observe(handle, { ownerToken: 'supervisor-a', generation: 2 });

    const reloaded = createLocalExecutionStore(store.filePath);
    const restarted = localHarness({ store: reloaded, reconcile: 'unknown' });
    await expect(restarted.adapter.observe(handle, FENCE)).rejects.toMatchObject({ code: 'stale_generation' });
    await expect(restarted.adapter.observe(handle, {
      ownerToken: 'supervisor-b',
      generation: 2,
    })).rejects.toMatchObject({ code: 'stale_generation' });
    await expect(restarted.adapter.observe(handle, {
      ownerToken: 'supervisor-b',
      generation: 3,
    })).resolves.toMatchObject({ handleId: handle.handleId, state: 'leaked' });
    expect(createLocalExecutionStore(store.filePath).supervisorFences.get('local-process'))
      .toEqual({ ownerToken: 'supervisor-b', generation: 3 });
  });

  it('fails cleanup-closed when a runner rejects without authenticated no-start evidence', async () => {
    const store = durableLocalStore();
    const fixture = localHarness({ store, runner: async () => { throw new Error('runner rejected request'); } });
    await expect(start(fixture.adapter, context('local-process'))).rejects.toThrow(/runner rejected request/);
    const record = [...createLocalExecutionStore(store.filePath).executions.values()][0]!;
    expect(record).toMatchObject({
      state: 'cleanup_blocked',
      cleanupConfirmed: false,
      startReceipt: null,
      processIdentity: null,
      result: {
        status: 'cleanup_failed',
        cleanupConfirmed: false,
        leaked: true,
        processStartedAt: null,
      },
    });
    expect(record.result?.stderr).toContain('runner rejected request');
    expect(Buffer.byteLength(record.result?.stderr ?? '')).toBeLessThanOrEqual(65_536);
  });

  it('does not replay a durable reservation that crashed before the target-started boundary', async () => {
    const store = durableLocalStore();
    const first = localHarness({
      store,
      runner: async () => new Promise<OneShotProcessResult>(() => undefined),
    });
    const request = runtimeStartRequest(context('local-process'), 'reserved-before-start');
    void first.adapter.start(request);
    await Promise.resolve();
    await expect(first.adapter.inspectStart(
      startInspectionRequest(first.adapter, request.operationKey),
    )).rejects.toThrow(/no exact started or absent proof/);

    const restarted = localHarness({ store: createLocalExecutionStore(store.filePath), reconcile: 'unknown' });
    await expect(restarted.adapter.start(request)).rejects.toThrow(/did not reach the authenticated target-started boundary/);
    expect(restarted.requests).toHaveLength(0);
    expect([...createLocalExecutionStore(store.filePath).executions.values()][0]).toMatchObject({
      state: 'cleanup_blocked',
      startReceipt: null,
      processIdentity: null,
      cleanupConfirmed: false,
    });
  });

  it('persists broker containment authority before target start and reaps it after restart', async () => {
    const store = durableLocalStore();
    const fixture = localHarness({
      store,
      runner: async (request) => {
        await request.onBrokerReady?.(BROKER_AUTHORITY);
        expect([...createLocalExecutionStore(store.filePath).executions.values()][0]).toMatchObject({
          state: 'broker_ready',
          brokerAuthority: BROKER_AUTHORITY,
          processIdentity: null,
          startReceipt: null,
        });
        throw new Error('simulated crash after durable broker readiness');
      },
    });
    await expect(start(fixture.adapter, context('local-process'), 'broker-ready-crash'))
      .rejects.toThrow(/simulated crash/);
    const crashed = [...createLocalExecutionStore(store.filePath).executions.values()][0]!;
    expect(crashed).toMatchObject({
      state: 'cleanup_blocked',
      brokerAuthority: BROKER_AUTHORITY,
      processIdentity: null,
      startReceipt: null,
    });

    const restarted = localHarness({ store: createLocalExecutionStore(store.filePath), reconcile: 'reaped' });
    expect([...createLocalExecutionStore(store.filePath).executions.values()][0]).toMatchObject({
      state: 'terminal',
      brokerAuthority: BROKER_AUTHORITY,
      reapEvidence: REAP_EVIDENCE,
      cleanupConfirmed: true,
    });
    await expect(restarted.adapter.observe(crashed.handle, FENCE)).resolves.toMatchObject({
      state: 'terminal',
      terminalResult: { status: 'failed', terminationCause: 'reconciliation', cleanupConfirmed: true },
    });
    expect([...createLocalExecutionStore(store.filePath).executions.values()][0]).toMatchObject({
      state: 'terminal',
      brokerAuthority: BROKER_AUTHORITY,
      processIdentity: null,
      reapEvidence: REAP_EVIDENCE,
      cleanupConfirmed: true,
    });
  });
  it('never authorizes restart signaling when exact process or containment identity mismatches', async () => {
    for (const mismatchedAuthority of [
      {
        ...BROKER_AUTHORITY,
        processIdentity: { ...PROCESS_IDENTITY, pid: PROCESS_IDENTITY.pid + 1 },
      },
      {
        ...BROKER_AUTHORITY,
        processIdentity: { ...PROCESS_IDENTITY, pgid: PROCESS_IDENTITY.pgid + 1 },
      },
      {
        ...BROKER_AUTHORITY,
        processIdentity: { ...PROCESS_IDENTITY, startToken: 'another-boot-or-process' },
      },
      { ...BROKER_AUTHORITY, containmentId: 'another-containment' },
    ] as const) {
      const store = durableLocalStore();
      const first = localHarness({ store });
      const handle = await start(first.adapter, context('local-process'));
      const reap = vi.fn((authority: OneShotBrokerAuthority) => ({
        status: 'unknown' as const,
        brokerAuthority: authority,
        observedAt: NOW,
        reapEvidence: null,
      }));
      const inspect = vi.fn(() => ({
        status: 'matching' as const,
        brokerAuthority: mismatchedAuthority,
        observedAt: NOW,
      }));

      localHarness({
        store: createLocalExecutionStore(store.filePath),
        restartReconciler: { inspect, reap },
      });

      expect(inspect).toHaveBeenCalledWith(BROKER_AUTHORITY);
      expect(reap).not.toHaveBeenCalled();
      expect([...createLocalExecutionStore(store.filePath).executions.values()][0]).toMatchObject({
        handle,
        state: 'cleanup_blocked',
        cleanupConfirmed: false,
      });
    }
  });
  it('accepts exact authenticated timed-out no-start and reaped evidence', async () => {
    const store = durableLocalStore();
    const timeoutNoStartEvidence = Object.freeze({
      ...PRESTART_NO_START_EVIDENCE,
      reason: 'cancelled_before_launch' as const,
    });
    const fixture = localHarness({
      store,
      runner: async (request) => {
        await request.onBrokerReady?.(PRESTART_BROKER_AUTHORITY);
        return {
          ...cancelledResult(request),
          status: 'timed_out',
          signal: null,
          observedSignal: null,
          terminationSignals: [],
          signalAttempts: [],
          processIdentity: PROCESS_IDENTITY,
          reapEvidence: PRESTART_REAP_EVIDENCE,
          targetStarted: false,
          noStartEvidence: timeoutNoStartEvidence,
        };
      },
    });
    await expect(start(fixture.adapter, context('local-process'), 'timed-out-before-start'))
      .rejects.toThrow(/authenticated no-start evidence/);
    expect([...createLocalExecutionStore(store.filePath).executions.values()][0]).toMatchObject({
      state: 'terminal',
      brokerAuthority: PRESTART_BROKER_AUTHORITY,
      processIdentity: null,
      startReceipt: null,
      cleanupConfirmed: true,
      rawResult: {
        status: 'timed_out',
        targetStarted: false,
        noStartEvidence: timeoutNoStartEvidence,
        reapEvidence: PRESTART_REAP_EVIDENCE,
      },
      result: {
        status: 'failed',
        terminationCause: 'spawn_error',
        processStartedAt: null,
      },
    });
  });

  it('closes both launch descriptors exactly once when reservation persistence fails', async () => {
    const store = durableLocalStore();
    const close = vi.spyOn(fs, 'closeSync');
    vi.spyOn(store, 'put').mockImplementationOnce(() => {
      close.mockClear();
      throw new Error('reservation persistence failed');
    });
    const fixture = localHarness({ store });
    await expect(start(fixture.adapter, context('local-process'), 'put-failure'))
      .rejects.toThrow(/reservation persistence failed/);
    expect(close).toHaveBeenCalledTimes(2);
    expect(new Set(close.mock.calls.map(([descriptor]) => descriptor)).size).toBe(2);
    close.mockRestore();
  });

  it('durably preserves authenticated ready-to-reaped pre-start rejection without a start receipt', async () => {
    const store = durableLocalStore();
    const fixture = localHarness({
      store,
      runner: async (request) => {
        await request.onBrokerReady?.(PRESTART_BROKER_AUTHORITY);
        return {
          ...cancelledResult(request),
          status: 'spawn_error',
          signal: null,
          observedSignal: null,
          terminationSignals: [],
          signalAttempts: [],
          processIdentity: PROCESS_IDENTITY,
          reapEvidence: PRESTART_REAP_EVIDENCE,
          targetStarted: false,
          noStartEvidence: PRESTART_NO_START_EVIDENCE,
        };
      },
    });
    await expect(start(fixture.adapter, context('local-process'), 'exact-prestart-rejection'))
      .rejects.toThrow(/authenticated no-start evidence/);
    const record = [...createLocalExecutionStore(store.filePath).executions.values()][0]!;
    expect(record).toMatchObject({
      state: 'terminal',
      cleanupConfirmed: true,
      processIdentity: null,
      reapEvidence: null,
      startReceipt: null,
      rawResult: {
        targetStarted: false,
        noStartEvidence: PRESTART_NO_START_EVIDENCE,
        reapEvidence: PRESTART_REAP_EVIDENCE,
      },
      result: {
        status: 'failed',
        terminationCause: 'spawn_error',
        cleanupConfirmed: true,
        processStartedAt: null,
      },
    });
    await expect(fixture.adapter.inspectStart(
      startInspectionRequest(fixture.adapter, 'exact-prestart-rejection'),
    )).rejects.toThrow(/no exact started or absent proof/);
  });

  it('recovers stale locks after owner death or exact PID birth-identity reuse', () => {
    for (const [pid, processBirthToken] of [
      [2_147_483_647, STALE_PROCESS_BIRTH_TOKEN],
      [process.pid, STALE_PROCESS_BIRTH_TOKEN],
    ] as const) {
      const store = durableLocalStore();
      const lockPath = `${store.filePath}.lock`;
      fs.writeFileSync(lockPath, `${JSON.stringify({
        version: 3,
        pid,
        processBirthToken,
        ownerToken: 'stale-owner',
      })}\n`, { mode: 0o600 });
      expect(() => store.acceptSupervisorFence('local-process', FENCE)).not.toThrow();
      expect(fs.existsSync(lockPath)).toBe(false);
    }
  });

  it.skipIf(process.platform !== 'linux')('migrates pre-boot legacy Linux locks without PID-reuse lockout', () => {
    const store = durableLocalStore();
    const lockPath = `${store.filePath}.lock`;
    const processStat = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8');
    const startTicks = processStat.slice(processStat.lastIndexOf(')') + 2).trim().split(/\s+/)[19]!;
    fs.writeFileSync(lockPath, `${JSON.stringify({
      version: 2,
      pid: process.pid,
      processBirthToken: `linux-proc-stat:${startTicks}`,
      ownerToken: 'legacy-pre-boot-owner',
    })}\n`, { mode: 0o600 });
    const preBootStat = fs.lstatSync(lockPath);
    Object.defineProperty(preBootStat, 'ctimeMs', { value: 0 });
    const lstat = vi.spyOn(fs, 'lstatSync').mockReturnValueOnce(preBootStat);

    try {
      expect(() => store.acceptSupervisorFence('local-process', FENCE)).not.toThrow();
      expect(fs.existsSync(lockPath)).toBe(false);
    } finally {
      lstat.mockRestore();
    }
  });

  it.skipIf(process.platform !== 'linux')('fails closed for a live same-boot legacy Linux lock owner', () => {
    const store = durableLocalStore();
    const lockPath = `${store.filePath}.lock`;
    const processStat = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8');
    const startTicks = processStat.slice(processStat.lastIndexOf(')') + 2).trim().split(/\s+/)[19]!;
    fs.writeFileSync(lockPath, `${JSON.stringify({
      version: 2,
      pid: process.pid,
      processBirthToken: `linux-proc-stat:${startTicks}`,
      ownerToken: 'legacy-live-owner',
    })}\n`, { mode: 0o600 });

    expect(() => store.acceptSupervisorFence('local-process', FENCE)).toThrow(/live exact authority/);
    fs.unlinkSync(lockPath);
  });

  it('persists the startup fence once and the reconciliation result once', async () => {
    const store = durableLocalStore();
    const first = localHarness({ store });
    const handle = await start(first.adapter, context('local-process'), 'single-fence-reconciliation');
    const before = fs.readFileSync(store.filePath, 'utf8').trim().split('\n').length;

    const restarted = localHarness({ store: createLocalExecutionStore(store.filePath), reconcile: 'unknown' });
    await expect(restarted.adapter.observe(handle, { ownerToken: 'supervisor-b', generation: 2 }))
      .resolves.toMatchObject({ state: 'leaked' });
    const after = fs.readFileSync(store.filePath, 'utf8').trim().split('\n').length;
    expect(after - before).toBe(2);
  });

  it('keeps cleanup-blocked evidence byte-idempotent across restarts and audits later exact recovery', async () => {
    const store = durableLocalStore();
    const first = localHarness({
      store,
      runner: async (request) => {
        await request.onBrokerReady?.(BROKER_AUTHORITY);
        request.onSpawn?.(PROCESS_IDENTITY);
        return {
          ...cancelledResult(request),
          status: 'cleanup_failed',
          treeReaped: false,
          leaked: true,
          reapEvidence: null,
        };
      },
    });
    const handle = await start(first.adapter, context('local-process'));
    await Promise.resolve();

    const blockedRecord = [...createLocalExecutionStore(store.filePath).executions.values()][0]!;
    const cleanupRawResultBytes = JSON.stringify(blockedRecord.rawResult);
    expect(blockedRecord.result).toMatchObject({
      status: 'cleanup_failed',
      cleanupConfirmed: false,
      finishedAt: NOW,
    });

    const second = localHarness({
      store: createLocalExecutionStore(store.filePath),
      reconcile: 'unknown',
      now: () => '2026-07-14T12:00:01.000Z',
    });
    expect((await second.adapter.observe(handle, FENCE)).state).toBe('leaked');
    const blockedAfterReconciliation = [...createLocalExecutionStore(store.filePath).executions.values()][0]!;
    const blockedAfterReconciliationBytes = JSON.stringify(blockedAfterReconciliation);
    const cleanupFailureBytes = JSON.stringify(blockedAfterReconciliation.result);
    expect(blockedAfterReconciliation.result?.stderr).toContain('exact cleanup evidence is unknown');

    const third = localHarness({
      store: createLocalExecutionStore(store.filePath),
      reconcile: 'unknown',
      now: () => '2026-07-14T12:00:02.000Z',
    });
    expect((await third.adapter.observe(handle, FENCE)).state).toBe('leaked');
    expect(JSON.stringify([...createLocalExecutionStore(store.filePath).executions.values()][0]))
      .toBe(blockedAfterReconciliationBytes);

    const recovered = localHarness({ store: createLocalExecutionStore(store.filePath), reconcile: 'reaped' });
    expect(await recovered.adapter.observe(handle, FENCE)).toMatchObject({
      state: 'terminal',
      terminalResult: {
        status: 'failed',
        terminationCause: 'reconciliation',
        cleanupConfirmed: true,
        finishedAt: REAP_EVIDENCE.observedAt,
      },
    });
    const recoveredRecord = [...createLocalExecutionStore(store.filePath).executions.values()][0]!;
    expect(JSON.stringify(recoveredRecord.result)).toBe(cleanupFailureBytes);
    expect(JSON.stringify(recoveredRecord.rawResult)).toBe(cleanupRawResultBytes);
    expect(recoveredRecord).toMatchObject({
      state: 'terminal',
      cleanupConfirmed: true,
      reapEvidence: REAP_EVIDENCE,
      sequence: blockedRecord.sequence + 2,
    });

    const recoveredRecordBytes = JSON.stringify(recoveredRecord);
    const fourth = localHarness({
      store: createLocalExecutionStore(store.filePath),
      reconcile: 'unknown',
      now: () => '2026-07-14T12:00:03.000Z',
    });
    expect((await fourth.adapter.observe(handle, FENCE)).state).toBe('terminal');
    expect(JSON.stringify([...createLocalExecutionStore(store.filePath).executions.values()][0]))
      .toBe(recoveredRecordBytes);
    await expect(start(fourth.adapter, context('local-process', {
      dispatchId: 'dispatch-2',
      dispatchGeneration: 2,
    }))).resolves.toMatchObject({ dispatchGeneration: 2 });
  });


  it('blocks a newer generation when cleanup is not confirmed', async () => {
    const fixture = localHarness({
      runner: async (request) => {
        await request.onBrokerReady?.(BROKER_AUTHORITY);
        request.onSpawn?.(PROCESS_IDENTITY);
        return {
          ...cancelledResult(request),
          status: 'cleanup_failed',
          treeReaped: false,
          leaked: true,
          reapEvidence: null,
        };
      },
    });
    await start(fixture.adapter, context('local-process'));
    await Promise.resolve();
    await expect(start(fixture.adapter, context('local-process', {
      dispatchId: 'dispatch-2',
      dispatchGeneration: 2,
    }))).rejects.toThrow(/not confirmed reaped/);
  });

  it('revalidates SHA and inode witness immediately before launch and rejects drift', async () => {
    let calls = 0;
    const fixture = localHarness({ verifyWorktree: () => ++calls === 1 ? witness() : witness({ headSha: SHA_A }) });
    await expect(start(fixture.adapter, context('local-process'))).rejects.toThrow(/snapshot|drift/);
  });

  it('advances heartbeat only after verified-live observation', async () => {
    const unverified = localHarness({ verifyLive: false });
    const first = await start(unverified.adapter, context('local-process'));
    expect(await unverified.adapter.observe(first, FENCE)).toMatchObject({ sequence: 4, heartbeatAt: null });
    await unverified.adapter.cancel('cancel-unverified', first, 'cleanup', FENCE);
    const verified = localHarness({ verifyLive: true });
    const second = await start(verified.adapter, context('local-process'));
    expect(await verified.adapter.observe(second, FENCE)).toMatchObject({ sequence: 4, heartbeatAt: NOW });
    await verified.adapter.cancel('cancel-verified', second, 'cleanup', FENCE);
  });

  it('uses positive profiles and rejects interpreter, Git, env, and symlink escapes', () => {
    expect(() => validateLocalLaunch(profile({ executable: process.execPath }), { profileId: 'echo-worker', args: ['worker'] }))
      .toThrow(/interpreter/);
    expect(() => validateLocalLaunch(profile({ executableKind: 'git' }), { profileId: 'echo-worker', args: ['push', 'origin'] }))
      .toThrow(/Git profile|read-only/);
    expect(() => validateLocalLaunch(profile({ fixedEnv: { PATH: '/tmp/attacker' } }), { profileId: 'echo-worker', args: ['worker'] }))
      .toThrow(/environment key/);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-runtime-profile-'));
    const link = path.join(directory, 'wrapped-executable');
    fs.symlinkSync(ECHO, link);
    expect(() => validateLocalLaunch(profile({ executable: link }), { profileId: 'echo-worker', args: ['worker'] }))
      .toThrow(/symlink/);
  });

  it('rejects an in-place executable content swap even when inode identity is unchanged', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-content-swap-'));
    const executable = path.join(directory, 'worker');
    fs.copyFileSync(ECHO, executable);
    fs.chmodSync(executable, 0o700);
    const bound = profile({ executable });
    expect(validateLocalLaunch(bound, { profileId: 'echo-worker', args: ['worker'] })[0])
      .toBe(fs.realpathSync.native(executable));
    fs.writeFileSync(executable, 'changed executable bytes');
    expect(() => validateLocalLaunch(bound, { profileId: 'echo-worker', args: ['worker'] }))
      .toThrow(/content drifted/);
  });
  it('deep-clones and freezes caller-owned launch profile authority', async () => {
    const allowed = [['worker']];
    const roots = [WORKTREE];
    const fixedEnv = { LANG: 'C' };
    const mutable = profile({
      allowedArgumentVectors: allowed,
      allowedWorktreeRoots: roots,
      fixedEnv,
    });
    const fixture = localHarness({ launchProfile: mutable });
    allowed[0]![0] = 'attacker';
    roots[0] = os.tmpdir();
    fixedEnv.LANG = 'attacker';
    const handle = await start(fixture.adapter, context('local-process'));
    expect(handle.adapterId).toBe('local-process');
    await fixture.adapter.cancel('cancel-frozen-profile', handle, 'cleanup', FENCE);
  });

  it('fails closed on a forged one-shot result identity or launch echo', async () => {
    const fixture = localHarness({
      runner: async (request) => {
        await request.onBrokerReady?.(BROKER_AUTHORITY);
        request.onSpawn?.(PROCESS_IDENTITY);
        return {
          ...cancelledResult(request),
          cwd: os.tmpdir(),
          processIdentity: { ...PROCESS_IDENTITY, startToken: 'forged' },
        };
      },
    });
    const handle = await start(fixture.adapter, context('local-process'));
    await Promise.resolve();
    expect(await fixture.adapter.observe(handle, FENCE)).toMatchObject({
      state: 'leaked',
      terminalResult: { status: 'cleanup_failed', cleanupConfirmed: false, leaked: true },
    });
  });

  it('anchors terminal dispatch time while retaining later process-start evidence', async () => {
    const handleTime = '2026-07-14T11:59:59.000Z';
    const times = [handleTime, handleTime];
    const fixture = localHarness({
      now: () => times.shift() ?? NOW,
      runner: async (request) => {
        await request.onBrokerReady?.(BROKER_AUTHORITY);
        request.onSpawn?.(PROCESS_IDENTITY);
        return cancelledResult(request);
      },
    });
    const handle = await start(fixture.adapter, context('local-process'));
    await Promise.resolve();
    expect(await fixture.adapter.observe(handle, FENCE)).toMatchObject({
      terminalResult: { startedAt: handleTime, processStartedAt: NOW },
    });
  });

  it('rejects invalid process identity and request-specific output overflow cleanup-closed', async () => {
    const invalidStore = durableLocalStore();
    const invalidIdentity = localHarness({
      store: invalidStore,
      runner: async (request) => {
        await request.onBrokerReady?.(BROKER_AUTHORITY);
        request.onSpawn?.({ pid: 0, pgid: 0, startToken: '' });
        return cancelledResult(request);
      },
    });
    await expect(start(invalidIdentity.adapter, context('local-process'))).rejects.toThrow(/positive safe pid/);
    expect([...createLocalExecutionStore(invalidStore.filePath).executions.values()][0]).toMatchObject({
      state: 'cleanup_blocked',
      result: { status: 'cleanup_failed' },
    });

    const overflow = localHarness({
      maxOutputBytes: 8,
      runner: async (request) => {
        await request.onBrokerReady?.(BROKER_AUTHORITY);
        request.onSpawn?.(PROCESS_IDENTITY);
        return { ...cancelledResult(request), stdout: '123456789' };
      },
    });
    const overflowHandle = await start(overflow.adapter, context('local-process'));
    await Promise.resolve();
    expect(await overflow.adapter.observe(overflowHandle, FENCE)).toMatchObject({
      state: 'leaked',
      terminalResult: { status: 'cleanup_failed' },
    });
  });

  it('detects durable store path replacement instead of resetting fences', async () => {
    const store = durableLocalStore();
    const fixture = localHarness({ store });
    await start(fixture.adapter, context('local-process'));
    const replacement = `${store.filePath}.replacement`;
    fs.writeFileSync(replacement, JSON.stringify({
      version: 3,
      storeId: 'forged',
      authority: store.authority,
      executions: [],
      supervisorFences: [],
    }));
    fs.renameSync(replacement, store.filePath);
    expect(() => store.refresh()).toThrow(/replaced/);
  });
});

describe('bounded detached process-tree runner', () => {
  function request(patch: Partial<OneShotProcessRequest> = {}): OneShotProcessRequest {
    return { argv: [ECHO, 'worker'], cwd: WORKTREE, allowedCwds: [WORKTREE], env: {}, envAllowlist: [],
      timeoutMs: 1_000, killGraceMs: 5, ...patch };
  }

  it('rejects a pre-aborted operation before spawn', async () => {
    const controller = new AbortController();
    controller.abort('already cancelled');
    const spawn = vi.fn();
    const runner = createArgvOneShotRunner({ spawn });
    await expect(runner(request({ signal: controller.signal }))).rejects.toThrow(/before launch reservation/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('ignores stdin, strips ambient env, detaches POSIX group, and bounds output with markers', async () => {
    const child = childProcess();
    const spawn = vi.fn(() => child as unknown as ChildProcessWithoutNullStreams);
    const runner = createArgvOneShotRunner({
      spawn,
      identifyProcess: () => PROCESS_IDENTITY,
      confirmProcessTreeReaped: (_child, identity) => ({ ...REAP_EVIDENCE, processIdentity: identity }),
      now: () => new Date(NOW),
      platform: 'darwin',
    });
    const pending = runner(request({ maxOutputBytes: 64 }));
    child.stdout.write('abcdef'.repeat(20));
    child.emit('close', 0, null);
    const result = await pending;
    expect(spawn).toHaveBeenCalledWith(ECHO, ['worker'], expect.objectContaining({
      shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    expect(result).toMatchObject({ status: 'success', stdoutTruncated: true, treeReaped: true });
    expect(result.stdout).toContain('[zigrix:stdout_truncated]');
    expect(result.env).not.toHaveProperty('PATH');
    expect(result.env).toMatchObject({ GIT_CONFIG_NOSYSTEM: '1', GIT_PAGER: 'cat' });
  });
  it('bounds split UTF-8 and stderr without corrupting the truncation tombstone', async () => {
    const child = childProcess();
    const runner = createArgvOneShotRunner({
      spawn: () => child as unknown as ChildProcessWithoutNullStreams,
      identifyProcess: () => PROCESS_IDENTITY,
      confirmProcessTreeReaped: (_child, identity) => ({ ...REAP_EVIDENCE, processIdentity: identity }),
      now: () => new Date(NOW),
    });
    const pending = runner(request({ maxOutputBytes: 64 }));
    const utf8 = Buffer.from('🙂'.repeat(40));
    child.stdout.write(utf8.subarray(0, 3));
    child.stdout.write(utf8.subarray(3));
    child.stderr.write(utf8);
    child.emit('close', 1, null);
    const result = await pending;
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(64);
    expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(64);
    expect(result).toMatchObject({ stdoutTruncated: true, stderrTruncated: true });
    expect(result.stdout).not.toContain('\uFFFD');
    expect(result.stderr).not.toContain('\uFFFD');
  });

  it('preserves only an actual spawn failure as spawn_error', async () => {
    const runner = createArgvOneShotRunner({
      spawn: () => { throw new Error('ENOENT executable'); },
      now: () => new Date(NOW),
    });
    await expect(runner(request())).resolves.toMatchObject({
      status: 'spawn_error',
      stderr: 'ENOENT executable',
      treeReaped: true,
    });
  });

  it('never fabricates SIGKILL completion when the descendant tree cannot be reaped', async () => {
    vi.useFakeTimers();
    try {
      const child = childProcess();
      const signalProcessTree = vi.fn(() => false);
      const runner = createArgvOneShotRunner({
        spawn: () => child as unknown as ChildProcessWithoutNullStreams,
        signalProcessTree,
        identifyProcess: () => PROCESS_IDENTITY,
        confirmProcessTreeReaped: () => null,
        now: () => new Date(NOW),
      });
      const pending = runner(request({ timeoutMs: 1 }));
      await vi.advanceTimersByTimeAsync(11);
      expect(await pending).toMatchObject({
        status: 'cleanup_failed', signal: null, observedSignal: null, treeReaped: false, leaked: true,
        terminationSignals: ['SIGTERM', 'SIGKILL'],
        signalAttempts: [{ signal: 'SIGTERM', accepted: false }, { signal: 'SIGKILL', accepted: false }],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not use PPID enumeration as exact cleanup evidence', async () => {
    vi.useFakeTimers();
    try {
      const child = childProcess();
      const enumerateProcesses = vi.fn(() => { throw new Error('enumerator unavailable'); });
      const runner = createArgvOneShotRunner({
        spawn: () => child as unknown as ChildProcessWithoutNullStreams,
        identifyProcess: () => PROCESS_IDENTITY,
        signalProcessTree: () => true,
        enumerateProcesses,
        now: () => new Date(NOW),
      });
      const pending = runner(request());
      child.emit('close', 0, null);
      await vi.advanceTimersByTimeAsync(11);
      await expect(pending).resolves.toMatchObject({
        status: 'cleanup_failed',
        treeReaped: false,
        leaked: true,
        stderr: expect.stringContaining('exact containment receipt unavailable after spawn'),
      });
      expect(enumerateProcesses).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('continues SIGTERM/SIGKILL escalation after a closed leader while descendants remain', async () => {
    vi.useFakeTimers();
    try {
      const child = childProcess();
      const signalProcessTree = vi.fn(() => true);
      const runner = createArgvOneShotRunner({
        spawn: () => child as unknown as ChildProcessWithoutNullStreams,
        identifyProcess: () => PROCESS_IDENTITY,
        signalProcessTree,
        confirmProcessTreeReaped: () => null,
        now: () => new Date(NOW),
      });
      const pending = runner(request());
      child.emit('close', 0, null);
      await vi.advanceTimersByTimeAsync(11);
      expect(await pending).toMatchObject({
        status: 'cleanup_failed',
        exitCode: 0,
        treeReaped: false,
        leaked: true,
        terminationSignals: ['SIGTERM', 'SIGKILL'],
      });
      expect(signalProcessTree).toHaveBeenNthCalledWith(1, child, 'SIGTERM', PROCESS_IDENTITY);
      expect(signalProcessTree).toHaveBeenNthCalledWith(2, child, 'SIGKILL', PROCESS_IDENTITY);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports cancellation only after the process-tree close is observed', async () => {
    const child = childProcess();
    const controller = new AbortController();
    const runner = createArgvOneShotRunner({
      spawn: () => child as unknown as ChildProcessWithoutNullStreams,
      identifyProcess: () => PROCESS_IDENTITY,
      signalProcessTree: () => true,
      confirmProcessTreeReaped: (_child, identity) => ({ ...REAP_EVIDENCE, processIdentity: identity }),
      now: () => new Date(NOW),
    });
    const pending = runner(request({ signal: controller.signal }));
    controller.abort();
    let settled = false;
    void pending.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    child.emit('close', null, 'SIGTERM');
    expect(await pending).toMatchObject({ status: 'cancelled', observedSignal: 'SIGTERM', treeReaped: true });
  });
  it.skipIf(process.platform === 'win32')('fails closed after reaping a process group without exact containment', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-process-group-'));
    const script = path.join(directory, 'group.cjs');
    fs.writeFileSync(script, [
      "const { spawn } = require('node:child_process');",
      "spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const controller = new AbortController();
    const runner = createArgvOneShotRunner();
    const pending = runner({
      argv: [fs.realpathSync(process.execPath), script],
      cwd: directory,
      allowedCwds: [directory],
      env: {},
      envAllowlist: [],
      timeoutMs: 5_000,
      killGraceMs: 100,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort('test cancellation');
    await expect(pending).resolves.toMatchObject({
      status: 'cleanup_failed',
      treeReaped: false,
      leaked: true,
      terminationSignals: ['SIGTERM', 'SIGKILL'],
    });
  }, 10_000);

  it.skipIf(process.platform === 'win32')('does not claim polling proof for an escaped descendant', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-descendant-containment-'));
    const childPidPath = path.join(directory, 'child.pid');
    const script = path.join(directory, 'escaped.cjs');
    fs.writeFileSync(script, [
      "const fs = require('node:fs');",
      "const { spawn } = require('node:child_process');",
      `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });`,
      `fs.writeFileSync(${JSON.stringify(childPidPath)}, String(child.pid));`,
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const controller = new AbortController();
    const runner = createArgvOneShotRunner();
    const pending = runner({
      argv: [fs.realpathSync(process.execPath), script],
      cwd: directory,
      allowedCwds: [directory],
      env: {},
      envAllowlist: [],
      timeoutMs: 5_000,
      killGraceMs: 100,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const escapedPid = Number(fs.readFileSync(childPidPath, 'utf8'));
    controller.abort('containment test');
    try {
      await expect(pending).resolves.toMatchObject({
        status: 'cleanup_failed',
        treeReaped: false,
        leaked: true,
        reapEvidence: null,
      });
      expect(() => process.kill(escapedPid, 0)).not.toThrow();
    } finally {
      try { process.kill(escapedPid, 'SIGKILL'); } catch { /* Test cleanup after an unexpected early exit. */ }
    }
  }, 10_000);
});

describe('durable workflow runner authority', () => {
  function workflowFixture(step: Record<string, unknown>) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-workflow-authority-'));
    const workflowPath = path.join(root, 'workflow.json');
    fs.writeFileSync(workflowPath, JSON.stringify({ name: 'authority', steps: [{ id: 'one', ...step }] }));
    return {
      root,
      workflowPath,
      config: buildDefaultConfig(path.join(root, '.state')),
    };
  }

  it('preflights cwd traversal before creating a durable run or side effect', async () => {
    const fixture = workflowFixture({ run: 'echo unsafe', cwd: '..' });
    await expect(runWorkflow({
      config: fixture.config,
      workflowPath: fixture.workflowPath,
      projectRoot: fixture.root,
    })).rejects.toThrow(/escapes the trusted root/);
    expect(fs.existsSync(fixture.config.paths.runsDir)).toBe(false);
  });

  it('rejects a pre-aborted workflow before creating the runs directory', async () => {
    const fixture = workflowFixture({ run: 'echo safe' });
    const controller = new AbortController();
    controller.abort('cancel before admission');
    await expect(runWorkflow({
      config: fixture.config,
      workflowPath: fixture.workflowPath,
      projectRoot: fixture.root,
      signal: controller.signal,
    })).rejects.toThrow(/before durable run reservation/);
    expect(fs.existsSync(fixture.config.paths.runsDir)).toBe(false);
  });

  it('admits at most one concurrent workflow run', async () => {
    const fixture = workflowFixture({ run: 'echo safe' });
    const results = await Promise.allSettled([
      runWorkflow({ config: fixture.config, workflowPath: fixture.workflowPath, projectRoot: fixture.root }),
      runWorkflow({ config: fixture.config, workflowPath: fixture.workflowPath, projectRoot: fixture.root }),
    ]);
    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof runWorkflow>>> =>
        result.status === 'fulfilled',
    );
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0]!.reason)).toMatch(/workflow admission is busy/);
    expect(fs.existsSync(fulfilled[0]!.value.savedPath)).toBe(true);
    expect(fs.readdirSync(fixture.config.paths.runsDir).filter((entry) => entry.endsWith('.json')))
      .toEqual([path.basename(fulfilled[0]!.value.savedPath)]);
  });

  it.skipIf(process.platform === 'win32')('aborts a workflow process group and persists lossless cleanup evidence', async () => {
    const fixture = workflowFixture({ run: 'sleep 1000' });
    const controller = new AbortController();
    const pending = runWorkflow({
      config: fixture.config,
      workflowPath: fixture.workflowPath,
      projectRoot: fixture.root,
      signal: controller.signal,
    });
    const runningDeadline = Date.now() + 2_000;
    let activePath = '';
    let activeRecord: Record<string, unknown> | null = null;
    while (Date.now() < runningDeadline) {
      const activeFiles = fs.existsSync(fixture.config.paths.runsDir)
        ? fs.readdirSync(fixture.config.paths.runsDir).filter((entry) => entry.endsWith('.json'))
        : [];
      if (activeFiles.length === 1) {
        activePath = path.join(fixture.config.paths.runsDir, activeFiles[0]!);
        activeRecord = JSON.parse(fs.readFileSync(activePath, 'utf8')) as Record<string, unknown>;
        if (activeRecord.status === 'running'
          && (activeRecord.steps as Array<Record<string, unknown>> | undefined)?.[0]?.state === 'running') break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(activeRecord).toMatchObject({
      status: 'running',
      ownerAuthority: {
        processIdentity: {
          bootId: expect.any(String),
          pid: process.pid,
          startToken: expect.any(String),
        },
        instanceNonce: expect.any(String),
      },
      steps: [{ state: 'running', processIdentity: { pid: expect.any(Number), startToken: expect.any(String) } }],
    });
    controller.abort('test cancellation');
    const completed = await pending;
    expect(completed.record.status).toBe('failed');
    expect(completed.record.steps[0]).toMatchObject({
      status: 'failed',
      oneShotResult: {
        status: 'cancelled',
        treeReaped: true,
        leaked: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      },
    });
    expect(JSON.parse(fs.readFileSync(completed.savedPath, 'utf8')).steps[0].oneShotResult)
      .toMatchObject({ status: 'cancelled', treeReaped: true, leaked: false });
  }, 10_000);
});
