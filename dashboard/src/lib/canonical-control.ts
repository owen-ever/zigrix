import { loadConfig } from '../../../src/config/load.js';
import type { DashboardCommandCapability } from '../../../src/orchestration/dashboard-control.js';
import { getCanonicalWorker, type CanonicalWorkerClient } from './canonical-worker-client';
import {
  DashboardCommandLedger,
  validateDashboardCommandRequest,
  type DashboardCommandKind,
  type DashboardCommandRecord,
  type DashboardCommandRequest,
} from '../../../src/state/dashboard-commands.js';
import {
  EventSequencer,
  type EventSubscription,
  type MaterializedSnapshot,
  type ResolvedEvent,
} from '../../../src/state/event-sequencer.js';
import {
  listGoalRecords,
  readGoalRecord,
  type GoalRecord,
  type GoalTaskLifecycle,
} from '../../../src/state/goals.js';
import { ensureBaseState, resolvePaths, type ZigrixPaths } from '../../../src/state/paths.js';
import { listWorktreeRecords } from '../../../src/state/worktrees.js';
import { listDispatchAttemptRecords } from '../../../src/state/dispatch-attempts.js';
import { readGoalControlForGoal, type GoalControlRecord } from '../../../src/state/goal-controls.js';
import { isCurrentAdminSessionGeneration } from './auth';

const UINT64_MAX = 18_446_744_073_709_551_615n;
const DASHBOARD_ISSUER = 'zigrix-dashboard-administrator';

export type CanonicalIntervention = {
  goalId: string;
  taskId: string;
  lifecycle: GoalTaskLifecycle | 'decision_gate_open' | 'decision_gate_rejected' | 'runtime_stalled' | 'command_conflict' | 'command_intervention' | 'cleanup_blocked';
  reason: string;
  reasonCode?: string;
  gateId?: string;
  commandId?: string;
  worktreeId?: string;
};

export type CanonicalOverview = {
  goals: ReturnType<typeof listGoalRecords>;
  worktrees: ReturnType<typeof listWorktreeRecords>;
  goalControls: GoalControlRecord[];
  interventions: CanonicalIntervention[];
  commands: DashboardCommandRecord[];
  highWatermarkEventId: string;
  capabilities: Record<DashboardCommandKind, DashboardCommandCapability>;
};

export type CanonicalSnapshotCatchup = {
  highWatermarkEventId: string;
  goals: MaterializedSnapshot['goals'];
  commandLedgerCheckpoint: MaterializedSnapshot['commandLedgerCheckpoint'];
  canonical: CanonicalOverview;
};

export type CanonicalEventBoundary =
  | {
      kind: 'snapshot';
      snapshot: CanonicalSnapshotCatchup;
      events: [];
      subscription: EventSubscription;
    }
  | {
      kind: 'events';
      snapshot: null;
      events: ResolvedEvent[];
      subscription: EventSubscription;
    };

type CanonicalControl = {
  paths: ZigrixPaths;
  sequencer: EventSequencer;
  ledger: DashboardCommandLedger;
  worker: CanonicalWorkerClient;
};

class DashboardSessionRevokedError extends Error {
  readonly code = 'session_generation_revoked';

  constructor() {
    super('Authenticated session generation has been revoked');
    this.name = 'DashboardSessionRevokedError';
  }
}

let cachedControl: CanonicalControl | null = null;

function createCanonicalControl(): CanonicalControl {
  const config = loadConfig().config;
  const paths = resolvePaths(config);
  ensureBaseState(paths);
  const sequencer = new EventSequencer(paths);
  sequencer.state();
  return { paths, sequencer, ledger: new DashboardCommandLedger(paths), worker: getCanonicalWorker() };
}

function control(): CanonicalControl {
  cachedControl ??= createCanonicalControl();
  return cachedControl;
}

function capabilities(instance: CanonicalControl): Record<DashboardCommandKind, DashboardCommandCapability> {
  return instance.worker.capabilities();
}

function interventionReason(lifecycle: GoalTaskLifecycle): string | null {
  switch (lifecycle) {
    case 'grandfathered_open':
      return 'Legacy task requires canonical adoption';
    case 'active_unmanaged':
      return 'Active task has no managed runtime';
    case 'blocked':
      return 'Task is blocked';
    case 'terminal_pending_report':
      return 'Terminal task requires reporting';
    case 'failed':
      return 'Task execution failed';
    case 'migration_review_required':
      return 'Migrated task requires review';
    default:
      return null;
  }
}
function commandsFromSnapshot(snapshot: MaterializedSnapshot): DashboardCommandRecord[] {
  const checkpoint = snapshot.commandLedgerCheckpoint.checkpoint;
  if (
    checkpoint === null
    || Array.isArray(checkpoint)
    || typeof checkpoint !== 'object'
    || !Array.isArray(checkpoint.records)
  ) {
    throw new Error('Dashboard command checkpoint is missing its canonical records');
  }
  const latest = new Map<string, DashboardCommandRecord>();
  for (const record of checkpoint.records as unknown as DashboardCommandRecord[]) {
    const previous = latest.get(record.request.commandId);
    if (previous === undefined || record.revision > previous.revision) {
      latest.set(record.request.commandId, record);
    }
  }
  return [...latest.values()].sort(
    (left, right) => left.acceptedAt.localeCompare(right.acceptedAt)
      || left.request.commandId.localeCompare(right.request.commandId),
  );
}

function buildCanonicalOverview(
  instance: CanonicalControl,
  options?: {
    goals?: GoalRecord[];
    commands?: DashboardCommandRecord[];
    worktrees?: ReturnType<typeof listWorktreeRecords>;
    attempts?: ReturnType<typeof listDispatchAttemptRecords>;
    capabilities?: Record<DashboardCommandKind, DashboardCommandCapability>;
    highWatermarkEventId?: string;
  },
): CanonicalOverview {
  const goals = options?.goals ?? listGoalRecords(instance.paths);
  const goalControls = goals.flatMap((goal) => {
    const state = readGoalControlForGoal(instance.paths, goal);
    return state === null ? [] : [state];
  });
  const worktrees = options?.worktrees ?? listWorktreeRecords(instance.paths);
  const commands = options?.commands ?? instance.ledger.list(instance.sequencer);
  const attempts = options?.attempts ?? listDispatchAttemptRecords(instance.paths);
  const interventions: CanonicalIntervention[] = goals.flatMap((goal) => goal.taskMemberships.flatMap((membership) => {
    const reason = interventionReason(membership.lifecycle);
    return reason === null
      ? []
      : [{ goalId: goal.goalId, taskId: membership.taskId, lifecycle: membership.lifecycle, reason }];
  }));
  for (const state of goalControls) {
    for (const gate of state.gates) {
      if (gate.state === 'open') interventions.push({ goalId: state.goalId, taskId: gate.taskId,
        lifecycle: 'decision_gate_open', reasonCode: 'decision_gate_open', gateId: gate.gateId, reason: 'DecisionGate requires an Administrator decision' });
      else if (gate.state === 'resolved' && gate.resolution === 'rejected') interventions.push({ goalId: state.goalId, taskId: gate.taskId,
        lifecycle: 'decision_gate_rejected', reasonCode: 'decision_gate_rejected', gateId: gate.gateId, reason: 'A resolved DecisionGate rejected this task' });
    }
  }
  for (const attempt of attempts.filter((attempt) => attempt.status === 'timed_out')) {
    if (attempts.some((later) => later.goalId === attempt.goalId && later.taskId === attempt.taskId && later.unitId === attempt.unitId
      && later.dispatchGeneration > attempt.dispatchGeneration)) continue;
    interventions.push({ goalId: attempt.goalId, taskId: attempt.taskId, lifecycle: 'runtime_stalled', reasonCode: 'runtime_stalled',
      reason: attempt.result?.errorMessage ?? 'Runtime exhausted its automatic retry budget' });
  }
  for (const command of commands.filter((command) => ['intervention_required', 'delivery_blocked'].includes(command.status))) {
    const conflict = ['revision_conflict', 'command_id_conflict', 'dispatch_generation_changed', 'goal_control_changed', 'execution_plan_changed']
      .includes(command.diagnostic?.errorCode ?? '');
    interventions.push({ goalId: command.request.goalId, taskId: command.request.taskId ?? '', commandId: command.request.commandId,
      lifecycle: conflict ? 'command_conflict' : 'command_intervention', reasonCode: command.diagnostic?.errorCode ?? command.blockedReason ?? 'command_intervention',
      reason: command.diagnostic?.rawMessage ?? command.blockedReason ?? 'Command delivery needs intervention' });
  }
  for (const worktree of worktrees.filter((worktree) => worktree.lifecycle === 'cleanup_blocked')) interventions.push({
    goalId: worktree.ownership.goalId, taskId: worktree.ownership.taskId, worktreeId: worktree.worktreeId,
    lifecycle: 'cleanup_blocked', reasonCode: worktree.cleanupBlock?.code ?? 'cleanup_blocked',
    reason: worktree.cleanupBlock?.detail ?? 'Worktree cleanup is blocked',
  });
  const highWatermarkEventId = options?.highWatermarkEventId
    ?? instance.sequencer.state().resolvedHighWatermark;

  return {
    goals,
    worktrees,
    goalControls,
    interventions,
    commands,
    highWatermarkEventId,
    capabilities: options?.capabilities ?? capabilities(instance),
  };
}

function snapshotBoundary(
  instance: CanonicalControl,
): Extract<CanonicalEventBoundary, { kind: 'snapshot' }> {
  // Reconcile before entering the sequencer lock. The snapshot checkpoint callback
  // must never re-enter EventSequencer while its global lock is held.
  instance.ledger.list(instance.sequencer);
  let snapshotWorktrees: ReturnType<typeof listWorktreeRecords> | undefined;
  let snapshotAttempts: ReturnType<typeof listDispatchAttemptRecords> | undefined;
  let snapshotCapabilities: Record<DashboardCommandKind, DashboardCommandCapability> | undefined;
  const { manifest, subscription } = instance.sequencer.captureSnapshotManifest((throughEventId) => {
    snapshotWorktrees = listWorktreeRecords(instance.paths);
    snapshotAttempts = listDispatchAttemptRecords(instance.paths);
    snapshotCapabilities = capabilities(instance);
    return instance.ledger.checkpointFromLedger(throughEventId);
  });
  try {
    if (snapshotWorktrees === undefined || snapshotAttempts === undefined || snapshotCapabilities === undefined) {
      throw new Error('Canonical snapshot auxiliary state was not captured');
    }

    const snapshot = instance.sequencer.materializeSnapshot(manifest);
    const goals = snapshot.goals as GoalRecord[];
    return {
      kind: 'snapshot',
      snapshot: {
        highWatermarkEventId: snapshot.highWatermarkEventId,
        goals: snapshot.goals,
        commandLedgerCheckpoint: snapshot.commandLedgerCheckpoint,
        canonical: buildCanonicalOverview(instance, {
          goals,
          commands: commandsFromSnapshot(snapshot),
          worktrees: snapshotWorktrees,
          attempts: snapshotAttempts,
          capabilities: snapshotCapabilities,
          highWatermarkEventId: snapshot.highWatermarkEventId,
        }),
      },
      events: [],
      subscription,
    };
  } catch (error) {
    try {
      subscription.close();
    } catch {
      // best-effort cleanup
    }
    throw error;
  }
}

export function isCanonicalEventId(value: string): boolean {
  return /^(0|[1-9]\d*)$/.test(value) && BigInt(value) <= UINT64_MAX;
}
function dashboardSessionPrincipalId(username: string, sessionGeneration: number): string {
  const encodedUsername = Buffer.from(username, 'utf8').toString('base64url');
  return `${DASHBOARD_ISSUER}:session:v1:${sessionGeneration}:${encodedUsername}`;
}

export function loadCanonicalOverview(): CanonicalOverview {
  return buildCanonicalOverview(control());
}

export function captureCanonicalSnapshotBoundary(): Extract<CanonicalEventBoundary, { kind: 'snapshot' }> {
  return snapshotBoundary(control());
}

export function openCanonicalEventStream(lastEventId: string | null): CanonicalEventBoundary {
  const instance = control();
  if (lastEventId === null) return snapshotBoundary(instance);
  if (!isCanonicalEventId(lastEventId)) throw new Error('Last-Event-ID must be a uint64 decimal string');

  const replayBoundary = instance.sequencer.replayWithSubscription(lastEventId);
  if (replayBoundary.kind === 'snapshot_required') return snapshotBoundary(instance);
  return {
    kind: 'events',
    snapshot: null,
    events: replayBoundary.replay.events,
    subscription: replayBoundary.subscription,
  };
}

export function validateCommandRequest(value: unknown): DashboardCommandRequest {
  return validateDashboardCommandRequest(value);
}

export async function submitDashboardCommand(
  request: DashboardCommandRequest,
  authenticatedUsername: string,
  authenticatedSessionGeneration: number,
): Promise<DashboardCommandRecord> {
  const instance = control();
  if (!isCurrentAdminSessionGeneration(authenticatedUsername, authenticatedSessionGeneration)) {
    throw new DashboardSessionRevokedError();
  }

  const goal = readGoalRecord(instance.paths, request.goalId);
  if (goal === null) {
    const error = new Error(`Goal ${request.goalId} does not exist`) as Error & { code: string };
    error.code = 'goal_not_found';
    throw error;
  }

  return instance.worker.submit(request,
    dashboardSessionPrincipalId(authenticatedUsername, authenticatedSessionGeneration));
}

export function subscribeCanonicalCapabilities(listener: () => void): () => void {
  return control().worker.subscribe(listener);
}

export function getCommandReconciliationState(): {
  commands: DashboardCommandRecord[];
  capabilities: Record<DashboardCommandKind, DashboardCommandCapability>;
  highWatermarkEventId: string;
} {
  const instance = control();
  return {
    commands: instance.ledger.list(instance.sequencer),
    capabilities: capabilities(instance),
    highWatermarkEventId: instance.sequencer.state().resolvedHighWatermark,
  };
}

export function commandErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object' || !('code' in error)) return null;
  if (typeof error.code !== 'string') return null;
  return error.code === 'invalid_request' ? 'invalid_command' : error.code;
}
