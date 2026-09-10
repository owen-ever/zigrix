import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema, type ZigrixConfig } from '../src/config/schema.js';
import { resolvePaths } from '../src/state/paths.js';
import type { GoalRecord } from '../src/state/goals.js';
import type { OperationReference } from '../src/state/control-plane-schema.js';
import { readCanonicalTaskPlan, type CanonicalTaskPlanRecord } from '../src/state/task-plans.js';
import { readDispatchAttemptRecord, type DispatchAttemptRecord } from '../src/state/dispatch-attempts.js';
import { readGoalControl } from '../src/state/goal-controls.js';
import type { DispatchContext } from '../src/orchestration/dispatch.js';
import type { LocalLaunchProfile } from '../src/runtime/local-process-adapter.js';
import { createLocalReassignmentEligibility } from '../src/orchestration/local-runtime.js';

vi.mock('../src/state/task-plans.js', async () => ({ ...await vi.importActual<typeof import('../src/state/task-plans.js')>('../src/state/task-plans.js'), readCanonicalTaskPlan: vi.fn() }));
vi.mock('../src/state/dispatch-attempts.js', async () => ({ ...await vi.importActual<typeof import('../src/state/dispatch-attempts.js')>('../src/state/dispatch-attempts.js'), readDispatchAttemptRecord: vi.fn() }));
vi.mock('../src/state/goal-controls.js', async () => ({ ...await vi.importActual<typeof import('../src/state/goal-controls.js')>('../src/state/goal-controls.js'), readGoalControl: vi.fn() }));

const now = '2026-09-06T12:00:00.000Z';
const paths = resolvePaths(zigrixConfigSchema.parse(defaultConfig));
function fixture() {
  const reference: OperationReference = { operationId: 'operation', goalId: 'goal', allowedOperation: 'add_task',
    actor: { actorKind: 'administrator', principalId: 'admin', bindingGeneration: 1 }, expectedGoalRevision: 0, ingressSeq: '1', submittedAt: now };
  const plan: CanonicalTaskPlanRecord = { schemaVersion: 1, kind: 'canonical_task_plan', goalId: 'goal', taskId: 'task',
    executionPlanHash: 'a'.repeat(64), executionPlanVersion: 1, requiredUnitIds: ['unit'], changedBy: reference,
    executionUnits: [{ id: 'unit', title: 'work', kind: 'implementation', owner: 'source', workPackage: 'work', dependsOn: [], parallel: false, status: 'pending', dod: 'check', requiredTests: ['check'] }] };
  const goal: GoalRecord = { schemaVersion: 1, kind: 'goal', goalId: 'goal', revision: 3, status: 'open',
    taskMemberships: [{ taskId: 'task', lifecycle: 'active', requiredUnitIds: ['unit'], addedBy: reference, addedAt: now,
      executionPlan: { executionPlanHash: plan.executionPlanHash, executionPlanVersion: 1, changedBy: reference } }],
    dagEdges: [], approvals: [], legacyProvenance: [], administratorBindingGeneration: 1,
    coordinatorBinding: { coordinatorAgentId: 'coordinator', bindingGeneration: 1, changedBy: reference, changedAt: now }, createdAt: now, updatedAt: now };
  const context: DispatchContext = { goalId: 'goal', goalRevision: 2, taskId: 'task', unitId: 'unit', dispatchId: 'dispatch', dispatchGeneration: 1,
    executionPlanHash: plan.executionPlanHash, executionPlanVersion: 1, factsSchemaVersion: 1, factsSourceRevision: 2, factsSnapshotHash: 'b'.repeat(64),
    dependencySnapshot: [], gateSnapshot: [], adapterCapability: { adapterId: 'local-process', capabilityId: 'argv-one-shot' },
    repositoryBinding: { repositoryId: 'repo', headSha: 'c'.repeat(40) },
    worktreeBinding: { worktreeId: 'worktree', repositoryId: 'repo', baseSha: 'c'.repeat(40), headSha: 'c'.repeat(40) }, acknowledgedNextStartInstructions: [] };
  const previous: DispatchAttemptRecord = { schemaVersion: 1, kind: 'dispatch_attempt', goalId: 'goal', taskId: 'task', unitId: 'unit',
    dispatchId: 'dispatch', dispatchGeneration: 1, status: 'running', ownerAgentId: 'source', adapterId: 'local-process',
    fence: { goalRevision: 1, dispatchId: 'dispatch', dispatchGeneration: 1, executionPlanHash: plan.executionPlanHash, executionPlanVersion: 1,
      issuedBy: { ...reference, allowedOperation: 'create_dispatch', expectedGoalRevision: 1 }, issuedAt: now, invalidatedAt: null, invalidatedByOperationId: null },
    result: null, createdAt: now, startedAt: now, lastHeartbeatAt: now, updatedAt: now };
  const agents: ZigrixConfig['agents'] = { registry: {
    source: { label: 'source', role: 'backend', runtime: 'local-process', enabled: true, metadata: {} },
    target: { label: 'target', role: 'backend', runtime: 'local-process', enabled: true, metadata: {} },
  }, orchestration: { participants: ['source', 'target'], excluded: [], orchestratorId: 'coordinator' } };
  const executable = fs.realpathSync('/usr/bin/true'); const stat = fs.statSync(executable, { bigint: true });
  const profile: LocalLaunchProfile = { profileId: 'profile', executable, executableKind: 'native',
    executableIdentity: { realpath: executable, dev: stat.dev.toString(), ino: stat.ino.toString(), contentSha256: createHash('sha256').update(fs.readFileSync(executable)).digest('hex') },
    allowedArgumentVectors: [[]], fixedEnv: {}, allowedWorktreeRoots: ['/worktrees'] };
  vi.mocked(readCanonicalTaskPlan).mockReturnValue(plan); vi.mocked(readDispatchAttemptRecord).mockReturnValue(previous); vi.mocked(readGoalControl).mockReturnValue(null);
  const options = { paths, goalId: 'goal', taskId: 'task', adapterId: 'local-process', capabilityIds: ['argv-one-shot'],
    assignments: [{ runtimeId: 'configured', ownerAgentId: 'target' }], bindings: [{ repositoryId: 'repo', worktreeId: 'worktree', cwd: '/worktrees/worktree' }],
    profile, args: [], agentConfiguration: agents };
  return { goal, context, plan, previous, agents, options, input: { goal, context, targetAgentId: 'target' } };
}
beforeEach(() => { vi.resetAllMocks(); });

describe('local manual reassignment eligibility', () => {
  it('accepts only the configured compatible different owner and the committed post-cancel owner transition', () => {
    const f = fixture(); const check = createLocalReassignmentEligibility(f.options);
    expect(() => check(f.input)).not.toThrow();
    f.previous.status = 'invalidated';
    f.plan.executionUnits[0].owner = 'target'; f.plan.executionPlanVersion = 2; f.plan.executionPlanHash = 'd'.repeat(64);
    f.plan.changedBy = { ...f.plan.changedBy, allowedOperation: 'reassign_runtime' };
    f.goal.taskMemberships[0].executionPlan = { executionPlanHash: f.plan.executionPlanHash, executionPlanVersion: 2, changedBy: f.plan.changedBy };
    expect(() => check(f.input)).not.toThrow();
  });
  it.each([
    { code: 'runtime_target_unavailable', change: (f: ReturnType<typeof fixture>) => { f.input.targetAgentId = 'unconfigured'; } },
    { code: 'runtime_target_disabled', change: (f: ReturnType<typeof fixture>) => { f.agents.registry.target.enabled = false; } },
    { code: 'runtime_target_excluded', change: (f: ReturnType<typeof fixture>) => { f.agents.orchestration.participants = ['source']; f.agents.orchestration.excluded = ['target']; } },
    { code: 'runtime_target_not_participant', change: (f: ReturnType<typeof fixture>) => { f.agents.orchestration.participants = ['source']; } },
    { code: 'runtime_target_unregistered', change: (f: ReturnType<typeof fixture>) => { delete f.agents.registry.target; f.agents.orchestration.participants = ['source']; } },
    { code: 'runtime_target_role_mismatch', change: (f: ReturnType<typeof fixture>) => { f.agents.registry.target.role = 'frontend'; } },
    { code: 'runtime_target_profile_mismatch', change: (f: ReturnType<typeof fixture>) => { f.agents.registry.target.runtime = 'different-runtime'; } },
    { code: 'runtime_assignment_scope_mismatch', change: (f: ReturnType<typeof fixture>) => { f.input.context = { ...f.context, taskId: 'foreign-task' }; } },
    { code: 'runtime_assignment_task_ineligible', change: (f: ReturnType<typeof fixture>) => { f.goal.taskMemberships[0].lifecycle = 'completed'; } },
    { code: 'runtime_assignment_dispatch_mismatch', change: (f: ReturnType<typeof fixture>) => { f.previous.ownerAgentId = 'source'; f.previous.fence.executionPlanHash = 'f'.repeat(64); } },
    { code: 'runtime_assignment_unchanged', change: (f: ReturnType<typeof fixture>) => { f.previous.ownerAgentId = 'target'; } },
    { code: 'runtime_assignment_plan_changed', change: (f: ReturnType<typeof fixture>) => { f.plan.executionUnits[0].owner = 'target'; } },
  ])('denies $code without fallback success', ({ code, change }) => {
    const f = fixture(); change(f);
    expect(() => createLocalReassignmentEligibility(f.options)(f.input)).toThrowError(expect.objectContaining({ code }));
  });
  it('fails closed when the agent registry was not supplied', () => {
    const f = fixture(); const { agentConfiguration: _configuration, ...options } = f.options;
    expect(() => createLocalReassignmentEligibility(options)(f.input)).toThrowError(expect.objectContaining({ code: 'runtime_agent_registry_unavailable' }));
  });
  it('does not let caller mutation enable a disabled captured target', () => {
    const f = fixture(); f.agents.registry.target.enabled = false;
    const check = createLocalReassignmentEligibility(f.options); f.agents.registry.target.enabled = true;
    expect(() => check(f.input)).toThrowError(expect.objectContaining({ code: 'runtime_target_disabled' }));
  });
  it('revalidates the exact executable profile instead of merely checking an owner string', () => {
    const f = fixture(); f.options.profile = { ...f.options.profile, executableIdentity: { ...f.options.profile.executableIdentity, contentSha256: '0'.repeat(64) } };
    expect(() => createLocalReassignmentEligibility(f.options)(f.input)).toThrowError(expect.objectContaining({ code: 'unsafe_invocation' }));
  });
});
