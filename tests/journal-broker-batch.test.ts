import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess, { type ExecFileSyncOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import { buildDefaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { createLocalControlPlane } from '../src/orchestration/local-control-plane.js';
import { resolveGoalJournalDir, resolveGoalJournalPath, resolveGoalLockPath, resolvePaths } from '../src/state/paths.js';
import { readGoalRecord } from '../src/state/goals.js';
import { MAX_JOURNAL_BATCH_BYTES, MAX_JOURNAL_BATCH_FILES, MAX_MUTATION_JOURNAL_BYTES, MutationCoordinator } from '../src/state/mutation-coordinator.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'journal-batch-'));
  roots.push(root);
  const paths = resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig(path.join(root, 'home', '.zigrix'))));
  const control = createLocalControlPlane({ paths });
  control.createGoal('goal', 'coordinator');
  const commit = (padding = '', coordinator = control.coordinator) => {
    const operationId = randomUUID();
    const revision = readGoalRecord(paths, 'goal')!.revision;
    const actor = control.authority.administrator('goal', 'pause', operationId);
    coordinator.submit({ operationId, goalId: 'goal', allowedOperation: 'pause', expectedGoalRevision: revision, payload: {} }, actor);
    const outcomes = coordinator.drainGoal('goal', goal => ({
      goal: { ...goal, revision: goal.revision + 1, status: 'paused', updatedAt: new Date().toISOString() },
      result: { padding }, event: { type: 'paused' },
    }), operationId);
    expect(outcomes.find(outcome => outcome.operationId === operationId)?.status).toBe('committed');
    return operationId;
  };
  return { root, paths, control, commit, directory: resolveGoalJournalDir(paths, 'goal') };
}
function interceptBatch(fault?: (args: string[], options: ExecFileSyncOptions, run: () => Buffer) => Buffer) {
  const execute = childProcess.execFileSync;
  const batches: string[][] = [];
  const operations: string[] = [];
  vi.spyOn(childProcess, 'execFileSync').mockImplementation(((...args: unknown[]) => {
    const argv = args[1] as string[];
    if (args[0] === '/usr/bin/python3' && argv[3] === String(MAX_MUTATION_JOURNAL_BYTES)
      && ['list', 'read', 'batch_read', 'atomic', 'fsync', 'unlink'].includes(argv[4])) {
      operations.push(argv[4]);
      if (argv[4] === 'batch_read') {
        const options = args[2] as ExecFileSyncOptions;
        const input = options.input as Buffer;
        expect(input.readBigUInt64BE()).toBe(BigInt(input.length - 8));
        batches.push(JSON.parse(input.subarray(8).toString()) as string[]);
        if (fault) return fault(argv, options, () => Reflect.apply(execute, childProcess, args) as Buffer);
      }
    }
    return Reflect.apply(execute, childProcess, args);
  }) as typeof childProcess.execFileSync);
  syncBuiltinESMExports();
  return { batches, operations };
}

it('takes three fresh bounded read passes per recovery instead of launching once per journal', () => {
  const { control, commit } = fixture();
  for (let i = 0; i < 4; i++) commit();
  const observed = interceptBatch();
  control.coordinator.recoverGoal('goal');
  expect(observed.batches.map(names => names.length)).toEqual([5, 5, 5]);
  expect(observed.operations).toEqual(['list', 'batch_read', 'batch_read', 'list', 'batch_read']);
  control.coordinator.recoverGoal('goal');
  expect(observed.batches).toHaveLength(6);
});

it('splits a verification pass at the fixed file-count boundary', () => {
  const { control, commit } = fixture();
  for (let i = 0; i < MAX_JOURNAL_BATCH_FILES; i++) commit();
  const observed = interceptBatch();
  control.coordinator.recoverGoal('goal');
  expect(observed.batches.map(names => names.length)).toEqual([
    MAX_JOURNAL_BATCH_FILES, 1, MAX_JOURNAL_BATCH_FILES, 1, MAX_JOURNAL_BATCH_FILES, 1,
  ]);
  expect(observed.operations.filter(operation => operation === 'read')).toEqual([]);
});

it('bounds aggregate bytes and rereads deferred records through the original reader', () => {
  const { control, commit } = fixture();
  const padding = 'x'.repeat(Math.floor(MAX_JOURNAL_BATCH_BYTES / 2));
  const last = commit(padding);
  commit(padding);
  let deferred = 0;
  const observed = interceptBatch((_args, _options, run) => {
    const output = run();
    const { files } = JSON.parse(output.subarray(8).toString()) as { files: Array<[string, string | null | true]> };
    const bytes = files.reduce((size, [, value]) => size + (typeof value === 'string' ? Buffer.from(value, 'base64').length : 0), 0);
    expect(bytes).toBeLessThanOrEqual(MAX_JOURNAL_BATCH_BYTES);
    deferred += files.filter(([, value]) => value === true).length;
    return output;
  });
  expect(control.coordinator.getOutcome('goal', last)?.result).toEqual({ padding });
  expect(deferred).toBeGreaterThan(0);
  expect(observed.operations.filter(operation => operation === 'read').length).toBe(deferred + 1);
});

it.each(['bytes', 'missing', 'symlink', 'hardlink', 'oversized'] as const)(
  'rejects %s tampering at the batch boundary without publishing journal changes', (kind) => {
    const { root, paths, control, commit } = fixture();
    const operationId = commit();
    const file = resolveGoalJournalPath(paths, 'goal', operationId);
    const indexFile = resolveGoalLockPath(paths, 'goal') + '.journals.json';
    const index = fs.readFileSync(indexFile);
    let armed = true;
    const observed = interceptBatch((_args, _options, run) => {
      if (armed) {
        armed = false;
        if (kind === 'bytes') fs.appendFileSync(file, '\n');
        else if (kind === 'missing') fs.unlinkSync(file);
        else if (kind === 'hardlink') fs.linkSync(file, path.join(root, 'linked'));
        else if (kind === 'symlink') {
          fs.renameSync(file, path.join(root, 'original'));
          fs.symlinkSync(path.join(root, 'original'), file);
        } else {
          const descriptor = fs.openSync(file, 'r+');
          try { fs.ftruncateSync(descriptor, MAX_MUTATION_JOURNAL_BYTES + 1); }
          finally { fs.closeSync(descriptor); }
        }
      }
      return run();
    });
    expect(() => control.coordinator.recoverGoal('goal')).toThrow(expect.objectContaining({ code: 'journal_corrupt' }));
    expect(observed.batches).toHaveLength(1);
    expect(fs.readFileSync(indexFile)).toEqual(index);
    expect(readGoalRecord(paths, 'goal')?.revision).toBe(1);
  },
);

it.each(['replace', 'grow'] as const)('rejects a leaf that changes during the batch read: %s', kind => {
  const { control, commit } = fixture();
  commit();
  const observed = interceptBatch((args, _options, run) => {
    const injection = kind === 'replace'
      ? 'os.rename(leaf,leaf+".displaced"); replacement=os.open(leaf,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600); os.close(replacement)'
      : 'writer=os.open(leaf,os.O_WRONLY); os.ftruncate(writer,budget+1); os.close(writer)';
    const boundary = '     files.append([leaf,True]); continue\n    chunks=[]; total=0';
    expect(args[2]).toContain(boundary);
    args[2] = args[2].replace(boundary, `${boundary}\n    ${injection}`);
    return run();
  });
  expect(() => control.coordinator.recoverGoal('goal')).toThrow(expect.objectContaining({ code: 'journal_corrupt' }));
  expect(observed.batches).toHaveLength(1);
});

it('rejects a persistent parent replacement after the held-descriptor batch', () => {
  const { directory, control, commit } = fixture();
  commit();
  const observed = interceptBatch((_args, _options, run) => {
    const output = run();
    fs.renameSync(directory, directory + '-displaced');
    fs.mkdirSync(directory);
    return output;
  });
  expect(() => control.coordinator.recoverGoal('goal')).toThrow(expect.objectContaining({ code: 'journal_corrupt' }));
  expect(observed.batches).toHaveLength(1);
});

it('does not reuse a history snapshot after the next verification boundary', () => {
  const { paths, control, commit } = fixture();
  const operationId = commit();
  const file = resolveGoalJournalPath(paths, 'goal', operationId);
  let first = true;
  const observed = interceptBatch((_args, _options, run) => {
    const output = run();
    if (first) { first = false; fs.appendFileSync(file, '\n'); }
    return output;
  });
  expect(() => control.coordinator.recoverGoal('goal')).toThrow(expect.objectContaining({ code: 'journal_corrupt' }));
  expect(observed.batches).toHaveLength(2);
});

it('recovers authenticated prepared publication after a crash at the batch boundary', () => {
  const { paths, control, commit } = fixture();
  let preparedCrash = true;
  const crashing = new MutationCoordinator({ paths, actorAuthority: control.authority.actorAuthority,
    sequencingMode: 'canonical', eventSequencer: control.sequencer,
    onCrashPoint: point => { if (point === 'prepared_journal' && preparedCrash) { preparedCrash = false; throw new Error('prepared crash'); } },
  });
  expect(() => commit('', crashing)).toThrow('prepared crash');
  const indexFile = resolveGoalLockPath(paths, 'goal') + '.journals.json';
  const index = fs.readFileSync(indexFile);
  const observed = interceptBatch((_args, _options, run) => { run(); throw new Error('batch crash'); });
  expect(() => control.coordinator.recoverGoal('goal')).toThrow(expect.objectContaining({ code: 'journal_corrupt' }));
  expect(observed.batches).toHaveLength(1);
  expect(fs.readFileSync(indexFile)).toEqual(index);
  vi.restoreAllMocks(); syncBuiltinESMExports();
  const restarted = createLocalControlPlane({ paths });
  restarted.coordinator.recoverGoal('goal');
  expect(readGoalRecord(paths, 'goal')).toMatchObject({ revision: 1, status: 'paused' });
});

it('retains broker and pinned descriptor cleanup failures together', () => {
  const { control, commit } = fixture();
  commit();
  const primary = new Error('batch read failure');
  const cleanup = new Error('batch descriptor close failure');
  const close = fs.closeSync.bind(fs);
  let descriptor: number | undefined;
  interceptBatch((_args, options) => {
    descriptor = (options.stdio as number[])[3];
    throw primary;
  });
  vi.spyOn(fs, 'closeSync').mockImplementation(fd => { if (fd === descriptor) throw cleanup; close(fd); });
  try {
    expect(() => control.coordinator.recoverGoal('goal')).toThrow(expect.objectContaining({
      cause: expect.objectContaining({ code: 'journal_corrupt', cause: primary }),
      errors: expect.arrayContaining([cleanup]),
    }));
    expect(descriptor).toBeDefined();
  } finally {
    vi.restoreAllMocks(); syncBuiltinESMExports();
    if (descriptor !== undefined) close(descriptor);
  }
});
