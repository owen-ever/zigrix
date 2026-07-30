import crypto from 'node:crypto';
import { strictCanonicalJsonData } from '../../state/task-store.js';
import { readRoomManifest } from '../rooms/manifest.js';
import type { RoomSteerProviderRequest, RoomSteerProviderResult } from '../types.js';
import { appendSteerJournalWhileLocked, digestSteerIntent, readSteerJournal, STEER_REASON_MAXIMUM_BYTES, SteerConflictError, steerIdFor, steerTransportForRecipient, withSteerRoomLock, type SteerJournalEvent } from './journal.js';

export type { SteerTransport } from './journal.js';
export type SteerKind = 'input' | 'interrupt';
export type SteerProvider = (request: RoomSteerProviderRequest) => Promise<RoomSteerProviderResult>;

export type DispatchSteerInput = { baseDir: string; roomId: string; leaseEpoch: number; idempotencyKey: string; recipient: string; actor: string; kind?: SteerKind; payload: unknown; turnId?: string; provider: SteerProvider; now?: () => Date };
export type SteerMutationInput = { baseDir: string; roomId: string; steerId: string; leaseEpoch: number; actor: string; now?: () => Date };

export class SteerDeliveryHaltedError extends Error { constructor(roomId: string, recipient: string) { super(`Steer delivery is halted for ${recipient} in room ${roomId}`); this.name = 'SteerDeliveryHaltedError'; } }
export class StaleSteerLeaseError extends Error { constructor(roomId: string, attempted: number, current: number | undefined) { super(`Steer lease epoch ${attempted} is stale for room ${roomId} (current ${current ?? 'missing'})`); this.name = 'StaleSteerLeaseError'; } }
export class StaleSteerTransitionError extends Error { constructor(roomId: string, steerId: string) { super(`Steer transition is stale for ${steerId} in room ${roomId}`); this.name = 'StaleSteerTransitionError'; } }

function clock(now?: () => Date): string { return (now?.() ?? new Date()).toISOString(); }
function id(): string { return crypto.randomUUID(); }
function latest(events: SteerJournalEvent[], steerId: string): SteerJournalEvent | undefined { return events.filter((event) => event.steerId === steerId).at(-1); }
function intentFor(events: SteerJournalEvent[], steerId: string): SteerJournalEvent { const intent = events.find((event) => event.steerId === steerId); if (!intent) throw new Error(`Unknown steer ${steerId}`); return intent; }
function assertLease(baseDir: string, roomId: string, leaseEpoch: number): void { const manifest = readRoomManifest(baseDir, roomId); if (!manifest || manifest.leaseEpoch !== leaseEpoch) throw new StaleSteerLeaseError(roomId, leaseEpoch, manifest?.leaseEpoch); }
function halted(events: SteerJournalEvent[], recipient: string): boolean { const state = new Map<string, SteerJournalEvent>(); for (const event of events) state.set(event.steerId, event); return [...state.values()].some((event) => event.recipient === recipient && event.phase === 'delivery_unknown'); }
function appendFromIntent(baseDir: string, intent: SteerJournalEvent, leaseEpoch: number, phase: SteerJournalEvent['phase'], actor: string, now: string, extra: Partial<SteerJournalEvent> = {}): SteerJournalEvent {
  return appendSteerJournalWhileLocked(baseDir, { roomId: intent.roomId, steerId: intent.steerId, leaseEpoch, recipient: intent.recipient, actor, phase, at: now, idempotencyKey: intent.idempotencyKey, digest: intent.digest, kind: intent.kind, ...(intent.payload === undefined ? {} : { payload: intent.payload }), ...(intent.turnId === undefined ? {} : { turnId: intent.turnId }), ...extra });
}
function sendingRequest(event: SteerJournalEvent) { return { roomId: event.roomId, steerId: event.steerId, transport: steerTransportForRecipient(event.recipient), kind: event.kind, payload: event.payload, ...(event.turnId === undefined ? {} : { turnId: event.turnId }), attempt: event.attempt!, attemptId: event.attemptId! }; }
function boundedReason(reason: string): string {
  const maximumBytes = STEER_REASON_MAXIMUM_BYTES + 2;
  let bytes = 2;
  let end = 0;
  while (end < reason.length) {
    const code = reason.charCodeAt(end);
    let width = 1;
    let cost: number;
    if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) cost = 2;
    else if (code <= 0x1f || (code >= 0xdc00 && code <= 0xdfff)) cost = 6;
    else if (code >= 0xd800 && code <= 0xdbff) {
      if (end + 1 < reason.length && reason.charCodeAt(end + 1) >= 0xdc00 && reason.charCodeAt(end + 1) <= 0xdfff) {
        width = 2;
        cost = 4;
      } else cost = 6;
    } else if (code <= 0x7f) cost = 1;
    else if (code <= 0x7ff) cost = 2;
    else cost = 3;
    if (bytes + cost > maximumBytes) break;
    bytes += cost;
    end += width;
  }
  return end === reason.length ? reason : reason.slice(0, end);
}
function complete(baseDir: string, request: SteerJournalEvent, actor: string, now: (() => Date) | undefined, phase: 'acknowledged' | 'rejected' | 'delivery_unknown', extra: Partial<SteerJournalEvent>, consumed = false): SteerJournalEvent {
  return withSteerRoomLock(baseDir, request.roomId, () => {
    assertLease(baseDir, request.roomId, request.leaseEpoch);
    const events = readSteerJournal(baseDir, request.roomId);
    const current = latest(events, request.steerId);
    if (!current || current.phase !== 'sending' || current.attemptId !== request.attemptId) throw new StaleSteerTransitionError(request.roomId, request.steerId);
    const intent = intentFor(events, request.steerId);
    const completed = appendFromIntent(baseDir, intent, request.leaseEpoch, phase, actor, clock(now), extra);
    if (consumed) appendFromIntent(baseDir, intent, request.leaseEpoch, 'consumed', actor, clock(now));
    return completed;
  });
}
async function deliver(input: { baseDir: string; provider: SteerProvider; actor: string; now?: () => Date }, sending: SteerJournalEvent): Promise<SteerJournalEvent> {
  // Provider-domain failures — including a malformed result we cannot interpret — are
  // uncertainty and become delivery_unknown. Durable append failures are NOT caught here:
  // a disk error must propagate as itself rather than masquerade as provider uncertainty.
  let outcome: { phase: 'acknowledged'; consumed: boolean } | { phase: 'rejected'; reason: string };
  try {
    const result = await input.provider(sendingRequest(sending));
    outcome = interpretProviderResult(result);
  } catch (error) {
    if (error instanceof StaleSteerTransitionError || error instanceof StaleSteerLeaseError) throw error;
    return complete(input.baseDir, sending, input.actor, input.now, 'delivery_unknown', { reason: boundedReason(error instanceof Error ? error.message : 'Provider write outcome is unknown') });
  }
  return outcome.phase === 'acknowledged'
    ? complete(input.baseDir, sending, input.actor, input.now, 'acknowledged', { ackSource: 'provider_ack' }, outcome.consumed)
    : complete(input.baseDir, sending, input.actor, input.now, 'rejected', { reason: outcome.reason });
}

/**
 * Throws only when the acknowledgement itself is uninterpretable, so the caller records
 * provider uncertainty. A definitive `acknowledged: false` stays a rejection even when its
 * optional reason is unusable — downgrading it to uncertainty would halt the recipient over
 * a cosmetic field.
 */
function interpretProviderResult(result: RoomSteerProviderResult): { phase: 'acknowledged'; consumed: boolean } | { phase: 'rejected'; reason: string } {
  if (result === null || typeof result !== 'object') throw new Error('Provider returned a malformed steer result');
  if (typeof result.acknowledged !== 'boolean') throw new Error('Provider steer result is missing a boolean acknowledgement');
  if (result.acknowledged) return { phase: 'acknowledged', consumed: result.consumed === true };
  const reason = typeof result.reason === 'string' ? result.reason
    : result.reason === undefined ? 'Provider rejected steer write'
    : 'Provider rejected steer write with an unreadable reason';
  return { phase: 'rejected', reason: boundedReason(reason) };
}

/** Durably create an intent and its exact provider write before calling the provider. */
export async function dispatchSteer(input: DispatchSteerInput): Promise<SteerJournalEvent> {
  const kind = input.kind ?? 'input';
  const payload = strictCanonicalJsonData(input.payload, 'steer payload');
  const digest = digestSteerIntent({ recipient: input.recipient, kind, payload, ...(input.turnId === undefined ? {} : { turnId: input.turnId }) });
  const steerId = steerIdFor(input.roomId, input.idempotencyKey); let sending: SteerJournalEvent | undefined; let duplicate: SteerJournalEvent | undefined;
  withSteerRoomLock(input.baseDir, input.roomId, () => {
    assertLease(input.baseDir, input.roomId, input.leaseEpoch); const events = readSteerJournal(input.baseDir, input.roomId); const sameKey = events.find((event) => event.idempotencyKey === input.idempotencyKey);
    if (sameKey) {
      if (sameKey.steerId !== steerId || sameKey.digest !== digest) throw new SteerConflictError(input.roomId, input.idempotencyKey);
      const state = latest(events, steerId)!;
      if (state.phase === 'intent_durable') sending = appendFromIntent(input.baseDir, sameKey, input.leaseEpoch, 'sending', input.actor, clock(input.now), { attempt: 1, attemptId: id(), startedAt: clock(input.now) }); else duplicate = state;
      return;
    }
    steerTransportForRecipient(input.recipient); if (halted(events, input.recipient)) throw new SteerDeliveryHaltedError(input.roomId, input.recipient);
    const intent = appendSteerJournalWhileLocked(input.baseDir, { roomId: input.roomId, steerId, leaseEpoch: input.leaseEpoch, recipient: input.recipient, actor: input.actor, phase: 'intent_durable', at: clock(input.now), idempotencyKey: input.idempotencyKey, digest, kind, payload, ...(input.turnId === undefined ? {} : { turnId: input.turnId }) });
    sending = appendFromIntent(input.baseDir, intent, input.leaseEpoch, 'sending', input.actor, clock(input.now), { attempt: 1, attemptId: id(), startedAt: clock(input.now) });
  });
  if (duplicate) return duplicate; return deliver(input, sending!);
}

export async function resendSteer(input: SteerMutationInput & { provider: SteerProvider }): Promise<SteerJournalEvent> {
  let sending: SteerJournalEvent | undefined;
  withSteerRoomLock(input.baseDir, input.roomId, () => { assertLease(input.baseDir, input.roomId, input.leaseEpoch); const events = readSteerJournal(input.baseDir, input.roomId); const intent = intentFor(events, input.steerId); if (latest(events, input.steerId)?.phase !== 'delivery_unknown') throw new Error(`Steer ${input.steerId} is not delivery_unknown`); const attempt = Math.max(0, ...events.filter((event) => event.steerId === input.steerId).map((event) => event.attempt ?? 0)) + 1; sending = appendFromIntent(input.baseDir, intent, input.leaseEpoch, 'sending', input.actor, clock(input.now), { attempt, attemptId: id(), startedAt: clock(input.now) }); });
  return deliver(input, sending!);
}
export function assumeSteerDelivered(input: SteerMutationInput): SteerJournalEvent { return withSteerRoomLock(input.baseDir, input.roomId, () => { assertLease(input.baseDir, input.roomId, input.leaseEpoch); const events = readSteerJournal(input.baseDir, input.roomId); const intent = intentFor(events, input.steerId); if (latest(events, input.steerId)?.phase !== 'delivery_unknown') throw new Error(`Steer ${input.steerId} is not delivery_unknown`); return appendFromIntent(input.baseDir, intent, input.leaseEpoch, 'acknowledged', input.actor, clock(input.now), { ackSource: 'operator_assumed' }); }); }
export function consumeSteer(input: SteerMutationInput): SteerJournalEvent { return withSteerRoomLock(input.baseDir, input.roomId, () => { assertLease(input.baseDir, input.roomId, input.leaseEpoch); const events = readSteerJournal(input.baseDir, input.roomId); const intent = intentFor(events, input.steerId); if (latest(events, input.steerId)?.phase !== 'acknowledged') throw new Error(`Steer ${input.steerId} is not acknowledged`); return appendFromIntent(input.baseDir, intent, input.leaseEpoch, 'consumed', input.actor, clock(input.now)); }); }
export async function dispatchRedirect(input: Omit<DispatchSteerInput, 'kind' | 'idempotencyKey'> & { interruptIdempotencyKey: string; inputIdempotencyKey: string }): Promise<{ interrupt: SteerJournalEvent; input?: SteerJournalEvent }> { const interrupt = await dispatchSteer({ ...input, idempotencyKey: input.interruptIdempotencyKey, kind: 'interrupt' }); if (interrupt.phase !== 'acknowledged') return { interrupt }; const next = await dispatchSteer({ ...input, idempotencyKey: input.inputIdempotencyKey, kind: 'input' }); return { interrupt, input: next }; }
