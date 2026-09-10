import type { Command } from 'commander';
import fs from 'node:fs';

import { loadConfig } from '../config/load.js';
import { listGoalRecords } from '../state/goals.js';
import { resolvePaths } from '../state/paths.js';
import { readAuthorityMarker } from '../state/authority.js';
import { createLocalControlPlane } from './local-control-plane.js';

function revision(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('expected-revision must be a nonnegative safe integer');
  return parsed;
}

export function registerLocalControlCommands(program: Command): void {
  const goal = program.command('goal').description('Canonical Goal control plane')
    .option('--config <path>', 'explicit local configuration file');
  const paths = () => resolvePaths(loadConfig({ configPath: goal.opts<{ config?: string }>().config }).config);
  const control = () => {
    const loaded = loadConfig({ configPath: goal.opts<{ config?: string }>().config });
    return createLocalControlPlane({ paths: resolvePaths(loaded.config), agentConfiguration: loaded.config.agents });
  };
  const output = (value: unknown) => console.log(JSON.stringify(value, null, 2));

  goal.command('list').option('--json').action(() => {
    const resolved = paths();
    output(!fs.existsSync(resolved.goalsDir) && readAuthorityMarker(resolved).state === 'legacy' ? [] : listGoalRecords(resolved));
  });
  goal.command('create <goalId>').requiredOption('--coordinator <agentId>')
    .option('--operation-id <uuid>').option('--json')
    .action((goalId, options) => output(control().createGoal(goalId, options.coordinator, options.operationId)));
  goal.command('inspect <goalId>').option('--json')
    .action((goalId) => output(control().inspect(goalId)));
  goal.command('run <manifest>').option('--json')
    .action(async (manifestPath, options) => {
      try {
        const result = await control().runtime(JSON.parse(fs.readFileSync(manifestPath, 'utf8'))).run();
        output(result);
        if (result.attempt?.status !== 'success') process.exitCode = 1;
      } catch (error) {
        if (!options.json) throw error;
        const failure = error as { code?: unknown; location?: unknown; message?: unknown };
        output({ ok: false, error: { code: typeof failure.code === 'string' ? failure.code : 'runtime_execution_failed',
          message: error instanceof Error ? error.message : String(error),
          ...(typeof failure.location === 'string' ? { location: failure.location } : {}) } });
        process.exitCode = 1;
      }
    });
  goal.command('add-task <goalId> <taskId>').requiredOption('--units <jsonFile>')
    .option('--scale <scale>', 'simple|normal|risky|large', 'normal')
    .option('--isolation <choice>', 'auto|required (risk policy cannot be disabled)', 'auto')
    .requiredOption('--expected-revision <number>').option('--operation-id <uuid>').option('--json')
    .action((goalId, taskId, options) => output(control().addTask(goalId, taskId,
      JSON.parse(fs.readFileSync(options.units, 'utf8')), revision(options.expectedRevision), options.operationId,
      { scale: options.scale, isolation: options.isolation })));
  goal.command('verify <goalId> <taskId>').requiredOption('--expected-revision <number>').option('--json')
    .action((goalId, taskId, options) => {
      const result = control().verify(goalId, taskId, revision(options.expectedRevision));
      output(result);
      if (!result.eligible) process.exitCode = 1;
    });
  goal.command('propose <goalId> <taskId>').requiredOption('--expected-revision <number>')
    .option('--operation-id <uuid>').option('--json')
    .action((goalId, taskId, options) => output(control().propose(goalId, taskId, revision(options.expectedRevision), options.operationId)));
  goal.command('approve <goalId> <taskId>').requiredOption('--proposal <operationId>')
    .requiredOption('--expected-revision <number>').option('--operation-id <uuid>')
    .option('--yes', 'explicit Coordinator completion approval').option('--json')
    .action((goalId, taskId, options) => {
      if (!options.yes) throw new Error('explicit Coordinator approval requires --yes');
      output(control().approve(goalId, taskId, options.proposal, revision(options.expectedRevision), options.operationId));
    });
  for (const [name, remove] of [['add-edge', false], ['remove-edge', true]] as const) {
    goal.command(name + ' <goalId> <prerequisiteTaskId> <dependentTaskId>')
      .requiredOption('--expected-revision <number>').option('--operation-id <uuid>').option('--json')
      .action((goalId, prerequisiteTaskId, dependentTaskId, options) => output(control().edge(
        goalId, prerequisiteTaskId, dependentTaskId, revision(options.expectedRevision), remove, options.operationId,
      )));
  }
  goal.command('cleanup <worktreeId>').option('--operation-id <uuid>').option('--yes').option('--json')
    .action((worktreeId, options) => {
      if (!options.yes) throw new Error('worktree cleanup requires --yes');
      const result = control().cleanup(worktreeId, options.operationId);
      output(result);
      if (result.status === 'cleanup_blocked') process.exitCode = 1;
    });
}
