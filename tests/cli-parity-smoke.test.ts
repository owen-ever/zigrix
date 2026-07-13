import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { execFileSync, spawnSync } from 'node:child_process';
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

type CliSnapshot = {
  taskId: string;
  revision: number;
  status: string;
  reviewPolicy: {
    qa: { required: boolean; agentId: string | null };
    security: { required: boolean; agentIds: string[] };
  };
  units: Array<{
    id: string;
    currentAssignmentEpoch?: number;
    submissions: Array<{ id: string; digest: string; artifactPath: string }>;
  }>;
};

function runCli(args: string[], env: NodeJS.ProcessEnv): Record<string, unknown> {
  const raw = execFileSync(nodeBin, ['dist/index.js', ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env,
  });
  return JSON.parse(raw) as Record<string, unknown>;
}

function committedSnapshot(result: Record<string, unknown>): CliSnapshot {
  expect(result.ok).toBe(true);
  return result.snapshot as CliSnapshot;
}

describe('cli parity smoke', () => {
  it('runs the typed task lifecycle through the built CLI', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-cli-'));
    const openclawHome = setupOpenClawConfig(tmpRoot);
    const env = { ...process.env, HOME: tmpRoot, OPENCLAW_HOME: openclawHome };
    const orchestratorSessionKey = 'agent:orch-main:subagent:cli-orchestrator';
    const orchestratorSessionId = 'cli-orchestrator';
    const workerSessionKey = 'agent:qa-main:subagent:cli-qa';
    const workerSessionId = 'cli-qa';
    const unitId = 'qa-smoke';
    const label = '[qa-main] cli-parity-smoke';
    const orchestratorOptions = [
      '--orchestrator-agent-id', 'orch-main',
      '--orchestrator-session-key', orchestratorSessionKey,
      '--orchestrator-session-id', orchestratorSessionId,
      '--orchestrator-binding-epoch', '1',
    ];

    runCli(['onboard', '--yes', '--json'], env);
    const created = committedSnapshot(runCli([
      'task', 'create',
      '--title', 'CLI task',
      '--description', 'typed lifecycle smoke',
      '--required-agent', 'qa-main',
      '--project-dir', tmpRoot,
      '--json',
    ], env));
    expect(created.reviewPolicy).toEqual({
      qa: { required: true, agentId: 'qa-main' },
      security: { required: false, agentIds: [] },
    });

    runCli(['agent', 'set-role', 'qa-main', '--role', 'security', '--json'], env);
    const statusAfterRoleChange = runCli(
      ['task', 'status', created.taskId, '--json'],
      env,
    ) as CliSnapshot;
    expect(statusAfterRoleChange.reviewPolicy).toEqual(created.reviewPolicy);
    const bound = committedSnapshot(runCli([
      'task', 'bind-orchestrator',
      '--task-id', created.taskId,
      '--command-id', 'cli-parity-bind',
      '--expected-revision', String(created.revision),
      '--agent-id', 'orch-main',
      '--session-key', orchestratorSessionKey,
      '--session-id', orchestratorSessionId,
      '--json',
    ], env));
    const started = committedSnapshot(runCli([
      'task', 'start', created.taskId,
      '--command-id', 'cli-parity-start',
      '--expected-revision', String(bound.revision),
      ...orchestratorOptions,
      '--json',
    ], env));
    const prepared = committedSnapshot(runCli([
      'worker', 'prepare',
      '--task-id', created.taskId,
      '--command-id', 'cli-parity-prepare',
      '--expected-revision', String(started.revision),
      '--unit-id', unitId,
      '--title', 'QA smoke',
      '--owner', 'qa-main',
      '--worker-agent-id', 'qa-main',
      '--eligible-agent', 'qa-main',
      '--label', label,
      '--project-dir', tmpRoot,
      '--prompt-digest', 'cli-parity-prompt-v1',
      ...orchestratorOptions,
      '--json',
    ], env));
    const assignmentEpoch = prepared.units.find((unit) => unit.id === unitId)?.currentAssignmentEpoch;
    expect(assignmentEpoch).toBe(1);

    const registered = committedSnapshot(runCli([
      'worker', 'register',
      '--task-id', created.taskId,
      '--command-id', 'cli-parity-register',
      '--expected-revision', String(prepared.revision),
      '--unit-id', unitId,
      '--assignment-epoch', String(assignmentEpoch),
      '--worker-agent-id', 'qa-main',
      '--label', label,
      '--project-dir', tmpRoot,
      '--session-key', workerSessionKey,
      '--session-id', workerSessionId,
      '--run-id', 'cli-qa-run',
      ...orchestratorOptions,
      '--json',
    ], env));
    const submitted = committedSnapshot(runCli([
      'worker', 'submit',
      '--task-id', created.taskId,
      '--command-id', 'cli-parity-submit',
      '--expected-revision', String(registered.revision),
      '--unit-id', unitId,
      '--assignment-epoch', String(assignmentEpoch),
      '--agent-id', 'qa-main',
      '--session-key', workerSessionKey,
      '--session-id', workerSessionId,
      '--run-id', 'cli-qa-run',
      '--payload', JSON.stringify({
        summary: 'QA submission without verification mappings',
      }),
      '--json',
    ], env));
    const submission = submitted.units.find((unit) => unit.id === unitId)?.submissions[0];
    expect(submission).toBeTruthy();

    const approved = committedSnapshot(runCli([
      'worker', 'approve',
      '--task-id', created.taskId,
      '--command-id', 'cli-parity-approve',
      '--expected-revision', String(submitted.revision),
      '--unit-id', unitId,
      '--submission-id', submission!.id,
      '--digest', submission!.digest,
      '--artifact-path', submission!.artifactPath,
      ...orchestratorOptions,
      '--json',
    ], env));
    const rejectedFinalize = spawnSync(nodeBin, [
      'dist/index.js',
      'task', 'finalize', created.taskId,
      '--command-id', 'cli-parity-finalize-missing-review',
      '--expected-revision', String(approved.revision),
      ...orchestratorOptions,
      '--json',
    ], { cwd: repoRoot, env, encoding: 'utf8' });
    expect(rejectedFinalize.status).not.toBe(0);
    expect(rejectedFinalize.stderr).toBe('');
    expect(JSON.parse(rejectedFinalize.stdout)).toMatchObject({
      ok: false,
      error: { code: 'approval_required' },
      missingApprovals: ['qa'],
      snapshotUnchanged: true,
    });

    const verificationUnitId = 'qa-verification';
    const verificationLabel = '[qa-main] cli-parity-verification';
    const verificationPrepared = committedSnapshot(runCli([
      'worker', 'prepare',
      '--task-id', created.taskId,
      '--command-id', 'cli-parity-verification-prepare',
      '--expected-revision', String(approved.revision),
      '--unit-id', verificationUnitId,
      '--title', 'QA verification',
      '--owner', 'qa-main',
      '--worker-agent-id', 'qa-main',
      '--eligible-agent', 'qa-main',
      '--label', verificationLabel,
      '--project-dir', tmpRoot,
      '--prompt-digest', 'cli-parity-verification-prompt-v1',
      ...orchestratorOptions,
      '--json',
    ], env));
    const verificationAssignmentEpoch = verificationPrepared.units
      .find((unit) => unit.id === verificationUnitId)?.currentAssignmentEpoch;
    expect(verificationAssignmentEpoch).toBe(1);

    const verificationRegistered = committedSnapshot(runCli([
      'worker', 'register',
      '--task-id', created.taskId,
      '--command-id', 'cli-parity-verification-register',
      '--expected-revision', String(verificationPrepared.revision),
      '--unit-id', verificationUnitId,
      '--assignment-epoch', String(verificationAssignmentEpoch),
      '--worker-agent-id', 'qa-main',
      '--label', verificationLabel,
      '--project-dir', tmpRoot,
      '--session-key', workerSessionKey,
      '--session-id', workerSessionId,
      '--run-id', 'cli-qa-verification-run',
      ...orchestratorOptions,
      '--json',
    ], env));
    const verificationSubmitted = committedSnapshot(runCli([
      'worker', 'submit',
      '--task-id', created.taskId,
      '--command-id', 'cli-parity-verification-submit',
      '--expected-revision', String(verificationRegistered.revision),
      '--unit-id', verificationUnitId,
      '--assignment-epoch', String(verificationAssignmentEpoch),
      '--agent-id', 'qa-main',
      '--session-key', workerSessionKey,
      '--session-id', workerSessionId,
      '--run-id', 'cli-qa-verification-run',
      '--payload', JSON.stringify({
        summary: 'typed CLI smoke complete',
        verification: {
          mappings: [
            {
              dod: 'typed task lifecycle completes through the built CLI',
              test: 'tests/cli-parity-smoke.test.ts',
            },
          ],
        },
      }),
      '--json',
    ], env));
    const verificationSubmission = verificationSubmitted.units
      .find((unit) => unit.id === verificationUnitId)?.submissions[0];
    expect(verificationSubmission).toBeTruthy();

    const verificationApproved = committedSnapshot(runCli([
      'worker', 'approve',
      '--task-id', created.taskId,
      '--command-id', 'cli-parity-verification-approve',
      '--expected-revision', String(verificationSubmitted.revision),
      '--unit-id', verificationUnitId,
      '--submission-id', verificationSubmission!.id,
      '--digest', verificationSubmission!.digest,
      '--artifact-path', verificationSubmission!.artifactPath,
      ...orchestratorOptions,
      '--json',
    ], env));
    const finalized = runCli([
      'task', 'finalize', created.taskId,
      '--command-id', 'cli-parity-finalize',
      '--expected-revision', String(verificationApproved.revision),
      ...orchestratorOptions,
      '--json',
    ], env) as { ok: boolean; status: string; revision: number };
    expect(finalized.ok).toBe(true);
    expect(finalized.status).toBe('DONE_PENDING_REPORT');

    const reported = runCli([
      'task', 'report', created.taskId,
      '--command-id', 'cli-parity-report',
      '--expected-revision', String(finalized.revision),
      ...orchestratorOptions,
      '--json',
    ], env) as { ok: boolean; status: string; revision: number };
    expect(reported.ok).toBe(true);
    expect(reported.status).toBe('REPORTED');

    const report = runCli(['report', 'render', '--task-id', created.taskId, '--json'], env) as {
      report: string;
    };
    expect(report.report).toContain('진행 요약');
  });
});
