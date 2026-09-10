import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

import {
  type AdapterDispatchHandle,
  type RuntimeAdapter,
  type RuntimeAdapterCompositionIdentity,
  type RuntimeCancellationResult,
  type RuntimeEffect,
  type RuntimeEffectAcknowledgement,
  type RuntimeObservation,
  type RuntimeTerminalResult,
  type SupervisorFence,
  RuntimeAdapterError,
  assertRuntimeIdentity,
  validateAdapterDispatchHandle,
  validateRuntimeAdapterCompositionIdentity,
  sameRuntimeAdapterCompositionIdentity,
  validateRuntimeCancellationResult,
  validateRuntimeEffect,
  validateRuntimeEffectAcknowledgement,
  validateRuntimeObservation,
  validateRuntimeTerminalResult,
} from '../runtime/adapter.js';
import { type DispatchContext, validateDispatchContext } from './dispatch.js';
import { RuntimeEvidencePendingError } from '../runtime/evidence-manifest.js';
import {
  CanonicalSchemaError,
  expectEnum,
  expectExactKeys,
  expectIsoTimestamp,
  expectNullableString,
  expectRecord,
  expectSafeInteger,
  expectSchema,
  expectString,
  withCanonicalStoreLock,
  writeCanonicalJsonFileAtomic,
} from '../state/control-plane-schema.js';

export const RUNTIME_SUPERVISOR_SCHEMA_VERSION = 1 as const;
export const MAX_RUNTIME_HEARTBEAT_INTERVAL_MS = 715_827_882;
export const MAX_RUNTIME_TIMEOUT_MS = 2_147_483_647;

export type RuntimeSupervisorAttemptPhase =
  | 'active'
  | 'invalidation_pending'
  | 'cancellation_pending'
  | 'retry_pending'
  | 'invalidated'
  | 'fenced'
  | 'terminal_pending'
  | 'terminal';

export type RuntimeSupervisorTimeoutRecord = Readonly<{
  deadlineAt: string;
  invalidationOperationId: string;
  invalidationAcknowledged: boolean;
  cancellationOperationId: string;
  cancellationResult: RuntimeCancellationResult | null;
  retryOperationId: string;
}>;

export type RuntimeSupervisorAttemptRecord = Readonly<{
  context: DispatchContext;
  handle: AdapterDispatchHandle;
  adapterIdentity: RuntimeAdapterCompositionIdentity;
  phase: RuntimeSupervisorAttemptPhase;
  manualGeneration?: number;
  lastHeartbeatAt: string;
  lastObservedAt: string | null;
  lastObservationSequence: number;
  lastObservationHash: string | null;
  terminalResult: RuntimeTerminalResult | null;
  terminalOperationId: string | null;
  timeout: RuntimeSupervisorTimeoutRecord | null;
}>;

export type RuntimeSupervisorUnitRecord = Readonly<{
  goalId: string;
  taskId: string;
  unitId: string;
  heartbeatIntervalMs: number;
  timeoutOverrideMs: number | null;
  retryCount: 0 | 1;
  status: 'active' | 'terminal' | 'stalled';
  attempts: readonly RuntimeSupervisorAttemptRecord[];
}>;

export type RuntimeSupervisorEffectStatus =
  | 'queued'
  | 'acknowledgement_pending'
  | 'applied'
  | 'capability_unsupported'
  | 'rejected';

export type RuntimeEffectClaimReceipt = Readonly<{
  claimId: string;
  claimHash: string;
  authorizationOperationId: string;
  authorizationGoalRevision: number;
  disposition: 'claimed' | 'deduplicated';
}>;

export type RuntimeSupervisorEffectRecord = Readonly<{
  claimId: string;
  claimReceipt: RuntimeEffectClaimReceipt | null;
  effect: RuntimeEffect;
  status: RuntimeSupervisorEffectStatus;
  acknowledgement: RuntimeEffectAcknowledgement | null;
  acknowledgementOperationId: string;
}>;

export type RuntimeSupervisorState = Readonly<{
  schemaVersion: 1;
  kind: 'runtime_supervisor_state';
  revision: number;
  updatedAt: string;
  units: readonly RuntimeSupervisorUnitRecord[];
  effects: readonly RuntimeSupervisorEffectRecord[];
}>;

export interface RuntimeAdapterRegistry {
  get(adapterId: string): RuntimeAdapter | undefined;
}

export type RuntimeRetryDispatch = Readonly<{
  context: DispatchContext;
  handle: AdapterDispatchHandle;
  adapterIdentity: RuntimeAdapterCompositionIdentity;
}>;

export type RuntimeCanonicalDispatch = RuntimeDispatchRegistration & Readonly<{
  rootDispatchId: string;
  retryOrdinal: 0 | 1;
  manualGeneration?: number;
  recovery?: Readonly<{
    deadlineAt: string;
    lastHeartbeatAt: string;
    cancellationResult: RuntimeCancellationResult | null;
  }>;
}>;

export type RuntimeTerminalDisposition = 'committed' | 'deduplicated' | 'stale';

export type RuntimeEffectClaim = Readonly<{
  claimId: string;
  effect: RuntimeEffect;
  context: DispatchContext;
  handle: AdapterDispatchHandle;
}>;

export type RuntimeSupervisorLeaseReceipt = Readonly<{
  schemaVersion: 1;
  kind: 'runtime_supervisor_lease_receipt';
  authorityId: string;
  receiptId: string;
  fence: SupervisorFence;
  acquiredAt: string;
  renewedAt: string;
  expiresAt: string;
  projectionRevision: number;
  projectionHash: string;
}>;
export type RuntimeSupervisorControlPlaneIdentity = Readonly<{
  kind: 'runtime-control-plane';
  authorityId: string;
  projectionFile: string;
  projectionLockFile: string;
  supervisorStateFile: string;
  supervisorLockFile: string;
  supervisorLeaseFile: string;
  startAdapterIdentity: RuntimeAdapterCompositionIdentity;
}>;

export interface RuntimeSupervisorControlPlane {
  getCompositionIdentity(): RuntimeSupervisorControlPlaneIdentity;
  acquireSupervisorLease(request: Readonly<{
    ownerToken: string;
    leaseDurationMs: number;
  }>): RuntimeSupervisorLeaseReceipt;
  renewSupervisorLease(
    receipt: RuntimeSupervisorLeaseReceipt,
    leaseDurationMs: number,
  ): RuntimeSupervisorLeaseReceipt;
  verifySupervisorLease(receipt: RuntimeSupervisorLeaseReceipt): SupervisorFence;
  releaseSupervisorLease(receipt: RuntimeSupervisorLeaseReceipt): void;
  enumerateActiveDispatches(fence: SupervisorFence): Promise<readonly RuntimeCanonicalDispatch[]> | readonly RuntimeCanonicalDispatch[];
  recoverGoal(goalId: string, operationId: string, fence: SupervisorFence): Promise<void> | void;
  verifyActiveDispatch(
    context: DispatchContext,
    operationId: string,
    fence: SupervisorFence,
  ): Promise<boolean> | boolean;
  verifyDispatchGeneration(
    context: DispatchContext,
    operationId: string,
    fence: SupervisorFence,
  ): Promise<'active' | 'invalidated' | 'terminal' | 'stale'> | 'active' | 'invalidated' | 'terminal' | 'stale';
  invalidateDispatch(request: Readonly<{
    operationId: string;
    context: DispatchContext;
    deadlineAt: string;
    supervisorFence: SupervisorFence;
  }>): Promise<'committed' | 'deduplicated'> | 'committed' | 'deduplicated';
  recordCancellationResult(request: Readonly<{
    operationId: string;
    context: DispatchContext;
    result: RuntimeCancellationResult;
    supervisorFence: SupervisorFence;
  }>): Promise<'committed' | 'deduplicated' | 'stale'> | 'committed' | 'deduplicated' | 'stale';
  requestRetryDispatch(request: Readonly<{
    operationId: string;
    previousContext: DispatchContext;
    deadlineAt: string;
    retryCount: 1;
    supervisorFence: SupervisorFence;
  }>): Promise<RuntimeRetryDispatch> | RuntimeRetryDispatch;
  recordRetryExhausted(request: Readonly<{
    operationId: string;
    context: DispatchContext;
    deadlineAt: string;
    cancellationResult: RuntimeCancellationResult;
    supervisorFence: SupervisorFence;
  }>): Promise<'committed' | 'deduplicated' | 'stale'> | 'committed' | 'deduplicated' | 'stale';
  recordTerminalResult(request: Readonly<{
    operationId: string;
    context: DispatchContext;
    result: RuntimeTerminalResult;
    supervisorFence: SupervisorFence;
  }>): Promise<RuntimeTerminalDisposition> | RuntimeTerminalDisposition;
  enumerateClaimableEffects(fence: SupervisorFence): Promise<readonly RuntimeEffectClaim[]> | readonly RuntimeEffectClaim[];
  claimEffect(
    claim: RuntimeEffectClaim,
    fence: SupervisorFence,
  ): Promise<RuntimeEffectClaimReceipt> | RuntimeEffectClaimReceipt;
  acknowledgeEffect(request: Readonly<{
    operationId: string;
    claimReceipt: RuntimeEffectClaimReceipt;
    effect: RuntimeEffect;
    acknowledgement: RuntimeEffectAcknowledgement;
    supervisorFence: SupervisorFence;
  }>): Promise<'committed' | 'deduplicated'> | 'committed' | 'deduplicated';
  recomputeDagReadiness(
    goalId: string,
    operationId: string,
    fence: SupervisorFence,
  ): Promise<'committed' | 'deduplicated' | 'unchanged'> | 'committed' | 'deduplicated' | 'unchanged';
}

export type RuntimeSupervisorOptions = Readonly<{
  stateFile: string;
  lockFile: string;
  clock: Readonly<{ now(): string }>;
  adapters: RuntimeAdapterRegistry;
  controlPlane: RuntimeSupervisorControlPlane;
  lockTimeoutMs?: number;
  leaseDurationMs?: number;
}>;
export type RuntimeSupervisorCompositionIdentity = Readonly<{
  kind: 'runtime-supervisor';
  authorityId: string;
  stateFile: string;
  lockFile: string;
  leaseFile: string;
  controlPlaneProjectionFile: string;
  controlPlaneProjectionLockFile: string;
}>;

export type RuntimeDispatchRegistration = Readonly<{
  context: DispatchContext;
  handle: AdapterDispatchHandle;
  adapterIdentity: RuntimeAdapterCompositionIdentity;
  heartbeatIntervalMs: number;
  timeoutOverrideMs: number | null;
}>;

type MutableState = {
  schemaVersion: 1;
  kind: 'runtime_supervisor_state';
  revision: number;
  updatedAt: string;
  units: RuntimeSupervisorUnitRecord[];
  effects: RuntimeSupervisorEffectRecord[];
};
export function validateRuntimeSupervisorLeaseReceipt(
  value: unknown,
  location = 'runtimeSupervisorLeaseReceipt',
): RuntimeSupervisorLeaseReceipt {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'schemaVersion',
      'kind',
      'authorityId',
      'receiptId',
      'fence',
      'acquiredAt',
      'renewedAt',
      'expiresAt',
      'projectionRevision',
      'projectionHash',
    ],
    [],
    location,
  );
  if (record.schemaVersion !== 1 || record.kind !== 'runtime_supervisor_lease_receipt') {
    throw new CanonicalSchemaError('invalid_canonical', location, 'invalid supervisor lease receipt schema');
  }
  const fenceRecord = expectRecord(record.fence, `${location}.fence`);
  expectExactKeys(fenceRecord, ['ownerToken', 'generation'], [], `${location}.fence`);
  const projectionHash = expectString(record.projectionHash, `${location}.projectionHash`);
  if (!/^[0-9a-f]{64}$/.test(projectionHash)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.projectionHash`, 'must be a lowercase SHA-256 digest');
  }
  const receipt = Object.freeze({
    schemaVersion: 1 as const,
    kind: 'runtime_supervisor_lease_receipt' as const,
    authorityId: expectString(record.authorityId, `${location}.authorityId`),
    receiptId: expectString(record.receiptId, `${location}.receiptId`),
    fence: Object.freeze({
      ownerToken: expectString(fenceRecord.ownerToken, `${location}.fence.ownerToken`),
      generation: expectSafeInteger(fenceRecord.generation, `${location}.fence.generation`, 1),
    }),
    acquiredAt: expectIsoTimestamp(record.acquiredAt, `${location}.acquiredAt`),
    renewedAt: expectIsoTimestamp(record.renewedAt, `${location}.renewedAt`),
    expiresAt: expectIsoTimestamp(record.expiresAt, `${location}.expiresAt`),
    projectionRevision: expectSafeInteger(record.projectionRevision, `${location}.projectionRevision`),
    projectionHash,
  });
  if (Date.parse(receipt.expiresAt) < Date.parse(receipt.renewedAt)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.expiresAt`, 'must not precede renewal');
  }
  return receipt;
}

export class RuntimeSupervisorLeaseError extends Error {
  constructor(readonly code: 'lease_busy' | 'lease_displaced', message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RuntimeSupervisorLeaseError';
  }
}

function boundedPositiveInteger(value: unknown, location: string, maximum: number): number {
  const validated = expectSafeInteger(value, location, 1);
  if (validated > maximum) {
    throw new CanonicalSchemaError('invalid_canonical', location, `must be <= ${maximum}`);
  }
  return validated;
}

function expectArray(value: unknown, location: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'expected an array');
  }
  return value;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
const RUNTIME_CANCELLATION_REASON = 'durable supervisor timeout';

function canonicalRequestHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function sameFence(left: SupervisorFence, right: SupervisorFence): boolean {
  return left.ownerToken === right.ownerToken && left.generation === right.generation;
}

function assertReceiptFence(
  receiptFence: SupervisorFence,
  currentFence: SupervisorFence,
  recovered: boolean,
  location: string,
  originalFence: SupervisorFence | null = null,
): void {
  if (originalFence !== null) {
    if (!sameFence(receiptFence, originalFence)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.fence`,
        'queued replay must retain its exact original supervisor fence',
      );
    }
    recovered = true;
  }
  if (!recovered) {
    if (!sameFence(receiptFence, currentFence)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.fence`,
        'fresh adapter receipt must match the invoking supervisor fence',
      );
    }
    return;
  }
  if (
    receiptFence.generation > currentFence.generation
    || (
      receiptFence.generation === currentFence.generation
      && receiptFence.ownerToken !== currentFence.ownerToken
    )
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.fence`,
      'recovered adapter receipt has a future or conflicting supervisor fence',
    );
  }
}

function assignmentKey(value: Pick<DispatchContext, 'goalId' | 'taskId' | 'unitId'>): string {
  return `${value.goalId}\u0000${value.taskId}\u0000${value.unitId}`;
}

function attemptKey(value: Pick<DispatchContext, 'goalId' | 'taskId' | 'unitId' | 'dispatchId' | 'dispatchGeneration'>): string {
  return `${assignmentKey(value)}\u0000${value.dispatchId}\u0000${value.dispatchGeneration}`;
}
function effectKey(value: Pick<RuntimeEffect, 'goalId' | 'taskId' | 'unitId' | 'dispatchId' | 'dispatchGeneration' | 'effectId'>): string {
  return `${attemptKey(value)}\u0000${value.effectId}`;
}

function validateTimeoutRecord(value: unknown, location: string): RuntimeSupervisorTimeoutRecord {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'deadlineAt',
      'invalidationOperationId',
      'invalidationAcknowledged',
      'cancellationOperationId',
      'cancellationResult',
      'retryOperationId',
    ],
    [],
    location,
  );
  if (typeof record.invalidationAcknowledged !== 'boolean') {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.invalidationAcknowledged`, 'expected a boolean');
  }
  return Object.freeze({
    deadlineAt: expectIsoTimestamp(record.deadlineAt, `${location}.deadlineAt`),
    invalidationOperationId: expectString(record.invalidationOperationId, `${location}.invalidationOperationId`),
    invalidationAcknowledged: record.invalidationAcknowledged,
    cancellationOperationId: expectString(record.cancellationOperationId, `${location}.cancellationOperationId`),
    cancellationResult: record.cancellationResult === null
      ? null
      : validateRuntimeCancellationResult(record.cancellationResult, `${location}.cancellationResult`),
    retryOperationId: expectString(record.retryOperationId, `${location}.retryOperationId`),
  });
}

function validateAttemptRecord(value: unknown, location: string): RuntimeSupervisorAttemptRecord {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'context',
      'handle',
      'adapterIdentity',
      'phase',
      'lastHeartbeatAt',
      'lastObservedAt',
      'lastObservationSequence',
      'lastObservationHash',
      'terminalResult',
      'terminalOperationId',
      'timeout',
    ],
    ['manualGeneration'],
    location,
  );
  const context = validateDispatchContext(record.context, `${location}.context`);
  const handle = validateAdapterDispatchHandle(record.handle, `${location}.handle`);
  const adapterIdentity = validateRuntimeAdapterCompositionIdentity(
    record.adapterIdentity,
    `${location}.adapterIdentity`,
  );
  if (adapterIdentity.adapterId !== handle.adapterId) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.adapterIdentity.adapterId`,
      'must bind the dispatch handle adapter',
    );
  }
  assertRuntimeIdentity(handle, {
    adapterId: context.adapterCapability.adapterId,
    handleId: handle.handleId,
    goalId: context.goalId,
    taskId: context.taskId,
    unitId: context.unitId,
    dispatchId: context.dispatchId,
    dispatchGeneration: context.dispatchGeneration,
  }, `${location}.context`);
  if (handle.repositoryId !== context.repositoryBinding.repositoryId || handle.worktreeId !== context.worktreeBinding.worktreeId) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.handle`, 'must match the dispatch repository and worktree');
  }
  const terminalResult = record.terminalResult === null
    ? null
    : validateRuntimeTerminalResult(record.terminalResult, `${location}.terminalResult`);
  if (terminalResult) assertRuntimeIdentity(handle, terminalResult, `${location}.terminalResult`);
  const phase = expectEnum(
    record.phase,
    ['active', 'invalidation_pending', 'cancellation_pending', 'retry_pending', 'invalidated', 'fenced', 'terminal_pending', 'terminal'] as const,
    `${location}.phase`,
  );
  const terminalOperationId = expectNullableString(record.terminalOperationId, `${location}.terminalOperationId`);
  if ((phase === 'terminal_pending' || phase === 'terminal') !== (terminalResult !== null && terminalOperationId !== null)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.terminalResult`, 'must be bound exactly to a terminal phase');
  }
  const timeout = record.timeout === null ? null : validateTimeoutRecord(record.timeout, `${location}.timeout`);
  if (timeout?.cancellationResult) {
    assertRuntimeIdentity(handle, timeout.cancellationResult, `${location}.timeout.cancellationResult`);
    if (Date.parse(timeout.cancellationResult.cancelledAt) < Date.parse(handle.startedAt)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.timeout.cancellationResult.cancelledAt`,
        'must not precede handle start',
      );
    }
    if (timeout.cancellationResult.operationKey !== timeout.cancellationOperationId) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.timeout.cancellationResult.operationKey`,
        'must match the immutable cancellation outbox operation',
      );
    }
    if (
      timeout.cancellationResult.reason !== RUNTIME_CANCELLATION_REASON
      || timeout.cancellationResult.requestHash !== canonicalRequestHash({
        handle,
        reason: RUNTIME_CANCELLATION_REASON,
      })
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.timeout.cancellationResult`,
        'must bind the exact cancellation handle and reason request',
      );
    }
  }
  if ((phase === 'invalidation_pending'
    || phase === 'cancellation_pending'
    || phase === 'retry_pending'
    || phase === 'invalidated') !== (timeout !== null)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.timeout`, 'must be bound exactly to a timeout phase');
  }
  if (phase === 'invalidation_pending' && timeout?.invalidationAcknowledged) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.timeout`, 'pending invalidation cannot be acknowledged');
  }
  if ((phase === 'cancellation_pending' || phase === 'retry_pending' || phase === 'invalidated')
    && !timeout?.invalidationAcknowledged) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.timeout`, 'post-invalidation attempt requires acknowledgement');
  }
  if (phase === 'cancellation_pending' && timeout?.cancellationResult !== null) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.timeout`, 'pending cancellation cannot have a result');
  }
  if (phase === 'retry_pending' && timeout?.cancellationResult === null) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.timeout`, 'retry pending attempt requires a cancellation result');
  }
  if (phase === 'invalidated' && timeout?.cancellationResult === null) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.timeout`, 'invalidated attempt requires a cancellation result');
  }
  const lastObservedAt = record.lastObservedAt === null
    ? null
    : expectIsoTimestamp(record.lastObservedAt, `${location}.lastObservedAt`);
  const lastHeartbeatAt = expectIsoTimestamp(record.lastHeartbeatAt, `${location}.lastHeartbeatAt`);
  const lastObservationSequence = expectSafeInteger(
    record.lastObservationSequence,
    `${location}.lastObservationSequence`,
  );
  const lastObservationHash = expectNullableString(record.lastObservationHash, `${location}.lastObservationHash`);
  if (lastObservationHash !== null && !/^[0-9a-f]{64}$/.test(lastObservationHash)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.lastObservationHash`,
      'must be a lowercase SHA-256 digest',
    );
  }
  if (Date.parse(lastHeartbeatAt) < Date.parse(handle.startedAt)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.lastHeartbeatAt`, 'must not precede handle start');
  }
  if ((lastObservedAt === null) !== (lastObservationSequence === 0)
    || (lastObservationHash === null) !== (lastObservationSequence === 0)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.lastObservationSequence`,
      'observation sequence and hash must be absent exactly before the first observation',
    );
  }
  if (terminalResult && terminalOperationId !== terminalOperationIdFor(context, terminalResult)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.terminalOperationId`, 'does not match terminal identity');
  }
  return Object.freeze({
    context,
    handle,
    adapterIdentity,
    phase,
    ...(record.manualGeneration === undefined ? {} : {
      manualGeneration: expectSafeInteger(record.manualGeneration, `${location}.manualGeneration`, 1),
    }),
    lastHeartbeatAt,
    lastObservedAt,
    lastObservationSequence,
    lastObservationHash,
    terminalResult,
    terminalOperationId,
    timeout,
  });
}

function validateUnitRecord(value: unknown, location: string): RuntimeSupervisorUnitRecord {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    ['goalId', 'taskId', 'unitId', 'heartbeatIntervalMs', 'timeoutOverrideMs', 'retryCount', 'status', 'attempts'],
    [],
    location,
  );
  const goalId = expectString(record.goalId, `${location}.goalId`);
  const taskId = expectString(record.taskId, `${location}.taskId`);
  const unitId = expectString(record.unitId, `${location}.unitId`);
  const retryCount = expectSafeInteger(record.retryCount, `${location}.retryCount`);
  if (retryCount !== 0 && retryCount !== 1) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.retryCount`, 'expected 0 or 1');
  }
  const timeoutOverrideMs = record.timeoutOverrideMs === null
    ? null
    : boundedPositiveInteger(record.timeoutOverrideMs, `${location}.timeoutOverrideMs`, MAX_RUNTIME_TIMEOUT_MS);
  const heartbeatIntervalMs = boundedPositiveInteger(
    record.heartbeatIntervalMs,
    `${location}.heartbeatIntervalMs`,
    MAX_RUNTIME_HEARTBEAT_INTERVAL_MS,
  );
  const attempts = expectArray(record.attempts, `${location}.attempts`).map((attempt, index) =>
    validateAttemptRecord(attempt, `${location}.attempts[${index}]`));
  if (attempts.length === 0 || (attempts[0]!.manualGeneration ?? 0) !== 0) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.attempts`, 'expected an initial attempt with no manual generation');
  }
  const identities = new Set<string>();
  let priorGeneration = 0;
  let priorManualGeneration = 0;
  let automaticRetries = 0;
  for (const [index, attempt] of attempts.entries()) {
    if (attempt.context.goalId !== goalId || attempt.context.taskId !== taskId || attempt.context.unitId !== unitId) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.attempts`, 'attempt identity must match its unit');
    }
    const key = attemptKey(attempt.context);
    if (identities.has(key) || attempt.context.dispatchGeneration <= priorGeneration) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.attempts`, 'attempt identities and generations must strictly increase');
    }
    const manualGeneration = attempt.manualGeneration ?? 0;
    if (index > 0) {
      if (attempt.context.dispatchGeneration !== priorGeneration + 1
        || manualGeneration < priorManualGeneration || manualGeneration > priorManualGeneration + 1) {
        throw new CanonicalSchemaError('invalid_canonical', `${location}.attempts`, 'manual lineage and dispatch generations must advance by exact adjacent steps');
      }
      if (manualGeneration === priorManualGeneration) automaticRetries += 1;
    }
    identities.add(key);
    priorGeneration = attempt.context.dispatchGeneration;
    priorManualGeneration = manualGeneration;
    if (attempt.timeout) {
      const expectedDeadline = runtimeSupervisorDeadline(
        attempt.lastHeartbeatAt,
        heartbeatIntervalMs,
        timeoutOverrideMs,
      );
      if (
        attempt.timeout.deadlineAt !== expectedDeadline
        || attempt.timeout.invalidationOperationId !== runtimeTimeoutOperationId(attempt.context, expectedDeadline)
        || attempt.timeout.cancellationOperationId !== cancellationOperationId(attempt.context, expectedDeadline)
        || attempt.timeout.retryOperationId !== retryOperationId(attempt.context, expectedDeadline)
      ) {
        throw new CanonicalSchemaError('invalid_canonical', `${location}.attempts.timeout`, 'does not match its deterministic dispatch deadline');
      }
    }
  }
  if (automaticRetries !== retryCount || attempts.length !== 1 + priorManualGeneration + retryCount) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.retryCount`, 'must count only the single lifetime automatic retry, independently from manual generations');
  }
  const status = expectEnum(record.status, ['active', 'terminal', 'stalled'] as const, `${location}.status`);
  const activeAttempts = attempts.filter((attempt) =>
    attempt.phase === 'active'
    || attempt.phase === 'invalidation_pending'
    || attempt.phase === 'cancellation_pending'
    || attempt.phase === 'terminal_pending');
  const transitionPending = status === 'active'
    && attempts.at(-1)?.phase === 'retry_pending'
    && attempts.at(-1)?.timeout?.invalidationAcknowledged === true
    && attempts.at(-1)?.timeout?.cancellationResult !== null;
  if (status === 'active' && activeAttempts.length !== 1 && !transitionPending) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.status`,
      'active unit requires exactly one live attempt or one durably cancelled invalidated attempt awaiting retry/exhaustion',
    );
  }
  if (status !== 'active' && activeAttempts.length !== 0) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.status`, 'terminal or stalled unit cannot have a live attempt');
  }
  if (status === 'terminal' && attempts.at(-1)?.phase !== 'terminal') {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.status`, 'terminal unit requires a terminal latest attempt');
  }
  if (status === 'stalled' && !['invalidated', 'fenced'].includes(attempts.at(-1)?.phase ?? '')) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.status`,
      'stalled unit requires an invalidated or control-plane-fenced latest attempt',
    );
  }
  return Object.freeze({
    goalId,
    taskId,
    unitId,
    heartbeatIntervalMs,
    timeoutOverrideMs,
    retryCount: retryCount as 0 | 1,
    status,
    attempts: Object.freeze(attempts),
  });
}

function validateEffectClaimReceipt(value: unknown, location: string): RuntimeEffectClaimReceipt {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    ['claimId', 'claimHash', 'authorizationOperationId', 'authorizationGoalRevision', 'disposition'],
    [],
    location,
  );
  const claimHash = expectString(record.claimHash, `${location}.claimHash`);
  if (!/^[a-f0-9]{64}$/.test(claimHash)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.claimHash`, 'must be a lowercase SHA-256 digest');
  }
  return Object.freeze({
    claimId: expectString(record.claimId, `${location}.claimId`),
    claimHash,
    authorizationOperationId: expectString(
      record.authorizationOperationId,
      `${location}.authorizationOperationId`,
    ),
    authorizationGoalRevision: expectSafeInteger(
      record.authorizationGoalRevision,
      `${location}.authorizationGoalRevision`,
    ),
    disposition: expectEnum(record.disposition, ['claimed', 'deduplicated'] as const, `${location}.disposition`),
  });
}

function validateEffectRecord(value: unknown, location: string): RuntimeSupervisorEffectRecord {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    ['claimId', 'claimReceipt', 'effect', 'status', 'acknowledgement', 'acknowledgementOperationId'],
    [],
    location,
  );
  const claimId = expectString(record.claimId, `${location}.claimId`);
  const claimReceipt = record.claimReceipt === null
    ? null
    : validateEffectClaimReceipt(record.claimReceipt, `${location}.claimReceipt`);
  if (claimReceipt !== null && claimReceipt.claimId !== claimId) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.claimReceipt.claimId`, 'must match claimId');
  }
  const effect = validateRuntimeEffect(record.effect, `${location}.effect`);
  const status = expectEnum(
    record.status,
    ['queued', 'acknowledgement_pending', 'applied', 'capability_unsupported', 'rejected'] as const,
    `${location}.status`,
  );
  const acknowledgement = record.acknowledgement === null
    ? null
    : validateRuntimeEffectAcknowledgement(record.acknowledgement, `${location}.acknowledgement`);
  if ((status === 'queued') !== (acknowledgement === null)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.acknowledgement`, 'queued effects alone omit acknowledgement');
  }
  if (status !== 'queued' && claimReceipt === null) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.claimReceipt`,
      'a durable canonical claim receipt is required before acknowledgement',
    );
  }
  if (acknowledgement) {
    for (const key of ['goalId', 'taskId', 'unitId', 'dispatchId', 'dispatchGeneration', 'effectId'] as const) {
      if (acknowledgement[key] !== effect[key]) {
        throw new CanonicalSchemaError('invalid_canonical', `${location}.acknowledgement.${key}`, 'must match the effect identity');
      }
    }
    if (acknowledgement.operationKey !== effectOperationId(effect)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.acknowledgement.operationKey`,
        'must match the immutable effect outbox operation',
      );
    }
    if (status !== 'acknowledgement_pending' && status !== acknowledgement.status) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.status`, 'must match the durable acknowledgement');
    }
  }
  const acknowledgementOperationId = expectString(
    record.acknowledgementOperationId,
    `${location}.acknowledgementOperationId`,
  );
  if (acknowledgementOperationId !== effectOperationId(effect)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.acknowledgementOperationId`,
      'does not match effect identity',
    );
  }
  return Object.freeze({
    claimId,
    claimReceipt,
    effect,
    status,
    acknowledgement,
    acknowledgementOperationId,
  });
}

export function validateRuntimeSupervisorState(value: unknown, location = 'runtimeSupervisorState'): RuntimeSupervisorState {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['schemaVersion', 'kind', 'revision', 'updatedAt', 'units', 'effects'], [], location);
  expectSchema(record, 'runtime_supervisor_state', location);
  const units = expectArray(record.units, `${location}.units`).map((unit, index) =>
    validateUnitRecord(unit, `${location}.units[${index}]`));
  const unitKeys = units.map(assignmentKey);
  if (new Set(unitKeys).size !== unitKeys.length) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.units`, 'must not contain duplicate unit identities');
  }
  const effects = expectArray(record.effects, `${location}.effects`).map((effect, index) =>
    validateEffectRecord(effect, `${location}.effects[${index}]`));
  const effectIds = effects.map((record) => effectKey(record.effect));
  if (new Set(effectIds).size !== effectIds.length) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.effects`, 'must not contain duplicate full effect identities');
  }
  for (const [index, effectRecord] of effects.entries()) {
    const acknowledgement = effectRecord.acknowledgement;
    if (acknowledgement === null) continue;
    const unit = units.find((candidate) =>
      assignmentKey(candidate) === assignmentKey(effectRecord.effect));
    const attempt = unit?.attempts.find((candidate) =>
      candidate.context.dispatchId === effectRecord.effect.dispatchId
      && candidate.context.dispatchGeneration === effectRecord.effect.dispatchGeneration);
    if (!attempt) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.effects[${index}].acknowledgement`,
        'must retain the exact supervisor attempt lineage',
      );
    }
    assertRuntimeIdentity(
      attempt.handle,
      acknowledgement,
      `${location}.effects[${index}].acknowledgement`,
    );
    if (acknowledgement.requestHash !== canonicalRequestHash({
      handle: attempt.handle,
      effect: effectRecord.effect,
    })) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.effects[${index}].acknowledgement.requestHash`,
        'must bind the exact effect and full dispatch handle request',
      );
    }
  }
  return Object.freeze({
    schemaVersion: RUNTIME_SUPERVISOR_SCHEMA_VERSION,
    kind: 'runtime_supervisor_state',
    revision: expectSafeInteger(record.revision, `${location}.revision`),
    updatedAt: expectIsoTimestamp(record.updatedAt, `${location}.updatedAt`),
    units: Object.freeze(units),
    effects: Object.freeze(effects),
  });
}

export function runtimeSupervisorCadenceMs(heartbeatIntervalMs: number): number {
  const interval = boundedPositiveInteger(
    heartbeatIntervalMs,
    'heartbeatIntervalMs',
    MAX_RUNTIME_HEARTBEAT_INTERVAL_MS,
  );
  return Math.min(Math.max(Math.floor(interval / 2), 5_000), 30_000);
}

export function runtimeSupervisorDeadline(
  lastHeartbeatAt: string,
  heartbeatIntervalMs: number,
  timeoutOverrideMs: number | null = null,
): string {
  const heartbeat = expectIsoTimestamp(lastHeartbeatAt, 'lastHeartbeatAt');
  const interval = boundedPositiveInteger(
    heartbeatIntervalMs,
    'heartbeatIntervalMs',
    MAX_RUNTIME_HEARTBEAT_INTERVAL_MS,
  );
  const timeout = timeoutOverrideMs === null
    ? Math.max(interval * 3, 300_000)
    : boundedPositiveInteger(timeoutOverrideMs, 'timeoutOverrideMs', MAX_RUNTIME_TIMEOUT_MS);
  if (timeout > MAX_RUNTIME_TIMEOUT_MS) {
    throw new CanonicalSchemaError('invalid_canonical', 'timeoutMs', `must be <= ${MAX_RUNTIME_TIMEOUT_MS}`);
  }
  const deadline = Date.parse(heartbeat) + timeout;
  if (!Number.isSafeInteger(deadline)) {
    throw new CanonicalSchemaError('invalid_canonical', 'deadlineAt', 'timestamp plus timeout is out of range');
  }
  return expectIsoTimestamp(new Date(deadline).toISOString(), 'deadlineAt');
}

function operationId(kind: string, parts: readonly (string | number)[]): string {
  const digest = createHash('sha256')
    .update([kind, ...parts.map(String)].join('\u0000'))
    .digest('hex');
  return `${kind}-${digest}`;
}

export function runtimeTimeoutOperationId(
  context: Pick<DispatchContext, 'goalId' | 'taskId' | 'unitId' | 'dispatchId' | 'dispatchGeneration'>,
  deadlineAt: string,
): string {
  return operationId('runtime-timeout', [
    context.goalId,
    context.taskId,
    context.unitId,
    context.dispatchId,
    context.dispatchGeneration,
    expectIsoTimestamp(deadlineAt, 'deadlineAt'),
  ]);
}

function retryOperationId(context: DispatchContext, deadlineAt: string): string {
  return operationId('runtime-retry', [runtimeTimeoutOperationId(context, deadlineAt)]);
}
function cancellationOperationId(context: DispatchContext, deadlineAt: string): string {
  return operationId('runtime-cancellation', [runtimeTimeoutOperationId(context, deadlineAt)]);
}

function retryExhaustedOperationId(context: DispatchContext, deadlineAt: string): string {
  return operationId('runtime-retry-exhausted', [runtimeTimeoutOperationId(context, deadlineAt)]);
}

function terminalOperationIdFor(context: DispatchContext, result: RuntimeTerminalResult): string {
  return operationId('runtime-terminal', [
    context.goalId,
    context.taskId,
    context.unitId,
    context.dispatchId,
    context.dispatchGeneration,
    result.resultId,
  ]);
}

function effectOperationId(effect: RuntimeEffect): string {
  return operationId('runtime-effect-ack', [
    effect.goalId,
    effect.taskId,
    effect.unitId,
    effect.dispatchId,
    effect.dispatchGeneration,
    effect.effectId,
  ]);
}

function makeInitialState(now: string): RuntimeSupervisorState {
  return Object.freeze({
    schemaVersion: RUNTIME_SUPERVISOR_SCHEMA_VERSION,
    kind: 'runtime_supervisor_state',
    revision: 0,
    updatedAt: now,
    units: Object.freeze([]),
    effects: Object.freeze([]),
  });
}

export class RuntimeSupervisor {
  private readonly stateFile: string;
  private readonly lockFile: string;
  private readonly clock: Readonly<{ now(): string }>;
  private readonly adapters: RuntimeAdapterRegistry;
  private readonly controlPlane: RuntimeSupervisorControlPlane;
  private readonly controlPlaneStartAdapterIdentity: RuntimeAdapterCompositionIdentity;
  private readonly lockTimeoutMs: number;
  private readonly leaseFile: string;
  private readonly ownerToken = randomUUID();
  private readonly leaseDurationMs: number;
  private activeLeaseGeneration: number | null = null;
  private activeLeaseReceipt: RuntimeSupervisorLeaseReceipt | null = null;
  private readonly compositionIdentity: RuntimeSupervisorCompositionIdentity;

  constructor(options: RuntimeSupervisorOptions) {
    this.stateFile = path.resolve(expectString(options.stateFile, 'runtimeSupervisorOptions.stateFile'));
    this.lockFile = path.resolve(expectString(options.lockFile, 'runtimeSupervisorOptions.lockFile'));
    if (this.stateFile === this.lockFile) {
      throw new CanonicalSchemaError('invalid_canonical', 'runtimeSupervisorOptions.lockFile', 'must differ from stateFile');
    }
    if (!options.clock || typeof options.clock.now !== 'function') {
      throw new CanonicalSchemaError('invalid_canonical', 'runtimeSupervisorOptions.clock', 'expected an injected clock');
    }
    if (!options.adapters || typeof options.adapters.get !== 'function') {
      throw new CanonicalSchemaError('invalid_canonical', 'runtimeSupervisorOptions.adapters', 'expected an adapter registry');
    }
    this.assertControlPlane(options.controlPlane);
    const controlPlaneIdentity = options.controlPlane.getCompositionIdentity();
    const startAdapterIdentity = validateRuntimeAdapterCompositionIdentity(
      controlPlaneIdentity.startAdapterIdentity,
      'runtimeSupervisorOptions.controlPlane.startAdapterIdentity',
    );
    if (
      controlPlaneIdentity?.kind !== 'runtime-control-plane'
      || controlPlaneIdentity.authorityId.length === 0
      || path.resolve(controlPlaneIdentity.supervisorStateFile) !== this.stateFile
      || path.resolve(controlPlaneIdentity.supervisorLockFile) !== this.lockFile
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'runtimeSupervisorOptions',
        'effect-capable supervision requires the exact canonical control-plane composition identity',
      );
    }
    this.clock = options.clock;
    this.adapters = options.adapters;
    this.controlPlane = options.controlPlane;
    this.controlPlaneStartAdapterIdentity = startAdapterIdentity;
    this.lockTimeoutMs = boundedPositiveInteger(options.lockTimeoutMs ?? 5_000, 'runtimeSupervisorOptions.lockTimeoutMs', 30_000);
    this.leaseFile = path.resolve(controlPlaneIdentity.supervisorLeaseFile);
    this.compositionIdentity = Object.freeze({
      kind: 'runtime-supervisor',
      authorityId: controlPlaneIdentity.authorityId,
      stateFile: this.stateFile,
      lockFile: this.lockFile,
      leaseFile: this.leaseFile,
      controlPlaneProjectionFile: path.resolve(controlPlaneIdentity.projectionFile),
      controlPlaneProjectionLockFile: path.resolve(controlPlaneIdentity.projectionLockFile),
    });
    this.leaseDurationMs = boundedPositiveInteger(
      options.leaseDurationMs ?? Math.max(this.lockTimeoutMs * 4, 30_000),
      'runtimeSupervisorOptions.leaseDurationMs',
      MAX_RUNTIME_TIMEOUT_MS,
    );
    this.now();
  }

  getCompositionIdentity(): RuntimeSupervisorCompositionIdentity {
    return this.compositionIdentity;
  }

  registerDispatch(registrationValue: RuntimeDispatchRegistration): RuntimeSupervisorState {
    const generation = this.acquireLease();
    try {
      const state = this.registerDispatchLocal(registrationValue);
      this.assertLease(generation);
      return state;
    } finally {
      this.releaseLease(generation);
    }
  }

  private registerDispatchLocal(registrationValue: RuntimeDispatchRegistration): RuntimeSupervisorState {
    const context = validateDispatchContext(registrationValue.context, 'registration.context');
    const handle = validateAdapterDispatchHandle(registrationValue.handle, 'registration.handle');
    const adapterIdentity = validateRuntimeAdapterCompositionIdentity(
      registrationValue.adapterIdentity,
      'registration.adapterIdentity',
    );
    this.requireAdapter(
      handle.adapterId,
      `registering dispatch generation ${attemptKey(context)}`,
      adapterIdentity,
    );
    assertRuntimeIdentity(handle, {
      adapterId: context.adapterCapability.adapterId,
      handleId: handle.handleId,
      goalId: context.goalId,
      taskId: context.taskId,
      unitId: context.unitId,
      dispatchId: context.dispatchId,
      dispatchGeneration: context.dispatchGeneration,
    }, 'registration');
    if (handle.repositoryId !== context.repositoryBinding.repositoryId || handle.worktreeId !== context.worktreeBinding.worktreeId) {
      throw new CanonicalSchemaError('invalid_canonical', 'registration.handle', 'must match dispatch repository and worktree');
    }
    const heartbeatIntervalMs = boundedPositiveInteger(
      registrationValue.heartbeatIntervalMs,
      'registration.heartbeatIntervalMs',
      MAX_RUNTIME_HEARTBEAT_INTERVAL_MS,
    );
    const timeoutOverrideMs = registrationValue.timeoutOverrideMs == null
      ? null
      : boundedPositiveInteger(
        registrationValue.timeoutOverrideMs,
        'registration.timeoutOverrideMs',
        MAX_RUNTIME_TIMEOUT_MS,
      );
    const now = this.now();
    return this.transact((state) => {
      const key = assignmentKey(context);
      const existing = state.units.find((unit) => assignmentKey(unit) === key);
      const candidate: RuntimeSupervisorUnitRecord = {
        goalId: context.goalId,
        taskId: context.taskId,
        unitId: context.unitId,
        heartbeatIntervalMs,
        timeoutOverrideMs,
        retryCount: 0,
        status: 'active',
        attempts: [{
          context,
          handle,
          adapterIdentity,
          phase: 'active',
          lastHeartbeatAt: handle.startedAt,
          lastObservedAt: null,
          lastObservationSequence: 0,
          lastObservationHash: null,
          terminalResult: null,
          terminalOperationId: null,
          timeout: null,
        }],
      };
      if (existing) {
        const initial = existing.attempts[0];
        if (
          existing.heartbeatIntervalMs === heartbeatIntervalMs
          && existing.timeoutOverrideMs === timeoutOverrideMs
          && sameJson(initial.context, context)
          && sameJson(initial.handle, handle)
          && sameJson(initial.adapterIdentity, adapterIdentity)
        ) {
          return false;
        }
        throw new CanonicalSchemaError('invalid_canonical', 'registration', 'unit identity is already registered with different payload');
      }
      state.units.push(candidate);
      state.updatedAt = now;
      return true;
    });
  }

  queueEffect(claimValue: unknown): RuntimeSupervisorState {
    const claimRecord = expectRecord(claimValue, 'effectClaim');
    expectExactKeys(claimRecord, ['claimId', 'effect', 'context', 'handle'], [], 'effectClaim');
    const claimId = expectString(claimRecord.claimId, 'effectClaim.claimId');
    const effect = validateRuntimeEffect(claimRecord.effect, 'effectClaim.effect');
    const context = validateDispatchContext(claimRecord.context, 'effectClaim.context');
    const handle = validateAdapterDispatchHandle(claimRecord.handle, 'effectClaim.handle');
    assertRuntimeIdentity(handle, {
      adapterId: context.adapterCapability.adapterId,
      handleId: handle.handleId,
      goalId: context.goalId,
      taskId: context.taskId,
      unitId: context.unitId,
      dispatchId: context.dispatchId,
      dispatchGeneration: context.dispatchGeneration,
    }, 'effectClaim');
    if (
      assignmentKey(effect) !== assignmentKey(context)
      || effect.dispatchId !== context.dispatchId
      || effect.dispatchGeneration !== context.dispatchGeneration
    ) {
      throw new CanonicalSchemaError('invalid_canonical', 'effectClaim.effect', 'must match the claimed dispatch generation');
    }
    const projectedUnit = this.getState().units.find((candidate) =>
      assignmentKey(candidate) === assignmentKey(effect));
    const projectedAttempt = projectedUnit?.attempts.find((candidate) =>
      candidate.context.dispatchId === effect.dispatchId
      && candidate.context.dispatchGeneration === effect.dispatchGeneration);
    if (
      !projectedUnit
      || !projectedAttempt
      || !sameJson(projectedAttempt.context, context)
      || !sameJson(projectedAttempt.handle, handle)
    ) {
      throw new CanonicalSchemaError('invalid_canonical', 'effectClaim', 'does not reference the exact registered dispatch generation');
    }
    const now = this.now();
    return this.transact((state) => {
      const existing = state.effects.find((record) => effectKey(record.effect) === effectKey(effect));
      if (existing) {
        if (existing.claimId === claimId && sameJson(existing.effect, effect)) return false;
        throw new CanonicalSchemaError('invalid_canonical', 'effect.effectId', 'is already bound to different canonical claim');
      }
      const unit = state.units.find((candidate) => assignmentKey(candidate) === assignmentKey(effect));
      const attempt = unit?.attempts.find((candidate) =>
        candidate.context.dispatchId === effect.dispatchId
        && candidate.context.dispatchGeneration === effect.dispatchGeneration);
      if (!unit || !attempt || !sameJson(attempt.context, context) || !sameJson(attempt.handle, handle)) {
        throw new CanonicalSchemaError('invalid_canonical', 'effectClaim', 'does not reference the exact registered dispatch generation');
      }
      state.effects.push({
        claimId,
        claimReceipt: null,
        effect,
        status: 'queued',
        acknowledgement: null,
        acknowledgementOperationId: effectOperationId(effect),
      });
      state.updatedAt = now;
      return true;
    });
  }

  getState(): RuntimeSupervisorState {
    return withCanonicalStoreLock(this.lockFile, () => this.readState(), this.lockTimeoutMs);
  }

  async runStartup(): Promise<RuntimeSupervisorState> {
    return this.runFencedCycle(async (leaseGeneration) => {
      await this.reconcileCanonicalRegistrations(leaseGeneration);
      const claims = await this.fencedExternal(
        leaseGeneration,
        () => this.controlPlane.enumerateClaimableEffects(this.supervisorFence(leaseGeneration)),
      );
      for (const claim of claims) this.queueEffect(claim);
      const goals = [...new Set(this.getState().units.map((unit) => unit.goalId))].sort();
      for (const goalId of goals) {
        await this.fencedExternal(
          leaseGeneration,
          () => this.controlPlane.recoverGoal(
            goalId,
            operationId('runtime-recovery', [goalId]),
            this.supervisorFence(leaseGeneration),
          ),
        );
      }
      await this.resumePendingInvalidations(leaseGeneration);
      await this.verifyActiveGenerations(leaseGeneration);
      await this.processTimeouts();
      await this.resumePendingInvalidations(leaseGeneration);
      await this.observeActive(true, leaseGeneration);
      await this.resumeTerminalReconciliation(leaseGeneration);
      await this.resumePendingInvalidations(leaseGeneration);
      await this.deliverEffects(leaseGeneration);
      await this.recomputeGoals(leaseGeneration);
      return this.converge();
    });
  }

  async reconcileDispatches(): Promise<RuntimeSupervisorState> {
    return this.runFencedCycle(async (leaseGeneration) => {
      await this.reconcileCanonicalRegistrations(leaseGeneration);
      await this.verifyActiveGenerations(leaseGeneration);
      return this.converge();
    });
  }

  private async reconcileCanonicalRegistrations(leaseGeneration: number, verifyExistingAdapter = true): Promise<void> {
    const registrations = await this.fencedExternal(leaseGeneration,
      () => this.controlPlane.enumerateActiveDispatches(this.supervisorFence(leaseGeneration)));
    for (const registration of [...registrations].sort((left, right) => assignmentKey(left.context).localeCompare(assignmentKey(right.context))
      || left.context.dispatchGeneration - right.context.dispatchGeneration)) {
      this.projectCanonicalRegistration(registration, verifyExistingAdapter);
    }
  }

  async tick(): Promise<RuntimeSupervisorState> {
    return this.runFencedCycle(async (leaseGeneration) => {
      await this.reconcileCanonicalRegistrations(leaseGeneration, false);
      await this.verifyActiveGenerations(leaseGeneration);
      await this.resumePendingInvalidations(leaseGeneration);
      await this.observeActive(false, leaseGeneration);
      await this.resumeTerminalReconciliation(leaseGeneration);
      await this.processTimeouts();
      await this.resumePendingInvalidations(leaseGeneration);
      await this.deliverEffects(leaseGeneration);
      await this.recomputeGoals(leaseGeneration);
      return this.converge();
    });
  }

  private async verifyActiveGenerations(leaseGeneration: number): Promise<void> {
    const active = this.getState().units.flatMap((unit) => unit.status === 'active'
      ? unit.attempts.filter((attempt) => attempt.phase === 'active').map((attempt) => attempt.context)
      : []);
    for (const context of active) {
      const verificationId = operationId('runtime-verify-dispatch', [attemptKey(context)]);
      const verified = await this.fencedExternal(
        leaseGeneration,
        () => this.controlPlane.verifyActiveDispatch(
          context,
          verificationId,
          this.supervisorFence(leaseGeneration),
        ),
      );
      if (typeof verified !== 'boolean') {
        throw new CanonicalSchemaError('invalid_canonical', 'controlPlane.verifyActiveDispatch', 'must return a boolean');
      }
      if (!verified) {
        const now = this.now();
        this.transact((state) => {
          const located = this.locateAttempt(state, context);
          if (!located || located.attempt.phase !== 'active') return false;
          located.attempt = this.replaceAttempt(located.unit, located.attempt, {
            phase: 'fenced',
            timeout: null,
          });
          located.unit = this.replaceUnit(state, located.unit, { status: 'stalled' });
          state.updatedAt = now;
          return true;
        });
      }
    }
  }

  private async observeActive(force: boolean, leaseGeneration: number): Promise<void> {
    const snapshot = this.getState();
    for (const unit of snapshot.units) {
      if (unit.status !== 'active') continue;
      const attempt = unit.attempts.find((candidate) => candidate.phase === 'active');
      if (!attempt) continue;
      const nowMs = Date.parse(this.now());
      if (!force && attempt.lastObservedAt !== null
        && nowMs < Date.parse(attempt.lastObservedAt) + runtimeSupervisorCadenceMs(unit.heartbeatIntervalMs)) {
        continue;
      }
      const adapter = this.requireAdapter(
        attempt.handle.adapterId,
        `observing dispatch generation ${attemptKey(attempt.context)}`,
        attempt.adapterIdentity,
      );
      const before = await this.verifyExactGeneration(attempt.context, leaseGeneration, true);
      if (before !== 'active') {
        this.fenceAttempt(attempt.context);
        continue;
      }
      const pollStartedAt = this.now();
      let observation: RuntimeObservation;
      try {
        observation = validateRuntimeObservation(
          await this.fencedExternal(
            leaseGeneration,
            () => adapter.observe(attempt.handle, this.supervisorFence(leaseGeneration)),
          ),
          'adapter.observe',
        );
        assertRuntimeIdentity(attempt.handle, observation, 'adapter.observe');
      } catch (error) {
        if (error instanceof RuntimeAdapterError && error.code === 'stale_generation') {
          this.assertLease(leaseGeneration);
          this.fenceAttempt(attempt.context);
          continue;
        }
        throw error;
      }
      const after = await this.verifyExactGeneration(attempt.context, leaseGeneration, true);
      if (after !== 'active') {
        this.fenceAttempt(attempt.context);
        continue;
      }
      const pollFinishedAt = this.now();
      if (
        Date.parse(observation.observedAt) < Date.parse(pollStartedAt)
        || Date.parse(observation.observedAt) > Date.parse(pollFinishedAt)
        || (observation.heartbeatAt !== null && Date.parse(observation.heartbeatAt) > Date.parse(observation.observedAt))
        || (observation.terminalResult !== null
          && Date.parse(observation.terminalResult.finishedAt) > Date.parse(observation.observedAt))
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'adapter.observe.observedAt',
          'must be causally bounded by the local poll interval',
        );
      }
      this.commitObservation(attempt.context, observation, pollFinishedAt);
    }
  }

  private commitObservation(
    context: DispatchContext,
    observation: RuntimeObservation,
    polledAt: string,
  ): 'committed' | 'deduplicated' | 'stale' {
    const now = expectIsoTimestamp(polledAt, 'polledAt');
    let disposition: 'committed' | 'deduplicated' | 'stale' = 'stale';
    this.transact((state) => {
      const located = this.locateAttempt(state, context);
      if (!located || located.unit.status !== 'active' || located.attempt.phase !== 'active') return false;
      if (observation.sequence < located.attempt.lastObservationSequence) {
        located.attempt = this.replaceAttempt(located.unit, located.attempt, { phase: 'fenced' });
        located.unit = this.replaceUnit(state, located.unit, { status: 'stalled' });
        state.updatedAt = now;
        return true;
      }
      if (observation.dispatchId !== context.dispatchId || observation.dispatchGeneration !== context.dispatchGeneration) return false;
      const observationHash = createHash('sha256')
        .update(JSON.stringify(observation))
        .digest('hex');
      if (
        observation.sequence === located.attempt.lastObservationSequence
        && located.attempt.lastObservationHash !== null
      ) {
        if (located.attempt.lastObservationHash !== observationHash) {
          throw new CanonicalSchemaError(
            'invalid_canonical',
            'adapter.observe.sequence',
            'duplicate observation identity changed payload',
          );
        }
        disposition = 'deduplicated';
        return false;
      }
      const terminal = observation.terminalResult;
      if (observation.state === 'cancelled' && terminal === null) {
        located.attempt = this.replaceAttempt(located.unit, located.attempt, {
          phase: 'fenced',
          lastObservedAt: now,
          lastObservationSequence: observation.sequence,
          lastObservationHash: observationHash,
        });
        located.unit = this.replaceUnit(state, located.unit, { status: 'stalled' });
        state.updatedAt = now;
        disposition = 'committed';
        return true;
      }
      const heartbeatAt = observation.heartbeatAt === null
        ? located.attempt.lastHeartbeatAt
        : Date.parse(observation.heartbeatAt) > Date.parse(located.attempt.lastHeartbeatAt)
          ? observation.heartbeatAt
          : located.attempt.lastHeartbeatAt;
      const changes: Partial<RuntimeSupervisorAttemptRecord> = {
        lastHeartbeatAt: heartbeatAt,
        lastObservedAt: now,
        lastObservationSequence: Math.max(observation.sequence, located.attempt.lastObservationSequence),
        lastObservationHash: observationHash,
        ...(terminal === null
          ? {}
          : {
              phase: 'terminal_pending' as const,
              terminalResult: terminal,
              terminalOperationId: terminalOperationIdFor(context, terminal),
            }),
      };
      located.attempt = this.replaceAttempt(located.unit, located.attempt, changes);
      disposition = 'committed';
      state.updatedAt = now;
      return true;
    });
    return disposition;
  }

  private async resumeTerminalReconciliation(leaseGeneration: number): Promise<void> {
    const pending = this.getState().units.flatMap((unit) => unit.attempts
      .filter((attempt) => attempt.phase === 'terminal_pending')
      .map((attempt) => ({ context: attempt.context, result: attempt.terminalResult!, operationId: attempt.terminalOperationId! })));
    for (const item of pending) {
      const before = await this.verifyExactGeneration(item.context, leaseGeneration, true);
      if (before !== 'active' && before !== 'terminal') {
        this.fenceAttempt(item.context);
        continue;
      }
      let disposition: RuntimeTerminalDisposition;
      try {
        disposition = await this.fencedExternal(
          leaseGeneration,
          () => this.controlPlane.recordTerminalResult({
            ...item,
            supervisorFence: this.supervisorFence(leaseGeneration),
          }),
        );
      } catch (error) {
        if (error instanceof RuntimeEvidencePendingError) continue;
        throw error;
      }
      if (!['committed', 'deduplicated', 'stale'].includes(disposition)) {
        throw new CanonicalSchemaError('invalid_canonical', 'controlPlane.recordTerminalResult', 'returned an invalid disposition');
      }
      if (disposition === 'stale') {
        this.fenceAttempt(item.context);
        continue;
      }
      const now = this.now();
      this.transact((state) => {
        const located = this.locateAttempt(state, item.context);
        if (!located || located.attempt.phase !== 'terminal_pending') return false;
        if (!sameJson(located.attempt.terminalResult, item.result) || located.attempt.terminalOperationId !== item.operationId) {
          throw new CanonicalSchemaError('invalid_canonical', 'terminalResult', 'terminal identity changed during reconciliation');
        }
        located.attempt = this.replaceAttempt(located.unit, located.attempt, { phase: 'terminal' });
        located.unit = this.replaceUnit(state, located.unit, { status: 'terminal' });
        state.updatedAt = now;
        return true;
      });
    }
  }

  private async processTimeouts(): Promise<void> {
    const nowMs = Date.parse(this.now());
    const candidates = this.getState().units.flatMap((unit) => {
      if (unit.status !== 'active') return [];
      const attempt = unit.attempts.find((candidate) => candidate.phase === 'active');
      if (!attempt) return [];
      const deadlineAt = runtimeSupervisorDeadline(attempt.lastHeartbeatAt, unit.heartbeatIntervalMs, unit.timeoutOverrideMs);
      return nowMs >= Date.parse(deadlineAt) ? [{ context: attempt.context, deadlineAt }] : [];
    });
    for (const candidate of candidates) {
      const now = this.now();
      this.transact((state) => {
        const located = this.locateAttempt(state, candidate.context);
        if (!located || located.unit.status !== 'active' || located.attempt.phase !== 'active') return false;
        located.attempt = this.replaceAttempt(located.unit, located.attempt, {
          phase: 'invalidation_pending',
          timeout: {
            deadlineAt: candidate.deadlineAt,
            invalidationOperationId: runtimeTimeoutOperationId(candidate.context, candidate.deadlineAt),
            invalidationAcknowledged: false,
            cancellationOperationId: cancellationOperationId(candidate.context, candidate.deadlineAt),
            cancellationResult: null,
            retryOperationId: retryOperationId(candidate.context, candidate.deadlineAt),
          },
        });
        state.updatedAt = now;
        return true;
      });
    }
  }

  private async resumePendingInvalidations(leaseGeneration: number): Promise<void> {
    const pending = this.getState().units.flatMap((unit) => unit.attempts.flatMap((attempt) => {
      const timeout = attempt.timeout;
      return attempt.phase === 'invalidation_pending' && timeout !== null
        ? [{ context: attempt.context, timeout }]
        : [];
    }));
    for (const item of pending) {
      const disposition = await this.fencedExternal(leaseGeneration, () => this.controlPlane.invalidateDispatch({
        operationId: item.timeout.invalidationOperationId,
        context: item.context,
        deadlineAt: item.timeout.deadlineAt,
        supervisorFence: this.supervisorFence(leaseGeneration),
      }));
      if (disposition !== 'committed' && disposition !== 'deduplicated') {
        throw new CanonicalSchemaError('invalid_canonical', 'controlPlane.invalidateDispatch', 'returned an invalid disposition');
      }
      const now = this.now();
      this.transact((state) => {
        const located = this.locateAttempt(state, item.context);
        if (!located || located.attempt.phase !== 'invalidation_pending') return false;
        if (!sameJson(located.attempt.timeout, item.timeout)) {
          throw new CanonicalSchemaError('invalid_canonical', 'timeout', 'timeout identity changed during invalidation');
        }
        located.attempt = this.replaceAttempt(located.unit, located.attempt, {
          phase: 'cancellation_pending',
          timeout: { ...item.timeout, invalidationAcknowledged: true },
        });
        state.updatedAt = now;
        return true;
      });
    }

    const cancellations = this.getState().units.flatMap((unit) => unit.attempts.flatMap((attempt) => {
      const timeout = attempt.timeout;
      return attempt.phase === 'cancellation_pending' && timeout !== null
        ? [{
            context: attempt.context,
            handle: attempt.handle,
            adapterIdentity: attempt.adapterIdentity,
            timeout,
          }]
        : [];
    }));
    for (const item of cancellations) {
      const generationBefore = await this.verifyExactGeneration(item.context, leaseGeneration, false);
      if (generationBefore !== 'invalidated' && generationBefore !== 'terminal') {
        this.fenceAttempt(item.context);
        continue;
      }
      const adapter = this.requireAdapter(
        item.handle.adapterId,
        `cancelling operation ${item.timeout.cancellationOperationId}`,
        item.adapterIdentity,
      );
      const cancellationStartedAt = this.now();
      const currentFence = this.supervisorFence(leaseGeneration);
      let recovered = true;
      let cancellation = await this.fencedExternal(
        leaseGeneration,
        () => adapter.lookupCancellationReceipt(item.timeout.cancellationOperationId, currentFence),
      );
      if (cancellation === undefined) {
        recovered = false;
        try {
          cancellation = await this.fencedExternal(
            leaseGeneration,
            () => adapter.cancel(
              item.timeout.cancellationOperationId,
              item.handle,
              RUNTIME_CANCELLATION_REASON,
              this.supervisorFence(leaseGeneration),
            ),
          );
        } catch (error) {
          if (!(error instanceof RuntimeAdapterError) || error.code !== 'stale_generation') throw error;
          this.assertLease(leaseGeneration);
          this.fenceAttempt(item.context);
          continue;
        }
      }
      cancellation = validateRuntimeCancellationResult(cancellation, 'adapter.cancel');
      const cancellationFinishedAt = this.now();
      if (
        !recovered
        && (
          Date.parse(cancellation.cancelledAt) < Date.parse(cancellationStartedAt)
          || Date.parse(cancellation.cancelledAt) > Date.parse(cancellationFinishedAt)
        )
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'adapter.cancel.cancelledAt',
          'must be causally bounded by the local cancellation call',
        );
      }
      assertRuntimeIdentity(item.handle, cancellation, 'adapter.cancel');
      const expectedRequestHash = canonicalRequestHash({
        handle: item.handle,
        reason: RUNTIME_CANCELLATION_REASON,
      });
      if (
        cancellation.operationKey !== item.timeout.cancellationOperationId
        || cancellation.requestHash !== expectedRequestHash
        || cancellation.reason !== RUNTIME_CANCELLATION_REASON
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'adapter.cancel',
          'receipt must bind the exact operation, request hash, handle, reason, and adapter authority',
        );
      }
      assertReceiptFence(cancellation.fence, currentFence, recovered, 'adapter.cancel');
      const generationAfter = await this.verifyExactGeneration(item.context, leaseGeneration, false);
      if (generationAfter === 'stale' || generationAfter === 'active') {
        this.fenceAttempt(item.context);
        continue;
      }
      const disposition = await this.fencedExternal(leaseGeneration, () =>
        this.controlPlane.recordCancellationResult({
          operationId: item.timeout.cancellationOperationId,
          context: item.context,
          result: cancellation,
          supervisorFence: this.supervisorFence(leaseGeneration),
        }));
      if (!['committed', 'deduplicated', 'stale'].includes(disposition)) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'controlPlane.recordCancellationResult',
          'returned an invalid disposition',
        );
      }
      if (disposition === 'stale') {
        this.fenceAttempt(item.context);
        continue;
      }
      const now = this.now();
      this.transact((state) => {
        const located = this.locateAttempt(state, item.context);
        if (!located || located.attempt.phase !== 'cancellation_pending') return false;
        located.attempt = this.replaceAttempt(located.unit, located.attempt, {
          phase: 'retry_pending',
          timeout: { ...item.timeout, invalidationAcknowledged: true, cancellationResult: cancellation },
        });
        state.updatedAt = now;
        return true;
      });
    }

    const exhausted = this.getState().units.flatMap((unit) => {
      const attempt = unit.attempts.at(-1);
      const timeout = attempt?.timeout;
      const cancellationResult = timeout?.cancellationResult;
      return unit.status === 'active'
        && attempt?.phase === 'retry_pending'
        && timeout !== null
        && timeout !== undefined
        && cancellationResult !== null
        && cancellationResult !== undefined
        && (unit.retryCount === 1
          || (cancellationResult.status !== 'cancelled'
            && cancellationResult.status !== 'already_terminal'))
        ? [{ unit, attempt, timeout, cancellationResult }]
        : [];
    });
    for (const item of exhausted) {
      this.requireAdapter(
        item.attempt.handle.adapterId,
        `replaying cancellation operation ${item.timeout.cancellationOperationId}`,
        item.attempt.adapterIdentity,
      );
      assertReceiptFence(
        item.cancellationResult.fence,
        this.supervisorFence(leaseGeneration),
        true,
        'adapter.cancellationReplay',
      );
      const disposition = await this.fencedExternal(leaseGeneration, () =>
        this.controlPlane.recordRetryExhausted({
          operationId: retryExhaustedOperationId(item.attempt.context, item.timeout.deadlineAt),
          context: item.attempt.context,
          deadlineAt: item.timeout.deadlineAt,
          cancellationResult: item.cancellationResult,
          supervisorFence: this.supervisorFence(leaseGeneration),
        }));
      if (!['committed', 'deduplicated', 'stale'].includes(disposition)) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'controlPlane.recordRetryExhausted',
          'returned an invalid disposition',
        );
      }
      if (disposition === 'stale') {
        this.fenceAttempt(item.attempt.context);
        continue;
      }
      const now = this.now();
      this.transact((state) => {
        const located = this.locateAttempt(state, item.attempt.context);
        if (!located || located.attempt.phase !== 'retry_pending') return false;
        located.attempt = this.replaceAttempt(located.unit, located.attempt, { phase: 'invalidated' });
        located.unit = this.replaceUnit(state, located.unit, { status: 'stalled' });
        state.updatedAt = now;
        return true;
      });
    }

    const retryable = this.getState().units.flatMap((unit) => {
      if (unit.status !== 'active' || unit.retryCount !== 0) return [];
      const attempt = unit.attempts.at(-1);
      const timeout = attempt?.timeout;
      const cancellationResult = timeout?.cancellationResult;
      return attempt?.phase === 'retry_pending'
        && timeout !== null
        && timeout !== undefined
        && cancellationResult !== null
        && cancellationResult !== undefined
        && (cancellationResult.status === 'cancelled'
          || cancellationResult.status === 'already_terminal')
        ? [{ unit, attempt, timeout, cancellationResult }]
        : [];
    });
    for (const item of retryable) {
      const currentControlPlaneIdentity = this.controlPlane.getCompositionIdentity();
      const currentStartAdapterIdentity = validateRuntimeAdapterCompositionIdentity(
        currentControlPlaneIdentity.startAdapterIdentity,
        'runtimeSupervisor.controlPlane.startAdapterIdentity',
      );
      if (
        !sameRuntimeAdapterCompositionIdentity(
          currentStartAdapterIdentity,
          this.controlPlaneStartAdapterIdentity,
        )
        || !sameRuntimeAdapterCompositionIdentity(
          currentStartAdapterIdentity,
          item.attempt.adapterIdentity,
        )
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'runtimeSupervisor.controlPlane.startAdapterIdentity',
          'retry allocation authority changed from the persisted adapter composition',
        );
      }
      this.requireAdapter(
        item.attempt.handle.adapterId,
        `replaying cancellation operation ${item.timeout.cancellationOperationId}`,
        item.attempt.adapterIdentity,
      );
      assertReceiptFence(
        item.cancellationResult.fence,
        this.supervisorFence(leaseGeneration),
        true,
        'adapter.cancellationReplay',
      );
      const replacementValue = await this.fencedExternal(leaseGeneration, () =>
        this.controlPlane.requestRetryDispatch({
          operationId: item.timeout.retryOperationId,
          previousContext: item.attempt.context,
          deadlineAt: item.timeout.deadlineAt,
          retryCount: 1,
          supervisorFence: this.supervisorFence(leaseGeneration),
        }));
      const replacement = this.validateRetryDispatch(replacementValue, item.attempt);
      const now = this.now();
      this.transact((state) => {
        const unit = state.units.find((candidate) => assignmentKey(candidate) === assignmentKey(item.unit));
        if (!unit || unit.status !== 'active') return false;
        if (unit.retryCount === 1) {
          const existing = unit.attempts.at(-1);
          if (existing && sameJson(existing.context, replacement.context) && sameJson(existing.handle, replacement.handle)) return false;
          throw new CanonicalSchemaError('invalid_canonical', 'retryDispatch', 'retry identity is already bound to different payload');
        }
        const prior = unit.attempts.at(-1);
        if (!prior || prior.phase !== 'retry_pending' || prior.timeout?.retryOperationId !== item.timeout.retryOperationId) return false;
        this.replaceAttempt(unit, prior, { phase: 'invalidated' });
        const nextAttempt: RuntimeSupervisorAttemptRecord = {
          context: replacement.context,
          handle: replacement.handle,
          adapterIdentity: replacement.adapterIdentity,
          ...(prior.manualGeneration === undefined ? {} : { manualGeneration: prior.manualGeneration }),
          phase: 'active',
          lastHeartbeatAt: replacement.handle.startedAt,
          lastObservedAt: null,
          lastObservationSequence: 0,
          lastObservationHash: null,
          terminalResult: null,
          terminalOperationId: null,
          timeout: null,
        };
        this.replaceUnit(state, unit, { attempts: [...unit.attempts, nextAttempt], retryCount: 1 });
        state.updatedAt = now;
        return true;
      });
    }
  }

  private validateRetryDispatch(value: RuntimeRetryDispatch, previous: RuntimeSupervisorAttemptRecord): RuntimeRetryDispatch {
    const record = expectRecord(value, 'retryDispatch');
    expectExactKeys(record, ['context', 'handle', 'adapterIdentity'], [], 'retryDispatch');
    const context = validateDispatchContext(record.context, 'retryDispatch.context');
    const handle = validateAdapterDispatchHandle(record.handle, 'retryDispatch.handle');
    const adapterIdentity = validateRuntimeAdapterCompositionIdentity(
      record.adapterIdentity,
      'retryDispatch.adapterIdentity',
    );
    if (assignmentKey(context) !== assignmentKey(previous.context)
      || context.dispatchGeneration !== previous.context.dispatchGeneration + 1
      || context.dispatchId === previous.context.dispatchId) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'retryDispatch.context',
        'must return a fresh dispatch ID and the next generation for the same unit',
      );
    }
    assertRuntimeIdentity(handle, {
      adapterId: context.adapterCapability.adapterId,
      handleId: handle.handleId,
      goalId: context.goalId,
      taskId: context.taskId,
      unitId: context.unitId,
      dispatchId: context.dispatchId,
      dispatchGeneration: context.dispatchGeneration,
    }, 'retryDispatch');
    if (handle.repositoryId !== context.repositoryBinding.repositoryId || handle.worktreeId !== context.worktreeBinding.worktreeId) {
      throw new CanonicalSchemaError('invalid_canonical', 'retryDispatch.handle', 'must match dispatch repository and worktree');
    }
    if (
      !sameRuntimeAdapterCompositionIdentity(adapterIdentity, previous.adapterIdentity)
      || !sameRuntimeAdapterCompositionIdentity(adapterIdentity, this.controlPlaneStartAdapterIdentity)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'retryDispatch.adapterIdentity',
        'must preserve the exact persisted and control-plane adapter composition',
      );
    }
    return Object.freeze({ context, handle, adapterIdentity });
  }

  private async deliverEffects(leaseGeneration: number): Promise<void> {
    const queued = this.getState().effects.filter((effect) =>
      effect.status === 'queued'
      || (
        effect.status === 'acknowledgement_pending'
        && effect.acknowledgement?.status === 'queued'
      ));
    for (const record of queued) {
      const snapshot = this.getState();
      const unit = snapshot.units.find((candidate) => assignmentKey(candidate) === assignmentKey(record.effect));
      const attempt = unit?.attempts.find((candidate) =>
        candidate.context.dispatchId === record.effect.dispatchId
        && candidate.context.dispatchGeneration === record.effect.dispatchGeneration);
      if (!attempt) continue;
      const claim: RuntimeEffectClaim = {
        claimId: record.claimId,
        effect: record.effect,
        context: attempt.context,
        handle: attempt.handle,
      };
      const expectedClaimHash = createHash('sha256').update(JSON.stringify(claim)).digest('hex');
      let claimReceipt = record.claimReceipt;
      if (claimReceipt === null) {
        claimReceipt = validateEffectClaimReceipt(
          await this.fencedExternal(
            leaseGeneration,
            () => this.controlPlane.claimEffect(claim, this.supervisorFence(leaseGeneration)),
          ),
          'controlPlane.claimEffect',
        );
        if (claimReceipt.claimId !== claim.claimId || claimReceipt.claimHash !== expectedClaimHash) {
          throw new CanonicalSchemaError(
            'invalid_canonical',
            'controlPlane.claimEffect',
            'receipt does not identify the exact canonical claim',
          );
        }
        const receipt = claimReceipt;
        const now = this.now();
        this.transact((state) => {
          const current = state.effects.find((candidate) => effectKey(candidate.effect) === effectKey(record.effect));
          if (!current || current.status !== 'queued' || current.claimId !== record.claimId) return false;
          if (current.claimReceipt !== null) {
            if (!sameJson(current.claimReceipt, receipt)) {
              throw new CanonicalSchemaError('invalid_canonical', 'effect.claimReceipt', 'changed during durable claim');
            }
            return false;
          }
          this.replaceEffect(state, current, { claimReceipt: receipt });
          state.updatedAt = now;
          return true;
        });
      } else if (claimReceipt.claimId !== claim.claimId || claimReceipt.claimHash !== expectedClaimHash) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'effect.claimReceipt',
          'does not identify the exact canonical claim',
        );
      }

      const adapter = this.requireAdapter(
        attempt.handle.adapterId,
        `delivering effect operation ${record.acknowledgementOperationId}`,
        attempt.adapterIdentity,
      );
      const currentFence = this.supervisorFence(leaseGeneration);
      const expectedRequestHash = canonicalRequestHash({
        handle: attempt.handle,
        effect: record.effect,
      });
      const storedQueuedAcknowledgement = record.status === 'acknowledgement_pending'
        && record.acknowledgement?.status === 'queued'
        ? record.acknowledgement
        : null;
      const effectStartedAt = this.now();
      let recovered = true;
      let acknowledgement = await this.fencedExternal(
        leaseGeneration,
        () => adapter.lookupEffectReceipt(record.acknowledgementOperationId, currentFence),
      );
      if (acknowledgement === undefined) {
        if (storedQueuedAcknowledgement !== null) {
          throw new CanonicalSchemaError(
            'invalid_canonical',
            'adapter.lookupEffectReceipt',
            'durable queued effect receipt is missing',
          );
        }
        const before = await this.verifyExactGeneration(attempt.context, leaseGeneration, true);
        if (before !== 'active') {
          const rejected = validateRuntimeEffectAcknowledgement({
            adapterId: attempt.handle.adapterId,
            handleId: attempt.handle.handleId,
            goalId: attempt.handle.goalId,
            taskId: attempt.handle.taskId,
            unitId: attempt.handle.unitId,
            dispatchId: attempt.handle.dispatchId,
            dispatchGeneration: attempt.handle.dispatchGeneration,
            operationKey: record.acknowledgementOperationId,
            requestHash: expectedRequestHash,
            fence: currentFence,
            effectId: record.effect.effectId,
            status: 'rejected',
            acknowledgedAt: this.now(),
            reason: `dispatch generation is ${before}`,
          });
          this.transact((state) => {
            const current = state.effects.find((candidate) =>
              effectKey(candidate.effect) === effectKey(record.effect));
            if (!current || current.status !== 'queued' || current.claimId !== record.claimId) {
              return false;
            }
            this.replaceEffect(state, current, {
              status: 'acknowledgement_pending',
              acknowledgement: rejected,
            });
            state.updatedAt = rejected.acknowledgedAt;
            return true;
          });
          continue;
        }
        recovered = false;
        try {
          acknowledgement = await this.fencedExternal(
            leaseGeneration,
            () => adapter.applyEffect(
              record.acknowledgementOperationId,
              attempt.handle,
              record.effect,
              currentFence,
            ),
          );
        } catch (error) {
          if (!(error instanceof RuntimeAdapterError) || error.code !== 'stale_generation') throw error;
          this.assertLease(leaseGeneration);
          this.fenceAttempt(attempt.context);
          continue;
        }
      }
      acknowledgement = validateRuntimeEffectAcknowledgement(
        acknowledgement,
        recovered ? 'adapter.lookupEffectReceipt' : 'adapter.applyEffect',
      );
      const effectFinishedAt = this.now();
      if (
        !recovered
        && (
          Date.parse(acknowledgement.acknowledgedAt) < Date.parse(effectStartedAt)
          || Date.parse(acknowledgement.acknowledgedAt) > Date.parse(effectFinishedAt)
        )
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'adapter.applyEffect.acknowledgedAt',
          'must be causally bounded by the local effect call',
        );
      }
      assertRuntimeIdentity(attempt.handle, acknowledgement, 'adapter.effectReceipt');
      if (
        acknowledgement.effectId !== record.effect.effectId
        || acknowledgement.operationKey !== record.acknowledgementOperationId
        || acknowledgement.requestHash !== expectedRequestHash
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'adapter.effectReceipt',
          'receipt must bind the exact operation, request hash, effect, full handle, and adapter authority',
        );
      }
      assertReceiptFence(
        acknowledgement.fence,
        currentFence,
        recovered,
        'adapter.effectReceipt',
        storedQueuedAcknowledgement?.fence ?? null,
      );
      if (storedQueuedAcknowledgement !== null) {
        if (
          storedQueuedAcknowledgement.operationKey !== acknowledgement.operationKey
          || storedQueuedAcknowledgement.requestHash !== acknowledgement.requestHash
          || storedQueuedAcknowledgement.effectId !== acknowledgement.effectId
          || !sameFence(storedQueuedAcknowledgement.fence, acknowledgement.fence)
          || Date.parse(acknowledgement.acknowledgedAt) < Date.parse(storedQueuedAcknowledgement.acknowledgedAt)
          || (
            acknowledgement.status === 'queued'
            && !sameJson(storedQueuedAcknowledgement, acknowledgement)
          )
          || (
            acknowledgement.status !== 'queued'
            && acknowledgement.status !== 'applied'
          )
        ) {
          throw new CanonicalSchemaError(
            'invalid_canonical',
            'adapter.lookupEffectReceipt',
            'durable queued effect receipt changed identity or made an invalid transition',
          );
        }
      }
      const now = this.now();
      const exactReceipt = claimReceipt;
      this.transact((state) => {
        const current = state.effects.find((candidate) => effectKey(candidate.effect) === effectKey(record.effect));
        if (
          !current
          || current.claimId !== record.claimId
          || (
            current.status !== 'queued'
            && !(
              current.status === 'acknowledgement_pending'
              && current.acknowledgement?.status === 'queued'
            )
          )
        ) return false;
        if (!sameJson(current.claimReceipt, exactReceipt)) {
          throw new CanonicalSchemaError('invalid_canonical', 'effect.claimReceipt', 'changed during effect delivery');
        }
        if (
          current.status === 'acknowledgement_pending'
          && sameJson(current.acknowledgement, acknowledgement)
        ) return false;
        this.replaceEffect(state, current, { status: 'acknowledgement_pending', acknowledgement });
        state.updatedAt = now;
        return true;
      });
    }

    const pending = this.getState().effects.filter((effect) =>
      effect.status === 'acknowledgement_pending'
      && effect.acknowledgement?.status !== 'queued');
    for (const record of pending) {
      const unit = this.getState().units.find((candidate) =>
        assignmentKey(candidate) === assignmentKey(record.effect));
      const attempt = unit?.attempts.find((candidate) =>
        candidate.context.dispatchId === record.effect.dispatchId
        && candidate.context.dispatchGeneration === record.effect.dispatchGeneration);
      if (!attempt) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'effect.acknowledgement',
          'does not retain its exact supervisor attempt lineage',
        );
      }
      this.requireAdapter(
        attempt.handle.adapterId,
        `replaying effect operation ${record.acknowledgementOperationId}`,
        attempt.adapterIdentity,
      );
      const acknowledgement = validateRuntimeEffectAcknowledgement(
        record.acknowledgement,
        'effect.acknowledgement',
      );
      assertRuntimeIdentity(attempt.handle, acknowledgement, 'effect.acknowledgement');
      if (
        acknowledgement.operationKey !== record.acknowledgementOperationId
        || acknowledgement.effectId !== record.effect.effectId
        || acknowledgement.requestHash !== canonicalRequestHash({
          handle: attempt.handle,
          effect: record.effect,
        })
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'effect.acknowledgement',
          'does not bind the exact operation, request, effect, and full handle',
        );
      }
      assertReceiptFence(
        acknowledgement.fence,
        this.supervisorFence(leaseGeneration),
        true,
        'effect.acknowledgement',
      );
      const disposition = await this.fencedExternal(leaseGeneration, () => this.controlPlane.acknowledgeEffect({
        operationId: record.acknowledgementOperationId,
        claimReceipt: record.claimReceipt!,
        effect: record.effect,
        acknowledgement: record.acknowledgement!,
        supervisorFence: this.supervisorFence(leaseGeneration),
      }));
      if (disposition !== 'committed' && disposition !== 'deduplicated') {
        throw new CanonicalSchemaError('invalid_canonical', 'controlPlane.acknowledgeEffect', 'returned an invalid disposition');
      }
      const now = this.now();
      this.transact((state) => {
        const current = state.effects.find((candidate) => effectKey(candidate.effect) === effectKey(record.effect));
        if (!current || current.status !== 'acknowledgement_pending' || current.claimId !== record.claimId) return false;
        if (
          !sameJson(current.claimReceipt, record.claimReceipt)
          || !sameJson(current.acknowledgement, record.acknowledgement)
        ) {
          throw new CanonicalSchemaError(
            'invalid_canonical',
            'effect.acknowledgement',
            'claim receipt or acknowledgement changed during control-plane finalization',
          );
        }
        this.replaceEffect(state, current, { status: record.acknowledgement!.status });
        state.updatedAt = now;
        return true;
      });
    }
  }

  private async recomputeGoals(leaseGeneration: number): Promise<void> {
    const state = this.getState();
    const goals = [...new Set(state.units.map((unit) => unit.goalId))].sort();
    for (const goalId of goals) {
      const fingerprint = createHash('sha256')
        .update(JSON.stringify({
          units: state.units.filter((unit) => unit.goalId === goalId),
          effects: state.effects.filter((record) => record.effect.goalId === goalId),
        }))
        .digest('hex');
      const disposition = await this.fencedExternal(leaseGeneration, () => this.controlPlane.recomputeDagReadiness(
        goalId,
        operationId('runtime-recompute-dag', [goalId, fingerprint]),
        this.supervisorFence(leaseGeneration),
      ));
      if (!['committed', 'deduplicated', 'unchanged'].includes(disposition)) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'controlPlane.recomputeDagReadiness',
          'returned an invalid disposition',
        );
      }
    }
  }

  private converge(): RuntimeSupervisorState {
    const now = this.now();
    return this.transact((state) => {
      if (state.updatedAt === now) return false;
      state.updatedAt = now;
      return true;
    });
  }

  private adapterFor(adapterId: string): RuntimeAdapter | undefined {
    const adapter = this.adapters.get(adapterId);
    if (adapter && adapter.adapterId !== adapterId) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'runtimeAdapterRegistry',
        `registry key ${adapterId} returned adapter ${adapter.adapterId}`,
      );
    }
    return adapter;
  }

  private requireAdapter(
    adapterId: string,
    operation: string,
    expectedIdentityValue: RuntimeAdapterCompositionIdentity,
  ): RuntimeAdapter {
    const expectedIdentity = validateRuntimeAdapterCompositionIdentity(
      expectedIdentityValue,
      `runtimeAdapter.${adapterId}.expectedCompositionIdentity`,
    );
    const adapter = this.adapterFor(adapterId);
    if (adapter === undefined) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        `runtime adapter ${adapterId} is not registered while ${operation}`,
      );
    }
    const identityValue = (
      adapter as RuntimeAdapter & {
        getCompositionIdentity?: () => unknown;
      }
    ).getCompositionIdentity?.();
    const identity = validateRuntimeAdapterCompositionIdentity(
      identityValue,
      `runtimeAdapter.${adapterId}.compositionIdentity`,
    );
    if (
      identity.adapterId !== adapterId
      || !sameJson(identity, expectedIdentity)
    ) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        `runtime adapter ${adapterId} durable authority or store path changed while ${operation}`,
      );
    }
    return adapter;
  }

  private projectCanonicalRegistration(registrationValue: RuntimeCanonicalDispatch, verifyExistingAdapter = true): void {
    const context = validateDispatchContext(registrationValue.context, 'canonicalRegistration.context');
    const handle = validateAdapterDispatchHandle(registrationValue.handle, 'canonicalRegistration.handle');
    const adapterIdentity = validateRuntimeAdapterCompositionIdentity(
      registrationValue.adapterIdentity,
      'canonicalRegistration.adapterIdentity',
    );
    const heartbeatIntervalMs = boundedPositiveInteger(
      registrationValue.heartbeatIntervalMs,
      'canonicalRegistration.heartbeatIntervalMs',
      MAX_RUNTIME_HEARTBEAT_INTERVAL_MS,
    );
    const timeoutOverrideMs = registrationValue.timeoutOverrideMs == null
      ? null
      : boundedPositiveInteger(
          registrationValue.timeoutOverrideMs,
          'canonicalRegistration.timeoutOverrideMs',
          MAX_RUNTIME_TIMEOUT_MS,
        );
    const rootDispatchId = expectString(registrationValue.rootDispatchId, 'canonicalRegistration.rootDispatchId');
    const manualGeneration = registrationValue.manualGeneration === undefined ? 0
      : expectSafeInteger(registrationValue.manualGeneration, 'canonicalRegistration.manualGeneration', 1);
    if (registrationValue.retryOrdinal !== 0 && registrationValue.retryOrdinal !== 1) {
      throw new CanonicalSchemaError('invalid_canonical', 'canonicalRegistration.retryOrdinal', 'expected 0 or 1');
    }
    assertRuntimeIdentity(handle, {
      adapterId: context.adapterCapability.adapterId,
      handleId: handle.handleId,
      goalId: context.goalId,
      taskId: context.taskId,
      unitId: context.unitId,
      dispatchId: context.dispatchId,
      dispatchGeneration: context.dispatchGeneration,
    }, 'canonicalRegistration');
    if (!verifyExistingAdapter) {
      const unit = this.getState().units.find((candidate) => assignmentKey(candidate) === assignmentKey(context));
      const existing = unit?.attempts.find((attempt) => attemptKey(attempt.context) === attemptKey(context));
      if (unit && existing) {
        if (!sameJson(existing.context, context) || !sameJson(existing.handle, handle) || !sameJson(existing.adapterIdentity, adapterIdentity)
          || (existing.manualGeneration ?? 0) !== manualGeneration || unit.heartbeatIntervalMs !== heartbeatIntervalMs
          || unit.timeoutOverrideMs !== timeoutOverrideMs || unit.attempts[0]!.context.dispatchId !== rootDispatchId
          || context.dispatchGeneration !== unit.attempts[0]!.context.dispatchGeneration + manualGeneration + registrationValue.retryOrdinal) {
          throw new CanonicalSchemaError('invalid_canonical', 'canonicalRegistration', 'existing dispatch registration changed');
        }
        if (registrationValue.recovery) this.applyCanonicalRecovery(context, registrationValue.recovery);
        return;
      }
    }
    this.requireAdapter(handle.adapterId, `projecting canonical dispatch generation ${attemptKey(context)}`, adapterIdentity);
    if (registrationValue.retryOrdinal === 0 && manualGeneration === 0) {
      if (rootDispatchId !== context.dispatchId) {
        throw new CanonicalSchemaError('invalid_canonical', 'canonicalRegistration.rootDispatchId', 'ordinal zero must be the root dispatch');
      }
      this.registerDispatchLocal({
        context,
        handle,
        adapterIdentity,
        heartbeatIntervalMs,
        timeoutOverrideMs,
      });
      if (registrationValue.recovery) this.applyCanonicalRecovery(context, registrationValue.recovery);
      return;
    }
    const now = this.now();
    this.transact((state) => {
      const unit = state.units.find((candidate) => assignmentKey(candidate) === assignmentKey(context));
      if (!unit || unit.attempts[0]?.context.dispatchId !== rootDispatchId
        || context.dispatchGeneration !== unit.attempts[0].context.dispatchGeneration + manualGeneration + registrationValue.retryOrdinal) {
        throw new CanonicalSchemaError('invalid_canonical', 'canonicalRegistration', 'retry root registration is unavailable');
      }
      const existing = unit.attempts.find((attempt) => attemptKey(attempt.context) === attemptKey(context));
      if (existing) {
        if (sameJson(existing.context, context) && sameJson(existing.handle, handle) && sameJson(existing.adapterIdentity, adapterIdentity)
          && (existing.manualGeneration ?? 0) === manualGeneration
          && unit.heartbeatIntervalMs === heartbeatIntervalMs && unit.timeoutOverrideMs === timeoutOverrideMs) return false;
        throw new CanonicalSchemaError('invalid_canonical', 'canonicalRegistration.handle', 'changed for an existing dispatch generation');
      }
      const prior = unit.attempts.at(-1)!;
      const manualStep = manualGeneration === (prior.manualGeneration ?? 0) + 1 && registrationValue.retryOrdinal === unit.retryCount;
      const automaticStep = manualGeneration === (prior.manualGeneration ?? 0) && unit.retryCount === 0 && registrationValue.retryOrdinal === 1;
      if (context.dispatchGeneration !== prior.context.dispatchGeneration + 1 || (!manualStep && !automaticStep)) {
        throw new CanonicalSchemaError('invalid_canonical', 'canonicalRegistration', 'retry-of-retry, manual budget resets, and generation gaps are forbidden');
      }
      if (!sameJson(unit.attempts[0]!.adapterIdentity, adapterIdentity)
        || unit.heartbeatIntervalMs !== heartbeatIntervalMs || unit.timeoutOverrideMs !== timeoutOverrideMs) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'canonicalRegistration.adapterIdentity',
          'retry must preserve the root adapter composition identity',
        );
      }
      if (prior.phase === 'retry_pending') this.replaceAttempt(unit, prior, { phase: 'invalidated' });
      else if (!['invalidated', 'fenced', 'terminal'].includes(prior.phase)) {
        this.replaceAttempt(unit, prior, { phase: 'fenced', timeout: null, terminalResult: null, terminalOperationId: null });
      }
      const attempt: RuntimeSupervisorAttemptRecord = {
        context,
        handle,
        adapterIdentity,
        ...(manualGeneration === 0 ? {} : { manualGeneration }),
        phase: 'active',
        lastHeartbeatAt: handle.startedAt,
        lastObservedAt: null,
        lastObservationSequence: 0,
        lastObservationHash: null,
        terminalResult: null,
        terminalOperationId: null,
        timeout: null,
      };
      this.replaceUnit(state, unit, {
        heartbeatIntervalMs,
        timeoutOverrideMs,
        retryCount: registrationValue.retryOrdinal,
        status: 'active',
        attempts: [...unit.attempts, attempt],
      });
      state.updatedAt = now;
      return true;
    });
    if (registrationValue.recovery) this.applyCanonicalRecovery(context, registrationValue.recovery);
  }

  private applyCanonicalRecovery(
    context: DispatchContext,
    recovery: NonNullable<RuntimeCanonicalDispatch['recovery']>,
  ): void {
    const lastHeartbeatAt = expectIsoTimestamp(
      recovery.lastHeartbeatAt,
      'canonicalRegistration.recovery.lastHeartbeatAt',
    );
    const deadlineAt = expectIsoTimestamp(recovery.deadlineAt, 'canonicalRegistration.recovery.deadlineAt');
    const cancellationResult = recovery.cancellationResult === null
      ? null
      : validateRuntimeCancellationResult(
          recovery.cancellationResult,
          'canonicalRegistration.recovery.cancellationResult',
        );
    const now = this.now();
    this.transact((state) => {
      const located = this.locateAttempt(state, context);
      if (!located || located.attempt.phase !== 'active') return false;
      const timeout: RuntimeSupervisorTimeoutRecord = {
        deadlineAt,
        invalidationOperationId: runtimeTimeoutOperationId(context, deadlineAt),
        invalidationAcknowledged: true,
        cancellationOperationId: cancellationOperationId(context, deadlineAt),
        cancellationResult,
        retryOperationId: retryOperationId(context, deadlineAt),
      };
      located.attempt = this.replaceAttempt(located.unit, located.attempt, {
        phase: cancellationResult === null ? 'cancellation_pending' : 'retry_pending',
        lastHeartbeatAt,
        timeout,
      });
      state.updatedAt = now;
      return true;
    });
  }
  private fenceAttempt(context: DispatchContext): void {
    const now = this.now();
    this.transact((state) => {
      const located = this.locateAttempt(state, context);
      if (
        !located
        || located.unit.status !== 'active'
        || located.attempt.phase === 'fenced'
      ) return false;
      located.attempt = this.replaceAttempt(located.unit, located.attempt, {
        phase: 'fenced',
        terminalResult: null,
        terminalOperationId: null,
        timeout: null,
      });
      located.unit = this.replaceUnit(state, located.unit, { status: 'stalled' });
      state.updatedAt = now;
      return true;
    });
  }

  private async verifyExactGeneration(
    context: DispatchContext,
    leaseGeneration: number,
    requireActive: boolean,
  ): Promise<'active' | 'invalidated' | 'terminal' | 'stale'> {
    const disposition = await this.fencedExternal(
      leaseGeneration,
      () => this.controlPlane.verifyDispatchGeneration(
        context,
        operationId(
          'runtime-verify-generation',
          [attemptKey(context), requireActive ? 'active' : 'exact'],
        ),
        this.supervisorFence(leaseGeneration),
      ),
    );
    if (!['active', 'invalidated', 'terminal', 'stale'].includes(disposition)) {
      throw new CanonicalSchemaError('invalid_canonical', 'controlPlane.verifyDispatchGeneration', 'returned an invalid disposition');
    }
    return disposition;
  }

  private locateAttempt(state: MutableState, context: DispatchContext): {
    unit: RuntimeSupervisorUnitRecord;
    attempt: RuntimeSupervisorAttemptRecord;
  } | undefined {
    const unit = state.units.find((candidate) => assignmentKey(candidate) === assignmentKey(context));
    const attempt = unit?.attempts.find((candidate) => attemptKey(candidate.context) === attemptKey(context));
    return unit && attempt ? { unit, attempt } : undefined;
  }

  private replaceAttempt(
    unit: RuntimeSupervisorUnitRecord,
    attempt: RuntimeSupervisorAttemptRecord,
    changes: Partial<RuntimeSupervisorAttemptRecord>,
  ): RuntimeSupervisorAttemptRecord {
    const replacement = { ...attempt, ...changes };
    const attempts = unit.attempts.map((candidate) => candidate === attempt ? replacement : candidate);
    (unit as { attempts: readonly RuntimeSupervisorAttemptRecord[] }).attempts = attempts;
    return replacement;
  }

  private replaceUnit(
    state: MutableState,
    unit: RuntimeSupervisorUnitRecord,
    changes: Partial<RuntimeSupervisorUnitRecord>,
  ): RuntimeSupervisorUnitRecord {
    const replacement = { ...unit, ...changes };
    const index = state.units.indexOf(unit);
    if (index >= 0) state.units[index] = replacement;
    return replacement;
  }

  private replaceEffect(
    state: MutableState,
    record: RuntimeSupervisorEffectRecord,
    changes: Partial<RuntimeSupervisorEffectRecord>,
  ): RuntimeSupervisorEffectRecord {
    const replacement = { ...record, ...changes };
    const index = state.effects.indexOf(record);
    if (index >= 0) state.effects[index] = replacement;
    return replacement;
  }

  private transact(mutator: (state: MutableState) => boolean): RuntimeSupervisorState {
    const temporaryLease = this.activeLeaseGeneration === null;
    const generation = temporaryLease ? this.acquireLease() : this.activeLeaseGeneration!;
    try {
      this.assertLease(generation);
      return withCanonicalStoreLock(this.lockFile, () => {
        const current = this.readState();
        const mutable: MutableState = {
          schemaVersion: RUNTIME_SUPERVISOR_SCHEMA_VERSION,
          kind: 'runtime_supervisor_state',
          revision: current.revision,
          updatedAt: current.updatedAt,
          units: current.units.map((unit) => ({ ...unit, attempts: unit.attempts.map((attempt) => ({ ...attempt })) })),
          effects: current.effects.map((effect) => ({ ...effect })),
        };
        if (!mutator(mutable)) return current;
        mutable.revision = current.revision + 1;
        const validated = validateRuntimeSupervisorState(mutable, this.stateFile);
        writeCanonicalJsonFileAtomic(this.stateFile, validated, validateRuntimeSupervisorState);
        this.assertLease(generation);
        return validated;
      }, this.lockTimeoutMs);
    } finally {
      if (temporaryLease) this.releaseLease(generation);
    }
  }

  private readState(): RuntimeSupervisorState {
    if (!fs.existsSync(this.stateFile)) return makeInitialState(this.now());
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    } catch (error) {
      throw new CanonicalSchemaError('invalid_canonical', this.stateFile, `cannot read canonical supervisor state: ${String(error)}`);
    }
    return validateRuntimeSupervisorState(parsed, this.stateFile);
  }

  private now(): string {
    return expectIsoTimestamp(this.clock.now(), 'runtimeSupervisor.clock.now()');
  }

  private supervisorFence(generation: number): SupervisorFence {
    const receipt = this.activeLeaseReceipt;
    if (receipt === null || receipt.fence.generation !== generation) {
      throw new RuntimeSupervisorLeaseError(
        'lease_displaced',
        `Supervisor lease generation ${generation} has no canonical receipt`,
      );
    }
    return receipt.fence;
  }
  private async runFencedCycle<T>(action: (leaseGeneration: number) => Promise<T>): Promise<T> {
    const generation = this.acquireLease();
    let renewalError: unknown = null;
    const renewal = setInterval(() => {
      try {
        this.renewLease(generation);
      } catch (error) {
        renewalError = error;
      }
    }, Math.max(1_000, Math.floor(this.leaseDurationMs / 3)));
    renewal.unref();
    let outcome: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      const value = await action(generation);
      if (renewalError) throw renewalError;
      this.renewLease(generation);
      outcome = { ok: true, value };
    } catch (error) {
      outcome = { ok: false, error };
    }
    clearInterval(renewal);
    try {
      this.releaseLease(generation);
    } catch (releaseError) {
      if (!outcome.ok) {
        const combined = new AggregateError([outcome.error, releaseError],
          'Supervisor cycle and lease release failed', { cause: outcome.error });
        if (outcome.error instanceof RuntimeSupervisorLeaseError) {
          throw new RuntimeSupervisorLeaseError(outcome.error.code, outcome.error.message, { cause: combined });
        }
        throw combined;
      }
      throw releaseError;
    }
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }

  private async fencedExternal<T>(
    leaseGeneration: number,
    action: () => Promise<T> | T,
  ): Promise<T> {
    this.renewLease(leaseGeneration);
    const pending = Promise.resolve().then(action);
    let watcher: NodeJS.Timeout | undefined;
    const displaced = new Promise<never>((_resolve, reject) => {
      watcher = setInterval(() => {
        try {
          this.assertLease(leaseGeneration);
        } catch (error) {
          if (watcher) clearInterval(watcher);
          reject(error);
        }
      }, 5);
      watcher.unref();
    });
    try {
      const result = await Promise.race([pending, displaced]);
      this.renewLease(leaseGeneration);
      return result;
    } finally {
      if (watcher) clearInterval(watcher);
      void pending.catch(() => undefined);
    }
  }

  private acquireLease(): number {
    // Preserve the authority's typed contention; malformed state and other
    // acquisition failures must not be relabelled as a retryable busy lease.
    const receipt = this.controlPlane.acquireSupervisorLease({
      ownerToken: this.ownerToken,
      leaseDurationMs: this.leaseDurationMs,
    });
    if (
      receipt.authorityId !== this.compositionIdentity.authorityId
      || receipt.fence.ownerToken !== this.ownerToken
    ) {
      throw new RuntimeSupervisorLeaseError('lease_displaced', 'Canonical control plane issued a foreign lease receipt');
    }
    this.activeLeaseReceipt = receipt;
    this.activeLeaseGeneration = receipt.fence.generation;
    return receipt.fence.generation;
  }

  private assertLease(generation: number): void {
    const receipt = this.activeLeaseReceipt;
    if (receipt === null || receipt.fence.generation !== generation) {
      throw new RuntimeSupervisorLeaseError('lease_displaced', `Supervisor lease generation ${generation} was displaced`);
    }
    try {
      const fence = this.controlPlane.verifySupervisorLease(receipt);
      if (!sameJson(fence, receipt.fence)) throw new Error('verified fence changed');
    } catch (error) {
      throw new RuntimeSupervisorLeaseError(
        'lease_displaced',
        `Supervisor lease generation ${generation} was displaced: ${String(error)}`,
      );
    }
  }

  private renewLease(generation: number): void {
    const receipt = this.activeLeaseReceipt;
    if (receipt === null || receipt.fence.generation !== generation) {
      throw new RuntimeSupervisorLeaseError('lease_displaced', `Supervisor lease generation ${generation} was displaced`);
    }
    try {
      const renewed = this.controlPlane.renewSupervisorLease(receipt, this.leaseDurationMs);
      if (
        renewed.receiptId !== receipt.receiptId
        || !sameJson(renewed.fence, receipt.fence)
        || renewed.authorityId !== receipt.authorityId
      ) {
        throw new Error('canonical lease identity changed during renewal');
      }
      this.activeLeaseReceipt = renewed;
    } catch (error) {
      throw new RuntimeSupervisorLeaseError(
        'lease_displaced',
        `Supervisor lease generation ${generation} was displaced: ${String(error)}`,
      );
    }
  }

  private releaseLease(generation: number): void {
    const receipt = this.activeLeaseReceipt;
    try {
      if (receipt !== null && receipt.fence.generation === generation) {
        this.controlPlane.releaseSupervisorLease(receipt);
      }
    } finally {
      if (this.activeLeaseGeneration === generation) {
        this.activeLeaseGeneration = null;
        this.activeLeaseReceipt = null;
      }
    }
  }

  private assertControlPlane(value: RuntimeSupervisorControlPlane): void {
    const methods = [
      'getCompositionIdentity',
      'acquireSupervisorLease',
      'renewSupervisorLease',
      'verifySupervisorLease',
      'releaseSupervisorLease',
      'enumerateActiveDispatches',
      'enumerateClaimableEffects',
      'recoverGoal',
      'verifyActiveDispatch',
      'verifyDispatchGeneration',
      'invalidateDispatch',
      'recordCancellationResult',
      'requestRetryDispatch',
      'recordRetryExhausted',
      'recordTerminalResult',
      'claimEffect',
      'acknowledgeEffect',
      'recomputeDagReadiness',
    ] as const;
    if (!value || methods.some((method) => typeof value[method] !== 'function')) {
      throw new CanonicalSchemaError('invalid_canonical', 'runtimeSupervisorOptions.controlPlane', 'is incomplete');
    }
  }
}
