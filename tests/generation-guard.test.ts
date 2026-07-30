import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { readAudit } from '../src/state/task-audit.js';
import { bindInitialOrchestrator, createTask, executeTaskCommand, listOperationalRequests, recordStaleDetection, requestTaskBlock, resolveBlockRequest, resolveOrchestratorPrincipal } from '../src/state/task-commands.js';
import { resolveRuntimeGeneration, type CommitResult, type OrchestratorPrincipal, type TaskMetadataV2 } from '../src/state/task-model.js';
import { resolvePaths, type ZigrixPaths } from '../src/state/paths.js';
import { digestValue, readTaskMetadata, taskStorePaths } from '../src/state/task-store.js';
import { applyStalePolicy } from '../src/state/tasks.js';
import { verifyState } from '../src/state/verify.js';

function paths(): ZigrixPaths {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-generation-'));
  return resolvePaths(zigrixConfigSchema.parse({ ...structuredClone(defaultConfig), paths: {
    baseDir, tasksDir: path.join(baseDir, 'tasks'), evidenceDir: path.join(baseDir, 'evidence'), promptsDir: path.join(baseDir, 'prompts'),
    eventsFile: path.join(baseDir, 'tasks.jsonl'), indexFile: path.join(baseDir, 'index.json'), runsDir: path.join(baseDir, 'runs'), rulesDir: path.join(baseDir, 'rules'),
  } }));
}
function committed(result: CommitResult): TaskMetadataV2 { if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`); return result.snapshot; }
function create(base: ZigrixPaths, id: string): TaskMetadataV2 { return committed(createTask(base, { commandId: `create-${id}`, taskId: `TASK-20260730-${id}`, title: id, description: id, requiredAgents: ['orch'] })); }
function started(base: ZigrixPaths, snapshot: TaskMetadataV2, id: string): { snapshot: TaskMetadataV2; principal: OrchestratorPrincipal } {
  const bound = committed(bindInitialOrchestrator(base, snapshot.taskId, { operation: 'BIND_ORCHESTRATOR', commandId: `bind-${id}`, expectedRevision: snapshot.revision, agentId: 'orch', sessionKey: `key-${id}`, sessionId: `session-${id}`, eligibleAgentIds: ['orch'] }));
  const principal = resolveOrchestratorPrincipal(bound, { agentId: 'orch', sessionKey: `key-${id}`, sessionId: `session-${id}`, bindingEpoch: 1 });
  return { snapshot: committed(executeTaskCommand(base, bound.taskId, { operation: 'START', commandId: `start-${id}`, expectedRevision: bound.revision }, principal)), principal };
}
function makeLegacy(base: ZigrixPaths, snapshot: TaskMetadataV2): void {
  const file = taskStorePaths(base, snapshot.taskId).metadata;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  delete raw.runtimeGeneration;
  fs.writeFileSync(file, `${JSON.stringify(raw)}\n`);
}

describe('runtime generation mutation guard', () => {
  it('creates native snapshots and interprets missing v2 generation as legacy', () => {
    const base = paths(); const snapshot = create(base, 'GEN');
    expect(snapshot.runtimeGeneration).toBe('native-gateway');
    makeLegacy(base, snapshot);
    expect(resolveRuntimeGeneration(readTaskMetadata(base, snapshot.taskId)!)).toBe('legacy-openclaw');
  });
  it('detects forged native CREATE provenance on a legacy snapshot', () => {
    const base = paths(); const snapshot = create(base, 'FORGED'); makeLegacy(base, snapshot);
    const events = readAudit(base).events;
    const createEvent = events.find((event) => event.command === 'CREATE_TASK')!;
    createEvent.payload.runtimeGeneration = 'native-gateway';
    createEvent.payloadDigest = digestValue(createEvent.payload);
    fs.writeFileSync(base.eventsFile, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
    const state = verifyState(base) as { checks: { ok: boolean; issues: string[] }[] };
    expect(state.checks[0]!.ok).toBe(false);
    expect(state.checks[0]!.issues).toContain(`audit ${createEvent.commandId} CREATE runtimeGeneration does not match its task snapshot`);
  });

  it('rejects direct legacy stale writes without reserving or appending audit', () => {
    const base = paths(); const snapshot = create(base, 'STALE'); makeLegacy(base, snapshot);
    const result = recordStaleDetection(base, { commandId: 'legacy-stale', taskId: snapshot.taskId, reason: 'timeout', diagnostic: { observed: true } });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('legacy_generation_readonly');
    const request = requestTaskBlock(base, { commandId: 'legacy-request', taskId: snapshot.taskId, reason: 'operator_blocked' });
    expect(request.ok).toBe(false); if (!request.ok) expect(request.error.code).toBe('legacy_generation_readonly');
    const resolution = resolveBlockRequest(base, snapshot.taskId, { operation: 'REJECT_BLOCK_REQUEST', commandId: 'legacy-resolution', expectedRevision: snapshot.revision, requestId: 'missing' },
      { kind: 'orchestrator', agentId: 'orch', sessionKey: 'key', sessionId: 'session', bindingEpoch: 1 });
    expect(resolution.ok).toBe(false); if (!resolution.ok) expect(resolution.error.code).toBe('legacy_generation_readonly');
    // §4-A(6) matrix: REPAIR_LEGACY is intentionally retired for legacy-generation snapshots, not a hidden regression.
    const repair = executeTaskCommand(base, snapshot.taskId, {
      operation: 'REPAIR_LEGACY', commandId: 'legacy-repair', expectedRevision: snapshot.revision, patch: { title: 'repaired' },
    }, { kind: 'operator', uid: process.getuid?.() ?? -1, pid: process.pid });
    expect(repair.ok).toBe(false); if (!repair.ok) expect(repair.error.code).toBe('legacy_generation_readonly');
    expect(readAudit(base).events).toHaveLength(1);
    expect(fs.existsSync(path.join(base.baseDir, '.command-reservations', `${crypto.createHash('sha256').update('legacy-stale').digest('hex')}.json`))).toBe(false);
  });
  it('recovers a legacy crash-phase commit before rejecting a new mutation without reserving or auditing it', () => {
    const base = paths(); const snapshot = create(base, 'PENDING');
    const createEvent = readAudit(base).events[0]!;
    const metadataPath = taskStorePaths(base, snapshot.taskId).metadata;
    const raw = JSON.parse(fs.readFileSync(metadataPath, 'utf8')) as Record<string, unknown>;
    delete raw.runtimeGeneration;
    raw.pendingCommit = {
      operation: 'CREATE_TASK', commandId: createEvent.commandId, payloadDigest: createEvent.payloadDigest,
      revisionAfter: snapshot.revision, phase: 'SNAPSHOT_WRITTEN', event: createEvent, receipt: raw.lastReceipt,
    };
    fs.writeFileSync(metadataPath, `${JSON.stringify(raw)}\n`);
    fs.writeFileSync(base.eventsFile, '');
    fs.rmSync(base.indexFile);

    const result = bindInitialOrchestrator(base, snapshot.taskId, {
      operation: 'BIND_ORCHESTRATOR', commandId: 'legacy-pending-bind', expectedRevision: snapshot.revision,
      agentId: 'orch', sessionKey: 'key', sessionId: 'session', eligibleAgentIds: ['orch'],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('legacy_generation_readonly');

    const recovered = readTaskMetadata(base, snapshot.taskId)!;
    expect(recovered.pendingCommit).toBeUndefined();
    expect(readAudit(base).events.map((event) => event.commandId)).toEqual([createEvent.commandId]);
    expect(JSON.parse(fs.readFileSync(base.indexFile, 'utf8')).tasks).toMatchObject([{ taskId: snapshot.taskId }]);
    expect(fs.existsSync(path.join(base.baseDir, '.command-reservations', `${crypto.createHash('sha256').update('legacy-pending-bind').digest('hex')}.json`))).toBe(false);
  });

  it('pre-excludes legacy stale tasks while retaining native stale detection', () => {
    const base = paths(); const legacy = started(base, create(base, 'LEGACY'), 'LEGACY'); const native = started(base, create(base, 'NATIVE'), 'NATIVE');
    makeLegacy(base, legacy.snapshot);
    for (const id of [legacy.snapshot.taskId, native.snapshot.taskId]) {
      const file = taskStorePaths(base, id).metadata; const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      raw.updatedAt = '2000-01-01T00:00:00.000Z'; fs.writeFileSync(file, `${JSON.stringify(raw)}\n`);
    }
    const result = applyStalePolicy(base, 1) as { ok: boolean; changed: { result: CommitResult }[]; skipped: { taskId: string; reason: string }[] };
    expect(result.ok).toBe(true); expect(result.changed).toHaveLength(1); expect(result.changed[0]!.result.ok).toBe(true);
    expect(result.skipped).toEqual([{ taskId: legacy.snapshot.taskId, reason: 'legacy_generation_readonly' }]);
    expect(readAudit(base).events.filter((event) => event.command === 'STALE_DETECTED')).toHaveLength(1);
  });

  it('persists delegation markers through provider BLOCK, rebind, and RESUME', () => {
    const base = paths(); const active = started(base, create(base, 'MARKER'), 'MARKER');
    const request = committed(requestTaskBlock(base, { commandId: 'provider-request', taskId: active.snapshot.taskId, reason: 'provider_auth', provider: 'codex', detail: 'expired' }, { kind: 'system', capability: Symbol('system') }));
    const operatorProvider = requestTaskBlock(base, { commandId: 'provider-by-operator', taskId: active.snapshot.taskId, reason: 'provider_auth', provider: 'codex' });
    expect(operatorProvider.ok).toBe(false); if (!operatorProvider.ok) expect(operatorProvider.error.code).toBe('operator_not_authorized');
    const requestId = listOperationalRequests(base, active.snapshot.taskId)[0]!.requestId;
    const marker = { actor: 'supervisor' as const, reason: 'provider_auth' as const, requestId };
    const blocked = committed(resolveBlockRequest(base, active.snapshot.taskId, { operation: 'ACK_BLOCK_REQUEST', commandId: 'ack-provider', expectedRevision: request.revision, requestId, on_behalf_of_orchestrator: marker }, active.principal));
    expect(blocked.blockCause).toMatchObject({ code: 'provider_auth', provider: 'codex', requestId });
    const rebound = committed(executeTaskCommand(base, blocked.taskId, { operation: 'BIND_ORCHESTRATOR', commandId: 'rebind-provider', expectedRevision: blocked.revision, agentId: 'orch', sessionKey: 'new-key', sessionId: 'new-session', eligibleAgentIds: ['orch'], on_behalf_of_orchestrator: marker }, active.principal));
    const reboundPrincipal = resolveOrchestratorPrincipal(rebound, { agentId: 'orch', sessionKey: 'new-key', sessionId: 'new-session', bindingEpoch: 2 });
    const resumed = committed(executeTaskCommand(base, rebound.taskId, { operation: 'RESUME', commandId: 'resume-provider', expectedRevision: rebound.revision, on_behalf_of_orchestrator: marker }, reboundPrincipal));
    expect(resumed.blockCause).toBeUndefined();
    const events = readAudit(base).events.filter((event) => ['BLOCK', 'BIND_ORCHESTRATOR', 'RESUME'].includes(event.command));
    expect(events.slice(-3).every((event) => JSON.stringify(event.payload).includes('on_behalf_of_orchestrator'))).toBe(true);
    const retry = executeTaskCommand(base, rebound.taskId, { operation: 'RESUME', commandId: 'resume-provider', expectedRevision: rebound.revision, on_behalf_of_orchestrator: marker }, reboundPrincipal);
    expect(retry.ok).toBe(true); if (retry.ok) expect(retry.outcome).toBe('idempotent');
    const collision = executeTaskCommand(base, rebound.taskId, { operation: 'RESUME', commandId: 'resume-provider', expectedRevision: rebound.revision, on_behalf_of_orchestrator: { ...marker, requestId: 'other' } }, reboundPrincipal);
    expect(collision.ok).toBe(false); if (!collision.ok) expect(collision.error.code).toBe('command_id_collision');
    const mismatchedMarker = executeTaskCommand(base, resumed.taskId, {
      operation: 'BIND_ORCHESTRATOR', commandId: 'mismatched-marker', expectedRevision: resumed.revision, agentId: 'orch',
      sessionKey: 'another-key', sessionId: 'another-session', eligibleAgentIds: ['orch'],
      on_behalf_of_orchestrator: { ...marker, requestId: 'other' },
    }, reboundPrincipal);
    expect(mismatchedMarker.ok).toBe(false); if (!mismatchedMarker.ok) expect(mismatchedMarker.error.code).toBe('metadata_invalid');
    const rejectedMarker = resolveBlockRequest(base, resumed.taskId, {
      operation: 'REJECT_BLOCK_REQUEST', commandId: 'reject-marker', expectedRevision: resumed.revision, requestId,
      on_behalf_of_orchestrator: marker,
    }, reboundPrincipal);
    expect(rejectedMarker.ok).toBe(false); if (!rejectedMarker.ok) expect(rejectedMarker.error.code).toBe('metadata_invalid');
    const disallowedDelegation = executeTaskCommand(base, resumed.taskId, {
      operation: 'APPROVE_UNIT_RESULT', commandId: 'delegated-approve', expectedRevision: resumed.revision,
      unitId: 'unit', submissionId: 'submission', digest: 'a'.repeat(64), artifactPath: 'artifact',
      on_behalf_of_orchestrator: marker,
    } as never, reboundPrincipal);
    expect(disallowedDelegation.ok).toBe(false); if (!disallowedDelegation.ok) expect(disallowedDelegation.error.code).toBe('metadata_invalid');
    const cancelledRequest = committed(requestTaskBlock(base, {
      commandId: 'cancelled-request', taskId: resumed.taskId, reason: 'user_cancelled',
    }));
    const cancelledRequestId = listOperationalRequests(base, resumed.taskId).find((request) => request.reason === 'user_cancelled')!.requestId;
    const cancelled = committed(resolveBlockRequest(base, resumed.taskId, {
      operation: 'ACK_BLOCK_REQUEST', commandId: 'ack-cancelled', expectedRevision: cancelledRequest.revision, requestId: cancelledRequestId,
    }, reboundPrincipal));
    expect(cancelled.blockCause).toMatchObject({ code: 'user_cancelled', requestId: cancelledRequestId });

    const staleBind = executeTaskCommand(base, cancelled.taskId, {
      operation: 'BIND_ORCHESTRATOR', commandId: 'stale-provider-bind', expectedRevision: cancelled.revision,
      agentId: 'orch', sessionKey: 'stale-key', sessionId: 'stale-session', eligibleAgentIds: ['orch'],
      on_behalf_of_orchestrator: marker,
    }, reboundPrincipal);
    expect(staleBind.ok).toBe(false); if (!staleBind.ok) expect(staleBind.error.code).toBe('metadata_invalid');
    const staleResume = executeTaskCommand(base, cancelled.taskId, {
      operation: 'RESUME', commandId: 'stale-provider-resume', expectedRevision: cancelled.revision,
      on_behalf_of_orchestrator: marker,
    }, reboundPrincipal);
    expect(staleResume.ok).toBe(false); if (!staleResume.ok) expect(staleResume.error.code).toBe('metadata_invalid');
  });
});
