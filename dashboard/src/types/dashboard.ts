export type TaskStatus = 'OPEN' | 'IN_PROGRESS' | 'BLOCKED' | 'DONE_PENDING_REPORT' | 'REPORTED';

export type TaskScale = 'simple' | 'normal' | 'risky' | 'large' | string;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export type DashboardCommandKind =
  | 'follow_up'
  | 'pause'
  | 'resume'
  | 'retry'
  | 'reassign_owner'
  | 'reassign_runtime'
  | 'resolve_gate';

export type DashboardCommandStatus =
  | 'accepted'
  | 'queued'
  | 'delivered'
  | 'acked'
  | 'applied'
  | 'rejected'
  | 'delivery_blocked'
  | 'intervention_required'
  | 'superseded';

export type DashboardCommandRequest = {
  schemaVersion: 1;
  commandId: string;
  goalId: string;
  taskId: string | null;
  expectedRevision: number;
  kind: DashboardCommandKind;
  payload: JsonValue;
};

export type ControlPlaneOperation =
  | 'create_goal'
  | 'update_goal'
  | 'create_dispatch'
  | 'invalidate_dispatch'
  | 'prepare_worktree'
  | 'record_worktree'
  | 'record_cleanup_blocked'
  | 'change_administrator_binding'
  | 'add_task'
  | 'remove_task'
  | 'add_edge'
  | 'remove_edge'
  | 'bind_coordinator'
  | 'revoke_coordinator'
  | 'pause'
  | 'resume'
  | 'retry'
  | 'reassign_owner'
  | 'reassign_runtime'
  | 'resolve_gate'
  | 'propose_completion'
  | 'approve_completion'
  | 'adopt_legacy_task'
  | 'record_observation'
  | 'record_heartbeat'
  | 'record_terminal_result'
  | 'acknowledge_effect'
  | 'authorize_cleanup'
  | 'complete_cleanup';

export type ActorContext = {
  actorKind: 'administrator' | 'coordinator' | 'supervisor' | 'runtime' | 'adapter' | 'service';
  principalId: string;
  bindingGeneration: number;
  goalId: string;
  allowedOperation: ControlPlaneOperation;
  operationId: string;
  issuer: string;
  issuedAt: string;
  expiresAt: string;
  nonce: string;
  attestation: string;
};

export type DashboardObservableEffectProof = import('../../../src/state/dashboard-commands.js').DashboardObservableEffectProof;
export type DashboardCommandRecord = import('../../../src/state/dashboard-commands.js').DashboardCommandRecord;

export type DashboardCommandCapability = {
  enabled: boolean;
  reason: string | null;
  reasonCode?: string | null;
};

export type OperationReference = {
  operationId: string;
  goalId: string;
  allowedOperation: ControlPlaneOperation;
  actor: {
    actorKind: ActorContext['actorKind'];
    principalId: string;
    bindingGeneration: number;
  };
  expectedGoalRevision: number;
  ingressSeq: string | null;
  submittedAt: string;
};

export type GoalTaskLifecycle =
  | 'pending'
  | 'grandfathered_open'
  | 'active_unmanaged'
  | 'active'
  | 'blocked'
  | 'terminal_pending_report'
  | 'terminal_reported'
  | 'failed'
  | 'completed'
  | 'cancelled'
  | 'migration_review_required';

export type ExecutionPlanBinding = {
  executionPlanHash: string;
  executionPlanVersion: number;
  changedBy: OperationReference;
};

export type GoalTaskMembership = {
  taskId: string;
  lifecycle: GoalTaskLifecycle;
  requiredUnitIds: string[];
  addedBy: OperationReference;
  executionPlan?: ExecutionPlanBinding;
  addedAt: string;
};

export type GoalDagEdge = {
  prerequisiteTaskId: string;
  dependentTaskId: string;
  addedBy: OperationReference;
  addedAt: string;
};

export type CompletionApproval = {
  approvalId: string;
  taskId: string;
  proposalOperationId: string;
  approvalOperationId: string;
  coordinatorAgentId: string;
  coordinatorBindingGeneration: number;
  goalRevision: number;
  verificationHash: string;
  executionPlanHash?: string;
  executionPlanVersion?: number;
  approvedBy?: OperationReference;
  decisionSnapshotHash?: string;
  approvedAt: string;
};

export type GoalRecord = {
  schemaVersion: 1;
  kind: 'goal';
  goalId: string;
  revision: number;
  status: 'open' | 'paused' | 'completed' | 'cancelled' | 'quarantined';
  taskMemberships: GoalTaskMembership[];
  dagEdges: GoalDagEdge[];
  coordinatorBinding: {
    coordinatorAgentId: string | null;
    bindingGeneration: number;
    changedBy: OperationReference;
    changedAt: string;
  };
  administratorBindingGeneration: number;
  approvals: CompletionApproval[];
  legacyProvenance: Array<{
    taskId: string;
    sourcePath: string;
    sourceHash: string;
    legacyStatus: string;
    importedAt: string;
  }>;
  createdAt: string;
  updatedAt: string;
};


export type CleanupBlockCode =
  | 'ownership_mismatch'
  | 'worktree_not_registered'
  | 'worktree_missing'
  | 'head_not_at_base'
  | 'dirty_worktree'
  | 'unmerged_changes'
  | 'head_not_durable'
  | 'approval_missing'
  | 'execution_started'
  | 'coordinator_authorization_stale'
  | 'git_remove_failed';

export type CleanupBlock = {
  code: CleanupBlockCode;
  detail: string;
  blockedAt: string;
};

export type CleanupAttempt = {
  attemptGeneration: number;
  authorization: OperationReference;
  expectedCanonicalHash: string;
  retainedRef: string | null;
  retainedTarget: string | null;
  observedHead: string | null;
  gitWorktreeId: string | null;
  status: 'pending' | 'effect_claimed' | 'blocked' | 'cleaned';
  block: CleanupBlock | null;
};

export type WorktreeRecord = {
  schemaVersion: 1;
  kind: 'worktree';
  worktreeId: string;
  ownership: {
    goalId: string;
    taskId: string;
    repositoryId: string;
    baseSha: string;
  };
  worktreePath: string;
  branchName: string;
  headSha: string;
  lifecycle:
    | 'planned'
    | 'preparing'
    | 'ready'
    | 'in_use'
    | 'cleanup_pending'
    | 'cleaned'
    | 'cleanup_blocked';
  registeredWithGit: boolean;
  clean: boolean;
  hasUnmergedChanges: boolean;
  durableRef: string | null;
  gitWorktreeId?: string | null;
  cleanupAuthorizedBy: OperationReference | null;
  cleanupBlock: CleanupBlock | null;
  cleanupAttempts?: CleanupAttempt[];
  createdAt: string;
  updatedAt: string;
};

export type DashboardIntervention = {
  goalId: string;
  taskId: string;
  lifecycle: GoalTaskLifecycle | 'decision_gate_open' | 'decision_gate_rejected' | 'runtime_stalled' | 'command_conflict' | 'command_intervention' | 'cleanup_blocked';
  reason: string;
  reasonCode?: string;
  gateId?: string;
  commandId?: string;
  worktreeId?: string;
};

export type CanonicalOverviewData = {
  goals: GoalRecord[];
  goalControls?: import('../../../src/state/goal-controls.js').GoalControlRecord[];
  worktrees: WorktreeRecord[];
  interventions: DashboardIntervention[];
  commands: DashboardCommandRecord[];
  highWatermarkEventId: string;
  capabilities: Record<DashboardCommandKind, DashboardCommandCapability>;
};

export type CommandLedgerCheckpoint = {
  schemaVersion: 1;
  kind: 'event_command_ledger_checkpoint';
  throughEventId: string;
  checkpoint: JsonValue;
};

export type DashboardSnapshotCatchup = {
  highWatermarkEventId: string;
  goals: JsonValue[];
  commandLedgerCheckpoint: CommandLedgerCheckpoint;
  canonical: CanonicalOverviewData;
};

export type DashboardSequencedEvent = {
  schemaVersion: 1;
  kind: 'event';
  eventId: string;
  operationId: string;
  goal: {
    goalId: string;
    revision: number;
    hash: string;
  } | null;
  payload: { [key: string]: JsonValue };
  committedAt: string;
};

export type DashboardEventHole = {
  schemaVersion: 1;
  kind: 'event_hole';
  eventId: string;
  operationId: string;
  plannedGoal: {
    goalId: string;
    revision: number;
    hash: string;
  } | null;
  reason: 'uncommitted_reservation';
  resolvedAt: string;
};

export type DashboardResolvedEvent = DashboardSequencedEvent | DashboardEventHole;

export type DashboardSnapshotSseEnvelope = {
  event: 'snapshot_catchup';
  id: string;
  data: DashboardSnapshotCatchup;
};

export type DashboardEventSseEnvelope = {
  event: 'canonical_event';
  id: string;
  data: DashboardResolvedEvent;
};

export type ZigrixEventRow = {
  ts?: string;
  event?: string;
  action?: string;
  taskId?: string;
  status?: string;
  actor?: string;
  agentId?: string;
  targetAgent?: string;
  title?: string;
  [key: string]: unknown;
};

export type ZigrixOverviewData = {
  generatedAt: string;
  updatedAt: string | null;
  bucketCounts: Record<string, number>;
  statusBuckets: Record<string, unknown[]>;
  activeTasks: Array<{
    taskId: string;
    status: string | null;
    updatedAt: string | null;
    scale: string | null;
    title: string | null;
  }>;
  recentEvents: ZigrixEventRow[];
  taskHistory: Array<{
    taskId: string;
    ts: string | null;
    event: string | null;
    status: string | null;
    scale: string | null;
    title: string | null;
    actor: string | null;
  }>;
  openclawAvailable: boolean;
};
export type DashboardOverviewData = {
  canonical: CanonicalOverviewData;
  compatibility: {
    overview: ZigrixOverviewData;
  };
};

export type ZigrixTaskDetailData = {
  generatedAt: string;
  task: {
    taskId: string;
    status: string | null;
    scale: string | null;
    title: string | null;
    updatedAt: string | null;
    latestEvent: string | null;
    events: ZigrixEventRow[];
  };
  spec: {
    exists: boolean;
    path: string;
    metadata: Record<string, string>;
    nextAction: string | null;
    resumeHint: string | null;
    preview?: string;
  };
  meta: {
    exists: boolean;
    path: string;
    data: Record<string, unknown>;
  };
  evidence: {
    exists: boolean;
    path: string;
    agents: Array<{
      file: string;
      path: string;
      agentId: string;
      runId: string | null;
      sessionKey: string | null;
      sessionId: string | null;
      ts: string | null;
    }>;
    merged: (Record<string, unknown> & { path?: string }) | null;
  };
};

export type ZigrixConversationData = {
  generatedAt: string;
  taskId: string;
  sessionKeys: string[];
  stream: Array<{
    sessionKey: string;
    agentId: string;
    agentName: string;
    role: string | null;
    timestamp: number | null;
    ts: string | null;
    toolName: string | null;
    toolCallId: string | null;
    isError: boolean;
    content: unknown;
    raw: Record<string, unknown>;
  }>;
  recentEvents: Array<{
    ts: string | null;
    event: string | null;
    status: string | null;
    actor: string | null;
    targetAgent: string | null;
    runId: string | null;
    sessionKey: string | null;
  }>;
  sessions: Array<{
    sessionKey: string;
    ok: boolean;
    messageCount: number;
    error: string | null;
  }>;
  openclawAvailable: boolean;
};

export type TaskListItem = {
  taskId: string;
  status: string | null;
  title: string | null;
  scale: string | null;
  actor: string | null;
  updatedAt: string | null;
};
