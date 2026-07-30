import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { acquireRoomLock, assertRoomId, readRoomManifest } from '../rooms/manifest.js';

export const STEER_PHASES = ['intent_durable', 'sending', 'acknowledged', 'consumed', 'rejected', 'delivery_unknown'] as const;
export type SteerPhase = typeof STEER_PHASES[number];
export type SteerAckSource = 'provider_ack' | 'operator_assumed';
export type SteerTransport = 'codex' | 'claude';

export type SteerJournalEvent = {
  schemaVersion: 1;
  roomId: string;
  seq: number;
  steerId: string;
  leaseEpoch: number;
  recipient: string;
  actor: string;
  phase: SteerPhase;
  at: string;
  idempotencyKey: string;
  digest: string;
  kind: 'input' | 'interrupt';
  payload?: unknown;
  turnId?: string;
  attempt?: number;
  attemptId?: string;
  startedAt?: string;
  ackSource?: SteerAckSource;
  reason?: string;
};

export class SteerConflictError extends Error {
  readonly statusCode = 409;
  constructor(roomId: string, idempotencyKey: string) {
    super(`Steer idempotency key conflicts in room ${roomId}: ${idempotencyKey}`);
    this.name = 'SteerConflictError';
  }
}

export function steerTransportForRecipient(recipient: string): SteerTransport {
  const match = /^(codex|claude):[A-Za-z0-9._-]{1,128}$/.exec(recipient);
  if (!match) throw new Error('Invalid steer recipient');
  return match[1] as SteerTransport;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`;
}

export function digestSteerIntent(value: unknown): string {
  return crypto.createHash('sha256').update(canonical(value)).digest('hex');
}

export function steerIdFor(roomId: string, idempotencyKey: string): string {
  assertRoomId(roomId);
  if (idempotencyKey.length === 0) throw new Error('idempotencyKey is required');
  return `steer_${digestSteerIntent({ roomId, idempotencyKey }).slice(0, 32)}`;
}

export function steerJournalPath(baseDir: string, roomId: string): string {
  assertRoomId(roomId);
  return path.join(path.resolve(baseDir), 'rooms', roomId, 'steer', 'journal.jsonl');
}

function fsyncDirectory(directory: string): void {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function parseEvent(value: unknown, roomId: string): SteerJournalEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid steer journal event');
  const event = value as Partial<SteerJournalEvent>;
  if (event.schemaVersion !== 1 || event.roomId !== roomId || !Number.isSafeInteger(event.seq) || (event.seq ?? 0) < 1 ||
      typeof event.steerId !== 'string' || typeof event.idempotencyKey !== 'string' || typeof event.digest !== 'string' ||
      typeof event.at !== 'string' || !STEER_PHASES.includes(event.phase as SteerPhase) ||
      !Number.isSafeInteger(event.leaseEpoch) || (event.leaseEpoch ?? 0) < 1 ||
      typeof event.recipient !== 'string' || typeof event.actor !== 'string' || event.actor.length === 0 || event.actor.length > 256 ||
      (event.kind !== 'input' && event.kind !== 'interrupt')) throw new Error('Invalid steer journal event');
  steerTransportForRecipient(event.recipient);
  if (event.steerId !== steerIdFor(roomId, event.idempotencyKey)) throw new Error('Invalid steer journal identity');
  if (event.phase === 'sending' && (!Number.isSafeInteger(event.attempt) || (event.attempt ?? 0) < 1 || typeof event.attemptId !== 'string' || event.attemptId.length === 0 || typeof event.startedAt !== 'string')) throw new Error('Invalid sending steer journal event');
  if (event.phase !== 'sending' && (event.attempt !== undefined || event.attemptId !== undefined || event.startedAt !== undefined)) throw new Error('Unexpected sending fields in steer journal event');
  if (event.phase === 'acknowledged' && event.ackSource !== 'provider_ack' && event.ackSource !== 'operator_assumed') throw new Error('Invalid acknowledged steer journal event');
  return event as SteerJournalEvent;
}

function validateJournal(events: SteerJournalEvent[], roomId: string): void {
  let previous = 0;
  const intents = new Map<string, SteerJournalEvent>();
  const latest = new Map<string, SteerJournalEvent>();
  const keys = new Map<string, SteerJournalEvent>();
  const lastSending = new Map<string, SteerJournalEvent>();
  for (const event of events) {
    if (event.seq !== previous + 1) throw new Error(`Non-contiguous steer journal sequence for ${roomId}`);
    previous = event.seq;
    const keyed = keys.get(event.idempotencyKey);
    if (keyed && (keyed.steerId !== event.steerId || keyed.digest !== event.digest)) throw new SteerConflictError(roomId, event.idempotencyKey);
    keys.set(event.idempotencyKey, event);
    const intent = intents.get(event.steerId);
    const prior = latest.get(event.steerId);
    if (!intent) {
      if (event.phase !== 'intent_durable') throw new Error(`Steer ${event.steerId} does not begin with intent_durable`);
      intents.set(event.steerId, event); latest.set(event.steerId, event); continue;
    }
    if (event.idempotencyKey !== intent.idempotencyKey || event.digest !== intent.digest || event.kind !== intent.kind ||
        event.recipient !== intent.recipient || canonical(event.payload) !== canonical(intent.payload) || event.turnId !== intent.turnId) throw new Error(`Immutable steer intent changed for ${event.steerId}`);
    if (event.leaseEpoch < prior!.leaseEpoch) throw new Error(`Non-monotonic steer lease epoch for ${event.steerId}`);
    if (event.phase === 'intent_durable') throw new Error(`Duplicate steer intent for ${event.steerId}`);
    const allowed = prior!.phase === 'intent_durable' && event.phase === 'sending'
      || prior!.phase === 'sending' && (event.phase === 'rejected' || event.phase === 'delivery_unknown'
        || (event.phase === 'acknowledged' && event.ackSource === 'provider_ack'))
      || prior!.phase === 'acknowledged' && event.phase === 'consumed'
      || prior!.phase === 'delivery_unknown' && (event.phase === 'sending' || (event.phase === 'acknowledged' && event.ackSource === 'operator_assumed'));
    if (!allowed) throw new Error(`Invalid steer transition ${prior!.phase} -> ${event.phase}`);
    if (event.phase === 'sending') {
      const previousAttempt = lastSending.get(event.steerId);
      if (previousAttempt && (event.attempt! <= previousAttempt.attempt! || event.startedAt! < previousAttempt.startedAt! || event.attemptId === previousAttempt.attemptId)) throw new Error(`Non-monotonic steer attempt for ${event.steerId}`);
      lastSending.set(event.steerId, event);
    }
    latest.set(event.steerId, event);
  }
}

export function readSteerJournal(baseDir: string, roomId: string, maximumBytes = Number.MAX_SAFE_INTEGER): SteerJournalEvent[] {
  const filename = steerJournalPath(baseDir, roomId);
  let fd: number;
  try {
    fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('Unsafe steer journal');
    if (stat.size > maximumBytes) throw new Error('Steer journal exceeds summary read limit');
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    if (offset !== stat.size || fs.fstatSync(fd).size !== stat.size) throw new Error('Steer journal changed while reading');
    const text = bytes.toString('utf8');
    if (!text) return [];
    if (!text.endsWith('\n')) throw new Error('Steer journal is corrupt: torn_tail');
    const rows = text.slice(0, -1).split('\n');
    if (rows.some((line) => line.length === 0)) throw new Error('Steer journal is corrupt: blank_line');
    const events = rows.map((line) => parseEvent(JSON.parse(line), roomId));
    validateJournal(events, roomId);
    return events;
  } finally {
    fs.closeSync(fd);
  }
}

function ensureJournalDirectories(filename: string): void {
  const steer = path.dirname(filename); const room = path.dirname(steer);
  const roomCreated = !fs.existsSync(room); fs.mkdirSync(room, { recursive: true, mode: 0o700 });
  const steerCreated = !fs.existsSync(steer); fs.mkdirSync(steer, { recursive: true, mode: 0o700 });
  if (roomCreated) fsyncDirectory(room);
  if (steerCreated) { fsyncDirectory(steer); fsyncDirectory(room); }
}

/** Caller must own the room lock. Each append is durable before returning. */
export function appendSteerJournalWhileLocked(baseDir: string, event: Omit<SteerJournalEvent, 'schemaVersion' | 'seq'>): SteerJournalEvent {
  const manifest = readRoomManifest(baseDir, event.roomId);
  if (!manifest || manifest.leaseEpoch !== event.leaseEpoch) throw new Error(`Stale steer journal lease for ${event.roomId}`);
  const events = readSteerJournal(baseDir, event.roomId);
  const appended = parseEvent({ ...event, schemaVersion: 1, seq: (events.at(-1)?.seq ?? 0) + 1 }, event.roomId);
  validateJournal([...events, appended], event.roomId);
  const filename = steerJournalPath(baseDir, event.roomId);
  ensureJournalDirectories(filename);
  const fd = fs.openSync(filename, fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY, 0o600);
  try { fs.writeFileSync(fd, `${JSON.stringify(appended)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fsyncDirectory(path.dirname(filename));
  return appended;
}

export function appendSteerJournal(baseDir: string, event: Omit<SteerJournalEvent, 'schemaVersion' | 'seq'>): SteerJournalEvent {
  const lock = acquireRoomLock(baseDir, event.roomId, `steer-journal-${process.pid}-${Date.now()}-${Math.random()}`);
  try { return appendSteerJournalWhileLocked(baseDir, event); } finally { lock.release(); }
}

export function withSteerRoomLock<T>(baseDir: string, roomId: string, operation: () => T): T {
  const lock = acquireRoomLock(baseDir, roomId, `steer-${process.pid}-${Date.now()}-${Math.random()}`);
  try { return operation(); } finally { lock.release(); }
}
