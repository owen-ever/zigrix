import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { SupervisorClientError, supervisorClient } from '../dashboard/src/lib/supervisor-client.js';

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
      : { id: request.id, ok: true, result: { roomId: 'room-1' } });
    configure(server.socketPath, token);

    await expect(supervisorClient.projectRoom({ roomId: 'room-1', actorId: 'verified-user' })).resolves.toEqual({ roomId: 'room-1' });
    expect(server.requests).toHaveLength(2);
    expect(server.requests[0]).toMatchObject({ method: 'hello', token: '' });
    expect(server.requests[1]).toMatchObject({ method: 'room.project', token, params: { roomId: 'room-1', actorId: 'verified-user' } });
  });
  it('parses fully populated room list summaries and keeps the rows shape consumed by zigrix-store', async () => {
    const token = 'c'.repeat(64);
    const rooms = [validRoomRow()];
    const summary = { generatedAt: '2026-07-30T00:00:00.000Z', rows: rooms, truncated: false };
    const server = await startServer((request) => request.method === 'hello'
      ? { id: request.id, ok: true, result: { nonce: request.params.nonce, proof: proof(token, request.params.nonce) } }
      : { id: request.id, ok: true, result: summary });
    configure(server.socketPath, token);

    await expect(supervisorClient.listRooms({ taskId: 'task-1' })).resolves.toEqual(rooms);
    await expect(supervisorClient.listRoomsSummary({ taskId: 'task-1' })).resolves.toEqual(summary);
    expect(server.requests).toHaveLength(4);
    expect(server.requests[0]).toMatchObject({ method: 'hello', token: '' });
    expect(server.requests[1]).toMatchObject({ method: 'room.list', token, params: { taskId: 'task-1' } });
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
      : { id: request.id, ok: true, result: { projection: { roomId: 'room-1' } } });
    configure(server.socketPath, token);

    await expect(supervisorClient.steerRoom({
      roomId: 'room-1', actorId: 'verified-user', leaseEpoch: 1, idempotencyKey: 'idempotency-key', action: 'interrupt', text: 'stop',
    })).resolves.toEqual({ projection: { roomId: 'room-1' } });
    expect(server.requests).toHaveLength(2);
    expect(server.requests[1]).toMatchObject({ method: 'room.steer', token });
  });


  it('rejects a bad hello proof without sending the bearer token', async () => {
    const server = await startServer((request) => ({ id: request.id, ok: true, result: { nonce: request.params.nonce, proof: '0'.repeat(64) } }));
    configure(server.socketPath, 'a'.repeat(64));

    await expect(supervisorClient.projectRoom({ roomId: 'room-1', actorId: 'verified-user' })).rejects.toMatchObject<Partial<SupervisorClientError>>({ code: 'unauthorized' });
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

    await expect(supervisorClient.projectRoom({ roomId: 'room-1', actorId: 'verified-user' })).rejects.toMatchObject<Partial<SupervisorClientError>>({ code: 'unauthorized' });
    expect(server.requests).toHaveLength(1);
  });

  it('rejects malformed response envelopes and missing supervisor credentials', async () => {
    const token = 'a'.repeat(64);
    const server = await startServer((request) => ({ id: `${request.id}-wrong`, ok: true, result: {} }));
    configure(server.socketPath, token);
    await expect(supervisorClient.projectRoom({ roomId: 'room-1', actorId: 'verified-user' })).rejects.toMatchObject<Partial<SupervisorClientError>>({ code: 'protocol' });

    delete process.env.ZIGRIX_SUPERVISOR_SOCKET;
    delete process.env.ZIGRIX_SUPERVISOR_TOKEN;
    await expect(supervisorClient.projectRoom({ roomId: 'room-1', actorId: 'verified-user' })).rejects.toMatchObject<Partial<SupervisorClientError>>({ code: 'supervisor_unavailable' });
  });
});
