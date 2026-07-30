import { beforeEach, describe, expect, it, vi } from 'vitest';
const supervisor = vi.hoisted(() => {
  class SupervisorClientError extends Error {
    constructor(public readonly code: string, message: string) { super(message); }
  }
  return { SupervisorClientError, client: { projectRoom: vi.fn(), steerRoom: vi.fn(), listRooms: vi.fn() } };
});

vi.mock('../dashboard/src/lib/supervisor-client.js', () => ({
  SupervisorClientError: supervisor.SupervisorClientError,
  supervisorClient: supervisor.client,
}));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function createHome() {
  const zigrixHome = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-dashboard-conversation-'));
  const tasksDir = path.join(zigrixHome, 'tasks');
  const evidenceDir = path.join(zigrixHome, 'evidence');
  const agentsDir = path.join(zigrixHome, 'agents');

  fs.mkdirSync(tasksDir, { recursive: true });
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.mkdirSync(agentsDir, { recursive: true });

  const config = {
    agents: {
      registry: {
        'orch-main': { label: 'orch-main', role: 'orchestrator', runtime: 'claude' },
        'backend-main': { label: 'backend-main', role: 'backend', runtime: 'claude' },
      },
      orchestration: {
        participants: ['orch-main', 'backend-main'],
        orchestratorId: 'orch-main',
      },
    },
  };

  fs.writeFileSync(path.join(zigrixHome, 'zigrix.config.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(zigrixHome, 'index.json'), '{}');
  fs.writeFileSync(path.join(zigrixHome, 'tasks.jsonl'), '');

  return { zigrixHome, tasksDir, evidenceDir, agentsDir };
}

function writeTaskMeta(tasksDir: string, taskId: string, meta: Record<string, unknown>) {
  fs.writeFileSync(
    path.join(tasksDir, `${taskId}.meta.json`),
    JSON.stringify({ taskId, ...meta }, null, 2) + '\n',
  );
}

function writeEvents(zigrixHome: string, events: Record<string, unknown>[]) {
  fs.writeFileSync(
    path.join(zigrixHome, 'tasks.jsonl'),
    events.map((event) => JSON.stringify(event)).join('\n') + '\n',
  );
}

function writeRoomManifest(zigrixHome: string, roomId: string, taskId: string) {
  const roomDir = path.join(zigrixHome, 'rooms', roomId);
  fs.mkdirSync(roomDir, { recursive: true });
  fs.writeFileSync(
    path.join(roomDir, 'manifest.json'),
    `${JSON.stringify({ schemaVersion: 1, roomId, taskId, leaseEpoch: 1 })}\n`,
  );
}

describe('dashboard native room conversation history ordering', () => {
  let home: ReturnType<typeof createHome>;

  beforeEach(() => {
    vi.resetAllMocks();
    home = createHome();
  });

  it('returns task rooms by roomId while preserving projected event and steer order', async () => {
    const taskId = 'DEV-CONV-001';
    writeRoomManifest(home.zigrixHome, 'room-b', taskId);
    writeRoomManifest(home.zigrixHome, 'room-a', taskId);
    supervisor.client.listRooms.mockResolvedValue({ generatedAt: '2026-01-01T00:00:00.000Z', truncated: false, rows: [
      { roomId: 'room-b', taskId, leaseEpoch: 1, eventCount: 2, steerCount: 2 },
      { roomId: 'room-a', taskId, leaseEpoch: 1, eventCount: 2, steerCount: 2 },
    ] });

    supervisor.client.projectRoom.mockImplementation(async ({ roomId }: { roomId: string }) => ({
      roomId,
      taskId,
      leaseEpoch: 1,
      events: [
        { roomId, taskId, seq: 1, leaseEpoch: 1, phase: 'ROOM_CREATED', timestamp: '2026-04-11T05:00:00.000Z' },
        { roomId, taskId, seq: 2, leaseEpoch: 1, phase: 'RUNNING', timestamp: '2026-04-11T05:01:00.000Z' },
      ],
      steers: [
        { roomId, steerId: `${roomId}-steer-1`, seq: 1, status: 'queued', transport: 'claude', recipient: 'claude:backend-main', kind: 'input' },
        { roomId, steerId: `${roomId}-steer-2`, seq: 2, status: 'delivered', transport: 'claude', recipient: 'claude:backend-main', kind: 'interrupt' },
      ],
    }));

    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');
    const conversation = await createZigrixStore({ zigrixHome: home.zigrixHome }).loadTaskConversation(taskId);

    expect(conversation.rooms.map((room) => room.roomId)).toEqual(['room-a', 'room-b']);
    expect(conversation.rooms[0]?.events.map((event) => event.seq)).toEqual([1, 2]);
    expect(conversation.rooms[0]?.steers.map((steer) => steer.seq)).toEqual([1, 2]);
  });

  it('passes through more than 200 projected room events without truncation', async () => {
    const taskId = 'DEV-CONV-002';
    const roomId = 'room-long-history';
    writeRoomManifest(home.zigrixHome, roomId, taskId);
    supervisor.client.listRooms.mockResolvedValue({ generatedAt: '2026-01-01T00:00:00.000Z', truncated: false, rows: [
      { roomId, taskId, leaseEpoch: 1, eventCount: 240, steerCount: 0 },
    ] });
    const events = Array.from({ length: 240 }, (_, index) => ({
      roomId,
      taskId,
      seq: index + 1,
      leaseEpoch: 1,
      phase: 'RUNNING',
      timestamp: new Date(Date.parse('2026-04-11T06:00:00.000Z') + index * 1_000).toISOString(),
    }));
    supervisor.client.projectRoom.mockResolvedValue({ roomId, taskId, leaseEpoch: 1, events, steers: [] });

    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');
    const conversation = await createZigrixStore({ zigrixHome: home.zigrixHome }).loadTaskConversation(taskId);

    expect(conversation.rooms).toHaveLength(1);
    expect(conversation.rooms[0]?.events).toHaveLength(240);
    expect(conversation.rooms[0]?.events.map((event) => event.seq)).toEqual(events.map((event) => event.seq));
  });
});
