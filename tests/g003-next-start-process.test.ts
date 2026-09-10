import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createBrokerBackedOneShotRuntime } from '../src/runtime/broker-reconciler.js';
import { LocalProcessRuntimeAdapter, createLocalExecutionStore, type LocalLaunchProfile } from '../src/runtime/local-process-adapter.js';
import { validateDispatchContext, type DispatchContext } from '../src/orchestration/dispatch.js';
import type { RuntimeTerminalResult } from '../src/runtime/adapter.js';

it.each(['ignored', 'acknowledged'] as const)('keeps next-start status truthful when actual contained input is %s', async mode => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-next-start-process-')));
  const cwd = path.join(base, 'worktree');
  fs.mkdirSync(cwd);
  const durableRoot = path.join(base, 'broker');
  const storePath = path.join(base, 'executions.json');
  const runtime = createBrokerBackedOneShotRuntime({ durableRoot });
  const fence = { ownerToken: 'real-next-start', generation: 1 };
  const events = new EventEmitter();
  const processFinished = once(events, 'input-path', { signal: AbortSignal.timeout(15000) });
  const context: DispatchContext = { goalId: 'goal', taskId: 'task', unitId: 'unit', dispatchId: 'first', dispatchGeneration: 1,
    goalRevision: 0, factsSchemaVersion: 1, factsSourceRevision: 0, factsSnapshotHash: 'a'.repeat(64),
    executionPlanHash: 'b'.repeat(64), executionPlanVersion: 1, dependencySnapshot: [], gateSnapshot: [],
    adapterCapability: { adapterId: 'local-process', capabilityId: 'argv-one-shot' },
    repositoryBinding: { repositoryId: 'repo', headSha: 'c'.repeat(40) },
    worktreeBinding: { worktreeId: 'worktree', repositoryId: 'repo', baseSha: 'c'.repeat(40), headSha: 'c'.repeat(40) },
    acknowledgedNextStartInstructions: [] };
  const next = validateDispatchContext({ ...context, dispatchId: 'second', dispatchGeneration: 2, acknowledgedNextStartInstructions: ['follow-up'] });
  const inputContent = `${JSON.stringify({ schemaVersion: 1, kind: 'runtime_dispatch_input', context: next,
    instructions: [{ effectId: 'follow-up', instruction: 'raw next-start payload' }] })}\n`;
  const expectedInputPath = path.join(`${storePath}.inputs`, `${createHash('sha256').update(JSON.stringify(inputContent)).digest('hex')}.json`);
  const consumeArgs = mode === 'acknowledged' ? [expectedInputPath, `${expectedInputPath}.ack`] : ['ZIGRIX_DISPATCH_CONTEXT_PATH'];
  const profiles: LocalLaunchProfile[] = [
    { id: 'wait', executable: '/usr/bin/tail', args: ['-f', '/dev/null'] },
    { id: 'consume', executable: mode === 'acknowledged' ? '/bin/cp' : '/usr/bin/printenv', args: consumeArgs },
  ].map(({ id, executable, args }) => {
    const canonical = fs.realpathSync(executable);
    const stat = fs.statSync(canonical, { bigint: true });
    return { profileId: id, executable: canonical, executableKind: 'native',
      executableIdentity: { realpath: canonical, dev: String(stat.dev), ino: String(stat.ino),
        contentSha256: createHash('sha256').update(fs.readFileSync(canonical)).digest('hex') },
      allowedArgumentVectors: [args], fixedEnv: {}, allowedWorktreeRoots: [cwd] };
  });
  const create = () => new LocalProcessRuntimeAdapter({
    bindings: [{ repositoryId: 'repo', worktreeId: 'worktree', cwd }], profiles,
    store: createLocalExecutionStore(storePath), restartReconciler: runtime.restartReconciler,
    resolveInvocation: input => input.dispatchGeneration === 1
      ? { profileId: 'wait', args: ['-f', '/dev/null'], timeoutMs: 15000 }
      : { profileId: 'consume', args: consumeArgs, timeoutMs: 15000 },
    verifyWorktree: input => {
      const stat = fs.statSync(cwd, { bigint: true });
      return { canonicalCwd: cwd, repositoryId: 'repo', worktreeId: 'worktree',
        repositoryHeadSha: input.repositoryBinding.headSha, baseSha: input.worktreeBinding.baseSha,
        headSha: input.worktreeBinding.headSha, clean: true, registered: true,
        ancestry: [{ path: cwd, dev: String(stat.dev), ino: String(stat.ino) }] };
    },
    runner: async request => {
      const result = await runtime.runner(request);
      if (path.basename(request.argv[0] ?? '') !== 'tail') events.emit('input-path', request.env.ZIGRIX_DISPATCH_CONTEXT_PATH);
      return result;
    },
  });
  const request = (input: DispatchContext) => ({ operationKey: `start-${input.dispatchId}`, context: input,
    fence: { goalRevision: input.goalRevision, factsSchemaVersion: input.factsSchemaVersion,
      factsSourceRevision: input.factsSourceRevision, factsSnapshotHash: input.factsSnapshotHash, supervisorFence: fence } });
  try {
    const first = create();
    const original = await first.start(request(context));
    const effect = { effectId: 'follow-up', goalId: context.goalId, taskId: context.taskId, unitId: context.unitId,
      dispatchId: context.dispatchId, dispatchGeneration: 1, kind: 'instruction' as const,
      delivery: 'next_start' as const, instruction: 'raw next-start payload', createdAt: new Date().toISOString() };
    const queued = await first.applyEffect('effect-follow-up', original.handle, effect, fence);
    expect(queued.status).toBe('queued');
    expect((await first.cancel('cancel-first', original.handle, 'restart for instruction', fence)).status).toBe('cancelled');
    const restarted = create();
    const started = await restarted.start(request(next));
    const [inputPath] = await processFinished;
    expect(typeof inputPath).toBe('string');
    const input = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
    expect(input).toMatchObject({ context: next, instructions: [{ effectId: effect.effectId, instruction: effect.instruction }] });
    const receipt = await restarted.lookupEffectReceipt('effect-follow-up', fence);
    if (mode === 'ignored') expect(receipt).toEqual(queued);
    else expect(receipt).toMatchObject({ ...queued, status: 'applied', acknowledgedAt: expect.any(String) });
    const observation = await restarted.observe(started.handle, fence);
    expect(observation.terminalResult).toMatchObject({ status: 'succeeded', cleanupConfirmed: true } satisfies Partial<RuntimeTerminalResult>);
  } finally {
    for (const record of createLocalExecutionStore(storePath).executions.values()) {
      if (record.brokerAuthority !== null) runtime.restartReconciler.reap(record.brokerAuthority);
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
}, 20000);
