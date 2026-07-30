import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { ZigrixPaths } from './paths.js';
import { TaskContractError, type TaskAuditEvent, type TaskMetadataV2 } from './task-model.js';
import {
  acquireDirectoryLock,
  scanV2Metadata,
  TASK_METADATA_DEFAULT_MAXIMUM_BYTES,
  validateTaskAuditEvent,
  type LockHandle,
} from './task-store.js';

export type TaskIndexScanPolicy = { maximumBytes?: number | null; maximumCandidates?: number | null };
export type AuditDiagnostic = { kind: 'torn_tail_quarantined'; source: string; quarantine: string; byteLength: number };
export type AuditRead = { events: TaskAuditEvent[]; diagnostics: AuditDiagnostic[] };
export type TaskIndexEntry = {
  taskId: string; schemaVersion: 2; revision: number; title: string; status: TaskMetadataV2['status']; updatedAt: string;
};
export type TaskIndex = { schemaVersion: 2; generatedAt: string; tasks: TaskIndexEntry[] };

export function acquireAuditLock(paths: ZigrixPaths, operationId: string): LockHandle {
  return acquireDirectoryLock(path.join(paths.baseDir, '.locks', 'task-audit.lock'), operationId);
}

function validateEvent(raw: unknown): TaskAuditEvent {
  return validateTaskAuditEvent(raw, 'audit_corrupt');
}

function fsyncDirectory(directory: string): void { const fd = fs.openSync(directory, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }

export function readAudit(paths: ZigrixPaths, repairTornTail = false): AuditRead {
  if (!fs.existsSync(paths.eventsFile)) return { events: [], diagnostics: [] };
  const bytes = fs.readFileSync(paths.eventsFile);
  const events: TaskAuditEvent[] = []; const diagnostics: AuditDiagnostic[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const newline = bytes.indexOf(0x0a, offset);
    if (newline < 0) {
      const tail = bytes.subarray(offset);
      if (tail.length === 0) break;
      if (!repairTornTail) throw new TaskContractError('audit_corrupt', 'Audit has torn trailing bytes');
      const quarantine = `${paths.eventsFile}.torn-${Date.now()}-${crypto.randomUUID()}`;
      const qfd = fs.openSync(quarantine, 'wx', 0o600);
      try { fs.writeFileSync(qfd, tail); fs.fsyncSync(qfd); } finally { fs.closeSync(qfd); }
      fsyncDirectory(path.dirname(quarantine));
      fs.truncateSync(paths.eventsFile, offset); const source = fs.openSync(paths.eventsFile, 'r+'); try { fs.fsyncSync(source); } finally { fs.closeSync(source); }
      fsyncDirectory(path.dirname(paths.eventsFile));
      diagnostics.push({ kind: 'torn_tail_quarantined', source: paths.eventsFile, quarantine, byteLength: tail.length });
      break;
    }
    const line = bytes.subarray(offset, newline).toString('utf8'); offset = newline + 1;
    if (line.length === 0) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (parsed.schemaVersion === 1) events.push(validateEvent(parsed));
      else if (parsed.schemaVersion !== undefined) throw new TaskContractError('audit_corrupt', 'Unsupported audit schema');
    } catch {
      throw new TaskContractError('audit_corrupt', `Malformed interior audit row ending at byte ${newline}`);
    }
  }
  return { events, diagnostics };
}

export function findAuditCommand(paths: ZigrixPaths, commandId: string): TaskAuditEvent | undefined {
  return readAudit(paths).events.find((event) => event.commandId === commandId);
}

export function appendAuditEventDedup(paths: ZigrixPaths, event: TaskAuditEvent): { event: TaskAuditEvent; appended: boolean; diagnostics: AuditDiagnostic[] } {
  validateEvent(event);
  fs.mkdirSync(path.dirname(paths.eventsFile), { recursive: true });
  const current = readAudit(paths, true);
  const existing = current.events.find((row) => row.commandId === event.commandId || row.eventId === event.eventId);
  if (existing) {
    if (existing.commandId !== event.commandId || existing.eventId !== event.eventId || existing.payloadDigest !== event.payloadDigest ||
        existing.taskId !== event.taskId || existing.command !== event.command) {
      throw new TaskContractError('command_id_collision', `Audit identity collision for ${event.commandId}`);
    }
    return { event: existing, appended: false, diagnostics: current.diagnostics };
  }
  const fd = fs.openSync(paths.eventsFile, 'a', 0o600);
  try { fs.writeFileSync(fd, `${JSON.stringify(event)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fsyncDirectory(path.dirname(paths.eventsFile));
  return { event, appended: true, diagnostics: current.diagnostics };
}

export function buildFreshTaskIndex(paths: ZigrixPaths, scanPolicy: TaskIndexScanPolicy = {}): TaskIndex {
  const tasks = scanV2Metadata(paths, scanPolicy).map((snapshot): TaskIndexEntry => ({
    taskId: snapshot.taskId, schemaVersion: 2, revision: snapshot.revision, title: snapshot.title, status: snapshot.status,
    updatedAt: snapshot.updatedAt,
  }));
  return { schemaVersion: 2, generatedAt: new Date().toISOString(), tasks };
}

export function rebuildTaskIndex(paths: ZigrixPaths): TaskIndex {
  const index = buildFreshTaskIndex(paths, { maximumBytes: TASK_METADATA_DEFAULT_MAXIMUM_BYTES, maximumCandidates: null }); fs.mkdirSync(path.dirname(paths.indexFile), { recursive: true });
  const temp = `${paths.indexFile}.${process.pid}.${crypto.randomUUID()}.tmp`; const fd = fs.openSync(temp, 'wx', 0o600);
  try { fs.writeFileSync(fd, `${JSON.stringify(index, null, 2)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temp, paths.indexFile); fsyncDirectory(path.dirname(paths.indexFile)); return index;
}
