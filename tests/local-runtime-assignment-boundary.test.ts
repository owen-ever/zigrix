import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildDefaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { resolvePaths } from '../src/state/paths.js';
import { readGoalRecord } from '../src/state/goals.js';
import { listDispatchAttemptRecords } from '../src/state/dispatch-attempts.js';
import { createLocalControlPlane } from '../src/orchestration/local-control-plane.js';

describe('local execution-assignment boundary', () => {
  it('exposes only the captured configured targets and rejects unknown reassignment through the real command bridge', async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-assignment-boundary-'));
    try {
      const paths = resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig(path.join(root, 'home', '.zigrix'))));
      const bootstrap = createLocalControlPlane({ paths });
      const goalId = 'assignment-boundary';
      const taskId = 'TASK-20260906-009';
      bootstrap.createGoal(goalId, 'coordinator');
      bootstrap.addTask(goalId, taskId, [{ id: 'worker', title: 'work', kind: 'implementation', owner: 'current-owner', workPackage: 'work',
        dependsOn: [], parallel: false, status: 'pending', dod: 'check', requiredTests: ['check'] }], 0);
      const repository = path.join(root, 'repository'); fs.mkdirSync(repository);
      const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
        { cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      git('init', '-b', 'main'); fs.writeFileSync(path.join(repository, 'tracked'), 'fixture\n');
      git('add', 'tracked'); git('commit', '-m', 'isolated fixture');
      const assignments = [{ runtimeId: 'configured-target', ownerAgentId: 'different-owner' }];
      const control = createLocalControlPlane({ paths, runtimeManifest: { schemaVersion: 1, goalId, taskId, unitId: 'worker', assignments,
        repositories: [{ path: repository, baseSha: git('rev-parse', 'HEAD') }], command: { executable: '/usr/bin/true', kind: 'native', args: [] } } });
      const runtime = control.activeRuntime!;
      assignments[0].ownerAgentId = 'injected-owner';
      assignments.push({ runtimeId: 'unconfigured', ownerAgentId: 'arbitrary-owner' });
      expect(runtime.assignments).toEqual([{ runtimeId: 'configured-target', ownerAgentId: 'different-owner' }]);
      expect(Object.isFrozen(runtime.assignments)).toBe(true);
      expect(Object.isFrozen(runtime.assignments[0])).toBe(true);
      expect(Reflect.set(runtime, 'assignments', assignments)).toBe(false);
      expect(runtime.adapter.adapterId).toBe('local-process');

      for (const runtimeId of ['unconfigured', 'local-process']) {
        const commandId = randomUUID();
        control.submitDashboard({ schemaVersion: 1, commandId, goalId, taskId, expectedRevision: readGoalRecord(paths, goalId)!.revision,
          kind: 'reassign_runtime', payload: { runtimeId } });
        await control.reconcileCommands();
        expect(control.dashboard.get(commandId)).toMatchObject({ status: 'intervention_required', acknowledgement: null,
          diagnostic: { errorCode: 'runtime_target_unavailable' } });
      }
      expect(listDispatchAttemptRecords(paths)).toEqual([]);
      expect(readGoalRecord(paths, goalId)!.approvals).toEqual([]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 600_000);
});
