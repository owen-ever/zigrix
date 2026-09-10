import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  CONTROL_PLANE_SCHEMA_VERSION,
  CanonicalSchemaError,
  type OperationReference,
  expectBoolean,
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
  withCanonicalStoreLock,
  writeCanonicalJsonFileAtomic,
} from './control-plane-schema.js';
import { readGoalRecord } from './goals.js';
import {
  type ZigrixPaths,
  resolveGoalLockPath,
  resolveRepositoryPath,
  resolveWorktreePath,
} from './paths.js';

export const REPOSITORY_SCHEMA_VERSION = CONTROL_PLANE_SCHEMA_VERSION;
export const WORKTREE_SCHEMA_VERSION = CONTROL_PLANE_SCHEMA_VERSION;
export type PhysicalDirectoryIdentity = {
  realPath: string;
  dev: string;
  ino: string;
};

export type CleanupEffectIdentity = {
  gitTopLevel: PhysicalDirectoryIdentity;
  gitCommonDir: PhysicalDirectoryIdentity;
  repositoryAnchor: PhysicalFileIdentity;
  worktree: PhysicalDirectoryIdentity;
  gitAdmin: PhysicalDirectoryIdentity;
  gitWorktreeId: string;
};

export type CleanupEffectReceipt = {
  schemaVersion: 1;
  kind: 'worktree_cleanup_effect_receipt';
  requestFingerprint: string;
  claimHash: string;
  effectGeneration: number;
  outcome: 'cleaned' | 'blocked';
  observedHead: string;
  retainedRef: string;
  retainedTarget: string;
  identity: CleanupEffectIdentity;
  worktreeAbsent: boolean;
  gitRegistrationAbsent: boolean;
};

export type PhysicalFileIdentity = {
  dev: string;
  ino: string;
};

export type RepositoryIdentity = {
  repositoryId: string;
  gitTopLevel: string;
  gitCommonDir: string;
  repositoryInstanceId: string;
  repositoryAnchorDev: string;
  repositoryAnchorIno: string;
  baseSha: string;
};

export type RepositoryBinding = {
  goalId: string;
  taskId: string;
  baseSha: string;
  registeredAt: string;
  /** Owned original checkout, not a managed Worktree or cleanup target. */
  checkout?: PhysicalDirectoryIdentity;
};

export type RepositoryRecord = {
  schemaVersion: typeof REPOSITORY_SCHEMA_VERSION;
  kind: 'repository';
  repositoryId: string;
  gitTopLevel: string;
  gitCommonDir: string;
  repositoryInstanceId: string;
  repositoryAnchorDev: string;
  repositoryAnchorIno: string;
  bindings: RepositoryBinding[];
  registeredAt: string;
};

export type WorktreeOwnership = {
  goalId: string;
  taskId: string;
  repositoryId: string;
  baseSha: string;
};

export const WORKTREE_LIFECYCLES = [
  'planned',
  'preparing',
  'ready',
  'in_use',
  'cleanup_pending',
  'cleaned',
  'cleanup_blocked',
] as const;
export type WorktreeLifecycle = (typeof WORKTREE_LIFECYCLES)[number];

export const CLEANUP_BLOCK_CODES = [
  'ownership_mismatch',
  'worktree_not_registered',
  'worktree_missing',
  'head_not_at_base',
  'dirty_worktree',
  'unmerged_changes',
  'head_not_durable',
  'approval_missing',
  'execution_started',
  'coordinator_authorization_stale',
  'git_remove_failed',
] as const;
export type CleanupBlockCode = (typeof CLEANUP_BLOCK_CODES)[number];

export type CleanupBlock = {
  code: CleanupBlockCode;
  detail: string;
  blockedAt: string;
};
export const CLEANUP_ATTEMPT_STATUSES = ['pending', 'effect_claimed', 'blocked', 'cleaned'] as const;
export type CleanupAttemptStatus = (typeof CLEANUP_ATTEMPT_STATUSES)[number];

export type CleanupAttempt = {
  attemptGeneration: number;
  effectGeneration: number;
  authorization: OperationReference;
  expectedCanonicalHash: string;
  requestFingerprint: string;
  claimHash: string | null;
  retainedRef: string | null;
  retainedTarget: string | null;
  observedHead: string | null;
  gitWorktreeId: string | null;
  effectIdentity: CleanupEffectIdentity | null;
  effectReceipt: CleanupEffectReceipt | null;
  status: CleanupAttemptStatus;
  block: CleanupBlock | null;
};
declare const CANONICAL_PUBLICATION_LEASE: unique symbol;

/**
 * Opaque coordinator publication authority. This module intentionally exposes
 * no constructor: canonical child publication is owned by MutationCoordinator.
 */
export type CanonicalPublicationLease = {
  readonly [CANONICAL_PUBLICATION_LEASE]: true;
};

export type WorktreeRecord = {
  schemaVersion: typeof WORKTREE_SCHEMA_VERSION;
  kind: 'worktree';
  worktreeId: string;
  ownership: WorktreeOwnership;
  worktreePath: string;
  branchName: string;
  headSha: string;
  lifecycle: WorktreeLifecycle;
  registeredWithGit: boolean;
  clean: boolean;
  hasUnmergedChanges: boolean;
  durableRef: string | null;
  gitWorktreeId?: string | null;
  cleanupAuthorizedBy: OperationReference | null;
  cleanupBlock: CleanupBlock | null;
  cleanupAttempts?: CleanupAttempt[];
  createdAt: string;
  updatedAt: string;
};

export type CanonicalChildWriteDescription = {
  goalId: string;
  target: {
    store: 'repository' | 'worktree';
    relativePath: string;
  };
  expected:
    | { state: 'absent' }
    | { state: 'present'; sha256: string };
  content: string;
};

export type BuildWorktreeRecordInput = {
  worktreeId: string;
  ownership: WorktreeOwnership;
  worktreePath: string;
  branchName: string;
  headSha?: string;
  lifecycle?: WorktreeLifecycle;
  registeredWithGit?: boolean;
  clean?: boolean;
  hasUnmergedChanges?: boolean;
  durableRef?: string | null;
  gitWorktreeId?: string | null;
  cleanupAuthorizedBy?: OperationReference | null;
  cleanupBlock?: CleanupBlock | null;
  cleanupAttempts?: CleanupAttempt[];
  createdAt: string;
  updatedAt?: string;
};
const COMMIT_OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function expectCommitOid(value: unknown, location: string): string {
  const oid = expectString(value, location);
  if (!COMMIT_OID_PATTERN.test(oid)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'must be a 40- or 64-character lowercase commit OID');
  }
  return oid;
}

function expectCanonicalAbsolutePath(value: unknown, location: string): string {
  const candidate = expectString(value, location);
  if (
    !path.isAbsolute(candidate) ||
    path.resolve(candidate) !== candidate ||
    path.normalize(candidate) !== candidate ||
    candidate.normalize('NFC') !== candidate
  ) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'must be an absolute normalized direct path');
  }
  return candidate;
}

function isCanonicalRef(value: string): boolean {
  return (
    value !== '@' &&
    !value.startsWith('/') &&
    !value.endsWith('/') &&
    !value.endsWith('.') &&
    !value.includes('//') &&
    !value.includes('..') &&
    !value.includes('@{') &&
    ![...value].some((character) => {
      const codePoint = character.codePointAt(0) as number;
      return codePoint <= 0x20 || codePoint === 0x7f || '~^:?*\\'.includes(character);
    }) &&
    !value.includes('[') &&
    value.split('/').every((component) =>
      component.length > 0 &&
      component !== '.' &&
      component !== '..' &&
      !component.startsWith('.') &&
      !component.endsWith('.lock'))
  );
}

function expectCanonicalBranchName(value: unknown, location: string): string {
  const branch = expectString(value, location);
  if (branch.startsWith('-') || branch.startsWith('refs/') || !isCanonicalRef(branch)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'must be a canonical branch name');
  }
  return branch;
}

function expectCanonicalDurableRef(value: unknown, location: string): string | null {
  const durableRef = expectNullableString(value, location);
  if (
    durableRef !== null &&
    !COMMIT_OID_PATTERN.test(durableRef) &&
    (!durableRef.startsWith('refs/') || !isCanonicalRef(durableRef))
  ) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'must be a canonical Git ref or commit OID');
  }
  return durableRef;
}

function derivedRepositoryId(gitCommonDir: string): string {
  return createHash('sha256').update(gitCommonDir, 'utf8').digest('hex');
}

function expectRepositoryInstanceId(value: unknown, location: string): string {
  const instanceId = expectString(value, location);
  if (!/^[0-9a-f]{64}$/.test(instanceId)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'must be an immutable lowercase SHA-256 repository-instance identifier');
  }
  return instanceId;
}
function expectFileIdentityPart(value: unknown, location: string): string {
  const part = expectString(value, location);
  if (!/^[0-9]+$/.test(part)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'must be an unsigned physical file-identity integer');
  }
  return part;
}
function expectDigest(value: unknown, location: string): string {
  const digest = expectString(value, location);
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'must be a lowercase SHA-256 digest');
  }
  return digest;
}

function validatePhysicalDirectoryIdentity(value: unknown, location: string): PhysicalDirectoryIdentity {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['realPath', 'dev', 'ino'], [], location);
  return {
    realPath: expectCanonicalAbsolutePath(record.realPath, `${location}.realPath`),
    dev: expectFileIdentityPart(record.dev, `${location}.dev`),
    ino: expectFileIdentityPart(record.ino, `${location}.ino`),
  };
}

function validateFileIdentity(value: unknown, location: string): PhysicalFileIdentity {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['dev', 'ino'], [], location);
  return {
    dev: expectFileIdentityPart(record.dev, `${location}.dev`),
    ino: expectFileIdentityPart(record.ino, `${location}.ino`),
  };
}

function validateCleanupEffectIdentity(value: unknown, location: string): CleanupEffectIdentity {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    ['gitTopLevel', 'gitCommonDir', 'repositoryAnchor', 'worktree', 'gitAdmin', 'gitWorktreeId'],
    [],
    location,
  );
  const gitWorktreeId = expectString(record.gitWorktreeId, `${location}.gitWorktreeId`);
  if (!/^worktrees\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(gitWorktreeId)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.gitWorktreeId`, 'must be a stable Git administrative worktree identity');
  }
  return {
    gitTopLevel: validatePhysicalDirectoryIdentity(record.gitTopLevel, `${location}.gitTopLevel`),
    gitCommonDir: validatePhysicalDirectoryIdentity(record.gitCommonDir, `${location}.gitCommonDir`),
    repositoryAnchor: validateFileIdentity(record.repositoryAnchor, `${location}.repositoryAnchor`),
    worktree: validatePhysicalDirectoryIdentity(record.worktree, `${location}.worktree`),
    gitAdmin: validatePhysicalDirectoryIdentity(record.gitAdmin, `${location}.gitAdmin`),
    gitWorktreeId,
  };
}

function validateCleanupEffectReceipt(value: unknown, location: string): CleanupEffectReceipt {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'schemaVersion',
      'kind',
      'requestFingerprint',
      'claimHash',
      'effectGeneration',
      'outcome',
      'observedHead',
      'retainedRef',
      'retainedTarget',
      'identity',
      'worktreeAbsent',
      'gitRegistrationAbsent',
    ],
    [],
    location,
  );
  if (record.schemaVersion !== 1 || record.kind !== 'worktree_cleanup_effect_receipt') {
    throw new CanonicalSchemaError('unknown_schema', location, 'expected worktree cleanup effect receipt schema version 1');
  }
  const retainedRef = expectCanonicalDurableRef(record.retainedRef, `${location}.retainedRef`);
  if (retainedRef === null) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.retainedRef`, 'cleanup effect receipts require an exact retained ref');
  }
  return {
    schemaVersion: 1,
    kind: 'worktree_cleanup_effect_receipt',
    requestFingerprint: expectDigest(record.requestFingerprint, `${location}.requestFingerprint`),
    claimHash: expectDigest(record.claimHash, `${location}.claimHash`),
    effectGeneration: expectSafeInteger(record.effectGeneration, `${location}.effectGeneration`, 1),
    outcome: expectEnum(record.outcome, ['cleaned', 'blocked'] as const, `${location}.outcome`),
    observedHead: expectCommitOid(record.observedHead, `${location}.observedHead`),
    retainedRef,
    retainedTarget: expectCommitOid(record.retainedTarget, `${location}.retainedTarget`),
    identity: validateCleanupEffectIdentity(record.identity, `${location}.identity`),
    worktreeAbsent: expectBoolean(record.worktreeAbsent, `${location}.worktreeAbsent`),
    gitRegistrationAbsent: expectBoolean(record.gitRegistrationAbsent, `${location}.gitRegistrationAbsent`),
  };
}


function canonicalRecordContent(record: RepositoryRecord | WorktreeRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}

function canonicalRecordHash(record: RepositoryRecord | WorktreeRecord): string {
  return createHash('sha256').update(canonicalRecordContent(record), 'utf8').digest('hex');
}
function cleanupEffectClaimHash(worktreeId: string, attempt: CleanupAttempt): string | null {
  if (
    attempt.claimHash === null
    || attempt.retainedRef === null
    || attempt.retainedTarget === null
    || attempt.observedHead === null
    || attempt.effectIdentity === null
  ) {
    return null;
  }
  return createHash('sha256').update(JSON.stringify({
    domain: 'zigrix.worktree-cleanup-claim.v1',
    operationId: attempt.authorization.operationId,
    worktreeId,
    expectedCanonicalHash: attempt.expectedCanonicalHash,
    requestFingerprint: attempt.requestFingerprint,
    attemptGeneration: attempt.attemptGeneration,
    effectGeneration: attempt.effectGeneration,
    retainedRef: attempt.retainedRef,
    retainedTarget: attempt.retainedTarget,
    observedHead: attempt.observedHead,
    effectIdentity: attempt.effectIdentity,
  }), 'utf8').digest('hex');
}

function childRelativePath(identifier: string): string {
  const digest = createHash('sha256').update(identifier, 'utf8').digest('hex');
  return `v1-${digest}.json`;
}

export function buildRepositoryRecord(
  identity: RepositoryIdentity,
  binding: RepositoryBinding,
  registeredAt: string,
  current: RepositoryRecord | null = null,
): RepositoryRecord {
  const canonicalCommonDir = expectCanonicalAbsolutePath(identity.gitCommonDir, 'repository.gitCommonDir');
  if (identity.repositoryId !== derivedRepositoryId(canonicalCommonDir)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'repository.repositoryId',
      'must be derived from the canonical Git common-dir',
    );
  }
  if (identity.baseSha !== binding.baseSha) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'repository.bindings.baseSha',
      'must equal the repository identity base SHA',
    );
  }
  if (
    current !== null &&
    (current.repositoryId !== identity.repositoryId ||
      current.gitTopLevel !== identity.gitTopLevel ||
      current.gitCommonDir !== identity.gitCommonDir ||
      current.repositoryInstanceId !== identity.repositoryInstanceId ||
      current.repositoryAnchorDev !== identity.repositoryAnchorDev ||
      current.repositoryAnchorIno !== identity.repositoryAnchorIno)
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'repository',
      'existing repository identity fields do not match the resolved repository',
    );
  }
  const existingBinding = current?.bindings.find(
    (candidate) => candidate.goalId === binding.goalId && candidate.taskId === binding.taskId,
  );
  if (existingBinding !== undefined && !sameCanonicalValue(existingBinding, binding)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'repository.bindings',
      'existing Goal/Task repository binding is immutable',
    );
  }
  const record: RepositoryRecord = {
    schemaVersion: REPOSITORY_SCHEMA_VERSION,
    kind: 'repository',
    repositoryId: identity.repositoryId,
    gitTopLevel: identity.gitTopLevel,
    gitCommonDir: identity.gitCommonDir,
    repositoryInstanceId: identity.repositoryInstanceId,
    repositoryAnchorDev: identity.repositoryAnchorDev,
    repositoryAnchorIno: identity.repositoryAnchorIno,
    bindings:
      existingBinding === undefined
        ? [...(current?.bindings ?? []), binding]
        : [...(current?.bindings ?? [])],
    registeredAt: current?.registeredAt ?? registeredAt,
  };
  return validateRepositoryRecord(record);
}

export function buildWorktreeRecord(input: BuildWorktreeRecordInput): WorktreeRecord {
  return validateWorktreeRecord({
    schemaVersion: WORKTREE_SCHEMA_VERSION,
    kind: 'worktree',
    worktreeId: input.worktreeId,
    ownership: input.ownership,
    worktreePath: input.worktreePath,
    branchName: input.branchName,
    headSha: input.headSha ?? input.ownership.baseSha,
    lifecycle: input.lifecycle ?? 'planned',
    registeredWithGit: input.registeredWithGit ?? false,
    clean: input.clean ?? true,
    hasUnmergedChanges: input.hasUnmergedChanges ?? false,
    durableRef: input.durableRef ?? null,
    gitWorktreeId: input.gitWorktreeId ?? null,
    cleanupAuthorizedBy: input.cleanupAuthorizedBy ?? null,
    cleanupBlock: input.cleanupBlock ?? null,
    ...(input.cleanupAttempts === undefined ? {} : { cleanupAttempts: input.cleanupAttempts }),
    createdAt: input.createdAt,
    updatedAt: input.updatedAt ?? input.createdAt,
  });
}

export function buildRepositoryChildWrite(
  repository: RepositoryRecord,
  current: RepositoryRecord | null = null,
  goalId?: string,
): CanonicalChildWriteDescription {
  const validated = validateRepositoryRecord(repository);
  if (current !== null && current.repositoryId !== validated.repositoryId) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'repository.repositoryId',
      'current CAS record does not match the target repository',
    );
  }
  return {
    goalId: goalId ?? validated.bindings.at(-1)?.goalId ??
      (() => {
        throw new CanonicalSchemaError('invalid_canonical', 'repository.bindings', 'must contain a Goal binding');
      })(),
    target: { store: 'repository', relativePath: childRelativePath(validated.repositoryId) },
    expected: current === null
      ? { state: 'absent' }
      : { state: 'present', sha256: canonicalRecordHash(validateRepositoryRecord(current)) },
    content: canonicalRecordContent(validated),
  };
}

export function buildWorktreeChildWrite(
  worktree: WorktreeRecord,
  current: WorktreeRecord | null = null,
): CanonicalChildWriteDescription {
  const validated = validateWorktreeRecord(worktree);
  if (current !== null && current.worktreeId !== validated.worktreeId) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'worktree.worktreeId',
      'current CAS record does not match the target worktree',
    );
  }
  return {
    goalId: validated.ownership.goalId,
    target: { store: 'worktree', relativePath: childRelativePath(validated.worktreeId) },
    expected: current === null
      ? { state: 'absent' }
      : { state: 'present', sha256: canonicalRecordHash(validateWorktreeRecord(current)) },
    content: canonicalRecordContent(validated),
  };
}
function validateRepositoryBinding(value: unknown, location: string): RepositoryBinding {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['goalId', 'taskId', 'baseSha', 'registeredAt'], ['checkout'], location);
  return {
    goalId: expectString(record.goalId, `${location}.goalId`),
    taskId: expectString(record.taskId, `${location}.taskId`),
    baseSha: expectCommitOid(record.baseSha, `${location}.baseSha`),
    registeredAt: expectIsoTimestamp(record.registeredAt, `${location}.registeredAt`),
    ...(record.checkout === undefined ? {} : { checkout: validatePhysicalDirectoryIdentity(record.checkout, `${location}.checkout`) }),
  };
}
function validateCleanupAttempt(value: unknown, location: string): CleanupAttempt {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'attemptGeneration',
      'effectGeneration',
      'authorization',
      'expectedCanonicalHash',
      'requestFingerprint',
      'claimHash',
      'retainedRef',
      'retainedTarget',
      'observedHead',
      'gitWorktreeId',
      'effectIdentity',
      'effectReceipt',
      'status',
      'block',
    ],
    [],
    location,
  );
  const authorization = validateOperationReference(record.authorization, `${location}.authorization`);
  if (authorization.allowedOperation !== 'authorize_cleanup' || authorization.actor.actorKind !== 'coordinator') {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.authorization`,
      'cleanup attempts require Coordinator authorize_cleanup authority',
    );
  }
  const expectedCanonicalHash = expectDigest(record.expectedCanonicalHash, `${location}.expectedCanonicalHash`);
  const requestFingerprint = expectDigest(record.requestFingerprint, `${location}.requestFingerprint`);
  const claimHash = record.claimHash === null ? null : expectDigest(record.claimHash, `${location}.claimHash`);
  const retainedRef = expectCanonicalDurableRef(record.retainedRef, `${location}.retainedRef`);
  const retainedTarget = record.retainedTarget === null
    ? null
    : expectCommitOid(record.retainedTarget, `${location}.retainedTarget`);
  const observedHead = record.observedHead === null
    ? null
    : expectCommitOid(record.observedHead, `${location}.observedHead`);
  const gitWorktreeId = expectNullableString(record.gitWorktreeId, `${location}.gitWorktreeId`);
  if (gitWorktreeId !== null && !/^worktrees\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(gitWorktreeId)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.gitWorktreeId`, 'must be a stable Git administrative worktree identity');
  }
  const effectIdentity = record.effectIdentity === null
    ? null
    : validateCleanupEffectIdentity(record.effectIdentity, `${location}.effectIdentity`);
  const effectReceipt = record.effectReceipt === null
    ? null
    : validateCleanupEffectReceipt(record.effectReceipt, `${location}.effectReceipt`);
  const attemptGeneration = expectSafeInteger(record.attemptGeneration, `${location}.attemptGeneration`, 1);
  const effectGeneration = expectSafeInteger(record.effectGeneration, `${location}.effectGeneration`, 1);
  const status = expectEnum(record.status, CLEANUP_ATTEMPT_STATUSES, `${location}.status`);
  const block = record.block === null ? null : validateCleanupBlock(record.block, `${location}.block`);
  if ((status === 'blocked') !== (block !== null)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.block`, 'is required exactly for blocked cleanup attempts');
  }
  const effectBearing = status === 'effect_claimed' || (effectReceipt !== null);
  if (
    effectBearing
    && (
      claimHash === null
      || retainedRef === null
      || retainedTarget === null
      || observedHead === null
      || gitWorktreeId === null
      || effectIdentity === null
    )
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      location,
      'effect-bearing attempts require an exact claim hash, retained proof, observed HEAD, and physical identities',
    );
  }
  if (
    effectIdentity !== null
    && (
      effectIdentity.gitWorktreeId !== gitWorktreeId
      || effectIdentity.repositoryAnchor.dev.length === 0
      || effectIdentity.repositoryAnchor.ino.length === 0
    )
  ) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.effectIdentity`, 'must match the claimed Git administrative identity');
  }
  if (
    effectReceipt !== null
    && (
      effectReceipt.requestFingerprint !== requestFingerprint
      || effectReceipt.claimHash !== claimHash
      || effectReceipt.effectGeneration !== effectGeneration
      || effectReceipt.observedHead !== observedHead
      || effectReceipt.retainedRef !== retainedRef
      || effectReceipt.retainedTarget !== retainedTarget
      || !sameCanonicalValue(effectReceipt.identity, effectIdentity)
      || effectReceipt.outcome !== (status === 'cleaned' ? 'cleaned' : 'blocked')
      || (effectReceipt.outcome === 'cleaned' && (!effectReceipt.worktreeAbsent || !effectReceipt.gitRegistrationAbsent))
    )
  ) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.effectReceipt`, 'must be the exact physical receipt for the immutable claim');
  }
  if (status === 'cleaned' && effectReceipt === null) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.effectReceipt`, 'cleaned effects require a durable physical receipt');
  }
  return {
    attemptGeneration,
    effectGeneration,
    authorization,
    expectedCanonicalHash,
    requestFingerprint,
    claimHash,
    retainedRef,
    retainedTarget,
    observedHead,
    gitWorktreeId,
    effectIdentity,
    effectReceipt,
    status,
    block,
  };
}



export function validateRepositoryRecord(value: unknown, location = 'repository'): RepositoryRecord {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    ['schemaVersion', 'kind', 'repositoryId', 'gitTopLevel', 'gitCommonDir', 'repositoryInstanceId', 'repositoryAnchorDev', 'repositoryAnchorIno', 'bindings', 'registeredAt'],
    [],
    location,
  );
  if (record.kind !== 'repository' || record.schemaVersion !== REPOSITORY_SCHEMA_VERSION) {
    throw new CanonicalSchemaError('unknown_schema', location, 'expected repository schema version 1');
  }
  if (!Array.isArray(record.bindings)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.bindings`, 'expected an array');
  }
  const bindings = record.bindings.map((item, index) =>
    validateRepositoryBinding(item, `${location}.bindings[${index}]`),
  );
  const bindingKeys = bindings.map((binding) => `${binding.goalId}\u0000${binding.taskId}`);
  if (new Set(bindingKeys).size !== bindingKeys.length) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.bindings`, 'must not contain duplicates');
  }
  const repositoryId = expectString(record.repositoryId, `${location}.repositoryId`);
  const gitTopLevel = expectCanonicalAbsolutePath(record.gitTopLevel, `${location}.gitTopLevel`);
  const gitCommonDir = expectCanonicalAbsolutePath(record.gitCommonDir, `${location}.gitCommonDir`);
  const repositoryInstanceId = expectRepositoryInstanceId(record.repositoryInstanceId, `${location}.repositoryInstanceId`);
  const repositoryAnchorDev = expectFileIdentityPart(record.repositoryAnchorDev, `${location}.repositoryAnchorDev`);
  const repositoryAnchorIno = expectFileIdentityPart(record.repositoryAnchorIno, `${location}.repositoryAnchorIno`);
  if (repositoryId !== derivedRepositoryId(gitCommonDir)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.repositoryId`,
      'must be derived from the canonical Git common-dir',
    );
  }
  return {
    schemaVersion: REPOSITORY_SCHEMA_VERSION,
    kind: 'repository',
    repositoryId,
    gitTopLevel,
    gitCommonDir,
    repositoryInstanceId,
    repositoryAnchorDev,
    repositoryAnchorIno,
    bindings,
    registeredAt: expectIsoTimestamp(record.registeredAt, `${location}.registeredAt`),
  };
}

function validateOwnership(value: unknown, location: string): WorktreeOwnership {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['goalId', 'taskId', 'repositoryId', 'baseSha'], [], location);
  return {
    goalId: expectString(record.goalId, `${location}.goalId`),
    taskId: expectString(record.taskId, `${location}.taskId`),
    repositoryId: expectString(record.repositoryId, `${location}.repositoryId`),
    baseSha: expectCommitOid(record.baseSha, `${location}.baseSha`),
  };
}

function validateCleanupBlock(value: unknown, location: string): CleanupBlock {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['code', 'detail', 'blockedAt'], [], location);
  return {
    code: expectEnum(record.code, CLEANUP_BLOCK_CODES, `${location}.code`),
    detail: expectString(record.detail, `${location}.detail`),
    blockedAt: expectIsoTimestamp(record.blockedAt, `${location}.blockedAt`),
  };
}

const WORKTREE_LIFECYCLE_TRANSITIONS: Record<WorktreeLifecycle, readonly WorktreeLifecycle[]> = {
  planned: ['planned', 'preparing'],
  preparing: ['preparing', 'ready', 'cleanup_blocked'],
  ready: ['ready', 'in_use', 'cleanup_pending'],
  in_use: ['in_use', 'cleanup_pending'],
  cleanup_pending: ['cleanup_pending', 'cleaned', 'cleanup_blocked'],
  cleanup_blocked: ['cleanup_blocked', 'cleanup_pending'],
  cleaned: ['cleaned'],
};

function sameCanonicalValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function filesystemCollisionKey(value: string): string {
  return path.resolve(value).normalize('NFC').toLowerCase();
}

function branchCollisionKey(value: string): string {
  return value.normalize('NFC').toLowerCase();
}

export function validateRepositoryRecordTransition(
  current: RepositoryRecord,
  next: RepositoryRecord,
  location: string,
): void {
  if (
    current.repositoryId !== next.repositoryId ||
    current.gitCommonDir !== next.gitCommonDir ||
    current.gitTopLevel !== next.gitTopLevel ||
    current.repositoryInstanceId !== next.repositoryInstanceId ||
    current.repositoryAnchorDev !== next.repositoryAnchorDev ||
    current.repositoryAnchorIno !== next.repositoryAnchorIno ||
    current.registeredAt !== next.registeredAt
  ) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'repository identity and registration are immutable');
  }
  if (next.bindings.length < current.bindings.length) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.bindings`,
      'repository bindings cannot be removed or replaced',
    );
  }
  current.bindings.forEach((binding, index) => {
    if (!sameCanonicalValue(next.bindings[index], binding)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.bindings`,
        'repository bindings must preserve the exact append-only prefix',
      );
    }
  });
}
function validateCleanupAttemptTransition(
  current: WorktreeRecord,
  next: WorktreeRecord,
  location: string,
): void {
  const currentAttempts = current.cleanupAttempts ?? [];
  const nextAttempts = next.cleanupAttempts ?? [];
  if (nextAttempts.length < currentAttempts.length || nextAttempts.length > currentAttempts.length + 1) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.cleanupAttempts`, 'must preserve history and append at most one attempt');
  }
  const appending = nextAttempts.length === currentAttempts.length + 1;
  const staleSupersede = appending
    && current.lifecycle === 'cleanup_pending'
    && currentAttempts.length > 0
    && currentAttempts.at(-1)!.status === 'pending'
    && nextAttempts[currentAttempts.length - 1]?.status === 'blocked'
    && nextAttempts[currentAttempts.length - 1]?.block?.code === 'coordinator_authorization_stale';
  const preservedCount = appending
    ? staleSupersede ? Math.max(0, currentAttempts.length - 1) : currentAttempts.length
    : Math.max(0, currentAttempts.length - 1);
  for (let index = 0; index < preservedCount; index += 1) {
    if (!sameCanonicalValue(currentAttempts[index], nextAttempts[index])) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.cleanupAttempts`, 'terminal cleanup history is immutable');
    }
  }
  if (appending) {
    const prior = currentAttempts.at(-1);
    const initialAttempt = currentAttempts.length === 0 && ['ready', 'in_use'].includes(current.lifecycle);
    const retryAttempt = current.lifecycle === 'cleanup_blocked' && (prior === undefined || prior.status === 'blocked');
    if (!initialAttempt && !retryAttempt && !staleSupersede) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.cleanupAttempts`, 'a new attempt requires a clean initial lifecycle or terminal prior attempt');
    }
    if (
      staleSupersede
      && (
        sameCanonicalValue(prior!.authorization.actor, nextAttempts.at(-1)!.authorization.actor)
        || !sameCanonicalValue(
          nextAttempts[currentAttempts.length - 1],
          { ...prior, status: 'blocked', block: nextAttempts[currentAttempts.length - 1]!.block },
        )
      )
    ) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.cleanupAttempts`, 'stale authority supersession must terminally fence the exact prior attempt');
    }
    if (
      nextAttempts.at(-1)!.attemptGeneration !== (prior?.attemptGeneration ?? 0) + 1
      || nextAttempts.at(-1)!.effectGeneration !== (prior?.effectGeneration ?? 0) + 1
    ) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.cleanupAttempts`, 'attempt and effect generations must increase exactly once');
    }
    return;
  }
  const currentAttempt = currentAttempts.at(-1);
  const nextAttempt = nextAttempts.at(-1);
  if (
    currentAttempt?.status === 'effect_claimed'
    && sameCanonicalValue(currentAttempt, nextAttempt)
    && !sameCanonicalValue(current, next)
  ) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'an active cleanup effect claim fences every worktree writer');
  }
  if (currentAttempt === undefined || nextAttempt === undefined || sameCanonicalValue(currentAttempt, nextAttempt)) return;
  if (
    currentAttempt.attemptGeneration !== nextAttempt.attemptGeneration
    || currentAttempt.effectGeneration !== nextAttempt.effectGeneration
    || !sameCanonicalValue(currentAttempt.authorization, nextAttempt.authorization)
    || currentAttempt.expectedCanonicalHash !== nextAttempt.expectedCanonicalHash
    || currentAttempt.requestFingerprint !== nextAttempt.requestFingerprint
  ) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.cleanupAttempts`, 'attempt identity is immutable');
  }
  const allowed: Readonly<Record<CleanupAttemptStatus, readonly CleanupAttemptStatus[]>> = {
    pending: ['pending', 'effect_claimed', 'blocked'],
    effect_claimed: ['effect_claimed'],
    blocked: ['blocked'],
    cleaned: ['cleaned'],
  };
  if (!allowed[currentAttempt.status].includes(nextAttempt.status)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.cleanupAttempts`, 'cleanup attempt status cannot regress');
  }
  if (
    currentAttempt.status === 'effect_claimed'
    && nextAttempt.status === 'effect_claimed'
    && !sameCanonicalValue(currentAttempt, nextAttempt)
  ) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'an active cleanup effect claim fences every worktree writer');
  }
}


function validateWorktreeRecordTransitionInternal(
  current: WorktreeRecord,
  next: WorktreeRecord,
  location: string,
  allowClaimCompletion: boolean,
): void {
  if (
    current.worktreeId !== next.worktreeId ||
    current.worktreePath !== next.worktreePath ||
    current.branchName !== next.branchName ||
    current.createdAt !== next.createdAt ||
    !sameCanonicalValue(current.ownership, next.ownership)
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      location,
      'worktree identity, path, branch, ownership, and creation timestamp are immutable',
    );
  }
  if (
    current.gitWorktreeId !== null
    && current.gitWorktreeId !== undefined
    && current.gitWorktreeId !== next.gitWorktreeId
  ) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.gitWorktreeId`, 'Git administrative worktree identity is immutable once observed');
  }
  if (!WORKTREE_LIFECYCLE_TRANSITIONS[current.lifecycle].includes(next.lifecycle)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.lifecycle`,
      `cannot transition from ${current.lifecycle} to ${next.lifecycle}`,
    );
  }
  if (allowClaimCompletion) {
    const currentAttempt = current.cleanupAttempts?.at(-1);
    const nextAttempt = next.cleanupAttempts?.at(-1);
    const currentAttempts = current.cleanupAttempts ?? [];
    const nextAttempts = next.cleanupAttempts ?? [];
    if (
      currentAttempt?.status !== 'effect_claimed'
      || nextAttempt === undefined
      || currentAttempts.length !== nextAttempts.length
      || currentAttempts.slice(0, -1).some((attempt, index) => !sameCanonicalValue(attempt, nextAttempts[index]))
      || !['blocked', 'cleaned'].includes(nextAttempt.status)
      || currentAttempt.attemptGeneration !== nextAttempt.attemptGeneration
      || currentAttempt.effectGeneration !== nextAttempt.effectGeneration
      || !sameCanonicalValue(currentAttempt.authorization, nextAttempt.authorization)
      || currentAttempt.expectedCanonicalHash !== nextAttempt.expectedCanonicalHash
      || currentAttempt.requestFingerprint !== nextAttempt.requestFingerprint
      || currentAttempt.claimHash !== nextAttempt.claimHash
      || currentAttempt.retainedRef !== nextAttempt.retainedRef
      || currentAttempt.retainedTarget !== nextAttempt.retainedTarget
      || currentAttempt.observedHead !== nextAttempt.observedHead
      || currentAttempt.gitWorktreeId !== nextAttempt.gitWorktreeId
      || !sameCanonicalValue(currentAttempt.effectIdentity, nextAttempt.effectIdentity)
    ) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.cleanupAttempts`, 'dedicated completion must terminalize the exact active effect claim');
    }
  } else {
    validateCleanupAttemptTransition(current, next, location);
  }
  if (
    current.cleanupAuthorizedBy !== null &&
    !sameCanonicalValue(current.cleanupAuthorizedBy, next.cleanupAuthorizedBy)
  ) {
    const currentAttempts = current.cleanupAttempts ?? [];
    const nextAttempts = next.cleanupAttempts ?? [];
    const blockedRetry =
      current.lifecycle === 'cleanup_blocked'
      && next.lifecycle === 'cleanup_pending'
      && nextAttempts.length === currentAttempts.length + 1;
    const staleRetry =
      current.lifecycle === 'cleanup_pending'
      && next.lifecycle === 'cleanup_pending'
      && nextAttempts.length === currentAttempts.length + 1
      && nextAttempts[currentAttempts.length - 1]?.block?.code === 'coordinator_authorization_stale';
    if (
      (!blockedRetry && !staleRetry)
      || !sameCanonicalValue(next.cleanupAuthorizedBy, nextAttempts.at(-1)?.authorization)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.cleanupAuthorizedBy`,
        'cleanup authorization can change only when a blocked history appends its next generation',
      );
    }
  }
  if (current.durableRef !== null && current.durableRef !== next.durableRef) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.durableRef`, 'historical retained-ref identity is immutable once recorded');
  }
  if (current.lifecycle === 'cleaned' && !sameCanonicalValue(current, next)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'cleaned worktree records are immutable');
  }
  if (Date.parse(next.updatedAt) < Date.parse(current.updatedAt)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.updatedAt`, 'cannot regress');
  }
}

export function validateWorktreeRecordTransition(
  current: WorktreeRecord,
  next: WorktreeRecord,
  location: string,
): void {
  validateWorktreeRecordTransitionInternal(current, next, location, false);
}

export function validateWorktreeCleanupCompletionTransition(
  current: WorktreeRecord,
  next: WorktreeRecord,
  location: string,
): void {
  validateWorktreeRecordTransitionInternal(current, next, location, true);
}

export function validateWorktreeRecord(value: unknown, location = 'worktree'): WorktreeRecord {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'schemaVersion',
      'kind',
      'worktreeId',
      'ownership',
      'worktreePath',
      'branchName',
      'headSha',
      'lifecycle',
      'registeredWithGit',
      'clean',
      'hasUnmergedChanges',
      'durableRef',
      'cleanupAuthorizedBy',
      'cleanupBlock',
      'createdAt',
      'updatedAt',
    ],
    ['cleanupAttempts', 'gitWorktreeId'],
    location,
  );
  if (record.kind !== 'worktree' || record.schemaVersion !== WORKTREE_SCHEMA_VERSION) {
    throw new CanonicalSchemaError('unknown_schema', location, 'expected worktree schema version 1');
  }

  const ownership = validateOwnership(record.ownership, `${location}.ownership`);
  const lifecycle = expectEnum(record.lifecycle, WORKTREE_LIFECYCLES, `${location}.lifecycle`);
  const cleanupAuthorizedBy =
    record.cleanupAuthorizedBy === null
      ? null
      : validateOperationReference(record.cleanupAuthorizedBy, `${location}.cleanupAuthorizedBy`);
  const cleanupBlock =
    record.cleanupBlock === null ? null : validateCleanupBlock(record.cleanupBlock, `${location}.cleanupBlock`);
  const cleanupAttempts = record.cleanupAttempts === undefined
    ? []
    : (() => {
      if (!Array.isArray(record.cleanupAttempts)) {
        throw new CanonicalSchemaError('invalid_canonical', `${location}.cleanupAttempts`, 'expected an array');
      }
      return record.cleanupAttempts.map((attempt, index) =>
        validateCleanupAttempt(attempt, `${location}.cleanupAttempts[${index}]`));
    })();
  const worktreeId = expectString(record.worktreeId, `${location}.worktreeId`);
  cleanupAttempts.forEach((attempt, index) => {
    if (attempt.authorization.goalId !== ownership.goalId) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.cleanupAttempts[${index}]`, 'must target the owning Goal');
    }
    if (attempt.attemptGeneration !== index + 1) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.cleanupAttempts[${index}].attemptGeneration`, 'must be contiguous');
    }
    if (attempt.claimHash !== null && cleanupEffectClaimHash(worktreeId, attempt) !== attempt.claimHash) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.cleanupAttempts[${index}].claimHash`, 'must bind the exact immutable operation claim');
    }
    if (index < cleanupAttempts.length - 1 && !['blocked', 'cleaned'].includes(attempt.status)) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.cleanupAttempts[${index}].status`, 'historical attempts must be terminal');
    }
  });
  const latestAttempt = cleanupAttempts.at(-1);
  if (
    latestAttempt !== undefined
    && (
      cleanupAuthorizedBy === null
      || !sameCanonicalValue(latestAttempt.authorization, cleanupAuthorizedBy)
      || (latestAttempt.status === 'pending' && lifecycle !== 'cleanup_pending')
      || (latestAttempt.status === 'effect_claimed' && lifecycle !== 'cleanup_pending')
      || (latestAttempt.status === 'blocked' && lifecycle !== 'cleanup_blocked')
      || (latestAttempt.status === 'cleaned' && lifecycle !== 'cleaned')
    )
  ) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.cleanupAttempts`, 'latest attempt must exactly describe the cleanup lifecycle');
  }
  if ((lifecycle === 'cleanup_blocked') !== (cleanupBlock !== null)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.cleanupBlock`,
      'cleanup_blocked lifecycle and cleanupBlock must be set together',
    );
  }
  if (
    latestAttempt?.status === 'blocked'
    && !sameCanonicalValue(latestAttempt.block, cleanupBlock)
  ) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.cleanupAttempts`, 'terminal attempt block must equal the canonical cleanup block');
  }
  if (cleanupAuthorizedBy !== null && cleanupAuthorizedBy.goalId !== ownership.goalId) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.cleanupAuthorizedBy.goalId`,
      'must target the owning Goal',
    );
  }
  if (cleanupAuthorizedBy !== null) {
    if (cleanupAuthorizedBy.allowedOperation !== 'authorize_cleanup') {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.cleanupAuthorizedBy.allowedOperation`,
        'must be authorize_cleanup',
      );
    }
    if (cleanupAuthorizedBy.actor.actorKind !== 'coordinator') {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.cleanupAuthorizedBy.actor.actorKind`,
        'cleanup authorization requires Coordinator authority',
      );
    }
    if (!['cleanup_pending', 'cleanup_blocked', 'cleaned'].includes(lifecycle)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.cleanupAuthorizedBy`,
        'is only valid during an authorized cleanup lifecycle',
      );
    }
  }
  const registeredWithGit = expectBoolean(record.registeredWithGit, `${location}.registeredWithGit`);
  const clean = expectBoolean(record.clean, `${location}.clean`);
  const hasUnmergedChanges = expectBoolean(record.hasUnmergedChanges, `${location}.hasUnmergedChanges`);
  const durableRef = expectCanonicalDurableRef(record.durableRef, `${location}.durableRef`);
  const gitWorktreeId = record.gitWorktreeId === undefined
    ? null
    : expectNullableString(record.gitWorktreeId, `${location}.gitWorktreeId`);
  if (gitWorktreeId !== null && !/^worktrees\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(gitWorktreeId)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.gitWorktreeId`, 'must be a stable Git administrative worktree identity');
  }
  if (hasUnmergedChanges && clean) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'a worktree with unmerged changes cannot be clean');
  }
  if (
    lifecycle === 'cleaned' &&
    (registeredWithGit || !clean || hasUnmergedChanges || durableRef === null || cleanupAuthorizedBy === null)
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      location,
      'cleaned worktrees must be unregistered, clean, merged, durable, and explicitly authorized',
    );
  }
  if (cleanupBlock?.code === 'dirty_worktree' && clean) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.cleanupBlock.code`, 'requires clean=false');
  }
  if (cleanupBlock?.code === 'unmerged_changes' && !hasUnmergedChanges) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.cleanupBlock.code`,
      'requires hasUnmergedChanges=true',
    );
  }
  if (cleanupBlock?.code === 'approval_missing' && cleanupAuthorizedBy !== null) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.cleanupBlock.code`,
      'requires cleanupAuthorizedBy=null',
    );
  }
  const createdAt = expectIsoTimestamp(record.createdAt, `${location}.createdAt`);
  const updatedAt = expectIsoTimestamp(record.updatedAt, `${location}.updatedAt`);
  if (Date.parse(updatedAt) < Date.parse(createdAt)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.updatedAt`, 'must not precede createdAt');
  }
  if (
    cleanupAuthorizedBy !== null &&
    (Date.parse(cleanupAuthorizedBy.submittedAt) < Date.parse(createdAt) ||
      Date.parse(cleanupAuthorizedBy.submittedAt) > Date.parse(updatedAt))
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.cleanupAuthorizedBy.submittedAt`,
      'must fall within the worktree lifetime',
    );
  }
  if (
    cleanupBlock !== null &&
    (Date.parse(cleanupBlock.blockedAt) < Date.parse(createdAt) ||
      Date.parse(cleanupBlock.blockedAt) > Date.parse(updatedAt))
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.cleanupBlock.blockedAt`,
      'must fall within the worktree lifetime',
    );
  }

  return {
    schemaVersion: WORKTREE_SCHEMA_VERSION,
    kind: 'worktree',
    worktreeId,
    ownership,
    worktreePath: expectCanonicalAbsolutePath(record.worktreePath, `${location}.worktreePath`),
    branchName: expectCanonicalBranchName(record.branchName, `${location}.branchName`),
    headSha: expectCommitOid(record.headSha, `${location}.headSha`),
    lifecycle,
    registeredWithGit,
    clean,
    hasUnmergedChanges,
    durableRef,
    gitWorktreeId,
    cleanupAuthorizedBy,
    cleanupBlock,
    ...(record.cleanupAttempts === undefined ? {} : { cleanupAttempts }),
    createdAt,
    updatedAt,
  };
}
export function validateRepositoryInitialState(record: RepositoryRecord, location: string): void {
  if (record.bindings.length === 0) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.bindings`,
      'a repository must be created with at least one binding',
    );
  }
}

export function validateWorktreeInitialState(record: WorktreeRecord, location: string): void {
  if (!['planned', 'preparing', 'ready', 'cleanup_blocked'].includes(record.lifecycle)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.lifecycle`,
      `cannot create a worktree initially in ${record.lifecycle}`,
    );
  }
}

export function validateRepositoryStoreConstraints(
  repository: RepositoryRecord,
  records: readonly RepositoryRecord[],
  location: string,
): void {
  for (const candidate of records) {
    if (candidate.repositoryId === repository.repositoryId) continue;
    if (
      filesystemCollisionKey(candidate.gitCommonDir) === filesystemCollisionKey(repository.gitCommonDir) ||
      filesystemCollisionKey(candidate.gitTopLevel) === filesystemCollisionKey(repository.gitTopLevel)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        location,
        'repository Git paths must be unique on case-insensitive filesystems',
      );
    }
  }
}

export function validateWorktreeStoreConstraints(
  worktree: WorktreeRecord,
  records: readonly WorktreeRecord[],
  location: string,
): void {
  for (const candidate of records) {
    if (candidate.worktreeId === worktree.worktreeId) continue;
    if (
      filesystemCollisionKey(candidate.worktreePath) === filesystemCollisionKey(worktree.worktreePath) ||
      branchCollisionKey(candidate.branchName) === branchCollisionKey(worktree.branchName)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        location,
        'worktree paths and branch names must be unique on case-insensitive filesystems',
      );
    }
  }
}

export function isRepositoryRecord(value: unknown): value is RepositoryRecord {
  try {
    validateRepositoryRecord(value);
    return true;
  } catch {
    return false;
  }
}

export function isWorktreeRecord(value: unknown): value is WorktreeRecord {
  try {
    validateWorktreeRecord(value);
    return true;
  } catch {
    return false;
  }
}

export function readRepositoryRecord(paths: ZigrixPaths, repositoryId: string): RepositoryRecord | null {
  const filePath = resolveRepositoryPath(paths, repositoryId);
  const repository = readCanonicalJsonFile(filePath, validateRepositoryRecord);
  if (repository !== null && repository.repositoryId !== repositoryId) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${filePath}.repositoryId`,
      'does not match the requested repository identity',
    );
  }
  return repository;
}

/**
 * Establishes the single repository binding for an incomplete revision-zero
 * Goal. This is a create-only bootstrap boundary, not general publication
 * authority; every subsequent repository change belongs to MutationCoordinator.
 */
export function bootstrapRepositoryRecord(paths: ZigrixPaths, repository: RepositoryRecord): string {
  const validated = validateRepositoryRecord(repository);
  const filePath = resolveRepositoryPath(paths, validated.repositoryId);
  if (validated.bindings.length !== 1) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${filePath}.bindings`,
      'bootstrap repositories must contain exactly one binding',
    );
  }
  const [binding] = validated.bindings;
  return withCanonicalStoreLock(resolveGoalLockPath(paths, binding.goalId), () => {
    const goal = readGoalRecord(paths, binding.goalId);
    if (
      goal === null
      || goal.revision !== 0
      || goal.status !== 'open'
      || goal.taskMemberships.length !== 0
      || goal.dagEdges.length !== 0
      || goal.approvals.length !== 0
      || goal.legacyProvenance.length !== 0
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        filePath,
        'repository bootstrap requires its bound Goal to be an open, empty revision-zero record',
      );
    }
    return withCanonicalStoreLock(path.join(paths.locksDir, 'worktrees.store.lock'), () => {
      if (readCanonicalJsonFile(filePath, validateRepositoryRecord) !== null) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          filePath,
          'bootstrap repository already exists',
        );
      }
      validateRepositoryInitialState(validated, filePath);
      validateRepositoryStoreConstraints(validated, listRepositoryRecords(paths), filePath);
      writeCanonicalJsonFileAtomic(filePath, validated, validateRepositoryRecord);
      return filePath;
    });
  });
}

export function writeRepositoryRecord(
  _paths: ZigrixPaths,
  _repository: RepositoryRecord,
  _lease?: CanonicalPublicationLease,
): never {
  throw new CanonicalSchemaError(
    'invalid_canonical',
    'repository',
    'direct repository publication is disabled; a coordinator-issued opaque publication lease is required',
  );
}

export function readWorktreeRecord(paths: ZigrixPaths, worktreeId: string): WorktreeRecord | null {
  const filePath = resolveWorktreePath(paths, worktreeId);
  const worktree = readCanonicalJsonFile(filePath, validateWorktreeRecord);
  if (worktree !== null && worktree.worktreeId !== worktreeId) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${filePath}.worktreeId`,
      'does not match the requested worktree identity',
    );
  }
  return worktree;
}

export function writeWorktreeRecord(
  _paths: ZigrixPaths,
  _worktree: WorktreeRecord,
  _lease?: CanonicalPublicationLease,
): never {
  throw new CanonicalSchemaError(
    'invalid_canonical',
    'worktree',
    'direct worktree publication is disabled; a coordinator-issued opaque publication lease is required',
  );
}


export function listRepositoryRecords(paths: ZigrixPaths): RepositoryRecord[] {
  return listCanonicalJsonFiles(paths.repositoriesDir, validateRepositoryRecord).map(({ filePath, record }) => {
    if (resolveRepositoryPath(paths, record.repositoryId) !== filePath) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${filePath}.repositoryId`,
        'stored repository identity does not match its path',
      );
    }
    return record;
  });
}

export function listWorktreeRecords(paths: ZigrixPaths): WorktreeRecord[] {
  return listCanonicalJsonFiles(paths.worktreesDir, validateWorktreeRecord).map(({ filePath, record }) => {
    if (resolveWorktreePath(paths, record.worktreeId) !== filePath) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${filePath}.worktreeId`,
        'stored worktree identity does not match its path',
      );
    }
    return record;
  });
}

export type ActiveCleanupEffectClaim = {
  worktreeId: string;
  ownership: WorktreeOwnership;
  canonicalHash: string;
  operationId: string;
  claimHash: string;
  attemptGeneration: number;
  effectGeneration: number;
  requestFingerprint: string;
};

export function listActiveCleanupEffectClaims(paths: ZigrixPaths, goalId: string): ActiveCleanupEffectClaim[] {
  return listWorktreeRecords(paths).flatMap((record) => {
    if (record.ownership.goalId !== goalId) return [];
    const attempt = record.cleanupAttempts?.at(-1);
    if (attempt?.status !== 'effect_claimed' || attempt.claimHash === null) return [];
    return [{
      worktreeId: record.worktreeId,
      ownership: record.ownership,
      canonicalHash: canonicalRecordHash(record),
      operationId: attempt.authorization.operationId,
      claimHash: attempt.claimHash,
      attemptGeneration: attempt.attemptGeneration,
      effectGeneration: attempt.effectGeneration,
      requestFingerprint: attempt.requestFingerprint,
    }];
  }).sort((left, right) => left.worktreeId.localeCompare(right.worktreeId));
}

/** Shared by Git effects and canonical Coordinator takeover publication. */
export function resolveRepositoryEffectLockPath(baseDir: string, repositoryId: string): string {
  return path.join(baseDir, 'repository-effect-locks', `${createHash('sha256').update(repositoryId).digest('hex')}.lock`);
}

export function assertNoActiveCleanupEffectClaim(
  paths: ZigrixPaths,
  goalId: string,
  outgoingCoordinator: Readonly<{
    principalId: string;
    bindingGeneration: number;
  }>,
): void {
  const activeClaims = listActiveCleanupEffectClaims(paths, goalId);
  if (activeClaims.length === 0) return;
  const worktreeIds = activeClaims.map((claim) => claim.worktreeId).sort().join(', ');
  throw new CanonicalSchemaError(
    'invalid_canonical',
    `goal.${goalId}.coordinatorBinding`,
    `cannot replace Coordinator ${outgoingCoordinator.principalId}@${outgoingCoordinator.bindingGeneration} while a cleanup effect claim is active for worktree(s): ${worktreeIds}`,
  );
}
