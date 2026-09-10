import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { buildDefaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { resolvePaths } from '../src/state/paths.js';
import { createLocalControlPlane } from '../src/orchestration/local-control-plane.js';
import { canonicalRuntimeOperationId } from '../src/orchestration/runtime-control-plane.js';
import { createLocalExecutionStore } from '../src/runtime/local-process-adapter.js';

it('starts a native process with real-clock coordinator authority issued before its invocation', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-live-clock-'));
  const repository = path.join(root, 'repository');
  fs.mkdirSync(repository);
  const git = (args: string[]) => execFileSync('/usr/bin/git', ['-c', 'user.name=Runtime Fixture', '-c', 'user.email=runtime@example.test', ...args],
    { cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-b', 'main']);
  fs.writeFileSync(path.join(repository, 'tracked.txt'), 'fixture\n');
  git(['add', 'tracked.txt']);
  git(['commit', '-m', 'isolated runtime fixture']);
  const paths = resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig(path.join(root, 'state'))));
  const control = createLocalControlPlane({ paths });
  const goalId = 'live-clock';
  const taskId = 'TASK-20260906-004';
  control.createGoal(goalId, 'coordinator');
  control.addTask(goalId, taskId, [{ id: 'worker', title: 'worker', kind: 'implementation', owner: 'worker',
    workPackage: 'native-start', dependsOn: [], parallel: false, status: 'pending', dod: 'process-start', requiredTests: ['native-start'] }], 0);
  const runtime = control.runtime({ schemaVersion: 1, goalId, taskId, unitId: 'worker',
    repositories: [{ path: repository, baseSha: git(['rev-parse', 'HEAD']) }],
    command: { executable: '/usr/bin/tail', args: ['-f', '/dev/null'], kind: 'native', timeoutMs: 600_000 } });
  try {
    const started = await runtime.start();
    const saga = runtime.controlPlane.getDispatchStart(started.context.dispatchId, started.context.dispatchGeneration)!;
    expect(saga.phase).toBe('registered');
    const fence = saga.startSupervisorFence!;
    const operationId = canonicalRuntimeOperationId(saga.adapterOperationKey,
      ['adapter-invocation-authority', fence.ownerToken, fence.generation].join(':'));
    const projection = JSON.parse(fs.readFileSync(path.join(paths.baseDir, 'runtime-control-plane.json'), 'utf8'));
    const actor = projection.actors.find((candidate: { operationId: string }) => candidate.operationId === operationId);
    expect(actor).toBeDefined();
    expect(Date.parse(saga.startInvokedAt!)).toBeGreaterThanOrEqual(Date.parse(actor.issuedAt));
    expect(Date.parse(saga.startInvokedAt!)).toBeLessThan(Date.parse(actor.expiresAt));
    expect(control.inspect(goalId).attempts[0]?.status).toBe('running');
  } finally {
    const store = createLocalExecutionStore(path.join(paths.baseDir, 'local-service', 'executions.jsonl'));
    const lease = runtime.controlPlane.acquireSupervisorLease({ ownerToken: randomUUID(), leaseDurationMs: 300_000 });
    try {
      for (const record of store.recordsForAdapter(runtime.adapter.adapterId).filter((candidate) => !candidate.cleanupConfirmed)) {
        const result = await runtime.adapter.cancel(randomUUID(), record.handle, 'native fixture teardown', lease.fence);
        expect(['cancelled', 'already_terminal']).toContain(result.status);
      }
    } finally { runtime.controlPlane.releaseSupervisorLease(lease); }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
