import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { ActorContext, OperationReference } from '../src/state/control-plane-schema.js';
import {
  type GoalRecord,
  type GoalTaskLifecycle,
  validateGoalDag,
  validateGoalRecord,
  validateGoalRecordTransition,
} from '../src/state/goals.js';
import {
  addEdgeToDag,
  buildAddEdgeMutationPlan,
  buildAddTaskMutationPlan,
  buildRemoveEdgeMutationPlan,
  buildRemoveTaskMutationPlan,
  recomputeTaskReadiness,
  removeEdgeFromDag,
  removeTaskFromDag,
  validateTaskDagTopologyMutation,
  type TaskReadinessContext,
} from '../src/orchestration/task-dag.js';
import {
  bootstrapCanonicalDispatch,
  buildCanonicalDispatchContext,
  buildCanonicalDispatchFacts,
  buildCanonicalRepositoryFact,
  buildCanonicalWorktreeFact,
  validateDispatchContext,
  type CanonicalDispatchFacts,
  type DispatchContext,
} from '../src/orchestration/dispatch.js';
import type { DurableMutationIntent } from '../src/state/mutation-coordinator.js';

const NOW = '2026-07-14T00:00:00.000Z';
const PLAN_HASH = 'a'.repeat(64);
const HEAD_SHA = 'b'.repeat(64);
const FACTS_SNAPSHOT_HASH = 'f'.repeat(64);

function repositoryGitCommonDir(repositoryName = 'repository-1'): string {
  return `/repositories/${repositoryName}/.git`;
}

function canonicalRepositoryId(repositoryName = 'repository-1'): string {
  return createHash('sha256')
    .update(repositoryGitCommonDir(repositoryName), 'utf8')
    .digest('hex');
}

function repositoryPhysicalIdentity(repositoryName = 'repository-1') {
  const gitCommonDir = repositoryGitCommonDir(repositoryName);
  const anchorDigest = createHash('sha256')
    .update(`${gitCommonDir}\u0000physical-anchor`, 'utf8')
    .digest('hex');
  return {
    repositoryInstanceId: createHash('sha256')
      .update(`${gitCommonDir}\u0000repository-instance`, 'utf8')
      .digest('hex'),
    repositoryAnchorDev: String(Number.parseInt(anchorDigest.slice(0, 8), 16)),
    repositoryAnchorIno: String(Number.parseInt(anchorDigest.slice(8, 16), 16)),
  };
}

function operation(
  allowedOperation: OperationReference['allowedOperation'],
  taskRevision = 0,
  actorKind: OperationReference['actor']['actorKind'] = 'administrator',
): OperationReference {
  return {
    operationId: `${allowedOperation}-${taskRevision}-${actorKind}`,
    goalId: 'goal-1',
    allowedOperation,
    actor: {
      actorKind,
      principalId: actorKind === 'coordinator' ? 'coordinator-1' : 'administrator-1',
      bindingGeneration: actorKind === 'administrator' ? 1 : 0,
    },
    expectedGoalRevision: taskRevision,
    ingressSeq: null,
    submittedAt: NOW,
  };
}

function membership(taskId: string, lifecycle: GoalTaskLifecycle = 'pending') {
  const addedBy = operation('create_goal');
  return {
    taskId,
    lifecycle,
    requiredUnitIds: ['unit-1'],
    executionPlan: {
      executionPlanHash: PLAN_HASH,
      executionPlanVersion: 1,
      changedBy: addedBy,
    },
    addedBy,
    addedAt: NOW,
  };
}

function goal(lifecycles: Record<string, GoalTaskLifecycle> = { predecessor: 'completed', target: 'pending' }): GoalRecord {
  const taskMemberships = Object.entries(lifecycles).map(([taskId, lifecycle]) => membership(taskId, lifecycle));
  const predecessor = taskMemberships.find((candidate) => candidate.taskId === 'predecessor');
  const approvalBy = operation('approve_completion', 0, 'coordinator');
  const hasApproval = predecessor?.lifecycle === 'completed';
  return {
    schemaVersion: 1,
    kind: 'goal',
    goalId: 'goal-1',
    revision: hasApproval ? 1 : 0,
    status: 'open',
    taskMemberships,
    dagEdges: predecessor === undefined || !lifecycles.target ? [] : [{
      prerequisiteTaskId: 'predecessor',
      dependentTaskId: 'target',
      addedBy: operation('create_goal'),
      addedAt: NOW,
    }],
    coordinatorBinding: {
      coordinatorAgentId: 'coordinator-1',
      bindingGeneration: 0,
      changedBy: operation('create_goal'),
      changedAt: NOW,
    },
    administratorBindingGeneration: 1,
    approvals: hasApproval ? [{
      approvalId: 'approval-1',
      taskId: 'predecessor',
      proposalOperationId: 'proposal-1',
      approvalOperationId: approvalBy.operationId,
      coordinatorAgentId: 'coordinator-1',
      coordinatorBindingGeneration: 0,
      goalRevision: 0,
      verificationHash: 'c'.repeat(64),
      executionPlanHash: PLAN_HASH,
      executionPlanVersion: 1,
      approvedBy: approvalBy,
      decisionSnapshotHash: 'd'.repeat(64),
      approvedAt: NOW,
    }] : [],
    legacyProvenance: [],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function edge(prerequisiteTaskId: string, dependentTaskId: string) {
  return {
    prerequisiteTaskId,
    dependentTaskId,
    addedBy: operation('create_goal'),
    addedAt: NOW,
  };
}

function readinessContext(record: GoalRecord): TaskReadinessContext {
  return {
    goal: record,
    taskId: 'target',
    pauseClear: true,
    declaredDecisionGateIds: [],
    resolvedDecisionGateIds: [],
    requiredWorktreeIds: [],
    readyWorktreeIds: [],
    requiredExecutionUnitDependencyIds: [],
    satisfiedExecutionUnitDependencyIds: [],
  };
}

function actor(allowedOperation: ActorContext['allowedOperation']): ActorContext {
  return {
    actorKind: 'administrator',
    principalId: 'administrator-1',
    bindingGeneration: 1,
    goalId: 'goal-1',
    allowedOperation,
    operationId: '123e4567-e89b-42d3-a456-426614174000',
    issuer: 'test',
    issuedAt: NOW,
    expiresAt: '2026-07-14T01:00:00.000Z',
    nonce: 'nonce',
    attestation: 'attestation',
  };
}

function intent(
  allowedOperation: DurableMutationIntent['allowedOperation'],
  payload: DurableMutationIntent['payload'],
): DurableMutationIntent {
  return {
    operationId: '123e4567-e89b-42d3-a456-426614174000',
    goalId: 'goal-1',
    allowedOperation,
    expectedGoalRevision: 0,
    payload,
    ingressSeq: '1',
    submittedAt: NOW,
    actorContext: actor(allowedOperation),
  };
}

function dispatchContext(): DispatchContext {
  return {
    goalId: 'goal-1',
    goalRevision: 1,
    factsSchemaVersion: 1,
    factsSourceRevision: 1,
    factsSnapshotHash: FACTS_SNAPSHOT_HASH,
    taskId: 'target',
    unitId: 'unit-1',
    dispatchId: 'dispatch-1',
    dispatchGeneration: 1,
    executionPlanHash: PLAN_HASH,
    executionPlanVersion: 1,
    dependencySnapshot: [{
      prerequisiteTaskId: 'predecessor',
      approvalId: 'approval-1',
      approvalOperationId: 'approve_completion-0-coordinator',
      goalRevision: 0,
    }],
    gateSnapshot: [],
    adapterCapability: { adapterId: 'adapter-1', capabilityId: 'capability-1' },
    repositoryBinding: { repositoryId: canonicalRepositoryId(), headSha: HEAD_SHA },
    worktreeBinding: {
      worktreeId: 'worktree-1',
      repositoryId: canonicalRepositoryId(),
      baseSha: HEAD_SHA,
      headSha: HEAD_SHA,
    },
    acknowledgedNextStartInstructions: ['start only after this bootstrap succeeds'],
  };
}
function repositoryRecord(
  repositoryName = 'repository-1',
  baseSha = HEAD_SHA,
  taskId = 'target',
) {
  const gitCommonDir = repositoryGitCommonDir(repositoryName);
  return {
    schemaVersion: 1,
    kind: 'repository',
    repositoryId: canonicalRepositoryId(repositoryName),
    gitTopLevel: `/repositories/${repositoryName}`,
    gitCommonDir,
    ...repositoryPhysicalIdentity(repositoryName),
    bindings: [{ goalId: 'goal-1', taskId, baseSha, registeredAt: NOW }],
    registeredAt: NOW,
  };
}

function worktreeRecord(
  worktreeId = 'worktree-1',
  repositoryId = canonicalRepositoryId(),
  baseSha = HEAD_SHA,
  taskId = 'target',
  lifecycle: 'ready' | 'in_use' | 'planned' = 'ready',
) {
  return {
    schemaVersion: 1,
    kind: 'worktree',
    worktreeId,
    ownership: { goalId: 'goal-1', taskId, repositoryId, baseSha },
    worktreePath: `/worktrees/${worktreeId}`,
    branchName: `zigrix/${worktreeId}`,
    headSha: baseSha,
    lifecycle,
    registeredWithGit: lifecycle !== 'planned',
    gitWorktreeId: lifecycle === 'planned' ? null : `worktrees/${worktreeId}`,
    clean: true,
    hasUnmergedChanges: false,
    durableRef: null,
    cleanupAuthorizedBy: null,
    cleanupBlock: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function canonicalFacts(
  record: GoalRecord = validateGoalRecord(goal()),
  repositories = [
    buildCanonicalRepositoryFact(repositoryRecord(), 'goal-1', 'target'),
  ],
  worktrees = [
    buildCanonicalWorktreeFact(worktreeRecord(), 'goal-1', 'target'),
  ],
  decisionGates: CanonicalDispatchFacts['decisionGates'] = [],
  acknowledgedNextStartInstructionIds: readonly string[] = ['start only after this bootstrap succeeds'],
  executionUnits: CanonicalDispatchFacts['executionUnits'] = [{ unitId: 'unit-1', status: 'ready', dependsOn: [] }],
): CanonicalDispatchFacts {
  return buildCanonicalDispatchFacts({
    schemaVersion: 1,
    sourceRevision: record.revision,
    goal: record,
    taskId: 'target',
    unitId: 'unit-1',
    declaredDecisionGateIds: decisionGates.map((gate) => gate.gateId),
    decisionGates,
    adapterCapability: { adapterId: 'adapter-1', capabilityId: 'capability-1', supported: true },
    executionUnits,
    repositories,
    worktrees,
    requiredNextStartInstructionIds: acknowledgedNextStartInstructionIds,
    acknowledgedNextStartInstructionIds,
  });
}

describe('G003 canonical task DAG', () => {
  it('dispatches a ready required unit of an active task without reopening task topology', () => {
    const active = goal({ target: 'active' });
    active.taskMemberships[0]!.requiredUnitIds = ['unit-0', 'unit-1'];
    const facts = canonicalFacts(active, undefined, undefined, [], [], [
      { unitId: 'unit-0', status: 'completed', dependsOn: [] },
      { unitId: 'unit-1', status: 'ready', dependsOn: ['unit-0'] },
    ]);
    const context = buildCanonicalDispatchContext({ facts, dispatchId: 'later-unit', dispatchGeneration: 1, worktreeId: 'worktree-1' });
    expect(() => bootstrapCanonicalDispatch({ facts, dispatchContext: context })).not.toThrow();
    expect(recomputeTaskReadiness(readinessContext(active)).dispatchReady).toBe(false);
    expect(() => removeTaskFromDag(active, 'target')).toThrow(/live or terminal authority/);
    expect(() => canonicalFacts(active, undefined, undefined, [], [], [
      { unitId: 'unit-0', status: 'ready', dependsOn: [] },
      { unitId: 'unit-1', status: 'ready', dependsOn: ['unit-0'] },
    ])).toThrow(/must exist and be completed/);
  });

  it('rejects self, duplicate, cross-membership, and cyclic edges', () => {
    const memberships = [membership('a'), membership('b'), membership('c')];
    expect(() => validateGoalDag(memberships, [edge('a', 'a')])).toThrow(/cycle|self/);
    expect(() => validateGoalDag(memberships, [edge('a', 'b'), edge('a', 'b')])).toThrow(/duplicates/);
    expect(() => validateGoalDag(memberships, [edge('outside', 'b')])).toThrow(/Goal task member/);
    expect(() => validateGoalDag(memberships, [edge('a', 'b'), edge('b', 'c'), edge('c', 'a')])).toThrow(/cycle/);
  });

  it('denies active and terminal topology mutation', () => {
    const active = goal({ active: 'active', pending: 'pending' });
    expect(() => addEdgeToDag(active, edge('active', 'pending'))).toThrow(/active or terminal/);
    expect(() => removeTaskFromDag(goal({ active: 'active' }), 'active')).toThrow(/live or terminal/);

    const pending = goal({ a: 'pending', b: 'pending' });
    const withEdge = addEdgeToDag(pending, edge('a', 'b'));
    const activeFollowing = {
      ...withEdge,
      taskMemberships: withEdge.taskMemberships.map((item) => ({ ...item, lifecycle: 'active' as const })),
    };
    expect(() => removeEdgeFromDag(activeFollowing, 'a', 'b')).toThrow(/active prerequisite|live dependent/);
  });

  it.each([
    ['failed', 'predecessor_failed'],
    ['cancelled', 'predecessor_cancelled'],
    ['migration_review_required', 'predecessor_migration_review_required'],
  ] as const)('maps predecessor %s without fake success', (lifecycle, reason) => {
    const record = goal({ predecessor: lifecycle, target: 'pending' });
    const readiness = recomputeTaskReadiness(readinessContext(record));
    expect(readiness.dispatchReady).toBe(false);
    expect(readiness.blockers).toContainEqual({ reason, subjectId: 'predecessor' });
    const detached = removeEdgeFromDag(record, 'predecessor', 'target');
    expect(recomputeTaskReadiness(readinessContext(detached)).dispatchReady).toBe(true);
  });

  it('requires Coordinator approval and recomputes every reversible blocker', () => {
    const approved = goal();
    expect(recomputeTaskReadiness(readinessContext(approved)).dispatchReady).toBe(true);

    const noApproval = { ...approved, approvals: [] };
    expect(recomputeTaskReadiness(readinessContext(noApproval)).blockers)
      .toContainEqual({ reason: 'predecessor_completion_unapproved', subjectId: 'predecessor' });

    const blocked = readinessContext(approved);
    const allBlocked: TaskReadinessContext = {
      ...blocked,
      pauseClear: false,
      declaredDecisionGateIds: ['gate-1'],
      requiredWorktreeIds: ['worktree-1'],
      requiredExecutionUnitDependencyIds: ['unit-0'],
    };
    expect(recomputeTaskReadiness(allBlocked).blockers.map((item) => item.reason)).toEqual(expect.arrayContaining([
      'pause_not_clear',
      'decision_gate_unresolved',
      'worktree_not_ready',
      'execution_unit_dependency_unsatisfied',
    ]));
    expect(recomputeTaskReadiness({
      ...allBlocked,
      pauseClear: true,
      resolvedDecisionGateIds: ['gate-1'],
      readyWorktreeIds: ['worktree-1'],
      satisfiedExecutionUnitDependencyIds: ['unit-0'],
    }).dispatchReady).toBe(true);
  });

  it('builds operation and revision-fenced canonical mutation plans', () => {
    const empty = goal({});
    const addTaskIntent = intent('add_task', {
      taskId: 'new-task',
      lifecycle: 'pending',
      requiredUnitIds: ['unit-1'],
      executionPlanHash: PLAN_HASH,
      executionPlanVersion: 1,
    });
    const taskPlan = buildAddTaskMutationPlan(empty, addTaskIntent, actor('add_task'));
    expect(taskPlan.goal.revision).toBe(1);
    expect(taskPlan.goal.taskMemberships[0]?.addedBy).toMatchObject({
      operationId: addTaskIntent.operationId,
      allowedOperation: 'add_task',
      expectedGoalRevision: 0,
      ingressSeq: '1',
    });

    const twoTasks = goal({ a: 'pending', b: 'pending' });
    const addEdgeIntent = intent('add_edge', { prerequisiteTaskId: 'a', dependentTaskId: 'b' });
    const edgePlan = buildAddEdgeMutationPlan(twoTasks, addEdgeIntent, actor('add_edge'));
    validateTaskDagTopologyMutation(twoTasks, edgePlan.goal, 'add_edge');
    expect(edgePlan.goal.dagEdges[0]?.addedBy.operationId).toBe(addEdgeIntent.operationId);
    expect(() => buildAddEdgeMutationPlan(twoTasks, intent('remove_edge', {
      prerequisiteTaskId: 'a', dependentTaskId: 'b',
    }), actor('remove_edge'))).toThrow(/Expected add_edge/);
    const removeTaskIntent = intent('remove_task', { taskId: 'new-task' });
    const removable = { ...taskPlan.goal, revision: 0 };
    const removeTaskPlan = buildRemoveTaskMutationPlan(removable, removeTaskIntent, actor('remove_task'));
    expect(removeTaskPlan.goal.taskMemberships).toEqual([]);

    const failedDependency = goal({ predecessor: 'failed', target: 'pending' });
    const removeEdgeIntent = intent('remove_edge', {
      prerequisiteTaskId: 'predecessor',
      dependentTaskId: 'target',
    });
    const removeEdgePlan = buildRemoveEdgeMutationPlan(
      failedDependency,
      removeEdgeIntent,
      actor('remove_edge'),
    );
    expect(removeEdgePlan.goal.dagEdges).toEqual([]);
  });

  it('canonicalizes Git OIDs and all set-like dispatch snapshots', () => {
    const sha1 = 'e'.repeat(40);
    const context = dispatchContext();
    const validated = validateDispatchContext({
      ...context,
      repositoryBinding: { ...context.repositoryBinding, headSha: sha1 },
      worktreeBinding: { ...context.worktreeBinding, baseSha: sha1, headSha: sha1 },
      dependencySnapshot: [...context.dependencySnapshot].reverse(),
      acknowledgedNextStartInstructions: ['z-instruction', 'a-instruction'],
    });
    expect(validated.repositoryBinding.headSha).toBe(sha1);
    expect(validated.dependencySnapshot.map((item) => item.prerequisiteTaskId)).toEqual(['predecessor']);
    expect(validated.acknowledgedNextStartInstructions).toEqual(['a-instruction', 'z-instruction']);
    expect(() => validateDispatchContext({
      ...context,
      repositoryBinding: { ...context.repositoryBinding, headSha: 'A'.repeat(40) },
    })).toThrow(/Git object ID/);
    expect(validateDispatchContext(context).executionPlanHash).toBe(PLAN_HASH);
    expect(validateDispatchContext({
      ...context,
      acknowledgedNextStartInstructions: [],
    }).acknowledgedNextStartInstructions).toEqual([]);
  });

  it('derives immutable initial dispatch facts and is retry-idempotent', () => {
    const facts = canonicalFacts();
    const context = buildCanonicalDispatchContext({
      facts,
      dispatchId: 'dispatch-1',
      dispatchGeneration: 1,
      worktreeId: 'worktree-1',
    });
    const params = { facts, dispatchContext: context };
    expect(Object.isFrozen(facts)).toBe(true);
    expect(bootstrapCanonicalDispatch(params)).toEqual(bootstrapCanonicalDispatch(params));
    expect(() => bootstrapCanonicalDispatch({
      facts,
      dispatchContext: {
        ...context,
        acknowledgedNextStartInstructions: ['forged-undurable-instruction'],
      },
    })).toThrow(/complete independently declared next-start instruction set/);

    const firstStartFacts = canonicalFacts(
      validateGoalRecord(goal()),
      undefined,
      undefined,
      [],
      [],
    );
    const firstStartContext = buildCanonicalDispatchContext({
      facts: firstStartFacts,
      dispatchId: 'dispatch-first-start',
      dispatchGeneration: 1,
      worktreeId: 'worktree-1',
    });
    expect(firstStartContext.acknowledgedNextStartInstructions).toEqual([]);
    expect(() => bootstrapCanonicalDispatch({
      facts: firstStartFacts,
      dispatchContext: firstStartContext,
    })).not.toThrow();
    expect(() => bootstrapCanonicalDispatch({
      facts,
      dispatchContext: { ...context, repositories: undefined },
    })).toThrow(/every canonical repository and worktree/);
  });

  it('fails closed for omitted facts, forged gate resolutions, and undeclared capabilities', () => {
    const facts = canonicalFacts(
      validateGoalRecord(goal()),
      undefined,
      undefined,
      [{ gateId: 'gate-1', resolutionId: 'resolution-1', status: 'resolved' }],
    );
    const context = buildCanonicalDispatchContext({
      facts,
      dispatchId: 'dispatch-1',
      dispatchGeneration: 1,
      worktreeId: 'worktree-1',
    });
    expect(() => bootstrapCanonicalDispatch({
      facts,
      dispatchContext: {
        ...context,
        gateSnapshot: [{ gateId: 'gate-1', resolutionId: 'forged-resolution' }],
      },
    })).toThrow(/resolution ID/);
    expect(() => bootstrapCanonicalDispatch({
      facts,
      dispatchContext: {
        ...context,
        adapterCapability: { ...context.adapterCapability, capabilityId: 'undeclared' },
      },
    })).toThrow(/capability declaration/);

    const withoutAdapter = {
      schemaVersion: facts.schemaVersion,
      sourceRevision: facts.sourceRevision,
      goal: facts.goal,
      taskId: facts.taskId,
      unitId: facts.unitId,
      declaredDecisionGateIds: facts.declaredDecisionGateIds,
      decisionGates: facts.decisionGates,
      executionUnits: facts.executionUnits,
      repositories: facts.repositories,
      worktrees: facts.worktrees,
      requiredNextStartInstructionIds: facts.requiredNextStartInstructionIds,
      acknowledgedNextStartInstructionIds: facts.acknowledgedNextStartInstructionIds,
    };
    expect(() => buildCanonicalDispatchFacts(withoutAdapter)).toThrow(/adapterCapability/);
  });

  it('rejects stale, nonexistent, and wrong-owner canonical worktrees', () => {
    expect(() => buildCanonicalWorktreeFact(
      worktreeRecord('wrong-owner', canonicalRepositoryId(), HEAD_SHA, 'other-task'),
      'goal-1',
      'target',
    )).toThrow(/ownership/);
    expect(() => buildCanonicalWorktreeFact(
      worktreeRecord('not-ready', canonicalRepositoryId(), HEAD_SHA, 'target', 'planned'),
      'goal-1',
      'target',
    )).toThrow(/ready or in_use/);

    const repository = buildCanonicalRepositoryFact(repositoryRecord(), 'goal-1', 'target');
    const staleWorktree = buildCanonicalWorktreeFact(
      worktreeRecord('stale', canonicalRepositoryId(), 'c'.repeat(64)),
      'goal-1',
      'target',
    );
    expect(() => canonicalFacts(validateGoalRecord(goal()), [repository], [staleWorktree]))
      .toThrow(/repository identity and base/);
    expect(() => buildCanonicalDispatchFacts({
      schemaVersion: 1,
      sourceRevision: validateGoalRecord(goal()).revision,
      goal: validateGoalRecord(goal()),
      taskId: 'target',
      unitId: 'unit-1',
      declaredDecisionGateIds: [],
      decisionGates: [],
      adapterCapability: { adapterId: 'adapter-1', capabilityId: 'capability-1', supported: true },
      executionUnits: [{ unitId: 'unit-1', status: 'ready', dependsOn: [] }],
      repositories: [repository],
      worktrees: [],
      requiredNextStartInstructionIds: ['next'],
      acknowledgedNextStartInstructionIds: ['next'],
    })).toThrow(/canonical Worktree records/);
  });

  it('keeps multiple SHA-1 and SHA-256 repositories and worktrees explicit and permutation-stable', () => {
    const sha1 = '1'.repeat(40);
    const sha256 = '2'.repeat(64);
    const repositoryA = buildCanonicalRepositoryFact(
      repositoryRecord('repository-a', sha1),
      'goal-1',
      'target',
    );
    const repositoryB = buildCanonicalRepositoryFact(
      repositoryRecord('repository-b', sha256),
      'goal-1',
      'target',
    );
    const worktreeA1 = buildCanonicalWorktreeFact(
      worktreeRecord('worktree-a1', canonicalRepositoryId('repository-a'), sha1),
      'goal-1',
      'target',
    );
    const worktreeA2 = buildCanonicalWorktreeFact(
      worktreeRecord('worktree-a2', canonicalRepositoryId('repository-a'), sha1),
      'goal-1',
      'target',
    );
    const worktreeB = buildCanonicalWorktreeFact(
      worktreeRecord('worktree-b', canonicalRepositoryId('repository-b'), sha256),
      'goal-1',
      'target',
    );
    const gates = [
      { gateId: 'gate-b', resolutionId: 'resolution-b', status: 'resolved' as const },
      { gateId: 'gate-a', resolutionId: 'resolution-a', status: 'resolved' as const },
    ];
    const first = canonicalFacts(
      validateGoalRecord(goal()),
      [repositoryB, repositoryA],
      [worktreeB, worktreeA2, worktreeA1],
      gates,
    );
    const second = canonicalFacts(
      validateGoalRecord(goal()),
      [repositoryA, repositoryB],
      [worktreeA1, worktreeB, worktreeA2],
      [...gates].reverse(),
    );
    const firstContext = buildCanonicalDispatchContext({
      facts: first,
      dispatchId: 'dispatch-permutation',
      dispatchGeneration: 1,
      worktreeId: 'worktree-a1',
    });
    const secondContext = buildCanonicalDispatchContext({
      facts: second,
      dispatchId: 'dispatch-permutation',
      dispatchGeneration: 1,
      worktreeId: 'worktree-a1',
    });
    expect(JSON.stringify(firstContext)).toBe(JSON.stringify(secondContext));
    expect(firstContext.repositories?.map((item) => item.repositoryId))
      .toEqual([
        canonicalRepositoryId('repository-a'),
        canonicalRepositoryId('repository-b'),
      ].sort());
    expect(firstContext.worktrees?.map((item) => item.worktreeId))
      .toEqual(['worktree-a1', 'worktree-a2', 'worktree-b']);
  });

  it('authorizes only the exact topology delta and rejects grandfathered additions', () => {
    const current = goal({ a: 'pending', b: 'pending' });
    const addedEdge = edge('a', 'b');
    const valid = {
      ...current,
      revision: current.revision + 1,
      dagEdges: [...current.dagEdges, addedEdge],
    };
    expect(() => validateTaskDagTopologyMutation(current, valid, 'add_edge')).not.toThrow();
    expect(() => validateTaskDagTopologyMutation(current, {
      ...valid,
      status: 'paused',
    }, 'add_edge')).toThrow(/unrelated Goal field status/);
    expect(() => validateTaskDagTopologyMutation(current, {
      ...valid,
      taskMemberships: current.taskMemberships.map((item) =>
        item.taskId === 'a' ? { ...item, lifecycle: 'active' as const } : item),
    }, 'add_edge')).toThrow(/preserve unrelated task memberships/);
    expect(() => validateTaskDagTopologyMutation(current, {
      ...valid,
      approvals: [{
        ...goal().approvals[0]!,
        taskId: 'a',
      }],
    }, 'add_edge')).toThrow(/unrelated Goal field approvals/);

    expect(() => buildAddTaskMutationPlan(
      goal({}),
      intent('add_task', {
        taskId: 'legacy',
        lifecycle: 'grandfathered_open',
        requiredUnitIds: ['unit-1'],
      }),
      actor('add_task'),
    )).toThrow(/pending lifecycle/);

    const transitionCurrent = goal({});
    const legacyAddedBy = operation('add_task');
    const legacyMembership = {
      ...membership('legacy', 'grandfathered_open'),
      addedBy: legacyAddedBy,
      executionPlan: {
        executionPlanHash: PLAN_HASH,
        executionPlanVersion: 1,
        changedBy: legacyAddedBy,
      },
    };
    const legacyTransition = {
      ...transitionCurrent,
      revision: transitionCurrent.revision + 1,
      taskMemberships: [legacyMembership],
    };
    expect(() => validateGoalRecordTransition(transitionCurrent, legacyTransition)).not.toThrow();
    expect(() => validateTaskDagTopologyMutation(
      transitionCurrent,
      legacyTransition,
      'add_task',
    )).toThrow(/pending lifecycle/);
  });
});
