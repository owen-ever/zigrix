import { beforeEach, describe, expect, it, vi } from 'vitest';

const supervisor = vi.hoisted(() => {
  class SupervisorClientError extends Error {
    constructor(public readonly code: string, message: string) { super(message); }
  }
  return { SupervisorClientError, client: { listRooms: vi.fn(), projectRoom: vi.fn(), steerRoom: vi.fn() } };
});

vi.mock('../dashboard/src/lib/supervisor-client.js', () => ({
  SupervisorClientError: supervisor.SupervisorClientError,
  supervisorClient: supervisor.client,
}));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function createHome() {
  const zigrixHome = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-dashboard-history-'));
  const tasksDir = path.join(zigrixHome, 'tasks');
  const evidenceDir = path.join(zigrixHome, 'evidence');
  const agentsDir = path.join(zigrixHome, 'agents');

  fs.mkdirSync(tasksDir, { recursive: true });
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.mkdirSync(agentsDir, { recursive: true });

  const config = {
    agents: {
      registry: {
        'orch-main': { label: 'orch-main', role: 'orchestrator' },
        'backend-main': { label: 'backend-main', role: 'backend' },
        'qa-main': { label: 'qa-main', role: 'qa' },
      },
      orchestration: {
        participants: ['orch-main', 'backend-main', 'qa-main'],
        orchestratorId: 'orch-main',
      },
    },
  };

  fs.writeFileSync(path.join(zigrixHome, 'zigrix.config.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(zigrixHome, 'index.json'), JSON.stringify({
    schemaVersion: 2,
    generatedAt: '2026-03-25T00:00:00.000Z',
    tasks: [],
  }));
  fs.writeFileSync(path.join(zigrixHome, 'tasks.jsonl'), '');

  return { zigrixHome, tasksDir, evidenceDir, agentsDir };
}

function writeTaskMeta(
  tasksDir: string,
  taskId: string,
  meta: Record<string, unknown>,
) {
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


describe('dashboard completed-task behavior regressions', () => {
  let home: ReturnType<typeof createHome>;

  beforeEach(() => {
    vi.resetAllMocks();
    home = createHome();
  });

  it('loads completed task conversation from native room projections', async () => {
    const taskId = 'DEV-TEST-001';

    writeTaskMeta(home.tasksDir, taskId, {
      title: 'Completed task with rooms',
      scale: 'normal',
      status: 'REPORTED',
    });
    writeEvents(home.zigrixHome, [
      {
        ts: '2026-03-25T01:00:00.000Z',
        event: 'task_created',
        taskId,
        actor: 'orch-main',
        payload: { title: 'Completed task with rooms', scale: 'normal' },
      },
      { ts: '2026-03-25T01:30:00.000Z', event: 'reported', taskId, actor: 'orch-main' },
    ]);

    supervisor.client.listRooms.mockResolvedValue({ generatedAt: '2026-01-01T00:00:00.000Z', truncated: false, rows: [
      { roomId: 'room-b', taskId, leaseEpoch: 1, eventCount: 1, steerCount: 0 },
      { roomId: 'room-a', taskId, leaseEpoch: 1, eventCount: 1, steerCount: 0 },
    ] });
    supervisor.client.projectRoom.mockImplementation(async ({ roomId }: { roomId: string }) => ({
      roomId,
      taskId,
      leaseEpoch: 1,
      events: [{ roomId, taskId, seq: 1, leaseEpoch: 1, phase: 'ROOM_CREATED', timestamp: '2026-03-25T01:00:00.000Z' }],
      steers: [],
    }));

    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');
    const store = createZigrixStore({ zigrixHome: home.zigrixHome });

    const conversation = await store.loadTaskConversation(taskId);
    const signature = await store.getTaskRoomSignature(taskId);

    expect(conversation.taskId).toBe(taskId);
    expect(conversation.rooms.map((room) => room.roomId)).toEqual(['room-a', 'room-b']);
    expect(conversation.rooms[0]?.events[0]?.phase).toBe('ROOM_CREATED');
    expect(supervisor.client.listRooms).toHaveBeenCalledWith({ taskId });
    expect(signature).toBe('room-a:1:1:0|room-b:1:1:0');
    expect(supervisor.client.projectRoom).toHaveBeenCalledTimes(2);
  });
  it('rejects a room projection that does not match the selected task and room-list row', async () => {
    const taskId = 'DEV-TEST-IDENTITY';
    supervisor.client.listRooms.mockResolvedValue({ generatedAt: '2026-01-01T00:00:00.000Z', truncated: false, rows: [
      { roomId: 'room-1', taskId, leaseEpoch: 1, eventCount: 1, steerCount: 0 },
    ] });
    supervisor.client.projectRoom.mockResolvedValue({
      roomId: 'room-2',
      taskId: 'OTHER-TASK',
      leaseEpoch: 1,
      events: [],
      steers: [],
    });

    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');
    const store = createZigrixStore({ zigrixHome: home.zigrixHome });

    await expect(store.loadTaskConversation(taskId)).rejects.toMatchObject({ code: 'supervisor_identity_mismatch' });
  });

  it('propagates completed task title from history/meta into dashboard list mapping', async () => {
    const taskId = 'DEV-TEST-002';

    writeTaskMeta(home.tasksDir, taskId, {
      title: 'Durable completed title',
      scale: 'simple',
      status: 'REPORTED',
    });

    writeEvents(home.zigrixHome, [
      {
        ts: '2026-03-25T02:00:00.000Z',
        event: 'task_created',
        taskId,
        actor: 'orch-main',
        payload: { title: 'Ephemeral title', scale: 'simple' },
      },
      {
        ts: '2026-03-25T02:30:00.000Z',
        event: 'reported',
        taskId,
        actor: 'orch-main',
      },
    ]);

    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');
    const { buildTaskListItems } = await import('../dashboard/src/lib/task-list.js');

    const store = createZigrixStore({
      zigrixHome: home.zigrixHome,
      agentsStateDir: home.agentsDir,
      invokeTool: async () => ({ ok: true }),
    });

    const overview = store.loadOverview();
    const historyRow = overview.taskHistory.find((row) => row.taskId === taskId);
    const mappedRow = buildTaskListItems(overview).find((row) => row.taskId === taskId);

    expect(historyRow?.status).toBe('REPORTED');
    expect(historyRow?.title).toBe('Durable completed title');
    expect(mappedRow?.title).toBe('Durable completed title');
  });

  it('propagates completed task scale from meta/task_created into history and list mapping', async () => {
    const taskId = 'DEV-TEST-003';

    writeTaskMeta(home.tasksDir, taskId, {
      title: 'Scale fallback task',
      scale: 'large',
      status: 'REPORTED',
    });

    writeEvents(home.zigrixHome, [
      {
        ts: '2026-03-25T03:00:00.000Z',
        event: 'task_created',
        taskId,
        actor: 'orch-main',
        payload: { title: 'Scale fallback task', scale: 'large' },
      },
      {
        ts: '2026-03-25T03:10:00.000Z',
        event: 'worker_done',
        taskId,
        actor: 'backend-main',
      },
      {
        ts: '2026-03-25T03:20:00.000Z',
        event: 'reported',
        taskId,
        actor: 'orch-main',
      },
    ]);

    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');
    const { buildTaskListItems } = await import('../dashboard/src/lib/task-list.js');

    const store = createZigrixStore({
      zigrixHome: home.zigrixHome,
      agentsStateDir: home.agentsDir,
      invokeTool: async () => ({ ok: true }),
    });

    const overview = store.loadOverview();
    const historyRow = overview.taskHistory.find((row) => row.taskId === taskId);
    const mappedRow = buildTaskListItems(overview).find((row) => row.taskId === taskId);

    expect(historyRow?.status).toBe('REPORTED');
    expect(historyRow?.scale).toBe('large');
    expect(mappedRow?.scale).toBe('large');
  });

  it('rejects conversation loading when the native supervisor is unavailable instead of fabricating data', async () => {
    const taskId = 'DEV-TEST-004';

    writeTaskMeta(home.tasksDir, taskId, {
      title: 'Supervisor outage task',
      scale: 'normal',
      status: 'REPORTED',
    });
    writeEvents(home.zigrixHome, [
      { ts: '2026-03-25T04:00:00.000Z', event: 'task_created', taskId, actor: 'orch-main' },
      { ts: '2026-03-25T04:20:00.000Z', event: 'reported', taskId, actor: 'orch-main' },
    ]);

    supervisor.client.listRooms.mockRejectedValue(
      new supervisor.SupervisorClientError('supervisor_unavailable', 'Native supervisor IPC is not configured'),
    );

    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');
    const store = createZigrixStore({ zigrixHome: home.zigrixHome });

    await expect(store.loadTaskConversation(taskId)).rejects.toMatchObject({ code: 'supervisor_unavailable' });
  });

  it('returns full selected-task events without 50-item truncation', async () => {
    const taskId = 'DEV-TEST-005';

    writeTaskMeta(home.tasksDir, taskId, {
      title: 'Long event history task',
      scale: 'normal',
      status: 'IN_PROGRESS',
    });

    const events = Array.from({ length: 120 }, (_, idx) => ({
      ts: `2026-03-26T05:${String(Math.floor(idx / 60)).padStart(2, '0')}:${String(idx % 60).padStart(2, '0')}.000Z`,
      event: `event_${idx}`,
      taskId,
      actor: 'backend-main',
      status: 'IN_PROGRESS',
    }));

    writeEvents(home.zigrixHome, events);

    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');
    const store = createZigrixStore({
      zigrixHome: home.zigrixHome,
      agentsStateDir: home.agentsDir,
      invokeTool: async () => ({ ok: true }),
    });

    const detail = store.loadTaskDetail(taskId);

    expect(detail.task.events).toHaveLength(120);
    expect(detail.task.events[0]?.event).toBe('event_119');
    expect(detail.task.events[119]?.event).toBe('event_0');
  });
  it('maps canonical approved submissions and merged evidence into completed dashboard state', async () => {
    const taskId = 'DEV-TEST-006';
    const submissionId = 'qa-unit-1-1';

    writeTaskMeta(home.tasksDir, taskId, {
      schemaVersion: 2,
      title: 'Canonical evidence dashboard task',
      scale: 'normal',
      status: 'REPORTED',
      revision: 8,
      orchestrator: {
        agentId: 'orch-main',
        sessionKey: 'agent:orch-main:subagent:dashboard-e2e',
        sessionId: 'dashboard-e2e',
        bindingEpoch: 1,
      },
      units: [
        {
          id: 'qa-unit',
          title: 'Verify canonical evidence',
          owner: 'qa-main',
          state: 'DONE',
          currentAssignmentEpoch: 1,
          assignments: [
            {
              epoch: 1,
              agentId: 'qa-main',
              state: 'ACTIVE',
              sessionKey: 'agent:qa-main:subagent:dashboard-qa',
              sessionId: 'dashboard-qa',
              runId: 'dashboard-qa-run',
            },
          ],
          submissions: [
            {
              id: submissionId,
              decision: { kind: 'APPROVED', at: '2026-07-13T08:00:00.000Z' },
            },
          ],
          acceptedSubmissionId: submissionId,
        },
      ],
    });
    writeEvents(home.zigrixHome, [
      {
        ts: '2026-07-13T07:59:00.000Z',
        event: 'CREATE_TASK',
        taskId,
        actor: 'system',
        status: 'OPEN',
      },
      {
        ts: '2026-07-13T08:00:00.000Z',
        event: 'REPORT',
        taskId,
        actor: 'orch-main',
        status: 'REPORTED',
      },
    ]);

    const taskEvidenceDir = path.join(home.evidenceDir, taskId);
    fs.mkdirSync(path.join(taskEvidenceDir, 'qa-unit'), { recursive: true });
    fs.writeFileSync(
      path.join(taskEvidenceDir, '_merged.json'),
      JSON.stringify({
        schemaVersion: 1,
        derivedAt: '2026-07-13T08:00:00.000Z',
        taskId,
        requiredAgents: ['qa-main'],
        presentAgents: ['qa-main'],
        missingAgents: [],
        complete: true,
        items: [
          {
            agentId: 'qa-main',
            unitId: 'qa-unit',
            submissionId,
            artifactPath: `${taskId}/qa-unit/${submissionId}.json`,
          },
        ],
      }),
    );

    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');
    const store = createZigrixStore({
      zigrixHome: home.zigrixHome,
      agentsStateDir: home.agentsDir,
      invokeTool: async () => ({ ok: true }),
    });

    const detail = store.loadTaskDetail(taskId);
    const executionUnits = detail.meta.data.executionUnits as Array<{
      workPackages: Array<{ status: string }>;
    }>;

    expect(executionUnits[0]?.workPackages[0]?.status).toBe('DONE');
    expect(detail.evidence.merged?.presentAgents).toEqual(['qa-main']);
    expect(detail.evidence.agents.map((agent) => agent.agentId)).toContain('qa-main');
  });
  it('surfaces malformed interior audit rows instead of omitting them', async () => {
    fs.writeFileSync(
      path.join(home.zigrixHome, 'tasks.jsonl'),
      `${JSON.stringify({ taskId: 'DEV-TEST-007', event: 'task_created' })}\nnot json\n${JSON.stringify({ taskId: 'DEV-TEST-007', event: 'reported' })}\n`,
    );
    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');

    expect(() => createZigrixStore({ zigrixHome: home.zigrixHome }).loadOverview()).toThrow(
      /Malformed audit row 2/,
    );
  });

  it('surfaces torn audit tails instead of returning partial task detail', async () => {
    fs.writeFileSync(
      path.join(home.zigrixHome, 'tasks.jsonl'),
      `${JSON.stringify({ taskId: 'DEV-TEST-008', event: 'task_created' })}\n{"taskId":`,
    );
    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');

    expect(() => createZigrixStore({ zigrixHome: home.zigrixHome }).loadTaskDetail('DEV-TEST-008')).toThrow(
      /torn trailing bytes/,
    );
  });

  it.each([
    ['an invalid envelope', {}],
    ['a malformed task entry', {
      schemaVersion: 2,
      generatedAt: '2026-03-25T00:00:00.000Z',
      tasks: [{ taskId: 'DEV-TEST-INDEX', schemaVersion: 2, revision: 0, title: '', status: 'OPEN', updatedAt: '2026-03-25T00:00:00.000Z' }],
    }],
    ['a duplicate task entry', {
      schemaVersion: 2,
      generatedAt: '2026-03-25T00:00:00.000Z',
      tasks: [
        { taskId: 'DEV-TEST-INDEX', schemaVersion: 2, revision: 0, title: 'Indexed task', status: 'OPEN', updatedAt: '2026-03-25T00:00:00.000Z' },
        { taskId: 'DEV-TEST-INDEX', schemaVersion: 2, revision: 1, title: 'Indexed task', status: 'REPORTED', updatedAt: '2026-03-25T01:00:00.000Z' },
      ],
    }],
    ['an out-of-enum status', {
      schemaVersion: 2,
      generatedAt: '2026-03-25T00:00:00.000Z',
      tasks: [{ taskId: 'DEV-TEST-INDEX', schemaVersion: 2, revision: 0, title: 'Indexed task', status: 'UNKNOWN', updatedAt: '2026-03-25T00:00:00.000Z' }],
    }],
  ])('surfaces %s instead of treating the index as empty', async (_description, index) => {
    fs.writeFileSync(path.join(home.zigrixHome, 'index.json'), JSON.stringify(index));
    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');

    expect(() => createZigrixStore({ zigrixHome: home.zigrixHome }).loadOverview()).toThrow(
      /Invalid task index envelope/,
    );
  });

  it('surfaces non-ENOENT index read failures', async () => {
    const indexPath = path.join(home.zigrixHome, 'index.json');
    fs.rmSync(indexPath);
    fs.mkdirSync(indexPath);
    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');

    expect(() => createZigrixStore({ zigrixHome: home.zigrixHome }).loadOverview()).toThrow();
  });

  it('returns empty dashboard data when the index and audit are absent', async () => {
    fs.rmSync(path.join(home.zigrixHome, 'index.json'));
    fs.rmSync(path.join(home.zigrixHome, 'tasks.jsonl'));
    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');

    const overview = createZigrixStore({ zigrixHome: home.zigrixHome }).loadOverview();

    expect(overview.activeTasks).toEqual([]);
    expect(overview.taskHistory).toEqual([]);
  });
});
