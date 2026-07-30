import {
  bindInitialOrchestrator,
  createTask,
  executeTaskCommand,
  resolveOrchestratorPrincipal,
} from '../state/task-commands.js';
import { type ZigrixPaths, ensureBaseState } from '../state/paths.js';
import { digestValue } from '../state/task-store.js';
import { nextTaskId } from '../state/tasks.js';

function deterministicCommandId(
  operation: string,
  taskId: string,
  expectedRevision: number,
  payload: unknown,
): string {
  return digestValue({
    schemaVersion: 1,
    scope: 'zigrix-pipeline',
    operation,
    taskId,
    expectedRevision,
    payload,
  });
}

export type PipelineCreateParams = {
  title: string;
  description: string;
  scale?: string;
  requiredAgents?: string[];
  evidenceSummaries?: string[];
  verificationMappings?: string[];
  requireQa?: boolean;
  qaAgentId?: string;
  requireSecurity?: boolean;
  securityAgentIds?: string[];
  eligibleOrchestratorAgentIds?: string[];
  taskId?: string;
  projectDir?: string;
  orchestratorAgentId: string;
};

export type PipelineRunParams = PipelineCreateParams & {
  autoReport?: boolean;
  recordFeedback?: boolean;
  orchestratorSessionKey: string;
  orchestratorSessionId: string;
};

export function createPipelineTask(paths: ZigrixPaths, params: PipelineCreateParams) {
  if ((params.evidenceSummaries?.length ?? 0) > 0 ||
      (params.verificationMappings?.length ?? 0) > 0) {
    throw new Error(
      'pipeline_worker_binding_required: inline evidence cannot bypass PREPARE_WORKER and REGISTER_WORKER',
    );
  }
  const requiredAgentsInput = [...new Set(
    (params.requiredAgents ?? []).map((agentId) => agentId.trim()),
  )].sort();
  if (requiredAgentsInput.some((agentId) => !agentId)) {
    throw new Error(
      'pipeline_review_binding_required: requiredAgents must contain concrete agent identities',
    );
  }

  const requireQa = params.requireQa ?? false;
  const qaAgentId = params.qaAgentId?.trim() || null;
  if (requireQa && !qaAgentId) {
    throw new Error(
      'pipeline_review_binding_required: requireQa requires a concrete qaAgentId',
    );
  }
  const securityAgentIds = [...new Set(
    (params.securityAgentIds ?? []).map((agentId) => agentId.trim()),
  )].sort();
  if (securityAgentIds.some((agentId) => !agentId)) {
    throw new Error(
      'pipeline_review_binding_required: securityAgentIds must contain concrete agent identities',
    );
  }
  const requireSecurity = params.requireSecurity ?? securityAgentIds.length > 0;
  if (requireSecurity && securityAgentIds.length === 0) {
    throw new Error(
      'pipeline_review_binding_required: requireSecurity requires concrete securityAgentIds',
    );
  }

  const reviewAgentIds = [
    ...(qaAgentId ? [qaAgentId] : []),
    ...securityAgentIds,
  ];
  const ineligibleReviewAgentIds = reviewAgentIds.filter(
    (agentId) => !requiredAgentsInput.includes(agentId),
  );
  if (ineligibleReviewAgentIds.length > 0) {
    throw new Error(
      `pipeline_review_binding_required: review agent identities must be present in requiredAgents: ${ineligibleReviewAgentIds.join(', ')}`,
    );
  }

  ensureBaseState(paths);
  const taskId = params.taskId ?? nextTaskId(paths);
  const orchestratorAgentId = params.orchestratorAgentId.trim();
  if (!orchestratorAgentId) throw new Error('pipeline_binding_required: orchestratorAgentId is required');
  const configuredEligibility = params.eligibleOrchestratorAgentIds;
  if (configuredEligibility && !configuredEligibility.includes(orchestratorAgentId)) {
    return {
      ok: false as const,
      taskId,
      operation: 'BIND_ORCHESTRATOR',
      outcome: 'rejected',
      error: {
        code: 'orchestrator_ineligible',
        message: `Configured orchestrator ${orchestratorAgentId} is not eligible`,
      },
      snapshotUnchanged: true,
      failedStepSnapshotUnchanged: true,
      partialCommit: false,
    };
  }
  const requiredAgents = [...new Set([
    ...requiredAgentsInput,
    orchestratorAgentId,
  ])].sort();
  const createPayload = {
    taskId,
    title: params.title,
    description: params.description,
    scale: params.scale ?? 'normal',
    ...(params.projectDir ? { projectDir: params.projectDir } : {}),
    requiredAgents,
    reviewPolicy: {
      qa: { required: requireQa, agentId: qaAgentId },
      security: { required: requireSecurity, agentIds: securityAgentIds },
    },
  };
  const createCommandId = deterministicCommandId('CREATE_TASK', taskId, 0, createPayload);
  const created = createTask(paths, {
    commandId: createCommandId,
    ...createPayload,
  });
  if (!created.ok) {
    return {
      ok: false as const,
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
  return {
    ok: true as const,
    taskId,
    orchestratorAgentId,
    requiredAgents,
    createPayload,
    createCommandId,
    created,
  };
}

export function runPipeline(paths: ZigrixPaths, params: PipelineRunParams): Record<string, unknown> {

  if (!params.orchestratorAgentId?.trim() ||
      !params.orchestratorSessionKey?.trim() ||
      !params.orchestratorSessionId?.trim()) {
    throw new Error(
      'pipeline_binding_required: orchestratorAgentId, orchestratorSessionKey, and orchestratorSessionId are required',
    );
  }
  const creation = createPipelineTask(paths, params);
  if (!creation.ok) return creation;
  const {
    taskId,
    orchestratorAgentId,
    requiredAgents,
    createCommandId,
    created,
  } = creation;

  const eligibleOrchestratorAgentIds = [...new Set(
    params.eligibleOrchestratorAgentIds ?? [orchestratorAgentId],
  )].sort();
  const bindPayload = {
    agentId: orchestratorAgentId,
    sessionKey: params.orchestratorSessionKey.trim(),
    sessionId: params.orchestratorSessionId.trim(),
    eligibleAgentIds: eligibleOrchestratorAgentIds,
  };
  let bindCommandId = deterministicCommandId('BIND_ORCHESTRATOR', taskId, 0, bindPayload);
  let bound;
  const persistedBinding = created.snapshot.orchestrator;
  if (persistedBinding) {
    if (persistedBinding.agentId !== bindPayload.agentId ||
        persistedBinding.sessionKey !== bindPayload.sessionKey ||
        persistedBinding.sessionId !== bindPayload.sessionId) {
      return {
        ok: false,
        taskId,
        operation: 'BIND_ORCHESTRATOR',
        outcome: 'rejected',
        error: { code: 'orchestrator_binding_mismatch', message: 'Persisted orchestrator binding differs from pipeline input' },
        snapshotUnchanged: true,
        failedStepSnapshotUnchanged: true,
        partialCommit: true,
        committedReceipt: created.receipt,
      };
    }
    bound = {
      ok: true as const,
      outcome: 'idempotent' as const,
      snapshot: created.snapshot,
      receipt: created.snapshot.lastReceipt,
    };
  } else {
    if (created.snapshot.status !== 'OPEN') {
      return {
        ok: false,
        taskId,
        operation: 'BIND_ORCHESTRATOR',
        outcome: 'rejected',
        error: { code: 'task_not_executable', message: `Task is ${created.snapshot.status} without an orchestrator binding` },
        snapshotUnchanged: true,
        failedStepSnapshotUnchanged: true,
        partialCommit: true,
        committedReceipt: created.receipt,
      };
    }
    const bindExpectedRevision = created.snapshot.revision;
    bindCommandId = deterministicCommandId('BIND_ORCHESTRATOR', taskId, bindExpectedRevision, bindPayload);
    bound = bindInitialOrchestrator(paths, taskId, {
      operation: 'BIND_ORCHESTRATOR',
      commandId: bindCommandId,
      expectedRevision: bindExpectedRevision,
      ...bindPayload,
    });
    if (!bound.ok) {
      return {
        ok: false,
        taskId,
        operation: 'BIND_ORCHESTRATOR',
        outcome: bound.outcome,
        error: bound.error,
        snapshotUnchanged: false,
        failedStepSnapshotUnchanged: bound.snapshotUnchanged,
        partialCommit: true,
        committedReceipt: created.receipt,
        ...(bound.receipt ? { failedStepReceipt: bound.receipt } : {}),
        ...(bound.pending ? { pending: bound.pending } : {}),
        recoveryAction: {
          operation: bound.pending ? 'RECOVER_COMMIT' : 'BIND_ORCHESTRATOR',
          expectedRevision: created.snapshot.revision,
          agentId: orchestratorAgentId,
        },
        steps: [{
          step: 'task_create',
          commandId: createCommandId,
          revision: created.snapshot.revision,
          outcome: created.outcome,
          receipt: created.receipt,
        }],
      };
    }
  }

  const binding = bound.snapshot.orchestrator;
  if (!binding) throw new Error('pipeline_binding_failed: committed binding is missing');
  const principal = resolveOrchestratorPrincipal(bound.snapshot, {
    agentId: binding.agentId,
    sessionKey: binding.sessionKey,
    sessionId: binding.sessionId,
    bindingEpoch: binding.bindingEpoch,
  });
  const startPayload = { operation: 'START' as const };
  const startExpectedRevision = bound.snapshot.status === 'IN_PROGRESS' ? 1 : bound.snapshot.revision;
  const startCommandId = deterministicCommandId('START', taskId, startExpectedRevision, startPayload);
  let started;
  if (bound.snapshot.status === 'IN_PROGRESS') {
    started = {
      ok: true as const,
      outcome: 'idempotent' as const,
      snapshot: bound.snapshot,
      receipt: bound.snapshot.lastReceipt,
    };
  } else if (bound.snapshot.status === 'OPEN') {
    started = executeTaskCommand(paths, taskId, {
      ...startPayload,
      commandId: startCommandId,
      expectedRevision: startExpectedRevision,
    }, principal);
  } else {
    return {
      ok: false,
      taskId,
      operation: 'START',
      outcome: 'rejected',
      error: { code: 'task_not_executable', message: `Task is ${bound.snapshot.status}` },
      snapshotUnchanged: true,
      failedStepSnapshotUnchanged: true,
      partialCommit: true,
      committedReceipt: bound.receipt,
    };
  }
  if (!started.ok) {
    return {
      ok: false,
      taskId,
      operation: 'START',
      outcome: started.outcome,
      error: started.error,
      snapshotUnchanged: false,
      failedStepSnapshotUnchanged: started.snapshotUnchanged,
      partialCommit: true,
      committedReceipt: bound.receipt,
      ...(started.receipt ? { failedStepReceipt: started.receipt } : {}),
      ...(started.pending ? { pending: started.pending } : {}),
      recoveryAction: {
        operation: started.pending ? 'RECOVER_COMMIT' : 'START',
        expectedRevision: bound.snapshot.revision,
        orchestrator: binding,
      },
      steps: [
        {
          step: 'task_create',
          commandId: createCommandId,
          revision: created.snapshot.revision,
          outcome: created.outcome,
          receipt: created.receipt,
        },
        {
          step: 'orchestrator_bind',
          commandId: bindCommandId,
          revision: bound.snapshot.revision,
          outcome: bound.outcome,
          receipt: bound.receipt,
        },
      ],
    };
  }
  return {
    ok: true,
    taskId,
    complete: false,
    missingAgents: requiredAgents,
    status: started.snapshot.status,
    revision: started.snapshot.revision,
    orchestrator: started.snapshot.orchestrator,
    nextAction: 'prepare and register exact worker assignments before submitting evidence',
    steps: [
      {
        step: 'task_create',
        commandId: createCommandId,
        revision: created.snapshot.revision,
        outcome: created.outcome,
      },
      {
        step: 'orchestrator_bind',
        commandId: bindCommandId,
        revision: bound.snapshot.revision,
        outcome: bound.outcome,
      },
      {
        step: 'task_start',
        commandId: startCommandId,
        revision: started.snapshot.revision,
        outcome: started.outcome,
      },
    ],
  };
}