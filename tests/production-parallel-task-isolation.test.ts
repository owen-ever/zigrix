import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildDefaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { resolvePaths } from '../src/state/paths.js';
import { createLocalControlPlane } from '../src/orchestration/local-control-plane.js';
import { readCanonicalTaskIsolationRequired } from '../src/orchestration/canonical-task-isolation.js';
import { createLocalExecutionStore } from '../src/runtime/local-process-adapter.js';

describe('production parallel Task isolation', () => {
  it('isolates newly parallel simple Tasks without moving an admitted checkout or borrowing its dirty work', async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-parallel-tasks-'));
    const paths = resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig(path.join(root, 'state'))));
    const control = createLocalControlPlane({ paths });
    const repo = path.join(root, 'repo'); fs.mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
      { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    let first: ReturnType<typeof control.runtime> | undefined;
    let second: ReturnType<typeof control.runtime> | undefined;
    try {
      git('init', '-b', 'main'); fs.writeFileSync(path.join(repo, 'tracked.txt'), 'base\n');
      git('add', 'tracked.txt'); git('commit', '-m', 'fixture base');
      const baseSha = git('rev-parse', 'HEAD');
      const source = path.join(root, 'worker-change.txt'); fs.writeFileSync(source, 'first task work\n');
      control.createGoal('parallel-tasks', 'coordinator');
      const units = [{ id: 'worker', title: 'worker', kind: 'implementation', owner: 'worker', workPackage: 'work', dependsOn: [],
        parallel: false, status: 'pending', dod: 'execute', requiredTests: ['execute'] }];
      for (const taskId of ['first', 'second', 'dependent']) control.addTask('parallel-tasks', taskId, units,
        control.inspect('parallel-tasks').goal.revision, undefined, { scale: 'simple', isolation: 'auto' });
      control.edge('parallel-tasks', 'first', 'dependent', control.inspect('parallel-tasks').goal.revision);
      expect(control.inspect('parallel-tasks').goal.dagEdges).toMatchObject([{ prerequisiteTaskId: 'first', dependentTaskId: 'dependent' }]);
      const manifest = { schemaVersion: 1, goalId: 'parallel-tasks', taskId: 'first', unitId: 'worker',
        repositories: [{ path: repo, baseSha }], command: { executable: '/bin/cp', kind: 'native', args: [source, 'tracked.txt'] } };
      first = control.runtime(manifest);
      const firstDispatch = await first.start();
      await first.waitForExecution();
      expect(firstDispatch.context.worktreeBinding.worktreeId).toBeNull();
      expect(fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8')).toBe('first task work\n');
      const beforeSecond = control.inspect('parallel-tasks');
      expect(beforeSecond.goal.taskMemberships.find(task => task.taskId === 'first')!.lifecycle).not.toBe('completed');
      expect(beforeSecond.worktrees).toEqual([]);
      const originalIdentity = fs.statSync(repo, { bigint: true });
      const originalBinding = beforeSecond.repositories[0]!.bindings.find(binding => binding.taskId === 'first');
      expect(readCanonicalTaskIsolationRequired(paths, 'parallel-tasks', 'first')).toBe(false);
      expect(readCanonicalTaskIsolationRequired(paths, 'parallel-tasks', 'second')).toBe(true);
      expect(readCanonicalTaskIsolationRequired(paths, 'parallel-tasks', 'dependent')).toBe(false);
      expect(() => control.runtime({ ...manifest, taskId: 'dependent' })).toThrow(/foreign task ownership/);
      expect(control.inspect('parallel-tasks').attempts.filter(attempt => attempt.taskId === 'dependent')).toEqual([]);

      second = control.runtime({ ...manifest, taskId: 'second', command: { executable: '/usr/bin/true', kind: 'native', args: [] } });
      await expect(second.service.prepareAndDispatch({ operationId: randomUUID(), goalId: 'parallel-tasks', taskId: 'second', unitId: 'worker',
        dispatchId: randomUUID(), dispatchGeneration: 1, ownerAgentId: 'worker', adapterId: 'local-process', heartbeatIntervalMs: 10_000,
        repositories: [{ goalId: 'parallel-tasks', taskId: 'second', path: repo, baseSha, isolationRequired: false }] })).rejects.toThrow('execution_policy_mismatch');
      expect(control.inspect('parallel-tasks').attempts.filter(attempt => attempt.taskId === 'second')).toEqual([]);
      const secondDispatch = await second.start();
      await second.waitForExecution();
      const inspected = control.inspect('parallel-tasks');
      expect(inspected.worktrees).toHaveLength(1);
      const child = inspected.worktrees[0]!;
      expect(child.ownership.taskId).toBe('second');
      expect(secondDispatch.context.worktreeBinding.worktreeId).toBe(child.worktreeId);
      expect(fs.readFileSync(path.join(child.worktreePath, 'tracked.txt'), 'utf8')).toBe('base\n');
      expect(fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8')).toBe('first task work\n');
      expect(fs.statSync(repo, { bigint: true }).ino).toBe(originalIdentity.ino);
      expect(git('rev-parse', 'HEAD')).toBe(baseSha);
      expect(inspected.repositories[0]!.bindings.find(binding => binding.taskId === 'first')).toEqual(originalBinding);
      expect(inspected.repositories[0]!.bindings.find(binding => binding.taskId === 'second')?.checkout).toBeUndefined();
      expect(git('worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree '))).toHaveLength(2);
      expect(readCanonicalTaskIsolationRequired(paths, 'parallel-tasks', 'first')).toBe(false);
      expect(readCanonicalTaskIsolationRequired(paths, 'parallel-tasks', 'second')).toBe(true);
      expect(() => control.runtime(manifest)).not.toThrow(); // The first admission stays checkout even while the other Task is active.
      expect(control.inspect('parallel-tasks').worktrees.some(worktree => worktree.ownership.taskId === 'first')).toBe(false);
      const records = createLocalExecutionStore(path.join(paths.baseDir, 'local-service', 'executions.jsonl')).recordsForAdapter('local-process');
      expect(records).toHaveLength(2);
      for (const record of records) {
        expect(record.rawResult?.targetStarted).toBe(true);
        expect(record.result?.status).toBe('succeeded');
        expect(record.cleanupConfirmed).toBe(true);
      }
    } finally {
      await first?.waitForExecution(); await second?.waitForExecution();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 300_000);
});
