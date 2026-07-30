import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { readRoomManifest, writeRoomManifest } from '../src/runtime/rooms/manifest.js';
import { classifyWorktreeOrphans, cleanupRoomWorktree, createRoomWorktree, repositoryDetails } from '../src/runtime/worktree.js';

const cleanups: string[] = [];
afterEach(() => { for (const target of cleanups.splice(0)) fs.rmSync(target, { recursive: true, force: true }); });

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function repository(): string {
  const root = fs.mkdtempSync('/tmp/zigrix-worktree-');
  const repo = path.join(root, 'repo');
  cleanups.push(root);
  fs.mkdirSync(repo);
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'test@example.invalid']);
  git(repo, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repo, 'README'), 'base\n');
  git(repo, ['add', 'README']);
  git(repo, ['commit', '-m', 'base']);
  return repo;
}

describe('room worktrees', () => {
  it('pins a room worktree to the base SHA and isolates parallel rooms', () => {
    const repo = repository();
    const base = git(repo, ['rev-parse', 'HEAD']);
    const a = createRoomWorktree({ repoPath: repo, taskId: 'TASK-1', roomId: 'room-a' });
    const b = createRoomWorktree({ repoPath: repo, taskId: 'TASK-1', roomId: 'room-b' });
    const commonDir = git(repo, ['rev-parse', '--git-common-dir']);
    expect(a.repo.identity).toBe(crypto.createHash('sha256').update(fs.realpathSync(path.resolve(repo, commonDir))).digest('hex'));
    expect(a.worktree.path).toBe(path.join(path.dirname(fs.realpathSync(repo)), '.zigrix-worktrees', a.repo.identity.slice(0, 16), 'TASK-1', 'room-a'));
    expect(a.worktree.path.startsWith(`${repo}${path.sep}`)).toBe(false);
    expect(git(repo, ['status', '--porcelain'])).toBe('');
    expect(a.base.sha).toBe(base);
    expect(a.worktree.branch).toBe('zigrix/TASK-1/room-a');
    expect(git(a.worktree.path, ['rev-parse', 'HEAD'])).toBe(base);
    expect(b.worktree.path).not.toBe(a.worktree.path);
    fs.writeFileSync(path.join(a.worktree.path, 'room-a'), 'only a');
    expect(fs.existsSync(path.join(b.worktree.path, 'room-a'))).toBe(false);
  });

  it('refuses dirty cleanup, removes clean worktrees, and classifies only orphan mismatches', () => {
    const repo = repository();
    const handoff = createRoomWorktree({ repoPath: repo, taskId: 'TASK-2', roomId: 'room-a' });
    const expected = { branch: handoff.worktree.branch, identity: handoff.repo.identity };
    fs.writeFileSync(path.join(handoff.worktree.path, 'dirty'), 'x');
    expect(cleanupRoomWorktree(repo, handoff.worktree.path, expected)).toBe(false);
    fs.rmSync(path.join(handoff.worktree.path, 'dirty'));
    expect(cleanupRoomWorktree(repo, handoff.worktree.path, expected)).toBe(true);
    const other = createRoomWorktree({ repoPath: repo, taskId: 'TASK-2', roomId: 'room-b' });
    expect(classifyWorktreeOrphans(repo, [
      { roomId: 'room-a', worktree: { path: handoff.worktree.path } },
    ])).toEqual(expect.arrayContaining([
      { kind: 'orphan_manifest', path: handoff.worktree.path, roomId: 'room-a' },
      { kind: 'orphan_worktree', path: other.worktree.path },
    ]));
  });
  it('refuses foreign or mismatched worktrees before cleanup', () => {
    const repo = repository();
    const handoff = createRoomWorktree({ repoPath: repo, taskId: 'TASK-4', roomId: 'room-a' });
    const foreignLinked = path.join(path.dirname(repo), 'foreign-linked');
    cleanups.push(foreignLinked);
    git(repo, ['worktree', 'add', '-b', 'unmanaged', foreignLinked]);
    expect(cleanupRoomWorktree(repo, foreignLinked, {
      branch: handoff.worktree.branch,
      identity: handoff.repo.identity,
    })).toBe(false);
    expect(fs.existsSync(foreignLinked)).toBe(true);
    expect(cleanupRoomWorktree(repo, handoff.worktree.path, {
      branch: handoff.worktree.branch,
      identity: 'wrong-identity',
    })).toBe(false);
    expect(fs.existsSync(handoff.worktree.path)).toBe(true);
    expect(() => createRoomWorktree({
      repoPath: repo,
      taskId: 'TASK-4',
      roomId: 'room-b',
      worktreePath: path.join(repo, 'nested-worktree'),
    })).toThrow('Explicit worktree path must be outside existing checkouts');

    const foreignRepo = repository();
    expect(() => createRoomWorktree({
      repoPath: repo,
      taskId: 'TASK-4',
      roomId: 'room-b',
      worktreePath: foreignRepo,
    })).toThrow('Explicit worktree path must be outside existing checkouts');
  });

  it('persists validated W2 fields while retaining W1 manifests', () => {
    const baseDir = fs.mkdtempSync('/tmp/zigrix-manifest-');
    cleanups.push(baseDir);
    const repo = repository();
    const details = repositoryDetails(repo);
    writeRoomManifest(baseDir, { schemaVersion: 1, roomId: 'legacy', taskId: 'TASK-3', leaseEpoch: 1 });
    writeRoomManifest(baseDir, {
      schemaVersion: 1, roomId: 'room-a', taskId: 'TASK-3', leaseEpoch: 1,
      repo: details, base: { sha: git(repo, ['rev-parse', 'HEAD']), ref: 'HEAD' },
      worktree: { path: '/tmp/room-a', branch: 'zigrix/TASK-3/room-a', createdAt: new Date().toISOString() },
    });
    expect(readRoomManifest(baseDir, 'legacy')).toMatchObject({ taskId: 'TASK-3' });
    expect(readRoomManifest(baseDir, 'room-a')).toMatchObject({ repo: details });
  });

  it('propagates non-absence failures while resolving an existing room branch', () => {
    const repo = repository();
    const base = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['pack-refs', '--all']);
    fs.writeFileSync(path.join(repo, '.git', 'refs', 'heads', 'master'), `${base}\n`);
    fs.chmodSync(path.join(repo, '.git', 'packed-refs'), 0o000);
    expect(() => createRoomWorktree({ repoPath: repo, taskId: 'TASK-5', roomId: 'room-a', baseRef: base })).toThrow(/packed-refs/);
  });
});
