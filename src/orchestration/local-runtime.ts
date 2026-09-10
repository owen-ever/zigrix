import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { z } from 'zod';

import { type OneShotProcessResult } from '../runner/run.js';
import { LocalProcessRuntimeAdapter, createLocalExecutionStore, validateLocalLaunch, type LocalLaunchProfile, type LocalProcessWorktreeBinding } from '../runtime/local-process-adapter.js';
import { createBrokerBackedOneShotRuntime } from '../runtime/broker-reconciler.js';
import { listDispatchAttemptRecords, readDispatchAttemptRecord } from '../state/dispatch-attempts.js';
import { zigrixConfigSchema, type ZigrixConfig } from '../config/schema.js';
import { readCanonicalTaskPlan, resolveTaskPlansDir } from '../state/task-plans.js';
import { taskExecutionPolicySchema } from '../state/task-execution-policy.js';
import { readCanonicalTaskIsolationRequired } from './canonical-task-isolation.js';
import { readGoalRecord, type GoalRecord } from '../state/goals.js';
import { bindGoalControl, readGoalControl } from '../state/goal-controls.js';
import { CanonicalSchemaError } from '../state/control-plane-schema.js';
import { MutationPolicyDenial } from '../state/mutation-coordinator.js';
import type { ZigrixPaths } from '../state/paths.js';
import { readRepositoryRecord, readWorktreeRecord } from '../state/worktrees.js';
import { CanonicalRuntimeService, type CanonicalDispatchFactsProvider } from './canonical-runtime.js';
import { CanonicalRuntimeSupervisorControlPlane, type CanonicalRetryDispatchAuthority, type CanonicalRuntimeSupervisorControlPlaneOptions } from './runtime-control-plane.js';
import { RuntimeSupervisor } from './supervisor.js';
import { bootstrapCanonicalDispatch, buildCanonicalDispatchFacts, buildCanonicalDispatchContext, buildCanonicalRepositoryFact, buildCanonicalWorktreeFact, type CanonicalDispatchFacts } from './dispatch.js';
import type { LocalControlPlane } from './local-control-plane.js';
import { createStdoutEvidenceResolver } from './local-output-evidence.js';
import { admitLocalExecutable } from './local-launch.js';

const assignmentIdentifier = z.string().min(1).refine(
  (value) => value === value.trim() && !value.includes('\0'),
  'assignment identifiers must be nonblank, unpadded, and contain no NUL',
);
const executionAssignments = z.array(z.object({
  runtimeId: assignmentIdentifier,
  ownerAgentId: assignmentIdentifier,
}).strict().readonly()).superRefine((assignments, context) => {
  const runtimeIds = new Set<string>();
  const ownerAgentIds = new Set<string>();
  assignments.forEach((assignment, index) => {
    if (runtimeIds.has(assignment.runtimeId)) context.addIssue({ code: 'custom', path: [index, 'runtimeId'], message: 'duplicate runtimeId' });
    if (ownerAgentIds.has(assignment.ownerAgentId)) context.addIssue({ code: 'custom', path: [index, 'ownerAgentId'], message: 'duplicate ownerAgentId' });
    runtimeIds.add(assignment.runtimeId);
    ownerAgentIds.add(assignment.ownerAgentId);
  });
}).default([]).readonly();

const localRunSchema = z.object({
  schemaVersion: z.literal(1),
  goalId: z.string().min(1), taskId: z.string().min(1), unitId: z.string().min(1),
  operationId: z.uuid().optional(), dispatchId: z.string().min(1).optional(),
  dispatchGeneration: z.number().int().positive().default(1),
  repositories: z.array(z.object({ path: z.string().min(1), baseSha: z.string().regex(/^[0-9a-f]{40,64}$/) }).strict()).min(1),
  repositoryPath: z.string().min(1).optional(),
  executionPolicy: taskExecutionPolicySchema.optional(),
  assignments: executionAssignments,
  command: z.object({
    executable: z.string().min(1), args: z.array(z.string().min(1)).default([]),
    kind: z.enum(['native', 'git']).default('native'),
    env: z.record(z.string(), z.string()).default({}),
    timeoutMs: z.number().int().positive().max(2_147_483_647).default(300_000),
  }).strict(),
  heartbeatIntervalMs: z.number().int().positive().default(10_000),
  evidenceOutput: z.enum(['manifest', 'stdout_json']).default('manifest'),
}).strict();

export type LocalRunManifest = z.input<typeof localRunSchema>;
export type LocalExecutionAssignment = Readonly<{ runtimeId: string; ownerAgentId: string }>;

export function parseLocalRunManifest(value: unknown) {
  return Object.freeze(localRunSchema.parse(value));
}

export function createLocalReassignmentEligibility(options: Readonly<{
  paths: ZigrixPaths; goalId: string; taskId: string; adapterId: string; capabilityIds: readonly string[];
  assignments: readonly LocalExecutionAssignment[]; bindings: readonly LocalProcessWorktreeBinding[];
  profile: LocalLaunchProfile; args: readonly string[]; agentConfiguration?: ZigrixConfig['agents'];
}>): NonNullable<CanonicalRuntimeSupervisorControlPlaneOptions['manualReassignmentEligibility']> {
  const agents = options.agentConfiguration === undefined ? null : zigrixConfigSchema.shape.agents.parse(options.agentConfiguration);
  const assignments = options.assignments.map((assignment) => ({ ...assignment }));
  const bindings = options.bindings.map((binding) => ({ ...binding }));
  const profile = structuredClone(options.profile);
  const args = [...options.args];
  return ({ goal, context, targetAgentId }) => {
    const deny = (code: string, message: string): never => { throw new MutationPolicyDenial(code, message); };
    if (goal.goalId !== options.goalId || context.goalId !== goal.goalId || context.taskId !== options.taskId
      || context.adapterCapability.adapterId !== options.adapterId || !options.capabilityIds.includes(context.adapterCapability.capabilityId)
      || !bindings.some((binding) => binding.repositoryId === context.repositoryBinding.repositoryId && binding.worktreeId === context.worktreeBinding.worktreeId)) {
      deny('runtime_assignment_scope_mismatch', 'The reassignment does not belong to this local execution profile');
    }
    if (!assignments.some((assignment) => assignment.ownerAgentId === targetAgentId)) deny('runtime_target_unavailable', 'The target owner is not a configured local execution assignment');
    if (agents === null) deny('runtime_agent_registry_unavailable', 'Reassignment requires the configured agent registry');
    const registered = agents!;
    const target = registered.registry[targetAgentId];
    if (!target) deny('runtime_target_unregistered', 'The target owner is not registered');
    if (!target.enabled) deny('runtime_target_disabled', 'The target owner is disabled');
    if (registered.orchestration.excluded.includes(targetAgentId)) deny('runtime_target_excluded', 'The target owner is excluded');
    if (registered.orchestration.participants.length > 0 && !registered.orchestration.participants.includes(targetAgentId)) {
      deny('runtime_target_not_participant', 'The target owner is not an orchestration participant');
    }
    const membership = goal.taskMemberships.find((candidate) => candidate.taskId === context.taskId && candidate.requiredUnitIds.includes(context.unitId));
    if (!membership || ['completed', 'cancelled', 'grandfathered_open', 'active_unmanaged', 'migration_review_required'].includes(membership.lifecycle)
      || goal.approvals.some((approval) => approval.taskId === context.taskId)) deny('runtime_assignment_task_ineligible', 'The task is not eligible for managed runtime reassignment');
    const plan = readCanonicalTaskPlan(options.paths, goal.goalId, context.taskId);
    const unit = plan?.executionUnits.find((candidate) => candidate.id === context.unitId);
    const previous = readDispatchAttemptRecord(options.paths, context.dispatchId, context.dispatchGeneration);
    if (!membership?.executionPlan || !plan || !unit || plan.executionPlanHash !== membership.executionPlan.executionPlanHash
      || plan.executionPlanVersion !== membership.executionPlan.executionPlanVersion) deny('runtime_assignment_unit_unavailable', 'The required unit has no current canonical plan binding');
    if (!previous || previous.goalId !== goal.goalId || previous.taskId !== context.taskId || previous.unitId !== context.unitId
      || previous.adapterId !== options.adapterId || previous.fence.executionPlanHash !== context.executionPlanHash
      || previous.fence.executionPlanVersion !== context.executionPlanVersion) deny('runtime_assignment_dispatch_mismatch', 'The previous dispatch does not bind this reassignment');
    if (previous!.ownerAgentId === targetAgentId) deny('runtime_assignment_unchanged', 'Reassignment requires a different owner');
    const source = registered.registry[previous!.ownerAgentId];
    if (!source) deny('runtime_source_owner_unregistered', 'The source owner has no registered role');
    if (target.role !== source.role || unit!.kind === 'verification' && target.role !== 'qa') deny('runtime_target_role_mismatch', 'The target owner is not eligible for the execution-unit role');
    if (target.runtime !== source.runtime) deny('runtime_target_profile_mismatch', 'The target owner belongs to a different runtime profile');
    const beforeChange = unit!.owner === previous!.ownerAgentId && plan!.executionPlanHash === context.executionPlanHash
      && plan!.executionPlanVersion === context.executionPlanVersion;
    const committedChange = unit!.owner === targetAgentId && !['queued', 'running'].includes(previous!.status)
      && plan!.executionPlanVersion > context.executionPlanVersion && ['update_goal', 'reassign_runtime'].includes(plan!.changedBy.allowedOperation);
    if (!beforeChange && !committedChange) deny('runtime_assignment_plan_changed', 'The owner change is not the exact cancellation-fenced canonical transition');
    const controls = readLocalDispatchControlFacts(options.paths, goal, context.taskId);
    if (controls.decisionGates.some((gate) => gate.status === 'unresolved')) deny('decision_gate_unresolved', 'A canonical DecisionGate blocks reassignment');
    validateLocalLaunch(profile, { profileId: profile.profileId, args });
  };
}

/** Reads the committed control snapshot; a bound-but-missing/stale snapshot never means no gates. */
export function readLocalDispatchControlFacts(paths: ZigrixPaths, goal: GoalRecord, taskId: string): Pick<CanonicalDispatchFacts, 'declaredDecisionGateIds' | 'decisionGates'> {
  if (goal.status !== 'open') throw new MutationPolicyDenial('goal_not_open', 'Goal is not open for dispatch');
  const controls = readGoalControl(paths, goal.goalId);
  const observedBinding = controls === null ? undefined : bindGoalControl(controls);
  if (JSON.stringify(observedBinding) !== JSON.stringify(goal.controlState)) {
    throw new CanonicalSchemaError('invalid_canonical', 'localRuntime.controlState', 'control facts do not match the supplied Goal pointer');
  }
  if (controls !== null && controls.pause.state !== 'running') {
    throw new MutationPolicyDenial('pause_not_clear', 'The canonical pause fence blocks dispatch');
  }
  const gates = (controls?.gates ?? []).filter((gate) => gate.taskId === taskId && gate.state !== 'cancelled')
    .sort((left, right) => left.gateId < right.gateId ? -1 : left.gateId > right.gateId ? 1 : 0);
  if (gates.some((gate) => gate.state === 'resolved' && gate.resolution === 'rejected')) {
    throw new MutationPolicyDenial('decision_gate_rejected', 'A canonical DecisionGate rejected this task');
  }
  return {
    declaredDecisionGateIds: gates.map((gate) => gate.gateId),
    decisionGates: gates.map((gate) => ({ gateId: gate.gateId,
      status: gate.state === 'resolved' ? 'resolved' as const : 'unresolved' as const,
      resolutionId: gate.state === 'resolved' ? gate.resolvedBy!.operationId : null })),
  };
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync('/usr/bin/git', ['--no-pager', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('physical_worktree_verification_failed: ' + result.stderr);
  return result.stdout.trim();
}

/** Composes only the existing local adapter and the canonical runtime services. */
export function createLocalRuntime(control: LocalControlPlane, manifestValue: unknown, agentConfiguration?: ZigrixConfig['agents']) {
  const manifest = parseLocalRunManifest(manifestValue);
  const executable = admitLocalExecutable(manifest.command.executable);
  const { paths } = control;
  const operationId = manifest.operationId ?? randomUUID();
  const dispatchId = manifest.dispatchId ?? randomUUID();
  const identity = { goalId: manifest.goalId, taskId: manifest.taskId, unitId: manifest.unitId, dispatchId, dispatchGeneration: manifest.dispatchGeneration };
  const plan = readCanonicalTaskPlan(paths, manifest.goalId, manifest.taskId);
  const unit = plan?.executionUnits.find((candidate) => candidate.id === manifest.unitId);
  if (!plan || !unit) throw new Error('canonical_execution_unit_required');
  if (manifest.executionPolicy !== undefined && JSON.stringify(manifest.executionPolicy) !== JSON.stringify(plan.executionPolicy)) {
    throw new Error('execution_policy_mismatch: launch policy must exactly match the canonical task');
  }
  const isolationRequired = readCanonicalTaskIsolationRequired(paths, manifest.goalId, manifest.taskId);
  const requests = manifest.repositories.map((repository) => ({ ...repository, goalId: manifest.goalId, taskId: manifest.taskId, isolationRequired }));
  const preflight = control.worktreeManager.preflight(requests);
  const selected = manifest.repositoryPath === undefined
    ? preflight.repositories[0]
    : preflight.repositories.find((repository) => fs.realpathSync(repository.request.path) === fs.realpathSync(manifest.repositoryPath!));
  if (!selected) throw new Error('selected_repository_not_in_task');
  const worktreeRoot = path.join(paths.baseDir, 'runtime-worktrees');
  if (isolationRequired) fs.mkdirSync(worktreeRoot, { recursive: true });
  const executableStat = fs.statSync(executable, { bigint: true });
  const profile: LocalLaunchProfile = {
    profileId: 'local-one-shot', executable, executableKind: manifest.command.kind,
    executableIdentity: { realpath: executable, dev: executableStat.dev.toString(), ino: executableStat.ino.toString(),
      contentSha256: createHash('sha256').update(fs.readFileSync(executable)).digest('hex') },
    allowedArgumentVectors: [manifest.command.args],
    allowedWorktreeRoots: isolationRequired ? [fs.realpathSync(worktreeRoot)] : preflight.repositories.map(repository => repository.checkout!.realPath),
    fixedEnv: {
      ...manifest.command.env,
      ZIGRIX_EVIDENCE_DIR: fs.realpathSync(paths.evidenceDir),
      ZIGRIX_TASK_PLANS_DIR: fs.realpathSync(resolveTaskPlansDir(paths)),
      ZIGRIX_WORKTREES: JSON.stringify(preflight.repositories.filter(repository => !repository.checkout).map((repository) => ({ repositoryId: repository.identity.repositoryId, path: repository.worktreePath }))),
      ZIGRIX_REPOSITORIES: JSON.stringify(preflight.repositories.map(repository => ({ repositoryId: repository.identity.repositoryId,
        path: repository.checkout === undefined ? repository.worktreePath : repository.checkout.realPath, isolation: repository.checkout ? 'checkout' : 'worktree' }))),
    },
  };
  let execution: Promise<OneShotProcessResult> | undefined;
  const { runner, restartReconciler, verifyProcessLive } = createBrokerBackedOneShotRuntime({ durableRoot: path.join(paths.baseDir, 'local-service', 'broker') });
  const store = createLocalExecutionStore(path.join(paths.baseDir, 'local-service', 'executions.jsonl'));
  const bindings = preflight.repositories.map((repository) => ({ repositoryId: repository.identity.repositoryId,
    worktreeId: repository.worktreeId, cwd: repository.checkout === undefined ? repository.worktreePath : repository.checkout.realPath }));
  const adapter = new LocalProcessRuntimeAdapter({
    bindings,
    profiles: [profile],
    resolveInvocation: (context) => {
      const currentPlan = readCanonicalTaskPlan(paths, context.goalId, context.taskId);
      if (context.goalId !== manifest.goalId || context.taskId !== manifest.taskId
        || currentPlan?.executionPlanHash !== context.executionPlanHash || currentPlan.executionPlanVersion !== context.executionPlanVersion
        || !currentPlan.executionUnits.some((candidate) => candidate.id === context.unitId)
        || readCanonicalTaskIsolationRequired(paths, context.goalId, context.taskId) !== isolationRequired) throw new Error('launch_profile_not_bound_to_execution_unit');
      return { profileId: profile.profileId, args: manifest.command.args, timeoutMs: manifest.command.timeoutMs };
    },
    store,
    restartReconciler,
    verifyProcessLive: (record) => record.brokerAuthority !== null && verifyProcessLive(record.brokerAuthority),
    now: control.clock.now,
    runner: (request) => { execution = runner(request); return execution; },
    verifyWorktree: (context, binding) => {
      const canonical = binding.worktreeId === null ? null : readWorktreeRecord(paths, binding.worktreeId);
      const repository = readRepositoryRecord(paths, binding.repositoryId);
      const repositoryBinding = repository?.bindings.find(candidate => candidate.goalId === context.goalId && candidate.taskId === context.taskId);
      const checkout = binding.worktreeId === null ? repositoryBinding?.checkout : undefined;
      if (!repository || !repositoryBinding || (binding.worktreeId === null ? !checkout || isolationRequired : !canonical
        || canonical.worktreePath !== binding.cwd || canonical.ownership.goalId !== context.goalId || canonical.ownership.taskId !== context.taskId
        || !['ready', 'in_use'].includes(canonical.lifecycle) || canonical.cleanupAuthorizedBy !== null || canonical.cleanupBlock !== null
        || canonical.hasUnmergedChanges)) throw new Error('canonical_worktree_binding_missing');
      const cwd = fs.realpathSync(binding.cwd);
      if (checkout) {
        const stat = fs.statSync(cwd, { bigint: true });
        if (checkout.realPath !== cwd || checkout.dev !== stat.dev.toString() || checkout.ino !== stat.ino.toString()) throw new Error('canonical_checkout_identity_changed');
        for (const owner of repository.bindings) {
          if (!owner.checkout || owner.goalId === context.goalId && owner.taskId === context.taskId) continue;
          const member = readGoalRecord(paths, owner.goalId)?.taskMemberships.find(candidate => candidate.taskId === owner.taskId);
          if (!member || !['completed', 'cancelled'].includes(member.lifecycle)) throw new Error('foreign_checkout_ownership');
        }
      }
      const ancestry = [];
      for (let current = cwd; ; current = path.dirname(current)) {
        const stat = fs.statSync(current, { bigint: true });
        ancestry.push({ path: current, dev: stat.dev.toString(), ino: stat.ino.toString() });
        if (profile.allowedWorktreeRoots.includes(current)) break;
        if (current === path.dirname(current)) throw new Error('worktree_outside_runtime_root');
      }
      const commonDir = fs.realpathSync(path.resolve(cwd, git(cwd, ['rev-parse', '--git-common-dir'])));
      if (commonDir !== repository.gitCommonDir) throw new Error('canonical_repository_identity_changed');
      const unmerged = git(cwd, ['ls-files', '--unmerged']) !== '';
      return {
        canonicalCwd: cwd, repositoryId: binding.repositoryId, worktreeId: binding.worktreeId,
        repositoryHeadSha: git(repository.gitTopLevel, ['rev-parse', 'HEAD']),
        baseSha: canonical?.ownership.baseSha ?? repositoryBinding.baseSha, headSha: git(cwd, ['rev-parse', 'HEAD']),
        clean: git(cwd, ['status', '--porcelain=v1', '--untracked-files=all']) === '',
        ownedDirty: true, unmerged, checkoutOwned: checkout !== undefined,
        registered: canonical !== null && canonical.registeredWithGit
          && git(repository.gitTopLevel, ['worktree', 'list', '--porcelain']).split('\n').includes('worktree ' + cwd),
        ancestry,
      };
    },
  });
  const adapters = { get: (id: string) => id === adapter.adapterId ? adapter : undefined };
  const factsProvider: CanonicalDispatchFactsProvider = {
    getFacts: (input) => {
      const taskPlan = readCanonicalTaskPlan(paths, input.goal.goalId, input.taskId);
      if (!taskPlan) throw new Error('canonical_task_plan_missing');
      const controlFacts = readLocalDispatchControlFacts(paths, input.goal, input.taskId);
      const attempts = listDispatchAttemptRecords(paths).filter((attempt) => attempt.goalId === input.goal.goalId && attempt.taskId === input.taskId);
      store.refresh();
      const nextStartInstructionIds = [...store.effectOperations.values()].flatMap((operation) => {
        const instruction = operation.nextStart;
        return instruction && instruction.consumedByContextDigest === null
          && instruction.effect.goalId === input.goal.goalId && instruction.effect.taskId === input.taskId
          && instruction.effect.unitId === input.unitId ? [instruction.effect.effectId] : [];
      });
      const facts = buildCanonicalDispatchFacts({
        schemaVersion: 1, sourceRevision: input.goal.revision, goal: input.goal, taskId: input.taskId, unitId: input.unitId,
        ...controlFacts, taskPlan,
        adapterCapability: { adapterId: adapter.adapterId, capabilityId: adapter.capabilityIds[0]!, supported: true },
        executionUnits: taskPlan.executionUnits.filter((candidate) => taskPlan.requiredUnitIds.includes(candidate.id)).map((candidate) => {
          const latest = attempts.filter((attempt) => attempt.unitId === candidate.id).sort((a, b) => b.dispatchGeneration - a.dispatchGeneration)[0];
          return { unitId: candidate.id, dependsOn: candidate.dependsOn,
            status: candidate.id !== input.unitId && latest?.status === 'success' ? 'completed' as const : 'ready' as const };
        }),
        repositories: input.repositories.map((repository) => buildCanonicalRepositoryFact(repository, input.goal.goalId, input.taskId)),
        worktrees: input.worktrees.map((worktree) => buildCanonicalWorktreeFact(worktree, input.goal.goalId, input.taskId)),
        requiredNextStartInstructionIds: nextStartInstructionIds, acknowledgedNextStartInstructionIds: nextStartInstructionIds,
      });
      control.factsReceiptStore.record(facts);
      return facts;
    },
  };
  const retryDispatchAuthority: CanonicalRetryDispatchAuthority = {
    getCompositionIdentity: () => ({ ...control.factsReceiptStore.getCompositionIdentity(), kind: 'canonical-retry-dispatch-authority' }),
    derive: (input) => {
      const repositories = input.previousContext.repositories!.map(({ repositoryId }) => {
        const repository = readRepositoryRecord(paths, repositoryId);
        if (!repository) throw new Error('retry_repository_missing');
        return repository;
      });
      const worktrees = input.previousContext.worktrees!.map(({ worktreeId }) => {
        const worktree = readWorktreeRecord(paths, worktreeId);
        if (!worktree) throw new Error('retry_worktree_missing');
        return worktree;
      });
      const facts = factsProvider.getFacts({ goal: input.goal, taskId: input.previousContext.taskId, unitId: input.previousContext.unitId,
        adapterId: adapter.adapterId, repositories, worktrees });
      const receipt = control.factsReceiptStore.readCompleteFactsReceipt(facts.snapshotHash)!;
      const context = buildCanonicalDispatchContext({ facts, dispatchId: input.dispatchId, dispatchGeneration: input.dispatchGeneration,
        worktreeId: input.previousContext.worktreeBinding.worktreeId, repositoryId: input.previousContext.repositoryBinding.repositoryId });
      bootstrapCanonicalDispatch({ facts, dispatchContext: context });
      return { context, receipt: { receiptId: receipt.receiptId, authorityId: receipt.authorityId,
        sourceRevision: receipt.sourceRevision, completeFactsHash: receipt.completeFactsHash } };
    },
  };
  const clock = control.clock;
  const controlPlane = new CanonicalRuntimeSupervisorControlPlane({ paths, mutationCoordinator: control.coordinator,
    capabilityProvider: control.authority, clock, startAuthority: adapter, retryDispatchAuthority,
    recomputeDag: () => null,
    manualReassignmentEligibility: createLocalReassignmentEligibility({ paths, goalId: manifest.goalId, taskId: manifest.taskId,
      adapterId: adapter.adapterId, capabilityIds: adapter.capabilityIds, assignments: manifest.assignments, bindings,
      profile, args: manifest.command.args, agentConfiguration }),
    evidenceResolver: manifest.evidenceOutput === 'stdout_json' ? createStdoutEvidenceResolver(paths) : undefined });
  const supervisor = new RuntimeSupervisor({ stateFile: path.join(paths.baseDir, 'runtime-supervisor.json'),
    lockFile: path.join(paths.locksDir, 'runtime-supervisor.lock'), clock, adapters, controlPlane });
  const service = new CanonicalRuntimeService({ paths, coordinator: control.coordinator, controlPlane,
    worktreeManager: control.worktreeManager, supervisor, adapters, capabilityProvider: control.authority,
    factsProvider, factsReceiptStore: control.factsReceiptStore, clock,
    afterSupervisorTick: () => control.reconcileCommands() });
  const start = () => {
    const goal = readGoalRecord(paths, manifest.goalId);
    if (!goal) throw new Error('goal_not_found');
    const controls = readLocalDispatchControlFacts(paths, goal, manifest.taskId);
    if (controls.decisionGates.some((gate) => gate.status === 'unresolved')) {
      throw new MutationPolicyDenial('decision_gate_unresolved', 'A canonical DecisionGate is still open');
    }
    const currentUnit = readCanonicalTaskPlan(paths, manifest.goalId, manifest.taskId)?.executionUnits.find((candidate) => candidate.id === identity.unitId);
    if (!currentUnit) throw new Error('canonical_execution_unit_required');
    return service.prepareAndDispatch({ ...identity, operationId, ownerAgentId: currentUnit.owner,
      adapterId: adapter.adapterId, repositories: requests, worktreeId: selected.checkout ? null : selected.worktreeId,
      repositoryId: selected.identity.repositoryId,
      heartbeatIntervalMs: manifest.heartbeatIntervalMs });
  };
  const waitForExecution = async () => {
    // Adapter registers its settlement callback before start resolves. Awaiting
    // this exact process promise observes its durable terminal write.
    if (execution) await execution;
  };
  return Object.freeze({
    service, supervisor, controlPlane, adapter, start, waitForExecution,
    assignments: manifest.assignments,
    async run() {
      const dispatched = await start();
      const stop = new AbortController();
      const supervision = service.runSupervisor(stop.signal);
      try {
        await Promise.race([waitForExecution(), supervision]);
      } finally {
        stop.abort();
        await supervision;
      }
      // Completion is an exact signal, not a cadence poll. The canonical startup
      // reconciliation forces an observation and seals its terminal evidence.
      await supervisor.runStartup();
      await control.reconcileCommands();
      const localResult = store.recordsForAdapter(adapter.adapterId).find((record) => record.handle.handleId === dispatched.handle.handleId)?.result ?? null;
      return { goal: readGoalRecord(paths, manifest.goalId), dispatch: dispatched,
        runtimeResult: localResult,
        attempt: listDispatchAttemptRecords(paths).find((attempt) => attempt.dispatchId === identity.dispatchId && attempt.dispatchGeneration === identity.dispatchGeneration) };
    },
  });
}
