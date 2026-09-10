import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  type AdapterDispatchHandle,
  type RuntimeAdapter,
  type RuntimeAdapterCompositionIdentity,
  type RuntimeAdapterStartAuthority,
  type RuntimeStartAbsenceProof,
  type RuntimeStartReceipt,
  type RuntimeStartRequest,
  type SupervisorFence,
  type RuntimeCancellationResult,
  type RuntimeEffect,
  type RuntimeEffectAcknowledgement,
  type RuntimeTerminalResult,
  assertRuntimeIdentity,
  sameRuntimeAdapterCompositionIdentity,
  validateAdapterDispatchHandle,
  validateRuntimeAdapterCompositionIdentity,
  validateRuntimeStartInspection,
  validateRuntimeStartReceipt,
  validateRuntimeCancellationResult,
  validateRuntimeEffect,
  validateRuntimeEffectAcknowledgement,
  validateRuntimeTerminalResult,
} from '../runtime/adapter.js';
import {
  type ActorContext,
  type ControlPlaneOperation,
  type JsonValue,
  CanonicalSchemaError,
  expectExactKeys,
  expectIsoTimestamp,
  expectRecord,
  expectSafeInteger,
  expectString,
  validateActorContext,
  withCanonicalStoreLock,
  writeCanonicalJsonFileAtomic,
} from '../state/control-plane-schema.js';
import {
  type DispatchAttemptRecord,
  listDispatchAttemptRecords,
  readDispatchAttemptRecord,
} from '../state/dispatch-attempts.js';
import {
  type GoalRecord,
  readGoalRecord,
  validateGoalRecord,
} from '../state/goals.js';
import {
  MutationCoordinator,
  MutationCoordinatorError,
  type MutationCommittedOperationReceipt,
  type MutationOutcome,
  type MutationPlanner,
  mutationOperationReference,
} from '../state/mutation-coordinator.js';
import type { ZigrixPaths } from '../state/paths.js';
import { readGoalControl } from '../state/goal-controls.js';
import { readCanonicalTaskPlan } from '../state/task-plans.js';
import { createRuntimeEvidenceResolver, type RuntimeEvidenceResolver } from '../runtime/evidence-manifest.js';
import {
  buildDispatchAttemptChildWrite,
  type DispatchContext,
  validateDispatchContext,
} from './dispatch.js';
import {
  runtimeSupervisorDeadline,
  RuntimeSupervisorLeaseError,
  validateRuntimeSupervisorLeaseReceipt,
  type RuntimeCanonicalDispatch,
  type RuntimeEffectClaim,
  type RuntimeEffectClaimReceipt,
  type RuntimeRetryDispatch,
  type RuntimeSupervisorControlPlane,
  type RuntimeSupervisorLeaseReceipt,
  type RuntimeTerminalDisposition,
} from './supervisor.js';

export type RuntimeControlPlaneCapabilityRequest = Readonly<{
  operationId: string;
  goalId: string;
  allowedOperation: ControlPlaneOperation;
  expectedGoalRevision: number;
}>;

export interface RuntimeControlPlaneCapabilityProvider {
  issue(request: RuntimeControlPlaneCapabilityRequest): ActorContext;
}


/** Return null when canonical readiness is already converged. */
export type RuntimeDagRecomputation = (
  goal: Readonly<GoalRecord>,
  operationId: string,
) => GoalRecord | null;
export type CanonicalInitialDispatchRequest = Readonly<{
  operationId: string;
  context: DispatchContext;
  ownerAgentId: string;
}>;

export type CanonicalRunningDispatchRequest = Readonly<{
  operationId: string;
  context: DispatchContext;
  handle: AdapterDispatchHandle;
  supervisorFence?: SupervisorFence;
}>;

export type CanonicalDispatchCommitDisposition = 'committed' | 'deduplicated';
export type CanonicalDispatchStartPhase = 'planned' | 'starting' | 'started' | 'registered';

export type CanonicalDispatchStartSaga = Readonly<{
  logicalOperationId: string;
  adapterOperationKey: string;
  adapterIdentity: RuntimeAdapterCompositionIdentity;
  phase: CanonicalDispatchStartPhase;
  context: DispatchContext;
  ownerAgentId: string;
  heartbeatIntervalMs: number;
  timeoutOverrideMs: number | null;
  rootDispatchId: string;
  retryOrdinal: 0 | 1;
  manualGeneration?: number;
  startAbsenceProof: RuntimeStartAbsenceProof | null;
  startReceipt: RuntimeStartReceipt | null;
  startSupervisorFence: SupervisorFence | null;
  handle: AdapterDispatchHandle | null;
  startInvokedAt: string | null;
  startReturnedAt: string | null;
}>;

export type CanonicalDispatchStartPlan = Readonly<{
  logicalOperationId: string;
  adapterIdentity: RuntimeAdapterCompositionIdentity;
  context: DispatchContext;
  ownerAgentId: string;
  heartbeatIntervalMs: number;
  timeoutOverrideMs: number | null;
  rootDispatchId: string;
  retryOrdinal: 0 | 1;
  manualGeneration?: number;
}>;

export type CanonicalManualControlRequest = Readonly<{
  operationId: string;
  kind: 'pause' | 'resume' | 'retry' | 'reassign_runtime';
  previousContext: DispatchContext;
  authorizationOperationId: string;
  supervisorFence: SupervisorFence;
  targetAgentId?: string;
}>;
export type CanonicalManualControlSaga = Readonly<{
  request: Omit<CanonicalManualControlRequest, 'supervisorFence'>;
  phase: 'planned' | 'cancelled' | 'paused' | 'registered';
  cancelledAt: string;
  cancellationFences: readonly SupervisorFence[];
  cancellationResult: RuntimeCancellationResult | null;
  successorContext: DispatchContext | null;
  startReceipt: RuntimeStartReceipt | null;
  manualGeneration: number;
  automaticRetryCount: 0 | 1;
  rootDispatchId: string;
}>;
type ManualCanonicalDispatch = RuntimeCanonicalDispatch & Readonly<{ manualGeneration?: number }>;

export type CanonicalRetryFactsReceipt = Readonly<{
  receiptId: string;
  authorityId: string;
  sourceRevision: number;
  completeFactsHash: string;
}>;

export type CanonicalRetryDispatchAuthority = Readonly<{
  getCompositionIdentity(): Readonly<{
    kind: 'canonical-retry-dispatch-authority';
    authorityId: string;
    baseDir: string;
    durableStorePath: string;
  }>;
  derive(input: Readonly<{
    operationId: string;
    goal: GoalRecord;
    previousContext: DispatchContext;
    dispatchId: string;
    dispatchGeneration: number;
  }>): Readonly<{
    context: DispatchContext;
    receipt: CanonicalRetryFactsReceipt;
  }>;
}>;



export type CanonicalRuntimeSupervisorControlPlaneOptions = Readonly<{
  paths: ZigrixPaths;
  mutationCoordinator: MutationCoordinator;
  capabilityProvider: RuntimeControlPlaneCapabilityProvider;
  clock: Readonly<{ now(): string }>;
  startAuthority: RuntimeAdapterStartAuthority;
  recomputeDag: RuntimeDagRecomputation;
  retryDispatchAuthority: CanonicalRetryDispatchAuthority;
  evidenceResolver?: RuntimeEvidenceResolver;
  manualReassignmentEligibility?: (input: Readonly<{
    goal: GoalRecord;
    context: DispatchContext;
    targetAgentId: string;
  }>) => void;
}>;
export type CanonicalRuntimeControlPlaneCompositionIdentity = Readonly<{
  kind: 'runtime-control-plane';
  authorityId: string;
  baseDir: string;
  projectionFile: string;
  projectionLockFile: string;
  supervisorStateFile: string;
  supervisorLockFile: string;
  supervisorLeaseFile: string;
  factsAuthorityId: string;
  factsStorePath: string;
  startAdapterIdentity: RuntimeAdapterCompositionIdentity;
}>;
type RuntimeControlProjection = {
  schemaVersion: 3;
  kind: 'runtime_control_projection';
  revision: number;
  supervisorFence: SupervisorFence | null;
  starts: Array<{ -readonly [K in keyof CanonicalDispatchStartSaga]: CanonicalDispatchStartSaga[K] }>;
  registrations: ManualCanonicalDispatch[];
  manualControls: CanonicalManualControlSaga[];
  effects: Array<{
    claim: RuntimeEffectClaim;
    authorizedAt: string | null;
    status: 'authorized' | 'claimed' | 'finalized';
    claimReceipt: RuntimeEffectClaimReceipt | null;
    acknowledgement: RuntimeEffectAcknowledgement | null;
    committedReceiptRef: Readonly<{
      goalId: string;
      operationId: string;
      receiptHash: string;
    }> | null;
  }>;
  actors: ActorContext[];
  cancellations: Array<{
    operationId: string;
    context: DispatchContext;
    result: RuntimeCancellationResult;
  }>;
};

function validateCanonicalDispatchStartSaga(
  value: unknown,
  location: string,
): CanonicalDispatchStartSaga {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'logicalOperationId',
      'adapterOperationKey',
      'adapterIdentity',
      'phase',
      'context',
      'ownerAgentId',
      'heartbeatIntervalMs',
      'timeoutOverrideMs',
      'rootDispatchId',
      'retryOrdinal',
      'startAbsenceProof',
      'startReceipt',
      'startSupervisorFence',
      'handle',
      'startInvokedAt',
      'startReturnedAt',
    ],
    ['manualGeneration'],
    location,
  );
  const phase = record.phase;
  if (phase !== 'planned' && phase !== 'starting' && phase !== 'started' && phase !== 'registered') {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.phase`, 'invalid durable start phase');
  }
  const context = validateDispatchContext(record.context, `${location}.context`);
  const adapterIdentity = validateRuntimeAdapterCompositionIdentity(
    record.adapterIdentity,
    `${location}.adapterIdentity`,
  );
  if (adapterIdentity.adapterId !== context.adapterCapability.adapterId) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.adapterIdentity`,
      'must bind the selected dispatch adapter',
    );
  }
  const heartbeatIntervalMs = expectSafeInteger(record.heartbeatIntervalMs, `${location}.heartbeatIntervalMs`, 1);
  const timeoutOverrideMs = record.timeoutOverrideMs === null
    ? null
    : expectSafeInteger(record.timeoutOverrideMs, `${location}.timeoutOverrideMs`, 1);
  runtimeSupervisorDeadline('2000-01-01T00:00:00.000Z', heartbeatIntervalMs, timeoutOverrideMs);
  const retryOrdinal = expectSafeInteger(record.retryOrdinal, `${location}.retryOrdinal`);
  if (retryOrdinal !== 0 && retryOrdinal !== 1) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.retryOrdinal`, 'expected 0 or 1');
  }
  const handle = record.handle === null
    ? null
    : validateAdapterDispatchHandle(record.handle, `${location}.handle`);
  const startReceipt = record.startReceipt === null
    ? null
    : validateRuntimeStartReceipt(record.startReceipt, `${location}.startReceipt`);
  const startSupervisorFence = record.startSupervisorFence === null
    ? null
    : validateSupervisorFence(record.startSupervisorFence, `${location}.startSupervisorFence`);
  const adapterOperationKey = expectString(record.adapterOperationKey, `${location}.adapterOperationKey`);
  const startAbsenceProof = record.startAbsenceProof === null
    ? null
    : (() => {
        if (startSupervisorFence === null) {
          throw new CanonicalSchemaError(
            'invalid_canonical',
            `${location}.startAbsenceProof`,
            'requires its exact current supervisor fence',
          );
        }
        const inspection = validateRuntimeStartInspection(
          record.startAbsenceProof,
          {
            operationKey: adapterOperationKey,
            adapterIdentity,
            currentFence: startSupervisorFence,
          },
          `${location}.startAbsenceProof`,
        );
        if (inspection.kind !== 'runtime-start-absence-proof') {
          throw new CanonicalSchemaError(
            'invalid_canonical',
            `${location}.startAbsenceProof`,
            'expected an exact no-start proof',
          );
        }
        return inspection;
      })();
  const startInvokedAt = record.startInvokedAt === null
    ? null
    : expectIsoTimestamp(record.startInvokedAt, `${location}.startInvokedAt`);
  const startReturnedAt = record.startReturnedAt === null
    ? null
    : expectIsoTimestamp(record.startReturnedAt, `${location}.startReturnedAt`);
  if (
    phase === 'planned'
    && (
      startAbsenceProof !== null
      || startReceipt !== null
      || startSupervisorFence !== null
      || handle !== null
      || startInvokedAt !== null
      || startReturnedAt !== null
    )
  ) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'planned start cannot contain claim, proof, invocation, or result data');
  }
  if (
    phase === 'starting'
    && (
      startReceipt !== null
      || handle !== null
      || startSupervisorFence === null
      || startInvokedAt === null
      || startReturnedAt !== null
    )
  ) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'starting phase requires its current durable supervisor claim');
  }
  if (
    (phase === 'started' || phase === 'registered')
    && (
      startAbsenceProof === null
      || startReceipt === null
      || startSupervisorFence === null
      || handle === null
      || startInvokedAt === null
      || startReturnedAt === null
    )
  ) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'started phases require the exact durable absence proof and adapter receipt');
  }
  if (
    startAbsenceProof !== null
    && startInvokedAt !== null
    && Date.parse(startAbsenceProof.inspectedAt) > Date.parse(startInvokedAt)
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.startAbsenceProof`,
      'must precede the bound adapter invocation',
    );
  }
  if (handle !== null) {
    assertRuntimeIdentity(handle, {
      adapterId: context.adapterCapability.adapterId,
      handleId: handle.handleId,
      goalId: context.goalId,
      taskId: context.taskId,
      unitId: context.unitId,
      dispatchId: context.dispatchId,
      dispatchGeneration: context.dispatchGeneration,
    }, `${location}.handle`);
    if (
      handle.repositoryId !== context.repositoryBinding.repositoryId
      || handle.worktreeId !== context.worktreeBinding.worktreeId
      || Date.parse(handle.startedAt) < Date.parse(startInvokedAt!)
      || Date.parse(handle.startedAt) > Date.parse(startReturnedAt!)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.handle`,
        'must preserve exact bindings and be causally bounded by the adapter call',
      );
    }
  }
  if (startReceipt !== null && (
    startReceipt.operationKey !== adapterOperationKey
    || !sameRuntimeAdapterCompositionIdentity(startReceipt.adapterIdentity, adapterIdentity)
    || !sameJson(startReceipt.handle, handle)
    || startReceipt.invokedAt !== startInvokedAt
    || startReceipt.completedAt !== startReturnedAt
    || !sameJson(startReceipt.fence.supervisorFence, startSupervisorFence)
  )) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.startReceipt`, 'does not bind the exact canonical start operation and adapter identity');
  }
  const rootDispatchId = expectString(record.rootDispatchId, `${location}.rootDispatchId`);
  const manualGeneration = record.manualGeneration === undefined ? 0
    : expectSafeInteger(record.manualGeneration, `${location}.manualGeneration`, 1);
  if (
    (retryOrdinal === 0 && manualGeneration === 0 && rootDispatchId !== context.dispatchId)
    || (manualGeneration > 0 && rootDispatchId === context.dispatchId)
    || (retryOrdinal === 1 && rootDispatchId === context.dispatchId)
  ) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.rootDispatchId`, 'does not match retry lineage');
  }
  return Object.freeze({
    logicalOperationId: expectString(record.logicalOperationId, `${location}.logicalOperationId`),
    adapterOperationKey,
    adapterIdentity,
    phase,
    context,
    ownerAgentId: expectString(record.ownerAgentId, `${location}.ownerAgentId`),
    heartbeatIntervalMs,
    timeoutOverrideMs,
    rootDispatchId,
    retryOrdinal: retryOrdinal as 0 | 1,
    ...(manualGeneration === 0 ? {} : { manualGeneration }),
    startAbsenceProof,
    startReceipt,
    startSupervisorFence,
    handle,
    startInvokedAt,
    startReturnedAt,
  });
}
function validateSupervisorFence(value: unknown, location: string): SupervisorFence {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['ownerToken', 'generation'], [], location);
  return Object.freeze({
    ownerToken: expectString(record.ownerToken, `${location}.ownerToken`),
    generation: expectSafeInteger(record.generation, `${location}.generation`, 1),
  });
}

function validateEffectClaimReceipt(value: unknown, location: string): RuntimeEffectClaimReceipt {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'claimId',
      'claimHash',
      'authorizationOperationId',
      'authorizationGoalRevision',
      'disposition',
    ],
    [],
    location,
  );
  if (record.disposition !== 'claimed' && record.disposition !== 'deduplicated') {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.disposition`, 'invalid claim disposition');
  }
  const claimHash = expectString(record.claimHash, `${location}.claimHash`);
  if (!/^[0-9a-f]{64}$/.test(claimHash)) {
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
      1,
    ),
    disposition: record.disposition,
  });
}
function validateRuntimeControlProjection(
  value: unknown,
  location = 'runtimeControlProjection',
): RuntimeControlProjection {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    ['schemaVersion', 'kind', 'revision', 'supervisorFence', 'starts', 'registrations', 'effects', 'actors', 'cancellations'],
    ['manualControls'],
    location,
  );
  if (record.schemaVersion !== 3 || record.kind !== 'runtime_control_projection') {
    throw new CanonicalSchemaError('invalid_canonical', location, 'invalid runtime control projection schema');
  }
  if (!Array.isArray(record.starts) || !Array.isArray(record.registrations) || !Array.isArray(record.effects)
    || !Array.isArray(record.actors) || !Array.isArray(record.cancellations)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'projection collections must be arrays');
  }
  const supervisorFence = record.supervisorFence === null
    ? null
    : validateSupervisorFence(record.supervisorFence, `${location}.supervisorFence`);
  const starts = record.starts.map((value, index) => ({
    ...validateCanonicalDispatchStartSaga(value, `${location}.starts[${index}]`),
  }));
  const startKeys = starts.map((start) =>
    `${start.context.dispatchId}\u0000${start.context.dispatchGeneration}`);
  if (new Set(startKeys).size !== startKeys.length) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.starts`, 'dispatch generation start sagas must be unique');
  }
  const registrations = record.registrations.map((value, index) => {
    const registration = expectRecord(value, `${location}.registrations[${index}]`);
    expectExactKeys(
      registration,
      [
        'context',
        'handle',
        'adapterIdentity',
        'heartbeatIntervalMs',
        'timeoutOverrideMs',
        'rootDispatchId',
        'retryOrdinal',
      ],
      ['recovery', 'manualGeneration'],
      `${location}.registrations[${index}]`,
    );
    const context = validateDispatchContext(registration.context, `${location}.registrations[${index}].context`);
    const handle = validateAdapterDispatchHandle(registration.handle, `${location}.registrations[${index}].handle`);
    const adapterIdentity = validateRuntimeAdapterCompositionIdentity(
      registration.adapterIdentity,
      `${location}.registrations[${index}].adapterIdentity`,
    );
    if (
      adapterIdentity.adapterId !== handle.adapterId
      || adapterIdentity.adapterId !== context.adapterCapability.adapterId
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.registrations[${index}].adapterIdentity`,
        'must bind the selected dispatch adapter and durable authority',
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
    }, `${location}.registrations[${index}]`);
    const retryOrdinal = expectSafeInteger(registration.retryOrdinal, `${location}.registrations[${index}].retryOrdinal`);
    if (retryOrdinal !== 0 && retryOrdinal !== 1) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.registrations[${index}].retryOrdinal`, 'expected 0 or 1');
    }
    return {
      context,
      handle,
      adapterIdentity,
      heartbeatIntervalMs: expectSafeInteger(registration.heartbeatIntervalMs, `${location}.registrations[${index}].heartbeatIntervalMs`, 1),
      timeoutOverrideMs: registration.timeoutOverrideMs === null
        ? null
        : expectSafeInteger(registration.timeoutOverrideMs, `${location}.registrations[${index}].timeoutOverrideMs`, 1),
      rootDispatchId: expectString(registration.rootDispatchId, `${location}.registrations[${index}].rootDispatchId`),
      retryOrdinal: retryOrdinal as 0 | 1,
      ...(registration.manualGeneration === undefined ? {} : {
        manualGeneration: expectSafeInteger(registration.manualGeneration, `${location}.registrations[${index}].manualGeneration`, 1),
      }),
      ...(registration.recovery === undefined
        ? {}
        : {
            recovery: (() => {
              const recovery = expectRecord(
                registration.recovery,
                `${location}.registrations[${index}].recovery`,
              );
              expectExactKeys(
                recovery,
                ['deadlineAt', 'lastHeartbeatAt', 'cancellationResult'],
                [],
                `${location}.registrations[${index}].recovery`,
              );
              return {
                deadlineAt: expectIsoTimestamp(
                  recovery.deadlineAt,
                  `${location}.registrations[${index}].recovery.deadlineAt`,
                ),
                lastHeartbeatAt: expectIsoTimestamp(
                  recovery.lastHeartbeatAt,
                  `${location}.registrations[${index}].recovery.lastHeartbeatAt`,
                ),
                cancellationResult: recovery.cancellationResult === null
                  ? null
                  : validateRuntimeCancellationResult(
                      recovery.cancellationResult,
                      `${location}.registrations[${index}].recovery.cancellationResult`,
                    ),
              };
            })(),
          }),
    };
  });
  const lineageKeys = registrations.map((registration) =>
    `${registration.context.goalId}\u0000${registration.context.taskId}\u0000${registration.context.unitId}\u0000${registration.manualGeneration ?? 0}\u0000${registration.retryOrdinal}`);
  if (new Set(lineageKeys).size !== lineageKeys.length) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.registrations`,
      'must contain at most one canonical dispatch per retry ordinal',
    );
  }
  for (const registration of registrations) {
    if (
      (registration.retryOrdinal === 0 && !registration.manualGeneration && registration.rootDispatchId !== registration.context.dispatchId)
      || (registration.retryOrdinal === 1 && registration.rootDispatchId === registration.context.dispatchId)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.registrations`,
        'root dispatch identity and retry ordinal are inconsistent',
      );
    }
    if (registration.retryOrdinal === 1 || registration.manualGeneration) {
      const root = registrations.find((candidate) =>
        candidate.retryOrdinal === 0 && !candidate.manualGeneration
        && candidate.context.goalId === registration.context.goalId
        && candidate.context.taskId === registration.context.taskId
        && candidate.context.unitId === registration.context.unitId);
      if (
        !root
        || root.context.dispatchId !== registration.rootDispatchId
        || registration.context.dispatchGeneration !== root.context.dispatchGeneration
          + (registration.manualGeneration ?? 0) + registration.retryOrdinal
        || !sameRuntimeAdapterCompositionIdentity(root.adapterIdentity, registration.adapterIdentity)
        || root.heartbeatIntervalMs !== registration.heartbeatIntervalMs
        || root.timeoutOverrideMs !== registration.timeoutOverrideMs
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          `${location}.registrations`,
          'retry must be ordinal one of its immutable root dispatch',
        );
      }
    }
  }
  for (const registration of registrations) {
    const sameGeneration = registrations.filter((candidate) => exactAssignment(candidate.context, registration.context)
      && candidate.context.dispatchGeneration === registration.context.dispatchGeneration);
    if (sameGeneration.length !== 1) throw new Error('runtime_registration_generation_conflict');
    if (registration.context.dispatchId !== registration.rootDispatchId) {
      const previous = registrations.find((candidate) => exactAssignment(candidate.context, registration.context)
        && candidate.context.dispatchGeneration + 1 === registration.context.dispatchGeneration);
      const manualStep = previous !== undefined && (registration.manualGeneration ?? 0) === (previous.manualGeneration ?? 0) + 1
        && registration.retryOrdinal === previous.retryOrdinal;
      const automaticStep = previous !== undefined && (registration.manualGeneration ?? 0) === (previous.manualGeneration ?? 0)
        && previous.retryOrdinal === 0 && registration.retryOrdinal === 1;
      if (!manualStep && !automaticStep) throw new Error('runtime_registration_budget_or_generation_gap');
    }
    const start = starts.find((candidate) =>
      candidate.context.dispatchId === registration.context.dispatchId
      && candidate.context.dispatchGeneration === registration.context.dispatchGeneration);
    if (
      !start
      || (start.phase !== 'started' && start.phase !== 'registered')
      || !sameJson(start.context, registration.context)
      || !sameJson(start.handle, registration.handle)
      || !sameRuntimeAdapterCompositionIdentity(start.adapterIdentity, registration.adapterIdentity)
      || !sameRuntimeAdapterCompositionIdentity(start.startReceipt!.adapterIdentity, registration.adapterIdentity)
      || start.heartbeatIntervalMs !== registration.heartbeatIntervalMs
      || start.timeoutOverrideMs !== registration.timeoutOverrideMs
      || start.rootDispatchId !== registration.rootDispatchId
      || start.retryOrdinal !== registration.retryOrdinal
      || (start.manualGeneration ?? 0) !== (registration.manualGeneration ?? 0)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.registrations`,
        'every registration must be authorized by its exact durable started saga',
      );
    }
  }
  for (const start of starts) {
    if (
      start.phase === 'registered'
      && !registrations.some((registration) =>
        registration.context.dispatchId === start.context.dispatchId
        && registration.context.dispatchGeneration === start.context.dispatchGeneration
        && sameJson(registration.handle, start.handle))
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.starts`,
        'registered saga is missing its exact canonical registration',
      );
    }
  }
  const effects: RuntimeControlProjection['effects'] = record.effects.map((
    value,
    index,
  ): RuntimeControlProjection['effects'][number] => {
    const item = expectRecord(value, `${location}.effects[${index}]`);
    expectExactKeys(
      item,
      ['claim', 'authorizedAt', 'status', 'claimReceipt', 'acknowledgement', 'committedReceiptRef'],
      [],
      `${location}.effects[${index}]`,
    );
    const claimRecord = expectRecord(item.claim, `${location}.effects[${index}].claim`);
    expectExactKeys(claimRecord, ['claimId', 'effect', 'context', 'handle'], [], `${location}.effects[${index}].claim`);
    const claim: RuntimeEffectClaim = {
      claimId: expectString(claimRecord.claimId, `${location}.effects[${index}].claim.claimId`),
      effect: validateRuntimeEffect(claimRecord.effect, `${location}.effects[${index}].claim.effect`),
      context: validateDispatchContext(claimRecord.context, `${location}.effects[${index}].claim.context`),
      handle: validateAdapterDispatchHandle(claimRecord.handle, `${location}.effects[${index}].claim.handle`),
    };
    assertRuntimeIdentity(claim.handle, {
      adapterId: claim.context.adapterCapability.adapterId,
      handleId: claim.handle.handleId,
      goalId: claim.context.goalId,
      taskId: claim.context.taskId,
      unitId: claim.context.unitId,
      dispatchId: claim.context.dispatchId,
      dispatchGeneration: claim.context.dispatchGeneration,
    }, `${location}.effects[${index}].claim`);
    if (
      !exactAssignment(claim.effect, claim.context)
      || claim.effect.dispatchId !== claim.context.dispatchId
      || claim.effect.dispatchGeneration !== claim.context.dispatchGeneration
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.effects[${index}].claim.effect`,
        'does not match the claimed dispatch identity',
      );
    }
    if (item.status !== 'authorized' && item.status !== 'claimed' && item.status !== 'finalized') {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.effects[${index}].status`, 'invalid effect status');
    }
    const claimReceipt = item.claimReceipt === null
      ? null
      : validateEffectClaimReceipt(item.claimReceipt, `${location}.effects[${index}].claimReceipt`);
    const authorizedAt = item.authorizedAt === null
      ? null
      : expectIsoTimestamp(item.authorizedAt, `${location}.effects[${index}].authorizedAt`);
    if (
      (item.status === 'authorized' && claimReceipt !== null)
      || (item.status !== 'authorized' && claimReceipt === null)
      || (claimReceipt !== null
        && (claimReceipt.claimId !== claim.claimId || claimReceipt.claimHash !== sha256Json(claim)))
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.effects[${index}].claimReceipt`,
        'must exactly bind every claimed or finalized effect',
      );
    }
    const acknowledgement = item.acknowledgement === null
      ? null
      : validateRuntimeEffectAcknowledgement(item.acknowledgement, `${location}.effects[${index}].acknowledgement`);
    const committedReceiptRef = item.committedReceiptRef === null
      ? null
      : (() => {
          const reference = expectRecord(
            item.committedReceiptRef,
            `${location}.effects[${index}].committedReceiptRef`,
          );
          expectExactKeys(
            reference,
            ['goalId', 'operationId', 'receiptHash'],
            [],
            `${location}.effects[${index}].committedReceiptRef`,
          );
          const receiptHash = expectString(
            reference.receiptHash,
            `${location}.effects[${index}].committedReceiptRef.receiptHash`,
          );
          if (!/^[0-9a-f]{64}$/.test(receiptHash)) {
            throw new CanonicalSchemaError(
              'invalid_canonical',
              `${location}.effects[${index}].committedReceiptRef.receiptHash`,
              'must be a lowercase SHA-256 digest',
            );
          }
          return Object.freeze({
            goalId: expectString(
              reference.goalId,
              `${location}.effects[${index}].committedReceiptRef.goalId`,
            ),
            operationId: expectString(
              reference.operationId,
              `${location}.effects[${index}].committedReceiptRef.operationId`,
            ),
            receiptHash,
          });
        })();
    if (
      (item.status === 'finalized'
        && (
          acknowledgement === null
          || committedReceiptRef === null
          || committedReceiptRef.goalId !== claim.context.goalId
          || committedReceiptRef.operationId !== canonicalRuntimeOperationId(
            acknowledgement.operationKey,
            'effect-acknowledgement',
          )
        ))
      || (item.status !== 'finalized'
        && (acknowledgement !== null || committedReceiptRef !== null))
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.effects[${index}]`,
        'finalized effects require the exact committed-operation receipt reference and acknowledgement',
      );
    }
    return {
      claim,
      authorizedAt,
      status: item.status,
      claimReceipt,
      acknowledgement,
      committedReceiptRef,
    };
  });
  const actors = record.actors.map((actor, index) =>
    validateActorContext(actor, `${location}.actors[${index}]`));
  const cancellations = record.cancellations.map((value, index) => {
    const item = expectRecord(value, `${location}.cancellations[${index}]`);
    expectExactKeys(item, ['operationId', 'context', 'result'], [], `${location}.cancellations[${index}]`);
    const context = validateDispatchContext(item.context, `${location}.cancellations[${index}].context`);
    const result = validateRuntimeCancellationResult(item.result, `${location}.cancellations[${index}].result`);
    const operationId = expectString(item.operationId, `${location}.cancellations[${index}].operationId`);
    const registration = registrations.find((candidate) =>
      exactAssignment(candidate.context, context)
      && candidate.context.dispatchId === context.dispatchId
      && candidate.context.dispatchGeneration === context.dispatchGeneration);
    if (
      !registration
      || registration.handle.handleId !== result.handleId
      || registration.handle.adapterId !== result.adapterId
      || result.operationKey !== operationId
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.cancellations[${index}]`,
        'does not match a canonical registered handle',
      );
    }
    return {
      operationId,
      context,
      result,
    };
  });
  return {
    schemaVersion: 3,
    kind: 'runtime_control_projection',
    revision: expectSafeInteger(record.revision, `${location}.revision`),
    supervisorFence,
    starts,
    registrations,
    effects,
    actors,
    cancellations,
    manualControls: validateManualControlSagas(record.manualControls ?? [], registrations, starts, location),
  };
}

function validateManualControlRequest(value: unknown): Omit<CanonicalManualControlRequest, 'supervisorFence'> {
  const request = expectRecord(value, 'manualControl.request');
  expectExactKeys(request, ['operationId', 'kind', 'previousContext', 'authorizationOperationId'], ['targetAgentId'], 'manualControl.request');
  if (!['pause', 'resume', 'retry', 'reassign_runtime'].includes(String(request.kind))) {
    throw new Error('manual_control_kind_invalid');
  }
  const kind = request.kind as CanonicalManualControlRequest['kind'];
  if ((kind === 'reassign_runtime') !== (request.targetAgentId !== undefined)) {
    throw new Error('manual_reassignment_target_required');
  }
  return {
    operationId: expectString(request.operationId, 'manualControl.operationId'), kind,
    previousContext: validateDispatchContext(request.previousContext, 'manualControl.previousContext'),
    authorizationOperationId: expectString(request.authorizationOperationId, 'manualControl.authorizationOperationId'),
    ...(request.targetAgentId === undefined ? {} : { targetAgentId: expectString(request.targetAgentId, 'manualControl.targetAgentId') }),
  };
}

function validateManualControlSagas(
  value: unknown,
  registrations: readonly ManualCanonicalDispatch[],
  starts: readonly CanonicalDispatchStartSaga[],
  location: string,
): CanonicalManualControlSaga[] {
  if (!Array.isArray(value)) throw new Error('manual_control_sagas_invalid');
  const sagas = value.map((item): CanonicalManualControlSaga => {
    const record = expectRecord(item, `${location}.manualControls`);
    expectExactKeys(record, ['request', 'phase', 'cancelledAt', 'cancellationFences', 'cancellationResult', 'successorContext', 'startReceipt',
      'manualGeneration', 'automaticRetryCount', 'rootDispatchId'], [], `${location}.manualControls`);
    const request = validateManualControlRequest(record.request);
    const phase = record.phase;
    if (phase !== 'planned' && phase !== 'cancelled' && phase !== 'paused' && phase !== 'registered') throw new Error('manual_control_phase_invalid');
    const previous = registrations.find((registration) => sameJson(registration.context, request.previousContext));
    const automaticRetryCount = expectSafeInteger(record.automaticRetryCount, 'manualControl.automaticRetryCount');
    const manualGeneration = expectSafeInteger(record.manualGeneration, 'manualControl.manualGeneration');
    const rootDispatchId = expectString(record.rootDispatchId, 'manualControl.rootDispatchId');
    if (!previous || automaticRetryCount !== previous.retryOrdinal || rootDispatchId !== previous.rootDispatchId
      || manualGeneration !== (previous.manualGeneration ?? 0) + (request.kind === 'pause' ? 0 : 1)) {
      throw new Error('manual_control_lineage_invalid');
    }
    if (!Array.isArray(record.cancellationFences) || record.cancellationFences.length === 0) throw new Error('manual_control_cancellation_claim_missing');
    const cancellationFences = record.cancellationFences.map((fence) => validateSupervisorFence(fence, 'manualControl.cancellationFence'));
    if (cancellationFences.some((fence, index) => index > 0 && fence.generation <= cancellationFences[index - 1]!.generation)) {
      throw new Error('manual_control_cancellation_claim_order_invalid');
    }
    const cancellationResult = record.cancellationResult === null ? null : validateRuntimeCancellationResult(record.cancellationResult);
    const successorContext = record.successorContext === null ? null : validateDispatchContext(record.successorContext);
    const startReceipt = record.startReceipt === null ? null : validateRuntimeStartReceipt(record.startReceipt);
    if ((phase === 'planned') !== (cancellationResult === null)
      || (phase === 'registered') !== (startReceipt !== null)
      || phase === 'paused' && (request.kind !== 'pause' || successorContext !== null)
      || request.kind === 'pause' && successorContext !== null) throw new Error('manual_control_receipt_phase_invalid');
    if (cancellationResult !== null) {
      assertRuntimeIdentity(previous.handle, cancellationResult, 'manualControl.cancellationResult');
      const reason = `manual runtime ${request.kind}`;
      if (cancellationResult.operationKey !== canonicalRuntimeOperationId(request.operationId, 'manual-cancel')
        || !cancellationFences.some((fence) => sameJson(fence, cancellationResult.fence))
        || cancellationResult.reason !== reason || cancellationResult.requestHash !== sha256Json({ handle: previous.handle, reason })
        || !['cancelled', 'already_terminal'].includes(cancellationResult.status)) throw new Error('manual_control_cancellation_receipt_invalid');
    }
    if (successorContext !== null) {
      const start = starts.find((candidate) => candidate.context.dispatchId === successorContext.dispatchId
        && candidate.context.dispatchGeneration === successorContext.dispatchGeneration);
      if (!exactAssignment(successorContext, request.previousContext)
        || successorContext.dispatchGeneration !== request.previousContext.dispatchGeneration + 1
        || successorContext.dispatchId !== `runtime-manual-${sha256Json(request.operationId)}`
        || !start || start.phase !== 'planned' && !sameJson(start.context, successorContext)
        || start.logicalOperationId !== request.operationId || start.manualGeneration !== manualGeneration
        || start.retryOrdinal !== automaticRetryCount || start.rootDispatchId !== rootDispatchId
        || startReceipt !== null && (!sameJson(start.startReceipt, startReceipt) || start.phase !== 'registered')) {
        throw new Error('manual_control_start_receipt_invalid');
      }
    }
    if (startReceipt !== null && successorContext === null) throw new Error('manual_control_successor_missing');
    return { request, phase, cancelledAt: expectIsoTimestamp(record.cancelledAt, 'manualControl.cancelledAt'),
      cancellationFences, cancellationResult, successorContext, startReceipt, manualGeneration,
      automaticRetryCount: automaticRetryCount as 0 | 1, rootDispatchId };
  });
  if (new Set(sagas.map((saga) => saga.request.operationId)).size !== sagas.length) throw new Error('duplicate_manual_control_operation');
  for (const registration of registrations.filter((candidate) => (candidate.manualGeneration ?? 0) > 0)) {
    const start = starts.find((candidate) => sameJson(candidate.context, registration.context))!;
    const manualStart = sagas.some((saga) => saga.request.operationId === start.logicalOperationId && saga.cancellationResult !== null
      && saga.manualGeneration === registration.manualGeneration && saga.automaticRetryCount === registration.retryOrdinal);
    const automaticStart = registration.retryOrdinal === 1 && registrations.some((previous) => previous.retryOrdinal === 0
      && previous.manualGeneration === registration.manualGeneration && exactAssignment(previous.context, registration.context)
      && previous.context.dispatchGeneration + 1 === registration.context.dispatchGeneration);
    if (!manualStart && !automaticStart) {
      throw new Error('manual_registration_requires_durable_cancellation_saga');
    }
  }
  return sagas;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function jsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function sha256Json(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function laterTimestamp(left: string, right: string): string {
  return Date.parse(left) >= Date.parse(right) ? left : right;
}

function exactAssignment(
  left: Pick<DispatchContext, 'goalId' | 'taskId' | 'unitId'>,
  right: Pick<DispatchContext, 'goalId' | 'taskId' | 'unitId'>,
): boolean {
  return left.goalId === right.goalId
    && left.taskId === right.taskId
    && left.unitId === right.unitId;
}

function exactAttempt(
  attempt: DispatchAttemptRecord,
  context: DispatchContext,
): boolean {
  return exactAssignment(attempt, context)
    && attempt.dispatchId === context.dispatchId
    && attempt.dispatchGeneration === context.dispatchGeneration;
}
function dependencySnapshotMatchesGoal(goal: Readonly<GoalRecord>, context: DispatchContext): boolean {
  const edges = goal.dagEdges.filter((edge) => edge.dependentTaskId === context.taskId);
  if (edges.length !== context.dependencySnapshot.length) return false;
  return edges.every((edge) => {
    const snapshot = context.dependencySnapshot.find((candidate) =>
      candidate.prerequisiteTaskId === edge.prerequisiteTaskId);
    if (snapshot === undefined) return false;
    return goal.approvals.some((approval) =>
      approval.taskId === edge.prerequisiteTaskId
      && approval.approvalId === snapshot.approvalId
      && approval.approvalOperationId === snapshot.approvalOperationId
      && approval.goalRevision === snapshot.goalRevision
      && approval.approvedBy?.actor.actorKind === 'coordinator'
      && approval.approvedBy.actor.principalId === approval.coordinatorAgentId
      && approval.approvedBy.actor.bindingGeneration === approval.coordinatorBindingGeneration
      && approval.approvedBy.operationId === approval.approvalOperationId);
  });
}


function operationUuid(seed: string): string {
  const digest = createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 32).split('');
  digest[12] = '5';
  digest[16] = ((Number.parseInt(digest[16]!, 16) & 0x3) | 0x8).toString(16);
  const compact = digest.join('');
  return `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20)}`;
}

export function canonicalRuntimeOperationId(operationId: string, phase = 'primary'): string {
  return operationUuid(`zigrix-runtime-control-plane-v1\0${expectString(operationId, 'operationId')}\0${expectString(phase, 'phase')}`);
}
function adapterInvocationAuthorityOperationId(
  adapterOperationKey: string,
  supervisorFence: SupervisorFence,
): string {
  return canonicalRuntimeOperationId(
    adapterOperationKey,
    [
      'adapter-invocation-authority',
      supervisorFence.ownerToken,
      supervisorFence.generation,
    ].join(':'),
  );
}

function retryDispatchId(operationId: string): string {
  return `runtime-retry-${createHash('sha256').update(operationId, 'utf8').digest('hex')}`;
}

export class CanonicalRuntimeSupervisorControlPlane implements RuntimeSupervisorControlPlane {
  private readonly paths: ZigrixPaths;
  private readonly coordinator: MutationCoordinator;
  private readonly capabilityProvider: RuntimeControlPlaneCapabilityProvider;
  private readonly clock: Readonly<{ now(): string }>;
  private readonly startAuthority: RuntimeAdapterStartAuthority;
  private readonly startAdapterIdentity: RuntimeAdapterCompositionIdentity;
  private readonly recomputeDag: RuntimeDagRecomputation;
  private readonly retryDispatchAuthority: CanonicalRetryDispatchAuthority;
  private readonly evidenceResolver: RuntimeEvidenceResolver;
  private readonly projectionFile: string;
  private readonly projectionLockFile: string;
  private readonly compositionIdentity: CanonicalRuntimeControlPlaneCompositionIdentity;
  private readonly manualReassignmentEligibility: CanonicalRuntimeSupervisorControlPlaneOptions['manualReassignmentEligibility'];

  constructor(options: CanonicalRuntimeSupervisorControlPlaneOptions) {
    if (!options.paths || typeof options.paths !== 'object') {
      throw new CanonicalSchemaError('invalid_canonical', 'runtimeControlPlane.paths', 'expected Zigrix paths');
    }
    if (!(options.mutationCoordinator instanceof MutationCoordinator)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'runtimeControlPlane.mutationCoordinator',
        'expected a MutationCoordinator',
      );
    }
    if (!options.capabilityProvider || typeof options.capabilityProvider.issue !== 'function') {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'runtimeControlPlane.capabilityProvider',
        'expected an ActorContext capability provider',
      );
    }
    if (!options.clock || typeof options.clock.now !== 'function') {
      throw new CanonicalSchemaError('invalid_canonical', 'runtimeControlPlane.clock', 'expected an injected clock');
    }
    if (
      !options.startAuthority
      || typeof options.startAuthority.getCompositionIdentity !== 'function'
      || typeof options.startAuthority.inspectStart !== 'function'
      || typeof options.startAuthority.start !== 'function'
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'runtimeControlPlane.startAuthority',
        'expected one composition-identifiable exact start authority',
      );
    }
    const startAdapterIdentity = validateRuntimeAdapterCompositionIdentity(
      options.startAuthority.getCompositionIdentity(),
      'runtimeControlPlane.startAuthority.identity',
    );
    if (typeof options.recomputeDag !== 'function') {
      throw new CanonicalSchemaError('invalid_canonical', 'runtimeControlPlane.recomputeDag', 'expected a DAG recomputation');
    }
    if (
      !options.retryDispatchAuthority
      || typeof options.retryDispatchAuthority.getCompositionIdentity !== 'function'
      || typeof options.retryDispatchAuthority.derive !== 'function'
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'runtimeControlPlane.retryDispatchAuthority',
        'expected a durable canonical complete-facts authority',
      );
    }
    const retryAuthorityIdentity = options.retryDispatchAuthority.getCompositionIdentity();
    if (
      retryAuthorityIdentity.kind !== 'canonical-retry-dispatch-authority'
      || retryAuthorityIdentity.authorityId.length === 0
      || fs.realpathSync.native(path.resolve(retryAuthorityIdentity.baseDir))
        !== fs.realpathSync.native(path.resolve(options.paths.baseDir))
      || !path.resolve(retryAuthorityIdentity.durableStorePath)
        .startsWith(`${path.resolve(options.paths.baseDir)}${path.sep}`)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'runtimeControlPlane.retryDispatchAuthority',
        'must share the canonical store and expose an independent durable receipt identity',
      );
    }
    const coordinatorIdentity = options.mutationCoordinator.getCompositionIdentity();
    if (
      coordinatorIdentity.kind !== 'mutation-coordinator'
      || typeof coordinatorIdentity.authorityId !== 'string'
      || coordinatorIdentity.authorityId.length === 0
      || typeof coordinatorIdentity.sequencerAuthorityId !== 'string'
      || coordinatorIdentity.sequencerAuthorityId.length === 0
      || fs.realpathSync.native(path.resolve(coordinatorIdentity.baseDir))
        !== fs.realpathSync.native(path.resolve(options.paths.baseDir))
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'runtimeControlPlane.mutationCoordinator',
        'must expose the exact durable canonical authority identity with mandatory sequenced commits',
      );
    }
    this.paths = Object.freeze({ ...options.paths });
    this.coordinator = options.mutationCoordinator;
    this.capabilityProvider = options.capabilityProvider;
    this.clock = options.clock;
    this.startAuthority = options.startAuthority;
    this.startAdapterIdentity = startAdapterIdentity;
    this.recomputeDag = options.recomputeDag;
    this.retryDispatchAuthority = options.retryDispatchAuthority;
    this.manualReassignmentEligibility = options.manualReassignmentEligibility;
    this.evidenceResolver = options.evidenceResolver ?? createRuntimeEvidenceResolver(this.paths);
    this.projectionFile = path.join(this.paths.baseDir, 'runtime-control-plane.json');
    this.projectionLockFile = path.join(this.paths.locksDir, 'runtime-control-plane.lock');
    this.compositionIdentity = Object.freeze({
      kind: 'runtime-control-plane',
      authorityId: coordinatorIdentity.authorityId,
      baseDir: path.resolve(this.paths.baseDir),
      projectionFile: path.resolve(this.projectionFile),
      projectionLockFile: path.resolve(this.projectionLockFile),
      supervisorStateFile: path.resolve(this.paths.baseDir, 'runtime-supervisor.json'),
      supervisorLockFile: path.resolve(this.paths.locksDir, 'runtime-supervisor.lock'),
      supervisorLeaseFile: path.resolve(this.paths.baseDir, 'runtime-supervisor.lease'),
      factsAuthorityId: retryAuthorityIdentity.authorityId,
      factsStorePath: path.resolve(retryAuthorityIdentity.durableStorePath),
      startAdapterIdentity,
    });
    this.now();
  }
  getCompositionIdentity(): CanonicalRuntimeControlPlaneCompositionIdentity {
    return this.compositionIdentity;
  }
  getManualControl(operationId: string): CanonicalManualControlSaga | null {
    expectString(operationId, 'getManualControl.operationId');
    return this.readProjection().manualControls.find((saga) => saga.request.operationId === operationId) ?? null;
  }

  listRecoverableManualControls(): readonly CanonicalManualControlSaga[] {
    return this.readProjection().manualControls.filter((saga) => saga.phase !== 'paused' && saga.phase !== 'registered');
  }

  isManualDispatchFenced(context: DispatchContext): boolean {
    return this.readProjection().manualControls.some((saga) => exactAssignment(saga.request.previousContext, context)
      && saga.request.previousContext.dispatchId === context.dispatchId
      && saga.request.previousContext.dispatchGeneration === context.dispatchGeneration);
  }

  async cancelManualControl(requestValue: CanonicalManualControlRequest, adapter: RuntimeAdapter): Promise<CanonicalManualControlSaga> {
    const { supervisorFence, ...requestData } = requestValue;
    this.acceptSupervisorFence(supervisorFence, 'manualControl.supervisorFence');
    const request = validateManualControlRequest(requestData);
    this.renewSupervisorFence(supervisorFence);
    this.coordinator.recoverGoal(request.previousContext.goalId);
    this.renewSupervisorFence(supervisorFence);
    this.verifyManualAuthorization(request, supervisorFence);
    if (!sameRuntimeAdapterCompositionIdentity(adapter.getCompositionIdentity(), this.startAdapterIdentity)
      || !adapter.capabilities.cancellation) throw new Error('manual_control_adapter_unavailable');
    let saga = this.getManualControl(request.operationId);
    if (saga !== null && !sameJson(saga.request, request)) throw new Error('manual_control_operation_conflict');
    if (saga?.phase === 'registered' || saga?.phase === 'paused') {
      const cancellation = await adapter.lookupCancellationReceipt(saga.cancellationResult!.operationKey, supervisorFence);
      this.acceptSupervisorFence(supervisorFence, 'manualControl.completedCancellationFence');
      if (!sameJson(cancellation, saga.cancellationResult)) throw new Error('manual_control_durable_cancellation_receipt_missing');
      if (saga.startReceipt !== null) {
        const inspectionRequest = { operationKey: saga.startReceipt.operationKey, adapterIdentity: this.startAdapterIdentity, currentFence: supervisorFence };
        const inspection = validateRuntimeStartInspection(await this.startAuthority.inspectStart(inspectionRequest), inspectionRequest);
        this.acceptSupervisorFence(supervisorFence, 'manualControl.completedStartFence');
        if (inspection.kind !== 'runtime-started-inspection' || !sameJson(inspection.receipt, saga.startReceipt)) {
          throw new Error('manual_control_durable_start_receipt_missing');
        }
      }
      return saga;
    }
    const context = request.previousContext;
    const previous = this.readExactAttempt(context);
    const registration = this.readProjection().registrations.find((candidate) => sameJson(candidate.context, context));
    if (!registration) throw new Error('manual_control_exact_registration_missing');
    if (request.kind === 'reassign_runtime') {
      if (!adapter.capabilities.reassignment || !this.manualReassignmentEligibility) throw new Error('manual_reassignment_eligibility_unavailable');
      this.manualReassignmentEligibility({ goal: this.goal(context.goalId), context, targetAgentId: request.targetAgentId! });
    }
    if (saga === null) {
      const latest = this.unitAttempts(context).at(-1);
      if (!latest || !exactAttempt(latest, context)) throw new Error('manual_control_stale_generation');
      if (this.readProjection().manualControls.some((candidate) => exactAssignment(candidate.request.previousContext, context)
        && candidate.phase !== 'registered' && candidate.phase !== 'paused')) throw new Error('manual_control_transition_pending');
      if (request.kind === 'resume' && !this.readProjection().manualControls.some((candidate) => candidate.phase === 'paused'
        && sameJson(candidate.request.previousContext, context))) throw new Error('manual_resume_requires_cancel_fenced_pause');
      if (request.kind !== 'resume' && this.readProjection().manualControls.some((candidate) => candidate.phase === 'paused'
        && sameJson(candidate.request.previousContext, context))) throw new Error('manual_control_requires_resume');
      saga = { request, phase: 'planned', cancelledAt: this.now(), cancellationFences: [supervisorFence],
        cancellationResult: null, successorContext: null, startReceipt: null,
        manualGeneration: (registration.manualGeneration ?? 0) + (request.kind === 'pause' ? 0 : 1),
        automaticRetryCount: registration.retryOrdinal, rootDispatchId: registration.rootDispatchId };
      const planned = saga;
      this.transactProjection((projection) => { projection.manualControls.push(planned); return true; }, supervisorFence);
    }
    if (saga.cancellationResult !== null) {
      const durable = await adapter.lookupCancellationReceipt(saga.cancellationResult.operationKey, supervisorFence);
      this.acceptSupervisorFence(supervisorFence, 'manualControl.recoveredCancellationFence');
      if (!sameJson(durable, saga.cancellationResult)) throw new Error('manual_control_durable_cancellation_receipt_missing');
      return saga;
    }
    if (previous.status === 'queued' || previous.status === 'running') {
      const goal = this.goal(context.goalId);
      const operationId = canonicalRuntimeOperationId(request.operationId, `manual-invalidate-${goal.revision}`);
      const actor = this.capability(operationId, context.goalId, 'invalidate_dispatch', goal.revision);
      this.commit({ operationId, goalId: context.goalId, allowedOperation: 'invalidate_dispatch', expectedGoalRevision: goal.revision,
        payload: jsonValue({ kind: 'runtime_manual_dispatch_invalidated', request, cancelledAt: saga.cancelledAt }) }, actor,
      (current) => {
        const attempt = this.readExactAttempt(context);
        this.assertLatestActive(context, attempt, false);
        const invalidated: DispatchAttemptRecord = { ...attempt, status: 'invalidated', fence: { ...attempt.fence,
          invalidatedByOperationId: operationId, invalidatedAt: saga!.cancelledAt }, updatedAt: laterTimestamp(attempt.updatedAt, saga!.cancelledAt) };
        return { goal: this.nextGoalRevision(current, invalidated.updatedAt), childWrites: [buildDispatchAttemptChildWrite(invalidated, attempt)],
          result: jsonValue({ request, status: 'invalidated' }), event: { type: 'runtime_manual_dispatch_invalidated', operationId,
            dispatchId: context.dispatchId, dispatchGeneration: context.dispatchGeneration } };
      }, supervisorFence);
    }
    this.renewSupervisorFence(supervisorFence);
    if (!saga.cancellationFences.some((fence) => sameJson(fence, supervisorFence))) {
      this.updateManualControl(request.operationId, { cancellationFences: [...saga.cancellationFences, supervisorFence] }, supervisorFence);
      saga = this.getManualControl(request.operationId)!;
    }
    const operationKey = canonicalRuntimeOperationId(request.operationId, 'manual-cancel');
    const reason = `manual runtime ${request.kind}`;
    let receipt = await adapter.lookupCancellationReceipt(operationKey, supervisorFence);
    this.acceptSupervisorFence(supervisorFence, 'manualControl.cancelLookupFence');
    if (receipt === undefined) {
      receipt = await adapter.cancel(operationKey, registration.handle, reason, supervisorFence);
      this.acceptSupervisorFence(supervisorFence, 'manualControl.cancelReturnFence');
    }
    receipt = validateRuntimeCancellationResult(receipt, 'manualControl.cancellationReceipt');
    assertRuntimeIdentity(registration.handle, receipt, 'manualControl.cancellationReceipt');
    if (receipt.operationKey !== operationKey || receipt.reason !== reason
      || receipt.requestHash !== sha256Json({ handle: registration.handle, reason })
      || receipt.fence.generation > supervisorFence.generation
      || receipt.fence.generation === supervisorFence.generation && receipt.fence.ownerToken !== supervisorFence.ownerToken
      || !saga.cancellationFences.some((fence) => sameJson(fence, receipt!.fence))
      || Date.parse(receipt.cancelledAt) < Date.parse(registration.handle.startedAt)
      || Date.parse(receipt.cancelledAt) > Date.parse(this.now())) throw new Error('manual_control_cancellation_receipt_mismatch');
    const durableReceipt = await adapter.lookupCancellationReceipt(operationKey, supervisorFence);
    this.acceptSupervisorFence(supervisorFence, 'manualControl.durableCancelFence');
    if (!sameJson(durableReceipt, receipt)) throw new Error('manual_control_durable_cancellation_receipt_missing');
    if (receipt.status !== 'cancelled' && receipt.status !== 'already_terminal') throw new Error(`manual_control_cleanup_unconfirmed:${receipt.status}`);
    if (this.recordCancellationResult({ operationId: operationKey, context, result: receipt, supervisorFence }) === 'stale') {
      throw new Error('manual_control_cancellation_generation_stale');
    }
    this.updateManualControl(request.operationId, { cancellationResult: receipt, phase: request.kind === 'pause' ? 'paused' : 'cancelled' }, supervisorFence);
    return this.getManualControl(request.operationId)!;
  }

  async requestManualControl(request: CanonicalManualControlRequest, adapter: RuntimeAdapter): Promise<CanonicalManualControlSaga> {
    let manual = await this.cancelManualControl(request, adapter);
    if (manual.phase === 'paused' || manual.phase === 'registered') return manual;
    const fence = request.supervisorFence;
    const previous = manual.request.previousContext;
    const registeredStart = manual.successorContext === null ? null
      : this.getDispatchStart(manual.successorContext.dispatchId, manual.successorContext.dispatchGeneration);
    if (registeredStart && (registeredStart.phase === 'registered'
      || registeredStart.phase === 'started' && this.readProjection().registrations.some((registration) => sameJson(registration.context, registeredStart.context)))) {
      const inspectionRequest = { operationKey: registeredStart.adapterOperationKey, adapterIdentity: this.startAdapterIdentity, currentFence: fence };
      const inspection = validateRuntimeStartInspection(await this.startAuthority.inspectStart(inspectionRequest), inspectionRequest);
      this.acceptSupervisorFence(fence, 'manualControl.recoveredRegisteredStartFence');
      if (inspection.kind !== 'runtime-started-inspection' || !sameJson(inspection.receipt, registeredStart.startReceipt)) {
        throw new Error('manual_control_durable_start_receipt_missing');
      }
      this.markDispatchStartRegistered(registeredStart.context, fence);
      this.updateManualControl(request.operationId, { phase: 'registered', startReceipt: inspection.receipt }, fence);
      return this.getManualControl(request.operationId)!;
    }
    this.verifyManualAuthorization(manual.request, fence);
    this.assertManualStartReady(previous.goalId, previous.taskId, previous.unitId);
    const plan = readCanonicalTaskPlan(this.paths, previous.goalId, previous.taskId);
    const owner = plan?.executionUnits.find((unit) => unit.id === previous.unitId)?.owner;
    if (!owner) throw new Error('manual_control_canonical_owner_missing');
    if (request.kind === 'reassign_runtime' && owner !== request.targetAgentId) throw new Error('manual_reassignment_owner_not_committed');
    const registration = this.readProjection().registrations.find((candidate) => sameJson(candidate.context, previous))!;
    const dispatchId = `runtime-manual-${sha256Json(request.operationId)}`;
    const dispatchGeneration = previous.dispatchGeneration + 1;
    let start = this.getDispatchStart(dispatchId, dispatchGeneration);
    if (start === null || start.phase === 'planned') {
      const currentGoal = this.goal(previous.goalId);
      if (currentGoal.taskMemberships.find((membership) => membership.taskId === previous.taskId)?.lifecycle === 'failed'
        && readDispatchAttemptRecord(this.paths, dispatchId, dispatchGeneration) === null) {
        const operationId = canonicalRuntimeOperationId(request.operationId, `manual-reopen-failed-task-${currentGoal.revision}`);
        const actor = this.capability(operationId, previous.goalId, 'retry', currentGoal.revision);
        this.commit({ operationId, goalId: previous.goalId, allowedOperation: 'retry', expectedGoalRevision: currentGoal.revision,
          payload: jsonValue({ kind: 'runtime_manual_failed_task_reopened', manualOperationId: request.operationId,
            authorizationOperationId: request.authorizationOperationId, taskId: previous.taskId }) }, actor,
        (goal, intent) => ({ goal: { ...this.nextGoalRevision(goal, intent.submittedAt),
          taskMemberships: goal.taskMemberships.map((membership) => membership.taskId === previous.taskId
            ? { ...membership, lifecycle: 'pending' as const } : membership) },
          result: { taskId: previous.taskId, status: 'pending' },
          event: { type: 'runtime_manual_failed_task_reopened', manualOperationId: request.operationId, taskId: previous.taskId } }), fence);
      }
      const context = this.deriveRetryContext(request.operationId, previous, dispatchId, dispatchGeneration);
      start = this.planDispatchStart({ logicalOperationId: request.operationId, context, ownerAgentId: owner,
        adapterIdentity: registration.adapterIdentity, heartbeatIntervalMs: registration.heartbeatIntervalMs,
        timeoutOverrideMs: registration.timeoutOverrideMs, rootDispatchId: manual.rootDispatchId,
        retryOrdinal: manual.automaticRetryCount, manualGeneration: manual.manualGeneration });
      // The planned start and the manual saga precede the canonical queued child.
      this.updateManualControl(request.operationId, { successorContext: context }, fence);
      const queued = readDispatchAttemptRecord(this.paths, dispatchId, dispatchGeneration);
      if (queued === null) {
        const operationId = canonicalRuntimeOperationId(request.operationId, `manual-queue-${context.goalRevision}`);
        const actor = this.capability(operationId, context.goalId, 'create_dispatch', context.goalRevision);
        this.commit({ operationId, goalId: context.goalId, allowedOperation: 'create_dispatch', expectedGoalRevision: context.goalRevision,
          payload: jsonValue({ kind: 'runtime_manual_dispatch_queued', manualOperationId: request.operationId, context }) }, actor,
        (goal, intent, verifiedActor) => {
          this.assertManualStartReady(goal.goalId, context.taskId, context.unitId);
          this.assertContextBoundToGoal(goal, context);
          const latest = this.unitAttempts(previous).at(-1);
          if (!latest || !exactAttempt(latest, previous) || ['queued', 'running'].includes(latest.status)) throw new Error('manual_control_stale_or_active_previous');
          const createdAt = laterTimestamp(goal.updatedAt, verifiedActor.issuedAt);
          const attempt: DispatchAttemptRecord = {
            schemaVersion: 1, kind: 'dispatch_attempt', goalId: context.goalId, taskId: context.taskId, unitId: context.unitId,
            dispatchId, dispatchGeneration, status: 'queued', ownerAgentId: owner, adapterId: context.adapterCapability.adapterId,
            fence: { goalRevision: goal.revision, dispatchId, dispatchGeneration, executionPlanHash: context.executionPlanHash,
              executionPlanVersion: context.executionPlanVersion, issuedBy: mutationOperationReference(intent, verifiedActor), issuedAt: createdAt,
              invalidatedByOperationId: null, invalidatedAt: null }, result: null, createdAt, startedAt: null, lastHeartbeatAt: null, updatedAt: createdAt,
          };
          return { goal: this.nextGoalRevision(goal, createdAt), childWrites: [buildDispatchAttemptChildWrite(attempt)],
            result: jsonValue({ manualOperationId: request.operationId, context }),
            event: { type: 'runtime_manual_dispatch_queued', manualOperationId: request.operationId, dispatchId, dispatchGeneration } };
        }, fence);
      }
      const freshContext = this.deriveRetryContext(request.operationId, previous, dispatchId, dispatchGeneration);
      start = this.planDispatchStart({ logicalOperationId: request.operationId, context: freshContext, ownerAgentId: owner,
        adapterIdentity: registration.adapterIdentity, heartbeatIntervalMs: registration.heartbeatIntervalMs,
        timeoutOverrideMs: registration.timeoutOverrideMs, rootDispatchId: manual.rootDispatchId,
        retryOrdinal: manual.automaticRetryCount, manualGeneration: manual.manualGeneration });
      this.updateManualControl(request.operationId, { successorContext: freshContext }, fence);
    }
    this.renewSupervisorFence(fence);
    start = await this.executeAdapterStart(start.context, fence);
    this.renewSupervisorFence(fence);
    if (start.handle === null || start.startReceipt === null) throw new Error('manual_control_start_receipt_missing');
    this.markDispatchRunning({ operationId: request.operationId, context: start.context, handle: start.handle, supervisorFence: fence });
    this.projectDispatchRegistration({ context: start.context, handle: start.handle, adapterIdentity: start.adapterIdentity,
      heartbeatIntervalMs: start.heartbeatIntervalMs, timeoutOverrideMs: start.timeoutOverrideMs,
      rootDispatchId: manual.rootDispatchId, retryOrdinal: manual.automaticRetryCount, manualGeneration: manual.manualGeneration }, fence);
    this.markDispatchStartRegistered(start.context, fence);
    this.updateManualControl(request.operationId, { phase: 'registered', successorContext: start.context, startReceipt: start.startReceipt }, fence);
    manual = this.getManualControl(request.operationId)!;
    return manual;
  }

  private updateManualControl(operationId: string, changes: Partial<Pick<CanonicalManualControlSaga,
    'phase' | 'cancellationFences' | 'cancellationResult' | 'successorContext' | 'startReceipt'>>, fence: SupervisorFence): void {
    this.transactProjection((projection) => {
      const index = projection.manualControls.findIndex((saga) => saga.request.operationId === operationId);
      if (index < 0) throw new Error('manual_control_saga_missing');
      projection.manualControls[index] = { ...projection.manualControls[index]!, ...changes };
      return true;
    }, fence);
  }

  private verifyManualAuthorization(request: Omit<CanonicalManualControlRequest, 'supervisorFence'>, fence: SupervisorFence): void {
    this.renewSupervisorFence(fence);
    const goal = this.goal(request.previousContext.goalId);
    const receipt = this.committedReceipt(goal.goalId, request.authorizationOperationId, 'manualControl.authorization');
    this.renewSupervisorFence(fence);
    const payload = expectRecord(receipt.intent.payload, 'manualControl.authorization.payload');
    const actor = receipt.operationReference.actor;
    if (receipt.intent.allowedOperation !== request.kind || payload.kind !== 'runtime_manual_control_authorization'
      || payload.operationId !== request.operationId || payload.controlKind !== request.kind
      || !sameJson(validateDispatchContext(payload.previousContext, 'manualControl.authorization.previousContext'), request.previousContext)
      || payload.targetAgentId !== (request.targetAgentId ?? null)
      || !(actor.actorKind === 'administrator' && actor.bindingGeneration === goal.administratorBindingGeneration
        || actor.actorKind === 'coordinator' && actor.principalId === goal.coordinatorBinding.coordinatorAgentId
          && actor.bindingGeneration === goal.coordinatorBinding.bindingGeneration)) throw new Error('manual_control_authorization_mismatch');
  }

  private assertManualStartReady(goalId: string, taskId: string, unitId?: string): void {
    const goal = this.goal(goalId);
    const controls = readGoalControl(this.paths, goalId);
    if (goal.status !== 'open' || controls && controls.pause.state !== 'running') throw new Error('manual_control_goal_paused');
    if (controls?.gates.some((gate) => gate.taskId === taskId && (gate.state === 'open' || gate.resolution === 'rejected'))) {
      throw new Error('manual_control_decision_gate_blocked');
    }
    if (unitId !== undefined) {
      const membership = goal.taskMemberships.find((candidate) => candidate.taskId === taskId);
      if (!membership || !['pending', 'active', 'blocked', 'failed'].includes(membership.lifecycle)) throw new Error('manual_control_task_not_runnable');
      const plan = readCanonicalTaskPlan(this.paths, goalId, taskId);
      const unit = plan?.executionUnits.find((candidate) => candidate.id === unitId);
      if (!plan || !unit) throw new Error('manual_control_canonical_unit_missing');
      for (const dependencyId of unit.dependsOn) {
        const latest = this.unitAttempts({ goalId, taskId, unitId: dependencyId }).at(-1);
        if (!latest || latest.status !== 'success' || latest.fence.executionPlanHash !== plan.executionPlanHash
          || latest.fence.executionPlanVersion !== plan.executionPlanVersion) throw new Error('manual_control_unit_dependency_blocked');
      }
    }
  }

  acquireSupervisorLease(request: Readonly<{
    ownerToken: string;
    leaseDurationMs: number;
  }>): RuntimeSupervisorLeaseReceipt {
    const ownerToken = expectString(request.ownerToken, 'acquireSupervisorLease.ownerToken');
    const leaseDurationMs = expectSafeInteger(
      request.leaseDurationMs,
      'acquireSupervisorLease.leaseDurationMs',
      1,
    );
    return withCanonicalStoreLock(this.projectionLockFile, () => {
      const now = this.now();
      const currentLease = this.readSupervisorLease();
      if (currentLease !== null && Date.parse(currentLease.expiresAt) > Date.parse(now)) {
        throw new RuntimeSupervisorLeaseError(
          'lease_busy',
          `canonical supervisor authority is held by generation ${currentLease.fence.generation}`,
        );
      }
      const currentProjection = this.readProjection();
      const generation = (currentLease?.fence.generation ?? currentProjection.supervisorFence?.generation ?? 0) + 1;
      const fence = Object.freeze({ ownerToken, generation });
      const projection = validateRuntimeControlProjection({
        ...currentProjection,
        revision: currentProjection.revision + 1,
        supervisorFence: fence,
      }, this.projectionFile);
      writeCanonicalJsonFileAtomic(this.projectionFile, projection, validateRuntimeControlProjection);
      const receipt = validateRuntimeSupervisorLeaseReceipt({
        schemaVersion: 1,
        kind: 'runtime_supervisor_lease_receipt',
        authorityId: this.compositionIdentity.authorityId,
        receiptId: sha256Json({
          authorityId: this.compositionIdentity.authorityId,
          ownerToken,
          generation,
          acquiredAt: now,
          projectionRevision: projection.revision,
          projectionHash: sha256Json(projection),
        }),
        fence,
        acquiredAt: now,
        renewedAt: now,
        expiresAt: new Date(Date.parse(now) + leaseDurationMs).toISOString(),
        projectionRevision: projection.revision,
        projectionHash: sha256Json(projection),
      });
      this.writeSupervisorLease(receipt);
      return receipt;
    });
  }

  renewSupervisorLease(
    receiptValue: RuntimeSupervisorLeaseReceipt,
    leaseDurationMsValue: number,
  ): RuntimeSupervisorLeaseReceipt {
    const receipt = validateRuntimeSupervisorLeaseReceipt(receiptValue, 'renewSupervisorLease.receipt');
    const leaseDurationMs = expectSafeInteger(
      leaseDurationMsValue,
      'renewSupervisorLease.leaseDurationMs',
      1,
    );
    return withCanonicalStoreLock(this.projectionLockFile, () => {
      const currentProjection = this.readProjection();
      this.verifySupervisorLeaseUnderLock(receipt, currentProjection, 'renewSupervisorLease.receipt');
      const now = this.now();
      const renewed = validateRuntimeSupervisorLeaseReceipt({
        ...receipt,
        renewedAt: now,
        expiresAt: new Date(Date.parse(now) + leaseDurationMs).toISOString(),
        projectionRevision: currentProjection.revision,
        projectionHash: sha256Json(currentProjection),
      });
      this.writeSupervisorLease(renewed);
      return renewed;
    });
  }

  verifySupervisorLease(receiptValue: RuntimeSupervisorLeaseReceipt): SupervisorFence {
    const receipt = validateRuntimeSupervisorLeaseReceipt(receiptValue, 'verifySupervisorLease.receipt');
    return withCanonicalStoreLock(this.projectionLockFile, () => {
      this.verifySupervisorLeaseUnderLock(receipt, this.readProjection(), 'verifySupervisorLease.receipt');
      return receipt.fence;
    });
  }

  releaseSupervisorLease(receiptValue: RuntimeSupervisorLeaseReceipt): void {
    const receipt = validateRuntimeSupervisorLeaseReceipt(receiptValue, 'releaseSupervisorLease.receipt');
    withCanonicalStoreLock(this.projectionLockFile, () => {
      this.verifySupervisorLeaseUnderLock(receipt, this.readProjection(), 'releaseSupervisorLease.receipt');
      fs.unlinkSync(this.compositionIdentity.supervisorLeaseFile);
    });
  }
  planDispatchStart(planValue: CanonicalDispatchStartPlan): CanonicalDispatchStartSaga {
    const logicalOperationId = expectString(planValue.logicalOperationId, 'planDispatchStart.logicalOperationId');
    const planned = validateCanonicalDispatchStartSaga({
      ...planValue,
      logicalOperationId,
      adapterOperationKey: canonicalRuntimeOperationId(
        logicalOperationId,
        `adapter-start-${planValue.context.dispatchId}-${planValue.context.dispatchGeneration}`,
      ),
      phase: 'planned',
      startAbsenceProof: null,
      startReceipt: null,
      startSupervisorFence: null,
      handle: null,
      startInvokedAt: null,
      startReturnedAt: null,
    }, 'planDispatchStart');
    if (!sameRuntimeAdapterCompositionIdentity(planned.adapterIdentity, this.startAdapterIdentity)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'planDispatchStart.adapterIdentity',
        'selected adapter does not match the immutable start authority composition',
      );
    }
    this.transactProjection((projection) => {
      const existing = projection.starts.find((candidate) =>
        candidate.context.dispatchId === planned.context.dispatchId
        && candidate.context.dispatchGeneration === planned.context.dispatchGeneration);
      if (existing) {
        if (
          existing.logicalOperationId === planned.logicalOperationId
          && existing.adapterOperationKey === planned.adapterOperationKey
          && sameRuntimeAdapterCompositionIdentity(existing.adapterIdentity, planned.adapterIdentity)
          && sameJson(existing.context, planned.context)
          && existing.ownerAgentId === planned.ownerAgentId
          && existing.heartbeatIntervalMs === planned.heartbeatIntervalMs
          && existing.timeoutOverrideMs === planned.timeoutOverrideMs
          && existing.rootDispatchId === planned.rootDispatchId
          && existing.retryOrdinal === planned.retryOrdinal
          && (existing.manualGeneration ?? 0) === (planned.manualGeneration ?? 0)
        ) return false;
        if (
          existing.phase === 'planned'
          && existing.logicalOperationId === planned.logicalOperationId
          && sameRuntimeAdapterCompositionIdentity(existing.adapterIdentity, planned.adapterIdentity)
          && existing.ownerAgentId === planned.ownerAgentId
          && existing.heartbeatIntervalMs === planned.heartbeatIntervalMs
          && existing.timeoutOverrideMs === planned.timeoutOverrideMs
          && existing.rootDispatchId === planned.rootDispatchId
          && existing.retryOrdinal === planned.retryOrdinal
          && (existing.manualGeneration ?? 0) === (planned.manualGeneration ?? 0)
          && [null, 'queued'].includes(
            readDispatchAttemptRecord(
              this.paths,
              existing.context.dispatchId,
              existing.context.dispatchGeneration,
            )?.status ?? null,
          )
        ) {
          Object.assign(existing, planned);
          return true;
        }
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'planDispatchStart',
          'dispatch generation is already bound to a different exact start operation',
        );
      }
      projection.starts.push({ ...planned });
      return true;
    });
    return this.getDispatchStart(planned.context.dispatchId, planned.context.dispatchGeneration)!;
  }

  getDispatchStart(dispatchIdValue: string, dispatchGenerationValue: number): CanonicalDispatchStartSaga | null {
    const dispatchId = expectString(dispatchIdValue, 'getDispatchStart.dispatchId');
    const dispatchGeneration = expectSafeInteger(
      dispatchGenerationValue,
      'getDispatchStart.dispatchGeneration',
      1,
    );
    return this.readProjection().starts.find((start) =>
      start.context.dispatchId === dispatchId
      && start.context.dispatchGeneration === dispatchGeneration) ?? null;
  }

  listRecoverableDispatchStarts(): readonly CanonicalDispatchStartSaga[] {
    return Object.freeze(this.readProjection().starts
      .filter((start) => start.phase !== 'registered')
      .sort((left, right) => left.context.goalId.localeCompare(right.context.goalId)
        || left.context.taskId.localeCompare(right.context.taskId)
        || left.context.unitId.localeCompare(right.context.unitId)
        || left.context.dispatchGeneration - right.context.dispatchGeneration));
  }

  claimDispatchStart(
    contextValue: DispatchContext,
    supervisorFence: SupervisorFence,
  ): CanonicalDispatchStartSaga {
    const context = validateDispatchContext(contextValue, 'claimDispatchStart.context');
    this.coordinator.recoverGoal(context.goalId);
    const attempt = this.readExactAttempt(context);
    this.assertLatestActive(context, attempt, false);
    const goal = this.goal(context.goalId);
    this.assertContextBoundToGoal(goal, context);
    this.assertManualStartReady(context.goalId, context.taskId);
    if (attempt.status !== 'queued') {
      throw new CanonicalSchemaError('invalid_canonical', 'claimDispatchStart.context', 'only an exact queued attempt can start');
    }
    const plannedStart = this.getDispatchStart(context.dispatchId, context.dispatchGeneration);
    if (
      plannedStart === null
      || goal.revision < attempt.fence.goalRevision
      || context.goalRevision !== goal.revision
      || context.factsSourceRevision !== goal.revision
      || !dependencySnapshotMatchesGoal(goal, context)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'claimDispatchStart.context',
        'must bind a fresh complete fact receipt for the current Goal immediately before adapter invocation',
      );
    }
    const startAuthority = this.capability(
      adapterInvocationAuthorityOperationId(plannedStart.adapterOperationKey, supervisorFence),
      context.goalId,
      'create_dispatch',
      goal.revision,
    );
    const invokedAt = this.now();
    if (Date.parse(invokedAt) < Date.parse(attempt.createdAt)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'claimDispatchStart.invokedAt',
        'cannot precede the canonical queued attempt',
      );
    }
    const membership = goal.taskMemberships.find((candidate) => candidate.taskId === context.taskId);
    if (
      membership === undefined
      || startAuthority.actorKind !== 'coordinator'
      || startAuthority.principalId !== goal.coordinatorBinding.coordinatorAgentId
      || startAuthority.bindingGeneration !== goal.coordinatorBinding.bindingGeneration
      || Date.parse(startAuthority.issuedAt) > Date.parse(invokedAt)
      || Date.parse(startAuthority.expiresAt) <= Date.parse(invokedAt)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'claimDispatchStart.actor',
        'must be a fresh current coordinator authority for the exact start operation',
      );
    }
    this.transactProjection((projection) => {
      const existing = projection.starts.find((candidate) => exactAttempt(attempt, candidate.context));
      if (!existing) {
        throw new CanonicalSchemaError('invalid_canonical', 'claimDispatchStart.context', 'durable start plan is missing');
      }
      if (existing.phase === 'starting' || existing.phase === 'started' || existing.phase === 'registered') return false;
      existing.phase = 'starting';
      existing.startAbsenceProof = null;
      existing.startInvokedAt = invokedAt;
      existing.startSupervisorFence = validateSupervisorFence(
        supervisorFence,
        'claimDispatchStart.supervisorFence',
      );
      return true;
    }, supervisorFence);
    return this.getDispatchStart(context.dispatchId, context.dispatchGeneration)!;
  }
  async executeAdapterStart(
    contextValue: DispatchContext,
    supervisorFenceValue: SupervisorFence,
  ): Promise<CanonicalDispatchStartSaga> {
    const context = validateDispatchContext(contextValue, 'executeAdapterStart.context');
    const supervisorFence = validateSupervisorFence(
      supervisorFenceValue,
      'executeAdapterStart.supervisorFence',
    );
    let saga = this.getDispatchStart(context.dispatchId, context.dispatchGeneration);
    if (saga === null || !sameJson(saga.context, context)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'executeAdapterStart.context',
        'exact durable start plan is unavailable',
      );
    }
    const authorityIdentity = validateRuntimeAdapterCompositionIdentity(
      this.startAuthority.getCompositionIdentity(),
      'executeAdapterStart.startAuthority.identity',
    );
    if (
      !sameRuntimeAdapterCompositionIdentity(authorityIdentity, this.startAdapterIdentity)
      || !sameRuntimeAdapterCompositionIdentity(authorityIdentity, saga.adapterIdentity)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'executeAdapterStart.startAuthority.identity',
        'selected adapter and immutable start authority composition differ',
      );
    }
    if (saga.phase === 'planned') {
      saga = this.claimDispatchStart(context, supervisorFence);
    }
    if (saga.phase !== 'starting') return saga;

    const inspectionRequest = Object.freeze({
      operationKey: saga.adapterOperationKey,
      adapterIdentity: saga.adapterIdentity,
      currentFence: supervisorFence,
    });
    const inspection = validateRuntimeStartInspection(
      await this.startAuthority.inspectStart(inspectionRequest),
      inspectionRequest,
      'executeAdapterStart.inspection',
    );
    this.acceptSupervisorFence(supervisorFence, 'executeAdapterStart.postInspectionLease');
    if (Date.parse(inspection.inspectedAt) > Date.parse(this.now())) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'executeAdapterStart.inspection.inspectedAt',
        'must be causally bounded by the local exact inspection',
      );
    }

    let receipt: RuntimeStartReceipt;
    let recovered: boolean;
    if (inspection.kind === 'runtime-started-inspection') {
      if (saga.startAbsenceProof === null) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'executeAdapterStart.inspection',
          'started inspection lacks the durable proof and invocation claim that authorized it',
        );
      }
      receipt = inspection.receipt;
      recovered = true;
    } else {
      this.coordinator.recoverGoal(context.goalId);
      const currentGoal = this.goal(context.goalId);
      this.assertManualStartReady(context.goalId, context.taskId);
      const membership = currentGoal.taskMemberships.find((candidate) =>
        candidate.taskId === context.taskId);
      const invocationAuthority = this.capability(
        adapterInvocationAuthorityOperationId(saga.adapterOperationKey, supervisorFence),
        context.goalId,
        'create_dispatch',
        currentGoal.revision,
      );
      const invocationAt = this.now();
      if (
        context.goalRevision !== currentGoal.revision
        || context.factsSourceRevision !== currentGoal.revision
        || !dependencySnapshotMatchesGoal(currentGoal, context)
        || membership === undefined
        || invocationAuthority.actorKind !== 'coordinator'
        || invocationAuthority.principalId !== currentGoal.coordinatorBinding.coordinatorAgentId
        || invocationAuthority.bindingGeneration !== currentGoal.coordinatorBinding.bindingGeneration
        || Date.parse(invocationAuthority.issuedAt) > Date.parse(invocationAt)
        || Date.parse(invocationAuthority.expiresAt) <= Date.parse(invocationAt)
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'executeAdapterStart.authority',
          'fresh complete facts and current coordinator authority are required before a repeat adapter call',
        );
      }
      this.transactProjection((projection) => {
        const existing = projection.starts.find((candidate) =>
          candidate.context.dispatchId === context.dispatchId
          && candidate.context.dispatchGeneration === context.dispatchGeneration);
        if (
          !existing
          || existing.phase !== 'starting'
          || !sameJson(existing.context, context)
          || !sameRuntimeAdapterCompositionIdentity(existing.adapterIdentity, authorityIdentity)
        ) {
          throw new CanonicalSchemaError(
            'invalid_canonical',
            'executeAdapterStart.absenceProof',
            'exact claimed start changed before proof persistence',
          );
        }
        const rebound = validateCanonicalDispatchStartSaga({
          ...existing,
          startAbsenceProof: inspection,
          startSupervisorFence: supervisorFence,
          startInvokedAt: invocationAt,
        }, 'executeAdapterStart.absenceProof');
        existing.startAbsenceProof = rebound.startAbsenceProof;
        existing.startSupervisorFence = rebound.startSupervisorFence;
        existing.startInvokedAt = rebound.startInvokedAt;
        return true;
      }, supervisorFence);
      saga = this.getDispatchStart(context.dispatchId, context.dispatchGeneration)!;
      const currentAuthorityIdentity = validateRuntimeAdapterCompositionIdentity(
        this.startAuthority.getCompositionIdentity(),
        'executeAdapterStart.preInvocationIdentity',
      );
      if (
        !sameRuntimeAdapterCompositionIdentity(currentAuthorityIdentity, authorityIdentity)
        || !sameRuntimeAdapterCompositionIdentity(currentAuthorityIdentity, saga.adapterIdentity)
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'executeAdapterStart.preInvocationIdentity',
          'start authority composition changed after the durable absence proof',
        );
      }
      const startRequest: RuntimeStartRequest = Object.freeze({
        operationKey: saga.adapterOperationKey,
        context,
        fence: Object.freeze({
          goalRevision: context.goalRevision,
          factsSchemaVersion: context.factsSchemaVersion,
          factsSourceRevision: context.factsSourceRevision,
          factsSnapshotHash: context.factsSnapshotHash,
          supervisorFence,
        }),
      });
      const finalInvocationAt = this.now();
      if (
        Date.parse(invocationAuthority.issuedAt) > Date.parse(finalInvocationAt)
        || Date.parse(invocationAuthority.expiresAt) <= Date.parse(finalInvocationAt)
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'executeAdapterStart.authority',
          'Coordinator invocation authority expired before the adapter start boundary',
        );
      }
      receipt = await this.startAuthority.start(startRequest);
      this.acceptSupervisorFence(supervisorFence, 'executeAdapterStart.postInvocationLease');
      recovered = false;
    }
    const validatedReceipt = validateRuntimeStartReceipt(receipt, 'executeAdapterStart.receipt');
    if (
      !sameRuntimeAdapterCompositionIdentity(validatedReceipt.adapterIdentity, saga.adapterIdentity)
      || (!recovered && Date.parse(validatedReceipt.completedAt) > Date.parse(this.now()))
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'executeAdapterStart.receipt',
        'must preserve the exact adapter identity and local invocation bounds',
      );
    }
    return this.recordDispatchStartResult(context, validatedReceipt, supervisorFence);
  }

  recordDispatchStartResult(
    contextValue: DispatchContext,
    receiptValue: RuntimeStartReceipt,
    supervisorFence?: SupervisorFence,
  ): CanonicalDispatchStartSaga {
    const context = validateDispatchContext(contextValue, 'recordDispatchStartResult.context');
    const receipt = validateRuntimeStartReceipt(receiptValue, 'recordDispatchStartResult.receipt');
    const handle = receipt.handle;
    const queued = this.readExactAttempt(context);
    if (
      Date.parse(receipt.invokedAt) < Date.parse(queued.createdAt)
      || receipt.fence.goalRevision !== context.goalRevision
      || receipt.fence.factsSchemaVersion !== context.factsSchemaVersion
      || receipt.fence.factsSourceRevision !== context.factsSourceRevision
      || receipt.fence.factsSnapshotHash !== context.factsSnapshotHash
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'recordDispatchStartResult.receipt',
        'does not preserve the causal queue and exact Goal/fact-source fence',
      );
    }
    this.transactProjection((projection) => {
      const existing = projection.starts.find((candidate) =>
        candidate.context.dispatchId === context.dispatchId
        && candidate.context.dispatchGeneration === context.dispatchGeneration);
      if (!existing || !sameJson(existing.context, context)) {
        throw new CanonicalSchemaError('invalid_canonical', 'recordDispatchStartResult.context', 'exact durable start is missing');
      }
      if (existing.phase === 'started' || existing.phase === 'registered') {
        if (sameJson(existing.startReceipt, receipt)) return false;
        throw new CanonicalSchemaError('invalid_canonical', 'recordDispatchStartResult.receipt', 'durable start receipt changed');
      }
      if (existing.phase !== 'starting') {
        throw new CanonicalSchemaError('invalid_canonical', 'recordDispatchStartResult.phase', 'start was not durably claimed');
      }
      validateCanonicalDispatchStartSaga({
        ...existing,
        phase: 'started',
        startReceipt: receipt,
        handle,
        startInvokedAt: receipt.invokedAt,
        startReturnedAt: receipt.completedAt,
      }, 'recordDispatchStartResult');
      existing.phase = 'started';
      existing.startReceipt = receipt;
      existing.handle = handle;
      existing.startInvokedAt = receipt.invokedAt;
      existing.startReturnedAt = receipt.completedAt;
      return true;
    }, supervisorFence);
    return this.getDispatchStart(context.dispatchId, context.dispatchGeneration)!;
  }

  markDispatchStartRegistered(
    contextValue: DispatchContext,
    supervisorFence?: SupervisorFence,
  ): CanonicalDispatchStartSaga {
    const context = validateDispatchContext(contextValue, 'markDispatchStartRegistered.context');
    this.transactProjection((projection) => {
      const existing = projection.starts.find((candidate) =>
        candidate.context.dispatchId === context.dispatchId
        && candidate.context.dispatchGeneration === context.dispatchGeneration);
      if (!existing || !sameJson(existing.context, context) || existing.handle === null) {
        throw new CanonicalSchemaError('invalid_canonical', 'markDispatchStartRegistered.context', 'started saga is unavailable');
      }
      const registration = projection.registrations.find((candidate) =>
        candidate.context.dispatchId === context.dispatchId
        && candidate.context.dispatchGeneration === context.dispatchGeneration);
      if (
        !registration
        || !sameJson(registration.handle, existing.handle)
        || !sameRuntimeAdapterCompositionIdentity(registration.adapterIdentity, existing.adapterIdentity)
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'markDispatchStartRegistered.context',
          'exact canonical registration must precede saga completion',
        );
      }
      if (existing.phase === 'registered') return false;
      if (existing.phase !== 'started') {
        throw new CanonicalSchemaError('invalid_canonical', 'markDispatchStartRegistered.phase', 'start result is not durable');
      }
      existing.phase = 'registered';
      return true;
    }, supervisorFence);
    return this.getDispatchStart(context.dispatchId, context.dispatchGeneration)!;
  }
  enumerateActiveDispatches(fence: SupervisorFence): readonly RuntimeCanonicalDispatch[] {
    this.acceptSupervisorFence(fence, 'enumerateActiveDispatches.fence');
    const projection = this.readProjection();
    const attempts = listDispatchAttemptRecords(this.paths);
    const latestByAssignment = new Map<string, DispatchAttemptRecord>();
    for (const attempt of attempts) {
      const key = `${attempt.goalId}\u0000${attempt.taskId}\u0000${attempt.unitId}`;
      const current = latestByAssignment.get(key);
      if (!current || attempt.dispatchGeneration > current.dispatchGeneration) {
        latestByAssignment.set(key, attempt);
      }
    }
    return Object.freeze(projection.registrations
      .filter((registration) => {
        const latest = latestByAssignment.get(
          `${registration.context.goalId}\u0000${registration.context.taskId}\u0000${registration.context.unitId}`,
        );
        return latest !== undefined
          && (latest.status === 'queued' || latest.status === 'running' || latest.status === 'invalidated');
      })
      .filter((registration) => attempts.some((attempt) => exactAttempt(attempt, registration.context)))
      .map((registration): RuntimeCanonicalDispatch => {
        const latest = latestByAssignment.get(
          `${registration.context.goalId}\u0000${registration.context.taskId}\u0000${registration.context.unitId}`,
        )!;
        if (latest.status !== 'invalidated' || !exactAttempt(latest, registration.context)
          || this.isManualDispatchFenced(registration.context)) return registration;
        const cancellation = projection.cancellations.find((record) =>
          exactAttempt(latest, record.context));
        return {
          ...registration,
          recovery: {
            deadlineAt: latest.fence.invalidatedAt!,
            lastHeartbeatAt: latest.lastHeartbeatAt ?? latest.startedAt ?? registration.handle.startedAt,
            cancellationResult: cancellation?.result ?? null,
          },
        };
      })
      .sort((left, right) => left.context.goalId.localeCompare(right.context.goalId)
        || left.context.taskId.localeCompare(right.context.taskId)
        || left.context.unitId.localeCompare(right.context.unitId)
        || left.context.dispatchGeneration - right.context.dispatchGeneration));
  }

  projectDispatchRegistration(
    registrationValue: ManualCanonicalDispatch,
    supervisorFence?: SupervisorFence,
  ): void {
    const requestedContext = validateDispatchContext(
      registrationValue.context,
      'projectDispatchRegistration.context',
    );
    const saga = this.getDispatchStart(
      requestedContext.dispatchId,
      requestedContext.dispatchGeneration,
    );
    const currentProjection = this.readProjection();
    const existingProjected = currentProjection.registrations.find((candidate) =>
      candidate.context.dispatchId === requestedContext.dispatchId
      && candidate.context.dispatchGeneration === requestedContext.dispatchGeneration);
    if (existingProjected) {
      const { recovery: _recovery, ...candidate } = registrationValue;
      if (sameJson(existingProjected, candidate)) return;
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'projectDispatchRegistration',
        'canonical registration identity changed',
      );
    }
    const validatedRegistrations = validateRuntimeControlProjection({
      ...currentProjection,
      registrations: [...currentProjection.registrations, registrationValue],
    }, 'projectDispatchRegistration').registrations;
    const validatedRegistration = validatedRegistrations.find((candidate) =>
      candidate.context.dispatchId === requestedContext.dispatchId
      && candidate.context.dispatchGeneration === requestedContext.dispatchGeneration)!;
    const { recovery: _recovery, ...registration } = validatedRegistration;
    const attempt = this.readExactAttempt(registration.context);
    if (attempt.status !== 'queued' && attempt.status !== 'running' && attempt.status !== 'invalidated') {
      throw new CanonicalSchemaError('invalid_canonical', 'projectDispatchRegistration.context', 'dispatch is not canonical runtime lineage');
    }
    if (
      saga === null
      || (saga.phase !== 'started' && saga.phase !== 'registered')
      || saga.handle === null
      || !sameJson(saga.context, registration.context)
      || !sameJson(saga.handle, registration.handle)
      || !sameRuntimeAdapterCompositionIdentity(saga.adapterIdentity, registration.adapterIdentity)
      || saga.heartbeatIntervalMs !== registration.heartbeatIntervalMs
      || saga.timeoutOverrideMs !== registration.timeoutOverrideMs
      || saga.rootDispatchId !== registration.rootDispatchId
      || saga.retryOrdinal !== registration.retryOrdinal
      || (saga.manualGeneration ?? 0) !== (registration.manualGeneration ?? 0)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'projectDispatchRegistration',
        'must exactly match the durable started saga and immutable timing lineage',
      );
    }
    if (registration.retryOrdinal === 1) {
      const root = this.readProjection().registrations.find((candidate) =>
        candidate.retryOrdinal === 0
        && candidate.context.dispatchId === registration.rootDispatchId
        && exactAssignment(candidate.context, registration.context));
      if (
        !root
        || !sameRuntimeAdapterCompositionIdentity(root.adapterIdentity, registration.adapterIdentity)
        || root.heartbeatIntervalMs !== registration.heartbeatIntervalMs
        || root.timeoutOverrideMs !== registration.timeoutOverrideMs
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'projectDispatchRegistration',
          'retry requires its exact root registration and timing policy',
        );
      }
    }
    this.transactProjection((projection) => {
      const existing = projection.registrations.find((candidate) =>
        exactAttempt({
          ...attempt,
          dispatchId: candidate.context.dispatchId,
          dispatchGeneration: candidate.context.dispatchGeneration,
          goalId: candidate.context.goalId,
          taskId: candidate.context.taskId,
          unitId: candidate.context.unitId,
        }, registration.context));
      if (existing) {
        if (sameJson(existing, registration)) return false;
        throw new CanonicalSchemaError('invalid_canonical', 'projectDispatchRegistration', 'canonical registration identity changed');
      }
      projection.registrations.push(registration);
      return true;
    }, supervisorFence);
  }
  createInitialDispatch(request: CanonicalInitialDispatchRequest): CanonicalDispatchCommitDisposition {
    const context = validateDispatchContext(request.context, 'createInitialDispatch.context');
    const ownerAgentId = expectString(request.ownerAgentId, 'createInitialDispatch.ownerAgentId');
    const saga = this.getDispatchStart(context.dispatchId, context.dispatchGeneration);
    if (
      saga === null
      || saga.retryOrdinal !== 0
      || saga.logicalOperationId !== request.operationId
      || saga.ownerAgentId !== ownerAgentId
      || !sameJson(saga.context, context)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'createInitialDispatch',
        'requires the exact durable initial start plan before queueing',
      );
    }
    this.coordinator.recoverGoal(context.goalId);
    const existing = readDispatchAttemptRecord(this.paths, context.dispatchId, context.dispatchGeneration);
    if (existing !== null && !exactAttempt(existing, context)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'createInitialDispatch.context',
        'dispatch identity is already bound to a different canonical assignment',
      );
    }
    const logicalOperationId = canonicalRuntimeOperationId(request.operationId, 'queue-initial');
    const expectedGoalRevision = existing?.fence.goalRevision ?? context.goalRevision;
    if (existing === null && this.goal(context.goalId).revision !== context.goalRevision) {
      throw new MutationCoordinatorError(
        'planned_goal_invalid',
        'initial dispatch facts must be regenerated for the live Goal revision',
      );
    }
    const operationId = canonicalRuntimeOperationId(
      logicalOperationId,
      `goal-revision-${expectedGoalRevision}`,
    );
    const actor = this.capability(operationId, context.goalId, 'create_dispatch', expectedGoalRevision);
    const outcome = this.commit(
      {
        operationId,
        goalId: context.goalId,
        allowedOperation: 'create_dispatch',
        expectedGoalRevision,
        payload: jsonValue({
          kind: 'runtime_initial_dispatch_queued',
          logicalOperationId,
          factsSourceRevision: context.factsSourceRevision,
          factsSnapshotHash: context.factsSnapshotHash,
          context,
          ownerAgentId,
        }),
      },
      actor,
      (goal, intent, verifiedActor) => {
        if (goal.revision !== context.goalRevision || context.factsSourceRevision !== context.goalRevision) {
          throw new CanonicalSchemaError(
            'invalid_canonical',
            'createInitialDispatch.context',
            'queue must consume the exact Goal and complete fact-source revision',
          );
        }
        this.assertContextBoundToGoal(goal, context);
        const lineage = this.unitAttempts(context);
        if (lineage.some((attempt) => !exactAttempt(attempt, context))) {
          throw new CanonicalSchemaError(
            'invalid_canonical',
            'createInitialDispatch.context',
            'another dispatch generation is already bound to this execution unit',
          );
        }
        const createdAt = laterTimestamp(goal.updatedAt, verifiedActor.issuedAt);
        const attempt: DispatchAttemptRecord = {
          schemaVersion: 1,
          kind: 'dispatch_attempt',
          goalId: context.goalId,
          taskId: context.taskId,
          unitId: context.unitId,
          dispatchId: context.dispatchId,
          dispatchGeneration: context.dispatchGeneration,
          status: 'queued',
          ownerAgentId,
          adapterId: context.adapterCapability.adapterId,
          fence: {
            goalRevision: goal.revision,
            dispatchId: context.dispatchId,
            dispatchGeneration: context.dispatchGeneration,
            executionPlanHash: context.executionPlanHash,
            executionPlanVersion: context.executionPlanVersion,
            issuedBy: mutationOperationReference(intent, verifiedActor),
            issuedAt: createdAt,
            invalidatedByOperationId: null,
            invalidatedAt: null,
          },
          result: null,
          createdAt,
          startedAt: null,
          lastHeartbeatAt: null,
          updatedAt: createdAt,
        };
        return {
          goal: this.nextGoalRevision(goal, createdAt),
          childWrites: [buildDispatchAttemptChildWrite(attempt)],
          result: jsonValue({
            logicalOperationId,
            physicalOperationId: operationId,
            factsSourceRevision: context.factsSourceRevision,
            factsSnapshotHash: context.factsSnapshotHash,
            context,
            status: 'queued',
          }),
          event: {
            type: 'runtime_initial_dispatch_queued',
            logicalOperationId,
            dispatchId: context.dispatchId,
            dispatchGeneration: context.dispatchGeneration,
          },
        };
      },
    );
    const queued = this.readExactAttempt(context);
    if (queued.status !== 'queued' && queued.status !== 'running') {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'createInitialDispatch.context',
        'initial dispatch did not converge to queued or running',
      );
    }
    return outcome.deduplicated ? 'deduplicated' : 'committed';
  }

  markDispatchRunning(request: CanonicalRunningDispatchRequest): CanonicalDispatchCommitDisposition {
    const context = validateDispatchContext(request.context, 'markDispatchRunning.context');
    const handle = validateAdapterDispatchHandle(request.handle, 'markDispatchRunning.handle');
    if (request.supervisorFence !== undefined) {
      this.acceptSupervisorFence(request.supervisorFence, 'markDispatchRunning.supervisorFence');
    }
    assertRuntimeIdentity(handle, {
      adapterId: context.adapterCapability.adapterId,
      handleId: handle.handleId,
      goalId: context.goalId,
      taskId: context.taskId,
      unitId: context.unitId,
      dispatchId: context.dispatchId,
      dispatchGeneration: context.dispatchGeneration,
    }, 'markDispatchRunning.handle');
    if (
      handle.repositoryId !== context.repositoryBinding.repositoryId
      || handle.worktreeId !== context.worktreeBinding.worktreeId
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'markDispatchRunning.handle',
        'must preserve the exact repository and worktree bindings',
      );
    }
    this.coordinator.recoverGoal(context.goalId);
    const queued = this.readExactAttempt(context);
    if (
      queued.status !== 'queued'
      && !(queued.status === 'running' && queued.startedAt === handle.startedAt)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'markDispatchRunning.context',
        'dispatch is not the exact queued or already-running generation',
      );
    }
    if (Date.parse(handle.startedAt) < Date.parse(queued.createdAt)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'markDispatchRunning.handle.startedAt',
        'cannot precede the canonical queued attempt',
      );
    }
    const saga = this.getDispatchStart(context.dispatchId, context.dispatchGeneration);
    if (
      saga === null
      || (saga.phase !== 'started' && saga.phase !== 'registered')
      || saga.logicalOperationId !== request.operationId
      || !sameJson(saga.handle, handle)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'markDispatchRunning',
        'requires the exact durable adapter start result',
      );
    }
    if (queued.status === 'running') return 'deduplicated';
    const runningKind = this.readProjection().manualControls.some((manual) => manual.request.operationId === saga.logicalOperationId)
      ? 'runtime_manual_dispatch_running'
      : saga.retryOrdinal === 0 ? 'runtime_initial_dispatch_running' : 'runtime_retry_dispatch_started';
    const logicalOperationId = canonicalRuntimeOperationId(request.operationId, 'running-dispatch');
    for (let attemptNumber = 0; attemptNumber < 8; attemptNumber += 1) {
      const expectedGoalRevision = this.goal(context.goalId).revision;
      const operationId = canonicalRuntimeOperationId(
        logicalOperationId,
        `goal-revision-${expectedGoalRevision}`,
      );
      const actor = this.capability(operationId, context.goalId, 'record_heartbeat', expectedGoalRevision);
      try {
        const outcome = this.commit(
          {
            operationId,
            goalId: context.goalId,
            allowedOperation: 'record_heartbeat',
            expectedGoalRevision,
            payload: jsonValue({
              kind: runningKind,
              logicalOperationId,
              context,
              handle,
            }),
          },
          actor,
          (goal) => {
            this.assertContextBoundToGoal(goal, context);
            const current = this.readExactAttempt(context);
            if (current.status !== 'queued') {
              throw new CanonicalSchemaError(
                'invalid_canonical',
                'markDispatchRunning.context',
                'dispatch is no longer queued',
              );
            }
            const running: DispatchAttemptRecord = {
              ...current,
              status: 'running',
              startedAt: handle.startedAt,
              lastHeartbeatAt: handle.startedAt,
              updatedAt: laterTimestamp(current.updatedAt, handle.startedAt),
            };
            return {
              goal: {
                ...this.nextGoalRevision(goal, running.updatedAt),
                taskMemberships: goal.taskMemberships.map((membership) => membership.taskId === context.taskId
                  ? { ...membership, lifecycle: 'active' as const }
                  : { ...membership }),
              },
              childWrites: [buildDispatchAttemptChildWrite(running, current)],
              result: jsonValue({ logicalOperationId, context, handle, status: 'running' }),
              event: {
                type: runningKind,
                logicalOperationId,
                dispatchId: context.dispatchId,
                dispatchGeneration: context.dispatchGeneration,
                handleId: handle.handleId,
              },
            };
          },
          request.supervisorFence,
        );
        const running = this.readExactAttempt(context);
        if (running.status !== 'running' || running.startedAt !== handle.startedAt) {
          throw new CanonicalSchemaError(
            'invalid_canonical',
            'markDispatchRunning.context',
            'running CAS did not preserve the exact adapter handle start',
          );
        }
        return outcome.deduplicated ? 'deduplicated' : 'committed';
      } catch (error) {
        if (!(error instanceof MutationCoordinatorError) || error.code !== 'planned_goal_invalid') throw error;
        this.coordinator.recoverGoal(context.goalId);
        const current = this.readExactAttempt(context);
        if (current.status === 'running' && current.startedAt === handle.startedAt) return 'deduplicated';
        if (current.status !== 'queued') throw error;
      }
    }
    throw new MutationCoordinatorError(
      'planned_goal_invalid',
      `Logical start operation ${logicalOperationId} did not converge after revision-scoped rebases`,
    );
  }

  authorizeEffect(claimValue: RuntimeEffectClaim): void {
    const claim = validateRuntimeControlProjection({
      ...this.initialProjection(),
      effects: [{
        claim: claimValue,
        authorizedAt: null,
        status: 'authorized',
        claimReceipt: null,
        acknowledgement: null,
        committedReceiptRef: null,
      }],
    }, 'authorizeEffect').effects[0]!.claim;
    if (!this.isActiveDispatch(claim.context)) {
      throw new CanonicalSchemaError('invalid_canonical', 'authorizeEffect.claim', 'requires an active canonical generation');
    }
    assertRuntimeIdentity(claim.handle, {
      adapterId: claim.context.adapterCapability.adapterId,
      handleId: claim.handle.handleId,
      goalId: claim.context.goalId,
      taskId: claim.context.taskId,
      unitId: claim.context.unitId,
      dispatchId: claim.context.dispatchId,
      dispatchGeneration: claim.context.dispatchGeneration,
    }, 'authorizeEffect.claim');
    if (
      !exactAssignment(claim.effect, claim.context)
      || claim.effect.dispatchId !== claim.context.dispatchId
      || claim.effect.dispatchGeneration !== claim.context.dispatchGeneration
    ) {
      throw new CanonicalSchemaError('invalid_canonical', 'authorizeEffect.effect', 'does not match its dispatch claim');
    }
    const duplicateEffectIdentity = this.readProjection().effects.find((record) =>
      record.claim.claimId !== claim.claimId
      && sameJson(record.claim.effect, claim.effect));
    if (duplicateEffectIdentity !== undefined) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'authorizeEffect.effect',
        'full effect identity is already durably bound to another immutable claim',
      );
    }
    const existingProjection = this.readProjection().effects.find((record) =>
      record.claim.claimId === claim.claimId);
    let authorizedAt = existingProjection?.authorizedAt ?? this.now();
    const claimHash = sha256Json(claim);
    const authorizationOperationId = canonicalRuntimeOperationId(claim.claimId, 'effect-authorization');
    const committedAuthorization = this.coordinator.getCommittedReceipt(
      claim.context.goalId,
      authorizationOperationId,
    );
    if (committedAuthorization !== null) {
      const receipt = this.committedReceipt(
        claim.context.goalId,
        authorizationOperationId,
        'authorizeEffect.committedAuthorization',
      );
      const authorizationResult = expectRecord(
        receipt.result,
        'authorizeEffect.committedAuthorization',
      );
      authorizedAt = expectIsoTimestamp(
        authorizationResult.authorizedAt,
        'authorizeEffect.committedAuthorization.authorizedAt',
      );
      if (
        authorizationResult.claimId !== claim.claimId
        || authorizationResult.claimHash !== claimHash
        || receipt.intent.allowedOperation !== 'acknowledge_effect'
        || !sameJson(receipt.intent.payload, jsonValue({
          kind: 'runtime_effect_authorization',
          claim,
          claimHash,
          authorizedAt,
        }))
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'authorizeEffect.committedAuthorization',
          'does not bind the exact effect claim, request, and authorization projection',
        );
      }
      this.projectEffectAuthorization(claim, authorizedAt);
    } else {
      if (Date.parse(claim.effect.createdAt) > Date.parse(authorizedAt)) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'authorizeEffect.effect.createdAt',
          'cannot be in the authorization future',
        );
      }
      const expectedGoalRevision = this.goal(claim.context.goalId).revision;
      const actor = this.capability(
        authorizationOperationId,
        claim.context.goalId,
        'acknowledge_effect',
        expectedGoalRevision,
      );
      this.commit(
        {
          operationId: authorizationOperationId,
          goalId: claim.context.goalId,
          allowedOperation: 'acknowledge_effect',
          expectedGoalRevision,
          payload: jsonValue({
            kind: 'runtime_effect_authorization',
            claim,
            claimHash,
            authorizedAt,
          }),
        },
        actor,
        (goal) => {
          this.assertContextBoundToGoal(goal, claim.context);
          const attempt = this.readExactAttempt(claim.context);
          this.assertLatestActive(claim.context, attempt, false);
          return {
            goal: this.nextGoalRevision(goal, authorizedAt),
            result: jsonValue({ claimId: claim.claimId, claimHash, authorizedAt }),
            event: {
              type: 'runtime_effect_authorized',
              claimId: claim.claimId,
              effectId: claim.effect.effectId,
              dispatchId: claim.context.dispatchId,
              dispatchGeneration: claim.context.dispatchGeneration,
            },
          };
        },
      );
      this.projectEffectAuthorization(claim, authorizedAt);
    }
  }

  enumerateClaimableEffects(fence: SupervisorFence): readonly RuntimeEffectClaim[] {
    this.acceptSupervisorFence(fence, 'enumerateClaimableEffects.fence');
    for (const record of this.readProjection().effects.filter((candidate) => candidate.status === 'authorized')) {
      this.authorizeEffect(record.claim);
    }
    this.acceptSupervisorFence(fence, 'enumerateClaimableEffects.postReconciliationFence');
    return Object.freeze(this.readProjection().effects
      .filter((record) => record.status !== 'finalized')
      .map((record) => record.claim));
  }

  claimEffect(claimValue: RuntimeEffectClaim, fence: SupervisorFence): RuntimeEffectClaimReceipt {
    this.acceptSupervisorFence(fence, 'claimEffect.fence');
    const claim = validateRuntimeControlProjection({
      ...this.initialProjection(),
      effects: [{
        claim: claimValue,
        authorizedAt: null,
        status: 'authorized',
        claimReceipt: null,
        acknowledgement: null,
        committedReceiptRef: null,
      }],
    }, 'claimEffect').effects[0]!.claim;
    const authorizationOperationId = canonicalRuntimeOperationId(claim.claimId, 'effect-authorization');
    const authorization = this.committedReceipt(
      claim.context.goalId,
      authorizationOperationId,
      'claimEffect.authorization',
    );
    const authorizationResult = expectRecord(authorization.result, 'claimEffect.authorization');
    const claimHash = sha256Json(claim);
    const authorizedAt = expectIsoTimestamp(
      authorizationResult.authorizedAt,
      'claimEffect.authorization.authorizedAt',
    );
    if (
      authorizationResult.claimId !== claim.claimId
      || authorizationResult.claimHash !== claimHash
      || authorization.intent.allowedOperation !== 'acknowledge_effect'
      || !sameJson(authorization.intent.payload, jsonValue({
        kind: 'runtime_effect_authorization',
        claim,
        claimHash,
        authorizedAt,
      }))
    ) {
      throw new CanonicalSchemaError('invalid_canonical', 'claimEffect.authorization', 'does not bind the exact claim request and projection');
    }
    const projected = this.readProjection().effects.find((record) =>
      record.claim.claimId === claim.claimId);
    if (!projected || !sameJson(projected.claim, claim) || projected.status === 'finalized') {
      throw new CanonicalSchemaError('invalid_canonical', 'claimEffect.claim', 'is unavailable or stale');
    }

    let receipt: RuntimeEffectClaimReceipt = Object.freeze({
      claimId: claim.claimId,
      claimHash,
      authorizationOperationId,
      authorizationGoalRevision: authorization.committedRevision,
      disposition: 'claimed',
    });
    this.transactProjection((projection) => {
      const existing = projection.effects.find((record) => record.claim.claimId === claim.claimId);
      if (!existing || !sameJson(existing.claim, claim) || existing.status === 'finalized') {
        throw new CanonicalSchemaError('invalid_canonical', 'claimEffect.claim', 'changed before durable claim');
      }
      if (existing.status === 'claimed') {
        if (existing.claimReceipt === null) {
          throw new CanonicalSchemaError('invalid_canonical', 'claimEffect.claimReceipt', 'is missing');
        }
        receipt = Object.freeze({ ...existing.claimReceipt, disposition: 'deduplicated' });
        return false;
      }
      existing.status = 'claimed';
      existing.claimReceipt = receipt;
      return true;
    }, fence);
    return receipt;
  }

  verifyDispatchGeneration(
    contextValue: DispatchContext,
    operationId: string,
    fence: SupervisorFence,
  ): 'active' | 'invalidated' | 'terminal' | 'stale' {
    this.acceptSupervisorFence(fence, 'verifyDispatchGeneration.fence');
    expectString(operationId, 'verifyDispatchGeneration.operationId');
    const context = validateDispatchContext(contextValue, 'verifyDispatchGeneration.context');
    this.coordinator.recoverGoal(context.goalId);
    const attempts = this.unitAttempts(context);
    const current = attempts.find((attempt) => exactAttempt(attempt, context));
    const latest = attempts.reduce((generation, attempt) => Math.max(generation, attempt.dispatchGeneration), 0);
    if (!current || latest !== context.dispatchGeneration || this.isManualDispatchFenced(context)) return 'stale';
    if (current.status === 'queued' || current.status === 'running') return 'active';
    if (current.status === 'invalidated') return 'invalidated';
    return 'terminal';
  }

  recoverGoal(goalId: string, operationId: string, fence: SupervisorFence): void {
    this.acceptSupervisorFence(fence, 'recoverGoal.fence');
    expectString(operationId, 'recoverGoal.operationId');
    this.coordinator.recoverGoal(expectString(goalId, 'recoverGoal.goalId'));
  }

  verifyActiveDispatch(contextValue: DispatchContext, operationId: string, fence: SupervisorFence): boolean {
    this.acceptSupervisorFence(fence, 'verifyActiveDispatch.fence');
    expectString(operationId, 'verifyActiveDispatch.operationId');
    const context = validateDispatchContext(contextValue, 'verifyActiveDispatch.context');
    return this.isActiveDispatch(context);
  }

  invalidateDispatch(request: Readonly<{
    operationId: string;
    context: DispatchContext;
    deadlineAt: string;
    supervisorFence: SupervisorFence;
  }>): 'committed' | 'deduplicated' {
    this.acceptSupervisorFence(request.supervisorFence, 'invalidateDispatch.supervisorFence');
    const context = validateDispatchContext(request.context, 'invalidateDispatch.context');
    const deadlineAt = expectIsoTimestamp(request.deadlineAt, 'invalidateDispatch.deadlineAt');
    this.coordinator.recoverGoal(context.goalId);
    const current = this.readExactAttempt(context);
    if (current.status === 'invalidated') {
      if (
        current.fence.invalidatedByOperationId
          !== canonicalRuntimeOperationId(request.operationId, 'invalidate')
        || current.fence.invalidatedAt !== deadlineAt
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'invalidateDispatch',
          'dispatch generation was invalidated by a different immutable operation',
        );
      }
    } else if (current.status !== 'queued' && current.status !== 'running') {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'invalidateDispatch.context',
        'only a queued or running active generation can be invalidated',
      );
    }
    this.assertLatestActive(context, current, current.status === 'invalidated');
    if (Date.parse(deadlineAt) < Date.parse(current.createdAt)) {
      throw new CanonicalSchemaError('invalid_canonical', 'invalidateDispatch.deadlineAt', 'precedes dispatch creation');
    }

    const operationId = canonicalRuntimeOperationId(request.operationId, 'invalidate');
    const expectedRevision = current.status === 'invalidated'
      ? current.fence.invalidatedByOperationId === operationId
        ? this.outcomeExpectedRevision(context.goalId, operationId)
        : this.goal(context.goalId).revision
      : this.goal(context.goalId).revision;
    const actor = this.capability(operationId, context.goalId, 'invalidate_dispatch', expectedRevision);
    const payload = jsonValue({
      kind: 'runtime_dispatch_invalidation',
      context,
      deadlineAt,
    });
    const outcome = this.commit(
      { operationId, goalId: context.goalId, allowedOperation: 'invalidate_dispatch', expectedGoalRevision: expectedRevision, payload },
      actor,
      (goal, intent, verifiedActor) => {
        const attempt = this.readExactAttempt(context);
        if (attempt.status !== 'queued' && attempt.status !== 'running') {
          throw new CanonicalSchemaError('invalid_canonical', 'invalidateDispatch.context', 'generation is no longer active');
        }
        this.assertContextBoundToGoal(goal, context);
        this.assertLatestActive(context, attempt, false);
        const invalidated: DispatchAttemptRecord = {
          ...attempt,
          status: 'invalidated',
          fence: {
            ...attempt.fence,
            invalidatedByOperationId: intent.operationId,
            invalidatedAt: deadlineAt,
          },
          updatedAt: laterTimestamp(attempt.updatedAt, deadlineAt),
        };
        return {
          goal: this.nextGoalRevision(goal, invalidated.updatedAt),
          childWrites: [buildDispatchAttemptChildWrite(invalidated, attempt)],
          result: jsonValue({ dispatchId: context.dispatchId, dispatchGeneration: context.dispatchGeneration, status: 'invalidated' }),
          event: {
            type: 'runtime_dispatch_invalidated',
            dispatchId: context.dispatchId,
            dispatchGeneration: context.dispatchGeneration,
            deadlineAt,
          },
        };
      },
      request.supervisorFence,
    );
    this.acceptSupervisorFence(request.supervisorFence, 'invalidateDispatch.postCommitLease');
    return outcome.deduplicated ? 'deduplicated' : 'committed';
  }

  recordCancellationResult(request: Readonly<{
    operationId: string;
    context: DispatchContext;
    result: RuntimeCancellationResult;
    supervisorFence: SupervisorFence;
  }>): 'committed' | 'deduplicated' | 'stale' {
    this.acceptSupervisorFence(request.supervisorFence, 'recordCancellationResult.supervisorFence');
    const operationId = expectString(request.operationId, 'recordCancellationResult.operationId');
    const context = validateDispatchContext(request.context, 'recordCancellationResult.context');
    const result = validateRuntimeCancellationResult(request.result, 'recordCancellationResult.result');
    if (result.operationKey !== operationId) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'recordCancellationResult.result.operationKey',
        'must bind the exact immutable cancellation outbox operation',
      );
    }
    assertRuntimeIdentity({
      adapterId: context.adapterCapability.adapterId,
      handleId: result.handleId,
      goalId: context.goalId,
      taskId: context.taskId,
      unitId: context.unitId,
      dispatchId: context.dispatchId,
      dispatchGeneration: context.dispatchGeneration,
    }, result, 'recordCancellationResult.result');
    const registration = this.readProjection().registrations.find((candidate) =>
      candidate.context.dispatchId === context.dispatchId
      && candidate.context.dispatchGeneration === context.dispatchGeneration
      && exactAssignment(candidate.context, context));
    if (
      !registration
      || registration.handle.handleId !== result.handleId
      || registration.handle.adapterId !== result.adapterId
    ) {
      return 'stale';
    }
    if (
      Date.parse(result.cancelledAt) < Date.parse(registration.handle.startedAt)
      || Date.parse(result.cancelledAt) > Date.parse(this.now())
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'recordCancellationResult.result.cancelledAt',
        'must be causally bounded by the canonical handle and control-plane time',
      );
    }
    const generation = this.verifyDispatchGeneration(
      context,
      `${operationId}-verify`,
      request.supervisorFence,
    );
    if (generation !== 'invalidated' && generation !== 'terminal'
      && !(this.isManualDispatchFenced(context)
        && this.unitAttempts(context).at(-1)?.dispatchGeneration === context.dispatchGeneration
        && !['queued', 'running'].includes(this.readExactAttempt(context).status))) return 'stale';
    let disposition: 'committed' | 'deduplicated' | 'stale' = 'committed';
    this.transactProjection((projection) => {
      const existing = projection.cancellations.find((record) => record.operationId === operationId);
      if (existing) {
        if (!sameJson(existing, { operationId, context, result })) {
          throw new CanonicalSchemaError('invalid_canonical', 'recordCancellationResult.operationId', 'is bound to different content');
        }
        disposition = 'deduplicated';
        return false;
      }
      projection.cancellations.push({ operationId, context, result });
      return true;
    }, request.supervisorFence);
    return disposition;
  }

  recordRetryExhausted(request: Readonly<{
    operationId: string;
    context: DispatchContext;
    deadlineAt: string;
    cancellationResult: RuntimeCancellationResult;
    supervisorFence: SupervisorFence;
  }>): 'committed' | 'deduplicated' | 'stale' {
    this.acceptSupervisorFence(request.supervisorFence, 'recordRetryExhausted.supervisorFence');
    const context = validateDispatchContext(request.context, 'recordRetryExhausted.context');
    const deadlineAt = expectIsoTimestamp(request.deadlineAt, 'recordRetryExhausted.deadlineAt');
    const cancellationResult = validateRuntimeCancellationResult(
      request.cancellationResult,
      'recordRetryExhausted.cancellationResult',
    );
    const current = this.readExactAttempt(context);
    const attempts = this.unitAttempts(context);
    const latest = attempts.reduce((generation, attempt) => Math.max(generation, attempt.dispatchGeneration), 0);
    if (latest !== context.dispatchGeneration) return 'stale';
    const cancellationReceipt = this.readProjection().cancellations.find((record) =>
      exactAttempt(current, record.context)
      && sameJson(record.result, cancellationResult));
    if (!cancellationReceipt) return 'stale';
    const operationId = canonicalRuntimeOperationId(request.operationId, 'retry-exhausted');
    const existingReceipt = this.coordinator.getCommittedReceipt(context.goalId, operationId);
    if (existingReceipt !== null) {
      const receipt = this.committedReceipt(
        context.goalId,
        operationId,
        'recordRetryExhausted.committedReceipt',
      );
      if (
        receipt.intent.allowedOperation !== 'record_terminal_result'
        || !sameJson(receipt.intent.payload, jsonValue({
          kind: 'runtime_retry_exhausted',
          context,
          deadlineAt,
          cancellationResult,
        }))
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'recordRetryExhausted.committedReceipt',
          'does not bind the exact terminal retry request',
        );
      }
      return 'deduplicated';
    }
    if (current.status !== 'invalidated') return 'stale';
    const expectedRevision = this.goal(context.goalId).revision;
    const actor = this.capability(operationId, context.goalId, 'record_terminal_result', expectedRevision);
    const outcome = this.commit({
      operationId,
      goalId: context.goalId,
      allowedOperation: 'record_terminal_result',
      expectedGoalRevision: expectedRevision,
      payload: jsonValue({ kind: 'runtime_retry_exhausted', context, deadlineAt, cancellationResult }),
    }, actor, (goal) => {
      const attempt = this.readExactAttempt(context);
      if (attempt.status !== 'invalidated') {
        throw new CanonicalSchemaError('invalid_canonical', 'recordRetryExhausted.context', 'generation is no longer invalidated');
      }
      const completedAt = laterTimestamp(deadlineAt, cancellationResult.cancelledAt);
      const terminal: DispatchAttemptRecord = {
        ...attempt,
        status: 'timed_out',
        result: {
          status: 'timed_out',
          completedAt,
          evidenceRefs: [],
          resultHash: sha256Json({ context, deadlineAt, cancellationResult }),
          errorCode: cancellationResult.status === 'rejected'
            ? 'runtime_cancel_rejected'
            : cancellationResult.status === 'cleanup_failed'
              ? 'runtime_cleanup_failed'
              : 'runtime_retry_exhausted',
          errorMessage: cancellationResult.reason,
        },
        updatedAt: laterTimestamp(attempt.updatedAt, completedAt),
      };
      const lifecycle = this.aggregateTaskLifecycle(goal, context, terminal);
      const nextGoal = this.nextGoalRevision(goal, terminal.updatedAt);
      nextGoal.taskMemberships = nextGoal.taskMemberships.map((membership) =>
        membership.taskId === context.taskId ? { ...membership, lifecycle } : membership);
      return {
        goal: nextGoal,
        // Invalidation is permanent. Record exhaustion on the Goal/receipt,
        // never reopen the fenced child just to give it a terminal status.
        result: jsonValue({ status: 'timed_out', taskLifecycle: lifecycle }),
        event: {
          type: 'runtime_retry_exhausted',
          dispatchId: context.dispatchId,
          dispatchGeneration: context.dispatchGeneration,
          deadlineAt,
          taskLifecycle: lifecycle,
        },
      };
    }, request.supervisorFence);
    return outcome.deduplicated ? 'deduplicated' : 'committed';
  }
  async requestRetryDispatch(request: Readonly<{
    operationId: string;
    previousContext: DispatchContext;
    deadlineAt: string;
    retryCount: 1;
    supervisorFence: SupervisorFence;
  }>): Promise<RuntimeRetryDispatch> {
    this.acceptSupervisorFence(request.supervisorFence, 'requestRetryDispatch.supervisorFence');
    if (request.retryCount !== 1) {
      throw new CanonicalSchemaError('invalid_canonical', 'requestRetryDispatch.retryCount', 'must be exactly one');
    }
    const previousContext = validateDispatchContext(request.previousContext, 'requestRetryDispatch.previousContext');
    this.assertManualStartReady(previousContext.goalId, previousContext.taskId);
    if (this.isManualDispatchFenced(previousContext)) throw new Error('manual_control_fence_forbids_automatic_retry');
    const previousRegistration = this.readProjection().registrations.find((candidate) => sameJson(candidate.context, previousContext));
    if (!previousRegistration || previousRegistration.retryOrdinal !== 0) {
      throw new CanonicalSchemaError('invalid_canonical', 'requestRetryDispatch.previousContext',
        'automatic_retry_budget_exhausted: retry-of-retry is forbidden');
    }
    const deadlineAt = expectIsoTimestamp(request.deadlineAt, 'requestRetryDispatch.deadlineAt');
    this.coordinator.recoverGoal(previousContext.goalId);
    const previous = this.readExactAttempt(previousContext);
    if (
      previous.status !== 'invalidated'
      || previous.fence.invalidatedAt !== deadlineAt
      || previous.fence.invalidatedByOperationId === null
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'requestRetryDispatch.previousContext',
        'previous generation is not durably invalidated by this timeout',
      );
    }
    const cancellation = this.readProjection().cancellations.find((record) =>
      exactAssignment(record.context, previousContext)
      && record.context.dispatchId === previousContext.dispatchId
      && record.context.dispatchGeneration === previousContext.dispatchGeneration);
    if (!cancellation || (cancellation.result.status !== 'cancelled'
      && cancellation.result.status !== 'already_terminal')) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'requestRetryDispatch.previousContext',
        'durable cancellation acknowledgement must precede retry',
      );
    }
    const dispatchId = retryDispatchId(request.operationId);
    const existingSaga = this.getDispatchStart(dispatchId, previousContext.dispatchGeneration + 1);
    if (existingSaga !== null && existingSaga.phase !== 'planned') {
      if (
        existingSaga.logicalOperationId !== request.operationId
        || existingSaga.retryOrdinal !== 1
        || existingSaga.rootDispatchId !== previousRegistration.rootDispatchId
        || (existingSaga.manualGeneration ?? 0) !== (previousRegistration.manualGeneration ?? 0)
      ) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'requestRetryDispatch.context',
          'existing retry generation belongs to a different immutable retry operation',
        );
      }
      const rootRegistration = this.readProjection().registrations.find((registration) =>
        registration.retryOrdinal === 0 && exactAttempt(previous, registration.context));
      if (rootRegistration === undefined) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'requestRetryDispatch.previousContext',
          'exact immutable root registration is unavailable during retry recovery',
        );
      }
      if (!sameRuntimeAdapterCompositionIdentity(existingSaga.adapterIdentity, rootRegistration.adapterIdentity)) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'requestRetryDispatch.adapterIdentity',
          'retry saga changed the immutable root adapter identity',
        );
      }
      let recoveredSaga = await this.executeAdapterStart(
        existingSaga.context,
        request.supervisorFence,
      );
      if (recoveredSaga.handle === null || recoveredSaga.startReceipt === null) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'requestRetryDispatch.context',
          'existing retry start has no durable adapter handle or authority receipt',
        );
      }
      const recoveredAttempt = this.readExactAttempt(existingSaga.context);
      if (recoveredAttempt.status === 'queued') {
        this.markDispatchRunning({
          operationId: request.operationId,
          context: existingSaga.context,
          handle: recoveredSaga.handle,
          supervisorFence: request.supervisorFence,
        });
      } else if (recoveredAttempt.status !== 'running') {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'requestRetryDispatch.context',
          'existing retry attempt is neither queued nor running',
        );
      }
      this.projectDispatchRegistration({
        context: existingSaga.context,
        handle: recoveredSaga.handle,
        adapterIdentity: rootRegistration.adapterIdentity,
        heartbeatIntervalMs: rootRegistration.heartbeatIntervalMs,
        timeoutOverrideMs: rootRegistration.timeoutOverrideMs,
        rootDispatchId: previousRegistration.rootDispatchId,
        retryOrdinal: 1,
        ...(previousRegistration.manualGeneration ? { manualGeneration: previousRegistration.manualGeneration } : {}),
      }, request.supervisorFence);
      this.markDispatchStartRegistered(existingSaga.context, request.supervisorFence);
      recoveredSaga = this.getDispatchStart(
        existingSaga.context.dispatchId,
        existingSaga.context.dispatchGeneration,
      )!;
      return Object.freeze({
        context: recoveredSaga.context,
        handle: recoveredSaga.handle!,
        adapterIdentity: rootRegistration.adapterIdentity,
      });
    }
    let context = this.deriveRetryContext(
      request.operationId,
      previousContext,
      dispatchId,
      previousContext.dispatchGeneration + 1,
    );
    if (this.readProjection().registrations.some((candidate) => exactAssignment(candidate.context, previousContext)
      && candidate.retryOrdinal === 1 && candidate.context.dispatchId !== context.dispatchId)
      || this.readProjection().starts.some((candidate) => exactAssignment(candidate.context, previousContext)
        && candidate.retryOrdinal === 1 && candidate.context.dispatchId !== context.dispatchId)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'requestRetryDispatch.previousContext',
        'automatic retries are rooted at ordinal zero; retry-of-retry is forbidden',
      );
    }
    if (context.dispatchId === previousContext.dispatchId) {
      throw new CanonicalSchemaError('invalid_canonical', 'requestRetryDispatch.context.dispatchId', 'must be fresh');
    }
    const attempts = this.unitAttempts(previousContext);
    const unexpectedLater = attempts.find((attempt) =>
      attempt.dispatchGeneration > previousContext.dispatchGeneration
      && !exactAttempt(attempt, context));
    if (unexpectedLater !== undefined) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'requestRetryDispatch.context',
        'a different later generation is already bound to this unit',
      );
    }

    const rootRegistration = this.readProjection().registrations.find((registration) =>
      registration.retryOrdinal === 0 && exactAttempt(previous, registration.context));
    if (!rootRegistration) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'requestRetryDispatch.previousContext',
        'exact immutable root registration and timing lineage are required before retry',
      );
    }
    this.planDispatchStart({
      logicalOperationId: request.operationId,
      adapterIdentity: rootRegistration.adapterIdentity,
      context,
      ownerAgentId: previous.ownerAgentId,
      heartbeatIntervalMs: rootRegistration.heartbeatIntervalMs,
      timeoutOverrideMs: rootRegistration.timeoutOverrideMs,
      rootDispatchId: previousRegistration.rootDispatchId,
      retryOrdinal: 1,
      ...(previousRegistration.manualGeneration ? { manualGeneration: previousRegistration.manualGeneration } : {}),
    });

    const logicalQueueOperationId = canonicalRuntimeOperationId(request.operationId, 'queue-retry');
    let queued = readDispatchAttemptRecord(this.paths, context.dispatchId, context.dispatchGeneration);
    for (let rebase = 0; queued === null && rebase < 8; rebase += 1) {
      const expectedQueueRevision = this.goal(context.goalId).revision;
      const queueOperationId = canonicalRuntimeOperationId(
        logicalQueueOperationId,
        `goal-revision-${expectedQueueRevision}`,
      );
      const queueActor = this.capability(
        queueOperationId,
        context.goalId,
        'create_dispatch',
        expectedQueueRevision,
      );
      try {
        this.commit(
          {
            operationId: queueOperationId,
            goalId: context.goalId,
            allowedOperation: 'create_dispatch',
            expectedGoalRevision: expectedQueueRevision,
            payload: jsonValue({
              kind: 'runtime_retry_dispatch_queued',
              logicalOperationId: logicalQueueOperationId,
              physicalOperationId: queueOperationId,
              previousContext,
              context,
              deadlineAt,
              retryCount: 1,
            }),
          },
          queueActor,
          (goal, intent, verifiedActor) => {
            const durablePrevious = this.readExactAttempt(previousContext);
            if (
              durablePrevious.status !== 'invalidated'
              || durablePrevious.fence.invalidatedAt !== deadlineAt
            ) {
              throw new CanonicalSchemaError(
                'invalid_canonical',
                'requestRetryDispatch.previousContext',
                'previous generation is not durably invalidated',
              );
            }
            this.assertContextBoundToGoal(goal, context);
            const createdAt = laterTimestamp(durablePrevious.updatedAt, verifiedActor.issuedAt);
            const attempt: DispatchAttemptRecord = {
              schemaVersion: 1,
              kind: 'dispatch_attempt',
              goalId: context.goalId,
              taskId: context.taskId,
              unitId: context.unitId,
              dispatchId: context.dispatchId,
              dispatchGeneration: context.dispatchGeneration,
              status: 'queued',
              ownerAgentId: durablePrevious.ownerAgentId,
              adapterId: context.adapterCapability.adapterId,
              fence: {
                goalRevision: goal.revision,
                dispatchId: context.dispatchId,
                dispatchGeneration: context.dispatchGeneration,
                executionPlanHash: context.executionPlanHash,
                executionPlanVersion: context.executionPlanVersion,
                issuedBy: mutationOperationReference(intent, verifiedActor),
                issuedAt: createdAt,
                invalidatedByOperationId: null,
                invalidatedAt: null,
              },
              result: null,
              createdAt,
              startedAt: null,
              lastHeartbeatAt: null,
              updatedAt: createdAt,
            };
            return {
              goal: this.nextGoalRevision(goal, createdAt),
              childWrites: [buildDispatchAttemptChildWrite(attempt)],
              result: jsonValue({
                logicalOperationId: logicalQueueOperationId,
                physicalOperationId: queueOperationId,
                context,
                status: 'queued',
              }),
              event: {
                type: 'runtime_retry_dispatch_queued',
                logicalOperationId: logicalQueueOperationId,
                dispatchId: context.dispatchId,
                dispatchGeneration: context.dispatchGeneration,
                previousDispatchId: previousContext.dispatchId,
              },
            };
          },
          request.supervisorFence,
        );
      } catch (error) {
        if (!(error instanceof MutationCoordinatorError) || error.code !== 'planned_goal_invalid') throw error;
        this.coordinator.recoverGoal(context.goalId);
      }
      queued = readDispatchAttemptRecord(this.paths, context.dispatchId, context.dispatchGeneration);
    }
    if (queued === null) {
      throw new MutationCoordinatorError(
        'planned_goal_invalid',
        `Logical retry queue ${logicalQueueOperationId} did not converge after revision-scoped rebases`,
      );
    }
    if (queued.status !== 'queued' && queued.status !== 'running') {
      throw new CanonicalSchemaError('invalid_canonical', 'requestRetryDispatch.context', 'retry is not queued or running');
    }
    context = this.deriveRetryContext(
      request.operationId,
      previousContext,
      context.dispatchId,
      context.dispatchGeneration,
    );
    this.planDispatchStart({
      logicalOperationId: request.operationId,
      adapterIdentity: rootRegistration.adapterIdentity,
      context,
      ownerAgentId: previous.ownerAgentId,
      heartbeatIntervalMs: rootRegistration.heartbeatIntervalMs,
      timeoutOverrideMs: rootRegistration.timeoutOverrideMs,
      rootDispatchId: previousRegistration.rootDispatchId,
      retryOrdinal: 1,
      ...(previousRegistration.manualGeneration ? { manualGeneration: previousRegistration.manualGeneration } : {}),
    });

    if (this.verifyDispatchGeneration(
      context,
      `${request.operationId}-before-start`,
      request.supervisorFence,
    ) !== 'active') {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'runtimeControlPlane.startRetry',
        'retry generation was displaced before adapter start',
      );
    }
    let startSaga = this.getDispatchStart(context.dispatchId, context.dispatchGeneration)!;
    if (queued.status === 'running' && startSaga.phase !== 'started' && startSaga.phase !== 'registered') {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'runtimeControlPlane.startRetry',
        'running retry is missing its durable start result and cannot be replay-started',
      );
    }
    startSaga = await this.executeAdapterStart(context, request.supervisorFence);
    if (startSaga.handle === null || startSaga.startReceipt === null) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'runtimeControlPlane.startRetry',
        'durable handle and adapter authority receipt are unavailable',
      );
    }
    const handle = startSaga.handle;
    const registration: ManualCanonicalDispatch = {
      context,
      handle,
      adapterIdentity: rootRegistration.adapterIdentity,
      heartbeatIntervalMs: rootRegistration.heartbeatIntervalMs,
      timeoutOverrideMs: rootRegistration.timeoutOverrideMs,
      rootDispatchId: previousRegistration.rootDispatchId,
      retryOrdinal: 1,
      ...(previousRegistration.manualGeneration ? { manualGeneration: previousRegistration.manualGeneration } : {}),
    };
    const afterStart = this.verifyDispatchGeneration(
      context,
      `${request.operationId}-after-start`,
      request.supervisorFence,
    );
    if (afterStart !== 'active') {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'runtimeControlPlane.startRetry',
        'adapter result was displaced by a newer canonical generation',
      );
    }
    if (Date.parse(handle.startedAt) < Date.parse(queued.createdAt)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'runtimeControlPlane.startRetry',
        'returned handle precedes the canonical queued attempt',
      );
    }
    this.acceptSupervisorFence(request.supervisorFence, 'requestRetryDispatch.preRunningFence');
    this.markDispatchRunning({
      operationId: request.operationId,
      context,
      handle,
      supervisorFence: request.supervisorFence,
    });
    this.acceptSupervisorFence(request.supervisorFence, 'requestRetryDispatch.preRegistrationFence');
    this.projectDispatchRegistration(registration, request.supervisorFence);
    this.markDispatchStartRegistered(context, request.supervisorFence);
    return Object.freeze({
      context,
      handle,
      adapterIdentity: rootRegistration.adapterIdentity,
    });
  }

  recordTerminalResult(request: Readonly<{
    operationId: string;
    context: DispatchContext;
    result: RuntimeTerminalResult;
    supervisorFence: SupervisorFence;
  }>): RuntimeTerminalDisposition {
    this.acceptSupervisorFence(request.supervisorFence, 'recordTerminalResult.supervisorFence');
    const context = validateDispatchContext(request.context, 'recordTerminalResult.context');
    const result = validateRuntimeTerminalResult(request.result, 'recordTerminalResult.result');
    assertRuntimeIdentity({
      adapterId: context.adapterCapability.adapterId,
      handleId: result.handleId,
      goalId: context.goalId,
      taskId: context.taskId,
      unitId: context.unitId,
      dispatchId: context.dispatchId,
      dispatchGeneration: context.dispatchGeneration,
    }, result, 'recordTerminalResult.result');
    if (Date.parse(result.finishedAt) > Date.parse(this.now())) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'recordTerminalResult.result.finishedAt',
        'must not be in the control-plane future',
      );
    }
    if (
      result.status !== 'cleanup_failed'
      && (!result.cleanupConfirmed || result.leaked)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'recordTerminalResult.result',
        'terminalization requires exact adapter cleanup evidence; unproven cleanup must remain cleanup_failed',
      );
    }
    this.coordinator.recoverGoal(context.goalId);
    const current = this.readExactAttempt(context);
    const latest = this.unitAttempts(context).reduce(
      (generation, attempt) => Math.max(generation, attempt.dispatchGeneration),
      0,
    );
    if (current.status === 'invalidated' || latest !== context.dispatchGeneration || this.isManualDispatchFenced(context)) return 'stale';
    this.assertContextBoundToGoal(this.goal(context.goalId), context);
    if (current.adapterId !== result.adapterId || current.startedAt !== result.startedAt) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'recordTerminalResult.result',
        'does not match the canonical runtime identity',
      );
    }
    if (current.status !== 'running' && current.result === null) {
      throw new CanonicalSchemaError('invalid_canonical', 'recordTerminalResult.context', 'generation is not running');
    }

    const evidenceRefs = current.result?.evidenceRefs ?? this.evidenceResolver(result);
    const operationId = canonicalRuntimeOperationId(request.operationId, 'terminal');
    const expectedRevision = current.result === null
      ? this.goal(context.goalId).revision
      : this.outcomeExpectedRevision(context.goalId, operationId);
    const actor = this.capability(operationId, context.goalId, 'record_terminal_result', expectedRevision);
    const outcome = this.commit(
      {
        operationId,
        goalId: context.goalId,
        allowedOperation: 'record_terminal_result',
        expectedGoalRevision: expectedRevision,
        payload: jsonValue({ kind: 'runtime_terminal_result', context, result, evidenceRefs }),
      },
      actor,
      (goal) => {
        const attempt = this.readExactAttempt(context);
        if (attempt.status !== 'running') {
          throw new CanonicalSchemaError('invalid_canonical', 'recordTerminalResult.context', 'generation is no longer running');
        }
        this.assertLatestActive(context, attempt, false);
        const dispatchStatus = result.status === 'succeeded'
          ? 'success'
          : result.status === 'cleanup_failed'
            ? 'failed'
            : result.status;
        const terminal: DispatchAttemptRecord = {
          ...attempt,
          status: dispatchStatus,
          result: {
            status: dispatchStatus,
            completedAt: result.finishedAt,
            evidenceRefs,
            resultHash: sha256Json(result),
            errorCode: result.status === 'succeeded' || result.status === 'cancelled'
              ? null
              : `runtime_${result.status}`,
            errorMessage: result.status === 'succeeded' || result.status === 'cancelled'
              ? null
              : result.stderr || `Runtime ${result.status}`,
          },
          updatedAt: laterTimestamp(attempt.updatedAt, result.finishedAt),
        };
        const lifecycle = this.aggregateTaskLifecycle(goal, context, terminal);
        const nextGoal = this.nextGoalRevision(goal, terminal.updatedAt);
        nextGoal.taskMemberships = nextGoal.taskMemberships.map((membership) =>
          membership.taskId === context.taskId ? { ...membership, lifecycle } : membership);
        return {
          goal: nextGoal,
          childWrites: [buildDispatchAttemptChildWrite(terminal, attempt)],
          result: jsonValue({
            dispatchId: context.dispatchId,
            dispatchGeneration: context.dispatchGeneration,
            resultId: result.resultId,
            status: dispatchStatus,
            taskLifecycle: lifecycle,
          }),
          event: {
            type: 'runtime_terminal_result_recorded',
            dispatchId: context.dispatchId,
            dispatchGeneration: context.dispatchGeneration,
            resultId: result.resultId,
            status: dispatchStatus,
            taskLifecycle: lifecycle,
          },
        };
      },
      request.supervisorFence,
    );
    this.acceptSupervisorFence(request.supervisorFence, 'recordTerminalResult.postCommitLease');
    return outcome.deduplicated ? 'deduplicated' : 'committed';
  }

  acknowledgeEffect(request: Readonly<{
    operationId: string;
    claimReceipt: RuntimeEffectClaimReceipt;
    effect: RuntimeEffect;
    acknowledgement: RuntimeEffectAcknowledgement;
    supervisorFence: SupervisorFence;
  }>): 'committed' | 'deduplicated' {
    this.acceptSupervisorFence(request.supervisorFence, 'acknowledgeEffect.supervisorFence');
    const claimReceipt = validateEffectClaimReceipt(request.claimReceipt, 'acknowledgeEffect.claimReceipt');
    const canonicalClaimReceipt: RuntimeEffectClaimReceipt = Object.freeze({
      ...claimReceipt,
      disposition: 'claimed',
    });
    const effect = validateRuntimeEffect(request.effect, 'acknowledgeEffect.effect');
    const acknowledgement = validateRuntimeEffectAcknowledgement(
      request.acknowledgement,
      'acknowledgeEffect.acknowledgement',
    );
    if (
      acknowledgement.effectId !== effect.effectId
      || acknowledgement.operationKey !== request.operationId
      || acknowledgement.status === 'queued'
      || !exactAssignment(acknowledgement, effect)
      || acknowledgement.dispatchId !== effect.dispatchId
      || acknowledgement.dispatchGeneration !== effect.dispatchGeneration
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'acknowledgeEffect.acknowledgement',
        'does not identify the exact effect and dispatch generation',
      );
    }
    if (
      Date.parse(acknowledgement.acknowledgedAt) < Date.parse(effect.createdAt)
      || Date.parse(acknowledgement.acknowledgedAt) > Date.parse(this.now())
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'acknowledgeEffect.acknowledgement.acknowledgedAt',
        'must be causally bounded by effect creation and control-plane time',
      );
    }
    const claimed = this.readProjection().effects.find((record) =>
      record.claim.claimId === claimReceipt.claimId);
    if (
      !claimed
      || claimed.status === 'authorized'
      || claimed.claimReceipt === null
      || claimed.claimReceipt.claimId !== claimReceipt.claimId
      || claimed.claimReceipt.claimHash !== claimReceipt.claimHash
      || claimed.claimReceipt.authorizationOperationId !== claimReceipt.authorizationOperationId
      || claimed.claimReceipt.authorizationGoalRevision !== claimReceipt.authorizationGoalRevision
      || !sameJson(claimed.claim.effect, effect)
      || claimed.claim.handle.adapterId !== acknowledgement.adapterId
      || claimed.claim.handle.handleId !== acknowledgement.handleId
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'acknowledgeEffect.claimReceipt',
        'is not the exact durable claimed effect authorization',
      );
    }
    this.coordinator.recoverGoal(effect.goalId);
    const operationId = canonicalRuntimeOperationId(request.operationId, 'effect-acknowledgement');
    const payload = jsonValue({
      kind: 'runtime_effect_acknowledgement',
      claimReceipt: canonicalClaimReceipt,
      effect,
      acknowledgement,
    });
    const existingReceipt = this.coordinator.getCommittedReceipt(effect.goalId, operationId);
    if (existingReceipt !== null) {
      const expectedRevision = this.outcomeExpectedRevision(effect.goalId, operationId);
      const actor = this.capability(
        operationId,
        effect.goalId,
        'acknowledge_effect',
        expectedRevision,
      );
      this.commit(
        {
          operationId,
          goalId: effect.goalId,
          allowedOperation: 'acknowledge_effect',
          expectedGoalRevision: expectedRevision,
          payload,
        },
        actor,
        () => {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Committed effect acknowledgement unexpectedly required replanning',
          );
        },
        request.supervisorFence,
      );
      this.acceptSupervisorFence(request.supervisorFence, 'acknowledgeEffect.postCommitLease');
      const committedReceipt = this.committedReceipt(
        effect.goalId,
        operationId,
        'acknowledgeEffect.committedReceipt',
      );
      this.finalizeEffectClaim(
        claimReceipt.claimId,
        acknowledgement,
        request.supervisorFence,
        committedReceipt,
      );
      return 'deduplicated';
    }
    const contextAttempt = this.unitAttempts(effect).find((attempt) =>
      attempt.dispatchId === effect.dispatchId
      && attempt.dispatchGeneration === effect.dispatchGeneration);
    if (contextAttempt === undefined) {
      throw new CanonicalSchemaError('invalid_canonical', 'acknowledgeEffect.effect', 'dispatch generation is unknown');
    }
    if (contextAttempt.adapterId !== acknowledgement.adapterId) {
      throw new CanonicalSchemaError('invalid_canonical', 'acknowledgeEffect.effect', 'adapter identity changed');
    }

    const expectedRevision = this.goal(effect.goalId).revision;
    const actor = this.capability(operationId, effect.goalId, 'acknowledge_effect', expectedRevision);
    const outcome = this.commit(
      {
        operationId,
        goalId: effect.goalId,
        allowedOperation: 'acknowledge_effect',
        expectedGoalRevision: expectedRevision,
        payload,
      },
      actor,
      (goal) => ({
        goal: this.nextGoalRevision(goal, acknowledgement.acknowledgedAt),
        result: jsonValue({
          effectId: effect.effectId,
          acknowledgementStatus: acknowledgement.status,
          applied: acknowledgement.status === 'applied',
        }),
        event: {
          type: 'runtime_effect_acknowledged',
          effectId: effect.effectId,
          dispatchId: effect.dispatchId,
          dispatchGeneration: effect.dispatchGeneration,
          acknowledgementStatus: acknowledgement.status,
          applied: acknowledgement.status === 'applied',
          handleId: acknowledgement.handleId,
        },
      }),
      request.supervisorFence,
    );
    this.acceptSupervisorFence(request.supervisorFence, 'acknowledgeEffect.postCommitLease');
    const committedReceipt = this.committedReceipt(
      effect.goalId,
      operationId,
      'acknowledgeEffect.committedReceipt',
    );
    this.finalizeEffectClaim(
      claimReceipt.claimId,
      acknowledgement,
      request.supervisorFence,
      committedReceipt,
    );
    return outcome.deduplicated ? 'deduplicated' : 'committed';
  }

  recomputeDagReadiness(
    goalIdValue: string,
    operationIdValue: string,
    fence: SupervisorFence,
  ): 'committed' | 'deduplicated' | 'unchanged' {
    this.acceptSupervisorFence(fence, 'recomputeDagReadiness.fence');
    const goalId = expectString(goalIdValue, 'recomputeDagReadiness.goalId');
    const logicalOperationId = expectString(operationIdValue, 'recomputeDagReadiness.operationId');
    this.coordinator.recoverGoal(goalId);
    for (let attemptNumber = 0; attemptNumber < 8; attemptNumber += 1) {
      const current = this.goal(goalId);
      const operationId = canonicalRuntimeOperationId(
        logicalOperationId,
        `dag-readiness-revision-${current.revision}`,
      );
      if (this.coordinator.getCommittedReceipt(goalId, operationId) !== null) {
        this.committedReceipt(goalId, operationId, 'recomputeDagReadiness.committedReceipt');
        return 'deduplicated';
      }
      this.now();
      const proposedValue = this.recomputeDag(current, operationId);
      if (proposedValue === null) return 'unchanged';
      const proposed = validateGoalRecord(proposedValue, 'runtimeControlPlane.recomputeDag');
      if (proposed.goalId !== goalId || proposed.revision !== current.revision + 1) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'runtimeControlPlane.recomputeDag',
          'must return the next revision of the recovered Goal',
        );
      }
      const actor = this.capability(operationId, goalId, 'update_goal', current.revision);
      try {
        const outcome = this.commit(
          {
            operationId,
            goalId,
            allowedOperation: 'update_goal',
            expectedGoalRevision: current.revision,
            payload: jsonValue({
              kind: 'runtime_dag_readiness',
              logicalOperationId,
              attemptRevision: current.revision,
              proposed,
            }),
          },
          actor,
          (goal) => {
            if (goal.revision !== current.revision || !sameJson(goal, current)) {
              throw new CanonicalSchemaError('invalid_canonical', 'runtimeControlPlane.recomputeDag', 'Goal changed after recomputation');
            }
            return {
              goal: proposed,
              result: jsonValue({
                logicalOperationId,
                attemptRevision: current.revision,
                revision: proposed.revision,
              }),
              event: {
                type: 'runtime_dag_readiness_recomputed',
                logicalOperationId,
                attemptRevision: current.revision,
              },
            };
          },
          fence,
        );
        return outcome.deduplicated ? 'deduplicated' : 'committed';
      } catch (error) {
        if (!(error instanceof MutationCoordinatorError) || error.code !== 'planned_goal_invalid') throw error;
        this.coordinator.recoverGoal(goalId);
      }
    }
    throw new MutationCoordinatorError(
      'planned_goal_invalid',
      `Logical DAG operation ${logicalOperationId} did not converge after revision-scoped rebases`,
    );
  }

  private deriveRetryContext(
    operationId: string,
    previousContext: DispatchContext,
    dispatchId: string,
    dispatchGeneration: number,
  ): DispatchContext {
    this.coordinator.recoverGoal(previousContext.goalId);
    const goal = this.goal(previousContext.goalId);
    const identity = this.retryDispatchAuthority.getCompositionIdentity();
    const derived = this.retryDispatchAuthority.derive(Object.freeze({
      operationId,
      goal,
      previousContext,
      dispatchId,
      dispatchGeneration,
    }));
    const context = validateDispatchContext(derived.context, 'retryDispatchAuthority.context');
    const receipt = expectRecord(derived.receipt, 'retryDispatchAuthority.receipt');
    expectExactKeys(
      receipt,
      ['receiptId', 'authorityId', 'sourceRevision', 'completeFactsHash'],
      [],
      'retryDispatchAuthority.receipt',
    );
    const completeFactsHash = expectString(
      receipt.completeFactsHash,
      'retryDispatchAuthority.receipt.completeFactsHash',
    );
    if (
      expectString(receipt.receiptId, 'retryDispatchAuthority.receipt.receiptId').length === 0
      || receipt.authorityId !== identity.authorityId
      || expectSafeInteger(receipt.sourceRevision, 'retryDispatchAuthority.receipt.sourceRevision') !== goal.revision
      || completeFactsHash !== context.factsSnapshotHash
      || context.goalId !== goal.goalId
      || context.goalRevision !== goal.revision
      || context.factsSourceRevision !== goal.revision
      || context.taskId !== previousContext.taskId
      || context.unitId !== previousContext.unitId
      || context.dispatchId !== dispatchId
      || context.dispatchGeneration !== dispatchGeneration
      || context.repositories === undefined
      || context.worktrees === undefined
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'retryDispatchAuthority',
        'must return a fresh complete facts receipt and exact current Goal/generation/physical bindings',
      );
    }
    return context;
  }
  private isActiveDispatch(context: DispatchContext): boolean {
    this.coordinator.recoverGoal(context.goalId);
    const goal = this.goal(context.goalId);
    const membership = goal.taskMemberships.find((candidate) =>
      candidate.taskId === context.taskId
      && candidate.requiredUnitIds.includes(context.unitId));
    const attempts = this.unitAttempts(context);
    const active = attempts.filter((attempt) => attempt.status === 'queued' || attempt.status === 'running');
    const latestGeneration = attempts.reduce(
      (latest, attempt) => Math.max(latest, attempt.dispatchGeneration),
      0,
    );
    const attempt = attempts.find((candidate) => exactAttempt(candidate, context));
    return attempt !== undefined
      && !this.isManualDispatchFenced(context)
      && goal.status === 'open'
      && active.length === 1
      && active[0] === attempt
      && latestGeneration === context.dispatchGeneration
      && attempts.filter((candidate) =>
        candidate.dispatchGeneration === context.dispatchGeneration).length === 1
      && attempt.status !== 'invalidated'
      && attempt.adapterId === context.adapterCapability.adapterId
      && attempt.fence.executionPlanHash === context.executionPlanHash
      && attempt.fence.executionPlanVersion === context.executionPlanVersion
      && membership?.executionPlan?.executionPlanHash === context.executionPlanHash
      && membership?.executionPlan?.executionPlanVersion === context.executionPlanVersion;
  }
  private acceptSupervisorFence(value: SupervisorFence, location: string): SupervisorFence {
    const fence = validateSupervisorFence(value, location);
    return withCanonicalStoreLock(this.projectionLockFile, () => {
      const receipt = this.readSupervisorLease();
      if (receipt === null || !sameJson(receipt.fence, fence)) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          location,
          'must identify the current durable lease receipt issued by the canonical control plane',
        );
      }
      this.verifySupervisorLeaseUnderLock(receipt, this.readProjection(), location);
      return receipt.fence;
    });
  }

  private renewSupervisorFence(fence: SupervisorFence): void {
    const receipt = this.readSupervisorLease();
    if (receipt === null || !sameJson(receipt.fence, fence)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'renewSupervisorFence',
        'must identify the current durable lease receipt issued by the canonical control plane',
      );
    }
    this.renewSupervisorLease(
      receipt,
      Date.parse(receipt.expiresAt) - Date.parse(receipt.renewedAt),
    );
  }

  private readSupervisorLease(): RuntimeSupervisorLeaseReceipt | null {
    const leaseFile = this.compositionIdentity.supervisorLeaseFile;
    if (!fs.existsSync(leaseFile)) return null;
    try {
      return validateRuntimeSupervisorLeaseReceipt(
        JSON.parse(fs.readFileSync(leaseFile, 'utf8')),
        leaseFile,
      );
    } catch (error) {
      if (error instanceof CanonicalSchemaError) throw error;
      throw new CanonicalSchemaError(
        'invalid_canonical',
        leaseFile,
        `cannot read canonical supervisor lease receipt: ${String(error)}`,
      );
    }
  }

  private writeSupervisorLease(receipt: RuntimeSupervisorLeaseReceipt): void {
    writeCanonicalJsonFileAtomic(
      this.compositionIdentity.supervisorLeaseFile,
      receipt,
      validateRuntimeSupervisorLeaseReceipt,
    );
  }

  private verifySupervisorLeaseUnderLock(
    receipt: RuntimeSupervisorLeaseReceipt,
    projection: RuntimeControlProjection,
    location: string,
  ): void {
    const durable = this.readSupervisorLease();
    const now = this.now();
    if (
      durable === null
      || durable.authorityId !== receipt.authorityId
      || durable.receiptId !== receipt.receiptId
      || durable.acquiredAt !== receipt.acquiredAt
      || !sameJson(durable.fence, receipt.fence)
      || receipt.authorityId !== this.compositionIdentity.authorityId
      || !sameJson(projection.supervisorFence, durable.fence)
      || projection.revision !== durable.projectionRevision
      || sha256Json(projection) !== durable.projectionHash
      || Date.parse(durable.expiresAt) <= Date.parse(now)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        location,
        'lease receipt is forged, expired, displaced, or no longer binds the exact projection revision and hash',
      );
    }
  }
  private now(): string {
    return expectIsoTimestamp(this.clock.now(), 'runtimeControlPlane.clock.now');
  }

  private goal(goalId: string): GoalRecord {
    const goal = readGoalRecord(this.paths, goalId);
    if (goal === null) {
      throw new MutationCoordinatorError('goal_not_found', `Goal ${goalId} does not exist`);
    }
    return goal;
  }

  private capability(
    operationId: string,
    goalId: string,
    allowedOperation: ControlPlaneOperation,
    expectedGoalRevision: number,
  ): ActorContext {
    const existing = this.readProjection().actors.find((actor) =>
      actor.operationId === operationId
      && actor.goalId === goalId
      && actor.allowedOperation === allowedOperation);
    const context = existing ?? validateActorContext(this.capabilityProvider.issue(Object.freeze({
      operationId,
      goalId,
      allowedOperation,
      expectedGoalRevision,
    })), 'runtimeControlPlane.capability');
    if (!existing) {
      this.transactProjection((projection) => {
        const raced = projection.actors.find((actor) =>
          actor.operationId === operationId
          && actor.goalId === goalId
          && actor.allowedOperation === allowedOperation);
        if (raced) {
          if (!sameJson(raced, context)) {
            throw new CanonicalSchemaError('invalid_canonical', 'runtimeControlPlane.capability', 'actor envelope changed');
          }
          return false;
        }
        projection.actors.push(context);
        return true;
      });
    }
    if (
      context.operationId !== operationId
      || context.goalId !== goalId
      || context.allowedOperation !== allowedOperation
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'runtimeControlPlane.capability',
        'must be signed for the exact requested operation, Goal, and allowed operation',
      );
    }
    return context;
  }

  private commit(
    request: Parameters<MutationCoordinator['submit']>[0],
    actor: ActorContext,
    planner: MutationPlanner,
    supervisorFence?: SupervisorFence,
  ): MutationOutcome {
    // These durable coordinator calls are synchronous. Renew between them;
    // an event-loop heartbeat cannot run while the journal broker is working.
    if (supervisorFence !== undefined) this.renewSupervisorFence(supervisorFence);
    const submission = this.coordinator.submit(request, actor);
    if (supervisorFence !== undefined) this.renewSupervisorFence(supervisorFence);
    let outcome = submission.outcome;
    if (outcome === undefined) {
      outcome = this.coordinator.drainGoal(request.goalId, planner, request.operationId)
        .find((candidate) => candidate.operationId === request.operationId);
      if (supervisorFence !== undefined) this.renewSupervisorFence(supervisorFence);
    }
    outcome ??= this.coordinator.getOutcome(request.goalId, request.operationId) ?? undefined;
    if (outcome === undefined) {
      throw new MutationCoordinatorError('journal_corrupt', `Operation ${request.operationId} did not resolve`);
    }
    if (outcome.status !== 'committed') {
      throw new MutationCoordinatorError(
        'planned_goal_invalid',
        `Operation ${request.operationId} was rejected: ${outcome.code ?? 'unknown'}`,
      );
    }
    const receipt = this.committedReceipt(
      request.goalId,
      request.operationId,
      'runtimeControlPlane.commit',
    );
    if (supervisorFence !== undefined) this.renewSupervisorFence(supervisorFence);
    if (
      receipt.intent.allowedOperation !== request.allowedOperation
      || receipt.intent.expectedGoalRevision !== request.expectedGoalRevision
      || !sameJson(receipt.intent.payload, request.payload)
      || !sameJson(receipt.intent.actorContext, actor)
      || receipt.operationReference.allowedOperation !== request.allowedOperation
      || receipt.operationReference.expectedGoalRevision !== request.expectedGoalRevision
      || receipt.committedRevision !== outcome.committedRevision
      || !sameJson(receipt.result, outcome.result)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'runtimeControlPlane.commit',
        'durable committed receipt does not exactly bind the submitted request, actor, and projection',
      );
    }
    return outcome;
  }

  private committedReceipt(
    goalId: string,
    operationId: string,
    location: string,
  ): MutationCommittedOperationReceipt {
    const receipt = this.coordinator.getCommittedReceipt(goalId, operationId);
    if (receipt === null) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        location,
        'authenticated committed-operation receipt is unavailable',
      );
    }
    const requestHash = sha256Json({
      request: {
        operationId,
        goalId,
        allowedOperation: receipt.intent.allowedOperation,
        expectedGoalRevision: receipt.intent.expectedGoalRevision,
        payload: receipt.intent.payload,
      },
      submittedAt: receipt.intent.submittedAt,
      actorContext: receipt.intent.actorContext,
    });
    const eventHash = sha256Json({
      operationId,
      goalId,
      ingressSeq: receipt.ingressSeq,
      baseRevision: receipt.operationReference.expectedGoalRevision,
      plannedRevision: receipt.committedRevision,
      plannedGoalHash: receipt.plannedGoalHash,
      requestHash: receipt.requestHash,
      operationReference: receipt.operationReference,
      authorityGeneration: receipt.authorityGeneration,
      event: receipt.event,
    });
    const deliveryJournalHash = sha256Json({
      operationId,
      goalId,
      ingressSeq: receipt.ingressSeq,
      requestHash: receipt.requestHash,
      plannedGoalHash: receipt.plannedGoalHash,
      event: receipt.event,
      result: receipt.result,
    });
    if (
      receipt.schemaVersion !== 1
      || receipt.kind !== 'mutation_committed_operation_receipt'
      || receipt.goalId !== goalId
      || receipt.operationId !== operationId
      || receipt.intent.goalId !== goalId
      || receipt.intent.operationId !== operationId
      || receipt.intent.ingressSeq !== receipt.ingressSeq
      || receipt.requestHash !== requestHash
      || receipt.operationReference.goalId !== goalId
      || receipt.operationReference.operationId !== operationId
      || receipt.operationReference.ingressSeq !== receipt.ingressSeq
      || receipt.operationReference.submittedAt !== receipt.intent.submittedAt
      || receipt.operationReference.allowedOperation !== receipt.intent.allowedOperation
      || receipt.operationReference.expectedGoalRevision !== receipt.intent.expectedGoalRevision
      || !sameJson(receipt.operationReference.actor, {
        actorKind: receipt.intent.actorContext.actorKind,
        principalId: receipt.intent.actorContext.principalId,
        bindingGeneration: receipt.intent.actorContext.bindingGeneration,
      })
      || receipt.authorityGeneration !== receipt.operationReference.actor.bindingGeneration
      || receipt.sequencerCommitProof.operationId !== operationId
      || receipt.sequencerCommitProof.eventHash !== eventHash
      || receipt.sequencerCommitProof.authorityGeneration !== receipt.authorityGeneration
      || receipt.deliveryProof.operationId !== operationId
      || receipt.deliveryProof.journalHash !== deliveryJournalHash
      || receipt.deliveryProof.authorityGeneration !== receipt.authorityGeneration
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        location,
        'authenticated committed-operation receipt does not exactly bind the operation, request, projection, sequencer, and delivery',
      );
    }
    return receipt;
  }

  private outcomeExpectedRevision(goalId: string, operationId: string): number {
    return this.committedReceipt(
      goalId,
      operationId,
      'runtimeControlPlane.operation',
    ).committedRevision - 1;
  }

  private nextGoalRevision(goal: Readonly<GoalRecord>, occurredAt: string): GoalRecord {
    return {
      ...goal,
      revision: goal.revision + 1,
      taskMemberships: goal.taskMemberships.map((membership) => ({ ...membership })),
      dagEdges: [...goal.dagEdges],
      approvals: [...goal.approvals],
      legacyProvenance: [...goal.legacyProvenance],
      updatedAt: laterTimestamp(goal.updatedAt, occurredAt),
    };
  }

  private aggregateTaskLifecycle(
    goal: Readonly<GoalRecord>,
    context: DispatchContext,
    replacement: DispatchAttemptRecord,
  ): GoalRecord['taskMemberships'][number]['lifecycle'] {
    const membership = goal.taskMemberships.find((candidate) => candidate.taskId === context.taskId);
    if (!membership) {
      throw new CanonicalSchemaError('invalid_canonical', 'runtimeControlPlane.task', 'task membership is unavailable');
    }
    const latest = membership.requiredUnitIds.map((unitId) => {
      const candidates = listDispatchAttemptRecords(this.paths)
        .filter((attempt) => attempt.goalId === context.goalId
          && attempt.taskId === context.taskId
          && attempt.unitId === unitId)
        .map((attempt) => exactAttempt(attempt, context) ? replacement : attempt)
        .sort((left, right) => right.dispatchGeneration - left.dispatchGeneration
          || right.dispatchId.localeCompare(left.dispatchId));
      if (unitId === context.unitId && !candidates.some((attempt) => exactAttempt(attempt, context))) {
        candidates.unshift(replacement);
      }
      return candidates[0];
    });
    if (latest.some((attempt) => attempt?.status === 'failed' || attempt?.status === 'timed_out')) return 'failed';
    if (latest.some((attempt) => attempt?.status === 'cancelled')) return 'cancelled';
    if (latest.length > 0 && latest.every((attempt) => attempt?.status === 'success')) return 'terminal_pending_report';
    return 'active';
  }

  private initialProjection(): RuntimeControlProjection {
    return {
      schemaVersion: 3,
      kind: 'runtime_control_projection',
      revision: 0,
      supervisorFence: null,
      starts: [],
      registrations: [],
      effects: [],
      actors: [],
      cancellations: [],
      manualControls: [],
    };
  }

  private readProjection(): RuntimeControlProjection {
    if (!fs.existsSync(this.projectionFile)) return this.initialProjection();
    try {
      return validateRuntimeControlProjection(
        JSON.parse(fs.readFileSync(this.projectionFile, 'utf8')),
        this.projectionFile,
      );
    } catch (error) {
      if (error instanceof CanonicalSchemaError) throw error;
      throw new CanonicalSchemaError(
        'invalid_canonical',
        this.projectionFile,
        `cannot read runtime control projection: ${String(error)}`,
      );
    }
  }

  private transactProjection(
    mutator: (projection: RuntimeControlProjection) => boolean,
    expectedFence?: SupervisorFence,
  ): RuntimeControlProjection {
    return withCanonicalStoreLock(this.projectionLockFile, () => {
      const current = this.readProjection();
      const durableLease = this.readSupervisorLease();
      if (durableLease !== null) {
        this.verifySupervisorLeaseUnderLock(
          durableLease,
          current,
          'runtimeControlPlane.transactionLease',
        );
      }
      if (expectedFence !== undefined) {
        const fence = validateSupervisorFence(expectedFence, 'runtimeControlPlane.transactionFence');
        if (
          durableLease === null
          || !sameJson(durableLease.fence, fence)
        ) {
          throw new CanonicalSchemaError(
            'invalid_canonical',
            'runtimeControlPlane.transactionFence',
            'supervisor lease receipt was displaced before the canonical write',
          );
        }
      }
      const mutable: RuntimeControlProjection = {
        ...current,
        starts: current.starts.map((start) => ({ ...start })),
        registrations: current.registrations.map((registration) => ({ ...registration })),
        effects: current.effects.map((record) => ({
          ...record,
          claim: { ...record.claim },
          claimReceipt: record.claimReceipt === null ? null : { ...record.claimReceipt },
          committedReceiptRef: record.committedReceiptRef === null
            ? null
            : { ...record.committedReceiptRef },
        })),
        actors: current.actors.map((actor) => ({ ...actor })),
        cancellations: current.cancellations.map((record) => ({ ...record })),
        manualControls: current.manualControls.map((record) => ({ ...record })),
      };
      if (!mutator(mutable)) return current;
      mutable.revision = current.revision + 1;
      const validated = validateRuntimeControlProjection(mutable, this.projectionFile);
      writeCanonicalJsonFileAtomic(this.projectionFile, validated, validateRuntimeControlProjection);
      if (durableLease !== null) {
        this.writeSupervisorLease(validateRuntimeSupervisorLeaseReceipt({
          ...durableLease,
          projectionRevision: validated.revision,
          projectionHash: sha256Json(validated),
        }));
      }
      return validated;
    });
  }

  private projectEffectAuthorization(claim: RuntimeEffectClaim, authorizedAt: string): void {
    this.transactProjection((projection) => {
      const duplicateIdentity = projection.effects.find((candidate) =>
        candidate.claim.claimId !== claim.claimId
        && sameJson(candidate.claim.effect, claim.effect));
      if (duplicateIdentity !== undefined) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'authorizeEffect.effect',
          'full effect identity is already durably bound to another immutable claim',
        );
      }
      const existing = projection.effects.find((candidate) => candidate.claim.claimId === claim.claimId);
      if (existing) {
        if (sameJson(existing.claim, claim) && existing.authorizedAt === authorizedAt) return false;
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'authorizeEffect.claimId',
          'is bound to different content or authorization time',
        );
      }
      projection.effects.push({
        claim,
        authorizedAt,
        status: 'authorized',
        claimReceipt: null,
        acknowledgement: null,
        committedReceiptRef: null,
      });
      return true;
    });
  }
  private finalizeEffectClaim(
    claimId: string,
    acknowledgement: RuntimeEffectAcknowledgement,
    supervisorFence: SupervisorFence,
    committedReceipt: MutationCommittedOperationReceipt,
  ): void {
    const committedReceiptRef = Object.freeze({
      goalId: committedReceipt.goalId,
      operationId: committedReceipt.operationId,
      receiptHash: sha256Json(committedReceipt),
    });
    this.transactProjection((projection) => {
      const existing = projection.effects.find((record) => record.claim.claimId === claimId);
      if (!existing) {
        throw new CanonicalSchemaError('invalid_canonical', 'acknowledgeEffect.claimId', 'claim is unavailable');
      }
      if (existing.status === 'finalized') {
        if (
          sameJson(existing.acknowledgement, acknowledgement)
          && sameJson(existing.committedReceiptRef, committedReceiptRef)
        ) return false;
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'acknowledgeEffect.claimId',
          'final acknowledgement or committed receipt reference changed',
        );
      }
      if (existing.status !== 'claimed') {
        throw new CanonicalSchemaError('invalid_canonical', 'acknowledgeEffect.claimId', 'claim was not persisted before delivery');
      }
      existing.status = 'finalized';
      existing.acknowledgement = acknowledgement;
      existing.committedReceiptRef = committedReceiptRef;
      return true;
    }, supervisorFence);
  }
  private unitAttempts(context: Pick<DispatchContext, 'goalId' | 'taskId' | 'unitId'>): DispatchAttemptRecord[] {
    return listDispatchAttemptRecords(this.paths)
      .filter((attempt) => exactAssignment(attempt, context))
      .sort((left, right) => left.dispatchGeneration - right.dispatchGeneration
        || left.dispatchId.localeCompare(right.dispatchId));
  }

  private readExactAttempt(context: DispatchContext): DispatchAttemptRecord {
    const attempt = readDispatchAttemptRecord(
      this.paths,
      context.dispatchId,
      context.dispatchGeneration,
    );
    if (attempt === null || !exactAttempt(attempt, context)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'runtimeControlPlane.dispatch',
        'exact Goal/task/unit/dispatch/generation is not canonical',
      );
    }
    if (
      attempt.adapterId !== context.adapterCapability.adapterId
      || attempt.fence.executionPlanHash !== context.executionPlanHash
      || attempt.fence.executionPlanVersion !== context.executionPlanVersion
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'runtimeControlPlane.dispatch',
        'adapter or execution-plan fence does not match DispatchContext',
      );
    }
    return attempt;
  }

  private assertLatestActive(
    context: DispatchContext,
    attempt: DispatchAttemptRecord,
    allowInvalidated: boolean,
  ): void {
    const attempts = this.unitAttempts(context);
    const latest = attempts.reduce((generation, candidate) =>
      Math.max(generation, candidate.dispatchGeneration), 0);
    const active = attempts.filter((candidate) => candidate.status === 'queued' || candidate.status === 'running');
    if (
      !exactAttempt(attempt, context)
      || latest !== context.dispatchGeneration
      || attempts.filter((candidate) =>
        candidate.dispatchGeneration === context.dispatchGeneration).length !== 1
      || (!allowInvalidated && (active.length !== 1 || !exactAttempt(active[0]!, context)))
      || (allowInvalidated && active.length !== 0)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'runtimeControlPlane.dispatch',
        'dispatch generation is stale or not the sole active generation',
      );
    }
  }

  private assertContextBoundToGoal(goal: Readonly<GoalRecord>, context: DispatchContext) {
    if (goal.goalId !== context.goalId) {
      throw new CanonicalSchemaError('invalid_canonical', 'runtimeControlPlane.context.goalId', 'does not match Goal');
    }
    const membership = goal.taskMemberships.find((candidate) => candidate.taskId === context.taskId);
    if (
      goal.status !== 'open'
      || membership === undefined
      || !membership.requiredUnitIds.includes(context.unitId)
      || membership.executionPlan === undefined
      || membership.executionPlan.executionPlanHash !== context.executionPlanHash
      || membership.executionPlan.executionPlanVersion !== context.executionPlanVersion
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'runtimeControlPlane.context',
        'task, unit, or execution-plan fence is not canonical',
      );
    }
    return membership;
  }

}
