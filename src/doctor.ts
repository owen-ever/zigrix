import fs from 'node:fs';
import path from 'node:path';

import { STANDARD_AGENT_ROLES, type StandardAgentRole } from './agents/roles.js';
import { resolveCanonicalConfigHome, resolveCanonicalConfigPath } from './config/defaults.js';
import type { LoadedConfig } from './config/load.js';
import { STANDARD_SCALES, type ZigrixConfig } from './config/schema.js';
import type { ZigrixPaths } from './state/paths.js';

const BASELINE_REQUIRED_ROLES: StandardAgentRole[] = ['orchestrator', 'qa'];
const STABLE_SHELL_PATHS = ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];

type ScaleCoverage = { requiredRoles: string[]; eligibleByRole: Record<string, string[]>; missingEligibleRoles: string[] };

function existsWritable(targetPath: string): boolean {
  try {
    return fs.existsSync(targetPath)
      ? fs.accessSync(targetPath, fs.constants.W_OK) === undefined
      : fs.accessSync(path.dirname(targetPath), fs.constants.W_OK) === undefined;
  } catch {
    return false;
  }
}

function eligibleByRole(config: ZigrixConfig): Record<string, string[]> {
  const participants = new Set(config.agents.orchestration.participants);
  const excluded = new Set(config.agents.orchestration.excluded);
  const participantMode = participants.size > 0;
  const result: Record<string, string[]> = Object.fromEntries(STANDARD_AGENT_ROLES.map((role) => [role, []]));
  for (const [id, agent] of Object.entries(config.agents.registry)) {
    if (agent.enabled && !excluded.has(id) && (!participantMode || participants.has(id))) {
      result[agent.role] = [...(result[agent.role] ?? []), id];
    }
  }
  return result;
}

function collectConfigConsistency(config: ZigrixConfig, paths: ZigrixPaths) {
  const issues: string[] = [];
  const warnings: string[] = [];
  const pathEntries = Object.entries({ tasksDir: paths.tasksDir, evidenceDir: paths.evidenceDir, promptsDir: paths.promptsDir, runsDir: paths.runsDir, rulesDir: paths.rulesDir, eventsFile: paths.eventsFile, indexFile: paths.indexFile });
  const seen = new Map<string, string>();
  for (const [name, rawPath] of pathEntries) {
    const normalized = path.resolve(rawPath);
    const previous = seen.get(normalized);
    if (previous) issues.push(`${name} collides with ${previous}`);
    else seen.set(normalized, name);
  }

  const eligible = eligibleByRole(config);
  const orchestratorId = config.agents.orchestration.orchestratorId;
  const orchestrator = config.agents.registry[orchestratorId];
  const participantMode = config.agents.orchestration.participants.length > 0;
  const orchestratorEligible = Boolean(orchestrator?.enabled) && orchestrator?.role === 'orchestrator' && !config.agents.orchestration.excluded.includes(orchestratorId) && (!participantMode || config.agents.orchestration.participants.includes(orchestratorId));
  if (!orchestratorEligible) issues.push(`orchestratorId '${orchestratorId}' is not an eligible orchestrator agent`);

  const missingStandardScales = STANDARD_SCALES.filter((scale) => !(scale in config.rules.scales));
  for (const scale of missingStandardScales) issues.push(`rules.scales is missing '${scale}'`);
  const scaleCoverage: Record<string, ScaleCoverage> = {};
  for (const scale of STANDARD_SCALES) {
    const policy = config.rules.scales[scale];
    if (!policy) continue;
    const requiredRoles = [...new Set([...BASELINE_REQUIRED_ROLES, ...policy.requiredRoles])];
    const missingEligibleRoles = requiredRoles.filter((role) => (eligible[role] ?? []).length === 0);
    scaleCoverage[scale] = { requiredRoles, eligibleByRole: Object.fromEntries(requiredRoles.map((role) => [role, eligible[role] ?? []])), missingEligibleRoles };
    if (missingEligibleRoles.length) warnings.push(`scale '${scale}' has no eligible agents for required roles: ${missingEligibleRoles.join(', ')}`);
  }
  return { ok: issues.length === 0, issues, warnings, missingStandardScales, orchestrator: { id: orchestratorId, eligible: orchestratorEligible, presentInRegistry: Boolean(orchestrator), enabled: orchestrator?.enabled === true, participantMode }, scaleCoverage };
}

function buildBasePayload(params: { configPath: string; baseDir: string }) {
  const zigrixNonLoginLocation = STABLE_SHELL_PATHS.find((dir) => fs.existsSync(path.join(dir, 'zigrix'))) ?? null;
  return {
    node: { executable: process.execPath, version: process.versions.node, ok: Number(process.versions.node.split('.')[0]) >= 22 },
    paths: { baseDir: params.baseDir, configPath: params.configPath, tasksDir: null, promptsDir: null, evidenceDir: null, runsDir: null, rulesDir: null },
    files: { configExists: fs.existsSync(params.configPath), baseDirExists: fs.existsSync(params.baseDir), indexExists: false, eventsExists: false },
    rules: { dir: null, exists: false, files: [], count: 0 },
    writeAccess: { baseDir: existsWritable(params.baseDir), configPath: existsWritable(params.configPath) },
    binaries: { node: process.execPath, npm: process.env.npm_execpath ?? null },
    pathReach: { nonLoginShellPaths: STABLE_SHELL_PATHS, zigrixInNonLoginPath: zigrixNonLoginLocation !== null, zigrixNonLoginLocation },
  };
}

export function gatherDoctor(loaded: LoadedConfig, paths: ZigrixPaths): Record<string, unknown> {
  const base = buildBasePayload({ configPath: loaded.configPath, baseDir: loaded.baseDir });
  const ruleFiles = fs.existsSync(paths.rulesDir) ? fs.readdirSync(paths.rulesDir).filter((file) => file.endsWith('.md')).sort() : [];
  const config = loaded.config as ZigrixConfig;
  const configConsistency = collectConfigConsistency(config, paths);
  const payload = {
    ...base,
    paths: { ...base.paths, tasksDir: paths.tasksDir, promptsDir: paths.promptsDir, evidenceDir: paths.evidenceDir, runsDir: paths.runsDir, rulesDir: paths.rulesDir },
    files: { ...base.files, indexExists: fs.existsSync(paths.indexFile), eventsExists: fs.existsSync(paths.eventsFile) },
    rules: { dir: paths.rulesDir, exists: fs.existsSync(paths.rulesDir), files: ruleFiles, count: ruleFiles.length },
    providerRegistry: {
      configured: Object.keys(config.agents.registry).length,
      runtimes: [...new Set(Object.values(config.agents.registry).map((agent) => agent.runtime))].sort(),
      supportedRuntimes: ['codex', 'claude'],
      ready: Object.keys(config.agents.registry).length > 0,
    },
    supervisor: configConsistency.orchestrator,
    configConsistency,
  };
  const warnings: string[] = [];
  if (!payload.node.ok) warnings.push('Node.js 22+ is required.');
  if (!payload.files.configExists) warnings.push('zigrix.config.json not found. Run `zigrix onboard`.');
  if (!payload.files.baseDirExists) warnings.push(`${paths.baseDir} not found. Run \`zigrix onboard\`.`);
  if (!payload.writeAccess.baseDir) warnings.push('Base directory is not writable.');
  if (payload.rules.count === 0) warnings.push('No rule files found. Seed bundled defaults with `zigrix onboard` or `zigrix configure --section rules`.');
  if (!payload.pathReach.zigrixInNonLoginPath) warnings.push('zigrix is not reachable from the stable non-login shell PATH. Run `zigrix onboard`.');
  warnings.push(...configConsistency.issues.map((issue) => `Config issue: ${issue}`), ...configConsistency.warnings.map((warning) => `Config warning: ${warning}`));
  return { ...payload, summary: { ready: payload.node.ok && payload.writeAccess.baseDir && payload.files.configExists && payload.configConsistency.ok, warnings } };
}

export function gatherDoctorFailure(error: unknown, options?: { configPath?: string }): Record<string, unknown> {
  const configPath = options?.configPath ?? resolveCanonicalConfigPath();
  const payload = buildBasePayload({ configPath, baseDir: resolveCanonicalConfigHome() });
  const message = error instanceof Error ? error.message : String(error);
  return { ...payload, configConsistency: { ok: false, issues: [`Config load failed: ${message}`], warnings: [], missingStandardScales: [...STANDARD_SCALES], orchestrator: { id: 'unknown', eligible: false, presentInRegistry: false, enabled: false, participantMode: false }, scaleCoverage: {} }, summary: { ready: false, warnings: [`Config load failed: ${message}`] } };
}

export function renderDoctorText(payload: Record<string, any>): string {
  const lines = [
    'Zigrix Doctor',
    `- Node: ${payload.node?.version ?? 'unknown'} (${payload.node?.ok ? 'ok' : 'too old'})`,
    `- Base dir: ${payload.paths?.baseDir ?? 'missing'}`,
    `- Config: ${payload.paths?.configPath ?? 'missing'}`,
    `- Rules dir: ${payload.rules?.dir ?? 'missing'} (${payload.rules?.count ?? 0} files)`,
    `- Provider registry: ${payload.providerRegistry?.configured ?? 0} configured`,
    `- Supervisor: ${payload.supervisor?.eligible ? 'ready' : 'not ready'}`,
    `- Non-login PATH reach (zigrix): ${payload.pathReach?.zigrixInNonLoginPath ? `yes (${payload.pathReach?.zigrixNonLoginLocation})` : 'no'}`,
    `- Config consistency: ${payload.configConsistency?.ok ? 'ok' : 'issues found'}`,
    `- Ready: ${payload.summary?.ready ? 'yes' : 'no'}`,
  ];
  for (const warning of payload.summary?.warnings ?? []) lines.push(`- Warning: ${warning}`);
  return lines.join('\n');
}
