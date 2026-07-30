import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import {
  CapabilityUnsupportedError,
  ClaudeAuthenticationError,
  ClaudeDeliveryUnknownError,
  ClaudeLocalAdapter,
  ClaudeProviderError,
  type ClaudeChildProcess,
} from '../src/agents/adapters/claude.js';
import type { WorkerAssignment } from '../src/runtime/types.js';

type Request = Record<string, unknown> & { type: string; request_id?: string };

/**
 * Mirrors the measured `claude -p --input-format stream-json --output-format stream-json`
 * contract: the CLI assigns `session_id` and emits `system/init` only after the first
 * client message arrives on stdin.
 */
class FakeClaudeProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly requests: Request[] = [];
  readonly stdin: Writable;
  onRequest: (request: Request) => void = () => {};
  killed = false;
  private input = '';
  private initialized = false;

  constructor(readonly assignedSessionId: string) {
    super();
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        this.input += String(chunk);
        for (;;) {
          const newline = this.input.indexOf('\n');
          if (newline < 0) break;
          const request = JSON.parse(this.input.slice(0, newline)) as Request;
          this.input = this.input.slice(newline + 1);
          this.requests.push(request);
          this.onRequest(request);
        }
        callback();
      },
    });
  }

  init(sessionId = this.assignedSessionId): void {
    if (this.initialized) return;
    this.initialized = true;
    this.reply({ type: 'system', subtype: 'init', cwd: '/project', session_id: sessionId });
  }

  reply(message: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  kill(): boolean {
    this.killed = true;
    this.emit('close', 0);
    return true;
  }
}

const assignment: WorkerAssignment = {
  taskId: 'task-1', unitId: 'unit-1', assignmentEpoch: 1, agentId: 'worker-1', label: 'Worker',
  projectDir: '/project', promptDigest: 'digest', prompt: 'Implement the unit.',
};

function fixture(timeoutMs = 100, ids = ['provider-1', 'provider-2']) {
  const processes: FakeClaudeProcess[] = [];
  const args: string[][] = [];
  const adapter = new ClaudeLocalAdapter({
    timeoutMs,
    cwd: '/project',
    childProcessFactory: (_command, childArgs) => {
      args.push(childArgs);
      const child = new FakeClaudeProcess(ids[processes.length] ?? `provider-${processes.length + 1}`);
      processes.push(child);
      return child as unknown as ClaudeChildProcess;
    },
  });
  return { adapter, processes, args };
}

/** Emits the real ordering: init on the first client write, then assistant/result. */
function successfulReplies(child: FakeClaudeProcess, sessionId = child.assignedSessionId): void {
  child.onRequest = (request) => {
    child.init(sessionId);
    if (request.type === 'user') {
      child.reply({ type: 'assistant', session_id: sessionId, message: { content: 'Finished.' } });
      child.reply({ type: 'result', session_id: sessionId, subtype: 'success', is_error: false, result: 'Done.' });
    }
    if (request.type === 'control_request') {
      child.reply({ type: 'control_response', request_id: request.request_id, response: { subtype: 'success' } });
    }
  };
}

describe('ClaudeLocalAdapter', () => {
  it('gives each session its own child and binds the provider-assigned identity on the first turn', async () => {
    const { adapter, processes, args } = fixture();
    const first = await adapter.openOrchestratorSession();
    const second = await adapter.spawnWorker(assignment);
    successfulReplies(processes[0]!);
    successfulReplies(processes[1]!);

    expect(processes).toHaveLength(2);
    expect(first.sessionId).not.toBe(second.sessionId);
    expect(second).toMatchObject({ sessionKey: `claude:${second.sessionId}`, runId: second.sessionId });
    expect(args[0]).toEqual(expect.arrayContaining(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json']));
    expect(args[0]).not.toContain('--resume');

    await expect(adapter.awaitUnitResult(assignment, second)).resolves.toEqual({
      payload: {
        provider: 'claude',
        sessionId: second.sessionId,
        providerSessionId: 'provider-2',
        status: 'success',
        messages: ['Finished.', 'Done.'],
      },
    });
    expect(processes[1]?.requests[0]).toMatchObject({ type: 'user', message: { role: 'user', content: assignment.prompt } });
    expect(adapter.sessionCount).toBe(2);
  });

  it('rejects missing prompts before writing a mutation', async () => {
    const { adapter, processes } = fixture();
    const session = await adapter.spawnWorker(assignment);
    await expect(adapter.awaitUnitResult({ ...assignment, prompt: '  ' }, session)).rejects.toThrow('requires a non-empty prompt');
    expect(processes[0]?.requests).toHaveLength(0);
  });

  it('fails only the child that emits a foreign session identity', async () => {
    const { adapter, processes } = fixture();
    const first = await adapter.spawnWorker(assignment);
    const second = await adapter.spawnWorker(assignment);
    processes[0]!.onRequest = () => {
      processes[0]!.init();
      processes[0]!.reply({ type: 'result', session_id: 'someone-else', subtype: 'success', is_error: false, result: 'wrong child' });
    };
    await expect(adapter.awaitUnitResult(assignment, first)).rejects.toThrow('unknown session identity');
    await expect(adapter.awaitUnitResult(assignment, second)).rejects.toBeInstanceOf(ClaudeDeliveryUnknownError);
  });

  it('classifies result errors and bounds captured output', async () => {
    const auth = fixture();
    const authSession = await auth.adapter.spawnWorker(assignment);
    auth.processes[0]!.onRequest = () => {
      auth.processes[0]!.init();
      auth.processes[0]!.reply({ type: 'result', session_id: 'provider-1', subtype: 'error', is_error: true, result: 'Authentication required' });
    };
    await expect(auth.adapter.awaitUnitResult(assignment, authSession)).rejects.toBeInstanceOf(ClaudeAuthenticationError);

    const provider = fixture();
    const providerSession = await provider.adapter.spawnWorker(assignment);
    provider.processes[0]!.onRequest = () => {
      provider.processes[0]!.init();
      provider.processes[0]!.reply({ type: 'result', session_id: 'provider-1', subtype: 'error', is_error: true, result: 'Rate limited' });
    };
    await expect(provider.adapter.awaitUnitResult(assignment, providerSession)).rejects.toBeInstanceOf(ClaudeProviderError);

    const large = fixture();
    const largeSession = await large.adapter.spawnWorker(assignment);
    large.processes[0]!.onRequest = () => {
      large.processes[0]!.init();
      large.processes[0]!.reply({ type: 'assistant', session_id: 'provider-1', message: { content: 'x'.repeat(262_144) } });
    };
    await expect(large.adapter.awaitUnitResult(assignment, largeSession)).rejects.toThrow('bounded capture limit');
  });

  it('returns the interrupt receipt and rejects unsupported operations', async () => {
    const { adapter, processes } = fixture();
    const session = await adapter.spawnWorker(assignment);
    successfulReplies(processes[0]!);
    await expect(adapter.interrupt(session)).resolves.toEqual({ receipt: 'interrupt_receipt_v1', sessionId: session.sessionId });
    await expect(adapter.cancelQueued(session)).rejects.toBeInstanceOf(CapabilityUnsupportedError);
    await expect(adapter.forkSession(session)).rejects.toMatchObject({ code: 'capability_unsupported' });
    await expect(adapter.redirectSession(session, 'other')).rejects.toMatchObject({ code: 'capability_unsupported' });
  });

  it('poisons all later mutations after a written mutation loses its response', async () => {
    const { adapter, processes } = fixture(20);
    const session = await adapter.spawnWorker(assignment);
    processes[0]!.onRequest = () => queueMicrotask(() => processes[0]!.emit('close', 1));
    await expect(adapter.awaitUnitResult(assignment, session)).rejects.toBeInstanceOf(ClaudeDeliveryUnknownError);
    expect(processes[0]!.requests.filter((request) => request.type === 'user')).toHaveLength(1);
    await expect(adapter.interrupt(session)).rejects.toBeInstanceOf(ClaudeDeliveryUnknownError);
    expect(processes[0]!.requests.filter((request) => request.type === 'control_request')).toHaveLength(0);
  });

  it('times out a written turn whose provider never responds and does not retry it', async () => {
    const { adapter, processes } = fixture(10);
    const session = await adapter.spawnWorker(assignment);
    processes[0]!.onRequest = () => {};

    await expect(adapter.awaitUnitResult(assignment, session)).rejects.toBeInstanceOf(ClaudeDeliveryUnknownError);
    expect(processes[0]!.requests.filter((request) => request.type === 'user')).toHaveLength(1);
    expect(processes[0]!.killed).toBe(true);
  });

  it('kills a resumed session whose provider identity does not match and keeps its written turn uncertain', async () => {
    const { adapter, processes, args } = fixture(100, ['provider-1', 'different-provider']);
    const session = await adapter.spawnWorker(assignment);
    const resumed = await adapter.resumeSession(session);
    expect(args[1]).toEqual(expect.arrayContaining(['--resume', session.sessionId]));
    expect(resumed.sessionId).toBe(session.sessionId);

    processes[1]!.onRequest = () => processes[1]!.init('different-provider');
    await expect(adapter.awaitUnitResult(assignment, resumed)).rejects.toBeInstanceOf(ClaudeDeliveryUnknownError);
    expect(processes[1]!.killed).toBe(true);
  });
});
