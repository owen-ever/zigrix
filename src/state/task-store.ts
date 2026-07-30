import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

import type { ZigrixPaths } from './paths.js';
import {
  ASSIGNMENT_STATES, isTaskStatus, isUnitId, TASK_COMMANDS, TaskContractError, UNIT_STATES,
  type AuditPrincipal, type CommandReceipt, type LegacyNormalization, type PendingCommit, type TaskAuditEvent,
  type TaskErrorCode, type TaskMetadataV2, type TaskReviewPolicy,
} from './task-model.js';

export type TaskStorePaths = { metadata: string; legacy: string; lock: string; createLock: string };
export type LockHandle = { path: string; release(): void };
export type AtomicReplaceResult = { renameAttempted: true; renamed: true };
export type CommandReservation = {
  schemaVersion: 1; commandId: string; taskId: string; operation: string; payloadDigest: string;
};
export const TASK_METADATA_DEFAULT_MAXIMUM_BYTES = 1_048_576;
export const TASK_METADATA_SCAN_DEFAULT_MAXIMUM_CANDIDATES = 100;
export class TaskMetadataReadLimitError extends Error {
  constructor(public readonly limit: 'file_bytes' | 'candidate_count', public readonly maximum: number) {
    super(`Task metadata ${limit === 'file_bytes' ? 'file' : 'scan'} exceeds bounded read limit`);
    this.name = 'TaskMetadataReadLimitError';
  }
}


// Canonical keys use ECMAScript UTF-16 code-unit order, independent of host locale and ICU data.
function compareCanonicalKeys(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => compareCanonicalKeys(a, b)).map(([key, item]) => [key, canonicalize(item)]));
  }
  return value;
}

export function canonicalJson(value: unknown): string { return JSON.stringify(canonicalize(value)); }
export function digestValue(value: unknown): string { return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex'); }
export function strictCanonicalJsonData(value: unknown, field: string, code: TaskErrorCode = 'metadata_invalid'): unknown {
  const ancestors = new WeakSet<object>();
  const normalize = (item: unknown, location: string): unknown => {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item;
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) throw new TaskContractError(code, `${field} contains a non-finite number at ${location}`);
      return Object.is(item, -0) ? 0 : item;
    }
    if (typeof item !== 'object') throw new TaskContractError(code, `${field} contains non-JSON data at ${location}`);
    if (ancestors.has(item)) throw new TaskContractError(code, `${field} contains a cycle at ${location}`);
    const prototype = Object.getPrototypeOf(item);
    if (Array.isArray(item)) {
      if (prototype !== Array.prototype) throw new TaskContractError(code, `${field} contains an unsupported prototype at ${location}`);
      const descriptors = Object.getOwnPropertyDescriptors(item);
      const arrayKeys = Reflect.ownKeys(descriptors);
      if (arrayKeys.some((key) => typeof key === 'symbol') ||
          arrayKeys.some((key) => typeof key === 'string' && key !== 'length' &&
            (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= item.length))) {
        throw new TaskContractError(code, `${field} contains a non-JSON array property at ${location}`);
      }
      ancestors.add(item);
      try {
        return Array.from({ length: item.length }, (_, index) => {
          const descriptor = descriptors[String(index)];
          if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
            throw new TaskContractError(code, `${field} contains a sparse or non-data array entry at ${location}[${index}]`);
          }
          return normalize(descriptor.value, `${location}[${index}]`);
        });
      } finally { ancestors.delete(item); }
    }
    if (prototype !== Object.prototype) {
      throw new TaskContractError(code, `${field} contains an unsupported prototype at ${location}`);
    }
    const descriptors = Object.getOwnPropertyDescriptors(item);
    if (Reflect.ownKeys(descriptors).some((key) => typeof key === 'symbol')) {
      throw new TaskContractError(code, `${field} contains a symbol key at ${location}`);
    }
    ancestors.add(item);
    try {
      const result: Record<string, unknown> = {};
      for (const key of Object.keys(descriptors).sort(compareCanonicalKeys)) {
        const descriptor = descriptors[key];
        if (!descriptor.enumerable || !('value' in descriptor)) {
          throw new TaskContractError(code, `${field} contains a non-data property at ${location}.${key}`);
        }
        Object.defineProperty(result, key, {
          value: normalize(descriptor.value, `${location}.${key}`),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return result;
    } finally {
      ancestors.delete(item);
    }
  };
  return normalize(value, '$');
}

export function canonicalTaskId(taskId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(taskId) || taskId === '.' || taskId === '..') {
    throw new TaskContractError('metadata_invalid', 'taskId must be one canonical path segment');
  }
  return taskId;
}

function assertContained(root: string, candidate: string, field: string): void {
  const relative = path.relative(root, candidate);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new TaskContractError('metadata_invalid', `${field} escapes its configured root`);
  }
}

export function taskStorePaths(paths: ZigrixPaths, taskId: string): TaskStorePaths {
  const canonical = canonicalTaskId(taskId);
  const root = path.resolve(paths.tasksDir);
  if (fs.existsSync(root) && fs.lstatSync(root).isSymbolicLink()) throw new TaskContractError('metadata_invalid', 'tasksDir must not be a symbolic link');
  const result = {
    metadata: path.join(root, `${canonical}.meta.json`),
    legacy: path.join(root, `${canonical}.json`),
    lock: path.join(root, '.locks', `${canonical}.lock`),
    createLock: path.join(root, '.locks', '.create.lock'),
  };
  assertContained(root, result.metadata, 'metadata path');
  assertContained(root, result.legacy, 'legacy path');
  assertContained(root, result.lock, 'task lock path');
  assertContained(root, result.createLock, 'create lock path');
  return result;
}

const INVALID_LOCK_STALE_MS = 5 * 60 * 1000;

type LockOwnerClass = 'valid' | 'missing' | 'torn' | 'unknown' | 'unsupported';

type LockObservation = {
  dev: number;
  ino: number;
  identity: string;
  state: string;
  ownerClass: LockOwnerClass;
  reclaimable: boolean;
};

function isCanonicalOwnerPrefix(text: string): boolean {
  let offset = 0;
  const literal = (expected: string): 'complete' | 'incomplete' | 'invalid' => {
    const available = text.slice(offset, offset + expected.length);
    if (!expected.startsWith(available)) return 'invalid';
    if (available.length < expected.length) {
      offset = text.length;
      return 'incomplete';
    }
    offset += expected.length;
    return 'complete';
  };
  const requireLiteral = (expected: string): boolean | null => {
    const result = literal(expected);
    return result === 'complete' ? true : result === 'incomplete' ? null : false;
  };
  const canonicalString = (): 'complete' | 'incomplete' | 'invalid' => {
    if (offset === text.length) return 'incomplete';
    if (text[offset] !== '"') return 'invalid';
    const start = offset++;
    while (offset < text.length) {
      const character = text[offset++];
      if (character === '"') {
        const token = text.slice(start, offset);
        try {
          const value = JSON.parse(token) as unknown;
          return typeof value === 'string' && value.length > 0 && JSON.stringify(value) === token ? 'complete' : 'invalid';
        } catch {
          return 'invalid';
        }
      }
      if (character.charCodeAt(0) < 0x20) return 'invalid';
      if (character !== '\\') continue;
      if (offset === text.length) return 'incomplete';
      const escape = text[offset++];
      if ('"\\bfnrt'.includes(escape)) continue;
      if (escape !== 'u') return 'invalid';
      const unicodeStart = offset;
      for (let index = 0; index < 4; index += 1) {
        if (offset === text.length) return 'incomplete';
        if (!/[0-9a-f]/.test(text[offset++])) return 'invalid';
      }
      const codePoint = Number.parseInt(text.slice(unicodeStart, offset), 16);
      const canonicalUnicodeEscape =
        (codePoint <= 0x1f && ![0x08, 0x09, 0x0a, 0x0c, 0x0d].includes(codePoint)) ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff);
      if (!canonicalUnicodeEscape) return 'invalid';
    }
    return 'incomplete';
  };
  const isoTimestamp = (): 'complete' | 'incomplete' | 'invalid' => {
    const shape = '"dddd-dd-ddTdd:dd:dd.dddZ"';
    const available = text.slice(offset, offset + shape.length);
    for (let index = 0; index < available.length; index += 1) {
      if (shape[index] === 'd' ? !/[0-9]/.test(available[index]) : available[index] !== shape[index]) return 'invalid';
    }
    if (available.length < shape.length) {
      offset = text.length;
      return 'incomplete';
    }
    try {
      const value = JSON.parse(available) as string;
      if (new Date(value).toISOString() !== value) return 'invalid';
    } catch {
      return 'invalid';
    }
    offset += shape.length;
    return 'complete';
  };
  const finish = (result: boolean | null): boolean | null => result === null ? true : result === false ? false : null;

  let result = finish(requireLiteral('{"schemaVersion":1,"host":'));
  if (result !== null) return result;
  result = finish(requireLiteral(JSON.stringify(os.hostname())));
  if (result !== null) return result;
  result = finish(requireLiteral(',"pid":'));
  if (result !== null) return result;

  if (offset === text.length) return true;
  if (!/[1-9]/.test(text[offset++])) return false;
  while (offset < text.length && /[0-9]/.test(text[offset])) offset += 1;
  if (offset === text.length) return true;

  result = finish(requireLiteral(',"operationId":'));
  if (result !== null) return result;
  const operation = canonicalString();
  if (operation !== 'complete') return operation === 'incomplete';
  result = finish(requireLiteral(',"acquiredAt":'));
  if (result !== null) return result;
  const acquiredAt = isoTimestamp();
  if (acquiredAt !== 'complete') return acquiredAt === 'incomplete';
  result = finish(requireLiteral(',"bootId":'));
  if (result === null) {
    const bootId = canonicalString();
    if (bootId !== 'complete') return bootId === 'incomplete';
    result = finish(requireLiteral(',"pidStartTime":'));
    if (result === null) {
      const pidStartTime = canonicalString();
      if (pidStartTime !== 'complete') return pidStartTime === 'incomplete';
    } else if (result === false) {
      result = finish(requireLiteral('}'));
      if (result !== null) return result;
      return false;
    }
  } else if (result === false) {
    result = finish(requireLiteral(',"pidStartTime":'));
    if (result === null) {
      const pidStartTime = canonicalString();
      if (pidStartTime !== 'complete') return pidStartTime === 'incomplete';
    } else if (result === false) {
      result = finish(requireLiteral('}'));
      if (result !== null) return result;
      return false;
    }
  }

  result = finish(requireLiteral('}'));
  if (result !== null) return result;
  return false;
}

function lockOwnerState(lockPath: string): { state: string; ownerClass: LockOwnerClass; owner?: Record<string, unknown>; modifiedAt: number } {
  const ownerPath = path.join(lockPath, 'owner.json');
  try {
    const stat = fs.lstatSync(ownerPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { state: `unsupported:${stat.dev}:${stat.ino}:${stat.mode}:${stat.mtimeMs}`, ownerClass: 'unsupported', modifiedAt: stat.mtimeMs };
    }
    const bytes = fs.readFileSync(ownerPath);
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    const state = `file:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${digest}`;
    try {
      const owner = JSON.parse(bytes.toString('utf8')) as unknown;
      if (!owner || typeof owner !== 'object' || Array.isArray(owner)) return { state, ownerClass: 'unknown', modifiedAt: stat.mtimeMs };
      const record = owner as Record<string, unknown>;
      return { state, ownerClass: validLockOwner(record) ? 'valid' : 'unknown', owner: record, modifiedAt: stat.mtimeMs };
    } catch {
      const text = bytes.toString('utf8');
      return { state, ownerClass: isCanonicalOwnerPrefix(text) ? 'torn' : 'unknown', modifiedAt: stat.mtimeMs };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing', ownerClass: 'missing', modifiedAt: 0 };
    throw error;
  }
}

function validLockOwner(raw: Record<string, unknown> | undefined): raw is Record<string, unknown> & { host: string; pid: number; operationId: string; bootId?: string; pidStartTime?: string } {
  return !!raw &&
    !Object.keys(raw).some((key) => !['schemaVersion', 'host', 'pid', 'operationId', 'acquiredAt', 'bootId', 'pidStartTime'].includes(key)) &&
    raw.schemaVersion === 1 && typeof raw.host === 'string' && Number.isSafeInteger(raw.pid) && Number(raw.pid) > 0 &&
    typeof raw.operationId === 'string' && raw.operationId.length > 0 && typeof raw.acquiredAt === 'string' &&
    Number.isFinite(Date.parse(raw.acquiredAt)) &&
    (raw.bootId === undefined || typeof raw.bootId === 'string' && raw.bootId.length > 0) &&
    (raw.pidStartTime === undefined || typeof raw.pidStartTime === 'string' && raw.pidStartTime.length > 0);
}

export function readProcessIdentity(pid: number): { bootId?: string; pidStartTime?: string } {
  const identity: { bootId?: string; pidStartTime?: string } = {};
  if (process.platform === 'linux') {
    try {
      const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      if (bootId) identity.bootId = bootId;
    } catch { /* Process identity extensions are optional. */ }
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closingParenthesis = stat.lastIndexOf(')');
      const fields = closingParenthesis === -1 ? [] : stat.slice(closingParenthesis + 2).trim().split(/\s+/);
      const startTicks = fields[19];
      if (startTicks && /^[0-9]+$/.test(startTicks)) identity.pidStartTime = `linux-ticks:${startTicks}`;
    } catch { /* Process identity extensions are optional. */ }
    return identity;
  }
  if (process.platform === 'darwin') {
    try {
      const pidStartTime = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim();
      if (pidStartTime) identity.pidStartTime = pidStartTime;
    } catch { /* Process identity extensions are optional. */ }
  }
  return identity;
}

function observeLock(lockPath: string): LockObservation | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const identity = `${stat.dev.toString(16)}-${stat.ino.toString(16)}`;
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    return { dev: stat.dev, ino: stat.ino, identity, state: `unsupported:${stat.mode}:${stat.mtimeMs}`, ownerClass: 'unsupported', reclaimable: false };
  }

  const owner = lockOwnerState(lockPath);
  let reclaimable = false;
  if (validLockOwner(owner.owner)) {
    if (owner.owner.host === os.hostname()) {
      try {
        process.kill(owner.owner.pid, 0);
        const identity = readProcessIdentity(owner.owner.pid);
        reclaimable =
          (owner.owner.bootId !== undefined && identity.bootId !== undefined && owner.owner.bootId !== identity.bootId) ||
          (owner.owner.pidStartTime !== undefined && identity.pidStartTime !== undefined && owner.owner.pidStartTime !== identity.pidStartTime);
      } catch (error) {
        reclaimable = (error as NodeJS.ErrnoException).code === 'ESRCH';
      }
    }
  } else if (owner.ownerClass === 'missing' || owner.ownerClass === 'torn') {
    const modifiedAt = Math.max(stat.mtimeMs, owner.modifiedAt);
    reclaimable = Date.now() - modifiedAt >= INVALID_LOCK_STALE_MS;
  }
  return { dev: stat.dev, ino: stat.ino, identity, state: owner.state, ownerClass: owner.ownerClass, reclaimable };
}

function sameLockObservation(left: LockObservation, right: LockObservation): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.state === right.state;
}

function initializeLockDirectory(lockPath: string, operationId: string): { path: string; observation: LockObservation } {
  const initializedPath = `${lockPath}.initializing-${process.pid}-${crypto.randomUUID()}`;
  fs.mkdirSync(initializedPath, { mode: 0o700 });
  try {
    const ownerFd = fs.openSync(path.join(initializedPath, 'owner.json'), 'wx', 0o600);
    try {
      const identity = readProcessIdentity(process.pid);
      fs.writeFileSync(ownerFd, `${JSON.stringify({
        schemaVersion: 1,
        host: os.hostname(),
        pid: process.pid,
        operationId,
        acquiredAt: new Date().toISOString(),
        ...identity,
      })}\n`);
      fs.fsyncSync(ownerFd);
    } finally {
      fs.closeSync(ownerFd);
    }
    fsyncDirectory(initializedPath);
    const observation = observeLock(initializedPath);
    if (!observation) throw new TaskContractError('pending_commit_conflict', 'Initialized lock disappeared');
    return { path: initializedPath, observation };
  } catch (error) {
    try { fs.rmSync(initializedPath, { recursive: true, force: true }); } catch { /* preserve the initialization failure */ }
    throw error;
  }
}

function quarantineGuard(lockPath: string, lockParent: string, observed: LockObservation): string {
  const guardPath = `${lockPath}.stale-${observed.identity}`;
  try {
    const stat = fs.lstatSync(guardPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new TaskContractError('pending_commit_conflict', `Invalid lock quarantine guard: ${guardPath}`);
    const marker = JSON.parse(fs.readFileSync(path.join(guardPath, 'identity.json'), 'utf8')) as Record<string, unknown>;
    if (Object.keys(marker).some((key) => !['schemaVersion', 'dev', 'ino', 'state'].includes(key)) ||
        marker.schemaVersion !== 1 || marker.dev !== observed.dev || marker.ino !== observed.ino || marker.state !== observed.state) {
      throw new TaskContractError('pending_commit_conflict', `Lock quarantine identity mismatch: ${guardPath}`);
    }
    return guardPath;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const privateGuard = `${guardPath}.initializing-${process.pid}-${crypto.randomUUID()}`;
  fs.mkdirSync(privateGuard, { mode: 0o700 });
  try {
    const markerFd = fs.openSync(path.join(privateGuard, 'identity.json'), 'wx', 0o600);
    try {
      fs.writeFileSync(markerFd, `${JSON.stringify({ schemaVersion: 1, dev: observed.dev, ino: observed.ino, state: observed.state })}\n`);
      fs.fsyncSync(markerFd);
    } finally {
      fs.closeSync(markerFd);
    }
    fsyncDirectory(privateGuard);
    fsyncDirectory(lockParent);
    try {
      fs.renameSync(privateGuard, guardPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error;
      fs.rmSync(privateGuard, { recursive: true, force: true });
    }
  } catch (error) {
    try { fs.rmSync(privateGuard, { recursive: true, force: true }); } catch { /* preserve guard initialization failure */ }
    throw error;
  }
  fsyncDirectory(lockParent);
  return quarantineGuard(lockPath, lockParent, observed);
}

function quarantineStaleLock(lockPath: string, lockParent: string, observed: LockObservation): 'moved' | 'retry' {
  const guardPath = quarantineGuard(lockPath, lockParent, observed);
  const current = observeLock(lockPath);
  if (!current) return 'retry';
  if (!observed.reclaimable || !current.reclaimable || !sameLockObservation(observed, current)) {
    throw new TaskContractError('pending_commit_conflict', `Lock is busy: ${lockPath}`);
  }

  try {
    fs.renameSync(lockPath, path.join(guardPath, 'lock'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'retry';
    if (code === 'EEXIST' || code === 'ENOTEMPTY') {
      const after = observeLock(lockPath);
      if (!after || !sameLockObservation(observed, after)) return 'retry';
    }
    throw new TaskContractError('pending_commit_conflict', `Lock is busy: ${lockPath}`);
  }

  const moved = observeLock(path.join(guardPath, 'lock'));
  if (!moved || !sameLockObservation(observed, moved)) {
    throw new TaskContractError('pending_commit_conflict', `Stale lock identity changed during quarantine: ${lockPath}`);
  }
  fsyncDirectory(guardPath);
  fsyncDirectory(lockParent);
  return 'moved';
}

function publishInitializedLock(lockPath: string, lockParent: string, initialized: { path: string; observation: LockObservation }): LockObservation {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const observed = observeLock(lockPath);
    if (observed) {
      if (!observed.reclaimable) throw new TaskContractError('pending_commit_conflict', `Lock is busy: ${lockPath}`);
      quarantineStaleLock(lockPath, lockParent, observed);
      continue;
    }

    try {
      fs.renameSync(initialized.path, lockPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ENOTEMPTY') continue;
      throw error;
    }
    const published = observeLock(lockPath);
    if (!published || !sameLockObservation(initialized.observation, published)) {
      throw new TaskContractError('pending_commit_conflict', `Published lock identity changed: ${lockPath}`);
    }
    return published;
  }
  throw new TaskContractError('pending_commit_conflict', `Lock is busy: ${lockPath}`);
}

function removeOwnedLock(lockPath: string, operationId: string, identity: LockObservation): void {
  const current = observeLock(lockPath);
  if (!current || !sameLockObservation(identity, current)) return;
  const ownerPath = path.join(lockPath, 'owner.json');
  const owner = lockOwnerState(lockPath).owner;
  if (!validLockOwner(owner) || owner.operationId !== operationId) return;

  fs.unlinkSync(ownerPath);
  const emptied = observeLock(lockPath);
  if (!emptied || emptied.dev !== identity.dev || emptied.ino !== identity.ino) return;
  try {
    fs.rmdirSync(lockPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error;
  }
}

export function acquireDirectoryLock(lockPath: string, operationId: string): LockHandle {
  if (typeof operationId !== 'string' || operationId.length === 0) throw new TaskContractError('metadata_invalid', 'Lock operationId is required');
  const lockParent = path.dirname(lockPath);
  fs.mkdirSync(lockParent, { recursive: true });
  if (fs.lstatSync(lockParent).isSymbolicLink()) throw new TaskContractError('pending_commit_conflict', `Lock parent is a symbolic link: ${lockParent}`);

  const initialized = initializeLockDirectory(lockPath, operationId);
  let published: LockObservation | undefined;
  try {
    fsyncDirectory(lockParent);
    published = publishInitializedLock(lockPath, lockParent, initialized);
    fsyncDirectory(lockParent);
  } catch (error) {
    try { removeOwnedLock(lockPath, operationId, published ?? initialized.observation); } catch { /* preserve the publication failure */ }
    try { fs.rmSync(initialized.path, { recursive: true, force: true }); } catch { /* preserve the publication failure */ }
    throw error;
  }
  if (!published) throw new TaskContractError('pending_commit_conflict', `Lock publication failed: ${lockPath}`);
  const ownedIdentity = published;

  let released = false;
  return {
    path: lockPath,
    release() {
      if (released) return;
      released = true;
      removeOwnedLock(lockPath, operationId, ownedIdentity);
    },
  };
}

export function acquireCreateLock(paths: ZigrixPaths, operationId: string): LockHandle {
  return acquireDirectoryLock(path.join(path.resolve(paths.tasksDir), '.locks', '.create.lock'), operationId);
}
export function acquireTaskLock(paths: ZigrixPaths, taskId: string, operationId: string): LockHandle {
  return acquireDirectoryLock(taskStorePaths(paths, taskId).lock, operationId);
}

function record(value: unknown, field: string, code: TaskErrorCode = 'metadata_invalid'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TaskContractError(code, `Invalid ${field}`);
  return value as Record<string, unknown>;
}
function closed(value: Record<string, unknown>, allowed: readonly string[], field: string, code: TaskErrorCode = 'metadata_invalid'): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new TaskContractError(code, `Unknown ${field} field`);
}
function stringValue(value: unknown, field: string, code: TaskErrorCode = 'metadata_invalid'): string {
  if (typeof value !== 'string' || value.length === 0) throw new TaskContractError(code, `Invalid ${field}`);
  return value;
}
function integer(value: unknown, field: string, minimum = 0, code: TaskErrorCode = 'metadata_invalid'): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum) throw new TaskContractError(code, `Invalid ${field}`);
  return Number(value);
}
function timestamp(value: unknown, field: string, code: TaskErrorCode = 'metadata_invalid'): string {
  const result = stringValue(value, field, code);
  if (!Number.isFinite(Date.parse(result))) throw new TaskContractError(code, `Invalid ${field}`);
  return result;
}
function stringArray(value: unknown, field: string, code: TaskErrorCode = 'metadata_invalid'): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0) ||
      new Set(value).size !== value.length) {
    throw new TaskContractError(code, `Invalid ${field}`);
  }
  return value as string[];
}
function digest(value: unknown, field: string, code: TaskErrorCode = 'metadata_invalid'): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new TaskContractError(code, `Invalid ${field}`);
  return value;
}
export function normalizeTaskReviewPolicy(
  raw: unknown,
  requiredAgents: readonly string[],
  field = 'reviewPolicy',
  code: TaskErrorCode = 'metadata_invalid',
): TaskReviewPolicy {
  const value = record(strictCanonicalJsonData(raw, field, code), field, code);
  closed(value, ['qa', 'security'], field, code);

  const qa = record(value.qa, `${field}.qa`, code);
  closed(qa, ['required', 'agentId'], `${field}.qa`, code);
  const qaAgentId = qa.agentId;
  if (typeof qa.required !== 'boolean' || (qaAgentId !== null && (typeof qaAgentId !== 'string' || qaAgentId.length === 0))) {
    throw new TaskContractError(code, `Invalid ${field}.qa`);
  }
  if (qa.required && qaAgentId === null) {
    throw new TaskContractError(code, `${field}.qa requires an agentId`);
  }

  const security = record(value.security, `${field}.security`, code);
  closed(security, ['required', 'agentIds'], `${field}.security`, code);
  if (typeof security.required !== 'boolean' || !Array.isArray(security.agentIds) ||
      security.agentIds.some((agentId) => typeof agentId !== 'string' || agentId.length === 0)) {
    throw new TaskContractError(code, `Invalid ${field}.security`);
  }
  const agentIds = [...new Set(security.agentIds as string[])].sort(compareCanonicalKeys);
  if (security.required && agentIds.length === 0) {
    throw new TaskContractError(code, `${field}.security requires at least one agentId`);
  }

  const boundAgents = [qaAgentId, ...agentIds].filter((agentId): agentId is string => agentId !== null);
  if (boundAgents.some((agentId) => !requiredAgents.includes(agentId))) {
    throw new TaskContractError(code, `${field} agents must be present in requiredAgents`);
  }
  return strictCanonicalJsonData({
    qa: { required: qa.required, agentId: qaAgentId as string | null },
    security: { required: security.required, agentIds },
  }, field, code) as TaskReviewPolicy;
}
function commandReservationPath(paths: ZigrixPaths, commandId: string): string {
  stringValue(commandId, 'command reservation commandId');
  const base = path.resolve(paths.baseDir);
  const directory = path.join(base, '.command-reservations');
  const file = path.join(directory, `${crypto.createHash('sha256').update(commandId).digest('hex')}.json`);
  assertContained(base, directory, 'command reservation directory');
  assertContained(base, file, 'command reservation path');
  if (fs.existsSync(base) && fs.lstatSync(base).isSymbolicLink()) {
    throw new TaskContractError('in_doubt_conflict', 'Command reservation base directory is a symbolic link');
  }
  if (fs.existsSync(directory) && fs.lstatSync(directory).isSymbolicLink()) {
    throw new TaskContractError('in_doubt_conflict', 'Command reservation directory is a symbolic link');
  }
  return file;
}

function validateCommandReservation(raw: unknown): CommandReservation {
  const value = record(raw, 'command reservation', 'in_doubt_conflict');
  closed(value, ['schemaVersion', 'commandId', 'taskId', 'operation', 'payloadDigest'], 'command reservation', 'in_doubt_conflict');
  if (value.schemaVersion !== 1) throw new TaskContractError('in_doubt_conflict', 'Invalid command reservation schema');
  stringValue(value.commandId, 'command reservation commandId', 'in_doubt_conflict');
  canonicalTaskId(stringValue(value.taskId, 'command reservation taskId', 'in_doubt_conflict'));
  if (typeof value.operation !== 'string' || !(TASK_COMMANDS as readonly string[]).includes(value.operation)) {
    throw new TaskContractError('in_doubt_conflict', 'Invalid command reservation operation');
  }
  digest(value.payloadDigest, 'command reservation payloadDigest', 'in_doubt_conflict');
  return value as unknown as CommandReservation;
}

export function readCommandReservation(paths: ZigrixPaths, commandId: string): CommandReservation | null {
  const file = commandReservationPath(paths, commandId);
  if (!fs.existsSync(file)) return null;
  try {
    assertRegularSnapshotFile(file);
    const reservation = validateCommandReservation(JSON.parse(fs.readFileSync(file, 'utf8')));
    if (reservation.commandId !== commandId) throw new TaskContractError('in_doubt_conflict', 'Command reservation filename identity mismatch');
    return reservation;
  } catch (error) {
    if (error instanceof TaskContractError && error.code === 'in_doubt_conflict') throw error;
    throw new TaskContractError('in_doubt_conflict', `Invalid command reservation: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function reserveCommandIdentity(paths: ZigrixPaths, requested: CommandReservation): CommandReservation {
  const reservation = validateCommandReservation(requested);
  const target = commandReservationPath(paths, reservation.commandId);
  const existing = readCommandReservation(paths, reservation.commandId);
  if (existing) {
    if (canonicalJson(existing) !== canonicalJson(reservation)) {
      throw new TaskContractError('command_id_collision', `Command id ${reservation.commandId} has a different reserved identity`);
    }
    return existing;
  }

  const directory = path.dirname(target);
  fs.mkdirSync(directory, { recursive: true });
  if (fs.lstatSync(directory).isSymbolicLink()) throw new TaskContractError('in_doubt_conflict', 'Command reservation directory is a symbolic link');
  fsyncDirectory(path.dirname(directory));
  const temp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, `${JSON.stringify(reservation)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try {
      fs.linkSync(temp, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const raced = readCommandReservation(paths, reservation.commandId);
      if (!raced || canonicalJson(raced) !== canonicalJson(reservation)) {
        throw new TaskContractError('command_id_collision', `Command id ${reservation.commandId} has a different reserved identity`);
      }
      return raced;
    }
    fsyncDirectory(directory);
    return reservation;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}
function segmentValue(value: unknown, field: string): string {
  const result = stringValue(value, field);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(result) || result === '.' || result === '..') {
    throw new TaskContractError('metadata_invalid', `Invalid ${field} path segment`);
  }
  return result;
}
function relativeEvidencePath(paths: ZigrixPaths, value: unknown, field: string): string {
  const candidate = stringValue(value, field);
  if (path.isAbsolute(candidate) || path.normalize(candidate) !== candidate) throw new TaskContractError('metadata_invalid', `Invalid ${field}`);
  const root = path.resolve(paths.evidenceDir);
  assertContained(root, path.resolve(root, candidate), field);
  return candidate;
}
function absoluteEvidencePath(paths: ZigrixPaths, value: unknown, field: string): string {
  const candidate = stringValue(value, field);
  if (!path.isAbsolute(candidate) || path.resolve(candidate) !== candidate) throw new TaskContractError('metadata_invalid', `Invalid ${field}`);
  assertContained(path.resolve(paths.evidenceDir), candidate, field);
  return candidate;
}

function validateAuditPrincipal(raw: unknown, code: TaskErrorCode): AuditPrincipal {
  const value = record(raw, 'audit principal', code);
  const kind = stringValue(value.kind, 'audit principal kind', code);
  if (kind === 'bootstrap' || kind === 'system') {
    closed(value, ['kind'], 'audit principal', code);
    return value as unknown as AuditPrincipal;
  }
  if (kind === 'operator') {
    closed(value, ['kind', 'uid', 'pid'], 'audit principal', code);
    integer(value.uid, 'audit principal uid', -1, code); integer(value.pid, 'audit principal pid', -1, code);
    return value as unknown as AuditPrincipal;
  }
  if (kind === 'orchestrator') {
    closed(value, ['kind', 'agentId', 'sessionKey', 'sessionId', 'bindingEpoch'], 'audit principal', code);
    stringValue(value.agentId, 'audit principal agentId', code); stringValue(value.sessionKey, 'audit principal sessionKey', code);
    stringValue(value.sessionId, 'audit principal sessionId', code); integer(value.bindingEpoch, 'audit principal bindingEpoch', 1, code);
    return value as unknown as AuditPrincipal;
  }
  if (kind === 'worker') {
    closed(value, ['kind', 'agentId', 'sessionKey', 'sessionId', 'runId', 'unitId', 'assignmentEpoch'], 'audit principal', code);
    for (const field of ['agentId', 'sessionKey', 'sessionId', 'runId', 'unitId'] as const) stringValue(value[field], `audit principal ${field}`, code);
    integer(value.assignmentEpoch, 'audit principal assignmentEpoch', 1, code);
    return value as unknown as AuditPrincipal;
  }
  throw new TaskContractError(code, 'Invalid audit principal kind');
}

export function validateTaskAuditEvent(raw: unknown, code: TaskErrorCode = 'metadata_invalid'): TaskAuditEvent {
  const normalized = strictCanonicalJsonData(raw, 'audit event', code);
  const value = record(normalized, 'audit event', code);
  closed(value, ['schemaVersion', 'eventId', 'commandId', 'payloadDigest', 'taskId', 'revision', 'command', 'at', 'principal', 'payload'], 'audit event', code);
  if (value.schemaVersion !== 1) throw new TaskContractError(code, 'Invalid audit schemaVersion');
  digest(value.eventId, 'audit eventId', code); stringValue(value.commandId, 'audit commandId', code);
  const expectedEventId = crypto.createHash('sha256').update(`zigrix-task-event-v1\0${value.commandId}`).digest('hex');
  if (value.eventId !== expectedEventId) throw new TaskContractError(code, 'Audit eventId does not match commandId');
  digest(value.payloadDigest, 'audit payloadDigest', code); canonicalTaskId(stringValue(value.taskId, 'audit taskId', code));
  integer(value.revision, 'audit revision', 0, code);
  if (typeof value.command !== 'string' || !(TASK_COMMANDS as readonly string[]).includes(value.command)) throw new TaskContractError(code, 'Invalid audit command');
  timestamp(value.at, 'audit timestamp', code); const principal = validateAuditPrincipal(value.principal, code);
  const payload = record(strictCanonicalJsonData(value.payload, 'audit payload', code), 'audit payload', code);
  if (value.command === 'CREATE_TASK') {
    closed(payload, ['commandId', 'taskId', 'title', 'description', 'scale', 'requiredAgents', 'reviewPolicy', 'projectDir', 'requestedBy', 'runtimeGeneration'], 'CREATE_TASK payload', code);
    for (const field of ['commandId', 'taskId', 'title', 'description', 'scale'] as const) stringValue(payload[field], `CREATE_TASK ${field}`, code);
    const requiredAgents = stringArray(payload.requiredAgents, 'CREATE_TASK requiredAgents', code);
    const reviewPolicy = normalizeTaskReviewPolicy(payload.reviewPolicy, requiredAgents, 'CREATE_TASK reviewPolicy', code);
    if (canonicalJson(payload.reviewPolicy) !== canonicalJson(reviewPolicy)) {
      throw new TaskContractError(code, 'CREATE_TASK reviewPolicy is not canonical');
    }
    if (payload.projectDir !== undefined) stringValue(payload.projectDir, 'CREATE_TASK projectDir', code);
    if (payload.requestedBy !== undefined) stringValue(payload.requestedBy, 'CREATE_TASK requestedBy', code);
    if (payload.runtimeGeneration !== undefined && payload.runtimeGeneration !== 'native-gateway') {
      throw new TaskContractError(code, 'Invalid CREATE_TASK runtimeGeneration');
    }
  }
  if (value.command === 'BLOCK_REQUEST') {
    closed(payload, ['requestId', 'reason', 'provider', 'detail'], 'BLOCK_REQUEST payload', code);
    stringValue(payload.requestId, 'BLOCK_REQUEST requestId', code);
    if (!['user_cancelled', 'operator_blocked', 'provider_auth', 'provider_quota'].includes(String(payload.reason))) {
      throw new TaskContractError(code, 'Invalid BLOCK_REQUEST reason');
    }
    if ((payload.reason === 'provider_auth' || payload.reason === 'provider_quota') &&
        (payload.provider !== 'codex' && payload.provider !== 'claude')) {
      throw new TaskContractError(code, 'Provider BLOCK_REQUEST requires provider');
    }
    if ((payload.reason === 'user_cancelled' || payload.reason === 'operator_blocked') && payload.provider !== undefined) {
      throw new TaskContractError(code, 'Non-provider BLOCK_REQUEST cannot contain provider');
    }
    if (payload.detail !== undefined) stringValue(payload.detail, 'BLOCK_REQUEST detail', code);
  }
  if (value.command === 'STALE_DETECTED') {
    closed(payload, ['requestId', 'reason', 'diagnostic'], 'STALE_DETECTED payload', code);
    stringValue(payload.requestId, 'STALE_DETECTED requestId', code);
    stringValue(payload.reason, 'STALE_DETECTED reason', code);
    const diagnostic = record(payload.diagnostic, 'STALE_DETECTED diagnostic', code);
    if (Object.keys(diagnostic).length === 0) throw new TaskContractError(code, 'Invalid STALE_DETECTED diagnostic');
    strictCanonicalJsonData(diagnostic, 'STALE_DETECTED diagnostic', code);
  }
  if (value.command !== 'BLOCK_REQUEST' && value.command !== 'STALE_DETECTED' && payload.taskId !== value.taskId) {
    throw new TaskContractError(code, 'Audit payload taskId does not match its envelope');
  }
  const expectedPayloadDigest = value.command === 'CREATE_TASK'
    ? digestValue(payload)
    : value.command === 'BLOCK_REQUEST' || value.command === 'STALE_DETECTED'
      ? digestValue({ operation: value.command, taskId: value.taskId, payload, principal })
      : digestValue({ command: payload, principal });
  if (value.payloadDigest !== expectedPayloadDigest) throw new TaskContractError(code, 'Audit payloadDigest does not match its payload identity');
  return { ...value, principal, payload } as unknown as TaskAuditEvent;
}

function validateReceipt(raw: unknown, taskId: string, field: string): CommandReceipt {
  const value = record(raw, field);
  closed(value, ['schemaVersion', 'commandId', 'payloadDigest', 'taskId', 'operation', 'revisionBefore', 'revisionAfter', 'committedAt'], field);
  if (value.schemaVersion !== 1 || value.taskId !== taskId) throw new TaskContractError('metadata_invalid', `Invalid ${field} identity`);
  stringValue(value.commandId, `${field}.commandId`); digest(value.payloadDigest, `${field}.payloadDigest`);
  if (typeof value.operation !== 'string' || !(TASK_COMMANDS as readonly string[]).includes(value.operation)) throw new TaskContractError('metadata_invalid', `Invalid ${field}.operation`);
  const before = integer(value.revisionBefore, `${field}.revisionBefore`); const after = integer(value.revisionAfter, `${field}.revisionAfter`);
  if ((value.operation === 'CREATE_TASK' && (before !== 0 || after !== 0)) ||
      (value.operation !== 'CREATE_TASK' && after !== before + 1)) {
    throw new TaskContractError('metadata_invalid', `Invalid ${field} revision range`);
  }
  timestamp(value.committedAt, `${field}.committedAt`);
  return value as unknown as CommandReceipt;
}

function parseV2(paths: ZigrixPaths, raw: unknown, expectedTaskId: string): TaskMetadataV2 {
  const value = record(strictCanonicalJsonData(raw, 'metadata'), 'metadata');
  closed(value, [
    'schemaVersion', 'revision', 'taskId', 'title', 'description', 'scale', 'status', 'createdAt', 'updatedAt',
    'requiredAgents', 'reviewPolicy', 'projectDir', 'requestedBy', 'orchestrator', 'units', 'requests', 'pendingCommit', 'lastReceipt', 'migration',
    'blockCause', 'runtimeGeneration',
  ], 'metadata');
  if (value.schemaVersion !== 2) throw new TaskContractError('metadata_invalid', 'Unsupported metadata schema');
  const revision = integer(value.revision, 'revision');
  const taskId = canonicalTaskId(stringValue(value.taskId, 'taskId'));
  if (taskId !== expectedTaskId) throw new TaskContractError('metadata_invalid', 'Snapshot taskId does not match its requested identity');
  stringValue(value.title, 'title'); stringValue(value.description, 'description'); stringValue(value.scale, 'scale');
  if (!isTaskStatus(value.status)) throw new TaskContractError('metadata_invalid', 'Invalid task status');
  timestamp(value.createdAt, 'createdAt'); timestamp(value.updatedAt, 'updatedAt');
  const requiredAgents = stringArray(value.requiredAgents, 'requiredAgents');
  const reviewPolicy = normalizeTaskReviewPolicy(value.reviewPolicy, requiredAgents);
  if (canonicalJson(value.reviewPolicy) !== canonicalJson(reviewPolicy)) {
    throw new TaskContractError('metadata_invalid', 'reviewPolicy must use sorted, deduplicated canonical agent IDs');
  }
  if (value.projectDir !== undefined) stringValue(value.projectDir, 'projectDir');
  if (value.requestedBy !== undefined) stringValue(value.requestedBy, 'requestedBy');
  if (value.runtimeGeneration !== undefined && value.runtimeGeneration !== 'legacy-openclaw' && value.runtimeGeneration !== 'native-gateway') {
    throw new TaskContractError('metadata_invalid', 'Invalid runtimeGeneration');
  }
  if (value.blockCause !== undefined) {
    const blockCause = record(value.blockCause, 'blockCause');
    closed(blockCause, ['code', 'provider', 'detail', 'observedAt', 'requestId'], 'blockCause');
    if (!['user_cancelled', 'operator_blocked', 'provider_auth', 'provider_quota'].includes(String(blockCause.code))) {
      throw new TaskContractError('metadata_invalid', 'Invalid blockCause.code');
    }
    if ((blockCause.code === 'provider_auth' || blockCause.code === 'provider_quota') &&
        (blockCause.provider !== 'codex' && blockCause.provider !== 'claude')) {
      throw new TaskContractError('metadata_invalid', 'Provider blockCause requires provider');
    }
    if (blockCause.code !== 'provider_auth' && blockCause.code !== 'provider_quota' && blockCause.provider !== undefined) {
      throw new TaskContractError('metadata_invalid', 'Non-provider blockCause cannot contain provider');
    }
    if (blockCause.detail !== undefined) stringValue(blockCause.detail, 'blockCause.detail');
    timestamp(blockCause.observedAt, 'blockCause.observedAt');
    if (blockCause.requestId !== undefined) stringValue(blockCause.requestId, 'blockCause.requestId');
  }

  if (value.orchestrator !== undefined) {
    const binding = record(value.orchestrator, 'orchestrator');
    closed(binding, ['agentId', 'sessionKey', 'sessionId', 'bindingEpoch', 'boundAt'], 'orchestrator');
    stringValue(binding.agentId, 'orchestrator.agentId'); stringValue(binding.sessionKey, 'orchestrator.sessionKey');
    stringValue(binding.sessionId, 'orchestrator.sessionId'); integer(binding.bindingEpoch, 'orchestrator.bindingEpoch', 1);
    timestamp(binding.boundAt, 'orchestrator.boundAt');
  }

  if (!Array.isArray(value.units)) throw new TaskContractError('metadata_invalid', 'Invalid units');
  const unitIds = new Set<string>();
  for (const rawUnit of value.units) {
    const unit = record(rawUnit, 'unit');
    closed(unit, ['id', 'title', 'owner', 'eligibleAgents', 'state', 'assignments', 'currentAssignmentEpoch', 'submissions', 'currentSubmissionId', 'acceptedSubmissionId'], 'unit');
    if (!isUnitId(unit.id)) throw new TaskContractError('metadata_invalid', 'Invalid unit.id path segment or length');
    const unitId = unit.id;
    if (unitIds.has(unitId)) throw new TaskContractError('metadata_invalid', 'Duplicate unit id');
    unitIds.add(unitId); stringValue(unit.title, 'unit.title'); stringValue(unit.owner, 'unit.owner'); stringArray(unit.eligibleAgents, 'unit.eligibleAgents');
    if (!(unit.eligibleAgents as unknown[]).includes(unit.owner)) throw new TaskContractError('metadata_invalid', 'Unit owner is not eligible');
    if (typeof unit.state !== 'string' || !(UNIT_STATES as readonly string[]).includes(unit.state)) throw new TaskContractError('metadata_invalid', 'Invalid unit state');
    if (!Array.isArray(unit.assignments) || !Array.isArray(unit.submissions)) throw new TaskContractError('metadata_invalid', 'Invalid unit records');

    const epochs = new Set<number>();
    for (const rawAssignment of unit.assignments) {
      const assignment = record(rawAssignment, 'assignment');
      closed(assignment, [
        'epoch', 'state', 'agentId', 'unitId', 'label', 'projectDir', 'promptDigest', 'preparedAt',
        'sessionKey', 'sessionId', 'runId', 'registeredAt', 'expiredAt', 'expiredReason', 'supersededAt',
      ], 'assignment');
      const epoch = integer(assignment.epoch, 'assignment.epoch', 1);
      if (epochs.has(epoch) || assignment.unitId !== unitId || typeof assignment.state !== 'string' ||
          !(ASSIGNMENT_STATES as readonly string[]).includes(assignment.state)) throw new TaskContractError('metadata_invalid', 'Invalid assignment identity');
      epochs.add(epoch);
      if (!(unit.eligibleAgents as unknown[]).includes(assignment.agentId)) throw new TaskContractError('metadata_invalid', 'Assignment agent is not eligible');
      for (const field of ['agentId', 'unitId', 'label', 'projectDir', 'promptDigest'] as const) stringValue(assignment[field], `assignment.${field}`);
      timestamp(assignment.preparedAt, 'assignment.preparedAt');
      for (const field of ['sessionKey', 'sessionId', 'runId'] as const) if (assignment[field] !== undefined) stringValue(assignment[field], `assignment.${field}`);
      for (const field of ['registeredAt', 'expiredAt', 'supersededAt'] as const) if (assignment[field] !== undefined) timestamp(assignment[field], `assignment.${field}`);
      if (assignment.expiredReason !== undefined) stringValue(assignment.expiredReason, 'assignment.expiredReason');
      if (assignment.state === 'ACTIVE' && (!assignment.sessionKey || !assignment.sessionId || !assignment.runId || !assignment.registeredAt)) {
        throw new TaskContractError('metadata_invalid', 'Active assignment has incomplete ownership');
      }
      if (assignment.state === 'PREPARED' && ['sessionKey', 'sessionId', 'runId', 'registeredAt', 'expiredAt', 'expiredReason', 'supersededAt'].some((field) => assignment[field] !== undefined)) {
        throw new TaskContractError('metadata_invalid', 'Prepared assignment contains ownership or terminal fields');
      }
      if (assignment.state === 'EXPIRED' && (!assignment.expiredAt || !assignment.expiredReason)) throw new TaskContractError('metadata_invalid', 'Expired assignment is incomplete');
      if (assignment.state === 'SUPERSEDED' && !assignment.supersededAt) throw new TaskContractError('metadata_invalid', 'Superseded assignment is incomplete');
    }
    if (unit.currentAssignmentEpoch !== undefined && !epochs.has(integer(unit.currentAssignmentEpoch, 'unit.currentAssignmentEpoch', 1))) {
      throw new TaskContractError('metadata_invalid', 'Current assignment epoch is missing');
    }

    const submissionIds = new Set<string>(); const ordinals = new Set<number>();
    for (const rawSubmission of unit.submissions) {
      const submission = record(rawSubmission, 'submission');
      closed(submission, ['id', 'ordinal', 'assignmentEpoch', 'artifactPath', 'digest', 'byteLength', 'submittedAt', 'decision'], 'submission');
      const submissionId = segmentValue(submission.id, 'submission.id'); const ordinal = integer(submission.ordinal, 'submission.ordinal', 1);
      if (submissionIds.has(submissionId) || ordinals.has(ordinal) || !epochs.has(integer(submission.assignmentEpoch, 'submission.assignmentEpoch', 1))) {
        throw new TaskContractError('metadata_invalid', 'Invalid submission identity');
      }
      submissionIds.add(submissionId); ordinals.add(ordinal); relativeEvidencePath(paths, submission.artifactPath, 'submission.artifactPath');
      const assignmentEpoch = integer(submission.assignmentEpoch, 'submission.assignmentEpoch', 1);
      const expectedArtifactPath = path.join(taskId, unitId, `${submissionId}.json`);
      if (submission.artifactPath !== expectedArtifactPath || submissionId !== `${unitId}-${assignmentEpoch}-${ordinal}`) {
        throw new TaskContractError('metadata_invalid', 'Submission evidence path or generated identity is invalid');
      }
      digest(submission.digest, 'submission.digest'); integer(submission.byteLength, 'submission.byteLength', 1); timestamp(submission.submittedAt, 'submission.submittedAt');
      if (submission.decision !== undefined) {
        const decision = record(submission.decision, 'submission.decision');
        closed(decision, ['kind', 'at', 'reason'], 'submission.decision');
        if (decision.kind !== 'APPROVED' && decision.kind !== 'REJECTED') throw new TaskContractError('metadata_invalid', 'Invalid submission decision');
        timestamp(decision.at, 'submission.decision.at'); if (decision.reason !== undefined) stringValue(decision.reason, 'submission.decision.reason');
      }
    }
    if (unit.currentSubmissionId !== undefined && !submissionIds.has(stringValue(unit.currentSubmissionId, 'unit.currentSubmissionId'))) {
      throw new TaskContractError('metadata_invalid', 'Current submission is missing');
    }
    if (unit.acceptedSubmissionId !== undefined && !submissionIds.has(stringValue(unit.acceptedSubmissionId, 'unit.acceptedSubmissionId'))) {
      throw new TaskContractError('metadata_invalid', 'Accepted submission is missing');
    }
    const currentAssignment = unit.assignments.find((assignment) => assignment.epoch === unit.currentAssignmentEpoch);
    const currentSubmission = unit.submissions.find((submission) => submission.id === unit.currentSubmissionId);
    const acceptedSubmission = unit.submissions.find((submission) => submission.id === unit.acceptedSubmissionId);
    if ((unit.state === 'PREPARED' && currentAssignment?.state !== 'PREPARED') ||
        (unit.state === 'IN_PROGRESS' && currentAssignment?.state !== 'ACTIVE') ||
        (unit.state === 'OPEN' && currentAssignment !== undefined && currentAssignment.state !== 'EXPIRED') ||
        (unit.state === 'SUBMITTED' && (!currentSubmission || currentSubmission.decision !== undefined)) ||
        (unit.state === 'BLOCKED_RESULT' && currentSubmission?.decision?.kind !== 'REJECTED') ||
        (unit.state === 'DONE' && (!acceptedSubmission || acceptedSubmission.decision?.kind !== 'APPROVED'))) {
      throw new TaskContractError('metadata_invalid', 'Unit state does not match assignment and submission records');
    }
  }

  if (!Array.isArray(value.requests)) throw new TaskContractError('metadata_invalid', 'Invalid requests');
  const requestIds = new Set<string>();
  for (const rawRequest of value.requests) {
    const request = record(rawRequest, 'request');
    closed(request, ['requestId', 'kind', 'createdAt', 'reason', 'diagnostic', 'resolvedAt', 'resolution', 'resolutionCommandId'], 'request');
    const requestId = stringValue(request.requestId, 'request.requestId');
    if (requestIds.has(requestId) || (request.kind !== 'BLOCK_REQUEST' && request.kind !== 'STALE_DETECTED')) throw new TaskContractError('metadata_invalid', 'Invalid request identity');
    requestIds.add(requestId); timestamp(request.createdAt, 'request.createdAt'); stringValue(request.reason, 'request.reason');
    if (request.diagnostic !== undefined) record(request.diagnostic, 'request.diagnostic');
    if (request.resolvedAt !== undefined) timestamp(request.resolvedAt, 'request.resolvedAt');
    if (request.resolution !== undefined && request.resolution !== 'ACKNOWLEDGED' && request.resolution !== 'REJECTED') throw new TaskContractError('metadata_invalid', 'Invalid request resolution');
    if (request.resolutionCommandId !== undefined) stringValue(request.resolutionCommandId, 'request.resolutionCommandId');
    if ((request.resolution === undefined) !== (request.resolvedAt === undefined) || (request.resolution === undefined) !== (request.resolutionCommandId === undefined)) {
      throw new TaskContractError('metadata_invalid', 'Incomplete request resolution');
    }
  }

  let lastReceipt: CommandReceipt | undefined;
  if (value.lastReceipt !== undefined) {
    lastReceipt = validateReceipt(value.lastReceipt, taskId, 'lastReceipt');
    if (lastReceipt.revisionAfter !== revision) throw new TaskContractError('metadata_invalid', 'lastReceipt revision does not identify the snapshot');
  }
  if (value.migration !== undefined) {
    const migration = record(value.migration, 'migration');
    closed(migration, ['fromSchema', 'legacyBaseDigest', 'normalizationVersion'], 'migration');
    if (migration.fromSchema !== 1 || migration.normalizationVersion !== 1) throw new TaskContractError('metadata_invalid', 'Invalid migration receipt');
    digest(migration.legacyBaseDigest, 'migration.legacyBaseDigest');
  }
  if (value.pendingCommit !== undefined) {
    const pending = record(value.pendingCommit, 'pendingCommit');
    closed(pending, ['operation', 'commandId', 'payloadDigest', 'revisionAfter', 'phase', 'event', 'receipt', 'evidence'], 'pendingCommit');
    if (typeof pending.operation !== 'string' || !(TASK_COMMANDS as readonly string[]).includes(pending.operation)) throw new TaskContractError('metadata_invalid', 'Invalid pending operation');
    stringValue(pending.commandId, 'pendingCommit.commandId'); digest(pending.payloadDigest, 'pendingCommit.payloadDigest');
    if (integer(pending.revisionAfter, 'pendingCommit.revisionAfter') !== revision ||
        !['SNAPSHOT_WRITTEN', 'EVIDENCE_DURABLE', 'AUDIT_DURABLE', 'INDEX_DURABLE'].includes(String(pending.phase))) {
      throw new TaskContractError('metadata_invalid', 'Invalid pending revision or phase');
    }
    const event = validateTaskAuditEvent(pending.event);
    const receipt = validateReceipt(pending.receipt, taskId, 'pendingCommit.receipt');
    if (event.taskId !== taskId || event.command !== pending.operation || event.commandId !== pending.commandId ||
        event.payloadDigest !== pending.payloadDigest || event.revision !== revision || receipt.operation !== pending.operation ||
        receipt.commandId !== pending.commandId || receipt.payloadDigest !== pending.payloadDigest || receipt.revisionAfter !== revision ||
        (lastReceipt && canonicalJson(lastReceipt) !== canonicalJson(receipt))) {
      throw new TaskContractError('metadata_invalid', 'Pending commit identities disagree');
    }
    if (pending.evidence !== undefined) {
      const evidence = record(pending.evidence, 'pendingCommit.evidence');
      closed(evidence, ['tempPath', 'finalPath', 'submissionId', 'digest', 'byteLength'], 'pendingCommit.evidence');
      absoluteEvidencePath(paths, evidence.tempPath, 'pendingCommit.evidence.tempPath');
      const finalPath = absoluteEvidencePath(paths, evidence.finalPath, 'pendingCommit.evidence.finalPath');
      const submissionId = stringValue(evidence.submissionId, 'pendingCommit.evidence.submissionId');
      digest(evidence.digest, 'pendingCommit.evidence.digest'); integer(evidence.byteLength, 'pendingCommit.evidence.byteLength', 1);
      if (pending.operation !== 'SUBMIT_UNIT_RESULT' && pending.operation !== 'RESUBMIT_UNIT_RESULT') {
        throw new TaskContractError('metadata_invalid', 'Only submission commits may contain pending evidence');
      }
      const owningUnit = (value.units as TaskMetadataV2['units']).find((unit) => unit.submissions.some((item) => item.id === submissionId));
      const submission = owningUnit?.submissions.find((item) => item.id === submissionId);
      if (!submission || path.resolve(paths.evidenceDir, submission.artifactPath) !== finalPath ||
          submission.digest !== evidence.digest || submission.byteLength !== evidence.byteLength) {
        throw new TaskContractError('metadata_invalid', 'Pending evidence does not identify its submission');
      }
      const expectedTemp = path.resolve(paths.evidenceDir, taskId, owningUnit!.id, '.tmp', `${pending.commandId}.tmp`);
      if (evidence.tempPath !== expectedTemp) throw new TaskContractError('metadata_invalid', 'Pending evidence temp path is not canonical');
    }
  }
  return value as unknown as TaskMetadataV2;
}

function assertRegularSnapshotFile(file: string): void {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new TaskContractError('metadata_invalid', `Snapshot is not a regular owned file: ${file}`);
}

export function readTaskMetadata(
  paths: ZigrixPaths,
  taskId: string,
  options: { maximumBytes?: number | null } = {},
): TaskMetadataV2 | null {
  const canonical = canonicalTaskId(taskId);
  const file = taskStorePaths(paths, canonical).metadata;
  if (!fs.existsSync(file)) return null;
  assertRegularSnapshotFile(file);
  const maximumBytes = options.maximumBytes === undefined ? TASK_METADATA_DEFAULT_MAXIMUM_BYTES : options.maximumBytes;
  const fd = fs.openSync(file, 'r');
  try {
    if (maximumBytes !== null && fs.fstatSync(fd).size > maximumBytes) {
      throw new TaskMetadataReadLimitError('file_bytes', maximumBytes);
    }
    const raw = JSON.parse(fs.readFileSync(fd, 'utf8')) as Record<string, unknown>;
    if (raw.schemaVersion === 2) return parseV2(paths, raw, canonical);
    if (raw.schemaVersion === undefined || raw.schemaVersion === 1) return null;
    throw new TaskContractError('metadata_invalid', 'Unsupported metadata schema');
  } finally {
    fs.closeSync(fd);
  }
}

export function readTaskMetadataBytes(paths: ZigrixPaths, taskId: string): Buffer | null {
  const file = taskStorePaths(paths, canonicalTaskId(taskId)).metadata;
  if (!fs.existsSync(file)) return null;
  assertRegularSnapshotFile(file);
  return fs.readFileSync(file);
}

function fsyncDirectory(directory: string): void { const fd = fs.openSync(directory, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }

function serializeSnapshot(snapshot: TaskMetadataV2): string {
  const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;
  if (Buffer.byteLength(serialized, 'utf8') > TASK_METADATA_DEFAULT_MAXIMUM_BYTES) {
    throw new TaskContractError('metadata_invalid', `Snapshot exceeds maximum readable size of ${TASK_METADATA_DEFAULT_MAXIMUM_BYTES} bytes`);
  }
  return serialized;
}

export function atomicReplaceMetadata(paths: ZigrixPaths, snapshot: TaskMetadataV2): AtomicReplaceResult {
  parseV2(paths, snapshot, canonicalTaskId(snapshot.taskId));
  const serialized = serializeSnapshot(snapshot);
  const target = taskStorePaths(paths, snapshot.taskId).metadata;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  let renameAttempted = false;
  try {
    try { fs.writeFileSync(fd, serialized); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    renameAttempted = true;
    fs.renameSync(temp, target);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* preserve the publication failure and its boundary */ }
    if (renameAttempted) throw Object.assign(error as Error, { renameAttempted: true });
    throw error;
  }
  try { fsyncDirectory(path.dirname(target)); } catch (error) { throw Object.assign(error as Error, { renameAttempted: true }); }
  return { renameAttempted: true, renamed: true };
}

export function writeCreateSnapshotExclusive(paths: ZigrixPaths, snapshot: TaskMetadataV2): void {
  parseV2(paths, snapshot, canonicalTaskId(snapshot.taskId));
  const serialized = serializeSnapshot(snapshot);
  const target = taskStorePaths(paths, snapshot.taskId).metadata;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${crypto.randomUUID()}.create`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, serialized); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  let published = false;
  try {
    fs.linkSync(temp, target);
    published = true;
    fs.rmSync(temp);
    fsyncDirectory(path.dirname(target));
  } catch (error) {
    if (!published) fs.rmSync(temp, { force: true });
    if (!published && (error as NodeJS.ErrnoException).code === 'EEXIST') throw new TaskContractError('task_exists', `Task ${snapshot.taskId} exists`);
    throw Object.assign(error as Error, { renameAttempted: true });
  }
}

export function clearPendingCommit(paths: ZigrixPaths, snapshot: TaskMetadataV2): TaskMetadataV2 {
  const cleared = { ...snapshot };
  delete cleared.pendingCommit;
  atomicReplaceMetadata(paths, cleared);
  return cleared;
}

export function updatePendingPhase(paths: ZigrixPaths, snapshot: TaskMetadataV2, phase: PendingCommit['phase']): TaskMetadataV2 {
  if (!snapshot.pendingCommit) throw new TaskContractError('pending_commit_conflict', 'No pending commit');
  const updated = { ...snapshot, pendingCommit: { ...snapshot.pendingCommit, phase } };
  atomicReplaceMetadata(paths, updated);
  return updated;
}

export function normalizeLegacyV1(paths: ZigrixPaths, taskId: string): LegacyNormalization | null {
  const canonical = canonicalTaskId(taskId);
  const files = taskStorePaths(paths, canonical);
  if (fs.existsSync(files.metadata)) {
    assertRegularSnapshotFile(files.metadata);
    const raw = JSON.parse(fs.readFileSync(files.metadata, 'utf8')) as Record<string, unknown>;
    if (raw.schemaVersion === 2) return null;
    return normalizeLegacyObject(raw, canonical);
  }
  if (!fs.existsSync(files.legacy)) return null;
  assertRegularSnapshotFile(files.legacy);
  return normalizeLegacyObject(JSON.parse(fs.readFileSync(files.legacy, 'utf8')) as Record<string, unknown>, canonical);
}

export function normalizeLegacyObject(raw: Record<string, unknown>, taskId: string): LegacyNormalization {
  const canonical = canonicalTaskId(taskId);
  if (raw.taskId !== canonical || !isTaskStatus(raw.status)) throw new TaskContractError('legacy_repair_invalid', 'Legacy task identity or status is ambiguous');
  const legacyUnits = Array.isArray(raw.executionUnits) ? raw.executionUnits : [];
  const ids = new Set<string>();
  const units = legacyUnits.map((item) => {
    if (!item || typeof item !== 'object') throw new TaskContractError('legacy_repair_invalid', 'Invalid legacy unit');
    const unit = item as Record<string, unknown>;
    if (!isUnitId(unit.id) || typeof unit.title !== 'string' || unit.title.length === 0 ||
        typeof unit.owner !== 'string' || unit.owner.length === 0) {
      throw new TaskContractError('legacy_repair_invalid', 'Legacy unit identity, length, or ownership is incomplete');
    }
    if (ids.has(unit.id)) throw new TaskContractError('legacy_repair_invalid', 'Duplicate legacy unit'); ids.add(unit.id);
    if (unit.status === 'IN_PROGRESS') throw new TaskContractError('legacy_repair_invalid', 'Legacy active unit lacks a complete epoch binding');
    if (unit.status === 'DONE') throw new TaskContractError('legacy_repair_invalid', 'Legacy DONE unit lacks accepted immutable evidence');
    if (unit.status !== undefined && unit.status !== 'OPEN') throw new TaskContractError('legacy_repair_invalid', 'Unknown legacy unit status');
    return { id: unit.id, title: unit.title, owner: unit.owner, eligibleAgents: [unit.owner], state: 'OPEN' as const, assignments: [], submissions: [] };
  });
  const createdAt = typeof raw.createdAt === 'string' && Number.isFinite(Date.parse(raw.createdAt)) ? raw.createdAt : new Date(0).toISOString();
  const legacyAgent = raw.orchestratorId; const legacySessionKey = raw.orchestratorSessionKey; const legacySessionId = raw.orchestratorSessionId;
  const hasAnyBinding = [legacyAgent, legacySessionKey, legacySessionId].some((value) => typeof value === 'string' && value.length > 0);
  const hasCompleteBinding = [legacyAgent, legacySessionKey, legacySessionId].every((value) => typeof value === 'string' && value.length > 0);
  if (hasAnyBinding !== hasCompleteBinding || (raw.status !== 'OPEN' && !hasCompleteBinding)) {
    throw new TaskContractError('legacy_repair_invalid', 'Legacy orchestrator binding is incomplete');
  }
  const legacyRequiredAgents = Array.isArray(raw.requiredAgents) &&
    raw.requiredAgents.every((item) => typeof item === 'string' && item.length > 0)
    ? [...new Set(raw.requiredAgents as string[])]
    : [];
  const legacyQaAgentId = typeof raw.qaAgentId === 'string' && raw.qaAgentId.length > 0 ? raw.qaAgentId : null;
  if (legacyQaAgentId && !legacyRequiredAgents.includes(legacyQaAgentId)) legacyRequiredAgents.push(legacyQaAgentId);
  const snapshot: TaskMetadataV2 = {
    schemaVersion: 2, revision: 0, taskId: canonical, title: typeof raw.title === 'string' && raw.title.length > 0 ? raw.title : canonical,
    description: typeof raw.description === 'string' && raw.description.length > 0 ? raw.description : 'Legacy task requiring explicit repair',
    scale: typeof raw.scale === 'string' && raw.scale.length > 0 ? raw.scale : 'normal',
    status: raw.status, createdAt,
    updatedAt: typeof raw.updatedAt === 'string' && Number.isFinite(Date.parse(raw.updatedAt)) ? raw.updatedAt : createdAt,
    requiredAgents: legacyRequiredAgents,
    reviewPolicy: {
      qa: { required: legacyQaAgentId !== null, agentId: legacyQaAgentId },
      security: { required: false, agentIds: [] },
    },
    units, requests: [], runtimeGeneration: 'legacy-openclaw',
    ...(typeof raw.projectDir === 'string' && raw.projectDir.length > 0 ? { projectDir: raw.projectDir } : {}),
    ...(typeof raw.requestedBy === 'string' && raw.requestedBy.length > 0 ? { requestedBy: raw.requestedBy } : {}),
    ...(hasCompleteBinding ? { orchestrator: { agentId: legacyAgent as string, sessionKey: legacySessionKey as string, sessionId: legacySessionId as string, bindingEpoch: 1, boundAt: createdAt } } : {}),
  };
  return { snapshot, legacyBaseDigest: crypto.createHash('sha256').update(canonicalJson(raw)).digest('hex') };
}

export function scanV2Metadata(
  paths: ZigrixPaths,
  options: { maximumBytes?: number | null; maximumCandidates?: number | null } = {},
): TaskMetadataV2[] {
  const root = path.resolve(paths.tasksDir);
  if (!fs.existsSync(root)) return [];
  if (fs.lstatSync(root).isSymbolicLink()) throw new TaskContractError('metadata_invalid', 'tasksDir must not be a symbolic link');
  const maximumCandidates = options.maximumCandidates === undefined ? TASK_METADATA_SCAN_DEFAULT_MAXIMUM_CANDIDATES : options.maximumCandidates;
  const names: string[] = [];
  const directory = fs.opendirSync(root);
  try {
    for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
      if (!entry.name.endsWith('.meta.json')) continue;
      names.push(entry.name);
      if (maximumCandidates !== null && names.length > maximumCandidates) {
        throw new TaskMetadataReadLimitError('candidate_count', maximumCandidates);
      }
    }
  } finally {
    directory.closeSync();
  }
  names.sort();
  const maximumBytes = options.maximumBytes === undefined ? TASK_METADATA_DEFAULT_MAXIMUM_BYTES : options.maximumBytes;
  return names.flatMap((name) => {
    const taskId = canonicalTaskId(name.slice(0, -'.meta.json'.length));
    const file = path.join(root, name);
    assertRegularSnapshotFile(file);
    const fd = fs.openSync(file, 'r');
    try {
      if (maximumBytes !== null && fs.fstatSync(fd).size > maximumBytes) {
        throw new TaskMetadataReadLimitError('file_bytes', maximumBytes);
      }
      const raw = JSON.parse(fs.readFileSync(fd, 'utf8')) as Record<string, unknown>;
      return raw.schemaVersion === 2 ? [parseV2(paths, raw, taskId)] : [];
    } finally {
      fs.closeSync(fd);
    }
  });
}
