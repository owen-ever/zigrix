import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import type { GoalRecord } from '../src/state/goals.js';
import type { RepositoryRecord, WorktreeRecord } from '../src/state/worktrees.js';
import type { DispatchAttemptRecord } from '../src/state/dispatch-attempts.js';
import { buildNativeWorker, executeNativeTest } from './helpers/native-worker.js';

type Inspection = { goal: GoalRecord; attempts: DispatchAttemptRecord[]; worktrees: WorktreeRecord[]; repositories: RepositoryRecord[] };

describe('production local Goal lifecycle through CLI', () => {
  it('enforces the Task DAG and real worker/QA approval gates, then preserves dirty work and safely cleans both repositories', async () => {
    if (await executeNativeTest(import.meta.url)) return;
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-real-flow-'));
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    const evidenceFile = path.join(process.env.ZIGRIX_TEST_EVIDENCE_DIR ?? path.dirname(root), path.basename(root) + '.cli.jsonl');
    const record = (value: unknown) => {
      const descriptor = fs.openSync(evidenceFile, 'a', 0o600);
      try { fs.writeSync(descriptor, JSON.stringify(value) + '\n'); fs.fsyncSync(descriptor); }
      finally { fs.closeSync(descriptor); }
    };
    record({ root, kind: 'fixture_started' });
    console.log('Real CLI evidence: ' + evidenceFile);
    const entrypoint = fileURLToPath(new URL('../src/index.ts', import.meta.url));
    const worker = buildNativeWorker(root);
    const cli = async (args: string[], success = true): Promise<unknown> => {
      record({ args, kind: 'command_started' });
      const result = await new Promise<{ status: number | null; error: Error | null; stdout: string; stderr: string }>((resolve) => {
        execFile(process.execPath, ['--import', 'tsx', entrypoint, 'goal', ...args, '--json'], {
          encoding: 'utf8', timeout: 600_000, maxBuffer: 16 * 1024 * 1024,
          env: { ...process.env, HOME: home, NODE_ENV: 'test' },
        }, (error, stdout, stderr) => resolve({ status: error === null ? 0 : typeof error.code === 'number' ? error.code : null, error, stdout, stderr }));
      });
      record({ args, kind: 'command_finished', status: result.status, stdout: result.stdout, stderr: result.stderr });
      if (result.status === null) throw result.error;
      if (success) expect(result.status, result.stderr).toBe(0);
      else expect(result.status, result.stdout).not.toBe(0);
      return result.stdout.trim() ? JSON.parse(result.stdout) : null;
    };
    const git = (cwd: string, args: string[]) => {
      const result = spawnSync('/usr/bin/git', ['-c', 'user.name=Zigrix Fixture', '-c', 'user.email=fixture@example.test', ...args], {
        cwd, encoding: 'utf8', env: { ...process.env, HOME: home },
      });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    let completed = false;
    try {
      const repositories = ['one', 'two'].map((name) => {
        const directory = path.join(root, name);
        fs.mkdirSync(directory);
        git(directory, ['init', '-b', 'main']);
        fs.writeFileSync(path.join(directory, 'tracked.txt'), 'canonical\n');
        git(directory, ['add', 'tracked.txt']);
        git(directory, ['commit', '-m', 'isolated fixture base']);
        return { path: directory, baseSha: git(directory, ['rev-parse', 'HEAD']) };
      });
      const goalId = 'production-real-flow';
      await cli(['create', goalId, '--coordinator', 'local-coordinator']);
      const inspect = async () => await cli(['inspect', goalId]) as Inspection;
      const taskId = 'TASK-20260906-001';
      const successorId = 'TASK-20260906-002';
      const units = ['worker', 'qa'].map((id) => ({ id, title: id, kind: id === 'qa' ? 'verification' : 'implementation',
        owner: id, workPackage: 'repository-check', dependsOn: id === 'qa' ? ['worker'] : [], parallel: false,
        status: 'pending', dod: id + '-repository-check', requiredTests: ['repository-input'] }));
      const unitsFile = path.join(root, 'units.json');
      fs.writeFileSync(unitsFile, JSON.stringify(units));
      for (const id of [taskId, successorId]) {
        await cli(['add-task', goalId, id, '--units', unitsFile, '--expected-revision', String((await inspect()).goal.revision)]);
      }
      await cli(['add-edge', goalId, taskId, successorId, '--expected-revision', String((await inspect()).goal.revision)]);
      expect((await inspect()).goal.dagEdges).toMatchObject([{ prerequisiteTaskId: taskId, dependentTaskId: successorId }]);
      const run = async (id: string, unitId: string, success = true) => {
        const manifestFile = path.join(root, id + '-' + unitId + '-run.json');
        fs.writeFileSync(manifestFile, JSON.stringify({ schemaVersion: 1, goalId, taskId: id, unitId, repositories,
          command: { executable: worker, args: ['evidence'], kind: 'native', timeoutMs: 30_000 }, evidenceOutput: 'stdout_json' }));
        return await cli(['run', manifestFile], success) as { attempt: DispatchAttemptRecord; error?: { code: string; location?: string } };
      };
      expect((await run(successorId, 'worker', false)).error).toMatchObject({ code: 'invalid_canonical', location: 'canonicalDispatch.dependencySnapshot' });
      expect((await inspect()).attempts.filter((attempt) => attempt.taskId === successorId)).toEqual([]);
      expect((await run(taskId, 'worker')).attempt.result!.evidenceRefs).toHaveLength(1);
      expect(await cli(['verify', goalId, taskId, '--expected-revision', String((await inspect()).goal.revision)], false)).toMatchObject({ eligible: false });
      expect((await inspect()).goal.approvals).toEqual([]);
      expect((await run(taskId, 'qa')).attempt.result!.evidenceRefs).toHaveLength(1);
      const verified = await cli(['verify', goalId, taskId, '--expected-revision', String((await inspect()).goal.revision)]) as { eligible: boolean };
      expect(verified.eligible).toBe(true);
      const proposed = await cli(['propose', goalId, taskId, '--expected-revision', String((await inspect()).goal.revision)]) as { operationId: string };
      expect((await run(successorId, 'worker', false)).error).toMatchObject({ code: 'invalid_canonical', location: 'canonicalDispatch.dependencySnapshot' });
      expect((await inspect()).attempts.filter((attempt) => attempt.taskId === successorId)).toEqual([]);
      expect((await inspect()).goal.approvals).toEqual([]);
      await cli(['approve', goalId, taskId, '--proposal', proposed.operationId, '--expected-revision', String((await inspect()).goal.revision)], false);
      await cli(['approve', goalId, taskId, '--proposal', proposed.operationId, '--expected-revision', String((await inspect()).goal.revision), '--yes']);
      expect((await inspect()).goal.status).toBe('open');
      expect((await run(successorId, 'worker')).attempt.result!.evidenceRefs).toHaveLength(1);
      expect((await run(successorId, 'qa')).attempt.result!.evidenceRefs).toHaveLength(1);
      const successorProposal = await cli(['propose', goalId, successorId, '--expected-revision', String((await inspect()).goal.revision)]) as { operationId: string };
      await cli(['approve', goalId, successorId, '--proposal', successorProposal.operationId, '--expected-revision', String((await inspect()).goal.revision), '--yes']);
      const approved = await inspect();
      expect(approved.goal.status).toBe('completed');
      expect(approved.goal.approvals).toHaveLength(2);
      expect(approved.worktrees).toHaveLength(4);
      const dirty = approved.worktrees[0]!;
      const retainedFile = path.join(dirty.worktreePath, 'operator-work.txt');
      fs.writeFileSync(retainedFile, 'preserve this work\n');
      expect(await cli(['cleanup', dirty.worktreeId, '--yes'], false)).toMatchObject({ status: 'cleanup_blocked' });
      expect(fs.readFileSync(retainedFile, 'utf8')).toBe('preserve this work\n');
      fs.unlinkSync(retainedFile); // Explicit fixture operator resolution, never automatic Git cleanup.
      for (const worktree of approved.worktrees) {
        const result = await cli(['cleanup', worktree.worktreeId, '--yes']) as { status: string };
        expect(result.status).toBe('cleaned');
        expect(fs.existsSync(worktree.worktreePath)).toBe(false);
        const repository = approved.repositories.find((candidate) => candidate.repositoryId === worktree.ownership.repositoryId)!;
        expect(git(repository.gitTopLevel, ['show-ref', '--verify', 'refs/heads/' + worktree.branchName])).toContain(worktree.headSha);
      }
      expect((await inspect()).worktrees.every((worktree) => worktree.lifecycle === 'cleaned')).toBe(true);
      completed = true;
    } finally {
      record({ kind: 'fixture_finished', completed });
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 1_800_000);
});
