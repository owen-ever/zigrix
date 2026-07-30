import { runPipeline } from '../orchestration/pipeline.js';
import {
  executeTaskCommand,
  recoverPendingCommit,
  resolveOrchestratorPrincipal,
  resolveWorkerPrincipal,
} from '../state/task-commands.js';
import type { CommitResult, TaskErrorCode, TaskMetadataV2 } from '../state/task-model.js';
import { digestValue, readTaskMetadata } from '../state/task-store.js';
import type {
  AgentSessionAdapter,
  CoordinatorInput,
  CoordinatorRetryKind,
  CoordinatorUnit,
  WorkerAssignment,
} from './types.js';

export type { AgentSessionAdapter, CoordinatorInput, CoordinatorPipelineParams, CoordinatorRetryKind, CoordinatorUnit, PipelineRunner, ProviderRecovery, SupervisorRecovery, WorkerAssignment, WorkerResult, WorkerSession } from './types.js';

export class CoordinatorError extends Error {
  constructor(
    public readonly kind: CoordinatorRetryKind | 'not_implemented',
    public readonly operation: string,
    message: string,
    public readonly code?: TaskErrorCode,
  ) {
    super(message);
    this.name = 'CoordinatorError';
  }
}

function commandId(operation: string, taskId: string, payload: unknown): string {
  return digestValue({ schemaVersion: 1, scope: 'zigrix-runtime-coordinator', operation, taskId, payload });
}

const FAILURE_POLICY: Readonly<Record<TaskErrorCode, CoordinatorRetryKind>> = {
  bootstrap_capability_required: 'terminating', task_exists: 'terminating', task_not_found: 'not_found', command_id_collision: 'terminating',
  pending_commit_conflict: 'recoverable_in_doubt', commit_recovery_required: 'recoverable_in_doubt', in_doubt_conflict: 'recoverable_in_doubt', stale_revision: 'partial_commit',
  orchestrator_ineligible: 'runtime_replaced', orchestrator_binding_mismatch: 'runtime_replaced', illegal_transition: 'terminating', task_not_executable: 'terminating',
  operator_not_authorized: 'terminating', invalid_request_reason: 'terminating', principal_not_exposable: 'terminating', stale_detection_invalid: 'terminating',
  request_not_found: 'terminating', request_resolved: 'terminating', unit_not_found: 'terminating', unit_not_assignable: 'terminating', assignment_conflict: 'terminating',
  worker_not_prepared: 'terminating', registration_mismatch: 'terminating', stale_assignment_epoch: 'stale_epoch', illegal_unit_transition: 'terminating',
  submission_not_current: 'terminating', approval_exists: 'terminating', assignment_inactive: 'stale_epoch', submission_collision: 'terminating',
  assignment_not_expirable: 'terminating', unit_decision_pending: 'terminating', assignment_not_expired: 'terminating', worker_ineligible: 'terminating',
  repair_field_forbidden: 'terminating', legacy_repair_invalid: 'terminating', metadata_invalid: 'terminating', audit_corrupt: 'terminating', evidence_conflict: 'terminating',
  units_not_accepted: 'terminating', report_not_ready: 'terminating', legacy_generation_readonly: 'terminating',
};

export function classifyCoordinatorFailure(result: Exclude<CommitResult, { ok: true }>): CoordinatorRetryKind {
  if (result.outcome === 'recoverable_in_doubt') return 'recoverable_in_doubt';
  return FAILURE_POLICY[result.error.code];
}

function current(paths: CoordinatorInput['paths'], taskId: string): TaskMetadataV2 {
  const snapshot = readTaskMetadata(paths, taskId);
  if (!snapshot) throw new CoordinatorError('not_found', 'READ', `Task ${taskId} was not found`, 'task_not_found');
  return snapshot;
}

function committed(result: CommitResult, operation: string): TaskMetadataV2 {
  if (result.ok) return result.snapshot;
  throw new CoordinatorError(classifyCoordinatorFailure(result), operation, result.error.message, result.error.code);
}

/** Runs a state command with only the retry policy assigned to its lifecycle step. */
function retryCommand(
  input: CoordinatorInput,
  taskId: string,
  operation: string,
  logicalCommandId: string,
  invoke: (snapshot: TaskMetadataV2) => CommitResult,
  retryPartialCommit: boolean,
): TaskMetadataV2 {
  const maxRetries = input.maxRetries ?? 2;
  let retries = 0;
  for (;;) {
    const snapshot = current(input.paths, taskId);
    const result = invoke(snapshot);
    if (result.ok) return result.snapshot;

    const kind = classifyCoordinatorFailure(result);
    if (kind === 'recoverable_in_doubt' || result.pending) {
      const pending = current(input.paths, taskId).pendingCommit;
      const pendingCommandId = result.pending?.commandId ?? pending?.commandId;
      const recovered = recoverPendingCommit(input.paths, current(input.paths, taskId));
      if (recovered.ok) {
        if (pendingCommandId === logicalCommandId) return recovered.snapshot;
        continue;
      }
      if (retries < maxRetries) {
        retries += 1;
        continue;
      }
      return committed(recovered, operation);
    }
    if (retryPartialCommit && kind === 'partial_commit' && retries < maxRetries) {
      retries += 1;
      continue;
    }
    return committed(result, operation);
  }
}

function assignment(taskId: string, unit: CoordinatorUnit, epoch: number, projectDir: string): WorkerAssignment {
  return {
    taskId,
    unitId: unit.unitId,
    assignmentEpoch: epoch,
    agentId: unit.agentId,
    label: unit.label,
    projectDir,
    promptDigest: unit.promptDigest,
    ...(unit.prompt === undefined ? {} : { prompt: unit.prompt }),
  };
}

function requirePipelineTask(result: Record<string, unknown>): string {
  if (result.ok === true && typeof result.taskId === 'string') return result.taskId;
  const error = result.error as { code?: TaskErrorCode; message?: string } | undefined;
  const failed = { ok: false, outcome: 'failed', snapshotUnchanged: true, error: { code: error?.code ?? 'task_not_found', message: error?.message ?? 'Pipeline bootstrap failed' } } as const;
  throw new CoordinatorError(classifyCoordinatorFailure(failed), String(result.operation ?? 'CREATE'), failed.error.message, failed.error.code);
}

export const STEER_REQUEST_EXPIRY_POLICY = 'manual_disposition_only' as const;
/**
 * A2: requests never auto-expire or auto-retry; only manual disposition changes them.
 * W2-4' exposes this policy but does not execute expiry.
 */
export async function coordinateTask(input: CoordinatorInput): Promise<{ taskId: string; revision: number; status: 'REPORTED' }> {

  let bootstrap: Record<string, unknown> | undefined;
  let pinnedTaskId = input.pipeline.taskId;
  const attempts = input.maxRetries ?? 2;
  for (let attempt = 0; attempt <= attempts; attempt += 1) {
    bootstrap = (input.pipelineRunner ?? runPipeline)(
      input.paths,
      pinnedTaskId === undefined ? input.pipeline : { ...input.pipeline, taskId: pinnedTaskId },
    );
    const observedTaskId = typeof bootstrap.taskId === 'string' ? bootstrap.taskId : undefined;
    if (observedTaskId !== undefined) {
      if (pinnedTaskId !== undefined && observedTaskId !== pinnedTaskId) {
        throw new CoordinatorError('runtime_replaced', 'BOOTSTRAP', `Pipeline switched from ${pinnedTaskId} to ${observedTaskId}`);
      }
      pinnedTaskId = observedTaskId;
    }
    if (bootstrap.ok === true) break;
    const operation = typeof bootstrap.operation === 'string' ? bootstrap.operation : '';
    const error = bootstrap.error as { code?: TaskErrorCode } | undefined;
    const retryableBootstrapStep = operation === 'CREATE_TASK' || operation === 'BIND_ORCHESTRATOR' || operation === 'START';
    const retryableCode = error?.code === 'stale_revision' || error?.code === 'pending_commit_conflict'
      || error?.code === 'commit_recovery_required' || error?.code === 'in_doubt_conflict';
    if (!retryableBootstrapStep || !retryableCode || attempt === attempts) break;
  }
  const taskId = requirePipelineTask(bootstrap!);
  if (pinnedTaskId !== taskId) {
    throw new CoordinatorError('runtime_replaced', 'BOOTSTRAP', `Pipeline switched from ${pinnedTaskId ?? 'unassigned'} to ${taskId}`);
  }
  let snapshot = current(input.paths, taskId);
  const initialBinding = snapshot.orchestrator;
  if (!initialBinding) {
    throw new CoordinatorError('runtime_replaced', 'START', 'Pipeline completed without an orchestrator binding', 'orchestrator_binding_mismatch');
  }
  if (initialBinding.agentId !== input.pipeline.orchestratorAgentId ||
      initialBinding.sessionKey !== input.pipeline.orchestratorSessionKey ||
      initialBinding.sessionId !== input.pipeline.orchestratorSessionId) {
    throw new CoordinatorError('runtime_replaced', 'BIND_ORCHESTRATOR', 'Pipeline returned a different orchestrator binding', 'orchestrator_binding_mismatch');
  }
  let binding: NonNullable<typeof snapshot.orchestrator> = initialBinding;
  await input.onLifecycleEvent?.({ phase: 'TASK_STARTED', taskId, revision: snapshot.revision });
  if (input.providerRecovery) {
    const recovery = input.supervisorRecovery;
    if (!recovery) {
      // W1-A-1b supplies this narrow API; no supervisor authority is forged here.
      throw new CoordinatorError('not_implemented', 'PROVIDER_RECOVERY', 'Provider recovery requires the W1-A-1b supervisor recovery API');
    }
    const requestMarker = { taskId, ...input.providerRecovery };
    try {
      await recovery.requestProviderBlock(requestMarker);
      await recovery.ackAndRebind({
        taskId,
        reason: input.providerRecovery.reason,
        requestId: input.providerRecovery.requestId,
        orchestratorAgentId: binding.agentId,
        sessionKey: binding.sessionKey,
        sessionId: binding.sessionId,
      });
      await recovery.resumeWithMarker({
        taskId,
        reason: input.providerRecovery.reason,
        requestId: input.providerRecovery.requestId,
      });
    } catch (error) {
      throw new CoordinatorError('partial_commit', 'PROVIDER_RECOVERY', error instanceof Error ? error.message : 'Provider recovery failed');
    }
    const reboundBinding = current(input.paths, taskId).orchestrator;
    if (!reboundBinding) throw new CoordinatorError('runtime_replaced', 'PROVIDER_RECOVERY', 'Provider recovery removed the orchestrator binding', 'orchestrator_binding_mismatch');
    binding = reboundBinding;
  }

  for (const unit of input.units) {
    const orchestrator = () => resolveOrchestratorPrincipal(current(input.paths, taskId), binding);
    const preparePayload = {
      operation: 'PREPARE_WORKER' as const, unitId: unit.unitId, title: unit.title, owner: unit.owner,
      eligibleAgents: unit.eligibleAgents, agentId: unit.agentId, label: unit.label, projectDir: input.pipeline.projectDir, promptDigest: unit.promptDigest,
    };
    const prepareCommandId = commandId('PREPARE_WORKER', taskId, preparePayload);
    snapshot = retryCommand(input, taskId, 'PREPARE_WORKER', prepareCommandId, (state) => executeTaskCommand(input.paths, taskId, {
      ...preparePayload, commandId: prepareCommandId, expectedRevision: state.revision,
    }, orchestrator()), true);
    await input.onLifecycleEvent?.({ phase: 'WORKER_PREPARED', taskId, revision: snapshot.revision, unitId: unit.unitId, assignmentEpoch: snapshot.units.find((item) => item.id === unit.unitId)?.currentAssignmentEpoch });

    const prepared = snapshot.units.find((item) => item.id === unit.unitId);
    let epoch = prepared?.currentAssignmentEpoch;
    if (!epoch) throw new CoordinatorError('stale_epoch', 'PREPARE_WORKER', `Unit ${unit.unitId} has no assignment epoch`, 'stale_assignment_epoch');
    let session = await input.adapter.spawnWorker(assignment(taskId, unit, epoch, input.pipeline.projectDir));
    await input.onLifecycleEvent?.({ phase: 'WORKER_SPAWNED', taskId, revision: snapshot.revision, unitId: unit.unitId, assignmentEpoch: epoch, sessionId: session.sessionId });
    for (let attempt = 0; attempt <= attempts; attempt += 1) {
      const state = current(input.paths, taskId);
      const currentEpoch = state.units.find((item) => item.id === unit.unitId)?.currentAssignmentEpoch;
      if (!currentEpoch) throw new CoordinatorError('stale_epoch', 'REGISTER_WORKER', `Unit ${unit.unitId} lost its assignment`, 'stale_assignment_epoch');
      if (currentEpoch !== epoch) {
        epoch = currentEpoch;
        session = await input.adapter.spawnWorker(assignment(taskId, unit, epoch, input.pipeline.projectDir));
      }
      const registerPayload = { operation: 'REGISTER_WORKER' as const, unitId: unit.unitId, assignmentEpoch: epoch, agentId: unit.agentId, label: unit.label,
        projectDir: input.pipeline.projectDir, sessionKey: session.sessionKey, sessionId: session.sessionId, runId: session.runId };
      const registered = executeTaskCommand(input.paths, taskId, {
        ...registerPayload, commandId: commandId('REGISTER_WORKER', taskId, registerPayload), expectedRevision: state.revision,
      }, orchestrator());
      if (registered.ok) {
        snapshot = registered.snapshot;
        break;
      }
      if (classifyCoordinatorFailure(registered) !== 'stale_epoch' || attempt === attempts) {
        snapshot = committed(registered, 'REGISTER_WORKER');
      }
    }
    await input.onLifecycleEvent?.({ phase: 'WORKER_REGISTERED', taskId, revision: snapshot.revision, unitId: unit.unitId, assignmentEpoch: epoch, sessionId: session.sessionId });
    const active = snapshot.units.find((item) => item.id === unit.unitId)?.currentAssignmentEpoch;
    if (!active) throw new CoordinatorError('stale_epoch', 'REGISTER_WORKER', `Unit ${unit.unitId} lost its assignment`, 'stale_assignment_epoch');
    const result = await input.adapter.awaitUnitResult(assignment(taskId, unit, active, input.pipeline.projectDir), session);
    const submitPayload = { operation: 'SUBMIT_UNIT_RESULT' as const, unitId: unit.unitId, assignmentEpoch: active, payload: result.payload };
    const submitCommandId = commandId('SUBMIT_UNIT_RESULT', taskId, submitPayload);
    snapshot = retryCommand(input, taskId, 'SUBMIT_UNIT_RESULT', submitCommandId, (state) => executeTaskCommand(input.paths, taskId, {
      ...submitPayload, commandId: submitCommandId, expectedRevision: state.revision,
    }, resolveWorkerPrincipal(state, { agentId: unit.agentId, sessionKey: session.sessionKey, sessionId: session.sessionId, runId: session.runId, unitId: unit.unitId, assignmentEpoch: active })), false);
    await input.onLifecycleEvent?.({ phase: 'UNIT_SUBMITTED', taskId, revision: snapshot.revision, unitId: unit.unitId, assignmentEpoch: active, sessionId: session.sessionId });

    const submitted = snapshot.units.find((item) => item.id === unit.unitId);
    const submission = submitted?.submissions.find((item) => item.id === submitted.currentSubmissionId);
    if (!submission) throw new CoordinatorError('partial_commit', 'SUBMIT_UNIT_RESULT', `Unit ${unit.unitId} has no current submission`);
    const approvePayload = { operation: 'APPROVE_UNIT_RESULT' as const, unitId: unit.unitId, submissionId: submission.id, digest: submission.digest, artifactPath: submission.artifactPath };
    const approveCommandId = commandId('APPROVE_UNIT_RESULT', taskId, approvePayload);
    snapshot = retryCommand(input, taskId, 'APPROVE_UNIT_RESULT', approveCommandId, (state) => executeTaskCommand(input.paths, taskId, {
      ...approvePayload, commandId: approveCommandId, expectedRevision: state.revision,
    }, orchestrator()), true);
    await input.onLifecycleEvent?.({ phase: 'UNIT_APPROVED', taskId, revision: snapshot.revision, unitId: unit.unitId, assignmentEpoch: active, sessionId: session.sessionId });
  }

  let reportDigest = input.reportDigest;
  if (input.prepareReport) {
    const prepared = await input.prepareReport({ taskId });
    reportDigest = prepared.reportDigest;
  }
  if (typeof reportDigest !== 'string' || reportDigest.length === 0) {
    throw new CoordinatorError('terminating', 'PREPARE_REPORT', 'A persisted report digest is required before finalization');
  }

  const finalizePayload = { operation: 'FINALIZE' as const, qaAccepted: input.qaAccepted, securityAccepted: input.securityAccepted };
  const finalizeCommandId = commandId('FINALIZE', taskId, finalizePayload);
  snapshot = retryCommand(input, taskId, 'FINALIZE', finalizeCommandId, (state) => {
    return executeTaskCommand(input.paths, taskId, {
      ...finalizePayload,
      commandId: finalizeCommandId,
      expectedRevision: state.revision,
    }, resolveOrchestratorPrincipal(state, binding));
  }, true);
  await input.onLifecycleEvent?.({ phase: 'TASK_FINALIZED', taskId, revision: snapshot.revision });
  const reportPayload = { operation: 'REPORT' as const, reportDigest };
  const reportCommandId = commandId('REPORT', taskId, reportPayload);
  snapshot = retryCommand(input, taskId, 'REPORT', reportCommandId, (state) => {
    return executeTaskCommand(input.paths, taskId, {
      ...reportPayload,
      commandId: reportCommandId,
      expectedRevision: state.revision,
    }, resolveOrchestratorPrincipal(state, binding));
  }, true);
  await input.onLifecycleEvent?.({ phase: 'TASK_REPORTED', taskId, revision: snapshot.revision });
  if (snapshot.status !== 'REPORTED') throw new CoordinatorError('terminating', 'REPORT', `Expected REPORTED, got ${snapshot.status}`);
  return { taskId, revision: snapshot.revision, status: 'REPORTED' };
}
