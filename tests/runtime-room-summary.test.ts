import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { callSupervisorIpc } from '../src/runtime/ipc/client.js';
import { writeRoomManifest } from '../src/runtime/rooms/manifest.js';
import { startOrAttachSupervisor } from '../src/runtime/supervisor.js';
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

function roomBytes(baseDir: string): Map<string, Buffer> {
  const root = path.join(baseDir, 'rooms');
  const result = new Map<string, Buffer>();
  const visit = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(target);
      else if (entry.isFile()) result.set(path.relative(root, target), fs.readFileSync(target));
    }
  };
  if (fs.existsSync(root)) visit(root);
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
    const before = roomBytes(paths.baseDir);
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
    expect(roomBytes(paths.baseDir)).toEqual(before);

    const filtered = await callSupervisorIpc(supervisor.socketPath, token, 'room.list', { taskId: 'TASK-A' }) as { rows: Array<{ roomId: string }>; truncated: boolean };
    expect(filtered).toMatchObject({ rows: [{ roomId: 'room-a' }], truncated: false });
    const bounded = await callSupervisorIpc(supervisor.socketPath, token, 'room.list', { limit: 1 }) as { rows: unknown[]; truncated: boolean };
    expect(bounded.rows).toHaveLength(1);
    expect(bounded.truncated).toBe(true);
    await expect(callSupervisorIpc(supervisor.socketPath, token, 'room.list', { taskId: 'MISSING' })).resolves.toMatchObject({ rows: [], truncated: false });
    await supervisor.close();
  });
});
