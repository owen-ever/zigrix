import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { CanonicalControlPanel } from '@/components/CanonicalControlPanel';
import { LocaleProvider } from '@/i18n/LocaleProvider';
import type {
  CanonicalOverviewData,
  DashboardCommandKind,
  DashboardCommandRecord,
} from '@/types/dashboard';

const NOW = '2026-07-14T12:00:00.000Z';
const GOAL_ID = 'GOAL::Ω/Case-Sensitive_001';
const PREREQUISITE_TASK_ID = 'Task::Build/API-v2';
const DEPENDENT_TASK_ID = 'Task::Verify/API-v2';
const WORKTREE_ID = 'Worktree::Repo/Main-001';

const commandKinds: DashboardCommandKind[] = [
  'follow_up',
  'pause',
  'resume',
  'retry',
  'reassign_owner',
  'reassign_runtime',
  'resolve_gate',
];

function operationReference(operationId: string) {
  return {
    operationId,
    goalId: GOAL_ID,
    allowedOperation: 'create_goal' as const,
    actor: {
      actorKind: 'administrator' as const,
      principalId: 'Administrator::Raw/01',
      bindingGeneration: 3,
    },
    expectedGoalRevision: 0,
    ingressSeq: null,
    submittedAt: NOW,
  };
}

function commandRecord(kind: DashboardCommandKind, index: number): DashboardCommandRecord {
  const taskScoped = kind === 'retry' || kind === 'reassign_runtime' || kind === 'resolve_gate';
  const taskId = taskScoped ? DEPENDENT_TASK_ID : null;
  const commandId = `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
  return {
    schemaVersion: 1,
    kind: 'dashboard_command',
    revision: 1,
    request: {
      schemaVersion: 1,
      commandId,
      goalId: GOAL_ID,
      taskId,
      expectedRevision: 17,
      kind,
      payload: {},
    },
    requestHash: 'a'.repeat(64),
    operationId: `dashboard-command:${commandId}:accepted`,
    actorContext: {
      actorKind: 'administrator',
      principalId: 'Administrator::Raw/01',
      bindingGeneration: 3,
      goalId: GOAL_ID,
      allowedOperation: kind === 'follow_up' ? 'update_goal' : kind,
      operationId: `dashboard-command:${commandId}:accepted`,
      issuer: 'dashboard',
      issuedAt: NOW,
      expiresAt: '2026-07-14T12:01:00.000Z',
      nonce: `nonce-${index}`,
      attestation: 'b'.repeat(64),
    },
    status: 'accepted',
    consumerId: null,
    consumerGeneration: null,
    targetDispatch: null,
    acknowledgement: null,
    acceptedAt: NOW,
    updatedAt: NOW,
    eventId: String(index + 20),
  };
}

function canonicalOverview(
  capabilities: CanonicalOverviewData['capabilities'] = Object.fromEntries(
    commandKinds.map((kind) => [kind, { enabled: true, reason: null }]),
  ) as CanonicalOverviewData['capabilities'],
): CanonicalOverviewData {
  const addedBy = operationReference('operation::Goal/Create-001');
  return {
    goals: [
      {
        schemaVersion: 1,
        kind: 'goal',
        goalId: GOAL_ID,
        revision: 17,
        status: 'open',
        taskMemberships: [
          {
            taskId: PREREQUISITE_TASK_ID,
            lifecycle: 'active',
            requiredUnitIds: [],
            addedBy,
            addedAt: NOW,
          },
          {
            taskId: DEPENDENT_TASK_ID,
            lifecycle: 'blocked',
            requiredUnitIds: [],
            addedBy,
            addedAt: NOW,
          },
        ],
        dagEdges: [
          {
            prerequisiteTaskId: PREREQUISITE_TASK_ID,
            dependentTaskId: DEPENDENT_TASK_ID,
            addedBy,
            addedAt: NOW,
          },
        ],
        coordinatorBinding: {
          coordinatorAgentId: 'Coordinator::Raw/Case-A',
          bindingGeneration: 2,
          changedBy: addedBy,
          changedAt: NOW,
        },
        administratorBindingGeneration: 3,
        approvals: [],
        legacyProvenance: [],
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    dagEdges: [
      {
        goalId: GOAL_ID,
        prerequisiteTaskId: PREREQUISITE_TASK_ID,
        dependentTaskId: DEPENDENT_TASK_ID,
        addedBy,
        addedAt: NOW,
      },
    ],
    worktrees: [
      {
        schemaVersion: 1,
        kind: 'worktree',
        worktreeId: WORKTREE_ID,
        ownership: {
          goalId: GOAL_ID,
          taskId: DEPENDENT_TASK_ID,
          repositoryId: 'Repository::Raw/Monorepo-A',
          baseSha: 'a'.repeat(40),
        },
        worktreePath: '/tmp/Raw Path/Worktree-001',
        branchName: 'Feature/Preserve-CASE_001',
        headSha: 'b'.repeat(40),
        lifecycle: 'cleanup_blocked',
        registeredWithGit: true,
        clean: false,
        hasUnmergedChanges: false,
        durableRef: 'refs/zigrix/Raw-Ref_001',
        cleanupAuthorizedBy: null,
        cleanupBlock: {
          code: 'dirty_worktree',
          detail: 'Tracked file remains modified',
          blockedAt: NOW,
        },
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    interventions: [
      {
        goalId: GOAL_ID,
        taskId: DEPENDENT_TASK_ID,
        lifecycle: 'blocked',
        reason: 'DecisionGate::Security/Approval is unresolved',
      },
    ],
    commands: commandKinds.map(commandRecord),
    highWatermarkEventId: '9007199254740993',
    capabilities,
  };
}

function render(canonical: CanonicalOverviewData): string {
  return renderToStaticMarkup(
    createElement(
      LocaleProvider,
      {
        initialLocale: 'en',
        serverNowMs: Date.parse(NOW),
      },
      createElement(CanonicalControlPanel, {
        canonical,
        submittingKind: null,
        feedback: null,
        onSubmitCommand: vi.fn(async () => {}),
      }),
    ),
  );
}

describe('CanonicalControlPanel server-rendered contract', () => {
  it('renders canonical Goal, DAG, Worktree, and intervention facts', () => {
    const markup = render(canonicalOverview());

    expect(markup).toContain('Canonical control plane');
    expect(markup).toContain('High-watermark event');
    expect(markup).toContain('9007199254740993');
    expect(markup).toContain('Revision 17');
    expect(markup).toContain('DAG edges');
    expect(markup).toContain(PREREQUISITE_TASK_ID);
    expect(markup).toContain(DEPENDENT_TASK_ID);
    expect(markup).toContain(WORKTREE_ID);
    expect(markup).toContain('Repository::Raw/Monorepo-A');
    expect(markup).toContain('dirty_worktree: Tracked file remains modified');
    expect(markup).toContain('DecisionGate::Security/Approval is unresolved');
  });

  it('keeps every durable command kind separate in controls and reconciliation history', () => {
    const markup = render(canonicalOverview());

    for (const label of [
      'Send follow-up',
      'Pause Goal',
      'Resume Goal',
      'Retry task',
      'Reassign owner metadata',
      'Reassign runtime',
      'Resolve DecisionGate',
    ]) {
      expect(markup).toContain(label);
    }
    for (const kind of commandKinds) expect(markup).toContain(`>${kind}<`);
    expect(markup).toContain('00000000-0000-4000-8000-000000000005');
    expect(markup).toContain('00000000-0000-4000-8000-000000000006');
  });

  it('shows the exact server-provided disabled reason for each capability', () => {
    const capabilities = Object.fromEntries(
      commandKinds.map((kind) => [
        kind,
        {
          enabled: false,
          reason: `capability_unsupported: no concrete consumer for ${kind}`,
        },
      ]),
    ) as CanonicalOverviewData['capabilities'];
    const markup = render(canonicalOverview(capabilities));

    for (const kind of commandKinds) {
      expect(markup).toContain(`capability_unsupported: no concrete consumer for ${kind}`);
    }
    expect(markup.match(/disabled=""/g) || []).toHaveLength(commandKinds.length);
    expect(markup).not.toContain('required_value_missing');
    expect(markup).not.toContain('task_target_required');
  });

  it('preserves raw canonical identifiers instead of replacing them with display aliases', () => {
    const markup = render(canonicalOverview());

    for (const identifier of [
      GOAL_ID,
      PREREQUISITE_TASK_ID,
      DEPENDENT_TASK_ID,
      WORKTREE_ID,
      'Coordinator::Raw/Case-A',
      '/tmp/Raw Path/Worktree-001',
      'Feature/Preserve-CASE_001',
    ]) {
      expect(markup).toContain(identifier);
    }
    expect(markup).not.toContain('Goal 1');
    expect(markup).not.toContain('Task 1');
    expect(markup).not.toContain('Worktree 1');
  });
});
