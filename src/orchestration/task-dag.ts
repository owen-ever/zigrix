import {
  CanonicalSchemaError,
  type ActorContext,
  type ControlPlaneOperation,
  type OperationReference,
  expectExactKeys,
  expectRecord,
  expectSafeInteger,
  expectString,
  expectStringArray,
} from '../state/control-plane-schema.js';
import {
  GOAL_TASK_LIFECYCLES,
  type GoalDagEdge,
  type GoalRecord,
  type GoalTaskLifecycle,
  type GoalTaskMembership,
  validateGoalDag,
  validateGoalRecord,
} from '../state/goals.js';
import type {
  DurableMutationIntent,
  MutationPlan,
  MutationPlanner,
} from '../state/mutation-coordinator.js';

export const TASK_DISPATCHABLE_LIFECYCLES = ['pending', 'grandfathered_open'] as const satisfies readonly GoalTaskLifecycle[];
export const TASK_TOPOLOGY_MUTABLE_LIFECYCLES = TASK_DISPATCHABLE_LIFECYCLES;
export const TASK_NEW_MEMBERSHIP_LIFECYCLE = 'pending' as const satisfies GoalTaskLifecycle;
export const TASK_EDGE_DETACHABLE_PREREQUISITE_LIFECYCLES = [
  ...TASK_TOPOLOGY_MUTABLE_LIFECYCLES,
  'completed',
  'failed',
  'cancelled',
  'migration_review_required',
] as const satisfies readonly GoalTaskLifecycle[];

export type TaskReadinessBlockerReason =
  | 'goal_not_open'
  | 'pause_not_clear'
  | 'task_lifecycle_not_dispatchable'
  | 'predecessor_pending'
  | 'predecessor_failed'
  | 'predecessor_cancelled'
  | 'predecessor_migration_review_required'
  | 'predecessor_completion_unapproved'
  | 'decision_gate_unresolved'
  | 'worktree_not_ready'
  | 'execution_unit_dependency_unsatisfied';

export type TaskReadinessBlocker = Readonly<{
  reason: TaskReadinessBlockerReason;
  subjectId: string;
}>;

export type TaskReadiness = Readonly<{
  taskId: string;
  dispatchReady: boolean;
  blockers: readonly TaskReadinessBlocker[];
}>;

export type TaskReadinessContext = Readonly<{
  goal: Readonly<GoalRecord>;
  taskId: string;
  readyExecutionUnitId?: string;
  pauseClear: boolean;
  declaredDecisionGateIds: readonly string[];
  resolvedDecisionGateIds: readonly string[];
  requiredWorktreeIds: readonly string[];
  readyWorktreeIds: readonly string[];
  requiredExecutionUnitDependencyIds: readonly string[];
  satisfiedExecutionUnitDependencyIds: readonly string[];
}>;

export class TaskDagMutationDenied extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'TaskDagMutationDenied';
  }
}

function uniqueStrings(values: readonly string[], location: string): void {
  if (values.some((value) => typeof value !== 'string' || value.length === 0)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'expected non-empty strings');
  }
  if (new Set(values).size !== values.length) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'must not contain duplicates');
  }
}

export function validateTaskDag(value: unknown, location = 'goal'): GoalRecord {
  const goal = validateGoalRecord(value, location);
  validateGoalDag(goal.taskMemberships, goal.dagEdges, `${location}.dagEdges`);
  return goal;
}

function validateReadinessContext(context: TaskReadinessContext): GoalRecord {
  const goal = validateTaskDag(context.goal);
  expectString(context.taskId, 'taskReadiness.taskId');
  if (typeof context.pauseClear !== 'boolean') {
    throw new CanonicalSchemaError('invalid_canonical', 'taskReadiness.pauseClear', 'expected a boolean');
  }
  const lists: Array<[readonly string[], string]> = [
    [context.declaredDecisionGateIds, 'taskReadiness.declaredDecisionGateIds'],
    [context.resolvedDecisionGateIds, 'taskReadiness.resolvedDecisionGateIds'],
    [context.requiredWorktreeIds, 'taskReadiness.requiredWorktreeIds'],
    [context.readyWorktreeIds, 'taskReadiness.readyWorktreeIds'],
    [context.requiredExecutionUnitDependencyIds, 'taskReadiness.requiredExecutionUnitDependencyIds'],
    [context.satisfiedExecutionUnitDependencyIds, 'taskReadiness.satisfiedExecutionUnitDependencyIds'],
  ];
  for (const [values, location] of lists) {
    if (!Array.isArray(values)) {
      throw new CanonicalSchemaError('invalid_canonical', location, 'expected an array');
    }
    uniqueStrings(values, location);
  }
  return goal;
}

function hasCoordinatorApproval(goal: GoalRecord, taskId: string): boolean {
  const membership = goal.taskMemberships.find((candidate) => candidate.taskId === taskId);
  if (membership?.lifecycle !== 'completed') return false;
  return goal.approvals.some((approval) =>
    approval.taskId === taskId
    && approval.approvedBy?.actor.actorKind === 'coordinator'
    && approval.approvedBy.actor.principalId === approval.coordinatorAgentId
    && approval.approvedBy.actor.bindingGeneration === approval.coordinatorBindingGeneration
    && approval.approvalOperationId === approval.approvedBy.operationId);
}

/**
 * Legacy read/display projection. It accepts projected lists and MUST NOT be used as dispatch
 * authority; canonical scheduling derives these values through CanonicalDispatchFacts.
 */
export function recomputeTaskReadiness(context: TaskReadinessContext): TaskReadiness {
  const goal = validateReadinessContext(context);
  const membership = goal.taskMemberships.find((candidate) => candidate.taskId === context.taskId);
  if (membership === undefined) {
    throw new CanonicalSchemaError('invalid_canonical', 'taskReadiness.taskId', 'must identify a Goal task member');
  }

  const blockers: TaskReadinessBlocker[] = [];
  if (goal.status !== 'open') blockers.push({ reason: 'goal_not_open', subjectId: goal.goalId });
  if (!context.pauseClear) blockers.push({ reason: 'pause_not_clear', subjectId: goal.goalId });
  const activeTaskHasReadyUnit = membership.lifecycle === 'active'
    && context.readyExecutionUnitId !== undefined
    && membership.requiredUnitIds.includes(context.readyExecutionUnitId);
  if (!activeTaskHasReadyUnit
    && !TASK_DISPATCHABLE_LIFECYCLES.includes(membership.lifecycle as (typeof TASK_DISPATCHABLE_LIFECYCLES)[number])) {
    blockers.push({ reason: 'task_lifecycle_not_dispatchable', subjectId: membership.taskId });
  }

  const predecessors = goal.dagEdges
    .filter((edge) => edge.dependentTaskId === context.taskId)
    .map((edge) => edge.prerequisiteTaskId)
    .sort();
  for (const predecessorId of predecessors) {
    const predecessor = goal.taskMemberships.find((candidate) => candidate.taskId === predecessorId) as GoalTaskMembership;
    if (predecessor.lifecycle === 'failed') {
      blockers.push({ reason: 'predecessor_failed', subjectId: predecessorId });
    } else if (predecessor.lifecycle === 'cancelled') {
      blockers.push({ reason: 'predecessor_cancelled', subjectId: predecessorId });
    } else if (predecessor.lifecycle === 'migration_review_required') {
      blockers.push({ reason: 'predecessor_migration_review_required', subjectId: predecessorId });
    } else if (predecessor.lifecycle === 'completed' && !hasCoordinatorApproval(goal, predecessorId)) {
      blockers.push({ reason: 'predecessor_completion_unapproved', subjectId: predecessorId });
    } else if (predecessor.lifecycle !== 'completed') {
      blockers.push({ reason: 'predecessor_pending', subjectId: predecessorId });
    }
  }

  const resolvedGates = new Set(context.resolvedDecisionGateIds);
  for (const gateId of [...context.declaredDecisionGateIds].sort()) {
    if (!resolvedGates.has(gateId)) blockers.push({ reason: 'decision_gate_unresolved', subjectId: gateId });
  }
  const readyWorktrees = new Set(context.readyWorktreeIds);
  for (const worktreeId of [...context.requiredWorktreeIds].sort()) {
    if (!readyWorktrees.has(worktreeId)) blockers.push({ reason: 'worktree_not_ready', subjectId: worktreeId });
  }
  const satisfiedUnits = new Set(context.satisfiedExecutionUnitDependencyIds);
  for (const unitId of [...context.requiredExecutionUnitDependencyIds].sort()) {
    if (!satisfiedUnits.has(unitId)) {
      blockers.push({ reason: 'execution_unit_dependency_unsatisfied', subjectId: unitId });
    }
  }

  return Object.freeze({
    taskId: context.taskId,
    dispatchReady: blockers.length === 0,
    blockers: Object.freeze(blockers.map((blocker) => Object.freeze(blocker))),
  });
}

function edgeKey(edge: Pick<GoalDagEdge, 'prerequisiteTaskId' | 'dependentTaskId'>): string {
  return `${edge.prerequisiteTaskId}\u0000${edge.dependentTaskId}`;
}
function sameCanonicalValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function assertTopologyEnvelopePreserved(current: Readonly<GoalRecord>, planned: Readonly<GoalRecord>): void {
  const preservedFields: readonly (keyof GoalRecord)[] = [
    'schemaVersion',
    'kind',
    'goalId',
    'status',
    'coordinatorBinding',
    'administratorBindingGeneration',
    'approvals',
    'legacyProvenance',
    'createdAt',
  ];
  for (const field of preservedFields) {
    if (!sameCanonicalValue(current[field], planned[field])) {
      throw new TaskDagMutationDenied(
        'operation_mismatch',
        `Topology mutation cannot change unrelated Goal field ${field}`,
      );
    }
  }
  if (planned.revision !== current.revision + 1) {
    throw new TaskDagMutationDenied('revision_conflict', 'Topology mutation must advance the Goal revision exactly once');
  }
  if (Date.parse(planned.updatedAt) < Date.parse(current.updatedAt)) {
    throw new TaskDagMutationDenied('revision_conflict', 'Topology mutation timestamp cannot regress');
  }
}

function assertExactSequence<T>(
  observed: readonly T[],
  expected: readonly T[],
  location: 'task memberships' | 'DAG edges',
): void {
  if (!sameCanonicalValue(observed, expected)) {
    throw new TaskDagMutationDenied(
      'operation_mismatch',
      `Topology mutation must preserve unrelated ${location} byte-for-byte and in order`,
    );
  }
}

export function addTaskToDag(goal: GoalRecord, membership: GoalTaskMembership): GoalRecord {
  if (goal.taskMemberships.some((candidate) => candidate.taskId === membership.taskId)) {
    throw new TaskDagMutationDenied('task_already_member', `Task ${membership.taskId} is already a Goal member`);
  }
  return { ...goal, taskMemberships: [...goal.taskMemberships, membership] };
}

export function removeTaskFromDag(goal: GoalRecord, taskId: string): GoalRecord {
  const membership = goal.taskMemberships.find((candidate) => candidate.taskId === taskId);
  if (membership === undefined) throw new TaskDagMutationDenied('task_not_found', `Task ${taskId} is not a Goal member`);
  if (!TASK_TOPOLOGY_MUTABLE_LIFECYCLES.includes(membership.lifecycle as (typeof TASK_TOPOLOGY_MUTABLE_LIFECYCLES)[number])) {
    throw new TaskDagMutationDenied('task_topology_active', `Task ${taskId} has live or terminal authority`);
  }
  if (goal.approvals.some((approval) => approval.taskId === taskId)) {
    throw new TaskDagMutationDenied('task_topology_authorized', `Task ${taskId} has completion authority`);
  }
  let next = goal;
  for (const edge of goal.dagEdges.filter((candidate) =>
    candidate.prerequisiteTaskId === taskId || candidate.dependentTaskId === taskId)) {
    next = removeEdgeFromDag(next, edge.prerequisiteTaskId, edge.dependentTaskId);
  }
  return {
    ...next,
    taskMemberships: next.taskMemberships.filter((candidate) => candidate.taskId !== taskId),
  };
}

export function addEdgeToDag(goal: GoalRecord, edge: GoalDagEdge): GoalRecord {
  const endpoints = [edge.prerequisiteTaskId, edge.dependentTaskId].map((taskId) =>
    goal.taskMemberships.find((membership) => membership.taskId === taskId));
  if (endpoints.some((membership) => membership === undefined)) {
    throw new TaskDagMutationDenied('edge_cross_membership', 'Every edge endpoint must be a Goal task member');
  }
  if (endpoints.some((membership) =>
    !TASK_TOPOLOGY_MUTABLE_LIFECYCLES.includes(membership!.lifecycle as (typeof TASK_TOPOLOGY_MUTABLE_LIFECYCLES)[number]))) {
    throw new TaskDagMutationDenied('task_topology_active', 'Cannot mutate topology for an active or terminal task');
  }
  const next = { ...goal, dagEdges: [...goal.dagEdges, edge] };
  validateGoalDag(next.taskMemberships, next.dagEdges);
  return next;
}

export function removeEdgeFromDag(
  goal: GoalRecord,
  prerequisiteTaskId: string,
  dependentTaskId: string,
): GoalRecord {
  const key = `${prerequisiteTaskId}\u0000${dependentTaskId}`;
  const edge = goal.dagEdges.find((candidate) => edgeKey(candidate) === key);
  if (edge === undefined) throw new TaskDagMutationDenied('edge_not_found', 'DAG edge does not exist');
  const prerequisite = goal.taskMemberships.find((membership) => membership.taskId === prerequisiteTaskId);
  const dependent = goal.taskMemberships.find((membership) => membership.taskId === dependentTaskId);
  if (
    prerequisite === undefined
    || dependent === undefined
    || !TASK_EDGE_DETACHABLE_PREREQUISITE_LIFECYCLES.includes(
      prerequisite.lifecycle as (typeof TASK_EDGE_DETACHABLE_PREREQUISITE_LIFECYCLES)[number],
    )
    || !TASK_TOPOLOGY_MUTABLE_LIFECYCLES.includes(
      dependent.lifecycle as (typeof TASK_TOPOLOGY_MUTABLE_LIFECYCLES)[number],
    )
  ) {
    throw new TaskDagMutationDenied(
      'task_topology_active',
      'Cannot detach an edge from an active prerequisite or live dependent',
    );
  }
  return { ...goal, dagEdges: goal.dagEdges.filter((candidate) => edgeKey(candidate) !== key) };
}

export function validateTaskDagTopologyMutation(
  current: Readonly<GoalRecord>,
  planned: Readonly<GoalRecord>,
  operation: ControlPlaneOperation,
  liveAuthorityTaskIds: ReadonlySet<string> = new Set(),
): void {
  const currentTasks = new Map(current.taskMemberships.map((membership) => [membership.taskId, membership]));
  const plannedTasks = new Map(planned.taskMemberships.map((membership) => [membership.taskId, membership]));
  const addedTasks = [...plannedTasks.keys()].filter((taskId) => !currentTasks.has(taskId));
  const removedTasks = [...currentTasks.keys()].filter((taskId) => !plannedTasks.has(taskId));
  const currentEdges = new Map(current.dagEdges.map((edge) => [edgeKey(edge), edge]));
  const plannedEdges = new Map(planned.dagEdges.map((edge) => [edgeKey(edge), edge]));
  const addedEdges = [...plannedEdges.keys()].filter((key) => !currentEdges.has(key));
  const removedEdges = [...currentEdges.keys()].filter((key) => !plannedEdges.has(key));
  const topologyChanged =
    addedTasks.length + removedTasks.length + addedEdges.length + removedEdges.length > 0;

  if (!['add_task', 'remove_task', 'add_edge', 'remove_edge'].includes(operation)) {
    if (topologyChanged) {
      throw new TaskDagMutationDenied(
        'operation_mismatch',
        'Task topology changes require their matching mutation operation',
      );
    }
    return;
  }
  assertTopologyEnvelopePreserved(current, planned);

  if (operation === 'add_task') {
    if (addedTasks.length !== 1 || removedTasks.length !== 0 || addedEdges.length !== 0 || removedEdges.length !== 0) {
      throw new TaskDagMutationDenied('operation_mismatch', 'add_task must add exactly one membership and no edges');
    }
    const added = plannedTasks.get(addedTasks[0] as string) as GoalTaskMembership;
    if (added.lifecycle !== TASK_NEW_MEMBERSHIP_LIFECYCLE) {
      throw new TaskDagMutationDenied(
        'task_topology_active',
        'A new task must start in the pending lifecycle',
      );
    }
    assertExactSequence(planned.taskMemberships, [...current.taskMemberships, added], 'task memberships');
    assertExactSequence(planned.dagEdges, current.dagEdges, 'DAG edges');
    return;
  }

  if (operation === 'remove_task') {
    if (removedTasks.length !== 1 || addedTasks.length !== 0 || addedEdges.length !== 0) {
      throw new TaskDagMutationDenied('operation_mismatch', 'remove_task must remove exactly one membership');
    }
    const taskId = removedTasks[0] as string;
    const removed = currentTasks.get(taskId) as GoalTaskMembership;
    const expectedRemovedEdges = current.dagEdges
      .filter((edge) => edge.prerequisiteTaskId === taskId || edge.dependentTaskId === taskId)
      .map(edgeKey)
      .sort();
    if (
      JSON.stringify([...removedEdges].sort()) !== JSON.stringify(expectedRemovedEdges)
      || !TASK_TOPOLOGY_MUTABLE_LIFECYCLES.includes(
        removed.lifecycle as (typeof TASK_TOPOLOGY_MUTABLE_LIFECYCLES)[number],
      )
      || liveAuthorityTaskIds.has(taskId)
      || current.approvals.some((approval) => approval.taskId === taskId)
    ) {
      throw new TaskDagMutationDenied('task_topology_active', 'remove_task would orphan live task authority');
    }
    assertExactSequence(
      planned.taskMemberships,
      current.taskMemberships.filter((membership) => membership.taskId !== taskId),
      'task memberships',
    );
    assertExactSequence(
      planned.dagEdges,
      current.dagEdges.filter((edge) => edge.prerequisiteTaskId !== taskId && edge.dependentTaskId !== taskId),
      'DAG edges',
    );
    return;
  }

  if (addedTasks.length !== 0 || removedTasks.length !== 0) {
    throw new TaskDagMutationDenied('operation_mismatch', `${operation} cannot change task memberships`);
  }
  if (
    (operation === 'add_edge' && (addedEdges.length !== 1 || removedEdges.length !== 0))
    || (operation === 'remove_edge' && (removedEdges.length !== 1 || addedEdges.length !== 0))
  ) {
    throw new TaskDagMutationDenied(
      'operation_mismatch',
      `${operation} must change exactly one matching DAG edge`,
    );
  }
  assertExactSequence(planned.taskMemberships, current.taskMemberships, 'task memberships');
  const expectedEdges = operation === 'add_edge'
    ? [...current.dagEdges, plannedEdges.get(addedEdges[0] as string) as GoalDagEdge]
    : current.dagEdges.filter((edge) => edgeKey(edge) !== removedEdges[0]);
  assertExactSequence(planned.dagEdges, expectedEdges, 'DAG edges');
  const changedKey = (operation === 'add_edge' ? addedEdges[0] : removedEdges[0]) as string;
  const changedEdge = (operation === 'add_edge' ? plannedEdges : currentEdges).get(changedKey) as GoalDagEdge;
  const prerequisite = currentTasks.get(changedEdge.prerequisiteTaskId);
  const dependent = currentTasks.get(changedEdge.dependentTaskId);
  if (operation === 'remove_edge') {
    if (
      prerequisite === undefined
      || dependent === undefined
      || !TASK_EDGE_DETACHABLE_PREREQUISITE_LIFECYCLES.includes(
        prerequisite.lifecycle as (typeof TASK_EDGE_DETACHABLE_PREREQUISITE_LIFECYCLES)[number],
      )
      || !TASK_TOPOLOGY_MUTABLE_LIFECYCLES.includes(
        dependent.lifecycle as (typeof TASK_TOPOLOGY_MUTABLE_LIFECYCLES)[number],
      )
      || liveAuthorityTaskIds.has(dependent.taskId)
    ) {
      throw new TaskDagMutationDenied('task_topology_active', 'remove_edge would orphan live task authority');
    }
    return;
  }
  for (const taskId of [changedEdge.prerequisiteTaskId, changedEdge.dependentTaskId]) {
    const membership = plannedTasks.get(taskId);
    if (
      membership === undefined
      || !TASK_TOPOLOGY_MUTABLE_LIFECYCLES.includes(
        membership.lifecycle as (typeof TASK_TOPOLOGY_MUTABLE_LIFECYCLES)[number],
      )
      || liveAuthorityTaskIds.has(taskId)
    ) {
      throw new TaskDagMutationDenied('task_topology_active', 'add_edge would mutate live task authority');
    }
  }
}

function assertActorIntent(
  intent: Readonly<DurableMutationIntent>,
  actor: Readonly<ActorContext>,
): void {
  if (
    actor.goalId !== intent.goalId
    || actor.operationId !== intent.operationId
    || actor.allowedOperation !== intent.allowedOperation
  ) {
    throw new TaskDagMutationDenied('operation_mismatch', 'Actor authority does not match the mutation intent');
  }
}

function operationReference(
  intent: Readonly<DurableMutationIntent>,
  actor: Readonly<ActorContext>,
): OperationReference {
  assertActorIntent(intent, actor);
  return {
    operationId: intent.operationId,
    goalId: intent.goalId,
    allowedOperation: intent.allowedOperation,
    actor: {
      actorKind: actor.actorKind,
      principalId: actor.principalId,
      bindingGeneration: actor.bindingGeneration,
    },
    expectedGoalRevision: intent.expectedGoalRevision,
    ingressSeq: intent.ingressSeq,
    submittedAt: intent.submittedAt,
  };
}

function assertIntent(
  goal: Readonly<GoalRecord>,
  intent: Readonly<DurableMutationIntent>,
  operation: DurableMutationIntent['allowedOperation'],
): void {
  if (intent.allowedOperation !== operation) {
    throw new TaskDagMutationDenied('operation_mismatch', `Expected ${operation} mutation intent`);
  }
  if (intent.goalId !== goal.goalId || intent.expectedGoalRevision !== goal.revision) {
    throw new TaskDagMutationDenied('revision_conflict', 'Mutation intent does not fence the current Goal revision');
  }
}

function payload(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  const record = expectRecord(value, 'mutation.payload');
  expectExactKeys(record, required, optional, 'mutation.payload');
  return record;
}

function finalizedPlan(
  goal: GoalRecord,
  intent: Readonly<DurableMutationIntent>,
  result: MutationPlan['result'],
): MutationPlan {
  const planned = validateGoalRecord({
    ...goal,
    revision: goal.revision + 1,
    updatedAt: intent.submittedAt,
  }, 'mutation.goal');
  return {
    goal: planned,
    result,
    event: {
      operationId: intent.operationId,
      operation: intent.allowedOperation,
      goalId: goal.goalId,
      revision: planned.revision,
    },
  };
}

export const buildAddTaskMutationPlan: MutationPlanner = (current, intent, actor) => {
  assertIntent(current, intent, 'add_task');
  const input = payload(intent.payload, ['taskId', 'lifecycle', 'requiredUnitIds'], ['executionPlanHash', 'executionPlanVersion']);
  const lifecycle = expectString(input.lifecycle, 'mutation.payload.lifecycle') as GoalTaskLifecycle;
  if (!GOAL_TASK_LIFECYCLES.includes(lifecycle)) {
    throw new CanonicalSchemaError('invalid_canonical', 'mutation.payload.lifecycle', 'is not a Goal task lifecycle');
  }
  if (lifecycle !== TASK_NEW_MEMBERSHIP_LIFECYCLE) {
    throw new TaskDagMutationDenied('task_topology_active', 'A new task must start in the pending lifecycle');
  }
  const hasHash = input.executionPlanHash !== undefined;
  const hasVersion = input.executionPlanVersion !== undefined;
  if (hasHash !== hasVersion) {
    throw new CanonicalSchemaError('invalid_canonical', 'mutation.payload', 'execution plan hash and version must be supplied together');
  }
  const reference = operationReference(intent, actor);
  const executionPlanHash = hasHash ? expectString(input.executionPlanHash, 'mutation.payload.executionPlanHash') : undefined;
  if (executionPlanHash !== undefined && !/^[0-9a-f]{64}$/.test(executionPlanHash)) {
    throw new CanonicalSchemaError('invalid_canonical', 'mutation.payload.executionPlanHash', 'must be a lowercase SHA-256 digest');
  }
  const membership: GoalTaskMembership = {
    taskId: expectString(input.taskId, 'mutation.payload.taskId'),
    lifecycle,
    requiredUnitIds: expectStringArray(input.requiredUnitIds, 'mutation.payload.requiredUnitIds', true),
    addedBy: reference,
    ...(executionPlanHash === undefined ? {} : {
      executionPlan: {
        executionPlanHash,
        executionPlanVersion: expectSafeInteger(input.executionPlanVersion, 'mutation.payload.executionPlanVersion', 1),
        changedBy: reference,
      },
    }),
    addedAt: intent.submittedAt,
  };
  return finalizedPlan(addTaskToDag(current as GoalRecord, membership), intent, {
    taskId: membership.taskId,
    operation: 'add_task',
  });
};

export const buildRemoveTaskMutationPlan: MutationPlanner = (current, intent, actor) => {
  assertIntent(current, intent, 'remove_task');
  assertActorIntent(intent, actor);
  const input = payload(intent.payload, ['taskId']);
  const taskId = expectString(input.taskId, 'mutation.payload.taskId');
  return finalizedPlan(removeTaskFromDag(current as GoalRecord, taskId), intent, { taskId, operation: 'remove_task' });
};

export const buildAddEdgeMutationPlan: MutationPlanner = (current, intent, actor) => {
  assertIntent(current, intent, 'add_edge');
  const input = payload(intent.payload, ['prerequisiteTaskId', 'dependentTaskId']);
  const edge: GoalDagEdge = {
    prerequisiteTaskId: expectString(input.prerequisiteTaskId, 'mutation.payload.prerequisiteTaskId'),
    dependentTaskId: expectString(input.dependentTaskId, 'mutation.payload.dependentTaskId'),
    addedBy: operationReference(intent, actor),
    addedAt: intent.submittedAt,
  };
  return finalizedPlan(addEdgeToDag(current as GoalRecord, edge), intent, {
    prerequisiteTaskId: edge.prerequisiteTaskId,
    dependentTaskId: edge.dependentTaskId,
    operation: 'add_edge',
  });
};

export const buildRemoveEdgeMutationPlan: MutationPlanner = (current, intent, actor) => {
  assertIntent(current, intent, 'remove_edge');
  assertActorIntent(intent, actor);
  const input = payload(intent.payload, ['prerequisiteTaskId', 'dependentTaskId']);
  const prerequisiteTaskId = expectString(input.prerequisiteTaskId, 'mutation.payload.prerequisiteTaskId');
  const dependentTaskId = expectString(input.dependentTaskId, 'mutation.payload.dependentTaskId');
  return finalizedPlan(removeEdgeFromDag(current as GoalRecord, prerequisiteTaskId, dependentTaskId), intent, {
    prerequisiteTaskId,
    dependentTaskId,
    operation: 'remove_edge',
  });
};
