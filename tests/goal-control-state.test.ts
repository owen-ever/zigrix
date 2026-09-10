import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildDefaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { ActorContextAuthority, deriveActorAuthorityFloorFile } from '../src/state/actor-context.js';
import { type ControlPlaneOperation, type JsonValue } from '../src/state/control-plane-schema.js';
import { EventSequencer } from '../src/state/event-sequencer.js';
import { bootstrapGoalRecord, readGoalRecord, validateGoalRecord, validateGoalRecordTransition, type GoalRecord } from '../src/state/goals.js';
import { bindGoalControl, buildGoalControlChildWrite, readGoalControl, resolveGoalControlPath, type GoalControlRecord } from '../src/state/goal-controls.js';
import { MutationCoordinator, mutationOperationReference, type MutationCrashPoint, type MutationPlan, type MutationPlanner } from '../src/state/mutation-coordinator.js';
import { ensureBaseState, resolveGoalJournalPath, resolvePaths } from '../src/state/paths.js';

const NOW = '2026-09-06T12:00:00.000Z';
const GOAL = 'control-goal';
const TASK = 'TASK-20260906-009';

function fixture(crash?: (point: MutationCrashPoint) => void) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-control-state-'));
  const paths = resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig(path.join(root, '.zigrix'))));
  ensureBaseState(paths);
  const nonceLedgerFile = path.join(paths.ingressDir, 'control-test-nonces.json');
  const authority = new ActorContextAuthority({
    issuers: { test: { secret: 'canonical-control-test-secret-at-least-32-bytes', allowedActorKinds: ['administrator', 'coordinator'] } },
    nonceLedgerFile, authorityFloorFile: deriveActorAuthorityFloorFile(nonceLedgerFile), now: () => new Date(NOW),
  });
  const sequencer = new EventSequencer(paths, { now: () => NOW });
  sequencer.state();
  const creation = { operationId: randomUUID(), goalId: GOAL, allowedOperation: 'create_goal' as const,
    actor: { actorKind: 'administrator' as const, principalId: 'admin', bindingGeneration: 1 },
    expectedGoalRevision: 0, ingressSeq: null, submittedAt: NOW };
  bootstrapGoalRecord(paths, { schemaVersion: 1, kind: 'goal', goalId: GOAL, revision: 0, status: 'open',
    taskMemberships: [], dagEdges: [], coordinatorBinding: { coordinatorAgentId: 'coordinator', bindingGeneration: 1, changedBy: creation, changedAt: NOW },
    administratorBindingGeneration: 1, approvals: [], legacyProvenance: [], createdAt: NOW, updatedAt: NOW });
  const makeCoordinator = () => new MutationCoordinator({ paths, actorAuthority: authority, sequencingMode: 'canonical',
    eventSequencer: sequencer, now: () => new Date(NOW), onCrashPoint: crash });
  let coordinator = makeCoordinator();
  function submit(operation: ControlPlaneOperation, payload: JsonValue, planner: MutationPlanner, generation = 1) {
    const operationId = randomUUID();
    const actor = authority.issue({ issuer: 'test', actorKind: 'administrator', principalId: 'admin', bindingGeneration: generation,
      goalId: GOAL, allowedOperation: operation, operationId, ttlMs: 60_000 });
    coordinator.submit({ goalId: GOAL, operationId, allowedOperation: operation,
      expectedGoalRevision: readGoalRecord(paths, GOAL)!.revision, payload }, actor);
    return { operationId, drain: () => coordinator.drainGoal(GOAL, planner, operationId) };
  }
  const addition = submit('add_task', {}, (goal, intent, actor) => ({
    goal: { ...goal, revision: goal.revision + 1, taskMemberships: [{ taskId: TASK, lifecycle: 'pending', requiredUnitIds: [],
      addedBy: mutationOperationReference(intent, actor), addedAt: NOW }] }, result: {},
  }));
  addition.drain();
  const controlPlanner = (update: (state: GoalControlRecord) => GoalControlRecord,
    alter?: (plan: MutationPlan) => MutationPlan): MutationPlanner => (goal, intent, actor) => {
    const changedBy = mutationOperationReference(intent, actor);
    const previous = readGoalControl(paths, GOAL);
    const state = update({ ...(previous ?? { schemaVersion: 1, kind: 'goal_control', goalId: GOAL, version: 0,
      pause: { state: 'running', commandId: null }, gates: [], runtimeAssignments: [] }),
      version: (previous?.version ?? 0) + 1, changedBy });
    const plan = { goal: { ...goal, revision: goal.revision + 1, controlState: bindGoalControl(state) },
      childWrites: [buildGoalControlChildWrite(paths, state)], result: {} } satisfies MutationPlan;
    return alter?.(plan) ?? plan;
  };
  const open = (alter?: (plan: MutationPlan) => MutationPlan) => submit('update_goal', { taskId: TASK, gateId: 'review' },
    controlPlanner((state) => ({ ...state, gates: [...state.gates, { gateId: 'review', taskId: TASK, state: 'open',
      resolution: null, createdBy: state.changedBy, resolvedBy: null }] }), alter));
  return { paths, authority, submit, controlPlanner, open, coordinator: () => coordinator,
    restart: () => { coordinator = makeCoordinator(); coordinator.recoverGoal(GOAL); },
    close: () => fs.rmSync(root, { recursive: true, force: true }) };
}

describe('canonical Goal control-state admission', () => {
  it.each(['prepared_journal', 'child_writes', 'goal_commit', 'committed_journal'] as const)(
    'selects visibility only at the Goal pointer and recovers %s exactly once', (point) => {
      let armed = false;
      const f = fixture((actual) => { if (armed && actual === point) { armed = false; throw new Error('control crash'); } });
      try {
        const operation = f.open();
        armed = true;
        expect(operation.drain).toThrow('control crash');
        const visible = point === 'goal_commit' || point === 'committed_journal';
        expect(readGoalRecord(f.paths, GOAL)?.revision).toBe(visible ? 2 : 1);
        expect(readGoalControl(f.paths, GOAL)?.version ?? null).toBe(visible ? 1 : null);
        f.restart();
        const snapshot = readGoalControl(f.paths, GOAL)!;
        expect(snapshot.gates[0]).toMatchObject({ gateId: 'review', state: 'open', createdBy: { operationId: operation.operationId } });
        expect(snapshot.changedBy).toEqual(readGoalRecord(f.paths, GOAL)!.controlState!.changedBy);
        expect(f.coordinator().getOutcome(GOAL, operation.operationId)).toMatchObject({ status: 'committed', committedRevision: 2 });
        const bytes = fs.readFileSync(resolveGoalControlPath(f.paths, GOAL, 1), 'utf8');
        f.restart();
        expect(readGoalRecord(f.paths, GOAL)?.revision).toBe(2);
        expect(fs.readFileSync(resolveGoalControlPath(f.paths, GOAL, 1), 'utf8')).toBe(bytes);
        expect(readGoalRecord(f.paths, GOAL)?.approvals).toEqual([]);
        expect(JSON.parse(fs.readFileSync(resolveGoalJournalPath(f.paths, GOAL, operation.operationId), 'utf8')).children[0].store).toBe('goal_control');
      } finally { f.close(); }
    });

  it('applies operation-specific gate, pause, resume and runtime deltas while preserving historical snapshots', () => {
    const f = fixture();
    try {
      f.open().drain();
      const first = fs.readFileSync(resolveGoalControlPath(f.paths, GOAL, 1), 'utf8');
      f.submit('resolve_gate', { taskId: TASK, gateId: 'review', resolution: 'approved', expectedVersion: 1 },
        f.controlPlanner((state) => ({ ...state, gates: state.gates.map((gate) => ({ ...gate, state: 'resolved',
          resolution: 'approved', resolvedBy: state.changedBy })) }))).drain();
      const commandId = randomUUID();
      for (const state of ['pause_pending', 'paused'] as const) {
        f.submit('pause', { commandId }, f.controlPlanner((control) => ({ ...control, pause: { state, commandId } }))).drain();
      }
      f.submit('resume', { commandId: randomUUID() }, f.controlPlanner((state) => ({ ...state, pause: { state: 'running', commandId: null } }))).drain();
      f.submit('reassign_runtime', { taskId: TASK, runtimeId: 'local-one-shot' }, f.controlPlanner((state) => ({ ...state,
        runtimeAssignments: [{ taskId: TASK, runtimeId: 'local-one-shot', changedBy: state.changedBy }] }))).drain();
      const control = readGoalControl(f.paths, GOAL)!;
      expect(control.version).toBe(6);
      expect(control.pause).toEqual({ state: 'running', commandId: null });
      expect(control.gates[0]).toMatchObject({ state: 'resolved', resolution: 'approved' });
      expect(control.runtimeAssignments[0]).toMatchObject({ taskId: TASK, runtimeId: 'local-one-shot', changedBy: control.changedBy });
      expect(fs.readFileSync(resolveGoalControlPath(f.paths, GOAL, 1), 'utf8')).toBe(first);
      expect(readGoalRecord(f.paths, GOAL)?.approvals).toEqual([]);
      f.restart();
      expect(readGoalControl(f.paths, GOAL)).toEqual(control);
    } finally { f.close(); }
  });

  it.each(['missing_child', 'unselected_child', 'foreign_principal', 'foreign_goal', 'wrong_delta', 'overwrite'] as const)(
    'rejects %s without publishing a control snapshot', (attack) => {
      const f = fixture();
      try {
        const operation = f.open((plan) => {
          if (attack === 'missing_child') return { ...plan, childWrites: [] };
          if (attack === 'unselected_child') { const goal = { ...plan.goal }; delete goal.controlState; return { ...plan, goal }; }
          const child = plan.childWrites![0]!;
          if (attack === 'overwrite') return { ...plan, childWrites: [{ ...child, expected: { state: 'present', sha256: '0'.repeat(64) } }] };
          const record = JSON.parse(child.content) as GoalControlRecord;
          if (attack === 'foreign_principal') record.gates[0]!.createdBy = { ...record.changedBy,
            actor: { ...record.changedBy.actor, principalId: 'foreign' } };
          if (attack === 'foreign_goal') record.goalId = 'foreign-goal';
          if (attack === 'wrong_delta') record.pause = { state: 'paused', commandId: randomUUID() };
          return { ...plan, goal: { ...plan.goal, controlState: bindGoalControl(record) },
            childWrites: [{ ...child, content: JSON.stringify(record, null, 2) + '\n' }] };
        });
        expect(operation.drain).toThrow();
        expect(readGoalRecord(f.paths, GOAL)?.revision).toBe(1);
        expect(readGoalControl(f.paths, GOAL)).toBeNull();
        expect(fs.existsSync(resolveGoalControlPath(f.paths, GOAL, 1))).toBe(false);
      } finally { f.close(); }
    });

  it('rejects stale authority and detects foreign bytes at the selected immutable snapshot', () => {
    const f = fixture();
    try {
      f.open().drain();
      const goal = readGoalRecord(f.paths, GOAL)!;
      const altered: GoalRecord = { ...goal, revision: goal.revision + 1, controlState: { ...goal.controlState!,
        version: 2, sha256: '0'.repeat(64), changedBy: { ...goal.controlState!.changedBy, expectedGoalRevision: goal.revision,
          actor: { ...goal.controlState!.changedBy.actor, bindingGeneration: 0 } } } };
      expect(() => validateGoalRecordTransition(goal, validateGoalRecord(altered))).toThrow(/generation/i);
      expect(() => f.submit('pause', { commandId: randomUUID() }, f.controlPlanner((state) => state), 0)).toThrow(/generation/i);
      const file = resolveGoalControlPath(f.paths, GOAL, 1);
      const snapshot = JSON.parse(fs.readFileSync(file, 'utf8')) as GoalControlRecord;
      snapshot.pause = { state: 'paused', commandId: randomUUID() };
      fs.writeFileSync(file, JSON.stringify(snapshot, null, 2) + '\n');
      expect(() => readGoalControl(f.paths, GOAL)).toThrow(/pointer/i);
      expect(f.restart).toThrow();
    } finally { f.close(); }
  });
});
