import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import {
  CodexAppServerAdapter,
  CodexDeliveryUnknownError,
  CodexTurnNotStartedError,
  CodexAuthenticationError,
  CodexProviderError,
  type CodexChildProcess,
} from '../src/agents/adapters/codex.js';
import type { WorkerAssignment } from '../src/runtime/types.js';

type Request = { id?: number; method: string; params?: Record<string, unknown> };

class FakeCodexProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly requests: Request[] = [];
  readonly stdin: Writable;
  private input = '';
  onRequest: (request: Request) => void = () => {};

  constructor() {
    super();
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        this.input += String(chunk);
        for (;;) {
          const newline = this.input.indexOf('\n');
          if (newline < 0) break;
          const line = this.input.slice(0, newline);
          this.input = this.input.slice(newline + 1);
          const request = JSON.parse(line) as Request;
          this.requests.push(request);
          this.onRequest(request);
        }
        callback();
      },
    });
  }

  reply(id: number | undefined, result: unknown): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  }

  event(method: string, params: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  kill(): boolean {
    this.emit('close', 0);
    return true;
  }
}

const assignment: WorkerAssignment = {
  taskId: 'task-1',
  unitId: 'unit-1',
  assignmentEpoch: 1,
  agentId: 'worker-1',
  label: 'Worker',
  projectDir: '/project',
  promptDigest: 'digest',
  prompt: 'Implement the unit.',
};

function fixture(timeoutMs = 100) {
  const process = new FakeCodexProcess();
  let nextThread = 1;
  process.onRequest = (request) => {
    if (request.method === 'initialize') process.reply(request.id, { protocolVersion: '1' });
    if (request.method === 'account/read') process.reply(request.id, { account: { id: 'account-1', email: 'person@example.test' } });
    if (request.method === 'thread/start') process.reply(request.id, { thread: { id: `thread-${nextThread++}` } });
    if (request.method === 'turn/start') {
      const threadId = request.params?.threadId as string;
      process.reply(request.id, { turn: { id: 'turn-1' } });
      process.event('item/agentMessage/delta', { threadId, turnId: 'turn-1', itemType: 'agentMessage', delta: 'Finished.' });
      process.event('turn/completed', { threadId, turnId: 'turn-1', status: 'completed' });
    }
  };
  const adapter = new CodexAppServerAdapter({
    timeoutMs,
    childProcessFactory: () => process as unknown as CodexChildProcess,
  });
  return { process, adapter };
}

describe('CodexAppServerAdapter', () => {
  it('initializes before account/read and opens exactly two distinct threads', async () => {
    const { adapter, process } = fixture();

    await adapter.start();
    await adapter.readAccount();
    const orchestrator = await adapter.openOrchestratorSession();
    const worker = await adapter.spawnWorker(assignment);

    expect(process.requests.map((request) => request.method)).toEqual([
      'initialize',
      'initialized',
      'account/read',
      'thread/start',
      'thread/start',
    ]);
    expect(orchestrator.threadId).not.toBe(worker.threadId);
    expect(adapter.sessionCount).toBe(2);
    expect(adapter.sessionIds).toEqual([orchestrator.sessionId, worker.sessionId]);
    await expect(adapter.spawnWorker(assignment)).rejects.toThrow(/at most two sessions/);
  });

  it('returns completed worker evidence including agent message deltas', async () => {
    const { adapter } = fixture();
    const worker = await adapter.spawnWorker(assignment);

    await expect(adapter.awaitUnitResult(assignment, worker)).resolves.toEqual({
      payload: {
        provider: 'codex',
        threadId: 'thread-1',
        turnId: 'turn-1',
        status: 'completed',
        messages: ['Finished.'],
      },
    });
  });

  it('rejects failed turns instead of converting them into completion evidence', async () => {
    const { adapter, process } = fixture();
    process.onRequest = (request) => {
      if (request.method === 'initialize') process.reply(request.id, {});
      if (request.method === 'thread/start') process.reply(request.id, { thread: { id: 'thread-failed' } });
      if (request.method === 'turn/start') {
        process.reply(request.id, { turn: { id: 'turn-failed' } });
        process.event('turn/completed', {
          threadId: 'thread-failed',
          turnId: 'turn-failed',
          status: 'failed',
        });
      }
    };
    const worker = await adapter.spawnWorker(assignment);

    await expect(adapter.awaitUnitResult(assignment, worker)).rejects.toThrow(
      'Codex turn did not complete successfully: failed',
    );
  });

  it('fails a waiting turn immediately when the app-server stream becomes corrupt', async () => {
    const { adapter, process } = fixture();
    process.onRequest = (request) => {
      if (request.method === 'initialize') process.reply(request.id, {});
      if (request.method === 'thread/start') process.reply(request.id, { thread: { id: 'thread-corrupt' } });
      if (request.method === 'turn/start') {
        process.reply(request.id, { turn: { id: 'turn-corrupt' } });
        process.stdout.write('not-json\n');
      }
    };
    const worker = await adapter.spawnWorker(assignment);

    await expect(adapter.awaitUnitResult(assignment, worker)).rejects.toThrow(
      'Codex app-server emitted invalid JSON',
    );
  });

  it('rejects an assignment without a prompt before issuing turn/start', async () => {
    const { adapter, process } = fixture();
    const worker = await adapter.spawnWorker(assignment);

    await expect(adapter.awaitUnitResult({ ...assignment, prompt: undefined }, worker)).rejects.toThrow(
      'requires a non-empty prompt',
    );
    expect(process.requests.filter((request) => request.method === 'turn/start')).toHaveLength(0);
  });

  it('bounds cumulative turn output before accepting completion evidence', async () => {
    const { adapter, process } = fixture();
    process.onRequest = (request) => {
      if (request.method === 'initialize') process.reply(request.id, {});
      if (request.method === 'thread/start') process.reply(request.id, { thread: { id: 'thread-large' } });
      if (request.method === 'turn/start') {
        process.reply(request.id, { turn: { id: 'turn-large' } });
        process.event('item/agentMessage/delta', {
          threadId: 'thread-large',
          turnId: 'turn-large',
          itemType: 'agentMessage',
          delta: 'x'.repeat(262_144),
        });
        process.event('turn/completed', {
          threadId: 'thread-large',
          turnId: 'turn-large',
          status: 'completed',
        });
      }
    };
    const worker = await adapter.spawnWorker(assignment);

    await expect(adapter.awaitUnitResult(assignment, worker)).rejects.toThrow('bounded capture limit');
  });

  it('does not replay a mutating request when its response is lost', async () => {
    const { adapter, process } = fixture();
    process.onRequest = (request) => {
      if (request.method === 'initialize') process.reply(request.id, {});
      if (request.method === 'thread/start') queueMicrotask(() => process.emit('close', 1));
    };

    await expect(adapter.openOrchestratorSession()).rejects.toBeInstanceOf(CodexDeliveryUnknownError);
    expect(process.requests.filter((request) => request.method === 'thread/start')).toHaveLength(1);
  });

  it('halts later mutations after a live provider withholds a mutating response', async () => {
    const { adapter, process } = fixture(20);
    process.onRequest = (request) => {
      if (request.method === 'initialize') process.reply(request.id, {});
      // The live process deliberately never acknowledges thread/start.
    };

    await expect(adapter.openOrchestratorSession()).rejects.toBeInstanceOf(CodexDeliveryUnknownError);
    await new Promise((resolve) => setTimeout(resolve, 40));
    await expect(adapter.openOrchestratorSession()).rejects.toBeInstanceOf(CodexDeliveryUnknownError);
    expect(process.requests.filter((request) => request.method === 'thread/start')).toHaveLength(1);
  });
  it('steers and interrupts only an active turn, tracking turn lifecycle notifications', async () => {
    const { adapter, process } = fixture();
    process.onRequest = (request) => {
      if (request.method === 'initialize') process.reply(request.id, {});
      if (request.method === 'thread/start') process.reply(request.id, { thread: { id: 'thread-steer' } });
      if (request.method === 'turn/start') {
        process.reply(request.id, { turn: { id: 'turn-steer' } });
      }
      // Real app-server contract: turn/steer takes expectedTurnId and echoes the applied turnId.
      if (request.method === 'turn/steer') process.reply(request.id, { turnId: request.params?.expectedTurnId });
      if (request.method === 'turn/interrupt') process.reply(request.id, {});
    };
    const worker = await adapter.spawnWorker(assignment);
    const running = adapter.awaitUnitResult(assignment, worker);
    await new Promise((resolve) => setImmediate(resolve));

    await expect(adapter.steer({ session: worker, kind: 'input', payload: { text: 'Focus.' } })).resolves.toEqual({ acknowledged: true, consumed: true });
    await expect(adapter.interrupt(worker)).resolves.toEqual({ acknowledged: true, consumed: false });
    expect(process.requests.filter((request) => request.method === 'turn/steer')[0]?.params).toMatchObject({
      threadId: 'thread-steer', expectedTurnId: 'turn-steer', input: { text: 'Focus.' },
    });
    expect(process.requests.filter((request) => request.method === 'turn/interrupt')[0]?.params).toEqual({
      threadId: 'thread-steer', turnId: 'turn-steer',
    });

    process.event('turn/completed', { threadId: 'thread-steer', turnId: 'turn-steer', status: 'completed' });
    await running;
    await expect(adapter.steer({ session: worker, kind: 'input', payload: {} })).rejects.toBeInstanceOf(CodexTurnNotStartedError);
  });

  it('fails closed before a turn starts without writing a steer request', async () => {
    const { adapter, process } = fixture();
    const worker = await adapter.spawnWorker(assignment);

    await expect(adapter.steer({ session: worker, kind: 'input', payload: {} })).rejects.toBeInstanceOf(CodexTurnNotStartedError);
    await expect(adapter.interrupt(worker)).rejects.toBeInstanceOf(CodexTurnNotStartedError);
    expect(process.requests.filter((request) => request.method === 'turn/steer' || request.method === 'turn/interrupt')).toHaveLength(0);
  });

  it('halts steering mutations after a written steer response is lost', async () => {
    const { adapter, process } = fixture(20);
    process.onRequest = (request) => {
      if (request.method === 'initialize') process.reply(request.id, {});
      if (request.method === 'thread/start') process.reply(request.id, { thread: { id: 'thread-lost-steer' } });
    };
    const worker = await adapter.spawnWorker(assignment);
    process.event('turn/started', { threadId: worker.threadId, turnId: 'turn-lost-steer' });

    await expect(adapter.steer({ session: worker, kind: 'input', payload: {} })).rejects.toBeInstanceOf(CodexDeliveryUnknownError);
    await expect(adapter.interrupt(worker)).rejects.toBeInstanceOf(CodexDeliveryUnknownError);
    expect(process.requests.filter((request) => request.method === 'turn/steer')).toHaveLength(1);
    expect(process.requests.filter((request) => request.method === 'turn/interrupt')).toHaveLength(0);
  });
  it('preserves typed provider classification for RPC failures', async () => {
    const auth = fixture();
    auth.process.onRequest = (request) => {
      if (request.method === 'initialize') auth.process.reply(request.id, {});
      if (request.method === 'thread/start') auth.process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32001, message: 'Not logged in; run codex login' } })}\n`);
    };
    await expect(auth.adapter.openOrchestratorSession()).rejects.toBeInstanceOf(CodexAuthenticationError);

    const quota = fixture();
    quota.process.onRequest = (request) => {
      if (request.method === 'initialize') quota.process.reply(request.id, {});
      if (request.method === 'thread/start') quota.process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: 429, message: 'rate limit exceeded' } })}\n`);
    };
    await expect(quota.adapter.openOrchestratorSession()).rejects.toBeInstanceOf(CodexProviderError);
  });
});
