import { z } from 'zod';
import { STANDARD_SCALES } from '../config/schema.js';
import type { ExecutionUnit } from './tasks.js';

export const taskExecutionPolicySchema = z.object({
  scale: z.enum(STANDARD_SCALES),
  isolation: z.enum(['auto', 'required']).default('auto'),
}).strict();
export type TaskExecutionPolicy = z.output<typeof taskExecutionPolicySchema>;

/** Missing policy is the legacy isolated contract, never implicit small-task consent. */
export function taskIsolationRequired(plan: { executionPolicy?: TaskExecutionPolicy; executionUnits?: readonly ExecutionUnit[] }): boolean {
  if (!plan.executionPolicy || plan.executionPolicy.scale !== 'simple' || plan.executionPolicy.isolation === 'required') return true;
  const units = plan.executionUnits ?? [];
  if (units.some(unit => unit.parallel)) return true;
  const ancestors = (id: string, visited = new Set<string>()): Set<string> => {
    for (const dependency of units.find(unit => unit.id === id)?.dependsOn ?? []) {
      if (visited.has(dependency)) continue;
      visited.add(dependency);
      ancestors(dependency, visited);
    }
    return visited;
  };
  return units.some((unit, index) => units.slice(index + 1).some(other =>
    !ancestors(unit.id).has(other.id) && !ancestors(other.id).has(unit.id)));
}
