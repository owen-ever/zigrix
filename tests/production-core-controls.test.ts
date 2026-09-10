import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { buildDefaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { createLocalControlPlane } from '../src/orchestration/local-control-plane.js';
import { resolvePaths } from '../src/state/paths.js';
import { readCanonicalTaskPlan } from '../src/state/task-plans.js';
import { readGoalControl, readGoalControlForGoal } from '../src/state/goal-controls.js';

describe('production No-Adapter core controls', () => {
  it('resolves a durable DecisionGate without an Adapter or completion approval and recovers exact duplicate commands', () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-core-gates-'));
    try {
      const paths = resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig(path.join(root, 'home', '.zigrix'))));
      const control = createLocalControlPlane({ paths });
      const goalId = 'core-gates';
      const taskId = 'TASK-20260906-005';
      control.createGoal(goalId, 'coordinator');
      control.addTask(goalId, taskId, [{ id: 'worker', title: 'work', kind: 'implementation', owner: 'owner',
        workPackage: 'work', dependsOn: [], parallel: false, status: 'pending', dod: 'check', requiredTests: ['check'] }], 0);
      expect(control.capabilities().resolve_gate.enabled).toBe(true);
      expect(control.capabilities().reassign_owner.enabled).toBe(true);
      for (const kind of ['follow_up', 'pause', 'resume', 'retry', 'reassign_runtime'] as const) {
        expect(control.capabilities()[kind]).toMatchObject({ enabled: false, reasonCode: 'runtime_not_configured' });
      }
      control.createDecisionGate(goalId, taskId, 'review', 1);
      const capturedGoal = control.inspect(goalId).goal;
      const opened = readGoalControl(paths, goalId)!;
      expect(opened.gates[0]).toMatchObject({ gateId: 'review', taskId, state: 'open', resolution: null });
      const request = { schemaVersion: 1, commandId: randomUUID(), goalId, taskId,
        expectedRevision: control.inspect(goalId).goal.revision, kind: 'resolve_gate',
        payload: { gateId: 'review', resolution: 'approved', note: 'Raw administrator decision' } };
      // Simulate process loss after the real durable handoff, before the effect.
      // Only delivery is held; preparation, command phases and restart are real.
      const held = vi.spyOn(control.coreCommands, 'deliver').mockReturnValue({ acknowledgement: null });
      expect(control.submitDashboard(request, 'authenticated-administrator').status).toBe('delivered');
      held.mockRestore();
      const recovered = createLocalControlPlane({ paths });
      const applied = recovered.dashboard.get(request.commandId)!;
      expect(applied.status).toBe('applied');
      expect(applied.targetDispatch).toBeNull();
      expect(applied.targetCore).toEqual({ kind: 'goal_control', goalId, version: 1 });
      expect(readGoalControl(paths, goalId)?.gates[0]).toMatchObject({ state: 'resolved', resolution: 'approved',
        resolvedBy: { actor: { actorKind: 'administrator', principalId: 'authenticated-administrator' } } });
      expect(readGoalControlForGoal(paths, capturedGoal)).toEqual(opened);
      expect(control.inspect(goalId).goal.approvals).toEqual([]);
      expect(control.inspect(goalId).attempts).toEqual([]);
      const restarted = createLocalControlPlane({ paths });
      restarted.reconcileCommands();
      expect(restarted.submitDashboard(request, 'authenticated-administrator')).toEqual(applied);
      expect(restarted.coreCommands.verifyApplied(applied, applied.acknowledgement!.effectProof!)).toBe(true);
      expect(restarted.coreCommands.verifyApplied(applied, { ...applied.acknowledgement!.effectProof!, evidenceHash: '0'.repeat(64) })).toBe(false);
      expect(restarted.coreCommands.verifyApplied(applied, { ...applied.acknowledgement!.effectProof!, requestHash: '0'.repeat(64) })).toBe(false);
      expect(() => restarted.submitDashboard({ ...request, commandId: randomUUID() })).toThrow(/revision/i);
      expect(() => restarted.submitDashboard({ ...request, payload: { ...request.payload, resolution: 'rejected' } }, 'authenticated-administrator')).toThrow(/reused/i);
      expect(restarted.dashboard.history(request.commandId).map((record) => record.status)).toEqual(['accepted', 'queued', 'delivered', 'acked', 'applied']);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 600_000);
  it('applies owner metadata through a real canonical plan version, not a fabricated dispatch', async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-core-controls-'));
    try {
      const paths = resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig(path.join(root, 'home', '.zigrix'))));
      const control = createLocalControlPlane({ paths });
      control.createGoal('core-controls', 'coordinator');
      control.addTask('core-controls', 'TASK-20260906-004', [{ id: 'worker', title: 'work', kind: 'implementation', owner: 'old-owner',
        workPackage: 'work', dependsOn: [], parallel: false, status: 'pending', dod: 'check', requiredTests: ['check'] }], 0);
      const commandId = randomUUID();
      control.submitDashboard({ schemaVersion: 1, commandId, goalId: 'core-controls', taskId: 'TASK-20260906-004', expectedRevision: 1,
        kind: 'reassign_owner', payload: { unitId: 'worker', ownerId: 'new-owner' } });
      await control.reconcileCommands();
      const command = control.dashboard.get(commandId)!;
      expect(command.status).toBe('applied');
      expect(command.targetDispatch).toBeNull();
      expect(command.targetCore).toEqual({ kind: 'task_plan', goalId: 'core-controls', taskId: 'TASK-20260906-004', version: 1 });
      const plan = readCanonicalTaskPlan(paths, 'core-controls', 'TASK-20260906-004')!;
      expect(plan.executionPlanVersion).toBe(2);
      expect(plan.executionUnits[0].owner).toBe('new-owner');
      expect(control.inspect('core-controls').attempts).toEqual([]);
      expect(control.inspect('core-controls').goal.approvals).toEqual([]);
      expect(control.dashboard.history(commandId).map((record) => record.status)).toEqual(['accepted', 'queued', 'delivered', 'acked', 'applied']);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 600_000);
});
