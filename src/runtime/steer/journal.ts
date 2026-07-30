import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, strictCanonicalJsonData } from '../../state/task-store.js';
import { acquireRoomLock, assertRoomId, readRoomManifest } from '../rooms/manifest.js';

export const STEER_PHASES = ['intent_durable', 'sending', 'acknowledged', 'consumed', 'rejected', 'delivery_unknown'] as const;
export type SteerPhase = typeof STEER_PHASES[number];
export type SteerAckSource = 'provider_ack' | 'operator_assumed';
export type SteerTransport = 'codex' | 'claude';
export const STEER_JOURNAL_DEFAULT_MAXIMUM_BYTES = 256 * 1024;
export const STEER_PAYLOAD_MAXIMUM_BYTES = 32 * 1024;
export const STEER_REASON_MAXIMUM_BYTES = 32 * 1024;
const MAXIMUM_STEER_ACTOR = '\u0000'.repeat(256);
const MAXIMUM_STEER_ATTEMPT_ID = '\u0000'.repeat(256);
const MAXIMUM_STEER_TIMESTAMP = new Date(8.64e15).toISOString();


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

export function digestSteerIntent(value: unknown): string {
  return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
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
function isContained(parent: string, target: string): boolean {
  const relative = path.relative(parent, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function assertJournalDirectory(directory: string, canonicalRoot: string): void {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe steer journal directory: ${directory}`);
  if (!isContained(canonicalRoot, fs.realpathSync(directory))) throw new Error(`Unsafe steer journal directory: ${directory}`);
}

function validateJournalAncestors(baseDir: string, roomId: string, createSteer: boolean): string {
  const filename = steerJournalPath(baseDir, roomId);
  const root = path.resolve(baseDir);
  const rooms = path.dirname(path.dirname(path.dirname(filename)));
  const room = path.dirname(path.dirname(filename));
  const steer = path.dirname(filename);
  if (!isContained(root, rooms) || !isContained(rooms, room) || !isContained(room, steer) || !isContained(steer, filename)) {
    throw new Error('Unsafe steer journal path');
  }
  const canonicalRoot = fs.realpathSync(root);
  assertJournalDirectory(root, canonicalRoot);
  if (createSteer) fs.mkdirSync(rooms, { recursive: true, mode: 0o700 });
  if (fs.existsSync(rooms)) assertJournalDirectory(rooms, canonicalRoot);
  if (!fs.existsSync(room)) return filename;
  assertJournalDirectory(room, canonicalRoot);
  if (createSteer) fs.mkdirSync(steer, { recursive: true, mode: 0o700 });
  if (fs.existsSync(steer)) assertJournalDirectory(steer, canonicalRoot);
  return filename;
}

function fsyncDirectory(directory: string): void {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function timestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

function parseEvent(value: unknown, roomId: string): SteerJournalEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid steer journal event');
  const event = value as Partial<SteerJournalEvent>;
  const common = ['schemaVersion', 'roomId', 'seq', 'steerId', 'leaseEpoch', 'recipient', 'actor', 'phase', 'at', 'idempotencyKey', 'digest', 'kind', 'payload', 'turnId'];
  const phaseFields: Record<SteerPhase, string[]> = {
    intent_durable: [], sending: ['attempt', 'attemptId', 'startedAt'], acknowledged: ['ackSource'],
    consumed: [], rejected: ['reason'], delivery_unknown: ['reason'],
  };
  const allowed = new Set([...common, ...phaseFields[event.phase as SteerPhase] ?? []]);
  if (Object.keys(event).some((key) => !allowed.has(key))) throw new Error('Unexpected steer journal event field');
  if (event.schemaVersion !== 1 || event.roomId !== roomId || !Number.isSafeInteger(event.seq) || (event.seq ?? 0) < 1 ||
      typeof event.steerId !== 'string' || typeof event.idempotencyKey !== 'string' || event.idempotencyKey.length === 0 || event.idempotencyKey.length > 256 || !/^[a-f0-9]{64}$/.test(event.digest ?? '') ||
      !timestamp(event.at) || !STEER_PHASES.includes(event.phase as SteerPhase) ||
      !Number.isSafeInteger(event.leaseEpoch) || (event.leaseEpoch ?? 0) < 1 ||
      typeof event.recipient !== 'string' || typeof event.actor !== 'string' || event.actor.length === 0 || event.actor.length > 256 ||
      (event.kind !== 'input' && event.kind !== 'interrupt') || !Object.hasOwn(event, 'payload')) throw new Error('Invalid steer journal event');
  const payload = strictCanonicalJsonData(event.payload, 'steer payload');
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > STEER_PAYLOAD_MAXIMUM_BYTES) throw new Error('Steer payload exceeds 32 KiB');
  if (event.turnId !== undefined && (typeof event.turnId !== 'string' || event.turnId.length > 256)) throw new Error('Invalid steer journal turnId');
  steerTransportForRecipient(event.recipient);
  if (event.steerId !== steerIdFor(roomId, event.idempotencyKey)) throw new Error('Invalid steer journal identity');
  if (event.digest !== digestSteerIntent({ recipient: event.recipient, kind: event.kind, payload, ...(event.turnId === undefined ? {} : { turnId: event.turnId }) })) throw new Error('Invalid steer journal digest');
  if (event.phase === 'sending' && (!Number.isSafeInteger(event.attempt) || (event.attempt ?? 0) < 1 || typeof event.attemptId !== 'string' || event.attemptId.length === 0 || event.attemptId.length > 256 || !timestamp(event.startedAt))) throw new Error('Invalid sending steer journal event');
  if (event.phase === 'acknowledged' && event.ackSource !== 'provider_ack' && event.ackSource !== 'operator_assumed') throw new Error('Invalid acknowledged steer journal event');
  if ((event.phase === 'rejected' || event.phase === 'delivery_unknown') && (typeof event.reason !== 'string' || Buffer.byteLength(JSON.stringify(event.reason), 'utf8') > STEER_REASON_MAXIMUM_BYTES + 2)) throw new Error('Invalid terminal steer journal event');
  return { ...event, payload } as SteerJournalEvent;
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
        event.recipient !== intent.recipient || canonicalJson(event.payload) !== canonicalJson(intent.payload) || event.turnId !== intent.turnId) throw new Error(`Immutable steer intent changed for ${event.steerId}`);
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
      if (previousAttempt && (event.attempt! <= previousAttempt.attempt! || Date.parse(event.startedAt!) < Date.parse(previousAttempt.startedAt!) || event.attemptId === previousAttempt.attemptId)) throw new Error(`Non-monotonic steer attempt for ${event.steerId}`);
      lastSending.set(event.steerId, event);
    }
    latest.set(event.steerId, event);
  }
}

export class SteerJournalReadLimitError extends Error {
  constructor(maximumBytes: number) {
    super(`Steer journal exceeds read limit of ${maximumBytes} bytes`);
    this.name = 'SteerJournalReadLimitError';
  }
}

export function readSteerJournal(baseDir: string, roomId: string, maximumBytes = STEER_JOURNAL_DEFAULT_MAXIMUM_BYTES): SteerJournalEvent[] {
  const filename = validateJournalAncestors(baseDir, roomId, false);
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
    if (stat.size > maximumBytes) throw new SteerJournalReadLimitError(maximumBytes);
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

function ensureJournalDirectories(baseDir: string, roomId: string): string {
  return validateJournalAncestors(baseDir, roomId, true);
}
function reservationBytes(event: SteerJournalEvent, phase: 'sending' | 'acknowledged' | 'consumed' | 'rejected' | 'delivery_unknown'): number {
  const row = {
    schemaVersion: 1,
    roomId: event.roomId,
    seq: Number.MAX_SAFE_INTEGER,
    steerId: event.steerId,
    leaseEpoch: Number.MAX_SAFE_INTEGER,
    recipient: event.recipient,
    actor: MAXIMUM_STEER_ACTOR,
    phase,
    at: MAXIMUM_STEER_TIMESTAMP,
    idempotencyKey: event.idempotencyKey,
    digest: event.digest,
    kind: event.kind,
    payload: event.payload,
    ...(event.turnId === undefined ? {} : { turnId: event.turnId }),
    ...(phase === 'sending'
      ? { attempt: Number.MAX_SAFE_INTEGER, attemptId: MAXIMUM_STEER_ATTEMPT_ID, startedAt: MAXIMUM_STEER_TIMESTAMP }
      : phase === 'acknowledged'
        ? { ackSource: 'provider_ack' as const }
        : phase === 'rejected' || phase === 'delivery_unknown'
          ? { reason: '\u0000'.repeat(Math.floor(STEER_REASON_MAXIMUM_BYTES / 6)) + 'xx' }
          : {}),
  };
  return Buffer.byteLength(`${JSON.stringify(row)}\n`, 'utf8');
}
function maximumDeliveryReservationBytes(event: SteerJournalEvent): number {
  return Math.max(
    reservationBytes(event, 'rejected'),
    reservationBytes(event, 'delivery_unknown'),
    reservationBytes(event, 'acknowledged') + reservationBytes(event, 'consumed'),
  );
}
function outstandingReservationBytes(events: SteerJournalEvent[]): number {
  const latest = new Map<string, SteerJournalEvent>();
  for (const event of events) latest.set(event.steerId, event);
  let reservation = 0;
  for (const event of latest.values()) {
    if (event.phase === 'intent_durable') reservation += reservationBytes(event, 'sending') + maximumDeliveryReservationBytes(event);
    else if (event.phase === 'sending') reservation += maximumDeliveryReservationBytes(event);
    else if (event.phase === 'acknowledged') reservation += reservationBytes(event, 'consumed');
  }
  return reservation;
}
/** Caller must own the room lock. Each append is durable before returning. */
export function appendSteerJournalWhileLocked(baseDir: string, event: Omit<SteerJournalEvent, 'schemaVersion' | 'seq'>): SteerJournalEvent {
  const manifest = readRoomManifest(baseDir, event.roomId);
  if (!manifest || manifest.leaseEpoch !== event.leaseEpoch) throw new Error(`Stale steer journal lease for ${event.roomId}`);
  const events = readSteerJournal(baseDir, event.roomId);
  const appended = parseEvent({ ...event, schemaVersion: 1, seq: (events.at(-1)?.seq ?? 0) + 1 }, event.roomId);
  validateJournal([...events, appended], event.roomId);
  const filename = ensureJournalDirectories(baseDir, event.roomId);
  const serialized = `${JSON.stringify(appended)}\n`;
  const reservation = outstandingReservationBytes([...events, appended]);
  const fd = fs.openSync(filename, fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('Unsafe steer journal');
    if (stat.size + Buffer.byteLength(serialized, 'utf8') + reservation > STEER_JOURNAL_DEFAULT_MAXIMUM_BYTES) {
      throw new SteerJournalReadLimitError(STEER_JOURNAL_DEFAULT_MAXIMUM_BYTES);
    }
    fs.writeFileSync(fd, serialized); fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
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
