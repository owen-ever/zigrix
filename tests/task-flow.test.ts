import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { mergeEvidence } from '../src/orchestration/evidence.js';
import { finalizeTask } from '../src/orchestration/finalize.js';
import { runPipeline } from '../src/orchestration/pipeline.js';
import { completeWorker, prepareWorker, registerWorker } from '../src/orchestration/worker.js';
import {
  bindInitialOrchestrator,
  executeTaskCommand,
  resolveOrchestratorPrincipal,
} from '../src/state/task-commands.js';
import type { CommitResult, TaskMetadataV2 } from '../src/state/task-model.js';
import { resolvePaths } from '../src/state/paths.js';
import { readTaskMetadata } from '../src/state/task-store.js';
import { createTask, listTaskEvents, loadTask, recordTaskProgress } from '../src/state/tasks.js';

function makeTempSetup() {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-task-flow-'));
  const config = zigrixConfigSchema.parse({
    ...structuredClone(defaultConfig),
    paths: {
      baseDir: tmpBase,
      tasksDir: path.join(tmpBase, 'tasks'),
      evidenceDir: path.join(tmpBase, 'evidence'),
      promptsDir: path.join(tmpBase, 'prompts'),
      eventsFile: path.join(tmpBase, 'tasks.jsonl'),
      indexFile: path.join(tmpBase, 'index.json'),
      runsDir: path.join(tmpBase, 'runs'),
      rulesDir: path.join(tmpBase, 'rules'),
    },
  });
  const paths = resolvePaths(config);
  return { paths, config };
}

function committed(result: CommitResult): TaskMetadataV2 {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.snapshot;
}

describe('task parity flow', () => {
  it('supports CREATE -> BIND -> START -> PREPARE -> REGISTER -> SUBMIT -> APPROVE -> FINALIZE -> REPORT', () => {
    const { paths, config } = makeTempSetup();
    const taskId = 'TASK-20260713-101';
    const orchestrator = {
      agentId: 'orch-main',
      sessionKey: 'agent:orch-main:subagent:orch-flow-001',
      sessionId: 'orch-flow-001',
    };

    const created = committed(createTask(paths, {
      commandId: 'task-flow-create-101',
      taskId,
      title: 'Parity task',
      description: 'Check TS parity flow',
      scale: 'normal',
      requiredAgents: ['qa-main'],
      reviewPolicy: {
        qa: { required: true, agentId: 'qa-main' },
        security: { required: false, agentIds: [] },
      },
    }));
    expect(created.status).toBe('OPEN');

    const bound = committed(bindInitialOrchestrator(paths, taskId, {
      operation: 'BIND_ORCHESTRATOR',
      commandId: 'task-flow-bind-101',
      expectedRevision: created.revision,
      ...orchestrator,
      eligibleAgentIds: ['orch-main'],
    }));
    const principal = resolveOrchestratorPrincipal(bound, {
      ...orchestrator,
      bindingEpoch: bound.orchestrator!.bindingEpoch,
    });
    const started = committed(executeTaskCommand(paths, taskId, {
      operation: 'START',
      commandId: 'task-flow-start-101',
      expectedRevision: bound.revision,
    }, principal));
    const progress = recordTaskProgress(paths, { taskId, actor: 'zigrix', message: 'kickoff' });
    expect(progress?.event).toBe('progress_report');

    const prepared = prepareWorker(paths, config, {
      taskId,
      unitId: 'qa-unit',
      agentId: 'qa-main',
      description: 'Run QA',
      projectDir: '/tmp/zigrix-task-flow-project',
      eligibleAgents: ['qa-main'],
      orchestratorAgentId: orchestrator.agentId,
      orchestratorSessionKey: orchestrator.sessionKey,
      orchestratorSessionId: orchestrator.sessionId,
      bindingEpoch: principal.bindingEpoch,
      expectedRevision: started.revision,
      commandId: 'task-flow-prepare-101',
    });
    expect(prepared?.ok).toBe(true);
    const assignmentEpoch = Number(prepared?.assignmentEpoch);

    const registered = registerWorker(paths, {
      taskId,
      unitId: 'qa-unit',
      assignmentEpoch,
      agentId: 'qa-main',
      sessionKey: 'agent:qa-main:subagent:qa-run-001',
      sessionId: 'qa-run-001',
      runId: 'run-001',
      label: `[qa-main] ${taskId}`,
      projectDir: '/tmp/zigrix-task-flow-project',
      orchestratorAgentId: orchestrator.agentId,
      orchestratorSessionKey: orchestrator.sessionKey,
      orchestratorSessionId: orchestrator.sessionId,
      bindingEpoch: principal.bindingEpoch,
      expectedRevision: Number(prepared?.revision),
      commandId: 'task-flow-register-101',
    });
    expect(registered?.status).toBe('dispatched');

    const submitted = completeWorker(paths, {
      taskId,
      unitId: 'qa-unit',
      assignmentEpoch,
      agentId: 'qa-main',
      sessionKey: 'agent:qa-main:subagent:qa-run-001',
      sessionId: 'qa-run-001',
      runId: 'run-001',
      evidence: {
        schemaVersion: 1,
        agentId: 'spoofed-agent',
        evidence: {
          summary: 'QA passed',
          verification: {
            mappings: [{ dod: 'qa evidence attached', test: 'tests/task-flow.test.ts parity flow' }],
          },
        },
      },
      expectedRevision: Number(registered?.revision),
      commandId: 'task-flow-submit-101',
    });
    expect(submitted?.status).toBe('SUBMITTED');
    expect(path.isAbsolute(String(submitted?.evidencePath))).toBe(true);
    expect(String(submitted?.evidencePath).startsWith(`${path.resolve(paths.evidenceDir)}${path.sep}`)).toBe(true);
    expect(fs.existsSync(String(submitted?.evidencePath))).toBe(true);
    expect(path.isAbsolute(String(submitted?.artifactPath))).toBe(false);

    const afterSubmit = readTaskMetadata(paths, taskId)!;
    const submission = afterSubmit.units[0].submissions[0];
    const approved = committed(executeTaskCommand(paths, taskId, {
      operation: 'APPROVE_UNIT_RESULT',
      commandId: 'task-flow-approve-101',
      expectedRevision: afterSubmit.revision,
      unitId: 'qa-unit',
      submissionId: submission.id,
      digest: submission.digest,
      artifactPath: submission.artifactPath,
    }, principal));
    expect(approved.units[0].state).toBe('DONE');

    const merged = mergeEvidence(paths, { taskId, requireQa: true, qaAgentId: 'qa-main' });
    expect(merged?.complete).toBe(true);
    expect(merged?.identityDiagnostics).toEqual([
      expect.objectContaining({
        payloadAgentId: 'spoofed-agent',
        storedAgentId: 'qa-main',
      }),
    ]);

    const finalized = finalizeTask(paths, {
      taskId,
      autoReport: true,
      ...orchestrator,
      bindingEpoch: principal.bindingEpoch,
      expectedRevision: approved.revision,
      commandId: 'task-flow-finalize-101',
      reportCommandId: 'task-flow-report-101',
    });
    expect(finalized?.complete).toBe(true);
    expect(loadTask(paths, taskId)?.status).toBe('REPORTED');

    const events = listTaskEvents(paths, taskId);
    expect(events.length).toBeGreaterThan(0);
  });

  it('does not commit PREPARE when prompt staging fails or damage an existing prompt', () => {
    const { paths, config } = makeTempSetup();
    const taskId = 'TASK-20260713-104';
    const orchestrator = {
      agentId: 'orch-main',
      sessionKey: 'agent:orch-main:subagent:orch-flow-104',
      sessionId: 'orch-flow-104',
    };
    const created = committed(createTask(paths, {
      commandId: 'task-flow-create-104',
      taskId,
      title: 'Prompt staging task',
      description: 'Prompt staging failure must not mutate state',
    }));
    const bound = committed(bindInitialOrchestrator(paths, taskId, {
      operation: 'BIND_ORCHESTRATOR',
      commandId: 'task-flow-bind-104',
      expectedRevision: created.revision,
      ...orchestrator,
      eligibleAgentIds: ['orch-main'],
    }));
    const principal = resolveOrchestratorPrincipal(bound, {
      ...orchestrator,
      bindingEpoch: bound.orchestrator!.bindingEpoch,
    });
    const started = committed(executeTaskCommand(paths, taskId, {
      operation: 'START',
      commandId: 'task-flow-start-104',
      expectedRevision: bound.revision,
    }, principal));
    const promptPath = path.join(paths.promptsDir, `${taskId}-qa-unit-qa-main.md`);
    fs.mkdirSync(paths.promptsDir, { recursive: true });
    fs.writeFileSync(promptPath, 'existing prompt\n');

    const write = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((() => {
      throw new Error('prompt disk failure');
    }) as typeof fs.writeFileSync);
    try {
      expect(() => prepareWorker(paths, config, {
        taskId,
        unitId: 'qa-unit',
        agentId: 'qa-main',
        description: 'Run QA',
        projectDir: '/tmp/zigrix-task-flow-project',
        eligibleAgents: ['qa-main'],
        orchestratorAgentId: orchestrator.agentId,
        orchestratorSessionKey: orchestrator.sessionKey,
        orchestratorSessionId: orchestrator.sessionId,
        bindingEpoch: principal.bindingEpoch,
        expectedRevision: started.revision,
        commandId: 'task-flow-prepare-104',
      })).toThrow(/prompt disk failure/);
    } finally {
      write.mockRestore();
    }

    const unchanged = readTaskMetadata(paths, taskId)!;
    expect(unchanged.revision).toBe(started.revision);
    expect(unchanged.units).toEqual([]);
    expect(fs.readFileSync(promptPath, 'utf8')).toBe('existing prompt\n');
    expect(fs.readdirSync(paths.promptsDir)).toEqual([path.basename(promptPath)]);
  });
  it('rejects inline pipeline evidence even with an exact orchestrator binding', () => {
    const { paths } = makeTempSetup();
    expect(() => runPipeline(paths, {
      taskId: 'TASK-20260713-102',
      title: 'Pipeline bypass task',
      description: 'Pipeline inline evidence bypass test',
      requiredAgents: ['qa-main'],
      evidenceSummaries: ['qa-main=Looks good'],
      orchestratorAgentId: 'orch-main',
      orchestratorSessionKey: 'agent:orch-main:subagent:pipeline-102',
      orchestratorSessionId: 'pipeline-102',
    })).toThrow(/inline evidence cannot bypass PREPARE_WORKER and REGISTER_WORKER/);
  });

  it('rejects requireQa before task creation when no QA identity is bound', () => {
    const { paths } = makeTempSetup();
    const taskId = 'TASK-20260713-105';

    expect(() => runPipeline(paths, {
      taskId,
      title: 'Missing QA binding',
      description: 'QA policy must bind an exact identity',
      requiredAgents: ['worker-main'],
      requireQa: true,
      securityAgentIds: [],
      orchestratorAgentId: 'orch-main',
      orchestratorSessionKey: 'agent:orch-main:subagent:pipeline-105',
      orchestratorSessionId: 'pipeline-105',
    })).toThrow(/requireQa requires a concrete qaAgentId/);
    expect(readTaskMetadata(paths, taskId)).toBeNull();
  });

  it('rejects review identities outside requiredAgents before task creation', () => {
    const { paths } = makeTempSetup();
    const taskId = 'TASK-20260713-106';

    expect(() => runPipeline(paths, {
      taskId,
      title: 'Ineligible review binding',
      description: 'Review identities must be authoritative required agents',
      requiredAgents: ['qa-main'],
      requireQa: true,
      qaAgentId: 'qa-main',
      requireSecurity: true,
      securityAgentIds: ['security-main'],
      orchestratorAgentId: 'orch-main',
      orchestratorSessionKey: 'agent:orch-main:subagent:pipeline-106',
      orchestratorSessionId: 'pipeline-106',
    })).toThrow(/review agent identities must be present in requiredAgents: security-main/);
    expect(readTaskMetadata(paths, taskId)).toBeNull();
  });

  it('runs the bound pipeline through CREATE -> BIND -> START without bypassing worker commands', () => {
    const { paths } = makeTempSetup();
    const result = runPipeline(paths, {
      taskId: 'TASK-20260713-103',
      title: 'Pipeline task',
      description: 'Pipeline test',
      requiredAgents: ['qa-main', 'security-main'],
      requireQa: true,
      requireSecurity: true,
      qaAgentId: 'qa-main',
      securityAgentIds: ['security-main'],
      autoReport: true,
      recordFeedback: true,
      orchestratorAgentId: 'orch-main',
      orchestratorSessionKey: 'agent:orch-main:subagent:pipeline-103',
      orchestratorSessionId: 'pipeline-103',
    });
    expect(result.ok).toBe(true);
    expect(result.complete).toBe(false);
    expect(result.status).toBe('IN_PROGRESS');
    expect(result.orchestrator).toMatchObject({
      agentId: 'orch-main',
      sessionKey: 'agent:orch-main:subagent:pipeline-103',
      sessionId: 'pipeline-103',
    });
    expect(loadTask(paths, 'TASK-20260713-103')?.requiredAgents).toEqual([
      'orch-main',
      'qa-main',
      'security-main',
    ]);
    expect(readTaskMetadata(paths, 'TASK-20260713-103')?.reviewPolicy).toEqual({
      qa: { required: true, agentId: 'qa-main' },
      security: { required: true, agentIds: ['security-main'] },
    });
    expect(result.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ step: 'task_create' }),
      expect.objectContaining({ step: 'orchestrator_bind' }),
      expect.objectContaining({ step: 'task_start' }),
    ]));
  });
});
