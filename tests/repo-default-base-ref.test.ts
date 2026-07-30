import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { readRoomManifest, writeRoomManifest } from '../src/runtime/rooms/manifest.js';
import {
  BaseRefResolutionError,
  createRoomWorktree,
  repositoryDetails,
} from '../src/runtime/worktree.js';

const cleanups: string[] = [];
afterEach(() => {
  for (const target of cleanups.splice(0)) fs.rmSync(target, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function repository(): { root: string; repo: string; stableSha: string; callerSha: string } {
  const root = fs.mkdtempSync('/tmp/zigrix-default-base-ref-');
  const repo = path.join(root, 'repo');
  cleanups.push(root);
  fs.mkdirSync(repo);
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'test@example.invalid']);
  git(repo, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repo, 'README'), 'initial\n');
  git(repo, ['add', 'README']);
  git(repo, ['commit', '-m', 'initial']);
  const initialSha = git(repo, ['rev-parse', 'HEAD']);

  git(repo, ['checkout', '-b', 'stable']);
  fs.writeFileSync(path.join(repo, 'README'), 'stable\n');
  git(repo, ['commit', '-am', 'stable']);
  const stableSha = git(repo, ['rev-parse', 'HEAD']);

  git(repo, ['checkout', '-b', 'caller', initialSha]);
  fs.writeFileSync(path.join(repo, 'README'), 'caller\n');
  git(repo, ['commit', '-am', 'caller']);
  return { root, repo, stableSha, callerSha: git(repo, ['rev-parse', 'HEAD']) };
}


describe('repository default base ref', () => {
  it('pins the specified base ref instead of the caller checkout', () => {
    const { repo, stableSha, callerSha } = repository();

    const handoff = createRoomWorktree({
      repoPath: repo,
      taskId: 'TASK-DEFAULT',
      roomId: 'room-default',
      baseRef: 'stable',
    });

    expect(git(repo, ['branch', '--show-current'])).toBe('caller');
    expect(callerSha).not.toBe(stableSha);
    expect(handoff.base).toEqual({ ref: 'stable', sha: stableSha });
    expect(git(handoff.worktree.path, ['rev-parse', 'HEAD'])).toBe(stableSha);
  });


  it('rejects a nonexistent base ref before creating a worktree', () => {
    const { root, repo } = repository();
    const worktreePath = path.join(root, 'uncreated-worktree');

    let thrown: unknown;
    try {
      createRoomWorktree({
        repoPath: repo,
        taskId: 'TASK-INVALID',
        roomId: 'room-invalid',
        baseRef: 'missing-base-ref',
        worktreePath,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(BaseRefResolutionError);
    expect(thrown).toMatchObject({ code: 'base_ref_unresolvable', ref: 'missing-base-ref' });
    expect(thrown).toMatchObject({ cause: expect.objectContaining({ message: expect.stringContaining('missing-base-ref') }) });
    expect(fs.existsSync(worktreePath)).toBe(false);
  });

  it('strictly validates repository identity and default base refs', () => {
    expect(() => zigrixConfigSchema.parse({
      ...defaultConfig,
      repositories: { invalid: { defaultBaseRef: 'stable' } },
    })).toThrow(/repository identity/);
    expect(() => zigrixConfigSchema.parse({
      ...defaultConfig,
      repositories: {
        ['a'.repeat(64)]: { defaultBaseRef: 'stable..invalid' },
      },
    })).toThrow(/valid Git ref/);
  });

  it('continues to load manifests created before base refs were recorded', () => {
    const { root, repo, stableSha } = repository();
    const baseDir = path.join(root, 'state');
    fs.mkdirSync(baseDir);
    writeRoomManifest(baseDir, {
      schemaVersion: 1,
      roomId: 'legacy-base',
      taskId: 'TASK-LEGACY',
      leaseEpoch: 1,
      repo: repositoryDetails(repo),
      base: { sha: stableSha },
      worktree: {
        path: path.join(root, 'legacy-worktree'),
        branch: 'zigrix/TASK-LEGACY/legacy-base',
        createdAt: new Date().toISOString(),
      },
    });

    expect(readRoomManifest(baseDir, 'legacy-base')).toMatchObject({
      base: { sha: stableSha },
    });
  });
});
