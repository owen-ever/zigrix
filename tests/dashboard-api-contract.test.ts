import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  verifySession: vi.fn(),
  submitDashboardCommand: vi.fn(),
  getCommandReconciliationState: vi.fn(),
  openCanonicalEventStream: vi.fn(),
  captureCanonicalSnapshotBoundary: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  SESSION_COOKIE_NAME: 'zigrix_session',
  verifySession: mocks.verifySession,
  getDashboardConfig: () => ({ corsOrigins: [] }),
}));

vi.mock('@/lib/canonical-control', async () => {
  const actual = await vi.importActual<typeof import('@/lib/canonical-control')>(
    '@/lib/canonical-control',
  );
  return {
    ...actual,
    submitDashboardCommand: mocks.submitDashboardCommand,
    getCommandReconciliationState: mocks.getCommandReconciliationState,
    openCanonicalEventStream: mocks.openCanonicalEventStream,
    captureCanonicalSnapshotBoundary: mocks.captureCanonicalSnapshotBoundary,
    subscribeCanonicalCapabilities: () => () => {},
  };
});

import { POST as postCommand } from '@/app/api/commands/route';
import { GET as getStream } from '@/app/api/stream/route';

const decoder = new TextDecoder();
const validCommand = {
  schemaVersion: 1,
  commandId: '11111111-1111-4111-8111-111111111111',
  goalId: 'goal-contract',
  taskId: null,
  expectedRevision: 4,
  kind: 'follow_up',
  payload: { message: 'inspect the durable state' },
};

function commandRequest(body: BodyInit, contentType = 'application/json'): NextRequest {
  return new NextRequest('http://localhost/api/commands', {
    method: 'POST',
    headers: {
      cookie: 'zigrix_session=test-session',
      'content-type': contentType,
    },
    body,
  });
}

function streamRequest(lastEventId?: string, taskId?: string, signal?: AbortSignal): NextRequest {
  const headers: Record<string, string> = { cookie: 'zigrix_session=test-session' };
  if (lastEventId !== undefined) headers['last-event-id'] = lastEventId;
  const url = new URL('http://localhost/api/stream');
  if (taskId !== undefined) url.searchParams.set('taskId', taskId);
  return new NextRequest(url, { headers, signal });
}

function subscription(read = vi.fn(() => ({
  kind: 'events',
  fromEventId: '1',
  throughEventId: '0',
  events: [],
}))) {
  return { read, acknowledge: vi.fn(), close: vi.fn() };
}

function eventsBoundary(eventIds: string[]) {
  return {
    kind: 'events' as const,
    snapshot: null,
    events: eventIds.map((eventId) => ({
      schemaVersion: 1 as const,
      kind: 'event' as const,
      eventId,
      operationId: `operation-${eventId}`,
      goal: null,
      payload: { event: 'contract_event' },
      committedAt: '2026-07-14T12:00:00.000Z',
    })),
    subscription: subscription(),
  };
}

function snapshotBoundary(highWatermarkEventId: string) {
  return {
    kind: 'snapshot' as const,
    snapshot: {
      highWatermarkEventId,
      goals: [],
      commandLedgerCheckpoint: {
        schemaVersion: 1 as const,
        kind: 'event_command_ledger_checkpoint' as const,
        throughEventId: highWatermarkEventId,
        checkpoint: { records: [] },
      },
      canonical: {
        goals: [],
        dagEdges: [],
        worktrees: [],
        interventions: [],
        commands: [],
        highWatermarkEventId,
        capabilities: {},
      },
    },
    events: [] as const,
    subscription: subscription(),
  };
}

async function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const result = await reader.read();
  expect(result.done).toBe(false);
  return decoder.decode(result.value);
}

async function readUntilEvent(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  eventName: string,
): Promise<string> {
  for (let index = 0; index < 4; index += 1) {
    const chunk = await readChunk(reader);
    if (chunk.includes(`event: ${eventName}\n`)) return chunk;
  }
  throw new Error(`SSE event ${eventName} was not emitted`);
}

beforeEach(() => {
  mocks.verifySession.mockResolvedValue({ username: 'dashboard-admin' });
  mocks.submitDashboardCommand.mockReturnValue({
    schemaVersion: 1,
    kind: 'dashboard_command',
    revision: 1,
    request: validCommand,
    status: 'accepted',
    eventId: '7',
  });
  mocks.getCommandReconciliationState.mockReturnValue({
    commands: [],
    capabilities: {},
    highWatermarkEventId: '0',
  });
  mocks.openCanonicalEventStream.mockReturnValue(eventsBoundary([]));
  mocks.captureCanonicalSnapshotBoundary.mockReturnValue(snapshotBoundary('0'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('/api/commands contract', () => {
  it('rejects an unauthenticated command before parsing or dispatch', async () => {
    mocks.verifySession.mockResolvedValue(null);

    const response = await postCommand(commandRequest(JSON.stringify(validCommand)));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { code: 'unauthorized', message: 'Authentication is required' },
    });
    expect(mocks.submitDashboardCommand).not.toHaveBeenCalled();
  });

  it('rejects malformed JSON without invoking canonical validation or dispatch', async () => {
    const response = await postCommand(commandRequest('{'));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: 'invalid_command', message: 'Request body must be valid JSON' },
    });
    expect(mocks.submitDashboardCommand).not.toHaveBeenCalled();
  });

  it('rejects a structurally invalid canonical command request', async () => {
    const response = await postCommand(commandRequest(JSON.stringify({
      ...validCommand,
      commandId: 'mutable-client-label',
    })));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: 'invalid_command' },
    });
    expect(mocks.submitDashboardCommand).not.toHaveBeenCalled();
  });

  it('maps capability-disabled submission to capability_unsupported without fake acceptance', async () => {
    const error = Object.assign(new Error('no concrete consumer is registered for follow_up'), {
      code: 'capability_unsupported',
    });
    mocks.submitDashboardCommand.mockImplementation(() => { throw error; });

    const response = await postCommand(commandRequest(JSON.stringify(validCommand)));

    expect(response.status).toBe(501);
    expect(await response.json()).toEqual({
      error: {
        code: 'capability_unsupported',
        message: 'no concrete consumer is registered for follow_up',
      },
    });
  });
});

describe('/api/stream contract', () => {
  it('rejects an unauthenticated stream before opening a canonical subscription', async () => {
    mocks.verifySession.mockResolvedValue(null);

    const response = await getStream(streamRequest());

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(mocks.openCanonicalEventStream).not.toHaveBeenCalled();
  });

  it.each(['-1', '01', '1.0', '18446744073709551616'])(
    'rejects invalid uint64 cursor %s',
    async (cursor) => {
      const response = await getStream(streamRequest(cursor));

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: {
          code: 'invalid_event_cursor',
          message: 'Last-Event-ID must be a uint64 decimal string',
        },
      });
      expect(mocks.openCanonicalEventStream).not.toHaveBeenCalled();
    },
  );

  it.each(['', '../secrets', 'TASK-20260714-001/../../secrets', `TASK-${'9'.repeat(128)}`])(
    'rejects unsafe or oversized taskId %s before opening a subscription',
    async (taskId) => {
      const response = await getStream(streamRequest(undefined, taskId));

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: {
          code: 'invalid_task_id',
          message: 'taskId must match DEV|TEST|TASK-YYYYMMDD-NNN',
        },
      });
      expect(mocks.openCanonicalEventStream).not.toHaveBeenCalled();
    },
  );

  it('closes the active subscription exactly once when the response reader is cancelled', async () => {
    const active = subscription();
    mocks.openCanonicalEventStream.mockReturnValue({
      ...eventsBoundary([]),
      subscription: active,
    });
    const response = await getStream(streamRequest());
    const reader = response.body!.getReader();

    await reader.cancel();
    await reader.cancel();

    expect(active.close).toHaveBeenCalledOnce();
  });
  it('retries a transient canonical subscription close failure before declaring release', async () => {
    const active = subscription();
    active.close
      .mockImplementationOnce(() => {
        throw new Error('transient lease release failure');
      })
      .mockImplementationOnce(() => undefined);
    mocks.openCanonicalEventStream.mockReturnValue({
      ...eventsBoundary([]),
      subscription: active,
    });
    const response = await getStream(streamRequest());

    await response.body!.cancel();

    expect(active.close).toHaveBeenCalledTimes(2);
  });
  it('keeps retrying canonical subscription release after the immediate retry budget is exhausted', async () => {
    vi.useFakeTimers();
    const active = subscription();
    active.close
      .mockImplementationOnce(() => {
        throw new Error('lease release failure 1');
      })
      .mockImplementationOnce(() => {
        throw new Error('lease release failure 2');
      })
      .mockImplementationOnce(() => {
        throw new Error('lease release failure 3');
      })
      .mockImplementationOnce(() => undefined);
    mocks.openCanonicalEventStream.mockReturnValue({
      ...eventsBoundary([]),
      subscription: active,
    });
    const response = await getStream(streamRequest());

    await response.body!.cancel();
    expect(active.close).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(100);
    expect(active.close).toHaveBeenCalledTimes(4);
  });

  it('closes the active subscription exactly once when the request is aborted', async () => {
    const active = subscription();
    const abort = new AbortController();
    mocks.openCanonicalEventStream.mockReturnValue({
      ...eventsBoundary([]),
      subscription: active,
    });
    const response = await getStream(streamRequest(undefined, undefined, abort.signal));

    abort.abort();
    await Promise.resolve();
    await response.body!.cancel();

    expect(active.close).toHaveBeenCalledOnce();
  });

  it('closes the active subscription exactly once when canonical queue pressure terminates delivery', async () => {
    const active = subscription();
    mocks.openCanonicalEventStream.mockReturnValue({
      ...eventsBoundary(Array.from({ length: 34 }, (_, index) => String(index + 1))),
      subscription: active,
    });

    const response = await getStream(streamRequest());

    expect(active.close).toHaveBeenCalledOnce();
    await response.body!.cancel();
    expect(active.close).toHaveBeenCalledOnce();
  });

  it('closes the active subscription exactly once when initial acknowledgement throws', async () => {
    const active = subscription();
    active.acknowledge.mockImplementation(() => {
      throw new Error('injected acknowledgement failure');
    });
    mocks.openCanonicalEventStream.mockReturnValue({
      ...eventsBoundary(['1']),
      subscription: active,
    });

    const response = await getStream(streamRequest());
    await response.body!.cancel();

    expect(active.close).toHaveBeenCalledOnce();
  });

  it('closes the active subscription exactly once when canonical polling throws', async () => {
    vi.useFakeTimers();
    const active = subscription(vi.fn(() => {
      throw new Error('injected canonical read failure');
    }));
    mocks.openCanonicalEventStream.mockReturnValue({
      ...eventsBoundary([]),
      subscription: active,
    });
    const response = await getStream(streamRequest());

    await vi.advanceTimersByTimeAsync(1_000);
    await response.body!.cancel();

    expect(active.close).toHaveBeenCalledOnce();
  });

  it('drops auxiliary events under pressure without closing canonical delivery', async () => {
    vi.useFakeTimers();
    let reads = 0;
    const active = subscription(vi.fn(() => {
      reads += 1;
      if (reads !== 451) {
        return {
          kind: 'events',
          fromEventId: '1',
          throughEventId: '0',
          events: [],
        };
      }
      return {
        kind: 'events',
        fromEventId: '1',
        throughEventId: '1',
        events: [{
          schemaVersion: 1,
          kind: 'event',
          eventId: '1',
          operationId: 'canonical-after-auxiliary-pressure',
          goal: null,
          payload: { event: 'canonical_after_auxiliary_pressure' },
          committedAt: '2026-07-14T12:00:00.000Z',
        }],
      };
    }));
    mocks.openCanonicalEventStream.mockReturnValue({
      ...eventsBoundary([]),
      subscription: active,
    });
    const response = await getStream(streamRequest());
    const reader = response.body!.getReader();

    try {
      await vi.advanceTimersByTimeAsync(451_000);
      let canonicalChunk: string | null = null;
      for (let index = 0; index < 40 && canonicalChunk === null; index += 1) {
        const chunk = await readChunk(reader);
        if (chunk.includes('event: canonical_event\n')) canonicalChunk = chunk;
      }
      expect(canonicalChunk).toContain('id: 1\n');
      expect(active.close).not.toHaveBeenCalled();
      expect(active.acknowledge).toHaveBeenCalledWith('1');
    } finally {
      await reader.cancel();
    }
    expect(active.close).toHaveBeenCalledOnce();
  });

  it('formats monotonic uint64 event IDs exactly as SSE id fields', async () => {
    const ids = ['9007199254740992', '9007199254740993'];
    mocks.openCanonicalEventStream.mockReturnValue(eventsBoundary(ids));
    const response = await getStream(streamRequest('9007199254740991'));
    const reader = response.body!.getReader();

    try {
      const chunks = [await readChunk(reader), await readChunk(reader)];
      expect(chunks.map((chunk) => chunk.match(/^id: (\d+)$/m)?.[1])).toEqual(ids);
      expect(chunks.every((chunk) => chunk.includes('event: canonical_event\n'))).toBe(true);
      expect(chunks.map((chunk) => JSON.parse(chunk.match(/^data: (.+)$/m)![1]).eventId)).toEqual(ids);
      expect(BigInt(ids[1]) > BigInt(ids[0])).toBe(true);
    } finally {
      await reader.cancel();
    }
  });

  it('emits a snapshot catch-up at the captured high watermark for a fresh stream', async () => {
    mocks.openCanonicalEventStream.mockReturnValue(snapshotBoundary('18446744073709551615'));
    const response = await getStream(streamRequest());
    const reader = response.body!.getReader();

    try {
      const chunk = await readChunk(reader);
      expect(chunk).toContain('id: 18446744073709551615\n');
      expect(chunk).toContain('event: snapshot_catchup\n');
      expect(JSON.parse(chunk.match(/^data: (.+)$/m)![1])).toMatchObject({
        highWatermarkEventId: '18446744073709551615',
        commandLedgerCheckpoint: { throughEventId: '18446744073709551615' },
        canonical: { highWatermarkEventId: '18446744073709551615' },
      });
      expect(mocks.openCanonicalEventStream).toHaveBeenCalledWith(null);
    } finally {
      await reader.cancel();
    }
  });

  it('falls back to a new snapshot when the live subscription leaves the replay window', async () => {
    vi.useFakeTimers();
    const staleSubscription = subscription(vi.fn(() => ({
      kind: 'snapshot_required',
      retentionLowWatermark: '12',
      resolvedHighWatermark: '20',
    })));
    mocks.openCanonicalEventStream.mockReturnValue({
      ...eventsBoundary([]),
      subscription: staleSubscription,
    });
    const replacementBoundary = snapshotBoundary('20');
    mocks.captureCanonicalSnapshotBoundary.mockReturnValue(replacementBoundary);

    const response = await getStream(streamRequest('10'));
    const reader = response.body!.getReader();

    try {
      await vi.advanceTimersByTimeAsync(1_000);
      const chunk = await readUntilEvent(reader, 'snapshot_catchup');
      expect(chunk).toContain('id: 20\n');
      expect(staleSubscription.close).toHaveBeenCalledOnce();
      expect(mocks.captureCanonicalSnapshotBoundary).toHaveBeenCalledOnce();
    } finally {
      await reader.cancel();
    }
    expect(staleSubscription.close).toHaveBeenCalledOnce();
    expect(replacementBoundary.subscription.close).toHaveBeenCalledOnce();
  });

  it('does not double-close the stale lease when snapshot capture fails', async () => {
    vi.useFakeTimers();
    const staleSubscription = subscription(vi.fn(() => ({
      kind: 'snapshot_required',
      retentionLowWatermark: '12',
      resolvedHighWatermark: '20',
    })));
    mocks.openCanonicalEventStream.mockReturnValue({
      ...eventsBoundary([]),
      subscription: staleSubscription,
    });
    mocks.captureCanonicalSnapshotBoundary.mockImplementation(() => {
      throw new Error('injected snapshot capture failure');
    });
    const response = await getStream(streamRequest('10'));

    await vi.advanceTimersByTimeAsync(1_000);
    await response.body!.cancel();

    expect(staleSubscription.close).toHaveBeenCalledOnce();
    expect(mocks.captureCanonicalSnapshotBoundary).toHaveBeenCalledOnce();
  });
});
