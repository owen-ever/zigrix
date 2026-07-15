import fs from 'node:fs';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';

import {
  getCanonicalConfigHome,
  readCanonicalConfigSnapshot,
  toAbsolute,
} from './zigrix-config';

// ─── Paths ────────────────────────────────────────────────────────────────────

const DEFAULT_SUBAGENT_RUNS_PATH = path.join(os.homedir(), '.openclaw', 'subagents', 'runs.json');
const FALLBACK_GATEWAY_URL = 'http://127.0.0.1:18789';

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
  openclaw?: {
    home?: string;
    binPath?: string | null;
    gatewayUrl?: string;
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

// ─── Zigrix config openclaw section reader ────────────────────────────────────

function readZigrixOpenClawConfig(snapshot: ZigrixConfigSnapshot | null): {
  home: string;
  binPath: string | null;
  gatewayUrl: string;
} | null {
  const oc = snapshot?.openclaw;
  if (!oc || typeof oc !== 'object') return null;

  return {
    home: typeof oc.home === 'string' && oc.home ? toAbsolute(oc.home, os.homedir()) : '',
    binPath: typeof oc.binPath === 'string' && oc.binPath ? toAbsolute(oc.binPath, os.homedir()) : null,
    gatewayUrl: typeof oc.gatewayUrl === 'string' && oc.gatewayUrl ? oc.gatewayUrl : '',
  };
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
  source?: {
    indexPath: string;
    eventsPath: string;
    specsDir: string;
    evidenceDir: string;
    agentsStateDir: string;
    subagentRunsPath: string;
    openclawConfigPath: string;
  };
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
  openclawAvailable: boolean;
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

export type ZigrixConversationEventRow = {
  ts: string | null;
  event: string | null;
  status: string | null;
  actor: string | null;
  targetAgent: string | null;
  runId: string | null;
  sessionKey: string | null;
};

export type ZigrixConversationStreamMessage = {
  sessionKey: string;
  agentId: string;
  agentName: string;
  role: string | null;
  timestamp: number | null;
  ts: string | null;
  toolName: string | null;
  toolCallId: string | null;
  isError: boolean;
  content: unknown;
  raw: LooseRecord;
};

export type ZigrixSessionHistoryFetchMeta = {
  sessionKey: string;
  ok: boolean;
  messageCount: number;
  error: string | null;
};

export type ZigrixTaskConversationData = {
  generatedAt: string;
  taskId: string;
  sessionKeys: string[];
  stream: ZigrixConversationStreamMessage[];
  recentEvents: ZigrixConversationEventRow[];
  sessions: ZigrixSessionHistoryFetchMeta[];
  openclawAvailable: boolean;
};

type TaskCliInvoker = (args: string[]) => Promise<LooseRecord>;
type ToolInvoker = (tool: string, args: LooseRecord) => Promise<unknown>;

// ─── Utilities ────────────────────────────────────────────────────────────────

function safeReadText(filePath: string): string {
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return '';
  }
}

function readJson(filePath: string, fallback: LooseRecord = {}): LooseRecord {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    return isObject(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function readJsonl(filePath: string): ZigrixEvent[] {
  const raw = safeReadText(filePath);
  if (!raw.trim()) return [];

  const rows: ZigrixEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (isObject(parsed)) rows.push(normalizeEvent(parsed));
    } catch {
      // skip malformed
    }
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

function toOptionalPositiveInteger(value: unknown): number | undefined {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return parsed;
}

// ─── Agent list from zigrix.config.json ──────────────────────────────────────

function readAgentIds(config: ZigrixConfigSnapshot | null): string[] {
  const agents = config?.agents;
  if (Array.isArray(agents)) {
    return agents
      .map((a) => {
        if (typeof a === 'string') return a;
        if (isObject(a)) return toNonEmptyString(a.id) || toNonEmptyString(a.agentId);
        return null;
      })
      .filter((id): id is string => !!id);
  }

  if (isObject(agents)) {
    // New config structure: { registry: { "agent-a": {...}, ... }, orchestration: {...} }
    if (isObject(agents.registry)) {
      return Object.keys(agents.registry);
    }
    // Legacy flat map: { "agent-a": {...}, "agent-b": {...} }
    return Object.keys(agents);
  }

  return [];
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

// ─── Lightweight merge comparison ─────────────────────────────────────────────

export type EventSignature = {
  eventCount: number;
  lastTimestamp: string | null;
};

export function getEventSignature(events: ZigrixEvent[]): EventSignature {
  const sorted = sortByTsDesc(events);
  return {
    eventCount: events.length,
    lastTimestamp: sorted[0]?.ts ?? null,
  };
}

export function eventSignaturesEqual(a: EventSignature, b: EventSignature): boolean {
  return a.eventCount === b.eventCount && a.lastTimestamp === b.lastTimestamp;
}

// ─── Index ───────────────────────────────────────────────────────────────────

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
      workPackages: submissions.map((submission) => ({
        name: submission.id,
        status: isObject(submission.decision) ? submission.decision.kind : 'SUBMITTED',
      })),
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

  return {
    exists: true,
    path: taskDir,
    agents: agents.sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || ''))),
    merged,
  };
}

// ─── Session Resolution ───────────────────────────────────────────────────────

function getAgentFromSessionKey(sessionKey: string): string | null {
  const matched = sessionKey.match(/^agent:([^:]+):/);
  return matched?.[1] || null;
}

function parseAgentSubagentSessionKey(
  sessionKey: string,
): { agentId: string; sessionId: string } | null {
  const matched = sessionKey.match(/^agent:([^:]+):subagent:([^:\s]+)$/);
  if (!matched) return null;
  return { agentId: matched[1], sessionId: matched[2] };
}

function collectEventFieldCandidates(
  events: ZigrixEvent[],
  fieldNames: string[],
): string[] {
  const keys = new Set<string>();
  for (const event of events) {
    for (const fieldName of fieldNames) {
      const candidate = toNonEmptyString((event as LooseRecord)[fieldName]);
      if (candidate) keys.add(candidate);
    }
  }
  return Array.from(keys);
}

function parseTaskMetaSessionMap(
  taskId: string,
  specsDir: string,
): {
  sessionKeys: Set<string>;
  sessionToAgent: Map<string, string>;
  metaSessionIdMap: Map<string, string>;
} {
  const metaPath = path.join(specsDir, `${taskId}.meta.json`);
  const meta = readJson(metaPath, {});
  const sessionKeys = new Set<string>();
  const sessionToAgent = new Map<string, string>();
  const metaSessionIdMap = new Map<string, string>();
  const canonicalOrchestrator = isObject(meta.orchestrator) ? meta.orchestrator : {};
  const orchestratorId =
    toNonEmptyString(canonicalOrchestrator.agentId) ??
    toNonEmptyString(meta.orchestratorId);

  const bindSession = (sessionKey: unknown, agentId?: string | null, sessionId?: string | null) => {
    const normalizedSessionKey = toNonEmptyString(sessionKey);
    if (!normalizedSessionKey) return;
    sessionKeys.add(normalizedSessionKey);
    const fromSession = getAgentFromSessionKey(normalizedSessionKey);
    const normalizedAgent = agentId || fromSession;
    if (normalizedAgent) sessionToAgent.set(normalizedSessionKey, normalizedAgent);
    if (sessionId) metaSessionIdMap.set(normalizedSessionKey, sessionId);
  };

  bindSession(
    canonicalOrchestrator.sessionKey ?? meta.orchestratorSessionKey,
    orchestratorId,
    toNonEmptyString(canonicalOrchestrator.sessionId) ??
      toNonEmptyString(meta.orchestratorSessionId),
  );

  if (Array.isArray(meta.units)) {
    for (const unit of meta.units) {
      if (!isObject(unit) || !Array.isArray(unit.assignments)) continue;
      for (const assignment of unit.assignments) {
        if (!isObject(assignment)) continue;
        bindSession(
          assignment.sessionKey,
          toNonEmptyString(assignment.agentId),
          toNonEmptyString(assignment.sessionId),
        );
      }
    }
  }

  if (isObject(meta.workerSessions)) {
    for (const [agentId, raw] of Object.entries(meta.workerSessions)) {
      if (!isObject(raw)) continue;
      bindSession(raw.sessionKey, agentId, toNonEmptyString(raw.sessionId));
    }
  }

  return { sessionKeys, sessionToAgent, metaSessionIdMap };
}

function collectEvidenceSessionMap(
  taskId: string,
  evidenceDir: string,
): { sessionKeys: Set<string>; sessionToAgent: Map<string, string> } {
  const taskDir = path.join(evidenceDir, taskId);
  const sessionKeys = new Set<string>();
  const sessionToAgent = new Map<string, string>();

  if (!fs.existsSync(taskDir)) return { sessionKeys, sessionToAgent };

  const files = fs.readdirSync(taskDir).filter((f) => f.endsWith('.json'));
  for (const file of files) {
    if (file === '_merged.json') continue;
    const fullPath = path.join(taskDir, file);
    const data = readJson(fullPath, {});
    const sessionKey = toNonEmptyString(data.sessionKey);
    const agentId = toNonEmptyString(data.agentId) || file.replace(/\.json$/, '');
    if (sessionKey) {
      sessionKeys.add(sessionKey);
      if (agentId) sessionToAgent.set(sessionKey, agentId);
    }
  }

  return { sessionKeys, sessionToAgent };
}

function resolveSessionIdMap(
  agentsStateDir: string,
  agentIds: string[],
  sessionKeys: string[],
): Map<string, string> {
  if (sessionKeys.length === 0) return new Map();
  const sessionKeySet = new Set(sessionKeys);
  const result = new Map<string, string>();

  for (const agentId of agentIds) {
    try {
      const sessionsJsonPath = path.join(agentsStateDir, agentId, 'sessions', 'sessions.json');
      const raw = fs.readFileSync(sessionsJsonPath, 'utf-8');
      const data = JSON.parse(raw) as unknown;
      if (!isObject(data)) continue;
      for (const [sessionKey, entry] of Object.entries(data)) {
        if (!sessionKeySet.has(sessionKey)) continue;
        if (!isObject(entry)) continue;
        const sessionId = toNonEmptyString((entry as LooseRecord).sessionId);
        if (sessionId) result.set(sessionKey, sessionId);
      }
    } catch {
      // skip
    }
  }

  // Fallback: for unresolved session keys, check deleted session files
  // Deleted files follow the pattern: <sessionId>.jsonl.deleted.*
  const unresolvedKeys = sessionKeys.filter((sk) => !result.has(sk));
  if (unresolvedKeys.length > 0) {
    for (const sessionKey of unresolvedKeys) {
      const parsed = parseAgentSubagentSessionKey(sessionKey);
      if (!parsed) continue;
      // The sessionId from the key itself is a valid candidate
      const candidateSessionId = parsed.sessionId;
      const sessionsDir = path.join(agentsStateDir, parsed.agentId, 'sessions');
      try {
        if (!fs.existsSync(sessionsDir)) continue;
        const prefix = `${candidateSessionId}.jsonl`;
        // Check for active file or any deleted variant
        const hasFile = fs.existsSync(path.join(sessionsDir, prefix)) ||
          fs.readdirSync(sessionsDir).some((name) => name.startsWith(`${prefix}.deleted.`));
        if (hasFile) {
          result.set(sessionKey, candidateSessionId);
        }
      } catch {
        // skip
      }
    }
  }

  return result;
}

function resolveTaskSessionKeys(
  taskId: string,
  events: ZigrixEvent[],
  specsDir: string,
  evidenceDir: string,
  agentsStateDir: string,
  agentIds: string[],
): {
  sessionKeys: string[];
  sessionToAgent: Map<string, string>;
  sessionIdMap: Map<string, string>;
} {
  const taskEvents = events.filter((e) => e.taskId === taskId);
  const metaSessions = parseTaskMetaSessionMap(taskId, specsDir);
  const evidenceSessions = collectEvidenceSessionMap(taskId, evidenceDir);
  const merged = new Set<string>([
    ...Array.from(metaSessions.sessionKeys),
    ...Array.from(evidenceSessions.sessionKeys),
  ]);
  const sessionToAgent = new Map<string, string>([
    ...Array.from(metaSessions.sessionToAgent.entries()),
    ...Array.from(evidenceSessions.sessionToAgent.entries()),
  ]);

  const bindSession = (sessionKey: string, agentId?: string | null) => {
    merged.add(sessionKey);
    const fromSession = getAgentFromSessionKey(sessionKey);
    const normalizedAgent = agentId || fromSession;
    if (normalizedAgent) sessionToAgent.set(sessionKey, normalizedAgent);
  };

  const fromEventSessionFields = collectEventFieldCandidates(taskEvents, [
    'sessionKey',
    'session_key',
    'parentSessionKey',
    'parent_session_key',
  ]);
  for (const sk of fromEventSessionFields) bindSession(sk);

  const workerEvents = taskEvents.filter((e) =>
    ['worker_dispatched', 'worker_done'].includes(String(e.event || e.action || '')),
  );
  for (const event of workerEvents) {
    const agentId =
      toNonEmptyString(event.targetAgent) ||
      toNonEmptyString(event.agentId) ||
      toNonEmptyString(event.actor);
    const sk =
      toNonEmptyString(event.sessionKey) ||
      toNonEmptyString(event.session_key) ||
      toNonEmptyString((event as LooseRecord).childSessionKey);
    if (sk) bindSession(sk, agentId);
  }

  const sessionIdMap = resolveSessionIdMap(agentsStateDir, agentIds, Array.from(merged));
  metaSessions.metaSessionIdMap.forEach((sid, sk) => {
    if (!sessionIdMap.has(sk)) sessionIdMap.set(sk, sid);
  });

  return { sessionKeys: Array.from(merged), sessionToAgent, sessionIdMap };
}

function listDeletedSessionFiles(
  agentsStateDir: string,
  agentId: string,
  sessionId: string,
): string[] {
  const sessionsDir = path.join(agentsStateDir, agentId, 'sessions');
  if (!fs.existsSync(sessionsDir)) return [];

  const prefix = `${sessionId}.jsonl.deleted.`;
  try {
    return fs
      .readdirSync(sessionsDir)
      .filter((name) => name.startsWith(prefix))
      .sort((a, b) => b.localeCompare(a))
      .map((name) => path.join(sessionsDir, name));
  } catch {
    return [];
  }
}

function findSessionFile(
  agentsStateDir: string,
  agentId: string,
  sessionId: string,
): { filePath: string; source: 'active' | 'deleted' } | null {
  const sessionsDir = path.join(agentsStateDir, agentId, 'sessions');
  if (!fs.existsSync(sessionsDir)) return null;

  const activePath = path.join(sessionsDir, `${sessionId}.jsonl`);
  if (fs.existsSync(activePath)) return { filePath: activePath, source: 'active' };

  const deletedFiles = listDeletedSessionFiles(agentsStateDir, agentId, sessionId);
  if (deletedFiles.length === 0) return null;

  return { filePath: deletedFiles[0], source: 'deleted' };
}

function readJsonlMessages(filePath: string): LooseRecord[] {
  const raw = safeReadText(filePath);
  if (!raw.trim()) return [];

  const messages: LooseRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isObject(parsed)) continue;
      if (parsed.type !== 'message') continue;
      const inner = isObject(parsed.message) ? (parsed.message as LooseRecord) : parsed;
      messages.push({
        id: toNonEmptyString(parsed.id),
        parentId: toNonEmptyString(parsed.parentId),
        role: toNonEmptyString(inner.role),
        content: inner.content,
        timestamp: toTimestampMs(parsed) ?? toNonEmptyString(parsed.ts),
      });
    } catch {
      // skip
    }
  }
  return messages;
}

function readSessionMessagesFromFile(
  agentsStateDir: string,
  sessionKey: string,
  sessionIdMap: Map<string, string>,
): { messages: LooseRecord[]; filePath: string | null } | null {
  const parsed = parseAgentSubagentSessionKey(sessionKey);
  if (!parsed) return null;

  const resolvedSessionId = sessionIdMap.get(sessionKey) ?? parsed.sessionId;
  let matched = findSessionFile(agentsStateDir, parsed.agentId, resolvedSessionId);

  if (!matched && resolvedSessionId !== parsed.sessionId) {
    matched = findSessionFile(agentsStateDir, parsed.agentId, parsed.sessionId);
  }

  if (!matched) return null;

  return {
    messages: readJsonlMessages(matched.filePath),
    filePath: matched.filePath,
  };
}

function toTimestampMs(rawMessage: LooseRecord): number | null {
  const ts = rawMessage.timestamp;
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (typeof ts === 'string') {
    const asNumber = Number(ts);
    if (Number.isFinite(asNumber)) return asNumber;
    const asDate = Date.parse(ts);
    if (Number.isFinite(asDate)) return asDate;
  }
  const tsRaw = rawMessage.ts;
  if (typeof tsRaw === 'string') {
    const asDate = Date.parse(tsRaw);
    if (Number.isFinite(asDate)) return asDate;
  }
  return null;
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((item) => {
      if (!item || typeof item !== 'object') return '';
      const row = item as LooseRecord;
      if (typeof row.text === 'string') return row.text;
      if (typeof row.thinking === 'string') return row.thinking;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function isDuplicateWorkerCompletionAnnounce(_sessionKey: string, message: LooseRecord): boolean {
  const role = toNonEmptyString(message.role);
  const text = extractMessageText(message.content).trim();
  if (!text) return false;
  if (role === 'assistant' && text === 'NO_REPLY') return true;
  if (role !== 'user') return false;
  const normalized = text.toLowerCase();
  return normalized.includes('internal task completion event') && normalized.includes('source: subagent');
}

function flattenConversationStream(
  sessionRows: Array<{ sessionKey: string; messages: LooseRecord[] }>,
  sessionToAgent: Map<string, string>,
): ZigrixConversationStreamMessage[] {
  const flattened = sessionRows.flatMap(({ sessionKey, messages }, sessionIdx) =>
    messages
      .filter((message) => !isDuplicateWorkerCompletionAnnounce(sessionKey, message))
      .map((message, idx) => {
        const timestamp = toTimestampMs(message);
        const ts = timestamp ? new Date(timestamp).toISOString() : toNonEmptyString(message.ts);
        const agentId =
          sessionToAgent.get(sessionKey) || getAgentFromSessionKey(sessionKey) || 'unknown';
        return {
          __sortTs: timestamp ?? Number.MAX_SAFE_INTEGER,
          __sessionIdx: sessionIdx,
          __sortIdx: idx,
          row: {
            sessionKey,
            agentId,
            agentName: agentId,
            role: toNonEmptyString(message.role),
            timestamp,
            ts,
            toolName: toNonEmptyString(message.toolName),
            toolCallId: toNonEmptyString(message.toolCallId),
            isError: Boolean(message.isError),
            content: message.content,
            raw: message,
          } satisfies ZigrixConversationStreamMessage,
        };
      }),
  );

  return flattened
    .sort((a, b) => {
      const tsDiff = a.__sortTs - b.__sortTs;
      if (tsDiff !== 0) return tsDiff;
      const sessionDiff = a.__sessionIdx - b.__sessionIdx;
      if (sessionDiff !== 0) return sessionDiff;
      return a.__sortIdx - b.__sortIdx;
    })
    .map((item) => item.row);
}

function buildTaskRecentEvents(
  taskId: string,
  events: ZigrixEvent[],
): ZigrixConversationEventRow[] {
  return sortByTsDesc(events)
    .filter((e) => e.taskId === taskId)
    .map((e) => ({
      ts: e.ts || null,
      event: e.event || e.action || null,
      status: e.status || null,
      actor: e.actor || e.agentId || null,
      targetAgent: toNonEmptyString(e.targetAgent) || toNonEmptyString(e.agentId),
      runId: toNonEmptyString(e.runId),
      sessionKey: toNonEmptyString(e.sessionKey),
    }));
}

// ─── Gateway Invoker ─────────────────────────────────────────────────────────

function buildGatewayInvoker(options?: {
  gatewayUrl?: string;
  gatewayToken?: string;
  fetchImpl?: typeof fetch;
}): ToolInvoker {
  const url =
    options?.gatewayUrl ||
    process.env.OPENCLAW_GATEWAY_URL ||
    FALLBACK_GATEWAY_URL;
  const token = options?.gatewayToken || process.env.OPENCLAW_GATEWAY_TOKEN || null;
  const fetchImpl = options?.fetchImpl || fetch;
  const endpoint = `${url.replace(/\/+$/, '')}/tools/invoke`;

  return async (tool: string, args: LooseRecord) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;

    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ tool, args }),
    });

    const bodyText = await response.text();
    let parsed: unknown = null;
    if (bodyText.trim()) {
      try {
        parsed = JSON.parse(bodyText) as unknown;
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      const message =
        isObject(parsed) &&
        isObject(parsed.error) &&
        typeof parsed.error.message === 'string'
          ? parsed.error.message
          : bodyText.slice(0, 500) || `HTTP ${response.status}`;
      throw new Error(`gateway_invoke_failed(${response.status}): ${message}`);
    }

    if (!isObject(parsed) || parsed.ok !== true) {
      throw new Error('gateway_invoke_failed: invalid_response');
    }

    return parsed.result;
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
  agentsStateDir?: string;
  subagentRunsPath?: string;
  openclawConfigPath?: string;
  gatewayUrl?: string;
  gatewayToken?: string;
  sessionsHistoryLimit?: number;
  invokeTool?: ToolInvoker;
  fetchImpl?: typeof fetch;
  taskCliEntryPath?: string;
  invokeTaskCli?: TaskCliInvoker;
}) {
  const zigrixHome = options?.zigrixHome || getCanonicalConfigHome();
  const zigrixConfig = readZigrixConfigSnapshot(zigrixHome);
  const statePaths = resolveZigrixStatePaths(zigrixHome, zigrixConfig);

  // Read openclaw integration config from zigrix config (set during onboard)
  const zigrixOcConfig = readZigrixOpenClawConfig(zigrixConfig);
  const resolvedOpenClawHome = zigrixOcConfig?.home || process.env.OPENCLAW_HOME || path.join(os.homedir(), '.openclaw');
  const resolvedAgentsDir = options?.agentsStateDir || process.env.OPENCLAW_AGENTS_DIR || path.join(resolvedOpenClawHome, 'agents');

  const paths = {
    zigrixHome: statePaths.baseDir,
    indexPath: statePaths.indexPath,
    eventsPath: statePaths.eventsPath,
    specsDir: statePaths.specsDir,
    evidenceDir: statePaths.evidenceDir,
    agentsStateDir: resolvedAgentsDir,
    subagentRunsPath:
      options?.subagentRunsPath || process.env.OPENCLAW_SUBAGENT_RUNS_PATH || DEFAULT_SUBAGENT_RUNS_PATH,
    openclawConfigPath:
      options?.openclawConfigPath || process.env.OPENCLAW_CONFIG_PATH || path.join(resolvedOpenClawHome, 'openclaw.json'),
    openclawBinPath: zigrixOcConfig?.binPath || null,
  };

  // Use gateway URL from zigrix config (set during onboard) as fallback
  const resolvedGatewayUrl = options?.gatewayUrl || process.env.OPENCLAW_GATEWAY_URL || zigrixOcConfig?.gatewayUrl || FALLBACK_GATEWAY_URL;

  const invokeTool =
    options?.invokeTool ||
    buildGatewayInvoker({
      gatewayUrl: resolvedGatewayUrl,
      gatewayToken: options?.gatewayToken,
      fetchImpl: options?.fetchImpl,
    });
  const invokeTaskCli = options?.invokeTaskCli || buildTaskCliInvoker({
    cliEntryPath: options?.taskCliEntryPath,
    zigrixHome,
  });

  const sessionsHistoryLimit = toOptionalPositiveInteger(
    options?.sessionsHistoryLimit ?? process.env.SESSIONS_HISTORY_LIMIT,
  );

  // Dynamically read agent IDs from config
  function getAgentIds(): string[] {
    return readAgentIds(zigrixConfig);
  }

  function loadOverview(): ZigrixOverviewData {
    const index = normalizeIndex(readJson(paths.indexPath, {}));
    const events = readJsonl(paths.eventsPath);
    const agentIds = getAgentIds();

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

    // Suppress unused variable warning
    void agentIds;

    return {
      generatedAt: new Date().toISOString(),
      ...(process.env.NODE_ENV === 'development'
        ? {
            source: {
              indexPath: paths.indexPath,
              eventsPath: paths.eventsPath,
              specsDir: paths.specsDir,
              evidenceDir: paths.evidenceDir,
              agentsStateDir: paths.agentsStateDir,
              subagentRunsPath: paths.subagentRunsPath,
              openclawConfigPath: paths.openclawConfigPath,
            },
          }
        : {}),
      updatedAt: index.updatedAt,
      bucketCounts,
      statusBuckets: index.statusBuckets,
      activeTasks: activeTasks.sort((a, b) =>
        String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')),
      ),
      recentEvents,
      taskHistory,
      openclawAvailable: true,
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

  async function loadTaskConversation(taskId: string): Promise<ZigrixTaskConversationData> {
    const events = readJsonl(paths.eventsPath);
    const agentIds = getAgentIds();
    const sessionMeta = resolveTaskSessionKeys(
      taskId,
      events,
      paths.specsDir,
      paths.evidenceDir,
      paths.agentsStateDir,
      agentIds,
    );
    const sessionKeys = sessionMeta.sessionKeys;
    const recentEvents = buildTaskRecentEvents(taskId, events);

    const sessionFetchResults = await Promise.all(
      sessionKeys.map(async (sessionKey) => {
        let gatewayError: string | null = null;

        // Selected-task conversation should prefer full local session history when available.
        // Gateway history can be partial/recent-only, which breaks cross-session ordering.
        try {
          const local = readSessionMessagesFromFile(paths.agentsStateDir, sessionKey, sessionMeta.sessionIdMap);
          if (local && local.messages.length > 0) {
            return {
              sessionKey,
              ok: true,
              messageCount: local.messages.length,
              error: null,
              messages: local.messages,
              gatewayError,
            };
          }
        } catch (error) {
          gatewayError = String((error as Error)?.message || error);
        }

        // Fallback: gateway history for non-file-backed or currently unavailable sessions.
        try {
          const request: Record<string, unknown> = {
            sessionKey,
            includeTools: true,
          };
          if (sessionsHistoryLimit) request.limit = sessionsHistoryLimit;

          const result = await invokeTool('sessions_history', request);
          const resultObj = isObject(result) ? result : {};
          const detailsObj = isObject(resultObj.details)
            ? (resultObj.details as LooseRecord)
            : {};
          const rows = Array.isArray(detailsObj.messages)
            ? detailsObj.messages
            : Array.isArray(resultObj.messages)
            ? resultObj.messages
            : [];
          const messages = rows.filter((row): row is LooseRecord => isObject(row));

          return {
            sessionKey,
            ok: true,
            messageCount: messages.length,
            error: null,
            messages,
            gatewayError,
          };
        } catch (error) {
          gatewayError = String((error as Error)?.message || error);
          return {
            sessionKey,
            ok: false,
            messageCount: 0,
            error: gatewayError,
            messages: [] as LooseRecord[],
            gatewayError,
          };
        }
      }),
    );

    const stream = flattenConversationStream(sessionFetchResults, sessionMeta.sessionToAgent);
    const sessions: ZigrixSessionHistoryFetchMeta[] = sessionFetchResults.map((item) => ({
      sessionKey: item.sessionKey,
      ok: item.ok,
      messageCount: item.messageCount,
      error: item.error,
    }));

    const openclawAvailable =
      sessionFetchResults.some((item) => item.ok) ||
      sessionFetchResults.every((item) => item.gatewayError === null);

    return {
      generatedAt: new Date().toISOString(),
      taskId,
      sessionKeys,
      stream,
      recentEvents,
      sessions,
      openclawAvailable,
    };
  }

  async function cancelTask(taskId: string): Promise<{
    ok: true;
    killedSessions: string[];
    failedSessions: string[];
  }> {
    const request = await invokeTaskCli([
      'task',
      'block-request',
      taskId,
      '--command-id',
      `dashboard-cancel-${crypto.randomUUID()}`,
      '--reason',
      'user_cancelled',
      '--json',
    ]);
    if (request.ok !== true) {
      throw createStoreError('cli_invalid_response', 'zigrix block-request did not commit');
    }

    const events = readJsonl(paths.eventsPath);
    const agentIds = getAgentIds();
    const { sessionKeys } = resolveTaskSessionKeys(
      taskId,
      events,
      paths.specsDir,
      paths.evidenceDir,
      paths.agentsStateDir,
      agentIds,
    );
    const killedSessions: string[] = [];
    const failedSessions: string[] = [];
    const failureMessages: Record<string, string> = {};

    for (const sessionKey of sessionKeys) {
      try {
        const result = await invokeTool('subagents', { action: 'kill', target: sessionKey });
        if (
          isObject(result) &&
          (result.ok === false || result.status === 'error' || result.status === 'failed')
        ) {
          throw new Error(
            isObject(result.error) && typeof result.error.message === 'string'
              ? result.error.message
              : 'subagent kill reported failure',
          );
        }
        killedSessions.push(sessionKey);
      } catch (error) {
        failedSessions.push(sessionKey);
        failureMessages[sessionKey] = error instanceof Error ? error.message : String(error);
      }
    }

    if (failedSessions.length > 0) {
      const error = createStoreError(
        'session_kill_failed',
        `Block request committed, but ${failedSessions.length} session kill(s) failed`,
      ) as Error & {
        killedSessions?: string[];
        failedSessions?: string[];
        failureMessages?: Record<string, string>;
      };
      error.killedSessions = killedSessions;
      error.failedSessions = failedSessions;
      error.failureMessages = failureMessages;
      throw error;
    }

    return { ok: true, killedSessions, failedSessions };
  }

  function getTaskSessionFilePaths(taskId: string): string[] {
    const events = readJsonl(paths.eventsPath);
    const agentIds = getAgentIds();
    const { sessionKeys, sessionIdMap } = resolveTaskSessionKeys(
      taskId,
      events,
      paths.specsDir,
      paths.evidenceDir,
      paths.agentsStateDir,
      agentIds,
    );

    const filePaths = new Set<string>();

    for (const sessionKey of sessionKeys) {
      const parsed = parseAgentSubagentSessionKey(sessionKey);
      if (!parsed) continue;

      const candidateSessionIds = [sessionIdMap.get(sessionKey), parsed.sessionId]
        .filter((sessionId): sessionId is string => Boolean(sessionId));

      for (const sessionId of new Set(candidateSessionIds)) {
        const activePath = path.join(paths.agentsStateDir, parsed.agentId, 'sessions', `${sessionId}.jsonl`);
        filePaths.add(activePath);
        for (const deletedPath of listDeletedSessionFiles(paths.agentsStateDir, parsed.agentId, sessionId)) {
          filePaths.add(deletedPath);
        }
      }
    }

    return Array.from(filePaths);
  }

  return {
    paths,
    loadOverview,
    loadTaskDetail,
    loadTaskConversation,
    cancelTask,
    getTaskSessionFilePaths,
  };
}
