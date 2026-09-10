import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import type { OperationReference } from '../src/state/control-plane-schema.js';
import {
  ActorContextAuthority,
  deriveActorAuthorityFloorFile,
} from '../src/state/actor-context.js';
import {
  buildWorktreeRecord,
  validateWorktreeRecord,
  validateWorktreeRecordTransition,
  type RepositoryRecord,
  type WorktreeRecord,
} from '../src/state/worktrees.js';
import {
  DefaultWorktreeManager,
  WorktreeManagerError,
  type CanonicalWorktreeState,
  type GitInvocation,
  type GitResult,
  type GitRunner,
  type PrepareOperation,
  type PreparedRepositorySet,
  type RepositoryRequest,
  type VerifiedCleanupState,
  type WorktreeOperationAuthority,
  type WorktreeAuthorityCompositionIdentity,
} from '../src/orchestration/worktree-manager.js';

const NOW = '2026-07-14T12:00:00.000Z';
const roots: string[] = [];

function temporaryRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-g003-'));
  roots.push(root);
  return fs.realpathSync.native(root);
}

function git(cwd: string, argv: readonly string[]): GitResult {
  const result = spawnSync('git', argv, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', LC_ALL: 'C' },
  });
  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function repository(
  parent: string,
  name: string,
): { path: string; sha: string; commonDir: string } {
  const repositoryPath = path.join(parent, name);
  fs.mkdirSync(repositoryPath, { recursive: true });
  expect(git(repositoryPath, ['init']).exitCode).toBe(0);
  expect(git(repositoryPath, ['config', 'user.name', 'Zigrix Test']).exitCode).toBe(0);
  expect(git(repositoryPath, ['config', 'user.email', 'zigrix@example.invalid']).exitCode).toBe(0);
  fs.writeFileSync(path.join(repositoryPath, 'tracked.txt'), `${name}\n`);
  expect(git(repositoryPath, ['add', 'tracked.txt']).exitCode).toBe(0);
  expect(git(repositoryPath, ['commit', '-m', 'initial']).exitCode).toBe(0);
  return {
    path: fs.realpathSync.native(repositoryPath),
    sha: git(repositoryPath, ['rev-parse', 'HEAD']).stdout.trim(),
    commonDir: fs.realpathSync.native(path.join(repositoryPath, '.git')),
  };
}

function request(
  repo: { path: string; sha: string },
  patch: Partial<RepositoryRequest> = {},
): RepositoryRequest {
  return {
    goalId: 'goal-1',
    taskId: 'task-1',
    path: repo.path,
    baseSha: repo.sha,
    isolationRequired: true,
    ...patch,
  };
}

function managedRepository(preflight: PreparedRepositorySet, index = 0) {
  const prepared = preflight.repositories[index];
  if (
    !prepared ||
    prepared.worktreeId === null ||
    prepared.worktreePath === null ||
    prepared.branchName === null
  ) {
    throw new Error('This fixture requires a managed worktree');
  }
  return {
    ...prepared,
    worktreeId: prepared.worktreeId,
    worktreePath: prepared.worktreePath,
    branchName: prepared.branchName,
  };
}

function trackingRunner(
  calls: GitInvocation[],
  intercept?: (invocation: GitInvocation) => GitResult | undefined,
): GitRunner {
  return (invocation) => {
    calls.push(invocation);
    expect(invocation.env).toMatchObject({
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'Never',
      LC_ALL: 'C',
    });
    invocation.effectAuthority.assertOwned();
    return intercept?.(invocation) ?? invocation.execute();
  };
}

function canonicalHash(record: WorktreeRecord): string {
  return createHash('sha256')
    .update(`${JSON.stringify(record, null, 2)}\n`)
    .digest('hex');
}

function coordinatorAuthorization(
  operationId = 'cleanup-op',
  principalId = 'coordinator-1',
  bindingGeneration = 2,
): OperationReference {
  return {
    operationId,
    goalId: 'goal-1',
    allowedOperation: 'authorize_cleanup',
    actor: {
      actorKind: 'coordinator',
      principalId,
      bindingGeneration,
    },
    expectedGoalRevision: 4,
    ingressSeq: '8',
    submittedAt: NOW,
  };
}

class MemoryAuthority implements WorktreeOperationAuthority {
  readonly records = new Map<string, WorktreeRecord>();
  readonly repositories = new Map<string, RepositoryRecord>();
  readonly owners = new Map<string, string>();
  readonly calls: Array<{
    method: string;
    operationId: string;
    expectedCanonicalHash: string | null;
  }> = [];
  trustedAuthorization: OperationReference | null = null;
  beforeCommit: (() => void) | null = null;
  beforePublish: ((record: WorktreeRecord) => void) | null = null;
  beforeVerifyPreparing: ((worktreeId: string) => void) | null = null;
  onCleanupRecoveryMismatch:
    | ((input: Parameters<WorktreeOperationAuthority['recoverCleanupCompletion']>[0]) => void)
    | null = null;

  readonly compositionToken = Object.freeze({});
  baseDir = '';

  getCompositionIdentity(): WorktreeAuthorityCompositionIdentity {
    return {
      kind: 'mutation-coordinator',
      authorityId: 'memory-authority',
      baseDir: this.baseDir,
      authorityToken: this.compositionToken,
    };
  }
  #state(record: WorktreeRecord): CanonicalWorktreeState {
    return { record, canonicalHash: canonicalHash(record) };
  }

  #expect(worktreeId: string, expectedCanonicalHash: string | null): WorktreeRecord | null {
    const current = this.records.get(worktreeId) ?? null;
    const actual = current === null ? null : canonicalHash(current);
    if (actual !== expectedCanonicalHash) throw new Error(`CAS mismatch for ${worktreeId}`);
    return current;
  }

  commitPreparing(
    input: Parameters<WorktreeOperationAuthority['commitPreparing']>[0],
  ): CanonicalWorktreeState {
    this.calls.push({
      method: 'commitPreparing',
      operationId: input.operationId,
      expectedCanonicalHash: input.expectedCanonicalHash,
    });
    this.#expect(input.intent.worktreeId, input.expectedCanonicalHash);
    this.beforeCommit?.();
    this.records.set(input.intent.worktreeId, input.intent);
    this.owners.set(input.intent.worktreeId, input.operationId);
    const repository = JSON.parse(input.repositoryWrite.content) as RepositoryRecord;
    this.repositories.set(repository.repositoryId, repository);
    return this.#state(input.intent);
  }

  verifyPreparing(
    input: Parameters<WorktreeOperationAuthority['verifyPreparing']>[0],
  ): CanonicalWorktreeState {
    this.calls.push({
      method: 'verifyPreparing',
      operationId: input.operationId,
      expectedCanonicalHash: input.expectedCanonicalHash,
    });
    this.beforeVerifyPreparing?.(input.worktreeId);
    const record = this.#expect(input.worktreeId, input.expectedCanonicalHash);
    if (
      record === null ||
      record.lifecycle !== 'preparing' ||
      this.owners.get(input.worktreeId) !== input.operationId
    ) {
      throw new Error('operation does not own preparing intent');
    }
    return this.#state(record);
  }

  publishObserved(
    input: Parameters<WorktreeOperationAuthority['publishObserved']>[0],
  ): CanonicalWorktreeState {
    this.calls.push({
      method: 'publishObserved',
      operationId: input.operationId,
      expectedCanonicalHash: input.expectedCanonicalHash,
    });
    if (
      this.records.get(input.observed.worktreeId)?.cleanupAttempts?.at(-1)?.status ===
      'effect_claimed'
    ) {
      throw new Error('active cleanup effect claim fences generic publication');
    }
    this.#expect(input.observed.worktreeId, input.expectedCanonicalHash);
    if (this.owners.get(input.observed.worktreeId) !== input.operationId)
      throw new Error('operation lost ownership');
    this.beforePublish?.(input.observed);
    this.#expect(input.observed.worktreeId, input.expectedCanonicalHash);
    this.records.set(input.observed.worktreeId, input.observed);
    return this.#state(input.observed);
  }
  claimCleanupEffect(input: Parameters<WorktreeOperationAuthority['claimCleanupEffect']>[0]) {
    this.calls.push({
      method: 'claimCleanupEffect',
      operationId: input.operationId,
      expectedCanonicalHash: input.expectedCanonicalHash,
    });
    const record = this.#expect(input.worktreeId, input.expectedCanonicalHash);
    const latest = record?.cleanupAttempts?.at(-1);
    const authorization = this.trustedAuthorization;
    if (record === null || latest?.status !== 'pending' || authorization === null) {
      throw new Error('pending cleanup attempt is absent');
    }
    const attempts = [...record.cleanupAttempts!];
    attempts[attempts.length - 1] = {
      ...latest,
      requestFingerprint: input.requestFingerprint,
      claimHash: input.claimHash,
      retainedRef: input.retainedRef,
      retainedTarget: input.retainedTarget,
      observedHead: input.observedHead,
      gitWorktreeId: input.gitWorktreeId,
      effectIdentity: input.effectIdentity,
      status: 'effect_claimed',
    };
    const claimed = validateWorktreeRecord({ ...record, cleanupAttempts: attempts });
    this.records.set(record.worktreeId, claimed);
    return {
      ...this.#state(claimed),
      verifiedAuthorization: authorization,
      attempt: attempts.at(-1)!,
      recoveryOnly: false,
    };
  }

  verifyCleanupEffect(input: Parameters<WorktreeOperationAuthority['verifyCleanupEffect']>[0]) {
    this.calls.push({
      method: 'verifyCleanupEffect',
      operationId: input.operationId,
      expectedCanonicalHash: input.expectedCanonicalHash,
    });
    const record = this.#expect(input.worktreeId, input.expectedCanonicalHash);
    const attempt = record?.cleanupAttempts?.at(-1);
    const authorization = this.trustedAuthorization;
    if (record === null || attempt?.status !== 'effect_claimed' || authorization === null) {
      throw new Error('cleanup effect claim is absent');
    }
    return {
      ...this.#state(record),
      verifiedAuthorization: authorization,
      attempt,
      recoveryOnly: false,
    };
  }

  completeCleanup(
    input: Parameters<WorktreeOperationAuthority['completeCleanup']>[0],
  ): CanonicalWorktreeState {
    this.calls.push({
      method: 'completeCleanup',
      operationId: input.operationId,
      expectedCanonicalHash: input.expectedCanonicalHash,
    });
    this.#expect(input.observed.worktreeId, input.expectedCanonicalHash);
    this.beforePublish?.(input.observed);
    input.assertEffectPostcondition();
    this.#expect(input.observed.worktreeId, input.expectedCanonicalHash);
    this.records.set(input.observed.worktreeId, input.observed);
    return this.#state(input.observed);
  }

  recoverCleanupCompletion(
    input: Parameters<WorktreeOperationAuthority['recoverCleanupCompletion']>[0],
  ): CanonicalWorktreeState {
    this.calls.push({
      method: 'recoverCleanupCompletion',
      operationId: input.operationId,
      expectedCanonicalHash: canonicalHash(input.observed),
    });
    try {
      input.assertEffectPostcondition();
    } catch (error) {
      if (this.onCleanupRecoveryMismatch === null) throw error;
      this.onCleanupRecoveryMismatch(input);
    }
    return this.#state(this.records.get(input.observed.worktreeId) ?? input.observed);
  }

  verifyCleanupPending(
    input: Parameters<WorktreeOperationAuthority['verifyCleanupPending']>[0],
  ): VerifiedCleanupState {
    this.calls.push({
      method: 'verifyCleanupPending',
      operationId: input.operationId,
      expectedCanonicalHash: input.expectedCanonicalHash,
    });
    const record = this.records.get(input.worktreeId) ?? null;
    const latest = record?.cleanupAttempts?.at(-1);
    if (
      latest?.authorization.operationId === input.operationId &&
      latest.requestFingerprint !== input.requestFingerprint
    ) {
      throw new Error('cleanup operation replay changed semantic request bytes');
    }
    if (
      record !== null &&
      ['cleaned', 'cleanup_blocked'].includes(record.lifecycle) &&
      latest !== undefined &&
      ['cleaned', 'blocked'].includes(latest.status) &&
      latest.authorization.operationId === input.operationId &&
      latest.requestFingerprint === input.requestFingerprint &&
      latest.expectedCanonicalHash === input.expectedCanonicalHash
    ) {
      return { ...this.#state(record), verifiedAuthorization: latest.authorization };
    }
    if (
      record === null ||
      record.lifecycle !== 'cleanup_pending' ||
      record.cleanupAuthorizedBy === null ||
      latest?.authorization.operationId !== input.operationId ||
      latest?.requestFingerprint !== input.requestFingerprint ||
      latest.expectedCanonicalHash !== input.expectedCanonicalHash
    ) {
      throw new Error('cleanup_pending intent is absent');
    }
    if (this.trustedAuthorization === null)
      throw new Error('current Coordinator capability is not verified');
    this.owners.set(input.worktreeId, input.operationId);
    return { ...this.#state(record), verifiedAuthorization: this.trustedAuthorization };
  }

  install(record: WorktreeRecord, operationId?: string): void {
    const current = this.records.get(record.worktreeId);
    if (current !== undefined)
      validateWorktreeRecordTransition(current, record, 'memoryAuthority.install');
    this.records.set(record.worktreeId, record);
    if (operationId !== undefined) this.owners.set(record.worktreeId, operationId);
  }
}

function manager(
  root: string,
  runner: GitRunner,
  authority: MemoryAuthority,
): DefaultWorktreeManager {
  authority.baseDir = root;
  return new DefaultWorktreeManager({
    runner,
    authority,
    worktreeRoot: path.join(root, 'children'),
    now: () => new Date(NOW),
    readRepositoryRecord: (repositoryId) => authority.repositories.get(repositoryId) ?? null,
    readWorktreeRecord: (worktreeId) => authority.records.get(worktreeId) ?? null,
  });
}

function prepareOperation(
  preflight: PreparedRepositorySet,
  operationId = 'prepare-op',
): PrepareOperation {
  return {
    operationId,
    expectedCanonicalHashes: Object.fromEntries(
      preflight.repositories.map((item) => [
        item.worktreeId,
        item.currentWorktreeRecord === null ? null : canonicalHash(item.currentWorktreeRecord),
      ]),
    ),
  };
}

function prepareReady(
  root: string,
  repo: { path: string; sha: string },
  authority: MemoryAuthority,
  calls: GitInvocation[] = [],
): { worktree: WorktreeRecord; worktrees: DefaultWorktreeManager } {
  const worktrees = manager(root, trackingRunner(calls), authority);
  const preflight = worktrees.preflight([request(repo)]);
  const result = worktrees.prepare(preflight, prepareOperation(preflight));
  expect(result.status).toBe('ready');
  return { worktree: result.worktrees[0]!, worktrees };
}

function authorizeCleanup(
  authority: MemoryAuthority,
  worktree: WorktreeRecord,
  authorization = coordinatorAuthorization(),
  retainedRef: string | null = null,
): WorktreeRecord {
  const pending = validateWorktreeRecord({
    ...worktree,
    lifecycle: 'cleanup_pending',
    cleanupAuthorizedBy: authorization,
    cleanupBlock: null,
    updatedAt: NOW,
    cleanupAttempts: [
      ...(worktree.cleanupAttempts ?? []),
      {
        attemptGeneration: (worktree.cleanupAttempts?.at(-1)?.attemptGeneration ?? 0) + 1,
        effectGeneration: (worktree.cleanupAttempts?.at(-1)?.effectGeneration ?? 0) + 1,
        authorization,
        expectedCanonicalHash: canonicalHash(worktree),
        requestFingerprint: createHash('sha256')
          .update(
            JSON.stringify({
              domain: 'zigrix.worktree-cleanup-request.v1',
              expectedCanonicalHash: canonicalHash(worktree),
              operationId: authorization.operationId,
              retainedRef,
              worktreeId: worktree.worktreeId,
            }),
          )
          .digest('hex'),
        claimHash: null,
        retainedRef: null,
        retainedTarget: null,
        observedHead: null,
        gitWorktreeId: null,
        effectIdentity: null,
        effectReceipt: null,
        status: 'pending',
        block: null,
      },
    ],
  });
  authority.install(pending, authorization.operationId);
  authority.trustedAuthorization = authorization;
  return pending;
}

function cleanupRequest(worktree: WorktreeRecord, operationId = 'cleanup-op') {
  return {
    worktreeId: worktree.worktreeId,
    operationId,
    expectedCanonicalHash:
      worktree.cleanupAttempts?.at(-1)?.authorization.operationId === operationId
        ? worktree.cleanupAttempts.at(-1)!.expectedCanonicalHash
        : canonicalHash(worktree),
  };
}

function assertNoUnsafeGit(calls: readonly GitInvocation[]): void {
  for (const call of calls) {
    expect(path.isAbsolute(call.cwdIdentity.realPath)).toBe(true);
    expect(call.execute).toBeTypeOf('function');
    expect(call.cwdIdentity.dev).toMatch(/^[0-9]+$/);
    expect(call.cwdIdentity.ino).toMatch(/^[0-9]+$/);
    expect(call.authorityId).not.toBe('');
    expect(call.argv).not.toContain('--force');
    expect(call.argv).not.toContain('-f');
    expect(call.argv).not.toContain('-D');
    expect(call.argv.join(' ')).not.toContain('branch -d');
  }
}

afterEach(async () => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  // Synchronous Git fixtures must let the test worker consume RPC replies.
  await yieldToEventLoop();
});

describe('G003 authority-bracketed repository worktrees', () => {
  it('rejects an authority with an invalid composition identity before Git', () => {
    const root = temporaryRoot();
    const calls: GitInvocation[] = [];
    const authority = new MemoryAuthority();
    authority.baseDir = root;
    const forged = Object.create(authority) as MemoryAuthority;
    Object.defineProperty(forged, 'getCompositionIdentity', {
      value: () => ({ ...authority.getCompositionIdentity(), authorityId: '' }),
    });
    expect(
      () =>
        new DefaultWorktreeManager({
          authority: forged,
          runner: trackingRunner(calls),
          worktreeRoot: path.join(root, 'children'),
        }),
    ).toThrowError(/genuine composed MutationCoordinator/);
    expect(calls).toEqual([]);
  });

  it('rejects a coherent actor ledger rollback behind the observed authenticated head', () => {
    const root = temporaryRoot();
    const ledger = path.join(root, 'state', 'actor-nonces.json');
    const authority = new ActorContextAuthority({
      issuers: {
        coordinator: {
          secret: 'a'.repeat(32),
          allowedActorKinds: ['coordinator'],
        },
      },
      nonceLedgerFile: ledger,
      authorityFloorFile: deriveActorAuthorityFloorFile(ledger),
      now: () => new Date(NOW),
      nonceFactory: () => 'rollback-nonce',
    });
    const marker = `${ledger}.initialized`;
    const anchor = path.join(
      path.dirname(path.dirname(path.resolve(ledger))),
      `.zigrix-actor-authority-${createHash('sha256').update(path.resolve(ledger)).digest('hex')}.json`,
    );
    const old = [ledger, marker, anchor].map((file) => fs.readFileSync(file));
    const context = authority.issue({
      issuer: 'coordinator',
      actorKind: 'coordinator',
      principalId: 'coordinator-1',
      bindingGeneration: 1,
      goalId: 'goal-1',
      allowedOperation: 'record_worktree',
      operationId: 'rollback-op',
      ttlMs: 60_000,
    });
    authority.verify(context, {
      goalId: 'goal-1',
      allowedOperation: 'record_worktree',
      operationId: 'rollback-op',
      currentBindingGeneration: 1,
      requestHash: 'a'.repeat(64),
    });
    [ledger, marker, anchor].forEach((file, index) => fs.writeFileSync(file, old[index]!));
    expect(() =>
      authority.issue({
        issuer: 'coordinator',
        actorKind: 'coordinator',
        principalId: 'coordinator-1',
        bindingGeneration: 1,
        goalId: 'goal-1',
        allowedOperation: 'record_worktree',
        operationId: 'after-rollback',
        ttlMs: 60_000,
      }),
    ).toThrowError(
      /rolled back behind the authenticated monotonic head|behind or foreign to its independent monotonic recovery floor/,
    );
  });
  it('rejects an actor ledger file swap even when replacement bytes are coherent', () => {
    const root = temporaryRoot();
    const ledger = path.join(root, 'state', 'actor-nonces.json');
    const authority = new ActorContextAuthority({
      issuers: {
        coordinator: {
          secret: 'b'.repeat(32),
          allowedActorKinds: ['coordinator'],
        },
      },
      nonceLedgerFile: ledger,
      authorityFloorFile: deriveActorAuthorityFloorFile(ledger),
      now: () => new Date(NOW),
    });
    const displaced = `${ledger}.displaced`;
    fs.renameSync(ledger, displaced);
    fs.copyFileSync(displaced, ledger);
    expect(() =>
      authority.issue({
        issuer: 'coordinator',
        actorKind: 'coordinator',
        principalId: 'coordinator-1',
        bindingGeneration: 1,
        goalId: 'goal-1',
        allowedOperation: 'record_worktree',
        operationId: 'after-swap',
        ttlMs: 60_000,
      }),
    ).toThrowError(/identity changed/);
  });

  it('recovers an authenticated actor ledger crash between ledger and authority-head publication', () => {
    const root = temporaryRoot();
    const ledger = path.join(root, 'state', 'actor-nonces.json');
    const options = {
      issuers: {
        coordinator: {
          secret: 'c'.repeat(32),
          allowedActorKinds: ['coordinator'] as const,
        },
      },
      nonceLedgerFile: ledger,
      authorityFloorFile: deriveActorAuthorityFloorFile(ledger),
      now: () => new Date(NOW),
    };
    new ActorContextAuthority(options);
    const markerPath = `${ledger}.initialized`;
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as Record<string, unknown>;
    const ledgerValue = JSON.parse(fs.readFileSync(ledger, 'utf8')) as {
      minimumGenerations: Record<string, number>;
    };
    ledgerValue.minimumGenerations['goal-1\u0000coordinator\u0000coordinator-1'] = 1;
    const ledgerContents = `${JSON.stringify(ledgerValue, null, 2)}\n`;
    fs.writeFileSync(
      markerPath,
      `${JSON.stringify(
        {
          ...marker,
          pendingLedgerHead: 1,
          pendingLedgerHash: createHash('sha256').update(ledgerContents).digest('hex'),
        },
        null,
        2,
      )}\n`,
    );
    fs.writeFileSync(ledger, ledgerContents);
    const recovered = new ActorContextAuthority(options);
    expect(
      recovered.issue({
        issuer: 'coordinator',
        actorKind: 'coordinator',
        principalId: 'coordinator-1',
        bindingGeneration: 1,
        goalId: 'goal-1',
        allowedOperation: 'record_worktree',
        operationId: 'after-crash',
        ttlMs: 60_000,
      }).operationId,
    ).toBe('after-crash');
  });
  it('commits preparing intent before add and publishes ready with the returned CAS hash', () => {
    const root = temporaryRoot();
    const repo = repository(root, 'repo');
    const authority = new MemoryAuthority();
    const calls: GitInvocation[] = [];
    const events: string[] = [];
    authority.beforeCommit = () => events.push('intent');
    const runner = trackingRunner(calls, (invocation) => {
      if (invocation.argv[0] === 'worktree' && invocation.argv[1] === 'add') events.push('add');
      return undefined;
    });
    const worktrees = manager(root, runner, authority);
    const preflight = worktrees.preflight([request(repo)]);
    const preparedRepository = managedRepository(preflight);
    expect(preparedRepository.branchName).toMatch(/^zigrix\/tasks\/[0-9a-f]{64}$/);
    expect(Buffer.byteLength(preparedRepository.branchName, 'utf8')).toBeLessThanOrEqual(255);
    expect(
      git(repo.path, ['check-ref-format', '--branch', preparedRepository.branchName]).exitCode,
    ).toBe(0);
    expect(calls).toContainEqual(
      expect.objectContaining({
        argv: [
          'rev-parse',
          '--verify',
          '--quiet',
          `refs/heads/${preparedRepository.branchName}^{commit}`,
        ],
        cwdIdentity: expect.objectContaining({ realPath: repo.path }),
      }),
    );
    const result = worktrees.prepare(preflight, prepareOperation(preflight, 'prepare-immutable'));

    expect(result.status).toBe('ready');
    expect(events).toEqual(['intent', 'add']);
    expect(authority.calls.map((item) => item.method)).toEqual([
      'commitPreparing',
      'publishObserved',
    ]);
    expect(new Set(authority.calls.map((item) => item.operationId))).toEqual(
      new Set(['prepare-immutable']),
    );
    expect(authority.calls[1]!.expectedCanonicalHash).toBe(
      canonicalHash({
        ...result.worktrees[0]!,
        lifecycle: 'preparing',
        registeredWithGit: false,
        clean: false,
        gitWorktreeId: null,
      }),
    );
    assertNoUnsafeGit(calls);
  });

  it('converges after process death following add but before ready publication', () => {
    const root = temporaryRoot();
    const repo = repository(root, 'repo');
    const authority = new MemoryAuthority();
    const calls: GitInvocation[] = [];
    let crashed = false;
    let denyCompensation = true;
    authority.beforeVerifyPreparing = () => {
      if (denyCompensation) throw new Error('process died before compensation');
    };
    const runner = trackingRunner(calls, (invocation) => {
      if (!crashed && invocation.argv[0] === 'worktree' && invocation.argv[1] === 'add') {
        crashed = true;
        const result = invocation.execute();
        if (result.exitCode !== 0) return result;
        throw new Error('simulated process death after add');
      }
      return undefined;
    });
    const first = manager(root, runner, authority);
    const preflight = first.preflight([request(repo)]);
    expect(first.prepare(preflight, prepareOperation(preflight)).status).toBe('failed');
    const preparing = [...authority.records.values()][0]!;
    expect(preparing.lifecycle).toBe('preparing');
    expect(fs.existsSync(preparing.worktreePath)).toBe(true);

    denyCompensation = false;
    const restarted = manager(root, trackingRunner(calls), authority);
    const recovery = restarted.preflight([request(repo)]);
    expect(recovery.repositories[0]).toMatchObject({ recovery: true, resume: false });
    expect(restarted.prepare(recovery, prepareOperation(recovery))).toMatchObject({
      status: 'ready',
    });
    expect(
      calls.filter((call) => call.argv[0] === 'worktree' && call.argv[1] === 'add'),
    ).toHaveLength(1);
  });
  it('rolls forward an exact branch-only partial add without blocking cleanup', () => {
    const root = temporaryRoot();
    const repo = repository(root, 'repo');
    const authority = new MemoryAuthority();
    const calls: GitInvocation[] = [];
    let interrupted = false;
    const first = manager(
      root,
      trackingRunner(calls, (invocation) => {
        if (!interrupted && invocation.argv[0] === 'worktree' && invocation.argv[1] === 'add') {
          interrupted = true;
          expect(
            git(repo.path, ['branch', invocation.argv[3]!, invocation.argv[5]!]).exitCode,
          ).toBe(0);
          throw new Error('simulated interruption after branch creation');
        }
        return undefined;
      }),
      authority,
    );
    const preflight = first.preflight([request(repo)]);
    expect(first.prepare(preflight, prepareOperation(preflight)).status).toBe('failed');
    const preparing = authority.records.get(managedRepository(preflight).worktreeId)!;
    expect(preparing).toMatchObject({
      lifecycle: 'preparing',
      cleanupBlock: null,
      registeredWithGit: false,
    });
    expect(fs.existsSync(preparing.worktreePath)).toBe(false);

    const restarted = manager(root, trackingRunner(calls), authority);
    const recovery = restarted.preflight([request(repo)]);
    expect(recovery.repositories[0]).toMatchObject({ recovery: true });
    expect(restarted.prepare(recovery, prepareOperation(recovery))).toMatchObject({
      status: 'ready',
      worktrees: [expect.objectContaining({ lifecycle: 'ready' })],
    });
  });

  it('converges after process death following remove and rejects CAS loss after the effect', () => {
    const root = temporaryRoot();
    const repo = repository(root, 'repo');
    const authority = new MemoryAuthority();
    const calls: GitInvocation[] = [];
    const prepared = prepareReady(root, repo, authority, calls);
    let pending = authorizeCleanup(authority, prepared.worktree);
    let crash = true;
    let failPublish = true;
    authority.beforePublish = (record) => {
      if (failPublish && record.lifecycle === 'cleanup_blocked') {
        failPublish = false;
        throw new Error('process died before cleanup publication');
      }
    };
    const crashing = manager(
      root,
      trackingRunner(calls, (invocation) => {
        if (crash && invocation.argv[0] === 'worktree' && invocation.argv[1] === 'remove') {
          crash = false;
          const result = invocation.execute();
          if (result.exitCode !== 0) return result;
          throw new Error('simulated process death after remove');
        }
        return undefined;
      }),
      authority,
    );
    expect(crashing.cleanup(cleanupRequest(pending))).toMatchObject({ status: 'cleaned' });
    expect(fs.existsSync(pending.worktreePath)).toBe(false);

    authority.beforePublish = null;
    pending = authority.records.get(pending.worktreeId)!;
    const restarted = manager(root, trackingRunner(calls), authority);
    expect(restarted.cleanup(cleanupRequest(pending))).toMatchObject({ status: 'cleaned' });

    const secondRoot = temporaryRoot();
    const secondRepo = repository(secondRoot, 'repo');
    const secondAuthority = new MemoryAuthority();
    const second = prepareReady(secondRoot, secondRepo, secondAuthority);
    const secondPending = authorizeCleanup(secondAuthority, second.worktree);
    secondAuthority.beforePublish = (record) => {
      if (record.lifecycle === 'cleaned') {
        const claimed = secondAuthority.records.get(record.worktreeId)!;
        secondAuthority.publishObserved({
          operationId: 'other-op',
          expectedCanonicalHash: canonicalHash(claimed),
          observed: buildWorktreeRecord({
            ...claimed,
            lifecycle: 'cleanup_blocked',
            cleanupBlock: {
              code: 'execution_started',
              detail: 'concurrent writer',
              blockedAt: NOW,
            },
            cleanupAttempts: claimed.cleanupAttempts!.map((attempt, index, attempts) =>
              index === attempts.length - 1
                ? {
                    ...attempt,
                    status: 'blocked' as const,
                    block: {
                      code: 'execution_started' as const,
                      detail: 'concurrent writer',
                      blockedAt: NOW,
                    },
                  }
                : attempt,
            ),
            updatedAt: NOW,
          }),
        });
      }
    };
    expect(() => second.worktrees.cleanup(cleanupRequest(secondPending))).toThrow(/effect claim/);
    const retainedClaim = secondAuthority.records.get(secondPending.worktreeId)!;
    expect(retainedClaim.cleanupAttempts?.at(-1)?.status).toBe('effect_claimed');
    secondAuthority.beforePublish = null;
    expect(second.worktrees.cleanup(cleanupRequest(retainedClaim))).toMatchObject({
      status: 'cleaned',
    });
  });

  it.each([
    ['blocked', false, false],
    ['cleaned', true, false],
    ['blocked', false, true],
  ] as const)(
    'reconciles a changed terminal cleanup receipt after a post-Goal/pre-journal crash as %s',
    (expectedStatus, removeRegistration, moveRegistration) => {
      const root = temporaryRoot();
      const repo = repository(root, 'repo');
      const authority = new MemoryAuthority();
      const prepared = prepareReady(root, repo, authority);
      const pending = authorizeCleanup(authority, prepared.worktree);
      const recoveryState: { claimed: WorktreeRecord | null } = { claimed: null };
      authority.beforePublish = (record) => {
        if (record.cleanupAttempts?.at(-1)?.effectReceipt !== null) {
          recoveryState.claimed = authority.records.get(record.worktreeId) ?? null;
        }
      };
      const blockedManager = manager(
        root,
        trackingRunner([], (invocation) =>
          invocation.argv[0] === 'worktree' && invocation.argv[1] === 'remove'
            ? { exitCode: 1, stdout: '', stderr: 'simulated non-force removal failure' }
            : undefined,
        ),
        authority,
      );
      const first = blockedManager.cleanup(cleanupRequest(pending));
      expect(first).toMatchObject({
        status: 'cleanup_blocked',
        worktree: {
          cleanupAttempts: [
            expect.objectContaining({
              status: 'blocked',
              effectReceipt: expect.objectContaining({
                worktreeAbsent: false,
                gitRegistrationAbsent: false,
              }),
            }),
          ],
        },
      });
      expect(recoveryState.claimed?.cleanupAttempts?.at(-1)?.status).toBe('effect_claimed');
      authority.beforePublish = null;
      authority.onCleanupRecoveryMismatch = () => {
        authority.records.set(pending.worktreeId, recoveryState.claimed!);
      };

      const registeredPath = moveRegistration
        ? path.join(root, 'moved-child')
        : pending.worktreePath;
      if (moveRegistration) {
        expect(
          git(repo.path, ['worktree', 'move', pending.worktreePath, registeredPath]).exitCode,
        ).toBe(0);
      }
      if (removeRegistration) {
        expect(git(repo.path, ['worktree', 'remove', pending.worktreePath]).exitCode).toBe(0);
      } else {
        fs.rmSync(registeredPath, { recursive: true });
      }

      const recoveryCalls: GitInvocation[] = [];
      const recovered = manager(root, trackingRunner(recoveryCalls), authority).cleanup(
        cleanupRequest(pending),
      );
      expect(recovered.status).toBe(expectedStatus === 'cleaned' ? 'cleaned' : 'cleanup_blocked');
      expect(recovered.worktree.cleanupAttempts?.at(-1)?.effectReceipt).toMatchObject({
        worktreeAbsent: true,
        gitRegistrationAbsent: removeRegistration,
        outcome: expectedStatus,
      });
      expect(
        authority.calls.filter((call) => call.method === 'recoverCleanupCompletion'),
      ).toHaveLength(1);
      expect(
        git(repo.path, ['worktree', 'list', '--porcelain']).stdout.includes(
          `worktree ${registeredPath}\n`,
        ),
      ).toBe(!removeRegistration);
      expect(fs.existsSync(path.join(repo.commonDir, pending.gitWorktreeId!))).toBe(
        !removeRegistration,
      );
      expect(
        recoveryCalls.some((call) => call.argv[0] === 'worktree' && call.argv[1] === 'remove'),
      ).toBe(false);
      assertNoUnsafeGit(recoveryCalls);
    },
  );

  it.each([
    ['child_writes', false],
    ['child_writes', true],
    ['goal_commit', false],
    ['goal_commit', true],
  ] as const)(
    'recovers a real terminal cleanup journal after %s (registration removed: %s)',
    async (crashPoint, removeRegistration) => {
      const root = temporaryRoot();
      const repo = repository(root, 'repo');
      // Run synchronous durable Git/Goal recovery outside Vitest's RPC event loop.
      const script = String.raw`
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      import { createHash, randomUUID } from 'node:crypto';
      import { execFileSync } from 'node:child_process';
      import { defaultConfig } from './src/config/defaults.ts';
      import { zigrixConfigSchema } from './src/config/schema.ts';
      import { EventSequencer } from './src/state/event-sequencer.ts';
      import { bootstrapGoalRecord, readGoalRecord } from './src/state/goals.ts';
      import { MutationCoordinator } from './src/state/mutation-coordinator.ts';
      import { ensureBaseState, resolvePaths } from './src/state/paths.ts';
      import { ActorContextAuthority, deriveActorAuthorityFloorFile } from './src/state/actor-context.ts';
      import { readRepositoryRecord, readWorktreeRecord } from './src/state/worktrees.ts';
      import { DefaultWorktreeManager, MutationCoordinatorWorktreeOperationAuthority } from './src/orchestration/worktree-manager.ts';
      import { prepareCleanupCompletion } from './tests/helpers/cleanup-completion.ts';
      const { root, repo, NOW, crashPoint, removeRegistration } = JSON.parse(process.argv[1]);
      const canonicalHash = (record) => createHash('sha256').update(JSON.stringify(record, null, 2) + '\n').digest('hex');
      const baseDir = path.join(root, 'state');
      const paths = resolvePaths(zigrixConfigSchema.parse({
        ...structuredClone(defaultConfig),
        paths: {
          baseDir,
          tasksDir: path.join(baseDir, 'tasks'),
          evidenceDir: path.join(baseDir, 'evidence'),
          promptsDir: path.join(baseDir, 'prompts'),
          eventsFile: path.join(baseDir, 'events.jsonl'),
          indexFile: path.join(baseDir, 'index.json'),
          runsDir: path.join(baseDir, 'runs'),
          rulesDir: path.join(baseDir, 'rules'),
        },
      }));
      ensureBaseState(paths);
      new EventSequencer(paths, { now: () => NOW }).state();
      const createdBy = {
        operationId: randomUUID(),
        goalId: 'goal-1',
        allowedOperation: 'create_goal',
        actor: { actorKind: 'service', principalId: 'bootstrap', bindingGeneration: 0 },
        expectedGoalRevision: 0,
        ingressSeq: null,
        submittedAt: NOW,
      };
      bootstrapGoalRecord(paths, {
        schemaVersion: 1,
        kind: 'goal',
        goalId: 'goal-1',
        revision: 0,
        status: 'open',
        taskMemberships: [],
        dagEdges: [],
        coordinatorBinding: {
          coordinatorAgentId: 'coordinator-1',
          bindingGeneration: 2,
          changedBy: createdBy,
          changedAt: NOW,
        },
        administratorBindingGeneration: 1,
        approvals: [],
        legacyProvenance: [],
        createdAt: NOW,
        updatedAt: NOW,
      });
      const nonceLedgerFile = path.join(paths.ingressDir, 'cleanup-nonces.json');
      const actorOptions = {
        issuers: {
          coordinator: {
            secret: 'cleanup-restart-test-secret-at-least-32-bytes',
            allowedActorKinds: ['coordinator'],
          },
        },
        nonceLedgerFile,
        authorityFloorFile: deriveActorAuthorityFloorFile(nonceLedgerFile),
        now: () => new Date(NOW),
      };
      const cleanupAuthorityToken = Object.freeze({});
      const calls = [];
      let worktreeId = null;
      let completionOperationId = null;
      let armed = false;
      const compose = () => {
        const actorAuthority = new ActorContextAuthority(actorOptions);
        const capabilityProvider = {
          issue: (input) =>
            actorAuthority.issue({
              ...input,
              issuer: 'coordinator',
              actorKind: 'coordinator',
              principalId: 'coordinator-1',
              bindingGeneration: 2,
              ttlMs: 60_000,
            }),
        };
        const eventSequencer = new EventSequencer(paths, { now: () => NOW });
        eventSequencer.state();
        const coordinator = new MutationCoordinator({
          paths,
          actorAuthority,
          eventSequencer,
          sequencingMode: 'canonical',
          cleanupAuthorityToken,
          now: actorOptions.now,
          onCrashPoint: (point, operationId) => {
            if (armed && point === crashPoint && worktreeId !== null
              && readWorktreeRecord(paths, worktreeId)?.cleanupAttempts?.at(-1)?.effectReceipt != null) {
              armed = false;
              completionOperationId = operationId ?? null;
              throw new Error('terminal cleanup journal crash');
            }
          },
        });
        const authority = new MutationCoordinatorWorktreeOperationAuthority({
          paths,
          coordinator,
          capabilityProvider,
          clock: { now: () => NOW },
          cleanupAuthorityToken,
        });
        return {
          coordinator,
          capabilityProvider,
          manager: new DefaultWorktreeManager({
            authority,
            runner: (invocation) => {
              calls.push(invocation);
              invocation.effectAuthority.assertOwned();
              return invocation.argv[0] === 'worktree' && invocation.argv[1] === 'remove'
                ? { exitCode: 1, stdout: '', stderr: 'simulated non-force removal failure' }
                : invocation.execute();
            },
            worktreeRoot: path.join(paths.baseDir, 'children'),
            now: actorOptions.now,
            readRepositoryRecord: (id) => readRepositoryRecord(paths, id),
            readWorktreeRecord: (id) => readWorktreeRecord(paths, id),
          }),
        };
      };
      const first = compose();
      const preflight = first.manager.preflight([{ goalId: 'goal-1', taskId: 'task-1', path: repo.path, baseSha: repo.sha, isolationRequired: true }]);
      const preparation = first.manager.prepare(preflight, { operationId: randomUUID(), expectedCanonicalHashes: Object.fromEntries(preflight.repositories.map((item) => [item.worktreeId, null])) });
      assert.equal(preparation.status, 'ready', preparation.error ?? undefined);
      const ready = preparation.worktrees[0];
      worktreeId = ready.worktreeId;
      const cleanup = { worktreeId, operationId: randomUUID(), expectedCanonicalHash: canonicalHash(ready) };
      const completion = prepareCleanupCompletion({ paths, coordinator: first.coordinator, capabilityProvider: first.capabilityProvider,
        goalId: 'goal-1', taskId: 'task-1', worktreePath: ready.worktreePath, now: NOW });
      completion.approve();
      assert.equal(readGoalRecord(paths, 'goal-1').approvals.length, 1);
      armed = true;
      assert.throws(() => first.manager.cleanup(cleanup), /terminal cleanup journal crash/);
      assert.notEqual(completionOperationId, null);
      assert.partialDeepStrictEqual(readWorktreeRecord(paths, worktreeId)?.cleanupAttempts?.at(-1), {
        status: 'blocked',
        effectReceipt: { worktreeAbsent: false, gitRegistrationAbsent: false },
      });
      if (removeRegistration) {
        execFileSync('git', ['worktree', 'remove', ready.worktreePath], { cwd: repo.path });
      } else {
        fs.rmSync(ready.worktreePath, { recursive: true });
      }
      const restarted = compose();
      assert.equal(restarted.coordinator.getOutcome('goal-1', completionOperationId), null);
      const recoveryCallStart = calls.length;
      const recovered = restarted.manager.cleanup(cleanup);
      assert.equal(recovered.status, removeRegistration ? 'cleaned' : 'cleanup_blocked');
      assert.partialDeepStrictEqual(recovered.worktree.cleanupAttempts?.at(-1)?.effectReceipt, {
        worktreeAbsent: true,
        gitRegistrationAbsent: removeRegistration,
        outcome: removeRegistration ? 'cleaned' : 'blocked',
      });
      assert.partialDeepStrictEqual(restarted.coordinator.getOutcome('goal-1', completionOperationId), {
        status: 'rejected',
        code: 'cleanup_postcondition_changed',
      });
      assert.equal(execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo.path, encoding: 'utf8' }).includes('worktree ' + ready.worktreePath + '\n'), !removeRegistration);
      assert.equal(fs.existsSync(path.join(repo.commonDir, ready.gitWorktreeId)), !removeRegistration);
      assert.equal(calls.slice(recoveryCallStart).some((call) => call.argv[0] === 'worktree' && call.argv[1] === 'remove'), false);
      const callsBeforeConflict = calls.length;
      assert.throws(() => restarted.manager.cleanup({
        ...cleanup,
        retainedRef: 'refs/zigrix/tasks/' + 'f'.repeat(64),
      }), /replay changed semantic request bytes/);
      assert.equal(calls.length, callsBeforeConflict);
      assert.deepEqual(readWorktreeRecord(paths, worktreeId), recovered.worktree);
      assert.deepEqual(restarted.manager.cleanup(cleanup), recovered);
      const operationId = randomUUID();
      const expectedGoalRevision = readGoalRecord(paths, 'goal-1').revision;
      const next = { operationId, goalId: 'goal-1', allowedOperation: 'pause', expectedGoalRevision, payload: {} };
      restarted.coordinator.submit(next, restarted.capabilityProvider.issue(next));
      const outcomes = restarted.coordinator.drainGoal('goal-1', (goal) => ({
        goal: { ...goal, revision: goal.revision + 1, status: 'paused', updatedAt: NOW },
        result: { recoveredCleanup: true },
      }), operationId);
      assert.equal(outcomes.some((outcome) => outcome.operationId === operationId && outcome.status === 'committed'), true);
      for (const call of calls) {
        assert.equal(call.argv.some((arg) => ['--force', '-f', '-D'].includes(arg)), false);
        assert.equal(call.argv.join(' ').includes('branch -d'), false);
      }
      console.log(JSON.stringify({ status: recovered.status }));
      `;
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          script,
          JSON.stringify({ root, repo, NOW, crashPoint, removeRegistration }),
        ],
        { timeout: 600_000, maxBuffer: 1024 * 1024 },
      );
      expect(JSON.parse(stdout)).toEqual({
        status: removeRegistration ? 'cleaned' : 'cleanup_blocked',
      });
    },
    610_000,
  );

  it('rejects forged, stale, or caller-asserted cleanup authority before Git removal', () => {
    const root = temporaryRoot();
    const repo = repository(root, 'repo');
    const authority = new MemoryAuthority();
    const calls: GitInvocation[] = [];
    const prepared = prepareReady(root, repo, authority, calls);
    const pending = authorizeCleanup(authority, prepared.worktree);
    authority.trustedAuthorization = coordinatorAuthorization(
      'cleanup-op',
      'replacement-coordinator',
      3,
    );

    expect(() => prepared.worktrees.cleanup(cleanupRequest(pending))).toThrow(WorktreeManagerError);
    expect(() => prepared.worktrees.cleanup(cleanupRequest(pending, 'forged-op'))).toThrow();
    expect(calls.some((call) => call.argv[0] === 'worktree' && call.argv[1] === 'remove')).toBe(
      false,
    );
    expect((cleanupRequest(pending) as Record<string, unknown>).authorization).toBeUndefined();
    expect((cleanupRequest(pending) as Record<string, unknown>).currentCoordinator).toBeUndefined();
    expect(() =>
      prepared.worktrees.cleanup({
        ...cleanupRequest(pending),
        authorization: coordinatorAuthorization(),
        currentCoordinator: { principalId: 'coordinator-1', bindingGeneration: 2 },
      } as never),
    ).toThrow(/caller-asserted authority/);
  });

  it('admits same-task owned dirty work for execution but rejects cleanup-pending resume records', () => {
    const root = temporaryRoot();
    const repo = repository(root, 'repo');
    const authority = new MemoryAuthority();
    const prepared = prepareReady(root, repo, authority);
    fs.writeFileSync(path.join(prepared.worktree.worktreePath, 'untracked.txt'), 'dirty\n');
    const continuing = manager(root, trackingRunner([]), authority);
    const preflight = continuing.preflight([request(repo)]);
    expect(continuing.prepare(preflight, prepareOperation(preflight)).status).toBe('ready');
    expect(
      fs.readFileSync(path.join(prepared.worktree.worktreePath, 'untracked.txt'), 'utf8'),
    ).toBe('dirty\n');

    fs.rmSync(path.join(prepared.worktree.worktreePath, 'untracked.txt'));
    const pending = authorizeCleanup(authority, prepared.worktree);
    expect(() => manager(root, trackingRunner([]), authority).preflight([request(repo)])).toThrow(
      /lifecycle recovery/,
    );

    authority.install(
      validateWorktreeRecord({
        ...pending,
        lifecycle: 'cleanup_pending',
        registeredWithGit: false,
      }),
    );
    expect(() => manager(root, trackingRunner([]), authority).preflight([request(repo)])).toThrow(
      /lifecycle recovery/,
    );
  });

  it('fences worktree-root, repository, and common-dir ancestry against swaps', () => {
    const root = temporaryRoot();
    const repo = repository(root, 'repo');
    const authority = new MemoryAuthority();
    const worktrees = manager(root, trackingRunner([]), authority);
    const preflight = worktrees.preflight([request(repo)]);
    const original = path.join(root, 'repo-original');
    fs.renameSync(repo.path, original);
    fs.mkdirSync(repo.path);
    expect(() => worktrees.prepare(preflight, prepareOperation(preflight))).toThrow(
      /identity changed/,
    );
    fs.rmSync(repo.path, { recursive: true });
    fs.renameSync(original, repo.path);

    const root2 = temporaryRoot();
    const repo2 = repository(root2, 'repo');
    const authority2 = new MemoryAuthority();
    const worktrees2 = manager(root2, trackingRunner([]), authority2);
    const preflight2 = worktrees2.preflight([request(repo2)]);
    const moved = `${root2}-moved`;
    authority2.beforeCommit = () => {
      fs.renameSync(root2, moved);
      fs.mkdirSync(root2);
    };
    expect(worktrees2.prepare(preflight2, prepareOperation(preflight2))).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/identity changed/),
    });
    fs.rmSync(root2, { recursive: true, force: true });
    fs.renameSync(moved, root2);
  });

  it('requires runner-held filesystem authority immediately before Git add', () => {
    const root = temporaryRoot();
    const repo = repository(root, 'repo');
    const replacement = repository(root, 'replacement');
    const authority = new MemoryAuthority();
    let swapped = false;
    const original = path.join(root, 'repo-original');
    const runner: GitRunner = (invocation) => {
      if (!swapped && invocation.argv[0] === 'worktree' && invocation.argv[1] === 'add') {
        swapped = true;
        fs.renameSync(repo.path, original);
        fs.symlinkSync(replacement.path, repo.path, 'dir');
      }
      invocation.effectAuthority.assertOwned();
      return invocation.execute();
    };
    const worktrees = manager(root, runner, authority);
    const preflight = worktrees.preflight([request(repo)]);
    expect(worktrees.prepare(preflight, prepareOperation(preflight))).toMatchObject({
      status: expect.stringMatching(/failed|cleanup_blocked/),
      error: expect.stringMatching(
        /identity changed|symbolic link|repository top-level must be a direct directory/,
      ),
    });
    expect(
      git(replacement.path, ['branch', '--list', managedRepository(preflight).branchName]).stdout,
    ).toBe('');
    fs.unlinkSync(repo.path);
    fs.renameSync(original, repo.path);
  });
  it('revalidates every repository after intent commit and before the first add', () => {
    const root = temporaryRoot();
    const first = repository(root, 'first');
    const second = repository(root, 'second');
    const authority = new MemoryAuthority();
    const calls: GitInvocation[] = [];
    let changed = false;
    authority.beforeCommit = () => {
      if (changed) return;
      changed = true;
      fs.writeFileSync(path.join(second.path, 'tracked.txt'), 'later\n');
      expect(git(second.path, ['add', 'tracked.txt']).exitCode).toBe(0);
      expect(git(second.path, ['commit', '-m', 'later']).exitCode).toBe(0);
    };
    const worktrees = manager(root, trackingRunner(calls), authority);
    const preflight = worktrees.preflight([request(first), request(second)]);
    const result = worktrees.prepare(preflight, prepareOperation(preflight));
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/changed after canonical intent/);
    expect(calls.some((call) => call.argv[0] === 'worktree' && call.argv[1] === 'add')).toBe(false);
    expect(
      [...authority.records.values()].every((record) => record.lifecycle === 'preparing'),
    ).toBe(true);
    expect(git(second.path, ['reset', '--hard', second.sha]).exitCode).toBe(0);
    authority.beforeCommit = null;
    const restarted = manager(root, trackingRunner(calls), authority);
    const recovery = restarted.preflight([request(first), request(second)]);
    expect(restarted.prepare(recovery, prepareOperation(recovery))).toMatchObject({
      status: 'ready',
    });
  });

  it('does not compensate after a concurrent canonical ready transition wins ownership', () => {
    const root = temporaryRoot();
    const first = repository(root, 'first');
    const second = repository(root, 'second');
    const authority = new MemoryAuthority();
    const calls: GitInvocation[] = [];
    let addCount = 0;
    let firstId = '';
    authority.beforeVerifyPreparing = (worktreeId) => {
      if (worktreeId !== firstId) return;
      const preparing = authority.records.get(worktreeId)!;
      authority.install(
        buildWorktreeRecord({
          ...preparing,
          lifecycle: 'ready',
          registeredWithGit: true,
          clean: true,
          updatedAt: NOW,
        }),
        'concurrent-op',
      );
    };
    const worktrees = manager(
      root,
      trackingRunner(calls, (invocation) => {
        if (invocation.argv[0] === 'worktree' && invocation.argv[1] === 'add' && ++addCount === 2) {
          return { exitCode: 1, stdout: '', stderr: 'second add failed' };
        }
        return undefined;
      }),
      authority,
    );
    const preflight = worktrees.preflight([request(first), request(second)]);
    const firstPrepared = managedRepository(preflight);
    firstId = firstPrepared.worktreeId;
    const result = worktrees.prepare(preflight, prepareOperation(preflight));
    expect(result.error).toContain('second add failed');
    expect(fs.existsSync(firstPrepared.worktreePath)).toBe(true);
    expect(
      calls.some(
        (call) =>
          call.argv[0] === 'worktree' &&
          call.argv[1] === 'remove' &&
          call.argv.includes(firstPrepared.worktreePath),
      ),
    ).toBe(false);
  });

  it('requires a full retained task ref, retains it, and rechecks movement or deletion around removal', () => {
    const root = temporaryRoot();
    const repo = repository(root, 'repo');
    const authority = new MemoryAuthority();
    const calls: GitInvocation[] = [];
    const prepared = prepareReady(root, repo, authority, calls);
    let pending = authorizeCleanup(
      authority,
      prepared.worktree,
      coordinatorAuthorization(),
      prepared.worktree.headSha,
    );
    const naked = prepared.worktrees.cleanup({
      ...cleanupRequest(pending),
      retainedRef: pending.headSha,
    });
    expect(naked).toMatchObject({
      status: 'cleanup_blocked',
      worktree: { cleanupBlock: { code: 'head_not_durable' } },
    });
    expect(fs.existsSync(pending.worktreePath)).toBe(true);

    const retainedRef = `refs/heads/${pending.branchName}`;
    pending = authorizeCleanup(
      authority,
      naked.worktree,
      coordinatorAuthorization('cleanup-op-2'),
      retainedRef,
    );
    let deleteDuringRemove = true;
    const moving = manager(
      root,
      trackingRunner(calls, (invocation) => {
        if (
          deleteDuringRemove &&
          invocation.argv[0] === 'worktree' &&
          invocation.argv[1] === 'remove'
        ) {
          deleteDuringRemove = false;
          const result = invocation.execute();
          expect(git(repo.path, ['update-ref', '-d', retainedRef]).exitCode).toBe(0);
          return result;
        }
        return undefined;
      }),
      authority,
    );
    const result = moving.cleanup({ ...cleanupRequest(pending, 'cleanup-op-2'), retainedRef });
    expect(calls).toContainEqual(
      expect.objectContaining({
        argv: ['rev-parse', '--verify', '--quiet', `${retainedRef}^{commit}`],
        cwdIdentity: expect.objectContaining({ realPath: repo.path }),
      }),
    );
    expect(result).toMatchObject({
      status: 'cleanup_blocked',
      worktree: { cleanupBlock: { code: 'head_not_durable' } },
    });
    expect(fs.existsSync(result.worktree.worktreePath)).toBe(true);
    expect(calls.some((call) => call.argv[0] === 'worktree' && call.argv[1] === 'remove')).toBe(
      false,
    );
    expect(calls.some((call) => call.argv.includes('--force'))).toBe(false);
  });

  it('rejects retained-ref movement even when the original HEAD remains reachable', () => {
    const root = temporaryRoot();
    const repo = repository(root, 'repo');
    const authority = new MemoryAuthority();
    const prepared = prepareReady(root, repo, authority);
    const retainedRef = `refs/heads/${prepared.worktree.branchName}`;
    const pending = authorizeCleanup(
      authority,
      prepared.worktree,
      coordinatorAuthorization(),
      retainedRef,
    );
    fs.writeFileSync(path.join(repo.path, 'tracked.txt'), 'descendant\n');
    expect(git(repo.path, ['add', 'tracked.txt']).exitCode).toBe(0);
    expect(git(repo.path, ['commit', '-m', 'descendant']).exitCode).toBe(0);
    const descendant = git(repo.path, ['rev-parse', 'HEAD']).stdout.trim();

    const moving = manager(
      root,
      trackingRunner([], (invocation) => {
        if (invocation.argv[0] === 'worktree' && invocation.argv[1] === 'remove') {
          const result = invocation.execute();
          expect(git(repo.path, ['update-ref', retainedRef, descendant]).exitCode).toBe(0);
          return result;
        }
        return undefined;
      }),
      authority,
    );
    expect(moving.cleanup({ ...cleanupRequest(pending), retainedRef })).toMatchObject({
      status: 'cleanup_blocked',
      worktree: { cleanupBlock: { code: 'head_not_durable' } },
    });
    expect(git(repo.path, ['rev-parse', retainedRef]).stdout.trim()).toBe(pending.headSha);
  });

  it('preserves ambiguous Git failures instead of treating them as a negative repository probe', () => {
    const root = temporaryRoot();
    const repo = repository(root, 'repo');
    const authority = new MemoryAuthority();
    const ambiguous = manager(
      root,
      trackingRunner([], (invocation) =>
        invocation.argv[0] === 'rev-parse' && invocation.argv[1] === '--show-toplevel'
          ? { exitCode: 128, stdout: '', stderr: 'fatal: unsafe repository ownership' }
          : undefined,
      ),
      authority,
    );
    expect(() => ambiguous.preflight([request(repo, { isolationRequired: false })])).toThrow(
      /unsafe repository ownership/,
    );

    const failedRefProbe = manager(
      root,
      trackingRunner([], (invocation) =>
        invocation.argv[0] === 'rev-parse' &&
        invocation.argv[3]?.startsWith('refs/heads/zigrix/tasks/')
          ? { exitCode: 128, stdout: '', stderr: 'injected ref probe execution failure' }
          : undefined,
      ),
      new MemoryAuthority(),
    );
    expect(() => failedRefProbe.preflight([request(repo)])).toThrow(
      /injected ref probe execution failure/,
    );
  });

  it('blocks cleanup when the owned branch was moved to another registered worktree path', () => {
    const root = temporaryRoot();
    const repo = repository(root, 'repo');
    const authority = new MemoryAuthority();
    const prepared = prepareReady(root, repo, authority);
    const pending = authorizeCleanup(authority, prepared.worktree);
    const movedPath = path.join(root, 'moved-owned-worktree');
    expect(git(repo.path, ['worktree', 'move', pending.worktreePath, movedPath]).exitCode).toBe(0);
    expect(git(movedPath, ['switch', '--detach']).exitCode).toBe(0);
    expect(
      git(repo.path, ['branch', '-m', pending.branchName, `${pending.branchName}-renamed`])
        .exitCode,
    ).toBe(0);

    expect(prepared.worktrees.cleanup(cleanupRequest(pending))).toMatchObject({
      status: 'cleanup_blocked',
      worktree: { cleanupBlock: { code: 'worktree_not_registered' } },
    });
    expect(fs.existsSync(movedPath)).toBe(true);
    expect(git(repo.path, ['worktree', 'list', '--porcelain']).stdout).toContain(movedPath);
  });
  it('appends immutable cleanup history when the current Coordinator retries a blocked attempt', () => {
    const root = temporaryRoot();
    const repo = repository(root, 'repo');
    const authority = new MemoryAuthority();
    const prepared = prepareReady(root, repo, authority);
    const pending = authorizeCleanup(authority, prepared.worktree);
    const dirtyPath = path.join(pending.worktreePath, 'dirty.txt');
    fs.writeFileSync(dirtyPath, 'dirty\n');
    const blocked = prepared.worktrees.cleanup(cleanupRequest(pending)).worktree;
    expect(blocked.cleanupAttempts).toHaveLength(1);
    expect(blocked.cleanupAttempts?.[0]).toMatchObject({ status: 'blocked' });

    fs.rmSync(dirtyPath);
    const retryAuthorization = coordinatorAuthorization('cleanup-op-2');
    const retry = authorizeCleanup(authority, blocked, retryAuthorization);
    expect(retry.cleanupAttempts?.[0]).toEqual(blocked.cleanupAttempts?.[0]);
    expect(prepared.worktrees.cleanup(cleanupRequest(retry, 'cleanup-op-2'))).toMatchObject({
      status: 'cleaned',
      worktree: {
        cleanupAttempts: [
          expect.objectContaining({ status: 'blocked' }),
          expect.objectContaining({ status: 'cleaned', attemptGeneration: 2 }),
        ],
      },
    });
  });
  it('rejects a replacement clone at canonical paths without adopting or mutating it', () => {
    const root = temporaryRoot();
    const repo = repository(root, 'repo');
    const authority = new MemoryAuthority();
    const prepared = prepareReady(root, repo, authority);
    const pending = authorizeCleanup(authority, prepared.worktree);
    const original = path.join(root, 'repo-original');
    fs.renameSync(repo.path, original);
    expect(git(root, ['clone', original, repo.path]).exitCode).toBe(0);
    fs.linkSync(
      path.join(original, '.git', 'zigrix-repository-instance.json'),
      path.join(repo.path, '.git', 'zigrix-repository-instance.json'),
    );

    expect(prepared.worktrees.cleanup(cleanupRequest(pending))).toMatchObject({
      status: 'cleanup_blocked',
      worktree: { cleanupBlock: { code: 'worktree_not_registered' } },
    });
    expect(fs.existsSync(path.join(repo.path, '.git', 'zigrix-repository-instance.json'))).toBe(
      true,
    );
    expect(fs.existsSync(pending.worktreePath)).toBe(true);
  });
  it('does not mutate an external target through a swapped worktree-root parent', () => {
    const root = temporaryRoot();
    const external = path.join(root, 'external');
    const state = path.join(root, 'state');
    fs.mkdirSync(external);
    fs.mkdirSync(state);
    fs.symlinkSync(external, path.join(state, 'children'), 'dir');
    expect(
      () =>
        new DefaultWorktreeManager({
          runner: trackingRunner([]),
          authority: new MemoryAuthority(),
          worktreeRoot: path.join(state, 'children', 'nested'),
          now: () => new Date(NOW),
        }),
    ).toThrow(/direct directory|symbolic-link|symbolic link/);
    expect(fs.existsSync(path.join(external, 'nested'))).toBe(false);
  });
  it.skipIf(process.platform !== 'darwin')(
    'creates worktree roots through Darwin /var aliases',
    () => {
      const physicalRoot = temporaryRoot();
      expect(physicalRoot.startsWith('/private/var/')).toBe(true);
      const aliasRoot = physicalRoot.slice('/private'.length);
      const repo = repository(physicalRoot, 'repo');
      const authority = new MemoryAuthority();
      const calls: GitInvocation[] = [];
      const worktrees = manager(aliasRoot, trackingRunner(calls), authority);
      const preflight = worktrees.preflight([request(repo)]);
      const result = worktrees.prepare(preflight, prepareOperation(preflight));
      expect(result).toMatchObject({ status: 'ready' });
      expect(result.worktrees[0]!.worktreePath.startsWith('/private/var/')).toBe(true);
    },
  );
  it.each([
    ['cleaned', false],
    ['cleanup_blocked', false],
    ['cleaned', true],
    ['cleanup_blocked', true],
  ] as const)(
    'rejects conflicting retainedRef replay of a %s terminal cleanup receipt (explicit ref: %s)',
    (status, explicitRef) => {
      const root = temporaryRoot();
      const repo = repository(root, 'repo');
      const authority = new MemoryAuthority();
      const prepared = prepareReady(root, repo, authority);
      const requestedRef = explicitRef
        ? `refs/zigrix/tasks/${createHash('sha256')
            .update(
              JSON.stringify({
                domain: 'zigrix.worktree-retention.v1',
                ownership: prepared.worktree.ownership,
                worktreeId: prepared.worktree.worktreeId,
              }),
            )
            .digest('hex')}`
        : undefined;
      const pending = authorizeCleanup(
        authority,
        prepared.worktree,
        coordinatorAuthorization(),
        requestedRef ?? null,
      );
      const calls: GitInvocation[] = [];
      const cleanupManager = manager(
        root,
        trackingRunner(calls, (invocation) =>
          status === 'cleanup_blocked' &&
          invocation.argv[0] === 'worktree' &&
          invocation.argv[1] === 'remove'
            ? { exitCode: 1, stdout: '', stderr: 'simulated non-force removal failure' }
            : undefined,
        ),
        authority,
      );
      const originalRequest = {
        ...cleanupRequest(pending),
        ...(requestedRef === undefined ? {} : { retainedRef: requestedRef }),
      };
      const terminal = cleanupManager.cleanup(originalRequest);
      expect(terminal.status).toBe(status);
      expect(terminal.worktree.cleanupAttempts?.at(-1)?.effectReceipt).not.toBeNull();
      expect(cleanupManager.cleanup(originalRequest)).toEqual(terminal);
      const beforeConflict = calls.length;
      expect(() =>
        cleanupManager.cleanup({
          ...originalRequest,
          retainedRef: `refs/zigrix/tasks/${'f'.repeat(64)}`,
        }),
      ).toThrow(/replay changed semantic request bytes/);
      expect(calls).toHaveLength(beforeConflict);
      expect(authority.records.get(pending.worktreeId)).toEqual(terminal.worktree);
      expect(cleanupManager.cleanup(originalRequest)).toEqual(terminal);
      assertNoUnsafeGit(calls);
    },
  );

  it('restarts cleanup idempotently without deleting the retained branch', () => {
    const root = temporaryRoot();
    const repo = repository(root, 'repo');
    const authority = new MemoryAuthority();
    const calls: GitInvocation[] = [];
    const prepared = prepareReady(root, repo, authority, calls);
    const pending = authorizeCleanup(authority, prepared.worktree);
    let retentionClaimObserved = false;
    const cleanupManager = manager(
      root,
      trackingRunner(calls, (invocation) => {
        if (invocation.argv[0] === 'update-ref') {
          retentionClaimObserved = true;
          expect(authority.records.get(pending.worktreeId)?.cleanupAttempts?.at(-1)?.status).toBe(
            'effect_claimed',
          );
        }
        return undefined;
      }),
      authority,
    );
    const cleaned = cleanupManager.cleanup(cleanupRequest(pending));
    expect(cleaned).toMatchObject({
      status: 'cleaned',
      worktree: {
        durableRef: expect.stringMatching(/^refs\/zigrix\/tasks\/[0-9a-f]{64}$/),
        registeredWithGit: false,
      },
    });
    expect(retentionClaimObserved).toBe(true);
    expect(git(repo.path, ['show-ref', '--verify', cleaned.worktree.durableRef!]).exitCode).toBe(0);
    const removeCount = calls.filter(
      (call) => call.argv[0] === 'worktree' && call.argv[1] === 'remove',
    ).length;
    expect(cleanupManager.cleanup(cleanupRequest(cleaned.worktree))).toEqual(cleaned);
    expect(
      calls.filter((call) => call.argv[0] === 'worktree' && call.argv[1] === 'remove'),
    ).toHaveLength(removeCount);
    assertNoUnsafeGit(calls);
  });
});
