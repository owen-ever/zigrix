import { steerTransportForRecipient, type SteerJournalEvent } from './journal.js';

export type SteerProjectionStatus = 'queued' | 'delivered' | 'consumed' | 'diagnostic';
export type SteerProjection = { roomId: string; steerId: string; seq: number; status: SteerProjectionStatus; recipient: string; transport: 'codex' | 'claude'; kind: 'input' | 'interrupt'; in_flight?: true; assumed?: true; diagnostic?: 'rejected' | 'delivery_unknown'; reason?: string };
function fromEvent(event: SteerJournalEvent): SteerProjection {
  const base = { roomId: event.roomId, steerId: event.steerId, seq: event.seq, recipient: event.recipient, transport: steerTransportForRecipient(event.recipient), kind: event.kind };
  switch (event.phase) { case 'intent_durable': return { ...base, status: 'queued' }; case 'sending': return { ...base, status: 'queued', in_flight: true }; case 'acknowledged': return event.ackSource === 'operator_assumed' ? { ...base, status: 'delivered', assumed: true } : { ...base, status: 'delivered' }; case 'consumed': return { ...base, status: 'consumed' }; case 'rejected': return { ...base, status: 'diagnostic', diagnostic: 'rejected', ...(event.reason === undefined ? {} : { reason: event.reason }) }; case 'delivery_unknown': return { ...base, status: 'diagnostic', diagnostic: 'delivery_unknown', ...(event.reason === undefined ? {} : { reason: event.reason }) }; }
}
/** The journal is the only input; dashboard and SSE consumers never mutate this projection. */
export function projectSteerJournal(events: readonly SteerJournalEvent[]): SteerProjection[] { const rows = new Map<string, SteerProjection>(); let previous = 0; for (const event of events) { if (event.seq <= previous) throw new Error(`Non-monotonic steer projection sequence for ${event.roomId}`); previous = event.seq; rows.set(event.steerId, fromEvent(event)); } return [...rows.values()].sort((a, b) => a.seq - b.seq); }
export function reconstructSteerProjection(events: Iterable<SteerJournalEvent>): SteerProjection[] { return projectSteerJournal([...events]); }
