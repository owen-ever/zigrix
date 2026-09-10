import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { buildDefaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { resolvePaths } from '../src/state/paths.js';
import { readGoalRecord } from '../src/state/goals.js';
import { listDispatchAttemptRecords } from '../src/state/dispatch-attempts.js';
import { readGoalControl, resolveGoalControlPath } from '../src/state/goal-controls.js';
import { createLocalControlPlane } from '../src/orchestration/local-control-plane.js';
import { readLocalDispatchControlFacts } from '../src/orchestration/local-runtime.js';
import type { DispatchContext } from '../src/orchestration/dispatch.js';

describe('live canonical controls at the production dispatch seam', () => {
  it('blocks an open gate, certifies the real resolution in complete facts, and fails closed on a missing bound snapshot', async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-live-control-facts-'));
    try {
      const paths = resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig(path.join(root, 'home', '.zigrix'))));
      const control = createLocalControlPlane({ paths });
      const goalId = 'live-control-facts';
      const taskId = 'TASK-20260906-008';
      control.createGoal(goalId, 'coordinator');
      control.addTask(goalId, taskId, [{ id: 'worker', title: 'work', kind: 'implementation', owner: 'worker', workPackage: 'work',
        dependsOn: [], parallel: false, status: 'pending', dod: 'check', requiredTests: ['check'] }], 0);
      control.createDecisionGate(goalId, taskId, 'operator-gate', readGoalRecord(paths, goalId)!.revision);
      const repository = path.join(root, 'repository'); fs.mkdirSync(repository);
      const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
        { cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      git('init', '-b', 'main'); fs.writeFileSync(path.join(repository, 'tracked.txt'), 'canonical\n');
      git('add', 'tracked.txt'); git('commit', '-m', 'isolated fixture');
      const runtime = control.runtime({ schemaVersion: 1, goalId, taskId, unitId: 'worker',
        repositories: [{ path: repository, baseSha: git('rev-parse', 'HEAD') }], command: { executable: '/usr/bin/true', kind: 'native', args: [] } });
      expect(() => runtime.start()).toThrowError(expect.objectContaining({ code: 'decision_gate_unresolved' }));
      expect(listDispatchAttemptRecords(paths)).toEqual([]);

      const resolutionId = randomUUID();
      const state = readGoalControl(paths, goalId)!;
      control.applyGateResolution(goalId, taskId, 'operator-gate', 'approved', null, state.version,
        readGoalRecord(paths, goalId)!.revision, randomUUID(), resolutionId, 'local-administrator');
      let context: DispatchContext | undefined;
      const boundary = new Error('stop at the real adapter-start planning boundary');
      const planning = vi.spyOn(runtime.controlPlane, 'planDispatchStart').mockImplementation((plan) => {
        context = plan.context;
        throw boundary;
      });
      try { await expect(runtime.start()).rejects.toBe(boundary); } finally { planning.mockRestore(); }
      expect(context?.gateSnapshot).toEqual([{ gateId: 'operator-gate', resolutionId }]);
      if (!context) throw new Error('dispatch did not reach the start-planning boundary');
      const receipt = control.factsReceiptStore.readCompleteFactsReceipt(context.factsSnapshotHash)!;
      const gateHash = createHash('sha256').update(JSON.stringify({ declaredDecisionGateIds: ['operator-gate'],
        decisionGates: [{ gateId: 'operator-gate', resolutionId, status: 'resolved' }] }, null, 2) + '\n').digest('hex');
      expect(receipt.decisionGatesHash).toBe(gateHash);
      expect(receipt.sourceRevision).toBe(context.goalRevision);
      expect(listDispatchAttemptRecords(paths)).toEqual([]);

      const current = readGoalRecord(paths, goalId)!;
      const controlPath = resolveGoalControlPath(paths, goalId, current.controlState!.version);
      fs.renameSync(controlPath, controlPath + '.unavailable');
      try { expect(() => readLocalDispatchControlFacts(paths, current, taskId)).toThrow(); }
      finally { fs.renameSync(controlPath + '.unavailable', controlPath); }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 600_000);
});
