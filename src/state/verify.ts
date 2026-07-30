import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { readEventLog } from './events.js';
import type { ZigrixPaths } from './paths.js';
import type { CommandReceipt, OperationalRequest, PendingCommit, SubmissionRecord, TaskAuditEvent, TaskMetadataV2, TaskUnit } from './task-model.js';
import { isTaskStatus } from './task-model.js';
import type { TaskIndex } from './task-audit.js';
import { digestValue, readTaskMetadata } from './task-store.js';

const MUTATING_COMMANDS = new Set([
  'BIND_ORCHESTRATOR', 'START', 'BLOCK', 'RESUME', 'FINALIZE', 'REPORT', 'REPAIR_LEGACY',
  'PREPARE_WORKER', 'REGISTER_WORKER', 'SUBMIT_UNIT_RESULT', 'RESUBMIT_UNIT_RESULT',
  'APPROVE_UNIT_RESULT', 'REJECT_UNIT_RESULT', 'EXPIRE_ASSIGNMENT', 'REASSIGN_WORKER',
]);
const REQUEST_COMMANDS = new Set(['BLOCK_REQUEST', 'STALE_DETECTED', 'ACK_BLOCK_REQUEST', 'REJECT_BLOCK_REQUEST']);
const OPERATIONAL_REQUEST_COMMANDS = new Set(['BLOCK_REQUEST', 'STALE_DETECTED']);
const COMMIT_PHASES = new Set(['SNAPSHOT_WRITTEN', 'EVIDENCE_DURABLE', 'AUDIT_DURABLE', 'INDEX_DURABLE']);
const CREATE_PAYLOAD_KEYS = [
  'commandId', 'taskId', 'title', 'description', 'scale', 'requiredAgents', 'reviewPolicy', 'projectDir', 'requestedBy', 'runtimeGeneration',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
}

function digest(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function expectedEventId(commandId: string): string {
  return crypto.createHash('sha256').update(`zigrix-task-event-v1\0${commandId}`).digest('hex');
}

function expectedCreatePayload(payload: Record<string, unknown>): Record<string, unknown> {
  const expected: Record<string, unknown> = {};
  for (const key of CREATE_PAYLOAD_KEYS) {
    if (Object.prototype.hasOwnProperty.call(payload, key)) expected[key] = payload[key];
  }
  return expected;
}

function expectedPayloadDigest(event: TaskAuditEvent): string {
  if (event.command === 'CREATE_TASK') return digestValue(expectedCreatePayload(event.payload));
  if (OPERATIONAL_REQUEST_COMMANDS.has(event.command)) {
    return digestValue({
      operation: event.command,
      taskId: event.taskId,
      payload: event.payload,
      principal: event.principal,
    });
  }
  return digestValue({ command: event.payload, principal: event.principal });
}

function verifyAuditIdentity(event: TaskAuditEvent, issues: string[]): void {
  if (event.eventId !== expectedEventId(event.commandId)) {
    issues.push(`audit ${event.commandId} eventId does not match its command identity`);
  }
  if (event.payloadDigest !== expectedPayloadDigest(event)) {
    issues.push(`audit ${event.commandId} payload digest does not match its payload and principal`);
  }
  if (event.command === 'CREATE_TASK') {
    if (event.payload.commandId !== event.commandId || event.payload.taskId !== event.taskId) {
      issues.push(`audit ${event.commandId} CREATE payload identity mismatches`);
    }
  } else if (!OPERATIONAL_REQUEST_COMMANDS.has(event.command) &&
      (event.payload.commandId !== event.commandId || event.payload.operation !== event.command)) {
    issues.push(`audit ${event.commandId} payload command identity mismatches`);
  }
  if (MUTATING_COMMANDS.has(event.command) && event.payload.expectedRevision !== event.revision - 1) {
    issues.push(`audit ${event.commandId} expected revision does not precede its committed revision`);
  }
}

function verifyReviewPolicy(
  value: unknown,
  requiredAgents: readonly string[],
  issues: string[],
  label: string,
): boolean {
  if (!isRecord(value) || Object.keys(value).length !== 2 || !('qa' in value) || !('security' in value)) {
    issues.push(`${label} must contain exactly qa and security policy`);
    return false;
  }
  const qa = value.qa;
  const security = value.security;
  let valid = true;
  if (!isRecord(qa) || Object.keys(qa).length !== 2 || !('required' in qa) || !('agentId' in qa) ||
      typeof qa.required !== 'boolean' ||
      (qa.agentId !== null && (typeof qa.agentId !== 'string' || !qa.agentId))) {
    issues.push(`${label}.qa is invalid`);
    valid = false;
  } else {
    if (qa.required && qa.agentId === null) {
      issues.push(`${label}.qa requires an agentId`);
      valid = false;
    }
    if (typeof qa.agentId === 'string' && !requiredAgents.includes(qa.agentId)) {
      issues.push(`${label}.qa agentId is not a required agent`);
      valid = false;
    }
  }
  if (!isRecord(security) || Object.keys(security).length !== 2 ||
      !('required' in security) || !('agentIds' in security) ||
      typeof security.required !== 'boolean' || !Array.isArray(security.agentIds) ||
      security.agentIds.some((agentId) => typeof agentId !== 'string' || !agentId)) {
    issues.push(`${label}.security is invalid`);
    valid = false;
  } else {
    const agentIds = security.agentIds as string[];
    if (new Set(agentIds).size !== agentIds.length ||
        JSON.stringify(agentIds) !== JSON.stringify([...agentIds].sort())) {
      issues.push(`${label}.security agentIds must be sorted and unique`);
      valid = false;
    }
    if (security.required && agentIds.length === 0) {
      issues.push(`${label}.security requires at least one agentId`);
      valid = false;
    }
    if (agentIds.some((agentId) => !requiredAgents.includes(agentId))) {
      issues.push(`${label}.security agentIds must be required agents`);
      valid = false;
    }
  }
  return valid;
}

function sameReviewPolicy(left: unknown, right: unknown): boolean {
  if (!isRecord(left) || !isRecord(right) || !isRecord(left.qa) || !isRecord(right.qa) ||
      !isRecord(left.security) || !isRecord(right.security)) return false;
  return left.qa.required === right.qa.required &&
    left.qa.agentId === right.qa.agentId &&
    left.security.required === right.security.required &&
    Array.isArray(left.security.agentIds) &&
    Array.isArray(right.security.agentIds) &&
    JSON.stringify(left.security.agentIds) === JSON.stringify(right.security.agentIds);
}

function verifyCreateAuditPayload(snapshot: TaskMetadataV2, event: TaskAuditEvent, issues: string[]): void {
  const payload = event.payload;
  const requiredAgents = Array.isArray(payload.requiredAgents) &&
    payload.requiredAgents.every((agent) => typeof agent === 'string' && agent)
    ? payload.requiredAgents as string[]
    : null;
  const projectDir = typeof payload.projectDir === 'string' && payload.projectDir ? payload.projectDir : undefined;
  const requestedBy = typeof payload.requestedBy === 'string' && payload.requestedBy ? payload.requestedBy : undefined;
  const payloadGeneration = payload.runtimeGeneration;
  if ((snapshot.runtimeGeneration === 'native-gateway' && payloadGeneration !== 'native-gateway') ||
      (payloadGeneration === undefined && snapshot.runtimeGeneration !== undefined) ||
      (payloadGeneration !== undefined && payloadGeneration !== snapshot.runtimeGeneration)) {
    issues.push(`audit ${event.commandId} CREATE runtimeGeneration does not match its task snapshot`);
  }
  if (Object.keys(payload).some((key) => !CREATE_PAYLOAD_KEYS.includes(key as typeof CREATE_PAYLOAD_KEYS[number])) ||
      typeof payload.title !== 'string' || typeof payload.description !== 'string' ||
      typeof payload.scale !== 'string' || requiredAgents === null ||
      payloadGeneration !== undefined && payloadGeneration !== 'native-gateway' ||
      payload.title !== snapshot.title || payload.description !== snapshot.description ||
      payload.scale !== snapshot.scale || JSON.stringify(requiredAgents) !== JSON.stringify(snapshot.requiredAgents) ||
      projectDir !== snapshot.projectDir || requestedBy !== snapshot.requestedBy ||
      event.at !== snapshot.createdAt) {
    issues.push(`audit ${event.commandId} CREATE payload does not exactly match its task snapshot`);
  }
  if (requiredAgents !== null) {
    verifyReviewPolicy(payload.reviewPolicy, requiredAgents, issues, `audit ${event.commandId} CREATE reviewPolicy`);
  }
  if (!sameReviewPolicy(payload.reviewPolicy, snapshot.reviewPolicy)) {
    issues.push(`audit ${event.commandId} CREATE reviewPolicy does not exactly match its task snapshot`);
  }
}

function verifyReceiptEventIdentity(receipt: CommandReceipt, event: TaskAuditEvent | undefined, issues: string[], label: string): void {
  if (!event || receipt.commandId !== event.commandId || receipt.payloadDigest !== event.payloadDigest ||
      receipt.taskId !== event.taskId || receipt.operation !== event.command ||
      receipt.revisionAfter !== event.revision || receipt.committedAt !== event.at ||
      receipt.revisionBefore !== (event.command === 'CREATE_TASK' ? 0 : event.revision - 1)) {
    issues.push(`${label} receipt does not exactly match its audit event`);
  }
}

function verifyReceipt(receipt: CommandReceipt, snapshot: TaskMetadataV2, issues: string[], label: string): void {
  if (receipt.schemaVersion !== 1 || receipt.taskId !== snapshot.taskId || !receipt.commandId ||
      !/^[a-f0-9]{64}$/.test(receipt.payloadDigest) ||
      !Number.isSafeInteger(receipt.revisionBefore) || !Number.isSafeInteger(receipt.revisionAfter) ||
      receipt.revisionBefore < 0 || receipt.revisionAfter < receipt.revisionBefore || !Number.isFinite(Date.parse(receipt.committedAt))) {
    issues.push(`${label} receipt envelope is invalid`);
  }
}

function verifyPending(snapshot: TaskMetadataV2, pending: PendingCommit, issues: string[]): void {
  verifyReceipt(pending.receipt, snapshot, issues, 'pending');
  if (!COMMIT_PHASES.has(pending.phase)) issues.push('pending commit phase is invalid');
  if (pending.commandId !== pending.receipt.commandId || pending.commandId !== pending.event.commandId ||
      pending.payloadDigest !== pending.receipt.payloadDigest || pending.payloadDigest !== pending.event.payloadDigest ||
      pending.operation !== pending.receipt.operation || pending.operation !== pending.event.command ||
      pending.revisionAfter !== pending.receipt.revisionAfter || pending.revisionAfter !== pending.event.revision ||
      pending.event.taskId !== snapshot.taskId) {
    issues.push('pending commit identities are inconsistent');
  }
  if (pending.operation === 'CREATE_TASK') {
    if (snapshot.revision !== 0 || pending.revisionAfter !== 0 || pending.receipt.revisionBefore !== 0 || pending.receipt.revisionAfter !== 0) {
      issues.push('pending CREATE must remain at revision 0');
    }
  } else if (pending.revisionAfter !== snapshot.revision || pending.receipt.revisionBefore !== snapshot.revision - 1 || pending.receipt.revisionAfter !== snapshot.revision) {
    issues.push('ordinary pending commit must span the current revision exactly once');
  }
  if (pending.evidence) {
    if (!pending.evidence.tempPath || !pending.evidence.finalPath || !pending.evidence.submissionId ||
        !/^[a-f0-9]{64}$/.test(pending.evidence.digest) || !Number.isSafeInteger(pending.evidence.byteLength) || pending.evidence.byteLength < 1) {
      issues.push('pending evidence descriptor is invalid');
    }
  }
  issues.push(`pending commit ${pending.commandId} requires recovery from ${pending.phase}`);
}

function verifyAssignmentBinding(unit: TaskUnit, issues: string[]): void {
  const epochs = new Set<number>();
  let previousEpoch = 0;
  const live = unit.assignments.filter((assignment) => assignment.state === 'PREPARED' || assignment.state === 'ACTIVE');
  for (const assignment of unit.assignments) {
    if (!Number.isSafeInteger(assignment.epoch) || assignment.epoch !== previousEpoch + 1 || epochs.has(assignment.epoch)) {
      issues.push(`unit ${unit.id} assignment epochs are not contiguous`);
    }
    previousEpoch = assignment.epoch;
    epochs.add(assignment.epoch);
    if (assignment.unitId !== unit.id || !assignment.agentId || !assignment.label || !assignment.projectDir || !assignment.promptDigest ||
        !Number.isFinite(Date.parse(assignment.preparedAt))) {
      issues.push(`unit ${unit.id} assignment ${assignment.epoch} has an invalid prepared binding`);
    }
    const completeRuntime = Boolean(assignment.sessionKey && assignment.sessionId && assignment.runId && assignment.registeredAt);
    const hasAnyRuntime = Boolean(assignment.sessionKey || assignment.sessionId || assignment.runId || assignment.registeredAt);
    if (hasAnyRuntime && !completeRuntime) issues.push(`unit ${unit.id} assignment ${assignment.epoch} has a partial runtime binding`);
    if (assignment.state === 'ACTIVE' && !completeRuntime) issues.push(`unit ${unit.id} active assignment ${assignment.epoch} has an incomplete runtime binding`);
    if (assignment.state === 'PREPARED' && completeRuntime) issues.push(`unit ${unit.id} prepared assignment ${assignment.epoch} already has a runtime binding`);
    if (assignment.state === 'EXPIRED' && (!assignment.expiredAt || !assignment.expiredReason)) issues.push(`unit ${unit.id} expired assignment ${assignment.epoch} lacks expiry facts`);
  }
  if (live.length > 1) issues.push(`unit ${unit.id} has multiple live assignments`);
  const current = unit.assignments.find((assignment) => assignment.epoch === unit.currentAssignmentEpoch);
  if (unit.currentAssignmentEpoch !== undefined && !current) issues.push(`unit ${unit.id} current assignment epoch is missing`);
  if (live.length === 1 && current !== live[0]) issues.push(`unit ${unit.id} live assignment is not current`);
  if (unit.state === 'OPEN' && current && current.state !== 'EXPIRED' && current.state !== 'SUPERSEDED') issues.push(`unit ${unit.id} OPEN state has a live current assignment`);
  if (unit.state === 'PREPARED' && current?.state !== 'PREPARED') issues.push(`unit ${unit.id} PREPARED state lacks a prepared assignment`);
  if (['IN_PROGRESS', 'SUBMITTED', 'BLOCKED_RESULT', 'DONE'].includes(unit.state) && current?.state !== 'ACTIVE') {
    issues.push(`unit ${unit.id} ${unit.state} state lacks an active assignment`);
  }
}

function verifyEvidence(paths: ZigrixPaths, snapshot: TaskMetadataV2, unit: TaskUnit, submission: SubmissionRecord, issues: string[]): void {
  const root = path.resolve(paths.evidenceDir);
  const artifactPath = path.resolve(root, submission.artifactPath);
  if (artifactPath !== root && !artifactPath.startsWith(`${root}${path.sep}`)) {
    issues.push(`unit ${unit.id} submission ${submission.id} escapes the evidence root`);
    return;
  }
  if (!fs.existsSync(artifactPath)) {
    issues.push(`unit ${unit.id} submission ${submission.id} evidence is missing`);
    return;
  }
  try {
    const bytes = fs.readFileSync(artifactPath);
    if (bytes.length !== submission.byteLength || digest(bytes) !== submission.digest) {
      issues.push(`unit ${unit.id} submission ${submission.id} evidence digest or length mismatches`);
      return;
    }
    const artifact = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
    if (artifact.schemaVersion !== 1 || artifact.taskId !== snapshot.taskId || artifact.unitId !== unit.id ||
        artifact.submissionId !== submission.id || artifact.assignmentEpoch !== submission.assignmentEpoch || !('payload' in artifact)) {
      issues.push(`unit ${unit.id} submission ${submission.id} evidence identity mismatches`);
    }
  } catch (error) {
    issues.push(`unit ${unit.id} submission ${submission.id} evidence is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function verifySubmissions(paths: ZigrixPaths, snapshot: TaskMetadataV2, unit: TaskUnit, issues: string[]): void {
  const ids = new Set<string>();
  let approvedCount = 0;
  unit.submissions.forEach((submission, index) => {
    if (!submission.id || ids.has(submission.id) || submission.ordinal !== index + 1) issues.push(`unit ${unit.id} submission identities or ordinals are invalid`);
    ids.add(submission.id);
    if (!unit.assignments.some((assignment) => assignment.epoch === submission.assignmentEpoch) ||
        !/^[a-f0-9]{64}$/.test(submission.digest) || !Number.isSafeInteger(submission.byteLength) || submission.byteLength < 1 ||
        !Number.isFinite(Date.parse(submission.submittedAt))) {
      issues.push(`unit ${unit.id} submission ${submission.id} envelope is invalid`);
    }
    if (submission.decision?.kind === 'APPROVED') approvedCount += 1;
    if (submission.decision && submission.decision.kind !== 'APPROVED' && submission.decision.kind !== 'REJECTED') {
      issues.push(`unit ${unit.id} submission ${submission.id} decision kind is invalid`);
    }
    if (submission.decision && !Number.isFinite(Date.parse(submission.decision.at))) issues.push(`unit ${unit.id} submission ${submission.id} decision timestamp is invalid`);
    verifyEvidence(paths, snapshot, unit, submission, issues);
  });
  const current = unit.submissions.find((submission) => submission.id === unit.currentSubmissionId);
  const accepted = unit.submissions.find((submission) => submission.id === unit.acceptedSubmissionId);
  if (unit.currentSubmissionId !== undefined && !current) issues.push(`unit ${unit.id} current submission is missing`);
  if (unit.acceptedSubmissionId !== undefined && (!accepted || accepted.decision?.kind !== 'APPROVED')) issues.push(`unit ${unit.id} accepted submission is not approved`);
  if (approvedCount > 1) issues.push(`unit ${unit.id} has multiple approved submissions`);
  if (unit.state === 'SUBMITTED' && (!current || current.decision)) issues.push(`unit ${unit.id} SUBMITTED state does not point to an undecided submission`);
  if (unit.state === 'BLOCKED_RESULT' && current?.decision?.kind !== 'REJECTED') issues.push(`unit ${unit.id} BLOCKED_RESULT state lacks a rejected current submission`);
  if (unit.state === 'DONE' && (!accepted || current !== accepted)) issues.push(`unit ${unit.id} DONE state lacks the current accepted submission`);
}

type HistoricalOrchestratorBinding = {
  revision: number;
  agentId: string;
  sessionKey: string;
  sessionId: string;
  bindingEpoch: number;
  boundAt: string;
};

function sameOrchestratorPrincipal(
  principal: TaskAuditEvent['principal'],
  binding: HistoricalOrchestratorBinding,
): boolean {
  return principal.kind === 'orchestrator' &&
    principal.agentId === binding.agentId &&
    principal.sessionKey === binding.sessionKey &&
    principal.sessionId === binding.sessionId &&
    principal.bindingEpoch === binding.bindingEpoch;
}

function verifyAuditPrincipals(snapshot: TaskMetadataV2, events: TaskAuditEvent[], issues: string[]): void {
  const orchestratorCommands = new Set(['START', 'BLOCK', 'RESUME', 'FINALIZE', 'REPORT', 'PREPARE_WORKER', 'REGISTER_WORKER',
    'APPROVE_UNIT_RESULT', 'REJECT_UNIT_RESULT', 'EXPIRE_ASSIGNMENT', 'REASSIGN_WORKER', 'ACK_BLOCK_REQUEST', 'REJECT_BLOCK_REQUEST']);
  const workerCommands = new Set(['SUBMIT_UNIT_RESULT', 'RESUBMIT_UNIT_RESULT']);
  const bindEvents = events.filter((candidate) => candidate.command === 'BIND_ORCHESTRATOR')
    .sort((left, right) => left.revision - right.revision);
  const bindings: HistoricalOrchestratorBinding[] = [];
  const firstBindPrincipal = bindEvents[0]?.principal;
  if (snapshot.migration && firstBindPrincipal?.kind === 'orchestrator') {
    bindings.push({
      revision: 0,
      agentId: firstBindPrincipal.agentId,
      sessionKey: firstBindPrincipal.sessionKey,
      sessionId: firstBindPrincipal.sessionId,
      bindingEpoch: firstBindPrincipal.bindingEpoch,
      boundAt: '',
    });
  } else if (snapshot.migration && bindEvents.length === 0 && snapshot.orchestrator) {
    bindings.push({ revision: 0, ...snapshot.orchestrator });
  }
  for (const event of bindEvents) {
    const previous = bindings.at(-1);
    if (previous ? !sameOrchestratorPrincipal(event.principal, previous) : event.principal.kind !== 'bootstrap') {
      issues.push(`audit ${event.commandId} BIND principal does not match the preceding orchestrator binding`);
    }
    const agentId = event.payload.agentId;
    const sessionKey = event.payload.sessionKey;
    const sessionId = event.payload.sessionId;
    const eligibleAgentIds = event.payload.eligibleAgentIds;
    if (typeof agentId !== 'string' || !agentId || typeof sessionKey !== 'string' || !sessionKey ||
        typeof sessionId !== 'string' || !sessionId || !Array.isArray(eligibleAgentIds) ||
        !eligibleAgentIds.includes(agentId)) {
      issues.push(`audit ${event.commandId} has an invalid BIND payload`);
      continue;
    }
    bindings.push({
      revision: event.revision,
      agentId,
      sessionKey,
      sessionId,
      bindingEpoch: (previous?.bindingEpoch ?? 0) + 1,
      boundAt: event.at,
    });
  }

  for (const event of events) {
    if (event.command === 'CREATE_TASK') {
      if (event.principal.kind !== 'bootstrap') {
        issues.push(`audit ${event.commandId} CREATE_TASK requires a bootstrap principal`);
      }
      continue;
    }
    if (event.command === 'BIND_ORCHESTRATOR') continue;
    if (orchestratorCommands.has(event.command)) {
      const binding = bindings.filter((candidate) => candidate.revision <= event.revision).at(-1);
      if (!binding || !sameOrchestratorPrincipal(event.principal, binding)) {
        issues.push(`audit ${event.commandId} orchestrator principal does not exactly match its historical BIND`);
      }
      continue;
    }
    if (workerCommands.has(event.command)) {
      const principal = event.principal;
      if (principal.kind !== 'worker') issues.push(`audit ${event.commandId} requires a worker principal`);
      else {
        const unit = snapshot.units.find((item) => item.id === principal.unitId);
        const assignment = unit?.assignments.find((item) => item.epoch === principal.assignmentEpoch);
        if (!assignment || assignment.agentId !== principal.agentId || assignment.sessionKey !== principal.sessionKey ||
            assignment.sessionId !== principal.sessionId || assignment.runId !== principal.runId) {
          issues.push(`audit ${event.commandId} worker principal does not match an assignment binding`);
        }
      }
      continue;
    }
    if (event.command === 'BLOCK_REQUEST' || event.command === 'REPAIR_LEGACY') {
      const providerRequest = event.command === 'BLOCK_REQUEST' &&
        (event.payload.reason === 'provider_auth' || event.payload.reason === 'provider_quota');
      if ((providerRequest && event.principal.kind !== 'system') ||
          (!providerRequest && event.principal.kind !== 'operator')) {
        issues.push(`audit ${event.commandId} ${event.command} requires ${providerRequest ? 'a system' : 'an operator'} principal`);
      }
      continue;
    }
    if (event.command === 'STALE_DETECTED') {
      if (event.principal.kind !== 'system') {
        issues.push(`audit ${event.commandId} STALE_DETECTED requires a system principal`);
      }
      continue;
    }
    if (event.command === 'RECOVER_COMMIT') {
      issues.push(`audit ${event.commandId} RECOVER_COMMIT is not a valid standalone audit command`);
      continue;
    }
    issues.push(`audit ${event.commandId} command ${String(event.command)} has no audit authority rule`);
  }

  const pendingUnauditedBind = snapshot.pendingCommit?.operation === 'BIND_ORCHESTRATOR' &&
    (snapshot.pendingCommit.phase === 'SNAPSHOT_WRITTEN' || snapshot.pendingCommit.phase === 'EVIDENCE_DURABLE');
  if (!pendingUnauditedBind) {
    const latest = bindings.at(-1);
    const stored = snapshot.orchestrator;
    if ((latest === undefined) !== (stored === undefined) ||
        (latest && stored && (latest.agentId !== stored.agentId || latest.sessionKey !== stored.sessionKey ||
          latest.sessionId !== stored.sessionId || latest.bindingEpoch !== stored.bindingEpoch || latest.boundAt !== stored.boundAt))) {
      issues.push('stored orchestrator binding does not exactly match historical BIND events');
    }
  }
}

function verifyRequestAudit(events: TaskAuditEvent[], issues: string[]): OperationalRequest[] {
  const requests = new Map<string, OperationalRequest>();
  for (const event of events) {
    if (event.command === 'BLOCK_REQUEST' || event.command === 'STALE_DETECTED') {
      const requestId = event.payload.requestId;
      const reason = event.payload.reason;
      if (typeof requestId !== 'string' || !requestId || typeof reason !== 'string' || !reason || requests.has(requestId)) {
        issues.push(`audit ${event.commandId} has an invalid or duplicate request`);
        continue;
      }
      if (event.command === 'STALE_DETECTED' && (!isRecord(event.payload.diagnostic) || Object.keys(event.payload.diagnostic).length === 0)) {
        issues.push(`audit ${event.commandId} STALE_DETECTED lacks diagnostic facts`);
      }
      requests.set(requestId, { requestId, kind: event.command, createdAt: event.at, reason,
        ...(isRecord(event.payload.diagnostic) ? { diagnostic: event.payload.diagnostic } : {}) });
      continue;
    }
    const requestId = event.payload.requestId;
    if (event.command === 'ACK_BLOCK_REQUEST' || event.command === 'REJECT_BLOCK_REQUEST') {
      if (typeof requestId !== 'string' || !requestId) {
        issues.push(`audit ${event.commandId} ${event.command} requires a nonempty requestId`);
        continue;
      }
    } else if (event.command === 'BLOCK') {
      if (requestId === undefined) continue;
      if (typeof requestId !== 'string' || !requestId) {
        issues.push(`audit ${event.commandId} BLOCK has an invalid optional requestId`);
        continue;
      }
    } else {
      continue;
    }
    const request = requests.get(requestId as string);
    if (!request) {
      issues.push(`audit ${event.commandId} resolves an unknown prior request ${String(requestId)}`);
    } else if (request.resolution) {
      issues.push(`request ${String(requestId)} has multiple resolutions`);
    } else {
      request.resolution = event.command === 'REJECT_BLOCK_REQUEST' ? 'REJECTED' : 'ACKNOWLEDGED';
      request.resolvedAt = event.at;
      request.resolutionCommandId = event.commandId;
    }
  }
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    const marker = event.payload.on_behalf_of_orchestrator;
    if (marker === undefined) continue;
    if (!['BLOCK', 'BIND_ORCHESTRATOR', 'RESUME'].includes(event.command)) {
      issues.push(`audit ${event.commandId} on_behalf_of_orchestrator is not valid for ${event.command}`);
      continue;
    }
    if (!isRecord(marker) || Object.keys(marker).length !== 3 || marker.actor !== 'supervisor' ||
        (marker.reason !== 'provider_auth' && marker.reason !== 'provider_quota') ||
        typeof marker.requestId !== 'string' || !marker.requestId) {
      issues.push(`audit ${event.commandId} has an invalid on_behalf_of_orchestrator`);
      continue;
    }
    const requestEvent = events.slice(0, index).find((candidate) =>
      candidate.command === 'BLOCK_REQUEST' && candidate.payload.requestId === marker.requestId);
    const request = requests.get(marker.requestId);
    if (!requestEvent || !request || request.reason !== marker.reason ||
        (request.reason !== 'provider_auth' && request.reason !== 'provider_quota')) {
      issues.push(`audit ${event.commandId} on_behalf_of_orchestrator does not match a provider BLOCK_REQUEST`);
      continue;
    }
    if (event.command === 'BLOCK') {
      if (event.payload.requestId !== marker.requestId) {
        issues.push(`audit ${event.commandId} BLOCK marker requestId does not match its resolved BLOCK_REQUEST`);
      }
    } else {
      const activeBlock = events.slice(0, index).reduce<TaskAuditEvent | undefined>((active, candidate) => {
        if (candidate.command === 'BLOCK') return candidate;
        return candidate.command === 'RESUME' ? undefined : active;
      }, undefined);
      if (!activeBlock || activeBlock.payload.reason !== marker.reason || activeBlock.payload.requestId !== marker.requestId) {
        issues.push(`audit ${event.commandId} on_behalf_of_orchestrator does not match the active provider block cause`);
      }
      const resolutionIndex = events.findIndex((candidate) => candidate.commandId === request.resolutionCommandId);
      if (request.resolution !== 'ACKNOWLEDGED' || resolutionIndex < 0 || resolutionIndex >= index) {
        issues.push(`audit ${event.commandId} on_behalf_of_orchestrator requires an acknowledged BLOCK_REQUEST`);
      }
    }
  }
  return [...requests.values()];
}

function verifyTask(paths: ZigrixPaths, snapshot: TaskMetadataV2, events: TaskAuditEvent[]): Record<string, unknown> {
  const issues: string[] = [];
  if (snapshot.schemaVersion !== 2 || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 || !snapshot.taskId ||
      !snapshot.title || typeof snapshot.description !== 'string' || !snapshot.scale || !Number.isFinite(Date.parse(snapshot.createdAt)) ||
      !Number.isFinite(Date.parse(snapshot.updatedAt)) || !Array.isArray(snapshot.requiredAgents) ||
      snapshot.requiredAgents.some((agent) => typeof agent !== 'string' || !agent) ||
      new Set(snapshot.requiredAgents).size !== snapshot.requiredAgents.length ||
      !Array.isArray(snapshot.units) || !Array.isArray(snapshot.requests)) {
    issues.push('metadata schema, revision, or required fields are invalid');
  }
  verifyReviewPolicy(
    snapshot.reviewPolicy,
    Array.isArray(snapshot.requiredAgents) ? snapshot.requiredAgents : [],
    issues,
    'snapshot reviewPolicy',
  );
  if (snapshot.orchestrator && (!snapshot.orchestrator.agentId || !snapshot.orchestrator.sessionKey || !snapshot.orchestrator.sessionId ||
      !Number.isSafeInteger(snapshot.orchestrator.bindingEpoch) || snapshot.orchestrator.bindingEpoch < 1 || !Number.isFinite(Date.parse(snapshot.orchestrator.boundAt)))) {
    issues.push('orchestrator binding is incomplete');
  }
  if (snapshot.pendingCommit) verifyPending(snapshot, snapshot.pendingCommit, issues);
  if (snapshot.lastReceipt) {
    verifyReceipt(snapshot.lastReceipt, snapshot, issues, 'last');
    if (snapshot.lastReceipt.revisionAfter !== snapshot.revision || snapshot.lastReceipt.taskId !== snapshot.taskId) issues.push('last receipt does not identify the current revision');
  } else if (!snapshot.migration) {
    issues.push('task has neither a last receipt nor a migration receipt');
  }
  if (snapshot.migration && (snapshot.migration.fromSchema !== 1 || snapshot.migration.normalizationVersion !== 1 ||
      !/^[a-f0-9]{64}$/.test(snapshot.migration.legacyBaseDigest))) {
    issues.push('migration receipt is invalid');
  }
  const unitIds = new Set<string>();
  for (const unit of snapshot.units) {
    if (!unit.id || unitIds.has(unit.id)) issues.push(`duplicate or empty unit id ${unit.id}`);
    unitIds.add(unit.id);
    verifyAssignmentBinding(unit, issues);
    verifySubmissions(paths, snapshot, unit, issues);
  }

  const commandIds = new Set<string>();
  const eventIds = new Set<string>();
  for (const event of events) {
    if (commandIds.has(event.commandId) || eventIds.has(event.eventId)) issues.push(`duplicate audit identity ${event.commandId}`);
    commandIds.add(event.commandId);
    eventIds.add(event.eventId);
    verifyAuditIdentity(event, issues);
  }
  const principalEvents = snapshot.pendingCommit &&
    !events.some((event) => event.commandId === snapshot.pendingCommit!.commandId)
    ? [...events, snapshot.pendingCommit.event]
    : events;
  if (!snapshot.migration) {
    for (const event of principalEvents.filter((candidate) => candidate.command === 'CREATE_TASK')) {
      verifyCreateAuditPayload(snapshot, event, issues);
    }
  }
  verifyAuditPrincipals(snapshot, principalEvents, issues);
  if (snapshot.pendingCommit) {
    verifyAuditIdentity(snapshot.pendingCommit.event, issues);
    verifyReceiptEventIdentity(snapshot.pendingCommit.receipt, snapshot.pendingCommit.event, issues, 'pending');
  }
  if (snapshot.lastReceipt) {
    const receiptEvent = snapshot.pendingCommit?.commandId === snapshot.lastReceipt.commandId
      ? snapshot.pendingCommit.event
      : events.find((event) => event.commandId === snapshot.lastReceipt!.commandId);
    verifyReceiptEventIdentity(snapshot.lastReceipt, receiptEvent, issues, 'last');
  }
  const mutationEvents = events.filter((event) => MUTATING_COMMANDS.has(event.command));
  const pending = snapshot.pendingCommit;
  const expectedCreateEvents = pending?.operation === 'CREATE_TASK' &&
    pending.phase !== 'AUDIT_DURABLE' && pending.phase !== 'INDEX_DURABLE' ? 0 : 1;
  const byRevision = new Map<number, TaskAuditEvent[]>();
  for (const event of mutationEvents) byRevision.set(event.revision, [...(byRevision.get(event.revision) ?? []), event]);
  if (!snapshot.migration) {
    const creates = events.filter((event) => event.command === 'CREATE_TASK' && event.revision === 0);
    if (creates.length !== expectedCreateEvents) issues.push('task must have exactly one committed CREATE audit event');
  }
  for (let revision = 1; revision <= snapshot.revision; revision += 1) {
    const atRevision = byRevision.get(revision) ?? [];
    const isPendingRevision = pending?.revisionAfter === revision && pending.operation !== 'CREATE_TASK';
    const auditExpected = !isPendingRevision || pending?.phase === 'AUDIT_DURABLE' || pending?.phase === 'INDEX_DURABLE';
    if (atRevision.length !== (auditExpected ? 1 : 0)) {
      issues.push(`audit continuity mismatch at revision ${revision}`);
    }
  }
  for (const event of events) {
    if ((MUTATING_COMMANDS.has(event.command) && event.revision > snapshot.revision) ||
        (REQUEST_COMMANDS.has(event.command) && event.revision > snapshot.revision)) issues.push(`audit ${event.commandId} references a future revision`);
  }
  const requests = verifyRequestAudit(principalEvents, issues);
  if (snapshot.requests.length > 0) issues.push('snapshot requests must remain empty; audit is the operational request source of truth');
  return { taskId: snapshot.taskId, status: snapshot.status, revision: snapshot.revision, ok: issues.length === 0, issues, requestCount: requests.length };
}

export function validateTaskIndex(raw: unknown, snapshots?: TaskMetadataV2[]): { ok: boolean; issues: string[]; index?: TaskIndex } {
  if (!isRecord(raw) || raw.schemaVersion !== 2 || typeof raw.generatedAt !== 'string' || !Number.isFinite(Date.parse(raw.generatedAt)) || !Array.isArray(raw.tasks) ||
      Object.keys(raw).some((key) => !['schemaVersion', 'generatedAt', 'tasks'].includes(key))) {
    return { ok: false, issues: ['index has an invalid schema-2 envelope'] };
  }

  const issues: string[] = [];
  const indexed = new Map<string, TaskIndex['tasks'][number]>();
  for (const value of raw.tasks) {
    if (!isRecord(value) || typeof value.taskId !== 'string' || !value.taskId ||
        value.schemaVersion !== 2 || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 0 ||
        typeof value.title !== 'string' || !value.title || !isTaskStatus(value.status) ||
        typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt)) ||
        Object.keys(value).some((key) => !['taskId', 'schemaVersion', 'revision', 'title', 'status', 'updatedAt'].includes(key)) ||
        indexed.has(value.taskId)) {
      issues.push('index has an invalid or duplicate task entry');
      continue;
    }
    indexed.set(value.taskId, value as TaskIndex['tasks'][number]);
  }

  if (snapshots) {
    if (indexed.size !== snapshots.length) issues.push(`index task count mismatch: expected ${snapshots.length}, got ${indexed.size}`);
    for (const snapshot of snapshots) {
      const entry = indexed.get(snapshot.taskId);
      if (!entry) {
        issues.push(`index is missing ${snapshot.taskId}`);
        continue;
      }
      if (entry.revision !== snapshot.revision || entry.title !== snapshot.title ||
          entry.status !== snapshot.status || entry.updatedAt !== snapshot.updatedAt) issues.push(`index entry for ${snapshot.taskId} differs from metadata source of truth`);
    }
    for (const taskId of indexed.keys()) if (!snapshots.some((snapshot) => snapshot.taskId === taskId)) issues.push(`index contains unknown task ${taskId}`);
  }

  return issues.length === 0
    ? { ok: true, issues, index: raw as TaskIndex }
    : { ok: false, issues };
}

function verifyIndex(paths: ZigrixPaths, snapshots: TaskMetadataV2[]): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = readJson(paths.indexFile);
  } catch (error) {
    return { ok: false, issues: [`index.json is missing or unreadable: ${error instanceof Error ? error.message : String(error)}`] };
  }
  const validation = validateTaskIndex(raw, snapshots);
  return { ok: validation.ok, issues: validation.issues };
}

export function verifyState(paths: ZigrixPaths): Record<string, unknown> {
  const globalIssues: string[] = [];
  const snapshots: TaskMetadataV2[] = [];
  if (fs.existsSync(paths.tasksDir)) {
    for (const name of fs.readdirSync(paths.tasksDir).filter((candidate) => candidate.endsWith('.meta.json')).sort()) {
      const taskId = name.slice(0, -'.meta.json'.length);
      try {
        const snapshot = readTaskMetadata(paths, taskId);
        if (!snapshot) globalIssues.push(`${name} is not schemaVersion 2`);
        else snapshots.push(snapshot);
      } catch (error) {
        globalIssues.push(`${name} is invalid: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (const name of fs.readdirSync(paths.tasksDir).filter((candidate) => candidate.endsWith('.json') && !candidate.endsWith('.meta.json'))) {
      const taskId = name.slice(0, -'.json'.length);
      if (!snapshots.some((snapshot) => snapshot.taskId === taskId)) globalIssues.push(`${name} is legacy-only and requires command migration`);
    }
  }
  const eventRead = readEventLog(paths.eventsFile);
  for (const diagnostic of eventRead.diagnostics) globalIssues.push(`event log ${diagnostic.kind} at line ${diagnostic.line}, byte ${diagnostic.offset}`);
  const eventsByTask = new Map<string, TaskAuditEvent[]>();
  for (const event of eventRead.auditEvents) eventsByTask.set(event.taskId, [...(eventsByTask.get(event.taskId) ?? []), event]);
  for (const taskId of eventsByTask.keys()) if (!snapshots.some((snapshot) => snapshot.taskId === taskId)) globalIssues.push(`audit references missing task ${taskId}`);
  const checks = snapshots.map((snapshot) => verifyTask(paths, snapshot, eventsByTask.get(snapshot.taskId) ?? []));
  const index = verifyIndex(paths, snapshots);
  const failedChecks = checks.filter((check) => check.ok === false).length;
  return {
    ok: globalIssues.length === 0 && failedChecks === 0 && index.ok === true,
    taskCount: snapshots.length,
    failedCount: globalIssues.length + failedChecks + (index.ok === true ? 0 : 1),
    issues: globalIssues,
    checks,
    index,
  };
}
