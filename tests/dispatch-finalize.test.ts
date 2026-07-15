import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { dispatchTask } from '../src/orchestration/dispatch.js';
import { finalizeTask } from '../src/orchestration/finalize.js';
import * as reportModule from '../src/orchestration/report.js';
import {
  bindInitialOrchestrator,
  createTask,
  executeTaskCommand,
  resolveOrchestratorPrincipal,
  resolveWorkerPrincipal,
} from '../src/state/task-commands.js';
import type {
  CommitResult,
  OrchestratorPrincipal,
  TaskMetadataV2,
} from '../src/state/task-model.js';
import { resolvePaths, type ZigrixPaths } from '../src/state/paths.js';
import { loadTask } from '../src/state/tasks.js';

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
        'security-main': { label: 'security-main', role: 'security', runtime: 'openclaw', enabled: true, metadata: {} },
      },
      orchestration: {
        participants: ['orch-main', 'qa-main', 'frontend-main', 'backend-main', 'security-main'],
        excluded: [],
        orchestratorId: 'orch-main',
      },
    },
  });
  const paths = resolvePaths(cfg);
  return { paths, config: cfg };
}

function committed(result: CommitResult): TaskMetadataV2 {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.snapshot;
}

function bindAndStart(
  paths: ZigrixPaths,
  taskId: string,
  agentId: string,
  eligibleAgentIds: string[],
): { snapshot: TaskMetadataV2; principal: OrchestratorPrincipal } {
  const created = loadTask(paths, taskId)!;
  const sessionId = `${agentId}-session`;
  const sessionKey = `agent:${agentId}:subagent:${sessionId}`;
  const bound = committed(bindInitialOrchestrator(paths, taskId, {
    operation: 'BIND_ORCHESTRATOR',
    commandId: `${taskId}-bind`,
    expectedRevision: created.revision,
    agentId,
    sessionKey,
    sessionId,
    eligibleAgentIds,
  }));
  const principal = resolveOrchestratorPrincipal(bound, {
    agentId,
    sessionKey,
    sessionId,
    bindingEpoch: bound.orchestrator!.bindingEpoch,
  });
  const snapshot = committed(executeTaskCommand(paths, taskId, {
    operation: 'START',
    commandId: `${taskId}-start`,
    expectedRevision: bound.revision,
  }, principal));
  return { snapshot, principal };
}

function completeAcceptedUnit(
  paths: ZigrixPaths,
  snapshot: TaskMetadataV2,
  principal: OrchestratorPrincipal,
  unitId: string,
  agentId: string,
  verificationMappings: Array<{ dod: string; test: string }> = [],
  securityDisposition?: string,
): TaskMetadataV2 {
  const label = `[${agentId}] ${snapshot.taskId}`;
  const projectDir = '/tmp/test-project';
  const prepared = committed(executeTaskCommand(paths, snapshot.taskId, {
    operation: 'PREPARE_WORKER',
    commandId: `${snapshot.taskId}-${unitId}-prepare`,
    expectedRevision: snapshot.revision,
    unitId,
    title: `${agentId} work`,
    owner: agentId,
    eligibleAgents: [agentId],
    agentId,
    label,
    projectDir,
    promptDigest: `${unitId}-prompt-digest`,
  }, principal));
  const assignmentEpoch = prepared.units.find((unit) => unit.id === unitId)!.currentAssignmentEpoch!;
  const sessionId = `${unitId}-session`;
  const sessionKey = `agent:${agentId}:subagent:${sessionId}`;
  const runId = `${unitId}-run`;
  const registered = committed(executeTaskCommand(paths, snapshot.taskId, {
    operation: 'REGISTER_WORKER',
    commandId: `${snapshot.taskId}-${unitId}-register`,
    expectedRevision: prepared.revision,
    unitId,
    assignmentEpoch,
    agentId,
    label,
    projectDir,
    sessionKey,
    sessionId,
    runId,
  }, principal));
  const worker = resolveWorkerPrincipal(registered, {
    agentId,
    sessionKey,
    sessionId,
    runId,
    unitId,
    assignmentEpoch,
  });
  const submitted = committed(executeTaskCommand(paths, snapshot.taskId, {
    operation: 'SUBMIT_UNIT_RESULT',
    commandId: `${snapshot.taskId}-${unitId}-submit`,
    expectedRevision: registered.revision,
    unitId,
    assignmentEpoch,
    payload: {
      agentId,
      evidence: {
        summary: `${agentId} completed`,
        verification: { dodItems: [], testCases: [], mappings: verificationMappings },
        ...(securityDisposition ? { securityDisposition } : {}),
      },
    },
  }, worker));
  const submission = submitted.units.find((unit) => unit.id === unitId)!.submissions[0];
  return committed(executeTaskCommand(paths, snapshot.taskId, {
    operation: 'APPROVE_UNIT_RESULT',
    commandId: `${snapshot.taskId}-${unitId}-approve`,
    expectedRevision: submitted.revision,
    unitId,
    submissionId: submission.id,
    digest: submission.digest,
    artifactPath: submission.artifactPath,
  }, principal));
}

describe('dispatch and finalize', () => {
  it('dispatches an OPEN task that explicitly requires orchestrator binding', () => {
    const { paths, config } = makeTempSetup();
    const taskId = 'TASK-20260713-201';
    const result = dispatchTask(paths, config, {
      taskId,
      title: 'Test dispatch',
      description: 'Verify dispatch flow',
      scale: 'simple',
      projectDir: '/tmp/test-project',
      requestedBy: 'test-user',
    });

    expect(result).toMatchObject({
      ok: true,
      taskId,
      status: 'OPEN',
      revision: 0,
      bindingRequired: true,
      orchestratorId: 'orch-main',
      qaAgentId: 'qa-main',
    });
    expect(result.nextAction).toMatchObject({
      operation: 'BIND_ORCHESTRATOR',
      agentId: 'orch-main',
      expectedRevision: 0,
      requiredIdentity: ['sessionKey', 'sessionId'],
    });
    expect(String(result.orchestratorPrompt)).toContain('zigrix task start');

    const metaFile = path.join(paths.tasksDir, `${taskId}.meta.json`);
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as Record<string, unknown>;
    expect(meta).toMatchObject({
      schemaVersion: 2,
      taskId,
      status: 'OPEN',
      projectDir: '/tmp/test-project',
      requestedBy: 'test-user',
      reviewPolicy: {
        qa: { required: true, agentId: 'qa-main' },
        security: { required: false, agentIds: [] },
      },
    });
    expect(meta.orchestrator).toBeUndefined();

    expect(fs.existsSync(String(result.promptPath))).toBe(true);
    expect(String(result.orchestratorPrompt)).toContain('# orchestrator-agent Rules');
    expect(String(result.orchestratorPrompt)).toContain('zigrix-main-agent-guide');
    expect(result.orchestratorLabel).toBe(`[orch-main] ${taskId}`);
    expect(fs.readFileSync(String(result.promptPath), 'utf8')).toContain('Runtime Task Overlay');
  });

  it('persists scale-selected review identities and rejects caller relabeling', () => {
    const { paths, config } = makeTempSetup();
    const taskId = 'TASK-20260713-209';
    const dispatched = dispatchTask(paths, config, {
      taskId,
      title: 'Immutable review policy',
      description: 'Review identities are selected before task creation',
      scale: 'risky',
    });
    expect(dispatched.reviewPolicy).toEqual({
      qa: { required: true, agentId: 'qa-main' },
      security: { required: true, agentIds: ['security-main'] },
    });
    expect(dispatched.baselineRequiredAgents).toEqual(
      expect.arrayContaining(['orch-main', 'qa-main', 'security-main']),
    );

    const started = bindAndStart(
      paths,
      taskId,
      'orch-main',
      dispatched.baselineRequiredAgents as string[],
    );
    const result = finalizeTask(paths, {
      taskId,
      autoReport: false,
      qaAgentId: 'frontend-main',
      securityAgentIds: ['security-main'],
      agentId: started.principal.agentId,
      sessionKey: started.principal.sessionKey,
      sessionId: started.principal.sessionId,
      bindingEpoch: started.principal.bindingEpoch,
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'review_policy_mismatch' },
      snapshotUnchanged: true,
      partialCommit: false,
    });
    expect(loadTask(paths, taskId)).toMatchObject({
      revision: started.snapshot.revision,
      reviewPolicy: {
        qa: { required: true, agentId: 'qa-main' },
        security: { required: true, agentIds: ['security-main'] },
      },
    });
  });

  it('binds and starts only with the exact stored orchestrator principal', () => {
    const { paths, config } = makeTempSetup();
    const taskId = 'TASK-20260713-202';
    dispatchTask(paths, config, {
      taskId,
      title: 'Bind orchestrator test',
      description: 'Verify orchestrator session binding',
      scale: 'simple',
    });

    const { snapshot, principal } = bindAndStart(paths, taskId, 'orch-main', ['orch-main']);
    expect(snapshot.status).toBe('IN_PROGRESS');
    expect(snapshot.orchestrator).toMatchObject({
      agentId: principal.agentId,
      sessionKey: principal.sessionKey,
      sessionId: principal.sessionId,
      bindingEpoch: principal.bindingEpoch,
    });
  });

  it('accepts every unit before FINALIZE -> REPORT', () => {
    const { paths, config } = makeTempSetup();
    const taskId = 'TASK-20260713-203';
    const dispatched = dispatchTask(paths, config, {
      taskId,
      title: 'Finalize test',
      description: 'Test finalize',
      scale: 'simple',
      projectDir: '/tmp/test-project',
    });
    const requiredAgents = dispatched.baselineRequiredAgents as string[];
    const started = bindAndStart(paths, taskId, 'orch-main', requiredAgents);
    let snapshot = started.snapshot;
    snapshot = completeAcceptedUnit(paths, snapshot, started.principal, 'orch-unit', 'orch-main');
    snapshot = completeAcceptedUnit(paths, snapshot, started.principal, 'qa-unit', 'qa-main', [
      { dod: 'qa evidence attached', test: 'tests/dispatch-finalize.test.ts auto-report' },
    ]);

    const result = finalizeTask(paths, {
      taskId,
      autoReport: true,
      qaAccepted: true,
      securityAccepted: true,
      qaAgentId: 'qa-main',
      securityAgentIds: [],
      agentId: started.principal.agentId,
      sessionKey: started.principal.sessionKey,
      sessionId: started.principal.sessionId,
      bindingEpoch: started.principal.bindingEpoch,
      expectedRevision: snapshot.revision,
      commandId: `${taskId}-finalize`,
      reportCommandId: `${taskId}-report`,
    });
    expect(result).toMatchObject({ ok: true, complete: true, status: 'REPORTED' });
    expect(loadTask(paths, taskId)?.status).toBe('REPORTED');
  });

  it('requires every stored security reviewer and succeeds without caller policy parameters', () => {
    const { paths } = makeTempSetup();
    const taskId = 'TASK-20260713-210';
    committed(createTask(paths, {
      commandId: `${taskId}-create`,
      taskId,
      title: 'Stored security reviewers',
      description: 'Finalize from immutable stored review policy',
      requiredAgents: ['qa-main', 'security-main', 'security-secondary'],
      reviewPolicy: {
        qa: { required: true, agentId: 'qa-main' },
        security: {
          required: true,
          agentIds: ['security-main', 'security-secondary'],
        },
      },
    }));
    const started = bindAndStart(paths, taskId, 'orch-main', ['orch-main']);
    let snapshot = completeAcceptedUnit(
      paths,
      started.snapshot,
      started.principal,
      'qa-unit',
      'qa-main',
      [{ dod: 'qa evidence attached', test: 'stored QA policy' }],
    );
    snapshot = completeAcceptedUnit(
      paths,
      snapshot,
      started.principal,
      'security-main-unit',
      'security-main',
      [],
      'ACCEPTED',
    );
    snapshot = completeAcceptedUnit(
      paths,
      snapshot,
      started.principal,
      'security-secondary-unit',
      'security-secondary',
      [],
      'PASSED',
    );

    const result = finalizeTask(paths, {
      taskId,
      autoReport: false,
      agentId: started.principal.agentId,
      sessionKey: started.principal.sessionKey,
      sessionId: started.principal.sessionId,
      bindingEpoch: started.principal.bindingEpoch,
      expectedRevision: snapshot.revision,
      commandId: `${taskId}-finalize`,
    });
    expect(result).toMatchObject({
      ok: true,
      complete: true,
      status: 'DONE_PENDING_REPORT',
      security: {
        required: true,
        complete: true,
        acceptedAgentIds: ['security-main', 'security-secondary'],
      },
    });
  });

  it('rejects finalize while required units have not been accepted', () => {
    const { paths, config } = makeTempSetup();
    const taskId = 'TASK-20260713-204';
    const dispatched = dispatchTask(paths, config, {
      taskId,
      title: 'Incomplete test',
      description: 'Test incomplete finalize',
      scale: 'simple',
    });
    const started = bindAndStart(
      paths,
      taskId,
      'orch-main',
      dispatched.baselineRequiredAgents as string[],
    );

    const result = finalizeTask(paths, {
      taskId,
      autoReport: true,
      qaAccepted: true,
      securityAccepted: true,
      qaAgentId: 'qa-main',
      securityAgentIds: [],
      agentId: started.principal.agentId,
      sessionKey: started.principal.sessionKey,
      sessionId: started.principal.sessionId,
      bindingEpoch: started.principal.bindingEpoch,
    });
    expect(result).toMatchObject({
      ok: false,
      complete: false,
      error: { code: 'units_not_accepted' },
      snapshotUnchanged: true,
    });
  });

  it('does not accept verification mappings from a non-QA evidence producer as QA', () => {
    const { paths } = makeTempSetup();
    const taskId = 'TASK-20260713-206';
    committed(createTask(paths, {
      commandId: `${taskId}-create`,
      taskId,
      title: 'Exact QA evidence',
      description: 'Only the configured QA identity can satisfy QA',
      requiredAgents: ['backend-main', 'qa-main'],
      reviewPolicy: {
        qa: { required: true, agentId: 'qa-main' },
        security: { required: false, agentIds: [] },
      },
    }));
    const started = bindAndStart(paths, taskId, 'orch-main', ['orch-main']);
    let snapshot = completeAcceptedUnit(
      paths,
      started.snapshot,
      started.principal,
      'qa-unit',
      'qa-main',
    );
    snapshot = completeAcceptedUnit(
      paths,
      snapshot,
      started.principal,
      'backend-unit',
      'backend-main',
      [{ dod: 'qa evidence attached', test: 'non-QA mapping must not count' }],
    );

    const result = finalizeTask(paths, {
      taskId,
      autoReport: false,
      qaAgentId: 'qa-main',
      securityAgentIds: [],
      agentId: started.principal.agentId,
      sessionKey: started.principal.sessionKey,
      sessionId: started.principal.sessionId,
      bindingEpoch: started.principal.bindingEpoch,
      expectedRevision: snapshot.revision,
      commandId: `${taskId}-finalize`,
    });

    expect(result).toMatchObject({
      ok: false,
      complete: false,
      error: { code: 'approval_required' },
      missingApprovals: ['qa'],
      qaAgentId: 'qa-main',
      qaVerificationComplete: false,
      snapshotUnchanged: true,
      partialCommit: false,
    });
    expect(loadTask(paths, taskId)?.status).toBe('IN_PROGRESS');
  });

  it('does not let omitted caller security identities bypass stored security review', () => {
    const { paths } = makeTempSetup();
    const taskId = 'TASK-20260713-207';
    committed(createTask(paths, {
      commandId: `${taskId}-create`,
      taskId,
      title: 'Required security review',
      description: 'Security role bindings cannot be omitted at finalize',
      requiredAgents: ['qa-main', 'security-main'],
      reviewPolicy: {
        qa: { required: true, agentId: 'qa-main' },
        security: { required: true, agentIds: ['security-main'] },
      },
    }));
    const started = bindAndStart(paths, taskId, 'orch-main', ['orch-main']);
    let snapshot = completeAcceptedUnit(
      paths,
      started.snapshot,
      started.principal,
      'qa-unit',
      'qa-main',
      [{ dod: 'qa evidence attached', test: 'QA mapping' }],
    );
    snapshot = completeAcceptedUnit(
      paths,
      snapshot,
      started.principal,
      'security-unit',
      'security-main',
    );

    const result = finalizeTask(paths, {
      taskId,
      autoReport: false,
      qaAgentId: 'qa-main',
      agentId: started.principal.agentId,
      sessionKey: started.principal.sessionKey,
      sessionId: started.principal.sessionId,
      bindingEpoch: started.principal.bindingEpoch,
      expectedRevision: snapshot.revision,
      commandId: `${taskId}-finalize`,
    });

    expect(result).toMatchObject({
      ok: false,
      complete: false,
      error: { code: 'approval_required' },
      missingApprovals: ['security'],
      snapshotUnchanged: true,
      partialCommit: false,
    });
    expect(loadTask(paths, taskId)?.status).toBe('IN_PROGRESS');
  });

  it('returns a truthful recovery result when report rendering throws after FINALIZE', () => {
    const { paths } = makeTempSetup();
    const taskId = 'TASK-20260713-208';
    committed(createTask(paths, {
      commandId: `${taskId}-create`,
      taskId,
      title: 'Report rendering failure',
      description: 'A committed FINALIZE must not be reported as rolled back',
      requiredAgents: ['qa-main'],
      reviewPolicy: {
        qa: { required: true, agentId: 'qa-main' },
        security: { required: false, agentIds: [] },
      },
    }));
    const started = bindAndStart(paths, taskId, 'orch-main', ['orch-main']);
    const snapshot = completeAcceptedUnit(
      paths,
      started.snapshot,
      started.principal,
      'qa-unit',
      'qa-main',
      [{ dod: 'qa evidence attached', test: 'QA mapping' }],
    );
    const render = vi.spyOn(reportModule, 'renderReport').mockImplementationOnce(() => {
      throw new Error('simulated report renderer failure');
    });

    let result: Record<string, unknown> | null = null;
    try {
      result = finalizeTask(paths, {
        taskId,
        autoReport: true,
        qaAgentId: 'qa-main',
        securityAgentIds: [],
        agentId: started.principal.agentId,
        sessionKey: started.principal.sessionKey,
        sessionId: started.principal.sessionId,
        bindingEpoch: started.principal.bindingEpoch,
        expectedRevision: snapshot.revision,
        commandId: `${taskId}-finalize`,
        reportCommandId: `${taskId}-report`,
      });
    } finally {
      render.mockRestore();
    }

    expect(result).toMatchObject({
      ok: false,
      operation: 'REPORT',
      outcome: 'failed',
      complete: true,
      finalized: true,
      status: 'DONE_PENDING_REPORT',
      revision: snapshot.revision + 1,
      error: {
        code: 'report_render_failed',
        message: 'simulated report renderer failure',
      },
      snapshotUnchanged: false,
      failedStepSnapshotUnchanged: true,
      partialCommit: true,
      committedReceipt: {
        taskId,
        operation: 'FINALIZE',
        revisionBefore: snapshot.revision,
        revisionAfter: snapshot.revision + 1,
      },
      recoveryAction: {
        operation: 'REPORT',
        expectedRevision: snapshot.revision + 1,
        commandId: `${taskId}-report`,
        rerenderRequired: true,
        retrySafe: true,
      },
    });
    expect(loadTask(paths, taskId)).toMatchObject({
      status: 'DONE_PENDING_REPORT',
      revision: snapshot.revision + 1,
    });
  });

  it('uses configurable orchestrator and QA identities through accepted reporting', () => {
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
    const taskId = 'TASK-20260713-205';
    const dispatched = dispatchTask(paths, cfg, {
      taskId,
      title: 'Custom orchestrator test',
      description: 'Verify custom orchestratorId propagation',
      scale: 'simple',
      projectDir: '/tmp/test-project',
    });

    expect(dispatched).toMatchObject({
      status: 'OPEN',
      bindingRequired: true,
      orchestratorId: 'custom-orch',
      qaAgentId: 'custom-qa',
    });
    expect(String(dispatched.orchestratorPrompt)).toContain('custom-qa');

    const started = bindAndStart(
      paths,
      taskId,
      'custom-orch',
      dispatched.baselineRequiredAgents as string[],
    );
    let snapshot = completeAcceptedUnit(paths, started.snapshot, started.principal, 'orch-unit', 'custom-orch');
    snapshot = completeAcceptedUnit(paths, snapshot, started.principal, 'qa-unit', 'custom-qa', [
      { dod: 'qa evidence attached', test: 'tests/dispatch-finalize.test.ts custom qa' },
    ]);
    const finalized = finalizeTask(paths, {
      taskId,
      autoReport: true,
      qaAccepted: true,
      securityAccepted: true,
      qaAgentId: 'custom-qa',
      securityAgentIds: [],
      agentId: started.principal.agentId,
      sessionKey: started.principal.sessionKey,
      sessionId: started.principal.sessionId,
      bindingEpoch: started.principal.bindingEpoch,
      expectedRevision: snapshot.revision,
      commandId: `${taskId}-finalize`,
      reportCommandId: `${taskId}-report`,
    });
    expect(finalized).toMatchObject({ ok: true, complete: true, status: 'REPORTED' });

    const reportPayload = reportModule.renderReport(paths, { taskId, recordEvents: false });
    expect(String(reportPayload?.report)).toContain('custom-qa evidence 존재');
  });
});
