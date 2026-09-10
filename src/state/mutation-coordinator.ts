import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createHash, createHmac, randomBytes } from 'node:crypto';

import {
  CONTROL_PLANE_OPERATIONS,
  UINT64_MAX,
  type ActorContext,
  type ControlPlaneOperation,
  type DecimalUint64,
  type OperationReference,
  type JsonValue,
  expectDecimalUint64,
  expectJsonValue,
  validateActorContext,
  validateOperationReference,
  withCanonicalStoreLock,
  writeCanonicalJsonFileAtomic,
} from './control-plane-schema.js';
import { initializeNativeAuthority, recordCanonicalBusinessMutationBoundary } from './authority.js';
import {
  type DispatchAttemptRecord,
  listDispatchAttemptRecords,
  validateDispatchAttemptInitialState,
  validateDispatchAttemptRecord,
  validateDispatchAttemptTransition,
} from './dispatch-attempts.js';
import {
  type GoalRecord,
  listGoalRecords,
  readGoalRecord,
  stampGoalRecordInitialState,
  validateGoalRecord,
  validateGoalRecordInitialState,
  validateGoalRecordTransition,
} from './goals.js';
import {
  type ZigrixPaths,
  resolveDispatchAttemptPath,
  resolveGoalJournalDir,
  resolveGoalJournalPath,
  resolveGoalLockPath,
  resolveIngressEntryPath,
  resolveGoalPath,
  resolveRepositoryPath,
  resolveWorktreePath,
} from './paths.js';
import {
  type CompletionVerificationPurpose,
  type RequiredDispatchGeneration,
  canonicalExecutionPlanHash,
  verifyCompletionEligibility,
} from './verify.js';
import {
  type CanonicalTaskPlanRecord,
  type TaskExecutionPlan,
  readTaskExecutionPlan,
  resolveTaskPlanPath,
  resolveTaskPlansDir,
  validateCanonicalTaskPlanRecord,
  validateTaskPlanOwnerReassignment,
} from './task-plans.js';
import {
  ActorContextAuthority,
  ActorContextError,
  isObservationOperation,
  type VerifyActorContextScope,
  withFencedFileLock,
} from './actor-context.js';
import {
  type RepositoryRecord,
  listActiveCleanupEffectClaims,
  readWorktreeRecord,
  resolveRepositoryEffectLockPath,
  type WorktreeRecord,
  listRepositoryRecords,
  listWorktreeRecords,
  validateRepositoryRecord,
  validateRepositoryRecordTransition,
  validateRepositoryInitialState,
  validateRepositoryStoreConstraints,
  validateWorktreeInitialState,
  validateWorktreeRecord,
  validateWorktreeRecordTransition,
  validateWorktreeCleanupCompletionTransition,
  validateWorktreeStoreConstraints,
} from './worktrees.js';
import {
  TaskDagMutationDenied,
  validateTaskDagTopologyMutation,
} from '../orchestration/task-dag.js';

import {
  type GoalControlRecord,
  bindGoalControl,
  readGoalControl,
  resolveGoalControlPath,
  resolveGoalControlsDir,
  validateGoalControlRecord,
} from './goal-controls.js';

export const MAX_MUTATION_JOURNAL_BYTES = 64 * 1024 * 1024;
export const MAX_JOURNAL_BATCH_FILES = 32;
export const MAX_JOURNAL_BATCH_BYTES = 4 * 1024 * 1024;
const BROKER_FRAME_HEADER_BYTES = 8;
const JOURNAL_BROKER_MAX_OUTPUT_BYTES = MAX_MUTATION_JOURNAL_BYTES + BROKER_FRAME_HEADER_BYTES + 1;
const BROKER_ENVIRONMENT = Object.freeze({
  LANG: 'C',
  LC_ALL: 'C',
  TZ: 'UTC',
  NODE_ENV: 'production',
});

function brokerInputFrame(payload: Buffer): Buffer {
  const header = Buffer.alloc(BROKER_FRAME_HEADER_BYTES);
  header.writeBigUInt64BE(BigInt(payload.length));
  return Buffer.concat([header, payload]);
}

function brokerOutputFrame(output: Buffer, operation: string): Buffer {
  if (output.length < BROKER_FRAME_HEADER_BYTES) {
    throw new Error(`${operation} descriptor broker returned a truncated frame`);
  }
  const size = output.readBigUInt64BE(0);
  if (size > BigInt(JOURNAL_BROKER_MAX_OUTPUT_BYTES - BROKER_FRAME_HEADER_BYTES)) {
    throw new Error(`${operation} descriptor broker returned an oversized frame`);
  }
  const expected = BROKER_FRAME_HEADER_BYTES + Number(size);
  if (output.length !== expected) {
    throw new Error(`${operation} descriptor broker returned an invalid frame length`);
  }
  return output.subarray(BROKER_FRAME_HEADER_BYTES);
}

function combineFailures(
  primary: unknown,
  secondary: readonly unknown[],
  message: string,
): unknown {
  if (primary === undefined) {
    if (secondary.length === 0) return undefined;
    if (secondary.length === 1) return secondary[0];
    return new AggregateError(secondary, message, { cause: secondary[0] });
  }
  if (secondary.length === 0) return primary;
  if (primary instanceof AggregateError && primary.cause !== undefined) {
    return new AggregateError([...primary.errors, ...secondary], message, { cause: primary.cause });
  }
  return new AggregateError([primary, ...secondary], message, { cause: primary });
}
const JOURNAL_DESCRIPTOR_BROKER = String.raw`
import json,os,stat,sys
limit=int(sys.argv[1]); op=sys.argv[2]
name=sys.argv[3] if len(sys.argv)>3 else None
def read_frame():
 header=sys.stdin.buffer.read(8)
 if len(header)!=8: raise RuntimeError("truncated journal broker input frame")
 size=int.from_bytes(header,"big")
 if size>limit: raise RuntimeError("journal broker input exceeds canonical record limit")
 payload=sys.stdin.buffer.read(size)
 if len(payload)!=size or sys.stdin.buffer.read(1): raise RuntimeError("invalid journal broker input frame")
 return payload
def write_frame(payload):
 if len(payload)>limit+1: raise RuntimeError("journal broker output exceeds canonical record limit")
 sys.stdout.buffer.write(len(payload).to_bytes(8,"big")); sys.stdout.buffer.write(payload)
parent=os.fstat(3); saved=os.open(".",os.O_RDONLY)
try:
 os.fchdir(3)
 cwd=os.stat(".")
 if cwd.st_dev != parent.st_dev or cwd.st_ino != parent.st_ino:
  raise RuntimeError("journal descriptor identity mismatch")
 if op == "list":
  write_frame(json.dumps({"names":sorted(os.listdir("."))},separators=(",",":")).encode())
 elif op == "read":
  os.fsync(3)
  try: fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW)
  except FileNotFoundError: write_frame(b"\x00")
  else:
   try:
    before=os.fstat(fd)
    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
     raise RuntimeError("journal leaf identity is unsafe")
    if before.st_size>limit:
     raise RuntimeError("journal leaf exceeds canonical record limit")
    chunks=[]; total=0
    while True:
     chunk=os.read(fd,min(65536,limit+1-total))
     if not chunk: break
     total+=len(chunk)
     if total>limit: raise RuntimeError("journal leaf exceeds canonical record limit")
     chunks.append(chunk)
    after=os.fstat(fd)
    if (before.st_dev,before.st_ino,before.st_size,before.st_mtime_ns,before.st_ctime_ns) != (after.st_dev,after.st_ino,after.st_size,after.st_mtime_ns,after.st_ctime_ns):
     raise RuntimeError("journal leaf changed while being read")
    write_frame(b"\x01"+b"".join(chunks))
   finally: os.close(fd)
 elif op == "batch_read":
  import base64
  budget=int(sys.argv[3]); count_limit=int(sys.argv[4])
  names=json.loads(read_frame())
  if not isinstance(names,list) or len(names)>count_limit or len(set(names))!=len(names):
   raise RuntimeError("invalid journal batch names")
  files=[]
  def identity(st):
   return (st.st_dev,st.st_ino,st.st_size,st.st_mtime_ns,st.st_ctime_ns)
  for leaf in names:
   if not isinstance(leaf,str) or not leaf or leaf in (".","..") or "/" in leaf:
    raise RuntimeError("invalid journal batch leaf")
   os.fsync(3)
   try: fd=os.open(leaf,os.O_RDONLY|os.O_NOFOLLOW)
   except FileNotFoundError: files.append([leaf,None]); continue
   try:
    before=os.fstat(fd)
    if not stat.S_ISREG(before.st_mode) or before.st_nlink!=1:
     raise RuntimeError("journal batch leaf identity is unsafe")
    if before.st_size>limit:
     raise RuntimeError("journal leaf exceeds canonical record limit")
    if before.st_size>budget:
     files.append([leaf,True]); continue
    chunks=[]; total=0
    while True:
     chunk=os.read(fd,min(65536,budget+1-total))
     if not chunk: break
     total+=len(chunk)
     if total>budget: raise RuntimeError("journal batch leaf grew beyond snapshot budget")
     chunks.append(chunk)
    after=os.fstat(fd); named=os.stat(leaf,follow_symlinks=False)
    if (identity(before)!=identity(after) or identity(after)!=identity(named)
        or after.st_nlink!=1 or named.st_nlink!=1 or not stat.S_ISREG(named.st_mode)):
     raise RuntimeError("journal batch leaf changed while being read")
    budget-=total
    files.append([leaf,base64.b64encode(b"".join(chunks)).decode("ascii")])
   finally: os.close(fd)
  write_frame(json.dumps({"files":files},separators=(",",":")).encode())
 elif op == "atomic":
  temporary=sys.argv[4]
  contents=read_frame()
  fd=os.open(temporary,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
  try:
   view=memoryview(contents)
   while view:
    written=os.write(fd,view); view=view[written:]
   os.fsync(fd)
  finally: os.close(fd)
  os.rename(temporary,name); os.fsync(3)
  write_frame(b'{"written":true}')
 elif op == "fsync":
  os.fsync(3); write_frame(b'{"synced":true}')
 elif op == "unlink":
  try: os.unlink(name); removed=True
  except FileNotFoundError: removed=False
  os.fsync(3); write_frame(json.dumps({"removed":removed},separators=(",",":")).encode())
 else: raise RuntimeError("unknown journal descriptor operation")
finally:
 os.fchdir(saved)
 restored=os.stat("."); expected=os.fstat(saved)
 if restored.st_dev != expected.st_dev or restored.st_ino != expected.st_ino:
  raise RuntimeError("journal descriptor broker cwd restoration failed")
 os.close(saved)
`;

type PinnedGoalJournalAuthority = Readonly<{
  directory: string;
  list: () => string[];
  read: (filename: string) => Buffer | null;
  readBatch: (filenames: readonly string[]) => ReadonlyMap<string, Buffer | null | true>;
  atomicWrite: (filename: string, content: string) => void;
  fsync: () => void;
}>;

function journalDescriptorBroker(
  descriptor: number,
  operation: 'list' | 'read' | 'batch_read' | 'atomic' | 'fsync' | 'unlink',
  filename?: string,
  content?: string,
): Record<string, unknown> {
  const temporary =
    operation === 'atomic'
      ? `.${filename}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
      : undefined;
  const input = content === undefined ? Buffer.alloc(0) : Buffer.from(content, 'utf8');
  if (input.length > MAX_MUTATION_JOURNAL_BYTES) {
    throw new MutationCoordinatorError(
      'journal_corrupt',
      `Goal journal exceeds the ${MAX_MUTATION_JOURNAL_BYTES}-byte canonical record limit`,
    );
  }
  let output: Buffer;
  try {
    output = execFileSync(
      '/usr/bin/python3',
      [
        '-I',
        '-c',
        JOURNAL_DESCRIPTOR_BROKER,
        String(MAX_MUTATION_JOURNAL_BYTES),
        operation,
        ...(filename === undefined ? [] : [filename]),
        ...(temporary === undefined ? [] : [temporary]),
        ...(operation === 'batch_read'
          ? [String(MAX_JOURNAL_BATCH_BYTES), String(MAX_JOURNAL_BATCH_FILES)] : []),
      ],
      {
        env: BROKER_ENVIRONMENT,
        input: operation === 'atomic' || operation === 'batch_read' ? brokerInputFrame(input) : undefined,
        maxBuffer: JOURNAL_BROKER_MAX_OUTPUT_BYTES,
        stdio: [operation === 'atomic' || operation === 'batch_read' ? 'pipe' : 'ignore', 'pipe', 'pipe', descriptor],
      },
    );
  } catch (error) {
    const primary =
      error instanceof MutationCoordinatorError
        ? error
        : Object.assign(
            new MutationCoordinatorError(
              'journal_corrupt',
              `Journal descriptor ${operation} failed: ${String(error)}`,
            ),
            { cause: error },
          );
    if (operation !== 'atomic' || temporary === undefined) throw primary;
    try {
      journalDescriptorBroker(descriptor, 'unlink', temporary);
    } catch (cleanupError) {
      throw new AggregateError(
        [primary, cleanupError],
        'Journal descriptor publication and temporary cleanup failed',
        { cause: primary },
      );
    }
    throw primary;
  }
  const payload = brokerOutputFrame(output, `journal ${operation}`);
  if (operation === 'read') {
    if (payload.length === 1 && payload[0] === 0) return { exists: false };
    if (payload.length === 0 || payload[0] !== 1) {
      throw new Error('journal descriptor broker returned an invalid read result');
    }
    return { exists: true, content: payload.subarray(1) };
  }
  const result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)) as unknown;
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('journal descriptor broker returned an invalid result');
  }
  return result as Record<string, unknown>;
}
export type MutationCoordinatorErrorCode =
  | 'invalid_operation'
  | 'operation_id_conflict'
  | 'goal_not_found'
  | 'goal_lock_busy'
  | 'goal_lock_recovery_unsafe'
  | 'ingress_lock_busy'
  | 'ingress_sequence_exhausted'
  | 'ingress_corrupt'
  | 'journal_corrupt'
  | 'unsafe_child_write'
  | 'planned_goal_invalid'
  | 'authoritative_generation_required'
  | 'sequencer_commit_unproven'
  | 'delivery_unproven';

export class MutationCoordinatorError extends Error {
  constructor(
    readonly code: MutationCoordinatorErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'MutationCoordinatorError';
  }
}

export class MutationPolicyDenial extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    if (code.length === 0) throw new Error('MutationPolicyDenial code must be non-empty');
    this.name = 'MutationPolicyDenial';
  }
}

export type MutationRequest = {
  operationId: string;
  goalId: string;
  allowedOperation: ControlPlaneOperation;
  expectedGoalRevision: number;
  payload: JsonValue;
};

export type DurableMutationIntent = MutationRequest & {
  ingressSeq: DecimalUint64;
  submittedAt: string;
  actorContext: ActorContext;
};
function actorVerificationScope(
  input: Readonly<{
    goalId: string;
    allowedOperation: ControlPlaneOperation;
    operationId: string;
    currentBindingGeneration: number;
    requestHash: string;
    expectedPrincipalId?: string;
    allowOperationReplay?: boolean;
  }>,
): VerifyActorContextScope {
  const { allowedOperation, expectedPrincipalId, ...base } = input;
  if (allowedOperation === 'authorize_cleanup' || allowedOperation === 'complete_cleanup') {
    if (expectedPrincipalId === undefined || expectedPrincipalId.length === 0) {
      throw new ActorContextError(
        'actor_scope_mismatch',
        `${allowedOperation} requires the exact current Coordinator principal`,
      );
    }
    return { ...base, allowedOperation, expectedPrincipalId };
  }
  return {
    ...base,
    allowedOperation,
    ...(expectedPrincipalId === undefined ? {} : { expectedPrincipalId }),
  };
}

export function mutationOperationReference(
  intent: Readonly<DurableMutationIntent>,
  actor: Readonly<ActorContext>,
): OperationReference {
  if (
    intent.operationId !== actor.operationId ||
    intent.goalId !== actor.goalId ||
    intent.allowedOperation !== actor.allowedOperation
  ) {
    throw new MutationCoordinatorError(
      'invalid_operation',
      'Mutation intent and ActorContext do not identify the same operation',
    );
  }
  return Object.freeze({
    operationId: intent.operationId,
    goalId: intent.goalId,
    allowedOperation: intent.allowedOperation,
    actor: Object.freeze({
      actorKind: actor.actorKind,
      principalId: actor.principalId,
      bindingGeneration: actor.bindingGeneration,
    }),
    expectedGoalRevision: intent.expectedGoalRevision,
    ingressSeq: intent.ingressSeq,
    submittedAt: intent.submittedAt,
  });
}

export type CanonicalChildStore = 'dispatch_attempt' | 'repository' | 'worktree' | 'task_plan' | 'goal_control';

export type AtomicChildWrite = {
  goalId: string;
  target: {
    store: CanonicalChildStore;
    relativePath: string;
  };
  expected: { state: 'absent' } | { state: 'present'; sha256: string };
  content: string;
};

export type CompletionMutationProof = {
  operationId: string;
  goalRevision: number;
  taskId: string;
  purpose: CompletionVerificationPurpose;
  requiredDispatchGenerations: Record<string, RequiredDispatchGeneration>;
  verificationHash: string;
  executionPlanHash: string;
  executionPlanVersion: number;
  evidenceHashes: Array<{ evidenceId: string; sha256: string }>;
  actorContext: ActorContext;
  decisionSnapshot: CompletionDecisionSnapshot;
};

export type CompletionDecisionSnapshot = {
  task: TaskExecutionPlan;
  taskHash: string;
  dispatchAttempts: DispatchAttemptRecord[];
  dispatchAttemptsHash: string;
  evidence: Array<{
    evidenceId: string;
    filePath: string;
    bytesBase64: string;
    sha256: string;
  }>;
  snapshotHash: string;
};

export type MutationPlan = {
  goal: GoalRecord;
  childWrites?: readonly AtomicChildWrite[];
  result: JsonValue;
  event?: { [key: string]: JsonValue };
  completionProof?: CompletionMutationProof;
};

export type MutationOutcome = {
  operationId: string;
  goalId: string;
  ingressSeq: DecimalUint64;
  status: 'committed' | 'rejected';
  code?: string;
  result?: JsonValue;
  currentRevision: number;
  committedRevision?: number;
  rebaseRequired?: boolean;
  deduplicated: boolean;
};

export type MutationSubmission = {
  operationId: string;
  goalId: string;
  ingressSeq: DecimalUint64;
  batchHighWatermark: DecimalUint64;
  deduplicated: boolean;
  requestHash: string;
  outcome?: MutationOutcome;
};

export type MutationPlanner = (
  goal: Readonly<GoalRecord>,
  intent: Readonly<DurableMutationIntent>,
  actor: Readonly<ActorContext>,
) => MutationPlan;

export type MutationPlannerBinding = Readonly<{
  goalId: string;
  operationId: string;
  requestHash: string;
}>;

export type MutationPlannerResolver = Readonly<{
  plannerFor: (binding: MutationPlannerBinding) => MutationPlanner | null;
}>;

export type MutationEvent = {
  operationId: string;
  goalId: string;
  ingressSeq: DecimalUint64;
  baseRevision: number;
  plannedRevision: number;
  plannedGoalHash: string;
  requestHash: string;
  operationReference: OperationReference;
  authorityGeneration: number;
  event: { [key: string]: JsonValue };
};

export type MutationSequencerCommitProof = {
  operationId: string;
  eventHash: string;
  durableSequence: DecimalUint64;
  authorityGeneration: number;
};

export type MutationDelivery = {
  operationId: string;
  goalId: string;
  committedRevision: number;
  journalHash: string;
  requestHash: string;
  plannedGoalHash: string;
  authorityGeneration: number;
  eventHash: string;
};

export type MutationDeliveryProof = {
  operationId: string;
  journalHash: string;
  requestHash: string;
  eventHash: string;
  durableDeliveryId: string;
  authorityGeneration: number;
};
export type MutationCommittedOperationReceipt = Readonly<{
  schemaVersion: 1;
  kind: 'mutation_committed_operation_receipt';
  operationId: string;
  goalId: string;
  ingressSeq: DecimalUint64;
  requestHash: string;
  intent: DurableMutationIntent;
  actorReceiptDigest: string;
  operationReference: OperationReference;
  authorityGeneration: number;
  committedRevision: number;
  plannedGoalHash: string;
  result: JsonValue;
  event: { [key: string]: JsonValue };
  sequencerCommitProof: MutationSequencerCommitProof;
  deliveryProof: MutationDeliveryProof;
  committedAt: string;
  replayedAt: string;
  journalHash: string;
}>;

/**
 * Canonical adapters must durably bind operationId to the complete event and
 * delivery request. Exact retries return the original proof; collisions fail.
 */
export type MutationEventSequencerCompositionIdentity = Readonly<{
  baseDir: string;
  baseDev: number;
  baseIno: number;
  targets: ReadonlyArray<
    Readonly<{
      filePath: string;
      parentPath: string;
      parentDev: number;
      parentIno: number;
      rejectMultipleLinks: boolean;
    }>
  >;
}>;

export interface MutationEventSequencer {
  getCompositionIdentity(): MutationEventSequencerCompositionIdentity;
  commit(
    event: MutationEvent,
    commitCanonical: (eventId?: DecimalUint64) => void,
  ): MutationSequencerCommitProof;
  verifyCommit(event: MutationEvent, proof: MutationSequencerCommitProof): boolean;
  deliver(delivery: MutationDelivery): MutationDeliveryProof;
  verifyDelivery(delivery: MutationDelivery, proof: MutationDeliveryProof): boolean;
  abortCanonical(
    binding: Readonly<{ goalId: string; operationId: string; requestHash: string }>,
    authenticateTerminalRejection: () => void,
  ): boolean;
}

export type MutationCrashPoint =
  | 'ingress_initialized_state'
  | 'ingress_reserved'
  | 'ingress_written'
  | 'batch_cutoff_captured'
  | 'ingress_authority_temporary'
  | 'journal_bootstrap_authority'
  | 'journal_migration_authority'
  | 'child_targets_reserved'
  | 'child_target_reservation_temporary'
  | 'child_authority_head_temporary'
  | 'child_authority_receipt_temporary'
  | 'child_targets_finalized'
  | 'child_targets_finalize_pending'
  | 'child_targets_releasing'
  | 'child_publication_unflushed'
  | 'child_target_reservation_removed'
  | 'prepared_journal'
  | 'child_writes'
  | 'completion_verified'
  | 'goal_commit'
  | 'sequencer_commit'
  | 'committed_journal'
  | 'delivery'
  | 'replay'
  | 'before_journal_descriptor_read'
  | 'after_journal_descriptor_read'
  | 'before_journal_descriptor_publish'
  | 'after_journal_descriptor_publish'
  | 'before_journal_descriptor_fsync'
  | 'after_journal_descriptor_fsync'
  | 'terminal_rejection_published';

export type PreparedCleanupRecoveryBinding = Readonly<{
  operationId: string;
  requestHash: string;
  payloadHash: string;
  physicalReceiptSha256: string;
  observedSha256: string;
  payload: JsonValue;
}>;
export type MutationCoordinatorOptions = {
  paths: ZigrixPaths;
  actorAuthority: ActorContextAuthority;
  sequencingMode: 'canonical';
  eventSequencer: MutationEventSequencer;
  authorize?: (
    goal: Readonly<GoalRecord>,
    actor: Readonly<ActorContext>,
    intent: Readonly<DurableMutationIntent>,
  ) => void;
  resolveBindingGeneration?: (goal: Readonly<GoalRecord>, actor: Readonly<ActorContext>) => number;
  now?: () => Date;
  lockLeaseMs?: number;
  onCrashPoint?: (point: MutationCrashPoint, operationId?: string) => void;
  cleanupAuthorityToken?: object;
};
export type MutationCoordinatorCompositionIdentity = Readonly<{
  kind: 'mutation-coordinator';
  authorityId: string;
  sequencerAuthorityId: string;
  baseDir: string;
}>;

type MutationCoordinatorStoreIdentity = Readonly<{
  baseDir: string;
  baseDev: number;
  baseIno: number;
  authorityPath: string;
  authorityDev: number;
  authorityIno: number;
  initializationId: string;
  pathParents: ReadonlyArray<
    Readonly<{
      path: string;
      dev: number;
      ino: number;
    }>
  >;
}>;

type IngressState = {
  schemaVersion: 1;
  kind: 'mutation_ingress_state';
  initializationId: string;
  nextIngressSeq: DecimalUint64;
  highWatermark: DecimalUint64;
  reservedIngressSeq: DecimalUint64 | null;
  recordsHash: string;
};

type IngressInitializationAuthority = {
  schemaVersion: 1;
  kind: 'mutation_ingress_initialization_authority';
  initializationId: string;
  stateHash: string;
};

type IngressStateAuthority = {
  schemaVersion: 1;
  kind: 'mutation_ingress_state_authority';
  generation: number;
  stateHash: string;
  pendingGeneration: number | null;
  pendingStateHash: string | null;
};

type IngressStateAuthorityReceipt = {
  schemaVersion: 1;
  kind: 'mutation_ingress_state_authority_receipt';
  generation: number;
  stateHash: string;
};

type IngressEntry = {
  schemaVersion: 1;
  kind: 'mutation_intent';
  requestHash: string;
  actorReceiptDigest: string;
  intent: DurableMutationIntent;
};

type IngressTombstone = {
  schemaVersion: 1;
  kind: 'ingress_tombstone';
  ingressSeq: DecimalUint64;
  resolvedAt: string;
  reason: 'crash_reserved';
};

type JournalChild = {
  store: CanonicalChildStore;
  relativePath: string;
  filePath: string;
  content: string;
  hash: string;
  previousContent: string | null;
  previousHash: string | null;
  previousOwnerGoalId: string | null;
};

type ResolvedChildWrite = {
  store: CanonicalChildStore;
  relativePath: string;
  filePath: string;
  content: string;
  expectedHash: string | null;
};

type ChildTargetOwner = {
  store: CanonicalChildStore;
  relativePath: string;
  goalId: string;
};

type ChildTargetOwners = {
  schemaVersion: 1;
  kind: 'canonical_child_target_owners';
  owners: ChildTargetOwner[];
};

type ChildTargetReservationPlan = {
  operationId: string;
  goalId: string;
  ingressSeq: DecimalUint64;
  requestHash: string;
  baseRevision: number;
  baseGoalHash: string;
  plannedRevision: number;
  plannedGoalHash: string;
  plannedGoal: GoalRecord;
  children: JournalChild[];
  result: JsonValue;
  event: { [key: string]: JsonValue };
  completionProof: CompletionMutationProof | null;
  actorContext: ActorContext;
  actorReceiptDigest: string;
  operationReference: OperationReference;
  authorityGeneration: number;
};

type ChildTargetReservation = {
  schemaVersion: 1;
  kind: 'canonical_child_target_reservation';
  state: 'reserved' | 'finalized' | 'releasing';
  operationId: string;
  goalId: string;
  targets: Array<{
    store: CanonicalChildStore;
    relativePath: string;
    previousOwnerGoalId: string | null;
    previousHash: string | null;
  }>;
  plan: ChildTargetReservationPlan;
  planHash: string;
  journalHash: string | null;
};

type ChildTargetOwnersAuthority = {
  schemaVersion: 1;
  kind: 'canonical_child_target_owners_authority';
  generation: number;
  ledgerHash: string;
  pendingGeneration: number | null;
  pendingLedgerHash: string | null;
};

type ChildTargetOwnersAuthorityReceipt = {
  schemaVersion: 1;
  kind: 'canonical_child_target_owners_authority_receipt';
  generation: number;
  ledgerHash: string;
};

type PreparedJournal = {
  schemaVersion: 1;
  kind: 'goal_mutation_journal';
  state: 'prepared';
  operationId: string;
  goalId: string;
  ingressSeq: DecimalUint64;
  requestHash: string;
  baseRevision: number;
  baseGoalHash: string;
  plannedRevision: number;
  plannedGoalHash: string;
  plannedGoal: GoalRecord;
  children: JournalChild[];
  result: JsonValue;
  event: { [key: string]: JsonValue };
  completionProof: CompletionMutationProof | null;
  actorContext: ActorContext;
  actorReceiptDigest: string;
  operationReference: OperationReference;
  authorityGeneration: number;
  preparedAt: string;
};

export type CommittedJournal = Omit<PreparedJournal, 'state'> & {
  state: 'committed';
  sequencerCommitProof: MutationSequencerCommitProof;
  committedAt: string;
  deliveryProof: MutationDeliveryProof | null;
  replayedAt: string | null;
};
type GoalCommitCapability = {
  nonce: string;
  operationId: string;
  baseGoalHash: string;
  plannedGoalHash: string;
  snapshotHash: string | null;
  mac: string;
};

type RejectedJournal = {
  schemaVersion: 1;
  kind: 'goal_mutation_journal';
  state: 'rejected';
  operationId: string;
  goalId: string;
  ingressSeq: DecimalUint64;
  requestHash: string;
  code: string;
  currentRevision: number;
  rebaseRequired: boolean;
  rejectedAt: string;
};

type MutationJournal = PreparedJournal | CommittedJournal | RejectedJournal;

type JournalState = MutationJournal['state'];

type JournalIndexEntry = {
  operationId: string;
  ingressSeq: DecimalUint64;
  requestHash: string;
  publicationState: 'reserved' | 'materialized';
  journalHash: string | null;
  journalState: JournalState | null;
  targetHash: string | null;
  targetState: JournalState | null;
};

type JournalIndex = {
  schemaVersion: 3;
  kind: 'goal_mutation_journal_index';
  goalId: string;
  entries: JournalIndexEntry[];
};

type JournalAuthorityHead = {
  schemaVersion: 1;
  kind: 'goal_mutation_journal_authority';
  goalId: string;
  generation: number;
  indexHash: string;
  pendingGeneration: number | null;
  pendingIndexHash: string | null;
};
type JournalAuthorityReceipt = {
  schemaVersion: 1;
  kind: 'goal_mutation_journal_authority_receipt';
  goalId: string;
  generation: number;
  indexHash: string;
};
declare const CHILD_AUTHORITY_LEASE_BRAND: unique symbol;
type ChildAuthorityLease = {
  readonly [CHILD_AUTHORITY_LEASE_BRAND]: true;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const JOURNAL_FILENAME_PATTERN = /^v1-[0-9a-f]{64}\.json$/;
const JOURNAL_AUXILIARY_FILENAME_PATTERN =
  /^(?:[^/]+\.lock(?:\.owner\.[0-9a-f]{32}|\.displaced\.[0-9a-f]{32}\.\d+)?|\..+\.json\.[1-9]\d*\.[0-9a-f]{16}\.tmp)$/;
const INGRESS_TEMPORARY_FILENAME_PATTERN =
  /^\.([1-9]\d*)\.json\.ingress-v1-([0-9a-f]{32})-([0-9a-f]{64})\.tmp$/;
const TERMINAL_ACTOR_DENIALS = new Set([
  'actor_context_invalid',
  'actor_issuer_untrusted',
  'actor_signature_invalid',
  'actor_not_yet_valid',
  'actor_expired',
  'actor_scope_mismatch',
  'actor_generation_revoked',
  'actor_replay',
  'actor_capability_denied',
]);

function hashBuffer(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function hash(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function hashJson(value: unknown): string {
  return hash(JSON.stringify(value));
}
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    if (!Object.isFrozen(value)) Object.freeze(value);
  }
  return value;
}

function isContainedPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative !== '' &&
    !relative.startsWith(`..${path.sep}`) &&
    relative !== '..' &&
    !path.isAbsolute(relative)
  );
}

function readMutationCoordinatorStoreIdentity(
  paths: Readonly<ZigrixPaths>,
): MutationCoordinatorStoreIdentity {
  const baseDir = fs.realpathSync.native(path.resolve(paths.baseDir));
  const baseStat = fs.lstatSync(baseDir);
  if (!baseStat.isDirectory() || baseStat.isSymbolicLink()) {
    throw new MutationCoordinatorError(
      'invalid_operation',
      'MutationCoordinator baseDir must be a real directory',
    );
  }
  const authorityPath = fs.realpathSync.native(
    `${path.resolve(paths.ingressStateFile)}.initialization-authority`,
  );
  if (!isContainedPath(baseDir, authorityPath)) {
    throw new MutationCoordinatorError(
      'invalid_operation',
      'MutationCoordinator durable authority must be contained by baseDir',
    );
  }
  const authorityStat = fs.lstatSync(authorityPath);
  if (!authorityStat.isFile() || authorityStat.isSymbolicLink()) {
    throw new MutationCoordinatorError(
      'ingress_corrupt',
      'MutationCoordinator durable authority was replaced',
    );
  }
  let authority: unknown;
  try {
    authority = JSON.parse(readUtf8NoFollow(authorityPath)) as unknown;
  } catch (error) {
    throw new MutationCoordinatorError(
      'ingress_corrupt',
      `MutationCoordinator durable authority is unreadable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const record = authority as Record<string, unknown>;
  if (
    record?.schemaVersion !== 1 ||
    record?.kind !== 'mutation_ingress_initialization_authority' ||
    typeof record?.initializationId !== 'string' ||
    !/^[0-9a-f]{32}$/.test(record.initializationId)
  ) {
    throw new MutationCoordinatorError(
      'ingress_corrupt',
      'MutationCoordinator durable authority is malformed',
    );
  }
  const pathParents = [
    paths.goalsDir,
    paths.journalsDir,
    paths.locksDir,
    paths.goalLocksDir,
    paths.ingressDir,
    paths.ingressInboxDir,
    paths.dispatchAttemptsDir,
    paths.repositoriesDir,
    paths.worktreesDir,
    resolveTaskPlansDir(paths),
    resolveGoalControlsDir(paths),
    paths.quarantineDir,
  ].map((directory) => {
    const resolved = fs.realpathSync.native(path.resolve(directory));
    if (!isContainedPath(baseDir, resolved)) {
      throw new MutationCoordinatorError(
        'invalid_operation',
        'MutationCoordinator path parent escapes baseDir',
      );
    }
    const stat = fs.lstatSync(resolved);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new MutationCoordinatorError(
        'invalid_operation',
        'MutationCoordinator path parent must be a real directory',
      );
    }
    return Object.freeze({ path: resolved, dev: stat.dev, ino: stat.ino });
  });
  return Object.freeze({
    baseDir,
    baseDev: baseStat.dev,
    baseIno: baseStat.ino,
    authorityPath,
    authorityDev: authorityStat.dev,
    authorityIno: authorityStat.ino,
    initializationId: record.initializationId,
    pathParents: Object.freeze(pathParents),
  });
}

function sameMutationCoordinatorStoreIdentity(
  left: MutationCoordinatorStoreIdentity,
  right: MutationCoordinatorStoreIdentity,
): boolean {
  return (
    left.baseDir === right.baseDir &&
    left.baseDev === right.baseDev &&
    left.baseIno === right.baseIno &&
    left.authorityPath === right.authorityPath &&
    left.authorityDev === right.authorityDev &&
    left.authorityIno === right.authorityIno &&
    left.initializationId === right.initializationId &&
    hashJson(left.pathParents) === hashJson(right.pathParents)
  );
}

function mutationRequestHash(
  request: MutationRequest,
  submittedAt: string,
  actorContext: ActorContext,
): string {
  return hashJson({ request, submittedAt, actorContext });
}

function fsyncDirectory(directoryPath: string): void {
  const descriptor = fs.openSync(directoryPath, 'r');
  let failure: unknown;
  try {
    fs.fsyncSync(descriptor);
  } catch (error) {
    failure = error;
  }
  try {
    fs.closeSync(descriptor);
  } catch (cleanupError) {
    failure =
      failure === undefined
        ? cleanupError
        : new AggregateError(
            [failure, cleanupError],
            `directory fsync failed for ${directoryPath}, and descriptor cleanup also failed`,
            { cause: failure },
          );
  }
  if (failure !== undefined) throw failure;
}

function readStableNoFollow(
  filePath: string,
  proveDurable = false,
  requireSingleLink = false,
): string {
  const descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let failure: unknown;
  let content: string | undefined;
  try {
    const before = fs.fstatSync(descriptor, { bigint: true });
    if (!before.isFile() || (requireSingleLink && before.nlink !== 1n)) {
      throw new Error(`Recovery target is not an isolated regular file: ${filePath}`);
    }
    if (proveDurable) fs.fsyncSync(descriptor);
    content = fs.readFileSync(descriptor, 'utf8');
    const after = fs.fstatSync(descriptor, { bigint: true });
    const named = fs.lstatSync(filePath, { bigint: true });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      named.dev !== before.dev ||
      named.ino !== before.ino ||
      !named.isFile() ||
      named.isSymbolicLink() ||
      named.nlink !== before.nlink ||
      (requireSingleLink && named.nlink !== 1n)
    ) {
      throw new Error(`Recovery target changed identity while proving durability: ${filePath}`);
    }
  } catch (error) {
    failure = error;
  }
  try {
    fs.closeSync(descriptor);
  } catch (cleanupError) {
    failure =
      failure === undefined
        ? cleanupError
        : new AggregateError(
            [failure, cleanupError],
            `Recovery read failed for ${filePath}, and descriptor cleanup also failed`,
            { cause: failure },
          );
  }
  if (failure !== undefined) throw failure;
  return content as string;
}

function fsyncReadStableNoFollow(filePath: string): string {
  return readStableNoFollow(filePath, true);
}

function validateMutationEvent(value: unknown): { [key: string]: JsonValue } {
  const event = expectJsonValue(value, 'mutation.event');
  if (event === null || typeof event !== 'object' || Array.isArray(event)) {
    throw new MutationCoordinatorError('invalid_operation', 'mutation.event must be an object');
  }
  return event;
}

function readUtf8NoFollow(filePath: string): string {
  const descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    return fs.readFileSync(descriptor, 'utf8');
  } finally {
    fs.closeSync(descriptor);
  }
}

function durableWrite(
  filePath: string,
  content: string,
  exclusive = false,
  temporaryPathOverride?: string,
  beforePublish?: () => void,
): void {
  const parent = path.dirname(filePath);
  fs.mkdirSync(parent, { recursive: true });
  if (exclusive && fs.existsSync(filePath)) {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new MutationCoordinatorError(
        'operation_id_conflict',
        `Immutable path is not a canonical file: ${filePath}`,
      );
    }
    const existing = readUtf8NoFollow(filePath);
    if (existing === content) return;
    throw new MutationCoordinatorError(
      'operation_id_conflict',
      `Immutable file already exists: ${filePath}`,
    );
  }
  const temporaryPath =
    temporaryPathOverride ??
    path.join(
      parent,
      `.${path.basename(filePath)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
    );
  let descriptor: number | undefined;
  let failure: unknown;
  try {
    descriptor = fs.openSync(temporaryPath, 'wx', 0o600);
    fs.writeFileSync(descriptor, content, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    beforePublish?.();
    if (exclusive) {
      try {
        fs.linkSync(temporaryPath, filePath);
        fs.unlinkSync(temporaryPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const existing = readUtf8NoFollow(filePath);
        if (existing !== content) {
          throw new MutationCoordinatorError(
            'operation_id_conflict',
            `Immutable file already exists: ${filePath}`,
          );
        }
        fs.unlinkSync(temporaryPath);
      }
    } else {
      fs.renameSync(temporaryPath, filePath);
    }
    fsyncDirectory(parent);
  } catch (error) {
    failure = error;
  }
  if (descriptor !== undefined) {
    try {
      fs.closeSync(descriptor);
    } catch (cleanupError) {
      failure =
        failure === undefined
          ? cleanupError
          : new AggregateError(
              [failure, cleanupError],
              `durable write failed for ${filePath}, and descriptor cleanup also failed`,
              { cause: failure },
            );
    }
  }
  try {
    fs.unlinkSync(temporaryPath);
  } catch (cleanupError) {
    if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
      failure =
        failure === undefined
          ? cleanupError
          : new AggregateError(
              [failure, cleanupError],
              `durable write failed for ${filePath}, and temporary cleanup also failed`,
              { cause: failure },
            );
    }
  }
  if (failure !== undefined) throw failure;
}

function durableWriteJson(filePath: string, value: unknown, exclusive = false): void {
  durableWrite(filePath, `${JSON.stringify(value, null, 2)}\n`, exclusive);
}

function readJson(filePath: string): unknown | null {
  try {
    return JSON.parse(readUtf8NoFollow(filePath)) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function toBigInt(value: DecimalUint64): bigint {
  return BigInt(value);
}

function asDecimal(value: bigint): DecimalUint64 {
  if (value < 0n || value > UINT64_MAX) {
    throw new MutationCoordinatorError(
      'ingress_sequence_exhausted',
      'Ingress sequence exhausted uint64 range',
    );
  }
  return value.toString();
}

function terminalOutcome(journal: MutationJournal, deduplicated: boolean): MutationOutcome | null {
  if (journal.state === 'prepared') return null;
  if (journal.state === 'committed') {
    return {
      operationId: journal.operationId,
      goalId: journal.goalId,
      ingressSeq: journal.ingressSeq,
      status: 'committed',
      result: journal.result,
      currentRevision: journal.plannedRevision,
      committedRevision: journal.plannedRevision,
      deduplicated,
    };
  }
  return {
    operationId: journal.operationId,
    goalId: journal.goalId,
    ingressSeq: journal.ingressSeq,
    status: 'rejected',
    code: journal.code,
    currentRevision: journal.currentRevision,
    rebaseRequired: journal.rebaseRequired,
    deduplicated,
  };
}

export class MutationCoordinator {
  private readonly options: Omit<MutationCoordinatorOptions, 'cleanupAuthorityToken'>;
  readonly paths: Readonly<ZigrixPaths>;
  private readonly now: () => Date;
  private readonly lockLeaseMs: number;
  private readonly compositionStoreIdentity: MutationCoordinatorStoreIdentity;
  private readonly journalRootIdentity: Readonly<{ path: string; dev: number; ino: number }>;
  private readonly sequencerAuthorityId: string;
  private readonly compositionIdentity: MutationCoordinatorCompositionIdentity;
  readonly #goalCommitCapabilitySecret = randomBytes(32);
  readonly #consumedGoalCommitCapabilities = new Set<string>();
  readonly #childAuthorityLeases = new WeakSet<ChildAuthorityLease>();
  readonly #operationPlanners = new Map<
    string,
    {
      binding: MutationPlannerBinding;
      planner: MutationPlanner;
    }
  >();
  readonly #cleanupAuthorityToken: object | null;

  constructor(options: MutationCoordinatorOptions) {
    const { cleanupAuthorityToken, ...retainedOptions } = options;
    this.#cleanupAuthorityToken = cleanupAuthorityToken ?? null;
    this.options = Object.freeze({
      ...retainedOptions,
      paths: Object.freeze({ ...options.paths }),
    });
    this.paths = this.options.paths;
    this.now = this.options.now ?? (() => new Date());
    this.lockLeaseMs = this.options.lockLeaseMs ?? 30_000;
    if (!Number.isSafeInteger(this.lockLeaseMs) || this.lockLeaseMs <= 0) {
      throw new MutationCoordinatorError(
        'invalid_operation',
        'lockLeaseMs must be a positive safe integer',
      );
    }
    if (this.options.sequencingMode !== 'canonical') {
      throw new MutationCoordinatorError(
        'invalid_operation',
        'Canonical sequencing mode is required',
      );
    }
    if (
      !this.options.eventSequencer ||
      typeof this.options.eventSequencer.getCompositionIdentity !== 'function' ||
      typeof this.options.eventSequencer.abortCanonical !== 'function'
    ) {
      throw new MutationCoordinatorError(
        'sequencer_commit_unproven',
        'A concrete canonical event sequencer with exact abort authority is required',
      );
    }
    const sequencerIdentity = this.options.eventSequencer.getCompositionIdentity();
    const canonicalBaseDir = fs.realpathSync.native(path.resolve(this.paths.baseDir));
    const baseStat = fs.lstatSync(canonicalBaseDir);
    if (
      !sequencerIdentity ||
      typeof sequencerIdentity !== 'object' ||
      !Object.isFrozen(sequencerIdentity) ||
      !Array.isArray(sequencerIdentity.targets) ||
      !Object.isFrozen(sequencerIdentity.targets) ||
      sequencerIdentity.targets.length === 0 ||
      sequencerIdentity.targets.some((target) => !Object.isFrozen(target)) ||
      sequencerIdentity.baseDir !== canonicalBaseDir ||
      sequencerIdentity.baseDev !== baseStat.dev ||
      sequencerIdentity.baseIno !== baseStat.ino
    ) {
      throw new MutationCoordinatorError(
        'sequencer_commit_unproven',
        'Canonical event sequencer must expose its immutable authority identity for the exact MutationCoordinator store',
      );
    }
    this.sequencerAuthorityId = hashJson(sequencerIdentity);
    this.initializeIngress();
    fs.mkdirSync(resolveTaskPlansDir(this.paths), { recursive: true });
    fs.mkdirSync(resolveGoalControlsDir(this.paths), { recursive: true });
    fsyncDirectory(this.paths.baseDir);
    this.compositionStoreIdentity = readMutationCoordinatorStoreIdentity(this.paths);
    const journalRootPath = fs.realpathSync.native(path.resolve(this.paths.journalsDir));
    const journalRootIdentity = this.compositionStoreIdentity.pathParents.find(
      (identity) => identity.path === journalRootPath,
    );
    if (journalRootIdentity === undefined) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Canonical journal root is absent from composition authority',
      );
    }
    this.journalRootIdentity = journalRootIdentity;
    this.compositionIdentity = Object.freeze({
      kind: 'mutation-coordinator',
      authorityId: hashJson({
        domain: 'zigrix.mutation-coordinator.composition.v1',
        sequencerAuthorityId: this.sequencerAuthorityId,
        ...this.compositionStoreIdentity,
      }),
      sequencerAuthorityId: this.sequencerAuthorityId,
      baseDir: this.compositionStoreIdentity.baseDir,
    });
    this.recoverGlobalChildAuthorityAtStableGoalSet();
  }

  getCompositionIdentity(): MutationCoordinatorCompositionIdentity {
    const current = readMutationCoordinatorStoreIdentity(this.paths);
    const currentSequencerAuthorityId = hashJson(
      this.options.eventSequencer.getCompositionIdentity(),
    );
    if (
      !sameMutationCoordinatorStoreIdentity(current, this.compositionStoreIdentity) ||
      currentSequencerAuthorityId !== this.sequencerAuthorityId
    ) {
      throw new MutationCoordinatorError(
        'ingress_corrupt',
        'MutationCoordinator durable composition authority was replaced',
      );
    }
    return this.compositionIdentity;
  }

  private recoverGlobalChildAuthorityAtStableGoalSet(): void {
    let affectedGoalIds = this.discoverChildTargetReservationGoalIdsReadOnly();
    for (;;) {
      let changedGoalIds: string[] | null = null;
      this.withGoalLocks(affectedGoalIds, () => {
        this.withChildAuthorityLease(undefined, (lease) => {
          const rescanned = this.discoverChildTargetReservationGoalIdsReadOnly();
          if (hashJson(rescanned) !== hashJson(affectedGoalIds)) {
            changedGoalIds = rescanned;
            return;
          }
          for (const goalId of affectedGoalIds) this.ensureJournalIndex(goalId);
          this.readChildTargetOwners(lease, true);
          for (const goalId of affectedGoalIds) {
            this.reconcileReleasingChildTargetReservations(goalId, lease);
          }
        });
      });
      if (changedGoalIds === null) return;
      affectedGoalIds = changedGoalIds;
    }
  }
  verifyCompletion(params: {
    goalId: string;
    taskId: string;
    expectedGoalRevision: number;
    requiredDispatchGenerations: Record<string, RequiredDispatchGeneration>;
    purpose?: CompletionVerificationPurpose;
  }) {
    const initial = verifyCompletionEligibility({ ...params, paths: this.options.paths });
    if (!initial.eligible) return initial;
    const decisionSnapshot = this.captureCompletionDecisionSnapshot(
      params.goalId,
      params.taskId,
      initial.evidenceRefs,
    );
    const confirmed = verifyCompletionEligibility({ ...params, paths: this.options.paths });
    if (!confirmed.eligible || confirmed.verificationHash !== initial.verificationHash) {
      throw new MutationCoordinatorError(
        'planned_goal_invalid',
        'Completion state changed while its immutable decision snapshot was captured',
      );
    }
    return { ...confirmed, decisionSnapshot };
  }

  private captureCompletionDecisionSnapshot(
    goalId: string,
    taskId: string,
    evidenceRefs: readonly { evidenceId: string; filePath: string; sha256: string }[],
  ): CompletionDecisionSnapshot {
    const task = readTaskExecutionPlan(this.options.paths, goalId, taskId);
    if (task === null) {
      throw new MutationCoordinatorError(
        'planned_goal_invalid',
        'Completion task snapshot is unavailable',
      );
    }
    const dispatchAttempts = listDispatchAttemptRecords(this.options.paths)
      .filter((attempt) => attempt.goalId === goalId && attempt.taskId === taskId)
      .sort((left, right) =>
        `${left.unitId}\0${left.dispatchGeneration}\0${left.dispatchId}`.localeCompare(
          `${right.unitId}\0${right.dispatchGeneration}\0${right.dispatchId}`,
        ),
      );
    const evidence = evidenceRefs
      .map((reference) => {
        const filePath = path.isAbsolute(reference.filePath)
          ? path.normalize(reference.filePath)
          : path.resolve(this.options.paths.baseDir, reference.filePath);
        const bytes = fs.readFileSync(filePath);
        const sha256 = hashBuffer(bytes);
        if (sha256 !== reference.sha256) {
          throw new MutationCoordinatorError(
            'planned_goal_invalid',
            'Completion evidence changed during snapshot',
          );
        }
        return {
          evidenceId: reference.evidenceId,
          filePath,
          bytesBase64: bytes.toString('base64'),
          sha256,
        };
      })
      .sort((left, right) => left.evidenceId.localeCompare(right.evidenceId));
    const snapshot = {
      task,
      taskHash: hashJson(task),
      dispatchAttempts,
      dispatchAttemptsHash: hashJson(dispatchAttempts),
      evidence,
    };
    return { ...snapshot, snapshotHash: hashJson(snapshot) };
  }

  private validateCompletionDecisionSnapshot(snapshot: CompletionDecisionSnapshot): void {
    const content = {
      task: snapshot.task,
      taskHash: snapshot.taskHash,
      dispatchAttempts: snapshot.dispatchAttempts,
      dispatchAttemptsHash: snapshot.dispatchAttemptsHash,
      evidence: snapshot.evidence,
    };
    if (
      snapshot.taskHash !== hashJson(snapshot.task) ||
      snapshot.dispatchAttemptsHash !== hashJson(snapshot.dispatchAttempts) ||
      snapshot.snapshotHash !== hashJson(content) ||
      snapshot.evidence.some(
        (item) => hashBuffer(Buffer.from(item.bytesBase64, 'base64')) !== item.sha256,
      )
    ) {
      throw new MutationCoordinatorError(
        'planned_goal_invalid',
        'Completion decision snapshot is corrupt',
      );
    }
  }

  private authenticateDurableIngress(
    goal: Readonly<GoalRecord>,
    request: Readonly<MutationRequest>,
    actorContext: Readonly<ActorContext>,
    requestHash: string,
  ): string {
    const expectedPrincipalId =
      actorContext.actorKind === 'coordinator'
        ? (goal.coordinatorBinding.coordinatorAgentId ?? undefined)
        : undefined;
    const verified = this.options.actorAuthority.verify(
      actorContext,
      actorVerificationScope({
        goalId: request.goalId,
        allowedOperation: request.allowedOperation,
        operationId: request.operationId,
        currentBindingGeneration: this.bindingGeneration(goal, actorContext),
        requestHash,
        expectedPrincipalId,
        allowOperationReplay: true,
      }),
    );
    if (
      verified.context.actorKind === 'coordinator' &&
      verified.context.principalId !== goal.coordinatorBinding.coordinatorAgentId
    ) {
      throw new ActorContextError(
        'actor_scope_mismatch',
        'Coordinator is not the active Goal binding',
      );
    }
    return verified.attestationDigest;
  }
  private authenticateAbsentGoalIngress(
    request: Readonly<MutationRequest>,
    actorContext: Readonly<ActorContext>,
    requestHash: string,
  ): string {
    return this.options.actorAuthority.verify(actorContext, {
      goalId: request.goalId,
      allowedOperation: 'create_goal',
      operationId: request.operationId,
      currentBindingGeneration: actorContext.bindingGeneration,
      requestHash,
      allowOperationReplay: true,
    }).attestationDigest;
  }

  submitVerifiedCleanup(
    authorityToken: object,
    request: MutationRequest,
    actorContext: unknown,
  ): MutationSubmission {
    this.assertCleanupAuthorityToken(authorityToken);
    return this.submitInternal(request, actorContext, {
      goalId: request.goalId,
      operationId: request.operationId,
    });
  }

  submit(requestValue: MutationRequest, actorContextValue: unknown): MutationSubmission {
    return this.submitInternal(requestValue, actorContextValue, null);
  }

  private submitInternal(
    requestValue: MutationRequest,
    actorContextValue: unknown,
    cleanupScope: Readonly<{ goalId: string; operationId: string }> | null,
  ): MutationSubmission {
    const request = this.validateRequest(requestValue);
    if (
      request.allowedOperation === 'complete_cleanup' &&
      (cleanupScope === null ||
        cleanupScope.goalId !== request.goalId ||
        cleanupScope.operationId !== request.operationId)
    ) {
      throw new MutationCoordinatorError(
        'invalid_operation',
        'complete_cleanup is sealed behind the Worktree cleanup authority',
      );
    }
    let actorContext: ActorContext;
    try {
      actorContext = validateActorContext(actorContextValue);
    } catch (error) {
      throw new MutationCoordinatorError(
        'invalid_operation',
        error instanceof Error ? error.message : String(error),
      );
    }

    if (request.allowedOperation === 'create_goal') {
      return this.submitCreateGoal(request, actorContext);
    }
    return this.withGoalLock(request.goalId, () => {
      if (this.recoverGoalLocked(request.goalId)) {
        throw new MutationCoordinatorError(
          'planned_goal_invalid',
          'A prepared cleanup completion requires verified physical recovery before new ingress',
        );
      }
      const submissionGoal = readGoalRecord(this.options.paths, request.goalId);
      if (submissionGoal === null) {
        throw new MutationCoordinatorError(
          'goal_not_found',
          `Goal ${request.goalId} does not exist`,
        );
      }
      const existingJournal = this.readJournal(request.goalId, request.operationId);
      if (existingJournal) {
        const existingEntry = this.withIngressLock(() => {
          this.recoverIngressHolesLocked();
          return this.readIngressEntries().find(
            (entry) =>
              entry.intent.ingressSeq === existingJournal.ingressSeq &&
              entry.intent.operationId === request.operationId,
          );
        });
        if (existingEntry === undefined) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Goal journal has no bound durable ingress identity',
          );
        }
        this.assertSameOperation(
          existingJournal.requestHash,
          mutationRequestHash(request, existingEntry.intent.submittedAt, actorContext),
          request.operationId,
        );
        const outcome = terminalOutcome(existingJournal, true);
        if (!outcome)
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Prepared journal was not recovered',
          );
        return {
          operationId: request.operationId,
          goalId: request.goalId,
          ingressSeq: existingJournal.ingressSeq,
          batchHighWatermark: this.readIngressState().highWatermark,
          requestHash: existingJournal.requestHash,
          deduplicated: true,
          outcome,
        };
      }

      return this.withIngressLock(() => {
        this.recoverIngressHolesLocked();
        for (const entry of this.readIngressEntries()) {
          if (entry.intent.operationId !== request.operationId) continue;
          this.assertSameOperation(
            entry.requestHash,
            mutationRequestHash(request, entry.intent.submittedAt, actorContext),
            request.operationId,
          );
          return {
            operationId: request.operationId,
            goalId: request.goalId,
            ingressSeq: entry.intent.ingressSeq,
            batchHighWatermark: this.readIngressState().highWatermark,
            requestHash: entry.requestHash,
            deduplicated: true,
          };
        }

        const state = this.readIngressState();
        const submittedAt = actorContext.issuedAt;
        const requestHash = mutationRequestHash(request, submittedAt, actorContext);
        const actorReceiptDigest = this.authenticateDurableIngress(
          submissionGoal,
          request,
          actorContext,
          requestHash,
        );
        const intentWithoutIngress = {
          ...request,
          submittedAt,
          actorContext,
        };
        const sequence = state.nextIngressSeq;
        const next = toBigInt(sequence) + 1n;
        if (next > UINT64_MAX) {
          throw new MutationCoordinatorError(
            'ingress_sequence_exhausted',
            'Ingress sequence exhausted uint64 range',
          );
        }
        const reservedState: IngressState = {
          ...state,
          nextIngressSeq: asDecimal(next),
          highWatermark: sequence,
          reservedIngressSeq: sequence,
        };
        this.writeIngressState(reservedState);
        this.crash('ingress_reserved', request.operationId);
        const intent: DurableMutationIntent = { ...intentWithoutIngress, ingressSeq: sequence };
        const entry: IngressEntry = {
          schemaVersion: 1,
          kind: 'mutation_intent',
          requestHash,
          actorReceiptDigest,
          intent,
        };
        this.writeIngressRecord(entry, reservedState);
        this.writeIngressState({
          ...reservedState,
          reservedIngressSeq: null,
          recordsHash: this.ingressRecordsHash(reservedState.highWatermark),
        } satisfies IngressState);
        this.crash('ingress_written', request.operationId);
        return {
          operationId: request.operationId,
          goalId: request.goalId,
          ingressSeq: sequence,
          batchHighWatermark: sequence,
          requestHash,
          deduplicated: false,
        };
      });
    });
  }
  private submitCreateGoal(
    request: Readonly<MutationRequest>,
    actorContext: Readonly<ActorContext>,
  ): MutationSubmission {
    if (request.expectedGoalRevision !== 0) {
      throw new MutationCoordinatorError(
        'invalid_operation',
        'create_goal requires expectedGoalRevision 0',
      );
    }
    try {
      validateGoalRecord(request.payload, 'mutation.payload');
    } catch (error) {
      throw new MutationCoordinatorError(
        'planned_goal_invalid',
        error instanceof Error ? error.message : String(error),
      );
    }
    return this.withGoalLock(request.goalId, () => {
      if (this.recoverGoalLocked(request.goalId)) {
        throw new MutationCoordinatorError(
          'planned_goal_invalid',
          'A prepared cleanup completion requires verified physical recovery before Goal creation',
        );
      }
      const existingJournal = this.readJournal(request.goalId, request.operationId);
      if (existingJournal !== null) {
        const existingEntry = this.withIngressLock(() => {
          this.recoverIngressHolesLocked();
          return this.readIngressEntries().find(
            (entry) =>
              entry.intent.ingressSeq === existingJournal.ingressSeq &&
              entry.intent.operationId === request.operationId,
          );
        });
        if (existingEntry === undefined) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Goal creation journal has no bound durable ingress identity',
          );
        }
        this.assertSameOperation(
          existingJournal.requestHash,
          mutationRequestHash(request, existingEntry.intent.submittedAt, actorContext),
          request.operationId,
        );
        const outcome = terminalOutcome(existingJournal, true);
        if (outcome === null) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Prepared Goal creation was not recovered',
          );
        }
        return {
          operationId: request.operationId,
          goalId: request.goalId,
          ingressSeq: existingJournal.ingressSeq,
          batchHighWatermark: this.readIngressState().highWatermark,
          requestHash: existingJournal.requestHash,
          deduplicated: true,
          outcome,
        };
      }
      if (readGoalRecord(this.options.paths, request.goalId) !== null) {
        throw new MutationCoordinatorError(
          'planned_goal_invalid',
          `Goal ${request.goalId} already exists outside this create_goal operation`,
        );
      }

      return this.withIngressLock(() => {
        this.recoverIngressHolesLocked();
        const entries = this.readIngressEntries();
        for (const entry of entries) {
          if (entry.intent.operationId !== request.operationId) continue;
          this.assertSameOperation(
            entry.requestHash,
            mutationRequestHash(request, entry.intent.submittedAt, actorContext),
            request.operationId,
          );
          return {
            operationId: request.operationId,
            goalId: request.goalId,
            ingressSeq: entry.intent.ingressSeq,
            batchHighWatermark: this.readIngressState().highWatermark,
            requestHash: entry.requestHash,
            deduplicated: true,
          };
        }
        if (
          this.goalJournalPaths(request.goalId).length > 0 ||
          entries.some(
            (entry) =>
              entry.intent.goalId === request.goalId &&
              entry.intent.allowedOperation === 'create_goal',
          )
        ) {
          throw new MutationCoordinatorError(
            'planned_goal_invalid',
            `Goal ${request.goalId} has prior or ambiguous creation authority`,
          );
        }

        const state = this.readIngressState();
        const sequence = state.nextIngressSeq;
        const next = toBigInt(sequence) + 1n;
        if (next > UINT64_MAX) {
          throw new MutationCoordinatorError(
            'ingress_sequence_exhausted',
            'Ingress sequence exhausted uint64 range',
          );
        }
        const submittedAt = actorContext.issuedAt;
        const requestHash = mutationRequestHash(request, submittedAt, actorContext);
        const intent: DurableMutationIntent = {
          ...request,
          ingressSeq: sequence,
          submittedAt,
          actorContext,
        };
        try {
          stampGoalRecordInitialState(
            request.payload,
            mutationOperationReference(intent, actorContext),
            'mutation.payload',
          );
        } catch (error) {
          throw new MutationCoordinatorError(
            'planned_goal_invalid',
            error instanceof Error ? error.message : String(error),
          );
        }
        const actorReceiptDigest = this.authenticateAbsentGoalIngress(
          request,
          actorContext,
          requestHash,
        );
        const reservedState: IngressState = {
          ...state,
          nextIngressSeq: asDecimal(next),
          highWatermark: sequence,
          reservedIngressSeq: sequence,
        };
        this.writeIngressState(reservedState);
        this.crash('ingress_reserved', request.operationId);
        const entry: IngressEntry = {
          schemaVersion: 1,
          kind: 'mutation_intent',
          requestHash,
          actorReceiptDigest,
          intent,
        };
        this.writeIngressRecord(entry, reservedState);
        this.writeIngressState({
          ...reservedState,
          reservedIngressSeq: null,
          recordsHash: this.ingressRecordsHash(reservedState.highWatermark),
        } satisfies IngressState);
        this.crash('ingress_written', request.operationId);
        return {
          operationId: request.operationId,
          goalId: request.goalId,
          ingressSeq: sequence,
          batchHighWatermark: sequence,
          requestHash,
          deduplicated: false,
        };
      });
    });
  }

  private plannerBindingKey(binding: MutationPlannerBinding): string {
    return hashJson({
      domain: 'zigrix.mutation-planner-binding.v1',
      goalId: binding.goalId,
      operationId: binding.operationId,
      requestHash: binding.requestHash,
    });
  }

  private registerValidatedMutationPlanner(
    binding: MutationPlannerBinding,
    planner: MutationPlanner,
  ): void {
    const key = this.plannerBindingKey(binding);
    const existing = this.#operationPlanners.get(key);
    if (existing !== undefined && existing.planner !== planner) {
      throw new MutationCoordinatorError(
        'operation_id_conflict',
        `Mutation planner ${binding.operationId} is already registered with different authority`,
      );
    }
    if (existing === undefined) {
      this.#operationPlanners.set(key, { binding: Object.freeze({ ...binding }), planner });
    }
  }

  registerMutationPlanner(binding: MutationPlannerBinding, planner: MutationPlanner): void {
    if (
      !binding ||
      typeof binding !== 'object' ||
      !UUID_PATTERN.test(binding.operationId) ||
      binding.goalId.length === 0 ||
      !HASH_PATTERN.test(binding.requestHash) ||
      typeof planner !== 'function'
    ) {
      throw new MutationCoordinatorError(
        'invalid_operation',
        'Mutation planner registration requires an exact durable Goal, operation UUID, and request hash',
      );
    }
    const entry = this.withIngressLock(() => {
      this.recoverIngressHolesLocked();
      return this.readIngressEntries().find(
        (candidate) =>
          candidate.kind === 'mutation_intent' &&
          candidate.intent.goalId === binding.goalId &&
          candidate.intent.operationId === binding.operationId &&
          candidate.requestHash === binding.requestHash,
      );
    });
    if (entry === undefined) {
      throw new MutationCoordinatorError(
        'invalid_operation',
        `Mutation planner ${binding.operationId} has no exact durable ingress authority`,
      );
    }
    this.registerValidatedMutationPlanner(binding, planner);
  }

  drainVerifiedCleanup(
    authorityToken: object,
    goalId: string,
    planner: MutationPlanner,
    operationId: string,
  ): MutationOutcome[] {
    this.assertCleanupAuthorityToken(authorityToken);
    return this.drainGoalInternal(goalId, planner, operationId, {
      goalId,
      operationId,
    });
  }

  drainGoal(
    goalId: string,
    planner?: MutationPlanner | MutationPlannerResolver,
    onlyOperationId?: string,
  ): MutationOutcome[] {
    return this.drainGoalInternal(goalId, planner, onlyOperationId, null);
  }

  private drainGoalInternal(
    goalId: string,
    planner: MutationPlanner | MutationPlannerResolver | undefined,
    onlyOperationId: string | undefined,
    cleanupScope: Readonly<{ goalId: string; operationId: string }> | null,
  ): MutationOutcome[] {
    if (cleanupScope !== null && cleanupScope.goalId !== goalId) {
      throw new MutationCoordinatorError(
        'invalid_operation',
        'cleanup authority scope does not match the drained Goal',
      );
    }
    if (planner !== undefined && onlyOperationId === undefined && typeof planner === 'function') {
      throw new MutationCoordinatorError(
        'invalid_operation',
        'Untargeted mutation planners are forbidden; use an explicit operation-aware planner resolver',
      );
    }
    return this.withGoalLock(goalId, () => {
      if (this.recoverGoalLocked(goalId)) return [];
      let goal = readGoalRecord(this.options.paths, goalId);
      if (!goal) return this.drainAbsentGoalCreationLocked(goalId, onlyOperationId);
      const batch = this.withIngressLock(() => {
        this.recoverIngressHolesLocked();
        const state = this.readIngressState();
        return {
          highWatermark: state.highWatermark,
          entries: this.readIngressEntries(),
        };
      });
      this.crash('batch_cutoff_captured');

      const outcomes: MutationOutcome[] = [];
      const pending = batch.entries
        .filter(
          (entry) =>
            entry.intent.goalId === goalId &&
            toBigInt(entry.intent.ingressSeq) <= toBigInt(batch.highWatermark),
        )
        .filter(
          (entry) => cleanupScope === null || entry.intent.operationId === cleanupScope.operationId,
        )
        .filter((entry) => this.readJournal(goalId, entry.intent.operationId) === null)
        .sort((left, right) =>
          toBigInt(left.intent.ingressSeq) < toBigInt(right.intent.ingressSeq) ? -1 : 1,
        );

      const currentCandidates: Array<{ entry: IngressEntry; actor: ActorContext }> = [];
      for (const entry of pending) {
        if (entry.intent.allowedOperation === 'create_goal') {
          outcomes.push(this.reject(entry, 'goal_already_exists', goal.revision, false));
          continue;
        }
        if (entry.intent.expectedGoalRevision !== goal.revision) {
          if (entry.intent.expectedGoalRevision < goal.revision) {
            outcomes.push(this.reject(entry, 'revision_conflict', goal.revision, true));
          }
          continue;
        }
        try {
          const expectedPrincipalId =
            entry.intent.actorContext.actorKind === 'coordinator'
              ? (goal.coordinatorBinding.coordinatorAgentId ?? undefined)
              : undefined;
          const verified = this.options.actorAuthority.verify(
            entry.intent.actorContext,
            actorVerificationScope({
              goalId,
              allowedOperation: entry.intent.allowedOperation,
              operationId: entry.intent.operationId,
              currentBindingGeneration: this.bindingGeneration(goal, entry.intent.actorContext),
              requestHash: entry.requestHash,
              expectedPrincipalId,
              allowOperationReplay: true,
            }),
          );
          if (verified.attestationDigest !== entry.actorReceiptDigest) {
            throw new MutationCoordinatorError(
              'ingress_corrupt',
              'Durable ingress authentication receipt does not match the exact ActorContext',
            );
          }
          if (
            verified.context.actorKind === 'coordinator' &&
            verified.context.principalId !== goal.coordinatorBinding.coordinatorAgentId
          ) {
            throw new ActorContextError(
              'actor_scope_mismatch',
              'Coordinator is not the active Goal binding',
            );
          }
          this.options.authorize?.(goal, verified.context, entry.intent);
          currentCandidates.push({ entry, actor: verified.context });
        } catch (error) {
          if (error instanceof ActorContextError && TERMINAL_ACTOR_DENIALS.has(error.code)) {
            outcomes.push(this.reject(entry, error.code, goal.revision, false));
            continue;
          }
          if (error instanceof MutationPolicyDenial) {
            outcomes.push(this.reject(entry, error.code, goal.revision, false));
            continue;
          }
          throw error;
        }
      }
      if (planner !== undefined) {
        if (onlyOperationId !== undefined) {
          if (typeof planner !== 'function') {
            throw new MutationCoordinatorError(
              'invalid_operation',
              'A targeted drain requires the exact operation planner function',
            );
          }
          const selected = currentCandidates.find(
            (candidate) => candidate.entry.intent.operationId === onlyOperationId,
          );
          if (selected !== undefined) {
            this.registerValidatedMutationPlanner(
              {
                goalId,
                operationId: selected.entry.intent.operationId,
                requestHash: selected.entry.requestHash,
              },
              planner,
            );
          }
        } else {
          if (typeof planner === 'function' || typeof planner.plannerFor !== 'function') {
            throw new MutationCoordinatorError(
              'invalid_operation',
              'A bulk drain requires an explicit operation-aware planner resolver',
            );
          }
          for (const candidate of currentCandidates) {
            const binding = {
              goalId,
              operationId: candidate.entry.intent.operationId,
              requestHash: candidate.entry.requestHash,
            };
            const selectedPlanner = planner.plannerFor(Object.freeze(binding));
            if (selectedPlanner !== null && typeof selectedPlanner !== 'function') {
              throw new MutationCoordinatorError(
                'invalid_operation',
                'An operation-aware planner resolver returned invalid authority',
              );
            }
            if (selectedPlanner !== null) {
              this.registerValidatedMutationPlanner(binding, selectedPlanner);
            }
          }
        }
      }

      while (currentCandidates.length > 0) {
        currentCandidates.sort((left, right) => {
          const rankDifference =
            this.priority(left.actor, left.entry.intent) -
            this.priority(right.actor, right.entry.intent);
          if (rankDifference !== 0) return rankDifference;
          return toBigInt(left.entry.intent.ingressSeq) < toBigInt(right.entry.intent.ingressSeq)
            ? -1
            : 1;
        });
        const selected = currentCandidates.shift() as { entry: IngressEntry; actor: ActorContext };

        if (
          selected.actor.actorKind === 'administrator' &&
          selected.entry.intent.allowedOperation !== 'approve_completion'
        ) {
          for (let index = currentCandidates.length - 1; index >= 0; index -= 1) {
            const candidate = currentCandidates[index];
            if (candidate.entry.intent.allowedOperation === 'approve_completion') continue;
            if (candidate.actor.actorKind === 'administrator') continue;
            if (!isObservationOperation(candidate.entry.intent.allowedOperation)) {
              outcomes.push(
                this.reject(candidate.entry, 'superseded_by_administrator', goal.revision, true),
              );
              currentCandidates.splice(index, 1);
            }
          }
        }

        const selectedPlanner = this.#operationPlanners.get(
          this.plannerBindingKey({
            goalId,
            operationId: selected.entry.intent.operationId,
            requestHash: selected.entry.requestHash,
          }),
        )?.planner;
        if (selectedPlanner === undefined) break;
        if (
          selected.entry.intent.allowedOperation === 'complete_cleanup' &&
          (cleanupScope === null ||
            cleanupScope.goalId !== selected.entry.intent.goalId ||
            cleanupScope.operationId !== selected.entry.intent.operationId)
        ) {
          throw new MutationCoordinatorError(
            'invalid_operation',
            'complete_cleanup planner authority is unavailable',
          );
        }
        let plan: MutationPlan;
        try {
          plan = selectedPlanner(goal, selected.entry.intent, selected.actor);
          this.validatePlan(goal, plan, selected.entry.intent, selected.actor);
        } catch (error) {
          if (error instanceof MutationPolicyDenial || error instanceof TaskDagMutationDenied) {
            outcomes.push(this.reject(selected.entry, error.code, goal.revision, false));
            continue;
          }
          throw error;
        }

        const childPaths = this.resolvedChildWrites(plan, goal.goalId).map(
          (child) => child.filePath,
        );
        const preparedGoal = goal;
        this.withChildTransactionLocks(childPaths, (lease) => {
          const journal = this.prepare(selected.entry, preparedGoal, plan, lease);
          this.commitPrepared(journal, true, lease);
        });
        const committed = this.readJournal(goalId, selected.entry.intent.operationId);
        if (!committed || committed.state !== 'committed') {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Committed journal is missing after Goal commit',
          );
        }
        const committedOutcome = terminalOutcome(committed, false) as MutationOutcome;
        outcomes.push(committedOutcome);
        this.#operationPlanners.delete(
          this.plannerBindingKey({
            goalId,
            operationId: selected.entry.intent.operationId,
            requestHash: selected.entry.requestHash,
          }),
        );
        goal = committed.plannedGoal;
        for (const candidate of currentCandidates) {
          outcomes.push(this.reject(candidate.entry, 'revision_conflict', goal.revision, true));
        }
        currentCandidates.length = 0;
      }
      const ordered = outcomes.sort((left, right) =>
        toBigInt(left.ingressSeq) < toBigInt(right.ingressSeq) ? -1 : 1,
      );
      return onlyOperationId === undefined
        ? ordered
        : ordered.filter((outcome) => outcome.operationId === onlyOperationId);
    });
  }
  private drainAbsentGoalCreationLocked(
    goalId: string,
    onlyOperationId?: string,
  ): MutationOutcome[] {
    const batch = this.withIngressLock(() => {
      this.recoverIngressHolesLocked();
      const state = this.readIngressState();
      return {
        highWatermark: state.highWatermark,
        entries: this.readIngressEntries(),
      };
    });
    this.crash('batch_cutoff_captured');
    const pending = batch.entries
      .filter(
        (entry) =>
          entry.intent.goalId === goalId &&
          entry.intent.allowedOperation === 'create_goal' &&
          toBigInt(entry.intent.ingressSeq) <= toBigInt(batch.highWatermark) &&
          this.readJournal(goalId, entry.intent.operationId) === null,
      )
      .filter(
        (entry) => onlyOperationId === undefined || entry.intent.operationId === onlyOperationId,
      )
      .sort((left, right) =>
        toBigInt(left.intent.ingressSeq) < toBigInt(right.intent.ingressSeq) ? -1 : 1,
      );
    if (pending.length === 0) {
      if (onlyOperationId !== undefined) return [];
      throw new MutationCoordinatorError('goal_not_found', `Goal ${goalId} does not exist`);
    }
    if (pending.length !== 1) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Goal ${goalId} has ambiguous concurrent create_goal ingress`,
      );
    }

    const entry = pending[0] as IngressEntry;
    let planned: GoalRecord;
    let actor: ActorContext;
    try {
      const verified = this.options.actorAuthority.verify(entry.intent.actorContext, {
        goalId,
        allowedOperation: 'create_goal',
        operationId: entry.intent.operationId,
        currentBindingGeneration: entry.intent.actorContext.bindingGeneration,
        requestHash: entry.requestHash,
        allowOperationReplay: true,
      });
      actor = verified.context;
      if (
        verified.attestationDigest !== entry.actorReceiptDigest ||
        hashJson(actor) !== hashJson(entry.intent.actorContext)
      ) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          'Authenticated creation actor differs from durable ingress',
        );
      }
      planned = stampGoalRecordInitialState(
        entry.intent.payload,
        mutationOperationReference(entry.intent, actor),
        'mutation.payload',
      );
      this.options.authorize?.(planned, actor, entry.intent);
    } catch (error) {
      if (error instanceof ActorContextError && TERMINAL_ACTOR_DENIALS.has(error.code)) {
        return [this.reject(entry, error.code, 0, false)];
      }
      if (error instanceof MutationPolicyDenial) {
        return [this.reject(entry, error.code, 0, false)];
      }
      throw error;
    }
    if (planned.goalId !== goalId) {
      throw new MutationCoordinatorError(
        'planned_goal_invalid',
        'create_goal payload does not exactly identify the absent Goal',
      );
    }

    this.withChildTransactionLocks([], (lease) => {
      const journal = this.prepareCreation(entry, planned, lease);
      this.commitPrepared(journal, true, lease);
    });
    const committed = this.readJournal(goalId, entry.intent.operationId);
    if (committed?.state !== 'committed') {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Committed Goal creation journal is missing after Goal commit',
      );
    }
    return [terminalOutcome(committed, false) as MutationOutcome];
  }

  getOutcome(goalId: string, operationId: string): MutationOutcome | null {
    return this.withGoalLock(goalId, () => {
      this.recoverGoalLocked(goalId);
      const journal = this.readJournal(goalId, operationId);
      return journal ? terminalOutcome(journal, true) : null;
    });
  }
  getCommittedReceipt(
    goalId: string,
    operationId: string,
  ): MutationCommittedOperationReceipt | null {
    return this.withGoalLock(goalId, () => {
      this.recoverGoalLocked(goalId);
      const journal = this.readJournal(goalId, operationId);
      if (journal?.state !== 'committed') return null;
      if (
        journal.sequencerCommitProof === null ||
        journal.deliveryProof === null ||
        journal.replayedAt === null
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Committed operation ${operationId} lacks its durable sequencer or delivery proof`,
        );
      }
      const ingress = this.withIngressLock(() => {
        this.recoverIngressHolesLocked();
        return this.readIngressEntries().find(
          (candidate) =>
            candidate.intent.operationId === operationId &&
            candidate.intent.goalId === goalId &&
            candidate.intent.ingressSeq === journal.ingressSeq,
        );
      });
      const indexEntry = this.readJournalIndex(goalId).entries.find(
        (candidate) => candidate.operationId === operationId,
      );
      if (
        ingress === undefined ||
        ingress.requestHash !== journal.requestHash ||
        ingress.actorReceiptDigest !== journal.actorReceiptDigest ||
        hashJson(ingress.intent.actorContext) !== hashJson(journal.actorContext) ||
        hashJson(mutationOperationReference(ingress.intent, ingress.intent.actorContext)) !==
          hashJson(journal.operationReference) ||
        indexEntry?.publicationState !== 'materialized' ||
        indexEntry.journalState !== 'committed' ||
        indexEntry.journalHash === null
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Committed operation ${operationId} lacks its exact authenticated durable receipt`,
        );
      }
      return deepFreeze({
        schemaVersion: 1,
        kind: 'mutation_committed_operation_receipt',
        operationId: journal.operationId,
        goalId: journal.goalId,
        ingressSeq: journal.ingressSeq,
        requestHash: journal.requestHash,
        intent: ingress.intent,
        actorReceiptDigest: journal.actorReceiptDigest,
        operationReference: journal.operationReference,
        authorityGeneration: journal.authorityGeneration,
        committedRevision: journal.plannedRevision,
        plannedGoalHash: journal.plannedGoalHash,
        result: journal.result,
        event: journal.event,
        sequencerCommitProof: journal.sequencerCommitProof,
        deliveryProof: journal.deliveryProof,
        committedAt: journal.committedAt,
        replayedAt: journal.replayedAt,
        journalHash: indexEntry.journalHash,
      });
    });
  }

  recoverGoal(goalId: string): void {
    this.withGoalLock(goalId, () => this.recoverGoalLocked(goalId));
  }

  recoverGoalWithPostcondition(
    authorityToken: object,
    goalId: string,
    verifyPostcondition: (binding: PreparedCleanupRecoveryBinding) => boolean,
  ): void {
    this.assertCleanupAuthorityToken(authorityToken);
    this.withGoalLock(goalId, () =>
      this.recoverGoalLocked(goalId, {
        verifyPostcondition,
      }),
    );
  }
  /** Authenticate live recovery separately from replayable historical completion approval. */
  verifyCleanupRecoveryAuthority(
    authorityToken: object,
    input: Readonly<{ worktreeId: string; canonicalHash: string; operationId: string }>,
    actor: ActorContext,
  ): boolean {
    this.assertCleanupAuthorityToken(authorityToken);
    const record = readWorktreeRecord(this.options.paths, input.worktreeId);
    const attempt = record?.cleanupAttempts?.at(-1);
    if (record === null || attempt?.claimHash == null
      || hash(`${JSON.stringify(record, null, 2)}\n`) !== input.canonicalHash
      || !['effect_claimed', 'cleaned', 'blocked'].includes(attempt.status)) {
      throw new MutationCoordinatorError('invalid_operation', 'Recovery requires the exact immutable cleanup claim');
    }
    return this.withGoalLock(record.ownership.goalId, () => {
      const liveRecord = readWorktreeRecord(this.options.paths, input.worktreeId);
      if (liveRecord === null || hash(`${JSON.stringify(liveRecord, null, 2)}\n`) !== input.canonicalHash) {
        throw new MutationCoordinatorError('invalid_operation', 'Cleanup recovery claim changed before authentication');
      }
      const goal = readGoalRecord(this.options.paths, record.ownership.goalId);
      if (goal?.coordinatorBinding.coordinatorAgentId == null || actor.actorKind !== 'coordinator') {
        throw new MutationCoordinatorError('invalid_operation', 'Recovery requires a current Coordinator');
      }
      this.options.actorAuthority.verify(actor, {
        goalId: goal.goalId,
        operationId: input.operationId,
        allowedOperation: 'complete_cleanup',
        expectedPrincipalId: goal.coordinatorBinding.coordinatorAgentId,
        currentBindingGeneration: goal.coordinatorBinding.bindingGeneration,
        requestHash: hashJson(input),
      });
      this.validateCleanupTaskApproval(goal, liveRecord);
      return attempt.authorization.actor.principalId !== goal.coordinatorBinding.coordinatorAgentId
        || attempt.authorization.actor.bindingGeneration !== goal.coordinatorBinding.bindingGeneration;
    });
  }

  /** Completion is historical authority; a new Coordinator does not invalidate it. */
  assertWorktreeCompletionApproved(worktreeId: string): void {
    const record = readWorktreeRecord(this.options.paths, worktreeId);
    if (record === null) throw new MutationPolicyDenial('cleanup_approval_required', 'Cleanup worktree is missing');
    this.withGoalLock(record.ownership.goalId, () => {
      const goal = readGoalRecord(this.options.paths, record.ownership.goalId);
      this.validateCleanupTaskApproval(goal, record);
    });
  }

  private validateCleanupTaskApproval(goal: Readonly<GoalRecord> | null, record: WorktreeRecord): void {
    const deny = (): never => {
      throw new MutationPolicyDenial('cleanup_approval_required',
        'Cleanup requires the owned Task to be completed with matching persisted Coordinator completion approval and plan evidence');
    };
    const member = goal?.taskMemberships.find((candidate) => candidate.taskId === record.ownership.taskId);
    if (goal === null || goal.goalId !== record.ownership.goalId || member?.lifecycle !== 'completed'
      || member.executionPlan === undefined) return deny();
    const approval = goal.approvals.find((candidate) => candidate.taskId === member.taskId
      && candidate.executionPlanHash === member.executionPlan!.executionPlanHash
      && candidate.executionPlanVersion === member.executionPlan!.executionPlanVersion);
    if (approval?.approvedBy?.actor.actorKind !== 'coordinator' || approval.goalRevision >= goal.revision) return deny();
    // Read the authenticated, indexed journal, not caller-supplied approval-shaped bytes.
    // Do not re-verify the old actor against today's binding or expiration time.
    const journal = this.readJournal(goal.goalId, approval.approvalOperationId);
    if (journal?.state !== 'committed') return deny();
    const proof = journal.completionProof;
    if (proof === null
      || !['approve_completion', 'adopt_legacy_task'].includes(journal.operationReference.allowedOperation)
      || journal.baseRevision !== approval.goalRevision
      || hashJson(journal.operationReference) !== hashJson(approval.approvedBy)
      || !journal.plannedGoal.approvals.some((persisted) => hashJson(persisted) === hashJson(approval))
      || proof.taskId !== member.taskId || proof.operationId !== approval.approvalOperationId
      || proof.verificationHash !== approval.verificationHash
      || proof.executionPlanHash !== approval.executionPlanHash
      || proof.executionPlanVersion !== approval.executionPlanVersion
      || proof.decisionSnapshot.snapshotHash !== approval.decisionSnapshotHash
      || !journal.plannedGoal.taskMemberships.some((persisted) => persisted.taskId === member.taskId
        && persisted.lifecycle === 'completed' && hashJson(persisted.executionPlan) === hashJson(member.executionPlan)
        && hashJson(persisted.requiredUnitIds) === hashJson(member.requiredUnitIds))) return deny();
    const task = readTaskExecutionPlan(this.options.paths, goal.goalId, member.taskId);
    if (task === null || canonicalExecutionPlanHash(task, member.requiredUnitIds) !== approval.executionPlanHash
      || hashJson(task) !== proof.decisionSnapshot.taskHash) return deny();
    this.validateCompletionDecisionSnapshot(proof.decisionSnapshot);
    if (journal.operationReference.allowedOperation === 'approve_completion') {
      const proposal = this.readJournal(goal.goalId, approval.proposalOperationId);
      if (proposal?.state !== 'committed') return deny();
      const result = proposal.result;
      if (proposal.operationReference.allowedOperation !== 'propose_completion'
        || proposal.plannedRevision > journal.baseRevision || result === null || typeof result !== 'object' || Array.isArray(result)
        || result?.taskId !== member.taskId || result.verificationHash !== approval.verificationHash
        || result.executionPlanHash !== approval.executionPlanHash || result.executionPlanVersion !== approval.executionPlanVersion) return deny();
    }
  }

  private validateWorktreeCleanupApproval(goal: Readonly<GoalRecord> | null, record: WorktreeRecord): void {
    // Unused partial preparation may report a block without any cleanup authorization.
    if (record.cleanupAuthorizedBy !== null || (record.cleanupAttempts?.length ?? 0) > 0
      || ['cleanup_pending', 'cleaned'].includes(record.lifecycle)) this.validateCleanupTaskApproval(goal, record);
  }

  acceptsCleanupAuthorityToken(authorityToken: object): boolean {
    return this.#cleanupAuthorityToken !== null && authorityToken === this.#cleanupAuthorityToken;
  }

  private assertCleanupAuthorityToken(authorityToken: object): void {
    if (this.#cleanupAuthorityToken === null || authorityToken !== this.#cleanupAuthorityToken) {
      throw new MutationCoordinatorError(
        'invalid_operation',
        'Worktree cleanup authority token is missing or foreign',
      );
    }
  }

  private validateRequest(value: MutationRequest): MutationRequest {
    if (!UUID_PATTERN.test(value.operationId)) {
      throw new MutationCoordinatorError(
        'invalid_operation',
        'operationId must be an immutable UUID',
      );
    }
    if (typeof value.goalId !== 'string' || value.goalId.length === 0) {
      throw new MutationCoordinatorError('invalid_operation', 'goalId must be non-empty');
    }
    if (!CONTROL_PLANE_OPERATIONS.includes(value.allowedOperation)) {
      throw new MutationCoordinatorError('invalid_operation', 'allowedOperation is not recognized');
    }
    if (!Number.isSafeInteger(value.expectedGoalRevision) || value.expectedGoalRevision < 0) {
      throw new MutationCoordinatorError(
        'invalid_operation',
        'expectedGoalRevision must be a non-negative safe integer',
      );
    }
    return {
      operationId: value.operationId,
      goalId: value.goalId,
      allowedOperation: value.allowedOperation,
      expectedGoalRevision: value.expectedGoalRevision,
      payload: expectJsonValue(value.payload, 'mutation.payload'),
    };
  }

  private parseCanonicalChildContent(
    store: CanonicalChildStore,
    content: string,
    goalId: string,
  ): DispatchAttemptRecord | RepositoryRecord | WorktreeRecord | CanonicalTaskPlanRecord | GoalControlRecord {
    let value: unknown;
    try {
      value = JSON.parse(content) as unknown;
    } catch (error) {
      throw new MutationCoordinatorError(
        'unsafe_child_write',
        `Canonical child content is not valid JSON: ${String(error)}`,
      );
    }
    try {
      if (store === 'goal_control') {
        const record = validateGoalControlRecord(value);
        if (record.goalId !== goalId) {
          throw new MutationCoordinatorError('unsafe_child_write', 'Control snapshot belongs to another Goal');
        }
        return record;
      }
      if (store === 'task_plan') {
        const record = validateCanonicalTaskPlanRecord(value);
        if (record.goalId !== goalId) {
          throw new MutationCoordinatorError(
            'unsafe_child_write',
            'Task plan is not owned by the mutated Goal',
          );
        }
        return record;
      }
      if (store === 'dispatch_attempt') {
        const record = validateDispatchAttemptRecord(value);
        if (record.goalId !== goalId || record.fence.issuedBy.goalId !== goalId) {
          throw new MutationCoordinatorError(
            'unsafe_child_write',
            'Dispatch-attempt child is not owned and fenced by the mutated Goal',
          );
        }
        return record;
      }
      if (store === 'worktree') {
        const record = validateWorktreeRecord(value);
        if (record.ownership.goalId !== goalId) {
          throw new MutationCoordinatorError(
            'unsafe_child_write',
            'Worktree child is not owned by the mutated Goal',
          );
        }
        return record;
      }
      return validateRepositoryRecord(value);
    } catch (error) {
      if (error instanceof MutationCoordinatorError) throw error;
      throw new MutationCoordinatorError(
        'unsafe_child_write',
        `Canonical child content is invalid: ${String(error)}`,
      );
    }
  }
  private repositoryContentDescendsFrom(baseContent: string, candidateContent: string): boolean {
    if (baseContent === candidateContent) return true;
    try {
      const base = validateRepositoryRecord(JSON.parse(baseContent) as unknown);
      const candidate = validateRepositoryRecord(JSON.parse(candidateContent) as unknown);
      validateRepositoryRecordTransition(base, candidate, `repository.${candidate.repositoryId}`);
      return candidate.bindings.length > base.bindings.length;
    } catch {
      return false;
    }
  }

  private canonicalChildRecordPath(
    store: CanonicalChildStore,
    record: DispatchAttemptRecord | RepositoryRecord | WorktreeRecord | CanonicalTaskPlanRecord | GoalControlRecord,
  ): string {
    if (store === 'goal_control') {
      const control = record as GoalControlRecord;
      return resolveGoalControlPath(this.options.paths, control.goalId, control.version);
    }
    if (store === 'task_plan') {
      const plan = record as CanonicalTaskPlanRecord;
      return resolveTaskPlanPath(
        this.options.paths,
        plan.goalId,
        plan.taskId,
        plan.executionPlanVersion,
      );
    }
    if (store === 'dispatch_attempt') {
      const attempt = record as DispatchAttemptRecord;
      return resolveDispatchAttemptPath(
        this.options.paths,
        attempt.dispatchId,
        attempt.dispatchGeneration,
      );
    }
    if (store === 'worktree') {
      return resolveWorktreePath(this.options.paths, (record as WorktreeRecord).worktreeId);
    }
    return resolveRepositoryPath(this.options.paths, (record as RepositoryRecord).repositoryId);
  }

  private resolveCanonicalChildWrite(write: AtomicChildWrite, goalId: string): ResolvedChildWrite {
    if (
      write === null ||
      typeof write !== 'object' ||
      Array.isArray(write) ||
      Object.keys(write as Record<string, unknown>)
        .sort()
        .join('\u0000') !== ['content', 'expected', 'goalId', 'target'].sort().join('\u0000') ||
      write.goalId !== goalId ||
      typeof write.content !== 'string' ||
      write.target === null ||
      typeof write.target !== 'object' ||
      Array.isArray(write.target) ||
      Object.keys(write.target as Record<string, unknown>)
        .sort()
        .join('\u0000') !== ['relativePath', 'store'].sort().join('\u0000') ||
      !['dispatch_attempt', 'repository', 'worktree', 'task_plan', 'goal_control'].includes(write.target.store) ||
      typeof write.target.relativePath !== 'string'
    ) {
      throw new MutationCoordinatorError(
        'unsafe_child_write',
        'Canonical child write must be exactly bound to the mutated Goal and a supported target',
      );
    }
    const relativePath = write.target.relativePath;
    if (
      relativePath.length === 0 ||
      relativePath !== relativePath.normalize('NFC') ||
      path.isAbsolute(relativePath) ||
      /^[A-Za-z]:[\\/]/.test(relativePath) ||
      relativePath.includes('/') ||
      relativePath.includes('\\') ||
      relativePath === '.' ||
      relativePath === '..'
    ) {
      throw new MutationCoordinatorError(
        'unsafe_child_write',
        'Canonical child relativePath is not canonical',
      );
    }
    if (
      write.expected === null ||
      typeof write.expected !== 'object' ||
      Array.isArray(write.expected) ||
      (write.expected.state !== 'absent' && write.expected.state !== 'present') ||
      (write.expected.state === 'absent' &&
        Object.keys(write.expected as Record<string, unknown>)
          .sort()
          .join('\u0000') !== 'state') ||
      (write.expected.state === 'present' &&
        (Object.keys(write.expected as Record<string, unknown>)
          .sort()
          .join('\u0000') !== ['sha256', 'state'].sort().join('\u0000') ||
          typeof write.expected.sha256 !== 'string' ||
          !HASH_PATTERN.test(write.expected.sha256)))
    ) {
      throw new MutationCoordinatorError(
        'unsafe_child_write',
        'Canonical child write has an invalid expected prior state',
      );
    }

    const record = this.parseCanonicalChildContent(write.target.store, write.content, goalId);
    if (write.target.store === 'repository' && write.expected.state === 'absent') {
      const repository = record as RepositoryRecord;
      if (
        repository.bindings.length === 0 ||
        repository.bindings.some((binding) => binding.goalId !== goalId)
      ) {
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          'Repository creation bindings must belong to the mutated Goal',
        );
      }
    }
    const filePath = this.canonicalChildRecordPath(write.target.store, record);
    if (relativePath !== path.basename(filePath)) {
      throw new MutationCoordinatorError(
        'unsafe_child_write',
        'Canonical child identity does not match its exact canonical relative path',
      );
    }
    this.validateChildPath(filePath);
    return {
      store: write.target.store,
      relativePath,
      filePath: path.resolve(filePath),
      content: write.content,
      expectedHash: write.expected.state === 'absent' ? null : write.expected.sha256,
    };
  }

  private resolvedChildWrites(plan: MutationPlan, goalId: string): ResolvedChildWrite[] {
    const children = (plan.childWrites ?? []).map((child) =>
      this.resolveCanonicalChildWrite(child, goalId),
    );
    const keys = children.map((child) => this.childTargetKey(child.store, child.relativePath));
    if (new Set(keys).size !== keys.length) {
      throw new MutationCoordinatorError(
        'unsafe_child_write',
        'Mutation plan contains duplicate child targets',
      );
    }
    return children;
  }
  private validateWorktreeRepositoryTopology(
    children: readonly Pick<ResolvedChildWrite, 'store' | 'content'>[],
    goalId: string,
  ): void {
    const repositories = new Map(
      listRepositoryRecords(this.options.paths).map(
        (repository) => [repository.repositoryId, repository] as const,
      ),
    );
    for (const child of children) {
      if (child.store !== 'repository') continue;
      const repository = this.parseCanonicalChildContent(
        child.store,
        child.content,
        goalId,
      ) as RepositoryRecord;
      repositories.set(repository.repositoryId, repository);
    }
    for (const child of children) {
      if (child.store !== 'worktree') continue;
      const worktree = this.parseCanonicalChildContent(
        child.store,
        child.content,
        goalId,
      ) as WorktreeRecord;
      const repository = repositories.get(worktree.ownership.repositoryId);
      const binding = repository?.bindings.find(
        (candidate) =>
          candidate.goalId === worktree.ownership.goalId &&
          candidate.taskId === worktree.ownership.taskId &&
          candidate.baseSha === worktree.ownership.baseSha,
      );
      if (repository === undefined || binding === undefined) {
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          'Every worktree child requires its exact post-plan repository Goal/Task/base binding',
        );
      }
    }
  }

  private validateChildOperationPolicy(
    children: readonly ResolvedChildWrite[],
    operation: ControlPlaneOperation,
  ): void {
    const allowedByStore: Record<CanonicalChildStore, readonly ControlPlaneOperation[]> = {
      goal_control: ['update_goal', 'resolve_gate', 'pause', 'resume', 'reassign_runtime'],
      task_plan: ['add_task', 'update_goal', 'reassign_runtime'],
      dispatch_attempt: [
        'create_dispatch',
        'record_heartbeat',
        'record_terminal_result',
        'invalidate_dispatch',
        'reassign_runtime',
      ],
      repository: ['prepare_worktree', 'record_worktree', 'create_dispatch'],
      worktree: [
        'prepare_worktree',
        'record_worktree',
        'record_cleanup_blocked',
        'authorize_cleanup',
        'complete_cleanup',
      ],
    };
    for (const child of children) {
      if (!allowedByStore[child.store].includes(operation)) {
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          `${operation} cannot publish ${child.store} children`,
        );
      }
    }
  }

  private validateDispatchOperationTransition(
    operation: ControlPlaneOperation,
    current: DispatchAttemptRecord | null,
    next: DispatchAttemptRecord,
    location: string,
  ): void {
    if (current === null) {
      if (operation !== 'create_dispatch' && operation !== 'reassign_runtime') {
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          `${operation} cannot create a dispatch attempt`,
        );
      }
      validateDispatchAttemptInitialState(next, location);
      return;
    }
    validateDispatchAttemptTransition(current, next, location);
    const valid =
      (operation === 'record_heartbeat' &&
        (current.status === 'queued' || current.status === 'running') &&
        next.status === 'running') ||
      (operation === 'record_terminal_result' &&
        current.status === 'running' &&
        ['success', 'failed', 'timed_out', 'cancelled'].includes(next.status)) ||
      (operation === 'invalidate_dispatch' &&
        (current.status === 'queued' || current.status === 'running') &&
        next.status === 'invalidated');
    if (!valid) {
      throw new MutationCoordinatorError(
        'unsafe_child_write',
        `${operation} cannot transition dispatch status from ${current.status} to ${next.status}`,
      );
    }
  }

  private validateWorktreeOperationTransition(
    intent: Readonly<DurableMutationIntent>,
    actor: Readonly<ActorContext>,
    goal: Readonly<GoalRecord>,
    current: WorktreeRecord | null,
    next: WorktreeRecord,
    currentContentHash: string | null,
    nextContent: string,
    location: string,
  ): void {
    if (current === null) {
      if (
        intent.allowedOperation !== 'prepare_worktree' &&
        intent.allowedOperation !== 'record_worktree'
      ) {
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          `${intent.allowedOperation} cannot create a worktree`,
        );
      }
      validateWorktreeInitialState(next, location);
      return;
    }

    const currentAttempt = current.cleanupAttempts?.at(-1);
    const nextAttempt = next.cleanupAttempts?.at(-1);
    const operation = intent.allowedOperation;
    const currentCoordinator =
      actor.actorKind === 'coordinator' &&
      goal.coordinatorBinding.coordinatorAgentId !== null &&
      actor.principalId === goal.coordinatorBinding.coordinatorAgentId &&
      actor.bindingGeneration === goal.coordinatorBinding.bindingGeneration;
    if (currentAttempt?.status === 'effect_claimed' && operation !== 'complete_cleanup') {
      throw new MutationCoordinatorError(
        'unsafe_child_write',
        'An active cleanup effect claim is immutable outside dedicated completion',
      );
    }

    if (operation === 'complete_cleanup') {
      const claim = currentAttempt;
      const payload =
        intent.payload !== null &&
        typeof intent.payload === 'object' &&
        !Array.isArray(intent.payload)
          ? (intent.payload as Record<string, JsonValue>)
          : {};
      if (
        !currentCoordinator ||
        claim?.status !== 'effect_claimed' ||
        claim.authorization.goalId !== goal.goalId ||
        claim.authorization.allowedOperation !== 'authorize_cleanup' ||
        payload.kind !== 'worktree_cleanup_completed' ||
        payload.logicalOperationId !== claim.authorization.operationId ||
        payload.expectedCanonicalHash !== currentContentHash ||
        payload.attemptGeneration !== claim.attemptGeneration ||
        payload.effectGeneration !== claim.effectGeneration ||
        payload.requestFingerprint !== claim.requestFingerprint ||
        payload.claimHash !== claim.claimHash ||
        claim.claimHash === null ||
        claim.effectIdentity === null ||
        payload.physicalReceipt === null ||
        typeof payload.physicalReceipt !== 'object' ||
        Array.isArray(payload.physicalReceipt) ||
        payload.physicalReceiptSha256 !== hashJson(payload.physicalReceipt) ||
        nextAttempt?.effectReceipt === null ||
        hashJson(nextAttempt?.effectReceipt) !== hashJson(payload.physicalReceipt) ||
        typeof payload.observedContent !== 'string' ||
        payload.observedContent !== nextContent ||
        payload.observedSha256 !== hash(nextContent)
      ) {
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          'Cleanup completion must prove the exact active claim and immutable terminal child bytes',
        );
      }
      validateWorktreeCleanupCompletionTransition(current, next, location);
      return;
    }

    validateWorktreeRecordTransition(current, next, location);
    if (operation === 'authorize_cleanup') {
      if (!currentCoordinator) {
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          'Cleanup authorization and effect claims require the current Coordinator',
        );
      }
      if (currentAttempt?.status === 'pending' && nextAttempt?.status === 'effect_claimed') {
        const payload =
          intent.payload !== null &&
          typeof intent.payload === 'object' &&
          !Array.isArray(intent.payload)
            ? (intent.payload as Record<string, JsonValue>)
            : {};
        if (
          payload.kind !== 'worktree_cleanup_effect_claim' ||
          payload.logicalOperationId !== currentAttempt.authorization.operationId ||
          payload.expectedCanonicalHash !== currentContentHash ||
          payload.attemptGeneration !== currentAttempt.attemptGeneration ||
          payload.effectGeneration !== currentAttempt.effectGeneration ||
          payload.requestFingerprint !== currentAttempt.requestFingerprint ||
          payload.claimHash !== nextAttempt.claimHash ||
          typeof payload.claimHash !== 'string' ||
          payload.effectIdentity === null ||
          typeof payload.effectIdentity !== 'object' ||
          Array.isArray(payload.effectIdentity) ||
          hashJson(payload.effectIdentity) !== hashJson(nextAttempt.effectIdentity) ||
          payload.retainedRef !== nextAttempt.retainedRef ||
          payload.retainedTarget !== nextAttempt.retainedTarget ||
          payload.observedHead !== nextAttempt.observedHead ||
          payload.gitWorktreeId !== nextAttempt.gitWorktreeId ||
          nextAttempt.authorization.operationId !== currentAttempt.authorization.operationId ||
          nextAttempt.requestFingerprint !== currentAttempt.requestFingerprint ||
          nextAttempt.effectGeneration !== currentAttempt.effectGeneration ||
          nextAttempt.expectedCanonicalHash !== currentAttempt.expectedCanonicalHash
        ) {
          throw new MutationCoordinatorError(
            'unsafe_child_write',
            'Cleanup effect claim must exactly match its durable request and current Coordinator authority',
          );
        }
        return;
      }
      const pendingPayload =
        intent.payload !== null &&
        typeof intent.payload === 'object' &&
        !Array.isArray(intent.payload)
          ? (intent.payload as Record<string, JsonValue>)
          : {};
      if (
        next.lifecycle !== 'cleanup_pending' ||
        nextAttempt?.status !== 'pending' ||
        nextAttempt.authorization.operationId !== intent.operationId ||
        nextAttempt.authorization.actor.principalId !== actor.principalId ||
        nextAttempt.authorization.actor.bindingGeneration !== actor.bindingGeneration ||
        nextAttempt.expectedCanonicalHash !== currentContentHash ||
        nextAttempt.requestFingerprint !== pendingPayload.requestFingerprint ||
        nextAttempt.effectGeneration !== (currentAttempt?.effectGeneration ?? 0) + 1
      ) {
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          'Cleanup authorization must create the exact current-Coordinator pending attempt',
        );
      }
      return;
    }

    const valid =
      ((operation === 'prepare_worktree' || operation === 'record_worktree') &&
        !['cleanup_pending', 'cleanup_blocked'].includes(next.lifecycle)) ||
      (operation === 'record_cleanup_blocked' && next.lifecycle === 'cleanup_blocked');
    if (!valid) {
      throw new MutationCoordinatorError(
        'unsafe_child_write',
        `${operation} cannot transition worktree lifecycle from ${current.lifecycle} to ${next.lifecycle}`,
      );
    }
  }

  private validateGoalControlMutation(
    current: Readonly<GoalRecord>,
    planned: Readonly<GoalRecord>,
    children: readonly Pick<ResolvedChildWrite, 'store' | 'content' | 'expectedHash'>[],
    intent: Readonly<DurableMutationIntent>,
    actor: Readonly<ActorContext>,
  ): void {
    const writes = children.filter((child) => child.store === 'goal_control');
    const changed = hashJson(current.controlState ?? null) !== hashJson(planned.controlState ?? null);
    const deny = (message: string): never => {
      throw new MutationCoordinatorError('unsafe_child_write', message);
    };
    if (!changed) {
      if (writes.length !== 0) deny('A control child requires a new committed Goal pointer');
      return;
    }
    const child = writes[0];
    if (writes.length !== 1 || child === undefined || child.expectedHash !== null) {
      deny('A control pointer requires exactly one absent immutable child');
    }
    const next = this.parseCanonicalChildContent('goal_control', child.content, current.goalId) as GoalControlRecord;
    const reference = mutationOperationReference(intent, actor);
    if (hashJson(bindGoalControl(next)) !== hashJson(planned.controlState)
      || hashJson(next.changedBy) !== hashJson(reference)
      || child.content !== `${JSON.stringify(next, null, 2)}\n`
      || next.version !== (current.controlState?.version ?? 0) + 1) {
      deny('Control child, Goal pointer, version and authenticated operation must match exactly');
    }
    const previous = readGoalControl(this.options.paths, current.goalId);
    const pause = previous?.pause ?? { state: 'running', commandId: null };
    const gates = previous?.gates ?? [];
    const assignments = previous?.runtimeAssignments ?? [];
    const payload = intent.payload !== null && typeof intent.payload === 'object' && !Array.isArray(intent.payload)
      ? intent.payload : {};
    const equal = (left: unknown, right: unknown): boolean => hashJson(left) === hashJson(right);
    const samePause = equal(pause, next.pause);
    const sameGates = equal(gates, next.gates);
    const sameAssignments = equal(assignments, next.runtimeAssignments);
    const memberIds = new Set(planned.taskMemberships.map((member) => member.taskId));
    if (next.gates.some((gate) => !memberIds.has(gate.taskId))
      || next.runtimeAssignments.some((assignment) => !memberIds.has(assignment.taskId))) {
      deny('Control targets must belong to the mutated Goal');
    }
    if (payload.expectedVersion !== undefined && payload.expectedVersion !== (previous?.version ?? 0)) {
      deny('Control request targets a stale snapshot version');
    }
    switch (intent.allowedOperation) {
      case 'update_goal': {
        const added = next.gates.filter((gate) => !gates.some((prior) => prior.gateId === gate.gateId));
        if (!samePause || !sameAssignments || added.length !== 1
          || next.gates.length !== gates.length + 1
          || gates.some((gate, index) => !equal(gate, next.gates[index]))
          || added[0]?.gateId !== payload.gateId || added[0]?.taskId !== payload.taskId
          || added[0]?.state !== 'open' || added[0]?.resolution !== null || added[0]?.resolvedBy !== null
          || !equal(added[0]?.createdBy, reference)) {
          deny('update_goal may only append the requested open DecisionGate with exact provenance');
        }
        break;
      }
      case 'resolve_gate': {
        const target = gates.find((gate) => gate.gateId === payload.gateId && gate.taskId === payload.taskId);
        if (!samePause || !sameAssignments || target?.state !== 'open'
          || !['approved', 'rejected'].includes(String(payload.resolution))
          || !equal(next.gates, gates.map((gate) => gate === target
            ? { ...gate, state: 'resolved', resolution: payload.resolution, resolvedBy: reference } : gate))) {
          deny('resolve_gate may only resolve the requested open DecisionGate with exact provenance');
        }
        break;
      }
      case 'pause':
        if (!sameGates || !sameAssignments || typeof payload.commandId !== 'string'
          || next.pause.commandId !== payload.commandId
          || !((pause.state === 'running' && next.pause.state === 'pause_pending')
            || (pause.state === 'pause_pending' && next.pause.state === 'paused'
              && pause.commandId === next.pause.commandId))) {
          deny('pause requires a command-bound pending fence before acknowledgement');
        }
        break;
      case 'resume':
        if (!sameGates || !sameAssignments || pause.state === 'running'
          || typeof payload.commandId !== 'string' || payload.commandId.length === 0
          || next.pause.state !== 'running' || next.pause.commandId !== null) {
          deny('resume may only clear an existing pause fence');
        }
        break;
      case 'reassign_runtime': {
        const replacement = { taskId: payload.taskId, runtimeId: payload.runtimeId, changedBy: reference };
        const expected = [...assignments.filter((assignment) => assignment.taskId !== payload.taskId), replacement];
        if (!samePause || !sameGates || typeof payload.runtimeId !== 'string'
          || payload.runtimeId.length === 0 || !equal(next.runtimeAssignments, expected)) {
          deny('reassign_runtime may only replace the requested task runtime with exact provenance');
        }
        break;
      }
      default:
        deny(`${intent.allowedOperation} cannot mutate control snapshots`);
    }
  }

  private validateGoalOperationPolicy(
    current: Readonly<GoalRecord>,
    planned: Readonly<GoalRecord>,
    intent: Readonly<DurableMutationIntent>,
    actor: Readonly<ActorContext>,
  ): void {
    type GoalDelta =
      | 'status'
      | 'task_set'
      | 'task_lifecycle'
      | 'execution_plan'
      | 'dag'
      | 'coordinator_binding'
      | 'administrator_generation'
      | 'approvals'
      | 'legacy_provenance'
      | 'control_state';

    const deltas = new Set<GoalDelta>();
    if (hashJson(planned.controlState ?? null) !== hashJson(current.controlState ?? null)) deltas.add('control_state');
    if (planned.status !== current.status) deltas.add('status');
    if (planned.administratorBindingGeneration !== current.administratorBindingGeneration) {
      deltas.add('administrator_generation');
    }
    if (hashJson(planned.coordinatorBinding) !== hashJson(current.coordinatorBinding)) {
      deltas.add('coordinator_binding');
    }
    if (hashJson(planned.dagEdges) !== hashJson(current.dagEdges)) deltas.add('dag');
    if (hashJson(planned.approvals) !== hashJson(current.approvals)) deltas.add('approvals');
    if (hashJson(planned.legacyProvenance) !== hashJson(current.legacyProvenance)) {
      deltas.add('legacy_provenance');
    }

    const currentMemberships = new Map(
      current.taskMemberships.map((membership) => [membership.taskId, membership]),
    );
    const plannedMemberships = new Map(
      planned.taskMemberships.map((membership) => [membership.taskId, membership]),
    );
    if (
      currentMemberships.size !== plannedMemberships.size ||
      [...currentMemberships.keys()].some((taskId) => !plannedMemberships.has(taskId))
    ) {
      deltas.add('task_set');
    }
    for (const [taskId, membership] of plannedMemberships) {
      const previous = currentMemberships.get(taskId);
      if (previous === undefined) continue;
      if (membership.lifecycle !== previous.lifecycle) {
        deltas.add('task_lifecycle');
        if (
          intent.allowedOperation === 'approve_completion' &&
          membership.lifecycle !== 'completed'
        ) {
          throw new MutationCoordinatorError(
            'planned_goal_invalid',
            'Completion approval cannot perform an unrelated task lifecycle transition',
          );
        }
      }
      if (
        hashJson(membership.requiredUnitIds) !== hashJson(previous.requiredUnitIds) ||
        hashJson(membership.executionPlan ?? null) !== hashJson(previous.executionPlan ?? null)
      ) {
        deltas.add('execution_plan');
      }
    }

    const policy: Record<ControlPlaneOperation, readonly GoalDelta[]> = {
      create_goal: [],
      update_goal: ['execution_plan', 'task_lifecycle', 'control_state'],
      create_dispatch: [],
      invalidate_dispatch: [],
      prepare_worktree: [],
      record_worktree: [],
      record_cleanup_blocked: [],
      change_administrator_binding: ['administrator_generation'],
      add_task: ['task_set'],
      remove_task: ['task_set'],
      add_edge: ['dag'],
      remove_edge: ['dag'],
      bind_coordinator: ['coordinator_binding'],
      revoke_coordinator: ['coordinator_binding'],
      pause: ['status', 'control_state'],
      resume: ['status', 'control_state'],
      retry: ['task_lifecycle'],
      reassign_owner: ['task_lifecycle'],
      reassign_runtime: ['control_state', 'execution_plan'],
      resolve_gate: ['task_lifecycle', 'control_state'],
      propose_completion: ['task_lifecycle'],
      approve_completion: ['task_lifecycle', 'approvals', 'status'],
      adopt_legacy_task: ['task_lifecycle', 'approvals'],
      record_observation: [],
      record_heartbeat: ['task_lifecycle'],
      record_terminal_result: ['task_lifecycle'],
      acknowledge_effect: [],
      authorize_cleanup: [],
      complete_cleanup: [],
    };
    if (intent.allowedOperation === 'create_goal') {
      throw new MutationCoordinatorError(
        'planned_goal_invalid',
        'create_goal is only valid through the absent-base canonical creation path',
      );
    }
    const allowed = new Set(policy[intent.allowedOperation]);
    const disallowed = [...deltas].filter((delta) => !allowed.has(delta));
    if (disallowed.length > 0) {
      throw new MutationCoordinatorError(
        'planned_goal_invalid',
        `${intent.allowedOperation} cannot mutate Goal fields: ${disallowed.join(', ')}`,
      );
    }
    if (
      deltas.has('status') && (
        (intent.allowedOperation === 'pause' && planned.status !== 'paused') ||
        (intent.allowedOperation === 'resume' && planned.status !== 'open')
      )
    ) {
      throw new MutationCoordinatorError(
        'planned_goal_invalid',
        'Goal lifecycle delta must exactly match the authenticated operation',
      );
    }

    if (
      intent.allowedOperation === 'approve_completion' &&
      deltas.has('status') &&
      (planned.status !== 'completed' ||
        planned.taskMemberships.length === 0 ||
        planned.taskMemberships.some((membership) => membership.lifecycle !== 'completed'))
    ) {
      throw new MutationCoordinatorError(
        'planned_goal_invalid',
        'Completion approval can only complete a Goal whose tasks are all approved and completed',
      );
    }

    const expectedReference = mutationOperationReference(intent, actor);
    const assertReference = (reference: OperationReference, location: string): void => {
      if (hashJson(reference) !== hashJson(expectedReference)) {
        throw new MutationCoordinatorError(
          'planned_goal_invalid',
          `${location} must equal the immutable authenticated operation reference`,
        );
      }
    };
    if (deltas.has('control_state')) {
      if (planned.controlState === undefined) {
        throw new MutationCoordinatorError('planned_goal_invalid', 'Control-state history cannot be removed');
      }
      assertReference(planned.controlState.changedBy, 'controlState.changedBy');
    }
    if (deltas.has('coordinator_binding')) {
      assertReference(planned.coordinatorBinding.changedBy, 'coordinatorBinding.changedBy');
    }
    for (const membership of planned.taskMemberships) {
      const previous = currentMemberships.get(membership.taskId);
      if (previous === undefined)
        assertReference(membership.addedBy, `taskMemberships.${membership.taskId}.addedBy`);
      if (
        membership.executionPlan !== undefined &&
        hashJson(membership.executionPlan) !== hashJson(previous?.executionPlan ?? null)
      ) {
        assertReference(
          membership.executionPlan.changedBy,
          `taskMemberships.${membership.taskId}.executionPlan.changedBy`,
        );
      }
    }
    const currentEdges = new Set(
      current.dagEdges.map((edge) => `${edge.prerequisiteTaskId}\u0000${edge.dependentTaskId}`),
    );
    for (const edge of planned.dagEdges) {
      if (!currentEdges.has(`${edge.prerequisiteTaskId}\u0000${edge.dependentTaskId}`)) {
        assertReference(edge.addedBy, 'dagEdges.addedBy');
      }
    }
    const currentApprovalIds = new Set(current.approvals.map((approval) => approval.approvalId));
    for (const approval of planned.approvals) {
      if (!currentApprovalIds.has(approval.approvalId)) {
        if (approval.approvedBy === undefined) {
          throw new MutationCoordinatorError(
            'planned_goal_invalid',
            'New approvals require authenticated provenance',
          );
        }
        assertReference(approval.approvedBy, `approvals.${approval.approvalId}.approvedBy`);
      }
    }
  }

  private validateRuntimeOwnerMutation(
    current: GoalRecord,
    planned: GoalRecord,
    children: readonly ResolvedChildWrite[],
    intent: Readonly<DurableMutationIntent>,
  ): void {
    if (intent.allowedOperation !== 'reassign_runtime') return;
    const planWrites = children.filter((child) => child.store === 'task_plan');
    const changedTasks = planned.taskMemberships.filter((membership) => {
      const previous = current.taskMemberships.find((item) => item.taskId === membership.taskId);
      return hashJson(previous?.executionPlan ?? null) !== hashJson(membership.executionPlan ?? null)
        || hashJson(previous?.requiredUnitIds ?? []) !== hashJson(membership.requiredUnitIds);
    });
    if (planWrites.length === 0 && changedTasks.length === 0) return;
    const payload = intent.payload;
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)
      || typeof payload.taskId !== 'string' || typeof payload.ownerAgentId !== 'string' || payload.ownerAgentId.length === 0
      || planWrites.length !== 1 || !children.some((child) => child.store === 'goal_control')
      || planned.controlState?.changedBy.operationId !== intent.operationId
      || changedTasks.some((membership) => membership.taskId !== payload.taskId)) {
      throw new MutationCoordinatorError('unsafe_child_write', 'Runtime owner mutation requires its exact task plan and control snapshot');
    }
    const next = this.parseCanonicalChildContent('task_plan', planWrites[0]!.content, current.goalId) as CanonicalTaskPlanRecord;
    const member = planned.taskMemberships.find((membership) => membership.taskId === payload.taskId);
    const previousMember = current.taskMemberships.find((membership) => membership.taskId === payload.taskId);
    if (next.taskId !== payload.taskId || member?.executionPlan?.executionPlanHash !== next.executionPlanHash
      || member.executionPlan.executionPlanVersion !== next.executionPlanVersion
      || hashJson(member.executionPlan.changedBy) !== hashJson(next.changedBy)
      || hashJson(member.requiredUnitIds) !== hashJson(previousMember?.requiredUnitIds)
      || hashJson([...next.requiredUnitIds].sort()) !== hashJson([...member.requiredUnitIds].sort())) {
      throw new MutationCoordinatorError('unsafe_child_write', 'Runtime reassignment cannot change unit membership or a foreign plan');
    }
    const previousContent = this.readChildContent(resolveTaskPlanPath(this.options.paths, current.goalId, next.taskId, next.executionPlanVersion - 1));
    if (previousContent === null) throw new MutationCoordinatorError('unsafe_child_write', 'Runtime reassignment requires the previous immutable plan');
    const previous = this.parseCanonicalChildContent('task_plan', previousContent, current.goalId) as CanonicalTaskPlanRecord;
    let unitIds: readonly string[];
    try { unitIds = validateTaskPlanOwnerReassignment(previous, next, payload.ownerAgentId); }
    catch (error) { throw new MutationCoordinatorError('unsafe_child_write', String(error)); }
    if (current.revision === intent.expectedGoalRevision) {
      if (previousMember?.executionPlan?.executionPlanHash !== previous.executionPlanHash
        || previousMember.executionPlan.executionPlanVersion !== previous.executionPlanVersion
        || hashJson(previousMember.executionPlan.changedBy) !== hashJson(previous.changedBy)) {
        throw new MutationCoordinatorError('unsafe_child_write', 'Runtime reassignment previous plan is not selected by the current Goal');
      }
      const attempts = listDispatchAttemptRecords(this.options.paths).filter((attempt) => attempt.goalId === current.goalId && attempt.taskId === next.taskId);
      for (const unitId of unitIds) {
        const latest = attempts.filter((attempt) => attempt.unitId === unitId).sort((left, right) => right.dispatchGeneration - left.dispatchGeneration)[0];
        if (!latest || ['queued', 'running'].includes(latest.status)
          || latest.fence.executionPlanHash !== previous.executionPlanHash || latest.fence.executionPlanVersion !== previous.executionPlanVersion
          || latest.ownerAgentId !== previous.executionUnits.find((unit) => unit.id === unitId)?.owner) {
          throw new MutationCoordinatorError('unsafe_child_write', 'Runtime ownership requires the exact non-active previous dispatch generation');
        }
      }
    }
  }

  private validateCleanupTakeover(
    current: GoalRecord,
    planned: GoalRecord,
    intent: Readonly<DurableMutationIntent>,
  ): void {
    if (hashJson(current.coordinatorBinding) === hashJson(planned.coordinatorBinding)) return;
    const claims = listActiveCleanupEffectClaims(this.options.paths, current.goalId);
    if (claims.length === 0) return;
    const payload = intent.payload;
    if (intent.allowedOperation !== 'bind_coordinator'
      || intent.actorContext.actorKind !== 'administrator'
      || planned.coordinatorBinding.coordinatorAgentId === null
      || payload === null || typeof payload !== 'object' || Array.isArray(payload)
      || hashJson(payload.cleanupEffectClaims ?? null) !== hashJson(claims)) {
      throw new MutationPolicyDenial('cleanup_takeover_required',
        'Active cleanup claims require an Administrator bind to a current Coordinator with the exact canonical cleanupEffectClaims manifest');
    }
  }

  private validatePlan(
    current: GoalRecord,
    plan: MutationPlan,
    intent: Readonly<DurableMutationIntent>,
    actor: ActorContext,
  ): void {
    const planned = validateGoalRecord(plan.goal);
    if (planned.goalId !== current.goalId || planned.revision !== current.revision + 1) {
      throw new MutationCoordinatorError(
        'planned_goal_invalid',
        'Mutation plan must advance this Goal by exactly one revision',
      );
    }
    validateGoalRecordTransition(current, planned, 'mutation.goal');
    this.validateGoalOperationPolicy(current, planned, intent, actor);
    this.validateCleanupTakeover(current, planned, intent);
    const liveAuthorityTaskIds = new Set<string>();
    if (['add_task', 'remove_task', 'add_edge', 'remove_edge'].includes(actor.allowedOperation)) {
      for (const attempt of listDispatchAttemptRecords(this.options.paths)) {
        if (attempt.goalId === current.goalId) liveAuthorityTaskIds.add(attempt.taskId);
      }
    }
    validateTaskDagTopologyMutation(current, planned, actor.allowedOperation, liveAuthorityTaskIds);
    expectJsonValue(plan.result, 'mutation.result');
    validateMutationEvent(plan.event ?? { operationId: intent.operationId });
    const completed = planned.taskMemberships.filter((membership) => {
      const previous = current.taskMemberships.find(
        (candidate) => candidate.taskId === membership.taskId,
      );
      return membership.lifecycle === 'completed' && previous?.lifecycle !== 'completed';
    });
    if (completed.length > 0) {
      const proof = plan.completionProof;
      if (
        completed.length !== 1 ||
        proof === undefined ||
        actor.actorKind !== 'coordinator' ||
        current.coordinatorBinding.coordinatorAgentId === null ||
        actor.principalId !== current.coordinatorBinding.coordinatorAgentId ||
        actor.bindingGeneration !== current.coordinatorBinding.bindingGeneration ||
        actor.goalId !== current.goalId ||
        actor.operationId !== intent.operationId ||
        (actor.allowedOperation !== 'approve_completion' &&
          actor.allowedOperation !== 'adopt_legacy_task') ||
        proof.operationId !== intent.operationId ||
        proof.goalRevision !== current.revision ||
        proof.taskId !== completed[0]?.taskId ||
        (actor.allowedOperation === 'adopt_legacy_task'
          ? proof.purpose !== 'legacy_adoption'
          : proof.purpose !== 'completion') ||
        hashJson(proof.actorContext) !== hashJson(actor)
      ) {
        throw new MutationCoordinatorError(
          'planned_goal_invalid',
          'Completion requires the current authenticated Coordinator and a bound verification proof',
        );
      }
      try {
        this.validateCompletionProof(proof);
      } catch {
        throw new MutationCoordinatorError(
          'planned_goal_invalid',
          'Completion verification proof is malformed',
        );
      }
      const approval = planned.approvals.find(
        (candidate) =>
          !current.approvals.some((existing) => existing.approvalId === candidate.approvalId),
      );
      if (
        approval === undefined ||
        approval.taskId !== proof.taskId ||
        approval.verificationHash !== proof.verificationHash ||
        approval.executionPlanHash !== proof.executionPlanHash ||
        approval.executionPlanVersion !== proof.executionPlanVersion ||
        approval.decisionSnapshotHash !== proof.decisionSnapshot.snapshotHash ||
        approval.approvalOperationId !== intent.operationId ||
        approval.approvedBy?.operationId !== intent.operationId ||
        approval.approvedBy?.allowedOperation !== actor.allowedOperation ||
        approval.approvedBy?.actor.principalId !== actor.principalId ||
        approval.approvedBy?.actor.bindingGeneration !== actor.bindingGeneration
      ) {
        throw new MutationCoordinatorError(
          'planned_goal_invalid',
          'Completion approval does not match its authenticated verification proof',
        );
      }
      const verification = verifyCompletionEligibility({
        paths: this.options.paths,
        goalId: current.goalId,
        taskId: proof.taskId,
        expectedGoalRevision: current.revision,
        requiredDispatchGenerations: proof.requiredDispatchGenerations,
        purpose: proof.purpose,
      });
      const evidenceHashes = verification.eligible
        ? verification.evidenceRefs
            .map((reference) => ({ evidenceId: reference.evidenceId, sha256: reference.sha256 }))
            .sort((left, right) => left.evidenceId.localeCompare(right.evidenceId))
        : [];
      if (
        !verification.eligible ||
        verification.verificationHash !== proof.verificationHash ||
        verification.executionPlanHash !== proof.executionPlanHash ||
        verification.executionPlanVersion !== proof.executionPlanVersion ||
        hashJson(evidenceHashes) !==
          hashJson(
            [...proof.evidenceHashes].sort((left, right) =>
              left.evidenceId.localeCompare(right.evidenceId),
            ),
          )
      ) {
        throw new MutationCoordinatorError(
          'planned_goal_invalid',
          'Completion verification proof is stale, forged, or not authoritative for this store',
        );
      }
      this.validateCompletionDecisionSnapshot(proof.decisionSnapshot);
      const snapshotEvidenceHashes = proof.decisionSnapshot.evidence
        .map((item) => ({ evidenceId: item.evidenceId, sha256: item.sha256 }))
        .sort((left, right) => left.evidenceId.localeCompare(right.evidenceId));
      if (
        hashJson(snapshotEvidenceHashes) !==
        hashJson(
          [...proof.evidenceHashes].sort((left, right) =>
            left.evidenceId.localeCompare(right.evidenceId),
          ),
        )
      ) {
        throw new MutationCoordinatorError(
          'planned_goal_invalid',
          'Completion evidence manifest does not match its immutable decision snapshot',
        );
      }
      const currentSnapshot = this.captureCompletionDecisionSnapshot(
        current.goalId,
        proof.taskId,
        verification.evidenceRefs,
      );
      if (currentSnapshot.snapshotHash !== proof.decisionSnapshot.snapshotHash) {
        throw new MutationCoordinatorError(
          'planned_goal_invalid',
          'Completion live decision inputs do not match the immutable journal snapshot',
        );
      }
    } else if (plan.completionProof !== undefined) {
      throw new MutationCoordinatorError(
        'planned_goal_invalid',
        'Completion proof cannot authorize a non-completion mutation',
      );
    }
    const children = this.resolvedChildWrites(plan, current.goalId);
    for (const child of children) {
      if (child.store === 'worktree') {
        this.validateWorktreeCleanupApproval(current,
          this.parseCanonicalChildContent(child.store, child.content, current.goalId) as WorktreeRecord);
      }
    }
    this.validateChildOperationPolicy(children, actor.allowedOperation);
    this.validateGoalControlMutation(current, planned, children, intent, actor);
    this.validateRuntimeOwnerMutation(current, planned, children, intent);
    this.validateWorktreeRepositoryTopology(children, current.goalId);
  }
  private prepareCreation(
    entry: IngressEntry,
    plannedGoal: GoalRecord,
    childAuthorityLease: ChildAuthorityLease,
  ): PreparedJournal {
    if (entry.intent.allowedOperation !== 'create_goal') {
      throw new MutationCoordinatorError(
        'invalid_operation',
        'Absent-base preparation requires create_goal',
      );
    }
    const operationReference = mutationOperationReference(entry.intent, entry.intent.actorContext);
    const validatedGoal = validateGoalRecordInitialState(
      plannedGoal,
      operationReference,
      'mutation.goal',
    );
    const stampedPayload = stampGoalRecordInitialState(
      entry.intent.payload,
      operationReference,
      'mutation.payload',
    );
    if (
      validatedGoal.goalId !== entry.intent.goalId ||
      hashJson(validatedGoal) !== hashJson(stampedPayload) ||
      readGoalRecord(this.options.paths, entry.intent.goalId) !== null
    ) {
      throw new MutationCoordinatorError(
        'planned_goal_invalid',
        'Goal creation lost its exact authenticated absent-base payload',
      );
    }
    const journal: PreparedJournal = {
      schemaVersion: 1,
      kind: 'goal_mutation_journal',
      state: 'prepared',
      operationId: entry.intent.operationId,
      goalId: entry.intent.goalId,
      ingressSeq: entry.intent.ingressSeq,
      requestHash: entry.requestHash,
      baseRevision: 0,
      baseGoalHash: hashJson(null),
      plannedRevision: 0,
      plannedGoalHash: hashJson(validatedGoal),
      plannedGoal: validatedGoal,
      children: [],
      result: { goalId: validatedGoal.goalId, revision: 0 },
      event: { type: 'goal_created' },
      completionProof: null,
      actorContext: entry.intent.actorContext,
      actorReceiptDigest: entry.actorReceiptDigest,
      operationReference,
      authorityGeneration: entry.intent.actorContext.bindingGeneration,
      preparedAt: this.now().toISOString(),
    };
    this.assertTerminalJournalCapacity(journal);
    this.writeJournal(journal, childAuthorityLease);
    this.crash('prepared_journal', entry.intent.operationId);
    return journal;
  }

  private prepare(
    entry: IngressEntry,
    goal: GoalRecord,
    plan: MutationPlan,
    childAuthorityLease: ChildAuthorityLease,
  ): PreparedJournal {
    const owners = this.readChildTargetOwners(childAuthorityLease);
    const activeReservations = this.readChildTargetReservations(childAuthorityLease);
    const children = this.resolvedChildWrites(plan, goal.goalId).map((child) => {
      const previousContent = this.readChildContent(child.filePath);
      const previousHash = previousContent === null ? null : hash(previousContent);
      if (previousHash !== child.expectedHash) {
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          `Canonical child prior state is stale for ${child.relativePath}`,
        );
      }
      const nextRecord = this.parseCanonicalChildContent(child.store, child.content, goal.goalId);
      const previousRecord =
        previousContent === null
          ? null
          : this.parseCanonicalChildContent(child.store, previousContent, goal.goalId);
      if (
        previousRecord !== null &&
        path.resolve(this.canonicalChildRecordPath(child.store, previousRecord)) !== child.filePath
      ) {
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          `Canonical child prior identity does not match its target: ${child.relativePath}`,
        );
      }
      try {
        if (child.store === 'goal_control') {
          if (previousRecord !== null) {
            throw new MutationCoordinatorError('unsafe_child_write', 'Goal control snapshots are immutable');
          }
        } else if (child.store === 'task_plan') {
          const taskPlan = nextRecord as CanonicalTaskPlanRecord;
          const membership = plan.goal.taskMemberships.find(
            (item) => item.taskId === taskPlan.taskId,
          );
          if (
            previousRecord !== null ||
            membership?.executionPlan === undefined ||
            taskPlan.executionPlanHash !== membership.executionPlan.executionPlanHash ||
            taskPlan.executionPlanVersion !== membership.executionPlan.executionPlanVersion ||
            hashJson(taskPlan.changedBy) !==
              hashJson(mutationOperationReference(entry.intent, entry.intent.actorContext)) ||
            hashJson(taskPlan.changedBy) !== hashJson(membership.executionPlan.changedBy) ||
            hashJson([...taskPlan.requiredUnitIds].sort()) !==
              hashJson([...membership.requiredUnitIds].sort())
          ) {
            throw new MutationCoordinatorError(
              'unsafe_child_write',
              'Task plan must be an immutable version bound to this Goal mutation',
            );
          }
        } else if (child.store === 'dispatch_attempt') {
          const nextAttempt = nextRecord as DispatchAttemptRecord;
          const currentAttempt = previousRecord as DispatchAttemptRecord | null;
          this.validateDispatchOperationTransition(
            entry.intent.allowedOperation,
            currentAttempt,
            nextAttempt,
            `mutation.dispatch.${nextAttempt.dispatchId}.${nextAttempt.dispatchGeneration}`,
          );
          const attemptsForUnit = listDispatchAttemptRecords(this.options.paths).filter(
            (candidate) =>
              candidate.goalId === nextAttempt.goalId &&
              candidate.taskId === nextAttempt.taskId &&
              candidate.unitId === nextAttempt.unitId &&
              !(
                candidate.dispatchId === nextAttempt.dispatchId &&
                candidate.dispatchGeneration === nextAttempt.dispatchGeneration
              ),
          );
          if (
            (nextAttempt.status === 'queued' || nextAttempt.status === 'running') &&
            attemptsForUnit.some(
              (candidate) => candidate.status === 'queued' || candidate.status === 'running',
            )
          ) {
            throw new MutationCoordinatorError(
              'unsafe_child_write',
              'A unit cannot have more than one active dispatch generation',
            );
          }
          if (
            currentAttempt === null &&
            attemptsForUnit.some(
              (candidate) => candidate.dispatchGeneration >= nextAttempt.dispatchGeneration,
            )
          ) {
            throw new MutationCoordinatorError(
              'unsafe_child_write',
              'A new dispatch generation must be greater than every prior generation for the unit',
            );
          }
        } else if (child.store === 'worktree') {
          const nextWorktree = nextRecord as WorktreeRecord;
          this.validateWorktreeOperationTransition(
            entry.intent,
            entry.intent.actorContext,
            goal,
            previousRecord as WorktreeRecord | null,
            nextWorktree,
            previousHash,
            child.content,
            `mutation.worktree.${nextWorktree.worktreeId}`,
          );
          validateWorktreeStoreConstraints(
            nextWorktree,
            listWorktreeRecords(this.options.paths),
            `mutation.worktree.${nextWorktree.worktreeId}`,
          );
        } else {
          const nextRepository = nextRecord as RepositoryRecord;
          const currentRepository = previousRecord as RepositoryRecord | null;
          validateRepositoryStoreConstraints(
            nextRepository,
            listRepositoryRecords(this.options.paths),
            `mutation.repository.${nextRepository.repositoryId}`,
          );
          if (currentRepository === null) {
            validateRepositoryInitialState(
              nextRepository,
              `mutation.repository.${nextRepository.repositoryId}`,
            );
            if (
              nextRepository.bindings.length === 0 ||
              nextRepository.bindings.some((binding) => binding.goalId !== goal.goalId)
            ) {
              throw new MutationCoordinatorError(
                'unsafe_child_write',
                'Repository creation bindings must belong to the mutated Goal',
              );
            }
          } else if (child.content !== previousContent) {
            validateRepositoryRecordTransition(
              currentRepository,
              nextRepository,
              `mutation.repository.${nextRepository.repositoryId}`,
            );
            if (nextRepository.bindings.length <= currentRepository.bindings.length) {
              throw new MutationCoordinatorError(
                'unsafe_child_write',
                'A changed repository record must append at least one binding',
              );
            }
            if (
              nextRepository.bindings
                .slice(currentRepository.bindings.length)
                .some((binding) => binding.goalId !== goal.goalId)
            ) {
              throw new MutationCoordinatorError(
                'unsafe_child_write',
                'Repository binding additions must belong to the mutated Goal',
              );
            }
          }
        }
      } catch (error) {
        if (error instanceof MutationCoordinatorError) throw error;
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          `Canonical child transition is invalid: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const targetKey = this.childTargetKey(child.store, child.relativePath);
      const conflictingReservation = activeReservations.find(
        (reservation) =>
          reservation.operationId !== entry.intent.operationId &&
          reservation.targets.some(
            (target) => this.childTargetKey(target.store, target.relativePath) === targetKey,
          ),
      );
      if (conflictingReservation !== undefined) {
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          `Canonical child target is reserved by another operation: ${child.relativePath}`,
        );
      }
      const matchingReservation = activeReservations.find(
        (reservation) => reservation.operationId === entry.intent.operationId,
      );
      const reservedTarget = matchingReservation?.targets.find(
        (target) => this.childTargetKey(target.store, target.relativePath) === targetKey,
      );
      const observedOwnerGoalId = owners.get(targetKey) ?? null;
      if (child.store === 'repository' && observedOwnerGoalId !== null) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Global repository target has an invalid Goal owner: ${child.relativePath}`,
        );
      }
      const previousOwnerGoalId =
        child.store === 'repository'
          ? null
          : reservedTarget === undefined
            ? observedOwnerGoalId
            : reservedTarget.previousOwnerGoalId;
      if (previousOwnerGoalId !== null && previousOwnerGoalId !== goal.goalId) {
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          `Canonical child target is owned by another Goal: ${child.relativePath}`,
        );
      }
      return {
        store: child.store,
        relativePath: child.relativePath,
        filePath: child.filePath,
        content: child.content,
        hash: hash(child.content),
        previousContent,
        previousHash,
        previousOwnerGoalId,
      };
    });
    this.validateWorktreeRepositoryTopology(children, goal.goalId);
    const plannedGoal = validateGoalRecord(plan.goal);
    const journal: PreparedJournal = {
      schemaVersion: 1,
      kind: 'goal_mutation_journal',
      state: 'prepared',
      operationId: entry.intent.operationId,
      goalId: entry.intent.goalId,
      ingressSeq: entry.intent.ingressSeq,
      requestHash: entry.requestHash,
      baseRevision: goal.revision,
      baseGoalHash: hashJson(goal),
      plannedRevision: plannedGoal.revision,
      plannedGoalHash: hashJson(plannedGoal),
      plannedGoal,
      children,
      result: expectJsonValue(plan.result, 'mutation.result'),
      event: validateMutationEvent(plan.event ?? { operationId: entry.intent.operationId }),
      completionProof: plan.completionProof ?? null,
      actorContext: entry.intent.actorContext,
      actorReceiptDigest: entry.actorReceiptDigest,
      operationReference: mutationOperationReference(entry.intent, entry.intent.actorContext),
      authorityGeneration: this.bindingGeneration(goal, entry.intent.actorContext),
      preparedAt: this.now().toISOString(),
    };
    this.assertTerminalJournalCapacity(journal);
    const reservationTargets = children
      .map((child) => ({
        store: child.store,
        relativePath: child.relativePath,
        previousOwnerGoalId: child.previousOwnerGoalId,
        previousHash: child.previousHash,
      }))
      .sort((left, right) =>
        this.childTargetKey(left.store, left.relativePath).localeCompare(
          this.childTargetKey(right.store, right.relativePath),
        ),
      );
    const reservationPlan: ChildTargetReservationPlan = {
      operationId: journal.operationId,
      goalId: journal.goalId,
      ingressSeq: journal.ingressSeq,
      requestHash: journal.requestHash,
      baseRevision: journal.baseRevision,
      baseGoalHash: journal.baseGoalHash,
      plannedRevision: journal.plannedRevision,
      plannedGoalHash: journal.plannedGoalHash,
      plannedGoal: journal.plannedGoal,
      children: journal.children,
      result: journal.result,
      event: journal.event,
      completionProof: journal.completionProof,
      actorContext: journal.actorContext,
      actorReceiptDigest: journal.actorReceiptDigest,
      operationReference: journal.operationReference,
      authorityGeneration: journal.authorityGeneration,
    };
    const reservationPlanHash = hashJson(reservationPlan);
    const existingReservation = activeReservations.find(
      (candidate) => candidate.operationId === journal.operationId,
    );
    if (
      existingReservation !== undefined &&
      (existingReservation.goalId !== journal.goalId ||
        existingReservation.state === 'releasing' ||
        existingReservation.planHash !== reservationPlanHash ||
        hashJson(existingReservation.plan) !== reservationPlanHash ||
        hashJson(existingReservation.targets) !== hashJson(reservationTargets))
    ) {
      throw new MutationCoordinatorError(
        'unsafe_child_write',
        'Retried operation changed its immutable mutation plan reservation identity',
      );
    }
    if (children.length === 0) {
      this.writeJournal(journal, childAuthorityLease);
      this.crash('prepared_journal', entry.intent.operationId);
      return journal;
    }
    const reservation: ChildTargetReservation = existingReservation ?? {
      schemaVersion: 1,
      kind: 'canonical_child_target_reservation',
      state: 'reserved',
      operationId: journal.operationId,
      goalId: journal.goalId,
      targets: reservationTargets,
      plan: reservationPlan,
      planHash: reservationPlanHash,
      journalHash: null,
    };
    this.writeChildTargetReservation(reservation, childAuthorityLease);
    const reservedOwners = new Map(owners);
    for (const child of children) {
      if (child.store !== 'repository') {
        reservedOwners.set(this.childTargetKey(child.store, child.relativePath), goal.goalId);
      }
    }
    this.writeChildTargetOwners(reservedOwners, childAuthorityLease);
    this.crash('child_targets_reserved', entry.intent.operationId);
    try {
      this.writeJournal(journal, childAuthorityLease);
    } catch (publicationError) {
      try {
        if (
          this.journalPublicationAuthorityProvesAbsent(
            journal.goalId,
            journal.operationId,
            false,
            true,
          )
        ) {
          this.releaseChildTargetReservation(journal, 'absent', childAuthorityLease);
        }
      } catch (reconciliationError) {
        const reconciliationCause =
          reconciliationError !== null &&
          typeof reconciliationError === 'object' &&
          'cause' in reconciliationError
            ? (reconciliationError as { cause?: unknown }).cause
            : undefined;
        const errors = [publicationError, reconciliationError];
        if (
          reconciliationCause !== undefined &&
          reconciliationCause !== publicationError &&
          reconciliationCause !== reconciliationError
        ) {
          errors.push(reconciliationCause);
        }
        throw new AggregateError(
          errors,
          'Prepared journal publication failed and child reservation reconciliation also failed',
          { cause: publicationError },
        );
      }
      throw publicationError;
    }
    this.crash('prepared_journal', entry.intent.operationId);
    return journal;
  }

  private journalIntroducesCompletion(
    journal: PreparedJournal | CommittedJournal,
    current: GoalRecord,
  ): boolean {
    if (
      journal.baseRevision === 0 &&
      journal.plannedGoal.taskMemberships.some((membership) => membership.lifecycle === 'completed')
    ) {
      return true;
    }
    if (
      current.revision === journal.baseRevision &&
      hashJson(current) === journal.baseGoalHash &&
      journal.plannedGoal.taskMemberships.some((membership) => {
        const previous = current.taskMemberships.find(
          (candidate) => candidate.taskId === membership.taskId,
        );
        return membership.lifecycle === 'completed' && previous?.lifecycle !== 'completed';
      })
    ) {
      return true;
    }
    return journal.plannedGoal.approvals.some(
      (approval) =>
        approval.approvalOperationId === journal.operationId ||
        approval.approvedBy?.operationId === journal.operationId,
    );
  }

  private revalidatePreparedCompletion(journal: PreparedJournal, current: GoalRecord): void {
    if (journal.completionProof === null) {
      if (this.journalIntroducesCompletion(journal, current)) {
        throw new MutationCoordinatorError(
          'planned_goal_invalid',
          'Prepared completion is missing its current Coordinator completion proof',
        );
      }
      return;
    }
    const entry = this.readIngressEntries().find(
      (candidate) =>
        candidate.intent.operationId === journal.operationId &&
        candidate.intent.ingressSeq === journal.ingressSeq,
    );
    if (entry === undefined || entry.requestHash !== journal.requestHash) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Prepared completion lost its exact ingress intent',
      );
    }
    this.validatePlan(
      current,
      {
        goal: journal.plannedGoal,
        result: journal.result,
        event: journal.event,
        completionProof: journal.completionProof,
        childWrites: journal.children.map((child) => ({
          goalId: journal.goalId,
          target: {
            store: child.store,
            relativePath: child.relativePath,
          },
          expected:
            child.previousHash === null
              ? { state: 'absent' as const }
              : { state: 'present' as const, sha256: child.previousHash },
          content: child.content,
        })),
      },
      entry.intent,
      journal.completionProof.actorContext,
    );
  }
  private isAbsentBaseCreationJournal(journal: PreparedJournal | CommittedJournal): boolean {
    return (
      journal.operationReference.allowedOperation === 'create_goal' &&
      journal.baseRevision === 0 &&
      journal.baseGoalHash === hashJson(null) &&
      journal.plannedRevision === 0
    );
  }

  private mintGoalCommitCapability(
    journal: PreparedJournal,
    current: GoalRecord | null,
  ): GoalCommitCapability {
    if (journal.completionProof !== null) {
      if (current === null) {
        throw new MutationCoordinatorError(
          'planned_goal_invalid',
          'Completion commit capability has no current Goal authority',
        );
      }
      const actor = this.options.actorAuthority.verify(
        journal.completionProof.actorContext,
        actorVerificationScope({
          goalId: journal.goalId,
          allowedOperation: journal.completionProof.actorContext.allowedOperation,
          operationId: journal.operationId,
          requestHash: journal.requestHash,
          currentBindingGeneration: current.coordinatorBinding.bindingGeneration,
          expectedPrincipalId: current.coordinatorBinding.coordinatorAgentId ?? undefined,
          allowOperationReplay: true,
        }),
      ).context;
      if (actor.actorKind !== 'coordinator') {
        throw new MutationCoordinatorError(
          'planned_goal_invalid',
          'Completion commit capability requires Coordinator authority',
        );
      }
    }
    const nonce = randomBytes(32).toString('hex');
    const unsigned = {
      nonce,
      operationId: journal.operationId,
      baseGoalHash: journal.baseGoalHash,
      plannedGoalHash: journal.plannedGoalHash,
      snapshotHash: journal.completionProof?.decisionSnapshot.snapshotHash ?? null,
    };
    return {
      ...unsigned,
      mac: createHmac('sha256', this.#goalCommitCapabilitySecret)
        .update(JSON.stringify(unsigned))
        .digest('hex'),
    };
  }

  private consumeGoalCommitCapability(
    journal: PreparedJournal,
    current: GoalRecord | null,
    capability: GoalCommitCapability,
  ): void {
    const unsigned = {
      nonce: capability.nonce,
      operationId: capability.operationId,
      baseGoalHash: capability.baseGoalHash,
      plannedGoalHash: capability.plannedGoalHash,
      snapshotHash: capability.snapshotHash,
    };
    const expectedMac = createHmac('sha256', this.#goalCommitCapabilitySecret)
      .update(JSON.stringify(unsigned))
      .digest('hex');
    const expectedSnapshotHash = journal.completionProof?.decisionSnapshot.snapshotHash ?? null;
    if (
      this.#consumedGoalCommitCapabilities.has(capability.nonce) ||
      capability.mac !== expectedMac ||
      capability.operationId !== journal.operationId ||
      capability.baseGoalHash !== hashJson(current) ||
      capability.plannedGoalHash !== hashJson(journal.plannedGoal) ||
      capability.snapshotHash !== expectedSnapshotHash
    ) {
      throw new MutationCoordinatorError(
        'planned_goal_invalid',
        'Goal commit capability is invalid or consumed',
      );
    }
    if (journal.completionProof !== null) {
      this.validateCompletionDecisionSnapshot(journal.completionProof.decisionSnapshot);
    }
    this.#consumedGoalCommitCapabilities.add(capability.nonce);
  }

  private writeGoalWithCapability(
    journal: PreparedJournal,
    current: GoalRecord | null,
    capability: GoalCommitCapability,
  ): void {
    this.consumeGoalCommitCapability(journal, current, capability);
    if (current === null) {
      if (!this.isAbsentBaseCreationJournal(journal) || journal.children.length !== 0) {
        throw new MutationCoordinatorError(
          'planned_goal_invalid',
          'Absent-base Goal commit is not an authorized child-free create_goal',
        );
      }
      validateGoalRecordInitialState(
        journal.plannedGoal,
        journal.operationReference,
        'mutation.goal',
      );
      durableWriteJson(
        resolveGoalPath(this.options.paths, journal.goalId),
        journal.plannedGoal,
        true,
      );
      return;
    }
    validateGoalRecordTransition(current, journal.plannedGoal, 'mutation.goal');
    writeCanonicalJsonFileAtomic(
      resolveGoalPath(this.options.paths, journal.goalId),
      journal.plannedGoal,
      validateGoalRecord,
    );
  }
  private commitPrepared(
    journal: PreparedJournal,
    childLocksHeld = false,
    childAuthorityLease?: ChildAuthorityLease,
  ): void {
    const commit = (lease: ChildAuthorityLease): void => {
      const bindingChange = ['bind_coordinator', 'revoke_coordinator'].includes(journal.operationReference.allowedOperation);
      const claims = bindingChange ? listActiveCleanupEffectClaims(this.options.paths, journal.goalId) : [];
      const repositories = [...new Set(claims.map((claim) => claim.ownership.repositoryId))].sort();
      const acquire = (index: number): void => {
        if (index === repositories.length) {
          const current = readGoalRecord(this.options.paths, journal.goalId);
          if (claims.length > 0 && current?.revision === journal.baseRevision) {
            const entry = this.readIngressEntries().find((candidate) => candidate.intent.operationId === journal.operationId);
            if (entry === undefined) throw new MutationCoordinatorError('journal_corrupt', 'Cleanup takeover ingress is missing');
            this.validateCleanupTakeover(current, journal.plannedGoal, entry.intent);
          }
          this.commitPreparedWithLocks(journal, lease);
          return;
        }
        // Do not displace a live Git effect. The same lock remains held through
        // Goal publication and journal commit, including prepared recovery.
        withFencedFileLock(resolveRepositoryEffectLockPath(this.options.paths.baseDir, repositories[index]!), {
          now: this.now,
          recoverySafe: () => true,
          busyError: (message) => new MutationCoordinatorError('goal_lock_busy', message),
          unsafeRecoveryError: (message) => new MutationCoordinatorError('goal_lock_recovery_unsafe', message),
        }, () => acquire(index + 1));
      };
      acquire(0);
    };
    if (childLocksHeld) {
      if (childAuthorityLease === undefined) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child locks were declared without their authority lease',
        );
      }
      commit(childAuthorityLease);
    } else {
      this.withChildTransactionLocks(
        journal.children.map((child) => child.filePath),
        commit,
      );
    }
  }

  private commitPreparedWithLocks(
    journal: PreparedJournal,
    childAuthorityLease: ChildAuthorityLease,
  ): void {
    this.assertTerminalJournalCapacity(journal);
    const commitCanonical = (): void => {
      const currentGoal = readGoalRecord(this.options.paths, journal.goalId);
      const absentBaseCreation = this.isAbsentBaseCreationJournal(journal);
      if (absentBaseCreation && journal.children.length !== 0) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'create_goal journal cannot contain canonical child writes',
        );
      }
      if (
        currentGoal !== null &&
        journal.completionProof === null &&
        this.journalIntroducesCompletion(journal, currentGoal)
      ) {
        throw new MutationCoordinatorError(
          'planned_goal_invalid',
          'Prepared completion cannot use the ordinary mutation commit path',
        );
      }
      this.validateWorktreeRepositoryTopology(journal.children, journal.goalId);
      for (const child of journal.children) {
        if (child.store === 'worktree') {
          this.validateWorktreeCleanupApproval(currentGoal,
            this.parseCanonicalChildContent(child.store, child.content, journal.goalId) as WorktreeRecord);
        }
      }
      if (absentBaseCreation) {
        initializeNativeAuthority(this.options.paths, {
          operationId: journal.operationId,
          goalId: journal.goalId,
          requestHash: journal.requestHash,
          createdAt: journal.preparedAt,
        });
      }
      recordCanonicalBusinessMutationBoundary(this.options.paths);
      this.claimChildTargetOwnership(journal, childAuthorityLease);
      for (const child of journal.children) {
        this.secureChildTransaction(child.filePath, child.previousHash, child.content);
      }
      this.crash('child_writes', journal.operationId);
      if (
        currentGoal === null ||
        currentGoal.revision !== journal.plannedRevision ||
        hashJson(currentGoal) !== journal.plannedGoalHash
      ) {
        const oldPointer =
          currentGoal === null
            ? absentBaseCreation
            : currentGoal.revision === journal.baseRevision &&
              hashJson(currentGoal) === journal.baseGoalHash;
        if (!oldPointer) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Goal changed outside the prepared mutation',
          );
        }
        if (currentGoal === null && journal.completionProof !== null) {
          throw new MutationCoordinatorError(
            'planned_goal_invalid',
            'Absent-base Goal creation cannot carry a completion proof',
          );
        }
        if (journal.completionProof !== null) {
          this.revalidatePreparedCompletion(journal, currentGoal as GoalRecord);
        }
        const capability = this.mintGoalCommitCapability(journal, currentGoal);
        if (journal.completionProof !== null) {
          this.crash('completion_verified', journal.operationId);
        }
        this.writeGoalWithCapability(journal, currentGoal, capability);
      }
      this.crash('goal_commit', journal.operationId);
    };
    const event: MutationEvent = {
      operationId: journal.operationId,
      goalId: journal.goalId,
      ingressSeq: journal.ingressSeq,
      baseRevision: journal.baseRevision,
      plannedRevision: journal.plannedRevision,
      plannedGoalHash: journal.plannedGoalHash,
      requestHash: journal.requestHash,
      operationReference: journal.operationReference,
      authorityGeneration: journal.authorityGeneration,
      event: journal.event,
    };

    const sequencer = this.options.eventSequencer;
    const sequencerCommitProof = sequencer.commit(event, commitCanonical);
    if (
      !this.validCommitProof(sequencerCommitProof, event) ||
      !sequencer.verifyCommit(event, sequencerCommitProof)
    ) {
      throw new MutationCoordinatorError(
        'sequencer_commit_unproven',
        `Sequencer did not provide durable commit proof for ${journal.operationId}`,
      );
    }
    this.crash('sequencer_commit', journal.operationId);
    this.assertCanonicalPostcondition(journal, childAuthorityLease);

    const committed: CommittedJournal = {
      ...journal,
      state: 'committed',
      sequencerCommitProof,
      committedAt: this.now().toISOString(),
      deliveryProof: null,
      replayedAt: null,
    };
    this.writeJournal(committed, childAuthorityLease);
    this.#operationPlanners.delete(
      this.plannerBindingKey({
        goalId: journal.goalId,
        operationId: journal.operationId,
        requestHash: journal.requestHash,
      }),
    );
    this.crash('committed_journal', journal.operationId);
    this.replay(committed, childAuthorityLease);
  }

  private replay(journal: CommittedJournal, childAuthorityLease?: ChildAuthorityLease): void {
    const sequencer = this.options.eventSequencer;
    const delivery = this.deliveryFor(journal);
    const deliveryProof = sequencer.deliver(delivery);
    if (
      !this.validDeliveryProof(deliveryProof, delivery) ||
      !sequencer.verifyDelivery(delivery, deliveryProof)
    ) {
      throw new MutationCoordinatorError(
        'delivery_unproven',
        `Sequencer did not provide durable idempotent delivery proof for ${journal.operationId}`,
      );
    }
    this.crash('delivery', journal.operationId);
    const replayed: CommittedJournal = {
      ...journal,
      deliveryProof,
      replayedAt: this.now().toISOString(),
    };
    this.writeJournal(replayed, childAuthorityLease);
    this.crash('replay', journal.operationId);
  }

  private deliveryFor(journal: CommittedJournal): MutationDelivery {
    const event: MutationEvent = {
      operationId: journal.operationId,
      goalId: journal.goalId,
      ingressSeq: journal.ingressSeq,
      baseRevision: journal.baseRevision,
      plannedRevision: journal.plannedRevision,
      plannedGoalHash: journal.plannedGoalHash,
      requestHash: journal.requestHash,
      operationReference: journal.operationReference,
      authorityGeneration: journal.authorityGeneration,
      event: journal.event,
    };
    return {
      operationId: journal.operationId,
      goalId: journal.goalId,
      committedRevision: journal.plannedRevision,
      requestHash: journal.requestHash,
      plannedGoalHash: journal.plannedGoalHash,
      authorityGeneration: journal.authorityGeneration,
      eventHash: hashJson(event),
      journalHash: hashJson({
        operationId: journal.operationId,
        goalId: journal.goalId,
        ingressSeq: journal.ingressSeq,
        requestHash: journal.requestHash,
        plannedGoalHash: journal.plannedGoalHash,
        event: journal.event,
        result: journal.result,
      }),
    };
  }

  private validCommitProof(proof: MutationSequencerCommitProof, event: MutationEvent): boolean {
    return (
      proof !== null &&
      typeof proof === 'object' &&
      Object.keys(proof).sort().join('\u0000') ===
        ['authorityGeneration', 'durableSequence', 'eventHash', 'operationId']
          .sort()
          .join('\u0000') &&
      proof.operationId === event.operationId &&
      proof.eventHash === hashJson(event) &&
      proof.authorityGeneration === event.authorityGeneration &&
      HASH_PATTERN.test(proof.eventHash) &&
      typeof proof.durableSequence === 'string' &&
      /^[1-9]\d*$/.test(proof.durableSequence) &&
      toBigInt(proof.durableSequence) <= UINT64_MAX
    );
  }

  private validDeliveryProof(proof: MutationDeliveryProof, delivery: MutationDelivery): boolean {
    return (
      proof !== null &&
      typeof proof === 'object' &&
      Object.keys(proof).sort().join('\u0000') ===
        [
          'authorityGeneration',
          'durableDeliveryId',
          'eventHash',
          'journalHash',
          'operationId',
          'requestHash',
        ]
          .sort()
          .join('\u0000') &&
      proof.operationId === delivery.operationId &&
      proof.journalHash === delivery.journalHash &&
      proof.requestHash === delivery.requestHash &&
      proof.eventHash === delivery.eventHash &&
      proof.authorityGeneration === delivery.authorityGeneration &&
      HASH_PATTERN.test(proof.journalHash) &&
      HASH_PATTERN.test(proof.requestHash) &&
      HASH_PATTERN.test(proof.eventHash) &&
      HASH_PATTERN.test(proof.durableDeliveryId)
    );
  }

  private assertCanonicalPostcondition(
    journal: PreparedJournal | CommittedJournal,
    childAuthorityLease: ChildAuthorityLease,
  ): void {
    const goal = readGoalRecord(this.options.paths, journal.goalId);
    if (
      !goal ||
      goal.revision !== journal.plannedRevision ||
      hashJson(goal) !== journal.plannedGoalHash
    ) {
      throw new MutationCoordinatorError(
        'sequencer_commit_unproven',
        'Canonical Goal postcondition is not durable',
      );
    }
    const owners = this.readChildTargetOwners(childAuthorityLease);
    for (const child of journal.children) {
      this.validateChildPath(child.filePath);
      const content = this.readChildContent(child.filePath);
      if (content === null) {
        throw new MutationCoordinatorError(
          'sequencer_commit_unproven',
          `Canonical child postcondition is missing for ${child.filePath}`,
        );
      }
      if (
        hash(content) !== child.hash ||
        (child.store !== 'repository' &&
          owners.get(this.childTargetKey(child.store, child.relativePath)) !== journal.goalId)
      ) {
        throw new MutationCoordinatorError(
          'sequencer_commit_unproven',
          `Canonical child postcondition failed for ${child.filePath}`,
        );
      }
      this.parseCanonicalChildContent(child.store, content, journal.goalId);
    }
  }

  private recoverGoalLocked(
    goalId: string,
    verifiedRecovery?: Readonly<{
      verifyPostcondition: (binding: PreparedCleanupRecoveryBinding) => boolean;
    }>,
  ): boolean {
    return this.withIngressLock(() => {
      this.recoverIngressHolesLocked();
      this.ensureJournalIndex(goalId);
      const journals = this.goalJournalPaths(goalId).map((snapshot) => snapshot.journal);
      const childPaths = journals.flatMap((journal) =>
        journal.state === 'rejected' ? [] : journal.children.map((child) => child.filePath),
      );
      for (const journal of journals) {
        if (journal.state !== 'prepared') {
          this.#operationPlanners.delete(
            this.plannerBindingKey({
              goalId: journal.goalId,
              operationId: journal.operationId,
              requestHash: journal.requestHash,
            }),
          );
        }
      }
      const postconditionRequired = this.withChildTransactionLocks(childPaths, (lease) =>
        this.recoverGoalWithChildLocks(goalId, journals, lease, verifiedRecovery),
      );
      // Recovery may publish new bytes. Authenticate a fresh complete pass,
      // never reuse the pre-recovery snapshot for these terminal checks.
      const recoveredByOperation = new Map(
        this.goalJournalPaths(goalId).map(({ journal }) => [journal.operationId, journal]),
      );
      for (const journal of journals) {
        const recovered = recoveredByOperation.get(journal.operationId);
        if (recovered !== undefined && terminalOutcome(recovered, true) !== null) {
          this.#operationPlanners.delete(
            this.plannerBindingKey({
              goalId: journal.goalId,
              operationId: journal.operationId,
              requestHash: journal.requestHash,
            }),
          );
        }
      }
      return postconditionRequired;
    });
  }

  private reauthorizePrepared(journal: PreparedJournal, current: GoalRecord | null): void {
    const entry = this.readIngressEntries().find(
      (candidate) =>
        candidate.intent.ingressSeq === journal.ingressSeq &&
        candidate.intent.operationId === journal.operationId &&
        candidate.intent.goalId === journal.goalId,
    );
    if (
      entry === undefined ||
      entry.requestHash !== journal.requestHash ||
      entry.actorReceiptDigest !== journal.actorReceiptDigest ||
      hashJson(entry.intent.actorContext) !== hashJson(journal.actorContext) ||
      hashJson(mutationOperationReference(entry.intent, entry.intent.actorContext)) !==
        hashJson(journal.operationReference)
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Prepared operation ${journal.operationId} has no exact authenticated ingress receipt`,
      );
    }
    const expectedPrincipalId =
      current !== null && journal.actorContext.actorKind === 'coordinator'
        ? (current.coordinatorBinding.coordinatorAgentId ?? undefined)
        : undefined;
    const verified = this.options.actorAuthority.verify(
      journal.actorContext,
      actorVerificationScope({
        goalId: journal.goalId,
        allowedOperation: journal.operationReference.allowedOperation,
        operationId: journal.operationId,
        currentBindingGeneration:
          current === null
            ? journal.actorContext.bindingGeneration
            : this.bindingGeneration(current, journal.actorContext),
        requestHash: journal.requestHash,
        expectedPrincipalId,
        allowOperationReplay: true,
      }),
    );
    if (
      verified.attestationDigest !== journal.actorReceiptDigest ||
      verified.context.bindingGeneration !== journal.authorityGeneration
    ) {
      throw new ActorContextError(
        'actor_generation_revoked',
        'Prepared operation authorization receipt is not current',
      );
    }
    if (current === null) {
      const planned = stampGoalRecordInitialState(
        entry.intent.payload,
        journal.operationReference,
        'mutation.goal',
      );
      if (
        !this.isAbsentBaseCreationJournal(journal) ||
        journal.children.length !== 0 ||
        hashJson(planned) !== journal.plannedGoalHash
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Prepared absent-base creation no longer matches its authenticated ingress payload',
        );
      }
    }
    if (current !== null) {
      try {
        this.validateGoalOperationPolicy(
          current,
          journal.plannedGoal,
          entry.intent,
          verified.context,
        );
        this.validateGoalControlMutation(current, journal.plannedGoal,
          journal.children.map((child) => ({ ...child, expectedHash: child.previousHash })),
          entry.intent, verified.context);
        this.validateRuntimeOwnerMutation(current, journal.plannedGoal,
          journal.children.map((child) => ({ ...child, expectedHash: child.previousHash })), entry.intent);
      } catch (error) {
        if (!(error instanceof MutationCoordinatorError)
          || !['planned_goal_invalid', 'unsafe_child_write'].includes(error.code))
          throw error;
        throw new MutationPolicyDenial(error.code, error.message);
      }
    }
    this.options.authorize?.(current ?? journal.plannedGoal, verified.context, entry.intent);
  }

  private recoverGoalWithChildLocks(
    goalId: string,
    journals: readonly MutationJournal[],
    childAuthorityLease: ChildAuthorityLease,
    verifiedRecovery?: Readonly<{
      verifyPostcondition: (binding: PreparedCleanupRecoveryBinding) => boolean;
    }>,
  ): boolean {
    const recoveryGoalIds = this.discoverChildTargetReservationGoalIdsReadOnly();
    const scopedGlobalRecovery = recoveryGoalIds.length === 1 && recoveryGoalIds[0] === goalId;
    const recoveryOwners = this.readChildTargetOwners(childAuthorityLease, scopedGlobalRecovery);
    const prepared = this.validateJournalHistory(
      goalId,
      journals,
      childAuthorityLease,
      recoveryOwners,
    );
    const recoverTerminalHistory = (): void => {
      for (const journal of journals) {
        if (journal.state === 'rejected') this.abortCanonicalReservationForRejected(journal);
      }
      for (const journal of journals) {
        if (journal.state !== 'committed') continue;
        {
          const sequencer = this.options.eventSequencer;
          const event: MutationEvent = {
            operationId: journal.operationId,
            goalId: journal.goalId,
            ingressSeq: journal.ingressSeq,
            baseRevision: journal.baseRevision,
            plannedRevision: journal.plannedRevision,
            plannedGoalHash: journal.plannedGoalHash,
            requestHash: journal.requestHash,
            operationReference: journal.operationReference,
            authorityGeneration: journal.authorityGeneration,
            event: journal.event,
          };
          if (!sequencer.verifyCommit(event, journal.sequencerCommitProof)) {
            throw new MutationCoordinatorError(
              'sequencer_commit_unproven',
              'Stored sequencer commit proof is not durable',
            );
          }
          if (
            journal.replayedAt !== null &&
            !sequencer.verifyDelivery(
              this.deliveryFor(journal),
              journal.deliveryProof as MutationDeliveryProof,
            )
          ) {
            throw new MutationCoordinatorError(
              'delivery_unproven',
              'Stored delivery proof is not durable',
            );
          }
        }
        if (journal.replayedAt === null) this.replay(journal, childAuthorityLease);
      }
    };

    if (prepared === null) {
      recoverTerminalHistory();
      return false;
    }
    const current = readGoalRecord(this.options.paths, goalId);
    const oldPointer =
      current === null
        ? this.isAbsentBaseCreationJournal(prepared)
        : current.revision === prepared.baseRevision && hashJson(current) === prepared.baseGoalHash;
    const newPointer =
      current !== null &&
      current.revision === prepared.plannedRevision &&
      hashJson(current) === prepared.plannedGoalHash;
    if (!oldPointer && !newPointer) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Prepared operation ${prepared.operationId} matches neither the old nor planned Goal pointer`,
      );
    }

    if (prepared.operationReference.allowedOperation === 'complete_cleanup') {
      if (verifiedRecovery === undefined) return true;
      const abortChangedPostcondition = (): false => {
        if (newPointer) {
          const prior = [...journals]
            .reverse()
            .find(
              (journal): journal is CommittedJournal =>
                journal.state === 'committed' &&
                journal.plannedRevision === prepared.baseRevision &&
                journal.plannedGoalHash === prepared.baseGoalHash,
            );
          if (prior === undefined || hashJson(prior.plannedGoal) !== prepared.baseGoalHash) {
            throw new MutationCoordinatorError(
              'journal_corrupt',
              `Prepared cleanup ${prepared.operationId} lacks its exact prior Goal pointer`,
            );
          }
          writeCanonicalJsonFileAtomic(
            resolveGoalPath(this.options.paths, goalId),
            prior.plannedGoal,
            validateGoalRecord,
          );
          const restoredGoal = readGoalRecord(this.options.paths, goalId);
          if (
            restoredGoal === null ||
            restoredGoal.revision !== prepared.baseRevision ||
            hashJson(restoredGoal) !== prepared.baseGoalHash
          ) {
            throw new MutationCoordinatorError(
              'journal_corrupt',
              `Prepared cleanup ${prepared.operationId} failed to restore its prior Goal pointer`,
            );
          }
        }
        this.quarantinePreparedChildren(prepared);
        this.abortPrepared(
          prepared,
          prepared.baseRevision,
          'cleanup_postcondition_changed',
          childAuthorityLease,
        );
        recoverTerminalHistory();
        return false;
      };
      const ingress = this.readIngressEntries().find(
        (entry): entry is IngressEntry =>
          entry.kind === 'mutation_intent' &&
          entry.intent.goalId === prepared.goalId &&
          entry.intent.operationId === prepared.operationId &&
          entry.requestHash === prepared.requestHash,
      );
      if (ingress === undefined) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Prepared cleanup completion lacks its exact durable ingress payload',
        );
      }
      const payload = JSON.parse(JSON.stringify(ingress.intent.payload)) as JsonValue;
      if (
        payload === null ||
        typeof payload !== 'object' ||
        Array.isArray(payload) ||
        !HASH_PATTERN.test(String(payload.physicalReceiptSha256)) ||
        !HASH_PATTERN.test(String(payload.observedSha256))
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Prepared cleanup completion lacks immutable receipt or observed hashes',
        );
      }
      const cleanupRecoveryBinding = deepFreeze({
        operationId: prepared.operationId,
        requestHash: prepared.requestHash,
        payloadHash: hashJson(payload),
        physicalReceiptSha256: String(payload.physicalReceiptSha256),
        observedSha256: String(payload.observedSha256),
        payload,
      }) satisfies PreparedCleanupRecoveryBinding;
      if (verifiedRecovery.verifyPostcondition(cleanupRecoveryBinding) !== true) {
        return abortChangedPostcondition();
      }
      if (oldPointer) {
        try {
          this.reauthorizePrepared(prepared, current);
        } catch (error) {
          if (!(error instanceof ActorContextError) && !(error instanceof MutationPolicyDenial))
            throw error;
          this.quarantinePreparedChildren(prepared);
          this.abortPrepared(prepared, current?.revision ?? 0, error.code, childAuthorityLease);
          recoverTerminalHistory();
          return false;
        }
      }
      if (oldPointer && prepared.completionProof !== null) {
        try {
          this.quarantinePreparedChildren(prepared);
          this.commitPrepared(prepared, true, childAuthorityLease);
        } catch (error) {
          const abortable =
            (error instanceof MutationCoordinatorError && error.code === 'planned_goal_invalid') ||
            error instanceof ActorContextError;
          if (!abortable) throw error;
          this.quarantinePreparedChildren(prepared);
          this.abortPrepared(
            prepared,
            current?.revision ?? 0,
            'completion_revalidation_failed',
            childAuthorityLease,
          );
        }
        recoverTerminalHistory();
        return false;
      }
      if (oldPointer) this.quarantinePreparedChildren(prepared);
      if (verifiedRecovery.verifyPostcondition(cleanupRecoveryBinding) !== true) {
        return abortChangedPostcondition();
      }
      this.commitPrepared(prepared, true, childAuthorityLease);
      recoverTerminalHistory();
      return false;
    }

    recoverTerminalHistory();
    if (oldPointer) {
      try {
        this.reauthorizePrepared(prepared, current);
      } catch (error) {
        if (!(error instanceof ActorContextError) && !(error instanceof MutationPolicyDenial))
          throw error;
        this.quarantinePreparedChildren(prepared);
        this.abortPrepared(prepared, current?.revision ?? 0, error.code, childAuthorityLease);
        return false;
      }
    }
    if (oldPointer && prepared.completionProof !== null) {
      try {
        this.quarantinePreparedChildren(prepared);
        this.commitPrepared(prepared, true, childAuthorityLease);
      } catch (error) {
        const abortable =
          (error instanceof MutationCoordinatorError && error.code === 'planned_goal_invalid') ||
          error instanceof ActorContextError;
        if (!abortable) throw error;
        this.quarantinePreparedChildren(prepared);
        this.abortPrepared(
          prepared,
          current?.revision ?? 0,
          'completion_revalidation_failed',
          childAuthorityLease,
        );
      }
      return false;
    }
    if (oldPointer) this.quarantinePreparedChildren(prepared);
    this.commitPrepared(prepared, true, childAuthorityLease);
    return false;
  }

  private validateJournalHistory(
    goalId: string,
    journals: readonly MutationJournal[],
    childAuthorityLease?: ChildAuthorityLease,
    recoveryOwners?: ReadonlyMap<string, string>,
  ): PreparedJournal | null {
    const ingressBySequence = new Map(
      this.readIngressEntries()
        .filter((entry): entry is IngressEntry => entry.kind === 'mutation_intent')
        .map((entry) => [entry.intent.ingressSeq, entry] as const),
    );
    const orderedHistory = [...journals].sort((left, right) =>
      toBigInt(left.ingressSeq) < toBigInt(right.ingressSeq) ? -1 : 1,
    );
    let priorIngress = 0n;
    for (const journal of orderedHistory) {
      const ingress = toBigInt(journal.ingressSeq);
      const entry = ingressBySequence.get(journal.ingressSeq);
      const durableAuthorityMismatch =
        entry !== undefined &&
        journal.state !== 'rejected' &&
        (entry.actorReceiptDigest !== journal.actorReceiptDigest ||
          hashJson(entry.intent.actorContext) !== hashJson(journal.actorContext) ||
          hashJson(mutationOperationReference(entry.intent, entry.intent.actorContext)) !==
            hashJson(journal.operationReference));
      if (
        ingress <= priorIngress ||
        entry === undefined ||
        entry.intent.goalId !== goalId ||
        entry.intent.operationId !== journal.operationId ||
        entry.requestHash !== journal.requestHash ||
        durableAuthorityMismatch
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Goal journal history is not bound to durable ingress at ${journal.operationId}`,
        );
      }
      priorIngress = ingress;
      if (
        journal.state !== 'rejected' &&
        journal.operationReference.allowedOperation === 'create_goal'
      ) {
        if (
          journal.baseRevision !== 0 ||
          journal.baseGoalHash !== hashJson(null) ||
          journal.plannedRevision !== 0 ||
          journal.children.length !== 0 ||
          entry.intent.allowedOperation !== 'create_goal' ||
          hashJson(
            stampGoalRecordInitialState(
              entry.intent.payload,
              journal.operationReference,
              'mutation.payload',
            ),
          ) !== journal.plannedGoalHash
        ) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            `Goal creation journal ${journal.operationId} has invalid absent-base authority`,
          );
        }
        validateGoalRecordInitialState(
          journal.plannedGoal,
          journal.operationReference,
          'mutation.goal',
        );
      }
    }
    const mutations = journals
      .filter(
        (journal): journal is PreparedJournal | CommittedJournal => journal.state !== 'rejected',
      )
      .sort((left, right) => {
        const revisionDifference = left.baseRevision - right.baseRevision;
        if (revisionDifference !== 0) return revisionDifference;
        const leftCreation = this.isAbsentBaseCreationJournal(left);
        const rightCreation = this.isAbsentBaseCreationJournal(right);
        if (leftCreation !== rightCreation) return leftCreation ? -1 : 1;
        return toBigInt(left.ingressSeq) < toBigInt(right.ingressSeq) ? -1 : 1;
      });
    let prior: PreparedJournal | CommittedJournal | undefined;
    let prepared: PreparedJournal | null = null;
    const latestCommittedChildren = new Map<string, JournalChild>();

    for (const journal of mutations) {
      if (this.isAbsentBaseCreationJournal(journal) && prior !== undefined) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Goal creation journal ${journal.operationId} is not the root authority`,
        );
      }
      if (prior !== undefined) {
        if (
          journal.baseRevision !== prior.plannedRevision ||
          journal.baseGoalHash !== prior.plannedGoalHash
        ) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            `Goal journal revision chain is discontinuous at ${journal.operationId}`,
          );
        }
        if (prior.state === 'prepared') {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'A prepared Goal journal is not the end of its revision chain',
          );
        }
      }
      if (
        journal.completionProof === null &&
        ((prior !== undefined && this.journalIntroducesCompletion(journal, prior.plannedGoal)) ||
          (prior === undefined && this.journalIntroducesCompletion(journal, journal.plannedGoal)))
      ) {
        throw new MutationCoordinatorError(
          'planned_goal_invalid',
          `Goal journal completion ${journal.operationId} is missing completionProof`,
        );
      }
      for (const child of journal.children) {
        const previous = latestCommittedChildren.get(child.filePath);
        if (
          previous !== undefined &&
          (child.store === 'repository'
            ? child.previousContent === null ||
              !this.repositoryContentDescendsFrom(previous.content, child.previousContent) ||
              child.previousOwnerGoalId !== null
            : child.previousHash !== previous.hash ||
              child.previousContent !== previous.content ||
              child.previousOwnerGoalId !== journal.goalId)
        ) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            `Goal journal child chain is discontinuous for ${child.filePath}`,
          );
        }
        if (journal.state === 'committed') latestCommittedChildren.set(child.filePath, child);
      }
      if (journal.state === 'prepared') {
        if (prepared !== null) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Goal journal has multiple prepared revisions',
          );
        }
        prepared = journal;
      }
      prior = journal;
    }

    const current = readGoalRecord(this.options.paths, goalId);
    if (current === null) {
      if (
        mutations.length > 0 &&
        (mutations.length !== 1 || prepared === null || !this.isAbsentBaseCreationJournal(prepared))
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Absent Goal ${goalId} has non-recoverable mutation history`,
        );
      }
      return prepared;
    }
    if (
      (mutations.length === 0 && current.revision !== 0) ||
      (mutations.length > 0 && mutations[0].baseRevision !== 0)
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Goal journal revision history is incomplete',
      );
    }

    const latestCommitted = [...mutations]
      .reverse()
      .find((journal): journal is CommittedJournal => journal.state === 'committed');
    const oldPreparedPointer =
      prepared !== null &&
      current.revision === prepared.baseRevision &&
      hashJson(current) === prepared.baseGoalHash;
    const newPreparedPointer =
      prepared !== null &&
      current.revision === prepared.plannedRevision &&
      hashJson(current) === prepared.plannedGoalHash;
    if (prepared !== null) {
      if (!oldPreparedPointer && !newPreparedPointer) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Prepared operation ${prepared.operationId} matches neither the old nor planned Goal pointer`,
        );
      }
    } else if (
      latestCommitted !== undefined &&
      (current.revision !== latestCommitted.plannedRevision ||
        hashJson(current) !== latestCommitted.plannedGoalHash)
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Current Goal does not match the latest committed journal',
      );
    }

    const preparedChildren = new Map(
      (prepared?.children ?? []).map((child) => [child.filePath, child] as const),
    );
    for (const [filePath, child] of latestCommittedChildren) {
      const pending = preparedChildren.get(filePath);
      const content = this.readChildContent(filePath);
      const currentHash = content === null ? null : hash(content);
      if (pending !== undefined && oldPreparedPointer) {
        if (currentHash !== pending.previousHash && currentHash !== pending.hash) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            `Current child does not match its journal chain: ${filePath}`,
          );
        }
      } else {
        const expectedHash =
          pending !== undefined && newPreparedPointer ? pending.hash : child.hash;
        const repositoryDescendant =
          pending === undefined &&
          child.store === 'repository' &&
          content !== null &&
          this.repositoryContentDescendsFrom(child.content, content);
        if (currentHash !== expectedHash && !repositoryDescendant) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            `Current child does not match its latest committed journal: ${filePath}`,
          );
        }
      }
    }
    if (prepared !== null) {
      for (const child of prepared.children) {
        if (latestCommittedChildren.has(child.filePath)) continue;
        const content = this.readChildContent(child.filePath);
        const currentHash = content === null ? null : hash(content);
        const validHashes = oldPreparedPointer
          ? new Set([child.previousHash, child.hash])
          : new Set([child.hash]);
        if (!validHashes.has(currentHash)) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            `Prepared child is outside its journal chain: ${child.filePath}`,
          );
        }
      }
    }
    const owners =
      recoveryOwners ??
      (childAuthorityLease === undefined
        ? this.readChildTargetOwnersReadOnly()
        : this.readChildTargetOwners(childAuthorityLease));
    for (const child of latestCommittedChildren.values()) {
      const owner = owners.get(this.childTargetKey(child.store, child.relativePath)) ?? null;
      if (
        (child.store === 'repository' && owner !== null) ||
        (child.store !== 'repository' && owner !== goalId)
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Committed child target ownership does not match its authority model: ${child.filePath}`,
        );
      }
    }
    if (prepared !== null) {
      for (const child of prepared.children) {
        const owner = owners.get(this.childTargetKey(child.store, child.relativePath)) ?? null;
        const validOwners =
          child.store === 'repository'
            ? new Set<string | null>([null])
            : new Set<string | null>(
                oldPreparedPointer
                  ? [child.previousOwnerGoalId, prepared.goalId]
                  : [prepared.goalId],
              );
        if (!validOwners.has(owner)) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            `Prepared child target ownership is outside its authority model: ${child.filePath}`,
          );
        }
      }
    }
    return prepared;
  }

  private withPinnedGoalJournalDirectory<T>(
    goalId: string,
    create: boolean,
    action: (
      directory: string,
      assertPinned: () => void,
      authority: PinnedGoalJournalAuthority,
    ) => T,
  ): T {
    this.getCompositionIdentity();
    const rootDescriptor = fs.openSync(
      this.journalRootIdentity.path,
      fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | fs.constants.O_NOFOLLOW,
    );
    let directoryDescriptor: number | undefined;
    let result: T | undefined;
    let failure: unknown;
    try {
      const root = fs.fstatSync(rootDescriptor);
      if (
        !root.isDirectory() ||
        root.dev !== this.journalRootIdentity.dev ||
        root.ino !== this.journalRootIdentity.ino
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Canonical journal root descriptor identity changed',
        );
      }
      const directory = path.join(
        this.journalRootIdentity.path,
        path.basename(resolveGoalJournalDir(this.options.paths, goalId)),
      );
      if (create) {
        try {
          fs.mkdirSync(directory);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
      directoryDescriptor = fs.openSync(
        directory,
        fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | fs.constants.O_NOFOLLOW,
      );
      const pinned = fs.fstatSync(directoryDescriptor);
      if (!pinned.isDirectory()) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Goal journal directory is not canonical for ${goalId}`,
        );
      }
      const assertPinned = (): void => {
        this.getCompositionIdentity();
        const currentRoot = fs.fstatSync(rootDescriptor);
        const current = fs.fstatSync(directoryDescriptor as number);
        const named = fs.lstatSync(directory);
        if (
          !currentRoot.isDirectory() ||
          currentRoot.dev !== this.journalRootIdentity.dev ||
          currentRoot.ino !== this.journalRootIdentity.ino ||
          !current.isDirectory() ||
          current.dev !== pinned.dev ||
          current.ino !== pinned.ino ||
          !named.isDirectory() ||
          named.isSymbolicLink() ||
          named.dev !== pinned.dev ||
          named.ino !== pinned.ino
        ) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            `Goal journal directory identity changed for ${goalId}`,
          );
        }
      };
      assertPinned();
      const authority: PinnedGoalJournalAuthority = Object.freeze({
        directory,
        list: () => {
          const result = journalDescriptorBroker(directoryDescriptor as number, 'list');
          if (
            !Array.isArray(result.names) ||
            result.names.some((name) => typeof name !== 'string')
          ) {
            throw new Error('journal descriptor broker returned invalid directory entries');
          }
          return result.names as string[];
        },
        read: (filename) => {
          const result = journalDescriptorBroker(directoryDescriptor as number, 'read', filename);
          if (result.exists === false) return null;
          if (result.exists !== true || !Buffer.isBuffer(result.content)) {
            throw new Error('journal descriptor broker returned invalid journal bytes');
          }
          return result.content;
        },
        readBatch: (filenames) => {
          const result = journalDescriptorBroker(
            directoryDescriptor as number, 'batch_read', undefined, JSON.stringify(filenames),
          );
          if (!Array.isArray(result.files) || result.files.length !== filenames.length) {
            throw new Error('journal descriptor broker returned an invalid batch');
          }
          const files = new Map<string, Buffer | null | true>();
          for (const [position, item] of result.files.entries()) {
            if (!Array.isArray(item) || item.length !== 2 || item[0] !== filenames[position]) {
              throw new Error('journal descriptor broker returned an invalid batch identity');
            }
            const [name, value] = item;
            if (value === null || value === true) files.set(name, value);
            else if (typeof value === 'string') {
              const content = Buffer.from(value, 'base64');
              if (content.toString('base64') !== value) {
                throw new Error('journal descriptor broker returned invalid batch bytes');
              }
              files.set(name, content);
            } else throw new Error('journal descriptor broker returned an invalid batch value');
          }
          return files;
        },
        atomicWrite: (filename, content) => {
          const result = journalDescriptorBroker(
            directoryDescriptor as number,
            'atomic',
            filename,
            content,
          );
          if (result.written !== true) {
            throw new Error('journal descriptor broker did not confirm publication');
          }
        },
        fsync: () => {
          this.crash('before_journal_descriptor_fsync');
          const fsyncResult = journalDescriptorBroker(directoryDescriptor as number, 'fsync');
          if (fsyncResult.synced !== true) {
            throw new Error('journal descriptor broker did not confirm directory durability');
          }
          this.crash('after_journal_descriptor_fsync');
        },
      });
      result = action(directory, assertPinned, authority);
      assertPinned();
    } catch (error) {
      failure =
        error instanceof MutationCoordinatorError ||
        (error instanceof AggregateError && error.cause instanceof MutationCoordinatorError)
          ? error
          : Object.assign(
              new MutationCoordinatorError(
                'journal_corrupt',
                `Cannot establish pinned Goal journal directory for ${goalId}: ${String(error)}`,
              ),
              { cause: error },
            );
    }
    const cleanupFailures: unknown[] = [];
    for (const descriptor of [directoryDescriptor, rootDescriptor]) {
      if (descriptor === undefined) continue;
      try {
        fs.closeSync(descriptor);
      } catch (cleanupError) {
        cleanupFailures.push(cleanupError);
      }
    }
    failure = combineFailures(
      failure,
      cleanupFailures,
      `Pinned Goal journal operation and cleanup failed for ${goalId}`,
    );
    if (failure !== undefined) throw failure;
    return result as T;
  }

  private goalJournalPaths(
    goalId: string,
  ): Array<{ filePath: string; content: Buffer; contentHash: string; journal: MutationJournal }> {
    const index = this.readJournalIndex(goalId);
    return this.withPinnedGoalJournalDirectory(
      goalId,
      false,
      (directory, _assertPinned, authority) => {
        const names = authority.list();
        const journalNames: string[] = [];
        for (const name of names) {
          if (JOURNAL_FILENAME_PATTERN.test(name)) {
            journalNames.push(name);
            continue;
          }
          if (!JOURNAL_AUXILIARY_FILENAME_PATTERN.test(name)) {
            throw new MutationCoordinatorError(
              'journal_corrupt',
              'Goal journal directory contains an invalid journal filename',
            );
          }
        }
        const indexedPaths = index.entries.map((entry) =>
          path.join(
            directory,
            path.basename(resolveGoalJournalPath(this.options.paths, goalId, entry.operationId)),
          ),
        );
        const discoveredPaths = journalNames.map((name) => path.join(directory, name)).sort();
        if (
          indexedPaths.length !== discoveredPaths.length ||
          [...indexedPaths]
            .sort()
            .some((filePath, position) => filePath !== discoveredPaths[position])
        ) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            `Goal journal identity does not match its canonical path or durable index for ${goalId}`,
          );
        }
        const snapshots: Array<{
          filePath: string;
          content: Buffer;
          contentHash: string;
          journal: MutationJournal;
        }> = [];
        const contents = this.readGoalJournalBatch(authority, indexedPaths.map((filePath) => path.basename(filePath)));
        for (const [position, entry] of index.entries.entries()) {
          const filePath = indexedPaths[position]!;
          const content = contents.get(path.basename(filePath))!;
          if (content === null) {
            throw new MutationCoordinatorError('journal_corrupt', 'Indexed Goal journal is missing from its snapshot');
          }
          const snapshot = this.readJournalSnapshotAtCanonicalPath(
            goalId,
            filePath,
            authority,
            content,
          );
          if (
            entry.publicationState !== 'materialized' ||
            entry.journalHash !== snapshot.contentHash
          ) {
            throw new MutationCoordinatorError(
              'journal_corrupt',
              `Goal journal publication is not durable for ${entry.operationId}`,
            );
          }
          if (
            entry.journalState === null ||
            snapshot.journal.state !== entry.journalState ||
            snapshot.journal.ingressSeq !== entry.ingressSeq ||
            snapshot.journal.requestHash !== entry.requestHash
          ) {
            throw new MutationCoordinatorError(
              'journal_corrupt',
              `Goal journal does not match its durable index identity for ${entry.operationId}`,
            );
          }
          snapshots.push({ filePath: indexedPaths[position]!, ...snapshot });
        }
        return snapshots;
      },
    );
  }

  private journalIndexPath(goalId: string): string {
    return `${resolveGoalLockPath(this.options.paths, goalId)}.journals.json`;
  }

  private journalAuthorityPath(goalId: string): string {
    return path.join(this.options.paths.baseDir, 'journal-authority', `v1-${hash(goalId)}.json`);
  }
  private journalAuthorityReceiptsDir(goalId: string): string {
    return path.join(this.options.paths.baseDir, 'journal-authority-history', `v1-${hash(goalId)}`);
  }

  private journalAuthorityReceiptPath(
    goalId: string,
    generation: number,
    indexHash: string,
  ): string {
    return path.join(
      this.journalAuthorityReceiptsDir(goalId),
      `v1-${generation}-${indexHash}.json`,
    );
  }

  private writeJournalAuthorityReceipt(
    goalId: string,
    generation: number,
    indexHash: string,
  ): void {
    const receipt: JournalAuthorityReceipt = {
      schemaVersion: 1,
      kind: 'goal_mutation_journal_authority_receipt',
      goalId,
      generation,
      indexHash,
    };
    fs.mkdirSync(this.journalAuthorityReceiptsDir(goalId), { recursive: true });
    const receiptPath = this.journalAuthorityReceiptPath(goalId, generation, indexHash);
    const content = `${JSON.stringify(receipt, null, 2)}\n`;
    durableWrite(
      receiptPath,
      content,
      true,
      path.join(
        this.journalAuthorityReceiptsDir(goalId),
        `.receipt-${generation}-${indexHash}-v1-${hash(content)}.tmp`,
      ),
    );
  }

  private readJournalAuthorityReceipts(
    goalId: string,
    recoverTemporaries = true,
  ): JournalAuthorityReceipt[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.journalAuthorityReceiptsDir(goalId)).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    if (recoverTemporaries)
      for (const name of [...names]) {
        const temporary = /^\.receipt-(0|[1-9]\d*)-([0-9a-f]{64})-v1-([0-9a-f]{64})\.tmp$/.exec(
          name,
        );
        if (temporary === null) continue;
        const temporaryPath = path.join(this.journalAuthorityReceiptsDir(goalId), name);
        const content = fsyncReadStableNoFollow(temporaryPath);
        if (hash(content) !== temporary[3]) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            `Goal journal authority receipt temporary hash is invalid for ${goalId}`,
          );
        }
        const receipt = JSON.parse(content) as JournalAuthorityReceipt;
        if (
          receipt.schemaVersion !== 1 ||
          receipt.kind !== 'goal_mutation_journal_authority_receipt' ||
          receipt.goalId !== goalId ||
          receipt.generation !== Number(temporary[1]) ||
          receipt.indexHash !== temporary[2]
        ) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            `Goal journal authority receipt temporary identity is invalid for ${goalId}`,
          );
        }
        const targetPath = this.journalAuthorityReceiptPath(
          goalId,
          receipt.generation,
          receipt.indexHash,
        );
        const existing = readJson(targetPath);
        if (existing === null) fs.linkSync(temporaryPath, targetPath);
        else if (hashJson(existing) !== hashJson(receipt)) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            `Goal journal authority receipt temporary conflicts for ${goalId}`,
          );
        }
        fs.unlinkSync(temporaryPath);
        fsyncDirectory(this.journalAuthorityReceiptsDir(goalId));
      }
    names = fs.readdirSync(this.journalAuthorityReceiptsDir(goalId)).sort();
    const receipts = names.map((name) => {
      const match = /^v1-(0|[1-9]\d*)-([0-9a-f]{64})\.json$/.exec(name);
      if (match === null) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Goal journal authority history contains unknown residue for ${goalId}`,
        );
      }
      const value = readJson(path.join(this.journalAuthorityReceiptsDir(goalId), name));
      if (
        value === null ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        Object.keys(value).sort().join('\u0000') !==
          ['generation', 'goalId', 'indexHash', 'kind', 'schemaVersion'].sort().join('\u0000')
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Goal journal authority receipt is malformed for ${goalId}`,
        );
      }
      const receipt = value as unknown as JournalAuthorityReceipt;
      if (
        receipt.schemaVersion !== 1 ||
        receipt.kind !== 'goal_mutation_journal_authority_receipt' ||
        receipt.goalId !== goalId ||
        receipt.generation !== Number(match[1]) ||
        receipt.indexHash !== match[2]
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Goal journal authority receipt identity is invalid for ${goalId}`,
        );
      }
      return receipt;
    });
    receipts.sort((left, right) => left.generation - right.generation);
    if (
      receipts[0]?.generation !== 0 ||
      receipts.some(
        (receipt, position) =>
          position > 0 && receipt.generation !== receipts[position - 1].generation + 1,
      )
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Goal journal authority receipt history is incomplete for ${goalId}`,
      );
    }
    return receipts;
  }

  private emptyJournalIndex(goalId: string): JournalIndex {
    return {
      schemaVersion: 3,
      kind: 'goal_mutation_journal_index',
      goalId,
      entries: [],
    };
  }

  private journalIndexHash(index: JournalIndex): string {
    return hashJson(index);
  }

  private parseJournalAuthority(value: unknown, goalId: string): JournalAuthorityHead {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Goal journal authority is missing for ${goalId}`,
      );
    }
    const authority = value as Record<string, unknown>;
    if (
      Object.keys(authority).sort().join('\u0000') !==
        [
          'generation',
          'goalId',
          'indexHash',
          'kind',
          'pendingGeneration',
          'pendingIndexHash',
          'schemaVersion',
        ]
          .sort()
          .join('\u0000') ||
      authority.schemaVersion !== 1 ||
      authority.kind !== 'goal_mutation_journal_authority' ||
      authority.goalId !== goalId ||
      !Number.isSafeInteger(authority.generation) ||
      (authority.generation as number) < 0 ||
      typeof authority.indexHash !== 'string' ||
      !HASH_PATTERN.test(authority.indexHash) ||
      (authority.pendingGeneration === null) !== (authority.pendingIndexHash === null) ||
      (authority.pendingGeneration !== null &&
        (!Number.isSafeInteger(authority.pendingGeneration) ||
          (authority.pendingGeneration as number) !== (authority.generation as number) + 1)) ||
      (authority.pendingIndexHash !== null &&
        (typeof authority.pendingIndexHash !== 'string' ||
          !HASH_PATTERN.test(authority.pendingIndexHash)))
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Goal journal authority is malformed for ${goalId}`,
      );
    }
    return authority as JournalAuthorityHead;
  }

  private parseJournalIndex(value: unknown, goalId: string): JournalIndex {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Durable Goal journal index is missing for ${goalId}`,
      );
    }
    const index = value as Partial<JournalIndex>;
    if (
      Object.keys(index as Record<string, unknown>)
        .sort()
        .join('\u0000') !== ['entries', 'goalId', 'kind', 'schemaVersion'].sort().join('\u0000') ||
      index.schemaVersion !== 3 ||
      index.kind !== 'goal_mutation_journal_index' ||
      index.goalId !== goalId ||
      !Array.isArray(index.entries)
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Durable Goal journal index is malformed for ${goalId}`,
      );
    }

    let priorIngress = 0n;
    const operationIds = new Set<string>();
    const ingressSequences = new Set<string>();
    for (const entryValue of index.entries) {
      if (entryValue === null || typeof entryValue !== 'object' || Array.isArray(entryValue)) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Durable Goal journal index entry is malformed for ${goalId}`,
        );
      }
      const entry = entryValue as Partial<JournalIndexEntry>;
      const stateValid =
        entry.journalState === null ||
        entry.journalState === 'prepared' ||
        entry.journalState === 'committed' ||
        entry.journalState === 'rejected';
      const targetStateValid =
        entry.targetState === null ||
        entry.targetState === 'prepared' ||
        entry.targetState === 'committed' ||
        entry.targetState === 'rejected';
      if (
        Object.keys(entry as Record<string, unknown>)
          .sort()
          .join('\u0000') !==
          [
            'ingressSeq',
            'journalHash',
            'journalState',
            'operationId',
            'publicationState',
            'requestHash',
            'targetHash',
            'targetState',
          ]
            .sort()
            .join('\u0000') ||
        typeof entry.operationId !== 'string' ||
        !UUID_PATTERN.test(entry.operationId) ||
        typeof entry.ingressSeq !== 'string' ||
        toBigInt(expectDecimalUint64(entry.ingressSeq, 'journalIndex.ingressSeq')) <= 0n ||
        typeof entry.requestHash !== 'string' ||
        !HASH_PATTERN.test(entry.requestHash) ||
        (entry.publicationState !== 'reserved' && entry.publicationState !== 'materialized') ||
        !stateValid ||
        !targetStateValid ||
        (entry.journalHash !== null &&
          (typeof entry.journalHash !== 'string' || !HASH_PATTERN.test(entry.journalHash))) ||
        (entry.targetHash !== null &&
          (typeof entry.targetHash !== 'string' || !HASH_PATTERN.test(entry.targetHash))) ||
        (entry.publicationState === 'materialized' &&
          (entry.journalHash === null ||
            entry.journalState === null ||
            entry.targetHash !== null ||
            entry.targetState !== null)) ||
        (entry.publicationState === 'reserved' &&
          (entry.targetHash === null ||
            entry.targetState === null ||
            (entry.journalHash === null) !== (entry.journalState === null)))
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Durable Goal journal index entry is malformed for ${goalId}`,
        );
      }
      const ingress = toBigInt(entry.ingressSeq as DecimalUint64);
      if (
        ingress <= priorIngress ||
        operationIds.has(entry.operationId) ||
        ingressSequences.has(entry.ingressSeq as string)
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Durable Goal journal index order is invalid for ${goalId}`,
        );
      }
      priorIngress = ingress;
      operationIds.add(entry.operationId);
      ingressSequences.add(entry.ingressSeq as string);
    }
    return index as JournalIndex;
  }

  private readJournalAuthority(goalId: string): JournalAuthorityHead {
    let value: unknown | null;
    try {
      value = readJson(this.journalAuthorityPath(goalId));
    } catch (error) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Cannot read Goal journal authority: ${String(error)}`,
      );
    }
    return this.parseJournalAuthority(value, goalId);
  }

  private reconcileJournalAuthority(
    goalId: string,
    index: JournalIndex,
    authority: JournalAuthorityHead,
  ): JournalAuthorityHead {
    const currentHash = this.journalIndexHash(index);
    const receipts = this.readJournalAuthorityReceipts(goalId);
    const latestReceipt = receipts.at(-1);
    if (
      latestReceipt === undefined ||
      latestReceipt.generation < authority.generation ||
      latestReceipt.generation > (authority.pendingGeneration ?? authority.generation) ||
      (latestReceipt.generation === authority.generation &&
        latestReceipt.indexHash !== authority.indexHash) ||
      (latestReceipt.generation === authority.pendingGeneration &&
        latestReceipt.indexHash !== authority.pendingIndexHash)
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Goal journal authority receipt history disagrees with its head for ${goalId}`,
      );
    }
    if (authority.pendingGeneration === null) {
      if (currentHash !== authority.indexHash) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Goal journal index does not match its durable authority for ${goalId}`,
        );
      }
      return authority;
    }

    let reconciled: JournalAuthorityHead;
    let pendingIndexVisible = false;
    if (currentHash === authority.pendingIndexHash) {
      reconciled = {
        ...authority,
        generation: authority.pendingGeneration,
        indexHash: authority.pendingIndexHash,
        pendingGeneration: null,
        pendingIndexHash: null,
      };
      pendingIndexVisible = true;
    } else if (
      currentHash === authority.indexHash &&
      latestReceipt.generation === authority.generation
    ) {
      reconciled = {
        ...authority,
        pendingGeneration: null,
        pendingIndexHash: null,
      };
    } else {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Goal journal authority transition is ambiguous for ${goalId}`,
      );
    }
    if (pendingIndexVisible) {
      try {
        fsyncDirectory(path.dirname(this.journalIndexPath(goalId)));
      } catch (error) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Cannot prove pending Goal journal index directory durability: ${String(error)}`,
        );
      }
      if (latestReceipt.generation === authority.generation) {
        this.writeJournalAuthorityReceipt(
          goalId,
          authority.pendingGeneration as number,
          authority.pendingIndexHash as string,
        );
      }
    }
    durableWriteJson(this.journalAuthorityPath(goalId), reconciled);
    return reconciled;
  }

  private writeJournalIndex(goalId: string, next: JournalIndex): void {
    const validated = this.parseJournalIndex(next, goalId);
    const current = this.readJournalIndex(goalId);
    const authority = this.readJournalAuthority(goalId);
    const reconciled = this.reconcileJournalAuthority(goalId, current, authority);
    const nextHash = this.journalIndexHash(validated);
    if (nextHash === reconciled.indexHash) return;
    const pending: JournalAuthorityHead = {
      ...reconciled,
      pendingGeneration: reconciled.generation + 1,
      pendingIndexHash: nextHash,
    };
    durableWriteJson(this.journalAuthorityPath(goalId), pending);
    durableWriteJson(this.journalIndexPath(goalId), validated);
    this.writeJournalAuthorityReceipt(goalId, pending.pendingGeneration as number, nextHash);
    durableWriteJson(this.journalAuthorityPath(goalId), {
      ...pending,
      generation: pending.pendingGeneration as number,
      indexHash: nextHash,
      pendingGeneration: null,
      pendingIndexHash: null,
    } satisfies JournalAuthorityHead);
  }

  private journalHistoryExists(goalId: string, includeAuthorityReceipts = true): boolean {
    if (includeAuthorityReceipts) {
      try {
        if (fs.readdirSync(this.journalAuthorityReceiptsDir(goalId)).length > 0) return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    const goal = readGoalRecord(this.options.paths, goalId);
    if (goal !== null && goal.revision > 0) return true;
    if (
      this.readIngressEntriesForRecoverySafety().some(
        (entry): entry is IngressEntry =>
          entry.kind === 'mutation_intent' && entry.intent.goalId === goalId,
      )
    ) {
      return true;
    }
    return this.withPinnedGoalJournalDirectory(
      goalId,
      true,
      (_directory, _assertPinned, authority) =>
        authority.list().some((name) => JOURNAL_FILENAME_PATTERN.test(name)),
    );
  }

  private migrateLegacyJournalIndex(goalId: string, value: Record<string, unknown>): JournalIndex {
    let expectedOperationIds: string[];
    if (value.schemaVersion === 1) {
      if (
        Object.keys(value).sort().join('\u0000') !==
          ['goalId', 'kind', 'operationIds', 'schemaVersion'].sort().join('\u0000') ||
        value.kind !== 'goal_mutation_journal_index' ||
        value.goalId !== goalId ||
        !Array.isArray(value.operationIds) ||
        value.operationIds.some(
          (operationId) => typeof operationId !== 'string' || !UUID_PATTERN.test(operationId),
        ) ||
        new Set(value.operationIds).size !== value.operationIds.length
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Legacy Goal journal index is malformed for ${goalId}`,
        );
      }
      expectedOperationIds = value.operationIds as string[];
    } else if (value.schemaVersion === 2) {
      if (
        Object.keys(value).sort().join('\u0000') !==
          ['entries', 'goalId', 'kind', 'schemaVersion'].sort().join('\u0000') ||
        value.kind !== 'goal_mutation_journal_index' ||
        value.goalId !== goalId ||
        !Array.isArray(value.entries)
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Legacy Goal journal index is malformed for ${goalId}`,
        );
      }
      expectedOperationIds = value.entries.map((entry) => {
        if (
          entry === null ||
          typeof entry !== 'object' ||
          Array.isArray(entry) ||
          typeof (entry as Record<string, unknown>).operationId !== 'string'
        ) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            `Legacy Goal journal index entry is malformed for ${goalId}`,
          );
        }
        return (entry as Record<string, unknown>).operationId as string;
      });
    } else {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Unsupported Goal journal index version for ${goalId}`,
      );
    }

    const journals = this.withPinnedGoalJournalDirectory(
      goalId,
      false,
      (pinned, _assertPinned, authority) =>
        authority
          .list()
          .filter((name) => JOURNAL_FILENAME_PATTERN.test(name))
          .map((name) => {
            const filePath = path.join(pinned, name);
            return this.readJournalSnapshotAtCanonicalPath(goalId, filePath, authority);
          }),
    ).sort((left, right) =>
      toBigInt(left.journal.ingressSeq) < toBigInt(right.journal.ingressSeq) ? -1 : 1,
    );
    const discoveredIds = journals.map(({ journal }) => journal.operationId).sort();
    if (
      expectedOperationIds.length !== discoveredIds.length ||
      [...expectedOperationIds]
        .sort()
        .some((operationId, index) => operationId !== discoveredIds[index])
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Legacy Goal journal index does not match its files for ${goalId}`,
      );
    }
    return {
      schemaVersion: 3,
      kind: 'goal_mutation_journal_index',
      goalId,
      entries: journals.map(({ journal, contentHash }) => ({
        operationId: journal.operationId,
        ingressSeq: journal.ingressSeq,
        requestHash: journal.requestHash,
        publicationState: 'materialized',
        journalHash: contentHash,
        journalState: journal.state,
        targetHash: null,
        targetState: null,
      })),
    };
  }

  private ensureJournalIndex(goalId: string): void {
    const indexPath = this.journalIndexPath(goalId);
    const authorityPath = this.journalAuthorityPath(goalId);
    this.withPinnedGoalJournalDirectory(goalId, true, () => undefined);
    const indexValue = readJson(indexPath);
    const authorityValue = readJson(authorityPath);

    if (indexValue === null && authorityValue === null) {
      if (this.journalHistoryExists(goalId)) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Goal journal authority is corrupt or missing for ${goalId}`,
        );
      }
      const empty = this.emptyJournalIndex(goalId);
      durableWriteJson(
        authorityPath,
        {
          schemaVersion: 1,
          kind: 'goal_mutation_journal_authority',
          goalId,
          generation: 0,
          indexHash: this.journalIndexHash(empty),
          pendingGeneration: null,
          pendingIndexHash: null,
        } satisfies JournalAuthorityHead,
        true,
      );
      this.writeJournalAuthorityReceipt(goalId, 0, this.journalIndexHash(empty));
      this.crash('journal_bootstrap_authority');
      durableWriteJson(indexPath, empty, true);
    } else if (indexValue === null || authorityValue === null) {
      const authority =
        authorityValue === null ? null : this.parseJournalAuthority(authorityValue, goalId);
      const empty = this.emptyJournalIndex(goalId);
      if (
        authority !== null &&
        indexValue === null &&
        authority.generation === 0 &&
        authority.pendingGeneration === null &&
        authority.indexHash === this.journalIndexHash(empty) &&
        !this.journalHistoryExists(goalId, false) &&
        this.readJournalAuthorityReceipts(goalId).length === 1 &&
        this.readJournalAuthorityReceipts(goalId)[0].generation === 0 &&
        this.readJournalAuthorityReceipts(goalId)[0].indexHash === this.journalIndexHash(empty)
      ) {
        durableWriteJson(indexPath, empty, true);
      } else if (
        authorityValue === null &&
        indexValue !== null &&
        typeof indexValue === 'object' &&
        !Array.isArray(indexValue) &&
        ((indexValue as Record<string, unknown>).schemaVersion === 1 ||
          (indexValue as Record<string, unknown>).schemaVersion === 2)
      ) {
        const legacy = indexValue as Record<string, unknown>;
        const migrated = this.migrateLegacyJournalIndex(goalId, legacy);
        const migratedHash = this.journalIndexHash(migrated);
        const pendingAuthority: JournalAuthorityHead = {
          schemaVersion: 1,
          kind: 'goal_mutation_journal_authority',
          goalId,
          generation: 0,
          indexHash: hashJson(legacy),
          pendingGeneration: 1,
          pendingIndexHash: migratedHash,
        };
        durableWriteJson(authorityPath, pendingAuthority, true);
        this.writeJournalAuthorityReceipt(goalId, 0, hashJson(legacy));
        this.crash('journal_migration_authority');
        durableWriteJson(indexPath, migrated);
        this.writeJournalAuthorityReceipt(goalId, 1, migratedHash);
        durableWriteJson(authorityPath, {
          ...pendingAuthority,
          generation: 1,
          indexHash: migratedHash,
          pendingGeneration: null,
          pendingIndexHash: null,
        } satisfies JournalAuthorityHead);
      } else {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Goal journal index and authority disagree for ${goalId}`,
        );
      }
    } else if (
      typeof indexValue === 'object' &&
      !Array.isArray(indexValue) &&
      ((indexValue as Record<string, unknown>).schemaVersion === 1 ||
        (indexValue as Record<string, unknown>).schemaVersion === 2)
    ) {
      const legacy = indexValue as Record<string, unknown>;
      const authority = this.parseJournalAuthority(authorityValue, goalId);
      const migrated = this.migrateLegacyJournalIndex(goalId, legacy);
      const migratedHash = this.journalIndexHash(migrated);
      if (
        authority.generation !== 0 ||
        authority.pendingGeneration !== 1 ||
        authority.indexHash !== hashJson(legacy) ||
        authority.pendingIndexHash !== migratedHash
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Legacy Goal journal migration authority is inconsistent for ${goalId}`,
        );
      }
      durableWriteJson(indexPath, migrated);
      const migrationReceipts = this.readJournalAuthorityReceipts(goalId);
      if (migrationReceipts.length === 0) {
        this.writeJournalAuthorityReceipt(goalId, 0, hashJson(legacy));
      }
      if ((migrationReceipts.at(-1)?.generation ?? 0) < 1) {
        this.writeJournalAuthorityReceipt(goalId, 1, migratedHash);
      }
      durableWriteJson(authorityPath, {
        ...authority,
        generation: authority.pendingGeneration,
        indexHash: migratedHash,
        pendingGeneration: null,
        pendingIndexHash: null,
      } satisfies JournalAuthorityHead);
    }

    this.readJournalIndex(goalId);
    this.reconcileJournalPublications(goalId);
  }

  private readJournalIndex(goalId: string): JournalIndex {
    let value: unknown | null;
    try {
      value = readJson(this.journalIndexPath(goalId));
    } catch (error) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Cannot read Goal journal index: ${String(error)}`,
      );
    }
    const index = this.parseJournalIndex(value, goalId);
    const authority = this.readJournalAuthority(goalId);
    this.reconcileJournalAuthority(goalId, index, authority);
    return index;
  }

  private journalTransitionAllowed(prior: JournalState | null, target: JournalState): boolean {
    if (prior === null) return target === 'prepared' || target === 'rejected';
    if (prior === 'prepared') return target === 'committed' || target === 'rejected';
    if (prior === 'committed') return target === 'committed';
    return prior === 'rejected' && target === 'rejected';
  }

  private journalMatchesIndex(
    journal: MutationJournal,
    entry: JournalIndexEntry,
    state: JournalState,
  ): boolean {
    return (
      journal.operationId === entry.operationId &&
      journal.goalId.length > 0 &&
      journal.ingressSeq === entry.ingressSeq &&
      journal.requestHash === entry.requestHash &&
      journal.state === state
    );
  }

  private reconcileJournalPublications(goalId: string): void {
    const index = this.readJournalIndex(goalId);
    let changed = false;
    const entries: JournalIndexEntry[] = [];
    for (const entry of index.entries) {
      if (entry.publicationState === 'materialized') {
        entries.push(entry);
        continue;
      }
      let filePath = '';
      const snapshot = this.withPinnedGoalJournalDirectory(
        goalId,
        false,
        (directory, _assertPinned, authority) => {
          filePath = path.join(
            directory,
            path.basename(resolveGoalJournalPath(this.options.paths, goalId, entry.operationId)),
          );
          const content = this.readGoalJournalContent(authority, path.basename(filePath));
          if (content === null) {
            if (entry.journalHash === null && entry.journalState === null) return null;
            throw new MutationCoordinatorError(
              'journal_corrupt',
              'Reserved Goal journal is absent from its held directory authority',
            );
          }
          const journalSnapshot = this.readJournalSnapshotAtCanonicalPath(
            goalId,
            filePath,
            authority,
            content,
          );
          authority.fsync();
          return journalSnapshot;
        },
      );
      if (snapshot === null) {
        changed = true;
        continue;
      }
      const { journal, contentHash: observedHash } = snapshot;
      if (
        observedHash === entry.targetHash &&
        entry.targetState !== null &&
        this.journalMatchesIndex(journal, entry, entry.targetState)
      ) {
        entries.push({
          ...entry,
          publicationState: 'materialized',
          journalHash: entry.targetHash,
          journalState: entry.targetState,
          targetHash: null,
          targetState: null,
        });
      } else if (
        observedHash === entry.journalHash &&
        entry.journalState !== null &&
        this.journalMatchesIndex(journal, entry, entry.journalState)
      ) {
        entries.push({
          ...entry,
          publicationState: 'materialized',
          targetHash: null,
          targetState: null,
        });
      } else {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Reserved Goal journal contains an undeclared state transition for ${entry.operationId}`,
        );
      }
      changed = true;
    }
    if (changed) this.writeJournalIndex(goalId, { ...index, entries });
  }

  private reserveJournal(journal: MutationJournal, targetHash: string): void {
    const index = this.readJournalIndex(journal.goalId);
    const position = index.entries.findIndex((entry) => entry.operationId === journal.operationId);
    const prior = position === -1 ? null : index.entries[position];
    if (prior !== null && prior.publicationState !== 'materialized') {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Goal journal reservation is already active for ${journal.operationId}`,
      );
    }
    if (
      prior !== null &&
      (prior.ingressSeq !== journal.ingressSeq || prior.requestHash !== journal.requestHash)
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Goal journal ingress identity changed for ${journal.operationId}`,
      );
    }
    if (!this.journalTransitionAllowed(prior?.journalState ?? null, journal.state)) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Goal journal state transition is invalid for ${journal.operationId}`,
      );
    }
    const reserved: JournalIndexEntry = {
      operationId: journal.operationId,
      ingressSeq: journal.ingressSeq,
      requestHash: journal.requestHash,
      publicationState: 'reserved',
      journalHash: prior?.journalHash ?? null,
      journalState: prior?.journalState ?? null,
      targetHash,
      targetState: journal.state,
    };
    const entries = [...index.entries];
    if (position === -1) entries.push(reserved);
    else entries[position] = reserved;
    entries.sort((left, right) =>
      toBigInt(left.ingressSeq) < toBigInt(right.ingressSeq) ? -1 : 1,
    );
    this.writeJournalIndex(journal.goalId, { ...index, entries });
  }

  private materializeJournal(journal: MutationJournal, journalHash: string): void {
    const index = this.readJournalIndex(journal.goalId);
    const position = index.entries.findIndex((entry) => entry.operationId === journal.operationId);
    const entry = position === -1 ? undefined : index.entries[position];
    if (
      entry === undefined ||
      entry.publicationState !== 'reserved' ||
      entry.targetHash !== journalHash ||
      entry.targetState !== journal.state ||
      entry.ingressSeq !== journal.ingressSeq ||
      entry.requestHash !== journal.requestHash
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Goal journal reservation does not match ${journal.operationId}`,
      );
    }
    const entries = [...index.entries];
    entries[position] = {
      ...entry,
      publicationState: 'materialized',
      journalHash,
      journalState: journal.state,
      targetHash: null,
      targetState: null,
    };
    this.writeJournalIndex(journal.goalId, { ...index, entries });
  }

  private readGoalJournalContent(
    authority: PinnedGoalJournalAuthority,
    filename: string,
  ): Buffer | null {
    this.crash('before_journal_descriptor_read');
    const content = authority.read(filename);
    this.crash('after_journal_descriptor_read');
    return content;
  }

  private readGoalJournalBatch(
    authority: PinnedGoalJournalAuthority,
    filenames: readonly string[],
  ): ReadonlyMap<string, Buffer | null> {
    const contents = new Map<string, Buffer | null>();
    for (let offset = 0; offset < filenames.length; offset += MAX_JOURNAL_BATCH_FILES) {
      const batch = filenames.slice(offset, offset + MAX_JOURNAL_BATCH_FILES);
      this.crash('before_journal_descriptor_read');
      const observed = authority.readBatch(batch);
      this.crash('after_journal_descriptor_read');
      for (const name of batch) {
        const value = observed.get(name)!;
        // The batch is bounded independently of the per-record limit. Large
        // records retain the original descriptor read and exact 64 MiB limit.
        contents.set(name, value === true ? this.readGoalJournalContent(authority, name) : value);
      }
    }
    return contents;
  }

  private goalJournalLeafExists(goalId: string, operationId: string): boolean {
    return this.withPinnedGoalJournalDirectory(
      goalId,
      false,
      (_directory, _assertPinned, authority) =>
        this.readGoalJournalContent(
          authority,
          path.basename(resolveGoalJournalPath(this.options.paths, goalId, operationId)),
        ) !== null,
    );
  }
  private readJournalSnapshotAtCanonicalPath(
    goalId: string,
    filePath: string,
    heldAuthority: PinnedGoalJournalAuthority,
    heldContent?: Buffer,
  ): { content: Buffer; contentHash: string; journal: MutationJournal } {
    const canonicalPath = path.join(heldAuthority.directory, path.basename(filePath));
    if (path.resolve(canonicalPath) !== path.resolve(filePath)) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Goal journal path is outside its pinned directory',
      );
    }
    let content: Buffer;
    let contentHash: string;
    let value: unknown;
    try {
      const snapshot =
        heldContent ?? this.readGoalJournalContent(heldAuthority, path.basename(canonicalPath));
      if (snapshot === null) {
        throw new Error('journal leaf is absent');
      }
      content = snapshot;
      contentHash = hash(content);
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(content);
      value = JSON.parse(decoded) as unknown;
    } catch (error) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Cannot decode and parse stable Goal journal snapshot ${canonicalPath}: ${String(error)}`,
      );
    }
    const journal = this.parseJournal(value);
    const expectedPath = path.join(
      heldAuthority.directory,
      path.basename(
        resolveGoalJournalPath(this.options.paths, journal.goalId, journal.operationId),
      ),
    );
    if (journal.goalId !== goalId || expectedPath !== canonicalPath) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Goal journal identity does not match its canonical path',
      );
    }
    return { content, contentHash, journal };
  }

  private abortCanonicalReservationForRejected(journal: RejectedJournal): boolean {
    return this.options.eventSequencer.abortCanonical(
      {
        goalId: journal.goalId,
        operationId: journal.operationId,
        requestHash: journal.requestHash,
      },
      () => {
        const durable = this.readJournal(journal.goalId, journal.operationId);
        if (durable?.state !== 'rejected' || hashJson(durable) !== hashJson(journal)) {
          throw new MutationCoordinatorError(
            'sequencer_commit_unproven',
            `Canonical abort ${journal.operationId} lacks its exact durable rejected journal`,
          );
        }
      },
    );
  }

  private abortPrepared(
    journal: PreparedJournal,
    currentRevision: number,
    code: string,
    childAuthorityLease: ChildAuthorityLease,
  ): void {
    this.assertChildAuthorityLease(childAuthorityLease);
    const rejected: RejectedJournal = {
      schemaVersion: 1,
      kind: 'goal_mutation_journal',
      state: 'rejected',
      operationId: journal.operationId,
      goalId: journal.goalId,
      ingressSeq: journal.ingressSeq,
      requestHash: journal.requestHash,
      code,
      currentRevision,
      rebaseRequired: true,
      rejectedAt: this.now().toISOString(),
    };
    this.writeJournal(rejected, childAuthorityLease);
    this.crash('terminal_rejection_published', journal.operationId);
    this.abortCanonicalReservationForRejected(rejected);
    this.releaseChildTargetReservation(journal, 'rejected', childAuthorityLease);
  }
  private quarantinePreparedChildren(journal: PreparedJournal): void {
    for (let index = 0; index < journal.children.length; index += 1) {
      const child = journal.children[index];
      const content = this.readChildContent(child.filePath);
      const currentHash = content === null ? null : hash(content);
      if (currentHash === child.previousHash) continue;
      if (currentHash !== child.hash || content === null) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Prepared child changed outside its Goal commit: ${child.filePath}`,
        );
      }
      const quarantinePath = path.join(
        this.options.paths.quarantineDir,
        `${encodeURIComponent(journal.operationId)}.${index}.orphan`,
      );
      const quarantined = (() => {
        try {
          return readUtf8NoFollow(quarantinePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw error;
        }
      })();
      if (quarantined === null) durableWrite(quarantinePath, content, true);
      else if (quarantined !== content) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Prepared child quarantine conflicts for ${child.filePath}`,
        );
      }
      this.secureChildTransaction(child.filePath, child.hash, child.previousContent);
    }
  }

  private reject(
    entry: IngressEntry,
    code: string,
    currentRevision: number,
    rebaseRequired: boolean,
  ): MutationOutcome {
    const journal: RejectedJournal = {
      schemaVersion: 1,
      kind: 'goal_mutation_journal',
      state: 'rejected',
      operationId: entry.intent.operationId,
      goalId: entry.intent.goalId,
      ingressSeq: entry.intent.ingressSeq,
      requestHash: entry.requestHash,
      code,
      currentRevision,
      rebaseRequired,
      rejectedAt: this.now().toISOString(),
    };
    this.writeJournal(journal);
    this.crash('terminal_rejection_published', entry.intent.operationId);
    this.abortCanonicalReservationForRejected(journal);
    this.#operationPlanners.delete(
      this.plannerBindingKey({
        goalId: entry.intent.goalId,
        operationId: entry.intent.operationId,
        requestHash: entry.requestHash,
      }),
    );
    return terminalOutcome(journal, false) as MutationOutcome;
  }

  private bindingGeneration(goal: GoalRecord, actor: ActorContext): number {
    if (actor.actorKind === 'administrator') return goal.administratorBindingGeneration;
    if (actor.actorKind === 'coordinator') return goal.coordinatorBinding.bindingGeneration;
    const generation = this.options.resolveBindingGeneration?.(goal, actor);
    if (!Number.isSafeInteger(generation) || (generation as number) < 0) {
      throw new MutationCoordinatorError(
        'authoritative_generation_required',
        `Actor kind ${actor.actorKind} requires an authoritative binding generation`,
      );
    }
    return generation as number;
  }

  private priority(actor: ActorContext, intent: DurableMutationIntent): number {
    if (intent.allowedOperation === 'approve_completion') return 0;
    if (actor.actorKind === 'administrator' && !isObservationOperation(intent.allowedOperation))
      return 1;
    if (actor.actorKind === 'coordinator' && !isObservationOperation(intent.allowedOperation))
      return 2;
    return 3;
  }

  private childTargetOwnersPath(): string {
    return path.join(this.options.paths.locksDir, 'canonical-child-target-owners.json');
  }

  private childTargetOwnersAuthorityDir(): string {
    return path.join(this.options.paths.baseDir, 'child-target-owners-authority');
  }

  private childTargetOwnersAuthorityPath(): string {
    return path.join(this.childTargetOwnersAuthorityDir(), 'head.json');
  }

  private childTargetReservationsDir(): string {
    return path.join(this.childTargetOwnersAuthorityDir(), 'reservations');
  }

  private childTargetReservationPath(operationId: string): string {
    return path.join(this.childTargetReservationsDir(), `v1-${hash(operationId)}.json`);
  }

  private childTargetReservationTransitionAllowed(
    existing: ChildTargetReservation | undefined,
    next: ChildTargetReservation,
  ): boolean {
    if (existing === undefined) return true;
    return (
      existing.goalId === next.goalId &&
      existing.planHash === next.planHash &&
      hashJson(existing.plan) === hashJson(next.plan) &&
      hashJson(existing.targets) === hashJson(next.targets) &&
      (hashJson(existing) === hashJson(next) ||
        (existing.state === 'reserved' && next.state === 'finalized') ||
        (existing.state === 'reserved' && next.state === 'releasing') ||
        (existing.state === 'finalized' && next.state === 'releasing'))
    );
  }

  private writeChildTargetReservationRaw(
    reservation: ChildTargetReservation,
    lease: ChildAuthorityLease,
  ): void {
    this.assertChildAuthorityLease(lease);
    fs.mkdirSync(this.childTargetReservationsDir(), { recursive: true });
    const content = `${JSON.stringify(reservation, null, 2)}\n`;
    durableWrite(
      this.childTargetReservationPath(reservation.operationId),
      content,
      false,
      path.join(
        this.childTargetReservationsDir(),
        `.${hash(reservation.operationId)}-${reservation.state}-v1-${this.childTargetAuthorityTemporaryOwner(lease)}-${randomBytes(16).toString('hex')}-${hash(content)}.tmp`,
      ),
      () => this.crash('child_target_reservation_temporary', reservation.operationId),
    );
  }

  private writeChildTargetReservation(
    reservation: ChildTargetReservation,
    lease: ChildAuthorityLease,
  ): void {
    this.assertChildAuthorityLease(lease);
    const current = this.readChildTargetReservations(lease);
    const existing = current.find((candidate) => candidate.operationId === reservation.operationId);
    if (!this.childTargetReservationTransitionAllowed(existing, reservation)) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Child target reservation state transition is invalid',
      );
    }
    const next =
      existing === undefined
        ? [...current, reservation]
        : current.map((candidate) =>
            candidate.operationId === reservation.operationId ? reservation : candidate,
          );
    const nextHash = this.childTargetAuthorityHash(this.readChildTargetOwnersRaw(), next);
    this.publishChildTargetAuthorityMutation(
      nextHash,
      () => this.writeChildTargetReservationRaw(reservation, lease),
      lease,
    );
  }

  private removeChildTargetReservation(operationId: string, lease: ChildAuthorityLease): void {
    this.assertChildAuthorityLease(lease);
    const current = this.readChildTargetReservations(lease);
    if (!current.some((reservation) => reservation.operationId === operationId)) return;
    const next = current.filter((reservation) => reservation.operationId !== operationId);
    const nextHash = this.childTargetAuthorityHash(this.readChildTargetOwnersRaw(), next);
    this.publishChildTargetAuthorityMutation(
      nextHash,
      () => {
        fs.unlinkSync(this.childTargetReservationPath(operationId));
        fsyncDirectory(this.childTargetReservationsDir());
        this.crash('child_target_reservation_removed', operationId);
      },
      lease,
    );
  }

  private recoverChildTargetReservationTemporaries(lease: ChildAuthorityLease): void {
    this.assertChildAuthorityLease(lease);
    let names: string[];
    try {
      names = fs.readdirSync(this.childTargetReservationsDir()).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const activeWriter = this.childTargetAuthorityTemporaryOwner(lease);
    for (const name of names) {
      if (/^v1-[0-9a-f]{64}\.json$/.test(name)) continue;
      const match =
        /^\.([0-9a-f]{64})-(reserved|finalized|releasing)-v1-([0-9a-f]{32})-([0-9a-f]{32})-([0-9a-f]{64})\.tmp$/.exec(
          name,
        );
      if (match === null) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Child target reservation contains unknown residue: ${name}`,
        );
      }
      if (match[3] === activeWriter) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target reservation temporary is still owned by the active writer',
        );
      }
      const temporaryPath = path.join(this.childTargetReservationsDir(), name);
      const content = fsyncReadStableNoFollow(temporaryPath);
      if (hash(content) !== match[5]) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target reservation temporary hash is invalid',
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(content) as unknown;
      } catch (error) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Child target reservation temporary is malformed: ${String(error)}`,
        );
      }
      const value = this.parseChildTargetReservation(
        parsed,
        match[1],
        match[2] as ChildTargetReservation['state'],
      );
      if (content !== `${JSON.stringify(value, null, 2)}\n`) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target reservation temporary content is not canonical',
        );
      }

      const current = this.readChildTargetReservationsRaw();
      const existing = current.find((candidate) => candidate.operationId === value.operationId);
      if (!this.childTargetReservationTransitionAllowed(existing, value)) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target reservation temporary transition is ambiguous',
        );
      }
      const next =
        existing === undefined
          ? [...current, value]
          : current.map((candidate) =>
              candidate.operationId === value.operationId ? value : candidate,
            );
      const authority = this.parseChildTargetOwnersAuthority(
        readJson(this.childTargetOwnersAuthorityPath()),
      );
      const candidateHash = this.childTargetAuthorityHash(this.readChildTargetOwnersRaw(), next);
      if (
        authority.pendingGeneration !== authority.generation + 1 ||
        authority.pendingLedgerHash !== candidateHash
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target reservation temporary lacks its exact pending authority',
        );
      }

      const targetPath = this.childTargetReservationPath(value.operationId);
      if (existing !== undefined && hashJson(existing) === hashJson(value)) {
        fs.unlinkSync(temporaryPath);
      } else {
        fs.renameSync(temporaryPath, targetPath);
      }
      fsyncDirectory(this.childTargetReservationsDir());
    }
  }

  private readAuthorityProvenJournalVariant(
    goalId: string,
    operationId: string,
    held?: Readonly<{ authority: PinnedGoalJournalAuthority; content: Buffer | null }>,
  ): { journal: MutationJournal; indexed: JournalIndexEntry; observedHash: string } | null {
    const indexed = this.recoveryJournalIndex(goalId).entries.find(
      (entry) => entry.operationId === operationId,
    );
    const inspect = (authority: PinnedGoalJournalAuthority, content: Buffer | null) => {
      const filename = path.basename(resolveGoalJournalPath(this.options.paths, goalId, operationId));
      if (content === null) return null;
      if (indexed === undefined) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Goal journal ${operationId} is absent from its externally durable index`,
        );
      }
      return { ...this.readJournalSnapshotAtCanonicalPath(goalId, path.join(authority.directory, filename), authority, content), indexed };
    };
    const snapshot = held === undefined
      ? this.withPinnedGoalJournalDirectory(goalId, false, (_directory, _assertPinned, authority) =>
          inspect(authority, this.readGoalJournalContent(authority,
            path.basename(resolveGoalJournalPath(this.options.paths, goalId, operationId)))))
      : inspect(held.authority, held.content);
    if (snapshot === null) {
      if (
        indexed === undefined ||
        (indexed.publicationState === 'reserved' &&
          indexed.journalHash === null &&
          indexed.journalState === null)
      ) {
        return null;
      }
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Indexed externally proven Goal journal ${operationId} is missing`,
      );
    }
    const { contentHash: observedHash, journal, indexed: provenIndex } = snapshot;
    const materialized =
      provenIndex.publicationState === 'materialized' &&
      provenIndex.journalHash === observedHash &&
      provenIndex.journalState !== null &&
      this.journalMatchesIndex(journal, provenIndex, provenIndex.journalState);
    const reservedTarget =
      provenIndex.publicationState === 'reserved' &&
      provenIndex.targetHash === observedHash &&
      provenIndex.targetState !== null &&
      this.journalMatchesIndex(journal, provenIndex, provenIndex.targetState);
    const reservedPrior =
      provenIndex.publicationState === 'reserved' &&
      provenIndex.journalHash === observedHash &&
      provenIndex.journalState !== null &&
      this.journalMatchesIndex(journal, provenIndex, provenIndex.journalState);
    if (!materialized && !reservedTarget && !reservedPrior) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Goal journal ${operationId} is not an externally proven publication variant`,
      );
    }
    return { journal, indexed: provenIndex, observedHash };
  }
  private reservationPlanFromJournal(
    journal: PreparedJournal | CommittedJournal,
  ): ChildTargetReservationPlan {
    return {
      operationId: journal.operationId,
      goalId: journal.goalId,
      ingressSeq: journal.ingressSeq,
      requestHash: journal.requestHash,
      baseRevision: journal.baseRevision,
      baseGoalHash: journal.baseGoalHash,
      plannedRevision: journal.plannedRevision,
      plannedGoalHash: journal.plannedGoalHash,
      plannedGoal: journal.plannedGoal,
      children: journal.children,
      result: journal.result,
      event: journal.event,
      completionProof: journal.completionProof,
      actorContext: journal.actorContext,
      actorReceiptDigest: journal.actorReceiptDigest,
      operationReference: journal.operationReference,
      authorityGeneration: journal.authorityGeneration,
    };
  }

  private proveReservationJournal(
    reservation: ChildTargetReservation,
    allowReservedPublication = false,
  ): MutationJournal {
    const provenVariant = allowReservedPublication
      ? this.readAuthorityProvenJournalVariant(reservation.goalId, reservation.operationId)
      : null;
    const journal =
      provenVariant?.journal ?? this.readJournal(reservation.goalId, reservation.operationId);
    if (journal === null) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Reservation journal is absent from authoritative index',
      );
    }
    const indexed =
      provenVariant?.indexed ??
      this.readJournalIndex(reservation.goalId).entries.find(
        (entry) => entry.operationId === reservation.operationId,
      );
    if (
      journal.state === 'prepared' &&
      (indexed === undefined ||
        (allowReservedPublication
          ? provenVariant?.observedHash !== reservation.journalHash
          : indexed.publicationState !== 'materialized' ||
            indexed.journalState !== 'prepared' ||
            indexed.journalHash !== reservation.journalHash))
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Prepared reservation journal hash is not proven by external journal authority',
      );
    }
    if (journal.state !== 'rejected') {
      const expectedTargets = journal.children
        .map((child) => ({
          store: child.store,
          relativePath: child.relativePath,
          previousOwnerGoalId: child.previousOwnerGoalId,
          previousHash: child.previousHash,
        }))
        .sort((left, right) =>
          this.childTargetKey(left.store, left.relativePath).localeCompare(
            this.childTargetKey(right.store, right.relativePath),
          ),
        );
      if (hashJson(expectedTargets) !== hashJson(reservation.targets)) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Reservation targets do not match authoritative prepared journal children',
        );
      }
    }
    if (
      journal.state !== 'rejected' &&
      hashJson(this.reservationPlanFromJournal(journal)) !== hashJson(reservation.plan)
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Reservation journal does not match its immutable mutation plan',
      );
    }
    return journal;
  }

  private journalPublicationAuthorityProvesAbsent(
    goalId: string,
    operationId: string,
    allowPendingAuthority = false,
    allowUnmaterializedReservation = false,
  ): boolean {
    const index = allowPendingAuthority
      ? this.recoveryJournalIndex(goalId)
      : this.readJournalIndex(goalId);
    const indexed = index.entries.find((entry) => entry.operationId === operationId);
    if (
      indexed !== undefined &&
      !(
        allowUnmaterializedReservation &&
        indexed.publicationState === 'reserved' &&
        indexed.journalHash === null &&
        indexed.journalState === null
      )
    ) {
      return false;
    }
    if (!this.goalJournalLeafExists(goalId, operationId)) return true;
    throw new MutationCoordinatorError(
      'journal_corrupt',
      'Unindexed journal path prevents proving publication absence',
    );
  }
  private authoritativeRejectedJournalHash(
    reservation: ChildTargetReservation,
    requireReservationHash: boolean,
    allowReservedPublication = false,
  ): string {
    const proven = allowReservedPublication
      ? this.readAuthorityProvenJournalVariant(reservation.goalId, reservation.operationId)
      : null;
    const journal =
      proven?.journal ?? this.readJournal(reservation.goalId, reservation.operationId);
    const indexed =
      proven?.indexed ??
      this.readJournalIndex(reservation.goalId).entries.find(
        (entry) => entry.operationId === reservation.operationId,
      );
    const authoritativeHash = proven?.observedHash ?? indexed?.journalHash ?? null;
    const publicationProven =
      proven !== null ||
      (indexed?.publicationState === 'materialized' &&
        indexed.journalState === 'rejected' &&
        indexed.journalHash !== null);
    if (
      journal?.state !== 'rejected' ||
      indexed === undefined ||
      !publicationProven ||
      authoritativeHash === null ||
      (requireReservationHash && reservation.journalHash !== authoritativeHash)
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Releasing child target reservation rejected journal hash is not authoritative',
      );
    }
    return authoritativeHash;
  }
  private releaseAuthoritativeRejectedReservation(
    reservation: ChildTargetReservation,
    journalHash: string,
    lease: ChildAuthorityLease,
  ): void {
    this.assertChildAuthorityLease(lease);
    const authoritativeHash = this.authoritativeRejectedJournalHash(
      reservation,
      reservation.state === 'releasing',
    );
    if (authoritativeHash !== journalHash) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Rejected child target reservation journal hash changed before release',
      );
    }
    const releasing =
      reservation.state === 'releasing'
        ? reservation
        : {
            ...reservation,
            state: 'releasing' as const,
            journalHash: authoritativeHash,
          };
    if (reservation.state !== 'releasing') {
      this.writeChildTargetReservation(releasing, lease);
      this.crash('child_targets_releasing', reservation.operationId);
    }

    const owners = this.readChildTargetOwners(lease);
    let changed = false;
    for (const target of releasing.targets) {
      const key = this.childTargetKey(target.store, target.relativePath);
      const owner = owners.get(key) ?? null;
      if (target.store === 'repository') {
        if (owner !== null || target.previousOwnerGoalId !== null) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Global repository reservation acquired Goal ownership',
          );
        }
        continue;
      }
      if (owner === target.previousOwnerGoalId) continue;
      if (owner !== releasing.goalId) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Rejected child target reservation ownership is ambiguous',
        );
      }
      if (target.previousOwnerGoalId === null) owners.delete(key);
      else owners.set(key, target.previousOwnerGoalId);
      changed = true;
    }
    if (changed) this.writeChildTargetOwners(owners, lease);
    this.removeChildTargetReservation(releasing.operationId, lease);
  }
  private reconcileReleasingChildTargetReservations(
    goalId: string,
    lease: ChildAuthorityLease,
  ): void {
    this.assertChildAuthorityLease(lease);
    const reservations = this.readChildTargetReservations(lease).filter(
      (reservation) => reservation.goalId === goalId,
    );
    for (const initial of reservations) {
      let reservation = initial;
      if (reservation.state === 'reserved') {
        const index = this.readJournalIndex(reservation.goalId);
        const indexed = index.entries.find(
          (entry) => entry.operationId === reservation.operationId,
        );
        if (indexed === undefined) {
          continue;
        } else {
          if (
            indexed.publicationState !== 'materialized' ||
            indexed.journalHash === null ||
            indexed.journalState === null
          ) {
            throw new MutationCoordinatorError(
              'journal_corrupt',
              'Reserved child target journal publication was not reconciled',
            );
          }
          const journal = this.readJournal(reservation.goalId, reservation.operationId);
          if (journal === null || journal.state !== indexed.journalState) {
            throw new MutationCoordinatorError(
              'journal_corrupt',
              'Reserved child target journal does not match authoritative publication',
            );
          }
          if (journal.state === 'rejected') {
            reservation = {
              ...reservation,
              state: 'releasing',
              journalHash: indexed.journalHash,
            };
            this.writeChildTargetReservation(reservation, lease);
          } else {
            reservation = {
              ...reservation,
              state: 'finalized',
              journalHash: indexed.journalHash,
            };
            this.proveReservationJournal(reservation);
            this.writeChildTargetReservation(reservation, lease);
            if (journal.state === 'committed') {
              this.removeChildTargetReservation(reservation.operationId, lease);
              continue;
            }
            continue;
          }
        }
      }
      if (reservation.state === 'finalized') {
        const journal = this.proveReservationJournal(reservation);
        if (journal.state === 'committed') {
          this.removeChildTargetReservation(reservation.operationId, lease);
          continue;
        }
        if (journal.state === 'rejected') {
          reservation = {
            ...reservation,
            state: 'releasing',
            journalHash: this.authoritativeRejectedJournalHash(reservation, false),
          };
          this.writeChildTargetReservation(reservation, lease);
        } else if (journal.state === 'prepared') {
          continue;
        }
      }
      if (reservation.state !== 'releasing') continue;
      if (reservation.journalHash === null) {
        if (
          !this.journalPublicationAuthorityProvesAbsent(
            reservation.goalId,
            reservation.operationId,
            false,
            true,
          )
        ) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Absent-publication reservation release is no longer provably absent',
          );
        }
      } else {
        this.authoritativeRejectedJournalHash(reservation, true);
      }
      const owners = this.readChildTargetOwners(lease);
      let changed = false;
      for (const target of reservation.targets) {
        const key = this.childTargetKey(target.store, target.relativePath);
        const owner = owners.get(key) ?? null;
        if (target.store === 'repository') {
          if (owner !== null || target.previousOwnerGoalId !== null) {
            throw new MutationCoordinatorError(
              'journal_corrupt',
              'Global repository reservation acquired Goal ownership',
            );
          }
          continue;
        }
        if (owner === target.previousOwnerGoalId) continue;
        if (owner !== reservation.goalId) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Releasing child target reservation ownership is ambiguous',
          );
        }
        if (target.previousOwnerGoalId === null) owners.delete(key);
        else owners.set(key, target.previousOwnerGoalId);
        changed = true;
      }
      if (changed) this.writeChildTargetOwners(owners, lease);
      this.removeChildTargetReservation(reservation.operationId, lease);
    }
  }
  private parseChildTargetReservation(
    value: unknown,
    operationHash: string,
    expectedState?: ChildTargetReservation['state'],
  ): ChildTargetReservation {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Child target reservation is malformed',
      );
    }
    const reservation = value as Record<string, unknown>;
    if (
      Object.keys(reservation).sort().join('\u0000') !==
        [
          'goalId',
          'journalHash',
          'kind',
          'operationId',
          'plan',
          'planHash',
          'schemaVersion',
          'state',
          'targets',
        ]
          .sort()
          .join('\u0000') ||
      reservation.schemaVersion !== 1 ||
      reservation.kind !== 'canonical_child_target_reservation' ||
      (reservation.state !== 'reserved' &&
        reservation.state !== 'finalized' &&
        reservation.state !== 'releasing') ||
      (expectedState !== undefined && reservation.state !== expectedState) ||
      typeof reservation.operationId !== 'string' ||
      !UUID_PATTERN.test(reservation.operationId) ||
      hash(reservation.operationId) !== operationHash ||
      typeof reservation.goalId !== 'string' ||
      reservation.goalId.length === 0 ||
      reservation.plan === null ||
      typeof reservation.plan !== 'object' ||
      Array.isArray(reservation.plan) ||
      typeof reservation.planHash !== 'string' ||
      !HASH_PATTERN.test(reservation.planHash) ||
      !Array.isArray(reservation.targets) ||
      (reservation.journalHash !== null &&
        (typeof reservation.journalHash !== 'string' ||
          !HASH_PATTERN.test(reservation.journalHash))) ||
      (reservation.state === 'reserved' && reservation.journalHash !== null) ||
      (reservation.state === 'finalized' && reservation.journalHash === null)
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Child target reservation identity is invalid',
      );
    }
    const plan = reservation.plan as Record<string, unknown>;
    if (
      Object.keys(plan).sort().join('\u0000') !==
        [
          'baseGoalHash',
          'actorContext',
          'actorReceiptDigest',
          'authorityGeneration',
          'baseRevision',
          'children',
          'completionProof',
          'event',
          'goalId',
          'ingressSeq',
          'operationId',
          'operationReference',
          'plannedGoal',
          'plannedGoalHash',
          'plannedRevision',
          'requestHash',
          'result',
        ]
          .sort()
          .join('\u0000') ||
      plan.operationId !== reservation.operationId ||
      plan.goalId !== reservation.goalId ||
      typeof plan.ingressSeq !== 'string' ||
      typeof plan.requestHash !== 'string' ||
      !HASH_PATTERN.test(plan.requestHash) ||
      !Number.isSafeInteger(plan.baseRevision) ||
      typeof plan.baseGoalHash !== 'string' ||
      !HASH_PATTERN.test(plan.baseGoalHash) ||
      !Number.isSafeInteger(plan.plannedRevision) ||
      typeof plan.plannedGoalHash !== 'string' ||
      !HASH_PATTERN.test(plan.plannedGoalHash) ||
      !Array.isArray(plan.children)
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Child target reservation immutable mutation plan is malformed',
      );
    }
    const plannedGoal = validateGoalRecord(plan.plannedGoal);
    if (
      plannedGoal.goalId !== reservation.goalId ||
      hashJson(plannedGoal) !== plan.plannedGoalHash
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Child target reservation planned Goal is substituted',
      );
    }
    let parsedPlan: ChildTargetReservationPlan;
    try {
      const journal = this.parseJournal({
        schemaVersion: 1,
        kind: 'goal_mutation_journal',
        state: 'prepared',
        ...plan,
        preparedAt: new Date(0).toISOString(),
      });
      if (journal.state !== 'prepared') {
        throw new Error('reservation plan did not parse as prepared');
      }
      parsedPlan = {
        operationId: journal.operationId,
        goalId: journal.goalId,
        ingressSeq: journal.ingressSeq,
        requestHash: journal.requestHash,
        baseRevision: journal.baseRevision,
        baseGoalHash: journal.baseGoalHash,
        plannedRevision: journal.plannedRevision,
        plannedGoalHash: journal.plannedGoalHash,
        plannedGoal: journal.plannedGoal,
        children: journal.children,
        result: journal.result,
        event: journal.event,
        completionProof: journal.completionProof,
        actorContext: journal.actorContext,
        actorReceiptDigest: journal.actorReceiptDigest,
        operationReference: journal.operationReference,
        authorityGeneration: journal.authorityGeneration,
      };
    } catch (error) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Child target reservation immutable mutation plan is malformed: ${String(error)}`,
      );
    }
    if (hashJson(parsedPlan) !== hashJson(plan)) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Child target reservation immutable mutation plan is not canonical',
      );
    }
    if (hashJson(parsedPlan) !== reservation.planHash) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Child target reservation immutable mutation plan hash is substituted',
      );
    }
    for (const target of reservation.targets) {
      if (
        target === null ||
        typeof target !== 'object' ||
        Array.isArray(target) ||
        Object.keys(target).sort().join('\u0000') !==
          ['previousHash', 'previousOwnerGoalId', 'relativePath', 'store'].sort().join('\u0000') ||
        !['dispatch_attempt', 'repository', 'worktree', 'task_plan', 'goal_control'].includes(
          String((target as Record<string, unknown>).store),
        ) ||
        typeof (target as Record<string, unknown>).relativePath !== 'string' ||
        ((target as Record<string, unknown>).previousHash !== null &&
          (typeof (target as Record<string, unknown>).previousHash !== 'string' ||
            !HASH_PATTERN.test((target as Record<string, unknown>).previousHash as string))) ||
        ((target as Record<string, unknown>).store === 'repository' &&
          (target as Record<string, unknown>).previousOwnerGoalId !== null) ||
        ((target as Record<string, unknown>).store !== 'repository' &&
          (target as Record<string, unknown>).previousOwnerGoalId !== null &&
          (target as Record<string, unknown>).previousOwnerGoalId !== reservation.goalId)
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target reservation target is malformed',
        );
      }
    }
    const plannedTargets = parsedPlan.children
      .map((child) => ({
        store: child.store,
        relativePath: child.relativePath,
        previousOwnerGoalId: child.previousOwnerGoalId,
        previousHash: child.previousHash,
      }))
      .sort((left, right) =>
        this.childTargetKey(left.store, left.relativePath).localeCompare(
          this.childTargetKey(right.store, right.relativePath),
        ),
      );
    if (hashJson(plannedTargets) !== hashJson(reservation.targets)) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Child target reservation targets are not bound to its immutable mutation plan',
      );
    }
    return reservation as unknown as ChildTargetReservation;
  }

  private readChildTargetReservationsRaw(): ChildTargetReservation[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.childTargetReservationsDir()).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const reservations: ChildTargetReservation[] = [];
    for (const name of names) {
      const canonical = /^v1-([0-9a-f]{64})\.json$/.exec(name);
      if (canonical !== null) {
        reservations.push(
          this.parseChildTargetReservation(
            readJson(path.join(this.childTargetReservationsDir(), name)),
            canonical[1],
          ),
        );
        continue;
      }
      if (
        /^\.([0-9a-f]{64})-(reserved|finalized|releasing)-v1-([0-9a-f]{32})-([0-9a-f]{32})-([0-9a-f]{64})\.tmp$/.test(
          name,
        )
      ) {
        continue;
      }
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Child target reservation filename is invalid',
      );
    }
    return reservations;
  }

  private readChildTargetReservations(
    lease: ChildAuthorityLease,
    recoverTemporaries = false,
  ): ChildTargetReservation[] {
    this.assertChildAuthorityLease(lease);
    if (recoverTemporaries) {
      this.recoverChildTargetReservationTemporaries(lease);
    } else {
      let names: string[];
      try {
        names = fs.readdirSync(this.childTargetReservationsDir());
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        names = [];
      }
      if (names.some((name) => name.endsWith('.tmp'))) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target reservation temporary requires scoped global recovery',
        );
      }
    }
    return this.readChildTargetReservationsRaw();
  }

  private discoverChildTargetReservationGoalIdsReadOnly(): string[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.childTargetReservationsDir()).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      names = [];
    }
    const goalIds = new Set<string>();
    for (const name of names) {
      const canonical = /^v1-([0-9a-f]{64})\.json$/.exec(name);
      if (canonical !== null) {
        goalIds.add(
          this.parseChildTargetReservation(
            JSON.parse(
              readStableNoFollow(path.join(this.childTargetReservationsDir(), name)),
            ) as unknown,
            canonical[1],
          ).goalId,
        );
        continue;
      }
      const temporary =
        /^\.([0-9a-f]{64})-(reserved|finalized|releasing)-v1-([0-9a-f]{32})-([0-9a-f]{32})-([0-9a-f]{64})\.tmp$/.exec(
          name,
        );
      if (temporary === null) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Child target reservation contains unknown residue: ${name}`,
        );
      }
      const content = readStableNoFollow(path.join(this.childTargetReservationsDir(), name));
      if (hash(content) !== temporary[5]) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target reservation temporary hash is invalid',
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(content) as unknown;
      } catch (error) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Child target reservation temporary is malformed: ${String(error)}`,
        );
      }
      const reservation = this.parseChildTargetReservation(
        parsed,
        temporary[1],
        temporary[2] as ChildTargetReservation['state'],
      );
      if (content !== `${JSON.stringify(reservation, null, 2)}\n`) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target reservation temporary content is not canonical',
        );
      }
      goalIds.add(reservation.goalId);
    }
    let globalRecoveryPending = false;
    try {
      globalRecoveryPending = fs
        .readdirSync(this.childTargetOwnersAuthorityDir())
        .some((name) => name.endsWith('.tmp'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const authorityValue = readJson(this.childTargetOwnersAuthorityPath());
    if (
      authorityValue !== null &&
      this.parseChildTargetOwnersAuthority(authorityValue).pendingGeneration !== null
    ) {
      globalRecoveryPending = true;
    }
    if (globalRecoveryPending) {
      for (const goal of listGoalRecords(this.options.paths)) goalIds.add(goal.goalId);
    }
    return [...goalIds].sort();
  }

  private childTargetAuthorityTemporaryOwner(lease: ChildAuthorityLease): string {
    this.assertChildAuthorityLease(lease);
    const value = readJson(this.childTargetOwnersPath() + '.lock');
    if (
      value === null ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      (value as Record<string, unknown>).kind !== 'canonical_store_lock_owner' ||
      (value as Record<string, unknown>).pid !== process.pid ||
      typeof (value as Record<string, unknown>).token !== 'string' ||
      !/^[0-9a-f]{32}$/.test((value as Record<string, unknown>).token as string)
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Child target authority publication lacks its exact process-global lock owner',
      );
    }
    return (value as Record<string, unknown>).token as string;
  }

  private writeChildTargetOwnersAuthorityFile(
    filePath: string,
    value: ChildTargetOwnersAuthority | ChildTargetOwnersAuthorityReceipt,
    lease: ChildAuthorityLease,
    exclusive = false,
  ): void {
    this.assertChildAuthorityLease(lease);
    const content = `${JSON.stringify(value, null, 2)}\n`;
    const prefix =
      value.kind === 'canonical_child_target_owners_authority'
        ? 'head'
        : `receipt-${value.generation}-${value.ledgerHash}`;
    const temporaryPath = path.join(
      this.childTargetOwnersAuthorityDir(),
      `.${prefix}-v1-${this.childTargetAuthorityTemporaryOwner(lease)}-${randomBytes(16).toString('hex')}-${hash(content)}.tmp`,
    );
    durableWrite(filePath, content, exclusive, temporaryPath, () =>
      this.crash(
        value.kind === 'canonical_child_target_owners_authority'
          ? 'child_authority_head_temporary'
          : 'child_authority_receipt_temporary',
      ),
    );
  }

  private recoverChildTargetOwnersAuthorityTemporaries(lease: ChildAuthorityLease): void {
    this.assertChildAuthorityLease(lease);
    const directory = this.childTargetOwnersAuthorityDir();
    let names: string[];
    try {
      names = fs.readdirSync(directory).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const name of names) {
      if (
        name === 'head.json' ||
        name === 'reservations' ||
        /^v1-(0|[1-9]\d*)-[0-9a-f]{64}\.json$/.test(name)
      )
        continue;
      const headMatch = /^\.head-v1-([0-9a-f]{32})-([0-9a-f]{32})-([0-9a-f]{64})\.tmp$/.exec(name);
      const receiptMatch =
        /^\.receipt-(0|[1-9]\d*)-([0-9a-f]{64})-v1-([0-9a-f]{32})-([0-9a-f]{32})-([0-9a-f]{64})\.tmp$/.exec(
          name,
        );
      if (headMatch === null && receiptMatch === null) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Canonical child target ownership authority contains an unknown file: ${name}`,
        );
      }
      const temporaryOwner = headMatch?.[1] ?? receiptMatch?.[3];
      if (
        lease !== undefined &&
        temporaryOwner === this.childTargetAuthorityTemporaryOwner(lease)
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target ownership authority temporary is still owned by the active writer',
        );
      }
      const temporaryPath = path.join(directory, name);
      let content: string;
      try {
        content = fsyncReadStableNoFollow(temporaryPath);
      } catch (error) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Cannot prove child target ownership authority temporary durability: ${String(error)}`,
        );
      }
      const declaredContentHash = headMatch?.[3] ?? receiptMatch?.[5];
      if (hash(content) !== declaredContentHash) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target ownership authority temporary hash is invalid',
        );
      }
      let value: unknown;
      try {
        value = JSON.parse(content) as unknown;
      } catch (error) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Child target ownership authority temporary is malformed: ${String(error)}`,
        );
      }
      const currentAuthorityValue = readJson(this.childTargetOwnersAuthorityPath());
      const currentAuthority =
        currentAuthorityValue === null
          ? null
          : this.parseChildTargetOwnersAuthority(currentAuthorityValue);
      if (receiptMatch !== null) {
        const receipt = value as ChildTargetOwnersAuthorityReceipt;
        if (
          receipt.schemaVersion !== 1 ||
          receipt.kind !== 'canonical_child_target_owners_authority_receipt' ||
          receipt.generation !== Number(receiptMatch[1]) ||
          receipt.ledgerHash !== receiptMatch[2]
        ) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Child target ownership receipt temporary identity is invalid',
          );
        }
        const target = this.childTargetOwnersReceiptPath(receipt.generation, receipt.ledgerHash);
        const existing = readJson(target);
        const pendingBound =
          currentAuthority?.pendingGeneration === receipt.generation &&
          currentAuthority.pendingLedgerHash === receipt.ledgerHash;
        if (existing === null && !pendingBound) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Orphan child target ownership receipt temporary lacks exact pending authority',
          );
        }
        if (existing === null) fs.linkSync(temporaryPath, target);
        else if (hashJson(existing) !== hashJson(receipt)) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Child target ownership receipt temporary conflicts with target',
          );
        }
      } else {
        const next = this.parseChildTargetOwnersAuthority(value);
        if (currentAuthority === null) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Orphan child target ownership head temporary lacks canonical authority',
          );
        }
        if (hashJson(currentAuthority) === hashJson(next)) {
          fs.unlinkSync(temporaryPath);
          fsyncDirectory(directory);
          continue;
        }
        const exactUnpublishedPendingProposal =
          currentAuthority.pendingGeneration === null &&
          next.generation === currentAuthority.generation &&
          next.ledgerHash === currentAuthority.ledgerHash &&
          next.pendingGeneration === currentAuthority.generation + 1 &&
          next.pendingLedgerHash !== null;
        if (exactUnpublishedPendingProposal) {
          fs.unlinkSync(temporaryPath);
          fsyncDirectory(directory);
          continue;
        }
        const exactPendingRollback =
          currentAuthority.pendingGeneration !== null &&
          next.generation === currentAuthority.generation &&
          next.ledgerHash === currentAuthority.ledgerHash &&
          next.pendingGeneration === null &&
          next.pendingLedgerHash === null;
        if (exactPendingRollback) {
          const actualHash = this.childTargetAuthorityHash(
            this.readChildTargetOwnersRaw(),
            this.readChildTargetReservationsRaw(),
          );
          const receipts = this.readChildTargetOwnersReceipts(true);
          const latestReceipt = receipts.at(-1);
          if (
            actualHash !== currentAuthority.ledgerHash ||
            latestReceipt?.generation !== currentAuthority.generation ||
            latestReceipt.ledgerHash !== currentAuthority.ledgerHash
          ) {
            throw new MutationCoordinatorError(
              'journal_corrupt',
              'Retained child target ownership rollback head lacks exact ledger and receipt authority',
            );
          }
          fs.renameSync(temporaryPath, this.childTargetOwnersAuthorityPath());
          fsyncDirectory(directory);
          continue;
        }
        const exactPendingCompletion =
          currentAuthority.pendingGeneration !== null &&
          next.generation === currentAuthority.pendingGeneration &&
          next.ledgerHash === currentAuthority.pendingLedgerHash &&
          next.pendingGeneration === null &&
          next.pendingLedgerHash === null;
        if (!exactPendingCompletion) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Orphan child target ownership head temporary lacks exact pending authority',
          );
        }
        fs.renameSync(temporaryPath, this.childTargetOwnersAuthorityPath());
        fsyncDirectory(directory);
        continue;
      }
      fs.unlinkSync(temporaryPath);
      fsyncDirectory(directory);
    }
  }

  private childTargetOwnersReceiptPath(generation: number, ledgerHash: string): string {
    return path.join(this.childTargetOwnersAuthorityDir(), `v1-${generation}-${ledgerHash}.json`);
  }

  private childTargetKey(store: CanonicalChildStore, relativePath: string): string {
    return `${store}\u0000${relativePath}`;
  }

  private childOrJournalAuthorityExists(): boolean {
    // Repository records are globally shared and intentionally never acquire a Goal owner.
    // Their mere presence cannot prove that the Goal-owned child authority was initialized;
    // repository journal history below still does.
    for (const directory of [
      this.options.paths.dispatchAttemptsDir,
      this.options.paths.worktreesDir,
      resolveTaskPlansDir(this.options.paths),
      resolveGoalControlsDir(this.options.paths),
    ]) {
      try {
        if (fs.readdirSync(directory).length > 0) return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    try {
      for (const name of fs.readdirSync(this.options.paths.goalsDir)) {
        const goalPath = path.join(this.options.paths.goalsDir, name);
        try {
          const value = JSON.parse(readUtf8NoFollow(goalPath)) as Record<string, unknown>;
          if (value.kind !== 'goal' || !Number.isSafeInteger(value.revision)) return true;
          if ((value.revision as number) > 0) return true;
        } catch {
          return true;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    let goalDirectories: string[];
    try {
      goalDirectories = fs.readdirSync(this.options.paths.journalsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    for (const goalDirectory of goalDirectories) {
      const journalDirectory = path.join(this.options.paths.journalsDir, goalDirectory);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(journalDirectory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) return true;
      if (fs.readdirSync(journalDirectory).some((name) => JOURNAL_FILENAME_PATTERN.test(name)))
        return true;
    }
    return false;
  }

  private childTargetOwnersLedger(owners: ReadonlyMap<string, string>): ChildTargetOwners {
    const records = [...owners.entries()]
      .map(([key, goalId]) => {
        const separator = key.indexOf('\u0000');
        return {
          store: key.slice(0, separator) as CanonicalChildStore,
          relativePath: key.slice(separator + 1),
          goalId,
        };
      })
      .sort((left, right) =>
        this.childTargetKey(left.store, left.relativePath).localeCompare(
          this.childTargetKey(right.store, right.relativePath),
        ),
      );
    return {
      schemaVersion: 1,
      kind: 'canonical_child_target_owners',
      owners: records,
    };
  }

  private parseChildTargetOwners(value: unknown): Map<string, string> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Canonical child target ownership ledger is malformed',
      );
    }
    const ledger = value as Partial<ChildTargetOwners>;
    if (
      Object.keys(value as Record<string, unknown>)
        .sort()
        .join('\u0000') !== ['kind', 'owners', 'schemaVersion'].sort().join('\u0000') ||
      ledger.schemaVersion !== 1 ||
      ledger.kind !== 'canonical_child_target_owners' ||
      !Array.isArray(ledger.owners)
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Canonical child target ownership ledger is malformed',
      );
    }
    const owners = new Map<string, string>();
    for (const value of ledger.owners) {
      if (
        value === null ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        Object.keys(value as Record<string, unknown>)
          .sort()
          .join('\u0000') !== ['goalId', 'relativePath', 'store'].sort().join('\u0000')
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Canonical child target owner is malformed',
        );
      }
      const owner = value as unknown as ChildTargetOwner;
      if (
        !['dispatch_attempt', 'worktree', 'task_plan', 'goal_control'].includes(owner.store) ||
        typeof owner.relativePath !== 'string' ||
        owner.relativePath.length === 0 ||
        owner.relativePath !== owner.relativePath.normalize('NFC') ||
        path.isAbsolute(owner.relativePath) ||
        owner.relativePath.includes('/') ||
        owner.relativePath.includes('\\') ||
        owner.relativePath === '.' ||
        owner.relativePath === '..' ||
        typeof owner.goalId !== 'string' ||
        owner.goalId.length === 0
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Canonical child target owner is malformed',
        );
      }
      const key = this.childTargetKey(owner.store, owner.relativePath);
      if (owners.has(key)) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Canonical child target ownership is duplicated',
        );
      }
      owners.set(key, owner.goalId);
    }
    return owners;
  }

  private childTargetAuthorityHash(
    owners: ReadonlyMap<string, string>,
    reservations = this.readChildTargetReservationsRaw(),
  ): string {
    return hashJson({
      ledger: this.childTargetOwnersLedger(owners),
      reservations: [...reservations].sort((left, right) =>
        left.operationId.localeCompare(right.operationId),
      ),
    });
  }

  private readChildTargetOwnersRaw(): Map<string, string> {
    const value = readJson(this.childTargetOwnersPath());
    return value === null ? new Map<string, string>() : this.parseChildTargetOwners(value);
  }

  private readChildTargetOwnersReadOnly(): Map<string, string> {
    const ledgerValue = readJson(this.childTargetOwnersPath());
    const authorityValue = readJson(this.childTargetOwnersAuthorityPath());
    if (ledgerValue === null || authorityValue === null) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Read-only child target ownership authority is incomplete',
      );
    }
    let reservationNames: string[];
    try {
      reservationNames = fs.readdirSync(this.childTargetReservationsDir()).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      reservationNames = [];
    }
    if (reservationNames.some((name) => !/^v1-[0-9a-f]{64}\.json$/.test(name))) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Read-only child target ownership safety check found unresolved reservation residue',
      );
    }
    const owners = this.parseChildTargetOwners(ledgerValue);
    const reservations = this.readChildTargetReservationsRaw();
    const authority = this.parseChildTargetOwnersAuthority(authorityValue);
    const receipts = this.readChildTargetOwnersReceipts();
    const latest = receipts.at(-1);
    if (
      authority.pendingGeneration !== null ||
      this.childTargetAuthorityHash(owners, reservations) !== authority.ledgerHash ||
      latest === undefined ||
      latest.generation !== authority.generation ||
      latest.ledgerHash !== authority.ledgerHash
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Read-only child target ownership authority is not an exact committed generation',
      );
    }
    this.assertOwnersCoverJournalChildrenAndReservations(owners);
    return owners;
  }

  private publishChildTargetAuthorityMutation(
    nextHash: string,
    mutate: () => void,
    lease: ChildAuthorityLease,
  ): void {
    this.assertChildAuthorityLease(lease);
    const authority = this.parseChildTargetOwnersAuthority(
      readJson(this.childTargetOwnersAuthorityPath()),
    );
    const currentHash = this.childTargetAuthorityHash(this.readChildTargetOwnersRaw());
    if (currentHash !== authority.ledgerHash || authority.pendingGeneration !== null) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Canonical child target authority changed before its mutation',
      );
    }
    if (nextHash === currentHash) {
      mutate();
      return;
    }
    const pending: ChildTargetOwnersAuthority = {
      ...authority,
      pendingGeneration: authority.generation + 1,
      pendingLedgerHash: nextHash,
    };
    this.writeChildTargetOwnersAuthorityFile(this.childTargetOwnersAuthorityPath(), pending, lease);
    mutate();
    this.writeChildTargetOwnersReceipt(pending.pendingGeneration as number, nextHash, lease);
    this.writeChildTargetOwnersAuthorityFile(
      this.childTargetOwnersAuthorityPath(),
      {
        ...pending,
        generation: pending.pendingGeneration as number,
        ledgerHash: nextHash,
        pendingGeneration: null,
        pendingLedgerHash: null,
      },
      lease,
    );
  }
  private parseChildTargetOwnersAuthority(value: unknown): ChildTargetOwnersAuthority {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Canonical child target ownership authority is missing',
      );
    }
    const authority = value as Record<string, unknown>;
    if (
      Object.keys(authority).sort().join('\u0000') !==
        [
          'generation',
          'kind',
          'ledgerHash',
          'pendingGeneration',
          'pendingLedgerHash',
          'schemaVersion',
        ]
          .sort()
          .join('\u0000') ||
      authority.schemaVersion !== 1 ||
      authority.kind !== 'canonical_child_target_owners_authority' ||
      !Number.isSafeInteger(authority.generation) ||
      (authority.generation as number) < 0 ||
      typeof authority.ledgerHash !== 'string' ||
      !HASH_PATTERN.test(authority.ledgerHash) ||
      (authority.pendingGeneration === null) !== (authority.pendingLedgerHash === null) ||
      (authority.pendingGeneration !== null &&
        (!Number.isSafeInteger(authority.pendingGeneration) ||
          authority.pendingGeneration !== (authority.generation as number) + 1)) ||
      (authority.pendingLedgerHash !== null &&
        (typeof authority.pendingLedgerHash !== 'string' ||
          !HASH_PATTERN.test(authority.pendingLedgerHash)))
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Canonical child target ownership authority is malformed',
      );
    }
    return authority as unknown as ChildTargetOwnersAuthority;
  }

  private readChildTargetOwnersReceipts(
    ignoreTypedTemporaries = false,
  ): ChildTargetOwnersAuthorityReceipt[] {
    const directory = this.childTargetOwnersAuthorityDir();
    let names: string[];
    try {
      names = fs.readdirSync(directory).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const receipts: ChildTargetOwnersAuthorityReceipt[] = [];
    for (const name of names) {
      if (name === 'head.json' || name === 'reservations') continue;
      if (
        ignoreTypedTemporaries &&
        (/^\.head-v1-[0-9a-f]{32}-[0-9a-f]{32}-[0-9a-f]{64}\.tmp$/.test(name) ||
          /^\.receipt-(0|[1-9]\d*)-[0-9a-f]{64}-v1-[0-9a-f]{32}-[0-9a-f]{32}-[0-9a-f]{64}\.tmp$/.test(
            name,
          ))
      ) {
        continue;
      }
      const match = /^v1-(0|[1-9]\d*)-([0-9a-f]{64})\.json$/.exec(name);
      if (match === null || !Number.isSafeInteger(Number(match[1]))) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Canonical child target ownership receipt filename is invalid',
        );
      }
      const value = readJson(path.join(directory, name));
      if (
        value === null ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        Object.keys(value).sort().join('\u0000') !==
          ['generation', 'kind', 'ledgerHash', 'schemaVersion'].sort().join('\u0000')
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Canonical child target ownership receipt is malformed',
        );
      }
      const receipt = value as unknown as ChildTargetOwnersAuthorityReceipt;
      if (
        receipt.schemaVersion !== 1 ||
        receipt.kind !== 'canonical_child_target_owners_authority_receipt' ||
        receipt.generation !== Number(match[1]) ||
        receipt.ledgerHash !== match[2]
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Canonical child target ownership receipt identity is invalid',
        );
      }
      receipts.push(receipt);
    }
    receipts.sort((left, right) => left.generation - right.generation);
    if (receipts.some((receipt, index) => receipt.generation !== index)) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Canonical child target ownership receipt history is incomplete',
      );
    }
    return receipts;
  }

  private writeChildTargetOwnersReceipt(
    generation: number,
    ledgerHash: string,
    lease: ChildAuthorityLease,
  ): void {
    const receipt: ChildTargetOwnersAuthorityReceipt = {
      schemaVersion: 1,
      kind: 'canonical_child_target_owners_authority_receipt',
      generation,
      ledgerHash,
    };
    this.writeChildTargetOwnersAuthorityFile(
      this.childTargetOwnersReceiptPath(generation, ledgerHash),
      receipt,
      lease,
      true,
    );
  }

  private assertOwnersCoverJournalChildrenAndReservations(
    owners: ReadonlyMap<string, string>,
    reservations = this.readChildTargetReservationsRaw(),
  ): void {
    const justifiedOwners = new Map<string, string>();
    for (const reservation of reservations) {
      if (reservation.state === 'finalized') {
        this.proveReservationJournal(reservation, true);
      } else if (reservation.state === 'releasing') {
        if (reservation.journalHash === null) {
          if (
            !this.journalPublicationAuthorityProvesAbsent(
              reservation.goalId,
              reservation.operationId,
              true,
              true,
            )
          ) {
            throw new MutationCoordinatorError(
              'journal_corrupt',
              'Releasing reservation publication absence is not authoritative',
            );
          }
        } else {
          this.authoritativeRejectedJournalHash(reservation, true, true);
        }
      }
      for (const target of reservation.targets) {
        const key = this.childTargetKey(target.store, target.relativePath);
        const observedOwner = owners.get(key) ?? null;
        if (target.store === 'repository') {
          if (observedOwner !== null || target.previousOwnerGoalId !== null) {
            throw new MutationCoordinatorError(
              'journal_corrupt',
              'Global repository reservation has a Goal ownership claim',
            );
          }
          continue;
        }
        const valid =
          observedOwner === reservation.goalId ||
          ((reservation.state === 'reserved' || reservation.state === 'releasing') &&
            observedOwner === target.previousOwnerGoalId);
        if (!valid) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Canonical child target ownership ledger omits an operation-bound reservation',
          );
        }
        if (observedOwner === reservation.goalId) justifiedOwners.set(key, reservation.goalId);
      }
    }
    for (const goalDirectoryName of fs.readdirSync(this.options.paths.journalsDir)) {
      const journalDirectory = path.join(this.options.paths.journalsDir, goalDirectoryName);
      const stat = fs.lstatSync(journalDirectory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Goal journal directory identity is invalid',
        );
      }
      const identities: Array<{ name: string; goalId: string; operationId: string }> = [];
      for (const name of fs.readdirSync(journalDirectory)) {
        if (!JOURNAL_FILENAME_PATTERN.test(name)) continue;
        let identity: Record<string, unknown>;
        try {
          identity = JSON.parse(readUtf8NoFollow(path.join(journalDirectory, name))) as Record<
            string,
            unknown
          >;
        } catch (error) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            `Cannot inspect child ownership journal authority: ${String(error)}`,
          );
        }
        if (
          typeof identity.goalId !== 'string' ||
          typeof identity.operationId !== 'string' ||
          !UUID_PATTERN.test(identity.operationId)
        ) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Retained child ownership journal identity is malformed',
          );
        }
        identities.push({
          name: path.basename(resolveGoalJournalPath(this.options.paths, identity.goalId, identity.operationId)),
          goalId: identity.goalId, operationId: identity.operationId,
        });
      }
      // Discovery identifies candidate authority, not a trusted read location.
      // As before, verify every candidate at its own canonical Goal directory.
      for (const goalId of new Set(identities.map((identity) => identity.goalId))) {
        const goalIdentities = identities.filter((identity) => identity.goalId === goalId);
        this.withPinnedGoalJournalDirectory(goalId, false, (_directory, _assertPinned, authority) => {
          const contents = this.readGoalJournalBatch(authority, [...new Set(goalIdentities.map(({ name }) => name))]);
          for (const identity of goalIdentities) {
            const proven = this.readAuthorityProvenJournalVariant(
              identity.goalId,
              identity.operationId,
              { authority, content: contents.get(identity.name)! },
            );
            if (proven === null) {
              throw new MutationCoordinatorError(
                'journal_corrupt',
                'Retained child ownership journal is not authoritative',
              );
            }
            const journal = proven.journal;
            if (journal.state !== 'committed' && journal.state !== 'prepared') continue;
            for (const child of journal.children) {
              const key = this.childTargetKey(child.store, child.relativePath);
              const owner = owners.get(key) ?? null;
              if (
                (child.store === 'repository' && owner !== null) ||
                (child.store !== 'repository' && owner !== journal.goalId)
              ) {
                throw new MutationCoordinatorError(
                  'journal_corrupt',
                  'Canonical child target ownership ledger omits retained journal authority',
                );
              }
              if (child.store !== 'repository') justifiedOwners.set(key, journal.goalId);
            }
          }
        });
      }
    }
    for (const [key, owner] of owners) {
      if (justifiedOwners.get(key) !== owner) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Canonical child target ownership claim has no authoritative reservation or journal',
        );
      }
    }
  }

  private readChildTargetOwners(
    lease: ChildAuthorityLease,
    recoverGlobalAuthority = false,
  ): Map<string, string> {
    this.assertChildAuthorityLease(lease);
    const ledgerPath = this.childTargetOwnersPath();
    const authorityPath = this.childTargetOwnersAuthorityPath();
    if (recoverGlobalAuthority) {
      this.recoverChildTargetOwnersAuthorityTemporaries(lease);
      this.recoverChildTargetReservationTemporaries(lease);
    }
    let ledgerValue: unknown | null;
    let authorityValue: unknown | null;
    try {
      ledgerValue = readJson(ledgerPath);
      authorityValue = readJson(authorityPath);
    } catch (error) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Cannot read canonical child target ownership authority: ${String(error)}`,
      );
    }
    if (authorityValue === null) {
      if (this.childOrJournalAuthorityExists()) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Canonical child target ownership authority is missing after child or journal authority was established',
        );
      }
      const owners =
        ledgerValue === null ? new Map<string, string>() : this.parseChildTargetOwners(ledgerValue);
      if (owners.size !== 0) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Unbound canonical child target ownership ledger is not empty',
        );
      }
      const ledger = this.childTargetOwnersLedger(owners);
      const ledgerHash = this.childTargetAuthorityHash(owners, []);
      if (ledgerValue === null) durableWriteJson(ledgerPath, ledger, true);
      const authority: ChildTargetOwnersAuthority = {
        schemaVersion: 1,
        kind: 'canonical_child_target_owners_authority',
        generation: 0,
        ledgerHash,
        pendingGeneration: null,
        pendingLedgerHash: null,
      };
      fs.mkdirSync(this.childTargetOwnersAuthorityDir(), { recursive: true });
      this.writeChildTargetOwnersReceipt(0, ledgerHash, lease);
      this.writeChildTargetOwnersAuthorityFile(authorityPath, authority, lease, true);
      return owners;
    }
    if (ledgerValue === null) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Canonical child target ownership ledger is missing',
      );
    }
    const owners = this.parseChildTargetOwners(ledgerValue);
    const ledgerHash = this.childTargetAuthorityHash(owners);
    const authority = this.parseChildTargetOwnersAuthority(authorityValue);
    if (authority.pendingGeneration !== null && !recoverGlobalAuthority) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Canonical child target ownership pending generation requires scoped global recovery',
      );
    }
    const receipts = this.readChildTargetOwnersReceipts();
    const latestReceipt = receipts.at(-1);
    if (
      latestReceipt === undefined ||
      latestReceipt.generation < authority.generation ||
      latestReceipt.generation > (authority.pendingGeneration ?? authority.generation) ||
      (latestReceipt.generation === authority.generation &&
        latestReceipt.ledgerHash !== authority.ledgerHash) ||
      (latestReceipt.generation === authority.pendingGeneration &&
        latestReceipt.ledgerHash !== authority.pendingLedgerHash)
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Canonical child target ownership receipt history disagrees with authority',
      );
    }
    let reconciled = authority;
    if (authority.pendingGeneration !== null) {
      if (ledgerHash === authority.pendingLedgerHash) {
        fsyncDirectory(path.dirname(ledgerPath));
        try {
          fsyncDirectory(this.childTargetReservationsDir());
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        if (latestReceipt.generation === authority.generation) {
          this.writeChildTargetOwnersReceipt(
            authority.pendingGeneration as number,
            authority.pendingLedgerHash as string,
            lease,
          );
        }
        reconciled = {
          ...authority,
          generation: authority.pendingGeneration as number,
          ledgerHash: authority.pendingLedgerHash as string,
          pendingGeneration: null,
          pendingLedgerHash: null,
        };
      } else if (
        ledgerHash === authority.ledgerHash &&
        latestReceipt.generation === authority.generation
      ) {
        reconciled = { ...authority, pendingGeneration: null, pendingLedgerHash: null };
      } else {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Canonical child target ownership transition is ambiguous',
        );
      }
      this.writeChildTargetOwnersAuthorityFile(authorityPath, reconciled, lease);
    } else if (
      ledgerHash !== authority.ledgerHash ||
      latestReceipt.generation !== authority.generation
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Canonical child target ownership ledger was rolled back or substituted',
      );
    }
    this.assertOwnersCoverJournalChildrenAndReservations(owners);
    return owners;
  }

  private writeChildTargetOwners(
    owners: ReadonlyMap<string, string>,
    lease: ChildAuthorityLease,
  ): void {
    this.assertChildAuthorityLease(lease);
    const ledger = this.childTargetOwnersLedger(owners);
    const nextHash = this.childTargetAuthorityHash(owners);
    const currentOwners = this.readChildTargetOwners(lease);
    const currentHash = this.childTargetAuthorityHash(currentOwners);
    const authority = this.parseChildTargetOwnersAuthority(
      readJson(this.childTargetOwnersAuthorityPath()),
    );
    if (currentHash !== authority.ledgerHash) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Canonical child target ownership authority changed before update',
      );
    }
    if (nextHash === currentHash) return;
    this.publishChildTargetAuthorityMutation(
      nextHash,
      () => {
        durableWriteJson(this.childTargetOwnersPath(), ledger);
        fsyncDirectory(path.dirname(this.childTargetOwnersPath()));
      },
      lease,
    );
  }

  private claimChildTargetOwnership(journal: PreparedJournal, lease: ChildAuthorityLease): void {
    this.assertChildAuthorityLease(lease);
    const owners = this.readChildTargetOwners(lease);
    let changed = false;
    for (const child of journal.children) {
      if (child.store === 'repository') {
        if (owners.has(this.childTargetKey(child.store, child.relativePath))) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Global repository target has a Goal ownership claim',
          );
        }
        continue;
      }
      const key = this.childTargetKey(child.store, child.relativePath);
      const owner = owners.get(key) ?? null;
      if (owner !== child.previousOwnerGoalId && owner !== journal.goalId) {
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          `Canonical child target ownership changed after prepare: ${child.relativePath}`,
        );
      }
      if (owner !== journal.goalId) {
        owners.set(key, journal.goalId);
        changed = true;
      }
    }
    if (changed) this.writeChildTargetOwners(owners, lease);
  }

  private releaseChildTargetReservation(
    journal: PreparedJournal,
    proof: 'absent' | 'rejected',
    lease: ChildAuthorityLease,
  ): void {
    this.assertChildAuthorityLease(lease);
    const reservation = this.readChildTargetReservations(lease).find(
      (candidate) => candidate.operationId === journal.operationId,
    );
    if (reservation === undefined) return;
    const expectedTargets = journal.children
      .map((child) => ({
        store: child.store,
        relativePath: child.relativePath,
        previousOwnerGoalId: child.previousOwnerGoalId,
        previousHash: child.previousHash,
      }))
      .sort((left, right) =>
        this.childTargetKey(left.store, left.relativePath).localeCompare(
          this.childTargetKey(right.store, right.relativePath),
        ),
      );
    if (
      reservation.goalId !== journal.goalId ||
      hashJson(reservation.targets) !== hashJson(expectedTargets)
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Child target reservation release identity is invalid',
      );
    }
    if (proof === 'absent') {
      if (
        !this.journalPublicationAuthorityProvesAbsent(
          reservation.goalId,
          reservation.operationId,
          false,
          true,
        )
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target reservation publication absence is not authoritative',
        );
      }
    } else {
      this.authoritativeRejectedJournalHash(reservation, reservation.state === 'releasing');
    }
    if (reservation.state !== 'releasing') {
      this.writeChildTargetReservation(
        {
          ...reservation,
          state: 'releasing',
          journalHash:
            proof === 'absent' ? null : this.authoritativeRejectedJournalHash(reservation, false),
        },
        lease,
      );
      this.crash('child_targets_releasing', reservation.operationId);
    }
    this.restoreChildTargetOwnership(journal, lease);
    this.removeChildTargetReservation(journal.operationId, lease);
  }

  private restoreChildTargetOwnership(journal: PreparedJournal, lease: ChildAuthorityLease): void {
    this.assertChildAuthorityLease(lease);
    const owners = this.readChildTargetOwners(lease);
    let changed = false;
    for (const child of journal.children) {
      if (child.store === 'repository') {
        if (owners.has(this.childTargetKey(child.store, child.relativePath))) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Global repository target has a Goal ownership claim',
          );
        }
        continue;
      }
      const key = this.childTargetKey(child.store, child.relativePath);
      const owner = owners.get(key) ?? null;
      if (owner === child.previousOwnerGoalId) continue;
      if (owner !== journal.goalId) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Canonical child target ownership changed during rollback: ${child.relativePath}`,
        );
      }
      if (child.previousOwnerGoalId === null) owners.delete(key);
      else owners.set(key, child.previousOwnerGoalId);
      changed = true;
    }
    if (changed) this.writeChildTargetOwners(owners, lease);
  }

  private validateChildPath(filePath: string): void {
    this.captureChildAncestors(filePath, false);
  }

  private captureChildAncestors(
    filePath: string,
    createParents: boolean,
  ): Array<{ filePath: string; dev: bigint; ino: bigint }> {
    const candidate = path.resolve(filePath);
    const configuredRoots = [
      this.options.paths.dispatchAttemptsDir,
      this.options.paths.repositoriesDir,
      this.options.paths.worktreesDir,
      resolveTaskPlansDir(this.options.paths),
      resolveGoalControlsDir(this.options.paths),
    ];
    const root = configuredRoots.find((configured) => {
      const resolved = path.resolve(configured);
      return candidate !== resolved && candidate.startsWith(`${resolved}${path.sep}`);
    });
    if (root === undefined) {
      throw new MutationCoordinatorError(
        'unsafe_child_write',
        `Child write is outside an allowed canonical child root: ${filePath}`,
      );
    }
    const resolvedRoot = path.resolve(root);
    const relativeParent = path.relative(resolvedRoot, path.dirname(candidate));
    const components = relativeParent.length === 0 ? [] : relativeParent.split(path.sep);
    const ancestors: Array<{ filePath: string; dev: bigint; ino: bigint }> = [];
    let cursor = resolvedRoot;
    for (let index = -1; index < components.length; index += 1) {
      if (index >= 0) cursor = path.join(cursor, components[index]);
      if (createParents && index >= 0) {
        try {
          fs.mkdirSync(cursor);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
      let stat: fs.BigIntStats;
      try {
        stat = fs.lstatSync(cursor, { bigint: true });
      } catch (error) {
        if (!createParents && (error as NodeJS.ErrnoException).code === 'ENOENT') break;
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          `Canonical child parent is unavailable: ${String(error)}`,
        );
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          `Child path parent is a symlink or not a canonical directory: ${filePath}`,
        );
      }
      ancestors.push({ filePath: cursor, dev: stat.dev, ino: stat.ino });
    }
    try {
      const target = fs.lstatSync(candidate);
      if (!target.isFile() || target.isSymbolicLink()) {
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          `Child path target identity is not a regular file: ${filePath}`,
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return ancestors;
  }

  private assertChildAncestors(
    filePath: string,
    expected: readonly { filePath: string; dev: bigint; ino: bigint }[],
  ): void {
    const actual = this.captureChildAncestors(filePath, false);
    if (
      actual.length !== expected.length ||
      actual.some(
        (entry, index) =>
          entry.filePath !== expected[index].filePath ||
          entry.dev !== expected[index].dev ||
          entry.ino !== expected[index].ino,
      )
    ) {
      throw new MutationCoordinatorError(
        'unsafe_child_write',
        `Child path ancestry changed during publication: ${filePath}`,
      );
    }
  }

  private childTransactionLockPath(filePath: string): string {
    const candidate = path.resolve(filePath);
    const roots: Array<[string, string]> = [
      [resolveGoalControlsDir(this.options.paths), 'goal-controls.store.lock'],
      [resolveTaskPlansDir(this.options.paths), 'task-plans.store.lock'],
      [this.options.paths.dispatchAttemptsDir, 'dispatch-attempts.store.lock'],
      [this.options.paths.repositoriesDir, 'worktrees.store.lock'],
      [this.options.paths.worktreesDir, 'worktrees.store.lock'],
    ];
    const match = roots.find(([root]) => {
      const resolved = path.resolve(root);
      return candidate !== resolved && candidate.startsWith(`${resolved}${path.sep}`);
    });
    if (match === undefined) {
      throw new MutationCoordinatorError(
        'unsafe_child_write',
        `Child write is outside an allowed canonical child root: ${filePath}`,
      );
    }
    return path.join(this.options.paths.locksDir, match[1]);
  }

  private assertChildAuthorityLease(lease: ChildAuthorityLease): void {
    if (!this.#childAuthorityLeases.has(lease)) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Child authority lease is invalid or expired',
      );
    }
  }

  private withChildAuthorityLease<T>(
    lease: ChildAuthorityLease | undefined,
    action: (lease: ChildAuthorityLease) => T,
  ): T {
    if (lease !== undefined) {
      this.assertChildAuthorityLease(lease);
      return action(lease);
    }
    return withCanonicalStoreLock(this.childTargetOwnersPath() + '.lock', () => {
      const acquired = Object.freeze({}) as unknown as ChildAuthorityLease;
      this.#childAuthorityLeases.add(acquired);
      try {
        return action(acquired);
      } finally {
        this.#childAuthorityLeases.delete(acquired);
      }
    });
  }

  private withChildTransactionLocks<T>(
    filePaths: readonly string[],
    action: (lease: ChildAuthorityLease) => T,
  ): T {
    const childAuthorityLockPath = this.childTargetOwnersPath() + '.lock';
    const lockPaths = [
      childAuthorityLockPath,
      ...new Set(filePaths.map((filePath) => this.childTransactionLockPath(filePath))),
    ].sort();
    const acquire = (position: number, lease?: ChildAuthorityLease): T => {
      if (position === lockPaths.length) {
        if (lease === undefined) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Child transaction completed without its authority lease',
          );
        }
        return action(lease);
      }
      const lockPath = lockPaths[position];
      if (lockPath !== childAuthorityLockPath) {
        return withCanonicalStoreLock(lockPath, () => acquire(position + 1, lease));
      }
      return withCanonicalStoreLock(lockPath, () => {
        const acquired = Object.freeze({}) as unknown as ChildAuthorityLease;
        this.#childAuthorityLeases.add(acquired);
        try {
          return acquire(position + 1, acquired);
        } finally {
          this.#childAuthorityLeases.delete(acquired);
        }
      });
    };
    return acquire(0);
  }

  private descriptorDirectoryRoots(): readonly string[] {
    return process.platform === 'linux'
      ? ['/proc/self/fd', '/dev/fd']
      : ['/dev/fd', '/proc/self/fd'];
  }

  private traversableDescriptorDirectoryPath(
    descriptor: number,
    expected: fs.BigIntStats,
  ): string | null {
    for (const root of this.descriptorDirectoryRoots()) {
      const candidate = path.join(root, String(descriptor));
      try {
        const stat = fs.statSync(`${candidate}${path.sep}.`, { bigint: true });
        if (stat.dev === expected.dev && stat.ino === expected.ino && stat.isDirectory()) {
          return candidate;
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      }
    }
    return null;
  }

  private withDescriptorDirectory<T>(
    descriptor: number,
    expected: fs.BigIntStats,
    canonicalDirectory: string,
    action: (anchoredDirectory: string) => T,
  ): T {
    const traversable = this.traversableDescriptorDirectoryPath(descriptor, expected);
    if (traversable !== null) return action(traversable);
    if (process.platform !== 'darwin') {
      throw new MutationCoordinatorError(
        'unsafe_child_write',
        'This platform does not expose descriptor-anchored directory operations',
      );
    }

    // Darwin fdescfs cannot traverse fd/child. Enter the namespace once, then
    // verify cwd is the open parent vnode before any relative child operation.
    const originalDirectory = process.cwd();
    const originalStat = fs.statSync('.', { bigint: true });
    let result: T | undefined;
    let failure: unknown;
    try {
      process.chdir(canonicalDirectory);
      const entered = fs.statSync('.', { bigint: true });
      if (entered.dev !== expected.dev || entered.ino !== expected.ino || !entered.isDirectory()) {
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          `Canonical child parent changed while anchoring the transaction: ${canonicalDirectory}`,
        );
      }
      result = action('.');
    } catch (error) {
      failure = error;
    }

    try {
      process.chdir(originalDirectory);
      const restored = fs.statSync('.', { bigint: true });
      if (
        restored.dev !== originalStat.dev ||
        restored.ino !== originalStat.ino ||
        !restored.isDirectory()
      ) {
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          'Cannot restore the process directory after a descriptor-anchored child transaction',
        );
      }
    } catch (restoreError) {
      failure =
        failure === undefined
          ? restoreError
          : new AggregateError(
              [failure, restoreError],
              'Descriptor-anchored child transaction failed and the process directory could not be restored',
              { cause: failure },
            );
    }

    if (failure !== undefined) throw failure;
    return result as T;
  }

  private readAnchoredChild(filePath: string): string | null {
    let descriptor: number | undefined;
    let content: string | null = null;
    let failure: unknown;
    try {
      descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile()) {
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          `Child path target identity is not a regular file: ${filePath}`,
        );
      }
      content = fs.readFileSync(descriptor, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failure = error;
    }
    if (descriptor !== undefined) {
      try {
        fs.closeSync(descriptor);
      } catch (cleanupError) {
        failure =
          failure === undefined
            ? cleanupError
            : new AggregateError(
                [failure, cleanupError],
                `child read failed for ${filePath}, and descriptor cleanup also failed`,
                { cause: failure },
              );
      }
    }
    if (failure !== undefined) throw failure;
    return content;
  }

  private secureChildTransaction(
    filePath: string,
    expectedHash: string | null,
    replacementContent: string | null,
  ): void {
    const expectedAncestors = this.captureChildAncestors(filePath, true);
    const parent = path.dirname(filePath);
    const parentDescriptor = fs.openSync(
      parent,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
    );
    let failure: unknown;
    try {
      const parentStat = fs.fstatSync(parentDescriptor, { bigint: true });
      const expectedParent = expectedAncestors[expectedAncestors.length - 1];
      if (
        expectedParent === undefined ||
        parentStat.dev !== expectedParent.dev ||
        parentStat.ino !== expectedParent.ino
      ) {
        throw new MutationCoordinatorError(
          'unsafe_child_write',
          `Child parent changed before publication: ${filePath}`,
        );
      }
      this.withDescriptorDirectory(parentDescriptor, parentStat, parent, (anchoredParent) => {
        this.assertChildAncestors(filePath, expectedAncestors);
        const targetPath = path.join(anchoredParent, path.basename(filePath));
        const nonce = `${process.pid}.${randomBytes(8).toString('hex')}`;
        const current = this.readAnchoredChild(targetPath);
        const currentHash = current === null ? null : hash(current);
        const replacementHash = replacementContent === null ? null : hash(replacementContent);
        const targetIdentity = hash(path.basename(filePath));
        const expectedIdentity = expectedHash ?? 'absent';
        const replacementIdentity = replacementHash ?? 'absent';
        const sidecarPrefix = `.childtxn-v1-${targetIdentity}-${expectedIdentity}-${replacementIdentity}-`;
        const temporaryPath = path.join(anchoredParent, `${sidecarPrefix}${nonce}.tmp`);
        const backupPath = path.join(anchoredParent, `${sidecarPrefix}${nonce}.previous`);
        let completedSidecarsRemoved = false;
        const typedSidecar = new RegExp(
          `^\\.childtxn-v1-${targetIdentity}-([0-9a-f]{64}|absent)-([0-9a-f]{64}|absent)-[1-9]\\d*\\.[0-9a-f]{16}\\.(tmp|previous)$`,
        );
        for (const name of fs.readdirSync(anchoredParent).sort()) {
          if (!name.startsWith(`.childtxn-v1-${targetIdentity}-`)) continue;
          const matched = typedSidecar.exec(name);
          if (matched === null) {
            throw new MutationCoordinatorError(
              'journal_corrupt',
              `Child transaction contains unknown or substituted sidecar: ${filePath}`,
            );
          }
          const sidecarExpectedHash = matched[1] === 'absent' ? null : matched[1];
          const sidecarReplacementHash = matched[2] === 'absent' ? null : matched[2];
          if (sidecarReplacementHash !== currentHash) {
            throw new MutationCoordinatorError(
              'journal_corrupt',
              `Child transaction sidecar is not bound to the current publication: ${filePath}`,
            );
          }
          const sidecarPath = path.join(anchoredParent, name);
          const sidecarContent = this.readAnchoredChild(sidecarPath);
          const requiredHash =
            matched[3] === 'previous' ? sidecarExpectedHash : sidecarReplacementHash;
          if (
            sidecarContent === null ||
            requiredHash === null ||
            hash(sidecarContent) !== requiredHash
          ) {
            throw new MutationCoordinatorError(
              'journal_corrupt',
              `Child transaction sidecar content is substituted: ${filePath}`,
            );
          }
          fs.unlinkSync(sidecarPath);
          completedSidecarsRemoved = true;
        }
        if (completedSidecarsRemoved) {
          fs.fsyncSync(parentDescriptor);
          this.assertChildAncestors(filePath, expectedAncestors);
          const stableContent = this.readAnchoredChild(targetPath);
          if ((stableContent === null ? null : hash(stableContent)) !== currentHash) {
            throw new MutationCoordinatorError(
              'journal_corrupt',
              `Published child changed while cleaning transaction sidecars: ${filePath}`,
            );
          }
        }
        if (currentHash === replacementHash) {
          fs.fsyncSync(parentDescriptor);
          this.assertChildAncestors(filePath, expectedAncestors);
          const durableContent = this.readAnchoredChild(targetPath);
          if ((durableContent === null ? null : hash(durableContent)) !== replacementHash) {
            throw new MutationCoordinatorError(
              'journal_corrupt',
              `Published child changed while proving idempotent durability: ${filePath}`,
            );
          }
          return;
        }
        if (currentHash !== expectedHash) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            `Child changed after journal prepare: ${filePath}`,
          );
        }

        let temporaryExists = false;
        let backupExists = false;
        let published = false;
        let publicationDurable = false;
        try {
          if (replacementContent !== null) {
            const descriptor = fs.openSync(
              temporaryPath,
              fs.constants.O_WRONLY |
                fs.constants.O_CREAT |
                fs.constants.O_EXCL |
                fs.constants.O_NOFOLLOW,
              0o600,
            );
            temporaryExists = true;
            let writeFailure: unknown;
            try {
              fs.writeFileSync(descriptor, replacementContent, 'utf8');
              fs.fsyncSync(descriptor);
            } catch (error) {
              writeFailure = error;
            }
            try {
              fs.closeSync(descriptor);
            } catch (cleanupError) {
              if (writeFailure !== undefined) {
                throw new AggregateError(
                  [writeFailure, cleanupError],
                  `child write failed for ${filePath}, and descriptor cleanup also failed`,
                  { cause: writeFailure },
                );
              }
              throw cleanupError;
            }
            if (writeFailure !== undefined) throw writeFailure;
          }
          if (current !== null) {
            fs.linkSync(targetPath, backupPath);
            backupExists = true;
            const backup = this.readAnchoredChild(backupPath);
            if (backup === null || hash(backup) !== currentHash) {
              throw new MutationCoordinatorError(
                'journal_corrupt',
                `Child backup changed during replacement: ${filePath}`,
              );
            }
          }
          const compared = this.readAnchoredChild(targetPath);
          if ((compared === null ? null : hash(compared)) !== expectedHash) {
            throw new MutationCoordinatorError(
              'journal_corrupt',
              `Child changed during atomic replacement: ${filePath}`,
            );
          }

          if (replacementContent === null) {
            fs.unlinkSync(targetPath);
          } else {
            fs.renameSync(temporaryPath, targetPath);
            temporaryExists = false;
          }
          published = true;
          this.crash('child_publication_unflushed');
          fs.fsyncSync(parentDescriptor);
          this.assertChildAncestors(filePath, expectedAncestors);
          const publishedContent = this.readAnchoredChild(targetPath);
          if ((publishedContent === null ? null : hash(publishedContent)) !== replacementHash) {
            throw new MutationCoordinatorError(
              'journal_corrupt',
              `Published child changed during replacement: ${filePath}`,
            );
          }
          publicationDurable = true;
          if (backupExists) {
            fs.unlinkSync(backupPath);
            backupExists = false;
            fs.fsyncSync(parentDescriptor);
          }
        } catch (error) {
          const errors: unknown[] = [error];
          if (published && !publicationDurable) {
            try {
              if (backupExists) {
                fs.renameSync(backupPath, targetPath);
                backupExists = false;
              } else if (replacementContent !== null) {
                fs.unlinkSync(targetPath);
              }
              fs.fsyncSync(parentDescriptor);
            } catch (restoreError) {
              errors.push(restoreError);
            }
          }
          if (temporaryExists) {
            try {
              fs.unlinkSync(temporaryPath);
            } catch (cleanupError) {
              errors.push(cleanupError);
            }
          }
          if (backupExists) {
            try {
              fs.unlinkSync(backupPath);
            } catch (cleanupError) {
              errors.push(cleanupError);
            }
          }
          if (errors.length > 1) {
            throw new AggregateError(errors, `child transaction failed for ${filePath}`, {
              cause: error,
            });
          }
          throw error;
        }
      });
    } catch (error) {
      failure = error;
    }
    try {
      fs.closeSync(parentDescriptor);
    } catch (cleanupError) {
      failure =
        failure === undefined
          ? cleanupError
          : new AggregateError(
              [failure, cleanupError],
              `child transaction failed for ${filePath}, and parent descriptor cleanup also failed`,
              { cause: failure },
            );
    }
    if (failure !== undefined) throw failure;
  }

  private readChildContent(filePath: string): string | null {
    const ancestors = this.captureChildAncestors(filePath, false);
    let descriptor: number | undefined;
    try {
      descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const content = fs.readFileSync(descriptor, 'utf8');
      this.assertChildAncestors(filePath, ancestors);
      return content;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.assertChildAncestors(filePath, ancestors);
        return null;
      }
      throw error;
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
  }

  private readIngressStateRaw(): IngressState {
    let value: unknown | null;
    try {
      value = readJson(this.options.paths.ingressStateFile);
    } catch (error) {
      throw new MutationCoordinatorError(
        'ingress_corrupt',
        `Cannot read durable ingress state: ${String(error)}`,
      );
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new MutationCoordinatorError(
        'ingress_corrupt',
        'Durable ingress state is missing or malformed',
      );
    }
    const state = value as Partial<IngressState>;
    if (
      Object.keys(state as Record<string, unknown>)
        .sort()
        .join('\u0000') !==
        [
          'highWatermark',
          'initializationId',
          'kind',
          'nextIngressSeq',
          'recordsHash',
          'reservedIngressSeq',
          'schemaVersion',
        ]
          .sort()
          .join('\u0000') ||
      state.schemaVersion !== 1 ||
      state.kind !== 'mutation_ingress_state' ||
      typeof state.initializationId !== 'string' ||
      !/^[0-9a-f]{32}$/.test(state.initializationId) ||
      typeof state.nextIngressSeq !== 'string' ||
      typeof state.highWatermark !== 'string' ||
      !/^(0|[1-9]\d*)$/.test(state.nextIngressSeq) ||
      !/^(0|[1-9]\d*)$/.test(state.highWatermark) ||
      toBigInt(state.nextIngressSeq) > UINT64_MAX ||
      toBigInt(state.highWatermark) > UINT64_MAX ||
      toBigInt(state.nextIngressSeq) !== toBigInt(state.highWatermark) + 1n ||
      typeof state.recordsHash !== 'string' ||
      !HASH_PATTERN.test(state.recordsHash) ||
      (state.reservedIngressSeq !== null &&
        (typeof state.reservedIngressSeq !== 'string' ||
          state.reservedIngressSeq !== state.highWatermark ||
          state.reservedIngressSeq === '0'))
    ) {
      throw new MutationCoordinatorError('ingress_corrupt', 'Durable ingress state is invalid');
    }
    return state as IngressState;
  }

  private ingressStateAuthorityDir(): string {
    return path.join(this.options.paths.ingressDir, 'state-authority');
  }

  private ingressStateAuthorityPath(): string {
    return path.join(this.ingressStateAuthorityDir(), 'head.json');
  }

  private ingressStateReceiptPath(generation: number, stateHash: string): string {
    return path.join(this.ingressStateAuthorityDir(), `v1-${generation}-${stateHash}.json`);
  }

  private ingressStateAnchorDir(): string {
    return path.join(this.options.paths.baseDir, 'ingress-state-anchor');
  }

  private ingressStateAnchorPath(): string {
    return path.join(this.ingressStateAnchorDir(), 'head.json');
  }

  private ingressStateAnchorReceiptPath(generation: number, stateHash: string): string {
    return path.join(this.ingressStateAnchorDir(), `v1-${generation}-${stateHash}.json`);
  }

  private writeIngressStateAuthorityFile(
    directory: string,
    filePath: string,
    value: IngressStateAuthority | IngressStateAuthorityReceipt,
    exclusive = false,
  ): void {
    const content = `${JSON.stringify(value, null, 2)}\n`;
    const prefix =
      value.kind === 'mutation_ingress_state_authority'
        ? 'head'
        : `receipt-${value.generation}-${value.stateHash}`;
    durableWrite(
      filePath,
      content,
      exclusive,
      path.join(directory, `.${prefix}-v1-${hash(content)}.tmp`),
      () => this.crash('ingress_authority_temporary'),
    );
  }

  private ingressStateAuthorityTransitionAllowed(
    current: IngressStateAuthority | null,
    next: IngressStateAuthority,
  ): boolean {
    if (current === null) return next.generation === 0 && next.pendingGeneration === null;
    if (hashJson(current) === hashJson(next)) return true;
    if (
      next.generation === current.generation &&
      next.stateHash === current.stateHash &&
      next.pendingGeneration === current.generation + 1 &&
      next.pendingStateHash !== null
    )
      return true;
    if (
      current.pendingGeneration !== null &&
      ((next.generation === current.pendingGeneration &&
        next.stateHash === current.pendingStateHash &&
        next.pendingGeneration === null &&
        next.pendingStateHash === null) ||
        (next.generation === current.generation &&
          next.stateHash === current.stateHash &&
          next.pendingGeneration === null &&
          next.pendingStateHash === null))
    )
      return true;
    return false;
  }

  private recoverIngressStateAuthorityTemporaries(directory: string): void {
    let names: string[];
    try {
      names = fs.readdirSync(directory).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const name of names) {
      if (name === 'head.json' || /^v1-(0|[1-9]\d*)-[0-9a-f]{64}\.json$/.test(name)) continue;
      const headMatch = /^\.head-v1-([0-9a-f]{64})\.tmp$/.exec(name);
      const receiptMatch = /^\.receipt-(0|[1-9]\d*)-([0-9a-f]{64})-v1-([0-9a-f]{64})\.tmp$/.exec(
        name,
      );
      if (headMatch === null && receiptMatch === null) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          `Ingress state authority contains an unknown file: ${name}`,
        );
      }
      const temporaryPath = path.join(directory, name);
      const content = fsyncReadStableNoFollow(temporaryPath);
      if (hash(content) !== (headMatch?.[1] ?? receiptMatch?.[3])) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          'Ingress state authority temporary hash is invalid',
        );
      }
      const value = JSON.parse(content) as unknown;
      if (receiptMatch !== null) {
        const receipt = value as IngressStateAuthorityReceipt;
        if (
          receipt.schemaVersion !== 1 ||
          receipt.kind !== 'mutation_ingress_state_authority_receipt' ||
          receipt.generation !== Number(receiptMatch[1]) ||
          receipt.stateHash !== receiptMatch[2]
        ) {
          throw new MutationCoordinatorError(
            'ingress_corrupt',
            'Ingress state authority receipt temporary identity is invalid',
          );
        }
        const target = path.join(directory, `v1-${receipt.generation}-${receipt.stateHash}.json`);
        const existing = readJson(target);
        if (existing === null) fs.linkSync(temporaryPath, target);
        else if (hashJson(existing) !== hashJson(receipt)) {
          throw new MutationCoordinatorError(
            'ingress_corrupt',
            'Ingress state authority receipt temporary conflicts with target',
          );
        }
        fs.unlinkSync(temporaryPath);
        fsyncDirectory(directory);
      } else {
        const next = this.parseIngressStateAuthority(value);
        const headPath = path.join(directory, 'head.json');
        const currentValue = readJson(headPath);
        const current =
          currentValue === null ? null : this.parseIngressStateAuthority(currentValue);
        if (!this.ingressStateAuthorityTransitionAllowed(current, next)) {
          throw new MutationCoordinatorError(
            'ingress_corrupt',
            'Ingress state authority head temporary transition is invalid',
          );
        }
        fs.renameSync(temporaryPath, headPath);
        fsyncDirectory(directory);
      }
    }
  }

  private parseIngressStateAuthority(value: unknown): IngressStateAuthority {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new MutationCoordinatorError('ingress_corrupt', 'Ingress state authority is missing');
    }
    const authority = value as Record<string, unknown>;
    if (
      Object.keys(authority).sort().join('\u0000') !==
        [
          'generation',
          'kind',
          'pendingGeneration',
          'pendingStateHash',
          'schemaVersion',
          'stateHash',
        ]
          .sort()
          .join('\u0000') ||
      authority.schemaVersion !== 1 ||
      authority.kind !== 'mutation_ingress_state_authority' ||
      !Number.isSafeInteger(authority.generation) ||
      (authority.generation as number) < 0 ||
      typeof authority.stateHash !== 'string' ||
      !HASH_PATTERN.test(authority.stateHash) ||
      (authority.pendingGeneration === null) !== (authority.pendingStateHash === null) ||
      (authority.pendingGeneration !== null &&
        (!Number.isSafeInteger(authority.pendingGeneration) ||
          authority.pendingGeneration !== (authority.generation as number) + 1)) ||
      (authority.pendingStateHash !== null &&
        (typeof authority.pendingStateHash !== 'string' ||
          !HASH_PATTERN.test(authority.pendingStateHash)))
    ) {
      throw new MutationCoordinatorError('ingress_corrupt', 'Ingress state authority is malformed');
    }
    return authority as unknown as IngressStateAuthority;
  }

  private readIngressStateReceipts(
    directory = this.ingressStateAuthorityDir(),
  ): IngressStateAuthorityReceipt[] {
    let names: string[];
    try {
      names = fs.readdirSync(directory).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const receipts: IngressStateAuthorityReceipt[] = [];
    for (const name of names) {
      if (name === 'head.json') continue;
      const match = /^v1-(0|[1-9]\d*)-([0-9a-f]{64})\.json$/.exec(name);
      if (match === null || !Number.isSafeInteger(Number(match[1]))) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          'Ingress state authority receipt filename is invalid',
        );
      }
      const value = readJson(path.join(directory, name));
      if (
        value === null ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        Object.keys(value).sort().join('\u0000') !==
          ['generation', 'kind', 'schemaVersion', 'stateHash'].sort().join('\u0000')
      ) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          'Ingress state authority receipt is malformed',
        );
      }
      const receipt = value as unknown as IngressStateAuthorityReceipt;
      if (
        receipt.schemaVersion !== 1 ||
        receipt.kind !== 'mutation_ingress_state_authority_receipt' ||
        receipt.generation !== Number(match[1]) ||
        receipt.stateHash !== match[2]
      ) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          'Ingress state authority receipt identity is invalid',
        );
      }
      receipts.push(receipt);
    }
    receipts.sort((left, right) => left.generation - right.generation);
    if (receipts.some((receipt, index) => receipt.generation !== index)) {
      throw new MutationCoordinatorError(
        'ingress_corrupt',
        'Ingress state authority receipt history is incomplete',
      );
    }
    return receipts;
  }

  private writeIngressStateReceipt(
    generation: number,
    stateHash: string,
    directory = this.ingressStateAuthorityDir(),
  ): void {
    const receipt: IngressStateAuthorityReceipt = {
      schemaVersion: 1,
      kind: 'mutation_ingress_state_authority_receipt',
      generation,
      stateHash,
    };
    this.writeIngressStateAuthorityFile(
      directory,
      path.join(directory, `v1-${generation}-${stateHash}.json`),
      receipt,
      true,
    );
  }

  private initializeIngressStateAuthority(state: IngressState): void {
    const stateHash = hashJson(state);
    const authority: IngressStateAuthority = {
      schemaVersion: 1,
      kind: 'mutation_ingress_state_authority',
      generation: 0,
      stateHash,
      pendingGeneration: null,
      pendingStateHash: null,
    };
    for (const directory of [this.ingressStateAuthorityDir(), this.ingressStateAnchorDir()]) {
      fs.mkdirSync(directory, { recursive: true });
      this.writeIngressStateReceipt(0, stateHash, directory);
      this.writeIngressStateAuthorityFile(
        directory,
        path.join(directory, 'head.json'),
        authority,
        true,
      );
    }
  }

  private readIngressState(): IngressState {
    this.recoverIngressStateAuthorityTemporaries(this.ingressStateAuthorityDir());
    this.recoverIngressStateAuthorityTemporaries(this.ingressStateAnchorDir());
    const state = this.readIngressStateRaw();
    let authority = this.parseIngressStateAuthority(readJson(this.ingressStateAuthorityPath()));
    let anchor = this.parseIngressStateAuthority(readJson(this.ingressStateAnchorPath()));
    if (hashJson(authority) !== hashJson(anchor)) {
      if (this.ingressStateAuthorityTransitionAllowed(anchor, authority)) {
        this.writeIngressStateAuthorityFile(
          this.ingressStateAnchorDir(),
          this.ingressStateAnchorPath(),
          authority,
        );
        anchor = authority;
      } else if (this.ingressStateAuthorityTransitionAllowed(authority, anchor)) {
        this.writeIngressStateAuthorityFile(
          this.ingressStateAuthorityDir(),
          this.ingressStateAuthorityPath(),
          anchor,
        );
        authority = anchor;
      } else {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          'Ingress state authority and external anchor disagree',
        );
      }
    }
    let receipts = this.readIngressStateReceipts();
    let anchorReceipts = this.readIngressStateReceipts(this.ingressStateAnchorDir());
    if (hashJson(receipts) !== hashJson(anchorReceipts)) {
      const internalLatest = receipts.at(-1);
      const anchorLatest = anchorReceipts.at(-1);
      if (
        authority.pendingGeneration !== null &&
        internalLatest?.generation === authority.pendingGeneration &&
        internalLatest.stateHash === authority.pendingStateHash &&
        anchorLatest?.generation === authority.generation
      ) {
        this.writeIngressStateReceipt(
          internalLatest.generation,
          internalLatest.stateHash,
          this.ingressStateAnchorDir(),
        );
        anchorReceipts = this.readIngressStateReceipts(this.ingressStateAnchorDir());
      } else if (
        authority.pendingGeneration !== null &&
        anchorLatest?.generation === authority.pendingGeneration &&
        anchorLatest.stateHash === authority.pendingStateHash &&
        internalLatest?.generation === authority.generation
      ) {
        this.writeIngressStateReceipt(anchorLatest.generation, anchorLatest.stateHash);
        receipts = this.readIngressStateReceipts();
      }
      if (hashJson(receipts) !== hashJson(anchorReceipts)) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          'Ingress state receipt history was rolled back or substituted',
        );
      }
    }
    const latest = receipts.at(-1);
    const stateHash = hashJson(state);
    if (
      latest === undefined ||
      latest.generation < authority.generation ||
      latest.generation > (authority.pendingGeneration ?? authority.generation) ||
      (latest.generation === authority.generation && latest.stateHash !== authority.stateHash) ||
      (latest.generation === authority.pendingGeneration &&
        latest.stateHash !== authority.pendingStateHash)
    ) {
      throw new MutationCoordinatorError(
        'ingress_corrupt',
        'Ingress state authority receipt history disagrees with its head',
      );
    }
    if (authority.pendingGeneration !== null) {
      let reconciled: IngressStateAuthority;
      if (stateHash === authority.pendingStateHash) {
        fsyncDirectory(path.dirname(this.options.paths.ingressStateFile));
        if (latest.generation === authority.generation) {
          this.writeIngressStateReceipt(
            authority.pendingGeneration as number,
            authority.pendingStateHash as string,
          );
          this.writeIngressStateReceipt(
            authority.pendingGeneration as number,
            authority.pendingStateHash as string,
            this.ingressStateAnchorDir(),
          );
        }
        reconciled = {
          ...authority,
          generation: authority.pendingGeneration as number,
          stateHash: authority.pendingStateHash as string,
          pendingGeneration: null,
          pendingStateHash: null,
        };
      } else if (stateHash === authority.stateHash && latest.generation === authority.generation) {
        reconciled = { ...authority, pendingGeneration: null, pendingStateHash: null };
      } else {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          'Ingress state authority transition is ambiguous',
        );
      }
      this.writeIngressStateAuthorityFile(
        this.ingressStateAuthorityDir(),
        this.ingressStateAuthorityPath(),
        reconciled,
      );
      this.writeIngressStateAuthorityFile(
        this.ingressStateAnchorDir(),
        this.ingressStateAnchorPath(),
        reconciled,
      );
    } else if (stateHash !== authority.stateHash || latest.generation !== authority.generation) {
      throw new MutationCoordinatorError(
        'ingress_corrupt',
        'Ingress state was rolled back or substituted',
      );
    }
    return state;
  }

  private writeIngressState(next: IngressState): void {
    const current = this.readIngressState();
    const authority = this.parseIngressStateAuthority(readJson(this.ingressStateAuthorityPath()));
    if (authority.stateHash !== hashJson(current)) {
      throw new MutationCoordinatorError(
        'ingress_corrupt',
        'Ingress state authority changed before update',
      );
    }
    const nextHash = hashJson(next);
    if (nextHash === authority.stateHash) return;
    const pending: IngressStateAuthority = {
      ...authority,
      pendingGeneration: authority.generation + 1,
      pendingStateHash: nextHash,
    };
    this.writeIngressStateAuthorityFile(
      this.ingressStateAuthorityDir(),
      this.ingressStateAuthorityPath(),
      pending,
    );
    this.writeIngressStateAuthorityFile(
      this.ingressStateAnchorDir(),
      this.ingressStateAnchorPath(),
      pending,
    );
    durableWriteJson(this.options.paths.ingressStateFile, next);
    fsyncDirectory(path.dirname(this.options.paths.ingressStateFile));
    this.writeIngressStateReceipt(pending.pendingGeneration as number, nextHash);
    this.writeIngressStateReceipt(
      pending.pendingGeneration as number,
      nextHash,
      this.ingressStateAnchorDir(),
    );
    const committed: IngressStateAuthority = {
      ...pending,
      generation: pending.pendingGeneration as number,
      stateHash: nextHash,
      pendingGeneration: null,
      pendingStateHash: null,
    };
    this.writeIngressStateAuthorityFile(
      this.ingressStateAuthorityDir(),
      this.ingressStateAuthorityPath(),
      committed,
    );
    this.writeIngressStateAuthorityFile(
      this.ingressStateAnchorDir(),
      this.ingressStateAnchorPath(),
      committed,
    );
  }

  private writeIngressRecord(record: IngressEntry | IngressTombstone, state: IngressState): void {
    const content = `${JSON.stringify(record, null, 2)}\n`;
    const ingressSeq =
      record.kind === 'mutation_intent' ? record.intent.ingressSeq : record.ingressSeq;
    const temporaryPath = path.join(
      this.options.paths.ingressInboxDir,
      `.${ingressSeq}.json.ingress-v1-${state.initializationId}-${hash(content)}.tmp`,
    );
    durableWrite(
      resolveIngressEntryPath(this.options.paths, ingressSeq),
      content,
      true,
      temporaryPath,
    );
  }

  private recoverIngressTemporaryFilesLocked(state: IngressState): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.options.paths.ingressInboxDir).sort();
    } catch (error) {
      throw new MutationCoordinatorError(
        'ingress_corrupt',
        `Durable ingress inbox is unavailable: ${String(error)}`,
      );
    }
    for (const name of names) {
      if (/^[1-9]\d*\.json$/.test(name)) continue;
      const match = INGRESS_TEMPORARY_FILENAME_PATTERN.exec(name);
      if (match === null) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          `Ingress filename is invalid: ${name}`,
        );
      }
      const [, ingressSeq, initializationId, declaredHash] = match;
      if (
        initializationId !== state.initializationId ||
        toBigInt(ingressSeq) > toBigInt(state.highWatermark)
      ) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          `Ingress temporary owner is invalid: ${name}`,
        );
      }
      const temporaryPath = path.join(this.options.paths.ingressInboxDir, name);
      let descriptor: number | undefined;
      let recoveryFailure: unknown;
      try {
        descriptor = fs.openSync(temporaryPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        const opened = fs.fstatSync(descriptor, { bigint: true });
        if (!opened.isFile()) {
          throw new Error('temporary recovery target is not a regular file');
        }
        fs.fsyncSync(descriptor);
        const content = fs.readFileSync(descriptor, 'utf8');
        const afterRead = fs.fstatSync(descriptor, { bigint: true });
        const named = fs.lstatSync(temporaryPath, { bigint: true });
        if (
          afterRead.dev !== opened.dev ||
          afterRead.ino !== opened.ino ||
          afterRead.size !== opened.size ||
          afterRead.mtimeNs !== opened.mtimeNs ||
          afterRead.ctimeNs !== opened.ctimeNs ||
          named.dev !== opened.dev ||
          named.ino !== opened.ino ||
          !named.isFile() ||
          named.isSymbolicLink()
        ) {
          throw new Error('temporary recovery target changed identity while proving durability');
        }
        if (hash(content) !== declaredHash) {
          throw new Error('temporary content hash does not match its recovery identity');
        }
        const record = this.parseIngressRecord(JSON.parse(content) as unknown, ingressSeq);
        const canonicalPath = resolveIngressEntryPath(this.options.paths, ingressSeq);
        let canonical: string | null;
        try {
          canonical = readUtf8NoFollow(canonicalPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') canonical = null;
          else throw error;
        }
        if (canonical === null) {
          if (state.reservedIngressSeq !== ingressSeq) {
            throw new Error(`Ingress temporary ${name} has no active owner reservation`);
          }
          const beforeLink = fs.lstatSync(temporaryPath, { bigint: true });
          const beforeLinkDescriptor = fs.fstatSync(descriptor, { bigint: true });
          if (
            beforeLink.dev !== opened.dev ||
            beforeLink.ino !== opened.ino ||
            beforeLinkDescriptor.dev !== opened.dev ||
            beforeLinkDescriptor.ino !== opened.ino ||
            beforeLinkDescriptor.size !== opened.size ||
            beforeLinkDescriptor.mtimeNs !== opened.mtimeNs ||
            beforeLinkDescriptor.ctimeNs !== opened.ctimeNs ||
            !beforeLink.isFile() ||
            beforeLink.isSymbolicLink()
          ) {
            throw new Error('temporary recovery target changed identity before publication');
          }
          fs.linkSync(temporaryPath, canonicalPath);
        } else {
          if (canonical !== content) {
            throw new Error(`Ingress temporary ${name} conflicts with its canonical target`);
          }
          this.parseIngressRecord(JSON.parse(canonical) as unknown, ingressSeq);
        }
        if (record.kind === 'mutation_intent' && record.intent.ingressSeq !== ingressSeq) {
          throw new Error(`Ingress temporary ${name} changed identity`);
        }
      } catch (error) {
        recoveryFailure = error;
      }
      if (descriptor !== undefined) {
        try {
          fs.closeSync(descriptor);
        } catch (cleanupError) {
          recoveryFailure =
            recoveryFailure === undefined
              ? cleanupError
              : new AggregateError(
                  [recoveryFailure, cleanupError],
                  `Ingress temporary recovery failed for ${name}, and descriptor cleanup also failed`,
                  { cause: recoveryFailure },
                );
        }
      }
      if (recoveryFailure !== undefined) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          `Cannot recover ingress temporary ${name}: ${String(recoveryFailure)}`,
        );
      }
      try {
        fs.unlinkSync(temporaryPath);
        fsyncDirectory(this.options.paths.ingressInboxDir);
      } catch (error) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          `Cannot durably complete ingress temporary ${name}: ${String(error)}`,
        );
      }
    }
  }

  private ingressRecordsHash(highWatermark: DecimalUint64): string {
    const names = fs.readdirSync(this.options.paths.ingressInboxDir).sort();
    if (BigInt(names.length) !== toBigInt(highWatermark)) {
      throw new MutationCoordinatorError(
        'ingress_corrupt',
        'Ingress record manifest cannot cover an incomplete inbox',
      );
    }
    const manifest = names.map((name) => {
      const match = /^([1-9]\d*)\.json$/.exec(name);
      if (match === null || toBigInt(match[1]) > toBigInt(highWatermark)) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          `Ingress record manifest contains invalid filename ${name}`,
        );
      }
      const content = readUtf8NoFollow(path.join(this.options.paths.ingressInboxDir, name));
      const record = this.parseIngressRecord(JSON.parse(content) as unknown, match[1]);
      return {
        ingressSeq: match[1],
        kind: record.kind,
        contentHash: hash(content),
      };
    });
    return hashJson(manifest);
  }

  private readIngressEntries(): IngressEntry[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.options.paths.ingressInboxDir).sort();
    } catch (error) {
      throw new MutationCoordinatorError(
        'ingress_corrupt',
        `Durable ingress inbox is unavailable: ${String(error)}`,
      );
    }
    const state = this.readIngressState();
    const entries: IngressEntry[] = [];
    for (const name of names) {
      const match = /^([1-9]\d*)\.json$/.exec(name);
      if (!match || toBigInt(match[1]) > toBigInt(state.highWatermark)) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          `Ingress filename is invalid: ${name}`,
        );
      }
      const ingressSeq = match[1];
      const filePath = path.join(this.options.paths.ingressInboxDir, name);
      let value: unknown;
      try {
        value = JSON.parse(readUtf8NoFollow(filePath)) as unknown;
      } catch (error) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          `Cannot read ingress record ${name}: ${String(error)}`,
        );
      }
      const entry = this.parseIngressRecord(value, ingressSeq);
      if (entry.kind === 'mutation_intent') entries.push(entry);
    }
    if (BigInt(names.length) !== toBigInt(state.highWatermark)) {
      throw new MutationCoordinatorError(
        'ingress_corrupt',
        'Durable ingress inbox has missing sequence records',
      );
    }
    if (this.ingressRecordsHash(state.highWatermark) !== state.recordsHash) {
      throw new MutationCoordinatorError(
        'ingress_corrupt',
        'Durable ingress record manifest was rolled back or substituted',
      );
    }
    return entries;
  }

  private parseIngressRecord(
    value: unknown,
    ingressSeq: DecimalUint64,
  ): IngressEntry | IngressTombstone {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new MutationCoordinatorError(
        'ingress_corrupt',
        `Ingress record ${ingressSeq} is not an object`,
      );
    }
    const record = value as Record<string, unknown>;
    if (record.schemaVersion !== 1) {
      throw new MutationCoordinatorError(
        'ingress_corrupt',
        `Ingress record ${ingressSeq} has an unsupported schema`,
      );
    }
    if (record.kind === 'ingress_tombstone') {
      if (
        Object.keys(record).sort().join('\u0000') !==
          ['ingressSeq', 'kind', 'reason', 'resolvedAt', 'schemaVersion'].sort().join('\u0000') ||
        record.ingressSeq !== ingressSeq ||
        typeof record.resolvedAt !== 'string' ||
        !Number.isFinite(Date.parse(record.resolvedAt)) ||
        record.reason !== 'crash_reserved'
      ) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          `Ingress tombstone ${ingressSeq} is malformed`,
        );
      }
      return record as IngressTombstone;
    }
    if (
      record.kind !== 'mutation_intent' ||
      Object.keys(record).sort().join('\u0000') !==
        ['actorReceiptDigest', 'intent', 'kind', 'requestHash', 'schemaVersion']
          .sort()
          .join('\u0000') ||
      !HASH_PATTERN.test(String(record.requestHash)) ||
      !HASH_PATTERN.test(String(record.actorReceiptDigest))
    ) {
      throw new MutationCoordinatorError(
        'ingress_corrupt',
        `Ingress intent ${ingressSeq} is malformed`,
      );
    }
    try {
      const intentValue = record.intent as DurableMutationIntent;
      if (
        intentValue === null ||
        typeof intentValue !== 'object' ||
        Array.isArray(intentValue) ||
        Object.keys(intentValue).sort().join('\u0000') !==
          [
            'actorContext',
            'allowedOperation',
            'expectedGoalRevision',
            'goalId',
            'ingressSeq',
            'operationId',
            'payload',
            'submittedAt',
          ]
            .sort()
            .join('\u0000')
      ) {
        throw new Error('intent fields are not exact');
      }
      const request = this.validateRequest(intentValue);
      const actorContext = validateActorContext(intentValue.actorContext);
      if (
        intentValue.ingressSeq !== ingressSeq ||
        typeof intentValue.submittedAt !== 'string' ||
        !Number.isFinite(Date.parse(intentValue.submittedAt)) ||
        intentValue.submittedAt !== actorContext.issuedAt ||
        record.requestHash !==
          mutationRequestHash(request, intentValue.submittedAt, actorContext) ||
        record.actorReceiptDigest !== hashJson(actorContext)
      ) {
        throw new Error('intent fields do not match their durable binding');
      }
      return {
        schemaVersion: 1,
        kind: 'mutation_intent',
        requestHash: record.requestHash,
        actorReceiptDigest: record.actorReceiptDigest as string,
        intent: { ...request, ingressSeq, submittedAt: intentValue.submittedAt, actorContext },
      };
    } catch (error) {
      throw new MutationCoordinatorError(
        'ingress_corrupt',
        `Ingress intent ${ingressSeq} is malformed: ${String(error)}`,
      );
    }
  }

  private recoverIngressHolesLocked(): void {
    const state = this.readIngressState();
    this.recoverIngressTemporaryFilesLocked(state);
    if (state.reservedIngressSeq === null) {
      this.readIngressEntries();
      return;
    }
    const entryPath = resolveIngressEntryPath(this.options.paths, state.reservedIngressSeq);
    let entryContent: string | null;
    try {
      entryContent = readUtf8NoFollow(entryPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') entryContent = null;
      else {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          `Cannot read reserved ingress record: ${String(error)}`,
        );
      }
    }
    if (entryContent === null) {
      const tombstone: IngressTombstone = {
        schemaVersion: 1,
        kind: 'ingress_tombstone',
        ingressSeq: state.reservedIngressSeq,
        resolvedAt: this.now().toISOString(),
        reason: 'crash_reserved',
      };
      this.writeIngressRecord(tombstone, state);
    } else {
      try {
        this.parseIngressRecord(JSON.parse(entryContent) as unknown, state.reservedIngressSeq);
        fsyncDirectory(this.options.paths.ingressInboxDir);
      } catch (error) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          `Cannot validate reserved ingress record: ${String(error)}`,
        );
      }
    }
    this.writeIngressState({
      ...state,
      reservedIngressSeq: null,
      recordsHash: this.ingressRecordsHash(state.highWatermark),
    } satisfies IngressState);
    this.readIngressEntries();
  }

  private readJournal(goalId: string, operationId: string): MutationJournal | null {
    const indexed = this.readJournalIndex(goalId).entries.find(
      (entry) => entry.operationId === operationId,
    );
    return this.withPinnedGoalJournalDirectory(
      goalId,
      false,
      (directory, _assertPinned, authority) => {
        const filePath = path.join(
          directory,
          path.basename(resolveGoalJournalPath(this.options.paths, goalId, operationId)),
        );
        const content = this.readGoalJournalContent(authority, path.basename(filePath));
        if (content === null) {
          if (indexed !== undefined) {
            throw new MutationCoordinatorError(
              'journal_corrupt',
              `Indexed Goal journal is missing for ${operationId}`,
            );
          }
          return null;
        }
        const snapshot = this.readJournalSnapshotAtCanonicalPath(
          goalId,
          filePath,
          authority,
          content,
        );
        if (indexed === undefined) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            `Goal journal ${operationId} is absent from its durable index`,
          );
        }
        if (
          indexed.publicationState !== 'materialized' ||
          indexed.journalHash !== snapshot.contentHash
        ) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            `Goal journal publication is not durable for ${operationId}`,
          );
        }
        if (
          snapshot.journal.operationId !== operationId ||
          indexed.journalState === null ||
          snapshot.journal.state !== indexed.journalState ||
          snapshot.journal.ingressSeq !== indexed.ingressSeq ||
          snapshot.journal.requestHash !== indexed.requestHash
        ) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Goal journal identity does not match its canonical path and durable index',
          );
        }
        return snapshot.journal;
      },
    );
  }

  private validateCompletionProof(value: unknown): CompletionMutationProof | null {
    if (value === null) return null;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new MutationCoordinatorError('journal_corrupt', 'Completion proof is not an object');
    }
    const proof = value as Record<string, unknown>;
    const expectedKeys = [
      'operationId',
      'goalRevision',
      'purpose',
      'requiredDispatchGenerations',
      'taskId',
      'verificationHash',
      'executionPlanHash',
      'executionPlanVersion',
      'evidenceHashes',
      'actorContext',
      'decisionSnapshot',
    ].sort();
    if (
      Object.keys(proof).sort().join('\0') !== expectedKeys.join('\0') ||
      typeof proof.operationId !== 'string' ||
      !UUID_PATTERN.test(proof.operationId) ||
      !Number.isSafeInteger(proof.goalRevision) ||
      Number(proof.goalRevision) < 0 ||
      (proof.purpose !== 'completion' && proof.purpose !== 'legacy_adoption') ||
      proof.requiredDispatchGenerations === null ||
      typeof proof.requiredDispatchGenerations !== 'object' ||
      Array.isArray(proof.requiredDispatchGenerations) ||
      typeof proof.verificationHash !== 'string' ||
      typeof proof.taskId !== 'string' ||
      proof.taskId.length === 0 ||
      !HASH_PATTERN.test(proof.verificationHash) ||
      typeof proof.executionPlanHash !== 'string' ||
      !HASH_PATTERN.test(proof.executionPlanHash) ||
      !Number.isSafeInteger(proof.executionPlanVersion) ||
      Number(proof.executionPlanVersion) < 1 ||
      !Array.isArray(proof.evidenceHashes) ||
      proof.decisionSnapshot === null ||
      typeof proof.decisionSnapshot !== 'object' ||
      Array.isArray(proof.decisionSnapshot)
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Completion proof fields are malformed',
      );
    }
    const requiredDispatchGenerations = proof.requiredDispatchGenerations as Record<
      string,
      unknown
    >;
    for (const [unitId, value] of Object.entries(requiredDispatchGenerations)) {
      if (!unitId || value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Completion proof dispatch binding is malformed',
        );
      }
      const required = value as Record<string, unknown>;
      if (
        Object.keys(required).sort().join('\0') !==
          ['dispatchGeneration', 'dispatchId', 'executionPlanHash', 'executionPlanVersion']
            .sort()
            .join('\0') ||
        typeof required.dispatchId !== 'string' ||
        required.dispatchId.length === 0 ||
        !Number.isSafeInteger(required.dispatchGeneration) ||
        Number(required.dispatchGeneration) < 1 ||
        required.executionPlanHash !== proof.executionPlanHash ||
        required.executionPlanVersion !== proof.executionPlanVersion
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Completion proof dispatch binding is malformed',
        );
      }
    }
    for (const value of proof.evidenceHashes) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Completion proof evidence binding is malformed',
        );
      }
      const evidence = value as Record<string, unknown>;
      if (
        Object.keys(evidence).sort().join('\0') !== ['evidenceId', 'sha256'].sort().join('\0') ||
        typeof evidence.evidenceId !== 'string' ||
        evidence.evidenceId.length === 0 ||
        typeof evidence.sha256 !== 'string' ||
        !HASH_PATTERN.test(evidence.sha256)
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Completion proof evidence binding is malformed',
        );
      }
    }
    try {
      this.validateCompletionDecisionSnapshot(proof.decisionSnapshot as CompletionDecisionSnapshot);
    } catch {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Completion decision snapshot is malformed',
      );
    }
    return {
      ...proof,
      actorContext: validateActorContext(proof.actorContext),
    } as CompletionMutationProof;
  }
  private parseJournal(value: unknown): MutationJournal {
    const fail = (message: string): never => {
      throw new MutationCoordinatorError('journal_corrupt', `Goal journal is corrupt: ${message}`);
    };
    const exactKeys = (
      record: Record<string, unknown>,
      expected: readonly string[],
      state: string,
    ): void => {
      const actual = Object.keys(record).sort();
      const wanted = [...expected].sort();
      if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
        fail(`Goal ${state} journal fields are invalid`);
      }
    };
    try {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return fail('Goal journal is not an object');
      }
      const record = value as Record<string, unknown>;
      if (
        record.schemaVersion !== 1 ||
        record.kind !== 'goal_mutation_journal' ||
        (record.state !== 'prepared' &&
          record.state !== 'committed' &&
          record.state !== 'rejected') ||
        typeof record.operationId !== 'string' ||
        !UUID_PATTERN.test(record.operationId) ||
        typeof record.goalId !== 'string' ||
        record.goalId.length === 0 ||
        typeof record.requestHash !== 'string' ||
        !HASH_PATTERN.test(record.requestHash) ||
        typeof record.ingressSeq !== 'string' ||
        !/^[1-9]\d*$/.test(record.ingressSeq) ||
        toBigInt(record.ingressSeq) > UINT64_MAX
      ) {
        return fail('Goal journal has an unsupported schema');
      }

      const common = [
        'schemaVersion',
        'kind',
        'state',
        'operationId',
        'goalId',
        'ingressSeq',
        'requestHash',
      ];
      if (record.state === 'rejected') {
        exactKeys(
          record,
          [...common, 'code', 'currentRevision', 'rebaseRequired', 'rejectedAt'],
          'rejected',
        );
        if (
          typeof record.code !== 'string' ||
          record.code.length === 0 ||
          !Number.isSafeInteger(record.currentRevision) ||
          (record.currentRevision as number) < 0 ||
          typeof record.rebaseRequired !== 'boolean' ||
          typeof record.rejectedAt !== 'string' ||
          !Number.isFinite(Date.parse(record.rejectedAt))
        ) {
          return fail('Goal rejected journal is malformed');
        }
        return record as RejectedJournal;
      }

      const preparedFields = [
        ...common,
        'baseRevision',
        'baseGoalHash',
        'plannedRevision',
        'plannedGoalHash',
        'plannedGoal',
        'children',
        'result',
        'event',
        ...(Object.hasOwn(record, 'completionProof') ? ['completionProof'] : []),
        'actorContext',
        'actorReceiptDigest',
        'operationReference',
        'authorityGeneration',
        'preparedAt',
      ];
      exactKeys(
        record,
        record.state === 'prepared'
          ? preparedFields
          : [
              ...preparedFields,
              'sequencerCommitProof',
              'committedAt',
              'deliveryProof',
              'replayedAt',
            ],
        record.state,
      );
      const absentBaseCreationShape =
        record.baseRevision === 0 &&
        record.plannedRevision === 0 &&
        record.baseGoalHash === hashJson(null);
      if (
        !Number.isSafeInteger(record.baseRevision) ||
        (record.baseRevision as number) < 0 ||
        !Number.isSafeInteger(record.plannedRevision) ||
        (record.plannedRevision !== (record.baseRevision as number) + 1 &&
          !absentBaseCreationShape) ||
        typeof record.baseGoalHash !== 'string' ||
        !HASH_PATTERN.test(record.baseGoalHash) ||
        typeof record.plannedGoalHash !== 'string' ||
        !HASH_PATTERN.test(record.plannedGoalHash) ||
        typeof record.preparedAt !== 'string' ||
        !Number.isFinite(Date.parse(record.preparedAt)) ||
        !Array.isArray(record.children) ||
        typeof record.actorReceiptDigest !== 'string' ||
        !HASH_PATTERN.test(record.actorReceiptDigest) ||
        !Number.isSafeInteger(record.authorityGeneration) ||
        (record.authorityGeneration as number) < 0
      ) {
        return fail(`Goal ${record.state} journal is malformed`);
      }
      const plannedGoal = validateGoalRecord(record.plannedGoal);
      if (
        plannedGoal.goalId !== record.goalId ||
        plannedGoal.revision !== record.plannedRevision ||
        hashJson(plannedGoal) !== record.plannedGoalHash
      ) {
        return fail('Goal journal planned Goal binding is invalid');
      }
      const actorContext = validateActorContext(record.actorContext);
      const operationReference = validateOperationReference(
        record.operationReference,
        'journal.operationReference',
      );
      if (
        actorContext.operationId !== record.operationId ||
        actorContext.goalId !== record.goalId ||
        operationReference.operationId !== record.operationId ||
        operationReference.goalId !== record.goalId ||
        operationReference.ingressSeq !== record.ingressSeq ||
        operationReference.allowedOperation !== actorContext.allowedOperation ||
        operationReference.actor.actorKind !== actorContext.actorKind ||
        operationReference.actor.principalId !== actorContext.principalId ||
        operationReference.actor.bindingGeneration !== actorContext.bindingGeneration ||
        operationReference.expectedGoalRevision !== record.baseRevision ||
        record.actorReceiptDigest !== hashJson(actorContext) ||
        actorContext.bindingGeneration !== record.authorityGeneration
      ) {
        return fail('Goal journal actor authorization receipt is invalid');
      }
      if (
        absentBaseCreationShape
          ? operationReference.allowedOperation !== 'create_goal' ||
            (record.children as unknown[]).length !== 0
          : operationReference.allowedOperation === 'create_goal'
      ) {
        return fail('Goal journal create_goal absent-base binding is invalid');
      }
      if (absentBaseCreationShape) {
        try {
          validateGoalRecordInitialState(plannedGoal, operationReference, 'journal.plannedGoal');
        } catch {
          return fail('Goal journal initial Goal authority is invalid');
        }
      }
      const children = record.children.map((value, index) => {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
          return fail(`Goal journal child ${index} is not an object`);
        }
        const child = value as Record<string, unknown>;
        exactKeys(
          child,
          [
            'store',
            'relativePath',
            'filePath',
            'content',
            'hash',
            'previousContent',
            'previousHash',
            'previousOwnerGoalId',
          ],
          `child ${index}`,
        );
        if (
          !['dispatch_attempt', 'repository', 'worktree', 'task_plan', 'goal_control'].includes(
            child.store as string,
          ) ||
          typeof child.relativePath !== 'string' ||
          typeof child.filePath !== 'string' ||
          path.resolve(child.filePath) !== child.filePath ||
          typeof child.content !== 'string' ||
          typeof child.hash !== 'string' ||
          child.hash !== hash(child.content) ||
          (child.previousContent !== null && typeof child.previousContent !== 'string') ||
          (child.previousHash !== null && typeof child.previousHash !== 'string') ||
          (child.store === 'repository' && child.previousOwnerGoalId !== null) ||
          (child.store !== 'repository' &&
            child.previousOwnerGoalId !== null &&
            child.previousOwnerGoalId !== record.goalId) ||
          (child.previousContent === null
            ? child.previousHash !== null
            : child.previousHash !== hash(child.previousContent))
        ) {
          return fail(`Goal journal child ${index} is malformed`);
        }
        const expected =
          child.previousHash === null
            ? { state: 'absent' as const }
            : { state: 'present' as const, sha256: child.previousHash as string };
        const resolved = this.resolveCanonicalChildWrite(
          {
            goalId: record.goalId as string,
            target: {
              store: child.store as CanonicalChildStore,
              relativePath: child.relativePath,
            },
            expected,
            content: child.content,
          },
          record.goalId as string,
        );
        if (resolved.filePath !== child.filePath) {
          return fail(`Goal journal child ${index} identity does not match its canonical path`);
        }
        if (child.previousContent !== null) {
          const previousRecord = this.parseCanonicalChildContent(
            child.store as CanonicalChildStore,
            child.previousContent,
            record.goalId as string,
          );
          if (
            path.resolve(
              this.canonicalChildRecordPath(child.store as CanonicalChildStore, previousRecord),
            ) !== child.filePath
          ) {
            return fail(
              `Goal journal child ${index} prior identity does not match its canonical path`,
            );
          }
        }
        return child as unknown as JournalChild;
      });
      if (
        new Set(children.map((child) => this.childTargetKey(child.store, child.relativePath)))
          .size !== children.length
      ) {
        return fail('Goal journal contains duplicate child targets');
      }
      const result = expectJsonValue(record.result, 'journal.result');
      const event = validateMutationEvent(record.event);
      const completionProof = Object.hasOwn(record, 'completionProof')
        ? this.validateCompletionProof(record.completionProof)
        : null;
      if (
        completionProof !== null &&
        (completionProof.operationId !== record.operationId ||
          completionProof.actorContext.operationId !== record.operationId ||
          completionProof.actorContext.goalId !== record.goalId ||
          completionProof.actorContext.actorKind !== 'coordinator')
      ) {
        return fail('Goal journal completion proof identity is invalid');
      }
      const prepared = {
        ...record,
        plannedGoal,
        children,
        result,
        event,
        completionProof,
        actorContext,
        operationReference,
      } as unknown as PreparedJournal;
      if (record.state === 'prepared') return prepared;

      if (
        typeof record.committedAt !== 'string' ||
        !Number.isFinite(Date.parse(record.committedAt)) ||
        (record.replayedAt !== null &&
          (typeof record.replayedAt !== 'string' ||
            !Number.isFinite(Date.parse(record.replayedAt))))
      ) {
        return fail('Goal committed journal timestamps are malformed');
      }
      const committed = {
        ...prepared,
        state: 'committed',
        sequencerCommitProof: record.sequencerCommitProof,
        committedAt: record.committedAt,
        deliveryProof: record.deliveryProof,
        replayedAt: record.replayedAt,
      } as CommittedJournal;
      const commitEvent: MutationEvent = {
        operationId: committed.operationId,
        goalId: committed.goalId,
        ingressSeq: committed.ingressSeq,
        baseRevision: committed.baseRevision,
        plannedRevision: committed.plannedRevision,
        plannedGoalHash: committed.plannedGoalHash,
        requestHash: committed.requestHash,
        operationReference: committed.operationReference,
        authorityGeneration: committed.authorityGeneration,
        event: committed.event,
      };
      if (!this.validCommitProof(committed.sequencerCommitProof, commitEvent)) {
        return fail('Goal committed journal sequencer proof is malformed');
      }
      const delivery = this.deliveryFor(committed);
      if (
        (committed.replayedAt === null && committed.deliveryProof !== null) ||
        (committed.replayedAt !== null &&
          !this.validDeliveryProof(committed.deliveryProof as MutationDeliveryProof, delivery))
      ) {
        return fail('Goal committed journal delivery proof is malformed');
      }
      return committed;
    } catch (error) {
      if (error instanceof MutationCoordinatorError && error.code === 'journal_corrupt')
        throw error;
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Goal journal is malformed: ${String(error)}`,
      );
    }
  }

  private assertTerminalJournalCapacity(journal: PreparedJournal): void {
    const event: MutationEvent = {
      operationId: journal.operationId,
      goalId: journal.goalId,
      ingressSeq: journal.ingressSeq,
      baseRevision: journal.baseRevision,
      plannedRevision: journal.plannedRevision,
      plannedGoalHash: journal.plannedGoalHash,
      requestHash: journal.requestHash,
      operationReference: journal.operationReference,
      authorityGeneration: journal.authorityGeneration,
      event: journal.event,
    };
    const eventHash = hashJson(event);
    const terminal: CommittedJournal = {
      ...journal,
      state: 'committed',
      sequencerCommitProof: {
        operationId: journal.operationId,
        eventHash,
        durableSequence: UINT64_MAX.toString(),
        authorityGeneration: journal.authorityGeneration,
      },
      committedAt: '9999-12-31T23:59:59.999Z',
      deliveryProof: {
        operationId: journal.operationId,
        journalHash: 'f'.repeat(64),
        requestHash: journal.requestHash,
        eventHash,
        durableDeliveryId: 'f'.repeat(64),
        authorityGeneration: journal.authorityGeneration,
      },
      replayedAt: '9999-12-31T23:59:59.999Z',
    };
    this.canonicalJournalContent(terminal);
  }

  private canonicalJournalContent(journal: MutationJournal): string {
    const content = `${JSON.stringify(journal, null, 2)}\n`;
    if (Buffer.byteLength(content, 'utf8') > MAX_MUTATION_JOURNAL_BYTES) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Goal journal exceeds the ${MAX_MUTATION_JOURNAL_BYTES}-byte canonical record limit`,
      );
    }
    return content;
  }

  private writeJournal(journal: MutationJournal, childAuthorityLease?: ChildAuthorityLease): void {
    this.withChildAuthorityLease(childAuthorityLease, (lease) =>
      this.writeJournalWithChildAuthority(journal, lease),
    );
  }

  private writeJournalWithChildAuthority(
    journal: MutationJournal,
    lease: ChildAuthorityLease,
  ): void {
    const content = this.canonicalJournalContent(journal);
    const journalHash = hash(content);
    this.withPinnedGoalJournalDirectory(
      journal.goalId,
      true,
      (directory, assertPinned, authority) => {
        this.reserveJournal(journal, journalHash);
        assertPinned();
        const filePath = path.join(
          directory,
          path.basename(
            resolveGoalJournalPath(this.options.paths, journal.goalId, journal.operationId),
          ),
        );
        this.crash('before_journal_descriptor_publish', journal.operationId);
        authority.atomicWrite(path.basename(filePath), content);
        this.crash('after_journal_descriptor_publish', journal.operationId);
        const snapshot = this.readJournalSnapshotAtCanonicalPath(
          journal.goalId,
          filePath,
          authority,
        );
        if (!snapshot.content.equals(Buffer.from(content, 'utf8'))) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            `Published Goal journal bytes changed for ${journal.operationId}`,
          );
        }
        this.materializeJournal(journal, journalHash);
      },
    );
    const reconcileReservation = (): void => {
      const reservationValue = readJson(this.childTargetReservationPath(journal.operationId));
      if (reservationValue === null) return;
      const reservation = this.readChildTargetReservations(lease).find(
        (candidate) => candidate.operationId === journal.operationId,
      );
      if (reservation === undefined || reservation.goalId !== journal.goalId) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Journal child target reservation identity is invalid',
        );
      }
      if (journal.state === 'prepared') {
        this.crash('child_targets_finalize_pending', journal.operationId);
        this.writeChildTargetReservation(
          {
            ...reservation,
            state: 'finalized',
            journalHash,
          },
          lease,
        );
        this.crash('child_targets_finalized', journal.operationId);
      } else if (journal.state === 'committed') {
        if (reservation.state === 'reserved') {
          const finalized = {
            ...reservation,
            state: 'finalized',
            journalHash,
          } satisfies ChildTargetReservation;
          this.proveReservationJournal(finalized);
          this.writeChildTargetReservation(finalized, lease);
          this.crash('child_targets_finalized', journal.operationId);
        }
        if (reservation.state !== 'reserved' && reservation.state !== 'finalized') {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Committed journal conflicts with a releasing child target reservation',
          );
        }
        this.removeChildTargetReservation(journal.operationId, lease);
      } else {
        this.releaseAuthoritativeRejectedReservation(reservation, journalHash, lease);
      }
    };
    reconcileReservation();
  }

  private assertSameOperation(
    existingHash: string,
    requestHash: string,
    operationId: string,
  ): void {
    if (existingHash !== requestHash) {
      throw new MutationCoordinatorError(
        'operation_id_conflict',
        `operationId ${operationId} was already bound to a different immutable request`,
      );
    }
  }

  private initializeIngress(): void {
    this.withIngressLock(() => {
      const markerPath = `${this.options.paths.ingressStateFile}.initialized`;
      const initializationAuthorityPath = `${this.options.paths.ingressStateFile}.initialization-authority`;
      let markerValue: unknown;
      try {
        markerValue = JSON.parse(readUtf8NoFollow(markerPath)) as unknown;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new MutationCoordinatorError(
            'ingress_corrupt',
            `Cannot read ingress initialization marker: ${String(error)}`,
          );
        }
        fs.mkdirSync(this.options.paths.ingressInboxDir, { recursive: true });
        const inboxNames = fs.readdirSync(this.options.paths.ingressInboxDir);
        const stateValue = readJson(this.options.paths.ingressStateFile);
        const authorityValue = readJson(initializationAuthorityPath);
        let authority: IngressInitializationAuthority;
        if (authorityValue === null) {
          if (stateValue !== null || inboxNames.length !== 0) {
            throw new MutationCoordinatorError(
              'ingress_corrupt',
              'Ingress initialization has state without its owner-bound authority',
            );
          }
          const initializationId = randomBytes(16).toString('hex');
          const initialState: IngressState = {
            schemaVersion: 1,
            kind: 'mutation_ingress_state',
            initializationId,
            nextIngressSeq: '1',
            highWatermark: '0',
            reservedIngressSeq: null,
            recordsHash: hashJson([]),
          };
          authority = {
            schemaVersion: 1,
            kind: 'mutation_ingress_initialization_authority',
            initializationId,
            stateHash: hashJson(initialState),
          };
          durableWriteJson(initializationAuthorityPath, authority, true);
          durableWriteJson(this.options.paths.ingressStateFile, initialState, true);
        } else {
          if (
            typeof authorityValue !== 'object' ||
            Array.isArray(authorityValue) ||
            Object.keys(authorityValue).sort().join('\u0000') !==
              ['initializationId', 'kind', 'schemaVersion', 'stateHash'].sort().join('\u0000')
          ) {
            throw new MutationCoordinatorError(
              'ingress_corrupt',
              'Ingress initialization authority is malformed',
            );
          }
          authority = authorityValue as IngressInitializationAuthority;
          if (
            authority.schemaVersion !== 1 ||
            authority.kind !== 'mutation_ingress_initialization_authority' ||
            !/^[0-9a-f]{32}$/.test(authority.initializationId) ||
            !HASH_PATTERN.test(authority.stateHash)
          ) {
            throw new MutationCoordinatorError(
              'ingress_corrupt',
              'Ingress initialization authority is malformed',
            );
          }
          if (stateValue === null) {
            if (inboxNames.length !== 0) {
              throw new MutationCoordinatorError(
                'ingress_corrupt',
                'Uninitialized ingress inbox is not empty',
              );
            }
            const initialState: IngressState = {
              schemaVersion: 1,
              kind: 'mutation_ingress_state',
              initializationId: authority.initializationId,
              nextIngressSeq: '1',
              highWatermark: '0',
              reservedIngressSeq: null,
              recordsHash: hashJson([]),
            };
            if (hashJson(initialState) !== authority.stateHash) {
              throw new MutationCoordinatorError(
                'ingress_corrupt',
                'Ingress initialization authority is inconsistent',
              );
            }
            durableWriteJson(this.options.paths.ingressStateFile, initialState, true);
          }
        }
        this.recoverIngressStateAuthorityTemporaries(this.ingressStateAuthorityDir());
        this.recoverIngressStateAuthorityTemporaries(this.ingressStateAnchorDir());
        const stateAuthorityValue = readJson(this.ingressStateAuthorityPath());
        const anchorValue = readJson(this.ingressStateAnchorPath());
        if (stateAuthorityValue === null && anchorValue === null) {
          this.initializeIngressStateAuthority(this.readIngressStateRaw());
        } else if (stateAuthorityValue === null || anchorValue === null) {
          const existing = this.parseIngressStateAuthority(stateAuthorityValue ?? anchorValue);
          if (
            existing.generation !== 0 ||
            existing.pendingGeneration !== null ||
            existing.stateHash !== hashJson(this.readIngressStateRaw())
          ) {
            throw new MutationCoordinatorError(
              'ingress_corrupt',
              'Ingress state authority bootstrap is ambiguous',
            );
          }
          const missingDirectory =
            stateAuthorityValue === null
              ? this.ingressStateAuthorityDir()
              : this.ingressStateAnchorDir();
          fs.mkdirSync(missingDirectory, { recursive: true });
          this.writeIngressStateReceipt(0, existing.stateHash, missingDirectory);
          this.writeIngressStateAuthorityFile(
            missingDirectory,
            path.join(missingDirectory, 'head.json'),
            existing,
            true,
          );
        }
        const state = this.readIngressState();
        if (
          state.nextIngressSeq !== '1' ||
          state.highWatermark !== '0' ||
          state.reservedIngressSeq !== null ||
          state.recordsHash !== hashJson([]) ||
          inboxNames.length !== 0 ||
          state.initializationId !== authority.initializationId ||
          hashJson(state) !== authority.stateHash
        ) {
          throw new MutationCoordinatorError(
            'ingress_corrupt',
            'Ingress state without its marker does not match its owner-bound initialization authority',
          );
        }
        fsyncDirectory(this.options.paths.ingressInboxDir);
        this.crash('ingress_initialized_state');
        durableWriteJson(
          markerPath,
          {
            schemaVersion: 1,
            kind: 'mutation_ingress_initialized',
            initializationId: state.initializationId,
            initializationAuthorityHash: hashJson(authority),
          },
          true,
        );
        return;
      }
      if (markerValue === null || typeof markerValue !== 'object' || Array.isArray(markerValue)) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          'Ingress initialization marker is malformed',
        );
      }
      const marker = markerValue as Record<string, unknown>;
      const markerKeys = Object.keys(marker).sort().join('\u0000');
      const legacyMarkerKeys = ['initializationId', 'kind', 'schemaVersion'].sort().join('\u0000');
      const boundMarkerKeys = [
        'initializationAuthorityHash',
        'initializationId',
        'kind',
        'schemaVersion',
      ]
        .sort()
        .join('\u0000');
      if (
        (markerKeys !== legacyMarkerKeys && markerKeys !== boundMarkerKeys) ||
        marker.schemaVersion !== 1 ||
        marker.kind !== 'mutation_ingress_initialized' ||
        typeof marker.initializationId !== 'string' ||
        !/^[0-9a-f]{32}$/.test(marker.initializationId) ||
        (markerKeys === boundMarkerKeys &&
          (typeof marker.initializationAuthorityHash !== 'string' ||
            !HASH_PATTERN.test(marker.initializationAuthorityHash)))
      ) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          'Ingress initialization marker is malformed',
        );
      }
      if (
        readJson(this.ingressStateAuthorityPath()) === null ||
        readJson(this.ingressStateAnchorPath()) === null
      ) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          'Ingress state authority or external anchor is missing after initialization',
        );
      }
      const state = this.readIngressState();
      if (state.initializationId !== marker.initializationId) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          'Ingress state does not match its durable initialization marker',
        );
      }
      if (markerKeys === legacyMarkerKeys && readJson(initializationAuthorityPath) !== null) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          'Ingress initialization marker cannot downgrade its owner-bound authority',
        );
      }
      if (markerKeys === boundMarkerKeys) {
        const authorityValue = readJson(initializationAuthorityPath);
        if (
          authorityValue === null ||
          typeof authorityValue !== 'object' ||
          Array.isArray(authorityValue) ||
          Object.keys(authorityValue).sort().join('\u0000') !==
            ['initializationId', 'kind', 'schemaVersion', 'stateHash'].sort().join('\u0000') ||
          (authorityValue as Record<string, unknown>).schemaVersion !== 1 ||
          (authorityValue as Record<string, unknown>).kind !==
            'mutation_ingress_initialization_authority' ||
          (authorityValue as Record<string, unknown>).initializationId !== state.initializationId ||
          (authorityValue as Record<string, unknown>).stateHash !==
            hashJson({
              schemaVersion: 1,
              kind: 'mutation_ingress_state',
              initializationId: state.initializationId,
              nextIngressSeq: '1',
              highWatermark: '0',
              reservedIngressSeq: null,
              recordsHash: hashJson([]),
            } satisfies IngressState) ||
          marker.initializationAuthorityHash !== hashJson(authorityValue)
        ) {
          throw new MutationCoordinatorError(
            'ingress_corrupt',
            'Ingress initialization authority does not match its durable marker and state',
          );
        }
      }
      this.recoverIngressHolesLocked();
    });
  }

  private recoveryJournalIndex(goalId: string): JournalIndex {
    const indexValue = readJson(this.journalIndexPath(goalId));
    const authorityValue = readJson(this.journalAuthorityPath(goalId));
    const empty = this.emptyJournalIndex(goalId);

    if (indexValue === null && authorityValue === null) {
      if (this.journalHistoryExists(goalId)) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Goal journal bootstrap history is ambiguous for ${goalId}`,
        );
      }
      return empty;
    }
    if (indexValue === null) {
      const authority = this.parseJournalAuthority(authorityValue, goalId);
      if (
        authority.generation !== 0 ||
        authority.pendingGeneration !== null ||
        authority.indexHash !== this.journalIndexHash(empty) ||
        this.journalHistoryExists(goalId, false) ||
        this.readJournalAuthorityReceipts(goalId).length !== 1 ||
        this.readJournalAuthorityReceipts(goalId)[0].generation !== 0 ||
        this.readJournalAuthorityReceipts(goalId)[0].indexHash !== this.journalIndexHash(empty)
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Goal journal bootstrap authority is inconsistent for ${goalId}`,
        );
      }
      return empty;
    }

    const legacy =
      typeof indexValue === 'object' &&
      !Array.isArray(indexValue) &&
      ((indexValue as Record<string, unknown>).schemaVersion === 1 ||
        (indexValue as Record<string, unknown>).schemaVersion === 2)
        ? (indexValue as Record<string, unknown>)
        : null;
    if (legacy !== null) {
      const migrated = this.migrateLegacyJournalIndex(goalId, legacy);
      if (authorityValue === null) return migrated;
      const authority = this.parseJournalAuthority(authorityValue, goalId);
      if (
        authority.generation !== 0 ||
        authority.pendingGeneration !== 1 ||
        authority.indexHash !== hashJson(legacy) ||
        authority.pendingIndexHash !== this.journalIndexHash(migrated)
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Legacy Goal journal migration is ambiguous for ${goalId}`,
        );
      }
      return migrated;
    }

    const index = this.parseJournalIndex(indexValue, goalId);
    const authority = this.parseJournalAuthority(authorityValue, goalId);
    const indexHash = this.journalIndexHash(index);
    const receipts = this.readJournalAuthorityReceipts(goalId, false);
    const latestReceipt = receipts.at(-1);
    if (
      latestReceipt === undefined ||
      latestReceipt.generation < authority.generation ||
      latestReceipt.generation > (authority.pendingGeneration ?? authority.generation) ||
      (latestReceipt.generation === authority.generation &&
        latestReceipt.indexHash !== authority.indexHash) ||
      (latestReceipt.generation === authority.pendingGeneration &&
        latestReceipt.indexHash !== authority.pendingIndexHash)
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Goal journal recovery authority receipts disagree for ${goalId}`,
      );
    }
    if (
      (authority.pendingGeneration === null && indexHash !== authority.indexHash) ||
      (authority.pendingGeneration !== null &&
        indexHash !== authority.indexHash &&
        indexHash !== authority.pendingIndexHash)
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        `Goal journal authority transition is ambiguous for ${goalId}`,
      );
    }
    return index;
  }

  private journalIndexRecoverySafe(
    goalId: string,
    index: JournalIndex,
    recoveryEntries?: readonly (IngressEntry | IngressTombstone)[],
    recoveryOwners?: ReadonlyMap<string, string>,
  ): boolean {
    const ingressBySequence = new Map(
      (recoveryEntries ?? this.readIngressEntries())
        .filter((entry): entry is IngressEntry => entry.kind === 'mutation_intent')
        .map((entry) => [entry.intent.ingressSeq, entry] as const),
    );
    const journals: MutationJournal[] = [];
    const presentPaths = new Set<string>();
    for (const entry of index.entries) {
      const ingress = ingressBySequence.get(entry.ingressSeq);
      if (
        ingress === undefined ||
        ingress.intent.goalId !== goalId ||
        ingress.intent.operationId !== entry.operationId ||
        ingress.requestHash !== entry.requestHash
      ) {
        return false;
      }

      let filePath = '';
      const snapshot = this.withPinnedGoalJournalDirectory(
        goalId,
        false,
        (directory, _assertPinned, authority) => {
          filePath = path.join(
            directory,
            path.basename(resolveGoalJournalPath(this.options.paths, goalId, entry.operationId)),
          );
          const content = this.readGoalJournalContent(authority, path.basename(filePath));
          if (content === null) {
            if (
              entry.publicationState === 'reserved' &&
              entry.journalHash === null &&
              entry.journalState === null
            ) {
              return null;
            }
            throw new MutationCoordinatorError(
              'journal_corrupt',
              'Recovery Goal journal is absent from its held directory authority',
            );
          }
          return this.readJournalSnapshotAtCanonicalPath(goalId, filePath, authority, content);
        },
      );
      if (snapshot === null) continue;
      const { journal, contentHash: observedHash } = snapshot;
      const materialized =
        entry.publicationState === 'materialized' &&
        entry.journalHash === observedHash &&
        entry.journalState !== null &&
        this.journalMatchesIndex(journal, entry, entry.journalState);
      const reservedTarget =
        entry.publicationState === 'reserved' &&
        entry.targetHash === observedHash &&
        entry.targetState !== null &&
        this.journalMatchesIndex(journal, entry, entry.targetState);
      const reservedPrior =
        entry.publicationState === 'reserved' &&
        entry.journalHash === observedHash &&
        entry.journalState !== null &&
        this.journalMatchesIndex(journal, entry, entry.journalState);
      if (!materialized && !reservedTarget && !reservedPrior) return false;
      journals.push(journal);
      presentPaths.add(path.resolve(filePath));
    }

    const directoryValid = this.withPinnedGoalJournalDirectory(
      goalId,
      false,
      (directory, _assertPinned, authority) => {
        for (const name of authority.list()) {
          if (JOURNAL_FILENAME_PATTERN.test(name)) {
            if (!presentPaths.has(path.resolve(path.join(directory, name)))) return false;
          } else if (!JOURNAL_AUXILIARY_FILENAME_PATTERN.test(name)) {
            return false;
          }
        }
        return true;
      },
    );
    if (!directoryValid) return false;
    this.validateJournalHistory(goalId, journals, undefined, recoveryOwners);
    return true;
  }

  private readIngressEntriesForRecoverySafety(): Array<IngressEntry | IngressTombstone> {
    for (const directory of [this.ingressStateAuthorityDir(), this.ingressStateAnchorDir()]) {
      const names = fs.readdirSync(directory);
      if (
        names.some(
          (name) => name !== 'head.json' && !/^v1-(0|[1-9]\d*)-[0-9a-f]{64}\.json$/.test(name),
        )
      ) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          'Ingress recovery safety authority contains unresolved residue',
        );
      }
    }
    const state = this.readIngressStateRaw();
    const authority = this.parseIngressStateAuthority(readJson(this.ingressStateAuthorityPath()));
    const anchor = this.parseIngressStateAuthority(readJson(this.ingressStateAnchorPath()));
    const receipts = this.readIngressStateReceipts();
    const anchorReceipts = this.readIngressStateReceipts(this.ingressStateAnchorDir());
    const latest = receipts.at(-1);
    if (
      authority.pendingGeneration !== null ||
      anchor.pendingGeneration !== null ||
      hashJson(authority) !== hashJson(anchor) ||
      hashJson(receipts) !== hashJson(anchorReceipts) ||
      latest === undefined ||
      latest.generation !== authority.generation ||
      latest.stateHash !== authority.stateHash ||
      hashJson(state) !== authority.stateHash
    ) {
      throw new MutationCoordinatorError(
        'ingress_corrupt',
        'Ingress recovery safety authority is not an exact committed generation',
      );
    }
    if (this.ingressRecordsHash(state.highWatermark) !== state.recordsHash) {
      throw new MutationCoordinatorError(
        'ingress_corrupt',
        'Ingress recovery safety record manifest was substituted',
      );
    }
    const names = fs.readdirSync(this.options.paths.ingressInboxDir).sort();
    if (BigInt(names.length) !== toBigInt(state.highWatermark)) {
      throw new MutationCoordinatorError(
        'ingress_corrupt',
        'Ingress recovery safety inbox is incomplete',
      );
    }
    return names.map((name) => {
      const match = /^([1-9]\d*)\.json$/.exec(name);
      if (match === null || toBigInt(match[1]) > toBigInt(state.highWatermark)) {
        throw new MutationCoordinatorError(
          'ingress_corrupt',
          'Ingress recovery safety filename is invalid',
        );
      }
      const value = JSON.parse(
        readUtf8NoFollow(path.join(this.options.paths.ingressInboxDir, name)),
      ) as unknown;
      const entry = this.parseIngressRecord(value, match[1]);
      return entry;
    });
  }
  private childAuthorityRecoverySafetySnapshot(): {
    owners: Map<string, string>;
    reservations: ChildTargetReservation[];
  } {
    const authorityDirectory = this.childTargetOwnersAuthorityDir();
    const authorityNames = fs.readdirSync(authorityDirectory).sort();
    const authorityTemporaries: Array<{
      name: string;
      head: RegExpExecArray | null;
      receipt: RegExpExecArray | null;
    }> = [];
    for (const name of authorityNames) {
      if (
        name === 'head.json' ||
        name === 'reservations' ||
        /^v1-(0|[1-9]\d*)-[0-9a-f]{64}\.json$/.test(name)
      ) {
        continue;
      }
      const head = /^\.head-v1-([0-9a-f]{32})-([0-9a-f]{32})-([0-9a-f]{64})\.tmp$/.exec(name);
      const receipt =
        /^\.receipt-(0|[1-9]\d*)-([0-9a-f]{64})-v1-([0-9a-f]{32})-([0-9a-f]{32})-([0-9a-f]{64})\.tmp$/.exec(
          name,
        );
      if (head === null && receipt === null) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Canonical child target ownership authority contains an unknown file: ${name}`,
        );
      }
      authorityTemporaries.push({ name, head, receipt });
    }

    let reservationNames: string[];
    try {
      reservationNames = fs.readdirSync(this.childTargetReservationsDir()).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      reservationNames = [];
    }
    const canonicalReservations: ChildTargetReservation[] = [];
    const reservationTemporaries: Array<{
      name: string;
      match: RegExpExecArray;
      reservation: ChildTargetReservation;
    }> = [];
    for (const name of reservationNames) {
      const canonical = /^v1-([0-9a-f]{64})\.json$/.exec(name);
      if (canonical !== null) {
        const content = readStableNoFollow(path.join(this.childTargetReservationsDir(), name));
        canonicalReservations.push(
          this.parseChildTargetReservation(JSON.parse(content) as unknown, canonical[1]),
        );
        continue;
      }
      const match =
        /^\.([0-9a-f]{64})-(reserved|finalized|releasing)-v1-([0-9a-f]{32})-([0-9a-f]{32})-([0-9a-f]{64})\.tmp$/.exec(
          name,
        );
      if (match === null) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          `Child target reservation contains unknown residue: ${name}`,
        );
      }
      const content = readStableNoFollow(path.join(this.childTargetReservationsDir(), name));
      if (hash(content) !== match[5]) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target reservation temporary hash is invalid',
        );
      }
      const reservation = this.parseChildTargetReservation(
        JSON.parse(content) as unknown,
        match[1],
        match[2] as ChildTargetReservation['state'],
      );
      if (content !== `${JSON.stringify(reservation, null, 2)}\n`) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target reservation temporary content is not canonical',
        );
      }
      reservationTemporaries.push({ name, match, reservation });
    }
    if (authorityTemporaries.length + reservationTemporaries.length > 1) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Child target authority recovery contains ambiguous temporary publications',
      );
    }

    const temporaryOwner =
      authorityTemporaries[0]?.head?.[1] ??
      authorityTemporaries[0]?.receipt?.[3] ??
      reservationTemporaries[0]?.match[3];
    const childLockPath = this.childTargetOwnersPath() + '.lock';
    let childLockValue: unknown | null = null;
    try {
      childLockValue = JSON.parse(readStableNoFollow(childLockPath)) as unknown;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (childLockValue !== null) {
      if (
        typeof childLockValue !== 'object' ||
        Array.isArray(childLockValue) ||
        Object.keys(childLockValue).sort().join('\u0000') !==
          ['acquiredAt', 'kind', 'pid', 'schemaVersion', 'token'].sort().join('\u0000') ||
        (childLockValue as Record<string, unknown>).schemaVersion !== 1 ||
        (childLockValue as Record<string, unknown>).kind !== 'canonical_store_lock_owner' ||
        !Number.isSafeInteger((childLockValue as Record<string, unknown>).pid) ||
        ((childLockValue as Record<string, unknown>).pid as number) <= 0 ||
        typeof (childLockValue as Record<string, unknown>).token !== 'string' ||
        !/^[0-9a-f]{32}$/.test((childLockValue as Record<string, unknown>).token as string) ||
        typeof (childLockValue as Record<string, unknown>).acquiredAt !== 'string' ||
        !Number.isFinite(
          Date.parse((childLockValue as Record<string, unknown>).acquiredAt as string),
        )
      ) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target authority lock owner is malformed during recovery safety proof',
        );
      }
      const childLock = childLockValue as {
        pid: number;
        token: string;
      };
      let live = false;
      try {
        process.kill(childLock.pid, 0);
        live = true;
      } catch (error) {
        live = (error as NodeJS.ErrnoException).code === 'EPERM';
      }
      if (live) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target authority recovery safety found an active writer',
        );
      }
      if (temporaryOwner !== undefined && temporaryOwner !== childLock.token) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target authority temporary was substituted for its dead writer',
        );
      }
    } else if (temporaryOwner !== undefined) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Child target authority temporary lacks its dead writer fence',
      );
    }

    const owners = this.readChildTargetOwnersRaw();
    let reservations = canonicalReservations;
    let authority = this.parseChildTargetOwnersAuthority(
      readJson(this.childTargetOwnersAuthorityPath()),
    );
    const receipts = this.readChildTargetOwnersReceipts(true);

    const authorityTemporary = authorityTemporaries[0];
    if (authorityTemporary !== undefined) {
      const temporaryPath = path.join(authorityDirectory, authorityTemporary.name);
      const content = readStableNoFollow(temporaryPath);
      const declaredHash = authorityTemporary.head?.[3] ?? authorityTemporary.receipt?.[5];
      if (hash(content) !== declaredHash) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target ownership authority temporary hash is invalid',
        );
      }
      const value = JSON.parse(content) as unknown;
      if (authorityTemporary.receipt !== null) {
        const receipt = value as ChildTargetOwnersAuthorityReceipt;
        if (
          receipt === null ||
          typeof receipt !== 'object' ||
          Array.isArray(receipt) ||
          Object.keys(receipt).sort().join('\u0000') !==
            ['generation', 'kind', 'ledgerHash', 'schemaVersion'].sort().join('\u0000') ||
          receipt.schemaVersion !== 1 ||
          receipt.kind !== 'canonical_child_target_owners_authority_receipt' ||
          receipt.generation !== Number(authorityTemporary.receipt[1]) ||
          receipt.ledgerHash !== authorityTemporary.receipt[2] ||
          content !== `${JSON.stringify(receipt, null, 2)}\n`
        ) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Child target ownership receipt temporary identity is invalid',
          );
        }
        const existing = receipts.find((candidate) => candidate.generation === receipt.generation);
        const pendingBound =
          authority.pendingGeneration === receipt.generation &&
          authority.pendingLedgerHash === receipt.ledgerHash;
        if (existing === undefined && !pendingBound) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Child target ownership receipt temporary lacks exact pending authority',
          );
        }
        if (existing !== undefined && hashJson(existing) !== hashJson(receipt)) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Child target ownership receipt temporary conflicts with canonical history',
          );
        }
        if (existing === undefined) receipts.push(receipt);
      } else {
        const next = this.parseChildTargetOwnersAuthority(value);
        if (content !== `${JSON.stringify(next, null, 2)}\n`) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Child target ownership head temporary is not canonical',
          );
        }
        const same = hashJson(authority) === hashJson(next);
        const unpublishedProposal =
          authority.pendingGeneration === null &&
          next.generation === authority.generation &&
          next.ledgerHash === authority.ledgerHash &&
          next.pendingGeneration === authority.generation + 1 &&
          next.pendingLedgerHash !== null;
        const rollback =
          authority.pendingGeneration !== null &&
          next.generation === authority.generation &&
          next.ledgerHash === authority.ledgerHash &&
          next.pendingGeneration === null &&
          next.pendingLedgerHash === null;
        const completion =
          authority.pendingGeneration !== null &&
          next.generation === authority.pendingGeneration &&
          next.ledgerHash === authority.pendingLedgerHash &&
          next.pendingGeneration === null &&
          next.pendingLedgerHash === null;
        if (!same && !unpublishedProposal && !rollback && !completion) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Child target ownership head temporary lacks exact authority',
          );
        }
        if (rollback || completion) authority = next;
      }
    }

    const reservationTemporary = reservationTemporaries[0];
    if (reservationTemporary !== undefined) {
      const value = reservationTemporary.reservation;
      const existing = reservations.find(
        (candidate) => candidate.operationId === value.operationId,
      );
      if (!this.childTargetReservationTransitionAllowed(existing, value)) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target reservation temporary transition is ambiguous',
        );
      }
      const next =
        existing === undefined
          ? [...reservations, value]
          : reservations.map((candidate) =>
              candidate.operationId === value.operationId ? value : candidate,
            );
      const candidateHash = this.childTargetAuthorityHash(owners, next);
      if (existing === undefined || hashJson(existing) !== hashJson(value)) {
        if (
          authority.pendingGeneration !== authority.generation + 1 ||
          authority.pendingLedgerHash !== candidateHash
        ) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Child target reservation temporary lacks its exact pending authority',
          );
        }
      }
      reservations = next;
    }

    receipts.sort((left, right) => left.generation - right.generation);
    if (receipts.some((receipt, position) => receipt.generation !== position)) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Child target ownership recovery receipt history is incomplete',
      );
    }
    let latest = receipts.at(-1);
    const actualHash = this.childTargetAuthorityHash(owners, reservations);
    if (authority.pendingGeneration !== null) {
      const pendingGeneration = authority.pendingGeneration;
      const pendingLedgerHash = authority.pendingLedgerHash;
      if (pendingLedgerHash === null) {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target ownership pending generation lacks its ledger hash',
        );
      }
      if (actualHash === pendingLedgerHash) {
        if (
          latest?.generation === authority.generation &&
          latest.ledgerHash === authority.ledgerHash
        ) {
          latest = {
            schemaVersion: 1,
            kind: 'canonical_child_target_owners_authority_receipt',
            generation: pendingGeneration,
            ledgerHash: pendingLedgerHash,
          };
        } else if (
          latest?.generation !== pendingGeneration ||
          latest.ledgerHash !== pendingLedgerHash
        ) {
          throw new MutationCoordinatorError(
            'journal_corrupt',
            'Child target ownership pending generation lacks exact receipt authority',
          );
        }
        authority = {
          ...authority,
          generation: pendingGeneration,
          ledgerHash: pendingLedgerHash,
          pendingGeneration: null,
          pendingLedgerHash: null,
        };
      } else if (
        actualHash === authority.ledgerHash &&
        latest?.generation === authority.generation &&
        latest.ledgerHash === authority.ledgerHash
      ) {
        authority = {
          ...authority,
          pendingGeneration: null,
          pendingLedgerHash: null,
        };
      } else {
        throw new MutationCoordinatorError(
          'journal_corrupt',
          'Child target ownership pending generation is ambiguous',
        );
      }
    }
    if (
      actualHash !== authority.ledgerHash ||
      latest?.generation !== authority.generation ||
      latest.ledgerHash !== authority.ledgerHash
    ) {
      throw new MutationCoordinatorError(
        'journal_corrupt',
        'Child target ownership recovery is not an exact durable generation',
      );
    }
    this.assertOwnersCoverJournalChildrenAndReservations(owners, reservations);
    return { owners, reservations };
  }

  private reservedChildTargetsRecoverySafe(goalId: string, index: JournalIndex): boolean {
    const snapshot = this.childAuthorityRecoverySafetySnapshot();
    const matching = snapshot.reservations.filter((reservation) => reservation.goalId === goalId);
    if (matching.length > 1) return false;

    const recoveryEntries = this.readIngressEntriesForRecoverySafety();
    if (!this.journalIndexRecoverySafe(goalId, index, recoveryEntries, snapshot.owners)) {
      return false;
    }
    if (matching.length === 0) return true;

    const reservation = matching[0];
    if (reservation.targets.length === 0) return false;
    const journalAuthority = this.readJournalAuthority(goalId);
    if (
      journalAuthority.pendingGeneration !== null ||
      journalAuthority.indexHash !== this.journalIndexHash(index)
    ) {
      return false;
    }

    if (reservation.state === 'reserved') {
      if (
        reservation.journalHash !== null ||
        reservation.targets.some((target) => {
          const owner =
            snapshot.owners.get(this.childTargetKey(target.store, target.relativePath)) ?? null;
          return target.store === 'repository'
            ? owner !== null || target.previousOwnerGoalId !== null
            : owner !== goalId && owner !== target.previousOwnerGoalId;
        })
      ) {
        return false;
      }
      const indexed = index.entries.find((entry) => entry.operationId === reservation.operationId);
      if (indexed !== undefined) {
        if (
          indexed.publicationState !== 'materialized' ||
          indexed.journalState === null ||
          indexed.journalHash === null
        ) {
          return false;
        }
        const finalized: ChildTargetReservation = {
          ...reservation,
          state: 'finalized',
          journalHash: indexed.journalHash,
        };
        const journal = this.proveReservationJournal(finalized, true);
        return (
          journal.goalId === goalId &&
          journal.operationId === reservation.operationId &&
          (journal.state === 'prepared' || journal.state === 'committed')
        );
      }
      const ingress = recoveryEntries.find(
        (entry): entry is IngressEntry =>
          entry.kind === 'mutation_intent' &&
          entry.intent.goalId === goalId &&
          entry.intent.operationId === reservation.operationId,
      );
      if (ingress === undefined) return false;
      return !this.goalJournalLeafExists(goalId, reservation.operationId);
    }

    if (reservation.state === 'finalized') {
      if (
        reservation.journalHash === null ||
        reservation.targets.some((target) => {
          const owner =
            snapshot.owners.get(this.childTargetKey(target.store, target.relativePath)) ?? null;
          return target.store === 'repository' ? owner !== null : owner !== goalId;
        })
      ) {
        return false;
      }
      const journal = this.proveReservationJournal(reservation, true);
      return journal.state === 'prepared' || journal.state === 'committed';
    }

    if (reservation.journalHash === null) {
      return this.journalPublicationAuthorityProvesAbsent(
        goalId,
        reservation.operationId,
        true,
        true,
      );
    }
    return (
      this.authoritativeRejectedJournalHash(reservation, true, true) === reservation.journalHash
    );
  }
  private preparedRecoverySafe(goalId: string): boolean {
    const index = this.recoveryJournalIndex(goalId);
    return this.reservedChildTargetsRecoverySafe(goalId, index);
  }

  private withGoalLock<T>(goalId: string, action: () => T): T {
    return this.withLock(
      resolveGoalLockPath(this.options.paths, goalId),
      'goal_lock_busy',
      () => this.preparedRecoverySafe(goalId),
      action,
    );
  }

  private withGoalLocks<T>(goalIds: readonly string[], action: () => T): T {
    const ordered = [...new Set(goalIds)].sort();
    const acquire = (position: number): T => {
      if (position === ordered.length) return action();
      return this.withGoalLock(ordered[position], () => acquire(position + 1));
    };
    return acquire(0);
  }

  private withIngressLock<T>(action: () => T): T {
    return this.withLock(
      this.options.paths.ingressLockFile,
      'ingress_lock_busy',
      () => true,
      action,
    );
  }

  private withLock<T>(
    lockPath: string,
    busyCode: 'goal_lock_busy' | 'ingress_lock_busy',
    recoverySafe: () => boolean,
    action: () => T,
  ): T {
    if (this.compositionStoreIdentity !== undefined) this.getCompositionIdentity();
    return withFencedFileLock(
      lockPath,
      {
        now: this.now,
        leaseMs: this.lockLeaseMs,
        recoverySafe,
        busyError: (message) => new MutationCoordinatorError(busyCode, message),
        unsafeRecoveryError: (message) =>
          new MutationCoordinatorError('goal_lock_recovery_unsafe', message),
      },
      () => {
        if (this.compositionStoreIdentity !== undefined) this.getCompositionIdentity();
        const result = action();
        if (this.compositionStoreIdentity !== undefined) this.getCompositionIdentity();
        return result;
      },
    );
  }

  private crash(point: MutationCrashPoint, operationId?: string): void {
    this.options.onCrashPoint?.(point, operationId);
  }
}
