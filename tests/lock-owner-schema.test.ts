import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { resolvePaths, type ZigrixPaths } from '../src/state/paths.js';
import { acquireCreateLock, acquireTaskLock, taskStorePaths } from '../src/state/task-store.js';

function makePaths(): ZigrixPaths {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-lock-owner-'));
  return resolvePaths(zigrixConfigSchema.parse({
    ...structuredClone(defaultConfig),
    paths: {
      baseDir,
      tasksDir: path.join(baseDir, 'tasks'),
      evidenceDir: path.join(baseDir, 'evidence'),
      promptsDir: path.join(baseDir, 'prompts'),
      eventsFile: path.join(baseDir, 'tasks.jsonl'),
      indexFile: path.join(baseDir, 'index.json'),
      runsDir: path.join(baseDir, 'runs'),
      rulesDir: path.join(baseDir, 'rules'),
    },
  }));
}

function writeOwner(lockPath: string, owner: Record<string, unknown>): void {
  fs.mkdirSync(lockPath, { recursive: true });
  fs.writeFileSync(path.join(lockPath, 'owner.json'), `${JSON.stringify(owner)}\n`);
}

function oldOwner(operationId: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    host: os.hostname(),
    pid: process.pid,
    operationId,
    acquiredAt: new Date().toISOString(),
  };
}

describe('lock owner schema', () => {
  it('accepts legacy owners and writes valid optional process identity extensions', () => {
    const paths = makePaths();
    const taskId = 'TASK-20260730-OWNER';
    const lockPath = taskStorePaths(paths, taskId).lock;

    writeOwner(lockPath, oldOwner('legacy-owner'));
    expect(() => acquireTaskLock(paths, taskId, 'must-not-steal-legacy')).toThrow(/Lock is busy/);
    fs.rmSync(lockPath, { recursive: true });

    const lock = acquireTaskLock(paths, taskId, 'extended-owner');
    const owner = JSON.parse(fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8')) as Record<string, unknown>;
    expect(owner).toMatchObject({
      schemaVersion: 1,
      host: os.hostname(),
      pid: process.pid,
      operationId: 'extended-owner',
    });
    expect(typeof owner.acquiredAt).toBe('string');
    expect(Object.keys(owner)).toEqual([
      'schemaVersion', 'host', 'pid', 'operationId', 'acquiredAt',
      ...('bootId' in owner ? ['bootId'] : []),
      ...('pidStartTime' in owner ? ['pidStartTime'] : []),
    ]);
    expect(owner.bootId === undefined || typeof owner.bootId === 'string').toBe(true);
    expect(owner.pidStartTime === undefined || typeof owner.pidStartTime === 'string').toBe(true);
    expect(() => acquireTaskLock(paths, taskId, 'must-not-steal-extended')).toThrow(/Lock is busy/);
    lock.release();
  });

  it('reclaims a torn legacy owner prefix but preserves complete legacy owner compatibility', () => {
    const paths = makePaths();
    const taskId = 'TASK-20260730-TORN-LEGACY';
    const lockPath = taskStorePaths(paths, taskId).lock;
    const stale = new Date(Date.now() - 10 * 60 * 1000);

    fs.mkdirSync(lockPath, { recursive: true });
    fs.writeFileSync(path.join(lockPath, 'owner.json'), '{"schemaVersion":1,"host":');
    fs.utimesSync(path.join(lockPath, 'owner.json'), stale, stale);
    fs.utimesSync(lockPath, stale, stale);
    const reclaimedTorn = acquireTaskLock(paths, taskId, 'reclaimed-torn');
    reclaimedTorn.release();

    writeOwner(lockPath, oldOwner('complete-legacy-owner'));
    fs.utimesSync(path.join(lockPath, 'owner.json'), stale, stale);
    fs.utimesSync(lockPath, stale, stale);
    expect(() => acquireTaskLock(paths, taskId, 'must-not-steal-complete-legacy')).toThrow(/Lock is busy/);
  });

  it('does not reclaim symbolic-link or non-regular owner files', () => {
    const paths = makePaths();
    const taskId = 'TASK-20260730-UNSUPPORTED-OWNER';
    const lockPath = taskStorePaths(paths, taskId).lock;
    fs.mkdirSync(lockPath, { recursive: true });
    const target = path.join(paths.baseDir, 'owner-target.json');
    fs.writeFileSync(target, JSON.stringify(oldOwner('link-target')));
    fs.symlinkSync(target, path.join(lockPath, 'owner.json'));
    expect(() => acquireTaskLock(paths, taskId, 'must-not-steal-symlink')).toThrow(/Lock is busy/);

    fs.rmSync(lockPath, { recursive: true, force: true });
    fs.mkdirSync(path.join(lockPath, 'owner.json'), { recursive: true });
    expect(() => acquireTaskLock(paths, taskId, 'must-not-steal-directory')).toThrow(/Lock is busy/);
  });

  it.runIf(process.platform === 'linux' || process.platform === 'darwin')('reclaims a live reused pid whose start time differs', () => {
    const paths = makePaths();
    const taskId = 'TASK-20260730-PID-REUSE';
    const lockPath = taskStorePaths(paths, taskId).lock;

    writeOwner(lockPath, { ...oldOwner('reused-pid'), pidStartTime: 'different-process-start-time' });
    const replacement = acquireTaskLock(paths, taskId, 'replacement-owner');
    expect(JSON.parse(fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8'))).toMatchObject({ operationId: 'replacement-owner' });
    replacement.release();
  });

  it('keeps task and create lock acquisition paths usable', () => {
    const paths = makePaths();
    const create = acquireCreateLock(paths, 'create-lock-owner');
    create.release();
    const task = acquireTaskLock(paths, 'TASK-20260730-PATHS', 'task-lock-owner');
    task.release();
  });
});
