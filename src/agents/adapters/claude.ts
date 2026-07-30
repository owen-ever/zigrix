import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

import { CapabilityUnsupportedError, type AdapterCapabilities } from './capabilities.js';
import type { AgentSessionAdapter, WorkerAssignment, WorkerResult, WorkerSession } from '../../runtime/types.js';

export { CapabilityUnsupportedError };

export type ClaudeChildProcess = Pick<ChildProcess, 'kill'> & {
  stdin: Writable;
  stdout: Readable;
  stderr?: Readable | null;
  on(event: 'error' | 'close', listener: (error?: Error | number | null) => void): unknown;
};

export type ClaudeChildProcessFactory = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => ClaudeChildProcess;

export type ClaudeLocalAdapterOptions = {
  command?: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  childProcessFactory?: ClaudeChildProcessFactory;
};

export type ClaudeSession = WorkerSession & { claudeSessionId: string };

export type ClaudeInterruptReceipt = {
  receipt: 'interrupt_receipt_v1';
  sessionId: string;
};

type PendingTurn = {
  method: string;
  written: boolean;
  output: string[];
  outputBytes: number;
  resolve: (value: WorkerResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type PendingControl = {
  method: string;
  written: boolean;
  resolve: (value: ClaudeInterruptReceipt) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};


type SessionState = {
  child: ClaudeChildProcess;
  stdoutBuffer: string;
  stderr: string;
  /** Identity the caller holds; provisional until the provider assigns its own on init. */
  session: ClaudeSession;
  /** Provider-assigned identity from `system/init`; absent until the first turn starts. */
  providerSessionId?: string;
  expectedSessionId?: string;
  pendingTurn?: PendingTurn;
  pendingControls: Map<string, PendingControl>;
  failed: boolean;
};

const MAX_STDOUT_BUFFER_BYTES = 1_048_576;
const MAX_RESULT_BYTES = 262_144;
const MAX_STDERR_BYTES = 4_096;

export class ClaudeDeliveryUnknownError extends Error {
  readonly code = 'delivery_unknown';

  constructor(method: string) {
    super(`Claude delivery is unknown for ${method}`);
    this.name = 'ClaudeDeliveryUnknownError';
  }
}

export class ClaudeAuthenticationError extends Error {
  readonly code = 'provider_auth';

  constructor(detail?: string) {
    super(detail ? `Claude is not authenticated: ${detail}` : 'Claude is not authenticated');
    this.name = 'ClaudeAuthenticationError';
  }
}

export class ClaudeProviderError extends Error {
  readonly code = 'provider_error';

  constructor(detail: string) {
    super(`Claude provider failed: ${detail}`);
    this.name = 'ClaudeProviderError';
  }
}

/** JSONL client that owns one local Claude CLI process for each Claude session. */
export class ClaudeLocalAdapter implements AgentSessionAdapter {
  readonly capabilities: AdapterCapabilities = {
    session: {
      create: true,
      resume: true,
      fork: { supported: false, code: 'capability_unsupported' },
    },
    interrupt: {
      supported: true,
      receipt: 'interrupt_receipt_v1',
      queuedCancellation: { supported: false, code: 'capability_unsupported' },
    },
    redirect: { supported: false, code: 'capability_unsupported' },
    acknowledgements: { providerAck: true, operatorAssumed: false },
    unsupported: ['session_fork', 'redirect', 'queued_cancellation'],
  };

  private readonly command: string;
  private readonly args: string[];
  private readonly cwd?: string;
  private readonly timeoutMs: number;
  private readonly childProcessFactory: ClaudeChildProcessFactory;
  private closed = false;
  private mutationsHalted = false;
  private readonly sessions = new Map<string, SessionState>();
  private readonly states = new Set<SessionState>();

  constructor(options: ClaudeLocalAdapterOptions = {}) {
    this.command = options.command ?? 'claude';
    this.args = options.args ?? ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
    this.cwd = options.cwd;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.childProcessFactory = options.childProcessFactory ?? ((command, args, spawnOptions) => spawn(command, args, spawnOptions) as unknown as ClaudeChildProcess);
  }

  get sessionCount(): number {
    return this.states.size;
  }

  get sessionIds(): readonly string[] {
    return [...this.states].map((state) => state.session.sessionId);
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('Claude local process is closed');
  }

  async openOrchestratorSession(): Promise<ClaudeSession> {
    return this.createSession();
  }

  async spawnWorker(_assignment: WorkerAssignment): Promise<ClaudeSession> {
    return this.createSession();
  }

  async resumeSession(session: WorkerSession): Promise<ClaudeSession> {
    await this.start();
    this.validateSessionIdentity(session);
    const existing = this.sessions.get(session.sessionId);
    if (existing) {
      this.sessions.delete(session.sessionId);
      this.failState(existing, new Error('Claude local process replaced while resuming session'));
    }
    return this.spawnSession(session.sessionId);
  }

  async awaitUnitResult(assignment: WorkerAssignment, session: WorkerSession): Promise<WorkerResult> {
    if (typeof assignment.prompt !== 'string' || assignment.prompt.trim().length === 0) {
      throw new Error('Claude worker assignment requires a non-empty prompt');
    }
    await this.start();
    const state = this.requireState(session);
    if (state.pendingTurn) throw new Error(`Claude session already has an active turn: ${session.sessionId}`);
    return new Promise<WorkerResult>((resolve, reject) => {
      const pending: PendingTurn = {
        method: 'prompt', written: false, output: [], outputBytes: 0, resolve, reject,
        timer: setTimeout(() => this.timeoutTurn(state), this.timeoutMs),
      };
      state.pendingTurn = pending;
      this.writeMutation(state, { type: 'user', message: { role: 'user', content: assignment.prompt } }, pending);
    });
  }

  async interrupt(session: WorkerSession): Promise<ClaudeInterruptReceipt> {
    await this.start();
    if (this.mutationsHalted) throw new ClaudeDeliveryUnknownError('interrupt');
    const state = this.requireState(session);
    const requestId = randomUUID();
    return new Promise<ClaudeInterruptReceipt>((resolve, reject) => {
      const pending: PendingControl = {
        method: 'interrupt', written: false, resolve, reject,
        timer: setTimeout(() => this.timeoutControl(state, requestId), this.timeoutMs),
      };
      state.pendingControls.set(requestId, pending);
      this.writeMutation(state, { type: 'control_request', request_id: requestId, request: { subtype: 'interrupt', session_id: state.providerSessionId ?? state.session.sessionId } }, pending);
    });
  }

  async forkSession(_session: WorkerSession): Promise<never> {
    throw new CapabilityUnsupportedError('session_fork');
  }

  async redirectSession(_session: WorkerSession, _target: string): Promise<never> {
    throw new CapabilityUnsupportedError('redirect');
  }

  async cancelQueued(_session: WorkerSession): Promise<never> {
    throw new CapabilityUnsupportedError('queued_cancellation');
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const state of this.states) {
      this.failState(state, new Error('Claude local process closed'));
      state.child.kill();
    }
  }

  private async createSession(): Promise<ClaudeSession> {
    await this.start();
    return this.spawnSession();
  }

  /**
   * `claude -p` assigns the session id only after it receives the first user message, so the
   * caller-facing identity starts provisional and is aliased to the provider id on `system/init`.
   */
  private spawnSession(expectedSessionId?: string): ClaudeSession {
    const args = expectedSessionId ? [...this.args, '--resume', expectedSessionId] : this.args;
    const child = this.childProcessFactory(this.command, args, { cwd: this.cwd, stdio: 'pipe' });
    const sessionId = expectedSessionId ?? randomUUID();
    const session: ClaudeSession = { sessionId, claudeSessionId: sessionId, sessionKey: `claude:${sessionId}`, runId: sessionId };
    const state: SessionState = {
      child, stdoutBuffer: '', stderr: '', session, pendingControls: new Map(), failed: false,
      ...(expectedSessionId === undefined ? {} : { expectedSessionId }),
    };
    this.states.add(state);
    this.sessions.set(sessionId, state);
    child.stdin.on('error', (error) => this.failState(state, error instanceof Error ? error : new Error('Claude stdin failed')));
    child.stdout.on('data', (chunk: Buffer | string) => this.consumeStdout(state, String(chunk)));
    child.stderr?.on('data', (chunk: Buffer | string) => this.captureStderr(state, String(chunk)));
    child.on('error', (error) => this.failState(state, error instanceof Error ? error : new Error('Claude local process failed')));
    child.on('close', () => this.failState(state, new Error(state.stderr ? 'Claude local process closed; diagnostics available' : 'Claude local process closed')));
    return session;
  }

  private validateSessionIdentity(session: WorkerSession): void {
    if (!session.sessionId || session.sessionKey !== `claude:${session.sessionId}` || session.runId !== session.sessionId) {
      throw new Error('Claude session identity is invalid');
    }
  }

  private requireState(session: WorkerSession): SessionState {
    this.validateSessionIdentity(session);
    const state = this.sessions.get(session.sessionId);
    if (!state || state.failed) throw new Error('Claude session identity is unknown');
    return state;
  }

  private writeMutation(state: SessionState, message: Record<string, unknown>, pending: PendingTurn | PendingControl): void {
    if (this.closed || state.failed) {
      this.discardPending(state, pending);
      this.rejectPending(pending, new Error('Claude local process is not available'));
      return;
    }
    if (this.mutationsHalted) {
      this.discardPending(state, pending);
      this.rejectPending(pending, new ClaudeDeliveryUnknownError(pending.method));
      return;
    }
    pending.written = true;
    try {
      state.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.failState(state, error instanceof Error ? error : new Error(String(error)));
    }
  }

  private consumeStdout(state: SessionState, chunk: string): void {
    state.stdoutBuffer += chunk;
    if (Buffer.byteLength(state.stdoutBuffer, 'utf8') > MAX_STDOUT_BUFFER_BYTES) {
      this.failProtocol(state, new Error('Claude response exceeded the bounded stdout limit'));
      return;
    }
    for (;;) {
      const newline = state.stdoutBuffer.indexOf('\n');
      if (newline < 0) return;
      const line = state.stdoutBuffer.slice(0, newline);
      state.stdoutBuffer = state.stdoutBuffer.slice(newline + 1);
      if (!line.trim()) continue;
      let message: Record<string, unknown> | undefined;
      try { message = asRecord(JSON.parse(line)); } catch {
        this.failProtocol(state, new Error('Claude emitted invalid JSON'));
        return;
      }
      if (!message || typeof message.type !== 'string') {
        this.failProtocol(state, new Error('Claude emitted an invalid protocol message'));
        return;
      }
      this.consumeMessage(state, message, line);
      if (state.failed) return;
    }
  }

  private consumeMessage(state: SessionState, message: Record<string, unknown>, line: string): void {
    if (message.type === 'system' && message.subtype === 'init') {
      const sessionId = stringValue(message.session_id);
      if (!sessionId) {
        this.failState(state, new Error('Claude init has an invalid session identity'));
        return;
      }
      if (state.expectedSessionId && sessionId !== state.expectedSessionId) {
        this.failState(state, new ClaudeProviderError('Claude resumed session identity did not match the requested session'));
        return;
      }
      if (state.providerSessionId && state.providerSessionId !== sessionId) {
        this.failProtocol(state, new Error('Claude re-initialized with a different session identity'));
        return;
      }
      state.providerSessionId = sessionId;
      this.sessions.set(sessionId, state);
      return;
    }
    if (!state.providerSessionId) {
      this.failProtocol(state, new Error('Claude emitted a message before session initialization'));
      return;
    }
    const sessionId = stringValue(message.session_id);
    if (sessionId !== undefined && sessionId !== state.providerSessionId) {
      this.failProtocol(state, new Error('Claude response has an unknown session identity'));
      return;
    }
    if (message.type === 'assistant') {
      if (!sessionId || !state.pendingTurn) {
        this.failProtocol(state, new Error('Claude assistant response has an unknown session identity'));
        return;
      }
      this.appendOutput(state, state.pendingTurn, line, messageText(message));
      return;
    }
    if (message.type === 'result') {
      if (!sessionId || !state.pendingTurn) {
        this.failProtocol(state, new Error('Claude result has an unknown session identity'));
        return;
      }
      const pending = state.pendingTurn;
      state.pendingTurn = undefined;
      clearTimeout(pending.timer);
      if (message.is_error === true || message.subtype !== 'success') {
        pending.reject(providerError(message));
        return;
      }
      if (!this.appendOutput(state, pending, line, typeof message.result === 'string' ? message.result : undefined)) return;
      pending.resolve({ payload: { provider: 'claude', sessionId: state.session.sessionId, providerSessionId: state.providerSessionId, status: 'success', messages: pending.output } });
      return;
    }
    if (message.type === 'control_response') {
      const requestId = stringValue(message.request_id);
      const pending = requestId ? state.pendingControls.get(requestId) : undefined;
      if (!requestId || !pending) {
        this.failProtocol(state, new Error('Claude control response has an unknown request identity'));
        return;
      }
      state.pendingControls.delete(requestId);
      clearTimeout(pending.timer);
      if (asRecord(message.response)?.subtype !== 'success') {
        pending.reject(providerError(message));
        return;
      }
      pending.resolve({ receipt: 'interrupt_receipt_v1', sessionId: state.session.sessionId });
      return;
    }
    if (message.type !== 'stream_event' && message.type !== 'rate_limit_event' && message.type !== 'system') {
      this.failProtocol(state, new Error('Claude emitted an unsupported protocol message'));
    }
  }

  private appendOutput(state: SessionState, pending: PendingTurn, line: string, text: string | undefined): boolean {
    pending.outputBytes += Buffer.byteLength(line, 'utf8');
    if (pending.outputBytes > MAX_RESULT_BYTES) {
      this.failProtocol(state, new Error('Claude result exceeded the bounded capture limit'));
      return false;
    }
    if (text !== undefined) pending.output.push(text);
    return true;
  }

  private captureStderr(state: SessionState, chunk: string): void {
    const value = state.stderr + chunk;
    state.stderr = Buffer.byteLength(value, 'utf8') > MAX_STDERR_BYTES ? value.slice(-MAX_STDERR_BYTES) : value;
  }

  private timeoutTurn(state: SessionState): void {
    if (!state.pendingTurn) return;
    this.failState(state, state.pendingTurn.written ? this.markDeliveryUnknown(state.pendingTurn.method) : new Error('Claude request timed out: prompt'));
  }

  private timeoutControl(state: SessionState, requestId: string): void {
    const pending = state.pendingControls.get(requestId);
    if (!pending) return;
    this.failState(state, pending.written ? this.markDeliveryUnknown(pending.method) : new Error('Claude request timed out: interrupt'));
  }

  private failProtocol(state: SessionState, error: Error): void {
    if (state.pendingTurn?.written || [...state.pendingControls.values()].some((pending) => pending.written)) {
      this.mutationsHalted = true;
    }
    this.failState(state, error, false);
  }

  private failState(state: SessionState, error: Error, deliveryUnknown = true): void {
    if (state.failed) return;
    state.failed = true;
    if (state.pendingTurn) {
      const pending = state.pendingTurn;
      state.pendingTurn = undefined;
      this.rejectPending(pending, pending.written && deliveryUnknown ? this.markDeliveryUnknown(pending.method) : error);
    }
    for (const pending of state.pendingControls.values()) {
      this.rejectPending(pending, pending.written && deliveryUnknown ? this.markDeliveryUnknown(pending.method) : error);
    }
    state.pendingControls.clear();
    state.child.kill();
  }

  private rejectPending(pending: PendingTurn | PendingControl, error: Error): void {
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  private discardPending(state: SessionState, pending: PendingTurn | PendingControl): void {
    if (state.pendingTurn === pending) {
      state.pendingTurn = undefined;
      return;
    }
    for (const [requestId, control] of state.pendingControls) {
      if (control === pending) {
        state.pendingControls.delete(requestId);
        return;
      }
    }
  }
  private markDeliveryUnknown(method: string): ClaudeDeliveryUnknownError {
    this.mutationsHalted = true;
    return new ClaudeDeliveryUnknownError(method);
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function messageText(message: Record<string, unknown>): string | undefined {
  const content = asRecord(message.message)?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => stringValue(asRecord(part)?.text)).filter((text): text is string => text !== undefined).join('');
  return undefined;
}

function providerError(message: Record<string, unknown>): Error {
  const detail = typeof message.result === 'string' ? message.result : typeof message.error === 'string' ? message.error : 'unknown provider error';
  return /auth(?:entication)?|login|credential|api[ _-]?key/i.test(detail) ? new ClaudeAuthenticationError(detail) : new ClaudeProviderError(detail);
}
