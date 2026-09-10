import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  CanonicalSchemaError,
  type ActorContext,
  type DecimalUint64,
  type JsonValue,
  expectDecimalUint64,
  expectEnum,
  expectExactKeys,
  expectIsoTimestamp,
  expectJsonValue,
  expectRecord,
  expectSafeInteger,
  expectString,
  readCanonicalJsonFile,
  validateActorContext,
  validateOperationReference,
  withCanonicalStoreLock,
  writeCanonicalJsonFileAtomic,
} from './control-plane-schema.js';
import {
  type CommandLedgerCheckpoint,
  type EventOperationWitness,
  type EventSequencer,
  type ResolvedEvent,
  validateEventSequencerState,
} from './event-sequencer.js';
import type { ZigrixPaths } from './paths.js';
import { resolveEventSequencerLogPath, resolveEventSequencerStatePath } from './paths.js';

export const DASHBOARD_COMMAND_KINDS = [
  'follow_up',
  'pause',
  'resume',
  'retry',
  'reassign_owner',
  'reassign_runtime',
  'resolve_gate',
] as const;
export type DashboardCommandKind = typeof DASHBOARD_COMMAND_KINDS[number];

export const DASHBOARD_COMMAND_STATUSES = [
  'accepted',
  'queued',
  'delivered',
  'acked',
  'applied',
  'rejected',
  'delivery_blocked',
  'intervention_required',
  'superseded',
] as const;
export type DashboardCommandStatus = typeof DASHBOARD_COMMAND_STATUSES[number];

export const DASHBOARD_COMMAND_BLOCKED_REASONS = [
  'consumer_unavailable',
  'consumer_identity_mismatch',
  'dispatch_identity_mismatch',
  'effect_verifier_unavailable',
  'effect_proof_missing',
  'effect_verification_failed',
] as const;
export type DashboardCommandBlockedReason = typeof DASHBOARD_COMMAND_BLOCKED_REASONS[number];

export type DashboardCommandRequest = {
  schemaVersion: 1;
  commandId: string;
  goalId: string;
  taskId: string | null;
  expectedRevision: number;
  kind: DashboardCommandKind;
  payload: JsonValue;
};

export type DashboardCommandTargetDispatch = {
  dispatchId: string;
  dispatchGeneration: number;
};
export type DashboardCommandTargetCore =
  | { kind: 'goal_control'; goalId: string; version: number }
  | { kind: 'task_plan'; goalId: string; taskId: string; version: number };
export type DashboardObservableEffectProof = {
  schemaVersion: 1;
  commandId: string;
  requestHash: string;
  commandRevision: number;
  goalId: string;
  committedGoalRevision: number;
  consumerId: string;
  consumerGeneration: number;
  dispatchId: string | null;
  dispatchGeneration: number | null;
  targetCore?: DashboardCommandTargetCore;
  effectOperationId: string;
  effectEventId: DecimalUint64;
  evidenceHash: string;
};


export type DashboardCommandAcknowledgement = {
  commandId: string;
  consumerId: string;
  consumerGeneration: number;
  dispatchId: string | null;
  dispatchGeneration: number | null;
  targetCore?: DashboardCommandTargetCore;
  acknowledgementId: string;
  outcome: 'applied' | 'rejected';
  acknowledgedAt: string;
  effectProof: DashboardObservableEffectProof | null;

};
export type DashboardCommandDiagnosticPhase = 'prepare' | 'delivery';
export type DashboardCommandDiagnostic = {
  schemaVersion: 1;
  kind: 'dashboard_command_intervention';
  phase: DashboardCommandDiagnosticPhase;
  targetCore?: DashboardCommandTargetCore;
  commandId: string;
  requestHash: string;
  commandRevision: number;
  consumerId: string;
  consumerGeneration: number;
  dispatchId: string | null;
  dispatchGeneration: number | null;
  errorCode: string;
  rawMessage: string;
  rawMessageHash: string;
  occurredAt: string;
};

export type DashboardCommandRecord = {
  schemaVersion: 1;
  kind: 'dashboard_command';
  revision: number;
  request: DashboardCommandRequest;
  requestHash: string;
  operationId: string;
  actorContext: ActorContext;
  status: DashboardCommandStatus;
  consumerId: string | null;
  consumerGeneration: number | null;
  targetDispatch: DashboardCommandTargetDispatch | null;
  targetCore?: DashboardCommandTargetCore | null;
  acknowledgement: DashboardCommandAcknowledgement | null;
  blockedReason?: DashboardCommandBlockedReason | null;
  diagnostic?: DashboardCommandDiagnostic | null;
  acceptedAt: string;
  updatedAt: string;
  eventId: DecimalUint64 | null;
};

export type DashboardCommandLedgerState = {
  schemaVersion: 1;
  kind: 'dashboard_command_ledger';
  revision: number;
  records: DashboardCommandRecord[];
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const MAX_DIAGNOSTIC_CODE_LENGTH = 64;
const MAX_DIAGNOSTIC_MESSAGE_LENGTH = 512;
const DIAGNOSTIC_CODE_PATTERN = /^[a-z][a-z0-9_]*$/;
const LEDGER_FILE = 'dashboard-command-ledger.json';
const LEDGER_MARKER = 'dashboard-command-ledger.initialized';
const LEDGER_LOCK = 'dashboard-command-ledger.lock';

function stableJson(value: unknown): string {
  if (value === undefined) throw new Error('undefined is not canonical JSON');
  if (value === null || typeof value !== 'object') return JSON.stringify(value) as string;
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
}

function sha256(domain: string, value: unknown): string {
  return createHash('sha256').update(`${domain}\0${stableJson(value)}`, 'utf8').digest('hex');
}

export function dashboardCommandDiagnosticMessageHash(rawMessageValue: unknown): string {
  const rawMessage = expectString(rawMessageValue, 'rawMessage');
  return createHash('sha256')
    .update(`zigrix:dashboard-command-diagnostic-message:v1\0${rawMessage}`, 'utf8')
    .digest('hex');
}

function expectUuid(value: unknown, location: string): string {
  const result = expectString(value, location);
  if (!UUID_PATTERN.test(result)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'expected a UUID');
  }
  return result.toLowerCase();
}

export function dashboardCommandEventOperationId(operationIdValue: string): string {
  const operationId = expectUuid(operationIdValue, 'dashboardCommandOperationId');
  const digest = createHash('sha256')
    .update(`zigrix-dashboard-command-event-v1\0${operationId}`, 'utf8')
    .digest('hex')
    .slice(0, 32)
    .split('');
  digest[12] = '5';
  digest[16] = ((Number.parseInt(digest[16]!, 16) & 0x3) | 0x8).toString(16);
  const compact = digest.join('');
  return `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20)}`;
}

function expectSha256(value: unknown, location: string): string {
  const result = expectString(value, location);
  if (!HASH_PATTERN.test(result)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'expected a lowercase SHA-256 digest');
  }
  return result;
}

function expectEmptyPayload(value: unknown, location: string): JsonValue {
  const record = expectRecord(value, location);
  expectExactKeys(record, [], [], location);
  return {};
}

function validateCommandPayload(kind: DashboardCommandKind, value: unknown, location: string): JsonValue {
  if (kind === 'pause' || kind === 'resume' || kind === 'retry') return expectEmptyPayload(value, location);
  const record = expectRecord(value, location);
  if (kind === 'follow_up') {
    expectExactKeys(record, ['message'], [], location);
    return { message: expectString(record.message, `${location}.message`) };
  }
  if (kind === 'reassign_owner') {
    expectExactKeys(record, ['unitId', 'ownerId'], [], location);
    return {
      unitId: expectString(record.unitId, `${location}.unitId`),
      ownerId: expectString(record.ownerId, `${location}.ownerId`),
    };
  }

  if (kind === 'reassign_runtime') {
    expectExactKeys(record, ['runtimeId'], [], location);
    return { runtimeId: expectString(record.runtimeId, `${location}.runtimeId`) };
  }
  expectExactKeys(record, ['gateId', 'resolution', 'note'], [], location);
  return {
    gateId: expectString(record.gateId, `${location}.gateId`),
    resolution: expectEnum(record.resolution, ['approved', 'rejected'] as const, `${location}.resolution`),
    note: record.note === null ? null : expectString(record.note, `${location}.note`),
  };
}

export function validateDashboardCommandRequest(
  value: unknown,
  location = 'dashboardCommandRequest',
): DashboardCommandRequest {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    ['schemaVersion', 'commandId', 'goalId', 'taskId', 'expectedRevision', 'kind', 'payload'],
    [],
    location,
  );
  if (record.schemaVersion !== 1) {
    throw new CanonicalSchemaError('unknown_schema', `${location}.schemaVersion`, 'expected 1');
  }
  const kind = expectEnum(record.kind, DASHBOARD_COMMAND_KINDS, `${location}.kind`);
  const taskId = record.taskId === null ? null : expectString(record.taskId, `${location}.taskId`);
  if (['pause', 'resume'].includes(kind) && taskId !== null) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.taskId`, `${kind} is Goal-scoped`);
  }
  if (['retry', 'reassign_owner', 'reassign_runtime', 'resolve_gate'].includes(kind) && taskId === null) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.taskId`, `${kind} is task-scoped`);
  }


  return {
    schemaVersion: 1,
    commandId: expectUuid(record.commandId, `${location}.commandId`),
    goalId: expectString(record.goalId, `${location}.goalId`),
    taskId,
    expectedRevision: expectSafeInteger(record.expectedRevision, `${location}.expectedRevision`),
    kind,
    payload: validateCommandPayload(kind, record.payload, `${location}.payload`),
  };
}

export function dashboardCommandRequestHash(requestValue: unknown): string {
  return sha256(
    'zigrix:dashboard-command-request:v1',
    validateDashboardCommandRequest(requestValue),
  );
}

function validateTargetDispatch(value: unknown, location: string): DashboardCommandTargetDispatch {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['dispatchId', 'dispatchGeneration'], [], location);
  return {
    dispatchId: expectString(record.dispatchId, `${location}.dispatchId`),
    dispatchGeneration: expectSafeInteger(record.dispatchGeneration, `${location}.dispatchGeneration`, 1),
  };
}
export function validateDashboardCommandTargetCore(value: unknown, location = 'targetCore'): DashboardCommandTargetCore {
  const target = expectRecord(value, location);
  const kind = expectEnum(target.kind, ['goal_control', 'task_plan'] as const, location + '.kind');
  expectExactKeys(target, ['kind', 'goalId', 'version', ...(kind === 'task_plan' ? ['taskId'] : [])], [], location);
  const goalId = expectString(target.goalId, location + '.goalId');
  const version = expectSafeInteger(target.version, location + '.version', kind === 'task_plan' ? 1 : 0);
  return kind === 'task_plan' ? { kind, goalId, taskId: expectString(target.taskId, location + '.taskId'), version } : { kind, goalId, version };
}

function acknowledgementTarget(record: Record<string, unknown>, location: string) {
  if (record.targetCore !== undefined) {
    if (record.dispatchId !== null || record.dispatchGeneration !== null) throw new CanonicalSchemaError('invalid_canonical', location, 'core and dispatch targets are mutually exclusive');
    const targetCore = validateDashboardCommandTargetCore(record.targetCore, location + '.targetCore');
    if (typeof record.goalId === 'string' && targetCore.goalId !== record.goalId) throw new CanonicalSchemaError('invalid_canonical', location, 'core target belongs to another Goal');
    return { dispatchId: null, dispatchGeneration: null, targetCore };
  }
  return { dispatchId: expectString(record.dispatchId, location + '.dispatchId'),
    dispatchGeneration: expectSafeInteger(record.dispatchGeneration, location + '.dispatchGeneration', 1) };
}

export function validateDashboardObservableEffectProof(
  value: unknown,
  location = 'dashboardObservableEffectProof',
): DashboardObservableEffectProof {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'schemaVersion',
      'commandId',
      'requestHash',
      'commandRevision',
      'goalId',
      'committedGoalRevision',
      'consumerId',
      'consumerGeneration',
      'dispatchId',
      'dispatchGeneration',
      'effectOperationId',
      'effectEventId',
      'evidenceHash',
    ],
    ['targetCore'],
    location,
  );
  if (record.schemaVersion !== 1) {
    throw new CanonicalSchemaError('unknown_schema', `${location}.schemaVersion`, 'expected 1');
  }
  return {
    schemaVersion: 1,
    commandId: expectUuid(record.commandId, `${location}.commandId`),
    requestHash: expectSha256(record.requestHash, `${location}.requestHash`),
    commandRevision: expectSafeInteger(record.commandRevision, `${location}.commandRevision`, 1),
    goalId: expectString(record.goalId, `${location}.goalId`),
    committedGoalRevision: expectSafeInteger(record.committedGoalRevision, `${location}.committedGoalRevision`, 1),
    consumerId: expectString(record.consumerId, `${location}.consumerId`),
    consumerGeneration: expectSafeInteger(record.consumerGeneration, `${location}.consumerGeneration`, 1),
    ...acknowledgementTarget(record, location),
    effectOperationId: expectString(record.effectOperationId, `${location}.effectOperationId`),

    effectEventId: expectDecimalUint64(record.effectEventId, `${location}.effectEventId`),
    evidenceHash: expectSha256(record.evidenceHash, `${location}.evidenceHash`),
  };
}


export function validateDashboardCommandAcknowledgement(
  value: unknown,
  location = 'dashboardCommandAcknowledgement',
): DashboardCommandAcknowledgement {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'commandId',
      'consumerId',
      'consumerGeneration',
      'dispatchId',
      'dispatchGeneration',
      'acknowledgementId',
      'outcome',
      'acknowledgedAt',
      'effectProof',

    ],
    ['targetCore'],
    location,
  );
  return {
    commandId: expectUuid(record.commandId, `${location}.commandId`),
    consumerId: expectString(record.consumerId, `${location}.consumerId`),
    consumerGeneration: expectSafeInteger(record.consumerGeneration, `${location}.consumerGeneration`, 1),
    ...acknowledgementTarget(record, location),
    acknowledgementId: expectString(record.acknowledgementId, `${location}.acknowledgementId`),
    outcome: expectEnum(record.outcome, ['applied', 'rejected'] as const, `${location}.outcome`),
    acknowledgedAt: expectIsoTimestamp(record.acknowledgedAt, `${location}.acknowledgedAt`),
    effectProof: record.effectProof === null
      ? null
      : validateDashboardObservableEffectProof(record.effectProof, `${location}.effectProof`),

  };
}

export function validateDashboardCommandDiagnostic(
  value: unknown,
  location = 'dashboardCommandDiagnostic',
): DashboardCommandDiagnostic {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'schemaVersion',
      'kind',
      'phase',
      'commandId',
      'requestHash',
      'commandRevision',
      'consumerId',
      'consumerGeneration',
      'dispatchId',
      'dispatchGeneration',
      'errorCode',
      'rawMessage',
      'rawMessageHash',
      'occurredAt',
    ],
    ['targetCore'],
    location,
  );
  if (record.schemaVersion !== 1 || record.kind !== 'dashboard_command_intervention') {
    throw new CanonicalSchemaError('unknown_schema', location, 'expected dashboard_command_intervention schema version 1');
  }
  const phase = expectEnum(record.phase, ['prepare', 'delivery'] as const, `${location}.phase`);
  const dispatchId = record.dispatchId === null
    ? null
    : expectString(record.dispatchId, `${location}.dispatchId`);
  const dispatchGeneration = record.dispatchGeneration === null
    ? null
    : expectSafeInteger(record.dispatchGeneration, `${location}.dispatchGeneration`, 1);
  const targetCore = record.targetCore === undefined ? undefined : validateDashboardCommandTargetCore(record.targetCore, location + '.targetCore');
  if ((dispatchId === null) !== (dispatchGeneration === null) || (targetCore !== undefined && dispatchId !== null)
    || (phase === 'delivery' && dispatchId === null && targetCore === undefined)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      location,
      'diagnostic dispatch identity must be complete and is required outside preparation',
    );
  }
  const rawMessage = expectString(record.rawMessage, `${location}.rawMessage`);
  if (rawMessage.length > MAX_DIAGNOSTIC_MESSAGE_LENGTH) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.rawMessage`,
      `must contain at most ${MAX_DIAGNOSTIC_MESSAGE_LENGTH} characters`,
    );
  }
  const errorCode = expectString(record.errorCode, `${location}.errorCode`);
  if (errorCode.length > MAX_DIAGNOSTIC_CODE_LENGTH || !DIAGNOSTIC_CODE_PATTERN.test(errorCode)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.errorCode`,
      'expected a bounded lowercase reason code',
    );
  }
  const rawMessageHash = expectSha256(record.rawMessageHash, `${location}.rawMessageHash`);
  if (rawMessageHash !== dashboardCommandDiagnosticMessageHash(rawMessage)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.rawMessageHash`, 'does not bind the exact raw message');
  }
  return {
    schemaVersion: 1,
    kind: 'dashboard_command_intervention',
    phase,
    commandId: expectUuid(record.commandId, `${location}.commandId`),
    requestHash: expectSha256(record.requestHash, `${location}.requestHash`),
    commandRevision: expectSafeInteger(record.commandRevision, `${location}.commandRevision`, 1),
    consumerId: expectString(record.consumerId, `${location}.consumerId`),
    consumerGeneration: expectSafeInteger(record.consumerGeneration, `${location}.consumerGeneration`, 1),
    dispatchId,
    dispatchGeneration,
    ...(targetCore === undefined ? {} : { targetCore }),
    errorCode,
    rawMessage,
    rawMessageHash,
    occurredAt: expectIsoTimestamp(record.occurredAt, `${location}.occurredAt`),
  };
}

export function validateDashboardCommandRecord(
  value: unknown,
  location = 'dashboardCommandRecord',
): DashboardCommandRecord {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'schemaVersion',
      'kind',
      'revision',
      'request',
      'requestHash',
      'operationId',
      'actorContext',
      'status',
      'consumerId',
      'consumerGeneration',
      'targetDispatch',
      'acknowledgement',
      'acceptedAt',
      'updatedAt',
      'eventId',
    ],
    ['blockedReason', 'diagnostic', 'targetCore'],
    location,
  );
  if (record.schemaVersion !== 1 || record.kind !== 'dashboard_command') {
    throw new CanonicalSchemaError('unknown_schema', location, 'expected dashboard_command schema version 1');
  }
  const request = validateDashboardCommandRequest(record.request, `${location}.request`);
  const requestHash = expectSha256(record.requestHash, `${location}.requestHash`);
  if (requestHash !== dashboardCommandRequestHash(request)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.requestHash`, 'does not bind the exact request');
  }
  const revision = expectSafeInteger(record.revision, `${location}.revision`, 1);
  const status = expectEnum(record.status, DASHBOARD_COMMAND_STATUSES, `${location}.status`);
  const consumerId = record.consumerId === null ? null : expectString(record.consumerId, `${location}.consumerId`);
  const consumerGeneration = record.consumerGeneration === null
    ? null
    : expectSafeInteger(record.consumerGeneration, `${location}.consumerGeneration`, 1);
  const targetDispatch = record.targetDispatch === null
    ? null
    : validateTargetDispatch(record.targetDispatch, `${location}.targetDispatch`);
  const targetCore = record.targetCore === undefined || record.targetCore === null ? null : validateDashboardCommandTargetCore(record.targetCore, location + '.targetCore');
  if (targetCore !== null && (targetDispatch !== null || targetCore.goalId !== request.goalId
    || targetCore.kind === 'task_plan' && targetCore.taskId !== request.taskId)) throw new CanonicalSchemaError('invalid_canonical', location, 'core target does not match the command scope');
  const acknowledgement = record.acknowledgement === null
    ? null
    : validateDashboardCommandAcknowledgement(record.acknowledgement, `${location}.acknowledgement`);
  const diagnostic = record.diagnostic === undefined || record.diagnostic === null
    ? null
    : validateDashboardCommandDiagnostic(record.diagnostic, `${location}.diagnostic`);
  const blockedReason = record.blockedReason === undefined || record.blockedReason === null
    ? null
    : expectEnum(
        record.blockedReason,
        DASHBOARD_COMMAND_BLOCKED_REASONS,
        `${location}.blockedReason`,
      );
  const eventId = record.eventId === null ? null : expectDecimalUint64(record.eventId, `${location}.eventId`);
  const requiresConsumer = ['queued', 'delivered', 'acked', 'applied', 'intervention_required'].includes(status);
  if (requiresConsumer && (consumerId === null || consumerGeneration === null)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      location,
      `${status} requires a concrete consumer generation`,
    );
  }
  const requiresTarget = ['queued', 'delivered', 'acked', 'applied'].includes(status)
    || (status === 'intervention_required' && (diagnostic?.dispatchId !== null || diagnostic?.targetCore !== undefined));
  if (requiresTarget && targetDispatch === null && targetCore === null) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      location,
      `${status} requires a concrete target dispatch`,
    );
  }
  if ((consumerId === null) !== (consumerGeneration === null)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'consumerId and consumerGeneration must both be null or concrete');
  }
  if (status === 'accepted' && (consumerId !== null || targetDispatch !== null || targetCore !== null || acknowledgement !== null)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'accepted commands cannot claim delivery or acknowledgement');
  }
  if ((status === 'acked' || status === 'applied') && acknowledgement === null) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.acknowledgement`, `${status} requires an exact acknowledgement`);
  }
  if (status === 'applied' && acknowledgement?.outcome !== 'applied') {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.acknowledgement`, 'applied requires an applied acknowledgement');
  }
  if (status === 'queued' || status === 'delivered') {
    if (acknowledgement !== null) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.acknowledgement`, `${status} cannot contain an acknowledgement`);
    }
  }
  if (status === 'intervention_required') {
    if (
      diagnostic === null
      || diagnostic.commandId !== request.commandId
      || diagnostic.requestHash !== requestHash
      || diagnostic.commandRevision + 1 !== revision
      || diagnostic.consumerId !== consumerId
      || diagnostic.consumerGeneration !== consumerGeneration
      || (targetDispatch === null) !== (diagnostic.dispatchId === null)
      || stableJson(targetCore) !== stableJson(diagnostic.targetCore ?? null)
      || (
        targetDispatch !== null
        && (
          diagnostic.dispatchId !== targetDispatch.dispatchId
          || diagnostic.dispatchGeneration !== targetDispatch.dispatchGeneration
        )
      )
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.diagnostic`,
        'intervention status requires a diagnostic bound to the exact prior command revision, consumer, and optional dispatch identity',
      );
    }
  } else if (diagnostic !== null) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.diagnostic`, 'diagnostics require intervention status');
  }
  if (status === 'delivery_blocked') {
    if (blockedReason === null) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.blockedReason`,
        'delivery_blocked requires a bounded reason code',
      );
    }
  } else if (blockedReason !== null) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.blockedReason`,
      'blockedReason requires delivery_blocked status',
    );
  }
  if (acknowledgement !== null) {
    if (
      (targetDispatch === null && targetCore === null)
      || stableJson(acknowledgement.targetCore ?? null) !== stableJson(targetCore)
      || acknowledgement.commandId !== request.commandId
      || acknowledgement.consumerId !== consumerId
      || acknowledgement.consumerGeneration !== consumerGeneration
      || acknowledgement.dispatchId !== (targetDispatch?.dispatchId ?? null)
      || acknowledgement.dispatchGeneration !== (targetDispatch?.dispatchGeneration ?? null)
    ) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.acknowledgement`, 'does not match the exact command dispatch identity');
    }
    const proof = acknowledgement.effectProof;
    if (acknowledgement.outcome === 'rejected' && proof !== null) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.acknowledgement.effectProof`,
        'rejected acknowledgements cannot claim observable-effect proof',
      );
    }
    if (acknowledgement.outcome === 'applied' && proof !== null) {
      if (
        proof.commandId !== request.commandId
        || proof.requestHash !== requestHash
        || proof.goalId !== request.goalId
        || proof.consumerId !== consumerId
        || proof.consumerGeneration !== consumerGeneration
        || proof.dispatchId !== (targetDispatch?.dispatchId ?? null)
        || proof.dispatchGeneration !== (targetDispatch?.dispatchGeneration ?? null)
        || stableJson(proof.targetCore ?? null) !== stableJson(targetCore)
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          `${location}.acknowledgement.effectProof`,
          'does not match the exact command and dispatch identity',
        );
      }
    }
    if (status === 'applied' && proof === null) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.acknowledgement.effectProof`,
        'applied status requires canonical observable-effect proof',
      );
    }

  }
  const acceptedAt = expectIsoTimestamp(record.acceptedAt, `${location}.acceptedAt`);
  const updatedAt = expectIsoTimestamp(record.updatedAt, `${location}.updatedAt`);
  if (Date.parse(updatedAt) < Date.parse(acceptedAt)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.updatedAt`, 'must not precede acceptedAt');
  }
  if (acknowledgement !== null) {
    const acknowledgedAt = Date.parse(acknowledgement.acknowledgedAt);
    if (acknowledgedAt < Date.parse(acceptedAt) || acknowledgedAt > Date.parse(updatedAt)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.acknowledgement.acknowledgedAt`,
        'must fall between acceptedAt and the acknowledging transition',
      );
    }
  }
  if (diagnostic !== null) {
    const occurredAt = Date.parse(diagnostic.occurredAt);
    if (occurredAt < Date.parse(acceptedAt) || occurredAt > Date.parse(updatedAt)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.diagnostic.occurredAt`,
        'must fall between acceptedAt and the intervention transition',
      );
    }
  }
  return {
    schemaVersion: 1,
    kind: 'dashboard_command',
    revision,
    request,
    requestHash,
    operationId: expectUuid(record.operationId, `${location}.operationId`),
    actorContext: validateActorContext(record.actorContext, `${location}.actorContext`),
    status,
    consumerId,
    consumerGeneration,
    targetDispatch,
    ...(record.targetCore === undefined ? {} : { targetCore }),
    acknowledgement,
    ...(record.blockedReason === undefined ? {} : { blockedReason }),
    ...(record.diagnostic === undefined ? {} : { diagnostic }),
    acceptedAt,
    updatedAt,
    eventId,
  };
}

const ALLOWED_TRANSITIONS: Readonly<Record<DashboardCommandStatus, readonly DashboardCommandStatus[]>> = {
  accepted: ['queued', 'rejected', 'delivery_blocked', 'intervention_required', 'superseded'],
  queued: ['delivered', 'rejected', 'delivery_blocked', 'intervention_required', 'superseded'],
  delivered: ['acked', 'rejected', 'delivery_blocked', 'intervention_required', 'superseded'],
  acked: ['applied', 'rejected', 'delivery_blocked', 'intervention_required', 'superseded'],
  applied: [],
  rejected: [],
  delivery_blocked: [],
  intervention_required: [],
  superseded: [],
};

function validateRecordTransition(previous: DashboardCommandRecord, next: DashboardCommandRecord, location: string): void {
  if (next.request.commandId !== previous.request.commandId || next.requestHash !== previous.requestHash) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'transition changed the immutable command request');
  }
  if (stableJson(next.request) !== stableJson(previous.request)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.request`, 'transition changed request bytes');
  }
  if (previous.status !== 'accepted' && (
    next.consumerId !== previous.consumerId
    || next.consumerGeneration !== previous.consumerGeneration
    || stableJson(next.targetDispatch) !== stableJson(previous.targetDispatch)
    || stableJson(next.targetCore ?? null) !== stableJson(previous.targetCore ?? null)
  )) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      location,
      'consumer generation and target dispatch are immutable after queued',
    );
  }
  if (
    previous.acknowledgement !== null
    && stableJson(next.acknowledgement) !== stableJson(previous.acknowledgement)
  ) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.acknowledgement`, 'must remain byte-exact after acknowledgement');
  }
  if (
    previous.acknowledgement === null
    && next.acknowledgement !== null
    && next.status !== 'acked'
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.acknowledgement`,
      'an acknowledgement may first become durable only in the acked phase',
    );
  }
  if (
    previous.acknowledgement === null
    && next.acknowledgement !== null
    && next.acknowledgement.effectProof !== null
    && next.acknowledgement.effectProof.commandRevision !== previous.revision - 1
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.acknowledgement.effectProof.commandRevision`,
      'must bind the queued record delivered to the consumer',
    );
  }
  if (next.revision !== previous.revision + 1) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.revision`, 'must increase by exactly one');
  }
  if (!ALLOWED_TRANSITIONS[previous.status].includes(next.status)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.status`, `cannot transition from ${previous.status} to ${next.status}`);
  }
  if (next.acceptedAt !== previous.acceptedAt) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.acceptedAt`, 'must remain immutable');
  }
  if (Date.parse(next.updatedAt) < Date.parse(previous.updatedAt)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.updatedAt`, 'must not precede the prior transition');
  }
  if (
    previous.acknowledgement === null
    && next.acknowledgement !== null
    && Date.parse(next.acknowledgement.acknowledgedAt) < Date.parse(previous.updatedAt)
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.acknowledgement.acknowledgedAt`,
      'must not precede the delivered transition',
    );
  }
  if (
    next.diagnostic !== undefined
    && next.diagnostic !== null
    && Date.parse(next.diagnostic.occurredAt) < Date.parse(previous.updatedAt)
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.diagnostic.occurredAt`,
      'must not precede the prior command transition',
    );
  }
}

export function validateDashboardCommandLedgerState(
  value: unknown,
  location = 'dashboardCommandLedger',
): DashboardCommandLedgerState {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['schemaVersion', 'kind', 'revision', 'records'], [], location);
  if (record.schemaVersion !== 1 || record.kind !== 'dashboard_command_ledger') {
    throw new CanonicalSchemaError('unknown_schema', location, 'expected dashboard_command_ledger schema version 1');
  }
  if (!Array.isArray(record.records)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.records`, 'expected an array');
  }
  const records = record.records.map((item, index) => validateDashboardCommandRecord(item, `${location}.records[${index}]`));
  const latest = new Map<string, DashboardCommandRecord>();
  for (const [index, item] of records.entries()) {
    const previous = latest.get(item.request.commandId);
    if (previous === undefined) {
      if (item.revision !== 1 || item.status !== 'accepted') {
        throw new CanonicalSchemaError('invalid_canonical', `${location}.records[${index}]`, 'first command record must be accepted revision 1');
      }
    } else {
      validateRecordTransition(previous, item, `${location}.records[${index}]`);
    }
    latest.set(item.request.commandId, item);
  }
  const revision = expectSafeInteger(record.revision, `${location}.revision`);
  if (revision !== records.length) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.revision`, 'must equal the append count');
  }
  return { schemaVersion: 1, kind: 'dashboard_command_ledger', revision, records };
}

function writeMarkerDurable(markerPath: string): void {
  const parent = path.dirname(markerPath);
  const temporaryPath = path.join(parent, `.${path.basename(markerPath)}.${process.pid}.${randomUUID()}.tmp`);
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(
      temporaryPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o600,
    );
    fs.writeFileSync(descriptor, 'dashboard-command-ledger-v1\n', 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporaryPath, markerPath);
    const directoryDescriptor = fs.openSync(parent, 'r');
    try {
      fs.fsyncSync(directoryDescriptor);
    } finally {
      fs.closeSync(directoryDescriptor);
    }
  } catch (error) {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    try {
      fs.unlinkSync(temporaryPath);
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') throw cleanupError;
    }
    throw error;
  }
}

function markerExists(markerPath: string): boolean {
  try {
    const stat = fs.lstatSync(markerPath);
    if (!stat.isFile()) throw new Error(`dashboard command ledger marker is not a regular file: ${markerPath}`);
    const descriptor = fs.openSync(markerPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      if (fs.readFileSync(descriptor, 'utf8') !== 'dashboard-command-ledger-v1\n') {
        throw new Error(`dashboard command ledger marker is corrupt: ${markerPath}`);
      }
    } finally {
      fs.closeSync(descriptor);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function commandRecordFromEvent(event: ResolvedEvent): DashboardCommandRecord | null {
  if (event.kind !== 'event' || event.payload.type !== 'dashboard_command_status') return null;
  const record = validateDashboardCommandRecord(event.payload.command, `event.${event.eventId}.command`);
  if (record.eventId !== null) {
    throw new Error(`dashboard command event ${event.eventId} embeds a pre-bound eventId`);
  }

  const eventOperationId = dashboardCommandEventOperationId(record.operationId);
  if (eventOperationId !== event.operationId) {
    throw new Error(`dashboard command event ${event.eventId} operationId does not match its durable projection identity`);
  }
  return { ...record, eventId: event.eventId };
}

function commandRecordFromMutationWitness(event: ResolvedEvent): DashboardCommandRecord | null {
  if (event.kind !== 'event') return null;
  const mutation = expectRecord(event.payload, `event.${event.eventId}.mutation`);
  expectExactKeys(
    mutation,
    [
      'operationId',
      'goalId',
      'ingressSeq',
      'baseRevision',
      'plannedRevision',
      'plannedGoalHash',
      'requestHash',
      'operationReference',
      'authorityGeneration',
      'event',
    ],
    [],
    `event.${event.eventId}.mutation`,
  );
  const operationId = expectUuid(mutation.operationId, `event.${event.eventId}.mutation.operationId`);
  const goalId = expectString(mutation.goalId, `event.${event.eventId}.mutation.goalId`);
  const ingressSeq = expectDecimalUint64(mutation.ingressSeq, `event.${event.eventId}.mutation.ingressSeq`);
  const baseRevision = expectSafeInteger(mutation.baseRevision, `event.${event.eventId}.mutation.baseRevision`);
  const plannedRevision = expectSafeInteger(
    mutation.plannedRevision,
    `event.${event.eventId}.mutation.plannedRevision`,
    1,
  );
  const plannedGoalHash = expectSha256(
    mutation.plannedGoalHash,
    `event.${event.eventId}.mutation.plannedGoalHash`,
  );
  expectSha256(mutation.requestHash, `event.${event.eventId}.mutation.requestHash`);
  expectSafeInteger(mutation.authorityGeneration, `event.${event.eventId}.mutation.authorityGeneration`, 1);
  const operationReference = validateOperationReference(
    mutation.operationReference,
    `event.${event.eventId}.mutation.operationReference`,
  );
  const projectedEvent = expectRecord(mutation.event, `event.${event.eventId}.mutation.event`);
  if (projectedEvent.type !== 'dashboard_command_status') return null;
  const command = validateDashboardCommandRecord(
    projectedEvent.command,
    `event.${event.eventId}.mutation.event.command`,
  );
  if (command.eventId !== null) {
    throw new Error(`dashboard command mutation event ${event.eventId} embeds a pre-bound eventId`);
  }
  if (
    operationId !== event.operationId
    || command.operationId !== operationId
    || command.request.goalId !== goalId
    || operationReference.operationId !== operationId
    || operationReference.goalId !== goalId
    || operationReference.expectedGoalRevision !== baseRevision
    || command.actorContext.operationId !== operationId
    || command.actorContext.goalId !== goalId
    || command.actorContext.allowedOperation !== operationReference.allowedOperation
    || command.actorContext.actorKind !== operationReference.actor.actorKind
    || command.actorContext.principalId !== operationReference.actor.principalId
    || command.actorContext.bindingGeneration !== operationReference.actor.bindingGeneration
    || operationReference.ingressSeq !== ingressSeq
    || event.goal?.goalId !== goalId
    || event.goal.revision !== plannedRevision
    || event.goal.hash !== plannedGoalHash
    || plannedRevision !== baseRevision + 1
  ) {
    throw new Error(`dashboard command mutation event ${event.eventId} has inconsistent canonical identity`);
  }
  return command;
}

function validateLockedGoalPointer(
  value: unknown,
  location: string,
): { goalId: string; revision: number; hash: string } | null {
  if (value === null) return null;
  const pointer = expectRecord(value, location);
  expectExactKeys(pointer, ['goalId', 'revision', 'hash'], [], location);
  return {
    goalId: expectString(pointer.goalId, `${location}.goalId`),
    revision: expectSafeInteger(pointer.revision, `${location}.revision`),
    hash: expectSha256(pointer.hash, `${location}.hash`),
  };
}

function validateLockedResolvedEvent(value: unknown, location: string): ResolvedEvent {
  const record = expectRecord(value, location);
  if (record.schemaVersion !== 1) {
    throw new CanonicalSchemaError('unknown_schema', `${location}.schemaVersion`, 'expected 1');
  }
  if (record.kind === 'event') {
    expectExactKeys(
      record,
      ['schemaVersion', 'kind', 'eventId', 'operationId', 'goal', 'payload', 'committedAt'],
      [],
      location,
    );
    return {
      schemaVersion: 1,
      kind: 'event',
      eventId: expectDecimalUint64(record.eventId, `${location}.eventId`),
      operationId: expectString(record.operationId, `${location}.operationId`),
      goal: validateLockedGoalPointer(record.goal, `${location}.goal`),
      payload: expectJsonValue(record.payload, `${location}.payload`) as { [key: string]: JsonValue },
      committedAt: expectIsoTimestamp(record.committedAt, `${location}.committedAt`),
    };
  }
  if (record.kind === 'event_hole') {
    expectExactKeys(
      record,
      ['schemaVersion', 'kind', 'eventId', 'operationId', 'plannedGoal', 'reason', 'resolvedAt'],
      [],
      location,
    );
    if (record.reason !== 'uncommitted_reservation') {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.reason`, 'unknown tombstone reason');
    }
    return {
      schemaVersion: 1,
      kind: 'event_hole',
      eventId: expectDecimalUint64(record.eventId, `${location}.eventId`),
      operationId: expectString(record.operationId, `${location}.operationId`),
      plannedGoal: validateLockedGoalPointer(record.plannedGoal, `${location}.plannedGoal`),
      reason: 'uncommitted_reservation',
      resolvedAt: expectIsoTimestamp(record.resolvedAt, `${location}.resolvedAt`),
    };
  }
  throw new CanonicalSchemaError('unknown_schema', `${location}.kind`, 'expected event or event_hole');
}

function readSequencerLogUnderHeldLock(paths: ZigrixPaths): ResolvedEvent[] {
  const logPath = resolveEventSequencerLogPath(paths);
  let contents: string;
  try {
    const descriptor = fs.openSync(logPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      contents = fs.readFileSync(descriptor, 'utf8');
    } finally {
      fs.closeSync(descriptor);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  if (contents.length === 0) return [];
  if (!contents.endsWith('\n')) throw new Error(`event log ${logPath} is not newline-terminated`);
  return contents.slice(0, -1).split('\n').map((line, index) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`event log ${logPath}:${index + 1} contains invalid JSON`);
    }
    return validateLockedResolvedEvent(parsed, `${logPath}:${index + 1}`);
  });
}

function addLockedWitness(
  witnesses: Map<string, EventOperationWitness>,
  witness: EventOperationWitness,
): void {
  if (witnesses.has(witness.operationId)) {
    throw new Error(`operation ${witness.operationId} has inconsistent active and compacted authority`);
  }
  witnesses.set(witness.operationId, witness);
}

function readSequencerWitnessesUnderHeldLock(
  paths: ZigrixPaths,
  throughEventId: DecimalUint64,
): Map<string, EventOperationWitness> {
  const state = readCanonicalJsonFile(resolveEventSequencerStatePath(paths), validateEventSequencerState);
  if (state === null) throw new Error('event sequencer state is missing');
  if (state.resolvedHighWatermark !== throughEventId) {
    throw new Error(
      `lock-held dashboard checkpoint ${throughEventId} does not match sequencer high watermark ${state.resolvedHighWatermark}`,
    );
  }
  const witnesses = new Map<string, EventOperationWitness>();
  for (const bucket of Object.values(state.compactedOperations)) {
    for (const compacted of bucket) {
      if (BigInt(compacted.eventId) <= BigInt(throughEventId)) addLockedWitness(witnesses, compacted);
    }
  }

  const logByEventId = new Map(readSequencerLogUnderHeldLock(paths)
    .map((event) => [event.eventId, event] as const));
  for (const reservation of state.reservations) {
    if (BigInt(reservation.eventId) > BigInt(throughEventId)) continue;
    const event = logByEventId.get(reservation.eventId);
    if (
      event === undefined
      || event.eventId !== reservation.eventId
      || event.operationId !== reservation.operationId
      || (
        reservation.status === 'committed'
        && (
          event.kind !== 'event'
          || stableJson(event.goal) !== stableJson(reservation.plannedGoal)
          || stableJson(event.payload) !== stableJson(reservation.plannedEvent)
        )
      )
      || (reservation.status === 'tombstone' && event.kind !== 'event_hole')
      || reservation.status === 'reserved'
    ) {
      throw new Error(`operation ${reservation.operationId} has no exact resolved witness at checkpoint ${throughEventId}`);
    }
    addLockedWitness(witnesses, {
      operationId: reservation.operationId,
      requestHash: sha256('zigrix:event-request:v1', {
        operationId: reservation.operationId,
        plannedGoal: reservation.plannedGoal,
        plannedEvent: reservation.plannedEvent,
      }),
      eventId: reservation.eventId,
      event,
    });
  }
  return witnesses;
}

function isDashboardMutationEvent(event: ResolvedEvent): boolean {
  if (event.kind !== 'event') return false;
  const mutation = event.payload as Record<string, unknown>;
  const projected = mutation.event;
  return projected !== null
    && typeof projected === 'object'
    && !Array.isArray(projected)
    && (projected as Record<string, unknown>).type === 'dashboard_command_status';
}

function projectedCommandAtCheckpoint(
  witnesses: ReadonlyMap<string, EventOperationWitness>,
  mutationWitness: EventOperationWitness,
  command: DashboardCommandRecord,
  throughEventId: DecimalUint64,
): DashboardCommandRecord {
  const projectionOperationId = dashboardCommandEventOperationId(command.operationId);
  const projectionWitness = witnesses.get(projectionOperationId);
  if (projectionWitness === undefined || BigInt(projectionWitness.eventId) > BigInt(throughEventId)) {
    throw new Error(
      `dashboard command ${command.request.commandId} revision ${command.revision} has no projection witness at checkpoint ${throughEventId}`,
    );
  }
  const projected = commandRecordFromEvent(projectionWitness.event);
  const expectedRequestHash = sha256('zigrix:event-request:v1', {
    operationId: projectionOperationId,
    plannedGoal: projectionWitness.event.kind === 'event' ? projectionWitness.event.goal : null,
    plannedEvent: projectionWitness.event.kind === 'event' ? projectionWitness.event.payload : null,
  });
  if (
    projected === null
    || projectionWitness.operationId !== projectionOperationId
    || projectionWitness.eventId !== projectionWitness.event.eventId
    || projectionWitness.requestHash !== expectedRequestHash
    || mutationWitness.event.kind !== 'event'
    || stableJson(projectionWitness.event.kind === 'event' ? projectionWitness.event.goal : null)
      !== stableJson(mutationWitness.event.goal)
    || stableJson(projected) !== stableJson({ ...command, eventId: projectionWitness.eventId })
  ) {
    throw new Error(
      `dashboard command ${command.request.commandId} revision ${command.revision} conflicts with its projection witness`,
    );
  }
  return projected;
}

export class DashboardCommandLedger {
  readonly paths: ZigrixPaths;
  readonly filePath: string;
  readonly markerPath: string;
  readonly lockPath: string;

  constructor(paths: ZigrixPaths) {
    this.paths = paths;
    this.filePath = path.join(paths.baseDir, LEDGER_FILE);
    this.markerPath = path.join(paths.baseDir, LEDGER_MARKER);
    this.lockPath = path.join(paths.baseDir, LEDGER_LOCK);
    this.initialize();
  }

  append(recordValue: unknown): DashboardCommandRecord {
    const record = validateDashboardCommandRecord(recordValue);
    return withCanonicalStoreLock(this.lockPath, () => {
      const state = this.loadInitialized();
      const existing = state.records.find((item) =>
        item.request.commandId === record.request.commandId && item.revision === record.revision);
      if (existing) {
        if (stableJson(existing) !== stableJson(record)) {
          throw new Error(`dashboard command ${record.request.commandId} revision ${record.revision} conflicts with its durable record`);
        }
        return existing;
      }
      const latest = [...state.records].reverse().find((item) => item.request.commandId === record.request.commandId);
      if (latest === undefined) {
        if (record.revision !== 1 || record.status !== 'accepted') {
          throw new Error(`dashboard command ${record.request.commandId} must begin at accepted revision 1`);
        }
      } else {
        if (latest.requestHash !== record.requestHash) {
          throw new Error(`dashboard command ${record.request.commandId} was reused with a conflicting request`);
        }
        validateRecordTransition(latest, record, 'dashboardCommandTransition');
      }
      const next = validateDashboardCommandLedgerState({
        ...state,
        revision: state.revision + 1,
        records: [...state.records, record],
      });
      writeCanonicalJsonFileAtomic(this.filePath, next, validateDashboardCommandLedgerState);
      return record;
    });
  }

  reconcile(sequencer: EventSequencer): DashboardCommandLedgerState {
    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const snapshot = withCanonicalStoreLock(this.lockPath, () => this.loadInitialized());
      const snapshotBytes = stableJson(snapshot);
      const orderedEvents = sequencer.readOrdered();
      const eventRecords = orderedEvents
        .map(commandRecordFromEvent)
        .filter((item): item is DashboardCommandRecord => item !== null);
      for (const event of orderedEvents) {
        if (!isDashboardMutationEvent(event)) continue;
        const command = commandRecordFromMutationWitness(event);
        if (command === null || command.operationId !== event.operationId) {
          throw new Error(`dashboard mutation witness ${event.operationId} does not contain its exact command`);
        }
        const projection = eventRecords.find((record) =>
          record.operationId === command.operationId && record.revision === command.revision);
        if (projection === undefined) {
          throw new Error(
            `dashboard command ${command.request.commandId} revision ${command.revision} has no durable projection witness`,
          );
        }
      }
      const records = [...snapshot.records];

      for (const eventRecord of eventRecords) {
        const existing = records.find((item) =>
          item.request.commandId === eventRecord.request.commandId && item.revision === eventRecord.revision);
        if (existing === undefined) {
          const eventId = BigInt(eventRecord.eventId!);
          const insertionIndex = records.findIndex((record) =>
            record.eventId !== null && BigInt(record.eventId) > eventId);
          if (insertionIndex < 0) records.push(eventRecord);
          else records.splice(insertionIndex, 0, eventRecord);
          continue;
        }
        if (stableJson(existing) !== stableJson(eventRecord)) {
          throw new Error(`dashboard command event ${eventRecord.eventId} conflicts with the ledger projection`);
        }
      }

      const unresolved = records.find((item) => item.eventId === null);
      if (unresolved) {
        throw new Error(
          `dashboard command ${unresolved.request.commandId} revision ${unresolved.revision} has no durable sequenced event`,
        );
      }
      const candidate = validateDashboardCommandLedgerState({
        ...snapshot,
        revision: records.length,
        records,
      });

      const eventIds = new Set<DecimalUint64>();
      let previousEventId = 0n;
      for (const record of candidate.records) {
        const eventId = record.eventId!;
        if (eventIds.has(eventId)) {
          throw new Error(`dashboard command ledger contains duplicate eventId ${eventId}`);
        }
        eventIds.add(eventId);
        if (BigInt(eventId) <= previousEventId) {
          throw new Error('dashboard command ledger eventIds are not in strictly increasing global event order');
        }
        previousEventId = BigInt(eventId);

        const eventOperationId = dashboardCommandEventOperationId(record.operationId);
        const witness = sequencer.readOperationWitness(eventOperationId);
        if (witness === null) {
          throw new Error(
            `dashboard command ${record.request.commandId} revision ${record.revision} has no sequencer operation witness`,
          );
        }
        if (
          witness.operationId !== eventOperationId
          || witness.eventId !== eventId
          || witness.event.operationId !== eventOperationId
          || witness.event.eventId !== eventId
        ) {
          throw new Error(
            `dashboard command ${record.request.commandId} revision ${record.revision} conflicts with its sequencer operation witness`,
          );
        }
        if (witness.event.kind !== 'event') {
          throw new Error(`dashboard command eventId ${eventId} identifies a non-command sequencer event`);
        }
        const witnessRecord = commandRecordFromEvent(witness.event);
        if (witnessRecord === null) {
          throw new Error(`dashboard command eventId ${eventId} identifies a non-command sequencer event`);
        }
        const witnessRequestHash = sha256('zigrix:event-request:v1', {
          operationId: witness.event.operationId,
          plannedGoal: witness.event.goal,
          plannedEvent: witness.event.payload,
        });
        if (witness.requestHash !== witnessRequestHash) {
          throw new Error(
            `dashboard command ${record.request.commandId} revision ${record.revision} has an invalid sequencer request witness`,
          );
        }
        if (stableJson(witnessRecord) !== stableJson(record)) {
          throw new Error(`dashboard command event ${eventId} conflicts with the ledger projection`);
        }

        const mutationWitness = sequencer.readOperationWitness(record.operationId);
        if (mutationWitness === null) {
          throw new Error(
            `dashboard command ${record.request.commandId} revision ${record.revision} has no canonical mutation witness`,
          );
        }
        if (mutationWitness.event.kind !== 'event') {
          throw new Error(
            `dashboard command ${record.request.commandId} revision ${record.revision} has a non-event canonical mutation witness`,
          );
        }
        const mutationRecord = commandRecordFromMutationWitness(mutationWitness.event);
        if (
          mutationWitness.operationId !== record.operationId
          || mutationWitness.eventId !== mutationWitness.event.eventId
          || stableJson(witness.event.goal) !== stableJson(mutationWitness.event.goal)
          || mutationRecord === null
          || stableJson(mutationRecord) !== stableJson({ ...record, eventId: null })
        ) {
          throw new Error(
            `dashboard command ${record.request.commandId} revision ${record.revision} conflicts with its canonical mutation witness`,
          );
        }
        const mutationRequestHash = sha256('zigrix:event-request:v1', {
          operationId: mutationWitness.event.operationId,
          plannedGoal: mutationWitness.event.goal,
          plannedEvent: mutationWitness.event.payload,
        });
        if (mutationWitness.requestHash !== mutationRequestHash) {
          throw new Error(
            `dashboard command ${record.request.commandId} revision ${record.revision} has an invalid canonical mutation witness`,
          );
        }
      }

      const reconciled = withCanonicalStoreLock(this.lockPath, () => {
        const current = this.loadInitialized();
        if (stableJson(current) !== snapshotBytes) return null;
        const validatedCandidate = validateDashboardCommandLedgerState(candidate);
        if (stableJson(validatedCandidate) !== snapshotBytes) {
          writeCanonicalJsonFileAtomic(this.filePath, validatedCandidate, validateDashboardCommandLedgerState);
        }
        return validatedCandidate;
      });
      if (reconciled !== null) return reconciled;
    }
    throw new Error('dashboard command ledger changed repeatedly during reconciliation');
  }

  list(sequencer?: EventSequencer): DashboardCommandRecord[] {
    const state = sequencer ? this.reconcile(sequencer) : withCanonicalStoreLock(this.lockPath, () => this.loadInitialized());
    if (state.records.some((record) => record.eventId === null)) {
      throw new Error('dashboard command ledger contains an unresolved event projection');
    }
    const latest = new Map<string, DashboardCommandRecord>();
    for (const record of state.records) latest.set(record.request.commandId, record);
    return [...latest.values()].sort((left, right) => left.acceptedAt.localeCompare(right.acceptedAt)
      || left.request.commandId.localeCompare(right.request.commandId));
  }

  history(commandId: string, sequencer?: EventSequencer): DashboardCommandRecord[] {
    const normalized = expectUuid(commandId, 'commandId');
    const state = sequencer ? this.reconcile(sequencer) : withCanonicalStoreLock(this.lockPath, () => this.loadInitialized());
    if (state.records.some((record) => record.eventId === null)) {
      throw new Error('dashboard command ledger contains an unresolved event projection');
    }
    return state.records.filter((record) => record.request.commandId === normalized);
  }

  checkpoint(sequencer: EventSequencer, throughEventId: DecimalUint64): CommandLedgerCheckpoint {
    const through = expectDecimalUint64(throughEventId, 'throughEventId');
    this.reconcile(sequencer);
    return this.checkpointFromLedger(through);
  }

  checkpointUnderSequencerLock(throughEventId: DecimalUint64): CommandLedgerCheckpoint {
    const through = expectDecimalUint64(throughEventId, 'throughEventId');
    const witnesses = readSequencerWitnessesUnderHeldLock(this.paths, through);
    const projectedRecords: DashboardCommandRecord[] = [];
    for (const witness of witnesses.values()) {
      if (BigInt(witness.eventId) > BigInt(through) || !isDashboardMutationEvent(witness.event)) continue;
      const command = commandRecordFromMutationWitness(witness.event);
      if (command === null || command.operationId !== witness.operationId) {
        throw new Error(`dashboard mutation witness ${witness.operationId} does not contain its exact command`);
      }
      projectedRecords.push(projectedCommandAtCheckpoint(witnesses, witness, command, through));
    }
    projectedRecords.sort((left, right) =>
      BigInt(left.eventId!) < BigInt(right.eventId!) ? -1 : BigInt(left.eventId!) > BigInt(right.eventId!) ? 1 : 0);

    const checkpointState = withCanonicalStoreLock(this.lockPath, () => {
      const state = this.loadInitialized();
      const records = [...state.records];
      const expectedByRevision = new Map(projectedRecords.map((record) => [
        `${record.request.commandId}\0${record.revision}`,
        record,
      ]));
      for (const projected of projectedRecords) {
        const existingIndex = records.findIndex((record) =>
          record.request.commandId === projected.request.commandId && record.revision === projected.revision);
        if (existingIndex < 0) {
          records.push(projected);
          continue;
        }
        const existing = records[existingIndex]!;
        if (
          stableJson(existing) !== stableJson(projected)
          && !(existing.eventId === null
            && stableJson(existing) === stableJson({ ...projected, eventId: null }))
        ) {
          throw new Error(
            `dashboard command ${projected.request.commandId} revision ${projected.revision} conflicts with its lock-held projection`,
          );
        }
        records[existingIndex] = projected;
      }
      for (const record of records) {
        const expected = expectedByRevision.get(`${record.request.commandId}\0${record.revision}`);
        if (expected === undefined || stableJson(record) !== stableJson(expected)) {
          throw new Error(
            `dashboard command ${record.request.commandId} revision ${record.revision} has no exact witness at checkpoint ${through}`,
          );
        }
      }
      records.sort((left, right) =>
        BigInt(left.eventId!) < BigInt(right.eventId!) ? -1 : BigInt(left.eventId!) > BigInt(right.eventId!) ? 1 : 0);
      const candidate = validateDashboardCommandLedgerState({
        ...state,
        revision: records.length,
        records,
      });
      if (stableJson(candidate) !== stableJson(state)) {
        writeCanonicalJsonFileAtomic(this.filePath, candidate, validateDashboardCommandLedgerState);
      }
      return candidate;
    });
    return this.checkpointFromState(checkpointState, through);
  }

  checkpointFromLedger(throughEventId: DecimalUint64): CommandLedgerCheckpoint {
    const through = expectDecimalUint64(throughEventId, 'throughEventId');
    const state = withCanonicalStoreLock(this.lockPath, () => this.loadInitialized());
    return this.checkpointFromState(state, through);
  }

  private checkpointFromState(
    state: DashboardCommandLedgerState,
    through: DecimalUint64,
  ): CommandLedgerCheckpoint {
    if (state.records.some((record) => record.eventId === null)) {
      throw new Error('dashboard command ledger contains an unresolved event projection');
    }
    const records = state.records.filter((record) =>
      record.eventId !== null && BigInt(record.eventId) <= BigInt(through));
    return {
      schemaVersion: 1,
      kind: 'event_command_ledger_checkpoint',
      throughEventId: through,
      checkpoint: {
        schemaVersion: 1,
        kind: 'dashboard_command_ledger',
        revision: records.length,
        records,
      } as unknown as JsonValue,
    };
  }

  private initialize(): void {
    fs.mkdirSync(this.paths.baseDir, { recursive: true });
    withCanonicalStoreLock(this.lockPath, () => {
      const marker = markerExists(this.markerPath);
      const state = readCanonicalJsonFile(this.filePath, validateDashboardCommandLedgerState);
      if (marker) {
        if (state === null) throw new Error('dashboard command ledger is missing after initialization');
        return;
      }
      if (state !== null && (state.revision !== 0 || state.records.length !== 0)) {
        throw new Error('dashboard command ledger marker is missing for non-genesis state');
      }
      if (state === null) {
        writeCanonicalJsonFileAtomic(
          this.filePath,
          { schemaVersion: 1, kind: 'dashboard_command_ledger', revision: 0, records: [] },
          validateDashboardCommandLedgerState,
        );
      }
      writeMarkerDurable(this.markerPath);
    });
  }

  private loadInitialized(): DashboardCommandLedgerState {
    if (!markerExists(this.markerPath)) throw new Error('dashboard command ledger is not initialized');
    const state = readCanonicalJsonFile(this.filePath, validateDashboardCommandLedgerState);
    if (state === null) throw new Error('dashboard command ledger is missing after initialization');
    return state;
  }
}
