import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { ZigrixConfig } from '../config/schema.js';
import {
  executeTaskCommand,
  resolveOrchestratorPrincipal,
  resolveWorkerPrincipal,
} from '../state/task-commands.js';
import type {
  CommitFailure,
  CommitResult,
  OrchestratorPrincipal,
  TaskMetadataV2,
} from '../state/task-model.js';
import { type ZigrixPaths, ensureBaseState } from '../state/paths.js';
import { digestValue, readTaskMetadata } from '../state/task-store.js';
import { resolveTaskPaths, type ZigrixTask } from '../state/tasks.js';
import { buildSpawnLabel, composeWorkerPrompt } from './prompt-compose.js';

export const DEFAULT_REQUIRED_ROLES = ['orchestrator', 'qa'] as const;

function firstNonEmpty(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return null;
}

function roleFallback(
  task: Partial<ZigrixTask> & Record<string, unknown>,
  role: (typeof DEFAULT_REQUIRED_ROLES)[number],
): string | null {
  const mapped = task.roleAgentMap?.[role];
  return Array.isArray(mapped) && mapped.length > 0 ? firstNonEmpty(mapped[0]) : null;
}

export function resolveRequiredAgents(
  task: Partial<ZigrixTask> & Record<string, unknown>,
): string[] {
  for (const key of ['requiredAgents', 'selectedAgents', 'baselineRequiredAgents']) {
    const value = task[key];
    if (Array.isArray(value) && value.length > 0) return value.map(String);
  }
  const workers = task.workerSessions;
  if (workers && typeof workers === 'object' && Object.keys(workers).length > 0) {
    return Object.keys(workers).sort();
  }
  return [...new Set([
    firstNonEmpty(task.orchestratorId) ?? roleFallback(task, 'orchestrator'),
    firstNonEmpty(task.qaAgentId) ?? roleFallback(task, 'qa'),
  ].filter((item): item is string => item !== null))];
}

function normalizePathValue(value: string | null | undefined): string {
  if (typeof value !== 'string' || value.trim().length === 0) return '';
  return path.resolve(value.trim());
}

function parseSessionKey(sessionKey: string): { agentId: string; sessionId: string } | null {
  const matched = sessionKey.match(/^agent:([^:]+):subagent:([^:\s]+)$/);
  return matched ? { agentId: matched[1], sessionId: matched[2] } : null;
}

function requiredString(value: string | undefined, field: string): string {
  const resolved = firstNonEmpty(value);
  if (!resolved) throw new Error(`${field} is required`);
  return resolved;
}

function requiredEpoch(value: number | undefined, field: string): number {
  if (!Number.isSafeInteger(value) || (value ?? 0) < 1) throw new Error(`${field} is required`);
  return value as number;
}

function deterministicCommandId(
  operation: string,
  taskId: string,
  expectedRevision: number,
  payload: unknown,
): string {
  return digestValue({
    schemaVersion: 1,
    scope: 'zigrix-orchestration',
    operation,
    taskId,
    expectedRevision,
    payload,
  });
}

type StagedPrompt = {
  tempPath: string;
  promptPath: string;
  contents: string;
};

function stagePrompt(promptPath: string, prompt: string): StagedPrompt {
  const contents = `${prompt}\n`;
  fs.mkdirSync(path.dirname(promptPath), { recursive: true });
  const tempPath = `${promptPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const descriptor = fs.openSync(tempPath, 'wx', 0o600);
  let descriptorOpen = true;
  try {
    fs.writeFileSync(descriptor, contents, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptorOpen = false;
    if (fs.readFileSync(tempPath, 'utf8') !== contents) {
      throw new Error('staged worker prompt verification failed');
    }
    return { tempPath, promptPath, contents };
  } catch (error) {
    if (descriptorOpen) {
      try {
        fs.closeSync(descriptor);
      } catch {
        // Preserve the publication failure; cleanup below is still best-effort.
      }
    }
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
}

function cleanupStagedPrompt(staged: StagedPrompt): void {
  fs.rmSync(staged.tempPath, { force: true });
}

function publishStagedPrompt(staged: StagedPrompt): void {
  fs.renameSync(staged.tempPath, staged.promptPath);
  const directory = fs.openSync(path.dirname(staged.promptPath), 'r');
  try {
    fs.fsyncSync(directory);
  } finally {
    fs.closeSync(directory);
  }
  if (fs.readFileSync(staged.promptPath, 'utf8') !== staged.contents) {
    throw new Error('published worker prompt verification failed');
  }
}

function containedEvidencePath(paths: ZigrixPaths, artifactPath: string): string {
  if (path.isAbsolute(artifactPath)) throw new Error('submission artifactPath must be relative');
  const root = path.resolve(paths.evidenceDir);
  const resolved = path.resolve(root, artifactPath);
  if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error('submission artifactPath escapes the evidence directory');
  }
  return resolved;
}

function orchestratorPrincipal(
  snapshot: TaskMetadataV2,
  params: {
    orchestratorAgentId?: string;
    orchestratorSessionKey?: string;
    orchestratorSessionId?: string;
    bindingEpoch?: number;
  },
): OrchestratorPrincipal {
  return resolveOrchestratorPrincipal(snapshot, {
    agentId: requiredString(params.orchestratorAgentId, 'orchestratorAgentId'),
    sessionKey: requiredString(params.orchestratorSessionKey, 'orchestratorSessionKey'),
    sessionId: requiredString(params.orchestratorSessionId, 'orchestratorSessionId'),
    bindingEpoch: requiredEpoch(params.bindingEpoch, 'bindingEpoch'),
  });
}

function failedCommand(
  taskId: string,
  operation: string,
  result: CommitFailure,
): Record<string, unknown> {
  return {
    ok: false,
    taskId,
    operation,
    outcome: result.outcome,
    error: result.error,
    snapshotUnchanged: result.snapshotUnchanged,
    ...(result.pending ? { pending: result.pending } : {}),
  };
}

function taskView(snapshot: TaskMetadataV2, config: ZigrixConfig): ZigrixTask {
  const roleAgentMap: Record<string, string[]> = {};
  for (const [agentId, agent] of Object.entries(config.agents.registry)) {
    if (!snapshot.requiredAgents.includes(agentId)) continue;
    roleAgentMap[agent.role] = [...(roleAgentMap[agent.role] ?? []), agentId];
  }
  const qaAgentId = Object.entries(config.agents.registry)
    .find(([agentId, agent]) => snapshot.requiredAgents.includes(agentId) && agent.role === 'qa')?.[0];
  return {
    ...snapshot,
    requiredAgents: [...snapshot.requiredAgents],
    units: [...snapshot.units],
    requests: [...snapshot.requests],
    workerSessions: {},
    ...(snapshot.orchestrator ? { orchestratorId: snapshot.orchestrator.agentId } : {}),
    ...(qaAgentId ? { qaAgentId } : {}),
    roleAgentMap,
  };
}

export function prepareWorker(
  paths: ZigrixPaths,
  config: ZigrixConfig,
  params: {
    taskId: string;
    agentId: string;
    description: string;
    constraints?: string;
    unitId?: string;
    workPackage?: string;
    dod?: string;
    projectDir?: string;
    eligibleAgents?: string[];
    orchestratorAgentId?: string;
    orchestratorSessionKey?: string;
    orchestratorSessionId?: string;
    bindingEpoch?: number;
    expectedRevision?: number;
    commandId?: string;
  },
): Record<string, unknown> | null {
  ensureBaseState(paths);
  const snapshot = readTaskMetadata(paths, params.taskId);
  if (!snapshot) return null;

  const unitId = requiredString(params.unitId, 'unitId');
  const principal = orchestratorPrincipal(snapshot, params);
  const taskPaths = resolveTaskPaths(paths, params.taskId);
  const promptPath = path.join(paths.promptsDir, `${params.taskId}-${unitId}-${params.agentId}.md`);
  const projectDir = normalizePathValue(params.projectDir ?? snapshot.projectDir);
  const spawnLabel = buildSpawnLabel(params.taskId, params.agentId);
  const composed = composeWorkerPrompt({
    paths,
    config,
    task: taskView(snapshot, config),
    agentId: params.agentId,
    description: params.description,
    constraints: params.constraints,
    unitId,
    workPackage: params.workPackage,
    dod: params.dod,
    projectDir: projectDir || null,
    promptPath,
    specPath: taskPaths.specPath,
    metaPath: taskPaths.metaPath,
  });
  const promptDigest = digestValue(composed.prompt);
  const prepared = snapshot.units.find((unit) =>
    unit.id === unitId &&
    unit.state === 'PREPARED' &&
    unit.assignments.find((assignment) =>
      assignment.epoch === unit.currentAssignmentEpoch &&
      assignment.agentId === params.agentId &&
      assignment.promptDigest === promptDigest));
  const expectedRevision = params.expectedRevision ??
    (prepared && snapshot.revision > 0 ? snapshot.revision - 1 : snapshot.revision);
  const payload = {
    unitId,
    title: params.workPackage ?? params.description,
    owner: params.agentId,
    eligibleAgents: [...new Set(params.eligibleAgents?.length ? params.eligibleAgents : [params.agentId])].sort(),
    agentId: params.agentId,
    label: spawnLabel,
    projectDir,
    promptDigest,
  };
  const commandId = params.commandId ??
    deterministicCommandId('PREPARE_WORKER', params.taskId, expectedRevision, payload);
  const stagedPrompt = stagePrompt(promptPath, composed.prompt);
  let result: CommitResult;
  try {
    result = executeTaskCommand(paths, params.taskId, {
      operation: 'PREPARE_WORKER',
      commandId,
      expectedRevision,
      ...payload,
    }, principal);
  } catch (error) {
    cleanupStagedPrompt(stagedPrompt);
    throw error;
  }
  if (!result.ok) {
    cleanupStagedPrompt(stagedPrompt);
    return failedCommand(params.taskId, 'PREPARE_WORKER', result);
  }

  try {
    publishStagedPrompt(stagedPrompt);
  } catch (error) {
    cleanupStagedPrompt(stagedPrompt);
    return {
      ok: false,
      taskId: params.taskId,
      operation: 'PREPARE_WORKER',
      outcome: 'failed',
      error: {
        code: 'prompt_publication_failed',
        message: error instanceof Error ? error.message : String(error),
      },
      snapshotUnchanged: false,
      commandCommitted: true,
      commandId,
      revision: result.snapshot.revision,
    };
  }

  const unit = result.snapshot.units.find((item) => item.id === unitId);
  const assignment = unit?.assignments.find((item) => item.epoch === unit.currentAssignmentEpoch);
  return {
    ok: true,
    taskId: params.taskId,
    agentId: params.agentId,
    role: composed.role,
    promptPath,
    prompt: composed.prompt,
    unitId,
    assignmentEpoch: assignment?.epoch,
    workPackage: params.workPackage,
    projectDir: projectDir || null,
    spawnLabel,
    commandId,
    revision: result.snapshot.revision,
    outcome: result.outcome,
    ...taskPaths,
  };
}

export function registerWorker(
  paths: ZigrixPaths,
  params: {
    taskId: string;
    agentId: string;
    sessionKey: string;
    runId?: string;
    sessionId?: string;
    unitId?: string;
    assignmentEpoch?: number;
    workPackage?: string;
    reason?: string;
    label?: string;
    projectDir?: string;
    orchestratorAgentId?: string;
    orchestratorSessionKey?: string;
    orchestratorSessionId?: string;
    bindingEpoch?: number;
    expectedRevision?: number;
    commandId?: string;
  },
): Record<string, unknown> | null {
  const snapshot = readTaskMetadata(paths, params.taskId);
  if (!snapshot) return null;

  const unitId = requiredString(params.unitId, 'unitId');
  const assignmentEpoch = requiredEpoch(params.assignmentEpoch, 'assignmentEpoch');
  const runId = requiredString(params.runId, 'runId');
  const sessionId = requiredString(params.sessionId, 'sessionId');
  const label = requiredString(params.label, 'label');
  const principal = orchestratorPrincipal(snapshot, params);
  const parsedKey = parseSessionKey(params.sessionKey);
  if (parsedKey && parsedKey.agentId !== params.agentId) {
    throw new Error(
      `worker register validation failed: sessionKey belongs to '${parsedKey.agentId}', expected '${params.agentId}'`,
    );
  }

  const unit = snapshot.units.find((item) => item.id === unitId);
  const assignment = unit?.assignments.find((item) => item.epoch === assignmentEpoch);
  if (!assignment) throw new Error('worker register validation failed: prepared assignment not found');
  const projectDir = normalizePathValue(params.projectDir);
  const payload = {
    unitId,
    assignmentEpoch,
    agentId: params.agentId,
    label,
    projectDir,
    sessionKey: params.sessionKey,
    sessionId,
    runId,
  };
  const registered = assignment.state === 'ACTIVE' &&
    assignment.sessionKey === params.sessionKey &&
    assignment.sessionId === sessionId &&
    assignment.runId === runId;
  const expectedRevision = params.expectedRevision ??
    (registered && snapshot.revision > 0 ? snapshot.revision - 1 : snapshot.revision);
  const commandId = params.commandId ??
    deterministicCommandId('REGISTER_WORKER', params.taskId, expectedRevision, payload);
  const result = executeTaskCommand(paths, params.taskId, {
    operation: 'REGISTER_WORKER',
    commandId,
    expectedRevision,
    ...payload,
  }, principal);
  if (!result.ok) return failedCommand(params.taskId, 'REGISTER_WORKER', result);

  return {
    ok: true,
    taskId: params.taskId,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    runId,
    sessionId,
    unitId,
    assignmentEpoch,
    workPackage: params.workPackage,
    label,
    projectDir,
    status: 'dispatched',
    commandId,
    revision: result.snapshot.revision,
    outcome: result.outcome,
  };
}

export function completeWorker(
  paths: ZigrixPaths,
  params: {
    taskId: string;
    agentId: string;
    sessionKey: string;
    runId: string;
    result?: 'done' | 'blocked' | 'skipped';
    sessionId?: string;
    unitId?: string;
    assignmentEpoch?: number;
    workPackage?: string;
    evidence?: unknown;
    expectedRevision?: number;
    commandId?: string;
  },
): Record<string, unknown> | null {
  const snapshot = readTaskMetadata(paths, params.taskId);
  if (!snapshot) return null;

  const unitId = requiredString(params.unitId, 'unitId');
  const assignmentEpoch = requiredEpoch(params.assignmentEpoch, 'assignmentEpoch');
  const sessionId = requiredString(params.sessionId, 'sessionId');
  const unit = snapshot.units.find((item) => item.id === unitId);
  if (!unit) throw new Error(`unit not found: ${unitId}`);

  const operation = unit.state === 'BLOCKED_RESULT'
    ? 'RESUBMIT_UNIT_RESULT'
    : unit.state === 'SUBMITTED' && unit.submissions.length > 1
      ? 'RESUBMIT_UNIT_RESULT'
      : 'SUBMIT_UNIT_RESULT';
  const retrying = unit.state === 'SUBMITTED' && unit.currentSubmissionId !== undefined;
  const expectedRevision = params.expectedRevision ??
    (retrying && snapshot.revision > 0 ? snapshot.revision - 1 : snapshot.revision);
  const payload = params.evidence ?? {
    agentId: params.agentId,
    result: params.result ?? 'done',
    workPackage: params.workPackage ?? null,
  };
  const commandPayload = { unitId, assignmentEpoch, payload };
  const commandId = params.commandId ??
    deterministicCommandId(operation, params.taskId, expectedRevision, commandPayload);
  const principal = resolveWorkerPrincipal(snapshot, {
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    sessionId,
    runId: params.runId,
    unitId,
    assignmentEpoch,
  });
  const result: CommitResult = executeTaskCommand(paths, params.taskId, {
    operation,
    commandId,
    expectedRevision,
    ...commandPayload,
  }, principal);
  if (!result.ok) return failedCommand(params.taskId, operation, result);

  const submittedUnit = result.snapshot.units.find((item) => item.id === unitId);
  const submission = submittedUnit?.submissions.find((item) => item.id === submittedUnit.currentSubmissionId);
  const artifactPath = submission?.artifactPath;
  const evidencePath = artifactPath === undefined ? undefined : containedEvidencePath(paths, artifactPath);
  return {
    ok: true,
    taskId: params.taskId,
    agentId: params.agentId,
    result: params.result ?? 'done',
    unitId,
    assignmentEpoch,
    submissionId: submission?.id,
    artifactPath,
    evidencePath,
    digest: submission?.digest,
    byteLength: submission?.byteLength,
    status: submittedUnit?.state,
    commandId,
    revision: result.snapshot.revision,
    outcome: result.outcome,
  };
}