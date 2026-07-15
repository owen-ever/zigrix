import fs from 'node:fs';
import path from 'node:path';

import { TASK_COMMANDS, type AuditPrincipal, type TaskAuditEvent } from './task-model.js';

export type OperationalEvent = Record<string, unknown> & {
  operationalVersion: 1;
  recordType: 'operational';
  event: string;
  ts: string;
  payload: Record<string, unknown>;
};

export type EventDiagnostic =
  | { kind: 'malformed_json'; line: number; offset: number; byteLength: number; message: string }
  | { kind: 'invalid_event'; line: number; offset: number; byteLength: number; message: string }
  | { kind: 'torn_tail'; line: number; offset: number; byteLength: number };

export type EventLogRead = {
  events: Array<Record<string, unknown>>;
  auditEvents: TaskAuditEvent[];
  operationalEvents: OperationalEvent[];
  diagnostics: EventDiagnostic[];
};

export function nowIso(): string {
  return new Date().toISOString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function validPrincipal(value: unknown): value is AuditPrincipal {
  if (!isRecord(value) || !isNonEmptyString(value.kind)) return false;
  if (value.kind === 'bootstrap' || value.kind === 'system') return Object.keys(value).length === 1;
  if (value.kind === 'operator') return Number.isSafeInteger(value.uid) && Number.isSafeInteger(value.pid);
  if (value.kind === 'orchestrator') {
    return isNonEmptyString(value.agentId) && isNonEmptyString(value.sessionKey) && isNonEmptyString(value.sessionId) &&
      Number.isSafeInteger(value.bindingEpoch) && Number(value.bindingEpoch) >= 1;
  }
  if (value.kind === 'worker') {
    return isNonEmptyString(value.agentId) && isNonEmptyString(value.sessionKey) && isNonEmptyString(value.sessionId) &&
      isNonEmptyString(value.runId) && isNonEmptyString(value.unitId) && Number.isSafeInteger(value.assignmentEpoch) &&
      Number(value.assignmentEpoch) >= 1;
  }
  return false;
}

export function validateAuditEvent(value: unknown): TaskAuditEvent {
  if (!isRecord(value) || value.schemaVersion !== 1 || !/^[a-f0-9]{64}$/.test(String(value.eventId ?? '')) ||
      !isNonEmptyString(value.commandId) || !/^[a-f0-9]{64}$/.test(String(value.payloadDigest ?? '')) || !isNonEmptyString(value.taskId) ||
      !Number.isSafeInteger(value.revision) || Number(value.revision) < 0 ||
      !isNonEmptyString(value.command) || !(TASK_COMMANDS as readonly string[]).includes(value.command) ||
      !isNonEmptyString(value.at) || !Number.isFinite(Date.parse(value.at)) || !validPrincipal(value.principal) || !isRecord(value.payload)) {
    throw new Error('invalid typed task audit event');
  }
  return value as unknown as TaskAuditEvent;
}

function normalizeOperationalEvent(raw: Record<string, unknown>): OperationalEvent {
  if (raw.schemaVersion !== undefined) throw new Error('operational events must not use the audit schemaVersion field');
  const normalized = { ...raw };
  if ('timestamp' in normalized && !('ts' in normalized)) normalized.ts = normalized.timestamp;
  delete normalized.timestamp;
  if (normalized.payload !== undefined && !isRecord(normalized.payload)) throw new Error('operational payload must be an object');
  const payload = isRecord(normalized.payload) ? { ...normalized.payload } : {};
  normalized.payload = payload;
  if (normalized.agentId !== undefined && payload.agentId === undefined) payload.agentId = normalized.agentId;
  if (normalized.reason !== undefined && payload.reason === undefined) payload.reason = normalized.reason;
  normalized.recordType ??= 'operational';
  normalized.operationalVersion ??= 1;
  if (normalized.recordType !== 'operational' || normalized.operationalVersion !== 1 || !isNonEmptyString(normalized.event) ||
      !isNonEmptyString(normalized.ts) || !Number.isFinite(Date.parse(normalized.ts)) || !isRecord(normalized.payload)) {
    throw new Error('invalid typed operational event');
  }
  if (normalized.taskId !== undefined && !isNonEmptyString(normalized.taskId)) throw new Error('invalid operational taskId');
  return normalized as unknown as OperationalEvent;
}

export function validateEventRecord(value: unknown): TaskAuditEvent | OperationalEvent {
  if (!isRecord(value)) throw new Error('event row is not an object');
  return value.schemaVersion === 1 ? validateAuditEvent(value) : normalizeOperationalEvent(value);
}

export function appendEvent(eventsFile: string, event: Record<string, unknown>): Record<string, unknown> {
  const payload = normalizeOperationalEvent({
    ...event,
    operationalVersion: 1,
    recordType: 'operational',
    ts: event.ts ?? nowIso(),
  });
  fs.mkdirSync(path.dirname(eventsFile), { recursive: true });
  const fd = fs.openSync(eventsFile, 'a', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(payload)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return payload;
}

export function readEventLog(eventsFile: string): EventLogRead {
  if (!fs.existsSync(eventsFile)) return { events: [], auditEvents: [], operationalEvents: [], diagnostics: [] };
  const bytes = fs.readFileSync(eventsFile);
  const events: Array<Record<string, unknown>> = [];
  const auditEvents: TaskAuditEvent[] = [];
  const operationalEvents: OperationalEvent[] = [];
  const diagnostics: EventDiagnostic[] = [];
  let offset = 0;
  let lineNumber = 1;
  while (offset < bytes.length) {
    const newline = bytes.indexOf(0x0a, offset);
    if (newline < 0) {
      diagnostics.push({ kind: 'torn_tail', line: lineNumber, offset, byteLength: bytes.length - offset });
      break;
    }
    const byteLength = newline - offset;
    const line = bytes.subarray(offset, newline).toString('utf8');
    const rowOffset = offset;
    offset = newline + 1;
    if (line.length === 0) {
      lineNumber += 1;
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      diagnostics.push({ kind: 'malformed_json', line: lineNumber, offset: rowOffset, byteLength,
        message: error instanceof Error ? error.message : String(error) });
      lineNumber += 1;
      continue;
    }
    try {
      const validated = validateEventRecord(parsed);
      events.push(validated as unknown as Record<string, unknown>);
      if (isRecord(parsed) && parsed.schemaVersion === 1) auditEvents.push(validated as unknown as TaskAuditEvent);
      else operationalEvents.push(validated as unknown as OperationalEvent);
    } catch (error) {
      diagnostics.push({ kind: 'invalid_event', line: lineNumber, offset: rowOffset, byteLength,
        message: error instanceof Error ? error.message : String(error) });
    }
    lineNumber += 1;
  }
  return { events, auditEvents, operationalEvents, diagnostics };
}

/** Compatibility reader. Corruption is never silently discarded; use readEventLog for diagnostics. */
export function loadEvents(eventsFile: string): Array<Record<string, unknown>> {
  const result = readEventLog(eventsFile);
  if (result.diagnostics.length > 0) {
    const first = result.diagnostics[0];
    throw new Error(`event log ${first.kind} at line ${first.line}, byte ${first.offset}`);
  }
  return result.events;
}
