import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { importOrchestrationState } from '../src/migrate/import-orchestration.js';
import type { ZigrixPaths } from '../src/state/paths.js';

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
  return execFileSync(nodeBin, ['dist/index.js', ...args], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
  });
}

function createDestinationPaths(baseDir: string): ZigrixPaths {
  return {
    baseDir,
    tasksDir: path.join(baseDir, 'tasks'),
    promptsDir: path.join(baseDir, 'prompts'),
    evidenceDir: path.join(baseDir, 'evidence'),
    eventsFile: path.join(baseDir, 'tasks.jsonl'),
    indexFile: path.join(baseDir, 'index.json'),
    runsDir: path.join(baseDir, 'runs'),
    rulesDir: path.join(baseDir, 'rules'),
  };
}

function createLegacyFixture(tmpRoot: string): { legacyDir: string; taskId: string } {
  const legacyDir = path.join(tmpRoot, 'legacy-orchestration');
  const taskId = 'DEV-20260410-777';
  const tasksDir = path.join(legacyDir, 'tasks');
  const evidenceTaskDir = path.join(legacyDir, 'evidence', taskId);
  const promptsDir = path.join(legacyDir, 'prompts');

  fs.mkdirSync(tasksDir, { recursive: true });
  fs.mkdirSync(evidenceTaskDir, { recursive: true });
  fs.mkdirSync(promptsDir, { recursive: true });

  fs.writeFileSync(path.join(tasksDir, `${taskId}.md`), [
    '# Task Spec',
    '',
    '## 0) Task Metadata',
    `- Task ID: \`${taskId}\``,
    '- Title: Legacy import task',
    '- Requested by: migration-test',
    '- Created at (KST): 2026-04-10T01:00:00+09:00',
    '- Current Status: `REPORTED`',
    '- Scale: `normal`',
    '',
    '## 1) Scope',
    '### In-Scope',
    '- verify migration import path',
    '',
    '### Out-of-Scope',
    '- none',
    '',
    '## 2) Orchestration Plan',
    '- Orchestrator: `orch-main`',
    '- Required agents: qa-main',
    '',
  ].join('\n'));

  fs.writeFileSync(path.join(evidenceTaskDir, 'qa-main.json'), `${JSON.stringify({
    ts: '2026-04-10T01:03:00+09:00',
    taskId,
    agentId: 'qa-main',
    runId: 'run-qa-001',
    sessionKey: 'agent:qa-main:subagent:qa-session-001',
    sessionId: 'qa-session-id-001',
    transcriptPath: null,
    evidence: {
      summary: 'legacy qa evidence',
    },
  }, null, 2)}\n`);

  fs.writeFileSync(path.join(promptsDir, `${taskId}-dispatch.md`), '# legacy prompt\n');

  const events = [
    {
      timestamp: '2026-04-10T01:00:00+09:00',
      event: 'task_created',
      taskId,
      phase: 'planning',
      status: 'OPEN',
      scale: 'normal',
    },
    {
      ts: '2026-04-10T01:01:00+09:00',
      event: 'task_started',
      taskId,
      phase: 'execution',
      actor: 'orch-main',
      status: 'IN_PROGRESS',
      sessionKey: 'agent:orch-main:subagent:orch-session-001',
      sessionId: 'orch-session-id-001',
    },
    {
      ts: '2026-04-10T01:02:00+09:00',
      event: 'worker_dispatched',
      taskId,
      phase: 'execution',
      actor: 'zigrix',
      targetAgent: 'qa-main',
      status: 'IN_PROGRESS',
      sessionKey: 'agent:qa-main:subagent:qa-session-001',
      sessionId: 'qa-session-id-001',
      payload: { agentId: 'qa-main', runId: 'run-qa-001' },
    },
    {
      ts: '2026-04-10T01:03:00+09:00',
      event: 'worker_done',
      taskId,
      phase: 'execution',
      actor: 'qa-main',
      targetAgent: 'qa-main',
      status: 'IN_PROGRESS',
      sessionKey: 'agent:qa-main:subagent:qa-session-001',
      sessionId: 'qa-session-id-001',
      runId: 'run-qa-001',
      payload: { result: 'done', runId: 'run-qa-001' },
    },
    {
      ts: '2026-04-10T01:04:00+09:00',
      event: 'evidence_collected',
      taskId,
      phase: 'verification',
      actor: 'qa-main',
      status: 'IN_PROGRESS',
      sessionKey: 'agent:qa-main:subagent:qa-session-001',
      runId: 'run-qa-001',
      payload: {
        agentId: 'qa-main',
        evidencePath: `orchestration/evidence/${taskId}/qa-main.json`,
      },
    },
    {
      ts: '2026-04-10T01:05:00+09:00',
      event: 'reported',
      taskId,
      phase: 'reporting',
      actor: 'zigrix',
      status: 'REPORTED',
    },
  ];

  fs.writeFileSync(path.join(legacyDir, 'tasks.jsonl'), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);

  fs.writeFileSync(path.join(legacyDir, 'index.json'), `${JSON.stringify({
    version: '2.0',
    updatedAt: '2026-04-10T01:05:00+09:00',
    counts: { tasks: 1, events: events.length },
    statusBuckets: {
      OPEN: [],
      IN_PROGRESS: [],
      BLOCKED: [],
      DONE_PENDING_REPORT: [],
      REPORTED: [taskId],
    },
    activeTasks: {},
    taskSummaries: {
      [taskId]: {
        title: 'Legacy import task',
        status: 'REPORTED',
      },
    },
  }, null, 2)}\n`);

  return { legacyDir, taskId };
}

describe('migration import command', () => {
  it('imports schema-v1 metadata for folded read-only access and reports strict verification', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-migrate-import-'));
    const openclawHome = setupOpenClawConfig(tmpRoot);
    const env = { ...process.env, HOME: tmpRoot, OPENCLAW_HOME: openclawHome };

    runCli(['onboard', '--yes', '--json'], env);
    const { legacyDir, taskId } = createLegacyFixture(tmpRoot);

    const importRaw = runCli(['migrate', 'import-orchestration', '--from', legacyDir, '--yes', '--json'], env);
    const result = JSON.parse(importRaw) as {
      ok: boolean;
      importedTaskIds: string[];
      synthesizedMetaTasks: string[];
      parity: Record<string, boolean>;
      reportPath: string;
      stateCheck: { ok: boolean; mode: string; normalizableTaskCount: number };
      warnings: string[];
    };

    expect(result.ok).toBe(true);
    expect(result.importedTaskIds).toContain(taskId);
    expect(result.synthesizedMetaTasks).toContain(taskId);
    expect(result.parity.tasks).toBe(true);
    expect(result.parity.events).toBe(true);
    expect(result.parity.statusBuckets).toBe(true);
    expect(fs.existsSync(result.reportPath)).toBe(true);
    expect(result.stateCheck).toEqual({
      ok: true,
      mode: 'legacy-v1-preflight',
      normalizableTaskCount: 1,
      canonicalIndex: true,
      statusBuckets: true,
      activeTasks: true,
      rebuiltIndexReadable: true,
    });
    expect(result.warnings).toContain(
      'imported task metadata remains schemaVersion 1 and will be normalized by the first typed task command',
    );

    const metaPath = path.join(tmpRoot, '.zigrix', 'tasks', `${taskId}.meta.json`);
    const importedMetaBytes = fs.readFileSync(metaPath);
    const importedMeta = JSON.parse(importedMetaBytes.toString('utf8')) as {
      schemaVersion: number;
      taskId: string;
      status: string;
    };
    expect(importedMeta).toMatchObject({
      schemaVersion: 1,
      taskId,
      status: 'REPORTED',
    });

    const statusRaw = runCli(['task', 'status', taskId, '--json'], env);
    const status = JSON.parse(statusRaw) as {
      schemaVersion: number;
      revision: number;
      taskId: string;
      status: string;
    };
    expect(status).toMatchObject({
      schemaVersion: 2,
      revision: 0,
      taskId,
      status: 'REPORTED',
    });
    expect(fs.readFileSync(metaPath)).toEqual(importedMetaBytes);

    const listed = JSON.parse(runCli(['task', 'list', '--json'], env)) as Array<{
      schemaVersion: number;
      revision: number;
      taskId: string;
      status: string;
    }>;
    expect(listed).toContainEqual(expect.objectContaining({
      schemaVersion: 2,
      revision: 0,
      taskId,
      status: 'REPORTED',
    }));

    const mergedPath = path.join(tmpRoot, '.zigrix', 'evidence', taskId, '_merged.json');
    const merged = JSON.parse(fs.readFileSync(mergedPath, 'utf8')) as {
      qaVerification: { complete: boolean; importedLegacy: boolean };
    };
    expect(merged.qaVerification.complete).toBe(true);
    expect(merged.qaVerification.importedLegacy).toBe(true);

    const checkResult = spawnSync(
      nodeBin,
      ['dist/index.js', 'state', 'check', '--json'],
      { cwd: repoRoot, env, encoding: 'utf8' },
    );
    expect(checkResult.status).toBe(5);
    expect(checkResult.stderr).toBe('');
    const check = JSON.parse(checkResult.stdout) as {
      ok: boolean;
      taskCount: number;
      issues: string[];
    };
    expect(check.ok).toBe(false);
    expect(check.taskCount).toBe(0);
    expect(check.issues).toContain(`${taskId}.meta.json is not schemaVersion 2`);
  });

  it('supports state import alias for legacy migration', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-state-import-'));
    const openclawHome = setupOpenClawConfig(tmpRoot);
    const env = { ...process.env, HOME: tmpRoot, OPENCLAW_HOME: openclawHome };

    runCli(['onboard', '--yes', '--json'], env);
    const { legacyDir, taskId } = createLegacyFixture(tmpRoot);

    const importRaw = runCli(['state', 'import', '--from', legacyDir, '--yes', '--json'], env);
    const result = JSON.parse(importRaw) as { ok: boolean; importedTaskIds: string[] };
    expect(result.ok).toBe(true);
    expect(result.importedTaskIds).toContain(taskId);
  });

  it('refuses import when destination runtime state is not empty', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-migrate-refuse-'));
    const openclawHome = setupOpenClawConfig(tmpRoot);
    const env = { ...process.env, HOME: tmpRoot, OPENCLAW_HOME: openclawHome };

    runCli(['onboard', '--yes', '--json'], env);
    runCli(['task', 'create', '--title', 'existing', '--description', 'existing state', '--required-agent', 'qa-main', '--json'], env);
    const { legacyDir } = createLegacyFixture(tmpRoot);

    let failed = false;
    try {
      runCli(['migrate', 'import-orchestration', '--from', legacyDir, '--yes'], env);
    } catch (error) {
      failed = true;
      const stderr = (error as { stderr?: string }).stderr ?? '';
      expect(stderr).toContain('refusing to import into non-empty runtime state');
      expect((error as { status?: number }).status).toBe(3);
    }

    expect(failed).toBe(true);

    let jsonFailed = false;
    try {
      runCli(['migrate', 'import-orchestration', '--from', legacyDir, '--yes', '--json'], env);
    } catch (error) {
      jsonFailed = true;
      const failure = error as { status?: number; stdout?: string; stderr?: string };
      expect(failure.status).toBe(3);
      expect(failure.stderr ?? '').toBe('');
      expect(JSON.parse(failure.stdout ?? '')).toMatchObject({
        ok: false,
        outcome: 'rejected',
        snapshotUnchanged: true,
        error: {
          code: 'invalid_state',
          message: expect.stringContaining('refusing to import into non-empty runtime state'),
        },
      });
    }
    expect(jsonFailed).toBe(true);
  });
  it('rejects malformed present legacy JSON before creating destination state', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-migrate-malformed-'));
    const { legacyDir, taskId } = createLegacyFixture(tmpRoot);
    const malformedPath = path.join(legacyDir, 'tasks', `${taskId}.meta.json`);
    fs.writeFileSync(malformedPath, '{"schemaVersion":1,"taskId":');
    const destination = createDestinationPaths(path.join(tmpRoot, 'destination'));

    expect(() => importOrchestrationState(destination, { fromDir: legacyDir }))
      .toThrow(`invalid legacy JSON ${malformedPath}`);
    expect(fs.existsSync(destination.baseDir)).toBe(false);
  });

  it('reports a failed post-write gate when rebuilt task status projection differs', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-migrate-projection-'));
    const { legacyDir, taskId } = createLegacyFixture(tmpRoot);
    const destination = createDestinationPaths(path.join(tmpRoot, 'destination'));
    const targetMeta = path.join(destination.tasksDir, `${taskId}.meta.json`);
    const originalRename = fs.renameSync.bind(fs);
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      originalRename(source, target);
      if (String(target) === destination.indexFile) {
        const metadata = JSON.parse(fs.readFileSync(targetMeta, 'utf8')) as Record<string, unknown>;
        metadata.status = 'OPEN';
        fs.writeFileSync(targetMeta, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');
      }
    });

    try {
      const result = importOrchestrationState(destination, { fromDir: legacyDir });
      expect(result.ok).toBe(false);
      expect(result.parity.statusBuckets).toBe(false);
      expect(result.parity.activeTasks).toBe(false);
      expect(result.stateCheck).toMatchObject({
        ok: false,
        canonicalIndex: false,
        statusBuckets: false,
        activeTasks: false,
      });
    } finally {
      rename.mockRestore();
    }
  });

  it('derives merged-only evidence membership and completion from normalized items', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-migrate-merged-only-'));
    const { legacyDir, taskId } = createLegacyFixture(tmpRoot);
    const sourceEvidenceDir = path.join(legacyDir, 'evidence', taskId);
    fs.rmSync(path.join(sourceEvidenceDir, 'qa-main.json'));
    fs.writeFileSync(path.join(sourceEvidenceDir, '_merged.json'), `${JSON.stringify({
      taskId,
      requiredAgents: ['qa-main'],
      presentAgents: [],
      missingAgents: ['qa-main'],
      qaAgentId: 'qa-main',
      qaPresent: false,
      qaVerification: {
        required: true,
        mappingCount: 0,
        mappings: [],
        complete: true,
      },
      complete: true,
      items: [{
        agentId: 'qa-main',
        runId: 'run-qa-001',
        sessionKey: 'agent:qa-main:subagent:qa-session-001',
        sessionId: 'qa-session-id-001',
        evidence: { summary: 'merged-only QA evidence' },
      }],
    }, null, 2)}\n`);

    const destination = createDestinationPaths(path.join(tmpRoot, 'destination'));
    const result = importOrchestrationState(destination, { fromDir: legacyDir });
    expect(result.ok).toBe(true);

    const merged = JSON.parse(fs.readFileSync(
      path.join(destination.evidenceDir, taskId, '_merged.json'),
      'utf8',
    )) as {
      presentAgents: string[];
      missingAgents: string[];
      qaPresent: boolean;
      qaVerification: { required: boolean; complete: boolean };
      complete: boolean;
      items: Array<{ agentId: string }>;
    };
    expect(merged).toMatchObject({
      presentAgents: ['qa-main'],
      missingAgents: [],
      qaPresent: true,
      qaVerification: { required: true, complete: true },
      complete: true,
      items: [{ agentId: 'qa-main' }],
    });
  });
});
