import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ verifySession: vi.fn(), getDashboardConfig: vi.fn() }));
const supervisor = vi.hoisted(() => {
  class SupervisorClientError extends Error {
    constructor(public readonly code: string, message: string) { super(message); }
  }
  return { SupervisorClientError, client: { projectRoom: vi.fn(), steerRoom: vi.fn() } };
});

vi.mock('@/lib/auth', () => ({
  SESSION_COOKIE_NAME: 'zigrix-dashboard-session',
  verifySession: auth.verifySession,
  getDashboardConfig: auth.getDashboardConfig,
}));
vi.mock('@/lib/supervisor-client', () => ({
  SupervisorClientError: supervisor.SupervisorClientError,
  supervisorClient: supervisor.client,
}));

import { GET as projectRoom } from '../dashboard/src/app/api/rooms/[roomId]/route.js';
import { POST as steerRoom } from '../dashboard/src/app/api/rooms/[roomId]/steer/route.js';

function request(url: string, init: ConstructorParameters<typeof NextRequest>[1] = {}): NextRequest {
  return new NextRequest(url, init);
}

beforeEach(() => {
  vi.resetAllMocks();
  auth.getDashboardConfig.mockReturnValue({ corsOrigins: [] });
  auth.verifySession.mockResolvedValue({ username: 'verified-session-actor' });
});

describe('dashboard room routes', () => {
  it('returns 401 for no session and 403 for a disallowed origin', async () => {
    auth.verifySession.mockResolvedValueOnce(null);
    await expect(projectRoom(request('http://dashboard.test/api/rooms/r1'), { params: Promise.resolve({ roomId: 'r1' }) })).resolves.toMatchObject({ status: 401 });

    const response = await projectRoom(request('http://dashboard.test/api/rooms/r1', { headers: { origin: 'https://other.test' } }), { params: Promise.resolve({ roomId: 'r1' }) });
    expect(response.status).toBe(403);
    expect(supervisor.client.projectRoom).not.toHaveBeenCalled();
  });

  it('derives the actor from the verified session and makes room authorization failures indistinguishable', async () => {
    supervisor.client.projectRoom.mockResolvedValueOnce({ roomId: 'r1' });
    const projected = await projectRoom(request('http://dashboard.test/api/rooms/r1'), { params: Promise.resolve({ roomId: 'r1' }) });
    expect(projected.status).toBe(200);
    expect(supervisor.client.projectRoom).toHaveBeenCalledWith({ roomId: 'r1' });

    for (const code of ['not_found', 'room_not_found', 'room_unauthorized']) {
      supervisor.client.projectRoom.mockRejectedValueOnce(new supervisor.SupervisorClientError(code, 'hidden'));
      const response = await projectRoom(request('http://dashboard.test/api/rooms/r1'), { params: Promise.resolve({ roomId: 'r1' }) });
      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toEqual({ error: 'Not found' });
    }
  });
  it('returns only the typed provider block state to the client', async () => {
    supervisor.client.projectRoom.mockResolvedValueOnce({
      roomId: 'r1',
      taskId: 'TASK-1',
      leaseEpoch: 1,
      events: [{ roomId: 'r1', taskId: 'TASK-1', seq: 2, leaseEpoch: 1, phase: 'ROOM_BLOCKED', timestamp: '2026-07-30T00:00:00.000Z' }],
      blocked: { reason: 'provider_quota', stage: 'worker_await', provider: 'codex' },
      steers: [],
    });
    const response = await projectRoom(request('http://dashboard.test/api/rooms/r1'), { params: Promise.resolve({ roomId: 'r1' }) });
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload).toEqual({
      roomId: 'r1',
      taskId: 'TASK-1',
      leaseEpoch: 1,
      events: [{ roomId: 'r1', taskId: 'TASK-1', seq: 2, leaseEpoch: 1, phase: 'ROOM_BLOCKED', timestamp: '2026-07-30T00:00:00.000Z' }],
      blocked: { reason: 'provider_quota', stage: 'worker_await', provider: 'codex' },
      steers: [],
    });
    expect(payload).not.toHaveProperty('payload');
  });

  it('rejects oversized steer bodies before IPC and does not log raw steer payloads', async () => {
    const rawPayload = 'sensitive-steer-payload';
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const oversized = request('http://dashboard.test/api/rooms/r1/steer', {
      method: 'POST',
      headers: { 'content-length': String(2 * 1024 * 1024) },
      body: JSON.stringify({ text: rawPayload }),
    });
    const tooLarge = await steerRoom(oversized, { params: Promise.resolve({ roomId: 'r1' }) });
    expect(tooLarge.status).toBe(413);
    expect(supervisor.client.steerRoom).not.toHaveBeenCalled();

    supervisor.client.projectRoom.mockResolvedValueOnce({ roomId: 'r1', taskId: 'TASK-1', leaseEpoch: 1, events: [], steers: [] });
    supervisor.client.steerRoom.mockRejectedValueOnce(new Error(rawPayload));
    const unavailable = await steerRoom(request('http://dashboard.test/api/rooms/r1/steer', {
      method: 'POST',
      body: JSON.stringify({ idempotencyKey: 'idempotency-key', action: 'interrupt', text: 'hello', recipient: 'codex:runner' }),
    }), { params: Promise.resolve({ roomId: 'r1' }) });
    expect(unavailable.status).toBe(502);
    expect(error).toHaveBeenCalledWith('[room-steer] Native supervisor request failed');
    expect(error).not.toHaveBeenCalledWith(expect.stringContaining(rawPayload));
    error.mockRestore();
  });
  it('sends each closed native steer request with the verified session actor', async () => {
    const projection = { roomId: 'r1', taskId: 'TASK-1', leaseEpoch: 7, events: [], steers: [] };
    supervisor.client.projectRoom.mockResolvedValue(projection);
    supervisor.client.steerRoom.mockResolvedValue({ projection });

    const post = (body: Record<string, unknown>) => steerRoom(request('http://dashboard.test/api/rooms/r1/steer', {
      method: 'POST',
      body: JSON.stringify(body),
    }), { params: Promise.resolve({ roomId: 'r1' }) });

    await post({ action: 'interrupt', idempotencyKey: 'interrupt-key', recipient: 'codex:worker', text: 'stop', browserActorId: 'browser-1' });
    expect(supervisor.client.steerRoom).toHaveBeenLastCalledWith({
      roomId: 'r1', taskId: 'TASK-1', leaseEpoch: 7, action: 'interrupt', recipient: 'codex:worker',
      idempotencyKey: 'interrupt-key', payload: { text: 'stop', browserActorId: 'browser-1' }, actor: 'verified-session-actor',
    });

    await post({ action: 'redirect', idempotencyKey: 'redirect-key', recipient: 'claude:worker', text: 'continue' });
    expect(supervisor.client.steerRoom).toHaveBeenLastCalledWith({
      roomId: 'r1', taskId: 'TASK-1', leaseEpoch: 7, action: 'redirect', recipient: 'claude:worker',
      interruptIdempotencyKey: 'redirect-key:interrupt', inputIdempotencyKey: 'redirect-key:input',
      payload: { text: 'continue' }, actor: 'verified-session-actor',
    });

    await post({ action: 'assume_delivered', steerId: 'steer-1' });
    expect(supervisor.client.steerRoom).toHaveBeenLastCalledWith({
      roomId: 'r1', taskId: 'TASK-1', leaseEpoch: 7, action: 'assume_delivered', steerId: 'steer-1', actor: 'verified-session-actor',
    });

    await post({ action: 'resend', steerId: 'steer-2' });
    expect(supervisor.client.steerRoom).toHaveBeenLastCalledWith({
      roomId: 'r1', taskId: 'TASK-1', leaseEpoch: 7, action: 'resend', steerId: 'steer-2', actor: 'verified-session-actor',
    });
  });

  it('rejects untrusted actor fields and invalid action-specific request bodies', async () => {
    const post = (body: Record<string, unknown>) => steerRoom(request('http://dashboard.test/api/rooms/r1/steer', {
      method: 'POST',
      body: JSON.stringify(body),
    }), { params: Promise.resolve({ roomId: 'r1' }) });

    for (const body of [
      { action: 'interrupt', idempotencyKey: 'key', recipient: 'codex:worker', actor: 'forged' },
      { action: 'interrupt', idempotencyKey: 'key', recipient: 'invalid:worker' },
      { action: 'redirect', recipient: 'claude:worker' },
      { action: 'resend', steerId: 'steer-1', recipient: 'codex:worker' },
      { action: 'assume_delivered', steerId: 'steer-1', text: 'forbidden' },
    ]) {
      const response = await post(body);
      expect(response.status).toBe(400);
    }
    expect(supervisor.client.projectRoom).not.toHaveBeenCalled();
    expect(supervisor.client.steerRoom).not.toHaveBeenCalled();
  });

  it('preserves steer 401, 403, and indistinguishable 404 responses', async () => {
    auth.verifySession.mockResolvedValueOnce(null);
    await expect(steerRoom(request('http://dashboard.test/api/rooms/r1/steer', { method: 'POST' }), {
      params: Promise.resolve({ roomId: 'r1' }),
    })).resolves.toMatchObject({ status: 401 });

    const forbidden = await steerRoom(request('http://dashboard.test/api/rooms/r1/steer', {
      method: 'POST', headers: { origin: 'https://other.test' },
    }), { params: Promise.resolve({ roomId: 'r1' }) });
    expect(forbidden.status).toBe(403);

    supervisor.client.projectRoom.mockRejectedValueOnce(new supervisor.SupervisorClientError('room_unauthorized', 'hidden'));
    const missing = await steerRoom(request('http://dashboard.test/api/rooms/r1/steer', {
      method: 'POST',
      body: JSON.stringify({ action: 'interrupt', idempotencyKey: 'key', recipient: 'codex:worker' }),
    }), { params: Promise.resolve({ roomId: 'r1' }) });
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toEqual({ error: 'Not found' });
  });
});
