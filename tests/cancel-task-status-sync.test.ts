import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('cancelTask: request-only status changes', () => {
  let tmpZigrixHome: string;
  let specsDir: string;
  let eventsPath: string;

  beforeEach(() => {
    tmpZigrixHome = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-cancel-request-'));
    specsDir = path.join(tmpZigrixHome, 'tasks');
    eventsPath = path.join(tmpZigrixHome, 'tasks.jsonl');

    fs.mkdirSync(specsDir, { recursive: true });
    fs.mkdirSync(path.join(tmpZigrixHome, 'evidence'), { recursive: true });
    fs.mkdirSync(path.join(tmpZigrixHome, 'agents'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpZigrixHome, 'zigrix.config.json'),
      JSON.stringify({ agents: { registry: {} } }),
    );
    fs.writeFileSync(path.join(tmpZigrixHome, 'index.json'), '{}');
  });

  it('submits a packaged CLI block request without writing task metadata or events', async () => {
    const taskId = 'TEST-001';
    const metaPath = path.join(specsDir, `${taskId}.meta.json`);
    const metaBytes = `${JSON.stringify({
      taskId,
      title: 'Test task',
      status: 'IN_PROGRESS',
      createdAt: '2026-07-13T00:00:00.000Z',
    }, null, 2)}\n`;
    const eventBytes = `${JSON.stringify({
      ts: '2026-07-13T00:00:00.000Z',
      event: 'task_started',
      taskId,
      status: 'IN_PROGRESS',
    })}\n`;
    fs.writeFileSync(metaPath, metaBytes);
    fs.writeFileSync(eventsPath, eventBytes);

    const cliCalls: string[][] = [];
    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');
    const store = createZigrixStore({
      zigrixHome: tmpZigrixHome,
      agentsStateDir: path.join(tmpZigrixHome, 'agents'),
      invokeTool: async () => ({ ok: true }),
      invokeTaskCli: async (args) => {
        cliCalls.push(args);
        return { ok: true, outcome: 'committed' };
      },
    });

    const result = await store.cancelTask(taskId);

    expect(result.ok).toBe(true);
    expect(cliCalls).toHaveLength(1);
    expect(cliCalls[0].slice(0, 3)).toEqual(['task', 'block-request', taskId]);
    expect(cliCalls[0]).toContain('--command-id');
    expect(cliCalls[0]).toContain('user_cancelled');
    expect(cliCalls[0].at(-1)).toBe('--json');
    expect(fs.readFileSync(metaPath, 'utf8')).toBe(metaBytes);
    expect(fs.readFileSync(eventsPath, 'utf8')).toBe(eventBytes);
  });

  it('propagates a rejected block request and does not kill sessions', async () => {
    const taskId = 'TEST-002';
    fs.writeFileSync(eventsPath, '');

    let killCalls = 0;
    const { createZigrixStore } = await import('../dashboard/src/lib/zigrix-store.js');
    const store = createZigrixStore({
      zigrixHome: tmpZigrixHome,
      agentsStateDir: path.join(tmpZigrixHome, 'agents'),
      invokeTool: async () => {
        killCalls += 1;
        return { ok: true };
      },
      invokeTaskCli: async () => {
        const error = new Error('Task is already reported') as Error & { code: string };
        error.code = 'illegal_transition';
        throw error;
      },
    });

    await expect(store.cancelTask(taskId)).rejects.toMatchObject({ code: 'illegal_transition' });
    expect(killCalls).toBe(0);
    expect(fs.readFileSync(eventsPath, 'utf8')).toBe('');
  });
});