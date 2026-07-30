#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

import { Command } from 'commander';

import {
  addAgent,
  excludeAgent,
  includeAgent,
  listAgents,
  removeAgent,
  setAgentEnabled,
  setAgentRole,
} from './agents/registry.js';
import { runConfigure } from './configure.js';
import {
  diffValues,
  getValueAtPath,
  parseConfigInput,
  resetValueAtPath,
  setValueAtPath,
} from './config/mutate.js';
import { defaultConfig, resolveAbsolutePath } from './config/defaults.js';
import {
  createPreMajorConfigBackup,
  getConfigValue,
  LegacyConfigRequiresReonboardError,
  loadConfig,
  writeConfigFile,
  writeDefaultConfig,
} from './config/load.js';
import type { ZigrixConfig } from './config/schema.js';
import { zigrixConfigJsonSchema } from './config/schema.js';
import { gatherDoctor, gatherDoctorFailure, renderDoctorText } from './doctor.js';
import { importOrchestrationState } from './migrate/import-orchestration.js';
import { runOnboard } from './onboard.js';
import { dispatchTask, resolveConfiguredProjectDir } from './orchestration/dispatch.js';
import { collectEvidence, mergeEvidence } from './orchestration/evidence.js';
import { runPipeline } from './orchestration/pipeline.js';
import { finalizeTask } from './orchestration/finalize.js';
import { renderReport } from './orchestration/report.js';
import { listRules, renderTemplate, validateRules, type TemplateKind } from './rules/templates.js';
import { runWorkflow, summarizeRun } from './runner/run.js';
import { loadRunRecord } from './runner/store.js';
import { readRoomEvents } from './state/room-events.js';
import { attachSupervisorIfRunning, readRoomSummary, startOrAttachSupervisor } from './runtime/supervisor.js';
import { runScenarioC } from './runtime/scenario.js';
import { ensureBaseState, resolvePaths } from './state/paths.js';
import {
  applyStalePolicy,
  bindInitialOrchestrator,
  createTask,
  executeTaskCommand,
  findStaleTasks,
  listOperationalRequests,
  listTaskEvents,
  listTasks,
  loadTask,
  nextTaskId,
  rebuildIndex,
  recordTaskProgress,
  requestTaskBlock,
  resolveBlockRequest,
  resolveOrchestratorPrincipal,
  resolveTaskPaths,
  resolveWorkerPrincipal,
  type ZigrixTask,
} from './state/tasks.js';
import type { CommitResult, TaskMetadataV2, TaskReviewPolicy } from './state/task-model.js';
import { verifyState } from './state/verify.js';
import { runDashboard, DASHBOARD_DEFAULT_PORT } from './dashboard.js';


function printValue(value: unknown, json = false): void {
  if (isRecord(value) && value.ok === false) {
    const error = isRecord(value.error) ? value.error : {};
    process.exitCode = taskErrorExitCode(
      typeof error.code === 'string' ? error.code : 'cli_execution_failed',
      typeof value.outcome === 'string' ? value.outcome : undefined,
    );
  }
  if (json || typeof value !== 'string') {
    console.log(JSON.stringify(value, null, 2));
    return;
  }
  console.log(value);
}

function requireConfigPath(configPath: string): string {
  return configPath;
}

function persistAndPrintMutation(params: {
  configPath: string;
  baseDir: string;
  nextConfig: ZigrixConfig;
  json?: boolean;
  action: string;
  agentId: string;
}): void {
  const targetPath = requireConfigPath(params.configPath);
  writeConfigFile(targetPath, params.nextConfig);
  printValue(
    { ok: true, action: params.action, agentId: params.agentId, configPath: targetPath },
    params.json,
  );
}

function persistConfigMutation(params: {
  configPath: string;
  baseDir: string;
  nextConfig: ZigrixConfig;
  json?: boolean;
  action: string;
  path?: string;
}): void {
  const targetPath = requireConfigPath(params.configPath);
  writeConfigFile(targetPath, params.nextConfig);
  printValue(
    { ok: true, action: params.action, path: params.path ?? null, configPath: targetPath },
    params.json,
  );
}

function requireYes(yes?: boolean, action = 'perform this action'): void {
  if (!yes) {
    throw new Error(`refusing to ${action} without --yes`);
  }
}

function loadRuntime() {
  const loaded = loadConfig();
  return { ...loaded, paths: resolvePaths(loaded.config) };
}
type CliOptions = Record<string, unknown>;

class CliInputError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CliInputError';
  }
}

function parseIntegerOption(value: unknown, name: string, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new CliInputError('invalid_argument', `${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return parsed;
}

function parseScenarioProviders(value: unknown): readonly ['codex' | 'claude', 'codex' | 'claude'] {
  const parts = String(value ?? '').split(',').map((part) => part.trim());
  if (parts.length !== 2 || parts.some((part) => part !== 'codex' && part !== 'claude')) {
    throw new CliInputError('invalid_argument', '--providers must be two comma-separated values from codex|claude');
  }
  return [parts[0] as 'codex' | 'claude', parts[1] as 'codex' | 'claude'];
}

function parseJsonOption(value: unknown, name: string): unknown {
  if (typeof value !== 'string') throw new CliInputError('invalid_argument', `${name} is required`);
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new CliInputError('invalid_argument', `${name} must be valid JSON`);
  }
}

function taskErrorExitCode(code: string, outcome?: string): number {
  if (code === 'task_not_found' || code === 'unit_not_found' || code === 'request_not_found') return 4;
  if (code === 'legacy_config_requires_reonboard') return 2;
  if (
    outcome === 'recoverable_in_doubt'
    || outcome === 'in_doubt_conflict'
    || outcome === 'failed'
    || code === 'commit_recovery_required'
    || code === 'pending_commit_conflict'
    || code === 'in_doubt_conflict'
    || code === 'audit_corrupt'
    || code === 'evidence_conflict'
    || code === 'cli_execution_failed'
    || code === 'provider_auth'
    || code === 'delivery_unknown'
    || code === 'runtime_failed'
    || code === 'native_runtime_failed'
  ) return 5;
  return 3;
}

function taskExitCode(result: CommitResult): number {
  return result.ok ? 0 : taskErrorExitCode(result.error.code, result.outcome);
}

function writeTaskJson(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function writeHighLevelResult(payload: Record<string, unknown>): void {
  if (payload.ok === false) {
    const error = isRecord(payload.error) ? payload.error : {};
    const code = typeof error.code === 'string' ? error.code : 'cli_execution_failed';
    const outcome = typeof payload.outcome === 'string' ? payload.outcome : undefined;
    process.exitCode = taskErrorExitCode(code, outcome);
  }
  writeTaskJson(payload);
}

function sanitizeTerminalText(value: string): string {
  return [...value]
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      return character === '\n' || character === '\t' || code >= 0x20 && code !== 0x7f;
    })
    .join('');
}
function sanitizeTerminalField(value: unknown): string {
  return [...String(value ?? '-')]
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f;
    })
    .join('');
}


function eligibleConfiguredAgentIds(config: ZigrixConfig): string[] {
  const participants = new Set(config.agents.orchestration.participants);
  const excluded = new Set(config.agents.orchestration.excluded);
  const participantMode = participants.size > 0;
  return Object.entries(config.agents.registry)
    .filter(([agentId, agent]) =>
      agent.enabled &&
      !excluded.has(agentId) &&
      (!participantMode || participants.has(agentId)))
    .map(([agentId]) => agentId)
    .sort();
}

function configuredOrchestratorEligibility(config: ZigrixConfig): string[] {
  const orchestratorId = config.agents.orchestration.orchestratorId;
  const orchestrator = config.agents.registry[orchestratorId];
  return orchestrator?.role === 'orchestrator' &&
    eligibleConfiguredAgentIds(config).includes(orchestratorId)
    ? [orchestratorId]
    : [];
}

function deriveTaskReviewPolicy(
  config: ZigrixConfig,
  requiredAgents: readonly string[],
): TaskReviewPolicy {
  const required = new Set(requiredAgents);
  const excluded = new Set(config.agents.orchestration.excluded);
  const trustedByRole = (role: 'qa' | 'security') => Object.entries(config.agents.registry)
    .filter(([agentId, agent]) =>
      required.has(agentId) &&
      agent.enabled &&
      !excluded.has(agentId) &&
      agent.role === role)
    .map(([agentId]) => agentId)
    .sort();
  const qaAgentId = trustedByRole('qa')[0] ?? null;
  const securityAgentIds = trustedByRole('security');
  return {
    qa: { required: qaAgentId !== null, agentId: qaAgentId },
    security: { required: securityAgentIds.length > 0, agentIds: securityAgentIds },
  };
}

function runTypedTaskAction(action: () => CommitResult, taskId?: string): void {
  try {
    const result = action();
    process.exitCode = taskExitCode(result);
    writeTaskJson(result.ok && taskId ? { ...result, ...resolveTaskPaths(loadRuntime().paths, taskId) } : result);
  } catch (error) {
    const code = error instanceof CliInputError
      ? error.code
      : typeof error === 'object' && error && 'code' in error && typeof error.code === 'string'
        ? error.code
        : 'cli_execution_failed';
    const payload = {
      ok: false,
      outcome: code === 'cli_execution_failed' ? 'failed' : 'rejected',
      snapshotUnchanged: true,
      error: { code, message: error instanceof Error ? error.message : String(error) },
    };
    process.exitCode = taskErrorExitCode(code);
    writeTaskJson(payload);
  }
}

function addOrchestratorPrincipalOptions(command: Command): Command {
  return command
    .requiredOption('--orchestrator-agent-id <agentId>')
    .requiredOption('--orchestrator-session-key <sessionKey>')
    .requiredOption('--orchestrator-session-id <sessionId>')
    .requiredOption('--orchestrator-binding-epoch <epoch>');
}
function isTaskMetadataV2(snapshot: ZigrixTask): snapshot is ZigrixTask & TaskMetadataV2 {
  return snapshot.schemaVersion === 2
    && Number.isSafeInteger(snapshot.revision)
    && (snapshot.revision ?? -1) >= 0
    && Array.isArray(snapshot.units)
    && Array.isArray(snapshot.requests);
}

function loadCliTaskSnapshot(taskId: string): ZigrixTask & TaskMetadataV2 {
  const snapshot = loadTask(loadRuntime().paths, taskId);
  if (!snapshot) throw new CliInputError('task_not_found', `Task ${taskId} not found`);
  if (!isTaskMetadataV2(snapshot)) {
    throw new CliInputError(
      'legacy_repair_invalid',
      `Task ${taskId} requires legacy repair before principal resolution`,
    );
  }
  return snapshot;
}

function resolveCliOrchestrator(taskId: string, options: CliOptions) {
  const snapshot = loadCliTaskSnapshot(taskId);
  return resolveOrchestratorPrincipal(snapshot, {
    agentId: String(options.orchestratorAgentId),
    sessionKey: String(options.orchestratorSessionKey),
    sessionId: String(options.orchestratorSessionId),
    bindingEpoch: parseIntegerOption(options.orchestratorBindingEpoch, '--orchestrator-binding-epoch', 1),
  });
}

function resolveCliWorker(taskId: string, options: CliOptions) {
  const snapshot = loadCliTaskSnapshot(taskId);
  return resolveWorkerPrincipal(snapshot, {
    agentId: String(options.agentId),
    sessionKey: String(options.sessionKey),
    sessionId: String(options.sessionId),
    runId: String(options.runId),
    unitId: String(options.unitId),
    assignmentEpoch: parseIntegerOption(options.assignmentEpoch, '--assignment-epoch', 1),
  });
}


function parseVerificationMap(raw: string): { dod: string; test: string } {
  const [dod, test] = raw.split(/=(.*)/s, 2);
  const left = dod?.trim() ?? '';
  const right = test?.trim() ?? '';
  if (!left || !right) {
    throw new Error(`invalid verification map format: ${raw} (expected dod=test)`);
  }
  return { dod: left, test: right };
}

function runImportOrchestrationCommand(fromDir: string, yes?: boolean): Record<string, unknown> {
  requireYes(yes, 'import legacy orchestration state');
  const loaded = loadRuntime();
  return importOrchestrationState(loaded.paths, { fromDir });
}

function listRuntimePathValues(
  loaded: ReturnType<typeof loadRuntime>,
): Record<string, string | null> {
  return {
    configPath: loaded.configPath,
    'paths.baseDir': loaded.paths.baseDir,
    'paths.tasksDir': loaded.paths.tasksDir,
    'paths.evidenceDir': loaded.paths.evidenceDir,
    'paths.promptsDir': loaded.paths.promptsDir,
    'paths.eventsFile': loaded.paths.eventsFile,
    'paths.indexFile': loaded.paths.indexFile,
    'paths.runsDir': loaded.paths.runsDir,
    'paths.rulesDir': loaded.paths.rulesDir,
    'workspace.projectsBaseDir': loaded.config.workspace.projectsBaseDir,
  };
}

function resolveRuntimePathValue(
  loaded: ReturnType<typeof loadRuntime>,
  requestedKey: string,
): {
  requestedKey: string;
  canonicalKey: string;
  value: string | null;
} {
  const normalized = requestedKey.trim();
  const aliases: Record<string, string> = {
    configPath: 'configPath',
    baseDir: 'paths.baseDir',
    tasksDir: 'paths.tasksDir',
    evidenceDir: 'paths.evidenceDir',
    promptsDir: 'paths.promptsDir',
    eventsFile: 'paths.eventsFile',
    indexFile: 'paths.indexFile',
    runsDir: 'paths.runsDir',
    rulesDir: 'paths.rulesDir',
    projectsBaseDir: 'workspace.projectsBaseDir',
    workspaceBaseDir: 'workspace.projectsBaseDir',
    'paths.baseDir': 'paths.baseDir',
    'paths.tasksDir': 'paths.tasksDir',
    'paths.evidenceDir': 'paths.evidenceDir',
    'paths.promptsDir': 'paths.promptsDir',
    'paths.eventsFile': 'paths.eventsFile',
    'paths.indexFile': 'paths.indexFile',
    'paths.runsDir': 'paths.runsDir',
    'paths.rulesDir': 'paths.rulesDir',
    'workspace.projectsBaseDir': 'workspace.projectsBaseDir',
  };
  const canonicalKey = aliases[normalized];
  if (!canonicalKey) {
    throw new Error(`unknown path key: ${requestedKey}`);
  }
  const values = listRuntimePathValues(loaded);
  return {
    requestedKey,
    canonicalKey,
    value: values[canonicalKey] ?? null,
  };
}

const { version: pkgVersion } = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf-8'),
) as { version: string };

const program = new Command();
program.exitOverride();
program.configureOutput({
  writeErr: (message) => {
    if (!process.argv.includes('--json')) process.stderr.write(message);
  },
});
program
  .name('zigrix')
  .description('Zigrix — multi-project parallel task orchestration CLI')
  .version(pkgVersion);

const config = program.command('config').description('Inspect Zigrix config');
const pathCmd = program.command('path').description('Resolve runtime paths from Zigrix config');
const agent = program
  .command('agent')
  .description('Manage Zigrix agent registry and orchestration membership');
const rule = program.command('rule').description('Inspect and validate rule assets');
const template = program.command('template').description('Inspect and modify prompt templates');
const reset = program
  .command('reset')
  .description('Restore default config sections or clean runtime state');
const state = program.command('state').description('Inspect and verify runtime state');
const migrate = program.command('migrate').description('Import legacy runtime state into Zigrix');
const task = program.command('task').description('Task operations');
const worker = program.command('worker').description('Worker lifecycle operations');
const evidence = program
  .command('evidence')
  .description('Evidence collection and merge operations');
const report = program.command('report').description('User-facing reporting helpers');
const pipeline = program.command('pipeline').description('High-level orchestration helpers');
const runtime = program.command('runtime').description('Native gateway runtime operations');

// ─── onboard ────────────────────────────────────────────────────────────────

program
  .command('onboard')
  .description(
    'Set up Zigrix for first use (creates config.paths.baseDir state, seeds rules, registers agents, and captures workspace defaults)',
  )
  .option('--yes', 'non-interactive confirmation')
  .option('--json', 'JSON output')
  .option(
    '--project-dir <path>',
    'optional directory to import rule templates from (`rules/defaults` or `rules`); otherwise bundled defaults are used',
  )
  .option('--projects-base-dir <path>', 'workspace base directory to persist in zigrix.config.json')
  .option('--orchestrator-id <agentId>', 'set orchestration orchestrator agent id')
  .action(async (options) => {
    const run = () => runOnboard({
      yes: Boolean(options.yes),
      projectDir: options.projectDir,
      projectsBaseDir: options.projectsBaseDir,
      orchestratorId: options.orchestratorId,
      silent: Boolean(options.json),
    });
    let result: Awaited<ReturnType<typeof runOnboard>>;
    try {
      result = await run();
    } catch (error) {
      if (!(error instanceof LegacyConfigRequiresReonboardError)) throw error;
      createPreMajorConfigBackup();
      writeDefaultConfig(true);
      result = await run();
    }
    printValue(result, options.json ?? true);
    if (result.ok === false) process.exitCode = 5;
  });

// ─── configure ──────────────────────────────────────────────────────────────

program
  .command('configure')
  .description('Reconfigure native rules, PATH, or workspace settings')
  .option(
    '--section <section>',
    'reconfigure specific section (rules|workspace|path), repeatable',
    (value: string, prev: string[] = []) => [...prev, value],
    [],
  )
  .option('--projects-base-dir <path>', 'set projects base directory')
  .option(
    '--project-dir <path>',
    'optional directory to import rule templates from (`rules/defaults` or `rules`); otherwise bundled defaults are used',
  )
  .option('--orchestrator-id <agentId>', 'set orchestration orchestrator agent id')
  .option('--yes', 'non-interactive confirmation')
  .option('--json', 'JSON output')
  .action(async (options) => {
    const result = await runConfigure({
      sections: options.section.length > 0 ? options.section : undefined,
      yes: Boolean(options.yes),
      projectDir: options.projectDir,
      projectsBaseDir: options.projectsBaseDir,
      orchestratorId: options.orchestratorId,
      silent: Boolean(options.json),
    });
    printValue(result, options.json ?? true);
    if (result.ok === false) process.exitCode = 5;
  });

// ─── init (deprecated) ─────────────────────────────────────────────────────

program
  .command('init')
  .description('[DEPRECATED] Use "zigrix onboard" instead')
  .option('--yes', 'non-interactive confirmation')
  .option('--json', 'JSON output')
  .action((options) => {
    console.error('⚠️  "zigrix init" is deprecated. Use "zigrix onboard" instead.');
    const configPath = writeDefaultConfig(Boolean(options.yes));
    const loaded = loadRuntime();
    ensureBaseState(loaded.paths);
    rebuildIndex(loaded.paths);
    printValue(
      { ok: true, path: configPath, deprecated: true, useInstead: 'zigrix onboard' },
      options.json,
    );
  });

// ─── doctor ─────────────────────────────────────────────────────────────────

program
  .command('doctor')
  .description('Inspect environment, config, and runtime readiness')
  .option('--json')
  .action(async (options) => {
    let payload: Record<string, unknown>;
    try {
      const loaded = loadRuntime();
      payload = await gatherDoctor(loaded, loaded.paths);
    } catch (error) {
      payload = gatherDoctorFailure(error);
    }

    if (options.json) {
      printValue(payload, true);
      return;
    }
    console.log(renderDoctorText(payload));
  });

// ─── path ───────────────────────────────────────────────────────────────────

pathCmd
  .command('get <key>')
  .description(
    'Resolve one runtime path by key or alias (for example: tasksDir, paths.tasksDir, workspace.projectsBaseDir)',
  )
  .option('--json', 'JSON output')
  .action((key, options) => {
    const loaded = loadRuntime();
    const resolved = resolveRuntimePathValue(loaded, key);
    if (options.json) {
      printValue({ ok: true, ...resolved }, true);
      return;
    }
    printValue(resolved.value, false);
  });

pathCmd
  .command('list')
  .description('List resolved runtime paths')
  .option('--json', 'JSON output')
  .action((options) => {
    const loaded = loadRuntime();
    const values = listRuntimePathValues(loaded);
    if (options.json) {
      printValue({ ok: true, values }, true);
      return;
    }
    for (const [key, value] of Object.entries(values)) {
      console.log(`${key}=${value ?? ''}`);
    }
  });

// ─── config ─────────────────────────────────────────────────────────────────

config
  .command('validate')
  .option('--json', 'JSON output')
  .action((options) => {
    const loaded = loadConfig();
    printValue({ ok: true, configPath: loaded.configPath, baseDir: loaded.baseDir }, options.json);
  });

config
  .command('get [path]')
  .option('--json', 'JSON output')
  .action((dottedPath, options) => {
    const loaded = loadConfig();
    printValue(getConfigValue(loaded.config, dottedPath) ?? null, true);
  });

config
  .command('schema [path]')
  .option('--json', 'JSON output')
  .action((dottedPath, options) => {
    const value = dottedPath
      ? dottedPath.split('.').reduce((acc: unknown, key: string) => {
          if (acc && typeof acc === 'object' && key in (acc as Record<string, unknown>)) {
            return (acc as Record<string, unknown>)[key];
          }
          return null;
        }, zigrixConfigJsonSchema as unknown)
      : zigrixConfigJsonSchema;
    printValue(value, options.json ?? true);
  });

config
  .command('set <path>')
  .requiredOption('--value <jsonOrString>')
  .option('--json', 'JSON output')
  .action((dottedPath, options) => {
    const loaded = loadConfig();
    const nextConfig = setValueAtPath(
      loaded.config as unknown as Record<string, unknown>,
      dottedPath,
      parseConfigInput(options.value),
    ) as unknown as ZigrixConfig;
    persistConfigMutation({
      configPath: loaded.configPath,
      baseDir: loaded.baseDir,
      nextConfig,
      json: options.json,
      action: 'config.set',
      path: dottedPath,
    });
  });

config
  .command('diff <path>')
  .option('--json', 'JSON output')
  .action((dottedPath, options) => {
    const loaded = loadConfig();
    printValue(
      diffValues(
        getValueAtPath(loaded.config, dottedPath),
        getValueAtPath(defaultConfig, dottedPath),
      ),
      true,
    );
  });

config
  .command('reset')
  .option('--path <path>', 'dotted config path to restore from defaults', 'all')
  .option('--yes', 'confirm destructive reset')
  .option('--json', 'JSON output')
  .action((options) => {
    requireYes(options.yes, 'reset config');
    const loaded = loadConfig();
    const nextConfig = resetValueAtPath(loaded.config, options.path);
    persistConfigMutation({
      configPath: loaded.configPath,
      baseDir: loaded.baseDir,
      nextConfig,
      json: options.json,
      action: 'config.reset',
      path: options.path,
    });
  });

// ─── agent ──────────────────────────────────────────────────────────────────

agent
  .command('list')
  .option('--json')
  .action((options) => printValue(listAgents(loadConfig().config), true));

agent
  .command('add')
  .requiredOption('--id <agentId>')
  .requiredOption('--role <role>')
  .requiredOption('--runtime <runtime>')
  .option('--label <label>')
  .option('--include')
  .option('--disabled')
  .option('--json')
  .action((options) => {
    const loaded = loadConfig();
    const result = addAgent(loaded.config, {
      id: options.id,
      role: options.role,
      runtime: options.runtime,
      label: options.label,
      enabled: !options.disabled,
      include: Boolean(options.include),
    });
    persistAndPrintMutation({
      configPath: loaded.configPath,
      baseDir: loaded.baseDir,
      nextConfig: result.config,
      json: options.json,
      action: 'agent.add',
      agentId: result.agentId,
    });
  });

agent
  .command('remove <agentId>')
  .option('--json')
  .action((agentId, options) => {
    const loaded = loadConfig();
    const result = removeAgent(loaded.config, agentId);
    persistAndPrintMutation({
      configPath: loaded.configPath,
      baseDir: loaded.baseDir,
      nextConfig: result.config,
      json: options.json,
      action: 'agent.remove',
      agentId: result.agentId,
    });
  });

agent
  .command('include <agentId>')
  .option('--json')
  .action((agentId, options) => {
    const loaded = loadConfig();
    const result = includeAgent(loaded.config, agentId);
    persistAndPrintMutation({
      configPath: loaded.configPath,
      baseDir: loaded.baseDir,
      nextConfig: result.config,
      json: options.json,
      action: 'agent.include',
      agentId: result.agentId,
    });
  });

agent
  .command('exclude <agentId>')
  .option('--json')
  .action((agentId, options) => {
    const loaded = loadConfig();
    const result = excludeAgent(loaded.config, agentId);
    persistAndPrintMutation({
      configPath: loaded.configPath,
      baseDir: loaded.baseDir,
      nextConfig: result.config,
      json: options.json,
      action: 'agent.exclude',
      agentId: result.agentId,
    });
  });

agent
  .command('enable <agentId>')
  .option('--json')
  .action((agentId, options) => {
    const loaded = loadConfig();
    const result = setAgentEnabled(loaded.config, agentId, true);
    persistAndPrintMutation({
      configPath: loaded.configPath,
      baseDir: loaded.baseDir,
      nextConfig: result.config,
      json: options.json,
      action: 'agent.enable',
      agentId: result.agentId,
    });
  });

agent
  .command('disable <agentId>')
  .option('--json')
  .action((agentId, options) => {
    const loaded = loadConfig();
    const result = setAgentEnabled(loaded.config, agentId, false);
    persistAndPrintMutation({
      configPath: loaded.configPath,
      baseDir: loaded.baseDir,
      nextConfig: result.config,
      json: options.json,
      action: 'agent.disable',
      agentId: result.agentId,
    });
  });

agent
  .command('set-role <agentId>')
  .requiredOption('--role <role>')
  .option('--json')
  .action((agentId, options) => {
    const loaded = loadConfig();
    const result = setAgentRole(loaded.config, agentId, options.role);
    persistAndPrintMutation({
      configPath: loaded.configPath,
      baseDir: loaded.baseDir,
      nextConfig: result.config,
      json: options.json,
      action: 'agent.set-role',
      agentId: result.agentId,
    });
  });

// ─── rule ───────────────────────────────────────────────────────────────────

rule
  .command('list')
  .option('--json')
  .action((options) => printValue(listRules(loadConfig().config), true));

rule
  .command('get <path>')
  .option('--json')
  .action((dottedPath, options) =>
    printValue(getConfigValue(loadConfig().config, dottedPath) ?? null, true),
  );

rule
  .command('validate')
  .option('--json')
  .action((options) => printValue(validateRules(loadConfig().config), true));

rule
  .command('render <templateKind>')
  .requiredOption('--context <json>')
  .option('--json')
  .action((templateKind: string, options) => {
    const loaded = loadConfig();
    const tpl = getConfigValue(loaded.config, `templates.${templateKind}`) as
      | { body?: string }
      | undefined;
    if (!tpl?.body) throw new Error(`template not found: ${templateKind}`);
    const rendered = renderTemplate(
      templateKind as TemplateKind,
      tpl.body,
      JSON.parse(options.context) as Record<string, unknown>,
    );
    printValue({ ok: true, templateKind, rendered }, true);
  });

rule
  .command('set <path>')
  .requiredOption('--value <jsonOrString>')
  .option('--json')
  .action((dottedPath, options) => {
    if (!dottedPath.startsWith('rules.')) throw new Error('rule path must start with rules.');
    const loaded = loadConfig();
    const nextConfig = setValueAtPath(
      loaded.config as unknown as Record<string, unknown>,
      dottedPath,
      parseConfigInput(options.value),
    ) as unknown as ZigrixConfig;
    persistConfigMutation({
      configPath: loaded.configPath,
      baseDir: loaded.baseDir,
      nextConfig,
      json: options.json,
      action: 'rule.set',
      path: dottedPath,
    });
  });

rule
  .command('diff <path>')
  .option('--json')
  .action((dottedPath, options) => {
    if (!dottedPath.startsWith('rules.')) throw new Error('rule path must start with rules.');
    const loaded = loadConfig();
    printValue(
      diffValues(
        getValueAtPath(loaded.config, dottedPath),
        getValueAtPath(defaultConfig, dottedPath),
      ),
      true,
    );
  });

rule
  .command('reset')
  .requiredOption('--path <path>')
  .option('--yes')
  .option('--json')
  .action((options) => {
    if (!options.path.startsWith('rules.')) throw new Error('rule path must start with rules.');
    requireYes(options.yes, 'reset rule config');
    const loaded = loadConfig();
    const nextConfig = resetValueAtPath(loaded.config, options.path);
    persistConfigMutation({
      configPath: loaded.configPath,
      baseDir: loaded.baseDir,
      nextConfig,
      json: options.json,
      action: 'rule.reset',
      path: options.path,
    });
  });

// ─── template ───────────────────────────────────────────────────────────────

template
  .command('list')
  .option('--json')
  .action((options) => {
    const loaded = loadConfig();
    printValue(
      Object.keys(loaded.config.templates).map((name) => ({ name, path: `templates.${name}` })),
      true,
    );
  });

template
  .command('get <name>')
  .option('--json')
  .action((name, options) => {
    const loaded = loadConfig();
    printValue(getValueAtPath(loaded.config, `templates.${name}`) ?? null, true);
  });

template
  .command('set <name>')
  .requiredOption('--body <body>')
  .option('--format <format>', 'markdown|text')
  .option('--version <version>')
  .option('--placeholders <jsonArray>')
  .option('--json')
  .action((name, options) => {
    const loaded = loadConfig();
    const current = getValueAtPath(loaded.config, `templates.${name}`) as
      | Record<string, unknown>
      | undefined;
    if (!current) throw new Error(`template not found: ${name}`);
    const nextTemplate = {
      ...current,
      body: options.body,
      ...(options.format ? { format: options.format } : {}),
      ...(options.version ? { version: Number(options.version) } : {}),
      ...(options.placeholders ? { placeholders: parseConfigInput(options.placeholders) } : {}),
    };
    const nextConfig = setValueAtPath(
      loaded.config as unknown as Record<string, unknown>,
      `templates.${name}`,
      nextTemplate,
    ) as unknown as ZigrixConfig;
    persistConfigMutation({
      configPath: loaded.configPath,
      baseDir: loaded.baseDir,
      nextConfig,
      json: options.json,
      action: 'template.set',
      path: `templates.${name}`,
    });
  });

template
  .command('diff <name>')
  .option('--json')
  .action((name, options) => {
    const loaded = loadConfig();
    printValue(
      diffValues(
        getValueAtPath(loaded.config, `templates.${name}`),
        getValueAtPath(defaultConfig, `templates.${name}`),
      ),
      true,
    );
  });

template
  .command('reset <name>')
  .option('--yes')
  .option('--json')
  .action((name, options) => {
    requireYes(options.yes, 'reset template config');
    const loaded = loadConfig();
    const nextConfig = resetValueAtPath(loaded.config, `templates.${name}`);
    persistConfigMutation({
      configPath: loaded.configPath,
      baseDir: loaded.baseDir,
      nextConfig,
      json: options.json,
      action: 'template.reset',
      path: `templates.${name}`,
    });
  });

template
  .command('render <name>')
  .requiredOption('--context <json>')
  .option('--json')
  .action((name, options) => {
    const loaded = loadConfig();
    const item = getValueAtPath(loaded.config, `templates.${name}`) as
      | { body?: string }
      | undefined;
    if (!item?.body) throw new Error(`template not found: ${name}`);
    printValue(
      {
        ok: true,
        name,
        rendered: renderTemplate(
          name as TemplateKind,
          item.body,
          JSON.parse(options.context) as Record<string, unknown>,
        ),
      },
      true,
    );
  });

// ─── reset ──────────────────────────────────────────────────────────────────

reset
  .command('config')
  .option('--path <path>', 'dotted config path to restore from defaults', 'all')
  .option('--yes')
  .option('--json')
  .action((options) => {
    requireYes(options.yes, 'reset config');
    const loaded = loadConfig();
    const nextConfig = resetValueAtPath(loaded.config, options.path);
    persistConfigMutation({
      configPath: loaded.configPath,
      baseDir: loaded.baseDir,
      nextConfig,
      json: options.json,
      action: 'reset.config',
      path: options.path,
    });
  });

reset
  .command('state')
  .option('--yes')
  .option('--json')
  .action((options) => {
    requireYes(options.yes, 'reset runtime state');
    const loaded = loadRuntime();
    // Remove task data but preserve config and rules
    for (const dir of [
      loaded.paths.tasksDir,
      loaded.paths.evidenceDir,
      loaded.paths.promptsDir,
      loaded.paths.runsDir,
    ]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    fs.rmSync(loaded.paths.eventsFile, { force: true });
    fs.rmSync(loaded.paths.indexFile, { force: true });
    ensureBaseState(loaded.paths);
    const index = rebuildIndex(loaded.paths);
    printValue({ ok: true, action: 'reset.state', baseDir: loaded.paths.baseDir, index }, true);
  });

// ─── state ──────────────────────────────────────────────────────────────────

state
  .command('check')
  .option('--json')
  .action(() => {
    const loaded = loadRuntime();
    const report = verifyState(loaded.paths);
    process.exitCode = report.ok === true ? 0 : 5;
    writeTaskJson(report);
  });

state
  .command('import')
  .description('Import legacy orchestration runtime state from a backup directory')
  .requiredOption('--from <legacyDir>')
  .option('--yes')
  .option('--json')
  .action((options) => {
    printValue(runImportOrchestrationCommand(options.from, options.yes), true);
  });

migrate
  .command('import-orchestration')
  .description('Import legacy orchestration runtime state from a backup directory')
  .requiredOption('--from <legacyDir>')
  .option('--yes')
  .option('--json')
  .action((options) => {
    printValue(runImportOrchestrationCommand(options.from, options.yes), true);
  });

program
  .command('index-rebuild')
  .option('--json')
  .action((options) => {
    const loaded = loadRuntime();
    printValue(rebuildIndex(loaded.paths), true);
  });

// ─── task ───────────────────────────────────────────────────────────────────

task
  .command('dispatch')
  .description('Create a task with full orchestration metadata and boot prompt')
  .requiredOption('--title <title>')
  .requiredOption('--description <description>')
  .requiredOption('--scale <scale>', 'simple|normal|risky|large')
  .option('--project-dir <path>', 'target project directory')
  .option('--requested-by <name>', 'who requested this task')
  .option('--constraints <constraints>', 'task constraints')
  .option('--json')
  .action((options) => {
    const loaded = loadRuntime();
    const result = dispatchTask(loaded.paths, loaded.config, {
      title: options.title,
      description: options.description,
      scale: options.scale,
      projectDir: options.projectDir,
      requestedBy: options.requestedBy,
      constraints: options.constraints,
    });
    writeHighLevelResult(result);
  });

task
  .command('create')
  .option('--task-id <taskId>', 'explicit task ID; generated when omitted')
  .option('--command-id <commandId>', 'idempotency key; derived from task ID when omitted')
  .requiredOption('--title <title>')
  .requiredOption('--description <description>')
  .option('--scale <scale>', 'simple|normal|risky|large', 'normal')
  .option(
    '--required-agent <agent>',
    'repeatable',
    (value: string, prev: string[] = []) => [...prev, value],
    [],
  )
  .option('--project-dir <path>', 'target project directory for this task')
  .option('--requested-by <name>', 'who requested this task')
  .option('--prefix <prefix>', 'generated task ID prefix (DEV|TEST|TASK)', 'DEV')
  .option('--json')
  .action((options) => {
    const loaded = loadRuntime();
    const projectDir = options.projectDir
      ? resolveAbsolutePath(options.projectDir)
      : resolveConfiguredProjectDir(loaded.config);
    const taskId = options.taskId ?? nextTaskId(loaded.paths, options.prefix);
    const commandId = options.commandId ?? `create:${taskId}`;
    runTypedTaskAction(
      () => createTask(loaded.paths, {
        commandId,
        taskId,
        title: options.title,
        description: options.description,
        scale: options.scale,
        requiredAgents: options.requiredAgent,
        reviewPolicy: deriveTaskReviewPolicy(loaded.config, options.requiredAgent),
        projectDir,
        ...(options.requestedBy ? { requestedBy: options.requestedBy } : {}),
      }),
      taskId,
    );
  });

task
  .command('list')
  .option('--json')
  .action((options) => printValue(listTasks(loadRuntime().paths), true));

task
  .command('status <taskId>')
  .option('--json')
  .action((taskId) => {
    const loaded = loadRuntime();
    const payload = loadTask(loaded.paths, taskId);
    if (!payload) {
      process.exitCode = 4;
      writeTaskJson({
        ok: false,
        outcome: 'rejected',
        snapshotUnchanged: true,
        error: { code: 'task_not_found', message: `Task ${taskId} not found` },
      });
      return;
    }
    writeTaskJson({
      ...payload,
      unresolvedRequests: listOperationalRequests(loaded.paths, taskId)
        .filter((request) => !request.resolution),
      ...resolveTaskPaths(loaded.paths, taskId),
    });
  });

task
  .command('bind-orchestrator')
  .requiredOption('--task-id <taskId>')
  .requiredOption('--command-id <commandId>')
  .requiredOption('--expected-revision <revision>')
  .requiredOption('--agent-id <agentId>')
  .requiredOption('--session-key <sessionKey>')
  .requiredOption('--session-id <sessionId>')
  .option('--json')
  .action((options) => {
    runTypedTaskAction(
      () => {
        const loaded = loadRuntime();
        return bindInitialOrchestrator(loaded.paths, options.taskId, {
          operation: 'BIND_ORCHESTRATOR',
          commandId: options.commandId,
          expectedRevision: parseIntegerOption(options.expectedRevision, '--expected-revision'),
          agentId: options.agentId,
          sessionKey: options.sessionKey,
          sessionId: options.sessionId,
          eligibleAgentIds: configuredOrchestratorEligibility(loaded.config),
        });
      },
      options.taskId,
    );
  });

task
  .command('events [taskId]')
  .option('--json')
  .action((taskId, options) => printValue(listTaskEvents(loadRuntime().paths, taskId), true));

task
  .command('progress')
  .requiredOption('--task-id <taskId>')
  .requiredOption('--actor <actor>')
  .requiredOption('--message <message>')
  .option('--unit-id <unitId>')
  .option('--work-package <workPackage>')
  .option('--json')
  .action((options) => {
    const payload = recordTaskProgress(loadRuntime().paths, {
      taskId: options.taskId,
      actor: options.actor,
      message: options.message,
      unitId: options.unitId,
      workPackage: options.workPackage,
    });
    if (!payload) throw new CliInputError('task_not_found', `Task ${options.taskId} not found`);
    printValue(payload, true);
  });

task
  .command('stale')
  .option('--hours <hours>', 'stale threshold hours', '24')
  .option('--apply')
  .option('--reason <reason>', 'block reason', 'stale_timeout')
  .option('--sessions-dir <path>', 'optional provider session-state directory for session-aware diagnosis')
  .option('--json')
  .action((options) => {
    const loaded = loadRuntime();
    const hours = Number(options.hours);
    const agentsStateDir = typeof options.sessionsDir === 'string' && options.sessionsDir.trim().length > 0
      ? path.resolve(options.sessionsDir)
      : null;
    const preview = findStaleTasks(loaded.paths, hours, {
      agentsStateDir,
      fallbackReason: options.reason,
    });
    const payload = options.apply
      ? applyStalePolicy(loaded.paths, hours, options.reason, { agentsStateDir })
      : { ok: true, hours, requestedReason: options.reason, count: preview.length, tasks: preview };
    printValue(payload, true);
  });

for (const operation of ['start', 'block', 'resume'] as const) {
  addOrchestratorPrincipalOptions(
    task
      .command(`${operation} <taskId>`)
      .requiredOption('--command-id <commandId>')
      .requiredOption('--expected-revision <revision>')
      .option('--reason <reason>')
      .option('--json'),
  ).action((taskId, options) => {
    runTypedTaskAction(
      () => executeTaskCommand(
        loadRuntime().paths,
        taskId,
        {
          operation: operation.toUpperCase() as 'START' | 'BLOCK' | 'RESUME',
          commandId: options.commandId,
          expectedRevision: parseIntegerOption(options.expectedRevision, '--expected-revision'),
          ...(options.reason ? { reason: options.reason } : {}),
        },
        resolveCliOrchestrator(taskId, options),
      ),
      taskId,
    );
  });
}

addOrchestratorPrincipalOptions(
  task
    .command('finalize <taskId>')
    .requiredOption('--command-id <commandId>')
    .requiredOption('--expected-revision <revision>')
    .option('--json'),
).action((taskId, options) => {
  const loaded = loadRuntime();
  loadCliTaskSnapshot(taskId);
  const result = finalizeTask(loaded.paths, {
    taskId,
    autoReport: false,
    commandId: options.commandId,
    expectedRevision: parseIntegerOption(options.expectedRevision, '--expected-revision'),
    agentId: String(options.orchestratorAgentId),
    sessionKey: String(options.orchestratorSessionKey),
    sessionId: String(options.orchestratorSessionId),
    bindingEpoch: parseIntegerOption(
      options.orchestratorBindingEpoch,
      '--orchestrator-binding-epoch',
      1,
    ),
  });
  if (!result) throw new CliInputError('task_not_found', `Task ${taskId} not found`);
  writeHighLevelResult(result);
});

addOrchestratorPrincipalOptions(
  task
    .command('report <taskId>')
    .requiredOption('--command-id <commandId>')
    .requiredOption('--expected-revision <revision>')
    .option('--json'),
).action((taskId, options) => {
  const loaded = loadRuntime();
  loadCliTaskSnapshot(taskId);
  const result = finalizeTask(loaded.paths, {
    taskId,
    autoReport: true,
    reportCommandId: options.commandId,
    expectedRevision: parseIntegerOption(options.expectedRevision, '--expected-revision'),
    agentId: String(options.orchestratorAgentId),
    sessionKey: String(options.orchestratorSessionKey),
    sessionId: String(options.orchestratorSessionId),
    bindingEpoch: parseIntegerOption(
      options.orchestratorBindingEpoch,
      '--orchestrator-binding-epoch',
      1,
    ),
  });
  if (!result) throw new CliInputError('task_not_found', `Task ${taskId} not found`);
  writeHighLevelResult(result);
});

task
  .command('block-request <taskId>')
  .requiredOption('--command-id <commandId>')
  .requiredOption('--reason <reason>', 'user_cancelled|operator_blocked')
  .option('--json')
  .action((taskId, options) => {
    runTypedTaskAction(() => {
      if (options.reason !== 'user_cancelled' && options.reason !== 'operator_blocked') {
        throw new CliInputError('invalid_request_reason', '--reason must be user_cancelled or operator_blocked');
      }
      return requestTaskBlock(loadRuntime().paths, {
        taskId,
        commandId: options.commandId,
        reason: options.reason,
      });
    }, taskId);
  });

task
  .command('requests <taskId>')
  .option('--json')
  .action((taskId) => {
    const loaded = loadRuntime();
    if (!loadTask(loaded.paths, taskId)) {
      process.exitCode = 4;
      writeTaskJson({
        ok: false,
        outcome: 'rejected',
        snapshotUnchanged: true,
        error: { code: 'task_not_found', message: `Task ${taskId} not found` },
      });
      return;
    }
    writeTaskJson({ ok: true, taskId, requests: listOperationalRequests(loaded.paths, taskId) });
  });

for (const operation of ['ack', 'reject'] as const) {
  addOrchestratorPrincipalOptions(
    task
      .command(`${operation}-block-request <taskId>`)
      .requiredOption('--command-id <commandId>')
      .requiredOption('--expected-revision <revision>')
      .requiredOption('--request-id <requestId>')
      .option('--reason <reason>')
      .option('--json'),
  ).action((taskId, options) => {
    runTypedTaskAction(
      () => resolveBlockRequest(
        loadRuntime().paths,
        taskId,
        {
          operation: operation === 'ack' ? 'ACK_BLOCK_REQUEST' : 'REJECT_BLOCK_REQUEST',
          commandId: options.commandId,
          expectedRevision: parseIntegerOption(options.expectedRevision, '--expected-revision'),
          requestId: options.requestId,
          ...(options.reason ? { reason: options.reason } : {}),
        },
        resolveCliOrchestrator(taskId, options),
      ),
      taskId,
    );
  });
}

// ─── worker ─────────────────────────────────────────────────────────────────

addOrchestratorPrincipalOptions(
  worker
    .command('prepare')
    .requiredOption('--task-id <taskId>')
    .requiredOption('--command-id <commandId>')
    .requiredOption('--expected-revision <revision>')
    .requiredOption('--unit-id <unitId>')
    .requiredOption('--title <title>')
    .requiredOption('--owner <owner>')
    .requiredOption('--worker-agent-id <agentId>')
    .requiredOption('--label <label>')
    .requiredOption('--project-dir <path>')
    .requiredOption('--prompt-digest <digest>')
    .option(
      '--eligible-agent <agentId>',
      'repeatable',
      (value: string, prev: string[] = []) => [...prev, value],
      [],
    )
    .option('--json'),
).action((options) => {
  runTypedTaskAction(
    () => executeTaskCommand(
      loadRuntime().paths,
      options.taskId,
      {
        operation: 'PREPARE_WORKER',
        commandId: options.commandId,
        expectedRevision: parseIntegerOption(options.expectedRevision, '--expected-revision'),
        unitId: options.unitId,
        title: options.title,
        owner: options.owner,
        eligibleAgents: options.eligibleAgent.length > 0 ? options.eligibleAgent : [options.workerAgentId],
        agentId: options.workerAgentId,
        label: options.label,
        projectDir: resolveAbsolutePath(options.projectDir),
        promptDigest: options.promptDigest,
      },
      resolveCliOrchestrator(options.taskId, options),
    ),
    options.taskId,
  );
});

addOrchestratorPrincipalOptions(
  worker
    .command('register')
    .requiredOption('--task-id <taskId>')
    .requiredOption('--command-id <commandId>')
    .requiredOption('--expected-revision <revision>')
    .requiredOption('--unit-id <unitId>')
    .requiredOption('--assignment-epoch <epoch>')
    .requiredOption('--worker-agent-id <agentId>')
    .requiredOption('--label <label>')
    .requiredOption('--project-dir <path>')
    .requiredOption('--session-key <sessionKey>')
    .requiredOption('--session-id <sessionId>')
    .requiredOption('--run-id <runId>')
    .option('--json'),
).action((options) => {
  runTypedTaskAction(
    () => executeTaskCommand(
      loadRuntime().paths,
      options.taskId,
      {
        operation: 'REGISTER_WORKER',
        commandId: options.commandId,
        expectedRevision: parseIntegerOption(options.expectedRevision, '--expected-revision'),
        unitId: options.unitId,
        assignmentEpoch: parseIntegerOption(options.assignmentEpoch, '--assignment-epoch', 1),
        agentId: options.workerAgentId,
        label: options.label,
        projectDir: resolveAbsolutePath(options.projectDir),
        sessionKey: options.sessionKey,
        sessionId: options.sessionId,
        runId: options.runId,
      },
      resolveCliOrchestrator(options.taskId, options),
    ),
    options.taskId,
  );
});

for (const operation of ['submit', 'resubmit'] as const) {
  worker
    .command(operation)
    .requiredOption('--task-id <taskId>')
    .requiredOption('--command-id <commandId>')
    .requiredOption('--expected-revision <revision>')
    .requiredOption('--unit-id <unitId>')
    .requiredOption('--assignment-epoch <epoch>')
    .requiredOption('--agent-id <agentId>')
    .requiredOption('--session-key <sessionKey>')
    .requiredOption('--session-id <sessionId>')
    .requiredOption('--run-id <runId>')
    .requiredOption('--payload <json>')
    .option('--json')
    .action((options) => {
      runTypedTaskAction(
        () => executeTaskCommand(
          loadRuntime().paths,
          options.taskId,
          {
            operation: operation === 'submit' ? 'SUBMIT_UNIT_RESULT' : 'RESUBMIT_UNIT_RESULT',
            commandId: options.commandId,
            expectedRevision: parseIntegerOption(options.expectedRevision, '--expected-revision'),
            unitId: options.unitId,
            assignmentEpoch: parseIntegerOption(options.assignmentEpoch, '--assignment-epoch', 1),
            payload: parseJsonOption(options.payload, '--payload'),
          },
          resolveCliWorker(options.taskId, options),
        ),
        options.taskId,
      );
    });
}

for (const operation of ['approve', 'reject'] as const) {
  addOrchestratorPrincipalOptions(
    worker
      .command(operation)
      .requiredOption('--task-id <taskId>')
      .requiredOption('--command-id <commandId>')
      .requiredOption('--expected-revision <revision>')
      .requiredOption('--unit-id <unitId>')
      .requiredOption('--submission-id <submissionId>')
      .requiredOption('--digest <digest>')
      .requiredOption('--artifact-path <path>')
      .option('--reason <reason>')
      .option('--json'),
  ).action((options) => {
    runTypedTaskAction(
      () => executeTaskCommand(
        loadRuntime().paths,
        options.taskId,
        {
          operation: operation === 'approve' ? 'APPROVE_UNIT_RESULT' : 'REJECT_UNIT_RESULT',
          commandId: options.commandId,
          expectedRevision: parseIntegerOption(options.expectedRevision, '--expected-revision'),
          unitId: options.unitId,
          submissionId: options.submissionId,
          digest: options.digest,
          artifactPath: options.artifactPath,
          ...(options.reason ? { reason: options.reason } : {}),
        },
        resolveCliOrchestrator(options.taskId, options),
      ),
      options.taskId,
    );
  });
}

addOrchestratorPrincipalOptions(
  worker
    .command('expire')
    .requiredOption('--task-id <taskId>')
    .requiredOption('--command-id <commandId>')
    .requiredOption('--expected-revision <revision>')
    .requiredOption('--unit-id <unitId>')
    .requiredOption('--assignment-epoch <epoch>')
    .requiredOption('--reason <reason>')
    .option('--session-diagnosis <json>')
    .option('--json'),
).action((options) => {
  runTypedTaskAction(
    () => executeTaskCommand(
      loadRuntime().paths,
      options.taskId,
      {
        operation: 'EXPIRE_ASSIGNMENT',
        commandId: options.commandId,
        expectedRevision: parseIntegerOption(options.expectedRevision, '--expected-revision'),
        unitId: options.unitId,
        assignmentEpoch: parseIntegerOption(options.assignmentEpoch, '--assignment-epoch', 1),
        reason: options.reason,
        ...(options.sessionDiagnosis
          ? {
              sessionDiagnosis: parseJsonOption(
                options.sessionDiagnosis,
                '--session-diagnosis',
              ) as Record<string, unknown>,
            }
          : {}),
      },
      resolveCliOrchestrator(options.taskId, options),
    ),
    options.taskId,
  );
});

addOrchestratorPrincipalOptions(
  worker
    .command('reassign')
    .requiredOption('--task-id <taskId>')
    .requiredOption('--command-id <commandId>')
    .requiredOption('--expected-revision <revision>')
    .requiredOption('--unit-id <unitId>')
    .requiredOption('--worker-agent-id <agentId>')
    .requiredOption('--label <label>')
    .requiredOption('--project-dir <path>')
    .requiredOption('--prompt-digest <digest>')
    .option('--json'),
).action((options) => {
  runTypedTaskAction(
    () => executeTaskCommand(
      loadRuntime().paths,
      options.taskId,
      {
        operation: 'REASSIGN_WORKER',
        commandId: options.commandId,
        expectedRevision: parseIntegerOption(options.expectedRevision, '--expected-revision'),
        unitId: options.unitId,
        agentId: options.workerAgentId,
        label: options.label,
        projectDir: resolveAbsolutePath(options.projectDir),
        promptDigest: options.promptDigest,
      },
      resolveCliOrchestrator(options.taskId, options),
    ),
    options.taskId,
  );
});

// ─── evidence ───────────────────────────────────────────────────────────────

evidence
  .command('collect')
  .requiredOption('--task-id <taskId>')
  .requiredOption('--agent-id <agentId>')
  .option('--run-id <runId>')
  .option('--unit-id <unitId>')
  .option('--session-key <sessionKey>')
  .option('--session-id <sessionId>')
  .option('--transcript <transcript>')
  .option('--summary <summary>')
  .option(
    '--tool-result <toolResult>',
    'repeatable',
    (value: string, prev: string[] = []) => [...prev, value],
    [],
  )
  .option('--notes <notes>')
  .option(
    '--dod-item <dodItem>',
    'repeatable',
    (value: string, prev: string[] = []) => [...prev, value],
    [],
  )
  .option(
    '--test-case <testCase>',
    'repeatable',
    (value: string, prev: string[] = []) => [...prev, value],
    [],
  )
  .option(
    '--verification-map <mapping>',
    'repeatable dod=test mapping',
    (value: string, prev: string[] = []) => [...prev, value],
    [],
  )
  .option('--limit <limit>', 'transcript line limit', '40')
  .option('--json')
  .action((options) => {
    const payload = collectEvidence(loadRuntime().paths, {
      taskId: options.taskId,
      agentId: options.agentId,
      runId: options.runId,
      unitId: options.unitId,
      sessionKey: options.sessionKey,
      sessionId: options.sessionId,
      transcript: options.transcript,
      summary: options.summary,
      toolResults: options.toolResult,
      notes: options.notes,
      dodItems: options.dodItem,
      testCases: options.testCase,
      verificationMappings: (options.verificationMap ?? []).map((item: string) =>
        parseVerificationMap(item),
      ),
      limit: Number(options.limit),
    });
    if (!payload) throw new CliInputError('task_not_found', `Task ${options.taskId} not found`);
    writeHighLevelResult(payload);
  });

evidence
  .command('merge')
  .requiredOption('--task-id <taskId>')
  .option(
    '--required-agent <agent>',
    'repeatable',
    (value: string, prev: string[] = []) => [...prev, value],
    [],
  )
  .option('--require-qa')
  .option('--json')
  .action((options) => {
    const payload = mergeEvidence(loadRuntime().paths, {
      taskId: options.taskId,
      requiredAgents: options.requiredAgent,
      requireQa: Boolean(options.requireQa),
    });
    if (!payload) throw new CliInputError('task_not_found', `Task ${options.taskId} not found`);
    writeHighLevelResult(payload);
  });

// ─── report ─────────────────────────────────────────────────────────────────

report
  .command('render')
  .requiredOption('--task-id <taskId>')
  .option('--json')
  .action((options) => {
    const payload = renderReport(loadRuntime().paths, {
      taskId: options.taskId,
      recordEvents: false,
    });
    if (!payload) throw new CliInputError('task_not_found', `Task ${options.taskId} not found`);
    writeHighLevelResult(payload);
  });

// ─── pipeline ───────────────────────────────────────────────────────────────

pipeline
  .command('run')
  .requiredOption('--title <title>')
  .requiredOption('--description <description>')
  .option('--scale <scale>', 'simple|normal|risky|large', 'normal')
  .option(
    '--required-agent <agent>',
    'repeatable',
    (value: string, prev: string[] = []) => [...prev, value],
    [],
  )
  .requiredOption('--orchestrator-agent-id <agentId>')
  .requiredOption('--orchestrator-session-key <sessionKey>')
  .requiredOption('--orchestrator-session-id <sessionId>')
  .option('--json')
  .action((options) => {
    const loaded = loadRuntime();
    const payload = runPipeline(loaded.paths, {
      title: options.title,
      description: options.description,
      scale: options.scale,
      requiredAgents: options.requiredAgent,
      orchestratorAgentId: options.orchestratorAgentId,
      orchestratorSessionKey: options.orchestratorSessionKey,
      orchestratorSessionId: options.orchestratorSessionId,
      eligibleOrchestratorAgentIds: configuredOrchestratorEligibility(loaded.config),
    });
    writeHighLevelResult(payload);
  });

// ─── native runtime ──────────────────────────────────────────────────────────

runtime
  .command('codex-demo')
  .description('Run the one-room, two-session Codex native gateway golden path')
  .requiredOption('--title <title>')
  .requiredOption('--description <description>')
  .requiredOption('--prompt <prompt>', 'worker task prompt')
  .option('--project-dir <path>', 'shared checkout for the W1 demo', process.cwd())
  .option('--task-id <taskId>')
  .option('--room-id <roomId>')
  .option('--codex-bin <path>', 'Codex binary path', process.env.ZIGRIX_CODEX_BIN ?? 'codex')
  .option(
    '--codex-arg <arg>',
    'repeatable Codex app-server argument (defaults to "app-server")',
    (value: string, prev: string[] = []) => [...prev, value],
    [],
  )
  .option('--timeout-ms <n>', 'Codex request timeout', '120000')
  .option('--json')
  .action(async (options) => {
    const loaded = loadRuntime();
    const taskId = options.taskId ?? nextTaskId(loaded.paths);
    const roomId = options.roomId ?? `room-${String(taskId).replace(/[^A-Za-z0-9._-]/g, '-')}`;
    const timeoutMs = parseIntegerOption(options.timeoutMs, '--timeout-ms', 1, 600_000);
    const supervisor = await startOrAttachSupervisor(loaded.paths);
    let seen = 0;
    let pollingError: unknown;
    let timer: NodeJS.Timeout | undefined;
    let payload: Awaited<ReturnType<typeof supervisor.runGoldenPath>> | undefined;
    let actionError: unknown;
    const emitEvents = () => {
      if (options.json || pollingError) return;
      try {
        const events = readRoomEvents(loaded.paths.baseDir, roomId);
        for (const event of events.slice(seen)) {
          process.stdout.write(`[${event.seq}] ${event.phase} ${JSON.stringify(event.payload)}\n`);
        }
        seen = events.length;
      } catch (error) {
        pollingError = error;
        if (timer) clearInterval(timer);
      }
    };
    if (!options.json) timer = setInterval(emitEvents, 100);
    try {
      payload = await supervisor.runGoldenPath({
        title: options.title,
        description: options.description,
        workerPrompt: options.prompt,
        projectDir: path.resolve(options.projectDir),
        taskId,
        roomId,
        codex: {
          command: options.codexBin,
          ...(options.codexArg.length > 0 ? { args: options.codexArg } : {}),
          timeoutMs,
        },
      });
      emitEvents();
      if (pollingError) throw pollingError;
    } catch (error) {
      actionError = error;
    } finally {
      if (timer) clearInterval(timer);
      try {
        await supervisor.close();
      } catch (error) {
        actionError ??= error;
      }
    }

    if (actionError || !payload) {
      const failure = {
        ok: false,
        outcome: 'failed',
        stateMayHaveChanged: true,
        taskId,
        roomId,
        ...(payload ? { taskStatus: payload.taskStatus, lifecycleResult: payload.ok } : {}),
        error: {
          code: 'native_runtime_failed',
          message: actionError instanceof Error ? actionError.message : 'Native runtime failed',
        },
      };
      if (options.json) writeHighLevelResult(failure);
      else {
        process.stderr.write(`${failure.error.message}\n`);
        process.exitCode = 5;
      }
      return;
    }

    if (options.json) {
      writeHighLevelResult(payload as unknown as Record<string, unknown>);
    } else {
      if (payload.report) process.stdout.write(`${sanitizeTerminalText(payload.report)}\n`);
      process.stdout.write(`task=${payload.taskId} room=${payload.roomId} status=${payload.taskStatus} sessions=${payload.sessionCount}\n`);
      if (!payload.ok) {
        process.stderr.write(`${payload.error?.code ?? 'native_runtime_failed'} at ${payload.error?.stage ?? 'runtime'}\n`);
        process.exitCode = 5;
      }
    }
  });
runtime
  .command('scenario-demo')
  .description('Run the W2 two-room worktree scenario')
  .option('--repo <path>', 'source repository', process.cwd())
  .requiredOption('--title <title>')
  .requiredOption('--description <description>')
  .requiredOption('--prompt <prompt>', 'worker task prompt')
  .option('--codex-bin <path>', 'Codex binary path', process.env.ZIGRIX_CODEX_BIN ?? 'codex')
  .option('--claude-bin <path>', 'Claude binary path', process.env.ZIGRIX_CLAUDE_BIN ?? 'claude')
  .option('--providers <mix>', 'per-room provider mix, e.g. "codex,claude"', 'codex,claude')
  .option('--timeout-ms <n>', 'provider request timeout', '120000')
  .option('--json')
  .action(async (options) => {
    const loaded = loadRuntime();
    const supervisor = await startOrAttachSupervisor(loaded.paths);
    if (supervisor.attached) {
      throw new CliInputError('leader_required', 'runtime scenario-demo requires the local leader supervisor; attached supervisors cannot supply runtime services');
    }
    try {
      const timeoutMs = parseIntegerOption(options.timeoutMs, '--timeout-ms', 1, 600_000);
      const payload = await runScenarioC(loaded.paths, {
        title: options.title,
        description: options.description,
        workerPrompt: options.prompt,
        repoPath: path.resolve(options.repo),
        providers: parseScenarioProviders(options.providers),
        repositories: loaded.config.repositories,
        codex: { command: options.codexBin, timeoutMs },
        claude: { command: options.claudeBin, timeoutMs },
      }, { supervisor });
      if (options.json) writeHighLevelResult(payload as unknown as Record<string, unknown>);
      else for (const room of payload.rooms) {
        process.stdout.write(`task=${sanitizeTerminalField(room.taskId)} room=${sanitizeTerminalField(room.roomId)} status=${sanitizeTerminalField(room.taskStatus)} sessions=${room.sessionCount}\n`);
        if (room.error) process.stderr.write(`${sanitizeTerminalField(room.roomId)}: ${sanitizeTerminalField(room.error.code)} at ${sanitizeTerminalField(room.error.stage)}\n`);
      }
      if (!payload.ok) process.exitCode = 5;
    } finally {
      await supervisor.close();
    }
  });

runtime
  .command('room-tail')
  .description('Read the authoritative append-only room event log')
  .requiredOption('--room-id <roomId>')
  .option('--json')
  .action((options) => {
    const events = readRoomEvents(loadRuntime().paths.baseDir, options.roomId);
    if (options.json) printValue(events, true);
    else for (const event of events) console.log(`[${event.seq}] ${event.timestamp} ${event.phase} ${JSON.stringify(event.payload)}`);
  });

runtime
  .command('rooms')
  .description('Summarize rooms, their worktrees, sessions and block state')
  .option('--task-id <taskId>', 'restrict the summary to one task')
  .option('--limit <n>', 'maximum rows to return', '200')
  .option('--json')
  .action(async (options) => {
    const loaded = loadRuntime();
    const limit = parseIntegerOption(options.limit, '--limit', 1, 1000);
    const request = { ...(options.taskId === undefined ? {} : { taskId: options.taskId }), limit };
    // Listing rooms is a diagnostic read. Attach only: never elect a leader, which would
    // adopt rooms and bump every manifest lease as a side effect of a read-only command.
    // This must be structural rather than a probe-then-start check, which could still
    // elect if the supervisor exits between the probe and the attach.
    const attached = await attachSupervisorIfRunning(loaded.paths);
    let summary;
    if (attached) {
      try {
        summary = await attached.listRooms(request);
      } finally {
        await attached.close();
      }
    } else {
      summary = readRoomSummary(loaded.paths, request);
    }
    if (options.json) {
      writeHighLevelResult(summary as unknown as Record<string, unknown>);
      return;
    }
    for (const row of summary.rows) {
      const worktree = row.worktree ? `${row.worktree.branch} @ ${row.worktree.baseSha.slice(0, 12)}` : '-';
      const blocked = row.blocked ? ` BLOCKED(${row.blocked.reason} at ${row.blocked.stage})` : '';
      console.log(`${sanitizeTerminalField(row.roomId)}\t${sanitizeTerminalField(row.taskId)}\t${sanitizeTerminalField(row.taskStatus)}\tlease=${row.leaseEpoch}\tsessions=${row.sessions.length}\t${sanitizeTerminalField(worktree)}${sanitizeTerminalField(blocked)}`);
    }
    if (summary.truncated) process.stderr.write(`truncated at ${limit} rows\n`);
  });
// ─── run / inspect ──────────────────────────────────────────────────────────

program
  .command('run <workflowPath>')
  .description('Run a minimal sequential workflow file')
  .option('--json')
  .action(async (workflowPath, options) => {
    const loaded = loadConfig();
    const result = await runWorkflow({ config: loaded.config, workflowPath });
    if (options.json) {
      printValue({ ...result.record, savedPath: result.savedPath }, true);
      return;
    }
    console.log(summarizeRun(result.record));
    console.log(`saved: ${result.savedPath}`);
  });

program
  .command('inspect <runIdOrPath>')
  .description('Inspect a saved run record')
  .option('--json')
  .action((runIdOrPath, options) => {
    const loaded = loadConfig();
    printValue(loadRunRecord(loaded.config, runIdOrPath), true);
  });

// ─── dashboard ──────────────────────────────────────────────────────────────

program
  .command('dashboard')
  .description('Start the zigrix web dashboard (Next.js) in the foreground')
  .option(
    '--port <n>',
    `TCP port to listen on (default: ${DASHBOARD_DEFAULT_PORT})`,
    String(DASHBOARD_DEFAULT_PORT),
  )
  .action(async (options) => {
    const port = parseInt(options.port, 10);
    if (isNaN(port) || port < 1 || port > 65535) {
      console.error(`Invalid port: ${options.port}`);
      process.exitCode = 3;
      return;
    }
    const loaded = loadRuntime();
    const supervisor = await startOrAttachSupervisor(loaded.paths);
    try {
      const token = fs.readFileSync(supervisor.tokenPath, 'utf8').trim();
      await runDashboard({ port, supervisorSocket: supervisor.socketPath, supervisorToken: token });
    } finally {
      await supervisor.close();
    }
  });

program.parseAsync(process.argv).catch((error) => {
  const rawCode = isRecord(error) && typeof error.code === 'string' ? error.code : '';
  if (rawCode === 'commander.helpDisplayed' || rawCode === 'commander.version') {
    process.exitCode = 0;
    return;
  }
  const code = rawCode.startsWith('commander.')
    ? 'invalid_argument'
    : rawCode || 'cli_execution_failed';
  const message = error instanceof Error ? error.message : String(error);
  if (process.argv.includes('--json')) {
    writeTaskJson({
      ok: false,
      outcome: code === 'cli_execution_failed' ? 'failed' : 'rejected',
      snapshotUnchanged: true,
      error: { code, message },
    });
  } else {
    console.error(message);
  }
  process.exitCode = taskErrorExitCode(code);
});
