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
import { TASK_METADATA_DEFAULT_MAXIMUM_BYTES, TASK_METADATA_SCAN_DEFAULT_MAXIMUM_CANDIDATES, TaskMetadataReadLimitError } from './state/task-store.js';

import { validateTaskIndex } from './state/verify.js';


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

function collectConfigConsistency(config: ZigrixConfig) {
  const issues: string[] = [];
  const warnings: string[] = [];
  const eligible = eligibleByRole(config);
  const orchestratorId = config.agents.orchestration.orchestratorId;
  const orchestrator = config.agents.registry[orchestratorId];
  const participantMode = config.agents.orchestration.participants.length > 0;
  const orchestratorEligible = Boolean(orchestrator?.enabled) && orchestrator?.role === 'orchestrator' && !config.agents.orchestration.excluded.includes(orchestratorId) && (!participantMode || config.agents.orchestration.participants.includes(orchestratorId));
  if (!orchestratorEligible) issues.push(`orchestratorId '${orchestratorId}' is not an eligible orchestrator agent`);
  const scaleCoverage: Record<string, ScaleCoverage> = {};
  for (const scale of STANDARD_SCALES) {
    const policy = config.rules.scales[scale];
    const requiredRoles = [...new Set([...BASELINE_REQUIRED_ROLES, ...policy.requiredRoles])];
    const missingEligibleRoles = requiredRoles.filter((role) => (eligible[role] ?? []).length === 0);
    scaleCoverage[scale] = { requiredRoles, eligibleByRole: Object.fromEntries(requiredRoles.map((role) => [role, eligible[role] ?? []])), missingEligibleRoles };
    if (missingEligibleRoles.length) warnings.push(`scale '${scale}' has no eligible agents for required roles: ${missingEligibleRoles.join(', ')}`);
  }
  return { ok: issues.length === 0, issues, warnings, missingStandardScales: [], orchestrator: { id: orchestratorId, eligible: orchestratorEligible, presentInRegistry: Boolean(orchestrator), enabled: orchestrator?.enabled === true, participantMode }, scaleCoverage };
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
  const configExists = payload.files.configExists;
  const configConsistent = payload.configConsistency.ok;
  const configReady = configExists && configConsistent;
  const baseDirExists = payload.files.baseDirExists;
  const baseDirWritable = payload.writeAccess.baseDir;
  const pathsReady = baseDirExists && baseDirWritable;
  return [
    readinessCheck('node', payload.node.ok ? 'ok' : 'fail', payload.node.ok ? undefined : 'Node.js 22+ is required.'),
    readinessCheck('config', configReady ? 'ok' : 'fail', configReady ? undefined : !configExists ? 'Configuration file is missing.' : 'Configuration is inconsistent.'),
    readinessCheck('paths', pathsReady ? 'ok' : 'fail', pathsReady ? undefined : !baseDirExists ? 'Base directory is missing.' : 'Base directory is not writable.'),
    readinessCheck('rules', payload.rules.count > 0 ? 'ok' : 'warn', payload.rules.count > 0 ? undefined : 'No rule files found.'),
    readinessCheck('provider-registry', payload.providerRegistry.ready ? 'ok' : 'warn', payload.providerRegistry.ready ? undefined : 'No providers are configured.'),
  ];
}

function liveReadiness(probe: Awaited<ReturnType<typeof probeSupervisor>>, latencyMs: number): ReadinessCheck[] {
  const reason = probe.reachable
    ? undefined
    : probe.reason === 'unauthorized'
      ? 'Supervisor authentication was rejected.'
      : probe.reason === 'unhealthy'
        ? 'Supervisor is unhealthy.'
        : 'Supervisor is unreachable.';
  return [
    readinessCheck('supervisor-probe', probe.reachable ? 'ok' : 'fail', reason, latencyMs),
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
      const value = JSON.parse(fs.readFileSync(paths.indexFile, 'utf8')) as unknown;
      const validation = validateTaskIndex(value);
      if (!validation.ok || !validation.index) throw new Error('invalid');
      persistedIndex = validation.index;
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
      const rooms: fs.Dirent[] = [];
      let bounded = false;
      const directory = fs.opendirSync(roomsDir, { bufferSize: 1 });
      try {
        for (let scanned = 0; scanned <= GRAPH_MAX_ROOMS; scanned += 1) {
          const entry = directory.readSync();
          if (entry === null) break;
          if (scanned === GRAPH_MAX_ROOMS) {
            bounded = true;
            break;
          }
          if (entry.isSymbolicLink()) throw new Error('unsafe');
          if (entry.isDirectory()) rooms.push(entry);
        }
      } finally {
        directory.closeSync();
      }
      // Discovery stops at the room budget plus one entry. When that sentinel is hit the
      // result is reported as bounded and no manifest is validated; manifests are only
      // validated when discovery completed, so this never implies partial coverage.
      if (bounded) {
        checks.push(readinessCheck('room-manifests', 'warn', 'Room manifest check was bounded.', Date.now() - manifestsStart));
      } else {
        for (const room of rooms.sort((left, right) => left.name.localeCompare(right.name))) {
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
    const freshIndex = buildFreshTaskIndex(paths, {
      maximumBytes: TASK_METADATA_DEFAULT_MAXIMUM_BYTES,
      maximumCandidates: TASK_METADATA_SCAN_DEFAULT_MAXIMUM_CANDIDATES,
    });
    const stale = persistedIndex !== undefined && JSON.stringify(
      [...persistedIndex.tasks].sort((left, right) => left.taskId.localeCompare(right.taskId)),
    ) !== JSON.stringify([...freshIndex.tasks].sort((left, right) => left.taskId.localeCompare(right.taskId)));
    checks.push(readinessCheck('projection-integrity', stale ? 'warn' : 'ok', stale ? 'Task index is stale.' : undefined, Date.now() - projectionStart));
  } catch (error) {
    checks.push(error instanceof TaskMetadataReadLimitError
      ? readinessCheck('projection-integrity', 'warn', 'Task projection check was bounded.', Date.now() - projectionStart)
      : readinessCheck('projection-integrity', 'fail', 'Task projection is invalid.', Date.now() - projectionStart));
  }
  return checks;
}

export async function gatherDoctor(loaded: LoadedConfig, paths: ZigrixPaths): Promise<Record<string, unknown> & ReadinessReport> {
  const base = buildBasePayload({ configPath: loaded.configPath, baseDir: loaded.baseDir });
  const ruleFiles = fs.existsSync(paths.rulesDir) ? fs.readdirSync(paths.rulesDir).filter((file) => file.endsWith('.md')).sort() : [];
  const config = loaded.config as ZigrixConfig;
  const configConsistency = collectConfigConsistency(config);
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
    orchestrator: configConsistency.orchestrator,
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
    `- Orchestrator config: ${payload.orchestrator?.eligible ? 'ready' : 'not ready'}`,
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
