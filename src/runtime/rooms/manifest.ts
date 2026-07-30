import fs from 'node:fs';
import path from 'node:path';
import { acquireDirectoryLock } from '../../state/task-store.js';

export type LegacyRoomWorktree = {
  path: string;
};

export type RoomRepository = {
  commonDir: string;
  identity: string;
  originUrl?: string;
};

export type RoomBase = {
  sha: string;
  ref?: string;
};

export type RoomWorktree = {
  path: string;
  branch: string;
  createdAt: string;
};

export type RoomManifest = {
  schemaVersion: 1;
  roomId: string;
  taskId: string;
  leaseEpoch: number;
  child?: {
    pid: number;
    bootId?: string;
    pidStartTime?: string;
  };
  repo?: RoomRepository;
  base?: RoomBase;
  worktree?: RoomWorktree | LegacyRoomWorktree;
};
const ROOM_LOCK_WAIT_MS = 5_000;
const ROOM_LOCK_POLL_MS = 5;
const ROOM_LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4));
export const ROOM_MANIFEST_DEFAULT_MAXIMUM_BYTES = 512 * 1024;
export const ROOM_MANIFEST_MAXIMUM_WRITE_BYTES = ROOM_MANIFEST_DEFAULT_MAXIMUM_BYTES;
/** Pass this explicitly only to a trusted caller that must read an unbounded manifest. */
export const ROOM_MANIFEST_UNBOUNDED_MAXIMUM_BYTES = Number.MAX_SAFE_INTEGER;

export class StaleLeaseEpochError extends Error {
  constructor(roomId: string, attempted: number, current: number) {
    super(`Room ${roomId} lease epoch ${attempted} is stale (current ${current})`);
    this.name = 'StaleLeaseEpochError';
  }
}
export class RoomManifestValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RoomManifestValidationError';
  }
}


export function assertRoomId(roomId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(roomId) || roomId === '.' || roomId === '..') {
    throw new Error('Invalid roomId');
  }
}

function isContained(parent: string, target: string): boolean {
  const relative = path.relative(parent, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function roomPaths(baseDir: string, roomId: string) {
  assertRoomId(roomId);
  const base = path.resolve(baseDir);
  const rooms = path.resolve(base, 'rooms');
  const room = path.resolve(rooms, roomId);
  const manifest = path.resolve(room, 'manifest.json');
  if (!isContained(base, rooms) || !isContained(rooms, room) || !isContained(room, manifest)) {
    throw new Error('Unsafe room manifest path');
  }
  return { base, rooms, room, manifest };
}

function assertDirectory(target: string): void {
  const stat = fs.lstatSync(target);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe room directory: ${target}`);
}

function ensureRoomDirectory(baseDir: string, roomId: string) {
  const resolved = roomPaths(baseDir, roomId);
  assertDirectory(resolved.base);
  fs.mkdirSync(resolved.rooms, { recursive: true, mode: 0o700 });
  assertDirectory(resolved.rooms);
  fs.mkdirSync(resolved.room, { recursive: true, mode: 0o700 });
  assertDirectory(resolved.room);
  return resolved;
}

function validateManifest(value: unknown, roomId: string): RoomManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RoomManifestValidationError(`Invalid room manifest: ${roomId}`);
  const manifest = value as Partial<RoomManifest>;
  const leaseEpoch = manifest.leaseEpoch;
  if (Object.keys(manifest).some((key) => !['schemaVersion', 'roomId', 'taskId', 'leaseEpoch', 'child', 'repo', 'base', 'worktree'].includes(key)) ||
      manifest.schemaVersion !== 1 || manifest.roomId !== roomId || typeof manifest.taskId !== 'string' || manifest.taskId.length === 0 ||
      !Number.isSafeInteger(leaseEpoch) || leaseEpoch === undefined || leaseEpoch < 1) {
    throw new RoomManifestValidationError(`Invalid room manifest: ${roomId}`);
  }
  const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
  if (manifest.repo !== undefined && (!record(manifest.repo) ||
      Object.keys(manifest.repo).some((key) => !['commonDir', 'identity', 'originUrl'].includes(key)) ||
      !nonEmpty(manifest.repo.commonDir) || !/^[a-f0-9]{64}$/i.test(manifest.repo.identity) ||
      (manifest.repo.originUrl !== undefined && !nonEmpty(manifest.repo.originUrl)))) {
    throw new RoomManifestValidationError(`Invalid room repository: ${roomId}`);
  }
  if (manifest.base !== undefined && (!record(manifest.base) ||
      Object.keys(manifest.base).some((key) => !['sha', 'ref'].includes(key)) ||
      !/^[a-f0-9]{40,64}$/i.test(manifest.base.sha) ||
      (manifest.base.ref !== undefined && !nonEmpty(manifest.base.ref)))) {
    throw new RoomManifestValidationError(`Invalid room base: ${roomId}`);
  }
  if (manifest.worktree !== undefined) {
    if (!record(manifest.worktree)) throw new RoomManifestValidationError(`Invalid room worktree: ${roomId}`);
    const worktree: Record<string, unknown> = manifest.worktree;
    const keys = Object.keys(worktree);
    const legacy = keys.length === 1 && keys[0] === 'path' && nonEmpty(worktree.path);
    const current = keys.length === 3 && keys.every((key) => ['path', 'branch', 'createdAt'].includes(key)) &&
      nonEmpty(worktree.path) && nonEmpty(worktree.branch) &&
      typeof worktree.createdAt === 'string' && nonEmpty(worktree.createdAt) && !Number.isNaN(Date.parse(worktree.createdAt));
    if (!legacy && !current) throw new RoomManifestValidationError(`Invalid room worktree: ${roomId}`);
  }
  if (manifest.child !== undefined) {
    if (!manifest.child || typeof manifest.child !== 'object' || Array.isArray(manifest.child) ||
        Object.keys(manifest.child).some((key) => !['pid', 'bootId', 'pidStartTime'].includes(key)) ||
        !Number.isSafeInteger(manifest.child.pid) || manifest.child.pid < 1 ||
        (manifest.child.bootId !== undefined && (typeof manifest.child.bootId !== 'string' || manifest.child.bootId.length === 0)) ||
        (manifest.child.pidStartTime !== undefined && (typeof manifest.child.pidStartTime !== 'string' || manifest.child.pidStartTime.length === 0))) {
      throw new RoomManifestValidationError(`Invalid room child identity: ${roomId}`);
    }
  }
  return structuredClone(manifest as RoomManifest);
}

export function readRoomManifest(baseDir: string, roomId: string, maximumBytes = ROOM_MANIFEST_DEFAULT_MAXIMUM_BYTES): RoomManifest | undefined {
  const { rooms, room, manifest } = roomPaths(baseDir, roomId);
  if (fs.existsSync(rooms)) assertDirectory(rooms);
  if (fs.existsSync(room)) assertDirectory(room);
  let fd: number;
  try {
    fd = fs.openSync(manifest, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new Error(`Unsafe room manifest: ${roomId}`);
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`Unsafe room manifest: ${roomId}`);
    if (stat.size > maximumBytes) throw new Error(`Room manifest exceeds read limit: ${roomId}`);
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    if (offset !== stat.size || fs.fstatSync(fd).size !== stat.size) throw new Error(`Room manifest changed while reading: ${roomId}`);
    return validateManifest(JSON.parse(bytes.toString('utf8')), roomId);
  } finally {
    fs.closeSync(fd);
  }
}

export function acquireDemoWriterLock(baseDir: string, operationId: string) {
  return acquireDirectoryLock(path.join(path.resolve(baseDir), '.locks', 'demo-writer.lock'), operationId);
}

export function acquireRoomLock(baseDir: string, roomId: string, operationId: string) {
  assertRoomId(roomId);
  const lockPath = path.join(path.resolve(baseDir), '.locks', `room-${roomId}.lock`);
  const deadline = Date.now() + ROOM_LOCK_WAIT_MS;
  for (;;) {
    try {
      return acquireDirectoryLock(lockPath, operationId);
    } catch (error) {
      const busy = error instanceof Error
        && 'code' in error
        && error.code === 'pending_commit_conflict'
        && error.message.startsWith('Lock is busy:');
      if (!busy || Date.now() >= deadline) throw error;
      Atomics.wait(ROOM_LOCK_SLEEP, 0, 0, ROOM_LOCK_POLL_MS);
    }
  }
}

function fsyncDirectory(directory: string): void {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function writeRoomManifestWhileLocked(baseDir: string, input: RoomManifest): RoomManifest {
  assertRoomId(input.roomId);
  const manifest = validateManifest(input, input.roomId);
  const current = readRoomManifest(baseDir, manifest.roomId);
  if (current?.taskId !== undefined && current.taskId !== manifest.taskId) {
    throw new Error(`Room ${manifest.roomId} task identity is immutable`);
  }
  if (current && manifest.leaseEpoch <= current.leaseEpoch) {
    throw new StaleLeaseEpochError(manifest.roomId, manifest.leaseEpoch, current.leaseEpoch);
  }
  const resolved = ensureRoomDirectory(baseDir, manifest.roomId);
  const temporary = `${resolved.manifest}.${process.pid}.${Date.now()}.tmp`;
  try {
    const serialized = `${JSON.stringify(manifest)}\n`;
    if (Buffer.byteLength(serialized, 'utf8') > ROOM_MANIFEST_MAXIMUM_WRITE_BYTES) {
      throw new Error(`Room manifest exceeds write limit: ${manifest.roomId}`);
    }
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, serialized);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, resolved.manifest);
    fsyncDirectory(resolved.room);
    return manifest;
  } catch (error) {
    let cleanupError: unknown;
    try {
      fs.unlinkSync(temporary);
    } catch (candidate) {
      if ((candidate as NodeJS.ErrnoException).code !== 'ENOENT') cleanupError = candidate;
    }
    if (cleanupError !== undefined) {
      throw new AggregateError([error, cleanupError], 'Manifest persistence and temporary-file cleanup both failed');
    }
    throw error;
  }
}

export function writeRoomManifest(baseDir: string, input: RoomManifest): RoomManifest {
  const lock = acquireRoomLock(
    baseDir,
    input.roomId,
    `room-manifest-${process.pid}-${Date.now()}-${Math.random()}`,
  );
  try {
    return writeRoomManifestWhileLocked(baseDir, input);
  } finally {
    lock.release();
  }
}

export function adoptRoomManifest(baseDir: string, roomId: string): RoomManifest | undefined {
  const manifest = readRoomManifest(baseDir, roomId);
  return manifest && writeRoomManifest(baseDir, { ...manifest, leaseEpoch: manifest.leaseEpoch + 1 });
}
