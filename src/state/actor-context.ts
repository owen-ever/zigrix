import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import {
  ACTOR_KINDS,
  type ActorContext,
  type ActorKind,
  type ControlPlaneOperation,
  validateActorContext,
} from './control-plane-schema.js';

export const MAX_ACTOR_LEDGER_BYTES = 64 * 1024 * 1024;
const BROKER_FRAME_HEADER_BYTES = 8;
const ACTOR_BROKER_MAX_OUTPUT_BYTES = 65_536;
const BROKER_ENVIRONMENT = Object.freeze({
  LANG: 'C',
  LC_ALL: 'C',
  TZ: 'UTC',
  NODE_ENV: 'production',
});

function brokerInputFrame(payload: Buffer): Buffer {
  const header = Buffer.alloc(BROKER_FRAME_HEADER_BYTES);
  header.writeBigUInt64BE(BigInt(payload.length));
  return Buffer.concat([header, payload]);
}

function brokerOutputFrame(output: Buffer): Buffer {
  if (output.length < BROKER_FRAME_HEADER_BYTES) {
    throw new Error('Descriptor broker returned a truncated frame');
  }
  const size = output.readBigUInt64BE(0);
  if (size > BigInt(ACTOR_BROKER_MAX_OUTPUT_BYTES - BROKER_FRAME_HEADER_BYTES)) {
    throw new Error('Descriptor broker returned an oversized frame');
  }
  const expected = BROKER_FRAME_HEADER_BYTES + Number(size);
  if (output.length !== expected) {
    throw new Error('Descriptor broker returned an invalid frame length');
  }
  return output.subarray(BROKER_FRAME_HEADER_BYTES);
}

function combineFailures(
  primary: unknown,
  secondary: readonly unknown[],
  message: string,
): unknown {
  if (primary === undefined) {
    if (secondary.length === 0) return undefined;
    if (secondary.length === 1) return secondary[0];
    return new AggregateError(secondary, message, { cause: secondary[0] });
  }
  if (secondary.length === 0) return primary;
  if (primary instanceof AggregateError && primary.cause !== undefined) {
    return new AggregateError([...primary.errors, ...secondary], message, { cause: primary.cause });
  }
  return new AggregateError([primary, ...secondary], message, { cause: primary });
}
const OBSERVATION_OPERATIONS = new Set<ControlPlaneOperation>([
  'record_observation',
  'record_heartbeat',
  'record_terminal_result',
  'acknowledge_effect',
]);

export type ActorContextErrorCode =
  | 'actor_context_invalid'
  | 'actor_issuer_untrusted'
  | 'actor_signature_invalid'
  | 'actor_not_yet_valid'
  | 'actor_expired'
  | 'actor_scope_mismatch'
  | 'actor_generation_revoked'
  | 'actor_replay'
  | 'actor_capability_denied'
  | 'actor_ledger_busy'
  | 'actor_ledger_corrupt';

export class ActorContextError extends Error {
  constructor(
    readonly code: ActorContextErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ActorContextError';
  }
}

export type FencedFileLockOwner = {
  schemaVersion: 1;
  kind: 'fenced_file_lock_owner';
  pid: number;
  processIdentity: string;
  token: string;
  acquiredAt: string;
  leaseExpiresAt: string | null;
};

export type FencedFileLockOptions = {
  now: () => Date;
  leaseMs?: number;
  onAcquired?: (assertOwned: () => void) => void;
  recoverySafe: () => boolean;
  busyError: (message: string) => Error;
  unsafeRecoveryError: (message: string) => Error;
};

export type TrustedIssuer = {
  secret: string | Buffer;
  allowedActorKinds: readonly ActorKind[];
};

export type ActorContextAuthorityOptions = {
  issuers: Readonly<Record<string, TrustedIssuer>>;
  nonceLedgerFile: string;
  authorityFloorFile: string;
  now?: () => Date;
  nonceFactory?: () => string;
  maximumTtlMs?: number;
};

export type IssueActorContextInput = {
  issuer: string;
  actorKind: ActorKind;
  principalId: string;
  bindingGeneration: number;
  goalId: string;
  allowedOperation: ControlPlaneOperation;
  operationId: string;
  ttlMs: number;
};

type CleanupVerificationOperation = Extract<
  ControlPlaneOperation,
  'authorize_cleanup' | 'complete_cleanup'
>;

type VerifyActorContextScopeBase = {
  goalId: string;
  operationId: string;
  currentBindingGeneration: number;
  requestHash: string;
  allowOperationReplay?: boolean;
};

export type VerifyActorContextScope =
  | (VerifyActorContextScopeBase & {
      allowedOperation: CleanupVerificationOperation;
      expectedPrincipalId: string;
    })
  | (VerifyActorContextScopeBase & {
      allowedOperation: Exclude<ControlPlaneOperation, CleanupVerificationOperation>;
      expectedPrincipalId?: string;
    });

export type VerifiedActorContext = {
  context: ActorContext;
  replayed: boolean;
  attestationDigest: string;
};

type NonceUse = {
  operationId: string;
  goalId: string;
  attestationDigest: string;
  requestHash: string;
  consumedAt: string;
};

type NonceLedger = {
  schemaVersion: 1;
  kind: 'actor_nonce_ledger';
  ledgerId: string;
  nonces: Record<string, NonceUse>;
  minimumGenerations: Record<string, number>;
};

type FileIdentity = {
  dev: string;
  ino: string;
  generation?: string;
};

type LedgerInitializationMarker = {
  schemaVersion: 1;
  kind: 'actor_nonce_ledger_initialized';
  authorityId: string;
  ledgerId: string;
  committedHead: number;
  parentIdentity: FileIdentity;
  markerIdentity: FileIdentity;
  ledgerIdentity: FileIdentity;
  ledgerHash: string;
  pendingLedgerHead: number | null;
  pendingLedgerHash: string | null;
};

type LedgerAuthorityAnchor = {
  schemaVersion: 1;
  kind: 'actor_nonce_ledger_authority_anchor';
  authorityId: string;
  ledgerId: string;
  committedHead: number;
  ledgerHash: string;
  anchorIdentity: FileIdentity;
  anchorParentIdentity: FileIdentity;
};
/**
 * The recovery floor is a fourth local-file authority domain. Its exact boundary is
 * the canonical recovery-domain directory and generation of this append-only file:
 * neither is any of the ledger, initialization marker, or authority-anchor
 * files. Recovery is safe only while that directory and floor, INCLUDING their
 * generation xattrs, are excluded from restoration of those three files.
 * Inodes AND birth timestamps can be reused. Creation-only random xattrs bind
 * both boundary identities without depending on allocator or clock resolution.
 * Every persistent authority file and its direct parent carry these generations.
 * Legacy dev/ino-only identities cannot be authenticated across replacement:
 * they fail closed, never acquire a generation on read. Authenticated pending
 * old/new-head recovery still updates the original objects in place.
 */
type LedgerAuthorityFloorRecord = {
  schemaVersion: 1;
  kind: 'actor_nonce_ledger_authority_floor';
  ledgerPathDigest: string;
  authorityId: string;
  ledgerId: string;
  committedHead: number;
  ledgerHash: string;
  floorIdentity: FileIdentity;
  floorParentIdentity: FileIdentity;
  previousRecordHash: string | null;
};

type LedgerAuthorityFloor = {
  identity: FileIdentity;
  parentIdentity: FileIdentity;
  records: readonly LedgerAuthorityFloorRecord[];
  latest: LedgerAuthorityFloorRecord;
};

type InitializedLedgerIdentity = Pick<
  LedgerInitializationMarker,
  | 'authorityId'
  | 'ledgerId'
  | 'committedHead'
  | 'ledgerHash'
  | 'parentIdentity'
  | 'markerIdentity'
  | 'ledgerIdentity'
> & {
  anchorIdentity: FileIdentity;
  anchorParentIdentity: FileIdentity;
  floorIdentity: FileIdentity;
  floorParentIdentity: FileIdentity;
};

type LedgerSnapshot = {
  ledger: NonceLedger;
  marker: LedgerInitializationMarker;
  anchor: LedgerAuthorityAnchor;
  floor: LedgerAuthorityFloor;
};

type IsolatedFile = {
  contents: Buffer;
  identity: FileIdentity;
};

function contextSigningPayload(
  authorityId: string,
  context: Omit<ActorContext, 'attestation'>,
): string {
  return JSON.stringify({
    domain: 'zigrix.actor-context.attestation.v1',
    authorityId,
    actorKind: context.actorKind,
    principalId: context.principalId,
    bindingGeneration: context.bindingGeneration,
    goalId: context.goalId,
    allowedOperation: context.allowedOperation,
    operationId: context.operationId,
    issuer: context.issuer,
    issuedAt: context.issuedAt,
    expiresAt: context.expiresAt,
    nonce: context.nonce,
  });
}

function bindingKey(goalId: string, actorKind: ActorKind, principalId: string): string {
  if (
    goalId.length === 0 ||
    principalId.length === 0 ||
    goalId.includes('\u0000') ||
    principalId.includes('\u0000')
  ) {
    throw new ActorContextError('actor_context_invalid', 'Actor binding identifiers are invalid');
  }
  return `${goalId}\u0000${actorKind}\u0000${principalId}`;
}

function fileIdentity(stat: fs.BigIntStats): FileIdentity {
  return { dev: stat.dev.toString(), ino: stat.ino.toString() };
}

function sameFileIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function trustedPlatformRootAlias(component: string): string | null {
  if (process.platform !== 'darwin' || path.dirname(component) !== path.parse(component).root)
    return null;
  const target = fs.realpathSync.native(component);
  return target === path.join('/private', path.basename(component)) ? target : null;
}

function assertNoSymlinkHierarchy(target: string, includeLeaf: boolean): void {
  const resolved = includeLeaf ? path.resolve(target) : path.dirname(path.resolve(target));
  const parsed = path.parse(resolved);
  let current = parsed.root;
  for (const part of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const entry = fs.lstatSync(current);
    if (entry.isSymbolicLink()) {
      if (trustedPlatformRootAlias(current) !== null) continue;
      throw new Error(`Actor ledger hierarchy contains a symbolic link: ${current}`);
    }
    if (current !== resolved && !entry.isDirectory()) {
      throw new Error(`Actor ledger hierarchy contains a non-directory component: ${current}`);
    }
  }
}

const DESCRIPTOR_BROKER = String.raw`
import errno,json,os,sys
limit=int(sys.argv[1]); output_limit=int(sys.argv[2]); op,name=sys.argv[3],sys.argv[4]
def read_frame():
 header=sys.stdin.buffer.read(8)
 if len(header)!=8: raise RuntimeError("truncated actor broker input frame")
 size=int.from_bytes(header,"big")
 if size>limit: raise RuntimeError("actor broker input exceeds canonical record limit")
 payload=sys.stdin.buffer.read(size)
 if len(payload)!=size or sys.stdin.buffer.read(1): raise RuntimeError("invalid actor broker input frame")
 return payload
def write_frame(payload):
 if len(payload)>output_limit: raise RuntimeError("actor broker output exceeds fixed limit")
 sys.stdout.buffer.write(len(payload).to_bytes(8,"big")); sys.stdout.buffer.write(payload)
parent=os.fstat(3)
saved=os.open(".",os.O_RDONLY)
try:
 os.fchdir(3)
 cwd=os.stat(".")
 if cwd.st_dev != parent.st_dev or cwd.st_ino != parent.st_ino:
  raise RuntimeError("descriptor cwd identity mismatch")
 if op == "mkdirs":
  current=3
  try:
   for part in json.loads(name):
    if not isinstance(part,str) or not part or part in (".","..") or "/" in part:
     raise RuntimeError("invalid descriptor hierarchy component")
    try: os.mkdir(part,dir_fd=current)
    except FileExistsError: pass
    try: child=os.open(part,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=current)
    except OSError as error:
     if error.errno not in (errno.ENOTDIR,errno.ELOOP): raise
     print(type(error).__name__+": "+str(error),file=sys.stderr)
     raise SystemExit(78)
    previous=current; current=child
    if previous != 3: os.close(previous)
   st=os.fstat(current)
  finally:
   if current != 3: os.close(current)
  write_frame(json.dumps({"dev":str(st.st_dev),"ino":str(st.st_ino)},separators=(",",":")).encode())
 elif op == "create":
  fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
  st=os.fstat(fd); os.close(fd)
  write_frame(json.dumps({"dev":str(st.st_dev),"ino":str(st.st_ino)},separators=(",",":")).encode())
 elif op == "atomic":
  temporary=sys.argv[5]
  contents=read_frame()
  fd=os.open(temporary,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
  try:
   view=memoryview(contents)
   while view:
    written=os.write(fd,view)
    view=view[written:]
   os.fsync(fd)
  finally:
   os.close(fd)
  os.rename(temporary,name); os.fsync(3)
  write_frame(b'{"written":true}')
 elif op == "unlink":
  try: os.unlink(name); removed=True
  except FileNotFoundError: removed=False
  os.fsync(3); write_frame(json.dumps({"removed":removed},separators=(",",":")).encode())
 else:
  raise RuntimeError("unknown descriptor operation")
finally:
 os.fchdir(saved)
 restored=os.stat(".")
 expected=os.fstat(saved)
 if restored.st_dev != expected.st_dev or restored.st_ino != expected.st_ino:
  raise RuntimeError("descriptor broker cwd restoration failed")
 os.close(saved)
`;

function descriptorAlias(descriptor: number): string | null {
  return process.platform !== 'darwin' && fs.existsSync('/proc/self/fd')
    ? `/proc/self/fd/${descriptor}`
    : null;
}

function descriptorBroker(
  descriptor: number,
  operation: 'mkdirs' | 'create' | 'atomic' | 'unlink',
  name: string,
  temporaryName?: string,
  contents?: Buffer,
): FileIdentity | null {
  const input = contents ?? Buffer.alloc(0);
  if (input.length > MAX_ACTOR_LEDGER_BYTES) {
    throw new ActorContextError(
      'actor_ledger_corrupt',
      `Actor durable record exceeds the ${MAX_ACTOR_LEDGER_BYTES}-byte canonical limit`,
    );
  }
  let output: Buffer;
  try {
    output = execFileSync(
      '/usr/bin/python3',
      [
        '-I',
        '-c',
        DESCRIPTOR_BROKER,
        String(MAX_ACTOR_LEDGER_BYTES),
        String(ACTOR_BROKER_MAX_OUTPUT_BYTES - BROKER_FRAME_HEADER_BYTES),
        operation,
        name,
        ...(temporaryName === undefined ? [] : [temporaryName]),
      ],
      {
        env: BROKER_ENVIRONMENT,
        input: brokerInputFrame(input),
        maxBuffer: ACTOR_BROKER_MAX_OUTPUT_BYTES,
        stdio: ['pipe', 'pipe', 'pipe', descriptor],
      },
    );
  } catch (error) {
    const unsafeHierarchy =
      operation === 'mkdirs' && error instanceof Error && 'status' in error && error.status === 78;
    const primary =
      error instanceof ActorContextError
        ? error
        : Object.assign(
            new ActorContextError(
              'actor_ledger_corrupt',
              unsafeHierarchy
                ? `Actor ledger hierarchy contains a symbolic-link or non-directory component: ${name}`
                : `Descriptor broker ${operation} failed: ${String(error)}`,
            ),
            { cause: error },
          );
    if (operation !== 'atomic' || temporaryName === undefined) throw primary;
    try {
      descriptorBroker(descriptor, 'unlink', temporaryName);
    } catch (cleanupError) {
      throw new AggregateError(
        [primary, cleanupError],
        'Descriptor broker publication and temporary cleanup failed',
        { cause: primary },
      );
    }
    throw primary;
  }
  const parsed = JSON.parse(brokerOutputFrame(output).toString('utf8')) as Record<string, unknown>;
  if (operation === 'atomic') {
    if (parsed.written !== true) throw new Error('Descriptor broker did not confirm publication');
    return null;
  }
  if (operation === 'unlink') {
    if (typeof parsed.removed !== 'boolean') {
      throw new Error('Descriptor broker did not confirm temporary cleanup');
    }
    return null;
  }
  if (
    typeof parsed.dev !== 'string' ||
    typeof parsed.ino !== 'string' ||
    !/^[0-9]+$/.test(parsed.dev) ||
    !/^[0-9]+$/.test(parsed.ino)
  ) {
    throw new Error('Descriptor broker returned an invalid file identity');
  }
  return { dev: parsed.dev, ino: parsed.ino };
}

function ensureCanonicalParent(filePath: string): FileIdentity {
  const parent = path.dirname(path.resolve(filePath));
  const parsed = path.parse(parent);
  let current = parsed.root;
  let currentDescriptor = fs.openSync(
    current,
    fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0),
  );
  const openDescriptors = new Set<number>([currentDescriptor]);
  let result: FileIdentity | undefined;
  let failure: unknown;
  try {
    let parts = parent.slice(parsed.root.length).split(path.sep).filter(Boolean);
    if (descriptorAlias(currentDescriptor) === null) {
      // Darwin cannot traverse fd/child. Walk the entire hierarchy in one
      // isolated broker, retaining openat/O_NOFOLLOW checks for every component.
      const first = parts[0] === undefined ? null : path.join(parsed.root, parts[0]);
      if (first !== null && fs.existsSync(first) && fs.lstatSync(first).isSymbolicLink()) {
        const trustedAlias = trustedPlatformRootAlias(first);
        if (trustedAlias === null)
          throw new Error(`Actor ledger hierarchy contains a symbolic-link component: ${first}`);
        parts = [
          ...trustedAlias.slice(parsed.root.length).split(path.sep).filter(Boolean),
          ...parts.slice(1),
        ];
      }
      const expectedParent = descriptorBroker(currentDescriptor, 'mkdirs', JSON.stringify(parts));
      const descriptor = fs.openSync(
        parent,
        fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
      );
      openDescriptors.add(descriptor);
      result = fileIdentity(fs.fstatSync(descriptor, { bigint: true }));
      if (expectedParent === null || !sameFileIdentity(expectedParent, result)) {
        throw new Error(`Actor ledger hierarchy changed while opening ${parent}`);
      }
    } else {
      for (const part of parts) {
        const alias = descriptorAlias(currentDescriptor)!;
        const nextCurrent = path.join(current, part);
        let childDescriptor: number;
        const childViaDescriptor = path.join(alias, part);
        const openChild = (): number => {
          try {
            return fs.openSync(
              childViaDescriptor,
              fs.constants.O_RDONLY |
                (fs.constants.O_DIRECTORY ?? 0) |
                (fs.constants.O_NOFOLLOW ?? 0),
            );
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'ENOTDIR' || code === 'ELOOP') {
              throw new Error(
                `Actor ledger hierarchy contains a symbolic-link or non-directory component: ${nextCurrent}`,
                { cause: error },
              );
            }
            throw error;
          }
        };
        try {
          childDescriptor = openChild();
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
          try {
            fs.mkdirSync(childViaDescriptor);
          } catch (mkdirError) {
            if (
              !(mkdirError instanceof Error && 'code' in mkdirError && mkdirError.code === 'EEXIST')
            ) {
              throw mkdirError;
            }
          }
          childDescriptor = openChild();
        }
        openDescriptors.add(childDescriptor);
        const childStat = fs.fstatSync(childDescriptor, { bigint: true });
        if (!childStat.isDirectory()) {
          throw new Error(
            `Actor ledger hierarchy contains a non-directory component: ${path.join(current, part)}`,
          );
        }
        openDescriptors.delete(currentDescriptor);
        fs.closeSync(currentDescriptor);
        currentDescriptor = childDescriptor;
        current = nextCurrent;
      }
      result = fileIdentity(fs.fstatSync(currentDescriptor, { bigint: true }));
    }
  } catch (error) {
    failure = error;
  }
  const cleanupFailures: unknown[] = [];
  for (const descriptor of openDescriptors) {
    try {
      fs.closeSync(descriptor);
    } catch (cleanupError) {
      cleanupFailures.push(cleanupError);
    }
  }
  failure = combineFailures(
    failure,
    cleanupFailures,
    `Actor ledger parent inspection and descriptor cleanup failed for ${parent}`,
  );
  if (failure !== undefined) throw failure;
  return result as FileIdentity;
}
function openCanonicalParentDescriptor(filePath: string, expectedIdentity?: FileIdentity): number {
  const expected = expectedIdentity ?? ensureCanonicalParent(filePath);
  const parent = path.dirname(path.resolve(filePath));
  const descriptor = fs.openSync(
    parent,
    fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
  );
  let failure: unknown;
  try {
    const actual = fileIdentity(fs.fstatSync(descriptor, { bigint: true }));
    if (!sameFileIdentity(expected, actual)) {
      throw new Error(`Actor ledger parent changed while opening ${parent}`);
    }
  } catch (error) {
    failure = error;
  }
  if (failure === undefined) return descriptor;
  const cleanupFailures: unknown[] = [];
  try {
    fs.closeSync(descriptor);
  } catch (cleanupError) {
    cleanupFailures.push(cleanupError);
  }
  failure = combineFailures(
    failure,
    cleanupFailures,
    `Actor ledger parent validation and descriptor cleanup failed for ${parent}`,
  );
  throw failure;
}

function createIsolatedFileAtParent(filePath: string, expectedIdentity?: FileIdentity): number {
  const parentDescriptor = openCanonicalParentDescriptor(filePath, expectedIdentity);
  let descriptor: number | undefined;
  let failure: unknown;
  try {
    const alias = descriptorAlias(parentDescriptor);
    if (alias !== null) {
      descriptor = fs.openSync(
        path.join(alias, path.basename(filePath)),
        fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          (fs.constants.O_NOFOLLOW ?? 0),
        0o600,
      );
    } else {
      const expectedFile = descriptorBroker(parentDescriptor, 'create', path.basename(filePath));
      descriptor = fs.openSync(filePath, fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const actualFile = fileIdentity(fs.fstatSync(descriptor, { bigint: true }));
      if (expectedFile === null || !sameFileIdentity(expectedFile, actualFile)) {
        throw new Error(`${filePath} changed after descriptor-relative creation`);
      }
    }
  } catch (error) {
    failure = error;
  }
  const cleanupFailures: unknown[] = [];
  let descriptorCleanupAttempted = false;
  if (failure !== undefined && descriptor !== undefined) {
    descriptorCleanupAttempted = true;
    try {
      fs.closeSync(descriptor);
    } catch (cleanupError) {
      cleanupFailures.push(cleanupError);
    }
  }
  try {
    fs.closeSync(parentDescriptor);
  } catch (cleanupError) {
    cleanupFailures.push(cleanupError);
  }
  failure = combineFailures(
    failure,
    cleanupFailures,
    `Actor isolated-file creation and descriptor cleanup failed for ${filePath}`,
  );
  if (failure !== undefined) {
    if (descriptor !== undefined && !descriptorCleanupAttempted) {
      try {
        fs.closeSync(descriptor);
      } catch (cleanupError) {
        failure = combineFailures(
          failure,
          [cleanupError],
          `Actor isolated-file creation and descriptor cleanup failed for ${filePath}`,
        );
      }
    }
    throw failure;
  }
  return descriptor as number;
}

function readIsolatedFile(
  filePath: string,
  inspectGeneration?: (descriptor: number, contents: Buffer, identity: FileIdentity) => string,
): IsolatedFile {
  assertNoSymlinkHierarchy(filePath, false);
  const entry = fs.lstatSync(filePath, { bigint: true });
  if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1n) {
    throw new Error(`${filePath} is not an isolated regular file`);
  }
  const descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  let result: IsolatedFile | undefined;
  let failure: unknown;
  try {
    const descriptorStat = fs.fstatSync(descriptor, { bigint: true });
    if (
      !descriptorStat.isFile() ||
      descriptorStat.nlink !== 1n ||
      !sameFileIdentity(fileIdentity(entry), fileIdentity(descriptorStat))
    ) {
      throw new Error(`${filePath} changed while it was opened`);
    }
    if (descriptorStat.size > BigInt(MAX_ACTOR_LEDGER_BYTES)) {
      throw new ActorContextError(
        'actor_ledger_corrupt',
        `Actor durable record exceeds the ${MAX_ACTOR_LEDGER_BYTES}-byte canonical limit`,
      );
    }
    const contents = fs.readFileSync(descriptor);
    const observed = fs.lstatSync(filePath, { bigint: true });
    if (!sameFileIdentity(fileIdentity(descriptorStat), fileIdentity(observed))) {
      throw new Error(`${filePath} was replaced while it was read`);
    }
    const generation = inspectGeneration?.(descriptor, contents, fileIdentity(descriptorStat));
    if (inspectGeneration !== undefined) {
      const afterInspection = fs.lstatSync(filePath, { bigint: true });
      if (!sameFileIdentity(fileIdentity(descriptorStat), fileIdentity(afterInspection))) {
        throw new Error(`${filePath} was replaced while its generation was inspected`);
      }
    }
    result = {
      contents,
      identity:
        generation === undefined
          ? fileIdentity(descriptorStat)
          : { ...fileIdentity(descriptorStat), generation },
    };
  } catch (error) {
    failure = error;
  }
  const cleanupFailures: unknown[] = [];
  try {
    fs.closeSync(descriptor);
  } catch (cleanupError) {
    cleanupFailures.push(cleanupError);
  }
  failure = combineFailures(
    failure,
    cleanupFailures,
    `Actor isolated-file read and descriptor cleanup failed for ${filePath}`,
  );
  if (failure !== undefined) throw failure;
  return result as IsolatedFile;
}

function withGeneratedAuthorityFile(
  filePath: string,
  identity: FileIdentity,
  parentIdentity: FileIdentity,
  flags: number,
  action: (descriptor: number, parentDescriptor: number) => void,
): void {
  assertNoSymlinkHierarchy(filePath, false);
  const parentDescriptor = openCanonicalParentDescriptor(filePath, parentIdentity);
  let descriptor: number | undefined;
  let failure: unknown;
  try {
    const entry = fs.lstatSync(filePath, { bigint: true });
    descriptor = fs.openSync(filePath, flags | (fs.constants.O_NOFOLLOW ?? 0));
    const opened = fs.fstatSync(descriptor, { bigint: true });
    if (
      !entry.isFile() ||
      entry.isSymbolicLink() ||
      entry.nlink !== 1n ||
      !opened.isFile() ||
      opened.nlink !== 1n ||
      !sameFileIdentity(fileIdentity(entry), identity) ||
      !sameFileIdentity(fileIdentity(opened), identity)
    ) {
      throw new ActorContextError(
        'actor_ledger_corrupt',
        `${filePath} identity changed before write`,
      );
    }
    const assertGenerations = (): void => {
      const [generation, parentGeneration] = fileGenerations([descriptor!, parentDescriptor]);
      if (generation !== identity.generation || parentGeneration !== parentIdentity.generation) {
        throw new ActorContextError(
          'actor_ledger_corrupt',
          `${filePath} authority generation changed during write`,
        );
      }
    };
    assertGenerations();
    action(descriptor, parentDescriptor);
    assertGenerations();
    // Keep both descriptors until the named postconditions have been checked:
    // closing first would allow allocation identity reuse in that final gap.
    const observed = fs.lstatSync(filePath, { bigint: true });
    const observedParent = fs.lstatSync(path.dirname(filePath), { bigint: true });
    if (
      !observed.isFile() ||
      observed.isSymbolicLink() ||
      observed.nlink !== 1n ||
      !sameFileIdentity(fileIdentity(observed), identity) ||
      !observedParent.isDirectory() ||
      !sameFileIdentity(fileIdentity(observedParent), parentIdentity)
    ) {
      throw new ActorContextError(
        'actor_ledger_corrupt',
        `${filePath} was replaced while it was written`,
      );
    }
  } catch (error) {
    failure = error;
  }
  const cleanupFailures: unknown[] = [];
  for (const open of [descriptor, parentDescriptor]) {
    if (open === undefined) continue;
    try {
      fs.closeSync(open);
    } catch (error) {
      cleanupFailures.push(error);
    }
  }
  failure = combineFailures(
    failure,
    cleanupFailures,
    `Actor authority update and descriptor cleanup failed for ${filePath}`,
  );
  if (failure !== undefined) throw failure;
}

function writeIsolatedFile(
  filePath: string,
  identity: FileIdentity,
  contents: Buffer,
  parentIdentity: FileIdentity,
): void {
  withGeneratedAuthorityFile(
    filePath,
    identity,
    parentIdentity,
    fs.constants.O_WRONLY,
    (descriptor) => {
      let offset = 0;
      while (offset < contents.length) {
        const written = fs.writeSync(
          descriptor,
          contents,
          offset,
          contents.length - offset,
          offset,
        );
        if (written <= 0) throw new Error(`${filePath} write made no progress`);
        offset += written;
      }
      fs.ftruncateSync(descriptor, contents.length);
      fs.fsyncSync(descriptor);
    },
  );
}

function jsonContents(value: unknown): Buffer {
  const contents = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
  if (contents.length > MAX_ACTOR_LEDGER_BYTES) {
    throw new ActorContextError(
      'actor_ledger_corrupt',
      `Actor durable record exceeds the ${MAX_ACTOR_LEDGER_BYTES}-byte canonical limit`,
    );
  }
  return contents;
}

function contentsHash(contents: Buffer): string {
  return createHash('sha256').update(contents).digest('hex');
}

function durableWriteJson(
  filePath: string,
  value: unknown,
  expectedParentIdentity?: FileIdentity,
): void {
  const contents = jsonContents(value);
  const parent = path.dirname(path.resolve(filePath));
  const expectedParent = expectedParentIdentity ?? ensureCanonicalParent(filePath);
  const parentDescriptor = fs.openSync(
    parent,
    fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
  );
  let descriptor: number | undefined;
  let temporaryPath: string | undefined;
  let failure: unknown;
  const cleanupFailures: unknown[] = [];
  try {
    const openedParent = fileIdentity(fs.fstatSync(parentDescriptor, { bigint: true }));
    if (!sameFileIdentity(expectedParent, openedParent)) {
      throw new Error(`Actor ledger parent changed before durable write: ${parent}`);
    }
    const parentAlias = descriptorAlias(parentDescriptor);
    if (parentAlias === null) {
      const temporaryName = `.${path.basename(filePath)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
      descriptorBroker(
        parentDescriptor,
        'atomic',
        path.basename(filePath),
        temporaryName,
        contents,
      );
    } else {
      const targetPath = path.join(parentAlias, path.basename(filePath));
      temporaryPath = path.join(
        parentAlias,
        `.${path.basename(filePath)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
      );
      descriptor = fs.openSync(temporaryPath, 'wx', 0o600);
      fs.writeFileSync(descriptor, contents);
      fs.fsyncSync(descriptor);
      const publishedDescriptor = descriptor;
      descriptor = undefined;
      fs.closeSync(publishedDescriptor);
      fs.renameSync(temporaryPath, targetPath);
      fs.fsyncSync(parentDescriptor);
    }
  } catch (error) {
    failure = error;
  }
  if (descriptor !== undefined) {
    try {
      fs.closeSync(descriptor);
    } catch (cleanupError) {
      cleanupFailures.push(cleanupError);
    }
  }
  if (temporaryPath !== undefined) {
    try {
      fs.unlinkSync(temporaryPath);
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
        cleanupFailures.push(cleanupError);
      }
    }
  }
  try {
    fs.closeSync(parentDescriptor);
  } catch (cleanupError) {
    cleanupFailures.push(cleanupError);
  }
  failure = combineFailures(
    failure,
    cleanupFailures,
    `Actor durable write and cleanup failed for ${filePath}`,
  );
  if (failure !== undefined) throw failure;
}

function parseLedger(contents: Buffer): NonceLedger {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents.toString('utf8')) as unknown;
  } catch (error) {
    throw new ActorContextError(
      'actor_ledger_corrupt',
      `Cannot parse actor nonce ledger: ${String(error)}`,
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ActorContextError('actor_ledger_corrupt', 'Actor nonce ledger is not an object');
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.schemaVersion !== 1 ||
    record.kind !== 'actor_nonce_ledger' ||
    typeof record.ledgerId !== 'string' ||
    !/^[0-9a-f]{32}$/.test(record.ledgerId) ||
    Object.keys(record).sort().join('\u0000') !==
      ['kind', 'ledgerId', 'minimumGenerations', 'nonces', 'schemaVersion'].sort().join('\u0000') ||
    record.nonces === null ||
    typeof record.nonces !== 'object' ||
    Array.isArray(record.nonces) ||
    record.minimumGenerations === null ||
    typeof record.minimumGenerations !== 'object' ||
    Array.isArray(record.minimumGenerations)
  ) {
    throw new ActorContextError(
      'actor_ledger_corrupt',
      'Actor nonce ledger has an unsupported schema',
    );
  }
  for (const [nonce, value] of Object.entries(record.nonces as Record<string, unknown>)) {
    if (nonce.length === 0 || value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new ActorContextError(
        'actor_ledger_corrupt',
        `Actor nonce ledger entry ${JSON.stringify(nonce)} is invalid`,
      );
    }
    const use = value as Record<string, unknown>;
    if (
      Object.keys(use).sort().join('\u0000') !==
        ['attestationDigest', 'consumedAt', 'goalId', 'operationId', 'requestHash']
          .sort()
          .join('\u0000') ||
      typeof use.operationId !== 'string' ||
      use.operationId.length === 0 ||
      typeof use.goalId !== 'string' ||
      use.goalId.length === 0 ||
      typeof use.requestHash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(use.requestHash) ||
      typeof use.attestationDigest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(use.attestationDigest) ||
      typeof use.consumedAt !== 'string' ||
      !Number.isFinite(Date.parse(use.consumedAt))
    ) {
      throw new ActorContextError(
        'actor_ledger_corrupt',
        `Actor nonce ledger entry ${JSON.stringify(nonce)} is malformed`,
      );
    }
  }
  for (const [key, generation] of Object.entries(
    record.minimumGenerations as Record<string, unknown>,
  )) {
    const [goalId, actorKind, principalId, ...extra] = key.split('\u0000');
    if (
      goalId.length === 0 ||
      !ACTOR_KINDS.includes(actorKind as ActorKind) ||
      principalId.length === 0 ||
      extra.length !== 0 ||
      !Number.isSafeInteger(generation) ||
      (generation as number) < 0
    ) {
      throw new ActorContextError(
        'actor_ledger_corrupt',
        `Actor generation ledger entry ${JSON.stringify(key)} is malformed`,
      );
    }
  }
  return parsed as NonceLedger;
}

function ownerExists(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
const STABLE_TOOL_ENV = Object.freeze({
  LC_ALL: 'C',
  LANG: 'C',
  TZ: 'UTC',
  NODE_ENV: 'production',
});

export function readStableBootIdentity(): string | undefined {
  try {
    if (process.platform === 'linux') {
      const value = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      return value.length === 0 ? undefined : `linux:${value}`;
    }
    if (process.platform === 'darwin') {
      const value = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
        encoding: 'utf8',
        env: STABLE_TOOL_ENV,
      }).trim();
      return value.length === 0 ? undefined : `darwin:${value}`;
    }
    if (process.platform === 'win32') {
      const value = execFileSync(
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        [
          '-NoProfile',
          '-Command',
          '(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().Ticks',
        ],
        { encoding: 'utf8' },
      ).trim();
      return value.length === 0 ? undefined : `win32:${value}`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function readStableProcessStartIdentity(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closingName = stat.lastIndexOf(')');
      if (closingName < 0) return undefined;
      const startTicks = stat
        .slice(closingName + 1)
        .trim()
        .split(/\s+/)[19];
      return startTicks === undefined || startTicks.length === 0
        ? undefined
        : `linux:${pid}:${startTicks}`;
    }
    if (process.platform === 'darwin') {
      const value = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        env: STABLE_TOOL_ENV,
      }).trim();
      return value.length === 0 ? undefined : `darwin:${pid}:${value}`;
    }
    if (process.platform === 'win32') {
      const value = execFileSync(
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().Ticks`],
        { encoding: 'utf8' },
      ).trim();
      return value.length === 0 ? undefined : `win32:${pid}:${value}`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

let cachedCurrentProcessIdentity: Readonly<{ pid: number; value: string }> | null = null;

function processIdentity(pid: number): string | undefined {
  if (pid === process.pid && cachedCurrentProcessIdentity?.pid === pid) {
    return cachedCurrentProcessIdentity.value;
  }
  if (!ownerExists(pid)) return undefined;

  const bootIdentity = readStableBootIdentity();
  const startIdentity = readStableProcessStartIdentity(pid);
  if (bootIdentity === undefined || startIdentity === undefined) return undefined;
  const identity = createHash('sha256')
    .update('zigrix.fenced-file-lock.process.v1\0')
    .update(bootIdentity)
    .update('\0')
    .update(startIdentity)
    .digest('hex');
  if (pid === process.pid) cachedCurrentProcessIdentity = Object.freeze({ pid, value: identity });
  return identity;
}

function parseLockOwner(filePath: string): FencedFileLockOwner {
  let value: unknown;
  try {
    const descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let failure: unknown;
    try {
      value = JSON.parse(fs.readFileSync(descriptor, 'utf8')) as unknown;
    } catch (error) {
      failure = error;
    }
    const cleanupFailures: unknown[] = [];
    try {
      fs.closeSync(descriptor);
    } catch (cleanupError) {
      cleanupFailures.push(cleanupError);
    }
    failure = combineFailures(
      failure,
      cleanupFailures,
      `Lock owner inspection and descriptor cleanup failed for ${filePath}`,
    );
    if (failure !== undefined) throw failure;
  } catch (error) {
    if (error instanceof AggregateError) throw error;
    throw new Error(`Cannot safely inspect lock owner ${filePath}: ${String(error)}`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Lock owner ${filePath} is malformed`);
  }
  const owner = value as Partial<FencedFileLockOwner>;
  const keys = Object.keys(value as Record<string, unknown>)
    .sort()
    .join('\u0000');
  const legacyOwner =
    keys ===
    ['acquiredAt', 'kind', 'leaseExpiresAt', 'pid', 'schemaVersion', 'token'].sort().join('\u0000');
  const currentOwner =
    keys ===
    ['acquiredAt', 'kind', 'leaseExpiresAt', 'pid', 'processIdentity', 'schemaVersion', 'token']
      .sort()
      .join('\u0000');
  if (
    (!legacyOwner && !currentOwner) ||
    owner.schemaVersion !== 1 ||
    owner.kind !== 'fenced_file_lock_owner' ||
    !Number.isSafeInteger(owner.pid) ||
    (owner.pid as number) <= 0 ||
    (currentOwner &&
      (typeof owner.processIdentity !== 'string' ||
        !/^[0-9a-f]{64}$/.test(owner.processIdentity))) ||
    typeof owner.token !== 'string' ||
    !/^[0-9a-f]{32}$/.test(owner.token) ||
    typeof owner.acquiredAt !== 'string' ||
    !Number.isFinite(Date.parse(owner.acquiredAt)) ||
    (owner.leaseExpiresAt !== null &&
      (typeof owner.leaseExpiresAt !== 'string' ||
        !Number.isFinite(Date.parse(owner.leaseExpiresAt))))
  ) {
    throw new Error(`Lock owner ${filePath} is malformed`);
  }
  if (legacyOwner) {
    return {
      ...owner,
      processIdentity: processIdentity(owner.pid as number) ?? '0'.repeat(64),
    } as FencedFileLockOwner;
  }
  return owner as FencedFileLockOwner;
}

function sameInode(leftPath: string, rightPath: string): boolean {
  try {
    const left = fs.lstatSync(leftPath);
    const right = fs.lstatSync(rightPath);
    return left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
}

function unlinkIfSameInode(filePath: string, ownerPath: string): void {
  if (sameInode(filePath, ownerPath)) fs.unlinkSync(filePath);
}
function rewriteFencedLockOwner(
  ownerPath: string,
  lockPath: string,
  identity: FileIdentity,
  owner: FencedFileLockOwner,
): void {
  assertNoSymlinkHierarchy(ownerPath, false);
  const descriptor = fs.openSync(ownerPath, fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0));
  let failure: unknown;
  try {
    const descriptorStat = fs.fstatSync(descriptor, { bigint: true });
    if (
      !descriptorStat.isFile() ||
      descriptorStat.nlink !== 2n ||
      !sameFileIdentity(fileIdentity(descriptorStat), identity) ||
      !sameInode(ownerPath, lockPath)
    ) {
      throw new Error(`Fenced lock owner ${ownerPath} changed before renewal`);
    }
    const contents = jsonContents(owner);
    let offset = 0;
    while (offset < contents.length) {
      const written = fs.writeSync(descriptor, contents, offset, contents.length - offset, offset);
      if (written <= 0) throw new Error(`Fenced lock owner ${ownerPath} renewal made no progress`);
      offset += written;
    }
    fs.ftruncateSync(descriptor, contents.length);
    fs.fsyncSync(descriptor);
  } catch (error) {
    failure = error;
  }
  const cleanupFailures: unknown[] = [];
  try {
    fs.closeSync(descriptor);
  } catch (cleanupError) {
    cleanupFailures.push(cleanupError);
  }
  failure = combineFailures(
    failure,
    cleanupFailures,
    `Fenced lock owner renewal and descriptor cleanup failed for ${lockPath}`,
  );
  if (failure !== undefined) throw failure;
  if (!sameInode(ownerPath, lockPath)) {
    throw new Error(`Fenced lock ${lockPath} ownership was lost during renewal`);
  }
}

function ownerIsRecoverable(owner: FencedFileLockOwner, now: Date): boolean {
  const leaseExpired =
    owner.leaseExpiresAt === null || Date.parse(owner.leaseExpiresAt) <= now.getTime();
  if (!leaseExpired) return false;
  if (!ownerExists(owner.pid)) return true;
  const observedIdentity = processIdentity(owner.pid);
  return observedIdentity !== undefined && observedIdentity !== owner.processIdentity;
}

function hasOtherActiveOwner(lockPath: string, ownOwnerPath: string, now: Date): boolean {
  const directory = path.dirname(lockPath);
  const prefix = `${path.basename(lockPath)}.owner.`;
  for (const name of fs.readdirSync(directory)) {
    if (!name.startsWith(prefix)) continue;
    const ownerPath = path.join(directory, name);
    if (ownerPath === ownOwnerPath) continue;
    let links: number;
    try {
      links = fs.lstatSync(ownerPath).nlink;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (links < 2) continue;
    let owner: FencedFileLockOwner;
    try {
      owner = parseLockOwner(ownerPath);
    } catch {
      return true;
    }
    if (!ownerIsRecoverable(owner, now)) return true;
  }
  return false;
}

export function withFencedFileLock<T>(
  lockPath: string,
  options: FencedFileLockOptions,
  action: () => PromiseLike<T>,
): Promise<T>;
// eslint-disable-next-line no-redeclare
export function withFencedFileLock<T>(
  lockPath: string,
  options: FencedFileLockOptions,
  action: () => T,
): T;
// eslint-disable-next-line no-redeclare
export function withFencedFileLock<T>(
  lockPath: string,
  options: FencedFileLockOptions,
  action: () => T | PromiseLike<T>,
): T | Promise<T> {
  const lockParentIdentity = ensureCanonicalParent(lockPath);
  const assertLockParent = (): void => {
    const descriptor = openCanonicalParentDescriptor(lockPath, lockParentIdentity);
    fs.closeSync(descriptor);
  };
  const token = randomBytes(16).toString('hex');
  const acquiredAt = options.now();
  const ownProcessIdentity = processIdentity(process.pid);
  if (ownProcessIdentity === undefined) {
    throw options.unsafeRecoveryError(`Cannot establish process identity for lock ${lockPath}`);
  }
  let owner: FencedFileLockOwner = {
    schemaVersion: 1,
    kind: 'fenced_file_lock_owner',
    pid: process.pid,
    processIdentity: ownProcessIdentity,
    token,
    acquiredAt: acquiredAt.toISOString(),
    leaseExpiresAt:
      options.leaseMs === undefined
        ? null
        : new Date(acquiredAt.getTime() + options.leaseMs).toISOString(),
  };
  const ownerPath = `${lockPath}.owner.${token}`;
  let ownerPublicationFailure: unknown;
  let ownerIdentity: FileIdentity | undefined;
  try {
    durableWriteJson(ownerPath, owner, lockParentIdentity);
    ownerIdentity = readIsolatedFile(ownerPath).identity;
  } catch (error) {
    ownerPublicationFailure = error;
  }
  if (ownerPublicationFailure !== undefined) {
    const cleanupFailures: unknown[] = [];
    try {
      fs.unlinkSync(ownerPath);
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
        cleanupFailures.push(cleanupError);
      }
    }
    ownerPublicationFailure = combineFailures(
      ownerPublicationFailure,
      cleanupFailures,
      `Fenced lock owner publication and cleanup failed for ${lockPath}`,
    );
    throw ownerPublicationFailure;
  }
  const verifiedOwnerIdentity = ownerIdentity as FileIdentity;

  const failBusy = (message: string, secondary: readonly unknown[] = []): never => {
    const failure = combineFailures(
      options.busyError(message),
      secondary,
      `Fenced lock acquisition and recovery cleanup failed for ${lockPath}`,
    );
    throw failure;
  };

  let acquisitionFailure: unknown;
  let acquired = false;
  try {
    for (let attempt = 0; attempt < 8 && !acquired; attempt += 1) {
      try {
        assertLockParent();
        fs.linkSync(ownerPath, lockPath);
        acquired = true;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }

      let existing: FencedFileLockOwner | undefined;
      try {
        existing = parseLockOwner(lockPath);
      } catch (error) {
        failBusy(error instanceof Error ? error.message : String(error));
      }
      const verifiedExisting = existing ?? failBusy(`Lock ${lockPath} owner could not be verified`);
      const now = options.now();
      if (!ownerIsRecoverable(verifiedExisting, now)) {
        failBusy(`Lock ${lockPath} is held by a live or unexpired owner`);
      }
      const recoverySafe = options.recoverySafe();
      if (!recoverySafe) {
        throw options.unsafeRecoveryError(`Lock recovery is unsafe for ${lockPath}`);
      }

      const displacedPath = `${lockPath}.displaced.${token}.${attempt}`;
      assertLockParent();
      try {
        fs.renameSync(lockPath, displacedPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        failBusy(`Cannot atomically fence stale lock ${lockPath}: ${String(error)}`);
      }
      let displaced: FencedFileLockOwner | undefined;
      try {
        displaced = parseLockOwner(displacedPath);
      } catch (error) {
        const cleanupFailures: unknown[] = [];
        try {
          fs.linkSync(displacedPath, lockPath);
        } catch (cleanupError) {
          cleanupFailures.push(cleanupError);
        }
        failBusy(error instanceof Error ? error.message : String(error), cleanupFailures);
      }
      const verifiedDisplaced =
        displaced ?? failBusy(`Displaced lock ${lockPath} owner could not be verified`);
      if (verifiedDisplaced.token !== verifiedExisting.token) {
        const cleanupFailures: unknown[] = [];
        let restored = false;
        try {
          fs.linkSync(displacedPath, lockPath);
          restored = true;
        } catch (cleanupError) {
          cleanupFailures.push(cleanupError);
        }
        if (restored) {
          try {
            fs.unlinkSync(displacedPath);
          } catch (cleanupError) {
            cleanupFailures.push(cleanupError);
          }
        }
        failBusy(
          `Lock ${lockPath} changed while stale ownership was being fenced`,
          cleanupFailures,
        );
      }
      fs.unlinkSync(displacedPath);
    }

    if (!acquired) failBusy(`Could not acquire atomically fenced lock ${lockPath}`);
    assertLockParent();
    if (hasOtherActiveOwner(lockPath, ownerPath, options.now())) {
      failBusy(`Lock ${lockPath} has another active fenced owner`);
    }
  } catch (error) {
    acquisitionFailure = error;
  }
  if (acquisitionFailure !== undefined) {
    const cleanupFailures: unknown[] = [];
    if (acquired) {
      try {
        unlinkIfSameInode(lockPath, ownerPath);
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
          cleanupFailures.push(cleanupError);
        }
      }
    }
    try {
      fs.unlinkSync(ownerPath);
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
        cleanupFailures.push(cleanupError);
      }
    }
    acquisitionFailure = combineFailures(
      acquisitionFailure,
      cleanupFailures,
      `Fenced lock acquisition and contender cleanup failed for ${lockPath}`,
    );
    throw acquisitionFailure;
  }

  const assertOwned = (): void => {
    assertLockParent();
    if (
      !sameInode(lockPath, ownerPath) ||
      hasOtherActiveOwner(lockPath, ownerPath, options.now())
    ) {
      throw options.busyError(`Lock ${lockPath} ownership was lost while the action was active`);
    }
  };

  let actionResult: T | PromiseLike<T> | undefined;
  let actionFailure: unknown;
  let actionThrew = false;
  try {
    assertLockParent();
    assertOwned();
    options.onAcquired?.(assertOwned);
    actionResult = action();
  } catch (error) {
    actionThrew = true;
    actionFailure = error;
  }

  let renewalTimer: ReturnType<typeof setInterval> | undefined;
  let renewalFailure: unknown;
  const stopRenewal = (): void => {
    if (renewalTimer !== undefined) {
      clearInterval(renewalTimer);
      renewalTimer = undefined;
    }
  };
  const startRenewal = (): void => {
    if (options.leaseMs === undefined) return;
    const intervalMs = Math.max(1, Math.floor(options.leaseMs / 3));
    renewalTimer = setInterval(() => {
      if (renewalFailure !== undefined) return;
      try {
        assertOwned();
        owner = {
          ...owner,
          leaseExpiresAt: new Date(options.now().getTime() + options.leaseMs!).toISOString(),
        };
        rewriteFencedLockOwner(ownerPath, lockPath, verifiedOwnerIdentity, owner);
        assertOwned();
      } catch (error) {
        renewalFailure = error;
        stopRenewal();
      }
    }, intervalMs);
    renewalTimer.unref?.();
  };

  const finish = (primary: unknown, initialSecondary: readonly unknown[] = []): void => {
    stopRenewal();
    let failure = primary;
    const secondaryFailures = [...initialSecondary];
    try {
      assertOwned();
    } catch (error) {
      if (failure === undefined) failure = error;
      else secondaryFailures.push(error);
    }
    try {
      assertLockParent();
    } catch (error) {
      if (failure === undefined) failure = error;
      else secondaryFailures.push(error);
    }
    try {
      unlinkIfSameInode(lockPath, ownerPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        if (failure === undefined) failure = error;
        else secondaryFailures.push(error);
      }
    }
    try {
      fs.unlinkSync(ownerPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        if (failure === undefined) failure = error;
        else secondaryFailures.push(error);
      }
    }
    failure = combineFailures(
      failure,
      secondaryFailures,
      `Fenced lock action and cleanup failed for ${lockPath}`,
    );
    if (failure !== undefined) throw failure;
  };

  if (actionThrew) {
    const primary =
      actionFailure === undefined ? new Error('Fenced lock action threw undefined') : actionFailure;
    finish(primary);
    throw primary;
  }

  let asynchronous = false;
  try {
    asynchronous =
      actionResult !== null &&
      (typeof actionResult === 'object' || typeof actionResult === 'function') &&
      typeof (actionResult as PromiseLike<T>).then === 'function';
  } catch (error) {
    finish(error);
    throw error;
  }
  if (!asynchronous) {
    finish(undefined);
    return actionResult as T;
  }

  startRenewal();
  return (async (): Promise<T> => {
    let settledResult: T | undefined;
    let primary: unknown;
    let settlementThrew = false;
    try {
      settledResult = await actionResult;
    } catch (error) {
      settlementThrew = true;
      primary =
        error === undefined
          ? new Error('Asynchronous fenced lock action rejected with undefined')
          : error;
    } finally {
      if (!settlementThrew && renewalFailure !== undefined) primary = renewalFailure;
      const renewalSecondary =
        renewalFailure === undefined || renewalFailure === primary ? [] : [renewalFailure];
      finish(primary, renewalSecondary);
    }
    return settledResult as T;
  })();
}

function withLedgerLock<T>(filePath: string, action: (assertOwned: () => void) => T): T {
  let assertLeaseOwned: (() => void) | undefined;
  return withFencedFileLock(
    `${filePath}.lock`,
    {
      now: () => new Date(),
      recoverySafe: () => true,
      busyError: (message) => new ActorContextError('actor_ledger_busy', message),
      unsafeRecoveryError: (message) => new ActorContextError('actor_ledger_busy', message),
      onAcquired: (assertOwned) => {
        assertLeaseOwned = assertOwned;
      },
    },
    () => {
      if (assertLeaseOwned === undefined) {
        throw new ActorContextError(
          'actor_ledger_busy',
          'Actor ledger lock lease was not established',
        );
      }
      return action(assertLeaseOwned);
    },
  );
}

function assertCapability(context: ActorContext): void {
  if (context.actorKind === 'adapter' && !isObservationOperation(context.allowedOperation)) {
    throw new ActorContextError(
      'actor_capability_denied',
      `Adapter cannot perform ${context.allowedOperation}`,
    );
  }
  if (
    context.allowedOperation === 'create_goal' &&
    context.actorKind !== 'administrator' &&
    context.actorKind !== 'service'
  ) {
    throw new ActorContextError(
      'actor_capability_denied',
      'create_goal requires Administrator or trusted service authority',
    );
  }
  if (
    (context.allowedOperation === 'approve_completion' ||
      context.allowedOperation === 'adopt_legacy_task' ||
      context.allowedOperation === 'authorize_cleanup' ||
      context.allowedOperation === 'complete_cleanup') &&
    context.actorKind !== 'coordinator'
  ) {
    throw new ActorContextError(
      'actor_capability_denied',
      `${context.allowedOperation} requires a Coordinator capability`,
    );
  }
  if (
    (context.allowedOperation === 'bind_coordinator' ||
      context.allowedOperation === 'revoke_coordinator' ||
      context.allowedOperation === 'change_administrator_binding') &&
    context.actorKind !== 'administrator'
  ) {
    throw new ActorContextError(
      'actor_capability_denied',
      `${context.allowedOperation} requires Administrator authority`,
    );
  }
}

function isFileIdentity(value: unknown): value is FileIdentity {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const identity = value as Record<string, unknown>;
  return (
    Object.keys(identity).sort().join('\u0000') === ['dev', 'ino'].sort().join('\u0000') &&
    typeof identity.dev === 'string' &&
    /^[0-9]+$/.test(identity.dev) &&
    typeof identity.ino === 'string' &&
    /^[0-9]+$/.test(identity.ino)
  );
}

function authorityAnchorPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  const baseDirectory = path.dirname(path.dirname(resolved));
  const ledgerPathDigest = createHash('sha256').update(resolved).digest('hex');
  return path.join(baseDirectory, `.zigrix-actor-authority-${ledgerPathDigest}.json`);
}
function ledgerPathDigest(filePath: string): string {
  return createHash('sha256').update(path.resolve(filePath)).digest('hex');
}

export function deriveActorAuthorityFloorFile(nonceLedgerFile: string): string {
  const resolved = path.resolve(nonceLedgerFile);
  const anchorParent = path.dirname(path.dirname(resolved));
  const recoveryDomain = path.join(path.dirname(anchorParent), '.zigrix-actor-recovery-floor-v1');
  const independentlyDerivedDigest = createHash('sha256')
    .update(`zigrix-actor-recovery-floor-v1\u0000${resolved}`)
    .digest('hex');
  return path.join(
    recoveryDomain,
    `.zigrix-actor-recovery-floor-${independentlyDerivedDigest}.jsonl`,
  );
}

// The token lives in inode metadata, not copyable authority bytes. Never recreate a
// missing token during recovery. XATTR_CREATE also makes shared-parent creation
// race-safe. Filesystems without durable user xattrs fail closed.
const FILE_GENERATION_BROKER = String.raw`
import errno,os,sys
key=b"user.zigrix.actor-generation-v1"
if sys.platform == "darwin":
 import ctypes
 libc=ctypes.CDLL("/usr/lib/libSystem.B.dylib",use_errno=True)
 libc.fgetxattr.argtypes=[ctypes.c_int,ctypes.c_char_p,ctypes.c_void_p,ctypes.c_size_t,ctypes.c_uint32,ctypes.c_int]
 libc.fgetxattr.restype=ctypes.c_ssize_t
 libc.fsetxattr.argtypes=[ctypes.c_int,ctypes.c_char_p,ctypes.c_void_p,ctypes.c_size_t,ctypes.c_uint32,ctypes.c_int]
 libc.fsetxattr.restype=ctypes.c_int
 def check(result):
  if result<0:
   code=ctypes.get_errno(); raise OSError(code,os.strerror(code))
  return result
 def create(fd): check(libc.fsetxattr(fd,key,os.urandom(32),32,0,2))
 def read(fd):
  value=ctypes.create_string_buffer(32)
  size=check(libc.fgetxattr(fd,key,value,32,0,0))
  return value.raw[:size]
else:
 def create(fd): os.setxattr(fd,key,os.urandom(32),os.XATTR_CREATE)
 def read(fd): return os.getxattr(fd,key)
def generation(fd):
 value=read(fd)
 if len(value)!=32: raise RuntimeError("invalid actor floor generation length")
 return value.hex()
def initialize(fd):
 try: create(fd)
 except OSError as error:
  if error.errno != errno.EEXIST: raise
 os.fsync(fd)
if sys.argv[1] == "snapshot":
 import hashlib
 family=len(sys.argv)>3 and sys.argv[3]=="family"
 descriptors=[4,3,5,6,7,8,9] if family else [4,3]
 before={fd:generation(fd) for fd in descriptors}
 def content_hash(fd):
  digest=hashlib.sha256(); offset=0; limit=int(sys.argv[2])
  while True:
   chunk=os.pread(fd,min(65536,limit+1-offset),offset)
   if not chunk: break
   offset+=len(chunk)
   if offset>limit: raise RuntimeError("actor authority exceeds canonical record limit")
   digest.update(chunk)
  return digest.hexdigest()
 hashes={fd:content_hash(fd) for fd in ([3,5,6,7] if family else [3])}
 if any(generation(fd)!=before[fd] for fd in descriptors):
  raise RuntimeError("actor authority generation changed during snapshot")
 values=[before[4],before[3],hashes[3]]
 if family:
  for fd in [5,6,7]: values.extend([before[fd],hashes[fd]])
  values.extend([before[8],before[9]])
 payload="\n".join(values).encode()
elif sys.argv[1] in ("create_many","read_many"):
 count=int(sys.argv[2])
 if count<1 or count>7: raise RuntimeError("invalid actor generation batch size")
 values=[]
 for fd in range(3,3+count):
  if sys.argv[1]=="create_many": initialize(fd)
  values.append(generation(fd))
 payload="\n".join(values).encode()
else:
 raise RuntimeError("unknown actor generation operation")
sys.stdout.buffer.write(len(payload).to_bytes(8,"big")+payload)
`;

function fileGenerations(descriptors: readonly number[], initialize = false): string[] {
  const output = execFileSync(
    '/usr/bin/python3',
    [
      '-I',
      '-c',
      FILE_GENERATION_BROKER,
      initialize ? 'create_many' : 'read_many',
      String(descriptors.length),
    ],
    {
      env: BROKER_ENVIRONMENT,
      maxBuffer: ACTOR_BROKER_MAX_OUTPUT_BYTES,
      stdio: ['pipe', 'pipe', 'pipe', ...descriptors],
    },
  );
  const generations = brokerOutputFrame(output).toString('utf8').split('\n');
  if (
    generations.length !== descriptors.length ||
    generations.some((value) => !/^[0-9a-f]{64}$/.test(value))
  ) {
    throw new ActorContextError('actor_ledger_corrupt', 'Invalid actor authority generation batch');
  }
  return generations;
}

function initializeAuthorityParents(filePaths: readonly string[]): FileIdentity[] {
  const descriptors: number[] = [];
  let identities: FileIdentity[] | undefined;
  let failure: unknown;
  try {
    for (const filePath of filePaths) descriptors.push(openCanonicalParentDescriptor(filePath));
    const generations = fileGenerations(descriptors, true);
    identities = descriptors.map((descriptor, index) => ({
      ...fileIdentity(fs.fstatSync(descriptor, { bigint: true })),
      generation: generations[index],
    }));
  } catch (error) {
    failure = error;
  }
  const cleanupFailures: unknown[] = [];
  for (const descriptor of descriptors) {
    try {
      fs.closeSync(descriptor);
    } catch (error) {
      cleanupFailures.push(error);
    }
  }
  failure = combineFailures(
    failure,
    cleanupFailures,
    'Actor authority parent initialization failed',
  );
  if (failure !== undefined) throw failure;
  return identities as FileIdentity[];
}

function isGenerationIdentity(value: unknown): value is FileIdentity & { generation: string } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const { generation, ...identity } = value as Record<string, unknown>;
  return (
    isFileIdentity(identity) && typeof generation === 'string' && /^[0-9a-f]{64}$/.test(generation)
  );
}

function sameGenerationIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return (
    typeof left.generation === 'string' &&
    left.generation === right.generation &&
    sameFileIdentity(left, right)
  );
}

function floorRecordHash(record: LedgerAuthorityFloorRecord): string {
  return contentsHash(Buffer.from(JSON.stringify(record), 'utf8'));
}

function parseAuthorityFloor(
  filePath: string,
  floorFile: IsolatedFile,
  parentIdentity: FileIdentity,
): LedgerAuthorityFloor {
  const text = floorFile.contents.toString('utf8');
  if (text.length === 0 || !text.endsWith('\n')) {
    throw new ActorContextError(
      'actor_ledger_corrupt',
      'Actor ledger authority floor is empty or partially written',
    );
  }
  const records: LedgerAuthorityFloorRecord[] = [];
  for (const line of text.slice(0, -1).split('\n')) {
    let value: unknown;
    try {
      value = JSON.parse(line) as unknown;
    } catch (error) {
      throw new ActorContextError(
        'actor_ledger_corrupt',
        `Cannot parse actor ledger authority floor: ${String(error)}`,
      );
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new ActorContextError(
        'actor_ledger_corrupt',
        'Actor ledger authority floor record is malformed',
      );
    }
    const record = value as Record<string, unknown>;
    if (
      Object.keys(record).sort().join('\u0000') !==
        [
          'authorityId',
          'committedHead',
          'floorIdentity',
          'floorParentIdentity',
          'kind',
          'ledgerHash',
          'ledgerId',
          'ledgerPathDigest',
          'previousRecordHash',
          'schemaVersion',
        ]
          .sort()
          .join('\u0000') ||
      record.schemaVersion !== 1 ||
      record.kind !== 'actor_nonce_ledger_authority_floor' ||
      typeof record.ledgerPathDigest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(record.ledgerPathDigest) ||
      typeof record.authorityId !== 'string' ||
      !/^[0-9a-f]{32}$/.test(record.authorityId) ||
      typeof record.ledgerId !== 'string' ||
      !/^[0-9a-f]{32}$/.test(record.ledgerId) ||
      !Number.isSafeInteger(record.committedHead) ||
      (record.committedHead as number) < 0 ||
      typeof record.ledgerHash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(record.ledgerHash) ||
      !isGenerationIdentity(record.floorIdentity) ||
      !isGenerationIdentity(record.floorParentIdentity) ||
      (record.previousRecordHash !== null &&
        (typeof record.previousRecordHash !== 'string' ||
          !/^[0-9a-f]{64}$/.test(record.previousRecordHash)))
    ) {
      throw new ActorContextError(
        'actor_ledger_corrupt',
        'Actor ledger authority floor record is malformed',
      );
    }
    const typed = record as LedgerAuthorityFloorRecord;
    const previous = records.at(-1);
    if (
      typed.ledgerPathDigest !== ledgerPathDigest(filePath) ||
      !sameGenerationIdentity(typed.floorIdentity, floorFile.identity) ||
      !sameGenerationIdentity(typed.floorParentIdentity, parentIdentity) ||
      (previous === undefined
        ? typed.committedHead !== 0 || typed.previousRecordHash !== null
        : typed.authorityId !== previous.authorityId ||
          typed.ledgerId !== previous.ledgerId ||
          typed.committedHead !== previous.committedHead + 1 ||
          typed.previousRecordHash !== floorRecordHash(previous))
    ) {
      throw new ActorContextError(
        'actor_ledger_corrupt',
        'Actor ledger authority floor is foreign or non-monotonic',
      );
    }
    records.push(typed);
  }
  return {
    identity: floorFile.identity,
    parentIdentity,
    records,
    latest: records[records.length - 1] as LedgerAuthorityFloorRecord,
  };
}

function readAuthorityFloor(filePath: string, floorPath: string): LedgerAuthorityFloor {
  const parentDescriptor = openCanonicalParentDescriptor(floorPath);
  let result: LedgerAuthorityFloor | undefined;
  let failure: unknown;
  try {
    const parentIdentity = fileIdentity(fs.fstatSync(parentDescriptor, { bigint: true }));
    const floorFile = readIsolatedFile(floorPath, (descriptor, contents) => {
      // One bounded, descriptor-only snapshot replaces two interpreter launches.
      // Rehash the held file between BEFORE/AFTER generation checks so batching
      // cannot authenticate bytes read before a parent-generation substitution.
      // Nothing from this snapshot is cached across reads or transactions.
      const output = execFileSync(
        '/usr/bin/python3',
        ['-I', '-c', FILE_GENERATION_BROKER, 'snapshot', String(MAX_ACTOR_LEDGER_BYTES)],
        {
          env: BROKER_ENVIRONMENT,
          maxBuffer: ACTOR_BROKER_MAX_OUTPUT_BYTES,
          stdio: ['pipe', 'pipe', 'pipe', descriptor, parentDescriptor],
        },
      );
      const snapshot = brokerOutputFrame(output).toString('utf8');
      if (!/^[0-9a-f]{64}\n[0-9a-f]{64}\n[0-9a-f]{64}$/.test(snapshot)) {
        throw new ActorContextError('actor_ledger_corrupt', 'Invalid actor floor snapshot');
      }
      const [parentGeneration, floorGeneration, hash] = snapshot.split('\n');
      if (hash !== contentsHash(contents)) {
        throw new ActorContextError(
          'actor_ledger_corrupt',
          'Actor floor bytes changed during snapshot',
        );
      }
      parentIdentity.generation = parentGeneration;
      return floorGeneration;
    });
    const observedParent = fs.lstatSync(path.dirname(floorPath), { bigint: true });
    if (
      !observedParent.isDirectory() ||
      !sameFileIdentity(fileIdentity(observedParent), parentIdentity)
    ) {
      throw new ActorContextError(
        'actor_ledger_corrupt',
        'Actor floor parent changed during snapshot',
      );
    }
    result = parseAuthorityFloor(filePath, floorFile, parentIdentity);
  } catch (error) {
    failure = error;
  }
  const cleanupFailures: unknown[] = [];
  try {
    fs.closeSync(parentDescriptor);
  } catch (error) {
    cleanupFailures.push(error);
  }
  failure = combineFailures(
    failure,
    cleanupFailures,
    'Actor floor snapshot and parent cleanup failed',
  );
  if (failure !== undefined) throw failure;
  return result as LedgerAuthorityFloor;
}

function appendAuthorityFloorRecord(
  filePath: string,
  floorPath: string,
  floorIdentity: FileIdentity,
  floorParentIdentity: FileIdentity,
  authorityId: string,
  ledgerId: string,
  committedHead: number,
  ledgerHash: string,
  previous: LedgerAuthorityFloorRecord | undefined,
): void {
  const canonicalFloorPath = path.resolve(floorPath);
  const record: LedgerAuthorityFloorRecord = {
    schemaVersion: 1,
    kind: 'actor_nonce_ledger_authority_floor',
    ledgerPathDigest: ledgerPathDigest(filePath),
    authorityId,
    ledgerId,
    committedHead,
    ledgerHash,
    floorIdentity,
    floorParentIdentity,
    previousRecordHash: previous === undefined ? null : floorRecordHash(previous),
  };
  const contents = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
  withGeneratedAuthorityFile(
    canonicalFloorPath,
    floorIdentity,
    floorParentIdentity,
    fs.constants.O_WRONLY | fs.constants.O_APPEND,
    (descriptor, parentDescriptor) => {
      let offset = 0;
      while (offset < contents.length) {
        const written = fs.writeSync(descriptor, contents, offset, contents.length - offset, null);
        if (written <= 0) throw new Error(`${canonicalFloorPath} append made no progress`);
        offset += written;
      }
      fs.fsyncSync(descriptor);
      fs.fsyncSync(parentDescriptor);
    },
  );
}

function parseInitializationMarker(contents: Buffer): LedgerInitializationMarker {
  let value: unknown;
  try {
    value = JSON.parse(contents.toString('utf8')) as unknown;
  } catch (error) {
    throw new ActorContextError(
      'actor_ledger_corrupt',
      `Cannot parse actor ledger initialization marker: ${String(error)}`,
    );
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ActorContextError(
      'actor_ledger_corrupt',
      'Actor ledger initialization marker is malformed',
    );
  }
  const marker = value as Record<string, unknown>;
  if (
    Object.keys(marker).sort().join('\u0000') !==
      [
        'authorityId',
        'committedHead',
        'kind',
        'ledgerHash',
        'ledgerId',
        'ledgerIdentity',
        'markerIdentity',
        'parentIdentity',
        'pendingLedgerHash',
        'pendingLedgerHead',
        'schemaVersion',
      ]
        .sort()
        .join('\u0000') ||
    marker.schemaVersion !== 1 ||
    marker.kind !== 'actor_nonce_ledger_initialized' ||
    typeof marker.authorityId !== 'string' ||
    !/^[0-9a-f]{32}$/.test(marker.authorityId) ||
    typeof marker.ledgerId !== 'string' ||
    !/^[0-9a-f]{32}$/.test(marker.ledgerId) ||
    !Number.isSafeInteger(marker.committedHead) ||
    (marker.committedHead as number) < 0 ||
    !isGenerationIdentity(marker.parentIdentity) ||
    !isGenerationIdentity(marker.markerIdentity) ||
    !isGenerationIdentity(marker.ledgerIdentity) ||
    typeof marker.ledgerHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(marker.ledgerHash) ||
    (marker.pendingLedgerHead !== null &&
      (!Number.isSafeInteger(marker.pendingLedgerHead) ||
        marker.pendingLedgerHead !== (marker.committedHead as number) + 1)) ||
    (marker.pendingLedgerHash !== null &&
      (typeof marker.pendingLedgerHash !== 'string' ||
        !/^[0-9a-f]{64}$/.test(marker.pendingLedgerHash))) ||
    (marker.pendingLedgerHead === null) !== (marker.pendingLedgerHash === null)
  ) {
    throw new ActorContextError(
      'actor_ledger_corrupt',
      'Actor ledger initialization marker is malformed',
    );
  }
  return marker as LedgerInitializationMarker;
}

function parseAuthorityAnchor(contents: Buffer): LedgerAuthorityAnchor {
  let value: unknown;
  try {
    value = JSON.parse(contents.toString('utf8')) as unknown;
  } catch (error) {
    throw new ActorContextError(
      'actor_ledger_corrupt',
      `Cannot parse actor ledger authority anchor: ${String(error)}`,
    );
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ActorContextError(
      'actor_ledger_corrupt',
      'Actor ledger authority anchor is malformed',
    );
  }
  const anchor = value as Record<string, unknown>;
  if (
    Object.keys(anchor).sort().join('\u0000') !==
      [
        'anchorIdentity',
        'anchorParentIdentity',
        'authorityId',
        'committedHead',
        'kind',
        'ledgerHash',
        'ledgerId',
        'schemaVersion',
      ]
        .sort()
        .join('\u0000') ||
    anchor.schemaVersion !== 1 ||
    anchor.kind !== 'actor_nonce_ledger_authority_anchor' ||
    typeof anchor.authorityId !== 'string' ||
    !/^[0-9a-f]{32}$/.test(anchor.authorityId) ||
    typeof anchor.ledgerId !== 'string' ||
    !/^[0-9a-f]{32}$/.test(anchor.ledgerId) ||
    !Number.isSafeInteger(anchor.committedHead) ||
    (anchor.committedHead as number) < 0 ||
    typeof anchor.ledgerHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(anchor.ledgerHash) ||
    !isGenerationIdentity(anchor.anchorIdentity) ||
    !isGenerationIdentity(anchor.anchorParentIdentity)
  ) {
    throw new ActorContextError(
      'actor_ledger_corrupt',
      'Actor ledger authority anchor is malformed',
    );
  }
  return anchor as LedgerAuthorityAnchor;
}

function sameInitializedIdentity(
  marker: InitializedLedgerIdentity,
  expected: InitializedLedgerIdentity,
): boolean {
  return (
    marker.authorityId === expected.authorityId &&
    marker.ledgerId === expected.ledgerId &&
    sameGenerationIdentity(marker.parentIdentity, expected.parentIdentity) &&
    sameGenerationIdentity(marker.markerIdentity, expected.markerIdentity) &&
    sameGenerationIdentity(marker.ledgerIdentity, expected.ledgerIdentity) &&
    sameGenerationIdentity(marker.anchorIdentity, expected.anchorIdentity) &&
    sameGenerationIdentity(marker.anchorParentIdentity, expected.anchorParentIdentity) &&
    sameGenerationIdentity(marker.floorIdentity, expected.floorIdentity) &&
    sameGenerationIdentity(marker.floorParentIdentity, expected.floorParentIdentity)
  );
}

function withAuthoritySnapshot<T>(
  filePath: string,
  floorPath: string,
  pinnedIdentity: InitializedLedgerIdentity | undefined,
  action: (snapshot: {
    floor: LedgerAuthorityFloor;
    parentIdentity: FileIdentity;
    anchorParentIdentity: FileIdentity;
    ledgerFile: IsolatedFile;
    markerFile: IsolatedFile;
    anchorFile: IsolatedFile;
  }) => T,
): T {
  const anchorPath = authorityAnchorPath(filePath);
  const parentPaths = [floorPath, filePath, anchorPath];
  const parentDescriptors: number[] = [];
  const filePaths = [floorPath, filePath, `${filePath}.initialized`, anchorPath];
  const descriptors: number[] = [];
  const files: IsolatedFile[] = [];
  let result: T | undefined;
  let failure: unknown;
  try {
    for (const target of parentPaths) parentDescriptors.push(openCanonicalParentDescriptor(target));
    const parents = parentDescriptors.map((descriptor) =>
      fileIdentity(fs.fstatSync(descriptor, { bigint: true })),
    );
    const read = (index: number): void => {
      readIsolatedFile(filePaths[index], (descriptor, contents, identity) => {
        descriptors[index] = descriptor;
        files[index] = { contents, identity };
        if (index + 1 < filePaths.length) read(index + 1);
        else {
          if (pinnedIdentity !== undefined) {
            const expectedFiles = [
              pinnedIdentity.floorIdentity,
              pinnedIdentity.ledgerIdentity,
              pinnedIdentity.markerIdentity,
              pinnedIdentity.anchorIdentity,
            ];
            const expectedParents = [
              pinnedIdentity.floorParentIdentity,
              pinnedIdentity.parentIdentity,
              pinnedIdentity.anchorParentIdentity,
            ];
            if (
              files.some(
                (file, position) => !sameFileIdentity(file.identity, expectedFiles[position]),
              ) ||
              parents.some(
                (parent, position) => !sameFileIdentity(parent, expectedParents[position]),
              )
            ) {
              throw new ActorContextError(
                'actor_ledger_corrupt',
                'Actor ledger authority identity changed',
              );
            }
          }
          // Retain every file and parent descriptor through authentication and
          // recovery. A single bounded hash/generation snapshot covers all four
          // files; no values survive into a subsequent read or operation.
          const output = execFileSync(
            '/usr/bin/python3',
            [
              '-I',
              '-c',
              FILE_GENERATION_BROKER,
              'snapshot',
              String(MAX_ACTOR_LEDGER_BYTES),
              'family',
            ],
            {
              env: BROKER_ENVIRONMENT,
              maxBuffer: ACTOR_BROKER_MAX_OUTPUT_BYTES,
              stdio: [
                'pipe',
                'pipe',
                'pipe',
                descriptors[0],
                parentDescriptors[0],
                descriptors[1],
                descriptors[2],
                descriptors[3],
                parentDescriptors[1],
                parentDescriptors[2],
              ],
            },
          );
          const values = brokerOutputFrame(output).toString('utf8').split('\n');
          if (values.length !== 11 || values.some((value) => !/^[0-9a-f]{64}$/.test(value))) {
            throw new ActorContextError('actor_ledger_corrupt', 'Invalid actor authority snapshot');
          }
          for (const [position, file] of files.entries()) {
            if (contentsHash(file.contents) !== values[2 + position * 2]) {
              throw new ActorContextError(
                'actor_ledger_corrupt',
                'Actor authority bytes changed during snapshot',
              );
            }
            file.identity.generation = values[1 + position * 2];
          }
          parents[0].generation = values[0];
          parents[1].generation = values[9];
          parents[2].generation = values[10];
          result = action({
            floor: parseAuthorityFloor(filePath, files[0], parents[0]),
            parentIdentity: parents[1],
            anchorParentIdentity: parents[2],
            ledgerFile: files[1],
            markerFile: files[2],
            anchorFile: files[3],
          });
          const after = fileGenerations([...descriptors, ...parentDescriptors]);
          const expected = [...files.map((file) => file.identity), ...parents];
          if (after.some((generation, position) => generation !== expected[position].generation)) {
            throw new ActorContextError(
              'actor_ledger_corrupt',
              'Actor authority generation changed during authentication',
            );
          }
        }
        return files[index].identity.generation!;
      });
    };
    read(0);
    for (const [index, target] of parentPaths.entries()) {
      const observed = fs.lstatSync(path.dirname(target), { bigint: true });
      if (!observed.isDirectory() || !sameFileIdentity(fileIdentity(observed), parents[index])) {
        throw new ActorContextError(
          'actor_ledger_corrupt',
          'Actor authority parent changed during snapshot',
        );
      }
    }
  } catch (error) {
    failure = error;
  }
  const cleanupFailures: unknown[] = [];
  for (const descriptor of parentDescriptors) {
    try {
      fs.closeSync(descriptor);
    } catch (error) {
      cleanupFailures.push(error);
    }
  }
  failure = combineFailures(
    failure,
    cleanupFailures,
    'Actor authority snapshot and parent cleanup failed',
  );
  if (failure !== undefined) throw failure;
  return result as T;
}

function readInitializedLedgerPair(
  filePath: string,
  expected: InitializedLedgerIdentity | undefined,
  floorPath: string,
  assertOwned: () => void,
): LedgerSnapshot {
  const markerPath = `${filePath}.initialized`;
  const anchorPath = authorityAnchorPath(filePath);
  try {
    assertOwned();
    return withAuthoritySnapshot(filePath, floorPath, expected, (snapshot) => {
      const { parentIdentity, anchorParentIdentity, anchorFile, markerFile, ledgerFile } = snapshot;
      let floor = snapshot.floor;
      if (
        sameFileIdentity(floor.parentIdentity, parentIdentity) ||
        sameFileIdentity(floor.parentIdentity, anchorParentIdentity)
      ) {
        throw new ActorContextError(
          'actor_ledger_corrupt',
          'Actor ledger authority floor is not in an independent recovery domain',
        );
      }
      let anchor = parseAuthorityAnchor(anchorFile.contents);
      if (
        expected !== undefined &&
        !sameGenerationIdentity(floor.identity, expected.floorIdentity)
      ) {
        throw new ActorContextError(
          'actor_ledger_corrupt',
          'Actor ledger authority floor identity changed',
        );
      }
      if (
        !sameGenerationIdentity(anchorFile.identity, anchor.anchorIdentity) ||
        !sameGenerationIdentity(anchorParentIdentity, anchor.anchorParentIdentity)
      ) {
        throw new ActorContextError(
          'actor_ledger_corrupt',
          'Actor ledger authority anchor identity changed',
        );
      }

      let marker = parseInitializationMarker(markerFile.contents);
      const observedIdentity: InitializedLedgerIdentity = {
        ...marker,
        anchorIdentity: anchor.anchorIdentity,
        anchorParentIdentity: anchor.anchorParentIdentity,
        floorIdentity: floor.identity,
        floorParentIdentity: floor.parentIdentity,
      };
      if (
        !sameGenerationIdentity(parentIdentity, marker.parentIdentity) ||
        !sameGenerationIdentity(markerFile.identity, marker.markerIdentity) ||
        (expected !== undefined && !sameInitializedIdentity(observedIdentity, expected)) ||
        marker.authorityId !== anchor.authorityId ||
        marker.ledgerId !== anchor.ledgerId ||
        floor.latest.authorityId !== marker.authorityId ||
        floor.latest.ledgerId !== marker.ledgerId
      ) {
        throw new ActorContextError(
          'actor_ledger_corrupt',
          'Actor ledger authority identity changed',
        );
      }

      if (!sameGenerationIdentity(ledgerFile.identity, marker.ledgerIdentity)) {
        throw new ActorContextError(
          'actor_ledger_corrupt',
          'Actor nonce ledger file identity changed',
        );
      }
      const hash = contentsHash(ledgerFile.contents);

      if (marker.pendingLedgerHead === null || marker.pendingLedgerHash === null) {
        if (
          marker.committedHead !== anchor.committedHead ||
          marker.ledgerHash !== anchor.ledgerHash ||
          hash !== anchor.ledgerHash
        ) {
          throw new ActorContextError(
            'actor_ledger_corrupt',
            'Actor ledger is corrupt: committed head does not match its authority anchor',
          );
        }
      } else {
        const pendingHead = marker.pendingLedgerHead;
        const pendingHash = marker.pendingLedgerHash;
        const anchorAtOldHead =
          anchor.committedHead === marker.committedHead && anchor.ledgerHash === marker.ledgerHash;
        const anchorAtNewHead =
          anchor.committedHead === pendingHead && anchor.ledgerHash === pendingHash;
        const ledgerAtOldHead = hash === marker.ledgerHash;
        const ledgerAtNewHead = hash === pendingHash;
        if ((!anchorAtOldHead && !anchorAtNewHead) || (!ledgerAtOldHead && !ledgerAtNewHead)) {
          throw new ActorContextError(
            'actor_ledger_corrupt',
            'Actor ledger interrupted write cannot be authenticated',
          );
        }
        if (anchorAtNewHead && !ledgerAtNewHead) {
          throw new ActorContextError(
            'actor_ledger_corrupt',
            'Actor ledger is behind its monotonic authority head',
          );
        }

        if (anchorAtOldHead && ledgerAtNewHead) {
          anchor = {
            ...anchor,
            committedHead: pendingHead,
            ledgerHash: pendingHash,
          };
          assertOwned();
          writeIsolatedFile(
            anchorPath,
            anchor.anchorIdentity,
            jsonContents(anchor),
            anchor.anchorParentIdentity,
          );
        }
        marker = ledgerAtNewHead
          ? {
              ...marker,
              committedHead: pendingHead,
              ledgerHash: pendingHash,
              pendingLedgerHead: null,
              pendingLedgerHash: null,
            }
          : { ...marker, pendingLedgerHead: null, pendingLedgerHash: null };
        assertOwned();
        writeIsolatedFile(
          markerPath,
          marker.markerIdentity,
          jsonContents(marker),
          marker.parentIdentity,
        );
      }

      const ledger = parseLedger(ledgerFile.contents);
      if (ledger.ledgerId !== marker.ledgerId) {
        throw new ActorContextError(
          'actor_ledger_corrupt',
          'Actor ledger does not match its durable authority',
        );
      }
      assertOwned();
      if (!sameFileIdentity(ensureCanonicalParent(filePath), marker.parentIdentity)) {
        throw new ActorContextError(
          'actor_ledger_corrupt',
          'Actor ledger parent identity changed while it was read',
        );
      }
      if (
        floor.latest.committedHead > marker.committedHead ||
        (floor.latest.committedHead === marker.committedHead &&
          floor.latest.ledgerHash !== marker.ledgerHash) ||
        floor.latest.committedHead < marker.committedHead - 1
      ) {
        throw new ActorContextError(
          'actor_ledger_corrupt',
          'Actor ledger is behind or foreign to its independent monotonic recovery floor',
        );
      }
      if (floor.latest.committedHead === marker.committedHead - 1) {
        assertOwned();
        appendAuthorityFloorRecord(
          filePath,
          floorPath,
          floor.identity,
          floor.parentIdentity,
          marker.authorityId,
          marker.ledgerId,
          marker.committedHead,
          marker.ledgerHash,
          floor.latest,
        );
        floor = readAuthorityFloor(filePath, floorPath);
        if (
          floor.latest.committedHead !== marker.committedHead ||
          floor.latest.ledgerHash !== marker.ledgerHash
        ) {
          throw new ActorContextError(
            'actor_ledger_corrupt',
            'Actor ledger authority floor recovery did not commit',
          );
        }
      }
      return { ledger, marker, anchor, floor };
    });
  } catch (error) {
    if (error instanceof ActorContextError || error instanceof AggregateError) throw error;
    throw new ActorContextError(
      'actor_ledger_corrupt',
      `Cannot authenticate actor nonce ledger: ${String(error)}`,
    );
  }
}

function createLedgerAuthority(
  filePath: string,
  floorPath: string,
  parentIdentity: FileIdentity,
  assertOwned: () => void,
): InitializedLedgerIdentity {
  const markerPath = `${filePath}.initialized`;
  const anchorPath = authorityAnchorPath(filePath);
  const canonicalFloorPath = path.resolve(floorPath);
  let ledgerDescriptor: number | undefined;
  let markerDescriptor: number | undefined;
  let anchorDescriptor: number | undefined;
  let floorDescriptor: number | undefined;
  let anchorParentIdentity: FileIdentity | undefined;
  let floorParentIdentity: FileIdentity | undefined;
  let result: InitializedLedgerIdentity | undefined;
  let failure: unknown;
  try {
    assertOwned();
    const parents = initializeAuthorityParents([filePath, anchorPath, canonicalFloorPath]);
    if (!sameFileIdentity(parents[0], parentIdentity)) {
      throw new ActorContextError(
        'actor_ledger_corrupt',
        'Actor ledger parent changed during initialization',
      );
    }
    [parentIdentity, anchorParentIdentity, floorParentIdentity] = parents;
    if (
      sameFileIdentity(floorParentIdentity, parentIdentity) ||
      sameFileIdentity(floorParentIdentity, anchorParentIdentity)
    ) {
      throw new ActorContextError(
        'actor_ledger_corrupt',
        'Actor ledger authority floor is not in an independent recovery domain',
      );
    }
    ledgerDescriptor = createIsolatedFileAtParent(filePath, parentIdentity);
    markerDescriptor = createIsolatedFileAtParent(markerPath, parentIdentity);
    anchorDescriptor = createIsolatedFileAtParent(anchorPath, anchorParentIdentity);
    floorDescriptor = createIsolatedFileAtParent(canonicalFloorPath, floorParentIdentity);
    const descriptors = [ledgerDescriptor, markerDescriptor, anchorDescriptor, floorDescriptor];
    const generations = fileGenerations(descriptors, true);
    const [ledgerIdentity, markerIdentity, anchorIdentity, floorIdentity] = descriptors.map(
      (descriptor, index) => ({
        ...fileIdentity(fs.fstatSync(descriptor, { bigint: true })),
        generation: generations[index],
      }),
    );
    const ledgerId = randomBytes(16).toString('hex');
    const authorityId = randomBytes(16).toString('hex');
    const ledgerContents = jsonContents({
      schemaVersion: 1,
      kind: 'actor_nonce_ledger',
      ledgerId,
      nonces: {},
      minimumGenerations: {},
    } satisfies NonceLedger);
    const ledgerHash = contentsHash(ledgerContents);
    const marker: LedgerInitializationMarker = {
      schemaVersion: 1,
      kind: 'actor_nonce_ledger_initialized',
      authorityId,
      ledgerId,
      committedHead: 0,
      parentIdentity,
      markerIdentity,
      ledgerIdentity,
      ledgerHash,
      pendingLedgerHead: null,
      pendingLedgerHash: null,
    };
    const anchor: LedgerAuthorityAnchor = {
      schemaVersion: 1,
      kind: 'actor_nonce_ledger_authority_anchor',
      authorityId,
      ledgerId,
      committedHead: 0,
      ledgerHash,
      anchorIdentity,
      anchorParentIdentity,
    };
    fs.writeFileSync(ledgerDescriptor, ledgerContents);
    fs.fsyncSync(ledgerDescriptor);
    fs.writeFileSync(markerDescriptor, jsonContents(marker));
    fs.fsyncSync(markerDescriptor);
    fs.writeFileSync(anchorDescriptor, jsonContents(anchor));
    fs.fsyncSync(anchorDescriptor);
    result = {
      ...marker,
      anchorIdentity,
      anchorParentIdentity,
      floorIdentity,
      floorParentIdentity,
    };
  } catch (error) {
    failure = error;
  }

  const cleanupFailures: unknown[] = [];
  for (const descriptor of [
    ledgerDescriptor,
    markerDescriptor,
    anchorDescriptor,
    floorDescriptor,
  ]) {
    if (descriptor === undefined) continue;
    try {
      fs.closeSync(descriptor);
    } catch (cleanupError) {
      cleanupFailures.push(cleanupError);
    }
  }
  failure = combineFailures(
    failure,
    cleanupFailures,
    `Actor ledger initialization and descriptor cleanup failed for ${filePath}`,
  );

  if (
    failure === undefined &&
    anchorParentIdentity !== undefined &&
    floorParentIdentity !== undefined
  ) {
    for (const directory of new Set([
      path.dirname(filePath),
      path.dirname(anchorPath),
      path.dirname(canonicalFloorPath),
    ])) {
      let directoryDescriptor: number | undefined;
      let directoryFailure: unknown;
      try {
        directoryDescriptor = openCanonicalParentDescriptor(
          path.join(directory, '.fsync-anchor'),
          directory === path.dirname(filePath)
            ? parentIdentity
            : directory === path.dirname(anchorPath)
              ? anchorParentIdentity
              : floorParentIdentity,
        );
        fs.fsyncSync(directoryDescriptor);
      } catch (error) {
        directoryFailure = error;
      }
      const directoryCleanupFailures: unknown[] = [];
      if (directoryDescriptor !== undefined) {
        try {
          fs.closeSync(directoryDescriptor);
        } catch (cleanupError) {
          directoryCleanupFailures.push(cleanupError);
        }
      }
      directoryFailure = combineFailures(
        directoryFailure,
        directoryCleanupFailures,
        `Actor ledger directory sync and descriptor cleanup failed for ${directory}`,
      );
      if (directoryFailure !== undefined) {
        failure = directoryFailure;
        break;
      }
    }
  }
  if (failure === undefined && result !== undefined && floorParentIdentity !== undefined) {
    try {
      assertOwned();
      appendAuthorityFloorRecord(
        filePath,
        canonicalFloorPath,
        result.floorIdentity,
        floorParentIdentity,
        result.authorityId,
        result.ledgerId,
        result.committedHead,
        result.ledgerHash,
        undefined,
      );
    } catch (error) {
      failure = error;
    }
  }
  if (failure === undefined) {
    try {
      assertOwned();
    } catch (error) {
      failure = error;
    }
  }
  if (failure !== undefined) {
    if (failure instanceof ActorContextError || failure instanceof AggregateError) throw failure;
    throw new ActorContextError(
      'actor_ledger_corrupt',
      `Cannot initialize actor nonce ledger: ${String(failure)}`,
    );
  }
  return result as InitializedLedgerIdentity;
}

function pathExists(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function initializeLedger(filePath: string, floorPath: string): InitializedLedgerIdentity {
  return withLedgerLock(filePath, (assertOwned) => {
    const parentIdentity = ensureCanonicalParent(filePath);
    const markerPath = `${filePath}.initialized`;
    const anchorPath = authorityAnchorPath(filePath);
    const canonicalFloorPath = path.resolve(floorPath);
    let ledgerExists: boolean;
    let markerExists: boolean;
    let anchorExists: boolean;
    let floorExists: boolean;
    try {
      ledgerExists = pathExists(filePath);
      markerExists = pathExists(markerPath);
      anchorExists = pathExists(anchorPath);
      floorExists = pathExists(canonicalFloorPath);
    } catch (error) {
      throw new ActorContextError(
        'actor_ledger_corrupt',
        `Cannot inspect actor ledger authority: ${String(error)}`,
      );
    }

    if (!ledgerExists && !markerExists && !anchorExists && !floorExists) {
      return createLedgerAuthority(filePath, canonicalFloorPath, parentIdentity, assertOwned);
    }
    if (!ledgerExists || !markerExists || !anchorExists || !floorExists) {
      throw new ActorContextError(
        'actor_ledger_corrupt',
        'Actor ledger authority is incomplete and cannot be reinitialized',
      );
    }
    const snapshot = readInitializedLedgerPair(
      filePath,
      undefined,
      canonicalFloorPath,
      assertOwned,
    );
    return {
      ...snapshot.marker,
      anchorIdentity: snapshot.anchor.anchorIdentity,
      anchorParentIdentity: snapshot.anchor.anchorParentIdentity,
      floorIdentity: snapshot.floor.identity,
      floorParentIdentity: snapshot.floor.parentIdentity,
    };
  });
}

export class ActorContextAuthority {
  private readonly now: () => Date;
  private readonly nonceFactory: () => string;
  private readonly maximumTtlMs: number;
  private readonly initializedLedgerIdentity: InitializedLedgerIdentity;
  private minimumObservedHead: number;

  constructor(private readonly options: ActorContextAuthorityOptions) {
    this.now = options.now ?? (() => new Date());
    this.nonceFactory = options.nonceFactory ?? (() => randomBytes(24).toString('base64url'));
    this.maximumTtlMs = options.maximumTtlMs ?? 5 * 60_000;
    const derivedFloorFile = deriveActorAuthorityFloorFile(options.nonceLedgerFile);
    if (
      options.authorityFloorFile !== derivedFloorFile ||
      path.resolve(options.authorityFloorFile) !== derivedFloorFile
    ) {
      throw new ActorContextError(
        'actor_ledger_corrupt',
        'Actor authority-floor path must exactly equal its canonical independent derivation',
      );
    }
    if (Object.keys(options.issuers).length === 0) {
      throw new ActorContextError(
        'actor_issuer_untrusted',
        'At least one trusted issuer is required',
      );
    }
    for (const [issuer, policy] of Object.entries(options.issuers)) {
      if (
        issuer.length === 0 ||
        Buffer.byteLength(policy.secret) < 32 ||
        policy.allowedActorKinds.length === 0
      ) {
        throw new ActorContextError(
          'actor_issuer_untrusted',
          `Trusted issuer ${JSON.stringify(issuer)} is misconfigured`,
        );
      }
    }
    this.initializedLedgerIdentity = initializeLedger(
      options.nonceLedgerFile,
      options.authorityFloorFile,
    );
    this.minimumObservedHead = this.initializedLedgerIdentity.committedHead;
  }

  private readInitializedLedger(assertOwned: () => void): LedgerSnapshot {
    const snapshot = readInitializedLedgerPair(
      this.options.nonceLedgerFile,
      this.initializedLedgerIdentity,
      this.options.authorityFloorFile,
      assertOwned,
    );
    if (
      snapshot.anchor.committedHead < this.minimumObservedHead ||
      snapshot.marker.committedHead < this.minimumObservedHead
    ) {
      throw new ActorContextError(
        'actor_ledger_corrupt',
        'Actor ledger coherently rolled back behind the authenticated monotonic head',
      );
    }
    this.minimumObservedHead = Math.max(
      this.minimumObservedHead,
      snapshot.anchor.committedHead,
      snapshot.marker.committedHead,
    );
    return snapshot;
  }

  private writeInitializedLedger(
    snapshot: LedgerSnapshot,
    ledger: NonceLedger,
    assertOwned: () => void,
  ): void {
    if (ledger.ledgerId !== this.initializedLedgerIdentity.ledgerId) {
      throw new ActorContextError(
        'actor_ledger_corrupt',
        'Actor ledger identity changed after authority initialization',
      );
    }
    const current = this.readInitializedLedger(assertOwned);
    if (
      current.marker.committedHead !== snapshot.marker.committedHead ||
      current.marker.ledgerHash !== snapshot.marker.ledgerHash ||
      current.anchor.committedHead !== snapshot.anchor.committedHead ||
      current.anchor.ledgerHash !== snapshot.anchor.ledgerHash
    ) {
      throw new ActorContextError(
        'actor_ledger_busy',
        'Actor ledger changed during the active transaction',
      );
    }
    const ledgerContents = jsonContents(ledger);
    const nextHash = contentsHash(ledgerContents);
    const nextHead = current.marker.committedHead + 1;
    if (!Number.isSafeInteger(nextHead)) {
      throw new ActorContextError(
        'actor_ledger_corrupt',
        'Actor ledger monotonic head is exhausted',
      );
    }
    const markerPath = `${this.options.nonceLedgerFile}.initialized`;
    const anchorPath = authorityAnchorPath(this.options.nonceLedgerFile);
    const pendingMarker: LedgerInitializationMarker = {
      ...current.marker,
      pendingLedgerHead: nextHead,
      pendingLedgerHash: nextHash,
    };
    const nextAnchor: LedgerAuthorityAnchor = {
      ...current.anchor,
      committedHead: nextHead,
      ledgerHash: nextHash,
    };
    const committedMarker: LedgerInitializationMarker = {
      ...pendingMarker,
      committedHead: nextHead,
      ledgerHash: nextHash,
      pendingLedgerHead: null,
      pendingLedgerHash: null,
    };
    try {
      assertOwned();
      writeIsolatedFile(
        markerPath,
        current.marker.markerIdentity,
        jsonContents(pendingMarker),
        current.marker.parentIdentity,
      );
      assertOwned();
      writeIsolatedFile(
        this.options.nonceLedgerFile,
        current.marker.ledgerIdentity,
        ledgerContents,
        current.marker.parentIdentity,
      );
      assertOwned();
      writeIsolatedFile(
        anchorPath,
        current.anchor.anchorIdentity,
        jsonContents(nextAnchor),
        current.anchor.anchorParentIdentity,
      );
      assertOwned();
      writeIsolatedFile(
        markerPath,
        current.marker.markerIdentity,
        jsonContents(committedMarker),
        current.marker.parentIdentity,
      );
      assertOwned();
      appendAuthorityFloorRecord(
        this.options.nonceLedgerFile,
        this.options.authorityFloorFile,
        current.floor.identity,
        current.floor.parentIdentity,
        current.marker.authorityId,
        current.marker.ledgerId,
        nextHead,
        nextHash,
        current.floor.latest,
      );
      assertOwned();
      this.minimumObservedHead = nextHead;
    } catch (error) {
      if (error instanceof ActorContextError || error instanceof AggregateError) throw error;
      throw new ActorContextError(
        'actor_ledger_corrupt',
        `Cannot durably update actor nonce ledger: ${String(error)}`,
      );
    }
  }

  issue(input: IssueActorContextInput): ActorContext {
    const issuer = this.options.issuers[input.issuer];
    if (!issuer || !issuer.allowedActorKinds.includes(input.actorKind)) {
      throw new ActorContextError(
        'actor_issuer_untrusted',
        'Issuer is not trusted for this actor kind',
      );
    }
    if (!Number.isSafeInteger(input.bindingGeneration) || input.bindingGeneration < 0) {
      throw new ActorContextError(
        'actor_context_invalid',
        'Binding generation must be a non-negative safe integer',
      );
    }
    if (!Number.isSafeInteger(input.ttlMs) || input.ttlMs <= 0 || input.ttlMs > this.maximumTtlMs) {
      throw new ActorContextError(
        'actor_context_invalid',
        `Capability TTL must be between 1 and ${this.maximumTtlMs}ms`,
      );
    }
    const issuedAt = this.now();
    const unsigned: Omit<ActorContext, 'attestation'> = {
      actorKind: input.actorKind,
      principalId: input.principalId,
      bindingGeneration: input.bindingGeneration,
      goalId: input.goalId,
      allowedOperation: input.allowedOperation,
      operationId: input.operationId,
      issuer: input.issuer,
      issuedAt: issuedAt.toISOString(),
      expiresAt: new Date(issuedAt.getTime() + input.ttlMs).toISOString(),
      nonce: this.nonceFactory(),
    };
    const authorityId = withLedgerLock(
      this.options.nonceLedgerFile,
      (assertOwned) => this.readInitializedLedger(assertOwned).anchor.authorityId,
    );
    const attestation = createHmac('sha256', issuer.secret)
      .update(contextSigningPayload(authorityId, unsigned))
      .digest('base64url');
    const context = validateActorContext({ ...unsigned, attestation });
    assertCapability(context);
    return context;
  }

  verify(value: unknown, scope: VerifyActorContextScope): VerifiedActorContext {
    const suppliedPrincipal = (scope as { expectedPrincipalId?: unknown }).expectedPrincipalId;
    if (
      (scope.allowedOperation === 'authorize_cleanup' ||
        scope.allowedOperation === 'complete_cleanup') &&
      (typeof suppliedPrincipal !== 'string' || suppliedPrincipal.length === 0)
    ) {
      throw new ActorContextError(
        'actor_scope_mismatch',
        'Cleanup verification requires the exact current Coordinator principal',
      );
    }
    let context: ActorContext;
    try {
      context = validateActorContext(value);
    } catch (error) {
      throw new ActorContextError(
        'actor_context_invalid',
        error instanceof Error ? error.message : String(error),
      );
    }
    const issuer = this.options.issuers[context.issuer];
    if (!issuer || !issuer.allowedActorKinds.includes(context.actorKind)) {
      throw new ActorContextError(
        'actor_issuer_untrusted',
        'ActorContext issuer is not allowlisted for this actor kind',
      );
    }
    const authorityId = withLedgerLock(
      this.options.nonceLedgerFile,
      (assertOwned) => this.readInitializedLedger(assertOwned).anchor.authorityId,
    );
    const { attestation, ...unsigned } = context;
    const expected = createHmac('sha256', issuer.secret)
      .update(contextSigningPayload(authorityId, unsigned))
      .digest();
    let supplied: Buffer;
    try {
      supplied = Buffer.from(attestation, 'base64url');
    } catch {
      throw new ActorContextError(
        'actor_signature_invalid',
        'ActorContext attestation is malformed',
      );
    }
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      throw new ActorContextError('actor_signature_invalid', 'ActorContext attestation is invalid');
    }
    if (
      context.goalId !== scope.goalId ||
      context.allowedOperation !== scope.allowedOperation ||
      context.operationId !== scope.operationId ||
      (scope.expectedPrincipalId !== undefined && context.principalId !== scope.expectedPrincipalId)
    ) {
      throw new ActorContextError(
        'actor_scope_mismatch',
        'ActorContext does not match the Goal, operation, or principal scope',
      );
    }
    if (!/^[0-9a-f]{64}$/.test(scope.requestHash)) {
      throw new ActorContextError(
        'actor_scope_mismatch',
        'ActorContext request hash is not a canonical SHA-256 binding',
      );
    }
    const now = this.now().getTime();
    const notYetValid = Date.parse(context.issuedAt) > now;
    const expired = Date.parse(context.expiresAt) <= now;
    assertCapability(context);
    const digest = createHash('sha256').update(JSON.stringify(context)).digest('hex');
    const replayed = withLedgerLock(this.options.nonceLedgerFile, (assertOwned) => {
      const snapshot = this.readInitializedLedger(assertOwned);
      const { ledger } = snapshot;
      const minimumGeneration =
        ledger.minimumGenerations[
          bindingKey(context.goalId, context.actorKind, context.principalId)
        ] ?? 0;
      if (
        context.bindingGeneration !== scope.currentBindingGeneration ||
        context.bindingGeneration < minimumGeneration
      ) {
        throw new ActorContextError(
          'actor_generation_revoked',
          'ActorContext binding generation has been revoked',
        );
      }
      const existing = ledger.nonces[context.nonce];
      if (existing) {
        const sameOperation =
          existing.operationId === context.operationId &&
          existing.goalId === context.goalId &&
          existing.requestHash === scope.requestHash &&
          existing.attestationDigest === digest;
        if (!sameOperation || scope.allowOperationReplay !== true) {
          throw new ActorContextError(
            'actor_replay',
            'ActorContext nonce has already been consumed',
          );
        }
        return true;
      }
      if (notYetValid) {
        throw new ActorContextError('actor_not_yet_valid', 'ActorContext is not valid yet');
      }
      if (expired) {
        throw new ActorContextError('actor_expired', 'ActorContext has expired');
      }
      ledger.nonces[context.nonce] = {
        operationId: context.operationId,
        goalId: context.goalId,
        requestHash: scope.requestHash,
        attestationDigest: digest,
        consumedAt: this.now().toISOString(),
      };
      this.writeInitializedLedger(snapshot, ledger, assertOwned);
      return false;
    });
    return { context, replayed, attestationDigest: digest };
  }

  revokeBeforeGeneration(
    goalId: string,
    actorKind: ActorKind,
    principalId: string,
    minimumGeneration: number,
  ): void {
    if (!Number.isSafeInteger(minimumGeneration) || minimumGeneration < 0) {
      throw new ActorContextError(
        'actor_context_invalid',
        'Minimum generation must be a non-negative safe integer',
      );
    }
    if (goalId.length === 0 || principalId.length === 0 || !ACTOR_KINDS.includes(actorKind)) {
      throw new ActorContextError(
        'actor_context_invalid',
        'Revocation binding must identify a Goal, actor kind, and principal',
      );
    }
    withLedgerLock(this.options.nonceLedgerFile, (assertOwned) => {
      const snapshot = this.readInitializedLedger(assertOwned);
      const { ledger } = snapshot;
      const key = bindingKey(goalId, actorKind, principalId);
      ledger.minimumGenerations[key] = Math.max(
        ledger.minimumGenerations[key] ?? 0,
        minimumGeneration,
      );
      this.writeInitializedLedger(snapshot, ledger, assertOwned);
    });
  }
}

export function isObservationOperation(operation: ControlPlaneOperation): boolean {
  return OBSERVATION_OPERATIONS.has(operation);
}
