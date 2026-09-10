import fs from 'node:fs';

import type { GoalRecord } from '../../src/state/goals.js';
import { resolveGoalPath, type ZigrixPaths } from '../../src/state/paths.js';

/**
 * Test-only escape hatch for fixtures that deliberately model legacy, corrupt,
 * or divergent canonical Goal bytes which production mutation APIs cannot create.
 */
export function writeDeliberateGoalFixtureBytes(paths: ZigrixPaths, goal: GoalRecord): string {
  const filePath = resolveGoalPath(paths, goal.goalId);
  fs.writeFileSync(filePath, `${JSON.stringify(goal, null, 2)}\n`, 'utf8');
  return filePath;
}

export function writeDeliberateGoalFixtureRawBytes(
  paths: ZigrixPaths,
  goalId: string,
  content: string,
): string {
  const filePath = resolveGoalPath(paths, goalId);
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}
