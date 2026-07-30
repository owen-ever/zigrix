import fs from 'node:fs';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import path from 'node:path';

import {
  getCanonicalConfigHome,
  readCanonicalConfigSnapshot,
  toAbsolute,
} from './zigrix-config';
import { supervisorClient } from './supervisor-client';
import type { ZigrixRoomConversationData } from '@/types/dashboard';


type ZigrixConfigSnapshot = {
  paths?: {
    baseDir?: string;
    tasksDir?: string;
    evidenceDir?: string;
    promptsDir?: string;
    eventsFile?: string;
    indexFile?: string;
    runsDir?: string;
    rulesDir?: string;
  };
  agents?: unknown;
};

function readZigrixConfigSnapshot(zigrixHome: string): ZigrixConfigSnapshot | null {
  return readCanonicalConfigSnapshot<ZigrixConfigSnapshot>(zigrixHome);
}

function resolveZigrixStatePaths(zigrixHome: string, snapshot: ZigrixConfigSnapshot | null): {
  baseDir: string;
  indexPath: string;
  eventsPath: string;
  specsDir: string;
  evidenceDir: string;
} {
  const baseDir = snapshot?.paths?.baseDir
    ? toAbsolute(String(snapshot.paths.baseDir), zigrixHome)
    : zigrixHome;

  const indexPath = snapshot?.paths?.indexFile
    ? toAbsolute(String(snapshot.paths.indexFile), baseDir)
    : path.join(baseDir, 'index.json');
  const eventsPath = snapshot?.paths?.eventsFile
    ? toAbsolute(String(snapshot.paths.eventsFile), baseDir)
    : path.join(baseDir, 'tasks.jsonl');
  const specsDir = snapshot?.paths?.tasksDir
    ? toAbsolute(String(snapshot.paths.tasksDir), baseDir)
    : path.join(baseDir, 'tasks');
  const evidenceDir = snapshot?.paths?.evidenceDir
    ? toAbsolute(String(snapshot.paths.evidenceDir), baseDir)
    : path.join(baseDir, 'evidence');

  return { baseDir, indexPath, eventsPath, specsDir, evidenceDir };
}


// ─── Types ────────────────────────────────────────────────────────────────────

type LooseRecord = Record<string, unknown>;

type ZigrixEvent = {
  ts?: string;
  taskId?: string;
  event?: string;
  action?: string;
  status?: string;
  scale?: string;
  actor?: string;
  agentId?: string;
  targetAgent?: string;
  title?: string;
  sessionKey?: string;
  runId?: string;
  sessionId?: string;
  phase?: string;
  workPackage?: string;
  unitId?: string;
  projectKey?: string;
  payload?: LooseRecord;
  orchestrator?: { agentId?: string };
  workers?: Array<{ agentId?: string }>;
  [key: string]: unknown;
};

export type ZigrixTaskHistoryRow = {
  taskId: string;
  ts: string | null;
  event: string | null;
  status: string | null;
  scale: string | null;
  title: string | null;
  actor: string | null;
};

export type ZigrixOverviewData = {
  generatedAt: string;
  updatedAt: string | null;
  bucketCounts: Record<string, number>;
  statusBuckets: Record<string, unknown[]>;
  activeTasks: Array<{
    taskId: string;
    status: string | null;
    updatedAt: string | null;
    scale: string | null;
    title: string | null;
  }>;
  recentEvents: Array<{
    ts?: string;
    event?: string;
    taskId?: string;
    status?: string;
    actor?: string;
    agentId?: string;
    targetAgent?: string;
    title?: string;
  }>;
  taskHistory: ZigrixTaskHistoryRow[];
};

export type ZigrixTaskDetailData = {
  generatedAt: string;
  task: {
    taskId: string;
    status: string | null;
    scale: string | null;
    title: string | null;
    updatedAt: string | null;
    latestEvent: string | null;
    events: ZigrixEvent[];
  };
  spec: {
    exists: boolean;
    path: string;
    metadata: Record<string, string>;
    nextAction: string | null;
    resumeHint: string | null;
    preview?: string;
  };
  meta: {
    exists: boolean;
    path: string;
    data: LooseRecord;
  };
  evidence: {
    exists: boolean;
    path: string;
    agents: Array<{
      file: string;
      path: string;
      agentId: string;
      runId: string | null;
      sessionKey: string | null;
      sessionId: string | null;
      ts: string | null;
    }>;
    merged: (LooseRecord & { path?: string }) | null;
  };
};

type TaskCliInvoker = (args: string[]) => Promise<LooseRecord>;

// ─── Utilities ────────────────────────────────────────────────────────────────

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function safeReadText(filePath: string): string {
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch (error) {
    if (isEnoent(error)) return '';
    throw error;
  }
}

function readJson(filePath: string, fallback: LooseRecord = {}): LooseRecord {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch (error) {
    if (isEnoent(error)) return fallback;
    throw error;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!isObject(parsed)) throw new Error(`Expected JSON object in ${filePath}`);
  return parsed;
}

function readJsonl(filePath: string): ZigrixEvent[] {
  const raw = safeReadText(filePath);
  if (!raw) return [];
  if (!raw.endsWith('\n')) throw new Error(`Audit has torn trailing bytes: ${filePath}`);

  const rows: ZigrixEvent[] = [];
  const lines = raw.split(/\r?\n/);
  for (let index = 0; index < lines.length - 1; index++) {
    const line = lines[index];
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      throw new Error(`Malformed audit row ${index + 1}: ${filePath}`);
    }
    if (!isObject(parsed)) throw new Error(`Malformed audit row ${index + 1}: ${filePath}`);
    rows.push(normalizeEvent(parsed));
  }
  return rows;
}

function sortByTsDesc<T extends { ts?: string }>(rows: T[]): T[] {
  return rows
    .map((row, idx) => ({ row, idx }))
    .sort((a, b) => {
      const tsA = Date.parse(a.row.ts || '');
      const tsB = Date.parse(b.row.ts || '');
      const tsCmp = (isNaN(tsB) ? 0 : tsB) - (isNaN(tsA) ? 0 : tsA);
      if (tsCmp !== 0) return tsCmp;
      return b.idx - a.idx;
    })
    .map((item) => item.row);
}

function isObject(value: unknown): value is LooseRecord {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function toNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toIsoFromUnknownTimestamp(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const asNumber = Number(trimmed);
    if (Number.isFinite(asNumber)) return new Date(asNumber).toISOString();
    const asDate = Date.parse(trimmed);
    if (Number.isFinite(asDate)) return new Date(asDate).toISOString();
  }
  return null;
}

function normalizeEvent(raw: LooseRecord): ZigrixEvent {
  const payload = isObject(raw.payload) ? raw.payload : {};
  const principal = isObject(raw.principal) ? raw.principal : {};
  const ts =
    toNonEmptyString(raw.ts) ??
    toNonEmptyString(raw.at) ??
    toIsoFromUnknownTimestamp(raw.timestamp) ??
    undefined;
  const event =
    toNonEmptyString(raw.event) ??
    toNonEmptyString(raw.action) ??
    toNonEmptyString(raw.command) ??
    undefined;
  const sessionKey =
    toNonEmptyString(raw.sessionKey) ??
    toNonEmptyString(raw.session_key) ??
    toNonEmptyString(raw.childSessionKey) ??
    toNonEmptyString(payload.sessionKey) ??
    toNonEmptyString(principal.sessionKey) ??
    undefined;
  const sessionId =
    toNonEmptyString(raw.sessionId) ??
    toNonEmptyString(payload.sessionId) ??
    toNonEmptyString(principal.sessionId) ??
    undefined;
  const runId =
    toNonEmptyString(raw.runId) ??
    toNonEmptyString(raw.run_id) ??
    toNonEmptyString(payload.runId) ??
    toNonEmptyString(principal.runId) ??
    undefined;
  const agentId =
    toNonEmptyString(raw.agentId) ??
    toNonEmptyString(payload.agentId) ??
    toNonEmptyString(principal.agentId) ??
    undefined;
  return {
    ...(payload as ZigrixEvent),
    ...(raw as ZigrixEvent),
    ts,
    event,
    action: event,
    sessionKey,
    sessionId,
    runId,
    agentId,
    actor: toNonEmptyString(raw.actor) ?? agentId ?? toNonEmptyString(principal.kind) ?? undefined,
    status: toNonEmptyString(raw.status) ?? toNonEmptyString(payload.status) ?? undefined,
    payload,
  };
}


// ─── Task status inference ────────────────────────────────────────────────────

function toTaskHistoryStatusEvent(event: ZigrixEvent): string | null {
  const eventName = String(event.event || event.action || '').toUpperCase();
  if (eventName === 'TASK_CREATED' || eventName === 'CREATE_TASK') return 'OPEN';
  if (eventName === 'TASK_STARTED' || eventName === 'START') return 'IN_PROGRESS';
  if (eventName === 'REPORTED' || eventName === 'REPORT') return 'REPORTED';
  if (eventName === 'BLOCKED' || eventName === 'BLOCK') return 'BLOCKED';
  if (
    eventName === 'EVIDENCE_MERGED' &&
    String(event.status || '').toUpperCase() === 'DONE_PENDING_REPORT'
  ) {
    return 'DONE_PENDING_REPORT';
  }
  if (eventName === 'FINALIZE') return 'DONE_PENDING_REPORT';
  if (eventName === 'RESUME') return 'IN_PROGRESS';
  return null;
}

function inferTaskStatus(events: ZigrixEvent[]): string | null {
  const sorted = sortByTsDesc(events);

  for (const event of sorted) {
    const inferred = toTaskHistoryStatusEvent(event);
    if (inferred) return inferred;

    const eventName = String(event.event || event.action || '');
    if (
      ['worker_dispatched', 'worker_started', 'worker_done', 'worker_skipped', 'evidence_collected'].includes(
        eventName,
      )
    ) {
      continue;
    }

    const directStatus = toNonEmptyString(event.status);
    if (directStatus) return directStatus;
  }

  return null;
}

// ─── Task status: meta.json SoT ───────────────────────────────────────────────

function resolveTaskStatus(taskId: string, events: ZigrixEvent[], specsDir: string): string | null {
  const metaPath = path.join(specsDir, `${taskId}.meta.json`);
  const meta = readJson(metaPath, {});
  const metaStatus = toNonEmptyString(meta.status);
  if (metaStatus) return metaStatus;

  const taskEvents = events.filter((e) => e.taskId === taskId);
  return inferTaskStatus(taskEvents);
}

function resolveTaskDisplayFields(
  taskId: string,
  taskEvents: ZigrixEvent[],
  specsDir: string,
): { scale: string | null; title: string | null } {
  const metaPath = path.join(specsDir, `${taskId}.meta.json`);
  const meta = readJson(metaPath, {});

  const metaScale = toNonEmptyString(meta.scale);
  const metaTitle = toNonEmptyString(meta.title);

  let eventScale: string | null = null;
  let eventTitle: string | null = null;

  for (const event of taskEvents) {
    const payload = isObject(event.payload) ? event.payload : null;
    const scale = toNonEmptyString(event.scale) || toNonEmptyString(payload?.scale);
    const title = toNonEmptyString(event.title) || toNonEmptyString(payload?.title);
    if (scale) eventScale = scale;
    if (title) eventTitle = title;
  }

  return {
    scale: metaScale || eventScale,
    title: metaTitle || eventTitle,
  };
}

// ─── Index ───────────────────────────────────────────────────────────────────

function readIndex(filePath: string): LooseRecord {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch (error) {
    if (isEnoent(error)) return {};
    throw error;
  }
  const index = JSON.parse(raw) as unknown;
  if (!isObject(index)) throw new Error(`Invalid task index envelope: ${filePath}`);
  if (index.schemaVersion === 2) {
    if (!Array.isArray(index.tasks)) throw new Error(`Invalid task index envelope: ${filePath}`);
    return index;
  }
  if (!isObject(index.statusBuckets) || !isObject(index.activeTasks) || !Array.isArray(index.recentEvents)) {
    throw new Error(`Invalid task index envelope: ${filePath}`);
  }
  return index;
}

function normalizeIndex(index: LooseRecord = {}): {
  updatedAt: string | null;
  statusBuckets: Record<string, unknown[]>;
  activeTasks: LooseRecord;
  recentEvents: unknown[];
} {
  const baseBuckets: Record<string, unknown[]> = {
    OPEN: [],
    IN_PROGRESS: [],
    BLOCKED: [],
    DONE_PENDING_REPORT: [],
    REPORTED: [],
  };
  if (index.schemaVersion === 2 && Array.isArray(index.tasks)) {
    const tasks = index.tasks.filter((item): item is LooseRecord => isObject(item));
    const statusBuckets: Record<string, unknown[]> = { ...baseBuckets };
    const activeTasks: LooseRecord = {};
    for (const task of tasks) {
      const taskId = toNonEmptyString(task.taskId);
      const status = toNonEmptyString(task.status);
      if (!taskId || !status) continue;
      (statusBuckets[status] ??= []).push(task);
      if (status !== 'REPORTED') activeTasks[taskId] = task;
    }
    return {
      updatedAt: toNonEmptyString(index.generatedAt),
      statusBuckets,
      activeTasks,
      recentEvents: [],
    };
  }

  const rawBuckets = isObject(index.statusBuckets) ? index.statusBuckets : {};
  const statusBuckets: Record<string, unknown[]> = { ...baseBuckets };
  for (const [key, value] of Object.entries(rawBuckets)) {
    statusBuckets[key] = Array.isArray(value) ? value : [];
  }
  return {
    updatedAt: typeof index.updatedAt === 'string' ? index.updatedAt : null,
    statusBuckets,
    activeTasks: isObject(index.activeTasks) ? index.activeTasks : {},
    recentEvents: Array.isArray(index.recentEvents) ? index.recentEvents : [],
  };
}

// ─── Task Snapshot ────────────────────────────────────────────────────────────

function buildTaskSnapshot(
  taskId: string,
  events: ZigrixEvent[],
  specsDir: string,
  options?: { eventLimit?: number | null },
): {
  taskId: string;
  status: string | null;
  scale: string | null;
  title: string | null;
  updatedAt: string | null;
  latestEvent: string | null;
  events: ZigrixEvent[];
} {
  const taskEvents = events.filter((e) => e.taskId === taskId);

  let latest: (ZigrixEvent & { __idx: number }) | null = null;

  for (let i = 0; i < taskEvents.length; i++) {
    const candidate = taskEvents[i];
    const candidateTs = String(candidate.ts || '');
    const latestTs = String(latest?.ts || '');

    if (!latest || candidateTs > latestTs || (candidateTs === latestTs && i >= latest.__idx)) {
      latest = { ...candidate, __idx: i };
    }
  }

  const display = resolveTaskDisplayFields(taskId, taskEvents, specsDir);

  const indices = taskEvents.map((_, i) => i);
  indices.sort((a, b) => {
    const tsCmp = String(taskEvents[b].ts || '').localeCompare(String(taskEvents[a].ts || ''));
    if (tsCmp !== 0) return tsCmp;
    return b - a;
  });
  const sortedEvents = indices.map((i) => taskEvents[i]);
  const eventLimit = options?.eventLimit;
  const selectedEvents =
    typeof eventLimit === 'number' && Number.isFinite(eventLimit) && eventLimit >= 0
      ? sortedEvents.slice(0, eventLimit)
      : sortedEvents;

  return {
    taskId,
    status: resolveTaskStatus(taskId, events, specsDir),
    scale: display.scale || latest?.scale || null,
    title: display.title || latest?.title || null,
    updatedAt: latest?.ts || null,
    latestEvent: latest?.event || null,
    events: selectedEvents,
  };
}

// ─── Task History ─────────────────────────────────────────────────────────────

function buildTaskHistory(events: ZigrixEvent[], specsDir: string): ZigrixTaskHistoryRow[] {
  const tasks = new Map<string, ZigrixTaskHistoryRow>();
  const sorted = sortByTsDesc(events);

  for (const event of sorted) {
    const taskId = event.taskId;
    if (!taskId || tasks.has(taskId)) continue;

    const taskEvents = events.filter((candidate) => candidate.taskId === taskId);
    const display = resolveTaskDisplayFields(taskId, taskEvents, specsDir);

    tasks.set(taskId, {
      taskId,
      ts: event.ts || null,
      event: event.event || event.action || null,
      status: resolveTaskStatus(taskId, events, specsDir),
      scale: display.scale || null,
      title: display.title || null,
      actor: event.actor || event.agentId || null,
    });
  }

  return Array.from(tasks.values());
}

// ─── Spec Parsing ────────────────────────────────────────────────────────────

function parseSpecSummary(
  taskId: string,
  specsDir: string,
): ZigrixTaskDetailData['spec'] {
  const specPath = path.join(specsDir, `${taskId}.md`);
  const raw = safeReadText(specPath);
  const meta = readJson(path.join(specsDir, `${taskId}.meta.json`), {});
  const lines = raw ? raw.split(/\r?\n/) : [];

  const metadata: Record<string, string> = {};
  const metadataFromMeta: Array<[string, unknown]> = [
    ['taskId', meta.taskId],
    ['title', meta.title],
    ['scale', meta.scale],
    ['requestedBy', meta.requestedBy],
    ['createdAt', meta.createdAt],
    ['projectKey', meta.projectKey],
    ['projectDir', meta.projectDir],
    ['projectPath', meta.projectPath],
  ];

  for (const [key, value] of metadataFromMeta) {
    const normalized = toNonEmptyString(value);
    if (normalized) metadata[key] = normalized;
  }

  let fenceLen = 0;
  for (const line of lines) {
    const fenceMatch = line.match(/^(`{3,})/);
    if (fenceMatch) {
      if (fenceLen === 0) fenceLen = fenceMatch[1].length;
      else if (fenceMatch[1].length >= fenceLen) fenceLen = 0;
      continue;
    }
    if (fenceLen > 0) continue;
    const matched = line.match(/^-\s+([^:]+):\s*(.+)$/);
    if (!matched) continue;
    const key = matched[1].trim();
    if (!(key in metadata)) metadata[key] = matched[2].trim();
  }

  const nextActionLine = lines.find((line) => line.trim().startsWith('- Next Action:'));
  const resumeHintLine = lines.find((line) => line.trim().startsWith('- Resume Hint'));
  const nextActionFromMeta = toNonEmptyString(meta.nextAction);
  const resumeHintFromMeta = toNonEmptyString(meta.resumeHint);
  const hasSpecLikeData =
    Boolean(raw) ||
    Object.keys(metadata).length > 0 ||
    Boolean(nextActionFromMeta) ||
    Boolean(resumeHintFromMeta);

  return {
    exists: hasSpecLikeData,
    path: specPath,
    metadata,
    nextAction:
      nextActionFromMeta ||
      (nextActionLine ? nextActionLine.split(':').slice(1).join(':').trim() : null),
    resumeHint:
      resumeHintFromMeta ||
      (resumeHintLine ? resumeHintLine.split(':').slice(1).join(':').trim() : null),
    preview: raw ? lines.slice(0, 80).join('\n') : undefined,
  };
}

function adaptCanonicalTaskMeta(meta: LooseRecord, taskEvents: ZigrixEvent[]): LooseRecord {
  if (meta.schemaVersion !== 2) return meta;

  const orchestrator = isObject(meta.orchestrator) ? meta.orchestrator : {};
  const units = Array.isArray(meta.units)
    ? meta.units.filter((item): item is LooseRecord => isObject(item))
    : [];
  const workerSessions: LooseRecord = {};
  const executionUnits = units.map((unit) => {
    const assignments = Array.isArray(unit.assignments)
      ? unit.assignments.filter((item): item is LooseRecord => isObject(item))
      : [];
    const currentEpoch = Number(unit.currentAssignmentEpoch);
    const current = assignments.find((assignment) => Number(assignment.epoch) === currentEpoch);
    for (const assignment of assignments) {
      const agentId = toNonEmptyString(assignment.agentId);
      const sessionKey = toNonEmptyString(assignment.sessionKey);
      if (!agentId || !sessionKey) continue;
      workerSessions[agentId] = {
        unitId: unit.id,
        assignmentEpoch: assignment.epoch,
        state: assignment.state,
        sessionKey,
        sessionId: toNonEmptyString(assignment.sessionId),
        runId: toNonEmptyString(assignment.runId),
      };
    }
    const submissions = Array.isArray(unit.submissions)
      ? unit.submissions.filter((item): item is LooseRecord => isObject(item))
      : [];
    return {
      unitId: unit.id,
      title: unit.title,
      status: unit.state,
      owner: unit.owner,
      workerAgent: current ? current.agentId : null,
      assignmentEpoch: current ? current.epoch : null,
      assignments,
      submissions,
      acceptedSubmissionId: unit.acceptedSubmissionId ?? null,
      workPackages: submissions.map((submission) => {
        const decision = isObject(submission.decision) ? submission.decision.kind : null;
        return {
          name: submission.id,
          status: decision === 'APPROVED' ? 'DONE' : decision || 'SUBMITTED',
        };
      }),
    };
  });

  const requests = new Map<string, LooseRecord>();
  const storedRequests = Array.isArray(meta.requests)
    ? meta.requests.filter((item): item is LooseRecord => isObject(item))
    : [];
  for (const request of storedRequests) {
    const requestId = toNonEmptyString(request.requestId);
    if (requestId) requests.set(requestId, { ...request });
  }
  for (const event of taskEvents) {
    const command = String(event.event || event.action || '').toUpperCase();
    const requestId = toNonEmptyString(event.requestId) ??
      (isObject(event.payload) ? toNonEmptyString(event.payload.requestId) : null);
    if (!requestId) continue;
    if (command === 'BLOCK_REQUEST' || command === 'STALE_DETECTED') {
      requests.set(requestId, {
        requestId,
        kind: command,
        createdAt: event.ts ?? null,
        reason: event.reason ?? event.payload?.reason ?? null,
        diagnostic: event.diagnostic ?? event.payload?.diagnostic ?? null,
      });
    } else if (
      command === 'ACK_BLOCK_REQUEST' ||
      command === 'REJECT_BLOCK_REQUEST' ||
      command === 'BLOCK'
    ) {
      const request = requests.get(requestId);
      if (request) {
        request.resolvedAt = event.ts ?? null;
        request.resolution = command === 'REJECT_BLOCK_REQUEST' ? 'REJECTED' : 'ACKNOWLEDGED';
        request.resolutionCommandId = event.commandId ?? null;
      }
    }
  }
  const canonicalRequests = [...requests.values()];

  return {
    ...meta,
    orchestratorId: toNonEmptyString(orchestrator.agentId),
    orchestratorSessionKey: toNonEmptyString(orchestrator.sessionKey),
    orchestratorSessionId: toNonEmptyString(orchestrator.sessionId),
    orchestratorBindingEpoch: orchestrator.bindingEpoch ?? null,
    executionUnits,
    workerSessions,
    requests: canonicalRequests,
    unresolvedRequests: canonicalRequests.filter((request) => !request.resolution),
  };
}

function parseMetaSummary(
  taskId: string,
  specsDir: string,
  events: ZigrixEvent[] = [],
): ZigrixTaskDetailData['meta'] {
  const metaPath = path.join(specsDir, `${taskId}.meta.json`);
  const data = adaptCanonicalTaskMeta(
    readJson(metaPath, {}),
    events.filter((event) => event.taskId === taskId),
  );
  return {
    exists: fs.existsSync(metaPath),
    path: metaPath,
    data,
  };
}

// ─── Evidence ────────────────────────────────────────────────────────────────

function parseEvidenceSummary(
  taskId: string,
  evidenceDir: string,
): ZigrixTaskDetailData['evidence'] {
  const taskDir = path.join(evidenceDir, taskId);

  if (!fs.existsSync(taskDir)) {
    return { exists: false, path: taskDir, agents: [], merged: null };
  }

  const files = fs.readdirSync(taskDir).filter((f) => f.endsWith('.json'));
  const agents: ZigrixTaskDetailData['evidence']['agents'] = [];
  let merged: (LooseRecord & { path?: string }) | null = null;

  for (const file of files) {
    const fullPath = path.join(taskDir, file);
    const data = readJson(fullPath, {});

    if (file === '_merged.json') {
      merged = { ...data, path: fullPath };
      continue;
    }

    agents.push({
      file,
      path: fullPath,
      agentId: typeof data.agentId === 'string' ? data.agentId : file.replace(/\.json$/, ''),
      runId: typeof data.runId === 'string' ? data.runId : null,
      sessionKey: typeof data.sessionKey === 'string' ? data.sessionKey : null,
      sessionId: typeof data.sessionId === 'string' ? data.sessionId : null,
      ts: typeof data.ts === 'string' ? data.ts : null,
    });
  }

  if (merged) {
    const presentAgents = Array.isArray(merged.presentAgents)
      ? merged.presentAgents.map(toNonEmptyString).filter((agentId): agentId is string => Boolean(agentId))
      : [];
    const items = Array.isArray(merged.items)
      ? merged.items.filter((item): item is LooseRecord => isObject(item))
      : [];
    for (const agentId of presentAgents) {
      if (agents.some((agent) => agent.agentId === agentId)) continue;
      const item = items.find((candidate) => toNonEmptyString(candidate.agentId) === agentId);
      const artifactPath = item ? toNonEmptyString(item.artifactPath) : null;
      agents.push({
        file: artifactPath || '_merged.json',
        path: artifactPath ? path.join(evidenceDir, artifactPath) : merged.path || taskDir,
        agentId,
        runId: null,
        sessionKey: null,
        sessionId: null,
        ts: toNonEmptyString(merged.derivedAt),
      });
    }
  }

  return {
    exists: true,
    path: taskDir,
    agents: agents.sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || ''))),
    merged,
  };
}


// ─── createStoreError ─────────────────────────────────────────────────────────

function createStoreError(code: string, message: string): Error & { code?: string } {
  const err = new Error(message) as Error & { code?: string };
  err.code = code;
  return err;
}
function resolvePackagedCliEntry(explicitEntry?: string): string {
  const launcher = process.argv[1] ? path.resolve(process.argv[1]) : '';
  const configured = explicitEntry || process.env.ZIGRIX_CLI_ENTRY;
  const candidate = configured
    ? path.resolve(configured)
    : path.basename(launcher) === 'index.js' && path.basename(path.dirname(launcher)) === 'dist'
      ? launcher
      : path.resolve(path.dirname(launcher), '..', 'index.js');

  let realEntry: string;
  try {
    realEntry = fs.realpathSync(candidate);
  } catch {
    throw createStoreError('cli_entry_invalid', `Packaged zigrix CLI entry does not exist: ${candidate}`);
  }
  const distDir = path.dirname(realEntry);
  if (path.basename(realEntry) !== 'index.js' || path.basename(distDir) !== 'dist') {
    throw createStoreError(
      'cli_entry_invalid',
      `Packaged zigrix CLI entry must resolve to dist/index.js: ${realEntry}`,
    );
  }

  let realLauncher: string;
  try {
    realLauncher = fs.realpathSync(launcher);
  } catch {
    throw createStoreError('cli_entry_invalid', `Dashboard launcher does not exist: ${launcher}`);
  }
  const dashboardRoot = path.join(distDir, 'dashboard');
  if (realLauncher !== realEntry && !realLauncher.startsWith(`${dashboardRoot}${path.sep}`)) {
    throw createStoreError(
      'cli_entry_invalid',
      'Dashboard launcher and packaged CLI entry are not in the same package layout',
    );
  }
  return realEntry;
}

function buildTaskCliInvoker(params: {
  cliEntryPath?: string;
  zigrixHome: string;
}): TaskCliInvoker {
  let resolvedEntry: string | null = null;
  return (args) => new Promise((resolve, reject) => {
    try {
      resolvedEntry ??= resolvePackagedCliEntry(params.cliEntryPath);
    } catch (error) {
      reject(error);
      return;
    }
    const cliEntry = resolvedEntry;
    if (!cliEntry) {
      reject(createStoreError('cli_entry_invalid', 'Packaged zigrix CLI entry was not resolved'));
      return;
    }
    execFile(
      process.execPath,
      [cliEntry, ...args],
      {
        encoding: 'utf8',
        env: { ...process.env, HOME: path.dirname(params.zigrixHome) },
      },
      (error, stdout) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(stdout.trim()) as unknown;
        } catch {
          reject(createStoreError('cli_invalid_response', 'zigrix task CLI returned invalid JSON'));
          return;
        }

        if (!isObject(parsed)) {
          reject(createStoreError('cli_invalid_response', 'zigrix task CLI returned a non-object response'));
          return;
        }
        if (error || parsed.ok !== true) {
          const errorBody = isObject(parsed.error) ? parsed.error : {};
          const code = toNonEmptyString(errorBody.code) ?? 'cli_command_failed';
          const message = toNonEmptyString(errorBody.message) ?? `zigrix task CLI failed: ${code}`;
          reject(createStoreError(code, message));
          return;
        }
        resolve(parsed);
      },
    );
  });
}

// ─── Factory ──────────────────────────────────────────────────────────────────

export function createZigrixStore(options?: {
  zigrixHome?: string;
  taskCliEntryPath?: string;
  invokeTaskCli?: TaskCliInvoker;
}) {
  const zigrixHome = options?.zigrixHome || getCanonicalConfigHome();
  const zigrixConfig = readZigrixConfigSnapshot(zigrixHome);
  const statePaths = resolveZigrixStatePaths(zigrixHome, zigrixConfig);
  const paths = {
    zigrixHome: statePaths.baseDir,
    indexPath: statePaths.indexPath,
    eventsPath: statePaths.eventsPath,
    specsDir: statePaths.specsDir,
    evidenceDir: statePaths.evidenceDir,
  };
  const invokeTaskCli = options?.invokeTaskCli || buildTaskCliInvoker({
    cliEntryPath: options?.taskCliEntryPath,
    zigrixHome,
  });

  function loadOverview(): ZigrixOverviewData {
    const index = normalizeIndex(readIndex(paths.indexPath));
    const events = readJsonl(paths.eventsPath);

    const bucketCounts = Object.fromEntries(
      Object.entries(index.statusBuckets).map(([status, rows]) => [
        status,
        Array.isArray(rows) ? rows.length : 0,
      ]),
    );

    const activeTasks = Object.entries(index.activeTasks).map(([taskId, taskRaw]) => {
      const task = isObject(taskRaw) ? taskRaw : {};
      const snapshot = buildTaskSnapshot(taskId, events, paths.specsDir, { eventLimit: 50 });
      return {
        taskId,
        status: typeof task.status === 'string' ? task.status : snapshot.status,
        updatedAt: typeof task.updatedAt === 'string' ? task.updatedAt : snapshot.updatedAt,
        scale: snapshot.scale,
        title: snapshot.title,
      };
    });

    const recentEvents = sortByTsDesc(events)
      .slice(0, 30)
      .map((e) => ({
        ts: e.ts,
        event: e.event || e.action,
        taskId: e.taskId,
        status: e.status,
        actor: e.actor || e.agentId,
        agentId: e.agentId,
        targetAgent: e.targetAgent || e.agentId,
        title: e.title,
      }));
    const taskHistory = buildTaskHistory(events, paths.specsDir);

    return {
      generatedAt: new Date().toISOString(),
      updatedAt: index.updatedAt,
      bucketCounts,
      statusBuckets: index.statusBuckets,
      activeTasks: activeTasks.sort((a, b) =>
        String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')),
      ),
      recentEvents,
      taskHistory,
    };
  }

  function loadTaskDetail(taskId: string): ZigrixTaskDetailData {
    const events = readJsonl(paths.eventsPath);
    const snapshot = buildTaskSnapshot(taskId, events, paths.specsDir, { eventLimit: null });
    const spec = parseSpecSummary(taskId, paths.specsDir);
    const meta = parseMetaSummary(taskId, paths.specsDir, events);
    const evidence = parseEvidenceSummary(taskId, paths.evidenceDir);

    return {
      generatedAt: new Date().toISOString(),
      task: snapshot,
      spec,
      meta,
      evidence,
    };
  }

  async function loadTaskConversation(taskId: string): Promise<ZigrixRoomConversationData> {
    const roomSummary = await supervisorClient.listRooms({ taskId });
    if (roomSummary.truncated) {
      throw createStoreError('supervisor_truncated', 'Native supervisor room.list response was truncated');
    }
    const rooms = await Promise.all(
      roomSummary.rows
        .sort((a, b) => a.roomId.localeCompare(b.roomId))
        .map(({ roomId }) => supervisorClient.projectRoom({ roomId })),
    );

    return {
      generatedAt: new Date().toISOString(),
      taskId,
      rooms,
    };
  }

  async function getTaskRoomSignature(taskId: string): Promise<string> {
    const roomSummary = await supervisorClient.listRooms({ taskId });
    if (roomSummary.truncated) {
      throw createStoreError('supervisor_truncated', 'Native supervisor room.list response was truncated');
    }
    return roomSummary.rows
      .sort((a, b) => a.roomId.localeCompare(b.roomId))
      .map(({ roomId, leaseEpoch, eventCount, steerCount }) =>
        `${roomId}:${leaseEpoch}:${eventCount}:${steerCount}`)
      .join('|');
  }

  async function cancelTask(taskId: string): Promise<{ ok: true; requestId: string }> {
    const commandId = `dashboard-cancel-${crypto.randomUUID()}`;
    const request = await invokeTaskCli([
      'task',
      'block-request',
      taskId,
      '--command-id',
      commandId,
      '--reason',
      'user_cancelled',
      '--json',
    ]);
    if (request.ok !== true) {
      throw createStoreError('cli_invalid_response', 'zigrix block-request did not commit');
    }

    return {
      ok: true,
      requestId: crypto.createHash('sha256').update(`zigrix-task-event-v1\0${commandId}`).digest('hex'),
    };
  }


  return {
    paths,
    loadOverview,
    loadTaskDetail,
    loadTaskConversation,
    getTaskRoomSignature,
    cancelTask,
  };
}
