import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildDefaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { resolvePaths } from '../src/state/paths.js';
import { createLocalControlPlane } from '../src/orchestration/local-control-plane.js';
import { createLocalExecutionStore } from '../src/runtime/local-process-adapter.js';

describe('native product launch admission', () => {
  it('enforces the platform ownership boundary and executes a supported system-native program with real reap proof', async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-native-admission-'));
    let runtime: ReturnType<ReturnType<typeof createLocalControlPlane>['runtime']> | undefined;
    try {
      const paths = resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig(path.join(root, 'home', '.zigrix'))));
      const control = createLocalControlPlane({ paths });
      control.createGoal('native-admission', 'coordinator');
      control.addTask('native-admission', 'TASK-20260906-005', [{ id: 'worker', title: 'native', kind: 'implementation', owner: 'worker',
        workPackage: 'native', dependsOn: [], parallel: false, status: 'pending', dod: 'native-start', requiredTests: ['native-start'] }], 0);
      const repo = path.join(root, 'repo'); fs.mkdirSync(repo);
      const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
        { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      git('init', '-b', 'main'); fs.writeFileSync(path.join(repo, 'tracked'), 'native\n'); git('add', 'tracked'); git('commit', '-m', 'isolated fixture');
      const compiled = path.join(root, 'worker');
      execFileSync('/usr/bin/c++', ['-std=c++17', fileURLToPath(new URL('./fixtures/local-native-worker.cpp', import.meta.url)), '-o', compiled], { stdio: ['ignore', 'pipe', 'pipe'] });
      const request = { schemaVersion: 1, goalId: 'native-admission', taskId: 'TASK-20260906-005', unitId: 'worker',
        repositories: [{ path: repo, baseSha: git('rev-parse', 'HEAD') }], command: { executable: compiled, kind: 'native', args: ['evidence'] } };
      if (process.platform === 'darwin') {
        expect(() => control.runtime(request)).toThrowError(expect.objectContaining({ code: 'unsafe_invocation' }));
        expect(control.inspect('native-admission').attempts).toEqual([]);
      } else {
        expect(control.runtime(request).adapter.adapterId).toBe('local-process');
      }
      runtime = control.runtime({ ...request, command: { executable: '/usr/bin/true', kind: 'native', args: [] } });
      await runtime.start();
      await runtime.waitForExecution();
      const records = createLocalExecutionStore(path.join(paths.baseDir, 'local-service', 'executions.jsonl')).recordsForAdapter('local-process');
      expect(records).toHaveLength(1);
      expect(records[0].result?.status).toBe('succeeded');
      expect(records[0].rawResult?.targetStarted).toBe(true);
      expect(records[0].cleanupConfirmed).toBe(true);
      expect(records[0].reapEvidence).not.toBeNull();
      expect(control.inspect('native-admission').goal.approvals).toEqual([]);
    } finally {
      await runtime?.waitForExecution();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 600_000);
});
