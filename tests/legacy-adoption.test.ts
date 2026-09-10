import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import {
  ActorContextAuthority,
  ActorContextError,
  deriveActorAuthorityFloorFile,
} from '../src/state/actor-context.js';
import { type ActorContext, type OperationReference } from '../src/state/control-plane-schema.js';
import { type DispatchAttemptRecord, writeDispatchAttemptRecord } from '../src/state/dispatch-attempts.js';
import {
  bootstrapGoalRecord,
  type CompletionApproval,
  type GoalRecord,
  type GoalTaskLifecycle,
  readGoalRecord,
  validateGoalRecordTransition,
} from '../src/state/goals.js';
import { adoptLegacyTask } from '../src/state/legacy-adoption.js';
import {
  type CompletionMutationProof,
  MutationCoordinator,
  MutationCoordinatorError,
} from '../src/state/mutation-coordinator.js';
import { EventSequencer } from '../src/state/event-sequencer.js';
import {
  ensureBaseState,
  resolveDispatchAttemptPath,
  resolveGoalJournalPath,
  resolvePaths,
  type ZigrixPaths,
} from '../src/state/paths.js';
import { loadTask } from '../src/state/tasks.js';
import {
  canonicalExecutionPlanHash,
  type CompletionEvidence,
  verifyCompletionEligibility,
} from '../src/state/verify.js';
import { writeDeliberateGoalFixtureBytes } from './helpers/goal-store.js';

const T0 = '2026-07-13T00:00:00.000Z';
const T1 = '2026-07-13T00:00:01.000Z';
const COORDINATOR_SECRET = 'legacy-adoption-coordinator-secret-32-bytes';
const ADMINISTRATOR_SECRET = 'legacy-adoption-administrator-secret-32-bytes';
const GOAL_ID = 'legacy-goal';
const TASK_ID = 'TASK-20260713-999';
const UNIT_ID = 'legacy-verification';
const DISPATCH_ID = 'legacy-dispatch';
const EVIDENCE_ID = 'legacy-evidence';

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function operation(allowedOperation: OperationReference['allowedOperation']): OperationReference {
  return {
    operationId: randomUUID(),
    goalId: GOAL_ID,
    allowedOperation,
    actor: { actorKind: 'service', principalId: 'migration-service', bindingGeneration: 0 },
    expectedGoalRevision: 0,
    ingressSeq: null,
    submittedAt: T0,
  };
}

function makePaths(): ZigrixPaths {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-legacy-adoption-'));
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

function makeGoal(
  executionPlanHash: string,
  requiredUnitIds = [UNIT_ID],
  lifecycle: GoalTaskLifecycle = 'terminal_reported',
): GoalRecord {
  const createdBy = operation('create_goal');
  return {
    schemaVersion: 1,
    kind: 'goal',
    goalId: GOAL_ID,
    revision: 0,
    status: 'open',
    taskMemberships: [{
      taskId: TASK_ID,
      lifecycle,
      requiredUnitIds,
      executionPlan: { executionPlanHash, executionPlanVersion: 1, changedBy: createdBy },
      addedBy: createdBy,
      addedAt: T0,
    }],
    dagEdges: [],
    coordinatorBinding: {
      coordinatorAgentId: 'coordinator-1',
      bindingGeneration: 1,
      changedBy: createdBy,
      changedAt: T0,
    },
    administratorBindingGeneration: 1,
    approvals: [],
    legacyProvenance: [{
      taskId: TASK_ID,
      sourcePath: 'legacy/tasks.json',
      sourceHash: sha256('legacy-task'),
      legacyStatus: 'REPORTED',
      importedAt: T0,
    }],
    createdAt: T0,
    updatedAt: T0,
  };
}

function makeAuthority(paths: ZigrixPaths): ActorContextAuthority {
  const nonceLedgerFile = path.join(paths.ingressDir, 'actor-nonces.json');
  return new ActorContextAuthority({
    issuers: {
      coordinator: { secret: COORDINATOR_SECRET, allowedActorKinds: ['coordinator'] },
      administrator: { secret: ADMINISTRATOR_SECRET, allowedActorKinds: ['administrator'] },
    },
    nonceLedgerFile,
    authorityFloorFile: deriveActorAuthorityFloorFile(nonceLedgerFile),
    now: () => new Date(T1),
    nonceFactory: () => randomUUID(),
  });
}

type Harness = ReturnType<typeof makeHarness>;
function dispatchRequirements(harness: Harness) {
  return {
    [UNIT_ID]: {
      dispatchId: DISPATCH_ID,
      dispatchGeneration: 1,
      executionPlanHash: harness.executionPlanHash,
      executionPlanVersion: 1,
    },
  };
}


function makeHarness(
  withEvidence: boolean,
  lifecycle: GoalTaskLifecycle = 'terminal_reported',
  onCrashPoint?: (point: string) => void,
) {
  const paths = makePaths();
  const eventSequencer = new EventSequencer(paths);
  eventSequencer.state();
  const authority = makeAuthority(paths);
  const coordinator = new MutationCoordinator({
    paths,
    actorAuthority: authority,
    sequencingMode: 'canonical',
    eventSequencer,
    now: () => new Date(T1),
    onCrashPoint: (point) => onCrashPoint?.(point),
  });
  fs.writeFileSync(path.join(paths.tasksDir, `${TASK_ID}.meta.json`), `${JSON.stringify({
    taskId: TASK_ID,
    title: 'Legacy adoption fixture',
    description: 'Legacy adoption fixture',
    scale: 'normal',
    status: 'REPORTED',
    createdAt: T0,
    updatedAt: T0,
    requiredAgents: ['qa-1'],
    workerSessions: {},
    executionUnits: [{
      id: UNIT_ID,
      title: 'Verify legacy task',
      kind: 'verification',
      owner: 'qa-1',
      workPackage: 'legacy adoption',
      dependsOn: [],
      parallel: true,
      status: 'completed',
      dod: 'legacy task is verified',
      requiredTests: ['legacy adoption test'],
    }],
  }, null, 2)}\n`, 'utf8');
  const task = loadTask(paths, TASK_ID);
  const executionPlanHash = task === null ? null : canonicalExecutionPlanHash(task, [UNIT_ID]);
  if (executionPlanHash === null) throw new Error('legacy fixture execution plan is not canonical');
  writeDeliberateGoalFixtureBytes(paths, makeGoal(executionPlanHash, [UNIT_ID], lifecycle));

  const evidencePath = path.join(paths.evidenceDir, `${EVIDENCE_ID}.json`);
  if (withEvidence) {
    const evidence: CompletionEvidence = {
      schemaVersion: 1,
      kind: 'completion_evidence',
      evidenceId: EVIDENCE_ID,
      goalId: GOAL_ID,
      taskId: TASK_ID,
      unitId: UNIT_ID,
      dispatchId: DISPATCH_ID,
      dispatchGeneration: 1,
      agentId: 'qa-1',
      role: 'qa',
      outcome: 'passed',
      dodItems: ['legacy task is verified'],
      requiredTests: ['legacy adoption test'],
      testResults: [{ test: 'legacy adoption test', status: 'passed' }],
      mappings: [{ dod: 'legacy task is verified', test: 'legacy adoption test' }],
    };
    const raw = `${JSON.stringify(evidence, null, 2)}\n`;
    fs.writeFileSync(evidencePath, raw, 'utf8');
    const attempt: DispatchAttemptRecord = {
      schemaVersion: 1,
      kind: 'dispatch_attempt',
      goalId: GOAL_ID,
      taskId: TASK_ID,
      unitId: UNIT_ID,
      dispatchId: DISPATCH_ID,
      dispatchGeneration: 1,
      status: 'success',
      ownerAgentId: 'qa-1',
      adapterId: 'local-adapter',
      fence: {
        goalRevision: 0,
        dispatchId: DISPATCH_ID,
        dispatchGeneration: 1,
        executionPlanHash,
        executionPlanVersion: 1,
        issuedBy: operation('create_dispatch'),
        issuedAt: T0,
        invalidatedByOperationId: null,
        invalidatedAt: null,
      },
      result: {
        status: 'success',
        completedAt: T0,
        evidenceRefs: [{ evidenceId: EVIDENCE_ID, filePath: evidencePath, sha256: sha256(raw) }],
        resultHash: sha256('legacy-result'),
        errorCode: null,
        errorMessage: null,
      },
      createdAt: T0,
      startedAt: T0,
      lastHeartbeatAt: T0,
      updatedAt: T0,
    };
    writeDispatchAttemptRecord(paths, attempt);
  }

  const issueCoordinator = (
    operationId: string,
    generation = 1,
    allowedOperation: 'adopt_legacy_task' | 'approve_completion' | 'update_goal' = 'adopt_legacy_task',
  ): ActorContext => authority.issue({
    issuer: 'coordinator',
    actorKind: 'coordinator',
    principalId: 'coordinator-1',
    bindingGeneration: generation,
    goalId: GOAL_ID,
    allowedOperation,
    operationId,
    ttlMs: 60_000,
  });
  return { paths, authority, coordinator, eventSequencer, evidencePath, executionPlanHash, issueCoordinator };
}

function adopt(harness: Harness, operationId: string, actorContext = harness.issueCoordinator(operationId)) {
  return adoptLegacyTask({
    coordinator: harness.coordinator,
    actorContext,
    operationId,
    goalId: GOAL_ID,
    taskId: TASK_ID,
    expectedGoalRevision: 0,
    requiredDispatchGenerations: dispatchRequirements(harness),
  });
}

describe('ordinary completion approval', () => {
  it('completes a terminal-reported membership through approve_completion', () => {
    const harness = makeHarness(true);
    const operationId = randomUUID();
    const actor = harness.issueCoordinator(operationId, 1, 'approve_completion');
    harness.coordinator.submit({
      operationId,
      goalId: GOAL_ID,
      allowedOperation: 'approve_completion',
      expectedGoalRevision: 0,
      payload: { taskId: TASK_ID, requiredDispatchGenerations: dispatchRequirements(harness) },
    }, actor);

    const outcomes = harness.coordinator.drainGoal(GOAL_ID, (goal, intent, verifiedActor) => {
      const verification = harness.coordinator.verifyCompletion({
        goalId: GOAL_ID,
        taskId: TASK_ID,
        expectedGoalRevision: goal.revision,
        requiredDispatchGenerations: dispatchRequirements(harness),
        purpose: 'completion',
      });
      if (!verification.eligible) throw new Error(verification.code);
      const approvedBy: OperationReference = {
        operationId: intent.operationId,
        goalId: intent.goalId,
        allowedOperation: intent.allowedOperation,
        actor: {
          actorKind: verifiedActor.actorKind,
          principalId: verifiedActor.principalId,
          bindingGeneration: verifiedActor.bindingGeneration,
        },
        expectedGoalRevision: intent.expectedGoalRevision,
        ingressSeq: intent.ingressSeq,
        submittedAt: intent.submittedAt,
      };
      const approval: CompletionApproval = {
        approvalId: `completion:${intent.operationId}`,
        taskId: TASK_ID,
        proposalOperationId: intent.operationId,
        approvalOperationId: intent.operationId,
        coordinatorAgentId: verifiedActor.principalId,
        coordinatorBindingGeneration: verifiedActor.bindingGeneration,
        goalRevision: goal.revision,
        verificationHash: verification.verificationHash,
        executionPlanHash: verification.executionPlanHash,
        executionPlanVersion: verification.executionPlanVersion,
        decisionSnapshotHash: verification.decisionSnapshot.snapshotHash,
        approvedBy,
        approvedAt: intent.submittedAt,
      };
      const completionProof: CompletionMutationProof = {
        operationId: intent.operationId,
        goalRevision: goal.revision,
        taskId: TASK_ID,
        purpose: 'completion',
        requiredDispatchGenerations: dispatchRequirements(harness),
        verificationHash: verification.verificationHash,
        executionPlanHash: verification.executionPlanHash,
        executionPlanVersion: verification.executionPlanVersion,
        evidenceHashes: verification.evidenceRefs.map((reference) => ({
          evidenceId: reference.evidenceId,
          sha256: reference.sha256,
        })),
        actorContext: verifiedActor,
        decisionSnapshot: verification.decisionSnapshot,
      };
      return {
        goal: {
          ...goal,
          revision: goal.revision + 1,
          taskMemberships: goal.taskMemberships.map((membership) => ({
            ...membership,
            lifecycle: membership.taskId === TASK_ID ? 'completed' as const : membership.lifecycle,
          })),
          approvals: [...goal.approvals, approval],
          updatedAt: intent.submittedAt,
        },
        result: { code: 'task_completed' },
        completionProof,
      };
    }, operationId);

    expect(outcomes).toMatchObject([{ status: 'committed', result: { code: 'task_completed' } }]);
    expect(readGoalRecord(harness.paths, GOAL_ID)?.taskMemberships[0]?.lifecycle).toBe('completed');
  });
});
describe('legacy task adoption', () => {
  it('moves missing canonical generations and evidence to migration review without approval', () => {
    const harness = makeHarness(false);
    const outcome = adopt(harness, randomUUID());

    expect(outcome).toMatchObject({
      status: 'committed',
      result: { code: 'adoption_verification_required', reason: 'dispatch_unavailable' },
    });
    const goal = readGoalRecord(harness.paths, GOAL_ID);
    expect(goal?.taskMemberships[0]?.lifecycle).toBe('migration_review_required');
    expect(goal?.approvals).toEqual([]);
  });

  it('rejects forged, Administrator, and stale Coordinator capabilities', () => {
    const administratorHarness = makeHarness(false);
    expect(() => administratorHarness.authority.issue({
      issuer: 'administrator',
      actorKind: 'administrator',
      principalId: 'administrator-1',
      bindingGeneration: 1,
      goalId: GOAL_ID,
      allowedOperation: 'adopt_legacy_task',
      operationId: randomUUID(),
      ttlMs: 60_000,
    })).toThrowError(ActorContextError);

    const forgedHarness = makeHarness(false);
    const forgedOperationId = randomUUID();
    const forged = { ...forgedHarness.issueCoordinator(forgedOperationId), principalId: 'forged-coordinator' };
    expect(() => adopt(forgedHarness, forgedOperationId, forged)).toThrowError(ActorContextError);
    expect(readGoalRecord(forgedHarness.paths, GOAL_ID)?.taskMemberships[0]?.lifecycle).toBe('terminal_reported');

    const staleHarness = makeHarness(false);
    const staleOperationId = randomUUID();
    expect(() => adopt(
      staleHarness,
      staleOperationId,
      staleHarness.issueCoordinator(staleOperationId, 0),
    )).toThrowError(ActorContextError);
    expect(readGoalRecord(staleHarness.paths, GOAL_ID)?.taskMemberships[0]?.lifecycle).toBe('terminal_reported');
  });

  it('rejects a valid current-generation Coordinator capability not bound to the Goal', () => {
    const harness = makeHarness(true);
    const operationId = randomUUID();
    const actor = harness.authority.issue({
      issuer: 'coordinator',
      actorKind: 'coordinator',
      principalId: 'coordinator-2',
      bindingGeneration: 1,
      goalId: GOAL_ID,
      allowedOperation: 'adopt_legacy_task',
      operationId,
      ttlMs: 60_000,
    });
    const before = readGoalRecord(harness.paths, GOAL_ID);

    expect(() => adopt(harness, operationId, actor)).toThrowError(ActorContextError);

    const after = readGoalRecord(harness.paths, GOAL_ID);
    expect(after?.taskMemberships[0]?.lifecycle).toBe('terminal_reported');
    expect(after?.approvals).toEqual([]);
    expect(after).toEqual(before);
  });

  it('rejects a second verifier root without mutating the authoritative Goal', () => {
    const authoritative = makeHarness(false);
    const evidenceRoot = makeHarness(true);
    const operationId = randomUUID();
    const before = readGoalRecord(authoritative.paths, GOAL_ID);
    const crossRootRequest = {
      coordinator: authoritative.coordinator,
      paths: evidenceRoot.paths,
      actorContext: authoritative.issueCoordinator(operationId),
      operationId,
      goalId: GOAL_ID,
      taskId: TASK_ID,
      expectedGoalRevision: 0,
      requiredDispatchGenerations: dispatchRequirements(evidenceRoot),
    };

    expect(() => adoptLegacyTask(crossRootRequest)).toThrowError(MutationCoordinatorError);
    expect(readGoalRecord(authoritative.paths, GOAL_ID)).toEqual(before);
  });
  it('completes once with a Coordinator- and verifier-bound immutable approval', () => {
    const harness = makeHarness(true);
    const operationId = randomUUID();
    const outcome = adopt(harness, operationId);

    expect(outcome).toMatchObject({
      status: 'committed',
      result: { code: 'legacy_task_adopted', operationId },
    });
    const goal = readGoalRecord(harness.paths, GOAL_ID);
    expect(goal?.taskMemberships[0]?.lifecycle).toBe('completed');
    expect(goal?.approvals).toHaveLength(1);
    expect(goal?.approvals[0]).toMatchObject({
      taskId: TASK_ID,
      proposalOperationId: operationId,
      approvalOperationId: operationId,
      coordinatorAgentId: 'coordinator-1',
      coordinatorBindingGeneration: 1,
      goalRevision: 0,
      verificationHash: (outcome.result as Record<string, unknown>).verificationHash,
      executionPlanHash: harness.executionPlanHash,
      executionPlanVersion: 1,
      decisionSnapshotHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      approvedBy: {
        operationId,
        allowedOperation: 'adopt_legacy_task',
        actor: { actorKind: 'coordinator', principalId: 'coordinator-1', bindingGeneration: 1 },
      },
    });
  });

  it('fails closed when evidence changes after an earlier eligibility observation', () => {
    const harness = makeHarness(true);
    const requirements = dispatchRequirements(harness);
    expect(verifyCompletionEligibility({
      paths: harness.paths,
      goalId: GOAL_ID,
      taskId: TASK_ID,
      expectedGoalRevision: 0,
      requiredDispatchGenerations: requirements,
      purpose: 'legacy_adoption',
    }).eligible).toBe(true);

    fs.writeFileSync(harness.evidencePath, '{}\n', 'utf8');
    const outcome = adopt(harness, randomUUID());
    expect(outcome).toMatchObject({
      status: 'committed',
      result: { code: 'adoption_verification_required', reason: 'evidence_hash_mismatch' },
    });
    expect(readGoalRecord(harness.paths, GOAL_ID)?.approvals).toEqual([]);
  });

  it.each(['evidence', 'newer-dispatch'] as const)(
    'revalidates %s mutation after child_writes and denies completion without Goal mutation',
    (scenario) => {
      let harness: Harness;
      let armed = true;
      harness = makeHarness(true, 'terminal_reported', (point) => {
        if (!armed || point !== 'child_writes') return;
        armed = false;
        if (scenario === 'evidence') {
          fs.writeFileSync(harness.evidencePath, '{}\n', 'utf8');
          return;
        }
        const attemptPath = resolveDispatchAttemptPath(harness.paths, DISPATCH_ID, 1);
        const newer = JSON.parse(fs.readFileSync(attemptPath, 'utf8')) as DispatchAttemptRecord;
        newer.dispatchId = `${DISPATCH_ID}-new`;
        newer.dispatchGeneration = 2;
        newer.status = 'queued';
        newer.result = null;
        newer.startedAt = null;
        newer.lastHeartbeatAt = null;
        newer.fence.dispatchId = newer.dispatchId;
        newer.fence.dispatchGeneration = 2;
        writeDispatchAttemptRecord(harness.paths, newer);
      });
      const before = readGoalRecord(harness.paths, GOAL_ID);

      expect(() => adopt(harness, randomUUID())).toThrowError(MutationCoordinatorError);
      expect(readGoalRecord(harness.paths, GOAL_ID)).toEqual(before);
    },
  );

  it('rejects prepared-crash recovery after evidence becomes stale without Goal mutation', () => {
    let armed = true;
    const harness = makeHarness(true, 'terminal_reported', (point) => {
      if (armed && point === 'prepared_journal') {
        armed = false;
        throw new Error('prepared crash');
      }
    });
    const operationId = randomUUID();
    const before = readGoalRecord(harness.paths, GOAL_ID);
    expect(() => adopt(harness, operationId)).toThrow('prepared crash');
    fs.writeFileSync(harness.evidencePath, '{}\n', 'utf8');

    const recoveredSequencer = new EventSequencer(harness.paths);
    recoveredSequencer.state();
    const recovered = new MutationCoordinator({
      paths: harness.paths,
      actorAuthority: harness.authority,
      sequencingMode: 'canonical',
      eventSequencer: recoveredSequencer,
      now: () => new Date(T1),
    });
    expect(() => recovered.recoverGoal(GOAL_ID)).not.toThrow();
    expect(recovered.getOutcome(GOAL_ID, operationId)).toMatchObject({
      status: 'rejected',
      code: 'completion_revalidation_failed',
    });
    expect(recoveredSequencer.readOperationWitness(operationId)?.event).toMatchObject({
      kind: 'event_hole',
      operationId,
      plannedGoal: {
        goalId: GOAL_ID,
        revision: 1,
        hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
      reason: 'uncommitted_reservation',
    });
    expect(readGoalRecord(harness.paths, GOAL_ID)).toEqual(before);

    const laterOperationId = randomUUID();
    const recoveredHarness: Harness = {
      ...harness,
      coordinator: recovered,
      eventSequencer: recoveredSequencer,
    };
    const later = adopt(recoveredHarness, laterOperationId);
    expect(later).toMatchObject({
      status: 'committed',
      result: { code: 'adoption_verification_required' },
    });
    const receipt = recovered.getCommittedReceipt(GOAL_ID, laterOperationId);
    expect(receipt).toMatchObject({
      operationId: laterOperationId,
      goalId: GOAL_ID,
      authorityGeneration: 1,
      committedRevision: 1,
      sequencerCommitProof: {
        operationId: laterOperationId,
        authorityGeneration: 1,
        durableSequence: expect.stringMatching(/^[1-9]\d*$/),
        eventHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
      deliveryProof: {
        operationId: laterOperationId,
        authorityGeneration: 1,
        durableDeliveryId: expect.stringMatching(/^[0-9a-f]{64}$/),
        journalHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        requestHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        eventHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    });
    if (receipt === null) throw new Error('committed adoption is missing its authenticated durable receipt');
    expect(receipt.sequencerCommitProof.eventHash).toBe(receipt.deliveryProof.eventHash);
    expect(receipt.requestHash).toBe(receipt.deliveryProof.requestHash);
    expect(recoveredSequencer.verifyCommit({
      operationId: receipt.operationId,
      goalId: receipt.goalId,
      ingressSeq: receipt.ingressSeq,
      baseRevision: receipt.intent.expectedGoalRevision,
      plannedRevision: receipt.committedRevision,
      plannedGoalHash: receipt.plannedGoalHash,
      requestHash: receipt.requestHash,
      operationReference: receipt.operationReference,
      authorityGeneration: receipt.authorityGeneration,
      event: receipt.event,
    }, receipt.sequencerCommitProof)).toBe(true);
    expect(recoveredSequencer.verifyDelivery({
      operationId: receipt.operationId,
      goalId: receipt.goalId,
      committedRevision: receipt.committedRevision,
      requestHash: receipt.requestHash,
      plannedGoalHash: receipt.plannedGoalHash,
      authorityGeneration: receipt.authorityGeneration,
      eventHash: receipt.sequencerCommitProof.eventHash,
      journalHash: receipt.deliveryProof.journalHash,
    }, receipt.deliveryProof)).toBe(true);
    expect(recoveredSequencer.readOperationWitness(laterOperationId)?.event).toMatchObject({
      kind: 'event',
      operationId: laterOperationId,
      goal: {
        goalId: GOAL_ID,
        revision: 1,
        hash: receipt.plannedGoalHash,
      },
    });
    expect(readGoalRecord(harness.paths, GOAL_ID)).toMatchObject({
      revision: 1,
      taskMemberships: [{ lifecycle: 'migration_review_required' }],
    });
  });

  it('keeps stale prepared-journal completion inaccessible because no raw Goal writer exists', async () => {
    let armed = true;
    const harness = makeHarness(true, 'terminal_reported', (point) => {
      if (armed && point === 'prepared_journal') {
        armed = false;
        throw new Error('prepared crash');
      }
    });
    const operationId = randomUUID();
    const before = readGoalRecord(harness.paths, GOAL_ID);
    expect(() => adopt(harness, operationId)).toThrow('prepared crash');
    const journal = JSON.parse(fs.readFileSync(
      resolveGoalJournalPath(harness.paths, GOAL_ID, operationId),
      'utf8',
    )) as { plannedGoal: GoalRecord };
    fs.writeFileSync(harness.evidencePath, '{}\n', 'utf8');

    const goalsModule = await import('../src/state/goals.js') as Record<string, unknown>;
    expect(goalsModule).not.toHaveProperty('writeGoalRecord');
    expect(journal.plannedGoal).toMatchObject({ goalId: GOAL_ID, revision: 1 });
    expect(readGoalRecord(harness.paths, GOAL_ID)).toEqual(before);
  });
  it('keeps a live-valid prepared-journal bearer inaccessible because no raw Goal writer exists', async () => {
    let armed = true;
    const harness = makeHarness(true, 'terminal_reported', (point) => {
      if (armed && point === 'prepared_journal') {
        armed = false;
        throw new Error('prepared crash');
      }
    });
    const operationId = randomUUID();
    const before = readGoalRecord(harness.paths, GOAL_ID);
    expect(() => adopt(harness, operationId)).toThrow('prepared crash');
    const journal = JSON.parse(fs.readFileSync(
      resolveGoalJournalPath(harness.paths, GOAL_ID, operationId),
      'utf8',
    )) as { plannedGoal: GoalRecord };

    const goalsModule = await import('../src/state/goals.js') as Record<string, unknown>;
    expect(goalsModule).not.toHaveProperty('writeGoalRecord');
    expect(journal.plannedGoal).toMatchObject({ goalId: GOAL_ID, revision: 1 });
    expect(readGoalRecord(harness.paths, GOAL_ID)).toEqual(before);
  });
  it.each(['evidence', 'newer-dispatch'] as const)(
    'commits from immutable snapshots when live %s state mutates after final verification',
    (scenario) => {
      let harness: Harness;
      let armed = true;
      harness = makeHarness(true, 'terminal_reported', (point) => {
        if (!armed || point !== 'completion_verified') return;
        armed = false;
        if (scenario === 'evidence') {
          fs.writeFileSync(harness.evidencePath, '{}\n', 'utf8');
          return;
        }
        const attemptPath = resolveDispatchAttemptPath(harness.paths, DISPATCH_ID, 1);
        const newer = JSON.parse(fs.readFileSync(attemptPath, 'utf8')) as DispatchAttemptRecord;
        newer.dispatchId = `${DISPATCH_ID}-post-verification`;
        newer.dispatchGeneration = 2;
        newer.status = 'queued';
        newer.result = null;
        newer.startedAt = null;
        newer.lastHeartbeatAt = null;
        newer.fence.dispatchId = newer.dispatchId;
        newer.fence.dispatchGeneration = 2;
        writeDispatchAttemptRecord(harness.paths, newer);
      });
      const operationId = randomUUID();
      const outcome = adopt(harness, operationId);

      expect(outcome.status).toBe('committed');
      const goal = readGoalRecord(harness.paths, GOAL_ID);
      const journal = JSON.parse(fs.readFileSync(
        resolveGoalJournalPath(harness.paths, GOAL_ID, operationId),
        'utf8',
      )) as { completionProof: { decisionSnapshot: { snapshotHash: string } } };
      expect(goal?.approvals[0]?.decisionSnapshotHash)
        .toBe(journal.completionProof.decisionSnapshot.snapshotHash);
      expect(goal?.taskMemberships[0]?.lifecycle).toBe('completed');
    },
  );
  it('recovers a prepared completion from its durable authenticated verification receipt', () => {
    let armed = true;
    const harness = makeHarness(true, 'terminal_reported', (point) => {
      if (armed && point === 'prepared_journal') {
        armed = false;
        throw new Error('prepared crash');
      }
    });
    const operationId = randomUUID();
    expect(() => adopt(harness, operationId)).toThrow('prepared crash');
    expect(readGoalRecord(harness.paths, GOAL_ID)?.taskMemberships[0]?.lifecycle).toBe('terminal_reported');

    const recoveredSequencer = new EventSequencer(harness.paths);
    recoveredSequencer.state();
    const recovered = new MutationCoordinator({
      paths: harness.paths,
      actorAuthority: harness.authority,
      sequencingMode: 'canonical',
      eventSequencer: recoveredSequencer,
      now: () => new Date(T1),
    });
    recovered.recoverGoal(GOAL_ID);

    const goal = readGoalRecord(harness.paths, GOAL_ID);
    expect(goal?.taskMemberships[0]?.lifecycle).toBe('completed');
    expect(goal?.approvals).toHaveLength(1);
  });
  it('deduplicates an exact operation retry without adding another approval', () => {
    const harness = makeHarness(true);
    const operationId = randomUUID();
    const actor = harness.issueCoordinator(operationId);
    const first = adopt(harness, operationId, actor);
    const retry = adopt(harness, operationId, actor);

    expect(first.status).toBe('committed');
    expect(retry).toMatchObject({ status: 'committed', deduplicated: true });
    expect(readGoalRecord(harness.paths, GOAL_ID)?.approvals).toHaveLength(1);
  });

  it('rejects a committed operationId reused with a different expected revision', () => {
    const harness = makeHarness(true);
    const operationId = randomUUID();
    const actor = harness.issueCoordinator(operationId);
    const first = adopt(harness, operationId, actor);

    expect(first.status).toBe('committed');
    const beforeConflict = readGoalRecord(harness.paths, GOAL_ID);
    expect(beforeConflict?.approvals).toHaveLength(1);

    let conflict: unknown;
    try {
      adoptLegacyTask({
        coordinator: harness.coordinator,
        actorContext: actor,
        operationId,
        goalId: GOAL_ID,
        taskId: TASK_ID,
        expectedGoalRevision: 1,
        requiredDispatchGenerations: dispatchRequirements(harness),
      });
    } catch (error) {
      conflict = error;
    }

    expect(conflict).toBeInstanceOf(MutationCoordinatorError);
    expect(conflict).toMatchObject({ code: 'operation_id_conflict' });
    const afterConflict = readGoalRecord(harness.paths, GOAL_ID);
    expect(afterConflict?.approvals).toHaveLength(1);
    expect(afterConflict?.approvals[0]).toEqual(beforeConflict?.approvals[0]);
    expect(afterConflict).toEqual(beforeConflict);
  });

  it.each(['newer-generation', 'failed-dispatch', 'stale-fence', 'plan-substitution'] as const)(
    'denies legacy adoption verification for %s without mutating the Goal',
    (scenario) => {
      const harness = makeHarness(true);
      const before = readGoalRecord(harness.paths, GOAL_ID);
      const attemptPath = resolveDispatchAttemptPath(harness.paths, DISPATCH_ID, 1);
      if (scenario === 'newer-generation') {
        const newer = JSON.parse(fs.readFileSync(attemptPath, 'utf8')) as DispatchAttemptRecord;
        newer.dispatchId = `${DISPATCH_ID}-new`;
        newer.dispatchGeneration = 2;
        newer.status = 'queued';
        newer.result = null;
        newer.startedAt = null;
        newer.lastHeartbeatAt = null;
        newer.fence.dispatchId = newer.dispatchId;
        newer.fence.dispatchGeneration = 2;
        writeDispatchAttemptRecord(harness.paths, newer);
      } else if (scenario === 'plan-substitution') {
        const taskPath = path.join(harness.paths.tasksDir, `${TASK_ID}.meta.json`);
        const task = JSON.parse(fs.readFileSync(taskPath, 'utf8')) as Record<string, unknown>;
        const units = task.executionUnits as Array<Record<string, unknown>>;
        units[0]!.dod = 'substituted after dispatch';
        fs.writeFileSync(taskPath, `${JSON.stringify(task, null, 2)}\n`, 'utf8');
      } else {
        const attempt = JSON.parse(fs.readFileSync(attemptPath, 'utf8')) as Record<string, unknown>;
        if (scenario === 'failed-dispatch') {
          attempt.status = 'failed';
          (attempt.result as Record<string, unknown>).status = 'failed';
        } else {
          (attempt.fence as Record<string, unknown>).goalRevision = 1;
        }
        fs.writeFileSync(attemptPath, `${JSON.stringify(attempt, null, 2)}\n`, 'utf8');
      }

      const result = verifyCompletionEligibility({
        paths: harness.paths,
        goalId: GOAL_ID,
        taskId: TASK_ID,
        expectedGoalRevision: 0,
        requiredDispatchGenerations: dispatchRequirements(harness),
        purpose: 'legacy_adoption',
      });

      expect(result.eligible).toBe(false);
      expect(readGoalRecord(harness.paths, GOAL_ID)).toEqual(before);
    },
  );

  it('rejects a stale expected Goal revision without mutation', () => {
    const harness = makeHarness(true);
    const before = readGoalRecord(harness.paths, GOAL_ID);
    expect(verifyCompletionEligibility({
      paths: harness.paths,
      goalId: GOAL_ID,
      taskId: TASK_ID,
      expectedGoalRevision: 1,
      requiredDispatchGenerations: dispatchRequirements(harness),
      purpose: 'legacy_adoption',
    })).toMatchObject({ eligible: false, code: 'goal_revision_mismatch' });
    expect(readGoalRecord(harness.paths, GOAL_ID)).toEqual(before);
  });

  it('rejects changed-payload operationId reuse without mutation', () => {
    const harness = makeHarness(true);
    const operationId = randomUUID();
    const actor = harness.issueCoordinator(operationId);
    expect(adopt(harness, operationId, actor).status).toBe('committed');
    const before = readGoalRecord(harness.paths, GOAL_ID);

    expect(() => adoptLegacyTask({
      coordinator: harness.coordinator,
      actorContext: actor,
      operationId,
      goalId: GOAL_ID,
      taskId: TASK_ID,
      expectedGoalRevision: 0,
      requiredDispatchGenerations: {
        ...dispatchRequirements(harness),
        unexpected: {
          dispatchId: 'changed',
          dispatchGeneration: 1,
          executionPlanHash: harness.executionPlanHash,
          executionPlanVersion: 1,
        },
      },
    })).toThrowError(MutationCoordinatorError);
    expect(readGoalRecord(harness.paths, GOAL_ID)).toEqual(before);
  });

  it.each(['approval-less-completion', 'orphan-approval'] as const)(
    'rejects canonical %s atomically',
    (scenario) => {
      const harness = makeHarness(true);
      const current = readGoalRecord(harness.paths, GOAL_ID);
      if (current === null) throw new Error('fixture Goal missing');
      const plan = current.taskMemberships[0]!.executionPlan;
      if (plan === undefined) throw new Error('fixture plan missing');
      const next: GoalRecord = {
        ...current,
        revision: 1,
        taskMemberships: current.taskMemberships.map((membership) => ({
          ...membership,
          lifecycle: scenario === 'approval-less-completion' ? 'completed' as const : membership.lifecycle,
        })),
        approvals: scenario === 'orphan-approval'
          ? [{
              approvalId: 'orphan',
              taskId: TASK_ID,
              proposalOperationId: 'orphan',
              approvalOperationId: 'orphan',
              coordinatorAgentId: 'coordinator-1',
              coordinatorBindingGeneration: 1,
              goalRevision: 0,
              verificationHash: sha256('verification'),
              executionPlanHash: plan.executionPlanHash,
              executionPlanVersion: plan.executionPlanVersion,
              approvedBy: {
                ...operation('adopt_legacy_task'),
                operationId: 'orphan',
                actor: { actorKind: 'coordinator', principalId: 'coordinator-1', bindingGeneration: 1 },
              },
              approvedAt: T0,
            }]
          : [],
        updatedAt: T1,
      };

      expect(() => validateGoalRecordTransition(current, next)).toThrow();
      expect(readGoalRecord(harness.paths, GOAL_ID)).toEqual(current);
    },
  );
  it('rejects silent required-unit shrinkage without mutating the Goal', () => {
    const harness = makeHarness(true);
    const current = readGoalRecord(harness.paths, GOAL_ID);
    if (current === null) throw new Error('fixture Goal missing');
    const next: GoalRecord = {
      ...current,
      revision: 1,
      taskMemberships: current.taskMemberships.map((membership) => ({
        ...membership,
        requiredUnitIds: [],
      })),
      updatedAt: T1,
    };

    expect(() => validateGoalRecordTransition(current, next)).toThrow();
    expect(readGoalRecord(harness.paths, GOAL_ID)).toEqual(current);
  });
  it.each(['nonzero', 'terminal'] as const)(
    'rejects %s initial Goal bootstrap',
    (scenario) => {
      const paths = makePaths();
      const populated = makeGoal(sha256('bootstrap-plan'));
      const bootstrap: GoalRecord = {
        ...populated,
        revision: scenario === 'nonzero' ? 1 : 0,
        status: scenario === 'terminal' ? 'completed' : 'open',
        taskMemberships: [],
        coordinatorBinding: {
          coordinatorAgentId: null,
          bindingGeneration: 0,
          changedBy: operation('create_goal'),
          changedAt: T0,
        },
        approvals: [],
        legacyProvenance: [],
      };

      expect(() => bootstrapGoalRecord(paths, bootstrap)).toThrow(/open, empty revision-zero/);
      expect(readGoalRecord(paths, GOAL_ID)).toBeNull();
    },
  );
  it.each(['completed-membership', 'initial-approval'] as const)(
    'rejects revision-zero bootstrap with %s',
    (scenario) => {
      const paths = makePaths();
      const bootstrap = makeGoal(
        sha256('bootstrap-plan'),
        [UNIT_ID],
        scenario === 'completed-membership' ? 'completed' : 'terminal_reported',
      );
      if (scenario === 'initial-approval') {
        bootstrap.approvals = [{
          approvalId: 'bootstrap-approval',
          taskId: TASK_ID,
          proposalOperationId: 'bootstrap',
          approvalOperationId: 'bootstrap',
          coordinatorAgentId: 'coordinator-1',
          coordinatorBindingGeneration: 1,
          goalRevision: 0,
          verificationHash: sha256('bootstrap-verification'),
          approvedAt: T0,
        }];
      }

      expect(() => bootstrapGoalRecord(paths, bootstrap)).toThrow();
      expect(readGoalRecord(paths, GOAL_ID)).toBeNull();
    },
  );
  it('rejects a fully populated forged completion approval without mutation', () => {
    const harness = makeHarness(true);
    const current = readGoalRecord(harness.paths, GOAL_ID);
    if (current === null) throw new Error('fixture Goal missing');
    const plan = current.taskMemberships[0]!.executionPlan;
    if (plan === undefined) throw new Error('fixture plan missing');
    const operationId = randomUUID();
    const approvedBy = operation('adopt_legacy_task');
    approvedBy.operationId = operationId;
    approvedBy.actor = {
      actorKind: 'coordinator',
      principalId: 'coordinator-1',
      bindingGeneration: 1,
    };
    const forged: GoalRecord = {
      ...current,
      revision: 1,
      taskMemberships: current.taskMemberships.map((membership) => ({
        ...membership,
        lifecycle: 'completed' as const,
      })),
      approvals: [{
        approvalId: `legacy-adoption:${operationId}`,
        taskId: TASK_ID,
        proposalOperationId: operationId,
        approvalOperationId: operationId,
        coordinatorAgentId: 'coordinator-1',
        coordinatorBindingGeneration: 1,
        goalRevision: 0,
        verificationHash: sha256('forged-verification'),
        executionPlanHash: plan.executionPlanHash,
        executionPlanVersion: plan.executionPlanVersion,
        decisionSnapshotHash: sha256('forged-snapshot'),
        approvedBy,
        approvedAt: T0,
      }],
      updatedAt: T1,
    };

    expect(() => validateGoalRecordTransition(current, forged)).not.toThrow();
    const actor = harness.issueCoordinator(operationId, 1, 'update_goal');
    harness.coordinator.submit({
      operationId,
      goalId: GOAL_ID,
      allowedOperation: 'update_goal',
      expectedGoalRevision: current.revision,
      payload: { kind: 'forged_completion_attempt' },
    }, actor);
    expect(() => harness.coordinator.drainGoal(GOAL_ID, () => ({
      goal: forged,
      result: { forged: true },
      event: { type: 'forged_completion_attempted' },
    }), operationId)).toThrowError(MutationCoordinatorError);
    expect(readGoalRecord(harness.paths, GOAL_ID)).toEqual(current);
  });
  it('keeps both ordinary completion and legacy adoption closed to a nonterminal legacy lifecycle', () => {
    const harness = makeHarness(true, 'grandfathered_open');
    const requirements = dispatchRequirements(harness);
    const ordinary = verifyCompletionEligibility({
      paths: harness.paths,
      goalId: GOAL_ID,
      taskId: TASK_ID,
      expectedGoalRevision: 0,
      requiredDispatchGenerations: requirements,
    });
    const adoption = verifyCompletionEligibility({
      paths: harness.paths,
      goalId: GOAL_ID,
      taskId: TASK_ID,
      expectedGoalRevision: 0,
      requiredDispatchGenerations: requirements,
      purpose: 'legacy_adoption',
    });

    expect(ordinary).toMatchObject({ eligible: false, code: 'task_not_member' });
    expect(adoption).toMatchObject({ eligible: false, code: 'task_not_member' });
  });
});
