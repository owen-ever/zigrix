import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { callSupervisorIpc } from '../src/runtime/ipc/client.js';
import { projectRoom } from '../src/runtime/rooms/projection.js';
import { ROOM_MANIFEST_DEFAULT_MAXIMUM_BYTES, writeRoomManifest } from '../src/runtime/rooms/manifest.js';
import { createRoomSessionRegistry } from '../src/runtime/rooms/registry.js';
import { startOrAttachSupervisor } from '../src/runtime/supervisor.js';
import { readSteerJournal, STEER_JOURNAL_DEFAULT_MAXIMUM_BYTES, SteerJournalReadLimitError } from '../src/runtime/steer/journal.js';
import { ensureRoomCreated, ROOM_EVENT_DEFAULT_MAXIMUM_BYTES, RoomEventReadLimitError } from '../src/state/room-events.js';
import { resolvePaths } from '../src/state/paths.js';

const cleanups: string[] = [];
afterEach(() => { for (const target of cleanups.splice(0)) fs.rmSync(target, { recursive: true, force: true }); });

function setup() {
  const baseDir = fs.mkdtempSync('/tmp/zigrix-supervisor-room-');
  cleanups.push(baseDir);
  return resolvePaths(zigrixConfigSchema.parse({ ...structuredClone(defaultConfig), paths: {
    baseDir, tasksDir: path.join(baseDir, 'tasks'), evidenceDir: path.join(baseDir, 'evidence'), promptsDir: path.join(baseDir, 'prompts'),
    eventsFile: path.join(baseDir, 'tasks.jsonl'), indexFile: path.join(baseDir, 'index.json'), runsDir: path.join(baseDir, 'runs'), rulesDir: path.join(baseDir, 'rules'),
  } }));
}

function createRoom(baseDir: string, roomId: string, taskId = 'TASK-ROOM') {
  writeRoomManifest(baseDir, { schemaVersion: 1, roomId, taskId, leaseEpoch: 1 });
  ensureRoomCreated(baseDir, { schemaVersion: 1, roomId, taskId, leaseEpoch: 1 }, { project: 'redacted', writerLease: 'writer' });
}

describe('native gateway supervisor room IPC', () => {
  it('registers task-scoped recipient providers with idempotent unregister and sorted recipients', () => {
    const registry = createRoomSessionRegistry();
    const provider = async () => ({ acknowledged: true as const });
    const unregister = registry.register({ roomId: 'room-a', taskId: 'TASK-A', recipient: 'claude:worker', provider });
    registry.register({ roomId: 'room-a', taskId: 'TASK-A', recipient: 'codex:worker', provider });
    expect(registry.providerFor({ roomId: 'room-a', taskId: 'TASK-B', recipient: 'claude:worker' })).toBeUndefined();
    expect(registry.recipients('room-a')).toEqual(['claude:worker', 'codex:worker']);
    unregister();
    unregister();
    expect(registry.recipients('room-a')).toEqual(['codex:worker']);
  });
  it('uses leader-owned recipient sessions, persists actor, and cannot reroute resend', async () => {
    const paths = setup();
    const calls: string[] = [];
    const leader = await startOrAttachSupervisor(paths);
    createRoom(paths.baseDir, 'room-a');
    leader.sessions!.register({ roomId: 'room-a', taskId: 'TASK-ROOM', recipient: 'codex:worker-a', provider: async (request) => {
      calls.push(request.transport);
      if (calls.length === 2) throw new Error('connection lost');
      return { acknowledged: true };
    } });
    leader.sessions!.register({ roomId: 'room-a', taskId: 'TASK-ROOM', recipient: 'claude:worker-b', provider: async () => ({ acknowledged: true }) });
    const attached = await startOrAttachSupervisor(paths);
    expect(attached.sessions).toBeUndefined();
    expect(attached.scheduler).toBeUndefined();

    await attached.steerRoom({ roomId: 'room-a', taskId: 'TASK-ROOM', leaseEpoch: 1, action: 'interrupt', recipient: 'codex:worker-a', idempotencyKey: 'first', payload: {}, actor: 'browser-user' });
    const unknown = await attached.steerRoom({ roomId: 'room-a', taskId: 'TASK-ROOM', leaseEpoch: 1, action: 'interrupt', recipient: 'codex:worker-a', idempotencyKey: 'lost', payload: {} , actor: 'browser-user' });
    const lost = unknown.projection.steers.find((steer) => steer.diagnostic === 'delivery_unknown')!;
    await attached.steerRoom({ roomId: 'room-a', taskId: 'TASK-ROOM', leaseEpoch: 1, action: 'resend', steerId: lost.steerId, actor: 'browser-user' });

    expect(calls).toEqual(['codex', 'codex', 'codex']);
    expect(readSteerJournal(paths.baseDir, 'room-a')[0]).toMatchObject({ recipient: 'codex:worker-a', actor: 'browser-user' });
    await expect(callSupervisorIpc(leader.socketPath, fs.readFileSync(leader.tokenPath, 'utf8').trim(), 'room.steer', { roomId: 'room-a', taskId: 'TASK-ROOM', leaseEpoch: 1, action: 'interrupt', transport: 'codex', idempotencyKey: 'closed', payload: {}, actor: 'browser-user' })).rejects.toMatchObject({ code: 'invalid_request' });
    await leader.close();
  });

  it('lists only task rooms with durable counts and consumes synchronous acknowledgement once', async () => {
    const paths = setup();
    const supervisor = await startOrAttachSupervisor(paths);
    createRoom(paths.baseDir, 'room-b');
    createRoom(paths.baseDir, 'room-a');
    createRoom(paths.baseDir, 'room-foreign', 'OTHER-TASK');
    supervisor.sessions!.register({ roomId: 'room-a', taskId: 'TASK-ROOM', recipient: 'codex:worker-a', provider: async () => ({ acknowledged: true, consumed: true }) });
    await supervisor.steerRoom({ roomId: 'room-a', taskId: 'TASK-ROOM', leaseEpoch: 1, action: 'interrupt', recipient: 'codex:worker-a', idempotencyKey: 'consumed', payload: {}, actor: 'runner' });
    const journal = readSteerJournal(paths.baseDir, 'room-a');
    expect(journal.filter((event) => event.phase === 'consumed')).toHaveLength(1);
    await expect(callSupervisorIpc(supervisor.socketPath, fs.readFileSync(supervisor.tokenPath, 'utf8').trim(), 'room.list', { taskId: 'TASK-ROOM' })).resolves.toMatchObject({
      rows: [
        { roomId: 'room-a', taskId: 'TASK-ROOM', leaseEpoch: 1, eventCount: 1, steerCount: 4, taskStatus: 'UNKNOWN' },
        { roomId: 'room-b', taskId: 'TASK-ROOM', leaseEpoch: 1, eventCount: 1, steerCount: 0, taskStatus: 'UNKNOWN' },
      ],
      truncated: false,
    });
    await expect(callSupervisorIpc(supervisor.socketPath, fs.readFileSync(supervisor.tokenPath, 'utf8').trim(), 'room.list', { taskId: 'missing' })).resolves.toMatchObject({ rows: [], truncated: false });
    await expect(supervisor.steerRoom({ roomId: 'room-a', taskId: 'TASK-ROOM', leaseEpoch: 1, action: 'interrupt', recipient: 'claude:absent', idempotencyKey: 'no-provider', payload: {}, actor: 'runner' })).rejects.toMatchObject({ code: 'capability_unsupported' });
    await supervisor.close();
  });
  it('rejects oversized manifests on the room projection authority path before reading them', async () => {
    const paths = setup();
    const supervisor = await startOrAttachSupervisor(paths);
    createRoom(paths.baseDir, 'room-a');
    fs.truncateSync(path.join(paths.baseDir, 'rooms', 'room-a', 'manifest.json'), ROOM_MANIFEST_DEFAULT_MAXIMUM_BYTES + 1);

    expect(() => projectRoom(paths.baseDir, 'room-a')).toThrow(/Room manifest exceeds read limit/);
    await expect(callSupervisorIpc(supervisor.socketPath, fs.readFileSync(supervisor.tokenPath, 'utf8').trim(), 'room.project', { roomId: 'room-a' }))
      .rejects.toMatchObject({ code: 'internal', message: expect.stringMatching(/Room manifest exceeds read limit/) });
    await supervisor.close();
  });
  it('rejects manifests that exceed the bounded write size', () => {
    const paths = setup();

    expect(() => writeRoomManifest(paths.baseDir, {
      schemaVersion: 1,
      roomId: 'room-too-large',
      taskId: 'TASK-ROOM',
      leaseEpoch: 1,
      worktree: {
        path: 'x'.repeat(ROOM_MANIFEST_DEFAULT_MAXIMUM_BYTES),
        branch: 'zigrix/room-too-large',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    })).toThrow(/Room manifest exceeds write limit/);
  });
  it('rejects oversized event logs on the room projection authority path', async () => {
    const paths = setup();
    const supervisor = await startOrAttachSupervisor(paths);
    createRoom(paths.baseDir, 'room-a');
    fs.truncateSync(path.join(paths.baseDir, 'rooms', 'room-a', 'events.jsonl'), ROOM_EVENT_DEFAULT_MAXIMUM_BYTES + 1);

    expect(() => projectRoom(paths.baseDir, 'room-a')).toThrow(RoomEventReadLimitError);
    await expect(callSupervisorIpc(supervisor.socketPath, fs.readFileSync(supervisor.tokenPath, 'utf8').trim(), 'room.project', { roomId: 'room-a' }))
      .rejects.toMatchObject({ code: 'internal', message: expect.stringMatching(/Room event log exceeds read limit/) });
    await supervisor.close();
  });

  it('rejects oversized steer journals on the room projection authority path', async () => {
    const paths = setup();
    const supervisor = await startOrAttachSupervisor(paths);
    createRoom(paths.baseDir, 'room-a');
    const journal = path.join(paths.baseDir, 'rooms', 'room-a', 'steer', 'journal.jsonl');
    fs.mkdirSync(path.dirname(journal), { recursive: true });
    fs.writeFileSync(journal, '');
    fs.truncateSync(journal, STEER_JOURNAL_DEFAULT_MAXIMUM_BYTES + 1);

    expect(() => projectRoom(paths.baseDir, 'room-a')).toThrow(SteerJournalReadLimitError);
    await expect(callSupervisorIpc(supervisor.socketPath, fs.readFileSync(supervisor.tokenPath, 'utf8').trim(), 'room.project', { roomId: 'room-a' }))
      .rejects.toMatchObject({ code: 'internal', message: expect.stringMatching(/Steer journal exceeds read limit/) });
    await supervisor.close();
  });
  it('does not write redirect input after rejected or unknown interrupts', async () => {
    const paths = setup();
    const supervisor = await startOrAttachSupervisor(paths);
    createRoom(paths.baseDir, 'room-a');
    const calls: Array<{ recipient: string; kind: string }> = [];
    for (const recipient of ['codex:rejected', 'codex:unknown', 'codex:acknowledged']) {
      supervisor.sessions!.register({
        roomId: 'room-a',
        taskId: 'TASK-ROOM',
        recipient,
        provider: async (request) => {
          calls.push({ recipient, kind: request.kind });
          if (recipient === 'codex:rejected') return { acknowledged: false as const, reason: 'not running' };
          if (recipient === 'codex:unknown') throw new Error('connection lost');
          return { acknowledged: true as const, consumed: request.kind === 'input' };
        },
      });
    }

    for (const recipient of ['codex:rejected', 'codex:unknown', 'codex:acknowledged']) {
      await supervisor.steerRoom({
        roomId: 'room-a',
        taskId: 'TASK-ROOM',
        leaseEpoch: 1,
        action: 'redirect',
        recipient,
        interruptIdempotencyKey: `${recipient}-interrupt`,
        inputIdempotencyKey: `${recipient}-input`,
        payload: { text: 'Redirect.' },
        actor: 'runner',
      });
    }

    expect(calls).toEqual([
      { recipient: 'codex:rejected', kind: 'interrupt' },
      { recipient: 'codex:unknown', kind: 'interrupt' },
      { recipient: 'codex:acknowledged', kind: 'interrupt' },
      { recipient: 'codex:acknowledged', kind: 'input' },
    ]);
    const journal = readSteerJournal(paths.baseDir, 'room-a');
    expect(journal.filter((event) => event.phase === 'consumed')).toHaveLength(1);
    await supervisor.close();
  });
});
