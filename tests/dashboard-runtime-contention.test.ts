import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildDefaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { createLocalControlPlane } from '../src/orchestration/local-control-plane.js';
import { CanonicalRuntimeService, type RuntimeServiceTimers } from '../src/orchestration/canonical-runtime.js';
import { CanonicalRuntimeSupervisorControlPlane } from '../src/orchestration/runtime-control-plane.js';
import { RuntimeSupervisor, RuntimeSupervisorLeaseError } from '../src/orchestration/supervisor.js';
import { FakeRuntimeAdapter } from '../src/runtime/fake-adapter.js';
import { ActorContextError, withFencedFileLock } from '../src/state/actor-context.js';
import { MutationCoordinatorError } from '../src/state/mutation-coordinator.js';
import { resolveGoalLockPath, resolvePaths } from '../src/state/paths.js';

function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([promise, new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('exact contention/cadence signal timed out')), 600_000);
  })]).finally(() => clearTimeout(timer));
}

describe('Dashboard runtime service canonical contention', () => {
  it('releases its real lease and retries startup/tick only on the existing cadence after a real Goal lock is released', async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-runtime-contention-'));
    const paths = resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig(path.join(root, '.zigrix'))));
    const control = createLocalControlPlane({ paths });
    control.createGoal('contended-goal', 'coordinator');
    const adapter = new FakeRuntimeAdapter({ durableStorePath: path.join(paths.baseDir, 'contention-adapter.json'), clock: control.clock });
    const start = vi.spyOn(adapter, 'start');
    const adapters = { get: (id: string) => id === adapter.adapterId ? adapter : undefined };
    const plane = new CanonicalRuntimeSupervisorControlPlane({ paths, mutationCoordinator: control.coordinator,
      capabilityProvider: control.authority, clock: control.clock, startAuthority: adapter, recomputeDag: () => null,
      retryDispatchAuthority: {
        getCompositionIdentity: () => ({ ...control.factsReceiptStore.getCompositionIdentity(), kind: 'canonical-retry-dispatch-authority' }),
        derive: () => { throw new Error('contention must not start a dispatch'); },
      },
    });
    const supervisor = new RuntimeSupervisor({ stateFile: path.join(paths.baseDir, 'runtime-supervisor.json'),
      lockFile: path.join(paths.locksDir, 'runtime-supervisor.lock'), clock: control.clock, adapters, controlPlane: plane });
    const enumerate = plane.enumerateActiveDispatches.bind(plane);
    vi.spyOn(plane, 'enumerateActiveDispatches').mockImplementation((fence) => {
      // Exercise the actual MutationCoordinator lock path inside the real
      // supervisor's lease, without fabricating a successful worker/receipt.
      control.coordinator.recoverGoal('contended-goal');
      return enumerate(fence);
    });
    let scheduled = Promise.withResolvers<{ callback: () => void; delayMs: number }>();
    const timers: RuntimeServiceTimers = {
      setTimeout(callback, delayMs) { scheduled.resolve({ callback, delayMs }); return callback; },
      clearTimeout() {},
    };
    const afterTick = vi.fn(async () => {});
    const service = new CanonicalRuntimeService({ paths, coordinator: control.coordinator, controlPlane: plane,
      worktreeManager: control.worktreeManager, supervisor, adapters, capabilityProvider: control.authority,
      factsProvider: { getFacts: () => { throw new Error('no worker facts should be requested'); } },
      factsReceiptStore: control.factsReceiptStore, clock: control.clock, timers, afterSupervisorTick: afterTick });
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const abort = new AbortController();
    const restart = new AbortController();
    let release = Promise.withResolvers<void>();
    const hold = () => withFencedFileLock(resolveGoalLockPath(paths, 'contended-goal'), {
      now: () => new Date(), leaseMs: 300_000, recoverySafe: () => false,
      busyError: (message) => new Error(message), unsafeRecoveryError: (message) => new Error(message),
    }, () => release.promise);
    let lock = hold();
    let loop: Promise<void> | undefined;
    try {
      loop = service.runSupervisor(abort.signal);
      const first = await bounded(Promise.race([scheduled.promise, loop.then(() => { throw new Error('supervision terminated instead of rescheduling'); })]));
      expect(first.delayMs).toBe(30_000);
      expect(afterTick).not.toHaveBeenCalled();
      expect(fs.existsSync(plane.getCompositionIdentity().supervisorLeaseFile)).toBe(false);
      expect(start).not.toHaveBeenCalled();
      release.resolve(); await lock;
      scheduled = Promise.withResolvers();
      first.callback();
      const second = await bounded(scheduled.promise);
      expect(afterTick).toHaveBeenCalledTimes(1);
      expect(supervisor.getState().units).toEqual([]);

      release = Promise.withResolvers(); lock = hold();
      scheduled = Promise.withResolvers();
      second.callback();
      const third = await bounded(Promise.race([scheduled.promise, loop.then(() => { throw new Error('contention stopped the existing loop'); })]));
      expect(third.delayMs).toBe(30_000);
      expect(afterTick).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(plane.getCompositionIdentity().supervisorLeaseFile)).toBe(false);
      expect(warnings.mock.calls.filter((call) => (call[1] as { code?: string } | undefined)?.code === 'goal_lock_busy')).toHaveLength(2);
      // Explicit one-shot tick retains its error contract; no successful state
      // or receipt observer is returned for a contended cycle.
      await expect(service.tick()).rejects.toMatchObject({ code: 'goal_lock_busy' });
      expect(afterTick).toHaveBeenCalledTimes(1);
      release.resolve(); await lock;
      scheduled = Promise.withResolvers(); third.callback();
      await bounded(scheduled.promise);
      expect(afterTick).toHaveBeenCalledTimes(2);
      abort.abort(); await loop; loop = undefined;

      // A restarted OS worker must await a predecessor's genuine durable lease,
      // not disable runtime permanently or steal/extend the unexpired authority.
      const predecessor = plane.acquireSupervisorLease({ ownerToken: 'predecessor-worker', leaseDurationMs: 30_000 });
      scheduled = Promise.withResolvers();
      loop = service.runSupervisor(restart.signal);
      const deferred = await bounded(Promise.race([scheduled.promise, loop.then(() => { throw new Error('predecessor lease stopped startup'); })]));
      expect(deferred.delayMs).toBe(30_000);
      expect(afterTick).toHaveBeenCalledTimes(2);
      expect(plane.verifySupervisorLease(predecessor)).toEqual(predecessor.fence);
      expect(JSON.parse(fs.readFileSync(plane.getCompositionIdentity().supervisorLeaseFile, 'utf8'))).toEqual(predecessor);
      expect(warnings.mock.calls.at(-1)?.[1]).toMatchObject({ code: 'lease_busy' });
      plane.releaseSupervisorLease(predecessor);
      scheduled = Promise.withResolvers(); deferred.callback();
      await bounded(scheduled.promise);
      expect(afterTick).toHaveBeenCalledTimes(3);
      restart.abort(); await loop; loop = undefined;

      const malformed = new Error('malformed lease authority');
      vi.spyOn(plane, 'acquireSupervisorLease').mockImplementationOnce(() => { throw malformed; });
      await expect(service.runSupervisor(AbortSignal.abort())).rejects.toBe(malformed);
      for (const fatal of [
        new MutationCoordinatorError('journal_corrupt', 'corrupt journal'),
        new ActorContextError('actor_generation_revoked', 'revoked actor'),
        new RuntimeSupervisorLeaseError('lease_displaced', 'lost fence'),
        new AggregateError([new MutationCoordinatorError('goal_lock_busy', 'busy'), new Error('lease release failed')]),
        Object.assign(new Error('not a canonical lock error'), { code: 'goal_lock_busy' }),
        Object.assign(new Error('not a canonical lease error'), { code: 'lease_busy' }),
      ]) {
        vi.spyOn(supervisor, 'runStartup').mockRejectedValueOnce(fatal);
        await expect(service.runSupervisor(AbortSignal.abort())).rejects.toBe(fatal);
      }
      expect(start).not.toHaveBeenCalled();
      expect(control.inspect('contended-goal').attempts).toEqual([]);
      expect(control.inspect('contended-goal').goal.approvals).toEqual([]);
    } finally {
      release.resolve(); await lock;
      abort.abort(); restart.abort(); if (loop) await loop;
      vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true });
    }
  }, 600_000);
});
