import { createHash } from 'node:crypto';
import path from 'node:path';

import { type OperationReference, expectRecord, expectExactKeys, expectString, expectSafeInteger, expectEnum,
  validateOperationReference, readCanonicalJsonFile } from './control-plane-schema.js';
import { readGoalRecord, type GoalRecord } from './goals.js';
import type { ZigrixPaths } from './paths.js';

export type GoalControlBinding = { version: number; sha256: string; changedBy: OperationReference };
export type DecisionGateRecord = {
  gateId: string; taskId: string; state: 'open' | 'resolved' | 'cancelled';
  resolution: 'approved' | 'rejected' | null;
  createdBy: OperationReference; resolvedBy: OperationReference | null;
};
export type GoalControlRecord = {
  schemaVersion: 1; kind: 'goal_control'; goalId: string; version: number;
  pause: { state: 'running' | 'pause_pending' | 'paused'; commandId: string | null };
  gates: DecisionGateRecord[];
  runtimeAssignments: Array<{ taskId: string; runtimeId: string; changedBy: OperationReference }>;
  changedBy: OperationReference;
};

export function goalControlHash(value: GoalControlRecord): string {
  return createHash('sha256').update(JSON.stringify(value, null, 2) + '\n').digest('hex');
}

export function validateGoalControlBinding(value: unknown, location = 'goal.controlState'): GoalControlBinding {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['version', 'sha256', 'changedBy'], [], location);
  const sha256 = expectString(record.sha256, location + '.sha256');
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('invalid Goal control-state hash');
  return { version: expectSafeInteger(record.version, location + '.version', 1), sha256,
    changedBy: validateOperationReference(record.changedBy, location + '.changedBy') };
}

export function validateGoalControlRecord(value: unknown, location = 'goalControl'): GoalControlRecord {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['schemaVersion', 'kind', 'goalId', 'version', 'pause', 'gates', 'runtimeAssignments', 'changedBy'], [], location);
  if (record.schemaVersion !== 1 || record.kind !== 'goal_control') throw new Error('unsupported Goal control state');
  const goalId = expectString(record.goalId, location + '.goalId');
  const changedBy = validateOperationReference(record.changedBy, location + '.changedBy');
  if (changedBy.goalId !== goalId || changedBy.ingressSeq === null || !['administrator', 'coordinator'].includes(changedBy.actor.actorKind)) {
    throw new Error('Goal control state requires authenticated journal provenance');
  }
  const pause = expectRecord(record.pause, location + '.pause');
  expectExactKeys(pause, ['state', 'commandId'], [], location + '.pause');
  const pauseState = expectEnum(pause.state, ['running', 'pause_pending', 'paused'] as const, location + '.pause.state');
  const commandId = pause.commandId === null ? null : expectString(pause.commandId, location + '.pause.commandId');
  if (pauseState !== 'running' && commandId === null) throw new Error('pause state requires its command identity');
  if (!Array.isArray(record.gates) || !Array.isArray(record.runtimeAssignments)) throw new Error('Goal control collections must be arrays');
  const gates = record.gates.map((value): DecisionGateRecord => {
    const gate = expectRecord(value, location + '.gate');
    expectExactKeys(gate, ['gateId', 'taskId', 'state', 'resolution', 'createdBy', 'resolvedBy'], [], location + '.gate');
    const state = expectEnum(gate.state, ['open', 'resolved', 'cancelled'] as const, location + '.gate.state');
    const resolution = gate.resolution === null ? null : expectEnum(gate.resolution, ['approved', 'rejected'] as const, location + '.gate.resolution');
    const createdBy = validateOperationReference(gate.createdBy);
    const resolvedBy = gate.resolvedBy === null ? null : validateOperationReference(gate.resolvedBy);
    if (createdBy.goalId !== goalId || resolvedBy !== null && resolvedBy.goalId !== goalId
      || state === 'open' && (resolution !== null || resolvedBy !== null)
      || state === 'resolved' && (resolution === null || resolvedBy === null)) throw new Error('invalid DecisionGate provenance or resolution');
    return { gateId: expectString(gate.gateId, 'gateId'), taskId: expectString(gate.taskId, 'taskId'), state, resolution, createdBy, resolvedBy };
  });
  const runtimeAssignments = record.runtimeAssignments.map((value) => {
    const assignment = expectRecord(value, location + '.runtimeAssignment');
    expectExactKeys(assignment, ['taskId', 'runtimeId', 'changedBy'], [], location + '.runtimeAssignment');
    const provenance = validateOperationReference(assignment.changedBy);
    if (provenance.goalId !== goalId) throw new Error('runtime assignment belongs to another Goal');
    return { taskId: expectString(assignment.taskId, 'taskId'), runtimeId: expectString(assignment.runtimeId, 'runtimeId'), changedBy: provenance };
  });
  if (new Set(gates.map((gate) => gate.gateId)).size !== gates.length
    || new Set(runtimeAssignments.map((assignment) => assignment.taskId)).size !== runtimeAssignments.length) throw new Error('duplicate Goal control identity');
  return { schemaVersion: 1, kind: 'goal_control', goalId, version: expectSafeInteger(record.version, location + '.version', 1),
    pause: { state: pauseState, commandId }, gates, runtimeAssignments, changedBy };
}

export function resolveGoalControlsDir(paths: Readonly<ZigrixPaths>): string { return path.join(paths.baseDir, 'goal-controls'); }
export function resolveGoalControlPath(paths: Readonly<ZigrixPaths>, goalId: string, version: number): string {
  const key = createHash('sha256').update(JSON.stringify([goalId, version])).digest('hex');
  return path.join(resolveGoalControlsDir(paths), 'v1-' + key + '.json');
}
export function bindGoalControl(value: GoalControlRecord): GoalControlBinding {
  const record = validateGoalControlRecord(value);
  return { version: record.version, sha256: goalControlHash(record), changedBy: record.changedBy };
}
export function buildGoalControlChildWrite(paths: Readonly<ZigrixPaths>, value: GoalControlRecord) {
  const record = validateGoalControlRecord(value);
  return { goalId: record.goalId,
    target: { store: 'goal_control' as const, relativePath: path.basename(resolveGoalControlPath(paths, record.goalId, record.version)) },
    expected: { state: 'absent' as const }, content: JSON.stringify(record, null, 2) + '\n' };
}
export function readGoalControl(paths: ZigrixPaths, goalId: string): GoalControlRecord | null {
  const goal = readGoalRecord(paths, goalId);
  if (goal === null) return null;
  return readGoalControlForGoal(paths, goal);
}

/** Reads the immutable version selected by a captured Goal, never a newer pointer. */
export function readGoalControlForGoal(paths: ZigrixPaths, goal: Pick<GoalRecord, 'goalId' | 'controlState'>): GoalControlRecord | null {
  const goalId = goal.goalId;
  const pointer = goal.controlState;
  if (pointer === undefined) return null;
  const binding = validateGoalControlBinding(pointer);
  const record = readCanonicalJsonFile(resolveGoalControlPath(paths, goalId, binding.version), validateGoalControlRecord);
  if (record === null || record.goalId !== goalId || goalControlHash(record) !== binding.sha256
    || JSON.stringify(record.changedBy) !== JSON.stringify(binding.changedBy)) throw new Error('Goal control snapshot does not match its committed pointer');
  return record;
}
