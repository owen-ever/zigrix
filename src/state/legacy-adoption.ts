import { type ActorContext, type JsonValue } from './control-plane-schema.js';
import { type CompletionApproval, type GoalRecord } from './goals.js';
import {
  MutationCoordinator,
  MutationCoordinatorError,
  MutationPolicyDenial,
  type DurableMutationIntent,
  type CompletionMutationProof,
  type MutationPlan,
  type MutationOutcome,
} from './mutation-coordinator.js';
import {
  type CompletionEligibilityResult,
  type RequiredDispatchGeneration,
} from './verify.js';

export type AdoptLegacyTaskParams = {
  coordinator: MutationCoordinator;
  actorContext: unknown;
  operationId: string;
  goalId: string;
  taskId: string;
  expectedGoalRevision: number;
  requiredDispatchGenerations: Record<string, RequiredDispatchGeneration>;
};

type LegacyAdoptionPayload = {
  taskId: string;
  requiredDispatchGenerations: Record<string, RequiredDispatchGeneration>;
};

function isLegacyAdoptionPayload(value: unknown): value is LegacyAdoptionPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).sort().join('\u0000') ===
      ['requiredDispatchGenerations', 'taskId'].sort().join('\u0000')
    && typeof record.taskId === 'string'
    && record.taskId.length > 0
    && record.requiredDispatchGenerations !== null
    && typeof record.requiredDispatchGenerations === 'object'
    && !Array.isArray(record.requiredDispatchGenerations);
}

function assertCoordinatorAuthority(goal: Readonly<GoalRecord>, actor: Readonly<ActorContext>): void {
  if (
    actor.actorKind !== 'coordinator'
    || goal.coordinatorBinding.coordinatorAgentId === null
    || actor.principalId !== goal.coordinatorBinding.coordinatorAgentId
    || actor.bindingGeneration !== goal.coordinatorBinding.bindingGeneration
  ) {
    throw new MutationPolicyDenial(
      'actor_capability_denied',
      'Legacy adoption requires the Coordinator capability currently bound to the Goal',
    );
  }
}

function verificationDetails(verification: CompletionEligibilityResult): JsonValue {
  if (verification.eligible) {
    return {
      eligible: true,
      verificationHash: verification.verificationHash,
      goalRevision: verification.goalRevision,
      executionPlanHash: verification.executionPlanHash,
      executionPlanVersion: verification.executionPlanVersion,
    };
  }
  return {
    eligible: false,
    code: verification.code,
    failures: verification.failures.map((item) => ({
      code: item.code,
      detail: item.detail,
      unitId: item.unitId ?? null,
      evidenceId: item.evidenceId ?? null,
    })),
    observedGoalRevision: verification.observedGoalRevision,
  };
}

function adoptionVerificationRequired(
  goal: Readonly<GoalRecord>,
  intent: Readonly<DurableMutationIntent>,
  payload: LegacyAdoptionPayload,
  verification: CompletionEligibilityResult,
  reason: string,
): MutationPlan {
  return {
    goal: {
      ...goal,
      revision: goal.revision + 1,
      taskMemberships: goal.taskMemberships.map((membership) =>
        membership.taskId === payload.taskId
          ? { ...membership, lifecycle: 'migration_review_required' as const }
          : membership),
      updatedAt: intent.submittedAt,
    },
    result: {
      code: 'adoption_verification_required',
      taskId: payload.taskId,
      reason,
      verification: verificationDetails(verification),
    },
    event: {
      operation: 'adopt_legacy_task',
      taskId: payload.taskId,
      outcome: 'adoption_verification_required',
    },
  };
}

function planLegacyAdoption(
  coordinator: MutationCoordinator,
  goal: Readonly<GoalRecord>,
  intent: Readonly<DurableMutationIntent>,
  actor: Readonly<ActorContext>,
): MutationPlan {
  if (intent.allowedOperation !== 'adopt_legacy_task' || !isLegacyAdoptionPayload(intent.payload)) {
    throw new MutationPolicyDenial('invalid_operation', 'Legacy adoption planner received an invalid operation');
  }
  assertCoordinatorAuthority(goal, actor);

  const payload = intent.payload;
  const membership = goal.taskMemberships.find((candidate) => candidate.taskId === payload.taskId);
  const hasLegacyProvenance = goal.legacyProvenance.some((provenance) => provenance.taskId === payload.taskId);
  if (
    !membership
    || !hasLegacyProvenance
    || (membership.lifecycle !== 'terminal_pending_report' && membership.lifecycle !== 'terminal_reported')
  ) {
    throw new MutationPolicyDenial(
      'legacy_task_not_adoptable',
      'Legacy adoption requires a terminal migration-created Goal membership',
    );
  }

  const verification = coordinator.verifyCompletion({
    goalId: goal.goalId,
    taskId: payload.taskId,
    expectedGoalRevision: goal.revision,
    requiredDispatchGenerations: payload.requiredDispatchGenerations,
    purpose: 'legacy_adoption',
  });

  if (!verification.eligible) {
    return adoptionVerificationRequired(
      goal,
      intent,
      payload,
      verification,
      verification.code,
    );
  }
  if (membership.lifecycle !== 'terminal_reported') {
    return adoptionVerificationRequired(
      goal,
      intent,
      payload,
      verification,
      'legacy_membership_not_reported',
    );
  }

  const approval: CompletionApproval = {
    approvalId: `legacy-adoption:${intent.operationId}`,
    taskId: payload.taskId,
    proposalOperationId: intent.operationId,
    approvalOperationId: intent.operationId,
    coordinatorAgentId: actor.principalId,
    coordinatorBindingGeneration: actor.bindingGeneration,
    goalRevision: verification.goalRevision,
    verificationHash: verification.verificationHash,
    executionPlanHash: verification.executionPlanHash,
    executionPlanVersion: verification.executionPlanVersion,
    decisionSnapshotHash: verification.decisionSnapshot.snapshotHash,
    approvedBy: {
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
    },
    approvedAt: intent.submittedAt,
  };
  const completionProof: CompletionMutationProof = {
    operationId: intent.operationId,
    goalRevision: verification.goalRevision,
    taskId: payload.taskId,
    purpose: 'legacy_adoption',
    requiredDispatchGenerations: payload.requiredDispatchGenerations,
    verificationHash: verification.verificationHash,
    executionPlanHash: verification.executionPlanHash,
    executionPlanVersion: verification.executionPlanVersion,
    evidenceHashes: verification.evidenceRefs.map((reference) => ({
      evidenceId: reference.evidenceId,
      sha256: reference.sha256,
    })),
    actorContext: actor,
    decisionSnapshot: verification.decisionSnapshot,
  };
  return {
    goal: {
      ...goal,
      revision: goal.revision + 1,
      taskMemberships: goal.taskMemberships.map((candidate) =>
        candidate.taskId === payload.taskId
          ? { ...candidate, lifecycle: 'completed' as const }
          : candidate),
      approvals: [...goal.approvals, approval],
      updatedAt: intent.submittedAt,
    },
    result: {
      code: 'legacy_task_adopted',
      taskId: payload.taskId,
      approvalId: approval.approvalId,
      operationId: intent.operationId,
      verificationHash: verification.verificationHash,
      executionPlanHash: verification.executionPlanHash,
      executionPlanVersion: verification.executionPlanVersion,
      decisionSnapshotHash: verification.decisionSnapshot.snapshotHash,
    },
    event: {
      operation: 'adopt_legacy_task',
      taskId: payload.taskId,
      outcome: 'completed',
      approvalId: approval.approvalId,
      verificationHash: verification.verificationHash,
      executionPlanHash: verification.executionPlanHash,
      executionPlanVersion: verification.executionPlanVersion,
      decisionSnapshotHash: verification.decisionSnapshot.snapshotHash,
    },
    completionProof,
  };
}

export function adoptLegacyTask(params: AdoptLegacyTaskParams): MutationOutcome {
  if (Object.prototype.hasOwnProperty.call(params, 'paths')) {
    throw new MutationCoordinatorError(
      'invalid_operation',
      'Legacy adoption cannot override the MutationCoordinator authoritative store',
    );
  }
  const payload: LegacyAdoptionPayload = {
    taskId: params.taskId,
    requiredDispatchGenerations: params.requiredDispatchGenerations,
  };
  const planner = (
    goal: Readonly<GoalRecord>,
    intent: Readonly<DurableMutationIntent>,
    actor: Readonly<ActorContext>,
  ): MutationPlan => planLegacyAdoption(params.coordinator, goal, intent, actor);

  const submission = params.coordinator.submit(
    {
      operationId: params.operationId,
      goalId: params.goalId,
      allowedOperation: 'adopt_legacy_task',
      expectedGoalRevision: params.expectedGoalRevision,
      payload,
    },
    params.actorContext,
  );
  if (submission.outcome) return submission.outcome;
  params.coordinator.registerMutationPlanner({
    goalId: params.goalId,
    operationId: params.operationId,
    requestHash: submission.requestHash,
  }, planner);

  const outcomes = params.coordinator.drainGoal(params.goalId, undefined, params.operationId);
  const outcome = outcomes.find((candidate) => candidate.operationId === params.operationId)
    ?? params.coordinator.getOutcome(params.goalId, params.operationId);
  if (!outcome) {
    throw new MutationCoordinatorError(
      'invalid_operation',
      `Legacy adoption operation ${params.operationId} did not reach a durable outcome`,
    );
  }
  return outcome;
}
