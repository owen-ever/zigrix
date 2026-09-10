import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';

import {
  type ActorContext,
  type ControlPlaneOperation,
  type JsonValue,
  type OperationReference,
} from '../state/control-plane-schema.js';
import { withFencedFileLock } from '../state/actor-context.js';
import { type GoalRecord, readGoalRecord } from '../state/goals.js';
import {
  MutationCoordinator,
  MutationCoordinatorError,
  mutationOperationReference,
  type MutationPlanner,
} from '../state/mutation-coordinator.js';
import type { ZigrixPaths } from '../state/paths.js';
import {
  buildRepositoryChildWrite,
  buildRepositoryRecord,
  buildWorktreeRecord,
  buildWorktreeChildWrite,
  type CanonicalChildWriteDescription,
  type CleanupAttempt,
  type CleanupEffectIdentity,
  type CleanupEffectReceipt,
  type PhysicalDirectoryIdentity,
  type CleanupBlockCode,
  type RepositoryIdentity,
  type RepositoryRecord,
  type WorktreeOwnership,
  type WorktreeRecord,
  readRepositoryRecord,
  readWorktreeRecord,
  resolveRepositoryEffectLockPath,
  validateRepositoryRecord,
  validateRepositoryRecordTransition,
  validateWorktreeRecord,
} from '../state/worktrees.js';
import type { RuntimeControlPlaneCapabilityProvider } from './runtime-control-plane.js';
import { readCanonicalTaskIsolationRequired } from './canonical-task-isolation.js';

export type { RepositoryIdentity };

export type RepositoryRequest = {
  goalId: string;
  taskId: string;
  path: string;
  baseSha: string;
  isolationRequired: boolean;
};

export type GitEffectAuthority = Readonly<{
  assertOwned(): void;
}>;

export type GitInvocation = {
  argv: readonly string[];
  env: Readonly<Record<string, string>>;
  cwdIdentity: PhysicalDirectoryIdentity;
  authorityId: string;
  effectAuthority: GitEffectAuthority;
  execute(): GitResult;
};

export type GitResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

export type GitRunner = (invocation: GitInvocation) => GitResult;

export type ExpectedCanonicalHash = string | null;

export type CanonicalWorktreeState = {
  record: WorktreeRecord;
  canonicalHash: string;
};

export type VerifiedCleanupState = CanonicalWorktreeState & {
  /** The authority supplies this from its current, authenticated Coordinator capability. */
  verifiedAuthorization: OperationReference;
};
export type VerifiedCleanupEffectState = VerifiedCleanupState & {
  attempt: CleanupAttempt;
  /** A replacement Coordinator may reconcile this claim, never repeat removal. */
  recoveryOnly: boolean;
};

export type WorktreeAuthorityCompositionIdentity = Readonly<{
  kind: 'mutation-coordinator';
  authorityId: string;
  baseDir: string;
  authorityToken: object;
}>;

export type WorktreeManagerCompositionIdentity = Readonly<{
  kind: 'worktree-manager';
  authorityId: string;
  baseDir: string;
  worktreeRoot: string;
  repositoryEffectLockRoot: string;
}>;

export interface WorktreeOperationAuthority {
  getCompositionIdentity(): WorktreeAuthorityCompositionIdentity;
  commitCheckout?(input: Readonly<{ operationId: string; taskId: string; repositoryWrite: CanonicalChildWriteDescription }>): void;
  commitPreparing(input: Readonly<{
    operationId: string;
    expectedCanonicalHash: ExpectedCanonicalHash;
    intent: WorktreeRecord;
    repositoryWrite: CanonicalChildWriteDescription;
  }>): CanonicalWorktreeState;
  verifyPreparing(input: Readonly<{
    operationId: string;
    expectedCanonicalHash: ExpectedCanonicalHash;
    worktreeId: string;
  }>): CanonicalWorktreeState;
  publishObserved(input: Readonly<{
    operationId: string;
    expectedCanonicalHash: string;
    observed: WorktreeRecord;
  }>): CanonicalWorktreeState;
  verifyCleanupPending(input: Readonly<{
    operationId: string;
    expectedCanonicalHash: string;
    worktreeId: string;
    requestFingerprint: string;
  }>): VerifiedCleanupState;
  claimCleanupEffect(input: Readonly<{
    operationId: string;
    expectedCanonicalHash: string;
    worktreeId: string;
    requestFingerprint: string;
    retainedRef: string;
    retainedTarget: string;
    observedHead: string;
    gitWorktreeId: string;
    effectGeneration: number;
    claimHash: string;
    effectIdentity: CleanupEffectIdentity;
  }>): VerifiedCleanupEffectState;
  verifyCleanupEffect(input: Readonly<{
    operationId: string;
    expectedCanonicalHash: string;
    worktreeId: string;
    requestFingerprint: string;
    claimHash: string;
    effectGeneration: number;
  }>): VerifiedCleanupEffectState;
  completeCleanup(input: Readonly<{
    operationId: string;
    expectedCanonicalHash: string;
    observed: WorktreeRecord;
    physicalReceipt: CleanupEffectReceipt;
    assertEffectPostcondition: () => void;
  }>): CanonicalWorktreeState;
  recoverCleanupCompletion(input: Readonly<{
    operationId: string;
    observed: WorktreeRecord;
    physicalReceipt: CleanupEffectReceipt;
    assertEffectPostcondition: () => void;
  }>): CanonicalWorktreeState;
}

export type PrepareOperation = {
  operationId: string;
  expectedCanonicalHashes: Readonly<Record<string, ExpectedCanonicalHash>>;
};

type DirectoryIdentity = Readonly<PhysicalDirectoryIdentity>;

type DirectoryFence = readonly DirectoryIdentity[];

export type PreparedRepository = {
  request: Readonly<RepositoryRequest>;
  identity: Readonly<RepositoryIdentity>;
  ownership: Readonly<WorktreeOwnership>;
  worktreeId: string;
  worktreePath: string;
  branchName: string;
  repositoryRecord: RepositoryRecord;
  currentRepositoryRecord: RepositoryRecord | null;
  currentWorktreeRecord: WorktreeRecord | null;
  resume: boolean;
  recovery: boolean;
  repositoryFence: DirectoryFence;
  commonDirFence: DirectoryFence;
  worktreeIdentity: DirectoryIdentity | null;
  checkout?: undefined;
};

export type PreparedCheckout = Omit<PreparedRepository, 'worktreeId' | 'worktreePath' | 'branchName' | 'currentWorktreeRecord' | 'resume' | 'recovery' | 'checkout'> & {
  checkout: DirectoryIdentity;
  worktreeId: null;
  worktreePath: null;
  branchName: null;
  currentWorktreeRecord: null;
  resume: false;
  recovery: false;
};

export type PreparedRepositorySet = {
  goalId: string;
  taskId: string;
  preparedAt: string;
  repositories: readonly (PreparedRepository | PreparedCheckout)[];
  skippedNonGitPaths: readonly string[];
  repositoryWrites: readonly CanonicalChildWriteDescription[];
};

export type PreparedWorktreeResult = {
  status: 'ready' | 'failed' | 'cleanup_blocked';
  repositories: PreparedRepositorySet;
  worktrees: readonly WorktreeRecord[];
  error: string | null;
};

/** Retained for source compatibility; it is not accepted as cleanup authority. */
export type CleanupCoordinator = {
  principalId: string;
  bindingGeneration: number;
};

export type CleanupWorktreeRequest = {
  worktreeId: string;
  operationId: string;
  expectedCanonicalHash: string;
  retainedRef?: string;
};

export type CleanupWorktreeResult = {
  status: 'cleaned' | 'cleanup_blocked';
  worktree: WorktreeRecord;
};

export type WorktreeManagerOptions = {
  runner: GitRunner;
  worktreeRoot: string;
  authority: WorktreeOperationAuthority;
  now?: () => Date;
  readRepositoryRecord?: (repositoryId: string) => RepositoryRecord | null;
  readWorktreeRecord?: (worktreeId: string) => WorktreeRecord | null;
  readGoalRecord?: (goalId: string) => GoalRecord | null;
};

export interface WorktreeManager {
  getCompositionIdentity(): WorktreeManagerCompositionIdentity;
  preflight(requests: readonly RepositoryRequest[]): PreparedRepositorySet;
  prepare(preflight: PreparedRepositorySet, operation: PrepareOperation): PreparedWorktreeResult;
  cleanup(request: CleanupWorktreeRequest): CleanupWorktreeResult;
}

export type WorktreeManagerErrorCode =
  | 'invalid_request'
  | 'path_ambiguous'
  | 'not_a_repository'
  | 'git_failed'
  | 'malformed_git_output'
  | 'base_sha_mismatch'
  | 'repository_conflict'
  | 'worktree_collision'
  | 'preflight_stale'
  | 'authority_rejected';

export class WorktreeManagerError extends Error {
  constructor(readonly code: WorktreeManagerErrorCode, message: string) {
    super(message);
    this.name = 'WorktreeManagerError';
  }
}

const GIT_ENV = Object.freeze({
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'Never',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.hooksPath',
  GIT_CONFIG_VALUE_0: '/dev/null',
  LC_ALL: 'C',
});
const GIT_DESCRIPTOR_BROKER = String.raw`
import json
import os
import sys

payload = json.loads(sys.argv[1])
descriptor = 3
before = os.fstat(descriptor)
os.fchdir(descriptor)
after = os.stat(".")
if before.st_dev != after.st_dev or before.st_ino != after.st_ino:
    raise RuntimeError("Git descriptor cwd identity changed")
target = payload.get("target")
if target is not None:
    target_fd = os.fstat(4)
    target_path = os.lstat(target["path"])
    if not os.path.isdir(target["path"]):
        raise RuntimeError("Git effect target is not a directory")
    if (
        target_fd.st_dev != target_path.st_dev
        or target_fd.st_ino != target_path.st_ino
        or str(target_fd.st_dev) != target["dev"]
        or str(target_fd.st_ino) != target["ino"]
    ):
        raise RuntimeError("Git effect target identity changed")
os.execve("/usr/bin/git", ["git", *payload["argv"]], payload["env"])
`;

function executeGitFromDescriptor(
  cwdDescriptor: number,
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
  target?: Readonly<{
    descriptor: number;
    path: string;
    dev: string;
    ino: string;
  }>,
): GitResult {
  const childEnv = {
    ...env,
    PATH: '/usr/bin:/bin',
    LANG: 'C',
    LC_ALL: 'C',
    TZ: 'UTC',
  };
  const stdio: ['ignore', 'pipe', 'pipe', number, number?] = target === undefined
    ? ['ignore', 'pipe', 'pipe', cwdDescriptor]
    : ['ignore', 'pipe', 'pipe', cwdDescriptor, target.descriptor];
  const result = spawnSync(
    '/usr/bin/python3',
    ['-I', '-c', GIT_DESCRIPTOR_BROKER, JSON.stringify({
      argv,
      env: childEnv,
      target: target === undefined
        ? null
        : { path: target.path, dev: target.dev, ino: target.ino },
    })],
    {
      env: {
        PATH: '/usr/bin:/bin',
        LANG: 'C',
        LC_ALL: 'C',
        TZ: 'UTC',
      },
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio,
    },
  );
  if (result.error) throw result.error;
  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? (result.signal === null ? '' : `terminated by ${result.signal}`),
  };
}

const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const OPERATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const RETAINED_REF_PATTERN = /^refs\/(?:heads\/zigrix\/tasks|zigrix\/tasks)\/[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const REQUEST_KEYS = ['baseSha', 'goalId', 'isolationRequired', 'path', 'taskId'];
const CLEANUP_REQUIRED_KEYS = ['expectedCanonicalHash', 'operationId', 'worktreeId'];
const GENERATED_BRANCH_PATTERN = /^zigrix\/tasks\/[0-9a-f]{64}$/;
function cleanupClaimHash(input: Readonly<{
  operationId: string;
  worktreeId: string;
  expectedCanonicalHash: string;
  requestFingerprint: string;
  attemptGeneration: number;
  effectGeneration: number;
  retainedRef: string;
  retainedTarget: string;
  observedHead: string;
  effectIdentity: CleanupEffectIdentity;
}>): string {
  return sha256(JSON.stringify({ domain: 'zigrix.worktree-cleanup-claim.v1', ...input }));
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function canonicalHash(record: WorktreeRecord): string {
  return sha256(`${JSON.stringify(record, null, 2)}\n`);
}
function containedPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}


function sameCanonicalValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
function repositoryRecordExtends(
  current: RepositoryRecord,
  live: RepositoryRecord,
): boolean {
  try {
    validateRepositoryRecordTransition(current, live, 'worktreeManager.liveRepository');
    return true;
  } catch {
    return false;
  }
}


function sameOwnership(left: WorktreeOwnership, right: WorktreeOwnership): boolean {
  return left.goalId === right.goalId &&
    left.taskId === right.taskId &&
    left.repositoryId === right.repositoryId &&
    left.baseSha === right.baseSha;
}

function strictLine(stdout: string, label: string): string {
  const value = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  if (value.length === 0 || value.includes('\n') || value.includes('\r') || value.trim() !== value) {
    throw new WorktreeManagerError('malformed_git_output', `${label} did not return exactly one canonical line`);
  }
  return value;
}

function strictSha(stdout: string, label: string): string {
  const value = strictLine(stdout, label);
  if (!SHA_PATTERN.test(value)) {
    throw new WorktreeManagerError('malformed_git_output', `${label} did not return an exact lowercase commit SHA`);
  }
  return value;
}

function canonicalPlatformPath(explicitPath: string): string {
  const resolved = path.resolve(explicitPath);
  if (process.platform !== 'darwin') return resolved;
  const firstName = resolved.slice(1).split(path.sep)[0];
  if (firstName === undefined || firstName.length === 0) return resolved;
  const firstComponent = path.join(path.parse(resolved).root, firstName);
  try {
    const entry = fs.lstatSync(firstComponent);
    const target = entry.isSymbolicLink() ? fs.realpathSync.native(firstComponent) : firstComponent;
    if (target === path.join('/private', firstName)) {
      return path.join(target, path.relative(firstComponent, resolved));
    }
  } catch {
    // The normal identity error below reports the inaccessible path.
  }
  return resolved;
}

function directoryIdentity(explicitPath: string, label: string): DirectoryIdentity {
  if (!path.isAbsolute(explicitPath)) {
    throw new WorktreeManagerError('invalid_request', `${label} must be an explicit absolute path`);
  }
  const canonicalPath = canonicalPlatformPath(explicitPath);
  let entry: fs.BigIntStats;
  try {
    entry = fs.lstatSync(canonicalPath, { bigint: true });
  } catch (error) {
    throw new WorktreeManagerError('path_ambiguous', `cannot lstat ${label} ${canonicalPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    throw new WorktreeManagerError('path_ambiguous', `${label} must be a direct directory`);
  }
  const realPath = fs.realpathSync.native(canonicalPath);
  if (canonicalPath !== realPath) {
    throw new WorktreeManagerError('path_ambiguous', `${label} contains a symbolic-link alias`);
  }
  return { realPath, dev: entry.dev.toString(), ino: entry.ino.toString() };
}

function directoryFence(explicitPath: string, label: string): DirectoryFence {
  const resolved = path.resolve(explicitPath);
  const parts: string[] = [];
  let cursor = resolved;
  while (true) {
    parts.unshift(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return Object.freeze(parts.map((item, index) => directoryIdentity(item, `${label} ancestor ${index}`)));
}

function nearestExistingFence(explicitPath: string, label: string): DirectoryFence {
  let cursor = path.resolve(explicitPath);
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) throw new WorktreeManagerError('path_ambiguous', `cannot resolve ${label}`);
    cursor = parent;
  }
  return directoryFence(cursor, label);
}

function assertFence(fence: DirectoryFence, label: string): void {
  for (const expected of fence) {
    const actual = directoryIdentity(expected.realPath, label);
    if (actual.realPath !== expected.realPath || actual.dev !== expected.dev || actual.ino !== expected.ino) {
      throw new WorktreeManagerError('preflight_stale', `${label} identity changed`);
    }
  }
}

function sameDirectoryIdentity(left: DirectoryIdentity, right: DirectoryIdentity): boolean {
  return left.realPath === right.realPath && left.dev === right.dev && left.ino === right.ino;
}

function assertRequest(value: RepositoryRequest): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new WorktreeManagerError('invalid_request', 'repository request must be an object');
  }
  if (JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(REQUEST_KEYS)) {
    throw new WorktreeManagerError('invalid_request', 'repository request has missing or unknown fields');
  }
  if (
    typeof value.goalId !== 'string' || value.goalId.length === 0 ||
    typeof value.taskId !== 'string' || value.taskId.length === 0 ||
    typeof value.path !== 'string' || value.path.length === 0 ||
    typeof value.isolationRequired !== 'boolean' ||
    typeof value.baseSha !== 'string' || !SHA_PATTERN.test(value.baseSha)
  ) {
    throw new WorktreeManagerError('invalid_request', 'repository request fields are malformed');
  }
}

function assertOperationId(operationId: string): void {
  if (!OPERATION_ID_PATTERN.test(operationId)) {
    throw new WorktreeManagerError('invalid_request', 'operationId is malformed');
  }
}

function assertExpectedHash(value: ExpectedCanonicalHash, label: string): void {
  if (value !== null && !HASH_PATTERN.test(value)) {
    throw new WorktreeManagerError('invalid_request', `${label} must be null or an exact canonical SHA-256`);
  }
}

function deriveWorktree(ownership: WorktreeOwnership, root: string): {
  worktreeId: string;
  worktreePath: string;
  branchName: string;
} {
  const digest = sha256(JSON.stringify({
    domain: 'zigrix.worktree.v1',
    goalId: ownership.goalId,
    taskId: ownership.taskId,
    repositoryId: ownership.repositoryId,
  }));
  const branchName = `zigrix/tasks/${digest}`;
  if (
    !GENERATED_BRANCH_PATTERN.test(branchName) ||
    Buffer.byteLength(branchName, 'utf8') > 255 ||
    branchName.split('/').some((component) => Buffer.byteLength(component, 'utf8') > 255)
  ) {
    throw new WorktreeManagerError('invalid_request', 'derived task branch is not canonical or length-safe');
  }
  return {
    worktreeId: `wt-${digest}`,
    worktreePath: path.join(root, `wt-${digest}`),
    branchName,
  };
}

type Registration = {
  path: string;
  head: string;
  branch: string | null;
  gitWorktreeId: string | null;
  gitAdminIdentity: DirectoryIdentity | null;
};

function parseWorktreeList(stdout: string): Registration[] {
  if (stdout.length === 0) return [];
  if (stdout.includes('\r') || !stdout.endsWith('\n')) {
    throw new WorktreeManagerError('malformed_git_output', 'git worktree list output is not canonical');
  }
  return stdout.trimEnd().split('\n\n').map((paragraph) => {
    const fields = paragraph.split('\n');
    if (!fields[0]?.startsWith('worktree ')) {
      throw new WorktreeManagerError('malformed_git_output', 'git worktree list omitted its worktree path');
    }
    const worktreePath = fields[0].slice('worktree '.length);
    const headField = fields.find((field) => field.startsWith('HEAD '));
    const branchField = fields.find((field) => field.startsWith('branch '));
    if (worktreePath.length === 0 || headField === undefined) {
      throw new WorktreeManagerError('malformed_git_output', 'git worktree list record is incomplete');
    }
    const head = headField.slice('HEAD '.length);
    if (!SHA_PATTERN.test(head)) {
      throw new WorktreeManagerError('malformed_git_output', 'git worktree list returned a malformed HEAD');
    }
    return {
      path: worktreePath,
      head,
      branch: branchField?.slice('branch '.length) ?? null,
      gitWorktreeId: null,
      gitAdminIdentity: null,
    };
  });
}

type ObservedState = {
  registered: boolean;
  head: string | null;
  clean: boolean;
  unmerged: boolean;
  gitWorktreeId: string | null;
  pathIdentity: DirectoryIdentity | null;
  gitAdminIdentity: DirectoryIdentity | null;
};

const REPOSITORY_INSTANCE_FILE = 'zigrix-repository-instance.json';

const DESCRIPTOR_BROKER = String.raw`
import base64,json,os,sys
op,name=sys.argv[1],sys.argv[2]
parent=os.fstat(3); saved=os.open(".",os.O_RDONLY)
try:
 os.fchdir(3)
 cwd=os.stat(".")
 if cwd.st_dev != parent.st_dev or cwd.st_ino != parent.st_ino:
  raise RuntimeError("descriptor cwd identity mismatch")
 if op == "mkdir":
  try: os.mkdir(name)
  except FileExistsError: pass
  fd=os.open(name,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
  st=os.fstat(fd); os.close(fd)
  print(json.dumps({"dev":str(st.st_dev),"ino":str(st.st_ino)}))
 elif op == "create":
  contents=base64.b64decode(os.environ["ZIGRIX_BROKER_CONTENT"])
  fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
  try:
   view=memoryview(contents)
   while view:
    written=os.write(fd,view)
    view=view[written:]
   os.fsync(fd)
   st=os.fstat(fd)
  finally:
   os.close(fd)
  os.fsync(3)
  print(json.dumps({"dev":str(st.st_dev),"ino":str(st.st_ino)}))
 elif op == "read":
  fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW)
  try:
   st=os.fstat(fd); contents=os.read(fd,1048577)
  finally:
   os.close(fd)
  print(json.dumps({"dev":str(st.st_dev),"ino":str(st.st_ino),"contents":base64.b64encode(contents).decode()}))
 else:
  raise RuntimeError("unknown descriptor operation")
finally:
 os.fchdir(saved)
 restored=os.stat("."); expected=os.fstat(saved)
 if restored.st_dev != expected.st_dev or restored.st_ino != expected.st_ino:
  raise RuntimeError("descriptor broker cwd restoration failed")
 os.close(saved)
`;

function descriptorAlias(descriptor: number): string | null {
  return process.platform !== 'darwin' && fs.existsSync('/proc/self/fd')
    ? `/proc/self/fd/${descriptor}`
    : null;
}

function descriptorBroker(
  descriptor: number,
  operation: 'mkdir' | 'create' | 'read',
  name: string,
  contents?: Buffer,
): Readonly<{ dev: string; ino: string; contents?: Buffer }> {
  const stdout = execFileSync('/usr/bin/python3', ['-c', DESCRIPTOR_BROKER, operation, name], {
    encoding: 'utf8',
    env: contents === undefined
      ? process.env
      : { ...process.env, ZIGRIX_BROKER_CONTENT: contents.toString('base64') },
    stdio: ['ignore', 'pipe', 'pipe', descriptor],
  }).trim();
  const parsed = JSON.parse(stdout) as { dev: string; ino: string; contents?: string };
  if (!/^[0-9]+$/.test(parsed.dev) || !/^[0-9]+$/.test(parsed.ino)) {
    throw new WorktreeManagerError('path_ambiguous', 'descriptor broker returned an invalid identity');
  }
  return {
    dev: parsed.dev,
    ino: parsed.ino,
    ...(parsed.contents === undefined ? {} : { contents: Buffer.from(parsed.contents, 'base64') }),
  };
}

function ensureDirectoryAnchored(target: string, anchor: DirectoryIdentity): void {
  const resolved = path.resolve(target);
  const relativePath = path.relative(anchor.realPath, resolved);
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    throw new WorktreeManagerError('path_ambiguous', `directory ${resolved} escapes its verified anchor`);
  }
  const relative = relativePath.split(path.sep).filter(Boolean);
  let descriptor = fs.openSync(
    anchor.realPath,
    fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
  );
  const anchorStat = fs.fstatSync(descriptor, { bigint: true });
  if (anchorStat.dev.toString() !== anchor.dev || anchorStat.ino.toString() !== anchor.ino) {
    fs.closeSync(descriptor);
    throw new WorktreeManagerError('preflight_stale', 'worktree root anchor identity changed before creation');
  }
  let current = anchor.realPath;
  try {
    for (const component of relative) {
      const alias = descriptorAlias(descriptor);
      const childPath = path.join(current, component);
      let childDescriptor: number;
      if (alias === null) {
        const expected = descriptorBroker(descriptor, 'mkdir', component);
        childDescriptor = fs.openSync(
          childPath,
          fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
        );
        const actual = fs.fstatSync(childDescriptor, { bigint: true });
        if (actual.dev.toString() !== expected.dev || actual.ino.toString() !== expected.ino) {
          fs.closeSync(childDescriptor);
          throw new WorktreeManagerError('preflight_stale', `anchored directory component changed: ${component}`);
        }
      } else {
        const child = path.join(alias, component);
        try {
          fs.mkdirSync(child);
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
        }
        childDescriptor = fs.openSync(
          child,
          fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
        );
      }
      if (!fs.fstatSync(childDescriptor).isDirectory()) {
        fs.closeSync(childDescriptor);
        throw new WorktreeManagerError('path_ambiguous', `anchored directory component is not a directory: ${component}`);
      }
      fs.closeSync(descriptor);
      descriptor = childDescriptor;
      current = childPath;
    }
  } finally {
    fs.closeSync(descriptor);
  }
}

export class DefaultWorktreeManager implements WorktreeManager {
  readonly #root: string;
  readonly #baseDir: string;
  readonly #repositoryEffectLockRoot: string;
  readonly #baseDirIdentity: DirectoryIdentity;
  readonly #repositoryEffectLockRootIdentity: DirectoryIdentity;
  readonly #compositionIdentity: WorktreeManagerCompositionIdentity;
  readonly #authorityToken: object;
  readonly #now: () => Date;
  readonly #issuedPreflights = new WeakMap<object, string>();
  readonly #futureRootFence: DirectoryFence;
  #rootFence: DirectoryFence | null;

  constructor(private readonly options: WorktreeManagerOptions) {
    if (!path.isAbsolute(options.worktreeRoot)) {
      throw new WorktreeManagerError('invalid_request', 'worktreeRoot must be an absolute path');
    }
    if (
      options.authority === null || typeof options.authority !== 'object' ||
      [
        'getCompositionIdentity',
        'commitPreparing',
        'verifyPreparing',
        'publishObserved',
        'verifyCleanupPending',
        'claimCleanupEffect',
        'verifyCleanupEffect',
        'completeCleanup',
      ].some((method) => typeof options.authority[method as keyof WorktreeOperationAuthority] !== 'function')
    ) {
      throw new WorktreeManagerError('invalid_request', 'a complete injected WorktreeOperationAuthority is required');
    }
    if (typeof options.runner !== 'function') {
      throw new WorktreeManagerError('authority_rejected', 'a bound worktree Git effect adapter is required');
    }
    const authorityIdentity = options.authority.getCompositionIdentity();
    if (
      authorityIdentity.kind !== 'mutation-coordinator'
      || typeof authorityIdentity.authorityId !== 'string'
      || authorityIdentity.authorityId.length === 0
    ) {
      throw new WorktreeManagerError('authority_rejected', 'a genuine composed MutationCoordinator worktree authority is required');
    }
    this.#root = canonicalPlatformPath(options.worktreeRoot);
    this.#futureRootFence = nearestExistingFence(this.#root, 'worktree root');
    this.#rootFence = fs.existsSync(this.#root) ? directoryFence(this.#root, 'worktree root') : null;
    this.#now = options.now ?? (() => new Date());
    this.#authorityToken = authorityIdentity.authorityToken;
    this.#baseDir = fs.realpathSync.native(authorityIdentity.baseDir);
    if (!containedPath(this.#baseDir, this.#root)) {
      throw new WorktreeManagerError('invalid_request', 'worktreeRoot must be contained by the authority baseDir');
    }
    this.#baseDirIdentity = directoryIdentity(this.#baseDir, 'worktree authority baseDir');
    this.#repositoryEffectLockRoot = path.join(this.#baseDir, 'repository-effect-locks');
    if (!fs.existsSync(this.#repositoryEffectLockRoot)) {
      ensureDirectoryAnchored(this.#repositoryEffectLockRoot, this.#baseDirIdentity);
    }
    this.#repositoryEffectLockRootIdentity = directoryIdentity(
      this.#repositoryEffectLockRoot,
      'repository effect lock root',
    );
    this.#compositionIdentity = Object.freeze({
      kind: 'worktree-manager',
      authorityId: authorityIdentity.authorityId,
      baseDir: this.#baseDir,
      worktreeRoot: this.#root,
      repositoryEffectLockRoot: this.#repositoryEffectLockRoot,
    });
  }
  getCompositionIdentity(): WorktreeManagerCompositionIdentity {
    const identity = this.#compositionIdentity;
    const currentAuthority = this.options.authority.getCompositionIdentity();
    if (
      currentAuthority.kind !== 'mutation-coordinator'
      || currentAuthority.authorityId !== identity.authorityId
      || currentAuthority.authorityToken !== this.#authorityToken
      || fs.realpathSync.native(currentAuthority.baseDir) !== identity.baseDir
    ) {
      throw new WorktreeManagerError('authority_rejected', 'worktree manager composition authority changed');
    }
    this.#assertStorageRoots();
    if (fs.existsSync(this.#root) && this.#rootFence === null) {
      this.#rootFence = directoryFence(this.#root, 'worktree root');
    }
    if (this.#rootFence !== null) assertFence(this.#rootFence, 'worktree root');
    return identity;
  }

  #assertStorageRoots(): void {
    const baseDirIdentity = directoryIdentity(this.#baseDir, 'worktree authority baseDir');
    const lockRootIdentity = directoryIdentity(this.#repositoryEffectLockRoot, 'repository effect lock root');
    if (
      !sameDirectoryIdentity(baseDirIdentity, this.#baseDirIdentity)
      || !sameDirectoryIdentity(lockRootIdentity, this.#repositoryEffectLockRootIdentity)
    ) {
      throw new WorktreeManagerError('authority_rejected', 'worktree manager durable storage root was replaced');
    }
  }


  #run(
    cwd: string,
    argv: readonly string[],
    acceptedExitCodes: readonly number[] = [0],
    verifyEffectAuthority: () => void = () => undefined,
    effectTarget?: PhysicalDirectoryIdentity,
  ): GitResult {
    const composition = this.getCompositionIdentity();
    const cwdIdentity = directoryIdentity(cwd, 'Git execution directory');
    const cwdFence = directoryFence(cwdIdentity.realPath, 'Git execution directory');
    const cwdDescriptor = fs.openSync(
      cwdIdentity.realPath,
      fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
    );
    let effectTargetDescriptor: number | null = null;
    try {
      if (effectTarget !== undefined) {
        effectTargetDescriptor = fs.openSync(
          effectTarget.realPath,
          fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
        );
      }
    } catch (error) {
      fs.closeSync(cwdDescriptor);
      throw error;
    }
    try {
      const descriptorStat = fs.fstatSync(cwdDescriptor, { bigint: true });
      if (
        descriptorStat.dev.toString() !== cwdIdentity.dev
        || descriptorStat.ino.toString() !== cwdIdentity.ino
      ) {
        throw new WorktreeManagerError('preflight_stale', 'Git execution directory changed before runner invocation');
      }
      let authorityAssertions = 0;
      const assertEffectOwned = (): void => {
        const liveDescriptorStat = fs.fstatSync(cwdDescriptor, { bigint: true });
        if (
          liveDescriptorStat.dev.toString() !== cwdIdentity.dev
          || liveDescriptorStat.ino.toString() !== cwdIdentity.ino
        ) {
          throw new WorktreeManagerError(
            'preflight_stale',
            'Git execution descriptor changed before the physical effect',
          );
        }
        if (effectTarget !== undefined && effectTargetDescriptor !== null) {
          const targetStat = fs.fstatSync(effectTargetDescriptor, { bigint: true });
          if (
            targetStat.dev.toString() !== effectTarget.dev
            || targetStat.ino.toString() !== effectTarget.ino
          ) {
            throw new WorktreeManagerError(
              'preflight_stale',
              'Git effect target descriptor changed before the physical effect',
            );
          }
        }
        assertFence(cwdFence, 'Git execution directory');
        this.getCompositionIdentity();
        verifyEffectAuthority();
        authorityAssertions += 1;
      };
      let descriptorExecutionUsed = false;
      const execute = (): GitResult => {
        if (descriptorExecutionUsed) {
          throw new WorktreeManagerError(
            'authority_rejected',
            'Git descriptor execution capability is single-use',
          );
        }
        assertEffectOwned();
        descriptorExecutionUsed = true;
        return executeGitFromDescriptor(
          cwdDescriptor,
          argv,
          GIT_ENV,
          effectTarget === undefined || effectTargetDescriptor === null
            ? undefined
            : {
                descriptor: effectTargetDescriptor,
                path: effectTarget.realPath,
                dev: effectTarget.dev,
                ino: effectTarget.ino,
              },
        );
      };
      const invocation: GitInvocation = {
        argv: [...argv],
        env: GIT_ENV,
        cwdIdentity,
        authorityId: composition.authorityId,
        effectAuthority: Object.freeze({ assertOwned: assertEffectOwned }),
        execute,
      };
      let result: GitResult;
      try {
        result = this.options.runner(invocation);
      } catch (error) {
        throw new WorktreeManagerError('git_failed', `git ${argv[0] ?? ''} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (authorityAssertions < 1) {
        throw new WorktreeManagerError(
          'authority_rejected',
          'Git runner did not assert descriptor and effect authority immediately before execution',
        );
      }
      if (
        result === null || typeof result !== 'object' ||
        !Number.isInteger(result.exitCode) || typeof result.stdout !== 'string' || typeof result.stderr !== 'string'
      ) {
        throw new WorktreeManagerError('malformed_git_output', `git ${argv[0] ?? ''} returned a malformed runner result`);
      }
      assertFence(cwdFence, 'Git execution directory');
      this.getCompositionIdentity();
      if (!acceptedExitCodes.includes(result.exitCode)) {
        throw new WorktreeManagerError('git_failed', `git ${argv[0] ?? ''} exited ${result.exitCode}: ${result.stderr.trim()}`);
      }
      return result;
    } finally {
      if (effectTargetDescriptor !== null) fs.closeSync(effectTargetDescriptor);
      fs.closeSync(cwdDescriptor);
    }
  }

  #runRepositoryEffect(
    identity: RepositoryIdentity,
    cwd: string,
    argv: readonly string[],
    verifyAuthority: () => void,
  ): GitResult {
    return this.#withRepositoryEffectLock(identity, (assertLockOwned) => {
      assertLockOwned();
      verifyAuthority();
      const result = this.#run(cwd, argv, [0], () => {
        assertLockOwned();
        verifyAuthority();
      });
      assertLockOwned();
      verifyAuthority();
      return result;
    });
  }

  #identity(explicitPath: string): RepositoryIdentity {
    const repositoryPath = directoryIdentity(explicitPath, 'repository path').realPath;
    const probe = this.#run(repositoryPath, ['rev-parse', '--show-toplevel'], [0, 128]);
    if (probe.exitCode === 128) {
      const message = probe.stderr.trim();
      if (!/^fatal: not a git repository \(or any of the parent directories\): \.git$/.test(message)) {
        throw new WorktreeManagerError('git_failed', `git rev-parse exited 128: ${message}`);
      }
      throw new WorktreeManagerError('not_a_repository', `${explicitPath} is not a Git repository`);
    }
    const gitTopLevel = directoryIdentity(
      path.isAbsolute(strictLine(probe.stdout, 'Git top-level'))
        ? strictLine(probe.stdout, 'Git top-level')
        : path.resolve(repositoryPath, strictLine(probe.stdout, 'Git top-level')),
      'Git top-level',
    ).realPath;
    const commonOutput = strictLine(this.#run(gitTopLevel, ['rev-parse', '--git-common-dir']).stdout, 'Git common-dir');
    const commonIdentity = directoryIdentity(
      path.isAbsolute(commonOutput) ? commonOutput : path.resolve(gitTopLevel, commonOutput),
      'Git common-dir',
    );
    const gitCommonDir = commonIdentity.realPath;
    const baseSha = strictSha(this.#run(gitTopLevel, ['rev-parse', '--verify', 'HEAD^{commit}']).stdout, 'Git HEAD');
    const repositoryId = sha256(gitCommonDir);
    const canonical = this.options.readRepositoryRecord?.(repositoryId) ?? null;
    const commonDescriptor = fs.openSync(
      gitCommonDir,
      fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
    );
    const commonStat = fs.fstatSync(commonDescriptor, { bigint: true });
    if (commonStat.dev.toString() !== commonIdentity.dev || commonStat.ino.toString() !== commonIdentity.ino) {
      fs.closeSync(commonDescriptor);
      throw new WorktreeManagerError('repository_conflict', 'Git common-dir changed before repository anchor access');
    }
    const readAnchor = (): {
      record: Record<string, unknown>;
      dev: string;
      ino: string;
    } => {
      const alias = descriptorAlias(commonDescriptor);
      if (alias === null) {
        const result = descriptorBroker(commonDescriptor, 'read', REPOSITORY_INSTANCE_FILE);
        if (result.contents === undefined) throw new Error('descriptor broker omitted repository anchor contents');
        return {
          record: JSON.parse(result.contents.toString('utf8')) as Record<string, unknown>,
          dev: result.dev,
          ino: result.ino,
        };
      }
      const descriptor = fs.openSync(
        path.join(alias, REPOSITORY_INSTANCE_FILE),
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
      );
      try {
        const stat = fs.fstatSync(descriptor, { bigint: true });
        return {
          record: JSON.parse(fs.readFileSync(descriptor, 'utf8')) as Record<string, unknown>,
          dev: stat.dev.toString(),
          ino: stat.ino.toString(),
        };
      } finally {
        fs.closeSync(descriptor);
      }
    };
    let observed: ReturnType<typeof readAnchor>;
    try {
      if (canonical !== null) {
        observed = readAnchor();
      } else {
        try {
          observed = readAnchor();
        } catch {
          const repositoryInstanceId = sha256(
            `zigrix-repository-instance-v2\0${repositoryId}\0${commonIdentity.dev}\0${commonIdentity.ino}`,
          );
          const contents = Buffer.from(`${JSON.stringify({
            schemaVersion: 1,
            kind: 'zigrix_repository_instance',
            repositoryId,
            repositoryInstanceId,
          }, null, 2)}\n`, 'utf8');
          const alias = descriptorAlias(commonDescriptor);
          if (alias === null) {
            descriptorBroker(commonDescriptor, 'create', REPOSITORY_INSTANCE_FILE, contents);
          } else {
            const descriptor = fs.openSync(
              path.join(alias, REPOSITORY_INSTANCE_FILE),
              fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
              0o600,
            );
            try {
              fs.writeFileSync(descriptor, contents);
              fs.fsyncSync(descriptor);
            } finally {
              fs.closeSync(descriptor);
            }
            fs.fsyncSync(commonDescriptor);
          }
          observed = readAnchor();
        }
      }
    } catch (error) {
      throw new WorktreeManagerError(
        'repository_conflict',
        `repository-instance anchor is missing, unreadable, or conflicted: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      fs.closeSync(commonDescriptor);
    }
    const record = observed.record;
    if (
      record.kind !== 'zigrix_repository_instance'
      || record.schemaVersion !== 1
      || record.repositoryId !== repositoryId
      || typeof record.repositoryInstanceId !== 'string'
      || !HASH_PATTERN.test(record.repositoryInstanceId)
      || record.repositoryInstanceId !== sha256(
        `zigrix-repository-instance-v2\0${repositoryId}\0${commonIdentity.dev}\0${commonIdentity.ino}`,
      )
      || Object.keys(record).sort().join('\0') !==
        ['kind', 'repositoryId', 'repositoryInstanceId', 'schemaVersion'].sort().join('\0')
      || (canonical !== null && (
        record.repositoryInstanceId !== canonical.repositoryInstanceId
        || observed.dev !== canonical.repositoryAnchorDev
        || observed.ino !== canonical.repositoryAnchorIno
      ))
    ) {
      throw new WorktreeManagerError('repository_conflict', 'repository-instance anchor does not match canonical ownership');
    }
    return {
      repositoryId,
      gitTopLevel,
      gitCommonDir,
      repositoryInstanceId: record.repositoryInstanceId,
      repositoryAnchorDev: observed.dev,
      repositoryAnchorIno: observed.ino,
      baseSha,
    };
  }

  #assertRepositoryFence(repository: PreparedRepository | PreparedCheckout): void {
    assertFence(this.#futureRootFence, 'worktree root ancestor');
    if (this.#rootFence !== null) assertFence(this.#rootFence, 'worktree root');
    assertFence(repository.repositoryFence, 'repository top-level');
    assertFence(repository.commonDirFence, 'Git common-dir');
  }

  #ensureRoot(): void {
    assertFence(this.#futureRootFence, 'worktree root ancestor');
    if (!fs.existsSync(this.#root)) ensureDirectoryAnchored(this.#root, this.#futureRootFence.at(-1)!);
    this.#rootFence = directoryFence(this.#root, 'worktree root');
    assertFence(this.#futureRootFence, 'worktree root ancestor');
    assertFence(this.#rootFence, 'worktree root');
  }
  #assertRepositoryBinding(repository: PreparedRepository): void {
    const canonical = this.options.readRepositoryRecord?.(repository.identity.repositoryId) ?? null;
    const binding = canonical?.bindings.find(
      (candidate) =>
        candidate.goalId === repository.ownership.goalId
        && candidate.taskId === repository.ownership.taskId
        && candidate.baseSha === repository.ownership.baseSha,
    );
    if (
      canonical === null
      || canonical.repositoryId !== repository.ownership.repositoryId
      || canonical.gitTopLevel !== repository.identity.gitTopLevel
      || canonical.gitCommonDir !== repository.identity.gitCommonDir
      || canonical.repositoryInstanceId !== repository.identity.repositoryInstanceId
      || canonical.repositoryAnchorDev !== repository.identity.repositoryAnchorDev
      || canonical.repositoryAnchorIno !== repository.identity.repositoryAnchorIno
      || binding === undefined
    ) {
      throw new WorktreeManagerError(
        'authority_rejected',
        'canonical repository is not bound to the exact repository/Goal/task/base tuple',
      );
    }
  }
  #withRepositoryEffectLock<T>(
    identity: RepositoryIdentity,
    action: (assertOwned: () => void) => T,
  ): T {
    this.#assertStorageRoots();
    let assertOwned: (() => void) | null = null;
    return withFencedFileLock(
      resolveRepositoryEffectLockPath(this.#baseDir, identity.repositoryId),
      {
        now: this.#now,
        recoverySafe: () => true,
        onAcquired: (assertLockOwned) => {
          assertOwned = assertLockOwned;
        },
        busyError: (message) => new WorktreeManagerError('authority_rejected', message),
        unsafeRecoveryError: (message) => new WorktreeManagerError('authority_rejected', message),
      },
      () => {
        if (assertOwned === null) {
          throw new WorktreeManagerError('authority_rejected', 'repository effect lock was not acquired');
        }
        const result = action(assertOwned);
        this.#assertStorageRoots();
        return result;
      },
    );
  }


  #registrations(identity: RepositoryIdentity): Registration[] {
    return parseWorktreeList(this.#run(identity.gitTopLevel, ['worktree', 'list', '--porcelain']).stdout)
      .map((registration) => {
        const result = this.#run(
          identity.gitTopLevel,
          ['-C', registration.path, 'rev-parse', '--git-dir'],
          [0, 128],
        );
        if (result.exitCode !== 0) {
          // A missing checkout does not remove its Git registration. Resolve
          // its stable identity from the surviving administrative backlink.
          const adminRoot = path.join(identity.gitCommonDir, 'worktrees');
          const adminFence = directoryFence(adminRoot, 'Git worktree administration');
          const matches = fs.readdirSync(adminRoot).flatMap((name) => {
            if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
              throw new WorktreeManagerError('malformed_git_output', 'Git worktree administrative identity is malformed');
            }
            const gitDir = path.join(adminRoot, name);
            const gitAdminIdentity = directoryIdentity(gitDir, 'worktree Git administrative directory');
            const descriptor = fs.openSync(
              gitDir,
              fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
            );
            try {
              const stat = fs.fstatSync(descriptor, { bigint: true });
              if (stat.dev.toString() !== gitAdminIdentity.dev || stat.ino.toString() !== gitAdminIdentity.ino) {
                throw new WorktreeManagerError('preflight_stale', 'Git administrative directory changed before backlink read');
              }
              const backlink = descriptorBroker(descriptor, 'read', 'gitdir').contents;
              if (backlink === undefined) {
                throw new WorktreeManagerError('malformed_git_output', 'Git administrative backlink is missing');
              }
              assertFence(adminFence, 'Git worktree administration');
              if (!sameDirectoryIdentity(directoryIdentity(gitDir, 'worktree Git administrative directory'), gitAdminIdentity)) {
                throw new WorktreeManagerError('preflight_stale', 'Git administrative directory changed during backlink read');
              }
              return strictLine(backlink.toString('utf8'), 'Git administrative backlink') === path.join(registration.path, '.git')
                ? [{ ...registration, gitWorktreeId: `worktrees/${name}`, gitAdminIdentity }]
                : [];
            } finally {
              fs.closeSync(descriptor);
            }
          });
          if (matches.length !== 1) {
            throw new WorktreeManagerError('malformed_git_output', 'listed worktree lacks an exact administrative backlink');
          }
          return matches[0]!;
        }
        const output = strictLine(result.stdout, 'worktree Git administrative directory');
        const gitDir = path.resolve(registration.path, output);
        const relative = path.relative(identity.gitCommonDir, gitDir).split(path.sep).join('/');
        const linkedWorktree = /^worktrees\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(relative);
        return {
          ...registration,
          gitWorktreeId: linkedWorktree ? relative : null,
          gitAdminIdentity: linkedWorktree
            ? directoryIdentity(gitDir, 'worktree Git administrative directory')
            : null,
        };
      });
  }

  #matchingRegistration(
    repository: Pick<PreparedRepository, 'identity' | 'worktreePath' | 'branchName'>,
    expectedIdentity: DirectoryIdentity,
    expectedHead?: string,
  ): Registration | null {
    const matches = this.#registrations(repository.identity).filter((registration) => {
      if (path.resolve(registration.path) !== repository.worktreePath) return false;
      try {
        return sameDirectoryIdentity(directoryIdentity(registration.path, 'registered worktree'), expectedIdentity);
      } catch {
        return false;
      }
    });
    if (matches.length !== 1) return null;
    const match = matches[0]!;
    if (match.branch !== `refs/heads/${repository.branchName}`) return null;
    if (expectedHead !== undefined && match.head !== expectedHead) return null;
    return match;
  }

  #branchHead(identity: RepositoryIdentity, branchName: string): string | null {
    const ref = `refs/heads/${branchName}`;
    this.#validateRetainedRef(ref);
    const result = this.#run(
      identity.gitTopLevel,
      ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
      [0, 1],
    );
    if (result.exitCode === 1) {
      if (result.stdout !== '') {
        throw new WorktreeManagerError('malformed_git_output', 'negative branch probe produced output');
      }
      return null;
    }
    return strictSha(result.stdout, 'task branch');
  }

  #state(repository: Pick<PreparedRepository, 'identity' | 'worktreePath' | 'branchName'>): ObservedState {
    if (!fs.existsSync(repository.worktreePath)) {
      return {
        registered: false,
        head: null,
        clean: false,
        unmerged: false,
        gitWorktreeId: null,
        pathIdentity: null,
        gitAdminIdentity: null,
      };
    }
    const pathIdentity = directoryIdentity(repository.worktreePath, 'worktree path');
    const head = strictSha(
      this.#run(repository.identity.gitTopLevel, ['-C', repository.worktreePath, 'rev-parse', '--verify', 'HEAD^{commit}']).stdout,
      'worktree HEAD',
    );
    const registration = this.#matchingRegistration(repository, pathIdentity, head);
    const status = this.#run(
      repository.identity.gitTopLevel,
      ['-C', repository.worktreePath, 'status', '--porcelain=v1', '-z', '--untracked-files=normal'],
    ).stdout;
    const unmerged = this.#run(
      repository.identity.gitTopLevel,
      ['-C', repository.worktreePath, 'diff', '--name-only', '--diff-filter=U', '-z'],
    ).stdout.length !== 0;
    return {
      registered: registration !== null,
      head,
      clean: status.length === 0 && !unmerged,
      unmerged,
      gitWorktreeId: registration?.gitWorktreeId ?? null,
      gitAdminIdentity: registration?.gitAdminIdentity ?? null,
      pathIdentity,
    };
  }

  #assertAuthorityState(
    state: CanonicalWorktreeState,
    worktreeId: string,
    expectedRecord?: WorktreeRecord,
  ): CanonicalWorktreeState {
    if (
      state === null || typeof state !== 'object' ||
      !HASH_PATTERN.test(state.canonicalHash) ||
      state.record.worktreeId !== worktreeId ||
      canonicalHash(state.record) !== state.canonicalHash ||
      (expectedRecord !== undefined && !sameCanonicalValue(state.record, expectedRecord))
    ) {
      throw new WorktreeManagerError('authority_rejected', 'operation authority returned a mismatched canonical worktree state');
    }
    return state;
  }

  #blocked(record: WorktreeRecord, code: CleanupBlockCode, detail: string): WorktreeRecord {
    const now = this.#now().toISOString();
    return buildWorktreeRecord({
      ...record,
      lifecycle: 'cleanup_blocked',
      registeredWithGit: code === 'worktree_missing' || code === 'worktree_not_registered' ? false : record.registeredWithGit,
      clean: code === 'dirty_worktree' || code === 'unmerged_changes' ? false : record.clean,
      hasUnmergedChanges: code === 'unmerged_changes' ? true : record.hasUnmergedChanges,
      durableRef: record.durableRef,
      cleanupBlock: { code, detail, blockedAt: now },
      updatedAt: now,
    });
  }

  preflight(requests: readonly RepositoryRequest[]): PreparedRepositorySet {
    this.getCompositionIdentity();
    if (!Array.isArray(requests) || requests.length === 0) {
      throw new WorktreeManagerError('invalid_request', 'at least one explicit repository request is required');
    }
    assertFence(this.#futureRootFence, 'worktree root ancestor');
    if (this.#rootFence !== null) assertFence(this.#rootFence, 'worktree root');
    const preparedAt = this.#now().toISOString();
    const aliases = new Map<string, PreparedRepository | PreparedCheckout>();
    const skippedNonGitPaths: string[] = [];
    let setGoalId: string | undefined;
    let setTaskId: string | undefined;

    for (const request of requests) {
      assertRequest(request);
      if (setGoalId !== undefined && (request.goalId !== setGoalId || request.taskId !== setTaskId)) {
        throw new WorktreeManagerError('repository_conflict', 'one repository set cannot mix Goal or Task ownership');
      }
      setGoalId = request.goalId;
      setTaskId = request.taskId;
      let identity: RepositoryIdentity;
      try {
        identity = this.#identity(request.path);
      } catch (error) {
        if (!request.isolationRequired && error instanceof WorktreeManagerError && error.code === 'not_a_repository') {
          skippedNonGitPaths.push(directoryIdentity(request.path, 'non-Git path').realPath);
          continue;
        }
        throw error;
      }
      if (identity.baseSha !== request.baseSha) {
        throw new WorktreeManagerError('base_sha_mismatch', `requested base ${request.baseSha} does not equal repository HEAD ${identity.baseSha}`);
      }
      const ownership: WorktreeOwnership = {
        goalId: request.goalId,
        taskId: request.taskId,
        repositoryId: identity.repositoryId,
        baseSha: identity.baseSha,
      };
      const alias = aliases.get(identity.repositoryId);
      if (alias !== undefined) {
        if (!sameOwnership(alias.ownership, ownership) || alias.identity.gitCommonDir !== identity.gitCommonDir || alias.identity.gitTopLevel !== identity.gitTopLevel) {
          throw new WorktreeManagerError('repository_conflict', 'repository aliases disagree on canonical identity, ownership, or base SHA');
        }
        continue;
      }
      const derived = deriveWorktree(ownership, this.#root);
      const currentRepositoryRecord = this.options.readRepositoryRecord?.(identity.repositoryId) ?? null;
      const checkout = request.isolationRequired ? undefined : directoryIdentity(identity.gitTopLevel, 'original checkout');
      const repositoryRecord = buildRepositoryRecord(identity, {
        goalId: request.goalId,
        taskId: request.taskId,
        baseSha: identity.baseSha,
        registeredAt: currentRepositoryRecord?.bindings.find(
          (binding) => binding.goalId === request.goalId && binding.taskId === request.taskId,
        )?.registeredAt ?? preparedAt,
        ...(checkout === undefined ? {} : { checkout }),
      }, preparedAt, currentRepositoryRecord);
      const currentWorktreeRecord = checkout === undefined ? this.options.readWorktreeRecord?.(derived.worktreeId) ?? null : null;
      if (currentWorktreeRecord !== null && (
        !sameOwnership(currentWorktreeRecord.ownership, ownership) ||
        currentWorktreeRecord.worktreeId !== derived.worktreeId ||
        currentWorktreeRecord.worktreePath !== derived.worktreePath ||
        currentWorktreeRecord.branchName !== derived.branchName ||
        currentWorktreeRecord.headSha !== ownership.baseSha
      )) {
        throw new WorktreeManagerError('worktree_collision', 'deterministic worktree identity conflicts with canonical ownership');
      }
      const resume = currentWorktreeRecord?.lifecycle === 'ready';
      const recovery = currentWorktreeRecord?.lifecycle === 'preparing';
      if (currentWorktreeRecord !== null && !resume && !recovery) {
        throw new WorktreeManagerError('preflight_stale', `canonical ${currentWorktreeRecord.lifecycle} worktree requires lifecycle recovery`);
      }
      const common = {
        request: { ...request, path: directoryIdentity(request.path, 'repository path').realPath },
        identity, ownership, repositoryRecord, currentRepositoryRecord,
        repositoryFence: directoryFence(identity.gitTopLevel, 'repository top-level'),
        commonDirFence: directoryFence(identity.gitCommonDir, 'Git common-dir'),
      };
      const prepared: PreparedRepository | PreparedCheckout = checkout === undefined
        ? { ...common, ...derived, currentWorktreeRecord, resume, recovery,
          worktreeIdentity: fs.existsSync(derived.worktreePath) ? directoryIdentity(derived.worktreePath, 'worktree path') : null }
        : { ...common, checkout, worktreeId: null, worktreePath: null, branchName: null, currentWorktreeRecord: null,
          resume: false, recovery: false, worktreeIdentity: null };
      if (prepared.checkout !== undefined) {
        this.#assertCheckoutAdmission(prepared);
      } else if (resume) {
        if (
          !currentWorktreeRecord!.registeredWithGit ||
          currentWorktreeRecord!.hasUnmergedChanges || currentWorktreeRecord!.cleanupAuthorizedBy !== null ||
          currentWorktreeRecord!.cleanupBlock !== null || prepared.worktreeIdentity === null
        ) {
          throw new WorktreeManagerError('preflight_stale', 'canonical ready worktree is not explicitly resumable');
        }
        const state = this.#state(prepared);
        if (!state.registered || state.head !== currentWorktreeRecord!.headSha || state.unmerged ||
          state.pathIdentity === null || !sameDirectoryIdentity(state.pathIdentity, prepared.worktreeIdentity)) {
          throw new WorktreeManagerError('preflight_stale', 'ready worktree does not match live clean Git state');
        }
      } else if (!recovery) {
        if (fs.existsSync(derived.worktreePath) || this.#branchHead(identity, derived.branchName) !== null) {
          throw new WorktreeManagerError('worktree_collision', 'deterministic worktree path or task branch exists without ownership');
        }
      }
      aliases.set(identity.repositoryId, prepared);
    }

    const repositories = [...aliases.values()].sort((left, right) => left.identity.repositoryId.localeCompare(right.identity.repositoryId, 'en'));
    if (repositories.length === 0 && skippedNonGitPaths.length === 0) {
      throw new WorktreeManagerError('invalid_request', 'repository set resolved to no inputs');
    }
    const result: PreparedRepositorySet = {
      goalId: setGoalId!,
      taskId: setTaskId!,
      preparedAt,
      repositories,
      skippedNonGitPaths,
      repositoryWrites: repositories.map((repository) => buildRepositoryChildWrite(
        repository.repositoryRecord,
        repository.currentRepositoryRecord,
        repository.ownership.goalId,
      )),
    };
    this.#issuedPreflights.set(result, sha256(JSON.stringify(result)));
    return result;
  }

  #assertCheckoutAdmission(repository: PreparedCheckout): void {
    const checkout = repository.checkout!;
    if (!sameDirectoryIdentity(directoryIdentity(checkout.realPath, 'original checkout'), checkout)) {
      throw new WorktreeManagerError('preflight_stale', 'original checkout identity changed');
    }
    const binding = repository.currentRepositoryRecord?.bindings.find(candidate =>
      candidate.goalId === repository.ownership.goalId && candidate.taskId === repository.ownership.taskId);
    for (const owner of repository.currentRepositoryRecord?.bindings ?? []) {
      if (!owner.checkout || owner.goalId === repository.ownership.goalId && owner.taskId === repository.ownership.taskId) continue;
      const member = this.options.readGoalRecord?.(owner.goalId)?.taskMemberships.find(candidate => candidate.taskId === owner.taskId);
      if (!member || !['completed', 'cancelled'].includes(member.lifecycle)) {
        throw new WorktreeManagerError('repository_conflict', 'original checkout has foreign task ownership');
      }
    }
    const unmerged = this.#run(checkout.realPath, ['ls-files', '--unmerged', '-z']).stdout;
    const dirty = this.#run(checkout.realPath, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).stdout;
    if (unmerged || dirty && !binding?.checkout) {
      throw new WorktreeManagerError('preflight_stale', 'original checkout has unmerged or unowned dirty work');
    }
  }

  #freshnessPass(preflight: PreparedRepositorySet): void {
    for (const repository of preflight.repositories) {
      this.#assertRepositoryFence(repository);
      const identity = this.#identity(repository.request.path);
      if (!sameCanonicalValue(identity, repository.identity) || identity.baseSha !== repository.ownership.baseSha) {
        throw new WorktreeManagerError('preflight_stale', 'repository identity or base changed after preflight');
      }
      if (repository.checkout !== undefined) {
        const current = this.options.readRepositoryRecord?.(repository.identity.repositoryId) ?? null;
        if (!sameCanonicalValue(current, repository.currentRepositoryRecord)) throw new WorktreeManagerError('preflight_stale', 'checkout ownership CAS changed');
        this.#assertCheckoutAdmission(repository);
        continue;
      }
      const canonical = this.options.readWorktreeRecord?.(repository.worktreeId) ?? null;
      if (!sameCanonicalValue(canonical, repository.currentWorktreeRecord)) {
        throw new WorktreeManagerError('preflight_stale', 'canonical worktree CAS changed after preflight');
      }
      if (repository.resume) {
        const state = this.#state(repository);
        if (!state.registered || state.unmerged || state.head !== repository.ownership.baseSha ||
          state.pathIdentity === null || repository.worktreeIdentity === null ||
          !sameDirectoryIdentity(state.pathIdentity, repository.worktreeIdentity)) {
          throw new WorktreeManagerError('preflight_stale', 'resumed worktree changed after preflight');
        }
      } else if (!repository.recovery) {
        if (fs.existsSync(repository.worktreePath) || this.#branchHead(repository.identity, repository.branchName) !== null) {
          throw new WorktreeManagerError('preflight_stale', 'worktree path or branch appeared after preflight');
        }
      }
    }
  }

  #postIntentGitFreshness(preflight: PreparedRepositorySet): void {
    for (const repository of preflight.repositories) {
      this.#assertRepositoryFence(repository);
      const identity = this.#identity(repository.request.path);
      if (!sameCanonicalValue(identity, repository.identity) || identity.baseSha !== repository.ownership.baseSha) {
        throw new WorktreeManagerError('preflight_stale', 'repository changed after canonical intent commit');
      }
      if (repository.checkout !== undefined) {
        this.#assertCheckoutAdmission(repository);
        continue;
      }
      if (repository.recovery) this.#assertRepositoryBinding(repository);
      if (repository.resume) continue;
      const state = this.#state(repository);
      const branchHead = this.#branchHead(repository.identity, repository.branchName);
      if (repository.recovery) {
        if (state.pathIdentity !== null && (!state.registered || state.head !== repository.ownership.baseSha)) {
          throw new WorktreeManagerError('worktree_collision', 'preparing worktree physical state is not exactly owned');
        }
        if (branchHead !== null && branchHead !== repository.ownership.baseSha) {
          throw new WorktreeManagerError('worktree_collision', 'preparing task branch moved from the immutable base');
        }
      } else if (state.pathIdentity !== null || branchHead !== null) {
        throw new WorktreeManagerError('preflight_stale', 'physical worktree state appeared after canonical intent commit');
      }
    }
  }

  #publish(
    operationId: string,
    expectedHash: string,
    observed: WorktreeRecord,
    assertBoundary: () => void = () => undefined,
  ): CanonicalWorktreeState {
    assertFence(this.#futureRootFence, 'worktree root ancestor');
    if (this.#rootFence !== null) assertFence(this.#rootFence, 'worktree root');
    assertBoundary();
    const published = this.#assertAuthorityState(this.options.authority.publishObserved({
      operationId,
      expectedCanonicalHash: expectedHash,
      observed,
    }), observed.worktreeId, observed);
    assertFence(this.#futureRootFence, 'worktree root ancestor');
    if (this.#rootFence !== null) assertFence(this.#rootFence, 'worktree root');
    assertBoundary();
    return published;
  }

  #compensate(
    operationId: string,
    owned: readonly { repository: PreparedRepository; state: CanonicalWorktreeState }[],
  ): { blocked: WorktreeRecord[]; errors: string[] } {
    const blocked: WorktreeRecord[] = [];
    const errors: string[] = [];
    for (const child of [...owned].reverse()) {
      try {
        const verified = this.#assertAuthorityState(this.options.authority.verifyPreparing({
          operationId,
          expectedCanonicalHash: child.state.canonicalHash,
          worktreeId: child.repository.worktreeId,
        }), child.repository.worktreeId);
        if (
          verified.record.lifecycle !== 'preparing'
          || !sameOwnership(verified.record.ownership, child.repository.ownership)
        ) {
          continue;
        }
        let state: ObservedState;
        try {
          this.#assertRepositoryFence(child.repository);
          state = this.#state(child.repository);
        } catch (error) {
          const observed = this.#blocked(
            verified.record,
            'worktree_not_registered',
            error instanceof Error ? error.message : String(error),
          );
          blocked.push(this.#publish(
            operationId,
            verified.canonicalHash,
            observed,
            () => this.#assertRepositoryFence(child.repository),
          ).record);
          continue;
        }
        const branchHead = this.#branchHead(
          child.repository.identity,
          child.repository.branchName,
        );
        if (
          state.pathIdentity === null
          && !state.registered
          && (branchHead === null || branchHead === child.repository.ownership.baseSha)
        ) {
          continue;
        }
        let issue: { code: CleanupBlockCode; detail: string } | null = null;
        if (!state.registered) issue = { code: 'worktree_not_registered', detail: 'Git registration no longer exactly matches the operation-owned child' };
        else if (state.head !== child.repository.ownership.baseSha) issue = { code: 'head_not_at_base', detail: 'unexecuted child HEAD moved from immutable baseSha' };
        else if (state.unmerged) issue = { code: 'unmerged_changes', detail: 'unexecuted child has unmerged entries' };
        else if (!state.clean) issue = { code: 'dirty_worktree', detail: 'unexecuted child is dirty' };
        const branchRef = `refs/heads/${child.repository.branchName}`;
        const branchProof = issue === null
          ? this.#verifyDurableRef(child.repository.identity, branchRef, state.head!)
          : null;
        if (issue === null && (branchProof === null || branchProof.target !== child.repository.ownership.baseSha)) {
          issue = { code: 'head_not_durable', detail: 'operation-owned task branch is not exact and durable' };
        }
        if (issue !== null) {
          blocked.push(this.#publish(
            operationId,
            verified.canonicalHash,
            this.#blocked(verified.record, issue.code, issue.detail),
            () => this.#assertRepositoryFence(child.repository),
          ).record);
        }
      } catch (error) {
        errors.push(`${child.repository.worktreeId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { blocked, errors };
  }

  prepare(preflight: PreparedRepositorySet, operation: PrepareOperation): PreparedWorktreeResult {
    this.getCompositionIdentity();
    const issuedHash = this.#issuedPreflights.get(preflight as object);
    if (
      preflight === null || typeof preflight !== 'object' || !Array.isArray(preflight.repositories) ||
      issuedHash === undefined || issuedHash !== sha256(JSON.stringify(preflight)) ||
      preflight.repositories.some((repository) => repository.ownership.goalId !== preflight.goalId || repository.ownership.taskId !== preflight.taskId)
    ) {
      throw new WorktreeManagerError('preflight_stale', 'prepared repository set is malformed, stale, or not issued by this manager');
    }
    if (
      operation === null || typeof operation !== 'object' ||
      JSON.stringify(Object.keys(operation).sort()) !== JSON.stringify(['expectedCanonicalHashes', 'operationId']) ||
      operation.expectedCanonicalHashes === null || typeof operation.expectedCanonicalHashes !== 'object'
    ) {
      throw new WorktreeManagerError('invalid_request', 'prepare operation context is malformed');
    }
    const expectedWorktreeIds = preflight.repositories.map((repository) => repository.worktreeId ?? repository.identity.repositoryId).sort();
    if (JSON.stringify(Object.keys(operation.expectedCanonicalHashes).sort()) !== JSON.stringify(expectedWorktreeIds)) {
      throw new WorktreeManagerError('invalid_request', 'prepare operation canonical hashes do not exactly match the repository set');
    }
    assertOperationId(operation.operationId);
    for (const repository of preflight.repositories) {
      const identityKey = repository.worktreeId ?? repository.identity.repositoryId;
      if (!Object.prototype.hasOwnProperty.call(operation.expectedCanonicalHashes, identityKey)) {
        throw new WorktreeManagerError('invalid_request', `missing expected canonical hash for ${identityKey}`);
      }
      assertExpectedHash(operation.expectedCanonicalHashes[identityKey]!, 'expected canonical hash');
      const current = repository.checkout === undefined ? repository.currentWorktreeRecord : repository.currentRepositoryRecord;
      const expected = current === null ? null : canonicalHash(current);
      if (operation.expectedCanonicalHashes[identityKey] !== expected) {
        throw new WorktreeManagerError('preflight_stale', 'operation expected hash does not match the preflight canonical snapshot');
      }
    }
    this.#issuedPreflights.delete(preflight as object);
    this.#freshnessPass(preflight);
    if (preflight.repositories.some(repository => repository.checkout === undefined)) this.#ensureRoot();

    const owned: Array<{ repository: PreparedRepository; state: CanonicalWorktreeState }> = [];
    const ready: WorktreeRecord[] = [];
    try {
      for (const [index, repository] of preflight.repositories.entries()) {
        if (repository.checkout !== undefined) {
          if (!this.options.authority.commitCheckout) throw new WorktreeManagerError('authority_rejected', 'canonical checkout authority unavailable');
          this.options.authority.commitCheckout({ operationId: operation.operationId, taskId: preflight.taskId, repositoryWrite: preflight.repositoryWrites[index]! });
          continue;
        }
        if (repository.resume) {
          ready.push(repository.currentWorktreeRecord!);
          continue;
        }
        this.#assertRepositoryFence(repository);
        const expectedCanonicalHash = operation.expectedCanonicalHashes[repository.worktreeId]!;
        let state: CanonicalWorktreeState;
        if (repository.recovery) {
          state = this.#assertAuthorityState(this.options.authority.verifyPreparing({
            operationId: operation.operationId,
            expectedCanonicalHash,
            worktreeId: repository.worktreeId,
          }), repository.worktreeId, repository.currentWorktreeRecord!);
        } else {
          const intent = buildWorktreeRecord({
            worktreeId: repository.worktreeId,
            ownership: repository.ownership,
            worktreePath: repository.worktreePath,
            branchName: repository.branchName,
            headSha: repository.ownership.baseSha,
            lifecycle: 'preparing',
            registeredWithGit: false,
            clean: false,
            hasUnmergedChanges: false,
            createdAt: preflight.preparedAt,
            updatedAt: this.#now().toISOString(),
          });
          state = this.#assertAuthorityState(this.options.authority.commitPreparing({
            operationId: operation.operationId,
            expectedCanonicalHash,
            intent,
            repositoryWrite: preflight.repositoryWrites[index]!,
          }), repository.worktreeId);
          if (!sameCanonicalValue(
            stableWorktreeOperationRecord(state.record),
            stableWorktreeOperationRecord(intent),
          )) {
            throw new WorktreeManagerError('authority_rejected', 'resumed preparing operation identity differs from the issued preflight');
          }
        }
        this.#assertRepositoryFence(repository);
        if (state.record.lifecycle !== 'preparing') {
          throw new WorktreeManagerError('authority_rejected', 'authority did not retain preparing lifecycle ownership');
        }
        owned.push({ repository, state });
      }

      this.#postIntentGitFreshness(preflight);
      for (const child of owned) {
        const repository = child.repository;
        this.#assertRepositoryFence(repository);
        let state = this.#state(repository);
        if (state.pathIdentity === null) {
          const branchHead = this.#branchHead(repository.identity, repository.branchName);
          const argv = branchHead === null
            ? ['worktree', 'add', '-b', repository.branchName, repository.worktreePath, repository.ownership.baseSha]
            : ['worktree', 'add', repository.worktreePath, repository.branchName];
          this.#runRepositoryEffect(
            repository.identity,
            repository.identity.gitTopLevel,
            argv,
            () => this.#assertRepositoryFence(repository),
          );
          this.#assertRepositoryFence(repository);
          state = this.#state(repository);
        }
        if (!state.registered || state.head !== repository.ownership.baseSha || !state.clean || state.unmerged) {
          throw new WorktreeManagerError('git_failed', 'created worktree did not verify against immutable ownership');
        }
      }

      for (const child of owned) {
        const physical = this.#state(child.repository);
        if (
          !physical.registered
          || physical.gitWorktreeId === null
          || physical.head !== child.repository.ownership.baseSha
        ) {
          throw new WorktreeManagerError('git_failed', 'worktree administrative identity changed before ready publication');
        }
        const observed = buildWorktreeRecord({
          ...child.state.record,
          lifecycle: 'ready',
          registeredWithGit: true,
          clean: true,
          hasUnmergedChanges: false,
          gitWorktreeId: physical.gitWorktreeId,
          cleanupBlock: null,
          updatedAt: this.#now().toISOString(),
        });
        ready.push(this.#publish(
          operation.operationId,
          child.state.canonicalHash,
          observed,
          () => this.#assertRepositoryFence(child.repository),
        ).record);
      }
      return { status: 'ready', repositories: preflight, worktrees: ready, error: null };
    } catch (error) {
      const compensation = this.#compensate(operation.operationId, owned);
      const primary = error instanceof Error ? error.message : String(error);
      const retained = owned
        .map((child) => this.options.readWorktreeRecord?.(child.repository.worktreeId) ?? child.state.record)
        .filter((record) => record.lifecycle === 'preparing');
      const returned = [...ready, ...compensation.blocked, ...retained]
        .filter((record, index, records) =>
          records.findIndex((candidate) => candidate.worktreeId === record.worktreeId) === index);
      return {
        status: compensation.blocked.length === 0 ? 'failed' : 'cleanup_blocked',
        repositories: preflight,
        worktrees: returned,
        error: compensation.errors.length === 0
          ? primary
          : `${primary}; compensation authority failures: ${compensation.errors.join('; ')}`,
      };
    }
  }

  #validateRetainedRef(ref: string): void {
    if (
      !RETAINED_REF_PATTERN.test(ref) || ref.includes('..') || ref.includes('//') ||
      ref.endsWith('/') || ref.endsWith('.') || ref.endsWith('.lock') || ref.includes('@{')
    ) {
      throw new WorktreeManagerError('invalid_request', 'retainedRef must be a validated full ref in a protected task namespace');
    }
  }

  #verifyDurableRef(
    identity: RepositoryIdentity,
    ref: string,
    head: string,
  ): { ref: string; target: string } | null {
    this.#validateRetainedRef(ref);
    const targetResult = this.#run(
      identity.gitTopLevel,
      ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
      [0, 1],
    );
    if (targetResult.exitCode === 1) {
      if (targetResult.stdout !== '') {
        throw new WorktreeManagerError('malformed_git_output', 'negative retained-ref probe produced output');
      }
      return null;
    }
    const target = strictSha(targetResult.stdout, 'retained ref commit');
    return target === head ? { ref, target } : null;
  }
  #cleanupRequestFingerprint(request: CleanupWorktreeRequest): string {
    return sha256(JSON.stringify({
      domain: 'zigrix.worktree-cleanup-request.v1',
      expectedCanonicalHash: request.expectedCanonicalHash,
      operationId: request.operationId,
      retainedRef: request.retainedRef ?? null,
      worktreeId: request.worktreeId,
    }));
  }

  #retentionRef(record: WorktreeRecord): string {
    return `refs/zigrix/tasks/${sha256(JSON.stringify({
      domain: 'zigrix.worktree-retention.v1',
      ownership: record.ownership,
      worktreeId: record.worktreeId,
    }))}`;
  }

  #effectIdentity(
    identity: RepositoryIdentity,
    state: ObservedState,
    repository: RepositoryRecord,
  ): CleanupEffectIdentity {
    if (
      state.pathIdentity === null
      || state.gitAdminIdentity === null
      || state.gitWorktreeId === null
    ) {
      throw new WorktreeManagerError('authority_rejected', 'cleanup effect identity is incomplete');
    }
    return {
      gitTopLevel: directoryIdentity(identity.gitTopLevel, 'repository top-level'),
      gitCommonDir: directoryIdentity(identity.gitCommonDir, 'Git common-dir'),
      repositoryAnchor: {
        dev: repository.repositoryAnchorDev,
        ino: repository.repositoryAnchorIno,
      },
      worktree: state.pathIdentity,
      gitAdmin: state.gitAdminIdentity,
      gitWorktreeId: state.gitWorktreeId,
    };
  }

  #cleanupClaimHash(input: Readonly<{
    operationId: string;
    worktreeId: string;
    expectedCanonicalHash: string;
    requestFingerprint: string;
    attemptGeneration: number;
    effectGeneration: number;
    retainedRef: string;
    retainedTarget: string;
    observedHead: string;
    effectIdentity: CleanupEffectIdentity;
  }>): string {
    return cleanupClaimHash(input);
  }

  #ensureRetentionRef(
    identity: RepositoryIdentity,
    ref: string,
    head: string,
    verifyEffectAuthority: () => void,
  ): { ref: string; target: string } {
    this.#validateRetainedRef(ref);
    let proof = this.#verifyDurableRef(identity, ref, head);
    if (proof === null) {
      const existing = this.#run(
        identity.gitTopLevel,
        ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
        [0, 1],
      );
      if (existing.exitCode === 0) {
        throw new WorktreeManagerError('git_failed', 'deterministic retention ref already targets different bytes');
      }
      this.#run(
        identity.gitTopLevel,
        ['update-ref', ref, head, '0'.repeat(head.length)],
        [0],
        verifyEffectAuthority,
      );
      proof = this.#verifyDurableRef(identity, ref, head);
    }
    if (proof === null || proof.target !== head) {
      throw new WorktreeManagerError('git_failed', 'deterministic retention ref does not target the exact claimed HEAD');
    }
    return proof;
  }

  #assertCleanupReceiptPostcondition(record: WorktreeRecord, receipt: CleanupEffectReceipt): void {
    const repository = this.options.readRepositoryRecord?.(record.ownership.repositoryId) ?? null;
    if (repository === null) {
      throw new WorktreeManagerError('authority_rejected', 'cleanup receipt repository is no longer canonical');
    }
    const identity = this.#identity(repository.gitTopLevel);
    if (
      receipt.identity.gitWorktreeId !== record.gitWorktreeId
      || !sameDirectoryIdentity(
        directoryIdentity(identity.gitTopLevel, 'repository top-level'),
        receipt.identity.gitTopLevel,
      )
      || !sameDirectoryIdentity(
        directoryIdentity(identity.gitCommonDir, 'Git common-dir'),
        receipt.identity.gitCommonDir,
      )
      || identity.repositoryAnchorDev !== receipt.identity.repositoryAnchor.dev
      || identity.repositoryAnchorIno !== receipt.identity.repositoryAnchor.ino
    ) {
      throw new WorktreeManagerError('authority_rejected', 'cleanup receipt repository identity changed');
    }
    const repositoryFence = directoryFence(identity.gitTopLevel, 'repository top-level');
    const commonFence = directoryFence(identity.gitCommonDir, 'Git common-dir');
    this.#withRepositoryEffectLock(identity, (assertLockOwned) => {
      assertLockOwned();
      this.getCompositionIdentity();
      assertFence(this.#futureRootFence, 'worktree root ancestor');
      if (this.#rootFence !== null) assertFence(this.#rootFence, 'worktree root');
      assertFence(repositoryFence, 'repository top-level');
      assertFence(commonFence, 'Git common-dir');
      const retained = this.#verifyDurableRef(identity, receipt.retainedRef, receipt.observedHead);
      const actualAbsent = !fs.existsSync(record.worktreePath);
      const actualUnregistered = !this.#registrations(identity)
        .some((entry) => entry.gitWorktreeId === receipt.identity.gitWorktreeId);
      if (
        retained === null
        || retained.target !== receipt.retainedTarget
        || actualAbsent !== receipt.worktreeAbsent
        || actualUnregistered !== receipt.gitRegistrationAbsent
      ) {
        throw new WorktreeManagerError('git_failed', 'durable physical receipt no longer matches repository effects');
      }
    });
  }

  cleanup(request: CleanupWorktreeRequest): CleanupWorktreeResult {
    this.getCompositionIdentity();
    if (request === null || typeof request !== 'object' || Array.isArray(request)) {
      throw new WorktreeManagerError('invalid_request', 'cleanup request must be an object');
    }
    const cleanupKeys = Object.keys(request).sort();
    const requiredCleanupKeys = cleanupKeys.filter((key) => key !== 'retainedRef');
    if (
      JSON.stringify(requiredCleanupKeys) !== JSON.stringify(CLEANUP_REQUIRED_KEYS)
      || cleanupKeys.some((key) => ![...CLEANUP_REQUIRED_KEYS, 'retainedRef'].includes(key))
    ) {
      throw new WorktreeManagerError('invalid_request', 'cleanup request has missing or caller-asserted authority fields');
    }
    assertOperationId(request.operationId);
    assertExpectedHash(request.expectedCanonicalHash, 'expected canonical hash');
    const requestFingerprint = this.#cleanupRequestFingerprint(request);
    const verified = this.options.authority.verifyCleanupPending({
      operationId: request.operationId,
      expectedCanonicalHash: request.expectedCanonicalHash,
      worktreeId: request.worktreeId,
      requestFingerprint,
    });
    let canonical = this.#assertAuthorityState(verified, request.worktreeId);
    let current = canonical.record;
    let terminal = current.cleanupAttempts?.at(-1);
    if (
      terminal !== undefined
      && ['cleaned', 'blocked'].includes(terminal.status)
      && terminal.authorization.operationId === request.operationId
    ) {
      if (terminal.requestFingerprint !== requestFingerprint) {
        throw new WorktreeManagerError('preflight_stale', 'cleanup retry bytes differ from the terminal request');
      }
      if (terminal.effectReceipt !== null) {
        const recoveryObserved = current;
        const recoveryReceipt = terminal.effectReceipt;
        canonical = this.#assertAuthorityState(this.options.authority.recoverCleanupCompletion({
          operationId: request.operationId,
          observed: recoveryObserved,
          physicalReceipt: recoveryReceipt,
          assertEffectPostcondition: () =>
            this.#assertCleanupReceiptPostcondition(recoveryObserved, recoveryReceipt),
        }), request.worktreeId);
        current = canonical.record;
        terminal = current.cleanupAttempts?.at(-1);
      }
      if (
        terminal !== undefined
        && ['cleaned', 'blocked'].includes(terminal.status)
        && terminal.authorization.operationId === request.operationId
        && terminal.requestFingerprint === requestFingerprint
      ) {
        return {
          status: terminal.status === 'cleaned' ? 'cleaned' : 'cleanup_blocked',
          worktree: current,
        };
      }
    }
    const authorization = current.cleanupAuthorizedBy;
    if (
      current.lifecycle !== 'cleanup_pending'
      || authorization === null
      || authorization.operationId !== request.operationId
      || authorization.allowedOperation !== 'authorize_cleanup'
      || authorization.goalId !== current.ownership.goalId
      || authorization.actor.actorKind !== 'coordinator'
      || !sameCanonicalValue(authorization, verified.verifiedAuthorization)
      || current.cleanupAttempts?.at(-1)?.requestFingerprint !== requestFingerprint
    ) {
      throw new WorktreeManagerError('authority_rejected', 'cleanup authority is not the exact persisted request-bound Coordinator authorization');
    }

    const terminalAttempts = (
      record: WorktreeRecord,
      status: 'blocked' | 'cleaned',
      block: WorktreeRecord['cleanupBlock'],
      receipt: CleanupEffectReceipt | null,
    ): WorktreeRecord['cleanupAttempts'] => {
      const attempts = [...(record.cleanupAttempts ?? [])];
      const latest = attempts.at(-1);
      if (
        latest === undefined
        || latest.authorization.operationId !== request.operationId
        || latest.requestFingerprint !== requestFingerprint
      ) {
        throw new WorktreeManagerError('authority_rejected', 'cleanup attempt history differs from the exact request');
      }
      attempts[attempts.length - 1] = { ...latest, effectReceipt: receipt, status, block };
      return attempts;
    };
    const finishPendingBlocked = (code: CleanupBlockCode, detail: string): CleanupWorktreeResult => {
      const blockedAt = this.#now().toISOString();
      const block = { code, detail, blockedAt };
      const observed = buildWorktreeRecord({
        ...current,
        lifecycle: 'cleanup_blocked',
        registeredWithGit: code === 'worktree_missing' || code === 'worktree_not_registered'
          ? false
          : current.registeredWithGit,
        clean: code === 'dirty_worktree' || code === 'unmerged_changes' ? false : current.clean,
        hasUnmergedChanges: code === 'unmerged_changes' ? true : current.hasUnmergedChanges,
        cleanupBlock: block,
        cleanupAttempts: terminalAttempts(current, 'blocked', block, null),
        updatedAt: blockedAt,
      });
      const published = this.#assertAuthorityState(this.options.authority.publishObserved({
        operationId: request.operationId,
        expectedCanonicalHash: canonical.canonicalHash,
        observed,
      }), request.worktreeId).record;
      return { status: 'cleanup_blocked', worktree: published };
    };

    const derived = deriveWorktree(current.ownership, this.#root);
    if (
      derived.worktreeId !== current.worktreeId
      || derived.worktreePath !== current.worktreePath
      || derived.branchName !== current.branchName
    ) {
      return finishPendingBlocked('ownership_mismatch', 'worktree identity does not exactly match deterministic ownership');
    }
    const repositoryRecord = this.options.readRepositoryRecord?.(current.ownership.repositoryId) ?? null;
    const binding = repositoryRecord?.bindings.find(
      (candidate) =>
        candidate.goalId === current.ownership.goalId
        && candidate.taskId === current.ownership.taskId
        && candidate.baseSha === current.ownership.baseSha,
    );
    if (repositoryRecord === null || binding === undefined) {
      return finishPendingBlocked('ownership_mismatch', 'canonical repository ownership binding is missing');
    }

    let identity: RepositoryIdentity;
    try {
      identity = this.#identity(repositoryRecord.gitTopLevel);
    } catch (error) {
      return finishPendingBlocked('worktree_not_registered', error instanceof Error ? error.message : String(error));
    }
    if (
      identity.repositoryId !== current.ownership.repositoryId
      || identity.gitTopLevel !== repositoryRecord.gitTopLevel
      || identity.gitCommonDir !== repositoryRecord.gitCommonDir
      || identity.repositoryInstanceId !== repositoryRecord.repositoryInstanceId
      || identity.repositoryAnchorDev !== repositoryRecord.repositoryAnchorDev
      || identity.repositoryAnchorIno !== repositoryRecord.repositoryAnchorIno
    ) {
      return finishPendingBlocked('ownership_mismatch', 'repository top-level, common-dir, or anchor no longer matches canonical ownership');
    }
    const prepared: Pick<PreparedRepository, 'identity' | 'worktreePath' | 'branchName'> = {
      identity,
      worktreePath: current.worktreePath,
      branchName: current.branchName,
    };
    const repositoryFence = directoryFence(identity.gitTopLevel, 'repository top-level');
    const commonFence = directoryFence(identity.gitCommonDir, 'Git common-dir');
    const assertCleanupFences = (): void => {
      this.getCompositionIdentity();
      assertFence(this.#futureRootFence, 'worktree root ancestor');
      if (this.#rootFence !== null) assertFence(this.#rootFence, 'worktree root');
      assertFence(repositoryFence, 'repository top-level');
      assertFence(commonFence, 'Git common-dir');
    };

    return this.#withRepositoryEffectLock(identity, (assertLockOwned) => {
      const assertBoundary = (): void => {
        assertLockOwned();
        assertCleanupFences();
      };
      assertBoundary();
      let attempt = current.cleanupAttempts!.at(-1)!;
      let effectIdentity: CleanupEffectIdentity;
      let head: string;
      let retainedRef: string;
      let retainedTarget: string;
      let claimHash: string;

      if (attempt.status === 'effect_claimed') {
        if (
          attempt.claimHash === null
          || attempt.effectIdentity === null
          || attempt.observedHead === null
          || attempt.retainedRef === null
          || attempt.retainedTarget === null
          || attempt.requestFingerprint !== requestFingerprint
        ) {
          throw new WorktreeManagerError('authority_rejected', 'resumed cleanup claim is incomplete or request-mismatched');
        }
        effectIdentity = attempt.effectIdentity;
        head = attempt.observedHead;
        retainedRef = attempt.retainedRef;
        retainedTarget = attempt.retainedTarget;
        claimHash = attempt.claimHash;
        const recomputed = this.#cleanupClaimHash({
          operationId: request.operationId,
          worktreeId: request.worktreeId,
          expectedCanonicalHash: attempt.expectedCanonicalHash,
          requestFingerprint,
          attemptGeneration: attempt.attemptGeneration,
          effectGeneration: attempt.effectGeneration,
          retainedRef,
          retainedTarget,
          observedHead: head,
          effectIdentity,
        });
        if (recomputed !== claimHash) {
          throw new WorktreeManagerError('authority_rejected', 'persisted cleanup claim hash does not match its immutable fields');
        }
      } else {
        let live: ObservedState;
        try {
          live = this.#state(prepared);
        } catch (error) {
          return finishPendingBlocked('worktree_not_registered', error instanceof Error ? error.message : String(error));
        }
        if (
          current.gitWorktreeId === null
          || !live.registered
          || live.gitWorktreeId !== current.gitWorktreeId
          || live.pathIdentity === null
          || live.gitAdminIdentity === null
          || live.head === null
        ) {
          return finishPendingBlocked('worktree_not_registered', 'exact worktree and Git administrative identities are absent');
        }
        if (live.unmerged) return finishPendingBlocked('unmerged_changes', 'worktree has unmerged entries');
        if (!live.clean) return finishPendingBlocked('dirty_worktree', 'worktree has tracked or untracked changes');
        head = live.head;
        retainedRef = this.#retentionRef(current);
        if (request.retainedRef !== undefined && request.retainedRef !== retainedRef) {
          return finishPendingBlocked('head_not_durable', 'caller retainedRef differs from deterministic Zigrix retention identity');
        }
        retainedTarget = head;
        effectIdentity = this.#effectIdentity(identity, live, repositoryRecord);
        claimHash = this.#cleanupClaimHash({
          operationId: request.operationId,
          worktreeId: request.worktreeId,
          expectedCanonicalHash: attempt.expectedCanonicalHash,
          requestFingerprint,
          attemptGeneration: attempt.attemptGeneration,
          effectGeneration: attempt.effectGeneration,
          retainedRef,
          retainedTarget,
          observedHead: head,
          effectIdentity,
        });
        canonical = this.#assertAuthorityState(this.options.authority.claimCleanupEffect({
          operationId: request.operationId,
          expectedCanonicalHash: canonical.canonicalHash,
          worktreeId: request.worktreeId,
          requestFingerprint,
          retainedRef,
          retainedTarget,
          observedHead: head,
          gitWorktreeId: effectIdentity.gitWorktreeId,
          effectGeneration: attempt.effectGeneration,
          claimHash,
          effectIdentity,
        }), request.worktreeId);
        current = canonical.record;
        attempt = current.cleanupAttempts!.at(-1)!;
      }

      const verifiedClaim = this.options.authority.verifyCleanupEffect({
        operationId: request.operationId,
        expectedCanonicalHash: canonical.canonicalHash,
        worktreeId: request.worktreeId,
        requestFingerprint,
        claimHash,
        effectGeneration: attempt.effectGeneration,
      });
      canonical = this.#assertAuthorityState(verifiedClaim, request.worktreeId, current);
      if (!sameCanonicalValue(verifiedClaim.attempt, attempt)) {
        throw new WorktreeManagerError('authority_rejected', 'recovery lease does not bind the exact immutable cleanup claim');
      }
      const assertClaimEffectOwned = (): void => {
        assertBoundary();
        const liveClaim = this.options.authority.verifyCleanupEffect({
          operationId: request.operationId,
          expectedCanonicalHash: canonical.canonicalHash,
          worktreeId: request.worktreeId,
          requestFingerprint,
          claimHash,
          effectGeneration: attempt.effectGeneration,
        });
        this.#assertAuthorityState(liveClaim, request.worktreeId, current);
        if (!sameCanonicalValue(liveClaim.attempt, attempt)) {
          throw new WorktreeManagerError(
            'authority_rejected',
            'Git effect boundary no longer binds the exact immutable cleanup claim',
          );
        }
      };
      try {
        retainedTarget = this.#ensureRetentionRef(
          identity,
          retainedRef,
          head,
          assertClaimEffectOwned,
        ).target;
      } catch (error) {
        throw new WorktreeManagerError(
          'git_failed',
          `failed to publish the claimed deterministic retention ref: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      if (retainedTarget !== attempt.retainedTarget) {
        throw new WorktreeManagerError(
          'authority_rejected',
          'retention publication differs from the durable cleanup claim',
        );
      }

      const retentionProof = this.#verifyDurableRef(identity, retainedRef, head);
      if (retentionProof === null || retentionProof.target !== retainedTarget) {
        throw new WorktreeManagerError('git_failed', 'exact deterministic retention ref changed before removal');
      }
      const registrations = this.#registrations(identity);
      const liveRegistration = registrations.find((entry) => entry.gitWorktreeId === effectIdentity.gitWorktreeId);
      const worktreeAbsent = !fs.existsSync(current.worktreePath);
      const registrationAbsent = liveRegistration === undefined;

      const completeClaim = (
        outcome: 'cleaned' | 'blocked',
        code: CleanupBlockCode | null,
        detail: string | null,
        absent: boolean,
        unregistered: boolean,
      ): CleanupWorktreeResult => {
        const completedAt = this.#now().toISOString();
        const block = outcome === 'blocked'
          ? { code: code!, detail: detail!, blockedAt: completedAt }
          : null;
        const receipt: CleanupEffectReceipt = {
          schemaVersion: 1,
          kind: 'worktree_cleanup_effect_receipt',
          requestFingerprint,
          claimHash,
          effectGeneration: attempt.effectGeneration,
          outcome,
          observedHead: head,
          retainedRef,
          retainedTarget,
          identity: effectIdentity,
          worktreeAbsent: absent,
          gitRegistrationAbsent: unregistered,
        };
        let terminalClean = outcome === 'cleaned';
        let terminalUnmerged = false;
        if (outcome === 'blocked' && !absent) {
          try {
            const terminalState = this.#state(prepared);
            terminalClean = terminalState.clean;
            terminalUnmerged = terminalState.unmerged;
          } catch {
            terminalClean = false;
            terminalUnmerged = false;
          }
        }
        const observed = buildWorktreeRecord({
          ...current,
          headSha: head,
          lifecycle: outcome === 'cleaned' ? 'cleaned' : 'cleanup_blocked',
          registeredWithGit: !unregistered,
          clean: terminalClean,
          hasUnmergedChanges: terminalUnmerged,
          durableRef: retainedRef,
          gitWorktreeId: effectIdentity.gitWorktreeId,
          cleanupBlock: block,
          cleanupAttempts: terminalAttempts(current, outcome, block, receipt),
          updatedAt: completedAt,
        });
        const assertReceipt = (): void => {
          assertBoundary();
          const retained = this.#verifyDurableRef(identity, retainedRef, head);
          const actualAbsent = !fs.existsSync(current.worktreePath);
          const actualUnregistered = !this.#registrations(identity)
            .some((entry) => entry.gitWorktreeId === effectIdentity.gitWorktreeId);
          if (
            retained === null
            || retained.target !== retainedTarget
            || actualAbsent !== receipt.worktreeAbsent
            || actualUnregistered !== receipt.gitRegistrationAbsent
          ) {
            throw new WorktreeManagerError('git_failed', 'durable physical receipt no longer matches repository effects');
          }
        };
        assertReceipt();
        const published = this.#assertAuthorityState(this.options.authority.completeCleanup({
          operationId: request.operationId,
          expectedCanonicalHash: canonical.canonicalHash,
          observed,
          physicalReceipt: receipt,
          assertEffectPostcondition: assertReceipt,
        }), request.worktreeId).record;
        assertReceipt();
        return {
          status: outcome === 'cleaned' ? 'cleaned' : 'cleanup_blocked',
          worktree: published,
        };
      };

      if (worktreeAbsent && registrationAbsent) {
        return completeClaim('cleaned', null, null, true, true);
      }
      if (worktreeAbsent !== registrationAbsent || liveRegistration === undefined) {
        return completeClaim(
          'blocked',
          'worktree_not_registered',
          'claimed worktree path and Git administrative identity disagree',
          worktreeAbsent,
          registrationAbsent,
        );
      }

      let live: ObservedState;
      try {
        live = this.#state(prepared);
      } catch (error) {
        return completeClaim(
          'blocked',
          'worktree_not_registered',
          error instanceof Error ? error.message : String(error),
          false,
          false,
        );
      }
      const liveRepository = this.options.readRepositoryRecord?.(current.ownership.repositoryId) ?? null;
      const liveIdentity = this.#identity(repositoryRecord.gitTopLevel);
      const exactLiveFacts =
        liveRepository !== null
        && repositoryRecordExtends(repositoryRecord, liveRepository)
        && live.registered
        && live.clean
        && !live.unmerged
        && live.head === head
        && live.gitWorktreeId === effectIdentity.gitWorktreeId
        && live.pathIdentity !== null
        && live.gitAdminIdentity !== null
        && sameDirectoryIdentity(live.pathIdentity, effectIdentity.worktree)
        && sameDirectoryIdentity(live.gitAdminIdentity, effectIdentity.gitAdmin)
        && sameDirectoryIdentity(directoryIdentity(liveIdentity.gitTopLevel, 'repository top-level'), effectIdentity.gitTopLevel)
        && sameDirectoryIdentity(directoryIdentity(liveIdentity.gitCommonDir, 'Git common-dir'), effectIdentity.gitCommonDir)
        && liveIdentity.repositoryAnchorDev === effectIdentity.repositoryAnchor.dev
        && liveIdentity.repositoryAnchorIno === effectIdentity.repositoryAnchor.ino
        && this.#verifyDurableRef(identity, retainedRef, head)?.target === retainedTarget;
      if (!exactLiveFacts) {
        return completeClaim(
          'blocked',
          live.unmerged ? 'unmerged_changes' : live.clean ? 'worktree_not_registered' : 'dirty_worktree',
          'live cleanup facts changed after the immutable claim',
          false,
          false,
        );
      }

      if (verifiedClaim.recoveryOnly) {
        return completeClaim(
          'blocked',
          'coordinator_authorization_stale',
          'replacement Coordinator reconciled the prior claim without repeating its removal effect',
          false,
          false,
        );
      }

      const assertRemovalEffectOwned = (): void => {
        assertClaimEffectOwned();
        const boundaryLive = this.#state(prepared);
        const boundaryRepository =
          this.options.readRepositoryRecord?.(current.ownership.repositoryId) ?? null;
        const boundaryIdentity = this.#identity(repositoryRecord.gitTopLevel);
        if (
          boundaryRepository === null
          || !repositoryRecordExtends(repositoryRecord, boundaryRepository)
          || !boundaryLive.registered
          || !boundaryLive.clean
          || boundaryLive.unmerged
          || boundaryLive.head !== head
          || boundaryLive.gitWorktreeId !== effectIdentity.gitWorktreeId
          || boundaryLive.pathIdentity === null
          || boundaryLive.gitAdminIdentity === null
          || !sameDirectoryIdentity(boundaryLive.pathIdentity, effectIdentity.worktree)
          || !sameDirectoryIdentity(boundaryLive.gitAdminIdentity, effectIdentity.gitAdmin)
          || !sameDirectoryIdentity(
            directoryIdentity(boundaryIdentity.gitTopLevel, 'repository top-level'),
            effectIdentity.gitTopLevel,
          )
          || !sameDirectoryIdentity(
            directoryIdentity(boundaryIdentity.gitCommonDir, 'Git common-dir'),
            effectIdentity.gitCommonDir,
          )
          || boundaryIdentity.repositoryAnchorDev !== effectIdentity.repositoryAnchor.dev
          || boundaryIdentity.repositoryAnchorIno !== effectIdentity.repositoryAnchor.ino
          || this.#verifyDurableRef(identity, retainedRef, head)?.target !== retainedTarget
        ) {
          throw new WorktreeManagerError(
            'authority_rejected',
            'Git removal boundary no longer matches the exact claimed physical identities',
          );
        }
      };
      assertBoundary();
      this.options.authority.verifyCleanupEffect({
        operationId: request.operationId,
        expectedCanonicalHash: canonical.canonicalHash,
        worktreeId: request.worktreeId,
        requestFingerprint,
        claimHash,
        effectGeneration: attempt.effectGeneration,
      });
      assertBoundary();
      try {
        this.#run(
          identity.gitTopLevel,
          ['worktree', 'remove', current.worktreePath],
          [0],
          assertRemovalEffectOwned,
          effectIdentity.worktree,
        );
      } catch (error) {
        const absent = !fs.existsSync(current.worktreePath);
        const unregistered = !this.#registrations(identity)
          .some((entry) => entry.gitWorktreeId === effectIdentity.gitWorktreeId);
        if (absent && unregistered) {
          return completeClaim('cleaned', null, null, true, true);
        }
        return completeClaim(
          'blocked',
          'git_remove_failed',
          error instanceof Error ? error.message : String(error),
          absent,
          unregistered,
        );
      }
      assertBoundary();
      const absent = !fs.existsSync(current.worktreePath);
      const unregistered = !this.#registrations(identity)
        .some((entry) => entry.gitWorktreeId === effectIdentity.gitWorktreeId);
      return absent && unregistered
        ? completeClaim('cleaned', null, null, absent, unregistered)
        : completeClaim(
            'blocked',
            'git_remove_failed',
            'non-force removal returned without satisfying the exact physical postcondition',
            absent,
            unregistered,
          );
    });
  }
}

export function createWorktreeManager(options: WorktreeManagerOptions): WorktreeManager {
  return new DefaultWorktreeManager(options);
}

export type MutationCoordinatorWorktreeOperationAuthorityOptions = Readonly<{
  paths: ZigrixPaths;
  coordinator: MutationCoordinator;
  capabilityProvider: RuntimeControlPlaneCapabilityProvider;
  clock: Readonly<{ now(): string }>;
  cleanupAuthorityToken: object;
}>;

function worktreeAuthorityStoreIdentity(paths: Readonly<ZigrixPaths>): string {
  return JSON.stringify(Object.entries(paths).sort(([left], [right]) => left.localeCompare(right)));
}

function worktreeAuthorityOperationId(operationId: string, phase: string, worktreeId: string): string {
  const digest = createHash('sha256')
    .update(`zigrix-worktree-authority-v1\0${operationId}\0${phase}\0${worktreeId}`, 'utf8')
    .digest('hex')
    .slice(0, 32)
    .split('');
  digest[12] = '5';
  digest[16] = ((Number.parseInt(digest[16]!, 16) & 0x3) | 0x8).toString(16);
  const compact = digest.join('');
  return `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20)}`;
}

function worktreeJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function stableWorktreeOperationRecord(record: WorktreeRecord): JsonValue {
  return worktreeJson({
    ...record,
    createdAt: null,
    updatedAt: null,
    cleanupBlock: record.cleanupBlock === null
      ? null
      : { ...record.cleanupBlock, blockedAt: null },
  });
}

function nextWorktreeGoalRevision(goal: Readonly<GoalRecord>, occurredAt: string): GoalRecord {
  return {
    ...goal,
    revision: goal.revision + 1,
    taskMemberships: goal.taskMemberships.map((membership) => ({ ...membership })),
    dagEdges: [...goal.dagEdges],
    approvals: [...goal.approvals],
    legacyProvenance: [...goal.legacyProvenance],
    updatedAt: Date.parse(goal.updatedAt) >= Date.parse(occurredAt) ? goal.updatedAt : occurredAt,
  };
}

export class MutationCoordinatorWorktreeOperationAuthority implements WorktreeOperationAuthority {
  readonly paths: Readonly<ZigrixPaths>;
  private readonly coordinator: MutationCoordinator;
  private readonly capabilityProvider: RuntimeControlPlaneCapabilityProvider;
  private readonly clock: Readonly<{ now(): string }>;
  readonly #cleanupAuthorityToken: object;
  private readonly compositionIdentity: WorktreeAuthorityCompositionIdentity;

  constructor(options: MutationCoordinatorWorktreeOperationAuthorityOptions) {
    if (!(options.coordinator instanceof MutationCoordinator)) {
      throw new WorktreeManagerError('authority_rejected', 'MutationCoordinator authority requires an injected coordinator');
    }
    if (!options.capabilityProvider || typeof options.capabilityProvider.issue !== 'function') {
      throw new WorktreeManagerError('authority_rejected', 'MutationCoordinator authority requires a capability provider');
    }
    if (!options.clock || typeof options.clock.now !== 'function') {
      throw new WorktreeManagerError('authority_rejected', 'MutationCoordinator authority requires an injected clock');
    }
    if (
      options.cleanupAuthorityToken === null
      || typeof options.cleanupAuthorityToken !== 'object'
    ) {
      throw new WorktreeManagerError(
        'authority_rejected',
        'MutationCoordinator authority requires an opaque cleanup capability',
      );
    }
    if (!options.coordinator.acceptsCleanupAuthorityToken(options.cleanupAuthorityToken)) {
      throw new WorktreeManagerError(
        'authority_rejected',
        'Worktree cleanup capability does not match MutationCoordinator composition',
      );
    }
    if (
      worktreeAuthorityStoreIdentity(options.coordinator.paths) !== worktreeAuthorityStoreIdentity(options.paths)
    ) {
      throw new WorktreeManagerError(
        'authority_rejected',
        'worktree authority paths must be the immutable store identity owned by MutationCoordinator',
      );
    }
    this.paths = Object.freeze({ ...options.paths });
    this.coordinator = options.coordinator;
    this.capabilityProvider = options.capabilityProvider;
    this.clock = options.clock;
    this.#cleanupAuthorityToken = options.cleanupAuthorityToken;
    const coordinatorIdentity = options.coordinator.getCompositionIdentity();
    const authorityToken = Object.freeze({});
    this.compositionIdentity = Object.freeze({
      kind: 'mutation-coordinator',
      authorityId: coordinatorIdentity.authorityId,
      baseDir: coordinatorIdentity.baseDir,
      authorityToken,
    });
    this.now();
  }
  getCompositionIdentity(): WorktreeAuthorityCompositionIdentity {
    const current = this.coordinator.getCompositionIdentity();
    if (
      current.authorityId !== this.compositionIdentity.authorityId
      || current.baseDir !== this.compositionIdentity.baseDir
    ) {
      throw new WorktreeManagerError('authority_rejected', 'worktree authority composition identity changed');
    }
    return this.compositionIdentity;
  }

  commitCheckout(input: Readonly<{ operationId: string; taskId: string; repositoryWrite: CanonicalChildWriteDescription }>): void {
    const repository = validateRepositoryRecord(JSON.parse(input.repositoryWrite.content));
    const goalId = input.repositoryWrite.goalId;
    const assertPolicy = () => {
      if (readCanonicalTaskIsolationRequired(this.paths as ZigrixPaths, goalId, input.taskId)) {
        throw new WorktreeManagerError('authority_rejected', 'canonical policy requires isolation');
      }
      if (!repository.bindings.some(binding => binding.goalId === goalId && binding.taskId === input.taskId && binding.checkout)) {
        throw new WorktreeManagerError('authority_rejected', 'exact canonical checkout ownership required');
      }
      for (const binding of repository.bindings) {
        if (!binding.checkout || binding.goalId === goalId && binding.taskId === input.taskId) continue;
        const member = readGoalRecord(this.paths as ZigrixPaths, binding.goalId)?.taskMemberships.find(candidate => candidate.taskId === binding.taskId);
        if (!member || !['completed', 'cancelled'].includes(member.lifecycle)) throw new WorktreeManagerError('authority_rejected', 'foreign checkout ownership');
      }
    };
    assertPolicy();
    const current = readRepositoryRecord(this.paths as ZigrixPaths, repository.repositoryId);
    if (sameCanonicalValue(current, repository)) return;
    const operationId = worktreeAuthorityOperationId(input.operationId, 'checkout', repository.repositoryId);
    this.commit(operationId, goalId, 'prepare_worktree', { kind: 'checkout_bound', taskId: input.taskId, repositoryWrite: worktreeJson(input.repositoryWrite) },
      (goal, intent) => {
        assertPolicy();
        return { goal: nextWorktreeGoalRevision(goal, intent.submittedAt), childWrites: [input.repositoryWrite],
          result: { repositoryId: repository.repositoryId, taskId: input.taskId, executionMode: 'checkout' },
          event: { type: 'checkout_bound', repositoryId: repository.repositoryId, taskId: input.taskId } };
      });
  }

  commitPreparing(input: Readonly<{
    operationId: string;
    expectedCanonicalHash: ExpectedCanonicalHash;
    intent: WorktreeRecord;
    repositoryWrite: CanonicalChildWriteDescription;
  }>): CanonicalWorktreeState {
    const intent = validateWorktreeRecord(input.intent, 'worktreeAuthority.commitPreparing.intent');
    if (intent.lifecycle !== 'preparing') {
      throw new WorktreeManagerError('authority_rejected', 'preparing intent must have preparing lifecycle');
    }
    const current = readWorktreeRecord(this.paths as ZigrixPaths, intent.worktreeId);
    this.assertExpected(current, input.expectedCanonicalHash, 'commitPreparing');
    const repository = (() => {
      try {
        return validateRepositoryRecord(JSON.parse(input.repositoryWrite.content), 'worktreeAuthority.repositoryWrite');
      } catch (error) {
        throw new WorktreeManagerError(
          'authority_rejected',
          `repository child content is invalid: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    })();
    const binding = repository.bindings.find(
      (candidate) =>
        candidate.goalId === intent.ownership.goalId
        && candidate.taskId === intent.ownership.taskId
        && candidate.baseSha === intent.ownership.baseSha,
    );
    const expectedRepositoryTarget = buildRepositoryChildWrite(
      repository,
      null,
      intent.ownership.goalId,
    ).target;
    if (
      input.repositoryWrite.goalId !== intent.ownership.goalId
      || input.repositoryWrite.target.store !== 'repository'
      || !sameCanonicalValue(input.repositoryWrite.target, expectedRepositoryTarget)
      || repository.repositoryId !== intent.ownership.repositoryId
      || binding === undefined
    ) {
      throw new WorktreeManagerError(
        'authority_rejected',
        'repository write must bind the exact repository/Goal/task/base ownership tuple',
      );
    }
    const operationId = worktreeAuthorityOperationId(input.operationId, 'preparing', intent.worktreeId);
    this.commit(
      operationId,
      intent.ownership.goalId,
      'prepare_worktree',
      {
        kind: 'worktree_preparing',
        logicalOperationId: input.operationId,
        expectedCanonicalHash: input.expectedCanonicalHash,
        intent: stableWorktreeOperationRecord(intent),
        intentContent: `${JSON.stringify(intent, null, 2)}\n`,
        repositoryWrite: worktreeJson(input.repositoryWrite),
        intentSha256: canonicalHash(intent),
        repositoryContentSha256: sha256(input.repositoryWrite.content),
      },
      (goal, durableIntent) => {
        const payload = durableIntent.payload as Record<string, JsonValue>;
        if (typeof payload.intentContent !== 'string' || payload.repositoryWrite === null || typeof payload.repositoryWrite !== 'object') {
          throw new WorktreeManagerError('authority_rejected', 'durable preparing child bytes are missing');
        }
        const plannedIntent = validateWorktreeRecord(
          JSON.parse(payload.intentContent),
          'worktreeAuthority.durablePreparing.intent',
        );
        const plannedRepositoryWrite = payload.repositoryWrite as unknown as CanonicalChildWriteDescription;
        const plannedRepository = validateRepositoryRecord(
          JSON.parse(plannedRepositoryWrite.content),
          'worktreeAuthority.durablePreparing.repository',
        );
        const plannedTarget = buildRepositoryChildWrite(
          plannedRepository,
          null,
          plannedIntent.ownership.goalId,
        ).target;
        if (
          payload.intentSha256 !== canonicalHash(plannedIntent)
          || payload.repositoryContentSha256 !== sha256(plannedRepositoryWrite.content)
          || plannedIntent.ownership.goalId !== goal.goalId
          || plannedRepository.repositoryId !== plannedIntent.ownership.repositoryId
          || plannedRepositoryWrite.goalId !== plannedIntent.ownership.goalId
          || !sameCanonicalValue(plannedRepositoryWrite.target, plannedTarget)
          || !plannedRepository.bindings.some((candidate) =>
            candidate.goalId === plannedIntent.ownership.goalId
            && candidate.taskId === plannedIntent.ownership.taskId
            && candidate.baseSha === plannedIntent.ownership.baseSha)
        ) {
          throw new WorktreeManagerError('authority_rejected', 'durable preparing hashes or ownership bindings are invalid');
        }
        const durableCurrent = readWorktreeRecord(this.paths as ZigrixPaths, plannedIntent.worktreeId);
        const durableExpected = payload.expectedCanonicalHash as ExpectedCanonicalHash;
        this.assertExpected(durableCurrent, durableExpected, 'commitPreparing');
        return {
          goal: nextWorktreeGoalRevision(goal, plannedIntent.updatedAt),
          childWrites: [
            plannedRepositoryWrite,
            buildWorktreeChildWrite(plannedIntent, durableCurrent),
          ],
          result: worktreeJson({ worktreeId: plannedIntent.worktreeId, lifecycle: plannedIntent.lifecycle }),
          event: {
            type: 'worktree_preparing',
            worktreeId: plannedIntent.worktreeId,
            logicalOperationId: input.operationId,
          },
        };
      },
    );
    return this.state(intent.worktreeId);
  }

  verifyPreparing(input: Readonly<{
    operationId: string;
    expectedCanonicalHash: ExpectedCanonicalHash;
    worktreeId: string;
  }>): CanonicalWorktreeState {
    const state = this.state(input.worktreeId);
    if (
      state.record.lifecycle !== 'preparing'
      || state.canonicalHash !== input.expectedCanonicalHash
    ) {
      throw new WorktreeManagerError('authority_rejected', 'preparing state does not match the canonical CAS snapshot');
    }
    const operationId = worktreeAuthorityOperationId(input.operationId, 'preparing', input.worktreeId);
    if (this.coordinator.getOutcome(state.record.ownership.goalId, operationId)?.status !== 'committed') {
      throw new WorktreeManagerError('authority_rejected', 'preparing state lacks its exact committed authority operation');
    }
    return state;
  }

  publishObserved(input: Readonly<{
    operationId: string;
    expectedCanonicalHash: string;
    observed: WorktreeRecord;
  }>): CanonicalWorktreeState {
    const observed = validateWorktreeRecord(input.observed, 'worktreeAuthority.publishObserved.observed');
    const current = readWorktreeRecord(this.paths as ZigrixPaths, observed.worktreeId);
    if (current !== null && JSON.stringify(current) === JSON.stringify(observed)) return this.state(observed.worktreeId);
    if (current?.cleanupAttempts?.at(-1)?.status === 'effect_claimed') {
      throw new WorktreeManagerError('authority_rejected', 'active cleanup effect claim fences generic worktree publication');
    }
    this.assertExpected(current, input.expectedCanonicalHash, 'publishObserved');
    const allowedOperation: ControlPlaneOperation = observed.lifecycle === 'cleanup_blocked'
      ? 'record_cleanup_blocked'
      : 'record_worktree';
    const operationId = worktreeAuthorityOperationId(
      input.operationId,
      `observed-${observed.lifecycle}`,
      observed.worktreeId,
    );
    this.commit(
      operationId,
      observed.ownership.goalId,
      allowedOperation,
      {
        kind: 'worktree_observed',
        logicalOperationId: input.operationId,
        expectedCanonicalHash: input.expectedCanonicalHash,
        observed: stableWorktreeOperationRecord(observed),
      },
      (goal) => {
        const durableCurrent = readWorktreeRecord(this.paths as ZigrixPaths, observed.worktreeId);
        this.assertExpected(durableCurrent, input.expectedCanonicalHash, 'publishObserved');
        return {
          goal: nextWorktreeGoalRevision(goal, observed.updatedAt),
          childWrites: [buildWorktreeChildWrite(observed, durableCurrent)],
          result: worktreeJson({ worktreeId: observed.worktreeId, lifecycle: observed.lifecycle }),
          event: {
            type: 'worktree_observed',
            worktreeId: observed.worktreeId,
            lifecycle: observed.lifecycle,
            logicalOperationId: input.operationId,
          },
        };
      },
    );
    return this.state(observed.worktreeId);
  }

  verifyCleanupPending(input: Readonly<{
    operationId: string;
    expectedCanonicalHash: string;
    worktreeId: string;
    requestFingerprint: string;
  }>): VerifiedCleanupState {
    const current = readWorktreeRecord(this.paths as ZigrixPaths, input.worktreeId);
    if (current === null) {
      throw new WorktreeManagerError('authority_rejected', 'cleanup worktree is not canonical');
    }
    this.coordinator.assertWorktreeCompletionApproved(input.worktreeId);
    const latest = current.cleanupAttempts?.at(-1);
    if (latest?.claimHash != null) this.authenticateCleanupRecovery(this.state(input.worktreeId));
    if (
      latest?.authorization.operationId === input.operationId
      && latest.requestFingerprint !== input.requestFingerprint
    ) {
      throw new WorktreeManagerError('preflight_stale', 'cleanup operation replay changed semantic request bytes');
    }
    if (
      current.lifecycle === 'cleanup_pending'
      && current.cleanupAuthorizedBy !== null
      && current.cleanupAuthorizedBy.operationId !== input.operationId
    ) {
      this.assertExpected(current, input.expectedCanonicalHash, 'supersedeStaleCleanup');
      const oldAuthorization = current.cleanupAuthorizedBy;
      const liveGoal = this.goal(current.ownership.goalId);
      if (
        liveGoal.coordinatorBinding.coordinatorAgentId === oldAuthorization.actor.principalId
        && liveGoal.coordinatorBinding.bindingGeneration === oldAuthorization.actor.bindingGeneration
      ) {
        throw new WorktreeManagerError('authority_rejected', 'a live cleanup attempt cannot be superseded');
      }
      this.commit(
        input.operationId,
        current.ownership.goalId,
        'authorize_cleanup',
        {
          kind: 'worktree_cleanup_stale_superseded',
          logicalOperationId: input.operationId,
          expectedCanonicalHash: input.expectedCanonicalHash,
          worktreeId: input.worktreeId,
          requestFingerprint: input.requestFingerprint,
        },
        (goal, intent, actor) => {
          const durableCurrent = readWorktreeRecord(this.paths as ZigrixPaths, input.worktreeId);
          this.assertExpected(durableCurrent, input.expectedCanonicalHash, 'supersedeStaleCleanup');
          const newAuthorization = mutationOperationReference(intent, actor);
          this.assertLiveCoordinatorRecord(goal, newAuthorization);
          const blockedAt = this.now();
          const attempts = [...(durableCurrent!.cleanupAttempts ?? [])];
          const prior = attempts.at(-1);
          if (prior === undefined || prior.status !== 'pending') {
            throw new WorktreeManagerError('authority_rejected', 'an active cleanup effect claim cannot be superseded');
          }
          const staleBlock = {
            code: 'coordinator_authorization_stale' as const,
            detail: 'cleanup attempt was fenced by a newer live Coordinator binding',
            blockedAt,
          };
          attempts[attempts.length - 1] = { ...prior, status: 'blocked', block: staleBlock };
          attempts.push({
            attemptGeneration: prior.attemptGeneration + 1,
            effectGeneration: prior.effectGeneration + 1,
            authorization: newAuthorization,
            expectedCanonicalHash: input.expectedCanonicalHash,
            requestFingerprint: input.requestFingerprint,
            claimHash: null,
            retainedRef: null,
            retainedTarget: null,
            observedHead: null,
            gitWorktreeId: null,
            effectIdentity: null,
            effectReceipt: null,
            status: 'pending',
            block: null,
          });
          const pending = validateWorktreeRecord({
            ...durableCurrent!,
            cleanupAuthorizedBy: newAuthorization,
            cleanupAttempts: attempts,
            updatedAt: Date.parse(durableCurrent!.updatedAt) >= Date.parse(blockedAt)
              ? durableCurrent!.updatedAt
              : blockedAt,
          }, 'worktreeAuthority.cleanupStaleSuperseded');
          return {
            goal: nextWorktreeGoalRevision(goal, pending.updatedAt),
            childWrites: [buildWorktreeChildWrite(pending, durableCurrent)],
            result: worktreeJson({ worktreeId: pending.worktreeId, lifecycle: pending.lifecycle }),
            event: {
              type: 'worktree_cleanup_stale_superseded',
              worktreeId: pending.worktreeId,
              logicalOperationId: input.operationId,
              priorOperationId: oldAuthorization.operationId,
            },
          };
        },
      );
      const state = this.state(input.worktreeId);
      const persistedAuthorization = state.record.cleanupAuthorizedBy;
      if (persistedAuthorization?.operationId !== input.operationId) {
        throw new WorktreeManagerError('authority_rejected', 'replacement cleanup attempt did not commit');
      }
      return { ...state, verifiedAuthorization: persistedAuthorization };
    }
    if (
      ['cleaned', 'cleanup_blocked'].includes(current.lifecycle)
      && latest !== undefined
      && ['cleaned', 'blocked'].includes(latest.status)
      && latest.authorization.operationId === input.operationId
      && latest.requestFingerprint === input.requestFingerprint
      && this.coordinator.getOutcome(current.ownership.goalId, input.operationId)?.status === 'committed'
    ) {
      return { ...this.state(input.worktreeId), verifiedAuthorization: latest.authorization };
    }
    if (current.lifecycle === 'cleanup_pending') {
      const authorization = current.cleanupAuthorizedBy;
      if (
        authorization?.operationId !== input.operationId
        || authorization.allowedOperation !== 'authorize_cleanup'
        || latest?.authorization.operationId !== input.operationId
        || latest?.requestFingerprint !== input.requestFingerprint
      ) {
        throw new WorktreeManagerError('authority_rejected', 'cleanup intent has different canonical authority');
      }
      if (latest?.status !== 'effect_claimed') this.assertLiveCoordinator(current.ownership.goalId, authorization);
      const state = this.state(input.worktreeId);
      if (this.coordinator.getOutcome(current.ownership.goalId, input.operationId)?.status !== 'committed') {
        throw new WorktreeManagerError('authority_rejected', 'cleanup pending intent lacks its exact committed operation');
      }
      return { ...state, verifiedAuthorization: authorization };
    }

    this.assertExpected(current, input.expectedCanonicalHash, 'verifyCleanupPending');
    if (!['ready', 'in_use', 'cleanup_blocked'].includes(current.lifecycle)) {
      throw new WorktreeManagerError('authority_rejected', 'worktree lifecycle cannot enter cleanup_pending');
    }
    this.commit(
      input.operationId,
      current.ownership.goalId,
      'authorize_cleanup',
      {
        kind: 'worktree_cleanup_pending',
        logicalOperationId: input.operationId,
        expectedCanonicalHash: input.expectedCanonicalHash,
        worktreeId: input.worktreeId,
        requestFingerprint: input.requestFingerprint,
        priorAttemptCount: current.cleanupAttempts?.length ?? 0,
      },
      (goal, intent, actor) => {
        const durableCurrent = readWorktreeRecord(this.paths as ZigrixPaths, input.worktreeId);
        this.assertExpected(durableCurrent, input.expectedCanonicalHash, 'verifyCleanupPending');
        const authorization = mutationOperationReference(intent, actor);
        this.assertLiveCoordinatorRecord(goal, authorization);
        const observedAt = this.now();
        const attempts = [...(durableCurrent!.cleanupAttempts ?? []), {
          attemptGeneration: (durableCurrent!.cleanupAttempts?.at(-1)?.attemptGeneration ?? 0) + 1,
          effectGeneration: (durableCurrent!.cleanupAttempts?.at(-1)?.effectGeneration ?? 0) + 1,
          authorization,
          expectedCanonicalHash: input.expectedCanonicalHash,
          requestFingerprint: input.requestFingerprint,
          claimHash: null,
          retainedRef: null,
          retainedTarget: null,
          observedHead: null,
          gitWorktreeId: null,
          effectIdentity: null,
          effectReceipt: null,
          status: 'pending' as const,
          block: null,
        }];
        const pending = validateWorktreeRecord({
          ...durableCurrent!,
          lifecycle: 'cleanup_pending',
          cleanupAuthorizedBy: authorization,
          cleanupBlock: null,
          cleanupAttempts: attempts,
          updatedAt: Date.parse(durableCurrent!.updatedAt) >= Date.parse(observedAt)
            ? durableCurrent!.updatedAt
            : observedAt,
        }, 'worktreeAuthority.cleanupPending');
        return {
          goal: nextWorktreeGoalRevision(goal, pending.updatedAt),
          childWrites: [buildWorktreeChildWrite(pending, durableCurrent)],
          result: worktreeJson({ worktreeId: pending.worktreeId, lifecycle: pending.lifecycle }),
          event: {
            type: 'worktree_cleanup_pending',
            worktreeId: pending.worktreeId,
            logicalOperationId: input.operationId,
          },
        };
      },
    );
    const state = this.state(input.worktreeId);
    const persistedAuthorization = state.record.cleanupAuthorizedBy;
    if (
      state.record.lifecycle !== 'cleanup_pending'
      || persistedAuthorization === null
      || state.record.cleanupAttempts?.at(-1)?.authorization.operationId !== input.operationId
    ) {
      throw new WorktreeManagerError('authority_rejected', 'cleanup pending intent did not commit');
    }
    this.assertLiveCoordinator(state.record.ownership.goalId, persistedAuthorization);
    return { ...state, verifiedAuthorization: persistedAuthorization };
  }

  claimCleanupEffect(input: Readonly<{
    operationId: string;
    expectedCanonicalHash: string;
    worktreeId: string;
    requestFingerprint: string;
    retainedRef: string;
    retainedTarget: string;
    observedHead: string;
    gitWorktreeId: string;
    effectGeneration: number;
    claimHash: string;
    effectIdentity: CleanupEffectIdentity;
  }>): VerifiedCleanupEffectState {
    const current = readWorktreeRecord(this.paths as ZigrixPaths, input.worktreeId);
    this.assertExpected(current, input.expectedCanonicalHash, 'claimCleanupEffect');
    const authorization = current?.cleanupAuthorizedBy;
    const latest = current?.cleanupAttempts?.at(-1);
    if (
      current === null
      || current.lifecycle !== 'cleanup_pending'
      || authorization == null
      || authorization.operationId !== input.operationId
      || latest?.status !== 'pending'
      || !sameCanonicalValue(latest.authorization, authorization)
      || latest.requestFingerprint !== input.requestFingerprint
      || latest.effectGeneration !== input.effectGeneration
    ) {
      throw new WorktreeManagerError('authority_rejected', 'cleanup effect claim requires the exact pending attempt');
    }
    this.assertLiveCoordinator(current.ownership.goalId, authorization);
    const operationId = worktreeAuthorityOperationId(input.operationId, 'cleanup-effect-claim', input.worktreeId);
    this.commit(
      operationId,
      current.ownership.goalId,
      'authorize_cleanup',
      {
        kind: 'worktree_cleanup_effect_claim',
        logicalOperationId: input.operationId,
        worktreeId: input.worktreeId,
        expectedCanonicalHash: input.expectedCanonicalHash,
        requestFingerprint: input.requestFingerprint,
        claimHash: input.claimHash,
        retainedRef: input.retainedRef,
        retainedTarget: input.retainedTarget,
        observedHead: input.observedHead,
        gitWorktreeId: input.gitWorktreeId,
        effectGeneration: input.effectGeneration,
        effectIdentity: worktreeJson(input.effectIdentity),
        attemptGeneration: latest.attemptGeneration,
      },
      (goal, durableIntent) => {
        const payload = durableIntent.payload as Record<string, JsonValue>;
        if (typeof payload.worktreeId !== 'string') {
          throw new WorktreeManagerError('authority_rejected', 'durable cleanup claim worktree identity is missing');
        }
        const durableCurrent = readWorktreeRecord(this.paths as ZigrixPaths, payload.worktreeId);
        this.assertExpected(
          durableCurrent,
          payload.expectedCanonicalHash as string,
          'claimCleanupEffect',
        );
        const durablePayload = durableIntent.payload as Record<string, JsonValue>;
        const durableAuthorization = durableCurrent?.cleanupAuthorizedBy;
        const durableAttempt = durableCurrent?.cleanupAttempts?.at(-1);
        if (
          durableAuthorization === null
          || durableAuthorization === undefined
          || durableAttempt?.status !== 'pending'
          || durablePayload.attemptGeneration !== durableAttempt.attemptGeneration
          || durablePayload.effectGeneration !== durableAttempt.effectGeneration
          || durablePayload.requestFingerprint !== durableAttempt.requestFingerprint
          || typeof durablePayload.claimHash !== 'string'
          || durablePayload.effectIdentity === null
          || typeof durablePayload.effectIdentity !== 'object'
          || typeof durablePayload.retainedRef !== 'string'
          || typeof durablePayload.retainedTarget !== 'string'
          || typeof durablePayload.observedHead !== 'string'
          || typeof durablePayload.gitWorktreeId !== 'string'
        ) {
          throw new WorktreeManagerError('authority_rejected', 'durable cleanup effect claim payload is incomplete');
        }
        this.assertLiveCoordinatorRecord(goal, durableAuthorization);
        const attempts = [...durableCurrent!.cleanupAttempts!];
        attempts[attempts.length - 1] = {
          ...durableAttempt,
          requestFingerprint: String(durablePayload.requestFingerprint),
          claimHash: String(durablePayload.claimHash),
          retainedRef: durablePayload.retainedRef,
          retainedTarget: durablePayload.retainedTarget,
          observedHead: durablePayload.observedHead,
          gitWorktreeId: durablePayload.gitWorktreeId,
          effectIdentity: durablePayload.effectIdentity as unknown as CleanupEffectIdentity,
          status: 'effect_claimed',
        };
        const claimed = validateWorktreeRecord({
          ...durableCurrent!,
          cleanupAttempts: attempts,
          updatedAt: durableCurrent!.updatedAt,
        }, 'worktreeAuthority.cleanupEffectClaim');
        const persistedClaim = claimed.cleanupAttempts!.at(-1)!;
        if (
          persistedClaim.claimHash === null
          || persistedClaim.effectIdentity === null
          || persistedClaim.retainedRef === null
          || persistedClaim.retainedTarget === null
          || persistedClaim.observedHead === null
          || cleanupClaimHash({
            operationId: String(durablePayload.logicalOperationId),
            worktreeId: claimed.worktreeId,
            expectedCanonicalHash: persistedClaim.expectedCanonicalHash,
            requestFingerprint: persistedClaim.requestFingerprint,
            attemptGeneration: persistedClaim.attemptGeneration,
            effectGeneration: persistedClaim.effectGeneration,
            retainedRef: persistedClaim.retainedRef,
            retainedTarget: persistedClaim.retainedTarget,
            observedHead: persistedClaim.observedHead,
            effectIdentity: persistedClaim.effectIdentity,
          }) !== persistedClaim.claimHash
        ) {
          throw new WorktreeManagerError('authority_rejected', 'durable cleanup claim hash differs from its immutable fields');
        }
        return {
          goal: nextWorktreeGoalRevision(goal, claimed.updatedAt),
          childWrites: [buildWorktreeChildWrite(claimed, durableCurrent)],
          result: worktreeJson({ worktreeId: claimed.worktreeId, attemptGeneration: durablePayload.attemptGeneration }),
          event: {
            type: 'worktree_cleanup_effect_claimed',
            worktreeId: claimed.worktreeId,
            logicalOperationId: String(durablePayload.logicalOperationId),
            attemptGeneration: Number(durablePayload.attemptGeneration),
          },
        };
      },
    );
    return this.verifyCleanupEffect({
      operationId: input.operationId,
      expectedCanonicalHash: this.state(input.worktreeId).canonicalHash,
      worktreeId: input.worktreeId,
      requestFingerprint: input.requestFingerprint,
      claimHash: input.claimHash,
      effectGeneration: input.effectGeneration,
    });
  }

  verifyCleanupEffect(input: Readonly<{
    operationId: string;
    expectedCanonicalHash: string;
    worktreeId: string;
    requestFingerprint: string;
    claimHash: string;
    effectGeneration: number;
  }>): VerifiedCleanupEffectState {
    this.coordinator.assertWorktreeCompletionApproved(input.worktreeId);
    const state = this.state(input.worktreeId);
    if (state.canonicalHash !== input.expectedCanonicalHash) {
      throw new WorktreeManagerError('authority_rejected', 'cleanup effect claim canonical hash changed');
    }
    const authorization = state.record.cleanupAuthorizedBy;
    const attempt = state.record.cleanupAttempts?.at(-1);
    if (
      state.record.lifecycle !== 'cleanup_pending'
      || authorization == null
      || authorization.operationId !== input.operationId
      || attempt?.status !== 'effect_claimed'
      || !sameCanonicalValue(attempt.authorization, authorization)
      || attempt.requestFingerprint !== input.requestFingerprint
      || attempt.claimHash !== input.claimHash
      || attempt.effectGeneration !== input.effectGeneration
    ) {
      throw new WorktreeManagerError('authority_rejected', 'exact active cleanup effect claim is absent');
    }
    if (
      attempt.effectIdentity === null
      || attempt.retainedRef === null
      || attempt.retainedTarget === null
      || attempt.observedHead === null
      || cleanupClaimHash({
        operationId: input.operationId,
        worktreeId: input.worktreeId,
        expectedCanonicalHash: attempt.expectedCanonicalHash,
        requestFingerprint: attempt.requestFingerprint,
        attemptGeneration: attempt.attemptGeneration,
        effectGeneration: attempt.effectGeneration,
        retainedRef: attempt.retainedRef,
        retainedTarget: attempt.retainedTarget,
        observedHead: attempt.observedHead,
        effectIdentity: attempt.effectIdentity,
      }) !== input.claimHash
    ) {
      throw new WorktreeManagerError('authority_rejected', 'cleanup effect claim hash is not authentic');
    }
    // The immutable effect claim survives Coordinator replacement.
    const claimOperationId = worktreeAuthorityOperationId(input.operationId, 'cleanup-effect-claim', input.worktreeId);
    if (this.coordinator.getOutcome(state.record.ownership.goalId, claimOperationId)?.status !== 'committed') {
      throw new WorktreeManagerError('authority_rejected', 'cleanup effect claim lacks its committed authority operation');
    }
    const recoveryOnly = this.authenticateCleanupRecovery(state);
    return { ...state, verifiedAuthorization: authorization, attempt, recoveryOnly };
  }

  completeCleanup(input: Readonly<{
    operationId: string;
    expectedCanonicalHash: string;
    observed: WorktreeRecord;
    physicalReceipt: CleanupEffectReceipt;
    assertEffectPostcondition: () => void;
  }>): CanonicalWorktreeState {
    const observed = validateWorktreeRecord(input.observed, 'worktreeAuthority.completeCleanup.observed');
    const current = readWorktreeRecord(this.paths as ZigrixPaths, observed.worktreeId);
    this.assertExpected(current, input.expectedCanonicalHash, 'completeCleanup');
    const authorization = current?.cleanupAuthorizedBy;
    const attempt = current?.cleanupAttempts?.at(-1);
    if (
      current === null
      || current.lifecycle !== 'cleanup_pending'
      || authorization == null
      || authorization.operationId !== input.operationId
      || attempt?.status !== 'effect_claimed'
      || !['cleaned', 'cleanup_blocked'].includes(observed.lifecycle)
      || attempt.claimHash === null
      || attempt.effectReceipt !== null
      || !sameCanonicalValue(
        observed.cleanupAttempts?.at(-1)?.effectReceipt,
        input.physicalReceipt,
      )
    ) {
      throw new WorktreeManagerError('authority_rejected', 'cleanup completion requires the exact active effect claim');
    }
    this.authenticateCleanupRecovery(this.state(observed.worktreeId));
    // Dedicated completion authority, not historical claim-owner liveness,
    // authorizes terminal reconciliation.
    const observedSha256 = canonicalHash(observed);
    const physicalReceiptSha256 = sha256(JSON.stringify(input.physicalReceipt));
    const completionPayload = worktreeJson({
      kind: 'worktree_cleanup_completed',
      logicalOperationId: input.operationId,
      worktreeId: observed.worktreeId,
      expectedCanonicalHash: input.expectedCanonicalHash,
      claimHash: attempt.claimHash,
      requestFingerprint: attempt.requestFingerprint,
      observedSha256,
      observedContent: `${JSON.stringify(observed, null, 2)}\n`,
      attemptGeneration: attempt.attemptGeneration,
      effectGeneration: attempt.effectGeneration,
      physicalReceipt: worktreeJson(input.physicalReceipt),
      physicalReceiptSha256,
    });
    const operationId = worktreeAuthorityOperationId(
      input.operationId,
      `cleanup-complete-${attempt.effectGeneration}-${attempt.claimHash}-${observed.lifecycle}-${physicalReceiptSha256}-${observedSha256}`,
      observed.worktreeId,
    );
    this.commit(
      operationId,
      observed.ownership.goalId,
      'complete_cleanup',
      completionPayload,
      (goal, durableIntent) => {
        const payload = durableIntent.payload as Record<string, JsonValue>;
        if (typeof payload.observedContent !== 'string') {
          throw new WorktreeManagerError('authority_rejected', 'durable cleanup completion child bytes are missing');
        }
        const plannedObserved = validateWorktreeRecord(
          JSON.parse(payload.observedContent),
          'worktreeAuthority.durableCleanupCompletion.observed',
        );
        const durableCurrent = readWorktreeRecord(this.paths as ZigrixPaths, plannedObserved.worktreeId);
        this.assertExpected(durableCurrent, payload.expectedCanonicalHash as string, 'completeCleanup');
        const durableAuthorization = durableCurrent?.cleanupAuthorizedBy;
        const durableAttempt = durableCurrent?.cleanupAttempts?.at(-1);
        if (
          durableAuthorization === null
          || durableAuthorization === undefined
          || durableAttempt?.status !== 'effect_claimed'
          || payload.attemptGeneration !== durableAttempt.attemptGeneration
          || payload.effectGeneration !== durableAttempt.effectGeneration
          || payload.claimHash !== durableAttempt.claimHash
          || payload.requestFingerprint !== durableAttempt.requestFingerprint
          || payload.physicalReceiptSha256 !== sha256(JSON.stringify(
            plannedObserved.cleanupAttempts?.at(-1)?.effectReceipt,
          ) ?? '')
          || !sameCanonicalValue(payload.physicalReceipt, plannedObserved.cleanupAttempts?.at(-1)?.effectReceipt)
          || payload.observedSha256 !== canonicalHash(plannedObserved)
        ) {
          throw new WorktreeManagerError('authority_rejected', 'cleanup completion bytes differ from durable effect claim');
        }
        // MutationCoordinator's authenticated complete_cleanup ingress is the
        // durable completion authority and remains replayable after takeover.
        input.assertEffectPostcondition();
        return {
          goal: nextWorktreeGoalRevision(goal, plannedObserved.updatedAt),
          childWrites: [buildWorktreeChildWrite(plannedObserved, durableCurrent)],
          result: worktreeJson({ worktreeId: plannedObserved.worktreeId, lifecycle: plannedObserved.lifecycle }),
          event: {
            type: 'worktree_cleanup_completed',
            worktreeId: plannedObserved.worktreeId,
            lifecycle: plannedObserved.lifecycle,
            logicalOperationId: String(payload.logicalOperationId),
            attemptGeneration: Number(payload.attemptGeneration),
          },
        };
      },
      input.assertEffectPostcondition,
      completionPayload,
    );
    return this.state(observed.worktreeId);
  }

  recoverCleanupCompletion(input: Readonly<{
    operationId: string;
    observed: WorktreeRecord;
    physicalReceipt: CleanupEffectReceipt;
    assertEffectPostcondition: () => void;
  }>): CanonicalWorktreeState {
    const observed = validateWorktreeRecord(input.observed, 'worktreeAuthority.recoverCleanupCompletion.observed');
    const attempt = observed.cleanupAttempts?.at(-1);
    if (
      !['cleaned', 'cleanup_blocked'].includes(observed.lifecycle)
      || attempt === undefined
      || !['cleaned', 'blocked'].includes(attempt.status)
      || attempt.authorization.operationId !== input.operationId
      || attempt.claimHash === null
      || attempt.effectReceipt === null
      || !sameCanonicalValue(attempt.effectReceipt, input.physicalReceipt)
    ) {
      throw new WorktreeManagerError(
        'authority_rejected',
        'cleanup completion recovery requires the exact terminal receipt-bound attempt',
      );
    }
    this.authenticateCleanupRecovery(this.state(observed.worktreeId));
    const observedContent = `${JSON.stringify(observed, null, 2)}\n`;
    const observedSha256 = sha256(observedContent);
    const physicalReceiptSha256 = sha256(JSON.stringify(input.physicalReceipt));
    const completionOperationId = worktreeAuthorityOperationId(
      input.operationId,
      `cleanup-complete-${attempt.effectGeneration}-${attempt.claimHash}-${observed.lifecycle}-${physicalReceiptSha256}-${observedSha256}`,
      observed.worktreeId,
    );
    let recoveryChecked = false;
    this.coordinator.recoverGoalWithPostcondition(
      this.#cleanupAuthorityToken,
      observed.ownership.goalId,
      (binding) => {
        recoveryChecked = true;
        if (
          binding.operationId !== completionOperationId
          || binding.payload === null
          || typeof binding.payload !== 'object'
          || Array.isArray(binding.payload)
        ) {
          return false;
        }
        const payload = binding.payload as Record<string, JsonValue>;
        if (typeof payload.expectedCanonicalHash !== 'string' || !HASH_PATTERN.test(payload.expectedCanonicalHash)) {
          return false;
        }
        const expectedPayload = worktreeJson({
          kind: 'worktree_cleanup_completed',
          logicalOperationId: input.operationId,
          worktreeId: observed.worktreeId,
          expectedCanonicalHash: payload.expectedCanonicalHash,
          claimHash: attempt.claimHash,
          requestFingerprint: attempt.requestFingerprint,
          observedSha256,
          observedContent,
          attemptGeneration: attempt.attemptGeneration,
          effectGeneration: attempt.effectGeneration,
          physicalReceipt: worktreeJson(input.physicalReceipt),
          physicalReceiptSha256,
        });
        if (
          !sameCanonicalValue(binding.payload, expectedPayload)
          || binding.payloadHash !== sha256(JSON.stringify(expectedPayload))
          || binding.physicalReceiptSha256 !== physicalReceiptSha256
          || binding.observedSha256 !== observedSha256
        ) return false;
        try {
          input.assertEffectPostcondition();
          return true;
        } catch {
          return false;
        }
      },
    );
    if (!recoveryChecked) input.assertEffectPostcondition();
    return this.state(observed.worktreeId);
  }
  private authenticateCleanupRecovery(state: CanonicalWorktreeState): boolean {
    const attempt = state.record.cleanupAttempts!.at(-1)!;
    const goal = this.goal(state.record.ownership.goalId);
    const operationId = worktreeAuthorityOperationId(
      attempt.authorization.operationId,
      `cleanup-recovery-lease-${attempt.effectGeneration}-${attempt.claimHash}-${randomBytes(16).toString('hex')}`,
      state.record.worktreeId,
    );
    const actor = this.capabilityProvider.issue({
      operationId, goalId: goal.goalId, allowedOperation: 'complete_cleanup', expectedGoalRevision: goal.revision,
    });
    return this.coordinator.verifyCleanupRecoveryAuthority(this.#cleanupAuthorityToken, {
      worktreeId: state.record.worktreeId, canonicalHash: state.canonicalHash, operationId,
    }, actor);
  }

  private assertLiveCoordinator(goalId: string, authorization: OperationReference): void {
    this.assertLiveCoordinatorRecord(this.goal(goalId), authorization);
  }

  private assertLiveCoordinatorRecord(goal: Readonly<GoalRecord>, authorization: OperationReference): void {
    if (
      authorization.actor.actorKind !== 'coordinator'
      || goal.coordinatorBinding.coordinatorAgentId === null
      || goal.coordinatorBinding.coordinatorAgentId !== authorization.actor.principalId
      || goal.coordinatorBinding.bindingGeneration !== authorization.actor.bindingGeneration
    ) {
      throw new WorktreeManagerError(
        'authority_rejected',
        'cleanup authority does not match the current live Coordinator principal and generation',
      );
    }
  }


  private commit(
    operationId: string,
    goalId: string,
    allowedOperation: ControlPlaneOperation,
    payload: JsonValue,
    planner: MutationPlanner,
    recoveryGuard: () => void = () => undefined,
    expectedCleanupPayload: JsonValue | null = null,
  ): void {
    if (allowedOperation === 'complete_cleanup') {
      if (expectedCleanupPayload === null) {
        throw new WorktreeManagerError(
          'authority_rejected',
          'cleanup completion recovery requires exact durable payload authority',
        );
      }
      this.coordinator.recoverGoalWithPostcondition(
        this.#cleanupAuthorityToken,
        goalId,
        (binding) => {
          if (!sameCanonicalValue(binding.payload, expectedCleanupPayload)) return false;
          try {
            recoveryGuard();
            return true;
          } catch {
            return false;
          }
        },
      );
    } else {
      recoveryGuard();
      this.coordinator.recoverGoal(goalId);
    }
    recoveryGuard();
    const prior = this.coordinator.getOutcome(goalId, operationId);
    if (prior?.status === 'committed') return;
    recoveryGuard();
    const resumed = (
      allowedOperation === 'complete_cleanup'
        ? this.coordinator.drainVerifiedCleanup(
            this.#cleanupAuthorityToken,
            goalId,
            planner,
            operationId,
          )
        : this.coordinator.drainGoal(goalId, planner, operationId)
    ).find((candidate) => candidate.operationId === operationId);
    if (resumed !== undefined) {
      if (resumed.status !== 'committed') {
        throw new MutationCoordinatorError(
          'planned_goal_invalid',
          `Worktree authority operation ${operationId} did not commit: ${resumed.code ?? 'unresolved'}`,
        );
      }
      return;
    }
    recoveryGuard();
    const expectedGoalRevision = this.goal(goalId).revision;
    const actor: ActorContext = this.capabilityProvider.issue({
      operationId,
      goalId,
      allowedOperation,
      expectedGoalRevision,
    });
    const request = { operationId, goalId, allowedOperation, expectedGoalRevision, payload };
    const submission = allowedOperation === 'complete_cleanup'
      ? this.coordinator.submitVerifiedCleanup(this.#cleanupAuthorityToken, request, actor)
      : this.coordinator.submit(request, actor);
    recoveryGuard();
    let outcome = submission.outcome;
    if (outcome === undefined) {
      outcome = (
        allowedOperation === 'complete_cleanup'
          ? this.coordinator.drainVerifiedCleanup(
              this.#cleanupAuthorityToken,
              goalId,
              planner,
              operationId,
            )
          : this.coordinator.drainGoal(goalId, planner, operationId)
      ).find((candidate) => candidate.operationId === operationId);
    }
    recoveryGuard();
    outcome ??= this.coordinator.getOutcome(goalId, operationId) ?? undefined;
    if (outcome?.status !== 'committed') {
      throw new MutationCoordinatorError(
        'planned_goal_invalid',
        `Worktree authority operation ${operationId} did not commit: ${outcome?.code ?? 'unresolved'}`,
      );
    }
  }

  private goal(goalId: string): GoalRecord {
    const goal = readGoalRecord(this.paths as ZigrixPaths, goalId);
    if (goal === null) throw new MutationCoordinatorError('goal_not_found', `Goal ${goalId} does not exist`);
    return goal;
  }

  private state(worktreeId: string): CanonicalWorktreeState {
    const record = readWorktreeRecord(this.paths as ZigrixPaths, worktreeId);
    if (record === null) throw new WorktreeManagerError('authority_rejected', 'canonical worktree is missing');
    return { record, canonicalHash: canonicalHash(record) };
  }

  private assertExpected(
    current: WorktreeRecord | null,
    expected: ExpectedCanonicalHash,
    operation: string,
  ): void {
    const actual = current === null ? null : canonicalHash(current);
    if (actual !== expected) {
      throw new WorktreeManagerError('preflight_stale', `${operation} expected canonical hash changed`);
    }
  }

  private now(): string {
    const now = this.clock.now();
    if (typeof now !== 'string' || !Number.isFinite(Date.parse(now))) {
      throw new WorktreeManagerError('authority_rejected', 'authority clock returned an invalid timestamp');
    }
    return new Date(Date.parse(now)).toISOString();
  }
}
