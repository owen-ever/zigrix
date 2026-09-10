import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildDefaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { resolvePaths } from '../src/state/paths.js';
import { readCanonicalTaskPlan, resolveTaskPlanPath } from '../src/state/task-plans.js';
import { taskIsolationRequired } from '../src/state/task-execution-policy.js';
import { createLocalControlPlane } from '../src/orchestration/local-control-plane.js';
import { createLocalExecutionStore } from '../src/runtime/local-process-adapter.js';

function fixture() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-isolation-policy-'));
  const paths = resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig(path.join(root, 'state'))));
  const control = createLocalControlPlane({ paths });
  const repo = path.join(root, 'repo'); fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
    { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main'); fs.writeFileSync(path.join(repo, 'tracked.txt'), 'base\n'); git('add', 'tracked.txt'); git('commit', '-m', 'fixture');
  const baseSha = git('rev-parse', 'HEAD');
  control.createGoal('policy', 'coordinator');
  const units = [{ id: 'worker', title: 'worker', kind: 'implementation', owner: 'worker', workPackage: 'work', dependsOn: [],
    parallel: false, status: 'pending', dod: 'execute', requiredTests: ['execute'] }];
  const manifest = { schemaVersion: 1, goalId: 'policy', taskId: 'task', unitId: 'worker', repositories: [{ path: repo, baseSha }],
    command: { executable: '/usr/bin/true', kind: 'native', args: [] } };
  return { root, paths, control, repo, git, baseSha, units, manifest };
}

describe('production canonical risk-based isolation', () => {
  for (const scenario of [
    { name: 'simple default', scale: 'simple', isolation: 'auto', parallel: false, isolated: false },
    { name: 'simple explicit isolation', scale: 'simple', isolation: 'required', parallel: false, isolated: true },
    { name: 'normal default', scale: 'normal', isolation: 'auto', parallel: false, isolated: true },
    { name: 'parallel simple', scale: 'simple', isolation: 'auto', parallel: true, isolated: true },
  ] as const) {
    it(scenario.name + ' executes through the real local adapter with exact repository ownership', async () => {
      const f = fixture();
      let runtime: ReturnType<typeof f.control.runtime> | undefined;
      try {
        const policy = { scale: scenario.scale, isolation: scenario.isolation };
        f.control.addTask('policy', 'task', f.units.map(unit => ({ ...unit, parallel: scenario.parallel })), 0, undefined, policy);
        expect(readCanonicalTaskPlan(f.paths, 'policy', 'task')?.executionPolicy).toEqual(policy);
        const before = f.git('worktree', 'list', '--porcelain');
        runtime = f.control.runtime(f.manifest);
        const dispatch = await runtime.start();
        await runtime.waitForExecution();
        const records = createLocalExecutionStore(path.join(f.paths.baseDir, 'local-service', 'executions.jsonl')).recordsForAdapter('local-process');
        expect(records).toHaveLength(1);
        expect(records[0]!.rawResult?.targetStarted).toBe(true);
        expect(records[0]!.result?.status).toBe('succeeded');
        expect(records[0]!.cleanupConfirmed).toBe(true);
        const inspected = f.control.inspect('policy');
        expect(inspected.repositories).toHaveLength(1);
        expect(inspected.worktrees).toHaveLength(scenario.isolated ? 1 : 0);
        expect(dispatch.context.worktrees).toHaveLength(scenario.isolated ? 1 : 0);
        if (scenario.isolated) {
          expect(dispatch.context.worktreeBinding.worktreeId).toBe(inspected.worktrees[0]!.worktreeId);
          expect(inspected.worktrees[0]!.worktreePath).not.toBe(f.repo);
          expect(f.git('worktree', 'list', '--porcelain')).not.toBe(before);
        } else {
          expect(dispatch.context.worktreeBinding.worktreeId).toBeNull();
          expect(dispatch.preparation.worktrees).toEqual([]);
          expect(dispatch.preparation.repositories.repositories[0]).toMatchObject({ worktreeId: null, worktreePath: null, branchName: null });
          expect(fs.existsSync(path.join(f.paths.baseDir, 'runtime-worktrees'))).toBe(false);
          expect(f.git('worktree', 'list', '--porcelain')).toBe(before);
          expect(f.git('branch', '--list')).toBe('* main');
          expect(() => f.control.cleanup(f.repo)).toThrow('worktree_not_found');
          expect(fs.readFileSync(path.join(f.repo, 'tracked.txt'), 'utf8')).toBe('base\n');
          expect(f.git('rev-parse', 'HEAD')).toBe(f.baseSha);
        }
      } finally { await runtime?.waitForExecution(); fs.rmSync(f.root, { recursive: true, force: true }); }
    }, 120_000);
  }

  it('keeps old canonical records isolated, validates policy input, and binds the policy to the Goal plan hash', () => {
    const f = fixture();
    try {
      for (const policy of [{ scale: 'small', isolation: 'auto' }, { scale: 'simple', isolation: 'disabled' }, { scale: 'simple', isolation: 'auto', parallel: false }]) {
        expect(() => f.control.addTask('policy', 'task', f.units, 0, undefined, policy as never)).toThrow();
      }
      expect(f.control.inspect('policy').goal.revision).toBe(0);
      f.control.addTask('policy', 'task', f.units, 0);
      const legacy = readCanonicalTaskPlan(f.paths, 'policy', 'task')!;
      expect(legacy.executionPolicy).toBeUndefined();
      expect(taskIsolationRequired(legacy)).toBe(true);
      const file = resolveTaskPlanPath(f.paths, 'policy', 'task', legacy.executionPlanVersion);
      fs.writeFileSync(file, JSON.stringify({ ...legacy, executionPolicy: { scale: 'simple', isolation: 'auto' } }));
      expect(() => f.control.runtime(f.manifest)).toThrow(/exact content/);
      fs.writeFileSync(file, JSON.stringify(legacy) + '\n');
      expect(f.control.inspect('policy').attempts).toEqual([]);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  it('rejects a direct canonical-service downgrade and isolates independently runnable simple units', async () => {
    const f = fixture();
    try {
      const units = [...f.units, { ...f.units[0]!, id: 'other' }];
      f.control.addTask('policy', 'task', units, 0, undefined, { scale: 'simple', isolation: 'auto' });
      expect(taskIsolationRequired(readCanonicalTaskPlan(f.paths, 'policy', 'task')!)).toBe(true);
      const runtime = f.control.runtime(f.manifest);
      await expect(runtime.service.prepareAndDispatch({ operationId: randomUUID(), goalId: 'policy', taskId: 'task', unitId: 'worker',
        dispatchId: randomUUID(), dispatchGeneration: 1, ownerAgentId: 'worker', adapterId: 'local-process', heartbeatIntervalMs: 10_000,
        repositories: [{ goalId: 'policy', taskId: 'task', path: f.repo, baseSha: f.baseSha, isolationRequired: false }] })).rejects.toThrow('execution_policy_mismatch');
      expect(f.control.inspect('policy').worktrees).toEqual([]);
      expect(f.control.inspect('policy').attempts).toEqual([]);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  it('rejects mutable manifest policy downgrades before creating a dispatch or worktree', () => {
    const f = fixture();
    try {
      f.control.addTask('policy', 'task', f.units, 0, undefined, { scale: 'normal', isolation: 'auto' });
      expect(() => f.control.runtime({ ...f.manifest, executionPolicy: { scale: 'simple', isolation: 'auto' } })).toThrow('execution_policy_mismatch');
      expect(f.control.inspect('policy').attempts).toEqual([]);
      expect(f.control.inspect('policy').worktrees).toEqual([]);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });
});
