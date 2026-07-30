import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { runPipeline } from '../src/orchestration/pipeline.js';
import { classifyCoordinatorFailure, coordinateTask, type AgentSessionAdapter } from '../src/runtime/coordinator.js';
import { readAudit } from '../src/state/task-audit.js';
import { createSupervisorRecovery } from '../src/runtime/supervisor.js';
import { listOperationalRequests, resolveBlockRequest, resolveOrchestratorPrincipal } from '../src/state/task-commands.js';
import { resolvePaths } from '../src/state/paths.js';
import { readTaskMetadata } from '../src/state/task-store.js';

function setup() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-runtime-coordinator-'));
  const config = zigrixConfigSchema.parse({
    ...structuredClone(defaultConfig),
    paths: {
      baseDir,
      tasksDir: path.join(baseDir, 'tasks'),
      evidenceDir: path.join(baseDir, 'evidence'),
      promptsDir: path.join(baseDir, 'prompts'),
      eventsFile: path.join(baseDir, 'tasks.jsonl'),
      indexFile: path.join(baseDir, 'index.json'),
      runsDir: path.join(baseDir, 'runs'),
      rulesDir: path.join(baseDir, 'rules'),
    },
  });
  return { paths: resolvePaths(config), baseDir };
}

describe('runtime coordinator', () => {
  it('owns CREATE through REPORT using an injected worker adapter', async () => {
    const { paths, baseDir } = setup();
    const adapter: AgentSessionAdapter = {
      spawnWorker: () => ({ sessionKey: 'worker-key', sessionId: 'worker-session', runId: 'worker-run' }),
      awaitUnitResult: () => ({ payload: { summary: 'completed' } }),
    };

    const result = await coordinateTask({
      paths,
      adapter,
      prepareReport: ({ taskId }) => {
        const snapshot = readTaskMetadata(paths, taskId)!;
        expect(snapshot.status).toBe('IN_PROGRESS');
        expect(snapshot.units[0]?.state).toBe('DONE');
        return { reportDigest: 'report-digest' };
      },
      qaAccepted: true,
      securityAccepted: true,
      pipeline: {
        taskId: 'TASK-20260730-001',
        title: 'Coordinator task',
        description: 'Exercise canonical coordinator',
        projectDir: baseDir,
        orchestratorAgentId: 'orchestrator',
        orchestratorSessionKey: 'orchestrator-key',
        orchestratorSessionId: 'orchestrator-session',
      },
      units: [{
        unitId: 'unit-1', title: 'Unit one', owner: 'worker', eligibleAgents: ['worker'],
        agentId: 'worker', label: 'worker-1', promptDigest: 'prompt-digest',
      }],
    });

    expect(result.status).toBe('REPORTED');
    const snapshot = readTaskMetadata(paths, result.taskId)!;
    expect(snapshot.projectDir).toBe(baseDir);
    expect(snapshot.units[0]?.state).toBe('DONE');
    expect(snapshot.units[0]?.submissions[0]?.decision?.kind).toBe('APPROVED');
  });
  it('retries a failed BIND bootstrap step with the same pipeline input', async () => {
    const { paths, baseDir } = setup();
    let attempts = 0;
    const result = await coordinateTask({
      paths,
      adapter: {
        spawnWorker: () => ({ sessionKey: 'worker-key', sessionId: 'worker-session', runId: 'worker-run' }),
        awaitUnitResult: () => ({ payload: { summary: 'completed' } }),
      },
      pipelineRunner: (runnerPaths, params) => {
        attempts += 1;
        if (attempts === 1) {
          return {
            ok: false,
            taskId: params.taskId,
            operation: 'BIND_ORCHESTRATOR',
            error: { code: 'stale_revision', message: 'retry bind' },
          };
        }
        return runPipeline(runnerPaths, params);
      },
      reportDigest: 'report-digest',
      qaAccepted: true,
      securityAccepted: true,
      pipeline: {
        taskId: 'TASK-20260730-002',
        title: 'Retry bind task',
        description: 'Retry BIND only through the canonical pipeline',
        projectDir: baseDir,
        orchestratorAgentId: 'orchestrator',
        orchestratorSessionKey: 'orchestrator-key',
        orchestratorSessionId: 'orchestrator-session',
      },
      units: [{
        unitId: 'unit-1', title: 'Unit one', owner: 'worker', eligibleAgents: ['worker'],
        agentId: 'worker', label: 'worker-1', promptDigest: 'prompt-digest',
      }],
    });
    expect(attempts).toBe(2);
    expect(result.status).toBe('REPORTED');
  });

  it.each(['BIND_ORCHESTRATOR', 'START'] as const)(
    'recovers a durable %s result and resumes only the missing bootstrap step',
    async (pendingOperation) => {
      const { paths, baseDir } = setup();
      let taskId = '';
      const originalRename = fs.renameSync;
      let injected = false;
      const rename = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
        let operation: unknown;
        try {
          const candidate = JSON.parse(fs.readFileSync(source, 'utf8')) as {
            pendingCommit?: { operation?: unknown };
          };
          operation = candidate.pendingCommit?.operation;
        } catch {
          operation = undefined;
        }
        originalRename(source, destination);
        if (!injected && operation === pendingOperation) {
          injected = true;
          throw new Error(`injected lost ${pendingOperation} result`);
        }
      });

      try {
        const result = await coordinateTask({
          paths,
          adapter: {
            spawnWorker: () => ({ sessionKey: 'worker-key', sessionId: 'worker-session', runId: 'worker-run' }),
            awaitUnitResult: () => ({ payload: { summary: 'completed after bootstrap recovery' } }),
          },
          reportDigest: 'report-digest',
          qaAccepted: true,
          securityAccepted: true,
          pipeline: {
            title: 'Pending bootstrap recovery',
            description: `Recover a durable ${pendingOperation} without replay`,
            projectDir: baseDir,
            orchestratorAgentId: 'orchestrator',
            orchestratorSessionKey: 'orchestrator-key',
            orchestratorSessionId: 'orchestrator-session',
          },
          units: [{
            unitId: 'unit-1', title: 'Unit one', owner: 'worker', eligibleAgents: ['worker'],
            agentId: 'worker', label: 'worker-1', promptDigest: 'prompt-digest',
          }],
        });
        taskId = result.taskId;
        expect(result.status).toBe('REPORTED');
      } finally {
        rename.mockRestore();
      }

      expect(injected).toBe(true);
      const snapshot = readTaskMetadata(paths, taskId)!;
      expect(snapshot.orchestrator?.bindingEpoch).toBe(1);
      expect(snapshot.status).toBe('REPORTED');
      const audit = readAudit(paths).events;
      expect([...new Set(audit.map((event) => event.taskId))]).toEqual([taskId]);
      expect(audit.filter((event) => event.taskId === taskId && event.command === 'BIND_ORCHESTRATOR')).toHaveLength(1);
      expect(audit.filter((event) => event.taskId === taskId && event.command === 'START')).toHaveLength(1);
    },
  );

  it('does not retry a terminal bootstrap rejection', async () => {
    const { paths, baseDir } = setup();
    let attempts = 0;
    const operation = coordinateTask({
      paths,
      adapter: {
        spawnWorker: () => ({ sessionKey: 'worker-key', sessionId: 'worker-session', runId: 'worker-run' }),
        awaitUnitResult: () => ({ payload: { summary: 'unused' } }),
      },
      pipelineRunner: () => {
        attempts += 1;
        return {
          ok: false,
          taskId: 'TASK-20260730-TERMINAL',
          operation: 'CREATE_TASK',
          error: { code: 'task_exists', message: 'terminal conflict' },
        };
      },
      reportDigest: 'report-digest',
      qaAccepted: true,
      securityAccepted: true,
      pipeline: {
        taskId: 'TASK-20260730-TERMINAL',
        title: 'Terminal bootstrap',
        description: 'Do not retry a terminating bootstrap failure',
        projectDir: baseDir,
        orchestratorAgentId: 'orchestrator',
        orchestratorSessionKey: 'orchestrator-key',
        orchestratorSessionId: 'orchestrator-session',
      },
      units: [],
    });

    await expect(operation).rejects.toMatchObject({ kind: 'terminating', operation: 'CREATE_TASK' });
    expect(attempts).toBe(1);
  });

  it('rejects a pipeline that persists a different orchestrator binding', async () => {
    const { paths, baseDir } = setup();
    let workerSpawns = 0;
    const operation = coordinateTask({
      paths,
      adapter: {
        spawnWorker: () => {
          workerSpawns += 1;
          return { sessionKey: 'worker-key', sessionId: 'worker-session', runId: 'worker-run' };
        },
        awaitUnitResult: () => ({ payload: { summary: 'unused' } }),
      },
      pipelineRunner: (runnerPaths, params) => runPipeline(runnerPaths, {
        ...params,
        orchestratorSessionId: 'unexpected-session',
      }),
      reportDigest: 'report-digest',
      qaAccepted: true,
      securityAccepted: true,
      pipeline: {
        taskId: 'TASK-20260730-WRONG-BINDING',
        title: 'Wrong binding',
        description: 'Reject a replaced runtime binding',
        projectDir: baseDir,
        orchestratorAgentId: 'orchestrator',
        orchestratorSessionKey: 'orchestrator-key',
        orchestratorSessionId: 'expected-session',
      },
      units: [{
        unitId: 'unit-1', title: 'Unit one', owner: 'worker', eligibleAgents: ['worker'],
        agentId: 'worker', label: 'worker-1', promptDigest: 'prompt-digest',
      }],
    });

    await expect(operation).rejects.toMatchObject({
      kind: 'runtime_replaced',
      operation: 'BIND_ORCHESTRATOR',
      code: 'orchestrator_binding_mismatch',
    });
    expect(workerSpawns).toBe(0);
  });
  it('does not blindly replay provider recovery after an ambiguous committed ACK/rebind', async () => {
    const { paths, baseDir } = setup();
    const recovery = createSupervisorRecovery(paths);
    const calls: string[] = [];
    const operation = coordinateTask({
      paths,
      adapter: {
        spawnWorker: () => ({ sessionKey: 'worker-key', sessionId: 'worker-session', runId: 'worker-run' }),
        awaitUnitResult: () => ({ payload: { summary: 'completed after recovery' } }),
      },
      supervisorRecovery: {
        async requestProviderBlock(input) {
          calls.push('request');
          await recovery.requestProviderBlock(input);
        },
        async ackAndRebind(input) {
          calls.push('ack');
          await recovery.ackAndRebind(input);
          throw new Error('inject lost response after ack and rebind committed');
        },
        async resumeWithMarker(input) {
          calls.push('resume');
          await recovery.resumeWithMarker(input);
        },
      },
      providerRecovery: { reason: 'provider_auth', requestId: 'recovery-request-1', provider: 'codex' },
      reportDigest: 'report-digest',
      qaAccepted: true,
      securityAccepted: true,
      pipeline: {
        taskId: 'TASK-20260730-RECOVERY',
        title: 'Provider recovery task',
        description: 'Does not replay an ambiguous provider recovery mutation',
        projectDir: baseDir,
        orchestratorAgentId: 'orchestrator',
        orchestratorSessionKey: 'orchestrator-key',
        orchestratorSessionId: 'orchestrator-session',
      },
      units: [{
        unitId: 'unit-1', title: 'Unit one', owner: 'worker', eligibleAgents: ['worker'],
        agentId: 'worker', label: 'worker-1', promptDigest: 'prompt-digest',
      }],
    });

    await expect(operation).rejects.toMatchObject({ kind: 'partial_commit', operation: 'PROVIDER_RECOVERY' });
    expect(calls).toEqual(['request', 'ack']);
    expect(readTaskMetadata(paths, 'TASK-20260730-RECOVERY')?.orchestrator?.bindingEpoch).toBe(2);
  });
  it('resumes rebind after ACK committed separately and keeps repeated recovery idempotent', async () => {
    const { paths, baseDir } = setup();
    const taskId = 'TASK-20260730-PARTIAL-ACK';
    const pipeline = runPipeline(paths, {
      taskId,
      title: 'Partial provider recovery',
      description: 'Exercise independently resumable ACK and rebind',
      projectDir: baseDir,
      orchestratorAgentId: 'orchestrator',
      orchestratorSessionKey: 'orchestrator-key',
      orchestratorSessionId: 'orchestrator-session',
    });
    expect(pipeline.ok).toBe(true);

    const recovery = createSupervisorRecovery(paths);
    const recoveryInput = {
      taskId,
      reason: 'provider_quota' as const,
      requestId: 'external-provider-request',
      provider: 'codex' as const,
    };
    await recovery.requestProviderBlock(recoveryInput);
    const request = listOperationalRequests(paths, taskId).find((item) => item.reason === 'provider_quota');
    expect(request).toBeDefined();

    const beforeAck = readTaskMetadata(paths, taskId)!;
    const ack = resolveBlockRequest(paths, taskId, {
      operation: 'ACK_BLOCK_REQUEST',
      commandId: 'partial-ack-command',
      expectedRevision: beforeAck.revision,
      requestId: request!.requestId,
      on_behalf_of_orchestrator: {
        actor: 'supervisor',
        reason: 'provider_quota',
        requestId: request!.requestId,
      },
    }, resolveOrchestratorPrincipal(beforeAck, beforeAck.orchestrator!));
    expect(ack.ok).toBe(true);
    expect(readTaskMetadata(paths, taskId)?.orchestrator?.bindingEpoch).toBe(1);

    const rebindInput = {
      ...recoveryInput,
      orchestratorAgentId: 'orchestrator',
      sessionKey: 'orchestrator-key',
      sessionId: 'orchestrator-session',
    };
    await recovery.ackAndRebind(rebindInput);
    await recovery.ackAndRebind(rebindInput);
    expect(readTaskMetadata(paths, taskId)?.orchestrator?.bindingEpoch).toBe(2);

    await recovery.resumeWithMarker(recoveryInput);
    await recovery.resumeWithMarker(recoveryInput);
    expect(readTaskMetadata(paths, taskId)?.status).toBe('IN_PROGRESS');
  });

  it('classifies submission_not_current as terminal rather than retryable', () => {
    expect(classifyCoordinatorFailure({
      ok: false,
      outcome: 'rejected',
      snapshotUnchanged: true,
      error: { code: 'submission_not_current', message: 'submission is no longer current' },
    })).toBe('terminating');
  });
});
