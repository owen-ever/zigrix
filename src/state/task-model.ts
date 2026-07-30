export const TASK_STATUSES = ['OPEN', 'IN_PROGRESS', 'BLOCKED', 'DONE_PENDING_REPORT', 'REPORTED'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const UNIT_STATES = ['OPEN', 'PREPARED', 'IN_PROGRESS', 'SUBMITTED', 'BLOCKED_RESULT', 'DONE'] as const;
export type UnitState = (typeof UNIT_STATES)[number];
export const MAX_UNIT_ID_LENGTH = 94;
export const UNIT_ID_PATTERN = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]{0,${MAX_UNIT_ID_LENGTH - 1}}$`);
export function isUnitId(value: unknown): value is string {
  return typeof value === 'string' && UNIT_ID_PATTERN.test(value) && value !== '.' && value !== '..';
}


export const ASSIGNMENT_STATES = ['PREPARED', 'ACTIVE', 'EXPIRED', 'SUPERSEDED'] as const;
export type AssignmentState = (typeof ASSIGNMENT_STATES)[number];

export const TASK_COMMANDS = [
  'CREATE_TASK', 'BIND_ORCHESTRATOR', 'START', 'BLOCK', 'RESUME', 'FINALIZE', 'REPORT',
  'BLOCK_REQUEST', 'STALE_DETECTED', 'ACK_BLOCK_REQUEST', 'REJECT_BLOCK_REQUEST', 'REPAIR_LEGACY',
  'PREPARE_WORKER', 'REGISTER_WORKER', 'SUBMIT_UNIT_RESULT', 'RESUBMIT_UNIT_RESULT', 'APPROVE_UNIT_RESULT',
  'REJECT_UNIT_RESULT', 'EXPIRE_ASSIGNMENT', 'REASSIGN_WORKER', 'RECOVER_COMMIT',
] as const;
export type TaskCommandName = (typeof TASK_COMMANDS)[number];

export type BootstrapPrincipal = { kind: 'bootstrap'; capability: symbol };
export type OrchestratorPrincipal = {
  kind: 'orchestrator'; taskId: string; agentId: string; sessionKey: string; sessionId: string; bindingEpoch: number;
};
export type WorkerPrincipal = {
  kind: 'worker'; taskId: string; agentId: string; sessionKey: string; sessionId: string; runId: string;
  unitId: string; assignmentEpoch: number;
};
export type OperatorPrincipal = { kind: 'operator'; uid: number; pid: number };
export type SystemPrincipal = { kind: 'system'; capability: symbol };
export type StoredPrincipal = Omit<OrchestratorPrincipal, 'kind' | 'taskId'> | Omit<WorkerPrincipal, 'kind' | 'taskId'>;
export type CommandPrincipal = BootstrapPrincipal | OrchestratorPrincipal | WorkerPrincipal | OperatorPrincipal | SystemPrincipal;
export type AuditPrincipal =
  | { kind: 'bootstrap' }
  | { kind: 'orchestrator'; agentId: string; sessionKey: string; sessionId: string; bindingEpoch: number }
  | { kind: 'worker'; agentId: string; sessionKey: string; sessionId: string; runId: string; unitId: string; assignmentEpoch: number }
  | { kind: 'operator'; uid: number; pid: number }
  | { kind: 'system' };

export type OrchestratorBinding = { agentId: string; sessionKey: string; sessionId: string; bindingEpoch: number; boundAt: string };
export type AssignmentRecord = {
  epoch: number; state: AssignmentState; agentId: string; unitId: string; label: string; projectDir: string;
  promptDigest: string; preparedAt: string; sessionKey?: string; sessionId?: string; runId?: string;
  registeredAt?: string; expiredAt?: string; expiredReason?: string; supersededAt?: string;
};
export type SubmissionRecord = {
  id: string; ordinal: number; assignmentEpoch: number; artifactPath: string; digest: string; byteLength: number;
  submittedAt: string; decision?: { kind: 'APPROVED' | 'REJECTED'; at: string; reason?: string };
};
export type TaskUnit = {
  id: string; title: string; owner: string; eligibleAgents: string[]; state: UnitState;
  assignments: AssignmentRecord[]; currentAssignmentEpoch?: number; submissions: SubmissionRecord[];
  currentSubmissionId?: string; acceptedSubmissionId?: string;
};
export type TaskReviewPolicy = {
  qa: { required: boolean; agentId: string | null };
  security: { required: boolean; agentIds: string[] };
};
export type TaskReviewPolicyInput = {
  qa: { required: boolean; agentId: string | null };
  security: { required: boolean; agentIds: string[] };
};

export type BlockCause = {
  code: 'user_cancelled' | 'operator_blocked' | 'provider_auth' | 'provider_quota';
  provider?: 'codex' | 'claude';
  detail?: string;
  observedAt: string;
  requestId?: string;
};
export type RuntimeGeneration = 'legacy-openclaw' | 'native-gateway';
export const LEGACY_GENERATION_READONLY = 'legacy_generation_readonly';

export function resolveRuntimeGeneration(snapshot: Pick<TaskMetadataV2, 'runtimeGeneration'>): RuntimeGeneration {
  return snapshot.runtimeGeneration ?? 'legacy-openclaw';
}

export type OperationalRequest = {
  requestId: string; kind: 'BLOCK_REQUEST' | 'STALE_DETECTED'; createdAt: string; reason: string;
  provider?: 'codex' | 'claude'; detail?: string; diagnostic?: Record<string, unknown>; resolvedAt?: string; resolution?: 'ACKNOWLEDGED' | 'REJECTED';
  resolutionCommandId?: string;
};

export type CommitPhase = 'SNAPSHOT_WRITTEN' | 'EVIDENCE_DURABLE' | 'AUDIT_DURABLE' | 'INDEX_DURABLE';
export type EvidencePending = { tempPath: string; finalPath: string; submissionId: string; digest: string; byteLength: number };
export type TaskAuditEvent = {
  schemaVersion: 1; eventId: string; commandId: string; payloadDigest: string; taskId: string; revision: number;
  command: TaskCommandName; at: string; principal: AuditPrincipal; payload: Record<string, unknown>;
};
export type PendingCommit = {
  operation: TaskCommandName; commandId: string; payloadDigest: string; revisionAfter: number; phase: CommitPhase;
  event: TaskAuditEvent; receipt: CommandReceipt; evidence?: EvidencePending;
};
export type CommandReceipt = {
  schemaVersion: 1; commandId: string; payloadDigest: string; taskId: string; operation: TaskCommandName;
  revisionBefore: number; revisionAfter: number; committedAt: string;
};
export type MigrationReceipt = { fromSchema: 1; legacyBaseDigest: string; normalizationVersion: 1 };

export type TaskMetadataV2 = {
  schemaVersion: 2; revision: number; taskId: string; title: string; description: string; scale: string;
  status: TaskStatus; createdAt: string; updatedAt: string; requiredAgents: string[]; reviewPolicy: TaskReviewPolicy;
  projectDir?: string; requestedBy?: string; orchestrator?: OrchestratorBinding; units: TaskUnit[];
  blockCause?: BlockCause; runtimeGeneration?: RuntimeGeneration;
  requests: OperationalRequest[]; pendingCommit?: PendingCommit; lastReceipt?: CommandReceipt; migration?: MigrationReceipt;
};

export type LegacyNormalization = { snapshot: TaskMetadataV2; legacyBaseDigest: string };
export type CommitSuccess = { ok: true; outcome: 'committed' | 'idempotent'; snapshot: TaskMetadataV2; receipt: CommandReceipt };
export type CommitFailure = {
  ok: false; outcome: 'rejected' | 'failed' | 'recoverable_in_doubt' | 'in_doubt_conflict'; snapshotUnchanged: boolean;
  error: { code: TaskErrorCode; message: string }; pending?: { lastKnownPhase: CommitPhase; commandId: string; retryRequired: true };
  receipt?: Pick<CommandReceipt, 'payloadDigest' | 'revisionAfter'>;
};
export type CommitResult = CommitSuccess | CommitFailure;

export type TaskErrorCode =
  | 'bootstrap_capability_required' | 'task_exists' | 'task_not_found' | 'command_id_collision'
  | 'pending_commit_conflict' | 'commit_recovery_required' | 'in_doubt_conflict' | 'stale_revision'
  | 'orchestrator_ineligible' | 'orchestrator_binding_mismatch' | 'illegal_transition' | 'task_not_executable'
  | 'operator_not_authorized' | 'invalid_request_reason' | 'principal_not_exposable' | 'stale_detection_invalid'
  | 'request_not_found' | 'request_resolved' | 'unit_not_found' | 'unit_not_assignable' | 'assignment_conflict'
  | 'worker_not_prepared' | 'registration_mismatch' | 'stale_assignment_epoch' | 'illegal_unit_transition'
  | 'submission_not_current' | 'approval_exists' | 'assignment_inactive' | 'submission_collision'
  | 'assignment_not_expirable' | 'unit_decision_pending' | 'assignment_not_expired' | 'worker_ineligible'
  | 'repair_field_forbidden' | 'legacy_repair_invalid' | 'metadata_invalid' | 'audit_corrupt' | 'evidence_conflict'
  | 'units_not_accepted' | 'report_not_ready' | typeof LEGACY_GENERATION_READONLY;

export class TaskContractError extends Error {
  constructor(public readonly code: TaskErrorCode, message: string) { super(message); this.name = 'TaskContractError'; }
}

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && (TASK_STATUSES as readonly string[]).includes(value);
}

export function auditPrincipal(principal: CommandPrincipal): AuditPrincipal {
  if (principal.kind === 'bootstrap' || principal.kind === 'system') return { kind: principal.kind };
  if (principal.kind === 'operator') return { kind: 'operator', uid: principal.uid, pid: principal.pid };
  if (principal.kind === 'orchestrator') {
    return { kind: principal.kind, agentId: principal.agentId, sessionKey: principal.sessionKey, sessionId: principal.sessionId, bindingEpoch: principal.bindingEpoch };
  }
  return { kind: principal.kind, agentId: principal.agentId, sessionKey: principal.sessionKey, sessionId: principal.sessionId,
    runId: principal.runId, unitId: principal.unitId, assignmentEpoch: principal.assignmentEpoch };
}
