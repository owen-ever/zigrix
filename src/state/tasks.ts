import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { rebuildTaskIndex } from './task-audit.js';
import {
  bindInitialOrchestrator,
  createTask as commitCreateTask,
  executeTaskCommand,
  listOperationalRequests,
  localOperatorPrincipal,
  recordStaleDetection,
  requestTaskBlock,
  resolveBlockRequest,
  resolveOrchestratorPrincipal,
  resolveWorkerPrincipal,
  type BindOrchestratorCommand,
  type CreateTaskInput,
  type SnapshotCommand,
  type TopLevelCommand,
} from './task-commands.js';
import {
  resolveRuntimeGeneration,
  type CommandPrincipal,
  type CommitResult,
  type OrchestratorPrincipal,
  type TaskMetadataV2,
} from './task-model.js';
import { TaskContractError } from './task-model.js';
import { canonicalTaskId, normalizeLegacyV1, readTaskMetadata } from './task-store.js';
import { appendEvent, loadEvents, nowIso } from './events.js';
import { ensureBaseState, type ZigrixPaths } from './paths.js';

export type WorkPackage = {
  id: string;
  key: string;
  title: string;
  parallel: boolean;
};

export type ExecutionUnit = {
  id: string;
  title: string;
  kind: string;
  owner: string;
  workPackage: string;
  dependsOn: string[];
  parallel: boolean;
  status: string;
  dod: string;
};

type LegacyReaderFields = {
  workerSessions: Record<string, unknown>;
  orchestratorId?: string;
  orchestratorSessionKey?: string;
  orchestratorSessionId?: string;
  selectedAgents?: string[];
  workPackages?: WorkPackage[];
  executionUnits?: ExecutionUnit[];
  baselineRequiredAgents?: string[];
  candidateAgents?: string[];
  requiredRoles?: string[];
  optionalRoles?: string[];
  roleAgentMap?: Record<string, string[]>;
  qaAgentId?: string;
  nextAction?: string;
  resumeHint?: string;
  staleReason?: string;
  staleReasons?: string[];
};

/** Read-only compatibility projection. Mutations must use task commands. */
type TaskReaderRequired = Pick<TaskMetadataV2,
  'taskId' | 'title' | 'description' | 'scale' | 'status' | 'createdAt' | 'updatedAt' | 'requiredAgents'>;
export type ZigrixTask = TaskReaderRequired &
  Partial<Omit<TaskMetadataV2, keyof TaskReaderRequired>> &
  LegacyReaderFields;

export type StaleReasonCode = 'stale_timeout' | 'session_dead' | 'missing_session_mapping';

export type SessionDiagnosis = {
  scope: 'orchestrator' | 'worker';
  agentId: string;
  sessionKey: string;
  sessionId: string | null;
  mappingSource: 'explicit' | 'parsed' | 'sessions_json' | 'none';
  state: 'active' | 'deleted' | 'missing';
  reason: 'session_dead' | 'missing_session_mapping' | null;
  activePath: string | null;
  deletedPath: string | null;
};

export type StaleTaskSummary = {
  taskId: string;
  title: string;
  updatedAt: string;
  hoursThreshold: number;
  timedOut: boolean;
  reason: string;
  reasonCode: StaleReasonCode;
  reasons: StaleReasonCode[];
  nextAction: string;
  resumeHint: string;
  reportLine: string;
  sessions: SessionDiagnosis[];
};

type StalePolicyOptions = {
  agentsStateDir?: string | null;
  fallbackReason?: string;
};

const TASK_ID_RE = /^(DEV|TEST|TASK)-(\d{8})-(\d{3})$/;

export function resolveTaskPaths(paths: ZigrixPaths, taskId: string): {
  specPath: string;
  metaPath: string;
  legacyPath: string;
} {
  return {
    specPath: path.join(paths.tasksDir, `${taskId}.md`),
    metaPath: path.join(paths.tasksDir, `${taskId}.meta.json`),
    legacyPath: path.join(paths.tasksDir, `${taskId}.json`),
  };
}

function assignmentStatus(state: TaskMetadataV2['units'][number]['state']): string {
  if (state === 'DONE') return 'done';
  if (state === 'BLOCKED_RESULT') return 'blocked';
  if (state === 'PREPARED') return 'prepared';
  return 'dispatched';
}

function projectForLegacyReaders(snapshot: TaskMetadataV2): ZigrixTask {
  const workerSessions: Record<string, unknown> = {};
  for (const unit of snapshot.units) {
    const assignment = unit.assignments.find((candidate) => candidate.epoch === unit.currentAssignmentEpoch);
    if (!assignment) continue;
    workerSessions[assignment.agentId] = {
      status: assignmentStatus(unit.state),
      unitId: unit.id,
      assignmentEpoch: assignment.epoch,
      label: assignment.label,
      projectDir: assignment.projectDir,
      ...(assignment.sessionKey ? { sessionKey: assignment.sessionKey } : {}),
      ...(assignment.sessionId ? { sessionId: assignment.sessionId } : {}),
      ...(assignment.runId ? { runId: assignment.runId } : {}),
    };
  }
  return {
    ...structuredClone(snapshot),
    workerSessions,
    ...(snapshot.orchestrator ? {
      orchestratorId: snapshot.orchestrator.agentId,
      orchestratorSessionKey: snapshot.orchestrator.sessionKey,
      orchestratorSessionId: snapshot.orchestrator.sessionId,
    } : {}),
    executionUnits: snapshot.units.map((unit) => ({
      id: unit.id,
      title: unit.title,
      kind: 'implementation',
      owner: unit.owner,
      workPackage: '',
      dependsOn: [],
      parallel: false,
      status: unit.state === 'DONE' ? 'DONE' : unit.state === 'IN_PROGRESS' ? 'IN_PROGRESS' : 'OPEN',
      dod: '',
    })),
  };
}

function loadSnapshot(paths: ZigrixPaths, taskId: string): TaskMetadataV2 | null {
  const current = readTaskMetadata(paths, taskId);
  if (current) return current;
  return normalizeLegacyV1(paths, taskId)?.snapshot ?? null;
}

export function loadTask(paths: ZigrixPaths, taskId: string): ZigrixTask | null {
  const snapshot = loadSnapshot(paths, taskId);
  return snapshot ? projectForLegacyReaders(snapshot) : null;
}

export function listTasks(paths: ZigrixPaths): ZigrixTask[] {
  ensureBaseState(paths);
  const taskIds = new Set<string>();
  for (const name of fs.readdirSync(paths.tasksDir)) {
    const match = /^(.*?)(?:\.meta\.json|\.json)$/.exec(name);
    if (!match) continue;
    try {
      taskIds.add(canonicalTaskId(match[1]));
    } catch {
      // Ignore unrelated or malformed files in the Task directory.
    }
  }
  return [...taskIds].sort().map((taskId) => loadTask(paths, taskId)).filter((task): task is ZigrixTask => task !== null);
}

export function nextTaskId(paths: ZigrixPaths, prefix = 'DEV'): string {
  ensureBaseState(paths);
  const today = nowIso().slice(0, 10).replaceAll('-', '');
  const idPrefix = `${prefix}-${today}-`;
  let maxN = 0;
  for (const name of fs.readdirSync(paths.tasksDir)) {
    const base = name.replace(/\.(meta\.json|json|md)$/, '');
    const match = TASK_ID_RE.exec(base);
    if (match && base.startsWith(idPrefix)) maxN = Math.max(maxN, Number(match[3]));
  }
  return `${idPrefix}${String(maxN + 1).padStart(3, '0')}`;
}

/** Typed CREATE adapter. The caller owns taskId and commandId generation. */
export function createTask(paths: ZigrixPaths, input: CreateTaskInput): CommitResult {
  ensureBaseState(paths);
  return commitCreateTask(paths, input);
}

/** Strict compatibility name: first binding still requires the core bootstrap capability. */
export function bindOrchestratorSession(paths: ZigrixPaths, taskId: string, command: BindOrchestratorCommand): CommitResult {
  if (typeof taskId !== 'string' || !command || command.operation !== 'BIND_ORCHESTRATOR') {
    throw new TaskContractError('metadata_invalid', 'bindOrchestratorSession requires a typed BIND_ORCHESTRATOR command');
  }
  return bindInitialOrchestrator(paths, taskId, command);
}

/** Strict compatibility name. Raw status strings are deliberately rejected. */
export function updateTaskStatus(
  paths: ZigrixPaths,
  taskId: string,
  command: TopLevelCommand,
  principal: CommandPrincipal,
): CommitResult {
  if (!command || typeof command !== 'object' || !('operation' in command) || !principal) {
    throw new TaskContractError('metadata_invalid', 'updateTaskStatus requires a typed command and exact principal');
  }
  return executeTaskCommand(paths, taskId, command, principal);
}

export function listTaskEvents(paths: ZigrixPaths, taskId?: string): Array<Record<string, unknown>> {
  const rows = loadEvents(paths.eventsFile);
  return taskId ? rows.filter((row) => String(row.taskId ?? '') === taskId) : rows;
}

/** Compatibility operational event only; it never touches command-owned snapshot fields. */
export function recordTaskProgress(paths: ZigrixPaths, params: {
  taskId: string;
  actor: string;
  message: string;
  unitId?: string;
  workPackage?: string;
}): Record<string, unknown> | null {
  if (!loadSnapshot(paths, params.taskId)) return null;
  if (!params.actor.trim() || !params.message.trim()) throw new TaskContractError('metadata_invalid', 'Progress actor and message are required');
  return appendEvent(paths.eventsFile, {
    event: 'progress_report',
    taskId: params.taskId,
    phase: 'execution',
    actor: params.actor,
    payload: { message: params.message, unitId: params.unitId, workPackage: params.workPackage },
  });
}

function parseAgentSubagentSessionKey(sessionKey: string): { agentId: string; sessionId: string } | null {
  const matched = /^agent:([^:]+):subagent:([^:\s]+)$/.exec(sessionKey);
  return matched ? { agentId: matched[1], sessionId: matched[2] } : null;
}

function readMappedSessionId(agentsStateDir: string, agentId: string, sessionKey: string): string | null {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(agentsStateDir, agentId, 'sessions', 'sessions.json'), 'utf8')) as Record<string, unknown>;
    const entry = value[sessionKey];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const sessionId = (entry as Record<string, unknown>).sessionId;
    return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null;
  } catch {
    return null;
  }
}

function diagnoseSession(agentsStateDir: string, scope: SessionDiagnosis['scope'], agentId: string, sessionKey: string, explicitSessionId?: string): SessionDiagnosis {
  const parsed = parseAgentSubagentSessionKey(sessionKey);
  const resolvedAgentId = parsed?.agentId ?? agentId;
  const sessionId = explicitSessionId ?? parsed?.sessionId ?? readMappedSessionId(agentsStateDir, resolvedAgentId, sessionKey);
  const mappingSource: SessionDiagnosis['mappingSource'] = explicitSessionId ? 'explicit' : parsed ? 'parsed' : sessionId ? 'sessions_json' : 'none';
  if (!sessionId) return { scope, agentId: resolvedAgentId, sessionKey, sessionId: null, mappingSource, state: 'missing', reason: 'missing_session_mapping', activePath: null, deletedPath: null };
  const activePath = path.join(agentsStateDir, resolvedAgentId, 'sessions', `${sessionId}.jsonl`);
  if (fs.existsSync(activePath)) return { scope, agentId: resolvedAgentId, sessionKey, sessionId, mappingSource, state: 'active', reason: null, activePath, deletedPath: null };
  const sessionsDir = path.dirname(activePath);
  const deletedPath = fs.existsSync(sessionsDir)
    ? fs.readdirSync(sessionsDir).filter((name) => name.startsWith(`${sessionId}.jsonl.deleted.`)).sort().at(-1)
    : undefined;
  return deletedPath
    ? { scope, agentId: resolvedAgentId, sessionKey, sessionId, mappingSource, state: 'deleted', reason: 'session_dead', activePath: null, deletedPath: path.join(sessionsDir, deletedPath) }
    : { scope, agentId: resolvedAgentId, sessionKey, sessionId, mappingSource, state: 'missing', reason: null, activePath: null, deletedPath: null };
}

function diagnoseTaskSessions(task: ZigrixTask, agentsStateDir?: string | null): SessionDiagnosis[] {
  if (!agentsStateDir) return [];
  const diagnoses: SessionDiagnosis[] = [];
  if (task.orchestrator) diagnoses.push(diagnoseSession(agentsStateDir, 'orchestrator', task.orchestrator.agentId, task.orchestrator.sessionKey, task.orchestrator.sessionId));
  for (const unit of task.units ?? []) {
    const assignment = unit.assignments.find((item) => item.epoch === unit.currentAssignmentEpoch);
    if (assignment?.sessionKey) diagnoses.push(diagnoseSession(agentsStateDir, 'worker', assignment.agentId, assignment.sessionKey, assignment.sessionId));
  }
  return diagnoses;
}

function guidance(task: ZigrixTask, code: StaleReasonCode, hours: number, diagnoses: SessionDiagnosis[]): Pick<StaleTaskSummary, 'reason' | 'nextAction' | 'resumeHint' | 'reportLine'> {
  const agents = [...new Set(diagnoses.filter((item) => item.reason === code).map((item) => item.agentId))].join(', ') || 'unknown-agent';
  if (code === 'session_dead') return { reason: code, nextAction: `respawn the deleted provider session for ${agents} and re-register it before resuming ${task.taskId}`, resumeHint: `start a fresh session for ${agents}, then register its exact session binding`, reportLine: `${task.taskId}: session_dead (${agents})` };
  if (code === 'missing_session_mapping') return { reason: code, nextAction: `repair or re-register the missing session mapping for ${agents} before resuming ${task.taskId}`, resumeHint: 'register both session key and session id before continuing', reportLine: `${task.taskId}: missing_session_mapping (${agents})` };
  return { reason: code, nextAction: `inspect ${task.taskId} after ${hours}h of inactivity and let the bound orchestrator decide`, resumeHint: 'inspect audit, assignments, and evidence before issuing a transition command', reportLine: `${task.taskId}: stale_timeout (> ${hours}h)` };
}

export function findStaleTasks(paths: ZigrixPaths, hours = 24, options: StalePolicyOptions = {}): StaleTaskSummary[] {
  const cutoff = Date.now() - hours * 3_600_000;
  const latestProgress = new Map<string, string>();
  for (const event of loadEvents(paths.eventsFile)) {
    if (event.event !== 'progress_report' || typeof event.taskId !== 'string' || typeof event.ts !== 'string') continue;
    const previous = latestProgress.get(event.taskId);
    if (!previous || Date.parse(event.ts) > Date.parse(previous)) latestProgress.set(event.taskId, event.ts);
  }
  return listTasks(paths).filter((task) => task.status === 'IN_PROGRESS').flatMap((task) => {
    const updatedAt = latestProgress.get(task.taskId) ?? task.updatedAt;
    const timedOut = Number.isFinite(Date.parse(updatedAt)) && Date.parse(updatedAt) < cutoff;
    const sessions = diagnoseTaskSessions(task, options.agentsStateDir);
    const dead = sessions.some((item) => item.reason === 'session_dead');
    const missing = sessions.some((item) => item.reason === 'missing_session_mapping');
    if (!timedOut && !dead) return [];
    const reasonCode: StaleReasonCode = dead ? 'session_dead' : missing ? 'missing_session_mapping' : 'stale_timeout';
    const reasons: StaleReasonCode[] = [
      ...(timedOut ? ['stale_timeout' as const] : []),
      ...(dead ? ['session_dead' as const] : []),
      ...(missing ? ['missing_session_mapping' as const] : []),
    ];
    const text = guidance(task, reasonCode, hours, sessions);
    return [{ taskId: task.taskId, title: task.title, updatedAt, hoursThreshold: hours, timedOut,
      ...text, reason: reasonCode === 'stale_timeout' ? options.fallbackReason ?? text.reason : text.reason,
      reasonCode, reasons, sessions }];
  });
}

/** Records request-only stale detections. It never performs the BLOCK transition. */
export function applyStalePolicy(paths: ZigrixPaths, hours = 24, reason = 'stale_timeout', options: StalePolicyOptions = {}): Record<string, unknown> {
  const staleTasks = findStaleTasks(paths, hours, { ...options, fallbackReason: reason });
  const skipped = staleTasks.flatMap((summary) => {
    const snapshot = loadSnapshot(paths, summary.taskId);
    return snapshot && resolveRuntimeGeneration(snapshot) === 'legacy-openclaw'
      ? [{ taskId: summary.taskId, reason: 'legacy_generation_readonly' }]
      : [];
  });
  const changed = staleTasks.filter((summary) => !skipped.some((item) => item.taskId === summary.taskId)).map((summary) => {
    const commandId = crypto.createHash('sha256').update(`zigrix-stale-v1\0${summary.taskId}\0${summary.updatedAt}\0${summary.reason}\0${hours}`).digest('hex');
    const result = recordStaleDetection(paths, { commandId, taskId: summary.taskId, reason: summary.reason, diagnostic: {
      reasonCode: summary.reasonCode, reasons: summary.reasons, hoursThreshold: hours, timedOut: summary.timedOut,
      nextAction: summary.nextAction, resumeHint: summary.resumeHint, sessions: summary.sessions,
    } });
    return { taskId: summary.taskId, requestOnly: true, result };
  });
  return { ok: changed.every((item) => item.result.ok), requestOnly: true, hours, requestedReason: reason, count: changed.length, changed, skipped };
}

export function rebuildIndex(paths: ZigrixPaths): Record<string, unknown> {
  ensureBaseState(paths);
  return rebuildTaskIndex(paths) as unknown as Record<string, unknown>;
}

export {
  bindInitialOrchestrator,
  executeTaskCommand,
  listOperationalRequests,
  localOperatorPrincipal,
  recordStaleDetection,
  requestTaskBlock,
  resolveBlockRequest,
  resolveOrchestratorPrincipal,
  resolveWorkerPrincipal,
};
export type { BindOrchestratorCommand, CreateTaskInput, SnapshotCommand, OrchestratorPrincipal };
