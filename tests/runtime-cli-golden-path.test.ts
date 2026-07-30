import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cleanups: string[] = [];
const successPhases = [
  'ROOM_CREATED',
  'ORCHESTRATOR_SESSION',
  'TASK_BOUND',
  'TASK_STARTED',
  'WORKER_PREPARED',
  'WORKER_SPAWNED',
  'WORKER_REGISTERED',
  'UNIT_SUBMITTED',
  'UNIT_APPROVED',
  'TASK_FINALIZED',
  'TASK_REPORTED',
];

afterEach(() => {
  for (const target of cleanups.splice(0)) fs.rmSync(target, { recursive: true, force: true });
});

function writeFakeCodexAppServer(root: string, authenticated = true): string {
  const scriptPath = path.join(root, 'fake-codex-app-server.mjs');
  fs.writeFileSync(scriptPath, `
    import fs from 'node:fs';
    import readline from 'node:readline';
    let nextThread = 0;
    const requestLog = process.env.FAKE_CODEX_REQUEST_LOG;
    const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
    const lines = readline.createInterface({ input: process.stdin });
    lines.on('line', (line) => {
      const request = JSON.parse(line);
      if (requestLog) fs.appendFileSync(requestLog, request.method + '\\n');
      if (request.method === 'initialized') return;
      if (request.method === 'initialize') return send({ id: request.id, result: { protocolVersion: '1' } });
      if (request.method === 'account/read') return send({ id: request.id, result: { account: ${authenticated ? "{ type: 'chatgpt' }" : 'null'} } });
      if (request.method === 'thread/start') return send({ id: request.id, result: { thread: { id: 'thread-' + (++nextThread) } } });
      if (request.method === 'turn/start') {
        const threadId = request.params.threadId;
        send({ id: request.id, result: { turn: { id: 'turn-1' } } });
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId: 'turn-1', itemId: 'message-1', delta: 'G004_EVIDENCE_MARKER' } });
        send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn-1', status: 'completed' } } });
      }
    });
  `);
  return scriptPath;
}

// W2-8 retired the executed OpenClaw access probe: the runtime no longer contains
// any OpenClaw surface, and AC-10 is owned by the semantic reference-hygiene and
// pack gates plus the dependency-graph assertion below.
function runDemo(home: string, fakeCodex: string, taskId: string, roomId: string, json = true, timeoutMs = '5000') {
  const requestLogPath = path.join(home, 'fake-codex-requests.log');
  const args = [
    'dist/index.js',
    'runtime',
    'codex-demo',
    '--title', 'Native CLI golden path',
    '--description', 'one task, one room, two Codex sessions',
    '--prompt', 'Reply done.',
    '--project-dir', repoRoot,
    '--task-id', taskId,
    '--room-id', roomId,
    '--codex-bin', process.execPath,
    '--codex-arg', fakeCodex,
    '--timeout-ms', timeoutMs,
  ];
  if (json) args.push('--json');
  return {
    requestLogPath,
    result: spawnSync(process.execPath, args, {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        ...process.env,
        HOME: home,
        FAKE_CODEX_REQUEST_LOG: requestLogPath,
      },
    }),
  };
}

function readRequestMethods(requestLogPath: string): string[] {
  return fs.readFileSync(requestLogPath, 'utf8').trim().split('\n');
}

function relativeDependencyGraph(entry: string, seen = new Set<string>()): Set<string> {
  const resolved = path.resolve(repoRoot, entry);
  if (seen.has(resolved)) return seen;
  seen.add(resolved);
  const source = fs.readFileSync(resolved, 'utf8');
  for (const match of source.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
    const specifier = match[1];
    if (!specifier) continue;
    const target = path.resolve(path.dirname(resolved), specifier.replace(/\.js$/, '.ts'));
    if (fs.existsSync(target)) relativeDependencyGraph(path.relative(repoRoot, target), seen);
  }
  return seen;
}

describe('native runtime CLI golden path', () => {
  it('runs one room and exactly two Codex sessions without any OpenClaw access', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-native-cli-'));
    cleanups.push(home);
    const fakeCodex = writeFakeCodexAppServer(home);
    const { result, requestLogPath } = runDemo(
      home,
      fakeCodex,
      'TASK-20260730-CLI-GOLDEN',
      'cli-golden-room',
    );

    expect(result.error).toBeUndefined();
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const payload = JSON.parse(result.stdout) as {
      ok: boolean;
      taskId: string;
      roomId: string;
      taskStatus: string;
      sessionCount: number;
      events: Array<{ phase: string }>;
      report: string;
    };
    expect(payload).toMatchObject({
      ok: true,
      taskId: 'TASK-20260730-CLI-GOLDEN',
      roomId: 'cli-golden-room',
      taskStatus: 'REPORTED',
      sessionCount: 2,
    });
    expect(payload.report).toContain('TASK-20260730-CLI-GOLDEN');
    expect(payload.events.map((event) => event.phase)).toEqual(successPhases);

    expect(result.stderr).toBe('');

    const snapshotPath = path.join(home, '.zigrix', 'tasks', `${payload.taskId}.meta.json`);
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as {
      status: string;
      units: Array<{ submissions: unknown[] }>;
    };
    expect(snapshot.status).toBe('REPORTED');
    expect(snapshot.units[0]?.submissions).toHaveLength(1);
    const mergedEvidencePath = path.join(home, '.zigrix', 'evidence', payload.taskId, '_merged.json');
    const mergedEvidence = JSON.parse(fs.readFileSync(mergedEvidencePath, 'utf8')) as {
      taskId: string;
      complete: boolean;
      items: Array<{
        agentId: string;
        unitId: string;
        evidence: { provider: string; threadId: string; turnId: string; status: string; messages: string[] };
      }>;
    };
    expect(mergedEvidence).toMatchObject({
      taskId: payload.taskId,
      complete: true,
      items: [{
        agentId: 'codex-demo',
        unitId: 'unit-1',
        evidence: {
          provider: 'codex',
          threadId: 'thread-2',
          turnId: 'turn-1',
          status: 'completed',
          messages: ['G004_EVIDENCE_MARKER'],
        },
      }],
    });
    expect(readRequestMethods(requestLogPath)).toEqual([
      'initialize', 'initialized', 'account/read', 'thread/start', 'thread/start', 'turn/start',
    ]);
  });

  it('prints every lifecycle phase to the human terminal stream in order', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-native-cli-human-'));
    cleanups.push(home);
    const fakeCodex = writeFakeCodexAppServer(home);
    const { result } = runDemo(
      home,
      fakeCodex,
      'TASK-20260730-CLI-HUMAN',
      'cli-human-room',
      false,
    );

    expect(result.error).toBeUndefined();
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const terminalEvents = result.stdout.split('\n').flatMap((line) => {
      const match = /^\[(\d+)] ([A-Z_]+) /.exec(line);
      return match ? [{ seq: Number(match[1]), phase: match[2] }] : [];
    });
    expect(terminalEvents).toEqual(successPhases.map((phase, index) => ({ seq: index + 1, phase })));
    expect(result.stdout).toContain('status=REPORTED sessions=2');
  });

  it('rejects timeout values above the documented timer bound before creating a task', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-native-cli-timeout-'));
    cleanups.push(home);
    const fakeCodex = writeFakeCodexAppServer(home);
    const { result, requestLogPath } = runDemo(
      home,
      fakeCodex,
      'TASK-20260730-CLI-TIMEOUT',
      'cli-timeout-room',
      true,
      '600001',
    );

    expect(result.status).toBe(3);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      snapshotUnchanged: true,
      error: { code: 'invalid_argument' },
    });
    expect(fs.existsSync(requestLogPath)).toBe(false);
    expect(fs.existsSync(path.join(home, '.zigrix', 'tasks', 'TASK-20260730-CLI-TIMEOUT.meta.json'))).toBe(false);
  });

  it('leaves the task OPEN and reports ROOM_BLOCKED when Codex is not authenticated', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-native-cli-auth-'));
    cleanups.push(home);
    const fakeCodex = writeFakeCodexAppServer(home, false);
    const { result, requestLogPath } = runDemo(
      home,
      fakeCodex,
      'TASK-20260730-CLI-AUTH',
      'cli-auth-room',
    );

    expect(result.error).toBeUndefined();
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(5);
    expect(result.stderr).toBe('');
    const payload = JSON.parse(result.stdout) as {
      ok: boolean;
      taskStatus: string;
      sessionCount: number;
      error: { code: string; stage: string };
      events: Array<{ phase: string }>;
    };
    expect(payload).toMatchObject({
      ok: false,
      taskStatus: 'OPEN',
      sessionCount: 0,
      error: { code: 'provider_auth', stage: 'pre_bind' },
    });
    expect(payload.events.map((event) => event.phase)).toEqual(['ROOM_CREATED', 'ROOM_BLOCKED']);
    expect(readRequestMethods(requestLogPath)).toEqual(['initialize', 'initialized', 'account/read']);

    const snapshot = JSON.parse(fs.readFileSync(
      path.join(home, '.zigrix', 'tasks', 'TASK-20260730-CLI-AUTH.meta.json'),
      'utf8',
    )) as Record<string, unknown>;
    expect(snapshot.status).toBe('OPEN');
    expect(snapshot).not.toHaveProperty('orchestrator');
  });

  it('keeps the transitive native runtime graph free of OpenClaw modules', () => {
    const graph = relativeDependencyGraph('src/runtime/supervisor.ts');
    const relativePaths = [...graph].map((file) => path.relative(repoRoot, file));
    expect(relativePaths.some((file) => /(^|\/)openclaw(\/|$)/i.test(file))).toBe(false);
    for (const file of graph) {
      const source = fs.readFileSync(file, 'utf8');
      expect(source).not.toMatch(/detectOpenClawHome|loadOpenClawConfig|openclaw\.json/);
    }
  });
});
