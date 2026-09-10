import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { buildDefaultConfig } from '../src/config/defaults.js';
import type { ZigrixConfig } from '../src/config/schema.js';
import {
  authorityWitnessPath,
  commitCanonicalAuthorityCutover,
  readAuthorityMarker,
  recordCanonicalBusinessMutation,
  rollbackCanonicalAuthority,
} from '../src/state/authority.js';
import { EventSequencer } from '../src/state/event-sequencer.js';
import { appendCanonicalEvent, appendLegacyEventV1, loadEvents } from '../src/state/events.js';
import { ensureBaseState, resolvePaths, type ZigrixPaths } from '../src/state/paths.js';
import { canonicalExecutionPlanHash } from '../src/state/verify.js';
import {
  applyStalePolicy,
  createTask,
  bindOrchestratorSession,
  loadTask,
  initializeLegacyState,
  listTaskEvents,
  listTasks,
  nextTaskId,
  rebuildIndex,
  recordTaskProgress,
  resetLegacyState,
  resolveTaskPaths,
  saveTask,
  updateTaskStatus,
  type ZigrixTask,
} from '../src/state/tasks.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function harness(prefix: string): ZigrixPaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const paths = resolvePaths(buildDefaultConfig(path.join(root, 'state')) as unknown as ZigrixConfig);
  ensureBaseState(paths);
  return paths;
}

function cliHarness(prefix: string): { paths: ZigrixPaths; env: NodeJS.ProcessEnv } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const paths = resolvePaths(buildDefaultConfig(path.join(root, 'state')) as unknown as ZigrixConfig);
  ensureBaseState(paths);
  const configHome = path.join(root, '.zigrix');
  fs.mkdirSync(configHome, { recursive: true });
  fs.writeFileSync(
    path.join(configHome, 'zigrix.config.json'),
    `${JSON.stringify(buildDefaultConfig(paths.baseDir), null, 2)}\n`,
    'utf8',
  );
  return { paths, env: { ...process.env, HOME: root } };
}

function task(title = 'Legacy task'): ZigrixTask {
  return {
    taskId: 'DEV-20260713-001',
    title,
    description: 'Compatibility projection',
    scale: 'normal',
    status: 'IN_PROGRESS',
    createdAt: '2026-07-13T00:00:00.000Z',
    updatedAt: '2026-07-13T00:00:00.000Z',
    requiredAgents: [],
    workerSessions: {},
  };
}

function cutover(paths: ZigrixPaths): void {
  commitCanonicalAuthorityCutover(paths, {
    expectedAuthorityGeneration: 0,
    expectedEpoch: null,
    expectedBusinessMutationGeneration: 0,
    epoch: 'epoch-1',
    sourceGeneration: 'a'.repeat(64),
    committedGeneration: 'b'.repeat(64),
    manifestPath: 'snapshots/migration-epoch-1/manifest.json',
    manifestHash: 'c'.repeat(64),
    cutoverAt: '2026-07-13T00:01:00.000Z',
  });
}

function corruptAuthority(paths: ZigrixPaths): void {
  fs.writeFileSync(paths.authorityMarkerFile, '{"schemaVersion":999,"authority":"legacy"}\n', 'utf8');
}

function legacyContents(paths: ZigrixPaths): { task: string; events: string; index: string } {
  return {
    task: fs.readFileSync(path.join(paths.tasksDir, 'DEV-20260713-001.meta.json'), 'utf8'),
    events: fs.readFileSync(paths.eventsFile, 'utf8'),
    index: fs.readFileSync(paths.indexFile, 'utf8'),
  };
}

function expectLegacyContents(paths: ZigrixPaths, expected: ReturnType<typeof legacyContents>): void {
  expect(legacyContents(paths)).toEqual(expected);
}

type ChildMutationResult = { ok: true; generation: number } | { ok: false; error: string };

function spawnBusinessMutation(
  paths: ZigrixPaths,
  expectedAuthorityGeneration: number,
): { ready: Promise<void>; start: () => void; done: Promise<ChildMutationResult> } {
  const moduleUrl = pathToFileURL(path.resolve('src/state/authority.ts')).href;
  const source = `
    const { recordCanonicalBusinessMutation } = await import(process.env.AUTHORITY_MODULE);
    process.stdout.write('ready\\n');
    await new Promise((resolve) => process.stdin.once('data', resolve));
    try {
      const marker = recordCanonicalBusinessMutation(
        JSON.parse(process.env.ZIGRIX_PATHS),
        Number(process.env.EXPECTED_GENERATION),
      );
      process.stdout.write(JSON.stringify({ ok: true, generation: marker.authorityGeneration }) + '\\n');
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }) + '\\n');
    }
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', source], {
    env: {
      ...process.env,
      AUTHORITY_MODULE: moduleUrl,
      ZIGRIX_PATHS: JSON.stringify(paths),
      EXPECTED_GENERATION: String(expectedAuthorityGeneration),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
  const ready = new Promise<void>((resolve, reject) => {
    const onData = (chunk: string): void => {
      if (!chunk.includes('ready')) return;
      child.stdout.off('data', onData);
      resolve();
    };
    child.stdout.on('data', onData);
    child.once('error', reject);
  });
  const done = new Promise<ChildMutationResult>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code !== 0) {
        reject(new Error(`business mutation child exited ${code}: ${stderr}`));
        return;
      }
      const result = stdout.split(/\r?\n/).find((line) => line.startsWith('{'));
      if (!result) {
        reject(new Error(`business mutation child returned no result: ${stdout} ${stderr}`));
        return;
      }
      resolve(JSON.parse(result) as ChildMutationResult);
    });
  });
  return { ready, start: () => child.stdin.end('start\n'), done };
}

function spawnRollback(
  paths: ZigrixPaths,
): { ready: Promise<void>; start: () => void; done: Promise<ChildMutationResult> } {
  const moduleUrl = pathToFileURL(path.resolve('src/state/authority.ts')).href;
  const source = `
    const { rollbackCanonicalAuthority } = await import(process.env.AUTHORITY_MODULE);
    process.stdout.write('ready\\n');
    await new Promise((resolve) => process.stdin.once('data', resolve));
    try {
      const marker = rollbackCanonicalAuthority(JSON.parse(process.env.ZIGRIX_PATHS), {
        expectedAuthorityGeneration: 1,
        expectedEpoch: 'epoch-1',
        expectedBusinessMutationGeneration: 0,
        rolledBackAt: '2026-07-13T00:02:00.000Z',
      });
      process.stdout.write(JSON.stringify({ ok: true, generation: marker.authorityGeneration }) + '\\n');
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }) + '\\n');
    }
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', source], {
    env: {
      ...process.env,
      AUTHORITY_MODULE: moduleUrl,
      ZIGRIX_PATHS: JSON.stringify(paths),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
  const ready = new Promise<void>((resolve, reject) => {
    const onData = (chunk: string): void => {
      if (!chunk.includes('ready')) return;
      child.stdout.off('data', onData);
      resolve();
    };
    child.stdout.on('data', onData);
    child.once('error', reject);
  });
  const done = new Promise<ChildMutationResult>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code !== 0) {
        reject(new Error(`rollback child exited ${code}: ${stderr}`));
        return;
      }
      const result = stdout.split(/\r?\n/).find((line) => line.startsWith('{'));
      if (!result) {
        reject(new Error(`rollback child returned no result: ${stdout} ${stderr}`));
        return;
      }
      resolve(JSON.parse(result) as ChildMutationResult);
    });
  });
  return { ready, start: () => child.stdin.end('start\n'), done };
}

describe('authority cutover compatibility boundaries', () => {
  it('preserves absent-marker and explicit rolled-back legacy task/event/index writes', () => {
    const paths = harness('zigrix-authority-legacy-');
    const projection = task();
    saveTask(paths, projection);
    appendLegacyEventV1(paths.eventsFile, { event: 'projection_created', taskId: projection.taskId });
    rebuildIndex(paths);

    cutover(paths);
    rollbackCanonicalAuthority(paths, {
      expectedAuthorityGeneration: 1,
      expectedEpoch: 'epoch-1',
      expectedBusinessMutationGeneration: 0,
      rolledBackAt: '2026-07-13T00:02:00.000Z',
    });
    projection.status = 'BLOCKED';
    saveTask(paths, projection);
    appendLegacyEventV1(paths.eventsFile, { event: 'projection_updated', taskId: projection.taskId });
    rebuildIndex(paths);

    expect(loadTask(paths, projection.taskId)?.status).toBe('BLOCKED');
    expect(loadEvents(paths.eventsFile).map((event) => event.event)).toEqual([
      'task_saved',
      'projection_created',
      'task_saved',
      'projection_updated',
    ]);
  });
  it('rejects a forged nonzero rollback boundary after canonical business mutation', () => {
    const paths = harness('zigrix-authority-forged-rollback-');
    cutover(paths);
    recordCanonicalBusinessMutation(paths, 1);

    expect(() => rollbackCanonicalAuthority(paths, {
      expectedAuthorityGeneration: 2,
      expectedEpoch: 'epoch-1',
      expectedBusinessMutationGeneration: 1,
      rolledBackAt: '2026-07-13T00:02:00.000Z',
    } as unknown as Parameters<typeof rollbackCanonicalAuthority>[1])).toThrow(/rollback_boundary_passed/);
    expect(readAuthorityMarker(paths)).toMatchObject({
      state: 'canonical',
      marker: { authorityGeneration: 2, businessMutationGeneration: 1 },
    });
  });

  it.each([
    ['canonical', (paths: ZigrixPaths) => cutover(paths), /^legacy_write_rejected:/],
    ['corrupt', (paths: ZigrixPaths) => corruptAuthority(paths), /^corrupt_canonical:/],
  ] as const)('rejects every task mutator and index rebuild under %s authority without partial writes', (_name, setAuthority, errorPattern) => {
    const paths = harness(`zigrix-authority-mutators-${_name}-`);
    saveTask(paths, task());
    appendLegacyEventV1(paths.eventsFile, { event: 'legacy_visible', taskId: 'DEV-20260713-001' });
    rebuildIndex(paths);
    setAuthority(paths);
    const before = legacyContents(paths);

    const mutations: Array<() => unknown> = [
      () => saveTask(paths, task('Rejected replacement')),
      () => updateTaskStatus(paths, 'DEV-20260713-001', 'BLOCKED'),
      () => bindOrchestratorSession(paths, {
        taskId: 'DEV-20260713-001',
        agentId: 'orchestrator',
        sessionKey: 'agent:orchestrator:subagent:session-1',
      }),
      () => recordTaskProgress(paths, {
        taskId: 'DEV-20260713-001',
        actor: 'worker',
        message: 'must not append',
      }),
      () => applyStalePolicy(paths, -1),
      () => rebuildIndex(paths),
    ];

    for (const mutate of mutations) {
      expect(mutate).toThrow(errorPattern);
      expectLegacyContents(paths, before);
    }
  });

  it('preserves reads and the canonical event bridge after marker-last cutover', () => {
    const paths = harness('zigrix-authority-canonical-read-');
    saveTask(paths, task());
    appendLegacyEventV1(paths.eventsFile, { event: 'legacy_visible', taskId: 'DEV-20260713-001' });
    cutover(paths);

    expect(loadTask(paths, 'DEV-20260713-001')?.title).toBe('Legacy task');
    expect(loadEvents(paths.eventsFile)).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'legacy_visible' }),
    ]));
    const canonical = appendCanonicalEvent(new EventSequencer(paths), {
      operationId: 'canonical-after-cutover',
      plannedGoal: null,
      event: { event: 'canonical_still_available' },
    });
    expect(canonical).toMatchObject({ eventId: '1', payload: { event: 'canonical_still_available' } });
  });

  it.each([
    ['canonical', (paths: ZigrixPaths) => cutover(paths), /legacy_write_rejected/],
    ['corrupt', (paths: ZigrixPaths) => corruptAuthority(paths), /corrupt_canonical/],
  ] as const)('reset --yes rejects %s authority before deleting legacy state', (_name, setAuthority, errorPattern) => {
    const { paths, env } = cliHarness(`zigrix-reset-authority-${_name}-`);
    saveTask(paths, task());
    appendLegacyEventV1(paths.eventsFile, { event: 'legacy_visible', taskId: 'DEV-20260713-001' });
    setAuthority(paths);
    const before = legacyContents(paths);

    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts', 'reset', 'state', '--yes', '--json'], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
    });

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(errorPattern);
    expectLegacyContents(paths, before);
  });

  it('keeps read-only discovery side-effect free when legacy state is absent', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-task-readonly-missing-'));
    const paths = resolvePaths(
      buildDefaultConfig(path.join(root, 'state')) as unknown as ZigrixConfig,
    );

    expect(listTasks(paths)).toEqual([]);
    expect(nextTaskId(paths)).toMatch(/^DEV-\d{8}-001$/);
    expect(fs.existsSync(paths.baseDir)).toBe(false);
  });

  it('rejects invalid task IDs, prefixes, and a symlinked task root before external mutation', () => {
    const paths = harness('zigrix-task-path-boundary-');
    expect(() => resolveTaskPaths(paths, '../outside')).toThrow(/invalid taskId/);
    expect(() => loadTask(paths, 'DEV-20260713-001/../../outside')).toThrow(/invalid taskId/);
    expect(() => updateTaskStatus(paths, '../outside', 'BLOCKED')).toThrow(/invalid taskId/);
    expect(() => listTaskEvents(paths, '../outside')).toThrow(/invalid taskId/);
    expect(() => appendLegacyEventV1(
      paths.eventsFile,
      { event: 'invalid', taskId: '../outside' },
    )).toThrow(/taskId must match/);
    expect(() => createTask(paths, {
      title: 'Invalid prefix',
      description: 'must fail',
      prefix: '../DEV',
    })).toThrow(/invalid task prefix/);

    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-task-external-'));
    fs.rmSync(paths.tasksDir, { recursive: true });
    fs.symlinkSync(external, paths.tasksDir, 'dir');
    expect(() => saveTask(paths, task())).toThrow(/symlink/);
    expect(fs.readdirSync(external)).toEqual([]);
  });

  it('rejects forged legacy targets and intermediate symlinks before initialization or reset', () => {
    const paths = harness('zigrix-legacy-target-containment-');
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-legacy-target-external-'));
    const sentinel = path.join(external, 'sentinel');
    fs.writeFileSync(sentinel, 'keep\n', 'utf8');

    const forgedIndex = { ...paths, indexFile: path.join(external, 'index.json') };
    expect(() => initializeLegacyState(forgedIndex)).toThrow(/contained under legacy authority baseDir/);
    expect(fs.existsSync(path.join(external, 'index.json'))).toBe(false);
    const canonicalIndex = { ...paths, indexFile: paths.eventSequencerStateFile };
    expect(() => initializeLegacyState(canonicalIndex)).toThrow(/overlaps protected authority\/canonical state/);

    const forgedReset = { ...paths, evidenceDir: external };
    expect(() => resetLegacyState(forgedReset)).toThrow(/contained under legacy authority baseDir/);
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('keep\n');

    const intermediate = path.join(paths.baseDir, 'intermediate');
    fs.symlinkSync(external, intermediate, 'dir');
    const symlinked = { ...paths, evidenceDir: path.join(intermediate, 'evidence') };
    expect(() => initializeLegacyState(symlinked)).toThrow(/symlink component/);
    expect(() => resetLegacyState(symlinked)).toThrow(/symlink component/);
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('keep\n');
    const eventLink = path.join(paths.baseDir, 'event-link');
    fs.symlinkSync(external, eventLink, 'dir');
    expect(() => appendLegacyEventV1(
      path.join(eventLink, 'tasks.jsonl'),
      { event: 'must_not_escape' },
    )).toThrow(/symlink component before canonicalization/);
    expect(fs.existsSync(path.join(external, 'tasks.jsonl'))).toBe(false);
  });

  it('case-folds canonical and protected target aliases before any write', () => {
    const paths = harness('zigrix-case-alias-');
    expect(() => appendLegacyEventV1(
      path.join(paths.baseDir, 'EVENT-SEQUENCER', 'events.jsonl'),
      { event: 'case_alias' },
    )).toThrow(/canonical events must be appended/);

    expect(() => initializeLegacyState({
      ...paths,
      tasksDir: path.join(paths.baseDir, 'GOALS', 'legacy-tasks'),
    })).toThrow(/overlaps protected authority\/canonical state/);
    expect(() => rebuildIndex({
      ...paths,
      indexFile: path.join(paths.baseDir, 'EVENT-SEQUENCER', 'state.json'),
    })).toThrow(/overlaps protected authority\/canonical state/);
  });

  it('rejects pairwise aliases and overlap among writable legacy targets', () => {
    const paths = harness('zigrix-pairwise-alias-');
    expect(() => rebuildIndex({ ...paths, indexFile: paths.eventsFile })).toThrow(
      /writable legacy targets overlap: eventsFile and indexFile/,
    );
    expect(() => rebuildIndex({
      ...paths,
      indexFile: path.join(paths.baseDir, 'TASKS.JSONL'),
    })).toThrow(/writable legacy targets overlap: eventsFile and indexFile/);
    expect(() => initializeLegacyState({
      ...paths,
      evidenceDir: path.join(paths.tasksDir, 'evidence'),
    })).toThrow(/writable legacy targets overlap: tasksDir and evidenceDir/);
  });

  it('JSON-roundtrips events and tasks before durable commit', () => {
    const paths = harness('zigrix-json-roundtrip-');

    expect(() => appendLegacyEventV1(paths.eventsFile, {
      event: 'date_payload',
      payload: new Date('2026-07-13T00:00:00.000Z') as unknown as Record<string, unknown>,
    })).toThrow(/event payload must be an object/);
    expect(() => appendLegacyEventV1(paths.eventsFile, {
      event: 'custom_payload',
      payload: { toJSON: () => 'poisoned' },
    })).toThrow(/event payload must be an object/);
    expect(() => appendLegacyEventV1(paths.eventsFile, {
      event: 'root_to_json',
      toJSON: () => 'not-an-event-object',
    })).toThrow(/event must serialize to an object/);
    expect(() => appendLegacyEventV1(paths.eventsFile, {
      event: 'root_injects_canonical_shape',
      toJSON: () => ({ event: 'injected', eventId: '1', payload: {} }),
    })).toThrow(/canonical events must be appended/);
    expect(() => appendLegacyEventV1(paths.eventsFile, {
      event: 'root_injects_canonical_kind',
      toJSON: () => ({ event: 'injected', kind: 'event', payload: {} }),
    })).toThrow(/canonical events must be appended/);
    expect(fs.existsSync(paths.eventsFile)).toBe(false);

    const poisonedTask = task('Poisoned task');
    poisonedTask.workerSessions = {
      toJSON: () => [],
    };
    expect(() => saveTask(paths, poisonedTask)).toThrow(/workerSessions must be an object/);
    expect(fs.existsSync(paths.eventsFile)).toBe(false);
    const rootPoisonedTask = Object.assign(task('Root poisoned task'), {
      toJSON: () => 'not-a-task-object',
    });
    expect(() => saveTask(paths, rootPoisonedTask)).toThrow(/task must serialize to an object/);
    const validObjectPoisonedTask = Object.assign(task('Valid object poisoned task'), {
      toJSON: () => ({
        ...task('Serialized replacement'),
        updatedAt: '2026-07-13T00:00:00.000Z',
      }),
    });
    expect(() => saveTask(paths, validObjectPoisonedTask)).toThrow(
      /serialized updatedAt must equal committedAt/,
    );
    expect(fs.existsSync(paths.eventsFile)).toBe(false);
  });

  it('ignores unrelated ancestor lock namespaces during legacy append', () => {
    const ancestor = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-unrelated-lock-'));
    fs.mkdirSync(path.join(ancestor, 'locks'));
    const exactRoot = path.join(ancestor, 'application-state');
    fs.mkdirSync(exactRoot, { recursive: true });
    const eventsFile = path.join(exactRoot, 'custom-events.jsonl');

    expect(appendLegacyEventV1(eventsFile, { event: 'unrelated_lock_ignored' })).toMatchObject({
      event: 'unrelated_lock_ignored',
    });
    expect(loadEvents(eventsFile)).toMatchObject([{ event: 'unrelated_lock_ignored' }]);
  });
  it('rejects symlink-plus-dotdot aliases for event, index, initialization, and reset targets', () => {
    const paths = harness('zigrix-symlink-dotdot-');
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-symlink-dotdot-external-'));
    const link = path.join(paths.baseDir, 'escape-link');
    fs.symlinkSync(external, link, 'dir');

    const aliasedEvents = `${link}${path.sep}..${path.sep}tasks.jsonl`;
    expect(() => appendLegacyEventV1(aliasedEvents, { event: 'escape' })).toThrow(
      /symlink component before canonicalization/,
    );

    const aliasedIndex = { ...paths, indexFile: `${link}${path.sep}..${path.sep}index.json` };
    expect(() => rebuildIndex(aliasedIndex)).toThrow(/symlink component before canonicalization/);
    expect(() => initializeLegacyState(aliasedIndex)).toThrow(/symlink component before canonicalization/);

    const aliasedReset = { ...paths, evidenceDir: `${link}${path.sep}..${path.sep}evidence` };
    expect(() => resetLegacyState(aliasedReset)).toThrow(/symlink component before canonicalization/);
  });

  it.each(['canonical', 'corrupt'] as const)(
    'rejects a nested legacy event scope beneath a %s outer authority root',
    (authority) => {
      const paths = harness(`zigrix-nested-event-${authority}-`);
      if (authority === 'canonical') cutover(paths);
      else corruptAuthority(paths);
      const nested = path.join(paths.eventSequencerDir, 'tasks.jsonl');
      fs.mkdirSync(path.dirname(nested), { recursive: true });

      expect(() => appendLegacyEventV1(nested, { event: 'nested_escape' })).toThrow(
        authority === 'canonical' ? /legacy_write_rejected/ : /corrupt_canonical/,
      );
      expect(fs.existsSync(nested)).toBe(false);
    },
  );

  it('distinguishes absent logs from dangling final and parent symlinks', () => {
    const paths = harness('zigrix-event-read-path-shapes-');
    expect(loadEvents(paths.eventsFile)).toEqual([]);

    fs.symlinkSync(path.join(paths.baseDir, 'missing-events'), paths.eventsFile);
    expect(() => loadEvents(paths.eventsFile)).toThrow(/symlink component|non-symlink file/);
    fs.rmSync(paths.eventsFile);

    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-event-read-parent-'));
    const parentLink = path.join(paths.baseDir, 'parent-link');
    fs.symlinkSync(external, parentLink, 'dir');
    expect(() => loadEvents(path.join(parentLink, 'tasks.jsonl'))).toThrow(
      /symlink component before canonicalization/,
    );
  });

  it('fsyncs the real parent directory when the first replay event creates tasks.jsonl', () => {
    const paths = harness('zigrix-first-event-durability-');
    const descriptorPaths = new Map<number, string>();
    const originalOpen = fs.openSync;
    const originalFsync = fs.fsyncSync;
    const originalWrite = fs.writeFileSync;
    const synced: string[] = [];
    fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
      const descriptor = originalOpen(...args);
      descriptorPaths.set(descriptor, path.resolve(String(args[0])));
      return descriptor;
    }) as typeof fs.openSync;
    fs.fsyncSync = ((descriptor: number) => {
      synced.push(descriptorPaths.get(descriptor) ?? '');
      return originalFsync(descriptor);
    }) as typeof fs.fsyncSync;
    fs.writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
      const target = typeof args[0] === 'number'
        ? descriptorPaths.get(args[0]) ?? ''
        : path.resolve(String(args[0]));
      if (path.basename(target).includes('DEV-20260713-001.meta.json')) {
        throw new Error('injected first projection failure');
      }
      return originalWrite(...args);
    }) as typeof fs.writeFileSync;
    try {
      expect(() => saveTask(paths, task('First durable commit'))).toThrow(
        /injected first projection failure/,
      );
    } finally {
      fs.openSync = originalOpen;
      fs.fsyncSync = originalFsync;
      fs.writeFileSync = originalWrite;
    }

    expect(synced).toContain(path.resolve(paths.eventsFile));
    expect(synced).toContain(path.resolve(paths.baseDir));
    expect(synced.lastIndexOf(path.resolve(paths.baseDir))).toBeGreaterThan(
      synced.indexOf(path.resolve(paths.eventsFile)),
    );
    expect(loadTask(paths, 'DEV-20260713-001')).toMatchObject({
      title: 'First durable commit',
    });
  });

  it('validates complete task shape and filename identity for preferred and legacy reads', () => {
    const paths = harness('zigrix-task-complete-shape-');
    const preferred = path.join(paths.tasksDir, 'DEV-20260713-001.meta.json');
    fs.writeFileSync(preferred, '{}\n', 'utf8');
    expect(() => loadTask(paths, 'DEV-20260713-001')).toThrow(
      new RegExp(`invalid task JSON at ${preferred.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: taskId`),
    );
    fs.writeFileSync(preferred, `${JSON.stringify({ ...task(), requiredAgents: 'qa' })}\n`, 'utf8');
    expect(() => loadTask(paths, 'DEV-20260713-001')).toThrow(
      new RegExp(`invalid task JSON at ${preferred.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: requiredAgents`),
    );

    fs.writeFileSync(preferred, `${JSON.stringify({ ...task(), taskId: 'TEST-20260713-001' })}\n`, 'utf8');
    expect(() => loadTask(paths, 'DEV-20260713-001')).toThrow(/does not match filename taskId/);

    fs.rmSync(preferred);
    const legacy = path.join(paths.tasksDir, 'DEV-20260713-001.json');
    fs.writeFileSync(legacy, `${JSON.stringify({ ...task(), workerSessions: [] })}\n`, 'utf8');
    expect(() => loadTask(paths, 'DEV-20260713-001')).toThrow(
      new RegExp(`invalid task JSON at ${legacy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: workerSessions`),
    );
  });

  it('accepts legacy execution units without requiredTests but rejects malformed timestamps', () => {
    const paths = harness('zigrix-task-compatibility-shape-');
    const preferred = path.join(paths.tasksDir, 'DEV-20260713-001.meta.json');
    const compatible = {
      ...task(),
      executionUnits: [{
        id: 'U1',
        title: 'legacy unit',
        kind: 'implementation',
        owner: 'worker',
        workPackage: 'implementation',
        dependsOn: [],
        parallel: false,
        status: 'OPEN',
        dod: 'done',
      }],
    };
    fs.writeFileSync(preferred, `${JSON.stringify(compatible)}\n`, 'utf8');
    expect(loadTask(paths, compatible.taskId)?.executionUnits?.[0]).not.toHaveProperty('requiredTests');
    expect(canonicalExecutionPlanHash(compatible as ZigrixTask, ['U1'])).toBeNull();

    fs.writeFileSync(preferred, `${JSON.stringify({ ...compatible, updatedAt: 'not-a-date' })}\n`, 'utf8');
    expect(() => loadTask(paths, compatible.taskId)).toThrow(/updatedAt must be a canonical ISO timestamp/);

    fs.writeFileSync(preferred, `${JSON.stringify({
      ...compatible,
      createdAt: '2026-07-13T00:01:00.000Z',
      updatedAt: '2026-07-13T00:00:00.000Z',
    })}\n`, 'utf8');
    expect(() => loadTask(paths, compatible.taskId)).toThrow(/updatedAt must not precede createdAt/);

    fs.writeFileSync(preferred, `${JSON.stringify({
      ...compatible,
      executionUnits: [{ ...compatible.executionUnits[0], requiredTests: [] }],
    })}\n`, 'utf8');
    expect(() => loadTask(paths, compatible.taskId)).toThrow(/requiredTests must not be empty/);

    fs.rmSync(preferred);
    const legacy = path.join(paths.tasksDir, 'DEV-20260713-001.json');
    fs.writeFileSync(legacy, `${JSON.stringify({ ...compatible, createdAt: '2026-07-13' })}\n`, 'utf8');
    expect(() => loadTask(paths, compatible.taskId)).toThrow(/createdAt must be a canonical ISO timestamp/);
  });

  it('rebuilds task, spec, and index projections from a successful public save commit', () => {
    const paths = harness('zigrix-save-replay-');
    const saved = saveTask(paths, task('Replayable save'));
    const resolved = resolveTaskPaths(paths, saved.taskId);
    fs.rmSync(resolved.metaPath);
    fs.rmSync(resolved.specPath);
    fs.rmSync(paths.indexFile);

    rebuildIndex(paths);

    expect(loadTask(paths, saved.taskId)).toMatchObject({ title: 'Replayable save' });
    expect(fs.readFileSync(resolved.specPath, 'utf8')).toContain('Replayable save');
    expect(JSON.parse(fs.readFileSync(paths.indexFile, 'utf8'))).toMatchObject({
      taskSummaries: { [saved.taskId]: { title: 'Replayable save' } },
    });
  });

  it.each(['write', 'fsync'] as const)('recovers initial spec publication after an interrupted %s', (boundary) => {
    const paths = harness('zigrix-spec-publication-replay-');
    const originalWrite = fs.writeFileSync;
    const originalFsync = fs.fsyncSync;
    const openedPaths = new Map<number, string>();
    const originalOpen = fs.openSync;
    fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
      const descriptor = originalOpen(...args);
      openedPaths.set(descriptor, path.resolve(String(args[0])));
      return descriptor;
    }) as typeof fs.openSync;
    fs.writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
      const target = typeof args[0] === 'number' ? openedPaths.get(args[0]) ?? '' : String(args[0]);
      if (boundary === 'write' && path.basename(target).includes('DEV-20260713-001.md')) {
        throw new Error('injected spec write');
      }
      return originalWrite(...args);
    }) as typeof fs.writeFileSync;
    fs.fsyncSync = ((descriptor: number) => {
      const target = openedPaths.get(descriptor) ?? '';
      if (boundary === 'fsync' && path.basename(target).includes('DEV-20260713-001.md')) {
        throw new Error('injected spec fsync');
      }
      return originalFsync(descriptor);
    }) as typeof fs.fsyncSync;
    try {
      expect(() => saveTask(paths, task('Recoverable spec'))).toThrow(new RegExp(`injected spec ${boundary}`));
    } finally {
      fs.openSync = originalOpen;
      fs.writeFileSync = originalWrite;
      fs.fsyncSync = originalFsync;
    }

    const spec = resolveTaskPaths(paths, 'DEV-20260713-001').specPath;
    expect(fs.existsSync(spec)).toBe(false);
    rebuildIndex(paths);
    expect(fs.readFileSync(spec, 'utf8')).toContain('Recoverable spec');
  });

  it.each([
    ['event taskId', (event: Record<string, unknown>) => ({ ...event, taskId: 'TEST-20260713-001' }), /event taskId must match embedded taskId/],
    ['committedAt', (event: Record<string, unknown>) => {
      const commit = event.legacyTaskCommit as Record<string, unknown>;
      const embedded = commit.task as Record<string, unknown>;
      const nextTimestamp = new Date(Date.parse(String(embedded.updatedAt)) + 1).toISOString();
      return { ...event, legacyTaskCommit: { ...commit, committedAt: nextTimestamp } };
    }, /committedAt must equal task.updatedAt/],
    ['monotonic time', (event: Record<string, unknown>) => event, /strictly monotonic per task/],
    ['embedded timestamp', (event: Record<string, unknown>) => {
      const commit = event.legacyTaskCommit as Record<string, unknown>;
      const embedded = commit.task as Record<string, unknown>;
      return {
        ...event,
        legacyTaskCommit: {
          ...commit,
          committedAt: 'not-a-date',
          task: { ...embedded, updatedAt: 'not-a-date' },
        },
      };
    }, /committedAt must be a canonical ISO timestamp/],
    ['embedded execution unit', (event: Record<string, unknown>) => {
      const commit = event.legacyTaskCommit as Record<string, unknown>;
      const embedded = commit.task as Record<string, unknown>;
      return {
        ...event,
        legacyTaskCommit: {
          ...commit,
          task: {
            ...embedded,
            executionUnits: [{
              id: 'U1',
              title: 'bad',
              kind: 'implementation',
              owner: 'worker',
              workPackage: 'implementation',
              dependsOn: [],
              parallel: false,
              status: 'OPEN',
              dod: 'done',
              requiredTests: [],
            }],
          },
        },
      };
    }, /requiredTests must not be empty/],
  ] as const)('rejects tampered replay envelope %s', (_name, tamper, errorPattern) => {
    const paths = harness('zigrix-replay-envelope-');
    saveTask(paths, task());
    const committed = loadEvents(paths.eventsFile).at(-1) as Record<string, unknown>;
    appendLegacyEventV1(paths.eventsFile, tamper(committed));
    expect(() => loadTask(paths, 'DEV-20260713-001')).toThrow(errorPattern);
  });

  it('synthesizes only absent event payloads and rejects every present wrong shape', () => {
    const paths = harness('zigrix-event-payload-shape-');
    fs.writeFileSync(paths.eventsFile, `${JSON.stringify({ event: 'legacy_absent' })}\n`, 'utf8');
    expect(loadEvents(paths.eventsFile)).toMatchObject([{ event: 'legacy_absent', payload: {} }]);

    for (const payload of [null, false, 0, '', []]) {
      fs.writeFileSync(paths.eventsFile, `${JSON.stringify({ event: 'corrupt', payload })}\n`, 'utf8');
      expect(() => loadEvents(paths.eventsFile)).toThrow(
        new RegExp(`${paths.eventsFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:1: event payload must be an object`),
      );
      expect(() => appendLegacyEventV1(paths.eventsFile, { event: 'corrupt', payload })).toThrow(
        /event payload must be an object/,
      );
    }
  });

  it.each([
    ['event append', 'event', false],
    ['task projection', 'task', true],
    ['index projection', 'index', true],
  ] as const)('replays a recoverable compound mutation after %s failure', (_name, boundary, committed) => {
    const paths = harness(`zigrix-task-replay-${boundary}-`);
    saveTask(paths, task());
    appendLegacyEventV1(paths.eventsFile, {
      event: 'legacy_visible',
      taskId: 'DEV-20260713-001',
    });
    rebuildIndex(paths);

    const openedPaths = new Map<number, string>();
    const originalOpen = fs.openSync;
    const originalWrite = fs.writeFileSync;
    fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
      const descriptor = originalOpen(...args);
      openedPaths.set(descriptor, path.resolve(String(args[0])));
      return descriptor;
    }) as typeof fs.openSync;
    fs.writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
      const target = typeof args[0] === 'number'
        ? openedPaths.get(args[0]) ?? ''
        : path.resolve(String(args[0]));
      const isBoundary = boundary === 'event'
        ? target === path.resolve(paths.eventsFile)
        : boundary === 'task'
          ? path.dirname(target) === path.resolve(paths.tasksDir)
            && path.basename(target).includes('DEV-20260713-001.meta.json')
          : path.dirname(target) === path.dirname(path.resolve(paths.indexFile))
            && path.basename(target).includes(path.basename(paths.indexFile));
      if (isBoundary) throw new Error(`injected boundary ${boundary}`);
      return originalWrite(...args);
    }) as typeof fs.writeFileSync;
    try {
      expect(() => updateTaskStatus(paths, 'DEV-20260713-001', 'BLOCKED')).toThrow(
        new RegExp(`injected boundary ${boundary}`),
      );
    } finally {
      fs.openSync = originalOpen;
      fs.writeFileSync = originalWrite;
    }

    expect(loadTask(paths, 'DEV-20260713-001')?.status).toBe(
      committed ? 'BLOCKED' : 'IN_PROGRESS',
    );
    rebuildIndex(paths);
    expect(JSON.parse(fs.readFileSync(
      path.join(paths.tasksDir, 'DEV-20260713-001.meta.json'),
      'utf8',
    ))).toMatchObject({ status: committed ? 'BLOCKED' : 'IN_PROGRESS' });
    expect(JSON.parse(fs.readFileSync(paths.indexFile, 'utf8'))).toMatchObject({
      taskSummaries: {
        'DEV-20260713-001': { status: committed ? 'BLOCKED' : 'IN_PROGRESS' },
      },
      counts: { events: committed ? 3 : 2 },
    });
    cutover(paths);
    expect(readAuthorityMarker(paths).state).toBe('canonical');
  });
  it('falls back only when the preferred meta file is absent', () => {
    const paths = harness('zigrix-task-read-fallback-');
    const legacy = task('Legacy fallback');
    fs.writeFileSync(
      path.join(paths.tasksDir, `${legacy.taskId}.json`),
      `${JSON.stringify(legacy, null, 2)}\n`,
      'utf8',
    );

    expect(loadTask(paths, legacy.taskId)?.title).toBe('Legacy fallback');

    const primary = path.join(paths.tasksDir, `${legacy.taskId}.meta.json`);
    fs.writeFileSync(primary, '{not-json}\n', 'utf8');
    expect(() => loadTask(paths, legacy.taskId)).toThrow(new RegExp(`task JSON read failed for ${primary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

    fs.rmSync(primary);
    fs.mkdirSync(primary);
    expect(() => loadTask(paths, legacy.taskId)).toThrow(/expected a regular file/);
  });

  it.each([
    ['null', null],
    ['false', false],
    ['zero', 0],
    ['empty string', ''],
    ['array', []],
  ] as const)('rejects a wrong-shape %s preferred primary without falling back to legacy', (_name, primaryValue) => {
    const paths = harness('zigrix-task-read-wrong-shape-');
    const legacy = task('Stale legacy fallback');
    const primary = path.join(paths.tasksDir, `${legacy.taskId}.meta.json`);
    fs.writeFileSync(
      path.join(paths.tasksDir, `${legacy.taskId}.json`),
      `${JSON.stringify(legacy, null, 2)}\n`,
      'utf8',
    );
    fs.writeFileSync(primary, `${JSON.stringify(primaryValue)}\n`, 'utf8');

    expect(() => loadTask(paths, legacy.taskId)).toThrow(
      new RegExp(`wrong-shape task JSON at ${primary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: expected an object`),
    );
  });

  it('path-qualifies preferred-primary permission failures instead of serving stale legacy state', () => {
    const paths = harness('zigrix-task-read-permission-');
    const legacy = task('Stale legacy fallback');
    const primary = path.join(paths.tasksDir, `${legacy.taskId}.meta.json`);
    fs.writeFileSync(path.join(paths.tasksDir, `${legacy.taskId}.json`), `${JSON.stringify(legacy)}\n`, 'utf8');
    fs.writeFileSync(primary, `${JSON.stringify(task('Preferred'))}\n`, { mode: 0o600 });
    fs.chmodSync(primary, 0o000);
    try {
      expect(() => loadTask(paths, legacy.taskId)).toThrow(new RegExp(primary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    } finally {
      fs.chmodSync(primary, 0o600);
    }
  });

  it('preserves a custom configured legacy JSONL filename at the exact authority root', () => {
    const paths = harness('zigrix-custom-legacy-jsonl-');
    const customPaths = {
      ...paths,
      eventsFile: path.join(paths.baseDir, 'custom-task-events.jsonl'),
    };

    saveTask(customPaths, task('Custom event path'));

    expect(loadEvents(customPaths.eventsFile)).toMatchObject([{ event: 'task_saved' }]);
    expect(fs.existsSync(paths.eventsFile)).toBe(false);
  });
  it('holds the controlling outer fence across a synchronized nested append and cutover', async () => {
    const paths = harness('zigrix-nested-event-cutover-race-');
    const nestedFile = path.join(paths.eventSequencerDir, 'legacy-custom.jsonl');
    const releasePath = path.join(path.dirname(paths.baseDir), 'release-nested-event');
    const eventsUrl = pathToFileURL(path.resolve('src/state/events.ts')).href;
    const source = `
      const fs = (await import('node:fs')).default;
      const { appendLegacyEventV1 } = await import(process.env.EVENTS_MODULE);
      const originalOpen = fs.openSync;
      let paused = false;
      fs.openSync = function (target, ...args) {
        if (!paused && String(target) === process.env.NESTED_FILE) {
          paused = true;
          process.stdout.write('outer-fence-held\\n');
          while (!fs.existsSync(process.env.RELEASE_PATH)) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
          }
        }
        return originalOpen.call(this, target, ...args);
      };
      try {
        appendLegacyEventV1(process.env.NESTED_FILE, { event: 'nested_before_cutover' });
        process.stdout.write('done\\n');
      } catch (error) {
        process.stderr.write(error instanceof Error ? error.stack : String(error));
        process.exitCode = 1;
      }
    `;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', source], {
      cwd: repoRoot,
      env: {
        ...process.env,
        EVENTS_MODULE: eventsUrl,
        NESTED_FILE: nestedFile,
        RELEASE_PATH: releasePath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let stderr = '';
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    await new Promise<void>((resolve, reject) => {
      const onData = (chunk: string): void => {
        if (!chunk.includes('outer-fence-held')) return;
        child.stdout.off('data', onData);
        resolve();
      };
      child.stdout.on('data', onData);
      child.once('error', reject);
    });

    expect(() => cutover(paths)).toThrow(/migration epoch lock is already held/);
    expect(readAuthorityMarker(paths).state).toBe('legacy');
    fs.writeFileSync(releasePath, 'release\n', 'utf8');
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) =>
        code === 0 ? resolve() : reject(new Error(`nested writer exited ${code}: ${stderr}`)));
    });

    expect(loadEvents(nestedFile)).toMatchObject([{ event: 'nested_before_cutover' }]);
    cutover(paths);
    const committedContents = fs.readFileSync(nestedFile, 'utf8');
    expect(() => appendLegacyEventV1(nestedFile, { event: 'nested_after_cutover' })).toThrow(
      /legacy_write_rejected/,
    );
    expect(fs.readFileSync(nestedFile, 'utf8')).toBe(committedContents);
  });
  it('holds one fence across task, event, and index writes so cutover cannot observe a partial mutation', async () => {
    const paths = harness('zigrix-authority-task-fence-');
    saveTask(paths, task());
    appendLegacyEventV1(paths.eventsFile, { event: 'legacy_visible', taskId: 'DEV-20260713-001' });
    rebuildIndex(paths);

    const releasePath = path.join(path.dirname(paths.baseDir), 'release-task-writer');
    const tasksUrl = pathToFileURL(path.resolve('src/state/tasks.ts')).href;
    const source = `
      const fs = (await import('node:fs')).default;
      const { updateTaskStatus } = await import(process.env.TASKS_MODULE);
      const originalRename = fs.renameSync;
      let paused = false;
      fs.renameSync = function (source, target) {
        const result = originalRename.call(this, source, target);
        if (!paused && String(target).endsWith('.meta.json')) {
          paused = true;
          process.stdout.write('task-written\\n');
          while (!fs.existsSync(process.env.RELEASE_PATH)) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
          }
        }
        return result;
      };
      try {
        updateTaskStatus(JSON.parse(process.env.ZIGRIX_PATHS), 'DEV-20260713-001', 'BLOCKED');
        process.stdout.write('done\\n');
      } catch (error) {
        process.stderr.write(error instanceof Error ? error.stack : String(error));
        process.exitCode = 1;
      }
    `;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', source], {
      cwd: repoRoot,
      env: {
        ...process.env,
        TASKS_MODULE: tasksUrl,
        ZIGRIX_PATHS: JSON.stringify(paths),
        RELEASE_PATH: releasePath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let stderr = '';
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    await new Promise<void>((resolve, reject) => {
      const onData = (chunk: string): void => {
        if (!chunk.includes('task-written')) return;
        child.stdout.off('data', onData);
        resolve();
      };
      child.stdout.on('data', onData);
      child.once('error', reject);
    });

    expect(() => cutover(paths)).toThrow(/migration epoch lock is already held/);
    fs.writeFileSync(releasePath, 'release\n', 'utf8');
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`task writer exited ${code}: ${stderr}`)));
    });

    expect(loadTask(paths, 'DEV-20260713-001')?.status).toBe('BLOCKED');
    expect(loadEvents(paths.eventsFile).at(-1)).toMatchObject({ event: 'task_status_changed', status: 'BLOCKED' });
    expect(JSON.parse(fs.readFileSync(paths.indexFile, 'utf8'))).toMatchObject({
      counts: { tasks: 1, events: 3 },
      taskSummaries: { 'DEV-20260713-001': { status: 'BLOCKED' } },
    });

    cutover(paths);
    const afterCutover = legacyContents(paths);
    expect(() => updateTaskStatus(paths, 'DEV-20260713-001', 'REPORTED')).toThrow(/^legacy_write_rejected:/);
    expectLegacyContents(paths, afterCutover);
  });

  it('serializes concurrent business-mutation CAS so the same expected generation cannot overwrite', async () => {
    const paths = harness('zigrix-authority-cas-');
    cutover(paths);
    const first = spawnBusinessMutation(paths, 1);
    const second = spawnBusinessMutation(paths, 1);
    await Promise.all([first.ready, second.ready]);
    first.start();
    second.start();
    const results = await Promise.all([first.done, second.done]);

    expect(results.filter((result) => result.ok)).toEqual([{ ok: true, generation: 2 }]);
    const conflict = results.find((result) => !result.ok);
    expect(conflict && !conflict.ok ? conflict.error : '').toMatch(
      /authority generation conflict|migration epoch lock is already held/,
    );
    const authority = readAuthorityMarker(paths);
    expect(authority.state).toBe('canonical');
    if (authority.state === 'canonical') {
      expect(authority.marker).toMatchObject({ authorityGeneration: 2, businessMutationGeneration: 1 });
    }

    expect(() => recordCanonicalBusinessMutation(paths, 1)).toThrow(
      /authority generation conflict: expected 1, observed 2/,
    );
  });
  it('allows exactly one rollback or first business mutation at the shared generation', async () => {
    const paths = harness('zigrix-authority-rollback-business-race-');
    cutover(paths);
    const rollback = spawnRollback(paths);
    const business = spawnBusinessMutation(paths, 1);
    await Promise.all([rollback.ready, business.ready]);

    rollback.start();
    business.start();
    const results = await Promise.all([rollback.done, business.done]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toHaveLength(1);

    const authority = readAuthorityMarker(paths);
    expect(authority.state).not.toBe('corrupt_canonical');
    if (authority.state === 'canonical') {
      expect(authority.marker).toMatchObject({
        authorityGeneration: 2,
        businessMutationGeneration: 1,
      });
    } else if (authority.state === 'legacy') {
      expect(authority.marker).toMatchObject({
        authority: 'legacy',
        authorityGeneration: 2,
        businessMutationGeneration: 0,
      });
    } else {
      throw new Error(`unexpected authority state: ${authority.state}`);
    }

    const witness = JSON.parse(
      fs.readFileSync(authorityWitnessPath(paths), 'utf8'),
    ) as { marker: Record<string, unknown> };
    expect(witness.marker).toEqual(authority.marker);
    expect(readAuthorityMarker(paths)).toEqual(authority);
  });
});
