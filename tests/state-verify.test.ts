import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { collectEvidence, mergeEvidence } from '../src/orchestration/evidence.js';
import { renderReport } from '../src/orchestration/report.js';
import { loadEvents } from '../src/state/events.js';
import { resolvePaths } from '../src/state/paths.js';
import { createTask, updateTaskStatus } from '../src/state/tasks.js';
import { verifyState } from '../src/state/verify.js';

function makeTempPaths() {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-state-'));
  const cfg = zigrixConfigSchema.parse({
    ...structuredClone(defaultConfig),
    paths: {
      baseDir: tmpBase,
      tasksDir: path.join(tmpBase, 'tasks'),
      evidenceDir: path.join(tmpBase, 'evidence'),
      promptsDir: path.join(tmpBase, 'prompts'),
      eventsFile: path.join(tmpBase, 'tasks.jsonl'),
      indexFile: path.join(tmpBase, 'index.json'),
      runsDir: path.join(tmpBase, 'runs'),
      rulesDir: path.join(tmpBase, 'rules'),
    },
  });
  return resolvePaths(cfg);
}

describe('state verification', () => {
  it('passes for a consistent reported task', () => {
    const paths = makeTempPaths();
    const task = createTask(paths, { title: 'ok', description: 'ok', requiredAgents: ['qa-main'] });
    collectEvidence(paths, {
      taskId: task.taskId,
      agentId: 'qa-main',
      summary: 'done',
      verificationMappings: [{ dod: 'qa evidence attached', test: 'tests/state-verify.test.ts consistent reported task' }],
    });
    mergeEvidence(paths, { taskId: task.taskId, requireQa: true });
    renderReport(paths, { taskId: task.taskId, recordEvents: true });
    updateTaskStatus(paths, task.taskId, 'REPORTED');

    const result = verifyState(paths);
    expect(result.ok).toBe(true);
  });

  it('fails when reported task has no merged evidence', () => {
    const paths = makeTempPaths();
    const task = createTask(paths, { title: 'bad', description: 'bad', requiredAgents: ['qa-main'] });
    updateTaskStatus(paths, task.taskId, 'REPORTED');

    const result = verifyState(paths) as { ok: boolean; failedCount: number; checks: Array<{ issues: string[] }> };
    expect(result.ok).toBe(false);
    expect(result.failedCount).toBe(1);
    expect(result.checks[0]?.issues.join(' ')).toContain('merged evidence');
  });

  it('fails when reporting state has QA evidence without DoD↔test mapping', () => {
    const paths = makeTempPaths();
    const task = createTask(paths, { title: 'qa gate', description: 'qa gate', requiredAgents: ['qa-main'] });
    collectEvidence(paths, { taskId: task.taskId, agentId: 'qa-main', summary: 'done' });
    mergeEvidence(paths, { taskId: task.taskId, requireQa: true });
    updateTaskStatus(paths, task.taskId, 'DONE_PENDING_REPORT');

    const result = verifyState(paths) as { ok: boolean; checks: Array<{ issues: string[] }> };
    expect(result.ok).toBe(false);
    expect(result.checks[0]?.issues.join(' ')).toContain('DoD↔test verification mapping');
  });
  it('does not trust qaVerification.complete without a DoD↔test mapping', () => {
    const paths = makeTempPaths();
    const task = createTask(paths, { title: 'qa boolean', description: 'qa boolean', requiredAgents: ['qa-main'] });
    collectEvidence(paths, { taskId: task.taskId, agentId: 'qa-main', summary: 'done' });
    mergeEvidence(paths, { taskId: task.taskId, requireQa: true });
    updateTaskStatus(paths, task.taskId, 'DONE_PENDING_REPORT');

    const mergedPath = path.join(paths.evidenceDir, task.taskId, '_merged.json');
    const merged = JSON.parse(fs.readFileSync(mergedPath, 'utf8')) as Record<string, unknown>;
    merged.complete = true;
    (merged.qaVerification as Record<string, unknown>).complete = true;
    fs.writeFileSync(mergedPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');

    const result = verifyState(paths) as { ok: boolean; checks: Array<{ issues: string[] }> };
    expect(result.ok).toBe(false);
    expect(result.checks[0]?.issues.join(' ')).toContain('DoD↔test verification mapping');
  });
  it.each([
    ['malformed JSON', '{not-json'],
    ['scalar JSON', '42'],
    ['array JSON', '[]'],
    ['whitespace record', '   '],
  ])('preserves line-numbered diagnostics for %s in legacy events', (_name, record) => {
    const paths = makeTempPaths();
    fs.writeFileSync(paths.eventsFile, `${JSON.stringify({ event: 'valid' })}\n${record}\n`, 'utf8');
    expect(() => loadEvents(paths.eventsFile)).toThrow(new RegExp(`${paths.eventsFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:2`));
  });
  it('treats only ENOENT as absent and preserves event-store I/O failures', () => {
    const paths = makeTempPaths();
    expect(loadEvents(paths.eventsFile)).toEqual([]);
    fs.writeFileSync(paths.eventsFile, `${JSON.stringify({ event: 'visible' })}\n`, 'utf8');

    const lookupSpy = vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    try {
      expect(loadEvents(paths.eventsFile)).toMatchObject([{ event: 'visible' }]);
    } finally {
      lookupSpy.mockRestore();
    }

    const originalOpen = fs.openSync.bind(fs);
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation(((filePath: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      if (String(filePath) === paths.eventsFile) {
        const error = new Error('event store permission denied') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        throw error;
      }
      return originalOpen(filePath, flags, mode);
    }) as typeof fs.openSync);
    try {
      expect(() => loadEvents(paths.eventsFile)).toThrow('event store permission denied');
    } finally {
      openSpy.mockRestore();
    }
  });

  it.each([
    ['malformed JSON object', '{not-json'],
    ['scalar JSON', '42'],
    ['array JSON', '[]'],
  ])('reports %s merged evidence as corruption rather than absence', (_name, contents) => {
    const paths = makeTempPaths();
    const task = createTask(paths, { title: 'corrupt evidence', description: 'corrupt evidence', requiredAgents: ['qa-main'] });
    const evidenceDir = path.join(paths.evidenceDir, task.taskId);
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, '_merged.json'), contents, 'utf8');
    updateTaskStatus(paths, task.taskId, 'DONE_PENDING_REPORT');

    const result = verifyState(paths) as { ok: boolean; checks: Array<{ issues: string[] }> };
    expect(result.ok).toBe(false);
    expect(result.checks[0]?.issues.join(' ')).toMatch(/invalid JSON|expected a JSON object/);
  });

  it('preserves an explicit evidence I/O failure diagnosis', () => {
    const paths = makeTempPaths();
    const task = createTask(paths, { title: 'io evidence', description: 'io evidence', requiredAgents: ['qa-main'] });
    collectEvidence(paths, { taskId: task.taskId, agentId: 'qa-main', summary: 'done' });
    mergeEvidence(paths, { taskId: task.taskId, requireQa: true });
    updateTaskStatus(paths, task.taskId, 'DONE_PENDING_REPORT');
    const mergedPath = path.join(paths.evidenceDir, task.taskId, '_merged.json');
    const original = fs.readFileSync.bind(fs);
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((filePath: fs.PathOrFileDescriptor, options?: unknown) => {
      if (String(filePath) === mergedPath) {
        const error = new Error('permission denied') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        throw error;
      }
      return original(filePath, options as never);
    }) as typeof fs.readFileSync);
    try {
      const result = verifyState(paths) as { ok: boolean; checks: Array<{ issues: string[] }> };
      expect(result.ok).toBe(false);
      expect(result.checks[0]?.issues.join(' ')).toContain('permission denied');
    } finally {
      spy.mockRestore();
    }
  });

  it('does not trust forged qaPresent=false when QA evidence lacks mappings', () => {
    const paths = makeTempPaths();
    const task = createTask(paths, { title: 'forged QA flag', description: 'forged QA flag', requiredAgents: ['qa-main'] });
    collectEvidence(paths, { taskId: task.taskId, agentId: 'qa-main', summary: 'done' });
    mergeEvidence(paths, { taskId: task.taskId, requireQa: true });
    updateTaskStatus(paths, task.taskId, 'DONE_PENDING_REPORT');
    const mergedPath = path.join(paths.evidenceDir, task.taskId, '_merged.json');
    const merged = JSON.parse(fs.readFileSync(mergedPath, 'utf8')) as Record<string, unknown>;
    merged.complete = true;
    merged.qaPresent = false;
    fs.writeFileSync(mergedPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');

    const result = verifyState(paths) as { ok: boolean; checks: Array<{ issues: string[] }> };
    expect(result.ok).toBe(false);
    expect(result.checks[0]?.issues.join(' ')).toContain('DoD↔test verification mapping');
  });

  it('does not accept an arbitrary single mapping as complete QA coverage', () => {
    const paths = makeTempPaths();
    const task = createTask(paths, { title: 'partial QA', description: 'partial QA', requiredAgents: ['qa-main'] });
    collectEvidence(paths, {
      taskId: task.taskId,
      agentId: 'qa-main',
      summary: 'done',
      dodItems: ['first criterion', 'second criterion'],
      testCases: ['first test', 'second test'],
      verificationMappings: [{ dod: 'first criterion', test: 'first test' }],
    });
    mergeEvidence(paths, { taskId: task.taskId, requireQa: true });
    updateTaskStatus(paths, task.taskId, 'DONE_PENDING_REPORT');
    const mergedPath = path.join(paths.evidenceDir, task.taskId, '_merged.json');
    const merged = JSON.parse(fs.readFileSync(mergedPath, 'utf8')) as Record<string, unknown>;
    merged.complete = true;
    (merged.qaVerification as Record<string, unknown>).mappings = [{ dod: 'unrelated DoD', test: 'unrelated test' }];
    fs.writeFileSync(mergedPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');

    const result = verifyState(paths) as { ok: boolean; checks: Array<{ issues: string[] }> };
    expect(result.ok).toBe(false);
    expect(result.checks[0]?.issues.join(' ')).toMatch(/mapping coverage.*second criterion.*second test/i);
  });

  it('binds evidence identity to file names instead of trusting the projection name', () => {
    const paths = makeTempPaths();
    const task = createTask(paths, { title: 'evidence identity', description: 'evidence identity', requiredAgents: ['qa-main'] });
    collectEvidence(paths, {
      taskId: task.taskId,
      agentId: 'qa-main',
      summary: 'done',
      verificationMappings: [{ dod: 'identity', test: 'identity test' }],
    });
    mergeEvidence(paths, { taskId: task.taskId, requireQa: true });
    updateTaskStatus(paths, task.taskId, 'DONE_PENDING_REPORT');
    const evidencePath = path.join(paths.evidenceDir, task.taskId, 'qa-main.json');
    const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8')) as Record<string, unknown>;
    evidence.agentId = 'forged-agent';
    fs.writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');

    const result = verifyState(paths) as { ok: boolean; checks: Array<{ issues: string[] }> };
    expect(result.ok).toBe(false);
    expect(result.checks[0]?.issues.join(' ')).toMatch(/evidence.*(identity|agent)|agent.*evidence/i);
  });

  it('fails when index projection drifts from task state', () => {
    const paths = makeTempPaths();
    const task = createTask(paths, { title: 'index drift', description: 'index drift', requiredAgents: ['qa-main'] });
    const indexPath = paths.indexFile;
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as Record<string, unknown>;
    (index.counts as Record<string, unknown>).tasks = 999;
    fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`, 'utf8');

    const result = verifyState(paths) as { ok: boolean; index: { ok: boolean; issues: string[] } };
    expect(task.taskId).toBeTruthy();
    expect(result.ok).toBe(false);
    expect(result.index.ok).toBe(false);
    expect(result.index.issues.join(' ')).toContain('counts.tasks mismatch');
  });
});
