import crypto from 'node:crypto';
import path from 'node:path';

import type { ZigrixPaths } from './paths.js';
import { acquireAuditLock, appendAuditEventDedup, findAuditCommand, readAudit, rebuildTaskIndex } from './task-audit.js';
import { cleanupStagedEvidence, finalizeEvidence, readAcceptedEvidence, stageEvidence, type EvidenceArtifact, type StagedEvidence } from './task-evidence-store.js';
import {
  auditPrincipal, isUnitId, LEGACY_GENERATION_READONLY, resolveRuntimeGeneration, TaskContractError, type AssignmentRecord, type AuditPrincipal,
  type BlockCause, type CommandPrincipal, type CommandReceipt, type CommitFailure, type CommitResult, type OrchestratorPrincipal, type OperationalRequest,
  type PendingCommit, type SubmissionRecord, type TaskAuditEvent, type TaskCommandName, type TaskErrorCode,
  type TaskMetadataV2, type TaskReviewPolicyInput, type TaskStatus, type WorkerPrincipal,
} from './task-model.js';
import {
  acquireCreateLock, acquireTaskLock, atomicReplaceMetadata, clearPendingCommit, digestValue,
  normalizeLegacyV1, normalizeTaskReviewPolicy, readCommandReservation, readTaskMetadata, reserveCommandIdentity,
  strictCanonicalJsonData, updatePendingPhase, writeCreateSnapshotExclusive, type CommandReservation,
} from './task-store.js';
const BOOTSTRAP_CAPABILITY = Symbol('zigrix-bootstrap');
const SYSTEM_CAPABILITY = Symbol('zigrix-system');
const TOP_LEVEL_TRANSITIONS: Readonly<Record<'START' | 'BLOCK' | 'RESUME' | 'FINALIZE' | 'REPORT', Readonly<Record<string, TaskStatus>>>> = {
  START: { OPEN: 'IN_PROGRESS' }, BLOCK: { OPEN: 'BLOCKED', IN_PROGRESS: 'BLOCKED' }, RESUME: { BLOCKED: 'IN_PROGRESS' },
  FINALIZE: { IN_PROGRESS: 'DONE_PENDING_REPORT' }, REPORT: { DONE_PENDING_REPORT: 'REPORTED' },
};
const CREATE_RUNTIME_GENERATION = 'native-gateway';

type CommandBase = { commandId: string; expectedRevision: number };
export type CreateTaskInput = {
  commandId: string; taskId: string; title: string; description: string; scale?: string; requiredAgents?: string[];
  reviewPolicy?: TaskReviewPolicyInput; projectDir?: string; requestedBy?: string;
};
export type OnBehalfOfOrchestrator = { actor: 'supervisor'; reason: 'provider_auth' | 'provider_quota'; requestId: string };
export type BindOrchestratorCommand = CommandBase & { operation: 'BIND_ORCHESTRATOR'; agentId: string; sessionKey: string; sessionId: string; eligibleAgentIds: string[]; on_behalf_of_orchestrator?: OnBehalfOfOrchestrator };
export type TransitionCommand = CommandBase & { operation: 'START' | 'BLOCK' | 'RESUME'; reason?: string; requestId?: string; provider?: 'codex' | 'claude'; detail?: string; on_behalf_of_orchestrator?: OnBehalfOfOrchestrator };
export type FinalizeCommand = CommandBase & { operation: 'FINALIZE'; qaAccepted: boolean; securityAccepted: boolean };
export type ReportCommand = CommandBase & { operation: 'REPORT'; reportDigest: string };
export type TopLevelCommand = TransitionCommand | FinalizeCommand | ReportCommand;
export type PrepareWorkerCommand = CommandBase & { operation: 'PREPARE_WORKER'; unitId: string; title: string; owner: string; eligibleAgents: string[]; agentId: string; label: string; projectDir: string; promptDigest: string };
export type RegisterWorkerCommand = CommandBase & { operation: 'REGISTER_WORKER'; unitId: string; assignmentEpoch: number; agentId: string; label: string; projectDir: string; sessionKey: string; sessionId: string; runId: string };
export type SubmitUnitCommand = CommandBase & { operation: 'SUBMIT_UNIT_RESULT' | 'RESUBMIT_UNIT_RESULT'; unitId: string; assignmentEpoch: number; payload: unknown };
type DecideUnitFields = CommandBase & { unitId: string; submissionId: string; digest: string; artifactPath: string; reason?: string };
export type ApproveUnitCommand = DecideUnitFields & { operation: 'APPROVE_UNIT_RESULT' };
export type RejectUnitCommand = DecideUnitFields & { operation: 'REJECT_UNIT_RESULT' };
export type DecideUnitCommand = ApproveUnitCommand | RejectUnitCommand;
export type ExpireAssignmentCommand = CommandBase & { operation: 'EXPIRE_ASSIGNMENT'; unitId: string; assignmentEpoch: number; reason: string; sessionDiagnosis?: Record<string, unknown> };
export type ReassignWorkerCommand = CommandBase & { operation: 'REASSIGN_WORKER'; unitId: string; agentId: string; label: string; projectDir: string; promptDigest: string };
export type RepairLegacyCommand = CommandBase & { operation: 'REPAIR_LEGACY'; patch: { title?: string; description?: string; requiredAgents?: string[] } };
export type SnapshotCommand = BindOrchestratorCommand | TopLevelCommand | PrepareWorkerCommand | RegisterWorkerCommand | SubmitUnitCommand | DecideUnitCommand | ExpireAssignmentCommand | ReassignWorkerCommand | RepairLegacyCommand;
export type BlockRequestInput = { commandId: string; taskId: string; reason: BlockCause['code']; provider?: 'codex' | 'claude'; detail?: string };
export type StaleDetectedInput = { commandId: string; taskId: string; reason: string; diagnostic: Record<string, unknown> };
export type ResolveRequestCommand = CommandBase & { operation: 'ACK_BLOCK_REQUEST' | 'REJECT_BLOCK_REQUEST'; requestId: string; reason?: string; on_behalf_of_orchestrator?: OnBehalfOfOrchestrator };
type OrchestratorUnitCommand =
  | PrepareWorkerCommand
  | RegisterWorkerCommand
  | DecideUnitCommand
  | ExpireAssignmentCommand
  | ReassignWorkerCommand;

type JsonObject = Record<string, unknown>;

function normalizedObject(value: unknown, field: string): JsonObject {
  const normalized = strictCanonicalJsonData(value, field);
  if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized)) {
    throw new TaskContractError('metadata_invalid', `${field} must be a plain object`);
  }
  return normalized as JsonObject;
}

function closedPayload(value: JsonObject, allowed: readonly string[], field: string): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) {
    throw new TaskContractError('metadata_invalid', `Unknown ${field} field`);
  }
}

function requiredString(value: JsonObject, field: string): void {
  const item = value[field];
  if (typeof item !== 'string' || item.length === 0) {
    throw new TaskContractError('metadata_invalid', `Invalid ${field}`);
  }
}

function optionalString(value: JsonObject, field: string): void {
  if (value[field] !== undefined) requiredString(value, field);
}

function safeInteger(value: JsonObject, field: string, minimum: number): void {
  if (!Number.isSafeInteger(value[field]) || Number(value[field]) < minimum) {
    throw new TaskContractError('metadata_invalid', `Invalid ${field}`);
  }
}

function stringList(value: JsonObject, field: string): string[] {
  const list = value[field];
  if (!Array.isArray(list) || list.some((item) => typeof item !== 'string' || item.length === 0) ||
      new Set(list).size !== list.length) {
    throw new TaskContractError('metadata_invalid', `Invalid ${field}`);
  }
  return list as string[];
}
function optionalOnBehalfOfOrchestrator(value: JsonObject): void {
  if (value.on_behalf_of_orchestrator === undefined) return;
  const marker = normalizedObject(value.on_behalf_of_orchestrator, 'on_behalf_of_orchestrator');
  closedPayload(marker, ['actor', 'reason', 'requestId'], 'on_behalf_of_orchestrator');
  if (marker.actor !== 'supervisor' || (marker.reason !== 'provider_auth' && marker.reason !== 'provider_quota')) {
    throw new TaskContractError('metadata_invalid', 'Invalid on_behalf_of_orchestrator');
  }
  requiredString(marker, 'requestId');
}


const COMMAND_FIELDS: Readonly<Record<SnapshotCommand['operation'], readonly string[]>> = {
  BIND_ORCHESTRATOR: ['operation', 'commandId', 'expectedRevision', 'agentId', 'sessionKey', 'sessionId', 'eligibleAgentIds', 'on_behalf_of_orchestrator'],
  START: ['operation', 'commandId', 'expectedRevision', 'reason', 'requestId'],
  BLOCK: ['operation', 'commandId', 'expectedRevision', 'reason', 'requestId', 'provider', 'detail', 'on_behalf_of_orchestrator'],
  RESUME: ['operation', 'commandId', 'expectedRevision', 'reason', 'requestId', 'on_behalf_of_orchestrator'],
  FINALIZE: ['operation', 'commandId', 'expectedRevision', 'qaAccepted', 'securityAccepted'],
  REPORT: ['operation', 'commandId', 'expectedRevision', 'reportDigest'],
  PREPARE_WORKER: ['operation', 'commandId', 'expectedRevision', 'unitId', 'title', 'owner', 'eligibleAgents', 'agentId', 'label', 'projectDir', 'promptDigest'],
  REGISTER_WORKER: ['operation', 'commandId', 'expectedRevision', 'unitId', 'assignmentEpoch', 'agentId', 'label', 'projectDir', 'sessionKey', 'sessionId', 'runId'],
  SUBMIT_UNIT_RESULT: ['operation', 'commandId', 'expectedRevision', 'unitId', 'assignmentEpoch', 'payload'],
  RESUBMIT_UNIT_RESULT: ['operation', 'commandId', 'expectedRevision', 'unitId', 'assignmentEpoch', 'payload'],
  APPROVE_UNIT_RESULT: ['operation', 'commandId', 'expectedRevision', 'unitId', 'submissionId', 'digest', 'artifactPath', 'reason'],
  REJECT_UNIT_RESULT: ['operation', 'commandId', 'expectedRevision', 'unitId', 'submissionId', 'digest', 'artifactPath', 'reason'],
  EXPIRE_ASSIGNMENT: ['operation', 'commandId', 'expectedRevision', 'unitId', 'assignmentEpoch', 'reason', 'sessionDiagnosis'],
  REASSIGN_WORKER: ['operation', 'commandId', 'expectedRevision', 'unitId', 'agentId', 'label', 'projectDir', 'promptDigest'],
  REPAIR_LEGACY: ['operation', 'commandId', 'expectedRevision', 'patch'],
};

function normalizeSnapshotCommand(raw: unknown): SnapshotCommand {
  const value = normalizedObject(raw, 'command payload');
  if (typeof value.operation !== 'string' || !Object.prototype.hasOwnProperty.call(COMMAND_FIELDS, value.operation)) {
    throw new TaskContractError('metadata_invalid', 'Invalid command operation');
  }
  const operation = value.operation as SnapshotCommand['operation'];
  if (value.on_behalf_of_orchestrator !== undefined &&
      operation !== 'BLOCK' && operation !== 'BIND_ORCHESTRATOR' && operation !== 'RESUME') {
    // Supervisor audit ownership is implemented by W1-A; command metadata only binds its authority.
    throw new TaskContractError('metadata_invalid', 'on_behalf_of_orchestrator is only valid for BLOCK, BIND_ORCHESTRATOR, or RESUME');
  }
  closedPayload(value, COMMAND_FIELDS[operation], `${operation} payload`);
  requiredString(value, 'commandId');
  safeInteger(value, 'expectedRevision', 0);

  if (operation === 'START' || operation === 'BLOCK' || operation === 'RESUME') {
    optionalString(value, 'reason'); optionalString(value, 'requestId');
    if (operation === 'BLOCK') { optionalString(value, 'provider'); optionalString(value, 'detail'); }
    if (operation === 'BLOCK' || operation === 'RESUME') optionalOnBehalfOfOrchestrator(value);
  } else if (operation === 'FINALIZE') {
    if (typeof value.qaAccepted !== 'boolean' || typeof value.securityAccepted !== 'boolean') {
      throw new TaskContractError('metadata_invalid', 'FINALIZE decisions must be boolean');
    }
  } else if (operation === 'BIND_ORCHESTRATOR') {
    for (const field of ['agentId', 'sessionKey', 'sessionId'] as const) requiredString(value, field);
    stringList(value, 'eligibleAgentIds'); optionalOnBehalfOfOrchestrator(value);
  } else if (operation === 'REPORT') {
    requiredString(value, 'reportDigest');
  } else if (operation === 'PREPARE_WORKER') {
    for (const field of ['unitId', 'title', 'owner', 'agentId', 'label', 'projectDir', 'promptDigest'] as const) requiredString(value, field);
    stringList(value, 'eligibleAgents');
  } else if (operation === 'REGISTER_WORKER') {
    for (const field of ['unitId', 'agentId', 'label', 'projectDir', 'sessionKey', 'sessionId', 'runId'] as const) requiredString(value, field);
    safeInteger(value, 'assignmentEpoch', 1);
  } else if (operation === 'SUBMIT_UNIT_RESULT' || operation === 'RESUBMIT_UNIT_RESULT') {
    requiredString(value, 'unitId'); safeInteger(value, 'assignmentEpoch', 1);
    if (!Object.prototype.hasOwnProperty.call(value, 'payload')) throw new TaskContractError('metadata_invalid', 'Submission payload is required');
  } else if (operation === 'APPROVE_UNIT_RESULT' || operation === 'REJECT_UNIT_RESULT') {
    for (const field of ['unitId', 'submissionId', 'digest', 'artifactPath'] as const) requiredString(value, field);
    optionalString(value, 'reason');
  } else if (operation === 'EXPIRE_ASSIGNMENT') {
    requiredString(value, 'unitId'); safeInteger(value, 'assignmentEpoch', 1); requiredString(value, 'reason');
    if (value.sessionDiagnosis !== undefined) normalizedObject(value.sessionDiagnosis, 'EXPIRE_ASSIGNMENT sessionDiagnosis');
  } else if (operation === 'REASSIGN_WORKER') {
    for (const field of ['unitId', 'agentId', 'label', 'projectDir', 'promptDigest'] as const) requiredString(value, field);
  } else {
    const patch = normalizedObject(value.patch, 'REPAIR_LEGACY patch');
    if (Object.keys(patch).some((key) => !['title', 'description', 'requiredAgents'].includes(key))) {
      throw new TaskContractError('repair_field_forbidden', 'REPAIR_LEGACY patch contains a forbidden field');
    }
    optionalString(patch, 'title'); optionalString(patch, 'description');
    if (patch.requiredAgents !== undefined) stringList(patch, 'requiredAgents');
  }

  if ('unitId' in value && !isUnitId(value.unitId)) {
    throw new TaskContractError('metadata_invalid', 'unitId exceeds the submission-safe identifier contract');
  }
  return value as unknown as SnapshotCommand;
}

function normalizeCreateTaskInput(raw: unknown): CreateTaskInput & { scale: string; requiredAgents: string[]; reviewPolicy: TaskReviewPolicyInput } {
  const value = normalizedObject(raw, 'CREATE payload');
  closedPayload(value, ['commandId', 'taskId', 'title', 'description', 'scale', 'requiredAgents', 'reviewPolicy', 'projectDir', 'requestedBy'], 'CREATE payload');
  for (const field of ['commandId', 'taskId', 'title', 'description'] as const) requiredString(value, field);
  optionalString(value, 'scale'); optionalString(value, 'projectDir'); optionalString(value, 'requestedBy');
  const requiredAgents = value.requiredAgents === undefined ? [] : stringList(value, 'requiredAgents');
  const reviewPolicy = normalizeTaskReviewPolicy(value.reviewPolicy ?? {
    qa: { required: false, agentId: null },
    security: { required: false, agentIds: [] },
  }, requiredAgents, 'CREATE reviewPolicy');
  return normalizedObject({
    ...value,
    scale: (value.scale as string | undefined) ?? 'normal',
    requiredAgents,
    reviewPolicy,
  }, 'normalized CREATE payload') as unknown as CreateTaskInput & {
    scale: string; requiredAgents: string[]; reviewPolicy: TaskReviewPolicyInput;
  };
}
function normalizeBlockRequestInput(raw: unknown): BlockRequestInput {
  const value = normalizedObject(raw, 'BLOCK_REQUEST input');
  closedPayload(value, ['commandId', 'taskId', 'reason', 'provider', 'detail'], 'BLOCK_REQUEST input');
  requiredString(value, 'commandId'); requiredString(value, 'taskId');
  if (!['user_cancelled', 'operator_blocked', 'provider_auth', 'provider_quota'].includes(String(value.reason))) {
    throw new TaskContractError('invalid_request_reason', 'Block request reason must be user_cancelled, operator_blocked, provider_auth, or provider_quota');
  }
  if ((value.reason === 'provider_auth' || value.reason === 'provider_quota') &&
      (value.provider !== 'codex' && value.provider !== 'claude')) {
    throw new TaskContractError('invalid_request_reason', 'Provider block request requires codex or claude');
  }
  if ((value.reason === 'user_cancelled' || value.reason === 'operator_blocked') && value.provider !== undefined) {
    throw new TaskContractError('invalid_request_reason', 'Non-provider block request cannot include provider');
  }
  optionalString(value, 'detail');
  return value as unknown as BlockRequestInput;
}

function normalizeStaleDetectedInput(raw: unknown): StaleDetectedInput {
  const value = normalizedObject(raw, 'STALE_DETECTED input');
  closedPayload(value, ['commandId', 'taskId', 'reason', 'diagnostic'], 'STALE_DETECTED input');
  requiredString(value, 'commandId'); requiredString(value, 'taskId'); requiredString(value, 'reason');
  const diagnostic = normalizedObject(value.diagnostic, 'Stale detection diagnostic');
  if (Object.keys(diagnostic).length === 0) {
    throw new TaskContractError('stale_detection_invalid', 'Stale detection diagnostic must contain facts');
  }
  return { ...value, diagnostic } as unknown as StaleDetectedInput;
}

function normalizeResolveRequestCommand(raw: unknown): ResolveRequestCommand {
  const value = normalizedObject(raw, 'request resolution command');
  closedPayload(value, ['operation', 'commandId', 'expectedRevision', 'requestId', 'reason', 'on_behalf_of_orchestrator'], 'request resolution command');
  if (value.operation !== 'ACK_BLOCK_REQUEST' && value.operation !== 'REJECT_BLOCK_REQUEST') {
    throw new TaskContractError('metadata_invalid', 'Invalid request resolution operation');
  }
  if (value.operation === 'REJECT_BLOCK_REQUEST' && value.on_behalf_of_orchestrator !== undefined) {
    throw new TaskContractError('metadata_invalid', 'on_behalf_of_orchestrator is forbidden for REJECT_BLOCK_REQUEST');
  }
  requiredString(value, 'commandId'); safeInteger(value, 'expectedRevision', 0);
  requiredString(value, 'requestId'); optionalString(value, 'reason'); optionalOnBehalfOfOrchestrator(value);
  return value as unknown as ResolveRequestCommand;
}


function isOrchestratorUnitCommand(command: SnapshotCommand): command is OrchestratorUnitCommand {
  switch (command.operation) {
    case 'PREPARE_WORKER':
    case 'REGISTER_WORKER':
    case 'APPROVE_UNIT_RESULT':
    case 'REJECT_UNIT_RESULT':
    case 'EXPIRE_ASSIGNMENT':
    case 'REASSIGN_WORKER':
      return true;
    default:
      return false;
  }
}

function assertNever(value: never): never {
  throw new TaskContractError('metadata_invalid', `Unhandled command: ${JSON.stringify(value)}`);
}

function fail(code: TaskErrorCode, message: string, outcome: CommitFailure['outcome'] = 'rejected', snapshotUnchanged = true): CommitFailure {
  return { ok: false, outcome, snapshotUnchanged, error: { code, message } };
}
function commandError(error: unknown): CommitFailure {
  return error instanceof TaskContractError ? fail(error.code, error.message) : fail('metadata_invalid', error instanceof Error ? error.message : String(error), 'failed');
}
function now(): string { return new Date().toISOString(); }
function eventId(commandId: string): string { return crypto.createHash('sha256').update(`zigrix-task-event-v1\0${commandId}`).digest('hex'); }
function receiptFor(taskId: string, operation: TaskCommandName, commandId: string, payloadDigest: string, before: number, after: number, at: string): CommandReceipt {
  return { schemaVersion: 1, commandId, payloadDigest, taskId, operation, revisionBefore: before, revisionAfter: after, committedAt: at };
}
function makeEvent(taskId: string, operation: TaskCommandName, commandId: string, payloadDigest: string, revision: number, at: string, principal: AuditPrincipal, payload: Record<string, unknown>): TaskAuditEvent {
  return { schemaVersion: 1, eventId: eventId(commandId), commandId, payloadDigest, taskId, revision, command: operation, at, principal, payload };
}
function requireOrchestrator(snapshot: TaskMetadataV2, principal: CommandPrincipal): asserts principal is OrchestratorPrincipal {
  const stored = snapshot.orchestrator;
  if (principal.kind !== 'orchestrator' || principal.taskId !== snapshot.taskId || !stored || principal.agentId !== stored.agentId ||
      principal.sessionKey !== stored.sessionKey || principal.sessionId !== stored.sessionId || principal.bindingEpoch !== stored.bindingEpoch) {
    throw new TaskContractError('orchestrator_binding_mismatch', 'Principal does not match the stored orchestrator binding');
  }
}
function commandAuditPayload(taskId: string, command: SnapshotCommand | ResolveRequestCommand): Record<string, unknown> {
  return normalizedObject({ ...command, taskId }, 'command audit payload');
}
function commandPayloadDigest(payload: Record<string, unknown>, principal: CommandPrincipal): string {
  return digestValue({ command: payload, principal: auditPrincipal(principal) });
}
function reservationFor(taskId: string, operation: TaskCommandName, commandId: string, payloadDigest: string): CommandReservation {
  return { schemaVersion: 1, commandId, taskId, operation, payloadDigest };
}

function assertReservedIdentity(paths: ZigrixPaths, requested: CommandReservation): void {
  const existing = readCommandReservation(paths, requested.commandId);
  if (existing && (existing.taskId !== requested.taskId || existing.operation !== requested.operation ||
      existing.payloadDigest !== requested.payloadDigest)) {
    throw new TaskContractError('command_id_collision', `Command id ${requested.commandId} has a different reserved identity`);
  }
}
function requireWorker(snapshot: TaskMetadataV2, principal: CommandPrincipal, unitId: string, epoch: number): asserts principal is WorkerPrincipal {
  const unit = snapshot.units.find((item) => item.id === unitId); const assignment = unit?.assignments.find((item) => item.epoch === epoch);
  if (principal.kind !== 'worker' || principal.taskId !== snapshot.taskId || principal.unitId !== unitId || principal.assignmentEpoch !== epoch ||
      !assignment || assignment.state !== 'ACTIVE' || assignment.agentId !== principal.agentId || assignment.sessionKey !== principal.sessionKey ||
      assignment.sessionId !== principal.sessionId || assignment.runId !== principal.runId) throw new TaskContractError('assignment_inactive', 'Principal does not match the active assignment');
}

export function resolveOrchestratorPrincipal(snapshot: TaskMetadataV2, candidate: Omit<OrchestratorPrincipal, 'kind' | 'taskId'>): OrchestratorPrincipal {
  const principal: OrchestratorPrincipal = { kind: 'orchestrator', taskId: snapshot.taskId, ...candidate }; requireOrchestrator(snapshot, principal); return principal;
}
export function resolveWorkerPrincipal(snapshot: TaskMetadataV2, candidate: Omit<WorkerPrincipal, 'kind' | 'taskId'>): WorkerPrincipal {
  const principal: WorkerPrincipal = { kind: 'worker', taskId: snapshot.taskId, ...candidate }; requireWorker(snapshot, principal, candidate.unitId, candidate.assignmentEpoch); return principal;
}
export function localOperatorPrincipal(): CommandPrincipal { return { kind: 'operator', uid: typeof process.getuid === 'function' ? process.getuid() : -1, pid: process.pid }; }

function inDoubt(snapshot: TaskMetadataV2, error: unknown): CommitFailure {
  const pending = snapshot.pendingCommit;
  const terminal = error instanceof TaskContractError &&
    ['audit_corrupt', 'evidence_conflict', 'command_id_collision', 'metadata_invalid', 'in_doubt_conflict'].includes(error.code);
  return { ok: false, outcome: terminal ? 'in_doubt_conflict' : 'recoverable_in_doubt', snapshotUnchanged: false,
    error: { code: terminal ? 'in_doubt_conflict' : 'commit_recovery_required', message: error instanceof Error ? error.message : String(error) },
    ...(!terminal && pending ? { pending: { lastKnownPhase: pending.phase, commandId: pending.commandId, retryRequired: true as const } } : {}),
    ...(pending ? { receipt: { payloadDigest: pending.payloadDigest, revisionAfter: pending.revisionAfter } } : {}) };
}

export function recoverPendingCommit(paths: ZigrixPaths, snapshot: TaskMetadataV2): CommitResult {
  const pending = snapshot.pendingCommit;
  if (!pending) {
    if (!snapshot.lastReceipt) return fail('pending_commit_conflict', 'No pending commit');
    return { ok: true, outcome: 'idempotent', snapshot, receipt: snapshot.lastReceipt };
  }
  let current = snapshot;
  try {
    const global = acquireAuditLock(paths, pending.commandId);
    try {
      reserveCommandIdentity(paths, reservationFor(snapshot.taskId, pending.operation, pending.commandId, pending.payloadDigest));
      if (pending.evidence && current.pendingCommit?.phase === 'SNAPSHOT_WRITTEN') {
        finalizeEvidence(paths, pending.evidence); current = updatePendingPhase(paths, current, 'EVIDENCE_DURABLE');
      }
      if (current.pendingCommit?.phase === 'SNAPSHOT_WRITTEN' || current.pendingCommit?.phase === 'EVIDENCE_DURABLE') {
        appendAuditEventDedup(paths, pending.event); current = updatePendingPhase(paths, current, 'AUDIT_DURABLE');
      }
      if (current.pendingCommit?.phase === 'AUDIT_DURABLE') {
        rebuildTaskIndex(paths); current = updatePendingPhase(paths, current, 'INDEX_DURABLE');
      }
    } finally { global.release(); }
    current = clearPendingCommit(paths, current);
    return { ok: true, outcome: 'committed', snapshot: current, receipt: pending.receipt };
  } catch (error) { return inDoubt(current, error); }
}

export function createTask(paths: ZigrixPaths, rawInput: CreateTaskInput): CommitResult {
  let createLock: ReturnType<typeof acquireCreateLock> | undefined;
  let taskLock: ReturnType<typeof acquireTaskLock> | undefined;
  let snapshot: TaskMetadataV2 | undefined;
  try {
    const input = normalizeCreateTaskInput(rawInput);
    const payloadDigest = digestValue({ ...input, runtimeGeneration: CREATE_RUNTIME_GENERATION });
    const requested = reservationFor(input.taskId, 'CREATE_TASK', input.commandId, payloadDigest);
    createLock = acquireCreateLock(paths, input.commandId);
    taskLock = acquireTaskLock(paths, input.taskId, input.commandId);
    let existing = readTaskMetadata(paths, input.taskId);
    if (existing?.pendingCommit) {
      const pending = existing.pendingCommit;
      if (pending.commandId === input.commandId) {
        if (pending.operation !== 'CREATE_TASK' || pending.receipt.taskId !== input.taskId || pending.payloadDigest !== payloadDigest) {
          return fail('command_id_collision', 'CREATE command id has different identity or payload');
        }
        return recoverPendingCommit(paths, existing);
      }
      const recovered = recoverPendingCommit(paths, existing);
      if (!recovered.ok) return recovered;
      existing = recovered.snapshot;
    }
    if (existing) assertMutableGeneration(existing);
    if (existing?.lastReceipt?.commandId === input.commandId) {
      const identity = existing.lastReceipt;
      if (identity.taskId !== input.taskId || identity.operation !== 'CREATE_TASK' || identity.payloadDigest !== payloadDigest) {
        return fail('command_id_collision', 'CREATE command id has different identity or payload');
      }
      return { ok: true, outcome: 'idempotent', snapshot: existing, receipt: identity };
    }

    if (existing) {
      const global = acquireAuditLock(paths, input.commandId);
      try {
        assertReservedIdentity(paths, requested);
        const audited = findAuditCommand(paths, input.commandId);
        if (audited) {
          if (audited.taskId !== input.taskId || audited.command !== 'CREATE_TASK' || audited.payloadDigest !== payloadDigest) {
            return fail('command_id_collision', 'CREATE command id is already owned by another audit identity');
          }
          return { ok: true, outcome: 'idempotent', snapshot: existing,
            receipt: receiptFor(input.taskId, 'CREATE_TASK', input.commandId, payloadDigest, 0, 0, audited.at) };
        }
        if (readCommandReservation(paths, input.commandId)) {
          return fail('in_doubt_conflict', 'CREATE reservation exists without its original audit event', 'in_doubt_conflict');
        }
      } finally { global.release(); }
      return fail('task_exists', `Task ${input.taskId} exists`);
    }

    const at = now(); const receipt = receiptFor(input.taskId, 'CREATE_TASK', input.commandId, payloadDigest, 0, 0, at);
    snapshot = { schemaVersion: 2, revision: 0, taskId: input.taskId, title: input.title, description: input.description, scale: input.scale, status: 'OPEN',
      createdAt: at, updatedAt: at, requiredAgents: [...input.requiredAgents], reviewPolicy: input.reviewPolicy, units: [], requests: [], runtimeGeneration: CREATE_RUNTIME_GENERATION,
      ...(input.projectDir ? { projectDir: input.projectDir } : {}), ...(input.requestedBy ? { requestedBy: input.requestedBy } : {}), lastReceipt: receipt };
    const createPayload = { ...input, runtimeGeneration: CREATE_RUNTIME_GENERATION };
    const event = makeEvent(input.taskId, 'CREATE_TASK', input.commandId, payloadDigest, 0, at, { kind: 'bootstrap' }, createPayload);
    snapshot.pendingCommit = { operation: 'CREATE_TASK', commandId: input.commandId, payloadDigest, revisionAfter: 0, phase: 'SNAPSHOT_WRITTEN', event, receipt };

    const global = acquireAuditLock(paths, input.commandId);
    try {
      const audited = findAuditCommand(paths, input.commandId);
      if (audited) {
        if (audited.taskId !== input.taskId || audited.command !== 'CREATE_TASK' || audited.payloadDigest !== payloadDigest) {
          return fail('command_id_collision', 'CREATE command id is already owned by another audit identity');
        }
        return fail('in_doubt_conflict', 'CREATE audit exists without its task snapshot', 'in_doubt_conflict');
      }
      reserveCommandIdentity(paths, requested);
    } finally { global.release(); }

    writeCreateSnapshotExclusive(paths, snapshot);
    return recoverPendingCommit(paths, readTaskMetadata(paths, input.taskId) ?? snapshot);
  } catch (error) {
    return (error as { renameAttempted?: boolean }).renameAttempted && snapshot ? inDoubt(snapshot, error) : commandError(error);
  } finally {
    try { taskLock?.release(); } finally { createLock?.release(); }
  }
}

function activeAssignment(unit: TaskMetadataV2['units'][number]): AssignmentRecord | undefined { return unit.assignments.find((item) => item.epoch === unit.currentAssignmentEpoch); }
function assertExecutable(snapshot: TaskMetadataV2): void {
  if (snapshot.status === 'BLOCKED' || snapshot.status === 'DONE_PENDING_REPORT' || snapshot.status === 'REPORTED') throw new TaskContractError('task_not_executable', `Task is ${snapshot.status}`);
}
export function assertMutableGeneration(snapshot: TaskMetadataV2): void {
  if (resolveRuntimeGeneration(snapshot) === 'legacy-openclaw') {
    throw new TaskContractError(LEGACY_GENERATION_READONLY, 'Legacy OpenClaw task generation is read-only; inspect audit, evidence, and reports instead.');
  }
}

function blockCauseFor(command: TransitionCommand, at: string): BlockCause {
  const code = command.reason === 'user_cancelled' || command.reason === 'provider_auth' || command.reason === 'provider_quota'
    ? command.reason : 'operator_blocked';
  if ((code === 'provider_auth' || code === 'provider_quota') &&
      (command.provider !== 'codex' && command.provider !== 'claude')) {
    throw new TaskContractError('invalid_request_reason', 'Provider block requires codex or claude');
  }
  return { code, ...(command.provider ? { provider: command.provider } : {}), ...(command.detail ? { detail: command.detail } : {}),
    observedAt: at, ...(command.requestId ? { requestId: command.requestId } : {}) };
}
function validateOnBehalfOfOrchestrator(paths: ZigrixPaths, snapshot: TaskMetadataV2, command: SnapshotCommand): void {
  if (!('on_behalf_of_orchestrator' in command) || !command.on_behalf_of_orchestrator) return;
  const marker = command.on_behalf_of_orchestrator;
  const request = listOperationalRequests(paths, snapshot.taskId).find((item) => item.requestId === marker.requestId);
  if (!request || request.kind !== 'BLOCK_REQUEST' ||
      (request.reason !== 'provider_auth' && request.reason !== 'provider_quota')) {
    throw new TaskContractError('metadata_invalid', 'on_behalf_of_orchestrator must reference a provider BLOCK_REQUEST');
  }
  if (marker.reason !== request.reason) {
    throw new TaskContractError('metadata_invalid', 'on_behalf_of_orchestrator reason must match its BLOCK_REQUEST');
  }
  if (command.operation === 'BLOCK') {
    if (command.requestId !== marker.requestId) {
      throw new TaskContractError('metadata_invalid', 'BLOCK on_behalf_of_orchestrator requestId must match BLOCK requestId');
    }
    return;
  }
  if (command.operation === 'BIND_ORCHESTRATOR' || command.operation === 'RESUME') {
    if (snapshot.blockCause?.code !== marker.reason || snapshot.blockCause.requestId !== marker.requestId) {
      throw new TaskContractError('metadata_invalid', 'on_behalf_of_orchestrator must match the active provider block cause');
    }
    if (request.resolution !== 'ACKNOWLEDGED') {
      throw new TaskContractError('metadata_invalid', 'on_behalf_of_orchestrator requires an acknowledged BLOCK_REQUEST');
    }
  }
}


function applySnapshotCommand(paths: ZigrixPaths, snapshot: TaskMetadataV2, command: SnapshotCommand, principal: CommandPrincipal, at: string, legacyBaseDigest?: string): { snapshot: TaskMetadataV2; evidence?: StagedEvidence; artifact?: EvidenceArtifact } {
  const next = structuredClone(snapshot); next.updatedAt = at;
  if (command.operation === 'BIND_ORCHESTRATOR') {
    if (next.orchestrator) requireOrchestrator(next, principal); else if (principal.kind !== 'bootstrap' || principal.capability !== BOOTSTRAP_CAPABILITY) throw new TaskContractError('bootstrap_capability_required', 'First bind requires bootstrap capability');
    if (!command.eligibleAgentIds.includes(command.agentId)) throw new TaskContractError('orchestrator_ineligible', 'Orchestrator is not eligible');
    next.orchestrator = { agentId: command.agentId, sessionKey: command.sessionKey, sessionId: command.sessionId, bindingEpoch: (next.orchestrator?.bindingEpoch ?? 0) + 1, boundAt: at }; return { snapshot: next };
  }
  if (command.operation in TOP_LEVEL_TRANSITIONS) {
    requireOrchestrator(next, principal); const operation = command.operation as keyof typeof TOP_LEVEL_TRANSITIONS;
    if (command.operation === 'BLOCK' && command.requestId) {
      const request = listOperationalRequests(paths, next.taskId).find((item) => item.requestId === command.requestId);
      if (!request) throw new TaskContractError('request_not_found', `Request ${command.requestId} not found`);
      if (request.resolution) throw new TaskContractError('request_resolved', 'Request already resolved');
    }
    const target = TOP_LEVEL_TRANSITIONS[operation][next.status]; if (!target) throw new TaskContractError('illegal_transition', `${operation} is illegal from ${next.status}`);
    if (command.operation === 'FINALIZE') {
      if (next.units.some((unit) => unit.state !== 'DONE' || !unit.acceptedSubmissionId) || !command.qaAccepted || !command.securityAccepted) throw new TaskContractError('units_not_accepted', 'Accepted units, QA, and security approval are required');
      readAcceptedEvidence(paths, next);
    }
    if (command.operation === 'REPORT' && !command.reportDigest) throw new TaskContractError('report_not_ready', 'A report digest is required');
    next.status = target;
    if (command.operation === 'BLOCK') next.blockCause = blockCauseFor(command, at);
    if (command.operation === 'RESUME') delete next.blockCause;
    return { snapshot: next };
  }
  if (command.operation === 'REPAIR_LEGACY') {
    const localUid = typeof process.getuid === 'function' ? process.getuid() : -1;
    if (principal.kind !== 'operator' || principal.uid !== localUid || principal.pid !== process.pid) {
      throw new TaskContractError('operator_not_authorized', 'Legacy repair requires the current local operator');
    }
    if (!legacyBaseDigest || next.migration || next.status === 'DONE_PENDING_REPORT' || next.status === 'REPORTED') {
      throw new TaskContractError('legacy_repair_invalid', 'Repair is allowed only while normalizing a nonterminal legacy snapshot');
    }
    if (!command.patch || typeof command.patch !== 'object' || Array.isArray(command.patch) ||
        Object.keys(command.patch).some((key) => !['title', 'description', 'requiredAgents'].includes(key))) {
      throw new TaskContractError('repair_field_forbidden', 'Legacy repair patch contains a forbidden field');
    }
    if (command.patch.title !== undefined && (typeof command.patch.title !== 'string' || command.patch.title.length === 0)) {
      throw new TaskContractError('legacy_repair_invalid', 'Legacy repair title is invalid');
    }
    if (command.patch.description !== undefined && (typeof command.patch.description !== 'string' || command.patch.description.length === 0)) {
      throw new TaskContractError('legacy_repair_invalid', 'Legacy repair description is invalid');
    }
    if (command.patch.requiredAgents !== undefined &&
        (!Array.isArray(command.patch.requiredAgents) || command.patch.requiredAgents.some((agent) => typeof agent !== 'string' || agent.length === 0))) {
      throw new TaskContractError('legacy_repair_invalid', 'Legacy repair requiredAgents is invalid');
    }
    Object.assign(next, command.patch); return { snapshot: next };
  }
  if (command.operation === 'SUBMIT_UNIT_RESULT' || command.operation === 'RESUBMIT_UNIT_RESULT') {
    assertExecutable(next); requireWorker(next, principal, command.unitId, command.assignmentEpoch);
    const unit = next.units.find((item) => item.id === command.unitId)!;
    if ((command.operation === 'SUBMIT_UNIT_RESULT' && unit.state !== 'IN_PROGRESS') ||
        (command.operation === 'RESUBMIT_UNIT_RESULT' && unit.state !== 'BLOCKED_RESULT')) {
      throw new TaskContractError('illegal_unit_transition', `Cannot ${command.operation} from ${unit.state}`);
    }
    const ordinal = unit.submissions.length + 1; const submissionId = `${unit.id}-${command.assignmentEpoch}-${ordinal}`;
    if (unit.submissions.some((item) => item.id === submissionId)) throw new TaskContractError('submission_collision', 'Submission identity exists');
    const artifact: EvidenceArtifact = { schemaVersion: 1, taskId: next.taskId, unitId: unit.id, submissionId, assignmentEpoch: command.assignmentEpoch, payload: command.payload };
    unit.state = 'SUBMITTED'; unit.currentSubmissionId = submissionId;
    return { snapshot: next, artifact };
  }
  requireOrchestrator(next, principal); assertExecutable(next);
  if (!isOrchestratorUnitCommand(command)) throw new TaskContractError('metadata_invalid', `Unhandled command: ${command.operation}`);
  let unit = next.units.find((item) => item.id === command.unitId);
  if (command.operation === 'PREPARE_WORKER') {
    if (next.status !== 'IN_PROGRESS') throw new TaskContractError('task_not_executable', 'Worker preparation requires an IN_PROGRESS task');
    if (!unit) {
      unit = { id: command.unitId, title: command.title, owner: command.owner, eligibleAgents: [...command.eligibleAgents], state: 'OPEN', assignments: [], submissions: [] };
      next.units.push(unit);
    }
    if (unit.state !== 'OPEN' || unit.assignments.length !== 0) throw new TaskContractError('unit_not_assignable', 'PREPARE_WORKER is only valid for the first assignment');
    if (!unit.eligibleAgents.includes(command.agentId)) throw new TaskContractError('worker_ineligible', 'Worker is not eligible');
    const epoch = 1; unit.assignments.push({ epoch, state: 'PREPARED', agentId: command.agentId, unitId: unit.id, label: command.label, projectDir: command.projectDir, promptDigest: command.promptDigest, preparedAt: at });
    unit.currentAssignmentEpoch = epoch; unit.state = 'PREPARED'; return { snapshot: next };
  }
  if (!unit) throw new TaskContractError('unit_not_found', `Unit ${command.unitId} does not exist`);
  const assignment = activeAssignment(unit);
  if (command.operation === 'REGISTER_WORKER') {
    if (next.status !== 'IN_PROGRESS' || unit.state !== 'PREPARED' || !assignment || assignment.state !== 'PREPARED') throw new TaskContractError('worker_not_prepared', 'Worker is not prepared');
    if (assignment.epoch !== command.assignmentEpoch) throw new TaskContractError('stale_assignment_epoch', 'Assignment epoch is stale');
    if (assignment.agentId !== command.agentId || assignment.label !== command.label || assignment.projectDir !== command.projectDir || !command.runId || !command.sessionId || !command.sessionKey) throw new TaskContractError('registration_mismatch', 'Registration differs from prepared assignment');
    Object.assign(assignment, { state: 'ACTIVE', sessionKey: command.sessionKey, sessionId: command.sessionId, runId: command.runId, registeredAt: at }); unit.state = 'IN_PROGRESS'; return { snapshot: next };
  }
  if (command.operation === 'APPROVE_UNIT_RESULT' || command.operation === 'REJECT_UNIT_RESULT') {
    if (unit.state !== 'SUBMITTED' || unit.currentSubmissionId !== command.submissionId) throw new TaskContractError('submission_not_current', 'Submission is not current');
    const submission = unit.submissions.find((item) => item.id === command.submissionId);
    if (!submission || submission.digest !== command.digest || submission.artifactPath !== command.artifactPath) throw new TaskContractError('submission_not_current', 'Submission identity, digest, or artifact is not current');
    if (submission.decision) throw new TaskContractError('approval_exists', 'Submission already has a decision');
    submission.decision = { kind: command.operation === 'APPROVE_UNIT_RESULT' ? 'APPROVED' : 'REJECTED', at, ...(command.reason ? { reason: command.reason } : {}) };
    if (command.operation === 'APPROVE_UNIT_RESULT') { unit.state = 'DONE'; unit.acceptedSubmissionId = submission.id; } else { unit.state = 'BLOCKED_RESULT'; }
    return { snapshot: next };
  }
  if (command.operation === 'EXPIRE_ASSIGNMENT') {
    if (!assignment || assignment.epoch !== command.assignmentEpoch || (assignment.state !== 'ACTIVE' && assignment.state !== 'PREPARED')) throw new TaskContractError('assignment_not_expirable', 'Assignment is not expirable');
    if (unit.state === 'SUBMITTED' || unit.state === 'DONE') throw new TaskContractError('unit_decision_pending', 'Submitted or decided unit cannot expire');
    Object.assign(assignment, { state: 'EXPIRED', expiredAt: at, expiredReason: command.reason }); unit.state = 'OPEN'; return { snapshot: next };
  }
  if (command.operation === 'REASSIGN_WORKER') {
    if (next.status !== 'IN_PROGRESS') throw new TaskContractError('task_not_executable', 'Worker reassignment requires an IN_PROGRESS task');
    if (!assignment || assignment.state !== 'EXPIRED' || unit.state !== 'OPEN') throw new TaskContractError('assignment_not_expired', 'Current assignment is not expired');
    if (!unit.eligibleAgents.includes(command.agentId)) throw new TaskContractError('worker_ineligible', 'Worker is not eligible');
    const epoch = assignment.epoch + 1;
    unit.assignments.push({ epoch, state: 'PREPARED', agentId: command.agentId, unitId: unit.id, label: command.label, projectDir: command.projectDir, promptDigest: command.promptDigest, preparedAt: at });
    unit.currentAssignmentEpoch = epoch; unit.state = 'PREPARED'; return { snapshot: next };
  }
  return assertNever(command);
}

export function executeTaskCommand(paths: ZigrixPaths, taskId: string, rawCommand: SnapshotCommand, principal: CommandPrincipal): CommitResult {
  let command: SnapshotCommand;
  try { command = normalizeSnapshotCommand(rawCommand); }
  catch (error) { return commandError(error); }
  const lock = acquireTaskLock(paths, taskId, command.commandId);
  let staged: StagedEvidence | undefined; let current: TaskMetadataV2 | null = null; let legacyBaseDigest: string | undefined;
  try {
    const auditPayload = commandAuditPayload(taskId, command);
    const requestedDigest = commandPayloadDigest(auditPayload, principal);
    const requested = reservationFor(taskId, command.operation, command.commandId, requestedDigest);
    current = readTaskMetadata(paths, taskId);
    if (!current) {
      const legacy = normalizeLegacyV1(paths, taskId); if (!legacy) return fail('task_not_found', `Task ${taskId} not found`);
      current = legacy.snapshot; legacyBaseDigest = legacy.legacyBaseDigest;
    }
    if (current.pendingCommit) {
      const pending = current.pendingCommit;
      if (pending.commandId === command.commandId) {
        if (pending.operation !== command.operation || pending.receipt.taskId !== taskId || pending.payloadDigest !== requestedDigest) {
          return fail('command_id_collision', 'Command id has different task, operation, payload, or principal');
        }
        return recoverPendingCommit(paths, current);
      }
      const recovered = recoverPendingCommit(paths, current);
      if (!recovered.ok) return recovered;
      current = recovered.snapshot;
    }
    assertMutableGeneration(current);
    if (current.lastReceipt?.commandId === command.commandId) {
      if (current.lastReceipt.taskId !== taskId || current.lastReceipt.operation !== command.operation || current.lastReceipt.payloadDigest !== requestedDigest) {
        return fail('command_id_collision', 'Command id has different task, operation, payload, or principal');
      }
      return { ok: true, outcome: 'idempotent', snapshot: current, receipt: current.lastReceipt };
    }
    const globalRead = acquireAuditLock(paths, command.commandId);
    try {
      assertReservedIdentity(paths, requested);
      const audited = findAuditCommand(paths, command.commandId);
      if (audited) {
        if (audited.taskId !== taskId || audited.command !== command.operation || audited.payloadDigest !== requestedDigest) {
          return fail('command_id_collision', 'Command id has different audit task, operation, payload, or principal');
        }
        const receipt = receiptFor(taskId, audited.command, audited.commandId, audited.payloadDigest, Math.max(0, audited.revision - 1), audited.revision, audited.at);
        return { ok: true, outcome: 'idempotent', snapshot: current, receipt };
      }
    } finally { globalRead.release(); }
    if (current.revision !== command.expectedRevision) return fail('stale_revision', `Expected revision ${command.expectedRevision}, got ${current.revision}`);
    validateOnBehalfOfOrchestrator(paths, current, command);
    const at = now(); const payloadDigest = requestedDigest; const applied = applySnapshotCommand(paths, current, command, principal, at, legacyBaseDigest); let next = applied.snapshot;
    if (applied.artifact) {
      staged = stageEvidence(paths, command.commandId, applied.artifact);
      const unit = next.units.find((item) => item.id === applied.artifact!.unitId)!;
      const submission: SubmissionRecord = { id: applied.artifact.submissionId, ordinal: unit.submissions.length + 1, assignmentEpoch: applied.artifact.assignmentEpoch,
        artifactPath: path.relative(paths.evidenceDir, staged.finalPath), digest: staged.digest, byteLength: staged.byteLength, submittedAt: at };
      unit.submissions.push(submission);
    }
    const before = current.revision; next.revision = before + 1;
    if (legacyBaseDigest) next.migration = { fromSchema: 1, legacyBaseDigest, normalizationVersion: 1 };
    const receipt = receiptFor(taskId, command.operation, command.commandId, payloadDigest, before, next.revision, at);
    const event = makeEvent(taskId, command.operation, command.commandId, payloadDigest, next.revision, at, auditPrincipal(principal), auditPayload);
    const pending: PendingCommit = { operation: command.operation, commandId: command.commandId, payloadDigest, revisionAfter: next.revision, phase: 'SNAPSHOT_WRITTEN', event, receipt,
      ...(staged ? { evidence: { tempPath: staged.tempPath, finalPath: staged.finalPath, submissionId: staged.submissionId, digest: staged.digest, byteLength: staged.byteLength } } : {}) };
    next.pendingCommit = pending; next.lastReceipt = receipt;
    const globalReservation = acquireAuditLock(paths, command.commandId);
    try {
      const audited = findAuditCommand(paths, command.commandId);
      if (audited) {
        if (audited.taskId !== taskId || audited.command !== command.operation || audited.payloadDigest !== requestedDigest) {
          throw new TaskContractError('command_id_collision', 'Command id has different audit task, operation, payload, or principal');
        }
        if (staged) { cleanupStagedEvidence(paths, staged); staged = undefined; }
        const auditedReceipt = receiptFor(taskId, audited.command, audited.commandId, audited.payloadDigest, Math.max(0, audited.revision - 1), audited.revision, audited.at);
        return { ok: true, outcome: 'idempotent', snapshot: current, receipt: auditedReceipt };
      }
      reserveCommandIdentity(paths, requested);
    } finally { globalReservation.release(); }
    try { atomicReplaceMetadata(paths, next); } catch (error) {
      if ((error as { renameAttempted?: boolean }).renameAttempted) return inDoubt(next, error);
      throw error;
    }
    return recoverPendingCommit(paths, next);
  } catch (error) {
    if (staged) {
      try { cleanupStagedEvidence(paths, staged); }
      catch (cleanupError) { return commandError(cleanupError); }
    }
    return commandError(error);
  }
  finally { lock.release(); }
}

export function bindInitialOrchestrator(paths: ZigrixPaths, taskId: string, command: BindOrchestratorCommand): CommitResult {
  return executeTaskCommand(paths, taskId, command, { kind: 'bootstrap', capability: BOOTSTRAP_CAPABILITY });
}

function appendOperationalEvent(paths: ZigrixPaths, taskId: string, operation: 'BLOCK_REQUEST' | 'STALE_DETECTED', commandId: string, rawPayload: Record<string, unknown>, principal: CommandPrincipal): CommitResult {
  try {
    const snapshot = readTaskMetadata(paths, taskId); if (!snapshot) return fail('task_not_found', `Task ${taskId} not found`);
    const payload = normalizedObject(rawPayload, `${operation} audit payload`);
    const payloadDigest = digestValue({ operation, taskId, payload, principal: auditPrincipal(principal) });
    const requested = reservationFor(taskId, operation, commandId, payloadDigest);
    const global = acquireAuditLock(paths, commandId);
    try {
      assertReservedIdentity(paths, requested);
      const existing = findAuditCommand(paths, commandId);
      if (existing) {
        return existing.taskId === taskId && existing.command === operation && existing.payloadDigest === payloadDigest
          ? { ok: true, outcome: 'idempotent', snapshot,
            receipt: receiptFor(taskId, operation, commandId, payloadDigest, existing.revision, existing.revision, existing.at) }
          : fail('command_id_collision', 'Request command id collision');
      }
      const at = now(); const receipt = receiptFor(taskId, operation, commandId, payloadDigest, snapshot.revision, snapshot.revision, at);
      const event = makeEvent(taskId, operation, commandId, payloadDigest, snapshot.revision, at, auditPrincipal(principal), payload);
      reserveCommandIdentity(paths, requested);
      appendAuditEventDedup(paths, event);
      return { ok: true, outcome: 'committed', snapshot, receipt };
    } finally { global.release(); }
  } catch (error) {
    return commandError(error);
  }
}

export function requestProviderBlock(paths: ZigrixPaths, rawInput: Omit<BlockRequestInput, 'reason'> & { reason: 'provider_auth' | 'provider_quota' }): CommitResult {
  return requestTaskBlock(paths, rawInput, { kind: 'system', capability: SYSTEM_CAPABILITY });
}
export function requestTaskBlock(paths: ZigrixPaths, rawInput: BlockRequestInput, principal = localOperatorPrincipal()): CommitResult {
  let input: BlockRequestInput;
  try { input = normalizeBlockRequestInput(rawInput); }
  catch (error) { return commandError(error); }
  if ((input.reason === 'provider_auth' || input.reason === 'provider_quota') ? principal.kind !== 'system' : principal.kind !== 'operator') {
    return fail('operator_not_authorized', input.reason.startsWith('provider_') ? 'Provider block request requires system principal' : 'Block request requires local operator');
  }
  const lock = acquireTaskLock(paths, input.taskId, input.commandId);
  try {
    let snapshot = readTaskMetadata(paths, input.taskId); if (!snapshot) return fail('task_not_found', `Task ${input.taskId} not found`);
    if (snapshot.pendingCommit) {
      const recovered = recoverPendingCommit(paths, snapshot); if (!recovered.ok) return recovered; snapshot = recovered.snapshot;
    }
    assertMutableGeneration(snapshot);
    if (snapshot.status !== 'OPEN' && snapshot.status !== 'IN_PROGRESS') return fail('illegal_transition', `Block request is invalid from ${snapshot.status}`);
    return appendOperationalEvent(paths, input.taskId, 'BLOCK_REQUEST', input.commandId,
      { requestId: eventId(input.commandId), reason: input.reason, ...(input.provider ? { provider: input.provider } : {}), ...(input.detail ? { detail: input.detail } : {}) }, principal);
  } catch (error) {
    return commandError(error);
  } finally { lock.release(); }
}

export function recordStaleDetection(paths: ZigrixPaths, rawInput: StaleDetectedInput): CommitResult {
  let input: StaleDetectedInput;
  try { input = normalizeStaleDetectedInput(rawInput); }
  catch (error) {
    return error instanceof TaskContractError
      ? fail('stale_detection_invalid', error.message)
      : commandError(error);
  }
  const lock = acquireTaskLock(paths, input.taskId, input.commandId);
  try {
    let snapshot = readTaskMetadata(paths, input.taskId); if (!snapshot) return fail('task_not_found', `Task ${input.taskId} not found`);
    if (snapshot.pendingCommit) {
      const recovered = recoverPendingCommit(paths, snapshot); if (!recovered.ok) return recovered; snapshot = recovered.snapshot;
    }
    assertMutableGeneration(snapshot);
    if (snapshot.status !== 'IN_PROGRESS') {
      return fail('stale_detection_invalid', 'Stale detection requires IN_PROGRESS and diagnostic facts');
    }
    return appendOperationalEvent(paths, input.taskId, 'STALE_DETECTED', input.commandId,
      { requestId: eventId(input.commandId), reason: input.reason, diagnostic: input.diagnostic },
      { kind: 'system', capability: SYSTEM_CAPABILITY });
  } catch (error) {
    return commandError(error);
  } finally { lock.release(); }
}

export function listOperationalRequests(paths: ZigrixPaths, taskId: string): OperationalRequest[] {
  const global = acquireAuditLock(paths, `read-requests-${taskId}-${crypto.randomUUID()}`);
  try {
    const events = readAudit(paths).events.filter((event) => event.taskId === taskId); const requests = new Map<string, OperationalRequest>();
    for (const event of events) {
      if (event.command === 'BLOCK_REQUEST' || event.command === 'STALE_DETECTED') {
        const requestId = String(event.payload.requestId); requests.set(requestId, { requestId, kind: event.command, createdAt: event.at, reason: String(event.payload.reason),
          ...(event.payload.provider === 'codex' || event.payload.provider === 'claude' ? { provider: event.payload.provider } : {}),
          ...(typeof event.payload.detail === 'string' ? { detail: event.payload.detail } : {}),
          ...(event.payload.diagnostic && typeof event.payload.diagnostic === 'object' ? { diagnostic: event.payload.diagnostic as Record<string, unknown> } : {}) });
      } else if (event.command === 'ACK_BLOCK_REQUEST' || event.command === 'REJECT_BLOCK_REQUEST' || (event.command === 'BLOCK' && typeof event.payload.requestId === 'string')) {
        const request = requests.get(String(event.payload.requestId));
        if (request) Object.assign(request, { resolvedAt: event.at, resolution: event.command === 'REJECT_BLOCK_REQUEST' ? 'REJECTED' : 'ACKNOWLEDGED', resolutionCommandId: event.commandId });
      }
    }
    return [...requests.values()];
  } finally { global.release(); }
}

export function resolveBlockRequest(paths: ZigrixPaths, taskId: string, rawCommand: ResolveRequestCommand, principal: OrchestratorPrincipal): CommitResult {
  let command: ResolveRequestCommand;
  try { command = normalizeResolveRequestCommand(rawCommand); }
  catch (error) { return commandError(error); }
  if (command.operation === 'ACK_BLOCK_REQUEST') {
    const lock = acquireTaskLock(paths, taskId, command.commandId);
    let request: OperationalRequest | undefined;
    try {
      let snapshot = readTaskMetadata(paths, taskId); if (!snapshot) return fail('task_not_found', `Task ${taskId} not found`);
      if (snapshot.pendingCommit) {
        const recovered = recoverPendingCommit(paths, snapshot); if (!recovered.ok) return recovered; snapshot = recovered.snapshot;
      }
      assertMutableGeneration(snapshot);
      request = listOperationalRequests(paths, taskId).find((item) => item.requestId === command.requestId);
      if (!request) return fail('request_not_found', `Request ${command.requestId} not found`);
      if (command.on_behalf_of_orchestrator &&
          (command.on_behalf_of_orchestrator.requestId !== request.requestId || command.on_behalf_of_orchestrator.reason !== request.reason)) {
        return fail('metadata_invalid', 'ACK on_behalf_of_orchestrator must match the resolved provider BLOCK_REQUEST');
      }
    } catch (error) {
      return commandError(error);
    } finally { lock.release(); }
    return executeTaskCommand(paths, taskId, {
      operation: 'BLOCK', commandId: command.commandId, expectedRevision: command.expectedRevision,
      reason: command.reason ?? request!.reason, requestId: command.requestId,
      ...(request!.provider ? { provider: request!.provider } : {}), ...(request!.detail ? { detail: request!.detail } : {}),
      ...(command.on_behalf_of_orchestrator ? { on_behalf_of_orchestrator: command.on_behalf_of_orchestrator } : {}),
    }, principal);
  }

  const lock = acquireTaskLock(paths, taskId, command.commandId);
  try {
    let snapshot = readTaskMetadata(paths, taskId);
    if (!snapshot) return fail('task_not_found', `Task ${taskId} not found`);
    if (snapshot.pendingCommit) {
      const recovered = recoverPendingCommit(paths, snapshot);
      if (!recovered.ok) return recovered;
      snapshot = recovered.snapshot;
    }
    assertMutableGeneration(snapshot);
    const auditPayload = commandAuditPayload(taskId, command);
    const payloadDigest = commandPayloadDigest(auditPayload, principal);
    const requested = reservationFor(taskId, command.operation, command.commandId, payloadDigest);
    const globalRead = acquireAuditLock(paths, command.commandId);
    try {
      assertReservedIdentity(paths, requested);
      const existing = findAuditCommand(paths, command.commandId);
      if (existing) {
        if (existing.taskId !== taskId || existing.command !== command.operation || existing.payloadDigest !== payloadDigest) {
          return fail('command_id_collision', 'Request resolution command id has a different task, operation, payload, or principal');
        }
        return { ok: true, outcome: 'idempotent', snapshot,
          receipt: receiptFor(taskId, command.operation, command.commandId, payloadDigest, existing.revision, existing.revision, existing.at) };
      }
    } finally { globalRead.release(); }

    requireOrchestrator(snapshot, principal);
    if (snapshot.revision !== command.expectedRevision) return fail('stale_revision', `Expected revision ${command.expectedRevision}, got ${snapshot.revision}`);

    const request = listOperationalRequests(paths, taskId).find((item) => item.requestId === command.requestId);
    if (!request) return fail('request_not_found', `Request ${command.requestId} not found`);
    if (request.resolution) return fail('request_resolved', 'Request already resolved');

    const at = now(); const receipt = receiptFor(taskId, command.operation, command.commandId, payloadDigest, snapshot.revision, snapshot.revision, at);
    const event = makeEvent(taskId, command.operation, command.commandId, payloadDigest, snapshot.revision, at, auditPrincipal(principal), auditPayload);
    const global = acquireAuditLock(paths, command.commandId);
    try {
      const existing = findAuditCommand(paths, command.commandId);
      if (existing) {
        if (existing.taskId !== taskId || existing.command !== command.operation || existing.payloadDigest !== payloadDigest) {
          return fail('command_id_collision', 'Request resolution command id has a different task, operation, payload, or principal');
        }
        return { ok: true, outcome: 'idempotent', snapshot,
          receipt: receiptFor(taskId, command.operation, command.commandId, payloadDigest, existing.revision, existing.revision, existing.at) };
      }
      reserveCommandIdentity(paths, requested);
      appendAuditEventDedup(paths, event);
    } finally { global.release(); }
    return { ok: true, outcome: 'committed', snapshot, receipt };
  } catch (error) {
    return commandError(error);
  } finally {
    lock.release();
  }
}
