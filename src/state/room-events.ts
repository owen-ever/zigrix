import fs from 'node:fs';
import path from 'node:path';

import {
  acquireRoomLock,
  assertRoomId,
  readRoomManifest,
  writeRoomManifestWhileLocked,
  type RoomManifest,
} from '../runtime/rooms/manifest.js';

export type RoomEventPhase =
  | 'ROOM_CREATED'
  | 'ROOM_ADOPTED'
  | 'ROOM_BLOCKED'
  | 'ORCHESTRATOR_SESSION'
  | 'TASK_BOUND'
  | 'TASK_STARTED'
  | 'WORKER_PREPARED'
  | 'WORKER_SPAWNED'
  | 'WORKER_REGISTERED'
  | 'UNIT_SUBMITTED'
  | 'UNIT_APPROVED'
  | 'TASK_FINALIZED'
  | 'TASK_REPORTED'
  | 'DELIVERY_UNKNOWN'
  | 'ROOM_FAILED';

export type RoomEvent = {
  schemaVersion: 1;
  roomId: string;
  taskId: string;
  seq: number;
  leaseEpoch: number;
  phase: RoomEventPhase;
  timestamp: string;
  payload: Record<string, unknown>;
};

export type AppendRoomEventInput = Omit<RoomEvent, 'schemaVersion' | 'seq' | 'timestamp'> & {
  timestamp?: string;
};

const ROOM_EVENT_PHASES: readonly RoomEventPhase[] = [
  'ROOM_CREATED', 'ROOM_ADOPTED', 'ROOM_BLOCKED', 'ORCHESTRATOR_SESSION', 'TASK_BOUND', 'TASK_STARTED', 'WORKER_PREPARED',
  'WORKER_SPAWNED', 'WORKER_REGISTERED', 'UNIT_SUBMITTED', 'UNIT_APPROVED', 'TASK_FINALIZED', 'TASK_REPORTED',
  'DELIVERY_UNKNOWN', 'ROOM_FAILED',
];
const MAX_PAYLOAD_BYTES = 32 * 1024;
export const ROOM_EVENT_DEFAULT_MAXIMUM_BYTES = 256 * 1024;


const NEXT_PHASES: Readonly<Record<RoomEventPhase, readonly RoomEventPhase[]>> = {
  ROOM_CREATED: ['ORCHESTRATOR_SESSION', 'ROOM_BLOCKED', 'DELIVERY_UNKNOWN', 'ROOM_FAILED'],
  ROOM_ADOPTED: [],
  ROOM_BLOCKED: [],
  ORCHESTRATOR_SESSION: ['TASK_BOUND', 'DELIVERY_UNKNOWN', 'ROOM_FAILED'],
  TASK_BOUND: ['TASK_STARTED', 'ROOM_FAILED'],
  TASK_STARTED: ['WORKER_PREPARED', 'ROOM_FAILED'],
  WORKER_PREPARED: ['WORKER_SPAWNED', 'DELIVERY_UNKNOWN', 'ROOM_FAILED'],
  WORKER_SPAWNED: ['WORKER_REGISTERED', 'DELIVERY_UNKNOWN', 'ROOM_FAILED'],
  WORKER_REGISTERED: ['UNIT_SUBMITTED', 'DELIVERY_UNKNOWN', 'ROOM_FAILED'],
  UNIT_SUBMITTED: ['UNIT_APPROVED', 'ROOM_FAILED'],
  UNIT_APPROVED: ['TASK_FINALIZED', 'ROOM_FAILED'],
  TASK_FINALIZED: ['TASK_REPORTED', 'ROOM_FAILED'],
  TASK_REPORTED: [],
  DELIVERY_UNKNOWN: [],
  ROOM_FAILED: [],
};

type FieldKind = 'string' | 'positiveInteger';
const PAYLOAD_FIELDS: Readonly<Record<RoomEventPhase, Readonly<Record<string, FieldKind>>>> = {
  ROOM_CREATED: { project: 'string', writerLease: 'string' },
  ROOM_ADOPTED: { previousLeaseEpoch: 'positiveInteger' },
  ROOM_BLOCKED: { stage: 'string', reason: 'string', provider: 'string' },
  ORCHESTRATOR_SESSION: { provider: 'string', role: 'string', sessionOrdinal: 'positiveInteger' },
  TASK_BOUND: { bindingEpoch: 'positiveInteger' },
  TASK_STARTED: { revision: 'positiveInteger' },
  WORKER_PREPARED: { revision: 'positiveInteger', unitId: 'string', assignmentEpoch: 'positiveInteger' },
  WORKER_SPAWNED: { revision: 'positiveInteger', unitId: 'string', assignmentEpoch: 'positiveInteger' },
  WORKER_REGISTERED: { revision: 'positiveInteger', unitId: 'string', assignmentEpoch: 'positiveInteger' },
  UNIT_SUBMITTED: { revision: 'positiveInteger', unitId: 'string', assignmentEpoch: 'positiveInteger' },
  UNIT_APPROVED: { revision: 'positiveInteger', unitId: 'string', assignmentEpoch: 'positiveInteger' },
  TASK_FINALIZED: { revision: 'positiveInteger' },
  TASK_REPORTED: { revision: 'positiveInteger' },
  DELIVERY_UNKNOWN: { stage: 'string', code: 'string' },
  ROOM_FAILED: { stage: 'string', code: 'string' },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}


function isContained(parent: string, target: string): boolean {
  const relative = path.relative(parent, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function assertDirectory(target: string): void {
  const stat = fs.lstatSync(target);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe room event directory: ${target}`);
}

function roomEventPath(baseDir: string, roomId: string, createRoom: boolean): string {
  assertRoomId(roomId);
  const root = path.resolve(baseDir);
  const roomsDirectory = path.resolve(root, 'rooms');
  const roomDirectory = path.resolve(roomsDirectory, roomId);
  const eventsFile = path.resolve(roomDirectory, 'events.jsonl');
  if (!isContained(root, roomsDirectory) || !isContained(roomsDirectory, roomDirectory) || !isContained(roomDirectory, eventsFile)) {
    throw new Error('Unsafe room event path');
  }
  assertDirectory(root);
  if (createRoom) fs.mkdirSync(roomsDirectory, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(roomsDirectory)) return eventsFile;
  assertDirectory(roomsDirectory);
  if (createRoom) fs.mkdirSync(roomDirectory, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(roomDirectory)) return eventsFile;
  assertDirectory(roomDirectory);
  const canonicalRoot = fs.realpathSync(root);
  const canonicalRoom = fs.realpathSync(roomDirectory);
  if (!isContained(canonicalRoot, canonicalRoom)) throw new Error('Unsafe room event canonical path');
  if (fs.existsSync(eventsFile)) {
    const stat = fs.lstatSync(eventsFile);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe room event file path');
  }
  return eventsFile;
}

function validateJsonValue(value: unknown, seen: Set<object>): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return;
    throw new Error('Room event payload must be JSON');
  }
  if (typeof value !== 'object' || seen.has(value)) throw new Error('Room event payload must be JSON');
  seen.add(value);
  if (Array.isArray(value)) {
    if (Reflect.ownKeys(value).some((key) => typeof key === 'symbol')) throw new Error('Room event payload must be JSON');
    for (const item of value) validateJsonValue(item, seen);
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new Error('Room event payload must use plain objects');
    if (Reflect.ownKeys(value).length !== Object.keys(value).length) throw new Error('Room event payload contains hidden fields');
    for (const item of Object.values(value)) validateJsonValue(item, seen);
  }
  seen.delete(value);
}

function validatePayload(phase: RoomEventPhase, payload: unknown): Record<string, unknown> {
  if (!isRecord(payload)) throw new Error('Room event payload must be a JSON object');
  validateJsonValue(payload, new Set<object>());
  const schema = PAYLOAD_FIELDS[phase];
  const keys = Object.keys(payload);
  if (keys.length !== Object.keys(schema).length || keys.some((key) => !(key in schema))) {
    throw new Error(`Invalid ${phase} payload fields`);
  }
  for (const [key, kind] of Object.entries(schema)) {
    const value = payload[key];
    if (kind === 'string' && !isNonEmptyString(value)) throw new Error(`Invalid ${phase} payload field: ${key}`);
    if (kind === 'positiveInteger' && (!Number.isSafeInteger(value) || Number(value) < 1)) {
      throw new Error(`Invalid ${phase} payload field: ${key}`);
    }
  }
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_PAYLOAD_BYTES) throw new Error('Room event payload exceeds 32 KiB');
  return JSON.parse(serialized) as Record<string, unknown>;
}

function validateTimestamp(timestamp: unknown): string {
  if (!isNonEmptyString(timestamp)) throw new Error('Invalid room event timestamp');
  const parsed = new Date(timestamp);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== timestamp) throw new Error('Invalid room event timestamp');
  return timestamp;
}

function assertTransition(
  events: readonly RoomEvent[],
  phase: RoomEventPhase,
  leaseEpoch: number,
  payload: Record<string, unknown>,
): void {
  const previous = events.at(-1);
  if (!previous) {
    if (phase !== 'ROOM_CREATED') throw new Error(`Illegal initial room lifecycle phase: ${phase}`);
    return;
  }
  if (leaseEpoch !== previous.leaseEpoch) {
    if (phase === 'ROOM_ADOPTED' &&
        leaseEpoch > previous.leaseEpoch &&
        payload.previousLeaseEpoch === previous.leaseEpoch) {
      return;
    }
    throw new Error('Room event lease epoch mismatch');
  }
  if (!NEXT_PHASES[previous.phase].includes(phase)) {
    throw new Error(`Illegal room lifecycle transition: ${previous.phase} -> ${phase}`);
  }
}

function validateRoomEvent(value: unknown, roomId: string, expectedSeq: number, expectedTaskId?: string): RoomEvent {
  const envelopeKeys = ['roomSchemaVersion', 'operationalVersion', 'recordType', 'roomId', 'taskId', 'seq', 'leaseEpoch', 'event', 'ts', 'payload'];
  if (!isRecord(value) || Object.keys(value).length !== envelopeKeys.length || Object.keys(value).some((key) => !envelopeKeys.includes(key)) ||
      value.roomSchemaVersion !== 1 || value.recordType !== 'operational' || value.operationalVersion !== 1 ||
      value.roomId !== roomId || !isNonEmptyString(value.taskId) || value.seq !== expectedSeq ||
      !Number.isSafeInteger(value.leaseEpoch) || Number(value.leaseEpoch) < 1 ||
      !(ROOM_EVENT_PHASES as readonly string[]).includes(String(value.event)) || !isNonEmptyString(value.ts)) {
    throw new Error(`Invalid room event at sequence ${expectedSeq}`);
  }
  if (expectedTaskId !== undefined && value.taskId !== expectedTaskId) throw new Error('Room event task identity mismatch');
  const phase = value.event as RoomEventPhase;
  return {
    schemaVersion: 1,
    roomId,
    taskId: value.taskId,
    seq: expectedSeq,
    leaseEpoch: Number(value.leaseEpoch),
    phase,
    timestamp: validateTimestamp(value.ts),
    payload: validatePayload(phase, value.payload),
  };
}

export class RoomEventReadLimitError extends Error {
  constructor(maximumBytes: number) {
    super(`Room event log exceeds read limit of ${maximumBytes} bytes`);
    this.name = 'RoomEventReadLimitError';
  }
}

function readRows(eventsFile: string, maximumBytes = ROOM_EVENT_DEFAULT_MAXIMUM_BYTES): Record<string, unknown>[] {
  let fd: number;
  try {
    fd = fs.openSync(eventsFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new Error('Unsafe room event file path');
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('Unsafe room event file');
    if (stat.size > maximumBytes) throw new RoomEventReadLimitError(maximumBytes);
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    if (offset !== stat.size || fs.fstatSync(fd).size !== stat.size) throw new Error('Room event log changed while reading');
    const text = bytes.toString('utf8');
    if (!text) return [];
    if (!text.endsWith('\n')) throw new Error('Room event log is corrupt: torn_tail');
    return text.slice(0, -1).split('\n').map((line, index) => {
      try {
        const parsed = JSON.parse(line);
        if (!isRecord(parsed)) throw new Error('not an object');
        return parsed;
      } catch {
        throw new Error(`Room event log is corrupt: malformed_json at line ${index + 1}`);
      }
    });
  } finally {
    fs.closeSync(fd);
  }
}

function parseRoomEvents(
  eventsFile: string,
  roomId: string,
  manifest: RoomManifest,
  maximumBytes = ROOM_EVENT_DEFAULT_MAXIMUM_BYTES,
): RoomEvent[] {
  const events: RoomEvent[] = [];
  for (const row of readRows(eventsFile, maximumBytes)) {
    const event = validateRoomEvent(row, roomId, events.length + 1, manifest.taskId);
    if (event.leaseEpoch > manifest.leaseEpoch) throw new Error('Room event lease epoch exceeds manifest');
    assertTransition(events, event.phase, event.leaseEpoch, event.payload);
    events.push(event);
  }
  return events;
}

function appendRow(eventsFile: string, row: Record<string, unknown>): void {
  const serialized = `${JSON.stringify(row)}\n`;
  const fd = fs.openSync(eventsFile, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('Unsafe room event file');
    if (stat.size + Buffer.byteLength(serialized, 'utf8') > ROOM_EVENT_DEFAULT_MAXIMUM_BYTES) {
      throw new RoomEventReadLimitError(ROOM_EVENT_DEFAULT_MAXIMUM_BYTES);
    }
    fs.writeFileSync(fd, serialized);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function validatedAppendInput(input: AppendRoomEventInput): {
  payload: Record<string, unknown>;
  timestamp: string;
} {
  if (!isRecord(input)) throw new Error('Invalid room event');
  assertRoomId(input.roomId);
  if (!isNonEmptyString(input.taskId) || !Number.isSafeInteger(input.leaseEpoch) || input.leaseEpoch < 1 ||
      !(ROOM_EVENT_PHASES as readonly string[]).includes(input.phase)) {
    throw new Error('Invalid room event');
  }
  return {
    payload: validatePayload(input.phase, input.payload),
    timestamp: input.timestamp === undefined ? new Date().toISOString() : validateTimestamp(input.timestamp),
  };
}

function appendRoomEventWhileLocked(
  baseDir: string,
  input: AppendRoomEventInput,
  payload: Record<string, unknown>,
  timestamp: string,
): RoomEvent {
  const eventsFile = roomEventPath(baseDir, input.roomId, true);
  const manifest = readRoomManifest(baseDir, input.roomId);
  if (!manifest) throw new Error(`Room manifest not found: ${input.roomId}`);
  if (manifest.taskId !== input.taskId) throw new Error('Room event task identity mismatch');
  if (manifest.leaseEpoch !== input.leaseEpoch) throw new Error('Room event lease epoch mismatch');
  const events = parseRoomEvents(eventsFile, input.roomId, manifest);
  if (events.length > 0 && events[0].taskId !== input.taskId) throw new Error('Room event task identity mismatch');
  assertTransition(events, input.phase, input.leaseEpoch, payload);
  const row = {
    roomSchemaVersion: 1,
    operationalVersion: 1,
    recordType: 'operational',
    roomId: input.roomId,
    taskId: input.taskId,
    seq: events.length + 1,
    leaseEpoch: input.leaseEpoch,
    event: input.phase,
    ts: timestamp,
    payload,
  };
  appendRow(eventsFile, row);
  return validateRoomEvent(row, input.roomId, events.length + 1, input.taskId);
}

export function appendRoomEvent(baseDir: string, input: AppendRoomEventInput): RoomEvent {
  const { payload, timestamp } = validatedAppendInput(input);
  const lock = acquireRoomLock(baseDir, input.roomId, `room-events-${process.pid}-${Date.now()}-${Math.random()}`);
  try {
    return appendRoomEventWhileLocked(baseDir, input, payload, timestamp);
  } finally {
    lock.release();
  }
}

export function ensureRoomCreated(
  baseDir: string,
  manifest: RoomManifest,
  rawPayload: Record<string, unknown>,
): { event: RoomEvent; created: boolean } {
  const input: AppendRoomEventInput = {
    roomId: manifest.roomId,
    taskId: manifest.taskId,
    leaseEpoch: manifest.leaseEpoch,
    phase: 'ROOM_CREATED',
    payload: rawPayload,
  };
  const { payload, timestamp } = validatedAppendInput(input);
  const lock = acquireRoomLock(baseDir, manifest.roomId, `room-create-${process.pid}-${Date.now()}-${Math.random()}`);
  try {
    const current = readRoomManifest(baseDir, manifest.roomId);
    if (current) {
      if (current.taskId !== manifest.taskId) throw new Error('Room task identity mismatch');
      if (current.leaseEpoch !== manifest.leaseEpoch) throw new Error('Room lease epoch mismatch');
    } else {
      writeRoomManifestWhileLocked(baseDir, manifest);
    }
    const events = parseRoomEvents(roomEventPath(baseDir, manifest.roomId, true), manifest.roomId, current ?? manifest);
    if (events.length > 0) {
      const first = events[0];
      if (first.phase !== 'ROOM_CREATED' ||
          first.taskId !== manifest.taskId ||
          first.leaseEpoch !== manifest.leaseEpoch ||
          JSON.stringify(first.payload) !== JSON.stringify(payload)) {
        throw new Error('Existing room creation does not match the requested identity');
      }
      return { event: first, created: false };
    }
    return {
      event: appendRoomEventWhileLocked(baseDir, input, payload, timestamp),
      created: true,
    };
  } finally {
    lock.release();
  }
}

export function readRoomEvents(baseDir: string, roomId: string, maximumBytes = ROOM_EVENT_DEFAULT_MAXIMUM_BYTES): RoomEvent[] {
  assertRoomId(roomId);
  const manifest = readRoomManifest(baseDir, roomId);
  if (!manifest) throw new Error(`Room manifest not found: ${roomId}`);
  return parseRoomEvents(roomEventPath(baseDir, roomId, false), roomId, manifest, maximumBytes);
}
