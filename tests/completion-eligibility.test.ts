import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { dispatchTask } from '../src/orchestration/dispatch.js';
import {
  type DispatchAttemptRecord,
  writeDispatchAttemptRecord,
} from '../src/state/dispatch-attempts.js';
import {
  ActorContextAuthority,
  deriveActorAuthorityFloorFile,
} from '../src/state/actor-context.js';
import { type OperationReference } from '../src/state/control-plane-schema.js';
import { bootstrapGoalRecord, type GoalRecord } from '../src/state/goals.js';
import { MutationCoordinator, mutationOperationReference } from '../src/state/mutation-coordinator.js';
import { EventSequencer } from '../src/state/event-sequencer.js';
import { buildTaskPlanChildWrite, readCanonicalTaskPlan, type TaskExecutionPlan } from '../src/state/task-plans.js';
import {
  ensureBaseState,
  resolveDispatchAttemptPath,
  resolveGoalPath,
  resolvePaths,
  type ZigrixPaths,
} from '../src/state/paths.js';
import { loadTask, type ZigrixTask } from '../src/state/tasks.js';
import {
  type CompletionEvidence,
  canonicalExecutionPlanHash,
  type RequiredDispatchGeneration,
  verifyCompletionEligibility,
} from '../src/state/verify.js';
import { writeDeliberateGoalFixtureBytes } from './helpers/goal-store.js';

const NOW = '2026-07-13T00:00:00.000Z';

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function makeTempSetup() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-completion-'));
  const config = zigrixConfigSchema.parse({
    ...structuredClone(defaultConfig),
    paths: {
      baseDir,
      tasksDir: path.join(baseDir, 'tasks'),
      evidenceDir: path.join(baseDir, 'evidence'),
      promptsDir: path.join(baseDir, 'prompts'),
      eventsFile: path.join(baseDir, 'tasks.jsonl'),
      indexFile: path.join(baseDir, 'index.json'),
      runsDir: path.join(baseDir, 'runs'),
      rulesDir: path.join(baseDir, 'rules'),
    },
    agents: {
      registry: {
        'orch-main': { label: 'orch-main', role: 'orchestrator', runtime: 'openclaw', enabled: true, metadata: {} },
        'qa-main': { label: 'qa-main', role: 'qa', runtime: 'openclaw', enabled: true, metadata: {} },
      },
      orchestration: {
        participants: ['orch-main', 'qa-main'],
        excluded: [],
        orchestratorId: 'orch-main',
      },
    },
  });
  const paths = resolvePaths(config);
  ensureBaseState(paths);
  return { paths, config };
}

function operation(
  goalId: string,
  allowedOperation: OperationReference['allowedOperation'],
  expectedGoalRevision = 0,
): OperationReference {
  return {
    operationId: `${allowedOperation}-operation`,
    goalId,
    allowedOperation,
    actor: { actorKind: 'administrator', principalId: 'admin-main', bindingGeneration: 1 },
    expectedGoalRevision,
    ingressSeq: null,
    submittedAt: NOW,
  };
}

function makeGoal(goalId: string, taskId: string, unitIds: string[], executionPlanHash: string): GoalRecord {
  const addedBy = operation(goalId, 'add_task', 1);
  return {
    schemaVersion: 1,
    kind: 'goal',
    goalId,
    revision: 5,
    status: 'open',
    taskMemberships: [{
      taskId,
      lifecycle: 'terminal_reported',
      requiredUnitIds: unitIds,
      executionPlan: { executionPlanHash, executionPlanVersion: 1, changedBy: addedBy },
      addedBy,
      addedAt: NOW,
    }],
    dagEdges: [],
    coordinatorBinding: {
      coordinatorAgentId: 'coordinator-main',
      bindingGeneration: 1,
      changedBy: operation(goalId, 'bind_coordinator'),
      changedAt: NOW,
    },
    administratorBindingGeneration: 1,
    approvals: [],
    legacyProvenance: [],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function persistPopulatedGoal(paths: ZigrixPaths, populatedGoal: GoalRecord, canonicalPlan?: TaskExecutionPlan): void {
  const initial: GoalRecord = {
    ...populatedGoal,
    revision: 0,
    taskMemberships: [],
    coordinatorBinding: {
      coordinatorAgentId: null,
      bindingGeneration: 0,
      changedBy: operation(populatedGoal.goalId, 'create_goal'),
      changedAt: NOW,
    },
  };
  const eventSequencer = new EventSequencer(paths);
  eventSequencer.state();
  bootstrapGoalRecord(paths, initial);

  const nonceLedgerFile = path.join(paths.ingressDir, 'actor-nonces.json');
  const authority = new ActorContextAuthority({
    issuers: {
      fixture: {
        secret: 'completion-eligibility-fixture-secret-at-least-32-bytes',
        allowedActorKinds: ['administrator'],
      },
    },
    nonceLedgerFile,
    authorityFloorFile: deriveActorAuthorityFloorFile(nonceLedgerFile),
    now: () => new Date(NOW),
    nonceFactory: () => randomUUID(),
  });
  const coordinator = new MutationCoordinator({
    paths,
    actorAuthority: authority,
    sequencingMode: 'canonical',
    eventSequencer,
    now: () => new Date(NOW),
  });
  let current = initial;
  const commit = (
    allowedOperation: OperationReference['allowedOperation'],
    planGoal: (goal: Readonly<GoalRecord>, reference: OperationReference) => GoalRecord,
  ): void => {
    const operationId = randomUUID();
    const actor = authority.issue({
      issuer: 'fixture',
      actorKind: 'administrator',
      principalId: 'admin-main',
      bindingGeneration: 1,
      goalId: populatedGoal.goalId,
      allowedOperation,
      operationId,
      ttlMs: 60_000,
    });
    coordinator.submit({
      operationId,
      goalId: populatedGoal.goalId,
      allowedOperation,
      expectedGoalRevision: current.revision,
      payload: {},
    }, actor);
    let committedGoal: GoalRecord | undefined;
    const outcome = coordinator.drainGoal(
      populatedGoal.goalId,
      (goal, intent, verifiedActor) => {
        committedGoal = planGoal(goal, mutationOperationReference(intent, verifiedActor));
        const membership = committedGoal.taskMemberships[0];
        const childWrites = canonicalPlan !== undefined && allowedOperation === 'add_task'
          ? [buildTaskPlanChildWrite(paths, {
              schemaVersion: 1, kind: 'canonical_task_plan', goalId: goal.goalId,
              taskId: canonicalPlan.taskId,
              executionPlanHash: membership!.executionPlan!.executionPlanHash,
              executionPlanVersion: membership!.executionPlan!.executionPlanVersion,
              requiredUnitIds: membership!.requiredUnitIds,
              executionUnits: canonicalPlan.executionUnits!,
              changedBy: mutationOperationReference(intent, verifiedActor),
            })]
          : [];
        return { goal: committedGoal, childWrites, result: { fixture: 'populated_goal' } };
      },
      operationId,
    )[0];
    if (outcome?.status !== 'committed' || committedGoal === undefined) {
      throw new Error(`failed to commit populated Goal fixture: ${outcome?.status ?? 'missing outcome'}`);
    }
    current = committedGoal;
  };

  commit('bind_coordinator', (goal, reference) => ({
    ...goal,
    revision: 1,
    coordinatorBinding: {
      ...populatedGoal.coordinatorBinding,
      changedBy: reference,
    },
  }));
  commit('add_task', (goal, reference) => ({
    ...goal,
    revision: 2,
    taskMemberships: [{
      ...populatedGoal.taskMemberships[0]!,
      lifecycle: 'pending',
      executionPlan: {
        ...populatedGoal.taskMemberships[0]!.executionPlan!,
        changedBy: reference,
      },
      addedBy: reference,
    }],
  }));
  commit('update_goal', (goal) => ({
    ...goal,
    revision: 3,
    taskMemberships: [{ ...goal.taskMemberships[0]!, lifecycle: 'active' }],
  }));
  commit('update_goal', (goal) => ({
    ...goal,
    revision: 4,
    taskMemberships: [{ ...goal.taskMemberships[0]!, lifecycle: 'terminal_pending_report' }],
  }));
  commit('update_goal', (goal) => ({
    ...goal,
    revision: 5,
    taskMemberships: [{ ...goal.taskMemberships[0]!, lifecycle: 'terminal_reported' }],
  }));
}

function makeEvidence(
  evidenceId: string,
  goalId: string,
  taskId: string,
  unitId: string,
  dispatchId: string,
  dispatchGeneration: number,
): CompletionEvidence {
  return {
    schemaVersion: 1,
    kind: 'completion_evidence',
    evidenceId,
    goalId,
    taskId,
    unitId,
    dispatchId,
    dispatchGeneration,
    agentId: `owner-${unitId}`,
    role: 'qa',
    outcome: 'passed',
    dodItems: [`${unitId} works`],
    requiredTests: [`${unitId} test`],
    testResults: [{ test: `${unitId} test`, status: 'passed' }],
    mappings: [{ dod: `${unitId} works`, test: `${unitId} test` }],
  };
}

function makeAttempt(params: {
  goalId: string;
  taskId: string;
  unitId: string;
  dispatchId: string;
  dispatchGeneration: number;
  evidenceId: string;
  evidencePath: string;
  evidenceHash: string;
  executionPlanHash: string;
}): DispatchAttemptRecord {
  const attempt: DispatchAttemptRecord = {
    schemaVersion: 1,
    kind: 'dispatch_attempt',
    goalId: params.goalId,
    taskId: params.taskId,
    unitId: params.unitId,
    dispatchId: params.dispatchId,
    dispatchGeneration: params.dispatchGeneration,
    status: 'success',
    ownerAgentId: `owner-${params.unitId}`,
    adapterId: 'local-adapter',
    fence: {
      goalRevision: 5,
      dispatchId: params.dispatchId,
      dispatchGeneration: params.dispatchGeneration,
      executionPlanHash: params.executionPlanHash,
      executionPlanVersion: 1,
      issuedBy: operation(params.goalId, 'create_dispatch', 5),
      issuedAt: NOW,
      invalidatedByOperationId: null,
      invalidatedAt: null,
    },
    result: {
      status: 'success',
      completedAt: NOW,
      evidenceRefs: [{ evidenceId: params.evidenceId, filePath: params.evidencePath, sha256: params.evidenceHash }],
      resultHash: `result-${params.unitId}`,
      errorCode: null,
      errorMessage: null,
    },
    createdAt: NOW,
    startedAt: NOW,
    lastHeartbeatAt: NOW,
    updatedAt: NOW,
  };
  return attempt;
}

type Fixture = ReturnType<typeof createFixture>;

function createFixture(
  unitIds = ['unit-a'],
  verificationUnitIds: readonly string[] = unitIds,
  canonicalPlan = false,
) {
  const { paths } = makeTempSetup();
  const goalId = 'goal-1';
  const taskId = 'TASK-20260713-001';
  const task: ZigrixTask = {
    taskId,
    title: 'completion fixture',
    description: 'completion fixture',
    scale: 'normal',
    status: 'IN_PROGRESS',
    createdAt: NOW,
    updatedAt: NOW,
    requiredAgents: unitIds.map((unitId) => `owner-${unitId}`),
    workerSessions: {},
    executionUnits: unitIds.map((unitId) => ({
      id: unitId,
      title: unitId,
      kind: verificationUnitIds.includes(unitId) ? 'verification' : 'implementation',
      owner: `owner-${unitId}`,
      workPackage: 'completion',
      dependsOn: [],
      parallel: true,
      status: 'completed',
      dod: `${unitId} works`,
      requiredTests: [`${unitId} test`],
    })),
  };
  if (!canonicalPlan) {
    fs.writeFileSync(path.join(paths.tasksDir, `${taskId}.meta.json`), `${JSON.stringify(task, null, 2)}\n`, 'utf8');
  }
  const executionPlanHash = canonicalExecutionPlanHash(task, unitIds);
  if (executionPlanHash === null) throw new Error('fixture execution plan is not canonical');
  const populatedGoal = makeGoal(goalId, taskId, unitIds, executionPlanHash);
  persistPopulatedGoal(paths, populatedGoal, canonicalPlan ? task : undefined);
  const requiredDispatchGenerations: Record<string, RequiredDispatchGeneration> = {};
  const evidencePaths: Record<string, string> = {};
  const attemptPaths: Record<string, string> = {};

  for (const unitId of unitIds) {
    const dispatchId = `dispatch-${unitId}`;
    const evidenceId = `evidence-${unitId}`;
    const evidencePath = path.join(paths.evidenceDir, `${evidenceId}.json`);
    const evidence = makeEvidence(evidenceId, goalId, taskId, unitId, dispatchId, 1);
    evidence.role = verificationUnitIds.includes(unitId) ? 'qa' : 'worker';
    const raw = `${JSON.stringify(evidence, null, 2)}\n`;
    fs.writeFileSync(evidencePath, raw, 'utf8');
    writeDispatchAttemptRecord(paths, makeAttempt({
      goalId,
      taskId,
      unitId,
      dispatchId,
      dispatchGeneration: 1,
      evidenceId,
      evidencePath,
      evidenceHash: sha256(raw),
      executionPlanHash,
    }));
    requiredDispatchGenerations[unitId] = {
      dispatchId,
      dispatchGeneration: 1,
      executionPlanHash,
      executionPlanVersion: 1,
    };
    evidencePaths[unitId] = evidencePath;
    attemptPaths[unitId] = resolveDispatchAttemptPath(paths, dispatchId, 1);
  }

  return { paths, goalId, taskId, requiredDispatchGenerations, evidencePaths, attemptPaths };
}
function createDispatchedFixture(): Fixture {
  const { paths, config } = makeTempSetup();
  const dispatched = dispatchTask(paths, config, {
    title: 'canonical completion fixture',
    description: 'Verify authoritative dispatch completion requirements',
    scale: 'normal',
  });
  const taskId = String(dispatched.taskId);
  const task = loadTask(paths, taskId);
  const units = task?.executionUnits;
  if (!units || units.length === 0) {
    throw new Error('dispatchTask did not persist execution units');
  }

  const goalId = 'goal-dispatched';
  const unitIds = units.map((unit) => unit.id);
  const executionPlanHash = canonicalExecutionPlanHash(task, unitIds);
  if (executionPlanHash === null) throw new Error('dispatched fixture execution plan is not canonical');
  const populatedGoal = makeGoal(goalId, taskId, unitIds, executionPlanHash);
  persistPopulatedGoal(paths, populatedGoal);

  const allDodItems = units.map((unit) => unit.dod);
  const allRequiredTests = units.flatMap((unit) => [...unit.requiredTests]);
  const allMappings = units.map((unit) => ({
    dod: unit.dod,
    test: unit.requiredTests[0],
  }));
  const requiredDispatchGenerations: Record<string, RequiredDispatchGeneration> = {};
  const evidencePaths: Record<string, string> = {};
  const attemptPaths: Record<string, string> = {};

  for (const unit of units) {
    const dispatchId = `dispatch-${unit.id}`;
    const evidenceId = `evidence-${unit.id}`;
    const evidencePath = path.join(paths.evidenceDir, `${evidenceId}.json`);
    const evidence = makeEvidence(evidenceId, goalId, taskId, unit.id, dispatchId, 1);
    const isVerificationUnit = unit.kind === 'verification';
    evidence.agentId = unit.owner;
    evidence.role = isVerificationUnit ? 'qa' : 'worker';
    evidence.dodItems = isVerificationUnit ? allDodItems : [unit.dod];
    evidence.requiredTests = isVerificationUnit ? allRequiredTests : [...unit.requiredTests];
    evidence.testResults = evidence.requiredTests.map((test) => ({ test, status: 'passed' }));
    evidence.mappings = isVerificationUnit
      ? allMappings
      : [{ dod: unit.dod, test: unit.requiredTests[0] }];
    const raw = `${JSON.stringify(evidence, null, 2)}\n`;
    fs.writeFileSync(evidencePath, raw, 'utf8');

    const attempt = makeAttempt({
      goalId,
      taskId,
      unitId: unit.id,
      dispatchId,
      dispatchGeneration: 1,
      evidenceId,
      evidencePath,
      evidenceHash: sha256(raw),
      executionPlanHash,
    });
    attempt.ownerAgentId = unit.owner;
    writeDispatchAttemptRecord(paths, attempt);
    requiredDispatchGenerations[unit.id] = {
      dispatchId,
      dispatchGeneration: 1,
      executionPlanHash,
      executionPlanVersion: 1,
    };
    evidencePaths[unit.id] = evidencePath;
    attemptPaths[unit.id] = resolveDispatchAttemptPath(paths, dispatchId, 1);
  }

  return { paths, goalId, taskId, requiredDispatchGenerations, evidencePaths, attemptPaths };
}

function verify(fixture: Fixture, requiredDispatchGenerations = fixture.requiredDispatchGenerations) {
  return verifyCompletionEligibility({
    paths: fixture.paths,
    goalId: fixture.goalId,
    taskId: fixture.taskId,
    expectedGoalRevision: 5,
    requiredDispatchGenerations,
  });
}

function updateAttempt(fixture: Fixture, unitId: string, mutate: (attempt: Record<string, unknown>) => void): void {
  const filePath = fixture.attemptPaths[unitId] as string;
  const attempt = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
  mutate(attempt);
  fs.writeFileSync(filePath, `${JSON.stringify(attempt, null, 2)}\n`, 'utf8');
}

function updateEvidence(fixture: Fixture, unitId: string, value: unknown): void {
  const evidencePath = fixture.evidencePaths[unitId] as string;
  const raw = typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`;
  fs.writeFileSync(evidencePath, raw, 'utf8');
  updateAttempt(fixture, unitId, (attempt) => {
    const result = attempt.result as Record<string, unknown>;
    const reference = (result.evidenceRefs as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    reference.sha256 = sha256(raw);
  });
}

function readEvidence(fixture: Fixture, unitId: string): CompletionEvidence {
  return JSON.parse(fs.readFileSync(fixture.evidencePaths[unitId] as string, 'utf8')) as CompletionEvidence;
}

describe('completion eligibility', () => {
  it('verifies a journal-published canonical task plan without legacy task prepopulation', () => {
    const fixture = createFixture(['unit-a'], ['unit-a'], true);
    expect(fs.readdirSync(fixture.paths.tasksDir)).toEqual([]);
    expect(readCanonicalTaskPlan(fixture.paths, fixture.goalId, fixture.taskId))
      .toMatchObject({ executionPlanVersion: 1, requiredUnitIds: ['unit-a'] });
    expect(verify(fixture)).toMatchObject({ eligible: true, goalRevision: 5 });
  });

  it('verifies terminal-pending evidence before proposal but keeps active tasks ineligible', () => {
    const fixture = createFixture(['unit-a'], ['unit-a'], true);
    const goalPath = resolveGoalPath(fixture.paths, fixture.goalId);
    const current = JSON.parse(fs.readFileSync(goalPath, 'utf8')) as GoalRecord;
    current.taskMemberships[0]!.lifecycle = 'terminal_pending_report';
    writeDeliberateGoalFixtureBytes(fixture.paths, current);
    expect(verify(fixture)).toMatchObject({ eligible: true, goalRevision: 5 });
    current.taskMemberships[0]!.lifecycle = 'active';
    writeDeliberateGoalFixtureBytes(fixture.paths, current);
    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'task_not_member' });
  });

  it('accepts immutable issuance fences after later Goal revisions without rewriting dispatch provenance', () => {
    const fixture = createFixture();
    for (const unitId of Object.keys(fixture.attemptPaths)) {
      updateAttempt(fixture, unitId, (attempt) => {
        const fence = attempt.fence as DispatchAttemptRecord['fence'];
        fence.goalRevision = 4;
        fence.issuedBy.expectedGoalRevision = 4;
      });
    }
    expect(verify(fixture)).toMatchObject({ eligible: true, goalRevision: 5 });
    expect(verifyCompletionEligibility({
      paths: fixture.paths,
      goalId: fixture.goalId,
      taskId: fixture.taskId,
      expectedGoalRevision: 4,
      requiredDispatchGenerations: fixture.requiredDispatchGenerations,
    })).toMatchObject({ eligible: false, code: 'goal_revision_mismatch' });
    for (const attemptPath of Object.values(fixture.attemptPaths)) {
      expect(JSON.parse(fs.readFileSync(attemptPath, 'utf8')).fence)
        .toMatchObject({ goalRevision: 4, issuedBy: { expectedGoalRevision: 4 } });
    }
    updateAttempt(fixture, 'unit-a', (attempt) => {
      const fence = attempt.fence as DispatchAttemptRecord['fence'];
      fence.goalRevision = 6;
      fence.issuedBy.expectedGoalRevision = 6;
    });
    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'dispatch_not_successful' });
  });

  it('accepts canonical evidence for the authoritative plan persisted by dispatchTask', () => {
    const fixture = createDispatchedFixture();
    const task = loadTask(fixture.paths, fixture.taskId);

    expect(task?.executionUnits?.map((unit) => ({
      id: unit.id,
      requiredTests: unit.requiredTests,
    }))).toEqual([
      { id: 'U1', requiredTests: ['validate documented scope, constraints, and edge cases'] },
      { id: 'U2', requiredTests: ['validate execution-unit dependencies and work-package assignments'] },
      { id: 'U3', requiredTests: ['run implementation checks for every required work package'] },
      { id: 'U4', requiredTests: ['run the planned QA and regression suite'] },
      { id: 'U5', requiredTests: ['validate the final report and deployment decision'] },
    ]);

    const result = verify(fixture);
    expect(result.eligible).toBe(true);
    if (result.eligible) {
      expect(result.goalRevision).toBe(5);
      expect(result.executionPlanHash).toMatch(/^[a-f0-9]{64}$/);
      expect(result.executionPlanVersion).toBe(1);
      expect(result.unitResults.map((unit) => unit.unitId)).toEqual(['U1', 'U2', 'U3', 'U4', 'U5']);
      expect(result.evidenceRefs.map((reference) => reference.evidenceId)).toEqual([
        'evidence-U1',
        'evidence-U2',
        'evidence-U3',
        'evidence-U4',
        'evidence-U5',
      ]);
    }
  });

  it('keeps legacy tasks readable but ineligible without an authoritative required-test plan', () => {
    const fixture = createFixture();
    const taskPath = path.join(fixture.paths.tasksDir, `${fixture.taskId}.meta.json`);
    const stored = JSON.parse(fs.readFileSync(taskPath, 'utf8')) as Record<string, unknown>;
    const units = stored.executionUnits as Array<Record<string, unknown>>;
    delete units[0]!.requiredTests;
    fs.writeFileSync(taskPath, `${JSON.stringify(stored, null, 2)}\n`, 'utf8');

    expect(loadTask(fixture.paths, fixture.taskId)).not.toBeNull();
    expect(verify(fixture)).toMatchObject({
      eligible: false,
      code: 'execution_plan_mismatch',
    });
  });

  it('requires the exact Goal required-unit keyset', () => {
    const fixture = createFixture();
    const result = verify(fixture, {});

    expect(result).toMatchObject({ eligible: false, code: 'required_unit_set_mismatch' });
  });

  it('rejects a task that is not a Goal member', () => {
    const fixture = createFixture();
    const result = verifyCompletionEligibility({
      paths: fixture.paths,
      goalId: fixture.goalId,
      taskId: 'not-a-member',
      expectedGoalRevision: 5,
      requiredDispatchGenerations: fixture.requiredDispatchGenerations,
    });

    expect(result).toMatchObject({ eligible: false, code: 'task_not_member' });
  });

  it('fails closed when a required dispatch is missing', () => {
    const fixture = createFixture();
    fs.unlinkSync(fixture.attemptPaths['unit-a'] as string);

    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'dispatch_unavailable' });
  });

  it('rejects a stale dispatch generation when a newer generation exists', () => {
    const fixture = createFixture();
    const oldPath = fixture.attemptPaths['unit-a'] as string;
    const newer = JSON.parse(fs.readFileSync(oldPath, 'utf8')) as DispatchAttemptRecord;
    newer.dispatchId = 'dispatch-unit-a-new';
    newer.dispatchGeneration = 2;
    newer.status = 'queued';
    newer.result = null;
    newer.startedAt = null;
    newer.lastHeartbeatAt = null;
    newer.fence.dispatchId = newer.dispatchId;
    newer.fence.dispatchGeneration = 2;
    writeDispatchAttemptRecord(fixture.paths, newer);

    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'dispatch_generation_stale' });
  });

  it('rejects a failed terminal result', () => {
    const fixture = createFixture();
    updateAttempt(fixture, 'unit-a', (attempt) => {
      attempt.status = 'failed';
      const result = attempt.result as Record<string, unknown>;
      result.status = 'failed';
      result.errorCode = 'test_failed';
      result.errorMessage = 'The test failed';
    });

    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'dispatch_not_successful' });
  });

  it('rejects missing evidence files', () => {
    const fixture = createFixture();
    fs.unlinkSync(fixture.evidencePaths['unit-a'] as string);

    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'evidence_missing' });
  });

  it('rejects evidence JSON parse failures even when the referenced hash matches', () => {
    const fixture = createFixture();
    updateEvidence(fixture, 'unit-a', '{not-json');

    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'evidence_parse_failed' });
  });

  it('rejects unknown or incomplete evidence schemas', () => {
    const fixture = createFixture();
    updateEvidence(fixture, 'unit-a', { schemaVersion: 99, kind: 'completion_evidence' });

    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'evidence_schema_invalid' });
  });

  it('rejects evidence bound to a stale dispatch generation', () => {
    const fixture = createFixture();
    const evidence = readEvidence(fixture, 'unit-a');
    evidence.dispatchGeneration = 2;
    updateEvidence(fixture, 'unit-a', evidence);

    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'evidence_schema_invalid' });
  });

  it('rejects evidence hash mismatches', () => {
    const fixture = createFixture();
    fs.appendFileSync(fixture.evidencePaths['unit-a'] as string, ' ', 'utf8');

    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'evidence_hash_mismatch' });
  });

  it('independently rejects duplicate evidence during merge', () => {
    const fixture = createFixture();
    updateAttempt(fixture, 'unit-a', (attempt) => {
      const result = attempt.result as Record<string, unknown>;
      const reference = (result.evidenceRefs as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
      result.evidenceRefs = [reference, { ...reference, evidenceId: 'zzz-duplicate-evidence-id' }];
    });

    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'evidence_merge_incomplete' });
  });

  it('requires verification-unit evidence to declare the qa role', () => {
    const fixture = createFixture(['worker-unit', 'qa-unit'], ['qa-unit']);
    const evidence = readEvidence(fixture, 'qa-unit');
    evidence.role = 'worker';
    updateEvidence(fixture, 'qa-unit', evidence);
    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'evidence_schema_invalid' });
  });
  it('rejects a worker dispatch owner that differs from the planned execution-unit owner', () => {
    const fixture = createFixture(['worker-unit', 'qa-unit'], ['qa-unit']);
    updateAttempt(fixture, 'worker-unit', (attempt) => {
      attempt.ownerAgentId = 'wrong-worker-owner';
    });

    expect(verify(fixture)).toMatchObject({
      eligible: false,
      code: 'dispatch_not_successful',
      failures: [{ unitId: 'worker-unit' }],
    });
  });

  it('requires non-verification evidence to declare the worker role in a two-unit plan', () => {
    const fixture = createFixture(['worker-unit', 'qa-unit'], ['qa-unit']);
    const evidence = readEvidence(fixture, 'worker-unit');
    evidence.role = 'qa';
    updateEvidence(fixture, 'worker-unit', evidence);

    expect(verify(fixture)).toMatchObject({
      eligible: false,
      code: 'evidence_schema_invalid',
      failures: [{ unitId: 'worker-unit' }],
    });
  });

  it('rejects QA evidence with a failed outcome', () => {
    const fixture = createFixture();
    const evidence = readEvidence(fixture, 'unit-a');
    evidence.outcome = 'failed';
    updateEvidence(fixture, 'unit-a', evidence);

    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'qa_verification_failed' });
  });

  it('rejects missing DoD-to-test coverage', () => {
    const fixture = createFixture();
    const evidence = readEvidence(fixture, 'unit-a');
    evidence.mappings = [];
    updateEvidence(fixture, 'unit-a', evidence);

    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'dod_coverage_incomplete' });
  });

  it('rejects self-consistent criteria substituted for the authoritative QA plan', () => {
    const fixture = createFixture();
    const evidence = readEvidence(fixture, 'unit-a');
    evidence.dodItems = ['substituted criterion'];
    evidence.requiredTests = ['substituted test'];
    evidence.testResults = [{ test: 'substituted test', status: 'passed' }];
    evidence.mappings = [{ dod: 'substituted criterion', test: 'substituted test' }];
    updateEvidence(fixture, 'unit-a', evidence);

    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'qa_verification_failed' });
  });

  it('rejects worker evidence that covers only part of the planned tests', () => {
    const fixture = createFixture(['worker-unit', 'qa-unit'], ['qa-unit']);
    const taskPath = path.join(fixture.paths.tasksDir, `${fixture.taskId}.meta.json`);
    const task = JSON.parse(fs.readFileSync(taskPath, 'utf8')) as Record<string, unknown>;
    const units = task.executionUnits as Array<Record<string, unknown>>;
    const workerUnit = units.find((unit) => unit.id === 'worker-unit')!;
    workerUnit.requiredTests = ['worker-unit test', 'worker-unit regression test'];
    fs.writeFileSync(taskPath, `${JSON.stringify(task, null, 2)}\n`, 'utf8');

    expect(verify(fixture)).toMatchObject({
      eligible: false,
      code: 'execution_plan_mismatch',
    });
  });

  it('rejects failed declared tests', () => {
    const fixture = createFixture();
    const evidence = readEvidence(fixture, 'unit-a');
    evidence.testResults[0] = { test: 'unit-a test', status: 'failed' };
    updateEvidence(fixture, 'unit-a', evidence);

    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'dod_coverage_incomplete' });
  });

  it('rejects an unexpected Goal revision', () => {
    const fixture = createFixture();
    const result = verifyCompletionEligibility({
      paths: fixture.paths,
      goalId: fixture.goalId,
      taskId: fixture.taskId,
      expectedGoalRevision: 0,
      requiredDispatchGenerations: fixture.requiredDispatchGenerations,
    });

    expect(result).toMatchObject({ eligible: false, code: 'goal_revision_mismatch', observedGoalRevision: 5 });
  });
  it('rejects an inactive Goal membership and inactive Goal lifecycle', () => {
    const fixture = createFixture();
    const goalPath = resolveGoalPath(fixture.paths, fixture.goalId);
    const inactive = JSON.parse(fs.readFileSync(goalPath, 'utf8')) as GoalRecord;
    inactive.taskMemberships[0]!.lifecycle = 'blocked';
    writeDeliberateGoalFixtureBytes(fixture.paths, inactive);
    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'task_not_member' });

    inactive.taskMemberships[0]!.lifecycle = 'active';
    inactive.status = 'paused';
    writeDeliberateGoalFixtureBytes(fixture.paths, inactive);
    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'task_not_member' });
  });

  it('rejects a revision-stale dispatch fence', () => {
    const fixture = createFixture();
    updateAttempt(fixture, 'unit-a', (attempt) => {
      const fence = attempt.fence as Record<string, unknown>;
      fence.goalRevision = 0;
      (fence.issuedBy as Record<string, unknown>).expectedGoalRevision = 0;
    });
    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'dispatch_not_successful' });
  });

  it('rejects a forged QA label on a non-verification execution unit', () => {
    const fixture = createFixture(['unit-a'], []);
    const evidence = readEvidence(fixture, 'unit-a');
    evidence.role = 'qa';
    updateEvidence(fixture, 'unit-a', evidence);
    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'qa_verification_failed' });
  });

  it('requires authoritative QA to cover every unit rather than one irrelevant mapping', () => {
    const fixture = createFixture(['unit-a', 'unit-b'], ['unit-a']);
    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'qa_verification_failed' });
  });

  it('rejects contradictory extra failed test results even when required tests pass', () => {
    const fixture = createFixture();
    const evidence = readEvidence(fixture, 'unit-a');
    evidence.testResults.push({ test: 'unlisted adversarial test', status: 'failed' });
    updateEvidence(fixture, 'unit-a', evidence);
    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'dod_coverage_incomplete' });
  });

  it.each(['absolute', 'parent', 'symlink'] as const)('rejects %s evidence path escape', (escape) => {
    const fixture = createFixture();
    const original = fixture.evidencePaths['unit-a'] as string;
    const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-external-evidence-'));
    const external = path.join(externalDir, 'outside.json');
    fs.copyFileSync(original, external);
    let escapedPath = external;
    if (escape === 'parent') {
      const relativeExternal = path.join(path.dirname(fixture.paths.baseDir), `outside-${path.basename(fixture.paths.baseDir)}.json`);
      fs.copyFileSync(original, relativeExternal);
      escapedPath = path.relative(fixture.paths.baseDir, relativeExternal);
    } else if (escape === 'symlink') {
      const link = path.join(fixture.paths.evidenceDir, 'escaped-link.json');
      fs.symlinkSync(external, link);
      escapedPath = link;
    }
    updateAttempt(fixture, 'unit-a', (attempt) => {
      const refs = ((attempt.result as Record<string, unknown>).evidenceRefs as Array<Record<string, unknown>>);
      refs[0]!.filePath = escapedPath;
    });
    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'evidence_missing' });
  });

  it.each(['owner', 'result', 'fence'] as const)(
    'rechecks the decision-relevant attempt %s after evidence validation',
    (field) => {
    const fixture = createFixture();
    const attemptPath = fixture.attemptPaths['unit-a'] as string;
    const evidenceReadPath = fs.realpathSync(fixture.evidencePaths['unit-a'] as string);
    const originalReadFileSync = fs.readFileSync.bind(fs);
    let changed = false;
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((filePath: fs.PathOrFileDescriptor, options?: unknown) => {
      const value = originalReadFileSync(filePath, options as never);
      if (!changed && String(filePath) === evidenceReadPath) {
        changed = true;
        const attempt = JSON.parse(originalReadFileSync(attemptPath, 'utf8')) as Record<string, unknown>;
        if (field === 'owner') {
          attempt.ownerAgentId = 'changed-owner';
        } else if (field === 'result') {
          attempt.status = 'failed';
          const result = attempt.result as Record<string, unknown>;
          result.status = 'failed';
          result.errorCode = 'changed';
          result.errorMessage = 'changed after validation';
        } else {
          const fence = attempt.fence as Record<string, unknown>;
          fence.goalRevision = 0;
          (fence.issuedBy as Record<string, unknown>).expectedGoalRevision = 0;
        }
        fs.writeFileSync(attemptPath, `${JSON.stringify(attempt, null, 2)}\n`, 'utf8');
      }
      return value;
    }) as typeof fs.readFileSync);
    try {
      expect(verify(fixture)).toMatchObject({ eligible: false, code: 'verification_state_changed' });
    } finally {
      readSpy.mockRestore();
    }
    },
  );
  it('rechecks the Goal revision after reading evidence', () => {
    const fixture = createFixture();
    const goalPath = resolveGoalPath(fixture.paths, fixture.goalId);
    const evidenceReadPath = fs.realpathSync(fixture.evidencePaths['unit-a'] as string);
    const advancedGoal = JSON.parse(fs.readFileSync(goalPath, 'utf8')) as GoalRecord;
    advancedGoal.revision = 6;
    const originalReadFileSync = fs.readFileSync.bind(fs);
    let advanced = false;
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((filePath: fs.PathOrFileDescriptor, options?: unknown) => {
      const value = originalReadFileSync(filePath, options as never);
      if (!advanced && String(filePath) === evidenceReadPath) {
        advanced = true;
        writeDeliberateGoalFixtureBytes(fixture.paths, advancedGoal);
      }
      return value;
    }) as typeof fs.readFileSync);

    try {
      expect(verify(fixture)).toMatchObject({
        eligible: false,
        code: 'verification_state_changed',
        observedGoalRevision: 6,
      });
    } finally {
      readSpy.mockRestore();
    }
  });

  it('fails closed when the canonical Goal is missing', () => {
    const fixture = createFixture();
    fs.unlinkSync(resolveGoalPath(fixture.paths, fixture.goalId));

    expect(verify(fixture)).toMatchObject({ eligible: false, code: 'goal_unavailable' });
  });

  it('produces the same domain-separated hash for sorted eligibility inputs', () => {
    const fixture = createFixture(['unit-b', 'unit-a']);
    const first = verify(fixture, {
      'unit-b': fixture.requiredDispatchGenerations['unit-b'] as RequiredDispatchGeneration,
      'unit-a': fixture.requiredDispatchGenerations['unit-a'] as RequiredDispatchGeneration,
    });
    const second = verify(fixture, {
      'unit-a': fixture.requiredDispatchGenerations['unit-a'] as RequiredDispatchGeneration,
      'unit-b': fixture.requiredDispatchGenerations['unit-b'] as RequiredDispatchGeneration,
    });

    expect(first.eligible).toBe(true);
    expect(second.eligible).toBe(true);
    if (first.eligible && second.eligible) {
      expect(first.verificationHash).toMatch(/^[a-f0-9]{64}$/);
      expect(first.verificationHash).toBe(second.verificationHash);
      expect(first.unitResults.map((unit) => unit.unitId)).toEqual(['unit-a', 'unit-b']);
    }
  });
});
