import fs from 'node:fs';
import path from 'node:path';

import { STANDARD_AGENT_ROLES, type StandardAgentRole } from './agents/roles.js';
import { resolveCanonicalConfigHome, resolveCanonicalConfigPath } from './config/defaults.js';
import type { LoadedConfig } from './config/load.js';
import { STANDARD_SCALES, type ZigrixConfig } from './config/schema.js';
import type { ZigrixPaths } from './state/paths.js';
import { probeSupervisor } from './runtime/supervisor.js';
import { readRoomManifest } from './runtime/rooms/manifest.js';
import { buildFreshTaskIndex, readAudit, type TaskIndex } from './state/task-audit.js';


const BASELINE_REQUIRED_ROLES: StandardAgentRole[] = ['orchestrator', 'qa'];
const STABLE_SHELL_PATHS = ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];

type ScaleCoverage = { requiredRoles: string[]; eligibleByRole: Record<string, string[]>; missingEligibleRoles: string[] };
export type ReadinessCheck = {
  id: string;
  status: 'ok' | 'warn' | 'fail';
  observedAt: string;
  latencyMs?: number;
  reason?: string;
};

export type ReadinessReport = {
  // No top-level `ok`: in this CLI `ok === false` marks a FAILED command and maps to a
  // nonzero exit code. Doctor reports unreadiness with exit 0, so readiness lives in
  // `summary.ready` and the per-check statuses.
  static: ReadinessCheck[];
  live: ReadinessCheck[];
  graph: ReadinessCheck[];
};

const GRAPH_MAX_ROOMS = 100;
const GRAPH_MAX_FILE_BYTES = 1_048_576;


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

function readinessCheck(
  id: string,
  status: ReadinessCheck['status'],
  reason?: string,
  latencyMs?: number,
): ReadinessCheck {
  return {
    id,
    status,
    observedAt: new Date().toISOString(),
    ...(latencyMs === undefined ? {} : { latencyMs }),
    ...(reason === undefined ? {} : { reason }),
  };
}

function staticReadiness(payload: {
  node: { ok: boolean };
  files: { configExists: boolean; baseDirExists: boolean };
  writeAccess: { baseDir: boolean };
  rules: { count: number };
  providerRegistry: { ready: boolean };
  configConsistency: { ok: boolean };
}): ReadinessCheck[] {
  return [
    readinessCheck('node', payload.node.ok ? 'ok' : 'fail', payload.node.ok ? undefined : 'Node.js 22+ is required.'),
    readinessCheck('config', payload.files.configExists && payload.configConsistency.ok ? 'ok' : 'fail', payload.files.configExists ? 'Configuration is inconsistent.' : 'Configuration file is missing.'),
    readinessCheck('paths', payload.files.baseDirExists && payload.writeAccess.baseDir ? 'ok' : 'fail', payload.files.baseDirExists ? 'Base directory is not writable.' : 'Base directory is missing.'),
    readinessCheck('rules', payload.rules.count > 0 ? 'ok' : 'warn', payload.rules.count > 0 ? undefined : 'No rule files found.'),
    readinessCheck('provider-registry', payload.providerRegistry.ready ? 'ok' : 'warn', payload.providerRegistry.ready ? undefined : 'No providers are configured.'),
  ];
}

function liveReadiness(probe: { reachable: boolean; attached: boolean; capabilities: readonly string[] }, latencyMs: number): ReadinessCheck[] {
  const status = probe.reachable ? 'ok' : 'fail';
  const reason = probe.reachable ? undefined : 'Supervisor is unreachable.';
  return [
    readinessCheck('supervisor-probe', status, reason, latencyMs),
    readinessCheck('supervisor-attachment', probe.attached ? 'ok' : 'fail', probe.attached ? undefined : 'No supervisor attachment was established.', latencyMs),
    readinessCheck('supervisor-ipc-capabilities', probe.capabilities.includes('ping') ? 'ok' : 'fail', probe.capabilities.includes('ping') ? undefined : 'Supervisor ping capability is unavailable.', latencyMs),
  ];
}

function graphReadiness(paths: ZigrixPaths): ReadinessCheck[] {
  const checks: ReadinessCheck[] = [];
  const indexStart = Date.now();
  let persistedIndex: TaskIndex | undefined;
  if (!fs.existsSync(paths.indexFile)) {
    checks.push(readinessCheck('task-index', 'warn', 'Task index is absent.', Date.now() - indexStart));
  } else {
    try {
      if (fs.statSync(paths.indexFile).size > GRAPH_MAX_FILE_BYTES) throw new Error('too_large');
      const value = JSON.parse(fs.readFileSync(paths.indexFile, 'utf8')) as Partial<TaskIndex>;
      if (value.schemaVersion !== 2 || !Array.isArray(value.tasks)) throw new Error('invalid');
      persistedIndex = value as TaskIndex;
      checks.push(readinessCheck('task-index', 'ok', undefined, Date.now() - indexStart));
    } catch {
      checks.push(readinessCheck('task-index', 'fail', 'Task index is invalid.', Date.now() - indexStart));
    }
  }

  const manifestsStart = Date.now();
  try {
    const roomsDir = path.join(paths.baseDir, 'rooms');
    if (fs.existsSync(roomsDir)) {
      const roomsStat = fs.lstatSync(roomsDir);
      if (!roomsStat.isDirectory() || roomsStat.isSymbolicLink()) throw new Error('unsafe');
      const rooms = fs.readdirSync(roomsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
      if (rooms.length > GRAPH_MAX_ROOMS) {
        checks.push(readinessCheck('room-manifests', 'warn', 'Room manifest check was bounded.', Date.now() - manifestsStart));
      } else {
        for (const room of rooms) {
          if (!readRoomManifest(paths.baseDir, room.name)) throw new Error('missing');
        }
        checks.push(readinessCheck('room-manifests', 'ok', undefined, Date.now() - manifestsStart));
      }
    } else {
      checks.push(readinessCheck('room-manifests', 'ok', undefined, Date.now() - manifestsStart));
    }
  } catch {
    checks.push(readinessCheck('room-manifests', 'fail', 'A room manifest is invalid.', Date.now() - manifestsStart));
  }

  const eventsStart = Date.now();
  try {
    if (!fs.existsSync(paths.eventsFile)) {
      checks.push(readinessCheck('event-log', 'warn', 'Event log is absent.', Date.now() - eventsStart));
    } else if (fs.statSync(paths.eventsFile).size > GRAPH_MAX_FILE_BYTES) {
      checks.push(readinessCheck('event-log', 'warn', 'Event log check was bounded.', Date.now() - eventsStart));
    } else {
      readAudit(paths);
      checks.push(readinessCheck('event-log', 'ok', undefined, Date.now() - eventsStart));
    }
  } catch {
    checks.push(readinessCheck('event-log', 'fail', 'Event log is invalid.', Date.now() - eventsStart));
  }

  const projectionStart = Date.now();
  try {
    const freshIndex = buildFreshTaskIndex(paths);
    const stale = persistedIndex !== undefined && JSON.stringify(
      persistedIndex.tasks.map((task) => [task.taskId, task.revision, task.status]).sort(),
    ) !== JSON.stringify(freshIndex.tasks.map((task) => [task.taskId, task.revision, task.status]).sort());
    checks.push(readinessCheck('projection-integrity', stale ? 'warn' : 'ok', stale ? 'Task index is stale.' : undefined, Date.now() - projectionStart));
  } catch {
    checks.push(readinessCheck('projection-integrity', 'fail', 'Task projection is invalid.', Date.now() - projectionStart));
  }
  return checks;
}

export async function gatherDoctor(loaded: LoadedConfig, paths: ZigrixPaths): Promise<Record<string, unknown> & ReadinessReport> {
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
  const staticChecks = staticReadiness(payload);
  const probeStartedAt = Date.now();
  const liveChecks = liveReadiness(await probeSupervisor(paths), Date.now() - probeStartedAt);
  const graphChecks = graphReadiness(paths);
  const ready = [...staticChecks, ...liveChecks, ...graphChecks].every((check) => check.status === 'ok');
  // CLI exit-code changes are a deliberate breaking decision deferred to CLI wiring.
  return { ...payload, static: staticChecks, live: liveChecks, graph: graphChecks, summary: { ready, warnings } };
}

export function gatherDoctorFailure(error: unknown, options?: { configPath?: string }): Record<string, unknown> & ReadinessReport {
  const configPath = options?.configPath ?? resolveCanonicalConfigPath();
  const payload = buildBasePayload({ configPath, baseDir: resolveCanonicalConfigHome() });
  const message = error instanceof Error ? error.message : String(error);
  const staticChecks = [readinessCheck('config', 'fail', 'Configuration could not be loaded.')];
  const liveChecks = [readinessCheck('supervisor-probe', 'warn', 'Not evaluated because configuration could not be loaded.')];
  const graphChecks = [readinessCheck('graph-integrity', 'warn', 'Not evaluated because configuration could not be loaded.')];
  return {
    ...payload,
    static: staticChecks,
    live: liveChecks,
    graph: graphChecks,
    configConsistency: { ok: false, issues: [`Config load failed: ${message}`], warnings: [], missingStandardScales: [...STANDARD_SCALES], orchestrator: { id: 'unknown', eligible: false, presentInRegistry: false, enabled: false, participantMode: false }, scaleCoverage: {} },
    summary: { ready: false, warnings: [`Config load failed: ${message}`] },
  };
}

function redactDoctorText(value: unknown): string {
  return String(value).replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]');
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
  for (const warning of payload.summary?.warnings ?? []) lines.push(`- Warning: ${redactDoctorText(warning)}`);
  for (const [title, checks] of [
    ['Static readiness', payload.static],
    ['Live readiness', payload.live],
    ['Graph readiness', payload.graph],
  ] as const) {
    lines.push(`${title}:`);
    for (const check of Array.isArray(checks) ? checks : []) {
      const timing = typeof check.latencyMs === 'number' ? ` (${check.latencyMs}ms)` : '';
      lines.push(`- ${check.id}: ${check.status} — ${redactDoctorText(check.reason ?? 'No issue observed.')}${timing}`);
    }
  }
  return lines.join('\n');
}
