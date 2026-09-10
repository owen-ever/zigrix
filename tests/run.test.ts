import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { buildDefaultConfig, defaultConfig } from '../src/config/defaults.js';
import {
  createArgvOneShotRunner,
  runWorkflow,
  type OneShotLaunchAuthority,
  type OneShotProcessRequest,
} from '../src/runner/run.js';

function descriptorAuthority(executable: string, cwd: string): OneShotLaunchAuthority & { close(): void } {
  const executableFd = fs.openSync(executable, 'r');
  const cwdFd = fs.openSync(cwd, 'r');
  const executableStat = fs.fstatSync(executableFd, { bigint: true });
  const cwdStat = fs.fstatSync(cwdFd, { bigint: true });
  return {
    executableFd,
    cwdFd,
    identity: {
      executable: {
        dev: executableStat.dev.toString(),
        ino: executableStat.ino.toString(),
        sha256: createHash('sha256').update(fs.readFileSync(executableFd)).digest('hex'),
      },
      cwd: {
        dev: cwdStat.dev.toString(),
        ino: cwdStat.ino.toString(),
      },
    },
    close() {
      fs.closeSync(executableFd);
      fs.closeSync(cwdFd);
    },
  };
}
type CapturedWorkflowOwnerAuthority = Readonly<{
  processIdentity: Readonly<{ bootId: string; pid: number; startToken: string }>;
  instanceNonce: string;
}>;

async function captureWorkflowOwnerAuthority(
  config: ReturnType<typeof buildDefaultConfig>,
  projectRoot: string,
  workflowPath: string,
): Promise<CapturedWorkflowOwnerAuthority> {
  const originalRename = fs.renameSync.bind(fs);
  let captured: CapturedWorkflowOwnerAuthority | null = null;
  const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(((source: fs.PathLike, destination: fs.PathLike) => {
    originalRename(source, destination);
    if (captured !== null || String(destination).slice(-5) !== '.json') return;
    const candidate = JSON.parse(fs.readFileSync(destination, 'utf8')) as {
      status?: string;
      ownerAuthority?: CapturedWorkflowOwnerAuthority;
    };
    if (candidate.status === 'running' && candidate.ownerAuthority) {
      captured = structuredClone(candidate.ownerAuthority);
    }
  }) as typeof fs.renameSync);
  try {
    await runWorkflow({ config, projectRoot, workflowPath });
  } finally {
    renameSpy.mockRestore();
  }
  if (captured === null) throw new Error('test could not capture workflow owner authority');
  return captured;
}

function writeRunningWorkflowRecord(
  config: ReturnType<typeof buildDefaultConfig>,
  workflowPath: string,
  ownerAuthority: unknown,
  name: string,
  steps: readonly unknown[] = [],
): string {
  fs.mkdirSync(config.paths.runsDir, { recursive: true });
  const savedPath = path.join(config.paths.runsDir, `${name}.json`);
  fs.writeFileSync(savedPath, JSON.stringify({
    runId: name,
    workflowName: name,
    workflowPath: fs.realpathSync(workflowPath),
    ownerAuthority,
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    durationMs: 0,
    steps,
  }));
  return savedPath;
}

function oneShotRequest(
  executable: string,
  cwd: string,
  authority: OneShotLaunchAuthority,
  argv: readonly string[] = [executable],
): OneShotProcessRequest {
  return {
    argv,
    cwd,
    allowedCwds: [cwd],
    env: {},
    envAllowlist: [],
    timeoutMs: 2_000,
    killGraceMs: 100,
    launchAuthority: authority,
    onBrokerReady: () => {},
  };
}

function spawnWorkflowAdmissionContender(params: {
  config: ReturnType<typeof buildDefaultConfig>;
  projectRoot: string;
  workflowPath: string;
}): {
  child: ChildProcessWithoutNullStreams;
  ready: Promise<void>;
  completed: Promise<Readonly<{ code: number | null; stdout: string; stderr: string }>>;
} {
  const program = `
    import { runWorkflow } from './src/runner/run.ts';
    const params = JSON.parse(process.env.ZIGRIX_RACE_PARAMS);
    process.stdout.write('READY\\n');
    process.stdin.once('data', async () => {
      try {
        await runWorkflow(params);
        process.stdout.write('RESULT:' + JSON.stringify({ status: 'started' }) + '\\n');
      } catch (error) {
        process.stdout.write('RESULT:' + JSON.stringify({
          status: 'rejected',
          message: error instanceof Error ? error.message : String(error),
        }) + '\\n');
      }
    });
  `;
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', program],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ZIGRIX_RACE_PARAMS: JSON.stringify(params),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  let stdout = '';
  let stderr = '';
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      stdout += Buffer.from(chunk).toString('utf8');
      if (stdout.includes('READY\n')) resolve();
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (!stdout.includes('READY\n')) {
        reject(new Error(`workflow admission contender exited before ready (${code}): ${stderr}`));
      }
    });
  });
  child.stderr.on('data', (chunk) => {
    stderr += Buffer.from(chunk).toString('utf8');
  });
  const completed = new Promise<Readonly<{ code: number | null; stdout: string; stderr: string }>>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, stdout, stderr }));
    },
  );
  return { child, ready, completed };
}

describe('runWorkflow', () => {
  it('runs a minimal sequential workflow and saves a record', async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-node-'));
    const workflowPath = path.join(projectRoot, 'workflow.json');
    fs.writeFileSync(
      workflowPath,
      JSON.stringify({
        name: 'test-workflow',
        steps: [
          { id: 'one', run: 'echo first' },
          { id: 'two', run: 'echo second' },
        ],
      }),
    );

    const result = await runWorkflow({
      projectRoot,
      config: structuredClone(defaultConfig),
      workflowPath,
    });

    expect(result.record.status).toBe('success');
    expect(result.record.steps).toHaveLength(2);
    expect(result.record.steps).toEqual([
      expect.objectContaining({
        id: 'one',
        state: 'terminal',
        status: 'success',
        oneShotResult: expect.objectContaining({ status: 'success', treeReaped: true, leaked: false }),
      }),
      expect.objectContaining({
        id: 'two',
        state: 'terminal',
        status: 'success',
        oneShotResult: expect.objectContaining({ status: 'success', treeReaped: true, leaked: false }),
      }),
    ]);
    expect(fs.existsSync(result.savedPath)).toBe(true);
  });
  it('reconciles same-jiffy PID reuse despite durable PID and birth-token equality', async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-owner-pid-reuse-'));
    const workflowPath = path.join(projectRoot, 'workflow.json');
    const config = buildDefaultConfig(path.join(projectRoot, '.state'));
    fs.writeFileSync(workflowPath, JSON.stringify({
      name: 'same-jiffy-pid-reuse',
      steps: [{ id: 'one', run: 'echo owner' }],
    }));
    const currentOwner = await captureWorkflowOwnerAuthority(config, projectRoot, workflowPath);
    const priorProcessNonce = currentOwner.instanceNonce === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64);
    const stalePath = writeRunningWorkflowRecord(config, workflowPath, {
      processIdentity: currentOwner.processIdentity,
      instanceNonce: priorProcessNonce,
    }, 'same-jiffy-pid-reuse');

    const result = await runWorkflow({ config, projectRoot, workflowPath });

    expect(result.record.status).toBe('success');
    expect(JSON.parse(fs.readFileSync(stalePath, 'utf8'))).toMatchObject({
      status: 'failed',
      executionError: 'reconciled reserved workflow before any step side effect',
    });
  });

  it('reconciles a cross-boot PID and start-tick collision', async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-owner-cross-boot-'));
    const workflowPath = path.join(projectRoot, 'workflow.json');
    const config = buildDefaultConfig(path.join(projectRoot, '.state'));
    fs.writeFileSync(workflowPath, JSON.stringify({
      name: 'cross-boot-owner',
      steps: [{ id: 'one', run: 'echo owner' }],
    }));
    const currentOwner = await captureWorkflowOwnerAuthority(config, projectRoot, workflowPath);
    const priorBootId = currentOwner.processIdentity.bootId === '11111111-1111-1111-1111-111111111111'
      ? '22222222-2222-2222-2222-222222222222'
      : '11111111-1111-1111-1111-111111111111';
    const priorStartToken = currentOwner.processIdentity.startToken.startsWith('linux-proc-stat:')
      ? currentOwner.processIdentity.startToken.replace(currentOwner.processIdentity.bootId, priorBootId)
      : currentOwner.processIdentity.startToken;
    const stalePath = writeRunningWorkflowRecord(config, workflowPath, {
      processIdentity: {
        bootId: priorBootId,
        pid: currentOwner.processIdentity.pid,
        startToken: priorStartToken,
      },
      instanceNonce: currentOwner.instanceNonce,
    }, 'cross-boot-owner');

    const result = await runWorkflow({ config, projectRoot, workflowPath });

    expect(result.record.status).toBe('success');
    expect(JSON.parse(fs.readFileSync(stalePath, 'utf8'))).toMatchObject({ status: 'failed' });
  });

  it('reconciles malformed legacy workflow ownership instead of treating it as current', async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-owner-legacy-'));
    const workflowPath = path.join(projectRoot, 'workflow.json');
    const config = buildDefaultConfig(path.join(projectRoot, '.state'));
    fs.writeFileSync(workflowPath, JSON.stringify({
      name: 'legacy-owner',
      steps: [{ id: 'one', run: 'echo owner' }],
    }));
    const stalePath = writeRunningWorkflowRecord(config, workflowPath, {
      pid: process.pid,
      startToken: '7',
    }, 'legacy-owner');

    const result = await runWorkflow({ config, projectRoot, workflowPath });

    expect(result.record.status).toBe('success');
    expect(JSON.parse(fs.readFileSync(stalePath, 'utf8'))).toMatchObject({ status: 'failed' });
  });

  it('fails closed for a nonce-mismatched owner with step side effects', async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-owner-nonce-mismatch-'));
    const workflowPath = path.join(projectRoot, 'workflow.json');
    const config = buildDefaultConfig(path.join(projectRoot, '.state'));
    fs.writeFileSync(workflowPath, JSON.stringify({
      name: 'nonce-mismatch-owner',
      steps: [{ id: 'one', run: 'echo owner' }],
    }));
    const currentOwner = await captureWorkflowOwnerAuthority(config, projectRoot, workflowPath);
    const mismatchedNonce = currentOwner.instanceNonce === 'a'.repeat(64) ? 'b'.repeat(64) : 'a'.repeat(64);
    const stalePath = writeRunningWorkflowRecord(config, workflowPath, {
      processIdentity: currentOwner.processIdentity,
      instanceNonce: mismatchedNonce,
    }, 'nonce-mismatch-owner', [{ state: 'reserved' }]);

    await expect(runWorkflow({ config, projectRoot, workflowPath }))
      .rejects.toThrow(/restart found incomplete durable authority.*exact cleanup proof is required/);
    expect(JSON.parse(fs.readFileSync(stalePath, 'utf8'))).toMatchObject({
      status: 'cleanup_blocked',
      cleanupBlocked: true,
    });
  });
  it('blocks replay of a failed record whose launched step lacks exact cleanup proof', async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-failed-running-step-'));
    const workflowPath = path.join(projectRoot, 'workflow.json');
    const config = buildDefaultConfig(path.join(projectRoot, '.state'));
    fs.writeFileSync(workflowPath, JSON.stringify({
      name: 'failed-running-step',
      steps: [{ id: 'one', run: 'echo must-not-replay' }],
    }));
    const stalePath = writeRunningWorkflowRecord(
      config,
      workflowPath,
      {},
      'failed-running-step',
      [{ state: 'running' }],
    );
    const stale = JSON.parse(fs.readFileSync(stalePath, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(stalePath, JSON.stringify({ ...stale, status: 'failed' }));

    await expect(runWorkflow({ config, projectRoot, workflowPath }))
      .rejects.toThrow(/cleanup is blocked.*exact cleanup proof is required/);
    expect(JSON.parse(fs.readFileSync(stalePath, 'utf8'))).toMatchObject({
      status: 'cleanup_blocked',
      cleanupBlocked: true,
    });
    expect(fs.readdirSync(config.paths.runsDir)).toEqual(['failed-running-step.json']);
  });
  it('rejects claimed tree reaping without complete identity-bound cleanup evidence', async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-forged-reap-proof-'));
    const workflowPath = path.join(projectRoot, 'workflow.json');
    const config = buildDefaultConfig(path.join(projectRoot, '.state'));
    fs.writeFileSync(workflowPath, JSON.stringify({
      name: 'forged-reap-proof',
      steps: [{ id: 'one', run: 'echo must-not-replay' }],
    }));
    const stalePath = writeRunningWorkflowRecord(
      config,
      workflowPath,
      {},
      'forged-reap-proof',
      [{
        state: 'terminal',
        oneShotResult: { status: 'success', treeReaped: true },
      }],
    );
    const stale = JSON.parse(fs.readFileSync(stalePath, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(stalePath, JSON.stringify({ ...stale, status: 'failed' }));

    await expect(runWorkflow({ config, projectRoot, workflowPath }))
      .rejects.toThrow(/cleanup is blocked.*exact cleanup proof is required/);
    expect(JSON.parse(fs.readFileSync(stalePath, 'utf8'))).toMatchObject({
      status: 'cleanup_blocked',
      cleanupBlocked: true,
    });
  });

  it('admits at most one synchronized cross-process launch of the exact workflow', async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-cross-process-admission-'));
    const workflowPath = path.join(projectRoot, 'workflow.json');
    const config = buildDefaultConfig(path.join(projectRoot, '.state'));
    fs.writeFileSync(workflowPath, JSON.stringify({
      name: 'cross-process-admission',
      steps: [{ id: 'one', run: 'sleep 2' }],
    }));

    const contenders = [0, 1].map(() => spawnWorkflowAdmissionContender({
      config,
      projectRoot,
      workflowPath,
    }));
    await Promise.all(contenders.map((contender) => contender.ready));
    for (const contender of contenders) contender.child.stdin.end('GO\n');
    const completed = await Promise.all(contenders.map((contender) => contender.completed));

    expect(completed.every((result) => result.code === 0)).toBe(true);
    const outcomes = completed.map((result) => {
      const line = result.stdout.split('\n').find((candidate) => candidate.startsWith('RESULT:'));
      if (!line) throw new Error(`contender did not publish an outcome: ${result.stderr}`);
      return JSON.parse(line.slice('RESULT:'.length)) as { status: string; message?: string };
    });
    expect(outcomes.filter((outcome) => outcome.status === 'started')).toHaveLength(1);
    expect(outcomes.filter((outcome) =>
      outcome.status === 'rejected'
      && /workflow admission is busy/.test(outcome.message ?? ''))).toHaveLength(1);

    const runRecords = fs.readdirSync(config.paths.runsDir)
      .filter((entry) => entry.endsWith('.json'))
      .map((entry) => JSON.parse(
        fs.readFileSync(path.join(config.paths.runsDir, entry), 'utf8'),
      ) as { status: string });
    expect(runRecords).toEqual([expect.objectContaining({ status: 'success' })]);
  }, 15_000);
  it('persists exact broker authority at the crash-after-ready boundary and fences restart', async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-crash-after-ready-'));
    const workflowPath = path.join(projectRoot, 'workflow.json');
    const config = buildDefaultConfig(path.join(projectRoot, '.state'));
    fs.writeFileSync(workflowPath, JSON.stringify({
      name: 'crash-after-ready',
      steps: [{ id: 'one', run: 'echo durable' }],
    }));

    const originalRename = fs.renameSync.bind(fs);
    let brokerReadySnapshot: Record<string, unknown> | null = null;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(((source: fs.PathLike, destination: fs.PathLike) => {
      originalRename(source, destination);
      if (brokerReadySnapshot !== null || String(destination).slice(-5) !== '.json') return;
      const candidate = JSON.parse(fs.readFileSync(destination, 'utf8')) as {
        steps?: readonly Readonly<{ state?: string }>[];
      };
      if (candidate.steps?.some((step) => step.state === 'broker_ready')) {
        brokerReadySnapshot = structuredClone(candidate) as Record<string, unknown>;
      }
    }) as typeof fs.renameSync);
    let completed: Awaited<ReturnType<typeof runWorkflow>>;
    try {
      completed = await runWorkflow({ config, projectRoot, workflowPath });
    } finally {
      renameSpy.mockRestore();
    }

    expect(brokerReadySnapshot).toMatchObject({
      status: 'running',
      ownerAuthority: {
        processIdentity: {
          bootId: expect.stringMatching(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/),
          pid: process.pid,
          startToken: expect.stringMatching(
            /^(?:linux-proc-stat:[0-9a-f-]{36}:[1-9]\d*|darwin-proc-bsdinfo:[1-9]\d*:\d{6})$/,
          ),
        },
        instanceNonce: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
      steps: [{
        state: 'broker_ready',
        brokerAuthority: {
          processIdentity: expect.objectContaining({
            pid: expect.any(Number),
            pgid: expect.any(Number),
            startToken: expect.any(String),
          }),
          containmentId: expect.any(String),
        },
      }],
    });
    expect((brokerReadySnapshot as { steps: readonly [{ brokerAuthority: unknown }] }).steps[0].brokerAuthority)
      .toEqual((completed.record.steps[0] as { brokerAuthority?: unknown }).brokerAuthority);

    const crashedPath = path.join(config.paths.runsDir, 'crashed-after-ready.json');
    fs.writeFileSync(crashedPath, JSON.stringify({
      ...brokerReadySnapshot,
      ownerAuthority: { pid: process.pid === 1 ? 2 : 1, startToken: 'crashed-owner' },
    }));
    await expect(runWorkflow({ config, projectRoot, workflowPath }))
      .rejects.toThrow(/workflow cleanup is blocked by crashed-after-ready\.json; exact cleanup proof is required before replay/);
    expect(JSON.parse(fs.readFileSync(crashedPath, 'utf8'))).toMatchObject({
      status: 'cleanup_blocked',
      cleanupBlocked: true,
      steps: [{
        state: 'broker_ready',
        brokerAuthority: (brokerReadySnapshot as {
          steps: readonly [{ brokerAuthority: unknown }];
        }).steps[0].brokerAuthority,
      }],
    });
  });
  it('reconciles a crash after an exact terminal transition to the derived workflow status', async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-crash-after-terminal-'));
    const workflowPath = path.join(projectRoot, 'workflow.json');
    const config = buildDefaultConfig(path.join(projectRoot, '.state'));
    fs.writeFileSync(workflowPath, JSON.stringify({
      name: 'crash-after-terminal',
      steps: [{ id: 'one', run: 'echo durable' }],
    }));
    const completed = await runWorkflow({ config, projectRoot, workflowPath });
    const crashedPath = writeRunningWorkflowRecord(
      config,
      workflowPath,
      { malformed: 'stale owner' },
      'crashed-after-terminal',
      completed.record.steps,
    );

    const replay = await runWorkflow({ config, projectRoot, workflowPath });

    expect(replay.record.status).toBe('success');
    expect(JSON.parse(fs.readFileSync(crashedPath, 'utf8'))).toMatchObject({
      status: 'success',
      finishedAt: expect.any(String),
      steps: [expect.objectContaining({
        state: 'terminal',
        status: 'success',
        oneShotResult: expect.objectContaining({ treeReaped: true, leaked: false }),
      })],
    });
    expect(JSON.parse(fs.readFileSync(crashedPath, 'utf8'))).not.toHaveProperty('cleanupBlocked');
  });
  it('aggregates initial reservation write and close failures and removes the reservation', async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-reservation-errors-'));
    const workflowPath = path.join(projectRoot, 'workflow.json');
    const config = buildDefaultConfig(path.join(projectRoot, '.state'));
    fs.writeFileSync(workflowPath, JSON.stringify({
      name: 'reservation-errors',
      steps: [{ id: 'one', run: 'echo never-started' }],
    }));

    const writeFailure = new Error('reservation write failed');
    const closeFailure = new Error('reservation close failed');
    const originalOpen = fs.openSync.bind(fs);
    const originalWriteFile = fs.writeFileSync.bind(fs);
    const originalClose = fs.closeSync.bind(fs);
    let reservationDescriptor: number | null = null;
    let reservationCloseInjected = false;
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation(((
      target: fs.PathLike,
      flags: fs.OpenMode,
      mode?: fs.Mode,
    ) => {
      const descriptor = originalOpen(target, flags, mode);
      if (String(target).endsWith('.json')
        && typeof flags === 'number'
        && (flags & fs.constants.O_EXCL) !== 0) {
        reservationDescriptor = descriptor;
      }
      return descriptor;
    }) as typeof fs.openSync);
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation(((
      target: fs.PathOrFileDescriptor,
      data: string | NodeJS.ArrayBufferView,
      options?: fs.WriteFileOptions,
    ) => {
      if (target === reservationDescriptor) throw writeFailure;
      Reflect.apply(originalWriteFile, fs, [target, data, options]);
    }) as typeof fs.writeFileSync);
    const closeSpy = vi.spyOn(fs, 'closeSync').mockImplementation((descriptor) => {
      if (descriptor === reservationDescriptor && !reservationCloseInjected) {
        reservationCloseInjected = true;
        originalClose(descriptor);
        throw closeFailure;
      }
      originalClose(descriptor);
    });

    let failure: unknown;
    try {
      await runWorkflow({ config, projectRoot, workflowPath });
    } catch (error) {
      failure = error;
    } finally {
      closeSpy.mockRestore();
      writeSpy.mockRestore();
      openSpy.mockRestore();
    }

    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([writeFailure, closeFailure]);
    expect(fs.readdirSync(config.paths.runsDir).filter((entry) => entry.endsWith('.json'))).toEqual([]);
  });
  it('closes a partially acquired executable descriptor exactly once when cwd acquisition fails', async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-partial-descriptor-'));
    const workflowPath = path.join(projectRoot, 'workflow.json');
    const config = buildDefaultConfig(path.join(projectRoot, '.state'));
    fs.writeFileSync(workflowPath, JSON.stringify({
      name: 'partial-descriptor',
      steps: [{ id: 'one', run: 'echo never-launched' }],
    }));

    const executable = fs.realpathSync('/bin/echo');
    const cwd = fs.realpathSync(projectRoot);
    const originalOpen = fs.openSync.bind(fs);
    const originalClose = fs.closeSync.bind(fs);
    let executableOpenCount = 0;
    let partiallyAcquiredFd: number | null = null;
    let partiallyAcquiredClosed = false;
    let partiallyAcquiredFdReused = false;
    let partiallyAcquiredCloseCount = 0;
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation(((
      target: fs.PathLike,
      flags: fs.OpenMode,
      mode?: fs.Mode,
    ) => {
      if (String(target) === cwd && partiallyAcquiredFd !== null) {
        throw new Error('cwd acquisition failed');
      }
      const descriptor = originalOpen(target, flags, mode);
      if (descriptor === partiallyAcquiredFd && partiallyAcquiredClosed) {
        partiallyAcquiredFdReused = true;
      }
      if (String(target) === executable) {
        executableOpenCount += 1;
        if (executableOpenCount === 2) partiallyAcquiredFd = descriptor;
      }
      return descriptor;
    }) as typeof fs.openSync);
    const closeSpy = vi.spyOn(fs, 'closeSync').mockImplementation((descriptor) => {
      if (descriptor === partiallyAcquiredFd && !partiallyAcquiredFdReused) {
        partiallyAcquiredCloseCount += 1;
        partiallyAcquiredClosed = true;
      }
      originalClose(descriptor);
    });
    let result: Awaited<ReturnType<typeof runWorkflow>>;
    try {
      result = await runWorkflow({ config, projectRoot, workflowPath });
    } finally {
      closeSpy.mockRestore();
      openSpy.mockRestore();
    }

    expect(result.record).toMatchObject({
      status: 'failed',
      executionError: 'cwd acquisition failed',
      steps: [{ state: 'reserved' }],
    });
    expect(partiallyAcquiredFd).not.toBeNull();
    expect(partiallyAcquiredCloseCount).toBe(1);
  });
  it('rejects shebang workflow executables before reserving a run', async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-shebang-workflow-'));
    const executable = path.join(projectRoot, 'script');
    const workflowPath = path.join(projectRoot, 'workflow.json');
    const config = buildDefaultConfig(path.join(projectRoot, '.state'));
    fs.writeFileSync(executable, '#!/bin/sh\nprintf side-effect\n', { mode: 0o700 });
    fs.writeFileSync(workflowPath, JSON.stringify({
      name: 'shebang-rejected',
      steps: [{ id: 'one', run: executable }],
    }));

    await expect(runWorkflow({ config, projectRoot, workflowPath }))
      .rejects.toThrow(/not authorized by an exact trusted executable profile/);
    expect(fs.existsSync(config.paths.runsDir)).toBe(false);
  });
  it.each(['node-v22', 'renamed-runner'])(
    'rejects a %s interpreter profile after its path-bound script is swapped',
    async (interpreterName) => {
      const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), `zigrix-${interpreterName}-script-`));
      const interpreter = path.join(projectRoot, interpreterName);
      const script = path.join(projectRoot, 'program.js');
      const replacement = path.join(projectRoot, 'replacement.js');
      const marker = path.join(projectRoot, 'executed');
      const workflowPath = path.join(projectRoot, 'workflow.json');
      const config = buildDefaultConfig(path.join(projectRoot, '.state'));
      fs.copyFileSync(process.execPath, interpreter);
      fs.chmodSync(interpreter, 0o700);
      fs.writeFileSync(script, '// initial program\n', { mode: 0o700 });
      fs.writeFileSync(
        replacement,
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');\n`,
        { mode: 0o700 },
      );
      fs.renameSync(replacement, script);
      fs.writeFileSync(workflowPath, JSON.stringify({
        name: `${interpreterName}-script-rejected`,
        steps: [{ id: 'one', run: `${JSON.stringify(interpreter)} ${JSON.stringify(script)}` }],
      }));

      await expect(runWorkflow({ config, projectRoot, workflowPath }))
        .rejects.toThrow(/not authorized by an exact trusted executable profile/);
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.existsSync(config.paths.runsDir)).toBe(false);
    },
  );

  it('migrates unreaped cleanup evidence and fences workflow rerun', async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-cleanup-blocked-'));
    const workflowPath = path.join(projectRoot, 'workflow.json');
    const config = buildDefaultConfig(path.join(projectRoot, '.state'));
    fs.writeFileSync(workflowPath, JSON.stringify({
      name: 'cleanup-fenced',
      steps: [{ id: 'one', run: 'echo blocked' }],
    }));
    fs.mkdirSync(config.paths.runsDir, { recursive: true });
    const blockedPath = path.join(config.paths.runsDir, 'prior.json');
    fs.writeFileSync(blockedPath, JSON.stringify({
      runId: 'prior',
      workflowName: 'cleanup-fenced',
      workflowPath: fs.realpathSync(workflowPath),
      status: 'failed',
      startedAt: '2026-07-15T00:00:00.000Z',
      finishedAt: '2026-07-15T00:00:01.000Z',
      durationMs: 1_000,
      steps: [{
        id: 'one',
        state: 'terminal',
        oneShotResult: { status: 'cleanup_failed', treeReaped: false },
      }],
    }));

    await expect(runWorkflow({ config, projectRoot, workflowPath }))
      .rejects.toThrow(/cleanup is blocked.*exact cleanup proof is required/);
    expect(JSON.parse(fs.readFileSync(blockedPath, 'utf8'))).toMatchObject({
      status: 'cleanup_blocked',
      cleanupBlocked: true,
      executionError: 'exact cleanup proof is required before workflow replay',
    });
    expect(fs.readdirSync(config.paths.runsDir)).toEqual(['prior.json']);
  });
});

describe('exact one-shot containment', () => {
  it('cancels an admitted broker before launch without target-start side effects', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-ready-cancel-'));
    const executable = fs.realpathSync('/bin/echo');
    const authority = descriptorAuthority(executable, cwd);
    const controller = new AbortController();
    const receipt = new PassThrough();
    const stdin = new PassThrough();
    let brokerInput = '';
    let containmentId = '';
    stdin.on('data', (chunk) => { brokerInput += Buffer.from(chunk).toString('ascii'); });
    const child = Object.assign(new EventEmitter(), {
      pid: 41_040,
      stdin,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdio: [stdin, null, null, null, null, receipt],
      kill: vi.fn(() => true),
    });
    const onSpawn = vi.fn();
    const runner = createArgvOneShotRunner({
      platform: 'linux',
      spawn: (_broker, argv) => {
        containmentId = argv[3]!;
        return child as unknown as ChildProcessWithoutNullStreams;
      },
      identifyProcess: () => ({ pid: 41_040, pgid: 41_040, startToken: 'broker-start' }),
      signalProcessTree: () => true,
    });

    try {
      const pending = runner({
        ...oneShotRequest(executable, cwd, authority),
        signal: controller.signal,
        onSpawn,
      });
      controller.abort('cancelled before ready');
      receipt.write(`zigrix-ready:${containmentId}\n`);
      await Promise.resolve();

      expect(brokerInput).toBe('zigrix-cancel\n');
      expect(brokerInput).not.toContain('zigrix-launch');
      receipt.write(
        `zigrix-cancelled-before-launch:${containmentId}\nzigrix-reaped:${containmentId}\n`,
      );
      child.emit('close', 0, null);

      await expect(pending).resolves.toMatchObject({
        status: 'cancelled',
        exitCode: 0,
        treeReaped: true,
        leaked: false,
        terminationSignals: [],
        targetStarted: false,
        noStartEvidence: {
          processIdentity: { pid: 41_040, pgid: 41_040, startToken: 'broker-start' },
          reason: 'cancelled_before_launch',
        },
      });
      const result = await pending;
      expect(result.noStartEvidence).toMatchObject({
        observedAt: result.reapEvidence?.observedAt,
        containmentId: result.reapEvidence?.containmentId,
        backend: result.reapEvidence?.backend,
      });
      expect(onSpawn).not.toHaveBeenCalled();
    } finally {
      authority.close();
    }
  });
  it('waits for durable broker authorization before launching and preserves start/reap evidence', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-broker-authorized-'));
    const executable = fs.realpathSync('/bin/echo');
    const authority = descriptorAuthority(executable, cwd);
    const receipt = new PassThrough();
    const stdin = new PassThrough();
    let brokerInput = '';
    let containmentId = '';
    let authorize!: () => void;
    stdin.on('data', (chunk) => { brokerInput += Buffer.from(chunk).toString('ascii'); });
    const child = Object.assign(new EventEmitter(), {
      pid: 41_041,
      stdin,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdio: [stdin, null, null, null, null, receipt],
      kill: vi.fn(() => true),
    });
    const onSpawn = vi.fn();
    const onBrokerReady = vi.fn(() => new Promise<void>((resolve) => { authorize = resolve; }));
    const runner = createArgvOneShotRunner({
      platform: 'linux',
      spawn: (_broker, argv) => {
        containmentId = argv[3]!;
        return child as unknown as ChildProcessWithoutNullStreams;
      },
      identifyProcess: () => ({ pid: 41_041, pgid: 41_041, startToken: 'authorized-broker-start' }),
      signalProcessTree: () => true,
    });

    try {
      const pending = runner({
        ...oneShotRequest(executable, cwd, authority),
        onBrokerReady,
        onSpawn,
      });
      receipt.write(`zigrix-ready:${containmentId}\n`);

      expect(onBrokerReady).toHaveBeenCalledWith({
        processIdentity: { pid: 41_041, pgid: 41_041, startToken: 'authorized-broker-start' },
        containmentId,
      });
      expect(brokerInput).toBe('');
      authorize();
      await Promise.resolve();
      expect(brokerInput).toBe('zigrix-launch\n');

      receipt.write(`zigrix-started:${containmentId}\nzigrix-reaped:${containmentId}\n`);
      child.emit('close', 0, null);

      await expect(pending).resolves.toMatchObject({
        status: 'success',
        targetStarted: true,
        processIdentity: { pid: 41_041, pgid: 41_041, startToken: 'authorized-broker-start' },
        treeReaped: true,
        leaked: false,
        reapEvidence: { containmentId, backend: 'posix-descendant-tracker' },
      });
      expect(onSpawn).toHaveBeenCalledWith({
        pid: 41_041,
        pgid: 41_041,
        startToken: 'authorized-broker-start',
      });
    } finally {
      authority.close();
    }
  });
  it.skipIf(process.platform === 'win32')(
    'rejects in-place executable mutation while durable broker authorization is pending',
    async () => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-broker-digest-drift-'));
      const executable = path.join(cwd, 'command');
      if (process.platform === 'darwin') {
        fs.writeFileSync(executable, '#!/bin/sh\nprintf original\n', { mode: 0o700 });
      } else {
        fs.copyFileSync('/bin/echo', executable);
        fs.chmodSync(executable, 0o700);
      }
      const authority = descriptorAuthority(executable, cwd);
      try {
        const result = await createArgvOneShotRunner()({
          ...oneShotRequest(executable, cwd, authority, [executable, 'must-not-run']),
          onBrokerReady: async () => {
            fs.writeFileSync(executable, 'mutated after durable authorization\n', { mode: 0o700 });
            await Promise.resolve();
          },
        });

        expect(result).toMatchObject({
          targetStarted: false,
          treeReaped: true,
          leaked: false,
          noStartEvidence: {
            reason: 'prestart_failed',
            containmentId: result.reapEvidence?.containmentId,
          },
        });
        expect(result.stderr).toContain('digest changed after durable launch authorization');
      } finally {
        authority.close();
      }
    },
  );

  it('cancels before launch when durable broker authorization fails with exact no-start/reap evidence', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-broker-rejected-'));
    const executable = fs.realpathSync('/bin/echo');
    const authority = descriptorAuthority(executable, cwd);
    const receipt = new PassThrough();
    const stdin = new PassThrough();
    let brokerInput = '';
    let containmentId = '';
    stdin.on('data', (chunk) => { brokerInput += Buffer.from(chunk).toString('ascii'); });
    const child = Object.assign(new EventEmitter(), {
      pid: 41_042,
      stdin,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdio: [stdin, null, null, null, null, receipt],
      kill: vi.fn(() => true),
    });
    const onSpawn = vi.fn();
    const runner = createArgvOneShotRunner({
      platform: 'linux',
      spawn: (_broker, argv) => {
        containmentId = argv[3]!;
        return child as unknown as ChildProcessWithoutNullStreams;
      },
      identifyProcess: () => ({ pid: 41_042, pgid: 41_042, startToken: 'rejected-broker-start' }),
      signalProcessTree: () => true,
    });

    try {
      const pending = runner({
        ...oneShotRequest(executable, cwd, authority),
        onBrokerReady: () => { throw new Error('durable broker reservation failed'); },
        onSpawn,
      });
      receipt.write(`zigrix-ready:${containmentId}\n`);

      expect(brokerInput).toBe('zigrix-cancel\n');
      receipt.write(
        `zigrix-cancelled-before-launch:${containmentId}\nzigrix-reaped:${containmentId}\n`,
      );
      child.emit('close', 0, null);

      await expect(pending).resolves.toMatchObject({
        status: 'spawn_error',
        stderr: expect.stringContaining('durable broker reservation failed'),
        targetStarted: false,
        processIdentity: { pid: 41_042, pgid: 41_042, startToken: 'rejected-broker-start' },
        treeReaped: true,
        leaked: false,
        noStartEvidence: {
          containmentId,
          backend: 'posix-descendant-tracker',
          reason: 'cancelled_before_launch',
        },
        reapEvidence: { containmentId, backend: 'posix-descendant-tracker' },
      });
      expect(onSpawn).not.toHaveBeenCalled();
    } finally {
      authority.close();
    }
  });

  it.skipIf(process.platform === 'win32')('reaps exec failure before publishing started', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-prestart-exec-failure-'));
    const executable = path.join(cwd, 'invalid-executable');
    fs.writeFileSync(executable, 'not an executable image\n', { mode: 0o700 });
    const authority = descriptorAuthority(executable, cwd);
    const onSpawn = vi.fn();

    try {
      await expect(createArgvOneShotRunner()({
        ...oneShotRequest(executable, cwd, authority),
        onSpawn,
      })).resolves.toMatchObject({
        status: 'failed',
        exitCode: 127,
        treeReaped: true,
        leaked: false,
        targetStarted: false,
        noStartEvidence: { reason: 'prestart_failed' },
      });
      expect(onSpawn).not.toHaveBeenCalled();
    } finally {
      authority.close();
    }
  });

  it('distinguishes rapid Darwin process births with kernel microsecond tokens', async () => {
    const tokens = ['darwin-proc-bsdinfo:100:000001', 'darwin-proc-bsdinfo:100:000002'];
    const identities: unknown[] = [];
    for (const startToken of tokens) {
      const child = Object.assign(new EventEmitter(), {
        pid: 41_043,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdio: [null, null, null],
        kill: vi.fn(() => true),
      });
      const pending = createArgvOneShotRunner({
        platform: 'darwin',
        readDarwinProcessIdentity: () => ({
          pgid: 41_043,
          startToken,
        }),
        spawn: () => child as unknown as ChildProcessWithoutNullStreams,
        confirmProcessTreeReaped: (_observedChild, identity) => ({
          processIdentity: identity,
          observedAt: new Date().toISOString(),
          backend: 'injected-containment',
          containmentId: 'rapid-birth-test',
        }),
      })({
        argv: ['/bin/echo', 'identity'],
        cwd: process.cwd(),
        allowedCwds: [process.cwd()],
        env: {},
        envAllowlist: [],
        timeoutMs: 1_000,
        killGraceMs: 10,
        onSpawn: (identity) => identities.push(identity),
      });
      child.emit('close', 0, null);
      await pending;
    }

    expect(identities).toEqual([
      expect.objectContaining({ pid: 41_043, startToken: 'darwin-proc-bsdinfo:100:000001' }),
      expect.objectContaining({ pid: 41_043, startToken: 'darwin-proc-bsdinfo:100:000002' }),
    ]);
  });
  it('fails closed when exact Darwin kernel birth identity is unavailable after spawn', async () => {
    vi.useFakeTimers();
    try {
      const child = Object.assign(new EventEmitter(), {
        pid: 41_041,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdio: [null, null, null],
        kill: vi.fn(() => true),
      });
      const signalProcessTree = vi.fn(() => true);
      const runner = createArgvOneShotRunner({
        platform: 'darwin',
        spawn: () => child as unknown as ChildProcessWithoutNullStreams,
        readDarwinProcessIdentity: () => { throw new Error('kernel birth identity unavailable'); },
        signalProcessTree,
      });
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-identify-failure-'));
      const pending = runner({
        argv: ['/bin/echo', 'not-started'],
        cwd,
        allowedCwds: [cwd],
        env: {},
        envAllowlist: [],
        timeoutMs: 1_000,
        killGraceMs: 5,
      });

      child.emit('close', null, 'SIGTERM');
      await vi.advanceTimersByTimeAsync(11);

      await expect(pending).resolves.toMatchObject({
        status: 'cleanup_failed',
        processIdentity: null,
        treeReaped: false,
        leaked: true,
        reapEvidence: null,
        terminationSignals: ['SIGTERM', 'SIGKILL'],
      });
      expect(signalProcessTree).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it('never signals a reused process group after boot/start identity drift', async () => {
    vi.useFakeTimers();
    const processKill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      const child = Object.assign(new EventEmitter(), {
        pid: 41_044,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdio: [null, null, null],
        kill: vi.fn(() => true),
      });
      let identityReads = 0;
      const runner = createArgvOneShotRunner({
        platform: 'linux',
        spawn: () => child as unknown as ChildProcessWithoutNullStreams,
        identifyProcess: () => {
          identityReads += 1;
          return {
            pid: 41_044,
            pgid: 51_044,
            startToken: identityReads === 1 ? 'boot-a:start-1' : 'boot-b:start-2',
          };
        },
      });
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-signal-identity-drift-'));
      const pending = runner({
        argv: ['/bin/echo', 'not-signalled'],
        cwd,
        allowedCwds: [cwd],
        env: {},
        envAllowlist: [],
        timeoutMs: 1_000,
        killGraceMs: 5,
      });

      child.emit('close', null, 'SIGTERM');
      await vi.advanceTimersByTimeAsync(11);

      await expect(pending).resolves.toMatchObject({
        status: 'cleanup_failed',
        processIdentity: { pgid: 51_044, startToken: 'boot-a:start-1' },
        signalAttempts: [
          { signal: 'SIGTERM', accepted: false },
          { signal: 'SIGKILL', accepted: false },
        ],
      });
      expect(processKill).not.toHaveBeenCalled();
    } finally {
      processKill.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not treat an empty PPID poll as exact descendant containment', async () => {
    vi.useFakeTimers();
    try {
      const child = Object.assign(new EventEmitter(), {
        pid: 41_042,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdio: [null, null, null],
        kill: vi.fn(() => true),
      });
      const enumerateProcesses = vi.fn(() => '');
      const runner = createArgvOneShotRunner({
        spawn: () => child as unknown as ChildProcessWithoutNullStreams,
        identifyProcess: () => ({ pid: 41_042, pgid: 41_042, startToken: 'exact-start' }),
        enumerateProcesses,
        signalProcessTree: () => true,
        platform: 'darwin',
      });
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-ppid-not-proof-'));
      const pending = runner({
        argv: ['/bin/echo', 'done'],
        cwd,
        allowedCwds: [cwd],
        env: {},
        envAllowlist: [],
        timeoutMs: 1_000,
        killGraceMs: 5,
      });

      child.emit('close', 0, null);
      await vi.advanceTimersByTimeAsync(11);

      await expect(pending).resolves.toMatchObject({
        status: 'cleanup_failed',
        exitCode: 0,
        treeReaped: false,
        leaked: true,
        reapEvidence: null,
      });
      expect(enumerateProcesses).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform === 'win32')('returns immutable exact cleanup evidence for a normal descriptor launch', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-exact-receipt-'));
    const executable = fs.realpathSync('/bin/echo');
    const authority = descriptorAuthority(executable, cwd);
    try {
      const result = await createArgvOneShotRunner()(oneShotRequest(
        executable,
        cwd,
        authority,
        [executable, 'receipt'],
      ));

      expect(result).toMatchObject({
        status: 'success',
        stdout: 'receipt\n',
        treeReaped: true,
        leaked: false,
        targetStarted: true,
        noStartEvidence: null,
        reapEvidence: {
          processIdentity: result.processIdentity,
          backend: process.platform === 'darwin' ? 'darwin-fork-sandbox' : 'posix-descendant-tracker',
        },
      });
      expect(result.reapEvidence?.containmentId).toHaveLength(36);
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.isFrozen(result.reapEvidence)).toBe(true);
      expect(Object.isFrozen(result.reapEvidence?.processIdentity)).toBe(true);
      expect(Object.isFrozen(result.launchIdentity)).toBe(true);
      expect(Object.isFrozen(result.launchIdentity?.executable)).toBe(true);
    } finally {
      authority.close();
    }
  });

  it.skipIf(process.platform !== 'darwin')('rejects a mutable-path Mach-O descriptor snapshot with exact cleanup evidence', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-darwin-macho-'));
    const executable = fs.realpathSync('/bin/echo');
    const mutablePath = path.join(cwd, 'echo-copy');
    fs.copyFileSync(executable, mutablePath);
    fs.chmodSync(mutablePath, 0o700);
    const authority = descriptorAuthority(executable, cwd);
    try {
      await expect(createArgvOneShotRunner()(oneShotRequest(
        mutablePath,
        cwd,
        authority,
        [mutablePath, 'must-not-run'],
      ))).resolves.toMatchObject({
        status: 'failed',
        exitCode: 126,
        stdout: '',
        stderr: expect.stringContaining('cannot execute a mutable-path Mach-O descriptor snapshot safely'),
        treeReaped: true,
        leaked: false,
        targetStarted: false,
        noStartEvidence: { reason: 'prestart_failed' },
        reapEvidence: { backend: 'darwin-fork-sandbox' },
      });
    } finally {
      authority.close();
    }
  });

  it.skipIf(process.platform !== 'darwin')('executes the inherited descriptor after the original pathname is swapped', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-darwin-descriptor-'));
    const executable = path.join(cwd, 'command');
    const original = path.join(cwd, 'original');
    fs.writeFileSync(executable, "#!/bin/sh\nprintf 'original-descriptor\\n'\n", { mode: 0o700 });
    const authority = descriptorAuthority(executable, cwd);
    const runner = createArgvOneShotRunner({
      platform: 'darwin',
      spawn: (broker, argv, options) => {
        fs.renameSync(executable, original);
        fs.writeFileSync(executable, "#!/bin/sh\nprintf 'swapped-pathname\\n'\n", { mode: 0o700 });
        return spawn(broker, [...argv], options) as ChildProcessWithoutNullStreams;
      },
    });
    try {
      await expect(runner(oneShotRequest(executable, cwd, authority))).resolves.toMatchObject({
        status: 'success',
        stdout: 'original-descriptor\n',
        treeReaped: true,
        leaked: false,
      });
    } finally {
      authority.close();
    }
  });

  it.skipIf(process.platform !== 'linux')('tracks a fast double-forked setsid descendant to its exact exit', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-double-fork-'));
    const executable = fs.realpathSync('/usr/bin/python3');
    const authority = descriptorAuthority(executable, cwd);
    const program = [
      'import os, time',
      'child = os.fork()',
      'if child == 0:',
      '    os.setsid()',
      '    grandchild = os.fork()',
      '    if grandchild == 0:',
      '        time.sleep(0.1)',
      '        os._exit(0)',
      '    os._exit(0)',
      'os.waitpid(child, 0)',
    ].join('\n');
    const startedAt = Date.now();
    try {
      const result = await createArgvOneShotRunner()(oneShotRequest(
        executable,
        cwd,
        authority,
        [executable, '-I', '-c', program],
      ));

      expect(result).toMatchObject({
        status: 'success',
        treeReaped: true,
        leaked: false,
        reapEvidence: { backend: 'posix-descendant-tracker' },
      });
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(75);
    } finally {
      authority.close();
    }
  });
});
