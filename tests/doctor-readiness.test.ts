import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildDefaultConfig } from '../src/config/defaults.js';
import { loadConfig } from '../src/config/load.js';
import { gatherDoctor, gatherDoctorFailure, renderDoctorText } from '../src/doctor.js';
import { startOrAttachSupervisor } from '../src/runtime/supervisor.js';
import { resolvePaths, type ZigrixPaths } from '../src/state/paths.js';
import { TASK_METADATA_DEFAULT_MAXIMUM_BYTES, TASK_METADATA_SCAN_DEFAULT_MAXIMUM_CANDIDATES } from '../src/state/task-store.js';


const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function createState(): { root: string; paths: ZigrixPaths; loaded: ReturnType<typeof loadConfig> } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-doctor-readiness-'));
  temporaryRoots.push(root);
  const baseDir = path.join(root, '.zigrix');
  const config = buildDefaultConfig(baseDir) as any;
  config.agents = {
    registry: {
      orchestrator: { label: 'orchestrator', role: 'orchestrator', runtime: 'codex', enabled: true, metadata: {} },
      qa: { label: 'qa', role: 'qa', runtime: 'claude', enabled: true, metadata: {} },
    },
    orchestration: { participants: ['orchestrator', 'qa'], excluded: [], orchestratorId: 'orchestrator' },
  };
  fs.mkdirSync(path.join(baseDir, 'rules'), { recursive: true });
  fs.writeFileSync(path.join(baseDir, 'zigrix.config.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(baseDir, 'rules', 'default.md'), '# default\n');
  const loaded = loadConfig({ configPath: path.join(baseDir, 'zigrix.config.json') });
  return { root, paths: resolvePaths(loaded.config), loaded };
}

function check(report: Awaited<ReturnType<typeof gatherDoctor>>, id: string) {
  return [...report.static, ...report.live, ...report.graph].find((entry) => entry.id === id);
}
function zodLoadFailure(configPath: string): Error {
  try {
    loadConfig({ configPath });
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  throw new Error('Expected configuration loading to fail.');
}

function validIndexEntry(taskId = 'TASK-20260730-001') {
  return { schemaVersion: 2, taskId, revision: 0, title: 'Task', status: 'OPEN', updatedAt: '2026-07-30T00:00:00.000Z' };
}

describe('doctor readiness', () => {
  it('does not create a supervisor socket or leader lock while probing an absent supervisor', async () => {
    const { paths, loaded } = createState();
    const report = await gatherDoctor(loaded, paths);

    expect(check(report, 'supervisor-probe')).toMatchObject({ status: 'fail' });
    expect(fs.existsSync(path.join(paths.baseDir, 'runtime', 'supervisor.sock'))).toBe(false);
    expect(fs.existsSync(path.join(paths.baseDir, '.locks', 'supervisor-leader.lock'))).toBe(false);
  });
  it('renders successful config and path checks without failure reasons', async () => {
    const { paths, loaded } = createState();

    const text = renderDoctorText(await gatherDoctor(loaded, paths));

    expect(text).toContain('- config: ok — No issue observed.');
    expect(text).toContain('- paths: ok — No issue observed.');
    expect(text).toContain('- Orchestrator config: ready');
    expect(text).not.toContain('- Supervisor: ready');
  });


  it('bounds an unresponsive supervisor socket probe', async () => {
    const { paths, loaded } = createState();
    const runtimeDir = path.join(paths.baseDir, 'runtime');
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.writeFileSync(path.join(runtimeDir, 'supervisor.token'), `${'a'.repeat(64)}\n`, { mode: 0o600 });
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => sockets.add(socket));
    const socketPath = path.join(runtimeDir, 'supervisor.sock');
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const startedAt = Date.now();
    try {
      const report = await gatherDoctor(loaded, paths);
      expect(check(report, 'supervisor-probe')).toMatchObject({ status: 'fail' });
      expect(check(report, 'supervisor-probe')?.latencyMs).toBeLessThan(1_000);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('reports a token mismatch without exposing the token', async () => {
    const { paths, loaded } = createState();
    const supervisor = await startOrAttachSupervisor(paths);
    const badToken = 'b'.repeat(64);
    fs.writeFileSync(supervisor.tokenPath, `${badToken}\n`, { mode: 0o600 });
    try {
      const report = await gatherDoctor(loaded, paths);
      expect(check(report, 'supervisor-probe')).toMatchObject({ status: 'fail' });
      expect(JSON.stringify(report)).not.toContain(badToken);
    } finally {
      await supervisor.close();
    }
  });
  it('reports rejected supervisor authentication without exposing the token', async () => {
    const { paths, loaded } = createState();
    const supervisor = await startOrAttachSupervisor(paths);
    const badToken = 'b'.repeat(64);
    fs.writeFileSync(supervisor.tokenPath, `${badToken}\n`, { mode: 0o600 });
    try {
      const report = await gatherDoctor(loaded, paths);

      expect(check(report, 'supervisor-probe')).toMatchObject({
        status: 'fail',
        reason: 'Supervisor authentication was rejected.',
      });
      expect(report.live).toEqual([expect.objectContaining({ id: 'supervisor-probe' })]);
      expect(JSON.stringify(report)).not.toContain(badToken);
    } finally {
      await supervisor.close();
    }
  });


  it('isolates a corrupt room manifest to graph readiness', async () => {
    const { paths, loaded } = createState();
    const manifestDir = path.join(paths.baseDir, 'rooms', 'corrupt-room');
    fs.mkdirSync(manifestDir, { recursive: true });
    fs.writeFileSync(path.join(manifestDir, 'manifest.json'), '{not-json');

    const report = await gatherDoctor(loaded, paths);
    expect(check(report, 'room-manifests')).toMatchObject({ status: 'fail' });
    expect(report.static.every((entry) => entry.status !== 'fail')).toBe(true);
    expect(check(report, 'supervisor-probe')).toMatchObject({ status: 'fail' });
  });
  it.each([
    ['a corrupt envelope', { schemaVersion: 2, generatedAt: 'not-a-timestamp', tasks: [] }],
    ['a non-string generatedAt', { schemaVersion: 2, generatedAt: 0, tasks: [] }],
    ['a corrupt entry', { schemaVersion: 2, generatedAt: '2026-07-30T00:00:00.000Z', tasks: [{ ...validIndexEntry(), updatedAt: 'invalid' }] }],
    ['a non-string entry updatedAt', { schemaVersion: 2, generatedAt: '2026-07-30T00:00:00.000Z', tasks: [{ ...validIndexEntry(), updatedAt: ['2026-07-30T00:00:00.000Z'] }] }],
    ['a duplicate entry', { schemaVersion: 2, generatedAt: '2026-07-30T00:00:00.000Z', tasks: [validIndexEntry(), validIndexEntry()] }],
  ])('fails graph readiness for %s', async (_label, index) => {
    const { paths, loaded } = createState();
    fs.writeFileSync(paths.indexFile, JSON.stringify(index));

    const report = await gatherDoctor(loaded, paths);

    expect(check(report, 'task-index')).toMatchObject({ status: 'fail', reason: 'Task index is invalid.' });
    expect(report.summary.ready).toBe(false);
  });
  it('fails graph readiness for a symlinked room entry', async () => {
    const { root, paths, loaded } = createState();
    const target = path.join(root, 'room-target');
    const roomsDir = path.join(paths.baseDir, 'rooms');
    fs.mkdirSync(target);
    fs.mkdirSync(roomsDir, { recursive: true });
    fs.symlinkSync(target, path.join(roomsDir, 'linked-room'));

    const report = await gatherDoctor(loaded, paths);

    expect(check(report, 'room-manifests')).toMatchObject({ status: 'fail' });
    expect(report.graph.some((entry) => entry.id === 'room-manifests')).toBe(true);
  });
  it('bounds room-manifest discovery after the room budget plus one entry', async () => {
    const { paths, loaded } = createState();
    const roomsDir = path.join(paths.baseDir, 'rooms');
    fs.mkdirSync(roomsDir, { recursive: true });
    for (let index = 0; index <= 100; index += 1) {
      fs.mkdirSync(path.join(roomsDir, `room-${String(index).padStart(3, '0')}`));
    }
    const readSync = vi.spyOn(fs.Dir.prototype, 'readSync');

    try {
      const report = await gatherDoctor(loaded, paths);

      expect(check(report, 'room-manifests')).toMatchObject({
        status: 'warn',
        reason: 'Room manifest check was bounded.',
      });
      expect(readSync).toHaveBeenCalledTimes(101);
    } finally {
      readSync.mockRestore();
    }
  });

  it('renders readiness sections without exposing the supervisor token', async () => {
    const { paths, loaded } = createState();
    const supervisor = await startOrAttachSupervisor(paths);
    const token = fs.readFileSync(supervisor.tokenPath, 'utf8').trim();
    try {
      const text = renderDoctorText(await gatherDoctor(loaded, paths));

      expect(text).toContain('Static readiness:');
      expect(text).toMatch(/- node: (ok|warn|fail) — /);
      expect(text).toContain('Live readiness:');
      expect(text).toMatch(/- supervisor-probe: (ok|warn|fail) — /);
      expect(text).toContain('Graph readiness:');
      expect(text).toMatch(/- task-index: (ok|warn|fail) — /);
      expect(text).not.toContain(token);
    } finally {
      await supervisor.close();
    }
  });

  it('uses a stable readiness envelope when configuration loading fails', () => {
    const report = gatherDoctorFailure(new Error('invalid config'));

    // No top-level `ok`: that key marks a failed command and would change doctor's exit code.
    expect(report).not.toHaveProperty('ok');
    expect(report.summary).toMatchObject({ ready: false });
    expect(report.static).toEqual([expect.objectContaining({ id: 'config', status: 'fail' })]);
    expect(report.live).toEqual([expect.objectContaining({ reason: expect.stringContaining('Not evaluated') })]);
    expect(report.graph).toEqual([expect.objectContaining({ reason: expect.stringContaining('Not evaluated') })]);
  });
  it('preserves the original schema failure in doctor output', () => {
    const { paths } = createState();
    const configPath = path.join(paths.baseDir, 'zigrix.config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.paths.evidenceDir = config.paths.tasksDir;
    fs.writeFileSync(configPath, JSON.stringify(config));

    const report = gatherDoctorFailure(zodLoadFailure(configPath), { configPath });

    expect(report.configConsistency.issues.join('\n')).toContain('evidenceDir collides with tasksDir');
  });

  it('reports bounded projection readiness for oversized task metadata without reading it', async () => {
    const { paths, loaded } = createState();
    fs.mkdirSync(paths.tasksDir, { recursive: true });
    const metadataPath = path.join(paths.tasksDir, 'TASK-20260730-OVERSIZED.meta.json');
    fs.writeFileSync(metadataPath, '');
    fs.truncateSync(metadataPath, TASK_METADATA_DEFAULT_MAXIMUM_BYTES + 1);
    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      const report = await gatherDoctor(loaded, paths);
      expect(check(report, 'projection-integrity')).toMatchObject({
        status: 'warn',
        reason: 'Task projection check was bounded.',
      });
      expect(readSpy).not.toHaveBeenCalledWith(metadataPath, 'utf8');
    } finally {
      readSpy.mockRestore();
    }
  });
  it('reports bounded projection readiness when task metadata candidates exceed its budget', async () => {
    const { paths, loaded } = createState();
    fs.mkdirSync(paths.tasksDir, { recursive: true });
    for (let index = 0; index <= TASK_METADATA_SCAN_DEFAULT_MAXIMUM_CANDIDATES; index += 1) {
      fs.writeFileSync(path.join(paths.tasksDir, `TASK-20260730-${String(index).padStart(3, '0')}.meta.json`), '{"schemaVersion":1}');
    }

    const report = await gatherDoctor(loaded, paths);

    expect(check(report, 'projection-integrity')).toMatchObject({
      status: 'warn',
      reason: 'Task projection check was bounded.',
    });
  });
  it('keeps the built CLI doctor at exit 0 even when readiness fails', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-doctor-exit-'));
    temporaryRoots.push(home);

    // Unready runtime: no config, no state. Doctor must still report, not fail the command.
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts', 'doctor', '--json'], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 120_000, env: { ...process.env, HOME: home, ZIGRIX_HOME: home },
    });

    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout) as { summary: { ready: boolean }; static: unknown[]; live: unknown[]; graph: unknown[] };
    expect(report.summary.ready).toBe(false);
    expect(report.static.length).toBeGreaterThan(0);
    expect(report.live.length).toBeGreaterThan(0);
    expect(report.graph.length).toBeGreaterThan(0);
  });

  it('keeps doctor exit codes unchanged for successful and failed configuration loads', () => {
    const { root } = createState();
    const success = spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts', 'doctor'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { ...process.env, HOME: root },
      timeout: 10_000,
    });

    fs.writeFileSync(path.join(root, '.zigrix', 'zigrix.config.json'), '{invalid');
    const failure = spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts', 'doctor'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { ...process.env, HOME: root },
      timeout: 10_000,
    });

    expect(success.status).toBe(0);
    expect(failure.status).toBe(0);
  });
});
