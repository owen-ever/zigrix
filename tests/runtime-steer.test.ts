import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assumeSteerDelivered, consumeSteer, dispatchSteer, resendSteer, StaleSteerLeaseError, StaleSteerTransitionError, SteerDeliveryHaltedError } from '../src/runtime/steer/dispatcher.js';
import { appendSteerJournal, digestSteerIntent, readSteerJournal, steerIdFor, steerJournalPath } from '../src/runtime/steer/journal.js';
import { projectSteerJournal, reconstructSteerProjection } from '../src/runtime/steer/projection.js';
import { reconcileSteerJournal } from '../src/runtime/steer/reconcile.js';
import { writeRoomManifest } from '../src/runtime/rooms/manifest.js';

const cleanups: string[] = [];
afterEach(() => { for (const target of cleanups.splice(0)) fs.rmSync(target, { recursive: true, force: true }); });
function setup() { const baseDir = fs.mkdtempSync('/tmp/zigrix-steer-'); cleanups.push(baseDir); writeRoomManifest(baseDir, { schemaVersion: 1, roomId: 'room-a', taskId: 'TASK-20260730-001', leaseEpoch: 1 }); return baseDir; }
function request(baseDir: string, provider: Parameters<typeof dispatchSteer>[0]['provider'], changes = {}) { return { baseDir, roomId: 'room-a', leaseEpoch: 1, idempotencyKey: 'key-a', recipient: 'codex:primary', actor: 'tester', payload: { text: 'hello' }, provider, ...changes }; }
function intent(roomId: string, key: string, recipient = 'codex:primary') { const kind = 'input' as const; const payload = {}; return { roomId, steerId: steerIdFor(roomId, key), leaseEpoch: 1, recipient, actor: 'tester', phase: 'intent_durable' as const, at: new Date().toISOString(), idempotencyKey: key, digest: digestSteerIntent({ recipient, kind, payload, turnId: undefined }), kind, payload }; }
function bumpLease(baseDir: string, leaseEpoch: number) { writeRoomManifest(baseDir, { schemaVersion: 1, roomId: 'room-a', taskId: 'TASK-20260730-001', leaseEpoch }); }
function recoverSending(baseDir: string, key: string) { const initial = intent('room-a', key); appendSteerJournal(baseDir, initial); appendSteerJournal(baseDir, { ...initial, phase: 'sending', at: new Date().toISOString(), attempt: 1, attemptId: `${key}-attempt-1`, startedAt: new Date().toISOString() }); return reconcileSteerJournal(baseDir, 'room-a')[0]!; }

describe('runtime steer journal', () => {
  it('hashes an absent turnId identically to an explicit undefined so existing journals still verify', () => {
    // The read path omits turnId when undefined while older writers passed it explicitly.
    // canonicalJson drops undefined-valued keys, so both forms must produce one digest;
    // if that ever diverges, every pre-existing no-turn journal becomes unverifiable.
    const base = { recipient: 'codex:primary', kind: 'input' as const, payload: { text: 'hi' } };
    expect(digestSteerIntent(base)).toBe(digestSteerIntent({ ...base, turnId: undefined }));
    expect(digestSteerIntent(base)).not.toBe(digestSteerIntent({ ...base, turnId: 'turn-1' }));
  });
  it('persists durable parent shape, identity, recipient and actor', async () => {
    const baseDir = setup();
    const event = await dispatchSteer(request(baseDir, async () => ({ acknowledged: true })));
    const journal = steerJournalPath(baseDir, 'room-a');

    expect(fs.statSync(path.dirname(journal)).isDirectory()).toBe(true);
    expect(fs.statSync(path.dirname(path.dirname(journal))).isDirectory()).toBe(true);
    expect(readSteerJournal(baseDir, 'room-a')).toEqual([
      expect.objectContaining({ phase: 'intent_durable', actor: 'tester', recipient: 'codex:primary', leaseEpoch: 1 }),
      expect.objectContaining({ phase: 'sending', actor: 'tester', recipient: 'codex:primary', leaseEpoch: 1 }),
      expect.objectContaining({ phase: 'acknowledged', actor: 'tester', recipient: 'codex:primary', leaseEpoch: 1 }),
    ]);
    expect(event.phase).toBe('acknowledged');
  });
  it('rejects a symlinked steer directory for reads and appends', () => {
    const baseDir = setup();
    const external = fs.mkdtempSync('/tmp/zigrix-steer-external-');
    cleanups.push(external);
    fs.symlinkSync(external, path.join(baseDir, 'rooms', 'room-a', 'steer'));

    expect(() => readSteerJournal(baseDir, 'room-a')).toThrow(/unsafe steer journal directory/i);
    expect(() => appendSteerJournal(baseDir, intent('room-a', 'symlinked-steer'))).toThrow(/unsafe steer journal directory/i);
    expect(fs.existsSync(path.join(external, 'journal.jsonl'))).toBe(false);
  });
  it('injects duplicates zero times and rejects digest-divergent keys', async () => { const baseDir = setup(); let writes = 0; const provider = async () => { writes++; return { acknowledged: true } as const; }; await dispatchSteer(request(baseDir, provider)); await dispatchSteer(request(baseDir, provider)); expect(writes).toBe(1); await expect(dispatchSteer(request(baseDir, provider, { payload: { text: 'different' } }))).rejects.toMatchObject({ statusCode: 409 }); });
  it('rejects non-JSON payloads before either durable or provider delivery', async () => {
    const baseDir = setup();
    let writes = 0;
    const provider = async () => { writes++; return { acknowledged: true } as const; };
    const cyclic: { self?: unknown } = {}; cyclic.self = cyclic;
    // A genuine sparse array (hole at index 0), built without a sparse literal.
    const sparse: unknown[] = [];
    sparse.length = 1;
    for (const payload of [undefined, sparse, Number.POSITIVE_INFINITY, cyclic, { text: 'x'.repeat(32 * 1024) }]) {
      await expect(dispatchSteer(request(baseDir, provider, { idempotencyKey: `invalid-${String(payload)}`, payload }))).rejects.toThrow();
    }
    expect(writes).toBe(0);
    expect(readSteerJournal(baseDir, 'room-a')).toEqual([]);
  });
  it('delivers the normalized payload that durable replay retains', async () => {
    const baseDir = setup();
    let delivered: unknown;
    await dispatchSteer(request(baseDir, async ({ payload }) => { delivered = payload; return { acknowledged: true } as const; }, { payload: { z: -0, a: [{ b: 2, a: 1 }] } }));
    const replayed = readSteerJournal(baseDir, 'room-a')[0]!.payload;
    expect(delivered).toEqual(replayed);
    expect(delivered).toEqual({ a: [{ a: 1, b: 2 }], z: 0 });
  });
  it('rejects forged journal fields, dates, and intent digests', () => {
    const baseDir = setup();
    const initial = intent('room-a', 'forged-row');
    const journal = steerJournalPath(baseDir, 'room-a');
    fs.mkdirSync(path.dirname(journal), { recursive: true });
    for (const forged of [
      { ...initial, extra: true },
      { ...initial, digest: 'not-a-digest' },
      { ...initial, at: 'not-a-date' },
      { ...initial, ackSource: 'provider_ack' },
      { ...initial, digest: digestSteerIntent({ recipient: initial.recipient, kind: initial.kind, payload: { changed: true } }) },
    ]) {
      fs.writeFileSync(journal, `${JSON.stringify({ ...forged, schemaVersion: 1, seq: 1 })}\n`);
      expect(() => readSteerJournal(baseDir, 'room-a')).toThrow();
    }
  });
  it('fails closed for forged first acknowledged event', () => { const baseDir = setup(); const row = { ...intent('room-a', 'forged'), phase: 'acknowledged', ackSource: 'provider_ack', seq: 1, schemaVersion: 1 }; const journal = steerJournalPath(baseDir, 'room-a'); fs.mkdirSync(path.dirname(journal), { recursive: true }); fs.writeFileSync(journal, `${JSON.stringify(row)}\n`); expect(() => readSteerJournal(baseDir, 'room-a')).toThrow(/intent_durable/); });
  it('rejects a forged operator_assumed acknowledgement on an in-flight send', () => {
    const baseDir = setup();
    const initial = intent('room-a', 'forged-assume');
    appendSteerJournal(baseDir, initial);
    appendSteerJournal(baseDir, { ...initial, phase: 'sending', at: new Date().toISOString(), attempt: 1, attemptId: 'attempt-a', startedAt: new Date().toISOString() });
    const journal = steerJournalPath(baseDir, 'room-a');
    const forged = { ...initial, phase: 'acknowledged', ackSource: 'operator_assumed', seq: 3, schemaVersion: 1 };
    fs.appendFileSync(journal, `${JSON.stringify(forged)}\n`);
    expect(() => readSteerJournal(baseDir, 'room-a')).toThrow(/Invalid steer transition sending -> acknowledged/);
  });
  it('recovers intent-without-sending once', async () => { const baseDir = setup(); appendSteerJournal(baseDir, intent('room-a', 'recovery')); let writes = 0; const input = request(baseDir, async () => { writes++; return { acknowledged: true } as const; }, { idempotencyKey: 'recovery', payload: {} }); await dispatchSteer(input); await dispatchSteer(input); expect(writes).toBe(1); expect(readSteerJournal(baseDir, 'room-a').filter((row) => row.idempotencyKey === 'recovery').map((row) => row.phase)).toEqual(['intent_durable', 'sending', 'acknowledged']); });
  it('does not let late provider completion overwrite an operator disposition', async () => { const baseDir = setup(); let settle!: (value: { acknowledged: true }) => void; const provider = () => new Promise<{ acknowledged: true }>((resolve) => { settle = resolve; }); const pending = dispatchSteer(request(baseDir, provider)); const steerId = steerIdFor('room-a', 'key-a'); // retain provider promise until the durable sending record exists
    while (!readSteerJournal(baseDir, 'room-a').some((row) => row.phase === 'sending')) await new Promise((resolve) => setTimeout(resolve, 1));
    // Reconciliation is the crash/operator path that turns an in-flight send into delivery_unknown.
    reconcileSteerJournal(baseDir, 'room-a'); const assumed = assumeSteerDelivered({ baseDir, roomId: 'room-a', steerId, leaseEpoch: 1, actor: 'operator' }); settle({ acknowledged: true }); await expect(pending).rejects.toBeInstanceOf(StaleSteerTransitionError); expect(readSteerJournal(baseDir, 'room-a').at(-1)).toMatchObject({ phase: 'acknowledged', ackSource: 'operator_assumed', actor: 'operator' }); expect(assumed.phase).toBe('acknowledged'); });
  it('checks stale leases on every mutation', async () => { const baseDir = setup(); await expect(dispatchSteer(request(baseDir, async () => ({ acknowledged: true }), { leaseEpoch: 2 }))).rejects.toBeInstanceOf(StaleSteerLeaseError); const unknown = await dispatchSteer(request(baseDir, async () => { throw new Error('lost'); })); await expect(resendSteer({ baseDir, roomId: 'room-a', steerId: unknown.steerId, leaseEpoch: 2, actor: 'tester', provider: async () => ({ acknowledged: true }) })).rejects.toBeInstanceOf(StaleSteerLeaseError); });
  it('halts only the matching recipient and derives resend transport from durable intent', async () => { const baseDir = setup(); const unknown = await dispatchSteer(request(baseDir, async () => { throw new Error('lost'); })); await expect(dispatchSteer(request(baseDir, async () => ({ acknowledged: true }), { idempotencyKey: 'same', recipient: 'codex:primary' }))).rejects.toBeInstanceOf(SteerDeliveryHaltedError); let transport = ''; const resent = await resendSteer({ baseDir, roomId: 'room-a', steerId: unknown.steerId, leaseEpoch: 1, actor: 'tester', provider: async (row) => { transport = row.transport; return { acknowledged: true }; } }); expect(transport).toBe('codex'); expect(resent.phase).toBe('acknowledged'); const other = await dispatchSteer(request(baseDir, async () => ({ acknowledged: true }), { idempotencyKey: 'other', recipient: 'codex:secondary' })); expect(other.phase).toBe('acknowledged'); expect(consumeSteer({ baseDir, roomId: 'room-a', steerId: resent.steerId, leaseEpoch: 1, actor: 'consumer' }).actor).toBe('consumer'); });
  it('advances recovered steers to the adopted lease epoch', async () => {
    const resendBaseDir = setup();
    const unknown = recoverSending(resendBaseDir, 'resend-after-adoption');
    expect(unknown).toMatchObject({ phase: 'delivery_unknown', leaseEpoch: 1 });
    bumpLease(resendBaseDir, 2);
    let resendWrites = 0;
    const resent = await resendSteer({ baseDir: resendBaseDir, roomId: 'room-a', steerId: unknown.steerId, leaseEpoch: 2, actor: 'operator', provider: async () => { resendWrites++; return { acknowledged: true }; } });
    expect(resendWrites).toBe(1);
    expect(resent).toMatchObject({ phase: 'acknowledged', leaseEpoch: 2 });
    expect(readSteerJournal(resendBaseDir, 'room-a').slice(-2).map((event) => [event.phase, event.leaseEpoch])).toEqual([['sending', 2], ['acknowledged', 2]]);

    const dispositionBaseDir = setup();
    const dispositionUnknown = recoverSending(dispositionBaseDir, 'assume-after-adoption');
    bumpLease(dispositionBaseDir, 2);
    const assumed = assumeSteerDelivered({ baseDir: dispositionBaseDir, roomId: 'room-a', steerId: dispositionUnknown.steerId, leaseEpoch: 2, actor: 'operator' });
    const consumed = consumeSteer({ baseDir: dispositionBaseDir, roomId: 'room-a', steerId: dispositionUnknown.steerId, leaseEpoch: 2, actor: 'consumer' });
    expect(assumed).toMatchObject({ phase: 'acknowledged', ackSource: 'operator_assumed', leaseEpoch: 2 });
    expect(consumed).toMatchObject({ phase: 'consumed', leaseEpoch: 2 });

    const recoveryBaseDir = setup();
    appendSteerJournal(recoveryBaseDir, intent('room-a', 'intent-only-after-adoption'));
    bumpLease(recoveryBaseDir, 2);
    let recoveryWrites = 0;
    const recoveryInput = request(recoveryBaseDir, async () => { recoveryWrites++; return { acknowledged: true } as const; }, { idempotencyKey: 'intent-only-after-adoption', payload: {}, leaseEpoch: 2 });
    await dispatchSteer(recoveryInput);
    await dispatchSteer(recoveryInput);
    expect(recoveryWrites).toBe(1);
    expect(readSteerJournal(recoveryBaseDir, 'room-a').map((event) => [event.phase, event.leaseEpoch])).toEqual([['intent_durable', 1], ['sending', 2], ['acknowledged', 2]]);

    expect(() => appendSteerJournal(recoveryBaseDir, { ...intent('room-a', 'stale-after-adoption'), leaseEpoch: 1 })).toThrow(/Stale steer journal lease/);
  });
  it('rejects a lease epoch decrease within a steer', () => {
    const baseDir = setup();
    const initial = intent('room-a', 'decreasing-epoch');
    appendSteerJournal(baseDir, initial);
    bumpLease(baseDir, 2);
    appendSteerJournal(baseDir, { ...initial, leaseEpoch: 2, phase: 'sending', at: new Date().toISOString(), attempt: 1, attemptId: 'decreasing-epoch-attempt', startedAt: new Date().toISOString() });
    const journal = steerJournalPath(baseDir, 'room-a');
    fs.appendFileSync(journal, `${JSON.stringify({ ...initial, schemaVersion: 1, seq: 3, leaseEpoch: 1, phase: 'delivery_unknown', at: new Date().toISOString(), reason: 'forged' })}\n`);
    expect(() => readSteerJournal(baseDir, 'room-a')).toThrow(/Non-monotonic steer lease epoch/);
  });
  it('projects recipient and never promotes sending', () => { const baseDir = setup(); const initial = intent('room-a', 'projection'); appendSteerJournal(baseDir, initial); appendSteerJournal(baseDir, { ...initial, actor: 'tester', phase: 'sending', at: new Date().toISOString(), attempt: 1, attemptId: 'attempt-a', startedAt: new Date().toISOString() }); const events = readSteerJournal(baseDir, 'room-a'); expect(projectSteerJournal(events)).toEqual(reconstructSteerProjection(events)); expect(projectSteerJournal(events)[0]).toMatchObject({ status: 'queued', in_flight: true, recipient: 'codex:primary' }); });
  it('reserves capacity for a steer intent, sending transition, and complete transition', async () => {
    const baseDir = setup();
    const payload = { text: 'x'.repeat(32 * 1024 - 64) };
    const largeIntent = (key: string, eventPayload = payload) => {
      const recipient = 'codex:primary';
      const kind = 'input' as const;
      return {
        roomId: 'room-a', steerId: steerIdFor('room-a', key), leaseEpoch: 1, recipient, actor: 'tester',
        phase: 'intent_durable' as const, at: new Date().toISOString(), idempotencyKey: key,
        digest: digestSteerIntent({ recipient, kind, payload: eventPayload }), kind, payload: eventPayload,
      };
    };
    const journal = steerJournalPath(baseDir, 'room-a');
    const fillerPayload = { text: 'x'.repeat(30 * 1024) };
    const rows = Array.from({ length: 5 }, (_, index) => ({ ...largeIntent(`filler-${index}`, fillerPayload), schemaVersion: 1, seq: index + 1 }));
    fs.mkdirSync(path.dirname(journal), { recursive: true });
    fs.writeFileSync(journal, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    const before = fs.readFileSync(journal);

    expect(readSteerJournal(baseDir, 'room-a')).toHaveLength(5);
    let writes = 0;
    await expect(dispatchSteer(request(baseDir, async () => {
      writes++;
      return { acknowledged: false as const, reason: 'x'.repeat(32 * 1024) };
    }, { idempotencyKey: 'complete-over-capacity', payload }))).rejects.toThrow(/read limit/i);
    expect(writes).toBe(0);
    expect(fs.readFileSync(journal)).toEqual(before);

    const admitted = setup();
    const terminal = await dispatchSteer(request(admitted, async () => ({
      acknowledged: false as const,
      reason: 'x'.repeat(32 * 1024),
    }), { payload }));
    expect(terminal).toMatchObject({ phase: 'rejected', reason: 'x'.repeat(32 * 1024) });
    expect(readSteerJournal(admitted, 'room-a').map((row) => row.phase)).toEqual(['intent_durable', 'sending', 'rejected']);
  });
  it('reserves terminal capacity for every concurrently pending provider write', async () => {
    const baseDir = setup();
    const payload = { text: 'x'.repeat(24 * 1024) };
    const reason = 'x'.repeat(32 * 1024);
    const settle: Array<() => void> = [];
    let writes = 0;
    const provider = async () => {
      writes++;
      return new Promise<{ acknowledged: false; reason: string }>((resolve) => {
        settle.push(() => resolve({ acknowledged: false, reason }));
      });
    };

    const first = dispatchSteer(request(baseDir, provider, { idempotencyKey: 'pending-1', payload }));
    const second = dispatchSteer(request(baseDir, provider, { idempotencyKey: 'pending-2', payload }));
    await expect(dispatchSteer(request(baseDir, provider, { idempotencyKey: 'pending-3', payload }))).rejects.toThrow(/read limit/i);
    expect(writes).toBe(2);

    settle.shift()!();
    settle.shift()!();
    await expect(first).resolves.toMatchObject({ phase: 'rejected', reason });
    await expect(second).resolves.toMatchObject({ phase: 'rejected', reason });
    expect(readSteerJournal(baseDir, 'room-a').map((row) => [row.idempotencyKey, row.phase])).toEqual([
      ['pending-1', 'intent_durable'], ['pending-1', 'sending'], ['pending-2', 'intent_durable'], ['pending-2', 'sending'],
      ['pending-1', 'rejected'], ['pending-2', 'rejected'],
    ]);
  });
  it('bounds control-character provider errors by their serialized JSON bytes', async () => {
    const baseDir = setup();
    const reason = '\u0000'.repeat(Math.floor((32 * 1024) / 6) + 1);
    const rejected = await dispatchSteer(request(baseDir, async () => ({
      acknowledged: false as const,
      reason,
    })));
    expect(rejected.phase).toBe('rejected');
    expect(rejected.reason).toBe(reason.slice(0, -1));
    expect(Buffer.byteLength(JSON.stringify(rejected.reason), 'utf8')).toBeLessThanOrEqual(32 * 1024 + 2);
    expect(readSteerJournal(baseDir, 'room-a').at(-1)).toMatchObject({ phase: 'rejected', reason: rejected.reason });
  });
  it('bounds control-character provider exceptions by their serialized JSON bytes', async () => {
    const baseDir = setup();
    const reason = '\u0000'.repeat(Math.floor((32 * 1024) / 6) + 1);
    const unknown = await dispatchSteer(request(baseDir, async () => {
      throw new Error(reason);
    }));
    expect(unknown.phase).toBe('delivery_unknown');
    expect(unknown.reason).toBe(reason.slice(0, -1));
    expect(Buffer.byteLength(JSON.stringify(unknown.reason), 'utf8')).toBeLessThanOrEqual(32 * 1024 + 2);
    expect(readSteerJournal(baseDir, 'room-a').at(-1)).toMatchObject({ phase: 'delivery_unknown', reason: unknown.reason });
  });
  it('propagates a failed consumed append after acknowledging delivery', async () => {
    const baseDir = setup();
    const failure = new Error('injected consumed append failure');
    const originalWrite = fs.writeFileSync;
    let completionAppends = 0;
    let restore = () => {};
    const provider = async () => {
      const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(((...args: Parameters<typeof fs.writeFileSync>) => {
        const serialized = String(args[1]);
        if ((serialized.includes('"phase":"acknowledged"') || serialized.includes('"phase":"consumed"')) && ++completionAppends === 2) throw failure;
        return originalWrite(...args);
      }) as typeof fs.writeFileSync);
      restore = () => write.mockRestore();
      return { acknowledged: true as const, consumed: true };
    };
    try {
      await expect(dispatchSteer(request(baseDir, provider))).rejects.toBe(failure);
      expect(readSteerJournal(baseDir, 'room-a').map((row) => row.phase)).toEqual(['intent_durable', 'sending', 'acknowledged']);
    } finally {
      restore();
    }
  });
  it('records delivery_unknown for a malformed provider result instead of stranding the steer', async () => {
    const baseDir = setup();
    // A provider result we cannot interpret is provider-domain uncertainty, not a local
    // failure: it must still reach a terminal row rather than leave the steer at sending.
    // Each case uses its own recipient: the first delivery_unknown correctly halts a
    // recipient, so reusing one would prove the halt rather than the interpretation.
    for (const [key, recipient, malformed] of [
      ['bad-ack', 'codex:two', { acknowledged: 'yes' }],
      ['not-object', 'codex:three', null],
    ] as const) {
      const event = await dispatchSteer(request(baseDir, async () => malformed as never, { idempotencyKey: key, recipient }));
      expect(event.phase).toBe('delivery_unknown');
    }
    expect(readSteerJournal(baseDir, 'room-a').filter((row) => row.phase === 'delivery_unknown')).toHaveLength(2);

    // A definitive rejection stays a rejection even when only its reason is unreadable:
    // downgrading it to uncertainty would halt the recipient over a cosmetic field.
    const rejected = await dispatchSteer(request(baseDir, async () => ({ acknowledged: false, reason: 123 }) as never, { idempotencyKey: 'bad-reason', recipient: 'codex:one' }));
    expect(rejected.phase).toBe('rejected');
    expect(rejected.reason).toContain('unreadable reason');
  });
  it('reserves acknowledged-plus-consumed capacity for concurrent providers', async () => {
    const baseDir = setup();
    const payload = { text: 'x'.repeat(25 * 1024) };
    const settle: Array<() => void> = [];
    let writes = 0;
    const provider = async () => {
      writes++;
      return new Promise<{ acknowledged: true; consumed: true }>((resolve) => {
        settle.push(() => resolve({ acknowledged: true, consumed: true }));
      });
    };

    const first = dispatchSteer(request(baseDir, provider, { idempotencyKey: 'consumed-1', payload }));
    const second = dispatchSteer(request(baseDir, provider, { idempotencyKey: 'consumed-2', payload }));
    await expect(dispatchSteer(request(baseDir, provider, { idempotencyKey: 'consumed-3', payload }))).rejects.toThrow(/read limit/i);
    expect(writes).toBe(2);
    expect(readSteerJournal(baseDir, 'room-a').map((row) => [row.idempotencyKey, row.phase])).toEqual([
      ['consumed-1', 'intent_durable'], ['consumed-1', 'sending'],
      ['consumed-2', 'intent_durable'], ['consumed-2', 'sending'],
    ]);

    settle.shift()!();
    settle.shift()!();
    await expect(first).resolves.toMatchObject({ phase: 'acknowledged' });
    await expect(second).resolves.toMatchObject({ phase: 'acknowledged' });
    expect(readSteerJournal(baseDir, 'room-a').map((row) => [row.idempotencyKey, row.phase])).toEqual([
      ['consumed-1', 'intent_durable'], ['consumed-1', 'sending'],
      ['consumed-2', 'intent_durable'], ['consumed-2', 'sending'],
      ['consumed-1', 'acknowledged'], ['consumed-1', 'consumed'],
      ['consumed-2', 'acknowledged'], ['consumed-2', 'consumed'],
    ]);
  });
});
