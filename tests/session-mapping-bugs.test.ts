import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, beforeEach, vi } from 'vitest';

const supervisorMock = vi.hoisted(() => ({
  client: { projectRoom: vi.fn(), steerRoom: vi.fn(), listRooms: vi.fn() },
}));

vi.mock('../dashboard/src/lib/supervisor-client.js', () => ({
  SupervisorClientError: class SupervisorClientError extends Error {
    constructor(public readonly code: string, message: string) { super(message); }
  },
  supervisorClient: supervisorMock.client,
}));

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { dispatchTask } from '../src/orchestration/dispatch.js';
import { registerWorker } from '../src/orchestration/worker.js';
import {
  bindInitialOrchestrator,
  executeTaskCommand,
  resolveOrchestratorPrincipal,
} from '../src/state/task-commands.js';
import { resolvePaths } from '../src/state/paths.js';
import { loadTask } from '../src/state/tasks.js';

// ─── Typed registerWorker session mapping and assignment guards ──────────────

describe('registerWorker typed session mapping', () => {
  function makeTempSetup() {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-session-mapping-'));
    const cfg = zigrixConfigSchema.parse({
      ...structuredClone(defaultConfig),
      paths: {
        baseDir: tmpBase,
        tasksDir: path.join(tmpBase, 'tasks'),
        evidenceDir: path.join(tmpBase, 'evidence'),
        promptsDir: path.join(tmpBase, 'prompts'),
        eventsFile: path.join(tmpBase, 'tasks.jsonl'),
        indexFile: path.join(tmpBase, 'index.json'),
        runsDir: path.join(tmpBase, 'runs'),
        rulesDir: path.join(tmpBase, 'rules'),
      },
      agents: {
        registry: {
          'orch-main': { label: 'orch-main', role: 'orchestrator', runtime: 'codex', enabled: true, metadata: {} },
          'qa-main': { label: 'qa-main', role: 'qa', runtime: 'claude', enabled: true, metadata: {} },
          'backend-main': { label: 'backend-main', role: 'backend', runtime: 'codex', enabled: true, metadata: {} },
        },
        orchestration: {
          participants: ['orch-main', 'qa-main', 'backend-main'],
          excluded: [],
          orchestratorId: 'orch-main',
        },
      },
    });
    const paths = resolvePaths(cfg);
    return { paths, config: cfg, projectDir: tmpBase };
  }

  function prepareRegistration() {
    const { paths, config, projectDir } = makeTempSetup();
    const dispatched = dispatchTask(paths, config, {
      title: 'Session mapping test',
      description: 'Prepare an exact typed worker assignment',
      scale: 'simple',
      projectDir,
    }) as {
      ok: boolean;
      taskId: string;
      status: string;
      revision: number;
    };
    expect(dispatched).toMatchObject({ ok: true, status: 'OPEN', revision: 0 });

    const created = loadTask(paths, dispatched.taskId);
    expect(created).toMatchObject({ schemaVersion: 2, status: 'OPEN', revision: 0 });
    const orchestrator = {
      agentId: 'orch-main',
      sessionKey: 'agent:orch-main:subagent:session-mapping-orchestrator',
      sessionId: 'session-mapping-orchestrator',
      bindingEpoch: 1,
    };
    const boundResult = bindInitialOrchestrator(paths, dispatched.taskId, {
      operation: 'BIND_ORCHESTRATOR',
      commandId: `${dispatched.taskId}-bind`,
      expectedRevision: created!.revision!,
      agentId: orchestrator.agentId,
      sessionKey: orchestrator.sessionKey,
      sessionId: orchestrator.sessionId,
      eligibleAgentIds: ['orch-main'],
    });
    expect(boundResult.ok).toBe(true);
    if (!boundResult.ok) throw new Error(boundResult.error.message);
    const principal = resolveOrchestratorPrincipal(boundResult.snapshot, orchestrator);
    const startedResult = executeTaskCommand(paths, dispatched.taskId, {
      operation: 'START',
      commandId: `${dispatched.taskId}-start`,
      expectedRevision: boundResult.snapshot.revision,
    }, principal);
    expect(startedResult.ok).toBe(true);
    if (!startedResult.ok) throw new Error(startedResult.error.message);

    const unitId = 'backend-unit';
    const label = `[backend-main] ${dispatched.taskId}`;
    const preparedResult = executeTaskCommand(paths, dispatched.taskId, {
      operation: 'PREPARE_WORKER',
      commandId: `${dispatched.taskId}-prepare`,
      expectedRevision: startedResult.snapshot.revision,
      unitId,
      title: 'Backend work',
      owner: 'backend-main',
      eligibleAgents: ['backend-main'],
      agentId: 'backend-main',
      label,
      projectDir,
      promptDigest: 'session-mapping-prompt-v1',
    }, principal);
    expect(preparedResult.ok).toBe(true);
    if (!preparedResult.ok) throw new Error(preparedResult.error.message);
    const assignmentEpoch = preparedResult.snapshot.units
      .find((unit) => unit.id === unitId)?.currentAssignmentEpoch;
    expect(assignmentEpoch).toBe(1);

    return {
      paths,
      taskId: dispatched.taskId,
      unitId,
      assignmentEpoch: assignmentEpoch!,
      label,
      projectDir,
      expectedRevision: preparedResult.snapshot.revision,
      orchestratorAgentId: orchestrator.agentId,
      orchestratorSessionKey: orchestrator.sessionKey,
      orchestratorSessionId: orchestrator.sessionId,
      bindingEpoch: orchestrator.bindingEpoch,
    };
  }

  it('persists an exact sessionId for a standard parsed session key', () => {
    const fixture = prepareRegistration();
    const sessionKey = 'agent:backend-main:subagent:abc-def-123';
    const result = registerWorker(fixture.paths, {
      ...fixture,
      agentId: 'backend-main',
      sessionKey,
      sessionId: 'abc-def-123',
      runId: 'run-1',
      commandId: `${fixture.taskId}-register`,
    }) as Record<string, unknown>;

    expect(result).toMatchObject({
      ok: true,
      sessionKey,
      sessionId: 'abc-def-123',
      unitId: fixture.unitId,
      assignmentEpoch: fixture.assignmentEpoch,
    });
    const task = loadTask(fixture.paths, fixture.taskId);
    expect(task!.workerSessions['backend-main']).toMatchObject({
      sessionKey,
      sessionId: 'abc-def-123',
      unitId: fixture.unitId,
      assignmentEpoch: fixture.assignmentEpoch,
    });
  });

  it('preserves an explicitly provided sessionId over the parsed key segment', () => {
    const fixture = prepareRegistration();
    const result = registerWorker(fixture.paths, {
      ...fixture,
      agentId: 'backend-main',
      sessionKey: 'agent:backend-main:subagent:abc-def-123',
      sessionId: 'explicit-session-id',
      runId: 'run-1',
      commandId: `${fixture.taskId}-register`,
    }) as Record<string, unknown>;

    expect(result).toMatchObject({ ok: true, sessionId: 'explicit-session-id' });
  });

  it('accepts an exact sessionId for a non-standard session key', () => {
    const fixture = prepareRegistration();
    const result = registerWorker(fixture.paths, {
      ...fixture,
      agentId: 'backend-main',
      sessionKey: 'custom-session-key-no-standard-format',
      sessionId: 'custom-session-id',
      runId: 'run-1',
      commandId: `${fixture.taskId}-register`,
    }) as Record<string, unknown>;

    expect(result).toMatchObject({ ok: true, sessionId: 'custom-session-id' });
  });

  it('carries the exact session mapping through the typed audit event', () => {
    const fixture = prepareRegistration();
    const sessionKey = 'agent:backend-main:subagent:event-sess-id-456';
    registerWorker(fixture.paths, {
      ...fixture,
      agentId: 'backend-main',
      sessionKey,
      sessionId: 'event-sess-id-456',
      runId: 'run-1',
      commandId: `${fixture.taskId}-register`,
    });

    const eventsRaw = fs.readFileSync(fixture.paths.eventsFile, 'utf-8');
    const events = eventsRaw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const registerEvent = events.find(
      (event: Record<string, unknown>) => event.command === 'REGISTER_WORKER',
    ) as { payload: Record<string, unknown> } | undefined;

    expect(registerEvent?.payload).toMatchObject({
      unitId: fixture.unitId,
      assignmentEpoch: fixture.assignmentEpoch,
      agentId: 'backend-main',
      sessionKey,
      sessionId: 'event-sess-id-456',
      runId: 'run-1',
    });
  });

  it('rejects worker register when label differs from the prepared assignment', () => {
    const fixture = prepareRegistration();
    const result = registerWorker(fixture.paths, {
      ...fixture,
      agentId: 'backend-main',
      sessionKey: 'agent:backend-main:subagent:label-mismatch',
      sessionId: 'label-mismatch',
      runId: 'run-1',
      label: 'backend-main',
      commandId: `${fixture.taskId}-register-label-mismatch`,
    }) as Record<string, unknown>;

    expect(result).toMatchObject({
      ok: false,
      snapshotUnchanged: true,
      error: { code: 'registration_mismatch' },
    });
  });

  it('rejects worker register when sessionKey namespace does not match agentId', () => {
    const fixture = prepareRegistration();

    expect(() =>
      registerWorker(fixture.paths, {
        ...fixture,
        agentId: 'backend-main',
        sessionKey: 'agent:qa-main:subagent:wrong-namespace',
        sessionId: 'wrong-namespace',
        runId: 'run-1',
        commandId: `${fixture.taskId}-register-wrong-namespace`,
      }),
    ).toThrow(/sessionKey belongs to/i);
  });
});

// ─── Dashboard store room change signature (IPC-only) ─────────────────────────

describe('createZigrixStore: task room signature', () => {
  let tmpZigrixHome: string;

  beforeEach(() => {
    supervisorMock.client.listRooms.mockReset();
    tmpZigrixHome = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-room-watch-'));
    fs.writeFileSync(
      path.join(tmpZigrixHome, 'zigrix.config.json'),
      JSON.stringify({
        agents: {
          registry: {
            'orch-main': { label: 'orch-main', role: 'orchestrator', runtime: 'codex' },
            'qa-main': { label: 'qa-main', role: 'qa', runtime: 'claude' },
          },
          orchestration: { participants: ['orch-main', 'qa-main'], orchestratorId: 'orch-main' },
        },
      }),
    );
    fs.writeFileSync(path.join(tmpZigrixHome, 'index.json'), '{}');
    fs.writeFileSync(path.join(tmpZigrixHome, 'tasks.jsonl'), '');
  });

  it('builds a deterministic room-ordered signature from IPC room listings only', async () => {
    supervisorMock.client.listRooms.mockResolvedValue({ generatedAt: '2026-01-01T00:00:00.000Z', truncated: false, rows: [
      { roomId: 'room-b', taskId: 'TASK-1', leaseEpoch: 1, eventCount: 3, steerCount: 1 },
      { roomId: 'room-a', taskId: 'TASK-1', leaseEpoch: 2, eventCount: 5, steerCount: 0 },
    ] });

    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');
    const store = createZigrixStore({ zigrixHome: tmpZigrixHome });
    const first = await store.getTaskRoomSignature('TASK-1');
    const second = await store.getTaskRoomSignature('TASK-1');

    expect(first).toContain('room-a');
    expect(first).toContain('room-b');
    expect(second).toBe(first);
    expect(supervisorMock.client.listRooms).toHaveBeenCalledWith({ taskId: 'TASK-1' });

    supervisorMock.client.listRooms.mockResolvedValue({ generatedAt: '2026-01-01T00:00:00.000Z', truncated: false, rows: [
      { roomId: 'room-b', taskId: 'TASK-1', leaseEpoch: 1, eventCount: 4, steerCount: 1 },
      { roomId: 'room-a', taskId: 'TASK-1', leaseEpoch: 2, eventCount: 5, steerCount: 0 },
    ] });
    expect(await store.getTaskRoomSignature('TASK-1')).not.toBe(first);
  });
  it('rejects a room-list row for a different selected task', async () => {
    supervisorMock.client.listRooms.mockResolvedValue({ generatedAt: '2026-01-01T00:00:00.000Z', truncated: false, rows: [
      { roomId: 'room-foreign', taskId: 'TASK-2', leaseEpoch: 1, eventCount: 1, steerCount: 0 },
    ] });

    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');
    const store = createZigrixStore({ zigrixHome: tmpZigrixHome });

    await expect(store.getTaskRoomSignature('TASK-1')).rejects.toMatchObject({ code: 'supervisor_identity_mismatch' });
  });

  it('returns a stable empty signature when the task has no rooms', async () => {
    supervisorMock.client.listRooms.mockResolvedValue({ generatedAt: '2026-01-01T00:00:00.000Z', truncated: false, rows: [] });

    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');
    const store = createZigrixStore({ zigrixHome: tmpZigrixHome });

    expect(await store.getTaskRoomSignature('TASK-1')).toBe(await store.getTaskRoomSignature('TASK-1'));
  });
});
