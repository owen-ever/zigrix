import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nodeBin = process.execPath;

function setupOpenClawConfig(tmpBase: string) {
  const openclawHome = path.join(tmpBase, '.openclaw');
  fs.mkdirSync(openclawHome, { recursive: true });
  fs.writeFileSync(path.join(openclawHome, 'openclaw.json'), JSON.stringify({
    agents: {
      list: [
        { id: 'main', default: true },
        { id: 'orch-main', name: 'orch-main', identity: { theme: 'Orchestrator Agent' } },
        { id: 'qa-main', name: 'qa-main', identity: { theme: 'QA Agent' } },
      ],
    },
  }));
  return openclawHome;
}

function runCli(args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync(nodeBin, ['dist/index.js', ...args], { cwd: repoRoot, env, encoding: 'utf8' });
}

function readTaskMeta(tmpRoot: string, taskId: string): Record<string, unknown> {
  const metaPath = path.join(tmpRoot, '.zigrix', 'tasks', `${taskId}.meta.json`);
  return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
}

type InProgressTask = {
  taskId: string;
  revision: number;
  orchestratorSessionKey: string;
  orchestratorSessionId: string;
};

function createInProgressTask(
  tmpRoot: string,
  env: NodeJS.ProcessEnv,
  sessionId = 'stale-orchestrator',
): InProgressTask {
  runCli(['onboard', '--yes', '--json'], env);
  const created = JSON.parse(runCli([
    'task', 'create',
    '--title', 'Stale task',
    '--description', 'stale detection test',
    '--required-agent', 'qa-main',
    '--json',
  ], env)) as { snapshot: { taskId: string; revision: number } };
  const taskId = created.snapshot.taskId;
  const orchestratorSessionKey = `agent:orch-main:subagent:${sessionId}`;
  const bound = JSON.parse(runCli([
    'task', 'bind-orchestrator',
    '--task-id', taskId,
    '--command-id', `${taskId}-bind`,
    '--expected-revision', String(created.snapshot.revision),
    '--agent-id', 'orch-main',
    '--session-key', orchestratorSessionKey,
    '--session-id', sessionId,
    '--json',
  ], env)) as { snapshot: { revision: number } };
  const started = JSON.parse(runCli([
    'task', 'start', taskId,
    '--command-id', `${taskId}-start`,
    '--expected-revision', String(bound.snapshot.revision),
    '--orchestrator-agent-id', 'orch-main',
    '--orchestrator-session-key', orchestratorSessionKey,
    '--orchestrator-session-id', sessionId,
    '--orchestrator-binding-epoch', '1',
    '--json',
  ], env)) as { snapshot: { revision: number } };
  return {
    taskId,
    revision: started.snapshot.revision,
    orchestratorSessionKey,
    orchestratorSessionId: sessionId,
  };
}

describe('session-aware stale policy', () => {
  it('records a deleted session as request-only until the orchestrator acknowledges it', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-stale-dead-'));
    const openclawHome = setupOpenClawConfig(tmpRoot);
    const env = { ...process.env, HOME: tmpRoot, OPENCLAW_HOME: openclawHome };
    const sessionId = 'dead-session-001';
    const task = createInProgressTask(tmpRoot, env, sessionId);
    const sessionsDir = path.join(openclawHome, 'agents', 'orch-main', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, `${sessionId}.jsonl.deleted.20260410T000000Z`), '');

    const preview = JSON.parse(runCli(['task', 'stale', '--hours', '24', '--json'], env)) as {
      count: number;
      tasks: Array<{ reasonCode: string; reportLine: string }>;
    };
    expect(preview.count).toBe(1);
    expect(preview.tasks[0]?.reasonCode).toBe('session_dead');
    expect(preview.tasks[0]?.reportLine).toContain('session_dead');

    const applied = JSON.parse(runCli(['task', 'stale', '--hours', '24', '--apply', '--json'], env)) as {
      requestOnly: boolean;
      count: number;
      changed: Array<{
        requestOnly: boolean;
        result: { ok: boolean; snapshot: { status: string; revision: number } };
      }>;
    };
    expect(applied).toMatchObject({
      requestOnly: true,
      count: 1,
      changed: [{
        requestOnly: true,
        result: { ok: true, snapshot: { status: 'IN_PROGRESS', revision: task.revision } },
      }],
    });
    expect(readTaskMeta(tmpRoot, task.taskId)).toMatchObject({
      status: 'IN_PROGRESS',
      revision: task.revision,
    });

    const requestResult = JSON.parse(runCli(['task', 'requests', task.taskId, '--json'], env)) as {
      requests: Array<{
        requestId: string;
        kind: string;
        reason: string;
        diagnostic: { reasonCode: string; nextAction: string; resumeHint: string };
      }>;
    };
    expect(requestResult.requests).toHaveLength(1);
    const request = requestResult.requests[0];
    expect(request).toMatchObject({
      kind: 'STALE_DETECTED',
      reason: 'session_dead',
      diagnostic: { reasonCode: 'session_dead' },
    });
    expect(request.diagnostic.nextAction).toContain('respawn');
    expect(request.diagnostic.resumeHint).toContain('exact session binding');

    const acknowledged = JSON.parse(runCli([
      'task', 'ack-block-request', task.taskId,
      '--command-id', `${task.taskId}-ack-stale`,
      '--expected-revision', String(task.revision),
      '--request-id', request.requestId,
      '--orchestrator-agent-id', 'orch-main',
      '--orchestrator-session-key', task.orchestratorSessionKey,
      '--orchestrator-session-id', task.orchestratorSessionId,
      '--orchestrator-binding-epoch', '1',
      '--json',
    ], env)) as { snapshot: { status: string; revision: number } };
    expect(acknowledged.snapshot).toMatchObject({
      status: 'BLOCKED',
      revision: task.revision + 1,
    });
  });

  it('keeps exact but missing session files on timeout-only detection', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-stale-mapping-'));
    const openclawHome = setupOpenClawConfig(tmpRoot);
    const env = { ...process.env, HOME: tmpRoot, OPENCLAW_HOME: openclawHome };
    const task = createInProgressTask(tmpRoot, env, 'mapped-but-absent');

    const preview = JSON.parse(runCli(['task', 'stale', '--hours', '0', '--json'], env)) as {
      count: number;
      tasks: Array<{
        reasonCode: string;
        sessions: Array<{ mappingSource: string; state: string; reason: string | null }>;
      }>;
    };
    expect(preview.count).toBe(1);
    expect(preview.tasks[0]?.reasonCode).toBe('stale_timeout');
    expect(preview.tasks[0]?.sessions[0]).toMatchObject({
      mappingSource: 'explicit',
      state: 'missing',
      reason: null,
    });
  });

  it('records timeout detection without changing the top-level status', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-stale-timeout-'));
    const openclawHome = setupOpenClawConfig(tmpRoot);
    const env = { ...process.env, HOME: tmpRoot, OPENCLAW_HOME: openclawHome };
    const task = createInProgressTask(tmpRoot, env);

    const applied = JSON.parse(runCli([
      'task', 'stale', '--hours', '0', '--apply', '--json',
    ], env)) as {
      requestOnly: boolean;
      changed: Array<{ result: { snapshot: { status: string; revision: number } } }>;
    };
    expect(applied.requestOnly).toBe(true);
    expect(applied.changed[0]?.result.snapshot).toMatchObject({
      status: 'IN_PROGRESS',
      revision: task.revision,
    });

    const requests = JSON.parse(runCli(['task', 'requests', task.taskId, '--json'], env)) as {
      requests: Array<{ kind: string; reason: string; diagnostic: { reasonCode: string } }>;
    };
    expect(requests.requests).toEqual([
      expect.objectContaining({
        kind: 'STALE_DETECTED',
        reason: 'stale_timeout',
        diagnostic: expect.objectContaining({ reasonCode: 'stale_timeout' }),
      }),
    ]);
  });
});
