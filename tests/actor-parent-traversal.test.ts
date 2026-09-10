import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { withFencedFileLock } from '../src/state/actor-context.js';

vi.mock('node:child_process', { spy: true });
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const options = {
  now: () => new Date('2026-09-07T00:00:00.000Z'),
  recoverySafe: () => true,
  busyError: (message: string) => new Error(message),
  unsafeRecoveryError: (message: string) => new Error(message),
};
function root() {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-parent-traversal-'));
  roots.push(directory);
  return directory;
}

it('does not launch a descriptor broker for every ancestor of a fenced lock', () => {
  const directory = root();
  const broker = vi.mocked(execFileSync);
  const calls = (lock: string) => {
    broker.mockClear();
    expect(withFencedFileLock(lock, options, () => 'owned')).toBe('owned');
    return broker.mock.calls.filter(([executable]) => executable === '/usr/bin/python3').length;
  };
  const shallow = calls(path.join(directory, 'shallow', 'state.lock'));
  const deep = calls(path.join(directory, 'one', 'two', 'three', 'four', 'five', 'state.lock'));
  if (process.platform === 'darwin') expect(shallow).toBeGreaterThan(0);
  expect(deep).toBe(shallow);
});

it('rejects a symlink ancestor without creating a lock in the foreign directory', () => {
  const directory = root();
  const foreign = path.join(directory, 'foreign');
  fs.mkdirSync(foreign);
  fs.symlinkSync(foreign, path.join(directory, 'alias'), 'dir');
  const action = vi.fn();
  expect(() => withFencedFileLock(path.join(directory, 'alias', 'child', 'state.lock'), options, action)).toThrow();
  expect(action).not.toHaveBeenCalled();
  expect(fs.readdirSync(foreign)).toEqual([]);
});

it('rejects a parent replaced between descriptor traversal and the final open', () => {
  const directory = root();
  const parent = path.join(directory, 'parent');
  fs.mkdirSync(parent);
  const open = fs.openSync.bind(fs);
  let replaced = false;
  vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
    if (!replaced && String(file) === parent) {
      replaced = true;
      fs.renameSync(parent, parent + '-displaced');
      fs.mkdirSync(parent);
    }
    return open(file, flags, mode);
  });
  const action = vi.fn();
  expect(() => withFencedFileLock(path.join(parent, 'state.lock'), options, action)).toThrow();
  expect(replaced).toBe(true);
  expect(action).not.toHaveBeenCalled();
  expect(fs.readdirSync(parent)).toEqual([]);
});
