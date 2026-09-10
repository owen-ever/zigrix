import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { expect, it, vi } from 'vitest';
import { buildDefaultConfig } from '../src/config/defaults.js';
import { resolvePaths } from '../src/state/paths.js';
import { createLocalControlPlane } from '../src/orchestration/local-control-plane.js';
import {
  DashboardCommandLedger,
  type DashboardCommandRequest,
} from '../src/state/dashboard-commands.js';
import { EventSequencer } from '../src/state/event-sequencer.js';
import { resolveDashboardWorkerEntrypoint } from '../src/dashboard.js';
import {
  CanonicalWorkerClient,
  resolveCanonicalWorkerEntrypoint,
} from '../dashboard/src/lib/canonical-worker-client.js';

function changedFile(directory: string, predicate: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const watcher = fs.watch(directory, () => {
      if (predicate()) {
        clearTimeout(timer);
        watcher.close();
        resolve();
      }
    });
    const timer = setTimeout(() => {
      watcher.close();
      reject(new Error('Expected filesystem transition did not occur'));
    }, 120_000);
  });
}
function stateChange(client: CanonicalWorkerClient, predicate: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = client.subscribe(() => {
      if (predicate()) {
        clearTimeout(timer);
        stop();
        resolve();
      }
    });
    const timer = setTimeout(() => {
      stop();
      reject(new Error('Expected worker state transition did not occur'));
    }, 120_000);
  });
}

it('keeps actual SSE pins renewing during a synchronous fork block, transports real receipts, and recovers child death without replaying inflight work', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-dashboard-worker-'));
  const home = path.join(root, 'home');
  const paths = resolvePaths(buildDefaultConfig(path.join(home, '.zigrix')));
  const control = createLocalControlPlane({ paths });
  const goalId = 'worker-process';
  const taskId = 'TASK-20260907-001';
  control.createGoal(goalId, 'coordinator');
  control.addTask(
    goalId,
    taskId,
    [
      {
        id: 'unit',
        title: 'unit',
        kind: 'implementation',
        owner: 'owner',
        workPackage: 'work',
        dependsOn: [],
        parallel: false,
        status: 'pending',
        dod: 'check',
        requiredTests: ['check'],
      },
    ],
    0,
  );
  control.createDecisionGate(goalId, taskId, 'review', 1);
  const request: DashboardCommandRequest = {
    schemaVersion: 1,
    commandId: randomUUID(),
    goalId,
    taskId,
    expectedRevision: 2,
    kind: 'resolve_gate',
    payload: { gateId: 'review', resolution: 'approved', note: null },
  };
  const fifo = path.join(root, 'release.fifo');
  execFileSync('/usr/bin/mkfifo', [fifo]);
  const marker = path.join(root, 'blocked');
  const preload = path.join(root, 'block.mjs');
  // This is a real synchronous read BEFORE the real worker's message handler.
  // The child cannot service timers or IPC until the parent releases its FIFO.
  // No consumer, response, durable receipt, or EventSequencer operation is mocked.
  fs.writeFileSync(
    preload,
    `import fs from 'node:fs';
process.on('message', message => { if(message.type==='submit' && !fs.existsSync(${JSON.stringify(marker)})) {
 fs.writeFileSync(${JSON.stringify(marker)},String(process.pid));
 if(fs.readFileSync(${JSON.stringify(fifo)},'utf8')!=='release')throw new Error('invalid FIFO release');
}});\n`,
  );
  const client = new CanonicalWorkerClient({
    entrypoint: path.resolve('dist/orchestration/dashboard-worker.js'),
    env: {
      ...process.env,
      HOME: home,
      ZIGRIX_LOCAL_RUNTIME_MANIFEST: '',
      NODE_OPTIONS: '--import=' + preload,
    },
  });
  const key = Symbol.for('zigrix.canonical-worker');
  const scope = globalThis as typeof globalThis & { [key]?: CanonicalWorkerClient };
  scope[key] = client;
  vi.stubEnv('HOME', home);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    await client.ready();
    expect(client.pid).not.toBe(process.pid);
    expect(client.capabilities().resolve_gate.enabled).toBe(true);
    expect(client.capabilities().pause).toMatchObject({
      enabled: false,
      reasonCode: 'runtime_not_configured',
    });
    const { setupAdmin, createSession } = await import('../dashboard/src/lib/auth.js');
    await setupAdmin('process-admin', 'process-password-01');
    const token = await createSession('process-admin');
    const { GET } = await import('../dashboard/src/app/api/stream/route.js');
    const response = await GET(
      new NextRequest('http://localhost/api/stream', {
        headers: { cookie: 'zigrix_session=' + token },
      }),
    );
    expect(response.status).toBe(200);
    reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(
      'event: snapshot_catchup',
    );
    const pinDir = path.join(paths.baseDir, 'event-subscription-pins');
    const pins = () =>
      fs
        .readdirSync(pinDir)
        .map((name) => ({ name, ...JSON.parse(fs.readFileSync(path.join(pinDir, name), 'utf8')) }));
    const initialPin = pins()[0];
    const blocked = changedFile(root, () => fs.existsSync(marker));
    const principalId = 'zigrix-dashboard-administrator:session:v1:1:cHJvY2Vzcy1hZG1pbg';
    let settled = false;
    const pending = client.submit(request, principalId).finally(() => {
      settled = true;
    });
    await blocked;
    expect(Number(fs.readFileSync(marker, 'utf8'))).toBe(client.pid);
    const renewed = changedFile(pinDir, () =>
      pins().some((pin) => pin.name === initialPin.name && pin.expiresAt > initialPin.expiresAt),
    );
    await renewed;
    expect(settled).toBe(false);
    const livePin = pins().find((pin) => pin.name === initialPin.name);
    expect(livePin.cursor).toBe(initialPin.cursor);
    expect(livePin.pendingThroughEventId).toBeNull();
    fs.writeFileSync(fifo, 'release');
    const applied = await pending;
    expect(applied.status).toBe('applied');
    expect(applied.acknowledgement?.effectProof).not.toBeNull();
    const ledger = new DashboardCommandLedger(paths);
    const sequencer = new EventSequencer(paths);
    expect(
      ledger.list(sequencer).find((command) => command.request.commandId === request.commandId),
    ).toEqual(applied);
    expect(await client.submit(request, principalId)).toEqual(applied);
    await expect(
      client.submit({ ...request, commandId: randomUUID() }, principalId),
    ).rejects.toMatchObject({ code: 'revision_conflict' });
    // Subscribe before SIGKILL; the next ready event proves a separate new PID.
    const firstPid = client.pid!;
    const recovered = stateChange(
      client,
      () =>
        client.pid !== null &&
        client.pid !== firstPid &&
        client.capabilities().resolve_gate.enabled,
    );
    process.kill(firstPid, 'SIGKILL');
    await recovered;
    expect(await client.submit(request, principalId)).toEqual(applied);
    fs.unlinkSync(marker);
    const blockedAgain = changedFile(root, () => fs.existsSync(marker));
    const interrupted = client.submit(request, principalId);
    const rejected = expect(interrupted).rejects.toMatchObject({ code: 'runtime_unavailable' });
    await blockedAgain;
    const blockedPid = client.pid!;
    const recoveredAgain = stateChange(
      client,
      () =>
        client.pid !== null &&
        client.pid !== blockedPid &&
        client.capabilities().resolve_gate.enabled,
    );
    process.kill(blockedPid, 'SIGKILL');
    await rejected;
    await recoveredAgain;
    expect(
      ledger.list(sequencer).find((command) => command.request.commandId === request.commandId),
    ).toEqual(applied);
    const evidencePath = path.resolve('artifacts/verification/dashboard-worker-process.json');
    fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
    fs.writeFileSync(
      evidencePath,
      JSON.stringify(
        {
          result: 'passed',
          root,
          parentPid: process.pid,
          firstPid,
          recoveredPid: blockedPid,
          finalPid: client.pid,
          initialPin,
          livePin,
          command: applied,
        },
        null,
        2,
      ) + '\n',
    );
  } finally {
    await reader?.cancel();
    await client.close();
    delete scope[key];
    vi.unstubAllEnvs();
  }
}, 600_000);

it('resolves only compiled explicit or documented development/packaged worker layouts', () => {
  const entry = path.resolve('dist/orchestration/dashboard-worker.js');
  expect(resolveCanonicalWorkerEntrypoint({ ZIGRIX_CANONICAL_WORKER_ENTRYPOINT: entry })).toBe(
    fs.realpathSync(entry),
  );
  expect(resolveDashboardWorkerEntrypoint(path.resolve('dist/index.js'))).toBe(entry);
  expect(() => resolveDashboardWorkerEntrypoint('/missing/package/dist/index.js')).toThrow();
  expect(resolveCanonicalWorkerEntrypoint({}, path.resolve('dashboard'))).toBe(
    fs.realpathSync(entry),
  );
  expect(resolveCanonicalWorkerEntrypoint({}, path.resolve('dist/dashboard'))).toBe(
    fs.realpathSync(entry),
  );
  expect(() =>
    resolveCanonicalWorkerEntrypoint({ ZIGRIX_CANONICAL_WORKER_ENTRYPOINT: 'relative.js' }),
  ).toThrow();
  expect(() =>
    resolveCanonicalWorkerEntrypoint({ ZIGRIX_CANONICAL_WORKER_ENTRYPOINT: '/missing/worker.ts' }),
  ).toThrow();
  expect(() => resolveCanonicalWorkerEntrypoint({}, '/tmp/unrecognized-layout')).toThrow();
});
