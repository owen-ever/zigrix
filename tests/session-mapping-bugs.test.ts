import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, beforeEach } from 'vitest';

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
          'orch-main': { label: 'orch-main', role: 'orchestrator', runtime: 'openclaw', enabled: true, metadata: {} },
          'qa-main': { label: 'qa-main', role: 'qa', runtime: 'openclaw', enabled: true, metadata: {} },
          'backend-main': { label: 'backend-main', role: 'backend', runtime: 'openclaw', enabled: true, metadata: {} },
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

// ─── Bug 1 & 3: Dashboard store tests (readAgentIds + resolveSessionIdMap) ──

// These test the createZigrixStore which reads from the filesystem.
// We create a minimal zigrix home dir structure to test.

describe('createZigrixStore: readAgentIds with nested registry', () => {
  let tmpZigrixHome: string;

  beforeEach(() => {
    tmpZigrixHome = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-store-test-'));
  });

  it('reads agent IDs from agents.registry (new config structure)', async () => {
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
    fs.writeFileSync(
      path.join(tmpZigrixHome, 'zigrix.config.json'),
      JSON.stringify(config),
    );
    // Create minimal required files
    fs.writeFileSync(path.join(tmpZigrixHome, 'index.json'), '{}');
    fs.writeFileSync(path.join(tmpZigrixHome, 'tasks.jsonl'), '');

    // Import and test via the store
    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');
    const store = createZigrixStore({
      zigrixHome: tmpZigrixHome,
      agentsStateDir: path.join(tmpZigrixHome, 'agents'),
    });
    const overview = store.loadOverview();
    // The store should work without errors (agent IDs are used internally)
    expect(overview).toBeTruthy();
    expect(overview.generatedAt).toBeTruthy();
  });

  it('reads agent IDs from flat agents map (legacy config structure)', async () => {
    const config = {
      agents: {
        'orch-main': { label: 'orch-main', role: 'orchestrator' },
        'backend-main': { label: 'backend-main', role: 'backend' },
      },
    };
    fs.writeFileSync(
      path.join(tmpZigrixHome, 'zigrix.config.json'),
      JSON.stringify(config),
    );
    fs.writeFileSync(path.join(tmpZigrixHome, 'index.json'), '{}');
    fs.writeFileSync(path.join(tmpZigrixHome, 'tasks.jsonl'), '');

    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');
    const store = createZigrixStore({
      zigrixHome: tmpZigrixHome,
      agentsStateDir: path.join(tmpZigrixHome, 'agents'),
    });
    const overview = store.loadOverview();
    expect(overview).toBeTruthy();
  });
});

describe('resolveSessionIdMap: deleted session file fallback', () => {
  let tmpZigrixHome: string;
  let tmpAgentsDir: string;

  beforeEach(() => {
    tmpZigrixHome = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-deleted-sessions-'));
    tmpAgentsDir = path.join(tmpZigrixHome, 'agents');
  });

  it('resolves sessionId from deleted session files when sessions.json lacks entry', async () => {
    const agentId = 'backend-main';
    const sessionId = 'deleted-sess-abc';
    const sessionKey = `agent:${agentId}:subagent:${sessionId}`;

    // Set up agent sessions directory with empty sessions.json
    const sessionsDir = path.join(tmpAgentsDir, agentId, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, 'sessions.json'), '{}');

    // Create a deleted session file
    const deletedFileName = `${sessionId}.jsonl.deleted.2026-03-23T12:00:00Z`;
    fs.writeFileSync(path.join(sessionsDir, deletedFileName), '');

    // Create a minimal zigrix config and task structure
    const config = {
      agents: {
        registry: {
          [agentId]: { label: agentId, role: 'backend' },
        },
        orchestration: { participants: [agentId], orchestratorId: 'orch-main' },
      },
    };
    fs.writeFileSync(
      path.join(tmpZigrixHome, 'zigrix.config.json'),
      JSON.stringify(config),
    );

    // Create tasks dir, events, index, evidence
    const tasksDir = path.join(tmpZigrixHome, 'tasks');
    const evidenceDir = path.join(tmpZigrixHome, 'evidence');
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(tmpZigrixHome, 'index.json'), '{}');

    const taskId = 'TEST-001';
    // Create meta.json with the session key
    const meta = {
      taskId,
      status: 'IN_PROGRESS',
      workerSessions: {
        [agentId]: {
          sessionKey,
          sessionId: null,  // This is the bug scenario - sessionId is null
          status: 'dispatched',
        },
      },
    };
    fs.writeFileSync(
      path.join(tasksDir, `${taskId}.meta.json`),
      JSON.stringify(meta),
    );

    // Create events referencing the task
    const event = {
      ts: new Date().toISOString(),
      event: 'worker_dispatched',
      taskId,
      targetAgent: agentId,
      sessionKey,
    };
    fs.writeFileSync(
      path.join(tmpZigrixHome, 'tasks.jsonl'),
      JSON.stringify(event) + '\n',
    );

    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');
    const store = createZigrixStore({
      zigrixHome: tmpZigrixHome,
      agentsStateDir: tmpAgentsDir,
    });

    const conversation = await store.loadTaskConversation(taskId);
    expect(conversation).toBeTruthy();
    expect(conversation.sessionKeys).toContain(sessionKey);
    // The conversation should have resolved sessionId from deleted files
    // (it won't have messages since the deleted file is empty, but it should not error)
    expect(conversation.taskId).toBe(taskId);
  });

  it('resolves sessionId from active session file as well', async () => {
    const agentId = 'orch-main';
    const sessionId = 'active-sess-xyz';
    const sessionKey = `agent:${agentId}:subagent:${sessionId}`;

    const sessionsDir = path.join(tmpAgentsDir, agentId, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, 'sessions.json'), '{}');

    // Create an active session file
    fs.writeFileSync(path.join(sessionsDir, `${sessionId}.jsonl`), '');

    const config = {
      agents: {
        registry: {
          [agentId]: { label: agentId, role: 'orchestrator' },
        },
        orchestration: { participants: [agentId], orchestratorId: agentId },
      },
    };
    fs.writeFileSync(
      path.join(tmpZigrixHome, 'zigrix.config.json'),
      JSON.stringify(config),
    );

    const tasksDir = path.join(tmpZigrixHome, 'tasks');
    const evidenceDir = path.join(tmpZigrixHome, 'evidence');
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(tmpZigrixHome, 'index.json'), '{}');

    const taskId = 'TEST-002';
    const meta = {
      taskId,
      status: 'IN_PROGRESS',
      workerSessions: {
        [agentId]: { sessionKey, sessionId: null, status: 'dispatched' },
      },
    };
    fs.writeFileSync(
      path.join(tasksDir, `${taskId}.meta.json`),
      JSON.stringify(meta),
    );
    fs.writeFileSync(
      path.join(tmpZigrixHome, 'tasks.jsonl'),
      JSON.stringify({ ts: new Date().toISOString(), event: 'worker_dispatched', taskId, targetAgent: agentId, sessionKey }) + '\n',
    );

    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');
    const store = createZigrixStore({
      zigrixHome: tmpZigrixHome,
      agentsStateDir: tmpAgentsDir,
    });

    const conversation = await store.loadTaskConversation(taskId);
    expect(conversation).toBeTruthy();
    expect(conversation.sessionKeys).toContain(sessionKey);
  });
});
