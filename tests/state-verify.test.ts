import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import {
  bindInitialOrchestrator,
  createTask,
  executeTaskCommand,
  requestTaskBlock,
  resolveBlockRequest,
  resolveOrchestratorPrincipal,
  resolveWorkerPrincipal,
} from '../src/state/task-commands.js';
import type { AuditPrincipal, CommitResult, TaskAuditEvent, TaskCommandName, TaskMetadataV2 } from '../src/state/task-model.js';
import { resolvePaths, type ZigrixPaths } from '../src/state/paths.js';
import { digestValue } from '../src/state/task-store.js';
import { validateTaskIndex, verifyState } from '../src/state/verify.js';

function makeTempPaths() {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-state-'));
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
  });
  return resolvePaths(cfg);
}

function committed(result: CommitResult): TaskMetadataV2 {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.snapshot;
}

function readAuditEvents(paths: ZigrixPaths): TaskAuditEvent[] {
  return fs.readFileSync(paths.eventsFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TaskAuditEvent);
}

function writeAuditEvents(paths: ZigrixPaths, events: TaskAuditEvent[]): void {
  fs.writeFileSync(paths.eventsFile, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
}

function rewriteCreateAudit(
  paths: ZigrixPaths,
  taskId: string,
  mutate: (event: TaskAuditEvent) => void,
): void {
  const events = readAuditEvents(paths);
  const event = events.find((candidate) => candidate.taskId === taskId && candidate.command === 'CREATE_TASK');
  if (!event) throw new Error(`CREATE audit missing for ${taskId}`);
  mutate(event);
  writeAuditEvents(paths, events);
  const metadataPath = path.join(paths.tasksDir, `${taskId}.meta.json`);
  const snapshot = JSON.parse(fs.readFileSync(metadataPath, 'utf8')) as TaskMetadataV2;
  if (!snapshot.lastReceipt) throw new Error(`last receipt missing for ${taskId}`);
  snapshot.lastReceipt.operation = event.command;
  snapshot.lastReceipt.payloadDigest = event.payloadDigest;
  fs.writeFileSync(metadataPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
}

function verificationIssues(paths: ZigrixPaths): string {
  const result = verifyState(paths) as { checks: Array<{ issues: string[] }> };
  return result.checks.flatMap((check) => check.issues).join(' ');
}

function createFixture(paths: ZigrixPaths, taskId: string): TaskMetadataV2 {
  return committed(createTask(paths, {
    commandId: `${taskId}-create`,
    taskId,
    title: `fixture ${taskId}`,
    description: 'state verifier fixture',
    requiredAgents: ['qa-main', 'security-main'],
    reviewPolicy: {
      qa: { required: true, agentId: 'qa-main' },
      security: { required: true, agentIds: ['security-main'] },
    },
    projectDir: '/tmp/state-verifier-project',
  }));
}

function createReportedFixture(paths: ZigrixPaths, taskId: string): TaskMetadataV2 {
  const created = createFixture(paths, taskId);
  const orchestrator = {
    agentId: 'orch-main',
    sessionKey: 'agent:orch-main:subagent:state-verifier-orch',
    sessionId: 'state-verifier-orch',
  };
  const bound = committed(bindInitialOrchestrator(paths, taskId, {
    operation: 'BIND_ORCHESTRATOR',
    commandId: `${taskId}-bind`,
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
    commandId: `${taskId}-start`,
    expectedRevision: bound.revision,
  }, principal));
  const prepared = committed(executeTaskCommand(paths, taskId, {
    operation: 'PREPARE_WORKER',
    commandId: `${taskId}-prepare`,
    expectedRevision: started.revision,
    unitId: 'qa-unit',
    title: 'QA verification',
    owner: 'qa-main',
    eligibleAgents: ['qa-main'],
    agentId: 'qa-main',
    label: `[qa-main] ${taskId}`,
    projectDir: '/tmp/state-verifier-project',
    promptDigest: 'state-verifier-prompt-digest',
  }, principal));
  const assignmentEpoch = prepared.units[0].currentAssignmentEpoch!;
  const workerBinding = {
    agentId: 'qa-main',
    sessionKey: 'agent:qa-main:subagent:state-verifier-qa',
    sessionId: 'state-verifier-qa',
    runId: 'state-verifier-run',
    unitId: 'qa-unit',
    assignmentEpoch,
  };
  const registered = committed(executeTaskCommand(paths, taskId, {
    operation: 'REGISTER_WORKER',
    commandId: `${taskId}-register`,
    expectedRevision: prepared.revision,
    ...workerBinding,
    label: `[qa-main] ${taskId}`,
    projectDir: '/tmp/state-verifier-project',
  }, principal));
  const worker = resolveWorkerPrincipal(registered, workerBinding);
  const submitted = committed(executeTaskCommand(paths, taskId, {
    operation: 'SUBMIT_UNIT_RESULT',
    commandId: `${taskId}-submit`,
    expectedRevision: registered.revision,
    unitId: 'qa-unit',
    assignmentEpoch,
    payload: {
      agentId: 'qa-main',
      evidence: {
        summary: 'QA passed',
        verification: {
          dodItems: [],
          testCases: [],
          mappings: [{ dod: 'qa evidence attached', test: 'tests/state-verify.test.ts reported fixture' }],
        },
      },
    },
  }, worker));
  const submission = submitted.units[0].submissions[0];
  const approved = committed(executeTaskCommand(paths, taskId, {
    operation: 'APPROVE_UNIT_RESULT',
    commandId: `${taskId}-approve`,
    expectedRevision: submitted.revision,
    unitId: 'qa-unit',
    submissionId: submission.id,
    digest: submission.digest,
    artifactPath: submission.artifactPath,
  }, principal));
  const finalized = committed(executeTaskCommand(paths, taskId, {
    operation: 'FINALIZE',
    commandId: `${taskId}-finalize`,
    expectedRevision: approved.revision,
    qaAccepted: true,
    securityAccepted: true,
  }, principal));
  return committed(executeTaskCommand(paths, taskId, {
    operation: 'REPORT',
    commandId: `${taskId}-report`,
    expectedRevision: finalized.revision,
    reportDigest: digestValue({ taskId, report: 'accepted task report' }),
  }, principal));
}

describe('state verification', () => {
  it.each([
    ['generatedAt', { schemaVersion: 2, generatedAt: 0, tasks: [] }],
    ['updatedAt', {
      schemaVersion: 2,
      generatedAt: '2026-07-30T00:00:00.000Z',
      tasks: [{ schemaVersion: 2, taskId: 'TASK-20260730-001', revision: 0, title: 'Task', status: 'OPEN', updatedAt: ['2026-07-30T00:00:00.000Z'] }],
    }],
  ])('rejects a non-string index %s timestamp', (_field, index) => {
    expect(validateTaskIndex(index).ok).toBe(false);
  });
  it('passes for a consistent reported task produced only by typed commands', () => {
    const paths = makeTempPaths();
    const task = createReportedFixture(paths, 'TASK-20260713-301');
    expect(task.status).toBe('REPORTED');
    expect(task.reviewPolicy).toEqual({
      qa: { required: true, agentId: 'qa-main' },
      security: { required: true, agentIds: ['security-main'] },
    });

    const result = verifyState(paths);
    expect(result.ok).toBe(true);
  });

  it('fails when a metadata fixture is unreadable instead of fabricating an illegal status', () => {
    const paths = makeTempPaths();
    const task = createFixture(paths, 'TASK-20260713-302');
    fs.writeFileSync(path.join(paths.tasksDir, `${task.taskId}.meta.json`), '{invalid fixture', 'utf8');

    const result = verifyState(paths) as { ok: boolean; issues: string[] };
    expect(result.ok).toBe(false);
    expect(result.issues.join(' ')).toContain(`${task.taskId}.meta.json is invalid`);
  });

  it('fails when the committed CREATE audit event is missing', () => {
    const paths = makeTempPaths();
    const task = createFixture(paths, 'TASK-20260713-303');
    fs.writeFileSync(paths.eventsFile, '', 'utf8');

    const result = verifyState(paths) as { ok: boolean; checks: Array<{ issues: string[] }> };
    expect(task.status).toBe('OPEN');
    expect(result.ok).toBe(false);
    expect(result.checks[0]?.issues.join(' ')).toContain('exactly one committed CREATE audit event');
  });

  it('fails when the index projection drifts from metadata source of truth', () => {
    const paths = makeTempPaths();
    const task = createFixture(paths, 'TASK-20260713-304');
    const index = JSON.parse(fs.readFileSync(paths.indexFile, 'utf8')) as {
      tasks: Array<Record<string, unknown>>;
    };
    index.tasks[0].status = 'REPORTED';
    fs.writeFileSync(paths.indexFile, `${JSON.stringify(index, null, 2)}\n`, 'utf8');

    const result = verifyState(paths) as { ok: boolean; index: { ok: boolean; issues: string[] } };
    expect(task.status).toBe('OPEN');
    expect(result.ok).toBe(false);
    expect(result.index.ok).toBe(false);
    expect(result.index.issues.join(' ')).toContain('differs from metadata source of truth');
  });

  it('rejects recomputed CREATE payload and principal tampering', () => {
    const principalPaths = makeTempPaths();
    const principalTask = createFixture(principalPaths, 'TASK-20260713-305');
    rewriteCreateAudit(principalPaths, principalTask.taskId, (event) => {
      event.principal = { kind: 'operator', uid: 0, pid: 1 };
      event.payloadDigest = digestValue(event.payload);
    });
    expect(verificationIssues(principalPaths)).toContain('CREATE_TASK requires a bootstrap principal');

    const payloadPaths = makeTempPaths();
    const payloadTask = createFixture(payloadPaths, 'TASK-20260713-306');
    rewriteCreateAudit(payloadPaths, payloadTask.taskId, (event) => {
      event.payload.title = 'recomputed audit title';
      event.payloadDigest = digestValue(event.payload);
    });
    expect(verificationIssues(payloadPaths)).toContain('CREATE payload does not exactly match its task snapshot');
  });

  it('rejects recomputed CREATE reviewPolicy tampering and invalid reviewer membership', () => {
    const immutablePaths = makeTempPaths();
    const immutableTask = createFixture(immutablePaths, 'TASK-20260713-311');
    rewriteCreateAudit(immutablePaths, immutableTask.taskId, (event) => {
      event.payload.reviewPolicy = {
        qa: { required: true, agentId: 'security-main' },
        security: { required: true, agentIds: ['qa-main'] },
      };
      event.payloadDigest = digestValue(event.payload);
    });
    expect(verificationIssues(immutablePaths))
      .toContain('CREATE reviewPolicy does not exactly match its task snapshot');

    const membershipPaths = makeTempPaths();
    const membershipTask = createFixture(membershipPaths, 'TASK-20260713-312');
    rewriteCreateAudit(membershipPaths, membershipTask.taskId, (event) => {
      event.payload.reviewPolicy = {
        qa: { required: true, agentId: 'qa-main' },
        security: { required: true, agentIds: ['unbound-security'] },
      };
      event.payloadDigest = digestValue(event.payload);
    });
    expect(verificationIssues(membershipPaths))
      .toContain('CREATE reviewPolicy.security agentIds must be required agents');
  });

  it('rejects a valid but audit-inconsistent snapshot reviewPolicy', () => {
    const paths = makeTempPaths();
    const task = createFixture(paths, 'TASK-20260713-313');
    const metadataPath = path.join(paths.tasksDir, `${task.taskId}.meta.json`);
    const snapshot = JSON.parse(fs.readFileSync(metadataPath, 'utf8')) as TaskMetadataV2;
    snapshot.reviewPolicy = {
      qa: { required: true, agentId: 'security-main' },
      security: { required: true, agentIds: ['qa-main'] },
    };
    fs.writeFileSync(metadataPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');

    expect(verificationIssues(paths))
      .toContain('CREATE reviewPolicy does not exactly match its task snapshot');

    snapshot.reviewPolicy.qa.agentId = 'unbound-qa';
    fs.writeFileSync(metadataPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    const invalid = verifyState(paths) as { ok: boolean; issues: string[] };
    expect(invalid.ok).toBe(false);
    expect(invalid.issues.join(' '))
      .toContain('reviewPolicy agents must be present in requiredAgents');
  });

  it.each([
    {
      taskId: 'TASK-20260713-307',
      command: 'REPAIR_LEGACY' as TaskCommandName,
      principal: { kind: 'bootstrap' } as AuditPrincipal,
      expectedIssue: 'REPAIR_LEGACY requires an operator principal',
    },
    {
      taskId: 'TASK-20260713-308',
      command: 'RECOVER_COMMIT' as TaskCommandName,
      principal: { kind: 'system' } as AuditPrincipal,
      expectedIssue: 'RECOVER_COMMIT is not a valid standalone audit command',
    },
  ])('fails closed for $command audit authority', ({ taskId, command, principal, expectedIssue }) => {
    const paths = makeTempPaths();
    createFixture(paths, taskId);
    const events = readAuditEvents(paths);
    const commandId = `${taskId}-${command.toLowerCase()}`;
    const event = structuredClone(events[0]);
    event.commandId = commandId;
    event.eventId = crypto.createHash('sha256').update(`zigrix-task-event-v1\0${commandId}`).digest('hex');
    event.command = command;
    event.principal = principal;
    event.payload = {
      operation: command,
      commandId,
      taskId,
      expectedRevision: -1,
      ...(command === 'REPAIR_LEGACY' ? { patch: { description: 'tampered' } } : {}),
    };
    event.payloadDigest = digestValue({ command: event.payload, principal: event.principal });
    writeAuditEvents(paths, [...events, event]);
    expect(verificationIssues(paths)).toContain(expectedIssue);
  });

  it('keeps an ordinary BLOCK independent from request resolution', () => {
    const paths = makeTempPaths();
    const taskId = 'TASK-20260713-310';
    const created = createFixture(paths, taskId);
    const binding = {
      agentId: 'orch-main',
      sessionKey: 'agent:orch-main:subagent:block-verifier-orch',
      sessionId: 'block-verifier-orch',
    };
    const bound = committed(bindInitialOrchestrator(paths, taskId, {
      operation: 'BIND_ORCHESTRATOR',
      commandId: `${taskId}-bind`,
      expectedRevision: created.revision,
      ...binding,
      eligibleAgentIds: ['orch-main'],
    }));
    const principal = resolveOrchestratorPrincipal(bound, {
      ...binding,
      bindingEpoch: bound.orchestrator!.bindingEpoch,
    });
    committed(executeTaskCommand(paths, taskId, {
      operation: 'BLOCK',
      commandId: `${taskId}-block`,
      expectedRevision: bound.revision,
      reason: 'operator decision',
    }, principal));

    expect(verifyState(paths).ok).toBe(true);
  });
  it('requires ACK/REJECT request identity to resolve an exact prior request', () => {
    const paths = makeTempPaths();
    const taskId = 'TASK-20260713-309';
    const created = createFixture(paths, taskId);
    const binding = {
      agentId: 'orch-main',
      sessionKey: 'agent:orch-main:subagent:request-verifier-orch',
      sessionId: 'request-verifier-orch',
    };
    const bound = committed(bindInitialOrchestrator(paths, taskId, {
      operation: 'BIND_ORCHESTRATOR',
      commandId: `${taskId}-bind`,
      expectedRevision: created.revision,
      ...binding,
      eligibleAgentIds: ['orch-main'],
    }));
    const principal = resolveOrchestratorPrincipal(bound, {
      ...binding,
      bindingEpoch: bound.orchestrator!.bindingEpoch,
    });
    const requested = requestTaskBlock(paths, {
      taskId,
      commandId: `${taskId}-request`,
      reason: 'operator_blocked',
    });
    if (!requested.ok) throw new Error(requested.error.message);
    const requestId = readAuditEvents(paths)
      .find((event) => event.command === 'BLOCK_REQUEST')?.payload.requestId;
    if (typeof requestId !== 'string') throw new Error('requestId missing from fixture');
    const rejected = resolveBlockRequest(paths, taskId, {
      operation: 'REJECT_BLOCK_REQUEST',
      commandId: `${taskId}-reject`,
      expectedRevision: bound.revision,
      requestId,
    }, principal);
    if (!rejected.ok) throw new Error(rejected.error.message);

    const events = readAuditEvents(paths);
    const request = events.find((event) => event.command === 'BLOCK_REQUEST')!;
    const resolution = events.find((event) => event.command === 'REJECT_BLOCK_REQUEST')!;
    resolution.payload.requestId = '';
    resolution.payloadDigest = digestValue({ command: resolution.payload, principal: resolution.principal });
    writeAuditEvents(paths, events);
    expect(verificationIssues(paths)).toContain('REJECT_BLOCK_REQUEST requires a nonempty requestId');

    resolution.payload.requestId = requestId;
    resolution.payloadDigest = digestValue({ command: resolution.payload, principal: resolution.principal });
    writeAuditEvents(paths, [
      ...events.filter((event) => event !== request && event !== resolution),
      resolution,
      request,
    ]);
    expect(verificationIssues(paths)).toContain(`resolves an unknown prior request ${requestId}`);
  });
});
