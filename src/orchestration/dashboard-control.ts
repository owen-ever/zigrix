import { createHash } from 'node:crypto';

import type { ActorContextAuthority } from '../state/actor-context.js';
import {
  type ActorContext,
  type ControlPlaneOperation,
  type DecimalUint64,
  type JsonValue,
  validateActorContext,
} from '../state/control-plane-schema.js';
import {
  DashboardCommandLedger,
  dashboardCommandEventOperationId,
  dashboardCommandDiagnosticMessageHash,
  type DashboardCommandAcknowledgement,
  type DashboardCommandBlockedReason,
  type DashboardCommandKind,
  type DashboardCommandDiagnostic,
  type DashboardCommandRecord,
  type DashboardCommandRequest,
  type DashboardCommandStatus,
  type DashboardCommandTargetDispatch,
  type DashboardCommandTargetCore,
  validateDashboardCommandTargetCore,
  type DashboardObservableEffectProof,

  dashboardCommandRequestHash,
  validateDashboardCommandAcknowledgement,
  validateDashboardCommandRecord,
  validateDashboardCommandRequest,
} from '../state/dashboard-commands.js';
import {
  EventSequencer,
  type CommandLedgerCheckpoint,
} from '../state/event-sequencer.js';
import { readGoalRecord, type GoalRecord } from '../state/goals.js';
import {
  MutationCoordinator,
  type MutationDelivery,
  type MutationDeliveryProof,
  type MutationEvent,
  type MutationEventSequencer,
  type MutationEventSequencerCompositionIdentity,
  type MutationSequencerCommitProof,
} from '../state/mutation-coordinator.js';
import type { ZigrixPaths } from '../state/paths.js';

export type DashboardCommandCapability = {
  enabled: boolean;
  reason: string | null;
  reasonCode?: string | null;
};

export type DashboardCommandConsumerPreparation = {
  targetDispatch: DashboardCommandTargetDispatch | null;
  targetCore?: DashboardCommandTargetCore;
};

export type DashboardCommandConsumerDelivery = {
  acknowledgement: DashboardCommandAcknowledgement | null;
};

/**
 * Concrete consumers must durably deduplicate both methods by commandId. prepare
 * reserves an exact dispatch identity without applying the effect; deliver may
 * apply only to that identity and returns its exact durable acknowledgement.
 */
export interface DashboardCommandConsumer {
  readonly consumerId: string;
  readonly generation: number;
  readonly kinds: readonly DashboardCommandKind[];
  prepare(command: Readonly<DashboardCommandRecord>): DashboardCommandConsumerPreparation;
  deliver(command: Readonly<DashboardCommandRecord>): DashboardCommandConsumerDelivery;
}
export interface DashboardCommandEffectVerifier {
  readonly verifierId: string;
  verifyApplied(
    command: Readonly<DashboardCommandRecord>,
    proof: Readonly<DashboardObservableEffectProof>,
  ): boolean;
}


export type DashboardActorContextRequest = {
  goalId: string;
  operation: ControlPlaneOperation;
  operationId: string;
  bindingGeneration: number;
  phase: DashboardCommandStatus;
};

export interface DashboardActorContextProvider {
  issue(request: DashboardActorContextRequest): ActorContext;
}

export type DashboardControlServiceOptions = {
  paths: ZigrixPaths;
  sequencer: EventSequencer;
  actorAuthority: ActorContextAuthority;
  consumers?: readonly DashboardCommandConsumer[];
  effectVerifier?: DashboardCommandEffectVerifier;

  actorContextProvider?: DashboardActorContextProvider;
  recoverPending?: boolean;
  now?: () => Date;
};

export type DashboardControlErrorCode =
  | 'invalid_request'
  | 'command_id_conflict'
  | 'revision_conflict'
  | 'goal_not_found'
  | 'task_not_found'
  | 'capability_unsupported'
  | 'consumer_contract_invalid'
  | 'acknowledgement_mismatch';

export class DashboardControlError extends Error {
  constructor(readonly code: DashboardControlErrorCode, message: string) {
    super(message);
    this.name = 'DashboardControlError';
  }
}

const OPERATION_BY_KIND: Readonly<Record<DashboardCommandKind, ControlPlaneOperation>> = {
  follow_up: 'update_goal',
  pause: 'pause',
  resume: 'resume',
  retry: 'retry',
  reassign_owner: 'reassign_owner',
  reassign_runtime: 'reassign_runtime',
  resolve_gate: 'resolve_gate',
};

export function dashboardCommandOperation(kind: DashboardCommandKind): ControlPlaneOperation {
  const operation = OPERATION_BY_KIND[kind];
  if (operation === undefined) {
    throw new DashboardControlError('invalid_request', `unknown dashboard command kind ${kind}`);
  }
  return operation;
}

function operationUuid(seed: string): string {
  const digest = createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 32).split('');
  digest[12] = '5';
  digest[16] = ((Number.parseInt(digest[16]!, 16) & 0x3) | 0x8).toString(16);
  const compact = digest.join('');
  return `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20)}`;
}

export function dashboardCommandOperationId(commandId: string, phase: string): string {
  const command = validateDashboardCommandRequest({
    schemaVersion: 1,
    commandId,
    goalId: 'operation-id-validation',
    taskId: null,
    expectedRevision: 0,
    kind: 'follow_up',
    payload: { message: 'operation-id-validation' },
  }).commandId;
  if (typeof phase !== 'string' || phase.length === 0) throw new Error('phase must be a non-empty string');
  return operationUuid(`zigrix-dashboard-command-v1\0${command}\0${phase}`);
}


function commandFromMutationEvent(event: MutationEvent): DashboardCommandRecord | null {
  if (event.event.type !== 'dashboard_command_status') return null;
  const command = validateDashboardCommandRecord(event.event.command, 'mutation.event.command');
  if (command.operationId !== event.operationId) {
    throw new DashboardControlError('consumer_contract_invalid', 'dashboard command event operationId is inconsistent');
  }
  return command;
}

export class DashboardMutationEventSequencer implements MutationEventSequencer {
  constructor(
    private readonly sequencer: EventSequencer,
    private readonly ledger: DashboardCommandLedger,
  ) {}

  getCompositionIdentity(): MutationEventSequencerCompositionIdentity {
    return (this.sequencer as EventSequencer & Pick<MutationEventSequencer, 'getCompositionIdentity'>)
      .getCompositionIdentity();
  }

  commit(event: MutationEvent, commitCanonical: (eventId?: DecimalUint64) => void): MutationSequencerCommitProof {
    const command = commandFromMutationEvent(event);
    const proof = this.sequencer.commit(event, commitCanonical);
    if (command !== null) this.projectCommand(event, command);
    return proof;
  }

  verifyCommit(event: MutationEvent, proof: MutationSequencerCommitProof): boolean {
    try {
      if (!this.sequencer.verifyCommit(event, proof)) return false;
      const command = commandFromMutationEvent(event);
      return command === null || this.hasExactCommandProjection(event, command);
    } catch {
      return false;
    }
  }
  abortCanonical(
    binding: Readonly<{ goalId: string; operationId: string; requestHash: string }>,
    authenticateTerminalRejection: () => void,
  ): boolean {
    return this.sequencer.abortCanonical(binding, authenticateTerminalRejection);
  }

  deliver(delivery: MutationDelivery): MutationDeliveryProof {
    return this.sequencer.deliver(delivery);
  }

  verifyDelivery(delivery: MutationDelivery, proof: MutationDeliveryProof): boolean {
    return this.sequencer.verifyDelivery(delivery, proof);
  }

  private projectCommand(event: MutationEvent, command: DashboardCommandRecord): void {
    const operationId = dashboardCommandEventOperationId(command.operationId);
    const projected = this.sequencer.append({
      operationId,
      plannedGoal: {
        goalId: event.goalId,
        revision: event.plannedRevision,
        hash: event.plannedGoalHash,
      },
      event: event.event,
    });
    if (!this.hasExactCommandProjection(event, command) || projected.operationId !== operationId) {
      throw new DashboardControlError(
        'consumer_contract_invalid',
        `dashboard command ${command.request.commandId} revision ${command.revision} was not durably projected`,
      );
    }
    this.ledger.append(validateDashboardCommandRecord({ ...command, eventId: projected.eventId }));
  }

  private hasExactCommandProjection(event: MutationEvent, command: DashboardCommandRecord): boolean {
    const operationId = dashboardCommandEventOperationId(command.operationId);
    const witness = this.sequencer.readOperationWitness(operationId);
    return witness?.event.kind === 'event'
      && witness.operationId === operationId
      && witness.eventId === witness.event.eventId
      && witness.event.operationId === operationId
      && witness.event.goal?.goalId === event.goalId
      && witness.event.goal.revision === event.plannedRevision
      && witness.event.goal.hash === event.plannedGoalHash
      && sameJson(witness.event.payload, event.event);
  }
}

function validateConsumer(consumer: DashboardCommandConsumer): DashboardCommandConsumer {
  if (typeof consumer.consumerId !== 'string' || consumer.consumerId.length === 0) {
    throw new DashboardControlError('consumer_contract_invalid', 'consumerId must be a non-empty string');
  }
  if (!Number.isSafeInteger(consumer.generation) || consumer.generation < 1) {
    throw new DashboardControlError('consumer_contract_invalid', 'consumer generation must be a positive safe integer');
  }
  if (!Array.isArray(consumer.kinds) || new Set(consumer.kinds).size !== consumer.kinds.length) {
    throw new DashboardControlError('consumer_contract_invalid', 'consumer kinds must be a unique array');
  }
  for (const kind of consumer.kinds) {
    validateDashboardCommandRequest({
      schemaVersion: 1,
      commandId: '00000000-0000-4000-8000-000000000000',
      goalId: 'consumer-validation',
      taskId: kind === 'retry' || kind === 'reassign_owner' || kind === 'reassign_runtime' || kind === 'resolve_gate'
        ? 'task'
        : null,

      expectedRevision: 0,
      kind,
      payload: kind === 'follow_up'
        ? { message: 'validation' }
        : kind === 'reassign_owner'
          ? { unitId: 'unit', ownerId: 'validation' }


          : kind === 'reassign_runtime'
            ? { runtimeId: 'validation' }
            : kind === 'resolve_gate'
              ? { gateId: 'validation', resolution: 'approved', note: null }
              : {},
    });
  }
  return consumer;
}

function validatePreparation(
  preparation: DashboardCommandConsumerPreparation,
  consumer: DashboardCommandConsumer,
): DashboardCommandConsumerPreparation {
  if (preparation === null || typeof preparation !== 'object' || Array.isArray(preparation)
    || Object.keys(preparation).some((key) => key !== 'targetDispatch' && key !== 'targetCore')) {
    throw new DashboardControlError('consumer_contract_invalid', 'consumer ' + consumer.consumerId + ' returned an invalid preparation');
  }
  if (preparation.targetCore !== undefined) {
    if (preparation.targetDispatch !== null) throw new DashboardControlError('consumer_contract_invalid', 'core and dispatch targets are mutually exclusive');
    return { targetDispatch: null, targetCore: validateDashboardCommandTargetCore(preparation.targetCore) };
  }
  const target = preparation.targetDispatch;
  if (target === null || typeof target !== 'object' || Array.isArray(target)
    || Object.keys(target).sort().join('\0') !== ['dispatchGeneration', 'dispatchId'].join('\0')
    || typeof target.dispatchId !== 'string' || target.dispatchId.length === 0
    || !Number.isSafeInteger(target.dispatchGeneration) || target.dispatchGeneration < 1) {
    throw new DashboardControlError('consumer_contract_invalid', 'consumer ' + consumer.consumerId + ' returned an invalid dispatch identity');
  }
  return { targetDispatch: { dispatchId: target.dispatchId, dispatchGeneration: target.dispatchGeneration } };
}
function commandTarget(command: Readonly<DashboardCommandRecord>): DashboardCommandConsumerPreparation {
  return { targetDispatch: command.targetDispatch, ...(command.targetCore == null ? {} : { targetCore: command.targetCore }) };
}
function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

const MAX_PUBLIC_DIAGNOSTIC_LENGTH = 512;
const DIAGNOSTIC_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
function stripControlCharacters(value: string): string {
  let result = '';
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    result += (
      codePoint <= 8
      || codePoint === 11
      || codePoint === 12
      || (codePoint >= 14 && codePoint <= 31)
      || codePoint === 127
    )
      ? ' '
      : character;
  }
  return result;
}

function diagnosticCode(error: unknown, fallback: string): string {
  const candidate = error !== null && typeof error === 'object' && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined;
  return typeof candidate === 'string' && DIAGNOSTIC_CODE_PATTERN.test(candidate)
    ? candidate
    : fallback;
}

function publicDiagnosticMessage(error: unknown): string {
  const source = error instanceof Error ? error.message : String(error);
  const redacted = stripControlCharacters(
    source
      .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '[redacted credential]')
      .replace(/\b(authorization|password|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[redacted]')
      .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(/(?:\/Users\/|\/home\/)[^\s]+|[A-Za-z]:\\[^\s]+/g, '[redacted path]'),
  ).trim();
  const message = redacted.length > 0 ? redacted : 'Internal dashboard command failure';
  return message.length <= MAX_PUBLIC_DIAGNOSTIC_LENGTH
    ? message
    : `${message.slice(0, 499)}…[truncated]`;
}

function validateEffectVerifier(
  verifier: DashboardCommandEffectVerifier | undefined,
): DashboardCommandEffectVerifier | undefined {
  if (verifier === undefined) return undefined;
  if (
    typeof verifier.verifierId !== 'string'
    || verifier.verifierId.length === 0
    || typeof verifier.verifyApplied !== 'function'
  ) {
    throw new DashboardControlError(
      'consumer_contract_invalid',
      'effect verifier must have a non-empty verifierId and verifyApplied method',
    );
  }
  return verifier;
}


export class DashboardControlService {
  readonly ledger: DashboardCommandLedger;
  private readonly sequencer: EventSequencer;
  private readonly coordinator: MutationCoordinator;
  private readonly consumersByKind = new Map<DashboardCommandKind, DashboardCommandConsumer>();
  private readonly actorContextProvider: DashboardActorContextProvider | undefined;
  private readonly effectVerifier: DashboardCommandEffectVerifier | undefined;

  private readonly now: () => Date;

  constructor(options: DashboardControlServiceOptions) {
    this.sequencer = options.sequencer;
    if (this.sequencer.paths.baseDir !== options.paths.baseDir) {
      throw new DashboardControlError('invalid_request', 'DashboardControlService paths and EventSequencer must share baseDir');
    }
    this.ledger = new DashboardCommandLedger(options.paths);
    this.actorContextProvider = options.actorContextProvider;
    this.effectVerifier = validateEffectVerifier(options.effectVerifier);

    this.now = options.now ?? (() => new Date());
    for (const candidate of options.consumers ?? []) {
      const consumer = validateConsumer(candidate);
      for (const kind of consumer.kinds) {
        if (this.consumersByKind.has(kind)) {
          throw new DashboardControlError('consumer_contract_invalid', `multiple concrete consumers claim ${kind}`);
        }
        this.consumersByKind.set(kind, consumer);
      }
    }
    this.coordinator = new MutationCoordinator({
      paths: options.paths,
      actorAuthority: options.actorAuthority,
      sequencingMode: 'canonical',
      eventSequencer: new DashboardMutationEventSequencer(this.sequencer, this.ledger),
      now: this.now,
    });
    this.ledger.reconcile(this.sequencer);
    if (this.actorContextProvider !== undefined && options.recoverPending !== false) {
      for (const command of this.ledger.list(this.sequencer)) {
        if (this.isPending(command.status)) this.resume(command);
      }
    }
  }


  capabilities(): Record<DashboardCommandKind, DashboardCommandCapability> {
    const result = {} as Record<DashboardCommandKind, DashboardCommandCapability>;
    for (const kind of [
      'follow_up',
      'pause',
      'resume',
      'retry',
      'reassign_owner',
      'reassign_runtime',
      'resolve_gate',
    ] as const) {
      if (!this.consumersByKind.has(kind)) {
        result[kind] = {
          enabled: false,
          reason: `capability_unsupported: no concrete consumer is registered for ${kind}`,
        };
      } else if (this.effectVerifier === undefined) {
        result[kind] = {
          enabled: false,
          reason: 'capability_unsupported: no independent observable-effect verifier is registered',
        };
      } else if (this.actorContextProvider === undefined) {
        result[kind] = {
          enabled: false,
          reason: 'capability_unsupported: server cannot issue phase ActorContext',
        };
      } else {
        result[kind] = { enabled: true, reason: null };
      }
    }
    return result;
  }

  recoverPending(kinds?: readonly DashboardCommandKind[]): void {
    for (const command of this.ledger.list(this.sequencer)) {
      if (this.isPending(command.status) && (kinds === undefined || kinds.includes(command.request.kind))) this.resume(command);
    }
  }

  list(): DashboardCommandRecord[] {
    return this.ledger.list(this.sequencer);
  }

  get(commandId: string): DashboardCommandRecord | null {
    return this.list().find((record) => record.request.commandId === commandId.toLowerCase()) ?? null;
  }

  checkpoint(throughEventId: DecimalUint64): CommandLedgerCheckpoint {
    return this.ledger.checkpoint(this.sequencer, throughEventId);
  }

  checkpointCallback(): (highWatermarkEventId: DecimalUint64) => CommandLedgerCheckpoint {
    return (highWatermarkEventId) => this.ledger.checkpointUnderSequencerLock(highWatermarkEventId);
  }

  history(commandId: string): DashboardCommandRecord[] {
    return this.ledger.history(commandId, this.sequencer);
  }

  submit(requestValue: unknown, actorContextValue: unknown): DashboardCommandRecord {
    let request: DashboardCommandRequest;
    let actorContext: ActorContext;
    try {
      request = validateDashboardCommandRequest(requestValue);
      actorContext = validateActorContext(actorContextValue, 'serverActorContext');
    } catch (error) {
      throw new DashboardControlError('invalid_request', error instanceof Error ? error.message : String(error));
    }
    const operation = OPERATION_BY_KIND[request.kind];
    this.assertActor(actorContext, request, operation, 'accepted');
    const requestHash = dashboardCommandRequestHash(request);
    const existing = this.get(request.commandId);
    if (existing !== null) {
      if (existing.requestHash !== requestHash) {
        throw new DashboardControlError(
          'command_id_conflict',
          `commandId ${request.commandId} was reused with a changed request`,
        );
      }
      const replay = this.coordinator.submit({
        operationId: actorContext.operationId,
        goalId: request.goalId,
        allowedOperation: operation,
        expectedGoalRevision: request.expectedRevision,
        payload: request as unknown as JsonValue,
      }, actorContext);
      const outcome = replay.outcome;

      if (
        replay.operationId !== actorContext.operationId
        || replay.goalId !== request.goalId
        || !replay.deduplicated
        || outcome === undefined
        || outcome.operationId !== actorContext.operationId
        || outcome.goalId !== request.goalId
        || outcome.status !== 'committed'
        || outcome.deduplicated !== true
      ) {
        throw new DashboardControlError(
          'invalid_request',
          `commandId ${request.commandId} retry did not match its exact durable mutation`,
        );
      }

      return this.isPending(existing.status) ? this.resume(existing) : existing;
    }

    const goal = this.resolveGoal(request);
    if (goal.revision !== request.expectedRevision) {
      throw new DashboardControlError(
        'revision_conflict',
        `Goal ${request.goalId} is revision ${goal.revision}, expected ${request.expectedRevision}`,
      );
    }
    const capability = this.capabilities()[request.kind];
    if (!capability.enabled) {
      throw new DashboardControlError('capability_unsupported', capability.reason ?? 'capability_unsupported');
    }
    this.commitAccepted(request, actorContext, operation, requestHash);
    return this.resume(this.getRequired(request.commandId));
  }

  acknowledge(commandId: string, acknowledgementValue: unknown): DashboardCommandRecord {
    const current = this.getRequired(commandId.toLowerCase());
    let acknowledgement: DashboardCommandAcknowledgement;
    try {
      acknowledgement = this.validateAcknowledgement(acknowledgementValue);
      if (current.acknowledgement !== null) {
        if (!sameJson(current.acknowledgement, acknowledgement)) {
          throw new DashboardControlError(
            'acknowledgement_mismatch',
            `command ${commandId} already has a different durable acknowledgement`,
          );
        }
        return current.status === 'acked' ? this.finishAcked(current) : current;
      }
      if (current.status !== 'delivered') {
        throw new DashboardControlError('acknowledgement_mismatch', `command ${commandId} is not awaiting acknowledgement`);
      }
      this.assertAcknowledgementIdentity(current, acknowledgement);
    } catch (error) {
      if (current.status === 'delivered' || current.status === 'acked') {
        this.persistIntervention(current, error);
      }
      throw error;
    }
    try {
      const acked = this.transition(current, 'acked', {
        consumerId: current.consumerId,
        consumerGeneration: current.consumerGeneration,
        ...commandTarget(current),
        acknowledgement,
      });
      return this.finishAcked(acked);
    } catch (error) {
      const latest = this.getRequired(current.request.commandId);
      if (latest.status === 'delivered' || latest.status === 'acked') {
        this.persistIntervention(latest, error);
      }
      throw error;
    }
  }

  reportConsumerFailure(commandId: string, consumerId: string, consumerGeneration: number, error: unknown): DashboardCommandRecord {
    const command = this.getRequired(commandId);
    if (command.consumerId !== consumerId || command.consumerGeneration !== consumerGeneration || command.status !== 'delivered') {
      throw new DashboardControlError('consumer_contract_invalid', 'Async failure must bind the exact delivered consumer generation');
    }
    return this.persistIntervention(command, error);
  }

  private isPending(status: DashboardCommandStatus): boolean {
    return status === 'accepted' || status === 'queued' || status === 'delivered' || status === 'acked';
  }

  private resume(command: DashboardCommandRecord): DashboardCommandRecord {
    let current = this.getRequired(command.request.commandId);
    if (this.actorContextProvider === undefined) {
      throw new DashboardControlError('capability_unsupported', 'server cannot issue phase ActorContext');
    }
    if (this.effectVerifier === undefined) return this.blockDelivery(current, 'effect_verifier_unavailable');

    while (this.isPending(current.status)) {
      if (current.status === 'accepted') {
        const consumer = this.consumersByKind.get(current.request.kind);
        if (consumer === undefined) return this.blockDelivery(current, 'consumer_unavailable');
        let target: DashboardCommandConsumerPreparation;
        try {
          target = validatePreparation(consumer.prepare(current), consumer);
        } catch (error) {
          return this.persistIntervention(
            current,
            error,
            'consumer_prepare_exception',
            'prepare',
            consumer,
          );
        }
        current = this.transition(current, 'queued', {
          consumerId: consumer.consumerId,
          consumerGeneration: consumer.generation,
          ...target,
          acknowledgement: null,
        });
        continue;
      }

      const consumer = this.exactConsumer(current);
      if (consumer === null) return this.blockDelivery(current, 'consumer_identity_mismatch');
      if (current.targetDispatch === null && current.targetCore == null) return this.blockDelivery(current, 'dispatch_identity_mismatch');
      let replayedTarget: DashboardCommandConsumerPreparation;
      try {
        replayedTarget = validatePreparation(consumer.prepare(current), consumer);
      } catch (error) {
        return this.persistIntervention(current, error, 'consumer_prepare_exception', 'prepare');
      }
      if (!sameJson(replayedTarget, commandTarget(current))) {
        return this.blockDelivery(current, 'dispatch_identity_mismatch');
      }

      if (current.status === 'acked') {
        try {
          const replayed = this.validateDelivery(consumer.deliver(current));
          if (replayed.acknowledgement === null || current.acknowledgement === null) {
            throw new DashboardControlError(
              'acknowledgement_mismatch',
              `command ${current.request.commandId} did not replay its durable acknowledgement`,
            );
          }
          const replayedAcknowledgement = this.validateAcknowledgement(replayed.acknowledgement);
          if (!sameJson(replayedAcknowledgement, current.acknowledgement)) {
            throw new DashboardControlError(
              'acknowledgement_mismatch',
              `command ${current.request.commandId} replayed different acknowledgement bytes`,
            );
          }
          return this.finishAcked(current);
        } catch (error) {
          return this.persistIntervention(current, error);
        }
      }

      let delivery: DashboardCommandConsumerDelivery;
      try {
        delivery = this.validateDelivery(consumer.deliver(current));
      } catch (error) {
        return this.persistIntervention(current, error);
      }
      if (current.status === 'queued') {
        current = this.transition(current, 'delivered', {
          consumerId: current.consumerId,
          consumerGeneration: current.consumerGeneration,
          ...commandTarget(current),
          acknowledgement: null,
        });
      }
      if (delivery.acknowledgement === null) return current;
      try {
        return this.acknowledge(current.request.commandId, delivery.acknowledgement);
      } catch (error) {
        return this.recoverPendingFailure(current, error);
      }
    }
    return current;
  }

  private exactConsumer(command: DashboardCommandRecord): DashboardCommandConsumer | null {
    const consumer = this.consumersByKind.get(command.request.kind);
    return consumer?.consumerId === command.consumerId
      && consumer.generation === command.consumerGeneration
      ? consumer
      : null;
  }

  private validateDelivery(value: DashboardCommandConsumerDelivery): DashboardCommandConsumerDelivery {
    if (
      value === null
      || typeof value !== 'object'
      || Array.isArray(value)
      || Object.keys(value).join('\0') !== 'acknowledgement'
    ) {
      throw new DashboardControlError('consumer_contract_invalid', 'consumer delivery has unknown or missing fields');
    }
    return value;
  }

  private validateAcknowledgement(value: unknown): DashboardCommandAcknowledgement {
    try {
      return validateDashboardCommandAcknowledgement(value);
    } catch (error) {
      throw new DashboardControlError(
        'acknowledgement_mismatch',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private recoverPendingFailure(
    command: DashboardCommandRecord,
    error: unknown,
  ): DashboardCommandRecord {
    const current = this.getRequired(command.request.commandId);
    if (current.status === 'intervention_required') return current;
    return this.persistIntervention(current, error);
  }

  private persistIntervention(
    command: DashboardCommandRecord,
    error: unknown,
    fallbackCode = 'consumer_delivery_exception',
    phase: 'prepare' | 'delivery' = 'delivery',
    preparationConsumer?: DashboardCommandConsumer,
  ): DashboardCommandRecord {
    const current = this.getRequired(command.request.commandId);
    if (current.status === 'intervention_required') return current;
    const isAcceptedPreparation = (
      current.status === 'accepted'
      && phase === 'prepare'
      && preparationConsumer !== undefined
    );
    const isBoundPending = (
      (current.status === 'queued' || current.status === 'delivered' || current.status === 'acked')
      && current.consumerId !== null
      && current.consumerGeneration !== null
      && (current.targetDispatch !== null || current.targetCore != null)
    );
    if (!isAcceptedPreparation && !isBoundPending) throw error;

    const consumerId = isAcceptedPreparation
      ? preparationConsumer!.consumerId
      : current.consumerId!;
    const consumerGeneration = isAcceptedPreparation
      ? preparationConsumer!.generation
      : current.consumerGeneration!;
    const targetDispatch = isAcceptedPreparation ? null : current.targetDispatch;
    const targetCore = isAcceptedPreparation ? undefined : current.targetCore ?? undefined;
    const rawMessage = publicDiagnosticMessage(error);
    const errorCode = diagnosticCode(error, fallbackCode);
    const diagnostic: DashboardCommandDiagnostic = {
      schemaVersion: 1,
      kind: 'dashboard_command_intervention',
      phase,
      commandId: current.request.commandId,
      requestHash: current.requestHash,
      commandRevision: current.revision,
      consumerId,
      consumerGeneration,
      dispatchId: targetDispatch?.dispatchId ?? null,
      dispatchGeneration: targetDispatch?.dispatchGeneration ?? null,
      ...(targetCore === undefined ? {} : { targetCore }),
      errorCode,
      rawMessage,
      rawMessageHash: dashboardCommandDiagnosticMessageHash(rawMessage),
      occurredAt: this.now().toISOString(),
    };
    return this.transition(current, 'intervention_required', {
      consumerId,
      consumerGeneration,
      targetDispatch,
      ...(targetCore === undefined ? {} : { targetCore }),
      acknowledgement: current.acknowledgement,
      diagnostic,
    });
  }

  private assertAcknowledgementIdentity(
    command: DashboardCommandRecord,
    acknowledgement: DashboardCommandAcknowledgement,
  ): void {
    const proof = acknowledgement.effectProof;
    if (
      (command.targetDispatch === null && command.targetCore == null)
      || !sameJson(acknowledgement.targetCore ?? null, command.targetCore ?? null)
      || acknowledgement.commandId !== command.request.commandId
      || acknowledgement.consumerId !== command.consumerId
      || acknowledgement.consumerGeneration !== command.consumerGeneration
      || acknowledgement.dispatchId !== (command.targetDispatch?.dispatchId ?? null)
      || acknowledgement.dispatchGeneration !== (command.targetDispatch?.dispatchGeneration ?? null)
      || (acknowledgement.outcome === 'rejected' && proof !== null)
      || (
        acknowledgement.outcome === 'applied'
        && proof !== null
        && (
          proof.commandId !== command.request.commandId
          || proof.requestHash !== command.requestHash
          || proof.commandRevision !== command.revision - 1
          || proof.goalId !== command.request.goalId
          || proof.consumerId !== command.consumerId
          || proof.consumerGeneration !== command.consumerGeneration
          || proof.dispatchId !== (command.targetDispatch?.dispatchId ?? null)
          || proof.dispatchGeneration !== (command.targetDispatch?.dispatchGeneration ?? null)
          || !sameJson(proof.targetCore ?? null, command.targetCore ?? null)
        )
      )
    ) {
      throw new DashboardControlError(
        'acknowledgement_mismatch',
        'acknowledgement does not match the exact delivered command identity',
      );
    }
  }

  private finishAcked(command: DashboardCommandRecord): DashboardCommandRecord {
    const acknowledgement = command.acknowledgement;
    if (command.status !== 'acked' || acknowledgement === null) {
      throw new DashboardControlError('acknowledgement_mismatch', 'command is not durably acknowledged');
    }
    if (acknowledgement.outcome === 'rejected') {
      return this.transition(command, 'rejected', {
        consumerId: command.consumerId,
        consumerGeneration: command.consumerGeneration,
        ...commandTarget(command),
        acknowledgement,
      });
    }
    const proof = acknowledgement.effectProof;
    if (proof === null) return this.blockDelivery(command, 'effect_proof_missing');
    if (this.effectVerifier === undefined) return this.blockDelivery(command, 'effect_verifier_unavailable');
    let verified: boolean;
    try {
      verified = this.effectVerifier.verifyApplied(command, proof);
    } catch (error) {
      return this.persistIntervention(command, error, 'effect_verifier_exception');
    }
    if (verified !== true) return this.blockDelivery(command, 'effect_verification_failed');
    return this.transition(command, 'applied', {
      consumerId: command.consumerId,
      consumerGeneration: command.consumerGeneration,
      ...commandTarget(command),
      acknowledgement,
    });
  }

  private blockDelivery(
    command: DashboardCommandRecord,
    blockedReason: DashboardCommandBlockedReason,
  ): DashboardCommandRecord {
    return this.transition(command, 'delivery_blocked', {
      consumerId: command.consumerId,
      consumerGeneration: command.consumerGeneration,
      ...commandTarget(command),
      acknowledgement: command.acknowledgement,
      blockedReason,
    });
  }

  private commitAccepted(
    request: DashboardCommandRequest,
    actorContext: ActorContext,
    operation: ControlPlaneOperation,
    requestHash: string,
  ): void {
    const submission = this.coordinator.submit({
      operationId: actorContext.operationId,
      goalId: request.goalId,
      allowedOperation: operation,
      expectedGoalRevision: request.expectedRevision,
      payload: request as unknown as JsonValue,
    }, actorContext);
    if (submission.outcome?.status === 'rejected') this.throwOutcome(submission.outcome.code, submission.outcome.currentRevision);
    const outcomes = this.coordinator.drainGoal(request.goalId, (goal, _intent, verifiedActor) => {
      const acceptedAt = verifiedActor.issuedAt;
      const command = validateDashboardCommandRecord({
        schemaVersion: 1,
        kind: 'dashboard_command',
        revision: 1,
        request,
        requestHash,
        operationId: verifiedActor.operationId,
        actorContext: verifiedActor,
        status: 'accepted',
        consumerId: null,
        consumerGeneration: null,
        targetDispatch: null,
        acknowledgement: null,
        acceptedAt,
        updatedAt: acceptedAt,
        eventId: null,
      });
      return {
        goal: { ...goal, revision: goal.revision + 1, updatedAt: acceptedAt },
        result: { commandId: request.commandId, commandRevision: 1, status: 'accepted' },
        event: { type: 'dashboard_command_status', command: command as unknown as JsonValue },
      };
    }, actorContext.operationId);
    const outcome = outcomes.find((candidate) => candidate.operationId === actorContext.operationId);
    if (!outcome || outcome.status !== 'committed') {
      this.throwOutcome(outcome?.code, outcome?.currentRevision);
    }
  }

  private transition(
    previous: DashboardCommandRecord,
    status: DashboardCommandStatus,
    delivery: Pick<
      DashboardCommandRecord,
      'consumerId' | 'consumerGeneration' | 'targetDispatch' | 'targetCore' | 'acknowledgement' | 'blockedReason' | 'diagnostic'
    >,
  ): DashboardCommandRecord {
    const goal = this.resolveGoal(previous.request);
    const operation = OPERATION_BY_KIND[previous.request.kind];
    const operationId = dashboardCommandOperationId(
      previous.request.commandId,
      `${status}:${previous.revision + 1}`,
    );
    if (this.actorContextProvider === undefined) {
      throw new DashboardControlError('capability_unsupported', 'server cannot issue phase ActorContext');
    }
    const actorContext = this.actorContextProvider!.issue({
      goalId: goal.goalId,
      operation,
      operationId,
      bindingGeneration: goal.administratorBindingGeneration,
      phase: status,
    });
    this.assertActor(actorContext, previous.request, operation, `${status}:${previous.revision + 1}`);
    const submission = this.coordinator.submit({
      operationId,
      goalId: goal.goalId,
      allowedOperation: operation,
      expectedGoalRevision: goal.revision,
      payload: {
        commandId: previous.request.commandId,
        requestHash: previous.requestHash,
        commandRevision: previous.revision + 1,
        status,
      },
    }, actorContext);
    if (submission.outcome?.status === 'rejected') this.throwOutcome(submission.outcome.code, submission.outcome.currentRevision);
    const outcomes = this.coordinator.drainGoal(goal.goalId, (currentGoal, _intent, verifiedActor) => {
      const normalizedDelivery = delivery.diagnostic === undefined || delivery.diagnostic === null
        ? delivery
        : {
            ...delivery,
            diagnostic: { ...delivery.diagnostic, occurredAt: verifiedActor.issuedAt },
          };
      const command = validateDashboardCommandRecord({
        ...previous,
        revision: previous.revision + 1,
        operationId,
        actorContext: verifiedActor,
        status,
        ...normalizedDelivery,
        updatedAt: verifiedActor.issuedAt,
        eventId: null,
      });
      return {
        goal: { ...currentGoal, revision: currentGoal.revision + 1, updatedAt: verifiedActor.issuedAt },
        result: { commandId: previous.request.commandId, commandRevision: command.revision, status },
        event: { type: 'dashboard_command_status', command: command as unknown as JsonValue },
      };
    }, operationId);
    const outcome = outcomes.find((candidate) => candidate.operationId === operationId);
    if (!outcome || outcome.status !== 'committed') this.throwOutcome(outcome?.code, outcome?.currentRevision);
    return this.getRequired(previous.request.commandId);
  }

  private resolveGoal(request: DashboardCommandRequest): GoalRecord {
    const goal = readGoalRecord(this.coordinator.paths as ZigrixPaths, request.goalId);
    if (goal === null) throw new DashboardControlError('goal_not_found', `Goal ${request.goalId} does not exist`);
    const membership = request.taskId === null
      ? undefined
      : goal.taskMemberships.find((candidate) => candidate.taskId === request.taskId);
    if (request.taskId !== null && membership === undefined) {
      throw new DashboardControlError('task_not_found', `Task ${request.taskId} is not a member of Goal ${request.goalId}`);
    }
    if (
      request.kind === 'reassign_owner'
      && membership !== undefined
      && !membership.requiredUnitIds.includes((request.payload as { unitId: string }).unitId)
    ) {
      throw new DashboardControlError(
        'task_not_found',
        `Unit ${(request.payload as { unitId: string }).unitId} is not required by Task ${request.taskId}`,
      );
    }
    return goal;
  }

  private assertActor(
    actor: ActorContext,
    request: DashboardCommandRequest,
    operation: ControlPlaneOperation,
    phase: string,
  ): void {
    const expectedOperationId = dashboardCommandOperationId(request.commandId, phase);
    if (
      actor.actorKind !== 'administrator'
      || actor.goalId !== request.goalId
      || actor.allowedOperation !== operation
      || actor.operationId !== expectedOperationId
    ) {
      throw new DashboardControlError(
        'invalid_request',
        'server ActorContext must be Administrator-scoped to the exact Goal, command operation, and phase',
      );
    }
  }

  private getRequired(commandId: string): DashboardCommandRecord {
    const command = this.get(commandId);
    if (command === null) throw new DashboardControlError('invalid_request', `command ${commandId} does not exist`);
    return command;
  }

  private throwOutcome(code?: string, currentRevision?: number): never {
    if (code === 'revision_conflict') {
      throw new DashboardControlError('revision_conflict', `Goal revision conflict; current revision is ${currentRevision}`);
    }
    if (code === 'goal_not_found') {
      throw new DashboardControlError('goal_not_found', 'Goal does not exist');
    }
    throw new DashboardControlError('invalid_request', code ?? 'dashboard command mutation did not commit');
  }
}
