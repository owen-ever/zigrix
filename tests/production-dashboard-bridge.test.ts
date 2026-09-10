import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import { buildDefaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { createLocalControlPlane } from '../src/orchestration/local-control-plane.js';
import { createLocalExecutionStore } from '../src/runtime/local-process-adapter.js';
import { resolvePaths } from '../src/state/paths.js';
import type { GoalRecord } from '../src/state/goals.js';
import { buildNativeWorker, executeNativeTest } from './helpers/native-worker.js';
import { readCanonicalJsonFile } from '../src/state/control-plane-schema.js';
import { validateRuntimeSupervisorLeaseReceipt, type RuntimeSupervisorLeaseReceipt } from '../src/orchestration/supervisor.js';
import { readGoalControl } from '../src/state/goal-controls.js';
import { readCanonicalTaskPlan } from '../src/state/task-plans.js';
import type { DashboardCommandKind, DashboardCommandRequest } from '../src/state/dashboard-commands.js';

function releaseCurrentLease(runtime: NonNullable<ReturnType<typeof createLocalControlPlane>['activeRuntime']>, original: RuntimeSupervisorLeaseReceipt) {
  const current = readCanonicalJsonFile(runtime.controlPlane.getCompositionIdentity().supervisorLeaseFile, validateRuntimeSupervisorLeaseReceipt)!;
  expect(current.fence).toEqual(original.fence);
  runtime.controlPlane.releaseSupervisorLease(current);
}

function persistControlEvidence(name: string, value: unknown) {
  const directory = process.env.ZIGRIX_TEST_EVIDENCE_DIR;
  if (!directory) return;
  const descriptor = fs.openSync(path.join(directory, name), 'wx', 0o644);
  try { fs.writeFileSync(descriptor, JSON.stringify({ platform: process.platform, sourceHashes: 'source-hashes.txt', value }, null, 2) + '\n'); fs.fsyncSync(descriptor); }
  finally { fs.closeSync(descriptor); }
}

function configuredAgents(...owners: string[]) {
  return zigrixConfigSchema.shape.agents.parse({ registry: Object.fromEntries([
    ...owners.map((owner) => [owner, { label: owner, role: 'backend', runtime: 'local-process', enabled: true, metadata: {} }]),
    ['coordinator', { label: 'coordinator', role: 'orchestrator', runtime: 'local-process', enabled: true, metadata: {} }],
  ]), orchestration: { participants: [...owners, 'coordinator'], excluded: [], orchestratorId: 'coordinator' } });
}

function publishedJson(directory: string, filename: string) {
  let watcher: fs.FSWatcher;
  let timer: ReturnType<typeof setTimeout>;
  const promise = new Promise<{ context: { dispatchGeneration: number }; instructions: Array<{ instruction: string }> }>((resolve, reject) => {
    watcher = fs.watch(directory, (_event, changed) => {
      if (String(changed) !== filename) return;
      try { resolve(JSON.parse(fs.readFileSync(path.join(directory, filename), 'utf8'))); }
      catch (error) { reject(error); }
    });
    timer = setTimeout(() => reject(new Error('exact worker publication timed out: ' + filename)), 600_000);
  });
  return { promise, close() { watcher.close(); clearTimeout(timer); } };
}

async function exerciseMultiTargetControls() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-multi-controls-'));
  const paths = resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig(path.join(root, 'home', '.zigrix'))));
  const repository = path.join(root, 'repository'); fs.mkdirSync(repository);
  const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
    { cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main'); fs.writeFileSync(path.join(repository, 'tracked.txt'), 'fixture\n'); git('add', 'tracked.txt'); git('commit', '-m', 'fixture');
  const signals = path.join(root, 'signals');
  fs.mkdirSync(signals);
  const unitIds = ['worker', 'peer'];
  for (const unitId of unitIds) for (const generation of [1, 2, 3, 4]) {
    execFileSync('/usr/bin/mkfifo', [path.join(signals, `${unitId}-${generation}.fifo`)]);
  }
  const executable = buildNativeWorker(root);
  const bootstrap = createLocalControlPlane({ paths });
  const goalId = 'multi-controls'; const taskId = 'TASK-20260906-007';
  bootstrap.createGoal(goalId, 'coordinator');
  bootstrap.addTask(goalId, taskId, unitIds.map((id) => ({ id, title: id, kind: 'implementation' as const, owner: 'initial-owner',
    workPackage: 'work', dependsOn: [], parallel: true, status: 'pending', dod: 'check', requiredTests: ['check'] })), 0);
  const command = (directory: string) => ({ executable, kind: 'native' as const, args: ['instruction'],
    env: { ZIGRIX_INSTRUCTION_FIXTURE: directory, ZIGRIX_INSTRUCTION_MULTI: '1' }, timeoutMs: 1_200_000 });
  const manifest = { schemaVersion: 1, goalId, taskId, unitId: 'worker', repositories: [{ path: repository, baseSha: git('rev-parse', 'HEAD') }],
    command: command(signals), assignments: [{ runtimeId: 'replacement-profile', ownerAgentId: 'replacement-owner' }] };
  const agentConfiguration = configuredAgents('initial-owner', 'replacement-owner');
  let control = createLocalControlPlane({ paths, runtimeManifest: manifest, agentConfiguration });
  let runtime = control.activeRuntime!;
  const subscriptions: ReturnType<typeof publishedJson>[] = [];
  const publications = (directory: string, generation: number) => unitIds.map((unitId) => {
    const signal = publishedJson(directory, `${unitId}-${generation}.json`); subscriptions.push(signal); return signal.promise;
  });
  const request = (kind: DashboardCommandKind, payload: DashboardCommandRequest['payload'] = {}): DashboardCommandRequest => ({
    schemaVersion: 1, commandId: randomUUID(), goalId, taskId: kind === 'pause' || kind === 'resume' ? null : taskId,
    expectedRevision: control.inspect(goalId).goal.revision, kind, payload,
  });
  const assertApplied = (commandId: string) => {
    const applied = control.dashboard.get(commandId)!;
    expect(applied.status, JSON.stringify(applied.diagnostic)).toBe('applied');
    expect(control.runtimeBridge!.verifyApplied(applied, applied.acknowledgement!.effectProof!)).toBe(true);
    expect(control.runtimeBridge!.verifyApplied(applied, { ...applied.acknowledgement!.effectProof!, evidenceHash: '0'.repeat(64) })).toBe(false);
    expect(control.dashboard.history(commandId).map((record) => record.status)).toEqual(['accepted', 'queued', 'delivered', 'acked', 'applied']);
    return applied;
  };
  try {
    const first = publications(signals, 1);
    await runtime.start();
    await runtime.service.prepareAndDispatch({ operationId: randomUUID(), goalId, taskId, unitId: 'peer', dispatchId: randomUUID(),
      dispatchGeneration: 1, ownerAgentId: 'initial-owner', adapterId: runtime.adapter.adapterId, heartbeatIntervalMs: 10_000,
      repositories: manifest.repositories.map((repo) => ({ ...repo, goalId, taskId, isolationRequired: true })) });
    await Promise.all(first);
    expect(runtime.supervisor.getState().units.filter((unit) => unit.status === 'active')).toHaveLength(2);
    const pauseRequest = request('pause');
    expect(control.submitDashboard(pauseRequest).status).toBe('delivered');
    expect(control.submitDashboard(pauseRequest).status).toBe('delivered');
    expect(readGoalControl(paths, goalId)?.pause.state).toBe('pause_pending');
    expect(control.inspect(goalId).goal.status).toBe('open');

    // A real child applies the first cancellation and then stops at an exact IPC
    // fault barrier. Kill it there; the second target must recover from disk.
    const manifestFile = path.join(root, 'manifest.json'); fs.writeFileSync(manifestFile, JSON.stringify({ paths, manifest, agentConfiguration }));
    const script = path.join(root, 'crash-after-cancel.mjs');
    const modulePath = fileURLToPath(new URL('../src/orchestration/local-control-plane.ts', import.meta.url));
    fs.writeFileSync(script, `import fs from 'node:fs';\nimport { createLocalControlPlane } from ${JSON.stringify(modulePath)};\nconst {paths,manifest,agentConfiguration}=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));\nconst control=createLocalControlPlane({paths,runtimeManifest:manifest,agentConfiguration});\nconst runtime=control.activeRuntime;\nconst cancel=runtime.controlPlane.cancelManualControl.bind(runtime.controlPlane);\nlet first=true;\nruntime.controlPlane.cancelManualControl=async(...args)=>{const result=await cancel(...args);if(first){first=false;process.on('message',()=>{});process.send({kind:'first-cancellation-durable'});await new Promise(()=>{});}return result;};\nawait control.reconcileCommands();\n`);
    const child = spawn(process.execPath, ['--import', fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url)), script, manifestFile],
      { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const output: string[] = []; child.stdout!.on('data', (chunk: Buffer) => output.push(chunk.toString())); child.stderr!.on('data', (chunk: Buffer) => output.push(chunk.toString()));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('durable cancellation barrier timed out: ' + output.join(''))); }, 600_000);
      child.once('message', (message) => { clearTimeout(timer); expect(message).toEqual({ kind: 'first-cancellation-durable' }); resolve(); });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error('cancellation child exited before barrier: ' + code + '\n' + output.join(''))); });
    });
    const crashedLease = readCanonicalJsonFile(runtime.controlPlane.getCompositionIdentity().supervisorLeaseFile, validateRuntimeSupervisorLeaseReceipt)!;
    await new Promise<void>((resolve) => { child.once('exit', () => resolve()); child.kill('SIGKILL'); });
    control = createLocalControlPlane({ paths, runtimeManifest: manifest, agentConfiguration }); runtime = control.activeRuntime!;
    await control.reconcileCommands();
    expect(control.dashboard.get(pauseRequest.commandId)?.status).toBe('delivered');
    // Lease expiration is the behavior under test: process death alone must not
    // steal canonical authority. Await this exact persisted deadline, not a
    // worker-timing sleep or a polling loop, then perform one recovery attempt.
    const untilExpiry = Date.parse(crashedLease.expiresAt) - Date.now() + 1;
    expect(untilExpiry).toBeGreaterThan(0); expect(untilExpiry).toBeLessThanOrEqual(300_001);
    await new Promise<void>((resolve) => setTimeout(resolve, untilExpiry));
    await control.reconcileCommands();
    assertApplied(pauseRequest.commandId);
    expect(readGoalControl(paths, goalId)?.pause.state).toBe('paused');
    expect(control.inspect(goalId).goal.status).toBe('paused');
    expect(control.inspect(goalId).attempts.filter((attempt) => attempt.status === 'invalidated')).toHaveLength(2);
    expect(createLocalExecutionStore(runtime.adapter.getCompositionIdentity().durableStorePath).recordsForAdapter(runtime.adapter.adapterId)
      .every((execution) => execution.cleanupConfirmed)).toBe(true);
    expect(control.submitDashboard(pauseRequest)).toEqual(control.dashboard.get(pauseRequest.commandId));

    const resumedSignals = publications(signals, 2);
    const resumeRequest = request('resume'); control.submitDashboard(resumeRequest);
    await control.reconcileCommands(); assertApplied(resumeRequest.commandId); await Promise.all(resumedSignals);
    expect(readGoalControl(paths, goalId)?.pause.state).toBe('running');
    expect(control.inspect(goalId).goal.status).toBe('open');
    await runtime.service.runSupervisor(AbortSignal.abort());
    expect(runtime.supervisor.getState().units.every((unit) => unit.retryCount === 0)).toBe(true);

    const retriedSignals = publications(signals, 3);
    const retryRequest = request('retry'); control.submitDashboard(retryRequest);
    await control.reconcileCommands(); assertApplied(retryRequest.commandId); await Promise.all(retriedSignals);
    await runtime.service.runSupervisor(AbortSignal.abort());
    expect(runtime.supervisor.getState().units.every((unit) => unit.retryCount === 0)).toBe(true);

    const reassigned = publications(signals, 4);
    const reassignment = request('reassign_runtime', { runtimeId: 'replacement-profile' }); control.submitDashboard(reassignment);
    await control.reconcileCommands(); assertApplied(reassignment.commandId); await Promise.all(reassigned);
    const plan = readCanonicalTaskPlan(paths, goalId, taskId)!;
    expect(plan.executionPlanVersion).toBe(2);
    expect(plan.executionUnits.map((unit) => unit.owner)).toEqual(['replacement-owner', 'replacement-owner']);
    expect(readGoalControl(paths, goalId)?.runtimeAssignments).toEqual([expect.objectContaining({ taskId, runtimeId: 'replacement-profile' })]);
    expect(control.inspect(goalId).attempts.filter((attempt) => attempt.dispatchGeneration === 4).map((attempt) => attempt.ownerAgentId)).toEqual(['replacement-owner', 'replacement-owner']);
    expect(control.inspect(goalId).attempts.filter((attempt) => attempt.dispatchGeneration === 4)
      .every((attempt) => attempt.fence.executionPlanHash === plan.executionPlanHash && attempt.fence.executionPlanVersion === 2)).toBe(true);
    await runtime.service.runSupervisor(AbortSignal.abort());

    // Revoke accepted authority while actual adapter cancellation is suspended.
    const began = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
    const cancel = runtime.adapter.cancel.bind(runtime.adapter);
    const blockedCancellation = vi.spyOn(runtime.adapter, 'cancel').mockImplementation(async (...args) => {
      began.resolve(); await release.promise; return cancel(...args);
    });
    const revokedPause = request('pause'); control.submitDashboard(revokedPause);
    const reconciliation = control.reconcileCommands();
    const watchdog = setTimeout(() => began.reject(new Error('cancellation did not reach the authority barrier')), 600_000);
    await began.promise; clearTimeout(watchdog);
    try {
    const operationId = randomUUID(); const goal = control.inspect(goalId).goal;
    const actor = control.authority.administrator(goalId, 'change_administrator_binding', operationId);
    control.coordinator.submit({ operationId, goalId, allowedOperation: 'change_administrator_binding', expectedGoalRevision: goal.revision, payload: {} }, actor);
    const revoked = control.coordinator.drainGoal(goalId, (current, intent) => ({ goal: { ...current, revision: current.revision + 1,
      administratorBindingGeneration: current.administratorBindingGeneration + 1, updatedAt: intent.submittedAt }, result: {}, event: { type: 'administrator_revoked' } }), operationId);
    expect(revoked.find((outcome) => outcome.operationId === operationId)?.status).toBe('committed');
    } finally { release.resolve(); }
    await reconciliation; blockedCancellation.mockRestore();
    expect(control.dashboard.get(revokedPause.commandId)?.status).toBe('intervention_required');
    expect(control.dashboard.get(revokedPause.commandId)?.acknowledgement).toBeNull();
    expect(readGoalControl(paths, goalId)?.pause.state).toBe('pause_pending');
    expect(control.inspect(goalId).attempts.every((attempt) => attempt.dispatchGeneration <= 4)).toBe(true);
    expect(control.inspect(goalId).goal.approvals).toEqual([]);
    for (const record of control.dashboard.list().filter((command) => command.status === 'applied')) {
      expect(control.runtimeBridge!.verifyApplied(record, record.acknowledgement!.effectProof!),
        'historical receipt after later cancellation: ' + record.request.commandId).toBe(true);
    }
    persistControlEvidence('dashboard-multi-controls.json', { inspection: control.inspect(goalId), plan: readCanonicalTaskPlan(paths, goalId, taskId),
      supervisor: runtime.supervisor.getState(), crashedLease,
      proofs: control.dashboard.list().map((record) => ({ commandId: record.request.commandId, status: record.status,
        verified: record.status === 'applied' ? control.runtimeBridge!.verifyApplied(record, record.acknowledgement!.effectProof!) : null })) });
  } finally {
    vi.restoreAllMocks(); for (const subscription of subscriptions) subscription.close();
    const unfinished = createLocalExecutionStore(runtime.adapter.getCompositionIdentity().durableStorePath).recordsForAdapter(runtime.adapter.adapterId).filter((record) => !record.cleanupConfirmed);
    if (unfinished.length) {
      const lease = runtime.controlPlane.acquireSupervisorLease({ ownerToken: randomUUID(), leaseDurationMs: 300_000 });
      try { for (const record of unfinished) expect(['cancelled', 'already_terminal']).toContain((await runtime.adapter.cancel(randomUUID(), record.handle, 'multi-control teardown', lease.fence)).status); }
      finally { releaseCurrentLease(runtime, lease); }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('real local Dashboard next-start bridge', () => {
  it('leaves delivery unacked until a fenced successor consumes the instruction and verifies its canonical receipt chain', async () => {
    if (await executeNativeTest(import.meta.url)) return;
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-real-dashboard-'));
    const base = path.join(root, 'home', '.zigrix');
    const paths = resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig(base)));
    const repository = path.join(root, 'repository');
    fs.mkdirSync(repository);
    const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-c', 'user.name=Zigrix Fixture', '-c', 'user.email=fixture@example.test', ...args],
      { cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main');
    fs.writeFileSync(path.join(repository, 'tracked.txt'), 'fixture\n');
    git('add', 'tracked.txt');
    git('commit', '-m', 'isolated fixture base');
    const signals = path.join(root, 'signals');
    fs.mkdirSync(signals);
    for (const generation of [1, 2]) execFileSync('/usr/bin/mkfifo', [path.join(signals, generation + '.fifo')]);
    const executable = buildNativeWorker(root);
    const bootstrap = createLocalControlPlane({ paths });
    const goalId = 'real-dashboard';
    const taskId = 'TASK-20260906-003';
    bootstrap.createGoal(goalId, 'local-coordinator');
    bootstrap.addTask(goalId, taskId, [{ id: 'worker', title: 'worker', kind: 'implementation', owner: 'worker', workPackage: 'instructions',
      dependsOn: [], parallel: false, status: 'pending', dod: 'consume-instruction', requiredTests: ['instruction-input'] }], 0);
    const control = createLocalControlPlane({ paths, agentConfiguration: configuredAgents('worker', 'other-worker'), runtimeManifest: { schemaVersion: 1, goalId, taskId, unitId: 'worker',
      assignments: [{ runtimeId: 'other-worker', ownerAgentId: 'other-worker' }],
      repositories: [{ path: repository, baseSha: git('rev-parse', 'HEAD') }],
      command: { executable, kind: 'native', args: ['instruction'], env: { ZIGRIX_INSTRUCTION_FIXTURE: signals }, timeoutMs: 1_200_000 } } });
    const runtime = control.activeRuntime!;
    const firstSignal = publishedJson(signals, '1.json');
    const secondSignal = publishedJson(signals, '2.json');
    try {
      for (const kind of ['follow_up', 'pause', 'resume', 'retry', 'reassign_runtime', 'reassign_owner', 'resolve_gate'] as const) {
        expect(control.capabilities()[kind].enabled, kind).toBe(true);
      }
      const first = await runtime.start();
      expect((await firstSignal.promise).instructions).toEqual([]);
      const commandId = randomUUID();
      const request = { schemaVersion: 1, commandId, goalId, taskId, expectedRevision: (control.inspect(goalId).goal as GoalRecord).revision,
        kind: 'follow_up', payload: { message: 'verify the successor received this raw instruction' } };
      const submitted = control.submitDashboard(request, 'authenticated-dashboard-session-1');
      expect(submitted.status).toBe('delivered');
      expect(submitted.acknowledgement).toBeNull();
      await control.tick();
      expect(control.dashboard.get(commandId)?.status).toBe('delivered');
      expect(control.dashboard.get(commandId)?.acknowledgement).toBeNull();

      const operationId = randomUUID();
      const lease = runtime.controlPlane.acquireSupervisorLease({ ownerToken: randomUUID(), leaseDurationMs: 300_000 });
      const deadlineAt = new Date().toISOString();
      try {
        runtime.controlPlane.invalidateDispatch({ operationId, context: first.context, deadlineAt, supervisorFence: lease.fence });
        const cancelId = randomUUID();
        const cancellation = await runtime.adapter.cancel(cancelId, first.handle, 'explicit fenced replacement', lease.fence);
        expect(cancellation.status).toBe('cancelled');
        runtime.controlPlane.recordCancellationResult({ operationId: cancelId, context: first.context, result: cancellation, supervisorFence: lease.fence });
        await runtime.controlPlane.requestRetryDispatch({ operationId: randomUUID(), previousContext: first.context, deadlineAt, retryCount: 1, supervisorFence: lease.fence });
      } finally {
        releaseCurrentLease(runtime, lease);
      }
      const successor = await secondSignal.promise;
      expect(successor.context.dispatchGeneration).toBe(2);
      expect(successor.instructions.map((item) => item.instruction)).toEqual([request.payload.message]);
      // The production startup observer must reconcile receipts itself; no
      // Dashboard request or direct bridge acknowledgement drives this step.
      await runtime.service.runSupervisor(AbortSignal.abort());
      const applied = control.dashboard.get(commandId)!;
      expect(applied.status).toBe('applied');
      expect(applied.acknowledgement?.effectProof).not.toBeNull();
      expect(control.runtimeBridge!.verifyApplied(applied, applied.acknowledgement!.effectProof!)).toBe(true);
      expect(control.runtimeBridge!.verifyApplied(applied, { ...applied.acknowledgement!.effectProof!, evidenceHash: '0'.repeat(64) })).toBe(false);
      expect(control.dashboard.history(commandId).map((command) => command.status)).toEqual(['accepted', 'queued', 'delivered', 'acked', 'applied']);
      await fs.promises.writeFile(path.join(signals, '2.fifo'), 'release');
      await runtime.waitForExecution();
      expect(control.inspect(goalId).goal.approvals).toEqual([]);
      persistControlEvidence('dashboard-follow-up.json', { inspection: control.inspect(goalId), successor,
        verified: control.runtimeBridge!.verifyApplied(applied, applied.acknowledgement!.effectProof!) });
    } finally {
      firstSignal.close();
      secondSignal.close();
      const store = createLocalExecutionStore(path.join(base, 'local-service', 'executions.jsonl'));
      const unfinished = store.recordsForAdapter(runtime.adapter.adapterId).filter((record) => !record.cleanupConfirmed);
      if (unfinished.length > 0) {
        const lease = runtime.controlPlane.acquireSupervisorLease({ ownerToken: randomUUID(), leaseDurationMs: 300_000 });
        try {
          for (const record of unfinished) {
            const result = await runtime.adapter.cancel(randomUUID(), record.handle, 'fixture teardown', lease.fence);
            expect(['cancelled', 'already_terminal']).toContain(result.status);
          }
        } finally { releaseCurrentLease(runtime, lease); }
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
    await exerciseMultiTargetControls();
  }, 1_800_000);
});
