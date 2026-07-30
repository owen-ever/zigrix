import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { acquireDirectoryLock, type LockHandle } from '../state/task-store.js';
import type { RoomBase, RoomRepository, RoomWorktree } from './rooms/manifest.js';

const LOCK_WAIT_MS = 5_000;
const LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4));

export type RepositoryDetails = RoomRepository;
export type RoomWorktreeHandoff = { repo: RoomRepository; base: RoomBase; worktree: RoomWorktree };
export type WorktreeOrphan = { kind: 'orphan_manifest' | 'orphan_worktree'; path: string; roomId?: string };
export class BaseRefResolutionError extends Error {
  readonly code = 'base_ref_unresolvable';

  constructor(readonly ref: string, options?: ErrorOptions) {
    super(`Base ref does not resolve to a commit: ${ref}`, options);
    this.name = 'BaseRefResolutionError';
  }
}

function resolveBaseRef(repoPath: string, ref: string): string {
  try {
    return git(repoPath, ['rev-parse', '--verify', `${ref}^{commit}`]);
  } catch (error) {
    throw new BaseRefResolutionError(ref, { cause: error });
  }
}

function git(cwd: string, args: string[]): string {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (error) {
    const detail = (error as { stderr?: Buffer | string }).stderr;
    throw new Error(`git ${args.join(' ')} failed: ${String(detail ?? error).trim()}`);
  }
}
function existingBranchRef(cwd: string, branch: string): string | undefined {
  const ref = `refs/heads/${branch}`;
  try {
    execFileSync('git', ['-C', cwd, 'show-ref', '--verify', '--quiet', ref], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    if ((error as { status?: unknown }).status === 1) return undefined;
    throw error;
  }
  return git(cwd, ['rev-parse', '--verify', ref]);
}

function isBusy(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'pending_commit_conflict' && error.message.startsWith('Lock is busy:');
}

/** Serializes all worktree mutations sharing one git common directory. */
export function acquireRepositoryLock(commonDir: string, operationId: string): LockHandle {
  const lockPath = path.join(commonDir, 'zigrix-worktree.lock');
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try { return acquireDirectoryLock(lockPath, operationId); } catch (error) {
      if (!isBusy(error) || Date.now() >= deadline) throw error;
      Atomics.wait(LOCK_SLEEP, 0, 0, 5);
    }
  }
}

export function repositoryDetails(repoPath: string): RepositoryDetails {
  const commonOutput = git(repoPath, ['rev-parse', '--git-common-dir']);
  const commonDir = fs.realpathSync(path.resolve(repoPath, commonOutput));
  const originUrl = (() => {
    try { return git(repoPath, ['remote', 'get-url', 'origin']); } catch { return undefined; }
  })();
  return {
    commonDir,
    identity: crypto.createHash('sha256').update(commonDir).digest('hex'),
    ...(originUrl ? { originUrl } : {}),
  };
}

export function roomBranch(taskId: string, roomId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(taskId) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(roomId)) {
    throw new Error('taskId and roomId must be safe path segments');
  }
  return `zigrix/${taskId}/${roomId}`;
}

function primaryWorktreeRoot(repoPath: string): string {
  const firstEntry = git(repoPath, ['worktree', 'list', '--porcelain']).split('\n\n')[0];
  const worktreeLine = firstEntry?.split('\n').find((line) => line.startsWith('worktree '));
  if (!worktreeLine) throw new Error(`Unable to determine primary worktree for ${repoPath}`);
  return fs.realpathSync(worktreeLine.slice('worktree '.length));
}

function defaultWorktreePath(repoRoot: string, repo: RepositoryDetails, taskId: string, roomId: string): string {
  return path.join(path.dirname(repoRoot), '.zigrix-worktrees', repo.identity.slice(0, 16), taskId, roomId);
}

function isInside(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function explicitWorktreePathIsUnsafe(worktreePath: string, repoRoot: string): boolean {
  if (isInside(worktreePath, repoRoot)) return true;
  for (let current = worktreePath;; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, '.git'))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
  }
}

function verifyLinkedWorktree(repo: RepositoryDetails, worktreePath: string, branch: string, baseSha?: string): void {
  if (!fs.lstatSync(path.join(worktreePath, '.git')).isFile()) throw new Error(`Worktree is not a linked checkout: ${worktreePath}`);
  const commonDir = fs.realpathSync(path.resolve(worktreePath, git(worktreePath, ['rev-parse', '--git-common-dir'])));
  if (commonDir !== repo.commonDir) throw new Error(`Worktree belongs to a different repository: ${worktreePath}`);
  if (git(worktreePath, ['branch', '--show-current']) !== branch) throw new Error(`Worktree branch does not match ${branch}`);
  if (baseSha !== undefined && git(worktreePath, ['rev-parse', 'HEAD']) !== baseSha) throw new Error(`Worktree HEAD does not match base ${baseSha}`);
}

export type CreateRoomWorktreeInput = {
  repoPath: string;
  taskId: string;
  roomId: string;
  baseRef?: string;
  worktreePath?: string;
  createdAt?: string;
};

/** Creates (or verifies) the sole room worktree, pinned to an immutable base commit. */
export function createRoomWorktree(input: CreateRoomWorktreeInput): RoomWorktreeHandoff {
  const repo = repositoryDetails(input.repoPath);
  const branch = roomBranch(input.taskId, input.roomId);
  const baseRef = input.baseRef ?? 'HEAD';
  const repoRoot = primaryWorktreeRoot(input.repoPath);
  const worktreePath = path.resolve(input.worktreePath ?? defaultWorktreePath(repoRoot, repo, input.taskId, input.roomId));
  if (input.worktreePath !== undefined && explicitWorktreePathIsUnsafe(worktreePath, repoRoot)) {
    throw new Error(`Explicit worktree path must be outside existing checkouts: ${worktreePath}`);
  }
  const lock = acquireRepositoryLock(repo.commonDir, `worktree-${process.pid}-${Date.now()}-${Math.random()}`);
  try {
    if (fs.existsSync(worktreePath)) {
      const base: RoomBase = { sha: resolveBaseRef(input.repoPath, baseRef), ref: baseRef };
      verifyLinkedWorktree(repo, worktreePath, branch, base.sha);
      return { repo, base, worktree: { path: worktreePath, branch, createdAt: input.createdAt ?? new Date().toISOString() } };
    }

    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    const existingBranch = existingBranchRef(input.repoPath, branch);
    const base: RoomBase = { sha: resolveBaseRef(input.repoPath, baseRef), ref: baseRef };
    if (existingBranch !== undefined && existingBranch !== base.sha) throw new Error(`Existing branch does not match base for room ${input.roomId}`);
    git(input.repoPath, existingBranch === undefined
      ? ['worktree', 'add', '--no-checkout', '-b', branch, worktreePath, base.sha]
      : ['worktree', 'add', '--no-checkout', worktreePath, branch]);
    git(worktreePath, ['checkout', branch]);
    verifyLinkedWorktree(repo, worktreePath, branch, base.sha);
    return { repo, base, worktree: { path: worktreePath, branch, createdAt: input.createdAt ?? new Date().toISOString() } };
  } finally { lock.release(); }
}

/** Refuses dirty, foreign, or unowned worktrees; this never merges, pushes, or force-removes. */
export function cleanupRoomWorktree(
  repoPath: string,
  worktreePath: string,
  expected: { branch: string; identity: string },
): boolean {
  const repo = repositoryDetails(repoPath);
  const resolved = path.resolve(worktreePath);
  const lock = acquireRepositoryLock(repo.commonDir, `worktree-cleanup-${process.pid}-${Date.now()}-${Math.random()}`);
  try {
    if (!fs.existsSync(resolved) || expected.identity !== repo.identity) return false;
    try { verifyLinkedWorktree(repo, resolved, expected.branch); } catch { return false; }
    if (git(resolved, ['status', '--porcelain']) !== '') return false;
    try { git(resolved, ['rev-parse', '--verify', 'HEAD^{commit}']); } catch { return false; }
    git(repoPath, ['worktree', 'remove', resolved]);
    return true;
  } finally { lock.release(); }
}

/** Reports only non-destructive manifest/worktree mismatches. */
export function classifyWorktreeOrphans(repoPath: string, manifests: Array<{ roomId: string; worktree?: { path?: string } }>): WorktreeOrphan[] {
  const repo = repositoryDetails(repoPath);
  const declared = new Map(manifests.filter((manifest) => manifest.worktree?.path).map((manifest) => [path.resolve(manifest.worktree!.path!), manifest.roomId]));
  const result: WorktreeOrphan[] = [];
  for (const [worktreePath, roomId] of declared) if (!fs.existsSync(worktreePath)) result.push({ kind: 'orphan_manifest', path: worktreePath, roomId });
  const entries = git(repoPath, ['worktree', 'list', '--porcelain']).split('\n\n');
  for (const entry of entries) {
    const line = entry.split('\n').find((value) => value.startsWith('worktree '));
    if (!line) continue;
    const worktreePath = path.resolve(line.slice('worktree '.length));
    if (worktreePath !== path.resolve(repoPath) && !declared.has(worktreePath)) result.push({ kind: 'orphan_worktree', path: worktreePath });
  }
  return result;
}
