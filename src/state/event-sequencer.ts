import {
  createHash,
  createPublicKey,
  randomUUID,
  verify as verifySignature,
} from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import {
  CONTROL_PLANE_SCHEMA_VERSION,
  UINT64_MAX,
  CanonicalSchemaError,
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
  writeCanonicalJsonFileAtomic,
} from './control-plane-schema.js';
import {
  readStableBootIdentity,
  readStableProcessStartIdentity,
} from './actor-context.js';
import { validateGoalRecord } from './goals.js';
import {
  type ZigrixPaths,
  resolveEventSequencerLockPath,
  resolveEventSequencerLogPath,
  resolveEventSequencerStatePath,
  resolveGoalPath,
  resolveSnapshotPath,
} from './paths.js';
import type {
  MutationDelivery,
  MutationDeliveryProof,
  MutationEvent,
  MutationSequencerCommitProof,
} from './mutation-coordinator.js';

const EVENT_SEQUENCER_SCHEMA_VERSION = CONTROL_PLANE_SCHEMA_VERSION;
const LOCK_RETRY_MS = 10;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_SUBSCRIPTION_LEASE_MS = 30_000;
const MAX_SUBSCRIPTION_LEASE_MS = 5 * 60_000;
// Canonical record bytes include the trailing newline used by durable JSON framing.
export const MAX_CANONICAL_RECORD_BYTES = 67_108_864;
// Broker stdout is uint64be payload length, one status byte, then raw record bytes.
const MAX_DESCRIPTOR_BROKER_OUTPUT_BYTES = MAX_CANONICAL_RECORD_BYTES + 9;
const AUTHORITY_WITNESS_FILE = 'event-sequencer-authority.json';
const RETENTION_PROOF_DIRECTORY = 'event-retention-proofs';
const PROJECTION_PRODUCER_REGISTRY_FILE = 'event-projection-producer-registry.json';
const PROJECTION_RECEIPT_DIRECTORY = 'event-projection-receipts';
const SUBSCRIPTION_PIN_DIRECTORY = 'event-subscription-pins';
const MUTATION_DELIVERY_DIRECTORY = 'mutation-delivery-receipts';
const EXTERNAL_INITIALIZATION_MARKER = '.event-sequencer-initialized';
const GOAL_STORE_DESCRIPTOR_BROKER = String.raw`
import json,os,stat,sys
MAX_RECORD=67108864
MAX_REQUEST=65536
request_bytes=sys.stdin.buffer.read(MAX_REQUEST+1)
if len(request_bytes) > MAX_REQUEST:
 raise RuntimeError("Goal-store descriptor broker request is oversized")
request=json.loads(request_bytes.decode("utf-8","strict"))
if type(request) is not dict or set(request) != {"name"} or type(request["name"]) is not str:
 raise RuntimeError("Goal-store descriptor broker request is invalid")
name=request["name"]
parent=os.fstat(3)
saved=os.open(".",os.O_RDONLY)
try:
 os.fchdir(3)
 cwd=os.stat(".")
 if cwd.st_dev != parent.st_dev or cwd.st_ino != parent.st_ino:
  raise RuntimeError("Goal-store descriptor identity mismatch")
 try:
  fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW)
 except FileNotFoundError:
  response=b"\x00"
 else:
  try:
   before=os.fstat(fd)
   if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
    raise RuntimeError("Goal leaf identity is unsafe")
   if before.st_size > MAX_RECORD:
    raise RuntimeError("Goal record exceeds the 67108864-byte canonical record limit")
   chunks=[]
   size=0
   while True:
    chunk=os.read(fd,min(65536,MAX_RECORD+1-size))
    if not chunk: break
    size+=len(chunk)
    if size > MAX_RECORD:
     raise RuntimeError("Goal record exceeds the 67108864-byte canonical record limit")
    chunks.append(chunk)
   after=os.fstat(fd)
   if (before.st_dev,before.st_ino,before.st_size,before.st_mtime_ns,before.st_ctime_ns) != (after.st_dev,after.st_ino,after.st_size,after.st_mtime_ns,after.st_ctime_ns):
    raise RuntimeError("Goal leaf changed while being read")
   response=b"\x01"+b"".join(chunks)
  finally:
   os.close(fd)
finally:
 os.fchdir(saved)
 restored=os.stat(".")
 expected=os.fstat(saved)
 if restored.st_dev != expected.st_dev or restored.st_ino != expected.st_ino:
  raise RuntimeError("Goal-store descriptor broker cwd restoration failed")
 os.close(saved)
sys.stdout.buffer.write(len(response).to_bytes(8,"big")+response)
`;

function readGoalLeafAtDescriptor(
  descriptor: number,
  filename: string,
): { exists: false } | { exists: true; content: string } {
  const request = Buffer.from(`${JSON.stringify({ name: filename })}\n`, 'utf8');
  const output = execFileSync('/usr/bin/python3', ['-I', '-c', GOAL_STORE_DESCRIPTOR_BROKER], {
    env: {
      LC_ALL: 'C',
      LANG: 'C',
      TZ: 'UTC',
      NODE_ENV: 'production',
    },
    input: request,
    maxBuffer: MAX_DESCRIPTOR_BROKER_OUTPUT_BYTES,
    stdio: ['pipe', 'pipe', 'pipe', descriptor],
  });
  if (output.byteLength < 9 || output.byteLength > MAX_DESCRIPTOR_BROKER_OUTPUT_BYTES) {
    throw new Error('Goal-store descriptor broker returned an invalid framed result');
  }
  const payloadLengthValue = output.readBigUInt64BE(0);
  if (payloadLengthValue > BigInt(MAX_CANONICAL_RECORD_BYTES + 1)) {
    throw new Error('Goal-store descriptor broker returned an oversized framed result');
  }
  const payloadLength = Number(payloadLengthValue);
  if (output.byteLength !== payloadLength + 8) {
    throw new Error('Goal-store descriptor broker returned a truncated or trailing framed result');
  }
  const status = output[8];
  if (status === 0 && payloadLength === 1) return { exists: false };
  if (status !== 1 || payloadLength < 1) {
    throw new Error('Goal-store descriptor broker returned an invalid read status');
  }
  const bytes = output.subarray(9);
  if (bytes.byteLength > MAX_CANONICAL_RECORD_BYTES) {
    throw new Error(
      `Goal record exceeds the ${MAX_CANONICAL_RECORD_BYTES}-byte canonical record limit`,
    );
  }
  try {
    return {
      exists: true,
      content: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    };
  } catch {
    throw new Error('Goal record is not strict UTF-8');
  }
}
export const REQUIRED_RETENTION_PROJECTIONS = ['goals', 'tasks', 'index'] as const;
function canonicalRecordByteLength(value: unknown): number {
  return Buffer.byteLength(`${JSON.stringify(value)}\n`, 'utf8');
}

function assertCanonicalRecordSize(value: unknown, location: string): void {
  const size = canonicalRecordByteLength(value);
  if (size > MAX_CANONICAL_RECORD_BYTES) {
    throw new Error(
      `${location} exceeds the ${MAX_CANONICAL_RECORD_BYTES}-byte canonical record limit`,
    );
  }
}

function collectFailure(failures: unknown[], callback: () => void): void {
  try {
    callback();
  } catch (error) {
    failures.push(error);
  }
}

function collectCleanupFailure(failures: unknown[], callback: () => void): void {
  try {
    callback();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failures.push(error);
  }
}

function throwCollectedFailures(failures: readonly unknown[], message: string): void {
  if (failures.length === 0) return;
  if (failures.length === 1) throw failures[0];
  throw new AggregateError(failures, message, { cause: failures[0] });
}
export type RequiredRetentionProjection = typeof REQUIRED_RETENTION_PROJECTIONS[number];

export type GoalBaseWitness =
  | { schemaVersion: 1; kind: 'absent' }
  | { schemaVersion: 1; kind: 'goal'; pointer: GoalPointer };

export type CommandLedgerCheckpoint = {
  schemaVersion: 1;
  kind: 'event_command_ledger_checkpoint';
  throughEventId: DecimalUint64;
  checkpoint: JsonValue;
};

type EventSequencerAuthorityTransition = {
  generation: DecimalUint64;
  priorStateHash: string;
  stateHash: string;
  state: EventSequencerState;
};

type EventSequencerAuthorityWitness = {
  schemaVersion: 2;
  kind: 'event_sequencer_authority_witness';
  generation: DecimalUint64;
  epoch: string;
  nextEventId: DecimalUint64;
  resolvedHighWatermark: DecimalUint64;
  retentionLowWatermark: DecimalUint64;
  committedStateHash: string;
  committedState: EventSequencerState;
  pending: EventSequencerAuthorityTransition | null;
  authorityFloorId?: string;
};

type EventAuthorityFloorRecord = {
  schemaVersion: 1;
  kind: 'event_authority_floor';
  authorityFloorId: string;
  epoch: string;
  generation: DecimalUint64;
  stateHash: string;
  previousRecordHash: string | null;
  fileDev: string;
  fileIno: string;
  parentDev: string;
  parentIno: string;
};

type EventAuthorityFloor = {
  records: EventAuthorityFloorRecord[];
  bytes: number;
};

export type ProjectionProducerRegistry = {
  schemaVersion: 1;
  kind: 'event_projection_producer_registry';
  producerId: string;
  producerGeneration: DecimalUint64;
  producerVersion: DecimalUint64;
  publicKeyPem: string;
};

export type ProjectionCursorReceiptClaims = {
  schemaVersion: 1;
  kind: 'event_projection_cursor_receipt';
  producerId: string;
  producerGeneration: DecimalUint64;
  producerVersion: DecimalUint64;
  throughEventId: DecimalUint64;
  projectionCursors: Record<RequiredRetentionProjection, DecimalUint64>;
  projectionCursorsHash: string;
};

export type ProjectionCursorReceipt = ProjectionCursorReceiptClaims & {
  proofBytes: string;
};

type DurableRetentionProof = {
  schemaVersion: 2;
  kind: 'event_retention_proof';
  throughEventId: DecimalUint64;
  snapshotHash: string;
  checkpointBytes: string;
  checkpointHash: string;
  producerRegistryHash: string;
  projectionReceipt: ProjectionCursorReceipt;
  projectionReceiptHash: string;
  goalSetHash: string;
};

export type GoalPointer = {
  goalId: string;
  revision: number;
  hash: string;
};

export type EventReservationStatus = 'reserved' | 'committed' | 'tombstone';
export type EventReservationClass = 'legacy_unknown' | 'plain_event' | 'canonical_mutation';

export type EventReservation = {
  eventId: DecimalUint64;
  operationId: string;
  reservationClass: EventReservationClass;
  plannedGoal: GoalPointer | null;
  baseGoalWitness: GoalBaseWitness | null;
  plannedEvent: { [key: string]: JsonValue };
  reservedAt: string;
  status: EventReservationStatus;
  resolvedAt: string | null;
};
export type CompactedOperation = {
  operationId: string;
  requestHash: string;
  eventId: DecimalUint64;
  event: ResolvedEvent;
};

export type ExactOperationIndex = Record<string, CompactedOperation[]>;

export type EventSequencerState = {
  schemaVersion: typeof EVENT_SEQUENCER_SCHEMA_VERSION;
  kind: 'event_sequencer_state';
  epoch: string;
  nextEventId: DecimalUint64;
  resolvedHighWatermark: DecimalUint64;
  retentionLowWatermark: DecimalUint64;
  reservations: EventReservation[];
  /**
   * Exact idempotency history for every operation compacted from the event log.
   * Buckets are keyed by a domain-separated operation ID hash; entries retain
   * the full operation ID and request/event identity to make collisions safe.
   */
  compactedOperations: ExactOperationIndex;
  retentionProofHash: string | null;
};

export type SequencedEvent = {
  schemaVersion: typeof EVENT_SEQUENCER_SCHEMA_VERSION;
  kind: 'event';
  eventId: DecimalUint64;
  operationId: string;
  goal: GoalPointer | null;
  payload: { [key: string]: JsonValue };
  committedAt: string;
};

export type CanonicalReservationAbortBinding = Readonly<{
  goalId: string;
  operationId: string;
  requestHash: string;
}>;

export type EventHole = {
  schemaVersion: typeof EVENT_SEQUENCER_SCHEMA_VERSION;
  kind: 'event_hole';
  eventId: DecimalUint64;
  operationId: string;
  plannedGoal: GoalPointer | null;
  reason: 'uncommitted_reservation';
  resolvedAt: string;
};

export type ResolvedEvent = SequencedEvent | EventHole;
export type EventOperationWitness = Readonly<{
  operationId: string;
  requestHash: string;
  eventId: DecimalUint64;
  event: ResolvedEvent;
}>;
type MutationDeliveryReceipt = {
  schemaVersion: 2;
  kind: 'mutation_delivery_receipt';
  delivery: MutationDelivery;
  deliveryHash: string;
  durableDeliveryId: string;
  eventId: DecimalUint64;
};

export type AppendCanonicalEventRequest = {
  operationId: string;
  plannedGoal: GoalPointer | null;
  event: Record<string, unknown>;
  /**
   * Optional canonical pointer commit. It runs while the global event lock is
   * held, after the event ID reservation is durable and before the event is
   * resolved. Callbacks that do not consume the argument remain compatible.
   */
  commit?: (eventId: DecimalUint64) => void;
};

/**
 * MutationCoordinator adapter contract. The planned hash is mandatory so a
 * reservation can be recovered after the Goal commit but before event append.
 */
export type MutationSequencerEvent = {
  operationId: string;
  goalId: string;
  plannedRevision: number;
  plannedGoalHash: string;
  event: Record<string, unknown>;
};

export type ReplayResult =
  | {
    kind: 'events';
    fromEventId: DecimalUint64;
    throughEventId: DecimalUint64;
    events: ResolvedEvent[];
  }
  | {
    kind: 'snapshot_required';
    retentionLowWatermark: DecimalUint64;
    resolvedHighWatermark: DecimalUint64;
  };
export type ReplayWithSubscriptionResult =
  | {
    kind: 'events';
    replay: Extract<ReplayResult, { kind: 'events' }>;
    subscription: EventSubscription;
  }
  | Extract<ReplayResult, { kind: 'snapshot_required' }>;
type EventSubscriptionRead = {
  replay: ReplayResult;
  epoch: string;
  deliveryGeneration: DecimalUint64 | null;
  throughEventId: DecimalUint64 | null;
};
type EventSubscriptionAcknowledgement = {
  epoch: string;
  deliveryGeneration: DecimalUint64;
  throughEventId: DecimalUint64;
};

export type GoalPointerManifestEntry = GoalPointer & {
  filename: string;
  snapshot: JsonValue;
};

export type SnapshotManifest = {
  schemaVersion: typeof EVENT_SEQUENCER_SCHEMA_VERSION;
  kind: 'event_snapshot_manifest';
  highWatermarkEventId: DecimalUint64;
  startEventId: DecimalUint64;
  capturedAt: string;
  goalSetHash: string;
  goalPointers: GoalPointerManifestEntry[];
  commandLedgerCheckpoint: CommandLedgerCheckpoint;
  commandLedgerCheckpointBytes: string;
  commandLedgerCheckpointHash: string;
};

export type MaterializedSnapshot = {
  highWatermarkEventId: DecimalUint64;
  goals: JsonValue[];
  commandLedgerCheckpoint: CommandLedgerCheckpoint;
  commandLedgerCheckpointBytes: string;
  commandLedgerCheckpointHash: string;
};

export type RetentionProof = {
  throughEventId: DecimalUint64;
};

export type EventSequencerFaultStage =
  | 'after_reservation'
  | 'after_commit'
  | 'after_log_append'
  | 'after_resolution'
  | 'after_pending_authority'
  | 'after_state_before_authority_finalization'
  | 'after_initial_authority'
  | 'after_witness_before_floor'
  | 'after_retention_watermark'
  | 'after_retention_log'
  | 'after_retention_compaction'
  | 'before_goal_leaf_read'
  | 'after_goal_leaf_read';

export type EventSequencerOptions = {
  lockTimeoutMs?: number;
  subscriptionLeaseMs?: number;
  faultInjector?: (stage: EventSequencerFaultStage, eventId: DecimalUint64) => void;
  now?: () => string;
  processStartIdForPid?: (pid: number) => string | null;
  bootIdentity?: () => string | null;
};
type EventSubscriptionPin = {
  schemaVersion: 2;
  kind: 'event_subscription_pin';
  subscriptionId: string;
  epoch: string;
  startEventId: DecimalUint64;
  cursor: DecimalUint64;
  deliveryGeneration: DecimalUint64;
  pendingThroughEventId: DecimalUint64 | null;
  expiresAt: string;
};

type LockRecord = {
  schemaVersion: 1;
  kind: 'event_sequencer_lock';
  pid: number;
  nonce: string;
  bootId: string;
  processStartId: string;
  createdAt: string;
};
export type EventSequencerCompositionIdentity = Readonly<{
  baseDir: string;
  baseDev: number;
  baseIno: number;
  targets: ReadonlyArray<Readonly<{
    filePath: string;
    parentPath: string;
    parentDev: number;
    parentIno: number;
    rejectMultipleLinks: boolean;
  }>>;
  goalStore: Readonly<{
    path: string;
    dev: number;
    ino: number;
  }>;
}>;

function readEventSequencerCompositionIdentity(paths: Readonly<ZigrixPaths>): EventSequencerCompositionIdentity {
  const baseDir = fs.realpathSync.native(path.resolve(paths.baseDir));
  const baseStat = fs.lstatSync(baseDir);
  if (!baseStat.isDirectory() || baseStat.isSymbolicLink()) {
    throw new Error('EventSequencer baseDir must be a real directory');
  }
  const goalStorePath = fs.realpathSync.native(path.resolve(paths.goalsDir));
  const goalStoreStat = fs.lstatSync(goalStorePath);
  if (!goalStoreStat.isDirectory() || goalStoreStat.isSymbolicLink()) {
    throw new Error('EventSequencer Goal store must be a real directory');
  }
  const targets = [
    { filePath: path.resolve(resolveEventSequencerStatePath(paths)), rejectMultipleLinks: true },
    { filePath: path.resolve(resolveEventSequencerLogPath(paths)), rejectMultipleLinks: true },
    { filePath: path.resolve(resolveEventSequencerLockPath(paths)), rejectMultipleLinks: false },
    {
      filePath: path.resolve(paths.baseDir, MUTATION_DELIVERY_DIRECTORY, '.composition-anchor'),
      rejectMultipleLinks: true,
    },
  ].map((target) => {
    // Targets may not exist yet, so canonicalize their existing parent before
    // comparing with the canonical base (for example, /var versus /private/var).
    const parentPath = fs.realpathSync.native(path.dirname(target.filePath));
    const parentStat = fs.lstatSync(parentPath);
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
      throw new Error('EventSequencer path parent must be a real directory');
    }
    const filePath = path.join(parentPath, path.basename(target.filePath));
    const relative = path.relative(baseDir, filePath);
    if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error('EventSequencer paths must be contained by baseDir');
    }
    return {
      ...target,
      filePath,
      parentPath,
      parentDev: parentStat.dev,
      parentIno: parentStat.ino,
    };
  });
  return Object.freeze({
    baseDir,
    baseDev: baseStat.dev,
    baseIno: baseStat.ino,
    targets: Object.freeze(targets.map((target) => Object.freeze(target))),
    goalStore: Object.freeze({
      path: goalStorePath,
      dev: goalStoreStat.dev,
      ino: goalStoreStat.ino,
    }),
  });
}
type LoadedEventLog = {
  records: ResolvedEvent[];
  tail: 'none' | 'complete_without_terminator' | 'torn';
};

function compareIds(left: DecimalUint64, right: DecimalUint64): number {
  const leftValue = BigInt(left);
  const rightValue = BigInt(right);
  return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
}

function compareCodeUnits(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function incrementId(value: DecimalUint64, location: string): DecimalUint64 {
  const parsed = BigInt(expectDecimalUint64(value, location));
  if (parsed >= UINT64_MAX) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'uint64 sequence is exhausted');
  }
  return (parsed + 1n).toString();
}
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => compareCodeUnits(left, right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
export function resolveProjectionProducerRegistryPath(paths: Readonly<ZigrixPaths>): string {
  return path.join(paths.baseDir, PROJECTION_PRODUCER_REGISTRY_FILE);
}

export function resolveProjectionCursorReceiptPath(
  paths: Readonly<ZigrixPaths>,
  throughEventId: DecimalUint64,
): string {
  return path.join(paths.baseDir, PROJECTION_RECEIPT_DIRECTORY, `${throughEventId}.json`);
}

export function projectionCursorReceiptSigningBytes(
  claims: ProjectionCursorReceiptClaims,
): Buffer {
  return Buffer.from(
    `zigrix:event-projection-cursor-receipt:v1\0${stableJson(claims)}`,
    'utf8',
  );
}
function immutableClone<T>(value: T): T {
  const cloned = structuredClone(value);
  const freeze = (item: unknown): void => {
    if (item === null || typeof item !== 'object' || Object.isFrozen(item)) return;
    for (const child of Object.values(item as Record<string, unknown>)) freeze(child);
    Object.freeze(item);
  };
  freeze(cloned);
  return cloned;
}


function requestHash(
  operationId: string,
  plannedGoal: GoalPointer | null,
  plannedEvent: { [key: string]: JsonValue },
): string {
  return createHash('sha256')
    .update(`zigrix:event-request:v1\0${stableJson({ operationId, plannedGoal, plannedEvent })}`)
    .digest('hex');
}
function operationIndexKey(operationId: string): string {
  return createHash('sha256')
    .update(`zigrix:event-operation-id:v1\0${operationId}`)
    .digest('hex');
}

function emptyOperationIndex(): ExactOperationIndex {
  return Object.create(null) as ExactOperationIndex;
}

function addToOperationIndex(index: ExactOperationIndex, operation: CompactedOperation): void {
  const key = operationIndexKey(operation.operationId);
  const bucket = index[key] ?? [];
  const existing = bucket.find((item) => item.operationId === operation.operationId);
  if (existing) {
    if (
      existing.requestHash !== operation.requestHash
      || existing.eventId !== operation.eventId
      || stableJson(existing.event) !== stableJson(operation.event)
    ) {
      throw new Error(`operation ${operation.operationId} conflicts with its exact idempotency index`);
    }
    return;
  }
  index[key] = [...bucket, operation];
}

function operationIndexEntries(index: ExactOperationIndex): CompactedOperation[] {
  return Object.values(index).flat();
}



function validateGoalPointer(value: unknown, location: string): GoalPointer {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['goalId', 'revision', 'hash'], [], location);
  return {
    goalId: expectString(record.goalId, `${location}.goalId`),
    revision: expectSafeInteger(record.revision, `${location}.revision`),
    hash: expectString(record.hash, `${location}.hash`),
  };
}
function hashValue(domain: string, value: unknown): string {
  return createHash('sha256').update(`${domain}\0${stableJson(value)}`).digest('hex');
}

function expectSha256(value: unknown, location: string): string {
  const hash = expectString(value, location);
  if (!/^[0-9a-f]{64}$/.test(hash)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'expected a SHA-256 hash');
  }
  return hash;
}
function validateEventSubscriptionPin(
  value: unknown,
  location = 'eventSubscriptionPin',
): EventSubscriptionPin {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'schemaVersion',
      'kind',
      'subscriptionId',
      'epoch',
      'startEventId',
      'cursor',
      'deliveryGeneration',
      'pendingThroughEventId',
      'expiresAt',
    ],
    [],
    location,
  );
  if (record.schemaVersion !== 2 || record.kind !== 'event_subscription_pin') {
    throw new CanonicalSchemaError('unknown_schema', location, 'expected event subscription pin schema version 2');
  }
  const startEventId = expectDecimalUint64(record.startEventId, `${location}.startEventId`);
  const cursor = expectDecimalUint64(record.cursor, `${location}.cursor`);
  const deliveryGeneration = expectDecimalUint64(
    record.deliveryGeneration,
    `${location}.deliveryGeneration`,
  );
  const pendingThroughEventId = record.pendingThroughEventId === null
    ? null
    : expectDecimalUint64(record.pendingThroughEventId, `${location}.pendingThroughEventId`);
  if (startEventId === '0' || BigInt(cursor) + 1n < BigInt(startEventId)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'cursor must be at or beyond startEventId - 1');
  }
  if (pendingThroughEventId !== null && compareIds(pendingThroughEventId, cursor) <= 0) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.pendingThroughEventId`,
      'must be greater than the acknowledged cursor',
    );
  }
  return {
    schemaVersion: 2,
    kind: 'event_subscription_pin',
    subscriptionId: expectString(record.subscriptionId, `${location}.subscriptionId`),
    epoch: expectString(record.epoch, `${location}.epoch`),
    startEventId,
    cursor,
    deliveryGeneration,
    pendingThroughEventId,
    expiresAt: expectIsoTimestamp(record.expiresAt, `${location}.expiresAt`),
  };
}

function goalFilename(goalId: string): string {
  return `v1-${createHash('sha256').update(goalId, 'utf8').digest('hex')}.json`;
}

function validateGoalBaseWitness(value: unknown, location: string): GoalBaseWitness {
  const record = expectRecord(value, location);
  if (record.schemaVersion !== 1) {
    throw new CanonicalSchemaError('unknown_schema', location, 'expected Goal base witness schema version 1');
  }
  if (record.kind === 'absent') {
    expectExactKeys(record, ['schemaVersion', 'kind'], [], location);
    return { schemaVersion: 1, kind: 'absent' };
  }
  if (record.kind === 'goal') {
    expectExactKeys(record, ['schemaVersion', 'kind', 'pointer'], [], location);
    return {
      schemaVersion: 1,
      kind: 'goal',
      pointer: validateGoalPointer(record.pointer, `${location}.pointer`),
    };
  }
  throw new CanonicalSchemaError('unknown_schema', `${location}.kind`, 'expected absent or goal');
}

function validateCommandLedgerCheckpoint(
  value: unknown,
  location: string,
  expectedThroughEventId?: DecimalUint64,
): CommandLedgerCheckpoint {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['schemaVersion', 'kind', 'throughEventId', 'checkpoint'], [], location);
  if (record.schemaVersion !== 1 || record.kind !== 'event_command_ledger_checkpoint') {
    throw new CanonicalSchemaError('unknown_schema', location, 'expected command ledger checkpoint schema version 1');
  }
  const throughEventId = expectDecimalUint64(record.throughEventId, `${location}.throughEventId`);
  if (expectedThroughEventId !== undefined && throughEventId !== expectedThroughEventId) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.throughEventId`,
      `must equal snapshot high watermark ${expectedThroughEventId}`,
    );
  }
  return {
    schemaVersion: 1,
    kind: 'event_command_ledger_checkpoint',
    throughEventId,
    checkpoint: expectJsonValue(record.checkpoint, `${location}.checkpoint`),
  };
}

function validateAuthorityTransition(
  value: unknown,
  location: string,
): EventSequencerAuthorityTransition {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['generation', 'priorStateHash', 'stateHash', 'state'], [], location);
  const state = validateEventSequencerState(record.state, `${location}.state`);
  const transition = {
    generation: expectDecimalUint64(record.generation, `${location}.generation`),
    priorStateHash: expectSha256(record.priorStateHash, `${location}.priorStateHash`),
    stateHash: expectSha256(record.stateHash, `${location}.stateHash`),
    state,
  } satisfies EventSequencerAuthorityTransition;
  if (
    transition.generation === '0'
    || (
      transition.stateHash !== hashValue('zigrix:event-sequencer-state:v1', state)
      && transition.stateHash !== hashValue('zigrix:event-sequencer-state:v1', record.state)
    )
  ) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'pending authority state hash is invalid');
  }
  return transition;
}

function validateAuthorityWitness(
  value: unknown,
  location = 'eventSequencerAuthorityWitness',
): EventSequencerAuthorityWitness {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'schemaVersion',
      'kind',
      'generation',
      'epoch',
      'nextEventId',
      'resolvedHighWatermark',
      'retentionLowWatermark',
      'committedStateHash',
      'committedState',
      'pending',
    ],
    ['authorityFloorId'],
    location,
  );
  if (record.schemaVersion !== 2 || record.kind !== 'event_sequencer_authority_witness') {
    throw new CanonicalSchemaError('unknown_schema', location, 'expected event sequencer authority witness schema version 2');
  }
  const committedState = validateEventSequencerState(
    record.committedState,
    `${location}.committedState`,
  );
  const witness = {
    schemaVersion: 2,
    kind: 'event_sequencer_authority_witness',
    generation: expectDecimalUint64(record.generation, `${location}.generation`),
    epoch: expectString(record.epoch, `${location}.epoch`),
    nextEventId: expectDecimalUint64(record.nextEventId, `${location}.nextEventId`),
    resolvedHighWatermark: expectDecimalUint64(record.resolvedHighWatermark, `${location}.resolvedHighWatermark`),
    retentionLowWatermark: expectDecimalUint64(record.retentionLowWatermark, `${location}.retentionLowWatermark`),
    committedStateHash: expectSha256(record.committedStateHash, `${location}.committedStateHash`),
    committedState,
    pending: record.pending === null
      ? null
      : validateAuthorityTransition(record.pending, `${location}.pending`),
    ...(record.authorityFloorId === undefined ? {} : {
      authorityFloorId: expectString(record.authorityFloorId, `${location}.authorityFloorId`),
    }),
  } satisfies EventSequencerAuthorityWitness;
  if (
    witness.generation === '0'
    || (
      witness.committedStateHash !== hashValue('zigrix:event-sequencer-state:v1', committedState)
      && witness.committedStateHash !== hashValue('zigrix:event-sequencer-state:v1', record.committedState)
    )
    || witness.epoch !== committedState.epoch
    || witness.nextEventId !== committedState.nextEventId
    || witness.resolvedHighWatermark !== committedState.resolvedHighWatermark
    || witness.retentionLowWatermark !== committedState.retentionLowWatermark
  ) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'authority witness does not match committed state');
  }
  if (
    witness.pending !== null
    && (
      witness.pending.priorStateHash !== witness.committedStateHash
      || witness.pending.generation !== incrementId(witness.generation, `${location}.generation`)
      || witness.pending.state.epoch !== witness.epoch
    )
  ) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'pending authority transition is not bound to committed state');
  }
  return witness;
}

function validateProjectionCursors(
  value: unknown,
  location: string,
): Record<RequiredRetentionProjection, DecimalUint64> {
  const record = expectRecord(value, location);
  expectExactKeys(record, [...REQUIRED_RETENTION_PROJECTIONS], [], location);
  return Object.fromEntries(REQUIRED_RETENTION_PROJECTIONS.map((name) => [
    name,
    expectDecimalUint64(record[name], `${location}.${name}`),
  ])) as Record<RequiredRetentionProjection, DecimalUint64>;
}

function validateProjectionProducerRegistry(
  value: unknown,
  location = 'projectionProducerRegistry',
): ProjectionProducerRegistry {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'schemaVersion',
      'kind',
      'producerId',
      'producerGeneration',
      'producerVersion',
      'publicKeyPem',
    ],
    [],
    location,
  );
  if (record.schemaVersion !== 1 || record.kind !== 'event_projection_producer_registry') {
    throw new CanonicalSchemaError(
      'unknown_schema',
      location,
      'expected event projection producer registry schema version 1',
    );
  }
  const producerId = expectString(record.producerId, `${location}.producerId`);
  if (producerId.length === 0) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.producerId`, 'must not be empty');
  }
  const publicKeyPem = expectString(record.publicKeyPem, `${location}.publicKeyPem`);
  try {
    const publicKey = createPublicKey(publicKeyPem);
    if (publicKey.asymmetricKeyType !== 'ed25519') {
      throw new Error('not Ed25519');
    }
  } catch {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.publicKeyPem`,
      'must contain an Ed25519 public key',
    );
  }
  return {
    schemaVersion: 1,
    kind: 'event_projection_producer_registry',
    producerId,
    producerGeneration: expectDecimalUint64(
      record.producerGeneration,
      `${location}.producerGeneration`,
    ),
    producerVersion: expectDecimalUint64(record.producerVersion, `${location}.producerVersion`),
    publicKeyPem,
  };
}

function validateProjectionCursorReceipt(
  value: unknown,
  location = 'projectionCursorReceipt',
): ProjectionCursorReceipt {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'schemaVersion',
      'kind',
      'producerId',
      'producerGeneration',
      'producerVersion',
      'throughEventId',
      'projectionCursors',
      'projectionCursorsHash',
      'proofBytes',
    ],
    [],
    location,
  );
  if (record.schemaVersion !== 1 || record.kind !== 'event_projection_cursor_receipt') {
    throw new CanonicalSchemaError(
      'unknown_schema',
      location,
      'expected event projection cursor receipt schema version 1',
    );
  }
  const producerId = expectString(record.producerId, `${location}.producerId`);
  if (producerId.length === 0) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.producerId`, 'must not be empty');
  }
  const projectionCursors = validateProjectionCursors(
    record.projectionCursors,
    `${location}.projectionCursors`,
  );
  const projectionCursorsHash = expectSha256(
    record.projectionCursorsHash,
    `${location}.projectionCursorsHash`,
  );
  if (projectionCursorsHash !== hashValue('zigrix:event-projection-cursors:v1', projectionCursors)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.projectionCursorsHash`,
      'does not match cursors',
    );
  }
  const proofBytes = expectString(record.proofBytes, `${location}.proofBytes`);
  const decodedProof = Buffer.from(proofBytes, 'base64');
  if (
    decodedProof.length === 0
    || decodedProof.toString('base64') !== proofBytes
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.proofBytes`,
      'must be canonical non-empty base64',
    );
  }
  return {
    schemaVersion: 1,
    kind: 'event_projection_cursor_receipt',
    producerId,
    producerGeneration: expectDecimalUint64(
      record.producerGeneration,
      `${location}.producerGeneration`,
    ),
    producerVersion: expectDecimalUint64(record.producerVersion, `${location}.producerVersion`),
    throughEventId: expectDecimalUint64(record.throughEventId, `${location}.throughEventId`),
    projectionCursors,
    projectionCursorsHash,
    proofBytes,
  };
}

function projectionReceiptClaims(
  receipt: ProjectionCursorReceipt,
): ProjectionCursorReceiptClaims {
  const { proofBytes: _proofBytes, ...claims } = receipt;
  return claims;
}

function authenticateProjectionCursorReceipt(
  registry: ProjectionProducerRegistry,
  receipt: ProjectionCursorReceipt,
  location: string,
): void {
  if (
    receipt.producerId !== registry.producerId
    || receipt.producerGeneration !== registry.producerGeneration
    || receipt.producerVersion !== registry.producerVersion
  ) {
    throw new Error(`${location} producer identity does not match the durable trusted registry`);
  }
  const authentic = verifySignature(
    null,
    projectionCursorReceiptSigningBytes(projectionReceiptClaims(receipt)),
    createPublicKey(registry.publicKeyPem),
    Buffer.from(receipt.proofBytes, 'base64'),
  );
  if (!authentic) {
    throw new Error(`${location} durable proof bytes are not authentic`);
  }
  if (REQUIRED_RETENTION_PROJECTIONS.some(
    (name) => compareIds(receipt.projectionCursors[name], receipt.throughEventId) < 0,
  )) {
    throw new Error(`${location} contains a stale projection cursor`);
  }
}
type TrustedProjectionCursorReceipt = {
  registry: ProjectionProducerRegistry;
  registryHash: string;
  receipt: ProjectionCursorReceipt;
  receiptHash: string;
};

function readTrustedProjectionCursorReceipt(
  paths: Readonly<ZigrixPaths>,
  throughEventId: DecimalUint64,
): TrustedProjectionCursorReceipt {
  const registryPath = resolveProjectionProducerRegistryPath(paths);
  const registry = readCanonicalJsonFile(registryPath, validateProjectionProducerRegistry);
  if (registry === null) {
    throw new Error(`durable trusted projection producer registry ${registryPath} is required`);
  }
  const receiptDirectory = path.dirname(resolveProjectionCursorReceiptPath(paths, throughEventId));
  let receiptDirectoryStat: fs.Stats;
  try {
    receiptDirectoryStat = fs.lstatSync(receiptDirectory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`durable projection producer receipt directory ${receiptDirectory} is required`);
    }
    throw error;
  }
  if (!receiptDirectoryStat.isDirectory() || receiptDirectoryStat.isSymbolicLink()) {
    throw new Error('durable projection producer receipt directory must be a real directory');
  }
  const canonicalBase = fs.realpathSync.native(path.resolve(paths.baseDir));
  const canonicalReceiptDirectory = fs.realpathSync.native(receiptDirectory);
  const relativeReceiptDirectory = path.relative(canonicalBase, canonicalReceiptDirectory);
  if (
    relativeReceiptDirectory === ''
    || relativeReceiptDirectory === '..'
    || relativeReceiptDirectory.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativeReceiptDirectory)
  ) {
    throw new Error('durable projection producer receipt directory must be contained by baseDir');
  }
  const receiptPath = resolveProjectionCursorReceiptPath(paths, throughEventId);
  const receipt = readCanonicalJsonFile(receiptPath, validateProjectionCursorReceipt);
  if (receipt === null) {
    throw new Error(`durable projection producer receipt ${receiptPath} is required`);
  }
  if (receipt.throughEventId !== throughEventId) {
    throw new Error(`durable projection producer receipt must be bound to ${throughEventId}`);
  }
  authenticateProjectionCursorReceipt(registry, receipt, 'durable projection producer receipt');
  return {
    registry,
    registryHash: hashValue('zigrix:event-projection-producer-registry:v1', registry),
    receipt,
    receiptHash: hashValue('zigrix:event-projection-cursor-receipt:v1', receipt),
  };
}

function validateDurableRetentionProof(
  value: unknown,
  location = 'durableRetentionProof',
): DurableRetentionProof {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'schemaVersion',
      'kind',
      'throughEventId',
      'snapshotHash',
      'checkpointBytes',
      'checkpointHash',
      'producerRegistryHash',
      'projectionReceipt',
      'projectionReceiptHash',
      'goalSetHash',
    ],
    [],
    location,
  );
  if (record.schemaVersion !== 2 || record.kind !== 'event_retention_proof') {
    throw new CanonicalSchemaError('unknown_schema', location, 'expected event retention proof schema version 2');
  }
  const projectionReceipt = validateProjectionCursorReceipt(
    record.projectionReceipt,
    `${location}.projectionReceipt`,
  );
  const projectionReceiptHash = expectSha256(
    record.projectionReceiptHash,
    `${location}.projectionReceiptHash`,
  );
  if (
    projectionReceiptHash
    !== hashValue('zigrix:event-projection-cursor-receipt:v1', projectionReceipt)
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.projectionReceiptHash`,
      'does not match projection receipt',
    );
  }
  const checkpointBytes = expectString(record.checkpointBytes, `${location}.checkpointBytes`);
  const checkpointHash = expectSha256(record.checkpointHash, `${location}.checkpointHash`);
  if (createHash('sha256').update(Buffer.from(checkpointBytes, 'utf8')).digest('hex') !== checkpointHash) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.checkpointHash`, 'does not match checkpoint bytes');
  }
  return {
    schemaVersion: 2,
    kind: 'event_retention_proof',
    throughEventId: expectDecimalUint64(record.throughEventId, `${location}.throughEventId`),
    snapshotHash: expectSha256(record.snapshotHash, `${location}.snapshotHash`),
    checkpointBytes,
    checkpointHash,
    producerRegistryHash: expectSha256(
      record.producerRegistryHash,
      `${location}.producerRegistryHash`,
    ),
    projectionReceipt,
    projectionReceiptHash,
    goalSetHash: expectSha256(record.goalSetHash, `${location}.goalSetHash`),
  };
}

function validateEventPayload(value: unknown, location: string): { [key: string]: JsonValue } {
  const record = expectRecord(value, location);
  if ('eventId' in record) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.eventId`, 'is assigned by EventSequencer');
  }
  return expectJsonValue(record, location) as { [key: string]: JsonValue };
}
function mutationDeliveryId(
  delivery: MutationDelivery,
  deliveryHash: string,
  eventId: DecimalUint64,
): string {
  return hashValue('zigrix:mutation-delivery-receipt:v2', {
    operationId: delivery.operationId,
    journalHash: delivery.journalHash,
    requestHash: delivery.requestHash,
    eventHash: delivery.eventHash,
    authorityGeneration: delivery.authorityGeneration,
    deliveryHash,
    eventId,
  });
}

function mutationEnvelopeHash(value: unknown): string {
  const bytes = JSON.stringify(value);
  if (bytes === undefined) throw new Error('mutation envelope is not JSON serializable');
  return createHash('sha256').update(bytes).digest('hex');
}
function validateMutationDeliveryReceipt(
  value: unknown,
  location = 'mutationDeliveryReceipt',
): MutationDeliveryReceipt {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    ['schemaVersion', 'kind', 'delivery', 'deliveryHash', 'durableDeliveryId', 'eventId'],
    [],
    location,
  );
  if (record.schemaVersion !== 2 || record.kind !== 'mutation_delivery_receipt') {
    throw new CanonicalSchemaError('unknown_schema', location, 'expected mutation delivery receipt schema version 2');
  }
  const deliveryRecord = expectRecord(record.delivery, `${location}.delivery`);
  expectExactKeys(
    deliveryRecord,
    [
      'operationId',
      'goalId',
      'committedRevision',
      'journalHash',
      'requestHash',
      'plannedGoalHash',
      'authorityGeneration',
      'eventHash',
    ],
    [],
    `${location}.delivery`,
  );
  const delivery: MutationDelivery = {
    operationId: expectString(deliveryRecord.operationId, `${location}.delivery.operationId`),
    goalId: expectString(deliveryRecord.goalId, `${location}.delivery.goalId`),
    committedRevision: expectSafeInteger(
      deliveryRecord.committedRevision,
      `${location}.delivery.committedRevision`,
    ),
    journalHash: expectSha256(deliveryRecord.journalHash, `${location}.delivery.journalHash`),
    requestHash: expectSha256(deliveryRecord.requestHash, `${location}.delivery.requestHash`),
    plannedGoalHash: expectSha256(
      deliveryRecord.plannedGoalHash,
      `${location}.delivery.plannedGoalHash`,
    ),
    authorityGeneration: expectSafeInteger(
      deliveryRecord.authorityGeneration,
      `${location}.delivery.authorityGeneration`,
    ),
    eventHash: expectSha256(deliveryRecord.eventHash, `${location}.delivery.eventHash`),
  };
  const deliveryHash = expectSha256(record.deliveryHash, `${location}.deliveryHash`);
  if (deliveryHash !== hashValue('zigrix:mutation-delivery:v1', delivery)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.deliveryHash`, 'must bind the exact delivery');
  }
  const eventId = expectDecimalUint64(record.eventId, `${location}.eventId`);
  const durableDeliveryId = expectSha256(record.durableDeliveryId, `${location}.durableDeliveryId`);
  if (durableDeliveryId !== mutationDeliveryId(delivery, deliveryHash, eventId)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.durableDeliveryId`,
      'must be recomputed from the authoritative delivery fields',
    );
  }
  return {
    schemaVersion: 2,
    kind: 'mutation_delivery_receipt',
    delivery,
    deliveryHash,
    durableDeliveryId,
    eventId,
  };
}

function validateReservation(value: unknown, location: string): EventReservation {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    ['eventId', 'operationId', 'plannedGoal', 'plannedEvent', 'reservedAt', 'status', 'resolvedAt'],
    ['baseGoalWitness', 'reservationClass'],
    location,
  );
  const status = expectEnum(
    record.status,
    ['reserved', 'committed', 'tombstone'] as const,
    `${location}.status`,
  );
  const resolvedAt = record.resolvedAt === null
    ? null
    : expectIsoTimestamp(record.resolvedAt, `${location}.resolvedAt`);
  if ((status === 'reserved') !== (resolvedAt === null)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      location,
      'reserved status must be unresolved and resolved statuses must have resolvedAt',
    );
  }
  const plannedGoal = record.plannedGoal === null
    ? null
    : validateGoalPointer(record.plannedGoal, `${location}.plannedGoal`);
  const baseGoalWitness = record.baseGoalWitness === undefined || record.baseGoalWitness === null
    ? null
    : validateGoalBaseWitness(record.baseGoalWitness, `${location}.baseGoalWitness`);
  if (plannedGoal === null && baseGoalWitness !== null) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.baseGoalWitness`, 'requires a planned Goal');
  }
  if (
    plannedGoal !== null
    && baseGoalWitness?.kind === 'goal'
    && (
      baseGoalWitness.pointer.goalId !== plannedGoal.goalId
      || (
        baseGoalWitness.pointer.revision !== plannedGoal.revision
        && baseGoalWitness.pointer.revision !== plannedGoal.revision - 1
      )
    )
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.baseGoalWitness`,
      'must identify the planned Goal at its exact base or planned revision',
    );
  }
  const persistedReservationClass = record.reservationClass === undefined
    ? 'legacy_unknown'
    : expectEnum(
        record.reservationClass,
        ['legacy_unknown', 'plain_event', 'canonical_mutation'] as const,
        `${location}.reservationClass`,
      );
  const reservationClass = status === 'reserved'
    && plannedGoal === null
    && persistedReservationClass === 'legacy_unknown'
    ? 'plain_event'
    : persistedReservationClass;
  return {
    eventId: expectDecimalUint64(record.eventId, `${location}.eventId`),
    operationId: expectString(record.operationId, `${location}.operationId`),
    reservationClass,
    plannedGoal,
    baseGoalWitness,
    plannedEvent: validateEventPayload(record.plannedEvent, `${location}.plannedEvent`),
    reservedAt: expectIsoTimestamp(record.reservedAt, `${location}.reservedAt`),
    status,
    resolvedAt,
  };
}

export function validateEventSequencerState(
  value: unknown,
  location = 'eventSequencerState',
): EventSequencerState {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'schemaVersion',
      'kind',
      'nextEventId',
      'resolvedHighWatermark',
      'retentionLowWatermark',
      'reservations',
    ],
    ['compactedOperations', 'compactedOperationFilter', 'epoch', 'retentionProofHash'],
    location,
  );
  if (record.schemaVersion !== EVENT_SEQUENCER_SCHEMA_VERSION || record.kind !== 'event_sequencer_state') {
    throw new CanonicalSchemaError('unknown_schema', location, 'expected event sequencer state schema version 1');
  }
  if (!Array.isArray(record.reservations)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.reservations`, 'expected an array');
  }
  const epoch = record.epoch === undefined
    ? 'legacy-unbound'
    : expectString(record.epoch, `${location}.epoch`);
  if (epoch.length === 0) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.epoch`, 'must not be empty');
  }
  const retentionProofHash = record.retentionProofHash === undefined || record.retentionProofHash === null
    ? null
    : expectSha256(record.retentionProofHash, `${location}.retentionProofHash`);
  const nextEventId = expectDecimalUint64(record.nextEventId, `${location}.nextEventId`);
  const resolvedHighWatermark = expectDecimalUint64(
    record.resolvedHighWatermark,
    `${location}.resolvedHighWatermark`,
  );
  const retentionLowWatermark = expectDecimalUint64(
    record.retentionLowWatermark,
    `${location}.retentionLowWatermark`,
  );
  const reservations = record.reservations.map((item, index) =>
    validateReservation(item, `${location}.reservations[${index}]`));
  const compactedOperationsValue = record.compactedOperations ?? {};
  const validatedCompactedOperations = emptyOperationIndex();
  const validateCompactedOperation = (item: unknown, itemLocation: string): CompactedOperation => {
    const compacted = expectRecord(item, itemLocation);
    expectExactKeys(compacted, ['operationId', 'requestHash', 'event'], ['eventId'], itemLocation);
    const event = validateResolvedEvent(compacted.event, `${itemLocation}.event`);
    const operationId = expectString(compacted.operationId, `${itemLocation}.operationId`);
    const compactedRequestHash = expectSha256(compacted.requestHash, `${itemLocation}.requestHash`);
    const eventId = compacted.eventId === undefined
      ? event.eventId
      : expectDecimalUint64(compacted.eventId, `${itemLocation}.eventId`);
    if (event.operationId !== operationId || event.eventId !== eventId) {
      throw new CanonicalSchemaError('invalid_canonical', itemLocation, 'event must match operationId and eventId');
    }
    if (
      event.kind === 'event'
      && requestHash(operationId, event.goal, event.payload) !== compactedRequestHash
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        itemLocation,
        'requestHash must match the compacted event identity',
      );
    }
    return { operationId, requestHash: compactedRequestHash, eventId, event };
  };
  if (Array.isArray(compactedOperationsValue)) {
    for (const [index, item] of compactedOperationsValue.entries()) {
      addToOperationIndex(
        validatedCompactedOperations,
        validateCompactedOperation(item, `${location}.compactedOperations[${index}]`),
      );
    }
  } else {
    const indexRecord = expectRecord(compactedOperationsValue, `${location}.compactedOperations`);
    for (const [key, bucketValue] of Object.entries(indexRecord)) {
      if (!/^[0-9a-f]{64}$/.test(key) || !Array.isArray(bucketValue) || bucketValue.length === 0) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          `${location}.compactedOperations.${key}`,
          'expected a non-empty collision bucket keyed by a SHA-256 hash',
        );
      }
      for (const [index, item] of bucketValue.entries()) {
        const validated = validateCompactedOperation(
          item,
          `${location}.compactedOperations.${key}[${index}]`,
        );
        if (operationIndexKey(validated.operationId) !== key) {
          throw new CanonicalSchemaError(
            'invalid_canonical',
            `${location}.compactedOperations.${key}`,
            'bucket key does not match operationId',
          );
        }
        addToOperationIndex(validatedCompactedOperations, validated);
      }
    }
  }
  // Older v1 states may contain the probabilistic checkpoint. It is validated
  // for canonical parsing only, then discarded without influencing admission.
  if (record.compactedOperationFilter !== undefined) {
    const legacyFilter = expectString(
      record.compactedOperationFilter,
      `${location}.compactedOperationFilter`,
    );
    if (legacyFilter.length !== 4096 || !/^[0-9a-f]+$/.test(legacyFilter)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.compactedOperationFilter`,
        'expected fixed-size lowercase hex',
      );
    }
  }

  if (nextEventId === '0') {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.nextEventId`, 'must be at least 1');
  }
  if (compareIds(resolvedHighWatermark, nextEventId) >= 0) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.resolvedHighWatermark`,
      'must be lower than nextEventId',
    );
  }
  if (retentionLowWatermark === '0' || compareIds(retentionLowWatermark, incrementId(resolvedHighWatermark, location)) > 0) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.retentionLowWatermark`,
      'must be between 1 and resolvedHighWatermark + 1',
    );
  }

  const eventIds = new Set<string>();
  const operationIds = new Set<string>();
  let previousId = 0n;
  for (const reservation of reservations) {
    const eventId = BigInt(reservation.eventId);
    if (eventId <= previousId || eventId >= BigInt(nextEventId)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.reservations`,
        'must be strictly ordered below nextEventId',
      );
    }
    if (eventIds.has(reservation.eventId) || operationIds.has(reservation.operationId)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.reservations`,
        'eventId and operationId must be unique',
      );
    }
    eventIds.add(reservation.eventId);
    operationIds.add(reservation.operationId);
    previousId = eventId;
  }
  let expectedUnresolvedId = BigInt(resolvedHighWatermark) + 1n;
  for (const reservation of reservations) {
    const eventId = BigInt(reservation.eventId);
    if (eventId < expectedUnresolvedId) continue;
    if (eventId !== expectedUnresolvedId) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.reservations`,
        `missing unresolved reservation ${expectedUnresolvedId.toString()}`,
      );
    }
    expectedUnresolvedId += 1n;
  }
  if (expectedUnresolvedId !== BigInt(nextEventId)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.reservations`,
      `missing unresolved reservation ${expectedUnresolvedId.toString()}`,
    );
  }
  const compactedIds = new Set<string>();
  for (const compacted of operationIndexEntries(validatedCompactedOperations)) {
    if (operationIds.has(compacted.operationId) || compactedIds.has(compacted.operationId)) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.compactedOperations`, 'operationId must be unique');
    }
    if (
      compacted.eventId !== compacted.event.eventId
      || compareIds(compacted.eventId, retentionLowWatermark) >= 0
    ) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.compactedOperations`, 'events must be below retention');
    }
    compactedIds.add(compacted.operationId);
  }

  return {
    schemaVersion: EVENT_SEQUENCER_SCHEMA_VERSION,
    kind: 'event_sequencer_state',
    epoch,
    nextEventId,
    resolvedHighWatermark,
    retentionLowWatermark,
    reservations,
    compactedOperations: validatedCompactedOperations,
    retentionProofHash,
  };
}

function validateResolvedEvent(value: unknown, location: string): ResolvedEvent {
  const record = expectRecord(value, location);
  if (record.schemaVersion !== EVENT_SEQUENCER_SCHEMA_VERSION) {
    throw new CanonicalSchemaError('unknown_schema', location, 'expected event record schema version 1');
  }
  if (record.kind === 'event') {
    expectExactKeys(
      record,
      ['schemaVersion', 'kind', 'eventId', 'operationId', 'goal', 'payload', 'committedAt'],
      [],
      location,
    );
    return {
      schemaVersion: EVENT_SEQUENCER_SCHEMA_VERSION,
      kind: 'event',
      eventId: expectDecimalUint64(record.eventId, `${location}.eventId`),
      operationId: expectString(record.operationId, `${location}.operationId`),
      goal: record.goal === null ? null : validateGoalPointer(record.goal, `${location}.goal`),
      payload: validateEventPayload(record.payload, `${location}.payload`),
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
      schemaVersion: EVENT_SEQUENCER_SCHEMA_VERSION,
      kind: 'event_hole',
      eventId: expectDecimalUint64(record.eventId, `${location}.eventId`),
      operationId: expectString(record.operationId, `${location}.operationId`),
      plannedGoal: record.plannedGoal === null
        ? null
        : validateGoalPointer(record.plannedGoal, `${location}.plannedGoal`),
      reason: 'uncommitted_reservation',
      resolvedAt: expectIsoTimestamp(record.resolvedAt, `${location}.resolvedAt`),
    };
  }
  throw new CanonicalSchemaError('unknown_schema', `${location}.kind`, 'expected event or event_hole');
}

export function validateSnapshotManifest(value: unknown, location = 'snapshotManifest'): SnapshotManifest {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'schemaVersion',
      'kind',
      'highWatermarkEventId',
      'startEventId',
      'capturedAt',
      'goalSetHash',
      'goalPointers',
      'commandLedgerCheckpoint',
      'commandLedgerCheckpointBytes',
      'commandLedgerCheckpointHash',
    ],
    [],
    location,
  );
  if (record.schemaVersion !== EVENT_SEQUENCER_SCHEMA_VERSION || record.kind !== 'event_snapshot_manifest') {
    throw new CanonicalSchemaError('unknown_schema', location, 'expected event snapshot manifest schema version 1');
  }
  if (!Array.isArray(record.goalPointers)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.goalPointers`, 'expected an array');
  }
  const highWatermarkEventId = expectDecimalUint64(
    record.highWatermarkEventId,
    `${location}.highWatermarkEventId`,
  );
  const startEventId = expectDecimalUint64(record.startEventId, `${location}.startEventId`);
  if (startEventId !== incrementId(highWatermarkEventId, `${location}.highWatermarkEventId`)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.startEventId`, 'must equal high watermark + 1');
  }
  const goalPointers = record.goalPointers.map((item, index) => {
    const itemLocation = `${location}.goalPointers[${index}]`;
    const pointer = expectRecord(item, itemLocation);
    expectExactKeys(pointer, ['filename', 'goalId', 'revision', 'hash', 'snapshot'], [], itemLocation);
    const filename = expectString(pointer.filename, `${itemLocation}.filename`);
    const goalId = expectString(pointer.goalId, `${itemLocation}.goalId`);
    const revision = expectSafeInteger(pointer.revision, `${itemLocation}.revision`);
    const hash = expectSha256(pointer.hash, `${itemLocation}.hash`);
    const snapshot = expectJsonValue(pointer.snapshot, `${itemLocation}.snapshot`);
    const goal = validateGoalRecord(snapshot, `${itemLocation}.snapshot`);
    if (
      filename !== goalFilename(goalId)
      || goal.goalId !== goalId
      || goal.revision !== revision
      || hashGoalRecord(goal) !== hash
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        itemLocation,
        'embedded Goal must match filename, goalId, revision, and hash',
      );
    }
    return { filename, goalId, revision, hash, snapshot };
  });
  for (let index = 1; index < goalPointers.length; index += 1) {
    if (compareCodeUnits(goalPointers[index - 1]!.goalId, goalPointers[index]!.goalId) >= 0) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.goalPointers`, 'must be unique and sorted');
    }
  }
  const goalSetHash = expectSha256(record.goalSetHash, `${location}.goalSetHash`);
  const expectedGoalSetHash = hashValue(
    'zigrix:event-snapshot-goal-set:v1',
    goalPointers.map(({ filename, goalId, revision, hash }) => ({ filename, goalId, revision, hash })),
  );
  if (goalSetHash !== expectedGoalSetHash) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.goalSetHash`, 'does not match Goal pointer set');
  }
  const commandLedgerCheckpoint = validateCommandLedgerCheckpoint(
    record.commandLedgerCheckpoint,
    `${location}.commandLedgerCheckpoint`,
    highWatermarkEventId,
  );
  const commandLedgerCheckpointBytes = expectString(
    record.commandLedgerCheckpointBytes,
    `${location}.commandLedgerCheckpointBytes`,
  );
  const commandLedgerCheckpointHash = expectSha256(
    record.commandLedgerCheckpointHash,
    `${location}.commandLedgerCheckpointHash`,
  );
  let checkpointFromBytes: CommandLedgerCheckpoint;
  try {
    checkpointFromBytes = validateCommandLedgerCheckpoint(
      JSON.parse(commandLedgerCheckpointBytes) as unknown,
      `${location}.commandLedgerCheckpointBytes`,
      highWatermarkEventId,
    );
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.commandLedgerCheckpointBytes`,
        `invalid JSON: ${error.message}`,
      );
    }
    throw error;
  }
  if (
    stableJson(checkpointFromBytes) !== commandLedgerCheckpointBytes
    || stableJson(checkpointFromBytes) !== stableJson(commandLedgerCheckpoint)
    || createHash('sha256').update(Buffer.from(commandLedgerCheckpointBytes, 'utf8')).digest('hex')
      !== commandLedgerCheckpointHash
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.commandLedgerCheckpointHash`,
      'checkpoint bytes, materialized checkpoint, and hash must match',
    );
  }
  return {
    schemaVersion: EVENT_SEQUENCER_SCHEMA_VERSION,
    kind: 'event_snapshot_manifest',
    highWatermarkEventId,
    startEventId,
    capturedAt: expectIsoTimestamp(record.capturedAt, `${location}.capturedAt`),
    goalSetHash,
    goalPointers,
    commandLedgerCheckpoint,
    commandLedgerCheckpointBytes,
    commandLedgerCheckpointHash,
  };
}

function initialState(epoch = randomUUID()): EventSequencerState {
  return {
    schemaVersion: EVENT_SEQUENCER_SCHEMA_VERSION,
    kind: 'event_sequencer_state',
    epoch,
    nextEventId: '1',
    resolvedHighWatermark: '0',
    retentionLowWatermark: '1',
    reservations: [],
    compactedOperations: emptyOperationIndex(),
    retentionProofHash: null,
  };
}

function sleepSync(milliseconds: number): void {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, milliseconds);
}

function readBootIdentity(): string | null {
  return readStableBootIdentity() ?? null;
}

function readProcessStartId(pid: number): string | null {
  return readStableProcessStartIdentity(pid) ?? null;
}
function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readLockRecord(lockPath: string): LockRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as unknown;
    const record = expectRecord(parsed, lockPath);
    expectExactKeys(
      record,
      ['schemaVersion', 'kind', 'pid', 'nonce', 'bootId', 'processStartId', 'createdAt'],
      [],
      lockPath,
    );
    if (record.schemaVersion !== 1 || record.kind !== 'event_sequencer_lock') return null;
    return {
      schemaVersion: 1,
      kind: 'event_sequencer_lock',
      pid: expectSafeInteger(record.pid, `${lockPath}.pid`, 1),
      nonce: expectString(record.nonce, `${lockPath}.nonce`),
      bootId: expectSha256(record.bootId, `${lockPath}.bootId`),
      processStartId: expectString(record.processStartId, `${lockPath}.processStartId`),
      createdAt: expectIsoTimestamp(record.createdAt, `${lockPath}.createdAt`),
    };
  } catch {
    return null;
  }
}

function writeTextFileAtomic(filePath: string, contents: string): void {
  const parent = path.dirname(filePath);
  fs.mkdirSync(parent, { recursive: true });
  const temporaryPath = path.join(parent, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  const failures: unknown[] = [];
  let descriptor: number | undefined;
  collectFailure(failures, () => {
    descriptor = fs.openSync(temporaryPath, 'wx', 0o600);
    fs.writeFileSync(descriptor, contents, 'utf8');
    fs.fsyncSync(descriptor);
  });
  if (descriptor !== undefined) {
    collectFailure(failures, () => fs.closeSync(descriptor!));
  }
  if (failures.length === 0) {
    collectFailure(failures, () => fs.renameSync(temporaryPath, filePath));
  }
  if (failures.length === 0) {
    let directoryDescriptor: number | undefined;
    collectFailure(failures, () => {
      directoryDescriptor = fs.openSync(parent, 'r');
      fs.fsyncSync(directoryDescriptor);
    });
    if (directoryDescriptor !== undefined) {
      collectFailure(failures, () => fs.closeSync(directoryDescriptor!));
    }
  }
  if (failures.length > 0) {
    collectCleanupFailure(failures, () => fs.unlinkSync(temporaryPath));
  }
  throwCollectedFailures(failures, `failed to atomically write ${filePath}`);
}
function writeNewSnapshotManifestDurable(
  filePath: string,
  manifest: SnapshotManifest,
): void {
  const validated = validateSnapshotManifest(manifest, filePath);
  const parent = path.dirname(filePath);
  fs.mkdirSync(parent, { recursive: true });
  const temporaryPath = path.join(parent, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  const failures: unknown[] = [];
  let descriptor: number | undefined;
  collectFailure(failures, () => {
    descriptor = fs.openSync(temporaryPath, 'wx', 0o600);
    fs.writeFileSync(descriptor, `${JSON.stringify(validated, null, 2)}\n`, 'utf8');
    fs.fsyncSync(descriptor);
  });
  if (descriptor !== undefined) {
    collectFailure(failures, () => fs.closeSync(descriptor!));
  }
  if (failures.length === 0) {
    collectFailure(failures, () => fs.linkSync(temporaryPath, filePath));
  }
  collectCleanupFailure(failures, () => fs.unlinkSync(temporaryPath));
  if (failures.length === 0) {
    let directoryDescriptor: number | undefined;
    collectFailure(failures, () => {
      directoryDescriptor = fs.openSync(parent, 'r');
      fs.fsyncSync(directoryDescriptor);
    });
    if (directoryDescriptor !== undefined) {
      collectFailure(failures, () => fs.closeSync(directoryDescriptor!));
    }
  }
  throwCollectedFailures(failures, `failed to durably create snapshot manifest ${filePath}`);
}

function writeNewTextFileDurable(filePath: string, contents: string): void {
  const failures: unknown[] = [];
  let descriptor: number | undefined;
  collectFailure(failures, () => {
    descriptor = fs.openSync(filePath, 'wx', 0o600);
    fs.writeFileSync(descriptor, contents, 'utf8');
    fs.fsyncSync(descriptor);
  });
  if (descriptor !== undefined) {
    collectFailure(failures, () => fs.closeSync(descriptor!));
  }
  if (failures.length > 0) {
    collectCleanupFailure(failures, () => fs.unlinkSync(filePath));
  }
  throwCollectedFailures(failures, `failed to durably create ${filePath}`);
}

export function hashGoalRecord(value: unknown): string {
  const validated = validateGoalRecord(value);
  return createHash('sha256').update(JSON.stringify(validated)).digest('hex');
}

export function hashGoalFile(goalPath: string): string {
  return hashGoalRecord(JSON.parse(fs.readFileSync(goalPath, 'utf8')) as unknown);
}

export class EventSubscription {
  readonly startEventId: DecimalUint64;
  private readonly sequencer: EventSequencer;
  private readonly subscriptionId: string;
  private pendingAcknowledgement: EventSubscriptionAcknowledgement | null;
  private closed = false;

  constructor(
    sequencer: EventSequencer,
    startEventId: DecimalUint64,
    subscriptionId?: string,
    pendingAcknowledgement: EventSubscriptionAcknowledgement | null = null,
  ) {
    this.sequencer = sequencer;
    this.startEventId = startEventId;
    this.subscriptionId = subscriptionId ?? sequencer.registerSubscription(startEventId);
    this.pendingAcknowledgement = pendingAcknowledgement;
  }

  read(): ReplayResult {
    if (this.closed) throw new Error('event subscription is closed');
    const delivery = this.sequencer.readSubscription(this.subscriptionId);
    this.pendingAcknowledgement = delivery.deliveryGeneration === null
      || delivery.throughEventId === null
      ? null
      : {
        epoch: delivery.epoch,
        deliveryGeneration: delivery.deliveryGeneration,
        throughEventId: delivery.throughEventId,
      };
    return delivery.replay;
  }

  acknowledge(throughEventId: DecimalUint64): void {
    if (this.closed) throw new Error('event subscription is closed');
    const through = expectDecimalUint64(throughEventId, 'throughEventId');
    const acknowledgement = this.pendingAcknowledgement;
    if (acknowledgement === null || acknowledgement.throughEventId !== through) {
      throw new Error('event subscription acknowledgement does not match the exact pending batch');
    }
    this.sequencer.acknowledgeSubscription(this.subscriptionId, acknowledgement);
    this.pendingAcknowledgement = null;
  }

  close(): void {
    if (this.closed) return;
    this.sequencer.closeSubscription(this.subscriptionId);
    this.closed = true;
    this.pendingAcknowledgement = null;
  }
}

export class EventSequencer {
  readonly paths: ZigrixPaths;
  private readonly options: Required<
    Pick<
      EventSequencerOptions,
      'lockTimeoutMs' | 'subscriptionLeaseMs' | 'now' | 'processStartIdForPid' | 'bootIdentity'
    >
  > & Pick<EventSequencerOptions, 'faultInjector'>;
  private readonly compositionIdentity: EventSequencerCompositionIdentity;
  private authorityFloorId: string | undefined;

  constructor(paths: ZigrixPaths, options: EventSequencerOptions = {}) {
    this.paths = paths;
    this.options = {
      lockTimeoutMs: options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
      subscriptionLeaseMs: options.subscriptionLeaseMs ?? DEFAULT_SUBSCRIPTION_LEASE_MS,
      now: options.now ?? (() => new Date().toISOString()),
      processStartIdForPid: options.processStartIdForPid ?? readProcessStartId,
      bootIdentity: options.bootIdentity ?? readBootIdentity,
      faultInjector: options.faultInjector,
    };
    if (
      !Number.isSafeInteger(this.options.subscriptionLeaseMs)
      || this.options.subscriptionLeaseMs <= 0
      || this.options.subscriptionLeaseMs > MAX_SUBSCRIPTION_LEASE_MS
    ) {
      throw new Error(`subscriptionLeaseMs must be between 1 and ${MAX_SUBSCRIPTION_LEASE_MS}`);
    }
    const externalMarkerPath = path.join(this.paths.baseDir, EXTERNAL_INITIALIZATION_MARKER);
    if (!fs.existsSync(this.paths.eventSequencerDir) && fs.existsSync(externalMarkerPath)) {
      throw new Error(
        'event sequencer state is missing; authority witness storage was removed after initialization',
      );
    }
    fs.mkdirSync(path.join(this.paths.baseDir, MUTATION_DELIVERY_DIRECTORY), { recursive: true });
    this.compositionIdentity = readEventSequencerCompositionIdentity(this.paths);
  }
  getCompositionIdentity(): EventSequencerCompositionIdentity {
    this.assertCompositionIdentity();
    return this.compositionIdentity;
  }

  append(request: AppendCanonicalEventRequest): SequencedEvent {
    return this.appendBatchWithReservationClass([request], 'plain_event')[0]!;
  }

  /**
   * Reserve and append a group under one lock and one pair of durable state
   * transitions. Every ID is reserved before any canonical commit runs, while
   * the log is fsynced once for the whole ordered group.
   */
  appendBatch(requests: readonly AppendCanonicalEventRequest[]): SequencedEvent[] {
    return this.appendBatchWithReservationClass(requests, 'plain_event');
  }

  private appendBatchWithReservationClass(
    requests: readonly AppendCanonicalEventRequest[],
    reservationClass: EventReservationClass,
  ): SequencedEvent[] {
    const normalizedRequests = requests.map((request, index) => {
      const operationId = expectString(request.operationId, `appendBatch[${index}].operationId`);
      const plannedGoal = request.plannedGoal === null
        ? null
        : validateGoalPointer(request.plannedGoal, `appendBatch[${index}].plannedGoal`);
      const plannedEvent = validateEventPayload(request.event, `appendBatch[${index}].event`);
      if (request.commit !== undefined && plannedGoal === null) {
        throw new Error(`appendBatch[${index}] cannot commit without a planned Goal`);
      }
      return {
        request,
        operationId,
        plannedGoal,
        plannedEvent,
        normalizedRequestHash: requestHash(operationId, plannedGoal, plannedEvent),
      };
    });
    if (normalizedRequests.length === 0) return [];
    const plannedGoalIds = new Set<string>();
    for (const { plannedGoal } of normalizedRequests) {
      if (plannedGoal === null) continue;
      if (plannedGoalIds.has(plannedGoal.goalId)) {
        throw new Error(`appendBatch contains duplicate Goal ${plannedGoal.goalId}`);
      }
      plannedGoalIds.add(plannedGoal.goalId);
    }

    return this.withLock(() => {
      const state = this.recoverLocked(this.loadState());
      const recordsByEventId = new Map(this.loadLog().map((record) => [record.eventId, record]));
      const compactedOperation = (operationId: string) =>
        state.compactedOperations[operationIndexKey(operationId)]
          ?.find((item) => item.operationId === operationId);
      const reservationsByOperation = new Map(
        state.reservations.map((reservation) => [reservation.operationId, reservation]),
      );
      const results: Array<SequencedEvent | undefined> = new Array(normalizedRequests.length);
      const pending: Array<{
        index: number;
        request: AppendCanonicalEventRequest;
        reservation: EventReservation;
      }> = [];

      for (const [index, normalized] of normalizedRequests.entries()) {
        const {
          request,
          operationId,
          plannedGoal,
          plannedEvent,
          normalizedRequestHash,
        } = normalized;
        const compacted = compactedOperation(operationId);
        if (compacted) {
          if (compacted.requestHash !== normalizedRequestHash) {
            throw new Error(`operation ${operationId} was reused with a conflicting request`);
          }
          if (compacted.event.kind === 'event') {
            results[index] = compacted.event;
            continue;
          }
          throw new Error(`operation ${operationId} was resolved as event_hole ${compacted.event.eventId}`);
        }

        const existing = reservationsByOperation.get(operationId);
        if (existing) {
          if (requestHash(existing.operationId, existing.plannedGoal, existing.plannedEvent) !== normalizedRequestHash) {
            throw new Error(`operation ${operationId} was reused with a conflicting request`);
          }
          const resolved = recordsByEventId.get(existing.eventId);
          if (existing.status === 'committed') {
            if (resolved?.kind === 'event') {
              results[index] = resolved;
              continue;
            }
            if (
              compareIds(existing.eventId, state.retentionLowWatermark) < 0
              && existing.resolvedAt !== null
            ) {
              results[index] = {
                schemaVersion: EVENT_SEQUENCER_SCHEMA_VERSION,
                kind: 'event',
                eventId: existing.eventId,
                operationId: existing.operationId,
                goal: existing.plannedGoal,
                payload: existing.plannedEvent,
                committedAt: existing.resolvedAt,
              };
              continue;
            }
          }
          if (existing.status === 'tombstone') {
            throw new Error(`operation ${operationId} was resolved as event_hole ${existing.eventId}`);
          }
          if (
            existing.reservationClass === 'legacy_unknown'
            && reservationClass !== 'canonical_mutation'
          ) {
            throw new Error(
              `operation ${operationId} has an unclassified legacy reservation that cannot be treated as plain`,
            );
          }
          if (
            existing.reservationClass !== 'legacy_unknown'
            && existing.reservationClass !== reservationClass
          ) {
            throw new Error(`operation ${operationId} was reused with a conflicting reservation classification`);
          }
          if (
            existing.status === 'reserved'
            && resolved === undefined
            && (
              existing.reservationClass === 'canonical_mutation'
              || existing.reservationClass === 'legacy_unknown'
            )
          ) {
            pending.push({ index, request, reservation: existing });
            continue;
          }
          throw new Error(`operation ${operationId} has an inconsistent reservation`);
        }

        const eventId = state.nextEventId;
        const reservedAt = this.options.now();
        assertCanonicalRecordSize({
          schemaVersion: EVENT_SEQUENCER_SCHEMA_VERSION,
          kind: 'event',
          eventId,
          operationId,
          goal: plannedGoal,
          payload: plannedEvent,
          committedAt: reservedAt,
        }, `appendBatch[${index}] event`);
        const reservation: EventReservation = {
          eventId,
          operationId,
          reservationClass,
          plannedGoal,
          baseGoalWitness: this.captureGoalBaseWitness(plannedGoal),
          plannedEvent,
          reservedAt,
          status: 'reserved',
          resolvedAt: null,
        };
        state.nextEventId = incrementId(eventId, 'eventId');
        state.reservations.push(reservation);
        reservationsByOperation.set(operationId, reservation);
        pending.push({ index, request, reservation });
      }

      if (pending.length === 0) return results as SequencedEvent[];

      this.saveState(state);
      for (const { reservation } of pending) {
        this.injectFault('after_reservation', reservation.eventId);
      }

      const events = pending.map(({ request, reservation }) => {
        request.commit?.(reservation.eventId);
        this.injectFault('after_commit', reservation.eventId);
        if (reservation.plannedGoal !== null && !this.goalPointerMatches(reservation.plannedGoal)) {
          throw new Error(
            `Goal ${reservation.plannedGoal.goalId} revision ${reservation.plannedGoal.revision}`
            + ` does not match planned hash ${reservation.plannedGoal.hash}`,
          );
        }
        if (reservation.reservationClass === 'legacy_unknown') {
          reservation.reservationClass = 'canonical_mutation';
        }

        return {
          schemaVersion: EVENT_SEQUENCER_SCHEMA_VERSION,
          kind: 'event',
          eventId: reservation.eventId,
          operationId: reservation.operationId,
          goal: reservation.plannedGoal,
          payload: reservation.plannedEvent,
          committedAt: this.options.now(),
        } satisfies SequencedEvent;
      });
      this.appendLogRecords(events);
      for (const event of events) this.injectFault('after_log_append', event.eventId);

      for (let index = 0; index < pending.length; index += 1) {
        const { reservation } = pending[index]!;
        const event = events[index]!;
        reservation.status = 'committed';
        reservation.resolvedAt = event.committedAt;
      }
      state.resolvedHighWatermark = this.advanceResolvedHighWatermark(state);
      this.saveState(state);
      for (let index = 0; index < pending.length; index += 1) {
        const { index: resultIndex, reservation } = pending[index]!;
        results[resultIndex] = events[index]!;
        this.injectFault('after_resolution', reservation.eventId);
      }
      return results as SequencedEvent[];
    });
  }

  /** MutationCoordinator adapter that keeps the Goal commit inside the event lock. */
  commit(
    event: MutationEvent,
    commitCanonical: (eventId?: DecimalUint64) => void,
  ): MutationSequencerCommitProof;
  commit(event: MutationSequencerEvent, commitCanonical: (eventId: DecimalUint64) => void): SequencedEvent;
  commit(
    event: MutationEvent | MutationSequencerEvent,
    commitCanonical: ((eventId?: DecimalUint64) => void) | ((eventId: DecimalUint64) => void),
  ): MutationSequencerCommitProof | SequencedEvent {
    if ('ingressSeq' in event) {
      const payload = validateEventPayload(event as unknown, 'mutationEvent');
      const sequenced = this.appendBatchWithReservationClass([{
        operationId: event.operationId,
        plannedGoal: {
          goalId: event.goalId,
          revision: event.plannedRevision,
          hash: event.plannedGoalHash,
        },
        event: payload,
        commit: (eventId) => (commitCanonical as (eventId?: DecimalUint64) => void)(eventId),
      }], 'canonical_mutation')[0]!;
      return {
        operationId: event.operationId,
        eventHash: createHash('sha256').update(JSON.stringify(event)).digest('hex'),
        durableSequence: sequenced.eventId,
        authorityGeneration: event.authorityGeneration,
      };
    }
    return this.appendBatchWithReservationClass([{
      operationId: event.operationId,
      plannedGoal: {
        goalId: event.goalId,
        revision: event.plannedRevision,
        hash: event.plannedGoalHash,
      },
      event: event.event,
      commit: commitCanonical,
    }], 'canonical_mutation')[0]!;
  }

  abortCanonical(
    binding: CanonicalReservationAbortBinding,
    authenticateTerminalRejection: () => void,
  ): boolean {
    const goalId = expectString(binding.goalId, 'canonicalAbort.goalId');
    const operationId = expectString(binding.operationId, 'canonicalAbort.operationId');
    const requestHashValue = expectString(binding.requestHash, 'canonicalAbort.requestHash');
    if (!/^[0-9a-f]{64}$/.test(requestHashValue) || typeof authenticateTerminalRejection !== 'function') {
      throw new Error('canonical abort requires an exact request hash and terminal rejection authority');
    }
    return this.withLock(() => {
      const loadedState = this.loadState();
      authenticateTerminalRejection();
      const state = this.recoverLocked(loadedState);
      const matches = state.reservations.filter((reservation) =>
        reservation.operationId === operationId);
      if (matches.length > 1) {
        throw new Error(`operation ${operationId} has ambiguous reservation authority`);
      }
      const reservation = matches[0];
      if (reservation === undefined) return false;
      if (
        reservation.reservationClass !== 'canonical_mutation'
        && reservation.reservationClass !== 'legacy_unknown'
      ) {
        throw new Error(`operation ${operationId} is not a canonical mutation reservation`);
      }
      const payload = reservation.plannedEvent;
      if (
        reservation.plannedGoal === null
        || payload.operationId !== operationId
        || payload.goalId !== goalId
        || payload.requestHash !== requestHashValue
        || payload.plannedRevision !== reservation.plannedGoal.revision
        || payload.plannedGoalHash !== reservation.plannedGoal.hash
      ) {
        throw new Error(`operation ${operationId} canonical abort identity does not match its reservation`);
      }
      const records = new Map(this.loadLog().map((record) => [record.eventId, record] as const));
      const logged = records.get(reservation.eventId);
      if (
        reservation.status === 'tombstone'
        || (reservation.status === 'reserved' && logged?.kind === 'event_hole')
      ) {
        if (logged?.kind !== 'event_hole' || !this.logMatchesReservation(logged, reservation)) {
          throw new Error(`operation ${operationId} canonical abort lacks its exact durable hole`);
        }
        if (reservation.status === 'reserved') {
          reservation.reservationClass = 'canonical_mutation';
          reservation.status = 'tombstone';
          reservation.resolvedAt = logged.resolvedAt;
          state.resolvedHighWatermark = this.advanceResolvedHighWatermark(state);
          this.saveState(state);
        }
        return true;
      }
      if (reservation.status !== 'reserved' || logged !== undefined) {
        throw new Error(`operation ${operationId} canonical reservation is already committed`);
      }
      if (this.classifyReservationGoalState(reservation) !== 'base') {
        throw new Error(`operation ${operationId} canonical abort is not at its exact base Goal`);
      }

      const resolvedAt = this.options.now();
      const hole: EventHole = {
        schemaVersion: EVENT_SEQUENCER_SCHEMA_VERSION,
        kind: 'event_hole',
        eventId: reservation.eventId,
        operationId,
        plannedGoal: reservation.plannedGoal,
        reason: 'uncommitted_reservation',
        resolvedAt,
      };
      reservation.reservationClass = 'canonical_mutation';
      this.appendLogRecords([hole]);
      reservation.status = 'tombstone';
      reservation.resolvedAt = resolvedAt;
      state.resolvedHighWatermark = this.advanceResolvedHighWatermark(state);
      this.saveState(state);
      return true;
    });
  }

  verifyCommit(event: MutationEvent, proof: MutationSequencerCommitProof): boolean {
    try {
      if (
        proof.operationId !== event.operationId
        || proof.eventHash !== createHash('sha256').update(JSON.stringify(event)).digest('hex')
        || proof.authorityGeneration !== event.authorityGeneration
      ) {
        return false;
      }
      const witness = this.readOperationWitness(event.operationId);
      return witness?.event.kind === 'event'
        && witness.event.eventId === proof.durableSequence
        && witness.event.goal?.goalId === event.goalId
        && witness.event.goal.revision === event.plannedRevision
        && witness.event.goal.hash === event.plannedGoalHash
        && stableJson(witness.event.payload) === stableJson(event);
    } catch {
      return false;
    }
  }

  deliver(delivery: MutationDelivery): MutationDeliveryProof {
    return this.withLock(() => {
      const state = this.recoverLocked(this.loadState());
      const witness = this.operationWitnessLocked(state, delivery.operationId);
      if (
        witness?.event.kind !== 'event'
        || witness.event.goal?.goalId !== delivery.goalId
        || witness.event.goal.revision !== delivery.committedRevision
        || witness.event.goal.hash !== delivery.plannedGoalHash
        || witness.event.payload.requestHash !== delivery.requestHash
        || witness.event.payload.authorityGeneration !== delivery.authorityGeneration
        || mutationEnvelopeHash(witness.event.payload) !== delivery.eventHash
      ) {
        throw new Error(`delivery ${delivery.operationId} has no exact committed event witness`);
      }
      const filePath = this.mutationDeliveryPath(delivery.operationId);
      const existing = readCanonicalJsonFile(filePath, validateMutationDeliveryReceipt);
      const deliveryHash = hashValue('zigrix:mutation-delivery:v1', delivery);
      if (existing !== null) {
        if (existing.deliveryHash !== deliveryHash || stableJson(existing.delivery) !== stableJson(delivery)) {
          throw new Error(`delivery ${delivery.operationId} conflicts with its durable receipt`);
        }
        return {
          operationId: delivery.operationId,
          journalHash: delivery.journalHash,
          requestHash: delivery.requestHash,
          eventHash: delivery.eventHash,
          durableDeliveryId: existing.durableDeliveryId,
          authorityGeneration: existing.delivery.authorityGeneration,
        };
      }
      const durableDeliveryId = mutationDeliveryId(delivery, deliveryHash, witness.eventId);
      const receipt: MutationDeliveryReceipt = {
        schemaVersion: 2,
        kind: 'mutation_delivery_receipt',
        delivery,
        deliveryHash,
        durableDeliveryId,
        eventId: witness.eventId,
      };
      writeCanonicalJsonFileAtomic(filePath, receipt, validateMutationDeliveryReceipt);
      const durable = readCanonicalJsonFile(filePath, validateMutationDeliveryReceipt);
      if (durable === null || stableJson(durable) !== stableJson(receipt)) {
        throw new Error(`delivery ${delivery.operationId} receipt is not durable`);
      }
      return {
        operationId: delivery.operationId,
        journalHash: delivery.journalHash,
        requestHash: delivery.requestHash,
        eventHash: delivery.eventHash,
        durableDeliveryId,
        authorityGeneration: durable.delivery.authorityGeneration,
      };
    });
  }

  verifyDelivery(delivery: MutationDelivery, proof: MutationDeliveryProof): boolean {
    try {
      if (
        Object.keys(proof).sort().join('\u0000') !== [
          'authorityGeneration',
          'durableDeliveryId',
          'eventHash',
          'journalHash',
          'operationId',
          'requestHash',
        ].sort().join('\u0000')
        || proof.operationId !== delivery.operationId
        || proof.journalHash !== delivery.journalHash
        || proof.requestHash !== delivery.requestHash
        || proof.eventHash !== delivery.eventHash
        || proof.authorityGeneration !== delivery.authorityGeneration
        || !/^[0-9a-f]{64}$/.test(proof.durableDeliveryId)
      ) {
        return false;
      }
      return this.withLock(() => {
        const state = this.recoverLocked(this.loadState());
        const witness = this.operationWitnessLocked(state, delivery.operationId);
        const receipt = readCanonicalJsonFile(
          this.mutationDeliveryPath(delivery.operationId),
          validateMutationDeliveryReceipt,
        );
        const deliveryHash = hashValue('zigrix:mutation-delivery:v1', delivery);
        return receipt !== null
          && witness?.event.kind === 'event'
          && witness.event.eventId === receipt.eventId
          && witness.event.payload.requestHash === delivery.requestHash
          && witness.event.payload.authorityGeneration === delivery.authorityGeneration
          && mutationEnvelopeHash(witness.event.payload) === delivery.eventHash
          && receipt.durableDeliveryId === proof.durableDeliveryId
          && receipt.durableDeliveryId
            === mutationDeliveryId(receipt.delivery, receipt.deliveryHash, receipt.eventId)
          && receipt.deliveryHash === deliveryHash
          && stableJson(receipt.delivery) === stableJson(delivery);
      });
    } catch {
      return false;
    }
  }

  /**
   * Returns the forever operation witness from either active reservation
   * authority or the exact compacted index. Unresolved authority is never
   * exposed as a replay witness.
   */
  readOperationWitness(operationId: string): EventOperationWitness | null {
    const normalizedOperationId = expectString(operationId, 'operationId');
    return this.withLock(() => {
      const state = this.recoverLocked(this.loadState());
      const witness = this.operationWitnessLocked(state, normalizedOperationId);
      return witness === null ? null : immutableClone(witness);
    });
  }

  /**
   * Reconcile a MutationCoordinator journal after restart. This never allocates
   * a replacement ID; it only returns the original resolved operation.
   */
  reconcile(
    goalId: string,
    committedRevision: number,
    operationId: string,
    expectedRequestHash?: string,
  ): ResolvedEvent {
    const normalizedGoalId = expectString(goalId, 'goalId');
    const normalizedRevision = expectSafeInteger(committedRevision, 'committedRevision');
    const normalizedOperationId = expectString(operationId, 'operationId');
    const normalizedExpectedRequestHash = expectedRequestHash === undefined
      ? undefined
      : expectSha256(expectedRequestHash, 'expectedRequestHash');
    return this.withLock(() => {
      const state = this.recoverLocked(this.loadState());
      const witness = this.operationWitnessLocked(state, normalizedOperationId);
      if (witness === null) throw new Error(`operation ${normalizedOperationId} has no event reservation`);
      if (
        normalizedExpectedRequestHash !== undefined
        && witness.requestHash !== normalizedExpectedRequestHash
      ) {
        throw new Error(`operation ${normalizedOperationId} request hash conflicts with its event witness`);
      }
      const plannedGoal = witness.event.kind === 'event'
        ? witness.event.goal
        : witness.event.plannedGoal;
      if (
        plannedGoal?.goalId !== normalizedGoalId
        || plannedGoal.revision !== normalizedRevision
      ) {
        throw new Error(
          `operation ${normalizedOperationId} event witness does not match Goal`
          + ` ${normalizedGoalId} revision ${normalizedRevision}`,
        );
      }
      return immutableClone(witness.event);
    });
  }

  recover(): EventSequencerState {
    return this.withLock(() => this.recoverLocked(this.loadState()));
  }

  state(): EventSequencerState {
    return this.withLock(() => this.recoverLocked(this.loadState()));
  }

  readOrdered(fromEventId?: DecimalUint64, throughEventId?: DecimalUint64): ResolvedEvent[] {
    return this.withLock(() => {
      const state = this.recoverLocked(this.loadState());
      const from = expectDecimalUint64(fromEventId ?? state.retentionLowWatermark, 'fromEventId');
      const through = expectDecimalUint64(
        throughEventId ?? state.resolvedHighWatermark,
        'throughEventId',
      );
      if (compareIds(from, state.retentionLowWatermark) < 0) {
        throw new Error(`event ${from} is below retention low watermark ${state.retentionLowWatermark}`);
      }
      if (compareIds(through, state.resolvedHighWatermark) > 0) {
        throw new Error(`event ${through} is above resolved high watermark ${state.resolvedHighWatermark}`);
      }
      if (compareIds(from, through) > 0) return [];
      const records = this.loadLog().filter((record) =>
        compareIds(record.eventId, from) >= 0 && compareIds(record.eventId, through) <= 0);
      this.assertContiguous(records, from, through);
      return records;
    });
  }

  replay(lastEventId: DecimalUint64): ReplayResult {
    return this.withLock(() => {
      const cursor = expectDecimalUint64(lastEventId, 'lastEventId');
      const state = this.recoverLocked(this.loadState());
      return this.replayLocked(state, cursor);
    });
  }
  /**
   * Starts a retention-protected subscription at an available event boundary.
   * The durable pin is installed before this method releases the global lock.
   */
  subscribeFrom(startEventId: DecimalUint64): EventSubscription {
    return new EventSubscription(this, startEventId);
  }

  /**
   * Replays through the current H and atomically pins the unacknowledged replay
   * under the same lock. A snapshot-required result never installs a subscription.
   */
  replayWithSubscription(lastEventId: DecimalUint64): ReplayWithSubscriptionResult {
    return this.withLock(() => {
      const cursor = expectDecimalUint64(lastEventId, 'lastEventId');
      const state = this.recoverLocked(this.loadState());
      const replay = this.replayLocked(state, cursor);
      if (replay.kind === 'snapshot_required') return replay;

      const startEventId = incrementId(cursor, 'lastEventId');
      const pendingThroughEventId = replay.events.length === 0 ? null : replay.throughEventId;
      const subscriptionId = this.persistSubscriptionLocked(
        state,
        startEventId,
        pendingThroughEventId,
      );
      const pendingAcknowledgement = pendingThroughEventId === null
        ? null
        : {
          epoch: state.epoch,
          deliveryGeneration: '1',
          throughEventId: pendingThroughEventId,
        };
      return {
        kind: 'events',
        replay,
        subscription: new EventSubscription(
          this,
          startEventId,
          subscriptionId,
          pendingAcknowledgement,
        ),
      };
    });
  }


  registerSubscription(startEventId: DecimalUint64): string {
    return this.withLock(() => {
      const state = this.recoverLocked(this.loadState());
      return this.persistSubscriptionLocked(state, startEventId);
    });
  }
  readSubscription(subscriptionId: string): EventSubscriptionRead {
    return this.withLock(() => {
      const state = this.recoverLocked(this.loadState());
      const pinPath = this.subscriptionPinPath(subscriptionId);
      const pin = readCanonicalJsonFile(pinPath, validateEventSubscriptionPin);
      if (pin === null || pin.subscriptionId !== subscriptionId || pin.epoch !== state.epoch) {
        throw new Error('event subscription lease is missing or does not belong to this sequencer authority');
      }
      const now = this.nowMillis();
      if (Date.parse(pin.expiresAt) <= now) {
        fs.unlinkSync(pinPath);
        throw new Error('event subscription lease has expired');
      }

      let replay = this.replayLocked(state, pin.cursor);
      if (
        pin.pendingThroughEventId !== null
        && (
          replay.kind !== 'events'
          || compareIds(pin.pendingThroughEventId, state.resolvedHighWatermark) > 0
        )
      ) {
        throw new Error('pending event subscription batch is outside sequencer authority');
      }
      let deliveryGeneration: DecimalUint64 | null = null;
      let throughEventId: DecimalUint64 | null = null;
      if (replay.kind === 'events' && pin.pendingThroughEventId !== null) {
        replay = {
          ...replay,
          throughEventId: pin.pendingThroughEventId,
          events: replay.events.filter(
            (event) => compareIds(event.eventId, pin.pendingThroughEventId as DecimalUint64) <= 0,
          ),
        };
        deliveryGeneration = pin.deliveryGeneration;
        throughEventId = pin.pendingThroughEventId;
      } else if (replay.kind === 'events' && replay.events.length > 0) {
        deliveryGeneration = incrementId(pin.deliveryGeneration, 'deliveryGeneration');
        throughEventId = replay.throughEventId;
      }

      this.writeSubscriptionPin({
        ...pin,
        deliveryGeneration: deliveryGeneration ?? pin.deliveryGeneration,
        pendingThroughEventId: throughEventId,
        expiresAt: this.subscriptionExpiry(now),
      });
      return {
        replay,
        epoch: pin.epoch,
        deliveryGeneration,
        throughEventId,
      };
    });
  }

  acknowledgeSubscription(
    subscriptionId: string,
    acknowledgement: EventSubscriptionAcknowledgement,
  ): void {
    this.withLock(() => {
      const state = this.recoverLocked(this.loadState());
      const pinPath = this.subscriptionPinPath(subscriptionId);
      const pin = readCanonicalJsonFile(pinPath, validateEventSubscriptionPin);
      if (pin === null || pin.subscriptionId !== subscriptionId || pin.epoch !== state.epoch) {
        throw new Error('event subscription lease is missing or does not belong to this sequencer authority');
      }
      const now = this.nowMillis();
      if (Date.parse(pin.expiresAt) <= now) {
        fs.unlinkSync(pinPath);
        throw new Error('event subscription lease has expired');
      }
      if (
        acknowledgement.epoch !== pin.epoch
        || acknowledgement.deliveryGeneration !== pin.deliveryGeneration
        || acknowledgement.throughEventId !== pin.pendingThroughEventId
      ) {
        throw new Error('event subscription acknowledgement is stale or does not match the exact pending batch');
      }
      this.writeSubscriptionPin({
        ...pin,
        cursor: acknowledgement.throughEventId,
        pendingThroughEventId: null,
        expiresAt: this.subscriptionExpiry(now),
      });
    });
  }

  closeSubscription(subscriptionId: string): void {
    this.withLock(() => {
      const pinPath = this.subscriptionPinPath(subscriptionId);
      const pin = readCanonicalJsonFile(pinPath, validateEventSubscriptionPin);
      if (pin === null) return;
      if (pin.subscriptionId !== subscriptionId) {
        throw new Error('event subscription ID hash collision does not match the persisted lease');
      }
      fs.unlinkSync(pinPath);
    });
  }

  captureSnapshotManifest(
    commandLedgerCheckpoint: (throughEventId: DecimalUint64) => JsonValue,
  ): { manifest: SnapshotManifest; subscription: EventSubscription } {
    return this.withLock(() => {
      const state = this.recoverLocked(this.loadState());
      const highWatermarkEventId = state.resolvedHighWatermark;
      const startEventId = incrementId(highWatermarkEventId, 'resolvedHighWatermark');
      const snapshotPath = resolveSnapshotPath(this.paths, highWatermarkEventId);
      const existingManifest = readCanonicalJsonFile(snapshotPath, validateSnapshotManifest);
      if (
        existingManifest !== null
        && existingManifest.highWatermarkEventId !== highWatermarkEventId
      ) {
        throw new Error(`snapshot at ${highWatermarkEventId} conflicts with its durable captured manifest`);
      }

      const goalPointers = this.captureGoalPointers();
      const expectedGoalPointers = this.expectedGoalPointersAt(
        state,
        highWatermarkEventId,
        this.loadLog(),
      );
      const capturedGoalPointers = new Map(
        goalPointers.map((pointer) => [pointer.goalId, pointer] as const),
      );
      if (
        expectedGoalPointers.size !== capturedGoalPointers.size
        || [...expectedGoalPointers].some(([goalId, expected]) => {
          const actual = capturedGoalPointers.get(goalId);
          return !actual
            || actual.revision !== expected.revision
            || actual.hash !== expected.hash;
        })
      ) {
        throw new Error(`snapshot at ${highWatermarkEventId} does not contain the complete committed Goal set`);
      }
      const materializedCheckpoint = validateCommandLedgerCheckpoint(
        commandLedgerCheckpoint(highWatermarkEventId),
        'snapshot.commandLedgerCheckpoint',
        highWatermarkEventId,
      );
      const commandLedgerCheckpointBytes = stableJson(materializedCheckpoint);
      const commandLedgerCheckpointHash = createHash('sha256')
        .update(Buffer.from(commandLedgerCheckpointBytes, 'utf8'))
        .digest('hex');

      let manifest: SnapshotManifest;
      if (existingManifest !== null) {
        if (
          stableJson(existingManifest.goalPointers) !== stableJson(goalPointers)
          || existingManifest.commandLedgerCheckpointBytes !== commandLedgerCheckpointBytes
          || existingManifest.commandLedgerCheckpointHash !== commandLedgerCheckpointHash
          || stableJson(existingManifest.commandLedgerCheckpoint) !== commandLedgerCheckpointBytes
        ) {
          throw new Error(`snapshot at ${highWatermarkEventId} conflicts with its immutable captured semantics`);
        }
        manifest = existingManifest;
      } else {
        manifest = {
          schemaVersion: EVENT_SEQUENCER_SCHEMA_VERSION,
          kind: 'event_snapshot_manifest',
          highWatermarkEventId,
          startEventId,
          capturedAt: this.options.now(),
          goalPointers,
          goalSetHash: hashValue(
            'zigrix:event-snapshot-goal-set:v1',
            goalPointers.map(({ filename, goalId, revision, hash }) => ({ filename, goalId, revision, hash })),
          ),
          commandLedgerCheckpoint: materializedCheckpoint,
          commandLedgerCheckpointBytes,
          commandLedgerCheckpointHash,
        };
        writeNewSnapshotManifestDurable(snapshotPath, manifest);
      }

      // Every snapshot client receives its own durable H+1 boundary pin, even
      // when the immutable H manifest already exists.
      const subscriptionId = randomUUID();
      this.writeSubscriptionPin({
        schemaVersion: 2,
        kind: 'event_subscription_pin',
        subscriptionId,
        epoch: state.epoch,
        startEventId,
        cursor: highWatermarkEventId,
        deliveryGeneration: '0',
        pendingThroughEventId: null,
        expiresAt: this.subscriptionExpiry(this.nowMillis()),
      });
      const subscription = new EventSubscription(this, startEventId, subscriptionId);
      return { manifest: immutableClone(manifest), subscription };
    });
  }

  materializeSnapshot(manifest: SnapshotManifest): MaterializedSnapshot {
    return this.withLock(() => {
      const validated = validateSnapshotManifest(manifest);
      const snapshotPath = resolveSnapshotPath(this.paths, validated.highWatermarkEventId);
      const durableManifest = readCanonicalJsonFile(snapshotPath, validateSnapshotManifest);
      if (durableManifest === null || stableJson(durableManifest) !== stableJson(validated)) {
        throw new Error(
          `snapshot at ${validated.highWatermarkEventId} does not match its durable captured manifest`,
        );
      }
      const state = this.recoverLocked(this.loadState());
      if (compareIds(validated.highWatermarkEventId, state.resolvedHighWatermark) > 0) {
        throw new Error('snapshot high watermark is above the resolved event watermark');
      }
      const expectedGoalPointers = this.expectedGoalPointersAt(
        state,
        validated.highWatermarkEventId,
        this.loadLog(),
      );
      const snapshotGoalPointers = new Map(
        validated.goalPointers.map((pointer) => [pointer.goalId, pointer] as const),
      );
      if (
        expectedGoalPointers.size !== snapshotGoalPointers.size
        || [...expectedGoalPointers].some(([goalId, expected]) => {
          const actual = snapshotGoalPointers.get(goalId);
          return !actual
            || actual.revision !== expected.revision
            || actual.hash !== expected.hash;
        })
      ) {
        throw new Error(
          `snapshot at ${validated.highWatermarkEventId} does not contain the complete committed Goal set`,
        );
      }
      return {
        highWatermarkEventId: validated.highWatermarkEventId,
        goals: validated.goalPointers.map((pointer) => structuredClone(pointer.snapshot)),
        commandLedgerCheckpoint: structuredClone(validated.commandLedgerCheckpoint),
        commandLedgerCheckpointBytes: validated.commandLedgerCheckpointBytes,
        commandLedgerCheckpointHash: validated.commandLedgerCheckpointHash,
      };
    });
  }

  advanceRetention(proof: RetentionProof): EventSequencerState {
    return this.withLock(() => {
      const throughEventId = expectDecimalUint64(proof.throughEventId, 'retention.throughEventId');
      const trustedProjectionReceipt = readTrustedProjectionCursorReceipt(
        this.paths,
        throughEventId,
      );
      let state = this.recoverLocked(this.loadState());
      if (compareIds(throughEventId, state.resolvedHighWatermark) > 0) {
        throw new Error('retention checkpoint is above the resolved high watermark');
      }
      const snapshotPath = resolveSnapshotPath(this.paths, throughEventId);
      const manifest = readCanonicalJsonFile(snapshotPath, validateSnapshotManifest);
      if (!manifest || manifest.highWatermarkEventId !== throughEventId) {
        throw new Error(`durable snapshot manifest ${snapshotPath} is required for retention`);
      }
      const snapshotBytes = fs.readFileSync(snapshotPath);
      const snapshotHash = createHash('sha256').update(snapshotBytes).digest('hex');
      const checkpointHash = manifest.commandLedgerCheckpointHash;
      const nextLowWatermark = incrementId(throughEventId, 'retention.throughEventId');
      if (compareIds(nextLowWatermark, state.retentionLowWatermark) < 0) return state;
      for (const pin of this.liveSubscriptionPinsLocked(state.epoch)) {
        if (compareIds(throughEventId, pin.cursor) > 0) {
          throw new Error(
            `retention checkpoint ${throughEventId} is beyond live subscription cursor ${pin.cursor}`,
          );
        }
      }

      const records = this.loadLog();
      const recordsByEventId = new Map(records.map((record) => [record.eventId, record]));
      const committedGoalPointers = this.expectedGoalPointersAt(state, throughEventId, records);
      const snapshotGoalPointers = new Map(
        manifest.goalPointers.map((pointer) => [pointer.goalId, pointer] as const),
      );
      if (
        committedGoalPointers.size !== snapshotGoalPointers.size
        || [...committedGoalPointers].some(([goalId, expected]) => {
          const actual = snapshotGoalPointers.get(goalId);
          return !actual
            || actual.revision !== expected.revision
            || actual.hash !== expected.hash;
        })
      ) {
        throw new Error(`snapshot at ${throughEventId} does not contain the complete committed Goal set`);
      }

      const durableProof: DurableRetentionProof = {
        schemaVersion: 2,
        kind: 'event_retention_proof',
        throughEventId,
        snapshotHash,
        checkpointBytes: manifest.commandLedgerCheckpointBytes,
        checkpointHash,
        producerRegistryHash: trustedProjectionReceipt.registryHash,
        projectionReceipt: trustedProjectionReceipt.receipt,
        projectionReceiptHash: trustedProjectionReceipt.receiptHash,
        goalSetHash: manifest.goalSetHash,
      };
      const durableProofHash = hashValue('zigrix:event-retention-proof:v2', durableProof);
      if (
        nextLowWatermark === state.retentionLowWatermark
        && state.retentionProofHash !== durableProofHash
      ) {
        throw new Error(`retention proof for ${throughEventId} conflicts with the durable retained proof`);
      }
      if (
        nextLowWatermark === state.retentionLowWatermark
        && !state.reservations.some(
          (reservation) => compareIds(reservation.eventId, nextLowWatermark) < 0,
        )
        && !records.some((record) => compareIds(record.eventId, nextLowWatermark) < 0)
      ) {
        return state;
      }
      if (nextLowWatermark !== state.retentionLowWatermark) {
        writeCanonicalJsonFileAtomic(
          this.retentionProofPath(throughEventId),
          durableProof,
          validateDurableRetentionProof,
        );
      }
      state = {
        ...state,
        retentionLowWatermark: nextLowWatermark,
        retentionProofHash: durableProofHash,
      };
      this.saveState(state);
      this.injectFault('after_retention_watermark', throughEventId);

      const compacted = state.reservations
        .filter((reservation) => compareIds(reservation.eventId, nextLowWatermark) < 0)
        .map((reservation) => ({
          operationId: reservation.operationId,
          requestHash: requestHash(reservation.operationId, reservation.plannedGoal, reservation.plannedEvent),
          eventId: reservation.eventId,
          event: this.resolvedEventForReservation(reservation, recordsByEventId),
        }));
      const compactedOperations = structuredClone(state.compactedOperations);
      for (const operation of compacted) addToOperationIndex(compactedOperations, operation);
      this.saveLog(records.filter((record) => compareIds(record.eventId, nextLowWatermark) >= 0));
      this.injectFault('after_retention_log', throughEventId);
      state = {
        ...state,
        reservations: state.reservations.filter(
          (reservation) => compareIds(reservation.eventId, nextLowWatermark) >= 0),
        compactedOperations,
      };
      this.saveState(state);
      this.injectFault('after_retention_compaction', throughEventId);
      return state;
    });
  }

  private assertCompositionIdentity(): void {
    const current = readEventSequencerCompositionIdentity(this.paths);
    if (
      current.baseDir !== this.compositionIdentity.baseDir
      || current.baseDev !== this.compositionIdentity.baseDev
      || current.baseIno !== this.compositionIdentity.baseIno
      || current.targets.length !== this.compositionIdentity.targets.length
      || current.goalStore.path !== this.compositionIdentity.goalStore.path
      || current.goalStore.dev !== this.compositionIdentity.goalStore.dev
      || current.goalStore.ino !== this.compositionIdentity.goalStore.ino
    ) {
      throw new Error('EventSequencer durable path composition was replaced');
    }
    for (let index = 0; index < current.targets.length; index += 1) {
      const observed = current.targets[index]!;
      const expected = this.compositionIdentity.targets[index]!;
      if (
        observed.filePath !== expected.filePath
        || observed.parentPath !== expected.parentPath
        || observed.parentDev !== expected.parentDev
        || observed.parentIno !== expected.parentIno
      ) {
        throw new Error('EventSequencer durable path parent was replaced');
      }
      try {
        const stat = fs.lstatSync(observed.filePath);
        if (
          stat.isSymbolicLink()
          || !stat.isFile()
          || (observed.rejectMultipleLinks && stat.nlink !== 1)
        ) {
          throw new Error(`EventSequencer durable file identity is unsafe: ${observed.filePath}`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }

  private withLock<T>(callback: () => T): T {
    this.assertCompositionIdentity();
    const lockPath = resolveEventSequencerLockPath(this.paths);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const bootIdentity = this.options.bootIdentity();
    if (bootIdentity === null) {
      throw new Error(`cannot establish current boot identity for event sequencer lock ${lockPath}`);
    }
    const bootId = createHash('sha256').update(bootIdentity).digest('hex');
    const processStartId = this.options.processStartIdForPid(process.pid);
    if (processStartId === null) {
      throw new Error(`cannot establish current process start identity for event sequencer lock ${lockPath}`);
    }
    const ownerPath = this.lockOwnerPath(lockPath, process.pid);
    const ownerRecord: LockRecord = {
      schemaVersion: 1,
      kind: 'event_sequencer_lock',
      pid: process.pid,
      nonce: 'process-owner',
      bootId,
      processStartId,
      createdAt: this.options.now(),
    };
    writeTextFileAtomic(ownerPath, `${JSON.stringify(ownerRecord)}\n`);
    const deadline = Date.now() + this.options.lockTimeoutMs;
    const nonce = randomUUID();
    const candidatePath = this.lockCandidatePath(lockPath, process.pid, nonce);
    const lockRecord: LockRecord = {
      schemaVersion: 1,
      kind: 'event_sequencer_lock',
      pid: process.pid,
      nonce,
      bootId,
      processStartId,
      createdAt: this.options.now(),
    };
    writeNewTextFileDurable(candidatePath, `${JSON.stringify(lockRecord)}\n`);

    const failures: unknown[] = [];
    let lockLinked = false;
    let acquired = false;
    let result!: T;
    collectFailure(failures, () => {
      while (true) {
        try {
          // Keep the immutable candidate linked for the entire critical section.
          // A displaced live lock therefore remains visible as an active fence.
          fs.linkSync(candidatePath, lockPath);
          lockLinked = true;
          if (
            !this.sameInode(candidatePath, lockPath)
            || this.hasOtherActiveLockFence(lockPath, candidatePath, bootId)
          ) {
            this.removeOwnedLockLink(lockPath, candidatePath, nonce);
            lockLinked = false;
          } else {
            acquired = true;
            break;
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          this.removeStaleLock(lockPath, bootId);
        }
        if (Date.now() >= deadline) throw new Error(`timed out acquiring event sequencer lock ${lockPath}`);
        sleepSync(LOCK_RETRY_MS);
      }
    });

    if (acquired) {
      collectFailure(failures, () => {
        result = callback();
      });
      collectFailure(failures, () => {
        this.assertCompositionIdentity();
        if (
          !this.sameInode(candidatePath, lockPath)
          || this.hasOtherActiveLockFence(lockPath, candidatePath, bootId)
        ) {
          throw new Error(`event sequencer lock ownership was lost before success: ${lockPath}`);
        }
      });
    }
    if (lockLinked) {
      collectFailure(failures, () => {
        this.removeOwnedLockLink(lockPath, candidatePath, nonce);
        lockLinked = false;
      });
    }
    collectFailure(failures, () => this.removeCandidateFile(candidatePath));
    throwCollectedFailures(failures, `event sequencer lock action or cleanup failed: ${lockPath}`);
    return result;
  }

  private removeCandidateFile(candidatePath: string): void {
    try {
      fs.unlinkSync(candidatePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private lockOwnerPath(lockPath: string, pid: number): string {
    return path.join(`${lockPath}.owners`, `${pid}.json`);
  }

  private lockCandidatePath(lockPath: string, pid: number, nonce: string): string {
    return `${lockPath}.${pid}.${nonce}.candidate`;
  }

  private sameInode(leftPath: string, rightPath: string): boolean {
    try {
      const left = fs.lstatSync(leftPath);
      const right = fs.lstatSync(rightPath);
      return left.dev === right.dev && left.ino === right.ino;
    } catch {
      return false;
    }
  }

  private lockIsRecoverable(lockPath: string, lock: LockRecord, bootId: string): boolean {
    const ownerAlive = processIsAlive(lock.pid);
    if (!ownerAlive) return true;
    const owner = readLockRecord(this.lockOwnerPath(lockPath, lock.pid));
    const observedProcessStartId = this.options.processStartIdForPid(lock.pid);
    if (owner === null || observedProcessStartId === null) return false;
    return !(
      lock.bootId === bootId
      && observedProcessStartId === lock.processStartId
      && owner.bootId === lock.bootId
      && owner.processStartId === lock.processStartId
    );
  }

  private hasOtherActiveLockFence(
    lockPath: string,
    ownCandidatePath: string,
    bootId: string,
  ): boolean {
    const directory = path.dirname(lockPath);
    const prefix = `${path.basename(lockPath)}.`;
    for (const name of fs.readdirSync(directory)) {
      if (!name.startsWith(prefix) || !name.endsWith('.candidate')) continue;
      const candidatePath = path.join(directory, name);
      if (candidatePath === ownCandidatePath) continue;
      let links: number;
      try {
        links = fs.lstatSync(candidatePath).nlink;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (links < 2) continue;
      const candidate = readLockRecord(candidatePath);
      if (candidate === null || !this.lockIsRecoverable(lockPath, candidate, bootId)) return true;
    }
    return false;
  }

  private restoreDisplacedLock(lockPath: string, displacedPath: string): void {
    let restored = false;
    try {
      fs.linkSync(displacedPath, lockPath);
      restored = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      restored = this.sameInode(displacedPath, lockPath);
    }
    if (!restored) return;
    try {
      fs.unlinkSync(displacedPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private removeOwnedLockLink(lockPath: string, candidatePath: string, nonce: string): boolean {
    const displacedPath = `${lockPath}.release.${process.pid}.${randomUUID()}`;
    try {
      fs.renameSync(lockPath, displacedPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    const displaced = readLockRecord(displacedPath);
    if (
      displaced?.nonce === nonce
      && this.sameInode(displacedPath, candidatePath)
    ) {
      fs.unlinkSync(displacedPath);
      return true;
    }
    this.restoreDisplacedLock(lockPath, displacedPath);
    return false;
  }

  private removeStaleLock(lockPath: string, bootId: string): void {
    const observed = readLockRecord(lockPath);
    if (observed === null || !this.lockIsRecoverable(lockPath, observed, bootId)) return;
    let observedInode: fs.Stats;
    try {
      observedInode = fs.lstatSync(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }

    const displacedPath = `${lockPath}.reclaim.${process.pid}.${randomUUID()}`;
    try {
      fs.renameSync(lockPath, displacedPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }

    try {
      const displacedInode = fs.lstatSync(displacedPath);
      const displaced = readLockRecord(displacedPath);
      if (
        displaced === null
        || displaced.nonce !== observed.nonce
        || displacedInode.dev !== observedInode.dev
        || displacedInode.ino !== observedInode.ino
        || !this.lockIsRecoverable(lockPath, displaced, bootId)
      ) {
        this.restoreDisplacedLock(lockPath, displacedPath);
        return;
      }

      const candidatePath = this.lockCandidatePath(lockPath, displaced.pid, displaced.nonce);
      if (this.sameInode(candidatePath, displacedPath)) this.removeCandidateFile(candidatePath);
      fs.unlinkSync(displacedPath);
    } catch (error) {
      try {
        this.restoreDisplacedLock(lockPath, displacedPath);
      } catch (restoreError) {
        throw new AggregateError(
          [error, restoreError],
          `failed to restore event sequencer lock ${lockPath} after fenced reclaim`,
          { cause: error },
        );
      }
      throw error;
    }
  }

  private authorityWitnessPath(): string {
    return path.join(this.paths.baseDir, AUTHORITY_WITNESS_FILE);
  }

  private retentionProofPath(throughEventId: DecimalUint64): string {
    return path.join(this.paths.baseDir, RETENTION_PROOF_DIRECTORY, `${throughEventId}.json`);
  }
  private mutationDeliveryPath(operationId: string): string {
    const key = createHash('sha256')
      .update(`zigrix:mutation-delivery-path:v1\0${operationId}`)
      .digest('hex');
    return path.join(this.paths.baseDir, MUTATION_DELIVERY_DIRECTORY, `${key}.json`);
  }
  private subscriptionPinPath(subscriptionId: string): string {
    const key = createHash('sha256')
      .update(`zigrix:event-subscription-id:v1\0${subscriptionId}`)
      .digest('hex');
    return path.join(this.paths.baseDir, SUBSCRIPTION_PIN_DIRECTORY, `${key}.json`);
  }

  private nowMillis(): number {
    const now = Date.parse(this.options.now());
    if (!Number.isFinite(now)) throw new Error('event sequencer clock returned an invalid ISO timestamp');
    return now;
  }

  private subscriptionExpiry(now: number): string {
    return new Date(now + this.options.subscriptionLeaseMs).toISOString();
  }

  private writeSubscriptionPin(pin: EventSubscriptionPin): void {
    writeCanonicalJsonFileAtomic(
      this.subscriptionPinPath(pin.subscriptionId),
      pin,
      validateEventSubscriptionPin,
    );
  }
  private persistSubscriptionLocked(
    state: EventSequencerState,
    startEventId: DecimalUint64,
    pendingThroughEventId: DecimalUint64 | null = null,
  ): string {
    const start = expectDecimalUint64(startEventId, 'startEventId');
    if (start === '0') throw new Error('event subscription startEventId must be at least 1');
    const cursor = (BigInt(start) - 1n).toString();
    const minimumCursor = BigInt(state.retentionLowWatermark) - 1n;
    if (BigInt(cursor) < minimumCursor || BigInt(start) > BigInt(state.resolvedHighWatermark) + 1n) {
      throw new Error(`cannot register event subscription at unavailable event ${start}`);
    }
    if (
      pendingThroughEventId !== null
      && (
        compareIds(pendingThroughEventId, cursor) <= 0
        || compareIds(pendingThroughEventId, state.resolvedHighWatermark) > 0
      )
    ) {
      throw new Error('pending subscription batch is outside the available event range');
    }
    const subscriptionId = randomUUID();
    this.writeSubscriptionPin({
      schemaVersion: 2,
      kind: 'event_subscription_pin',
      subscriptionId,
      epoch: state.epoch,
      startEventId: start,
      cursor,
      deliveryGeneration: pendingThroughEventId === null ? '0' : '1',
      pendingThroughEventId,
      expiresAt: this.subscriptionExpiry(this.nowMillis()),
    });
    return subscriptionId;
  }

  private liveSubscriptionPinsLocked(epoch: string): EventSubscriptionPin[] {
    const directory = path.join(this.paths.baseDir, SUBSCRIPTION_PIN_DIRECTORY);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const now = this.nowMillis();
    const live: EventSubscriptionPin[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) {
        throw new Error(`unrecognized event subscription pin artifact ${entry.name}`);
      }
      const pinPath = path.join(directory, entry.name);
      const pin = readCanonicalJsonFile(pinPath, validateEventSubscriptionPin);
      if (pin === null) throw new Error(`event subscription pin disappeared during retention: ${entry.name}`);
      if (this.subscriptionPinPath(pin.subscriptionId) !== pinPath) {
        throw new Error(`event subscription pin ${entry.name} does not match its full subscription ID`);
      }
      if (Date.parse(pin.expiresAt) <= now) {
        fs.unlinkSync(pinPath);
        continue;
      }
      if (pin.epoch !== epoch) {
        throw new Error(`live event subscription pin ${entry.name} belongs to another authority epoch`);
      }
      live.push(pin);
    }
    return live;
  }

  private replayLocked(state: EventSequencerState, cursor: DecimalUint64): ReplayResult {
    const minimumCursor = (BigInt(state.retentionLowWatermark) - 1n).toString();
    if (compareIds(cursor, minimumCursor) < 0 || compareIds(cursor, state.resolvedHighWatermark) > 0) {
      return {
        kind: 'snapshot_required',
        retentionLowWatermark: state.retentionLowWatermark,
        resolvedHighWatermark: state.resolvedHighWatermark,
      };
    }
    const fromEventId = incrementId(cursor, 'lastEventId');
    const events = compareIds(fromEventId, state.resolvedHighWatermark) > 0
      ? []
      : this.loadLog().filter((record) =>
        compareIds(record.eventId, fromEventId) >= 0
        && compareIds(record.eventId, state.resolvedHighWatermark) <= 0);
    this.assertContiguous(events, fromEventId, state.resolvedHighWatermark);
    return {
      kind: 'events',
      fromEventId,
      throughEventId: state.resolvedHighWatermark,
      events,
    };
  }

  private containsDurableAuthorityFiles(directory: string): boolean {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    return entries.some((entry) => entry.isFile()
      || (entry.isDirectory() && this.containsDurableAuthorityFiles(path.join(directory, entry.name))));
  }

  private authorityDataExists(): boolean {
    return this.containsDurableAuthorityFiles(this.paths.goalsDir)
      || this.containsDurableAuthorityFiles(this.paths.journalsDir);
  }

  private stateHash(state: EventSequencerState): string {
    return hashValue('zigrix:event-sequencer-state:v1', state);
  }

  private authorityWitnessForState(
    state: EventSequencerState,
    generation: DecimalUint64,
    pending: EventSequencerAuthorityTransition | null,
  ): EventSequencerAuthorityWitness {
    return {
      schemaVersion: 2,
      kind: 'event_sequencer_authority_witness',
      generation,
      epoch: state.epoch,
      nextEventId: state.nextEventId,
      resolvedHighWatermark: state.resolvedHighWatermark,
      retentionLowWatermark: state.retentionLowWatermark,
      committedStateHash: this.stateHash(state),
      committedState: state,
      pending,
      ...(this.authorityFloorId === undefined ? {} : { authorityFloorId: this.authorityFloorId }),
    };
  }

  private authorityFloorPath(): string {
    const baseDir = this.compositionIdentity.baseDir;
    const digest = createHash('sha256').update(baseDir).digest('hex');
    return path.join(path.dirname(baseDir), `.zigrix-event-authority-floor-${digest}.jsonl`);
  }

  private readAuthorityFloor(): EventAuthorityFloor | null {
    const filePath = this.authorityFloorPath();
    let descriptor: number;
    try {
      descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const failures: unknown[] = [];
    let result: EventAuthorityFloor | undefined;
    collectFailure(failures, () => {
      const file = fs.fstatSync(descriptor, { bigint: true });
      const parent = fs.lstatSync(path.dirname(filePath), { bigint: true });
      if (!file.isFile() || file.nlink !== 1n || file.size > BigInt(MAX_CANONICAL_RECORD_BYTES)
        || !parent.isDirectory() || parent.isSymbolicLink()) {
        throw new Error('event authority floor identity or size is invalid');
      }
      const bytes = fs.readFileSync(descriptor);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (text.length === 0 || !text.endsWith('\n')) throw new Error('event authority floor is incomplete');
      const records: EventAuthorityFloorRecord[] = [];
      for (const line of text.slice(0, -1).split('\n')) {
        const value = expectRecord(JSON.parse(line) as unknown, 'eventAuthorityFloor');
        expectExactKeys(value, [
          'schemaVersion', 'kind', 'authorityFloorId', 'epoch', 'generation', 'stateHash',
          'previousRecordHash', 'fileDev', 'fileIno', 'parentDev', 'parentIno',
        ], [], 'eventAuthorityFloor');
        if (value.schemaVersion !== 1 || value.kind !== 'event_authority_floor') {
          throw new Error('event authority floor schema is invalid');
        }
        const record: EventAuthorityFloorRecord = {
          schemaVersion: 1, kind: 'event_authority_floor',
          authorityFloorId: expectString(value.authorityFloorId, 'eventAuthorityFloor.authorityFloorId'),
          epoch: expectString(value.epoch, 'eventAuthorityFloor.epoch'),
          generation: expectDecimalUint64(value.generation, 'eventAuthorityFloor.generation'),
          stateHash: expectSha256(value.stateHash, 'eventAuthorityFloor.stateHash'),
          previousRecordHash: value.previousRecordHash === null ? null
            : expectSha256(value.previousRecordHash, 'eventAuthorityFloor.previousRecordHash'),
          fileDev: expectString(value.fileDev, 'eventAuthorityFloor.fileDev'),
          fileIno: expectString(value.fileIno, 'eventAuthorityFloor.fileIno'),
          parentDev: expectString(value.parentDev, 'eventAuthorityFloor.parentDev'),
          parentIno: expectString(value.parentIno, 'eventAuthorityFloor.parentIno'),
        };
        const previous = records.at(-1);
        if (
          record.generation === '0'
          || record.fileDev !== String(file.dev) || record.fileIno !== String(file.ino)
          || record.parentDev !== String(parent.dev) || record.parentIno !== String(parent.ino)
          || (previous === undefined ? record.previousRecordHash !== null : (
            record.epoch !== previous.epoch || record.authorityFloorId !== previous.authorityFloorId
            || record.generation !== incrementId(previous.generation, 'eventAuthorityFloor.generation')
            || record.previousRecordHash !== hashValue('zigrix:event-authority-floor:v1', previous)
          ))
        ) throw new Error('event authority floor is foreign or non-monotonic');
        records.push(record);
      }
      const after = fs.fstatSync(descriptor, { bigint: true });
      const named = fs.lstatSync(filePath, { bigint: true });
      if (file.dev !== named.dev || file.ino !== named.ino || named.nlink !== 1n
        || file.size !== after.size || file.mtimeNs !== after.mtimeNs || file.ctimeNs !== after.ctimeNs) {
        throw new Error('event authority floor changed while being read');
      }
      result = { records, bytes: bytes.length };
    });
    collectFailure(failures, () => fs.closeSync(descriptor));
    throwCollectedFailures(failures, 'event authority floor read or descriptor cleanup failed');
    return result!;
  }

  private appendAuthorityFloor(record: EventAuthorityFloorRecord, create = false): void {
    const filePath = this.authorityFloorPath();
    const descriptor = fs.openSync(filePath, create
      ? fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW
      : fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
    const failures: unknown[] = [];
    collectFailure(failures, () => {
      const file = fs.fstatSync(descriptor, { bigint: true });
      const parent = fs.lstatSync(path.dirname(filePath), { bigint: true });
      if (create) {
        record.fileDev = String(file.dev);
        record.fileIno = String(file.ino);
        record.parentDev = String(parent.dev);
        record.parentIno = String(parent.ino);
      }
      if (!file.isFile() || file.nlink !== 1n || !parent.isDirectory() || parent.isSymbolicLink()
        || record.fileDev !== String(file.dev) || record.fileIno !== String(file.ino)
        || record.parentDev !== String(parent.dev) || record.parentIno !== String(parent.ino)) {
        throw new Error('event authority floor identity changed before append');
      }
      const bytes = Buffer.from(`${JSON.stringify(record)}\n`);
      if (file.size + BigInt(bytes.length) > BigInt(MAX_CANONICAL_RECORD_BYTES)) {
        throw new Error('event authority floor exceeds the canonical record limit');
      }
      let offset = 0;
      while (offset < bytes.length) {
        const written = fs.writeSync(descriptor, bytes, offset, bytes.length - offset);
        if (written <= 0) throw new Error('event authority floor append made no progress');
        offset += written;
      }
      fs.fsyncSync(descriptor);
      const named = fs.lstatSync(filePath, { bigint: true });
      if (named.dev !== file.dev || named.ino !== file.ino || named.nlink !== 1n) {
        throw new Error('event authority floor was replaced during append');
      }
    });
    collectFailure(failures, () => fs.closeSync(descriptor));
    collectFailure(failures, () => {
      const directory = fs.openSync(path.dirname(filePath), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      const directoryFailures: unknown[] = [];
      collectFailure(directoryFailures, () => fs.fsyncSync(directory));
      collectFailure(directoryFailures, () => fs.closeSync(directory));
      throwCollectedFailures(directoryFailures, 'event authority floor directory sync or cleanup failed');
    });
    throwCollectedFailures(failures, 'event authority floor append or cleanup failed');
  }

  private reconcileAuthorityFloor(witness: EventSequencerAuthorityWitness, publish: boolean): void {
    const floor = this.readAuthorityFloor();
    const generation = witness.pending?.generation ?? witness.generation;
    const stateHash = witness.pending?.stateHash ?? witness.committedStateHash;
    if (floor === null) {
      if (witness.authorityFloorId !== undefined || this.authorityFloorId !== undefined) {
        throw new Error('event authority floor is missing after initialization');
      }
      const record: EventAuthorityFloorRecord = {
        schemaVersion: 1, kind: 'event_authority_floor', authorityFloorId: randomUUID(),
        epoch: witness.epoch, generation, stateHash, previousRecordHash: null,
        fileDev: '', fileIno: '', parentDev: '', parentIno: '',
      };
      this.appendAuthorityFloor(record, true);
      this.authorityFloorId = record.authorityFloorId;
      return;
    }
    const latest = floor.records.at(-1)!;
    if ((witness.authorityFloorId !== undefined && witness.authorityFloorId !== latest.authorityFloorId)
      || (this.authorityFloorId !== undefined && this.authorityFloorId !== latest.authorityFloorId)
      || witness.epoch !== latest.epoch) {
      throw new Error('event authority floor belongs to a different authority epoch');
    }
    this.authorityFloorId = latest.authorityFloorId;
    if (generation === latest.generation && stateHash === latest.stateHash) return;
    if (witness.pending === null
      || witness.generation !== latest.generation
      || witness.committedStateHash !== latest.stateHash
      || witness.pending.priorStateHash !== latest.stateHash
      || generation !== incrementId(latest.generation, 'eventAuthorityFloor.generation')) {
      throw new Error('event authority witness rolled back or diverged from its independent monotonic floor');
    }
    const next = {
      ...latest, generation, stateHash,
      previousRecordHash: hashValue('zigrix:event-authority-floor:v1', latest),
    };
    if (floor.bytes + Buffer.byteLength(`${JSON.stringify(next)}\n`) > MAX_CANONICAL_RECORD_BYTES) {
      throw new Error('event authority floor exceeds the canonical record limit');
    }
    if (publish) this.appendAuthorityFloor(next);
  }

  private readAuthorityWitness(): EventSequencerAuthorityWitness | null {
    const witness = readCanonicalJsonFile(this.authorityWitnessPath(), validateAuthorityWitness);
    if (witness === null) return null;
    if (witness.authorityFloorId === undefined) {
      witness.committedStateHash = this.stateHash(witness.committedState);
      if (witness.pending !== null) {
        witness.pending.priorStateHash = witness.committedStateHash;
        witness.pending.stateHash = this.stateHash(witness.pending.state);
      }
    }
    this.reconcileAuthorityFloor(witness, true);
    if (witness.authorityFloorId === undefined) {
      witness.authorityFloorId = this.authorityFloorId!;
      writeCanonicalJsonFileAtomic(this.authorityWitnessPath(), witness, validateAuthorityWitness);
    }
    return witness;
  }

  private writeAuthorityWitness(witness: EventSequencerAuthorityWitness): void {
    this.reconcileAuthorityFloor(witness, false);
    const bound = { ...witness, authorityFloorId: this.authorityFloorId! };
    writeCanonicalJsonFileAtomic(this.authorityWitnessPath(), bound, validateAuthorityWitness);
    this.injectFault('after_witness_before_floor', witness.pending?.state.resolvedHighWatermark ?? witness.resolvedHighWatermark);
    this.reconcileAuthorityFloor(bound, true);
  }

  private reconcileAuthorityWitness(state: EventSequencerState): EventSequencerState {
    const witness = this.readAuthorityWitness();
    if (!witness) {
      throw new Error('initialized event sequencer state is missing its durable authority witness');
    }
    const stateHash = this.stateHash(state);
    const committedStateHash = this.stateHash(witness.committedState);
    if (witness.pending === null) {
      if (witness.committedStateHash !== committedStateHash) {
        this.writeAuthorityWitness(
          this.authorityWitnessForState(witness.committedState, witness.generation, null),
        );
      }
      if (stateHash !== committedStateHash) {
        // The authority witness is the publication point. A crash after publishing
        // it but before refreshing the state cache must complete forward, never
        // roll the witness back to the older cache.
        this.validateRetentionAnchor(witness.committedState);
        writeCanonicalJsonFileAtomic(
          resolveEventSequencerStatePath(this.paths),
          witness.committedState,
          validateEventSequencerState,
        );
        return witness.committedState;
      }
      return state;
    }

    const pending = witness.pending;
    const pendingStateHash = this.stateHash(pending.state);
    if (stateHash !== committedStateHash && stateHash !== pendingStateHash) {
      throw new Error('event sequencer state matches neither side of its pending authority transition');
    }
    this.validateRetentionAnchor(pending.state);
    const finalized = this.authorityWitnessForState(pending.state, pending.generation, null);
    this.writeAuthorityWitness(finalized);
    if (stateHash === committedStateHash) {
      writeCanonicalJsonFileAtomic(
        resolveEventSequencerStatePath(this.paths),
        pending.state,
        validateEventSequencerState,
      );
    }
    return pending.state;
  }

  private initializeAuthorityState(state: EventSequencerState): void {
    if (this.readAuthorityWitness() !== null) {
      throw new Error('event sequencer authority witness already exists during initialization');
    }
    const witness = this.authorityWitnessForState(state, '1', null);
    this.writeAuthorityWitness(witness);
    this.injectFault('after_initial_authority', state.resolvedHighWatermark);
    writeCanonicalJsonFileAtomic(
      resolveEventSequencerStatePath(this.paths),
      state,
      validateEventSequencerState,
    );
  }

  private validateRetentionAnchor(state: EventSequencerState): void {
    if (state.retentionLowWatermark === '1') return;
    if (state.retentionProofHash === null) {
      throw new Error('retained event state is missing its durable retention proof hash');
    }
    const expectedThrough = (BigInt(state.retentionLowWatermark) - 1n).toString();
    const proofPath = this.retentionProofPath(expectedThrough);
    const proof = readCanonicalJsonFile(proofPath, validateDurableRetentionProof);
    if (!proof) throw new Error(`durable retention proof ${proofPath} is required after retention`);
    if (hashValue('zigrix:event-retention-proof:v2', proof) !== state.retentionProofHash) {
      throw new Error('durable retention proof does not match the hash bound in sequencer state');
    }
    if (
      proof.throughEventId !== expectedThrough
      || proof.projectionReceipt.throughEventId !== expectedThrough
    ) {
      throw new Error(`durable retention proof must be bound to ${expectedThrough}`);
    }
    const trustedProjectionReceipt = readTrustedProjectionCursorReceipt(
      this.paths,
      expectedThrough,
    );
    if (
      trustedProjectionReceipt.registryHash !== proof.producerRegistryHash
      || trustedProjectionReceipt.receiptHash !== proof.projectionReceiptHash
      || stableJson(trustedProjectionReceipt.receipt) !== stableJson(proof.projectionReceipt)
    ) {
      throw new Error(
        'durable projection producer receipt does not match the receipt bound in retained state',
      );
    }
    const snapshotPath = resolveSnapshotPath(this.paths, proof.throughEventId);
    let snapshotBytes: Buffer;
    try {
      snapshotBytes = fs.readFileSync(snapshotPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`durable snapshot manifest ${snapshotPath} is required after retention`);
      }
      throw error;
    }
    if (createHash('sha256').update(snapshotBytes).digest('hex') !== proof.snapshotHash) {
      throw new Error('durable snapshot bytes do not match the retained proof');
    }
    const manifest = validateSnapshotManifest(JSON.parse(snapshotBytes.toString('utf8')) as unknown, snapshotPath);
    if (
      manifest.highWatermarkEventId !== proof.throughEventId
      || manifest.goalSetHash !== proof.goalSetHash
      || manifest.commandLedgerCheckpointHash !== proof.checkpointHash
      || manifest.commandLedgerCheckpointBytes !== proof.checkpointBytes
    ) {
      throw new Error('durable snapshot content does not match the retained proof');
    }
  }

  private loadState(): EventSequencerState {
    const statePath = resolveEventSequencerStatePath(this.paths);
    const markerPath = `${statePath}.initialized`;
    const externalMarkerPath = path.join(this.paths.baseDir, EXTERNAL_INITIALIZATION_MARKER);
    let state = readCanonicalJsonFile(statePath, validateEventSequencerState);
    if (state) {
      if (state.epoch === 'legacy-unbound') {
        const logPath = resolveEventSequencerLogPath(this.paths);
        const witness = this.readAuthorityWitness();
        const cleanLegacyGenesis = (
          state.retentionLowWatermark === '1'
          && state.resolvedHighWatermark === '0'
          && state.nextEventId === '1'
          && state.reservations.length === 0
          && operationIndexEntries(state.compactedOperations).length === 0
          && state.retentionProofHash === null
          && !fs.existsSync(markerPath)
          && !fs.existsSync(logPath)
          && !this.authorityDataExists()
          && !this.containsDurableAuthorityFiles(path.join(this.paths.baseDir, RETENTION_PROOF_DIRECTORY))
          && !this.containsDurableAuthorityFiles(path.join(this.paths.baseDir, SUBSCRIPTION_PIN_DIRECTORY))
          && !(
            fs.existsSync(this.paths.snapshotsDir)
            && fs.readdirSync(this.paths.snapshotsDir).some((entry) => entry.endsWith('.json'))
          )
        );
        if (!cleanLegacyGenesis) {
          throw new Error('legacy-unbound sequencer state cannot be migrated without genesis proof');
        }
        if (witness !== null) {
          const witnessedState = witness.committedState;
          if (
            witness.pending !== null
            || witnessedState.epoch === 'legacy-unbound'
            || witnessedState.nextEventId !== '1'
            || witnessedState.resolvedHighWatermark !== '0'
            || witnessedState.retentionLowWatermark !== '1'
            || witnessedState.reservations.length !== 0
            || operationIndexEntries(witnessedState.compactedOperations).length !== 0
            || witnessedState.retentionProofHash !== null
          ) {
            throw new Error('legacy-unbound sequencer migration witness is not exact genesis');
          }
          writeCanonicalJsonFileAtomic(statePath, witnessedState, validateEventSequencerState);
          state = witnessedState;
        } else {
          state = { ...state, epoch: randomUUID() };
          this.initializeAuthorityState(state);
        }
      } else {
        this.validateRetentionAnchor(state);
        state = this.reconcileAuthorityWitness(state);
      }
      if (!fs.existsSync(markerPath)) writeTextFileAtomic(markerPath, 'event-sequencer-v1\n');
      if (!fs.existsSync(externalMarkerPath)) {
        writeTextFileAtomic(externalMarkerPath, 'event-sequencer-v1\n');
      }
      return state;
    }

    const logPath = resolveEventSequencerLogPath(this.paths);
    const logExists = fs.existsSync(logPath);
    const records = this.loadLog();
    const snapshotEntries = fs.existsSync(this.paths.snapshotsDir)
      ? fs.readdirSync(this.paths.snapshotsDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      : [];
    const witness = this.readAuthorityWitness();
    const previouslyInitialized = fs.existsSync(markerPath)
      || fs.existsSync(externalMarkerPath)
      || logExists
      || snapshotEntries.length > 0
      || witness !== null
      || this.authorityDataExists()
      || this.readAuthorityFloor() !== null
      || this.containsDurableAuthorityFiles(path.join(this.paths.baseDir, RETENTION_PROOF_DIRECTORY))
      || this.containsDurableAuthorityFiles(path.join(this.paths.baseDir, SUBSCRIPTION_PIN_DIRECTORY));
    if (!previouslyInitialized) {
      const created = initialState();
      this.initializeAuthorityState(created);
      writeTextFileAtomic(markerPath, 'event-sequencer-v1\n');
      writeTextFileAtomic(externalMarkerPath, 'event-sequencer-v1\n');
      return created;
    }
    if (!witness) {
      throw new Error(
        'event sequencer state is missing; state and authority witness are missing, so durable history cannot prove outstanding reservations',
      );
    }
    const witnessedGenesis = witness.pending === null
      && witness.committedState.nextEventId === '1'
      && witness.committedState.resolvedHighWatermark === '0'
      && witness.committedState.retentionLowWatermark === '1'
      && witness.committedState.reservations.length === 0
      && operationIndexEntries(witness.committedState.compactedOperations).length === 0
      && witness.committedState.retentionProofHash === null;
    if (
      witnessedGenesis
      && !fs.existsSync(markerPath)
      && !logExists
      && snapshotEntries.length === 0
      && !this.containsDurableAuthorityFiles(path.join(this.paths.baseDir, RETENTION_PROOF_DIRECTORY))
      && !this.containsDurableAuthorityFiles(path.join(this.paths.baseDir, SUBSCRIPTION_PIN_DIRECTORY))
      && !this.authorityDataExists()
    ) {
      writeCanonicalJsonFileAtomic(statePath, witness.committedState, validateEventSequencerState);
      writeTextFileAtomic(markerPath, 'event-sequencer-v1\n');
      writeTextFileAtomic(externalMarkerPath, 'event-sequencer-v1\n');
      return witness.committedState;
    }
    if (
      records.length === 0
      || records[0]?.eventId !== '1'
      || records.some((record) => record.kind !== 'event')
      || snapshotEntries.length > 0
    ) {
      throw new Error('event sequencer state is missing and durable history is insufficient for safe reconstruction');
    }
    this.assertContiguous(records, '1', records[records.length - 1]!.eventId);
    const highWatermark = records[records.length - 1]!.eventId;
    const recovered = witness.committedState;
    if (
      witness.pending !== null
      || recovered.nextEventId !== incrementId(highWatermark, 'recoveredHighWatermark')
      || recovered.resolvedHighWatermark !== highWatermark
      || recovered.retentionLowWatermark !== '1'
      || recovered.reservations.length !== records.length
      || records.some((record, index) => {
        const reservation = recovered.reservations[index];
        return reservation === undefined
          || reservation.status !== 'committed'
          || !this.logMatchesReservation(record, reservation);
      })
    ) {
      throw new Error('event sequencer history does not match its durable authority witness');
    }
    writeCanonicalJsonFileAtomic(
      resolveEventSequencerStatePath(this.paths),
      recovered,
      validateEventSequencerState,
    );
    writeTextFileAtomic(markerPath, 'event-sequencer-v1\n');
    writeTextFileAtomic(externalMarkerPath, 'event-sequencer-v1\n');
    return recovered;
  }

  private saveState(state: EventSequencerState): void {
    const validated = validateEventSequencerState(state);
    this.validateRetentionAnchor(validated);
    const witness = this.readAuthorityWitness();
    if (!witness) {
      throw new Error('cannot save initialized event sequencer state without its durable authority witness');
    }
    if (witness.pending !== null) {
      throw new Error('cannot begin an event sequencer state transition while another is pending');
    }
    const durableState = readCanonicalJsonFile(
      resolveEventSequencerStatePath(this.paths),
      validateEventSequencerState,
    );
    if (durableState === null || this.stateHash(durableState) !== witness.committedStateHash) {
      throw new Error('durable event sequencer state does not match its committed authority witness');
    }
    const transition: EventSequencerAuthorityTransition = {
      generation: incrementId(witness.generation, 'eventSequencerAuthorityWitness.generation'),
      priorStateHash: witness.committedStateHash,
      stateHash: this.stateHash(validated),
      state: validated,
    };
    this.writeAuthorityWitness({ ...witness, pending: transition });
    this.injectFault('after_pending_authority', validated.resolvedHighWatermark);
    this.writeAuthorityWitness(
      this.authorityWitnessForState(validated, transition.generation, null),
    );
    writeCanonicalJsonFileAtomic(
      resolveEventSequencerStatePath(this.paths),
      validated,
      validateEventSequencerState,
    );
    this.injectFault('after_state_before_authority_finalization', validated.resolvedHighWatermark);
  }

  private loadLogFrame(): LoadedEventLog {
    const logPath = resolveEventSequencerLogPath(this.paths);
    let contents: string;
    try {
      contents = fs.readFileSync(logPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { records: [], tail: 'none' };
      throw error;
    }
    const terminated = contents.length === 0 || contents.endsWith('\n');
    const lines = contents.split(/\r?\n/);
    if (terminated) lines.pop();
    let tail: LoadedEventLog['tail'] = 'none';
    const records: ResolvedEvent[] = [];
    for (const [index, line] of lines.entries()) {
      if (line.length === 0) {
        throw new CanonicalSchemaError('invalid_canonical', `${logPath}:${index + 1}`, 'empty framed record');
      }
      if (Buffer.byteLength(`${line}\n`, 'utf8') > MAX_CANONICAL_RECORD_BYTES) {
        throw new Error(
          `${logPath}:${index + 1} exceeds the ${MAX_CANONICAL_RECORD_BYTES}-byte canonical record limit`,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch (error) {
        if (!terminated && index === lines.length - 1) {
          tail = 'torn';
          break;
        }
        throw new CanonicalSchemaError(
          'invalid_canonical',
          `${logPath}:${index + 1}`,
          `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      try {
        records.push(validateResolvedEvent(parsed, `${logPath}:${index + 1}`));
      } catch (error) {
        if (!terminated && index === lines.length - 1) {
          tail = 'torn';
          break;
        }
        throw error;
      }
      if (!terminated && index === lines.length - 1) tail = 'complete_without_terminator';
    }
    let previous = 0n;
    for (const record of records) {
      const current = BigInt(record.eventId);
      if (current <= previous) {
        throw new CanonicalSchemaError('invalid_canonical', logPath, 'event records must be strictly ordered');
      }
      previous = current;
    }
    return { records, tail };
  }

  private loadLog(): ResolvedEvent[] {
    const loaded = this.loadLogFrame();
    if (loaded.tail !== 'none') {
      throw new Error(`event log has an uncommitted ${loaded.tail} tail requiring reservation recovery`);
    }
    return loaded.records;
  }

  private saveLog(records: ResolvedEvent[]): void {
    for (const [index, record] of records.entries()) {
      assertCanonicalRecordSize(record, `event log record ${index}`);
    }
    const contents = records.length === 0
      ? ''
      : `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
    writeTextFileAtomic(resolveEventSequencerLogPath(this.paths), contents);
  }

  private appendLogRecords(records: readonly ResolvedEvent[]): void {
    const logPath = resolveEventSequencerLogPath(this.paths);
    const parent = path.dirname(logPath);
    fs.mkdirSync(parent, { recursive: true });

    let created = false;
    let logSize = 0;
    try {
      const metadata = fs.lstatSync(logPath);
      if (!metadata.isFile()) throw new Error(`event log ${logPath} is not a regular file`);
      logSize = metadata.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      created = true;
    }
    for (const [index, record] of records.entries()) {
      assertCanonicalRecordSize(record, `event log record ${index}`);
    }
    if (logSize > 0) {
      const descriptor = fs.openSync(logPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const lastByte = Buffer.allocUnsafe(1);
      const failures: unknown[] = [];
      collectFailure(failures, () => {
        fs.readSync(descriptor, lastByte, 0, 1, logSize - 1);
      });
      collectFailure(failures, () => fs.closeSync(descriptor));
      throwCollectedFailures(failures, `event log tail read or descriptor cleanup failed: ${logPath}`);
      if (lastByte[0] !== 0x0a) throw new Error(`event log ${logPath} is not newline-terminated`);
    }

    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    const descriptor = fs.openSync(
      logPath,
      fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | noFollow,
      0o600,
    );
    const failures: unknown[] = [];
    collectFailure(failures, () => {
      fs.writeFileSync(descriptor, records.map((record) => `${JSON.stringify(record)}\n`).join(''), 'utf8');
      fs.fsyncSync(descriptor);
    });
    collectFailure(failures, () => fs.closeSync(descriptor));
    if (created && failures.length === 0) {
      let directoryDescriptor: number | undefined;
      collectFailure(failures, () => {
        directoryDescriptor = fs.openSync(parent, 'r');
        fs.fsyncSync(directoryDescriptor);
      });
      if (directoryDescriptor !== undefined) {
        collectFailure(failures, () => fs.closeSync(directoryDescriptor!));
      }
    }
    throwCollectedFailures(failures, `event log write or descriptor cleanup failed: ${logPath}`);
  }


  private logMatchesReservation(record: ResolvedEvent, reservation: EventReservation): boolean {
    if (record.operationId !== reservation.operationId) return false;
    if (record.kind === 'event') {
      return JSON.stringify(record.goal) === JSON.stringify(reservation.plannedGoal)
        && JSON.stringify(record.payload) === JSON.stringify(reservation.plannedEvent)
        && (reservation.resolvedAt === null || reservation.resolvedAt === record.committedAt);
    }
    return JSON.stringify(record.plannedGoal) === JSON.stringify(reservation.plannedGoal)
      && (reservation.resolvedAt === null || reservation.resolvedAt === record.resolvedAt);
  }
  private resolvedEventForReservation(
    reservation: EventReservation,
    recordsByEventId: ReadonlyMap<DecimalUint64, ResolvedEvent>,
  ): ResolvedEvent {
    const logged = recordsByEventId.get(reservation.eventId);
    if (logged) {
      if (!this.logMatchesReservation(logged, reservation)) {
        throw new Error(`reservation ${reservation.eventId} conflicts with its durable log record`);
      }
      return logged;
    }
    if (reservation.resolvedAt === null || reservation.status === 'reserved') {
      throw new Error(`reservation ${reservation.eventId} is not durably resolved`);
    }
    if (reservation.status === 'committed') {
      return {
        schemaVersion: EVENT_SEQUENCER_SCHEMA_VERSION,
        kind: 'event',
        eventId: reservation.eventId,
        operationId: reservation.operationId,
        goal: reservation.plannedGoal,
        payload: reservation.plannedEvent,
        committedAt: reservation.resolvedAt,
      };
    }
    return {
      schemaVersion: EVENT_SEQUENCER_SCHEMA_VERSION,
      kind: 'event_hole',
      eventId: reservation.eventId,
      operationId: reservation.operationId,
      plannedGoal: reservation.plannedGoal,
      reason: 'uncommitted_reservation',
      resolvedAt: reservation.resolvedAt,
    };
  }

  private operationWitnessLocked(
    state: EventSequencerState,
    operationId: string,
  ): EventOperationWitness | null {
    const active = state.reservations.filter((reservation) => reservation.operationId === operationId);
    const compacted = (state.compactedOperations[operationIndexKey(operationId)] ?? [])
      .filter((operation) => operation.operationId === operationId);
    if (active.length > 1 || compacted.length > 1 || (active.length === 1 && compacted.length === 1)) {
      throw new Error(`operation ${operationId} has inconsistent active and compacted authority`);
    }

    const compactedOperation = compacted[0];
    if (compactedOperation !== undefined) {
      if (
        compactedOperation.eventId !== compactedOperation.event.eventId
        || compactedOperation.event.operationId !== operationId
      ) {
        throw new Error(`operation ${operationId} compacted witness has an inconsistent event binding`);
      }
      return {
        operationId,
        requestHash: compactedOperation.requestHash,
        eventId: compactedOperation.eventId,
        event: compactedOperation.event,
      };
    }

    const reservation = active[0];
    if (reservation === undefined) return null;
    const records = new Map(this.loadLog().map((record) => [record.eventId, record] as const));
    const event = this.resolvedEventForReservation(reservation, records);
    if (event.eventId !== reservation.eventId || event.operationId !== operationId) {
      throw new Error(`operation ${operationId} reservation has an inconsistent event binding`);
    }
    return {
      operationId,
      requestHash: requestHash(
        reservation.operationId,
        reservation.plannedGoal,
        reservation.plannedEvent,
      ),
      eventId: reservation.eventId,
      event,
    };
  }
  private recoverLocked(state: EventSequencerState): EventSequencerState {
    let changed = false;
    let logChanged = false;
    const loadedLog = this.loadLogFrame();
    const records = loadedLog.records;
    const byEventId = new Map(records.map((record) => [record.eventId, record]));
    const reservationsByEventId = new Map(state.reservations.map((reservation) =>
      [reservation.eventId, reservation]));
    if (loadedLog.tail !== 'none') {
      const tailEventId = records.length === 0
        ? state.retentionLowWatermark
        : incrementId(records[records.length - 1]!.eventId, 'eventLog.tailEventId');
      const reservation = reservationsByEventId.get(tailEventId);
      if (loadedLog.tail === 'torn' && (!reservation || reservation.status !== 'reserved')) {
        throw new Error(
          `torn event log tail cannot be bound to reserved event ${tailEventId}; quarantine is required`,
        );
      }
      logChanged = true;
    }
    for (const record of records) {
      if (compareIds(record.eventId, state.retentionLowWatermark) < 0) continue;
      const reservation = reservationsByEventId.get(record.eventId);
      if (
        !reservation
        || compareIds(record.eventId, state.nextEventId) >= 0
        || !this.logMatchesReservation(record, reservation)
      ) {
        throw new Error(`durable log record ${record.eventId} has no matching reservation`);
      }
    }
    const recoveryOutcomes = new Map<DecimalUint64, 'committed' | 'base' | 'pending'>();
    for (const reservation of state.reservations) {
      if (reservation.status !== 'reserved' || byEventId.has(reservation.eventId)) continue;
      const outcome = this.classifyReservationGoalState(reservation);
      if (outcome === 'ambiguous') {
        throw new Error(
          `reservation ${reservation.eventId} Goal state is ambiguous; recovery remains reserved`,
        );
      }
      recoveryOutcomes.set(reservation.eventId, outcome);
      const operationReference = reservation.plannedEvent.operationReference;
      const requiresPhysicalPostcondition = operationReference !== null
        && typeof operationReference === 'object'
        && !Array.isArray(operationReference)
        && operationReference.allowedOperation === 'complete_cleanup';
      if (
        (outcome === 'base' || requiresPhysicalPostcondition)
        && (
          reservation.reservationClass === 'canonical_mutation'
          || reservation.reservationClass === 'legacy_unknown'
        )
      ) {
        recoveryOutcomes.set(reservation.eventId, 'pending');
        continue;
      }
    }

    for (const reservation of state.reservations) {
      const logged = byEventId.get(reservation.eventId);
      if (reservation.status !== 'reserved') {
        const belowRetention = compareIds(reservation.eventId, state.retentionLowWatermark) < 0;
        const expectedKind = reservation.status === 'committed' ? 'event' : 'event_hole';
        if (
          !belowRetention
          && (
            !logged
            || logged.kind !== expectedKind
            || !this.logMatchesReservation(logged, reservation)
          )
        ) {
          throw new Error(`resolved reservation ${reservation.eventId} is missing its durable log record`);
        }
        continue;
      }

      if (logged) {
        if (!this.logMatchesReservation(logged, reservation)) {
          throw new Error(`reservation ${reservation.eventId} conflicts with its durable log record`);
        }
        reservation.status = logged.kind === 'event' ? 'committed' : 'tombstone';
        reservation.resolvedAt = logged.kind === 'event' ? logged.committedAt : logged.resolvedAt;
        changed = true;
        continue;
      }

      if (recoveryOutcomes.get(reservation.eventId) === 'pending') continue;

      const resolvedAt = this.options.now();
      const goalCommitted = recoveryOutcomes.get(reservation.eventId) === 'committed';
      const resolved: ResolvedEvent = goalCommitted
        ? {
            schemaVersion: EVENT_SEQUENCER_SCHEMA_VERSION,
            kind: 'event',
            eventId: reservation.eventId,
            operationId: reservation.operationId,
            goal: reservation.plannedGoal,
            payload: reservation.plannedEvent,
            committedAt: resolvedAt,
          }
        : {
            schemaVersion: EVENT_SEQUENCER_SCHEMA_VERSION,
            kind: 'event_hole',
            eventId: reservation.eventId,
            operationId: reservation.operationId,
            plannedGoal: reservation.plannedGoal,
            reason: 'uncommitted_reservation',
            resolvedAt,
          };
      records.push(resolved);
      byEventId.set(resolved.eventId, resolved);
      reservation.status = resolved.kind === 'event' ? 'committed' : 'tombstone';
      reservation.resolvedAt = resolvedAt;
      changed = true;
      logChanged = true;
    }

    records.sort((left, right) => compareIds(left.eventId, right.eventId));
    const highWatermark = this.advanceResolvedHighWatermark(state);
    this.assertContiguous(records.filter((record) =>
      compareIds(record.eventId, state.retentionLowWatermark) >= 0
      && compareIds(record.eventId, highWatermark) <= 0), state.retentionLowWatermark, highWatermark);
    if (highWatermark !== state.resolvedHighWatermark) {
      state.resolvedHighWatermark = highWatermark;
      changed = true;
    }
    if (logChanged) this.saveLog(records);
    if (changed) this.saveState(state);
    return state;
  }

  private advanceResolvedHighWatermark(state: EventSequencerState): DecimalUint64 {
    let high = BigInt(state.resolvedHighWatermark);
    const byId = new Map(state.reservations.map((reservation) => [reservation.eventId, reservation]));
    while (high + 1n < BigInt(state.nextEventId)) {
      const next = byId.get((high + 1n).toString());
      if (!next || next.status === 'reserved') break;
      high += 1n;
    }
    return high.toString();
  }

  private readGoalState(goalId: string): GoalBaseWitness {
    this.assertCompositionIdentity();
    const goalStorePath = this.compositionIdentity.goalStore.path;
    const goalPath = path.join(
      goalStorePath,
      path.basename(resolveGoalPath(this.paths, goalId)),
    );
    const directoryDescriptor = fs.openSync(
      goalStorePath,
      fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | fs.constants.O_NOFOLLOW,
    );
    let snapshot: ReturnType<typeof readGoalLeafAtDescriptor> | undefined;
    const failures: unknown[] = [];
    collectFailure(failures, () => {
      const directory = fs.fstatSync(directoryDescriptor);
      if (
        !directory.isDirectory()
        || directory.dev !== this.compositionIdentity.goalStore.dev
        || directory.ino !== this.compositionIdentity.goalStore.ino
      ) {
        throw new Error('Canonical Goal-store descriptor identity changed');
      }
      this.options.faultInjector?.('before_goal_leaf_read', '0');
      snapshot = readGoalLeafAtDescriptor(
        directoryDescriptor,
        path.basename(goalPath),
      );
      this.options.faultInjector?.('after_goal_leaf_read', '0');
    });
    collectFailure(failures, () => fs.closeSync(directoryDescriptor));
    throwCollectedFailures(failures, `Goal leaf read or descriptor cleanup failed: ${goalPath}`);
    if (snapshot === undefined || !snapshot.exists) {
      return { schemaVersion: 1, kind: 'absent' };
    }
    const raw = snapshot.content;
    let goal: ReturnType<typeof validateGoalRecord>;
    try {
      goal = validateGoalRecord(JSON.parse(raw) as unknown, goalPath);
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new CanonicalSchemaError('invalid_canonical', goalPath, `invalid JSON: ${error.message}`);
      }
      throw error;
    }
    if (goal.goalId !== goalId || path.basename(goalPath) !== goalFilename(goal.goalId)) {
      throw new CanonicalSchemaError('invalid_canonical', goalPath, 'Goal identity does not match its canonical filename');
    }
    return {
      schemaVersion: 1,
      kind: 'goal',
      pointer: { goalId, revision: goal.revision, hash: hashGoalRecord(goal) },
    };
  }

  private pointersEqual(left: GoalPointer, right: GoalPointer): boolean {
    return left.goalId === right.goalId
      && left.revision === right.revision
      && left.hash === right.hash;
  }

  private captureGoalBaseWitness(plannedGoal: GoalPointer | null): GoalBaseWitness | null {
    if (plannedGoal === null) return null;
    const current = this.readGoalState(plannedGoal.goalId);
    if (current.kind === 'absent') return current;
    if (
      this.pointersEqual(current.pointer, plannedGoal)
      || current.pointer.revision === plannedGoal.revision - 1
    ) {
      return current;
    }
    throw new Error(
      `Goal ${plannedGoal.goalId} is neither the planned pointer nor its exact base revision`,
    );
  }

  private classifyReservationGoalState(
    reservation: EventReservation,
  ): 'committed' | 'base' | 'ambiguous' {
    if (reservation.plannedGoal === null) return 'base';
    const current = this.readGoalState(reservation.plannedGoal.goalId);
    if (current.kind === 'goal' && this.pointersEqual(current.pointer, reservation.plannedGoal)) {
      return 'committed';
    }
    const base = reservation.baseGoalWitness;
    if (base === null) return 'ambiguous';
    if (base.kind === 'absent') return current.kind === 'absent' ? 'base' : 'ambiguous';
    return current.kind === 'goal' && this.pointersEqual(current.pointer, base.pointer)
      ? 'base'
      : 'ambiguous';
  }

  private goalPointerMatches(pointer: GoalPointer): boolean {
    const current = this.readGoalState(pointer.goalId);
    return current.kind === 'goal' && this.pointersEqual(current.pointer, pointer);
  }

  private expectedGoalPointersAt(
    state: EventSequencerState,
    throughEventId: DecimalUint64,
    records: readonly ResolvedEvent[],
  ): Map<string, GoalPointer> {
    this.validateRetentionAnchor(state);
    const expectedGoalPointers = new Map<string, GoalPointer>();
    if (state.retentionLowWatermark !== '1') {
      const retainedThroughEventId = (BigInt(state.retentionLowWatermark) - 1n).toString();
      if (compareIds(throughEventId, retainedThroughEventId) < 0) {
        throw new Error(
          `snapshot ${throughEventId} predates retained completeness boundary ${retainedThroughEventId}`,
        );
      }
      const retainedManifest = readCanonicalJsonFile(
        resolveSnapshotPath(this.paths, retainedThroughEventId),
        validateSnapshotManifest,
      );
      if (!retainedManifest) {
        throw new Error(`retained snapshot ${retainedThroughEventId} is required to prove Goal completeness`);
      }
      for (const pointer of retainedManifest.goalPointers) {
        expectedGoalPointers.set(pointer.goalId, pointer);
      }
    }
    for (const record of records) {
      if (
        record.kind === 'event'
        && record.goal !== null
        && compareIds(record.eventId, state.retentionLowWatermark) >= 0
        && compareIds(record.eventId, throughEventId) <= 0
      ) {
        expectedGoalPointers.set(record.goal.goalId, record.goal);
      }
    }
    return expectedGoalPointers;
  }
  private captureGoalPointers(): GoalPointerManifestEntry[] {
    this.assertCompositionIdentity();
    const entries = fs.readdirSync(this.compositionIdentity.goalStore.path, { withFileTypes: true });
    const pointers = entries
      .filter((entry) => entry.name.endsWith('.json'))
      .map((entry) => {
        const goalPath = path.join(this.compositionIdentity.goalStore.path, entry.name);
        let descriptor: number;
        try {
          descriptor = fs.openSync(goalPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        } catch (error) {
          throw new Error(`Cannot read canonical Goal leaf ${goalPath}: ${String(error)}`);
        }
        let raw: string | undefined;
        const failures: unknown[] = [];
        collectFailure(failures, () => {
          const before = fs.fstatSync(descriptor, { bigint: true });
          if (!before.isFile() || before.nlink !== 1n) {
            throw new Error(`Goal leaf identity is unsafe: ${goalPath}`);
          }
          if (before.size > BigInt(MAX_CANONICAL_RECORD_BYTES)) {
            throw new Error(
              `Goal record exceeds the ${MAX_CANONICAL_RECORD_BYTES}-byte canonical record limit`,
            );
          }
          const bytes = fs.readFileSync(descriptor);
          raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          const after = fs.fstatSync(descriptor, { bigint: true });
          const named = fs.lstatSync(goalPath, { bigint: true });
          if (
            before.dev !== after.dev
            || before.ino !== after.ino
            || before.size !== after.size
            || before.mtimeNs !== after.mtimeNs
            || before.ctimeNs !== after.ctimeNs
            || named.dev !== before.dev
            || named.ino !== before.ino
            || !named.isFile()
            || named.isSymbolicLink()
            || named.nlink !== 1n
          ) {
            throw new Error(`Goal leaf changed while being read: ${goalPath}`);
          }
        });
        collectFailure(failures, () => fs.closeSync(descriptor));
        throwCollectedFailures(failures, `Goal leaf read or descriptor cleanup failed: ${goalPath}`);
        if (raw === undefined) throw new Error(`Cannot read canonical Goal leaf ${goalPath}`);
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw) as unknown;
        } catch (error) {
          throw new CanonicalSchemaError(
            'invalid_canonical',
            goalPath,
            `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        const goal = validateGoalRecord(parsed, goalPath);
        if (entry.name !== goalFilename(goal.goalId)) {
          throw new CanonicalSchemaError(
            'invalid_canonical',
            goalPath,
            'Goal identity does not match its canonical filename',
          );
        }
        return {
          filename: entry.name,
          goalId: goal.goalId,
          revision: goal.revision,
          hash: hashGoalRecord(goal),
          snapshot: expectJsonValue(goal, goalPath),
        };
      })
      .sort((left, right) => compareCodeUnits(left.goalId, right.goalId));
    this.assertCompositionIdentity();
    return pointers;
  }

  private assertContiguous(
    records: ResolvedEvent[],
    fromEventId: DecimalUint64,
    throughEventId: DecimalUint64,
  ): void {
    if (compareIds(fromEventId, throughEventId) > 0) return;
    let expected = BigInt(fromEventId);
    for (const record of records) {
      if (BigInt(record.eventId) !== expected) {
        throw new Error(`durable event log gap at ${expected.toString()}`);
      }
      expected += 1n;
    }
    if (expected - 1n !== BigInt(throughEventId)) {
      throw new Error(`durable event log gap at ${expected.toString()}`);
    }
  }

  private injectFault(stage: EventSequencerFaultStage, eventId: DecimalUint64): void {
    this.options.faultInjector?.(stage, eventId);
  }
}
