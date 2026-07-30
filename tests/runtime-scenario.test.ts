import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { afterEach, describe, expect, it } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { runScenarioC, type ScenarioRoomAdapterFactory } from '../src/runtime/scenario.js';
import { createRoomSessionRegistry } from '../src/runtime/rooms/registry.js';
import { projectRoom } from '../src/runtime/rooms/projection.js';
import { RoomScheduler } from '../src/runtime/scheduler.js';
import { createSupervisorRecovery } from '../src/runtime/supervisor.js';
import { repositoryDetails } from '../src/runtime/worktree.js';
import type { WorkerAssignment, WorkerResult, WorkerSession } from '../src/runtime/types.js';
import { listOperationalRequests } from '../src/state/task-commands.js';
import { readRoomEvents } from '../src/state/room-events.js';
import { resolvePaths } from '../src/state/paths.js';

const cleanups: string[] = [];
afterEach(() => { for (const target of cleanups.splice(0)) fs.rmSync(target, { recursive: true, force: true }); });
const git = (cwd: string, args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

function setup() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-scenario-'));
  cleanups.push(baseDir);
  const repo = path.join(baseDir, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init']); git(repo, ['config', 'user.email', 'test@example.com']); git(repo, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'scenario\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'initial']);
  const config = zigrixConfigSchema.parse({ ...structuredClone(defaultConfig), paths: {
    baseDir, tasksDir: path.join(baseDir, 'tasks'), evidenceDir: path.join(baseDir, 'evidence'), promptsDir: path.join(baseDir, 'prompts'),
    eventsFile: path.join(baseDir, 'tasks.jsonl'), indexFile: path.join(baseDir, 'index.json'), runsDir: path.join(baseDir, 'runs'), rulesDir: path.join(baseDir, 'rules'),
  } });
  return { paths: resolvePaths(config), repo };
}

class FakeAdapter {
  sessionCount = 0;
  readonly assignments: WorkerAssignment[] = [];
  readonly delivered: unknown[] = [];
  constructor(readonly failure?: { stage: 'spawn' | 'await'; reason: 'provider_auth' | 'provider_quota' }) {}
  async start() { }
  async openOrchestratorSession(): Promise<WorkerSession> { this.sessionCount++; return { sessionKey: 'fake:orchestrator', sessionId: 'orchestrator', runId: 'orchestrator' }; }
  async spawnWorker(assignment: WorkerAssignment): Promise<WorkerSession> {
    this.assignments.push(assignment);
    if (this.failure?.stage === 'spawn') throw Object.assign(new Error(this.failure.reason === 'provider_quota' ? 'rate limit exceeded' : 'not authenticated'), { code: this.failure.reason === 'provider_quota' ? 'provider_error' : this.failure.reason });
    this.sessionCount++;
    return { sessionKey: 'fake:worker', sessionId: 'worker', runId: 'worker' };
  }
  async awaitUnitResult(assignment: WorkerAssignment, _session: WorkerSession): Promise<WorkerResult> {
    if (this.failure?.stage === 'await') throw Object.assign(new Error(this.failure.reason === 'provider_quota' ? 'quota exceeded' : 'not authenticated'), { code: this.failure.reason === 'provider_quota' ? 'provider_error' : this.failure.reason });
    return { payload: { agentId: assignment.agentId, evidence: { summary: 'done' } } };
  }
  async steer(request: unknown) { this.delivered.push(request); return { acknowledged: true, consumed: true }; }
  async interrupt(session: WorkerSession) { this.delivered.push({ interrupt: session.sessionId }); return { acknowledged: true, consumed: true }; }
  close() {}
}
class RejectingCloseAdapter extends FakeAdapter {
  override async close(): Promise<void> {
    throw new Error('close failed');
  }
}


function options(repoPath: string, adapterFactory: ScenarioRoomAdapterFactory) {
  return { title: 'Scenario C', description: 'parallel rooms', workerPrompt: 'complete the unit', repoPath, adapterFactory };
}

describe('runtime scenario C', () => {
  it('runs independent worktrees through scheduler admission and persists provenance', async () => {
    const { paths, repo } = setup();
    const scheduler = new RoomScheduler({ globalCap: 1, perRoomCap: 1 });
    const sessions = createRoomSessionRegistry();
    const adapters: FakeAdapter[] = [];
    const result = await runScenarioC(paths, options(repo, () => { const adapter = new FakeAdapter(); adapters.push(adapter); return adapter; }), {
      supervisor: { scheduler, sessions, recovery: createSupervisorRecovery(paths) },
    });
    expect(result.ok).toBe(true);
    expect(result.rooms.map((room) => room.taskStatus)).toEqual(['REPORTED', 'REPORTED']);
    expect(result.rooms[0]!.provenance!.worktreePath).not.toBe(result.rooms[1]!.provenance!.worktreePath);
    expect(result.rooms.every((room) => fs.readFileSync(path.join(paths.evidenceDir, room.taskId, '_report.md'), 'utf8').includes('## Provenance'))).toBe(true);
    expect(git(repo, ['status', '--porcelain'])).toBe('');
    expect(scheduler.list().every((session) => session.state === 'COMPLETED')).toBe(true);
    expect(result.rooms.every((room) => sessions.recipients(room.roomId).length === 0)).toBe(true);
    expect(adapters.every((adapter) => adapter.assignments[0]!.projectDir.includes('.zigrix-worktrees'))).toBe(true);
  });

  it('blocks only an auth-failed room and emits ROOM_BLOCKED', async () => {
    const { paths, repo } = setup();
    const scheduler = new RoomScheduler();
    const sessions = createRoomSessionRegistry();
    const result = await runScenarioC(paths, options(repo, ({ provider }) => new FakeAdapter(provider === 'codex' ? { stage: 'spawn', reason: 'provider_auth' } : undefined)), {
      supervisor: { scheduler, sessions, recovery: createSupervisorRecovery(paths) },
    });
    const failed = result.rooms.find((room) => room.error?.code === 'provider_auth')!;
    const succeeded = result.rooms.find((room) => room.taskStatus === 'REPORTED')!;
    expect(succeeded).toBeDefined();
    expect(scheduler.list(failed.roomId).some((session) => session.state === 'BLOCKED')).toBe(true);
    expect(readRoomEvents(paths.baseDir, failed.roomId)).toContainEqual(expect.objectContaining({
      phase: 'ROOM_BLOCKED', payload: { stage: 'worker_spawn', reason: 'provider_auth', provider: 'codex' },
    }));
    expect(listOperationalRequests(paths, failed.taskId).some((request) =>
      request.reason === 'provider_auth' && request.provider === 'codex' && request.resolvedAt === undefined,
    )).toBe(true);
    const projected = projectRoom(paths.baseDir, failed.roomId)!;
    expect(projected.blocked).toEqual({ stage: 'worker_spawn', reason: 'provider_auth', provider: 'codex' });
    expect(projected.events.every((event) => !('payload' in event))).toBe(true);
  });
  it('returns both room outcomes when one adapter close rejects', async () => {
    const { paths, repo } = setup();
    const scheduler = new RoomScheduler();
    const sessions = createRoomSessionRegistry();
    const result = await runScenarioC(paths, options(repo, ({ provider }) =>
      provider === 'codex' ? new RejectingCloseAdapter() : new FakeAdapter(),
    ), { supervisor: { scheduler, sessions, recovery: createSupervisorRecovery(paths) } });

    const failed = result.rooms.find((room) => room.error?.stage.includes('adapter_close: close failed'))!;
    const succeeded = result.rooms.find((room) => room.error === undefined)!;
    expect(result.ok).toBe(false);
    expect(failed.error).toEqual({ code: 'runtime_failed', stage: 'adapter_close: close failed' });
    expect(succeeded.taskStatus).toBe('REPORTED');
    expect(scheduler.list().every((session) => session.state === 'COMPLETED')).toBe(true);
    expect(result.rooms.every((room) => sessions.recipients(room.roomId).length === 0)).toBe(true);
  });
  it('renders a corrupt room directory name as one terminal line', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-scenario-cli-'));
    cleanups.push(home);
    const baseDir = path.join(home, '.zigrix');
    const config = zigrixConfigSchema.parse({ ...structuredClone(defaultConfig), paths: {
      baseDir, tasksDir: path.join(baseDir, 'tasks'), evidenceDir: path.join(baseDir, 'evidence'), promptsDir: path.join(baseDir, 'prompts'),
      eventsFile: path.join(baseDir, 'tasks.jsonl'), indexFile: path.join(baseDir, 'index.json'), runsDir: path.join(baseDir, 'runs'), rulesDir: path.join(baseDir, 'rules'),
    } });
    fs.mkdirSync(baseDir, { recursive: true });
    fs.writeFileSync(path.join(baseDir, 'zigrix.config.json'), JSON.stringify(config));
    fs.mkdirSync(path.join(baseDir, 'rooms', 'room-\n\u001b[2J'), { recursive: true });
    fs.writeFileSync(path.join(baseDir, 'rooms', 'room-\n\u001b[2J', 'manifest.json'), '{invalid');
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts', 'runtime', 'rooms'], {
      cwd: process.cwd(), encoding: 'utf8', env: { ...process.env, HOME: home, ZIGRIX_HOME: home },
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('room-[2J\t-\tUNKNOWN\tlease=null\tsessions=0\t-\n');
    expect(result.stdout).not.toContain('\u001b');
  });
  it.each([
    ['spawn', 'provider_auth'],
    ['spawn', 'provider_quota'],
    ['await', 'provider_auth'],
    ['await', 'provider_quota'],
  ] as const)('blocks only the failed room for %s %s', async (stage, reason) => {
    const { paths, repo } = setup();
    const scheduler = new RoomScheduler();
    const sessions = createRoomSessionRegistry();
    const result = await runScenarioC(paths, options(repo, ({ provider }) => new FakeAdapter(provider === 'codex' ? { stage, reason } : undefined)), {
      supervisor: { scheduler, sessions, recovery: createSupervisorRecovery(paths) },
    });
    const failed = result.rooms.find((room) => room.error?.code === reason)!;
    expect(failed.error).toEqual({ code: reason, stage: stage === 'spawn' ? 'worker_spawn' : 'worker_await' });
    expect(result.rooms.find((room) => room.roomId !== failed.roomId)?.taskStatus).toBe('REPORTED');
    expect(scheduler.list(failed.roomId).some((session) => session.state === 'BLOCKED' && session.blockReason === reason)).toBe(true);
    expect(readRoomEvents(paths.baseDir, failed.roomId)).toContainEqual(expect.objectContaining({
      phase: 'ROOM_BLOCKED', payload: { stage: stage === 'spawn' ? 'worker_spawn' : 'worker_await', reason, provider: 'codex' },
    }));
    expect(listOperationalRequests(paths, failed.taskId).some((request) =>
      request.reason === reason && request.provider === 'codex' && request.resolvedAt === undefined,
    )).toBe(true);
  });
  it('resolves the configured repository default base ref through the real room-creation path', async () => {
    const { paths, repo } = setup();
    // A release branch that is deliberately NOT the caller's checked-out branch.
    git(repo, ['checkout', '-q', '-b', 'release']);
    fs.writeFileSync(path.join(repo, 'RELEASE.md'), 'release\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'release base']);
    const releaseSha = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['checkout', '-q', '-']);
    expect(git(repo, ['rev-parse', 'HEAD'])).not.toBe(releaseSha);

    const identity = repositoryDetails(repo).identity;
    const result = await runScenarioC(paths, {
      ...options(repo, () => new FakeAdapter()),
      repositories: { [identity]: { defaultBaseRef: 'release' } },
    }, { supervisor: { scheduler: new RoomScheduler(), sessions: createRoomSessionRegistry(), recovery: createSupervisorRecovery(paths) } });

    expect(result.ok).toBe(true);
    for (const room of result.rooms) {
      expect(room.provenance?.baseSha).toBe(releaseSha);
      const manifest = JSON.parse(fs.readFileSync(path.join(paths.baseDir, 'rooms', room.roomId, 'manifest.json'), 'utf8')) as { base: { sha: string; ref?: string } };
      expect(manifest.base.sha).toBe(releaseSha);
      expect(manifest.base.ref).toBe('release');
    }
  });

  it('creates no room artifacts when the configured default base ref does not resolve', async () => {
    const { paths, repo } = setup();
    const identity = repositoryDetails(repo).identity;
    const result = await runScenarioC(paths, {
      ...options(repo, () => new FakeAdapter()),
      repositories: { [identity]: { defaultBaseRef: 'no-such-ref' } },
    }, { supervisor: { scheduler: new RoomScheduler(), sessions: createRoomSessionRegistry(), recovery: createSupervisorRecovery(paths) } });

    expect(result.ok).toBe(false);
    expect(result.rooms.every((room) => room.provenance === null)).toBe(true);
    expect(fs.existsSync(path.join(paths.baseDir, 'rooms'))).toBe(false);
  });
  it('routes interrupt steering to the adapter interrupt transport rather than steer', async () => {
    const { paths, repo } = setup();
    const scheduler = new RoomScheduler();
    const inner = createRoomSessionRegistry();
    const captured: Array<{ recipient: string; provider: Parameters<typeof inner.register>[0]['provider'] }> = [];
    const sessions: typeof inner = {
      register(record) { captured.push({ recipient: record.recipient, provider: record.provider }); return inner.register(record); },
      providerFor: (input) => inner.providerFor(input),
      recipients: (roomId) => inner.recipients(roomId),
    };
    const adapters: FakeAdapter[] = [];
    await runScenarioC(paths, options(repo, () => { const adapter = new FakeAdapter(); adapters.push(adapter); return adapter; }), {
      supervisor: { scheduler, sessions, recovery: createSupervisorRecovery(paths) },
    });

    const workerProvider = captured.find((entry) => entry.recipient.endsWith(':worker'))!.provider;
    await expect(workerProvider({ roomId: 'r', steerId: 's', transport: 'codex', kind: 'interrupt', payload: { text: 'stop' }, attempt: 1, attemptId: 'a' }))
      .resolves.toEqual({ acknowledged: true, consumed: true });
    expect(adapters.flatMap((adapter) => adapter.delivered)).toContainEqual({ interrupt: 'worker' });
  });
});
