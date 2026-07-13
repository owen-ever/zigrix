import fs from 'node:fs';
import path from 'node:path';

import { ROLE_HINTS, type StandardAgentRole } from '../agents/roles.js';
import { resolveAbsolutePath } from '../config/defaults.js';
import type { ZigrixConfig } from '../config/schema.js';
import { composeOrchestratorPrompt, buildSpawnLabel } from './prompt-compose.js';
import { createTask } from '../state/task-commands.js';
import { type ZigrixPaths, ensureBaseState } from '../state/paths.js';
import { digestValue } from '../state/task-store.js';
import { nextTaskId, resolveTaskPaths, type ZigrixTask } from '../state/tasks.js';

const BASELINE_REQUIRED_ROLES: StandardAgentRole[] = ['orchestrator', 'qa'];
const CANDIDATE_ROLE_ORDER: StandardAgentRole[] = ['frontend', 'backend', 'system', 'security'];

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function listEligibleAgentsByRole(config: ZigrixConfig): Map<StandardAgentRole, string[]> {
  const byRole = new Map<StandardAgentRole, string[]>();
  const participants = new Set(config.agents.orchestration.participants);
  const excluded = new Set(config.agents.orchestration.excluded);
  const participantMode = participants.size > 0;

  for (const [agentId, agent] of Object.entries(config.agents.registry).sort(([a], [b]) => a.localeCompare(b))) {
    if (!agent.enabled) continue;
    if (excluded.has(agentId)) continue;
    if (participantMode && !participants.has(agentId)) continue;

    const role = agent.role;
    const row = byRole.get(role) ?? [];
    row.push(agentId);
    byRole.set(role, row);
  }

  return byRole;
}

function pickRequiredAgentByRole(params: {
  role: StandardAgentRole;
  roleAgents: string[];
  orchestratorId: string;
}): string {
  if (params.role === 'orchestrator') {
    if (params.roleAgents.length === 0) {
      throw new Error('dispatch validation failed: no eligible agent for required role "orchestrator"');
    }
    if (!params.roleAgents.includes(params.orchestratorId)) {
      throw new Error(
        `dispatch validation failed: configured orchestratorId '${params.orchestratorId}' is not eligible (available: ${params.roleAgents.join(', ')})`,
      );
    }
    return params.orchestratorId;
  }

  const picked = params.roleAgents[0];
  if (!picked) {
    throw new Error(`dispatch validation failed: no eligible agent for required role "${params.role}"`);
  }
  return picked;
}

function resolveAgentSelection(config: ZigrixConfig, scale: string): {
  requiredRoles: StandardAgentRole[];
  optionalRoles: StandardAgentRole[];
  requiredAgents: string[];
  candidateAgents: string[];
  roleAgentMap: Record<string, string[]>;
  selectionHints: Record<string, string>;
  orchestratorId: string;
  qaAgentId: string;
  securityAgentIds: string[];
} {
  const scalePolicy = config.rules.scales[scale];
  if (!scalePolicy) {
    throw new Error(`unknown scale: ${scale}`);
  }

  const requiredRoles = unique([...BASELINE_REQUIRED_ROLES, ...scalePolicy.requiredRoles]);
  const optionalRoles = unique(scalePolicy.optionalRoles.filter((role) => !requiredRoles.includes(role)));
  const eligibleByRole = listEligibleAgentsByRole(config);

  const requiredAgents: string[] = [];
  const roleAgentMap: Record<string, string[]> = {};

  for (const role of requiredRoles) {
    const roleAgents = eligibleByRole.get(role) ?? [];
    roleAgentMap[role] = [...roleAgents];
    const picked = pickRequiredAgentByRole({
      role,
      roleAgents,
      orchestratorId: config.agents.orchestration.orchestratorId,
    });
    requiredAgents.push(picked);
  }

  const candidateRoles = unique([...optionalRoles, ...CANDIDATE_ROLE_ORDER.filter((role) => !requiredRoles.includes(role))]);
  const candidateAgents: string[] = [];
  for (const role of candidateRoles) {
    const roleAgents = eligibleByRole.get(role) ?? [];
    roleAgentMap[role] = [...roleAgents];
    for (const agentId of roleAgents) {
      if (requiredAgents.includes(agentId)) continue;
      if (!candidateAgents.includes(agentId)) candidateAgents.push(agentId);
    }
  }

  const selectionHints: Record<string, string> = {};
  for (const [role, agentIds] of Object.entries(roleAgentMap)) {
    const hint = ROLE_HINTS[role as StandardAgentRole] ?? 'role-based selection';
    for (const agentId of agentIds) {
      selectionHints[agentId] = `${hint} (role: ${role})`;
    }
  }

  const qaAgentId = requiredAgents.find((agentId) => {
    const role = config.agents.registry[agentId]?.role;
    return role === 'qa';
  });
  if (!qaAgentId) {
    throw new Error('dispatch validation failed: no selected QA agent');
  }
  const securityAgentIds = requiredRoles.includes('security')
    ? requiredAgents.filter((agentId) => config.agents.registry[agentId]?.role === 'security')
    : [];
  if (requiredRoles.includes('security') && securityAgentIds.length === 0) {
    throw new Error('dispatch validation failed: no selected security agent');
  }

  return {
    requiredRoles,
    optionalRoles,
    requiredAgents,
    candidateAgents,
    roleAgentMap,
    selectionHints,
    orchestratorId: config.agents.orchestration.orchestratorId,
    qaAgentId,
    securityAgentIds,
  };
}

export function resolveConfiguredProjectDir(config: ZigrixConfig, explicitProjectDir?: string): string | undefined {
  const explicit = explicitProjectDir?.trim();
  if (explicit) {
    return resolveAbsolutePath(explicit);
  }

  const configured = config.workspace.projectsBaseDir?.trim();
  if (configured && configured.length > 0) {
    return resolveAbsolutePath(configured);
  }

  return undefined;
}

function deterministicCommandId(taskId: string, payload: unknown): string {
  return digestValue({
    schemaVersion: 1,
    scope: 'zigrix-dispatch',
    operation: 'CREATE_TASK',
    taskId,
    expectedRevision: 0,
    payload,
  });
}

export function dispatchTask(paths: ZigrixPaths, config: ZigrixConfig, params: {
  title: string;
  description: string;
  scale: string;
  projectDir?: string;
  requestedBy?: string;
  constraints?: string;
  taskId?: string;
}): Record<string, unknown> {
  ensureBaseState(paths);

  const selection = resolveAgentSelection(config, params.scale);
  const projectDir = resolveConfiguredProjectDir(config, params.projectDir);
  const taskId = params.taskId ?? nextTaskId(paths);
  const createPayload = {
    taskId,
    title: params.title,
    description: params.description,
    scale: params.scale,
    requiredAgents: [...selection.requiredAgents],
    reviewPolicy: {
      qa: { required: true, agentId: selection.qaAgentId },
      security: {
        required: selection.securityAgentIds.length > 0,
        agentIds: [...selection.securityAgentIds],
      },
    },
    ...(projectDir ? { projectDir } : {}),
    ...(params.requestedBy ? { requestedBy: params.requestedBy } : {}),
  };
  const commandId = deterministicCommandId(taskId, createPayload);
  const created = createTask(paths, {
    commandId,
    ...createPayload,
  });
  if (!created.ok) {
    return {
      ok: false,
      taskId,
      operation: 'CREATE_TASK',
      outcome: created.outcome,
      error: created.error,
      snapshotUnchanged: created.snapshotUnchanged,
      failedStepSnapshotUnchanged: created.snapshotUnchanged,
      partialCommit: !created.snapshotUnchanged,
      ...(created.receipt ? { receipt: created.receipt } : {}),
      ...(created.pending ? {
        pending: created.pending,
        recoveryAction: {
          operation: 'RECOVER_COMMIT',
          commandId: created.pending.commandId,
        },
      } : {}),
    };
  }
  try {

    const task: ZigrixTask = {
      ...created.snapshot,
      requiredAgents: [...created.snapshot.requiredAgents],
      units: [...created.snapshot.units],
      requests: [...created.snapshot.requests],
      workerSessions: {},
      selectedAgents: [...selection.requiredAgents],
      baselineRequiredAgents: [...selection.requiredAgents],
      candidateAgents: [...selection.candidateAgents],
      requiredRoles: [...selection.requiredRoles],
      optionalRoles: [...selection.optionalRoles],
      roleAgentMap: selection.roleAgentMap,
      orchestratorId: selection.orchestratorId,
      qaAgentId: selection.qaAgentId,
    };
    const taskPaths = resolveTaskPaths(paths, taskId);
    const promptPath = path.join(paths.promptsDir, `${taskId}-dispatch.md`);
    const orchestratorLabel = buildSpawnLabel(taskId, selection.orchestratorId);
    const orchestratorPrompt = composeOrchestratorPrompt({
      paths,
      task,
      orchestratorId: selection.orchestratorId,
      qaAgentId: selection.qaAgentId,
      promptPath,
      specPath: taskPaths.specPath,
      metaPath: taskPaths.metaPath,
      projectDir: projectDir ?? null,
      constraints: params.constraints,
    });
    fs.mkdirSync(path.dirname(promptPath), { recursive: true });
    fs.writeFileSync(promptPath, `${orchestratorPrompt}\n`, 'utf8');

    return {
      ok: true,
      taskId,
      title: task.title,
      scale: task.scale,
      status: created.snapshot.status,
      revision: created.snapshot.revision,
      commandId,
      outcome: created.outcome,
      receipt: created.receipt,
      orchestratorId: selection.orchestratorId,
      qaAgentId: selection.qaAgentId,
      reviewPolicy: created.snapshot.reviewPolicy,
      baselineRequiredAgents: selection.requiredAgents,
      candidateAgents: selection.candidateAgents,
      requiredRoles: selection.requiredRoles,
      optionalRoles: selection.optionalRoles,
      roleAgentMap: selection.roleAgentMap,
      specPath: taskPaths.specPath,
      metaPath: taskPaths.metaPath,
      promptPath,
      orchestratorPrompt,
      orchestratorLabel,
      projectDir: projectDir ?? null,
      bindingRequired: true,
      nextAction: {
        operation: 'BIND_ORCHESTRATOR',
        agentId: selection.orchestratorId,
        expectedRevision: created.snapshot.revision,
        eligibleAgentIds: selection.requiredAgents,
        requiredIdentity: ['sessionKey', 'sessionId'],
      },
    };
  } catch (error) {
    const taskPaths = resolveTaskPaths(paths, taskId);
    return {
      ok: false,
      taskId,
      operation: 'MATERIALIZE_DISPATCH_PROMPT',
      outcome: 'failed',
      error: {
        code: 'prompt_materialization_failed',
        message: error instanceof Error ? error.message : String(error),
      },
      snapshotUnchanged: false,
      failedStepSnapshotUnchanged: true,
      partialCommit: true,
      committedReceipt: created.receipt,
      committedTask: {
        taskId,
        status: created.snapshot.status,
        revision: created.snapshot.revision,
        metaPath: taskPaths.metaPath,
        specPath: taskPaths.specPath,
      },
      recoveryAction: {
        operation: 'MATERIALIZE_DISPATCH_PROMPT',
        promptPath: path.join(paths.promptsDir, `${taskId}-dispatch.md`),
        retrySafe: true,
      },
    };
  }
}
