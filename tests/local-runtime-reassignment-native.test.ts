import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildDefaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { createLocalControlPlane } from '../src/orchestration/local-control-plane.js';
import { createLocalRuntime } from '../src/orchestration/local-runtime.js';
import { resolvePaths } from '../src/state/paths.js';
import { readGoalRecord } from '../src/state/goals.js';
import { readDispatchAttemptRecord } from '../src/state/dispatch-attempts.js';
import { buildTaskPlanChildWrite, readCanonicalTaskPlan } from '../src/state/task-plans.js';
import { canonicalExecutionPlanHash } from '../src/state/verify.js';
import { mutationOperationReference } from '../src/state/mutation-coordinator.js';
import { readCanonicalJsonFile } from '../src/state/control-plane-schema.js';
import { createLocalExecutionStore } from '../src/runtime/local-process-adapter.js';
import { validateRuntimeSupervisorLeaseReceipt, type RuntimeSupervisorLeaseReceipt } from '../src/orchestration/supervisor.js';
import { buildNativeWorker, executeNativeTest } from './helpers/native-worker.js';

function publication(directory: string, name: string) {
  let watcher: fs.FSWatcher;
  let timer: ReturnType<typeof setTimeout>;
  const promise = new Promise<{ context: { dispatchGeneration: number } }>((resolve, reject) => {
    watcher = fs.watch(directory, (_event, file) => {
      if (String(file) !== name) return;
      try { resolve(JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'))); } catch (error) { reject(error); }
    });
    timer = setTimeout(() => reject(new Error('native publication timed out: ' + name)), 600_000);
  });
  return { promise, close() { watcher.close(); clearTimeout(timer); } };
}

describe('registered local-owner native reassignment', () => {
  it('cancels the real old process before committing a different registered owner and starting its same-adapter successor', async () => {
    if (await executeNativeTest(import.meta.url)) return;
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-native-reassignment-'));
    let runtime: ReturnType<typeof createLocalRuntime> | undefined;
    const signals: ReturnType<typeof publication>[] = [];
    try {
      const config = zigrixConfigSchema.parse({ ...buildDefaultConfig(path.join(root, 'home', '.zigrix')), agents: {
        registry: {
          'source-owner': { label: 'source', role: 'backend', runtime: 'local-process', enabled: true },
          'target-owner': { label: 'target', role: 'backend', runtime: 'local-process', enabled: true },
        }, orchestration: { participants: ['source-owner', 'target-owner'], excluded: [], orchestratorId: 'coordinator' },
      } });
      const paths = resolvePaths(config);
      const core = createLocalControlPlane({ paths });
      const goalId = 'native-reassignment'; const taskId = 'TASK-20260906-010';
      core.createGoal(goalId, 'coordinator');
      core.addTask(goalId, taskId, [{ id: 'unit', title: 'work', kind: 'implementation', owner: 'source-owner', workPackage: 'work',
        dependsOn: [], parallel: false, status: 'pending', dod: 'check', requiredTests: ['check'] }], 0);
      const repository = path.join(root, 'repository'); fs.mkdirSync(repository);
      const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
        { cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      git('init', '-b', 'main'); fs.writeFileSync(path.join(repository, 'tracked.txt'), 'fixture\n'); git('add', 'tracked.txt'); git('commit', '-m', 'isolated fixture');
      const directory = path.join(root, 'signals'); fs.mkdirSync(directory);
      for (const generation of [1, 2]) execFileSync('/usr/bin/mkfifo', [path.join(directory, generation + '.fifo')]);
      runtime = createLocalControlPlane({ paths, agentConfiguration: config.agents, runtimeManifest: { schemaVersion: 1, goalId, taskId, unitId: 'unit',
        assignments: [{ runtimeId: 'replacement-profile', ownerAgentId: 'target-owner' }],
        repositories: [{ path: repository, baseSha: git('rev-parse', 'HEAD') }],
        command: { executable: buildNativeWorker(root), kind: 'native', args: ['instruction'], env: { ZIGRIX_INSTRUCTION_FIXTURE: directory }, timeoutMs: 600_000 } } }).activeRuntime!;
      const first = publication(directory, '1.json'); const second = publication(directory, '2.json'); signals.push(first, second);
      const original = await runtime.start();
      expect((await first.promise).context.dispatchGeneration).toBe(1);
      const request = { operationId: randomUUID(), authorizationOperationId: randomUUID(), kind: 'reassign_runtime' as const,
        previousContext: original.context, targetAgentId: 'target-owner' };
      core.authorizeRuntimeControl(request, 'local-administrator', 1);
      const lease = runtime.controlPlane.acquireSupervisorLease({ ownerToken: randomUUID(), leaseDurationMs: 300_000 });
      let cancelledAt: string;
      let successor;
      try {
        const cancelled = await runtime.controlPlane.cancelManualControl({ ...request, supervisorFence: lease.fence }, runtime.adapter);
        expect(cancelled.phase).toBe('cancelled');
        expect(cancelled.cancellationResult?.status).toBe('cancelled');
        cancelledAt = cancelled.cancellationResult!.cancelledAt;
        expect(readDispatchAttemptRecord(paths, original.context.dispatchId, 1)).toMatchObject({ status: 'invalidated', ownerAgentId: 'source-owner' });
        const oldPlan = readCanonicalTaskPlan(paths, goalId, taskId)!;
        const executionUnits = oldPlan.executionUnits.map((unit) => ({ ...unit, owner: 'target-owner' }));
        const executionPlanHash = canonicalExecutionPlanHash({ taskId, executionUnits }, oldPlan.requiredUnitIds)!;
        const operationId = randomUUID(); const goal = readGoalRecord(paths, goalId)!;
        const actor = core.authority.administrator(goalId, 'update_goal', operationId);
        core.coordinator.submit({ operationId, goalId, allowedOperation: 'update_goal', expectedGoalRevision: goal.revision,
          payload: { kind: 'manual_owner_reassignment', targetAgentId: 'target-owner', manualOperationId: request.operationId } }, actor);
        const outcomes = core.coordinator.drainGoal(goalId, (current, intent, verified) => {
          const changedBy = mutationOperationReference(intent, verified); const executionPlanVersion = oldPlan.executionPlanVersion + 1;
          return { goal: { ...current, revision: current.revision + 1, updatedAt: intent.submittedAt,
            taskMemberships: current.taskMemberships.map((member) => member.taskId === taskId ? { ...member,
              executionPlan: { executionPlanHash, executionPlanVersion, changedBy } } : member) },
            childWrites: [buildTaskPlanChildWrite(paths, { ...oldPlan, executionUnits, executionPlanHash, executionPlanVersion, changedBy })],
            result: { ownerAgentId: 'target-owner' }, event: { type: 'native_owner_reassigned' } };
        }, operationId);
        expect(outcomes.find((outcome) => outcome.operationId === operationId)?.status).toBe('committed');
        successor = await runtime.controlPlane.requestManualControl({ ...request, supervisorFence: lease.fence }, runtime.adapter);
        expect(successor.phase).toBe('registered');
      } finally {
        const current = readCanonicalJsonFile(runtime.controlPlane.getCompositionIdentity().supervisorLeaseFile, validateRuntimeSupervisorLeaseReceipt)!;
        expect(current.fence).toEqual(lease.fence); runtime.controlPlane.releaseSupervisorLease(current);
      }
      expect((await second.promise).context.dispatchGeneration).toBe(2);
      expect(successor.startReceipt?.handle.adapterId).toBe('local-process');
      expect(Date.parse(successor.startReceipt!.handle.startedAt)).toBeGreaterThanOrEqual(Date.parse(cancelledAt));
      const replacement = readDispatchAttemptRecord(paths, successor.successorContext!.dispatchId, 2)!;
      expect(replacement.ownerAgentId).toBe('target-owner');
      expect(replacement.fence.executionPlanVersion).toBe(2);
      expect(successor.automaticRetryCount).toBe(0);
      await fs.promises.writeFile(path.join(directory, '2.fifo'), 'release'); await runtime.waitForExecution();
      expect(createLocalExecutionStore(runtime.adapter.getCompositionIdentity().durableStorePath).recordsForAdapter('local-process').every((record) => record.cleanupConfirmed)).toBe(true);
      expect(readGoalRecord(paths, goalId)!.approvals).toEqual([]);
      const evidence = { platform: process.platform, adapterId: 'local-process', sourceOwner: 'source-owner', targetOwner: replacement.ownerAgentId,
        cancelledAt, startedAt: successor.startReceipt!.handle.startedAt, sourceDispatchId: original.context.dispatchId,
        targetDispatchId: replacement.dispatchId, targetGeneration: replacement.dispatchGeneration, planVersion: replacement.fence.executionPlanVersion,
        automaticRetryCount: successor.automaticRetryCount, allContainmentsReaped: true };
      const output = path.join(process.env.ZIGRIX_TEST_EVIDENCE_DIR ?? os.tmpdir(), path.basename(root) + '.reassignment.json');
      fs.writeFileSync(output, JSON.stringify(evidence, null, 2)); console.log('NATIVE_REASSIGNMENT_VERIFIED ' + JSON.stringify(evidence));
    } finally {
      for (const signal of signals) signal.close();
      if (runtime) {
        const unfinished = createLocalExecutionStore(runtime.adapter.getCompositionIdentity().durableStorePath).recordsForAdapter('local-process').filter((record) => !record.cleanupConfirmed);
        if (unfinished.length) {
          const lease: RuntimeSupervisorLeaseReceipt = runtime.controlPlane.acquireSupervisorLease({ ownerToken: randomUUID(), leaseDurationMs: 300_000 });
          try { for (const record of unfinished) expect(['cancelled', 'already_terminal']).toContain((await runtime.adapter.cancel(randomUUID(), record.handle, 'fixture teardown', lease.fence)).status); }
          finally { const current = readCanonicalJsonFile(runtime.controlPlane.getCompositionIdentity().supervisorLeaseFile, validateRuntimeSupervisorLeaseReceipt)!; runtime.controlPlane.releaseSupervisorLease(current); }
        }
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 1_800_000);
});
