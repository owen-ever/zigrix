import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { EventSequencer } from '../state/event-sequencer.js';
import type { ZigrixConfig } from '../config/schema.js';
import { type ActorContext, type ControlPlaneOperation, type JsonValue, type OperationReference } from '../state/control-plane-schema.js';
import { bindGoalControl, buildGoalControlChildWrite, readGoalControl, type GoalControlRecord } from '../state/goal-controls.js';
import { listGoalRecords, readGoalRecord, type GoalRecord } from '../state/goals.js';
import { listDispatchAttemptRecords } from '../state/dispatch-attempts.js';
import { MutationCoordinator, MutationPolicyDenial, mutationOperationReference, type MutationOutcome, type MutationPlanner, type MutationRequest } from '../state/mutation-coordinator.js';
import type { ZigrixPaths } from '../state/paths.js';
import { listRepositoryRecords, listWorktreeRecords, readRepositoryRecord, readWorktreeRecord } from '../state/worktrees.js';
import { bindRequiredDispatchGeneration, canonicalExecutionPlanHash, type PlanBoundRequiredDispatchGeneration } from '../state/verify.js';
import { buildTaskPlanChildWrite, readCanonicalTaskPlan } from '../state/task-plans.js';
import type { ExecutionUnit } from '../state/tasks.js';
import { taskExecutionPolicySchema, type TaskExecutionPolicy } from '../state/task-execution-policy.js';
import { LocalServiceAuthority } from './local-service-authority.js';
import { LocalFactsReceiptStore } from './local-facts-store.js';
import { DefaultWorktreeManager, MutationCoordinatorWorktreeOperationAuthority } from './worktree-manager.js';
import { buildAddEdgeMutationPlan, buildRemoveEdgeMutationPlan, buildAddTaskMutationPlan } from './task-dag.js';
import { DashboardControlService, dashboardCommandOperation, dashboardCommandOperationId } from './dashboard-control.js';
import { createLocalRuntime } from './local-runtime.js';
import { LocalDashboardRuntimeBridge } from './local-dashboard-bridge.js';
import { DASHBOARD_COMMAND_KINDS, type DashboardCommandKind } from '../state/dashboard-commands.js';
import { LocalCoreCommands } from './local-core-commands.js';
import type { CanonicalManualControlRequest } from './runtime-control-plane.js';

export type LocalControlPlaneOptions = { paths: ZigrixPaths; now?: () => Date; runtimeManifest?: unknown; agentConfiguration?: ZigrixConfig['agents'] };
export type LocalCapabilityReasonCode = 'runtime_not_configured' | 'runtime_assignment_not_configured' | 'capability_unsupported';

function json(value: unknown): JsonValue { return JSON.parse(JSON.stringify(value)) as JsonValue; }
function hash(value: unknown): string { return createHash('sha256').update(JSON.stringify(value, null, 2) + '\n').digest('hex'); }

/** One local file-backed authority composition, shared by CLI and Dashboard. */
export class LocalControlPlane {
  readonly authority: LocalServiceAuthority;
  readonly sequencer: EventSequencer;
  readonly coordinator: MutationCoordinator;
  readonly factsReceiptStore: LocalFactsReceiptStore;
  readonly worktreeManager: DefaultWorktreeManager;
  readonly dashboard: DashboardControlService;
  readonly paths: ZigrixPaths;
  readonly clock: Readonly<{ now(): string }>;
  readonly activeRuntime: ReturnType<typeof createLocalRuntime> | null;
  readonly runtimeBridge: LocalDashboardRuntimeBridge | null;
  readonly coreCommands: LocalCoreCommands;
  private readonly agentConfiguration: ZigrixConfig['agents'] | undefined;

  constructor(options: LocalControlPlaneOptions) {
    this.paths = options.paths;
    this.agentConfiguration = options.agentConfiguration;
    const now = options.now ?? (() => new Date());
    this.clock = Object.freeze({ now: () => now().toISOString() });
    this.authority = new LocalServiceAuthority(this.paths, now);
    this.sequencer = new EventSequencer(this.paths, { now: () => now().toISOString() });
    this.sequencer.state();
    const cleanupAuthorityToken = Object.freeze({});
    this.coordinator = new MutationCoordinator({
      paths: this.paths,
      actorAuthority: this.authority.actorAuthority,
      sequencingMode: 'canonical',
      eventSequencer: this.sequencer,
      cleanupAuthorityToken,
      now,
    });
    this.factsReceiptStore = new LocalFactsReceiptStore(this.paths);
    const worktreeAuthority = new MutationCoordinatorWorktreeOperationAuthority({
      paths: this.paths,
      coordinator: this.coordinator,
      capabilityProvider: this.authority,
      clock: { now: () => now().toISOString() },
      cleanupAuthorityToken,
    });
    this.worktreeManager = new DefaultWorktreeManager({
      runner: (invocation) => { invocation.effectAuthority.assertOwned(); return invocation.execute(); },
      worktreeRoot: path.join(this.paths.baseDir, 'runtime-worktrees'),
      authority: worktreeAuthority,
      now,
      readRepositoryRecord: (id) => readRepositoryRecord(this.paths, id),
      readWorktreeRecord: (id) => readWorktreeRecord(this.paths, id),
      readGoalRecord: (id) => readGoalRecord(this.paths, id),
    });
    this.activeRuntime = options.runtimeManifest === undefined ? null : createLocalRuntime(this, options.runtimeManifest, this.agentConfiguration);
    this.runtimeBridge = this.activeRuntime === null ? null : new LocalDashboardRuntimeBridge(this, this.activeRuntime);
    this.coreCommands = new LocalCoreCommands(this);
    this.dashboard = new DashboardControlService({
      paths: this.paths,
      sequencer: this.sequencer,
      actorAuthority: this.authority.actorAuthority,
      recoverPending: false,
      consumers: [this.coreCommands, ...(this.runtimeBridge === null ? [] : [this.runtimeBridge])],
      effectVerifier: { verifierId: 'local-control-effects', verifyApplied: (command, proof) =>
        command.consumerId === this.coreCommands.consumerId ? this.coreCommands.verifyApplied(command, proof)
          : this.runtimeBridge?.verifyApplied(command, proof) ?? false },
      actorContextProvider: {
        issue: (request) => this.authority.administrator(request.goalId, request.operation, request.operationId),
      },
      now,
    });
    // Core consumers need no service loop. Recover durable handoffs immediately
    // after all consumers and their independent verifier are constructed.
    this.dashboard.recoverPending([...this.coreCommands.kinds,
      ...DASHBOARD_COMMAND_KINDS.filter((kind) => !this.dashboard.capabilities()[kind].enabled)]);
  }

  list(): GoalRecord[] { return listGoalRecords(this.paths); }

  capabilities() {
    return Object.fromEntries(Object.entries(this.dashboard.capabilities()).map(([kind, capability]) => [kind, {
      ...capability,
      reasonCode: capability.enabled ? null : this.activeRuntime === null ? 'runtime_not_configured'
        : kind === 'reassign_runtime' && this.activeRuntime.assignments.length === 0 ? 'runtime_assignment_not_configured' : 'capability_unsupported',
    }])) as Record<DashboardCommandKind, { enabled: boolean; reason: string | null; reasonCode: LocalCapabilityReasonCode | null }>;
  }

  runtime(manifest: unknown) { return createLocalRuntime(this, manifest, this.agentConfiguration); }

  async tick(): Promise<void> {
    if (this.activeRuntime === null) throw new Error('capability_unsupported: no local runtime configured');
    await this.activeRuntime.service.tick();
  }

  private reconciliation: Promise<void> | null = null;

  reconcileCommands(): Promise<void> {
    if (this.reconciliation !== null) return this.reconciliation;
    this.dashboard.recoverPending();
    if (this.runtimeBridge === null) return Promise.resolve();
    this.reconciliation = (async () => {
      await this.runtimeBridge?.reconcile(this.dashboard);
      this.dashboard.recoverPending();
    })().finally(() => { this.reconciliation = null; });
    return this.reconciliation;
  }

  inspect(goalId: string) {
    this.coordinator.recoverGoal(goalId);
    return {
      goal: this.goal(goalId),
      attempts: listDispatchAttemptRecords(this.paths).filter((attempt) => attempt.goalId === goalId),
      worktrees: listWorktreeRecords(this.paths).filter((worktree) => worktree.ownership.goalId === goalId),
      repositories: listRepositoryRecords(this.paths).filter((repository) => repository.bindings.some((binding) => binding.goalId === goalId)),
      commands: this.dashboard.list().filter((command) => command.request.goalId === goalId),
      controls: readGoalControl(this.paths, goalId),
      taskPlans: this.goal(goalId).taskMemberships.flatMap(member => {
        const plan = readCanonicalTaskPlan(this.paths, goalId, member.taskId);
        return plan === null ? [] : [plan];
      }),
    };
  }

  createGoal(goalId: string, coordinatorAgentId: string, operationId = randomUUID()): GoalRecord {
    const actor = this.authority.administrator(goalId, 'create_goal', operationId);
    const reference: OperationReference = {
      operationId, goalId, allowedOperation: 'create_goal',
      actor: { actorKind: actor.actorKind, principalId: actor.principalId, bindingGeneration: actor.bindingGeneration },
      expectedGoalRevision: 0, ingressSeq: null, submittedAt: actor.issuedAt,
    };
    const goal: GoalRecord = {
      schemaVersion: 1, kind: 'goal', goalId, revision: 0, status: 'open',
      taskMemberships: [], dagEdges: [], approvals: [], legacyProvenance: [],
      coordinatorBinding: { coordinatorAgentId, bindingGeneration: 1, changedBy: reference, changedAt: actor.issuedAt },
      administratorBindingGeneration: 1, createdAt: actor.issuedAt, updatedAt: actor.issuedAt,
    };
    this.commit({ operationId, goalId, allowedOperation: 'create_goal', expectedGoalRevision: 0, payload: json(goal) }, actor,
      () => { throw new Error('create_goal must use the coordinator absent-base planner'); });
    return this.goal(goalId);
  }

  edge(goalId: string, prerequisiteTaskId: string, dependentTaskId: string, expectedRevision: number, remove = false, operationId = randomUUID()) {
    const operation = remove ? 'remove_edge' : 'add_edge';
    return this.commit({ operationId, goalId, allowedOperation: operation, expectedGoalRevision: expectedRevision,
      payload: { prerequisiteTaskId, dependentTaskId } }, this.authority.administrator(goalId, operation, operationId),
    remove ? buildRemoveEdgeMutationPlan : buildAddEdgeMutationPlan);
  }

  addTask(goalId: string, taskId: string, executionUnits: ExecutionUnit[], expectedRevision: number, operationId = randomUUID(), policy?: TaskExecutionPolicy) {
    const executionPolicy = policy === undefined ? undefined : taskExecutionPolicySchema.parse(policy);
    const requiredUnitIds = executionUnits.map((unit) => unit.id);
    const executionPlanHash = canonicalExecutionPlanHash({ taskId, executionUnits, executionPolicy }, requiredUnitIds);
    if (executionPlanHash === null) throw new Error('invalid_execution_plan');
    const actor = this.authority.administrator(goalId, 'add_task', operationId);
    return this.commit({ operationId, goalId, allowedOperation: 'add_task', expectedGoalRevision: expectedRevision,
      payload: { taskId, lifecycle: 'pending', requiredUnitIds, executionPlanHash, executionPlanVersion: 1 } }, actor,
    (goal, intent, verifiedActor) => {
      const plan = buildAddTaskMutationPlan(goal, intent, verifiedActor);
      return { ...plan, childWrites: [buildTaskPlanChildWrite(this.paths, {
        schemaVersion: 1, kind: 'canonical_task_plan', goalId, taskId, requiredUnitIds, executionUnits,
        executionPlanHash, executionPlanVersion: 1, changedBy: mutationOperationReference(intent, verifiedActor),
        ...(executionPolicy === undefined ? {} : { executionPolicy }),
      })] };
    });
  }

  verify(goalId: string, taskId: string, expectedRevision: number) {
    return this.coordinator.verifyCompletion({ goalId, taskId, expectedGoalRevision: expectedRevision,
      requiredDispatchGenerations: this.requiredGenerations(goalId, taskId) });
  }

  applyOwnerMetadata(goalId: string, taskId: string, unitId: string, ownerId: string, expectedPlanVersion: number,
    expectedRevision: number, commandId: string, operationId: string, principalId: string, administratorGeneration: number) {
    const plan = readCanonicalTaskPlan(this.paths, goalId, taskId);
    if (!plan || plan.executionPlanVersion !== expectedPlanVersion) throw new MutationPolicyDenial('execution_plan_changed', 'The prepared task plan changed');
    if (!plan.executionUnits.some((unit) => unit.id === unitId)) throw new MutationPolicyDenial('unit_not_found', 'The execution unit does not exist');
    const units = plan.executionUnits.map((unit) => unit.id === unitId ? { ...unit, owner: ownerId } : unit);
    const executionPlanHash = canonicalExecutionPlanHash({ taskId, executionUnits: units, executionPolicy: plan.executionPolicy }, plan.requiredUnitIds);
    if (!executionPlanHash) throw new Error('invalid_execution_plan');
    return this.commit({ operationId, goalId, allowedOperation: 'update_goal', expectedGoalRevision: expectedRevision,
      payload: { kind: 'owner_metadata_reassignment', commandId, taskId, unitId, ownerId, expectedPlanVersion } },
    this.authority.administrator(goalId, 'update_goal', operationId, principalId), (goal, intent, actor) => {
      if (goal.administratorBindingGeneration !== administratorGeneration) throw new MutationPolicyDenial('actor_generation_revoked', 'Prepared Administrator authority was revoked');
      const member = goal.taskMemberships.find((candidate) => candidate.taskId === taskId);
      if (member?.lifecycle !== 'pending' || member.executionPlan?.executionPlanVersion !== expectedPlanVersion
        || listDispatchAttemptRecords(this.paths).some((attempt) => attempt.goalId === goalId && attempt.taskId === taskId && ['queued', 'running'].includes(attempt.status))) {
        throw new MutationPolicyDenial('runtime_reassignment_required', 'Owner metadata changes require a pending task without an active runtime');
      }
      const changedBy = mutationOperationReference(intent, actor);
      const version = plan.executionPlanVersion + 1;
      const result = { commandId, taskId, unitId, ownerId, executionPlanHash, executionPlanVersion: version, previousVersion: expectedPlanVersion };
      return { goal: { ...goal, revision: goal.revision + 1, updatedAt: intent.submittedAt,
        taskMemberships: goal.taskMemberships.map((candidate) => candidate.taskId === taskId
          ? { ...candidate, executionPlan: { executionPlanHash, executionPlanVersion: version, changedBy } } : candidate) },
        childWrites: [buildTaskPlanChildWrite(this.paths, { ...plan, executionPlanHash, executionPlanVersion: version, executionUnits: units, changedBy })],
        result, event: { type: 'owner_metadata_reassigned', ...result } };
    });
  }

  authorizeRuntimeControl(request: Omit<CanonicalManualControlRequest, 'supervisorFence'>, principalId: string, administratorGeneration: number) {
    const goal = this.goal(request.previousContext.goalId);
    const payload = json({ kind: 'runtime_manual_control_authorization', operationId: request.operationId, controlKind: request.kind,
      previousContext: request.previousContext, targetAgentId: request.targetAgentId ?? null });
    return this.commit({ operationId: request.authorizationOperationId, goalId: goal.goalId, allowedOperation: request.kind,
      expectedGoalRevision: goal.revision, payload }, this.authority.administrator(goal.goalId, request.kind, request.authorizationOperationId, principalId),
    (current, intent) => {
      if (current.administratorBindingGeneration !== administratorGeneration) throw new MutationPolicyDenial('actor_generation_revoked', 'Prepared Administrator authority was revoked');
      return { goal: { ...current, revision: current.revision + 1, updatedAt: intent.submittedAt },
        result: payload, event: { type: 'runtime_manual_control_authorized', operationId: request.operationId } };
    });
  }

  applyRuntimeAssignment(input: { goalId: string; taskId: string; runtimeId: string; ownerAgentId: string; commandId: string;
    requestHash: string; operationId: string; principalId: string; administratorGeneration: number; manualOperationIds: string[] }) {
    const plan = readCanonicalTaskPlan(this.paths, input.goalId, input.taskId);
    if (!plan) throw new MutationPolicyDenial('execution_plan_changed', 'The canonical task plan is missing');
    const cancelled = input.manualOperationIds.map((operationId) => this.activeRuntime?.controlPlane.getManualControl(operationId));
    if (cancelled.some((saga) => !saga || saga.request.kind !== 'reassign_runtime' || saga.request.targetAgentId !== input.ownerAgentId
      || saga.request.previousContext.goalId !== input.goalId || saga.request.previousContext.taskId !== input.taskId
      || saga.cancellationResult === null || !['cancelled', 'already_terminal'].includes(saga.cancellationResult.status))) {
      throw new MutationPolicyDenial('runtime_cancellation_failed', 'Exact runtime cancellation receipts must precede owner reassignment');
    }
    const unitIds = cancelled.map((saga) => saga!.request.previousContext.unitId);
    const goal = this.goal(input.goalId);
    return this.commit({ operationId: input.operationId, goalId: goal.goalId, allowedOperation: 'reassign_runtime', expectedGoalRevision: goal.revision,
      payload: json(input) }, this.authority.administrator(goal.goalId, 'reassign_runtime', input.operationId, input.principalId), (current, intent, actor) => {
      if (current.administratorBindingGeneration !== input.administratorGeneration) throw new MutationPolicyDenial('actor_generation_revoked', 'Prepared Administrator authority was revoked');
      const member = current.taskMemberships.find((candidate) => candidate.taskId === input.taskId);
      if (member?.executionPlan?.executionPlanVersion !== plan.executionPlanVersion
        || cancelled.some((saga) => saga!.request.previousContext.executionPlanVersion !== plan.executionPlanVersion)
        || listDispatchAttemptRecords(this.paths).some((attempt) => attempt.goalId === input.goalId && attempt.taskId === input.taskId && ['queued', 'running'].includes(attempt.status))) {
        throw new MutationPolicyDenial('execution_plan_changed', 'Runtime ownership can change only after exact cancellation of the prepared plan');
      }
      const changedBy = mutationOperationReference(intent, actor);
      const executionUnits = plan.executionUnits.map((unit) => unitIds.includes(unit.id) ? { ...unit, owner: input.ownerAgentId } : unit);
      const executionPlanHash = canonicalExecutionPlanHash({ taskId: input.taskId, executionUnits, executionPolicy: plan.executionPolicy }, plan.requiredUnitIds)!;
      const executionPlanVersion = plan.executionPlanVersion + 1;
      const previousControl = readGoalControl(this.paths, input.goalId);
      if (previousControl && previousControl.pause.state !== 'running') throw new MutationPolicyDenial('goal_paused', 'Runtime reassignment cannot clear a pause');
      const state: GoalControlRecord = { schemaVersion: 1, kind: 'goal_control', goalId: input.goalId, version: (previousControl?.version ?? 0) + 1,
        pause: previousControl?.pause ?? { state: 'running', commandId: null }, gates: previousControl?.gates ?? [], changedBy,
        runtimeAssignments: [...(previousControl?.runtimeAssignments ?? []).filter((assignment) => assignment.taskId !== input.taskId),
          { taskId: input.taskId, runtimeId: input.runtimeId, changedBy }] };
      const controlState = bindGoalControl(state);
      const result = { commandId: input.commandId, requestHash: input.requestHash, phase: 'runtime_assignment', runtimeId: input.runtimeId,
        ownerAgentId: input.ownerAgentId, taskId: input.taskId, unitIds, executionPlanHash, executionPlanVersion,
        controlVersion: state.version, controlHash: controlState.sha256 };
      return { goal: { ...current, revision: current.revision + 1, updatedAt: intent.submittedAt, controlState,
        taskMemberships: current.taskMemberships.map((candidate) => candidate.taskId === input.taskId
          ? { ...candidate, executionPlan: { executionPlanHash, executionPlanVersion, changedBy } } : candidate) },
        childWrites: [buildTaskPlanChildWrite(this.paths, { ...plan, executionUnits, executionPlanHash, executionPlanVersion, changedBy }),
          buildGoalControlChildWrite(this.paths, state)], result, event: { type: 'dashboard_runtime_control_changed', ...result } };
    });
  }

  createDecisionGate(goalId: string, taskId: string, gateId: string, expectedRevision: number, operationId = randomUUID()) {
    return this.updateControlState({ goalId, expectedRevision, operationId, operation: 'update_goal',
      payload: { taskId, gateId }, eventType: 'decision_gate_created' }, (state, goal, changedBy) => {
      if (!goal.taskMemberships.some((member) => member.taskId === taskId)) throw new MutationPolicyDenial('task_not_found', 'DecisionGate task is not a member of the Goal');
      if (state.gates.some((gate) => gate.gateId === gateId)) throw new MutationPolicyDenial('gate_already_exists', 'DecisionGate identity already exists');
      return { ...state, gates: [...state.gates, { gateId, taskId, state: 'open', resolution: null, createdBy: changedBy, resolvedBy: null }] };
    });
  }

  applyGateResolution(goalId: string, taskId: string, gateId: string, resolution: 'approved' | 'rejected', note: string | null,
    expectedVersion: number, expectedRevision: number, commandId: string, operationId: string, principalId: string, administratorGeneration: number) {
    return this.updateControlState({ goalId, expectedRevision, operationId, operation: 'resolve_gate', principalId, administratorGeneration,
      payload: { commandId, taskId, gateId, resolution, note, expectedVersion }, eventType: 'decision_gate_resolved' }, (state, _goal, changedBy) => {
      if (state.version !== expectedVersion) throw new MutationPolicyDenial('goal_control_changed', 'The prepared Goal control state changed');
      const gate = state.gates.find((candidate) => candidate.gateId === gateId && candidate.taskId === taskId);
      if (!gate) throw new MutationPolicyDenial('gate_not_found', 'DecisionGate does not exist for the task');
      if (gate.state !== 'open') throw new MutationPolicyDenial('gate_not_open', 'DecisionGate is no longer open');
      return { ...state, gates: state.gates.map((candidate) => candidate === gate
        ? { ...candidate, state: 'resolved', resolution, resolvedBy: changedBy } : candidate) };
    });
  }

  updateControlState(input: { goalId: string; expectedRevision: number; operationId: string; operation: ControlPlaneOperation;
    principalId?: string; administratorGeneration?: number; payload: { [key: string]: JsonValue }; eventType: string; goalStatus?: 'open' | 'paused' },
  update: (state: GoalControlRecord, goal: GoalRecord, changedBy: OperationReference) => GoalControlRecord) {
    return this.commit({ operationId: input.operationId, goalId: input.goalId, allowedOperation: input.operation,
      expectedGoalRevision: input.expectedRevision, payload: input.payload },
    this.authority.administrator(input.goalId, input.operation, input.operationId, input.principalId), (goal, intent, actor) => {
      if (input.administratorGeneration !== undefined && goal.administratorBindingGeneration !== input.administratorGeneration) {
        throw new MutationPolicyDenial('actor_generation_revoked', 'Prepared Administrator authority was revoked');
      }
      const changedBy = mutationOperationReference(intent, actor);
      const previous = readGoalControl(this.paths, goal.goalId);
      const state = update(previous ?? { schemaVersion: 1, kind: 'goal_control', goalId: goal.goalId, version: 0,
        pause: { state: 'running', commandId: null }, gates: [], runtimeAssignments: [], changedBy }, goal, changedBy);
      const next: GoalControlRecord = { ...state, version: (previous?.version ?? 0) + 1, changedBy };
      const binding = bindGoalControl(next);
      const result = { ...input.payload, controlVersion: next.version, previousVersion: previous?.version ?? 0, controlHash: binding.sha256 };
      return { goal: { ...goal, ...(input.goalStatus === undefined ? {} : { status: input.goalStatus }),
        revision: goal.revision + 1, updatedAt: intent.submittedAt, controlState: binding },
        childWrites: [buildGoalControlChildWrite(this.paths, next)], result, event: { type: input.eventType, ...result } };
    });
  }

  propose(goalId: string, taskId: string, expectedRevision: number, operationId = randomUUID()) {
    const actor = this.authority.issue({ operationId, goalId, allowedOperation: 'propose_completion', expectedGoalRevision: expectedRevision });
    return this.commit({ operationId, goalId, allowedOperation: 'propose_completion', expectedGoalRevision: expectedRevision,
      payload: { taskId } }, actor, (goal, intent) => {
      const verification = this.verify(goalId, taskId, goal.revision);
      if (!verification.eligible) throw new MutationPolicyDenial(verification.code, JSON.stringify(verification));
      return {
        goal: { ...goal, revision: goal.revision + 1, updatedAt: intent.submittedAt,
          taskMemberships: goal.taskMemberships.map((member) => member.taskId === taskId ? { ...member, lifecycle: 'terminal_reported' as const } : member) },
        result: { taskId, verificationHash: verification.verificationHash, executionPlanHash: verification.executionPlanHash, executionPlanVersion: verification.executionPlanVersion },
        event: { type: 'completion_proposed', taskId, verificationHash: verification.verificationHash },
      };
    });
  }

  approve(goalId: string, taskId: string, proposalOperationId: string, expectedRevision: number, operationId = randomUUID()) {
    const proposal = this.coordinator.getCommittedReceipt(goalId, proposalOperationId);
    const actor = this.authority.issue({ operationId, goalId, allowedOperation: 'approve_completion', expectedGoalRevision: expectedRevision });
    return this.commit({ operationId, goalId, allowedOperation: 'approve_completion', expectedGoalRevision: expectedRevision,
      payload: { taskId, proposalOperationId } }, actor, (goal, intent, verifiedActor) => {
      if (proposal?.intent.allowedOperation !== 'propose_completion'
        || (proposal.intent.payload as { taskId?: unknown }).taskId !== taskId) throw new MutationPolicyDenial('completion_proposal_required', 'A verified completion proposal is required');
      const verification = this.verify(goalId, taskId, goal.revision);
      if (!verification.eligible) throw new MutationPolicyDenial(verification.code, JSON.stringify(verification));
      const proposed = proposal.result as { verificationHash?: unknown };
      if (proposed.verificationHash !== verification.verificationHash) throw new MutationPolicyDenial('completion_proposal_stale', 'Completion inputs changed after proposal');
      const reference = mutationOperationReference(intent, verifiedActor);
      const memberships = goal.taskMemberships.map((member) => member.taskId === taskId ? { ...member, lifecycle: 'completed' as const } : member);
      const approval = {
        approvalId: 'approval-' + operationId, taskId, proposalOperationId, approvalOperationId: operationId,
        coordinatorAgentId: verifiedActor.principalId, coordinatorBindingGeneration: verifiedActor.bindingGeneration,
        goalRevision: goal.revision, verificationHash: verification.verificationHash,
        executionPlanHash: verification.executionPlanHash, executionPlanVersion: verification.executionPlanVersion,
        decisionSnapshotHash: verification.decisionSnapshot.snapshotHash, approvedBy: reference, approvedAt: intent.submittedAt,
      };
      return {
        goal: { ...goal, revision: goal.revision + 1, updatedAt: intent.submittedAt, taskMemberships: memberships,
          status: memberships.every((member) => member.lifecycle === 'completed') ? 'completed' : goal.status,
          approvals: [...goal.approvals, approval] },
        result: json(approval), event: { type: 'completion_approved', taskId, approvalId: approval.approvalId },
        completionProof: {
          operationId, goalRevision: goal.revision, taskId, purpose: 'completion',
          requiredDispatchGenerations: this.requiredGenerations(goalId, taskId),
          verificationHash: verification.verificationHash, executionPlanHash: verification.executionPlanHash,
          executionPlanVersion: verification.executionPlanVersion,
          evidenceHashes: verification.evidenceRefs.map(({ evidenceId, sha256 }) => ({ evidenceId, sha256 })),
          actorContext: verifiedActor, decisionSnapshot: verification.decisionSnapshot,
        },
      };
    });
  }

  cleanup(worktreeId: string, operationId = randomUUID()) {
    const worktree = readWorktreeRecord(this.paths, worktreeId);
    if (worktree === null) throw new Error('worktree_not_found');
    return this.worktreeManager.cleanup({ worktreeId, operationId, expectedCanonicalHash: hash(worktree) });
  }

  submitDashboard(request: Parameters<DashboardControlService['submit']>[0], authenticatedPrincipalId = 'local-administrator') {
    const command = request as { goalId: string; kind: Parameters<typeof dashboardCommandOperation>[0]; commandId: string };
    this.dashboard.submit(request, this.authority.administrator(command.goalId, dashboardCommandOperation(command.kind),
      dashboardCommandOperationId(command.commandId, 'accepted'), authenticatedPrincipalId));
    this.dashboard.recoverPending();
    return this.dashboard.get(command.commandId)!;
  }

  private goal(goalId: string): GoalRecord {
    const goal = readGoalRecord(this.paths, goalId);
    if (goal === null) throw new Error('goal_not_found');
    return goal;
  }

  private requiredGenerations(goalId: string, taskId: string): Record<string, PlanBoundRequiredDispatchGeneration> {
    const member = readGoalRecord(this.paths, goalId)?.taskMemberships.find((candidate) => candidate.taskId === taskId);
    if (member?.executionPlan === undefined) return {};
    const attempts = listDispatchAttemptRecords(this.paths).filter((attempt) => attempt.goalId === goalId && attempt.taskId === taskId);
    return Object.fromEntries(member.requiredUnitIds.flatMap((unitId) => {
      const attempt = attempts.filter((candidate) => candidate.unitId === unitId).sort((a, b) => b.dispatchGeneration - a.dispatchGeneration)[0];
      if (attempt === undefined) return [];
      return [[unitId, bindRequiredDispatchGeneration({ dispatchId: attempt.dispatchId, dispatchGeneration: attempt.dispatchGeneration }, member.executionPlan!)]];
    }));
  }

  private commit(request: MutationRequest, actor: ActorContext, planner: MutationPlanner): MutationOutcome {
    const submission = this.coordinator.submit(request, actor);
    const outcome = submission.outcome ?? this.coordinator.drainGoal(request.goalId, planner, request.operationId)
      .find((result) => result.operationId === request.operationId);
    if (outcome?.status !== 'committed') throw Object.assign(new Error('canonical_mutation_rejected: ' + JSON.stringify(outcome)),
      { code: outcome?.code ?? 'canonical_mutation_rejected' });
    return outcome;
  }
}

export function createLocalControlPlane(options: LocalControlPlaneOptions): LocalControlPlane {
  return new LocalControlPlane(options);
}
