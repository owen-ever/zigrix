import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const CONTROL_PLANE_SCHEMA_VERSION = 1 as const;
export const UINT64_MAX = 18_446_744_073_709_551_615n;

export type DecimalUint64 = string;
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export const ACTOR_KINDS = [
  'administrator',
  'coordinator',
  'supervisor',
  'runtime',
  'adapter',
  'service',
] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

export const CONTROL_PLANE_OPERATIONS = [
  'create_goal',
  'update_goal',
  'create_dispatch',
  'invalidate_dispatch',
  'prepare_worktree',
  'record_worktree',
  'record_cleanup_blocked',
  'change_administrator_binding',
  'add_task',
  'remove_task',
  'add_edge',
  'remove_edge',
  'bind_coordinator',
  'revoke_coordinator',
  'pause',
  'resume',
  'retry',
  'reassign_owner',
  'reassign_runtime',
  'resolve_gate',
  'propose_completion',
  'approve_completion',
  'adopt_legacy_task',
  'record_observation',
  'record_heartbeat',
  'record_terminal_result',
  'acknowledge_effect',
  'authorize_cleanup',
  'complete_cleanup',
] as const;
export type ControlPlaneOperation = (typeof CONTROL_PLANE_OPERATIONS)[number];

export type ActorReference = {
  actorKind: ActorKind;
  principalId: string;
  bindingGeneration: number;
};

export type OperationReference = {
  operationId: string;
  goalId: string;
  allowedOperation: ControlPlaneOperation;
  actor: ActorReference;
  expectedGoalRevision: number;
  ingressSeq: DecimalUint64 | null;
  submittedAt: string;
};

/**
 * A service-stamped authority context. Request bodies must not be treated as an
 * ActorContext until the attestation has been verified by authority code.
 */
export type ActorContext = ActorReference & {
  goalId: string;
  allowedOperation: ControlPlaneOperation;
  operationId: string;
  issuer: string;
  issuedAt: string;
  expiresAt: string;
  nonce: string;
  attestation: string;
};

export class CanonicalSchemaError extends Error {
  readonly code: 'invalid_canonical' | 'unknown_schema';
  readonly location: string;

  constructor(code: 'invalid_canonical' | 'unknown_schema', location: string, message: string) {
    super(`${location}: ${message}`);
    this.name = 'CanonicalSchemaError';
    this.code = code;
    this.location = location;
  }
}

export type CanonicalValidator<T> = (value: unknown, location?: string) => T;

export function expectRecord(value: unknown, location: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'expected an object');
  }
  return value as Record<string, unknown>;
}

export function expectExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  location: string,
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.${key}`, 'is required');
    }
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new CanonicalSchemaError('invalid_canonical', `${location}.${key}`, 'is not part of this schema');
    }
  }
}

export function expectSchema(
  value: Record<string, unknown>,
  expectedKind: string,
  location: string,
): void {
  if (value.kind !== expectedKind) {
    throw new CanonicalSchemaError('unknown_schema', `${location}.kind`, `expected ${JSON.stringify(expectedKind)}`);
  }
  if (value.schemaVersion !== CONTROL_PLANE_SCHEMA_VERSION) {
    throw new CanonicalSchemaError(
      'unknown_schema',
      `${location}.schemaVersion`,
      `expected ${CONTROL_PLANE_SCHEMA_VERSION}`,
    );
  }
}

export function expectString(value: unknown, location: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'expected a non-empty string');
  }
  return value;
}

export function expectNullableString(value: unknown, location: string): string | null {
  return value === null ? null : expectString(value, location);
}

export function expectSafeInteger(value: unknown, location: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    throw new CanonicalSchemaError('invalid_canonical', location, `expected a safe integer >= ${minimum}`);
  }
  return value as number;
}

export function expectBoolean(value: unknown, location: string): boolean {
  if (typeof value !== 'boolean') {
    throw new CanonicalSchemaError('invalid_canonical', location, 'expected a boolean');
  }
  return value;
}

export function expectEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  location: string,
): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      location,
      `expected one of ${allowed.map((item) => JSON.stringify(item)).join(', ')}`,
    );
  }
  return value as T;
}

export function expectIsoTimestamp(value: unknown, location: string): string {
  const timestamp = expectString(value, location);
  const canonicalUtc = /^(?!0000)\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/;
  const parsed = canonicalUtc.test(timestamp) ? Date.parse(timestamp) : Number.NaN;
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== timestamp) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      location,
      'expected a canonical UTC timestamp in YYYY-MM-DDTHH:mm:ss.sssZ form',
    );
  }
  return timestamp;
}

export function expectDecimalUint64(value: unknown, location: string): DecimalUint64 {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'expected a canonical uint64 decimal string');
  }
  if (BigInt(value) > UINT64_MAX) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'uint64 value is out of range');
  }
  return value;
}

export function expectStringArray(value: unknown, location: string, unique = false): string[] {
  if (!Array.isArray(value)) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'expected an array');
  }
  const result = value.map((item, index) => expectString(item, `${location}[${index}]`));
  if (unique && new Set(result).size !== result.length) {
    throw new CanonicalSchemaError('invalid_canonical', location, 'must not contain duplicates');
  }
  return result;
}

export function expectJsonValue(value: unknown, location: string): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isSafeInteger(value)) {
      throw new CanonicalSchemaError('invalid_canonical', location, 'numbers must be finite safe integers');
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => expectJsonValue(item, `${location}[${index}]`));
  }
  const record = expectRecord(value, location);
  const result = Object.create(null) as { [key: string]: JsonValue };
  for (const [key, item] of Object.entries(record)) {
    result[key] = expectJsonValue(item, `${location}.${key}`);
  }
  return result;
}

export function validateActorReference(value: unknown, location = 'actor'): ActorReference {
  const record = expectRecord(value, location);
  expectExactKeys(record, ['actorKind', 'principalId', 'bindingGeneration'], [], location);
  return {
    actorKind: expectEnum(record.actorKind, ACTOR_KINDS, `${location}.actorKind`),
    principalId: expectString(record.principalId, `${location}.principalId`),
    bindingGeneration: expectSafeInteger(record.bindingGeneration, `${location}.bindingGeneration`),
  };
}

export function validateOperationReference(value: unknown, location = 'operation'): OperationReference {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    ['operationId', 'goalId', 'allowedOperation', 'actor', 'expectedGoalRevision', 'ingressSeq', 'submittedAt'],
    [],
    location,
  );
  return {
    operationId: expectString(record.operationId, `${location}.operationId`),
    goalId: expectString(record.goalId, `${location}.goalId`),
    allowedOperation: expectEnum(record.allowedOperation, CONTROL_PLANE_OPERATIONS, `${location}.allowedOperation`),
    actor: validateActorReference(record.actor, `${location}.actor`),
    expectedGoalRevision: expectSafeInteger(record.expectedGoalRevision, `${location}.expectedGoalRevision`),
    ingressSeq:
      record.ingressSeq === null ? null : expectDecimalUint64(record.ingressSeq, `${location}.ingressSeq`),
    submittedAt: expectIsoTimestamp(record.submittedAt, `${location}.submittedAt`),
  };
}

export function validateActorContext(value: unknown, location = 'actorContext'): ActorContext {
  const record = expectRecord(value, location);
  expectExactKeys(
    record,
    [
      'actorKind',
      'principalId',
      'bindingGeneration',
      'goalId',
      'allowedOperation',
      'operationId',
      'issuer',
      'issuedAt',
      'expiresAt',
      'nonce',
      'attestation',
    ],
    [],
    location,
  );
  const actor = validateActorReference(
    {
      actorKind: record.actorKind,
      principalId: record.principalId,
      bindingGeneration: record.bindingGeneration,
    },
    location,
  );
  const issuedAt = expectIsoTimestamp(record.issuedAt, `${location}.issuedAt`);
  const expiresAt = expectIsoTimestamp(record.expiresAt, `${location}.expiresAt`);
  if (Date.parse(expiresAt) <= Date.parse(issuedAt)) {
    throw new CanonicalSchemaError('invalid_canonical', `${location}.expiresAt`, 'must be later than issuedAt');
  }
  return {
    ...actor,
    goalId: expectString(record.goalId, `${location}.goalId`),
    allowedOperation: expectEnum(record.allowedOperation, CONTROL_PLANE_OPERATIONS, `${location}.allowedOperation`),
    operationId: expectString(record.operationId, `${location}.operationId`),
    issuer: expectString(record.issuer, `${location}.issuer`),
    issuedAt,
    expiresAt,
    nonce: expectString(record.nonce, `${location}.nonce`),
    attestation: expectString(record.attestation, `${location}.attestation`),
  };
}

export function readCanonicalJsonFile<T>(filePath: string, validator: CanonicalValidator<T>): T | null {
  let descriptor: number | undefined;
  let raw: string;
  try {
    descriptor = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    const before = fs.fstatSync(descriptor, { bigint: true });
    if (!before.isFile()) {
      throw new CanonicalSchemaError('invalid_canonical', filePath, 'authoritative record is not a regular file');
    }
    const bytes = fs.readFileSync(descriptor);
    const after = fs.fstatSync(descriptor, { bigint: true });
    const current = fs.lstatSync(filePath, { bigint: true });
    if (
      !after.isFile() ||
      !current.isFile() ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      after.dev !== current.dev ||
      after.ino !== current.ino ||
      after.size !== current.size ||
      after.mtimeNs !== current.mtimeNs ||
      after.ctimeNs !== current.ctimeNs
    ) {
      throw new CanonicalSchemaError(
        'invalid_canonical',
        filePath,
        'authoritative record changed while it was being read',
      );
    }
    const comparison = Buffer.allocUnsafe(Math.min(bytes.length + 1, 64 * 1024));
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(descriptor, comparison, 0, Math.min(comparison.length, bytes.length - offset), offset);
      if (count === 0 || !bytes.subarray(offset, offset + count).equals(comparison.subarray(0, count))) {
        throw new CanonicalSchemaError(
          'invalid_canonical', filePath, 'authoritative record changed while it was being read',
        );
      }
      offset += count;
    }
    if (fs.readSync(descriptor, comparison, 0, 1, offset) !== 0) {
      throw new CanonicalSchemaError(
        'invalid_canonical', filePath, 'authoritative record changed while it was being read',
      );
    }
    raw = bytes.toString('utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new CanonicalSchemaError('invalid_canonical', filePath, 'authoritative record must not be a symbolic link');
    }
    throw error;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new CanonicalSchemaError(
      'invalid_canonical',
      filePath,
      `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return validator(parsed, filePath);
}

export type CanonicalJsonFile<T> = {
  filePath: string;
  record: T;
};

/**
 * Lists an authoritative canonical-record directory. Missing directories and
 * files that disappear after readdir are errors; bootstrap code must create
 * the directory explicitly before using this reader.
 */
export function listCanonicalJsonFiles<T>(
  directory: string,
  validator: CanonicalValidator<T>,
): CanonicalJsonFile<T>[] {
  return fs
    .readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => {
      const filePath = path.join(directory, name);
      const record = readCanonicalJsonFile(filePath, validator);
      if (record === null) {
        throw new CanonicalSchemaError(
          'invalid_canonical',
          filePath,
          'authoritative record disappeared while the directory was being read',
        );
      }
      return { filePath, record };
    });
}

const STORE_LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4));

type CanonicalStoreLockOwner = {
  schemaVersion: 1;
  kind: 'canonical_store_lock_owner';
  pid: number;
  token: string;
  acquiredAt: string;
};

function canonicalStoreLockOwnerIsLive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

type CanonicalStoreLockSnapshot = {
  inode: fs.Stats;
  owner: CanonicalStoreLockOwner;
};

function sameInode(left: fs.Stats, right: fs.Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function readCanonicalStoreLockSnapshot(lockPath: string): CanonicalStoreLockSnapshot {
  let descriptor: number | undefined;
  let value: unknown;
  let before: fs.Stats;
  try {
    descriptor = fs.openSync(
      lockPath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    before = fs.fstatSync(descriptor);
    if (!before.isFile()) throw new Error(`Canonical store lock owner is not a regular file: ${lockPath}`);
    value = JSON.parse(fs.readFileSync(descriptor, 'utf8')) as unknown;
    const after = fs.fstatSync(descriptor);
    const current = fs.lstatSync(lockPath);
    if (
      !after.isFile() ||
      !current.isFile() ||
      !sameInode(before, after) ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      !sameInode(after, current) ||
      after.size !== current.size ||
      after.mtimeMs !== current.mtimeMs ||
      after.ctimeMs !== current.ctimeMs
    ) {
      throw new Error(`Canonical store lock changed while being read: ${lockPath}`);
    }
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Canonical store lock owner is malformed: ${lockPath}`);
  }
  const owner = value as Partial<CanonicalStoreLockOwner>;
  if (
    Object.keys(value as Record<string, unknown>).sort().join('\u0000') !==
      ['acquiredAt', 'kind', 'pid', 'schemaVersion', 'token'].sort().join('\u0000') ||
    owner.schemaVersion !== 1 ||
    owner.kind !== 'canonical_store_lock_owner' ||
    !Number.isSafeInteger(owner.pid) ||
    (owner.pid as number) <= 0 ||
    typeof owner.token !== 'string' ||
    !/^[0-9a-f]{32}$/.test(owner.token) ||
    typeof owner.acquiredAt !== 'string' ||
    !Number.isFinite(Date.parse(owner.acquiredAt))
  ) {
    throw new Error(`Canonical store lock owner is malformed: ${lockPath}`);
  }
  return { inode: before, owner: owner as CanonicalStoreLockOwner };
}

function fsyncDirectory(directory: string): void {
  const descriptor = fs.openSync(directory, 'r');
  let failure: unknown;
  try {
    fs.fsyncSync(descriptor);
  } catch (error) {
    failure = error;
  }
  try {
    fs.closeSync(descriptor);
  } catch (cleanupError) {
    if (failure !== undefined) {
      throw new AggregateError([failure, cleanupError], `directory fsync failed for ${directory}`, {
        cause: failure,
      });
    }
    throw cleanupError;
  }
  if (failure !== undefined) throw failure;
}

type AcquiredCanonicalStoreLock = {
  inode: fs.Stats;
  ownerPath: string;
};

function createCanonicalStoreLockCandidate(
  lockPath: string,
  owner: CanonicalStoreLockOwner,
): AcquiredCanonicalStoreLock {
  const ownerPath = `${lockPath}.owner.${owner.token}`;
  const descriptor = fs.openSync(
    ownerPath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
    0o600,
  );
  let failure: unknown;
  try {
    fs.writeFileSync(descriptor, `${JSON.stringify(owner)}\n`, 'utf8');
    fs.fsyncSync(descriptor);
  } catch (error) {
    failure = error;
  }
  try {
    fs.closeSync(descriptor);
  } catch (cleanupError) {
    failure =
      failure === undefined
        ? cleanupError
        : new AggregateError(
            [failure, cleanupError],
            `canonical store lock owner creation failed for ${lockPath}, and descriptor cleanup also failed`,
            { cause: failure },
          );
  }
  if (failure !== undefined) {
    try {
      fs.unlinkSync(ownerPath);
    } catch (cleanupError) {
      throw new AggregateError(
        [failure, cleanupError],
        `canonical store lock owner creation failed for ${lockPath}, and owner cleanup also failed`,
        { cause: failure },
      );
    }
    throw failure;
  }
  fsyncDirectory(path.dirname(lockPath));
  return { inode: fs.lstatSync(ownerPath), ownerPath };
}

function acquireCanonicalStoreLockCandidate(
  lockPath: string,
  owner: CanonicalStoreLockOwner,
  candidate: AcquiredCanonicalStoreLock,
): AcquiredCanonicalStoreLock {
  fs.linkSync(candidate.ownerPath, lockPath);
  try {
    fsyncDirectory(path.dirname(lockPath));
    const acquired = readCanonicalStoreLockSnapshot(lockPath);
    if (!sameInode(acquired.inode, candidate.inode) || acquired.owner.token !== owner.token) {
      throw new Error(`Canonical store lock fence was lost while acquiring: ${lockPath}`);
    }
    return { inode: acquired.inode, ownerPath: candidate.ownerPath };
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    try {
      const published = fs.lstatSync(lockPath);
      if (!published.isFile() || !sameInode(published, candidate.inode)) {
        throw new Error(`Canonical store lock publication fence was lost: ${lockPath}`);
      }
      fs.unlinkSync(lockPath);
      fsyncDirectory(path.dirname(lockPath));
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError);
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [error, ...cleanupErrors],
        `canonical store lock publication failed for ${lockPath}, and cleanup also failed`,
        { cause: error },
      );
    }
    throw error;
  }
}

function cleanupCanonicalStoreLockCandidate(candidate: AcquiredCanonicalStoreLock): void {
  try {
    const current = fs.lstatSync(candidate.ownerPath);
    if (!sameInode(current, candidate.inode)) {
      throw new Error(`Canonical store lock owner fence was lost: ${candidate.ownerPath}`);
    }
    fs.unlinkSync(candidate.ownerPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function restoreCanonicalStoreLockClaim(
  staleOwnerPath: string,
  claimPath: string,
  stale: CanonicalStoreLockSnapshot,
): void {
  const claim = readCanonicalStoreLockSnapshot(claimPath);
  if (!sameInode(claim.inode, stale.inode) || claim.owner.token !== stale.owner.token) {
    throw new Error(`Canonical store lock reclaim fence was lost: ${claimPath}`);
  }
  try {
    fs.linkSync(claimPath, staleOwnerPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const restored = readCanonicalStoreLockSnapshot(staleOwnerPath);
    if (!sameInode(restored.inode, stale.inode) || restored.owner.token !== stale.owner.token) {
      throw new Error(`Canonical store lock restoration fence was lost: ${staleOwnerPath}`, { cause: error });
    }
  }
  fs.unlinkSync(claimPath);
}

function readCanonicalStoreLockContended(
  filePath: string,
  description: string,
): CanonicalStoreLockSnapshot | null {
  let observed: fs.Stats;
  try {
    observed = fs.lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }

  try {
    const snapshot = readCanonicalStoreLockSnapshot(filePath);
    if (!sameInode(snapshot.inode, observed)) return null;
    return snapshot;
  } catch {
    let current: fs.Stats;
    try {
      current = fs.lstatSync(filePath);
    } catch (statError) {
      if ((statError as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw statError;
    }
    if (!sameInode(current, observed)) return null;

    try {
      const snapshot = readCanonicalStoreLockSnapshot(filePath);
      if (!sameInode(snapshot.inode, observed)) return null;
      return snapshot;
    } catch (retryError) {
      try {
        current = fs.lstatSync(filePath);
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw statError;
      }
      if (!sameInode(current, observed)) return null;
      throw new Error(`Cannot verify ${description} ${filePath}`, {
        cause: retryError,
      });
    }
  }
}

function takeCanonicalStoreLockClaim(
  lockPath: string,
  owner: CanonicalStoreLockOwner,
  candidate: AcquiredCanonicalStoreLock,
  stale: CanonicalStoreLockSnapshot,
): boolean {
  const lockDirectory = path.dirname(lockPath);
  const staleOwnerPath = `${lockPath}.owner.${stale.owner.token}`;
  const claimPath = `${lockPath}.reclaim.${owner.token}`;
  try {
    const staleOwner = readCanonicalStoreLockContended(staleOwnerPath, 'canonical store lock stale owner');
    if (staleOwner !== null) {
      if (!sameInode(staleOwner.inode, stale.inode) || staleOwner.owner.token !== stale.owner.token) {
        throw new Error(`Canonical store lock owner fence changed while reclaiming ${lockPath}`);
      }
      fs.renameSync(staleOwnerPath, claimPath);
      return true;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const prefix = `${path.basename(lockPath)}.reclaim.`;
  const priorClaims: Array<{ path: string; token: string }> = [];
  for (const name of fs.readdirSync(lockDirectory)) {
    if (!name.startsWith(prefix)) continue;
    const token = name.slice(prefix.length);
    if (!/^[0-9a-f]{32}$/.test(token)) {
      throw new Error(`Canonical store lock reclaim candidate is malformed: ${path.join(lockDirectory, name)}`);
    }
    const priorPath = path.join(lockDirectory, name);
    try {
      const prior = readCanonicalStoreLockContended(priorPath, 'canonical store lock reclaim claim');
      if (prior === null) return false;
      const sameOwner = prior.owner.token === stale.owner.token;
      const sameOwnerInode = sameInode(prior.inode, stale.inode);
      if (sameOwner !== sameOwnerInode) {
        throw new Error(`Canonical store lock reclaim fence changed: ${priorPath}`);
      }
      const claimantPath = `${lockPath}.owner.${token}`;
      const claimant = readCanonicalStoreLockContended(claimantPath, 'canonical store lock reclaimer');
      if (claimant === null) return false;
      if (claimant.owner.token !== token) {
        throw new Error(`Canonical store lock reclaimer fence changed: ${claimantPath}`);
      }
      if (canonicalStoreLockOwnerIsLive(claimant.owner.pid)) return false;
      if (sameOwnerInode) priorClaims.push({ path: priorPath, token });
      // A different, internally consistent owner inode with a verified dead
      // claimant is historical evidence rather than an active current claim.
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  if (priorClaims.length > 1) {
    throw new Error(`Canonical store lock has multiple active reclaim claims: ${lockPath}`);
  }
  if (priorClaims.length === 1) {
    const priorClaim = priorClaims[0];
    try {
      fs.renameSync(priorClaim.path, claimPath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  const currentClaimExists = (): boolean => {
    for (const name of fs.readdirSync(lockDirectory)) {
      if (!name.startsWith(prefix)) continue;
      const token = name.slice(prefix.length);
      if (!/^[0-9a-f]{32}$/.test(token)) {
        throw new Error(`Canonical store lock reclaim candidate is malformed: ${path.join(lockDirectory, name)}`);
      }
      const candidatePath = path.join(lockDirectory, name);
      const claim = readCanonicalStoreLockContended(candidatePath, 'canonical store lock reclaim claim');
      if (claim === null) return true;
      const sameOwner = claim.owner.token === stale.owner.token;
      const sameOwnerInode = sameInode(claim.inode, stale.inode);
      if (sameOwner !== sameOwnerInode) {
        throw new Error(`Canonical store lock reclaim fence changed: ${candidatePath}`);
      }
      if (sameOwnerInode) return true;
    }
    return false;
  };

  // Older writers created the canonical lock directly, without its immutable
  // owner hardlink. Serialize recovery of that exact orphan through a separate
  // candidate-backed fence while leaving the canonical name continuously held.
  const orphanFencePath = `${lockPath}.orphan-reclaimer`;
  try {
    fs.linkSync(candidate.ownerPath, orphanFencePath);
    fsyncDirectory(lockDirectory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const incumbent = readCanonicalStoreLockSnapshot(orphanFencePath);
    if (canonicalStoreLockOwnerIsLive(incumbent.owner.pid)) return false;
    const displacedFencePath = `${orphanFencePath}.displaced.${owner.token}`;
    try {
      fs.renameSync(orphanFencePath, displacedFencePath);
    } catch (renameError) {
      if ((renameError as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw renameError;
    }
    const displaced = readCanonicalStoreLockSnapshot(displacedFencePath);
    if (
      !sameInode(displaced.inode, incumbent.inode) ||
      displaced.owner.token !== incumbent.owner.token ||
      canonicalStoreLockOwnerIsLive(displaced.owner.pid)
    ) {
      throw new Error(`Canonical store orphan-reclaimer fence changed: ${displacedFencePath}`);
    }
    fs.unlinkSync(displacedFencePath);
    fsyncDirectory(lockDirectory);
    return false;
  }

  const releaseFence = (): void => {
    const displacedFencePath = `${orphanFencePath}.release.${owner.token}`;
    fs.renameSync(orphanFencePath, displacedFencePath);
    const displaced = readCanonicalStoreLockSnapshot(displacedFencePath);
    if (!sameInode(displaced.inode, candidate.inode) || displaced.owner.token !== owner.token) {
      throw new Error(`Canonical store orphan-reclaimer fence was lost: ${displacedFencePath}`);
    }
    fs.unlinkSync(displacedFencePath);
    fsyncDirectory(lockDirectory);
  };

  try {
    const orphanFence = readCanonicalStoreLockSnapshot(orphanFencePath);
    const current = readCanonicalStoreLockSnapshot(lockPath);
    if (
      !sameInode(orphanFence.inode, candidate.inode) ||
      orphanFence.owner.token !== owner.token ||
      !sameInode(current.inode, stale.inode) ||
      current.owner.token !== stale.owner.token ||
      canonicalStoreLockOwnerIsLive(current.owner.pid) ||
      fs.existsSync(staleOwnerPath) ||
      currentClaimExists()
    ) {
      releaseFence();
      return false;
    }
    fs.linkSync(lockPath, claimPath);
    fsyncDirectory(lockDirectory);
    const claim = readCanonicalStoreLockSnapshot(claimPath);
    const fencedCurrent = readCanonicalStoreLockSnapshot(lockPath);
    if (
      !sameInode(claim.inode, stale.inode) ||
      claim.owner.token !== stale.owner.token ||
      !sameInode(fencedCurrent.inode, stale.inode) ||
      fencedCurrent.owner.token !== stale.owner.token
    ) {
      throw new Error(`Canonical store orphan reclaim fence changed: ${lockPath}`);
    }
    releaseFence();
    return true;
  } catch (error) {
    try {
      releaseFence();
    } catch (releaseError) {
      if ((releaseError as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new AggregateError(
          [error, releaseError],
          `canonical store orphan reclaim failed for ${lockPath}, and reclaimer release also failed`,
          { cause: error },
        );
      }
    }
    throw error;
  }
}

function reclaimCanonicalStoreLock(
  lockPath: string,
  owner: CanonicalStoreLockOwner,
  candidate: AcquiredCanonicalStoreLock,
  stale: CanonicalStoreLockSnapshot,
): AcquiredCanonicalStoreLock | null {
  const lockDirectory = path.dirname(lockPath);
  const staleOwnerPath = `${lockPath}.owner.${stale.owner.token}`;
  const claimPath = `${lockPath}.reclaim.${owner.token}`;
  if (!takeCanonicalStoreLockClaim(lockPath, owner, candidate, stale)) return null;

  let replacementInstalled = false;
  try {
    const claim = readCanonicalStoreLockSnapshot(claimPath);
    const current = readCanonicalStoreLockSnapshot(lockPath);
    if (
      !sameInode(claim.inode, stale.inode) ||
      claim.owner.token !== stale.owner.token ||
      !sameInode(current.inode, stale.inode) ||
      current.owner.token !== stale.owner.token ||
      canonicalStoreLockOwnerIsLive(current.owner.pid)
    ) {
      throw new Error(`Canonical store lock changed while reclaiming ${lockPath}`);
    }

    const replacementPath = `${lockPath}.candidate.${owner.token}`;
    fs.linkSync(candidate.ownerPath, replacementPath);
    try {
      const replacement = readCanonicalStoreLockSnapshot(replacementPath);
      const fencedCurrent = readCanonicalStoreLockSnapshot(lockPath);
      if (
        !sameInode(replacement.inode, candidate.inode) ||
        replacement.owner.token !== owner.token ||
        !sameInode(fencedCurrent.inode, stale.inode) ||
        fencedCurrent.owner.token !== stale.owner.token
      ) {
        throw new Error(`Canonical store lock fence changed before replacement: ${lockPath}`);
      }
      fs.renameSync(replacementPath, lockPath);
      replacementInstalled = true;
    } catch (error) {
      try {
        fs.unlinkSync(replacementPath);
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new AggregateError(
            [error, cleanupError],
            `canonical store lock replacement failed for ${lockPath}, and candidate cleanup also failed`,
            { cause: error },
          );
        }
      }
      throw error;
    }

    fsyncDirectory(lockDirectory);
    const acquired = readCanonicalStoreLockSnapshot(lockPath);
    if (!sameInode(acquired.inode, candidate.inode) || acquired.owner.token !== owner.token) {
      throw new Error(`Canonical store lock fence was lost after replacement: ${lockPath}`);
    }
    const claimed = readCanonicalStoreLockSnapshot(claimPath);
    if (!sameInode(claimed.inode, stale.inode) || claimed.owner.token !== stale.owner.token) {
      throw new Error(`Canonical store lock reclaim fence was lost before cleanup: ${claimPath}`);
    }
    fs.unlinkSync(claimPath);
    fsyncDirectory(lockDirectory);
    return { inode: acquired.inode, ownerPath: candidate.ownerPath };
  } catch (error) {
    if (replacementInstalled) {
      const acquired = { inode: candidate.inode, ownerPath: candidate.ownerPath };
      try {
        releaseCanonicalStoreLock(lockPath, owner, acquired);
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          `canonical store lock reclaim failed for ${lockPath}, and replacement cleanup also failed`,
          { cause: error },
        );
      }
      throw error;
    }
    try {
      restoreCanonicalStoreLockClaim(staleOwnerPath, claimPath, stale);
      fsyncDirectory(lockDirectory);
    } catch (restoreError) {
      throw new AggregateError(
        [error, restoreError],
        `canonical store lock reclaim failed for ${lockPath}, and restoration also failed`,
        { cause: error },
      );
    }
    throw error;
  }
}

function releaseCanonicalStoreLock(
  lockPath: string,
  owner: CanonicalStoreLockOwner,
  acquired: AcquiredCanonicalStoreLock,
): void {
  const current = readCanonicalStoreLockSnapshot(lockPath);
  const ownerInode = readCanonicalStoreLockSnapshot(acquired.ownerPath);
  if (
    !sameInode(current.inode, acquired.inode) ||
    current.owner.token !== owner.token ||
    !sameInode(ownerInode.inode, acquired.inode) ||
    ownerInode.owner.token !== owner.token
  ) {
    throw new Error(`Canonical store lock fence was lost: ${lockPath}`);
  }
  fs.unlinkSync(lockPath);
  fsyncDirectory(path.dirname(lockPath));
  const remainingOwner = readCanonicalStoreLockSnapshot(acquired.ownerPath);
  if (!sameInode(remainingOwner.inode, acquired.inode) || remainingOwner.owner.token !== owner.token) {
    throw new Error(`Canonical store lock owner fence was lost: ${acquired.ownerPath}`);
  }
  fs.unlinkSync(acquired.ownerPath);
  fsyncDirectory(path.dirname(lockPath));
}


/** Serializes a complete canonical-store read/check/commit transaction. */
export function withCanonicalStoreLock<T>(
  lockPath: string,
  action: () => T,
  timeoutMs = 5_000,
): T {
  const lockDirectory = path.dirname(lockPath);
  fs.mkdirSync(lockDirectory, { recursive: true });
  const owner: CanonicalStoreLockOwner = {
    schemaVersion: 1,
    kind: 'canonical_store_lock_owner',
    pid: process.pid,
    token: randomUUID().replaceAll('-', ''),
    acquiredAt: new Date().toISOString(),
  };
  const deadline = Date.now() + timeoutMs;
  const candidate = createCanonicalStoreLockCandidate(lockPath, owner);
  let acquired: AcquiredCanonicalStoreLock | undefined;

  try {
    while (acquired === undefined) {
      try {
        acquired = acquireCanonicalStoreLockCandidate(lockPath, owner, candidate);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }

      let existing: CanonicalStoreLockSnapshot | null;
      try {
        existing = readCanonicalStoreLockContended(lockPath, 'canonical store lock');
      } catch (error) {
        throw new Error(`Cannot safely recover canonical store lock ${lockPath}: ${String(error)}`, {
          cause: error,
        });
      }
      if (existing === null) continue;
      if (canonicalStoreLockOwnerIsLive(existing.owner.pid)) {
        if (Date.now() >= deadline) {
          throw new Error(`Canonical store lock ${lockPath} is held by live owner pid ${existing.owner.pid}`);
        }
        Atomics.wait(STORE_LOCK_SLEEP, 0, 0, Math.min(10, Math.max(1, deadline - Date.now())));
        continue;
      }

      acquired = reclaimCanonicalStoreLock(lockPath, owner, candidate, existing) ?? undefined;
      if (acquired === undefined) {
        if (Date.now() >= deadline) {
          throw new Error(`Canonical store lock ${lockPath} could not be safely reclaimed`);
        }
        Atomics.wait(STORE_LOCK_SLEEP, 0, 0, Math.min(10, Math.max(1, deadline - Date.now())));
      }
    }
  } catch (error) {
    try {
      cleanupCanonicalStoreLockCandidate(candidate);
      fsyncDirectory(lockDirectory);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `canonical store lock acquisition failed for ${lockPath}, and candidate cleanup also failed`,
        { cause: error },
      );
    }
    throw error;
  }

  let result: T;
  try {
    result = action();
  } catch (error) {
    try {
      releaseCanonicalStoreLock(lockPath, owner, acquired);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `canonical store transaction failed for ${lockPath}`, {
        cause: error,
      });
    }
    throw error;
  }
  releaseCanonicalStoreLock(lockPath, owner, acquired);
  return result;
}

export function writeCanonicalJsonFileAtomic<T>(
  filePath: string,
  value: T,
  validator: CanonicalValidator<T>,
): void {
  const validated = validator(value, filePath);
  expectJsonValue(validated, filePath);
  const parent = path.dirname(filePath);
  fs.mkdirSync(parent, { recursive: true });
  const temporaryPath = path.join(parent, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  const serialized = `${JSON.stringify(validated, null, 2)}\n`;

  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(temporaryPath, 'wx', 0o600);
    fs.writeFileSync(descriptor, serialized, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporaryPath, filePath);
    const directoryDescriptor = fs.openSync(parent, 'r');
    let directoryFailure: unknown;
    try {
      fs.fsyncSync(directoryDescriptor);
    } catch (error) {
      directoryFailure = error;
    }
    try {
      fs.closeSync(directoryDescriptor);
    } catch (cleanupError) {
      if (directoryFailure !== undefined) {
        throw new AggregateError(
          [directoryFailure, cleanupError],
          `directory fsync failed for ${parent}, and descriptor cleanup also failed`,
          { cause: directoryFailure },
        );
      }
      throw cleanupError;
    }
    if (directoryFailure !== undefined) throw directoryFailure;
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    if (descriptor !== undefined) {
      try {
        fs.closeSync(descriptor);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    try {
      fs.unlinkSync(temporaryPath);
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') cleanupErrors.push(cleanupError);
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [error, ...cleanupErrors],
        `atomic write failed for ${filePath}, and cleanup also failed`,
        { cause: error },
      );
    }
    throw error;
  }
}
