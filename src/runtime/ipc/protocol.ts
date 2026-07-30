export const SUPERVISOR_IPC_METHODS = [
  'hello',
  'ping',
  'recovery.requestProviderBlock',
  'recovery.ackAndRebind',
  'recovery.resumeWithMarker',
  'room.project',
  'room.steer',
  'room.list',
  'golden.run',
] as const;

export const SUPERVISOR_IPC_MAX_FRAME_BYTES = 1024 * 1024;
export const ROOM_LIST_MAX_ROW_BYTES = 64 * 1024;
export const ROOM_LIST_MAX_RESPONSE_BYTES = SUPERVISOR_IPC_MAX_FRAME_BYTES - 16 * 1024;

export type SupervisorIpcMethod = typeof SUPERVISOR_IPC_METHODS[number];
export type SupervisorIpcRequest = { id: string; token: string; method: SupervisorIpcMethod; params?: unknown };
export type SupervisorIpcSuccess = { id: string; ok: true; result: unknown };
export type SupervisorIpcFailure = { id: string; ok: false; error: { code: 'unauthorized' | 'invalid_request' | 'not_found' | 'capability_unsupported' | 'internal' | 'timeout' | 'protocol'; message: string } };
export type SupervisorIpcResponse = SupervisorIpcSuccess | SupervisorIpcFailure;
export type RoomListSession = {
  recipient: string;
  provider: 'codex' | 'claude';
  state: 'QUEUED' | 'RUNNING' | 'BLOCKED' | 'COMPLETED';
};

export type RoomListRow = {
  roomId: string;
  taskId: string | null;
  leaseEpoch: number | null;
  eventCount: number;
  steerCount: number;
  taskStatus: string;
  worktree: { path: string; branch: string; baseSha: string } | null;
  sessions: RoomListSession[];
  blocked: { reason: 'provider_auth' | 'provider_quota'; stage: string; provider: 'codex' | 'claude' } | null;
  lastPhase: string | null;
  lastEventAt: string | null;
  diagnostic?: 'manifest_invalid' | 'room_read_failed';
};

export type RoomListResult = {
  generatedAt: string;
  rows: RoomListRow[];
  truncated: boolean;
};

export const SUPERVISOR_IPC_ERROR_CODES: readonly SupervisorIpcFailure['error']['code'][] = [
  'unauthorized', 'invalid_request', 'not_found', 'capability_unsupported', 'internal', 'timeout', 'protocol',
];

export class SupervisorIpcError extends Error {
  constructor(
    public readonly code: SupervisorIpcFailure['error']['code'],
    message: string,
    public readonly requestId = '',
  ) {
    super(message);
    this.name = 'SupervisorIpcError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function candidateRequestId(value: unknown): string {
  if (!isRecord(value) || typeof value.id !== 'string' || value.id.length < 1 || value.id.length > 128) return '';
  return value.id;
}

export function parseRequest(raw: string): SupervisorIpcRequest {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new SupervisorIpcError('invalid_request', 'Invalid JSONL request'); }
  const requestId = candidateRequestId(value);
  if (!isRecord(value) || Object.keys(value).some((key) => !['id', 'token', 'method', 'params'].includes(key))) {
    throw new SupervisorIpcError('invalid_request', 'Invalid IPC request', requestId);
  }
  if (!requestId || typeof value.token !== 'string' || value.token.length > 256 || typeof value.method !== 'string') {
    throw new SupervisorIpcError('invalid_request', 'IPC request requires valid id, token, and method', requestId);
  }
  if (!(SUPERVISOR_IPC_METHODS as readonly string[]).includes(value.method)) {
    throw new SupervisorIpcError('invalid_request', 'Unknown IPC method', requestId);
  }
  return value as SupervisorIpcRequest;
}

export function parseResponse(raw: string, expectedId: string): SupervisorIpcResponse {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new SupervisorIpcError('protocol', 'Invalid supervisor IPC response'); }
  if (!isRecord(value) || value.id !== expectedId || typeof value.ok !== 'boolean') {
    throw new SupervisorIpcError('protocol', 'Supervisor IPC response envelope is invalid');
  }
  if (value.ok === true) {
    if (Object.keys(value).some((key) => !['id', 'ok', 'result'].includes(key)) || !('result' in value)) {
      throw new SupervisorIpcError('protocol', 'Supervisor IPC success response is invalid');
    }
    return value as SupervisorIpcSuccess;
  }
  if (Object.keys(value).some((key) => !['id', 'ok', 'error'].includes(key)) || !isRecord(value.error) ||
      Object.keys(value.error).some((key) => !['code', 'message'].includes(key)) ||
      !(SUPERVISOR_IPC_ERROR_CODES as readonly unknown[]).includes(value.error.code) || typeof value.error.message !== 'string') {
    throw new SupervisorIpcError('protocol', 'Supervisor IPC failure response is invalid');
  }
  return value as SupervisorIpcFailure;
}

export function isSupervisorIpcErrorCode(value: unknown): value is SupervisorIpcFailure['error']['code'] {
  return (SUPERVISOR_IPC_ERROR_CODES as readonly unknown[]).includes(value);
}
