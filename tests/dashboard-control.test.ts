import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import {
  DashboardControlError,
  DashboardControlService,
  DashboardMutationEventSequencer,
  dashboardCommandOperationId,
  type DashboardActorContextProvider,
  type DashboardCommandEffectVerifier,

  type DashboardCommandConsumer,
} from '../src/orchestration/dashboard-control.js';
import {
  ActorContextAuthority,
  deriveActorAuthorityFloorFile,
} from '../src/state/actor-context.js';
import { CONTROL_PLANE_SCHEMA_VERSION, type ActorContext } from '../src/state/control-plane-schema.js';
import {
  DashboardCommandLedger,
  dashboardCommandEventOperationId,
  dashboardCommandDiagnosticMessageHash,
  dashboardCommandRequestHash,
  type DashboardCommandAcknowledgement,
  type DashboardCommandRecord,
  type DashboardCommandRequest,
  validateDashboardCommandLedgerState,
  validateDashboardCommandRequest,
} from '../src/state/dashboard-commands.js';

import {
  EventSequencer,
  EventSubscription,
  projectionCursorReceiptSigningBytes,
  resolveProjectionCursorReceiptPath,
  resolveProjectionProducerRegistryPath,
  type ProjectionCursorReceipt,
  type ProjectionCursorReceiptClaims,
} from '../src/state/event-sequencer.js';
import { bootstrapGoalRecord, type GoalRecord } from '../src/state/goals.js';
import { ensureBaseState, resolvePaths, type ZigrixPaths } from '../src/state/paths.js';

const NOW = '2026-07-14T12:00:00.000Z';
const roots: string[] = [];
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

function writeProjectionReceipt(state: ZigrixPaths, throughEventId: string): void {
  const keyPair = generateKeyPairSync('ed25519');
  fs.writeFileSync(
    resolveProjectionProducerRegistryPath(state),
    `${JSON.stringify({
      schemaVersion: 1,
      kind: 'event_projection_producer_registry',
      producerId: 'dashboard-test-projection-producer',
      producerGeneration: '1',
      producerVersion: '1',
      publicKeyPem: keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    }, null, 2)}\n`,
  );
  const projectionCursors = {
    goals: throughEventId,
    tasks: throughEventId,
    index: throughEventId,
  };
  const claims = {
    schemaVersion: 1,
    kind: 'event_projection_cursor_receipt',
    producerId: 'dashboard-test-projection-producer',
    producerGeneration: '1',
    producerVersion: '1',
    throughEventId,
    projectionCursors,
    projectionCursorsHash: createHash('sha256')
      .update(`zigrix:event-projection-cursors:v1\0${stableJson(projectionCursors)}`)
      .digest('hex'),
  } as ProjectionCursorReceiptClaims;
  const receipt: ProjectionCursorReceipt = {
    ...claims,
    proofBytes: sign(
      null,
      projectionCursorReceiptSigningBytes(claims),
      keyPair.privateKey,
    ).toString('base64'),
  };
  const receiptPath = resolveProjectionCursorReceiptPath(state, throughEventId);
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
}

function paths(): ZigrixPaths {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-dashboard-control-'));
  roots.push(baseDir);
  const config = zigrixConfigSchema.parse({
    ...structuredClone(defaultConfig),
    paths: {
      baseDir,
      tasksDir: path.join(baseDir, 'tasks'),
      evidenceDir: path.join(baseDir, 'evidence'),
      promptsDir: path.join(baseDir, 'prompts'),
      eventsFile: path.join(baseDir, 'events.jsonl'),
      indexFile: path.join(baseDir, 'index.json'),
      runsDir: path.join(baseDir, 'runs'),
      rulesDir: path.join(baseDir, 'rules'),
    },
  });
  const resolved = resolvePaths(config);
  ensureBaseState(resolved);
  return resolved;
}

function operationReference(goalId: string) {
  return {
    operationId: randomUUID(),
    goalId,
    allowedOperation: 'create_goal' as const,
    actor: {
      actorKind: 'service' as const,
      principalId: 'test-bootstrap',
      bindingGeneration: 0,
    },
    expectedGoalRevision: 0,
    ingressSeq: null,
    submittedAt: NOW,
  };
}

function goal(goalId: string): GoalRecord {
  const changedBy = operationReference(goalId);
  return {
    schemaVersion: CONTROL_PLANE_SCHEMA_VERSION,
    kind: 'goal',
    goalId,
    revision: 0,
    status: 'open',
    taskMemberships: [],
    dagEdges: [],
    coordinatorBinding: {
      coordinatorAgentId: null,
      bindingGeneration: 0,
      changedBy,
      changedAt: NOW,
    },
    administratorBindingGeneration: 1,
    approvals: [],
    legacyProvenance: [],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function command(commandId = randomUUID(), expectedRevision = 0): DashboardCommandRequest {
  return {
    schemaVersion: 1,
    commandId,
    goalId: 'goal-dashboard',
    taskId: null,
    expectedRevision,
    kind: 'follow_up',
    payload: { message: 'inspect the failure' },
  };
}

function harness(options: {
  consumer?: boolean;
  acknowledge?: boolean;
  verifyProof?: boolean;
  consumerGeneration?: number;
  dispatchId?: string;
  omitProof?: boolean;
  prepareError?: Error;

} = {}) {

  const storePaths = paths();
  const sequencer = new EventSequencer(storePaths, { now: () => NOW });
  sequencer.state();
  bootstrapGoalRecord(storePaths, goal('goal-dashboard'));
  const nonceLedgerFile = path.join(storePaths.ingressDir, 'dashboard-test-nonces.json');
  const authority = new ActorContextAuthority({
    issuers: {
      dashboard: {
        secret: 'dashboard-control-test-secret-at-least-32-bytes',
        allowedActorKinds: ['administrator'],
      },
    },
    nonceLedgerFile,
    authorityFloorFile: deriveActorAuthorityFloorFile(nonceLedgerFile),
    now: () => new Date(NOW),
    nonceFactory: () => randomUUID(),
  });
  const issue = (request: DashboardCommandRequest, phase: string, operationId?: string): ActorContext => authority.issue({
    issuer: 'dashboard',
    actorKind: 'administrator',
    principalId: 'dashboard-server',
    bindingGeneration: 1,
    goalId: request.goalId,
    allowedOperation: 'update_goal',
    operationId: operationId ?? dashboardCommandOperationId(request.commandId, phase),
    ttlMs: 60_000,
  });
  const provider: DashboardActorContextProvider = {
    issue: (request) => authority.issue({
      issuer: 'dashboard',
      actorKind: 'administrator',
      principalId: 'dashboard-server',
      bindingGeneration: request.bindingGeneration,
      goalId: request.goalId,
      allowedOperation: request.operation,
      operationId: request.operationId,
      ttlMs: 60_000,
    }),
  };
  let durableAcknowledgement: DashboardCommandAcknowledgement | null = null;
  const consumer: DashboardCommandConsumer = {
    consumerId: 'test-consumer',
    generation: options.consumerGeneration ?? 7,
    kinds: ['follow_up'],
    prepare: () => {
      if (options.prepareError !== undefined) throw options.prepareError;
      return {
        targetDispatch: {
          dispatchId: options.dispatchId ?? 'dispatch-1',
          dispatchGeneration: 3,
        },
      };
    },
    deliver: (record) => {
      if (!options.acknowledge) return { acknowledgement: null };
      durableAcknowledgement ??= {
        commandId: record.request.commandId,
        consumerId: 'test-consumer',
        consumerGeneration: options.consumerGeneration ?? 7,
        dispatchId: options.dispatchId ?? 'dispatch-1',
        dispatchGeneration: 3,
        acknowledgementId: 'ack-1',
        outcome: 'applied',
        acknowledgedAt: NOW,
        effectProof: options.omitProof
          ? null
          : {
              schemaVersion: 1,
              commandId: record.request.commandId,
              requestHash: record.requestHash,
              commandRevision: record.status === 'queued'
                ? record.revision
                : record.status === 'delivered'
                  ? record.revision - 1
                  : record.revision - 2,
              goalId: record.request.goalId,
              committedGoalRevision: 3,
              consumerId: 'test-consumer',
              consumerGeneration: options.consumerGeneration ?? 7,
              dispatchId: options.dispatchId ?? 'dispatch-1',
              dispatchGeneration: 3,
              effectOperationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              effectEventId: '1',
              evidenceHash: 'a'.repeat(64),
            },

      };
      return { acknowledgement: durableAcknowledgement };
    },
  };
  const effectVerifier: DashboardCommandEffectVerifier = {
    verifierId: 'test-observable-effect-verifier',
    verifyApplied: (record, proof) => (options.verifyProof ?? true)
      && proof.commandId === record.request.commandId
      && proof.requestHash === record.requestHash
      && proof.goalId === record.request.goalId
      && proof.evidenceHash === 'a'.repeat(64),
  };

  const service = new DashboardControlService({
    paths: storePaths,
    sequencer,
    actorAuthority: authority,
    consumers: options.consumer ? [consumer] : [],
    effectVerifier: options.consumer ? effectVerifier : undefined,

    actorContextProvider: options.consumer ? provider : undefined,
    now: () => new Date(NOW),
  });
  return {
    storePaths,
    sequencer,
    service,
    issue,
    authority,
    provider,
    consumer,
    effectVerifier,
    acknowledgement: () => durableAcknowledgement,
  };
}

type SeedPhase = 'accepted' | 'queued' | 'delivered' | 'acked';

function seedPendingPhase(
  fixture: ReturnType<typeof harness>,
  request: DashboardCommandRequest,
  phase: SeedPhase,
  acceptedActor?: ActorContext,

): DashboardCommandRecord {
  const internals = fixture.service as unknown as {
    commitAccepted(
      request: DashboardCommandRequest,
      actor: ActorContext,
      operation: 'update_goal',
      requestHash: string,
    ): void;
    transition(
      previous: DashboardCommandRecord,
      status: 'queued' | 'delivered' | 'acked',
      delivery: Pick<
        DashboardCommandRecord,
        'consumerId' | 'consumerGeneration' | 'targetDispatch' | 'acknowledgement'
      >,
    ): DashboardCommandRecord;
  };
  internals.commitAccepted(
    request,
    acceptedActor ?? fixture.issue(request, 'accepted'),

    'update_goal',
    dashboardCommandRequestHash(request),
  );
  let current = fixture.service.get(request.commandId)!;
  if (phase === 'accepted') return current;
  const targetDispatch = fixture.consumer.prepare(current).targetDispatch;
  current = internals.transition(current, 'queued', {
    consumerId: fixture.consumer.consumerId,
    consumerGeneration: fixture.consumer.generation,
    targetDispatch,
    acknowledgement: null,
  });
  if (phase === 'queued') return current;
  const delivery = fixture.consumer.deliver(current);
  current = internals.transition(current, 'delivered', {
    consumerId: current.consumerId,
    consumerGeneration: current.consumerGeneration,
    targetDispatch: current.targetDispatch,
    acknowledgement: null,
  });
  if (phase === 'delivered') return current;
  if (delivery.acknowledgement === null) throw new Error('acked seed requires an acknowledgement');
  return internals.transition(current, 'acked', {
    consumerId: current.consumerId,
    consumerGeneration: current.consumerGeneration,
    targetDispatch: current.targetDispatch,
    acknowledgement: delivery.acknowledgement,
  });
}

function restart(fixture: ReturnType<typeof harness>, consumers = [fixture.consumer]): DashboardControlService {
  return new DashboardControlService({
    paths: fixture.storePaths,
    sequencer: fixture.sequencer,
    actorAuthority: fixture.authority,
    consumers,
    effectVerifier: fixture.effectVerifier,
    actorContextProvider: fixture.provider,
    now: () => new Date(NOW),
  });
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('DashboardControlService', () => {
  it('delegates immutable sequencer composition and exact canonical abort authority', () => {
    const fixture = harness();
    const wrapper = new DashboardMutationEventSequencer(fixture.sequencer, fixture.service.ledger);
    expect(wrapper.getCompositionIdentity()).toBe(fixture.sequencer.getCompositionIdentity());

    const binding = {
      goalId: 'goal-dashboard',
      operationId: '11111111-1111-4111-8111-111111111119',
      requestHash: 'a'.repeat(64),
    };
    const abort = vi.spyOn(fixture.sequencer, 'abortCanonical')
      .mockImplementation((received, authenticate) => {
        expect(received).toEqual(binding);
        authenticate();
        return true;
      });
    const authenticate = vi.fn();
    expect(wrapper.abortCanonical(binding, authenticate)).toBe(true);
    expect(authenticate).toHaveBeenCalledOnce();

    expect(() => wrapper.abortCanonical(binding, () => {
      throw new Error('terminal rejection is unauthenticated');
    })).toThrow('terminal rejection is unauthenticated');
    expect(abort).toHaveBeenCalledTimes(2);
  });
  it('returns the durable record for an exact retry and rejects changed-payload commandId reuse', () => {
    const fixture = harness({ consumer: true, acknowledge: true });
    const request = command('11111111-1111-4111-8111-111111111111');
    const actor = fixture.issue(request, 'accepted');

    const first = fixture.service.submit(request, actor);
    expect(first.status).toBe('applied');
    expect(fixture.service.submit(request, actor)).toEqual(first);
    expect(() => fixture.service.submit({
      ...request,
      payload: { message: 'changed payload' },
    }, actor)).toThrowError(expect.objectContaining({ code: 'command_id_conflict' }));
  });
  it('re-authenticates exact retries before reading or resuming durable command state', () => {
    const fixture = harness({ consumer: true, acknowledge: true });
    const request = command('12222222-2222-4222-8222-222222222222');
    const originalActor = fixture.issue(request, 'accepted');
    seedPendingPhase(fixture, request, 'accepted', originalActor);

    const forgedActor = {
      ...originalActor,
      attestation: `${originalActor.attestation.slice(0, -1)}${originalActor.attestation.endsWith('a') ? 'b' : 'a'}`,
    };
    expect(() => fixture.service.submit(request, forgedActor)).toThrow();
    expect(fixture.service.get(request.commandId)?.status).toBe('accepted');

    const staleActor = fixture.authority.issue({
      issuer: 'dashboard',
      actorKind: 'administrator',
      principalId: 'dashboard-server',
      bindingGeneration: 0,
      goalId: request.goalId,
      allowedOperation: 'update_goal',
      operationId: dashboardCommandOperationId(request.commandId, 'accepted'),
      ttlMs: 60_000,
    });
    expect(() => fixture.service.submit(request, staleActor)).toThrow();
    expect(fixture.service.get(request.commandId)?.status).toBe('accepted');

    expect(fixture.service.submit(request, originalActor).status).toBe('applied');
  });
  it('exposes no post-hoc event binder and reconciles eventIds from exact durable projections', () => {
    const fixture = harness({ consumer: true, acknowledge: true });
    const request = command('13333333-3333-4333-8333-333333333333');

    expect('bindEvent' in fixture.service.ledger).toBe(false);
    expect(fixture.service.submit(request, fixture.issue(request, 'accepted')).status).toBe('applied');
    expect(fixture.service.ledger.history(request.commandId, fixture.sequencer)
      .every((record) => record.eventId !== null)).toBe(true);
  });

  it('rejects a stale expected revision before capability evaluation', () => {
    const fixture = harness();
    const request = command('22222222-2222-4222-8222-222222222222', 9);
    expect(() => fixture.service.submit(request, fixture.issue(request, 'accepted')))
      .toThrowError(expect.objectContaining({ code: 'revision_conflict' }));
  });

  it('fails closed without a concrete consumer and never creates a fake command record', () => {
    const fixture = harness();
    const request = command('33333333-3333-4333-8333-333333333333');
    expect(fixture.service.capabilities().follow_up).toEqual({
      enabled: false,
      reason: 'capability_unsupported: no concrete consumer is registered for follow_up',
    });
    expect(() => fixture.service.submit(request, fixture.issue(request, 'accepted')))
      .toThrowError(expect.objectContaining({ code: 'capability_unsupported' }));
    expect(fixture.service.list()).toEqual([]);
    expect(fixture.sequencer.state().resolvedHighWatermark).toBe('0');
  });

  it('persists acked before applied and binds every phase to its exact globally ordered command event', () => {
    const fixture = harness({ consumer: true, acknowledge: true });
    const request = command('44444444-4444-4444-8444-444444444444');
    expect(fixture.service.submit(request, fixture.issue(request, 'accepted')).status).toBe('applied');

    const history = fixture.service.ledger.history(request.commandId, fixture.sequencer);
    expect(history.map((record) => record.status)).toEqual([
      'accepted',
      'queued',
      'delivered',
      'acked',
      'applied',
    ]);
    const eventIds = history.map((record) => record.eventId);
    expect(eventIds.every((eventId) => eventId !== null)).toBe(true);
    const orderedEventIds = history.map((record) => BigInt(record.eventId!));
    expect(orderedEventIds.every((eventId, index) =>
      index === 0 || orderedEventIds[index - 1]! < eventId)).toBe(true);
    for (const record of history) {
      const mutationWitness = fixture.sequencer.readOperationWitness(record.operationId);
      const commandWitness = fixture.sequencer.readOperationWitness(
        dashboardCommandEventOperationId(record.operationId),
      );
      expect(mutationWitness).toMatchObject({
        operationId: record.operationId,
        event: {
          kind: 'event',
          payload: {
            operationId: record.operationId,
            event: { type: 'dashboard_command_status' },
          },
        },
      });
      expect(BigInt(mutationWitness!.eventId) < BigInt(record.eventId!)).toBe(true);
      expect(commandWitness).toMatchObject({
        operationId: dashboardCommandEventOperationId(record.operationId),
        eventId: record.eventId,
        event: {
          kind: 'event',
          eventId: record.eventId,
          payload: { type: 'dashboard_command_status' },
        },
      });
    }
    expect(history[3]?.acknowledgement).not.toBeNull();
    expect(history[4]?.acknowledgement?.outcome).toBe('applied');
  });

  it('persists actor-authority failure after acknowledgement as an intervention across restart', () => {
    const fixture = harness({ consumer: true, acknowledge: true });
    const request = command('45555555-5555-4555-8555-555555555555');
    const issue = fixture.provider.issue.bind(fixture.provider);
    let injectFault = true;
    fixture.provider.issue = (phaseRequest) => {
      if (injectFault && phaseRequest.phase === 'applied') {
        injectFault = false;
        throw new Error('injected actor authority failure before applied persistence');
      }
      return issue(phaseRequest);
    };

    const intervention = fixture.service.submit(request, fixture.issue(request, 'accepted'));
    expect(intervention).toMatchObject({
      status: 'intervention_required',
      acknowledgement: { outcome: 'applied' },
      diagnostic: {
        errorCode: 'consumer_delivery_exception',
        rawMessage: 'injected actor authority failure before applied persistence',
      },
    });
    expect(fixture.service.ledger.history(request.commandId, fixture.sequencer).at(-1)?.status)
      .toBe('intervention_required');

    const recovered = restart(fixture);
    expect(recovered.get(request.commandId)).toEqual(intervention);
    expect(recovered.ledger.history(request.commandId, fixture.sequencer)
      .map((record) => record.status)).toEqual([
      'accepted',
      'queued',
      'delivered',
      'acked',
      'intervention_required',
    ]);
  });

  it('binds checkpoints to the requested event high watermark', () => {
    const fixture = harness({ consumer: true, acknowledge: true });
    const request = command('55555555-5555-4555-8555-555555555555');
    fixture.service.submit(request, fixture.issue(request, 'accepted'));

    const history = fixture.service.ledger.history(request.commandId, fixture.sequencer);
    const throughEventId = history[2]!.eventId!;
    const excludedEventId = history[3]!.eventId!;
    const checkpoint = fixture.service.checkpoint(throughEventId);
    expect(checkpoint).toMatchObject({
      schemaVersion: 1,
      kind: 'event_command_ledger_checkpoint',
      throughEventId,
      checkpoint: { revision: 3 },
    });
    expect(JSON.stringify(checkpoint.checkpoint)).not.toContain(`"eventId":"${excludedEventId}"`);
    const highWatermark = fixture.sequencer.state().resolvedHighWatermark;
    const boundary = fixture.sequencer.captureSnapshotManifest(fixture.service.checkpointCallback());
    expect(boundary.manifest.commandLedgerCheckpoint.throughEventId).toBe(highWatermark);
    expect(boundary.manifest.commandLedgerCheckpoint).toMatchObject({
      checkpoint: { revision: 5 },
    });
  });
  it('reconciles a null command projection into the lock-held H checkpoint before the ledger append', () => {
    const fixture = harness({ consumer: true, acknowledge: true });
    const request = command('56666666-6666-4666-8666-666666666666');
    const append = fixture.service.ledger.append.bind(fixture.service.ledger);
    let captured: ReturnType<EventSequencer['captureSnapshotManifest']> | null = null;
    fixture.service.ledger.append = ((record: unknown) => {
      if (captured === null) {
        append({ ...(record as DashboardCommandRecord), eventId: null });
        captured = fixture.sequencer.captureSnapshotManifest(fixture.service.checkpointCallback());
      }
      return append(record);
    }) as DashboardCommandLedger['append'];

    fixture.service.submit(request, fixture.issue(request, 'accepted'));

    expect(captured).not.toBeNull();
    expect(captured!.manifest.commandLedgerCheckpoint.checkpoint).toMatchObject({
      revision: 1,
      records: [{
        request: { commandId: request.commandId },
        status: 'accepted',
        eventId: expect.any(String),
      }],
    });
    expect(fixture.service.history(request.commandId).map((record) => record.status)).toEqual([
      'accepted',
      'queued',
      'delivered',
      'acked',
      'applied',
    ]);
    captured!.subscription.close();
  });

  it('fails a lock-held H checkpoint when a canonical command mutation lacks its projection witness', () => {
    const fixture = harness({ consumer: true, acknowledge: true });
    const request = command('57777777-7777-4777-8777-777777777777');
    const commit = fixture.sequencer.commit.bind(fixture.sequencer);
    fixture.sequencer.commit = ((event, commitCanonical) => {
      const proof = commit(event, commitCanonical);
      fixture.sequencer.captureSnapshotManifest(fixture.service.checkpointCallback());
      return proof;
    }) as EventSequencer['commit'];

    expect(() => fixture.service.submit(request, fixture.issue(request, 'accepted')))
      .toThrow(/has no projection witness at checkpoint/);
    expect(fixture.sequencer.readOperationWitness(dashboardCommandOperationId(request.commandId, 'accepted')))
      .not.toBeNull();
    expect(() => fixture.service.history(request.commandId))
      .toThrow(/has no durable projection witness/);
  });

  it('binds a snapshot at H to H+1 and makes replay-window fallback observable', () => {
    const fixture = harness({ consumer: true, acknowledge: true });
    const request = command('66666666-6666-4666-8666-666666666666');
    fixture.service.submit(request, fixture.issue(request, 'accepted'));

    const staleSubscription = new EventSubscription(fixture.sequencer, '1');
    const boundary = fixture.sequencer.captureSnapshotManifest(
      fixture.service.checkpointCallback(),
    );
    const highWatermark = boundary.manifest.highWatermarkEventId;
    const startEventId = (BigInt(highWatermark) + 1n).toString();

    expect(boundary.manifest.startEventId).toBe(startEventId);
    expect(boundary.subscription.startEventId).toBe(startEventId);

    staleSubscription.close();
    boundary.subscription.close();
    writeProjectionReceipt(fixture.storePaths, highWatermark);
    fixture.sequencer.advanceRetention({ throughEventId: highWatermark });
    expect(fixture.service.ledger.history(request.commandId, fixture.sequencer)
      .map((record) => record.status)).toEqual([
      'accepted',
      'queued',
      'delivered',
      'acked',
      'applied',
    ]);
    expect(fixture.sequencer.replay('0')).toMatchObject({
      kind: 'snapshot_required',
      retentionLowWatermark: startEventId,
      resolvedHighWatermark: highWatermark,
    });

    const liveSubscription = fixture.sequencer.subscribeFrom(startEventId);
    const next = fixture.sequencer.append({
      operationId: 'post-dashboard-snapshot',
      plannedGoal: null,
      event: { event: 'post_snapshot_command_reconciliation' },
    });
    expect(next.eventId).toBe(startEventId);
    expect(liveSubscription.read()).toMatchObject({
      kind: 'events',
      fromEventId: startEventId,
      throughEventId: startEventId,
      events: [{
        eventId: startEventId,
        operationId: 'post-dashboard-snapshot',
      }],
    });
    liveSubscription.close();
  });
  for (const [phase, commandId] of [
    ['accepted', '70000000-0000-4000-8000-000000000001'],
    ['queued', '70000000-0000-4000-8000-000000000002'],
    ['delivered', '70000000-0000-4000-8000-000000000003'],
    ['acked', '70000000-0000-4000-8000-000000000004'],
  ] as const) {
    it(`recovers an exact durable ${phase} command on restart`, () => {
      const fixture = harness({ consumer: true, acknowledge: true });
      const request = command(commandId);
      seedPendingPhase(fixture, request, phase);

      const recovered = restart(fixture);
      expect(recovered.get(request.commandId)?.status).toBe('applied');
      expect(recovered.ledger.history(request.commandId, fixture.sequencer).at(-1)).toMatchObject({
        status: 'applied',
        acknowledgement: { effectProof: { commandRevision: 2 } },
      });
    });
  }

  it('accepts only byte-exact acknowledgement replay after acked or terminal state', () => {
    const fixture = harness({ consumer: true, acknowledge: true });
    const request = command('71111111-1111-4111-8111-111111111111');
    const applied = fixture.service.submit(request, fixture.issue(request, 'accepted'));
    const acknowledgement = fixture.acknowledgement()!;

    expect(fixture.service.acknowledge(request.commandId, acknowledgement)).toEqual(applied);
    expect(() => fixture.service.acknowledge(request.commandId, {
      ...acknowledgement,
      acknowledgementId: 'changed-ack',
    })).toThrowError(expect.objectContaining({ code: 'acknowledgement_mismatch' }));
    expect(() => fixture.service.acknowledge(request.commandId, {
      ...acknowledgement,
      outcome: 'rejected',
      effectProof: null,
    })).toThrowError(expect.objectContaining({ code: 'acknowledgement_mismatch' }));
  });

  it('finishes verification when an exact acknowledgement is replayed from acked state', () => {
    const fixture = harness({ consumer: true, acknowledge: true });
    const request = command('71111111-1111-4111-8111-111111111112');
    const acked = seedPendingPhase(fixture, request, 'acked');
    let verificationCalls = 0;
    fixture.effectVerifier.verifyApplied = (record, proof) => {
      verificationCalls += 1;
      return proof.commandId === record.request.commandId;
    };

    const applied = fixture.service.acknowledge(request.commandId, acked.acknowledgement);

    expect(applied.status).toBe('applied');
    expect(verificationCalls).toBe(1);
    expect(fixture.service.history(request.commandId).map((record) => record.status)).toEqual([
      'accepted',
      'queued',
      'delivered',
      'acked',
      'applied',
    ]);
  });
  it('persists intervention when direct acknowledgement terminalization fails after ack durability', () => {
    const fixture = harness({ consumer: true, acknowledge: true });
    const request = command('71111111-1111-4111-8111-111111111114');
    const delivered = seedPendingPhase(fixture, request, 'delivered');
    const acknowledgement = fixture.consumer.deliver(delivered).acknowledgement;
    if (acknowledgement === null) throw new Error('test requires an acknowledgement');

    const internals = fixture.service as unknown as {
      transition(
        previous: DashboardCommandRecord,
        status: string,
        fields: unknown,
      ): DashboardCommandRecord;
    };
    const transition = internals.transition.bind(internals);
    internals.transition = (previous, status, fields) => {
      if (status === 'applied') throw new Error('applied projection failed after ack durability');
      return transition(previous, status, fields);
    };

    expect(() => fixture.service.acknowledge(request.commandId, acknowledgement))
      .toThrow('applied projection failed after ack durability');
    expect(fixture.service.get(request.commandId)).toMatchObject({
      status: 'intervention_required',
      acknowledgement,
      diagnostic: {
        commandId: request.commandId,
        errorCode: 'consumer_delivery_exception',
        rawMessage: 'applied projection failed after ack durability',
      },
    });
  });

  it('persists verifier exceptions from exact ack replay as bound intervention diagnostics', () => {
    const fixture = harness({ consumer: true, acknowledge: true });
    const request = command('71111111-1111-4111-8111-111111111113');
    const acked = seedPendingPhase(fixture, request, 'acked');
    fixture.effectVerifier.verifyApplied = () => {
      throw new Error('observable proof store unavailable');
    };

    const intervention = fixture.service.acknowledge(request.commandId, acked.acknowledgement);

    expect(intervention).toMatchObject({
      status: 'intervention_required',
      acknowledgement: acked.acknowledgement,
      diagnostic: {
        commandId: request.commandId,
        requestHash: acked.requestHash,
        commandRevision: acked.revision,
        consumerId: acked.consumerId,
        consumerGeneration: acked.consumerGeneration,
        dispatchId: acked.targetDispatch!.dispatchId,
        dispatchGeneration: acked.targetDispatch!.dispatchGeneration,
        errorCode: 'effect_verifier_exception',
        rawMessage: 'observable proof store unavailable',
        occurredAt: NOW,
      },
    });
    expect(intervention.diagnostic?.rawMessageHash).toBe(
      dashboardCommandDiagnosticMessageHash('observable proof store unavailable'),
    );
    expect(restart(fixture).get(request.commandId)).toEqual(intervention);
  });

  it('blocks recovery rather than rebinding a queued consumer generation or dispatch target', () => {
    const generationFixture = harness({ consumer: true, acknowledge: true });
    const generationRequest = command('72222222-2222-4222-8222-222222222221');
    const generationQueued = seedPendingPhase(generationFixture, generationRequest, 'queued');
    const changedGeneration = {
      ...generationFixture.consumer,
      generation: generationFixture.consumer.generation + 1,
    };
    const generationRecovery = restart(generationFixture, [changedGeneration]);
    expect(generationRecovery.get(generationRequest.commandId)).toMatchObject({
      status: 'delivery_blocked',
      blockedReason: 'consumer_identity_mismatch',
      consumerId: generationQueued.consumerId,
      consumerGeneration: generationQueued.consumerGeneration,
      targetDispatch: generationQueued.targetDispatch,
    });

    const dispatchFixture = harness({ consumer: true, acknowledge: true });
    const dispatchRequest = command('72222222-2222-4222-8222-222222222222');
    const dispatchQueued = seedPendingPhase(dispatchFixture, dispatchRequest, 'queued');
    const changedDispatch: DashboardCommandConsumer = {
      ...dispatchFixture.consumer,
      prepare: () => ({
        targetDispatch: { dispatchId: 'replacement-dispatch', dispatchGeneration: 4 },
      }),
    };
    const dispatchRecovery = restart(dispatchFixture, [changedDispatch]);
    expect(dispatchRecovery.get(dispatchRequest.commandId)).toMatchObject({
      status: 'delivery_blocked',
      blockedReason: 'dispatch_identity_mismatch',
      consumerId: dispatchQueued.consumerId,
      consumerGeneration: dispatchQueued.consumerGeneration,
      targetDispatch: dispatchQueued.targetDispatch,
    });
  });

  it('retains an exact durable diagnostic when an acked consumer replays changed acknowledgement bytes', () => {
    const fixture = harness({ consumer: true, acknowledge: true });
    const request = command('73333333-3333-4333-8333-333333333333');
    const acked = seedPendingPhase(fixture, request, 'acked');
    const changedConsumer: DashboardCommandConsumer = {
      ...fixture.consumer,
      deliver: () => ({
        acknowledgement: {
          ...acked.acknowledgement!,
          acknowledgementId: 'conflicting-replay',
        },
      }),
    };

    const recovered = restart(fixture, [changedConsumer]);
    const intervention = recovered.get(request.commandId)!;
    expect(intervention).toMatchObject({
      status: 'intervention_required',
      acknowledgement: acked.acknowledgement,
      diagnostic: {
        commandId: request.commandId,
        requestHash: acked.requestHash,
        commandRevision: acked.revision,
        consumerId: acked.consumerId,
        consumerGeneration: acked.consumerGeneration,
        dispatchId: acked.targetDispatch!.dispatchId,
        dispatchGeneration: acked.targetDispatch!.dispatchGeneration,
        errorCode: 'acknowledgement_mismatch',
        rawMessage: `command ${request.commandId} replayed different acknowledgement bytes`,
      },
    });
    expect(intervention.diagnostic?.rawMessageHash).toBe(
      dashboardCommandDiagnosticMessageHash(intervention.diagnostic?.rawMessage),
    );

    const replayed = restart(fixture, [fixture.consumer]);
    expect(JSON.stringify(replayed.get(request.commandId))).toBe(JSON.stringify(intervention));
    expect(replayed.history(request.commandId).at(-1)).toEqual(intervention);
  });

  it('persists prepare failures before dispatch and returns a restart-stable intervention', () => {
    const prepareError = Object.assign(new Error('prepare failed before dispatch allocation'), {
      code: 'prepare_failed',
    });
    const fixture = harness({ consumer: true, prepareError });
    const request = command('73333333-3333-4333-8333-333333333336');

    const intervention = fixture.service.submit(request, fixture.issue(request, 'accepted'));
    expect(intervention).toMatchObject({
      status: 'intervention_required',
      consumerId: fixture.consumer.consumerId,
      consumerGeneration: fixture.consumer.generation,
      targetDispatch: null,
      diagnostic: {
        phase: 'prepare',
        commandId: request.commandId,
        consumerId: fixture.consumer.consumerId,
        consumerGeneration: fixture.consumer.generation,
        dispatchId: null,
        dispatchGeneration: null,
        errorCode: 'prepare_failed',
        rawMessage: prepareError.message,
      },
    });

    const replayed = restart(fixture, [fixture.consumer]);
    expect(replayed.get(request.commandId)).toEqual(intervention);
  });

  it('persists prepare failures during constructor replay instead of aborting restart', () => {
    const fixture = harness({ consumer: true });
    const request = command('73333333-3333-4333-8333-333333333337');
    const accepted = seedPendingPhase(fixture, request, 'accepted');
    const failedConsumer: DashboardCommandConsumer = {
      ...fixture.consumer,
      prepare: () => {
        throw Object.assign(new Error('prepare replay failed'), { code: 'prepare_replay_failed' });
      },
    };

    const recovered = restart(fixture, [failedConsumer]);
    expect(recovered.get(request.commandId)).toMatchObject({
      status: 'intervention_required',
      targetDispatch: null,
      diagnostic: {
        phase: 'prepare',
        commandRevision: accepted.revision,
        dispatchId: null,
        dispatchGeneration: null,
        errorCode: 'prepare_replay_failed',
        rawMessage: 'prepare replay failed',
      },
    });
  });
  it('retains consumer delivery exceptions as exact intervention diagnostics across restart', () => {
    const fixture = harness({ consumer: true, acknowledge: true });
    const request = command('73333333-3333-4333-8333-333333333334');
    const queued = seedPendingPhase(fixture, request, 'queued');
    const failedConsumer: DashboardCommandConsumer = {
      ...fixture.consumer,
      deliver: () => {
        throw Object.assign(new Error('socket closed after exact dispatch write'), { code: 'socket_closed' });
      },
    };

    const recovered = restart(fixture, [failedConsumer]);
    const intervention = recovered.get(request.commandId)!;
    expect(intervention).toMatchObject({
      status: 'intervention_required',
      diagnostic: {
        commandId: request.commandId,
        requestHash: queued.requestHash,
        commandRevision: queued.revision,
        consumerId: queued.consumerId,
        consumerGeneration: queued.consumerGeneration,
        dispatchId: queued.targetDispatch!.dispatchId,
        dispatchGeneration: queued.targetDispatch!.dispatchGeneration,
        errorCode: 'socket_closed',
        rawMessage: 'socket closed after exact dispatch write',
      },
    });
    expect(intervention.acknowledgement).toBeNull();

    const replayed = restart(fixture, [fixture.consumer]);
    expect(JSON.stringify(replayed.get(request.commandId))).toBe(JSON.stringify(intervention));
    expect(replayed.history(request.commandId).at(-1)).toEqual(intervention);
  });

  it('bounds and redacts durable diagnostic text and normalizes unsafe reason codes', () => {
    const fixture = harness({ consumer: true, acknowledge: true });
    const request = command('73333333-3333-4333-8333-333333333335');
    seedPendingPhase(fixture, request, 'queued');
    const failedConsumer: DashboardCommandConsumer = {
      ...fixture.consumer,
      deliver: () => {
        throw Object.assign(
          new Error(`password=super-secret /Users/owen/private ${'x'.repeat(2_000)}`),
          { code: 'INVALID/UNBOUNDED/CODE' },
        );
      },
    };

    const intervention = restart(fixture, [failedConsumer]).get(request.commandId)!;
    const diagnostic = intervention.diagnostic!;

    expect(intervention.status).toBe('intervention_required');
    expect(diagnostic.errorCode).toBe('consumer_delivery_exception');
    expect(diagnostic.rawMessage.length).toBeLessThanOrEqual(512);
    expect(diagnostic.rawMessage).toContain('password=[redacted]');
    expect(diagnostic.rawMessage).toContain('[redacted path]');
    expect(diagnostic.rawMessage).not.toContain('super-secret');
    expect(diagnostic.rawMessage).not.toContain('/Users/owen/private');
    expect(diagnostic.rawMessageHash).toBe(
      dashboardCommandDiagnosticMessageHash(diagnostic.rawMessage),
    );
  });

  it('blocks observable-effect acknowledgement when proof is missing', () => {
    const missing = harness({ consumer: true, acknowledge: true, omitProof: true });
    const request = command('74444444-4444-4444-8444-444444444441');
    expect(missing.service.submit(request, missing.issue(request, 'accepted')))
      .toMatchObject({
        status: 'delivery_blocked',
        blockedReason: 'effect_proof_missing',
      });
  });

  it('blocks observable-effect acknowledgement when independent verification fails', () => {
    const invalid = harness({ consumer: true, acknowledge: true, verifyProof: false });
    const request = command('74444444-4444-4444-8444-444444444442');
    expect(invalid.service.submit(request, invalid.issue(request, 'accepted')))
      .toMatchObject({
        status: 'delivery_blocked',
        blockedReason: 'effect_verification_failed',
      });
  });

  it('requires the observable-effect verifier to return the exact boolean true', () => {
    const truthy = harness({ consumer: true, acknowledge: true });
    truthy.effectVerifier.verifyApplied =
      (() => 'verified') as DashboardCommandEffectVerifier['verifyApplied'];
    const request = command('74444444-4444-4444-8444-444444444444');
    expect(truthy.service.submit(request, truthy.issue(request, 'accepted')))
      .toMatchObject({
        status: 'delivery_blocked',
        blockedReason: 'effect_verification_failed',
      });
  });

  it('disables observable effects without an independent verifier', () => {
    const unavailable = harness();
    const service = new DashboardControlService({
      paths: unavailable.storePaths,
      sequencer: unavailable.sequencer,
      actorAuthority: unavailable.authority,
      consumers: [unavailable.consumer],
      actorContextProvider: unavailable.provider,
      now: () => new Date(NOW),
    });
    expect(service.capabilities().follow_up).toEqual({
      enabled: false,
      reason: 'capability_unsupported: no independent observable-effect verifier is registered',
    });
    const request = command('74444444-4444-4444-8444-444444444443');
    expect(() => service.submit(
      request,
      unavailable.issue(request, 'accepted'),
    )).toThrowError(expect.objectContaining({ code: 'capability_unsupported' }));
    expect(service.list()).toEqual([]);
  });

  it('rejects full-field event and ledger divergence', () => {
    const fixture = harness({ consumer: true, acknowledge: true });
    const request = command('75555555-5555-4555-8555-555555555555');
    fixture.service.submit(request, fixture.issue(request, 'accepted'));

    const state = JSON.parse(fs.readFileSync(fixture.service.ledger.filePath, 'utf8')) as {
      records: Array<Record<string, unknown>>;
    };
    state.records.at(-1)!.updatedAt = '2026-07-14T12:00:01.000Z';
    fs.writeFileSync(fixture.service.ledger.filePath, `${JSON.stringify(state)}\n`, 'utf8');

    expect(() => fixture.service.ledger.reconcile(fixture.sequencer))
      .toThrow(/conflicts with the ledger projection/);
  });

  it('rejects decreasing transition, acknowledgement, and diagnostic timestamps', () => {
    const fixture = harness({ consumer: true, acknowledge: true });
    const request = command('75555555-5555-4555-8555-555555555556');
    fixture.service.submit(request, fixture.issue(request, 'accepted'));
    const history = fixture.service.history(request.commandId);
    const stateWith = (records: DashboardCommandRecord[]) => ({
      schemaVersion: 1 as const,
      kind: 'dashboard_command_ledger' as const,
      revision: records.length,
      records,
    });
    const cloneHistory = (): DashboardCommandRecord[] =>
      JSON.parse(JSON.stringify(history)) as DashboardCommandRecord[];

    const decreasingTransition = cloneHistory();
    for (const record of decreasingTransition) record.acceptedAt = '2026-07-14T11:59:00.000Z';
    decreasingTransition[0]!.updatedAt = '2026-07-14T12:00:00.000Z';
    decreasingTransition[1]!.updatedAt = '2026-07-14T12:00:02.000Z';
    decreasingTransition[2]!.updatedAt = '2026-07-14T12:00:01.000Z';
    decreasingTransition[3]!.updatedAt = '2026-07-14T12:00:03.000Z';
    decreasingTransition[4]!.updatedAt = '2026-07-14T12:00:04.000Z';
    expect(() => validateDashboardCommandLedgerState(stateWith(decreasingTransition)))
      .toThrow(/must not precede the prior transition/);

    const decreasingAcknowledgement = cloneHistory();
    for (const record of decreasingAcknowledgement) {
      record.acceptedAt = '2026-07-14T11:59:00.000Z';
      record.updatedAt = record.revision >= 4
        ? '2026-07-14T12:00:01.000Z'
        : '2026-07-14T12:00:00.000Z';
      if (record.acknowledgement !== null) {
        record.acknowledgement.acknowledgedAt = '2026-07-14T11:59:30.000Z';
      }
    }
    expect(() => validateDashboardCommandLedgerState(stateWith(decreasingAcknowledgement)))
      .toThrow(/must not precede the delivered transition/);

    const diagnosticFixture = harness({ consumer: true, acknowledge: true });
    const diagnosticRequest = command('75555555-5555-4555-8555-555555555557');
    seedPendingPhase(diagnosticFixture, diagnosticRequest, 'queued');
    const failedConsumer: DashboardCommandConsumer = {
      ...diagnosticFixture.consumer,
      deliver: () => {
        throw new Error('diagnostic timestamp fixture');
      },
    };
    const diagnosticHistory = restart(diagnosticFixture, [failedConsumer])
      .history(diagnosticRequest.commandId);
    for (const record of diagnosticHistory) {
      record.acceptedAt = '2026-07-14T11:59:00.000Z';
      record.updatedAt = record.status === 'intervention_required'
        ? '2026-07-14T12:00:01.000Z'
        : '2026-07-14T12:00:00.000Z';
    }
    diagnosticHistory.at(-1)!.diagnostic!.occurredAt = '2026-07-14T11:59:30.000Z';
    expect(() => validateDashboardCommandLedgerState(stateWith(diagnosticHistory)))
      .toThrow(/must not precede the prior command transition/);
  });

  it('keeps owner reassignment task-and-unit scoped and runtime reassignment distinct', () => {
    const base = {
      schemaVersion: 1 as const,
      goalId: 'goal-dashboard',
      expectedRevision: 0,
    };
    expect(validateDashboardCommandRequest({
      ...base,
      commandId: '76666666-6666-4666-8666-666666666661',
      taskId: 'task-1',
      kind: 'reassign_owner',
      payload: { unitId: 'unit-1', ownerId: 'agent-2' },
    })).toMatchObject({
      taskId: 'task-1',
      kind: 'reassign_owner',
      payload: { unitId: 'unit-1', ownerId: 'agent-2' },
    });
    expect(() => validateDashboardCommandRequest({
      ...base,
      commandId: '76666666-6666-4666-8666-666666666662',
      taskId: null,
      kind: 'reassign_owner',
      payload: { unitId: 'unit-1', ownerId: 'agent-2' },
    })).toThrow(/task-scoped/);
    expect(() => validateDashboardCommandRequest({
      ...base,
      commandId: '76666666-6666-4666-8666-666666666663',
      taskId: 'task-1',
      kind: 'reassign_owner',
      payload: { runtimeId: 'runtime-2' },
    })).toThrow();
    expect(validateDashboardCommandRequest({
      ...base,
      commandId: '76666666-6666-4666-8666-666666666664',
      taskId: 'task-1',
      kind: 'reassign_runtime',
      payload: { runtimeId: 'runtime-2' },
    })).toMatchObject({
      kind: 'reassign_runtime',
      payload: { runtimeId: 'runtime-2' },
    });
  });
});

describe('DashboardCommandLedger fail-closed initialization', () => {
  it('rejects missing and corrupt initialized state', () => {
    const missingPaths = paths();
    const missing = new DashboardCommandLedger(missingPaths);
    fs.unlinkSync(missing.filePath);
    expect(() => new DashboardCommandLedger(missingPaths)).toThrow(/missing after initialization/);

    const corruptPaths = paths();
    const corrupt = new DashboardCommandLedger(corruptPaths);
    fs.writeFileSync(corrupt.filePath, '{not-json', 'utf8');
    expect(() => new DashboardCommandLedger(corruptPaths)).toThrow(/invalid JSON/);
  });
});
