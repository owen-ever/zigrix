import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cliPath = path.join(repoRoot, 'dist', 'index.js');
const home = process.env.HOME?.trim() ? path.resolve(process.env.HOME) : null;
const stepDelayMs = parseStepDelay(process.env.E2E_STEP_DELAY_MS);
const runToken = `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 12)}`;

function parseStepDelay(raw) {
  if (raw === undefined || raw === '') return 1500;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('E2E_STEP_DELAY_MS must be a non-negative integer');
  }
  return value;
}

function sleep(milliseconds) {
  return milliseconds === 0
    ? Promise.resolve()
    : new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function runCli(args) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: process.env,
    maxBuffer: 10 * 1024 * 1024,
  });

  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `CLI command failed (${args.join(' ')}) with exit code ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }

  let payload;
  try {
    payload = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`CLI command returned invalid JSON (${args.join(' ')}): ${result.stdout}`, {
      cause: error,
    });
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error(`CLI command returned a non-object JSON payload: ${args.join(' ')}`);
  }
  if (payload.ok === false) {
    throw new Error(`CLI command was rejected (${args.join(' ')}): ${result.stdout}`);
  }
  return payload;
}

function snapshotOf(payload, stage) {
  const snapshot = payload.snapshot;
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new Error(`${stage} did not return a task snapshot`);
  }
  if (typeof snapshot.taskId !== 'string' || !Number.isSafeInteger(snapshot.revision)) {
    throw new Error(`${stage} returned an invalid task snapshot`);
  }
  return snapshot;
}

function describeResult(payload) {
  const snapshot = payload.snapshot && typeof payload.snapshot === 'object' ? payload.snapshot : payload;
  const details = [];
  if (typeof snapshot.taskId === 'string') details.push(`task=${snapshot.taskId}`);
  if (typeof snapshot.status === 'string') details.push(`status=${snapshot.status}`);
  if (Number.isSafeInteger(snapshot.revision)) details.push(`revision=${snapshot.revision}`);
  if (typeof payload.event === 'string') details.push(`event=${payload.event}`);
  return details.length > 0 ? ` (${details.join(', ')})` : '';
}

async function stage(label, args) {
  console.log(`[docker-scenario] ${label}`);
  const payload = runCli([...args, '--json']);
  console.log(`[docker-scenario] completed${describeResult(payload)}`);
  await sleep(stepDelayMs);
  return payload;
}

function makeTaskContext(kind) {
  const idStem = `${kind}-${runToken}`;
  const taskId = `E2E-${idStem}`;
  const orchestratorSessionId = `e2e-orch-${idStem}`;
  const workerSessionId = `e2e-qa-${idStem}`;
  return {
    taskId,
    orchestrator: {
      agentId: 'orch-main',
      sessionId: orchestratorSessionId,
      sessionKey: `agent:orch-main:subagent:${orchestratorSessionId}`,
      bindingEpoch: null,
    },
    worker: {
      agentId: 'qa-main',
      sessionId: workerSessionId,
      sessionKey: `agent:qa-main:subagent:${workerSessionId}`,
      runId: `run-${idStem}`,
    },
    command(operation) {
      return `${taskId}-${operation}-${crypto.randomUUID()}`;
    },
  };
}

function orchestratorOptions(context) {
  if (!Number.isSafeInteger(context.orchestrator.bindingEpoch)) {
    throw new Error(`Orchestrator binding epoch is unavailable for ${context.taskId}`);
  }
  return [
    '--orchestrator-agent-id',
    context.orchestrator.agentId,
    '--orchestrator-session-key',
    context.orchestrator.sessionKey,
    '--orchestrator-session-id',
    context.orchestrator.sessionId,
    '--orchestrator-binding-epoch',
    String(context.orchestrator.bindingEpoch),
  ];
}

async function createTask(context, title, description, requiredQa) {
  const args = [
    'task',
    'create',
    '--task-id',
    context.taskId,
    '--command-id',
    context.command('create'),
    '--title',
    title,
    '--description',
    description,
    '--scale',
    'normal',
    '--project-dir',
    home,
    '--requested-by',
    'docker-e2e-simulator',
  ];
  if (requiredQa) args.push('--required-agent', 'qa-main');
  return snapshotOf(await stage(`${context.taskId}: CREATE`, args), 'CREATE');
}

async function bindAndStart(context, created) {
  const bound = snapshotOf(
    await stage(`${context.taskId}: BIND orchestrator`, [
      'task',
      'bind-orchestrator',
      '--task-id',
      context.taskId,
      '--command-id',
      context.command('bind'),
      '--expected-revision',
      String(created.revision),
      '--agent-id',
      context.orchestrator.agentId,
      '--session-key',
      context.orchestrator.sessionKey,
      '--session-id',
      context.orchestrator.sessionId,
    ]),
    'BIND',
  );
  const bindingEpoch = bound.orchestrator?.bindingEpoch;
  if (!Number.isSafeInteger(bindingEpoch)) {
    throw new Error(`BIND did not return an orchestrator binding epoch for ${context.taskId}`);
  }
  context.orchestrator.bindingEpoch = bindingEpoch;

  return snapshotOf(
    await stage(`${context.taskId}: START`, [
      'task',
      'start',
      context.taskId,
      '--command-id',
      context.command('start'),
      '--expected-revision',
      String(bound.revision),
      ...orchestratorOptions(context),
    ]),
    'START',
  );
}

async function prepareAndRegister(context, started, unitId, title) {
  const label = `[qa-main] ${context.taskId}`;
  const prepared = snapshotOf(
    await stage(`${context.taskId}: PREPARE ${unitId}`, [
      'worker',
      'prepare',
      '--task-id',
      context.taskId,
      '--command-id',
      context.command(`prepare-${unitId}`),
      '--expected-revision',
      String(started.revision),
      '--unit-id',
      unitId,
      '--title',
      title,
      '--owner',
      context.worker.agentId,
      '--worker-agent-id',
      context.worker.agentId,
      '--eligible-agent',
      context.worker.agentId,
      '--label',
      label,
      '--project-dir',
      home,
      '--prompt-digest',
      `docker-e2e-${runToken}-${unitId}`,
      ...orchestratorOptions(context),
    ]),
    'PREPARE',
  );
  const unit = prepared.units?.find((candidate) => candidate.id === unitId);
  const assignmentEpoch = unit?.currentAssignmentEpoch;
  if (!Number.isSafeInteger(assignmentEpoch)) {
    throw new Error(`PREPARE did not return an assignment epoch for ${context.taskId}/${unitId}`);
  }

  const registered = snapshotOf(
    await stage(`${context.taskId}: REGISTER QA worker`, [
      'worker',
      'register',
      '--task-id',
      context.taskId,
      '--command-id',
      context.command(`register-${unitId}`),
      '--expected-revision',
      String(prepared.revision),
      '--unit-id',
      unitId,
      '--assignment-epoch',
      String(assignmentEpoch),
      '--worker-agent-id',
      context.worker.agentId,
      '--label',
      label,
      '--project-dir',
      home,
      '--session-key',
      context.worker.sessionKey,
      '--session-id',
      context.worker.sessionId,
      '--run-id',
      context.worker.runId,
      ...orchestratorOptions(context),
    ]),
    'REGISTER',
  );
  return { registered, assignmentEpoch };
}

async function createRegisteredWorkerTask() {
  const context = makeTaskContext('ACTIVE');
  console.log(`\n[docker-scenario] Task 1/3: active QA worker (${context.taskId})`);
  const created = await createTask(
    context,
    'Docker E2E: QA worker active',
    'An in-progress task with a registered QA worker and a visible progress event.',
    true,
  );
  const started = await bindAndStart(context, created);
  const unitId = 'qa-observer';
  const { registered } = await prepareAndRegister(context, started, unitId, 'Observe active QA work');
  await stage(`${context.taskId}: PROGRESS event`, [
    'task',
    'progress',
    '--task-id',
    context.taskId,
    '--actor',
    context.worker.agentId,
    '--unit-id',
    unitId,
    '--work-package',
    'docker-dashboard-demo',
    '--message',
    'QA worker is actively exercising the Docker-local scenario.',
  ]);
  if (registered.status !== 'IN_PROGRESS') {
    throw new Error(`Expected ${context.taskId} to remain IN_PROGRESS, got ${registered.status}`);
  }
  return context.taskId;
}

async function createBlockedRequestTask() {
  const context = makeTaskContext('BLOCK-REQUEST');
  console.log(`\n[docker-scenario] Task 2/3: unresolved block request (${context.taskId})`);
  const created = await createTask(
    context,
    'Docker E2E: operator decision pending',
    'An in-progress task carrying an unresolved operator block request.',
    false,
  );
  const started = await bindAndStart(context, created);
  const requested = snapshotOf(
    await stage(`${context.taskId}: BLOCK REQUEST (left unresolved)`, [
      'task',
      'block-request',
      context.taskId,
      '--command-id',
      context.command('block-request'),
      '--reason',
      'operator_blocked',
    ]),
    'BLOCK REQUEST',
  );
  if (requested.status !== 'IN_PROGRESS') {
    throw new Error(`Expected ${context.taskId} to remain IN_PROGRESS, got ${requested.status}`);
  }
  if (requested.revision !== started.revision) {
    throw new Error(`Block request unexpectedly changed the task revision for ${context.taskId}`);
  }
  return context.taskId;
}

async function createCompletedLifecycleTask() {
  const context = makeTaskContext('COMPLETE');
  console.log(`\n[docker-scenario] Task 3/3: complete QA-bound lifecycle (${context.taskId})`);
  const created = await createTask(
    context,
    'Docker E2E: completed QA lifecycle',
    'A complete QA-bound lifecycle driven exclusively through the public Zigrix CLI.',
    true,
  );
  const started = await bindAndStart(context, created);
  const unitId = 'qa-lifecycle';
  const { registered, assignmentEpoch } = await prepareAndRegister(
    context,
    started,
    unitId,
    'Verify the Docker-local lifecycle',
  );

  const submitted = snapshotOf(
    await stage(`${context.taskId}: SUBMIT QA evidence`, [
      'worker',
      'submit',
      '--task-id',
      context.taskId,
      '--command-id',
      context.command('submit'),
      '--expected-revision',
      String(registered.revision),
      '--unit-id',
      unitId,
      '--assignment-epoch',
      String(assignmentEpoch),
      '--agent-id',
      context.worker.agentId,
      '--session-key',
      context.worker.sessionKey,
      '--session-id',
      context.worker.sessionId,
      '--run-id',
      context.worker.runId,
      '--payload',
      JSON.stringify({
        summary: 'Docker-local QA lifecycle completed successfully.',
        verification: {
          mappings: [
            {
              dod: 'The public CLI completes the QA-bound lifecycle without external gateway dependencies.',
              test: 'docker-scenario CREATE through REPORT command sequence',
            },
          ],
        },
      }),
    ]),
    'SUBMIT',
  );

  const unit = submitted.units?.find((candidate) => candidate.id === unitId);
  const submission = unit?.submissions?.at(-1);
  if (
    !submission ||
    typeof submission.id !== 'string' ||
    typeof submission.digest !== 'string' ||
    typeof submission.artifactPath !== 'string'
  ) {
    throw new Error(`SUBMIT did not return approval coordinates for ${context.taskId}/${unitId}`);
  }

  const approved = snapshotOf(
    await stage(`${context.taskId}: APPROVE QA result`, [
      'worker',
      'approve',
      '--task-id',
      context.taskId,
      '--command-id',
      context.command('approve'),
      '--expected-revision',
      String(submitted.revision),
      '--unit-id',
      unitId,
      '--submission-id',
      submission.id,
      '--digest',
      submission.digest,
      '--artifact-path',
      submission.artifactPath,
      ...orchestratorOptions(context),
    ]),
    'APPROVE',
  );

  const finalized = await stage(`${context.taskId}: FINALIZE`, [
    'task',
    'finalize',
    context.taskId,
    '--command-id',
    context.command('finalize'),
    '--expected-revision',
    String(approved.revision),
    ...orchestratorOptions(context),
  ]);
  if (finalized.status !== 'DONE_PENDING_REPORT' || !Number.isSafeInteger(finalized.revision)) {
    throw new Error(`FINALIZE did not produce DONE_PENDING_REPORT for ${context.taskId}`);
  }

  const reported = await stage(`${context.taskId}: REPORT`, [
    'task',
    'report',
    context.taskId,
    '--command-id',
    context.command('report'),
    '--expected-revision',
    String(finalized.revision),
    ...orchestratorOptions(context),
  ]);
  if (reported.status !== 'REPORTED') {
    throw new Error(`REPORT did not produce REPORTED for ${context.taskId}`);
  }
  return context.taskId;
}

async function main() {
  if (!home) throw new Error('HOME must be set for the Docker E2E scenario');
  if (!fs.existsSync(cliPath)) throw new Error(`Built Zigrix CLI not found at ${cliPath}`);

  console.log(`[docker-scenario] run=${runToken} HOME=${home} stepDelayMs=${stepDelayMs}`);
  const activeTaskId = await createRegisteredWorkerTask();
  const blockRequestTaskId = await createBlockedRequestTask();
  const completedTaskId = await createCompletedLifecycleTask();

  console.log('\n[docker-scenario] Scenario complete; task state is preserved for dashboard inspection.');
  console.log(
    JSON.stringify({
      ok: true,
      runToken,
      tasks: {
        activeQaWorker: activeTaskId,
        unresolvedBlockRequest: blockRequestTaskId,
        completedQaLifecycle: completedTaskId,
      },
    }),
  );
}

main().catch((error) => {
  console.error(`[docker-scenario] ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exitCode = 1;
});
