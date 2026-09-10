import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { GoalRecord } from '../src/state/goals.js';
import type { CanonicalTaskPlanRecord } from '../src/state/task-plans.js';
import type { RepositoryRecord, WorktreeRecord } from '../src/state/worktrees.js';
import type { DispatchAttemptRecord } from '../src/state/dispatch-attempts.js';
import { buildNativeWorker, executeNativeTest } from './helpers/native-worker.js';

type Inspection = { goal: GoalRecord; attempts: DispatchAttemptRecord[]; worktrees: WorktreeRecord[]; repositories: RepositoryRecord[]; taskPlans: CanonicalTaskPlanRecord[] };

describe('risk policy and dirty dependent QA through the production CLI', () => {
  it('executes all four policies, preserves tracked/untracked worker output for QA, and retains ownership, conflict and cleanup blockers', async () => {
    if (await executeNativeTest(import.meta.url)) return;
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-policy-cli-'));
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const evidenceFile = path.join(process.env.ZIGRIX_TEST_EVIDENCE_DIR ?? path.dirname(root), path.basename(root) + '.cli.jsonl');
    const record = (value: unknown) => {
      const descriptor = fs.openSync(evidenceFile, 'a', 0o600);
      try { fs.writeSync(descriptor, JSON.stringify(value) + '\n'); fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
    };
    const entrypoint = fileURLToPath(new URL('../src/index.ts', import.meta.url));
    const worker = buildNativeWorker(root);
    console.log('B1 CLI evidence: ' + evidenceFile);
    const cli = async (args: string[], success = true) => {
      record({ kind: 'command_started', args });
      const result = await new Promise<{ status: number | null; stdout: string; stderr: string; error: Error | null }>(resolve => {
        execFile(process.execPath, ['--import', 'tsx', entrypoint, 'goal', ...args, '--json'], {
          encoding: 'utf8', timeout: 600_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, HOME: home, NODE_ENV: 'test' },
        }, (error, stdout, stderr) => resolve({ status: error === null ? 0 : typeof error.code === 'number' ? error.code : null, stdout, stderr, error }));
      });
      record({ kind: 'command_finished', args, ...result, error: result.error?.message ?? null });
      if (result.status === null) throw result.error;
      if (success) expect(result.status, result.stdout + '\n' + result.stderr).toBe(0);
      else expect(result.status, result.stdout + '\n' + result.stderr).not.toBe(0);
      return result.stdout.trim() ? JSON.parse(result.stdout) : null;
    };
    const git = (cwd: string, args: string[], input?: string) => execFileSync('/usr/bin/git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
      { cwd, input, encoding: 'utf8', env: { ...process.env, HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    let completed = false;
    try {
      for (const scenario of [
        { id: 'simple', scale: 'simple', isolation: 'auto', parallel: false, isolated: false },
        { id: 'explicit', scale: 'simple', isolation: 'required', parallel: false, isolated: true },
        { id: 'normal', scale: 'normal', isolation: 'auto', parallel: false, isolated: true },
        { id: 'parallel', scale: 'simple', isolation: 'auto', parallel: true, isolated: true },
      ]) {
        const goalId = 'policy-' + scenario.id;
        const taskId = 'TASK-' + scenario.id;
        const repositories = ['one', 'two'].map(name => {
          const directory = path.join(root, scenario.id + '-' + name); fs.mkdirSync(directory);
          git(directory, ['init', '-b', 'main']); fs.writeFileSync(path.join(directory, 'tracked.txt'), 'canonical\n');
          git(directory, ['add', 'tracked.txt']); git(directory, ['commit', '-m', 'fixture base']);
          return { path: directory, baseSha: git(directory, ['rev-parse', 'HEAD']) };
        });
        const registrations = repositories.map(repo => git(repo.path, ['worktree', 'list', '--porcelain']));
        const units = ['worker', 'qa'].map(id => ({ id, title: id, kind: id === 'qa' ? 'verification' : 'implementation', owner: id,
          workPackage: 'edit', dependsOn: id === 'qa' ? ['worker'] : [], parallel: scenario.parallel && id === 'worker', status: 'pending',
          dod: id + '-change', requiredTests: ['worker-change'] }));
        const unitsFile = path.join(root, goalId + '-units.json'); fs.writeFileSync(unitsFile, JSON.stringify(units));
        await cli(['create', goalId, '--coordinator', 'coordinator']);
        await cli(['add-task', goalId, taskId, '--units', unitsFile, '--scale', scenario.scale, '--isolation', scenario.isolation, '--expected-revision', '0']);
        const inspect = async () => await cli(['inspect', goalId]) as Inspection;
        expect((await inspect()).taskPlans[0]!.executionPolicy).toEqual({ scale: scenario.scale, isolation: scenario.isolation });
        const run = async (unitId: string, success = true, targetGoal = goalId, targetTask = taskId) => {
          const manifestFile = path.join(root, targetGoal + '-' + unitId + '.json');
          fs.writeFileSync(manifestFile, JSON.stringify({ schemaVersion: 1, goalId: targetGoal, taskId: targetTask, unitId, repositories,
            repositoryPath: repositories[1]!.path, command: { executable: worker, kind: 'native', args: ['evidence'],
              env: { ZIGRIX_DIRTY_QA_FIXTURE: '1' } }, evidenceOutput: 'stdout_json' }));
          return await cli(['run', manifestFile], success) as { attempt: DispatchAttemptRecord; error?: { code: string }; dispatch: { context: { worktreeBinding: { worktreeId: string | null } } } };
        };
        const workerResult = await run('worker');
        expect(workerResult.attempt.status).toBe('success');
        const afterWorker = await inspect();
        expect(afterWorker.worktrees).toHaveLength(scenario.isolated ? 2 : 0);
        const executionPaths = scenario.isolated ? afterWorker.worktrees.map(worktree => worktree.worktreePath) : repositories.map(repo => repo.path);
        const dirtySnapshots = executionPaths.map(directory => {
          expect(fs.readFileSync(path.join(directory, 'tracked.txt'), 'utf8')).toBe('worker change\n');
          expect(fs.readFileSync(path.join(directory, 'worker-output.txt'), 'utf8')).toBe('owned untracked work\n');
          expect(git(directory, ['status', '--porcelain=v1'])).toContain('M tracked.txt');
          return git(directory, ['status', '--porcelain=v1']);
        });
        // Manufacture only index conflict entries, then explicitly resolve those fixture entries.
        // No commit/stash/reset/merge-abort and no modification of worker output is needed for QA.
        const conflictPath = executionPaths[0]!;
        const blob = git(conflictPath, ['rev-parse', 'HEAD:tracked.txt']);
        git(conflictPath, ['update-index', '--index-info'], `0 ${'0'.repeat(40)}\ttracked.txt\n100644 ${blob} 1\ttracked.txt\n100644 ${blob} 2\ttracked.txt\n100644 ${blob} 3\ttracked.txt\n`);
        expect(git(conflictPath, ['ls-files', '--unmerged'])).not.toBe('');
        expect((await run('qa', false)).error).toBeDefined();
        expect((await inspect()).attempts.filter(attempt => attempt.unitId === 'qa')).toEqual([]);
        git(conflictPath, ['update-index', '--index-info'], `0 ${'0'.repeat(40)}\ttracked.txt\n100644 ${blob}\ttracked.txt\n`);
        expect(git(conflictPath, ['ls-files', '--unmerged'])).toBe('');
        expect((await run('qa')).attempt.status).toBe('success');
        for (const [index, directory] of executionPaths.entries()) {
          expect(git(directory, ['status', '--porcelain=v1'])).toBe(dirtySnapshots[index]);
          expect(fs.readFileSync(path.join(directory, 'tracked.txt'), 'utf8')).toBe('worker change\n');
          expect(fs.readFileSync(path.join(directory, 'worker-output.txt'), 'utf8')).toBe('owned untracked work\n');
        }
        if (!scenario.isolated) {
          expect(workerResult.dispatch.context.worktreeBinding.worktreeId).toBeNull();
          for (const [index, repo] of repositories.entries()) {
            expect(git(repo.path, ['worktree', 'list', '--porcelain'])).toBe(registrations[index]);
            expect(git(repo.path, ['branch', '--list'])).toBe('* main');
          }
          const foreignGoal = 'foreign-checkout';
          await cli(['create', foreignGoal, '--coordinator', 'coordinator']);
          await cli(['add-task', foreignGoal, 'foreign-task', '--units', unitsFile, '--scale', 'simple', '--expected-revision', '0']);
          expect((await run('worker', false, foreignGoal, 'foreign-task')).error).toBeDefined();
          const foreign = await cli(['inspect', foreignGoal]) as Inspection;
          expect(foreign.attempts).toEqual([]); expect(foreign.worktrees).toEqual([]); expect(foreign.repositories).toEqual([]);
        }
        const beforeApproval = await inspect();
        const proposal = await cli(['propose', goalId, taskId, '--expected-revision', String(beforeApproval.goal.revision)]) as { operationId: string };
        await cli(['approve', goalId, taskId, '--proposal', proposal.operationId, '--expected-revision', String((await inspect()).goal.revision), '--yes']);
        const approved = await inspect(); expect(approved.goal.status).toBe('completed');
        if (scenario.isolated) {
          for (const worktree of approved.worktrees) {
            expect(await cli(['cleanup', worktree.worktreeId, '--yes'], false)).toMatchObject({ status: 'cleanup_blocked' });
            expect(fs.readFileSync(path.join(worktree.worktreePath, 'tracked.txt'), 'utf8')).toBe('worker change\n');
          }
          for (const repo of repositories) expect(fs.readFileSync(path.join(repo.path, 'tracked.txt'), 'utf8')).toBe('canonical\n');
        } else {
          await cli(['cleanup', approved.repositories[0]!.repositoryId, '--yes'], false);
          for (const repo of repositories) {
            expect(fs.existsSync(repo.path)).toBe(true);
            expect(git(repo.path, ['rev-parse', 'HEAD'])).toBe(repo.baseSha);
            expect(fs.readFileSync(path.join(repo.path, 'tracked.txt'), 'utf8')).toBe('worker change\n');
          }
        }
        record({ kind: 'scenario_verified', ...scenario, executionPaths, dirtySnapshots });
      }
      completed = true;
    } finally { record({ kind: 'fixture_finished', completed }); fs.rmSync(root, { recursive: true, force: true }); }
  }, 1_800_000);
});
