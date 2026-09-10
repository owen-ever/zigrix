import fs from 'node:fs';
import path from 'node:path';
import { expectRecord, expectExactKeys, withCanonicalStoreLock, writeCanonicalJsonFileAtomic, readCanonicalJsonFile } from '../state/control-plane-schema.js';
import { type DashboardCommandRecord, type DashboardCommandAcknowledgement, type DashboardCommandTargetCore, type DashboardObservableEffectProof,
  validateDashboardCommandTargetCore, validateDashboardCommandAcknowledgement } from '../state/dashboard-commands.js';
import { readGoalRecord } from '../state/goals.js';
import { goalControlHash, readGoalControl, resolveGoalControlPath, validateGoalControlRecord } from '../state/goal-controls.js';
import { readCanonicalTaskPlan, resolveTaskPlanPath, validateCanonicalTaskPlanRecord } from '../state/task-plans.js';
import type { LocalControlPlane } from './local-control-plane.js';
import { type DashboardCommandConsumer, type DashboardCommandEffectVerifier, type DashboardControlService } from './dashboard-control.js';
import { canonicalRuntimeOperationId } from './runtime-control-plane.js';

type Prepared = { schemaVersion: 1; commandId: string; requestHash: string; targetCore: DashboardCommandTargetCore;
  principalId: string; bindingGeneration: number; acknowledgement: DashboardCommandAcknowledgement | null };

export class LocalCoreCommands implements DashboardCommandConsumer, DashboardCommandEffectVerifier {
  readonly consumerId = 'local-core-commands';
  readonly verifierId = 'local-core-command-snapshots';
  readonly generation = 1;
  readonly kinds = ['reassign_owner', 'resolve_gate'] as const;
  constructor(private readonly control: LocalControlPlane) {}

  prepare(command: Readonly<DashboardCommandRecord>) {
    const prepared = this.record(command, (existing) => {
      if (existing) return existing;
      if (command.request.kind === 'resolve_gate') {
        const state = readGoalControl(this.control.paths, command.request.goalId);
        const gate = state?.gates.find((candidate) => candidate.gateId === (command.request.payload as { gateId: string }).gateId
          && candidate.taskId === command.request.taskId);
        if (!gate) throw Object.assign(new Error('DecisionGate does not exist for the task'), { code: 'gate_not_found' });
        if (gate.state !== 'open') throw Object.assign(new Error('DecisionGate is no longer open'), { code: 'gate_not_open' });
        return { schemaVersion: 1, commandId: command.request.commandId, requestHash: command.requestHash,
          targetCore: { kind: 'goal_control', goalId: command.request.goalId, version: state!.version },
          principalId: command.actorContext.principalId, bindingGeneration: command.actorContext.bindingGeneration, acknowledgement: null };
      }
      const plan = readCanonicalTaskPlan(this.control.paths, command.request.goalId, command.request.taskId!);
      if (!plan) throw new Error('canonical_task_plan_missing');
      return { schemaVersion: 1, commandId: command.request.commandId, requestHash: command.requestHash,
        targetCore: { kind: 'task_plan', goalId: plan.goalId, taskId: plan.taskId, version: plan.executionPlanVersion },
        principalId: command.actorContext.principalId, bindingGeneration: command.actorContext.bindingGeneration, acknowledgement: null };
    });
    return { targetDispatch: null, targetCore: prepared.targetCore };
  }

  deliver(command: Readonly<DashboardCommandRecord>) {
    const prepared = this.record(command, (existing) => { if (!existing) throw new Error('core_command_preparation_missing'); return existing; });
    if (prepared.acknowledgement) return { acknowledgement: prepared.acknowledgement };
    if (command.status !== 'delivered') return { acknowledgement: null };
    const operationId = canonicalRuntimeOperationId(command.request.commandId,
      command.request.kind === 'resolve_gate' ? 'gate-resolution' : 'owner-metadata');
    let receipt = this.control.coordinator.getCommittedReceipt(command.request.goalId, operationId);
    if (!receipt) {
      const goal = readGoalRecord(this.control.paths, command.request.goalId);
      if (!goal) throw new Error('goal_not_found');
      if (goal.administratorBindingGeneration !== prepared.bindingGeneration) throw Object.assign(new Error('Prepared Administrator authority was revoked'), { code: 'actor_generation_revoked' });
      if (command.request.kind === 'resolve_gate') {
        const payload = command.request.payload as { gateId: string; resolution: 'approved' | 'rejected'; note: string | null };
        this.control.applyGateResolution(goal.goalId, command.request.taskId!, payload.gateId, payload.resolution, payload.note,
          prepared.targetCore.version, goal.revision, command.request.commandId, operationId, prepared.principalId, prepared.bindingGeneration);
      } else {
        const payload = command.request.payload as { unitId: string; ownerId: string };
        this.control.applyOwnerMetadata(goal.goalId, command.request.taskId!, payload.unitId, payload.ownerId,
          prepared.targetCore.version, goal.revision, command.request.commandId, operationId, prepared.principalId, prepared.bindingGeneration);
      }
      receipt = this.control.coordinator.getCommittedReceipt(goal.goalId, operationId);
    }
    if (!receipt) throw new Error('core_effect_receipt_missing');
    const result = receipt.result as { executionPlanHash?: string; controlHash?: string };
    const acknowledgement: DashboardCommandAcknowledgement = {
      commandId: command.request.commandId, consumerId: this.consumerId, consumerGeneration: this.generation,
      dispatchId: null, dispatchGeneration: null, targetCore: prepared.targetCore,
      acknowledgementId: operationId, outcome: 'applied', acknowledgedAt: this.control.clock.now(),
      effectProof: { schemaVersion: 1, commandId: command.request.commandId, requestHash: command.requestHash,
        commandRevision: command.revision - 1, goalId: command.request.goalId, committedGoalRevision: receipt.committedRevision,
        consumerId: this.consumerId, consumerGeneration: this.generation, dispatchId: null, dispatchGeneration: null,
        targetCore: prepared.targetCore, effectOperationId: operationId, effectEventId: receipt.sequencerCommitProof.durableSequence,
        evidenceHash: (command.request.kind === 'resolve_gate' ? result.controlHash : result.executionPlanHash)! },
    };
    if (!this.verifyApplied(command, acknowledgement.effectProof!)) throw new Error('core_effect_verification_failed');
    this.record(command, () => ({ ...prepared, acknowledgement }));
    return { acknowledgement };
  }

  verifyApplied(command: Readonly<DashboardCommandRecord>, proof: Readonly<DashboardObservableEffectProof>): boolean {
    if (proof.commandId !== command.request.commandId || proof.requestHash !== command.requestHash || proof.goalId !== command.request.goalId
      || proof.consumerId !== this.consumerId || proof.consumerGeneration !== this.generation
      || proof.dispatchId !== null || proof.dispatchGeneration !== null
      || JSON.stringify(proof.targetCore) !== JSON.stringify(command.targetCore)) return false;
    const receipt = this.control.coordinator.getCommittedReceipt(command.request.goalId, proof.effectOperationId);
    if (command.request.kind === 'resolve_gate') {
      if (!receipt || receipt.intent.allowedOperation !== 'resolve_gate' || receipt.event.type !== 'decision_gate_resolved'
        || receipt.committedRevision !== proof.committedGoalRevision || receipt.sequencerCommitProof.durableSequence !== proof.effectEventId) return false;
      const result = receipt.result as { commandId?: string; taskId?: string; gateId?: string; resolution?: string; note?: string | null;
        controlHash?: string; controlVersion?: number; previousVersion?: number };
      const requested = command.request.payload as { gateId: string; resolution: string; note: string | null };
      if (result.commandId !== command.request.commandId || result.taskId !== command.request.taskId || result.gateId !== requested.gateId
        || result.resolution !== requested.resolution || result.note !== requested.note || result.controlHash !== proof.evidenceHash
        || result.controlVersion === undefined || proof.targetCore?.kind !== 'goal_control' || proof.targetCore.version !== result.previousVersion) return false;
      const state = readCanonicalJsonFile(resolveGoalControlPath(this.control.paths, command.request.goalId, result.controlVersion), validateGoalControlRecord);
      const gate = state?.gates.find((candidate) => candidate.gateId === requested.gateId && candidate.taskId === command.request.taskId);
      return state !== null && goalControlHash(state) === proof.evidenceHash && state.changedBy.operationId === receipt.operationId
        && gate?.state === 'resolved' && gate.resolution === requested.resolution && gate.resolvedBy?.operationId === receipt.operationId
        && gate.resolvedBy.actor.actorKind === 'administrator';
    }
    if (!receipt || receipt.intent.allowedOperation !== 'update_goal' || receipt.event.type !== 'owner_metadata_reassigned'
      || receipt.committedRevision !== proof.committedGoalRevision || receipt.sequencerCommitProof.durableSequence !== proof.effectEventId) return false;
    const result = receipt.result as { commandId?: string; taskId?: string; unitId?: string; ownerId?: string; executionPlanVersion?: number; executionPlanHash?: string; previousVersion?: number };
    const requested = command.request.payload as { unitId: string; ownerId: string };
    if (result.commandId !== command.request.commandId || result.taskId !== command.request.taskId || result.unitId !== requested.unitId
      || result.ownerId !== requested.ownerId || result.executionPlanHash !== proof.evidenceHash || result.executionPlanVersion === undefined
      || proof.targetCore?.kind !== 'task_plan' || proof.targetCore.version !== result.previousVersion) return false;
    const plan = readCanonicalJsonFile(resolveTaskPlanPath(this.control.paths, command.request.goalId, result.taskId!, result.executionPlanVersion), validateCanonicalTaskPlanRecord);
    return plan !== null && plan.executionPlanHash === proof.evidenceHash && plan.changedBy.operationId === receipt.operationId
      && plan.executionUnits.find((unit) => unit.id === requested.unitId)?.owner === requested.ownerId;
  }

  reconcile(service: DashboardControlService): void {
    for (const command of service.list().filter((record) => record.consumerId === this.consumerId && record.status === 'delivered')) {
      const delivery = this.deliver(command);
      if (delivery.acknowledgement) service.acknowledge(command.request.commandId, delivery.acknowledgement);
    }
  }

  private record(command: Readonly<DashboardCommandRecord>, update: (existing: Prepared | null) => Prepared): Prepared {
    const file = path.join(this.control.paths.baseDir, 'local-service', 'core-commands', command.request.commandId + '.json');
    const validate = (value: unknown): Prepared => {
      const record = expectRecord(value, 'coreCommand');
      expectExactKeys(record, ['schemaVersion', 'commandId', 'requestHash', 'targetCore', 'principalId', 'bindingGeneration', 'acknowledgement'], [], 'coreCommand');
      if (record.schemaVersion !== 1 || record.commandId !== command.request.commandId || record.requestHash !== command.requestHash
        || typeof record.principalId !== 'string' || !record.principalId || !Number.isSafeInteger(record.bindingGeneration) || Number(record.bindingGeneration) < 1) throw new Error('core_command_identity_changed');
      const targetCore = validateDashboardCommandTargetCore(record.targetCore);
      if (targetCore.goalId !== command.request.goalId || (command.request.kind === 'resolve_gate'
        ? targetCore.kind !== 'goal_control' : targetCore.kind !== 'task_plan' || targetCore.taskId !== command.request.taskId)) throw new Error('core_command_target_changed');
      return { schemaVersion: 1, commandId: command.request.commandId, requestHash: command.requestHash, targetCore, principalId: record.principalId, bindingGeneration: Number(record.bindingGeneration),
        acknowledgement: record.acknowledgement === null ? null : validateDashboardCommandAcknowledgement(record.acknowledgement) };
    };
    return withCanonicalStoreLock(path.join(this.control.paths.locksDir, 'core-command-' + command.request.commandId + '.lock'), () => {
      const existing = fs.existsSync(file) ? validate(JSON.parse(fs.readFileSync(file, 'utf8'))) : null;
      const result = validate(update(existing));
      if (JSON.stringify(result) !== JSON.stringify(existing)) writeCanonicalJsonFileAtomic(file, result, validate);
      return result;
    });
  }
}
