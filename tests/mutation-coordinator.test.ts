import { createHash, randomUUID } from 'node:crypto';
import childProcess, { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import {
  ActorContextAuthority,
  ActorContextError,
  deriveActorAuthorityFloorFile,
  isObservationOperation,
  type IssueActorContextInput,
} from '../src/state/actor-context.js';
import type {
  ActorContext,
  ActorKind,
  ControlPlaneOperation,
  JsonValue,
} from '../src/state/control-plane-schema.js';
import {
  CONTROL_PLANE_OPERATIONS,
  CONTROL_PLANE_SCHEMA_VERSION,
  withCanonicalStoreLock,
} from '../src/state/control-plane-schema.js';
import { bootstrapGoalRecord, type GoalRecord, readGoalRecord } from '../src/state/goals.js';
import {
  MutationCoordinator,
  MAX_MUTATION_JOURNAL_BYTES,
  MutationCoordinatorError,
  MutationPolicyDenial,
  mutationOperationReference,
  type AtomicChildWrite,
  type MutationCrashPoint,
  type MutationDelivery,
  type MutationDeliveryProof,
  type MutationEvent,
  type MutationEventSequencer,
  type MutationOutcome,
  type MutationPlanner,
  type MutationRequest,
  type MutationSequencerCommitProof,
} from '../src/state/mutation-coordinator.js';
import { EventSequencer } from '../src/state/event-sequencer.js';
import { readAuthorityMarker } from '../src/state/authority.js';
import { canonicalExecutionPlanHash } from '../src/state/verify.js';
import { readCanonicalTaskPlan, readTaskExecutionPlan } from '../src/state/task-plans.js';
import type { ExecutionUnit } from '../src/state/tasks.js';
import {
  ensureBaseState,
  resolveGoalJournalPath,
  resolveGoalPath,
  resolveGoalLockPath,
  resolvePaths,
  resolveRepositoryPath,
  resolveWorktreePath,
  type ZigrixPaths,
} from '../src/state/paths.js';
import {
  assertNoActiveCleanupEffectClaim,
  buildRepositoryRecord,
  buildRepositoryChildWrite,
  bootstrapRepositoryRecord,
  readRepositoryRecord,
  readWorktreeRecord,
  validateWorktreeRecord,
  type RepositoryRecord,
  writeRepositoryRecord,
} from '../src/state/worktrees.js';

import { prepareCleanupCompletion } from './helpers/cleanup-completion.js';

const API_SECRET = 'api-service-secret-that-is-at-least-32-bytes';
const COORDINATOR_SECRET = 'coordinator-service-secret-at-least-32-bytes';
const START = Date.parse('2026-07-13T12:00:00.000Z');
const TEST_GIT_TOP_LEVEL = '/tmp/zigrix-mutation-repository';
const TEST_GIT_COMMON_DIR = '/tmp/zigrix-mutation-repository/.git';
const TEST_REPOSITORY_ID = createHash('sha256').update(TEST_GIT_COMMON_DIR).digest('hex');
const TEST_REPOSITORY_INSTANCE_ID = 'b'.repeat(64);
const TEST_REPOSITORY_ANCHOR_DEV = '1';
const TEST_REPOSITORY_ANCHOR_INO = '2';
const TEST_TASK_ID = 'TASK-20260713-001';
const TEST_BASE_SHA = 'a'.repeat(40);

type Harness = {
  paths: ZigrixPaths;
  authority: ActorContextAuthority;
  coordinator: MutationCoordinator;
  cleanupAuthorityToken: object;
  eventSequencer: MutationEventSequencer;
  goalId: string;
  setTime: (time: number) => void;
  issue: (
    actorKind: ActorKind,
    operation: ControlPlaneOperation,
    operationId: string,
    generation?: number,
    principalId?: string,
  ) => ActorContext;
};

function operationReference(goalId: string) {
  return {
    operationId: randomUUID(),
    goalId,
    allowedOperation: 'create_goal' as const,
    actor: {
      actorKind: 'service' as const,
      principalId: 'bootstrap-service',
      bindingGeneration: 0,
    },
    expectedGoalRevision: 0,
    ingressSeq: null,
    submittedAt: new Date(START).toISOString(),
  };
}

function initialGoal(goalId: string): GoalRecord {
  const changedBy = operationReference(goalId);
  return {
    schemaVersion: CONTROL_PLANE_SCHEMA_VERSION,
    kind: 'goal',
    goalId,
    revision: 0,
    status: 'open',
    taskMemberships: [],
    dagEdges: [],
    coordinatorBinding: {
      coordinatorAgentId: 'coordinator-1',
      bindingGeneration: 1,
      changedBy,
      changedAt: new Date(START).toISOString(),
    },
    administratorBindingGeneration: 1,
    approvals: [],
    legacyProvenance: [],
    createdAt: new Date(START).toISOString(),
    updatedAt: new Date(START).toISOString(),
  };
}

function makePaths(): ZigrixPaths {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-mutation-'));
  const config = zigrixConfigSchema.parse({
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
  });
  const paths = resolvePaths(config);
  ensureBaseState(paths);
  return paths;
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function repositoryFixtureIdentity(goalId: string) {
  if (goalId === 'goal-1') {
    return {
      repositoryId: TEST_REPOSITORY_ID,
      gitTopLevel: TEST_GIT_TOP_LEVEL,
      gitCommonDir: TEST_GIT_COMMON_DIR,
      repositoryInstanceId: TEST_REPOSITORY_INSTANCE_ID,
      repositoryAnchorDev: TEST_REPOSITORY_ANCHOR_DEV,
      repositoryAnchorIno: TEST_REPOSITORY_ANCHOR_INO,
      baseSha: TEST_BASE_SHA,
    };
  }
  const gitTopLevel = `${TEST_GIT_TOP_LEVEL}-${sha256(goalId)}`;
  const gitCommonDir = path.join(gitTopLevel, '.git');
  return {
    repositoryId: sha256(gitCommonDir),
    gitTopLevel,
    gitCommonDir,
    repositoryInstanceId: TEST_REPOSITORY_INSTANCE_ID,
    repositoryAnchorDev: TEST_REPOSITORY_ANCHOR_DEV,
    repositoryAnchorIno: TEST_REPOSITORY_ANCHOR_INO,
    baseSha: TEST_BASE_SHA,
  };
}

function repositoryFixture(
  goalId: string,
  current: RepositoryRecord | null = null,
): RepositoryRecord {
  return buildRepositoryRecord(
    repositoryFixtureIdentity(goalId),
    {
      goalId,
      taskId: TEST_TASK_ID,
      baseSha: TEST_BASE_SHA,
      registeredAt: new Date(START).toISOString(),
    },
    new Date(START).toISOString(),
    current,
  );
}

function worktreeContent(
  goalId: string,
  worktreeId: string,
  state: string,
  repositoryId = repositoryFixtureIdentity(goalId).repositoryId,
): string {
  return `${JSON.stringify(
    {
      schemaVersion: CONTROL_PLANE_SCHEMA_VERSION,
      kind: 'worktree',
      worktreeId,
      ownership: {
        goalId,
        taskId: TEST_TASK_ID,
        repositoryId,
        baseSha: TEST_BASE_SHA,
      },
      worktreePath: path.join('/tmp', worktreeId),
      branchName: `branch-${worktreeId}`,
      headSha: createHash('sha1').update(state).digest('hex'),
      lifecycle: 'planned',
      registeredWithGit: false,
      clean: true,
      hasUnmergedChanges: false,
      durableRef: null,
      cleanupAuthorizedBy: null,
      cleanupBlock: null,
      createdAt: new Date(START).toISOString(),
      updatedAt: new Date(START).toISOString(),
    },
    null,
    2,
  )}\n`;
}

function worktreeChildWrite(
  paths: ZigrixPaths,
  goalId: string,
  worktreeId: string,
  content: string,
  expectedContent: string | null,
): AtomicChildWrite {
  const filePath = resolveWorktreePath(paths, worktreeId);
  return {
    goalId,
    target: {
      store: 'worktree',
      relativePath: path.basename(filePath),
    },
    expected:
      expectedContent === null
        ? { state: 'absent' }
        : { state: 'present', sha256: sha256(expectedContent) },
    content,
  };
}

function makeAuthority(paths: ZigrixPaths, now: () => Date): ActorContextAuthority {
  const nonceLedgerFile = path.join(paths.ingressDir, 'actor-nonces.json');
  return new ActorContextAuthority({
    issuers: {
      'api-service': {
        secret: API_SECRET,
        allowedActorKinds: ['administrator', 'adapter'],
      },
      'coordinator-service': {
        secret: COORDINATOR_SECRET,
        allowedActorKinds: ['coordinator'],
      },
    },
    nonceLedgerFile,
    authorityFloorFile: deriveActorAuthorityFloorFile(nonceLedgerFile),
    now,
    nonceFactory: () => randomUUID(),
  });
}

function makeHarness(
  options: {
    goalId?: string;
    paths?: ZigrixPaths;
    crash?: (point: MutationCrashPoint, operationId?: string) => void;
    eventSequencer?: MutationEventSequencer;
    authorize?: () => void;
    resolveBindingGeneration?: (
      goal: Readonly<GoalRecord>,
      actor: Readonly<ActorContext>,
    ) => number;
    initialTime?: number;
  } = {},
): Harness {
  const paths = options.paths ?? makePaths();
  const eventSequencer = options.eventSequencer ?? new EventSequencer(paths);
  if (eventSequencer instanceof EventSequencer) eventSequencer.state();
  const goalId = options.goalId ?? 'goal-1';
  if (!readGoalRecord(paths, goalId)) bootstrapGoalRecord(paths, initialGoal(goalId));
  const repositoryIdentity = repositoryFixtureIdentity(goalId);
  const currentRepository = readRepositoryRecord(paths, repositoryIdentity.repositoryId);
  const repository = repositoryFixture(goalId, currentRepository);
  if (currentRepository === null) {
    bootstrapRepositoryRecord(paths, repository);
  } else if (JSON.stringify(repository) !== JSON.stringify(currentRepository)) {
    throw new Error(`Repository fixture does not match canonical state for ${goalId}`);
  }
  let time = options.initialTime ?? START + 1_000;
  const now = () => new Date(time);
  const authority = makeAuthority(paths, now);
  const cleanupAuthorityToken = Object.freeze({});
  const coordinator = new MutationCoordinator({
    paths,
    actorAuthority: authority,
    sequencingMode: 'canonical',
    now,
    lockLeaseMs: 1_000,
    onCrashPoint: options.crash,
    eventSequencer,
    authorize: options.authorize,
    resolveBindingGeneration: options.resolveBindingGeneration,
    cleanupAuthorityToken,
  });
  return {
    paths,
    authority,
    coordinator,
    cleanupAuthorityToken,
    eventSequencer,
    goalId,
    setTime: (next) => {
      time = next;
    },
    issue: (actorKind, operation, operationId, generation = 1, principalId) => {
      const input: IssueActorContextInput = {
        issuer: actorKind === 'coordinator' ? 'coordinator-service' : 'api-service',
        actorKind,
        principalId:
          principalId ?? (actorKind === 'coordinator' ? 'coordinator-1' : `${actorKind}-1`),
        bindingGeneration: generation,
        goalId,
        allowedOperation: operation,
        operationId,
        ttlMs: 60_000,
      };
      return authority.issue(input);
    },
  };
}

function request(
  goalId: string,
  operationId: string,
  allowedOperation: ControlPlaneOperation,
  expectedGoalRevision: number,
  payload: JsonValue = {},
): MutationRequest {
  return { goalId, operationId, allowedOperation, expectedGoalRevision, payload };
}

function planner(status: GoalRecord['status'] = 'paused') {
  return (goal: Readonly<GoalRecord>, intent: { operationId: string }) => ({
    goal: {
      ...goal,
      revision: goal.revision + 1,
      status,
      updatedAt: new Date(START + goal.revision + 2_000).toISOString(),
    },
    result: { operationId: intent.operationId, status },
    event: { type: 'goal_status_changed', status },
  });
}

function outcomeFor(outcomes: MutationOutcome[], operationId: string): MutationOutcome {
  const outcome = outcomes.find((candidate) => candidate.operationId === operationId);
  if (!outcome) throw new Error(`Missing outcome for ${operationId}`);
  return outcome;
}

function errorCode(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof ActorContextError || error instanceof MutationCoordinatorError)
      return error.code;
    throw error;
  }
  throw new Error('Expected action to throw');
}

function jsonHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function journalAuthorityPath(paths: ZigrixPaths, goalId: string): string {
  return path.join(
    paths.baseDir,
    'journal-authority',
    `v1-${createHash('sha256').update(goalId).digest('hex')}.json`,
  );
}
function journalAuthorityReceiptsDir(paths: ZigrixPaths, goalId: string): string {
  return path.join(
    paths.baseDir,
    'journal-authority-history',
    `v1-${createHash('sha256').update(goalId).digest('hex')}`,
  );
}

function spawnJournalTransitionCrash(
  paths: ZigrixPaths,
  goalId: string,
  crashPoint: 'journal_bootstrap_authority' | 'journal_migration_authority',
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> {
  const coordinatorModule = pathToFileURL(path.resolve('src/state/mutation-coordinator.ts')).href;
  const authorityModule = pathToFileURL(path.resolve('src/state/actor-context.ts')).href;
  const sequencerModule = pathToFileURL(path.resolve('src/state/event-sequencer.ts')).href;
  const source = `
    const crypto = await import('node:crypto');
    const { ActorContextAuthority, deriveActorAuthorityFloorFile } = await import(process.env.AUTHORITY_MODULE);
    const { MutationCoordinator } = await import(process.env.COORDINATOR_MODULE);
    const { EventSequencer } = await import(process.env.SEQUENCER_MODULE);
    const paths = JSON.parse(process.env.ZIGRIX_PATHS);
    const now = () => new Date('${new Date(START + 1_000).toISOString()}');
    const nonceLedgerFile = paths.ingressDir + '/actor-nonces.json';
    const authority = new ActorContextAuthority({
      issuers: {
        'api-service': {
          secret: '${API_SECRET}',
          allowedActorKinds: ['administrator', 'adapter'],
        },
        'coordinator-service': {
          secret: '${COORDINATOR_SECRET}',
          allowedActorKinds: ['coordinator'],
        },
      },
      nonceLedgerFile,
      authorityFloorFile: deriveActorAuthorityFloorFile(nonceLedgerFile),
      now,
      nonceFactory: () => crypto.randomUUID(),
    });
    const eventSequencer = new EventSequencer(paths);
    eventSequencer.state();
    const coordinator = new MutationCoordinator({
      paths,
      actorAuthority: authority,
      sequencingMode: 'canonical',
      eventSequencer,
      now,
      lockLeaseMs: 1000,
      onCrashPoint: (point) => {
        if (point === process.env.CRASH_POINT) process.kill(process.pid, 'SIGKILL');
      },
    });
    coordinator.recoverGoal(process.env.GOAL_ID);
    process.exitCode = 2;
  `;
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', source],
    {
      env: {
        ...process.env,
        AUTHORITY_MODULE: authorityModule,
        COORDINATOR_MODULE: coordinatorModule,
        SEQUENCER_MODULE: sequencerModule,
        CRASH_POINT: crashPoint,
        GOAL_ID: goalId,
        ZIGRIX_PATHS: JSON.stringify(paths),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal, stderr }));
  });
}

function spawnChildTargetsReservedCrash(
  paths: ZigrixPaths,
  goalId: string,
  operationId: string,
  worktreeId: string,
  content: string,
  expectedGoalRevision = 0,
  allowedOperation: 'prepare_worktree' | 'record_worktree' = 'prepare_worktree',
  plannedStatus: GoalRecord['status'] = 'paused',
  crashPoint: MutationCrashPoint = 'child_targets_reserved',
  forcePreparedFailure = false,
  crashOccurrence = 1,
  expectedContent: string | null = null,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> {
  const coordinatorModule = pathToFileURL(path.resolve('src/state/mutation-coordinator.ts')).href;
  const authorityModule = pathToFileURL(path.resolve('src/state/actor-context.ts')).href;
  const sequencerModule = pathToFileURL(path.resolve('src/state/event-sequencer.ts')).href;
  const source = `
    const crypto = await import('node:crypto');
    const fs = (await import('node:fs')).default;
    const { ActorContextAuthority, deriveActorAuthorityFloorFile } = await import(process.env.AUTHORITY_MODULE);
    const { MutationCoordinator } = await import(process.env.COORDINATOR_MODULE);
    const { EventSequencer } = await import(process.env.SEQUENCER_MODULE);
    const paths = JSON.parse(process.env.ZIGRIX_PATHS);
    const now = () => new Date('${new Date(START - 2_000).toISOString()}');
    const nonceLedgerFile = paths.ingressDir + '/actor-nonces.json';
    const authority = new ActorContextAuthority({
      issuers: {
        'api-service': {
          secret: '${API_SECRET}',
          allowedActorKinds: ['administrator', 'adapter'],
        },
        'coordinator-service': {
          secret: '${COORDINATOR_SECRET}',
          allowedActorKinds: ['coordinator'],
        },
      },
      nonceLedgerFile,
      authorityFloorFile: deriveActorAuthorityFloorFile(nonceLedgerFile),
      now,
      nonceFactory: () => crypto.randomUUID(),
    });
    const eventSequencer = new EventSequencer(paths);
    eventSequencer.state();
    let forcePreparedFailure = process.env.FORCE_PREPARED_FAILURE === 'true';
    let crashMatches = 0;
    const coordinator = new MutationCoordinator({
      paths,
      actorAuthority: authority,
      sequencingMode: 'canonical',
      eventSequencer,
      now,
      lockLeaseMs: 1000,
      onCrashPoint: (point) => {
        if (forcePreparedFailure && point === 'before_journal_descriptor_publish') {
          forcePreparedFailure = false;
          throw new Error('force prepared publication failure');
        }
        if (point === process.env.CRASH_POINT) {
          crashMatches += 1;
          if (crashMatches === Number(process.env.CRASH_OCCURRENCE)) {
            process.kill(process.pid, 'SIGKILL');
          }
        }
      },
    });
    const actor = authority.issue({
      issuer: 'api-service',
      actorKind: 'administrator',
      principalId: 'administrator-sigkill',
      bindingGeneration: 1,
      goalId: process.env.GOAL_ID,
      allowedOperation: process.env.ALLOWED_OPERATION,
      operationId: process.env.OPERATION_ID,
      ttlMs: 60_000,
    });
    coordinator.submit({
      goalId: process.env.GOAL_ID,
      operationId: process.env.OPERATION_ID,
      allowedOperation: process.env.ALLOWED_OPERATION,
      expectedGoalRevision: Number(process.env.EXPECTED_GOAL_REVISION),
      payload: {},
    }, actor);
    coordinator.drainGoal(process.env.GOAL_ID, { plannerFor: () => (goal) => ({
      goal: {
        ...goal,
        revision: Number(process.env.EXPECTED_GOAL_REVISION) + 1,
        status: goal.status,
        updatedAt: '${new Date(START + 2_000).toISOString()}',
      },
      childWrites: [{
        goalId: process.env.GOAL_ID,
        target: {
          store: 'worktree',
          relativePath: 'v1-${createHash('sha256').update(worktreeId).digest('hex')}.json',
        },
        expected: process.env.EXPECTED_CONTENT === undefined
          ? { state: 'absent' }
          : {
              state: 'present',
              sha256: crypto.createHash('sha256').update(process.env.EXPECTED_CONTENT).digest('hex'),
            },
        content: process.env.CHILD_CONTENT,
      }],
      result: { ok: true },
    }) });
    process.exitCode = 2;
  `;
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', source],
    {
      env: {
        ...process.env,
        AUTHORITY_MODULE: authorityModule,
        CHILD_CONTENT: content,
        CRASH_POINT: crashPoint,
        FORCE_PREPARED_FAILURE: String(forcePreparedFailure),
        CRASH_OCCURRENCE: String(crashOccurrence),
        ALLOWED_OPERATION: allowedOperation,
        EXPECTED_GOAL_REVISION: String(expectedGoalRevision),
        PLANNED_STATUS: plannedStatus,
        COORDINATOR_MODULE: coordinatorModule,
        SEQUENCER_MODULE: sequencerModule,
        GOAL_ID: goalId,
        OPERATION_ID: operationId,
        ZIGRIX_PATHS: JSON.stringify(paths),
        ...(expectedContent === null ? {} : { EXPECTED_CONTENT: expectedContent }),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal, stderr }));
  });
}
function spawnIngressAuthorityBarrier(
  paths: ZigrixPaths,
  goalId: string,
  operationId: string,
): {
  ready: Promise<void>;
  release: () => void;
  done: Promise<{ code: number | null; stderr: string }>;
} {
  const coordinatorModule = pathToFileURL(path.resolve('src/state/mutation-coordinator.ts')).href;
  const authorityModule = pathToFileURL(path.resolve('src/state/actor-context.ts')).href;
  const sequencerModule = pathToFileURL(path.resolve('src/state/event-sequencer.ts')).href;
  const releasePath = path.join(paths.baseDir, `.release-ingress-${operationId}`);
  const source = `
    const fs = (await import('node:fs')).default;
    const crypto = await import('node:crypto');
    const { ActorContextAuthority, deriveActorAuthorityFloorFile } = await import(process.env.AUTHORITY_MODULE);
    const { MutationCoordinator } = await import(process.env.COORDINATOR_MODULE);
    const { EventSequencer } = await import(process.env.SEQUENCER_MODULE);
    const paths = JSON.parse(process.env.ZIGRIX_PATHS);
    const now = () => new Date('${new Date(START + 1_000).toISOString()}');
    const nonceLedgerFile = paths.ingressDir + '/actor-nonces.json';
    const authority = new ActorContextAuthority({
      issuers: {
        'api-service': {
          secret: '${API_SECRET}',
          allowedActorKinds: ['administrator', 'adapter'],
        },
        'coordinator-service': {
          secret: '${COORDINATOR_SECRET}',
          allowedActorKinds: ['coordinator'],
        },
      },
      nonceLedgerFile,
      authorityFloorFile: deriveActorAuthorityFloorFile(nonceLedgerFile),
      now,
      nonceFactory: () => crypto.randomUUID(),
    });
    const eventSequencer = new EventSequencer(paths);
    eventSequencer.state();
    let blocked = false;
    const coordinator = new MutationCoordinator({
      paths,
      actorAuthority: authority,
      sequencingMode: 'canonical',
      eventSequencer,
      now,
      lockLeaseMs: 1000,
      onCrashPoint: (point) => {
        if (!blocked && point === 'ingress_authority_temporary') {
          blocked = true;
          process.stdout.write('ready\\n');
          while (!fs.existsSync(process.env.RELEASE_PATH)) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
          }
        }
      },
    });
    const actor = authority.issue({
      issuer: 'api-service',
      actorKind: 'administrator',
      principalId: 'administrator-ingress-barrier',
      bindingGeneration: 1,
      goalId: process.env.GOAL_ID,
      allowedOperation: 'pause',
      operationId: process.env.OPERATION_ID,
      ttlMs: 60000,
    });
    coordinator.submit({
      goalId: process.env.GOAL_ID,
      operationId: process.env.OPERATION_ID,
      allowedOperation: 'pause',
      expectedGoalRevision: 0,
      payload: {},
    }, actor);
  `;
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', source],
    {
      env: {
        ...process.env,
        AUTHORITY_MODULE: authorityModule,
        COORDINATOR_MODULE: coordinatorModule,
        SEQUENCER_MODULE: sequencerModule,
        GOAL_ID: goalId,
        OPERATION_ID: operationId,
        RELEASE_PATH: releasePath,
        ZIGRIX_PATHS: JSON.stringify(paths),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.setEncoding('utf8');
    child.stdout.once('data', (chunk: string) => {
      if (chunk.includes('ready')) resolve();
      else reject(new Error(`Ingress authority barrier missed ready signal: ${chunk}`));
    });
    child.once('error', reject);
  });
  const done = new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code, stderr }));
  });
  return {
    ready,
    release: () => fs.writeFileSync(releasePath, 'release', 'utf8'),
    done,
  };
}
class DurableTestSequencer implements MutationEventSequencer {
  readonly commits = new Map<string, MutationSequencerCommitProof>();
  readonly deliveries = new Map<string, MutationDeliveryProof>();
  readonly delivered: string[] = [];
  readonly aborted: Array<Readonly<{ goalId: string; operationId: string; requestHash: string }>> =
    [];

  constructor(private readonly canonicalSequencer: EventSequencer) {
    this.canonicalSequencer.state();
  }

  getCompositionIdentity() {
    return this.canonicalSequencer.getCompositionIdentity();
  }
  commit(event: MutationEvent, commitCanonical: () => void): MutationSequencerCommitProof {
    const existing = this.commits.get(event.operationId);
    if (existing) {
      if (existing.eventHash !== jsonHash(event)) throw new Error('conflicting event retry');
      commitCanonical();
      return existing;
    }
    const proof = {
      operationId: event.operationId,
      eventHash: jsonHash(event),
      durableSequence: String(this.commits.size + 1),
      authorityGeneration: event.authorityGeneration,
    };
    commitCanonical();
    this.commits.set(event.operationId, proof);
    return proof;
  }

  verifyCommit(event: MutationEvent, proof: MutationSequencerCommitProof): boolean {
    return (
      JSON.stringify(this.commits.get(event.operationId)) === JSON.stringify(proof) &&
      proof.eventHash === jsonHash(event) &&
      proof.authorityGeneration === event.authorityGeneration
    );
  }

  abortCanonical(
    binding: Readonly<{ goalId: string; operationId: string; requestHash: string }>,
    authenticateTerminalRejection: () => void,
  ): boolean {
    authenticateTerminalRejection();
    this.aborted.push(binding);
    const existing = this.commits.get(binding.operationId);
    if (existing === undefined) return false;
    this.commits.delete(binding.operationId);
    return true;
  }

  deliver(delivery: MutationDelivery): MutationDeliveryProof {
    const existing = this.deliveries.get(delivery.operationId);
    const proof = {
      operationId: delivery.operationId,
      journalHash: delivery.journalHash,
      requestHash: delivery.requestHash,
      eventHash: delivery.eventHash,
      durableDeliveryId: jsonHash({
        operationId: delivery.operationId,
        journalHash: delivery.journalHash,
        requestHash: delivery.requestHash,
        eventHash: delivery.eventHash,
        authorityGeneration: delivery.authorityGeneration,
      }),
      authorityGeneration: delivery.authorityGeneration,
    };
    if (existing && JSON.stringify(existing) !== JSON.stringify(proof))
      throw new Error('conflicting delivery retry');
    if (existing) return existing;
    this.deliveries.set(delivery.operationId, proof);
    this.delivered.push(delivery.operationId);
    return proof;
  }

  verifyDelivery(delivery: MutationDelivery, proof: MutationDeliveryProof): boolean {
    return (
      JSON.stringify(this.deliveries.get(delivery.operationId)) === JSON.stringify(proof) &&
      proof.journalHash === delivery.journalHash &&
      proof.requestHash === delivery.requestHash &&
      proof.eventHash === delivery.eventHash &&
      proof.authorityGeneration === delivery.authorityGeneration
    );
  }
}

function spawnStaleLockThief(
  lockPath: string,
  criticalPath: string,
): { ready: Promise<void>; start: () => void; done: Promise<number> } {
  const moduleUrl = pathToFileURL(path.resolve('src/state/actor-context.ts')).href;
  const source = `
    const fs = await import('node:fs');
    const { withFencedFileLock } = await import(process.env.LOCK_MODULE);
    process.stdout.write('ready\\n');
    await new Promise((resolve) => process.stdin.once('data', resolve));
    withFencedFileLock(process.env.LOCK_PATH, {
      now: () => new Date('2026-07-13T12:00:00.000Z'),
      leaseMs: 1000,
      recoverySafe: () => true,
      busyError: (message) => new Error(message),
      unsafeRecoveryError: (message) => new Error(message),
    }, () => {
      const descriptor = fs.openSync(process.env.CRITICAL_PATH, 'wx');
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      } finally {
        fs.closeSync(descriptor);
        fs.unlinkSync(process.env.CRITICAL_PATH);
      }
    });
  `;
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', source],
    {
      env: {
        ...process.env,
        LOCK_MODULE: moduleUrl,
        LOCK_PATH: lockPath,
        CRITICAL_PATH: criticalPath,
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  );
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.setEncoding('utf8');
    child.stdout.once('data', (chunk: string) => {
      if (chunk.includes('ready')) resolve();
      else reject(new Error(`stale-lock thief missed barrier: ${chunk}`));
    });
    child.once('error', reject);
  });
  const done = new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve(code ?? -1));
  });
  return { ready, start: () => child.stdin.end('go\n'), done };
}

function spawnLiveLockHolder(lockPath: string): {
  ready: Promise<void>;
  release: () => void;
  done: Promise<number>;
} {
  const moduleUrl = pathToFileURL(path.resolve('src/state/actor-context.ts')).href;
  const releasePath = `${lockPath}.test-release.${randomUUID()}`;
  const source = `
    const fs = await import('node:fs');
    const { withFencedFileLock } = await import(process.env.LOCK_MODULE);
    withFencedFileLock(process.env.LOCK_PATH, {
      now: () => new Date(),
      recoverySafe: () => true,
      busyError: (message) => new Error(message),
      unsafeRecoveryError: (message) => new Error(message),
    }, () => {
      process.stdout.write('locked\\n');
      while (!fs.existsSync(process.env.RELEASE_PATH)) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    });
  `;
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', source],
    {
      env: {
        ...process.env,
        LOCK_MODULE: moduleUrl,
        LOCK_PATH: lockPath,
        RELEASE_PATH: releasePath,
      },
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.setEncoding('utf8');
    child.stdout.once('data', (chunk: string) => {
      if (chunk.includes('locked')) resolve();
      else reject(new Error(`live lock holder missed barrier: ${chunk}`));
    });
    child.once('error', reject);
  });
  const done = new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve(code ?? -1));
  });
  return {
    ready,
    release: () => fs.writeFileSync(releasePath, 'release\n', 'utf8'),
    done: done.finally(() => {
      try {
        fs.unlinkSync(releasePath);
      } catch {
        // The child may have failed before release.
      }
    }),
  };
}
function isDescriptorAnchoredTarget(target: unknown, expectedPath: string): boolean {
  const targetPath = String(target);
  if (path.basename(targetPath) !== path.basename(expectedPath)) return false;
  if (targetPath.includes(`${path.sep}fd${path.sep}`)) return true;
  if (path.isAbsolute(targetPath)) return false;
  const current = fs.statSync('.', { bigint: true });
  const expectedParent = fs.lstatSync(path.dirname(expectedPath), { bigint: true });
  return (
    current.dev === expectedParent.dev &&
    current.ino === expectedParent.ino &&
    current.isDirectory() &&
    expectedParent.isDirectory() &&
    !expectedParent.isSymbolicLink()
  );
}

function spawnCanonicalChildWriter(
  lockPath: string,
  filePath: string,
  expectedContent: string,
  content: string,
): {
  ready: Promise<void>;
  start: () => void;
  attemptedPath: string;
  outcomePath: string;
  done: Promise<number>;
} {
  const moduleUrl = pathToFileURL(path.resolve('src/state/control-plane-schema.ts')).href;
  const attemptedPath = `${lockPath}.writer-attempted.${randomUUID()}`;
  const outcomePath = `${lockPath}.writer-outcome.${randomUUID()}`;
  const source = `
    const fs = await import('node:fs');
    const { withCanonicalStoreLock } = await import(process.env.LOCK_MODULE);
    process.stdout.write('ready\\n');
    await new Promise((resolve) => process.stdin.once('data', resolve));
    fs.writeFileSync(process.env.ATTEMPTED_PATH, 'attempted\\n', 'utf8');
    withCanonicalStoreLock(process.env.LOCK_PATH, () => {
      const current = fs.readFileSync(process.env.FILE_PATH, 'utf8');
      if (current !== process.env.EXPECTED_CONTENT) {
        fs.writeFileSync(process.env.OUTCOME_PATH, 'conflict\\n', 'utf8');
        return;
      }
      fs.writeFileSync(process.env.FILE_PATH, process.env.CONTENT, 'utf8');
      fs.writeFileSync(process.env.OUTCOME_PATH, 'written\\n', 'utf8');
    }, 10_000);
  `;
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', source],
    {
      env: {
        ...process.env,
        LOCK_MODULE: moduleUrl,
        LOCK_PATH: lockPath,
        FILE_PATH: filePath,
        CONTENT: content,
        EXPECTED_CONTENT: expectedContent,
        OUTCOME_PATH: outcomePath,
        ATTEMPTED_PATH: attemptedPath,
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  );
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.setEncoding('utf8');
    child.stdout.once('data', (chunk: string) => {
      if (chunk.includes('ready')) resolve();
      else reject(new Error(`canonical child writer missed barrier: ${chunk}`));
    });
    child.once('error', reject);
  });
  const done = new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve(code ?? -1));
  }).finally(() => {
    try {
      fs.unlinkSync(attemptedPath);
    } catch {
      // The child may have failed before reaching the attempted barrier.
    }
  });
  return {
    ready,
    start: () => child.stdin.end('go\n'),
    attemptedPath,
    outcomePath,
    done,
  };
}

describe('canonical store lock fencing', () => {
  it('reclaims a dead owner deterministically', () => {
    const paths = makePaths();
    const lockPath = path.join(paths.locksDir, 'dead.store.lock');
    fs.writeFileSync(
      lockPath,
      `${JSON.stringify({
        schemaVersion: 1,
        kind: 'canonical_store_lock_owner',
        pid: 999_999_999,
        token: 'dead0000000000000000000000000000',
        acquiredAt: '2000-01-01T00:00:00.000Z',
      })}\n`,
      'utf8',
    );

    let entered = false;
    withCanonicalStoreLock(
      lockPath,
      () => {
        entered = true;
      },
      20,
    );

    expect(entered).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('never steals from a live owner', () => {
    const paths = makePaths();
    const lockPath = path.join(paths.locksDir, 'live.store.lock');

    withCanonicalStoreLock(lockPath, () => {
      expect(() => withCanonicalStoreLock(lockPath, () => undefined, 20)).toThrow(/live owner/);
      expect(JSON.parse(fs.readFileSync(lockPath, 'utf8'))).toMatchObject({ pid: process.pid });
    });

    expect(fs.existsSync(lockPath)).toBe(false);
  });
  it('preserves the primary transaction error when fenced cleanup also fails', () => {
    const paths = makePaths();
    const lockPath = path.join(paths.locksDir, 'cleanup.store.lock');
    const primary = new Error('primary transaction failure');
    const cleanup = new Error('lock cleanup failure');
    const originalUnlink = fs.unlinkSync.bind(fs);
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
      if (path.resolve(String(target)) === path.resolve(lockPath)) throw cleanup;
      originalUnlink(target);
    });
    try {
      expect(() =>
        withCanonicalStoreLock(lockPath, () => {
          throw primary;
        }),
      ).toThrow(
        expect.objectContaining({
          cause: primary,
          errors: expect.arrayContaining([primary, cleanup]),
        }),
      );
    } finally {
      unlinkSpy.mockRestore();
      if (fs.existsSync(lockPath)) {
        const owner = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { token: string };
        fs.unlinkSync(lockPath);
        fs.unlinkSync(`${lockPath}.owner.${owner.token}`);
      }
    }
  });
});
describe('MutationCoordinator durable ingress priority', () => {
  it('recovers journals when non-writing brokers close stdin without consuming a frame', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const observed = new Set<string>();
    const execute = childProcess.execFileSync;
    const executionSpy = vi
      .spyOn(childProcess, 'execFileSync')
      .mockImplementation((file, args, options) => {
        const operation = args?.[4];
        if (
          file === '/usr/bin/python3' &&
          args?.[3] === String(MAX_MUTATION_JOURNAL_BYTES) &&
          operation !== undefined &&
          ['list', 'read', 'atomic', 'fsync', 'unlink'].includes(operation)
        ) {
          observed.add(operation);
          if (operation !== 'atomic' && options?.input !== undefined) {
            throw Object.assign(new Error('broker closed stdin before the unused write'), {
              code: 'EPIPE',
            });
          }
        }
        return execute(file, args, options);
      });
    syncBuiltinESMExports();
    try {
      harness.coordinator.submit(
        request(harness.goalId, operationId, 'pause', 0),
        harness.issue('administrator', 'pause', operationId),
      );
      expect(
        outcomeFor(
          harness.coordinator.drainGoal(harness.goalId, planner(), operationId),
          operationId,
        ),
      ).toMatchObject({ status: 'committed', committedRevision: 1 });
      const restarted = makeHarness({ paths: harness.paths });
      restarted.coordinator.recoverGoal(harness.goalId);
      expect(restarted.coordinator.getOutcome(harness.goalId, operationId)).toMatchObject({
        status: 'committed',
        committedRevision: 1,
      });
      expect(readGoalRecord(harness.paths, harness.goalId)?.status).toBe('paused');
      for (const operation of ['list', 'read', 'atomic'])
        expect(observed.has(operation)).toBe(true);
    } finally {
      executionSpy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('lets a pre-cutoff Administrator supersede a same-revision Coordinator intent', () => {
    const harness = makeHarness();
    const coordinatorOperationId = randomUUID();
    const administratorOperationId = randomUUID();

    const coordinatorSubmission = harness.coordinator.submit(
      request(harness.goalId, coordinatorOperationId, 'pause', 0),
      harness.issue('coordinator', 'pause', coordinatorOperationId),
    );
    const administratorSubmission = harness.coordinator.submit(
      request(harness.goalId, administratorOperationId, 'resume', 0),
      harness.issue('administrator', 'resume', administratorOperationId),
    );

    expect(BigInt(administratorSubmission.ingressSeq)).toBe(
      BigInt(coordinatorSubmission.ingressSeq) + 1n,
    );
    harness.coordinator.registerMutationPlanner(coordinatorSubmission, planner('paused'));
    harness.coordinator.registerMutationPlanner(administratorSubmission, planner('open'));
    const outcomes = harness.coordinator.drainGoal(harness.goalId);
    expect(outcomeFor(outcomes, administratorOperationId)).toMatchObject({
      status: 'committed',
      committedRevision: 1,
    });
    expect(outcomeFor(outcomes, coordinatorOperationId)).toMatchObject({
      status: 'rejected',
      code: 'superseded_by_administrator',
      currentRevision: 0,
      rebaseRequired: true,
    });
  });

  it('gives a post-cutoff stale Administrator a stable conflict and requires a new operationId to rebase', () => {
    const harness = makeHarness();
    const coordinatorOperationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, coordinatorOperationId, 'pause', 0),
      harness.issue('coordinator', 'pause', coordinatorOperationId),
    );
    expect(
      outcomeFor(
        harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
        coordinatorOperationId,
      ).status,
    ).toBe('committed');

    const staleAdministratorId = randomUUID();
    const staleAdministrator = harness.issue('administrator', 'resume', staleAdministratorId);
    harness.coordinator.submit(
      request(harness.goalId, staleAdministratorId, 'resume', 0),
      staleAdministrator,
    );
    const firstConflict = outcomeFor(
      harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner('open') }),
      staleAdministratorId,
    );
    const replayedConflict = harness.coordinator.submit(
      request(harness.goalId, staleAdministratorId, 'resume', 0),
      staleAdministrator,
    ).outcome;
    expect(firstConflict).toMatchObject({
      code: 'revision_conflict',
      currentRevision: 1,
      rebaseRequired: true,
    });
    expect(replayedConflict).toMatchObject({
      code: 'revision_conflict',
      currentRevision: 1,
      rebaseRequired: true,
      deduplicated: true,
    });

    const rebasedId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, rebasedId, 'resume', 1),
      harness.issue('administrator', 'resume', rebasedId),
    );
    expect(
      outcomeFor(
        harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner('open') }),
        rebasedId,
      ),
    ).toMatchObject({
      status: 'committed',
      committedRevision: 2,
    });
  });

  it('does not give Administrator operational priority over completion approval', () => {
    const harness = makeHarness();
    const approvalId = randomUUID();
    const administratorId = randomUUID();
    const approvalSubmission = harness.coordinator.submit(
      request(harness.goalId, approvalId, 'approve_completion', 0),
      harness.issue('coordinator', 'approve_completion', approvalId),
    );
    const administratorSubmission = harness.coordinator.submit(
      request(harness.goalId, administratorId, 'pause', 0),
      harness.issue('administrator', 'pause', administratorId),
    );

    harness.coordinator.registerMutationPlanner(approvalSubmission, planner('open'));
    harness.coordinator.registerMutationPlanner(administratorSubmission, planner('paused'));
    const outcomes = harness.coordinator.drainGoal(harness.goalId);
    expect(outcomeFor(outcomes, approvalId).status).toBe('committed');
    expect(outcomeFor(outcomes, administratorId)).toMatchObject({
      code: 'revision_conflict',
      currentRevision: 1,
    });
  });

  it('isolates cutoff priority by Goal target', () => {
    const paths = makePaths();
    const first = makeHarness({ paths, goalId: 'goal-a' });
    const second = makeHarness({ paths, goalId: 'goal-b' });
    const coordinatorId = randomUUID();
    const administratorId = randomUUID();
    first.coordinator.submit(
      request(first.goalId, coordinatorId, 'pause', 0),
      first.issue('coordinator', 'pause', coordinatorId),
    );
    second.coordinator.submit(
      request(second.goalId, administratorId, 'pause', 0),
      second.issue('administrator', 'pause', administratorId),
    );

    expect(
      outcomeFor(
        first.coordinator.drainGoal(first.goalId, { plannerFor: () => planner() }),
        coordinatorId,
      ).status,
    ).toBe('committed');
    expect(readGoalRecord(paths, second.goalId)?.revision).toBe(0);
    expect(
      outcomeFor(
        second.coordinator.drainGoal(second.goalId, { plannerFor: () => planner() }),
        administratorId,
      ).status,
    ).toBe('committed');
  });

  it('keeps an ingress reservation unpublished until its immutable prefix can be captured', () => {
    const paths = makePaths();
    const draining = makeHarness({ paths, goalId: 'goal-b' });
    const operationId = randomUUID();
    let observedCode: string | undefined;
    const submitting = makeHarness({
      paths,
      goalId: 'goal-a',
      crash: (point) => {
        if (point === 'ingress_reserved') {
          observedCode = errorCode(() =>
            draining.coordinator.drainGoal(draining.goalId, { plannerFor: () => planner() }),
          );
          throw new Error('hold reservation');
        }
      },
    });
    expect(() =>
      submitting.coordinator.submit(
        request(submitting.goalId, operationId, 'pause', 0),
        submitting.issue('administrator', 'pause', operationId),
      ),
    ).toThrow('hold reservation');
    expect(observedCode).toBe('ingress_lock_busy');
    expect(
      draining.coordinator.drainGoal(draining.goalId, { plannerFor: () => planner() }),
    ).toEqual([]);
  });
  it('arbitrates the complete cutoff before filtering a targeted drain result', () => {
    const harness = makeHarness();
    const targetedOperationId = randomUUID();
    const administratorOperationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, targetedOperationId, 'pause', 0),
      harness.issue('coordinator', 'pause', targetedOperationId),
    );
    harness.coordinator.submit(
      request(harness.goalId, administratorOperationId, 'pause', 0),
      harness.issue('administrator', 'pause', administratorOperationId),
    );

    expect(
      harness.coordinator.drainGoal(harness.goalId, planner('paused'), targetedOperationId),
    ).toEqual([
      expect.objectContaining({
        operationId: targetedOperationId,
        status: 'rejected',
        code: 'superseded_by_administrator',
      }),
    ]);
    expect(harness.coordinator.getOutcome(harness.goalId, administratorOperationId)).toBeNull();
  });

  it('rejects a Goal delta that is unrelated to the authenticated operation', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'record_observation', 0),
      harness.issue('administrator', 'record_observation', operationId),
    );

    expect(() =>
      harness.coordinator.drainGoal(harness.goalId, planner('paused'), operationId),
    ).toThrow(/record_observation cannot mutate Goal fields: status/);
    expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(0);
  });
  it.each(['paused', 'cancelled', 'quarantined', 'completed'] as const)(
    'rejects approval authority used to set an unverified Goal status to %s',
    (status) => {
      const harness = makeHarness();
      const operationId = randomUUID();
      harness.coordinator.submit(
        request(harness.goalId, operationId, 'approve_completion', 0),
        harness.issue('coordinator', 'approve_completion', operationId),
      );

      expect(() =>
        harness.coordinator.drainGoal(harness.goalId, planner(status), operationId),
      ).toThrowError(MutationCoordinatorError);
      expect(readGoalRecord(harness.paths, harness.goalId)).toMatchObject({
        revision: 0,
        status: 'open',
        approvals: [],
      });
      expect(harness.coordinator.getOutcome(harness.goalId, operationId)).toBeNull();
    },
  );

  it.each(['commit', 'child_writes'] as const)(
    'publishes a canonical task execution plan through the Goal journal without legacy task files (%s)',
    (mode) => {
      let armed = mode === 'child_writes';
      const harness = makeHarness({
        crash: (point) => {
          if (armed && point === 'child_writes') {
            armed = false;
            throw new Error('task plan child publication crash');
          }
        },
      });
      const operationId = randomUUID();
      const executionUnits: ExecutionUnit[] = [
        {
          id: 'unit-1',
          title: 'Verification',
          kind: 'verification',
          owner: 'qa-1',
          workPackage: 'verification',
          dependsOn: [],
          parallel: false,
          status: 'pending',
          dod: 'The contract is verified',
          requiredTests: ['contract-test'],
        },
      ];
      const requiredUnitIds = ['unit-1'];
      const executionPlanHash = canonicalExecutionPlanHash(
        { taskId: TEST_TASK_ID, executionUnits },
        requiredUnitIds,
      );
      if (executionPlanHash === null) throw new Error('Canonical plan fixture is invalid');
      harness.coordinator.submit(
        request(harness.goalId, operationId, 'add_task', 0),
        harness.issue('coordinator', 'add_task', operationId),
      );
      const drain = () =>
        harness.coordinator.drainGoal(
          harness.goalId,
          (goal, intent, actor) => {
            const changedBy = mutationOperationReference(intent, actor);
            const record = {
              schemaVersion: 1,
              kind: 'canonical_task_plan',
              goalId: goal.goalId,
              taskId: TEST_TASK_ID,
              executionPlanHash,
              executionPlanVersion: 1,
              requiredUnitIds,
              executionUnits,
              changedBy,
            };
            return {
              goal: {
                ...goal,
                revision: goal.revision + 1,
                taskMemberships: [
                  {
                    taskId: TEST_TASK_ID,
                    lifecycle: 'pending',
                    requiredUnitIds,
                    executionPlan: { executionPlanHash, executionPlanVersion: 1, changedBy },
                    addedBy: changedBy,
                    addedAt: intent.submittedAt,
                  },
                ],
                updatedAt: intent.submittedAt,
              },
              childWrites: [
                {
                  goalId: goal.goalId,
                  target: {
                    store: 'task_plan',
                    relativePath: `v1-${jsonHash([goal.goalId, TEST_TASK_ID, 1])}.json`,
                  },
                  expected: { state: 'absent' },
                  content: `${JSON.stringify(record)}\n`,
                },
              ],
              result: { taskId: TEST_TASK_ID },
            };
          },
          operationId,
        );
      if (mode === 'child_writes') {
        expect(drain).toThrow('task plan child publication crash');
        expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(0);
        expect(readCanonicalTaskPlan(harness.paths, harness.goalId, TEST_TASK_ID)).toBeNull();
        harness.coordinator.recoverGoal(harness.goalId);
      } else {
        expect(drain()[0]).toMatchObject({ status: 'committed', committedRevision: 1 });
      }
      expect(fs.readdirSync(harness.paths.tasksDir)).toEqual([]);
      const stored = JSON.parse(
        fs.readFileSync(
          path.join(
            harness.paths.baseDir,
            'task-plans',
            `v1-${jsonHash([harness.goalId, TEST_TASK_ID, 1])}.json`,
          ),
          'utf8',
        ),
      );
      expect(stored).toMatchObject({ executionPlanHash, executionPlanVersion: 1, executionUnits });
      expect(readCanonicalTaskPlan(harness.paths, harness.goalId, TEST_TASK_ID)).toEqual(stored);
      expect(readTaskExecutionPlan(harness.paths, harness.goalId, TEST_TASK_ID)).toEqual({
        taskId: TEST_TASK_ID,
        executionUnits,
      });
      const restarted = makeHarness({ paths: harness.paths, goalId: harness.goalId });
      expect(restarted.coordinator.getOutcome(harness.goalId, operationId)).toMatchObject({
        status: 'committed',
        committedRevision: 1,
      });
      const invalidApprovalId = randomUUID();
      restarted.coordinator.submit(
        request(harness.goalId, invalidApprovalId, 'approve_completion', 1),
        restarted.issue('coordinator', 'approve_completion', invalidApprovalId),
      );
      expect(() =>
        restarted.coordinator.drainGoal(
          harness.goalId,
          (goal) => ({
            goal: {
              ...goal,
              revision: goal.revision + 1,
              taskMemberships: goal.taskMemberships.map((membership) => ({
                ...membership,
                lifecycle: 'active',
              })),
            },
            result: {},
          }),
          invalidApprovalId,
        ),
      ).toThrowError(MutationCoordinatorError);
      expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(1);
      const planPath = path.join(
        harness.paths.baseDir,
        'task-plans',
        `v1-${jsonHash([harness.goalId, TEST_TASK_ID, 1])}.json`,
      );
      stored.executionUnits[0].owner = 'substituted-owner';
      fs.writeFileSync(planPath, `${JSON.stringify(stored)}\n`, 'utf8');
      expect(() => readTaskExecutionPlan(harness.paths, harness.goalId, TEST_TASK_ID)).toThrow();
    },
  );

  it('accepts a pause command-ledger phase without claiming that the Goal is paused', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    expect(harness.coordinator.drainGoal(harness.goalId, planner('open'), operationId)[0])
      .toMatchObject({ status: 'committed', committedRevision: 1 });
    expect(readGoalRecord(harness.paths, harness.goalId)?.status).toBe('open');
  });

  it('uses the concrete EventSequencer for exact commit and delivery replay', () => {
    const paths = makePaths();
    const sequencer = new EventSequencer(paths);
    sequencer.state();
    const harness = makeHarness({ paths, eventSequencer: sequencer });
    const operationId = randomUUID();
    const actor = harness.issue('administrator', 'pause', operationId);
    const mutation = request(harness.goalId, operationId, 'pause', 0, {
      reason: 'concrete-sequencer',
    });
    harness.coordinator.submit(mutation, actor);

    expect(
      outcomeFor(
        harness.coordinator.drainGoal(harness.goalId, planner('paused'), operationId),
        operationId,
      ),
    ).toMatchObject({ status: 'committed', committedRevision: 1 });
    const witness = sequencer.readOperationWitness(operationId);
    expect(witness?.event).toMatchObject({
      kind: 'event',
      operationId,
      goal: { goalId: harness.goalId, revision: 1 },
    });

    const restarted = makeHarness({
      paths,
      goalId: harness.goalId,
      eventSequencer: new EventSequencer(paths),
    });
    expect(restarted.coordinator.getOutcome(harness.goalId, operationId)).toMatchObject({
      status: 'committed',
      deduplicated: true,
    });
    expect(restarted.coordinator.submit(mutation, actor).outcome).toMatchObject({
      status: 'committed',
      deduplicated: true,
    });
  });
});

describe('MutationCoordinator crash recovery and dedupe', () => {
  it('seals raw Goal and repository CAS behind coordinator authority and exposes creation-only bootstrap', async () => {
    const paths = makePaths();
    const goalId = 'bootstrap-only-goal';
    bootstrapGoalRecord(paths, initialGoal(goalId));
    expect(() => bootstrapGoalRecord(paths, initialGoal(goalId))).toThrow(/already exists/);
    const repository = repositoryFixture(goalId);
    bootstrapRepositoryRecord(paths, repository);
    expect(() => bootstrapRepositoryRecord(paths, repository)).toThrow(/already exists/);
    expect(() =>
      bootstrapRepositoryRecord(paths, {
        ...repository,
        bindings: [
          ...repository.bindings,
          {
            ...repository.bindings[0]!,
            taskId: 'bootstrap-second-task',
          },
        ],
      }),
    ).toThrow(/exactly one binding/);
    expect(() => writeRepositoryRecord(paths, repository)).toThrow(
      /direct repository publication is disabled/,
    );
    const goalsModule = (await import('../src/state/goals.js')) as Record<string, unknown>;
    expect(goalsModule).not.toHaveProperty('writeGoalRecord');
  });
  it('rejects child publication under an unrelated operation before prepare', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const worktreeId = `wrong-operation-${operationId}`;
    const content = worktreeContent(harness.goalId, worktreeId, 'wrong-operation');
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );

    expect(() =>
      harness.coordinator.drainGoal(harness.goalId, {
        plannerFor: () => (goal) => ({
          goal: {
            ...goal,
            revision: 1,
            status: 'paused',
            updatedAt: new Date(START + 2_000).toISOString(),
          },
          childWrites: [
            worktreeChildWrite(harness.paths, harness.goalId, worktreeId, content, null),
          ],
          result: { ok: true },
        }),
      }),
    ).toThrow(/pause cannot publish worktree children/);
    expect(fs.existsSync(resolveWorktreePath(harness.paths, worktreeId))).toBe(false);
  });
  it.each(['omitted', 'no-op'] as const)(
    'rejects alternate worktree planners with an %s repository child but no exact post-plan tuple',
    (repositoryMode) => {
      const harness = makeHarness();
      const operationId = randomUUID();
      const worktreeId = `unbound-${operationId}`;
      const unbound = JSON.parse(worktreeContent(harness.goalId, worktreeId, 'unbound')) as {
        ownership: { repositoryId: string };
      } & Record<string, unknown>;
      unbound.ownership.repositoryId = 'missing-repository';
      const content = `${JSON.stringify(unbound, null, 2)}\n`;
      const repository = readRepositoryRecord(harness.paths, TEST_REPOSITORY_ID)!;
      const repositoryContent = `${JSON.stringify(repository, null, 2)}\n`;
      const repositoryPath = resolveRepositoryPath(harness.paths, TEST_REPOSITORY_ID);
      const repositoryChild: AtomicChildWrite = {
        goalId: harness.goalId,
        target: {
          store: 'repository',
          relativePath: path.basename(repositoryPath),
        },
        expected: { state: 'present', sha256: sha256(repositoryContent) },
        content: repositoryContent,
      };
      harness.coordinator.submit(
        request(harness.goalId, operationId, 'prepare_worktree', 0),
        harness.issue('administrator', 'prepare_worktree', operationId),
      );
      expect(() =>
        harness.coordinator.drainGoal(harness.goalId, {
          plannerFor: () => (goal) => ({
            goal: {
              ...goal,
              revision: 1,
              updatedAt: new Date(START + 2_000).toISOString(),
            },
            childWrites: [
              ...(repositoryMode === 'no-op' ? [repositoryChild] : []),
              worktreeChildWrite(harness.paths, harness.goalId, worktreeId, content, null),
            ],
            result: { alternatePlanner: true },
          }),
        }),
      ).toThrow(/exact post-plan repository Goal\/Task\/base binding/);
    },
  );

  it.each([
    ['cleaned', 'commit', 'child_writes', 'direct'],
    ['cleanup_blocked', 'commit', 'child_writes', 'direct'],
    ['cleanup_blocked', 'abort_stale', 'child_writes', 'direct'],
    ['cleaned', 'commit', 'goal_commit', 'direct'],
    ['cleanup_blocked', 'abort_stale', 'goal_commit', 'direct'],
    ['cleanup_blocked', 'abort_stale', 'goal_commit', 'rejection_restart'],
  ] as const)(
    'terminalizes only the exact current-Coordinator cleanup claim as %s through complete_cleanup (%s after %s, %s)',
    (terminalLifecycle, recoveryMode, completionCrashPoint, rejectionRecoveryMode) => {
      let crashingCompletionOperationId: string | null = null;
      let completionCrashArmed = true;
      const harness = makeHarness({
        crash: (point, operationId) => {
          if (
            completionCrashArmed &&
            point === completionCrashPoint &&
            operationId === crashingCompletionOperationId
          ) {
            completionCrashArmed = false;
            throw new Error('cleanup completion crash');
          }
        },
      });
      const worktreeId = `cleanup-${randomUUID()}`;
      const retainedRef = `refs/zigrix/tasks/${TEST_TASK_ID}`;
      const gitWorktreeId = `worktrees/${worktreeId}`;
      const effectIdentity = {
        gitTopLevel: { realPath: TEST_GIT_TOP_LEVEL, dev: '1', ino: '2' },
        gitCommonDir: { realPath: TEST_GIT_COMMON_DIR, dev: '1', ino: '3' },
        repositoryAnchor: {
          dev: TEST_REPOSITORY_ANCHOR_DEV,
          ino: TEST_REPOSITORY_ANCHOR_INO,
        },
        worktree: { realPath: path.join('/tmp', worktreeId), dev: '1', ino: '4' },
        gitAdmin: {
          realPath: path.join(TEST_GIT_COMMON_DIR, gitWorktreeId),
          dev: '1',
          ino: '5',
        },
        gitWorktreeId,
      };
      const readyValue = JSON.parse(worktreeContent(harness.goalId, worktreeId, 'ready')) as Record<
        string,
        unknown
      >;
      readyValue.lifecycle = 'ready';
      readyValue.registeredWithGit = true;
      readyValue.durableRef = retainedRef;
      readyValue.gitWorktreeId = gitWorktreeId;
      const ready = validateWorktreeRecord(readyValue);
      const readyContent = `${JSON.stringify(ready, null, 2)}\n`;
      const setupOperationId = randomUUID();
      harness.coordinator.submit(
        request(harness.goalId, setupOperationId, 'prepare_worktree', 0),
        harness.issue('administrator', 'prepare_worktree', setupOperationId),
      );
      expect(
        outcomeFor(
          harness.coordinator.drainGoal(harness.goalId, {
            plannerFor: () => (goal) => ({
              goal: {
                ...goal,
                revision: 1,
                updatedAt: new Date(START + 1_000).toISOString(),
              },
              childWrites: [
                worktreeChildWrite(harness.paths, harness.goalId, worktreeId, readyContent, null),
              ],
              result: { ready: true },
            }),
          }),
          setupOperationId,
        ).status,
      ).toBe('committed');

      const qaRepository = fs.mkdtempSync(path.join(harness.paths.baseDir, 'cleanup-qa-'));
      childProcess.execFileSync('git', ['init', '-q'], { cwd: qaRepository });
      prepareCleanupCompletion({ paths: harness.paths, coordinator: harness.coordinator,
        capabilityProvider: { issue: (input) => harness.issue('coordinator', input.allowedOperation, input.operationId) },
        goalId: harness.goalId, taskId: TEST_TASK_ID, worktreePath: qaRepository,
        now: new Date(START + 1_000).toISOString() }).approve();
      const approvedRevision = readGoalRecord(harness.paths, harness.goalId)!.revision;
      expect(readGoalRecord(harness.paths, harness.goalId)!.approvals).toHaveLength(1);
      const cleanupOperationId = randomUUID();
      const requestFingerprint = sha256(
        JSON.stringify({
          domain: 'zigrix.worktree-cleanup-request.v1',
          expectedCanonicalHash: sha256(readyContent),
          operationId: cleanupOperationId,
          retainedRef: null,
          worktreeId,
        }),
      );
      const claimHash = sha256(
        JSON.stringify({
          domain: 'zigrix.worktree-cleanup-claim.v1',
          operationId: cleanupOperationId,
          worktreeId,
          expectedCanonicalHash: sha256(readyContent),
          requestFingerprint,
          attemptGeneration: 1,
          effectGeneration: 1,
          retainedRef,
          retainedTarget: ready.headSha,
          observedHead: ready.headSha,
          effectIdentity,
        }),
      );
      let pendingContent = '';
      harness.coordinator.submit(
        request(harness.goalId, cleanupOperationId, 'authorize_cleanup', approvedRevision, {
          kind: 'worktree_cleanup_pending',
          expectedCanonicalHash: sha256(readyContent),
          worktreeId,
          requestFingerprint,
        }),
        harness.issue('coordinator', 'authorize_cleanup', cleanupOperationId),
      );
      expect(
        outcomeFor(
          harness.coordinator.drainGoal(
            harness.goalId,
            (goal, intent, actor) => {
              const authorization = mutationOperationReference(intent, actor);
              const pending = validateWorktreeRecord({
                ...ready,
                lifecycle: 'cleanup_pending',
                cleanupAuthorizedBy: authorization,
                cleanupAttempts: [
                  {
                    attemptGeneration: 1,
                    effectGeneration: 1,
                    authorization,
                    expectedCanonicalHash: sha256(readyContent),
                    requestFingerprint,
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
                updatedAt: new Date(START + 2_000).toISOString(),
              });
              pendingContent = `${JSON.stringify(pending, null, 2)}\n`;
              return {
                goal: {
                  ...goal,
                  revision: approvedRevision + 1,
                  updatedAt: new Date(START + 2_000).toISOString(),
                },
                childWrites: [
                  worktreeChildWrite(
                    harness.paths,
                    harness.goalId,
                    worktreeId,
                    pendingContent,
                    readyContent,
                  ),
                ],
                result: { pending: true },
              };
            },
            cleanupOperationId,
          ),
          cleanupOperationId,
        ),
      ).toMatchObject({ status: 'committed', committedRevision: approvedRevision + 1 });

      const claimOperationId = randomUUID();
      const retainedTarget = ready.headSha;
      let claimedContent = '';
      harness.coordinator.submit(
        request(harness.goalId, claimOperationId, 'authorize_cleanup', approvedRevision + 1, {
          kind: 'worktree_cleanup_effect_claim',
          logicalOperationId: cleanupOperationId,
          expectedCanonicalHash: sha256(pendingContent),
          attemptGeneration: 1,
          effectGeneration: 1,
          requestFingerprint,
          claimHash,
          retainedRef,
          retainedTarget,
          observedHead: ready.headSha,
          gitWorktreeId,
          effectIdentity,
        }),
        harness.issue('coordinator', 'authorize_cleanup', claimOperationId),
      );
      expect(
        outcomeFor(
          harness.coordinator.drainGoal(
            harness.goalId,
            (goal) => {
              const pending = readWorktreeRecord(harness.paths, worktreeId)!;
              const attempts = [...pending.cleanupAttempts!];
              attempts[0] = {
                ...attempts[0]!,
                claimHash,
                retainedRef,
                retainedTarget,
                observedHead: ready.headSha,
                gitWorktreeId,
                effectIdentity,
                status: 'effect_claimed',
              };
              const claimed = validateWorktreeRecord({
                ...pending,
                cleanupAttempts: attempts,
              });
              claimedContent = `${JSON.stringify(claimed, null, 2)}\n`;
              return {
                goal: {
                  ...goal,
                  revision: approvedRevision + 2,
                  updatedAt: new Date(START + 3_000).toISOString(),
                },
                childWrites: [
                  worktreeChildWrite(
                    harness.paths,
                    harness.goalId,
                    worktreeId,
                    claimedContent,
                    pendingContent,
                  ),
                ],
                result: { claimed: true },
              };
            },
            claimOperationId,
          ),
          claimOperationId,
        ),
      ).toMatchObject({ status: 'committed', committedRevision: approvedRevision + 2 });
      expect(() =>
        assertNoActiveCleanupEffectClaim(harness.paths, harness.goalId, {
          principalId: 'coordinator-1',
          bindingGeneration: 1,
        }),
      ).toThrow(/cleanup effect claim/i);

      const claimed = readWorktreeRecord(harness.paths, worktreeId)!;
      const terminalAttempts = [...claimed.cleanupAttempts!];
      const terminalBlock =
        terminalLifecycle === 'cleanup_blocked'
          ? {
              code: 'git_remove_failed' as const,
              detail: 'post-effect cleanup publication blocked',
              blockedAt: new Date(START + 5_000).toISOString(),
            }
          : null;
      const physicalReceipt = {
        schemaVersion: 1 as const,
        kind: 'worktree_cleanup_effect_receipt' as const,
        requestFingerprint,
        claimHash,
        effectGeneration: 1,
        outcome: terminalLifecycle === 'cleaned' ? ('cleaned' as const) : ('blocked' as const),
        observedHead: ready.headSha,
        retainedRef,
        retainedTarget,
        identity: effectIdentity,
        worktreeAbsent: terminalLifecycle === 'cleaned',
        gitRegistrationAbsent: true,
      };
      terminalAttempts[0] = {
        ...terminalAttempts[0]!,
        effectReceipt: physicalReceipt,
        status: terminalLifecycle === 'cleaned' ? 'cleaned' : 'blocked',
        block: terminalBlock,
      };
      const cleaned = validateWorktreeRecord({
        ...claimed,
        lifecycle: terminalLifecycle,
        registeredWithGit: false,
        cleanupBlock: terminalBlock,
        cleanupAttempts: terminalAttempts,
        updatedAt: new Date(START + 5_000).toISOString(),
      });
      const cleanedContent = `${JSON.stringify(cleaned, null, 2)}\n`;
      const completionOperationId = randomUUID();
      const completionRequest = request(
        harness.goalId,
        completionOperationId,
        'complete_cleanup',
        approvedRevision + 2,
        {
          kind: 'worktree_cleanup_completed',
          logicalOperationId: cleanupOperationId,
          expectedCanonicalHash: sha256(claimedContent),
          attemptGeneration: 1,
          effectGeneration: 1,
          requestFingerprint,
          claimHash,
          physicalReceipt,
          physicalReceiptSha256: jsonHash(physicalReceipt),
          observedContent: cleanedContent,
          observedSha256: sha256(cleanedContent),
        },
      );
      const completionActor = harness.issue(
        'coordinator',
        'complete_cleanup',
        completionOperationId,
      );
      expect(() => harness.coordinator.submit(completionRequest, completionActor)).toThrow(
        /sealed behind the Worktree cleanup authority/,
      );
      harness.coordinator.submitVerifiedCleanup(
        harness.cleanupAuthorityToken,
        completionRequest,
        completionActor,
      );
      const competingAdministratorOperationId = randomUUID();
      harness.coordinator.submit(
        request(harness.goalId, competingAdministratorOperationId, 'pause', approvedRevision + 2),
        harness.issue('administrator', 'pause', competingAdministratorOperationId),
      );
      crashingCompletionOperationId = completionOperationId;
      expect(() =>
        harness.coordinator.drainVerifiedCleanup(
          harness.cleanupAuthorityToken,
          harness.goalId,
          (goal) => {
            const reentrantCleanupOperationId = randomUUID();
            expect(() =>
              harness.coordinator.submit(
                request(harness.goalId, reentrantCleanupOperationId, 'complete_cleanup', approvedRevision + 2),
                harness.issue('coordinator', 'complete_cleanup', reentrantCleanupOperationId),
              ),
            ).toThrow(/sealed behind the Worktree cleanup authority/);
            return {
              goal: {
                ...goal,
                revision: approvedRevision + 3,
                updatedAt: new Date(START + 5_000).toISOString(),
              },
              childWrites: [
                worktreeChildWrite(
                  harness.paths,
                  harness.goalId,
                  worktreeId,
                  cleanedContent,
                  claimedContent,
                ),
              ],
              result: { cleaned: true },
            };
          },
          completionOperationId,
        ),
      ).toThrow('cleanup completion crash');
      let rejectionCrashArmed = rejectionRecoveryMode === 'rejection_restart';
      const restarted = new MutationCoordinator({
        paths: harness.paths,
        actorAuthority: harness.authority,
        sequencingMode: 'canonical',
        eventSequencer: harness.eventSequencer,
        now: () => new Date(START + 6_000),
        lockLeaseMs: 1_000,
        cleanupAuthorityToken: harness.cleanupAuthorityToken,
        onCrashPoint: (point, operationId) => {
          if (
            rejectionCrashArmed &&
            point === 'terminal_rejection_published' &&
            operationId === completionOperationId
          ) {
            rejectionCrashArmed = false;
            throw new Error('cleanup rejection publication crash');
          }
        },
      });
      restarted.recoverGoal(harness.goalId);
      expect(restarted.getOutcome(harness.goalId, completionOperationId)).toBeNull();
      const competingOperationId = randomUUID();
      expect(() =>
        restarted.submit(
          request(harness.goalId, competingOperationId, 'record_terminal_result', approvedRevision + 2),
          harness.issue('coordinator', 'record_terminal_result', competingOperationId),
        ),
      ).toThrow(/requires verified physical recovery before new ingress/);
      expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(
        approvedRevision + (completionCrashPoint === 'goal_commit' ? 3 : 2),
      );
      expect(readWorktreeRecord(harness.paths, worktreeId)?.cleanupAttempts?.at(-1)?.status).toBe(
        terminalLifecycle === 'cleaned' ? 'cleaned' : 'blocked',
      );
      if (recoveryMode === 'abort_stale') {
        const recoverStale = (coordinator: MutationCoordinator) =>
          coordinator.recoverGoalWithPostcondition(
            harness.cleanupAuthorityToken,
            harness.goalId,
            () => false,
          );
        let recovered = restarted;
        if (rejectionRecoveryMode === 'rejection_restart') {
          expect(() => recoverStale(restarted)).toThrow('cleanup rejection publication crash');
          recovered = new MutationCoordinator({
            paths: harness.paths,
            actorAuthority: harness.authority,
            sequencingMode: 'canonical',
            eventSequencer: harness.eventSequencer,
            now: () => new Date(START + 6_500),
            lockLeaseMs: 1_000,
            cleanupAuthorityToken: harness.cleanupAuthorityToken,
          });
          recoverStale(recovered);
        } else {
          recoverStale(restarted);
        }
        expect(recovered.getOutcome(harness.goalId, completionOperationId)).toMatchObject({
          status: 'rejected',
          code: 'cleanup_postcondition_changed',
        });
        expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(approvedRevision + 2);
        expect(fs.readFileSync(resolveWorktreePath(harness.paths, worktreeId), 'utf8')).toBe(
          claimedContent,
        );
        const orphan = fs
          .readdirSync(harness.paths.quarantineDir)
          .find((name) => name.startsWith(`${encodeURIComponent(completionOperationId)}.`));
        expect(orphan).toBeDefined();
        expect(fs.readFileSync(path.join(harness.paths.quarantineDir, orphan!), 'utf8')).toBe(
          cleanedContent,
        );
        expect(
          outcomeFor(
            recovered.drainGoal(
              harness.goalId,
              (goal) => ({
                goal: {
                  ...goal,
                  revision: goal.revision + 1,
                  status: 'paused',
                  updatedAt: new Date(START + 7_000).toISOString(),
                },
                result: { resumedAfterChangedCleanupReceipt: true },
              }),
              competingAdministratorOperationId,
            ),
            competingAdministratorOperationId,
          ),
        ).toMatchObject({
          status: 'committed',
          committedRevision: approvedRevision + 3,
        });
        return;
      }
      restarted.recoverGoalWithPostcondition(
        harness.cleanupAuthorityToken,
        harness.goalId,
        (binding) => {
          expect(binding).toMatchObject({
            operationId: completionOperationId,
            payloadHash: jsonHash(completionRequest.payload),
            physicalReceiptSha256: jsonHash(physicalReceipt),
            observedSha256: sha256(cleanedContent),
            payload: completionRequest.payload,
          });
          return true;
        },
      );
      expect(restarted.getOutcome(harness.goalId, completionOperationId)).toMatchObject({
        status: 'committed',
        committedRevision: approvedRevision + 3,
      });
      expect(fs.readFileSync(resolveWorktreePath(harness.paths, worktreeId), 'utf8')).toBe(
        cleanedContent,
      );
    },
  );
  for (const crashPoint of [
    'prepared_journal',
    'child_writes',
    'goal_commit',
    'sequencer_commit',
    'committed_journal',
    'delivery',
    'replay',
  ] as const) {
    it(`converges after a crash at ${crashPoint}`, () => {
      let armed = true;
      const paths = makePaths();
      const sequencer = new EventSequencer(paths);
      sequencer.state();
      const harness = makeHarness({
        paths,
        crash: (point) => {
          if (armed && point === crashPoint) {
            armed = false;
            throw new Error(`crash:${point}`);
          }
        },
        eventSequencer: sequencer,
      });
      const operationId = randomUUID();
      const worktreeId = `crash-${operationId}`;
      const childPath = resolveWorktreePath(harness.paths, worktreeId);
      const childContent = worktreeContent(harness.goalId, worktreeId, 'durable');
      harness.coordinator.submit(
        request(harness.goalId, operationId, 'prepare_worktree', 0),
        harness.issue('administrator', 'prepare_worktree', operationId),
      );
      expect(() =>
        harness.coordinator.drainGoal(harness.goalId, {
          plannerFor: () => (goal) => ({
            goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
            childWrites: [
              worktreeChildWrite(harness.paths, harness.goalId, worktreeId, childContent, null),
            ],
            result: { ok: true },
          }),
        }),
      ).toThrow(`crash:${crashPoint}`);

      const recovered = makeHarness({
        paths: harness.paths,
        goalId: harness.goalId,
        eventSequencer: sequencer,
      });
      recovered.coordinator.recoverGoal(harness.goalId);
      expect(readGoalRecord(harness.paths, harness.goalId)).toMatchObject({
        revision: 1,
        status: 'open',
      });
      expect(fs.readFileSync(childPath, 'utf8')).toBe(childContent);
      expect(recovered.coordinator.getOutcome(harness.goalId, operationId)).toMatchObject({
        status: 'committed',
        committedRevision: 1,
      });
      const receipt = recovered.coordinator.getCommittedReceipt(harness.goalId, operationId);
      expect(receipt).not.toBeNull();
      expect(
        sequencer.verifyDelivery(
          {
            operationId,
            goalId: harness.goalId,
            committedRevision: receipt!.committedRevision,
            journalHash: receipt!.deliveryProof.journalHash,
            requestHash: receipt!.requestHash,
            plannedGoalHash: receipt!.plannedGoalHash,
            authorityGeneration: receipt!.authorityGeneration,
            eventHash: receipt!.sequencerCommitProof.eventHash,
          },
          receipt!.deliveryProof,
        ),
      ).toBe(true);
    });
  }

  it('does not reuse a crash-reserved ingress sequence and materializes a tombstone', () => {
    let armed = true;
    const harness = makeHarness({
      crash: (point) => {
        if (armed && point === 'ingress_reserved') {
          armed = false;
          throw new Error('reservation crash');
        }
      },
    });
    const lostId = randomUUID();
    expect(() =>
      harness.coordinator.submit(
        request(harness.goalId, lostId, 'pause', 0),
        harness.issue('administrator', 'pause', lostId),
      ),
    ).toThrow('reservation crash');

    const nextId = randomUUID();
    const submission = harness.coordinator.submit(
      request(harness.goalId, nextId, 'pause', 0),
      harness.issue('administrator', 'pause', nextId),
    );
    expect(submission.ingressSeq).toBe('2');
    expect(
      JSON.parse(fs.readFileSync(path.join(harness.paths.ingressInboxDir, '1.json'), 'utf8')),
    ).toMatchObject({
      kind: 'ingress_tombstone',
      ingressSeq: '1',
      reason: 'crash_reserved',
    });
  });
  it('recovers an intent durably written before submit returned', () => {
    let armed = true;
    const harness = makeHarness({
      crash: (point) => {
        if (armed && point === 'ingress_written') {
          armed = false;
          throw new Error('written ingress crash');
        }
      },
    });
    const operationId = randomUUID();
    const actor = harness.issue('administrator', 'pause', operationId);
    expect(() =>
      harness.coordinator.submit(request(harness.goalId, operationId, 'pause', 0), actor),
    ).toThrow('written ingress crash');

    expect(
      outcomeFor(
        harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
        operationId,
      ),
    ).toMatchObject({
      status: 'committed',
      ingressSeq: '1',
    });
    expect(
      harness.coordinator.submit(request(harness.goalId, operationId, 'pause', 0), actor),
    ).toMatchObject({
      ingressSeq: '1',
      deduplicated: true,
    });
  });

  it('retries unchanged work after a crash immediately after the durable batch cutoff', () => {
    let armed = true;
    const harness = makeHarness({
      crash: (point) => {
        if (armed && point === 'batch_cutoff_captured') {
          armed = false;
          throw new Error('cutoff crash');
        }
      },
    });
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    expect(() =>
      harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
    ).toThrow('cutoff crash');
    expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(0);
    expect(
      outcomeFor(
        harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
        operationId,
      ).status,
    ).toBe('committed');
  });

  it('recovers an expired dead-owner Goal lock only after prepared journal safety is established', () => {
    let armed = true;
    const harness = makeHarness({
      crash: (point) => {
        if (armed && point === 'prepared_journal') {
          armed = false;
          throw new Error('prepared crash');
        }
      },
    });
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    expect(() =>
      harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
    ).toThrow('prepared crash');

    fs.mkdirSync(harness.paths.goalLocksDir, { recursive: true });
    fs.writeFileSync(
      resolveGoalLockPath(harness.paths, harness.goalId),
      `${JSON.stringify({
        schemaVersion: 1,
        kind: 'fenced_file_lock_owner',
        pid: 999_999_999,
        token: 'dead0000000000000000000000000000',
        acquiredAt: '2000-01-01T00:00:00.000Z',
        leaseExpiresAt: '2000-01-01T00:00:01.000Z',
      })}\n`,
    );
    const recoveringProcess = makeHarness({ paths: harness.paths, goalId: harness.goalId });
    recoveringProcess.coordinator.recoverGoal(harness.goalId);
    expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(1);
    expect(fs.existsSync(resolveGoalLockPath(harness.paths, harness.goalId))).toBe(false);
  });

  it('does not consume a live ingress authority temporary during stale Goal safety', async () => {
    const paths = makePaths();
    const stale = makeHarness({ paths, goalId: 'stale-safety-goal' });
    const submitting = makeHarness({ paths, goalId: 'live-ingress-goal' });
    const staleLock = resolveGoalLockPath(paths, stale.goalId);
    fs.writeFileSync(
      staleLock,
      `${JSON.stringify({
        schemaVersion: 1,
        kind: 'fenced_file_lock_owner',
        pid: 999_999_999,
        token: 'dead0000000000000000000000000001',
        acquiredAt: '2000-01-01T00:00:00.000Z',
        leaseExpiresAt: '2000-01-01T00:00:01.000Z',
      })}\n`,
      'utf8',
    );

    const operationId = randomUUID();
    const barrier = spawnIngressAuthorityBarrier(paths, submitting.goalId, operationId);
    await barrier.ready;
    const authorityDirectories = [
      path.join(paths.ingressDir, 'state-authority'),
      path.join(paths.baseDir, 'ingress-state-anchor'),
    ];
    const retained = authorityDirectories.flatMap((directory) =>
      fs
        .readdirSync(directory)
        .filter((name) => name.endsWith('.tmp'))
        .map((name) => ({
          filePath: path.join(directory, name),
          content: fs.readFileSync(path.join(directory, name), 'utf8'),
        })),
    );
    expect(retained).toHaveLength(1);

    expect(errorCode(() => stale.coordinator.recoverGoal(stale.goalId))).toBe('ingress_corrupt');
    expect(
      retained.map(({ filePath, content }) => ({
        exists: fs.existsSync(filePath),
        content: fs.readFileSync(filePath, 'utf8'),
      })),
    ).toEqual(retained.map(({ content }) => ({ exists: true, content })));

    barrier.release();
    const completed = await barrier.done;
    expect(completed).toMatchObject({ code: 0, stderr: '' });
    const converged = makeHarness({ paths, goalId: submitting.goalId });
    expect(
      outcomeFor(
        converged.coordinator.drainGoal(submitting.goalId, { plannerFor: () => planner() }),
        operationId,
      ).status,
    ).toBe('committed');
    expect(
      authorityDirectories.flatMap((directory) =>
        fs.readdirSync(directory).filter((name) => name.endsWith('.tmp')),
      ),
    ).toEqual([]);
    expect(() => stale.coordinator.recoverGoal(stale.goalId)).not.toThrow();
  });

  it('refuses to steal an unexpired lock even when its pid is absent', () => {
    const harness = makeHarness();
    fs.writeFileSync(
      resolveGoalLockPath(harness.paths, harness.goalId),
      `${JSON.stringify({
        schemaVersion: 1,
        kind: 'fenced_file_lock_owner',
        pid: 999_999_999,
        token: 'beef0000000000000000000000000000',
        acquiredAt: new Date(START).toISOString(),
        leaseExpiresAt: new Date(START + 60_000).toISOString(),
      })}\n`,
    );
    const operationId = randomUUID();
    expect(
      errorCode(() =>
        harness.coordinator.submit(
          request(harness.goalId, operationId, 'pause', 0),
          harness.issue('administrator', 'pause', operationId),
        ),
      ),
    ).toBe('goal_lock_busy');
  });

  it('deduplicates an exact operation result and rejects operationId reuse with another payload', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const actor = harness.issue('administrator', 'pause', operationId);
    const mutation = request(harness.goalId, operationId, 'pause', 0, { reason: 'maintenance' });
    const first = harness.coordinator.submit(mutation, actor);
    harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() });
    const duplicate = harness.coordinator.submit(mutation, actor);
    expect(duplicate).toMatchObject({ ingressSeq: first.ingressSeq, deduplicated: true });
    expect(duplicate.outcome).toMatchObject({
      status: 'committed',
      committedRevision: 1,
      deduplicated: true,
    });
    expect(
      errorCode(() =>
        harness.coordinator.submit(
          request(harness.goalId, operationId, 'pause', 0, { reason: 'different' }),
          actor,
        ),
      ),
    ).toBe('operation_id_conflict');
  });

  it('rejects conflicting planner authority and evicts it after a terminal mutation', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const firstPlanner = planner();
    const conflictingPlanner = planner('open');
    expect(() =>
      harness.coordinator.registerMutationPlanner(
        {
          goalId: harness.goalId,
          operationId,
          requestHash: '0'.repeat(64),
        },
        firstPlanner,
      ),
    ).toThrowError(MutationCoordinatorError);

    const submission = harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    harness.coordinator.registerMutationPlanner(submission, firstPlanner);
    expect(() =>
      harness.coordinator.registerMutationPlanner(submission, conflictingPlanner),
    ).toThrowError(MutationCoordinatorError);
    harness.coordinator.drainGoal(harness.goalId, undefined, operationId);
    expect(() =>
      harness.coordinator.registerMutationPlanner(submission, conflictingPlanner),
    ).not.toThrow();
  });

  it('fails closed instead of applying a bulk planner to an ambiguous operation', () => {
    const harness = makeHarness();
    const firstOperationId = randomUUID();
    const secondOperationId = randomUUID();
    const firstSubmission = harness.coordinator.submit(
      request(harness.goalId, firstOperationId, 'pause', 0, { status: 'paused' }),
      harness.issue('administrator', 'pause', firstOperationId),
    );
    const secondSubmission = harness.coordinator.submit(
      request(harness.goalId, secondOperationId, 'resume', 0, { status: 'open' }),
      harness.issue('administrator', 'resume', secondOperationId),
    );
    const ambiguousPlanner = vi.fn(planner('paused'));

    expect(errorCode(() => harness.coordinator.drainGoal(harness.goalId, ambiguousPlanner))).toBe(
      'invalid_operation',
    );
    expect(ambiguousPlanner).not.toHaveBeenCalled();
    expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(0);

    harness.coordinator.registerMutationPlanner(firstSubmission, planner('paused'));
    harness.coordinator.registerMutationPlanner(secondSubmission, planner('open'));
    const outcomes = harness.coordinator.drainGoal(harness.goalId);
    expect(outcomeFor(outcomes, firstOperationId)).toMatchObject({
      status: 'committed',
      committedRevision: 1,
    });
    expect(readGoalRecord(harness.paths, harness.goalId)?.status).toBe('paused');
  });
  it('does not apply a future-revision operation planner to the sole current candidate', () => {
    const harness = makeHarness();
    const futureOperationId = randomUUID();
    const currentOperationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, futureOperationId, 'resume', 1),
      harness.issue('administrator', 'resume', futureOperationId),
    );
    harness.coordinator.submit(
      request(harness.goalId, currentOperationId, 'pause', 0),
      harness.issue('administrator', 'pause', currentOperationId),
    );
    const futurePlanner = vi.fn(planner('open'));

    expect(harness.coordinator.drainGoal(harness.goalId, futurePlanner, futureOperationId)).toEqual(
      [],
    );
    expect(futurePlanner).not.toHaveBeenCalled();
    expect(readGoalRecord(harness.paths, harness.goalId)).toMatchObject({
      revision: 0,
      status: 'open',
    });

    expect(
      outcomeFor(
        harness.coordinator.drainGoal(harness.goalId, planner('paused'), currentOperationId),
        currentOperationId,
      ),
    ).toMatchObject({
      status: 'committed',
      committedRevision: 1,
    });
  });
  it('retries an exact canonical abort after crashing behind the durable terminal journal', () => {
    const paths = makePaths();
    const sequencer = new DurableTestSequencer(new EventSequencer(paths));
    let crashOnce = true;
    const denied = () => {
      throw new MutationPolicyDenial('stale_evidence', 'evidence is stale');
    };
    const harness = makeHarness({
      paths,
      eventSequencer: sequencer,
      authorize: denied,
      crash: (point) => {
        if (point === 'terminal_rejection_published' && crashOnce) {
          crashOnce = false;
          throw new Error('crash after terminal rejection publication');
        }
      },
    });
    const operationId = randomUUID();
    const submission = harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );

    expect(() => harness.coordinator.drainGoal(harness.goalId, planner(), operationId)).toThrow(
      'crash after terminal rejection publication',
    );
    expect(sequencer.aborted).toEqual([]);

    const restarted = makeHarness({
      paths,
      goalId: harness.goalId,
      eventSequencer: sequencer,
      authorize: denied,
    });
    restarted.coordinator.recoverGoal(harness.goalId);
    expect(sequencer.aborted).toContainEqual({
      goalId: harness.goalId,
      operationId,
      requestHash: submission.requestHash,
    });
    expect(restarted.coordinator.getOutcome(harness.goalId, operationId)).toMatchObject({
      status: 'rejected',
      code: 'stale_evidence',
    });
  });
  it('keeps canonical abort reserved when rejected journal bytes are invalid UTF-8', () => {
    const paths = makePaths();
    const sequencer = new DurableTestSequencer(new EventSequencer(paths));
    const denialCode = 'stale_\uFFFD_evidence';
    let crashOnce = true;
    const denied = () => {
      throw new MutationPolicyDenial(denialCode, 'evidence is stale');
    };
    const harness = makeHarness({
      paths,
      eventSequencer: sequencer,
      authorize: denied,
      crash: (point) => {
        if (point === 'terminal_rejection_published' && crashOnce) {
          crashOnce = false;
          throw new Error('crash after terminal rejection publication');
        }
      },
    });
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    expect(() => harness.coordinator.drainGoal(harness.goalId, planner(), operationId)).toThrow(
      'crash after terminal rejection publication',
    );

    const reservedProof: MutationSequencerCommitProof = {
      operationId,
      eventHash: 'a'.repeat(64),
      durableSequence: '1',
      authorityGeneration: 1,
    };
    sequencer.commits.set(operationId, reservedProof);
    const journalPath = resolveGoalJournalPath(paths, harness.goalId, operationId);
    const canonical = fs.readFileSync(journalPath);
    const replacement = Buffer.from('\uFFFD', 'utf8');
    const replacementOffset = canonical.indexOf(replacement);
    expect(replacementOffset).toBeGreaterThanOrEqual(0);
    fs.writeFileSync(
      journalPath,
      Buffer.concat([
        canonical.subarray(0, replacementOffset),
        Buffer.from([0xff]),
        canonical.subarray(replacementOffset + replacement.length),
      ]),
    );

    expect(
      errorCode(() => {
        const restarted = makeHarness({
          paths,
          goalId: harness.goalId,
          eventSequencer: sequencer,
          authorize: denied,
        });
        restarted.coordinator.recoverGoal(harness.goalId);
      }),
    ).toBe('journal_corrupt');
    expect(sequencer.aborted).toEqual([]);
    expect(sequencer.commits.get(operationId)).toEqual(reservedProof);
  });

  it('holds event sequencing around child and Goal pointer commit, then replays after committed journal', () => {
    const observed: string[] = [];
    let paths: ZigrixPaths;
    class ObservingSequencer extends DurableTestSequencer {
      override commit(
        event: MutationEvent,
        commitCanonical: () => void,
      ): MutationSequencerCommitProof {
        observed.push(
          `reserved:${event.operationId}:${readGoalRecord(paths, event.goalId)?.revision}`,
        );
        const proof = super.commit(event, commitCanonical);
        observed.push(`canonical:${readGoalRecord(paths, event.goalId)?.revision}`);
        return proof;
      }

      override deliver(delivery: MutationDelivery): MutationDeliveryProof {
        observed.push(`replay:${delivery.operationId}:${delivery.committedRevision}`);
        return super.deliver(delivery);
      }
    }
    paths = makePaths();
    const eventSequencer = new ObservingSequencer(new EventSequencer(paths));
    const harness = makeHarness({ paths, eventSequencer });
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() });
    expect(observed).toEqual([
      `reserved:${operationId}:0`,
      'canonical:1',
      `replay:${operationId}:1`,
    ]);
  });

  it('retries the exact ingress operation after nonce consumption but before journal preparation', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    expect(() =>
      harness.coordinator.drainGoal(harness.goalId, {
        plannerFor: () => () => {
          throw new Error('planner crashed after actor verification');
        },
      }),
    ).toThrow('planner crashed after actor verification');
    expect(fs.existsSync(resolveGoalJournalPath(harness.paths, harness.goalId, operationId))).toBe(
      false,
    );

    const restarted = makeHarness({ paths: harness.paths, goalId: harness.goalId });
    expect(
      outcomeFor(
        restarted.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
        operationId,
      ),
    ).toMatchObject({
      status: 'committed',
      committedRevision: 1,
    });
  });

  it('propagates live actor-ledger lock contention without terminalizing the ingress intent', async () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    const ledgerPath = path.join(harness.paths.ingressDir, 'actor-nonces.json');
    const holder = spawnLiveLockHolder(`${ledgerPath}.lock`);
    await holder.ready;
    expect(() =>
      harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
    ).toThrow(/live or unexpired owner/);
    expect(fs.existsSync(resolveGoalJournalPath(harness.paths, harness.goalId, operationId))).toBe(
      false,
    );
    holder.release();
    expect(await holder.done).toBe(0);
    expect(
      outcomeFor(
        harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
        operationId,
      ).status,
    ).toBe('committed');
  }, 60_000);

  it('does not commit when a canonical sequencer omits the canonical callback or commit proof', () => {
    class SkippingSequencer extends DurableTestSequencer {
      override commit(event: MutationEvent): MutationSequencerCommitProof {
        const proof = {
          operationId: event.operationId,
          eventHash: jsonHash(event),
          durableSequence: '1',
          authorityGeneration: event.authorityGeneration,
        };
        this.commits.set(event.operationId, proof);
        return proof;
      }
    }
    const paths = makePaths();
    const sequencer = new SkippingSequencer(new EventSequencer(paths));
    const harness = makeHarness({ paths, eventSequencer: sequencer });
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    expect(() =>
      harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
    ).toThrow(/durable commit proof|postcondition|unproven/i);
    expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(0);
    expect(
      JSON.parse(
        fs.readFileSync(resolveGoalJournalPath(harness.paths, harness.goalId, operationId), 'utf8'),
      ),
    ).toMatchObject({ state: 'prepared' });

    class MissingCommitProof extends DurableTestSequencer {
      override commit(
        event: MutationEvent,
        commitCanonical: () => void,
      ): MutationSequencerCommitProof {
        commitCanonical();
        return {
          operationId: event.operationId,
          eventHash: jsonHash(event),
          durableSequence: '0',
          authorityGeneration: event.authorityGeneration,
        };
      }
    }
    const missingProofPaths = makePaths();
    const missingProof = makeHarness({
      paths: missingProofPaths,
      eventSequencer: new MissingCommitProof(new EventSequencer(missingProofPaths)),
    });
    const missingProofOperation = randomUUID();
    missingProof.coordinator.submit(
      request(missingProof.goalId, missingProofOperation, 'pause', 0),
      missingProof.issue('administrator', 'pause', missingProofOperation),
    );
    expect(() =>
      missingProof.coordinator.drainGoal(missingProof.goalId, { plannerFor: () => planner() }),
    ).toThrow(/commit proof/i);
    expect(
      JSON.parse(
        fs.readFileSync(
          resolveGoalJournalPath(missingProof.paths, missingProof.goalId, missingProofOperation),
          'utf8',
        ),
      ),
    ).toMatchObject({ state: 'prepared' });
  });

  it('preserves a committed journal as undelivered when durable delivery proof is missing', () => {
    class MissingDeliveryProof extends DurableTestSequencer {
      override deliver(delivery: MutationDelivery): MutationDeliveryProof {
        return {
          operationId: delivery.operationId,
          journalHash: delivery.journalHash,
          requestHash: delivery.requestHash,
          eventHash: delivery.eventHash,
          durableDeliveryId: '',
          authorityGeneration: delivery.authorityGeneration,
        };
      }
    }
    const paths = makePaths();
    const harness = makeHarness({
      paths,
      eventSequencer: new MissingDeliveryProof(new EventSequencer(paths)),
    });
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    expect(() =>
      harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
    ).toThrow(/delivery proof/i);
    expect(
      JSON.parse(
        fs.readFileSync(resolveGoalJournalPath(harness.paths, harness.goalId, operationId), 'utf8'),
      ),
    ).toMatchObject({ state: 'committed', deliveryProof: null, replayedAt: null });
  });

  it('ignores auxiliary lock owners and rejects hashed journal identity mismatches', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() });

    const journalPath = resolveGoalJournalPath(harness.paths, harness.goalId, operationId);
    const journalDirectory = path.dirname(journalPath);
    fs.writeFileSync(path.join(journalDirectory, 'recovery.lock'), '{}\n', 'utf8');
    fs.writeFileSync(
      path.join(journalDirectory, 'recovery.lock.owner.0123456789abcdef0123456789abcdef'),
      '{}\n',
      'utf8',
    );
    expect(harness.coordinator.getOutcome(harness.goalId, operationId)).toMatchObject({
      operationId,
      status: 'committed',
    });

    const mismatchedPath = resolveGoalJournalPath(harness.paths, harness.goalId, randomUUID());
    fs.writeFileSync(mismatchedPath, fs.readFileSync(journalPath, 'utf8'), 'utf8');
    expect(() => harness.coordinator.recoverGoal(harness.goalId)).toThrow(
      /identity.*canonical path/i,
    );
  });

  it('fails closed on missing ingress state, malformed inbox records, and malformed terminal journals', () => {
    const missing = makeHarness();
    fs.unlinkSync(missing.paths.ingressStateFile);
    expect(() => makeHarness({ paths: missing.paths, goalId: missing.goalId })).toThrow(
      /ingress.*missing|corrupt/i,
    );

    const malformedInbox = makeHarness();
    fs.writeFileSync(
      path.join(malformedInbox.paths.ingressInboxDir, '1.json'),
      '{"kind":"unknown"}\n',
      'utf8',
    );
    const inboxOperation = randomUUID();
    expect(() =>
      malformedInbox.coordinator.submit(
        request(malformedInbox.goalId, inboxOperation, 'pause', 0),
        malformedInbox.issue('administrator', 'pause', inboxOperation),
      ),
    ).toThrow(/ingress|unknown|corrupt/i);

    const malformedJournal = makeHarness();
    const journalOperation = randomUUID();
    const journalPath = resolveGoalJournalPath(
      malformedJournal.paths,
      malformedJournal.goalId,
      journalOperation,
    );
    fs.mkdirSync(path.dirname(journalPath), { recursive: true });
    fs.writeFileSync(
      journalPath,
      `${JSON.stringify({
        schemaVersion: 1,
        kind: 'goal_mutation_journal',
        state: 'committed',
        operationId: journalOperation,
        goalId: malformedJournal.goalId,
        ingressSeq: '1',
      })}\n`,
      'utf8',
    );
    expect(() =>
      malformedJournal.coordinator.getOutcome(malformedJournal.goalId, journalOperation),
    ).toThrow(/journal.*corrupt|missing/i);
  });

  it('reclaims a process-death lock after authority-first empty journal bootstrap', async () => {
    const harness = makeHarness();
    const lockPath = resolveGoalLockPath(harness.paths, harness.goalId);
    const indexPath = `${lockPath}.journals.json`;
    const authorityPath = journalAuthorityPath(harness.paths, harness.goalId);

    const crash = await spawnJournalTransitionCrash(
      harness.paths,
      harness.goalId,
      'journal_bootstrap_authority',
    );
    expect(crash).toMatchObject({ code: null, signal: 'SIGKILL' });
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(fs.existsSync(authorityPath)).toBe(true);
    expect(fs.existsSync(indexPath)).toBe(false);

    harness.setTime(START + 3_000);
    harness.coordinator.recoverGoal(harness.goalId);
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(JSON.parse(fs.readFileSync(indexPath, 'utf8'))).toMatchObject({
      schemaVersion: 3,
      entries: [],
    });
  }, 15_000);

  it.each([1, 2] as const)(
    'reclaims a process-death lock after authority-first schema-v%s journal migration',
    async (schemaVersion) => {
      const harness = makeHarness();
      const lockPath = resolveGoalLockPath(harness.paths, harness.goalId);
      const indexPath = `${lockPath}.journals.json`;
      const authorityPath = journalAuthorityPath(harness.paths, harness.goalId);
      const legacyIndex =
        schemaVersion === 1
          ? {
              schemaVersion,
              kind: 'goal_mutation_journal_index',
              goalId: harness.goalId,
              operationIds: [],
            }
          : {
              schemaVersion,
              kind: 'goal_mutation_journal_index',
              goalId: harness.goalId,
              entries: [],
            };
      fs.writeFileSync(indexPath, `${JSON.stringify(legacyIndex, null, 2)}\n`, 'utf8');

      const crash = await spawnJournalTransitionCrash(
        harness.paths,
        harness.goalId,
        'journal_migration_authority',
      );
      expect(crash).toMatchObject({ code: null, signal: 'SIGKILL' });
      expect(fs.existsSync(lockPath)).toBe(true);
      expect(JSON.parse(fs.readFileSync(authorityPath, 'utf8'))).toMatchObject({
        generation: 0,
        pendingGeneration: 1,
      });
      expect(JSON.parse(fs.readFileSync(indexPath, 'utf8'))).toMatchObject({ schemaVersion });

      harness.setTime(START + 3_000);
      harness.coordinator.recoverGoal(harness.goalId);
      expect(fs.existsSync(lockPath)).toBe(false);
      expect(JSON.parse(fs.readFileSync(indexPath, 'utf8'))).toMatchObject({ schemaVersion: 3 });
      expect(JSON.parse(fs.readFileSync(authorityPath, 'utf8'))).toMatchObject({
        generation: 1,
        pendingGeneration: null,
      });
    },
    15_000,
  );

  it('holds ingress fencing through journal bootstrap and reconciliation', () => {
    const paths = makePaths();
    const competing = makeHarness({ paths, goalId: 'goal-2' });
    const operationId = randomUUID();
    const actor = competing.issue('administrator', 'pause', operationId);
    let boundaryCode: string | null = null;
    const recovering = makeHarness({
      paths,
      goalId: 'goal-1',
      crash: (point) => {
        if (point === 'journal_bootstrap_authority') {
          boundaryCode = errorCode(() =>
            competing.coordinator.submit(request(competing.goalId, operationId, 'pause', 0), actor),
          );
        }
      },
    });

    recovering.coordinator.recoverGoal(recovering.goalId);
    expect(boundaryCode).toBe('ingress_lock_busy');
    expect(
      competing.coordinator.submit(request(competing.goalId, operationId, 'pause', 0), actor),
    ).toMatchObject({ deduplicated: false });
  });

  it('refuses stale-lock recovery for truncated legacy journal history', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() });

    const lockPath = resolveGoalLockPath(harness.paths, harness.goalId);
    const indexPath = `${lockPath}.journals.json`;
    fs.writeFileSync(
      indexPath,
      `${JSON.stringify(
        {
          schemaVersion: 2,
          kind: 'goal_mutation_journal_index',
          goalId: harness.goalId,
          entries: [],
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    fs.unlinkSync(journalAuthorityPath(harness.paths, harness.goalId));
    fs.unlinkSync(resolveGoalJournalPath(harness.paths, harness.goalId, operationId));
    fs.writeFileSync(
      lockPath,
      `${JSON.stringify({
        schemaVersion: 1,
        kind: 'fenced_file_lock_owner',
        pid: 999_999_999,
        token: 'dead0000000000000000000000000000',
        acquiredAt: '2000-01-01T00:00:00.000Z',
        leaseExpiresAt: '2000-01-01T00:00:01.000Z',
      })}\n`,
      'utf8',
    );

    const recovering = makeHarness({ paths: harness.paths, goalId: harness.goalId });
    expect(errorCode(() => recovering.coordinator.recoverGoal(harness.goalId))).toBe(
      'journal_corrupt',
    );
    expect(
      fs
        .readdirSync(path.dirname(lockPath))
        .some((name) => name.startsWith(`${path.basename(lockPath)}.owner.`)),
    ).toBe(false);
  });
  it.each(['committed_file', 'prepared_file', 'journal_directory'] as const)(
    'fails closed when indexed journal durability loses %s',
    (loss) => {
      let armed = loss === 'prepared_file';
      const harness = makeHarness({
        crash: (point) => {
          if (armed && point === 'prepared_journal') {
            armed = false;
            throw new Error('prepared crash');
          }
        },
      });
      const operationId = randomUUID();
      harness.coordinator.submit(
        request(harness.goalId, operationId, 'pause', 0),
        harness.issue('administrator', 'pause', operationId),
      );
      if (loss === 'prepared_file') {
        expect(() =>
          harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
        ).toThrow('prepared crash');
      } else {
        harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() });
      }
      const journalPath = resolveGoalJournalPath(harness.paths, harness.goalId, operationId);
      if (loss === 'journal_directory') {
        fs.rmSync(path.dirname(journalPath), { recursive: true });
      } else {
        fs.unlinkSync(journalPath);
      }
      expect(() => harness.coordinator.recoverGoal(harness.goalId)).toThrow(
        /journal.*(?:missing|identity|index|directory)/i,
      );
    },
  );

  it.each(['prepared', 'committed', 'rejected'] as const)(
    'rejects matched journal and index truncation for %s history',
    (state) => {
      let armed = state === 'prepared';
      const harness = makeHarness({
        crash: (point) => {
          if (armed && point === 'prepared_journal') {
            armed = false;
            throw new Error('prepared history crash');
          }
        },
      });
      if (state === 'rejected') {
        const committedId = randomUUID();
        harness.coordinator.submit(
          request(harness.goalId, committedId, 'pause', 0),
          harness.issue('administrator', 'pause', committedId),
        );
        harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() });
      }
      const operationId = randomUUID();
      harness.coordinator.submit(
        request(harness.goalId, operationId, 'pause', 0),
        harness.issue('administrator', 'pause', operationId),
      );
      if (state === 'prepared') {
        expect(() =>
          harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
        ).toThrow('prepared history crash');
      } else {
        harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() });
      }

      const journalPath = resolveGoalJournalPath(harness.paths, harness.goalId, operationId);
      const indexPath = `${resolveGoalLockPath(harness.paths, harness.goalId)}.journals.json`;
      const index = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as {
        entries: Array<{ operationId: string }>;
      };
      index.entries = index.entries.filter((entry) => entry.operationId !== operationId);
      fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
      fs.unlinkSync(journalPath);

      expect(() => harness.coordinator.recoverGoal(harness.goalId)).toThrow(
        /journal.*authority|index.*authority|corrupt|missing/i,
      );
    },
  );

  it('rejects total journal index and directory loss after authority initialization', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() });
    const journalPath = resolveGoalJournalPath(harness.paths, harness.goalId, operationId);
    const indexPath = `${resolveGoalLockPath(harness.paths, harness.goalId)}.journals.json`;
    expect(fs.existsSync(journalAuthorityPath(harness.paths, harness.goalId))).toBe(true);

    fs.unlinkSync(indexPath);
    fs.rmSync(path.dirname(journalPath), { recursive: true });

    expect(() => harness.coordinator.recoverGoal(harness.goalId)).toThrow(
      /journal.*(?:authority|index).*(?:missing|disagree|corrupt)/i,
    );
  });
  it.each(['control-file', 'symlink'] as const)('rejects %s child-write escape', (kind) => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const worktreeId = `escape-${operationId}`;

    const childPath = resolveWorktreePath(harness.paths, worktreeId);
    const content = worktreeContent(harness.goalId, worktreeId, 'escape');
    let childWrite = worktreeChildWrite(harness.paths, harness.goalId, worktreeId, content, null);
    if (kind === 'control-file') {
      childWrite = {
        ...childWrite,
        target: {
          ...childWrite.target,
          relativePath: path.basename(harness.paths.authorityMarkerFile),
        },
      };
    } else {
      const external = path.join(
        fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-child-escape-')),
        'target.json',
      );
      fs.writeFileSync(external, content, 'utf8');
      fs.symlinkSync(external, childPath, 'file');
    }
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'prepare_worktree', 0),
      harness.issue('administrator', 'prepare_worktree', operationId),
    );
    expect(() =>
      harness.coordinator.drainGoal(harness.goalId, {
        plannerFor: () => (current) => ({
          goal: { ...current, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
          childWrites: [childWrite],
          result: { ok: true },
        }),
      }),
    ).toThrow(/canonical relative path|identity|symlink/i);
    if (kind === 'control-file') expect(fs.existsSync(childPath)).toBe(false);
  });

  it('rejects a symlinked per-Goal journal directory without publishing outside the root', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    const journalPath = resolveGoalJournalPath(harness.paths, harness.goalId, operationId);
    const journalDirectory = path.dirname(journalPath);
    const parked = `${journalDirectory}.parked`;
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-external-journals-'));
    fs.renameSync(journalDirectory, parked);
    fs.symlinkSync(external, journalDirectory, 'dir');

    expect(
      errorCode(() => harness.coordinator.drainGoal(harness.goalId, planner(), operationId)),
    ).toBe('journal_corrupt');
    expect(fs.readdirSync(external)).toEqual([]);
  });

  it('rejects per-Goal journal-directory replacement during publication', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    const journalPath = resolveGoalJournalPath(harness.paths, harness.goalId, operationId);
    const journalDirectory = path.dirname(journalPath);
    const parked = `${journalDirectory}.parked`;
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-replaced-journals-'));
    const originalLstat = fs.lstatSync;
    let observations = 0;
    let replaced = false;
    const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((...args: unknown[]) => {
      const target = args[0];
      if (path.resolve(String(target)) === path.resolve(journalDirectory)) {
        observations += 1;
        if (!replaced && observations === 2) {
          replaced = true;
          fs.renameSync(journalDirectory, parked);
          fs.symlinkSync(external, journalDirectory, 'dir');
        }
      }
      return Reflect.apply(originalLstat, fs, args);
    }) as typeof fs.lstatSync);
    try {
      expect(() => harness.coordinator.drainGoal(harness.goalId, planner(), operationId)).toThrow(
        /journal|directory|ENOENT|identity/i,
      );
    } finally {
      lstatSpy.mockRestore();
    }
    expect(replaced).toBe(true);
    expect(fs.existsSync(path.join(external, path.basename(journalPath)))).toBe(false);
  });

  it('hashes and parses the same descriptor-held journal byte snapshot', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    harness.coordinator.drainGoal(harness.goalId, planner(), operationId);

    expect(harness.coordinator.getOutcome(harness.goalId, operationId)).toMatchObject({
      status: 'committed',
      committedRevision: 1,
    });
  });
  it('reads a journal through its held directory during a transient parent swap', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    harness.coordinator.drainGoal(harness.goalId, planner(), operationId);
    const journalPath = resolveGoalJournalPath(harness.paths, harness.goalId, operationId);
    const journalDirectory = path.dirname(journalPath);
    const parked = `${journalDirectory}.read-parked`;
    const replacement = `${journalDirectory}.read-replacement`;
    fs.mkdirSync(replacement);
    fs.writeFileSync(
      path.join(replacement, path.basename(journalPath)),
      fs.readFileSync(journalPath, 'utf8').replace('"state": "committed"', '"state": "prepared"'),
    );

    let armed = false;
    let didSwap = false;
    let activeSwap = false;
    const restarted = makeHarness({
      paths: harness.paths,
      goalId: harness.goalId,
      crash: (point) => {
        if (!armed) return;
        if (point === 'before_journal_descriptor_read' && !didSwap) {
          fs.renameSync(journalDirectory, parked);
          fs.renameSync(replacement, journalDirectory);
          didSwap = true;
          activeSwap = true;
        } else if (point === 'after_journal_descriptor_read' && activeSwap) {
          fs.renameSync(journalDirectory, replacement);
          fs.renameSync(parked, journalDirectory);
          activeSwap = false;
        }
      },
    });
    armed = true;

    expect(restarted.coordinator.getOutcome(harness.goalId, operationId)).toMatchObject({
      status: 'committed',
      committedRevision: 1,
    });
    expect(didSwap).toBe(true);
  });

  it('publishes and fsyncs a journal through its held directory during a transient parent swap', () => {
    const paths = makePaths();
    makeHarness({ paths });
    const goalId = 'goal-1';
    const operationId = randomUUID();
    const journalPath = resolveGoalJournalPath(paths, goalId, operationId);
    const journalDirectory = path.dirname(journalPath);
    const parked = `${journalDirectory}.write-parked`;
    const replacement = `${journalDirectory}.write-replacement`;
    fs.mkdirSync(replacement);
    let didSwap = false;
    let activeSwap = false;
    const harness = makeHarness({
      paths,
      goalId,
      crash: (point) => {
        if (point === 'before_journal_descriptor_publish' && !didSwap) {
          fs.renameSync(journalDirectory, parked);
          fs.renameSync(replacement, journalDirectory);
          didSwap = true;
          activeSwap = true;
        } else if (point === 'after_journal_descriptor_publish' && activeSwap) {
          fs.renameSync(journalDirectory, replacement);
          fs.renameSync(parked, journalDirectory);
          activeSwap = false;
        }
      },
    });
    harness.coordinator.submit(
      request(goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );

    expect(
      outcomeFor(harness.coordinator.drainGoal(goalId, planner(), operationId), operationId),
    ).toMatchObject({ status: 'committed', committedRevision: 1 });
    expect(didSwap).toBe(true);
    expect(fs.existsSync(journalPath)).toBe(true);
    expect(fs.existsSync(path.join(replacement, path.basename(journalPath)))).toBe(false);
  });
  it('isolates the journal descriptor broker from cwd and PYTHONPATH shadow modules', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const shadowDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-python-shadow-'));
    const markerPath = path.join(shadowDirectory, 'loaded');
    for (const moduleName of ['json.py', 'os.py', 'stat.py']) {
      fs.writeFileSync(
        path.join(shadowDirectory, moduleName),
        `open(${JSON.stringify(markerPath)}, "w").write(${JSON.stringify(moduleName)})\nraise RuntimeError("shadow module loaded")\n`,
        'utf8',
      );
    }
    const previousCwd = process.cwd();
    const previousPythonPath = process.env.PYTHONPATH;
    process.chdir(shadowDirectory);
    process.env.PYTHONPATH = shadowDirectory;
    try {
      harness.coordinator.submit(
        request(harness.goalId, operationId, 'pause', 0),
        harness.issue('administrator', 'pause', operationId),
      );
      expect(
        outcomeFor(
          harness.coordinator.drainGoal(harness.goalId, planner(), operationId),
          operationId,
        ),
      ).toMatchObject({ status: 'committed', committedRevision: 1 });
      expect(fs.existsSync(markerPath)).toBe(false);
    } finally {
      process.chdir(previousCwd);
      if (previousPythonPath === undefined) delete process.env.PYTHONPATH;
      else process.env.PYTHONPATH = previousPythonPath;
    }
  });

  it('publishes and restarts with a journal above the legacy environment payload ceiling', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const largeResult = 'x'.repeat(512 * 1024);
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    expect(
      outcomeFor(
        harness.coordinator.drainGoal(
          harness.goalId,
          (goal) => ({
            goal: {
              ...goal,
              revision: goal.revision + 1,
              status: 'paused',
              updatedAt: new Date(START + 2_000).toISOString(),
            },
            result: { largeResult },
            event: { type: 'large_result_committed' },
          }),
          operationId,
        ),
        operationId,
      ),
    ).toMatchObject({ status: 'committed', result: { largeResult } });

    const restarted = makeHarness({ paths: harness.paths, goalId: harness.goalId });
    expect(restarted.coordinator.getOutcome(harness.goalId, operationId)).toMatchObject({
      status: 'committed',
      result: { largeResult },
    });
  });

  it('accepts the exact largest replayed journal and rejects one byte over before reservation', () => {
    const boundaryTime = Date.parse('9999-12-31T23:58:00.000Z');
    class MaximumProofSequencer extends DurableTestSequencer {
      override commit(
        event: MutationEvent,
        commitCanonical: () => void,
      ): MutationSequencerCommitProof {
        const proof = {
          operationId: event.operationId,
          eventHash: jsonHash(event),
          durableSequence: '18446744073709551615',
          authorityGeneration: event.authorityGeneration,
        };
        commitCanonical();
        this.commits.set(event.operationId, proof);
        return proof;
      }
    }
    const boundaryHarness = () => {
      const paths = makePaths();
      const sequencer = new MaximumProofSequencer(new EventSequencer(paths));
      return makeHarness({
        paths,
        eventSequencer: sequencer,
        initialTime: boundaryTime,
      });
    };
    const boundaryPlanner =
      (padding: string): MutationPlanner =>
      (goal) => ({
        goal: {
          ...goal,
          revision: goal.revision + 1,
          status: 'paused',
          updatedAt: new Date(boundaryTime + 1_000).toISOString(),
        },
        result: { boundaryPadding: padding },
        event: { type: 'boundary_result' },
      });
    const commitPadding = (
      harness: Harness,
      padding: string,
    ): {
      operationId: string;
      journalSize: number;
    } => {
      const operationId = randomUUID();
      harness.coordinator.submit(
        request(harness.goalId, operationId, 'pause', 0),
        harness.issue('administrator', 'pause', operationId),
      );
      expect(
        outcomeFor(
          harness.coordinator.drainGoal(harness.goalId, boundaryPlanner(padding), operationId),
          operationId,
        ).status,
      ).toBe('committed');
      return {
        operationId,
        journalSize: fs.statSync(resolveGoalJournalPath(harness.paths, harness.goalId, operationId))
          .size,
      };
    };

    const baseline = commitPadding(boundaryHarness(), '');
    const largestPaddingLength = MAX_MUTATION_JOURNAL_BYTES - baseline.journalSize;
    expect(largestPaddingLength).toBeGreaterThan(0);

    const safeHarness = boundaryHarness();
    const safe = commitPadding(safeHarness, 'x'.repeat(largestPaddingLength));
    expect(safe.journalSize).toBe(MAX_MUTATION_JOURNAL_BYTES);

    const oversizedHarness = boundaryHarness();
    const oversizedOperationId = randomUUID();
    oversizedHarness.coordinator.submit(
      request(oversizedHarness.goalId, oversizedOperationId, 'pause', 0),
      oversizedHarness.issue('administrator', 'pause', oversizedOperationId),
    );
    expect(
      errorCode(() =>
        oversizedHarness.coordinator.drainGoal(
          oversizedHarness.goalId,
          boundaryPlanner('x'.repeat(largestPaddingLength + 1)),
          oversizedOperationId,
        ),
      ),
    ).toBe('journal_corrupt');
    expect(readGoalRecord(oversizedHarness.paths, oversizedHarness.goalId)).toMatchObject({
      revision: 0,
      status: 'open',
    });
    expect(
      fs.existsSync(
        resolveGoalJournalPath(
          oversizedHarness.paths,
          oversizedHarness.goalId,
          oversizedOperationId,
        ),
      ),
    ).toBe(false);
    const index = JSON.parse(
      fs.readFileSync(
        `${resolveGoalLockPath(oversizedHarness.paths, oversizedHarness.goalId)}.journals.json`,
        'utf8',
      ),
    ) as { entries: Array<{ operationId: string }> };
    expect(index.entries.some((entry) => entry.operationId === oversizedOperationId)).toBe(false);
    expect(
      (oversizedHarness.eventSequencer as MaximumProofSequencer).commits.has(oversizedOperationId),
    ).toBe(false);
  });
  it('rejects an externally written journal above the canonical record limit', () => {
    const harness = makeHarness();
    const oversizedJournalPath = resolveGoalJournalPath(
      harness.paths,
      harness.goalId,
      randomUUID(),
    );
    fs.mkdirSync(path.dirname(oversizedJournalPath), { recursive: true });
    fs.writeFileSync(oversizedJournalPath, Buffer.alloc(MAX_MUTATION_JOURNAL_BYTES + 1, 0x78));
    expect(
      errorCode(() =>
        makeHarness({
          paths: harness.paths,
          goalId: harness.goalId,
        }),
      ),
    ).toBe('journal_corrupt');
  });

  it('never publishes to an external target during a synchronized parent swap', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const worktreeId = `swap-${operationId}`;
    const parent = harness.paths.worktreesDir;
    const parked = `${parent}.parked`;
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-child-swap-'));
    const childPath = resolveWorktreePath(harness.paths, worktreeId);
    const childContent = worktreeContent(harness.goalId, worktreeId, 'planned');
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'prepare_worktree', 0),
      harness.issue('administrator', 'prepare_worktree', operationId),
    );
    const originalRename = fs.renameSync.bind(fs);
    let swapped = false;
    const observations: boolean[] = [];
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      const destinationPath = String(destination);
      if (!swapped && isDescriptorAnchoredTarget(destinationPath, childPath)) {
        swapped = true;
        originalRename(parent, parked);
        fs.symlinkSync(external, parent, 'dir');
        observations.push(fs.existsSync(path.join(external, path.basename(childPath))));
        originalRename(source, destination);
        observations.push(fs.existsSync(path.join(external, path.basename(childPath))));
        return;
      }
      originalRename(source, destination);
    });
    try {
      expect(() =>
        harness.coordinator.drainGoal(harness.goalId, {
          plannerFor: () => (current) => ({
            goal: { ...current, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
            childWrites: [
              worktreeChildWrite(harness.paths, harness.goalId, worktreeId, childContent, null),
            ],
            result: { ok: true },
          }),
        }),
      ).toThrow(/ancestry changed|unsafe|symlink/i);
      expect(swapped).toBe(true);
      expect(observations).toEqual([false, false]);
      expect(fs.existsSync(path.join(external, path.basename(childPath)))).toBe(false);
      expect(fs.existsSync(path.join(parked, path.basename(childPath)))).toBe(false);
      expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(0);
    } finally {
      renameSpy.mockRestore();
    }
  });

  it('validates two sequential Goal revisions and only the latest same-child postcondition after restart', () => {
    const harness = makeHarness();
    const worktreeId = 'revision-chain';
    const childPath = resolveWorktreePath(harness.paths, worktreeId);
    const firstContent = worktreeContent(harness.goalId, worktreeId, 'revision-1');
    const secondContent = worktreeContent(harness.goalId, worktreeId, 'revision-2');
    const firstId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, firstId, 'prepare_worktree', 0),
      harness.issue('administrator', 'prepare_worktree', firstId),
    );
    harness.coordinator.drainGoal(harness.goalId, {
      plannerFor: () => (goal) => ({
        goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
        childWrites: [
          worktreeChildWrite(harness.paths, harness.goalId, worktreeId, firstContent, null),
        ],
        result: { revision: 1 },
      }),
    });

    const secondId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, secondId, 'record_worktree', 1),
      harness.issue('administrator', 'record_worktree', secondId),
    );
    harness.coordinator.drainGoal(harness.goalId, {
      plannerFor: () => (goal) => ({
        goal: { ...goal, revision: 2, updatedAt: new Date(START + 3_000).toISOString() },
        childWrites: [
          worktreeChildWrite(
            harness.paths,
            harness.goalId,
            worktreeId,
            secondContent,
            firstContent,
          ),
        ],
        result: { revision: 2 },
      }),
    });

    const restarted = makeHarness({ paths: harness.paths, goalId: harness.goalId });
    expect(restarted.coordinator.getOutcome(harness.goalId, firstId)).toMatchObject({
      status: 'committed',
      committedRevision: 1,
    });
    expect(restarted.coordinator.getOutcome(harness.goalId, secondId)).toMatchObject({
      status: 'committed',
      committedRevision: 2,
    });
    expect(fs.readFileSync(childPath, 'utf8')).toBe(secondContent);
  });

  it('reclaims a journal reservation with no materialized journal and retries the exact operation', () => {
    let failPublication = true;
    const harness = makeHarness({
      crash: (point) => {
        if (point === 'before_journal_descriptor_publish' && failPublication) {
          failPublication = false;
          throw new Error('journal publication failure');
        }
      },
    });
    const operationId = randomUUID();
    const actor = harness.issue('administrator', 'pause', operationId);
    harness.coordinator.submit(request(harness.goalId, operationId, 'pause', 0), actor);
    expect(() =>
      harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
    ).toThrow('journal publication failure');
    expect(
      JSON.parse(
        fs.readFileSync(
          `${resolveGoalLockPath(harness.paths, harness.goalId)}.journals.json`,
          'utf8',
        ),
      ),
    ).toMatchObject({
      schemaVersion: 3,
      entries: [{ operationId, publicationState: 'reserved', journalHash: null }],
    });
    expect(fs.existsSync(resolveGoalJournalPath(harness.paths, harness.goalId, operationId))).toBe(
      false,
    );

    const restarted = makeHarness({ paths: harness.paths, goalId: harness.goalId });
    expect(
      outcomeFor(
        restarted.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
        operationId,
      ),
    ).toMatchObject({
      status: 'committed',
      committedRevision: 1,
    });
    expect(
      restarted.coordinator.submit(request(harness.goalId, operationId, 'pause', 0), actor),
    ).toMatchObject({
      deduplicated: true,
      outcome: { status: 'committed', committedRevision: 1 },
    });
  });

  it('rejects a reserved journal replaced by an undeclared cross-state variant', () => {
    let publicationCount = 0;
    const harness = makeHarness({
      crash: (point) => {
        if (point !== 'before_journal_descriptor_publish') return;
        publicationCount += 1;
        if (publicationCount === 2) {
          throw new Error('committed journal publication failure');
        }
      },
    });
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    expect(() =>
      harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
    ).toThrow('committed journal publication failure');

    const journalPath = resolveGoalJournalPath(harness.paths, harness.goalId, operationId);
    const prepared = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as {
      ingressSeq: string;
      requestHash: string;
    };
    fs.writeFileSync(
      journalPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          kind: 'goal_mutation_journal',
          state: 'rejected',
          operationId,
          goalId: harness.goalId,
          ingressSeq: prepared.ingressSeq,
          requestHash: prepared.requestHash,
          code: 'forged_cross_state',
          currentRevision: 0,
          rebaseRequired: false,
          rejectedAt: new Date(START + 3_000).toISOString(),
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    expect(() => harness.coordinator.recoverGoal(harness.goalId)).toThrow(
      /undeclared state transition|journal.*corrupt/i,
    );
  });

  it('recovers a declared committed journal written before index materialization', () => {
    let publicationCount = 0;
    const harness = makeHarness({
      crash: (point) => {
        if (point !== 'after_journal_descriptor_publish') return;
        publicationCount += 1;
        if (publicationCount === 2) {
          throw new Error('materialized index failure');
        }
      },
    });
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    expect(() =>
      harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
    ).toThrow('materialized index failure');

    const restarted = makeHarness({ paths: harness.paths, goalId: harness.goalId });
    restarted.coordinator.recoverGoal(harness.goalId);
    expect(restarted.coordinator.getOutcome(harness.goalId, operationId)).toMatchObject({
      status: 'committed',
      committedRevision: 1,
    });
    expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(1);
  });
  it('rejects stale caller-observed child state before journal preparation', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const worktreeId = 'stale-cas';
    const childPath = resolveWorktreePath(harness.paths, worktreeId);
    const currentContent = worktreeContent(harness.goalId, worktreeId, 'current');
    const plannedContent = worktreeContent(harness.goalId, worktreeId, 'planned');
    fs.writeFileSync(childPath, currentContent, 'utf8');
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'prepare_worktree', 0),
      harness.issue('administrator', 'prepare_worktree', operationId),
    );

    expect(() =>
      harness.coordinator.drainGoal(harness.goalId, {
        plannerFor: () => (goal) => ({
          goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
          childWrites: [
            worktreeChildWrite(harness.paths, harness.goalId, worktreeId, plannedContent, null),
          ],
          result: { ok: true },
        }),
      }),
    ).toThrow(/prior state is stale/);

    expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(0);
    expect(fs.readFileSync(childPath, 'utf8')).toBe(currentContent);
    expect(fs.existsSync(resolveGoalJournalPath(harness.paths, harness.goalId, operationId))).toBe(
      false,
    );
  });

  it('rejects cross-Goal takeover of the same canonical target', () => {
    const owner = makeHarness({ goalId: 'goal-owner' });
    const worktreeId = 'owned-target';
    const childPath = resolveWorktreePath(owner.paths, worktreeId);
    const ownerContent = worktreeContent(owner.goalId, worktreeId, 'owner');
    const ownerOperation = randomUUID();
    owner.coordinator.submit(
      request(owner.goalId, ownerOperation, 'prepare_worktree', 0),
      owner.issue('administrator', 'prepare_worktree', ownerOperation),
    );
    owner.coordinator.drainGoal(owner.goalId, {
      plannerFor: () => (goal) => ({
        goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
        childWrites: [
          worktreeChildWrite(owner.paths, owner.goalId, worktreeId, ownerContent, null),
        ],
        result: { ok: true },
      }),
    });

    const attacker = makeHarness({ paths: owner.paths, goalId: 'goal-attacker' });
    const attackerOperation = randomUUID();
    const attackerContent = worktreeContent(attacker.goalId, worktreeId, 'attacker');
    attacker.coordinator.submit(
      request(attacker.goalId, attackerOperation, 'prepare_worktree', 0),
      attacker.issue('administrator', 'prepare_worktree', attackerOperation),
    );
    expect(() =>
      attacker.coordinator.drainGoal(attacker.goalId, {
        plannerFor: () => (goal) => ({
          goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
          childWrites: [
            worktreeChildWrite(
              attacker.paths,
              attacker.goalId,
              worktreeId,
              attackerContent,
              ownerContent,
            ),
          ],
          result: { ok: true },
        }),
      }),
    ).toThrow(/not owned|another Goal/);

    expect(readGoalRecord(attacker.paths, attacker.goalId)?.revision).toBe(0);
    expect(fs.readFileSync(childPath, 'utf8')).toBe(ownerContent);
  });
  it('serializes a competing canonical child update after compare without losing either update', async () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const worktreeId = 'canonical-cas';
    const childPath = resolveWorktreePath(harness.paths, worktreeId);
    const priorContent = worktreeContent(harness.goalId, worktreeId, 'prior');
    const mutationContent = worktreeContent(harness.goalId, worktreeId, 'mutation');
    const competitorContent = worktreeContent(harness.goalId, worktreeId, 'competitor');
    fs.writeFileSync(childPath, priorContent, 'utf8');
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'prepare_worktree', 0),
      harness.issue('administrator', 'prepare_worktree', operationId),
    );
    const writer = spawnCanonicalChildWriter(
      path.join(harness.paths.locksDir, 'worktrees.store.lock'),
      childPath,
      priorContent,
      competitorContent,
    );
    await writer.ready;

    const originalRename = fs.renameSync.bind(fs);
    let writerStarted = false;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      const destinationPath = String(destination);
      if (!writerStarted && isDescriptorAnchoredTarget(destinationPath, childPath)) {
        writerStarted = true;
        writer.start();
        const deadline = Date.now() + 2_000;
        while (!fs.existsSync(writer.attemptedPath) && Date.now() < deadline) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
        expect(fs.existsSync(writer.attemptedPath)).toBe(true);
      }
      originalRename(source, destination);
    });
    try {
      expect(
        outcomeFor(
          harness.coordinator.drainGoal(harness.goalId, {
            plannerFor: () => (goal) => ({
              goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
              childWrites: [
                worktreeChildWrite(
                  harness.paths,
                  harness.goalId,
                  worktreeId,
                  mutationContent,
                  priorContent,
                ),
              ],
              result: { ok: true },
            }),
          }),
          operationId,
        ).status,
      ).toBe('committed');
    } finally {
      renameSpy.mockRestore();
    }
    expect(writerStarted).toBe(true);
    expect(await writer.done).toBe(0);
    expect(fs.readFileSync(writer.outcomePath, 'utf8')).toBe('conflict\n');
    fs.unlinkSync(writer.outcomePath);
    expect(fs.readFileSync(childPath, 'utf8')).toBe(mutationContent);
  }, 60_000);

  it.each(['absent', 'existing'] as const)(
    'restores exact %s prior state when directory fsync fails and converges on restart',
    (priorState) => {
      const harness = makeHarness();
      const operationId = randomUUID();
      const worktreeId = `fsync-restore-${priorState}`;
      const childPath = resolveWorktreePath(harness.paths, worktreeId);
      const priorContent =
        priorState === 'existing' ? worktreeContent(harness.goalId, worktreeId, 'prior') : null;
      const plannedContent = worktreeContent(harness.goalId, worktreeId, 'planned');
      if (priorContent !== null) fs.writeFileSync(childPath, priorContent, 'utf8');
      harness.coordinator.submit(
        request(harness.goalId, operationId, 'record_worktree', 0),
        harness.issue('administrator', 'record_worktree', operationId),
      );

      const originalRename = fs.renameSync.bind(fs);
      const originalFsync = fs.fsyncSync.bind(fs);
      let published = false;
      let failed = false;
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
        originalRename(source, destination);
        if (isDescriptorAnchoredTarget(destination, childPath)) {
          published = true;
        }
      });
      const fsyncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation((descriptor) => {
        if (published && !failed) {
          failed = true;
          throw new Error('post-replacement directory fsync failure');
        }
        return originalFsync(descriptor);
      });
      try {
        expect(() =>
          harness.coordinator.drainGoal(harness.goalId, {
            plannerFor: () => (goal) => ({
              goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
              childWrites: [
                worktreeChildWrite(
                  harness.paths,
                  harness.goalId,
                  worktreeId,
                  plannedContent,
                  priorContent,
                ),
              ],
              result: { ok: true },
            }),
          }),
        ).toThrow('post-replacement directory fsync failure');
        if (priorContent === null) expect(fs.existsSync(childPath)).toBe(false);
        else expect(fs.readFileSync(childPath, 'utf8')).toBe(priorContent);
        expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(0);
      } finally {
        renameSpy.mockRestore();
        fsyncSpy.mockRestore();
      }

      const restarted = makeHarness({ paths: harness.paths, goalId: harness.goalId });
      restarted.coordinator.recoverGoal(harness.goalId);
      expect(fs.readFileSync(childPath, 'utf8')).toBe(plannedContent);
      expect(restarted.coordinator.getOutcome(harness.goalId, operationId)).toMatchObject({
        status: 'committed',
        committedRevision: 1,
      });
    },
  );

  it.each(['absent', 'existing'] as const)(
    'keeps prepared rollback descriptor-anchored during a parent swap with %s prior state',
    (priorState) => {
      let armed = true;
      const harness = makeHarness({
        crash: (point) => {
          if (armed && point === 'child_writes') {
            armed = false;
            throw new Error('prepared child crash');
          }
        },
      });
      const operationId = randomUUID();
      const worktreeId = `rollback-${priorState}`;
      const parent = harness.paths.worktreesDir;
      const parked = `${parent}.${priorState}.parked`;
      const external = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-rollback-swap-'));
      const childPath = resolveWorktreePath(harness.paths, worktreeId);
      const priorContent =
        priorState === 'existing' ? worktreeContent(harness.goalId, worktreeId, 'prior') : null;
      const plannedContent = worktreeContent(harness.goalId, worktreeId, 'planned');
      if (priorContent !== null) fs.writeFileSync(childPath, priorContent, 'utf8');
      harness.coordinator.submit(
        request(harness.goalId, operationId, 'record_worktree', 0),
        harness.issue('administrator', 'record_worktree', operationId),
      );
      expect(() =>
        harness.coordinator.drainGoal(harness.goalId, {
          plannerFor: () => (goal) => ({
            goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
            childWrites: [
              worktreeChildWrite(
                harness.paths,
                harness.goalId,
                worktreeId,
                plannedContent,
                priorContent,
              ),
            ],
            result: { ok: true },
          }),
        }),
      ).toThrow('prepared child crash');

      const originalRename = fs.renameSync.bind(fs);
      const originalUnlink = fs.unlinkSync.bind(fs);
      let swapped = false;
      const swap = (): void => {
        swapped = true;
        originalRename(parent, parked);
        fs.symlinkSync(external, parent, 'dir');
      };
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
        if (
          priorState === 'existing' &&
          !swapped &&
          isDescriptorAnchoredTarget(destination, childPath)
        ) {
          swap();
        }
        originalRename(source, destination);
      });
      const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
        if (priorState === 'absent' && !swapped && isDescriptorAnchoredTarget(target, childPath)) {
          swap();
        }
        originalUnlink(target);
      });
      try {
        expect(() => harness.coordinator.recoverGoal(harness.goalId)).toThrow(
          /ancestry changed|unsafe|symlink/i,
        );
        expect(swapped).toBe(true);
        expect(fs.existsSync(path.join(external, path.basename(childPath)))).toBe(false);
        expect(fs.readFileSync(path.join(parked, path.basename(childPath)), 'utf8')).toBe(
          plannedContent,
        );
        expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(0);
      } finally {
        renameSpy.mockRestore();
        unlinkSpy.mockRestore();
        if (fs.lstatSync(parent).isSymbolicLink()) fs.unlinkSync(parent);
        fs.renameSync(parked, parent);
      }

      harness.coordinator.recoverGoal(harness.goalId);
      expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(1);
      expect(fs.readFileSync(childPath, 'utf8')).toBe(plannedContent);
    },
  );
  it('preserves primary and descriptor-cleanup failures in both durable writer boundaries', () => {
    const primary = new Error('primary write failure');
    let primaryThrown = false;
    const mutation = makeHarness({
      crash: (point) => {
        if (point === 'before_journal_descriptor_publish' && !primaryThrown) {
          primaryThrown = true;
          throw primary;
        }
      },
    });
    const operationId = randomUUID();
    mutation.coordinator.submit(
      request(mutation.goalId, operationId, 'pause', 0),
      mutation.issue('administrator', 'pause', operationId),
    );
    const cleanup = new Error('descriptor cleanup failure');
    const originalClose = fs.closeSync.bind(fs);
    let cleanupThrown = false;
    const closeSpy = vi.spyOn(fs, 'closeSync').mockImplementation((descriptor) => {
      if (primaryThrown && !cleanupThrown) {
        cleanupThrown = true;
        throw cleanup;
      }
      return originalClose(descriptor);
    });
    try {
      expect(() =>
        mutation.coordinator.drainGoal(mutation.goalId, { plannerFor: () => planner() }),
      ).toThrow(
        expect.objectContaining({
          errors: expect.arrayContaining([expect.objectContaining({ cause: primary }), cleanup]),
        }),
      );
    } finally {
      closeSpy.mockRestore();
    }
    const actor = makeHarness();
    const actorPrimary = new Error('actor write failure');
    const actorCleanup = new Error('actor cleanup failure');
    const actorOriginalFstat = fs.fstatSync;
    const actorOriginalClose = fs.closeSync.bind(fs);
    let actorPrimaryThrown = false;
    const actorFstatSpy = vi.spyOn(fs, 'fstatSync').mockImplementation(((...args: unknown[]) => {
      if (!actorPrimaryThrown && new Error().stack?.includes('durableWriteJson')) {
        actorPrimaryThrown = true;
        throw actorPrimary;
      }
      return Reflect.apply(actorOriginalFstat, fs, args);
    }) as typeof fs.fstatSync);
    const actorCloseSpy = vi.spyOn(fs, 'closeSync').mockImplementation((descriptor) => {
      if (actorPrimaryThrown) {
        actorPrimaryThrown = false;
        throw actorCleanup;
      }
      return actorOriginalClose(descriptor);
    });
    try {
      expect(() =>
        actor.authority.revokeBeforeGeneration(actor.goalId, 'administrator', 'administrator-1', 2),
      ).toThrow(
        expect.objectContaining({
          cause: actorPrimary,
          errors: expect.arrayContaining([actorPrimary, actorCleanup]),
        }),
      );
    } finally {
      actorFstatSpy.mockRestore();
      actorCloseSpy.mockRestore();
    }
  });

  it('binds submittedAt into requestHash and rejects timestamp-tampered ingress replay', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const actor = harness.issue('administrator', 'pause', operationId);
    harness.coordinator.submit(request(harness.goalId, operationId, 'pause', 0), actor);
    harness.setTime(START + 8_000);
    expect(
      harness.coordinator.submit(request(harness.goalId, operationId, 'pause', 0), actor),
    ).toMatchObject({ ingressSeq: '1', deduplicated: true });
    const ingressPath = path.join(harness.paths.ingressInboxDir, '1.json');
    const entry = JSON.parse(fs.readFileSync(ingressPath, 'utf8')) as {
      requestHash: string;
      intent: {
        operationId: string;
        goalId: string;
        allowedOperation: ControlPlaneOperation;
        expectedGoalRevision: number;
        payload: JsonValue;
        submittedAt: string;
        actorContext: ActorContext;
      };
    };
    entry.intent.submittedAt = new Date(START + 9_000).toISOString();
    entry.requestHash = jsonHash({
      request: {
        operationId: entry.intent.operationId,
        goalId: entry.intent.goalId,
        allowedOperation: entry.intent.allowedOperation,
        expectedGoalRevision: entry.intent.expectedGoalRevision,
        payload: entry.intent.payload,
      },
      submittedAt: entry.intent.submittedAt,
      actorContext: entry.intent.actorContext,
    });
    fs.writeFileSync(ingressPath, `${JSON.stringify(entry, null, 2)}\n`, 'utf8');

    expect(
      errorCode(() =>
        harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
      ),
    ).toBe('ingress_corrupt');
  });

  it('recovers owner-bound ingress temporaries and preserves unlink cleanup failures', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const originalUnlink = fs.unlinkSync.bind(fs);
    const cleanup = new Error('inbox temporary cleanup failure');
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
      if (String(target).includes('.ingress-v1-')) throw cleanup;
      return originalUnlink(target);
    });
    try {
      expect(() =>
        harness.coordinator.submit(
          request(harness.goalId, operationId, 'pause', 0),
          harness.issue('administrator', 'pause', operationId),
        ),
      ).toThrow(
        expect.objectContaining({
          errors: expect.arrayContaining([cleanup]),
        }),
      );
    } finally {
      unlinkSpy.mockRestore();
    }

    const recovered = makeHarness({ paths: harness.paths, goalId: harness.goalId });
    expect(
      outcomeFor(
        recovered.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
        operationId,
      ),
    ).toMatchObject({
      status: 'committed',
      ingressSeq: '1',
    });

    fs.writeFileSync(path.join(harness.paths.ingressInboxDir, '.foreign.tmp'), 'foreign', 'utf8');
    expect(errorCode(() => makeHarness({ paths: harness.paths, goalId: harness.goalId }))).toBe(
      'ingress_corrupt',
    );
  });

  it('re-fsyncs a renamed journal before publication recovery can commit it', () => {
    let crashAfterRename = true;
    const harness = makeHarness({
      crash: (point) => {
        if (point === 'after_journal_descriptor_publish' && crashAfterRename) {
          crashAfterRename = false;
          throw new Error('journal renamed before index materialization');
        }
      },
    });
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    expect(() =>
      harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
    ).toThrow('journal renamed before index materialization');

    let fsyncFailed = false;
    const failedRecovery = makeHarness({
      paths: harness.paths,
      goalId: harness.goalId,
      crash: (point) => {
        if (point === 'before_journal_descriptor_fsync' && !fsyncFailed) {
          fsyncFailed = true;
          throw new Error('journal directory fsync failure');
        }
      },
    });
    expect(() => failedRecovery.coordinator.recoverGoal(harness.goalId)).toThrow(
      'journal directory fsync failure',
    );
    expect(fsyncFailed).toBe(true);

    const recovered = makeHarness({ paths: harness.paths, goalId: harness.goalId });
    recovered.coordinator.recoverGoal(harness.goalId);
    expect(recovered.coordinator.getOutcome(harness.goalId, operationId)).toMatchObject({
      status: 'committed',
      committedRevision: 1,
    });
  });

  it('refuses an authority-consistent legacy prepared completion without completionProof', () => {
    let armed = true;
    const harness = makeHarness({
      crash: (point) => {
        if (armed && point === 'prepared_journal') {
          armed = false;
          throw new Error('prepared completion fixture');
        }
      },
    });
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    expect(() =>
      harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
    ).toThrow('prepared completion fixture');

    const journalPath = resolveGoalJournalPath(harness.paths, harness.goalId, operationId);
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as Record<string, unknown> & {
      plannedGoal: GoalRecord;
    };
    journal.plannedGoal = {
      ...journal.plannedGoal,
      taskMemberships: [
        {
          taskId: 'TASK-20260713-001',
          lifecycle: 'completed',
          requiredUnitIds: [],
          addedBy: operationReference(harness.goalId),
          addedAt: new Date(START + 2_000).toISOString(),
        },
      ],
    };
    journal.plannedGoalHash = jsonHash(journal.plannedGoal);
    delete journal.completionProof;
    const journalContent = `${JSON.stringify(journal, null, 2)}\n`;
    fs.writeFileSync(journalPath, journalContent, 'utf8');

    const indexPath = `${resolveGoalLockPath(harness.paths, harness.goalId)}.journals.json`;
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as {
      entries: Array<{ journalHash: string }>;
    };
    (index.entries[0] as { journalHash: string }).journalHash = sha256(journalContent);
    fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
    const authorityPath = journalAuthorityPath(harness.paths, harness.goalId);
    const authority = JSON.parse(fs.readFileSync(authorityPath, 'utf8')) as Record<string, unknown>;
    authority.pendingGeneration = Number(authority.generation) + 1;
    authority.pendingIndexHash = jsonHash(index);
    fs.writeFileSync(authorityPath, `${JSON.stringify(authority, null, 2)}\n`, 'utf8');

    expect(errorCode(() => harness.coordinator.recoverGoal(harness.goalId))).toBe(
      'planned_goal_invalid',
    );
    expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(0);
  });
  it('terminally rejects an authority-consistent prepared journal outside its operation policy', () => {
    let armed = true;
    const harness = makeHarness({
      crash: (point) => {
        if (armed && point === 'prepared_journal') {
          armed = false;
          throw new Error('prepared operation policy fixture');
        }
      },
    });
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    expect(() => harness.coordinator.drainGoal(harness.goalId, planner(), operationId)).toThrow(
      'prepared operation policy fixture',
    );

    const journalPath = resolveGoalJournalPath(harness.paths, harness.goalId, operationId);
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as {
      plannedGoal: GoalRecord;
      plannedGoalHash: string;
    };
    journal.plannedGoal.status = 'cancelled';
    journal.plannedGoalHash = jsonHash(journal.plannedGoal);
    const journalContent = `${JSON.stringify(journal, null, 2)}\n`;
    fs.writeFileSync(journalPath, journalContent, 'utf8');
    const indexPath = `${resolveGoalLockPath(harness.paths, harness.goalId)}.journals.json`;
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as {
      entries: Array<{ journalHash: string }>;
    };
    index.entries[0]!.journalHash = sha256(journalContent);
    fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
    const authorityPath = journalAuthorityPath(harness.paths, harness.goalId);
    const authority = JSON.parse(fs.readFileSync(authorityPath, 'utf8')) as Record<string, unknown>;
    authority.pendingGeneration = Number(authority.generation) + 1;
    authority.pendingIndexHash = jsonHash(index);
    fs.writeFileSync(authorityPath, `${JSON.stringify(authority, null, 2)}\n`, 'utf8');

    const restarted = makeHarness({ paths: harness.paths, goalId: harness.goalId });
    restarted.coordinator.recoverGoal(harness.goalId);
    expect(restarted.coordinator.getOutcome(harness.goalId, operationId)).toMatchObject({
      status: 'rejected',
      code: 'planned_goal_invalid',
      currentRevision: 0,
    });
    expect(readGoalRecord(harness.paths, harness.goalId)).toMatchObject({
      revision: 0,
      status: 'open',
    });
    const laterOperationId = randomUUID();
    restarted.coordinator.submit(
      request(harness.goalId, laterOperationId, 'pause', 0),
      restarted.issue('administrator', 'pause', laterOperationId),
    );
    expect(
      restarted.coordinator.drainGoal(harness.goalId, planner(), laterOperationId)[0],
    ).toMatchObject({ status: 'committed', committedRevision: 1 });
  });

  it('refuses an authority-consistent legacy committed completion without completionProof', () => {
    let armed = true;
    const harness = makeHarness({
      crash: (point) => {
        if (armed && point === 'prepared_journal') {
          armed = false;
          throw new Error('committed completion fixture');
        }
      },
    });
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    expect(() =>
      harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
    ).toThrow('committed completion fixture');

    const journalPath = resolveGoalJournalPath(harness.paths, harness.goalId, operationId);
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as Record<string, unknown> & {
      plannedGoal: GoalRecord;
    };
    journal.plannedGoal = {
      ...journal.plannedGoal,
      taskMemberships: [
        {
          taskId: 'TASK-20260713-001',
          lifecycle: 'completed',
          requiredUnitIds: [],
          addedBy: operationReference(harness.goalId),
          addedAt: new Date(START + 2_000).toISOString(),
        },
      ],
    };
    journal.plannedGoalHash = jsonHash(journal.plannedGoal);
    delete journal.completionProof;
    const commitEvent: MutationEvent = {
      operationId,
      goalId: harness.goalId,
      ingressSeq: String(journal.ingressSeq),
      baseRevision: Number(journal.baseRevision),
      plannedRevision: Number(journal.plannedRevision),
      plannedGoalHash: String(journal.plannedGoalHash),
      requestHash: String(journal.requestHash),
      operationReference: journal.operationReference as MutationEvent['operationReference'],
      authorityGeneration: Number(journal.authorityGeneration),
      event: journal.event as MutationEvent['event'],
    };
    journal.state = 'committed';
    journal.sequencerCommitProof = {
      operationId,
      eventHash: jsonHash(commitEvent),
      durableSequence: '1',
      authorityGeneration: Number(journal.authorityGeneration),
    };
    journal.committedAt = new Date(START + 3_000).toISOString();
    journal.deliveryProof = null;
    journal.replayedAt = null;
    const journalContent = `${JSON.stringify(journal, null, 2)}\n`;
    fs.writeFileSync(journalPath, journalContent, 'utf8');
    fs.writeFileSync(
      resolveGoalPath(harness.paths, harness.goalId),
      `${JSON.stringify(journal.plannedGoal, null, 2)}\n`,
      'utf8',
    );

    const indexPath = `${resolveGoalLockPath(harness.paths, harness.goalId)}.journals.json`;
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as {
      entries: Array<Record<string, unknown>>;
    };
    index.entries[0]!.journalHash = sha256(journalContent);
    index.entries[0]!.journalState = 'committed';
    index.entries[0]!.publicationState = 'materialized';
    index.entries[0]!.targetHash = null;
    index.entries[0]!.targetState = null;
    fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
    const authorityPath = journalAuthorityPath(harness.paths, harness.goalId);
    const authority = JSON.parse(fs.readFileSync(authorityPath, 'utf8')) as Record<string, unknown>;
    authority.pendingGeneration = Number(authority.generation) + 1;
    authority.pendingIndexHash = jsonHash(index);
    fs.writeFileSync(authorityPath, `${JSON.stringify(authority, null, 2)}\n`, 'utf8');

    expect(() => harness.coordinator.recoverGoal(harness.goalId)).toThrow(
      /Goal journal completion/,
    );
    expect(errorCode(() => harness.coordinator.recoverGoal(harness.goalId))).toBe(
      'planned_goal_invalid',
    );
  });

  it('binds committed journal actor authority exactly to durable ingress during recovery', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() });

    const journalPath = resolveGoalJournalPath(harness.paths, harness.goalId, operationId);
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as Record<string, unknown> & {
      actorContext: ActorContext;
    };
    journal.actorContext = {
      ...journal.actorContext,
      expiresAt: new Date(Date.parse(journal.actorContext.expiresAt) + 1_000).toISOString(),
    };
    journal.actorReceiptDigest = jsonHash(journal.actorContext);
    const journalContent = `${JSON.stringify(journal, null, 2)}\n`;
    fs.writeFileSync(journalPath, journalContent, 'utf8');

    const indexPath = `${resolveGoalLockPath(harness.paths, harness.goalId)}.journals.json`;
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as {
      entries: Array<Record<string, unknown>>;
    };
    index.entries[0]!.journalHash = sha256(journalContent);
    fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
    const authorityPath = journalAuthorityPath(harness.paths, harness.goalId);
    const authority = JSON.parse(fs.readFileSync(authorityPath, 'utf8')) as Record<string, unknown>;
    authority.pendingGeneration = Number(authority.generation) + 1;
    authority.pendingIndexHash = jsonHash(index);
    fs.writeFileSync(authorityPath, `${JSON.stringify(authority, null, 2)}\n`, 'utf8');

    expect(errorCode(() => harness.coordinator.recoverGoal(harness.goalId))).toBe(
      'journal_corrupt',
    );
  });

  it('fails closed when matched child and ownership ledger loss would permit a cross-Goal claim', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const worktreeId = `owned-${operationId}`;
    const childPath = resolveWorktreePath(harness.paths, worktreeId);
    const content = worktreeContent(harness.goalId, worktreeId, 'owned');
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'prepare_worktree', 0),
      harness.issue('administrator', 'prepare_worktree', operationId),
    );
    expect(
      outcomeFor(
        harness.coordinator.drainGoal(harness.goalId, {
          plannerFor: () => (goal) => ({
            goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
            childWrites: [
              worktreeChildWrite(harness.paths, harness.goalId, worktreeId, content, null),
            ],
            result: { ok: true },
          }),
        }),
        operationId,
      ).status,
    ).toBe('committed');

    fs.unlinkSync(childPath);
    fs.unlinkSync(path.join(harness.paths.locksDir, 'canonical-child-target-owners.json'));
    expect(errorCode(() => makeHarness({ paths: harness.paths, goalId: 'goal-2' }))).toBe(
      'journal_corrupt',
    );
  });

  it('recovers only the exact ingress state-before-marker initialization boundary', () => {
    const paths = makePaths();
    let armed = true;
    expect(() =>
      makeHarness({
        paths,
        crash: (point) => {
          if (armed && point === 'ingress_initialized_state') {
            armed = false;
            throw new Error('initialization boundary crash');
          }
        },
      }),
    ).toThrow('initialization boundary crash');
    expect(() => makeHarness({ paths })).not.toThrow();

    const ambiguousPaths = makePaths();
    expect(() =>
      makeHarness({
        paths: ambiguousPaths,
        crash: (point) => {
          if (point === 'ingress_initialized_state')
            throw new Error('ambiguous initialization fixture');
        },
      }),
    ).toThrow('ambiguous initialization fixture');
    const state = JSON.parse(fs.readFileSync(ambiguousPaths.ingressStateFile, 'utf8')) as Record<
      string,
      unknown
    >;
    state.nextIngressSeq = '2';
    state.highWatermark = '1';
    fs.writeFileSync(
      ambiguousPaths.ingressStateFile,
      `${JSON.stringify(state, null, 2)}\n`,
      'utf8',
    );
    expect(errorCode(() => makeHarness({ paths: ambiguousPaths }))).toBe('ingress_corrupt');
  });
  it('refuses to promote an owner-bound ingress temporary until its exact vnode is fsynced', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    let temporaryPath: string | undefined;
    let temporaryDescriptor: number | undefined;
    const originalOpen = fs.openSync.bind(fs);
    const originalFsync = fs.fsyncSync.bind(fs);
    const originalUnlink = fs.unlinkSync.bind(fs);
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
      const descriptor = originalOpen(target, flags, mode);
      if (String(target).includes('.ingress-v1-')) {
        temporaryPath = String(target);
        temporaryDescriptor = descriptor;
      }
      return descriptor;
    });
    const initialFsyncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation((descriptor) => {
      if (descriptor === temporaryDescriptor)
        throw new Error('crash before ingress temporary fsync');
      return originalFsync(descriptor);
    });
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
      if (temporaryPath !== undefined && String(target) === temporaryPath) {
        throw new Error('SIGKILL retained ingress temporary');
      }
      return originalUnlink(target);
    });
    try {
      expect(() =>
        harness.coordinator.submit(
          request(harness.goalId, operationId, 'pause', 0),
          harness.issue('administrator', 'pause', operationId),
        ),
      ).toThrow(
        /crash before ingress temporary fsync|SIGKILL retained ingress temporary|durable write failed/,
      );
    } finally {
      openSpy.mockRestore();
      initialFsyncSpy.mockRestore();
      unlinkSpy.mockRestore();
    }
    expect(temporaryPath).toBeDefined();
    const canonicalPath = path.join(harness.paths.ingressInboxDir, '1.json');
    expect(fs.existsSync(canonicalPath)).toBe(false);
    expect(fs.existsSync(temporaryPath as string)).toBe(true);
    const temporaryStat = fs.lstatSync(temporaryPath as string, { bigint: true });
    let refused = false;
    const fsyncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation((descriptor) => {
      const stat = fs.fstatSync(descriptor, { bigint: true });
      if (stat.dev === temporaryStat.dev && stat.ino === temporaryStat.ino) {
        refused = true;
        throw new Error('unproven ingress temporary');
      }
      return originalFsync(descriptor);
    });
    try {
      expect(errorCode(() => makeHarness({ paths: harness.paths, goalId: harness.goalId }))).toBe(
        'ingress_corrupt',
      );
    } finally {
      fsyncSpy.mockRestore();
    }
    expect(refused).toBe(true);
    expect(fs.existsSync(canonicalPath)).toBe(false);
    expect(fs.existsSync(temporaryPath as string)).toBe(true);
  });

  it('re-fsyncs the journal-index directory before finalizing visible pending authority', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() });
    const indexPath = `${resolveGoalLockPath(harness.paths, harness.goalId)}.journals.json`;
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as Record<string, unknown>;
    const authorityPath = journalAuthorityPath(harness.paths, harness.goalId);
    const authority = JSON.parse(fs.readFileSync(authorityPath, 'utf8')) as {
      generation: number;
      indexHash: string;
      pendingGeneration: number | null;
      pendingIndexHash: string | null;
    };
    authority.pendingGeneration = authority.generation + 1;
    authority.pendingIndexHash = jsonHash(index);
    fs.writeFileSync(authorityPath, `${JSON.stringify(authority, null, 2)}\n`, 'utf8');

    const recovered = makeHarness({ paths: harness.paths, goalId: harness.goalId });
    const indexDirectoryStat = fs.lstatSync(path.dirname(indexPath), { bigint: true });
    const indexStat = fs.lstatSync(indexPath, { bigint: true });
    const originalFsync = fs.fsyncSync.bind(fs);
    const originalRead = fs.readFileSync.bind(fs);
    let indexRead = false;
    let refused = false;
    let matchingDirectoryFsyncs = 0;
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation((...args) => {
      const content = Reflect.apply(originalRead, fs, args);
      if (typeof args[0] === 'number') {
        const stat = fs.fstatSync(args[0], { bigint: true });
        if (stat.dev === indexStat.dev && stat.ino === indexStat.ino) indexRead = true;
      }
      return content;
    });
    const fsyncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation((descriptor) => {
      const stat = fs.fstatSync(descriptor, { bigint: true });
      if (indexRead && stat.dev === indexDirectoryStat.dev && stat.ino === indexDirectoryStat.ino) {
        matchingDirectoryFsyncs += 1;
        if (matchingDirectoryFsyncs === 1) {
          refused = true;
          throw new Error('unproven journal index directory');
        }
      }
      return originalFsync(descriptor);
    });
    try {
      expect(errorCode(() => recovered.coordinator.recoverGoal(harness.goalId))).toBe(
        'journal_corrupt',
      );
    } finally {
      fsyncSpy.mockRestore();
      readSpy.mockRestore();
    }
    expect(indexRead).toBe(true);
    expect(refused).toBe(true);
    expect(matchingDirectoryFsyncs).toBe(1);
    expect(JSON.parse(fs.readFileSync(authorityPath, 'utf8'))).toMatchObject({
      pendingGeneration: authority.pendingGeneration,
      pendingIndexHash: authority.pendingIndexHash,
    });
  });

  it('rejects a structurally valid empty owner-ledger rollback against immutable authority history', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const worktreeId = `rollback-${operationId}`;
    const childPath = resolveWorktreePath(harness.paths, worktreeId);
    const content = worktreeContent(harness.goalId, worktreeId, 'owned');
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'prepare_worktree', 0),
      harness.issue('administrator', 'prepare_worktree', operationId),
    );
    harness.coordinator.drainGoal(harness.goalId, {
      plannerFor: () => (goal) => ({
        goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
        childWrites: [worktreeChildWrite(harness.paths, harness.goalId, worktreeId, content, null)],
        result: { ok: true },
      }),
    });

    const ledgerPath = path.join(harness.paths.locksDir, 'canonical-child-target-owners.json');
    const emptyLedger = {
      schemaVersion: 1,
      kind: 'canonical_child_target_owners',
      owners: [],
    };
    const authorityDir = path.join(harness.paths.baseDir, 'child-target-owners-authority');
    const receiptZero = fs.readdirSync(authorityDir).find((name) => name.startsWith('v1-0-'));
    expect(receiptZero).toBeDefined();
    const initialReceipt = JSON.parse(
      fs.readFileSync(path.join(authorityDir, receiptZero as string), 'utf8'),
    ) as { ledgerHash: string };
    fs.writeFileSync(ledgerPath, `${JSON.stringify(emptyLedger, null, 2)}\n`, 'utf8');
    fs.writeFileSync(
      path.join(authorityDir, 'head.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          kind: 'canonical_child_target_owners_authority',
          generation: 0,
          ledgerHash: initialReceipt.ledgerHash,
          pendingGeneration: null,
          pendingLedgerHash: null,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    fs.unlinkSync(childPath);

    expect(errorCode(() => makeHarness({ paths: harness.paths, goalId: 'goal-2' }))).toBe(
      'journal_corrupt',
    );
  });
  it('reserves an absent child target before exposing prepared journal authority', () => {
    let armed = true;
    const paths = makePaths();
    const first = makeHarness({
      paths,
      goalId: 'goal-a',
      crash: (point) => {
        if (armed && point === 'prepared_journal') {
          armed = false;
          throw new Error('prepared child reservation crash');
        }
      },
    });
    const operationId = randomUUID();
    const worktreeId = `reserved-${operationId}`;
    const firstContent = worktreeContent(first.goalId, worktreeId, 'first');
    first.coordinator.submit(
      request(first.goalId, operationId, 'prepare_worktree', 0),
      first.issue('administrator', 'prepare_worktree', operationId),
    );
    expect(() =>
      first.coordinator.drainGoal(first.goalId, {
        plannerFor: () => (goal) => ({
          goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
          childWrites: [worktreeChildWrite(paths, first.goalId, worktreeId, firstContent, null)],
          result: { ok: true },
        }),
      }),
    ).toThrow('prepared child reservation crash');

    const second = makeHarness({ paths, goalId: 'goal-b' });
    const secondOperationId = randomUUID();
    const secondContent = worktreeContent(second.goalId, worktreeId, 'second');
    second.coordinator.submit(
      request(second.goalId, secondOperationId, 'prepare_worktree', 0),
      second.issue('administrator', 'prepare_worktree', secondOperationId),
    );
    expect(
      errorCode(() =>
        second.coordinator.drainGoal(second.goalId, {
          plannerFor: () => (goal) => ({
            goal: { ...goal, revision: 1, updatedAt: new Date(START + 3_000).toISOString() },
            childWrites: [
              worktreeChildWrite(paths, second.goalId, worktreeId, secondContent, null),
            ],
            result: { ok: true },
          }),
        }),
      ),
    ).toBe('unsafe_child_write');

    const recovered = makeHarness({ paths, goalId: first.goalId });
    recovered.coordinator.recoverGoal(first.goalId);
    expect(fs.readFileSync(resolveWorktreePath(paths, worktreeId), 'utf8')).toBe(firstContent);
  });

  it('rejects coherent ingress state and inbox rollback against monotonic receipts', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() });

    const authorityDir = path.join(harness.paths.ingressDir, 'state-authority');
    const receiptZeroName = fs.readdirSync(authorityDir).find((name) => name.startsWith('v1-0-'));
    expect(receiptZeroName).toBeDefined();
    const receiptZero = JSON.parse(
      fs.readFileSync(path.join(authorityDir, receiptZeroName as string), 'utf8'),
    ) as { stateHash: string };
    const state = JSON.parse(fs.readFileSync(harness.paths.ingressStateFile, 'utf8')) as Record<
      string,
      unknown
    >;
    state.nextIngressSeq = '1';
    state.highWatermark = '0';
    state.reservedIngressSeq = null;
    fs.writeFileSync(harness.paths.ingressStateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    for (const name of fs.readdirSync(harness.paths.ingressInboxDir)) {
      fs.unlinkSync(path.join(harness.paths.ingressInboxDir, name));
    }
    fs.writeFileSync(
      path.join(authorityDir, 'head.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          kind: 'mutation_ingress_state_authority',
          generation: 0,
          stateHash: receiptZero.stateHash,
          pendingGeneration: null,
          pendingStateHash: null,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    expect(errorCode(() => makeHarness({ paths: harness.paths, goalId: harness.goalId }))).toBe(
      'ingress_corrupt',
    );
  });

  it.each(['receipt', 'head'] as const)(
    'recovers typed owner-authority %s temporaries and rejects unknown authority files',
    (boundary) => {
      const harness = makeHarness();
      const operationId = randomUUID();
      const worktreeId = `${boundary}-${operationId}`;
      const content = worktreeContent(harness.goalId, worktreeId, boundary);
      harness.coordinator.submit(
        request(harness.goalId, operationId, 'prepare_worktree', 0),
        harness.issue('administrator', 'prepare_worktree', operationId),
      );
      const originalRename = fs.renameSync.bind(fs);
      const originalUnlink = fs.unlinkSync.bind(fs);
      let armed = true;
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
        if (boundary === 'head' && armed && String(source).includes('.head-v1-')) {
          throw new Error('head publication crash');
        }
        return originalRename(source, destination);
      });
      const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
        const typed = boundary === 'receipt' ? '.receipt-' : '.head-v1-';
        if (armed && String(target).includes(typed)) {
          throw new Error(`${boundary} temporary retained by crash`);
        }
        return originalUnlink(target);
      });
      try {
        expect(() =>
          harness.coordinator.drainGoal(harness.goalId, {
            plannerFor: () => (goal) => ({
              goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
              childWrites: [
                worktreeChildWrite(harness.paths, harness.goalId, worktreeId, content, null),
              ],
              result: { ok: true },
            }),
          }),
        ).toThrow(/durable write failed|publication crash|temporary retained/);
      } finally {
        armed = false;
        renameSpy.mockRestore();
        unlinkSpy.mockRestore();
      }

      const authorityDir = path.join(harness.paths.baseDir, 'child-target-owners-authority');
      expect(fs.readdirSync(authorityDir).some((name) => name.startsWith(`.${boundary}`))).toBe(
        true,
      );
      const recovered = makeHarness({ paths: harness.paths, goalId: harness.goalId });
      expect(() =>
        recovered.coordinator.drainGoal(harness.goalId, {
          plannerFor: () => (goal) => ({
            goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
            childWrites: [
              worktreeChildWrite(harness.paths, harness.goalId, worktreeId, content, null),
            ],
            result: { ok: true },
          }),
        }),
      ).not.toThrow();
      expect(fs.readFileSync(resolveWorktreePath(harness.paths, worktreeId), 'utf8')).toBe(content);
      expect(fs.readdirSync(authorityDir).some((name) => name.endsWith('.tmp'))).toBe(false);

      fs.writeFileSync(path.join(authorityDir, '.unknown.tmp'), 'unknown', 'utf8');
      expect(errorCode(() => makeHarness({ paths: harness.paths, goalId: harness.goalId }))).toBe(
        'journal_corrupt',
      );
    },
  );
  it('rejects coherent ingress rollback after in-tree receipts are also rolled back', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    const authorityDir = path.join(harness.paths.ingressDir, 'state-authority');
    const zeroReceipt = fs
      .readdirSync(authorityDir)
      .find((name) => name.startsWith('v1-0-')) as string;
    const receipt = JSON.parse(fs.readFileSync(path.join(authorityDir, zeroReceipt), 'utf8')) as {
      stateHash: string;
    };
    const state = JSON.parse(fs.readFileSync(harness.paths.ingressStateFile, 'utf8')) as Record<
      string,
      unknown
    >;
    state.nextIngressSeq = '1';
    state.highWatermark = '0';
    state.reservedIngressSeq = null;
    fs.writeFileSync(harness.paths.ingressStateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    for (const name of fs.readdirSync(harness.paths.ingressInboxDir)) {
      fs.unlinkSync(path.join(harness.paths.ingressInboxDir, name));
    }
    for (const name of fs.readdirSync(authorityDir)) {
      if (name !== zeroReceipt) fs.rmSync(path.join(authorityDir, name), { recursive: true });
    }
    fs.writeFileSync(
      path.join(authorityDir, 'head.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          kind: 'mutation_ingress_state_authority',
          generation: 0,
          stateHash: receipt.stateHash,
          pendingGeneration: null,
          pendingStateHash: null,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    expect(errorCode(() => makeHarness({ paths: harness.paths, goalId: harness.goalId }))).toBe(
      'ingress_corrupt',
    );
  });

  it('rejects valid-empty child authority rollback while a prepared reservation is retained', () => {
    let armed = true;
    const harness = makeHarness({
      crash: (point) => {
        if (armed && point === 'prepared_journal') {
          armed = false;
          throw new Error('retained prepared reservation');
        }
      },
    });
    const operationId = randomUUID();
    const worktreeId = `prepared-rollback-${operationId}`;
    const content = worktreeContent(harness.goalId, worktreeId, 'prepared');
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'prepare_worktree', 0),
      harness.issue('administrator', 'prepare_worktree', operationId),
    );
    expect(() =>
      harness.coordinator.drainGoal(harness.goalId, {
        plannerFor: () => (goal) => ({
          goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
          childWrites: [
            worktreeChildWrite(harness.paths, harness.goalId, worktreeId, content, null),
          ],
          result: { ok: true },
        }),
      }),
    ).toThrow('retained prepared reservation');

    const authorityDir = path.join(harness.paths.baseDir, 'child-target-owners-authority');
    const zeroReceipt = fs
      .readdirSync(authorityDir)
      .find((name) => name.startsWith('v1-0-')) as string;
    const receipt = JSON.parse(fs.readFileSync(path.join(authorityDir, zeroReceipt), 'utf8')) as {
      ledgerHash: string;
    };
    fs.writeFileSync(
      path.join(harness.paths.locksDir, 'canonical-child-target-owners.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          kind: 'canonical_child_target_owners',
          owners: [],
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    for (const name of fs.readdirSync(authorityDir)) {
      if (name !== zeroReceipt && name !== 'reservations') {
        fs.rmSync(path.join(authorityDir, name), { recursive: true });
      }
    }
    fs.writeFileSync(
      path.join(authorityDir, 'head.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          kind: 'canonical_child_target_owners_authority',
          generation: 0,
          ledgerHash: receipt.ledgerHash,
          pendingGeneration: null,
          pendingLedgerHash: null,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    expect(errorCode(() => makeHarness({ paths: harness.paths, goalId: 'goal-b' }))).toBe(
      'journal_corrupt',
    );
  });

  it('recovers typed ingress authority residue and rejects unknown residue', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const actor = harness.issue('administrator', 'pause', operationId);
    const originalRename = fs.renameSync.bind(fs);
    const originalUnlink = fs.unlinkSync.bind(fs);
    let armed = true;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      if (armed && String(source).includes('.head-v1-')) {
        throw new Error('ingress authority head crash');
      }
      return originalRename(source, destination);
    });
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
      if (armed && String(target).includes('.head-v1-')) {
        throw new Error('ingress authority typed temp retained');
      }
      return originalUnlink(target);
    });
    try {
      expect(() =>
        harness.coordinator.submit(request(harness.goalId, operationId, 'pause', 0), actor),
      ).toThrow(/head crash|typed temp retained|durable write failed/);
    } finally {
      armed = false;
      renameSpy.mockRestore();
      unlinkSpy.mockRestore();
    }
    const recovered = makeHarness({ paths: harness.paths, goalId: harness.goalId });
    expect(
      recovered.coordinator.submit(request(harness.goalId, operationId, 'pause', 0), actor),
    ).toMatchObject({ ingressSeq: '1', deduplicated: false });
    const authorityDir = path.join(harness.paths.ingressDir, 'state-authority');
    expect(fs.readdirSync(authorityDir).some((name) => name.endsWith('.tmp'))).toBe(false);
    fs.writeFileSync(path.join(authorityDir, '.unknown.tmp'), 'unknown', 'utf8');
    expect(errorCode(() => makeHarness({ paths: harness.paths, goalId: harness.goalId }))).toBe(
      'ingress_corrupt',
    );
  });
  it('releases an operation-bound child fence when journal non-publication is authority-proven', () => {
    const paths = makePaths();
    let failPreparedPublication = true;
    const first = makeHarness({
      paths,
      goalId: 'goal-a',
      crash: (point) => {
        if (point === 'before_journal_descriptor_publish' && failPreparedPublication) {
          failPreparedPublication = false;
          throw new Error('prepared journal publication rejected');
        }
      },
    });
    const operationId = randomUUID();
    const worktreeId = `rejected-reservation-${operationId}`;
    const firstContent = worktreeContent(first.goalId, worktreeId, 'first');
    first.coordinator.submit(
      request(first.goalId, operationId, 'prepare_worktree', 0),
      first.issue('administrator', 'prepare_worktree', operationId),
    );
    expect(() =>
      first.coordinator.drainGoal(first.goalId, {
        plannerFor: () => (goal) => ({
          goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
          childWrites: [worktreeChildWrite(paths, first.goalId, worktreeId, firstContent, null)],
          result: { ok: true },
        }),
      }),
    ).toThrow('prepared journal publication rejected');

    const second = makeHarness({ paths, goalId: 'goal-b' });
    const secondOperationId = randomUUID();
    const secondContent = worktreeContent(second.goalId, worktreeId, 'second');
    second.coordinator.submit(
      request(second.goalId, secondOperationId, 'prepare_worktree', 0),
      second.issue('administrator', 'prepare_worktree', secondOperationId),
    );
    expect(
      outcomeFor(
        second.coordinator.drainGoal(second.goalId, {
          plannerFor: () => (goal) => ({
            goal: { ...goal, revision: 1, updatedAt: new Date(START + 3_000).toISOString() },
            childWrites: [
              worktreeChildWrite(paths, second.goalId, worktreeId, secondContent, null),
            ],
            result: { ok: true },
          }),
        }),
        secondOperationId,
      ),
    ).toMatchObject({
      status: 'committed',
      committedRevision: 1,
    });
  });
  it('recovers a typed ingress authority receipt temporary after publication crash', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const actor = harness.issue('administrator', 'pause', operationId);
    const originalUnlink = fs.unlinkSync.bind(fs);
    let armed = true;
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
      if (armed && String(target).includes('.receipt-')) {
        throw new Error('ingress authority receipt temp retained');
      }
      return originalUnlink(target);
    });
    try {
      expect(() =>
        harness.coordinator.submit(request(harness.goalId, operationId, 'pause', 0), actor),
      ).toThrow(/receipt temp retained|durable write failed/);
    } finally {
      armed = false;
      unlinkSpy.mockRestore();
    }
    const recovered = makeHarness({ paths: harness.paths, goalId: harness.goalId });
    expect(
      recovered.coordinator.submit(request(harness.goalId, operationId, 'pause', 0), actor),
    ).toMatchObject({ ingressSeq: '1', deduplicated: false });
    for (const directory of [
      path.join(harness.paths.ingressDir, 'state-authority'),
      path.join(harness.paths.baseDir, 'ingress-state-anchor'),
    ]) {
      expect(fs.readdirSync(directory).some((name) => name.endsWith('.tmp'))).toBe(false);
    }
  });
  it('rejects changed target reuse and cross-Goal claims after SIGKILL at child target reservation', async () => {
    const harness = makeHarness();
    const committedOperationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, committedOperationId, 'pause', 0),
      harness.issue('administrator', 'pause', committedOperationId),
    );
    harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner('paused') });
    const rejectedOperationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, rejectedOperationId, 'resume', 0),
      harness.issue('administrator', 'resume', rejectedOperationId),
    );
    expect(
      outcomeFor(
        harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner('open') }),
        rejectedOperationId,
      ).status,
    ).toBe('rejected');
    const operationId = randomUUID();
    const firstId = `first-${operationId}`;
    const secondId = `second-${operationId}`;
    const firstContent = worktreeContent(harness.goalId, firstId, 'first');
    const secondContent = worktreeContent(harness.goalId, secondId, 'second');
    const crash = await spawnChildTargetsReservedCrash(
      harness.paths,
      harness.goalId,
      operationId,
      firstId,
      firstContent,
      1,
      'record_worktree',
      'open',
    );
    expect(crash).toMatchObject({ code: null, signal: 'SIGKILL' });
    const restarted = makeHarness({
      paths: harness.paths,
      goalId: harness.goalId,
    });
    let selectedId = secondId;
    let selectedContent = secondContent;
    const exactPlanner: MutationPlanner = (goal) => ({
      goal: { ...goal, revision: 2, updatedAt: new Date(START + 2_000).toISOString() },
      childWrites: [
        worktreeChildWrite(harness.paths, harness.goalId, selectedId, selectedContent, null),
      ],
      result: { ok: true },
    });

    expect(
      errorCode(() =>
        restarted.coordinator.drainGoal(harness.goalId, { plannerFor: () => exactPlanner }),
      ),
    ).toBe('unsafe_child_write');
    expect(fs.existsSync(resolveWorktreePath(harness.paths, secondId))).toBe(false);
    const otherGoal = makeHarness({
      paths: harness.paths,
      goalId: 'goal-after-child-target-reservation-crash',
    });
    const otherOperationId = randomUUID();
    const otherContent = worktreeContent(otherGoal.goalId, firstId, 'other-goal');
    otherGoal.coordinator.submit(
      request(otherGoal.goalId, otherOperationId, 'prepare_worktree', 0),
      otherGoal.issue('administrator', 'prepare_worktree', otherOperationId),
    );
    expect(
      errorCode(() =>
        otherGoal.coordinator.drainGoal(otherGoal.goalId, {
          plannerFor: () => (goal) => ({
            goal: {
              ...goal,
              revision: 1,
              updatedAt: new Date(START + 3_000).toISOString(),
            },
            childWrites: [
              worktreeChildWrite(harness.paths, otherGoal.goalId, firstId, otherContent, null),
            ],
            result: { ok: true },
          }),
        }),
      ),
    ).toBe('unsafe_child_write');
    expect(fs.existsSync(resolveWorktreePath(harness.paths, firstId))).toBe(false);
    selectedId = firstId;
    selectedContent = firstContent;

    expect(
      outcomeFor(
        restarted.coordinator.drainGoal(harness.goalId, { plannerFor: () => exactPlanner }),
        operationId,
      ).status,
    ).toBe('committed');
  });
  it('recovers a stale reserved-target Goal lock with tombstone ingress history', async () => {
    let armed = true;
    const tombstoneHarness = makeHarness({
      crash: (point) => {
        if (armed && point === 'ingress_reserved') {
          armed = false;
          throw new Error('reserve tombstone history');
        }
      },
    });
    const tombstoneOperationId = randomUUID();
    expect(() =>
      tombstoneHarness.coordinator.submit(
        request(tombstoneHarness.goalId, tombstoneOperationId, 'pause', 0),
        tombstoneHarness.issue('administrator', 'pause', tombstoneOperationId),
      ),
    ).toThrow('reserve tombstone history');

    const harness = makeHarness({
      paths: tombstoneHarness.paths,
      goalId: tombstoneHarness.goalId,
    });
    expect(
      JSON.parse(fs.readFileSync(path.join(harness.paths.ingressInboxDir, '1.json'), 'utf8')),
    ).toMatchObject({
      kind: 'ingress_tombstone',
      ingressSeq: '1',
    });
    const operationId = randomUUID();
    const worktreeId = `tombstone-reservation-${operationId}`;
    const content = worktreeContent(harness.goalId, worktreeId, 'reserved');
    const crash = await spawnChildTargetsReservedCrash(
      harness.paths,
      harness.goalId,
      operationId,
      worktreeId,
      content,
    );
    expect(crash).toMatchObject({ code: null, signal: 'SIGKILL' });

    const restarted = makeHarness({
      paths: harness.paths,
      goalId: harness.goalId,
    });
    expect(
      outcomeFor(
        restarted.coordinator.drainGoal(harness.goalId, {
          plannerFor: () => (goal) => ({
            goal: {
              ...goal,
              revision: 1,
              updatedAt: new Date(START + 2_000).toISOString(),
            },
            childWrites: [
              worktreeChildWrite(harness.paths, harness.goalId, worktreeId, content, null),
            ],
            result: { ok: true },
          }),
        }),
        operationId,
      ).status,
    ).toBe('committed');
  });

  it('rejects a substituted immutable plan after SIGKILL retained its child reservation', async () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const worktreeId = `substituted-plan-${operationId}`;
    const content = worktreeContent(harness.goalId, worktreeId, 'same-child');
    const crash = await spawnChildTargetsReservedCrash(
      harness.paths,
      harness.goalId,
      operationId,
      worktreeId,
      content,
    );
    expect(crash).toMatchObject({ code: null, signal: 'SIGKILL' });

    const restarted = makeHarness({ paths: harness.paths, goalId: harness.goalId });
    expect(
      errorCode(() =>
        restarted.coordinator.drainGoal(harness.goalId, {
          plannerFor: () => (goal) => ({
            goal: {
              ...goal,
              revision: 1,
              updatedAt: new Date(START + 2_000).toISOString(),
            },
            childWrites: [
              worktreeChildWrite(harness.paths, harness.goalId, worktreeId, content, null),
            ],
            result: { substituted: true },
            event: { type: 'substituted_event' },
          }),
        }),
      ),
    ).toBe('unsafe_child_write');
    expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(0);
    expect(fs.existsSync(resolveGoalJournalPath(harness.paths, harness.goalId, operationId))).toBe(
      false,
    );
    expect(fs.existsSync(resolveWorktreePath(harness.paths, worktreeId))).toBe(false);
  });
  it('reclaims SIGKILL Goal locks at prepared, finalized, and releasing reservation boundaries', async () => {
    for (const boundary of [
      { point: 'prepared_journal' as const, state: 'finalized', forceFailure: false },
      { point: 'child_targets_finalized' as const, state: 'finalized', forceFailure: false },
      { point: 'child_targets_finalize_pending' as const, state: 'reserved', forceFailure: false },
      { point: 'child_targets_releasing' as const, state: 'releasing', forceFailure: true },
    ]) {
      const harness = makeHarness();
      const operationId = randomUUID();
      const worktreeId = `${boundary.point}-${operationId}`;
      const content = worktreeContent(harness.goalId, worktreeId, boundary.point);
      const crash = await spawnChildTargetsReservedCrash(
        harness.paths,
        harness.goalId,
        operationId,
        worktreeId,
        content,
        0,
        'prepare_worktree',
        'paused',
        boundary.point,
        boundary.forceFailure,
      );
      expect(crash).toMatchObject({ code: null, signal: 'SIGKILL' });

      const goalLock = resolveGoalLockPath(harness.paths, harness.goalId);
      expect(fs.existsSync(goalLock)).toBe(true);
      const reservationsDirectory = path.join(
        harness.paths.baseDir,
        'child-target-owners-authority',
        'reservations',
      );
      const reservationName = fs
        .readdirSync(reservationsDirectory)
        .find((name) => name.endsWith('.json')) as string;
      expect(
        JSON.parse(fs.readFileSync(path.join(reservationsDirectory, reservationName), 'utf8')),
      ).toMatchObject({
        operationId,
        goalId: harness.goalId,
        state: boundary.state,
      });
      const journalPath = resolveGoalJournalPath(harness.paths, harness.goalId, operationId);
      if (boundary.state === 'releasing') {
        expect(fs.existsSync(journalPath)).toBe(false);
      } else {
        expect(JSON.parse(fs.readFileSync(journalPath, 'utf8'))).toMatchObject({
          operationId,
          goalId: harness.goalId,
          state: 'prepared',
        });
      }

      const restarted = makeHarness({ paths: harness.paths, goalId: harness.goalId });
      expect(fs.existsSync(goalLock)).toBe(false);
      restarted.coordinator.recoverGoal(harness.goalId);
      if (readGoalRecord(harness.paths, harness.goalId)?.revision === 0) {
        restarted.coordinator.drainGoal(harness.goalId, {
          plannerFor: () => (goal) => ({
            goal: {
              ...goal,
              revision: 1,
              updatedAt: new Date(START + 2_000).toISOString(),
            },
            childWrites: [
              worktreeChildWrite(harness.paths, harness.goalId, worktreeId, content, null),
            ],
            result: { ok: true },
          }),
        });
      }
      expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(1);
      expect(fs.readFileSync(resolveWorktreePath(harness.paths, worktreeId), 'utf8')).toBe(content);
      expect(fs.readdirSync(reservationsDirectory)).toEqual([]);
    }
  });

  it('reclaims SIGKILL Goal locks from exact typed reservation, head, and receipt publications', async () => {
    for (const point of [
      'child_target_reservation_temporary',
      'child_authority_head_temporary',
      'child_authority_receipt_temporary',
    ] as const) {
      const harness = makeHarness();
      const operationId = randomUUID();
      const worktreeId = `${point}-${operationId}`;
      const content = worktreeContent(harness.goalId, worktreeId, point);
      const crash = await spawnChildTargetsReservedCrash(
        harness.paths,
        harness.goalId,
        operationId,
        worktreeId,
        content,
        0,
        'prepare_worktree',
        'paused',
        point,
        false,
        point === 'child_authority_head_temporary'
          ? 3
          : point === 'child_authority_receipt_temporary'
            ? 2
            : 1,
      );
      expect(crash).toMatchObject({ code: null, signal: 'SIGKILL' });
      expect(fs.existsSync(resolveGoalLockPath(harness.paths, harness.goalId))).toBe(true);

      const authorityDirectory = path.join(harness.paths.baseDir, 'child-target-owners-authority');
      const reservationsDirectory = path.join(authorityDirectory, 'reservations');
      const typedNames = [
        ...fs.readdirSync(authorityDirectory).filter((name) => name.endsWith('.tmp')),
        ...fs.readdirSync(reservationsDirectory).filter((name) => name.endsWith('.tmp')),
      ];
      const authorityHead = JSON.parse(
        fs.readFileSync(path.join(authorityDirectory, 'head.json'), 'utf8'),
      );
      if (point === 'child_authority_head_temporary') {
        expect(authorityHead).toMatchObject({
          pendingGeneration: null,
          pendingLedgerHash: null,
        });
      } else {
        expect(authorityHead).toMatchObject({
          pendingGeneration: expect.any(Number),
          pendingLedgerHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        });
      }
      expect(typedNames).toHaveLength(1);
      if (point === 'child_target_reservation_temporary') {
        expect(typedNames[0]).toContain('-reserved-v1-');
      } else if (point === 'child_authority_head_temporary') {
        expect(typedNames[0]).toContain('.head-v1-');
      } else {
        expect(typedNames[0]).toContain('.receipt-');
      }

      const restarted = makeHarness({ paths: harness.paths, goalId: harness.goalId });
      restarted.coordinator.recoverGoal(harness.goalId);
      restarted.coordinator.drainGoal(harness.goalId, {
        plannerFor: () => (goal) => ({
          goal: {
            ...goal,
            revision: 1,
            updatedAt: new Date(START + 2_000).toISOString(),
          },
          childWrites: [
            worktreeChildWrite(harness.paths, harness.goalId, worktreeId, content, null),
          ],
          result: { ok: true },
        }),
      });
      expect(fs.existsSync(resolveGoalLockPath(harness.paths, harness.goalId))).toBe(false);
      expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(1);
      expect(fs.readFileSync(resolveWorktreePath(harness.paths, worktreeId), 'utf8')).toBe(content);
      expect([
        ...fs.readdirSync(authorityDirectory).filter((name) => name.endsWith('.tmp')),
        ...fs.readdirSync(reservationsDirectory).filter((name) => name.endsWith('.tmp')),
      ]).toEqual([]);
    }
  });

  it('recovers terminal reservation removal after SIGKILL with every canonical Goal locked', async () => {
    const paths = makePaths();
    const harness = makeHarness({ paths, goalId: 'terminal-removal-a' });
    makeHarness({ paths, goalId: 'terminal-removal-b' });
    const operationId = randomUUID();
    const worktreeId = `terminal-removal-${operationId}`;
    const content = worktreeContent(harness.goalId, worktreeId, 'committed');
    const crash = await spawnChildTargetsReservedCrash(
      paths,
      harness.goalId,
      operationId,
      worktreeId,
      content,
      0,
      'prepare_worktree',
      'paused',
      'child_target_reservation_removed',
    );
    expect(crash).toMatchObject({ code: null, signal: 'SIGKILL' });
    const authorityDirectory = path.join(paths.baseDir, 'child-target-owners-authority');
    expect(
      JSON.parse(fs.readFileSync(path.join(authorityDirectory, 'head.json'), 'utf8')),
    ).toMatchObject({
      pendingGeneration: expect.any(Number),
      pendingLedgerHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(fs.readdirSync(path.join(authorityDirectory, 'reservations'))).toEqual([]);

    const goalIds = ['terminal-removal-a', 'terminal-removal-b'];
    const openSync = fs.openSync.bind(fs);
    let observedGlobalRecovery = false;
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
      if (
        path.resolve(String(target)) === path.resolve(path.join(authorityDirectory, 'head.json')) &&
        goalIds.every((goalId) => fs.existsSync(resolveGoalLockPath(paths, goalId)))
      ) {
        observedGlobalRecovery = true;
      }
      return openSync(target, flags, mode);
    });
    try {
      expect(() => makeHarness({ paths, goalId: harness.goalId })).not.toThrow();
    } finally {
      openSpy.mockRestore();
    }
    expect(observedGlobalRecovery).toBe(true);
    expect(readGoalRecord(paths, harness.goalId)?.revision).toBe(1);
    expect(
      JSON.parse(fs.readFileSync(path.join(authorityDirectory, 'head.json'), 'utf8')),
    ).toMatchObject({ pendingGeneration: null, pendingLedgerHash: null });
  });
  it('rejects substituted typed child authority and unknown residue under a stale Goal lock', async () => {
    for (const residue of ['substituted', 'unknown'] as const) {
      const harness = makeHarness();
      const operationId = randomUUID();
      const worktreeId = `${residue}-${operationId}`;
      const content = worktreeContent(harness.goalId, worktreeId, residue);
      const crash = await spawnChildTargetsReservedCrash(
        harness.paths,
        harness.goalId,
        operationId,
        worktreeId,
        content,
        0,
        'prepare_worktree',
        'paused',
        'child_target_reservation_temporary',
      );
      expect(crash).toMatchObject({ code: null, signal: 'SIGKILL' });

      const reservationsDirectory = path.join(
        harness.paths.baseDir,
        'child-target-owners-authority',
        'reservations',
      );
      const temporaryName = fs
        .readdirSync(reservationsDirectory)
        .find((name) => name.endsWith('.tmp')) as string;
      const temporaryPath = path.join(reservationsDirectory, temporaryName);
      if (residue === 'unknown') {
        fs.writeFileSync(path.join(reservationsDirectory, 'unknown-residue'), 'unknown', 'utf8');
        expect(
          errorCode(() =>
            makeHarness({
              paths: harness.paths,
              goalId: harness.goalId,
            }),
          ),
        ).toBe('journal_corrupt');
        continue;
      }

      const reservation = JSON.parse(fs.readFileSync(temporaryPath, 'utf8')) as {
        targets: Array<{ previousHash: string | null }>;
      };
      reservation.targets[0].previousHash = 'f'.repeat(64);
      const substitutedContent = `${JSON.stringify(reservation, null, 2)}\n`;
      const substitutedName = temporaryName.replace(
        /[0-9a-f]{64}\.tmp$/,
        `${sha256(substitutedContent)}.tmp`,
      );
      fs.writeFileSync(temporaryPath, substitutedContent, 'utf8');
      fs.renameSync(temporaryPath, path.join(reservationsDirectory, substitutedName));
      expect(
        errorCode(() =>
          makeHarness({
            paths: harness.paths,
            goalId: harness.goalId,
          }),
        ),
      ).toBe('journal_corrupt');
    }
  });

  it('re-proves idempotent child publication durability after SIGKILL before parent fsync', async () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const worktreeId = `unflushed-${operationId}`;
    const content = worktreeContent(harness.goalId, worktreeId, 'unflushed');
    const crash = await spawnChildTargetsReservedCrash(
      harness.paths,
      harness.goalId,
      operationId,
      worktreeId,
      content,
      0,
      'prepare_worktree',
      'paused',
      'child_publication_unflushed',
    );
    expect(crash).toMatchObject({ code: null, signal: 'SIGKILL' });
    expect(fs.existsSync(resolveGoalLockPath(harness.paths, harness.goalId))).toBe(true);
    expect(fs.readFileSync(resolveWorktreePath(harness.paths, worktreeId), 'utf8')).toBe(content);
    expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(0);
    expect(
      JSON.parse(
        fs.readFileSync(resolveGoalJournalPath(harness.paths, harness.goalId, operationId), 'utf8'),
      ),
    ).toMatchObject({ operationId, state: 'prepared' });

    const restarted = makeHarness({ paths: harness.paths, goalId: harness.goalId });
    restarted.coordinator.recoverGoal(harness.goalId);
    expect(fs.existsSync(resolveGoalLockPath(harness.paths, harness.goalId))).toBe(false);
    expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(1);
    expect(fs.readFileSync(resolveWorktreePath(harness.paths, worktreeId), 'utf8')).toBe(content);
  });

  it('cleans typed existing-child sidecars and fsyncs the parent after pre-fsync SIGKILL', async () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const worktreeId = `idempotent-parent-fsync-${operationId}`;
    const previousContent = worktreeContent(harness.goalId, worktreeId, 'previous');
    const content = worktreeContent(harness.goalId, worktreeId, 'published');
    fs.writeFileSync(resolveWorktreePath(harness.paths, worktreeId), previousContent, 'utf8');
    const crash = await spawnChildTargetsReservedCrash(
      harness.paths,
      harness.goalId,
      operationId,
      worktreeId,
      content,
      0,
      'prepare_worktree',
      'paused',
      'child_publication_unflushed',
      false,
      1,
      previousContent,
    );
    expect(crash).toMatchObject({ code: null, signal: 'SIGKILL' });
    expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(0);
    expect(fs.readFileSync(resolveWorktreePath(harness.paths, worktreeId), 'utf8')).toBe(content);
    expect(
      fs.readdirSync(harness.paths.worktreesDir).filter((name) => name.startsWith('.childtxn-v1-')),
    ).toHaveLength(1);

    const parentStat = fs.statSync(harness.paths.worktreesDir);
    const fsyncSync = fs.fsyncSync.bind(fs);
    let parentFsynced = false;
    const fsyncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation((descriptor) => {
      const stat = fs.fstatSync(descriptor);
      if (stat.isDirectory() && stat.dev === parentStat.dev && stat.ino === parentStat.ino) {
        parentFsynced = true;
      }
      return fsyncSync(descriptor);
    });
    try {
      const restarted = makeHarness({ paths: harness.paths, goalId: harness.goalId });
      restarted.coordinator.recoverGoal(harness.goalId);
    } finally {
      fsyncSpy.mockRestore();
    }
    expect(parentFsynced).toBe(true);
    expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(1);
    expect(
      fs.readdirSync(harness.paths.worktreesDir).filter((name) => name.startsWith('.childtxn-v1-')),
    ).toEqual([]);
  });

  it.each(['unknown', 'substituted'] as const)(
    'rejects %s typed existing-child sidecar residue',
    async (kind) => {
      const harness = makeHarness();
      const operationId = randomUUID();
      const worktreeId = `${kind}-sidecar-${operationId}`;
      const previousContent = worktreeContent(harness.goalId, worktreeId, 'previous');
      const content = worktreeContent(harness.goalId, worktreeId, 'published');
      fs.writeFileSync(resolveWorktreePath(harness.paths, worktreeId), previousContent, 'utf8');
      const crash = await spawnChildTargetsReservedCrash(
        harness.paths,
        harness.goalId,
        operationId,
        worktreeId,
        content,
        0,
        'prepare_worktree',
        'paused',
        'child_publication_unflushed',
        false,
        1,
        previousContent,
      );
      expect(crash).toMatchObject({ code: null, signal: 'SIGKILL' });
      const sidecarName = fs
        .readdirSync(harness.paths.worktreesDir)
        .find((name) => name.startsWith('.childtxn-v1-')) as string;
      const sidecarPath = path.join(harness.paths.worktreesDir, sidecarName);
      if (kind === 'substituted') {
        fs.writeFileSync(sidecarPath, `${previousContent}substituted`, 'utf8');
      } else {
        fs.renameSync(
          sidecarPath,
          path.join(
            harness.paths.worktreesDir,
            sidecarName.replace(sha256(previousContent), 'f'.repeat(64)),
          ),
        );
      }
      expect(
        errorCode(() => {
          const restarted = makeHarness({
            paths: harness.paths,
            goalId: harness.goalId,
          });
          restarted.coordinator.recoverGoal(harness.goalId);
        }),
      ).toBe('journal_corrupt');
    },
  );
  it('releases a retained pre-journal reservation immediately on generic rejection', () => {
    let armed = true;
    const harness = makeHarness({
      crash: (point) => {
        if (armed && point === 'child_targets_reserved') {
          armed = false;
          throw new Error('retain reservation before rejection');
        }
      },
    });
    const operationId = randomUUID();
    const worktreeId = `generic-rejection-${operationId}`;
    const content = worktreeContent(harness.goalId, worktreeId, 'first-goal');
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'prepare_worktree', 0),
      harness.issue('administrator', 'prepare_worktree', operationId),
    );
    expect(() =>
      harness.coordinator.drainGoal(harness.goalId, {
        plannerFor: () => (goal) => ({
          goal: {
            ...goal,
            revision: 1,
            updatedAt: new Date(START + 2_000).toISOString(),
          },
          childWrites: [
            worktreeChildWrite(harness.paths, harness.goalId, worktreeId, content, null),
          ],
          result: { ok: true },
        }),
      }),
    ).toThrow('retain reservation before rejection');

    harness.authority.revokeBeforeGeneration(harness.goalId, 'administrator', 'administrator-1', 2);
    expect(
      outcomeFor(
        harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner('paused') }),
        operationId,
      ).status,
    ).toBe('rejected');
    const reservationsDir = path.join(
      harness.paths.baseDir,
      'child-target-owners-authority',
      'reservations',
    );
    expect(fs.readdirSync(reservationsDir)).toEqual([]);

    const otherGoalId = `generic-rejection-other-${operationId}`;
    bootstrapGoalRecord(harness.paths, initialGoal(otherGoalId));
    const otherOperationId = randomUUID();
    const actor = harness.authority.issue({
      issuer: 'api-service',
      actorKind: 'administrator',
      principalId: 'administrator-other',
      bindingGeneration: 1,
      goalId: otherGoalId,
      allowedOperation: 'prepare_worktree',
      operationId: otherOperationId,
      ttlMs: 60_000,
    });
    harness.coordinator.submit(
      request(otherGoalId, otherOperationId, 'prepare_worktree', 0),
      actor,
    );
    const otherContent = worktreeContent(otherGoalId, worktreeId, 'other-goal', TEST_REPOSITORY_ID);
    const currentRepository = readRepositoryRecord(harness.paths, TEST_REPOSITORY_ID)!;
    const otherRepository = buildRepositoryRecord(
      {
        repositoryId: TEST_REPOSITORY_ID,
        gitTopLevel: TEST_GIT_TOP_LEVEL,
        gitCommonDir: TEST_GIT_COMMON_DIR,
        repositoryInstanceId: TEST_REPOSITORY_INSTANCE_ID,
        repositoryAnchorDev: TEST_REPOSITORY_ANCHOR_DEV,
        repositoryAnchorIno: TEST_REPOSITORY_ANCHOR_INO,
        baseSha: TEST_BASE_SHA,
      },
      {
        goalId: otherGoalId,
        taskId: TEST_TASK_ID,
        baseSha: TEST_BASE_SHA,
        registeredAt: new Date(START + 3_000).toISOString(),
      },
      currentRepository.registeredAt,
      currentRepository,
    );
    expect(
      outcomeFor(
        harness.coordinator.drainGoal(otherGoalId, {
          plannerFor: () => (goal) => ({
            goal: {
              ...goal,
              revision: 1,
              updatedAt: new Date(START + 3_000).toISOString(),
            },
            childWrites: [
              buildRepositoryChildWrite(otherRepository, currentRepository, otherGoalId),
              worktreeChildWrite(harness.paths, otherGoalId, worktreeId, otherContent, null),
            ],
            result: { ok: true },
          }),
        }),
        otherOperationId,
      ).status,
    ).toBe('committed');
  });

  it('serializes cross-Goal rejection release against a concurrent reservation generation', () => {
    let armed = true;
    const paths = makePaths();
    const first = makeHarness({
      paths,
      goalId: 'global-release-goal-a',
      crash: (point) => {
        if (armed && point === 'child_targets_reserved') {
          armed = false;
          throw new Error('retain global release reservation');
        }
      },
    });
    const firstOperationId = randomUUID();
    const firstTarget = `global-a-${firstOperationId}`;
    const firstContent = worktreeContent(first.goalId, firstTarget, 'first');
    first.coordinator.submit(
      request(first.goalId, firstOperationId, 'prepare_worktree', 0),
      first.issue('administrator', 'prepare_worktree', firstOperationId),
    );
    expect(() =>
      first.coordinator.drainGoal(first.goalId, {
        plannerFor: () => (goal) => ({
          goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
          childWrites: [worktreeChildWrite(paths, first.goalId, firstTarget, firstContent, null)],
          result: { ok: true },
        }),
      }),
    ).toThrow('retain global release reservation');
    first.authority.revokeBeforeGeneration(first.goalId, 'administrator', 'administrator-1', 2);

    const second = makeHarness({ paths, goalId: 'global-release-goal-b' });
    const secondOperationId = randomUUID();
    const secondTarget = `global-b-${secondOperationId}`;
    const secondContent = worktreeContent(second.goalId, secondTarget, 'second');
    second.coordinator.submit(
      request(second.goalId, secondOperationId, 'prepare_worktree', 0),
      second.issue('administrator', 'prepare_worktree', secondOperationId),
    );
    const originalWrite = fs.writeFileSync.bind(fs);
    let synchronized = false;
    let concurrentFailure: unknown;
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((target, data, options) => {
      const result = originalWrite(target, data, options);
      if (
        !synchronized &&
        typeof data === 'string' &&
        data.includes('"canonical_child_target_owners_authority"') &&
        data.includes('"pendingGeneration":')
      ) {
        synchronized = true;
        try {
          second.coordinator.drainGoal(second.goalId, {
            plannerFor: () => (goal) => ({
              goal: { ...goal, revision: 1, updatedAt: new Date(START + 3_000).toISOString() },
              childWrites: [
                worktreeChildWrite(paths, second.goalId, secondTarget, secondContent, null),
              ],
              result: { ok: true },
            }),
          });
        } catch (error) {
          concurrentFailure = error;
        }
      }
      return result;
    });
    try {
      expect(
        outcomeFor(
          first.coordinator.drainGoal(first.goalId, { plannerFor: () => planner() }),
          firstOperationId,
        ).status,
      ).toBe('rejected');
    } finally {
      writeSpy.mockRestore();
    }
    expect(synchronized).toBe(true);
    expect(String(concurrentFailure)).toMatch(
      /temporary is still owned by the active writer|canonical store lock.*held by live owner/i,
    );
    expect(
      outcomeFor(
        second.coordinator.drainGoal(second.goalId, {
          plannerFor: () => (goal) => ({
            goal: { ...goal, revision: 1, updatedAt: new Date(START + 3_000).toISOString() },
            childWrites: [
              worktreeChildWrite(paths, second.goalId, secondTarget, secondContent, null),
            ],
            result: { ok: true },
          }),
        }),
        secondOperationId,
      ).status,
    ).toBe('committed');

    const authorityDir = path.join(paths.baseDir, 'child-target-owners-authority');
    const generations = fs
      .readdirSync(authorityDir)
      .map((name) => /^v1-(\d+)-[0-9a-f]{64}\.json$/.exec(name))
      .filter((match): match is RegExpExecArray => match !== null)
      .map((match) => Number(match[1]))
      .sort((left, right) => left - right);
    expect(generations.every((generation, index) => generation === index)).toBe(true);
    expect(fs.readdirSync(authorityDir).some((name) => name.endsWith('.tmp'))).toBe(false);
  });

  it('recovers an exact retained pending child-owner rollback head and rejects substitution', () => {
    for (const substituted of [false, true]) {
      const harness = makeHarness();
      const authorityDir = path.join(harness.paths.baseDir, 'child-target-owners-authority');
      const headPath = path.join(authorityDir, 'head.json');
      const head = JSON.parse(fs.readFileSync(headPath, 'utf8')) as {
        generation: number;
        ledgerHash: string;
        pendingGeneration: number | null;
        pendingLedgerHash: string | null;
      };
      const rollback = {
        ...head,
        ledgerHash: substituted ? 'f'.repeat(64) : head.ledgerHash,
        pendingGeneration: null,
        pendingLedgerHash: null,
      };
      head.pendingGeneration = head.generation + 1;
      head.pendingLedgerHash = 'e'.repeat(64);
      fs.writeFileSync(headPath, `${JSON.stringify(head, null, 2)}\n`, 'utf8');
      const rollbackContent = `${JSON.stringify(rollback, null, 2)}\n`;
      const temporaryPath = path.join(
        authorityDir,
        `.head-v1-${'a'.repeat(32)}-${'b'.repeat(32)}-${sha256(rollbackContent)}.tmp`,
      );
      fs.writeFileSync(temporaryPath, rollbackContent, 'utf8');

      if (substituted) {
        expect(
          errorCode(() =>
            makeHarness({
              paths: harness.paths,
              goalId: harness.goalId,
            }),
          ),
        ).toBe('journal_corrupt');
        expect(fs.existsSync(temporaryPath)).toBe(true);
      } else {
        expect(() =>
          makeHarness({
            paths: harness.paths,
            goalId: harness.goalId,
          }),
        ).not.toThrow();
        expect(JSON.parse(fs.readFileSync(headPath, 'utf8'))).toMatchObject({
          generation: rollback.generation,
          ledgerHash: rollback.ledgerHash,
          pendingGeneration: null,
          pendingLedgerHash: null,
        });
        expect(fs.existsSync(temporaryPath)).toBe(false);
      }
    }
  });
  it('reconciles two reservation Goals only while holding each matching Goal lock', () => {
    const paths = makePaths();
    const goalIds = ['constructor-filter-goal-a', 'constructor-filter-goal-b'];
    for (const goalId of goalIds) {
      let armed = true;
      const harness = makeHarness({
        paths,
        goalId,
        crash: (point) => {
          if (armed && point === 'child_targets_reserved') {
            armed = false;
            throw new Error(`retain ${goalId}`);
          }
        },
      });
      const operationId = randomUUID();
      const worktreeId = `${goalId}-${operationId}`;
      const content = worktreeContent(goalId, worktreeId, 'reserved');
      harness.coordinator.submit(
        request(goalId, operationId, 'prepare_worktree', 0),
        harness.issue('administrator', 'prepare_worktree', operationId),
      );
      expect(() =>
        harness.coordinator.drainGoal(goalId, {
          plannerFor: () => (goal) => ({
            goal: {
              ...goal,
              revision: 1,
              updatedAt: new Date(START + 2_000).toISOString(),
            },
            childWrites: [worktreeChildWrite(paths, goalId, worktreeId, content, null)],
            result: { ok: true },
          }),
        }),
      ).toThrow(`retain ${goalId}`);
    }

    const reservationDirectory = path.join(
      paths.baseDir,
      'child-target-owners-authority',
      'reservations',
    );
    const before = fs.readdirSync(reservationDirectory).sort();
    expect(before.filter((name) => name.endsWith('.json'))).toHaveLength(2);
    const originalOpen = fs.openSync.bind(fs);
    const observed = new Set<string>();
    const indexPaths = new Map(
      goalIds.map((goalId) => [
        path.resolve(`${resolveGoalLockPath(paths, goalId)}.journals.json`),
        goalId,
      ]),
    );
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
      const goalId = indexPaths.get(path.resolve(String(target)));
      if (goalId !== undefined) {
        for (const lockedGoalId of goalIds) {
          expect(fs.existsSync(resolveGoalLockPath(paths, lockedGoalId))).toBe(true);
        }
        observed.add(goalId);
      }
      return originalOpen(target, flags, mode);
    });
    try {
      expect(() => makeHarness({ paths, goalId: goalIds[0] })).not.toThrow();
    } finally {
      openSpy.mockRestore();
    }
    expect(observed).toEqual(new Set(goalIds));
    expect(fs.readdirSync(reservationDirectory).sort()).toEqual(before);
  });
  it('does not reconcile same-Goal journal publication from constructor under the child lock', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const worktreeId = `constructor-race-${operationId}`;
    const content = worktreeContent(harness.goalId, worktreeId, 'constructor');
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'prepare_worktree', 0),
      harness.issue('administrator', 'prepare_worktree', operationId),
    );
    const originalWrite = fs.writeFileSync.bind(fs);
    let synchronized = false;
    let constructorFailure: unknown;
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((target, data, options) => {
      const result = originalWrite(target, data, options);
      if (
        !synchronized &&
        typeof data === 'string' &&
        data.includes('"goal_mutation_journal_authority"') &&
        data.includes('"pendingGeneration":')
      ) {
        synchronized = true;
        try {
          makeHarness({ paths: harness.paths, goalId: harness.goalId });
        } catch (error) {
          constructorFailure = error;
        }
      }
      return result;
    });
    try {
      expect(
        outcomeFor(
          harness.coordinator.drainGoal(harness.goalId, {
            plannerFor: () => (goal) => ({
              goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
              childWrites: [
                worktreeChildWrite(harness.paths, harness.goalId, worktreeId, content, null),
              ],
              result: { ok: true },
            }),
          }),
          operationId,
        ).status,
      ).toBe('committed');
    } finally {
      writeSpy.mockRestore();
    }
    expect(synchronized).toBe(true);
    expect(constructorFailure).toBeDefined();
    expect(() =>
      makeHarness({
        paths: harness.paths,
        goalId: harness.goalId,
      }),
    ).not.toThrow();
  });
  it('rejects mutation-intent replacement by a valid same-sequence tombstone', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'pause', 0),
      harness.issue('administrator', 'pause', operationId),
    );
    fs.writeFileSync(
      path.join(harness.paths.ingressInboxDir, '1.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          kind: 'ingress_tombstone',
          ingressSeq: '1',
          resolvedAt: new Date(START + 2_000).toISOString(),
          reason: 'crash_reserved',
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    expect(
      errorCode(() =>
        makeHarness({
          paths: harness.paths,
          goalId: harness.goalId,
        }),
      ),
    ).toBe('ingress_corrupt');
  });

  it('rejects coherent rejected-journal rollback against immutable authority receipts', () => {
    const harness = makeHarness();
    const rejectedOperationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, rejectedOperationId, 'pause', 0),
      harness.issue('administrator', 'pause', rejectedOperationId),
    );
    harness.authority.revokeBeforeGeneration(harness.goalId, 'administrator', 'administrator-1', 2);
    expect(
      outcomeFor(
        harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() }),
        rejectedOperationId,
      ).status,
    ).toBe('rejected');
    const indexPath = `${resolveGoalLockPath(harness.paths, harness.goalId)}.journals.json`;
    const authorityPath = journalAuthorityPath(harness.paths, harness.goalId);
    const journalPath = resolveGoalJournalPath(harness.paths, harness.goalId, rejectedOperationId);
    const rejectedSnapshot = {
      index: fs.readFileSync(indexPath, 'utf8'),
      authority: fs.readFileSync(authorityPath, 'utf8'),
      journal: fs.readFileSync(journalPath, 'utf8'),
    };

    const laterOperationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, laterOperationId, 'pause', 0),
      harness.issue('coordinator', 'pause', laterOperationId),
    );
    harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => planner() });
    expect(
      fs.readdirSync(journalAuthorityReceiptsDir(harness.paths, harness.goalId)).length,
    ).toBeGreaterThan(1);

    fs.writeFileSync(indexPath, rejectedSnapshot.index, 'utf8');
    fs.writeFileSync(authorityPath, rejectedSnapshot.authority, 'utf8');
    fs.writeFileSync(journalPath, rejectedSnapshot.journal, 'utf8');
    fs.unlinkSync(resolveGoalJournalPath(harness.paths, harness.goalId, laterOperationId));
    expect(
      errorCode(() =>
        makeHarness({
          paths: harness.paths,
          goalId: harness.goalId,
        }).coordinator.getOutcome(harness.goalId, rejectedOperationId),
      ),
    ).toBe('journal_corrupt');
  });
  it('recovers a typed reserved-operation temporary after SIGKILL', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const worktreeId = `typed-reservation-${operationId}`;
    const content = worktreeContent(harness.goalId, worktreeId, 'typed');
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'prepare_worktree', 0),
      harness.issue('administrator', 'prepare_worktree', operationId),
    );
    const originalRename = fs.renameSync.bind(fs);
    const originalUnlink = fs.unlinkSync.bind(fs);
    let armed = true;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      if (armed && String(source).includes('-reserved-v1-')) {
        throw new Error('reserved temp publication crash');
      }
      return originalRename(source, destination);
    });
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
      if (armed && String(target).includes('-reserved-v1-')) {
        throw new Error('SIGKILL retained reserved temp');
      }
      return originalUnlink(target);
    });
    const recoveryPlanner: MutationPlanner = (goal) => ({
      goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
      childWrites: [worktreeChildWrite(harness.paths, harness.goalId, worktreeId, content, null)],
      result: { ok: true },
    });
    try {
      expect(() =>
        harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => recoveryPlanner }),
      ).toThrow(/publication crash|retained reserved temp|durable write failed/);
    } finally {
      armed = false;
      renameSpy.mockRestore();
      unlinkSpy.mockRestore();
    }
    expect(
      outcomeFor(
        harness.coordinator.drainGoal(harness.goalId, { plannerFor: () => recoveryPlanner }),
        operationId,
      ).status,
    ).toBe('committed');
    const reservationsDir = path.join(
      harness.paths.baseDir,
      'child-target-owners-authority',
      'reservations',
    );
    fs.writeFileSync(path.join(reservationsDir, '.unknown.tmp'), 'unknown', 'utf8');
    expect(errorCode(() => makeHarness({ paths: harness.paths, goalId: harness.goalId }))).toBe(
      'journal_corrupt',
    );
  });

  it('reconciles a reserved rejection release after transition and ownership-cleanup crashes', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const worktreeId = `release-${operationId}`;
    const content = worktreeContent(harness.goalId, worktreeId, 'release');
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'prepare_worktree', 0),
      harness.issue('administrator', 'prepare_worktree', operationId),
    );
    const originalReservationWrite = fs.writeFileSync.bind(fs);
    let finalizedTransitionFailed = false;
    const finalizedWriteSpy = vi
      .spyOn(fs, 'writeFileSync')
      .mockImplementation((target, data, options) => {
        if (
          !finalizedTransitionFailed &&
          typeof data === 'string' &&
          data.includes('"kind": "canonical_child_target_reservation"') &&
          data.includes('"state": "finalized"')
        ) {
          finalizedTransitionFailed = true;
          throw new Error('reserved rejection finalized transition crash');
        }
        return originalReservationWrite(target, data, options);
      });
    try {
      expect(() =>
        harness.coordinator.drainGoal(harness.goalId, {
          plannerFor: () => (goal) => ({
            goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
            childWrites: [
              worktreeChildWrite(harness.paths, harness.goalId, worktreeId, content, null),
            ],
            result: { ok: true },
          }),
        }),
      ).toThrow('reserved rejection finalized transition crash');
    } finally {
      finalizedWriteSpy.mockRestore();
    }
    expect(finalizedTransitionFailed).toBe(true);
    const reservationsDir = path.join(
      harness.paths.baseDir,
      'child-target-owners-authority',
      'reservations',
    );
    const reservationPath = path.join(
      reservationsDir,
      fs.readdirSync(reservationsDir).find((name) => name.endsWith('.json')) as string,
    );
    expect(JSON.parse(fs.readFileSync(reservationPath, 'utf8'))).toMatchObject({
      operationId,
      state: 'reserved',
      journalHash: null,
    });

    const journalPath = resolveGoalJournalPath(harness.paths, harness.goalId, operationId);
    const prepared = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as {
      ingressSeq: string;
      requestHash: string;
    };
    const rejectedContent = `${JSON.stringify(
      {
        schemaVersion: 1,
        kind: 'goal_mutation_journal',
        state: 'rejected',
        operationId,
        goalId: harness.goalId,
        ingressSeq: prepared.ingressSeq,
        requestHash: prepared.requestHash,
        code: 'completion_revalidation_failed',
        currentRevision: 0,
        rebaseRequired: true,
        rejectedAt: new Date(START + 3_000).toISOString(),
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(journalPath, rejectedContent, 'utf8');
    const indexPath = `${resolveGoalLockPath(harness.paths, harness.goalId)}.journals.json`;
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as {
      entries: Array<{
        journalHash: string;
        journalState: string;
        publicationState: string;
        targetHash: string | null;
        targetState: string | null;
      }>;
    };
    index.entries[0].journalHash = sha256(rejectedContent);
    index.entries[0].journalState = 'rejected';
    index.entries[0].publicationState = 'materialized';
    index.entries[0].targetHash = null;
    index.entries[0].targetState = null;
    fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
    const authorityPath = journalAuthorityPath(harness.paths, harness.goalId);
    const authority = JSON.parse(fs.readFileSync(authorityPath, 'utf8')) as Record<string, unknown>;
    authority.pendingGeneration = Number(authority.generation) + 1;
    authority.pendingIndexHash = jsonHash(index);
    fs.writeFileSync(authorityPath, `${JSON.stringify(authority, null, 2)}\n`, 'utf8');

    let rollbackFailed = false;
    const originalWrite = fs.writeFileSync.bind(fs);
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((target, data, options) => {
      if (
        !rollbackFailed &&
        typeof data === 'string' &&
        data.includes('"canonical_child_target_owners"') &&
        data.includes('"owners": []')
      ) {
        rollbackFailed = true;
        throw new Error('ownership rollback crash');
      }
      return originalWrite(target, data, options);
    });
    try {
      expect(() => makeHarness({ paths: harness.paths, goalId: harness.goalId })).toThrow(
        'ownership rollback crash',
      );
    } finally {
      writeSpy.mockRestore();
    }
    expect(rollbackFailed).toBe(true);
    expect(JSON.parse(fs.readFileSync(reservationPath, 'utf8'))).toMatchObject({
      operationId,
      state: 'releasing',
      journalHash: sha256(rejectedContent),
    });
    expect(() => makeHarness({ paths: harness.paths, goalId: harness.goalId })).not.toThrow();
    expect(fs.readdirSync(reservationsDir)).toEqual([]);
  });
  it('recovers typed finalized and releasing reservation transitions', () => {
    for (const state of ['finalized', 'releasing'] as const) {
      let reservationTemporaryCount = 0;
      let failPreparedPublication = state === 'releasing';
      let armed = true;
      const harness = makeHarness({
        crash: (point) => {
          if (armed && point === 'before_journal_descriptor_publish' && failPreparedPublication) {
            failPreparedPublication = false;
            throw new Error('force release transition');
          }
          if (armed && point === 'child_target_reservation_temporary') {
            reservationTemporaryCount += 1;
            if (reservationTemporaryCount === 2) {
              throw new Error(`${state} reservation publication crash`);
            }
          }
        },
      });
      const operationId = randomUUID();
      const worktreeId = `${state}-${operationId}`;
      const content = worktreeContent(harness.goalId, worktreeId, state);
      harness.coordinator.submit(
        request(harness.goalId, operationId, 'prepare_worktree', 0),
        harness.issue('administrator', 'prepare_worktree', operationId),
      );
      const originalUnlink = fs.unlinkSync.bind(fs);
      const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
        if (armed && String(target).includes(`-${state}-v1-`)) {
          throw new Error(`SIGKILL retained ${state} reservation temp`);
        }
        return originalUnlink(target);
      });
      try {
        expect(() =>
          harness.coordinator.drainGoal(harness.goalId, {
            plannerFor: () => (goal) => ({
              goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
              childWrites: [
                worktreeChildWrite(harness.paths, harness.goalId, worktreeId, content, null),
              ],
              result: { ok: true },
            }),
          }),
        ).toThrow();
      } finally {
        armed = false;
        unlinkSpy.mockRestore();
      }
      const restarted = makeHarness({ paths: harness.paths, goalId: harness.goalId });
      const reservationsDir = path.join(
        harness.paths.baseDir,
        'child-target-owners-authority',
        'reservations',
      );
      if (state === 'finalized') {
        restarted.coordinator.recoverGoal(harness.goalId);
        expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(1);
      } else {
        expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(0);
      }
      expect(fs.readdirSync(reservationsDir)).toEqual([]);
    }
  });
  it('recovers a reserved child fence across finalized-transition and terminal-cleanup crashes', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const worktreeId = `two-crash-${operationId}`;
    const content = worktreeContent(harness.goalId, worktreeId, 'two-crash');
    const reservationsDir = path.join(
      harness.paths.baseDir,
      'child-target-owners-authority',
      'reservations',
    );
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'prepare_worktree', 0),
      harness.issue('administrator', 'prepare_worktree', operationId),
    );

    const originalWrite = fs.writeFileSync.bind(fs);
    let finalizedTransitionFailed = false;
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((target, data, options) => {
      if (
        !finalizedTransitionFailed &&
        typeof data === 'string' &&
        data.includes('"kind": "canonical_child_target_reservation"') &&
        data.includes('"state": "finalized"')
      ) {
        finalizedTransitionFailed = true;
        throw new Error('reserved to finalized crash');
      }
      return originalWrite(target, data, options);
    });
    try {
      expect(() =>
        harness.coordinator.drainGoal(harness.goalId, {
          plannerFor: () => (goal) => ({
            goal: {
              ...goal,
              revision: 1,
              updatedAt: new Date(START + 2_000).toISOString(),
            },
            childWrites: [
              worktreeChildWrite(harness.paths, harness.goalId, worktreeId, content, null),
            ],
            result: { ok: true },
          }),
        }),
      ).toThrow('reserved to finalized crash');
    } finally {
      writeSpy.mockRestore();
    }
    expect(finalizedTransitionFailed).toBe(true);
    const reservationPath = path.join(
      reservationsDir,
      fs.readdirSync(reservationsDir).find((name) => name.endsWith('.json')) as string,
    );
    expect(JSON.parse(fs.readFileSync(reservationPath, 'utf8'))).toMatchObject({
      operationId,
      state: 'reserved',
      journalHash: null,
    });

    const originalUnlink = fs.unlinkSync.bind(fs);
    let terminalCleanupFailed = false;
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
      if (
        !terminalCleanupFailed &&
        path.resolve(String(target)) === path.resolve(reservationPath)
      ) {
        terminalCleanupFailed = true;
        throw new Error('terminal reservation cleanup crash');
      }
      return originalUnlink(target);
    });
    try {
      expect(() => harness.coordinator.recoverGoal(harness.goalId)).toThrow(
        'terminal reservation cleanup crash',
      );
    } finally {
      unlinkSpy.mockRestore();
    }
    expect(terminalCleanupFailed).toBe(true);
    expect(JSON.parse(fs.readFileSync(reservationPath, 'utf8'))).toMatchObject({
      operationId,
      state: 'finalized',
    });

    const restarted = makeHarness({ paths: harness.paths, goalId: harness.goalId });
    restarted.coordinator.recoverGoal(harness.goalId);
    expect(restarted.coordinator.getOutcome(harness.goalId, operationId)).toMatchObject({
      status: 'committed',
      committedRevision: 1,
    });
    expect(fs.readdirSync(reservationsDir)).toEqual([]);
  });
  it('rejects reservation sidecar deletion and resurrection against owner authority receipts', () => {
    let armed = true;
    const harness = makeHarness({
      crash: (point) => {
        if (armed && point === 'prepared_journal') {
          armed = false;
          throw new Error('capture reservation');
        }
      },
    });
    const operationId = randomUUID();
    const worktreeId = `sidecar-${operationId}`;
    const content = worktreeContent(harness.goalId, worktreeId, 'sidecar');
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'prepare_worktree', 0),
      harness.issue('administrator', 'prepare_worktree', operationId),
    );
    expect(() =>
      harness.coordinator.drainGoal(harness.goalId, {
        plannerFor: () => (goal) => ({
          goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
          childWrites: [
            worktreeChildWrite(harness.paths, harness.goalId, worktreeId, content, null),
          ],
          result: { ok: true },
        }),
      }),
    ).toThrow('capture reservation');
    const reservationsDir = path.join(
      harness.paths.baseDir,
      'child-target-owners-authority',
      'reservations',
    );
    const reservationName = fs
      .readdirSync(reservationsDir)
      .find((name) => name.endsWith('.json')) as string;
    const reservationPath = path.join(reservationsDir, reservationName);
    const reservationContent = fs.readFileSync(reservationPath, 'utf8');
    fs.unlinkSync(reservationPath);
    expect(errorCode(() => makeHarness({ paths: harness.paths, goalId: harness.goalId }))).toBe(
      'journal_corrupt',
    );

    fs.writeFileSync(reservationPath, reservationContent, 'utf8');
    const recovered = makeHarness({ paths: harness.paths, goalId: harness.goalId });
    recovered.coordinator.recoverGoal(harness.goalId);
    expect(fs.existsSync(reservationPath)).toBe(false);
    fs.writeFileSync(reservationPath, reservationContent, 'utf8');
    expect(errorCode(() => makeHarness({ paths: harness.paths, goalId: harness.goalId }))).toBe(
      'journal_corrupt',
    );
  });

  it('rejects an owner claim with no authoritative reservation or journal', () => {
    const harness = makeHarness();
    const ledgerPath = path.join(harness.paths.locksDir, 'canonical-child-target-owners.json');
    const ledger = {
      schemaVersion: 1,
      kind: 'canonical_child_target_owners',
      owners: [
        {
          store: 'worktree',
          relativePath: 'orphan.json',
          goalId: harness.goalId,
        },
      ],
    };
    const materialHash = jsonHash({ ledger, reservations: [] });
    fs.writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
    const authorityDir = path.join(harness.paths.baseDir, 'child-target-owners-authority');
    const headPath = path.join(authorityDir, 'head.json');
    const head = JSON.parse(fs.readFileSync(headPath, 'utf8')) as Record<string, unknown>;
    head.generation = 1;
    head.ledgerHash = materialHash;
    fs.writeFileSync(headPath, `${JSON.stringify(head, null, 2)}\n`, 'utf8');
    fs.writeFileSync(
      path.join(authorityDir, `v1-1-${materialHash}.json`),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          kind: 'canonical_child_target_owners_authority_receipt',
          generation: 1,
          ledgerHash: materialHash,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    expect(errorCode(() => makeHarness({ paths: harness.paths, goalId: harness.goalId }))).toBe(
      'journal_corrupt',
    );
  });

  it('rejects an unindexed terminal journal pathname before reservation terminal action', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const journalPath = resolveGoalJournalPath(harness.paths, harness.goalId, operationId);
    fs.mkdirSync(path.dirname(journalPath), { recursive: true });
    fs.writeFileSync(
      journalPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          kind: 'goal_mutation_journal',
          state: 'rejected',
          operationId,
          goalId: harness.goalId,
          ingressSeq: '1',
          requestHash: '0'.repeat(64),
          code: 'forged',
          currentRevision: 0,
          rebaseRequired: true,
          rejectedAt: new Date(START).toISOString(),
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    expect(errorCode(() => harness.coordinator.recoverGoal(harness.goalId))).toBe(
      'journal_corrupt',
    );
  });

  it('retains reservation and preserves publication plus non-ENOENT probing failures', () => {
    const paths = makePaths();
    let blockedIndex = false;
    let probeDenied = false;
    const publicationFailure = new Error('journal index publication failure');
    const probeFailure = new Error('journal probe denied') as NodeJS.ErrnoException;
    probeFailure.code = 'EACCES';
    const harness = makeHarness({
      paths,
      crash: (point) => {
        if (point === 'before_journal_descriptor_read' && blockedIndex && !probeDenied) {
          probeDenied = true;
          throw probeFailure;
        }
      },
    });
    const operationId = randomUUID();
    const worktreeId = `probe-${operationId}`;
    const content = worktreeContent(harness.goalId, worktreeId, 'probe');
    const indexPath = `${resolveGoalLockPath(paths, harness.goalId)}.journals.json`;
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'prepare_worktree', 0),
      harness.issue('administrator', 'prepare_worktree', operationId),
    );
    const originalRename = fs.renameSync.bind(fs);
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      if (!blockedIndex && path.resolve(String(destination)) === path.resolve(indexPath)) {
        blockedIndex = true;
        throw publicationFailure;
      }
      return originalRename(source, destination);
    });
    try {
      expect(() =>
        harness.coordinator.drainGoal(harness.goalId, {
          plannerFor: () => (goal) => ({
            goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
            childWrites: [worktreeChildWrite(paths, harness.goalId, worktreeId, content, null)],
            result: { ok: true },
          }),
        }),
      ).toThrow(
        expect.objectContaining({
          cause: expect.objectContaining({ cause: publicationFailure }),
          errors: expect.arrayContaining([
            expect.objectContaining({ cause: publicationFailure }),
            probeFailure,
          ]),
        }),
      );
    } finally {
      renameSpy.mockRestore();
    }
    expect(probeDenied).toBe(true);
    const reservationsDir = path.join(
      paths.baseDir,
      'child-target-owners-authority',
      'reservations',
    );
    expect(fs.readdirSync(reservationsDir).some((name) => name.endsWith('.json'))).toBe(true);
  });
  it('atomically fences two barrier-synchronized stale-lock thieves', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-stale-lock-'));
    const lockPath = path.join(root, 'shared.lock');
    const criticalPath = path.join(root, 'critical');
    fs.writeFileSync(
      lockPath,
      `${JSON.stringify({
        schemaVersion: 1,
        kind: 'fenced_file_lock_owner',
        pid: 999_999_999,
        token: 'dead0000000000000000000000000000',
        acquiredAt: '2000-01-01T00:00:00.000Z',
        leaseExpiresAt: '2000-01-01T00:00:01.000Z',
      })}\n`,
      'utf8',
    );
    const thieves = [
      spawnStaleLockThief(lockPath, criticalPath),
      spawnStaleLockThief(lockPath, criticalPath),
    ];
    await Promise.all(thieves.map((thief) => thief.ready));
    for (const thief of thieves) thief.start();
    const exits = await Promise.all(thieves.map((thief) => thief.done));
    expect(exits.filter((code) => code === 0)).toHaveLength(1);
    expect(fs.existsSync(criticalPath)).toBe(false);
  }, 60_000);
});

describe('ActorContext authority', () => {
  it('rejects forged, untrusted-issuer, wrong-Goal, wrong-operation, and expired contexts', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const valid = harness.issue('administrator', 'pause', operationId);
    expect(
      errorCode(() =>
        harness.authority.verify(
          { ...valid, principalId: 'forged-admin' },
          {
            goalId: harness.goalId,
            allowedOperation: 'pause',
            operationId,
            currentBindingGeneration: 1,
            requestHash: '0'.repeat(64),
          },
        ),
      ),
    ).toBe('actor_signature_invalid');
    expect(
      errorCode(() =>
        harness.authority.verify(
          { ...valid, issuer: 'request-body-issuer' },
          {
            goalId: harness.goalId,
            allowedOperation: 'pause',
            operationId,
            currentBindingGeneration: 1,
            requestHash: '0'.repeat(64),
          },
        ),
      ),
    ).toBe('actor_issuer_untrusted');
    expect(
      errorCode(() =>
        harness.authority.verify(valid, {
          goalId: 'another-goal',
          allowedOperation: 'pause',
          operationId,
          currentBindingGeneration: 1,
          requestHash: '0'.repeat(64),
        }),
      ),
    ).toBe('actor_scope_mismatch');
    expect(
      errorCode(() =>
        harness.authority.verify(valid, {
          goalId: harness.goalId,
          allowedOperation: 'resume',
          operationId,
          currentBindingGeneration: 1,
          requestHash: '0'.repeat(64),
        }),
      ),
    ).toBe('actor_scope_mismatch');

    const expiringId = randomUUID();
    const expiring = harness.issue('administrator', 'pause', expiringId);
    harness.setTime(START + 120_000);
    expect(
      errorCode(() =>
        harness.authority.verify(expiring, {
          goalId: harness.goalId,
          allowedOperation: 'pause',
          operationId: expiringId,
          currentBindingGeneration: 1,
          requestHash: '0'.repeat(64),
        }),
      ),
    ).toBe('actor_expired');
  });

  it('persists nonce replay rejection and only exposes an explicit same-operation replay signal', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const actor = harness.issue('administrator', 'pause', operationId);
    const scope = {
      goalId: harness.goalId,
      allowedOperation: 'pause' as const,
      operationId,
      currentBindingGeneration: 1,
      requestHash: '0'.repeat(64),
    };
    expect(harness.authority.verify(actor, scope).replayed).toBe(false);
    expect(errorCode(() => harness.authority.verify(actor, scope))).toBe('actor_replay');
    expect(harness.authority.verify(actor, { ...scope, allowOperationReplay: true }).replayed).toBe(
      true,
    );
    expect(
      errorCode(() =>
        harness.authority.verify(actor, {
          ...scope,
          requestHash: '1'.repeat(64),
          allowOperationReplay: true,
        }),
      ),
    ).toBe('actor_replay');

    const restarted = makeAuthority(harness.paths, () => new Date(START + 1_000));
    expect(errorCode(() => restarted.verify(actor, scope))).toBe('actor_replay');
    expect(restarted.verify(actor, { ...scope, allowOperationReplay: true }).replayed).toBe(true);
  });
  it('authenticates durable ingress before crash so exact replay survives expiry only for identical bytes', () => {
    let crashIngress = true;
    const harness = makeHarness({
      crash: (point) => {
        if (crashIngress && point === 'ingress_written')
          throw new Error('crash after authenticated ingress');
      },
    });
    const operationId = randomUUID();
    const durableRequest = request(harness.goalId, operationId, 'pause', 0, {
      exact: 'durable-ingress',
    });
    const actor = harness.issue('administrator', 'pause', operationId);
    expect(() => harness.coordinator.submit(durableRequest, actor)).toThrow(
      'crash after authenticated ingress',
    );

    crashIngress = false;
    harness.setTime(START + 120_000);
    const restarted = new MutationCoordinator({
      paths: harness.paths,
      actorAuthority: harness.authority,
      sequencingMode: 'canonical',
      eventSequencer: harness.eventSequencer,
      now: () => new Date(START + 120_000),
      lockLeaseMs: 1_000,
    });
    expect(restarted.submit(durableRequest, actor)).toMatchObject({
      deduplicated: true,
    });
    expect(
      errorCode(() =>
        restarted.submit({ ...durableRequest, payload: { exact: 'changed-after-expiry' } }, actor),
      ),
    ).toBe('operation_id_conflict');
    expect(
      outcomeFor(restarted.drainGoal(harness.goalId, { plannerFor: () => planner() }), operationId),
    ).toMatchObject({ status: 'committed', committedRevision: 1 });
  });

  it('revokes pre-rebind generations durably even before capability expiry', () => {
    const harness = makeHarness();
    const operationId = randomUUID();
    const oldActor = harness.issue('coordinator', 'pause', operationId, 1);
    harness.authority.revokeBeforeGeneration(harness.goalId, 'coordinator', 'coordinator-1', 2);
    expect(
      errorCode(() =>
        harness.authority.verify(oldActor, {
          goalId: harness.goalId,
          allowedOperation: 'pause',
          operationId,
          currentBindingGeneration: 2,
          requestHash: '0'.repeat(64),
          expectedPrincipalId: 'coordinator-1',
        }),
      ),
    ).toBe('actor_generation_revoked');

    const restarted = makeAuthority(harness.paths, () => new Date(START + 1_000));
    expect(
      errorCode(() =>
        restarted.verify(oldActor, {
          goalId: harness.goalId,
          allowedOperation: 'pause',
          operationId,
          currentBindingGeneration: 2,
          requestHash: '0'.repeat(64),
          expectedPrincipalId: 'coordinator-1',
        }),
      ),
    ).toBe('actor_generation_revoked');
  });

  it('rejects Adapter command and approval escalation while allowing observation and effect ack', () => {
    const harness = makeHarness();
    for (const operation of ['pause', 'approve_completion', 'authorize_cleanup'] as const) {
      const operationId = randomUUID();
      expect(errorCode(() => harness.issue('adapter', operation, operationId))).toBe(
        'actor_capability_denied',
      );
    }
    for (const operation of [
      'record_observation',
      'record_heartbeat',
      'record_terminal_result',
      'acknowledge_effect',
    ] as const) {
      const operationId = randomUUID();
      const adapter = harness.issue('adapter', operation, operationId);
      expect(
        harness.authority.verify(adapter, {
          goalId: harness.goalId,
          allowedOperation: operation,
          operationId,
          currentBindingGeneration: 1,
          requestHash: '0'.repeat(64),
        }).context.actorKind,
      ).toBe('adapter');
    }
  });

  it('ignores actor and session claims embedded in request payloads', () => {
    const harness = makeHarness({ resolveBindingGeneration: () => 1 });
    const operationId = randomUUID();
    const adapter = harness.issue('adapter', 'record_observation', operationId);
    harness.coordinator.submit(
      request(harness.goalId, operationId, 'record_observation', 0, {
        actorKind: 'administrator',
        principalId: 'body-admin',
        sessionGeneration: 999,
      }),
      adapter,
    );
    let observedActorKind: ActorKind | undefined;
    harness.coordinator.drainGoal(harness.goalId, {
      plannerFor: () => (goal, _intent, actor) => {
        observedActorKind = actor.actorKind;
        return {
          goal: { ...goal, revision: 1, updatedAt: new Date(START + 2_000).toISOString() },
          result: { observed: true },
        };
      },
    });
    expect(observedActorKind).toBe('adapter');
  });

  it('rejects a Coordinator capability after the Goal binding principal changes', () => {
    const harness = makeHarness();
    const bindOperationId = randomUUID();
    harness.coordinator.submit(
      request(harness.goalId, bindOperationId, 'bind_coordinator', 0),
      harness.issue('administrator', 'bind_coordinator', bindOperationId),
    );
    expect(
      outcomeFor(
        harness.coordinator.drainGoal(harness.goalId, {
          plannerFor: () => (goal, intent, actor) => ({
            goal: {
              ...goal,
              revision: 1,
              coordinatorBinding: {
                coordinatorAgentId: 'coordinator-2',
                bindingGeneration: 2,
                changedBy: {
                  operationId: intent.operationId,
                  goalId: intent.goalId,
                  allowedOperation: intent.allowedOperation,
                  actor: {
                    actorKind: actor.actorKind,
                    principalId: actor.principalId,
                    bindingGeneration: actor.bindingGeneration,
                  },
                  expectedGoalRevision: intent.expectedGoalRevision,
                  ingressSeq: intent.ingressSeq,
                  submittedAt: intent.submittedAt,
                },
                changedAt: new Date(START + 2_000).toISOString(),
              },
              updatedAt: new Date(START + 2_000).toISOString(),
            },
            result: { coordinatorAgentId: 'coordinator-2' },
          }),
        }),
        bindOperationId,
      ),
    ).toMatchObject({ status: 'committed', committedRevision: 1 });

    const operationId = randomUUID();
    const oldCoordinator = harness.issue(
      'coordinator',
      'approve_completion',
      operationId,
      1,
      'coordinator-1',
    );
    expect(
      errorCode(() =>
        harness.coordinator.submit(
          request(harness.goalId, operationId, 'approve_completion', 1),
          oldCoordinator,
        ),
      ),
    ).toBe('actor_scope_mismatch');
    expect(readGoalRecord(harness.paths, harness.goalId)?.revision).toBe(1);
  });

  it('fails closed after actor-ledger deletion and validates every durable ledger entry', () => {
    const deleted = makeHarness();
    const deletedOperation = randomUUID();
    const deletedActor = deleted.issue('administrator', 'pause', deletedOperation);
    deleted.authority.verify(deletedActor, {
      goalId: deleted.goalId,
      allowedOperation: 'pause',
      operationId: deletedOperation,
      currentBindingGeneration: 1,
      requestHash: '0'.repeat(64),
    });
    deleted.authority.revokeBeforeGeneration(deleted.goalId, 'administrator', 'administrator-1', 2);
    const ledgerPath = path.join(deleted.paths.ingressDir, 'actor-nonces.json');
    fs.unlinkSync(ledgerPath);
    expect(() => makeAuthority(deleted.paths, () => new Date(START + 1_000))).toThrow(
      /ledger|corrupt/i,
    );

    const corrupt = makeHarness();
    const corruptOperation = randomUUID();
    const corruptActor = corrupt.issue('administrator', 'pause', corruptOperation);
    corrupt.authority.verify(corruptActor, {
      goalId: corrupt.goalId,
      allowedOperation: 'pause',
      operationId: corruptOperation,
      currentBindingGeneration: 1,
      requestHash: '0'.repeat(64),
    });
    const corruptLedgerPath = path.join(corrupt.paths.ingressDir, 'actor-nonces.json');
    const ledger = JSON.parse(fs.readFileSync(corruptLedgerPath, 'utf8')) as Record<
      string,
      unknown
    >;
    const nonce = Object.keys(ledger.nonces as Record<string, unknown>)[0] as string;
    (ledger.nonces as Record<string, unknown>)[nonce] = { operationId: corruptOperation };
    fs.writeFileSync(corruptLedgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
    expect(() => makeAuthority(corrupt.paths, () => new Date(START + 1_000))).toThrow(
      /entry.*malformed|corrupt/i,
    );
  });

  it('requires authoritative adapter generations and ignores resolver overrides for Goal-backed actors', () => {
    const missingGeneration = makeHarness();
    const adapterOperation = randomUUID();
    expect(() =>
      missingGeneration.coordinator.submit(
        request(missingGeneration.goalId, adapterOperation, 'record_observation', 0),
        missingGeneration.issue('adapter', 'record_observation', adapterOperation),
      ),
    ).toThrow(/authoritative binding generation/);

    const staleGeneration = makeHarness({ resolveBindingGeneration: () => 2 });
    const staleOperation = randomUUID();
    expect(
      errorCode(() =>
        staleGeneration.coordinator.submit(
          request(staleGeneration.goalId, staleOperation, 'record_observation', 0),
          staleGeneration.issue('adapter', 'record_observation', staleOperation, 1),
        ),
      ),
    ).toBe('actor_generation_revoked');

    const override = vi.fn(() => 99);
    const administrator = makeHarness({ resolveBindingGeneration: override });
    const administratorOperation = randomUUID();
    administrator.coordinator.submit(
      request(administrator.goalId, administratorOperation, 'pause', 0),
      administrator.issue('administrator', 'pause', administratorOperation, 1),
    );
    expect(
      outcomeFor(
        administrator.coordinator.drainGoal(administrator.goalId, { plannerFor: () => planner() }),
        administratorOperation,
      ).status,
    ).toBe('committed');
    expect(override).not.toHaveBeenCalled();
  });

  it('classifies every control-plane operation from one exhaustive policy table', () => {
    const observations = new Set([
      'record_observation',
      'record_heartbeat',
      'record_terminal_result',
      'acknowledge_effect',
    ]);
    expect(
      CONTROL_PLANE_OPERATIONS.map((operation) => [operation, isObservationOperation(operation)]),
    ).toEqual(
      CONTROL_PLANE_OPERATIONS.map((operation) => [operation, observations.has(operation)]),
    );
  });
});

describe('canonical absent-base Goal creation authority', () => {
  function creationFixture(crash?: (point: MutationCrashPoint, operationId?: string) => void) {
    const paths = makePaths();
    const goalId = `created-${randomUUID()}`;
    const operationId = randomUUID();
    const now = () => new Date(START + 1_000);
    const authority = makeAuthority(paths, now);
    const sequencer = new EventSequencer(paths);
    sequencer.state();
    const actor = authority.issue({
      issuer: 'api-service',
      actorKind: 'administrator',
      principalId: 'administrator-creator',
      bindingGeneration: 1,
      goalId,
      allowedOperation: 'create_goal',
      operationId,
      ttlMs: 60_000,
    });
    const placeholder = {
      operationId,
      goalId,
      allowedOperation: 'create_goal' as const,
      actor: {
        actorKind: actor.actorKind,
        principalId: actor.principalId,
        bindingGeneration: actor.bindingGeneration,
      },
      expectedGoalRevision: 0,
      ingressSeq: null,
      submittedAt: actor.issuedAt,
    };
    const goal: GoalRecord = {
      schemaVersion: CONTROL_PLANE_SCHEMA_VERSION,
      kind: 'goal',
      goalId,
      revision: 0,
      status: 'open',
      taskMemberships: [],
      dagEdges: [],
      coordinatorBinding: {
        coordinatorAgentId: 'coordinator-created',
        bindingGeneration: 1,
        changedBy: placeholder,
        changedAt: actor.issuedAt,
      },
      administratorBindingGeneration: 1,
      approvals: [],
      legacyProvenance: [],
      createdAt: actor.issuedAt,
      updatedAt: actor.issuedAt,
    };
    const coordinator = new MutationCoordinator({
      paths,
      actorAuthority: authority,
      sequencingMode: 'canonical',
      eventSequencer: sequencer,
      now,
      onCrashPoint: crash,
    });
    return {
      paths,
      goalId,
      operationId,
      authority,
      sequencer,
      actor,
      goal,
      coordinator,
      request: request(goalId, operationId, 'create_goal', 0, goal),
      now,
    };
  }

  it('stamps durable ingress provenance and recovers an exact retry after prepared-journal crash', () => {
    let crashed = false;
    const fixture = creationFixture((point) => {
      if (point === 'prepared_journal' && !crashed) {
        crashed = true;
        throw new Error('crash after prepared creation journal');
      }
    });

    expect(fixture.coordinator.submit(fixture.request, fixture.actor)).toMatchObject({
      ingressSeq: '1',
      deduplicated: false,
    });
    expect(() =>
      fixture.coordinator.drainGoal(fixture.goalId, {
        plannerFor: () => () => {
          throw new Error('caller planner must not control create_goal');
        },
      }),
    ).toThrow('crash after prepared creation journal');
    expect(readGoalRecord(fixture.paths, fixture.goalId)).toBeNull();

    const recovered = new MutationCoordinator({
      paths: fixture.paths,
      actorAuthority: fixture.authority,
      sequencingMode: 'canonical',
      eventSequencer: fixture.sequencer,
      now: fixture.now,
    });
    recovered.recoverGoal(fixture.goalId);
    const stored = readGoalRecord(fixture.paths, fixture.goalId);
    expect(stored).not.toBeNull();
    expect(stored?.revision).toBe(0);
    expect(readAuthorityMarker(fixture.paths)).toMatchObject({
      state: 'canonical', marker: { businessMutationGeneration: 1 },
    });
    expect(stored?.coordinatorBinding.changedBy).toMatchObject({
      operationId: fixture.operationId,
      goalId: fixture.goalId,
      ingressSeq: '1',
      submittedAt: fixture.actor.issuedAt,
    });
    expect(recovered.submit(fixture.request, fixture.actor)).toMatchObject({
      deduplicated: true,
      outcome: { status: 'committed', committedRevision: 0 },
    });

    const changed = structuredClone(fixture.request);
    (changed.payload as GoalRecord).coordinatorBinding.coordinatorAgentId = 'foreign-coordinator';
    expect(errorCode(() => recovered.submit(changed, fixture.actor))).toBe('operation_id_conflict');
  });

  it('refuses native authority initialization over existing legacy state without changing it', () => {
    const fixture = creationFixture();
    const legacy = '{"type":"legacy-preserved"}\n';
    fs.writeFileSync(fixture.paths.eventsFile, legacy, 'utf8');
    fixture.coordinator.submit(fixture.request, fixture.actor);
    expect(() => fixture.coordinator.drainGoal(fixture.goalId))
      .toThrow(/legacy_migration_required/);
    expect(readAuthorityMarker(fixture.paths).state).toBe('legacy');
    expect(fs.readFileSync(fixture.paths.eventsFile, 'utf8')).toBe(legacy);
    expect(readGoalRecord(fixture.paths, fixture.goalId)).toBeNull();
  });

  it('rejects caller-supplied non-null creation provenance before ingress', () => {
    const fixture = creationFixture();
    const forged = structuredClone(fixture.request);
    (forged.payload as GoalRecord).coordinatorBinding.changedBy.ingressSeq = '999';

    expect(errorCode(() => fixture.coordinator.submit(forged, fixture.actor))).toBe(
      'planned_goal_invalid',
    );
    expect(readGoalRecord(fixture.paths, fixture.goalId)).toBeNull();
  });
});
