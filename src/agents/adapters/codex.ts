import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import type { Writable, Readable } from 'node:stream';

import { type AdapterCapabilities } from './capabilities.js';
import type { AgentSessionAdapter, WorkerAssignment, WorkerResult, WorkerSession } from '../../runtime/types.js';

export type CodexChildProcess = Pick<ChildProcess, 'kill'> & {
  stdin: Writable;
  stdout: Readable;
  stderr?: Readable | null;
  on(event: 'error' | 'close', listener: (error?: Error | number | null) => void): unknown;
};

export type CodexChildProcessFactory = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => CodexChildProcess;

export type CodexAppServerAdapterOptions = {
  command?: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  childProcessFactory?: CodexChildProcessFactory;
};

export type CodexSession = WorkerSession & { threadId: string };

type PendingRequest = {
  method: string;
  mutating: boolean;
  written: boolean;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type TurnEvent = { method: 'turn/completed' | 'item/agentMessage/delta'; params: Record<string, unknown> };
const MAX_TURN_EVENTS = 10_000;
const MAX_TURN_EVENT_BYTES = 262_144;

export class CodexDeliveryUnknownError extends Error {
  constructor(method: string) {
    super(`Codex delivery is unknown for ${method}`);
    this.name = 'CodexDeliveryUnknownError';
  }
}
export class CodexTurnNotStartedError extends Error {
  constructor(threadId: string, turnId?: string) {
    super(`Codex turn has not started: ${turnId ?? `thread ${threadId}`}`);
    this.name = 'CodexTurnNotStartedError';
  }
}

export class CodexAuthenticationError extends Error {
  readonly code = 'provider_auth';

  constructor(detail?: string) {
    super(detail ? `Codex is not authenticated: ${detail}` : 'Codex is not authenticated');
    this.name = 'CodexAuthenticationError';
  }
}

export class CodexProviderError extends Error {
  constructor(readonly code: 'provider_quota' | 'provider_error', detail: string) {
    super(`Codex provider failed: ${detail}`);
    this.name = 'CodexProviderError';
  }
}

/** Preserves typed provider classification so callers can normalize auth and quota failures. */
function classifyProviderError(error: unknown): Error {
  const detail = providerErrorDetail(error);
  if (/auth(?:entication)?|not logged in|login|credential|unauthorized|api[ _-]?key/i.test(detail)) {
    return new CodexAuthenticationError(detail);
  }
  if (/quota|rate[ _-]?limit|too many requests|usage limit|429/i.test(detail)) {
    return new CodexProviderError('provider_quota', detail);
  }
  return new CodexProviderError('provider_error', detail);
}

/** A deliberately small JSONL client for the local Codex app-server process. */
export class CodexAppServerAdapter implements AgentSessionAdapter {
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
  private readonly childProcessFactory: CodexChildProcessFactory;
  private child?: CodexChildProcess;
  private startPromise?: Promise<void>;
  private closed = false;
  private mutationsHalted = false;
  private nextRequestId = 1;
  private buffer = '';
  private readonly pending = new Map<number, PendingRequest>();
  private readonly sessions: CodexSession[] = [];
  private readonly turnEvents = new Set<(event: TurnEvent) => void>();
  private readonly terminalListeners = new Set<(error: Error) => void>();
  private readonly activeTurns = new Map<string, string>();
  private readonly completedTurns = new Map<string, string>();
  private stderr = '';

  constructor(options: CodexAppServerAdapterOptions = {}) {
    this.command = options.command ?? 'codex';
    this.args = options.args ?? ['app-server'];
    this.cwd = options.cwd;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.childProcessFactory = options.childProcessFactory ?? ((command, args, spawnOptions) => spawn(command, args, spawnOptions) as unknown as CodexChildProcess);
  }

  get sessionCount(): number {
    return this.sessions.length;
  }
  get sessionIds(): readonly string[] {
    return this.sessions.map((session) => session.sessionId);
  }

  async start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInternal();
    return this.startPromise;
  }

  async readAccount(): Promise<unknown> {
    await this.start();
    const result = asRecord(await this.request('account/read', {})) ?? {};
    const account = asRecord(result.account);
    if (!account || account.authenticated === false) {
      throw new CodexAuthenticationError();
    }
    return result;
  }

  async openOrchestratorSession(): Promise<CodexSession> {
    return this.openSession();
  }

  async spawnWorker(_assignment: WorkerAssignment): Promise<CodexSession> {
    return this.openSession();
  }
  async steer(request: { session: WorkerSession; kind: 'input' | 'interrupt'; payload: unknown; turnId?: string }): Promise<{ acknowledged: boolean; consumed?: boolean; reason?: string }> {
    const session = request.session as CodexSession;
    const turnId = this.activeTurn(session, request.turnId);
    // Measured app-server contract: `turn/steer` takes `expectedTurnId` and returns the applied `turnId`.
    const result = await this.request('turn/steer', {
      threadId: session.threadId,
      expectedTurnId: turnId,
      input: request.payload,
    }, true);
    return { acknowledged: true, consumed: steerWasApplied(result, turnId) };
  }

  async interrupt(session: WorkerSession): Promise<{ acknowledged: boolean; consumed?: boolean; reason?: string }> {
    const codexSession = session as CodexSession;
    const turnId = this.activeTurn(codexSession);
    const result = await this.request('turn/interrupt', {
      threadId: codexSession.threadId,
      turnId,
    }, true);
    return { acknowledged: true, consumed: steerWasApplied(result, turnId) };
  }

  async awaitUnitResult(assignment: WorkerAssignment, session: WorkerSession): Promise<WorkerResult> {
    if (typeof assignment.prompt !== 'string' || assignment.prompt.trim().length === 0) {
      throw new Error('Codex worker assignment requires a non-empty prompt');
    }
    await this.start();
    const codexSession = session as CodexSession;
    if (!codexSession.threadId) throw new Error('Codex session has no thread id');

    const events: TurnEvent[] = [];
    let eventBytes = 0;
    let eventOverflow = false;
    let turnId: string | undefined;
    let completed: TurnEvent | undefined;
    let settleCompletion!: (event: TurnEvent) => void;
    let rejectCompletion!: (error: Error) => void;
    const completion = new Promise<TurnEvent>((resolve, reject) => {
      settleCompletion = resolve;
      rejectCompletion = reject;
    });
    void completion.catch(() => undefined);
    const onTerminal = (error: Error) => rejectCompletion(error);
    const onTurn = (event: TurnEvent) => {
      if (eventOverflow) return;
      const bytes = Buffer.byteLength(JSON.stringify(event), 'utf8');
      if (events.length >= MAX_TURN_EVENTS || eventBytes + bytes > MAX_TURN_EVENT_BYTES) {
        eventOverflow = true;
        rejectCompletion(new Error('Codex turn output exceeded the bounded capture limit'));
        return;
      }
      eventBytes += bytes;
      events.push(event);
      if (event.method === 'turn/completed' && turnId !== undefined && matchesTurn(event.params, codexSession.threadId, turnId)) {
        completed = event;
        settleCompletion(event);
      }
    };
    this.turnEvents.add(onTurn);
    this.terminalListeners.add(onTerminal);
    try {
      const started = asRecord(await this.request('turn/start', {
        threadId: codexSession.threadId,
        input: [{ type: 'text', text: assignment.prompt }],
      }, true));
      turnId = stringAt(started, ['turn', 'id']) ?? stringAt(started, ['id']);
      if (!turnId) throw new Error('Codex turn/start returned no turn id');
      if (this.completedTurns.get(codexSession.threadId) !== turnId) this.activeTurns.set(codexSession.threadId, turnId);
      completed = events.find((event) => event.method === 'turn/completed' && matchesTurn(event.params, codexSession.threadId, turnId));
      const event = completed ?? await this.withTimeout(completion, 'turn/completed');
      const status = stringAt(event.params, ['turn', 'status']) ?? stringAt(event.params, ['status']);
      if (status !== 'completed') throw new Error(`Codex turn did not complete successfully: ${status ?? 'missing_status'}`);
      const messages = events
        .filter((item) => isAgentMessageDelta(item, codexSession.threadId, turnId))
        .map((item) => deltaText(item.params))
        .filter((text): text is string => text !== undefined);
      return {
        payload: {
          provider: 'codex',
          threadId: codexSession.threadId,
          turnId,
          status,
          messages,
        },
      };
    } finally {
      this.turnEvents.delete(onTurn);
      this.terminalListeners.delete(onTerminal);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectPending(new Error('Codex app-server closed'));
    this.child?.kill();
  }

  private async startInternal(): Promise<void> {
    if (this.closed) throw new Error('Codex app-server is closed');
    const child = this.childProcessFactory(this.command, this.args, { cwd: this.cwd, stdio: 'pipe' });
    this.child = child;
    child.stdin.on('error', (error) => this.rejectPending(error instanceof Error ? error : new Error('Codex app-server stdin failed')));
    child.stdout.on('data', (chunk: Buffer | string) => this.consumeStdout(String(chunk)));
    child.stderr?.on('data', (chunk: Buffer | string) => this.captureStderr(String(chunk)));
    child.on('error', (error) => this.rejectPending(error instanceof Error ? error : new Error('Codex app-server failed')));
    child.on('close', () => this.rejectPending(new Error(this.stderr ? 'Codex app-server closed; diagnostics available' : 'Codex app-server closed')));
    await this.request('initialize', { clientInfo: { name: 'zigrix', title: 'zigrix native gateway', version: '0' } });
    this.notify('initialized', {});
  }

  private async openSession(): Promise<CodexSession> {
    await this.start();
    if (this.sessions.length >= 2) throw new Error('Codex supports at most two sessions per room');
    const result = asRecord(await this.request('thread/start', {}, true));
    const threadId = stringAt(result, ['thread', 'id']) ?? stringAt(result, ['id']);
    if (!threadId) throw new Error('Codex thread/start returned no thread id');
    const session: CodexSession = { threadId, sessionKey: `codex:${threadId}`, sessionId: threadId, runId: threadId };
    this.sessions.push(session);
    return session;
  }

  private request(method: string, params: Record<string, unknown>, mutating = false): Promise<unknown> {
    if (!this.child || this.closed) return Promise.reject(new Error('Codex app-server is not available'));
    if (mutating && this.mutationsHalted) return Promise.reject(new CodexDeliveryUnknownError(method));
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(mutating && pending.written ? this.markDeliveryUnknown(method) : new Error(`Codex request timed out: ${method}`));
      }, this.timeoutMs);
      const pending: PendingRequest = { method, mutating, written: false, resolve, reject, timer };
      this.pending.set(id, pending);
      try {
        this.child!.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        pending.written = true;
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.child || this.closed) throw new Error('Codex app-server is not available');
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  private consumeStdout(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > 1_048_576) {
      this.failProtocol('Codex app-server response exceeded 1 MiB');
      return;
    }
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let message: Record<string, unknown> | undefined;
      try { message = asRecord(JSON.parse(line)); } catch {
        this.failProtocol('Codex app-server emitted invalid JSON');
        return;
      }
      if (!message) {
        this.failProtocol('Codex app-server emitted a non-object message');
        return;
      }
      const id = typeof message.id === 'number' ? message.id : undefined;
      if (id !== undefined && this.pending.has(id)) {
        const pending = this.pending.get(id)!;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        if (message.error !== undefined) pending.reject(classifyProviderError(message.error));
        else pending.resolve(message.result);
        continue;
      }
      if (message.method === 'turn/started' || message.method === 'turn/completed' || message.method === 'item/agentMessage/delta') {
        const params = asRecord(message.params);
        if (params) {
          const threadId = stringAt(params, ['thread', 'id']) ?? stringAt(params, ['threadId']);
          const turnId = stringAt(params, ['turn', 'id']) ?? stringAt(params, ['turnId']);
          if (message.method === 'turn/started' && threadId && turnId) {
            this.completedTurns.delete(threadId);
            this.activeTurns.set(threadId, turnId);
          }
          if (message.method === 'turn/completed' && threadId && turnId) {
            this.completedTurns.set(threadId, turnId);
            if (this.activeTurns.get(threadId) === turnId) this.activeTurns.delete(threadId);
          }
          if (message.method === 'turn/completed' || message.method === 'item/agentMessage/delta') {
            const method = message.method;
            for (const listener of this.turnEvents) listener({ method, params });
          }
        }
      }
    }
  }

  private captureStderr(chunk: string): void {
    const next = this.stderr + chunk;
    this.stderr = next.length > 4096 ? next.slice(-4096) : next;
  }

  private markDeliveryUnknown(method: string): CodexDeliveryUnknownError {
    this.mutationsHalted = true;
    return new CodexDeliveryUnknownError(method);
  }

  private failProtocol(message: string): void {
    this.rejectPending(new Error(message));
    this.close();
  }

  private rejectPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(pending.mutating && pending.written ? this.markDeliveryUnknown(pending.method) : error);
    }
    for (const listener of this.terminalListeners) listener(error);
  }

  private activeTurn(session: CodexSession, requestedTurnId?: string): string {
    if (!session.threadId) throw new Error('Codex session has no thread id');
    const turnId = requestedTurnId ?? this.activeTurns.get(session.threadId);
    if (!turnId || this.activeTurns.get(session.threadId) !== turnId) {
      throw new CodexTurnNotStartedError(session.threadId, requestedTurnId);
    }
    return turnId;
  }

  private withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Codex request timed out: ${label}`)), this.timeoutMs);
      promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
    });
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringAt(value: Record<string, unknown> | undefined, path: string[]): string | undefined {
  let current: unknown = value;
  for (const key of path) current = asRecord(current)?.[key];
  return typeof current === 'string' ? current : undefined;
}

/** Consumption is proven only by the provider echoing the exact turn the steer was applied to. */
function steerWasApplied(result: unknown, turnId: string): boolean {
  const record = asRecord(result);
  if (!record) return false;
  return stringAt(record, ['turn', 'id']) === turnId || stringAt(record, ['turnId']) === turnId;
}

function providerErrorDetail(error: unknown): string {
  const record = asRecord(error);
  const message = record && typeof record.message === 'string' ? record.message : undefined;
  const code = record && typeof record.code === 'number' ? record.code : undefined;
  if (message && code !== undefined) return `${code} ${message}`;
  return message ?? (code !== undefined ? String(code) : 'unknown provider error');
}

function matchesTurn(params: Record<string, unknown>, threadId: string, turnId: string | undefined): boolean {
  const eventThread = stringAt(params, ['thread', 'id']) ?? stringAt(params, ['threadId']);
  const eventTurn = stringAt(params, ['turn', 'id']) ?? stringAt(params, ['turnId']);
  return eventThread === threadId && (turnId === undefined || eventTurn === turnId);
}

function isAgentMessageDelta(event: TurnEvent, threadId: string, turnId: string | undefined): boolean {
  return event.method === 'item/agentMessage/delta' && matchesTurn(event.params, threadId, turnId);
}

function deltaText(params: Record<string, unknown>): string | undefined {
  return typeof params.delta === 'string' ? params.delta : typeof params.text === 'string' ? params.text : undefined;
}
