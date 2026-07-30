import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { buildDefaultConfig } from '../src/config/defaults.js';
import { loadConfig } from '../src/config/load.js';
import { gatherDoctor } from '../src/doctor.js';
import { startOrAttachSupervisor } from '../src/runtime/supervisor.js';
import { resolvePaths, type ZigrixPaths } from '../src/state/paths.js';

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

describe('doctor readiness', () => {
  it('does not create a supervisor socket or leader lock while probing an absent supervisor', async () => {
    const { paths, loaded } = createState();
    const report = await gatherDoctor(loaded, paths);

    expect(check(report, 'supervisor-probe')).toMatchObject({ status: 'fail' });
    expect(fs.existsSync(path.join(paths.baseDir, 'runtime', 'supervisor.sock'))).toBe(false);
    expect(fs.existsSync(path.join(paths.baseDir, '.locks', 'supervisor-leader.lock'))).toBe(false);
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
});
