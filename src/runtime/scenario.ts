import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { ClaudeAuthenticationError, ClaudeLocalAdapter, type ClaudeLocalAdapterOptions, type ClaudeSession } from '../agents/adapters/claude.js';
import { CodexAppServerAdapter, CodexAuthenticationError, type CodexAppServerAdapterOptions, type CodexSession } from '../agents/adapters/codex.js';
import { mergeEvidence } from '../orchestration/evidence.js';
import { createPipelineTask, runPipeline } from '../orchestration/pipeline.js';
import { renderReport } from '../orchestration/report.js';
import { appendRoomEvent, ensureRoomCreated } from '../state/room-events.js';
import type { ZigrixPaths } from '../state/paths.js';
import { digestValue, readTaskMetadata } from '../state/task-store.js';
import { coordinateTask } from './coordinator.js';
import { writeRoomManifest } from './rooms/manifest.js';
import type { NativeGatewaySupervisor } from './supervisor.js';
import type { AgentSessionAdapter, WorkerAssignment, WorkerResult, WorkerSession } from './types.js';
import { createRoomWorktree, repositoryDetails } from './worktree.js';

type ScenarioSession = WorkerSession;
type SteerOutcome = { acknowledged: boolean; consumed?: boolean; reason?: string };

/**
 * A provider interrupt receipt proves acknowledgement only. Adapters that return a richer typed
 * outcome keep it; a bare receipt is never upgraded to proven consumption.
 */
function normalizeInterruptOutcome(value: unknown): SteerOutcome {
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && typeof (value as SteerOutcome).acknowledged === 'boolean') {
    return value as SteerOutcome;
  }
  return { acknowledged: true };
}

type ScenarioAdapter = AgentSessionAdapter & {
  start(): Promise<void>;
  openOrchestratorSession(): Promise<ScenarioSession>;
  close(): void | Promise<void>;
  readonly sessionCount: number;
  readonly sessionIds?: readonly string[];
  readAccount?: () => Promise<unknown>;
  steer?: (request: { session: ScenarioSession; kind: 'input' | 'interrupt'; payload: unknown; turnId?: string }) => Promise<SteerOutcome>;
  interrupt?: (session: ScenarioSession) => Promise<unknown>;
};

export type ScenarioRoomAdapterFactory = (input: { roomId: string; taskId: string; provider: 'codex' | 'claude'; projectDir: string }) => ScenarioAdapter;
export type ScenarioCOptions = {
  title: string;
  description: string;
  workerPrompt: string;
  repoPath: string;
  codex?: CodexAppServerAdapterOptions;
  claude?: ClaudeLocalAdapterOptions;
  /** Per-room provider mix; defaults to one Codex room and one Claude room. */
  providers?: readonly ['codex' | 'claude', 'codex' | 'claude'];
  /** Per-repository settings keyed by canonical repository identity, taken from the loaded config. */
  repositories?: Readonly<Record<string, { defaultBaseRef?: string }>>;
  adapterFactory?: ScenarioRoomAdapterFactory;
};
export type ScenarioCServices = { supervisor: Pick<NativeGatewaySupervisor, 'sessions' | 'scheduler' | 'recovery'> };
export type ScenarioRoomResult = {
  roomId: string;
  taskId: string;
  taskStatus: string;
  sessionCount: number;
  provenance: { repoIdentity: string; baseSha: string; branch: string; headSha: string; worktreePath: string } | null;
  error?: { code: 'provider_auth' | 'provider_quota' | 'runtime_failed'; stage: string };
};
export type ScenarioCResult = { ok: boolean; rooms: ScenarioRoomResult[] };

const AGENT = 'scenario-orchestrator';
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const safe = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, '-');
const git = (cwd: string, args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

function persistReport(paths: ZigrixPaths, taskId: string, report: string): string {
  const dir = path.join(paths.evidenceDir, taskId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, '_report.md');
  fs.writeFileSync(target, report, { encoding: 'utf8', mode: 0o600 });
  return crypto.createHash('sha256').update(report, 'utf8').digest('hex');
}

function providerFor(roomIndex: number, options: ScenarioCOptions): 'codex' | 'claude' {
  return options.providers?.[roomIndex] ?? (roomIndex === 0 ? 'codex' : 'claude');
}

function defaultAdapter(provider: 'codex' | 'claude', projectDir: string, options: ScenarioCOptions): ScenarioAdapter {
  return provider === 'codex'
    ? new CodexAppServerAdapter({ ...options.codex, cwd: projectDir })
    : new ClaudeLocalAdapter({ ...options.claude, cwd: projectDir });
}
type ProviderFailureReason = 'provider_auth' | 'provider_quota';

type ProviderFailure = { reason: ProviderFailureReason; stage: string };

function classifyProviderFailure(error: unknown, stage: string): ProviderFailure | undefined {
  if (error instanceof CodexAuthenticationError || error instanceof ClaudeAuthenticationError ||
      (error !== null && typeof error === 'object' && (error as { code?: unknown }).code === 'provider_auth')) {
    return { reason: 'provider_auth', stage };
  }
  const record = error !== null && typeof error === 'object' ? error as { code?: unknown; detail?: unknown; message?: unknown } : undefined;
  const detail = typeof record?.detail === 'string' ? record.detail
    : typeof record?.message === 'string' ? record.message
      : '';
  if (record?.code === 'provider_quota' || /\b(?:quota|rate[ _-]?limit(?:ed|ing)?|too many requests)\b/i.test(detail)) {
    return { reason: 'provider_quota', stage };
  }
  return undefined;
}

class ScenarioProviderFailure extends Error {
  constructor(readonly failure: ProviderFailure) {
    super(failure.stage);
  }
}

async function waitForAdmission(supervisor: ScenarioCServices['supervisor'], id: string): Promise<void> {
  const scheduler = supervisor.scheduler;
  if (!scheduler) throw new Error('Scenario requires a leader supervisor scheduler');
  while (scheduler.get(id)?.state === 'QUEUED') await sleep(5);
  if (scheduler.get(id)?.state !== 'RUNNING') throw new Error(`Scheduled session was not admitted: ${id}`);
}

async function runRoom(paths: ZigrixPaths, options: ScenarioCOptions, services: ScenarioCServices, roomIndex: number, baseRef: string): Promise<ScenarioRoomResult> {
  const provider = providerFor(roomIndex, options);
  const taskId = `scenario-${Date.now()}-${process.pid}-${roomIndex}`;
  const roomId = `room-${safe(taskId)}`;
  const scheduler = services.supervisor.scheduler;
  const sessions = services.supervisor.sessions;
  if (!scheduler || !sessions) throw new Error('Scenario requires a leader supervisor with scheduler and session registry');
  let adapter: ScenarioAdapter | undefined;
  let sessionCount = 0;
  let provenance: ScenarioRoomResult['provenance'] = null;
  const unregister = new Map<string, () => void>();
  const scheduled = new Set<string>();
  let activeScheduleId: string | undefined;
  let roomBlocked = false;
  let outcome: ScenarioRoomResult | undefined;
  /**
   * Blocks the scheduler slot still held by the failing session, then records the authoritative
   * room-level block. A session whose admission already completed (the orchestrator, once its
   * session is open) holds no slot, so `ROOM_BLOCKED` plus the unresolved System request is the
   * only truthful signal for that stage — no scheduler transition is fabricated.
   */
  const blockProviderFailure = async (failure: ProviderFailure, scheduleId = activeScheduleId) => {
    if (roomBlocked) return;
    roomBlocked = true;
    if (scheduleId && scheduler.get(scheduleId)?.state === 'RUNNING') {
      scheduler.block(scheduleId, failure.reason);
      scheduled.delete(scheduleId);
    }
    appendRoomEvent(paths.baseDir, {
      roomId, taskId, leaseEpoch: 1, phase: 'ROOM_BLOCKED',
      payload: { stage: failure.stage, reason: failure.reason, provider },
    });
    await services.supervisor.recovery.requestProviderBlock({
      taskId,
      reason: failure.reason,
      requestId: digestValue({ schemaVersion: 1, scope: 'scenario-provider-block', roomId, taskId, provider, ...failure }),
      provider,
      detail: `${provider} provider failure during ${failure.stage}`,
    });
  };
  const providerStage = async <T>(stage: string, operation: () => T | Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      const failure = classifyProviderFailure(error, stage);
      if (failure) throw new ScenarioProviderFailure(failure);
      throw error;
    }
  };
  const complete = (id: string) => {
    if (scheduled.delete(id) && scheduler.get(id)?.state === 'RUNNING') scheduler.complete(id);
  };
  try {
    const handoff = createRoomWorktree({
      repoPath: options.repoPath, taskId, roomId, baseRef,
    });
    const creation = createPipelineTask(paths, {
      title: `${options.title} (${provider})`, description: options.description, taskId,
      projectDir: handoff.worktree.path, orchestratorAgentId: AGENT, requiredAgents: [AGENT], requireQa: false, requireSecurity: false,
    });
    if (!creation.ok) throw new Error(`CREATE_TASK failed: ${String(creation.operation)}`);
    writeRoomManifest(paths.baseDir, { schemaVersion: 1, roomId, taskId, leaseEpoch: 1, repo: handoff.repo, base: handoff.base, worktree: handoff.worktree });
    ensureRoomCreated(paths.baseDir, { schemaVersion: 1, roomId, taskId, leaseEpoch: 1 }, { project: handoff.worktree.path, writerLease: 'scenario' });

    adapter = options.adapterFactory?.({ roomId, taskId, provider, projectDir: handoff.worktree.path }) ?? defaultAdapter(provider, handoff.worktree.path, options);
    const orchestratorScheduleId = `${roomId}:orchestrator`;
    scheduler.enqueue({ id: orchestratorScheduleId, roomId, provider });
    scheduled.add(orchestratorScheduleId);
    activeScheduleId = orchestratorScheduleId;
    await waitForAdmission(services.supervisor, orchestratorScheduleId);
    await providerStage('provider_start', async () => {
      await adapter!.start();
      await adapter!.readAccount?.();
    });
    const orchestrator = await providerStage('orchestrator_open', () => adapter!.openOrchestratorSession());
    const orchestratorRecipient = `${provider}:${orchestrator.sessionId}`;
    unregister.set(orchestratorRecipient, sessions.register({ roomId, taskId, recipient: orchestratorRecipient, provider: async (request) => {
      try {
        if (request.kind === 'interrupt' && adapter!.interrupt) return normalizeInterruptOutcome(await adapter!.interrupt(orchestrator));
        if (adapter!.steer) return await adapter!.steer({ session: orchestrator, kind: request.kind, payload: request.payload, turnId: request.turnId });
        return { acknowledged: false, reason: 'unsupported' };
      } catch (error) {
        const failure = classifyProviderFailure(error, 'steer');
        if (failure) await blockProviderFailure(failure, orchestratorScheduleId);
        throw error;
      }
    } }));
    complete(orchestratorScheduleId);

    let workerOrdinal = 0;
    const workerSchedules = new Map<string, string>();
    const wrapped: AgentSessionAdapter = {
      async spawnWorker(assignment: WorkerAssignment): Promise<WorkerSession> {
        const ordinal = ++workerOrdinal;
        const scheduleId = `${roomId}:worker:${ordinal}`;
        scheduler.enqueue({ id: scheduleId, roomId, provider });
        scheduled.add(scheduleId);
        await waitForAdmission(services.supervisor, scheduleId);
        activeScheduleId = scheduleId;
        const worker = await providerStage('worker_spawn', () => adapter!.spawnWorker(assignment));
        workerSchedules.set(worker.sessionId, scheduleId);
        const recipient = `${provider}:${worker.sessionId}`;
        unregister.set(recipient, sessions.register({ roomId, taskId, recipient, provider: async (request) => {
          try {
            if (request.kind === 'interrupt' && adapter!.interrupt) return normalizeInterruptOutcome(await adapter!.interrupt(worker));
            if (adapter!.steer) return await adapter!.steer({ session: worker, kind: request.kind, payload: request.payload, turnId: request.turnId });
            return { acknowledged: false, reason: 'unsupported' };
          } catch (error) {
            const failure = classifyProviderFailure(error, 'steer');
            if (failure) await blockProviderFailure(failure, workerSchedules.get(worker.sessionId));
            throw error;
          }
        } }));
        return worker;
      },
      async awaitUnitResult(assignment, session): Promise<WorkerResult> {
        const scheduleId = workerSchedules.get(session.sessionId);
        activeScheduleId = scheduleId;
        try {
          return await providerStage('worker_await', () => adapter!.awaitUnitResult(assignment, session));
        } catch (error) {
          if (error instanceof ScenarioProviderFailure) await blockProviderFailure(error.failure, scheduleId);
          throw error;
        } finally {
          complete(scheduleId ?? '');
        }
      },
      capabilities: adapter.capabilities,
    };
    await coordinateTask({
      paths, adapter: wrapped, qaAccepted: true, securityAccepted: true,
      pipeline: { taskId, title: `${options.title} (${provider})`, description: options.description, projectDir: handoff.worktree.path, orchestratorAgentId: AGENT, orchestratorSessionKey: orchestrator.sessionKey, orchestratorSessionId: orchestrator.sessionId, requiredAgents: [AGENT] },
      pipelineRunner: runPipeline,
      units: [{ unitId: 'unit-1', title: 'Scenario worker', owner: AGENT, eligibleAgents: [AGENT], agentId: AGENT, label: `${provider}-worker`, promptDigest: digestValue(options.workerPrompt), prompt: options.workerPrompt }],
      prepareReport: ({ taskId: preparedTaskId }) => {
        const merged = mergeEvidence(paths, { taskId: preparedTaskId, requiredAgents: [AGENT], requireQa: false });
        if (merged?.ok !== true || !merged.complete) throw new Error('Scenario evidence is incomplete');
        const rendered = renderReport(paths, { taskId: preparedTaskId, recordEvents: false });
        if (rendered?.ok !== true || !rendered.complete || typeof rendered.report !== 'string') throw new Error('Scenario report is incomplete');
        provenance = { repoIdentity: handoff.repo.identity, baseSha: handoff.base.sha, branch: handoff.worktree.branch, headSha: git(handoff.worktree.path, ['rev-parse', 'HEAD']), worktreePath: handoff.worktree.path };
        const report = `${rendered.report}\n\n## Provenance\n- Repo identity: ${provenance.repoIdentity}\n- Base SHA: ${provenance.baseSha}\n- Branch: ${provenance.branch}\n- Head SHA: ${provenance.headSha}\n- Worktree path: ${provenance.worktreePath}\n`;
        return { reportDigest: persistReport(paths, preparedTaskId, report) };
      },
    });
    sessionCount = adapter.sessionCount;
    return outcome = { roomId, taskId, taskStatus: readTaskMetadata(paths, taskId)?.status ?? 'UNKNOWN', sessionCount, provenance };
  } catch (error) {
    if (error instanceof ScenarioProviderFailure) {
      await blockProviderFailure(error.failure);
      return outcome = {
        roomId, taskId, taskStatus: readTaskMetadata(paths, taskId)?.status ?? 'UNKNOWN',
        sessionCount: adapter?.sessionCount ?? sessionCount, provenance,
        error: { code: error.failure.reason, stage: error.failure.stage },
      };
    }
    return outcome = { roomId, taskId, taskStatus: readTaskMetadata(paths, taskId)?.status ?? 'UNKNOWN', sessionCount: adapter?.sessionCount ?? sessionCount, provenance, error: { code: 'runtime_failed', stage: error instanceof Error ? error.message : 'runtime' } };
  } finally {
    for (const remove of unregister.values()) remove();
    for (const id of [...scheduled]) complete(id);
    try {
      await adapter?.close();
    } catch (error) {
      const stage = `adapter_close: ${error instanceof Error ? error.message : 'runtime'}`;
      if (outcome?.error) outcome.error = { ...outcome.error, stage: `${outcome.error.stage}; ${stage}` };
      else if (outcome) outcome.error = { code: 'runtime_failed', stage };
    }
  }
}

export async function runScenarioC(paths: ZigrixPaths, options: ScenarioCOptions, services: ScenarioCServices): Promise<ScenarioCResult> {
  const baseRef = options.repositories?.[repositoryDetails(options.repoPath).identity]?.defaultBaseRef ?? 'HEAD';
  const rooms = await Promise.all([runRoom(paths, options, services, 0, baseRef), runRoom(paths, options, services, 1, baseRef)]);
  return { ok: rooms.every((room) => room.taskStatus === 'REPORTED' && room.error === undefined), rooms };
}
