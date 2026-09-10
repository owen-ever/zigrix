import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { defaultConfig } from '../../src/config/defaults.js';
import { zigrixConfigSchema } from '../../src/config/schema.js';
import { EventSequencer } from '../../src/state/event-sequencer.js';
import { bootstrapGoalRecordForMigration, readGoalRecord } from '../../src/state/goals.js';
import { MutationCoordinator, mutationOperationReference } from '../../src/state/mutation-coordinator.js';
import { ensureBaseState, resolvePaths, resolveWorktreePath } from '../../src/state/paths.js';
import { ActorContextAuthority, deriveActorAuthorityFloorFile, withFencedFileLock } from '../../src/state/actor-context.js';
import { buildWorktreeChildWrite, listActiveCleanupEffectClaims, readRepositoryRecord, readWorktreeRecord, resolveRepositoryEffectLockPath } from '../../src/state/worktrees.js';
import { DefaultWorktreeManager, MutationCoordinatorWorktreeOperationAuthority, type GitInvocation } from '../../src/orchestration/worktree-manager.js';
import type { RuntimeControlPlaneCapabilityProvider } from '../../src/orchestration/runtime-control-plane.js';
import { prepareCleanupCompletion } from '../helpers/cleanup-completion.js';
import { writeDeliberateGoalFixtureBytes } from '../helpers/goal-store.js';

const mode = process.argv[2] ?? 'present';
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-cleanup-takeover-')));
const repo = path.join(root, 'repo');
fs.mkdirSync(repo);
const git = (args: string[], cwd = repo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
git(['init', '-q']);
git(['config', 'user.name', 'Cleanup test']);
git(['config', 'user.email', 'cleanup@example.invalid']);
fs.writeFileSync(path.join(repo, 'tracked'), 'base\n');
git(['add', 'tracked']);
git(['commit', '-qm', 'base']);
const baseSha = git(['rev-parse', 'HEAD']);
const NOW = '2026-07-13T12:00:00.000Z';
const baseDir = path.join(root, 'state');
const paths = resolvePaths(zigrixConfigSchema.parse({
  ...structuredClone(defaultConfig),
  paths: {
    baseDir, tasksDir: path.join(baseDir, 'tasks'), evidenceDir: path.join(baseDir, 'evidence'),
    promptsDir: path.join(baseDir, 'prompts'), eventsFile: path.join(baseDir, 'events.jsonl'),
    indexFile: path.join(baseDir, 'index.json'), runsDir: path.join(baseDir, 'runs'), rulesDir: path.join(baseDir, 'rules'),
  },
}));
ensureBaseState(paths);
new EventSequencer(paths, { now: () => NOW }).state();
const createdBy = {
  operationId: randomUUID(), goalId: 'goal-1', allowedOperation: 'create_goal' as const,
  actor: { actorKind: 'service' as const, principalId: 'bootstrap', bindingGeneration: 0 },
  expectedGoalRevision: 0, ingressSeq: null, submittedAt: NOW,
};
bootstrapGoalRecordForMigration(paths, {
  schemaVersion: 1, kind: 'goal', goalId: 'goal-1', revision: 0, status: 'open', taskMemberships: [], dagEdges: [],
  coordinatorBinding: { coordinatorAgentId: 'coordinator-1', bindingGeneration: 1, changedBy: createdBy, changedAt: NOW },
  administratorBindingGeneration: 1, approvals: [], legacyProvenance: [], createdAt: NOW, updatedAt: NOW,
});
const nonceLedgerFile = path.join(paths.ingressDir, 'cleanup-nonces.json');
const actorOptions = {
  issuers: {
    coordinator: { secret: 'cleanup-restart-coordinator-secret-at-least-32-bytes', allowedActorKinds: ['coordinator'] as const },
    administrator: { secret: 'cleanup-restart-administrator-secret-at-least-32-bytes', allowedActorKinds: ['administrator'] as const },
  },
  nonceLedgerFile, authorityFloorFile: deriveActorAuthorityFloorFile(nonceLedgerFile), now: () => new Date(NOW),
};
const calls: GitInvocation[] = [];
let worktreeId: string | null = null;
let armed = false;
let removed = false;
let crashPointSeen = false;
let takeoverCrashArmed = false;
const compose = (generation: number, invalid: 'forged' | 'expired' | 'future' | null = null) => {
  const actorAuthority = new ActorContextAuthority(actorOptions);
  const cleanupAuthorityToken = Object.freeze({});
  const capabilityProvider: RuntimeControlPlaneCapabilityProvider = {
    issue: (input) => {
      const issuer = invalid === 'expired' || invalid === 'future'
        ? new ActorContextAuthority({ ...actorOptions, now: () => new Date(Date.parse(NOW) + (invalid === 'expired' ? -120_000 : 60_000)) })
        : actorAuthority;
      const actor = issuer.issue({ ...input, issuer: 'coordinator', actorKind: 'coordinator',
        principalId: `coordinator-${generation}`, bindingGeneration: generation, ttlMs: 60_000 });
      return invalid === 'forged' ? { ...actor, attestation: 'A'.repeat(43) } : actor;
    },
  };
  const eventSequencer = new EventSequencer(paths, { now: () => NOW });
  eventSequencer.state();
  const coordinator = new MutationCoordinator({
    paths, actorAuthority, eventSequencer, sequencingMode: 'canonical', cleanupAuthorityToken, now: actorOptions.now,
    onCrashPoint: (point) => {
      if (takeoverCrashArmed && point === mode.replace('rebind_', '')) {
        takeoverCrashArmed = false;
        throw new Error('takeover journal restart boundary');
      }
      if (!armed || worktreeId === null) return;
      const claim = readWorktreeRecord(paths, worktreeId)?.cleanupAttempts?.at(-1);
      const atBoundary = ['removed', 'retained'].includes(mode) ? removed && point === 'ingress_reserved'
        : point === 'replay' && claim?.status === 'effect_claimed';
      if (atBoundary) {
        armed = false;
        crashPointSeen = true;
        throw new Error('active claim restart boundary');
      }
    },
  });
  const authority = new MutationCoordinatorWorktreeOperationAuthority({
    paths, coordinator, capabilityProvider, clock: { now: () => NOW }, cleanupAuthorityToken,
  });
  const manager = new DefaultWorktreeManager({
    authority, worktreeRoot: path.join(baseDir, 'children'), now: actorOptions.now,
    readRepositoryRecord: (id) => readRepositoryRecord(paths, id), readWorktreeRecord: (id) => readWorktreeRecord(paths, id),
    runner: (invocation) => {
      calls.push(invocation);
      invocation.effectAuthority.assertOwned();
      if (invocation.argv[0] === 'worktree' && invocation.argv[1] === 'remove') {
        if (mode === 'retained') {
          fs.rmSync(readWorktreeRecord(paths, worktreeId!)!.worktreePath, { recursive: true });
          removed = true;
          return { exitCode: 1, stdout: '', stderr: 'interrupted removal retained Git registration' };
        }
        const result = invocation.execute();
        removed = true;
        return result;
      }
      return invocation.execute();
    },
  });
  return { coordinator, actorAuthority, manager, authority, capabilityProvider, cleanupAuthorityToken };
};
const first = compose(1);
const preflight = first.manager.preflight([{ goalId: 'goal-1', taskId: 'task-1', path: repo, baseSha, isolationRequired: true }]);
const preparation = first.manager.prepare(preflight, { operationId: randomUUID(),
  expectedCanonicalHashes: Object.fromEntries(preflight.repositories.map((item) => [item.worktreeId, null])) });
assert.equal(preparation.status, 'ready', preparation.error ?? undefined);
const ready = preparation.worktrees[0]!;
worktreeId = ready.worktreeId;
const canonicalHash = (record: unknown) => createHash('sha256').update(JSON.stringify(record, null, 2) + '\n').digest('hex');
const cleanup = { worktreeId, operationId: randomUUID(), expectedCanonicalHash: canonicalHash(ready) };
if (mode === 'before_approval') {
  assert.throws(() => first.manager.cleanup(cleanup), { code: 'cleanup_approval_required' });
  assert.equal(calls.some((call) => call.argv[0] === 'worktree' && call.argv[1] === 'remove'), false);
  assert.deepEqual(readWorktreeRecord(paths, worktreeId), ready);
  assert.equal(fs.existsSync(ready.worktreePath), true);
  const before = readGoalRecord(paths, 'goal-1')!;
  const operationId = randomUUID();
  const requestFingerprint = '1'.repeat(64);
  const request = { operationId, goalId: 'goal-1', allowedOperation: 'authorize_cleanup' as const,
    expectedGoalRevision: before.revision, payload: { requestFingerprint } };
  first.coordinator.submit(request, first.capabilityProvider.issue(request));
  const outcome = first.coordinator.drainGoal('goal-1', (goal, intent, actor) => {
    const authorization = mutationOperationReference(intent, actor);
    return { goal: { ...goal, revision: goal.revision + 1 }, childWrites: [buildWorktreeChildWrite({ ...ready,
      lifecycle: 'cleanup_pending', cleanupAuthorizedBy: authorization, cleanupAttempts: [{
        attemptGeneration: 1, effectGeneration: 1, authorization, expectedCanonicalHash: canonicalHash(ready),
        requestFingerprint, claimHash: null, retainedRef: null, retainedTarget: null, observedHead: null,
        gitWorktreeId: null, effectIdentity: null, effectReceipt: null, status: 'pending', block: null,
      }] }, ready)], result: {} };
  }, operationId).find((item) => item.operationId === operationId);
  assert.equal(outcome?.status, 'rejected');
  assert.equal(outcome?.code, 'cleanup_approval_required');
  assert.deepEqual(readGoalRecord(paths, 'goal-1'), before);
  assert.deepEqual(readWorktreeRecord(paths, worktreeId), ready);
  console.log(JSON.stringify({ mode, denied: true }));
  process.exit(0);
}
const completion = prepareCleanupCompletion({ paths, coordinator: first.coordinator, capabilityProvider: first.capabilityProvider,
  goalId: 'goal-1', taskId: 'task-1', worktreePath: ready.worktreePath, now: NOW });
// A successful verifier and persisted proposal still are not completion approval.
assert.throws(() => first.manager.cleanup(cleanup), { code: 'cleanup_approval_required' });
assert.deepEqual(readWorktreeRecord(paths, worktreeId), ready);
const approval = completion.approve();
assert.equal(readGoalRecord(paths, 'goal-1')!.approvals.length, 1);
assert.equal(approval.proposalOperationId, completion.proposalOperationId);
if (mode === 'approval_boundaries') {
  const approvedGoal = readGoalRecord(paths, 'goal-1')!;
  const forgedOperationId = randomUUID();
  for (const [changedApproval, code] of [
    [{ ...approval, verificationHash: '0'.repeat(64) }, 'cleanup_approval_required'],
    [{ ...approval, approvalOperationId: forgedOperationId, approvedBy: { ...approval.approvedBy!, operationId: forgedOperationId } }, 'cleanup_approval_required'],
    [{ ...approval, proposalOperationId: randomUUID() }, 'cleanup_approval_required'],
    [{ ...approval, executionPlanVersion: approval.executionPlanVersion! + 1 }, 'invalid_canonical'],
  ] as const) {
    // Deliberate corrupt/legacy inputs only; the positive approval above is genuine.
    writeDeliberateGoalFixtureBytes(paths, { ...approvedGoal, approvals: [changedApproval] });
    assert.throws(() => first.manager.cleanup(cleanup), { code });
    assert.deepEqual(readWorktreeRecord(paths, worktreeId), ready);
    assert.equal(calls.some((call) => call.argv[0] === 'worktree' && call.argv[1] === 'remove'), false);
    assert.equal(fs.existsSync(ready.worktreePath), true);
    writeDeliberateGoalFixtureBytes(paths, approvedGoal);
  }
  const cleaned = first.manager.cleanup(cleanup);
  assert.equal(cleaned.status, 'cleaned');
  assert.equal(calls.filter((call) => call.argv[0] === 'worktree' && call.argv[1] === 'remove').length, 1);
  assert.deepEqual(first.manager.cleanup(cleanup), cleaned);
  assert.equal(git(['rev-parse', cleaned.worktree.durableRef!]), baseSha);
  console.log(JSON.stringify({ mode, denied: true }));
  process.exit(0);
}
armed = true;
assert.throws(() => first.manager.cleanup(cleanup), /active claim restart boundary/);
assert.equal(crashPointSeen, true);
const claimed = readWorktreeRecord(paths, worktreeId)!;
assert.equal(claimed.cleanupAttempts?.at(-1)?.status, 'effect_claimed');
const claimBytes = fs.readFileSync(resolveWorktreePath(paths, worktreeId), 'utf8');
if (mode === 'unapproved_claim') {
  const approvedGoal = readGoalRecord(paths, 'goal-1')!;
  // Model an older unapproved durable claim without minting new cleanup authority.
  writeDeliberateGoalFixtureBytes(paths, { ...approvedGoal, approvals: [], taskMemberships: approvedGoal.taskMemberships.map((member) =>
    ({ ...member, lifecycle: 'terminal_reported' })) });
  assert.throws(() => compose(1).manager.cleanup(cleanup), { code: 'cleanup_approval_required' });
  const attempt = claimed.cleanupAttempts!.at(-1)!;
  assert.throws(() => first.authority.verifyCleanupEffect({ operationId: cleanup.operationId,
    worktreeId, expectedCanonicalHash: canonicalHash(claimed), requestFingerprint: attempt.requestFingerprint,
    claimHash: attempt.claimHash!, effectGeneration: attempt.effectGeneration }), { code: 'cleanup_approval_required' });
  const recoveryInput = { worktreeId, canonicalHash: canonicalHash(claimed), operationId: randomUUID() };
  const recoveryActor = first.capabilityProvider.issue({ operationId: recoveryInput.operationId, goalId: 'goal-1',
    allowedOperation: 'complete_cleanup', expectedGoalRevision: approvedGoal.revision });
  assert.throws(() => first.coordinator.verifyCleanupRecoveryAuthority(first.cleanupAuthorityToken, recoveryInput, recoveryActor),
    { code: 'cleanup_approval_required' });
  assert.equal(fs.readFileSync(resolveWorktreePath(paths, worktreeId), 'utf8'), claimBytes);
  assert.equal(calls.some((call) => call.argv[0] === 'worktree' && call.argv[1] === 'remove'), false);
  assert.equal(fs.existsSync(ready.worktreePath), true);
  console.log(JSON.stringify({ mode, denied: true }));
  process.exit(0);
}
if (mode === 'dirty') fs.writeFileSync(path.join(ready.worktreePath, 'untracked'), 'retain me\n');
if (mode === 'changed') {
  fs.writeFileSync(path.join(ready.worktreePath, 'tracked'), 'changed\n');
  git(['add', 'tracked'], ready.worktreePath);
  git(['commit', '-qm', 'changed'], ready.worktreePath);
}
if (mode === 'foreign') {
  fs.renameSync(ready.worktreePath, `${ready.worktreePath}-original`);
  fs.mkdirSync(ready.worktreePath);
  fs.writeFileSync(path.join(ready.worktreePath, 'foreign'), 'not owned\n');
}
let restarted = compose(2);
restarted.coordinator.recoverGoal('goal-1');
const before = readGoalRecord(paths, 'goal-1')!;
const claims = listActiveCleanupEffectClaims(paths, 'goal-1');
const bindPlanner: Parameters<MutationCoordinator['drainGoal']>[1] = (goal, intent, actor) => ({
  goal: { ...goal, revision: goal.revision + 1, coordinatorBinding: {
    coordinatorAgentId: intent.allowedOperation === 'revoke_coordinator' ? null : 'coordinator-2',
    bindingGeneration: 2, changedBy: mutationOperationReference(intent, actor), changedAt: NOW } }, result: {},
});
if (mode === 'present') {
  for (const [operation, manifest] of [
    ['bind_coordinator', null],
    ['bind_coordinator', []],
    ['bind_coordinator', [{ ...claims[0]!, canonicalHash: '0'.repeat(64) }]],
    ['bind_coordinator', [{ ...claims[0]!, operationId: randomUUID() }]],
    ['revoke_coordinator', claims],
  ] as const) {
    const deniedId = randomUUID();
    const deniedRequest = { operationId: deniedId, goalId: 'goal-1', allowedOperation: operation,
      expectedGoalRevision: before.revision, payload: { cleanupEffectClaims: manifest === null ? null : [...manifest] } };
    const actor = restarted.actorAuthority.issue({ ...deniedRequest, issuer: 'administrator', actorKind: 'administrator',
      principalId: 'administrator', bindingGeneration: 1, ttlMs: 60_000 });
    restarted.coordinator.submit(deniedRequest, actor);
    const denied = restarted.coordinator.drainGoal('goal-1', bindPlanner, deniedId);
    assert.equal(denied[0]?.code, 'cleanup_takeover_required');
    assert.equal(denied[0]?.status, 'rejected');
    assert.deepEqual(readGoalRecord(paths, 'goal-1'), before);
    assert.equal(fs.readFileSync(resolveWorktreePath(paths, worktreeId), 'utf8'), claimBytes);
  }
}
const operationId = randomUUID();
const takeover = { operationId, goalId: 'goal-1', allowedOperation: 'bind_coordinator' as const,
  expectedGoalRevision: before.revision, payload: { cleanupEffectClaims: listActiveCleanupEffectClaims(paths, 'goal-1') } };
const administrator = restarted.actorAuthority.issue({ ...takeover, issuer: 'administrator', actorKind: 'administrator',
  principalId: 'administrator', bindingGeneration: 1, ttlMs: 60_000 });
restarted.coordinator.submit(takeover, administrator);
const drainTakeover = () => restarted.coordinator.drainGoal('goal-1', bindPlanner, operationId);
if (mode === 'lease') {
  withFencedFileLock(resolveRepositoryEffectLockPath(baseDir, ready.ownership.repositoryId), {
    now: actorOptions.now, recoverySafe: () => true,
    busyError: (message) => new Error(message), unsafeRecoveryError: (message) => new Error(message),
  }, () => {
    assert.throws(drainTakeover, { code: 'goal_lock_busy' });
    assert.throws(() => restarted.coordinator.recoverGoal('goal-1'), { code: 'goal_lock_busy' });
    assert.deepEqual(readGoalRecord(paths, 'goal-1'), before);
    assert.equal(fs.readFileSync(resolveWorktreePath(paths, worktreeId!), 'utf8'), claimBytes);
  });
} else if (mode.startsWith('rebind_')) {
  takeoverCrashArmed = true;
  assert.throws(drainTakeover, /takeover journal restart boundary/);
  assert.equal(takeoverCrashArmed, false);
} else {
  assert.equal(drainTakeover().find((outcome) => outcome.operationId === operationId)?.status, 'committed');
}
restarted = compose(2);
restarted.coordinator.recoverGoal('goal-1');
assert.equal(restarted.coordinator.getOutcome('goal-1', operationId)?.status, 'committed');
assert.equal(fs.readFileSync(resolveWorktreePath(paths, worktreeId), 'utf8'), claimBytes);
assert.deepEqual(before.approvals, [approval]);
assert.deepEqual(readGoalRecord(paths, 'goal-1')!.approvals, [approval]);
const removals = () => calls.filter((call) => call.argv[0] === 'worktree' && call.argv[1] === 'remove').length;
const beforeRecoveryRemovals = removals();
assert.throws(() => first.manager.cleanup(cleanup), { code: 'actor_scope_mismatch' });
assert.equal(fs.readFileSync(resolveWorktreePath(paths, worktreeId), 'utf8'), claimBytes);
for (const [invalid, code] of [
  ['forged', 'actor_signature_invalid'], ['expired', 'actor_expired'], ['future', 'actor_not_yet_valid'],
] as const) {
  assert.throws(() => compose(2, invalid).manager.cleanup(cleanup), { code });
  assert.equal(fs.readFileSync(resolveWorktreePath(paths, worktreeId), 'utf8'), claimBytes);
}
const recovered = restarted.manager.cleanup(cleanup);
assert.equal(recovered.status, mode === 'removed' ? 'cleaned' : 'cleanup_blocked');
assert.equal(removals(), beforeRecoveryRemovals);
const terminal = recovered.worktree.cleanupAttempts!.at(-1)!;
assert.deepEqual({ ...terminal, status: claimed.cleanupAttempts![0]!.status, block: null, effectReceipt: null }, claimed.cleanupAttempts![0]);
assert.equal(git(['rev-parse', terminal.retainedRef!]), terminal.retainedTarget);
assert.deepEqual(restarted.manager.cleanup(cleanup), recovered);
assert.throws(() => first.manager.cleanup(cleanup), { code: 'actor_scope_mismatch' });
assert.equal(removals(), beforeRecoveryRemovals);
restarted.actorAuthority.revokeBeforeGeneration('goal-1', 'coordinator', 'coordinator-2', 3);
assert.throws(() => restarted.manager.cleanup(cleanup), { code: 'actor_generation_revoked' });
assert.equal(removals(), beforeRecoveryRemovals);
if (mode === 'dirty') assert.equal(fs.readFileSync(path.join(ready.worktreePath, 'untracked'), 'utf8'), 'retain me\n');
if (mode === 'changed') assert.notEqual(git(['rev-parse', 'HEAD'], ready.worktreePath), baseSha);
if (mode === 'foreign') assert.equal(fs.readFileSync(path.join(ready.worktreePath, 'foreign'), 'utf8'), 'not owned\n');
assert.equal(fs.existsSync(ready.worktreePath), !['removed', 'retained'].includes(mode));
assert.equal(git(['worktree', 'list', '--porcelain']).includes(`worktree ${ready.worktreePath}\n`), mode !== 'removed');
for (const call of calls) assert.equal(call.argv.some((arg) => ['--force', '-f', '-D'].includes(arg)), false);
console.log(JSON.stringify({ mode, status: recovered.status, removals: removals(), claimHash: terminal.claimHash }));
