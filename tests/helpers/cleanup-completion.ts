import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import type { RuntimeControlPlaneCapabilityProvider } from '../../src/orchestration/runtime-control-plane.js';
import type { ControlPlaneOperation, JsonValue } from '../../src/state/control-plane-schema.js';
import { readGoalRecord } from '../../src/state/goals.js';
import { readDispatchAttemptRecord, type DispatchAttemptRecord } from '../../src/state/dispatch-attempts.js';
import { MutationCoordinator, mutationOperationReference, type MutationPlanner, type AtomicChildWrite } from '../../src/state/mutation-coordinator.js';
import { resolveDispatchAttemptPath, type ZigrixPaths } from '../../src/state/paths.js';
import { buildTaskPlanChildWrite } from '../../src/state/task-plans.js';
import { canonicalExecutionPlanHash, type CompletionEvidence } from '../../src/state/verify.js';

/** Real canonical plan, dispatch transitions, QA evidence, proposal and verified approval. */
export function prepareCleanupCompletion(input: {
  paths: ZigrixPaths; coordinator: MutationCoordinator; capabilityProvider: RuntimeControlPlaneCapabilityProvider;
  goalId: string; taskId: string; worktreePath: string; now: string;
}) {
  const { paths, coordinator, capabilityProvider, goalId, taskId, worktreePath, now } = input;
  const goal = () => readGoalRecord(paths, goalId)!;
  const json = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const commit = (allowedOperation: ControlPlaneOperation, payload: JsonValue, planner: MutationPlanner) => {
    const operationId = randomUUID();
    const request = { operationId, goalId, allowedOperation, expectedGoalRevision: goal().revision, payload };
    coordinator.submit(request, capabilityProvider.issue(request));
    const outcome = coordinator.drainGoal(goalId, planner, operationId).find((item) => item.operationId === operationId);
    assert.equal(outcome?.status, 'committed', JSON.stringify(outcome));
    return operationId;
  };
  const executionUnits = [{ id: 'cleanup-qa', title: 'Cleanup QA', kind: 'verification', owner: 'cleanup-qa',
    workPackage: 'cleanup', dependsOn: [], parallel: false, status: 'pending', dod: 'Git diff has no whitespace errors',
    requiredTests: ['git diff --check'] as [string] }];
  const requiredUnitIds = ['cleanup-qa'];
  const executionPlanHash = canonicalExecutionPlanHash({ taskId, executionUnits }, requiredUnitIds)!;
  commit('add_task', { taskId }, (current, intent, actor) => {
    const changedBy = mutationOperationReference(intent, actor);
    return { goal: { ...current, revision: current.revision + 1, taskMemberships: [...current.taskMemberships, {
      taskId, lifecycle: 'pending', requiredUnitIds, addedBy: changedBy, addedAt: now,
      executionPlan: { executionPlanHash, executionPlanVersion: 1, changedBy },
    }] }, childWrites: [buildTaskPlanChildWrite(paths, { schemaVersion: 1, kind: 'canonical_task_plan', goalId, taskId,
      executionPlanHash, executionPlanVersion: 1, requiredUnitIds, executionUnits, changedBy })], result: {} };
  });
  const dispatchId = randomUUID();
  const child = (next: DispatchAttemptRecord): AtomicChildWrite => {
    const filePath = resolveDispatchAttemptPath(paths, dispatchId, 1);
    return { goalId, target: { store: 'dispatch_attempt', relativePath: path.basename(filePath) },
      expected: fs.existsSync(filePath) ? { state: 'present', sha256: hash(fs.readFileSync(filePath, 'utf8')) } : { state: 'absent' },
      content: JSON.stringify(next, null, 2) + '\n' };
  };
  commit('update_goal', {}, (current) => ({ goal: { ...current, revision: current.revision + 1,
    taskMemberships: current.taskMemberships.map((member) => member.taskId === taskId ? { ...member, lifecycle: 'active' } : member) }, result: {} }));
  commit('create_dispatch', {}, (current, intent, actor) => ({
    goal: { ...current, revision: current.revision + 1 },
    childWrites: [child({ schemaVersion: 1, kind: 'dispatch_attempt', goalId, taskId, unitId: 'cleanup-qa', dispatchId,
      dispatchGeneration: 1, status: 'queued', ownerAgentId: 'cleanup-qa', adapterId: 'local-adapter',
      fence: { goalRevision: current.revision, dispatchId, dispatchGeneration: 1, executionPlanHash, executionPlanVersion: 1,
        issuedBy: mutationOperationReference(intent, actor), issuedAt: now, invalidatedByOperationId: null, invalidatedAt: null },
      result: null, createdAt: now, startedAt: null, lastHeartbeatAt: null, updatedAt: now })], result: {},
  }));
  commit('record_heartbeat', {}, (current) => ({ goal: { ...current, revision: current.revision + 1 },
    childWrites: [child({ ...readDispatchAttemptRecord(paths, dispatchId, 1)!, status: 'running', startedAt: now, lastHeartbeatAt: now })], result: {} }));
  execFileSync('git', ['diff', '--check'], { cwd: worktreePath });
  const evidenceId = randomUUID();
  const evidence: CompletionEvidence = { schemaVersion: 1, kind: 'completion_evidence', evidenceId, goalId, taskId,
    unitId: 'cleanup-qa', dispatchId, dispatchGeneration: 1, agentId: 'cleanup-qa', role: 'qa', outcome: 'passed',
    dodItems: [executionUnits[0]!.dod], requiredTests: ['git diff --check'],
    testResults: [{ test: 'git diff --check', status: 'passed' }], mappings: [{ dod: executionUnits[0]!.dod, test: 'git diff --check' }] };
  const evidencePath = path.join(paths.evidenceDir, `${evidenceId}.json`);
  const evidenceBytes = JSON.stringify(evidence) + '\n';
  fs.writeFileSync(evidencePath, evidenceBytes);
  commit('record_terminal_result', {}, (current) => ({ goal: { ...current, revision: current.revision + 1,
    taskMemberships: current.taskMemberships.map((member) => member.taskId === taskId ? { ...member, lifecycle: 'terminal_pending_report' } : member) },
    childWrites: [child({ ...readDispatchAttemptRecord(paths, dispatchId, 1)!, status: 'success', result: {
      status: 'success', completedAt: now, evidenceRefs: [{ evidenceId, filePath: evidencePath, sha256: hash(evidenceBytes) }],
      resultHash: hash(evidenceBytes), errorCode: null, errorMessage: null } })], result: {} }));
  const requiredDispatchGenerations = { 'cleanup-qa': { dispatchId, dispatchGeneration: 1, executionPlanHash, executionPlanVersion: 1 } };
  const verify = () => {
    const verification = coordinator.verifyCompletion({ goalId, taskId, expectedGoalRevision: goal().revision, requiredDispatchGenerations });
    assert.equal(verification.eligible, true, JSON.stringify(verification));
    if (!verification.eligible) throw new Error('Completion is not eligible');
    return verification;
  };
  const proposalOperationId = commit('propose_completion', { taskId }, (current) => {
    const verification = verify();
    return { goal: { ...current, revision: current.revision + 1, taskMemberships: current.taskMemberships.map((member) =>
      member.taskId === taskId ? { ...member, lifecycle: 'terminal_reported' } : member) },
      result: { taskId, verificationHash: verification.verificationHash, executionPlanHash, executionPlanVersion: 1 } };
  });
  return { proposalOperationId, approve: () => {
    const proposal = coordinator.getCommittedReceipt(goalId, proposalOperationId)!;
    const operationId = commit('approve_completion', { taskId, proposalOperationId }, (current, intent, actor) => {
      const verification = verify();
      assert.equal((proposal.result as { verificationHash: string }).verificationHash, verification.verificationHash);
      const approval = { approvalId: `approval-${intent.operationId}`, taskId, proposalOperationId, approvalOperationId: intent.operationId,
        coordinatorAgentId: actor.principalId, coordinatorBindingGeneration: actor.bindingGeneration, goalRevision: current.revision,
        verificationHash: verification.verificationHash, executionPlanHash, executionPlanVersion: 1,
        approvedBy: mutationOperationReference(intent, actor), decisionSnapshotHash: verification.decisionSnapshot.snapshotHash, approvedAt: now };
      return { goal: { ...current, revision: current.revision + 1, taskMemberships: current.taskMemberships.map((member) =>
        member.taskId === taskId ? { ...member, lifecycle: 'completed' } : member), approvals: [...current.approvals, approval] },
        result: json(approval), completionProof: { operationId: intent.operationId, goalRevision: current.revision, taskId, purpose: 'completion',
          requiredDispatchGenerations, verificationHash: verification.verificationHash, executionPlanHash, executionPlanVersion: 1,
          evidenceHashes: verification.evidenceRefs.map(({ evidenceId, sha256 }) => ({ evidenceId, sha256 })),
          actorContext: actor, decisionSnapshot: verification.decisionSnapshot } };
    });
    return goal().approvals.find((approval) => approval.approvalOperationId === operationId)!;
  } };
}
