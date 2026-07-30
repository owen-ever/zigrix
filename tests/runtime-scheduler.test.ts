import { describe, expect, it } from 'vitest';

import { RoomScheduler } from '../src/runtime/scheduler.js';

describe('room scheduler', () => {
  it('enforces room and global caps while preserving round-robin room admission', () => {
    const scheduler = new RoomScheduler({ perRoomCap: 2, globalCap: 3 });
    scheduler.enqueue({ id: 'a1', roomId: 'a', provider: 'codex' });
    scheduler.enqueue({ id: 'a2', roomId: 'a', provider: 'codex' });
    scheduler.enqueue({ id: 'a3', roomId: 'a', provider: 'codex' });
    scheduler.enqueue({ id: 'b1', roomId: 'b', provider: 'claude' });
    scheduler.enqueue({ id: 'b2', roomId: 'b', provider: 'claude' });

    expect(scheduler.list('a').map((session) => session.state)).toEqual(['RUNNING', 'RUNNING', 'QUEUED']);
    expect(scheduler.list('b').map((session) => session.state)).toEqual(['RUNNING', 'QUEUED']);
    scheduler.complete('a1');
    expect(scheduler.get('a3')).toMatchObject({ state: 'RUNNING' });
    expect(scheduler.get('b2')).toMatchObject({ state: 'QUEUED' });
  });

  it('surfaces provider auth and quota failures as blocked without affecting another room', () => {
    const scheduler = new RoomScheduler({ perRoomCap: 1, globalCap: 2 });
    scheduler.enqueue({ id: 'a', roomId: 'room-a', provider: 'codex' });
    scheduler.enqueue({ id: 'b', roomId: 'room-b', provider: 'claude' });
    scheduler.block('a', 'provider_auth');
    expect(scheduler.get('a')).toMatchObject({ state: 'BLOCKED', blockReason: 'provider_auth' });
    expect(scheduler.get('b')).toMatchObject({ state: 'RUNNING' });
    scheduler.block('b', 'provider_quota');
    expect(scheduler.get('b')).toMatchObject({ state: 'BLOCKED', blockReason: 'provider_quota' });
  });
});
