import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nodeBin = process.execPath;

function setupOpenClawConfig(tmpBase: string) {
  const openclawHome = path.join(tmpBase, '.openclaw');
  fs.mkdirSync(openclawHome, { recursive: true });
  fs.writeFileSync(path.join(openclawHome, 'openclaw.json'), JSON.stringify({
    agents: {
      list: [
        { id: 'main', default: true },
        { id: 'orch-main', name: 'orch-main', identity: { theme: 'Orchestrator Agent' } },
        { id: 'qa-main', name: 'qa-main', identity: { theme: 'QA Agent' } },
        { id: 'security-z', name: 'security-z', identity: { theme: 'Security Agent' } },
        { id: 'security-a', name: 'security-a', identity: { theme: 'Security Agent' } },
        { id: 'security-excluded', name: 'security-excluded', identity: { theme: 'Security Agent' } },
        { id: 'security-disabled', name: 'security-disabled', identity: { theme: 'Security Agent' } },
      ],
    },
  }));
  return openclawHome;
}

describe('path resolution CLI', () => {
  it('resolves runtime paths by alias and canonical key', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-path-cli-'));
    const openclawHome = setupOpenClawConfig(tmpRoot);
    const projectsBaseDir = path.join(tmpRoot, 'workspace-projects');
    const env = { ...process.env, HOME: tmpRoot, OPENCLAW_HOME: openclawHome };

    execFileSync(nodeBin, ['dist/index.js', 'onboard', '--yes', '--projects-base-dir', projectsBaseDir, '--json'], { cwd: repoRoot, env });

    const tasksDirRaw = execFileSync(nodeBin, ['dist/index.js', 'path', 'get', 'tasksDir', '--json'], { cwd: repoRoot, env, encoding: 'utf8' });
    const tasksDir = JSON.parse(tasksDirRaw) as { canonicalKey: string; value: string };
    expect(tasksDir.canonicalKey).toBe('paths.tasksDir');
    expect(tasksDir.value).toBe(path.join(tmpRoot, '.zigrix', 'tasks'));

    const workspaceRaw = execFileSync(nodeBin, ['dist/index.js', 'path', 'get', 'workspace.projectsBaseDir', '--json'], { cwd: repoRoot, env, encoding: 'utf8' });
    const workspace = JSON.parse(workspaceRaw) as { canonicalKey: string; value: string };
    expect(workspace.canonicalKey).toBe('workspace.projectsBaseDir');
    expect(workspace.value).toBe(path.resolve(projectsBaseDir));

    const allRaw = execFileSync(nodeBin, ['dist/index.js', 'path', 'list', '--json'], { cwd: repoRoot, env, encoding: 'utf8' });
    const all = JSON.parse(allRaw) as { values: Record<string, string> };
    expect(all.values['paths.tasksDir']).toBe(path.join(tmpRoot, '.zigrix', 'tasks'));
    expect(all.values['workspace.projectsBaseDir']).toBe(path.resolve(projectsBaseDir));
  });

  it('returns resolved paths and stable typed task command envelopes', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-task-paths-'));
    const openclawHome = setupOpenClawConfig(tmpRoot);
    const env = { ...process.env, HOME: tmpRoot, OPENCLAW_HOME: openclawHome };
    const taskId = 'DEV-20260713-001';

    execFileSync(nodeBin, ['dist/index.js', 'onboard', '--yes', '--json'], { cwd: repoRoot, env });
    execFileSync(nodeBin, [
      'dist/index.js', 'agent', 'exclude', 'security-excluded', '--json',
    ], { cwd: repoRoot, env });
    execFileSync(nodeBin, [
      'dist/index.js', 'agent', 'disable', 'security-disabled', '--json',
    ], { cwd: repoRoot, env });

    const createdRaw = execFileSync(nodeBin, [
      'dist/index.js',
      'task',
      'create',
      '--task-id',
      taskId,
      '--command-id',
      'create-path-task',
      '--title',
      'Path-aware task',
      '--description',
      'check resolved path outputs',
      '--required-agent',
      'qa-main',
      '--required-agent',
      'security-z',
      '--required-agent',
      'security-excluded',
      '--required-agent',
      'security-a',
      '--required-agent',
      'security-disabled',
      '--json',
    ], { cwd: repoRoot, env, encoding: 'utf8' });
    const created = JSON.parse(createdRaw) as {
      ok: boolean;
      snapshot: {
        taskId: string;
        projectDir: string;
        revision: number;
        reviewPolicy: {
          qa: { required: boolean; agentId: string | null };
          security: { required: boolean; agentIds: string[] };
        };
      };
      specPath: string;
      metaPath: string;
    };
    expect(created.ok).toBe(true);
    expect(created.snapshot.taskId).toBe(taskId);
    expect(created.specPath).toBe(path.join(tmpRoot, '.zigrix', 'tasks', `${taskId}.md`));
    expect(fs.existsSync(created.metaPath)).toBe(true);
    expect(created.snapshot.projectDir).toBe(path.join(tmpRoot, '.zigrix', 'workspace'));
    expect(created.snapshot.reviewPolicy).toEqual({
      qa: { required: true, agentId: 'qa-main' },
      security: { required: true, agentIds: ['security-a', 'security-z'] },
    });

    const statusRaw = execFileSync(nodeBin, ['dist/index.js', 'task', 'status', taskId, '--json'], { cwd: repoRoot, env, encoding: 'utf8' });
    const status = JSON.parse(statusRaw) as {
      specPath: string;
      metaPath: string;
      revision: number;
      reviewPolicy: {
        qa: { required: boolean; agentId: string | null };
        security: { required: boolean; agentIds: string[] };
      };
    };
    expect(status.specPath).toBe(created.specPath);
    expect(status.metaPath).toBe(created.metaPath);
    expect(status.revision).toBe(0);
    expect(status.reviewPolicy).toEqual(created.snapshot.reviewPolicy);

    const missing = spawnSync(nodeBin, [
      'dist/index.js',
      'task',
      'block-request',
      'DEV-20260713-999',
      '--command-id',
      'request-missing-task',
      '--reason',
      'user_cancelled',
      '--json',
    ], { cwd: repoRoot, env, encoding: 'utf8' });
    expect(missing.status).toBe(4);
    expect(missing.stderr).toBe('');
    expect(JSON.parse(missing.stdout)).toMatchObject({
      ok: false,
      snapshotUnchanged: true,
      error: { code: 'task_not_found' },
    });

    const missingProgress = spawnSync(nodeBin, [
      'dist/index.js',
      'task',
      'progress',
      '--task-id',
      'DEV-20260713-998',
      '--actor',
      'qa-main',
      '--message',
      'missing task',
      '--json',
    ], { cwd: repoRoot, env, encoding: 'utf8' });
    expect(missingProgress.status).toBe(4);
    expect(missingProgress.stderr).toBe('');
    expect(JSON.parse(missingProgress.stdout)).toMatchObject({
      ok: false,
      outcome: 'rejected',
      snapshotUnchanged: true,
      error: { code: 'task_not_found' },
    });

    const requestRaw = execFileSync(nodeBin, [
      'dist/index.js',
      'task',
      'block-request',
      taskId,
      '--command-id',
      'request-path-task-cancel',
      '--reason',
      'user_cancelled',
      '--json',
    ], { cwd: repoRoot, env, encoding: 'utf8' });
    const request = JSON.parse(requestRaw) as {
      ok: boolean;
      snapshot: { status: string; revision: number };
      receipt: { revisionBefore: number; revisionAfter: number };
    };
    expect(request.ok).toBe(true);
    expect(request.snapshot.status).toBe('OPEN');
    expect(request.snapshot.revision).toBe(0);
    expect(request.receipt.revisionBefore).toBe(0);
    expect(request.receipt.revisionAfter).toBe(0);

    const healthyCheck = spawnSync(
      nodeBin,
      ['dist/index.js', 'state', 'check', '--json'],
      { cwd: repoRoot, env, encoding: 'utf8' },
    );
    expect(healthyCheck.status).toBe(0);
    expect(healthyCheck.stderr).toBe('');
    expect(JSON.parse(healthyCheck.stdout)).toMatchObject({
      ok: true,
      taskCount: 1,
      failedCount: 0,
    });

    fs.writeFileSync(path.join(tmpRoot, '.zigrix', 'index.json'), '{invalid index', 'utf8');
    const failedCheck = spawnSync(
      nodeBin,
      ['dist/index.js', 'state', 'check', '--json'],
      { cwd: repoRoot, env, encoding: 'utf8' },
    );
    expect(failedCheck.status).toBe(5);
    expect(failedCheck.stderr).toBe('');
    expect(JSON.parse(failedCheck.stdout)).toMatchObject({
      ok: false,
      taskCount: 1,
      failedCount: 1,
      checks: [{ taskId, ok: true }],
      index: { ok: false },
    });
  });
});
