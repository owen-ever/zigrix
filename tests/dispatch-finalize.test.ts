import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema, type ZigrixConfig } from '../src/config/schema.js';
import { dispatchTask } from '../src/orchestration/dispatch.js';
import { collectEvidence } from '../src/orchestration/evidence.js';
import { finalizeTask } from '../src/orchestration/finalize.js';
import { renderReport } from '../src/orchestration/report.js';
import { completeWorker, registerWorker } from '../src/orchestration/worker.js';
import { resolvePaths } from '../src/state/paths.js';
import { bindOrchestratorSession, loadTask, updateTaskStatus } from '../src/state/tasks.js';

function makeTempSetup() {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-dispatch-'));
  const cfg = zigrixConfigSchema.parse({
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
    agents: {
      registry: {
        'orch-main': { label: 'orch-main', role: 'orchestrator', runtime: 'openclaw', enabled: true, metadata: {} },
        'qa-main': { label: 'qa-main', role: 'qa', runtime: 'openclaw', enabled: true, metadata: {} },
        'frontend-main': { label: 'frontend-main', role: 'frontend', runtime: 'openclaw', enabled: true, metadata: {} },
        'backend-main': { label: 'backend-main', role: 'backend', runtime: 'openclaw', enabled: true, metadata: {} },
      },
      orchestration: {
        participants: ['orch-main', 'qa-main', 'frontend-main', 'backend-main'],
        excluded: [],
        orchestratorId: 'orch-main',
      },
    },
  });
  const paths = resolvePaths(cfg);
  return { paths, config: cfg };
}

describe('dispatch and finalize', () => {
  it('dispatches a task with meta.json, spec.md, and boot prompt', () => {
    const { paths, config } = makeTempSetup();
    const result = dispatchTask(paths, config, {
      title: 'Test dispatch',
      description: 'Verify dispatch flow',
      scale: 'simple',
      projectDir: '/tmp/test-project',
      requestedBy: 'test-user',
    }) as Record<string, unknown>;

    expect(result.ok).toBe(true);
    expect(result.taskId).toBeTruthy();
    expect(result.orchestratorPrompt).toBeTruthy();
    expect(String(result.orchestratorPrompt)).toContain('zigrix task start');
    expect(result.orchestratorId).toBe('orch-main');
    expect(result.qaAgentId).toBe('qa-main');

    const taskId = String(result.taskId);

    // Verify meta.json written
    const metaFile = path.join(paths.tasksDir, `${taskId}.meta.json`);
    expect(fs.existsSync(metaFile)).toBe(true);
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as Record<string, unknown>;
    expect(meta.projectDir).toBe('/tmp/test-project');
    expect(meta.requestedBy).toBe('test-user');
    expect(Array.isArray(meta.workPackages)).toBe(true);
    expect(Array.isArray(meta.executionUnits)).toBe(true);
    const executionUnits = meta.executionUnits as Array<Record<string, unknown>>;
    expect(executionUnits.map((unit) => ({
      id: unit.id,
      requiredTests: unit.requiredTests,
    }))).toEqual([
      { id: 'U1', requiredTests: ['validate documented scope, constraints, and edge cases'] },
      { id: 'U2', requiredTests: ['run focused checks for the main implementation slice'] },
      { id: 'U3', requiredTests: ['run the planned QA and regression suite'] },
    ]);
    expect(meta.orchestratorId).toBe('orch-main');
    expect(meta.qaAgentId).toBe('qa-main');

    // Verify spec.md written
    const specFile = path.join(paths.tasksDir, `${taskId}.md`);
    expect(fs.existsSync(specFile)).toBe(true);
    const spec = fs.readFileSync(specFile, 'utf8');
    expect(spec).toContain('Task Spec');
    expect(spec).toContain(taskId);

    // Verify dispatch prompt written
    expect(fs.existsSync(String(result.promptPath))).toBe(true);
    expect(String(result.orchestratorPrompt)).toContain('# orchestrator-agent Rules');
    expect(String(result.orchestratorPrompt)).toContain('zigrix-main-agent-guide');
    expect(result.orchestratorLabel).toBe(`[orch-main] ${taskId}`);
    expect(fs.readFileSync(String(result.promptPath), 'utf8')).toContain('Runtime Task Overlay');
  });

  it('binds real orchestrator session references into task meta', () => {
    const { paths, config } = makeTempSetup();
    const dispatched = dispatchTask(paths, config, {
      title: 'Bind orchestrator test',
      description: 'Verify orchestrator session binding',
      scale: 'simple',
    }) as Record<string, unknown>;
    const taskId = String(dispatched.taskId);

    const bound = bindOrchestratorSession(paths, {
      taskId,
      agentId: 'orch-main',
      sessionKey: 'agent:orch-main:subagent:orch-session-123',
    }) as Record<string, unknown>;

    expect(bound.ok).toBe(true);
    expect(bound.sessionId).toBe('orch-session-123');
    const task = loadTask(paths, taskId);
    expect(task?.orchestratorSessionKey).toBe('agent:orch-main:subagent:orch-session-123');
    expect(task?.orchestratorSessionId).toBe('orch-session-123');
  });

  it('finalizes a complete task with auto-report', () => {
    const { paths, config } = makeTempSetup();
    const dispatched = dispatchTask(paths, config, {
      title: 'Finalize test',
      description: 'Test finalize',
      scale: 'simple',
    }) as Record<string, unknown>;
    const taskId = String(dispatched.taskId);
    const projectDir = String(dispatched.projectDir);

    // Simulate work
    updateTaskStatus(paths, taskId, 'IN_PROGRESS');
    registerWorker(paths, {
      taskId,
      agentId: 'orch-main',
      sessionKey: 'agent:orch-main:subagent:pro-r1',
      runId: 'r1',
      label: `[orch-main] ${taskId}`,
      projectDir,
    });
    completeWorker(paths, { taskId, agentId: 'orch-main', sessionKey: 'agent:orch-main:subagent:pro-r1', runId: 'r1' });
    collectEvidence(paths, { taskId, agentId: 'orch-main', summary: 'orchestrated' });

    registerWorker(paths, {
      taskId,
      agentId: 'qa-main',
      sessionKey: 'agent:qa-main:subagent:qa-r2',
      runId: 'r2',
      label: `[qa-main] ${taskId}`,
      projectDir,
    });
    completeWorker(paths, { taskId, agentId: 'qa-main', sessionKey: 'agent:qa-main:subagent:qa-r2', runId: 'r2' });
    collectEvidence(paths, {
      taskId,
      agentId: 'qa-main',
      summary: 'QA passed',
      verificationMappings: [{ dod: 'qa evidence attached', test: 'tests/dispatch-finalize.test.ts auto-report' }],
    });

    const result = finalizeTask(paths, { taskId, autoReport: true }) as Record<string, unknown>;
    expect(result.ok).toBe(true);
    expect(result.complete).toBe(true);
    expect(result.nextAction).toBeTruthy();

    const task = loadTask(paths, taskId);
    expect(task?.status).toBe('REPORTED');
  });

  it('detects incomplete finalize with missing agents', () => {
    const { paths, config } = makeTempSetup();
    const dispatched = dispatchTask(paths, config, {
      title: 'Incomplete test',
      description: 'Test incomplete finalize',
      scale: 'simple',
    }) as Record<string, unknown>;
    const taskId = String(dispatched.taskId);

    updateTaskStatus(paths, taskId, 'IN_PROGRESS');
    // Only orch-main evidence, no qa-main
    collectEvidence(paths, { taskId, agentId: 'orch-main', summary: 'done' });

    const result = finalizeTask(paths, { taskId, autoReport: true }) as Record<string, unknown>;
    expect(result.ok).toBe(true);
    expect(result.complete).toBe(false);
    expect((result.missingAgents as string[]).length).toBeGreaterThan(0);
  });

  it('uses configurable orchestratorId in execution units and QA completion checks', () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-custom-orch-'));
    const cfg = zigrixConfigSchema.parse({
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
      agents: {
        registry: {
          'custom-orch': { label: 'custom-orch', role: 'orchestrator', runtime: 'openclaw', enabled: true, metadata: {} },
          'custom-qa': { label: 'custom-qa', role: 'qa', runtime: 'openclaw', enabled: true, metadata: {} },
        },
        orchestration: {
          participants: ['custom-orch', 'custom-qa'],
          excluded: [],
          orchestratorId: 'custom-orch',
        },
      },
    });
    const paths = resolvePaths(cfg);

    const result = dispatchTask(paths, cfg, {
      title: 'Custom orchestrator test',
      description: 'Verify custom orchestratorId propagation',
      scale: 'simple',
    }) as Record<string, unknown>;

    expect(result.orchestratorId).toBe('custom-orch');
    expect(result.qaAgentId).toBe('custom-qa');
    expect(String(result.orchestratorPrompt)).toContain('custom-qa');

    const taskId = String(result.taskId);
    const projectDir = String(result.projectDir);
    const metaFile = path.join(paths.tasksDir, `${taskId}.meta.json`);
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as Record<string, unknown>;
    expect(meta.orchestratorId).toBe('custom-orch');
    expect(meta.qaAgentId).toBe('custom-qa');

    const units = meta.executionUnits as Array<{ owner: string }>;
    const orchUnits = units.filter((u) => u.owner === 'custom-orch');
    const qaUnits = units.filter((u) => u.owner === 'custom-qa');
    expect(orchUnits.length).toBeGreaterThan(0);
    expect(qaUnits.length).toBeGreaterThan(0);

    // Verify dynamic QA evidence path (not hardcoded qa-main)
    updateTaskStatus(paths, taskId, 'IN_PROGRESS');
    registerWorker(paths, {
      taskId,
      agentId: 'custom-orch',
      sessionKey: 'agent:custom-orch:subagent:custom-orch-r1',
      runId: 'r1',
      label: `[custom-orch] ${taskId}`,
      projectDir,
    });
    completeWorker(paths, { taskId, agentId: 'custom-orch', sessionKey: 'agent:custom-orch:subagent:custom-orch-r1', runId: 'r1' });
    collectEvidence(paths, { taskId, agentId: 'custom-orch', summary: 'orchestrated' });

    registerWorker(paths, {
      taskId,
      agentId: 'custom-qa',
      sessionKey: 'agent:custom-qa:subagent:custom-qa-r2',
      runId: 'r2',
      label: `[custom-qa] ${taskId}`,
      projectDir,
    });
    completeWorker(paths, { taskId, agentId: 'custom-qa', sessionKey: 'agent:custom-qa:subagent:custom-qa-r2', runId: 'r2' });
    collectEvidence(paths, {
      taskId,
      agentId: 'custom-qa',
      summary: 'QA passed',
      verificationMappings: [{ dod: 'qa evidence attached', test: 'tests/dispatch-finalize.test.ts custom qa' }],
    });

    const finalized = finalizeTask(paths, { taskId, autoReport: true }) as Record<string, unknown>;
    expect(finalized.complete).toBe(true);

    const reportPayload = renderReport(paths, { taskId, recordEvents: false }) as Record<string, unknown>;
    expect(String(reportPayload.report)).toContain('custom-qa evidence 존재');
  });
});
