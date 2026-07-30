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
  it('authenticates and sends room list IPC requests on a second connection', async () => {
    const token = 'c'.repeat(64);
    const rooms = [{ roomId: 'room-1', taskId: 'task-1', leaseEpoch: 1, eventCount: 2, steerCount: 3 }];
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
