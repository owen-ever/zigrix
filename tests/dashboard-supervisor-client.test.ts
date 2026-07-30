import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DASHBOARD_SUPERVISOR_IPC_ERROR_CODES,
  DASHBOARD_SUPERVISOR_IPC_MAX_FRAME_BYTES,
  DASHBOARD_SUPERVISOR_IPC_TIMEOUT_MS,
  SupervisorClientError,
  supervisorClient,
} from '../dashboard/src/lib/supervisor-client.js';
import { SUPERVISOR_IPC_TIMEOUT_MS } from '../src/runtime/ipc/client.js';
import { SUPERVISOR_IPC_ERROR_CODES, SUPERVISOR_IPC_MAX_FRAME_BYTES } from '../src/runtime/ipc/protocol.js';
import { createZigrixStore } from '../dashboard/src/lib/zigrix-store.js';

type Request = { id: string; token: string; method: string; params: Record<string, unknown> };

const originalSocket = process.env.ZIGRIX_SUPERVISOR_SOCKET;
const originalToken = process.env.ZIGRIX_SUPERVISOR_TOKEN;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  process.env.ZIGRIX_SUPERVISOR_SOCKET = originalSocket;
  process.env.ZIGRIX_SUPERVISOR_TOKEN = originalToken;
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function startServer(handler: (request: Request, connection: number) => unknown): Promise<{ socketPath: string; requests: Request[] }> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-dashboard-ipc-'));
  const socketPath = path.join(directory, 'supervisor.sock');
  const requests: Request[] = [];
  let connections = 0;
  const server = net.createServer((socket) => {
    let raw = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      raw += chunk;
      const newline = raw.indexOf('\n');
      if (newline < 0) return;
      const request = JSON.parse(raw.slice(0, newline)) as Request;
      requests.push(request);
      connections += 1;
      socket.end(`${JSON.stringify(handler(request, connections))}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  cleanups.push(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { socketPath, requests };
}

function configure(socketPath: string, token: string): void {
  process.env.ZIGRIX_SUPERVISOR_SOCKET = socketPath;
  process.env.ZIGRIX_SUPERVISOR_TOKEN = token;
}

function proof(token: string, nonce: unknown): string {
  return crypto.createHmac('sha256', token).update(`zigrix-supervisor-v1\0${nonce}`).digest('hex');
}
function validRoomProjection(): Record<string, unknown> {
  return {
    roomId: 'room-1',
    taskId: 'task-1',
    leaseEpoch: 1,
    events: [{ roomId: 'room-1', taskId: 'task-1', seq: 1, leaseEpoch: 1, phase: 'ROOM_CREATED', timestamp: '2026-07-30T00:00:00.000Z' }],
    blocked: null,
    steers: [{ roomId: 'room-1', steerId: 'steer-1', seq: 1, status: 'delivered', transport: 'codex', recipient: 'codex:primary', kind: 'interrupt' }],
  };
}
function adoptedRoomProjection(): Record<string, unknown> {
  return {
    ...validRoomProjection(),
    leaseEpoch: 2,
    events: [
      { roomId: 'room-1', taskId: 'task-1', seq: 1, leaseEpoch: 1, phase: 'ROOM_CREATED', timestamp: '2026-07-30T00:00:00.000Z' },
      { roomId: 'room-1', taskId: 'task-1', seq: 2, leaseEpoch: 2, phase: 'ROOM_ADOPTED', timestamp: '2026-07-30T00:01:00.000Z' },
    ],
  };
}


function validRoomRow(): Record<string, unknown> {
  return {
    roomId: 'room-1',
    taskId: 'task-1',
    leaseEpoch: 1,
    eventCount: 2,
    steerCount: 3,
    taskStatus: 'RUNNING',
    worktree: { path: '/workspace/task-1', branch: 'task-1', baseSha: 'abc123' },
    sessions: [{ recipient: 'codex:primary', provider: 'codex', state: 'RUNNING' }],
    blocked: { reason: 'provider_quota', stage: 'worker_await', provider: 'codex' },
    lastPhase: 'ROOM_BLOCKED',
    lastEventAt: '2026-07-30T00:00:00.000Z',
    diagnostic: 'manifest_invalid',
  };
}

describe('dashboard supervisor client', () => {
  it('authenticates the supervisor before sending the bearer token on a separate project connection', async () => {
    const token = 'a'.repeat(64);
    const server = await startServer((request) => request.method === 'hello'
      ? { id: request.id, ok: true, result: { nonce: request.params.nonce, proof: proof(token, request.params.nonce) } }
      : { id: request.id, ok: true, result: validRoomProjection() });
    configure(server.socketPath, token);

    await expect(supervisorClient.projectRoom({ roomId: 'room-1' })).resolves.toEqual(validRoomProjection());
    expect(server.requests).toHaveLength(2);
    expect(server.requests[0]).toMatchObject({ method: 'hello', token: '' });
    expect(server.requests[1]).toEqual(expect.objectContaining({ method: 'room.project', token, params: { roomId: 'room-1' } }));
  });
  it.each([
    ['returns a projection for a different requested room', { ...validRoomProjection(), roomId: 'room-2' }],
    ['contains an event for another room', { ...validRoomProjection(), events: [{ roomId: 'room-2', taskId: 'task-1', seq: 1, leaseEpoch: 1, phase: 'ROOM_CREATED', timestamp: '2026-07-30T00:00:00.000Z' }] }],
    ['contains an out-of-enum event phase', { ...validRoomProjection(), events: [{ roomId: 'room-1', taskId: 'task-1', seq: 1, leaseEpoch: 1, phase: 'UNKNOWN', timestamp: '2026-07-30T00:00:00.000Z' }] }],
    ['contains a steer for another room', { ...validRoomProjection(), steers: [{ roomId: 'room-2', steerId: 'steer-1', seq: 1, status: 'delivered', transport: 'codex', recipient: 'codex:primary', kind: 'interrupt' }] }],
    ['contains an event lease epoch ahead of the projection', { ...validRoomProjection(), events: [{ roomId: 'room-1', taskId: 'task-1', seq: 1, leaseEpoch: 2, phase: 'ROOM_CREATED', timestamp: '2026-07-30T00:00:00.000Z' }] }],
  ])('rejects a projection that %s', async (_description, projection) => {
    const token = 'a'.repeat(64);
    const server = await startServer((request) => request.method === 'hello'
      ? { id: request.id, ok: true, result: { nonce: request.params.nonce, proof: proof(token, request.params.nonce) } }
      : { id: request.id, ok: true, result: projection });
    configure(server.socketPath, token);

    await expect(supervisorClient.projectRoom({ roomId: 'room-1' })).rejects.toMatchObject<Partial<SupervisorClientError>>({ code: 'protocol' });
  });
  it('accepts retained pre-adoption history for project and steer responses', async () => {
    const token = 'g'.repeat(64);
    const projection = adoptedRoomProjection();
    const server = await startServer((request) => request.method === 'hello'
      ? { id: request.id, ok: true, result: { nonce: request.params.nonce, proof: proof(token, request.params.nonce) } }
      : { id: request.id, ok: true, result: request.method === 'room.steer' ? { projection } : projection });
    configure(server.socketPath, token);

    await expect(supervisorClient.projectRoom({ roomId: 'room-1' })).resolves.toEqual(projection);
    await expect(supervisorClient.steerRoom({
      roomId: 'room-1', taskId: 'task-1', leaseEpoch: 2, action: 'interrupt', recipient: 'codex:primary',
      idempotencyKey: 'adopted-idempotency-key', payload: { command: 'stop' }, actor: 'verified-user',
    })).resolves.toEqual({ projection });
  });
  it('rejects a steer response bound to another task', async () => {
    const token = 'h'.repeat(64);
    const projection = {
      ...validRoomProjection(),
      taskId: 'task-2',
      events: [{ roomId: 'room-1', taskId: 'task-2', seq: 1, leaseEpoch: 1, phase: 'ROOM_CREATED', timestamp: '2026-07-30T00:00:00.000Z' }],
    };
    const server = await startServer((request) => request.method === 'hello'
      ? { id: request.id, ok: true, result: { nonce: request.params.nonce, proof: proof(token, request.params.nonce) } }
      : { id: request.id, ok: true, result: { projection } });
    configure(server.socketPath, token);

    await expect(supervisorClient.steerRoom({
      roomId: 'room-1', taskId: 'task-1', leaseEpoch: 1, action: 'interrupt', recipient: 'codex:primary',
      idempotencyKey: 'cross-wired-idempotency-key', payload: { command: 'stop' }, actor: 'verified-user',
    })).rejects.toMatchObject<Partial<SupervisorClientError>>({ code: 'protocol' });
  });
  it('parses fully populated room list summaries and keeps the rows shape consumed by zigrix-store', async () => {
    const token = 'c'.repeat(64);
    const rooms = [validRoomRow()];
    const summary = { generatedAt: '2026-07-30T00:00:00.000Z', rows: rooms, truncated: false };
    const server = await startServer((request) => request.method === 'hello'
      ? { id: request.id, ok: true, result: { nonce: request.params.nonce, proof: proof(token, request.params.nonce) } }
      : { id: request.id, ok: true, result: summary });
    configure(server.socketPath, token);

    await expect(supervisorClient.listRooms({ taskId: 'task-1' })).resolves.toEqual(summary);
    await expect(supervisorClient.listRoomsSummary({ taskId: 'task-1' })).resolves.toEqual(summary);
    expect(server.requests).toHaveLength(4);
    expect(server.requests[0]).toMatchObject({ method: 'hello', token: '' });
    expect(server.requests[1]).toMatchObject({ method: 'room.list', token, params: { taskId: 'task-1' } });
  });
  it('fails closed when a truncated room list would omit conversation or signature rooms', async () => {
    const token = 'e'.repeat(64);
    const summary = { generatedAt: '2026-07-30T00:00:00.000Z', rows: [validRoomRow()], truncated: true };
    const server = await startServer((request) => request.method === 'hello'
      ? { id: request.id, ok: true, result: { nonce: request.params.nonce, proof: proof(token, request.params.nonce) } }
      : { id: request.id, ok: true, result: summary });
    configure(server.socketPath, token);
    const store = createZigrixStore({ zigrixHome: process.cwd() });

    await expect(store.loadTaskConversation('task-1')).rejects.toMatchObject({ code: 'supervisor_truncated' });
    await expect(store.getTaskRoomSignature('task-1')).rejects.toMatchObject({ code: 'supervisor_truncated' });
    expect(server.requests).toHaveLength(4);
    expect(server.requests.filter((request) => request.method === 'room.project')).toHaveLength(0);
  });

  it.each([
    ['is missing a required field', (() => {
      const { taskStatus: _, ...row } = validRoomRow();
      return row;
    })()],
    ['has an unknown key', { ...validRoomRow(), unexpected: true }],
    ['has an out-of-enum session provider', {
      ...validRoomRow(),
      sessions: [{ recipient: 'unknown:primary', provider: 'unknown', state: 'RUNNING' }],
    }],
    ['has an out-of-enum blocked reason', {
      ...validRoomRow(),
      blocked: { reason: 'provider_error', stage: 'worker_await', provider: 'codex' },
    }],
    ['has a non-numeric event count', { ...validRoomRow(), eventCount: '2' }],
    ['has a negative lease epoch', { ...validRoomRow(), leaseEpoch: -1 }],
    ['has a fractional lease epoch', { ...validRoomRow(), leaseEpoch: 1.5 }],
    ['has an unsafe lease epoch', { ...validRoomRow(), leaseEpoch: Number.MAX_SAFE_INTEGER + 1 }],
    ['has a negative event count', { ...validRoomRow(), eventCount: -1 }],
    ['has a fractional event count', { ...validRoomRow(), eventCount: 1.5 }],
    ['has an unsafe event count', { ...validRoomRow(), eventCount: Number.MAX_SAFE_INTEGER + 1 }],
    ['has a negative steer count', { ...validRoomRow(), steerCount: -1 }],
    ['has a fractional steer count', { ...validRoomRow(), steerCount: 1.5 }],
    ['has an unsafe steer count', { ...validRoomRow(), steerCount: Number.MAX_SAFE_INTEGER + 1 }],
  ])('rejects a room list row that %s with a protocol error', async (_description, row) => {
    const token = 'd'.repeat(64);
    const summary = { generatedAt: '2026-07-30T00:00:00.000Z', rows: [row], truncated: false };
    const server = await startServer((request) => request.method === 'hello'
      ? { id: request.id, ok: true, result: { nonce: request.params.nonce, proof: proof(token, request.params.nonce) } }
      : { id: request.id, ok: true, result: summary });
    configure(server.socketPath, token);

    await expect(supervisorClient.listRoomsSummary()).rejects.toMatchObject<Partial<SupervisorClientError>>({ code: 'protocol' });
  });
  it('authenticates and sends steer IPC requests on a second connection', async () => {
    const token = 'b'.repeat(64);
    const server = await startServer((request) => request.method === 'hello'
      ? { id: request.id, ok: true, result: { nonce: request.params.nonce, proof: proof(token, request.params.nonce) } }
      : { id: request.id, ok: true, result: { projection: validRoomProjection() } });
    configure(server.socketPath, token);

    const input = {
      roomId: 'room-1',
      taskId: 'task-1',
      leaseEpoch: 1,
      action: 'interrupt' as const,
      recipient: 'codex:primary',
      idempotencyKey: 'idempotency-key',
      payload: { command: 'stop' },
      actor: 'verified-user',
    };
    await expect(supervisorClient.steerRoom(input)).resolves.toEqual({ projection: validRoomProjection() });
    expect(server.requests).toHaveLength(2);
    expect(server.requests[1]).toEqual(expect.objectContaining({ method: 'room.steer', token, params: input }));
  });


  it('rejects a bad hello proof without sending the bearer token', async () => {
    const server = await startServer((request) => ({ id: request.id, ok: true, result: { nonce: request.params.nonce, proof: '0'.repeat(64) } }));
    configure(server.socketPath, 'a'.repeat(64));

    await expect(supervisorClient.projectRoom({ roomId: 'room-1' })).rejects.toMatchObject<Partial<SupervisorClientError>>({ code: 'unauthorized' });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0].token).toBe('');
  });
  it('rejects a token that cannot authenticate the server identity', async () => {
    const serverToken = 'b'.repeat(64);
    const server = await startServer((request) => ({
      id: request.id,
      ok: true,
      result: { nonce: request.params.nonce, proof: proof(serverToken, request.params.nonce) },
    }));
    configure(server.socketPath, 'a'.repeat(64));

    await expect(supervisorClient.projectRoom({ roomId: 'room-1' })).rejects.toMatchObject<Partial<SupervisorClientError>>({ code: 'unauthorized' });
    expect(server.requests).toHaveLength(1);
  });

  it('rejects malformed response envelopes and missing supervisor credentials', async () => {
    const token = 'a'.repeat(64);
    const server = await startServer((request) => ({ id: `${request.id}-wrong`, ok: true, result: {} }));
    configure(server.socketPath, token);
    await expect(supervisorClient.projectRoom({ roomId: 'room-1' })).rejects.toMatchObject<Partial<SupervisorClientError>>({ code: 'protocol' });

    delete process.env.ZIGRIX_SUPERVISOR_SOCKET;
    delete process.env.ZIGRIX_SUPERVISOR_TOKEN;
    await expect(supervisorClient.projectRoom({ roomId: 'room-1' })).rejects.toMatchObject<Partial<SupervisorClientError>>({ code: 'supervisor_unavailable' });
  });
  it('rejects malformed room projection and steer response shapes', async () => {
    const token = 'f'.repeat(64);
    const server = await startServer((request) => request.method === 'hello'
      ? { id: request.id, ok: true, result: { nonce: request.params.nonce, proof: proof(token, request.params.nonce) } }
      : { id: request.id, ok: true, result: request.method === 'room.steer' ? { projection: { roomId: 'room-1' } } : { roomId: 'room-1' } });
    configure(server.socketPath, token);

    await expect(supervisorClient.projectRoom({ roomId: 'room-1' })).rejects.toMatchObject<Partial<SupervisorClientError>>({ code: 'protocol' });
    await expect(supervisorClient.steerRoom({
      roomId: 'room-1', taskId: 'task-1', leaseEpoch: 1, action: 'interrupt', recipient: 'codex:primary',
      idempotencyKey: 'idempotency-key', payload: { command: 'stop' }, actor: 'verified-user',
    })).rejects.toMatchObject<Partial<SupervisorClientError>>({ code: 'protocol' });
  });

  it('uses the canonical IPC transport limits, error codes, and timeout', () => {
    expect(DASHBOARD_SUPERVISOR_IPC_TIMEOUT_MS).toBe(SUPERVISOR_IPC_TIMEOUT_MS);
    expect(DASHBOARD_SUPERVISOR_IPC_MAX_FRAME_BYTES).toBe(SUPERVISOR_IPC_MAX_FRAME_BYTES);
    expect(DASHBOARD_SUPERVISOR_IPC_ERROR_CODES).toBe(SUPERVISOR_IPC_ERROR_CODES);
    expect(DASHBOARD_SUPERVISOR_IPC_MAX_FRAME_BYTES).toBe(1024 * 1024);
    expect(DASHBOARD_SUPERVISOR_IPC_ERROR_CODES).toEqual([
      'unauthorized', 'invalid_request', 'not_found', 'capability_unsupported', 'internal', 'timeout', 'protocol',
    ]);
  });
});
