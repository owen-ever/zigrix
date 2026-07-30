import { readRoomEvents, ROOM_EVENT_DEFAULT_MAXIMUM_BYTES, type RoomEvent, type RoomEventPhase } from '../../state/room-events.js';
import { ROOM_MANIFEST_DEFAULT_MAXIMUM_BYTES, readRoomManifest } from './manifest.js';
import { readSteerJournal, STEER_JOURNAL_DEFAULT_MAXIMUM_BYTES } from '../steer/journal.js';
import { projectSteerJournal, type SteerProjection } from '../steer/projection.js';

export type RoomProjectionEvent = {
  roomId: string;
  taskId: string;
  seq: number;
  leaseEpoch: number;
  phase: RoomEventPhase;
  timestamp: string;
};
export type RoomBlockedProjection = {
  reason: 'provider_auth' | 'provider_quota';
  stage: string;
  provider: 'codex' | 'claude';
};

export type RoomProjection = {
  roomId: string;
  taskId: string;
  leaseEpoch: number;
  events: RoomProjectionEvent[];
  blocked: RoomBlockedProjection | null;
  steers: SteerProjection[];
};

function redactEvent(event: RoomEvent): RoomProjectionEvent {
  return {
    roomId: event.roomId,
    taskId: event.taskId,
    seq: event.seq,
    leaseEpoch: event.leaseEpoch,
    phase: event.phase,
    timestamp: event.timestamp,
  };
}
function projectBlocked(events: RoomEvent[]): RoomBlockedProjection | null {
  const event = [...events].reverse().find((candidate) => candidate.phase === 'ROOM_BLOCKED');
  const payload = event?.payload;
  if (!payload || typeof payload.stage !== 'string' ||
      (payload.reason !== 'provider_auth' && payload.reason !== 'provider_quota') ||
      (payload.provider !== 'codex' && payload.provider !== 'claude')) return null;
  return { stage: payload.stage, reason: payload.reason, provider: payload.provider };
}

/** Reconstruct a dashboard-safe room view from durable room records only. */
export function projectRoom(baseDir: string, roomId: string): RoomProjection | undefined {
  const manifest = readRoomManifest(baseDir, roomId, ROOM_MANIFEST_DEFAULT_MAXIMUM_BYTES);
  if (!manifest) return undefined;
  const events = readRoomEvents(baseDir, roomId, ROOM_EVENT_DEFAULT_MAXIMUM_BYTES);
  return {
    roomId: manifest.roomId,
    taskId: manifest.taskId,
    leaseEpoch: manifest.leaseEpoch,
    events: events.map(redactEvent),
    blocked: projectBlocked(events),
    steers: projectSteerJournal(readSteerJournal(baseDir, roomId, STEER_JOURNAL_DEFAULT_MAXIMUM_BYTES)).map(({ reason: _reason, ...steer }) => steer),
  };
}
