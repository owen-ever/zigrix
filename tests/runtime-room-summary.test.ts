import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { callSupervisorIpc } from '../src/runtime/ipc/client.js';
import { writeRoomManifest } from '../src/runtime/rooms/manifest.js';
import { appendSteerJournal, digestSteerIntent, readSteerJournal, steerIdFor } from '../src/runtime/steer/journal.js';
import { attachSupervisorIfRunning, probeSupervisor, readRoomSummary, startOrAttachSupervisor } from '../src/runtime/supervisor.js';
import { appendRoomEvent, ensureRoomCreated } from '../src/state/room-events.js';
import { resolvePaths } from '../src/state/paths.js';

const cleanups: string[] = [];
afterEach(() => { for (const target of cleanups.splice(0)) fs.rmSync(target, { recursive: true, force: true }); });

function setup() {
  const baseDir = fs.mkdtempSync('/tmp/zigrix-room-summary-');
  cleanups.push(baseDir);
  return resolvePaths(zigrixConfigSchema.parse({ ...structuredClone(defaultConfig), paths: {
    baseDir, tasksDir: path.join(baseDir, 'tasks'), evidenceDir: path.join(baseDir, 'evidence'), promptsDir: path.join(baseDir, 'prompts'),
    eventsFile: path.join(baseDir, 'tasks.jsonl'), indexFile: path.join(baseDir, 'index.json'), runsDir: path.join(baseDir, 'runs'), rulesDir: path.join(baseDir, 'rules'),
  } }));
}

function createRoom(baseDir: string, roomId: string, taskId: string, worktree = false) {
  writeRoomManifest(baseDir, {
    schemaVersion: 1, roomId, taskId, leaseEpoch: 1,
    ...(worktree ? {
      base: { sha: 'a'.repeat(40) },
      worktree: { path: `/tmp/${roomId}`, branch: `zigrix/${roomId}`, createdAt: '2026-01-01T00:00:00.000Z' },
    } : {}),
  });
  ensureRoomCreated(baseDir, { schemaVersion: 1, roomId, taskId, leaseEpoch: 1 }, { project: 'redacted', writerLease: 'writer' });
}

function directoryBytes(baseDir: string): Map<string, string | Buffer> {
  const result = new Map<string, string | Buffer>();
  const visit = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      const relative = path.relative(baseDir, target);
      if (entry.isDirectory()) {
        result.set(relative, 'directory');
        visit(target);
      } else if (entry.isFile()) {
        result.set(relative, fs.readFileSync(target));
      } else {
        result.set(relative, entry.isSymbolicLink() ? 'symlink' : 'other');
      }
    }
  };
  visit(baseDir);
  return result;
}

describe('room.list summary', () => {
  it('isolates corrupt manifests, returns bounded cross-task rows, and is read-only', async () => {
    const paths = setup();
    const supervisor = await startOrAttachSupervisor(paths);
    createRoom(paths.baseDir, 'room-a', 'TASK-A', true);
    createRoom(paths.baseDir, 'room-b', 'TASK-B');
    appendRoomEvent(paths.baseDir, {
      roomId: 'room-a', taskId: 'TASK-A', leaseEpoch: 1, phase: 'ROOM_BLOCKED',
      payload: { reason: 'provider_auth', stage: 'worker', provider: 'codex' },
    });
    supervisor.sessions!.register({ roomId: 'room-a', taskId: 'TASK-A', recipient: 'codex:worker-a', provider: async () => ({ acknowledged: true }) });
    fs.mkdirSync(path.join(paths.baseDir, 'rooms', 'room-corrupt'));
    fs.writeFileSync(path.join(paths.baseDir, 'rooms', 'room-corrupt', 'manifest.json'), '{');
    const before = directoryBytes(paths.baseDir);
    const token = fs.readFileSync(supervisor.tokenPath, 'utf8').trim();

    const crossTask = await callSupervisorIpc(supervisor.socketPath, token, 'room.list', { limit: 10 }) as {
      generatedAt: string; truncated: boolean; rows: Array<Record<string, unknown>>;
    };
    expect(crossTask).toMatchObject({ truncated: false });
    expect(crossTask.generatedAt).toEqual(expect.any(String));
    expect(crossTask.rows.map((row) => row.roomId)).toEqual(['room-a', 'room-b', 'room-corrupt']);
    expect(crossTask.rows[0]).toMatchObject({
      taskId: 'TASK-A', eventCount: 2, steerCount: 0, taskStatus: 'UNKNOWN',
      worktree: { path: '/tmp/room-a', branch: 'zigrix/room-a', baseSha: 'a'.repeat(40) },
      sessions: [{ recipient: 'codex:worker-a', provider: 'codex', state: 'RUNNING' }],
      blocked: { reason: 'provider_auth', stage: 'worker', provider: 'codex' },
      lastPhase: 'ROOM_BLOCKED',
    });
    expect(crossTask.rows[2]).toMatchObject({ roomId: 'room-corrupt', diagnostic: 'manifest_invalid' });
    expect(directoryBytes(paths.baseDir)).toEqual(before);

    const filtered = await callSupervisorIpc(supervisor.socketPath, token, 'room.list', { taskId: 'TASK-A' }) as { rows: Array<{ roomId: string }>; truncated: boolean };
    expect(filtered).toMatchObject({ truncated: true });
    expect(filtered.rows.map((row) => row.roomId)).toEqual(['room-a']);
    const bounded = await callSupervisorIpc(supervisor.socketPath, token, 'room.list', { limit: 1 }) as { rows: unknown[]; truncated: boolean };
    expect(bounded.rows).toHaveLength(1);
    expect(bounded.truncated).toBe(true);
    await expect(callSupervisorIpc(supervisor.socketPath, token, 'room.list', { taskId: 'MISSING' })).resolves.toMatchObject({ rows: [], truncated: true });
    await supervisor.close();
  });
  it('classifies invalid nested manifest fields as manifest_invalid', async () => {
    const paths = setup();
    const supervisor = await startOrAttachSupervisor(paths);
    const roomDir = path.join(paths.baseDir, 'rooms', 'room-invalid-repo');
    fs.mkdirSync(roomDir, { recursive: true });
    fs.writeFileSync(path.join(roomDir, 'manifest.json'), JSON.stringify({
      schemaVersion: 1,
      roomId: 'room-invalid-repo',
      taskId: 'TASK-A',
      leaseEpoch: 1,
      repo: { commonDir: '/tmp/repository', identity: 'invalid' },
    }));

    const result = await callSupervisorIpc(
      supervisor.socketPath,
      fs.readFileSync(supervisor.tokenPath, 'utf8').trim(),
      'room.list',
      { limit: 10 },
    ) as { rows: Array<Record<string, unknown>> };

    expect(result.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ roomId: 'room-invalid-repo', diagnostic: 'manifest_invalid' }),
    ]));
    await supervisor.close();
  });
  it('bounds oversized rows and classifies unreadable event logs', () => {
    const paths = setup();
    createRoom(paths.baseDir, 'room-readable', 'TASK-A');
    createRoom(paths.baseDir, 'room-unreadable', 'TASK-A');
    fs.rmSync(path.join(paths.baseDir, 'rooms', 'room-unreadable', 'events.jsonl'));
    fs.mkdirSync(path.join(paths.baseDir, 'rooms', 'room-unreadable', 'events.jsonl'));
    writeRoomManifest(paths.baseDir, {
      schemaVersion: 1, roomId: 'room-oversized', taskId: 'TASK-B', leaseEpoch: 1,
      base: { sha: 'a'.repeat(40) },
      worktree: { path: 'x'.repeat(200_000), branch: 'y'.repeat(200_000), createdAt: '2026-01-01T00:00:00.000Z' },
    });

    const summary = readRoomSummary(paths, { limit: 10 });
    expect(summary.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ roomId: 'room-unreadable', diagnostic: 'room_read_failed' }),
    ]));
    const oversized = summary.rows.find((row) => row.roomId === 'room-oversized')!;
    expect(Buffer.byteLength(JSON.stringify(oversized), 'utf8')).toBeLessThan(64 * 1024);
    expect(oversized.worktree?.path).toHaveLength(4_096);
    expect(readRoomSummary(paths, { taskId: 'TASK-A', limit: 10 }).rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ roomId: 'room-readable' }),
      expect.objectContaining({ roomId: 'room-unreadable', diagnostic: 'room_read_failed' }),
    ]));
  });
  it('does not read logs or manifests for rooms beyond the selected limit', () => {
    const paths = setup();
    createRoom(paths.baseDir, 'room-a', 'TASK-A');
    createRoom(paths.baseDir, 'room-z', 'TASK-Z');
    fs.writeFileSync(path.join(paths.baseDir, 'rooms', 'room-z', 'events.jsonl'), Buffer.alloc(300 * 1024));
    const manifestPath = path.join(paths.baseDir, 'rooms', 'room-z', 'manifest.json');
    const entries = fs.readdirSync(path.join(paths.baseDir, 'rooms'), { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name));
    const directory = fs.opendirSync(path.join(paths.baseDir, 'rooms'), { bufferSize: 1 });
    const readSync = vi.spyOn(directory, 'readSync').mockImplementation(() => entries.shift() ?? null);
    const opendirSync = vi.spyOn(fs, 'opendirSync').mockReturnValue(directory);
    const readFileSync = vi.spyOn(fs, 'readFileSync');

    try {
      const summary = readRoomSummary(paths, { limit: 1 });

      expect(summary).toMatchObject({ rows: [expect.objectContaining({ roomId: 'room-a' })], truncated: true });
      expect(readFileSync.mock.calls.some(([filename]) => filename === manifestPath)).toBe(false);
    } finally {
      readFileSync.mockRestore();
      opendirSync.mockRestore();
      readSync.mockRestore();
    }
  });
  it('stops room-list discovery after the scan budget plus one entry', () => {
    const paths = setup();
    createRoom(paths.baseDir, 'room-a', 'TASK-A');
    createRoom(paths.baseDir, 'room-z', 'TASK-A');
    const entries = fs.readdirSync(path.join(paths.baseDir, 'rooms'), { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name));
    const directory = fs.opendirSync(path.join(paths.baseDir, 'rooms'), { bufferSize: 1 });
    const readSync = vi.spyOn(directory, 'readSync').mockImplementation(() => entries.shift() ?? null);
    const opendirSync = vi.spyOn(fs, 'opendirSync').mockReturnValue(directory);

    try {
      expect(readRoomSummary(paths, { limit: 1 })).toMatchObject({
        rows: [expect.objectContaining({ roomId: 'room-a' })],
        truncated: true,
      });
      expect(readSync).toHaveBeenCalledTimes(2);
    } finally {
      opendirSync.mockRestore();
      readSync.mockRestore();
    }
  });
  it('marks rooms with logs beyond the summary read bound as unreadable', () => {
    const paths = setup();
    createRoom(paths.baseDir, 'room-large-events', 'TASK-A');
    createRoom(paths.baseDir, 'room-large-steer', 'TASK-B');
    fs.writeFileSync(path.join(paths.baseDir, 'rooms', 'room-large-events', 'events.jsonl'), Buffer.alloc(300 * 1024));
    const journalDirectory = path.join(paths.baseDir, 'rooms', 'room-large-steer', 'steer');
    fs.mkdirSync(journalDirectory);
    fs.writeFileSync(path.join(journalDirectory, 'journal.jsonl'), Buffer.alloc(300 * 1024));

    const summary = readRoomSummary(paths, { limit: 10 });

    expect(summary.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ roomId: 'room-large-events', diagnostic: 'room_read_failed' }),
      expect.objectContaining({ roomId: 'room-large-steer', diagnostic: 'room_read_failed' }),
    ]));
  });
  it('does not create runtime state when attaching without a running supervisor', async () => {
    const paths = setup();
    const before = directoryBytes(paths.baseDir);

    await expect(attachSupervisorIfRunning(paths)).resolves.toBeUndefined();

    expect(directoryBytes(paths.baseDir)).toEqual(before);
    expect(fs.existsSync(path.join(paths.baseDir, '.locks', 'supervisor-leader.lock'))).toBe(false);
    expect(fs.existsSync(path.join(paths.baseDir, 'runtime'))).toBe(false);
  });
  it('probes without mutating files and cancels a timed-out ping', async () => {
    const paths = setup();
    const runtimeDir = path.join(paths.baseDir, 'runtime');
    fs.mkdirSync(runtimeDir);
    const token = 'a'.repeat(64);
    const tokenPath = path.join(runtimeDir, 'supervisor.token');
    fs.writeFileSync(tokenPath, `${token}\n`, { mode: 0o400 });
    const socketPath = path.join(runtimeDir, 'supervisor.sock');
    let closed = false;
    const server = net.createServer((socket) => {
      socket.setEncoding('utf8');
      socket.once('data', (raw) => {
        const request = JSON.parse(raw.trim()) as { id: string; method: string; params?: { nonce?: string } };
        if (request.method === 'hello') {
          const nonce = request.params?.nonce ?? '';
          const proof = crypto.createHmac('sha256', token).update(`zigrix-supervisor-v1\0${nonce}`).digest('hex');
          socket.end(`${JSON.stringify({ id: request.id, ok: true, result: { nonce, proof } })}\n`);
        } else {
          socket.once('close', () => { closed = true; });
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const before = directoryBytes(paths.baseDir);
    const mode = fs.statSync(tokenPath).mode;

    await expect(probeSupervisor(paths, 25)).resolves.toMatchObject({ reachable: false, reason: 'unhealthy' });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(closed).toBe(true);
    expect(fs.statSync(tokenPath).mode).toBe(mode);
    expect(directoryBytes(paths.baseDir)).toEqual(before);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  it('cancels a stalled hello within the probe deadline', async () => {
    const paths = setup();
    const runtimeDir = path.join(paths.baseDir, 'runtime');
    fs.mkdirSync(runtimeDir);
    const token = 'b'.repeat(64);
    fs.writeFileSync(path.join(runtimeDir, 'supervisor.token'), `${token}\n`, { mode: 0o400 });
    const socketPath = path.join(runtimeDir, 'supervisor.sock');
    let closed = false;
    const server = net.createServer((socket) => {
      socket.once('data', () => socket.once('close', () => { closed = true; }));
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const startedAt = Date.now();
    await expect(probeSupervisor(paths, 25)).resolves.toMatchObject({ reachable: false, reason: 'unhealthy' });
    expect(Date.now() - startedAt).toBeLessThan(500);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(closed).toBe(true);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  it('fails closed for oversized manifests and corrupt room event authority', () => {
    const paths = setup();
    createRoom(paths.baseDir, 'room-events-illegal', 'TASK-A');
    createRoom(paths.baseDir, 'room-events-torn', 'TASK-B');
    fs.appendFileSync(path.join(paths.baseDir, 'rooms', 'room-events-torn', 'events.jsonl'), '{"torn"');
    const illegalPath = path.join(paths.baseDir, 'rooms', 'room-events-illegal', 'events.jsonl');
    const initial = JSON.parse(fs.readFileSync(illegalPath, 'utf8')) as Record<string, unknown>;
    fs.appendFileSync(illegalPath, `${JSON.stringify({ ...initial, seq: 2 })}\n`);
    fs.mkdirSync(path.join(paths.baseDir, 'rooms', 'room-manifest-large'));
    fs.writeFileSync(path.join(paths.baseDir, 'rooms', 'room-manifest-large', 'manifest.json'), Buffer.alloc(600 * 1024, ' '));

    const summary = readRoomSummary(paths, { limit: 10 });

    expect(summary.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ roomId: 'room-events-illegal', diagnostic: 'room_read_failed' }),
      expect.objectContaining({ roomId: 'room-events-torn', diagnostic: 'room_read_failed' }),
      expect.objectContaining({ roomId: 'room-manifest-large', diagnostic: 'room_read_failed' }),
    ]));
  });
  it('uses provider recipients rather than scheduler IDs and excludes completed scheduler history', async () => {
    const paths = setup();
    const supervisor = await startOrAttachSupervisor(paths);
    createRoom(paths.baseDir, 'room-session', 'TASK-A');
    supervisor.scheduler!.enqueue({ id: 'room-session:orchestrator', roomId: 'room-session', provider: 'codex' });
    const unregister = supervisor.sessions!.register({
      roomId: 'room-session', taskId: 'TASK-A', recipient: 'codex:live-session', provider: async () => ({ acknowledged: true }),
    });

    expect((await supervisor.listRooms({ limit: 1 })).rows[0]?.sessions).toEqual([
      { recipient: 'codex:live-session', provider: 'codex', state: 'RUNNING' },
    ]);

    unregister();
    supervisor.scheduler!.complete('room-session:orchestrator');
    expect((await supervisor.listRooms({ limit: 1 })).rows[0]?.sessions).toEqual([]);
    await supervisor.close();
  });

  it('finds filtered rooms beyond the unfiltered candidate limit', () => {
    const paths = setup();
    createRoom(paths.baseDir, 'room-a', 'TASK-OTHER');
    createRoom(paths.baseDir, 'room-z', 'TASK-MATCH');

    expect(readRoomSummary(paths, { taskId: 'TASK-MATCH', limit: 1 })).toMatchObject({
      rows: [expect.objectContaining({ roomId: 'room-z', taskId: 'TASK-MATCH' })],
      truncated: false,
    });
  });

  it('keeps failed attachment and unsafe runtime paths read-only', async () => {
    const paths = setup();
    const runtimeDir = path.join(paths.baseDir, 'runtime');
    fs.mkdirSync(runtimeDir);
    fs.writeFileSync(path.join(runtimeDir, 'supervisor.token'), `${'a'.repeat(64)}\n`);
    const socketPath = path.join(runtimeDir, 'supervisor.sock');
    const server = net.createServer((socket) => {
      socket.once('data', (raw) => {
        const request = JSON.parse(raw.toString()) as { id: string; params: { nonce: string } };
        const proof = crypto.createHmac('sha256', 'b'.repeat(64)).update(`zigrix-supervisor-v1\0${request.params.nonce}`).digest('hex');
        socket.end(`${JSON.stringify({ id: request.id, ok: true, result: { nonce: request.params.nonce, proof } })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const before = directoryBytes(paths.baseDir);

    await expect(attachSupervisorIfRunning(paths)).rejects.toThrow(/token mismatch/i);

    expect(directoryBytes(paths.baseDir)).toEqual(before);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const linkedSocket = path.join(paths.baseDir, 'outside.sock');
    fs.writeFileSync(linkedSocket, '');
    fs.symlinkSync(linkedSocket, socketPath);
    await expect(attachSupervisorIfRunning(paths)).rejects.toThrow(/unsafe/i);
    await expect(probeSupervisor(paths)).resolves.toMatchObject({ reachable: false, reason: 'unhealthy' });
    fs.unlinkSync(socketPath);

    const outside = fs.mkdtempSync('/tmp/zigrix-unsafe-runtime-');
    cleanups.push(outside);
    fs.rmSync(runtimeDir, { recursive: true });
    fs.writeFileSync(path.join(outside, 'supervisor.token'), `${'a'.repeat(64)}\n`);
    fs.writeFileSync(path.join(outside, 'supervisor.sock'), '');
    fs.symlinkSync(outside, runtimeDir);
    await expect(attachSupervisorIfRunning(paths)).rejects.toThrow(/unsafe/i);
    await expect(probeSupervisor(paths)).resolves.toMatchObject({ reachable: false, reason: 'unhealthy' });
  });

  it('rejects torn, blank, and gapped steer journals at every read bound', () => {
    const paths = setup();
    createRoom(paths.baseDir, 'room-steer', 'TASK-A');
    const append = (key: string) => appendSteerJournal(paths.baseDir, {
      roomId: 'room-steer', steerId: steerIdFor('room-steer', key), leaseEpoch: 1, recipient: 'codex:session',
      actor: 'test', phase: 'intent_durable' as const, at: '2026-01-01T00:00:00.000Z',
      idempotencyKey: key, digest: digestSteerIntent({ recipient: 'codex:session', kind: 'input', payload: { message: key } }), kind: 'input' as const, payload: { message: key },
    });
    append('one');
    append('two');
    const journal = path.join(paths.baseDir, 'rooms', 'room-steer', 'steer', 'journal.jsonl');
    const valid = fs.readFileSync(journal, 'utf8');
    for (const [, content, pattern] of [
      ['torn', valid.trimEnd(), /torn_tail/i],
      ['blank', valid.replace('\n', '\n\n'), /blank_line/i],
      ['gap', valid.replace('"seq":2', '"seq":3'), /sequence/i],
    ] as const) {
      fs.writeFileSync(journal, content);
      expect(() => readSteerJournal(paths.baseDir, 'room-steer')).toThrow(pattern);
      expect(() => readSteerJournal(paths.baseDir, 'room-steer', 256 * 1024)).toThrow(pattern);
      fs.writeFileSync(journal, valid);
    }
  });
  it('fails closed for symlinked steer authority and foreign task events', () => {
    const paths = setup();
    createRoom(paths.baseDir, 'room-events', 'TASK-A');
    createRoom(paths.baseDir, 'room-steer-link', 'TASK-A');
    const external = fs.mkdtempSync('/tmp/zigrix-external-steer-');
    cleanups.push(external);
    fs.symlinkSync(external, path.join(paths.baseDir, 'rooms', 'room-steer-link', 'steer'));
    const eventsPath = path.join(paths.baseDir, 'rooms', 'room-events', 'events.jsonl');
    const event = JSON.parse(fs.readFileSync(eventsPath, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(eventsPath, `${JSON.stringify({ ...event, taskId: 'TASK-FOREIGN' })}\n`);

    const summary = readRoomSummary(paths, { taskId: 'TASK-A', limit: 10 });
    expect(summary.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ roomId: 'room-events', diagnostic: 'room_read_failed' }),
      expect.objectContaining({ roomId: 'room-steer-link', diagnostic: 'room_read_failed' }),
    ]));
  });

  it('reports unsafe room entries without leaking them to scoped summaries', () => {
    const paths = setup();
    createRoom(paths.baseDir, 'room-safe', 'TASK-A');
    const external = fs.mkdtempSync('/tmp/zigrix-external-room-');
    cleanups.push(external);
    fs.symlinkSync(external, path.join(paths.baseDir, 'rooms', 'room-unsafe'));

    expect(readRoomSummary(paths, { limit: 10 }).rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ roomId: 'room-unsafe', diagnostic: 'room_read_failed' }),
    ]));
    expect(readRoomSummary(paths, { taskId: 'TASK-A', limit: 10 })).toMatchObject({
      rows: [expect.objectContaining({ roomId: 'room-safe' })],
      truncated: true,
    });
  });
});
