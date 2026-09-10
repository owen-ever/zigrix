import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { type JsonValue, expectRecord, expectExactKeys, expectString, expectSafeInteger, readCanonicalJsonFile, withCanonicalStoreLock, writeCanonicalJsonFileAtomic } from '../state/control-plane-schema.js';
import { type DispatchContext, validateDispatchContext } from './dispatch.js';
import { listDispatchAttemptRecords, readDispatchAttemptRecord } from '../state/dispatch-attempts.js';
import { readCanonicalTaskPlan, resolveTaskPlanPath, validateCanonicalTaskPlanRecord } from '../state/task-plans.js';
import { readGoalControl, goalControlHash, resolveGoalControlPath, validateGoalControlRecord } from '../state/goal-controls.js';
import { MutationPolicyDenial } from '../state/mutation-coordinator.js';
import { type DashboardCommandRecord, type DashboardCommandAcknowledgement, type DashboardObservableEffectProof, validateDashboardCommandAcknowledgement } from '../state/dashboard-commands.js';
import { readGoalRecord } from '../state/goals.js';
import type { LocalControlPlane } from './local-control-plane.js';
import type { createLocalRuntime } from './local-runtime.js';
import { type DashboardCommandConsumer, type DashboardCommandConsumerPreparation, type DashboardCommandConsumerDelivery,
  type DashboardCommandEffectVerifier, type DashboardControlService } from './dashboard-control.js';
import { canonicalRuntimeOperationId, type CanonicalManualControlRequest } from './runtime-control-plane.js';
import { type RuntimeEffectClaim, type RuntimeRetryDispatch, validateRuntimeSupervisorLeaseReceipt } from './supervisor.js';
import { createLocalExecutionStore } from '../runtime/local-process-adapter.js';
import { type RuntimeEffectAcknowledgement, type RuntimeCancellationResult, type AdapterDispatchHandle, validateAdapterDispatchHandle } from '../runtime/adapter.js';

type BridgeRecord = { schemaVersion: 1; commandId: string; requestHash: string; claims: RuntimeEffectClaim[]; acknowledgement: DashboardCommandAcknowledgement | null };
type Runtime = ReturnType<typeof createLocalRuntime>;
type ControlTarget = { context: DispatchContext; handle: AdapterDispatchHandle };
type ControlOutbox = { schemaVersion: 1; commandId: string; requestHash: string; principalId: string; administratorGeneration: number;
  goalControlVersion: number; targets: ControlTarget[]; assignment: { runtimeId: string; ownerAgentId: string } | null;
  acknowledgement: DashboardCommandAcknowledgement | null };
type ControlObservation = { commandId: string; requestHash: string; cancellations: RuntimeCancellationResult[];
  replacements: RuntimeRetryDispatch[]; controlReceipts: Array<{ operationId: string; receiptHash: string }> };
function denied(code: string, message: string): Error { return new MutationPolicyDenial(code, message); }
function hash(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

/** Durable next-start delivery. An adapter queue receipt is deliberately not an applied acknowledgement. */
export class LocalDashboardRuntimeBridge implements DashboardCommandConsumer, DashboardCommandEffectVerifier {
  readonly consumerId = 'local-one-shot-next-start';
  readonly verifierId = 'local-one-shot-next-start-receipts';
  readonly generation = 1;
  get kinds() {
    return this.runtime.assignments.length === 0
      ? ['follow_up', 'pause', 'resume', 'retry'] as const
      : ['follow_up', 'pause', 'resume', 'retry', 'reassign_runtime'] as const;
  }

  constructor(private readonly control: LocalControlPlane, private readonly runtime: Runtime) {}

  prepare(command: Readonly<DashboardCommandRecord>): DashboardCommandConsumerPreparation {
    if (command.request.kind !== 'follow_up') return this.prepareControl(command);
    const record = this.withRecord(command, (existing) => {
      if (existing !== null) return existing;
      const units = this.runtime.supervisor.getState().units.filter((unit) => unit.goalId === command.request.goalId
        && (command.request.taskId === null || unit.taskId === command.request.taskId) && unit.status === 'active');
      if (units.length === 0) throw new Error('capability_unsupported: no active next-start instruction target');
      const claims = units.map((unit): RuntimeEffectClaim => {
        const attempt = unit.attempts[unit.attempts.length - 1]!;
        const effectId = command.request.commandId + ':' + hash(attempt.context);
        return { claimId: effectId, context: attempt.context, handle: attempt.handle, effect: {
          effectId, goalId: unit.goalId, taskId: unit.taskId, unitId: unit.unitId,
          dispatchId: attempt.context.dispatchId, dispatchGeneration: attempt.context.dispatchGeneration,
          kind: 'instruction', delivery: 'next_start', instruction: (command.request.payload as { message: string }).message,
          createdAt: command.acceptedAt,
        } };
      });
      return { schemaVersion: 1, commandId: command.request.commandId, requestHash: command.requestHash, claims, acknowledgement: null };
    });
    const context = record.claims[0]!.context;
    return { targetDispatch: { dispatchId: context.dispatchId, dispatchGeneration: context.dispatchGeneration } };
  }

  deliver(command: Readonly<DashboardCommandRecord>): DashboardCommandConsumerDelivery {
    if (command.request.kind !== 'follow_up') {
      return { acknowledgement: this.controlRecord(command).acknowledgement };
    }
    const record = this.withRecord(command, (existing) => {
      if (!existing) throw new Error('next_start_preparation_missing');
      return existing;
    });
    if (record.acknowledgement) return { acknowledgement: record.acknowledgement };
    for (const claim of record.claims) {
      const effect = this.runtime.supervisor.getState().effects.find((candidate) => candidate.claimId === claim.claimId);
      if (!effect) {
        this.runtime.controlPlane.authorizeEffect(claim);
        this.runtime.supervisor.queueEffect(claim);
      }
    }
    const effects = record.claims.map((claim) => this.runtime.supervisor.getState().effects.find((effect) => effect.claimId === claim.claimId)!);
    if (effects.some((effect) => effect.status === 'queued' || effect.status === 'acknowledgement_pending')) return { acknowledgement: null };
    const context = record.claims[0]!.context;
    const target = { dispatchId: context.dispatchId, dispatchGeneration: context.dispatchGeneration };
    if (effects.some((effect) => effect.status !== 'applied')) {
      const acknowledgement: DashboardCommandAcknowledgement = {
        commandId: command.request.commandId, consumerId: this.consumerId, consumerGeneration: this.generation, ...target,
        acknowledgementId: canonicalRuntimeOperationId(command.request.commandId, 'dashboard-rejected'),
        outcome: 'rejected', acknowledgedAt: this.control.clock.now(), effectProof: null,
      };
      this.withRecord(command, () => ({ ...record, acknowledgement }));
      return { acknowledgement };
    }
    const receipts = effects.map((effect) => {
      const operationId = canonicalRuntimeOperationId(effect.acknowledgementOperationId, 'effect-acknowledgement');
      const receipt = this.control.coordinator.getCommittedReceipt(command.request.goalId, operationId);
      if (!receipt || receipt.intent.allowedOperation !== 'acknowledge_effect'
        || (receipt.intent.payload as { acknowledgement?: unknown }).acknowledgement === undefined
        || hash((receipt.intent.payload as { acknowledgement: unknown }).acknowledgement) !== hash(effect.acknowledgement)) {
        throw new Error('applied_effect_lacks_exact_canonical_receipt');
      }
      return { operationId, receiptHash: hash(receipt) };
    });
    const operationId = canonicalRuntimeOperationId(command.request.commandId, 'dashboard-observed-effects');
    let committed = this.control.coordinator.getCommittedReceipt(command.request.goalId, operationId);
    const payload = { commandId: command.request.commandId, requestHash: command.requestHash, receipts };
    if (!committed) {
      const goal = readGoalRecord(this.control.paths, command.request.goalId);
      if (!goal) throw new Error('goal_not_found');
      const actor = this.control.authority.issue({ operationId, goalId: goal.goalId, allowedOperation: 'acknowledge_effect', expectedGoalRevision: goal.revision });
      this.control.coordinator.submit({ operationId, goalId: goal.goalId, allowedOperation: 'acknowledge_effect', expectedGoalRevision: goal.revision, payload }, actor);
      const outcomes = this.control.coordinator.drainGoal(goal.goalId, (current, intent) => ({
        goal: { ...current, revision: current.revision + 1, updatedAt: intent.submittedAt },
        result: payload, event: { type: 'dashboard_runtime_effects_observed', ...payload },
      }), operationId);
      if (outcomes.find((outcome) => outcome.operationId === operationId)?.status !== 'committed') throw new Error('effect_observation_not_committed');
      committed = this.control.coordinator.getCommittedReceipt(goal.goalId, operationId);
    }
    if (!committed || hash(committed.result) !== hash(payload)) throw new Error('effect_observation_receipt_mismatch');
    const acknowledgement: DashboardCommandAcknowledgement = {
      commandId: command.request.commandId, consumerId: this.consumerId, consumerGeneration: this.generation, ...target,
      acknowledgementId: operationId, outcome: 'applied', acknowledgedAt: committed.committedAt,
      effectProof: { schemaVersion: 1, commandId: command.request.commandId, requestHash: command.requestHash,
        commandRevision: command.status === 'queued' ? command.revision : command.revision - 1,
        goalId: command.request.goalId, committedGoalRevision: committed.committedRevision,
        consumerId: this.consumerId, consumerGeneration: this.generation, ...target,
        effectOperationId: operationId, effectEventId: committed.sequencerCommitProof.durableSequence, evidenceHash: hash(receipts) },
    };
    this.withRecord(command, () => ({ ...record, acknowledgement }));
    return { acknowledgement };
  }

  verifyApplied(command: Readonly<DashboardCommandRecord>, proof: Readonly<DashboardObservableEffectProof>): boolean {
    if (command.request.kind !== 'follow_up') return this.verifyControl(command, proof);
    if (proof.commandId !== command.request.commandId || proof.requestHash !== command.requestHash || proof.goalId !== command.request.goalId
      || proof.consumerId !== this.consumerId || proof.consumerGeneration !== this.generation || proof.targetCore !== undefined
      || command.targetDispatch === null || proof.dispatchId !== command.targetDispatch.dispatchId
      || proof.dispatchGeneration !== command.targetDispatch.dispatchGeneration) return false;
    const record = this.withRecord(command, (existing) => {
      if (!existing) throw new Error('next_start_preparation_missing');
      return existing;
    });
    const store = createLocalExecutionStore(this.runtime.adapter.getCompositionIdentity().durableStorePath);
    const committed = this.control.coordinator.getCommittedReceipt(command.request.goalId, proof.effectOperationId);
    if (!committed || committed.intent.allowedOperation !== 'acknowledge_effect'
      || committed.event.type !== 'dashboard_runtime_effects_observed'
      || committed.committedRevision !== proof.committedGoalRevision || committed.sequencerCommitProof.durableSequence !== proof.effectEventId) return false;
    const result = committed.result as { commandId?: string; requestHash?: string; receipts?: Array<{ operationId: string; receiptHash: string }> };
    if (result.commandId !== command.request.commandId || result.requestHash !== command.requestHash || !Array.isArray(result.receipts)
      || result.receipts.length !== record.claims.length || hash(result.receipts) !== proof.evidenceHash) return false;
    return result.receipts.every((reference, index) => {
      const receipt = this.control.coordinator.getCommittedReceipt(command.request.goalId, reference.operationId);
      const acknowledgement = (receipt?.intent.payload as { acknowledgement?: RuntimeEffectAcknowledgement } | undefined)?.acknowledgement;
      const claim = record.claims[index]!;
      const observed = [...store.effectOperations.values()].find((operation) => operation.appliedReceipt?.effectId === claim.effect.effectId);
      const successor = store.recordsForAdapter(this.runtime.adapter.adapterId).find((execution) => execution.contextDigest === observed?.nextStart?.consumedByContextDigest);
      const start = successor === undefined ? null : this.runtime.controlPlane.getDispatchStart(successor.handle.dispatchId, successor.handle.dispatchGeneration);
      return receipt !== null && receipt.intent.allowedOperation === 'acknowledge_effect' && hash(receipt) === reference.receiptHash
        && acknowledgement?.status === 'applied' && acknowledgement.effectId === claim.effect.effectId
        && acknowledgement.dispatchId === claim.context.dispatchId && acknowledgement.dispatchGeneration === claim.context.dispatchGeneration
        && successor?.startReceipt !== null && successor?.startReceipt !== undefined
        && start?.phase === 'registered' && hash(start.startReceipt) === hash(successor.startReceipt)
        && successor.contextDigest === hash(start.context)
        && start.context.goalId === claim.context.goalId && start.context.taskId === claim.context.taskId
        && start.context.unitId === claim.context.unitId && start.context.dispatchGeneration > claim.context.dispatchGeneration
        && start.context.acknowledgedNextStartInstructions.includes(claim.effect.effectId)
        && observed?.appliedReceipt !== undefined && hash(observed.appliedReceipt) === hash(acknowledgement);
    });
  }

  async reconcile(service: DashboardControlService): Promise<void> {
    for (const command of service.list().filter((candidate) => candidate.consumerId === this.consumerId && candidate.status === 'delivered')) {
      try {
        if (command.request.kind !== 'follow_up' && this.controlRecord(command).acknowledgement === null) await this.executeControl(command);
        const delivery = this.deliver(command);
        if (delivery.acknowledgement) service.acknowledge(command.request.commandId, delivery.acknowledgement);
      } catch (error) {
        const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : null;
        if (code === 'lease_busy') continue;
        if (service.get(command.request.commandId)?.status === 'delivered') {
          service.reportConsumerFailure(command.request.commandId, this.consumerId, this.generation, error);
        } else throw error;
      }
    }
  }

  private prepareControl(command: Readonly<DashboardCommandRecord>): DashboardCommandConsumerPreparation {
    const record = this.withControlRecord(command, (existing) => {
      if (existing) return existing;
      const state = readGoalControl(this.control.paths, command.request.goalId);
      const assignment = command.request.kind === 'reassign_runtime'
        ? this.runtime.assignments.find((candidate) => candidate.runtimeId === (command.request.payload as { runtimeId: string }).runtimeId) ?? null : null;
      if (command.request.kind === 'reassign_runtime' && assignment === null) throw denied('runtime_target_unavailable', 'The requested execution assignment is not configured');
      let targets: ControlTarget[];
      if (command.request.kind === 'resume') {
        if (state?.pause.state !== 'paused' || state.pause.commandId === null) throw denied('goal_not_paused', 'The Goal has no confirmed pause to resume');
        const pauseCommand = this.control.dashboard.get(state.pause.commandId);
        if (!pauseCommand || pauseCommand.request.kind !== 'pause') throw denied('pause_receipt_missing', 'The durable pause command is missing');
        targets = this.controlRecord(pauseCommand).targets;
      } else {
        if (state && state.pause.state !== 'running') throw denied('goal_paused', 'The Goal is already paused or awaiting cancellation');
        targets = this.runtime.supervisor.getState().units.filter((unit) => unit.goalId === command.request.goalId
          && (command.request.taskId === null || unit.taskId === command.request.taskId)).flatMap((unit) => {
          const latest = unit.attempts.at(-1)!;
          const attempt = readDispatchAttemptRecord(this.control.paths, latest.context.dispatchId, latest.context.dispatchGeneration);
          if (!attempt || (command.request.kind === 'pause' ? !['queued', 'running'].includes(attempt.status) : attempt.status === 'success')) return [];
          return [{ context: latest.context, handle: latest.handle }];
        });
        if (command.request.kind !== 'pause' && targets.length === 0) throw denied('runtime_target_missing', 'No retryable runtime target exists for the task');
      }
      if (assignment !== null) {
        const plan = readCanonicalTaskPlan(this.control.paths, command.request.goalId, command.request.taskId!);
        if (targets.some((target) => plan?.executionUnits.find((unit) => unit.id === target.context.unitId)?.owner === assignment.ownerAgentId)) {
          throw denied('runtime_assignment_unchanged', 'Runtime reassignment requires a different eligible owner');
        }
      }
      return { schemaVersion: 1, commandId: command.request.commandId, requestHash: command.requestHash,
        principalId: command.actorContext.principalId, administratorGeneration: command.actorContext.bindingGeneration,
        goalControlVersion: state?.version ?? 0, targets, assignment, acknowledgement: null };
    });
    if (command.request.kind === 'pause') this.commitControlPhase(command, record, 'pause_pending');
    return this.controlTarget(command, record);
  }

  private controlTarget(command: Readonly<DashboardCommandRecord>, record: ControlOutbox): DashboardCommandConsumerPreparation {
    if (command.request.kind === 'pause' || command.request.kind === 'resume') {
      return { targetDispatch: null, targetCore: { kind: 'goal_control', goalId: command.request.goalId, version: record.goalControlVersion } };
    }
    const context = record.targets[0]!.context;
    return { targetDispatch: { dispatchId: context.dispatchId, dispatchGeneration: context.dispatchGeneration } };
  }

  private assertControlAuthority(command: Readonly<DashboardCommandRecord>, record: ControlOutbox): void {
    const goal = readGoalRecord(this.control.paths, command.request.goalId);
    if (!goal) throw denied('goal_not_found', 'The Goal no longer exists');
    if (goal.administratorBindingGeneration !== record.administratorGeneration) throw denied('actor_generation_revoked', 'Prepared Administrator authority was revoked');
  }

  private commitControlPhase(command: Readonly<DashboardCommandRecord>, record: ControlOutbox,
    phase: 'pause_pending' | 'paused' | 'running'): { operationId: string; receiptHash: string } {
    const operationId = canonicalRuntimeOperationId(command.request.commandId, 'control-' + phase);
    let receipt = this.control.coordinator.getCommittedReceipt(command.request.goalId, operationId);
    if (!receipt) {
      this.assertControlAuthority(command, record);
      const goal = readGoalRecord(this.control.paths, command.request.goalId)!;
      const operation = phase === 'running' ? 'resume' : 'pause';
      this.control.updateControlState({ goalId: goal.goalId, operationId, expectedRevision: goal.revision, operation,
        principalId: record.principalId, administratorGeneration: record.administratorGeneration, payload: { commandId: command.request.commandId, requestHash: command.requestHash, phase,
          taskId: command.request.taskId, runtimeId: null }, eventType: 'dashboard_runtime_control_changed',
        ...(phase === 'paused' ? { goalStatus: 'paused' as const } : phase === 'running' ? { goalStatus: 'open' as const } : {}) },
      (state) => {
        if (phase === 'pause_pending') {
          if (state.version !== record.goalControlVersion || state.pause.state !== 'running') throw denied('goal_control_changed', 'The prepared Goal control state changed');
          return { ...state, pause: { state: 'pause_pending', commandId: command.request.commandId } };
        }
        if (phase === 'paused') {
          if (listDispatchAttemptRecords(this.control.paths).some((attempt) => attempt.goalId === command.request.goalId
            && ['queued', 'running'].includes(attempt.status))) throw denied('runtime_targets_changed', 'A runtime outside the prepared cancellation set is still active');
          if (state.pause.state !== 'pause_pending' || state.pause.commandId !== command.request.commandId) throw denied('goal_control_changed', 'The pause fence was displaced');
          return { ...state, pause: { state: 'paused', commandId: command.request.commandId } };
        }
        if (state.version !== record.goalControlVersion || state.pause.state !== 'paused') throw denied('goal_control_changed', 'The prepared pause was displaced');
        return { ...state, pause: { state: 'running', commandId: null } };
      });
      receipt = this.control.coordinator.getCommittedReceipt(command.request.goalId, operationId);
    }
    if (!receipt || (receipt.result as { commandId?: unknown }).commandId !== command.request.commandId) throw new Error('control_phase_receipt_missing');
    return { operationId, receiptHash: hash(receipt) };
  }

  private assertReplacementReady(command: Readonly<DashboardCommandRecord>, record: ControlOutbox): void {
    const goal = readGoalRecord(this.control.paths, command.request.goalId)!;
    const state = readGoalControl(this.control.paths, goal.goalId);
    if (command.request.kind !== 'resume' && (goal.status === 'paused' || state && state.pause.state !== 'running')) throw denied('goal_paused', 'The Goal is paused');
    if (['completed', 'cancelled', 'quarantined'].includes(goal.status)) throw denied('goal_not_runnable', 'The Goal cannot start new runtime work');
    for (const target of record.targets) {
      if (state?.gates.some((gate) => gate.taskId === target.context.taskId && gate.state !== 'cancelled'
        && (gate.state !== 'resolved' || gate.resolution !== 'approved'))) throw denied('decision_gate_blocked', 'A DecisionGate blocks runtime replacement');
      for (const edge of goal.dagEdges.filter((edge) => edge.dependentTaskId === target.context.taskId)) {
        if (!goal.taskMemberships.some((member) => member.taskId === edge.prerequisiteTaskId && member.lifecycle === 'completed')
          || !goal.approvals.some((approval) => approval.taskId === edge.prerequisiteTaskId)) throw denied('dependency_not_approved', 'A prerequisite lacks Coordinator completion approval');
      }
    }
  }

  private async executeControl(command: Readonly<DashboardCommandRecord>): Promise<void> {
    const record = this.controlRecord(command);
    const observationOperationId = canonicalRuntimeOperationId(command.request.commandId, 'dashboard-observed-control');
    let observed = this.control.coordinator.getCommittedReceipt(command.request.goalId, observationOperationId);
    if (!observed) {
      this.assertControlAuthority(command, record);
      if (command.request.kind !== 'pause') this.assertReplacementReady(command, record);
      const requests = record.targets.map((target): Omit<CanonicalManualControlRequest, 'supervisorFence'> => {
        const operationId = canonicalRuntimeOperationId(command.request.commandId, 'manual-start-' + hash(target.context));
        const authorizationOperationId = canonicalRuntimeOperationId(operationId, 'dashboard-authorization');
        const request = { operationId, authorizationOperationId, previousContext: target.context,
          kind: command.request.kind as CanonicalManualControlRequest['kind'],
          ...(record.assignment === null ? {} : { targetAgentId: record.assignment.ownerAgentId }) };
        if (!this.control.coordinator.getCommittedReceipt(command.request.goalId, authorizationOperationId)) {
          this.control.authorizeRuntimeControl(request, record.principalId, record.administratorGeneration);
        }
        return request;
      });
      const lease = this.runtime.controlPlane.acquireSupervisorLease({ ownerToken: randomUUID(), leaseDurationMs: 300_000 });
      const cancellations: RuntimeCancellationResult[] = [];
      const replacements: RuntimeRetryDispatch[] = [];
      const controlReceipts: ControlObservation['controlReceipts'] = [];
      const failures: unknown[] = [];
      try {
        if (command.request.kind === 'pause') controlReceipts.push(this.commitControlPhase(command, record, 'pause_pending'));
        if (command.request.kind === 'resume') controlReceipts.push(this.commitControlPhase(command, record, 'running'));
        for (const request of requests) {
          this.assertControlAuthority(command, record);
          const cancelled = await this.runtime.controlPlane.cancelManualControl({ ...request, supervisorFence: lease.fence }, this.runtime.adapter);
          this.assertControlAuthority(command, record);
          if (!cancelled.cancellationResult) throw denied('runtime_cancellation_failed', 'The runtime did not confirm cancellation');
          cancellations.push(cancelled.cancellationResult);
        }
        if (command.request.kind === 'pause') controlReceipts.push(this.commitControlPhase(command, record, 'paused'));
        else {
          if (command.request.kind === 'reassign_runtime') {
            const operationId = canonicalRuntimeOperationId(command.request.commandId, 'control-runtime_assignment');
            let receipt = this.control.coordinator.getCommittedReceipt(command.request.goalId, operationId);
            if (!receipt) {
              this.control.applyRuntimeAssignment({ goalId: command.request.goalId, taskId: command.request.taskId!,
                runtimeId: record.assignment!.runtimeId, ownerAgentId: record.assignment!.ownerAgentId, commandId: command.request.commandId,
                requestHash: command.requestHash, operationId, principalId: record.principalId,
                administratorGeneration: record.administratorGeneration, manualOperationIds: requests.map((request) => request.operationId) });
              receipt = this.control.coordinator.getCommittedReceipt(command.request.goalId, operationId);
            }
            if (!receipt) throw new Error('runtime_assignment_receipt_missing');
            controlReceipts.push({ operationId, receiptHash: hash(receipt) });
          }
          for (const request of requests) {
            this.assertControlAuthority(command, record);
            const manual = await this.runtime.controlPlane.requestManualControl({ ...request, supervisorFence: lease.fence }, this.runtime.adapter);
            this.assertControlAuthority(command, record);
            const start = manual.successorContext === null ? null
              : this.runtime.controlPlane.getDispatchStart(manual.successorContext.dispatchId, manual.successorContext.dispatchGeneration);
            if (manual.phase !== 'registered' || !start?.handle) throw new Error('manual_control_start_receipt_missing');
            replacements.push({ context: start.context, handle: start.handle, adapterIdentity: start.adapterIdentity });
          }
        }
      } catch (error) { failures.push(error); }
      finally {
        try {
          const currentLease = readCanonicalJsonFile(this.runtime.controlPlane.getCompositionIdentity().supervisorLeaseFile, validateRuntimeSupervisorLeaseReceipt);
          if (!currentLease || currentLease.fence.ownerToken !== lease.fence.ownerToken || currentLease.fence.generation !== lease.fence.generation) {
            failures.push(denied('lease_displaced', 'The command no longer owns the supervisor lease'));
          } else this.runtime.controlPlane.releaseSupervisorLease(currentLease);
        } catch (releaseError) { failures.push(releaseError); }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures,
        'Runtime control and lease release failed: ' + failures.map((error) => error instanceof Error ? error.message : String(error)).join('; '));
      await this.runtime.supervisor.reconcileDispatches();
      const payload: ControlObservation = { commandId: command.request.commandId, requestHash: command.requestHash, cancellations, replacements, controlReceipts };
      const goal = readGoalRecord(this.control.paths, command.request.goalId)!;
      const actor = this.control.authority.issue({ operationId: observationOperationId, goalId: goal.goalId,
        allowedOperation: 'acknowledge_effect', expectedGoalRevision: goal.revision });
      const json = JSON.parse(JSON.stringify(payload)) as { [key: string]: JsonValue };
      this.control.coordinator.submit({ operationId: observationOperationId, goalId: goal.goalId, allowedOperation: 'acknowledge_effect', expectedGoalRevision: goal.revision, payload: json }, actor);
      const outcomes = this.control.coordinator.drainGoal(goal.goalId, (current, intent) => ({
        goal: { ...current, revision: current.revision + 1, updatedAt: intent.submittedAt }, result: json,
        event: { type: 'dashboard_runtime_control_observed', ...json },
      }), observationOperationId);
      if (outcomes.find((outcome) => outcome.operationId === observationOperationId)?.status !== 'committed') throw new Error('control_observation_not_committed');
      observed = this.control.coordinator.getCommittedReceipt(goal.goalId, observationOperationId);
    }
    if (!observed) throw new Error('control_observation_receipt_missing');
    const target = this.controlTarget(command, record);
    const identity = { dispatchId: target.targetDispatch?.dispatchId ?? null, dispatchGeneration: target.targetDispatch?.dispatchGeneration ?? null,
      ...(target.targetCore === undefined ? {} : { targetCore: target.targetCore }) };
    const acknowledgement: DashboardCommandAcknowledgement = { commandId: command.request.commandId, consumerId: this.consumerId,
      consumerGeneration: this.generation, ...identity, acknowledgementId: observationOperationId, outcome: 'applied',
      acknowledgedAt: this.control.clock.now(), effectProof: { schemaVersion: 1, commandId: command.request.commandId,
        requestHash: command.requestHash, commandRevision: command.revision - 1, goalId: command.request.goalId,
        committedGoalRevision: observed.committedRevision, consumerId: this.consumerId, consumerGeneration: this.generation, ...identity,
        effectOperationId: observed.operationId, effectEventId: observed.sequencerCommitProof.durableSequence, evidenceHash: hash(observed.result) } };
    if (!this.verifyControl(command, acknowledgement.effectProof!)) throw new Error('control_observation_verification_failed');
    this.withControlRecord(command, () => ({ ...record, acknowledgement }));
  }

  private verifyControl(command: Readonly<DashboardCommandRecord>, proof: Readonly<DashboardObservableEffectProof>): boolean {
    if (proof.commandId !== command.request.commandId || proof.requestHash !== command.requestHash || proof.goalId !== command.request.goalId
      || proof.consumerId !== this.consumerId || proof.consumerGeneration !== this.generation
      || proof.dispatchId !== (command.targetDispatch?.dispatchId ?? null) || proof.dispatchGeneration !== (command.targetDispatch?.dispatchGeneration ?? null)
      || hash(proof.targetCore ?? null) !== hash(command.targetCore ?? null)) return false;
    const receipt = this.control.coordinator.getCommittedReceipt(command.request.goalId, proof.effectOperationId);
    if (!receipt || receipt.intent.allowedOperation !== 'acknowledge_effect' || receipt.event.type !== 'dashboard_runtime_control_observed'
      || receipt.committedRevision !== proof.committedGoalRevision || receipt.sequencerCommitProof.durableSequence !== proof.effectEventId
      || hash(receipt.result) !== proof.evidenceHash) return false;
    const result = receipt.result as unknown as ControlObservation;
    const record = this.controlRecord(command);
    if (result.commandId !== command.request.commandId || result.requestHash !== command.requestHash
      || result.cancellations.length !== record.targets.length
      || result.replacements.length !== (command.request.kind === 'pause' ? 0 : record.targets.length)) return false;
    const store = createLocalExecutionStore(this.runtime.adapter.getCompositionIdentity().durableStorePath);
    if (!result.cancellations.every((cancellation, index) => {
      const target = record.targets[index]!;
      const operation = [...store.cancellationOperations.values()].find((candidate) => candidate.receipt?.operationKey === cancellation.operationKey);
      const attempt = readDispatchAttemptRecord(this.control.paths, target.context.dispatchId, target.context.dispatchGeneration);
      return cancellation.dispatchId === target.context.dispatchId && cancellation.dispatchGeneration === target.context.dispatchGeneration
        && cancellation.handleId === target.handle.handleId && ['cancelled', 'already_terminal'].includes(cancellation.status)
        && operation?.receipt !== null && hash(operation?.receipt ?? null) === hash(cancellation)
        && attempt !== null && !['queued', 'running'].includes(attempt.status);
    })) return false;
    if (!result.replacements.every((replacement, index) => {
      const prior = record.targets[index]!.context;
      const saga = this.runtime.controlPlane.getDispatchStart(replacement.context.dispatchId, replacement.context.dispatchGeneration);
      const execution = store.recordsForAdapter(this.runtime.adapter.adapterId).find((item) => item.handle.handleId === replacement.handle.handleId);
      return replacement.context.goalId === prior.goalId && replacement.context.taskId === prior.taskId && replacement.context.unitId === prior.unitId
        && replacement.context.dispatchId !== prior.dispatchId && replacement.context.dispatchGeneration === prior.dispatchGeneration + 1
        && saga?.phase === 'registered' && saga.logicalOperationId === canonicalRuntimeOperationId(command.request.commandId, 'manual-start-' + hash(prior))
        && hash(saga.context) === hash(replacement.context) && hash(saga.handle) === hash(replacement.handle)
        && execution?.startReceipt !== null && execution?.startReceipt !== undefined && hash(execution.startReceipt) === hash(saga.startReceipt)
        && execution.contextDigest === hash(replacement.context);
    })) return false;
    const phases = command.request.kind === 'pause' ? ['pause_pending', 'paused'] : command.request.kind === 'resume'
      ? ['running'] : command.request.kind === 'reassign_runtime' ? ['runtime_assignment'] : [];
    return result.controlReceipts.length === phases.length && result.controlReceipts.every((reference, index) => {
      if (reference.operationId !== canonicalRuntimeOperationId(command.request.commandId, 'control-' + phases[index])) return false;
      const controlReceipt = this.control.coordinator.getCommittedReceipt(command.request.goalId, reference.operationId);
      if (!controlReceipt || hash(controlReceipt) !== reference.receiptHash || controlReceipt.event.type !== 'dashboard_runtime_control_changed') return false;
      const effect = controlReceipt.result as { commandId?: string; requestHash?: string; phase?: string; controlVersion?: number; controlHash?: string;
        executionPlanVersion?: number; executionPlanHash?: string; ownerAgentId?: string; unitIds?: string[] };
      if (effect.commandId !== command.request.commandId || effect.requestHash !== command.requestHash || effect.phase !== phases[index]
        || effect.controlVersion === undefined) return false;
      const state = readCanonicalJsonFile(resolveGoalControlPath(this.control.paths, command.request.goalId, effect.controlVersion), validateGoalControlRecord);
      if (!state || goalControlHash(state) !== effect.controlHash || state.changedBy.operationId !== controlReceipt.operationId) return false;
      if (effect.phase === 'runtime_assignment') {
        if (effect.executionPlanVersion === undefined || effect.ownerAgentId !== record.assignment?.ownerAgentId || !Array.isArray(effect.unitIds)) return false;
        const plan = readCanonicalJsonFile(resolveTaskPlanPath(this.control.paths, command.request.goalId, command.request.taskId!, effect.executionPlanVersion), validateCanonicalTaskPlanRecord);
        return plan !== null && plan.executionPlanHash === effect.executionPlanHash && plan.changedBy.operationId === controlReceipt.operationId
          && effect.unitIds.every((unitId) => plan.executionUnits.some((unit) => unit.id === unitId && unit.owner === effect.ownerAgentId))
          && state.runtimeAssignments.some((assignment) => assignment.taskId === command.request.taskId
            && assignment.runtimeId === record.assignment?.runtimeId && assignment.changedBy.operationId === controlReceipt.operationId);
      }
      return state.pause.state === effect.phase && (effect.phase === 'running' || state.pause.commandId === command.request.commandId);
    });
  }

  private controlRecord(command: Readonly<DashboardCommandRecord>): ControlOutbox {
    return this.withControlRecord(command, (record) => { if (!record) throw new Error('control_preparation_missing'); return record; });
  }

  private withControlRecord(command: Readonly<DashboardCommandRecord>, action: (existing: ControlOutbox | null) => ControlOutbox): ControlOutbox {
    const file = path.join(this.control.paths.baseDir, 'local-service', 'dashboard-outbox', command.request.commandId + '.control.json');
    const validate = (value: unknown): ControlOutbox => {
      const record = expectRecord(value, 'dashboardControlOutbox');
      expectExactKeys(record, ['schemaVersion', 'commandId', 'requestHash', 'principalId', 'administratorGeneration', 'goalControlVersion', 'targets', 'assignment', 'acknowledgement'], [], 'dashboardControlOutbox');
      if (record.schemaVersion !== 1 || record.commandId !== command.request.commandId || record.requestHash !== command.requestHash || !Array.isArray(record.targets)) throw new Error('control_outbox_identity_changed');
      const targets = record.targets.map((value): ControlTarget => {
        const target = expectRecord(value, 'controlTarget');
        expectExactKeys(target, ['context', 'handle'], [], 'controlTarget');
        const context = validateDispatchContext(target.context);
        const handle = validateAdapterDispatchHandle(target.handle);
        if (context.goalId !== command.request.goalId || command.request.taskId !== null && context.taskId !== command.request.taskId
          || context.dispatchId !== handle.dispatchId || context.dispatchGeneration !== handle.dispatchGeneration
          || context.taskId !== handle.taskId || context.unitId !== handle.unitId || context.adapterCapability.adapterId !== handle.adapterId) throw new Error('control_target_identity_changed');
        return { context, handle };
      });
      if (!['pause', 'resume'].includes(command.request.kind) && targets.length === 0) throw new Error('control_target_missing');
      if ((command.request.kind === 'reassign_runtime') !== (record.assignment !== null)) throw new Error('runtime_assignment_target_missing');
      return { schemaVersion: 1, commandId: command.request.commandId, requestHash: command.requestHash,
        principalId: expectString(record.principalId, 'principalId'), administratorGeneration: expectSafeInteger(record.administratorGeneration, 'administratorGeneration', 1),
        goalControlVersion: expectSafeInteger(record.goalControlVersion, 'goalControlVersion'), targets,
        assignment: record.assignment === null ? null : (() => {
          const assignment = expectRecord(record.assignment, 'assignment');
          expectExactKeys(assignment, ['runtimeId', 'ownerAgentId'], [], 'assignment');
          if (command.request.kind !== 'reassign_runtime' || assignment.runtimeId !== (command.request.payload as { runtimeId: string }).runtimeId) throw new Error('runtime_assignment_target_changed');
          return { runtimeId: expectString(assignment.runtimeId, 'runtimeId'), ownerAgentId: expectString(assignment.ownerAgentId, 'ownerAgentId') };
        })(),
        acknowledgement: record.acknowledgement === null ? null : validateDashboardCommandAcknowledgement(record.acknowledgement) };
    };
    return withCanonicalStoreLock(path.join(this.control.paths.locksDir, 'dashboard-control-outbox-' + command.request.commandId + '.lock'), () => {
      const existing = fs.existsSync(file) ? validate(JSON.parse(fs.readFileSync(file, 'utf8'))) : null;
      const record = validate(action(existing));
      if (hash(existing) !== hash(record)) writeCanonicalJsonFileAtomic(file, record, validate);
      return record;
    });
  }

  private withRecord(command: Readonly<DashboardCommandRecord>, action: (existing: BridgeRecord | null) => BridgeRecord): BridgeRecord {
    const file = path.join(this.control.paths.baseDir, 'local-service', 'dashboard-outbox', command.request.commandId + '.json');
    return withCanonicalStoreLock(path.join(this.control.paths.locksDir, 'dashboard-outbox-' + command.request.commandId + '.lock'), () => {
      const validate = (value: unknown): BridgeRecord => {
        const record = value as BridgeRecord;
        if (!record || record.schemaVersion !== 1 || record.commandId !== command.request.commandId || record.requestHash !== command.requestHash
          || !Array.isArray(record.claims) || record.claims.length === 0) throw new Error('corrupt_dashboard_runtime_outbox');
        for (const claim of record.claims) {
          if (claim.context.goalId !== command.request.goalId || (command.request.taskId !== null && claim.context.taskId !== command.request.taskId)
            || claim.effect.kind !== 'instruction' || claim.effect.delivery !== 'next_start'
            || claim.effect.instruction !== (command.request.payload as { message: string }).message
            || claim.claimId !== command.request.commandId + ':' + hash(claim.context)) throw new Error('dashboard_outbox_command_mismatch');
        }
        if (record.acknowledgement !== null) validateDashboardCommandAcknowledgement(record.acknowledgement);
        return record;
      };
      const existing = fs.existsSync(file) ? validate(JSON.parse(fs.readFileSync(file, 'utf8'))) : null;
      const record = validate(action(existing));
      if (hash(record) !== hash(existing)) writeCanonicalJsonFileAtomic(file, record, validate);
      return record;
    });
  }
}
