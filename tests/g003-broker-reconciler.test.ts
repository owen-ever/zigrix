import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { validateOneShotBrokerAuthority, type OneShotProcessRequest } from '../src/runner/run.js';

const roots: string[] = [];
function root(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-recovery-'));
  roots.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of roots.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function request(cwd: string, argv: readonly string[]) {
  const executable = argv[0];
  if (!executable) throw new Error('executable required');
  const executableFd = fs.openSync(executable, 'r');
  const cwdFd = fs.openSync(cwd, 'r');
  const exe = fs.fstatSync(executableFd, { bigint: true });
  const directory = fs.fstatSync(cwdFd, { bigint: true });
  const value: OneShotProcessRequest = {
    argv,
    cwd,
    allowedCwds: [cwd],
    env: {},
    envAllowlist: [],
    timeoutMs: 10000,
    killGraceMs: 1000,
    launchAuthority: {
      executableFd,
      cwdFd,
      identity: {
        executable: {
          dev: String(exe.dev),
          ino: String(exe.ino),
          sha256: createHash('sha256').update(fs.readFileSync(executableFd)).digest('hex'),
        },
        cwd: { dev: String(directory.dev), ino: String(directory.ino) },
      },
    },
    onBrokerReady: () => {},
  };
  return {
    value,
    close() {
      fs.closeSync(executableFd);
      fs.closeSync(cwdFd);
    },
  };
}

async function factory() {
  // Given an exported production seam, not an injected process or proof.
  expect(fs.existsSync(new URL('../src/runtime/broker-reconciler.ts', import.meta.url))).toBe(true);
  return (await import('../src/runtime/broker-reconciler.js')).createBrokerBackedOneShotRuntime;
}

describe('broker-backed restart containment', () => {
  it('recovers authenticated terminal proof with a fresh factory', async () => {
    const create = await factory();
    const cwd = root();
    const durableRoot = path.join(root(), 'authority');
    const launch = request(cwd, ['/bin/echo', 'broker-output']);
    let authority: ReturnType<typeof validateOneShotBrokerAuthority> | undefined;
    try {
      const result = await create({ durableRoot }).runner({
        ...launch.value,
        onBrokerReady(value: ReturnType<typeof validateOneShotBrokerAuthority>) {
          authority = value;
        },
      });
      expect(result).toMatchObject({
        status: 'success',
        stdout: 'broker-output\n',
        treeReaped: true,
        targetStarted: true,
      });
      if (!authority) throw new Error('missing broker authority');
      // When all runner memory is discarded, the durable broker proof remains.
      const restarted = create({ durableRoot });
      expect(Reflect.ownKeys(restarted.restartReconciler).sort()).toEqual(['inspect', 'reap']);
      const inspected = restarted.restartReconciler.inspect(authority);
      const reaped = restarted.restartReconciler.reap(authority);
      expect(inspected.status).toBe('matching');
      expect(reaped).toMatchObject({
        status: 'reaped',
        brokerAuthority: authority,
        reapEvidence: {
          processIdentity: authority.processIdentity,
          containmentId: authority.containmentId,
          observedAt: reaped.observedAt,
        },
      });
      expect(Date.parse(reaped.observedAt)).toBeGreaterThanOrEqual(
        Date.parse(inspected.observedAt),
      );
      expect(restarted.inspectReceipt(authority)).toMatchObject({
        phase: 'reaped',
        targetStarted: true,
        noStartReason: null,
      });
    } finally {
      launch.close();
    }
  });

  it('reaps a ready broker without crossing target-started', async () => {
    const create = await factory();
    const cwd = root();
    const runtime = create({ durableRoot: path.join(root(), 'authority') });
    const launch = request(cwd, ['/bin/echo', 'must-not-start']);
    const ready = Promise.withResolvers<ReturnType<typeof validateOneShotBrokerAuthority>>();
    const release = Promise.withResolvers<void>();
    const run = runtime.runner({
      ...launch.value,
      onBrokerReady(authority: ReturnType<typeof validateOneShotBrokerAuthority>) {
        ready.resolve(authority);
        return release.promise;
      },
    });
    try {
      const authority = await ready.promise;
      // When the restart controller cancels at the durable ready boundary.
      expect(runtime.restartReconciler.inspect(authority).status).toBe('matching');
      expect(runtime.restartReconciler.reap(authority).status).toBe('reaped');
      release.resolve();
      expect(await run).toMatchObject({
        targetStarted: false,
        treeReaped: true,
        stdout: '',
        noStartEvidence: { reason: 'cancelled_before_launch' },
      });
      expect(runtime.inspectReceipt(authority)).toMatchObject({
        phase: 'reaped',
        targetStarted: false,
        noStartReason: 'cancelled_before_launch',
      });
    } finally {
      release.resolve();
      await run;
      launch.close();
    }
  });

  it('proves live target ownership with a fresh broker challenge, never a stale started receipt', async () => {
    const create = await factory();
    const durableRoot = path.join(root(), 'authority');
    const runtime = create({ durableRoot });
    const launch = request(root(), ['/usr/bin/tail', '-f', '/dev/null']);
    const events = new EventEmitter();
    const started = once(events, 'started', { signal: AbortSignal.timeout(10000) });
    const stop = new AbortController();
    let authority: ReturnType<typeof validateOneShotBrokerAuthority> | undefined;
    const run = runtime.runner({
      ...launch.value,
      signal: stop.signal,
      onBrokerReady(value: ReturnType<typeof validateOneShotBrokerAuthority>) {
        authority = value;
      },
      onSpawn() {
        events.emit('started');
      },
    });
    try {
      await started;
      if (!authority) throw new Error('missing broker authority');
      const receiptPath = path.join(durableRoot, authority.containmentId + '.receipt');
      const startedReceipt = fs.readFileSync(receiptPath);
      expect(runtime.verifyProcessLive(authority)).toBe(true);
      expect(create({ durableRoot }).verifyProcessLive(authority)).toBe(true);
      expect(
        runtime.verifyProcessLive({
          ...authority,
          processIdentity: { ...authority.processIdentity, startToken: 'foreign' },
        }),
      ).toBe(false);
      fs.unlinkSync(receiptPath);
      expect(runtime.verifyProcessLive(authority)).toBe(false);
      fs.writeFileSync(receiptPath, startedReceipt, { mode: 0o600 });
      stop.abort();
      expect(await run).toMatchObject({ treeReaped: true, targetStarted: true });
      expect(runtime.verifyProcessLive(authority)).toBe(false);
      fs.writeFileSync(receiptPath, startedReceipt, { mode: 0o600 });
      expect(runtime.inspectReceipt(authority)?.phase).toBe('started');
      expect(runtime.verifyProcessLive(authority)).toBe(false);
    } finally {
      stop.abort();
      await run;
      launch.close();
    }
  });

  it('rejects forged identity, missing receipt and altered receipt without authorizing a signal', async () => {
    const create = await factory();
    const cwd = root();
    const durableRoot = path.join(root(), 'authority');
    const runtime = create({ durableRoot });
    const launch = request(cwd, ['/bin/echo', 'proof']);
    let authority: ReturnType<typeof validateOneShotBrokerAuthority> | undefined;
    try {
      await runtime.runner({
        ...launch.value,
        onBrokerReady(value: ReturnType<typeof validateOneShotBrokerAuthority>) {
          authority = value;
        },
      });
      if (!authority) throw new Error('missing authority');
      const forged = {
        ...authority,
        processIdentity: { ...authority.processIdentity, startToken: 'reused-pid' },
      };
      expect(runtime.restartReconciler.inspect(forged).status).toBe('mismatch');
      expect(runtime.restartReconciler.reap(forged)).toMatchObject({
        status: 'unknown',
        reapEvidence: null,
      });
      const receiptPath = path.join(durableRoot, authority.containmentId + '.receipt');
      fs.writeFileSync(receiptPath, '{}', { mode: 0o600 });
      expect(runtime.restartReconciler.inspect(authority).status).toBe('unknown');
      expect(runtime.restartReconciler.reap(authority)).toMatchObject({
        status: 'unknown',
        reapEvidence: null,
      });
      fs.unlinkSync(receiptPath);
      expect(runtime.restartReconciler.reap(authority)).toMatchObject({
        status: 'unknown',
        reapEvidence: null,
      });
    } finally {
      launch.close();
    }
  });

  it.each(['ready', 'started'])(
    'reaps an actual %s broker after the runner owner exits',
    async (phase) => {
      const create = await factory();
      const cwd = root();
      const durableRoot = path.join(root(), 'authority');
      const program = `
      import fs from "node:fs";
      import { createHash } from "node:crypto";
      import { createBrokerBackedOneShotRuntime } from "./src/runtime/broker-reconciler.ts";
      const [cwd, durableRoot, phase] = JSON.parse(process.env.BROKER_FIXTURE);
      const executableFd = fs.openSync("/usr/bin/tail", "r");
      const cwdFd = fs.openSync(cwd, "r");
      const e = fs.fstatSync(executableFd, { bigint: true }), d = fs.fstatSync(cwdFd, { bigint: true });
      let authority;
      void createBrokerBackedOneShotRuntime({ durableRoot }).runner({
        argv: ["/usr/bin/tail", "-f", "/dev/null"], cwd, allowedCwds: [cwd], env: {}, envAllowlist: [], timeoutMs: 60000, killGraceMs: 1000,
        launchAuthority: { executableFd, cwdFd, identity: { executable: { dev: String(e.dev), ino: String(e.ino), sha256: createHash("sha256").update(fs.readFileSync(executableFd)).digest("hex") }, cwd: { dev: String(d.dev), ino: String(d.ino) } } },
        onBrokerReady(value) {
          authority = value;
          if (phase === "ready") { process.send(authority); return new Promise(() => {}); }
        },
        onSpawn() { if (phase === "started") process.send(authority); },
      });
      process.on("message", () => process.exit(0));
    `;
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '--eval', program],
        {
          cwd: process.cwd(),
          env: { ...process.env, BROKER_FIXTURE: JSON.stringify([cwd, durableRoot, phase]) },
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        },
      );
      let stderr = '';
      child.stderr?.on('data', (chunk) => {
        stderr += String(chunk);
      });
      const signal = AbortSignal.timeout(10000);
      const exited = once(child, 'exit', { signal });
      const [message] = await once(child, 'message', { signal });
      const authority = validateOneShotBrokerAuthority(message);
      try {
        child.send('exit');
        expect((await exited)[0], stderr).toBe(0);
        // When a separate factory takes over after the owner process is gone.
        const restarted = create({ durableRoot });
        expect(restarted.restartReconciler.inspect(authority).status).toBe('matching');
        expect(restarted.restartReconciler.reap(authority)).toMatchObject({
          status: 'reaped',
          brokerAuthority: authority,
          reapEvidence: { containmentId: authority.containmentId },
        });
        expect(restarted.inspectReceipt(authority)).toMatchObject({
          phase: 'reaped',
          targetStarted: phase === 'started',
          noStartReason: phase === 'started' ? null : 'cancelled_before_launch',
        });
      } finally {
        child.kill();
        create({ durableRoot }).restartReconciler.reap(authority);
      }
    },
    15000,
  );

  it('rejects weakened and symlinked durable roots', async () => {
    const create = await factory();
    const directory = root();
    fs.chmodSync(directory, 0o755);
    expect(() => create({ durableRoot: directory })).toThrow();
    fs.chmodSync(directory, 0o700);
    const link = path.join(root(), 'link');
    fs.symlinkSync(directory, link);
    expect(() => create({ durableRoot: link })).toThrow();
  });

  it.each(['/bin/cat', '/usr/bin/tee'])(
    'keeps authentication material protected from %s',
    async (executable) => {
      const create = await factory();
      const durableRoot = path.join(root(), 'authority');
      const runtime = create({ durableRoot });
      const keyPath = path.join(durableRoot, '.broker-key');
      const launch = request(root(), [executable, keyPath]);
      try {
        const result = await runtime.runner(launch.value);
        expect(result).toMatchObject({
          status: 'failed',
          stdout: '',
          targetStarted: true,
          treeReaped: true,
        });
        expect(result.exitCode).not.toBe(0);
      } finally {
        launch.close();
      }
    },
  );

  it('rejects a durable root inside the target worktree before launch', async () => {
    const create = await factory();
    const cwd = root();
    const runtime = create({ durableRoot: path.join(cwd, 'authority') });
    const launch = request(cwd, ['/bin/echo', 'must-not-start']);
    try {
      await expect(runtime.runner(launch.value)).rejects.toThrow();
    } finally {
      launch.close();
    }
  });

  it('does not signal a live ready broker from a missing or forged receipt', async () => {
    const create = await factory();
    const durableRoot = path.join(root(), 'authority');
    const runtime = create({ durableRoot });
    const launch = request(root(), ['/bin/echo', 'must-not-start']);
    const ready = Promise.withResolvers<ReturnType<typeof validateOneShotBrokerAuthority>>();
    const release = Promise.withResolvers<void>();
    const run = runtime.runner({
      ...launch.value,
      onBrokerReady(authority: ReturnType<typeof validateOneShotBrokerAuthority>) {
        ready.resolve(authority);
        return release.promise;
      },
    });
    try {
      const authority = await ready.promise;
      const receiptPath = path.join(durableRoot, authority.containmentId + '.receipt');
      const saved = fs.readFileSync(receiptPath);
      fs.unlinkSync(receiptPath);
      expect(runtime.restartReconciler.reap(authority)).toMatchObject({
        status: 'unknown',
        reapEvidence: null,
      });
      fs.writeFileSync(receiptPath, saved, { mode: 0o600 });
      const forged = {
        ...authority,
        processIdentity: { ...authority.processIdentity, pgid: authority.processIdentity.pgid + 1 },
      };
      expect(runtime.restartReconciler.reap(forged)).toMatchObject({
        status: 'unknown',
        reapEvidence: null,
      });
      expect(runtime.restartReconciler.inspect(authority).status).toBe('matching');
      expect(runtime.inspectReceipt(authority)?.phase).toBe('ready');
      expect(runtime.restartReconciler.reap(authority).status).toBe('reaped');
      release.resolve();
      expect(await run).toMatchObject({ targetStarted: false, treeReaped: true });
    } finally {
      release.resolve();
      await run;
      launch.close();
    }
  });

  it.each(['SIGSTOP', 'SIGKILL'] as const)(
    'never treats an unavailable broker (%s) as a reap receipt',
    async (signal) => {
      const create = await factory();
      const durableRoot = path.join(root(), 'authority');
      const runtime = create({ durableRoot });
      const bounded = create({ durableRoot, controlTimeoutMs: 100 });
      const launch = request(root(), ['/bin/echo', 'must-not-start']);
      const ready = Promise.withResolvers<ReturnType<typeof validateOneShotBrokerAuthority>>();
      const release = Promise.withResolvers<void>();
      const run = runtime.runner({
        ...launch.value,
        killGraceMs: 100,
        onBrokerReady(authority: ReturnType<typeof validateOneShotBrokerAuthority>) {
          ready.resolve(authority);
          return release.promise;
        },
      });
      const authority = await ready.promise;
      try {
        process.kill(authority.processIdentity.pid, signal);
        if (signal === 'SIGKILL')
          expect(await run).toMatchObject({
            status: 'cleanup_failed',
            treeReaped: false,
            reapEvidence: null,
          });
        expect(bounded.restartReconciler.inspect(authority).status).toBe('unknown');
        expect(bounded.restartReconciler.reap(authority)).toMatchObject({
          status: 'unknown',
          reapEvidence: null,
        });
        expect(bounded.inspectReceipt(authority)?.phase).toBe('ready');
      } finally {
        if (signal === 'SIGSTOP') {
          process.kill(authority.processIdentity.pid, 'SIGCONT');
          expect(runtime.restartReconciler.reap(authority).status).toBe('reaped');
        }
        release.resolve();
        await run;
        launch.close();
      }
    },
  );
});
