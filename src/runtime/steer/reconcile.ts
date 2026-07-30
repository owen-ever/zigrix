import { readRoomManifest } from '../rooms/manifest.js';
import { appendSteerJournalWhileLocked, readSteerJournal, withSteerRoomLock, type SteerJournalEvent } from './journal.js';

function appendUnknown(baseDir: string, intent: SteerJournalEvent, leaseEpoch: number, now: string): SteerJournalEvent {
  return appendSteerJournalWhileLocked(baseDir, { roomId: intent.roomId, steerId: intent.steerId, leaseEpoch, recipient: intent.recipient, actor: 'system', phase: 'delivery_unknown', at: now, idempotencyKey: intent.idempotencyKey, digest: intent.digest, kind: intent.kind, ...(intent.payload === undefined ? {} : { payload: intent.payload }), ...(intent.turnId === undefined ? {} : { turnId: intent.turnId }), reason: 'Recovered in-flight provider write has ambiguous delivery' });
}

/** Provider writes are at-most-once; recovery quarantines an ambiguous in-flight write. */
export function reconcileSteerJournal(baseDir: string, roomId: string, now: () => Date = () => new Date()): SteerJournalEvent[] {
  return withSteerRoomLock(baseDir, roomId, () => {
    const events = readSteerJournal(baseDir, roomId); const latest = new Map<string, SteerJournalEvent>(); const intents = new Map<string, SteerJournalEvent>();
    for (const event of events) { latest.set(event.steerId, event); if (event.phase === 'intent_durable') intents.set(event.steerId, event); }
    const manifest = readRoomManifest(baseDir, roomId); const reconciled: SteerJournalEvent[] = [];
    for (const [steerId, state] of latest) if (state.phase === 'sending' && manifest?.leaseEpoch === state.leaseEpoch) reconciled.push(appendUnknown(baseDir, intents.get(steerId)!, state.leaseEpoch, now().toISOString()));
    return reconciled;
  });
}
