import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { callSupervisorIpc } from '../src/runtime/ipc/client.js';
import { writeRoomManifest } from '../src/runtime/rooms/manifest.js';
import { probeSupervisor, readRoomSummary, startOrAttachSupervisor } from '../src/runtime/supervisor.js';
import { appendRoomEvent, ensureRoomCreated } from '../src/state/room-events.js';
import { resolvePaths } from '../src/state/paths.js';

const cleanups: string[] = [];
afterEach(() => { for (const target of cleanups.splice(0)) fs.rmSync(target, { recursive: true, force: true }); });

function setup() {
  const baseDir = fs.mkdtempSync('/tmp/zigrix-room-summary-');
  cleanups.push(baseDir);
  return resolvePaths(zigrixConfigSchema.parse({ ...structuredClone(defaultConfig), paths: {
    baseDir, tasksDir: path.join(baseDir, 'tasks'), evidenceDir: path.join(baseDir, 'evidence'), promptsDir: path.join(baseDir, 'prompts'),
    eventsFile: path.join(baseDir, 'tasks.jsonl'), indexFile: path.join(baseDir, 'index.json'), runsDir: path.join(baseDir, 'runs'), rulesDir: path.join(baseDir, 'rules'),
  } }));
}

function createRoom(baseDir: string, roomId: string, taskId: string, worktree = false) {
  writeRoomManifest(baseDir, {
    schemaVersion: 1, roomId, taskId, leaseEpoch: 1,
    ...(worktree ? {
      base: { sha: 'a'.repeat(40) },
      worktree: { path: `/tmp/${roomId}`, branch: `zigrix/${roomId}`, createdAt: '2026-01-01T00:00:00.000Z' },
    } : {}),
  });
  ensureRoomCreated(baseDir, { schemaVersion: 1, roomId, taskId, leaseEpoch: 1 }, { project: 'redacted', writerLease: 'writer' });
}

function directoryBytes(baseDir: string): Map<string, string | Buffer> {
  const result = new Map<string, string | Buffer>();
  const visit = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      const relative = path.relative(baseDir, target);
      if (entry.isDirectory()) {
        result.set(relative, 'directory');
        visit(target);
      } else if (entry.isFile()) {
        result.set(relative, fs.readFileSync(target));
      } else {
        result.set(relative, entry.isSymbolicLink() ? 'symlink' : 'other');
      }
    }
  };
  visit(baseDir);
  return result;
}

describe('room.list summary', () => {
  it('isolates corrupt manifests, returns bounded cross-task rows, and is read-only', async () => {
    const paths = setup();
    const supervisor = await startOrAttachSupervisor(paths);
    createRoom(paths.baseDir, 'room-a', 'TASK-A', true);
    createRoom(paths.baseDir, 'room-b', 'TASK-B');
    appendRoomEvent(paths.baseDir, {
      roomId: 'room-a', taskId: 'TASK-A', leaseEpoch: 1, phase: 'ROOM_BLOCKED',
      payload: { reason: 'provider_auth', stage: 'worker', provider: 'codex' },
    });
    supervisor.sessions!.register({ roomId: 'room-a', taskId: 'TASK-A', recipient: 'codex:worker-a', provider: async () => ({ acknowledged: true }) });
    fs.mkdirSync(path.join(paths.baseDir, 'rooms', 'room-corrupt'));
    fs.writeFileSync(path.join(paths.baseDir, 'rooms', 'room-corrupt', 'manifest.json'), '{');
    const before = directoryBytes(paths.baseDir);
    const token = fs.readFileSync(supervisor.tokenPath, 'utf8').trim();

    const crossTask = await callSupervisorIpc(supervisor.socketPath, token, 'room.list', { limit: 10 }) as {
      generatedAt: string; truncated: boolean; rows: Array<Record<string, unknown>>;
    };
    expect(crossTask).toMatchObject({ truncated: false });
    expect(crossTask.generatedAt).toEqual(expect.any(String));
    expect(crossTask.rows.map((row) => row.roomId)).toEqual(['room-a', 'room-b', 'room-corrupt']);
    expect(crossTask.rows[0]).toMatchObject({
      taskId: 'TASK-A', eventCount: 2, steerCount: 0, taskStatus: 'UNKNOWN',
      worktree: { path: '/tmp/room-a', branch: 'zigrix/room-a', baseSha: 'a'.repeat(40) },
      sessions: [{ recipient: 'codex:worker-a', provider: 'codex', state: 'RUNNING' }],
      blocked: { reason: 'provider_auth', stage: 'worker', provider: 'codex' },
      lastPhase: 'ROOM_BLOCKED',
    });
    expect(crossTask.rows[2]).toMatchObject({ roomId: 'room-corrupt', diagnostic: 'manifest_invalid' });
    expect(directoryBytes(paths.baseDir)).toEqual(before);

    const filtered = await callSupervisorIpc(supervisor.socketPath, token, 'room.list', { taskId: 'TASK-A' }) as { rows: Array<{ roomId: string }>; truncated: boolean };
    expect(filtered).toMatchObject({ rows: [{ roomId: 'room-a' }], truncated: false });
    const bounded = await callSupervisorIpc(supervisor.socketPath, token, 'room.list', { limit: 1 }) as { rows: unknown[]; truncated: boolean };
    expect(bounded.rows).toHaveLength(1);
    expect(bounded.truncated).toBe(true);
    await expect(callSupervisorIpc(supervisor.socketPath, token, 'room.list', { taskId: 'MISSING' })).resolves.toMatchObject({ rows: [], truncated: false });
    await supervisor.close();
  });
  it('bounds oversized rows and classifies unreadable event logs', () => {
    const paths = setup();
    createRoom(paths.baseDir, 'room-readable', 'TASK-A');
    createRoom(paths.baseDir, 'room-unreadable', 'TASK-A');
    fs.rmSync(path.join(paths.baseDir, 'rooms', 'room-unreadable', 'events.jsonl'));
    fs.mkdirSync(path.join(paths.baseDir, 'rooms', 'room-unreadable', 'events.jsonl'));
    writeRoomManifest(paths.baseDir, {
      schemaVersion: 1, roomId: 'room-oversized', taskId: 'TASK-B', leaseEpoch: 1,
      base: { sha: 'a'.repeat(40) },
      worktree: { path: 'x'.repeat(200_000), branch: 'y'.repeat(200_000), createdAt: '2026-01-01T00:00:00.000Z' },
    });

    const summary = readRoomSummary(paths, { limit: 10 });
    expect(summary.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ roomId: 'room-unreadable', diagnostic: 'room_read_failed' }),
    ]));
    const oversized = summary.rows.find((row) => row.roomId === 'room-oversized')!;
    expect(Buffer.byteLength(JSON.stringify(oversized), 'utf8')).toBeLessThan(64 * 1024);
    expect(oversized.worktree?.path).toHaveLength(4_096);
    expect(readRoomSummary(paths, { taskId: 'TASK-A', limit: 10 }).rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ roomId: 'room-readable' }),
      expect.objectContaining({ roomId: 'room-unreadable', diagnostic: 'room_read_failed' }),
    ]));
  });
  it('probes without mutating files and cancels a timed-out ping', async () => {
    const paths = setup();
    const runtimeDir = path.join(paths.baseDir, 'runtime');
    fs.mkdirSync(runtimeDir);
    const token = 'a'.repeat(64);
    const tokenPath = path.join(runtimeDir, 'supervisor.token');
    fs.writeFileSync(tokenPath, `${token}\n`, { mode: 0o400 });
    const socketPath = path.join(runtimeDir, 'supervisor.sock');
    let closed = false;
    const server = net.createServer((socket) => {
      socket.setEncoding('utf8');
      socket.once('data', (raw) => {
        const request = JSON.parse(raw.trim()) as { id: string; method: string; params?: { nonce?: string } };
        if (request.method === 'hello') {
          const nonce = request.params?.nonce ?? '';
          const proof = crypto.createHmac('sha256', token).update(`zigrix-supervisor-v1\0${nonce}`).digest('hex');
          socket.end(`${JSON.stringify({ id: request.id, ok: true, result: { nonce, proof } })}\n`);
        } else {
          socket.once('close', () => { closed = true; });
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const before = directoryBytes(paths.baseDir);
    const mode = fs.statSync(tokenPath).mode;

    await expect(probeSupervisor(paths, 25)).resolves.toMatchObject({ reachable: false, reason: 'unhealthy' });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(closed).toBe(true);
    expect(fs.statSync(tokenPath).mode).toBe(mode);
    expect(directoryBytes(paths.baseDir)).toEqual(before);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
