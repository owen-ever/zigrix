import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../src/config/defaults.js';
import { resolvePaths } from '../src/state/paths.js';
import type { GoalRecord } from '../src/state/goals.js';
import type { OperationReference } from '../src/state/control-plane-schema.js';
import { bindGoalControl, readGoalControl, type DecisionGateRecord, type GoalControlRecord } from '../src/state/goal-controls.js';
import { readLocalDispatchControlFacts } from '../src/orchestration/local-runtime.js';

vi.mock('../src/state/goal-controls.js', async () => ({
  ...await vi.importActual<typeof import('../src/state/goal-controls.js')>('../src/state/goal-controls.js'),
  readGoalControl: vi.fn(),
}));

const paths = resolvePaths(defaultConfig);
const now = '2026-09-06T12:00:00.000Z';
const operation: OperationReference = { operationId: 'operation', goalId: 'goal', allowedOperation: 'update_goal',
  actor: { actorKind: 'administrator', principalId: 'admin', bindingGeneration: 1 }, expectedGoalRevision: 1, ingressSeq: '2', submittedAt: now };
const base: GoalRecord = { schemaVersion: 1, kind: 'goal', goalId: 'goal', revision: 2, status: 'open',
  taskMemberships: [], dagEdges: [], approvals: [], legacyProvenance: [], administratorBindingGeneration: 1,
  coordinatorBinding: { coordinatorAgentId: 'coordinator', bindingGeneration: 1, changedBy: operation, changedAt: now }, createdAt: now, updatedAt: now };
function control(gates: DecisionGateRecord[] = []): GoalControlRecord {
  return { schemaVersion: 1, kind: 'goal_control', goalId: 'goal', version: 1, pause: { state: 'running', commandId: null },
    gates, runtimeAssignments: [], changedBy: operation };
}
function gate(gateId: string, taskId = 'task'): DecisionGateRecord {
  return { gateId, taskId, state: 'open', resolution: null, createdBy: operation, resolvedBy: null };
}
function read(state: GoalControlRecord | null, goal = base) {
  vi.mocked(readGoalControl).mockReturnValue(state);
  return readLocalDispatchControlFacts(paths, { ...goal, ...(state === null ? {} : { controlState: bindGoalControl(state) }) }, 'task');
}
beforeEach(() => { vi.mocked(readGoalControl).mockReset(); });

describe('canonical runtime control facts', () => {
  it('uses canonical absence only when the reader reports no bound control state', () => {
    expect(read(null)).toEqual({ declaredDecisionGateIds: [], decisionGates: [] });
    expect(readGoalControl).toHaveBeenCalledWith(paths, 'goal');
  });
  it('reads current gate state each time and binds an approved gate to its actual resolution operation', () => {
    const state = control([gate('gate')]);
    expect(read(state)).toEqual({ declaredDecisionGateIds: ['gate'], decisionGates: [{ gateId: 'gate', status: 'unresolved', resolutionId: null }] });
    const resolvedBy = { ...operation, operationId: 'resolution-operation', allowedOperation: 'resolve_gate' as const, expectedGoalRevision: 2, ingressSeq: '3' };
    const resolved = { ...state, version: 2, changedBy: resolvedBy,
      gates: [{ ...state.gates[0], state: 'resolved' as const, resolution: 'approved' as const, resolvedBy }] };
    expect(read(resolved, { ...base, revision: 3 })).toEqual({ declaredDecisionGateIds: ['gate'], decisionGates: [{ gateId: 'gate', status: 'resolved', resolutionId: 'resolution-operation' }] });
    expect(readGoalControl).toHaveBeenCalledTimes(2);
  });
  it('keeps open gates, excludes cancelled gates, and does not apply another task gate', () => {
    const state = control([gate('z'), gate('a'), { ...gate('cancelled'), state: 'cancelled', resolvedBy: operation },
      { ...gate('foreign', 'other-task'), state: 'resolved', resolution: 'rejected', resolvedBy: operation }]);
    expect(read(state).declaredDecisionGateIds).toEqual(['a', 'z']);
  });
  it.each(['pause_pending', 'paused'] as const)('blocks %s even while Goal status remains open', (state) => {
    const value = control(); value.pause = { state, commandId: 'pause-command' };
    expect(() => read(value)).toThrowError(expect.objectContaining({ code: 'pause_not_clear' }));
  });
  it('rejects a negative gate resolution instead of treating it as approval', () => {
    expect(() => read(control([{ ...gate('denied'), state: 'resolved', resolution: 'rejected', resolvedBy: operation }]))).toThrowError(
      expect.objectContaining({ code: 'decision_gate_rejected' }),
    );
  });
  it('preserves the Goal-level pause fence', () => {
    expect(() => read(null, { ...base, status: 'paused' })).toThrowError(expect.objectContaining({ code: 'goal_not_open' }));
  });
  it('propagates a corrupt canonical pointer instead of returning empty facts', () => {
    const failure = new Error('corrupt canonical control pointer');
    vi.mocked(readGoalControl).mockImplementation(() => { throw failure; });
    let observed: unknown;
    try { readLocalDispatchControlFacts(paths, base, 'task'); } catch (error) { observed = error; }
    expect(observed).toBe(failure);
  });
  it('rejects a missing or different bound snapshot rather than certifying partial facts', () => {
    const state = control([gate('gate')]);
    const goal = { ...base, controlState: bindGoalControl(state) };
    vi.mocked(readGoalControl).mockReturnValue(null);
    expect(() => readLocalDispatchControlFacts(paths, goal, 'task')).toThrowError(expect.objectContaining({ location: 'localRuntime.controlState' }));
    vi.mocked(readGoalControl).mockReturnValue({ ...state, version: 2 });
    expect(() => readLocalDispatchControlFacts(paths, goal, 'task')).toThrowError(expect.objectContaining({ location: 'localRuntime.controlState' }));
  });
});
