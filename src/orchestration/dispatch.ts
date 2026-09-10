import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

import type { StandardAgentRole } from '../agents/roles.js';
import { resolveAbsolutePath } from '../config/defaults.js';
import type { ZigrixConfig } from '../config/schema.js';
import { composeOrchestratorPrompt, buildSpawnLabel } from './prompt-compose.js';
import { appendEvent } from '../state/events.js';
import {
  CanonicalSchemaError,
  expectExactKeys,
  expectRecord,
  expectSafeInteger,
  expectString,
} from '../state/control-plane-schema.js';
import {
  type DispatchAttemptRecord,
  validateDispatchAttemptRecord,
} from '../state/dispatch-attempts.js';
import type { GoalRecord } from '../state/goals.js';
import { validateCanonicalTaskPlanRecord } from '../state/task-plans.js';
import { taskIsolationRequired } from '../state/task-execution-policy.js';
import {
  type TaskReadiness,
  type TaskReadinessContext,
  recomputeTaskReadiness,
  validateTaskDag,
} from './task-dag.js';
import { type ExecutionUnit, type WorkPackage, createTask, rebuildIndex, resolveTaskPaths, saveTask } from '../state/tasks.js';
import { type ZigrixPaths, ensureBaseState } from '../state/paths.js';
import {
  validateRepositoryRecord,
  validateWorktreeRecord,
} from '../state/worktrees.js';

const BASELINE_REQUIRED_ROLES: StandardAgentRole[] = ['orchestrator', 'qa'];

export type DispatchDependencySnapshot = Readonly<{
  prerequisiteTaskId: string;
  approvalId: string;
  approvalOperationId: string;
  goalRevision: number;
}>;

export type DispatchGateSnapshot = Readonly<{
  gateId: string;
  resolutionId: string;
}>;

export type DispatchAdapterCapability = Readonly<{
  adapterId: string;
  capabilityId: string;
}>;

export type DispatchRepositoryBinding = Readonly<{
  repositoryId: string;
  headSha: string;
}>;

export type DispatchWorktreeBinding = Readonly<{
  /** null is an owned original checkout, never a synthetic Worktree identity. */
  worktreeId: string | null;
  repositoryId: string;
  baseSha: string;
  headSha: string;
}>;

export type CanonicalDecisionGateFact = Readonly<{
  gateId: string;
  resolutionId: string | null;
  status: 'unresolved' | 'resolved';
}>;

export type CanonicalAdapterCapabilityFact = Readonly<{
  adapterId: string;
  capabilityId: string;
  supported: true;
}>;

export type CanonicalExecutionUnitFact = Readonly<{
  unitId: string;
  status: 'ready' | 'completed';
  dependsOn: readonly string[];
}>;

export type CanonicalRepositoryFact = Readonly<{
  repositoryId: string;
  baseSha: string;
  gitTopLevel: string;
  gitCommonDir: string;
  repositoryInstanceId: string;
  repositoryAnchorDev: string;
  repositoryAnchorIno: string;
  checkout?: Readonly<{ realPath: string; dev: string; ino: string }>;
}>;

export type CanonicalWorktreeFact = Readonly<{
  worktreeId: string;
  repositoryId: string;
  path: string;
  branch: string;
  baseSha: string;
  headSha: string;
  gitWorktreeId: string;
  lifecycle: 'ready' | 'in_use';
}>;

export type CanonicalDispatchFacts = Readonly<{
  schemaVersion: 1;
  sourceRevision: number;
  goal: GoalRecord;
  taskId: string;
  unitId: string;
  declaredDecisionGateIds: readonly string[];
  decisionGates: readonly CanonicalDecisionGateFact[];
  adapterCapability: CanonicalAdapterCapabilityFact;
  executionUnits: readonly CanonicalExecutionUnitFact[];
  repositories: readonly CanonicalRepositoryFact[];
  worktrees: readonly CanonicalWorktreeFact[];
  requiredNextStartInstructionIds: readonly string[];
  acknowledgedNextStartInstructionIds: readonly string[];
  snapshotHash: string;
}>;

export type DispatchContext = Readonly<{
  goalId: string;
  goalRevision: number;
  factsSchemaVersion: 1;
  factsSourceRevision: number;
  factsSnapshotHash: string;
  taskId: string;
  unitId: string;
  dispatchId: string;
  dispatchGeneration: number;
  executionPlanHash: string;
  executionPlanVersion: number;
  dependencySnapshot: readonly DispatchDependencySnapshot[];
  gateSnapshot: readonly DispatchGateSnapshot[];
  adapterCapability: DispatchAdapterCapability;
  repositoryBinding: DispatchRepositoryBinding;
  worktreeBinding: DispatchWorktreeBinding;
  acknowledgedNextStartInstructions: readonly string[];
  /** Canonical scheduling snapshot. Legacy runtime consumers use the singular selected bindings above. */
  repositories?: readonly CanonicalRepositoryFact[];
  worktrees?: readonly CanonicalWorktreeFact[];
}>;

export type CanonicalDispatchBootstrap = Readonly<{
  goal: GoalRecord;
  facts: CanonicalDispatchFacts;
  readiness: TaskReadiness;
  context: DispatchContext;
}>;

export type CanonicalDispatchAttemptChildWrite = Readonly<{
  goalId: string;
  target: Readonly<{
    store: 'dispatch_attempt';
    relativePath: string;
  }>;
  expected:
    | Readonly<{ state: 'absent' }>
    | Readonly<{ state: 'present'; sha256: string }>;
  content: string;
}>;

function canonicalDispatchAttemptContent(attempt: DispatchAttemptRecord): string {
  return `${JSON.stringify(attempt, null, 2)}\n`;
}

function dispatchAttemptRelativePath(dispatchId: string, dispatchGeneration: number): string {
  const digest = createHash('sha256').update(dispatchId, 'utf8').digest('hex');
  return `v1-${digest}.${dispatchGeneration}.json`;
}

export function buildDispatchAttemptChildWrite(
  attemptValue: unknown,
  currentValue: unknown | null = null,
): CanonicalDispatchAttemptChildWrite {
  const attempt = validateDispatchAttemptRecord(attemptValue, 'dispatchAttemptChildWrite.attempt');
  const current = currentValue === null
    ? null
    : validateDispatchAttemptRecord(currentValue, 'dispatchAttemptChildWrite.current');
  if (
    current !== null
    && (
      current.goalId !== attempt.goalId
      || current.dispatchId !== attempt.dispatchId
      || current.dispatchGeneration !== attempt.dispatchGeneration
    )
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'dispatchAttemptChildWrite.current',
      'must identify the same Goal dispatch generation',
    );
  }
  const content = canonicalDispatchAttemptContent(attempt);
  return Object.freeze({
    goalId: attempt.goalId,
    target: Object.freeze({
      store: 'dispatch_attempt' as const,
      relativePath: dispatchAttemptRelativePath(attempt.dispatchId, attempt.dispatchGeneration),
    }),
    expected: current === null
      ? Object.freeze({ state: 'absent' as const })
      : Object.freeze({
          state: 'present' as const,
          sha256: createHash('sha256')
            .update(canonicalDispatchAttemptContent(current), 'utf8')
            .digest('hex'),
        }),
    content,
  });
}

function expectSha256(value: unknown, location: string): string {
  const digest = expectString(value, location);
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'must be a lowercase SHA-256 digest');
  }
  return digest;
}
function expectGitOid(value: unknown, location: string): string {
  const oid = expectString(value, location);
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      location,
      'must be a lowercase 40- or 64-character Git object ID',
    );
  }
  return oid;
}

function compareCanonicalId(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

const derivedRepositoryFacts = new WeakSet<object>();
const derivedWorktreeFacts = new WeakSet<object>();
const derivedDispatchFacts = new WeakSet<object>();

export function buildCanonicalRepositoryFact(
  value: unknown,
  goalId: string,
  taskId: string,
): CanonicalRepositoryFact {
  const record = validateRepositoryRecord(value, 'canonicalDispatch.repositoryRecord');
  const binding = record.bindings.find((candidate) =>
    candidate.goalId === goalId && candidate.taskId === taskId);
  if (binding === undefined) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatch.repositoryRecord.bindings',
      'must contain the exact Goal and task ownership binding',
    );
  }
  const fact = deepFreeze({
    repositoryId: record.repositoryId,
    baseSha: expectGitOid(binding.baseSha, 'canonicalDispatch.repositoryRecord.bindings.baseSha'),
    gitTopLevel: record.gitTopLevel,
    gitCommonDir: record.gitCommonDir,
    repositoryInstanceId: record.repositoryInstanceId,
    repositoryAnchorDev: record.repositoryAnchorDev,
    repositoryAnchorIno: record.repositoryAnchorIno,
    ...(binding.checkout === undefined ? {} : { checkout: binding.checkout }),
  });
  derivedRepositoryFacts.add(fact);
  return fact;
}

export function buildCanonicalWorktreeFact(
  value: unknown,
  goalId: string,
  taskId: string,
): CanonicalWorktreeFact {
  const record = validateWorktreeRecord(value, 'canonicalDispatch.worktreeRecord');
  if (record.ownership.goalId !== goalId || record.ownership.taskId !== taskId) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatch.worktreeRecord.ownership',
      'must exactly match the dispatched Goal and task',
    );
  }
  if (
    !record.registeredWithGit
    || (record.lifecycle !== 'ready' && record.lifecycle !== 'in_use')
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatch.worktreeRecord.lifecycle',
      'must be registered with Git and have ready or in_use lifecycle',
    );
  }
  const fact = deepFreeze({
    worktreeId: record.worktreeId,
    repositoryId: record.ownership.repositoryId,
    path: record.worktreePath,
    branch: record.branchName,
    baseSha: expectGitOid(record.ownership.baseSha, 'canonicalDispatch.worktreeRecord.ownership.baseSha'),
    headSha: expectGitOid(record.headSha, 'canonicalDispatch.worktreeRecord.headSha'),
    gitWorktreeId: expectString(record.gitWorktreeId, 'canonicalDispatch.worktreeRecord.gitWorktreeId'),
    lifecycle: record.lifecycle,
  });
  derivedWorktreeFacts.add(fact);
  return fact;
}

export function buildCanonicalDispatchFacts(value: unknown): CanonicalDispatchFacts {
  const record = expectRecord(value, 'canonicalDispatchFacts');
  expectExactKeys(
    record,
    [
      'schemaVersion',
      'sourceRevision',
      'goal',
      'taskId',
      'unitId',
      'declaredDecisionGateIds',
      'decisionGates',
      'adapterCapability',
      'executionUnits',
      'repositories',
      'worktrees',
      'requiredNextStartInstructionIds',
      'acknowledgedNextStartInstructionIds',
    ],
    ['taskPlan'],
    'canonicalDispatchFacts',
  );
  if (record.schemaVersion !== 1) {
    throw new CanonicalSchemaError('invalid_canonical', 'canonicalDispatchFacts.schemaVersion', 'expected schema version 1');
  }
  const declaredDecisionGateValues = record.declaredDecisionGateIds;
  const decisionGateValues = record.decisionGates;
  const executionUnitValues = record.executionUnits;
  const repositoryValues = record.repositories;
  const worktreeValues = record.worktrees;
  const requiredNextStartValues = record.requiredNextStartInstructionIds;
  const acknowledgedNextStartValues = record.acknowledgedNextStartInstructionIds;
  for (const [values, field] of [
    [declaredDecisionGateValues, 'declaredDecisionGateIds'],
    [decisionGateValues, 'decisionGates'],
    [executionUnitValues, 'executionUnits'],
    [repositoryValues, 'repositories'],
    [worktreeValues, 'worktrees'],
    [requiredNextStartValues, 'requiredNextStartInstructionIds'],
    [acknowledgedNextStartValues, 'acknowledgedNextStartInstructionIds'],
  ] as const) {
    if (!Array.isArray(values)) {
      throw new CanonicalSchemaError('invalid_canonical', `canonicalDispatchFacts.${field}`, 'expected an array');
    }
  }
  if (
    !Array.isArray(declaredDecisionGateValues)
    || !Array.isArray(decisionGateValues)
    || !Array.isArray(executionUnitValues)
    || !Array.isArray(repositoryValues)
    || !Array.isArray(worktreeValues)
    || !Array.isArray(requiredNextStartValues)
    || !Array.isArray(acknowledgedNextStartValues)
  ) {
    throw new CanonicalSchemaError('invalid_canonical', 'canonicalDispatchFacts', 'complete fact sets must be arrays');
  }

  const goal = validateTaskDag(record.goal, 'canonicalDispatchFacts.goal');
  const sourceRevision = expectSafeInteger(record.sourceRevision, 'canonicalDispatchFacts.sourceRevision');
  if (sourceRevision !== goal.revision) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatchFacts.sourceRevision',
      'must exactly identify the canonical Goal revision used by the complete snapshot',
    );
  }
  const taskId = expectString(record.taskId, 'canonicalDispatchFacts.taskId');
  const unitId = expectString(record.unitId, 'canonicalDispatchFacts.unitId');
  const membership = goal.taskMemberships.find((candidate) => candidate.taskId === taskId);
  if (membership?.executionPlan === undefined) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatchFacts.taskId',
      'must identify an exact Goal membership with an execution-plan binding',
    );
  }

  const declaredDecisionGateIds = declaredDecisionGateValues
    .map((value, index) => expectString(value, `canonicalDispatchFacts.declaredDecisionGateIds[${index}]`))
    .sort(compareCanonicalId);
  validateUniqueBy(
    declaredDecisionGateIds,
    (gateId) => gateId,
    'canonicalDispatchFacts.declaredDecisionGateIds',
  );
  const decisionGates = decisionGateValues.map((value, index) => {
    const gate = expectRecord(value, `canonicalDispatchFacts.decisionGates[${index}]`);
    expectExactKeys(gate, ['gateId', 'resolutionId', 'status'], [], `canonicalDispatchFacts.decisionGates[${index}]`);
    if (gate.status !== 'resolved' && gate.status !== 'unresolved') {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `canonicalDispatchFacts.decisionGates[${index}].status`,
        'must be resolved or unresolved',
      );
    }
    if (
      (gate.status === 'resolved' && (typeof gate.resolutionId !== 'string' || gate.resolutionId.length === 0))
      || (gate.status === 'unresolved' && gate.resolutionId !== null)
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `canonicalDispatchFacts.decisionGates[${index}].resolutionId`,
        'must be non-empty exactly when the gate is resolved',
      );
    }
    return deepFreeze({
      gateId: expectString(gate.gateId, `canonicalDispatchFacts.decisionGates[${index}].gateId`),
      resolutionId: gate.resolutionId as string | null,
      status: gate.status,
    } as CanonicalDecisionGateFact);
  }).sort((left, right) => compareCanonicalId(left.gateId, right.gateId));
  validateUniqueBy(decisionGates, (gate) => gate.gateId, 'canonicalDispatchFacts.decisionGates');
  const resolutionIds = decisionGates.flatMap((gate) => gate.resolutionId === null ? [] : [gate.resolutionId]);
  validateUniqueBy(resolutionIds, (resolutionId) => resolutionId, 'canonicalDispatchFacts.decisionGates.resolutionId');
  if (JSON.stringify(decisionGates.map((gate) => gate.gateId)) !== JSON.stringify(declaredDecisionGateIds)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatchFacts.decisionGates',
      'must exactly cover every independently declared DecisionGate, including unresolved gates',
    );
  }

  const adapter = expectRecord(record.adapterCapability, 'canonicalDispatchFacts.adapterCapability');
  expectExactKeys(adapter, ['adapterId', 'capabilityId', 'supported'], [], 'canonicalDispatchFacts.adapterCapability');
  if (adapter.supported !== true) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatchFacts.adapterCapability.supported',
      'must be an explicit supported capability declaration',
    );
  }
  const adapterCapability = deepFreeze({
    adapterId: expectString(adapter.adapterId, 'canonicalDispatchFacts.adapterCapability.adapterId'),
    capabilityId: expectString(adapter.capabilityId, 'canonicalDispatchFacts.adapterCapability.capabilityId'),
    supported: true as const,
  });

  const executionUnits = executionUnitValues.map((value, index) => {
    const unit = expectRecord(value, `canonicalDispatchFacts.executionUnits[${index}]`);
    expectExactKeys(unit, ['unitId', 'status', 'dependsOn'], [], `canonicalDispatchFacts.executionUnits[${index}]`);
    if (unit.status !== 'ready' && unit.status !== 'completed') {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `canonicalDispatchFacts.executionUnits[${index}].status`,
        'must be ready or completed',
      );
    }
    if (!Array.isArray(unit.dependsOn)) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `canonicalDispatchFacts.executionUnits[${index}].dependsOn`,
        'expected an array',
      );
    }
    const dependsOn = unit.dependsOn.map((dependency, dependencyIndex) =>
      expectString(dependency, `canonicalDispatchFacts.executionUnits[${index}].dependsOn[${dependencyIndex}]`))
      .sort(compareCanonicalId);
    validateUniqueBy(dependsOn, (dependency) => dependency, `canonicalDispatchFacts.executionUnits[${index}].dependsOn`);
    return deepFreeze({
      unitId: expectString(unit.unitId, `canonicalDispatchFacts.executionUnits[${index}].unitId`),
      status: unit.status,
      dependsOn: Object.freeze(dependsOn),
    } as CanonicalExecutionUnitFact);
  }).sort((left, right) => compareCanonicalId(left.unitId, right.unitId));
  validateUniqueBy(executionUnits, (unit) => unit.unitId, 'canonicalDispatchFacts.executionUnits');
  const expectedUnitIds = [...membership.requiredUnitIds].sort(compareCanonicalId);
  if (JSON.stringify(executionUnits.map((unit) => unit.unitId)) !== JSON.stringify(expectedUnitIds)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatchFacts.executionUnits',
      'must exactly cover the membership required execution units',
    );
  }
  const targetUnit = executionUnits.find((unit) => unit.unitId === unitId);
  if (targetUnit?.status !== 'ready') {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatchFacts.unitId',
      'must identify a ready required execution unit',
    );
  }
  for (const dependencyId of targetUnit.dependsOn) {
    if (executionUnits.find((unit) => unit.unitId === dependencyId)?.status !== 'completed') {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'canonicalDispatchFacts.executionUnits',
        `dependency ${dependencyId} must exist and be completed`,
      );
    }
  }

  const repositories = [...repositoryValues] as unknown[];
  if (repositories.length === 0 || repositories.some((repository) =>
    repository === null || typeof repository !== 'object' || !derivedRepositoryFacts.has(repository))) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatchFacts.repositories',
      'must contain facts derived from canonical Repository records',
    );
  }
  repositories.sort((left, right) =>
    compareCanonicalId((left as CanonicalRepositoryFact).repositoryId, (right as CanonicalRepositoryFact).repositoryId));
  validateUniqueBy(
    repositories as CanonicalRepositoryFact[],
    (repository) => repository.repositoryId,
    'canonicalDispatchFacts.repositories',
  );

  const checkoutMode = (repositories as CanonicalRepositoryFact[]).every(repository => repository.checkout !== undefined);
  if ((repositories as CanonicalRepositoryFact[]).some(repository => repository.checkout !== undefined)) {
    const plan = validateCanonicalTaskPlanRecord(record.taskPlan, 'canonicalDispatchFacts.taskPlan');
    if (!checkoutMode || taskIsolationRequired(plan) || plan.goalId !== goal.goalId || plan.taskId !== taskId
      || plan.executionPlanHash !== membership.executionPlan.executionPlanHash || plan.executionPlanVersion !== membership.executionPlan.executionPlanVersion
      || worktreeValues.length !== 0) throw new CanonicalSchemaError('invalid_canonical', 'canonicalDispatchFacts.taskPlan', 'checkout execution requires the exact canonical small nonparallel policy');
  }
  const worktrees = [...worktreeValues] as unknown[];
  if ((!checkoutMode && worktrees.length === 0) || worktrees.some((worktree) =>
    worktree === null || typeof worktree !== 'object' || !derivedWorktreeFacts.has(worktree))) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatchFacts.worktrees',
      'must contain facts derived from canonical Worktree records',
    );
  }
  worktrees.sort((left, right) =>
    compareCanonicalId((left as CanonicalWorktreeFact).worktreeId, (right as CanonicalWorktreeFact).worktreeId));
  validateUniqueBy(worktrees as CanonicalWorktreeFact[], (worktree) => worktree.worktreeId, 'canonicalDispatchFacts.worktrees');

  const referencedRepositoryIds = new Set<string>();
  for (const worktree of worktrees as CanonicalWorktreeFact[]) {
    const repository = (repositories as CanonicalRepositoryFact[])
      .find((candidate) => candidate.repositoryId === worktree.repositoryId);
    if (repository === undefined || repository.baseSha !== worktree.baseSha) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        'canonicalDispatchFacts.worktrees',
        'every worktree must match a required canonical repository identity and base',
      );
    }
    referencedRepositoryIds.add(repository.repositoryId);
  }
  if (!checkoutMode && referencedRepositoryIds.size !== repositories.length) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatchFacts.repositories',
      'every required repository must have an explicit required worktree',
    );
  }

  const requiredNextStartInstructionIds = requiredNextStartValues
    .map((instruction, index) =>
      expectString(instruction, `canonicalDispatchFacts.requiredNextStartInstructionIds[${index}]`))
    .sort(compareCanonicalId);
  validateUniqueBy(
    requiredNextStartInstructionIds,
    (instruction) => instruction,
    'canonicalDispatchFacts.requiredNextStartInstructionIds',
  );
  const acknowledgedNextStartInstructionIds = acknowledgedNextStartValues
    .map((instruction, index) =>
      expectString(instruction, `canonicalDispatchFacts.acknowledgedNextStartInstructionIds[${index}]`))
    .sort(compareCanonicalId);
  validateUniqueBy(
    acknowledgedNextStartInstructionIds,
    (instruction) => instruction,
    'canonicalDispatchFacts.acknowledgedNextStartInstructionIds',
  );

  const snapshot = {
    schemaVersion: 1 as const,
    sourceRevision,
    goal,
    taskId,
    unitId,
    declaredDecisionGateIds: Object.freeze(declaredDecisionGateIds),
    decisionGates: Object.freeze(decisionGates),
    adapterCapability,
    executionUnits: Object.freeze(executionUnits),
    repositories: Object.freeze(repositories as CanonicalRepositoryFact[]),
    worktrees: Object.freeze(worktrees as CanonicalWorktreeFact[]),
    requiredNextStartInstructionIds: Object.freeze(requiredNextStartInstructionIds),
    acknowledgedNextStartInstructionIds: Object.freeze(acknowledgedNextStartInstructionIds),
  };
  const snapshotHash = createHash('sha256')
    .update(`${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
    .digest('hex');
  const facts = deepFreeze({ ...snapshot, snapshotHash } satisfies CanonicalDispatchFacts);
  derivedDispatchFacts.add(facts);
  return facts;
}
export type CanonicalDispatchFactsReceiptContent = Readonly<{
  sourceRevision: number;
  goalHash: string;
  decisionGatesHash: string;
  executionUnitsHash: string;
  nextStartInstructionsHash: string;
  completeFactsHash: string;
}>;

export function canonicalDispatchFactsReceiptContent(
  facts: CanonicalDispatchFacts,
): CanonicalDispatchFactsReceiptContent {
  if (!derivedDispatchFacts.has(facts)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatchFactsReceipt',
      'requires facts produced by the canonical complete-snapshot builder',
    );
  }
  const digest = (value: unknown) => createHash('sha256')
    .update(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
    .digest('hex');
  return Object.freeze({
    sourceRevision: facts.sourceRevision,
    goalHash: digest(facts.goal),
    decisionGatesHash: digest({
      declaredDecisionGateIds: facts.declaredDecisionGateIds,
      decisionGates: facts.decisionGates,
    }),
    executionUnitsHash: digest(facts.executionUnits),
    nextStartInstructionsHash: digest({
      required: facts.requiredNextStartInstructionIds,
      acknowledged: facts.acknowledgedNextStartInstructionIds,
    }),
    completeFactsHash: facts.snapshotHash,
  });
}

function validateUniqueBy<T>(items: readonly T[], key: (item: T) => string, location: string): void {
  if (new Set(items.map(key)).size !== items.length) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'must not contain duplicates');
  }
}

export function validateDispatchContext(value: unknown, location = 'dispatchContext'): DispatchContext {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'goalId',
      'goalRevision',
      'factsSchemaVersion',
      'factsSourceRevision',
      'factsSnapshotHash',
      'taskId',
      'unitId',
      'dispatchId',
      'dispatchGeneration',
      'executionPlanHash',
      'executionPlanVersion',
      'dependencySnapshot',
      'gateSnapshot',
      'adapterCapability',
      'repositoryBinding',
      'worktreeBinding',
      'acknowledgedNextStartInstructions',
    ],
    ['repositories', 'worktrees'],
    location,
  );
  if (!Array.isArray(record.dependencySnapshot)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.dependencySnapshot`, 'expected an array');
  }
  if (!Array.isArray(record.gateSnapshot)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.gateSnapshot`, 'expected an array');
  }
  if (!Array.isArray(record.acknowledgedNextStartInstructions)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.acknowledgedNextStartInstructions`,
      'expected an array',
    );
  }
  if (record.repositories !== undefined && !Array.isArray(record.repositories)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.repositories`, 'expected an array');
  }
  if (record.worktrees !== undefined && !Array.isArray(record.worktrees)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.worktrees`, 'expected an array');
  }

  const dependencySnapshot = record.dependencySnapshot.map((item, index) => {
    const dependency = expectRecord(item, `${location}.dependencySnapshot[${index}]`);
    expectExactKeys(
      dependency,
      ['prerequisiteTaskId', 'approvalId', 'approvalOperationId', 'goalRevision'],
      [],
      `${location}.dependencySnapshot[${index}]`,
    );
    return Object.freeze({
      prerequisiteTaskId: expectString(
        dependency.prerequisiteTaskId,
        `${location}.dependencySnapshot[${index}].prerequisiteTaskId`,
      ),
      approvalId: expectString(dependency.approvalId, `${location}.dependencySnapshot[${index}].approvalId`),
      approvalOperationId: expectString(
        dependency.approvalOperationId,
        `${location}.dependencySnapshot[${index}].approvalOperationId`,
      ),
      goalRevision: expectSafeInteger(
        dependency.goalRevision,
        `${location}.dependencySnapshot[${index}].goalRevision`,
      ),
    });
  }).sort((left, right) => compareCanonicalId(left.prerequisiteTaskId, right.prerequisiteTaskId));
  validateUniqueBy(
    dependencySnapshot,
    (dependency) => dependency.prerequisiteTaskId,
    `${location}.dependencySnapshot`,
  );

  const gateSnapshot = record.gateSnapshot.map((item, index) => {
    const gate = expectRecord(item, `${location}.gateSnapshot[${index}]`);
    expectExactKeys(gate, ['gateId', 'resolutionId'], [], `${location}.gateSnapshot[${index}]`);
    return Object.freeze({
      gateId: expectString(gate.gateId, `${location}.gateSnapshot[${index}].gateId`),
      resolutionId: expectString(gate.resolutionId, `${location}.gateSnapshot[${index}].resolutionId`),
    });
  }).sort((left, right) => compareCanonicalId(left.gateId, right.gateId));
  validateUniqueBy(gateSnapshot, (gate) => gate.gateId, `${location}.gateSnapshot`);
  const repositories = record.repositories === undefined ? undefined : record.repositories.map((item, index) => {
    const repository = expectRecord(item, `${location}.repositories[${index}]`);
    expectExactKeys(
      repository,
      [
        'repositoryId',
        'baseSha',
        'gitTopLevel',
        'gitCommonDir',
        'repositoryInstanceId',
        'repositoryAnchorDev',
        'repositoryAnchorIno',
      ],
      ['checkout'],
      `${location}.repositories[${index}]`,
    );
    return Object.freeze({
      repositoryId: expectString(repository.repositoryId, `${location}.repositories[${index}].repositoryId`),
      baseSha: expectGitOid(repository.baseSha, `${location}.repositories[${index}].baseSha`),
      gitTopLevel: expectString(repository.gitTopLevel, `${location}.repositories[${index}].gitTopLevel`),
      gitCommonDir: expectString(repository.gitCommonDir, `${location}.repositories[${index}].gitCommonDir`),
      repositoryInstanceId: expectString(repository.repositoryInstanceId, `${location}.repositories[${index}].repositoryInstanceId`),
      repositoryAnchorDev: expectString(repository.repositoryAnchorDev, `${location}.repositories[${index}].repositoryAnchorDev`),
      repositoryAnchorIno: expectString(repository.repositoryAnchorIno, `${location}.repositories[${index}].repositoryAnchorIno`),
      ...(repository.checkout === undefined ? {} : { checkout: (() => {
        const checkout = expectRecord(repository.checkout, `${location}.repositories[${index}].checkout`);
        expectExactKeys(checkout, ['realPath', 'dev', 'ino'], [], `${location}.repositories[${index}].checkout`);
        return Object.freeze({ realPath: expectString(checkout.realPath, 'checkout.realPath'), dev: expectString(checkout.dev, 'checkout.dev'), ino: expectString(checkout.ino, 'checkout.ino') });
      })() }),
    });
  }).sort((left, right) => compareCanonicalId(left.repositoryId, right.repositoryId));
  if (repositories !== undefined) {
    validateUniqueBy(repositories, (repository) => repository.repositoryId, `${location}.repositories`);
  }

  const worktrees = record.worktrees === undefined ? undefined : record.worktrees.map((item, index) => {
    const worktree = expectRecord(item, `${location}.worktrees[${index}]`);
    expectExactKeys(
      worktree,
      ['worktreeId', 'repositoryId', 'path', 'branch', 'baseSha', 'headSha', 'gitWorktreeId', 'lifecycle'],
      [],
      `${location}.worktrees[${index}]`,
    );
    if (worktree.lifecycle !== 'ready' && worktree.lifecycle !== 'in_use') {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        `${location}.worktrees[${index}].lifecycle`,
        'must be ready or in_use',
      );
    }
    return Object.freeze({
      worktreeId: expectString(worktree.worktreeId, `${location}.worktrees[${index}].worktreeId`),
      repositoryId: expectString(worktree.repositoryId, `${location}.worktrees[${index}].repositoryId`),
      path: expectString(worktree.path, `${location}.worktrees[${index}].path`),
      branch: expectString(worktree.branch, `${location}.worktrees[${index}].branch`),
      baseSha: expectGitOid(worktree.baseSha, `${location}.worktrees[${index}].baseSha`),
      headSha: expectGitOid(worktree.headSha, `${location}.worktrees[${index}].headSha`),
      gitWorktreeId: expectString(worktree.gitWorktreeId, `${location}.worktrees[${index}].gitWorktreeId`),
      lifecycle: worktree.lifecycle,
    } as CanonicalWorktreeFact);
  }).sort((left, right) => compareCanonicalId(left.worktreeId, right.worktreeId));
  if (worktrees !== undefined) {
    validateUniqueBy(worktrees, (worktree) => worktree.worktreeId, `${location}.worktrees`);
  }

  const adapterCapability = expectRecord(record.adapterCapability, `${location}.adapterCapability`);
  expectExactKeys(adapterCapability, ['adapterId', 'capabilityId'], [], `${location}.adapterCapability`);
  const repositoryBinding = expectRecord(record.repositoryBinding, `${location}.repositoryBinding`);
  expectExactKeys(repositoryBinding, ['repositoryId', 'headSha'], [], `${location}.repositoryBinding`);
  const worktreeBinding = expectRecord(record.worktreeBinding, `${location}.worktreeBinding`);
  expectExactKeys(
    worktreeBinding,
    ['worktreeId', 'repositoryId', 'baseSha', 'headSha'],
    [],
    `${location}.worktreeBinding`,
  );
  const acknowledgedNextStartInstructions = record.acknowledgedNextStartInstructions.map((instruction, index) =>
    expectString(instruction, `${location}.acknowledgedNextStartInstructions[${index}]`))
    .sort(compareCanonicalId);
  validateUniqueBy(
    acknowledgedNextStartInstructions,
    (instruction) => instruction,
    `${location}.acknowledgedNextStartInstructions`,
  );

  const validated = {
    goalId: expectString(record.goalId, `${location}.goalId`),
    goalRevision: expectSafeInteger(record.goalRevision, `${location}.goalRevision`),
    factsSchemaVersion: (() => {
      if (record.factsSchemaVersion !== 1) {
        throw new CanonicalSchemaError('invalid_canonical', `${location}.factsSchemaVersion`, 'expected schema version 1');
      }
      return 1 as const;
    })(),
    factsSourceRevision: expectSafeInteger(record.factsSourceRevision, `${location}.factsSourceRevision`),
    factsSnapshotHash: expectSha256(record.factsSnapshotHash, `${location}.factsSnapshotHash`),
    taskId: expectString(record.taskId, `${location}.taskId`),
    unitId: expectString(record.unitId, `${location}.unitId`),
    dispatchId: expectString(record.dispatchId, `${location}.dispatchId`),
    dispatchGeneration: expectSafeInteger(record.dispatchGeneration, `${location}.dispatchGeneration`, 1),
    executionPlanHash: expectSha256(record.executionPlanHash, `${location}.executionPlanHash`),
    executionPlanVersion: expectSafeInteger(record.executionPlanVersion, `${location}.executionPlanVersion`, 1),
    dependencySnapshot: Object.freeze(dependencySnapshot),
    gateSnapshot: Object.freeze(gateSnapshot),
    adapterCapability: Object.freeze({
      adapterId: expectString(adapterCapability.adapterId, `${location}.adapterCapability.adapterId`),
      capabilityId: expectString(adapterCapability.capabilityId, `${location}.adapterCapability.capabilityId`),
    }),
    repositoryBinding: Object.freeze({
      repositoryId: expectString(repositoryBinding.repositoryId, `${location}.repositoryBinding.repositoryId`),
      headSha: expectGitOid(repositoryBinding.headSha, `${location}.repositoryBinding.headSha`),
    }),
    worktreeBinding: Object.freeze({
      worktreeId: worktreeBinding.worktreeId === null ? null : expectString(worktreeBinding.worktreeId, `${location}.worktreeBinding.worktreeId`),
      repositoryId: expectString(worktreeBinding.repositoryId, `${location}.worktreeBinding.repositoryId`),
      baseSha: expectGitOid(worktreeBinding.baseSha, `${location}.worktreeBinding.baseSha`),
      headSha: expectGitOid(worktreeBinding.headSha, `${location}.worktreeBinding.headSha`),
    }),
    acknowledgedNextStartInstructions: Object.freeze(acknowledgedNextStartInstructions),
    ...(repositories === undefined ? {} : { repositories: Object.freeze(repositories) }),
    ...(worktrees === undefined ? {} : { worktrees: Object.freeze(worktrees) }),
  } satisfies DispatchContext;
  if (
    validated.worktreeBinding.repositoryId !== validated.repositoryBinding.repositoryId
    || validated.worktreeBinding.headSha !== validated.repositoryBinding.headSha
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      `${location}.worktreeBinding.repositoryId`,
      'must match the repository binding identity and head',
    );
  }
  if (validated.worktreeBinding.worktreeId === null && (!validated.repositories?.length || validated.worktrees?.length !== 0
    || validated.repositories.some(repository => !repository.checkout)
    || !validated.repositories.some(repository => repository.repositoryId === validated.repositoryBinding.repositoryId
      && repository.baseSha === validated.worktreeBinding.baseSha && repository.baseSha === validated.worktreeBinding.headSha))) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.worktreeBinding`, 'non-isolated execution requires explicit canonical checkout bindings and no Worktrees');
  }
  return Object.freeze(validated);
}

function canonicalDependencySnapshot(goal: GoalRecord, taskId: string): readonly DispatchDependencySnapshot[] {
  return Object.freeze(goal.dagEdges
    .filter((edge) => edge.dependentTaskId === taskId)
    .map((edge) => {
      const approval = goal.approvals.find((candidate) =>
        candidate.taskId === edge.prerequisiteTaskId
        && candidate.approvedBy?.actor.actorKind === 'coordinator'
        && candidate.approvedBy.actor.principalId === candidate.coordinatorAgentId
        && candidate.approvedBy.actor.bindingGeneration === candidate.coordinatorBindingGeneration
        && candidate.approvedBy.operationId === candidate.approvalOperationId);
      if (approval === undefined) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          'canonicalDispatch.dependencySnapshot',
          'every predecessor requires a canonical Coordinator completion approval',
        );
      }
      return Object.freeze({
        prerequisiteTaskId: edge.prerequisiteTaskId,
        approvalId: approval.approvalId,
        approvalOperationId: approval.approvalOperationId,
        goalRevision: approval.goalRevision,
      });
    })
    .sort((left, right) => compareCanonicalId(left.prerequisiteTaskId, right.prerequisiteTaskId)));
}

/**
 * Read/display projection only. Canonical scheduling authority is buildCanonicalDispatchFacts plus
 * bootstrapCanonicalDispatch; callers cannot supply readiness booleans or blocker lists.
 */
export function projectCanonicalDispatchReadiness(facts: CanonicalDispatchFacts): TaskReadiness {
  if (!derivedDispatchFacts.has(facts as object)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatch.facts',
      'must be produced by buildCanonicalDispatchFacts',
    );
  }
  const targetUnit = facts.executionUnits.find((unit) => unit.unitId === facts.unitId) as CanonicalExecutionUnitFact;
  return recomputeTaskReadiness({
    goal: facts.goal,
    taskId: facts.taskId,
    readyExecutionUnitId: targetUnit.unitId,
    pauseClear: facts.goal.status === 'open',
    declaredDecisionGateIds: facts.declaredDecisionGateIds,
    resolvedDecisionGateIds: facts.decisionGates
      .filter((gate) => gate.status === 'resolved')
      .map((gate) => gate.gateId),
    requiredWorktreeIds: facts.worktrees.map((worktree) => worktree.worktreeId),
    readyWorktreeIds: facts.worktrees.map((worktree) => worktree.worktreeId),
    requiredExecutionUnitDependencyIds: targetUnit.dependsOn,
    satisfiedExecutionUnitDependencyIds: targetUnit.dependsOn.filter((dependencyId) =>
      facts.executionUnits.some((unit) => unit.unitId === dependencyId && unit.status === 'completed')),
  } satisfies TaskReadinessContext);
}

export function buildCanonicalDispatchContext(params: Readonly<{
  facts: CanonicalDispatchFacts;
  dispatchId: string;
  dispatchGeneration: number;
  worktreeId: string | null;
  repositoryId?: string;
}>): DispatchContext {
  const facts = params.facts;
  if (!derivedDispatchFacts.has(facts as object)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatch.facts',
      'must be produced by buildCanonicalDispatchFacts',
    );
  }
  const membership = facts.goal.taskMemberships.find((candidate) => candidate.taskId === facts.taskId);
  const executionPlan = membership?.executionPlan;
  if (executionPlan === undefined) {
    throw new CanonicalSchemaError('invalid_canonical', 'canonicalDispatch.facts', 'execution-plan binding is required');
  }
  const worktree = facts.worktrees.find((candidate) => candidate.worktreeId === params.worktreeId);
  const repository = params.worktreeId === null
    ? facts.repositories.find(candidate => candidate.checkout && (params.repositoryId === undefined ? facts.repositories.length === 1 : candidate.repositoryId === params.repositoryId))
    : facts.repositories.find((candidate) => candidate.repositoryId === worktree?.repositoryId);
  if (repository === undefined || params.worktreeId !== null && worktree === undefined) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatch.worktreeId',
      'must select one of the explicit canonical worktree bindings',
    );
  }
  return validateDispatchContext({
    goalId: facts.goal.goalId,
    goalRevision: facts.goal.revision,
    factsSchemaVersion: facts.schemaVersion,
    factsSourceRevision: facts.sourceRevision,
    factsSnapshotHash: facts.snapshotHash,
    taskId: facts.taskId,
    unitId: facts.unitId,
    dispatchId: params.dispatchId,
    dispatchGeneration: params.dispatchGeneration,
    executionPlanHash: executionPlan.executionPlanHash,
    executionPlanVersion: executionPlan.executionPlanVersion,
    dependencySnapshot: canonicalDependencySnapshot(facts.goal, facts.taskId),
    gateSnapshot: facts.decisionGates.flatMap(({ gateId, resolutionId, status }) =>
      status === 'resolved' && resolutionId !== null ? [{ gateId, resolutionId }] : []),
    adapterCapability: {
      adapterId: facts.adapterCapability.adapterId,
      capabilityId: facts.adapterCapability.capabilityId,
    },
    repositoryBinding: { repositoryId: repository.repositoryId, headSha: worktree?.headSha ?? repository.baseSha },
    worktreeBinding: {
      worktreeId: worktree?.worktreeId ?? null,
      repositoryId: repository.repositoryId,
      baseSha: worktree?.baseSha ?? repository.baseSha,
      headSha: worktree?.headSha ?? repository.baseSha,
    },
    acknowledgedNextStartInstructions: facts.acknowledgedNextStartInstructionIds,
    repositories: facts.repositories,
    worktrees: facts.worktrees,
  }, 'canonicalDispatch.context');
}

export function bootstrapCanonicalDispatch(params: Readonly<{
  facts: CanonicalDispatchFacts;
  dispatchContext: unknown;
}>): CanonicalDispatchBootstrap {
  if (!derivedDispatchFacts.has(params.facts as object)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatch.facts',
      'must be the immutable result of buildCanonicalDispatchFacts',
    );
  }
  const facts = params.facts;
  const goal = facts.goal;
  const context = validateDispatchContext(params.dispatchContext, 'canonicalDispatch.context');
  if (
    context.goalId !== goal.goalId
    || context.goalRevision !== goal.revision
    || context.factsSchemaVersion !== facts.schemaVersion
    || context.factsSourceRevision !== facts.sourceRevision
    || context.factsSnapshotHash !== facts.snapshotHash
    || context.taskId !== facts.taskId
    || context.unitId !== facts.unitId
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatch.context',
      'must bind the exact canonical Goal revision and complete fact snapshot',
    );
  }
  const membership = goal.taskMemberships.find((candidate) => candidate.taskId === context.taskId);
  if (
    membership?.executionPlan === undefined
    || !membership.requiredUnitIds.includes(context.unitId)
    || membership.executionPlan.executionPlanHash !== context.executionPlanHash
    || membership.executionPlan.executionPlanVersion !== context.executionPlanVersion
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatch.context.executionPlanHash',
      'must bind the committed membership execution plan exactly',
    );
  }

  const readiness = projectCanonicalDispatchReadiness(facts);
  if (!readiness.dispatchReady) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatch.readiness',
      `task is blocked: ${readiness.blockers.map((blocker) => blocker.reason).join(', ')}`,
    );
  }

  const expectedDependencies = canonicalDependencySnapshot(goal, facts.taskId);
  if (JSON.stringify(context.dependencySnapshot) !== JSON.stringify(expectedDependencies)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatch.context.dependencySnapshot',
      'must exactly snapshot every committed predecessor approval',
    );
  }
  const expectedGates = facts.decisionGates.flatMap(({ gateId, resolutionId, status }) =>
    status === 'resolved' && resolutionId !== null ? [{ gateId, resolutionId }] : []);
  if (JSON.stringify(context.gateSnapshot) !== JSON.stringify(expectedGates)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatch.context.gateSnapshot',
      'must exactly snapshot every canonical DecisionGate resolution ID',
    );
  }
  if (
    context.adapterCapability.adapterId !== facts.adapterCapability.adapterId
    || context.adapterCapability.capabilityId !== facts.adapterCapability.capabilityId
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatch.context.adapterCapability',
      'must match the explicit supported adapter capability declaration',
    );
  }
  if (
    context.repositories === undefined
    || context.worktrees === undefined
    || JSON.stringify(context.repositories) !== JSON.stringify(facts.repositories)
    || JSON.stringify(context.worktrees) !== JSON.stringify(facts.worktrees)
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatch.context.repositories',
      'must include every canonical repository and worktree fact exactly',
    );
  }
  const selectedWorktree = facts.worktrees.find((worktree) =>
    worktree.worktreeId === context.worktreeBinding.worktreeId);
  const selectedCheckout = context.worktreeBinding.worktreeId === null && facts.worktrees.length === 0
    && facts.repositories.find(repository => repository.checkout && repository.repositoryId === context.repositoryBinding.repositoryId
      && repository.baseSha === context.worktreeBinding.baseSha && repository.baseSha === context.worktreeBinding.headSha);
  if (!selectedCheckout && (
    selectedWorktree === undefined
    || selectedWorktree.repositoryId !== context.worktreeBinding.repositoryId
    || selectedWorktree.baseSha !== context.worktreeBinding.baseSha
    || selectedWorktree.headSha !== context.worktreeBinding.headSha
    || !facts.repositories.some((repository) =>
      repository.repositoryId === context.repositoryBinding.repositoryId
      && repository.repositoryId === selectedWorktree.repositoryId)
  )) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatch.context.worktreeBinding',
      'must select an exact required canonical repository/worktree binding',
    );
  }
  if (
    JSON.stringify(facts.requiredNextStartInstructionIds)
      !== JSON.stringify(facts.acknowledgedNextStartInstructionIds)
    || JSON.stringify(context.acknowledgedNextStartInstructions)
      !== JSON.stringify(facts.requiredNextStartInstructionIds)
  ) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      'canonicalDispatch.context.acknowledgedNextStartInstructions',
      'must acknowledge the complete independently declared next-start instruction set',
    );
  }

  return deepFreeze({ goal, facts, readiness, context });
}
const CANDIDATE_ROLE_ORDER: StandardAgentRole[] = ['frontend', 'backend', 'system', 'security'];

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function listEligibleAgentsByRole(config: ZigrixConfig): Map<StandardAgentRole, string[]> {
  const byRole = new Map<StandardAgentRole, string[]>();
  const participants = new Set(config.agents.orchestration.participants);
  const excluded = new Set(config.agents.orchestration.excluded);
  const participantMode = participants.size > 0;

  for (const [agentId, agent] of Object.entries(config.agents.registry).sort(([a], [b]) => a.localeCompare(b))) {
    if (!agent.enabled) continue;
    if (excluded.has(agentId)) continue;
    if (participantMode && !participants.has(agentId)) continue;

    const role = agent.role;
    const row = byRole.get(role) ?? [];
    row.push(agentId);
    byRole.set(role, row);
  }

  return byRole;
}

function pickRequiredAgentByRole(params: {
  role: StandardAgentRole;
  roleAgents: string[];
  orchestratorId: string;
}): string {
  if (params.role === 'orchestrator') {
    if (params.roleAgents.length === 0) {
      throw new Error('dispatch validation failed: no eligible agent for required role "orchestrator"');
    }
    if (!params.roleAgents.includes(params.orchestratorId)) {
      throw new Error(
        `dispatch validation failed: configured orchestratorId '${params.orchestratorId}' is not eligible (available: ${params.roleAgents.join(', ')})`,
      );
    }
    return params.orchestratorId;
  }

  const picked = params.roleAgents[0];
  if (!picked) {
    throw new Error(`dispatch validation failed: no eligible agent for required role "${params.role}"`);
  }
  return picked;
}

function resolveAgentSelection(config: ZigrixConfig, scale: string): {
  requiredRoles: StandardAgentRole[];
  optionalRoles: StandardAgentRole[];
  requiredAgents: string[];
  candidateAgents: string[];
  roleAgentMap: Record<string, string[]>;
  orchestratorId: string;
  qaAgentId: string;
} {
  const scalePolicy = config.rules.scales[scale];
  if (!scalePolicy) {
    throw new Error(`unknown scale: ${scale}`);
  }

  const requiredRoles = unique([...BASELINE_REQUIRED_ROLES, ...scalePolicy.requiredRoles]);
  const optionalRoles = unique(scalePolicy.optionalRoles.filter((role) => !requiredRoles.includes(role)));
  const eligibleByRole = listEligibleAgentsByRole(config);

  const requiredAgents: string[] = [];
  const roleAgentMap: Record<string, string[]> = {};

  for (const role of requiredRoles) {
    const roleAgents = eligibleByRole.get(role) ?? [];
    roleAgentMap[role] = [...roleAgents];
    const picked = pickRequiredAgentByRole({
      role,
      roleAgents,
      orchestratorId: config.agents.orchestration.orchestratorId,
    });
    requiredAgents.push(picked);
  }

  const candidateRoles = unique([...optionalRoles, ...CANDIDATE_ROLE_ORDER.filter((role) => !requiredRoles.includes(role))]);
  const candidateAgents: string[] = [];
  for (const role of candidateRoles) {
    const roleAgents = eligibleByRole.get(role) ?? [];
    roleAgentMap[role] = [...roleAgents];
    for (const agentId of roleAgents) {
      if (requiredAgents.includes(agentId)) continue;
      if (!candidateAgents.includes(agentId)) candidateAgents.push(agentId);
    }
  }

  const qaAgentId = requiredAgents.find((agentId) => {
    const role = config.agents.registry[agentId]?.role;
    return role === 'qa';
  });
  if (!qaAgentId) {
    throw new Error('dispatch validation failed: no selected QA agent');
  }

  return {
    requiredRoles,
    optionalRoles,
    requiredAgents,
    candidateAgents,
    roleAgentMap,
    orchestratorId: config.agents.orchestration.orchestratorId,
    qaAgentId,
  };
}

export function resolveConfiguredProjectDir(config: ZigrixConfig, explicitProjectDir?: string): string | undefined {
  const explicit = explicitProjectDir?.trim();
  if (explicit) {
    return resolveAbsolutePath(explicit);
  }

  const configured = config.workspace.projectsBaseDir?.trim();
  if (configured && configured.length > 0) {
    return resolveAbsolutePath(configured);
  }

  return undefined;
}

function defaultWorkPackages(scale: string): WorkPackage[] {
  return [
    { id: 'WP1', key: 'planning', title: 'planning', parallel: false },
    { id: 'WP2', key: 'implementation', title: 'implementation', parallel: ['normal', 'risky', 'large'].includes(scale) },
    { id: 'WP3', key: 'verification', title: 'verification', parallel: false },
    { id: 'WP4', key: 'release', title: 'release', parallel: false },
  ];
}

function defaultExecutionUnits(scale: string, owners: { orchestratorId: string; qaAgentId: string }): ExecutionUnit[] {
  if (['normal', 'risky', 'large'].includes(scale)) {
    return [
      { id: 'U1', title: 'spec confirmation', kind: 'planning', owner: owners.orchestratorId, workPackage: 'planning', dependsOn: [], parallel: false, status: 'OPEN', dod: 'scope / constraints / edge cases fixed', requiredTests: ['validate documented scope, constraints, and edge cases'] },
      { id: 'U2', title: 'implementation planning / work package split', kind: 'planning', owner: owners.orchestratorId, workPackage: 'planning', dependsOn: ['U1'], parallel: false, status: 'OPEN', dod: 'execution units and work packages fixed', requiredTests: ['validate execution-unit dependencies and work-package assignments'] },
      { id: 'U3', title: 'implementation slices', kind: 'implementation', owner: owners.orchestratorId, workPackage: 'implementation', dependsOn: ['U2'], parallel: true, status: 'OPEN', dod: 'required work packages complete', requiredTests: ['run implementation checks for every required work package'] },
      { id: 'U4', title: 'qa / regression', kind: 'verification', owner: owners.qaAgentId, workPackage: 'verification', dependsOn: ['U3'], parallel: false, status: 'OPEN', dod: 'qa evidence attached', requiredTests: ['run the planned QA and regression suite'] },
      { id: 'U5', title: 'report / deploy / wrap-up', kind: 'reporting', owner: owners.orchestratorId, workPackage: 'release', dependsOn: ['U4'], parallel: false, status: 'OPEN', dod: 'final report prepared and deployment decision recorded', requiredTests: ['validate the final report and deployment decision'] },
    ];
  }
  return [
    { id: 'U1', title: 'spec confirmation', kind: 'planning', owner: owners.orchestratorId, workPackage: 'planning', dependsOn: [], parallel: false, status: 'OPEN', dod: 'scope / constraints / edge cases fixed', requiredTests: ['validate documented scope, constraints, and edge cases'] },
    { id: 'U2', title: 'implementation slice', kind: 'implementation', owner: owners.orchestratorId, workPackage: 'implementation', dependsOn: ['U1'], parallel: false, status: 'OPEN', dod: 'main implementation slice complete', requiredTests: ['run focused checks for the main implementation slice'] },
    { id: 'U3', title: 'qa / regression', kind: 'verification', owner: owners.qaAgentId, workPackage: 'verification', dependsOn: ['U2'], parallel: false, status: 'OPEN', dod: 'qa evidence attached', requiredTests: ['run the planned QA and regression suite'] },
  ];
}

export function dispatchTask(paths: ZigrixPaths, config: ZigrixConfig, params: {
  title: string;
  description: string;
  scale: string;
  projectDir?: string;
  requestedBy?: string;
  constraints?: string;
}): Record<string, unknown> {
  ensureBaseState(paths);

  const selection = resolveAgentSelection(config, params.scale);
  const projectDir = resolveConfiguredProjectDir(config, params.projectDir);

  const task = createTask(paths, {
    title: params.title,
    description: params.description,
    scale: params.scale,
    requiredAgents: [...selection.requiredAgents],
    projectDir,
    requestedBy: params.requestedBy,
  });

  task.selectedAgents = [...selection.requiredAgents];
  task.workPackages = defaultWorkPackages(params.scale);
  task.executionUnits = defaultExecutionUnits(params.scale, {
    orchestratorId: selection.orchestratorId,
    qaAgentId: selection.qaAgentId,
  });
  task.baselineRequiredAgents = [...selection.requiredAgents];
  task.candidateAgents = [...selection.candidateAgents];
  task.requiredRoles = [...selection.requiredRoles];
  task.optionalRoles = [...selection.optionalRoles];
  task.roleAgentMap = selection.roleAgentMap;
  task.orchestratorId = selection.orchestratorId;
  task.qaAgentId = selection.qaAgentId;
  saveTask(paths, task);

  const taskPaths = resolveTaskPaths(paths, task.taskId);
  const promptPath = path.join(paths.promptsDir, `${task.taskId}-dispatch.md`);
  const orchestratorLabel = buildSpawnLabel(task.taskId, selection.orchestratorId);
  const orchestratorPrompt = composeOrchestratorPrompt({
    paths,
    task,
    orchestratorId: selection.orchestratorId,
    qaAgentId: selection.qaAgentId,
    promptPath,
    specPath: taskPaths.specPath,
    metaPath: taskPaths.metaPath,
    projectDir: projectDir ?? null,
    constraints: params.constraints,
  });
  fs.writeFileSync(promptPath, `${orchestratorPrompt}\n`, 'utf8');

  appendEvent(paths.eventsFile, {
    event: 'task_dispatched',
    taskId: task.taskId,
    phase: 'dispatch',
    actor: 'zigrix',
    status: 'OPEN',
    payload: {
      scale: task.scale,
      orchestratorId: selection.orchestratorId,
      baselineRequiredAgents: selection.requiredAgents,
      candidateAgents: selection.candidateAgents,
      requiredRoles: selection.requiredRoles,
      optionalRoles: selection.optionalRoles,
      roleAgentMap: selection.roleAgentMap,
      projectDir: projectDir ?? null,
    },
  });
  rebuildIndex(paths);

  return {
    ok: true,
    taskId: task.taskId,
    title: task.title,
    scale: task.scale,
    orchestratorId: selection.orchestratorId,
    qaAgentId: selection.qaAgentId,
    baselineRequiredAgents: selection.requiredAgents,
    candidateAgents: selection.candidateAgents,
    requiredRoles: selection.requiredRoles,
    optionalRoles: selection.optionalRoles,
    roleAgentMap: selection.roleAgentMap,
    specPath: taskPaths.specPath,
    metaPath: taskPaths.metaPath,
    promptPath,
    orchestratorPrompt,
    orchestratorLabel,
    projectDir: projectDir ?? null,
  };
}
