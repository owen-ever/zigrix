import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { authenticateSupervisorIpc, callSupervisorIpc } from './ipc/client.js';
import { startSupervisorIpcServer, type SupervisorIpcServer } from './ipc/server.js';
import { runCodexGoldenPath, type CodexGoldenPathOptions, type CodexGoldenPathResult } from './golden-path.js';
import { assertRoomId, readRoomManifest, writeRoomManifest, type RoomManifest } from './rooms/manifest.js';
import { acquireDirectoryLock, digestValue, readProcessIdentity, readTaskMetadata } from '../state/task-store.js';
import { findAuditCommand } from '../state/task-audit.js';
import { executeTaskCommand, listOperationalRequests, recoverPendingCommit, requestProviderBlock, resolveBlockRequest, resolveOrchestratorPrincipal } from '../state/task-commands.js';
import { readRoomEvents } from '../state/room-events.js';
import type { ZigrixPaths } from '../state/paths.js';
import type { ProviderRecovery, SupervisorRecovery } from './types.js';
import { projectRoom, type RoomProjection } from './rooms/projection.js';
import { createRoomSessionRegistry, type RoomSessionRegistry } from './rooms/registry.js';
import { RoomScheduler } from './scheduler.js';
import {
  assumeSteerDelivered,
  consumeSteer,
  dispatchRedirect,
  dispatchSteer,
  resendSteer,
} from './steer/dispatcher.js';
import { readSteerJournal } from './steer/journal.js';
import { reconcileSteerJournal } from './steer/reconcile.js';
import { ROOM_LIST_MAX_RESPONSE_BYTES, ROOM_LIST_MAX_ROW_BYTES, type RoomListResult, type RoomListRow, type RoomListSession } from './ipc/protocol.js';

const TOKEN_BYTES = 32;
export const DEFAULT_PER_ROOM_SESSIONS = 4;
export const DEFAULT_GLOBAL_SESSIONS = 8;

const ATTACH_RETRY_ATTEMPTS = 20;
const ATTACH_RETRY_DELAY_MS = 10;
const SAFE_UNIX_SOCKET_PATH_BYTES = 96;
const ROOM_SUMMARY_MAX_LOG_BYTES = 256 * 1024;
const ROOM_SUMMARY_MAX_MANIFEST_BYTES = 512 * 1024;
const ROOM_SUMMARY_MAX_CANDIDATES = 1_000;

export class SupervisorStartupError extends Error {
  readonly code = 'supervisor_unavailable';

  constructor(message: string) {
    super(message);
    this.name = 'SupervisorStartupError';
  }
}

type LockHandle = ReturnType<typeof acquireDirectoryLock>;
export type RoomAdoptionResult = {
  roomId: string;
  leaseEpoch: number;
  child: 'no_child' | 'adopted' | 'orphaned';
  journal: 'no_journal' | 'reconciled';
  worktree: 'no_worktree' | 'worktree_present';
};
export type RoomSteerRequest =
  | {
    roomId: string;
    taskId: string;
    leaseEpoch: number;
    action: 'interrupt';
    recipient: string;
    idempotencyKey: string;
    payload: unknown;
    turnId?: string;
    actor: string;
  }
  | {
    roomId: string;
    taskId: string;
    leaseEpoch: number;
    action: 'redirect';
    recipient: string;
    interruptIdempotencyKey: string;
    inputIdempotencyKey: string;
    payload: unknown;
    turnId?: string;
    actor: string;
  }
  | {
    roomId: string;
    taskId: string;
    leaseEpoch: number;
    action: 'assume_delivered';
    steerId: string;
    actor: string;
  }
  | {
    roomId: string;
    taskId: string;
    leaseEpoch: number;
    action: 'resend';
    steerId: string;
    actor: string;
  };

export type RoomSteerResult = { projection: RoomProjection };

export type NativeGatewaySupervisor = {
  readonly socketPath: string;
  readonly tokenPath: string;
  readonly attached: boolean;
  readonly recovery: SupervisorRecovery;
  readonly adoption: readonly RoomAdoptionResult[];
  readonly sessions: RoomSessionRegistry | undefined;
  readonly scheduler: RoomScheduler | undefined;
  runGoldenPath(options: Omit<CodexGoldenPathOptions, 'adapterFactory'>): Promise<CodexGoldenPathResult>;
  projectRoom(input: { roomId: string }): Promise<RoomProjection>;
  listRooms(input: { taskId?: string; limit?: number }): Promise<RoomListResult>;
  steerRoom(input: RoomSteerRequest): Promise<RoomSteerResult>;
  close(): Promise<void>;
};
type SupervisorProbe = {
  reachable: boolean;
  attached: boolean;
  capabilities: readonly ['ping'] | [];
  reason?: 'unreachable' | 'unauthorized' | 'unhealthy';
};



function commandId(operation: string, taskId: string, _revision: number, payload: unknown): string {
  return digestValue({ schemaVersion: 1, scope: 'zigrix-native-gateway-supervisor', operation, taskId, payload });
}

function ensureRuntimeDirectory(runtimeDir: string): void {
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(runtimeDir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Runtime directory is unsafe: ${runtimeDir}`);
  fs.chmodSync(runtimeDir, 0o700);
}
function supervisorSocketPath(baseDir: string, runtimeDir: string): string {
  const directPath = path.join(runtimeDir, 'supervisor.sock');
  if (Buffer.byteLength(directPath, 'utf8') <= SAFE_UNIX_SOCKET_PATH_BYTES) return directPath;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const key = crypto.createHash('sha256').update(path.resolve(baseDir)).digest('hex').slice(0, 32);
  return path.join('/tmp', `zigrix-supervisor-${uid}`, `${key}.supervisor.sock`);
}


function resolveSupervisorSocketPath(baseDir: string, runtimeDir: string): string {
  const socketPath = supervisorSocketPath(baseDir, runtimeDir);
  if (path.dirname(socketPath) === runtimeDir) return socketPath;
  const shortDirectory = path.dirname(socketPath);
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  fs.mkdirSync(shortDirectory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(shortDirectory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (typeof process.getuid === 'function' && stat.uid !== uid)) {
    throw new SupervisorStartupError(`Supervisor socket directory is unsafe: ${shortDirectory}`);
  }
  fs.chmodSync(shortDirectory, 0o700);
  return socketPath;
}
function parseGoldenPathOptions(value: unknown): Omit<CodexGoldenPathOptions, 'adapterFactory'> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('golden.run requires an options object');
  const input = value as Record<string, unknown>;
  const allowed = new Set(['title', 'description', 'projectDir', 'workerPrompt', 'taskId', 'roomId', 'codex']);
  if (Object.keys(input).some((key) => !allowed.has(key))) throw new Error('golden.run contains unknown fields');
  for (const key of ['title', 'description', 'projectDir', 'workerPrompt'] as const) {
    if (typeof input[key] !== 'string' || input[key].trim().length === 0) throw new Error(`golden.run requires ${key}`);
  }
  for (const key of ['taskId', 'roomId'] as const) {
    if (input[key] !== undefined && (typeof input[key] !== 'string' || input[key].length === 0)) throw new Error(`golden.run has invalid ${key}`);
  }

  let codex: CodexGoldenPathOptions['codex'];
  if (input.codex !== undefined) {
    if (!input.codex || typeof input.codex !== 'object' || Array.isArray(input.codex)) throw new Error('golden.run has invalid codex options');
    const raw = input.codex as Record<string, unknown>;
    const allowedCodex = new Set(['command', 'args', 'cwd', 'timeoutMs']);
    if (Object.keys(raw).some((key) => !allowedCodex.has(key)) ||
        (raw.command !== undefined && typeof raw.command !== 'string') ||
        (raw.cwd !== undefined && typeof raw.cwd !== 'string') ||
        (raw.args !== undefined && (!Array.isArray(raw.args) || raw.args.some((item) => typeof item !== 'string'))) ||
        (raw.timeoutMs !== undefined && (!Number.isSafeInteger(raw.timeoutMs) || Number(raw.timeoutMs) < 1))) {
      throw new Error('golden.run has invalid codex options');
    }
    codex = {
      ...(raw.command === undefined ? {} : { command: raw.command as string }),
      ...(raw.args === undefined ? {} : { args: raw.args as string[] }),
      ...(raw.cwd === undefined ? {} : { cwd: raw.cwd as string }),
      ...(raw.timeoutMs === undefined ? {} : { timeoutMs: Number(raw.timeoutMs) }),
    };
  }
  return {
    title: input.title as string,
    description: input.description as string,
    projectDir: input.projectDir as string,
    workerPrompt: input.workerPrompt as string,
    ...(input.taskId === undefined ? {} : { taskId: input.taskId as string }),
    ...(input.roomId === undefined ? {} : { roomId: input.roomId as string }),
    ...(codex === undefined ? {} : { codex }),
  };
}
function roomError(code: 'invalid_request' | 'not_found' | 'capability_unsupported', message: string): Error {
  return Object.assign(new Error(message), { code });
}

function roomRecord(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw roomError('invalid_request', 'Room IPC payload must be an object');
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !allowed.includes(key))) throw roomError('invalid_request', 'Room IPC payload contains unknown fields');
  return record;
}

function roomText(record: Record<string, unknown>, key: string, maximum = 512): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0 || value.length > maximum) throw roomError('invalid_request', `Room IPC payload requires ${key}`);
  return value;
}

function roomRecipient(record: Record<string, unknown>): string {
  const recipient = roomText(record, 'recipient');
  if (!/^(codex|claude):[A-Za-z0-9._-]{1,128}$/.test(recipient)) {
    throw roomError('invalid_request', 'Room IPC recipient is invalid');
  }
  return recipient;
}

function roomLeaseEpoch(record: Record<string, unknown>): number {
  const leaseEpoch = record.leaseEpoch;
  if (!Number.isSafeInteger(leaseEpoch) || Number(leaseEpoch) < 1) throw roomError('invalid_request', 'Room IPC leaseEpoch is invalid');
  return Number(leaseEpoch);
}

function parseRoomProject(value: unknown): { roomId: string } {
  const record = roomRecord(value, ['roomId']);
  return { roomId: roomText(record, 'roomId') };
}

function parseRoomList(value: unknown): { taskId?: string; limit: number } {
  const record = value === undefined ? {} : roomRecord(value, ['taskId', 'limit']);
  if (record.taskId !== undefined && (typeof record.taskId !== 'string' || record.taskId.length === 0 || record.taskId.length > 512)) {
    throw roomError('invalid_request', 'Room IPC taskId is invalid');
  }
  if (record.limit !== undefined && (!Number.isSafeInteger(record.limit) || Number(record.limit) < 1 || Number(record.limit) > 1_000)) {
    throw roomError('invalid_request', 'Room IPC limit is invalid');
  }
  return {
    ...(record.taskId === undefined ? {} : { taskId: record.taskId as string }),
    limit: record.limit === undefined ? 200 : Number(record.limit),
  };
}
function roomListDiagnostic(roomId: string, diagnostic: 'manifest_invalid' | 'room_read_failed'): RoomListRow {
  return {
    roomId,
    taskId: null,
    leaseEpoch: null,
    eventCount: 0,
    steerCount: 0,
    taskStatus: 'UNKNOWN',
    worktree: null,
    sessions: [],
    blocked: null,
    lastPhase: null,
    lastEventAt: null,
    diagnostic,
  };
}
function roomManifestDiagnostic(error: unknown): 'manifest_invalid' | 'room_read_failed' {
  const message = error instanceof Error ? error.message : '';
  return error instanceof SyntaxError || message.startsWith('Invalid room manifest')
    ? 'manifest_invalid'
    : 'room_read_failed';
}


function roomListSessions(
  sessions: RoomSessionRegistry | undefined,
  scheduler: RoomScheduler | undefined,
  scheduledRecipients: ReadonlyMap<string, string> | undefined,
  roomId: string,
): RoomListSession[] {
  const result: RoomListSession[] = [];
  const recipients = new Set<string>();
  for (const recipient of sessions?.recipients(roomId) ?? []) {
    const provider = recipient.split(':', 1)[0];
    if ((provider !== 'codex' && provider !== 'claude') || recipients.has(recipient)) continue;
    recipients.add(recipient);
    result.push({ recipient, provider, state: 'RUNNING' });
    if (result.length === 32) return result;
  }
  for (const session of scheduler?.list(roomId) ?? []) {
    const recipient = scheduledRecipients?.get(session.id);
    if (session.state === 'COMPLETED' || !recipient || recipients.has(recipient) ||
        (session.provider !== 'codex' && session.provider !== 'claude')) continue;
    recipients.add(recipient);
    result.push({ recipient, provider: session.provider, state: session.state });
    if (result.length === 32) break;
  }
  return result.sort((left, right) => left.recipient.localeCompare(right.recipient));
}

type RoomEventSummary = {
  phase: string;
  timestamp: string;
  payload: Record<string, unknown>;
};

function readRoomEventSummary(baseDir: string, roomId: string): RoomEventSummary[] {
  return readRoomEvents(baseDir, roomId, ROOM_SUMMARY_MAX_LOG_BYTES).map((event) => ({
    phase: event.phase,
    timestamp: event.timestamp,
    payload: event.payload,
  }));
}

function boundedText(value: string, maximum = 4_096): string {
  const bytes = Buffer.from(value, 'utf8');
  return bytes.length <= maximum ? value : bytes.subarray(0, maximum).toString('utf8');
}

function boundedRoomListRow(row: RoomListRow): RoomListRow {
  return {
    ...row,
    roomId: boundedText(row.roomId),
    taskId: row.taskId === null ? null : boundedText(row.taskId),
    taskStatus: boundedText(row.taskStatus),
    worktree: row.worktree && {
      path: boundedText(row.worktree.path),
      branch: boundedText(row.worktree.branch),
      baseSha: boundedText(row.worktree.baseSha),
    },
    sessions: row.sessions.slice(0, 32).map((session) => ({
      ...session,
      recipient: boundedText(session.recipient, 512),
    })),
    blocked: row.blocked && { ...row.blocked, stage: boundedText(row.blocked.stage) },
    lastPhase: row.lastPhase === null ? null : boundedText(row.lastPhase),
    lastEventAt: row.lastEventAt === null ? null : boundedText(row.lastEventAt),
  };
}

function roomListRow(
  paths: ZigrixPaths,
  sessions: RoomSessionRegistry | undefined,
  scheduler: RoomScheduler | undefined,
  scheduledRecipients: ReadonlyMap<string, string> | undefined,
  manifest: RoomManifest,
): RoomListRow {
  const events = readRoomEventSummary(paths.baseDir, manifest.roomId);
  const latest = events.at(-1);
  const latestBlocked = [...events].reverse().find((event) => event.phase === 'ROOM_BLOCKED');
  const reason = latestBlocked?.payload.reason;
  const provider = latestBlocked?.payload.provider;
  const stage = latestBlocked?.payload.stage;
  const worktree = manifest.worktree as Record<string, unknown> | undefined;
  const currentWorktree = worktree &&
    typeof worktree.path === 'string' && typeof worktree.branch === 'string' &&
    manifest.base?.sha
    ? { path: worktree.path, branch: worktree.branch, baseSha: manifest.base.sha }
    : null;
  const row = boundedRoomListRow({
    roomId: manifest.roomId,
    taskId: manifest.taskId,
    leaseEpoch: manifest.leaseEpoch,
    eventCount: events.length,
    steerCount: readSteerJournal(paths.baseDir, manifest.roomId, ROOM_SUMMARY_MAX_LOG_BYTES).length,
    taskStatus: readTaskMetadata(paths, manifest.taskId)?.status ?? 'UNKNOWN',
    worktree: currentWorktree,
    sessions: roomListSessions(sessions, scheduler, scheduledRecipients, manifest.roomId),
    blocked: (reason === 'provider_auth' || reason === 'provider_quota') &&
      (provider === 'codex' || provider === 'claude') && typeof stage === 'string'
      ? { reason, stage, provider }
      : null,
    lastPhase: latest?.phase ?? null,
    lastEventAt: latest?.timestamp ?? null,
  });
  if (Buffer.byteLength(JSON.stringify(row), 'utf8') > ROOM_LIST_MAX_ROW_BYTES) {
    throw new Error('Room summary row exceeds its size limit');
  }
  return row;
}

function listRooms(
  paths: ZigrixPaths,
  sessions: RoomSessionRegistry | undefined,
  scheduler: RoomScheduler | undefined,
  scheduledRecipients: ReadonlyMap<string, string> | undefined,
  input: ReturnType<typeof parseRoomList>,
): RoomListResult {
  const generatedAt = new Date().toISOString();
  const roomsDir = path.join(paths.baseDir, 'rooms');
  if (!fs.existsSync(roomsDir)) return { generatedAt, rows: [], truncated: false };
  const roomsStat = fs.lstatSync(roomsDir);
  if (!roomsStat.isDirectory() || roomsStat.isSymbolicLink()) throw new Error('Unsafe rooms directory');
  const candidates = fs.readdirSync(roomsDir, { withFileTypes: true })
    .map((entry) => ({ roomId: entry.name, unsafe: !entry.isDirectory() || entry.isSymbolicLink() }))
    .sort((left, right) => left.roomId.localeCompare(right.roomId));
  // Unfiltered requests scan only enough candidates to fill the row limit. Filtered
  // requests may inspect up to the fixed scan budget to find matching rows.
  const scanLimit = input.taskId === undefined ? input.limit : ROOM_SUMMARY_MAX_CANDIDATES;
  const selected = candidates.slice(0, scanLimit);
  let truncated = candidates.length > selected.length;
  const rows: RoomListRow[] = [];
  for (const candidate of selected) {
    const roomId = candidate.roomId;
    if (candidate.unsafe) {
      if (input.taskId !== undefined) {
        truncated = true;
        continue;
      }
      if (rows.length >= input.limit) {
        truncated = true;
        break;
      }
      const row = roomListDiagnostic(roomId, 'room_read_failed');
      const responseBytes = Buffer.byteLength(JSON.stringify({ generatedAt, rows: [...rows, row], truncated: true }), 'utf8');
      if (responseBytes > ROOM_LIST_MAX_RESPONSE_BYTES) {
        truncated = true;
        continue;
      }
      rows.push(row);
      continue;
    }
    if (rows.length >= input.limit) {
      truncated = true;
      break;
    }
    let row: RoomListRow | undefined;
    let manifest: RoomManifest | undefined;
    try {
      manifest = readRoomManifest(paths.baseDir, roomId, ROOM_SUMMARY_MAX_MANIFEST_BYTES);
    } catch (error) {
      // A scoped query cannot tell whether an unreadable room belongs to the requested
      // task, so it reports incompleteness rather than silently shortening the list.
      if (input.taskId !== undefined) {
        truncated = true;
        continue;
      }
      row = roomListDiagnostic(roomId, roomManifestDiagnostic(error));
    }
    if (row === undefined) {
      if (!manifest) {
        if (input.taskId !== undefined) {
          truncated = true;
          continue;
        }
        row = roomListDiagnostic(roomId, 'manifest_invalid');
      } else if (input.taskId !== undefined && manifest.taskId !== input.taskId) {
        continue;
      } else {
        try {
          row = roomListRow(paths, sessions, scheduler, scheduledRecipients, manifest);
        } catch {
          row = roomListDiagnostic(roomId, 'room_read_failed');
        }
      }
    }
    const rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8');
    const responseBytes = Buffer.byteLength(JSON.stringify({ generatedAt, rows: [...rows, row], truncated: true }), 'utf8');
    if (rowBytes > ROOM_LIST_MAX_ROW_BYTES || responseBytes > ROOM_LIST_MAX_RESPONSE_BYTES) {
      truncated = true;
      continue;
    }
    rows.push(row);
  }
  return { generatedAt, rows, truncated };
}

export function readRoomSummary(paths: ZigrixPaths, input: { taskId?: string; limit?: number } = {}): RoomListResult {
  return listRooms(paths, undefined, undefined, undefined, parseRoomList(input));
}

function parseRoomSteer(value: unknown): RoomSteerRequest {
  const record = roomRecord(value, [
    'roomId', 'taskId', 'leaseEpoch', 'action', 'recipient', 'idempotencyKey', 'payload', 'turnId', 'actor',
    'interruptIdempotencyKey', 'inputIdempotencyKey', 'steerId',
  ]);
  const roomId = roomText(record, 'roomId');
  const taskId = roomText(record, 'taskId');
  const leaseEpoch = roomLeaseEpoch(record);
  const action = roomText(record, 'action');
  const actor = roomText(record, 'actor', 256);
  if (record.turnId !== undefined && (typeof record.turnId !== 'string' || record.turnId.length === 0 || record.turnId.length > 512)) {
    throw roomError('invalid_request', 'Room IPC turnId is invalid');
  }
  if (action === 'interrupt') {
    if (record.interruptIdempotencyKey !== undefined || record.inputIdempotencyKey !== undefined || record.steerId !== undefined ||
        !('payload' in record)) throw roomError('invalid_request', 'Invalid interrupt request');
    return { roomId, taskId, leaseEpoch, action, recipient: roomRecipient(record), idempotencyKey: roomText(record, 'idempotencyKey'), payload: record.payload, actor, ...(record.turnId === undefined ? {} : { turnId: record.turnId as string }) };
  }
  if (action === 'redirect') {
    if (record.idempotencyKey !== undefined || record.steerId !== undefined || !('payload' in record)) throw roomError('invalid_request', 'Invalid redirect request');
    return { roomId, taskId, leaseEpoch, action, recipient: roomRecipient(record), interruptIdempotencyKey: roomText(record, 'interruptIdempotencyKey'), inputIdempotencyKey: roomText(record, 'inputIdempotencyKey'), payload: record.payload, actor, ...(record.turnId === undefined ? {} : { turnId: record.turnId as string }) };
  }
  if (action === 'assume_delivered') {
    if (record.recipient !== undefined || record.idempotencyKey !== undefined || record.payload !== undefined || record.turnId !== undefined ||
        record.interruptIdempotencyKey !== undefined || record.inputIdempotencyKey !== undefined) throw roomError('invalid_request', 'Invalid assume_delivered request');
    return { roomId, taskId, leaseEpoch, action, steerId: roomText(record, 'steerId'), actor };
  }
  if (action === 'resend') {
    if (record.recipient !== undefined || record.idempotencyKey !== undefined || record.payload !== undefined || record.turnId !== undefined ||
        record.interruptIdempotencyKey !== undefined || record.inputIdempotencyKey !== undefined) throw roomError('invalid_request', 'Invalid resend request');
    return { roomId, taskId, leaseEpoch, action, steerId: roomText(record, 'steerId'), actor };
  }
  throw roomError('invalid_request', 'Room IPC action is invalid');
}

function currentRoom(baseDir: string, input: Pick<RoomSteerRequest, 'roomId' | 'taskId' | 'leaseEpoch'>) {
  try { assertRoomId(input.roomId); } catch { throw roomError('not_found', 'Room not found'); }
  const manifest = readRoomManifest(baseDir, input.roomId);
  if (!manifest || manifest.taskId !== input.taskId) throw roomError('not_found', 'Room not found');
  if (manifest.leaseEpoch !== input.leaseEpoch) throw roomError('invalid_request', 'Room lease is stale');
  return manifest;
}

function markSteerConsumed(baseDir: string, input: { roomId: string; steerId: string; leaseEpoch: number; actor: string }): void {
  consumeSteer({ baseDir, ...input });
}

async function steerRoom(baseDir: string, sessions: RoomSessionRegistry, input: RoomSteerRequest): Promise<RoomSteerResult> {
  const manifest = currentRoom(baseDir, input);
  if (input.action === 'assume_delivered') {
    assumeSteerDelivered({ baseDir, roomId: input.roomId, steerId: input.steerId, leaseEpoch: input.leaseEpoch, actor: input.actor });
  } else {
    const recipient = input.action === 'resend'
      ? readSteerJournal(baseDir, input.roomId).find((event) => event.steerId === input.steerId && event.phase === 'intent_durable')?.recipient
      : input.recipient;
    if (!recipient) throw roomError('not_found', 'Steer not found');
    const provider = sessions.providerFor({ roomId: manifest.roomId, taskId: manifest.taskId, recipient });
    if (!provider) throw roomError('capability_unsupported', `Room provider is unavailable for ${recipient}`);
    const consumedSteerIds = new Set<string>();
    const observedProvider = async (request: Parameters<typeof provider>[0]) => {
      const result = await provider(request);
      if (result.acknowledged && result.consumed === true) consumedSteerIds.add(request.steerId);
      return result;
    };
    const consumeIfReported = (event: { steerId: string }) => {
      if (consumedSteerIds.has(event.steerId)) {
        markSteerConsumed(baseDir, { roomId: input.roomId, steerId: event.steerId, leaseEpoch: input.leaseEpoch, actor: input.actor });
      }
    };
    const dispatch = async (idempotencyKey: string, kind: 'input' | 'interrupt', payload: unknown, turnId?: string) => {
      const event = await dispatchSteer({ baseDir, roomId: input.roomId, leaseEpoch: input.leaseEpoch, idempotencyKey, recipient, actor: input.actor, kind, payload, ...(turnId === undefined ? {} : { turnId }), provider: observedProvider });
      consumeIfReported(event);
    };
    if (input.action === 'interrupt') {
      await dispatch(input.idempotencyKey, 'interrupt', input.payload, input.turnId);
    } else if (input.action === 'redirect') {
      const events = await dispatchRedirect({
        baseDir,
        roomId: input.roomId,
        leaseEpoch: input.leaseEpoch,
        interruptIdempotencyKey: input.interruptIdempotencyKey,
        inputIdempotencyKey: input.inputIdempotencyKey,
        recipient,
        actor: input.actor,
        payload: input.payload,
        ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
        provider: observedProvider,
      });
      consumeIfReported(events.interrupt);
      if (events.input) consumeIfReported(events.input);
    } else {
      const event = await resendSteer({ baseDir, roomId: input.roomId, leaseEpoch: input.leaseEpoch, steerId: input.steerId, actor: input.actor, provider: observedProvider });
      consumeIfReported(event);
    }
  }
  const projection = projectRoom(baseDir, input.roomId);
  if (!projection) throw roomError('not_found', 'Room not found');
  return { projection };
}

function recoveryRecord(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('Recovery IPC payload must be an object'), { code: 'invalid_request' });
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !allowed.includes(key))) {
    throw Object.assign(new Error('Recovery IPC payload contains unknown fields'), { code: 'invalid_request' });
  }
  return record;
}

function requiredText(record: Record<string, unknown>, key: string, maximum = 512): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length < 1 || value.length > maximum) {
    throw Object.assign(new Error(`Recovery IPC payload requires ${key}`), { code: 'invalid_request' });
  }
  return value;
}

function recoveryReason(record: Record<string, unknown>): ProviderRecovery['reason'] {
  const reason = record.reason;
  if (reason !== 'provider_auth' && reason !== 'provider_quota') {
    throw Object.assign(new Error('Recovery IPC reason is invalid'), { code: 'invalid_request' });
  }
  return reason;
}

function parseProviderBlock(value: unknown): Parameters<SupervisorRecovery['requestProviderBlock']>[0] {
  const record = recoveryRecord(value, ['taskId', 'reason', 'requestId', 'provider', 'detail']);
  const provider = record.provider;
  if (provider !== undefined && provider !== 'codex' && provider !== 'claude') {
    throw Object.assign(new Error('Recovery IPC provider is invalid'), { code: 'invalid_request' });
  }
  const detail = record.detail;
  if (detail !== undefined && (typeof detail !== 'string' || detail.length > 2_048)) {
    throw Object.assign(new Error('Recovery IPC detail is invalid'), { code: 'invalid_request' });
  }
  return {
    taskId: requiredText(record, 'taskId'),
    reason: recoveryReason(record),
    requestId: requiredText(record, 'requestId'),
    ...(provider === undefined ? {} : { provider }),
    ...(detail === undefined ? {} : { detail }),
  };
}

function parseAckAndRebind(value: unknown): Parameters<SupervisorRecovery['ackAndRebind']>[0] {
  const record = recoveryRecord(value, ['taskId', 'reason', 'requestId', 'orchestratorAgentId', 'sessionKey', 'sessionId']);
  return {
    taskId: requiredText(record, 'taskId'),
    reason: recoveryReason(record),
    requestId: requiredText(record, 'requestId'),
    orchestratorAgentId: requiredText(record, 'orchestratorAgentId'),
    sessionKey: requiredText(record, 'sessionKey', 2_048),
    sessionId: requiredText(record, 'sessionId', 2_048),
  };
}

function parseResumeMarker(value: unknown): Parameters<SupervisorRecovery['resumeWithMarker']>[0] {
  const record = recoveryRecord(value, ['taskId', 'reason', 'requestId']);
  return {
    taskId: requiredText(record, 'taskId'),
    reason: recoveryReason(record),
    requestId: requiredText(record, 'requestId'),
  };
}

function readToken(tokenPath: string): string {
  const fd = fs.openSync(tokenPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`Supervisor token is unsafe: ${tokenPath}`);
    fs.fchmodSync(fd, 0o600);
    const token = fs.readFileSync(fd, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error(`Supervisor token is invalid: ${tokenPath}`);
    return token;
  } finally {
    fs.closeSync(fd);
  }
}
function readProbeToken(tokenPath: string): string {
  const fd = fs.openSync(tokenPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`Supervisor token is unsafe: ${tokenPath}`);
    const token = fs.readFileSync(fd, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error(`Supervisor token is invalid: ${tokenPath}`);
    return token;
  } finally {
    fs.closeSync(fd);
  }
}


function ensureToken(tokenPath: string): string {
  const token = crypto.randomBytes(TOKEN_BYTES).toString('hex');
  try {
    const fd = fs.openSync(tokenPath, 'wx', 0o600);
    try { fs.writeFileSync(fd, `${token}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const deadline = Date.now() + 2_000;
  for (;;) {
    try { return readToken(tokenPath); } catch (error) {
      if (Date.now() >= deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}
function createSupervisorRecoveryProxy(socketPath: string, token: string): SupervisorRecovery {
  return {
    requestProviderBlock(input) { return callSupervisorIpc(socketPath, token, 'recovery.requestProviderBlock', input).then(() => undefined); },
    ackAndRebind(input) { return callSupervisorIpc(socketPath, token, 'recovery.ackAndRebind', input).then(() => undefined); },
    resumeWithMarker(input) { return callSupervisorIpc(socketPath, token, 'recovery.resumeWithMarker', input).then(() => undefined); },
  };
}

function successful(result: { ok: boolean; error?: { message: string } }): void {
  if (!result.ok) throw new Error(result.error?.message ?? 'Supervisor recovery command failed');
}
function readRecoveredSnapshot(paths: ZigrixPaths, taskId: string) {
  const snapshot = readTaskMetadata(paths, taskId);
  if (!snapshot?.pendingCommit) return snapshot;
  const recovered = recoverPendingCommit(paths, snapshot);
  if (!recovered.ok) throw new Error(recovered.error.message);
  return recovered.snapshot;
}

function providerBlockCommandId(input: { taskId: string; reason: ProviderRecovery['reason']; requestId: string }): string {
  return commandId('BLOCK_REQUEST', input.taskId, 0, {
    reason: input.reason,
    requestId: input.requestId,
  });
}

export function createSupervisorRecovery(paths: ZigrixPaths): SupervisorRecovery {
  const markerFor = (input: { taskId: string; reason: ProviderRecovery['reason']; requestId: string }) => ({
    actor: 'supervisor' as const,
    reason: input.reason,
    requestId: crypto.createHash('sha256')
      .update(`zigrix-task-event-v1\0${providerBlockCommandId(input)}`)
      .digest('hex'),
  });
  return {
    requestProviderBlock(input) {
      const id = providerBlockCommandId(input);
      successful(requestProviderBlock(paths, {
        commandId: id, taskId: input.taskId, reason: input.reason,
        ...(input.provider ? { provider: input.provider } : {}),
        ...(input.detail ? { detail: input.detail } : {}),
      }));
    },
    ackAndRebind(input) {
      let snapshot = readRecoveredSnapshot(paths, input.taskId);
      if (!snapshot?.orchestrator) throw new Error(`Task ${input.taskId} has no orchestrator binding`);
      const marker = markerFor(input);
      const request = listOperationalRequests(paths, input.taskId).find((item) => item.requestId === marker.requestId);
      if (!request) throw new Error(`Provider block request ${marker.requestId} was not found`);
      if (request.resolution === 'REJECTED') throw new Error(`Provider block request ${marker.requestId} was rejected`);
      if (request.resolution !== 'ACKNOWLEDGED') {
        const principal = resolveOrchestratorPrincipal(snapshot, snapshot.orchestrator);
        const ackPayload = { operation: 'ACK_BLOCK_REQUEST' as const, requestId: marker.requestId, on_behalf_of_orchestrator: marker };
        successful(resolveBlockRequest(paths, input.taskId, {
          ...ackPayload, commandId: commandId('ACK_BLOCK_REQUEST', input.taskId, snapshot.revision, ackPayload), expectedRevision: snapshot.revision,
        }, principal));
      }

      snapshot = readRecoveredSnapshot(paths, input.taskId);
      if (!snapshot?.orchestrator) throw new Error(`Task ${input.taskId} lost its orchestrator binding`);
      const bindPayload = { operation: 'BIND_ORCHESTRATOR' as const, agentId: input.orchestratorAgentId, sessionKey: input.sessionKey, sessionId: input.sessionId, eligibleAgentIds: [input.orchestratorAgentId], on_behalf_of_orchestrator: marker };
      const bindCommandId = commandId('BIND_ORCHESTRATOR', input.taskId, snapshot.revision, bindPayload);
      if (!findAuditCommand(paths, bindCommandId)) {
        successful(executeTaskCommand(paths, input.taskId, {
          ...bindPayload, commandId: bindCommandId, expectedRevision: snapshot.revision,
        }, resolveOrchestratorPrincipal(snapshot, snapshot.orchestrator)));
      }
    },
    resumeWithMarker(input) {
      const snapshot = readRecoveredSnapshot(paths, input.taskId);
      if (!snapshot?.orchestrator) throw new Error(`Task ${input.taskId} has no orchestrator binding`);
      const marker = markerFor(input);
      const payload = { operation: 'RESUME' as const, reason: input.reason, requestId: marker.requestId, on_behalf_of_orchestrator: marker };
      const resumeCommandId = commandId('RESUME', input.taskId, snapshot.revision, payload);
      if (!findAuditCommand(paths, resumeCommandId)) {
        successful(executeTaskCommand(paths, input.taskId, {
          ...payload, commandId: resumeCommandId, expectedRevision: snapshot.revision,
        }, resolveOrchestratorPrincipal(snapshot, snapshot.orchestrator)));
      }
    },
  };
}

function verifyAdoptedChild(manifest: RoomManifest): RoomAdoptionResult['child'] {
  if (!manifest.child) return 'no_child';
  if (!manifest.child.bootId || !manifest.child.pidStartTime) return 'orphaned';
  try {
    process.kill(manifest.child.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'orphaned';
    throw error;
  }
  const identity = readProcessIdentity(manifest.child.pid);
  if (!identity.bootId || !identity.pidStartTime ||
      manifest.child.bootId !== identity.bootId || manifest.child.pidStartTime !== identity.pidStartTime) {
    return 'orphaned';
  }
  return 'adopted';
}

function reconcileJournal(baseDir: string, roomDir: string, roomId: string): RoomAdoptionResult['journal'] {
  const legacyJournal = path.join(roomDir, 'steer-journal.jsonl');
  if (fs.existsSync(legacyJournal)) {
    throw new SupervisorStartupError(`Room journal has an unsupported legacy format: ${roomDir}`);
  }
  if (!fs.existsSync(path.join(roomDir, 'steer', 'journal.jsonl'))) return 'no_journal';
  reconcileSteerJournal(baseDir, roomId);
  return 'reconciled';
}

function worktreePresence(manifest: RoomManifest): RoomAdoptionResult['worktree'] {
  return manifest.worktree === undefined ? 'no_worktree' : 'worktree_present';
}

function adoptRooms(baseDir: string): RoomAdoptionResult[] {
  const roomsDir = path.join(baseDir, 'rooms');
  if (!fs.existsSync(roomsDir)) return [];
  const roomsStat = fs.lstatSync(roomsDir);
  if (!roomsStat.isDirectory() || roomsStat.isSymbolicLink()) throw new SupervisorStartupError(`Rooms directory is unsafe: ${roomsDir}`);

  const preflight: Array<{ manifest: RoomManifest; child: RoomAdoptionResult['child']; journal: RoomAdoptionResult['journal']; worktree: RoomAdoptionResult['worktree'] }> = [];
  for (const entry of fs.readdirSync(roomsDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new SupervisorStartupError(`Room entry is unsafe: ${entry.name}`);
    if (!entry.isDirectory()) continue;
    const manifest = readRoomManifest(baseDir, entry.name);
    if (!manifest) throw new SupervisorStartupError(`Room ${entry.name} has no manifest`);
    preflight.push({
      manifest,
      child: verifyAdoptedChild(manifest),
      journal: reconcileJournal(baseDir, path.join(roomsDir, entry.name), manifest.roomId),
      worktree: worktreePresence(manifest),
    });
  }
  return preflight.map(({ manifest, child, journal, worktree }) => {
    const adopted = writeRoomManifest(baseDir, { ...manifest, leaseEpoch: manifest.leaseEpoch + 1 });
    return { roomId: adopted.roomId, leaseEpoch: adopted.leaseEpoch, child, journal, worktree };
  });
}
function assertReadOnlySupervisorStructure(runtimeDir: string, socketPath: string, tokenPath: string): void {
  const assertDirectory = (target: string, description: string) => {
    const stat = fs.lstatSync(target);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Supervisor ${description} is unsafe: ${target}`);
  };
  const assertFile = (target: string, description: string) => {
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Supervisor ${description} is unsafe: ${target}`);
  };
  assertDirectory(runtimeDir, 'runtime directory');
  assertDirectory(path.dirname(socketPath), 'socket directory');
  const socket = fs.lstatSync(socketPath);
  if (!socket.isSocket() || socket.isSymbolicLink()) throw new Error(`Supervisor socket is unsafe: ${socketPath}`);
  assertFile(tokenPath, 'token');
}


async function attachIfRunning(socketPath: string, tokenPath: string, token: string): Promise<NativeGatewaySupervisor | undefined> {
  if (!fs.existsSync(socketPath)) return undefined;
  assertReadOnlySupervisorStructure(path.dirname(tokenPath), socketPath, tokenPath);
  try {
    await authenticateSupervisorIpc(socketPath, token);
    const ping = await callSupervisorIpc(socketPath, token, 'ping');
    if (!ping || typeof ping !== 'object' || Array.isArray(ping) ||
        Object.keys(ping).some((key) => key !== 'status') || (ping as { status?: unknown }).status !== 'ok') {
      throw new SupervisorStartupError('Supervisor ping response is invalid');
    }
    return {
      socketPath,
      tokenPath,
      attached: true,
      recovery: createSupervisorRecoveryProxy(socketPath, token),
      adoption: [],
      sessions: undefined,
      scheduler: undefined,
      runGoldenPath(options) {
        return callSupervisorIpc(socketPath, token, 'golden.run', options) as Promise<CodexGoldenPathResult>;
      },
      projectRoom(input) {
        return callSupervisorIpc(socketPath, token, 'room.project', input) as Promise<RoomProjection>;
      },
      listRooms(input) {
        return callSupervisorIpc(socketPath, token, 'room.list', input) as Promise<RoomListResult>;
      },
      steerRoom(input) {
        return callSupervisorIpc(socketPath, token, 'room.steer', input) as Promise<RoomSteerResult>;
      },
      close: async () => {},
    };
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : '';
    if (code === 'ECONNREFUSED' || code === 'ENOENT') return undefined;
    if (code === 'unauthorized') throw new SupervisorStartupError('Supervisor token mismatch');
    throw new SupervisorStartupError(`Supervisor endpoint is live but unhealthy: ${error instanceof Error ? error.message : String(error)}`);
  }
}
/**
 * Attaches to an already-running supervisor without creating runtime state,
 * participating in leader election, or changing room leases.
 */
export async function attachSupervisorIfRunning(paths: ZigrixPaths): Promise<NativeGatewaySupervisor | undefined> {
  const runtimeDir = path.join(paths.baseDir, 'runtime');
  const socketPath = supervisorSocketPath(paths.baseDir, runtimeDir);
  const tokenPath = path.join(runtimeDir, 'supervisor.token');
  if (!fs.existsSync(socketPath) || !fs.existsSync(tokenPath)) return undefined;
  try {
    assertReadOnlySupervisorStructure(runtimeDir, socketPath, tokenPath);
    return await attachIfRunning(socketPath, tokenPath, readProbeToken(tokenPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Authenticates to an already-running supervisor without creating runtime state
 * or participating in leader election.
 */
export async function probeSupervisor(paths: ZigrixPaths, timeoutMs = 500): Promise<SupervisorProbe> {
  const runtimeDir = path.join(paths.baseDir, 'runtime');
  const socketPath = supervisorSocketPath(paths.baseDir, runtimeDir);
  const tokenPath = path.join(runtimeDir, 'supervisor.token');
  if (!fs.existsSync(socketPath) || !fs.existsSync(tokenPath)) {
    return { reachable: false, attached: false, capabilities: [], reason: 'unreachable' };
  }

  const deadline = Date.now() + timeoutMs;
  try {
    assertReadOnlySupervisorStructure(runtimeDir, socketPath, tokenPath);
    const token = readProbeToken(tokenPath);
    const remainingForHello = deadline - Date.now();
    if (remainingForHello <= 0) return { reachable: false, attached: false, capabilities: [], reason: 'unreachable' };
    await authenticateSupervisorIpc(socketPath, token, remainingForHello);
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { reachable: false, attached: false, capabilities: [], reason: 'unreachable' };
    const ping = await callSupervisorIpc(socketPath, token, 'ping', undefined, remaining);
    if (!ping || typeof ping !== 'object' || Array.isArray(ping) ||
        Object.keys(ping).some((key) => key !== 'status') || (ping as { status?: unknown }).status !== 'ok') {
      return { reachable: false, attached: false, capabilities: [], reason: 'unhealthy' };
    }
    return { reachable: true, attached: true, capabilities: ['ping'] };
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : '';
    return {
      reachable: false,
      attached: false,
      capabilities: [],
      reason: code === 'unauthorized' ? 'unauthorized' : 'unhealthy',
    };
  }
}

type SocketIdentity = { dev: number; ino: number };

function socketIdentity(socketPath: string): SocketIdentity {
  const stat = fs.lstatSync(socketPath);
  if (!stat.isSocket() || stat.isSymbolicLink()) throw new SupervisorStartupError(`Supervisor socket is unsafe: ${socketPath}`);
  return { dev: stat.dev, ino: stat.ino };
}

function sameSocket(socketPath: string, expected: SocketIdentity): boolean {
  try {
    const current = socketIdentity(socketPath);
    return current.dev === expected.dev && current.ino === expected.ino;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function waitForAttachRetry(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ATTACH_RETRY_DELAY_MS));
}

export async function startOrAttachSupervisor(paths: ZigrixPaths): Promise<NativeGatewaySupervisor> {
  const runtimeDir = path.join(paths.baseDir, 'runtime');
  const socketPath = resolveSupervisorSocketPath(paths.baseDir, runtimeDir);
  const tokenPath = path.join(runtimeDir, 'supervisor.token');
  ensureRuntimeDirectory(runtimeDir);
  const token = ensureToken(tokenPath);
  const attached = await attachIfRunning(socketPath, tokenPath, token);
  if (attached) return attached;

  let leader: LockHandle | undefined;
  for (let attempt = 0; attempt <= ATTACH_RETRY_ATTEMPTS; attempt += 1) {
    try {
      leader = acquireDirectoryLock(path.join(paths.baseDir, '.locks', 'supervisor-leader.lock'), `supervisor-${process.pid}-${crypto.randomUUID()}`);
      break;
    } catch (error) {
      const active = await attachIfRunning(socketPath, tokenPath, token);
      if (active) return active;
      if (attempt === ATTACH_RETRY_ATTEMPTS) {
        throw new SupervisorStartupError(`Supervisor did not become available: ${error instanceof Error ? error.message : String(error)}`);
      }
      await waitForAttachRetry();
    }
  }
  if (!leader) throw new SupervisorStartupError('Supervisor leader lock was not acquired');
  let ipc: SupervisorIpcServer;
  try {
    if (fs.existsSync(socketPath)) {
      const before = socketIdentity(socketPath);
      const raced = await attachIfRunning(socketPath, tokenPath, token);
      if (raced) {
        leader.release();
        return raced;
      }
      if (!sameSocket(socketPath, before)) throw new SupervisorStartupError('Supervisor socket changed during stale cleanup');
      fs.unlinkSync(socketPath);
    }
    const adoption = adoptRooms(paths.baseDir);
    const recovery = createSupervisorRecovery(paths);
    const scheduler = new RoomScheduler({ perRoomCap: DEFAULT_PER_ROOM_SESSIONS, globalCap: DEFAULT_GLOBAL_SESSIONS });
    const scheduledRecipients = new Map<string, string>();
    const sessions = createRoomSessionRegistry();
    const register = sessions.register.bind(sessions);
    sessions.register = (record) => {
      const provider = record.recipient.split(':', 1)[0];
      const scheduled = scheduler.list(record.roomId).find((session) =>
        session.state === 'RUNNING' && session.provider === provider && !scheduledRecipients.has(session.id));
      if (!scheduled) return register(record);
      scheduledRecipients.set(scheduled.id, record.recipient);
      const unregister = register(record);
      return () => {
        unregister();
        if (scheduledRecipients.get(scheduled.id) === record.recipient) scheduledRecipients.delete(scheduled.id);
      };
    };
    ipc = await startSupervisorIpcServer(socketPath, token, (method, params) => {
      if (method === 'ping') return { status: 'ok' };
      if (method === 'recovery.requestProviderBlock') return recovery.requestProviderBlock(parseProviderBlock(params));
      if (method === 'recovery.ackAndRebind') return recovery.ackAndRebind(parseAckAndRebind(params));
      if (method === 'recovery.resumeWithMarker') return recovery.resumeWithMarker(parseResumeMarker(params));
      if (method === 'golden.run') return runCodexGoldenPath(paths, parseGoldenPathOptions(params), { supervisorRecovery: recovery });
      if (method === 'room.project') {
        const input = parseRoomProject(params);
        try { assertRoomId(input.roomId); } catch { throw roomError('not_found', 'Room not found'); }
        const projection = projectRoom(paths.baseDir, input.roomId);
        if (!projection) throw roomError('not_found', 'Room not found');
        return projection;
      }
      if (method === 'room.list') return listRooms(paths, sessions, scheduler, scheduledRecipients, parseRoomList(params));
      if (method === 'room.steer') return steerRoom(paths.baseDir, sessions, parseRoomSteer(params));
      throw Object.assign(new Error(`Unknown supervisor method: ${method}`), { code: 'invalid_request' });
    });
    const ownedSocket = ipc.socketIdentity;
    return {
      socketPath,
      tokenPath,
      attached: false,
      recovery,
      adoption,
      sessions,
      scheduler,
      runGoldenPath(options) {
        return runCodexGoldenPath(paths, options, { supervisorRecovery: recovery });
      },
      projectRoom(input) {
        try { assertRoomId(input.roomId); } catch { return Promise.reject(roomError('not_found', 'Room not found')); }
        const projection = projectRoom(paths.baseDir, input.roomId);
        return projection ? Promise.resolve(projection) : Promise.reject(roomError('not_found', 'Room not found'));
      },
      listRooms(input) {
        return Promise.resolve(listRooms(paths, sessions, scheduler, scheduledRecipients, parseRoomList(input)));
      },
      steerRoom(input) {
        return steerRoom(paths.baseDir, sessions, input);
      },
      close: async () => {
        let closed = false;
        try {
          await ipc.close();
          closed = true;
        } finally {
          try {
            if (closed && sameSocket(socketPath, ownedSocket)) fs.unlinkSync(socketPath);
          } finally {
            leader.release();
          }
        }
      },
    };
  } catch (error) {
    leader.release();
    throw error;
  }
}
