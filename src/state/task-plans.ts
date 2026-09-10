import { createHash } from 'node:crypto';
import path from 'node:path';

import {
  CanonicalSchemaError,
  type OperationReference,
  expectExactKeys,
  expectRecord,
  expectSafeInteger,
  expectString,
  expectStringArray,
  readCanonicalJsonFile,
  validateOperationReference,
} from './control-plane-schema.js';
import { readAuthorityMarker } from './authority.js';
import { readGoalRecord } from './goals.js';
import type { AtomicChildWrite } from './mutation-coordinator.js';
import type { ZigrixPaths } from './paths.js';
import { listTasks, type ExecutionUnit, type ZigrixTask } from './tasks.js';
import { canonicalExecutionPlanHash } from './verify.js';

import { taskExecutionPolicySchema, type TaskExecutionPolicy } from './task-execution-policy.js';

export type TaskExecutionPlan = Pick<ZigrixTask, 'taskId' | 'executionUnits'> & { executionPolicy?: TaskExecutionPolicy };

export type CanonicalTaskPlanRecord = {
  schemaVersion: 1;
  kind: 'canonical_task_plan';
  goalId: string;
  taskId: string;
  executionPlanHash: string;
  executionPlanVersion: number;
  requiredUnitIds: string[];
  executionUnits: ExecutionUnit[];
  executionPolicy?: TaskExecutionPolicy;
  changedBy: OperationReference;
};

export function resolveTaskPlansDir(paths: Readonly<ZigrixPaths>): string {
  return path.join(paths.baseDir, 'task-plans');
}

export function resolveTaskPlanPath(
  paths: Readonly<ZigrixPaths>,
  goalId: string,
  taskId: string,
  executionPlanVersion: number,
): string {
  const key = createHash('sha256').update(JSON.stringify([goalId, taskId, executionPlanVersion])).digest('hex');
  return path.join(resolveTaskPlansDir(paths), `v1-${key}.json`);
}

export function validateCanonicalTaskPlanRecord(value: unknown, location = 'taskPlan'): CanonicalTaskPlanRecord {
  const record = expectRecord(value, location);
  expectExactKeys(record, [
    'schemaVersion', 'kind', 'goalId', 'taskId', 'executionPlanHash', 'executionPlanVersion',
    'requiredUnitIds', 'executionUnits', 'changedBy',
  ], ['executionPolicy'], location);
  if (record.schemaVersion !== 1 || record.kind !== 'canonical_task_plan') {
    throw new CanonicalSchemaError('unknown_schema', location, 'expected canonical task plan schema version 1');
  }
  const goalId = expectString(record.goalId, `${location}.goalId`);
  const taskId = expectString(record.taskId, `${location}.taskId`);
  const executionPlanHash = expectString(record.executionPlanHash, `${location}.executionPlanHash`);
  const executionPlanVersion = expectSafeInteger(record.executionPlanVersion, `${location}.executionPlanVersion`);
  const requiredUnitIds = expectStringArray(record.requiredUnitIds, `${location}.requiredUnitIds`);
  if (!Array.isArray(record.executionUnits)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'executionUnits must be an array');
  }
  const executionUnits = record.executionUnits.map((value, index): ExecutionUnit => {
    const unitLocation = `${location}.executionUnits[${index}]`;
    const unit = expectRecord(value, unitLocation);
    expectExactKeys(unit, [
      'id', 'title', 'kind', 'owner', 'workPackage', 'dependsOn', 'parallel', 'status', 'dod', 'requiredTests',
    ], [], unitLocation);
    const strings = Object.fromEntries(['id', 'title', 'kind', 'owner', 'workPackage', 'status', 'dod'].map(
      (key) => [key, expectString(unit[key], `${unitLocation}.${key}`)],
    ));
    const requiredTests = expectStringArray(unit.requiredTests, `${unitLocation}.requiredTests`);
    if (typeof unit.parallel !== 'boolean' || requiredTests.length === 0) {
      throw new CanonicalSchemaError('invalid_canonical', unitLocation, 'parallel and non-empty requiredTests are required');
    }
    return {
      id: strings.id!, title: strings.title!, kind: strings.kind!, owner: strings.owner!,
      workPackage: strings.workPackage!, status: strings.status!, dod: strings.dod!,
      dependsOn: expectStringArray(unit.dependsOn, `${unitLocation}.dependsOn`),
      parallel: unit.parallel,
      requiredTests: requiredTests as [string, ...string[]],
    };
  });
  const executionPolicy = record.executionPolicy === undefined ? undefined : taskExecutionPolicySchema.parse(record.executionPolicy);
  const changedBy = validateOperationReference(record.changedBy, `${location}.changedBy`);
  if (
    executionPlanVersion < 1
    || changedBy.goalId !== goalId
    || !['add_task', 'update_goal', 'reassign_runtime'].includes(changedBy.allowedOperation)
    || changedBy.ingressSeq === null
    || !['administrator', 'coordinator'].includes(changedBy.actor.actorKind)
    || canonicalExecutionPlanHash({ taskId, executionUnits, executionPolicy }, requiredUnitIds) !== executionPlanHash
  ) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'task plan must bind its exact content and authenticated Goal operation');
  }
  return {
    schemaVersion: 1, kind: 'canonical_task_plan', goalId, taskId,
    executionPlanHash, executionPlanVersion, requiredUnitIds, executionUnits, changedBy,
    ...(executionPolicy === undefined ? {} : { executionPolicy }),
  };
}

export function validateTaskPlanOwnerReassignment(
  current: CanonicalTaskPlanRecord,
  next: CanonicalTaskPlanRecord,
  ownerAgentId: string,
): readonly string[] {
  const restoredOwners = next.executionUnits.map((unit, index) => ({ ...unit, owner: current.executionUnits[index]?.owner }));
  const changed = next.executionUnits.filter((unit, index) => unit.owner !== current.executionUnits[index]?.owner);
  if (next.goalId !== current.goalId || next.taskId !== current.taskId
    || next.executionPlanVersion !== current.executionPlanVersion + 1 || next.executionPlanHash === current.executionPlanHash
    || next.changedBy.allowedOperation !== 'reassign_runtime'
    || JSON.stringify(next.executionPolicy) !== JSON.stringify(current.executionPolicy)
    || JSON.stringify(next.requiredUnitIds) !== JSON.stringify(current.requiredUnitIds)
    || JSON.stringify(restoredOwners) !== JSON.stringify(current.executionUnits)
    || changed.length === 0 || changed.some((unit) => unit.owner !== ownerAgentId)) {
    throw new CanonicalSchemaError('invalid_canonical', 'runtimeReassignment.taskPlan',
      'only exact target-owner changes may advance the immutable execution plan');
  }
  return changed.map((unit) => unit.id);
}

export function buildTaskPlanChildWrite(paths: Readonly<ZigrixPaths>, value: CanonicalTaskPlanRecord): AtomicChildWrite {
  const record = validateCanonicalTaskPlanRecord(value);
  return {
    goalId: record.goalId,
    target: {
      store: 'task_plan',
      relativePath: path.basename(resolveTaskPlanPath(paths, record.goalId, record.taskId, record.executionPlanVersion)),
    },
    expected: { state: 'absent' },
    content: `${JSON.stringify(record)}\n`,
  };
}

export function readCanonicalTaskPlan(
  paths: ZigrixPaths,
  goalId: string,
  taskId: string,
): CanonicalTaskPlanRecord | null {
  const goal = readGoalRecord(paths, goalId);
  const membership = goal?.taskMemberships.find((item) => item.taskId === taskId);
  if (membership?.executionPlan === undefined) return null;
  const binding = membership.executionPlan;
  const filePath = resolveTaskPlanPath(paths, goalId, taskId, binding.executionPlanVersion);
  const record = readCanonicalJsonFile(filePath, validateCanonicalTaskPlanRecord);
  if (record !== null && (
    record.goalId !== goalId || record.taskId !== taskId
    || record.executionPlanHash !== binding.executionPlanHash
    || record.executionPlanVersion !== binding.executionPlanVersion
    || JSON.stringify(record.changedBy) !== JSON.stringify(binding.changedBy)
    || JSON.stringify([...record.requiredUnitIds].sort()) !== JSON.stringify([...membership.requiredUnitIds].sort())
  )) {
    throw new CanonicalSchemaError('invalid_canonical', filePath, 'task plan does not match the committed Goal pointer');
  }
  return record;
}

export function readTaskExecutionPlan(paths: ZigrixPaths, goalId: string, taskId: string): TaskExecutionPlan | null {
  const authority = readAuthorityMarker(paths);
  if (authority.state === 'corrupt_canonical') {
    throw new Error(`corrupt_canonical: ${authority.error}`);
  }
  const canonical = readCanonicalTaskPlan(paths, goalId, taskId);
  if (canonical !== null) return { taskId: canonical.taskId, executionUnits: canonical.executionUnits,
    ...(canonical.executionPolicy === undefined ? {} : { executionPolicy: canonical.executionPolicy }) };
  const goal = readGoalRecord(paths, goalId);
  if (authority.state === 'canonical' && !goal?.legacyProvenance.some((item) => item.taskId === taskId)) return null;
  return listTasks(paths).find((task) => task.taskId === taskId) ?? null;
}
