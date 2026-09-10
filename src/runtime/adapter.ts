import fs from 'node:fs';
import path from 'node:path';

import {
  CanonicalSchemaError,
  expectBoolean,
  expectEnum,
  expectExactKeys,
  expectIsoTimestamp,
  expectNullableString,
  expectRecord,
  expectSafeInteger,
  expectString,
} from '../state/control-plane-schema.js';
import { type DispatchContext, validateDispatchContext } from '../orchestration/dispatch.js';

export const RUNTIME_CAPABILITY_NAMES = [
  'liveInstructions',
  'nextStartInstructions',
  'cooperativePause',
  'cancellation',
  'reassignment',
  'worktreeContext',
] as const;
export type RuntimeCapabilityName = (typeof RUNTIME_CAPABILITY_NAMES)[number];
export const MAX_RUNTIME_OUTPUT_BYTES = 16_777_216;
export type RuntimeAdapterCompositionIdentity = Readonly<{
  kind: 'runtime-adapter';
  adapterId: string;
  adapterAuthorityId: string;
  durableStorePath: string;
}>;

export type RuntimeCapabilities = Readonly<Record<RuntimeCapabilityName, boolean>>;
export type SupervisorFence = Readonly<{
  ownerToken: string;
  generation: number;
}>;
export type RuntimeStartFence = Readonly<{
  goalRevision: number;
  factsSchemaVersion: number;
  factsSourceRevision: number;
  factsSnapshotHash: string;
  supervisorFence: SupervisorFence | null;
}>;

export type RuntimeStartRequest = Readonly<{
  operationKey: string;
  context: DispatchContext;
  fence: RuntimeStartFence;
}>;

export type RuntimeStartReceipt = Readonly<{
  operationKey: string;
  fence: RuntimeStartFence;
  adapterIdentity: RuntimeAdapterCompositionIdentity;
  externalExecutionId: string;
  handle: AdapterDispatchHandle;
  invokedAt: string;
  completedAt: string;
}>;

export type RuntimeStartInspectionRequest = Readonly<{
  operationKey: string;
  adapterIdentity: RuntimeAdapterCompositionIdentity;
  currentFence: SupervisorFence;
}>;

export type RuntimeStartAbsenceProof = Readonly<{
  kind: 'runtime-start-absence-proof';
  operationKey: string;
  adapterIdentity: RuntimeAdapterCompositionIdentity;
  currentFence: SupervisorFence;
  inspectedAt: string;
}>;

export type RuntimeStartedInspection = Readonly<{
  kind: 'runtime-started-inspection';
  operationKey: string;
  adapterIdentity: RuntimeAdapterCompositionIdentity;
  currentFence: SupervisorFence;
  inspectedAt: string;
  receipt: RuntimeStartReceipt;
}>;

export type RuntimeStartInspection = RuntimeStartAbsenceProof | RuntimeStartedInspection;

export interface RuntimeAdapterStartAuthority {
  getCompositionIdentity(): RuntimeAdapterCompositionIdentity;
  inspectStart(request: RuntimeStartInspectionRequest): Promise<RuntimeStartInspection>;
  start(request: RuntimeStartRequest): Promise<RuntimeStartReceipt>;
}



export type AdapterDispatchHandle = Readonly<{
  adapterId: string;
  handleId: string;
  goalId: string;
  taskId: string;
  unitId: string;
  dispatchId: string;
  dispatchGeneration: number;
  repositoryId: string;
  worktreeId: string | null;
  startedAt: string;
}>;

export type RuntimeTerminalResult = Readonly<{
  adapterId: string;
  handleId: string;
  goalId: string;
  taskId: string;
  unitId: string;
  dispatchId: string;
  dispatchGeneration: number;
  resultId: string;
  status: 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'cleanup_failed';
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  cleanupConfirmed: boolean;
  leaked: boolean;
  attemptedSignals: readonly ('SIGTERM' | 'SIGKILL')[];
  terminationCause: 'exited' | 'signalled' | 'timeout' | 'cancellation' | 'spawn_error' | 'reconciliation' | 'cleanup_failure';
  processStartedAt: string | null;
  observedSignal: string | null;
  startedAt: string;
  finishedAt: string;
}>;

export type RuntimeObservation = Readonly<{
  adapterId: string;
  handleId: string;
  goalId: string;
  taskId: string;
  unitId: string;
  dispatchId: string;
  dispatchGeneration: number;
  sequence: number;
  observedAt: string;
  state: 'running' | 'paused' | 'cancelled' | 'terminal' | 'leaked';
  heartbeatAt: string | null;
  terminalResult: RuntimeTerminalResult | null;
}>;

export type RuntimeInstructionEffect = Readonly<{
  effectId: string;
  goalId: string;
  taskId: string;
  unitId: string;
  dispatchId: string;
  dispatchGeneration: number;
  kind: 'instruction';
  delivery: 'live' | 'next_start';
  instruction: string;
  createdAt: string;
}>;

export type RuntimePauseEffect = Readonly<{
  effectId: string;
  goalId: string;
  taskId: string;
  unitId: string;
  dispatchId: string;
  dispatchGeneration: number;
  kind: 'pause';
  delivery: 'live';
  reason: string;
  createdAt: string;
}>;

export type RuntimeEffect = RuntimeInstructionEffect | RuntimePauseEffect;

export type RuntimeEffectAcknowledgement = Readonly<{
  adapterId: string;
  handleId: string;
  goalId: string;
  taskId: string;
  unitId: string;
  dispatchId: string;
  dispatchGeneration: number;
  operationKey: string;
  requestHash: string;
  fence: SupervisorFence;
  effectId: string;
  status: 'queued' | 'applied' | 'capability_unsupported' | 'rejected';
  acknowledgedAt: string;
  reason: string | null;
}>;

export type RuntimeCancellationResult = Readonly<{
  adapterId: string;
  handleId: string;
  goalId: string;
  taskId: string;
  unitId: string;
  dispatchId: string;
  dispatchGeneration: number;
  operationKey: string;
  requestHash: string;
  fence: SupervisorFence;
  status: 'cancelled' | 'already_terminal' | 'rejected' | 'cleanup_failed';
  cancelledAt: string;
  reason: string;
}>;

export interface RuntimeAdapter {
  readonly adapterId: string;
  readonly capabilityIds: readonly string[];
  readonly capabilities: RuntimeCapabilities;
  getCompositionIdentity(): RuntimeAdapterCompositionIdentity;
  start(request: unknown): Promise<RuntimeStartReceipt>;
  observe(handle: unknown, fence: unknown): Promise<RuntimeObservation>;
  cancel(operationKey: unknown, handle: unknown, reason: string, fence: unknown): Promise<RuntimeCancellationResult>;
  lookupCancellationReceipt(operationKey: unknown, currentFence: unknown): Promise<RuntimeCancellationResult | undefined>;
  applyEffect(operationKey: unknown, handle: unknown, effect: unknown, fence: unknown): Promise<RuntimeEffectAcknowledgement>;
  lookupEffectReceipt(operationKey: unknown, currentFence: unknown): Promise<RuntimeEffectAcknowledgement | undefined>;
}

export class RuntimeAdapterError extends Error {
  constructor(
    readonly code:
      | 'capability_unsupported'
      | 'invalid_runtime_contract'
      | 'stale_generation'
      | 'unknown_handle'
      | 'unsafe_invocation',
    message: string,
  ) {
    super(message);
    this.name = 'RuntimeAdapterError';
  }
}

const HANDLE_KEYS = [
  'adapterId',
  'handleId',
  'goalId',
  'taskId',
  'unitId',
  'dispatchId',
  'dispatchGeneration',
  'repositoryId',
  'worktreeId',
  'startedAt',
] as const;
const SIGNAL_KEYS = [
  'adapterId',
  'handleId',
  'goalId',
  'taskId',
  'unitId',
  'dispatchId',
  'dispatchGeneration',
] as const;
const START_FENCE_KEYS = [
  'goalRevision',
  'factsSchemaVersion',
  'factsSourceRevision',
  'factsSnapshotHash',
  'supervisorFence',
] as const;
const START_RECEIPT_KEYS = [
  'operationKey',
  'fence',
  'adapterIdentity',
  'externalExecutionId',
  'handle',
  'invokedAt',
  'completedAt',
] as const;

function expectText(value: unknown, location: string): string {
  if (typeof value !== 'string') {
    throw new CanonicalSchemaError('invalid_canonical', location, 'expected a string');
  }
  return value;
}
function canonicalStorePath(value: string, location: string): string {
  if (!path.isAbsolute(value)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'expected an absolute durable store path');
  }
  const absolute = path.resolve(value);
  let ancestor = absolute;
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const canonicalAncestor = fs.realpathSync.native(ancestor);
  return path.join(canonicalAncestor, path.relative(ancestor, absolute));
}

export function validateRuntimeAdapterCompositionIdentity(
  value: unknown,
  location = 'runtimeAdapterCompositionIdentity',
): RuntimeAdapterCompositionIdentity {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    ['kind', 'adapterId', 'adapterAuthorityId', 'durableStorePath'],
    [],
    location,
  );
  if (record.kind !== 'runtime-adapter') {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.kind`, 'expected runtime-adapter');
  }
  const adapterId = expectString(record.adapterId, `${location}.adapterId`);
  const adapterAuthorityId = expectString(
    record.adapterAuthorityId,
    `${location}.adapterAuthorityId`,
  );
  if (!adapterAuthorityId.startsWith(`${adapterId}:`)
    || adapterAuthorityId.slice(adapterId.length + 1).trim().length === 0) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.adapterAuthorityId`,
      'must bind the adapter ID and durable authority',
    );
  }
  return Object.freeze({
    kind: 'runtime-adapter',
    adapterId,
    adapterAuthorityId,
    durableStorePath: canonicalStorePath(
      expectString(record.durableStorePath, `${location}.durableStorePath`),
      `${location}.durableStorePath`,
    ),
  });
}

export function sameRuntimeAdapterCompositionIdentity(
  left: RuntimeAdapterCompositionIdentity,
  right: RuntimeAdapterCompositionIdentity,
): boolean {
  return left.kind === right.kind
    && left.adapterId === right.adapterId
    && left.adapterAuthorityId === right.adapterAuthorityId
    && left.durableStorePath === right.durableStorePath;
}

function validateSignalIdentity(record: Record<string, unknown>, location: string) {
  return {
    adapterId: expectString(record.adapterId, `${location}.adapterId`),
    handleId: expectString(record.handleId, `${location}.handleId`),
    goalId: expectString(record.goalId, `${location}.goalId`),
    taskId: expectString(record.taskId, `${location}.taskId`),
    unitId: expectString(record.unitId, `${location}.unitId`),
    dispatchId: expectString(record.dispatchId, `${location}.dispatchId`),
    dispatchGeneration: expectSafeInteger(record.dispatchGeneration, `${location}.dispatchGeneration`, 1),
  };
}
export function validateSupervisorFence(
  value: unknown,
  location = 'supervisorFence',
): SupervisorFence {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['ownerToken', 'generation'], [], location);
  return Object.freeze({
    ownerToken: expectString(record.ownerToken, `${location}.ownerToken`),
    generation: expectSafeInteger(record.generation, `${location}.generation`, 1),
  });
}
export function validateRuntimeStartInspectionRequest(
  value: unknown,
  location = 'runtimeStartInspectionRequest',
): RuntimeStartInspectionRequest {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['operationKey', 'adapterIdentity', 'currentFence'], [], location);
  return Object.freeze({
    operationKey: expectString(record.operationKey, `${location}.operationKey`),
    adapterIdentity: validateRuntimeAdapterCompositionIdentity(
      record.adapterIdentity,
      `${location}.adapterIdentity`,
    ),
    currentFence: validateSupervisorFence(record.currentFence, `${location}.currentFence`),
  });
}

export function validateRuntimeStartFence(
  value: unknown,
  location = 'runtimeStartFence',
): RuntimeStartFence {
  const record = expectRecord(value, location);
  expectExactKeys(record, START_FENCE_KEYS, [], location);
  return Object.freeze({
    goalRevision: expectSafeInteger(record.goalRevision, `${location}.goalRevision`, 0),
    factsSchemaVersion: expectSafeInteger(record.factsSchemaVersion, `${location}.factsSchemaVersion`, 1),
    factsSourceRevision: expectSafeInteger(record.factsSourceRevision, `${location}.factsSourceRevision`, 0),
    factsSnapshotHash: expectString(record.factsSnapshotHash, `${location}.factsSnapshotHash`),
    supervisorFence: record.supervisorFence === null
      ? null
      : validateSupervisorFence(record.supervisorFence, `${location}.supervisorFence`),
  });
}

function assertStartFenceMatchesContext(fence: RuntimeStartFence, context: DispatchContext, location: string): void {
  for (const key of ['goalRevision', 'factsSchemaVersion', 'factsSourceRevision', 'factsSnapshotHash'] as const) {
    if (fence[key] !== context[key]) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        `${location}.${key} does not match its canonical DispatchContext`,
      );
    }
  }
}

export function validateRuntimeStartRequest(
  value: unknown,
  adapterId: string,
  capabilityIds: readonly string[],
  location = 'runtimeStartRequest',
): RuntimeStartRequest {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['operationKey', 'context', 'fence'], [], location);
  const operationKey = expectString(record.operationKey, `${location}.operationKey`);
  if (Buffer.byteLength(operationKey) > 1_024) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.operationKey`, 'must be at most 1024 bytes');
  }
  const context = validateRuntimeDispatchContext(record.context, adapterId, capabilityIds);
  const fence = validateRuntimeStartFence(record.fence, `${location}.fence`);
  assertStartFenceMatchesContext(fence, context, `${location}.fence`);
  return Object.freeze({ operationKey, context, fence });
}

export function validateRuntimeStartReceipt(
  value: unknown,
  location = 'runtimeStartReceipt',
): RuntimeStartReceipt {
  const record = expectRecord(value, location);
  expectExactKeys(record, START_RECEIPT_KEYS, [], location);
  const receipt = {
    operationKey: expectString(record.operationKey, `${location}.operationKey`),
    fence: validateRuntimeStartFence(record.fence, `${location}.fence`),
    adapterIdentity: validateRuntimeAdapterCompositionIdentity(
      record.adapterIdentity,
      `${location}.adapterIdentity`,
    ),
    externalExecutionId: expectString(record.externalExecutionId, `${location}.externalExecutionId`),
    handle: validateAdapterDispatchHandle(record.handle, `${location}.handle`),
    invokedAt: expectIsoTimestamp(record.invokedAt, `${location}.invokedAt`),
    completedAt: expectIsoTimestamp(record.completedAt, `${location}.completedAt`),
  } satisfies RuntimeStartReceipt;
  if (receipt.adapterIdentity.adapterId !== receipt.handle.adapterId) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.adapterIdentity`,
      'must bind the dispatch handle adapter and durable authority',
    );
  }
  if (Date.parse(receipt.completedAt) < Date.parse(receipt.invokedAt)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.completedAt`, 'must not precede invokedAt');
  }
  return Object.freeze(receipt);
}

export function validateRuntimeStartInspection(
  value: unknown,
  requestValue: RuntimeStartInspectionRequest,
  location = 'runtimeStartInspection',
): RuntimeStartInspection {
  const request = validateRuntimeStartInspectionRequest(
    requestValue,
    `${location}.request`,
  );
  const record = expectRecord(value, location);
  const commonKeys = ['kind', 'operationKey', 'adapterIdentity', 'currentFence', 'inspectedAt'] as const;
  if (record.kind === 'runtime-start-absence-proof') {
    expectExactKeys(record, commonKeys, [], location);
  } else if (record.kind === 'runtime-started-inspection') {
    expectExactKeys(record, [...commonKeys, 'receipt'], [], location);
  } else {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.kind`, 'invalid exact start inspection');
  }
  const operationKey = expectString(record.operationKey, `${location}.operationKey`);
  const adapterIdentity = validateRuntimeAdapterCompositionIdentity(
    record.adapterIdentity,
    `${location}.adapterIdentity`,
  );
  const currentFence = validateSupervisorFence(record.currentFence, `${location}.currentFence`);
  const inspectedAt = expectIsoTimestamp(record.inspectedAt, `${location}.inspectedAt`);
  if (
    operationKey !== request.operationKey
    || !sameRuntimeAdapterCompositionIdentity(adapterIdentity, request.adapterIdentity)
    || currentFence.ownerToken !== request.currentFence.ownerToken
    || currentFence.generation !== request.currentFence.generation
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      location,
      'inspection does not bind the exact operation, adapter identity, and current fence',
    );
  }
  if (record.kind === 'runtime-start-absence-proof') {
    return Object.freeze({
      kind: record.kind,
      operationKey,
      adapterIdentity,
      currentFence,
      inspectedAt,
    });
  }
  const receipt = validateRuntimeStartReceipt(record.receipt, `${location}.receipt`);
  if (
    receipt.operationKey !== operationKey
    || !sameRuntimeAdapterCompositionIdentity(receipt.adapterIdentity, adapterIdentity)
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.receipt`,
      'started inspection does not return the exact durable operation receipt',
    );
  }
  if (Date.parse(receipt.completedAt) > Date.parse(inspectedAt)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.receipt.completedAt`,
      'must not follow the exact durable inspection',
    );
  }
  return Object.freeze({
    kind: record.kind,
    operationKey,
    adapterIdentity,
    currentFence,
    inspectedAt,
    receipt,
  });
}

export function validateRuntimeCapabilities(
  value: unknown,
  location = 'runtimeCapabilities',
): RuntimeCapabilities {
  const record = expectRecord(value, location);
  expectExactKeys(record, RUNTIME_CAPABILITY_NAMES, [], location);
  return Object.freeze({
    liveInstructions: expectBoolean(record.liveInstructions, `${location}.liveInstructions`),
    nextStartInstructions: expectBoolean(record.nextStartInstructions, `${location}.nextStartInstructions`),
    cooperativePause: expectBoolean(record.cooperativePause, `${location}.cooperativePause`),
    cancellation: expectBoolean(record.cancellation, `${location}.cancellation`),
    reassignment: expectBoolean(record.reassignment, `${location}.reassignment`),
    worktreeContext: expectBoolean(record.worktreeContext, `${location}.worktreeContext`),
  });
}

export function validateAdapterDispatchHandle(
  value: unknown,
  location = 'adapterDispatchHandle',
): AdapterDispatchHandle {
  const record = expectRecord(value, location);
  expectExactKeys(record, HANDLE_KEYS, [], location);
  return Object.freeze({
    ...validateSignalIdentity(record, location),
    repositoryId: expectString(record.repositoryId, `${location}.repositoryId`),
    worktreeId: expectNullableString(record.worktreeId, `${location}.worktreeId`),
    startedAt: expectIsoTimestamp(record.startedAt, `${location}.startedAt`),
  });
}

export function validateRuntimeTerminalResult(
  value: unknown,
  location = 'runtimeTerminalResult',
): RuntimeTerminalResult {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      ...SIGNAL_KEYS,
      'resultId',
      'status',
      'exitCode',
      'signal',
      'stdout',
      'stderr',
      'stdoutTruncated',
      'stderrTruncated',
      'cleanupConfirmed',
      'leaked',
      'attemptedSignals',
      'terminationCause',
      'processStartedAt',
      'observedSignal',
      'startedAt',
      'finishedAt',
    ],
    [],
    location,
  );
  const exitCode = record.exitCode === null
    ? null
    : expectSafeInteger(record.exitCode, `${location}.exitCode`);
  const result = {
    ...validateSignalIdentity(record, location),
    resultId: expectString(record.resultId, `${location}.resultId`),
    status: expectEnum(
      record.status,
      ['succeeded', 'failed', 'cancelled', 'timed_out', 'cleanup_failed'] as const,
      `${location}.status`,
    ),
    exitCode,
    signal: expectNullableString(record.signal, `${location}.signal`),
    stdout: expectText(record.stdout, `${location}.stdout`),
    stderr: expectText(record.stderr, `${location}.stderr`),
    stdoutTruncated: expectBoolean(record.stdoutTruncated, `${location}.stdoutTruncated`),
    stderrTruncated: expectBoolean(record.stderrTruncated, `${location}.stderrTruncated`),
    cleanupConfirmed: expectBoolean(record.cleanupConfirmed, `${location}.cleanupConfirmed`),
    leaked: expectBoolean(record.leaked, `${location}.leaked`),
    attemptedSignals: Object.freeze(
      (() => {
        if (!Array.isArray(record.attemptedSignals)) {
          throw new CanonicalSchemaError(
            'invalid_canonical',
            `${location}.attemptedSignals`,
            'expected an array',
          );
        }
        return record.attemptedSignals.map((signal, index) =>
          expectEnum(signal, ['SIGTERM', 'SIGKILL'] as const, `${location}.attemptedSignals[${index}]`));
      })(),
    ),
    terminationCause: expectEnum(
      record.terminationCause,
      ['exited', 'signalled', 'timeout', 'cancellation', 'spawn_error', 'reconciliation', 'cleanup_failure'] as const,
      `${location}.terminationCause`,
    ),
    processStartedAt: expectNullableString(record.processStartedAt, `${location}.processStartedAt`),
    observedSignal: expectNullableString(record.observedSignal, `${location}.observedSignal`),
    startedAt: expectIsoTimestamp(record.startedAt, `${location}.startedAt`),
    finishedAt: expectIsoTimestamp(record.finishedAt, `${location}.finishedAt`),
  } satisfies RuntimeTerminalResult;
  if (result.processStartedAt !== null) {
    expectIsoTimestamp(result.processStartedAt, `${location}.processStartedAt`);
    if (Date.parse(result.processStartedAt) < Date.parse(result.startedAt)
      || Date.parse(result.processStartedAt) > Date.parse(result.finishedAt)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.processStartedAt`,
        'must be within the dispatch-handle terminal interval',
      );
    }
  }
  if (Date.parse(result.finishedAt) < Date.parse(result.startedAt)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.finishedAt`, 'must not precede startedAt');
  }
  if (Buffer.byteLength(result.stdout) > MAX_RUNTIME_OUTPUT_BYTES
    || Buffer.byteLength(result.stderr) > MAX_RUNTIME_OUTPUT_BYTES) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      location,
      `stdout and stderr must each be at most ${MAX_RUNTIME_OUTPUT_BYTES} bytes`,
    );
  }
  const cleanupFailed = result.status === 'cleanup_failed';
  if (result.cleanupConfirmed === cleanupFailed || result.leaked !== cleanupFailed) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      location,
      'cleanup_failed requires cleanupConfirmed=false and leaked=true; every other status requires confirmed cleanup and no leak',
    );
  }
  if (result.exitCode !== null && result.signal !== null) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'exitCode and signal are mutually exclusive');
  }
  const invalidTerminalMatrix = (() => {
    switch (result.status) {
      case 'succeeded':
        return result.terminationCause !== 'exited' || result.exitCode !== 0 || result.signal !== null
          || result.attemptedSignals.length !== 0 || result.processStartedAt === null;
      case 'failed':
        if (result.terminationCause === 'exited') {
          return result.exitCode === null || result.exitCode === 0 || result.signal !== null
            || result.processStartedAt === null;
        }
        if (result.terminationCause === 'signalled') {
          return result.exitCode !== null || result.signal === null || result.processStartedAt === null;
        }
        return !['spawn_error', 'reconciliation'].includes(result.terminationCause)
          || result.exitCode !== null || result.signal !== null || result.attemptedSignals.length !== 0
          || result.processStartedAt !== null;
      case 'cancelled':
        return result.terminationCause !== 'cancellation'
          || result.attemptedSignals.length === 0 || result.processStartedAt === null;
      case 'timed_out':
        return result.terminationCause !== 'timeout'
          || result.attemptedSignals.length === 0 || result.processStartedAt === null;
      case 'cleanup_failed':
        return result.terminationCause !== 'cleanup_failure';
    }
  })();
  if (invalidTerminalMatrix) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'terminal status/cause/exit/signal/attempt matrix is contradictory');
  }
  if (result.attemptedSignals.length > 2
    || result.attemptedSignals[0] === 'SIGKILL'
    || (result.attemptedSignals.length === 2
      && (result.attemptedSignals[0] !== 'SIGTERM' || result.attemptedSignals[1] !== 'SIGKILL'))) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.attemptedSignals`,
      'must be an ordered SIGTERM then optional SIGKILL escalation',
    );
  }
  if (result.observedSignal !== result.signal) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.observedSignal`,
      'must match the process close signal',
    );
  }
  return Object.freeze(result);
}

export function validateRuntimeObservation(
  value: unknown,
  location = 'runtimeObservation',
): RuntimeObservation {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [...SIGNAL_KEYS, 'sequence', 'observedAt', 'state', 'heartbeatAt', 'terminalResult'],
    [],
    location,
  );
  const identity = validateSignalIdentity(record, location);
  const state = expectEnum(
    record.state,
    ['running', 'paused', 'cancelled', 'terminal', 'leaked'] as const,
    `${location}.state`,
  );
  const heartbeatAt = expectNullableString(record.heartbeatAt, `${location}.heartbeatAt`);
  if (heartbeatAt !== null) expectIsoTimestamp(heartbeatAt, `${location}.heartbeatAt`);
  const terminalResult = record.terminalResult === null
    ? null
    : validateRuntimeTerminalResult(record.terminalResult, `${location}.terminalResult`);
  if ((state === 'terminal' || state === 'leaked') !== (terminalResult !== null)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.terminalResult`,
      'must be present exactly when state is terminal or leaked',
    );
  }
  if (terminalResult && ((state === 'leaked') !== (terminalResult.status === 'cleanup_failed'))) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.state`,
      'leaked state must correspond exactly to cleanup_failed',
    );
  }
  if (terminalResult) assertRuntimeIdentity(identity, terminalResult, `${location}.terminalResult`);
  return Object.freeze({
    ...identity,
    sequence: expectSafeInteger(record.sequence, `${location}.sequence`, 1),
    observedAt: expectIsoTimestamp(record.observedAt, `${location}.observedAt`),
    state,
    heartbeatAt,
    terminalResult,
  });
}

export function validateRuntimeEffect(value: unknown, location = 'runtimeEffect'): RuntimeEffect {
  const record = expectRecord(value, location);
  const kind = expectEnum(record.kind, ['instruction', 'pause'] as const, `${location}.kind`);
  const commonKeys = [
    'effectId',
    'goalId',
    'taskId',
    'unitId',
    'dispatchId',
    'dispatchGeneration',
    'kind',
    'delivery',
    'createdAt',
  ];
  expectExactKeys(record, [...commonKeys, kind === 'instruction' ? 'instruction' : 'reason'], [], location);
  const common = {
    effectId: expectString(record.effectId, `${location}.effectId`),
    goalId: expectString(record.goalId, `${location}.goalId`),
    taskId: expectString(record.taskId, `${location}.taskId`),
    unitId: expectString(record.unitId, `${location}.unitId`),
    dispatchId: expectString(record.dispatchId, `${location}.dispatchId`),
    dispatchGeneration: expectSafeInteger(record.dispatchGeneration, `${location}.dispatchGeneration`, 1),
    createdAt: expectIsoTimestamp(record.createdAt, `${location}.createdAt`),
  };
  if (kind === 'instruction') {
    return Object.freeze({
      ...common,
      kind,
      delivery: expectEnum(record.delivery, ['live', 'next_start'] as const, `${location}.delivery`),
      instruction: expectString(record.instruction, `${location}.instruction`),
    });
  }
  return Object.freeze({
    ...common,
    kind,
    delivery: expectEnum(record.delivery, ['live'] as const, `${location}.delivery`),
    reason: expectString(record.reason, `${location}.reason`),
  });
}

export function validateRuntimeEffectAcknowledgement(
  value: unknown,
  location = 'runtimeEffectAcknowledgement',
): RuntimeEffectAcknowledgement {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [...SIGNAL_KEYS, 'operationKey', 'requestHash', 'fence', 'effectId', 'status', 'acknowledgedAt', 'reason'],
    [],
    location,
  );
  const acknowledgement = {
    ...validateSignalIdentity(record, location),
    operationKey: expectString(record.operationKey, `${location}.operationKey`),
    requestHash: expectString(record.requestHash, `${location}.requestHash`),
    fence: validateSupervisorFence(record.fence, `${location}.fence`),
    effectId: expectString(record.effectId, `${location}.effectId`),
    status: expectEnum(
      record.status,
      ['queued', 'applied', 'capability_unsupported', 'rejected'] as const,
      `${location}.status`,
    ),
    acknowledgedAt: expectIsoTimestamp(record.acknowledgedAt, `${location}.acknowledgedAt`),
    reason: expectNullableString(record.reason, `${location}.reason`),
  } satisfies RuntimeEffectAcknowledgement;
  if ((acknowledgement.status === 'queued' || acknowledgement.status === 'applied')
    !== (acknowledgement.reason === null)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.reason`,
      'must be null exactly when status is queued or applied',
    );
  }
  return Object.freeze(acknowledgement);
}

export function validateRuntimeCancellationResult(
  value: unknown,
  location = 'runtimeCancellationResult',
): RuntimeCancellationResult {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [...SIGNAL_KEYS, 'operationKey', 'requestHash', 'fence', 'status', 'cancelledAt', 'reason'],
    [],
    location,
  );
  return Object.freeze({
    ...validateSignalIdentity(record, location),
    operationKey: expectString(record.operationKey, `${location}.operationKey`),
    requestHash: expectString(record.requestHash, `${location}.requestHash`),
    fence: validateSupervisorFence(record.fence, `${location}.fence`),
    status: expectEnum(
      record.status,
      ['cancelled', 'already_terminal', 'rejected', 'cleanup_failed'] as const,
      `${location}.status`,
    ),
    cancelledAt: expectIsoTimestamp(record.cancelledAt, `${location}.cancelledAt`),
    reason: expectString(record.reason, `${location}.reason`),
  });
}

export function validateRuntimeDispatchContext(
  value: unknown,
  adapterId: string,
  capabilityIds: readonly string[],
): DispatchContext {
  const context = validateDispatchContext(value, 'dispatchContext');
  if (context.adapterCapability.adapterId !== adapterId) {
    throw new RuntimeAdapterError(
      'invalid_runtime_contract',
      `dispatchContext.adapterCapability.adapterId must be ${adapterId}`,
    );
  }
  if (!capabilityIds.includes(context.adapterCapability.capabilityId)) {
    throw new RuntimeAdapterError(
      'capability_unsupported',
      `dispatchContext.adapterCapability.capabilityId is unsupported by ${adapterId}`,
    );
  }
  return context;
}

export function capabilityForEffect(effect: RuntimeEffect): RuntimeCapabilityName {
  if (effect.kind === 'pause') return 'cooperativePause';
  return effect.delivery === 'live' ? 'liveInstructions' : 'nextStartInstructions';
}

export function assertRuntimeIdentity(
  expected: Pick<AdapterDispatchHandle, 'adapterId' | 'handleId' | 'goalId' | 'taskId' | 'unitId' | 'dispatchId' | 'dispatchGeneration'>,
  actual: Pick<AdapterDispatchHandle, 'adapterId' | 'handleId' | 'goalId' | 'taskId' | 'unitId' | 'dispatchId' | 'dispatchGeneration'>,
  location = 'runtimeSignal',
): void {
  for (const key of SIGNAL_KEYS) {
    if (expected[key] !== actual[key]) {
      const code = key === 'dispatchGeneration' ? 'stale_generation' : 'invalid_runtime_contract';
      throw new RuntimeAdapterError(code, `${location}.${key} does not match its dispatch handle`);
    }
  }
}

export function assertDispatchHandleIdentity(
  expected: AdapterDispatchHandle,
  actual: AdapterDispatchHandle,
  location = 'adapterDispatchHandle',
): void {
  for (const key of HANDLE_KEYS) {
    if (expected[key] !== actual[key]) {
      const code = key === 'dispatchGeneration' ? 'stale_generation' : 'invalid_runtime_contract';
      throw new RuntimeAdapterError(code, `${location}.${key} does not match its durable dispatch handle`);
    }
  }
}

export function assertEffectIdentity(handle: AdapterDispatchHandle, effect: RuntimeEffect): void {
  for (const key of ['goalId', 'taskId', 'unitId', 'dispatchId', 'dispatchGeneration'] as const) {
    if (handle[key] !== effect[key]) {
      const code = key === 'dispatchGeneration' ? 'stale_generation' : 'invalid_runtime_contract';
      throw new RuntimeAdapterError(code, `runtimeEffect.${key} does not match its dispatch handle`);
    }
  }
}

export function unsupportedEffectAcknowledgement(
  operationKey: string,
  requestHash: string,
  fence: SupervisorFence,
  handle: AdapterDispatchHandle,
  effect: RuntimeEffect,
  acknowledgedAt: string,
  capability: RuntimeCapabilityName,
): RuntimeEffectAcknowledgement {
  return Object.freeze({
    adapterId: handle.adapterId,
    handleId: handle.handleId,
    goalId: handle.goalId,
    taskId: handle.taskId,
    unitId: handle.unitId,
    dispatchId: handle.dispatchId,
    dispatchGeneration: handle.dispatchGeneration,
    operationKey,
    requestHash,
    fence,
    effectId: effect.effectId,
    status: 'capability_unsupported',
    acknowledgedAt,
    reason: `runtime capability ${capability} is unsupported`,
  });
}
