import { fork, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DASHBOARD_COMMAND_KINDS, validateDashboardCommandRecord, type DashboardCommandRecord, type DashboardCommandRequest } from '../../../src/state/dashboard-commands.js';
import type { DashboardWorkerCapabilities, DashboardWorkerMessage, DashboardWorkerRequest } from '../../../src/orchestration/dashboard-worker.js';

/** Published CLI supplies this path. Direct development uses <repo>/dist;
 * direct packaged standalone uses <pkg>/dist/dashboard as its working directory.
 * Never guess a transpiler, .next chunk name, or an arbitrary ancestor layout. */
export function resolveCanonicalWorkerEntrypoint(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  const supplied = env.ZIGRIX_CANONICAL_WORKER_ENTRYPOINT;
  if (supplied !== undefined && (!path.isAbsolute(supplied) || !supplied.endsWith('.js'))) {
    throw new Error('ZIGRIX_CANONICAL_WORKER_ENTRYPOINT must be an absolute compiled .js path');
  }
  const candidates = supplied !== undefined ? [supplied]
    : path.basename(cwd) === 'dashboard' && path.basename(path.dirname(cwd)) === 'dist'
      ? [path.resolve(cwd, '../orchestration/dashboard-worker.js')]
      : [path.resolve(cwd, 'dist/orchestration/dashboard-worker.js'), path.resolve(cwd, '../dist/orchestration/dashboard-worker.js')];
  const entry = candidates.find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
  if (!entry) throw new Error('Compiled Dashboard worker is missing; run the core build or use the zigrix dashboard launcher');
  return fs.realpathSync(entry);
}

function unavailable(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'runtime_unavailable' });
}

export class CanonicalWorkerClient {
  private child: ChildProcess | null = null;
  private starting: Promise<void> | null = null;
  private retiring: Promise<void> | null = null;
  private resolveStarting: (() => void) | null = null;
  private rejectStarting: ((error: Error) => void) | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly pending = new Map<string, { resolve(record: DashboardCommandRecord): void; reject(error: Error): void }>();
  private available: DashboardWorkerCapabilities | null = null;
  private readonly listeners = new Set<() => void>();
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;
  private closed = false;
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private changed(): void { for (const listener of this.listeners) listener(); }
  private readonly parentExit = () => { this.child?.kill('SIGTERM'); };
  constructor(private readonly options: { entrypoint?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}) {
    process.once('exit', this.parentExit);
  }

  get pid(): number | null { return this.child?.pid ?? null; }
  capabilities(): DashboardWorkerCapabilities {
    return this.available ?? Object.fromEntries(DASHBOARD_COMMAND_KINDS.map(kind => [kind,
      { enabled: false, reasonCode: 'runtime_unavailable', reason: 'Canonical worker is unavailable' }])) as DashboardWorkerCapabilities;
  }
  ready(): Promise<void> {
    if (this.closed) return Promise.reject(unavailable('Canonical worker client is closed'));
    if (this.retiring) return this.retiring.then(() => this.ready());
    if (this.starting) return this.starting;
    clearTimeout(this.restartTimer);
    this.starting = new Promise((resolve, reject) => { this.resolveStarting = resolve; this.rejectStarting = reject; });
    const started = this.starting;
    try {
      const env = this.options.env ?? process.env;
      const entry = this.options.entrypoint ?? resolveCanonicalWorkerEntrypoint(env);
      const child = fork(entry, [], { env: { ...env }, execArgv: [], serialization: 'json', stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
      this.child = child;
      this.startupTimer = setTimeout(() => this.fail(child, unavailable('Canonical worker startup timed out')), this.options.timeoutMs ?? 600_000);
      child.on('message', (value: unknown) => this.message(child, value));
      child.once('error', error => this.fail(child, error));
      child.once('exit', (code, signal) => this.fail(child, unavailable(`Canonical worker exited: ${signal ?? code}`)));
      child.once('disconnect', () => this.fail(child, unavailable('Canonical worker IPC disconnected')));
    } catch (error) { this.fail(null, error instanceof Error ? error : unavailable(String(error))); }
    return started;
  }
  async submit(request: DashboardCommandRequest, principalId: string): Promise<DashboardCommandRecord> {
    await this.ready();
    const child = this.child;
    if (!child?.connected) throw unavailable('Canonical worker IPC disconnected');
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const message: DashboardWorkerRequest = { version: 1, type: 'submit', id, request, principalId };
      child.send(message, error => { if (error) this.fail(child, error); });
    });
  }
  async close(): Promise<void> {
    this.closed = true; clearTimeout(this.restartTimer); process.off('exit', this.parentExit);
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(unavailable('Canonical worker shutdown timed out')); }, 30_000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      child.kill('SIGTERM');
    });
  }
  private message(child: ChildProcess, value: unknown): void {
    if (this.child !== child) return;
    try {
      if (!value || typeof value !== 'object' || (value as { version?: unknown }).version !== 1) throw new Error('Invalid canonical worker protocol version');
      const message = value as DashboardWorkerMessage;
      if (message.type === 'ready' || message.type === 'capabilities') {
        if (message.pid !== child.pid || !message.capabilities || DASHBOARD_COMMAND_KINDS.some(kind => {
          const item = message.capabilities[kind];
          return !item || typeof item.enabled !== 'boolean' || item.reason !== null && typeof item.reason !== 'string';
        })) throw new Error('Invalid canonical worker capabilities');
        this.available = message.capabilities;
        if (message.type === 'ready') { this.failures = 0; clearTimeout(this.startupTimer); this.resolveStarting?.(); this.resolveStarting = null; this.rejectStarting = null; }
        this.changed();
      } else if (message.type === 'fatal') {
        throw Object.assign(new Error(message.error.message), { code: message.error.code });
      } else if (message.type === 'result' || message.type === 'error') {
        const pending = this.pending.get(message.id);
        if (!pending) throw new Error('Canonical worker replied to an unknown request');
        const record = message.type === 'result' ? validateDashboardCommandRecord(message.command) : null;
        this.pending.delete(message.id);
        if (message.type === 'result') pending.resolve(record!);
        else pending.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
      } else throw new Error('Unknown canonical worker message');
    } catch (error) { this.fail(child, error instanceof Error ? error : unavailable(String(error))); }
  }
  private fail(child: ChildProcess | null, error: Error): void {
    if (child !== this.child) return;
    clearTimeout(this.startupTimer);
    this.rejectStarting?.(error); this.resolveStarting = null; this.rejectStarting = null;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear(); this.available = null; this.starting = null; this.child = null;
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      this.retiring = new Promise(resolve => child.once('exit', () => { this.retiring = null; resolve(); }));
      // A broken IPC owner must actually die before a replacement can reclaim
      // PID-bound locks. Never overlap a new worker with a disconnected old one.
      if (!this.closed) child.kill('SIGKILL');
    }
    this.changed();
    if (!this.closed) {
      console.error('Canonical worker unavailable', error);
      this.restartTimer = setTimeout(() => { void this.ready().catch(error => console.error('Canonical worker restart failed', error)); }, Math.min(30_000, 1_000 * 2 ** this.failures++));
      this.restartTimer.unref();
    }
  }
}

const workerKey = Symbol.for('zigrix.canonical-worker');
export function getCanonicalWorker(): CanonicalWorkerClient {
  const scope = globalThis as typeof globalThis & { [workerKey]?: CanonicalWorkerClient };
  if (!scope[workerKey]) {
    const worker = new CanonicalWorkerClient();
    scope[workerKey] = worker;
    void worker.ready().catch(error => console.error('Canonical worker startup failed', error));
  }
  return scope[workerKey];
}
