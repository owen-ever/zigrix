import {
  createHash,
  generateKeyPairSync,
  randomUUID,
  sign,
  type KeyObject,
} from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { buildDefaultConfig } from '../src/config/defaults.js';
import type { ZigrixConfig } from '../src/config/schema.js';
import {
  EventSequencer,
  MAX_CANONICAL_RECORD_BYTES,
  hashGoalFile,
  hashGoalRecord,
  projectionCursorReceiptSigningBytes,
  resolveProjectionCursorReceiptPath,
  resolveProjectionProducerRegistryPath,
  type EventSequencerFaultStage,
  type ProjectionCursorReceipt,
  type ProjectionCursorReceiptClaims,
  validateEventSequencerState,
} from '../src/state/event-sequencer.js';
import type {
  MutationDelivery,
  MutationEvent,
  MutationDeliveryProof,
} from '../src/state/mutation-coordinator.js';
import { appendCanonicalEvent, appendEvent } from '../src/state/events.js';
import { bootstrapGoalRecord, type GoalRecord } from '../src/state/goals.js';
import {
  ensureBaseState,
  resolveEventSequencerLogPath,
  resolveEventSequencerLockPath,
  resolveEventSequencerStatePath,
  resolveGoalPath,
  resolveGoalJournalPath,
  resolvePaths,
  resolveSnapshotPath,
  type ZigrixPaths,
} from '../src/state/paths.js';
import {
  writeDeliberateGoalFixtureBytes,
  writeDeliberateGoalFixtureRawBytes,
} from './helpers/goal-store.js';

const TS = '2026-07-13T00:00:00.000Z';
function checkpoint(throughEventId: string) {
  return {
    schemaVersion: 1 as const,
    kind: 'event_command_ledger_checkpoint' as const,
    throughEventId,
    checkpoint: { ledgerThroughEventId: throughEventId },
  };
}
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left === right ? 0 : left < right ? -1 : 1)
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function cursors(throughEventId: string) {
  return { goals: throughEventId, tasks: throughEventId, index: throughEventId };
}
const projectionProducerKeys = new Map<string, KeyObject>();

function projectionHash(domain: string, value: unknown): string {
  return createHash('sha256').update(`${domain}\0${stableJson(value)}`).digest('hex');
}

function writeProjectionReceipt(
  paths: ZigrixPaths,
  throughEventId: string,
  projectionCursors: Record<string, string> = cursors(throughEventId),
): ProjectionCursorReceipt {
  let privateKey = projectionProducerKeys.get(paths.baseDir);
  if (!privateKey) {
    const keyPair = generateKeyPairSync('ed25519');
    privateKey = keyPair.privateKey;
    projectionProducerKeys.set(paths.baseDir, privateKey);
    fs.writeFileSync(
      resolveProjectionProducerRegistryPath(paths),
      `${JSON.stringify({
        schemaVersion: 1,
        kind: 'event_projection_producer_registry',
        producerId: 'test-projection-producer',
        producerGeneration: '1',
        producerVersion: '1',
        publicKeyPem: keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      }, null, 2)}\n`,
    );
  }
  const claims = {
    schemaVersion: 1,
    kind: 'event_projection_cursor_receipt',
    producerId: 'test-projection-producer',
    producerGeneration: '1',
    producerVersion: '1',
    throughEventId,
    projectionCursors,
    projectionCursorsHash: projectionHash(
      'zigrix:event-projection-cursors:v1',
      projectionCursors,
    ),
  } as ProjectionCursorReceiptClaims;
  const receipt: ProjectionCursorReceipt = {
    ...claims,
    proofBytes: sign(
      null,
      projectionCursorReceiptSigningBytes(claims),
      privateKey,
    ).toString('base64'),
  };
  const receiptPath = resolveProjectionCursorReceiptPath(paths, throughEventId);
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

function createPaths(): ZigrixPaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-event-sequencer-'));
  const paths = resolvePaths(
    buildDefaultConfig(path.join(root, 'state')) as unknown as ZigrixConfig,
  );
  ensureBaseState(paths);
  return paths;
}
function rewriteSequencerState(
  paths: ZigrixPaths,
  mutate: (state: { reservations: Array<Record<string, unknown>> }) => void,
): void {
  const statePath = resolveEventSequencerStatePath(paths);
  const witnessPath = path.join(paths.baseDir, 'event-sequencer-authority.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
    reservations: Array<Record<string, unknown>>;
  };
  mutate(state);
  const stateHash = createHash('sha256')
    .update(`zigrix:event-sequencer-state:v1\0${stableJson(validateEventSequencerState(state))}`)
    .digest('hex');
  const witness = JSON.parse(fs.readFileSync(witnessPath, 'utf8')) as {
    committedState: unknown;
    committedStateHash: string;
  };
  witness.committedState = state;
  witness.committedStateHash = stateHash;
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
  fs.writeFileSync(witnessPath, `${JSON.stringify(witness, null, 2)}\n`);
  // This constructs a coherent legacy fixture, including its trusted recovery domain.
  const floorPath = authorityFloorPath(paths);
  const floor = fs.readFileSync(floorPath, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  floor.at(-1).stateHash = stateHash;
  fs.writeFileSync(floorPath, `${floor.map((record) => JSON.stringify(record)).join('\n')}\n`);
}

function authorityFloorPath(paths: ZigrixPaths): string {
  const baseDir = fs.realpathSync.native(paths.baseDir);
  const digest = createHash('sha256').update(baseDir).digest('hex');
  return path.join(path.dirname(baseDir), `.zigrix-event-authority-floor-${digest}.jsonl`);
}

function operation(goalId: string) {
  return {
    operationId: `create-${goalId}`,
    goalId,
    allowedOperation: 'create_goal' as const,
    actor: {
      actorKind: 'administrator' as const,
      principalId: 'admin',
      bindingGeneration: 0,
    },
    expectedGoalRevision: 0,
    ingressSeq: null,
    submittedAt: TS,
  };
}

function goal(goalId: string, revision = 0): GoalRecord {
  return {
    schemaVersion: 1,
    kind: 'goal',
    goalId,
    revision,
    status: 'open',
    taskMemberships: [],
    dagEdges: [],
    coordinatorBinding: {
      coordinatorAgentId: null,
      bindingGeneration: 0,
      changedBy: operation(goalId),
      changedAt: TS,
    },
    administratorBindingGeneration: 0,
    approvals: [],
    legacyProvenance: [],
    createdAt: TS,
    updatedAt: TS,
  };
}

function writeAndPoint(paths: ZigrixPaths, record: GoalRecord) {
  const goalPath = record.revision === 0
    ? bootstrapGoalRecord(paths, record)
    : writeDeliberateGoalFixtureBytes(paths, record);
  return {
    goalId: record.goalId,
    revision: record.revision,
    hash: hashGoalFile(goalPath),
  };
}

function faultAt(stage: EventSequencerFaultStage) {
  return (observed: EventSequencerFaultStage) => {
    if (observed === stage) throw new Error(`injected ${stage}`);
  };
}

function spawnChildAppend(
  paths: ZigrixPaths,
  operationId: string,
  plannedGoal: ReturnType<typeof writeAndPoint> | null,
): { ready: Promise<void>; start: () => void; done: Promise<void> } {
  const moduleUrl = pathToFileURL(path.resolve('src/state/event-sequencer.ts')).href;
  const source = `
    const { EventSequencer } = await import(process.env.SEQUENCER_MODULE);
    const paths = JSON.parse(process.env.SEQUENCER_PATHS);
    const plannedGoal = JSON.parse(process.env.SEQUENCER_GOAL);
    process.stdout.write('ready\\n');
    await new Promise((resolve) => process.stdin.once('data', resolve));
    new EventSequencer(paths).append({
      operationId: process.env.SEQUENCER_OPERATION,
      plannedGoal,
      event: { event: 'child_commit', goalId: plannedGoal?.goalId ?? null },
    });
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', source], {
    env: {
      ...process.env,
      SEQUENCER_MODULE: moduleUrl,
      SEQUENCER_PATHS: JSON.stringify(paths),
      SEQUENCER_OPERATION: operationId,
      SEQUENCER_GOAL: JSON.stringify(plannedGoal),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.setEncoding('utf8');
    child.stdout.once('data', (chunk: string) => {
      if (chunk.includes('ready')) resolve();
      else reject(new Error(`child did not reach barrier: ${chunk}`));
    });
    child.once('error', reject);
  });
  const done = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`child append exited ${String(code)}: ${stderr}`));
    });
  });
  return { ready, start: () => child.stdin.end('go\n'), done };
}

describe('EventSequencer', () => {
  it('accepts a canonical base through a resolved ancestor and rejects an escaped durable target', () => {
    const canonicalPaths = createPaths();
    const canonicalRoot = path.dirname(canonicalPaths.baseDir);
    const aliasRoot = `${canonicalRoot}-alias`;
    const escapedRoot = fs.mkdtempSync(
      path.join(path.dirname(canonicalRoot), 'zigrix-event-sequencer-escaped-'),
    );
    fs.symlinkSync(canonicalRoot, aliasRoot, 'dir');

    try {
      const aliasedPaths = resolvePaths(
        buildDefaultConfig(
          path.join(aliasRoot, path.basename(canonicalPaths.baseDir)),
        ) as unknown as ZigrixConfig,
      );
      expect(new EventSequencer(aliasedPaths).state().nextEventId).toBe('1');

      const escapedPaths: ZigrixPaths = {
        ...aliasedPaths,
        eventSequencerStateFile: path.join(escapedRoot, 'state.json'),
      };
      expect(() => new EventSequencer(escapedPaths)).toThrow(
        /EventSequencer paths must be contained by baseDir/,
      );
    } finally {
      fs.rmSync(aliasRoot, { force: true });
      fs.rmSync(escapedRoot, { recursive: true, force: true });
    }
  });
  it('serializes barrier-synchronized multi-process appends into unique global IDs', async () => {
    const paths = createPaths();
    new EventSequencer(paths).state();
    const workers = Array.from({ length: 6 }, (_, index) => {
      const goalPointer = writeAndPoint(paths, goal(`goal-${index}`));
      return spawnChildAppend(paths, `goal-${index}-operation`, goalPointer);
    });
    await Promise.all(workers.map((worker) => worker.ready));
    for (const worker of workers) worker.start();
    await Promise.all(workers.map((worker) => worker.done));

    const sequencer = new EventSequencer(paths);
    const records = sequencer.readOrdered('1');
    expect(records.map((record) => record.eventId)).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(new Set(records.map((record) => record.operationId)).size).toBe(6);
    expect(sequencer.state()).toMatchObject({
      nextEventId: '7',
      resolvedHighWatermark: '6',
      retentionLowWatermark: '1',
    });
  }, 20_000);

  it('keeps uint64 IDs as exact decimal strings above Number.MAX_SAFE_INTEGER', () => {
    const validated = validateEventSequencerState({
      schemaVersion: 1,
      kind: 'event_sequencer_state',
      epoch: 'large-id-validation',
      nextEventId: '9007199254740993',
      resolvedHighWatermark: '9007199254740992',
      retentionLowWatermark: '1',
      reservations: [],
      compactedOperations: [],
      retentionProofHash: null,
    });

    expect(validated.nextEventId).toBe('9007199254740993');
    expect(validated.resolvedHighWatermark).toBe('9007199254740992');
  });

  it('tombstones a crash-reserved hole and never reuses its ID', () => {
    const paths = createPaths();
    const crashed = new EventSequencer(paths, { faultInjector: faultAt('after_reservation') });
    expect(() => crashed.append({
      operationId: 'crash-before-goal',
      plannedGoal: { goalId: 'missing', revision: 0, hash: 'not-committed' },
      event: { event: 'goal_created' },
    })).toThrow('injected after_reservation');

    const restarted = new EventSequencer(paths);
    const recovered = restarted.recover();
    expect(recovered.resolvedHighWatermark).toBe('1');
    expect(recovered.reservations[0]).toMatchObject({
      eventId: '1',
      status: 'tombstone',
    });
    expect(restarted.readOrdered('1')).toMatchObject([{
      kind: 'event_hole',
      eventId: '1',
      operationId: 'crash-before-goal',
    }]);

    const next = restarted.append({
      operationId: 'after-hole',
      plannedGoal: null,
      event: { event: 'continued' },
    });
    expect(next.eventId).toBe('2');
    expect(() => restarted.append({
      operationId: 'crash-before-goal',
      plannedGoal: { goalId: 'missing', revision: 0, hash: 'not-committed' },
      event: { event: 'goal_created' },
    })).toThrow('was resolved as event_hole 1');
  });

  it('reconstructs an event when the Goal pointer committed before a crash', () => {
    const paths = createPaths();
    new EventSequencer(paths).state();
    const record = goal('goal-after-commit');
    const plannedGoal = writeAndPoint(paths, record);
    fs.unlinkSync(resolveGoalPath(paths, record.goalId));

    const crashed = new EventSequencer(paths, { faultInjector: faultAt('after_commit') });
    expect(() => crashed.commit({
      operationId: 'commit-then-crash',
      goalId: record.goalId,
      plannedRevision: record.revision,
      plannedGoalHash: plannedGoal.hash,
      event: { event: 'goal_created', goalId: record.goalId },
    }, () => { bootstrapGoalRecord(paths, record); })).toThrow('injected after_commit');

    const restarted = new EventSequencer(paths);
    expect(restarted.reconcile(record.goalId, record.revision, 'commit-then-crash')).toMatchObject({
      kind: 'event',
      eventId: '1',
    });
    expect(restarted.state().resolvedHighWatermark).toBe('1');
    expect(restarted.readOrdered('1')).toMatchObject([{
      kind: 'event',
      eventId: '1',
      operationId: 'commit-then-crash',
      goal: plannedGoal,
      payload: { event: 'goal_created', goalId: record.goalId },
    }]);
  });

  it('keeps a Goal-visible cleanup completion reserved until its exact authoritative retry', () => {
    const paths = createPaths();
    new EventSequencer(paths).state();
    const original = goal('cleanup-postcondition');
    bootstrapGoalRecord(paths, original);
    const planned = { ...original, revision: original.revision + 1 };
    const event: MutationEvent = {
      operationId: 'cleanup-postcondition-operation', goalId: original.goalId,
      ingressSeq: '1', baseRevision: original.revision, plannedRevision: planned.revision,
      plannedGoalHash: hashGoalRecord(planned), requestHash: 'a'.repeat(64), authorityGeneration: 1,
      operationReference: {
        ...operation(original.goalId),
        operationId: 'cleanup-postcondition-operation', allowedOperation: 'complete_cleanup',
        actor: { actorKind: 'coordinator', principalId: 'coordinator', bindingGeneration: 1 },
        ingressSeq: '1',
      },
      event: { type: 'cleanup_completed' },
    };
    const crashed = new EventSequencer(paths, { faultInjector: faultAt('after_commit') });
    expect(() => crashed.commit(event, () => writeDeliberateGoalFixtureBytes(paths, planned)))
      .toThrow('injected after_commit');
    const restarted = new EventSequencer(paths);
    expect(restarted.state()).toMatchObject({
      resolvedHighWatermark: '0',
      reservations: [{ operationId: event.operationId, status: 'reserved' }],
    });
    let authoritativeRetries = 0;
    const proof = restarted.commit(event, () => { authoritativeRetries += 1; });
    expect(authoritativeRetries).toBe(1);
    expect(restarted.verifyCommit(event, proof)).toBe(true);
    expect(restarted.state().resolvedHighWatermark).toBe('1');
  });

  it('adopts a durable log append after a crash without duplicating it', () => {
    const paths = createPaths();
    const crashed = new EventSequencer(paths, { faultInjector: faultAt('after_log_append') });
    expect(() => crashed.append({
      operationId: 'logged-then-crash',
      plannedGoal: null,
      event: { event: 'command_state' },
    })).toThrow('injected after_log_append');

    const restarted = new EventSequencer(paths);
    expect(restarted.recover()).toMatchObject({
      nextEventId: '2',
      resolvedHighWatermark: '1',
      reservations: [{ eventId: '1', status: 'committed' }],
    });
    expect(restarted.readOrdered('1')).toHaveLength(1);
    expect(restarted.append({
      operationId: 'logged-then-crash',
      plannedGoal: null,
      event: { event: 'command_state' },
    })).toMatchObject({ eventId: '1', payload: { event: 'command_state' } });
    expect(() => restarted.append({
      operationId: 'logged-then-crash',
      plannedGoal: null,
      event: { event: 'conflicting-retry' },
    })).toThrow(/conflicting request/);
  });

  it('repairs a complete unterminated log frame and adopts it exactly once', () => {
    const paths = createPaths();
    const crashed = new EventSequencer(paths, { faultInjector: faultAt('after_log_append') });
    expect(() => crashed.append({
      operationId: 'unterminated-frame',
      plannedGoal: null,
      event: { event: 'framed' },
    })).toThrow('injected after_log_append');
    const logPath = resolveEventSequencerLogPath(paths);
    const bytes = fs.readFileSync(logPath, 'utf8');
    fs.writeFileSync(logPath, bytes.slice(0, -1));

    const recovered = new EventSequencer(paths);
    expect(recovered.recover()).toMatchObject({
      resolvedHighWatermark: '1',
      reservations: [{ eventId: '1', status: 'committed' }],
    });
    expect(fs.readFileSync(logPath, 'utf8').endsWith('\n')).toBe(true);
    expect(recovered.append({
      operationId: 'unterminated-frame',
      plannedGoal: null,
      event: { event: 'framed' },
    }).eventId).toBe('1');
  });

  it('repairs a torn tail only when it is bound to the reserved next event', () => {
    const paths = createPaths();
    const crashed = new EventSequencer(paths, { faultInjector: faultAt('after_reservation') });
    expect(() => crashed.append({
      operationId: 'torn-reserved',
      plannedGoal: null,
      event: { event: 'torn' },
    })).toThrow('injected after_reservation');
    fs.writeFileSync(resolveEventSequencerLogPath(paths), '{"schemaVersion":1,"kind":"event"');

    const recovered = new EventSequencer(paths);
    expect(recovered.recover()).toMatchObject({
      resolvedHighWatermark: '1',
      reservations: [{ eventId: '1', status: 'tombstone' }],
    });
    expect(recovered.append({
      operationId: 'after-torn',
      plannedGoal: null,
      event: { event: 'continued' },
    }).eventId).toBe('2');

    fs.writeFileSync(resolveEventSequencerLogPath(paths), '{unbound');
    expect(() => recovered.recover()).toThrow(/cannot be bound.*quarantine/);
  });

  it('returns the committed event idempotently after a post-resolution crash', () => {
    const paths = createPaths();
    const crashed = new EventSequencer(paths, { faultInjector: faultAt('after_resolution') });
    expect(() => crashed.append({
      operationId: 'resolved-then-crash',
      plannedGoal: null,
      event: { event: 'effect_applied' },
    })).toThrow('injected after_resolution');

    const restarted = new EventSequencer(paths);
    const retried = restarted.append({
      operationId: 'resolved-then-crash',
      plannedGoal: null,
      event: { event: 'effect_applied' },
    });
    expect(retried).toMatchObject({ eventId: '1', payload: { event: 'effect_applied' } });
    expect(() => restarted.append({
      operationId: 'resolved-then-crash',
      plannedGoal: null,
      event: { event: 'different-payload-must-not-append' },
    })).toThrow(/conflicting request/);
    expect(restarted.readOrdered('1')).toHaveLength(1);
  });

  it('recovers state and ordered replay after restart', () => {
    const paths = createPaths();
    const first = new EventSequencer(paths);
    first.append({ operationId: 'one', plannedGoal: null, event: { event: 'one' } });
    first.append({ operationId: 'two', plannedGoal: null, event: { event: 'two' } });

    const restarted = new EventSequencer(paths);
    expect(restarted.state()).toMatchObject({ nextEventId: '3', resolvedHighWatermark: '2' });
    expect(restarted.replay('0')).toMatchObject({
      kind: 'events',
      fromEventId: '1',
      throughEventId: '2',
      events: [{ eventId: '1' }, { eventId: '2' }],
    });
  });

  it('requires a durable snapshot and caught-up projections before retention', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.append({ operationId: 'one', plannedGoal: null, event: { event: 'one' } });
    sequencer.append({ operationId: 'two', plannedGoal: null, event: { event: 'two' } });

    writeProjectionReceipt(paths, '2');
    expect(() => sequencer.advanceRetention({
      throughEventId: '2',
    })).toThrow('durable snapshot manifest');
    expect(() => sequencer.captureSnapshotManifest(() => checkpoint('1'))).toThrow(
      /must equal snapshot high watermark 2/,
    );

    sequencer.captureSnapshotManifest(() => checkpoint('2')).subscription.close();
    const forgedReceipt = writeProjectionReceipt(paths, '2');
    forgedReceipt.proofBytes = Buffer.alloc(64).toString('base64');
    fs.writeFileSync(
      resolveProjectionCursorReceiptPath(paths, '2'),
      `${JSON.stringify(forgedReceipt, null, 2)}\n`,
    );
    expect(() => sequencer.advanceRetention({ throughEventId: '2' })).toThrow(
      'proof bytes are not authentic',
    );

    writeProjectionReceipt(paths, '2', { ...cursors('2'), goals: '1' });
    expect(() => sequencer.advanceRetention({
      throughEventId: '2',
    })).toThrow('stale projection cursor');

    writeProjectionReceipt(paths, '2', { goals: '2', tasks: '2' });
    expect(() => sequencer.advanceRetention({
      throughEventId: '2',
    })).toThrow(/expected exact keys|index/);

    writeProjectionReceipt(paths, '2');
    expect(sequencer.advanceRetention({
      throughEventId: '2',
    }).retentionLowWatermark).toBe('3');
    const authorityPath = path.join(paths.baseDir, 'event-sequencer-authority.json');
    const authorityGeneration = (
      JSON.parse(fs.readFileSync(authorityPath, 'utf8')) as { generation: string }
    ).generation;
    expect(sequencer.advanceRetention({ throughEventId: '2' }).retentionLowWatermark).toBe('3');
    expect(
      (JSON.parse(fs.readFileSync(authorityPath, 'utf8')) as { generation: string }).generation,
    ).toBe(authorityGeneration);
    expect(sequencer.replay('0')).toMatchObject({
      kind: 'snapshot_required',
      retentionLowWatermark: '3',
      resolvedHighWatermark: '2',
    });
    expect(sequencer.replay('2')).toMatchObject({ kind: 'events', events: [] });
    expect(new EventSequencer(paths).state().retentionLowWatermark).toBe('3');
  });

  it('requires hash-bound retention artifacts after restart', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.append({ operationId: 'proof-one', plannedGoal: null, event: { event: 'one' } });
    sequencer.append({ operationId: 'proof-two', plannedGoal: null, event: { event: 'two' } });
    const { manifest, subscription } = sequencer.captureSnapshotManifest(() => checkpoint('2'));
    subscription.close();
    writeProjectionReceipt(paths, '2');
    sequencer.advanceRetention({ throughEventId: '2' });

    expect(new EventSequencer(paths).state().retentionLowWatermark).toBe('3');
    const proofPath = path.join(paths.baseDir, 'event-retention-proofs', '2.json');
    const proofBytes = fs.readFileSync(proofPath);
    const durableProof = JSON.parse(proofBytes.toString('utf8')) as Record<string, unknown>;
    expect(manifest.commandLedgerCheckpointBytes).toContain('"throughEventId":"2"');
    expect(durableProof.checkpointHash).toBe(manifest.commandLedgerCheckpointHash);
    expect(durableProof.checkpointBytes).toBe(manifest.commandLedgerCheckpointBytes);
    const receiptPath = resolveProjectionCursorReceiptPath(paths, '2');
    const receiptBytes = fs.readFileSync(receiptPath);
    const changedReceipt = JSON.parse(receiptBytes.toString('utf8')) as ProjectionCursorReceipt;
    changedReceipt.proofBytes = Buffer.alloc(64).toString('base64');
    fs.writeFileSync(receiptPath, `${JSON.stringify(changedReceipt, null, 2)}\n`);
    expect(() => new EventSequencer(paths).state()).toThrow(/proof bytes are not authentic/);
    fs.writeFileSync(receiptPath, receiptBytes);
    fs.unlinkSync(receiptPath);
    expect(() => new EventSequencer(paths).state()).toThrow(/projection producer receipt/);
    fs.writeFileSync(receiptPath, receiptBytes);
    fs.unlinkSync(proofPath);
    expect(() => new EventSequencer(paths).state()).toThrow(/durable retention proof/);
    fs.writeFileSync(proofPath, '{}\n');
    expect(() => new EventSequencer(paths).state()).toThrow();

    fs.writeFileSync(proofPath, proofBytes);
    fs.appendFileSync(path.join(paths.snapshotsDir, '2.json'), ' ');
    expect(() => new EventSequencer(paths).state()).toThrow(/snapshot bytes/);
  });
  it.each([
    'after_retention_watermark',
    'after_retention_log',
    'after_retention_compaction',
  ] as const)('recovers every retention crash boundary without reusing IDs at %s', (stage) => {
    const paths = createPaths();
    const initial = new EventSequencer(paths);
    initial.append({ operationId: 'retained-one', plannedGoal: null, event: { event: 'one' } });
    initial.append({ operationId: 'retained-two', plannedGoal: null, event: { event: 'two' } });
    initial.captureSnapshotManifest(() => checkpoint('2')).subscription.close();
    writeProjectionReceipt(paths, '2');

    const crashing = new EventSequencer(paths, { faultInjector: faultAt(stage) });
    expect(() => crashing.advanceRetention({ throughEventId: '2' })).toThrow(`injected ${stage}`);

    const restarted = new EventSequencer(paths);
    restarted.advanceRetention({ throughEventId: '2' });
    const next = restarted.append({ operationId: `after-${stage}`, plannedGoal: null, event: { event: 'continued' } });
    expect(next.eventId).toBe('3');
    expect(restarted.state()).toMatchObject({ retentionLowWatermark: '3', resolvedHighWatermark: '3' });
  });

  it('reconstructs missing initialized state only from complete durable history', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.append({ operationId: 'one', plannedGoal: null, event: { event: 'one' } });
    fs.unlinkSync(resolveEventSequencerStatePath(paths));
    expect(new EventSequencer(paths).state()).toMatchObject({ nextEventId: '2', resolvedHighWatermark: '1' });

    sequencer.captureSnapshotManifest(() => checkpoint('1'));
    fs.unlinkSync(resolveEventSequencerStatePath(paths));
    expect(() => new EventSequencer(paths).state()).toThrow(/state is missing/);
  });

  it('rejects coherent event state, witness, and log rollback without reusing an allocated ID', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths, { now: () => TS });
    sequencer.append({ operationId: 'rollback-first', plannedGoal: null, event: { type: 'first' } });
    const rollbackPaths = [
      resolveEventSequencerStatePath(paths),
      resolveEventSequencerLogPath(paths),
      path.join(paths.baseDir, 'event-sequencer-authority.json'),
    ];
    const prior = rollbackPaths.map((filePath) => fs.readFileSync(filePath));
    expect(sequencer.append({ operationId: 'rollback-second', plannedGoal: null, event: { type: 'second' } }).eventId)
      .toBe('2');
    rollbackPaths.forEach((filePath, index) => fs.writeFileSync(filePath, prior[index]!));
    expect(() => new EventSequencer(paths, { now: () => TS }).append({
      operationId: 'rollback-third', plannedGoal: null, event: { type: 'third' },
    })).toThrow();
  });

  it('recovers the exact pending witness published before its independent floor append', () => {
    const paths = createPaths();
    let armed = false;
    const sequencer = new EventSequencer(paths, {
      faultInjector: (stage) => {
        if (armed && stage === 'after_witness_before_floor') {
          armed = false;
          throw new Error('witness-before-floor crash');
        }
      },
    });
    sequencer.state();
    armed = true;
    expect(() => sequencer.append({ operationId: 'floor-crash', plannedGoal: null, event: { type: 'crash' } }))
      .toThrow('witness-before-floor crash');
    const restarted = new EventSequencer(paths);
    expect(restarted.state()).toMatchObject({
      resolvedHighWatermark: '1',
      reservations: [{ operationId: 'floor-crash', status: 'tombstone' }],
    });
    expect(restarted.append({ operationId: 'after-floor-crash', plannedGoal: null, event: { type: 'next' } }).eventId)
      .toBe('2');
  });

  it.each(['deleted', 'replaced'] as const)('rejects a %s independent event authority floor', (mode) => {
    const paths = createPaths();
    new EventSequencer(paths).append({ operationId: 'floor-owned-event', plannedGoal: null, event: { type: 'owned' } });
    const floorPath = authorityFloorPath(paths);
    if (mode === 'deleted') fs.unlinkSync(floorPath);
    else {
      const replacement = `${floorPath}.replacement`;
      fs.writeFileSync(replacement, fs.readFileSync(floorPath));
      fs.renameSync(replacement, floorPath);
    }
    expect(() => new EventSequencer(paths).append({
      operationId: 'floor-substitution-event', plannedGoal: null, event: { type: 'forbidden' },
    })).toThrow(/floor/);
  });

  it('fails closed after total sequencer storage loss and never recreates event ID 1', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.state();
    const record = goal('authority-survives');
    const pointer = writeAndPoint(paths, record);
    expect(sequencer.append({
      operationId: 'authority-event',
      plannedGoal: pointer,
      event: { event: 'goal_created', goalId: record.goalId },
    }).eventId).toBe('1');

    fs.rmSync(paths.eventSequencerDir, { recursive: true });
    fs.rmSync(paths.snapshotsDir, { recursive: true });
    expect(() => new EventSequencer(paths).state()).toThrow(/state is missing|authority witness/);
    expect(() => new EventSequencer(paths).append({
      operationId: 'must-not-reuse-one',
      plannedGoal: null,
      event: { event: 'unsafe-reinitialize' },
    })).toThrow(/state is missing|authority witness/);
    expect(fs.existsSync(resolveEventSequencerStatePath(paths))).toBe(false);
    expect(JSON.parse(fs.readFileSync(
      path.join(paths.baseDir, 'event-sequencer-authority.json'),
      'utf8',
    ))).toMatchObject({ nextEventId: '2', resolvedHighWatermark: '1' });
  });

  it('does not reconstruct a new epoch when state and witness loss hides an outstanding reservation', () => {
    const paths = createPaths();
    const crashed = new EventSequencer(paths, { faultInjector: faultAt('after_reservation') });
    expect(() => crashed.append({
      operationId: 'lost-outstanding-reservation',
      plannedGoal: null,
      event: { event: 'reserved' },
    })).toThrow('injected after_reservation');
    fs.unlinkSync(resolveEventSequencerStatePath(paths));
    fs.unlinkSync(path.join(paths.baseDir, 'event-sequencer-authority.json'));

    expect(() => new EventSequencer(paths).recover()).toThrow(/witness are missing.*outstanding reservations/);
    expect(() => new EventSequencer(paths).append({
      operationId: 'must-not-reuse-hidden-reservation',
      plannedGoal: null,
      event: { event: 'unsafe' },
    })).toThrow(/witness are missing.*outstanding reservations/);
    expect(fs.existsSync(resolveEventSequencerStatePath(paths))).toBe(false);
  });

  it('rejects witnessless reconstruction even when the surviving log is contiguous', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.append({ operationId: 'logged-history', plannedGoal: null, event: { event: 'one' } });
    fs.unlinkSync(resolveEventSequencerStatePath(paths));
    fs.unlinkSync(path.join(paths.baseDir, 'event-sequencer-authority.json'));

    expect(() => new EventSequencer(paths).state()).toThrow(
      /witness are missing.*outstanding reservations/,
    );
    expect(fs.existsSync(resolveEventSequencerStatePath(paths))).toBe(false);
  });

  it('fails closed when an initialized witness is deleted with surviving or rolled-back state', () => {
    for (const rollBackState of [false, true]) {
      const paths = createPaths();
      const sequencer = new EventSequencer(paths);
      sequencer.state();
      const statePath = resolveEventSequencerStatePath(paths);
      const genesisState = fs.readFileSync(statePath);
      sequencer.append({
        operationId: `witness-deletion-${rollBackState}`,
        plannedGoal: null,
        event: { event: 'committed' },
      });
      if (rollBackState) fs.writeFileSync(statePath, genesisState);
      fs.unlinkSync(path.join(paths.baseDir, 'event-sequencer-authority.json'));

      expect(() => new EventSequencer(paths).state()).toThrow(
        /missing its durable authority witness/,
      );
    }
  });

  it.each([
    'after_pending_authority',
    'after_state_before_authority_finalization',
  ] as const)('rolls forward the exact authority-first reservation after %s', (stage) => {
    const paths = createPaths();
    const statePath = resolveEventSequencerStatePath(paths);
    const witnessPath = path.join(paths.baseDir, 'event-sequencer-authority.json');
    const crashed = new EventSequencer(paths, { faultInjector: faultAt(stage) });

    expect(() => crashed.append({
      operationId: `authority-transition-${stage}`,
      plannedGoal: null,
      event: { event: 'reserved-before-crash', stage },
    })).toThrow(`injected ${stage}`);

    const transitionWitness = JSON.parse(fs.readFileSync(witnessPath, 'utf8')) as {
      pending: null | { stateHash: string; state: { nextEventId: string } };
      nextEventId: string;
    };
    if (stage === 'after_pending_authority') {
      expect(transitionWitness.pending?.state.nextEventId).toBe('2');
    } else {
      expect(transitionWitness).toMatchObject({ pending: null, nextEventId: '2' });
    }
    const stateBeforeRestart = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
      nextEventId: string;
    };
    expect(stateBeforeRestart.nextEventId).toBe(
      stage === 'after_pending_authority' ? '1' : '2',
    );

    const recovered = new EventSequencer(paths).recover();
    expect(recovered).toMatchObject({
      nextEventId: '2',
      resolvedHighWatermark: '1',
      reservations: [{
        eventId: '1',
        operationId: `authority-transition-${stage}`,
        status: 'tombstone',
      }],
    });
    const finalizedWitness = JSON.parse(fs.readFileSync(witnessPath, 'utf8')) as {
      pending: unknown;
      nextEventId: string;
      resolvedHighWatermark: string;
    };
    expect(finalizedWitness).toMatchObject({
      pending: null,
      nextEventId: '2',
      resolvedHighWatermark: '1',
    });
    expect(new EventSequencer(paths).append({
      operationId: `authority-transition-next-${stage}`,
      plannedGoal: null,
      event: { event: 'next' },
    }).eventId).toBe('2');
  });

  it('rejects a tampered pending authority state without advancing durable state', () => {
    const paths = createPaths();
    const statePath = resolveEventSequencerStatePath(paths);
    const witnessPath = path.join(paths.baseDir, 'event-sequencer-authority.json');
    const crashed = new EventSequencer(paths, {
      faultInjector: faultAt('after_pending_authority'),
    });
    expect(() => crashed.append({
      operationId: 'tampered-pending',
      plannedGoal: null,
      event: { event: 'original' },
    })).toThrow('injected after_pending_authority');

    const witness = JSON.parse(fs.readFileSync(witnessPath, 'utf8')) as {
      pending: { state: { reservations: Array<{ plannedEvent: Record<string, unknown> }> } };
    };
    witness.pending.state.reservations[0]!.plannedEvent = { event: 'substituted' };
    fs.writeFileSync(witnessPath, `${JSON.stringify(witness)}\n`);
    expect(() => new EventSequencer(paths).recover()).toThrow(
      /pending authority state hash is invalid/,
    );
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8'))).toMatchObject({
      nextEventId: '1',
      reservations: [],
    });
  });

  it('validates pending retained authority before installing or finalizing it', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.append({ operationId: 'retained-anchor', plannedGoal: null, event: { event: 'one' } });
    sequencer.captureSnapshotManifest(() => checkpoint('1')).subscription.close();
    writeProjectionReceipt(paths, '1');
    const crashing = new EventSequencer(paths, {
      faultInjector: faultAt('after_pending_authority'),
    });
    expect(() => crashing.advanceRetention({
      throughEventId: '1',
    })).toThrow('injected after_pending_authority');

    const statePath = resolveEventSequencerStatePath(paths);
    const witnessPath = path.join(paths.baseDir, 'event-sequencer-authority.json');
    const oldState = fs.readFileSync(statePath);
    const pendingWitness = fs.readFileSync(witnessPath);
    fs.unlinkSync(resolveSnapshotPath(paths, '1'));

    expect(() => new EventSequencer(paths).recover()).toThrow(/snapshot manifest.*required|snapshot.*required/);
    expect(fs.readFileSync(statePath)).toEqual(oldState);
    expect(fs.readFileSync(witnessPath)).toEqual(pendingWitness);
  });

  it.each(['marker', 'retention-proof', 'empty-log'] as const)(
    'rejects legacy-unbound genesis when a %s artifact survives',
    (artifact) => {
      const paths = createPaths();
      const statePath = resolveEventSequencerStatePath(paths);
      fs.writeFileSync(statePath, `${JSON.stringify({
        schemaVersion: 1,
        kind: 'event_sequencer_state',
        nextEventId: '1',
        resolvedHighWatermark: '0',
        retentionLowWatermark: '1',
        reservations: [],
        compactedOperations: [],
      })}\n`);
      if (artifact === 'marker') fs.writeFileSync(`${statePath}.initialized`, 'event-sequencer-v1\n');
      if (artifact === 'empty-log') fs.writeFileSync(resolveEventSequencerLogPath(paths), '');
      if (artifact === 'retention-proof') {
        const proofs = path.join(paths.baseDir, 'event-retention-proofs');
        fs.mkdirSync(proofs);
        fs.writeFileSync(path.join(proofs, 'rolled-back.json'), '{}\n');
      }
      expect(() => new EventSequencer(paths).state()).toThrow(
        /legacy-unbound.*cannot be migrated/,
      );
    },
  );

  it('recovers exact schema-v2 genesis and legacy migration authority crashes', () => {
    const genesisPaths = createPaths();
    expect(() => new EventSequencer(genesisPaths, {
      faultInjector: faultAt('after_initial_authority'),
    }).state()).toThrow('injected after_initial_authority');
    expect(fs.existsSync(resolveEventSequencerStatePath(genesisPaths))).toBe(false);
    expect(new EventSequencer(genesisPaths).state()).toMatchObject({
      nextEventId: '1',
      resolvedHighWatermark: '0',
    });

    const legacyPaths = createPaths();
    const legacyStatePath = resolveEventSequencerStatePath(legacyPaths);
    fs.writeFileSync(legacyStatePath, `${JSON.stringify({
      schemaVersion: 1,
      kind: 'event_sequencer_state',
      nextEventId: '1',
      resolvedHighWatermark: '0',
      retentionLowWatermark: '1',
      reservations: [],
      compactedOperations: [],
    })}\n`);
    expect(() => new EventSequencer(legacyPaths, {
      faultInjector: faultAt('after_initial_authority'),
    }).state()).toThrow('injected after_initial_authority');
    expect(JSON.parse(fs.readFileSync(legacyStatePath, 'utf8'))).not.toHaveProperty('epoch');
    expect(new EventSequencer(legacyPaths).state()).toMatchObject({
      nextEventId: '1',
      resolvedHighWatermark: '0',
    });
  });

  it('does not let stale pre-retention records regress retained Goal pointers', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.state();
    const base = goal('retained-pointer', 0);
    bootstrapGoalRecord(paths, base);
    const current = { ...base, revision: 1, updatedAt: '2026-07-13T00:00:01.000Z' };
    const pointer = writeAndPoint(paths, current);
    sequencer.append({
      operationId: 'retained-pointer-current',
      plannedGoal: pointer,
      event: { event: 'goal_updated' },
    });
    sequencer.captureSnapshotManifest(() => checkpoint('1')).subscription.close();
    writeProjectionReceipt(paths, '1');
    sequencer.advanceRetention({ throughEventId: '1' });
    sequencer.append({
      operationId: 'retained-pointer-followup',
      plannedGoal: null,
      event: { event: 'followup' },
    });

    const staleGoal = goal(current.goalId, 0);
    const staleRecord = {
      schemaVersion: 1,
      kind: 'event',
      eventId: '1',
      operationId: 'stale-below-retention',
      goal: {
        goalId: staleGoal.goalId,
        revision: staleGoal.revision,
        hash: hashGoalRecord(staleGoal),
      },
      payload: { event: 'stale' },
      committedAt: TS,
    };
    const retainedLog = fs.readFileSync(resolveEventSequencerLogPath(paths), 'utf8');
    fs.writeFileSync(
      resolveEventSequencerLogPath(paths),
      `${JSON.stringify(staleRecord)}\n${retainedLog}`,
    );
    expect(sequencer.captureSnapshotManifest(() => checkpoint('2')).manifest.goalPointers)
      .toMatchObject([{ goalId: current.goalId, revision: 1 }]);
  });

  it('preserves torn tail evidence when Goal classification remains ambiguous', () => {
    const paths = createPaths();
    new EventSequencer(paths).state();
    const base = goal('torn-ambiguous', 0);
    bootstrapGoalRecord(paths, base);
    const planned = { ...base, revision: 1, updatedAt: '2026-07-13T00:00:01.000Z' };
    const crashed = new EventSequencer(paths, { faultInjector: faultAt('after_reservation') });
    expect(() => crashed.append({
      operationId: 'torn-ambiguous',
      plannedGoal: {
        goalId: planned.goalId,
        revision: planned.revision,
        hash: hashGoalRecord(planned),
      },
      event: { event: 'goal_updated' },
    })).toThrow('injected after_reservation');
    writeDeliberateGoalFixtureBytes(paths, { ...base, revision: 1, updatedAt: '2026-07-13T00:00:02.000Z' });
    const logPath = resolveEventSequencerLogPath(paths);
    const torn = Buffer.from('{"schemaVersion":1,"kind":"event","eventId":"1"');
    fs.writeFileSync(logPath, torn);

    expect(() => new EventSequencer(paths).recover()).toThrow(/ambiguous/);
    expect(fs.readFileSync(logPath)).toEqual(torn);
  });

  it('rejects side-effecting commits without a planned Goal while allowing plain events', () => {
    const paths = createPaths();
    let committed = false;
    expect(() => new EventSequencer(paths).append({
      operationId: 'unprovable-null-goal-commit',
      plannedGoal: null,
      event: { event: 'unsafe' },
      commit: () => { committed = true; },
    })).toThrow(/cannot commit without a planned Goal/);
    expect(committed).toBe(false);
    expect(new EventSequencer(paths).append({
      operationId: 'plain-null-goal-event',
      plannedGoal: null,
      event: { event: 'safe' },
    }).eventId).toBe('1');
  });

  it('uses code-unit durable ordering for mixed-case and Unicode Goals across restart', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.state();
    const goalIds = ['é', 'a', '😀', 'A', 'Ω'];
    for (const goalId of goalIds) {
      const record = goal(goalId);
      const pointer = writeAndPoint(paths, record);
      sequencer.append({
        operationId: `unicode-${goalId}`,
        plannedGoal: pointer,
        event: { event: 'goal_created', keys: { é: 1, A: 2, '😀': 3, a: 4 } },
        commit: () => {},
      });
    }
    const manifest = sequencer.captureSnapshotManifest(() => checkpoint('5')).manifest;
    const expected = [...goalIds].sort((left, right) => left === right ? 0 : left < right ? -1 : 1);
    expect(manifest.goalPointers.map((pointer) => pointer.goalId)).toEqual(expected);
    const restarted = new EventSequencer(paths);
    expect(restarted.state().nextEventId).toBe('6');
    expect(restarted.materializeSnapshot(manifest).goals
      .map((snapshot) => (snapshot as Record<string, unknown>).goalId)).toEqual(expected);
  });

  it('does not initialize over a pre-existing canonical mutation journal', () => {
    const paths = createPaths();
    fs.mkdirSync(path.join(paths.journalsDir, 'existing'), { recursive: true });
    fs.writeFileSync(path.join(paths.journalsDir, 'existing', 'journal.json'), '{}\n');
    expect(() => new EventSequencer(paths).state()).toThrow(/state is missing/);
    expect(fs.existsSync(resolveEventSequencerStatePath(paths))).toBe(false);
  });

  it('rejects reservation and durable-log gaps on restart and ordered reads', () => {
    const reservationPaths = createPaths();
    const crashed = new EventSequencer(reservationPaths, { faultInjector: faultAt('after_reservation') });
    expect(() => crashed.append({ operationId: 'reserved', plannedGoal: null, event: { event: 'reserved' } })).toThrow();
    const statePath = resolveEventSequencerStatePath(reservationPaths);
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    state.nextEventId = '3';
    fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    expect(() => new EventSequencer(reservationPaths).state()).toThrow(
      /committed durable authority witness|missing unresolved reservation 2/,
    );

    const logPaths = createPaths();
    const sequencer = new EventSequencer(logPaths);
    sequencer.append({ operationId: 'log-one', plannedGoal: null, event: { event: 'one' } });
    sequencer.append({ operationId: 'log-two', plannedGoal: null, event: { event: 'two' } });
    const logPath = resolveEventSequencerLogPath(logPaths);
    const records = fs.readFileSync(logPath, 'utf8').trim().split('\n');
    fs.writeFileSync(logPath, `${records[0]}\n`, 'utf8');
    expect(() => sequencer.readOrdered('1', '2')).toThrow(/missing its durable log record|durable event log gap/);
  });

  it('rejects retained legacy-unbound state and bounds near-uint64 gap validation', () => {
    const retainedPaths = createPaths();
    fs.writeFileSync(resolveEventSequencerStatePath(retainedPaths), `${JSON.stringify({
      schemaVersion: 1,
      kind: 'event_sequencer_state',
      nextEventId: '2',
      resolvedHighWatermark: '1',
      retentionLowWatermark: '2',
      reservations: [],
      compactedOperations: [],
    })}\n`);
    expect(() => new EventSequencer(retainedPaths).state()).toThrow(
      /legacy-unbound.*cannot be migrated/,
    );
    const proofBoundPaths = createPaths();
    fs.writeFileSync(resolveEventSequencerStatePath(proofBoundPaths), `${JSON.stringify({
      schemaVersion: 1,
      kind: 'event_sequencer_state',
      nextEventId: '1',
      resolvedHighWatermark: '0',
      retentionLowWatermark: '1',
      reservations: [],
      compactedOperations: [],
      retentionProofHash: 'a'.repeat(64),
    })}\n`);
    expect(() => new EventSequencer(proofBoundPaths).state()).toThrow(
      /legacy-unbound.*cannot be migrated/,
    );
    const genesisPaths = createPaths();
    fs.writeFileSync(resolveEventSequencerStatePath(genesisPaths), `${JSON.stringify({
      schemaVersion: 1,
      kind: 'event_sequencer_state',
      nextEventId: '1',
      resolvedHighWatermark: '0',
      retentionLowWatermark: '1',
      reservations: [],
      compactedOperations: [],
    })}\n`);
    expect(new EventSequencer(genesisPaths).state().epoch).not.toBe('legacy-unbound');

    expect(() => validateEventSequencerState({
      schemaVersion: 1,
      kind: 'event_sequencer_state',
      epoch: 'near-uint64-gap',
      nextEventId: '18446744073709551615',
      resolvedHighWatermark: '0',
      retentionLowWatermark: '1',
      reservations: [{
        eventId: '18446744073709551614',
        operationId: 'far-reservation',
        plannedGoal: null,
        baseGoalWitness: null,
        plannedEvent: { event: 'far' },
        reservedAt: TS,
        status: 'reserved',
        resolvedAt: null,
      }],
      compactedOperations: [],
      retentionProofHash: null,
    })).toThrow(/missing unresolved reservation 1/);
  });

  it('preserves an unresolved reservation when its canonical Goal is corrupt', () => {
    const paths = createPaths();
    new EventSequencer(paths).state();
    const record = goal('corrupt-goal');
    const pointer = writeAndPoint(paths, record);
    fs.unlinkSync(resolveGoalPath(paths, record.goalId));
    const crashed = new EventSequencer(paths, { faultInjector: faultAt('after_reservation') });
    expect(() => crashed.append({ operationId: 'corrupt-goal-op', plannedGoal: pointer, event: { event: 'update' } })).toThrow();
    writeDeliberateGoalFixtureRawBytes(paths, record.goalId, '{corrupt');

    expect(() => new EventSequencer(paths).recover()).toThrow(/invalid JSON/);
    const durable = JSON.parse(fs.readFileSync(resolveEventSequencerStatePath(paths), 'utf8')) as {
      reservations: Array<{ status: string }>;
    };
    expect(durable.reservations[0]?.status).toBe('reserved');
    expect(fs.existsSync(resolveEventSequencerLogPath(paths))).toBe(false);
  });

  it('materializes a hole only when the exact reserved base Goal still exists', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.state();
    const base = goal('exact-base-goal', 0);
    writeAndPoint(paths, base);
    const planned = { ...base, revision: 1, updatedAt: '2026-07-13T00:00:01.000Z' };
    const crashed = new EventSequencer(paths, { faultInjector: faultAt('after_reservation') });
    expect(() => crashed.append({
      operationId: 'exact-base-op',
      plannedGoal: {
        goalId: planned.goalId,
        revision: planned.revision,
        hash: hashGoalRecord(planned),
      },
      event: { event: 'goal_updated' },
    })).toThrow('injected after_reservation');

    expect(new EventSequencer(paths).recover()).toMatchObject({
      resolvedHighWatermark: '1',
      reservations: [{ eventId: '1', status: 'tombstone' }],
    });
  });

  it('does not let an unindexed prepared pathname reclassify a plain reservation', () => {
    const paths = createPaths();
    new EventSequencer(paths).state();
    const base = goal('forged-prepared', 0);
    writeAndPoint(paths, base);
    const planned = { ...base, revision: 1, updatedAt: '2026-07-13T00:00:01.000Z' };
    const operationId = 'forged-unindexed-prepared';
    const plannedGoalHash = hashGoalRecord(planned);
    const mutationEvent: MutationEvent = {
      operationId,
      goalId: base.goalId,
      ingressSeq: '1',
      baseRevision: 0,
      plannedRevision: 1,
      plannedGoalHash,
      requestHash: 'a'.repeat(64),
      operationReference: {
        ...operation(base.goalId),
        operationId,
        allowedOperation: 'pause',
        ingressSeq: '1',
      },
      authorityGeneration: 1,
      event: { type: 'goal_status_changed' },
    };
    const crashed = new EventSequencer(paths, { faultInjector: faultAt('after_reservation') });
    expect(() => crashed.append({
      operationId,
      plannedGoal: { goalId: base.goalId, revision: 1, hash: plannedGoalHash },
      event: mutationEvent as unknown as Record<string, unknown>,
    })).toThrow('injected after_reservation');

    const forgedPath = resolveGoalJournalPath(paths, base.goalId, operationId);
    fs.mkdirSync(path.dirname(forgedPath), { recursive: true });
    fs.writeFileSync(forgedPath, `${JSON.stringify({
      schemaVersion: 1,
      kind: 'goal_mutation_journal',
      state: 'prepared',
      ...mutationEvent,
    })}\n`);

    expect(new EventSequencer(paths).recover()).toMatchObject({
      resolvedHighWatermark: '1',
      reservations: [{
        operationId,
        reservationClass: 'plain_event',
        status: 'tombstone',
      }],
    });
  });

  it('keeps an explicitly classified canonical mutation retryable at its exact base', () => {
    const paths = createPaths();
    new EventSequencer(paths).state();
    const base = goal('canonical-mutation-reservation', 0);
    writeAndPoint(paths, base);
    const planned = { ...base, revision: 1, updatedAt: '2026-07-13T00:00:01.000Z' };
    const operationId = 'canonical-mutation-retry';
    const mutationEvent: MutationEvent = {
      operationId,
      goalId: base.goalId,
      ingressSeq: '1',
      baseRevision: 0,
      plannedRevision: 1,
      plannedGoalHash: hashGoalRecord(planned),
      requestHash: 'b'.repeat(64),
      operationReference: {
        ...operation(base.goalId),
        operationId,
        allowedOperation: 'pause',
        ingressSeq: '1',
      },
      authorityGeneration: 1,
      event: { type: 'goal_status_changed' },
    };
    const crashed = new EventSequencer(paths, { faultInjector: faultAt('after_reservation') });
    expect(() => crashed.commit(mutationEvent, () => undefined)).toThrow('injected after_reservation');

    expect(new EventSequencer(paths).recover()).toMatchObject({
      resolvedHighWatermark: '0',
      reservations: [{
        operationId,
        reservationClass: 'canonical_mutation',
        status: 'reserved',
      }],
    });

    const restarted = new EventSequencer(paths);
    const proof = restarted.commit(mutationEvent, () => {
      writeDeliberateGoalFixtureBytes(paths, planned);
    });
    expect(proof).toMatchObject({ operationId, durableSequence: '1' });
    expect(restarted.readOrdered('1')).toMatchObject([{
      kind: 'event',
      eventId: '1',
      operationId,
    }]);
  });
  it('keeps a pre-classification canonical reservation reserved until an exact canonical retry', () => {
    const paths = createPaths();
    new EventSequencer(paths).state();
    const base = goal('legacy-canonical-reservation', 0);
    writeAndPoint(paths, base);
    const planned = { ...base, revision: 1, updatedAt: '2026-07-13T00:00:01.000Z' };
    const operationId = 'legacy-canonical-retry';
    const mutationEvent: MutationEvent = {
      operationId,
      goalId: base.goalId,
      ingressSeq: '1',
      baseRevision: 0,
      plannedRevision: 1,
      plannedGoalHash: hashGoalRecord(planned),
      requestHash: 'c'.repeat(64),
      operationReference: {
        ...operation(base.goalId),
        operationId,
        allowedOperation: 'pause',
        ingressSeq: '1',
      },
      authorityGeneration: 1,
      event: { type: 'goal_status_changed' },
    };
    expect(() =>
      new EventSequencer(paths, { faultInjector: faultAt('after_reservation') })
        .commit(mutationEvent, () => undefined),
    ).toThrow('injected after_reservation');

    rewriteSequencerState(paths, (state) => {
      delete state.reservations[0]?.reservationClass;
    });

    expect(new EventSequencer(paths).recover()).toMatchObject({
      resolvedHighWatermark: '0',
      reservations: [{
        operationId,
        reservationClass: 'legacy_unknown',
        status: 'reserved',
      }],
    });
    rewriteSequencerState(paths, (state) => {
      state.reservations[0]!.reservationClass = 'legacy_unknown';
    });
    expect(new EventSequencer(paths).recover()).toMatchObject({
      resolvedHighWatermark: '0',
      reservations: [{
        operationId,
        reservationClass: 'legacy_unknown',
        status: 'reserved',
      }],
    });

    const proof = new EventSequencer(paths).commit(mutationEvent, () => {
      writeDeliberateGoalFixtureBytes(paths, planned);
    });
    expect(proof).toMatchObject({ operationId, durableSequence: '1' });
  });
  it('migrates explicit null-Goal legacy reservations only while they remain reserved', () => {
    const committedPaths = createPaths();
    const committedRequest = {
      operationId: 'legacy-resolved-committed',
      plannedGoal: null,
      event: { event: 'legacy-plain-committed' },
    };
    const committed = new EventSequencer(committedPaths).append(committedRequest);
    rewriteSequencerState(committedPaths, (state) => {
      state.reservations[0]!.reservationClass = 'legacy_unknown';
    });
    expect(new EventSequencer(committedPaths).recover()).toMatchObject({
      reservations: [{
        operationId: committedRequest.operationId,
        reservationClass: 'legacy_unknown',
        status: 'committed',
      }],
    });
    expect(new EventSequencer(committedPaths).append(committedRequest)).toEqual(committed);

    const tombstonePaths = createPaths();
    const tombstoneRequest = {
      operationId: 'legacy-resolved-tombstone',
      plannedGoal: null,
      event: { event: 'legacy-plain-tombstone' },
    };
    expect(() => new EventSequencer(tombstonePaths, {
      faultInjector: faultAt('after_reservation'),
    }).append(tombstoneRequest)).toThrow('injected after_reservation');
    new EventSequencer(tombstonePaths).recover();
    rewriteSequencerState(tombstonePaths, (state) => {
      state.reservations[0]!.reservationClass = 'legacy_unknown';
    });
    expect(new EventSequencer(tombstonePaths).recover()).toMatchObject({
      reservations: [{
        operationId: tombstoneRequest.operationId,
        reservationClass: 'legacy_unknown',
        status: 'tombstone',
      }],
    });
    expect(() => new EventSequencer(tombstonePaths).append(tombstoneRequest))
      .toThrow(/resolved as event_hole 1/);

    const reservedPaths = createPaths();
    const reservedRequest = {
      operationId: 'legacy-null-goal-reserved',
      plannedGoal: null,
      event: { event: 'legacy-null-goal' },
    };
    expect(() => new EventSequencer(reservedPaths, {
      faultInjector: faultAt('after_reservation'),
    }).append(reservedRequest)).toThrow('injected after_reservation');
    rewriteSequencerState(reservedPaths, (state) => {
      state.reservations[0]!.reservationClass = 'legacy_unknown';
    });
    const recovered = new EventSequencer(reservedPaths).recover();
    expect(recovered).toMatchObject({
      resolvedHighWatermark: '1',
      reservations: [{
        operationId: reservedRequest.operationId,
        reservationClass: 'plain_event',
        status: 'tombstone',
      }],
    });

    const restarted = new EventSequencer(reservedPaths);
    expect(restarted.recover()).toMatchObject({
      resolvedHighWatermark: '1',
      reservations: [{
        operationId: reservedRequest.operationId,
        reservationClass: 'plain_event',
        status: 'tombstone',
      }],
    });
    expect(() => restarted.append(reservedRequest)).toThrow(/resolved as event_hole 1/);
    expect(restarted.recover()).toEqual(recovered);
  });
  it('tombstones an exact canonical reservation only after terminal rejection authentication', () => {
    const paths = createPaths();
    new EventSequencer(paths).state();
    const base = goal('canonical-abort-goal', 0);
    writeAndPoint(paths, base);
    const planned = { ...base, revision: 1, updatedAt: '2026-07-13T00:00:01.000Z' };
    const operationId = 'canonical-abort-operation';
    const requestHash = 'd'.repeat(64);
    const mutationEvent: MutationEvent = {
      operationId,
      goalId: base.goalId,
      ingressSeq: '1',
      baseRevision: 0,
      plannedRevision: 1,
      plannedGoalHash: hashGoalRecord(planned),
      requestHash,
      operationReference: {
        ...operation(base.goalId),
        operationId,
        allowedOperation: 'pause',
        ingressSeq: '1',
      },
      authorityGeneration: 1,
      event: { type: 'goal_status_changed' },
    };
    expect(() => new EventSequencer(paths).commit(mutationEvent, () => {
      throw new Error('terminal evidence became stale');
    })).toThrow('terminal evidence became stale');

    const restarted = new EventSequencer(paths);
    expect(() => restarted.abortCanonical({
      goalId: base.goalId,
      operationId,
      requestHash,
    }, () => {
      throw new Error('rejected journal is not durable');
    })).toThrow('rejected journal is not durable');
    expect(() => restarted.abortCanonical({
      goalId: base.goalId,
      operationId,
      requestHash: 'e'.repeat(64),
    }, () => undefined)).toThrow(/identity does not match/);
    expect(restarted.recover()).toMatchObject({
      resolvedHighWatermark: '0',
      reservations: [{ operationId, status: 'reserved' }],
    });
    const logPath = resolveEventSequencerLogPath(paths);
    const tornTail = Buffer.from('{"schemaVersion":1,"kind":"event_hole","eventId":"1"');
    fs.writeFileSync(logPath, tornTail);
    expect(() => restarted.abortCanonical({
      goalId: base.goalId,
      operationId,
      requestHash,
    }, () => {
      throw new Error('rejected journal is still not durable');
    })).toThrow('rejected journal is still not durable');
    expect(fs.readFileSync(logPath)).toEqual(tornTail);

    expect(restarted.abortCanonical({
      goalId: base.goalId,
      operationId,
      requestHash,
    }, () => undefined)).toBe(true);
    expect(restarted.recover()).toMatchObject({
      resolvedHighWatermark: '1',
      reservations: [{ operationId, status: 'tombstone' }],
    });
    expect(restarted.readOrdered('1')).toMatchObject([{
      kind: 'event_hole',
      operationId,
      eventId: '1',
    }]);
    const unterminatedHole = fs.readFileSync(logPath, 'utf8').slice(0, -1);
    fs.writeFileSync(logPath, unterminatedHole);
    expect(restarted.abortCanonical({
      goalId: base.goalId,
      operationId,
      requestHash,
    }, () => undefined)).toBe(true);
    expect(fs.readFileSync(logPath, 'utf8').endsWith('\n')).toBe(true);
  });

  it('reads a Goal leaf through its held store descriptor during a transient parent swap', () => {
    const paths = createPaths();
    new EventSequencer(paths).state();
    const base = goal('transient-goal-parent', 0);
    writeAndPoint(paths, base);
    const planned = { ...base, revision: 1, updatedAt: '2026-07-13T00:00:01.000Z' };
    expect(() => new EventSequencer(paths, {
      faultInjector: faultAt('after_reservation'),
    }).append({
      operationId: 'transient-goal-parent-op',
      plannedGoal: {
        goalId: planned.goalId,
        revision: planned.revision,
        hash: hashGoalRecord(planned),
      },
      event: { event: 'goal_updated' },
    })).toThrow('injected after_reservation');

    const parked = `${paths.goalsDir}.parked`;
    const replacement = `${paths.goalsDir}.replacement`;
    fs.mkdirSync(replacement);
    fs.writeFileSync(
      path.join(replacement, path.basename(resolveGoalPath(paths, planned.goalId))),
      `${JSON.stringify(planned, null, 2)}\n`,
    );
    let didSwap = false;
    let activeSwap = false;
    const recovered = new EventSequencer(paths, {
      faultInjector: (stage) => {
        if (stage === 'before_goal_leaf_read' && !didSwap) {
          fs.renameSync(paths.goalsDir, parked);
          fs.renameSync(replacement, paths.goalsDir);
          didSwap = true;
          activeSwap = true;
        } else if (stage === 'after_goal_leaf_read' && activeSwap) {
          fs.renameSync(paths.goalsDir, replacement);
          fs.renameSync(parked, paths.goalsDir);
          activeSwap = false;
        }
      },
    }).recover();

    expect(didSwap).toBe(true);
    expect(recovered.reservations).toMatchObject([{
      operationId: 'transient-goal-parent-op',
      status: 'tombstone',
    }]);
    expect(JSON.parse(fs.readFileSync(resolveGoalPath(paths, base.goalId), 'utf8')))
      .toMatchObject({ revision: 0 });
  });

  it('isolates the Goal descriptor broker from cwd and PYTHONPATH module shadowing', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.state();
    const record = goal('isolated-python-broker');
    const pointer = writeAndPoint(paths, record);
    const shadow = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-python-shadow-'));
    const marker = path.join(shadow, 'ambient-module-executed');
    const moduleSource = `open(${JSON.stringify(marker)}, "w").write("executed")\nraise RuntimeError("ambient module loaded")\n`;
    fs.writeFileSync(path.join(shadow, 'stat.py'), moduleSource);
    fs.writeFileSync(path.join(shadow, 'json.py'), moduleSource);
    const priorCwd = process.cwd();
    const priorPythonPath = process.env.PYTHONPATH;
    try {
      process.env.PYTHONPATH = shadow;
      process.chdir(shadow);
      expect(sequencer.append({
        operationId: 'isolated-python-broker-op',
        plannedGoal: pointer,
        event: { event: 'isolated' },
      })).toMatchObject({ eventId: '1' });
    } finally {
      process.chdir(priorCwd);
      if (priorPythonPath === undefined) delete process.env.PYTHONPATH;
      else process.env.PYTHONPATH = priorPythonPath;
    }
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('accepts the exact Goal record-size boundary across restart and rejects one byte over it', () => {
    const sizedGoal = (goalId: string, targetBytes: number): GoalRecord => {
      const record = goal(goalId);
      record.coordinatorBinding.coordinatorAgentId = '';
      const fixedBytes = Buffer.byteLength(`${JSON.stringify(record)}\n`, 'utf8');
      record.coordinatorBinding.coordinatorAgentId = 'x'.repeat(targetBytes - fixedBytes);
      expect(Buffer.byteLength(`${JSON.stringify(record)}\n`, 'utf8')).toBe(targetBytes);
      return record;
    };

    const boundaryPaths = createPaths();
    const boundarySequencer = new EventSequencer(boundaryPaths);
    boundarySequencer.state();
    const boundary = sizedGoal('goal-size-boundary', MAX_CANONICAL_RECORD_BYTES);
    const boundaryPath = resolveGoalPath(boundaryPaths, boundary.goalId);
    fs.writeFileSync(boundaryPath, `${JSON.stringify(boundary)}\n`);
    const pointer = {
      goalId: boundary.goalId,
      revision: boundary.revision,
      hash: hashGoalRecord(boundary),
    };
    expect(boundarySequencer.append({
      operationId: 'goal-size-boundary-first',
      plannedGoal: pointer,
      event: { event: 'boundary-first' },
    })).toMatchObject({ eventId: '1' });
    expect(new EventSequencer(boundaryPaths).append({
      operationId: 'goal-size-boundary-restart',
      plannedGoal: pointer,
      event: { event: 'boundary-restart' },
    })).toMatchObject({ eventId: '2' });

    const oversizedPaths = createPaths();
    const oversizedSequencer = new EventSequencer(oversizedPaths);
    oversizedSequencer.state();
    const oversized = sizedGoal('goal-size-oversized', MAX_CANONICAL_RECORD_BYTES + 1);
    fs.writeFileSync(resolveGoalPath(oversizedPaths, oversized.goalId), `${JSON.stringify(oversized)}\n`);
    expect(() => oversizedSequencer.append({
      operationId: 'goal-size-oversized',
      plannedGoal: {
        goalId: oversized.goalId,
        revision: oversized.revision,
        hash: hashGoalRecord(oversized),
      },
      event: { event: 'oversized' },
    })).toThrow(/67108864-byte canonical record limit/);
    expect(new EventSequencer(oversizedPaths).state()).toMatchObject({
      nextEventId: '1',
      reservations: [],
    });

    const oversizedEventPaths = createPaths();
    const oversizedEventSequencer = new EventSequencer(oversizedEventPaths);
    oversizedEventSequencer.state();
    expect(() => oversizedEventSequencer.append({
      operationId: 'event-size-oversized',
      plannedGoal: null,
      event: { payload: 'x'.repeat(MAX_CANONICAL_RECORD_BYTES) },
    })).toThrow(/67108864-byte canonical record limit/);
    expect(new EventSequencer(oversizedEventPaths).state()).toMatchObject({
      nextEventId: '1',
      reservations: [],
    });
  });
  it('rejects a Goal leaf symlink and broken pinned Goal-store ancestry', () => {
    const leafPaths = createPaths();
    const leafSequencer = new EventSequencer(leafPaths);
    leafSequencer.state();
    const record = goal('symlinked-goal');
    const external = path.join(os.tmpdir(), `zigrix-external-goal-${randomUUID()}.json`);
    fs.writeFileSync(external, `${JSON.stringify(record)}\n`);
    fs.symlinkSync(external, resolveGoalPath(leafPaths, record.goalId));
    expect(() => leafSequencer.append({
      operationId: 'symlinked-goal-read',
      plannedGoal: { goalId: record.goalId, revision: 0, hash: hashGoalRecord(record) },
      event: { event: 'unsafe' },
    })).toThrow();

    const parentPaths = createPaths();
    const parentSequencer = new EventSequencer(parentPaths);
    parentSequencer.state();
    const parked = `${parentPaths.goalsDir}.parked`;
    const replacement = `${parentPaths.goalsDir}.replacement`;
    fs.renameSync(parentPaths.goalsDir, parked);
    fs.mkdirSync(replacement);
    fs.symlinkSync(replacement, parentPaths.goalsDir, 'dir');
    expect(() => parentSequencer.state()).toThrow(/composition|Goal store|replaced/);
  });

  it('leaves a reservation unresolved when Goal recovery is newer or divergent', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.state();
    const base = goal('ambiguous-goal', 0);
    writeAndPoint(paths, base);
    const planned = { ...base, revision: 1, updatedAt: '2026-07-13T00:00:01.000Z' };
    const crashed = new EventSequencer(paths, { faultInjector: faultAt('after_reservation') });
    expect(() => crashed.append({
      operationId: 'ambiguous-goal-op',
      plannedGoal: {
        goalId: planned.goalId,
        revision: planned.revision,
        hash: hashGoalRecord(planned),
      },
      event: { event: 'goal_updated' },
    })).toThrow('injected after_reservation');

    const divergent = { ...planned, updatedAt: '2026-07-13T00:00:02.000Z' };
    writeDeliberateGoalFixtureBytes(paths, divergent);
    expect(() => new EventSequencer(paths).recover()).toThrow(/ambiguous.*remains reserved/);
    const durable = JSON.parse(fs.readFileSync(resolveEventSequencerStatePath(paths), 'utf8')) as {
      resolvedHighWatermark: string;
      reservations: Array<{ status: string }>;
    };
    expect(durable.resolvedHighWatermark).toBe('0');
    expect(durable.reservations[0]?.status).toBe('reserved');
    expect(fs.existsSync(resolveEventSequencerLogPath(paths))).toBe(false);
  });

  it('fails snapshot capture when the authoritative Goal store is lost', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.append({ operationId: 'snapshot-loss', plannedGoal: null, event: { event: 'one' } });
    fs.rmSync(paths.goalsDir, { recursive: true });
    expect(() => sequencer.captureSnapshotManifest(() => checkpoint('1'))).toThrow();
  });

  it('reconciles exact event and hole witnesses after retention and restart', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.state();
    const record = goal('retained-reconcile');
    const pointer = writeAndPoint(paths, record);
    const committed = sequencer.append({
      operationId: 'retained-reconcile-event',
      plannedGoal: pointer,
      event: { event: 'goal_created', goalId: record.goalId },
    });

    const crashed = new EventSequencer(paths, { faultInjector: faultAt('after_reservation') });
    expect(() => crashed.append({
      operationId: 'retained-reconcile-hole',
      plannedGoal: { goalId: 'missing-retained-reconcile', revision: 0, hash: 'not-committed' },
      event: { event: 'goal_created', goalId: 'missing-retained-reconcile' },
    })).toThrow('injected after_reservation');

    const recovered = new EventSequencer(paths);
    recovered.recover();
    const hole = recovered.readOrdered('2', '2')[0]!;
    const activeEventWitness = recovered.readOperationWitness('retained-reconcile-event');
    const activeHoleWitness = recovered.readOperationWitness('retained-reconcile-hole');
    expect(activeEventWitness).toMatchObject({ eventId: '1', event: committed });
    expect(activeHoleWitness).toMatchObject({ eventId: '2', event: hole });
    expect(recovered.readOperationWitness('never-reserved')).toBeNull();
    if (activeEventWitness === null || activeHoleWitness === null) {
      throw new Error('expected active operation witnesses');
    }
    expect(Object.isFrozen(activeEventWitness)).toBe(true);
    expect(Object.isFrozen(activeEventWitness.event)).toBe(true);
    expect(activeEventWitness.event).not.toBe(committed);
    expect(Object.isFrozen(
      activeEventWitness.event.kind === 'event' ? activeEventWitness.event.payload : null,
    )).toBe(true);

    recovered.captureSnapshotManifest(() => checkpoint('2')).subscription.close();
    writeProjectionReceipt(paths, '2');
    recovered.advanceRetention({ throughEventId: '2' });

    const restarted = new EventSequencer(paths);
    expect(restarted.state()).toMatchObject({
      retentionLowWatermark: '3',
      reservations: [],
    });
    expect(restarted.readOperationWitness('retained-reconcile-event')).toEqual(activeEventWitness);
    expect(restarted.readOperationWitness('retained-reconcile-hole')).toEqual(activeHoleWitness);
    expect(restarted.reconcile(
      record.goalId,
      record.revision,
      'retained-reconcile-event',
      activeEventWitness.requestHash,
    )).toEqual(committed);
    expect(restarted.reconcile(
      'missing-retained-reconcile',
      0,
      'retained-reconcile-hole',
      activeHoleWitness.requestHash,
    )).toEqual(hole);
    expect(() => restarted.reconcile(
      record.goalId,
      record.revision,
      'retained-reconcile-event',
      '0'.repeat(64),
    )).toThrow(/request hash conflicts/);
    expect(() => restarted.reconcile(
      'conflicting-goal',
      record.revision,
      'retained-reconcile-event',
      activeEventWitness.requestHash,
    )).toThrow(/does not match Goal/);
    expect(() => restarted.reconcile(
      record.goalId,
      record.revision + 1,
      'retained-reconcile-event',
      activeEventWitness.requestHash,
    )).toThrow(/does not match Goal/);
  });

  it('deduplicates compacted operations exactly forever across restart', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    const appended = sequencer.appendBatch(Array.from({ length: 270 }, (_, index) => ({
      operationId: `durable-${index}`,
      plannedGoal: null,
      event: { event: 'durable', index },
    })));
    expect(appended).toHaveLength(270);
    expect(appended[0]?.eventId).toBe('1');
    expect(appended[269]?.eventId).toBe('270');
    sequencer.captureSnapshotManifest(() => checkpoint('270')).subscription.close();
    writeProjectionReceipt(paths, '270');
    const compacted = sequencer.advanceRetention({
      throughEventId: '270',
    });
    expect(compacted.reservations).toHaveLength(0);
    expect(Object.values(compacted.compactedOperations).flat()).toHaveLength(270);

    const restarted = new EventSequencer(paths);
    expect(restarted.append({
      operationId: 'durable-0',
      plannedGoal: null,
      event: { event: 'durable', index: 0 },
    })).toEqual(appended[0]);
    expect(() => restarted.append({
      operationId: 'durable-0',
      plannedGoal: null,
      event: { event: 'changed' },
    })).toThrow(/conflicting request/);
    expect(restarted.append({
      operationId: 'unrelated-after-compaction',
      plannedGoal: null,
      event: { event: 'available' },
    })).toMatchObject({ eventId: '271' });
  });

  it('discards a saturated legacy filter instead of denying an unrelated operation', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.state();
    const statePath = resolveEventSequencerStatePath(paths);
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    state.compactedOperationFilter = 'f'.repeat(4096);
    fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');

    expect(sequencer.append({
      operationId: 'unrelated-to-saturated-filter',
      plannedGoal: null,
      event: { event: 'available' },
    })).toMatchObject({ eventId: '1' });
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8'))).not.toHaveProperty('compactedOperationFilter');
  });

  it('rejects a same-Goal batch before commits can create ambiguous crash recovery', () => {
    const paths = createPaths();
    const committed: number[] = [];
    const sequencer = new EventSequencer(paths, {
      faultInjector: (stage, eventId) => {
        if (stage === 'after_commit' && eventId === '2') throw new Error('second commit crash');
      },
    });

    expect(() => sequencer.appendBatch([
      {
        operationId: 'same-goal-revision-zero',
        plannedGoal: { goalId: 'same-goal', revision: 0, hash: 'revision-zero' },
        event: { event: 'goal_created' },
        commit: () => { committed.push(0); },
      },
      {
        operationId: 'same-goal-revision-one',
        plannedGoal: { goalId: 'same-goal', revision: 1, hash: 'revision-one' },
        event: { event: 'goal_updated' },
        commit: () => { committed.push(1); },
      },
    ])).toThrow(/duplicate Goal same-goal/);
    expect(committed).toEqual([]);

    const restarted = new EventSequencer(paths);
    expect(restarted.state()).toMatchObject({ nextEventId: '1', resolvedHighWatermark: '0' });
    expect(restarted.readOrdered('1')).toEqual([]);
  });

  it('captures immutable Goal pointers at H and subscribes from H+1 without gaps', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.state();
    const revisionZero = goal('snapshot-goal', 0);
    const pointerZero = writeAndPoint(paths, revisionZero);
    appendCanonicalEvent(sequencer, {
      operationId: 'goal-revision-zero',
      plannedGoal: pointerZero,
      event: { event: 'goal_created' },
    });

    const boundary = sequencer.captureSnapshotManifest(() => checkpoint('1'));
    expect(boundary.manifest).toMatchObject({
      highWatermarkEventId: '1',
      startEventId: '2',
      goalPointers: [{ goalId: 'snapshot-goal', revision: 0, hash: pointerZero.hash }],
    });

    const revisionOne = { ...revisionZero, revision: 1, updatedAt: '2026-07-13T00:00:01.000Z' };
    const pointerOne = writeAndPoint(paths, revisionOne);
    appendCanonicalEvent(sequencer, {
      operationId: 'goal-revision-one',
      plannedGoal: pointerOne,
      event: { event: 'goal_updated' },
    });

    const materialized = sequencer.materializeSnapshot(boundary.manifest);
    expect(materialized.highWatermarkEventId).toBe('1');
    expect(materialized.goals).toMatchObject([{ goalId: 'snapshot-goal', revision: 0 }]);
    expect(boundary.subscription.read()).toMatchObject({
      kind: 'events',
      fromEventId: '2',
      throughEventId: '2',
      events: [{ eventId: '2', payload: { event: 'goal_updated' } }],
    });
    boundary.subscription.acknowledge('2');
  });

  it('reuses an immutable same-H manifest while minting a fresh pin for every client', () => {
    const paths = createPaths();
    let now = Date.parse(TS);
    const sequencer = new EventSequencer(paths, {
      now: () => new Date(now).toISOString(),
    });
    sequencer.append({ operationId: 'same-h', plannedGoal: null, event: { event: 'at-h' } });

    const first = sequencer.captureSnapshotManifest(() => checkpoint('1'));
    const durableBytes = fs.readFileSync(resolveSnapshotPath(paths, '1'));
    now += 60_000;
    const second = sequencer.captureSnapshotManifest(() => checkpoint('1'));

    expect(second.manifest).toEqual(first.manifest);
    expect(second.manifest.capturedAt).toBe(TS);
    expect(fs.readFileSync(resolveSnapshotPath(paths, '1'))).toEqual(durableBytes);
    expect(sequencer.materializeSnapshot(first.manifest).highWatermarkEventId).toBe('1');
    expect(sequencer.materializeSnapshot(second.manifest).highWatermarkEventId).toBe('1');
    expect(fs.readdirSync(path.join(paths.baseDir, 'event-subscription-pins'))
      .filter((name) => name.endsWith('.json'))).toHaveLength(2);

    first.subscription.close();
    second.subscription.close();
  });

  it('rejects a divergent checkpoint callback without replacing the same-H manifest', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.append({
      operationId: 'same-h-checkpoint',
      plannedGoal: null,
      event: { event: 'at-h' },
    });
    const first = sequencer.captureSnapshotManifest(() => checkpoint('1'));
    const snapshotPath = resolveSnapshotPath(paths, '1');
    const durableBytes = fs.readFileSync(snapshotPath);

    expect(() => sequencer.captureSnapshotManifest(() => ({
      ...checkpoint('1'),
      checkpoint: { ledgerThroughEventId: '1', divergent: true },
    }))).toThrow(/immutable captured semantics/);
    expect(fs.readFileSync(snapshotPath)).toEqual(durableBytes);
    expect(sequencer.materializeSnapshot(first.manifest).highWatermarkEventId).toBe('1');

    first.subscription.close();
  });

  it('reuses the retained idle-H snapshot to establish a fresh H+1 catch-up pin', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.append({ operationId: 'retained-idle-h', plannedGoal: null, event: { event: 'at-h' } });
    const initial = sequencer.captureSnapshotManifest(() => checkpoint('1'));
    initial.subscription.close();
    writeProjectionReceipt(paths, '1');
    sequencer.advanceRetention({ throughEventId: '1' });
    expect(sequencer.replay('0')).toMatchObject({
      kind: 'snapshot_required',
      retentionLowWatermark: '2',
      resolvedHighWatermark: '1',
    });

    const catchUp = new EventSequencer(paths).captureSnapshotManifest(() => checkpoint('1'));
    expect(catchUp.manifest).toEqual(initial.manifest);
    expect(catchUp.subscription.startEventId).toBe('2');
    sequencer.append({
      operationId: 'retained-idle-h-plus-one',
      plannedGoal: null,
      event: { event: 'after-snapshot' },
    });
    expect(catchUp.subscription.read()).toMatchObject({
      kind: 'events',
      fromEventId: '2',
      throughEventId: '2',
      events: [{ eventId: '2', operationId: 'retained-idle-h-plus-one' }],
    });
    catchUp.subscription.acknowledge('2');
    catchUp.subscription.close();
  });
  it('pins H+1 across processes until the subscription acknowledges its first event', async () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.append({ operationId: 'pin-h', plannedGoal: null, event: { event: 'at-h' } });
    const boundary = sequencer.captureSnapshotManifest(() => checkpoint('1'));

    const worker = spawnChildAppend(paths, 'pin-h-plus-one', null);
    await worker.ready;
    worker.start();
    await worker.done;

    const laterBoundary = new EventSequencer(paths).captureSnapshotManifest(() => checkpoint('2'));
    laterBoundary.subscription.close();
    writeProjectionReceipt(paths, '2');
    expect(() => new EventSequencer(paths).advanceRetention({
      throughEventId: '2',
    })).toThrow(/live subscription cursor 1/);

    expect(boundary.subscription.read()).toMatchObject({
      kind: 'events',
      fromEventId: '2',
      throughEventId: '2',
      events: [{ eventId: '2', operationId: 'pin-h-plus-one' }],
    });
    expect(() => new EventSequencer(paths).advanceRetention({
      throughEventId: '2',
    })).toThrow(/live subscription cursor 1/);
    expect(() => boundary.subscription.acknowledge('1')).toThrow(/exact pending batch/);
    expect(() => boundary.subscription.acknowledge('3')).toThrow(/exact pending batch/);
    boundary.subscription.acknowledge('2');
    expect(() => boundary.subscription.acknowledge('2')).toThrow(/exact pending batch/);
    boundary.subscription.close();
    expect(new EventSequencer(paths).advanceRetention({
      throughEventId: '2',
    }).retentionLowWatermark).toBe('3');
  }, 20_000);

  it.each(['closed', 'expired'] as const)('ignores %s subscription pins during retention', (mode) => {
    const paths = createPaths();
    let now = Date.parse(TS);
    const options = {
      now: () => new Date(now).toISOString(),
      subscriptionLeaseMs: 1_000,
    };
    const sequencer = new EventSequencer(paths, options);
    sequencer.append({ operationId: `pin-${mode}`, plannedGoal: null, event: { event: mode } });
    const { subscription } = sequencer.captureSnapshotManifest(() => checkpoint('1'));
    if (mode === 'closed') subscription.close();
    else now += 1_001;
    writeProjectionReceipt(paths, '1');

    expect(new EventSequencer(paths, options).advanceRetention({
      throughEventId: '1',
    }).retentionLowWatermark).toBe('2');
    if (mode === 'expired') expect(() => subscription.read()).toThrow(/missing|expired/);
  });

  it('atomically replays through H and persists a protected unacknowledged subscription', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.state();
    sequencer.append({ operationId: 'protected-replay-h', plannedGoal: null, event: { event: 'at-h' } });

    const protectedReplay = sequencer.replayWithSubscription('0');
    expect(protectedReplay).toMatchObject({
      kind: 'events',
      replay: {
        fromEventId: '1',
        throughEventId: '1',
        events: [{ eventId: '1' }],
      },
      subscription: { startEventId: '1' },
    });
    if (protectedReplay.kind !== 'events') throw new Error('expected replay events');
    protectedReplay.subscription.acknowledge('1');

    sequencer.append({
      operationId: 'protected-replay-h-plus-one',
      plannedGoal: null,
      event: { event: 'after-h' },
    });
    expect(protectedReplay.subscription.read()).toMatchObject({
      kind: 'events',
      fromEventId: '2',
      throughEventId: '2',
      events: [{ eventId: '2' }],
    });
    protectedReplay.subscription.acknowledge('2');
    protectedReplay.subscription.close();

    const direct = sequencer.subscribeFrom('3');
    sequencer.append({
      operationId: 'direct-subscription',
      plannedGoal: null,
      event: { event: 'direct' },
    });
    expect(direct.read()).toMatchObject({
      kind: 'events',
      fromEventId: '3',
      events: [{ eventId: '3' }],
    });
    direct.acknowledge('3');
    direct.close();
  });
  it('binds durable mutation delivery proofs to coordinator authority and the full event envelope', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.state();
    const goalId = 'delivery-proof-goal';
    const pointer = writeAndPoint(paths, goal(goalId));
    const mutationEvent: MutationEvent = {
      operationId: `create-${goalId}`,
      goalId,
      ingressSeq: '1',
      baseRevision: 0,
      plannedRevision: 0,
      plannedGoalHash: pointer.hash,
      requestHash: 'a'.repeat(64),
      operationReference: operation(goalId),
      authorityGeneration: 0,
      event: { event: 'goal_created' },
    };
    sequencer.append({
      operationId: mutationEvent.operationId,
      plannedGoal: pointer,
      event: mutationEvent,
    });
    const delivery: MutationDelivery = {
      operationId: mutationEvent.operationId,
      goalId,
      committedRevision: 0,
      journalHash: 'b'.repeat(64),
      requestHash: mutationEvent.requestHash,
      plannedGoalHash: pointer.hash,
      authorityGeneration: mutationEvent.authorityGeneration,
      eventHash: createHash('sha256').update(JSON.stringify(mutationEvent)).digest('hex'),
    };

    const proof = sequencer.deliver(delivery);
    expect(sequencer.verifyDelivery(delivery, proof)).toBe(true);
    expect(sequencer.deliver(delivery)).toEqual(proof);

    for (const changed of [
      { ...proof, requestHash: 'c'.repeat(64) },
      { ...proof, eventHash: 'd'.repeat(64) },
      { ...proof, journalHash: 'e'.repeat(64) },
      { ...proof, authorityGeneration: 1 },
      { ...proof, durableDeliveryId: 'f'.repeat(64) },
    ]) {
      expect(sequencer.verifyDelivery(delivery, changed)).toBe(false);
    }
    const underBound = {
      operationId: proof.operationId,
      journalHash: proof.journalHash,
      durableDeliveryId: proof.durableDeliveryId,
    } as unknown as MutationDeliveryProof;
    expect(sequencer.verifyDelivery(delivery, underBound)).toBe(false);

    const receiptPath = fs.readdirSync(path.join(paths.baseDir, 'mutation-delivery-receipts'))
      .filter((name) => name.endsWith('.json'))
      .map((name) => path.join(paths.baseDir, 'mutation-delivery-receipts', name))[0]!;
    const receiptBytes = fs.readFileSync(receiptPath, 'utf8');
    const changedReceipt = JSON.parse(receiptBytes) as {
      durableDeliveryId: string;
    };
    changedReceipt.durableDeliveryId = '0'.repeat(64);
    fs.writeFileSync(receiptPath, `${JSON.stringify(changedReceipt, null, 2)}\n`);
    expect(sequencer.verifyDelivery(delivery, proof)).toBe(false);
    expect(() => sequencer.deliver(delivery)).toThrow(/durableDeliveryId/);

    fs.writeFileSync(receiptPath, receiptBytes);
    expect(sequencer.verifyDelivery(delivery, proof)).toBe(true);
  });
  it('passes the reserved event ID to commit while the global lock is held', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.state();
    const pointer = writeAndPoint(paths, goal('event-id-projection'));
    const observed: string[] = [];

    const event = sequencer.append({
      operationId: 'event-id-projection',
      plannedGoal: pointer,
      event: { event: 'goal_created' },
      commit: (eventId) => {
        observed.push(eventId);
        expect(fs.existsSync(resolveEventSequencerLockPath(paths))).toBe(true);
        const durable = JSON.parse(
          fs.readFileSync(resolveEventSequencerStatePath(paths), 'utf8'),
        ) as { reservations: Array<{ eventId: string; status: string }> };
        expect(durable.reservations).toContainEqual(
          expect.objectContaining({ eventId, status: 'reserved' }),
        );
      },
    });

    expect(event.eventId).toBe('1');
    expect(observed).toEqual(['1']);
    expect(fs.existsSync(resolveEventSequencerLockPath(paths))).toBe(false);
  });
  it('rejects tampered embedded Goals and incomplete durable snapshot manifests', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.state();
    const record = goal('snapshot-integrity');
    const pointer = writeAndPoint(paths, record);
    sequencer.append({
      operationId: 'snapshot-integrity-event',
      plannedGoal: pointer,
      event: { event: 'goal_created', goalId: record.goalId },
    });
    const { manifest } = sequencer.captureSnapshotManifest(() => checkpoint('1'));

    const tampered = structuredClone(manifest);
    tampered.goalPointers[0]!.snapshot = {
      ...record,
      updatedAt: '2026-07-13T00:00:09.000Z',
    };
    expect(() => sequencer.materializeSnapshot(tampered)).toThrow(/embedded Goal/);
    const checkpointTampered = structuredClone(manifest);
    checkpointTampered.commandLedgerCheckpoint.checkpoint = { ledgerThroughEventId: 'forged' };
    expect(() => sequencer.materializeSnapshot(checkpointTampered)).toThrow(
      /checkpoint bytes, materialized checkpoint, and hash must match/,
    );
    const checkpointSubstituted = structuredClone(manifest);
    checkpointSubstituted.commandLedgerCheckpoint.checkpoint = {
      ledgerThroughEventId: 'forged',
    };
    checkpointSubstituted.commandLedgerCheckpointBytes = stableJson(
      checkpointSubstituted.commandLedgerCheckpoint,
    );
    checkpointSubstituted.commandLedgerCheckpointHash = createHash('sha256')
      .update(checkpointSubstituted.commandLedgerCheckpointBytes)
      .digest('hex');
    expect(() => sequencer.materializeSnapshot(checkpointSubstituted)).toThrow(
      /durable captured manifest/,
    );

    const snapshotPath = path.join(paths.snapshotsDir, '1.json');
    const incomplete = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as Record<string, unknown>;
    incomplete.goalPointers = [];
    fs.writeFileSync(snapshotPath, `${JSON.stringify(incomplete, null, 2)}\n`);
    writeProjectionReceipt(paths, '1');
    expect(() => sequencer.advanceRetention({
      throughEventId: '1',
    })).toThrow(/goalSetHash|missing committed Goal/);
  });

  it('isolates approved legacy tasks.jsonl appends from canonical aliases', () => {
    const paths = createPaths();
    const legacyFile = path.join(paths.baseDir, 'tasks.jsonl');
    const legacy = appendEvent(legacyFile, { event: 'legacy' });

    expect(legacy).toMatchObject({ event: 'legacy' });
    expect(legacy).not.toHaveProperty('eventId');
    expect(JSON.parse(fs.readFileSync(legacyFile, 'utf8'))).not.toHaveProperty('eventId');

    const sequencer = new EventSequencer(paths);
    sequencer.append({ operationId: 'canonical', plannedGoal: null, event: { event: 'canonical' } });
    const canonicalFile = paths.eventSequencerLogFile;
    const aliasFile = path.join(paths.baseDir, 'alias', 'tasks.jsonl');
    fs.mkdirSync(path.dirname(aliasFile), { recursive: true });
    fs.symlinkSync(canonicalFile, aliasFile);
    expect(() => appendEvent(aliasFile, { event: 'symlink-bypass' })).toThrow();
    fs.unlinkSync(aliasFile);

    fs.linkSync(canonicalFile, aliasFile);
    expect(() => appendEvent(aliasFile, { event: 'hard-link-bypass' })).toThrow(/isolated regular file/);
    fs.unlinkSync(aliasFile);

    const caseAlias = path.join(path.dirname(canonicalFile), 'EVENTS.JSONL');
    expect(() => appendEvent(caseAlias, { event: 'case-bypass' })).toThrow(
      /canonical events must be appended/,
    );
    expect(() => appendEvent(canonicalFile, { event: 'canonical-bypass' })).toThrow(
      /canonical events must be appended/,
    );
  });
  it('does not let a concurrent stale reaper delete a replacement live lock', () => {
    const paths = createPaths();
    const lockPath = resolveEventSequencerLockPath(paths);
    new EventSequencer(paths).state();
    const ownerPath = path.join(`${lockPath}.owners`, `${process.pid}.json`);
    const owner = JSON.parse(fs.readFileSync(ownerPath, 'utf8')) as Record<string, unknown>;
    const stale = {
      ...owner,
      nonce: 'stale-owner',
      bootId: owner.bootId === 'a'.repeat(64) ? 'b'.repeat(64) : 'a'.repeat(64),
      processStartId: 'prior-process-start',
    };
    fs.writeFileSync(lockPath, `${JSON.stringify(stale)}\n`);

    const replacementNonce = 'replacement-live-owner';
    const replacement = { ...owner, nonce: replacementNonce };
    const replacementCandidate = `${lockPath}.${process.pid}.${replacementNonce}.candidate`;
    const originalRename = fs.renameSync.bind(fs);
    let replaced = false;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      if (!replaced && source === lockPath) {
        replaced = true;
        const firstReaperPath = `${lockPath}.first-reaper`;
        originalRename(source, firstReaperPath);
        fs.unlinkSync(firstReaperPath);
        fs.writeFileSync(replacementCandidate, `${JSON.stringify(replacement)}\n`);
        fs.linkSync(replacementCandidate, lockPath);
      }
      originalRename(source, destination);
    });
    try {
      expect(() => new EventSequencer(paths, { lockTimeoutMs: 20 }).state()).toThrow(
        /timed out acquiring/,
      );
    } finally {
      renameSpy.mockRestore();
    }

    expect(replaced).toBe(true);
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8'))).toMatchObject({
      nonce: replacementNonce,
    });
    const lockInode = fs.lstatSync(lockPath);
    const replacementInode = fs.lstatSync(replacementCandidate);
    expect([lockInode.dev, lockInode.ino]).toEqual([replacementInode.dev, replacementInode.ino]);
  });

  it('fails closed before creating a lock when current process identity is unavailable', () => {
    const paths = createPaths();
    const lockPath = resolveEventSequencerLockPath(paths);
    const ownerPath = path.join(`${lockPath}.owners`, `${process.pid}.json`);

    expect(() => new EventSequencer(paths, {
      processStartIdForPid: () => null,
    }).state()).toThrow(/cannot establish current process start identity/);

    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.existsSync(ownerPath)).toBe(false);
    expect(fs.readdirSync(path.dirname(lockPath)).some(
      (name) => name.startsWith(`${path.basename(lockPath)}.${process.pid}.`)
        && name.endsWith('.candidate'),
    )).toBe(false);
  });

  it('fails closed on unavailable boot identity without creating or removing lock authority', () => {
    const freshPaths = createPaths();
    const freshLockPath = resolveEventSequencerLockPath(freshPaths);
    const freshOwnerPath = path.join(`${freshLockPath}.owners`, `${process.pid}.json`);

    expect(() => new EventSequencer(freshPaths, {
      bootIdentity: () => null,
    }).state()).toThrow(/cannot establish current boot identity/);
    expect(fs.existsSync(freshLockPath)).toBe(false);
    expect(fs.existsSync(freshOwnerPath)).toBe(false);
    expect(fs.readdirSync(path.dirname(freshLockPath)).some(
      (name) => name.startsWith(`${path.basename(freshLockPath)}.${process.pid}.`)
        && name.endsWith('.candidate'),
    )).toBe(false);

    const livePaths = createPaths();
    const liveLockPath = resolveEventSequencerLockPath(livePaths);
    new EventSequencer(livePaths).state();
    const liveOwnerPath = path.join(`${liveLockPath}.owners`, `${process.pid}.json`);
    const liveOwner = JSON.parse(fs.readFileSync(liveOwnerPath, 'utf8')) as Record<string, unknown>;
    const liveLock = { ...liveOwner, nonce: 'live-boot-unverifiable-lock' };
    const liveLockBytes = `${JSON.stringify(liveLock)}\n`;
    fs.writeFileSync(liveLockPath, liveLockBytes);

    expect(() => new EventSequencer(livePaths, {
      bootIdentity: () => null,
    }).state()).toThrow(/cannot establish current boot identity/);
    expect(fs.readFileSync(liveLockPath, 'utf8')).toBe(liveLockBytes);
    expect(fs.readdirSync(path.dirname(liveLockPath)).some(
      (name) => name.startsWith(`${path.basename(liveLockPath)}.${process.pid}.`)
        && name.endsWith('.candidate'),
    )).toBe(false);
  });

  it('reclaims a reused PID lock identity', () => {
    const paths = createPaths();
    const lockPath = resolveEventSequencerLockPath(paths);
    const ownerPath = path.join(`${lockPath}.owners`, `${process.pid}.json`);
    const reusedIdentity = {
      schemaVersion: 1,
      kind: 'event_sequencer_lock',
      pid: process.pid,
      nonce: 'stale-pid-owner',
      bootId: 'a'.repeat(64),
      processStartId: 'prior-process-start',
      createdAt: TS,
    };
    fs.mkdirSync(path.dirname(ownerPath), { recursive: true });
    fs.writeFileSync(lockPath, `${JSON.stringify(reusedIdentity)}\n`);
    fs.writeFileSync(ownerPath, `${JSON.stringify({
      ...reusedIdentity,
      nonce: 'process-owner',
    })}\n`);

    expect(new EventSequencer(paths, { lockTimeoutMs: 50 }).state().nextEventId).toBe('1');
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('keeps a live lock fenced when its process identity cannot be verified', () => {
    const paths = createPaths();
    const lockPath = resolveEventSequencerLockPath(paths);
    new EventSequencer(paths).state();
    const currentOwnerPath = path.join(`${lockPath}.owners`, `${process.pid}.json`);
    const currentOwner = JSON.parse(
      fs.readFileSync(currentOwnerPath, 'utf8'),
    ) as Record<string, unknown>;
    const liveOwner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    const liveOwnerPid = liveOwner.pid;
    if (liveOwnerPid === undefined) throw new Error('spawned lock owner has no pid');
    const liveOwnerPath = path.join(`${lockPath}.owners`, `${liveOwnerPid}.json`);
    const liveIdentity = {
      ...currentOwner,
      pid: liveOwnerPid,
      nonce: 'live-unverifiable-lock',
      processStartId: 'unverifiable-process-start',
    };
    fs.writeFileSync(liveOwnerPath, `${JSON.stringify({
      ...liveIdentity,
      nonce: 'process-owner',
    })}\n`);
    fs.writeFileSync(lockPath, `${JSON.stringify(liveIdentity)}\n`);

    try {
      expect(() => new EventSequencer(paths, {
        lockTimeoutMs: 20,
        processStartIdForPid: (pid) => (
          pid === process.pid ? currentOwner.processStartId as string : null
        ),
      }).state()).toThrow(/timed out acquiring/);
      expect(JSON.parse(fs.readFileSync(lockPath, 'utf8'))).toMatchObject({
        pid: liveOwnerPid,
        nonce: 'live-unverifiable-lock',
      });
    } finally {
      liveOwner.kill();
    }
  });

  it('preserves an action failure plus lock-link and candidate cleanup failures in order', () => {
    const paths = createPaths();
    const sequencer = new EventSequencer(paths);
    sequencer.state();
    const pointer = writeAndPoint(paths, goal('lock-cleanup-aggregation'));
    const lockPath = resolveEventSequencerLockPath(paths);
    const primary = new Error('primary append action failure');
    const lockCleanup = new Error('lock-link cleanup failure');
    const candidateCleanup = new Error('candidate cleanup failure');
    const originalRename = fs.renameSync.bind(fs);
    const originalUnlink = fs.unlinkSync.bind(fs);
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      if (path.resolve(String(source)) === path.resolve(lockPath)) throw lockCleanup;
      originalRename(source, destination);
    });
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
      if (String(target).endsWith('.candidate')) throw candidateCleanup;
      originalUnlink(target);
    });
    let observed: unknown;
    try {
      try {
        sequencer.append({
          operationId: 'lock-cleanup-aggregation-op',
          plannedGoal: pointer,
          event: { event: 'cleanup-aggregation' },
          commit: () => {
            throw primary;
          },
        });
      } catch (error) {
        observed = error;
      }
    } finally {
      renameSpy.mockRestore();
      unlinkSpy.mockRestore();
    }
    expect(observed).toBeInstanceOf(AggregateError);
    const aggregate = observed as AggregateError;
    expect(aggregate.cause).toBe(primary);
    expect(aggregate.errors).toEqual([primary, lockCleanup, candidateCleanup]);
  });

  it('preserves write, descriptor-close, and temporary cleanup failures in order', () => {
    const paths = createPaths();
    const primary = new Error('primary durable write failure');
    const descriptorCleanup = new Error('descriptor cleanup failure');
    const temporaryCleanup = new Error('temporary cleanup failure');
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
      throw primary;
    });
    const closeSpy = vi.spyOn(fs, 'closeSync').mockImplementationOnce(() => {
      throw descriptorCleanup;
    });
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => {
      throw temporaryCleanup;
    });
    let observed: unknown;
    try {
      try {
        new EventSequencer(paths).state();
      } catch (error) {
        observed = error;
      }
    } finally {
      writeSpy.mockRestore();
      closeSpy.mockRestore();
      unlinkSpy.mockRestore();
    }
    expect(observed).toBeInstanceOf(AggregateError);
    const aggregate = observed as AggregateError;
    expect(aggregate.cause).toBe(primary);
    expect(aggregate.errors).toEqual([primary, descriptorCleanup, temporaryCleanup]);
  });
  it('derives stable process identities across caller locale, timezone, and PATH', () => {
    const moduleUrl = pathToFileURL(path.resolve('src/state/actor-context.ts')).href;
    const source = `
      const { readStableBootIdentity, readStableProcessStartIdentity } =
        await import(process.env.ACTOR_CONTEXT_MODULE);
      process.stdout.write(JSON.stringify({
        boot: readStableBootIdentity(),
        start: readStableProcessStartIdentity(Number(process.env.OWNER_PID)),
      }));
    `;
    const observe = (environment: NodeJS.ProcessEnv) => execFileSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '--eval', source],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          ...environment,
          ACTOR_CONTEXT_MODULE: moduleUrl,
          OWNER_PID: String(process.pid),
        },
      },
    );
    expect(observe({
      PATH: '/definitely-not-a-tool-path',
      LC_ALL: 'fr_FR.UTF-8',
      LANG: 'fr_FR.UTF-8',
      TZ: 'Pacific/Honolulu',
    })).toBe(observe({
      PATH: '/another-untrusted-path',
      LC_ALL: 'C',
      LANG: 'C',
      TZ: 'Europe/London',
    }));
  });
});
