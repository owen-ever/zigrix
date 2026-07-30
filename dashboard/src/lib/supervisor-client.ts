import crypto from 'node:crypto';
import net from 'node:net';

import type { RoomProjectionData } from '@/types/dashboard';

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

const IPC_TIMEOUT_MS = 5_000;
const MAX_FRAME_BYTES = 1024 * 1024;
const IPC_ERROR_CODES = new Set([
  'unauthorized', 'invalid_request', 'not_found', 'capability_unsupported', 'internal', 'timeout', 'protocol',
]);

type IpcResponse =
  | { id: string; ok: true; result: unknown }
  | { id: string; ok: false; error: { code: string; message: string } };

export class SupervisorClientError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SupervisorClientError';
  }
}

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

function parseResponse(raw: string, expectedId: string): IpcResponse {
  let response: unknown;
  try {
    response = JSON.parse(raw);
  } catch {
    throw new SupervisorClientError('protocol', 'Native supervisor IPC returned invalid JSON');
  }
  if (!isRecord(response) || response.id !== expectedId || typeof response.ok !== 'boolean') {
    throw new SupervisorClientError('protocol', 'Native supervisor IPC returned an invalid response');
  }
  if (response.ok === true) {
    if (Object.keys(response).some((key) => !['id', 'ok', 'result'].includes(key)) || !('result' in response)) {
      throw new SupervisorClientError('protocol', 'Native supervisor IPC returned an invalid response');
    }
    return response as IpcResponse;
  }
  if (Object.keys(response).some((key) => !['id', 'ok', 'error'].includes(key)) ||
      !isRecord(response.error) ||
      Object.keys(response.error).some((key) => !['code', 'message'].includes(key)) ||
      typeof response.error.code !== 'string' ||
      !IPC_ERROR_CODES.has(response.error.code) ||
      typeof response.error.message !== 'string') {
    throw new SupervisorClientError('protocol', 'Native supervisor IPC returned an invalid response');
  }
  return response as IpcResponse;
}

function callNativeSupervisor(
  socketPath: string,
  token: string,
  method: 'hello' | 'room.project' | 'room.list' | 'room.steer',
  params: unknown,
): Promise<unknown> {
  const id = crypto.randomUUID();
  const request = `${JSON.stringify({ id, token, method, params })}\n`;
  if (Buffer.byteLength(request, 'utf8') > MAX_FRAME_BYTES) {
    return Promise.reject(new SupervisorClientError('protocol', 'Native supervisor IPC request exceeded the frame limit'));
  }

  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let settled = false;
    let buffered = '';
    const finish = (complete: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      complete();
    };
    const timer = setTimeout(() => finish(() => {
      socket.destroy();
      reject(new SupervisorClientError('timeout', 'Native supervisor IPC timed out'));
    }), IPC_TIMEOUT_MS);

    socket.setEncoding('utf8');
    socket.once('error', () => finish(() => reject(new SupervisorClientError('supervisor_unavailable', 'Native supervisor IPC is unavailable'))));
    socket.once('close', () => finish(() => reject(new SupervisorClientError('protocol', 'Native supervisor IPC closed before responding'))));
    socket.on('connect', () => socket.write(request));
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      if (Buffer.byteLength(buffered, 'utf8') > MAX_FRAME_BYTES) {
        finish(() => {
          socket.destroy();
          reject(new SupervisorClientError('protocol', 'Native supervisor IPC response exceeded the frame limit'));
        });
      }
    });
    socket.once('end', () => {
      const newline = buffered.indexOf('\n');
      if (newline < 0 || buffered.slice(newline + 1).trim().length > 0) {
        finish(() => reject(new SupervisorClientError('protocol', 'Native supervisor IPC returned an invalid response')));
        return;
      }
      try {
        const response = parseResponse(buffered.slice(0, newline), id);
        if (!response.ok) {
          finish(() => reject(new SupervisorClientError(response.error.code, response.error.message)));
        } else {
          finish(() => resolve(response.result));
        }
      } catch (error) {
        finish(() => reject(error));
      }
    });
  });
}

async function authenticateSupervisor(socketPath: string, token: string): Promise<void> {
  const nonce = crypto.randomBytes(32).toString('hex');
  const result = await callNativeSupervisor(socketPath, '', 'hello', { nonce });
  if (!isRecord(result) ||
      Object.keys(result).some((key) => !['nonce', 'proof'].includes(key)) ||
      result.nonce !== nonce ||
      typeof result.proof !== 'string' ||
      !/^[a-f0-9]{64}$/.test(result.proof)) {
    throw new SupervisorClientError('protocol', 'Native supervisor hello proof is invalid');
  }
  const expected = crypto.createHmac('sha256', token).update(`zigrix-supervisor-v1\0${nonce}`).digest();
  const actual = Buffer.from(result.proof, 'hex');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new SupervisorClientError('unauthorized', 'Native supervisor hello proof mismatch');
  }
}

async function callAuthenticatedSupervisor(method: 'room.project' | 'room.list' | 'room.steer', params: unknown): Promise<unknown> {
  const { socketPath, token } = supervisorCredentials();
  await authenticateSupervisor(socketPath, token);
  return callNativeSupervisor(socketPath, token, method, params);
}

export const supervisorClient = {
  projectRoom(input: { roomId: string }): Promise<RoomProjectionData> {
    return callAuthenticatedSupervisor('room.project', input) as Promise<RoomProjectionData>;
  },
  async listRoomsSummary(input: { taskId?: string; limit?: number } = {}): Promise<NativeRoomListResult> {
    const result = await callAuthenticatedSupervisor('room.list', input);
    if (!isRecord(result) ||
        !hasOnlyKeys(result, ['generatedAt', 'rows', 'truncated']) ||
        !isTimestamp(result.generatedAt) || !Array.isArray(result.rows) || typeof result.truncated !== 'boolean') {
      throw new SupervisorClientError('protocol', 'Native supervisor room.list response is invalid');
    }
    const rows: NativeRoomListRow[] = [];
    for (const value of result.rows) {
      const row = parseRoomListRow(value);
      if (!row) {
        throw new SupervisorClientError('protocol', 'Native supervisor room.list response is invalid');
      }
      rows.push(row);
    }
    return { generatedAt: result.generatedAt, rows, truncated: result.truncated };
  },
  async listRooms(input: { taskId: string }): Promise<NativeRoomListResult> {
    return this.listRoomsSummary(input);
  },

  steerRoom(input: NativeRoomSteerRequest): Promise<NativeRoomSteerResult> {
    return callAuthenticatedSupervisor('room.steer', input) as Promise<NativeRoomSteerResult>;
  },
};
