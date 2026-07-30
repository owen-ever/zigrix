import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { callSupervisorIpc } from '../src/runtime/ipc/client.js';
import { readRoomManifest, StaleLeaseEpochError, writeRoomManifest } from '../src/runtime/rooms/manifest.js';
import { startOrAttachSupervisor } from '../src/runtime/supervisor.js';
import { createRoomWorktree } from '../src/runtime/worktree.js';
import { digestSteerIntent, steerIdFor } from '../src/runtime/steer/journal.js';
import { resolvePaths } from '../src/state/paths.js';
import { acquireDirectoryLock } from '../src/state/task-store.js';

const cleanups: string[] = [];
afterEach(() => { for (const target of cleanups.splice(0)) fs.rmSync(target, { recursive: true, force: true }); });

function setup() {
  const baseDir = fs.mkdtempSync('/tmp/zigrix-supervisor-');
  cleanups.push(baseDir);
  return resolvePaths(zigrixConfigSchema.parse({ ...structuredClone(defaultConfig), paths: {
    baseDir, tasksDir: path.join(baseDir, 'tasks'), evidenceDir: path.join(baseDir, 'evidence'), promptsDir: path.join(baseDir, 'prompts'),
    eventsFile: path.join(baseDir, 'tasks.jsonl'), indexFile: path.join(baseDir, 'index.json'), runsDir: path.join(baseDir, 'runs'), rulesDir: path.join(baseDir, 'rules'),
  } }));
}
function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function repository(baseDir: string): string {
  const repo = path.join(baseDir, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'test@example.invalid']);
  git(repo, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repo, 'README'), 'base\n');
  git(repo, ['add', 'README']);
  git(repo, ['commit', '-m', 'base']);
  return repo;
}

describe('native gateway supervisor', () => {
  it('attaches a second candidate to the current supervisor and rejects a bad IPC token', async () => {
    const paths = setup();
    const leader = await startOrAttachSupervisor(paths);
    const attached = await startOrAttachSupervisor(paths);
    expect(attached.attached).toBe(true);
    await expect(callSupervisorIpc(leader.socketPath, 'incorrect', 'ping')).rejects.toMatchObject({ code: 'unauthorized' });
    await leader.close();
  });

  it('rejects stale room lease writes', () => {
    const paths = setup();
    writeRoomManifest(paths.baseDir, { schemaVersion: 1, roomId: 'room-a', taskId: 'TASK-20260730-001', leaseEpoch: 2 });
    expect(() => writeRoomManifest(paths.baseDir, { schemaVersion: 1, roomId: 'room-a', taskId: 'TASK-20260730-001', leaseEpoch: 1 })).toThrow(StaleLeaseEpochError);
  });

  it('rejects dot-segment room IDs and symlinked ownership manifests', () => {
    const paths = setup();
    expect(() => writeRoomManifest(paths.baseDir, {
      schemaVersion: 1,
      roomId: '..',
      taskId: 'TASK-ESCAPE',
      leaseEpoch: 1,
    })).toThrow(/roomId/i);

    const roomDir = path.join(paths.baseDir, 'rooms', 'room-linked');
    const outsideManifest = path.join(paths.baseDir, 'outside-manifest.json');
    fs.mkdirSync(roomDir, { recursive: true });
    fs.writeFileSync(outsideManifest, JSON.stringify({
      schemaVersion: 1,
      roomId: 'room-linked',
      taskId: 'TASK-LINKED',
      leaseEpoch: 1,
    }));
    fs.symlinkSync(outsideManifest, path.join(roomDir, 'manifest.json'));
    expect(() => readRoomManifest(paths.baseDir, 'room-linked')).toThrow(/unsafe/i);
  });

  it('reclaims a stale leader lock after a child supervisor is forcibly terminated', async () => {
    const paths = setup();
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
      import { defaultConfig } from './src/config/defaults.js';
      import { zigrixConfigSchema } from './src/config/schema.js';
      import { startOrAttachSupervisor } from './src/runtime/supervisor.js';
      import { resolvePaths } from './src/state/paths.js';
      import path from 'node:path';
      const baseDir = process.argv[1];
      const paths = resolvePaths(zigrixConfigSchema.parse({ ...structuredClone(defaultConfig), paths: {
        baseDir, tasksDir: path.join(baseDir, 'tasks'), evidenceDir: path.join(baseDir, 'evidence'), promptsDir: path.join(baseDir, 'prompts'),
        eventsFile: path.join(baseDir, 'tasks.jsonl'), indexFile: path.join(baseDir, 'index.json'), runsDir: path.join(baseDir, 'runs'), rulesDir: path.join(baseDir, 'rules'),
      } }));
      await startOrAttachSupervisor(paths);
      process.stdout.write('ready\\n');
      setInterval(() => {}, 1_000);
    `, paths.baseDir], { stdio: ['ignore', 'pipe', 'inherit'] });
    await once(child.stdout!, 'data');
    child.kill('SIGKILL');
    await once(child, 'exit');

    const supervisor = await startOrAttachSupervisor(paths);
    expect(supervisor.attached).toBe(false);
    await supervisor.close();
  });

  it('converges simultaneous candidates on one leader and one IPC attachment', async () => {
    const paths = setup();
    const candidates = await Promise.all([startOrAttachSupervisor(paths), startOrAttachSupervisor(paths)]);
    expect(candidates.filter((candidate) => !candidate.attached)).toHaveLength(1);
    expect(candidates.filter((candidate) => candidate.attached)).toHaveLength(1);
    await Promise.all(candidates.map((candidate) => candidate.close()));
  });

  it('adopts room leases in order and reports manifest worktree presence', async () => {
    const paths = setup();
    writeRoomManifest(paths.baseDir, {
      schemaVersion: 1,
      roomId: 'room-adopt',
      taskId: 'TASK-20260730-ADOPT',
      leaseEpoch: 1,
      child: { pid: process.pid, pidStartTime: 'stale-process-identity' },
      worktree: { path: '/tmp/orphaned-worktree' },
    });

    const supervisor = await startOrAttachSupervisor(paths);
    expect(supervisor.adoption).toEqual([{
      roomId: 'room-adopt',
      leaseEpoch: 2,
      child: 'orphaned',
      journal: 'no_journal',
      worktree: 'worktree_present',
    }]);
    expect(readRoomManifest(paths.baseDir, 'room-adopt')?.leaseEpoch).toBe(2);
    await supervisor.close();
  });
  it('reports a real linked room worktree as present rather than orphaned', async () => {
    const paths = setup();
    const repo = repository(paths.baseDir);
    const handoff = createRoomWorktree({ repoPath: repo, taskId: 'TASK-20260730-LINKED', roomId: 'room-linked' });
    writeRoomManifest(paths.baseDir, {
      schemaVersion: 1,
      roomId: 'room-linked',
      taskId: 'TASK-20260730-LINKED',
      leaseEpoch: 1,
      ...handoff,
    });

    const supervisor = await startOrAttachSupervisor(paths);
    expect(supervisor.adoption).toEqual([expect.objectContaining({
      roomId: 'room-linked',
      worktree: 'worktree_present',
    })]);
    await supervisor.close();
  });

  it('reconciles W2 sending records to delivery_unknown before adopting with a lease bump', async () => {
    const paths = setup();
    writeRoomManifest(paths.baseDir, {
      schemaVersion: 1,
      roomId: 'room-journal',
      taskId: 'TASK-20260730-JOURNAL',
      leaseEpoch: 1,
    });
    const journalPath = path.join(paths.baseDir, 'rooms', 'room-journal', 'steer', 'journal.jsonl');
    fs.mkdirSync(path.dirname(journalPath), { recursive: true });
    const intent = {
      schemaVersion: 1, roomId: 'room-journal', seq: 1, steerId: steerIdFor('room-journal', 'recovered'),
      leaseEpoch: 1, recipient: 'codex:worker', actor: 'system', phase: 'intent_durable', at: '2026-07-30T00:00:00.000Z',
      idempotencyKey: 'recovered',
      // A real content digest: a placeholder would only exercise the parser's fail-open path.
      digest: digestSteerIntent({ recipient: 'codex:worker', kind: 'interrupt', payload: {}, turnId: undefined }),
      kind: 'interrupt', payload: {},
    };
    const sending = { ...intent, seq: 2, phase: 'sending', attempt: 1, attemptId: 'attempt-1', startedAt: '2026-07-30T00:00:00.000Z' };
    fs.writeFileSync(journalPath, `${JSON.stringify(intent)}\n${JSON.stringify(sending)}\n`);

    const supervisor = await startOrAttachSupervisor(paths);
    expect(supervisor.adoption[0]?.journal).toBe('reconciled');
    expect(readRoomManifest(paths.baseDir, 'room-journal')?.leaseEpoch).toBe(2);
    expect(fs.readFileSync(journalPath, 'utf8')).toContain('"phase":"delivery_unknown"');
    expect(fs.readFileSync(journalPath, 'utf8')).toContain('"actor":"system"');
    await supervisor.close();
  });
  it('preserves a live leader socket and reclaims it only after leader ownership is released', async () => {
    const paths = setup();
    const runtimeDir = path.join(paths.baseDir, 'runtime');
    const socketPath = path.join(runtimeDir, 'supervisor.sock');
    fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    const socketOwner = spawn(process.execPath, ['--input-type=module', '--eval', `
      import net from 'node:net';
      const server = net.createServer((socket) => socket.destroy());
      server.listen(process.argv[1], () => process.stdout.write('ready\\n'));
      setInterval(() => {}, 1_000);
    `, socketPath], { stdio: ['ignore', 'pipe', 'inherit'] });
    await once(socketOwner.stdout!, 'data');
    expect(fs.lstatSync(socketPath).isSocket()).toBe(true);

    const leaderLock = acquireDirectoryLock(
      path.join(paths.baseDir, '.locks', 'supervisor-leader.lock'),
      'test-live-supervisor',
    );
    await expect(startOrAttachSupervisor(paths)).rejects.toThrow('live but unhealthy');
    expect(fs.lstatSync(socketPath).isSocket()).toBe(true);

    leaderLock.release();
    socketOwner.kill('SIGKILL');
    await once(socketOwner, 'exit');
    const supervisor = await startOrAttachSupervisor(paths);
    expect(supervisor.attached).toBe(false);
    await supervisor.close();
  });

  it('rejects a malformed fake socket without deleting the live endpoint', async () => {
    const paths = setup();
    const runtimeDir = path.join(paths.baseDir, 'runtime');
    const socketPath = path.join(runtimeDir, 'supervisor.sock');
    fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    const fake = net.createServer((socket) => {
      socket.setEncoding('utf8');
      socket.once('data', (chunk) => {
        const request = JSON.parse(String(chunk).split('\n')[0]!) as { id: string };
        socket.end(`${JSON.stringify({ id: request.id, ok: 1, result: { status: 'ok' } })}\n`);
      });
    });
    await new Promise<void>((resolve, reject) => {
      fake.once('error', reject);
      fake.listen(socketPath, resolve);
    });
    try {
      await expect(startOrAttachSupervisor(paths)).rejects.toThrow('live but unhealthy');
      expect(fs.lstatSync(socketPath).isSocket()).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) => fake.close((error) => error ? reject(error) : resolve()));
    }
  });
  it('routes an attached golden-path request through the leader IPC owner', async () => {
    const paths = setup();
    const fakeCodex = path.join(paths.baseDir, 'fake-codex-app-server.mjs');
    fs.writeFileSync(fakeCodex, `
      import readline from 'node:readline';
      let nextThread = 0;
      const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
      const lines = readline.createInterface({ input: process.stdin });
      lines.on('line', (line) => {
        const request = JSON.parse(line);
        if (request.method === 'initialized') return;
        if (request.method === 'initialize') return send({ id: request.id, result: { protocolVersion: '1' } });
        if (request.method === 'account/read') return send({ id: request.id, result: { account: { type: 'chatgpt' } } });
        if (request.method === 'thread/start') return send({ id: request.id, result: { thread: { id: 'thread-' + (++nextThread) } } });
        if (request.method === 'turn/start') {
          const threadId = request.params.threadId;
          send({ id: request.id, result: { turn: { id: 'turn-1' } } });
          send({ method: 'item/agentMessage/delta', params: { threadId, turnId: 'turn-1', itemId: 'message-1', delta: 'done' } });
          send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn-1', status: 'completed' } } });
        }
      });
    `);

    const leader = await startOrAttachSupervisor(paths);
    const attached = await startOrAttachSupervisor(paths);
    expect(attached.attached).toBe(true);
    const result = await attached.runGoldenPath({
      title: 'IPC-owned golden path',
      description: 'Leader owns the provider child and lifecycle',
      projectDir: paths.baseDir,
      workerPrompt: 'Reply done.',
      taskId: 'TASK-20260730-IPC-GOLDEN',
      roomId: 'ipc-golden-room',
      codex: { command: process.execPath, args: [fakeCodex], timeoutMs: 5_000 },
    });
    expect(result).toMatchObject({ ok: true, taskStatus: 'REPORTED', sessionCount: 2 });
    expect(result.events.at(-1)?.phase).toBe('TASK_REPORTED');
    await attached.close();
    await leader.close();
  });

  it('executes an attached request in the elected leader process', async () => {
    const paths = setup();
    const providerLog = path.join(paths.baseDir, 'provider-owner.jsonl');
    const fakeCodex = path.join(paths.baseDir, 'fake-codex-owner.mjs');
    fs.writeFileSync(fakeCodex, `
      import fs from 'node:fs';
      import readline from 'node:readline';
      let nextThread = 0;
      const log = ${JSON.stringify(providerLog)};
      const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
      const lines = readline.createInterface({ input: process.stdin });
      lines.on('line', (line) => {
        const request = JSON.parse(line);
        fs.appendFileSync(log, JSON.stringify({ parentPid: process.ppid, method: request.method }) + '\\n');
        if (request.method === 'initialized') return;
        if (request.method === 'initialize') return send({ id: request.id, result: {} });
        if (request.method === 'account/read') return send({ id: request.id, result: { account: { type: 'chatgpt' } } });
        if (request.method === 'thread/start') return send({ id: request.id, result: { thread: { id: 'owned-thread-' + (++nextThread) } } });
        if (request.method === 'turn/start') {
          const threadId = request.params.threadId;
          send({ id: request.id, result: { turn: { id: 'owned-turn' } } });
          send({ method: 'turn/completed', params: { threadId, turn: { id: 'owned-turn', status: 'completed' } } });
        }
      });
    `);
    const leaderProcess = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
      import path from 'node:path';
      import { defaultConfig } from './src/config/defaults.js';
      import { zigrixConfigSchema } from './src/config/schema.js';
      import { startOrAttachSupervisor } from './src/runtime/supervisor.js';
      import { resolvePaths } from './src/state/paths.js';
      const baseDir = process.argv[1];
      const paths = resolvePaths(zigrixConfigSchema.parse({ ...structuredClone(defaultConfig), paths: {
        baseDir, tasksDir: path.join(baseDir, 'tasks'), evidenceDir: path.join(baseDir, 'evidence'), promptsDir: path.join(baseDir, 'prompts'),
        eventsFile: path.join(baseDir, 'tasks.jsonl'), indexFile: path.join(baseDir, 'index.json'), runsDir: path.join(baseDir, 'runs'), rulesDir: path.join(baseDir, 'rules'),
      } }));
      const supervisor = await startOrAttachSupervisor(paths);
      process.stdout.write(JSON.stringify({ pid: process.pid, attached: supervisor.attached }) + '\\n');
      setInterval(() => {}, 1_000);
    `, paths.baseDir], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });

    try {
      const ready = await Promise.race([
        once(leaderProcess.stdout!, 'data').then(([chunk]) => JSON.parse(String(chunk)) as { pid: number; attached: boolean }),
        once(leaderProcess, 'error').then(([error]) => { throw error; }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('leader readiness timed out')), 10_000)),
      ]);
      expect(ready).toEqual({ pid: leaderProcess.pid, attached: false });

      const attached = await startOrAttachSupervisor(paths);
      expect(attached.attached).toBe(true);
      try {
        const result = await attached.runGoldenPath({
          title: 'Cross-process IPC golden path',
          description: 'Provider child must belong to the elected leader',
          projectDir: paths.baseDir,
          workerPrompt: 'Reply done.',
          taskId: 'TASK-20260730-CROSS-PROCESS',
          roomId: 'cross-process-room',
          codex: { command: process.execPath, args: [fakeCodex], timeoutMs: 5_000 },
        });
        expect(result).toMatchObject({ ok: true, taskStatus: 'REPORTED', sessionCount: 2 });
      } finally {
        await attached.close();
      }

      const providerRows = fs.readFileSync(providerLog, 'utf8').trim().split('\n')
        .map((line) => JSON.parse(line) as { parentPid: number; method: string });
      expect([...new Set(providerRows.map((row) => row.parentPid))]).toEqual([leaderProcess.pid]);
      expect(providerRows.filter((row) => row.method === 'thread/start')).toHaveLength(2);
      expect(providerRows.filter((row) => row.method === 'turn/start')).toHaveLength(1);
    } finally {
      if (leaderProcess.exitCode === null) leaderProcess.kill('SIGKILL');
      if (leaderProcess.exitCode === null) await once(leaderProcess, 'exit');
    }
  });
  it('releases leadership when fenced socket cleanup fails', async () => {
    const paths = setup();
    const supervisor = await startOrAttachSupervisor(paths);
    const originalLstat = fs.lstatSync;
    const lstat = vi.spyOn(fs, 'lstatSync').mockImplementation((target) => {
      if (path.resolve(String(target)) === path.resolve(supervisor.socketPath)) {
        throw new Error('injected socket identity failure');
      }
      return originalLstat(target);
    });

    try {
      await expect(supervisor.close()).rejects.toThrow('injected socket identity failure');
    } finally {
      lstat.mockRestore();
    }

    const restarted = await startOrAttachSupervisor(paths);
    expect(restarted.attached).toBe(false);
    await restarted.close();
  });
  it('creates private runtime artifacts', async () => {
    const paths = setup();
    const supervisor = await startOrAttachSupervisor(paths);
    const runtimeDir = path.join(paths.baseDir, 'runtime');
    expect(fs.statSync(runtimeDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(supervisor.socketPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(supervisor.tokenPath).mode & 0o777).toBe(0o600);
    await supervisor.close();
  });
});
