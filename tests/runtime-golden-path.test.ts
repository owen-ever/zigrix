import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CodexAuthenticationError, CodexDeliveryUnknownError, type CodexSession } from '../src/agents/adapters/codex.js';
import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { createPipelineTask } from '../src/orchestration/pipeline.js';
import { runCodexGoldenPath, type GoldenPathAdapter } from '../src/runtime/golden-path.js';
import { acquireDemoWriterLock, readRoomManifest, writeRoomManifest } from '../src/runtime/rooms/manifest.js';
import { createSupervisorRecovery } from '../src/runtime/supervisor.js';
import { readAudit } from '../src/state/task-audit.js';
import { appendRoomEvent } from '../src/state/room-events.js';
import { listOperationalRequests } from '../src/state/task-commands.js';
import { resolvePaths } from '../src/state/paths.js';
import { digestValue, readTaskMetadata } from '../src/state/task-store.js';
import { verifyState } from '../src/state/verify.js';
import type { WorkerAssignment, WorkerResult } from '../src/runtime/types.js';

const cleanups: string[] = [];
afterEach(() => { for (const target of cleanups.splice(0)) fs.rmSync(target, { recursive: true, force: true }); });

function setup() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-golden-path-'));
  cleanups.push(baseDir);
  const projectDir = path.join(baseDir, 'project');
  fs.mkdirSync(projectDir);
  const config = zigrixConfigSchema.parse({
    ...structuredClone(defaultConfig),
    paths: {
      baseDir,
      tasksDir: path.join(baseDir, 'tasks'),
      evidenceDir: path.join(baseDir, 'evidence'),
      promptsDir: path.join(baseDir, 'prompts'),
      eventsFile: path.join(baseDir, 'tasks.jsonl'),
      indexFile: path.join(baseDir, 'index.json'),
      runsDir: path.join(baseDir, 'runs'),
      rulesDir: path.join(baseDir, 'rules'),
    },
  });
  return { paths: resolvePaths(config), projectDir };
}

class FakeGoldenAdapter implements GoldenPathAdapter {
  sessionCount = 0;
  readonly sessionIds: string[] = [];
  closed = false;
  readonly assignments: WorkerAssignment[] = [];
  constructor(private readonly mode: 'success' | 'auth-failure' | 'delivery-unknown' | 'duplicate-session' | 'close-failure' = 'success') {}

  async start(): Promise<void> {}
  async readAccount(): Promise<unknown> {
    if (this.mode === 'auth-failure') throw new CodexAuthenticationError();
    return { account: { type: 'chatgpt' } };
  }
  async openOrchestratorSession(): Promise<CodexSession> {
    const session = { threadId: 'thread-orchestrator', sessionKey: 'codex:thread-orchestrator', sessionId: 'thread-orchestrator', runId: 'thread-orchestrator' };
    this.sessionCount += 1;
    this.sessionIds.push(session.sessionId);
    return session;
  }
  async spawnWorker(assignment: WorkerAssignment): Promise<CodexSession> {
    this.assignments.push(assignment);
    if (this.mode === 'delivery-unknown') throw new CodexDeliveryUnknownError('thread/start');
    const session = this.mode === 'duplicate-session'
      ? { threadId: 'thread-orchestrator', sessionKey: 'codex:thread-orchestrator', sessionId: 'thread-orchestrator', runId: 'thread-orchestrator' }
      : { threadId: 'thread-worker', sessionKey: 'codex:thread-worker', sessionId: 'thread-worker', runId: 'thread-worker' };
    this.sessionCount += 1;
    this.sessionIds.push(session.sessionId);
    return session;
  }
  async awaitUnitResult(assignment: WorkerAssignment): Promise<WorkerResult> {
    return { payload: { provider: 'codex', agentId: assignment.agentId, evidence: { summary: 'golden path complete' } } };
  }
  close(): void {
    this.closed = true;
    if (this.mode === 'close-failure') throw new Error('injected close failure');
  }
}

const options = (projectDir: string) => ({
  title: 'Native gateway golden path',
  description: 'One room and two Codex sessions',
  projectDir,
  workerPrompt: 'Return a concise completion summary without tools.',
  taskId: 'TASK-20260730-GOLDEN',
  roomId: 'golden-room',
});

describe('Codex golden path', () => {
  it('completes one authoritative task with one room, two sessions, evidence, and terminal events', async () => {
    const { paths, projectDir } = setup();
    const adapter = new FakeGoldenAdapter();
    const result = await runCodexGoldenPath(
      paths,
      { ...options(projectDir), adapterFactory: () => adapter },
      { supervisorRecovery: createSupervisorRecovery(paths) },
    );

    expect(result.ok).toBe(true);
    expect(result.taskStatus).toBe('REPORTED');
    expect(result.sessionCount).toBe(2);
    expect(result.report).toContain('Native gateway golden path');
    expect(adapter.closed).toBe(true);
    expect(adapter.assignments).toHaveLength(1);
    expect(adapter.assignments[0]?.prompt).toBe(options(projectDir).workerPrompt);
    const manifest = readRoomManifest(paths.baseDir, result.roomId)!;
    expect(manifest).toMatchObject({ taskId: result.taskId, leaseEpoch: 1 });
    expect(manifest).not.toHaveProperty('worktree');

    const snapshot = readTaskMetadata(paths, result.taskId)!;
    expect(snapshot.runtimeGeneration).toBe('native-gateway');
    expect(snapshot.status).toBe('REPORTED');
    expect(snapshot.units).toHaveLength(1);
    expect(snapshot.units[0]?.state).toBe('DONE');
    expect(snapshot.units[0]?.submissions).toHaveLength(1);
    expect(snapshot.pendingCommit).toBeUndefined();
    expect(verifyState(paths).ok).toBe(true);
    const reportPath = path.join(paths.evidenceDir, result.taskId, '_report.md');
    const report = fs.readFileSync(reportPath, 'utf8');
    expect(report).toBe(result.report);
    const reportDigest = crypto.createHash('sha256').update(report, 'utf8').digest('hex');
    const reportPayload = { operation: 'REPORT', reportDigest };
    const reportCommandId = digestValue({
      schemaVersion: 1,
      scope: 'zigrix-runtime-coordinator',
      operation: 'REPORT',
      taskId: result.taskId,
      payload: reportPayload,
    });
    expect(readAudit(paths).events.find((event) => event.commandId === reportCommandId)).toMatchObject({
      command: 'REPORT',
      taskId: result.taskId,
    });
    expect(result.events.map((event) => event.phase)).toEqual([
      'ROOM_CREATED', 'ORCHESTRATOR_SESSION', 'TASK_BOUND', 'TASK_STARTED', 'WORKER_PREPARED',
      'WORKER_SPAWNED', 'WORKER_REGISTERED', 'UNIT_SUBMITTED', 'UNIT_APPROVED', 'TASK_FINALIZED', 'TASK_REPORTED',
    ]);
  });

  it('keeps a completed room unchanged when the same demo is invoked again', async () => {
    const { paths, projectDir } = setup();
    const first = await runCodexGoldenPath(
      paths,
      { ...options(projectDir), adapterFactory: () => new FakeGoldenAdapter() },
      { supervisorRecovery: createSupervisorRecovery(paths) },
    );
    expect(first.ok).toBe(true);
    const roomDir = path.join(paths.baseDir, 'rooms', first.roomId);
    const manifestBefore = fs.readFileSync(path.join(roomDir, 'manifest.json'));
    const eventsBefore = fs.readFileSync(path.join(roomDir, 'events.jsonl'));

    const second = await runCodexGoldenPath(
      paths,
      { ...options(projectDir), adapterFactory: () => new FakeGoldenAdapter() },
      { supervisorRecovery: createSupervisorRecovery(paths) },
    );
    expect(second).toMatchObject({ ok: false, events: [], error: { code: 'runtime_failed', stage: 'CREATE_TASK' } });
    expect(fs.readFileSync(path.join(roomDir, 'manifest.json'))).toEqual(manifestBefore);
    expect(fs.readFileSync(path.join(roomDir, 'events.jsonl'))).toEqual(eventsBefore);
  });

  it('recovers a manifest-only room creation boundary for the same OPEN task', async () => {
    const { paths, projectDir } = setup();
    const input = options(projectDir);
    const created = createPipelineTask(paths, {
      taskId: input.taskId,
      title: input.title,
      description: input.description,
      projectDir,
      orchestratorAgentId: 'codex-demo',
      requiredAgents: ['codex-demo'],
      requireQa: false,
      requireSecurity: false,
    });
    expect(created.ok).toBe(true);
    writeRoomManifest(paths.baseDir, {
      schemaVersion: 1,
      roomId: input.roomId,
      taskId: input.taskId,
      leaseEpoch: 1,
    });

    const result = await runCodexGoldenPath(
      paths,
      { ...input, adapterFactory: () => new FakeGoldenAdapter() },
      { supervisorRecovery: createSupervisorRecovery(paths) },
    );
    expect(result).toMatchObject({ ok: true, taskStatus: 'REPORTED', sessionCount: 2 });
    expect(result.events.map((event) => event.phase)).toEqual([
      'ROOM_CREATED', 'ORCHESTRATOR_SESSION', 'TASK_BOUND', 'TASK_STARTED', 'WORKER_PREPARED',
      'WORKER_SPAWNED', 'WORKER_REGISTERED', 'UNIT_SUBMITTED', 'UNIT_APPROVED', 'TASK_FINALIZED', 'TASK_REPORTED',
    ]);
  });

  it('keeps the pre-bind task OPEN and records ROOM_BLOCKED when existing login is unavailable', async () => {
    const { paths, projectDir } = setup();
    const adapter = new FakeGoldenAdapter('auth-failure');
    const result = await runCodexGoldenPath(
      paths,
      { ...options(projectDir), adapterFactory: () => adapter },
      { supervisorRecovery: createSupervisorRecovery(paths) },
    );

    expect(result).toMatchObject({ ok: false, taskStatus: 'OPEN', sessionCount: 0, error: { code: 'provider_auth', stage: 'pre_bind' } });
    const snapshot = readTaskMetadata(paths, result.taskId)!;
    expect(snapshot.status).toBe('OPEN');
    expect(snapshot).not.toHaveProperty('orchestrator');
    expect(snapshot).not.toHaveProperty('blockCause');
    expect(result.events.map((event) => event.phase)).toEqual(['ROOM_CREATED', 'ROOM_BLOCKED']);
    expect(listOperationalRequests(paths, result.taskId)).toEqual([
      expect.objectContaining({ reason: 'provider_auth', provider: 'codex' }),
    ]);
    expect(adapter.closed).toBe(true);
  });

  it('does not retry an ambiguous worker spawn or produce a false report', async () => {
    const { paths, projectDir } = setup();
    const adapter = new FakeGoldenAdapter('delivery-unknown');
    const result = await runCodexGoldenPath(
      paths,
      { ...options(projectDir), adapterFactory: () => adapter },
      { supervisorRecovery: createSupervisorRecovery(paths) },
    );

    expect(result).toMatchObject({ ok: false, taskStatus: 'IN_PROGRESS', sessionCount: 1, report: null, error: { code: 'delivery_unknown' } });
    expect(adapter.assignments).toHaveLength(1);
    expect(result.events.at(-1)?.phase).toBe('DELIVERY_UNKNOWN');
    expect(readTaskMetadata(paths, result.taskId)?.status).not.toBe('REPORTED');
  });

  it('fails before FINALIZE when the provider returns duplicate session identity', async () => {
    const { paths, projectDir } = setup();
    const adapter = new FakeGoldenAdapter('duplicate-session');
    const result = await runCodexGoldenPath(
      paths,
      { ...options(projectDir), adapterFactory: () => adapter },
      { supervisorRecovery: createSupervisorRecovery(paths) },
    );

    expect(result).toMatchObject({ ok: false, taskStatus: 'IN_PROGRESS', sessionCount: 2, report: null });
    expect(result.events.map((event) => event.phase)).not.toContain('TASK_FINALIZED');
    expect(readTaskMetadata(paths, result.taskId)?.status).toBe('IN_PROGRESS');
  });

  it('releases the demo writer lease even when adapter shutdown fails', async () => {
    const { paths, projectDir } = setup();
    await expect(runCodexGoldenPath(
      paths,
      { ...options(projectDir), adapterFactory: () => new FakeGoldenAdapter('close-failure') },
      { supervisorRecovery: createSupervisorRecovery(paths) },
    )).rejects.toThrow('injected close failure');

    const writer = acquireDemoWriterLock(paths.baseDir, 'after-close-failure');
    writer.release();
  });

  it('does not append to or disclose a room owned by another task', async () => {
    const { paths, projectDir } = setup();
    writeRoomManifest(paths.baseDir, {
      schemaVersion: 1,
      roomId: options(projectDir).roomId,
      taskId: 'TASK-FOREIGN',
      leaseEpoch: 7,
    });
    appendRoomEvent(paths.baseDir, {
      roomId: options(projectDir).roomId,
      taskId: 'TASK-FOREIGN',
      leaseEpoch: 7,
      phase: 'ROOM_CREATED',
      payload: { project: 'foreign-room', writerLease: 'foreign' },
    });
    const roomDir = path.join(paths.baseDir, 'rooms', options(projectDir).roomId);
    const eventPath = path.join(roomDir, 'events.jsonl');
    const beforeEvents = fs.readFileSync(eventPath);
    const beforeEntries = fs.readdirSync(roomDir).sort();

    const result = await runCodexGoldenPath(paths, {
      ...options(projectDir),
      adapterFactory: () => new FakeGoldenAdapter(),
    }, { supervisorRecovery: createSupervisorRecovery(paths) });

    expect(result).toMatchObject({
      ok: false,
      taskStatus: 'OPEN',
      events: [],
      error: { code: 'runtime_failed', stage: 'runtime' },
    });
    expect(readRoomManifest(paths.baseDir, options(projectDir).roomId)).toMatchObject({
      taskId: 'TASK-FOREIGN',
      leaseEpoch: 7,
    });
    expect(fs.readFileSync(eventPath)).toEqual(beforeEvents);
    expect(fs.readdirSync(roomDir).sort()).toEqual(beforeEntries);
    expect(JSON.stringify(result)).not.toContain('TASK-FOREIGN');
    expect(JSON.stringify(result)).not.toContain('foreign-room-must-remain-unchanged');
  });

  it('rejects a concurrent shared-checkout demo writer before creating another task', async () => {
    const { paths, projectDir } = setup();
    const writer = acquireDemoWriterLock(paths.baseDir, 'held-by-test');
    try {
      await expect(runCodexGoldenPath(
        paths,
        { ...options(projectDir), adapterFactory: () => new FakeGoldenAdapter() },
        { supervisorRecovery: createSupervisorRecovery(paths) },
      )).rejects.toThrow(/lock is busy/i);
      expect(readTaskMetadata(paths, options(projectDir).taskId)).toBeNull();
    } finally {
      writer.release();
    }
  });
});
