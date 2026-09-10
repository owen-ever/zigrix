import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config/load.js';
import { resolvePaths } from '../state/paths.js';
import { validateDashboardCommandRequest, type DashboardCommandRequest, type DashboardCommandRecord, DASHBOARD_COMMAND_KINDS } from '../state/dashboard-commands.js';
import { createLocalControlPlane } from './local-control-plane.js';
import type { DashboardCommandCapability } from './dashboard-control.js';

export type DashboardWorkerCapabilities = Record<(typeof DASHBOARD_COMMAND_KINDS)[number], DashboardCommandCapability>;
export type DashboardWorkerRequest = { version: 1; type: 'submit'; id: string; request: DashboardCommandRequest; principalId: string };
export type DashboardWorkerMessage =
  | { version: 1; type: 'ready' | 'capabilities'; pid: number; capabilities: DashboardWorkerCapabilities }
  | { version: 1; type: 'result'; id: string; command: DashboardCommandRecord }
  | { version: 1; type: 'error'; id: string; error: { code: string; message: string } }
  | { version: 1; type: 'fatal'; error: { code: string; message: string } };

function errorRecord(error: unknown): { code: string; message: string } {
  return { code: error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code : 'runtime_unavailable', message: error instanceof Error ? error.message : String(error) };
}

/** Only this fork owns canonical mutations and the local runtime. HTTP owns no runner. */
export async function runDashboardWorker(): Promise<void> {
  if (!process.send || !process.connected) throw new Error('Dashboard worker requires its parent IPC channel');
  const parentPid = process.ppid;
  const lifecycle = new AbortController();
  const send = (message: DashboardWorkerMessage) => {
    if (!process.connected || process.ppid !== parentPid) return;
    process.send!(message, error => { if (error) { console.error('Dashboard worker IPC failed', error); lifecycle.abort(); } });
  };
  const config = loadConfig().config;
  const manifest = process.env.ZIGRIX_LOCAL_RUNTIME_MANIFEST;
  const control = createLocalControlPlane({ paths: resolvePaths(config), agentConfiguration: config.agents,
    runtimeManifest: manifest ? JSON.parse(fs.readFileSync(manifest, 'utf8')) : undefined });
  let runtimeFailure: unknown = null;
  const capabilities = (): DashboardWorkerCapabilities => Object.fromEntries(Object.entries(control.capabilities()).map(([kind, capability]) => [kind,
    runtimeFailure === null || control.coreCommands.kinds.includes(kind as 'reassign_owner' | 'resolve_gate') ? capability
      : { enabled: false, reasonCode: 'runtime_unavailable', reason: errorRecord(runtimeFailure).message }])) as DashboardWorkerCapabilities;
  const commands: Array<() => Promise<void>> = [];
  const cycles: Array<() => Promise<void>> = [];
  let draining = false;
  const drain = async () => {
    if (draining) return;
    draining = true;
    try {
      for (;;) {
        const job = commands.shift() ?? cycles.shift();
        if (!job) return;
        await job();
        // Yield to pending IPC, not a timing delay. Administrator submissions
        // received during a full async cycle run before its next scheduled tick.
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    } finally { draining = false; }
  };
  const enqueue = <T>(queue: Array<() => Promise<void>>, action: () => T | Promise<T>): Promise<T> => new Promise((resolve, reject) => {
    queue.push(async () => { try { resolve(await action()); } catch (error) { reject(error); } });
    void drain();
  });
  // Full startup/tick cycles and commands never overlap their durable leases.
  // The service still owns startup recovery, contention policy, and cadence.
  let ready = false;
  const publishCapabilities = () => {
    send({ version: 1, type: ready ? 'capabilities' : 'ready', pid: process.pid, capabilities: capabilities() });
    ready = true;
  };
  const supervision = control.activeRuntime?.service.runSupervisor(lifecycle.signal, async cycle => {
    await enqueue(cycles, cycle);
    // Do not enable controls against a pre-recovery Goal revision. The ready
    // snapshot is captured only after the complete startup cycle commits.
    if (!ready) publishCapabilities();
  }).catch(error => {
    runtimeFailure = error; console.error('Zigrix runtime supervision failed', error);
    publishCapabilities();
  }) ?? Promise.resolve();
  process.on('message', (value: unknown) => {
    try {
      if (!value || typeof value !== 'object') throw new Error('Invalid Dashboard worker request');
      const input = value as DashboardWorkerRequest;
      if (input.version !== 1 || input.type !== 'submit' || typeof input.id !== 'string' || input.id.length === 0
        || typeof input.principalId !== 'string' || !input.principalId.startsWith('zigrix-dashboard-administrator:session:v1:')) throw new Error('Invalid Dashboard worker request');
      const request = validateDashboardCommandRequest(input.request);
      void enqueue(commands, () => {
        if (lifecycle.signal.aborted || !process.connected || process.ppid !== parentPid) throw new Error('Dashboard worker parent disconnected');
        if (runtimeFailure !== null && !control.coreCommands.kinds.includes(request.kind as 'reassign_owner' | 'resolve_gate')) {
          throw Object.assign(new Error(errorRecord(runtimeFailure).message), { code: 'runtime_unavailable' });
        }
        return control.submitDashboard(request, input.principalId);
      }).then(command => send({ version: 1, type: 'result', id: input.id, command }),
        error => send({ version: 1, type: 'error', id: input.id, error: errorRecord(error) }));
    } catch (error) { send({ version: 1, type: 'fatal', error: errorRecord(error) }); shutdown(1); }
  });
  let shuttingDown = false;
  const shutdown = (code: number) => {
    if (shuttingDown) return;
    shuttingDown = true; lifecycle.abort();
    const grace = setTimeout(() => process.exit(1), 30_000);
    void supervision.finally(() => { clearTimeout(grace); process.exit(code); });
  };
  // Owner death preserves the broker's existing exact reaping/No-Resume policy.
  process.once('disconnect', () => shutdown(0));
  process.once('SIGTERM', () => shutdown(0));
  process.once('SIGINT', () => shutdown(0));
  if (control.activeRuntime === null) publishCapabilities();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runDashboardWorker().catch(error => {
    console.error('Dashboard worker failed', error);
    if (process.send && process.connected) process.send({ version: 1, type: 'fatal', error: errorRecord(error) } satisfies DashboardWorkerMessage,
      () => process.exit(1));
    else process.exitCode = 1;
  });
}
