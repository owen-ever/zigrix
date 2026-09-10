import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { buildDefaultConfig } from '../src/config/defaults.js';
import type { ZigrixConfig } from '../src/config/schema.js';
import {
  expectIsoTimestamp,
  expectJsonValue,
  listCanonicalJsonFiles,
  type OperationReference,
  readCanonicalJsonFile,
  withCanonicalStoreLock,
  writeCanonicalJsonFileAtomic,
} from '../src/state/control-plane-schema.js';
import {
  ActorContextAuthority,
  deriveActorAuthorityFloorFile,
} from '../src/state/actor-context.js';
import {
  listDispatchAttemptRecords,
  type DispatchAttemptRecord,
  validateDispatchAttemptRecord,
  writeDispatchAttemptRecord,
} from '../src/state/dispatch-attempts.js';
import { EventSequencer } from '../src/state/event-sequencer.js';
import {
  bootstrapGoalRecord,
  listGoalRecords,
  type GoalRecord,
  validateGoalRecord,
  validateGoalRecordTransition,
} from '../src/state/goals.js';
import {
  MutationCoordinator,
  type AtomicChildWrite,
  type MutationCrashPoint,
} from '../src/state/mutation-coordinator.js';
import {
  ensureBaseState,
  resolveGoalPath,
  resolveRepositoryPath,
  resolvePaths,
  type ZigrixPaths,
} from '../src/state/paths.js';
import {
  buildRepositoryChildWrite,
  bootstrapRepositoryRecord,
  buildRepositoryRecord,
  listRepositoryRecords,
  listWorktreeRecords,
  readRepositoryRecord,
  type CleanupEffectIdentity,
  type RepositoryIdentity,
  type RepositoryRecord,
  type WorktreeRecord,
  validateRepositoryRecordTransition,
  validateRepositoryRecord,
  validateWorktreeRecord,
  validateWorktreeCleanupCompletionTransition,
  validateWorktreeRecordTransition,
  writeWorktreeRecord,
  writeRepositoryRecord,
} from '../src/state/worktrees.js';

const T0 = '2026-07-13T00:00:00.000Z';
const T1 = '2026-07-13T00:00:01.000Z';

function paths(): ZigrixPaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-canonical-state-'));
  const resolved = resolvePaths(buildDefaultConfig(path.join(root, 'state')) as unknown as ZigrixConfig);
  ensureBaseState(resolved);
  return resolved;
}

function operation(
  goalId: string,
  allowedOperation: OperationReference['allowedOperation'],
  expectedGoalRevision = 0,
  actorKind: OperationReference['actor']['actorKind'] = 'administrator',
): OperationReference {
  return {
    operationId: `${allowedOperation}-${expectedGoalRevision}-${actorKind}`,
    goalId,
    allowedOperation,
    actor: { actorKind, principalId: `${actorKind}-1`, bindingGeneration: actorKind === 'administrator' ? 1 : 0 },
    expectedGoalRevision,
    ingressSeq: null,
    submittedAt: expectedGoalRevision === 0 ? T0 : T1,
  };
}

function coordinatorOperation(
  allowedOperation: OperationReference['allowedOperation'],
  principalId: string,
  bindingGeneration: number,
): OperationReference {
  return {
    ...operation('goal-a', allowedOperation, 0, 'coordinator'),
    actor: { actorKind: 'coordinator', principalId, bindingGeneration },
  };
}

function goal(goalId = 'goal-a'): GoalRecord {
  return {
    schemaVersion: 1,
    kind: 'goal',
    goalId,
    revision: 0,
    status: 'open',
    taskMemberships: [],
    dagEdges: [],
    coordinatorBinding: {
      coordinatorAgentId: null,
      bindingGeneration: 0,
      changedBy: operation(goalId, 'create_goal'),
      changedAt: T0,
    },
    administratorBindingGeneration: 1,
    approvals: [],
    legacyProvenance: [],
    createdAt: T0,
    updatedAt: T0,
  };
}

function attempt(dispatchId: string, generation: number, status: DispatchAttemptRecord['status'] = 'queued'): DispatchAttemptRecord {
  const terminal = ['success', 'failed', 'timed_out', 'cancelled'].includes(status);
  return {
    schemaVersion: 1,
    kind: 'dispatch_attempt',
    goalId: 'goal-a',
    taskId: 'task-a',
    unitId: 'unit-a',
    dispatchId,
    dispatchGeneration: generation,
    status,
    ownerAgentId: 'worker-a',
    adapterId: 'adapter-a',
    fence: {
      goalRevision: 0,
      dispatchId,
      dispatchGeneration: generation,
      executionPlanHash: 'a'.repeat(64),
      executionPlanVersion: 1,
      issuedBy: operation('goal-a', 'create_dispatch'),
      issuedAt: T0,
      invalidatedByOperationId: status === 'invalidated' ? 'invalidate-operation' : null,
      invalidatedAt: status === 'invalidated' ? T1 : null,
    },
    result: terminal ? {
      status: status as 'success' | 'failed' | 'timed_out' | 'cancelled',
      completedAt: T1,
      evidenceRefs: [],
      resultHash: `result-${dispatchId}`,
      errorCode: status === 'success' ? null : 'terminal',
      errorMessage: status === 'success' ? null : 'terminal result',
    } : null,
    createdAt: T0,
    startedAt: status === 'queued' ? null : T0,
    lastHeartbeatAt: status === 'queued' ? null : T0,
    updatedAt: status === 'queued' ? T0 : T1,
  };
}

function worktree(lifecycle: WorktreeRecord['lifecycle'] = 'cleanup_pending'): WorktreeRecord {
  return {
    schemaVersion: 1,
    kind: 'worktree',
    worktreeId: 'worktree-a',
    ownership: {
      goalId: 'goal-a',
      taskId: 'task-a',
      repositoryId: 'repository-a',
      baseSha: 'a'.repeat(40),
    },
    worktreePath: '/tmp/zigrix/worktree-a',
    branchName: 'zigrix/worktree-a',
    headSha: 'b'.repeat(40),
    lifecycle,
    registeredWithGit: lifecycle !== 'cleaned',
    clean: true,
    hasUnmergedChanges: false,
    durableRef: 'refs/heads/zigrix/worktree-a',
    cleanupAuthorizedBy: ['cleanup_pending', 'cleanup_blocked', 'cleaned'].includes(lifecycle)
      ? coordinatorOperation('authorize_cleanup', 'coordinator-1', 1)
      : null,
    cleanupBlock: null,
    createdAt: T0,
    updatedAt: lifecycle === 'cleaned' ? T1 : T0,
  };
}

function repositoryIdentity(): RepositoryIdentity {
  const gitCommonDir = '/tmp/zigrix/repository-a/.git';
  return {
    repositoryId: createHash('sha256').update(gitCommonDir).digest('hex'),
    gitTopLevel: '/tmp/zigrix/repository-a',
    gitCommonDir,
    repositoryInstanceId: 'd'.repeat(64),
    repositoryAnchorDev: '1',
    repositoryAnchorIno: '2',
    baseSha: 'a'.repeat(40),
  };
}

function repositoryRecord(): RepositoryRecord {
  const identity = repositoryIdentity();
  return buildRepositoryRecord(identity, {
    goalId: 'goal-a',
    taskId: 'task-a',
    baseSha: identity.baseSha,
    registeredAt: T0,
  }, T0);
}

function appendedRepository(current: RepositoryRecord): RepositoryRecord {
  const identity = repositoryIdentity();
  return buildRepositoryRecord(identity, {
    goalId: 'goal-a',
    taskId: 'task-b',
    baseSha: identity.baseSha,
    registeredAt: T1,
  }, T1, current);
}
function administratorAuthority(state: ZigrixPaths): ActorContextAuthority {
  const nonceLedgerFile = path.join(state.ingressDir, 'actor-nonces.json');
  return new ActorContextAuthority({
    issuers: {
      'canonical-test': {
        secret: 'canonical-state-test-secret-at-least-32-bytes',
        allowedActorKinds: ['administrator'],
      },
    },
    nonceLedgerFile,
    authorityFloorFile: deriveActorAuthorityFloorFile(nonceLedgerFile),
    now: () => new Date(T1),
    nonceFactory: () => randomUUID(),
  });
}

function ensureGoalRecord(state: ZigrixPaths, goalId: string): void {
  if (!listGoalRecords(state).some((record) => record.goalId === goalId)) {
    bootstrapGoalRecord(state, goal(goalId));
  }
}
function initializedEventSequencer(state: ZigrixPaths): EventSequencer {
  const sequencer = new EventSequencer(state, { now: () => T1 });
  sequencer.state();
  return sequencer;
}

function publishRepositoryFixture(
  state: ZigrixPaths,
  candidate: RepositoryRecord,
  current: RepositoryRecord | null,
  goalId: string,
): void {
  const eventSequencer = initializedEventSequencer(state);
  ensureGoalRecord(state, goalId);
  const authority = administratorAuthority(state);
  const coordinator = new MutationCoordinator({
    paths: state,
    actorAuthority: authority,
    sequencingMode: 'canonical',
    eventSequencer,
    now: () => new Date(T1),
  });
  const operationId = randomUUID();
  const currentGoal = listGoalRecords(state).find((record) => record.goalId === goalId)!;
  const actor = authority.issue({
    issuer: 'canonical-test',
    actorKind: 'administrator',
    principalId: 'administrator-1',
    bindingGeneration: 1,
    goalId,
    allowedOperation: 'prepare_worktree',
    operationId,
    ttlMs: 60_000,
  });
  coordinator.submit({
    operationId,
    goalId,
    allowedOperation: 'prepare_worktree',
    expectedGoalRevision: currentGoal.revision,
    payload: {},
  }, actor);
  coordinator.drainGoal(goalId, (baseGoal) => ({
    goal: {
      ...baseGoal,
      revision: baseGoal.revision + 1,
      updatedAt: T1,
    },
    childWrites: [buildRepositoryChildWrite(candidate, current, goalId)],
    result: { ok: true },
  }), operationId);
}

function repositoryCasHarness(
  current: RepositoryRecord,
  candidate: RepositoryRecord,
  alterWrite?: (write: AtomicChildWrite) => AtomicChildWrite,
  publishedCurrentContent = `${JSON.stringify(current, null, 2)}\n`,
  state = paths(),
  goalId = 'goal-a',
  crash?: (point: MutationCrashPoint, operationId?: string) => void,
): {
  apply: () => void;
  recover: () => void;
  currentContent: string;
  filePath: string;
  state: ZigrixPaths;
} {
  const eventSequencer = initializedEventSequencer(state);
  ensureGoalRecord(state, goalId);
  const filePath = resolveRepositoryPath(state, current.repositoryId);
  const canonicalCurrentContent = `${JSON.stringify(current, null, 2)}\n`;
  if (readRepositoryRecord(state, current.repositoryId) === null) {
    if (publishedCurrentContent === canonicalCurrentContent) {
      publishRepositoryFixture(state, current, null, current.bindings[0]!.goalId);
    } else {
      bootstrapRepositoryRecord(state, current);
    }
  }
  ensureGoalRecord(state, goalId);
  if (publishedCurrentContent !== canonicalCurrentContent) {
    fs.writeFileSync(filePath, publishedCurrentContent, 'utf8');
  }
  const authority = administratorAuthority(state);
  const coordinator = new MutationCoordinator({
    paths: state,
    actorAuthority: authority,
    sequencingMode: 'canonical',
    eventSequencer,
    now: () => new Date(T1),
    onCrashPoint: crash,
  });
  const currentContent = publishedCurrentContent;
  const operationId = randomUUID();
  const actor = authority.issue({
    issuer: 'canonical-test',
    actorKind: 'administrator',
    principalId: 'administrator-1',
    bindingGeneration: 1,
    goalId,
    allowedOperation: 'prepare_worktree',
    operationId,
    ttlMs: 60_000,
  });
  coordinator.submit({
    operationId,
    goalId,
    allowedOperation: 'prepare_worktree',
    expectedGoalRevision: listGoalRecords(state).find((record) => record.goalId === goalId)!.revision,
    payload: {},
  }, actor);
  const builtWrite = buildRepositoryChildWrite(candidate, current, goalId);
  const childWrite = alterWrite?.(builtWrite as AtomicChildWrite) ?? builtWrite;

  return {
    currentContent,
    filePath,
    state,
    recover: () => coordinator.recoverGoal(goalId),
    apply: () => {
      coordinator.drainGoal(goalId, (currentGoal) => ({
        goal: {
          ...currentGoal,
          revision: currentGoal.revision + 1,
          updatedAt: T1,
        },
        childWrites: [childWrite],
        result: { ok: true },
      }), operationId);
    },
  };
}

function spawnContender(
  pathsValue: ZigrixPaths,
  record: DispatchAttemptRecord | WorktreeRecord,
  store: 'dispatch' | 'worktree',
  expectedGoalRevision = 0,
): { ready: Promise<void>; start: () => void; done: Promise<{ code: number; error: string }> } {
  const moduleUrl = pathToFileURL(path.resolve(
    store === 'dispatch' ? 'src/state/dispatch-attempts.ts' : 'src/state/worktrees.ts',
  )).href;
  const source = `
    const store = await import(process.env.MODULE_URL);
    try {
      const record = JSON.parse(process.env.RECORD);
      if (process.env.STORE === 'dispatch') {
        process.stdout.write('ready\\n');
        await new Promise((resolve) => process.stdin.once('data', resolve));
        store.writeDispatchAttemptRecord(JSON.parse(process.env.PATHS), record);
      } else {
        const { randomUUID } = await import('node:crypto');
        const { ActorContextAuthority, deriveActorAuthorityFloorFile } = await import(
          ${JSON.stringify(pathToFileURL(path.resolve('src/state/actor-context.ts')).href)}
        );
        const { MutationCoordinator } = await import(
          ${JSON.stringify(pathToFileURL(path.resolve('src/state/mutation-coordinator.ts')).href)}
        );
        const { EventSequencer } = await import(
          ${JSON.stringify(pathToFileURL(path.resolve('src/state/event-sequencer.ts')).href)}
        );
        const state = JSON.parse(process.env.PATHS);
        const operationId = process.env.OPERATION_ID;
        const nonceLedgerFile = state.ingressDir + '/actor-nonces-' + operationId + '.json';
        const authority = new ActorContextAuthority({
          issuers: {
            'canonical-test': {
              secret: 'canonical-state-test-secret-at-least-32-bytes',
              allowedActorKinds: ['administrator'],
            },
          },
          nonceLedgerFile,
          authorityFloorFile: deriveActorAuthorityFloorFile(nonceLedgerFile),
          now: () => new Date(${JSON.stringify(T1)}),
          nonceFactory: () => randomUUID(),
        });
        const coordinator = new MutationCoordinator({
          paths: state,
          actorAuthority: authority,
          sequencingMode: 'canonical',
          eventSequencer: new EventSequencer(state, { now: () => ${JSON.stringify(T1)} }),
          now: () => new Date(${JSON.stringify(T1)}),
        });
        const actor = authority.issue({
          issuer: 'canonical-test',
          actorKind: 'administrator',
          principalId: 'administrator-1',
          bindingGeneration: 1,
          goalId: record.ownership.goalId,
          allowedOperation: 'prepare_worktree',
          operationId,
          ttlMs: 60_000,
        });
        coordinator.submit({
          operationId,
          goalId: record.ownership.goalId,
          allowedOperation: 'prepare_worktree',
          expectedGoalRevision: Number(process.env.EXPECTED_GOAL_REVISION),
          payload: {},
        }, actor);
        process.stdout.write('ready\\n');
        await new Promise((resolve) => process.stdin.once('data', resolve));
        coordinator.drainGoal(record.ownership.goalId, (currentGoal) => ({
          goal: {
            ...currentGoal,
            revision: currentGoal.revision + 1,
            updatedAt: ${JSON.stringify(T1)},
          },
          childWrites: [store.buildWorktreeChildWrite(record)],
          result: { ok: true },
        }), operationId);
      }
    } catch (error) {
      process.stderr.write(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', source], {
    env: {
      ...process.env,
      MODULE_URL: moduleUrl,
      PATHS: JSON.stringify(pathsValue),
      RECORD: JSON.stringify(record),
      STORE: store,
      OPERATION_ID: randomUUID(),
      EXPECTED_GOAL_REVISION: String(expectedGoalRevision),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.setEncoding('utf8');
    child.stdout.once('data', (chunk: string) => {
      if (chunk.includes('ready')) resolve();
      else reject(new Error(`contender exited before barrier: ${chunk}`));
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code !== null) reject(new Error(`contender exited before barrier with code ${code}: ${stderr}`));
    });
  });
  const done = new Promise<{ code: number; error: string }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, error: stderr }));
  });
  return { ready, start: () => child.stdin.end('go\n'), done };
}

function spawnLockContender(
  lockPath: string,
  activePath: string,
  logPath: string,
  options: { observeOwnerPath?: string; restoreOwnerPath?: string } = {},
) {
  const moduleUrl = pathToFileURL(path.resolve('src/state/control-plane-schema.ts')).href;
  const source = String.raw`
    const fs = (await import('node:fs')).default;
    const { execFileSync } = await import('node:child_process');
    const store = await import(process.env.MODULE_URL);
    const readControl = () => new Promise((resolve, reject) => {
      let text = '';
      const receive = (chunk) => {
        text += chunk.toString();
        if (!text.includes('\n')) return;
        process.stdin.pause();
        process.stdin.off('data', receive);
        process.stdin.off('end', ended);
        resolve(text);
      };
      const ended = () => reject(new Error('control channel ended before its signal'));
      process.stdin.on('data', receive);
      process.stdin.once('end', ended);
      process.stdin.resume();
    });
    const waitControl = (expected) => execFileSync(process.execPath, ['-e',
      'let text=""; process.stdin.on("data",chunk=>{text+=chunk.toString();if(text.includes("\\n")){if(text!==process.argv[1])process.exitCode=1;process.stdin.destroy();}});process.stdin.on("end",()=>{if(text!==process.argv[1])process.exitCode=1;});',
      expected,
    ], { stdio: [0, 'ignore', 'pipe'], timeout: 10000 });
    const originalLink = fs.linkSync.bind(fs);
    let contended = false;
    fs.linkSync = (from, to) => {
      try { return originalLink(from, to); }
      catch (error) {
        if (!contended && String(to) === process.env.LOCK_PATH && error.code === 'EEXIST') {
          contended = true;
          process.stdout.write('contended\n');
        }
        throw error;
      }
    };
    if (process.env.OBSERVE_OWNER_PATH) {
      const originalOpen = fs.openSync.bind(fs);
      const originalRead = fs.readFileSync.bind(fs);
      const originalLstat = fs.lstatSync.bind(fs);
      const descriptors = new Map();
      let readOwner = false;
      let observed = false;
      let readCtime;
      fs.openSync = (target, ...args) => {
        const descriptor = originalOpen(target, ...args);
        descriptors.set(descriptor, String(target));
        return descriptor;
      };
      fs.readFileSync = (target, ...args) => {
        const result = originalRead(target, ...args);
        if (typeof target === 'number' && descriptors.get(target) === process.env.OBSERVE_OWNER_PATH) {
          readOwner = true;
          readCtime = fs.fstatSync(target).ctimeMs;
        }
        return result;
      };
      fs.lstatSync = (target, ...args) => {
        if (readOwner && !observed && String(target) === process.env.OBSERVE_OWNER_PATH) {
          observed = true;
          process.stdout.write('owner-read\n');
          waitControl('continue\n');
          const stat = Object.assign(originalLstat(target, ...args), { ctimeMs: readCtime + 1 });
          process.stdout.write('owner-observed\n');
          return stat;
        }
        return originalLstat(target, ...args);
      };
    }
    process.stdout.write('ready\n');
    try {
      let control = await readControl();
      if (process.env.RESTORE_OWNER_PATH && control === 'restore\n') {
        const owner = process.env.RESTORE_OWNER_PATH;
        fs.renameSync(owner, owner + '.restoring');
        fs.renameSync(owner + '.restoring', owner);
        process.stdout.write('restored\n');
        control = await readControl();
      }
      if (control !== 'start\n') throw new Error('unexpected start signal');
      store.withCanonicalStoreLock(process.env.LOCK_PATH, () => {
        const descriptor = fs.openSync(process.env.ACTIVE_PATH, 'wx');
        try {
          process.stdout.write('entered\n');
          waitControl('release\n');
          fs.appendFileSync(process.env.LOG_PATH, process.pid + '\n');
        } finally {
          fs.closeSync(descriptor);
          fs.unlinkSync(process.env.ACTIVE_PATH);
        }
      });
    } catch (error) {
      process.stderr.write(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
    process.stdin.destroy();
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', source], {
    env: {
      ...process.env, MODULE_URL: moduleUrl, LOCK_PATH: lockPath,
      ACTIVE_PATH: activePath, LOG_PATH: logPath,
      ...(options.observeOwnerPath === undefined ? {} : { OBSERVE_OWNER_PATH: options.observeOwnerPath }),
      ...(options.restoreOwnerPath === undefined ? {} : { RESTORE_OWNER_PATH: options.restoreOwnerPath }),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  type Signal = 'ready' | 'contended' | 'entered' | 'owner-read' | 'owner-observed' | 'restored';
  const signals = new Map<Signal, { promise: Promise<void>; resolve: () => void }>();
  for (const name of ['ready', 'contended', 'entered', 'owner-read', 'owner-observed', 'restored'] as const) {
    let resolve!: () => void;
    const promise = new Promise<void>((signal) => { resolve = signal; });
    signals.set(name, { promise, resolve });
  }
  let stdout = '';
  let stderr = '';
  let closed = false;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
    let newline: number;
    while ((newline = stdout.indexOf('\n')) >= 0) {
      const line = stdout.slice(0, newline);
      stdout = stdout.slice(newline + 1);
      signals.get(line as Signal)?.resolve();
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
  const done = new Promise<{ code: number; error: string }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      closed = true;
      resolve({ code: code ?? -1, error: stderr });
    });
  });
  const signal = (name: Signal) => signals.get(name)!.promise;
  const waitFor = (name: Signal) => Promise.race([
    signal(name),
    done.then((result) => { throw new Error(`contender exited before ${name}: ${result.error}`); }),
  ]);
  return {
    signal, waitFor, done,
    start: () => child.stdin.write('start\n'),
    restore: () => child.stdin.write('restore\n'),
    continueRead: () => child.stdin.write('continue\n'),
    release: () => child.stdin.end('release\n'),
    stop: () => { if (!closed) { child.stdin.destroy(); child.kill('SIGTERM'); } },
  };
}

describe('canonical state regressions', () => {
  it('enforces context operation allowlists and revision relationships', () => {
    const unrelatedTask = {
      ...goal(),
      revision: 1,
      taskMemberships: [{
        taskId: 'task-a', lifecycle: 'active' as const, requiredUnitIds: ['unit-a'],
        addedBy: operation('goal-a', 'pause'), addedAt: T1,
      }],
      updatedAt: T1,
    };
    expect(() => validateGoalRecord(unrelatedTask)).toThrow(/allowedOperation|expected one/);

    const wrongEdge = {
      ...unrelatedTask,
      taskMemberships: [
        { ...unrelatedTask.taskMemberships[0], addedBy: operation('goal-a', 'add_task') },
        { taskId: 'task-b', lifecycle: 'active' as const, requiredUnitIds: ['unit-b'], addedBy: operation('goal-a', 'add_task'), addedAt: T1 },
      ],
      dagEdges: [{
        prerequisiteTaskId: 'task-a', dependentTaskId: 'task-b',
        addedBy: operation('goal-a', 'add_task'), addedAt: T1,
      }],
    };
    expect(() => validateGoalRecord(wrongEdge)).toThrow(/allowedOperation|expected one/);

    const wrongFence = attempt('dispatch-a', 1);
    wrongFence.fence.issuedBy = operation('goal-a', 'record_observation');
    expect(() => validateDispatchAttemptRecord(wrongFence)).toThrow(/create_dispatch/);

    const wrongCleanup = worktree();
    wrongCleanup.cleanupAuthorizedBy = operation('goal-a', 'pause');
    expect(() => validateWorktreeRecord(wrongCleanup)).toThrow(/authorize_cleanup/);

    wrongCleanup.cleanupAuthorizedBy = operation('goal-a', 'authorize_cleanup');
    expect(() => validateWorktreeRecord(wrongCleanup)).toThrow(/Coordinator authority/);
  });


  it('publishes an exact-hash repository binding append through MutationCoordinator', () => {
    const current = repositoryRecord();
    const candidate = appendedRepository(current);
    const harness = repositoryCasHarness(current, candidate);

    expect(() => validateRepositoryRecordTransition(
      current,
      candidate,
      'test.repository',
    )).not.toThrow();
    expect(harness.apply).not.toThrow();
    expect(fs.readFileSync(harness.filePath, 'utf8')).toBe(`${JSON.stringify(candidate, null, 2)}\n`);
    expect(listGoalRecords(harness.state)[0]?.revision).toBe(2);
  });
  it('accepts an exact-byte repository CAS no-op for deterministic resume', () => {
    const current = repositoryRecord();
    const harness = repositoryCasHarness(current, current);

    expect(harness.apply).not.toThrow();
    expect(fs.readFileSync(harness.filePath, 'utf8')).toBe(harness.currentContent);
  });

  it('serializes append-only repository bindings globally across Goals without assigning ownership', () => {
    const state = paths();
    const current = repositoryRecord();
    const firstCandidate = appendedRepository(current);
    let crashArmed = true;
    const first = repositoryCasHarness(
      current,
      firstCandidate,
      undefined,
      `${JSON.stringify(current, null, 2)}\n`,
      state,
      'goal-a',
      (point) => {
        if (crashArmed && point === 'prepared_journal') {
          throw new Error('repository prepared crash');
        }
      },
    );
    expect(first.apply).toThrow('repository prepared crash');
    crashArmed = false;
    expect(first.recover).not.toThrow();

    const identity = repositoryIdentity();
    const secondCandidate = buildRepositoryRecord(identity, {
      goalId: 'goal-b',
      taskId: 'task-c',
      baseSha: identity.baseSha,
      registeredAt: T1,
    }, T1, firstCandidate);
    const second = repositoryCasHarness(
      firstCandidate,
      secondCandidate,
      undefined,
      `${JSON.stringify(firstCandidate, null, 2)}\n`,
      state,
      'goal-b',
    );
    second.apply();

    expect(fs.readFileSync(second.filePath, 'utf8')).toBe(`${JSON.stringify(secondCandidate, null, 2)}\n`);
    expect(first.recover).not.toThrow();

    const isolatedState = paths();
    const rewritten = {
      ...current,
      bindings: [{ ...current.bindings[0]!, baseSha: 'b'.repeat(40) }],
    };
    const attacker = repositoryCasHarness(
      current,
      rewritten,
      undefined,
      `${JSON.stringify(current, null, 2)}\n`,
      isolatedState,
      'goal-b',
    );
    expect(attacker.apply).toThrow(/append-only prefix|removed or replaced|append at least one/);
    expect(fs.readFileSync(attacker.filePath, 'utf8')).toBe(attacker.currentContent);
  });

  it.each([
    [
      'stale expected hash',
      (current: RepositoryRecord, candidate: RepositoryRecord, write: AtomicChildWrite) => ({
        candidate,
        alterWrite: () => ({ ...write, expected: { state: 'present' as const, sha256: '0'.repeat(64) } }),
      }),
      /Canonical child prior state is stale/,
    ],
    [
      'expected absent for an existing repository',
      (current: RepositoryRecord, candidate: RepositoryRecord, write: AtomicChildWrite) => ({
        candidate,
        alterWrite: () => ({ ...write, expected: { state: 'absent' as const } }),
      }),
      /Canonical child prior state is stale/,
    ],
    [
      'removed binding',
      (current: RepositoryRecord, _candidate: RepositoryRecord) => ({
        candidate: { ...current, bindings: [] },
      }),
      /repository bindings cannot be removed or replaced/,
    ],
    [
      'rewritten binding base',
      (current: RepositoryRecord, _candidate: RepositoryRecord) => ({
        candidate: {
          ...current,
          bindings: [{ ...current.bindings[0]!, baseSha: 'b'.repeat(40) }],
        },
      }),
      /repository bindings must preserve the exact append-only prefix/,
    ],
    [
      'immutable common-dir mutation',
      (_current: RepositoryRecord, candidate: RepositoryRecord, write: AtomicChildWrite) => {
        const gitCommonDir = '/tmp/zigrix/repository-a-rewritten/.git';
        const mutated = {
          ...candidate,
          repositoryId: createHash('sha256').update(gitCommonDir).digest('hex'),
          gitCommonDir,
          gitTopLevel: '/tmp/zigrix/repository-a-rewritten',
        };
        return {
          candidate,
          alterWrite: () => ({
            ...write,
            content: `${JSON.stringify(mutated, null, 2)}\n`,
          }),
        };
      },
      /Canonical child identity does not match its exact canonical relative path/,
    ],
    [
      'immutable repository identity mutation',
      (_current: RepositoryRecord, candidate: RepositoryRecord) => ({
        candidate: { ...candidate, gitTopLevel: '/tmp/zigrix/repository-a-rewritten' },
      }),
      /repository identity and registration are immutable/,
    ],
    [
      'repository id mutation against the canonical path',
      (_current: RepositoryRecord, candidate: RepositoryRecord, write: AtomicChildWrite) => ({
        candidate,
        alterWrite: () => ({
          ...write,
          content: JSON.stringify({ ...candidate, repositoryId: 'repository-b' }),
        }),
      }),
      /repositoryId.*must be derived from the canonical Git common-dir/,
    ],
    [
      'cross-Goal binding append',
      (_current: RepositoryRecord, candidate: RepositoryRecord) => ({
        candidate: {
          ...candidate,
          bindings: [
            candidate.bindings[0]!,
            { ...candidate.bindings[1]!, goalId: 'goal-b' },
          ],
        },
      }),
      /Repository binding additions must belong to the mutated Goal/,
    ],
    [
      'wrong canonical repository path',
      (_current: RepositoryRecord, candidate: RepositoryRecord, write: AtomicChildWrite) => ({
        candidate,
        alterWrite: () => ({
          ...write,
          target: { ...write.target, relativePath: 'v1-'.concat('0'.repeat(64), '.json') },
        }),
      }),
      /Canonical child identity does not match its exact canonical relative path/,
    ],
    [
      'malformed repository schema',
      (_current: RepositoryRecord, candidate: RepositoryRecord, write: AtomicChildWrite) => ({
        candidate,
        alterWrite: () => ({
          ...write,
          content: JSON.stringify({ ...candidate, unexpected: true }),
        }),
      }),
      /unexpected.*is not part of this schema/,
    ],
    [
      'malformed current repository schema',
      (_current: RepositoryRecord, candidate: RepositoryRecord, write: AtomicChildWrite) => {
        const currentContent = JSON.stringify({
          schemaVersion: 1,
          kind: 'repository',
          repositoryId: 'repository-a',
          unexpected: true,
        });
        return {
          candidate,
          currentContent,
          alterWrite: () => ({
            ...write,
            expected: {
              state: 'present',
              sha256: createHash('sha256').update(currentContent).digest('hex'),
            },
          }),
        };
      },
      /gitTopLevel.*is required/,
    ],
  ] as ReadonlyArray<readonly [
    string,
    (
      current: RepositoryRecord,
      candidate: RepositoryRecord,
      write: AtomicChildWrite,
    ) => {
      candidate: RepositoryRecord;
      alterWrite?: (write: AtomicChildWrite) => AtomicChildWrite;
      currentContent?: string;
    },
    RegExp,
  ]>)('rejects repository CAS with %s before publication', (_name, makeInvalid, expectedError) => {
    const current = repositoryRecord();
    const validCandidate = appendedRepository(current);
    const validWrite = buildRepositoryChildWrite(
      validCandidate,
      current,
      'goal-a',
    ) as AtomicChildWrite;
    const invalid = makeInvalid(current, validCandidate, validWrite);
    const harness = repositoryCasHarness(
      current,
      invalid.candidate,
      invalid.alterWrite,
      invalid.currentContent,
    );

    expect(harness.apply).toThrow(expectedError);
    expect(fs.readFileSync(harness.filePath, 'utf8')).toBe(harness.currentContent);
    expect(listGoalRecords(harness.state)[0]?.revision)
      .toBe(_name === 'malformed current repository schema' ? 0 : 1);
  });
  it('exposes creation-only Goal bootstrap and rejects nonzero or terminal initial state', async () => {
    const goalsModule = await import('../src/state/goals.js') as Record<string, unknown>;
    expect(goalsModule).not.toHaveProperty('writeGoalRecord');

    const state = paths();
    const initial = goal();
    bootstrapGoalRecord(state, initial);
    expect(() => bootstrapGoalRecord(state, initial)).toThrow(/already exists/);

    const nonzeroState = paths();
    expect(() => bootstrapGoalRecord(nonzeroState, {
      ...initial,
      revision: 1,
      updatedAt: T1,
    })).toThrow(/open, empty revision-zero/);

    const terminalState = paths();
    expect(() => bootstrapGoalRecord(terminalState, {
      ...initial,
      status: 'completed',
      updatedAt: T1,
    })).toThrow(/open, empty revision-zero/);
  });

  it('rejects illegal Goal transitions and provenance rewrites through the public transition validator', () => {
    const initial = goal();
    const completed = { ...initial, revision: 1, status: 'completed' as const, updatedAt: T1 };
    expect(() => validateGoalRecordTransition(initial, completed)).not.toThrow();
    expect(() => validateGoalRecordTransition(completed, {
      ...completed,
      revision: 2,
      status: 'open',
    })).toThrow(/cannot transition/);

    const membership = {
      taskId: 'task-a', lifecycle: 'active' as const, requiredUnitIds: ['unit-a'],
      addedBy: operation('goal-a', 'add_task'), addedAt: T1,
    };
    const revisionOne = { ...initial, revision: 1, taskMemberships: [membership], updatedAt: T1 };
    expect(() => validateGoalRecordTransition(initial, revisionOne)).not.toThrow();
    const rewritten = {
      ...revisionOne,
      revision: 2,
      taskMemberships: [{ ...membership, addedBy: { ...membership.addedBy, operationId: 'rewritten' } }],
    };
    expect(() => validateGoalRecordTransition(revisionOne, rewritten)).toThrow(/provenance is immutable/);
  });

  it('rejects populated bootstrap and create_goal provenance after the bootstrap boundary', () => {
    const bootstrapState = paths();
    const bootstrap = {
      ...goal(),
      taskMemberships: [
        {
          taskId: 'task-a',
          lifecycle: 'active' as const,
          requiredUnitIds: ['unit-a'],
          addedBy: operation('goal-a', 'create_goal'),
          addedAt: T0,
        },
        {
          taskId: 'task-b',
          lifecycle: 'active' as const,
          requiredUnitIds: ['unit-b'],
          addedBy: operation('goal-a', 'create_goal'),
          addedAt: T0,
        },
      ],
      dagEdges: [{
        prerequisiteTaskId: 'task-a',
        dependentTaskId: 'task-b',
        addedBy: operation('goal-a', 'create_goal'),
        addedAt: T0,
      }],
      coordinatorBinding: {
        coordinatorAgentId: 'coordinator-1',
        bindingGeneration: 1,
        changedBy: operation('goal-a', 'create_goal'),
        changedAt: T0,
      },
    };
    expect(() => bootstrapGoalRecord(bootstrapState, bootstrap)).toThrow(/open, empty revision-zero/);

    const state = paths();
    const initial = goal();
    bootstrapGoalRecord(state, initial);
    const createTask = {
      taskId: 'task-a',
      lifecycle: 'active' as const,
      requiredUnitIds: ['unit-a'],
      addedBy: operation('goal-a', 'create_goal'),
      addedAt: T1,
    };
    expect(() => validateGoalRecordTransition(initial, {
      ...initial,
      revision: 1,
      taskMemberships: [createTask],
      updatedAt: T1,
    })).toThrow(/create_goal provenance/);

    const validTaskA = { ...createTask, addedBy: operation('goal-a', 'add_task') };
    const validTaskB = {
      taskId: 'task-b',
      lifecycle: 'active' as const,
      requiredUnitIds: ['unit-b'],
      addedBy: operation('goal-a', 'add_task'),
      addedAt: T1,
    };
    expect(() => validateGoalRecordTransition(initial, {
      ...initial,
      revision: 1,
      taskMemberships: [validTaskA, validTaskB],
      dagEdges: [{
        prerequisiteTaskId: 'task-a',
        dependentTaskId: 'task-b',
        addedBy: operation('goal-a', 'create_goal'),
        addedAt: T1,
      }],
      updatedAt: T1,
    })).toThrow(/create_goal provenance/);

    expect(() => validateGoalRecordTransition(initial, {
      ...initial,
      revision: 1,
      coordinatorBinding: {
        coordinatorAgentId: 'coordinator-1',
        bindingGeneration: 1,
        changedBy: operation('goal-a', 'create_goal'),
        changedAt: T1,
      },
      updatedAt: T1,
    })).toThrow(/create_goal provenance/);
  });

  it('requires new authority references to match bindings at the replaced Goal revision', () => {
    const initial = {
      ...goal(),
      coordinatorBinding: {
        coordinatorAgentId: 'coordinator-1',
        bindingGeneration: 1,
        changedBy: operation('goal-a', 'create_goal'),
        changedAt: T0,
      },
    };
    const membership = {
      taskId: 'task-a',
      lifecycle: 'active' as const,
      requiredUnitIds: ['unit-a'],
      addedBy: coordinatorOperation('add_task', 'coordinator-1', 0),
      addedAt: T1,
    };
    expect(() => validateGoalRecordTransition(initial, {
      ...initial,
      revision: 1,
      taskMemberships: [membership],
      updatedAt: T1,
    })).toThrow(/Coordinator authority/);
    expect(() => validateGoalRecordTransition(initial, {
      ...initial,
      revision: 1,
      taskMemberships: [{
        ...membership,
        addedBy: coordinatorOperation('add_task', 'coordinator-2', 1),
      }],
      updatedAt: T1,
    })).toThrow(/Coordinator authority/);
    expect(() => validateGoalRecordTransition(initial, {
      ...initial,
      revision: 1,
      taskMemberships: [{
        ...membership,
        addedBy: {
          ...operation('goal-a', 'add_task'),
          actor: { actorKind: 'administrator', principalId: 'administrator-1', bindingGeneration: 0 },
        },
      }],
      updatedAt: T1,
    })).toThrow(/Administrator authority/);

    expect(() => validateGoalRecordTransition(initial, {
      ...initial,
      revision: 1,
      taskMemberships: [{
        ...membership,
        addedBy: coordinatorOperation('add_task', 'coordinator-1', 1),
      }],
      updatedAt: T1,
    })).not.toThrow();
  });

  it('rejects newly bound Coordinator authority during a simultaneous rebind and graph update', () => {
    const initial = {
      ...goal(),
      coordinatorBinding: {
        coordinatorAgentId: 'coordinator-1',
        bindingGeneration: 1,
        changedBy: operation('goal-a', 'create_goal'),
        changedAt: T0,
      },
    };
    const rebound = {
      coordinatorAgentId: 'coordinator-2',
      bindingGeneration: 2,
      changedBy: operation('goal-a', 'bind_coordinator'),
      changedAt: T1,
    };
    const newlyBoundTask = {
      taskId: 'task-a',
      lifecycle: 'active' as const,
      requiredUnitIds: ['unit-a'],
      addedBy: coordinatorOperation('add_task', 'coordinator-2', 2),
      addedAt: T1,
    };

    expect(() => validateGoalRecordTransition(initial, {
      ...initial,
      revision: 1,
      coordinatorBinding: rebound,
      taskMemberships: [newlyBoundTask],
      updatedAt: T1,
    })).toThrow(/Coordinator authority/);

    const currentTaskA = {
      ...newlyBoundTask,
      addedBy: coordinatorOperation('add_task', 'coordinator-1', 1),
    };
    const currentTaskB = {
      taskId: 'task-b',
      lifecycle: 'active' as const,
      requiredUnitIds: ['unit-b'],
      addedBy: coordinatorOperation('add_task', 'coordinator-1', 1),
      addedAt: T1,
    };
    expect(() => validateGoalRecordTransition(initial, {
      ...initial,
      revision: 1,
      coordinatorBinding: rebound,
      taskMemberships: [currentTaskA, currentTaskB],
      dagEdges: [{
        prerequisiteTaskId: 'task-a',
        dependentTaskId: 'task-b',
        addedBy: coordinatorOperation('add_edge', 'coordinator-2', 2),
        addedAt: T1,
      }],
      updatedAt: T1,
    })).toThrow(/Coordinator authority/);
  });

  it('rejects dispatch regressions and ownership, fence, and terminal-result rewrites', () => {
    const state = paths();
    writeDispatchAttemptRecord(state, attempt('dispatch-a', 1, 'queued'));
    const running = attempt('dispatch-a', 1, 'running');
    writeDispatchAttemptRecord(state, running);
    expect(() => writeDispatchAttemptRecord(state, attempt('dispatch-a', 1, 'queued'))).toThrow(/cannot transition/);
    expect(() => writeDispatchAttemptRecord(state, { ...running, ownerAgentId: 'forged-owner' })).toThrow(/immutable/);
    expect(() => writeDispatchAttemptRecord(state, { ...running, adapterId: 'forged-adapter' })).toThrow(/immutable/);
    expect(() => writeDispatchAttemptRecord(state, {
      ...running,
      fence: { ...running.fence, issuedBy: { ...running.fence.issuedBy, operationId: 'forged' } },
    })).toThrow(/immutable/);

    const terminalState = paths();
    const success = attempt('dispatch-success', 1, 'success');
    writeDispatchAttemptRecord(terminalState, attempt('dispatch-success', 1, 'queued'));
    writeDispatchAttemptRecord(terminalState, attempt('dispatch-success', 1, 'running'));
    writeDispatchAttemptRecord(terminalState, success);
    expect(() => writeDispatchAttemptRecord(terminalState, {
      ...success,
      result: { ...success.result!, resultHash: 'rewritten' },
    })).toThrow(/terminal results are immutable/);

    const invalidatedState = paths();
    const invalidated = attempt('dispatch-invalidated', 1, 'invalidated');
    writeDispatchAttemptRecord(invalidatedState, attempt('dispatch-invalidated', 1, 'queued'));
    writeDispatchAttemptRecord(invalidatedState, invalidated);
    expect(() => writeDispatchAttemptRecord(invalidatedState, attempt('dispatch-invalidated', 1, 'queued'))).toThrow(/cannot transition/);
  });

  it('serializes concurrent active-generation contenders so exactly one commits', async () => {
    const state = paths();
    const contenders = [
      spawnContender(state, attempt('dispatch-a', 1), 'dispatch'),
      spawnContender(state, attempt('dispatch-b', 2), 'dispatch'),
    ];
    await Promise.all(contenders.map((contender) => contender.ready));
    for (const contender of contenders) contender.start();
    const results = await Promise.all(contenders.map((contender) => contender.done));
    expect(results.filter(({ code }) => code === 0)).toHaveLength(1);
    expect(results.filter(({ code }) => code !== 0)).toEqual([{
      code: 1,
      error: expect.stringMatching(/a unit cannot have more than one active dispatch generation/),
    }]);
    expect(listDispatchAttemptRecords(state)).toHaveLength(1);
  }, 15_000);

  it('serializes concurrent worktree path and branch contenders so exactly one commits', async () => {
    const state = paths();
    const initialRepository = repositoryRecord();
    publishRepositoryFixture(state, initialRepository, null, 'goal-a');
    const identity = repositoryIdentity();
    const sharedRepository = buildRepositoryRecord(identity, {
      goalId: 'goal-b',
      taskId: 'task-b',
      baseSha: identity.baseSha,
      registeredAt: T1,
    }, T1, initialRepository);
    publishRepositoryFixture(state, sharedRepository, initialRepository, 'goal-b');

    const first = {
      ...worktree('planned'),
      worktreeId: 'worktree-a',
      ownership: {
        goalId: 'goal-a',
        taskId: 'task-a',
        repositoryId: sharedRepository.repositoryId,
        baseSha: identity.baseSha,
      },
    };
    const second = {
      ...first,
      worktreeId: 'worktree-b',
      ownership: {
        goalId: 'goal-b',
        taskId: 'task-b',
        repositoryId: sharedRepository.repositoryId,
        baseSha: identity.baseSha,
      },
      worktreePath: first.worktreePath.toUpperCase(),
      branchName: first.branchName.toUpperCase(),
    };
    const firstContender = spawnContender(state, first, 'worktree', 1);
    await firstContender.ready;
    const secondContender = spawnContender(state, second, 'worktree', 1);
    await secondContender.ready;
    const contenders = [firstContender, secondContender];
    for (const contender of contenders) contender.start();
    const results = await Promise.all(contenders.map((contender) => contender.done));
    expect(results.filter(({ code }) => code === 0)).toHaveLength(1);
    expect(results.filter(({ code }) => code !== 0)).toEqual([{
      code: 1,
      error: expect.stringMatching(
        /worktree paths and branch names must be unique on case-insensitive filesystems|ingress\.lock is held by a live or unexpired owner/,
      ),
    }]);
    expect(listWorktreeRecords(state)).toHaveLength(1);
  });

  it.each([
    ['dirty', { clean: false }],
    ['unmerged', { hasUnmergedChanges: true, clean: false }],
    ['not durable', { durableRef: null }],
    ['not authorized', { cleanupAuthorizedBy: null }],
    ['still registered', { registeredWithGit: true }],
  ])('rejects a cleaned worktree that is %s', (_name, patch) => {
    expect(() => validateWorktreeRecord({ ...worktree('cleaned'), ...patch })).toThrow(/cleaned worktrees/);
  });

  it('rejects worktree lifecycle regression and cleanup provenance rewrite', () => {
    const ready = worktree('ready');
    expect(() => writeWorktreeRecord(paths(), ready)).toThrow(
      /direct worktree publication is disabled/,
    );
    const pending = worktree();
    expect(() => validateWorktreeRecordTransition(ready, pending, 'test.worktree')).not.toThrow();
    expect(() => validateWorktreeRecordTransition(
      pending,
      { ...pending, lifecycle: 'ready', cleanupAuthorizedBy: null },
      'test.worktree',
    )).toThrow(/cannot transition/);
    expect(() => validateWorktreeRecordTransition(pending, {
      ...pending,
      cleanupAuthorizedBy: { ...pending.cleanupAuthorizedBy!, operationId: 'rewritten' },
    }, 'test.worktree')).toThrow(/cleanup authorization can change only when a blocked history appends its next generation$/);
    expect(() => validateWorktreeRecordTransition(pending, {
      ...pending,
      worktreePath: '/tmp/zigrix/rewritten-worktree',
    }, 'test.worktree')).toThrow(/identity, path, branch, ownership/);
    expect(() => validateWorktreeRecordTransition(pending, {
      ...pending,
      ownership: { ...pending.ownership, taskId: 'task-rewritten' },
    }, 'test.worktree')).toThrow(/identity, path, branch, ownership/);

    const cleaned = worktree('cleaned');
    expect(() => validateWorktreeRecordTransition(cleaned, {
      ...cleaned,
      headSha: 'c'.repeat(40),
    }, 'test.worktree')).toThrow(/cleaned worktree records are immutable/);
  });
  it('fences every worktree writer while a cleanup effect claim is active', () => {
    const authorization = coordinatorOperation('authorize_cleanup', 'coordinator-1', 1);
    const effectIdentity: CleanupEffectIdentity = {
      gitTopLevel: { realPath: '/tmp/zigrix/repository-a', dev: '1', ino: '2' },
      gitCommonDir: { realPath: '/tmp/zigrix/repository-a/.git', dev: '1', ino: '3' },
      repositoryAnchor: { dev: '1', ino: '4' },
      worktree: { realPath: '/tmp/zigrix/worktree-a', dev: '1', ino: '5' },
      gitAdmin: { realPath: '/tmp/zigrix/repository-a/.git/worktrees/worktree-a', dev: '1', ino: '6' },
      gitWorktreeId: 'worktrees/worktree-a',
    };
    const requestFingerprint = 'e'.repeat(64);
    const claimHash = createHash('sha256').update(JSON.stringify({
      domain: 'zigrix.worktree-cleanup-claim.v1',
      operationId: authorization.operationId,
      worktreeId: 'worktree-a',
      expectedCanonicalHash: 'f'.repeat(64),
      requestFingerprint,
      attemptGeneration: 1,
      effectGeneration: 1,
      retainedRef: 'refs/heads/zigrix/worktree-a',
      retainedTarget: 'b'.repeat(40),
      observedHead: 'b'.repeat(40),
      effectIdentity,
    }), 'utf8').digest('hex');
    const claimed = validateWorktreeRecord({
      ...worktree('cleanup_pending'),
      cleanupAuthorizedBy: authorization,
      cleanupAttempts: [{
        attemptGeneration: 1,
        effectGeneration: 1,
        authorization,
        expectedCanonicalHash: 'f'.repeat(64),
        requestFingerprint,
        claimHash,
        retainedRef: 'refs/heads/zigrix/worktree-a',
        retainedTarget: 'b'.repeat(40),
        observedHead: 'b'.repeat(40),
        gitWorktreeId: 'worktrees/worktree-a',
        effectIdentity,
        effectReceipt: null,
        status: 'effect_claimed',
        block: null,
      }],
    });
    const concurrent = validateWorktreeRecord({ ...claimed, headSha: 'c'.repeat(40) });
    expect(() => validateWorktreeRecordTransition(claimed, concurrent, 'test.worktree')).toThrow(/effect claim fences/);
    const terminal = validateWorktreeRecord({
      ...claimed,
      lifecycle: 'cleaned',
      registeredWithGit: false,
      cleanupBlock: null,
      cleanupAttempts: [{
        ...claimed.cleanupAttempts![0]!,
        effectReceipt: {
          schemaVersion: 1,
          kind: 'worktree_cleanup_effect_receipt',
          requestFingerprint,
          claimHash,
          effectGeneration: 1,
          outcome: 'cleaned',
          observedHead: 'b'.repeat(40),
          retainedRef: 'refs/heads/zigrix/worktree-a',
          retainedTarget: 'b'.repeat(40),
          identity: effectIdentity,
          worktreeAbsent: true,
          gitRegistrationAbsent: true,
        },
        status: 'cleaned',
        block: null,
      }],
      updatedAt: T1,
    });
    expect(() => validateWorktreeRecordTransition(claimed, terminal, 'test.worktree')).toThrow(/cleanup attempt status/);
    expect(() => validateWorktreeCleanupCompletionTransition(claimed, terminal, 'test.worktree')).not.toThrow();
  });
  it('rejects noncanonical deterministic Git identities', () => {
    const invalidOid = worktree('planned');
    invalidOid.headSha = 'A'.repeat(40);
    expect(() => validateWorktreeRecord(invalidOid)).toThrow(/commit OID/);

    const relativePath = worktree('planned');
    relativePath.worktreePath = 'relative/worktree';
    expect(() => validateWorktreeRecord(relativePath)).toThrow(/absolute normalized direct path/);

    const invalidBranch = worktree('planned');
    invalidBranch.branchName = 'zigrix//invalid..branch';
    expect(() => validateWorktreeRecord(invalidBranch)).toThrow(/canonical branch name/);

    const identity = repositoryIdentity();
    expect(() => buildRepositoryRecord(
      { ...identity, repositoryId: 'not-derived' },
      {
        goalId: 'goal-a',
        taskId: 'task-a',
        baseSha: identity.baseSha,
        registeredAt: T0,
      },
      T0,
    )).toThrow(/derived from the canonical Git common-dir/);
    expect(() => validateRepositoryRecord({
      ...repositoryRecord(),
      repositoryId: 'not-derived',
    })).toThrow(/derived from the canonical Git common-dir/);
    expect(() => writeRepositoryRecord(paths(), repositoryRecord())).toThrow(
      /direct repository publication is disabled/,
    );
    expect(() => buildRepositoryRecord(
      identity,
      {
        goalId: 'goal-a',
        taskId: 'task-a',
        baseSha: 'b'.repeat(40),
        registeredAt: T0,
      },
      T0,
    )).toThrow(/must equal the repository identity base SHA/);
  });

  it.each([
    '2026-07-13T00:00:00',
    '2026-07-13T00:00:00+00:00',
    '2026-02-30T00:00:00.000Z',
    '2026-07-13T24:00:00.000Z',
    '2026-07-13T00:00:00Z',
    '2026-07-13T00:00:00.000Z trailing',
  ])('rejects noncanonical UTC timestamp %s', (timestamp) => {
    expect(() => expectIsoTimestamp(timestamp, 'timestamp')).toThrow(/canonical UTC timestamp/);
  });

  it('fails closed when authoritative record directories disappear', () => {
    const state = paths();
    fs.rmSync(state.goalsDir, { recursive: true });
    fs.rmSync(state.dispatchAttemptsDir, { recursive: true });
    fs.rmSync(state.worktreesDir, { recursive: true });
    fs.rmSync(state.repositoriesDir, { recursive: true });
    expect(() => listGoalRecords(state)).toThrow();
    expect(() => listDispatchAttemptRecords(state)).toThrow();
    expect(() => listWorktreeRecords(state)).toThrow();
    expect(() => listRepositoryRecords(state)).toThrow();
  });

  it('derives collision-resistant paths for case-distinct identities', () => {
    const state = paths();
    expect(resolveGoalPath(state, 'Goal')).not.toBe(resolveGoalPath(state, 'goal'));
    bootstrapGoalRecord(state, goal('Goal'));
    bootstrapGoalRecord(state, goal('goal'));
    expect(listGoalRecords(state).map((item) => item.goalId).sort()).toEqual(['Goal', 'goal']);
  });

  it('preserves unusual own JSON keys without prototype mutation or canonical collisions', () => {
    const unusual = expectJsonValue(
      JSON.parse('{"__proto__":{"polluted":true},"constructor":"own","prototype":"also-own"}'),
      'value',
    );
    const ordinary = expectJsonValue({}, 'ordinary');

    expect(Object.getPrototypeOf(unusual)).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(unusual, '__proto__')).toBe(true);
    expect(JSON.stringify(unusual)).toBe(
      '{"__proto__":{"polluted":true},"constructor":"own","prototype":"also-own"}',
    );
    expect(JSON.stringify(unusual)).not.toBe(JSON.stringify(ordinary));
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it('does not mutate an external target after an actor-ledger parent swap', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-actor-parent-'));
    const stateRoot = path.join(root, 'state');
    const originalState = path.join(root, 'state-original');
    const external = path.join(root, 'external');
    fs.mkdirSync(stateRoot);
    fs.mkdirSync(external);
    fs.renameSync(stateRoot, originalState);
    fs.symlinkSync(external, stateRoot);
    const ledgerFile = path.join(stateRoot, 'new', 'nonces.json');
    expect(() => new ActorContextAuthority({
      issuers: {
        trusted: {
          secret: 'canonical-state-trusted-issuer-secret-at-least-32-bytes',
          allowedActorKinds: ['coordinator'],
        },
      },
      nonceLedgerFile: ledgerFile,
      authorityFloorFile: deriveActorAuthorityFloorFile(ledgerFile),
    })).toThrow(/symbolic-link|symbolic link/);
    expect(fs.existsSync(path.join(external, 'new'))).toBe(false);
    expect(fs.readdirSync(originalState)).toEqual([]);
  });
  it.skipIf(process.platform !== 'darwin')('creates production actor state through Darwin /var aliases', () => {
    const physicalRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-darwin-ledger-')));
    expect(physicalRoot.startsWith('/private/var/')).toBe(true);
    const aliasRoot = physicalRoot.slice('/private'.length);
    const ledgerFile = path.join(aliasRoot, 'nested', 'control', 'actor-nonces.json');
    new ActorContextAuthority({
      issuers: {
        trusted: {
          secret: 'canonical-state-trusted-issuer-secret-at-least-32-bytes',
          allowedActorKinds: ['coordinator'],
        },
      },
      nonceLedgerFile: ledgerFile,
      authorityFloorFile: deriveActorAuthorityFloorFile(ledgerFile),
    });
    expect(fs.existsSync(path.join(physicalRoot, 'nested', 'control', 'actor-nonces.json'))).toBe(true);
  });
  it('rejects symlinked and non-regular canonical JSON records without following them', () => {
    const state = paths();
    const recordsDirectory = path.join(state.baseDir, 'adversarial-records');
    fs.mkdirSync(recordsDirectory);
    const targetPath = path.join(state.baseDir, 'target.json');
    const symlinkPath = path.join(recordsDirectory, 'symlink.json');
    const directoryPath = path.join(recordsDirectory, 'directory.json');
    fs.writeFileSync(targetPath, '{"value":"target"}\n');
    fs.symlinkSync(targetPath, symlinkPath);
    fs.mkdirSync(directoryPath);
    const validator = (value: unknown) => value;

    expect(() => readCanonicalJsonFile(symlinkPath, validator)).toThrow(/symbolic link/);
    expect(() => readCanonicalJsonFile(directoryPath, validator)).toThrow(/not a regular file/);
    expect(() => listCanonicalJsonFiles(recordsDirectory, validator)).toThrow();
  });

  it('removes an exactly published lock when post-link durability fails before the action runs', () => {
    const state = paths();
    const lockPath = path.join(state.baseDir, 'publication-failure.lock');
    const primary = new Error('publication directory fsync failure');
    const originalFsync = fs.fsyncSync.bind(fs);
    let fsyncCalls = 0;
    const fsyncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation((descriptor) => {
      fsyncCalls += 1;
      if (fsyncCalls === 3) throw primary;
      originalFsync(descriptor);
    });
    let entered = false;
    try {
      expect(() => withCanonicalStoreLock(lockPath, () => {
        entered = true;
      })).toThrow(primary);
      expect(entered).toBe(false);
      expect(fs.existsSync(lockPath)).toBe(false);
      expect(
        fs.readdirSync(path.dirname(lockPath)).filter((name) => name.startsWith(`${path.basename(lockPath)}.owner.`)),
      ).toEqual([]);
    } finally {
      fsyncSpy.mockRestore();
    }
  });

  it('preserves publication and exact-link cleanup failures together', () => {
    const state = paths();
    const lockPath = path.join(state.baseDir, 'publication-cleanup-failure.lock');
    const primary = new Error('publication verification failure');
    const cleanup = new Error('publication unlink failure');
    const originalFsync = fs.fsyncSync.bind(fs);
    const originalUnlink = fs.unlinkSync.bind(fs);
    let fsyncCalls = 0;
    const fsyncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation((descriptor) => {
      fsyncCalls += 1;
      if (fsyncCalls === 3) throw primary;
      originalFsync(descriptor);
    });
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
      if (path.resolve(String(target)) === path.resolve(lockPath)) throw cleanup;
      originalUnlink(target);
    });
    try {
      let observed: unknown;
      try {
        withCanonicalStoreLock(lockPath, () => undefined);
      } catch (error) {
        observed = error;
      }
      expect(observed).toBeInstanceOf(AggregateError);
      expect((observed as AggregateError).cause).toBe(primary);
      expect((observed as AggregateError).errors).toEqual(expect.arrayContaining([primary, cleanup]));
    } finally {
      fsyncSpy.mockRestore();
      unlinkSpy.mockRestore();
      fs.rmSync(lockPath, { force: true });
    }
  });

  it('rejects same-inode canonical record mutation after the final descriptor read', () => {
    const state = paths();
    const filePath = path.join(state.baseDir, 'same-inode.json');
    fs.writeFileSync(filePath, '{"value":"first"}\n');
    const originalLstat = fs.lstatSync.bind(fs);
    let mutated = false;
    const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation((target, options) => {
      if (!mutated && path.resolve(String(target)) === path.resolve(filePath)) {
        mutated = true;
        fs.writeFileSync(filePath, '{"value":"other"}\n');
      }
      return originalLstat(target, options);
    });
    try {
      expect(() => readCanonicalJsonFile(filePath, (value) => value)).toThrow(
        /authoritative record changed while it was being read/,
      );
      expect(mutated).toBe(true);
    } finally {
      lstatSpy.mockRestore();
    }
  });

  it.each([
    { name: 'below millisecond precision', timestampDelta: 1 },
    { name: 'with unchanged filesystem timestamps', timestampDelta: 0 },
  ])('rejects same-inode writes $name', ({ timestampDelta }) => {
    const state = paths();
    const filePath = path.join(state.baseDir, 'sub-millisecond.json');
    fs.writeFileSync(filePath, '{"value":"first"}\n');
    const originalFstat = fs.fstatSync.bind(fs);
    const originalLstat = fs.lstatSync.bind(fs);
    let mutated = false;
    const stamp = <T extends fs.Stats | fs.BigIntStats>(stat: T): T => {
      const bigint = typeof stat.dev === 'bigint';
      return Object.assign(stat, {
        mtimeMs: bigint ? 1000n : 1000,
        ctimeMs: bigint ? 1000n : 1000,
        ...(bigint ? {
          mtimeNs: 1_000_000_000n + (mutated ? BigInt(timestampDelta) : 0n),
          ctimeNs: 1_000_000_000n + (mutated ? BigInt(timestampDelta) : 0n),
        } : {}),
      });
    };
    const fstatSpy = vi.spyOn(fs, 'fstatSync').mockImplementation((descriptor, options) =>
      stamp(originalFstat(descriptor, options)));
    const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation((target, options) => {
      if (!mutated && path.resolve(String(target)) === path.resolve(filePath)) {
        mutated = true;
        fs.writeFileSync(filePath, '{"value":"other"}\n');
      }
      return stamp(originalLstat(target, options));
    });
    const validator = vi.fn((value: unknown) => value);
    try {
      expect(() => readCanonicalJsonFile(filePath, validator)).toThrow(
        /authoritative record changed while it was being read/,
      );
      expect(mutated).toBe(true);
      expect(validator).not.toHaveBeenCalled();
    } finally {
      fstatSpy.mockRestore();
      lstatSpy.mockRestore();
    }
  });

  it('recovers the current stale claim while retaining superseded dead claim evidence', () => {
    const state = paths();
    const lockPath = path.join(state.baseDir, 'consecutive-reaper-deaths.lock');
    const currentOwner = {
      schemaVersion: 1,
      kind: 'canonical_store_lock_owner',
      pid: 99_999_999,
      token: 'a'.repeat(32),
      acquiredAt: T0,
    };
    const historicalOwner = { ...currentOwner, token: 'b'.repeat(32) };
    const historicalReaper = { ...currentOwner, token: 'c'.repeat(32) };
    const currentReaper = { ...currentOwner, token: 'd'.repeat(32) };
    const historicalClaimPath = `${lockPath}.reclaim.${historicalReaper.token}`;
    const currentClaimPath = `${lockPath}.reclaim.${currentReaper.token}`;
    fs.writeFileSync(lockPath, `${JSON.stringify(currentOwner)}\n`, { mode: 0o600 });
    fs.writeFileSync(historicalClaimPath, `${JSON.stringify(historicalOwner)}\n`, { mode: 0o600 });
    fs.writeFileSync(`${lockPath}.owner.${historicalReaper.token}`, `${JSON.stringify(historicalReaper)}\n`, {
      mode: 0o600,
    });
    fs.writeFileSync(`${lockPath}.owner.${currentReaper.token}`, `${JSON.stringify(currentReaper)}\n`, {
      mode: 0o600,
    });
    fs.linkSync(lockPath, currentClaimPath);

    let entered = false;
    withCanonicalStoreLock(lockPath, () => {
      entered = true;
    }, 100);

    expect(entered).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.existsSync(historicalClaimPath)).toBe(true);
  });
  it.each(['rename', 'foreign-owner'] as const)(
    'revalidates a contended stale-owner pathname after %s at its final read boundary',
    (change) => {
      const state = paths();
      const lockPath = path.join(state.baseDir, 'stale-owner-read.lock');
      const staleToken = 'd'.repeat(32);
      const staleOwnerPath = `${lockPath}.owner.${staleToken}`;
      const staleOwner = {
        schemaVersion: 1, kind: 'canonical_store_lock_owner', pid: 99_999_999,
        token: staleToken, acquiredAt: T0,
      };
      fs.writeFileSync(staleOwnerPath, `${JSON.stringify(staleOwner)}\n`, { mode: 0o600 });
      fs.linkSync(staleOwnerPath, lockPath);
      const originalOpen = fs.openSync.bind(fs);
      const originalRead = fs.readFileSync.bind(fs);
      const originalLstat = fs.lstatSync.bind(fs);
      const descriptors = new Map<number, string>();
      let readOwner = false;
      let changed = false;
      let entered = 0;
      const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
        const descriptor = originalOpen(target, flags, mode);
        descriptors.set(descriptor, path.resolve(String(target)));
        return descriptor;
      });
      const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation((...args) => {
        const result = Reflect.apply(originalRead, fs, args);
        if (typeof args[0] === 'number' && descriptors.get(args[0]) === staleOwnerPath) readOwner = true;
        return result;
      });
      const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation((target, options) => {
        let raced = false;
        if (readOwner && !changed && path.resolve(String(target)) === staleOwnerPath) {
          changed = true;
          raced = true;
          if (change === 'rename') {
            const displaced = `${staleOwnerPath}.displaced`;
            fs.renameSync(staleOwnerPath, displaced);
            fs.renameSync(displaced, staleOwnerPath);
          } else {
            fs.writeFileSync(staleOwnerPath, `${JSON.stringify({ ...staleOwner, token: 'e'.repeat(32) })}\n`);
          }
        }
        const stat = originalLstat(target, options);
        return raced ? Object.assign(stat, { ctimeMs: typeof stat.ctimeMs === 'bigint' ? stat.ctimeMs + 1n : stat.ctimeMs + 1 }) : stat;
      });
      try {
        const acquire = () => withCanonicalStoreLock(lockPath, () => { entered += 1; });
        if (change === 'rename') {
          expect(acquire).not.toThrow();
          expect(entered).toBe(1);
          expect(fs.existsSync(lockPath)).toBe(false);
        } else {
          expect(acquire).toThrow();
          expect(entered).toBe(0);
          expect(fs.existsSync(lockPath)).toBe(true);
        }
        expect(changed).toBe(true);
      } finally {
        lstatSpy.mockRestore();
        readSpy.mockRestore();
        openSpy.mockRestore();
      }
    },
  );

  it('recovers three contenders when the stale owner is restored between descriptor and namespace reads', async () => {
    const state = paths();
    const lockPath = path.join(state.baseDir, 'stale-owner-race.lock');
    const staleToken = 'd'.repeat(32);
    const staleOwnerPath = `${lockPath}.owner.${staleToken}`;
    fs.writeFileSync(staleOwnerPath, `${JSON.stringify({
      schemaVersion: 1, kind: 'canonical_store_lock_owner', pid: 99_999_999,
      token: staleToken, acquiredAt: T0,
    })}\n`, { mode: 0o600 });
    fs.linkSync(staleOwnerPath, lockPath);
    const activePath = path.join(state.baseDir, 'exclusive-transaction');
    const logPath = path.join(state.baseDir, 'transactions.log');
    const observer = spawnLockContender(lockPath, activePath, logPath, { observeOwnerPath: staleOwnerPath });
    const restorer = spawnLockContender(lockPath, activePath, logPath, { restoreOwnerPath: staleOwnerPath });
    const third = spawnLockContender(lockPath, activePath, logPath);
    const contenders = [observer, restorer, third];
    try {
      await Promise.all(contenders.map((contender) => contender.waitFor('ready')));
      const allContended = Promise.all(contenders.map((contender) => contender.waitFor('contended')));
      const completed = Promise.all(contenders.map(async (contender) => {
        await allContended;
        const entered = await Promise.race([
          contender.signal('entered').then(() => true), contender.done.then(() => false),
        ]);
        if (entered) contender.release();
        return contender.done;
      }));
      const ownerRead = observer.waitFor('owner-read');
      const restored = restorer.waitFor('restored');
      observer.start();
      await ownerRead;
      restorer.restore();
      await restored;
      const ownerObserved = observer.waitFor('owner-observed');
      observer.continueRead();
      await ownerObserved;
      restorer.start();
      third.start();
      expect(await completed).toEqual([
        { code: 0, error: '' }, { code: 0, error: '' }, { code: 0, error: '' },
      ]);
      expect(new Set(fs.readFileSync(logPath, 'utf8').trim().split('\n')).size).toBe(3);
      expect(fs.existsSync(activePath)).toBe(false);
      expect(fs.existsSync(lockPath)).toBe(false);
      expect(fs.existsSync(staleOwnerPath)).toBe(false);
    } finally {
      for (const contender of contenders) contender.stop();
    }
  }, 60_000);

  it('fences three-party stale-lock replacement races without overlapping transactions', async () => {
    const state = paths();
    for (let round = 0; round < 8; round += 1) {
      const lockPath = path.join(state.baseDir, `stale-race-${round}.lock`);
      const staleToken = 'd'.repeat(32);
      const staleOwnerPath = `${lockPath}.owner.${staleToken}`;
      const staleOwner = {
        schemaVersion: 1,
        kind: 'canonical_store_lock_owner',
        pid: 99_999_999,
        token: staleToken,
        acquiredAt: T0,
      };
      fs.writeFileSync(staleOwnerPath, `${JSON.stringify(staleOwner)}\n`, { mode: 0o600 });
      fs.linkSync(staleOwnerPath, lockPath);

      const activePath = path.join(state.baseDir, `active-transaction-${round}`);
      const logPath = path.join(state.baseDir, `transactions-${round}.log`);
      const contenders = Array.from({ length: 3 }, () => spawnLockContender(lockPath, activePath, logPath));
      try {
        await Promise.all(contenders.map((contender) => contender.waitFor('ready')));
        const allContended = Promise.all(contenders.map((contender) => contender.waitFor('contended')));
        const completed = Promise.all(contenders.map(async (contender) => {
          await allContended;
          const entered = await Promise.race([
            contender.signal('entered').then(() => true), contender.done.then(() => false),
          ]);
          if (entered) contender.release();
          return contender.done;
        }));
        for (const contender of contenders) contender.start();
        const results = await completed;

        expect(results).toEqual([
          { code: 0, error: '' },
          { code: 0, error: '' },
          { code: 0, error: '' },
        ]);
        expect(fs.readFileSync(logPath, 'utf8').trim().split('\n')).toHaveLength(3);
        expect(fs.existsSync(activePath)).toBe(false);
        expect(fs.existsSync(lockPath)).toBe(false);
      } finally {
        for (const contender of contenders) contender.stop();
      }
    }
  }, 60_000);

  it('surfaces non-EEXIST restoration failures during stale-lock reclaim', () => {
    const state = paths();
    const lockPath = path.join(state.baseDir, 'restore-failure.lock');
    const staleToken = 'e'.repeat(32);
    const staleOwnerPath = `${lockPath}.owner.${staleToken}`;
    fs.writeFileSync(staleOwnerPath, `${JSON.stringify({
      schemaVersion: 1,
      kind: 'canonical_store_lock_owner',
      pid: 99_999_999,
      token: staleToken,
      acquiredAt: T0,
    })}\n`, { mode: 0o600 });
    fs.linkSync(staleOwnerPath, lockPath);

    const primary = Object.assign(new Error('replacement link failure'), { code: 'EIO' });
    const restoration = Object.assign(new Error('restoration link failure'), { code: 'EACCES' });
    const originalLink = fs.linkSync.bind(fs);
    const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementation((existingPath, newPath) => {
      const destination = String(newPath);
      if (destination.includes('.candidate.')) throw primary;
      if (destination === staleOwnerPath) throw restoration;
      return originalLink(existingPath, newPath);
    });
    try {
      let observed: unknown;
      try {
        withCanonicalStoreLock(lockPath, () => undefined);
      } catch (error) {
        observed = error;
      }
      expect(observed).toBeInstanceOf(AggregateError);
      expect((observed as AggregateError).errors).toEqual(expect.arrayContaining([primary]));
      expect(String(observed)).toMatch(/restoration/);
    } finally {
      linkSpy.mockRestore();
    }
  });
  it('preserves the primary atomic-write error when descriptor cleanup also fails', () => {
    const state = paths();
    const primary = new Error('primary write failure');
    const cleanup = new Error('descriptor cleanup failure');
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => { throw primary; });
    const closeSpy = vi.spyOn(fs, 'closeSync').mockImplementationOnce(() => { throw cleanup; });
    try {
      let observed: unknown;
      try {
        writeCanonicalJsonFileAtomic(path.join(state.baseDir, 'fault.json'), { ok: true }, (value) => value);
      } catch (error) {
        observed = error;
      }
      expect(observed).toBeInstanceOf(AggregateError);
      expect((observed as AggregateError).cause).toBe(primary);
      expect((observed as AggregateError).errors).toEqual(expect.arrayContaining([primary, cleanup]));
    } finally {
      writeSpy.mockRestore();
      closeSpy.mockRestore();
    }
  });
});
