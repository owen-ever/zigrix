import {
  CONTROL_PLANE_SCHEMA_VERSION,
  CanonicalSchemaError,
  type ControlPlaneOperation,
  type OperationReference,
  expectEnum,
  expectExactKeys,
  expectIsoTimestamp,
  expectRecord,
  expectSafeInteger,
  expectString,
  expectStringArray,
  expectNullableString,
  listCanonicalJsonFiles,
  readCanonicalJsonFile,
  validateOperationReference,
  writeCanonicalJsonFileAtomic,
  withCanonicalStoreLock,
} from './control-plane-schema.js';
import {
  type ZigrixPaths,
  resolveGoalLockPath,
  resolveGoalPath,
} from './paths.js';

import { type GoalControlBinding, validateGoalControlBinding } from './goal-controls.js';

export const GOAL_SCHEMA_VERSION = CONTROL_PLANE_SCHEMA_VERSION;
export const GOAL_STATUSES = ['open', 'paused', 'completed', 'cancelled', 'quarantined'] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];

export const GOAL_TASK_LIFECYCLES = [
  'pending',
  'grandfathered_open',
  'active_unmanaged',
  'active',
  'blocked',
  'terminal_pending_report',
  'terminal_reported',
  'failed',
  'completed',
  'cancelled',
  'migration_review_required',
] as const;
export type GoalTaskLifecycle = (typeof GOAL_TASK_LIFECYCLES)[number];
export type ExecutionPlanBinding = {
  executionPlanHash: string;
  executionPlanVersion: number;
  changedBy: OperationReference;
};


export type GoalTaskMembership = {
  taskId: string;
  lifecycle: GoalTaskLifecycle;
  requiredUnitIds: string[];
  addedBy: OperationReference;
  executionPlan?: ExecutionPlanBinding;

  addedAt: string;
};

/** Direction is always prerequisiteTaskId -> dependentTaskId. */
export type GoalDagEdge = {
  prerequisiteTaskId: string;
  dependentTaskId: string;
  addedBy: OperationReference;
  addedAt: string;
};

export type CoordinatorBinding = {
  coordinatorAgentId: string | null;
  bindingGeneration: number;
  changedBy: OperationReference;
  changedAt: string;
};

export type CompletionApproval = {
  approvalId: string;
  taskId: string;
  proposalOperationId: string;
  approvalOperationId: string;
  coordinatorAgentId: string;
  coordinatorBindingGeneration: number;
  goalRevision: number;
  verificationHash: string;
  executionPlanHash?: string;
  executionPlanVersion?: number;
  approvedBy?: OperationReference;
  decisionSnapshotHash?: string;

  approvedAt: string;
};

export type LegacyProvenanceReference = {
  taskId: string;
  sourcePath: string;
  sourceHash: string;
  legacyStatus: string;
  importedAt: string;
};

export type GoalRecord = {
  schemaVersion: typeof GOAL_SCHEMA_VERSION;
  kind: 'goal';
  goalId: string;
  revision: number;
  status: GoalStatus;
  taskMemberships: GoalTaskMembership[];
  dagEdges: GoalDagEdge[];
  coordinatorBinding: CoordinatorBinding;
  administratorBindingGeneration: number;
  approvals: CompletionApproval[];
  legacyProvenance: LegacyProvenanceReference[];
  controlState?: GoalControlBinding;
  createdAt: string;
  updatedAt: string;
};

function expectSha256(value: unknown, location: string): string {
  const digest = expectString(value, location);
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'must be a lowercase SHA-256 digest');
  }
  return digest;
}

function validateExecutionPlanBinding(value: unknown, location: string): ExecutionPlanBinding {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['executionPlanHash', 'executionPlanVersion', 'changedBy'], [], location);
  return {
    executionPlanHash: expectSha256(record.executionPlanHash, `${location}.executionPlanHash`),
    executionPlanVersion: expectSafeInteger(record.executionPlanVersion, `${location}.executionPlanVersion`, 1),
    changedBy: validateOperationReference(record.changedBy, `${location}.changedBy`),
  };
}

function validateTaskMembership(value: unknown, location: string): GoalTaskMembership {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    ['taskId', 'lifecycle', 'requiredUnitIds', 'addedBy', 'addedAt'],
    ['executionPlan'],
    location,
  );
  return {
    taskId: expectString(record.taskId, `${location}.taskId`),
    lifecycle: expectEnum(record.lifecycle, GOAL_TASK_LIFECYCLES, `${location}.lifecycle`),
    requiredUnitIds: expectStringArray(record.requiredUnitIds, `${location}.requiredUnitIds`, true),
    ...(record.executionPlan === undefined
      ? {}
      : { executionPlan: validateExecutionPlanBinding(record.executionPlan, `${location}.executionPlan`) }),

    addedBy: validateOperationReference(record.addedBy, `${location}.addedBy`),
    addedAt: expectIsoTimestamp(record.addedAt, `${location}.addedAt`),
  };
}

function validateDagEdge(value: unknown, location: string): GoalDagEdge {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['prerequisiteTaskId', 'dependentTaskId', 'addedBy', 'addedAt'], [], location);
  const prerequisiteTaskId = expectString(record.prerequisiteTaskId, `${location}.prerequisiteTaskId`);
  const dependentTaskId = expectString(record.dependentTaskId, `${location}.dependentTaskId`);
  if (prerequisiteTaskId === dependentTaskId) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'self-referential DAG edges are not allowed');
  }
  return {
    prerequisiteTaskId,
    dependentTaskId,
    addedBy: validateOperationReference(record.addedBy, `${location}.addedBy`),
    addedAt: expectIsoTimestamp(record.addedAt, `${location}.addedAt`),
  };
}

function validateCoordinatorBinding(value: unknown, location: string): CoordinatorBinding {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['coordinatorAgentId', 'bindingGeneration', 'changedBy', 'changedAt'], [], location);
  return {
    coordinatorAgentId: expectNullableString(record.coordinatorAgentId, `${location}.coordinatorAgentId`),
    bindingGeneration: expectSafeInteger(record.bindingGeneration, `${location}.bindingGeneration`),
    changedBy: validateOperationReference(record.changedBy, `${location}.changedBy`),
    changedAt: expectIsoTimestamp(record.changedAt, `${location}.changedAt`),
  };
}

function validateCompletionApproval(value: unknown, location: string): CompletionApproval {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'approvalId',
      'taskId',
      'proposalOperationId',
      'approvalOperationId',
      'coordinatorAgentId',
      'coordinatorBindingGeneration',
      'goalRevision',
      'verificationHash',
      'approvedAt',
    ],
    ['executionPlanHash', 'executionPlanVersion', 'approvedBy', 'decisionSnapshotHash'],
    location,
  );
  return {
    approvalId: expectString(record.approvalId, `${location}.approvalId`),
    taskId: expectString(record.taskId, `${location}.taskId`),
    proposalOperationId: expectString(record.proposalOperationId, `${location}.proposalOperationId`),
    approvalOperationId: expectString(record.approvalOperationId, `${location}.approvalOperationId`),
    coordinatorAgentId: expectString(record.coordinatorAgentId, `${location}.coordinatorAgentId`),
    coordinatorBindingGeneration: expectSafeInteger(
      record.coordinatorBindingGeneration,
      `${location}.coordinatorBindingGeneration`,
    ),
    goalRevision: expectSafeInteger(record.goalRevision, `${location}.goalRevision`),
    verificationHash: expectSha256(record.verificationHash, `${location}.verificationHash`),
    ...(record.executionPlanHash === undefined
      ? {}
      : { executionPlanHash: expectSha256(record.executionPlanHash, `${location}.executionPlanHash`) }),
    ...(record.executionPlanVersion === undefined
      ? {}
      : {
          executionPlanVersion: expectSafeInteger(
            record.executionPlanVersion,
            `${location}.executionPlanVersion`,
            1,
          ),
        }),
    ...(record.approvedBy === undefined
      ? {}
      : { approvedBy: validateOperationReference(record.approvedBy, `${location}.approvedBy`) }),
    ...(record.decisionSnapshotHash === undefined
      ? {}
      : { decisionSnapshotHash: expectSha256(record.decisionSnapshotHash, `${location}.decisionSnapshotHash`) }),
    approvedAt: expectIsoTimestamp(record.approvedAt, `${location}.approvedAt`),
  };
}

function validateLegacyProvenance(value: unknown, location: string): LegacyProvenanceReference {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['taskId', 'sourcePath', 'sourceHash', 'legacyStatus', 'importedAt'], [], location);
  const sourcePath = expectString(record.sourcePath, `${location}.sourcePath`);
  const sourceHash = expectString(record.sourceHash, `${location}.sourceHash`);
  if (
    sourcePath.includes('\\')
    || sourcePath.includes('\0')
    || sourcePath.startsWith('/')
    || /^[A-Za-z]:/.test(sourcePath)
    || sourcePath.split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.sourcePath`,
      'must be a normalized safe relative POSIX path',
    );
  }
  if (!/^[0-9a-f]{64}$/.test(sourceHash)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.sourceHash`,
      'must be a lowercase SHA-256 digest',
    );
  }
  return {
    taskId: expectString(record.taskId, `${location}.taskId`),
    sourcePath,
    sourceHash,
    legacyStatus: expectString(record.legacyStatus, `${location}.legacyStatus`),
    importedAt: expectIsoTimestamp(record.importedAt, `${location}.importedAt`),
  };
}

function ensureUnique(values: string[], location: string): void {
  if (new Set(values).size !== values.length) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'must not contain duplicates');
  }
}

function expectGoalOperation(
  operation: OperationReference,
  allowedOperations: readonly ControlPlaneOperation[],
  goalId: string,
  revision: number,
  occurredAt: string,
  updatedAt: string,
  location: string,
): void {
  if (!allowedOperations.includes(operation.allowedOperation)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.allowedOperation`,
      `expected one of ${allowedOperations.join(', ')}`,
    );
  }
  if (operation.actor.actorKind === 'adapter') {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.actor.actorKind`,
      `${operation.allowedOperation} cannot be authorized by an Adapter`,
    );
  }
  if (operation.goalId !== goalId) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.goalId`, 'must target this Goal');
  }
  if (
    (operation.allowedOperation === 'create_goal' && operation.expectedGoalRevision !== 0) ||
    (operation.allowedOperation !== 'create_goal' && operation.expectedGoalRevision >= revision)
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.expectedGoalRevision`,
      'must identify the Goal revision immediately preceding or containing the recorded operation',
    );
  }
  if (Date.parse(operation.submittedAt) > Date.parse(occurredAt) || Date.parse(occurredAt) > Date.parse(updatedAt)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      location,
      'operation submission and occurrence must not follow the Goal update',
    );
  }
}

function sameCanonicalValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function expectCurrentGoalAuthority(
  operation: OperationReference,
  current: GoalRecord,
  location: string,
): void {
  if (operation.allowedOperation === 'create_goal') {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.allowedOperation`,
      'create_goal provenance is only valid for records present at Goal creation',
    );
  }
  if (operation.actor.actorKind === 'coordinator') {
    if (
      current.coordinatorBinding.coordinatorAgentId === null ||
      operation.actor.principalId !== current.coordinatorBinding.coordinatorAgentId ||
      operation.actor.bindingGeneration !== current.coordinatorBinding.bindingGeneration
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.actor`,
        'Coordinator authority must match the Coordinator bound at the replaced Goal revision',
      );
    }
  } else if (
    operation.actor.actorKind === 'administrator' &&
    operation.actor.bindingGeneration !== current.administratorBindingGeneration
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.actor.bindingGeneration`,
      'Administrator authority must match the generation at the replaced Goal revision',
    );
  }
}

function ensureRecordsPreserved(
  previous: readonly unknown[],
  following: readonly unknown[],
  location: string,
): void {
  for (const item of previous) {
    if (!following.some((candidate) => sameCanonicalValue(candidate, item))) {
      throw new CanonicalSchemaError('invalid_canonical', location, 'existing records are immutable');
    }
  }
}

const GOAL_STATUS_TRANSITIONS: Record<GoalStatus, readonly GoalStatus[]> = {
  open: ['open', 'paused', 'completed', 'cancelled', 'quarantined'],
  paused: ['paused', 'open', 'cancelled', 'quarantined'],
  completed: ['completed'],
  cancelled: ['cancelled'],
  quarantined: ['quarantined'],
};

const GOAL_TASK_TRANSITIONS: Record<GoalTaskLifecycle, readonly GoalTaskLifecycle[]> = {
  pending: ['pending', 'active', 'blocked', 'cancelled'],
  grandfathered_open: [
    'grandfathered_open',
    'active_unmanaged',
    'active',
    'blocked',
    'failed',
    'migration_review_required',
    'cancelled',
  ],
  active_unmanaged: [
    'active_unmanaged',
    'active',
    'blocked',
    'terminal_pending_report',
    'failed',
    'migration_review_required',
    'cancelled',
  ],
  active: ['active', 'blocked', 'terminal_pending_report', 'failed', 'cancelled'],
  blocked: ['blocked', 'active', 'terminal_pending_report', 'failed', 'cancelled'],
  terminal_pending_report: [
    'terminal_pending_report',
    'terminal_reported',
    'failed',
    'migration_review_required',
    'cancelled',
  ],
  terminal_reported: ['terminal_reported', 'completed', 'failed', 'migration_review_required', 'cancelled'],
  completed: ['completed'],
  failed: ['failed', 'pending', 'active', 'cancelled'],
  cancelled: ['cancelled'],
  migration_review_required: ['migration_review_required', 'pending', 'active_unmanaged', 'active', 'cancelled'],
};

function validateGoalTransition(current: GoalRecord, next: GoalRecord, location: string): void {
  if (current.goalId !== next.goalId || current.createdAt !== next.createdAt) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'Goal identity and creation timestamp are immutable');
  }
  if (!GOAL_STATUS_TRANSITIONS[current.status].includes(next.status)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.status`,
      `cannot transition from ${current.status} to ${next.status}`,
    );
  }
  if (
    next.administratorBindingGeneration < current.administratorBindingGeneration ||
    next.coordinatorBinding.bindingGeneration < current.coordinatorBinding.bindingGeneration
  ) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'binding generations cannot regress');
  }
  if (next.administratorBindingGeneration > current.administratorBindingGeneration + 1) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.administratorBindingGeneration`,
      'must advance by at most one',
    );
  }
  if (next.coordinatorBinding.bindingGeneration === current.coordinatorBinding.bindingGeneration) {
    if (!sameCanonicalValue(current.coordinatorBinding, next.coordinatorBinding)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.coordinatorBinding`,
        'Coordinator binding provenance is immutable within a generation',
      );
    }
  } else {
    if (next.coordinatorBinding.bindingGeneration !== current.coordinatorBinding.bindingGeneration + 1) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.coordinatorBinding.bindingGeneration`,
        'must advance by exactly one',
      );
    }
    if (next.coordinatorBinding.changedBy.expectedGoalRevision !== current.revision) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.coordinatorBinding.changedBy.expectedGoalRevision`,
        'must match the replaced Goal revision',
      );
    }
    expectCurrentGoalAuthority(
      next.coordinatorBinding.changedBy,
      current,
      `${location}.coordinatorBinding.changedBy`,
    );
  }

  if (!sameCanonicalValue(current.controlState, next.controlState)) {
    const binding = next.controlState;
    if (binding === undefined
      || binding.version !== (current.controlState?.version ?? 0) + 1
      || binding.sha256 === current.controlState?.sha256
      || binding.changedBy.expectedGoalRevision !== current.revision) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.controlState`,
        'control snapshots must advance exactly one immutable version from the replaced Goal revision');
    }
    expectCurrentGoalAuthority(binding.changedBy, current, `${location}.controlState.changedBy`);
  }

  const currentMemberships = new Map(current.taskMemberships.map((membership) => [membership.taskId, membership]));
  for (const membership of next.taskMemberships) {
    const previous = currentMemberships.get(membership.taskId);
    if (previous !== undefined && !GOAL_TASK_TRANSITIONS[previous.lifecycle].includes(membership.lifecycle)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.taskMemberships`,
        `task ${membership.taskId} cannot transition from ${previous.lifecycle} to ${membership.lifecycle}`,
      );
    }
    if (previous === undefined) {
      if (membership.addedBy.expectedGoalRevision !== current.revision) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          `${location}.taskMemberships`,
          'new task provenance must target the replaced Goal revision',
        );
      }
      expectCurrentGoalAuthority(membership.addedBy, current, `${location}.taskMemberships`);
      if (
        membership.executionPlan !== undefined
        && !sameCanonicalValue(membership.executionPlan.changedBy, membership.addedBy)
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          `${location}.taskMemberships`,
          'an initial execution plan must use the task-addition operation as its provenance',
        );
      }
    } else if (previous.addedAt !== membership.addedAt || !sameCanonicalValue(previous.addedBy, membership.addedBy)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.taskMemberships`,
        'task membership provenance is immutable',
      );
    }
    if (previous !== undefined) {
      const requiredUnitsChanged = !sameCanonicalValue(
        [...previous.requiredUnitIds].sort(),
        [...membership.requiredUnitIds].sort(),
      );
      const planChanged = !sameCanonicalValue(previous.executionPlan, membership.executionPlan);
      if (!planChanged) {
        if (requiredUnitsChanged) {
          throw new CanonicalSchemaError(
            'invalid_canonical',
            `${location}.taskMemberships`,
            'requiredUnitIds are immutable without an explicit execution-plan change',
          );
        }
      } else {
        const priorPlan = previous.executionPlan;
        const followingPlan = membership.executionPlan;
        if (
          followingPlan === undefined
          || !['update_goal', 'reassign_runtime'].includes(followingPlan.changedBy.allowedOperation)
          || followingPlan.changedBy.expectedGoalRevision !== current.revision
          || (followingPlan.changedBy.actor.actorKind !== 'coordinator'
            && followingPlan.changedBy.actor.actorKind !== 'administrator')
          || followingPlan.executionPlanVersion !== (priorPlan?.executionPlanVersion ?? 0) + 1
          || followingPlan.executionPlanHash === priorPlan?.executionPlanHash
        ) {
          throw new CanonicalSchemaError(
            'invalid_canonical',
            `${location}.taskMemberships`,
            'execution-plan changes must advance version and hash with update_goal or reassign_runtime provenance targeting the replaced revision',
          );
        }
        expectCurrentGoalAuthority(
          followingPlan.changedBy,
          current,
          `${location}.taskMemberships.executionPlan.changedBy`,
        );
      }
    }
  }

  const edgeKey = (edge: GoalDagEdge) => `${edge.prerequisiteTaskId}\u0000${edge.dependentTaskId}`;
  const currentEdges = new Map(current.dagEdges.map((edge) => [edgeKey(edge), edge]));
  for (const edge of next.dagEdges) {
    const previous = currentEdges.get(edgeKey(edge));
    if (previous === undefined) {
      if (edge.addedBy.expectedGoalRevision !== current.revision) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          `${location}.dagEdges`,
          'new edge provenance must target the replaced Goal revision',
        );
      }
      expectCurrentGoalAuthority(edge.addedBy, current, `${location}.dagEdges`);
    } else if (previous.addedAt !== edge.addedAt || !sameCanonicalValue(previous.addedBy, edge.addedBy)) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.dagEdges`, 'DAG edge provenance is immutable');
    }
  }

  ensureRecordsPreserved(current.approvals, next.approvals, `${location}.approvals`);
  const newlyCompletedTaskIds = new Set(
    next.taskMemberships
      .filter((membership) => {
        const previous = currentMemberships.get(membership.taskId);
        return membership.lifecycle === 'completed'
          && (previous === undefined || previous.lifecycle !== 'completed');
      })
      .map((membership) => membership.taskId),
  );
  const existingApprovalIds = new Set(current.approvals.map((approval) => approval.approvalId));
  const newApprovals = next.approvals.filter((approval) => !existingApprovalIds.has(approval.approvalId));
  if (newApprovals.length !== newlyCompletedTaskIds.size) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.approvals`,
      'each newly completed task requires exactly one new approval and approvals cannot be inserted otherwise',
    );
  }
  for (const taskId of newlyCompletedTaskIds) {
    const approvals = newApprovals.filter((approval) => approval.taskId === taskId);
    const membership = next.taskMemberships.find((candidate) => candidate.taskId === taskId);
    const approval = approvals[0];
    if (
      approvals.length !== 1
      || approval === undefined
      || membership?.executionPlan === undefined
      || !sameCanonicalValue(currentMemberships.get(taskId)?.executionPlan, membership.executionPlan)
      || current.coordinatorBinding.coordinatorAgentId === null
      || approval.goalRevision !== current.revision
      || approval.coordinatorAgentId !== current.coordinatorBinding.coordinatorAgentId
      || approval.coordinatorBindingGeneration !== current.coordinatorBinding.bindingGeneration
      || approval.executionPlanHash !== membership.executionPlan.executionPlanHash
      || approval.executionPlanVersion !== membership.executionPlan.executionPlanVersion
      || approval.decisionSnapshotHash === undefined
      || approval.approvedBy === undefined
      || approval.approvedBy.actor.actorKind !== 'coordinator'
      || (approval.approvedBy.allowedOperation !== 'approve_completion'
        && approval.approvedBy.allowedOperation !== 'adopt_legacy_task')
      || approval.approvedBy.operationId !== approval.approvalOperationId
      || approval.approvedBy.expectedGoalRevision !== current.revision
      || approval.approvedBy.submittedAt !== approval.approvedAt
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.approvals`,
        'completion approval must bind the completing operation, current revision, plan, verification, and Coordinator generation',
      );
    }
    expectCurrentGoalAuthority(approval.approvedBy, current, `${location}.approvals.approvedBy`);
  }
  if (newApprovals.some((approval) => !newlyCompletedTaskIds.has(approval.taskId))) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.approvals`,
      'orphan completion approvals are not permitted',
    );
  }
  ensureRecordsPreserved(
    current.legacyProvenance,
    next.legacyProvenance,
    `${location}.legacyProvenance`,
  );
  for (const membership of current.taskMemberships) {
    if (
      !next.taskMemberships.some((candidate) => candidate.taskId === membership.taskId)
      && membership.lifecycle !== 'pending'
      && membership.lifecycle !== 'grandfathered_open'
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.taskMemberships`,
        `only pending task membership ${membership.taskId} can be removed`,
      );
    }
  }

  const detachablePrerequisiteLifecycles = new Set<GoalTaskLifecycle>([
    'pending',
    'grandfathered_open',
    'completed',
    'failed',
    'cancelled',
    'migration_review_required',
  ]);
  for (const edge of current.dagEdges) {
    if (next.dagEdges.some((candidate) => edgeKey(candidate) === edgeKey(edge))) continue;
    const prerequisite = currentMemberships.get(edge.prerequisiteTaskId);
    const dependent = currentMemberships.get(edge.dependentTaskId);
    if (
      prerequisite === undefined
      || dependent === undefined
      || !detachablePrerequisiteLifecycles.has(prerequisite.lifecycle)
      || (dependent.lifecycle !== 'pending' && dependent.lifecycle !== 'grandfathered_open')
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.dagEdges`,
        'an edge cannot be detached from an active prerequisite or live dependent',
      );
    }
  }
  for (const edge of next.dagEdges) {
    if (currentEdges.has(edgeKey(edge))) continue;
    const endpoints = [edge.prerequisiteTaskId, edge.dependentTaskId].map((taskId) =>
      next.taskMemberships.find((membership) => membership.taskId === taskId));
    if (endpoints.some((membership) =>
      membership?.lifecycle !== 'pending' && membership?.lifecycle !== 'grandfathered_open')) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.dagEdges`,
        'active or terminal task topology cannot be added',
      );
    }
  }
  if (Date.parse(next.updatedAt) < Date.parse(current.updatedAt)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.updatedAt`, 'cannot regress');
  }
}
export function validateGoalRecordTransition(current: GoalRecord, next: GoalRecord, location = 'goal'): void {
  validateGoalTransition(current, next, location);
}

export function validateGoalDag(
  memberships: readonly GoalTaskMembership[],
  edges: readonly GoalDagEdge[],
  location = 'goal.dagEdges',
): void {
  const taskIds = new Set(memberships.map((membership) => membership.taskId));
  const edgeKeys: string[] = [];
  const indegree = new Map<string, number>([...taskIds].map((taskId) => [taskId, 0]));
  const dependents = new Map<string, string[]>();

  for (const edge of edges) {
    if (edge.prerequisiteTaskId === edge.dependentTaskId) {
      throw new CanonicalSchemaError('invalid_canonical', location, 'self-referential DAG edges are not allowed');
    }
    if (!taskIds.has(edge.prerequisiteTaskId) || !taskIds.has(edge.dependentTaskId)) {
      throw new CanonicalSchemaError('invalid_canonical', location, 'every DAG endpoint must be a Goal task member');
    }
    edgeKeys.push(`${edge.prerequisiteTaskId}\u0000${edge.dependentTaskId}`);
    indegree.set(edge.dependentTaskId, (indegree.get(edge.dependentTaskId) ?? 0) + 1);
    const current = dependents.get(edge.prerequisiteTaskId) ?? [];
    current.push(edge.dependentTaskId);
    dependents.set(edge.prerequisiteTaskId, current);
  }
  ensureUnique(edgeKeys, location);

  const ready = [...indegree.entries()].filter(([, degree]) => degree === 0).map(([taskId]) => taskId);
  let visited = 0;
  while (ready.length > 0) {
    const taskId = ready.pop() as string;
    visited += 1;
    for (const dependent of dependents.get(taskId) ?? []) {
      const nextDegree = (indegree.get(dependent) as number) - 1;
      indegree.set(dependent, nextDegree);
      if (nextDegree === 0) ready.push(dependent);
    }
  }
  if (visited !== taskIds.size) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'DAG contains a cycle');
  }
}

export function validateGoalRecord(value: unknown, location = 'goal'): GoalRecord {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'schemaVersion',
      'kind',
      'goalId',
      'revision',
      'status',
      'taskMemberships',
      'dagEdges',
      'coordinatorBinding',
      'administratorBindingGeneration',
      'approvals',
      'legacyProvenance',
      'createdAt',
      'updatedAt',
    ],
    ['controlState'],
    location,
  );
  if (record.kind !== 'goal' || record.schemaVersion !== GOAL_SCHEMA_VERSION) {
    throw new CanonicalSchemaError('unknown_schema', location, 'expected goal schema version 1');
  }
  if (!Array.isArray(record.taskMemberships)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.taskMemberships`, 'expected an array');
  }
  if (!Array.isArray(record.dagEdges)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.dagEdges`, 'expected an array');
  }
  if (!Array.isArray(record.approvals)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.approvals`, 'expected an array');
  }
  if (!Array.isArray(record.legacyProvenance)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.legacyProvenance`, 'expected an array');
  }

  const goalId = expectString(record.goalId, `${location}.goalId`);
  const revision = expectSafeInteger(record.revision, `${location}.revision`);
  const administratorBindingGeneration = expectSafeInteger(
    record.administratorBindingGeneration,
    `${location}.administratorBindingGeneration`,
  );
  const taskMemberships = record.taskMemberships.map((item, index) =>
    validateTaskMembership(item, `${location}.taskMemberships[${index}]`),
  );
  const dagEdges = record.dagEdges.map((item, index) => validateDagEdge(item, `${location}.dagEdges[${index}]`));
  const approvals = record.approvals.map((item, index) =>
    validateCompletionApproval(item, `${location}.approvals[${index}]`),
  );
  const legacyProvenance = record.legacyProvenance.map((item, index) =>
    validateLegacyProvenance(item, `${location}.legacyProvenance[${index}]`),
  );

  ensureUnique(taskMemberships.map((membership) => membership.taskId), `${location}.taskMemberships`);
  ensureUnique(approvals.map((approval) => approval.approvalId), `${location}.approvals`);
  ensureUnique(
    legacyProvenance.map((provenance) => provenance.taskId),
    `${location}.legacyProvenance`,
  );
  validateGoalDag(taskMemberships, dagEdges, `${location}.dagEdges`);

  for (let index = 0; index < taskMemberships.length; index += 1) {
    const membership = taskMemberships[index] as GoalTaskMembership;
    expectGoalOperation(
      membership.addedBy,
      ['create_goal', 'add_task', 'adopt_legacy_task'],
      goalId,
      revision,
      membership.addedAt,
      expectIsoTimestamp(record.updatedAt, `${location}.updatedAt`),
      `${location}.taskMemberships[${index}].addedBy`,
    );
    if (membership.executionPlan !== undefined) {
      expectGoalOperation(
        membership.executionPlan.changedBy,
        ['create_goal', 'add_task', 'adopt_legacy_task', 'update_goal', 'reassign_runtime'],
        goalId,
        revision,
        expectIsoTimestamp(record.updatedAt, `${location}.updatedAt`),
        expectIsoTimestamp(record.updatedAt, `${location}.updatedAt`),
        `${location}.taskMemberships[${index}].executionPlan.changedBy`,
      );
    }
  }
  for (let index = 0; index < dagEdges.length; index += 1) {
    const edge = dagEdges[index] as GoalDagEdge;
    expectGoalOperation(
      edge.addedBy,
      ['create_goal', 'add_edge'],
      goalId,
      revision,
      edge.addedAt,
      expectIsoTimestamp(record.updatedAt, `${location}.updatedAt`),
      `${location}.dagEdges[${index}].addedBy`,
    );
  }
  for (const approval of approvals) {
    if (!taskMemberships.some((membership) => membership.taskId === approval.taskId)) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.approvals`, 'approval task must be a Goal member');
    }
    if (approval.goalRevision > revision) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.approvals`,
        'approval cannot reference a future Goal revision',
      );
    }
    const planFields = [
      approval.executionPlanHash,
      approval.executionPlanVersion,
      approval.approvedBy,
      approval.decisionSnapshotHash,
    ];
    if (planFields.some((field) => field !== undefined) && planFields.some((field) => field === undefined)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.approvals`,
        'plan-bound approval fields must be supplied together',
      );
    }
    if (approval.approvedBy !== undefined) {
      expectGoalOperation(
        approval.approvedBy,
        ['approve_completion', 'adopt_legacy_task'],
        goalId,
        revision,
        approval.approvedAt,
        expectIsoTimestamp(record.updatedAt, `${location}.updatedAt`),
        `${location}.approvals.approvedBy`,
      );
      if (
        approval.approvedBy.actor.actorKind !== 'coordinator'
        || approval.approvedBy.actor.principalId !== approval.coordinatorAgentId
        || approval.approvedBy.actor.bindingGeneration !== approval.coordinatorBindingGeneration
        || approval.approvedBy.operationId !== approval.approvalOperationId
        || approval.approvedBy.expectedGoalRevision !== approval.goalRevision
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          `${location}.approvals.approvedBy`,
          'must match the approving Coordinator, operation, generation, and Goal revision',
        );
      }
      const membership = taskMemberships.find((candidate) => candidate.taskId === approval.taskId);
      if (
        membership?.executionPlan === undefined
        || approval.executionPlanHash !== membership.executionPlan.executionPlanHash
        || approval.executionPlanVersion !== membership.executionPlan.executionPlanVersion
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          `${location}.approvals`,
          'plan-bound approval must match the task membership execution plan',
        );
      }
    }
  }
  for (const provenance of legacyProvenance) {
    if (!taskMemberships.some((membership) => membership.taskId === provenance.taskId)) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.legacyProvenance`, 'provenance task must be a Goal member');
    }
  }

  const coordinatorBinding = validateCoordinatorBinding(record.coordinatorBinding, `${location}.coordinatorBinding`);
  const coordinatorOperations: readonly ControlPlaneOperation[] =
    coordinatorBinding.coordinatorAgentId === null
      ? ['create_goal', 'revoke_coordinator']
      : ['create_goal', 'bind_coordinator'];
  expectGoalOperation(
    coordinatorBinding.changedBy,
    coordinatorOperations,
    goalId,
    revision,
    coordinatorBinding.changedAt,
    expectIsoTimestamp(record.updatedAt, `${location}.updatedAt`),
    `${location}.coordinatorBinding.changedBy`,
  );
  if (
    coordinatorBinding.changedBy.allowedOperation !== 'create_goal' &&
    coordinatorBinding.changedBy.actor.actorKind !== 'administrator'
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.coordinatorBinding.changedBy.actor.actorKind`,
      'Coordinator binding changes require Administrator authority',
    );
  }
  const controlState = record.controlState === undefined
    ? undefined : validateGoalControlBinding(record.controlState, `${location}.controlState`);
  if (controlState !== undefined) {
    expectGoalOperation(controlState.changedBy,
      ['update_goal', 'resolve_gate', 'pause', 'resume', 'reassign_runtime'],
      goalId, revision, expectIsoTimestamp(record.updatedAt, `${location}.updatedAt`),
      expectIsoTimestamp(record.updatedAt, `${location}.updatedAt`), `${location}.controlState.changedBy`);
    if (controlState.changedBy.ingressSeq === null
      || !['administrator', 'coordinator'].includes(controlState.changedBy.actor.actorKind)) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.controlState`,
        'control state requires durable Administrator or Coordinator provenance');
    }
  }
  const authorityReferences = [
    ...(controlState === undefined ? [] : [controlState.changedBy]),
    ...taskMemberships.map((membership) => membership.addedBy),
    ...dagEdges.map((edge) => edge.addedBy),
    coordinatorBinding.changedBy,
  ];
  for (const operation of authorityReferences) {
    const maximumBindingGeneration =
      operation.actor.actorKind === 'coordinator'
        ? coordinatorBinding.bindingGeneration
        : operation.actor.actorKind === 'administrator'
          ? administratorBindingGeneration
          : null;
    if (
      maximumBindingGeneration !== null &&
      operation.actor.bindingGeneration > maximumBindingGeneration
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        location,
        'nested operation references cannot use a future actor binding generation',
      );
    }
  }
  if (
    approvals.some(
      (approval) => approval.coordinatorBindingGeneration > coordinatorBinding.bindingGeneration,
    )
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.approvals`,
      'approval cannot reference a future Coordinator binding generation',
    );
  }
  const createdAt = expectIsoTimestamp(record.createdAt, `${location}.createdAt`);
  const updatedAt = expectIsoTimestamp(record.updatedAt, `${location}.updatedAt`);
  if (Date.parse(updatedAt) < Date.parse(createdAt)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.updatedAt`, 'must not precede createdAt');
  }

  return {
    schemaVersion: GOAL_SCHEMA_VERSION,
    kind: 'goal',
    goalId,
    revision,
    status: expectEnum(record.status, GOAL_STATUSES, `${location}.status`),
    taskMemberships,
    dagEdges,
    coordinatorBinding,
    administratorBindingGeneration,
    approvals,
    legacyProvenance,
    ...(controlState === undefined ? {} : { controlState }),
    createdAt,
    updatedAt,
  };
}

export function isGoalRecord(value: unknown): value is GoalRecord {
  try {
    validateGoalRecord(value);
    return true;
  } catch {
    return false;
  }
}
export function validateGoalRecordInitialState(
  value: unknown,
  creation: OperationReference,
  location = 'goal',
): GoalRecord {
  const goal = validateGoalRecord(value, location);
  const expectedReference = JSON.stringify(validateOperationReference(creation, `${location}.creation`));
  const assertCreationReference = (reference: OperationReference, referenceLocation: string): void => {
    if (JSON.stringify(reference) !== expectedReference) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        referenceLocation,
        'must equal the authenticated durable create_goal operation reference',
      );
    }
  };
  if (
    creation.allowedOperation !== 'create_goal'
    || creation.goalId !== goal.goalId
    || creation.expectedGoalRevision !== 0
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      location,
      'initial Goal authority must be a revision-zero create_goal operation for this Goal',
    );
  }
  if (
    goal.revision !== 0
    || goal.status !== 'open'
    || goal.approvals.length !== 0
    || goal.legacyProvenance.length !== 0
    || goal.controlState !== undefined
    || goal.taskMemberships.some((membership) => membership.lifecycle !== 'pending')
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      location,
      'initial Goals must be open revision-zero records with only pending tasks and no approval or completion history',
    );
  }
  if (goal.createdAt !== goal.updatedAt) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.updatedAt`,
      'initial Goal creation and update timestamps must match',
    );
  }
  assertCreationReference(goal.coordinatorBinding.changedBy, `${location}.coordinatorBinding.changedBy`);
  if (
    (goal.coordinatorBinding.coordinatorAgentId === null
      && goal.coordinatorBinding.bindingGeneration !== 0)
    || (goal.coordinatorBinding.coordinatorAgentId !== null
      && goal.coordinatorBinding.bindingGeneration === 0)
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.coordinatorBinding`,
      'initial Coordinator binding generation must be zero exactly when no Coordinator is bound',
    );
  }
  if (goal.coordinatorBinding.changedAt !== goal.createdAt) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.coordinatorBinding.changedAt`,
      'initial Coordinator binding must be established at Goal creation',
    );
  }
  for (let index = 0; index < goal.taskMemberships.length; index += 1) {
    const membership = goal.taskMemberships[index] as GoalTaskMembership;
    assertCreationReference(membership.addedBy, `${location}.taskMemberships[${index}].addedBy`);
    if (membership.addedAt !== goal.createdAt) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.taskMemberships[${index}].addedAt`,
        'initial task membership must be established at Goal creation',
      );
    }
    if (membership.executionPlan !== undefined) {
      assertCreationReference(
        membership.executionPlan.changedBy,
        `${location}.taskMemberships[${index}].executionPlan.changedBy`,
      );
    }
  }
  for (let index = 0; index < goal.dagEdges.length; index += 1) {
    const edge = goal.dagEdges[index] as GoalDagEdge;
    assertCreationReference(edge.addedBy, `${location}.dagEdges[${index}].addedBy`);
    if (edge.addedAt !== goal.createdAt) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.dagEdges[${index}].addedAt`,
        'initial DAG edges must be established at Goal creation',
      );
    }
  }
  return goal;
}
export function stampGoalRecordInitialState(
  value: unknown,
  creation: OperationReference,
  location = 'goal',
): GoalRecord {
  const durableCreation = validateOperationReference(creation, `${location}.creation`);
  if (durableCreation.ingressSeq === null) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.creation.ingressSeq`,
      'durable Goal creation authority requires an assigned ingress sequence',
    );
  }
  const placeholder: OperationReference = {
    ...durableCreation,
    ingressSeq: null,
  };
  const input = validateGoalRecordInitialState(value, placeholder, location);
  const stamped: GoalRecord = {
    ...input,
    taskMemberships: input.taskMemberships.map((membership) => ({
      ...membership,
      addedBy: durableCreation,
      ...(membership.executionPlan === undefined
        ? {}
        : {
            executionPlan: {
              ...membership.executionPlan,
              changedBy: durableCreation,
            },
          }),
    })),
    dagEdges: input.dagEdges.map((edge) => ({
      ...edge,
      addedBy: durableCreation,
    })),
    coordinatorBinding: {
      ...input.coordinatorBinding,
      changedBy: durableCreation,
    },
  };
  return validateGoalRecordInitialState(stamped, durableCreation, location);
}

export function readGoalRecord(paths: ZigrixPaths, goalId: string): GoalRecord | null {
  const filePath = resolveGoalPath(paths, goalId);
  const goal = readCanonicalJsonFile(filePath, validateGoalRecord);
  if (goal !== null && goal.goalId !== goalId) {
    throw new CanonicalSchemaError('invalid_canonical', `${filePath}.goalId`, 'does not match the requested Goal identity');
  }
  return goal;
}

/**
 * Imports a revision-zero Goal at an explicit migration boundary.
 *
 * Runtime creation must enter through MutationCoordinator and EventSequencer;
 * this function does not provide general mutation authority.
 */
export function bootstrapGoalRecordForMigration(paths: ZigrixPaths, goal: GoalRecord): string {
  const validated = validateGoalRecord(goal);
  const filePath = resolveGoalPath(paths, validated.goalId);
  if (
    validated.revision !== 0
    || validated.status !== 'open'
    || validated.approvals.length > 0
    || validated.taskMemberships.length > 0
    || validated.dagEdges.length > 0
    || validated.legacyProvenance.length > 0
    || validated.controlState !== undefined
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      filePath,
      'bootstrap Goals must be open, empty revision-zero records without tasks, edges, approvals, or legacy provenance',
    );
  }
  return withCanonicalStoreLock(resolveGoalLockPath(paths, validated.goalId), () => {
    if (readCanonicalJsonFile(filePath, validateGoalRecord) !== null) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${filePath}.revision`,
        'bootstrap Goal already exists',
      );
    }
    writeCanonicalJsonFileAtomic(filePath, validated, validateGoalRecord);
    return filePath;
  });
}

/**
 * Test-fixture compatibility only. Production callers must use the explicit
 * migration import or canonical MutationCoordinator creation.
 */
export function bootstrapGoalRecord(paths: ZigrixPaths, goal: GoalRecord): string {
  if (process.env.NODE_ENV !== 'test') {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      resolveGoalPath(paths, goal.goalId),
      'revision-zero bootstrap is migration-only; runtime creation requires canonical sequencing',
    );
  }
  return bootstrapGoalRecordForMigration(paths, goal);
}

export function listGoalRecords(paths: ZigrixPaths): GoalRecord[] {
  return listCanonicalJsonFiles(paths.goalsDir, validateGoalRecord).map(({ filePath, record }) => {
    if (resolveGoalPath(paths, record.goalId) !== filePath) {
      throw new CanonicalSchemaError('invalid_canonical', `${filePath}.goalId`, 'stored Goal identity does not match its path');
    }
    return record;
  });
}
