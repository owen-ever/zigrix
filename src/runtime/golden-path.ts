import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  CodexAppServerAdapter,
  CodexAuthenticationError,
  CodexDeliveryUnknownError,
  type CodexAppServerAdapterOptions,
  type CodexSession,
} from '../agents/adapters/codex.js';
import { mergeEvidence } from '../orchestration/evidence.js';
import { createPipelineTask, runPipeline } from '../orchestration/pipeline.js';
import { renderReport } from '../orchestration/report.js';
import { appendRoomEvent, ensureRoomCreated, readRoomEvents, type RoomEvent } from '../state/room-events.js';
import type { ZigrixPaths } from '../state/paths.js';
import { digestValue, readTaskMetadata } from '../state/task-store.js';
import { acquireDemoWriterLock, readRoomManifest } from './rooms/manifest.js';
import { coordinateTask } from './coordinator.js';
import type { AgentSessionAdapter, SupervisorRecovery } from './types.js';

const DEMO_AGENT_ID = 'codex-demo';
const DEMO_UNIT_ID = 'unit-1';

export type GoldenPathAdapter = AgentSessionAdapter & {
  start(): Promise<void>;
  readAccount(): Promise<unknown>;
  openOrchestratorSession(): Promise<CodexSession>;
  close(): void | Promise<void>;
  readonly sessionCount: number;
  readonly sessionIds: readonly string[];
};

export type CodexGoldenPathOptions = {
  title: string;
  description: string;
  projectDir: string;
  workerPrompt: string;
  taskId?: string;
  roomId?: string;
  codex?: CodexAppServerAdapterOptions;
  adapterFactory?: () => GoldenPathAdapter;
};

export type GoldenPathServices = {
  supervisorRecovery: Pick<SupervisorRecovery, 'requestProviderBlock'>;
};

export type CodexGoldenPathResult = {
  ok: boolean;
  taskId: string;
  roomId: string;
  taskStatus: string;
  sessionCount: number;
  report: string | null;
  events: RoomEvent[];
  error?: { code: 'provider_auth' | 'delivery_unknown' | 'runtime_failed'; stage: string };
};

function safeIdSuffix(taskId: string): string {
  return taskId.replace(/[^A-Za-z0-9._-]/g, '-');
}

function eventPayload(event: { revision: number; unitId?: string; assignmentEpoch?: number }): Record<string, unknown> {
  return {
    revision: event.revision,
    ...(event.unitId === undefined ? {} : { unitId: event.unitId }),
    ...(event.assignmentEpoch === undefined ? {} : { assignmentEpoch: event.assignmentEpoch }),
  };
}

function persistReport(paths: ZigrixPaths, taskId: string, report: string): { path: string; digest: string } {
  const taskDir = path.join(paths.evidenceDir, taskId);
  fs.mkdirSync(taskDir, { recursive: true, mode: 0o700 });
  const reportPath = path.join(taskDir, '_report.md');
  const temporaryPath = `${reportPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, report, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    const fileDescriptor = fs.openSync(temporaryPath, 'r');
    try {
      fs.fsyncSync(fileDescriptor);
    } finally {
      fs.closeSync(fileDescriptor);
    }
    fs.renameSync(temporaryPath, reportPath);
    const directoryDescriptor = fs.openSync(taskDir, 'r');
    try {
      fs.fsyncSync(directoryDescriptor);
    } finally {
      fs.closeSync(directoryDescriptor);
    }
  } catch (error) {
    let cleanupError: unknown;
    try {
      fs.unlinkSync(temporaryPath);
    } catch (candidate) {
      if (!(candidate instanceof Error && 'code' in candidate && candidate.code === 'ENOENT')) cleanupError = candidate;
    }
    if (cleanupError !== undefined) {
      throw new AggregateError([error, cleanupError], 'Report persistence and temporary-file cleanup both failed');
    }
    throw error;
  }
  return {
    path: reportPath,
    digest: crypto.createHash('sha256').update(report, 'utf8').digest('hex'),
  };
}

export async function runCodexGoldenPath(
  paths: ZigrixPaths,
  options: CodexGoldenPathOptions,
  services: GoldenPathServices,
): Promise<CodexGoldenPathResult> {
  const operationId = `codex-demo-${process.pid}-${Date.now()}`;
  const writer = acquireDemoWriterLock(paths.baseDir, operationId);
  let adapter: GoldenPathAdapter | undefined;
  let taskId = options.taskId ?? '';
  let roomId = options.roomId ?? '';
  let leaseEpoch = 1;
  let roomCreated = false;
  try {
    const creation = createPipelineTask(paths, {
      title: options.title,
      description: options.description,
      taskId: options.taskId,
      projectDir: path.resolve(options.projectDir),
      orchestratorAgentId: DEMO_AGENT_ID,
      requiredAgents: [DEMO_AGENT_ID],
      requireQa: false,
      requireSecurity: false,
    });
    taskId = creation.taskId;
    roomId ||= `room-${safeIdSuffix(taskId)}`;
    const existingCreation = creation.ok && creation.created.outcome === 'idempotent';
    if (!creation.ok) {
      return {
        ok: false,
        taskId,
        roomId,
        taskStatus: readTaskMetadata(paths, taskId)?.status ?? 'UNKNOWN',
        sessionCount: 0,
        report: null,
        events: [],
        error: { code: 'runtime_failed', stage: String(creation.operation) },
      };
    }

    if (existingCreation && creation.created.snapshot.status !== 'OPEN') {
      return {
        ok: false,
        taskId,
        roomId,
        taskStatus: creation.created.snapshot.status,
        sessionCount: 0,
        report: null,
        events: [],
        error: { code: 'runtime_failed', stage: 'CREATE_TASK' },
      };
    }
    leaseEpoch = 1;
    const roomCreation = ensureRoomCreated(
      paths.baseDir,
      { schemaVersion: 1, roomId, taskId, leaseEpoch },
      { project: 'shared-checkout', writerLease: 'demo-writer' },
    );
    if (existingCreation && !roomCreation.created) {
      return {
        ok: false,
        taskId,
        roomId,
        taskStatus: creation.created.snapshot.status,
        sessionCount: 0,
        report: null,
        events: [],
        error: { code: 'runtime_failed', stage: 'CREATE_TASK' },
      };
    }
    roomCreated = true;

    adapter = options.adapterFactory?.() ?? new CodexAppServerAdapter({
      ...options.codex,
      cwd: options.codex?.cwd ?? path.resolve(options.projectDir),
    });
    try {
      await adapter.start();
      await adapter.readAccount();
    } catch (error) {
      if (error instanceof CodexAuthenticationError) {
        await services.supervisorRecovery.requestProviderBlock({
          taskId,
          reason: 'provider_auth',
          requestId: digestValue({
            schemaVersion: 1,
            scope: 'zigrix-pre-bind-provider-block',
            taskId,
            roomId,
            reason: 'provider_auth',
          }),
          provider: 'codex',
          detail: 'Codex account unavailable before orchestrator binding',
        });
        appendRoomEvent(paths.baseDir, {
          roomId,
          taskId,
          leaseEpoch,
          phase: 'ROOM_BLOCKED',
          payload: { stage: 'pre_bind', reason: 'provider_auth', provider: 'codex' },
        });
        return {
          ok: false,
          taskId,
          roomId,
          taskStatus: readTaskMetadata(paths, taskId)?.status ?? 'UNKNOWN',
          sessionCount: adapter.sessionCount,
          report: null,
          events: readRoomEvents(paths.baseDir, roomId),
          error: { code: 'provider_auth', stage: 'pre_bind' },
        };
      }
      throw error;
    }

    const orchestrator = await adapter.openOrchestratorSession();
    appendRoomEvent(paths.baseDir, {
      roomId,
      taskId,
      leaseEpoch,
      phase: 'ORCHESTRATOR_SESSION',
      payload: { provider: 'codex', role: 'orchestrator', sessionOrdinal: 1 },
    });

    let preparedReport: string | null = null;
    const result = await coordinateTask({
      paths,
      adapter,
      qaAccepted: true,
      securityAccepted: true,
      pipeline: {
        taskId,
        title: options.title,
        description: options.description,
        projectDir: path.resolve(options.projectDir),
        orchestratorAgentId: DEMO_AGENT_ID,
        orchestratorSessionKey: orchestrator.sessionKey,
        orchestratorSessionId: orchestrator.sessionId,
        requiredAgents: [DEMO_AGENT_ID],
      },
      pipelineRunner: (runnerPaths, params) => {
        const pipeline = runPipeline(runnerPaths, params);
        if (pipeline.ok === true) {
          const binding = readTaskMetadata(paths, taskId)?.orchestrator;
          if (!binding ||
              binding.agentId !== DEMO_AGENT_ID ||
              binding.sessionKey !== orchestrator.sessionKey ||
              binding.sessionId !== orchestrator.sessionId ||
              !Number.isInteger(binding.bindingEpoch) ||
              binding.bindingEpoch < 1) {
            throw new Error('Golden-path pipeline did not persist the expected orchestrator binding');
          }
          appendRoomEvent(paths.baseDir, {
            roomId,
            taskId,
            leaseEpoch,
            phase: 'TASK_BOUND',
            payload: { bindingEpoch: binding.bindingEpoch },
          });
        }
        return pipeline;
      },
      units: [{
        unitId: DEMO_UNIT_ID,
        title: 'Codex golden-path worker',
        owner: DEMO_AGENT_ID,
        eligibleAgents: [DEMO_AGENT_ID],
        agentId: DEMO_AGENT_ID,
        label: 'codex-worker',
        promptDigest: digestValue(options.workerPrompt),
        prompt: options.workerPrompt,
      }],
      prepareReport: ({ taskId: preparedTaskId }) => {
        const sessionIds = [...adapter!.sessionIds];
        if (sessionIds.length !== 2 || new Set(sessionIds).size !== 2 || !sessionIds.includes(orchestrator.sessionId)) {
          throw new Error('Golden path requires exactly two distinct Codex sessions before finalization');
        }
        const merged = mergeEvidence(paths, { taskId: preparedTaskId, requiredAgents: [DEMO_AGENT_ID], requireQa: false });
        if (merged?.ok !== true || merged.complete !== true) {
          throw new Error('Golden-path evidence is incomplete before finalization');
        }
        const rendered = renderReport(paths, { taskId: preparedTaskId, recordEvents: false });
        if (rendered?.ok !== true || rendered.complete !== true || typeof rendered.report !== 'string' || rendered.report.length === 0) {
          throw new Error('Golden-path report could not be rendered completely before finalization');
        }
        const persisted = persistReport(paths, preparedTaskId, rendered.report);
        preparedReport = rendered.report;
        return { reportDigest: persisted.digest };
      },
      onLifecycleEvent: async (event) => {
        appendRoomEvent(paths.baseDir, {
          roomId,
          taskId,
          leaseEpoch,
          phase: event.phase,
          payload: eventPayload(event),
        });
      },
    });

    if (preparedReport === null) throw new Error('Golden-path report was not prepared');
    return {
      ok: true,
      taskId,
      roomId,
      taskStatus: result.status,
      sessionCount: adapter.sessionCount,
      report: preparedReport,
      events: readRoomEvents(paths.baseDir, roomId),
    };
  } catch (error) {
    const deliveryUnknown = error instanceof CodexDeliveryUnknownError;
    const manifest = roomId ? readRoomManifest(paths.baseDir, roomId) : null;
    const ownsRoom = Boolean(taskId && manifest?.taskId === taskId);
    if (ownsRoom && roomCreated) {
      appendRoomEvent(paths.baseDir, {
        roomId,
        taskId,
        leaseEpoch,
        phase: deliveryUnknown ? 'DELIVERY_UNKNOWN' : 'ROOM_FAILED',
        payload: { stage: deliveryUnknown ? 'provider_write' : 'runtime', code: deliveryUnknown ? 'delivery_unknown' : 'runtime_failed' },
      });
    }
    return {
      ok: false,
      taskId,
      roomId,
      taskStatus: taskId ? readTaskMetadata(paths, taskId)?.status ?? 'UNKNOWN' : 'UNKNOWN',
      sessionCount: adapter?.sessionCount ?? 0,
      report: null,
      events: ownsRoom && roomCreated ? readRoomEvents(paths.baseDir, roomId) : [],
      error: { code: deliveryUnknown ? 'delivery_unknown' : 'runtime_failed', stage: deliveryUnknown ? 'provider_write' : 'runtime' },
    };
  } finally {
    try {
      await adapter?.close();
    } finally {
      writer.release();
    }
  }
}
