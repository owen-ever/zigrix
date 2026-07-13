import fs from 'node:fs';
import path from 'node:path';

import { loadEvents, nowIso } from '../state/events.js';
import { ensureBaseState, type ZigrixPaths } from '../state/paths.js';
import { isTaskStatus, TASK_STATUSES, type TaskStatus } from '../state/task-model.js';
import { rebuildIndex } from '../state/tasks.js';
import { normalizeLegacyObject } from '../state/task-store.js';

const TASK_ID_RE = /^(DEV|TEST|TASK)-(\d{8})-(\d{3})$/;


type ImportSource = {
  baseDir: string;
  tasksDir: string;
  evidenceDir: string;
  promptsDir: string;
  eventsFile: string;
  indexFile: string;
};

type TaskSpecMetadata = {
  title?: string;
  requestedBy?: string;
  createdAt?: string;
  status?: string;
  scale?: string;
  description?: string;
  requiredAgents?: string[];
  orchestratorId?: string;
};
type LegacyTaskV1 = {
  schemaVersion: 1;
  taskId: string;
  title: string;
  description: string;
  scale: string;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  requiredAgents: string[];
  executionUnits: Array<{ id: string; title: string; owner: string; status: 'OPEN' | 'DONE' }>;
  requestedBy?: string;
  projectDir?: string;
  orchestratorId?: string;
  orchestratorSessionKey?: string;
  orchestratorSessionId?: string;
  qaAgentId?: string;
};

type ImportReport = {
  ok: boolean;
  action: 'migrate.import-orchestration';
  fromDir: string;
  destinationBaseDir: string;
  importedTaskIds: string[];
  synthesizedMetaTasks: string[];
  skippedTaskIds: string[];
  counts: {
    source: Record<string, number>;
    imported: Record<string, number>;
  };
  parity: {
    tasks: boolean;
    evidenceDirs: boolean;
    evidenceFiles: boolean;
    mergedFiles: boolean;
    prompts: boolean;
    events: boolean;
    statusBuckets: boolean;
    activeTasks: boolean;
  };
  stateCheck: Record<string, unknown>;
  warnings: string[];
  reportPath: string;
};

class ImportValidationError extends Error {
  readonly code = 'invalid_state';

  constructor(message: string) {
    super(message);
    this.name = 'ImportValidationError';
  }
}

function readJson(filePath: string): Record<string, unknown> | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new ImportValidationError(`unable to read legacy JSON ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('expected a JSON object');
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new ImportValidationError(`invalid legacy JSON ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function readText(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function toNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map((item) => String(item).trim()).filter(Boolean)
    : [];
}


function collectJsonLines(filePath: string): number {
  if (!fs.existsSync(filePath)) return 0;
  return fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean).length;
}

function collectFilesRecursive(baseDir: string): string[] {
  if (!fs.existsSync(baseDir)) return [];
  const entries = fs.readdirSync(baseDir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(baseDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFilesRecursive(fullPath));
      continue;
    }
    files.push(fullPath);
  }
  return files;
}

function resolveImportSource(fromDir: string): ImportSource {
  const baseDir = path.resolve(fromDir);
  const tasksDir = path.join(baseDir, 'tasks');
  const evidenceDir = path.join(baseDir, 'evidence');
  const promptsDir = path.join(baseDir, 'prompts');
  const eventsFile = path.join(baseDir, 'tasks.jsonl');
  const indexFile = path.join(baseDir, 'index.json');

  if (!fs.existsSync(baseDir)) throw new Error(`legacy orchestration dir not found: ${baseDir}`);
  if (!fs.existsSync(tasksDir)) throw new Error(`legacy tasks dir not found: ${tasksDir}`);
  if (!fs.existsSync(eventsFile)) throw new Error(`legacy tasks.jsonl not found: ${eventsFile}`);

  return { baseDir, tasksDir, evidenceDir, promptsDir, eventsFile, indexFile };
}

function validateLegacyJsonSources(source: ImportSource): void {
  readJson(source.indexFile);
  for (const filePath of [
    ...collectFilesRecursive(source.tasksDir),
    ...collectFilesRecursive(source.evidenceDir),
  ]) {
    if (filePath.endsWith('.json')) readJson(filePath);
  }
}

function ensureDestinationEmpty(paths: ZigrixPaths): void {
  const taskFiles = fs.existsSync(paths.tasksDir)
    ? fs.readdirSync(paths.tasksDir).filter((name) => /\.(meta\.json|json|md)$/.test(name))
    : [];
  const evidenceFiles = collectFilesRecursive(paths.evidenceDir);
  const promptFiles = collectFilesRecursive(paths.promptsDir);
  const eventCount = collectJsonLines(paths.eventsFile);

  if (taskFiles.length || evidenceFiles.length || promptFiles.length || eventCount) {
    throw new ImportValidationError(
      'refusing to import into non-empty runtime state; use a clean zigrix baseDir or run `zigrix reset state --yes` first',
    );
  }
}

function parseTaskSpecMarkdown(raw: string): TaskSpecMetadata {
  const pick = (patterns: RegExp[]): string | undefined => {
    for (const pattern of patterns) {
      const matched = raw.match(pattern);
      if (matched?.[1]) return matched[1].trim();
    }
    return undefined;
  };

  const parseAgents = (value?: string): string[] | undefined => {
    if (!value) return undefined;
    const items = value
      .split(',')
      .map((item) => item.replace(/`/g, '').trim())
      .filter(Boolean);
    return items.length > 0 ? items : undefined;
  };

  const inScope = raw.match(/### In-Scope\n([\s\S]*?)(?:\n### Out-of-Scope|\n## )/);
  const description = inScope?.[1]
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ');

  return {
    title: pick([/^- Title:\s*(.+)$/m, /^- \*\*Title:\*\*\s*(.+)$/m]),
    requestedBy: pick([/^- Requested by:\s*(.+)$/m]),
    createdAt: pick([/^- Created at \(KST\):\s*(.+)$/m, /^- Created:\s*(.+)$/m]),
    status: pick([/^- Current Status:\s*`?([^`\n]+)`?$/m, /^- Status:\s*`?([^`\n]+)`?$/m]),
    scale: pick([/^- Scale:\s*`?([^`\n]+)`?$/m]),
    description: description && description !== '-' ? description : undefined,
    requiredAgents: parseAgents(pick([/^- Required agents:\s*(.+)$/m, /^- \*\*Required Agents:\*\*\s*(.+)$/m])),
    orchestratorId: pick([/^- Orchestrator:\s*`?([^`\n]+)`?$/m]),
  };
}

function collectTaskIds(source: ImportSource, events: Array<Record<string, unknown>>): {
  taskIds: string[];
  skippedTaskIds: string[];
} {
  const supported = new Set<string>();
  const skipped = new Set<string>();

  const consider = (candidate: string | null) => {
    if (!candidate) return;
    if (TASK_ID_RE.test(candidate)) {
      supported.add(candidate);
    } else {
      skipped.add(candidate);
    }
  };

  for (const name of fs.readdirSync(source.tasksDir)) {
    if (name.endsWith('.meta.json')) consider(name.replace(/\.meta\.json$/, ''));
    if (name.endsWith('.json') && !name.endsWith('.meta.json')) consider(name.replace(/\.json$/, ''));
    if (name.endsWith('.md')) consider(name.replace(/\.md$/, ''));
  }

  if (fs.existsSync(source.evidenceDir)) {
    for (const name of fs.readdirSync(source.evidenceDir)) {
      const fullPath = path.join(source.evidenceDir, name);
      if (fs.statSync(fullPath).isDirectory()) consider(name);
    }
  }

  for (const event of events) {
    consider(toNonEmptyString(event.taskId));
  }

  return {
    taskIds: [...supported].sort(),
    skippedTaskIds: [...skipped].sort(),
  };
}

function groupEventsByTaskId(events: Array<Record<string, unknown>>): Map<string, Array<Record<string, unknown>>> {
  const grouped = new Map<string, Array<Record<string, unknown>>>();
  for (const event of events) {
    const taskId = toNonEmptyString(event.taskId);
    if (!taskId) continue;
    grouped.set(taskId, [...(grouped.get(taskId) ?? []), event]);
  }
  return grouped;
}

function latestEventStatus(events: Array<Record<string, unknown>>): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const status = toNonEmptyString(events[index]?.status);
    if (status) return status;
  }
  return null;
}

function latestEventTimestamp(events: Array<Record<string, unknown>>): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const ts = toNonEmptyString(events[index]?.ts);
    if (ts) return ts;
  }
  return null;
}

function statusFromIndex(indexData: Record<string, unknown> | null, taskId: string): string | null {
  if (!indexData || typeof indexData.statusBuckets !== 'object' || !indexData.statusBuckets || Array.isArray(indexData.statusBuckets)) {
    return null;
  }
  const matches = Object.entries(indexData.statusBuckets as Record<string, unknown>)
    .filter(([, rawTaskIds]) => toStringArray(rawTaskIds).includes(taskId))
    .map(([status]) => status);
  if (matches.length > 1) {
    throw new Error(`legacy task ${taskId} appears in multiple status buckets: ${matches.join(', ')}`);
  }
  return matches[0] ?? null;
}

function resolveLegacyStatus(params: {
  taskId: string;
  baseMeta: Record<string, unknown> | null;
  parsedSpec: TaskSpecMetadata;
  events: Array<Record<string, unknown>>;
  sourceIndex: Record<string, unknown> | null;
}): TaskStatus {
  const candidates = [
    toNonEmptyString(params.baseMeta?.status),
    latestEventStatus(params.events),
    statusFromIndex(params.sourceIndex, params.taskId),
    params.parsedSpec.status ?? null,
  ].filter((status): status is string => status !== null);

  if (candidates.length === 0 || candidates.some((status) => !isTaskStatus(status))) {
    throw new Error(`legacy task ${params.taskId} has no unambiguous supported status`);
  }
  const distinct = [...new Set(candidates)];
  if (distinct.length !== 1) {
    throw new Error(`legacy task ${params.taskId} has conflicting current status sources: ${distinct.join(', ')}`);
  }
  const status = distinct[0] as TaskStatus;
  const activeTasks = params.sourceIndex?.activeTasks;
  if (
    status === 'REPORTED'
    && activeTasks
    && typeof activeTasks === 'object'
    && !Array.isArray(activeTasks)
    && params.taskId in activeTasks
  ) {
    throw new Error(`legacy task ${params.taskId} is REPORTED but still indexed as active`);
  }
  return status;
}

function collectRequiredAgents(baseMeta: Record<string, unknown> | null, parsed: TaskSpecMetadata, events: Array<Record<string, unknown>>, evidenceAgents: string[]): string[] {
  const fromMeta = [
    ...toStringArray(baseMeta?.requiredAgents),
    ...toStringArray(baseMeta?.selectedAgents),
    ...toStringArray(baseMeta?.baselineRequiredAgents),
  ];
  if (fromMeta.length > 0) return [...new Set(fromMeta)].sort();
  if (parsed.requiredAgents?.length) return [...new Set(parsed.requiredAgents)].sort();

  const fromEvents = new Set<string>();
  for (const event of events) {
    toStringArray((event.payload as Record<string, unknown> | undefined)?.requiredAgents).forEach((agentId) => fromEvents.add(agentId));
    toStringArray(event.requiredAgents).forEach((agentId) => fromEvents.add(agentId));
    const targetAgent = toNonEmptyString(event.targetAgent);
    if (targetAgent) fromEvents.add(targetAgent);
    const payloadAgent = toNonEmptyString((event.payload as Record<string, unknown> | undefined)?.agentId);
    if (payloadAgent) fromEvents.add(payloadAgent);
    const topAgent = toNonEmptyString(event.agentId);
    if (topAgent) fromEvents.add(topAgent);
  }
  evidenceAgents.forEach((agentId) => fromEvents.add(agentId));

  return [...fromEvents].sort();
}

type LegacyOrchestrator = {
  orchestratorId: string;
  orchestratorSessionKey: string;
  orchestratorSessionId: string;
};

function resolveLegacyOrchestrator(
  taskId: string,
  status: TaskStatus,
  baseMeta: Record<string, unknown> | null,
  events: Array<Record<string, unknown>>,
): Partial<LegacyOrchestrator> {
  const candidates: LegacyOrchestrator[] = [];
  const addCandidate = (agentId: string | null, sessionKey: string | null, sessionId: string | null, source: string) => {
    const present = [agentId, sessionKey, sessionId].filter(Boolean).length;
    if (present === 0) return;
    if (present !== 3) throw new Error(`legacy task ${taskId} has incomplete orchestrator binding in ${source}`);
    candidates.push({
      orchestratorId: agentId!,
      orchestratorSessionKey: sessionKey!,
      orchestratorSessionId: sessionId!,
    });
  };

  addCandidate(
    toNonEmptyString(baseMeta?.orchestratorId),
    toNonEmptyString(baseMeta?.orchestratorSessionKey),
    toNonEmptyString(baseMeta?.orchestratorSessionId),
    'metadata',
  );

  for (const event of events) {
    const eventName = toNonEmptyString(event.event);
    if (eventName !== 'dispatch_started' && eventName !== 'task_started') continue;
    const nested = event.orchestrator && typeof event.orchestrator === 'object' && !Array.isArray(event.orchestrator)
      ? event.orchestrator as Record<string, unknown>
      : null;
    addCandidate(
      toNonEmptyString(nested?.agentId) ?? toNonEmptyString(event.actor),
      toNonEmptyString(nested?.sessionKey) ?? toNonEmptyString(event.sessionKey),
      toNonEmptyString(nested?.sessionId) ?? toNonEmptyString(event.sessionId),
      `event ${eventName}`,
    );
  }

  const unique = new Map(candidates.map((candidate) => [
    `${candidate.orchestratorId}\0${candidate.orchestratorSessionKey}\0${candidate.orchestratorSessionId}`,
    candidate,
  ]));
  if (unique.size > 1) throw new Error(`legacy task ${taskId} has conflicting orchestrator bindings`);
  const resolved = [...unique.values()][0];
  if (!resolved && status !== 'OPEN') {
    throw new Error(`legacy task ${taskId} requires a complete orchestrator binding for status ${status}`);
  }
  return resolved ?? {};
}

function normalizeLegacyUnits(taskId: string, baseMeta: Record<string, unknown> | null): LegacyTaskV1['executionUnits'] {
  const rawUnits = baseMeta?.executionUnits;
  if (rawUnits === undefined) return [];
  if (!Array.isArray(rawUnits)) throw new Error(`legacy task ${taskId} has invalid executionUnits`);
  const ids = new Set<string>();
  return rawUnits.map((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`legacy task ${taskId} has invalid execution unit`);
    const unit = raw as Record<string, unknown>;
    const id = toNonEmptyString(unit.id);
    const status = toNonEmptyString(unit.status) ?? 'OPEN';
    if (!id || ids.has(id) || (status !== 'OPEN' && status !== 'DONE')) {
      throw new Error(`legacy task ${taskId} has ambiguous execution unit state`);
    }
    ids.add(id);
    return {
      id,
      title: toNonEmptyString(unit.title) ?? id,
      owner: toNonEmptyString(unit.owner) ?? '',
      status,
    };
  });
}

function detectQaAgentId(requiredAgents: string[]): string | undefined {
  return requiredAgents.find((agentId) => /(^qa[-_]|-qa$|\bqa\b|quality|test)/i.test(agentId));
}

function normalizeLegacyTask(params: {
  taskId: string;
  baseMeta: Record<string, unknown> | null;
  parsedSpec: TaskSpecMetadata;
  events: Array<Record<string, unknown>>;
  evidenceDir: string;
  sourceIndex: Record<string, unknown> | null;
}): LegacyTaskV1 {
  const { taskId, baseMeta, parsedSpec, events, evidenceDir, sourceIndex } = params;
  const evidenceAgents = fs.existsSync(evidenceDir)
    ? fs.readdirSync(evidenceDir).filter((name) => name.endsWith('.json') && name !== '_merged.json').map((name) => name.replace(/\.json$/, '')).sort()
    : [];
  const requiredAgents = collectRequiredAgents(baseMeta, parsedSpec, events, evidenceAgents);
  const status = resolveLegacyStatus({ taskId, baseMeta, parsedSpec, events, sourceIndex });
  const orchestrator = resolveLegacyOrchestrator(taskId, status, baseMeta, events);

  const title = toNonEmptyString(baseMeta?.title) ?? parsedSpec.title ?? taskId;
  const description = toNonEmptyString(baseMeta?.description) ?? parsedSpec.description ?? title;
  const scale = toNonEmptyString(baseMeta?.scale) ?? parsedSpec.scale ?? 'normal';
  const createdAt = toNonEmptyString(baseMeta?.createdAt) ?? parsedSpec.createdAt ?? latestEventTimestamp(events) ?? nowIso();
  const updatedAt = toNonEmptyString(baseMeta?.updatedAt) ?? latestEventTimestamp(events) ?? createdAt;
  const requestedBy = toNonEmptyString(baseMeta?.requestedBy) ?? parsedSpec.requestedBy ?? undefined;
  const projectDir = toNonEmptyString(baseMeta?.projectDir) ?? toNonEmptyString(baseMeta?.projectPath) ?? undefined;
  const qaAgentId = toNonEmptyString(baseMeta?.qaAgentId) ?? detectQaAgentId(requiredAgents);

  return {
    schemaVersion: 1,
    taskId,
    title,
    description,
    scale,
    status,
    createdAt,
    updatedAt,
    requiredAgents,
    executionUnits: normalizeLegacyUnits(taskId, baseMeta),
    ...(requestedBy ? { requestedBy } : {}),
    ...(projectDir ? { projectDir } : {}),
    ...orchestrator,
    ...(qaAgentId ? { qaAgentId } : {}),
  };
}

type PreparedEvidence = {
  sourceDir: string;
  files: string[];
  merged: Record<string, unknown> | null;
};

function normalizeEvidenceItem(
  raw: Record<string, unknown>,
  sourcePath: string,
  fallbackAgentId?: string,
): Record<string, unknown> {
  const agentId = toNonEmptyString(raw.agentId) ?? fallbackAgentId;
  if (!agentId) throw new ImportValidationError(`invalid legacy evidence item in ${sourcePath}: agentId is required`);
  return {
    agentId,
    unitId: raw.unitId ?? null,
    runId: raw.runId ?? '',
    sessionKey: raw.sessionKey ?? null,
    sessionId: raw.sessionId ?? null,
    transcriptPath: raw.transcriptPath ?? null,
    evidence: raw.evidence ?? {},
  };
}

function buildMergedItemsFromEvidence(evidenceDir: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(evidenceDir)) return [];
  const files = fs.readdirSync(evidenceDir).filter((name) => name.endsWith('.json') && name !== '_merged.json').sort();
  return files.map((fileName) => {
    const filePath = path.join(evidenceDir, fileName);
    const data = readJson(filePath);
    if (!data) throw new ImportValidationError(`legacy evidence disappeared during import preflight: ${filePath}`);
    return normalizeEvidenceItem(data, filePath, fileName.replace(/\.json$/, ''));
  });
}

function normalizeMergedItems(sourceMerged: Record<string, unknown> | null, sourcePath: string): Array<Record<string, unknown>> {
  if (!sourceMerged || sourceMerged.items === undefined) return [];
  if (!Array.isArray(sourceMerged.items)) {
    throw new ImportValidationError(`invalid legacy JSON ${sourcePath}: items must be an array`);
  }
  return sourceMerged.items.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ImportValidationError(`invalid legacy evidence item in ${sourcePath} at index ${index}`);
    }
    return normalizeEvidenceItem(raw as Record<string, unknown>, sourcePath);
  });
}

function prepareTaskEvidence(source: ImportSource, task: LegacyTaskV1): PreparedEvidence | null {
  const sourceDir = path.join(source.evidenceDir, task.taskId);
  if (!fs.existsSync(sourceDir)) return null;

  const files = collectFilesRecursive(sourceDir);
  for (const filePath of files) {
    if (filePath.endsWith('.json')) readJson(filePath);
  }

  const sourceMergedPath = path.join(sourceDir, '_merged.json');
  const sourceMerged = readJson(sourceMergedPath);
  const individualItems = buildMergedItemsFromEvidence(sourceDir);
  const mergedItems = normalizeMergedItems(sourceMerged, sourceMergedPath);
  if (
    individualItems.length > 0
    && sourceMerged?.items !== undefined
    && JSON.stringify(individualItems) !== JSON.stringify(mergedItems)
  ) {
    throw new ImportValidationError(`inconsistent legacy evidence item sets in ${sourceMergedPath}`);
  }

  const items = mergedItems.length > 0 ? mergedItems : individualItems;
  if (!sourceMerged && items.length === 0) return { sourceDir, files, merged: null };

  const presentAgents = [...new Set(items.map((item) => String(item.agentId)))].sort();
  const sourceRequiredAgents = toStringArray(sourceMerged?.requiredAgents);
  const requiredAgents = [...new Set([...task.requiredAgents, ...sourceRequiredAgents])].sort();
  const missingAgents = requiredAgents.filter((agentId) => !presentAgents.includes(agentId));
  const qaAgentId = toNonEmptyString(sourceMerged?.qaAgentId) ?? task.qaAgentId ?? detectQaAgentId(requiredAgents) ?? null;
  const qaPresent = Boolean(qaAgentId && presentAgents.includes(qaAgentId));
  const existingQa = sourceMerged?.qaVerification && typeof sourceMerged.qaVerification === 'object' && !Array.isArray(sourceMerged.qaVerification)
    ? sourceMerged.qaVerification as Record<string, unknown>
    : null;
  const mappings = Array.isArray(existingQa?.mappings) ? existingQa.mappings : [];
  const qaRequired = Boolean(qaAgentId);
  const qaVerification = {
    ...(existingQa ?? {}),
    required: qaRequired,
    mappingCount: mappings.length,
    mappings,
    complete: !qaRequired || qaPresent,
    importedLegacy: true,
  };
  const complete = missingAgents.length === 0 && qaVerification.complete;

  return {
    sourceDir,
    files,
    merged: {
      ...(sourceMerged ?? {}),
      ts: toNonEmptyString(sourceMerged?.ts) ?? task.updatedAt,
      taskId: task.taskId,
      requiredAgents,
      presentAgents,
      missingAgents,
      qaAgentId,
      qaPresent,
      qaVerification,
      complete,
      items,
    },
  };
}

function importTaskEvidence(destination: ZigrixPaths, task: LegacyTaskV1, prepared: PreparedEvidence | null): void {
  if (!prepared) return;
  const destinationDir = path.join(destination.evidenceDir, task.taskId);
  fs.mkdirSync(destinationDir, { recursive: true });

  for (const filePath of prepared.files) {
    if (path.basename(filePath) === '_merged.json') continue;
    const relative = path.relative(prepared.sourceDir, filePath);
    const targetPath = path.join(destinationDir, relative);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.copyFileSync(filePath, targetPath);
  }

  if (prepared.merged) {
    fs.writeFileSync(path.join(destinationDir, '_merged.json'), `${JSON.stringify(prepared.merged, null, 2)}\n`, 'utf8');
  }
}

function normalizeImportedEvent(event: Record<string, unknown>): Record<string, unknown> {
  const { timestamp: _legacyTimestamp, ...rest } = event;
  return {
    ...rest,
    ts: toNonEmptyString(event.ts) ?? nowIso(),
    payload: event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
      ? event.payload
      : {},
  };
}

function writeEventsFile(eventsFile: string, events: Array<Record<string, unknown>>): void {
  const normalized = events.map((event) => normalizeImportedEvent(event));
  fs.writeFileSync(eventsFile, `${normalized.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
}

function writeTaskFiles(paths: ZigrixPaths, task: LegacyTaskV1, sourceMdPath: string | null): void {
  fs.writeFileSync(path.join(paths.tasksDir, `${task.taskId}.meta.json`), `${JSON.stringify(task, null, 2)}\n`, 'utf8');
  const destinationMd = path.join(paths.tasksDir, `${task.taskId}.md`);
  if (sourceMdPath && fs.existsSync(sourceMdPath)) {
    fs.copyFileSync(sourceMdPath, destinationMd);
    return;
  }
  fs.writeFileSync(destinationMd, `# Task Spec\n\n## 0) Task Metadata\n- Task ID: \`${task.taskId}\`\n- Title: ${task.title}\n- Scale: \`${task.scale}\`\n- Status: \`${task.status}\`\n\n## 1) Scope\n${task.description}\n`, 'utf8');
}

function copyPrompts(source: ImportSource, destination: ZigrixPaths): number {
  if (!fs.existsSync(source.promptsDir)) return 0;
  const promptFiles = collectFilesRecursive(source.promptsDir);
  for (const filePath of promptFiles) {
    const relative = path.relative(source.promptsDir, filePath);
    const targetPath = path.join(destination.promptsDir, relative);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.copyFileSync(filePath, targetPath);
  }
  return promptFiles.length;
}

function computeSourceCounts(source: ImportSource, taskIds: string[], events: Array<Record<string, unknown>>): Record<string, number> {
  const evidenceDirs = fs.existsSync(source.evidenceDir)
    ? fs.readdirSync(source.evidenceDir).filter((name) => fs.statSync(path.join(source.evidenceDir, name)).isDirectory() && taskIds.includes(name)).length
    : 0;
  const evidenceJsonFiles = fs.existsSync(source.evidenceDir)
    ? collectFilesRecursive(source.evidenceDir).filter((filePath) => filePath.endsWith('.json'))
    : [];
  const mergedFiles = evidenceJsonFiles.filter((filePath) => path.basename(filePath) === '_merged.json').length;
  const evidenceFiles = evidenceJsonFiles.length - mergedFiles;
  const prompts = fs.existsSync(source.promptsDir) ? collectFilesRecursive(source.promptsDir).length : 0;

  return {
    tasks: taskIds.length,
    evidenceDirs,
    evidenceFiles,
    mergedFiles,
    prompts,
    events: events.length,
  };
}

function computeImportedCounts(paths: ZigrixPaths): Record<string, number> {
  const tasks = fs.readdirSync(paths.tasksDir).filter((name) => name.endsWith('.meta.json')).length;
  const evidenceDirs = fs.existsSync(paths.evidenceDir)
    ? fs.readdirSync(paths.evidenceDir).filter((name) => fs.statSync(path.join(paths.evidenceDir, name)).isDirectory()).length
    : 0;
  const evidenceJsonFiles = fs.existsSync(paths.evidenceDir)
    ? collectFilesRecursive(paths.evidenceDir).filter((filePath) => filePath.endsWith('.json'))
    : [];
  const mergedFiles = evidenceJsonFiles.filter((filePath) => path.basename(filePath) === '_merged.json').length;
  const evidenceFiles = evidenceJsonFiles.length - mergedFiles;
  const prompts = collectFilesRecursive(paths.promptsDir).length;
  const events = collectJsonLines(paths.eventsFile);
  return { tasks, evidenceDirs, evidenceFiles, mergedFiles, prompts, events };
}

type ImportedProjection = {
  index: Array<{ taskId: string; title: string; status: TaskStatus; updatedAt: string }>;
  statusBuckets: Record<TaskStatus, string[]>;
  activeTasks: string[];
};

function buildImportedProjection(tasks: Array<Pick<LegacyTaskV1, 'taskId' | 'title' | 'status' | 'updatedAt'>>): ImportedProjection {
  const index = tasks
    .map((task) => ({ taskId: task.taskId, title: task.title, status: task.status, updatedAt: task.updatedAt }))
    .sort((left, right) => left.taskId.localeCompare(right.taskId));
  const statusBuckets = Object.fromEntries(
    TASK_STATUSES.map((status) => [status, index.filter((task) => task.status === status).map((task) => task.taskId)]),
  ) as Record<TaskStatus, string[]>;
  return {
    index,
    statusBuckets,
    activeTasks: index.filter((task) => task.status !== 'REPORTED').map((task) => task.taskId),
  };
}

function rebuildImportedProjection(paths: ZigrixPaths): ImportedProjection {
  const normalized = fs.readdirSync(paths.tasksDir)
    .filter((name) => name.endsWith('.meta.json'))
    .sort()
    .map((name) => {
      const taskId = name.slice(0, -'.meta.json'.length);
      const filePath = path.join(paths.tasksDir, name);
      const raw = readJson(filePath);
      if (!raw) throw new ImportValidationError(`imported task metadata disappeared before validation: ${filePath}`);
      return normalizeLegacyObject(raw, taskId).snapshot;
    });
  return buildImportedProjection(normalized);
}

function projectionsEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}


function saveImportReport(paths: ZigrixPaths, report: Omit<ImportReport, 'reportPath'>): string {
  fs.mkdirSync(paths.runsDir, { recursive: true });
  const stamp = nowIso().replaceAll(':', '').replace(/\.\d+/, '');
  const reportPath = path.join(paths.runsDir, `migration-import-orchestration-${stamp}.json`);
  fs.writeFileSync(reportPath, `${JSON.stringify({ ...report, reportPath }, null, 2)}\n`, 'utf8');
  return reportPath;
}

export function importOrchestrationState(paths: ZigrixPaths, params: { fromDir: string }): ImportReport {
  const source = resolveImportSource(params.fromDir);
  ensureDestinationEmpty(paths);
  validateLegacyJsonSources(source);
  const sourceEvents = loadEvents(source.eventsFile);
  const sourceIndex = readJson(source.indexFile);
  const { taskIds, skippedTaskIds } = collectTaskIds(source, sourceEvents);
  const eventsByTaskId = groupEventsByTaskId(sourceEvents);
  const synthesizedMetaTasks: string[] = [];
  const warnings: string[] = [];
  const preparedTasks: Array<{
    task: LegacyTaskV1;
    sourceMdPath: string | null;
    evidence: PreparedEvidence | null;
  }> = [];

  for (const skippedTaskId of skippedTaskIds) {
    warnings.push(`unsupported legacy task id skipped from task import: ${skippedTaskId}`);
  }

  for (const taskId of taskIds) {
    const sourceMetaPath = path.join(source.tasksDir, `${taskId}.meta.json`);
    const sourceLegacyJsonPath = path.join(source.tasksDir, `${taskId}.json`);
    const sourceMdPath = path.join(source.tasksDir, `${taskId}.md`);

    const baseMeta = readJson(sourceMetaPath) ?? readJson(sourceLegacyJsonPath);
    if (!baseMeta) synthesizedMetaTasks.push(taskId);

    const parsedSpec = fs.existsSync(sourceMdPath)
      ? parseTaskSpecMarkdown(readText(sourceMdPath) ?? '')
      : {};
    const evidenceDir = path.join(source.evidenceDir, taskId);
    const normalizedTask = normalizeLegacyTask({
      taskId,
      baseMeta,
      parsedSpec,
      events: eventsByTaskId.get(taskId) ?? [],
      evidenceDir,
      sourceIndex,
    });

    normalizeLegacyObject(normalizedTask as unknown as Record<string, unknown>, taskId);
    preparedTasks.push({
      task: normalizedTask,
      sourceMdPath: fs.existsSync(sourceMdPath) ? sourceMdPath : null,
      evidence: prepareTaskEvidence(source, normalizedTask),
    });
  }

  const sourceCounts = computeSourceCounts(source, taskIds, sourceEvents);
  const expectedProjection = buildImportedProjection(preparedTasks.map(({ task }) =>
    normalizeLegacyObject(task as unknown as Record<string, unknown>, task.taskId).snapshot));

  ensureBaseState(paths);

  for (const prepared of preparedTasks) {
    writeTaskFiles(paths, prepared.task, prepared.sourceMdPath);
    importTaskEvidence(paths, prepared.task, prepared.evidence);
  }

  const promptCount = copyPrompts(source, paths);
  writeEventsFile(paths.eventsFile, sourceEvents);
  const rebuiltIndex = rebuildIndex(paths);

  let rebuiltProjection: ImportedProjection | null = null;
  let normalizationError: string | null = null;
  try {
    rebuiltProjection = rebuildImportedProjection(paths);
  } catch (error) {
    normalizationError = error instanceof Error ? error.message : String(error);
  }

  const canonicalIndex = rebuiltProjection !== null && projectionsEqual(expectedProjection.index, rebuiltProjection.index);
  const statusBuckets = rebuiltProjection !== null && projectionsEqual(expectedProjection.statusBuckets, rebuiltProjection.statusBuckets);
  const activeTasks = rebuiltProjection !== null && projectionsEqual(expectedProjection.activeTasks, rebuiltProjection.activeTasks);
  const rebuiltIndexReadable = rebuiltIndex.schemaVersion === 2 && Array.isArray(rebuiltIndex.tasks);
  const stateCheck = {
    ok: canonicalIndex && statusBuckets && activeTasks && rebuiltIndexReadable && normalizationError === null,
    mode: 'legacy-v1-preflight',
    normalizableTaskCount: rebuiltProjection?.index.length ?? 0,
    canonicalIndex,
    statusBuckets,
    activeTasks,
    rebuiltIndexReadable,
    ...(normalizationError ? { normalizationError } : {}),
  };

  const importedCounts = computeImportedCounts(paths);
  const parity = {
    tasks: sourceCounts.tasks === importedCounts.tasks,
    evidenceDirs: sourceCounts.evidenceDirs === importedCounts.evidenceDirs,
    evidenceFiles: sourceCounts.evidenceFiles === importedCounts.evidenceFiles,
    mergedFiles: importedCounts.mergedFiles >= sourceCounts.mergedFiles,
    prompts: sourceCounts.prompts === importedCounts.prompts,
    events: sourceCounts.events === importedCounts.events,
    statusBuckets,
    activeTasks,
  };

  if (promptCount !== sourceCounts.prompts) {
    warnings.push(`prompt copy count mismatch: expected ${sourceCounts.prompts}, got ${promptCount}`);
  }
  if (importedCounts.mergedFiles !== sourceCounts.mergedFiles) {
    warnings.push(`merged evidence file count changed during import: source=${sourceCounts.mergedFiles}, imported=${importedCounts.mergedFiles}`);
  }
  warnings.push('imported task metadata remains schemaVersion 1 and will be normalized by the first typed task command');

  const reportWithoutPath: Omit<ImportReport, 'reportPath'> = {
    ok: Object.values(parity).every(Boolean) && stateCheck.ok,
    action: 'migrate.import-orchestration',
    fromDir: source.baseDir,
    destinationBaseDir: paths.baseDir,
    importedTaskIds: taskIds,
    synthesizedMetaTasks,
    skippedTaskIds,
    counts: {
      source: sourceCounts,
      imported: importedCounts,
    },
    parity,
    stateCheck,
    warnings,
  };

  const reportPath = saveImportReport(paths, reportWithoutPath);
  return { ...reportWithoutPath, reportPath };
}
