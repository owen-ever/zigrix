import { CanonicalSchemaError } from '../state/control-plane-schema.js';
import { readGoalRecord } from '../state/goals.js';
import type { ZigrixPaths } from '../state/paths.js';
import { readCanonicalTaskPlan } from '../state/task-plans.js';
import { taskIsolationRequired } from '../state/task-execution-policy.js';
import { listRepositoryRecords } from '../state/worktrees.js';

/** Canonical admission policy: new parallel Tasks isolate; existing task work never moves. */
export function readCanonicalTaskIsolationRequired(paths: ZigrixPaths, goalId: string, taskId: string): boolean {
  const plan = readCanonicalTaskPlan(paths, goalId, taskId);
  if (!plan || taskIsolationRequired(plan)) return true;
  const bindings = listRepositoryRecords(paths).flatMap(repository => repository.bindings.filter(binding => binding.goalId === goalId));
  const owned = bindings.filter(binding => binding.taskId === taskId);
  if (owned.length !== 0) {
    const checkout = owned[0]!.checkout !== undefined;
    if (owned.some(binding => (binding.checkout !== undefined) !== checkout)) {
      throw new CanonicalSchemaError('invalid_canonical', 'taskIsolation.repositories', 'an admitted Task cannot mix checkout and worktree modes');
    }
    return !checkout;
  }
  const goal = readGoalRecord(paths, goalId)!;
  const admittedTaskIds = new Set(bindings.map(binding => binding.taskId));
  const ancestors = (id: string, visited = new Set<string>()): Set<string> => {
    for (const edge of goal.dagEdges.filter(edge => edge.dependentTaskId === id)) {
      if (visited.has(edge.prerequisiteTaskId)) continue;
      visited.add(edge.prerequisiteTaskId);
      ancestors(edge.prerequisiteTaskId, visited);
    }
    return visited;
  };
  const prerequisites = ancestors(taskId);
  return goal.taskMemberships.some(member => member.taskId !== taskId
    && !['completed', 'cancelled'].includes(member.lifecycle)
    && (admittedTaskIds.has(member.taskId) || ['active', 'active_unmanaged'].includes(member.lifecycle))
    && !prerequisites.has(member.taskId) && !ancestors(member.taskId).has(taskId));
}
