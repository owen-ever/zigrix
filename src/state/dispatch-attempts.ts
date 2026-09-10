import fs from 'node:fs';
import path from 'node:path';

import {
  CONTROL_PLANE_SCHEMA_VERSION,
  CanonicalSchemaError,
  type OperationReference,
  expectEnum,
  expectExactKeys,
  expectIsoTimestamp,
  expectNullableString,
  expectRecord,
  expectSafeInteger,
  expectString,
  listCanonicalJsonFiles,
  readCanonicalJsonFile,
  validateOperationReference,
  writeCanonicalJsonFileAtomic,
  withCanonicalStoreLock,
} from './control-plane-schema.js';
import { type ZigrixPaths, resolveDispatchAttemptPath } from './paths.js';

export const DISPATCH_ATTEMPT_SCHEMA_VERSION = CONTROL_PLANE_SCHEMA_VERSION;
export const DISPATCH_ATTEMPT_STATUSES = [
  'queued',
  'running',
  'success',
  'failed',
  'timed_out',
  'cancelled',
  'invalidated',
] as const;
export type DispatchAttemptStatus = (typeof DISPATCH_ATTEMPT_STATUSES)[number];

export const DISPATCH_RESULT_STATUSES = ['success', 'failed', 'timed_out', 'cancelled'] as const;
export type DispatchResultStatus = (typeof DISPATCH_RESULT_STATUSES)[number];
function expectSha256(value: unknown, location: string): string {
  const digest = expectString(value, location);
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'must be a lowercase SHA-256 digest');
  }
  return digest;
}

export type DispatchFence = {
  goalRevision: number;
  dispatchId: string;
  dispatchGeneration: number;
  executionPlanHash: string;
  executionPlanVersion: number;
  issuedBy: OperationReference;
  issuedAt: string;
  invalidatedByOperationId: string | null;
  invalidatedAt: string | null;
};

export type EvidenceReference = {
  evidenceId: string;
  filePath: string;
  sha256: string;
};

export type DispatchResult = {
  status: DispatchResultStatus;
  completedAt: string;
  evidenceRefs: EvidenceReference[];
  resultHash: string;
  errorCode: string | null;
  errorMessage: string | null;
};

export type DispatchAttemptRecord = {
  schemaVersion: typeof DISPATCH_ATTEMPT_SCHEMA_VERSION;
  kind: 'dispatch_attempt';
  goalId: string;
  taskId: string;
  unitId: string;
  dispatchId: string;
  dispatchGeneration: number;
  status: DispatchAttemptStatus;
  ownerAgentId: string;
  adapterId: string;
  fence: DispatchFence;
  result: DispatchResult | null;
  createdAt: string;
  startedAt: string | null;
  lastHeartbeatAt: string | null;
  updatedAt: string;
};

function expectNullableTimestamp(value: unknown, location: string): string | null {
  return value === null ? null : expectIsoTimestamp(value, location);
}

function validateFence(value: unknown, location: string): DispatchFence {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'goalRevision',
      'dispatchId',
      'dispatchGeneration',
      'executionPlanHash',
      'executionPlanVersion',
      'issuedBy',
      'issuedAt',
      'invalidatedByOperationId',
      'invalidatedAt',
    ],
    [],
    location,
  );
  const invalidatedByOperationId = expectNullableString(
    record.invalidatedByOperationId,
    `${location}.invalidatedByOperationId`,
  );
  const invalidatedAt = expectNullableTimestamp(record.invalidatedAt, `${location}.invalidatedAt`);
  if ((invalidatedByOperationId === null) !== (invalidatedAt === null)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      location,
      'invalidation operation and timestamp must either both be present or both be null',
    );
  }
  return {
    goalRevision: expectSafeInteger(record.goalRevision, `${location}.goalRevision`),
    dispatchId: expectString(record.dispatchId, `${location}.dispatchId`),
    dispatchGeneration: expectSafeInteger(record.dispatchGeneration, `${location}.dispatchGeneration`, 1),
    executionPlanHash: expectSha256(record.executionPlanHash, `${location}.executionPlanHash`),
    executionPlanVersion: expectSafeInteger(record.executionPlanVersion, `${location}.executionPlanVersion`, 1),
    issuedBy: validateOperationReference(record.issuedBy, `${location}.issuedBy`),
    issuedAt: expectIsoTimestamp(record.issuedAt, `${location}.issuedAt`),
    invalidatedByOperationId,
    invalidatedAt,
  };
}

const DISPATCH_STATUS_TRANSITIONS: Record<DispatchAttemptStatus, readonly DispatchAttemptStatus[]> = {
  queued: ['queued', 'running', 'cancelled', 'invalidated'],
  running: ['running', 'success', 'failed', 'timed_out', 'cancelled', 'invalidated'],
  success: ['success'],
  failed: ['failed'],
  timed_out: ['timed_out'],
  cancelled: ['cancelled'],
  invalidated: ['invalidated'],
};

function sameCanonicalValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function validateDispatchAttemptTransition(
  current: DispatchAttemptRecord,
  next: DispatchAttemptRecord,
  location: string,
): void {
  if (
    current.goalId !== next.goalId ||
    current.taskId !== next.taskId ||
    current.unitId !== next.unitId ||
    current.dispatchId !== next.dispatchId ||
    current.dispatchGeneration !== next.dispatchGeneration ||
    current.ownerAgentId !== next.ownerAgentId ||
    current.adapterId !== next.adapterId ||
    current.createdAt !== next.createdAt
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      location,
      'dispatch identity, ownership, adapter, and creation timestamp are immutable',
    );
  }
  if (!DISPATCH_STATUS_TRANSITIONS[current.status].includes(next.status)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.status`,
      `cannot transition from ${current.status} to ${next.status}`,
    );
  }
  for (const field of ['goalRevision', 'dispatchId', 'dispatchGeneration', 'executionPlanHash', 'executionPlanVersion', 'issuedBy', 'issuedAt'] as const) {
    if (!sameCanonicalValue(current.fence[field], next.fence[field])) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.fence.${field}`, 'fence issuance is immutable');
    }
  }
  if (
    current.fence.invalidatedByOperationId !== null &&
    (current.fence.invalidatedByOperationId !== next.fence.invalidatedByOperationId ||
      current.fence.invalidatedAt !== next.fence.invalidatedAt)
  ) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.fence`, 'fence invalidation is immutable');
  }
  if (current.startedAt !== null && current.startedAt !== next.startedAt) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.startedAt`, 'is immutable once recorded');
  }
  if (
    current.lastHeartbeatAt !== null &&
    (next.lastHeartbeatAt === null || Date.parse(next.lastHeartbeatAt) < Date.parse(current.lastHeartbeatAt))
  ) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.lastHeartbeatAt`, 'cannot regress');
  }
  if (current.result !== null && !sameCanonicalValue(current.result, next.result)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.result`, 'terminal results are immutable');
  }
  if (Date.parse(next.updatedAt) < Date.parse(current.updatedAt)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.updatedAt`, 'cannot regress');
  }
}

function validateEvidenceReference(value: unknown, location: string): EvidenceReference {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['evidenceId', 'filePath', 'sha256'], [], location);
  return {
    evidenceId: expectString(record.evidenceId, `${location}.evidenceId`),
    filePath: expectString(record.filePath, `${location}.filePath`),
    sha256: expectString(record.sha256, `${location}.sha256`),
  };
}

function validateResult(value: unknown, location: string): DispatchResult {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    ['status', 'completedAt', 'evidenceRefs', 'resultHash', 'errorCode', 'errorMessage'],
    [],
    location,
  );
  if (!Array.isArray(record.evidenceRefs)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.evidenceRefs`, 'expected an array');
  }
  const evidenceRefs = record.evidenceRefs.map((item, index) =>
    validateEvidenceReference(item, `${location}.evidenceRefs[${index}]`),
  );
  const evidenceIds = evidenceRefs.map((reference) => reference.evidenceId);
  if (new Set(evidenceIds).size !== evidenceIds.length) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.evidenceRefs`, 'evidence IDs must be unique');
  }
  const status = expectEnum(record.status, DISPATCH_RESULT_STATUSES, `${location}.status`);
  const errorCode = expectNullableString(record.errorCode, `${location}.errorCode`);
  const errorMessage = expectNullableString(record.errorMessage, `${location}.errorMessage`);
  if (status === 'success' && (errorCode !== null || errorMessage !== null)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'a successful result cannot contain an error');
  }
  return {
    status,
    completedAt: expectIsoTimestamp(record.completedAt, `${location}.completedAt`),
    evidenceRefs,
    resultHash: expectString(record.resultHash, `${location}.resultHash`),
    errorCode,
    errorMessage,
  };
}

export function validateDispatchAttemptRecord(value: unknown, location = 'dispatchAttempt'): DispatchAttemptRecord {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'schemaVersion',
      'kind',
      'goalId',
      'taskId',
      'unitId',
      'dispatchId',
      'dispatchGeneration',
      'status',
      'ownerAgentId',
      'adapterId',
      'fence',
      'result',
      'createdAt',
      'startedAt',
      'lastHeartbeatAt',
      'updatedAt',
    ],
    [],
    location,
  );
  if (record.kind !== 'dispatch_attempt' || record.schemaVersion !== DISPATCH_ATTEMPT_SCHEMA_VERSION) {
    throw new CanonicalSchemaError('unknown_schema', location, 'expected dispatch_attempt schema version 1');
  }

  const goalId = expectString(record.goalId, `${location}.goalId`);
  const dispatchId = expectString(record.dispatchId, `${location}.dispatchId`);
  const dispatchGeneration = expectSafeInteger(record.dispatchGeneration, `${location}.dispatchGeneration`, 1);
  const status = expectEnum(record.status, DISPATCH_ATTEMPT_STATUSES, `${location}.status`);
  const fence = validateFence(record.fence, `${location}.fence`);
  const result = record.result === null ? null : validateResult(record.result, `${location}.result`);
  const terminal = ['success', 'failed', 'timed_out', 'cancelled'].includes(status);

  if (fence.dispatchId !== dispatchId || fence.dispatchGeneration !== dispatchGeneration) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.fence`, 'must identify this dispatch generation');
  }
  if (fence.issuedBy.goalId !== goalId) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.fence.issuedBy.goalId`, 'must target this Goal');
  }
  if (fence.issuedBy.allowedOperation !== 'create_dispatch') {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.fence.issuedBy.allowedOperation`,
      'must be create_dispatch',
    );
  }
  if (fence.issuedBy.actor.actorKind === 'adapter') {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.fence.issuedBy.actor.actorKind`,
      'Adapters cannot authorize dispatch creation',
    );
  }
  if (fence.issuedBy.expectedGoalRevision !== fence.goalRevision) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.fence.issuedBy.expectedGoalRevision`,
      'must match the fenced Goal revision',
    );
  }
  if (Date.parse(fence.issuedBy.submittedAt) > Date.parse(fence.issuedAt)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.fence.issuedAt`,
      'cannot precede dispatch authorization',
    );
  }
  if (
    fence.invalidatedByOperationId !== null &&
    (fence.invalidatedByOperationId === fence.issuedBy.operationId ||
      Date.parse(fence.invalidatedAt as string) < Date.parse(fence.issuedAt))
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.fence`,
      'invalidation must be a later, distinct operation',
    );
  }
  if (status === 'invalidated' && fence.invalidatedAt === null) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.fence`, 'invalidated attempts require a fence');
  }
  if (status !== 'invalidated' && fence.invalidatedAt !== null) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.status`, 'a fenced attempt must be invalidated');
  }
  if (terminal !== (result !== null)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.result`, 'terminal attempts require exactly one result');
  }
  if (result !== null && result.status !== status) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.result.status`, 'must match attempt status');
  }

  const createdAt = expectIsoTimestamp(record.createdAt, `${location}.createdAt`);
  const startedAt = expectNullableTimestamp(record.startedAt, `${location}.startedAt`);
  const lastHeartbeatAt = expectNullableTimestamp(record.lastHeartbeatAt, `${location}.lastHeartbeatAt`);
  const updatedAt = expectIsoTimestamp(record.updatedAt, `${location}.updatedAt`);
  if (Date.parse(updatedAt) < Date.parse(createdAt)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.updatedAt`, 'must not precede createdAt');
  }
  if (status === 'queued' && (startedAt !== null || lastHeartbeatAt !== null)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'queued attempts cannot have runtime timestamps');
  }
  if (lastHeartbeatAt !== null && startedAt === null) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.lastHeartbeatAt`, 'requires startedAt');
  }
  if (startedAt !== null && Date.parse(startedAt) < Date.parse(createdAt)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.startedAt`, 'must not precede createdAt');
  }
  if (
    lastHeartbeatAt !== null &&
    startedAt !== null &&
    Date.parse(lastHeartbeatAt) < Date.parse(startedAt)
  ) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.lastHeartbeatAt`, 'must not precede startedAt');
  }
  if (
    fence.invalidatedAt !== null &&
    (Date.parse(fence.invalidatedAt) < Date.parse(createdAt) ||
      Date.parse(fence.invalidatedAt) > Date.parse(updatedAt))
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.fence.invalidatedAt`,
      'must fall within the attempt lifetime',
    );
  }
  if (
    result !== null &&
    (Date.parse(result.completedAt) < Date.parse(startedAt ?? createdAt) ||
      Date.parse(result.completedAt) > Date.parse(updatedAt))
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.result.completedAt`,
      'must fall within the attempt lifetime',
    );
  }

  return {
    schemaVersion: DISPATCH_ATTEMPT_SCHEMA_VERSION,
    kind: 'dispatch_attempt',
    goalId,
    taskId: expectString(record.taskId, `${location}.taskId`),
    unitId: expectString(record.unitId, `${location}.unitId`),
    dispatchId,
    dispatchGeneration,
    status,
    ownerAgentId: expectString(record.ownerAgentId, `${location}.ownerAgentId`),
    adapterId: expectString(record.adapterId, `${location}.adapterId`),
    fence,
    result,
    createdAt,
    startedAt,
    lastHeartbeatAt,
    updatedAt,
  };
}

export function isDispatchAttemptRecord(value: unknown): value is DispatchAttemptRecord {
  try {
    validateDispatchAttemptRecord(value);
    return true;
  } catch {
    return false;
  }
}
export function validateDispatchAttemptInitialState(
  attempt: DispatchAttemptRecord,
  location: string,
): void {
  if (attempt.status !== 'queued') {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.status`,
      'a dispatch attempt must be created in queued state',
    );
  }
}

export function readDispatchAttemptRecord(
  paths: ZigrixPaths,
  dispatchId: string,
  dispatchGeneration: number,
): DispatchAttemptRecord | null {
  const filePath = resolveDispatchAttemptPath(paths, dispatchId, dispatchGeneration);
  const attempt = readCanonicalJsonFile(filePath, validateDispatchAttemptRecord);
  if (
    attempt !== null &&
    (attempt.dispatchId !== dispatchId || attempt.dispatchGeneration !== dispatchGeneration)
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      filePath,
      'stored dispatch identity does not match the requested path',
    );
  }
  return attempt;
}

export function writeDispatchAttemptRecord(paths: ZigrixPaths, attempt: DispatchAttemptRecord): string {
  const validated = validateDispatchAttemptRecord(attempt);
  const filePath = resolveDispatchAttemptPath(paths, validated.dispatchId, validated.dispatchGeneration);
  return withCanonicalStoreLock(path.join(paths.locksDir, 'dispatch-attempts.store.lock'), () => {
    fs.mkdirSync(paths.dispatchAttemptsDir, { recursive: true });
    const current = readCanonicalJsonFile(filePath, validateDispatchAttemptRecord);
    if (
      current !== null &&
      (current.dispatchId !== validated.dispatchId ||
        current.dispatchGeneration !== validated.dispatchGeneration)
    ) {
      throw new CanonicalSchemaError('invalid_canonical', filePath, 'stored dispatch identity does not match its path');
    }
    if (current !== null) validateDispatchAttemptTransition(current, validated, filePath);

    const attemptsForUnit = listDispatchAttemptRecords(paths).filter(
      (candidate) =>
        candidate.goalId === validated.goalId &&
        candidate.taskId === validated.taskId &&
        candidate.unitId === validated.unitId &&
        !(candidate.dispatchId === validated.dispatchId && candidate.dispatchGeneration === validated.dispatchGeneration),
    );
    if (
      (validated.status === 'queued' || validated.status === 'running') &&
      attemptsForUnit.some((candidate) => candidate.status === 'queued' || candidate.status === 'running')
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        filePath,
        'a unit cannot have more than one active dispatch generation',
      );
    }
    if (
      current === null &&
      attemptsForUnit.some((candidate) => candidate.dispatchGeneration >= validated.dispatchGeneration)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${filePath}.dispatchGeneration`,
        'a new attempt generation must be greater than every prior generation for the unit',
      );
    }
    writeCanonicalJsonFileAtomic(filePath, validated, validateDispatchAttemptRecord);
    return filePath;
  });
}

export function listDispatchAttemptRecords(paths: ZigrixPaths): DispatchAttemptRecord[] {
  return listCanonicalJsonFiles(paths.dispatchAttemptsDir, validateDispatchAttemptRecord).map(
    ({ filePath, record }) => {
      if (resolveDispatchAttemptPath(paths, record.dispatchId, record.dispatchGeneration) !== filePath) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          filePath,
          'stored dispatch identity does not match its path',
        );
      }
      return record;
    },
  );
}
