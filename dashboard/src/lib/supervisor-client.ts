import {
  authenticateSupervisorIpc,
  callSupervisorIpc,
  SUPERVISOR_IPC_TIMEOUT_MS,
} from '../../../src/runtime/ipc/client.js';
import {
  SUPERVISOR_IPC_ERROR_CODES,
  SUPERVISOR_IPC_MAX_FRAME_BYTES,
  SupervisorIpcError,
} from '../../../src/runtime/ipc/protocol.js';

import type { RoomProjectionData } from '@/types/dashboard';

/**
 * Wire failures reuse the canonical protocol codes. `supervisor_unavailable` is a
 * client-side reachability/configuration condition the wire union deliberately does
 * not model, so it lives only here.
 */
export type SupervisorClientCode = (typeof SUPERVISOR_IPC_ERROR_CODES)[number] | 'supervisor_unavailable';

export class SupervisorClientError extends Error {
  constructor(readonly code: SupervisorClientCode, message: string) {
    super(message);
    this.name = 'SupervisorClientError';
  }
}

/** Preserves the canonical wire code when surfacing a supervisor IPC failure. */
function asClientError(error: unknown): SupervisorClientError {
  if (error instanceof SupervisorClientError) return error;
  if (error instanceof SupervisorIpcError) return new SupervisorClientError(error.code, error.message);
  const raw = error instanceof Error && 'code' in error ? String((error as { code?: unknown }).code) : '';
  if (raw === 'ENOENT' || raw === 'ECONNREFUSED') {
    return new SupervisorClientError('supervisor_unavailable', 'Native supervisor is not reachable');
  }
  return new SupervisorClientError('internal', error instanceof Error ? error.message : String(error));
}
export { SUPERVISOR_IPC_ERROR_CODES as DASHBOARD_SUPERVISOR_IPC_ERROR_CODES, SUPERVISOR_IPC_MAX_FRAME_BYTES as DASHBOARD_SUPERVISOR_IPC_MAX_FRAME_BYTES };

/** Closed native `room.steer` request union mirroring the supervisor's `parseRoomSteer`. */
export type NativeRoomSteerRequest =
  | { roomId: string; taskId: string; leaseEpoch: number; action: 'interrupt'; recipient: string; idempotencyKey: string; payload: unknown; turnId?: string; actor: string }
  | { roomId: string; taskId: string; leaseEpoch: number; action: 'redirect'; recipient: string; interruptIdempotencyKey: string; inputIdempotencyKey: string; payload: unknown; turnId?: string; actor: string }
  | { roomId: string; taskId: string; leaseEpoch: number; action: 'assume_delivered'; steerId: string; actor: string }
  | { roomId: string; taskId: string; leaseEpoch: number; action: 'resend'; steerId: string; actor: string };

export type NativeRoomSteerResult = { projection: RoomProjectionData };
export type NativeRoomListRow = {
  roomId: string;
  taskId: string | null;
  leaseEpoch: number | null;
  eventCount: number;
  steerCount: number;
  taskStatus: string;
  worktree: { path: string; branch: string; baseSha: string } | null;
  sessions: Array<{ recipient: string; provider: 'codex' | 'claude'; state: 'QUEUED' | 'RUNNING' | 'BLOCKED' | 'COMPLETED' }>;
  blocked: { reason: 'provider_auth' | 'provider_quota'; stage: string; provider: 'codex' | 'claude' } | null;
  lastPhase: string | null;
  lastEventAt: string | null;
  diagnostic?: 'manifest_invalid' | 'room_read_failed';
};

export type NativeRoomListResult = { generatedAt: string; rows: NativeRoomListRow[]; truncated: boolean };

/** Dashboard IPC requests deliberately use the native client's canonical timeout policy. */
export const DASHBOARD_SUPERVISOR_IPC_TIMEOUT_MS = SUPERVISOR_IPC_TIMEOUT_MS;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
const ROOM_EVENT_PHASES = new Set([
  'ROOM_CREATED', 'ROOM_ADOPTED', 'ROOM_BLOCKED', 'ORCHESTRATOR_SESSION', 'TASK_BOUND',
  'TASK_STARTED', 'WORKER_PREPARED', 'WORKER_SPAWNED', 'WORKER_REGISTERED',
  'UNIT_SUBMITTED', 'UNIT_APPROVED', 'TASK_FINALIZED', 'TASK_REPORTED',
  'DELIVERY_UNKNOWN', 'ROOM_FAILED',
]);

type RoomProjectionIdentity = {
  roomId: string;
  taskId?: string;
  leaseEpoch?: number;
};

function invalidResult(method: string): never {
  throw new SupervisorClientError('protocol', `Native supervisor ${method} response is invalid`);
}

function parseRoomProjection(value: unknown, expected?: RoomProjectionIdentity): RoomProjectionData {
  if (!isRecord(value) || !hasOnlyKeys(value, ['roomId', 'taskId', 'leaseEpoch', 'events', 'blocked', 'steers']) ||
      typeof value.roomId !== 'string' || typeof value.taskId !== 'string' || !isPositiveSafeInteger(value.leaseEpoch) ||
      !Array.isArray(value.events) || !Array.isArray(value.steers) ||
      (expected !== undefined && (value.roomId !== expected.roomId ||
        (expected.taskId !== undefined && value.taskId !== expected.taskId) ||
        (expected.leaseEpoch !== undefined && value.leaseEpoch !== expected.leaseEpoch)))) invalidResult('room projection');

  // Captured after validation above; narrowing from the guard does not survive into the closure.
  const projectionLease = value.leaseEpoch as number;
  const events = value.events.map((event) => {
    if (!isRecord(event) || !hasOnlyKeys(event, ['roomId', 'taskId', 'seq', 'leaseEpoch', 'phase', 'timestamp']) ||
        event.roomId !== value.roomId || event.taskId !== value.taskId || !isPositiveSafeInteger(event.seq) ||
        !isPositiveSafeInteger(event.leaseEpoch) || event.leaseEpoch > projectionLease ||
        typeof event.phase !== 'string' || !ROOM_EVENT_PHASES.has(event.phase) ||
        !isTimestamp(event.timestamp)) {
      invalidResult('room projection');
    }
    return event as RoomProjectionData['events'][number];
  });

  let blocked: RoomProjectionData['blocked'];
  if (value.blocked === null) {
    blocked = null;
  } else if (isRecord(value.blocked) && hasOnlyKeys(value.blocked, ['reason', 'stage', 'provider']) &&
      (value.blocked.reason === 'provider_auth' || value.blocked.reason === 'provider_quota') &&
      typeof value.blocked.stage === 'string' && (value.blocked.provider === 'codex' || value.blocked.provider === 'claude')) {
    blocked = value.blocked as RoomProjectionData['blocked'];
  } else {
    invalidResult('room projection');
  }

  const steers = value.steers.map((steer) => {
    if (!isRecord(steer) || !hasOnlyKeys(steer, ['roomId', 'steerId', 'seq', 'status', 'transport', 'recipient', 'kind', 'in_flight', 'assumed', 'diagnostic']) ||
        steer.roomId !== value.roomId || typeof steer.steerId !== 'string' || !isPositiveSafeInteger(steer.seq) ||
        (steer.status !== 'queued' && steer.status !== 'delivered' && steer.status !== 'consumed' && steer.status !== 'diagnostic') ||
        (steer.transport !== 'codex' && steer.transport !== 'claude') || typeof steer.recipient !== 'string' ||
        (steer.kind !== 'input' && steer.kind !== 'interrupt') ||
        (steer.in_flight !== undefined && steer.in_flight !== true) ||
        (steer.assumed !== undefined && steer.assumed !== true) ||
        (steer.diagnostic !== undefined && steer.diagnostic !== 'rejected' && steer.diagnostic !== 'delivery_unknown')) {
      invalidResult('room projection');
    }
    return steer as RoomProjectionData['steers'][number];
  });

  return { roomId: value.roomId, taskId: value.taskId, leaseEpoch: value.leaseEpoch, events, blocked, steers };
}

function parseRoomSteerResult(value: unknown, expected: RoomProjectionIdentity): NativeRoomSteerResult {
  if (!isRecord(value) || !hasOnlyKeys(value, ['projection'])) invalidResult('room.steer');
  return { projection: parseRoomProjection(value.projection, expected) };
}

function parseRoomListRow(value: unknown): NativeRoomListRow | null {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'roomId', 'taskId', 'leaseEpoch', 'eventCount', 'steerCount', 'taskStatus', 'worktree',
    'sessions', 'blocked', 'lastPhase', 'lastEventAt', 'diagnostic',
  ]) ||
      typeof value.roomId !== 'string' ||
      (value.taskId !== null && typeof value.taskId !== 'string') ||
      (value.leaseEpoch !== null && !isPositiveSafeInteger(value.leaseEpoch)) ||
      !isNonNegativeSafeInteger(value.eventCount) ||
      !isNonNegativeSafeInteger(value.steerCount) ||
      typeof value.taskStatus !== 'string' ||
      (value.lastPhase !== null && typeof value.lastPhase !== 'string') ||
      (value.lastEventAt !== null && !isTimestamp(value.lastEventAt)) ||
      (value.diagnostic !== undefined && value.diagnostic !== 'manifest_invalid' && value.diagnostic !== 'room_read_failed') ||
      !Array.isArray(value.sessions)) {
    return null;
  }

  if (value.worktree !== null &&
      (!isRecord(value.worktree) ||
        !hasOnlyKeys(value.worktree, ['path', 'branch', 'baseSha']) ||
        typeof value.worktree.path !== 'string' ||
        typeof value.worktree.branch !== 'string' ||
        typeof value.worktree.baseSha !== 'string')) {
    return null;
  }

  if (value.blocked !== null &&
      (!isRecord(value.blocked) ||
        !hasOnlyKeys(value.blocked, ['reason', 'stage', 'provider']) ||
        (value.blocked.reason !== 'provider_auth' && value.blocked.reason !== 'provider_quota') ||
        typeof value.blocked.stage !== 'string' ||
        (value.blocked.provider !== 'codex' && value.blocked.provider !== 'claude'))) {
    return null;
  }

  for (const session of value.sessions) {
    if (!isRecord(session) ||
        !hasOnlyKeys(session, ['recipient', 'provider', 'state']) ||
        typeof session.recipient !== 'string' ||
        (session.provider !== 'codex' && session.provider !== 'claude') ||
        (session.state !== 'QUEUED' && session.state !== 'RUNNING' &&
          session.state !== 'BLOCKED' && session.state !== 'COMPLETED')) {
      return null;
    }
  }

  return value as NativeRoomListRow;
}

function supervisorCredentials(): { socketPath: string; token: string } {
  const socketPath = process.env.ZIGRIX_SUPERVISOR_SOCKET;
  const token = process.env.ZIGRIX_SUPERVISOR_TOKEN;
  if (!socketPath || !token) {
    throw new SupervisorClientError('supervisor_unavailable', 'Native supervisor IPC is not configured');
  }
  return { socketPath, token };
}

async function callAuthenticatedSupervisor(method: 'room.project' | 'room.list' | 'room.steer', params: unknown): Promise<unknown> {
  const { socketPath, token } = supervisorCredentials();
  try {
    await authenticateSupervisorIpc(socketPath, token, DASHBOARD_SUPERVISOR_IPC_TIMEOUT_MS);
    return await callSupervisorIpc(socketPath, token, method, params, DASHBOARD_SUPERVISOR_IPC_TIMEOUT_MS);
  } catch (error) {
    throw asClientError(error);
  }
}

export const supervisorClient = {
  async projectRoom(input: { roomId: string }): Promise<RoomProjectionData> {
    return parseRoomProjection(await callAuthenticatedSupervisor('room.project', input), input);
  },
  async listRoomsSummary(input: { taskId?: string; limit?: number } = {}): Promise<NativeRoomListResult> {
    const result = await callAuthenticatedSupervisor('room.list', input);
    if (!isRecord(result) ||
        !hasOnlyKeys(result, ['generatedAt', 'rows', 'truncated']) ||
        !isTimestamp(result.generatedAt) || !Array.isArray(result.rows) || typeof result.truncated !== 'boolean') {
      invalidResult('room.list');
    }
    const rows: NativeRoomListRow[] = [];
    for (const value of result.rows) {
      const row = parseRoomListRow(value);
      if (!row) invalidResult('room.list');
      rows.push(row);
    }
    return { generatedAt: result.generatedAt, rows, truncated: result.truncated };
  },
  async listRooms(input: { taskId: string }): Promise<NativeRoomListResult> {
    return this.listRoomsSummary(input);
  },
  async steerRoom(input: NativeRoomSteerRequest): Promise<NativeRoomSteerResult> {
    return parseRoomSteerResult(
      await callAuthenticatedSupervisor('room.steer', input),
      { roomId: input.roomId, taskId: input.taskId, leaseEpoch: input.leaseEpoch },
    );
  },
};
