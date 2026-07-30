import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { acquireAuditLock, readAudit, rebuildTaskIndex } from '../src/state/task-audit.js';
import { encodeEvidence, evidencePaths, finalizeEvidence, stageEvidence } from '../src/state/task-evidence-store.js';
import { appendEvent, readEventLog } from '../src/state/events.js';
import {
  bindInitialOrchestrator,
  createTask,
  executeTaskCommand,
  listOperationalRequests,
  localOperatorPrincipal,
  recordStaleDetection,
  recoverPendingCommit,
  requestTaskBlock,
  resolveBlockRequest,
  resolveOrchestratorPrincipal,
  resolveWorkerPrincipal,
} from '../src/state/task-commands.js';
import { MAX_UNIT_ID_LENGTH, type CommitResult, type OrchestratorPrincipal, type PendingCommit, type TaskMetadataV2 } from '../src/state/task-model.js';
import { resolvePaths, type ZigrixPaths } from '../src/state/paths.js';
import { acquireCreateLock, acquireTaskLock, atomicReplaceMetadata, canonicalJson, digestValue, normalizeLegacyV1, readTaskMetadata, TASK_METADATA_DEFAULT_MAXIMUM_BYTES, TASK_METADATA_SCAN_DEFAULT_MAXIMUM_CANDIDATES, TaskMetadataReadLimitError, taskStorePaths } from '../src/state/task-store.js';

import { listTasks, updateTaskStatus } from '../src/state/tasks.js';
import { verifyState } from '../src/state/verify.js';

function makePaths(): ZigrixPaths {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-task-command-'));
  return resolvePaths(zigrixConfigSchema.parse({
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
  }));
}

function committed(result: CommitResult): TaskMetadataV2 {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.snapshot;
}

function create(paths: ZigrixPaths, suffix: string): TaskMetadataV2 {
  return committed(createTask(paths, {
    commandId: `create-${suffix}`,
    taskId: `TASK-20260713-${suffix.padStart(3, '0')}`,
    title: `task ${suffix}`,
    description: 'command contract test',
    requiredAgents: ['orch', 'worker'],
  }));
}

function bind(paths: ZigrixPaths, snapshot: TaskMetadataV2, suffix: string): { snapshot: TaskMetadataV2; principal: OrchestratorPrincipal } {
  const next = committed(bindInitialOrchestrator(paths, snapshot.taskId, {
    operation: 'BIND_ORCHESTRATOR',
    commandId: `bind-${suffix}`,
    expectedRevision: snapshot.revision,
    agentId: 'orch',
    sessionKey: 'agent:orch:subagent:orch-session',
    sessionId: 'orch-session',
    eligibleAgentIds: ['orch'],
  }));
  return {
    snapshot: next,
    principal: resolveOrchestratorPrincipal(next, {
      agentId: 'orch',
      sessionKey: 'agent:orch:subagent:orch-session',
      sessionId: 'orch-session',
      bindingEpoch: next.orchestrator!.bindingEpoch,
    }),
  };
}

describe('task command authority and recovery', () => {
  it('lists canonical explicit task IDs outside the generated legacy pattern', () => {
    const paths = makePaths();
    const taskId = 'E2E-ACTIVE-dashboard-observer';
    committed(createTask(paths, {
      commandId: 'create-e2e-dashboard-observer',
      taskId,
      title: 'Dashboard observer',
      description: 'Explicit canonical IDs remain visible through task list.',
    }));

    expect(listTasks(paths).map((task) => task.taskId)).toContain(taskId);
  });
  it('enforces legal transitions and exact orchestrator authority', () => {
    const paths = makePaths();
    const initial = create(paths, '1');
    const operatorAttempt = executeTaskCommand(paths, initial.taskId, {
      operation: 'START', commandId: 'operator-start', expectedRevision: initial.revision,
    }, localOperatorPrincipal());
    expect(operatorAttempt.ok).toBe(false);
    if (!operatorAttempt.ok) expect(operatorAttempt.error.code).toBe('orchestrator_binding_mismatch');

    const bound = bind(paths, initial, '1');
    const wrongPrincipal = { ...bound.principal, sessionId: 'wrong-session' };
    const wrongAttempt = executeTaskCommand(paths, initial.taskId, {
      operation: 'START', commandId: 'wrong-start', expectedRevision: bound.snapshot.revision,
    }, wrongPrincipal);
    expect(wrongAttempt.ok).toBe(false);
    if (!wrongAttempt.ok) expect(wrongAttempt.error.code).toBe('orchestrator_binding_mismatch');

    const started = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'START', commandId: 'start-1', expectedRevision: bound.snapshot.revision,
    }, bound.principal));
    expect(started.status).toBe('IN_PROGRESS');

    const illegal = executeTaskCommand(paths, initial.taskId, {
      operation: 'START', commandId: 'start-again', expectedRevision: started.revision,
    }, bound.principal);
    expect(illegal.ok).toBe(false);
    if (!illegal.ok) expect(illegal.error.code).toBe('illegal_transition');

    expect(() => updateTaskStatus(paths, initial.taskId, 'REPORTED' as never, undefined as never)).toThrow(/typed command/);
  });

  it('binds registration to the prepared assignment epoch and exact spawn facts', () => {
    const paths = makePaths();
    const initial = create(paths, '2');
    const bound = bind(paths, initial, '2');
    const started = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'START', commandId: 'start-2', expectedRevision: bound.snapshot.revision,
    }, bound.principal));
    const prepared = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'PREPARE_WORKER', commandId: 'prepare-2', expectedRevision: started.revision,
      unitId: 'unit-a', title: 'unit A', owner: 'worker', eligibleAgents: ['worker'], agentId: 'worker',
      label: 'task-unit-a', projectDir: '/tmp/project', promptDigest: 'prompt-digest',
    }, bound.principal));
    const epoch = prepared.units[0].currentAssignmentEpoch!;

    const mismatched = executeTaskCommand(paths, initial.taskId, {
      operation: 'REGISTER_WORKER', commandId: 'register-wrong-2', expectedRevision: prepared.revision,
      unitId: 'unit-a', assignmentEpoch: epoch, agentId: 'worker', label: 'wrong-label', projectDir: '/tmp/project',
      sessionKey: 'agent:worker:subagent:worker-session', sessionId: 'worker-session', runId: 'run-1',
    }, bound.principal);
    expect(mismatched.ok).toBe(false);
    if (!mismatched.ok) expect(mismatched.error.code).toBe('registration_mismatch');

    const registered = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'REGISTER_WORKER', commandId: 'register-2', expectedRevision: prepared.revision,
      unitId: 'unit-a', assignmentEpoch: epoch, agentId: 'worker', label: 'task-unit-a', projectDir: '/tmp/project',
      sessionKey: 'agent:worker:subagent:worker-session', sessionId: 'worker-session', runId: 'run-1',
    }, bound.principal));
    expect(registered.units[0].assignments[0]).toMatchObject({ epoch, state: 'ACTIVE', runId: 'run-1' });
    const worker = resolveWorkerPrincipal(registered, {
      agentId: 'worker',
      sessionKey: 'agent:worker:subagent:worker-session',
      sessionId: 'worker-session',
      runId: 'run-1',
      unitId: 'unit-a',
      assignmentEpoch: epoch,
    });
    const submitted = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'SUBMIT_UNIT_RESULT', commandId: 'submit-2', expectedRevision: registered.revision,
      unitId: 'unit-a', assignmentEpoch: epoch, payload: { summary: 'done' },
    }, worker));
    const submission = submitted.units[0].submissions[0];
    const approved = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'APPROVE_UNIT_RESULT', commandId: 'approve-2', expectedRevision: submitted.revision,
      unitId: 'unit-a', submissionId: submission.id, digest: submission.digest, artifactPath: submission.artifactPath,
    }, bound.principal));
    expect(approved.units[0]).toMatchObject({ state: 'DONE', acceptedSubmissionId: submission.id });
    expect(verifyState(paths).ok).toBe(true);

    fs.appendFileSync(path.join(paths.evidenceDir, submission.artifactPath), 'tampered');
    const verification = verifyState(paths) as { ok: boolean; checks: Array<{ issues: string[] }> };
    expect(verification.ok).toBe(false);
    expect(verification.checks[0].issues.join(' ')).toMatch(/evidence digest or length/);
  });

  it('recovers an interrupted CREATE and keeps retries idempotent', () => {
    const paths = makePaths();
    const input = {
      commandId: 'create-recovery', taskId: 'TASK-20260713-003', title: 'recover', description: 'recover CREATE',
    };
    const created = committed(createTask(paths, input));
    const event = readAudit(paths).events.find((candidate) => candidate.commandId === input.commandId)!;
    const pending: PendingCommit = {
      operation: 'CREATE_TASK', commandId: input.commandId, payloadDigest: created.lastReceipt!.payloadDigest,
      revisionAfter: 0, phase: 'AUDIT_DURABLE', event, receipt: created.lastReceipt!,
    };
    const interrupted = { ...created, pendingCommit: pending };
    fs.writeFileSync(path.join(paths.tasksDir, `${created.taskId}.meta.json`), `${JSON.stringify(interrupted, null, 2)}\n`);

    const recovered = createTask(paths, input);
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      expect(recovered.snapshot.pendingCommit).toBeUndefined();
      expect(recovered.snapshot.revision).toBe(0);
    }
    const retry = createTask(paths, input);
    expect(retry.ok).toBe(true);
    if (retry.ok) expect(retry.outcome).toBe('idempotent');
    expect(readAudit(paths).events.filter((candidate) => candidate.commandId === input.commandId)).toHaveLength(1);
  });

  it('deduplicates committed commands and rejects command-id payload collisions', () => {
    const paths = makePaths();
    const initial = create(paths, '4');
    const bound = bind(paths, initial, '4');
    const command = { operation: 'START' as const, commandId: 'start-idempotent', expectedRevision: bound.snapshot.revision };
    const first = executeTaskCommand(paths, initial.taskId, command, bound.principal);
    expect(first.ok).toBe(true);
    const retry = executeTaskCommand(paths, initial.taskId, command, bound.principal);
    expect(retry.ok).toBe(true);
    if (retry.ok) expect(retry.outcome).toBe('idempotent');

    const collision = executeTaskCommand(paths, initial.taskId, { ...command, reason: 'different payload' }, bound.principal);
    expect(collision.ok).toBe(false);
    if (!collision.ok) expect(collision.error.code).toBe('command_id_collision');
  });

  it('reports recoverable in-doubt evidence publication without pretending rollback', () => {
    const paths = makePaths();
    const snapshot = create(paths, '5');
    const receipt = snapshot.lastReceipt!;
    const pending: PendingCommit = {
      operation: 'SUBMIT_UNIT_RESULT', commandId: 'missing-evidence', payloadDigest: 'a'.repeat(64), revisionAfter: 1,
      phase: 'SNAPSHOT_WRITTEN',
      receipt: { ...receipt, commandId: 'missing-evidence', payloadDigest: 'a'.repeat(64), operation: 'SUBMIT_UNIT_RESULT', revisionBefore: 0, revisionAfter: 1 },
      event: {
        schemaVersion: 1, eventId: 'event-missing-evidence', commandId: 'missing-evidence', payloadDigest: 'a'.repeat(64),
        taskId: snapshot.taskId, revision: 1, command: 'SUBMIT_UNIT_RESULT', at: new Date().toISOString(), principal: { kind: 'system' }, payload: {},
      },
      evidence: { tempPath: path.join(paths.evidenceDir, 'missing.tmp'), finalPath: path.join(paths.evidenceDir, 'missing.json'), submissionId: 'missing', digest: 'b'.repeat(64), byteLength: 1 },
    };
    const result = recoverPendingCommit(paths, { ...snapshot, revision: 1, pendingCommit: pending });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.outcome).toBe('in_doubt_conflict');
      expect(result.snapshotUnchanged).toBe(false);
      expect(result.pending).toBeUndefined();
    }
  });

  it('keeps operator and system requests request-only until the stored orchestrator acknowledges', () => {
    const paths = makePaths();
    const initial = create(paths, '6');
    const bound = bind(paths, initial, '6');
    const started = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'START', commandId: 'start-6', expectedRevision: bound.snapshot.revision,
    }, bound.principal));

    const requested = requestTaskBlock(paths, { commandId: 'block-request-6', taskId: initial.taskId, reason: 'operator_blocked' });
    expect(requested.ok).toBe(true);
    expect(readTaskMetadata(paths, initial.taskId)?.status).toBe('IN_PROGRESS');
    expect(readTaskMetadata(paths, initial.taskId)?.revision).toBe(started.revision);

    const stale = recordStaleDetection(paths, { commandId: 'stale-request-6', taskId: initial.taskId, reason: 'session_dead', diagnostic: { sessionState: 'deleted' } });
    expect(stale.ok).toBe(true);
    expect(readTaskMetadata(paths, initial.taskId)?.status).toBe('IN_PROGRESS');

    const requests = listOperationalRequests(paths, initial.taskId);
    const operatorRequest = requests.find((item) => item.kind === 'BLOCK_REQUEST')!;
    const rejected = resolveBlockRequest(paths, initial.taskId, {
      operation: 'REJECT_BLOCK_REQUEST', commandId: 'reject-request-6', expectedRevision: started.revision,
      requestId: operatorRequest.requestId, reason: 'continue',
    }, bound.principal);
    expect(rejected.ok).toBe(true);
    expect(readTaskMetadata(paths, initial.taskId)?.status).toBe('IN_PROGRESS');

    const second = requestTaskBlock(paths, { commandId: 'block-request-6b', taskId: initial.taskId, reason: 'operator_blocked' });
    expect(second.ok).toBe(true);
    const secondRequest = listOperationalRequests(paths, initial.taskId).find((item) => item.resolution === undefined && item.kind === 'BLOCK_REQUEST')!;
    const acknowledged = resolveBlockRequest(paths, initial.taskId, {
      operation: 'ACK_BLOCK_REQUEST', commandId: 'ack-request-6', expectedRevision: started.revision,
      requestId: secondRequest.requestId,
    }, bound.principal);
    expect(acknowledged.ok).toBe(true);
    expect(readTaskMetadata(paths, initial.taskId)?.status).toBe('BLOCKED');
    expect(readTaskMetadata(paths, initial.taskId)?.revision).toBe(started.revision + 1);
  });

  it('verifies audit continuity, index source-of-truth, and pending recovery state', () => {
    const paths = makePaths();
    const initial = create(paths, '7');
    const bound = bind(paths, initial, '7');
    expect(verifyState(paths).ok).toBe(true);

    const metadataPath = path.join(paths.tasksDir, `${initial.taskId}.meta.json`);
    const raw = JSON.parse(fs.readFileSync(metadataPath, 'utf8')) as TaskMetadataV2;
    raw.revision += 1;
    fs.writeFileSync(metadataPath, `${JSON.stringify(raw, null, 2)}\n`);
    const verification = verifyState(paths) as { ok: boolean; issues: string[]; checks: Array<{ issues: string[] }>; index: { issues: string[] } };
    expect(bound.snapshot.orchestrator?.agentId).toBe('orch');
    expect(verification.ok).toBe(false);
    expect(JSON.stringify(verification)).toMatch(/audit continuity|source of truth|invalid/i);
  });
  it('rejects tampered historical orchestrator principals and audit payload digests', () => {
    const paths = makePaths();
    const initial = create(paths, '9');
    const bound = bind(paths, initial, '9');
    committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'START',
      commandId: 'start-9',
      expectedRevision: bound.snapshot.revision,
    }, bound.principal));
    expect(verifyState(paths).ok).toBe(true);

    const original = fs.readFileSync(paths.eventsFile, 'utf8');
    const rows = original.trimEnd().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    const start = rows.find((row) => row.commandId === 'start-9')!;
    start.principal = {
      kind: 'orchestrator',
      agentId: 'intruder',
      sessionKey: 'agent:orch:subagent:orch-session',
      sessionId: 'orch-session',
      bindingEpoch: 1,
    };
    fs.writeFileSync(paths.eventsFile, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    const principalTamper = verifyState(paths) as { ok: boolean; checks: Array<{ issues: string[] }> };
    expect(principalTamper.ok).toBe(false);
    expect(principalTamper.checks[0].issues.join(' ')).toMatch(/historical BIND/);

    const digestRows = original.trimEnd().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    digestRows.find((row) => row.commandId === 'start-9')!.payloadDigest = 'a'.repeat(64);
    fs.writeFileSync(paths.eventsFile, `${digestRows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    const digestTamper = verifyState(paths) as { ok: boolean; checks: Array<{ issues: string[] }> };
    expect(digestTamper.ok).toBe(false);
    expect(digestTamper.checks[0].issues.join(' ')).toMatch(/payload digest/);
  });
  it('keeps typed audit and operational rows while diagnosing malformed and torn records', () => {
    const paths = makePaths();
    const snapshot = create(paths, '8');
    appendEvent(paths.eventsFile, { event: 'progress_report', taskId: snapshot.taskId, payload: { message: 'alive' } });
    fs.appendFileSync(paths.eventsFile, '{malformed}\n');
    fs.appendFileSync(paths.eventsFile, JSON.stringify({ event: 'progress_report', taskId: snapshot.taskId, ts: new Date().toISOString(), payload: {} }));

    const read = readEventLog(paths.eventsFile);
    expect(read.auditEvents).toHaveLength(1);
    expect(read.operationalEvents).toHaveLength(1);
    expect(read.diagnostics.map((diagnostic) => diagnostic.kind)).toEqual(['malformed_json', 'torn_tail']);
  });
  it('contains task paths, enforces snapshot identity, and quarantines only proven-stale locks', () => {
    const paths = makePaths();
    const escape = createTask(paths, { commandId: 'escape', taskId: '../escape', title: 'escape', description: 'escape' });
    expect(escape.ok).toBe(false);
    if (!escape.ok) {
      expect(escape.error.code).toBe('metadata_invalid');
      expect(escape.outcome).toBe('rejected');
      expect(escape.snapshotUnchanged).toBe(true);
    }

    const snapshot = create(paths, '10');
    const metadataPath = taskStorePaths(paths, snapshot.taskId).metadata;
    const raw = JSON.parse(fs.readFileSync(metadataPath, 'utf8')) as Record<string, unknown>;
    raw.taskId = 'TASK-20260713-SUBSTITUTE';
    fs.writeFileSync(metadataPath, `${JSON.stringify(raw)}\n`);
    expect(() => readTaskMetadata(paths, snapshot.taskId)).toThrow(/requested identity/);

    const lockPath = taskStorePaths(paths, 'TASK-20260713-LOCK').lock;
    const fsyncOrder: string[] = [];
    const originalRename = fs.renameSync.bind(fs);
    const originalFsync = fs.fsyncSync.bind(fs);
    const fsyncOrderSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      fsyncOrder.push('fsync');
      return originalFsync(fd);
    });
    const publicationSpy = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      fsyncOrder.push('rename');
      if (String(destination) === lockPath) {
        expect(fs.lstatSync(String(source)).isDirectory()).toBe(true);
        expect(fs.readFileSync(path.join(String(source), 'owner.json'), 'utf8')).toMatch(/fsync-order-owner/);
      }
      originalRename(source, destination);
    });
    try {
      const ordered = acquireTaskLock(paths, 'TASK-20260713-LOCK', 'fsync-order-owner');
      expect(fsyncOrder.indexOf('rename')).toBeGreaterThanOrEqual(3);
      expect(fsyncOrder.slice(0, fsyncOrder.indexOf('rename'))).toEqual(['fsync', 'fsync', 'fsync']);
      ordered.release();
    } finally {
      publicationSpy.mockRestore();
      fsyncOrderSpy.mockRestore();
    }

    let failPublicationReadback = false;
    const originalReadbackRename = fs.renameSync.bind(fs);
    const originalLstat = fs.lstatSync.bind(fs);
    const readbackRenameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      originalReadbackRename(source, destination);
      if (String(destination) === lockPath) failPublicationReadback = true;
    });
    const readbackSpy = vi.spyOn(fs, 'lstatSync').mockImplementation((target) => {
      if (failPublicationReadback && String(target) === lockPath) {
        failPublicationReadback = false;
        throw new Error('simulated publication readback failure');
      }
      return originalLstat(target);
    });
    try {
      expect(() => acquireTaskLock(paths, 'TASK-20260713-LOCK', 'readback-failure-owner')).toThrow(/simulated publication readback failure/);
    } finally {
      readbackSpy.mockRestore();
      readbackRenameSpy.mockRestore();
    }
    expect(fs.existsSync(lockPath)).toBe(false);
    const afterReadbackFailure = acquireTaskLock(paths, 'TASK-20260713-LOCK', 'after-readback-failure');
    afterReadbackFailure.release();

    const interruptedOwnerWrite = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((file) => {
      if (typeof file === 'number') fs.writeSync(file, '{"schemaVersion":');
      throw new Error('simulated owner publication failure');
    });
    try {
      expect(() => acquireTaskLock(paths, 'TASK-20260713-LOCK', 'interrupted-owner')).toThrow(/simulated owner publication failure/);
    } finally {
      interruptedOwnerWrite.mockRestore();
    }
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.readdirSync(path.dirname(lockPath)).some((name) => name.startsWith(`${path.basename(lockPath)}.initializing-`))).toBe(false);
    const missingOwnerInitialization = `${lockPath}.initializing-missing-owner`;
    const truncatedOwnerInitialization = `${lockPath}.initializing-truncated-owner`;
    fs.mkdirSync(missingOwnerInitialization, { recursive: true });
    fs.mkdirSync(truncatedOwnerInitialization, { recursive: true });
    fs.writeFileSync(path.join(truncatedOwnerInitialization, 'owner.json'), '{"schemaVersion":');
    const initialized = acquireTaskLock(paths, 'TASK-20260713-LOCK', 'fully-initialized-owner');
    expect(JSON.parse(fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8'))).toMatchObject({
      schemaVersion: 1, operationId: 'fully-initialized-owner',
    });
    initialized.release();
    fs.mkdirSync(lockPath);
    const old = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(lockPath, old, old);
    const recoveredMissingOwner = acquireTaskLock(paths, 'TASK-20260713-LOCK', 'recovered-missing-owner');
    recoveredMissingOwner.release();

    fs.mkdirSync(lockPath);
    fs.writeFileSync(path.join(lockPath, 'owner.json'), '{"schemaVersion":');
    fs.utimesSync(path.join(lockPath, 'owner.json'), old, old);
    fs.utimesSync(lockPath, old, old);
    const recoveredTruncatedOwner = acquireTaskLock(paths, 'TASK-20260713-LOCK', 'recovered-truncated-owner');
    recoveredTruncatedOwner.release();


    const live = acquireTaskLock(paths, 'TASK-20260713-LOCK', 'live-owner');
    expect(() => acquireTaskLock(paths, 'TASK-20260713-LOCK', 'must-not-steal-live')).toThrow(/Lock is busy/);
    live.release();
    fs.mkdirSync(lockPath, { recursive: true });
    fs.writeFileSync(path.join(lockPath, 'owner.json'), `${JSON.stringify({
      schemaVersion: 1, host: os.hostname(), pid: 99_999_999, operationId: 'dead-owner', acquiredAt: new Date().toISOString(),
    })}\n`);
    let winner: ReturnType<typeof acquireTaskLock> | undefined;
    let replacementSnapshot = '';
    let pausedBeforeMove = false;
    const staleRename = fs.renameSync.bind(fs);
    const reclaimSpy = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      if (String(source) === lockPath && path.basename(String(destination)) === 'lock' && !pausedBeforeMove) {
        pausedBeforeMove = true;
        staleRename(source, destination);
        winner = acquireTaskLock(paths, 'TASK-20260713-LOCK', 'reclaim-winner');
        replacementSnapshot = fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8');
        return staleRename(source, destination);
      }
      staleRename(source, destination);
    });
    try {
      expect(() => acquireTaskLock(paths, 'TASK-20260713-LOCK', 'delayed-reclaimer')).toThrow(/Lock is busy/);
      expect(pausedBeforeMove).toBe(true);
      expect(fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8')).toBe(replacementSnapshot);
      expect(JSON.parse(replacementSnapshot)).toMatchObject({ operationId: 'reclaim-winner' });
    } finally {
      reclaimSpy.mockRestore();
      winner?.release();
    }

    const originalOwner = acquireTaskLock(paths, 'TASK-20260713-LOCK', 'original-owner');
    const displaced = `${lockPath}.displaced`;
    fs.renameSync(lockPath, displaced);
    const replacementOwner = acquireTaskLock(paths, 'TASK-20260713-LOCK', 'replacement-owner');
    originalOwner.release();
    expect(JSON.parse(fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8'))).toMatchObject({ operationId: 'replacement-owner' });
    replacementOwner.release();

    fs.mkdirSync(lockPath, { recursive: true });
    fs.writeFileSync(path.join(lockPath, 'owner.json'), '{unknown-owner}\n');
    expect(() => acquireTaskLock(paths, 'TASK-20260713-LOCK', 'must-not-steal')).toThrow(/Lock is busy/);

    fs.rmSync(lockPath, { recursive: true, force: true });
    fs.mkdirSync(lockPath);
    fs.writeFileSync(path.join(lockPath, 'owner.json'), `${JSON.stringify({
      schemaVersion: 2, host: os.hostname(), pid: 99_999_999, operationId: 'forward-owner',
      acquiredAt: new Date().toISOString(), extra: true,
    })}\n`);
    fs.utimesSync(path.join(lockPath, 'owner.json'), old, old);
    fs.utimesSync(lockPath, old, old);
    expect(() => acquireTaskLock(paths, 'TASK-20260713-LOCK', 'must-not-steal-aged-unknown')).toThrow(/Lock is busy/);

    fs.rmSync(lockPath, { recursive: true, force: true });
    fs.mkdirSync(lockPath);
    fs.writeFileSync(path.join(lockPath, 'owner.json'), '{"schemaVersion":2');
    fs.utimesSync(path.join(lockPath, 'owner.json'), old, old);
    fs.utimesSync(lockPath, old, old);
    expect(() => acquireTaskLock(paths, 'TASK-20260713-LOCK', 'must-not-steal-incomplete-forward')).toThrow(/Lock is busy/);
  });

  it('rejects corrupt closed snapshot and audit envelopes', () => {
    const snapshotPaths = makePaths();
    const snapshot = create(snapshotPaths, '11');
    const metadataPath = taskStorePaths(snapshotPaths, snapshot.taskId).metadata;
    const raw = JSON.parse(fs.readFileSync(metadataPath, 'utf8')) as Record<string, unknown>;
    (raw.lastReceipt as Record<string, unknown>).unexpected = true;
    fs.writeFileSync(metadataPath, `${JSON.stringify(raw)}\n`);
    expect(() => readTaskMetadata(snapshotPaths, snapshot.taskId)).toThrow(/Unknown lastReceipt field/);

    const auditPaths = makePaths();
    create(auditPaths, '12');
    const event = readAudit(auditPaths).events[0];
    fs.appendFileSync(auditPaths.eventsFile, `${JSON.stringify({ ...event, unexpected: true })}\n`);
    expect(() => readAudit(auditPaths)).toThrow(/Malformed interior audit row/);
  });

  it('rejects repair field injection and repair of native v2 snapshots', () => {
    const paths = makePaths(); const taskId = 'TASK-20260713-013';
    fs.mkdirSync(paths.tasksDir, { recursive: true });
    fs.writeFileSync(path.join(paths.tasksDir, `${taskId}.json`), `${JSON.stringify({
      taskId, status: 'OPEN', title: 'legacy', description: 'legacy task', requiredAgents: [],
      createdAt: new Date().toISOString(), executionUnits: [],
    })}\n`);
    const injected = executeTaskCommand(paths, taskId, {
      operation: 'REPAIR_LEGACY', commandId: 'repair-injected', expectedRevision: 0,
      patch: { title: 'safe', status: 'REPORTED' },
    } as never, localOperatorPrincipal());
    expect(injected.ok).toBe(false);
    if (!injected.ok) expect(injected.error.code).toBe('repair_field_forbidden');

    const native = create(paths, '14');
    const nonLegacy = executeTaskCommand(paths, native.taskId, {
      operation: 'REPAIR_LEGACY', commandId: 'repair-native', expectedRevision: native.revision, patch: { title: 'changed' },
    }, localOperatorPrincipal());
    expect(nonLegacy.ok).toBe(false);
    if (!nonLegacy.ok) expect(nonLegacy.error.code).toBe('legacy_repair_invalid');
  });

  it('rejects command identity reuse across tasks and serializes request rejection retries', () => {
    const paths = makePaths();
    const first = create(paths, '15'); const firstBound = bind(paths, first, '15');
    const second = create(paths, '16'); const secondBound = bind(paths, second, '16');
    expect(executeTaskCommand(paths, first.taskId, {
      operation: 'START', commandId: 'cross-task-start', expectedRevision: firstBound.snapshot.revision,
    }, firstBound.principal).ok).toBe(true);
    const collision = executeTaskCommand(paths, second.taskId, {
      operation: 'START', commandId: 'cross-task-start', expectedRevision: secondBound.snapshot.revision,
    }, secondBound.principal);
    expect(collision.ok).toBe(false);
    if (!collision.ok) expect(collision.error.code).toBe('command_id_collision');

    const started = committed(executeTaskCommand(paths, second.taskId, {
      operation: 'START', commandId: 'start-16', expectedRevision: secondBound.snapshot.revision,
    }, secondBound.principal));
    committed(requestTaskBlock(paths, { commandId: 'request-16', taskId: second.taskId, reason: 'operator_blocked' }));
    const request = listOperationalRequests(paths, second.taskId).find((item) => item.kind === 'BLOCK_REQUEST')!;
    const reject = {
      operation: 'REJECT_BLOCK_REQUEST' as const, commandId: 'reject-16', expectedRevision: started.revision,
      requestId: request.requestId, reason: 'continue',
    };
    const rejected = resolveBlockRequest(paths, second.taskId, reject, secondBound.principal);
    expect(rejected.ok).toBe(true);
    if (!rejected.ok) throw new Error(rejected.error.message);

    const rebound = committed(executeTaskCommand(paths, second.taskId, {
      operation: 'BIND_ORCHESTRATOR', commandId: 'rebind-16', expectedRevision: started.revision,
      agentId: 'orch-next', sessionKey: 'agent:orch-next:subagent:next-session', sessionId: 'next-session',
      eligibleAgentIds: ['orch-next'],
    }, secondBound.principal));
    const reboundPrincipal = resolveOrchestratorPrincipal(rebound, {
      agentId: 'orch-next', sessionKey: 'agent:orch-next:subagent:next-session', sessionId: 'next-session',
      bindingEpoch: rebound.orchestrator!.bindingEpoch,
    });

    const retry = resolveBlockRequest(paths, second.taskId, reject, secondBound.principal);
    expect(retry.ok).toBe(true);
    if (retry.ok) {
      expect(retry.outcome).toBe('idempotent');
      expect(retry.receipt).toEqual(rejected.receipt);
    }
    const rejectCollision = resolveBlockRequest(paths, second.taskId, {
      ...reject, expectedRevision: rebound.revision,
    }, secondBound.principal);
    expect(rejectCollision.ok).toBe(false);
    if (!rejectCollision.ok) expect(rejectCollision.error.code).toBe('command_id_collision');

    const lateAck = resolveBlockRequest(paths, second.taskId, {
      operation: 'ACK_BLOCK_REQUEST', commandId: 'late-ack-16', expectedRevision: rebound.revision, requestId: request.requestId,
    }, reboundPrincipal);
    expect(lateAck.ok).toBe(false);
    if (!lateAck.ok) expect(lateAck.error.code).toBe('request_resolved');
  });

  it('reserves a global command identity before publishing either task snapshot', () => {
    const paths = makePaths();
    const first = create(paths, '19'); const firstBound = bind(paths, first, '19');
    const second = create(paths, '20'); const secondBound = bind(paths, second, '20');
    const firstMetadata = taskStorePaths(paths, first.taskId).metadata;
    const originalRename = fs.renameSync.bind(fs);
    let interleaved = false;
    let raced: CommitResult | undefined;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      if (!interleaved && String(destination) === firstMetadata && String(source).endsWith('.tmp')) {
        interleaved = true;
        raced = executeTaskCommand(paths, second.taskId, {
          operation: 'START', commandId: 'reserved-concurrent-start', expectedRevision: secondBound.snapshot.revision,
        }, secondBound.principal);
      }
      originalRename(source, destination);
    });
    try {
      expect(executeTaskCommand(paths, first.taskId, {
        operation: 'START', commandId: 'reserved-concurrent-start', expectedRevision: firstBound.snapshot.revision,
      }, firstBound.principal).ok).toBe(true);
    } finally {
      rename.mockRestore();
    }

    expect(interleaved).toBe(true);
    expect(raced?.ok).toBe(false);
    if (raced && !raced.ok) expect(raced.error.code).toBe('command_id_collision');
    expect(readTaskMetadata(paths, second.taskId)?.revision).toBe(secondBound.snapshot.revision);
    expect(readAudit(paths).events.filter((event) => event.commandId === 'reserved-concurrent-start')).toHaveLength(1);
  });

  it('starts in-doubt only at rename invocation and releases locks after fallible work', () => {
    const paths = makePaths();
    const initial = create(paths, '21'); const bound = bind(paths, initial, '21');
    const metadata = taskStorePaths(paths, initial.taskId).metadata;
    const originalOpen = fs.openSync.bind(fs);
    const beforeRename = vi.spyOn(fs, 'openSync').mockImplementation(((file, flags, mode) => {
      if (typeof file === 'string' && file.startsWith(`${metadata}.`) && file.endsWith('.tmp')) {
        throw new Error('simulated pre-rename open failure');
      }
      return originalOpen(file, flags, mode);
    }) as typeof fs.openSync);
    let failed: CommitResult;
    try {
      failed = executeTaskCommand(paths, initial.taskId, {
        operation: 'START', commandId: 'pre-rename-failure', expectedRevision: bound.snapshot.revision,
      }, bound.principal);
    } finally {
      beforeRename.mockRestore();
    }
    expect(failed!.ok).toBe(false);
    if (!failed!.ok) {
      expect(failed!.outcome).toBe('failed');
      expect(failed!.snapshotUnchanged).toBe(true);
    }
    expect(readTaskMetadata(paths, initial.taskId)?.revision).toBe(bound.snapshot.revision);
    const afterPreRename = acquireTaskLock(paths, initial.taskId, 'after-pre-rename');
    afterPreRename.release();

    const originalRename = fs.renameSync.bind(fs);
    const atRename = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      if (String(destination) === metadata && String(source).endsWith('.tmp')) throw new Error('simulated rename failure');
      originalRename(source, destination);
    });
    let uncertain: CommitResult;
    try {
      uncertain = executeTaskCommand(paths, initial.taskId, {
        operation: 'START', commandId: 'at-rename-failure', expectedRevision: bound.snapshot.revision,
      }, bound.principal);
    } finally {
      atRename.mockRestore();
    }
    expect(uncertain!.ok).toBe(false);
    if (!uncertain!.ok) {
      expect(uncertain!.outcome).toBe('recoverable_in_doubt');
      expect(uncertain!.snapshotUnchanged).toBe(false);
    }
    expect(executeTaskCommand(paths, initial.taskId, {
      operation: 'START', commandId: 'at-rename-failure', expectedRevision: bound.snapshot.revision,
    }, bound.principal).ok).toBe(true);

    const invalidCreate = {
      commandId: 'invalid-create-lock-release', taskId: 'TASK-20260713-LOCK-RELEASE', title: '', description: 'invalid',
    };
    expect(createTask(paths, invalidCreate).ok).toBe(false);
    const createLock = acquireCreateLock(paths, 'after-invalid-create');
    const taskLock = acquireTaskLock(paths, invalidCreate.taskId, 'after-invalid-create');
    taskLock.release();
    createLock.release();

    const cyclic = { operation: 'RESUME', commandId: 'cyclic-hash', expectedRevision: 0 } as Record<string, unknown>;
    cyclic.self = cyclic;
    expect(executeTaskCommand(paths, initial.taskId, cyclic as never, bound.principal).ok).toBe(false);
    const afterHash = acquireTaskLock(paths, initial.taskId, 'after-cyclic-hash');
    afterHash.release();
  });

  it('returns the original CREATE receipt after later task commits', () => {
    const paths = makePaths();
    const input = {
      commandId: 'stable-create-receipt', taskId: 'TASK-20260713-022', title: 'stable create', description: 'stable receipt',
    };
    const created = createTask(paths, input);
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.error.message);
    const originalReceipt = created.receipt;
    bind(paths, created.snapshot, '22');

    const retry = createTask(paths, input);
    expect(retry.ok).toBe(true);
    if (retry.ok) {
      expect(retry.outcome).toBe('idempotent');
      expect(retry.receipt).toEqual(originalReceipt);
      expect(retry.snapshot.orchestrator?.agentId).toBe('orch');
    }
  });

  it('rejects legacy DONE units that cannot prove accepted immutable evidence', () => {
    const paths = makePaths(); const taskId = 'TASK-20260713-023';
    fs.mkdirSync(paths.tasksDir, { recursive: true });
    fs.writeFileSync(path.join(paths.tasksDir, `${taskId}.json`), `${JSON.stringify({
      taskId, status: 'OPEN', title: 'legacy terminal', description: 'ambiguous evidence', requiredAgents: ['worker'],
      createdAt: new Date().toISOString(), executionUnits: [{ id: 'unit-a', title: 'unit A', owner: 'worker', status: 'DONE' }],
    })}\n`);
    const result = executeTaskCommand(paths, taskId, {
      operation: 'REPAIR_LEGACY', commandId: 'reject-legacy-done', expectedRevision: 0, patch: { title: 'still invalid' },
    }, localOperatorPrincipal());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('legacy_repair_invalid');
    expect(fs.existsSync(taskStorePaths(paths, taskId).metadata)).toBe(false);
    const lock = acquireTaskLock(paths, taskId, 'after-legacy-rejection');
    lock.release();
  });

  it('uses strict diagnostics, closed block reasons, stable request receipts, and locale-independent keys', () => {
    expect(canonicalJson({ ä: 4, a: 3, Z: 2, A: 1 })).toBe('{"A":1,"Z":2,"a":3,"ä":4}');

    const paths = makePaths(); const initial = create(paths, '24'); const bound = bind(paths, initial, '24');
    const started = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'START', commandId: 'start-24', expectedRevision: bound.snapshot.revision,
    }, bound.principal));
    const invalidReason = requestTaskBlock(paths, {
      commandId: 'invalid-block-reason', taskId: initial.taskId, reason: 'other',
    } as never);
    expect(invalidReason.ok).toBe(false);
    if (!invalidReason.ok) expect(invalidReason.error.code).toBe('invalid_request_reason');

    const requestInput = { commandId: 'stable-block-request', taskId: initial.taskId, reason: 'operator_blocked' as const };
    const request = requestTaskBlock(paths, requestInput);
    expect(request.ok).toBe(true);
    const prepared = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'PREPARE_WORKER', commandId: 'prepare-24', expectedRevision: started.revision,
      unitId: 'unit-a', title: 'unit A', owner: 'worker', eligibleAgents: ['worker'], agentId: 'worker',
      label: 'unit-a', projectDir: '/tmp/project', promptDigest: 'prompt',
    }, bound.principal));
    const requestRetry = requestTaskBlock(paths, requestInput);
    expect(requestRetry.ok).toBe(true);
    if (request.ok && requestRetry.ok) expect(requestRetry.receipt).toEqual(request.receipt);

    const staleInput = {
      commandId: 'stable-stale-request', taskId: initial.taskId, reason: 'session_dead', diagnostic: { state: 'deleted' },
    };
    const stale = recordStaleDetection(paths, staleInput);
    expect(stale.ok).toBe(true);
    committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'REGISTER_WORKER', commandId: 'register-24', expectedRevision: prepared.revision,
      unitId: 'unit-a', assignmentEpoch: 1, agentId: 'worker', label: 'unit-a', projectDir: '/tmp/project',
      sessionKey: 'worker-key', sessionId: 'worker-session', runId: 'worker-run',
    }, bound.principal));
    const staleRetry = recordStaleDetection(paths, staleInput);
    expect(staleRetry.ok).toBe(true);
    if (stale.ok && staleRetry.ok) expect(staleRetry.receipt).toEqual(stale.receipt);

    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    const invalidDiagnostics: unknown[] = [
      { value: undefined }, { value: () => undefined }, { value: Symbol('invalid') },
      { value: Number.POSITIVE_INFINITY }, cycle, new Date(),
    ];
    invalidDiagnostics.forEach((diagnostic, index) => {
      const result = recordStaleDetection(paths, {
        commandId: `invalid-stale-${index}`, taskId: initial.taskId, reason: 'invalid', diagnostic: diagnostic as Record<string, unknown>,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe('stale_detection_invalid');
    });
    expect(readAudit(paths).events.some((event) => event.commandId.startsWith('invalid-stale-'))).toBe(false);
  });

  it('serializes request-list audit reads behind the global append lock', () => {
    const paths = makePaths(); const snapshot = create(paths, '25');
    const originalLength = fs.statSync(paths.eventsFile).size;
    const global = acquireAuditLock(paths, 'active-audit-writer');
    try {
      fs.appendFileSync(paths.eventsFile, '{"schemaVersion":');
      expect(() => listOperationalRequests(paths, snapshot.taskId)).toThrow(/Lock is busy/);
    } finally {
      fs.truncateSync(paths.eventsFile, originalLength);
      global.release();
    }
    expect(listOperationalRequests(paths, snapshot.taskId)).toEqual([]);
  });

  it('uses one strict canonical byte representation for evidence identity', () => {
    const artifact = { schemaVersion: 1 as const, taskId: 'TASK-20260713-CANONICAL', unitId: 'unit-a',
      submissionId: 'submission-a', assignmentEpoch: 1, payload: { zebra: 2, alpha: [true, null, 'value'] } };
    const encoded = encodeEvidence(artifact);
    const paths = makePaths();
    const staged = stageEvidence(paths, 'canonical-command', artifact);

    expect(staged.byteLength).toBe(encoded.length);
    expect(staged.digest).toBe(crypto.createHash('sha256').update(encoded).digest('hex'));
    expect(fs.readFileSync(staged.tempPath)).toEqual(encoded);
    expect(encoded.toString('utf8')).toBe('{"assignmentEpoch":1,"payload":{"alpha":[true,null,"value"],"zebra":2},"schemaVersion":1,"submissionId":"submission-a","taskId":"TASK-20260713-CANONICAL","unitId":"unit-a"}\n');
    expect(() => encodeEvidence({ ...artifact, unexpected: true } as never)).toThrow(/closed envelope/);
    expect(() => encodeEvidence({ ...artifact, payload: { unsupported: undefined } })).toThrow(/not a JSON value/);
    expect(() => encodeEvidence({ ...artifact, payload: { noncanonical: -0 } })).toThrow(/canonical JSON number/);
    expect(() => encodeEvidence({ ...artifact, payload: new Date() })).toThrow(/plain JSON object/);
    const sparsePayload: string[] = [];
    sparsePayload[1] = 'sparse';
    expect(() => encodeEvidence({ ...artifact, payload: sparsePayload })).toThrow(/sparse or extended array/);
  });

  it('bounds and contains every evidence identifier-derived path', () => {
    const paths = makePaths();
    const accepted = evidencePaths(paths, 'T'.repeat(128), 'u'.repeat(128), 'c'.repeat(128), 's'.repeat(128));
    expect(path.relative(paths.evidenceDir, accepted.tempPath)).not.toMatch(/^\.\./);
    expect(path.basename(accepted.tempPath)).toBe(`${'c'.repeat(128)}.tmp`);
    expect(() => evidencePaths(paths, 'task', '../unit', 'command', 'submission')).toThrow(/Invalid evidence unitId/);
    expect(() => evidencePaths(paths, 'task', 'unit', 'nested/command', 'submission')).toThrow(/Invalid evidence commandId/);
    expect(() => evidencePaths(paths, 'task', 'unit', 'command', '..')).toThrow(/Invalid evidence submissionId/);

    const root = path.parse(paths.evidenceDir).root;
    const overlongRoot = path.join(root, ...Array.from({ length: 8 }, () => 'r'.repeat(128)));
    expect(() => evidencePaths({ ...paths, evidenceDir: overlongRoot }, 'task', 'unit', 'command', 'submission')).toThrow(/filesystem path limits/);
  });

  it('fsyncs evidence directories before publishing a staged temp entry', () => {
    const paths = makePaths();
    const artifact = { schemaVersion: 1 as const, taskId: 'TASK-20260713-DURABLE', unitId: 'unit-a',
      submissionId: 'submission-a', assignmentEpoch: 1, payload: { summary: 'durable' } };
    const originalFsync = fs.fsyncSync.bind(fs);
    const fsyncKinds: Array<'directory' | 'file'> = [];
    const spy = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      fsyncKinds.push(fs.fstatSync(fd).isDirectory() ? 'directory' : 'file');
      return originalFsync(fd);
    });
    try {
      stageEvidence(paths, 'durable-command', artifact);
    } finally {
      spy.mockRestore();
    }
    const fileFsync = fsyncKinds.indexOf('file');
    expect(fileFsync).toBeGreaterThan(0);
    expect(fsyncKinds.slice(0, fileFsync).every((kind) => kind === 'directory')).toBe(true);
  });

  it('preserves the durable temp name until final evidence publication is durable', () => {
    const paths = makePaths();
    const artifact = { schemaVersion: 1 as const, taskId: 'TASK-20260713-FINALIZE', unitId: 'unit-a',
      submissionId: 'submission-a', assignmentEpoch: 1, payload: { summary: 'recoverable' } };
    const staged = stageEvidence(paths, 'finalize-command', artifact);
    const originalLink = fs.linkSync.bind(fs);
    const originalFsync = fs.fsyncSync.bind(fs);
    let linked = false;
    let fsyncsAfterLink = 0;
    const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementation((source, destination) => {
      originalLink(source, destination);
      linked = true;
    });
    const fsyncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      fsyncsAfterLink += linked ? 1 : 0;
      if (linked && fsyncsAfterLink === 2) throw new Error('simulated final parent fsync failure');
      return originalFsync(fd);
    });
    try {
      expect(() => finalizeEvidence(paths, staged)).toThrow(/simulated final parent fsync failure/);
    } finally {
      fsyncSpy.mockRestore();
      linkSpy.mockRestore();
    }
    expect(fs.existsSync(staged.finalPath)).toBe(true);
    expect(fs.existsSync(staged.tempPath)).toBe(true);

    finalizeEvidence(paths, staged);
    expect(fs.existsSync(staged.finalPath)).toBe(true);
    expect(fs.existsSync(staged.tempPath)).toBe(false);
  });

  it('fsyncs a torn-tail quarantine and its parent before truncating audit', () => {
    const paths = makePaths();
    fs.mkdirSync(path.dirname(paths.eventsFile), { recursive: true });
    fs.writeFileSync(paths.eventsFile, '{}\n{"torn":');
    const originalBytes = fs.readFileSync(paths.eventsFile);
    const originalFsync = fs.fsyncSync.bind(fs);
    let quarantineFsyncs = 0;
    const failureSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      quarantineFsyncs += 1;
      if (quarantineFsyncs === 2) throw new Error('simulated quarantine parent fsync failure');
      return originalFsync(fd);
    });
    try {
      expect(() => readAudit(paths, true)).toThrow(/simulated quarantine parent fsync failure/);
    } finally {
      failureSpy.mockRestore();
    }
    expect(fs.readFileSync(paths.eventsFile)).toEqual(originalBytes);
    const order: Array<'file' | 'directory' | 'truncate'> = [];
    const originalTruncate = fs.truncateSync.bind(fs);
    const fsyncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      order.push(fs.fstatSync(fd).isDirectory() ? 'directory' : 'file');
      return originalFsync(fd);
    });
    const truncateSpy = vi.spyOn(fs, 'truncateSync').mockImplementation((file, length) => {
      order.push('truncate');
      return originalTruncate(file, length);
    });
    try {
      const repaired = readAudit(paths, true);
      expect(repaired.diagnostics).toHaveLength(1);
      expect(fs.readFileSync(repaired.diagnostics[0].quarantine, 'utf8')).toBe('{"torn":');
    } finally {
      truncateSpy.mockRestore();
      fsyncSpy.mockRestore();
    }
    expect(order.slice(0, 3)).toEqual(['file', 'directory', 'truncate']);
  });
  it('rolls back a partial evidence temp file', () => {
    const paths = makePaths();
    const artifact = { schemaVersion: 1 as const, taskId: 'TASK-20260713-017', unitId: 'unit-a',
      submissionId: 'unit-a-1-1', assignmentEpoch: 1, payload: { summary: 'partial' } };
    const locations = evidencePaths(paths, artifact.taskId, artifact.unitId, 'submit-partial', artifact.submissionId);
    const spy = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => { throw new Error('simulated fsync failure'); });
    try {
      expect(() => stageEvidence(paths, 'submit-partial', artifact)).toThrow(/simulated fsync failure/);
    } finally {
      spy.mockRestore();
    }
    expect(fs.existsSync(locations.tempPath)).toBe(false);
  });

  it('reserves PREPARE for the first assignment and expired epochs for REASSIGN while IN_PROGRESS', () => {
    const paths = makePaths(); const initial = create(paths, '18'); const bound = bind(paths, initial, '18');
    const beforeStart = executeTaskCommand(paths, initial.taskId, {
      operation: 'PREPARE_WORKER', commandId: 'prepare-before-start', expectedRevision: bound.snapshot.revision,
      unitId: 'unit-a', title: 'unit A', owner: 'worker', eligibleAgents: ['worker'], agentId: 'worker',
      label: 'unit-a', projectDir: '/tmp/project', promptDigest: 'prompt',
    }, bound.principal);
    expect(beforeStart.ok).toBe(false);
    if (!beforeStart.ok) expect(beforeStart.error.code).toBe('task_not_executable');

    const started = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'START', commandId: 'start-18', expectedRevision: bound.snapshot.revision,
    }, bound.principal));
    const prepared = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'PREPARE_WORKER', commandId: 'prepare-18', expectedRevision: started.revision,
      unitId: 'unit-a', title: 'unit A', owner: 'worker', eligibleAgents: ['worker'], agentId: 'worker',
      label: 'unit-a', projectDir: '/tmp/project', promptDigest: 'prompt',
    }, bound.principal));
    const epoch = prepared.units[0].currentAssignmentEpoch!;
    const registered = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'REGISTER_WORKER', commandId: 'register-18', expectedRevision: prepared.revision,
      unitId: 'unit-a', assignmentEpoch: epoch, agentId: 'worker', label: 'unit-a', projectDir: '/tmp/project',
      sessionKey: 'worker-key', sessionId: 'worker-session', runId: 'worker-run',
    }, bound.principal));
    const expired = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'EXPIRE_ASSIGNMENT', commandId: 'expire-18', expectedRevision: registered.revision,
      unitId: 'unit-a', assignmentEpoch: epoch, reason: 'session gone',
    }, bound.principal));
    const secondPrepare = executeTaskCommand(paths, initial.taskId, {
      operation: 'PREPARE_WORKER', commandId: 'prepare-again-18', expectedRevision: expired.revision,
      unitId: 'unit-a', title: 'unit A', owner: 'worker', eligibleAgents: ['worker'], agentId: 'worker',
      label: 'unit-a-2', projectDir: '/tmp/project', promptDigest: 'prompt-2',
    }, bound.principal);
    expect(secondPrepare.ok).toBe(false);
    if (!secondPrepare.ok) expect(secondPrepare.error.code).toBe('unit_not_assignable');

    const blocked = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'BLOCK', commandId: 'block-18', expectedRevision: expired.revision,
    }, bound.principal));
    const blockedReassign = executeTaskCommand(paths, initial.taskId, {
      operation: 'REASSIGN_WORKER', commandId: 'reassign-blocked-18', expectedRevision: blocked.revision,
      unitId: 'unit-a', agentId: 'worker', label: 'unit-a-2', projectDir: '/tmp/project', promptDigest: 'prompt-2',
    }, bound.principal);
    expect(blockedReassign.ok).toBe(false);
    if (!blockedReassign.ok) expect(blockedReassign.error.code).toBe('task_not_executable');

    const resumed = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'RESUME', commandId: 'resume-18', expectedRevision: blocked.revision,
    }, bound.principal));
    const reassigned = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'REASSIGN_WORKER', commandId: 'reassign-18', expectedRevision: resumed.revision,
      unitId: 'unit-a', agentId: 'worker', label: 'unit-a-2', projectDir: '/tmp/project', promptDigest: 'prompt-2',
    }, bound.principal));
    expect(reassigned.units[0]).toMatchObject({ state: 'PREPARED', currentAssignmentEpoch: epoch + 1 });
  });
  it('normalizes every persisted command payload and rejects non-JSON or extended inputs', () => {
    const paths = makePaths(); const initial = create(paths, '26'); const bound = bind(paths, initial, '26');
    const started = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'START', commandId: 'start-26', expectedRevision: bound.snapshot.revision,
    }, bound.principal));
    const prepared = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'PREPARE_WORKER', commandId: 'prepare-26', expectedRevision: started.revision,
      unitId: 'unit-json', title: 'JSON unit', owner: 'worker', eligibleAgents: ['worker'], agentId: 'worker',
      label: 'unit-json', projectDir: '/tmp/project', promptDigest: 'prompt',
    }, bound.principal));
    const registered = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'REGISTER_WORKER', commandId: 'register-26', expectedRevision: prepared.revision,
      unitId: 'unit-json', assignmentEpoch: 1, agentId: 'worker', label: 'unit-json', projectDir: '/tmp/project',
      sessionKey: 'worker-key', sessionId: 'worker-session', runId: 'worker-run',
    }, bound.principal));
    const worker = resolveWorkerPrincipal(registered, {
      agentId: 'worker', sessionKey: 'worker-key', sessionId: 'worker-session', runId: 'worker-run',
      unitId: 'unit-json', assignmentEpoch: 1,
    });
    const invalidDiagnosis = executeTaskCommand(paths, initial.taskId, {
      operation: 'EXPIRE_ASSIGNMENT', commandId: 'invalid-expire-diagnosis', expectedRevision: registered.revision,
      unitId: 'unit-json', assignmentEpoch: 1, reason: 'lost', sessionDiagnosis: { observedAt: new Date() },
    }, bound.principal);
    expect(invalidDiagnosis.ok).toBe(false);
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    const invalidPayloads = [new Date(), 1n, cycle, Number.POSITIVE_INFINITY];
    invalidPayloads.forEach((payload, index) => {
      const result = executeTaskCommand(paths, initial.taskId, {
        operation: 'SUBMIT_UNIT_RESULT', commandId: `invalid-json-${index}`, expectedRevision: registered.revision,
        unitId: 'unit-json', assignmentEpoch: 1, payload,
      }, worker);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe('metadata_invalid');
    });

    const accessor = { summary: 'safe' };
    Object.defineProperty(accessor, 'secret', { enumerable: true, get: () => 'not-data' });
    expect(executeTaskCommand(paths, initial.taskId, {
      operation: 'SUBMIT_UNIT_RESULT', commandId: 'invalid-accessor', expectedRevision: registered.revision,
      unitId: 'unit-json', assignmentEpoch: 1, payload: accessor,
    }, worker).ok).toBe(false);
    expect(executeTaskCommand(paths, initial.taskId, {
      operation: 'START', commandId: 'extra-command-field', expectedRevision: registered.revision, unexpected: true,
    } as never, bound.principal).ok).toBe(false);
    const invalidCreateExtra = createTask(makePaths(), {
      commandId: 'invalid-create-extra', taskId: 'TASK-20260713-JSON-EXTRA', title: 'invalid', description: 'invalid',
      runtimeExtra: new Date(),
    } as never);
    expect(invalidCreateExtra.ok).toBe(false);

    const valid = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'SUBMIT_UNIT_RESULT', commandId: 'valid-json-26', expectedRevision: registered.revision,
      unitId: 'unit-json', assignmentEpoch: 1, payload: { zebra: 2, alpha: -0 },
    }, worker));
    const event = readAudit(paths).events.find((candidate) => candidate.commandId === 'valid-json-26')!;
    expect(event.payload.payload).toEqual({ alpha: 0, zebra: 2 });
    expect(event.payloadDigest).toBe(digestValue({ command: event.payload, principal: event.principal }));
    expect(JSON.stringify(event.payload)).toBe(canonicalJson(event.payload));
    expect(valid.lastReceipt?.payloadDigest).toBe(
      crypto.createHash('sha256').update(canonicalJson({ command: event.payload, principal: event.principal })).digest('hex'),
    );
  });

  it('bounds unit IDs so accepted units always produce legal generated submission IDs', () => {
    const paths = makePaths(); const initial = create(paths, '27'); const bound = bind(paths, initial, '27');
    const started = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'START', commandId: 'start-27', expectedRevision: bound.snapshot.revision,
    }, bound.principal));
    const unitId = `u${'x'.repeat(MAX_UNIT_ID_LENGTH - 1)}`;
    const prepared = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'PREPARE_WORKER', commandId: 'prepare-boundary-27', expectedRevision: started.revision,
      unitId, title: 'boundary', owner: 'worker', eligibleAgents: ['worker'], agentId: 'worker',
      label: 'boundary', projectDir: '/tmp/project', promptDigest: 'prompt',
    }, bound.principal));
    const registered = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'REGISTER_WORKER', commandId: 'register-boundary-27', expectedRevision: prepared.revision,
      unitId, assignmentEpoch: 1, agentId: 'worker', label: 'boundary', projectDir: '/tmp/project',
      sessionKey: 'worker-key', sessionId: 'worker-session', runId: 'worker-run',
    }, bound.principal));
    const worker = resolveWorkerPrincipal(registered, {
      agentId: 'worker', sessionKey: 'worker-key', sessionId: 'worker-session', runId: 'worker-run',
      unitId, assignmentEpoch: 1,
    });
    const submitted = committed(executeTaskCommand(paths, initial.taskId, {
      operation: 'SUBMIT_UNIT_RESULT', commandId: 'submit-boundary-27', expectedRevision: registered.revision,
      unitId, assignmentEpoch: 1, payload: { complete: true },
    }, worker));
    expect(submitted.units[0].submissions[0].id).toBe(`${unitId}-1-1`);
    expect(`${unitId}-${Number.MAX_SAFE_INTEGER}-${Number.MAX_SAFE_INTEGER}`).toHaveLength(128);

    const overlong = executeTaskCommand(paths, initial.taskId, {
      operation: 'PREPARE_WORKER', commandId: 'prepare-overlong-27', expectedRevision: submitted.revision,
      unitId: `${unitId}x`, title: 'too long', owner: 'worker', eligibleAgents: ['worker'], agentId: 'worker',
      label: 'too-long', projectDir: '/tmp/project', promptDigest: 'prompt',
    }, bound.principal);
    expect(overlong.ok).toBe(false);
    if (!overlong.ok) expect(overlong.error.code).toBe('metadata_invalid');
  });

  it('persists canonical immutable review policy through commands and CREATE recovery', () => {
    const paths = makePaths();
    expect(create(makePaths(), '31').reviewPolicy).toEqual({
      qa: { required: false, agentId: null },
      security: { required: false, agentIds: [] },
    });
    const input = {
      commandId: 'create-review-28', taskId: 'TASK-20260713-028', title: 'review', description: 'review contract',
      requiredAgents: ['orch', 'qa', 'sec-a', 'sec-b'],
      reviewPolicy: {
        qa: { required: true, agentId: 'qa' },
        security: { required: true, agentIds: ['sec-b', 'sec-a', 'sec-b'] },
      },
    };
    const created = committed(createTask(paths, input));
    expect(created.reviewPolicy).toEqual({
      qa: { required: true, agentId: 'qa' },
      security: { required: true, agentIds: ['sec-a', 'sec-b'] },
    });
    const createEvent = readAudit(paths).events.find((event) => event.commandId === input.commandId)!;
    expect(createEvent.payload.reviewPolicy).toEqual(created.reviewPolicy);
    expect(createEvent.payloadDigest).toBe(digestValue(createEvent.payload));
    expect(JSON.stringify(createEvent.payload)).toBe(canonicalJson(createEvent.payload));

    const pending: PendingCommit = {
      operation: 'CREATE_TASK', commandId: input.commandId, payloadDigest: created.lastReceipt!.payloadDigest,
      revisionAfter: 0, phase: 'AUDIT_DURABLE', event: createEvent, receipt: created.lastReceipt!,
    };
    const metadataPath = taskStorePaths(paths, created.taskId).metadata;
    fs.writeFileSync(metadataPath, `${JSON.stringify({ ...created, pendingCommit: pending }, null, 2)}\n`);
    const recovered = createTask(paths, input);
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) throw new Error(recovered.error.message);
    expect(recovered.snapshot.reviewPolicy).toEqual(created.reviewPolicy);

    const bound = bind(paths, recovered.snapshot, '28');
    expect(bound.snapshot.reviewPolicy).toEqual(created.reviewPolicy);
    expect(bound.snapshot.reviewPolicy).not.toBe(created.reviewPolicy);

    const unboundAgent = createTask(makePaths(), {
      commandId: 'invalid-review-agent', taskId: 'TASK-20260713-029', title: 'invalid', description: 'invalid',
      requiredAgents: ['orch'],
      reviewPolicy: {
        qa: { required: true, agentId: 'qa' },
        security: { required: false, agentIds: [] },
      },
    });
    expect(unboundAgent.ok).toBe(false);
    if (!unboundAgent.ok) expect(unboundAgent.error.code).toBe('metadata_invalid');

    const extraPolicyField = createTask(makePaths(), {
      commandId: 'invalid-review-extra', taskId: 'TASK-20260713-030', title: 'invalid', description: 'invalid',
      reviewPolicy: {
        qa: { required: false, agentId: null, unexpected: true },
        security: { required: false, agentIds: [] },
      },
    } as never);
    expect(extraPolicyField.ok).toBe(false);

    const legacyPaths = makePaths(); const legacyTaskId = 'TASK-20260713-LEGACY-QA';
    fs.mkdirSync(legacyPaths.tasksDir, { recursive: true });
    fs.writeFileSync(path.join(legacyPaths.tasksDir, `${legacyTaskId}.json`), `${JSON.stringify({
      taskId: legacyTaskId, status: 'OPEN', title: 'legacy review', description: 'legacy review',
      requiredAgents: ['legacy-qa'], qaAgentId: 'legacy-qa', executionUnits: [],
    })}\n`);
    const repairedLegacy = normalizeLegacyV1(legacyPaths, legacyTaskId)?.snapshot;
    expect(repairedLegacy).toBeDefined();
    expect(repairedLegacy!.reviewPolicy).toEqual({
      qa: { required: true, agentId: 'legacy-qa' },
      security: { required: false, agentIds: [] },
    });

    const tampered = JSON.parse(fs.readFileSync(metadataPath, 'utf8')) as Record<string, unknown>;
    ((tampered.reviewPolicy as Record<string, unknown>).security as Record<string, unknown>).agentIds = ['not-required'];
    fs.writeFileSync(metadataPath, `${JSON.stringify(tampered, null, 2)}\n`);
    expect(() => readTaskMetadata(paths, created.taskId)).toThrow(/requiredAgents/);
  });
  it('allows task 101 to recover while rejecting an oversized index candidate before allocation', () => {
    const paths = makePaths();
    // Two real commands bracket the budget; the remaining snapshots are cloned directly.
    // The contract under test is that the authoritative rebuild is not bounded by doctor's
    // candidate budget, which needs many readable snapshots, not many command pipelines.
    const filler = create(paths, 'index-filler');
    for (let index = 2; index <= TASK_METADATA_SCAN_DEFAULT_MAXIMUM_CANDIDATES; index += 1) {
      const taskId = `${filler.taskId}-clone-${index}`;
      atomicReplaceMetadata(paths, {
        ...filler,
        taskId,
        ...(filler.lastReceipt === undefined ? {} : { lastReceipt: { ...filler.lastReceipt, taskId } }),
      });
    }
    const last = create(paths, `index-${TASK_METADATA_SCAN_DEFAULT_MAXIMUM_CANDIDATES + 1}`);

    const event = readAudit(paths).events.find((item) => item.commandId === `create-index-${TASK_METADATA_SCAN_DEFAULT_MAXIMUM_CANDIDATES + 1}`);
    expect(event).toBeDefined();
    const pending: PendingCommit = {
      operation: 'CREATE_TASK', commandId: last.lastReceipt!.commandId, payloadDigest: last.lastReceipt!.payloadDigest,
      revisionAfter: last.revision, phase: 'AUDIT_DURABLE', event: event!, receipt: last!.lastReceipt!,
    };
    atomicReplaceMetadata(paths, { ...last, pendingCommit: pending });

    const recovered = recoverPendingCommit(paths, readTaskMetadata(paths, last.taskId)!);
    expect(recovered.ok).toBe(true);
    if (recovered.ok) expect(recovered.snapshot.pendingCommit).toBeUndefined();

    const oversizedCandidate = path.join(paths.tasksDir, '0-oversized.meta.json');
    fs.writeFileSync(oversizedCandidate, '');
    fs.truncateSync(oversizedCandidate, TASK_METADATA_DEFAULT_MAXIMUM_BYTES + 1);
    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      expect(() => rebuildTaskIndex(paths)).toThrow(TaskMetadataReadLimitError);
      expect(readSpy).not.toHaveBeenCalled();
    } finally {
      readSpy.mockRestore();
    }
  });
  it('refuses oversized metadata before replacing the readable durable snapshot', () => {
    const paths = makePaths();
    const snapshot = create(paths, 'metadata-write-bound');
    const oversized = { ...snapshot, description: 'x'.repeat(TASK_METADATA_DEFAULT_MAXIMUM_BYTES) };

    expect(() => atomicReplaceMetadata(paths, oversized)).toThrow(/exceeds maximum readable size/);
    expect(readTaskMetadata(paths, snapshot.taskId)).toEqual(snapshot);
  });
  it('rejects oversized metadata using fstat before allocating file contents', () => {
    const paths = makePaths();
    const snapshot = create(paths, 'metadata-bound');
    const metadataPath = taskStorePaths(paths, snapshot.taskId).metadata;
    fs.truncateSync(metadataPath, TASK_METADATA_DEFAULT_MAXIMUM_BYTES + 1);
    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      expect(() => readTaskMetadata(paths, snapshot.taskId)).toThrow(TaskMetadataReadLimitError);
      expect(readSpy).not.toHaveBeenCalled();
    } finally {
      readSpy.mockRestore();
    }
  });
});
