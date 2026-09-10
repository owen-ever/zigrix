import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

import type { DispatchContext } from '../orchestration/dispatch.js';
import {
  type ArgvOneShotRunner,
  type OneShotBrokerAuthority,
  type OneShotProcessIdentity,
  type OneShotLaunchIdentity,
  type OneShotReapEvidence,
  type OneShotProcessRequest,
  type OneShotProcessResult,
  createArgvOneShotRunner,
  validateOneShotProcessRequest,
  validateOneShotProcessIdentity,
  validateOneShotLaunchIdentity,
  validateOneShotNoStartEvidence,
  validateOneShotReapEvidence,
} from '../runner/run.js';
import { expectIsoTimestamp, expectString } from '../state/control-plane-schema.js';
import {
  type AdapterDispatchHandle,
  type RuntimeAdapterCompositionIdentity,
  type RuntimeStartInspection,
  type RuntimeStartReceipt,
  type RuntimeAdapter,
  RuntimeAdapterError,
  type RuntimeCancellationResult,
  type RuntimeCapabilities,
  type RuntimeEffectAcknowledgement,
  type RuntimeInstructionEffect,
  type RuntimeObservation,
  type RuntimeTerminalResult,
  type SupervisorFence,
  assertEffectIdentity,
  assertDispatchHandleIdentity,
  capabilityForEffect,
  sameRuntimeAdapterCompositionIdentity,
  unsupportedEffectAcknowledgement,
  validateAdapterDispatchHandle,
  validateRuntimeAdapterCompositionIdentity,
  validateRuntimeDispatchContext,
  validateRuntimeStartInspectionRequest,
  validateRuntimeStartRequest,
  validateRuntimeStartReceipt,
  validateRuntimeEffect,
  validateRuntimeTerminalResult,
  validateSupervisorFence,
  validateRuntimeCancellationResult,
  validateRuntimeEffectAcknowledgement,
} from './adapter.js';

export type LocalProcessWorktreeBinding = Readonly<{
  repositoryId: string;
  worktreeId: string | null;
  cwd: string;
}>;


export type LocalLaunchProfile = Readonly<{
  profileId: string;
  executable: string;
  executableIdentity: Readonly<{ realpath: string; dev: string; ino: string; contentSha256: string }>;
  executableKind: 'native' | 'interpreter' | 'git';
  allowedArgumentVectors?: readonly (readonly string[])[];
  interpreterScript?: string;
  interpreterScriptIdentity?: Readonly<{ realpath: string; dev: string; ino: string; contentSha256: string }>;
  fixedEnv: Readonly<Record<string, string>>;
  allowedWorktreeRoots: readonly string[];
  allowBoundExecutableSymlink?: boolean;
}>;

export type LocalProcessInvocation = Readonly<{
  profileId: string;
  args: readonly string[];
  timeoutMs?: number;
  killGraceMs?: number;
  maxOutputBytes?: number;
}>;

export type LocalWorktreeVerification = Readonly<{
  canonicalCwd: string;
  repositoryId: string;
  worktreeId: string | null;
  repositoryHeadSha: string;
  baseSha: string;
  headSha: string;
  clean: boolean;
  registered: boolean;
  ownedDirty?: boolean;
  unmerged?: boolean;
  checkoutOwned?: boolean;
  ancestry: readonly Readonly<{ path: string; dev: string; ino: string }>[];
}>;

type DurableOneShotRequest = Readonly<{
  argv: readonly string[];
  cwd: string;
  allowedCwds: readonly string[];
  env: Readonly<Record<string, string>>;
  envAllowlist: readonly string[];
  timeoutMs: number;
  killGraceMs: number;
  maxOutputBytes: number;
}>;
type DurableStartReservation = Readonly<{
  operationKey: string;
  fence: RuntimeStartReceipt['fence'];
  adapterIdentity: RuntimeAdapterCompositionIdentity;
  externalExecutionId: string;
  invokedAt: string;
}>;

type LocalExecutionState = 'reserved' | 'broker_ready' | 'running' | 'terminal' | 'cleanup_blocked';
export type LocalExecutionRecord = {
  adapterId: string;
  assignment: string;
  context: DispatchContext | null;
  contextDigest: string;
  startRequestHash: string;
  handle: AdapterDispatchHandle;
  state: LocalExecutionState;
  revision: number;
  sequence: number;
  heartbeatAt: string | null;
  request: DurableOneShotRequest;
  brokerAuthority: OneShotBrokerAuthority | null;
  processIdentity: OneShotProcessIdentity | null;
  startReservation: DurableStartReservation;
  startReceipt: RuntimeStartReceipt | null;
  launchIdentity: OneShotLaunchIdentity;
  rawResult: OneShotProcessResult | null;
  reapEvidence: OneShotReapEvidence | null;
  result: RuntimeTerminalResult | null;
  cleanupConfirmed: boolean;
};
type LocalEffectOperation = Readonly<{
  requestHash: string;
  receipt: RuntimeEffectAcknowledgement;
  nextStart?: Readonly<{ effect: RuntimeInstructionEffect; consumedByContextDigest: string | null }>;
  appliedReceipt?: RuntimeEffectAcknowledgement;
}>;

type LocalCancellationOperation = {
  requestHash: string;
  handle: AdapterDispatchHandle;
  reason: string;
  fence: SupervisorFence;
  receipt: RuntimeCancellationResult | null;
};

type LocalExecutionSnapshot = Readonly<{
  version: 7;
  storeId: string;
  authority: Readonly<{ parentDev: number; parentIno: number; fileDev: number; fileIno: number }>;
  sequence: number;
  previousChecksum: string | null;
  checksum: string;
  executions: readonly LocalExecutionRecord[];
  supervisorFences: readonly Readonly<{ adapterId: string; fence: SupervisorFence }>[];
  effectOperations: readonly (readonly [string, LocalEffectOperation])[];
  cancellationOperations: readonly (readonly [string, LocalCancellationOperation])[];
}>;
type LocalExecutionHead = Readonly<{
  version: 1;
  storeId: string;
  sequence: number;
  checksum: string;
  headChecksum: string;
}>;

function localHeadChecksum(value: Omit<LocalExecutionHead, 'headChecksum'>): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function snapshotChecksum(snapshot: Omit<LocalExecutionSnapshot, 'checksum'>): string {
  return createHash('sha256').update(JSON.stringify(snapshot), 'utf8').digest('hex');
}
export type LocalProcessRestartInspection = Readonly<{
  status: 'matching' | 'mismatch' | 'unknown';
  brokerAuthority: OneShotBrokerAuthority;
  observedAt: string;
}>;
export type LocalProcessReconciliation = Readonly<{
  status: 'reaped' | 'live' | 'unknown';
  brokerAuthority: OneShotBrokerAuthority;
  observedAt: string;
  reapEvidence: OneShotReapEvidence | null;
}>;
export type LocalProcessRestartReconciler = Readonly<{
  inspect: (authority: OneShotBrokerAuthority) => LocalProcessRestartInspection;
  reap: (authority: OneShotBrokerAuthority) => LocalProcessReconciliation;
}>;


export class LocalExecutionStore {
  readonly executions = new Map<string, LocalExecutionRecord>();
  readonly latestGenerations = new Map<string, number>();
  readonly supervisorFences = new Map<string, SupervisorFence>();
  readonly effectOperations = new Map<string, LocalEffectOperation>();
  readonly cancellationOperations = new Map<string, LocalCancellationOperation>();
  readonly filePath: string;
  private readonly lockPath: string;
  private readonly headPath: string;
  readonly authority: Readonly<{ parentDev: number; parentIno: number; fileDev: number; fileIno: number }>;
  storeId = '';
  private snapshotSequence = 0;
  private lastChecksum = '';
  private journalLength = 0;

  constructor(filePath: string) {
    if (typeof filePath !== 'string' || filePath.length === 0) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store requires an explicit durable file path');
    }
    this.filePath = path.resolve(filePath);
    this.lockPath = `${this.filePath}.lock`;
    this.headPath = `${this.filePath}.head`;
    const parentPath = path.dirname(this.filePath);
    if (fs.existsSync(parentPath) && fs.lstatSync(parentPath).isSymbolicLink()) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store parent must not be a symlink');
    }
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const created = !fs.existsSync(this.filePath);
    if (created) {
      const descriptor = fs.openSync(this.filePath, 'wx', 0o600);
      try {
        fs.writeFileSync(
          descriptor,
          `${JSON.stringify({ version: 7, storeId: randomUUID(), authority: null, sequence: 0, previousChecksum: null, checksum: '', executions: [], supervisorFences: [], effectOperations: [], cancellationOperations: [] })}\n`,
          'utf8',
        );
        fs.fsyncSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
    }
    const parentStat = fs.statSync(parentPath);
    const fileStat = fs.lstatSync(this.filePath);
    if (!parentStat.isDirectory() || !fileStat.isFile() || fileStat.isSymbolicLink()
      || (typeof process.getuid === 'function' && fileStat.uid !== process.getuid())
      || (fileStat.mode & 0o077) !== 0) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        'local execution store authority must be an owner-only regular file in a real directory',
      );
    }
    this.authority = Object.freeze({
      parentDev: parentStat.dev,
      parentIno: parentStat.ino,
      fileDev: fileStat.dev,
      fileIno: fileStat.ino,
    });
    const initial = JSON.parse(fs.readFileSync(this.filePath, 'utf8').split('\n')[0]!) as Record<string, unknown>;
    if (initial.authority === null) {
      const { checksum: _ignoredChecksum, ...initialBase } = initial;
      const base = { ...initialBase, authority: this.authority } as unknown as Omit<LocalExecutionSnapshot, 'checksum'>;
      const initialized: LocalExecutionSnapshot = { ...base, checksum: snapshotChecksum(base) };
      const descriptor = fs.openSync(this.filePath, 'r+');
      try {
        fs.ftruncateSync(descriptor, 0);
        fs.writeFileSync(descriptor, `${JSON.stringify(initialized)}\n`, 'utf8');
        fs.fsyncSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
    }
    if (created) {
      const initialized = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as LocalExecutionSnapshot;
      this.persistHead({
        version: 1,
        storeId: initialized.storeId,
        sequence: initialized.sequence,
        checksum: initialized.checksum,
      });
    } else if (!fs.existsSync(this.headPath)) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store monotonic head is missing');
    }
    this.hydrate();
  }

  refresh(): void {
    this.hydrate();
  }

  recordsForAdapter(adapterId: string): LocalExecutionRecord[] {
    this.hydrate();
    return [...this.executions.values()].filter((record) => record.adapterId === adapterId);
  }

  put(record: LocalExecutionRecord, supervisorFence: SupervisorFence | null = null): void {
    this.mutate(() => {
      const key = handleKey(record.handle);
      const existingOperation = [...this.executions.values()].find((candidate) =>
        candidate.adapterId === record.adapterId
        && candidate.startReservation.operationKey === record.startReservation.operationKey);
      if (existingOperation) {
        if (existingOperation.startRequestHash !== record.startRequestHash) {
          throw new RuntimeAdapterError(
            'invalid_runtime_contract',
            'start operation replay changed its canonical request during durable reservation',
          );
        }
        throw new RuntimeAdapterError(
          'invalid_runtime_contract',
          'start operation is already durably reserved and must be reconciled before replay',
        );
      }
      if (this.executions.has(key)) throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution handle collision');
      const latest = this.latestGenerations.get(record.assignment);
      if (latest !== undefined && latest >= record.handle.dispatchGeneration) {
        throw new RuntimeAdapterError('stale_generation', 'local execution generation reservation lost its compare-and-swap');
      }
      this.executions.set(key, record);
      this.latestGenerations.set(record.assignment, record.handle.dispatchGeneration);
      const acceptedFence = this.supervisorFences.get(record.adapterId);
      if (acceptedFence && supervisorFence === null) {
        throw new RuntimeAdapterError(
          'stale_generation',
          'current supervisor fence is required after start authority exists',
        );
      }
      if (supervisorFence) {
        if (acceptedFence && (supervisorFence.generation < acceptedFence.generation
          || (supervisorFence.generation === acceptedFence.generation
            && supervisorFence.ownerToken !== acceptedFence.ownerToken))) {
          throw new RuntimeAdapterError('stale_generation', 'start supervisor fence is stale or conflicts with durable authority');
        }
        if (!acceptedFence || supervisorFence.generation > acceptedFence.generation) {
          this.supervisorFences.set(record.adapterId, supervisorFence);
        }
      }
    });
  }

  update(record: LocalExecutionRecord): void {
    this.mutate(() => {
      const key = handleKey(record.handle);
      const durable = this.executions.get(key);
      if (!durable || durable.contextDigest !== record.contextDigest) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'cannot update an unknown or changed durable execution');
      }
      if (durable.revision !== record.revision) {
        throw new RuntimeAdapterError('stale_generation', 'durable execution revision changed before update');
      }
      record.revision += 1;
      this.executions.set(key, record);
      this.latestGenerations.set(record.assignment, record.handle.dispatchGeneration);
    });
  }
  withSupervisorFence<T>(
    adapterIdValue: string,
    fence: SupervisorFence | null,
    operation: () => T,
  ): T {
    const adapterId = expectString(adapterIdValue, 'adapterId');
    return this.mutate(() => {
      const accepted = this.supervisorFences.get(adapterId);
      if (accepted && fence === null) {
        throw new RuntimeAdapterError('stale_generation', 'current supervisor fence is required after authority exists');
      }
      if (fence && accepted && (fence.generation < accepted.generation
        || (fence.generation === accepted.generation && fence.ownerToken !== accepted.ownerToken))) {
        throw new RuntimeAdapterError(
          'stale_generation',
          'supervisor fence is older than or conflicts with the durable accepted fence',
        );
      }
      if (fence && (!accepted || fence.generation > accepted.generation)) {
        this.supervisorFences.set(adapterId, fence);
      }
      return operation();
    });
  }

  acceptSupervisorFence(adapterIdValue: string, fence: SupervisorFence): void {
    this.withSupervisorFence(adapterIdValue, fence, () => undefined);
  }


  private mutate<T>(operation: () => T): T {
    const ownerToken = randomUUID();
    let processBirthToken: string | null;
    try {
      processBirthToken = currentProcessBirthToken();
    } catch (error) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        `local execution store cannot establish exact lock-owner birth identity: ${(error as Error).message}`,
      );
    }
    if (processBirthToken === null) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store process disappeared before lock acquisition');
    }
    const lockValue = `${JSON.stringify({ version: 3, pid: process.pid, processBirthToken, ownerToken })}\n`;
    const temporary = `${this.lockPath}.${process.pid}.${ownerToken}.tmp`;
    const temporaryDescriptor = fs.openSync(temporary, 'wx', 0o600);
    let lock: number | null = null;
    try {
      fs.writeFileSync(temporaryDescriptor, lockValue, 'utf8');
      fs.fsyncSync(temporaryDescriptor);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          fs.linkSync(temporary, this.lockPath);
          lock = temporaryDescriptor;
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt !== 0) {
            throw new RuntimeAdapterError(
              'invalid_runtime_contract',
              `local execution store is locked by another authority: ${(error as Error).message}`,
            );
          }
          this.recoverStaleLock();
        }
      }
      if (lock === null) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store lock acquisition failed closed');
      }
      fs.unlinkSync(temporary);
      this.hydrate();
      const result = operation();
      this.persist();
      return result;
    } catch (error) {
      if (lock !== null) this.hydrate();
      throw error;
    } finally {
      if (lock !== null) {
        this.releaseLock(lock, lockValue);
        if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
      } else {
        fs.closeSync(temporaryDescriptor);
        if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
      }
    }
  }

  private releaseLock(descriptor: number, expectedValue: string): void {
    const descriptorStat = fs.fstatSync(descriptor);
    const lockStat = fs.lstatSync(this.lockPath);
    if (descriptorStat.dev !== lockStat.dev || descriptorStat.ino !== lockStat.ino
      || fs.readFileSync(this.lockPath, 'utf8') !== expectedValue) {
      fs.closeSync(descriptor);
      throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store lock authority changed while held');
    }
    fs.closeSync(descriptor);
    fs.unlinkSync(this.lockPath);
  }
  private recoverStaleLock(): void {
    let stat: fs.Stats;
    let serialized: string;
    try {
      stat = fs.lstatSync(this.lockPath);
      serialized = fs.readFileSync(this.lockPath, 'utf8');
    } catch (error) {
      throw new RuntimeAdapterError('invalid_runtime_contract', `local execution store lock authority is ambiguous: ${(error as Error).message}`);
    }
    if (!stat.isFile() || stat.isSymbolicLink()
      || (typeof process.getuid === 'function' && stat.uid !== process.getuid())
      || (stat.mode & 0o077) !== 0) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store lock authority is malformed or weakened');
    }
    let owner: { version: number; pid: number; processBirthToken: string; ownerToken: string };
    try {
      owner = JSON.parse(serialized) as {
        version: number;
        pid: number;
        processBirthToken: string;
        ownerToken: string;
      };
    } catch {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store lock owner is malformed');
    }
    if (JSON.stringify(Object.keys(owner).sort())
        !== JSON.stringify(['ownerToken', 'pid', 'processBirthToken', 'version'])
      || ![2, 3].includes(owner.version) || !Number.isSafeInteger(owner.pid) || owner.pid < 1
      || typeof owner.processBirthToken !== 'string' || owner.processBirthToken.length === 0
      || Buffer.byteLength(owner.processBirthToken) > 1_024
      || typeof owner.ownerToken !== 'string' || owner.ownerToken.length === 0) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store lock owner is malformed');
    }
    if (owner.version === 3 && !validCurrentPlatformBirthToken(owner.processBirthToken)) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        'local execution store lock owner lacks exact current-platform boot/process identity',
      );
    }
    let observedBirthToken: string | null;
    try {
      observedBirthToken = kernelProcessBirthToken(owner.pid);
    } catch (error) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        `local execution store lock owner birth identity is ambiguous: ${(error as Error).message}`,
      );
    }
    let legacyLinuxOwnerIsLive = false;
    try {
      const legacyLinuxStartTicks = owner.version === 2
        ? /^linux-proc-stat:([1-9]\d*)$/.exec(owner.processBirthToken)?.[1] ?? null
        : null;
      const observedLinuxStartTicks = observedBirthToken === null
        ? null
        : /^linux-proc-stat:[0-9a-f-]{36}:([1-9]\d*)$/.exec(observedBirthToken)?.[1] ?? null;
      legacyLinuxOwnerIsLive = legacyLinuxStartTicks !== null
        && observedLinuxStartTicks === legacyLinuxStartTicks
        && !linuxLockPredatesBoot(stat);
    } catch (error) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        `legacy local execution store lock identity is ambiguous: ${(error as Error).message}`,
      );
    }
    if (observedBirthToken === owner.processBirthToken || legacyLinuxOwnerIsLive) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store is locked by a live exact authority');
    }
    const current = fs.lstatSync(this.lockPath);
    if (current.dev !== stat.dev || current.ino !== stat.ino || fs.readFileSync(this.lockPath, 'utf8') !== serialized) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store stale lock changed during recovery');
    }
    fs.unlinkSync(this.lockPath);
  }

  private assertAuthority(): void {
    let parent: fs.Stats;
    let file: fs.Stats;
    try {
      parent = fs.statSync(path.dirname(this.filePath));
      file = fs.lstatSync(this.filePath);
    } catch (error) {
      throw new RuntimeAdapterError('invalid_runtime_contract', `local execution store authority was lost: ${(error as Error).message}`);
    }
    if (!file.isFile() || file.isSymbolicLink()
      || (typeof process.getuid === 'function' && file.uid !== process.getuid())
      || (file.mode & 0o077) !== 0
      || parent.dev !== this.authority.parentDev || parent.ino !== this.authority.parentIno
      || file.dev !== this.authority.fileDev || file.ino !== this.authority.fileIno) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store or parent authority was replaced or weakened');
    }
  }

  private hydrate(): void {
    this.assertAuthority();
    const headStat = fs.lstatSync(this.headPath);
    if (!headStat.isFile() || headStat.isSymbolicLink()
      || (typeof process.getuid === 'function' && headStat.uid !== process.getuid())
      || (headStat.mode & 0o077) !== 0) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution monotonic head authority was replaced or weakened');
    }
    let snapshot: LocalExecutionSnapshot;
    try {
      const headValue = JSON.parse(fs.readFileSync(this.headPath, 'utf8')) as LocalExecutionHead;
      if (!headValue || typeof headValue !== 'object'
        || JSON.stringify(Object.keys(headValue).sort()) !== JSON.stringify([
          'checksum', 'headChecksum', 'sequence', 'storeId', 'version',
        ])
        || headValue.version !== 1
        || typeof headValue.storeId !== 'string'
        || !Number.isSafeInteger(headValue.sequence) || headValue.sequence < 0
        || typeof headValue.checksum !== 'string'
        || typeof headValue.headChecksum !== 'string') {
        throw new Error('monotonic head is malformed');
      }
      const { headChecksum, ...headBase } = headValue;
      if (headChecksum !== localHeadChecksum(headBase)) throw new Error('monotonic head checksum is invalid');
      const bytes = fs.readFileSync(this.filePath);
      const lastNewline = bytes.lastIndexOf(0x0a);
      if (lastNewline < 0) throw new Error('no complete journal entry');
      this.journalLength = lastNewline + 1;
      const raw = bytes.subarray(0, this.journalLength).toString('utf8');
      const lines = raw.split('\n');
      const snapshots = lines.filter((line) => line.length > 0).map((line) =>
        JSON.parse(line) as LocalExecutionSnapshot);
      if (snapshots.length === 0) throw new Error('no complete journal entry');
      let previousChecksum: string | null = null;
      for (const [index, candidate] of snapshots.entries()) {
        if (!candidate || typeof candidate !== 'object'
          || JSON.stringify(Object.keys(candidate).sort()) !== JSON.stringify([
            'authority', 'cancellationOperations', 'checksum', 'effectOperations', 'executions',
            'previousChecksum', 'sequence', 'storeId', 'supervisorFences', 'version',
          ])
          || candidate.version !== 7
          || candidate.sequence !== index
          || candidate.previousChecksum !== previousChecksum
          || typeof candidate.checksum !== 'string') {
          throw new Error(`invalid journal chain at sequence ${index}`);
        }
        const { checksum, ...base } = candidate;
        if (checksum !== snapshotChecksum(base)) throw new Error(`invalid journal checksum at sequence ${index}`);
        previousChecksum = checksum;
      }
      const headed = snapshots.find((candidate) =>
        candidate.sequence === headValue.sequence && candidate.checksum === headValue.checksum);
      if (!headed || headed.storeId !== headValue.storeId) {
        throw new Error('journal is older than or divergent from its monotonic head');
      }
      snapshot = headed;
      this.journalLength = Buffer.byteLength(
        snapshots.slice(0, headValue.sequence + 1).map((candidate) => `${JSON.stringify(candidate)}\n`).join(''),
      );
    } catch (error) {
      throw new RuntimeAdapterError('invalid_runtime_contract', `local execution store cannot be hydrated: ${(error as Error).message}`);
    }
    if (!snapshot || typeof snapshot !== 'object'
      || snapshot.version !== 7
      || typeof snapshot.storeId !== 'string' || snapshot.storeId.length === 0
      || !sameCanonical(snapshot.authority, this.authority)
      || !Array.isArray(snapshot.executions)
      || !Array.isArray(snapshot.supervisorFences)
      || !Array.isArray(snapshot.effectOperations)
      || !Array.isArray(snapshot.cancellationOperations)) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store has an unsupported, replaced, or malformed snapshot');
    }
    if (this.storeId !== '' && this.storeId !== snapshot.storeId) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store identity changed');
    }
    this.storeId = snapshot.storeId;
    this.snapshotSequence = snapshot.sequence;
    this.lastChecksum = snapshot.checksum;
    this.executions.clear();
    this.latestGenerations.clear();
    this.supervisorFences.clear();
    this.effectOperations.clear();
    this.cancellationOperations.clear();
    for (const [index, entry] of snapshot.supervisorFences.entries()) {
      if (!entry || typeof entry !== 'object'
        || JSON.stringify(Object.keys(entry).sort()) !== JSON.stringify(['adapterId', 'fence'])) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store contains a malformed supervisor fence');
      }
      const adapterId = expectString(entry.adapterId, `localExecutionSnapshot.supervisorFences[${index}].adapterId`);
      if (this.supervisorFences.has(adapterId)) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store contains duplicate adapter supervisor fences');
      }
      this.supervisorFences.set(
        adapterId,
        validateSupervisorFence(entry.fence, `localExecutionSnapshot.supervisorFences[${index}].fence`),
      );
    }
    for (const [key, operation] of snapshot.effectOperations) {
      if (typeof key !== 'string' || this.effectOperations.has(key)
        || !operation || typeof operation !== 'object'
        || typeof operation.requestHash !== 'string') {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store contains malformed effect operations');
      }
      this.effectOperations.set(key, Object.freeze({
        requestHash: operation.requestHash,
        receipt: validateRuntimeEffectAcknowledgement(operation.receipt),
        ...(operation.nextStart === undefined ? {} : {
          nextStart: (() => {
            const effect = validateRuntimeEffect(operation.nextStart.effect);
            if (effect.kind !== 'instruction' || effect.delivery !== 'next_start'
              || operation.receipt.status !== 'queued'
              || operation.receipt.effectId !== effect.effectId
              || (operation.nextStart.consumedByContextDigest !== null
                && !/^[0-9a-f]{64}$/.test(operation.nextStart.consumedByContextDigest))) {
              throw new RuntimeAdapterError('invalid_runtime_contract', 'local next-start effect authority is malformed');
            }
            return Object.freeze({ effect, consumedByContextDigest: operation.nextStart.consumedByContextDigest });
          })(),
        }),
        ...(operation.appliedReceipt === undefined ? {} : {
          appliedReceipt: validateRuntimeEffectAcknowledgement(operation.appliedReceipt),
        }),
      }));
    }
    for (const [key, operation] of snapshot.cancellationOperations) {
      if (typeof key !== 'string' || this.cancellationOperations.has(key)
        || !operation || typeof operation !== 'object'
        || typeof operation.requestHash !== 'string'
        || typeof operation.reason !== 'string') {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store contains malformed cancellation operations');
      }
      this.cancellationOperations.set(key, {
        requestHash: operation.requestHash,
        handle: validateAdapterDispatchHandle(operation.handle),
        reason: operation.reason,
        fence: validateSupervisorFence(operation.fence),
        receipt: operation.receipt === null ? null : validateRuntimeCancellationResult(operation.receipt),
      });
    }
    for (const [index, record] of snapshot.executions.entries()) {
      const expectedKeys = [
        'adapterId', 'assignment', 'brokerAuthority', 'cleanupConfirmed', 'context', 'contextDigest', 'handle',
        'heartbeatAt', 'launchIdentity', 'processIdentity', 'rawResult', 'reapEvidence', 'request',
        'result', 'revision', 'sequence', 'startReceipt', 'startRequestHash', 'startReservation', 'state',
      ].sort();
      if (!record || typeof record !== 'object'
        || JSON.stringify(Object.keys(record).sort()) !== JSON.stringify(expectedKeys)
        || typeof record.assignment !== 'string'
        || !Number.isSafeInteger(record.revision) || record.revision < 1
        || !Number.isSafeInteger(record.sequence) || record.sequence < 1
        || !['reserved', 'broker_ready', 'running', 'terminal', 'cleanup_blocked'].includes(record.state)
        || typeof record.cleanupConfirmed !== 'boolean') {
        throw new RuntimeAdapterError('invalid_runtime_contract', `local execution store contains malformed record ${index}`);
      }
      const adapterId = expectString(record.adapterId, `localExecutionSnapshot.executions[${index}].adapterId`);
      const handle = validateAdapterDispatchHandle(record.handle, `localExecutionSnapshot.executions[${index}].handle`);
      if (handle.adapterId !== adapterId || record.assignment !== assignmentKey(adapterId, handle)) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution record assignment or adapter identity is forged');
      }
      if (!record.startReservation || typeof record.startReservation !== 'object') {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution start reservation is malformed');
      }
      const reservationWitness = validateRuntimeStartReceipt({
        ...record.startReservation,
        handle,
        completedAt: record.startReservation.invokedAt,
      }, `localExecutionSnapshot.executions[${index}].startReservation`);
      const startReservation: DurableStartReservation = Object.freeze({
        operationKey: reservationWitness.operationKey,
        fence: reservationWitness.fence,
        adapterIdentity: reservationWitness.adapterIdentity,
        externalExecutionId: reservationWitness.externalExecutionId,
        invokedAt: reservationWitness.invokedAt,
      });
      const receipt = record.startReceipt === null
        ? null
        : validateRuntimeStartReceipt(record.startReceipt, `localExecutionSnapshot.executions[${index}].startReceipt`);
      if (receipt) {
        assertDispatchHandleIdentity(handle, receipt.handle, `localExecutionSnapshot.executions[${index}].startReceipt.handle`);
      }
      const expectedIdentity = validateRuntimeAdapterCompositionIdentity({
        kind: 'runtime-adapter',
        adapterId,
        adapterAuthorityId: `${adapterId}:${snapshot.storeId}`,
        durableStorePath: this.filePath,
      });
      if (
        !sameRuntimeAdapterCompositionIdentity(startReservation.adapterIdentity, expectedIdentity)
        || (receipt !== null && !sameCanonical(
          startReservation,
          {
            operationKey: receipt.operationKey,
            fence: receipt.fence,
            adapterIdentity: receipt.adapterIdentity,
            externalExecutionId: receipt.externalExecutionId,
            invokedAt: receipt.invokedAt,
          },
        ))
      ) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution start reservation or receipt is bound to another authority');
      }
      if (typeof record.startRequestHash !== 'string' || !/^[0-9a-f]{64}$/.test(record.startRequestHash)) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution start request hash is malformed');
      }
      const context = record.context === null
        ? null
        : validateRuntimeDispatchContext(
          record.context,
          adapterId,
          [(record.context as DispatchContext).adapterCapability.capabilityId],
        );
      if (context && (digest(context) !== record.contextDigest || assignmentKey(adapterId, context) !== record.assignment)) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution record context digest or assignment is forged');
      }
      if (!record.request || typeof record.request !== 'object'
        || !Array.isArray(record.request.argv) || !Array.isArray(record.request.allowedCwds)
        || !record.request.env || typeof record.request.env !== 'object'
        || !Array.isArray(record.request.envAllowlist)
        || !Number.isSafeInteger(record.request.timeoutMs) || !Number.isSafeInteger(record.request.killGraceMs)
        || !Number.isSafeInteger(record.request.maxOutputBytes)) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution record request is malformed');
      }
      let launchIdentity: OneShotLaunchIdentity;
      try {
        launchIdentity = validateOneShotLaunchIdentity(
          record.launchIdentity,
          `localExecutionSnapshot.executions[${index}].launchIdentity`,
        );
      } catch {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution record launch or heartbeat identity is malformed');
      }
      if (record.heartbeatAt !== null && !Number.isFinite(Date.parse(record.heartbeatAt))) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution record launch or heartbeat identity is malformed');
      }
      const brokerAuthority = record.brokerAuthority === null
        ? null
        : validateBrokerAuthority(
          record.brokerAuthority,
          `localExecutionSnapshot.executions[${index}].brokerAuthority`,
        );
      const processIdentity = record.processIdentity === null
        ? null
        : validateOneShotProcessIdentity(record.processIdentity, `localExecutionSnapshot.executions[${index}].processIdentity`);
      const reconciliationIdentity = processIdentity ?? brokerAuthority?.processIdentity ?? null;
      const reapEvidence = record.reapEvidence === null
        ? null
        : reconciliationIdentity
          ? validateOneShotReapEvidence(
            record.reapEvidence,
            reconciliationIdentity,
            `localExecutionSnapshot.executions[${index}].reapEvidence`,
          )
          : (() => { throw new RuntimeAdapterError('invalid_runtime_contract', 'reap evidence has no durable containment identity'); })();
      const result = record.result === null
        ? null
        : validateRuntimeTerminalResult(record.result, `localExecutionSnapshot.executions[${index}].result`);
      if (record.rawResult !== null) {
        const raw = record.rawResult;
        const rawKeys = [
          'allowedCwds', 'argv', 'cwd', 'durationMs', 'env', 'envAllowlist', 'exitCode', 'finishedAt',
          'killGraceMs', 'launchIdentity', 'leaked', 'maxOutputBytes', 'noStartEvidence', 'observedSignal',
          'processIdentity', 'reapEvidence', 'signal', 'signalAttempts', 'startedAt', 'status', 'stderr',
          'stderrTruncated', 'stdout', 'stdoutTruncated', 'targetStarted', 'terminationSignals', 'timeoutMs',
          'treeReaped',
        ].sort();
        const rawIdentity = raw.processIdentity === null
          ? null
          : validateOneShotProcessIdentity(raw.processIdentity, `localExecutionSnapshot.executions[${index}].rawResult.processIdentity`);
        const rawReapEvidence = rawIdentity && raw.reapEvidence !== null
          ? validateOneShotReapEvidence(
            raw.reapEvidence,
            rawIdentity,
            `localExecutionSnapshot.executions[${index}].rawResult.reapEvidence`,
          )
          : null;
        const rawNoStartEvidence = rawIdentity && raw.noStartEvidence !== null
          ? validateOneShotNoStartEvidence(
            raw.noStartEvidence,
            rawIdentity,
            `localExecutionSnapshot.executions[${index}].rawResult.noStartEvidence`,
          )
          : null;
        if (!raw || typeof raw !== 'object'
          || JSON.stringify(Object.keys(raw).sort()) !== JSON.stringify(rawKeys)
          || typeof raw.stdout !== 'string' || typeof raw.stderr !== 'string'
          || Buffer.byteLength(raw.stdout) > record.request.maxOutputBytes
          || Buffer.byteLength(raw.stderr) > record.request.maxOutputBytes
          || !sameCanonical(raw.argv, record.request.argv) || raw.cwd !== record.request.cwd
          || !sameCanonical(raw.allowedCwds, record.request.allowedCwds)
          || !sameCanonical(raw.env, record.request.env)
          || !sameCanonical(raw.envAllowlist, record.request.envAllowlist)
          || raw.timeoutMs !== record.request.timeoutMs || raw.killGraceMs !== record.request.killGraceMs
          || raw.maxOutputBytes !== record.request.maxOutputBytes
          || !sameCanonical(raw.launchIdentity, launchIdentity)
          || typeof raw.targetStarted !== 'boolean'
          || (raw.targetStarted && (!processIdentity || !sameCanonical(rawIdentity, processIdentity)
            || rawNoStartEvidence !== null))
          || (!raw.targetStarted && (processIdentity !== null || rawIdentity === null
            || rawNoStartEvidence === null || rawReapEvidence === null))
          || (rawIdentity !== null && (brokerAuthority === null
            || !sameCanonical(rawIdentity, brokerAuthority.processIdentity)
            || (rawReapEvidence !== null
              && rawReapEvidence.containmentId !== brokerAuthority.containmentId)
            || (rawNoStartEvidence !== null
              && rawNoStartEvidence.containmentId !== brokerAuthority.containmentId)))
          || (!sameCanonical(raw.reapEvidence, rawReapEvidence)
            && !(record.state === 'terminal'
              && record.cleanupConfirmed
              && result?.status === 'cleanup_failed'
              && raw.reapEvidence === null
              && reapEvidence !== null))) {
          throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution raw result is malformed or not identity-bound');
        }
      }
      if ((record.rawResult === null) !== (result === null)
        && record.state !== 'cleanup_blocked'
        && !(record.state === 'terminal'
          && record.cleanupConfirmed
          && result?.status === 'cleanup_failed'
          && reapEvidence !== null)
        && result?.terminationCause !== 'reconciliation'
        && result?.terminationCause !== 'spawn_error') {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution raw/terminal result durability is contradictory');
      }
      if ((record.state === 'reserved' && (brokerAuthority !== null || processIdentity !== null || receipt !== null))
        || (record.state === 'broker_ready'
          && (brokerAuthority === null || processIdentity !== null || receipt !== null || result !== null))
        || (record.state === 'terminal') !== (result !== null && record.cleanupConfirmed)
        || (record.state === 'cleanup_blocked') !== (result?.status === 'cleanup_failed' && !record.cleanupConfirmed)
        || (record.state === 'running' && (brokerAuthority === null || processIdentity === null
          || !sameCanonical(processIdentity, brokerAuthority.processIdentity) || result !== null || receipt === null))
        || (record.state === 'cleanup_blocked' && reapEvidence !== null)
        || (record.cleanupConfirmed && reapEvidence === null && processIdentity !== null)
        || (receipt === null && processIdentity !== null)
        || (processIdentity !== null && (brokerAuthority === null
          || !sameCanonical(processIdentity, brokerAuthority.processIdentity)))
        || (result !== null && result.startedAt !== handle.startedAt)) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution record state/result/identity matrix is contradictory');
      }
      const hydrated = {
        ...record,
        adapterId,
        handle,
        context,
        brokerAuthority,
        launchIdentity,
        processIdentity,
        reapEvidence,
        result,
        startReservation,
        startReceipt: receipt,
      };
      const key = handleKey(handle);
      if (this.executions.has(key)) throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store contains duplicate handles');
      if ([...this.executions.values()].some((candidate) =>
        candidate.startReservation.operationKey === startReservation.operationKey
        && sameCanonical(candidate.startReservation.fence, startReservation.fence))) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store contains duplicate start operation reservations');
      }
      const latest = this.latestGenerations.get(hydrated.assignment);
      if (latest !== undefined && latest === handle.dispatchGeneration) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store contains duplicate assignment generations');
      }
      this.executions.set(key, hydrated);
      if (latest === undefined || handle.dispatchGeneration > latest) {
        this.latestGenerations.set(hydrated.assignment, handle.dispatchGeneration);
      }
    }
    for (const operation of this.effectOperations.values()) {
      if (operation.nextStart === undefined) {
        if (operation.appliedReceipt !== undefined) {
          throw new RuntimeAdapterError('invalid_runtime_contract', 'applied next-start receipt lacks its durable instruction');
        }
        continue;
      }
      const source = this.executions.get(handleKey(operation.receipt));
      if (!source || operation.requestHash !== digest({ handle: source.handle, effect: operation.nextStart.effect })) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'next-start receipt changed its exact source request');
      }
      const consumed = operation.nextStart.consumedByContextDigest;
      if ((consumed !== null) !== (operation.appliedReceipt !== undefined)) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'next-start receipt lacks its exact consumption boundary');
      }
      if (consumed !== null) {
        const successor = [...this.executions.values()].find((execution) =>
          execution.contextDigest === consumed && execution.assignment === source.assignment
          && execution.handle.dispatchGeneration > source.handle.dispatchGeneration);
        if (!successor?.startReceipt || !operation.appliedReceipt
          || Date.parse(operation.appliedReceipt.acknowledgedAt) < Date.parse(successor.startReceipt.completedAt)
          || !sameCanonical(operation.appliedReceipt, {
            ...operation.receipt, status: 'applied', acknowledgedAt: operation.appliedReceipt.acknowledgedAt,
          })) {
          throw new RuntimeAdapterError('invalid_runtime_contract', 'next-start acknowledgement is not bound to an exact started successor');
        }
      }
    }
  }

  private persist(): void {
    this.assertAuthority();
    const base: Omit<LocalExecutionSnapshot, 'checksum'> = {
      version: 7,
      storeId: this.storeId,
      authority: this.authority,
      sequence: this.snapshotSequence + 1,
      previousChecksum: this.lastChecksum,
      executions: [...this.executions.values()],
      supervisorFences: [...this.supervisorFences].map(([adapterId, fence]) => ({ adapterId, fence })),
      effectOperations: [...this.effectOperations],
      cancellationOperations: [...this.cancellationOperations],
    };
    const snapshot: LocalExecutionSnapshot = { ...base, checksum: snapshotChecksum(base) };
    let serialized: string;
    try {
      serialized = `${JSON.stringify(snapshot)}\n`;
    } catch (error) {
      throw new RuntimeAdapterError('invalid_runtime_contract', `local execution store rejected unserializable state: ${(error as Error).message}`);
    }
    const descriptor = fs.openSync(this.filePath, 'r+');
    try {
      const stat = fs.fstatSync(descriptor);
      if (stat.dev !== this.authority.fileDev || stat.ino !== this.authority.fileIno) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'local execution store descriptor authority changed');
      }
      fs.ftruncateSync(descriptor, this.journalLength);
      fs.writeSync(descriptor, serialized, this.journalLength, 'utf8');
      fs.fsyncSync(descriptor);
      this.persistHead({
        version: 1,
        storeId: snapshot.storeId,
        sequence: snapshot.sequence,
        checksum: snapshot.checksum,
      });
      this.snapshotSequence = snapshot.sequence;
      this.lastChecksum = snapshot.checksum;
      this.journalLength += Buffer.byteLength(serialized);
    } finally {
      fs.closeSync(descriptor);
    }
  }

  private persistHead(base: Omit<LocalExecutionHead, 'headChecksum'>): void {
    const value: LocalExecutionHead = { ...base, headChecksum: localHeadChecksum(base) };
    const temporary = `${this.headPath}.${process.pid}.${randomUUID()}.tmp`;
    const descriptor = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(descriptor, `${JSON.stringify(value)}\n`, 'utf8');
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    fs.renameSync(temporary, this.headPath);
    const directory = fs.openSync(path.dirname(this.headPath), 'r');
    try {
      fs.fsyncSync(directory);
    } finally {
      fs.closeSync(directory);
    }
  }
}

export function createLocalExecutionStore(filePath: string): LocalExecutionStore {
  return new LocalExecutionStore(filePath);
}

export type LocalProcessRuntimeAdapterOptions = Readonly<{
  adapterId?: string;
  capabilityIds?: readonly string[];
  bindings: readonly LocalProcessWorktreeBinding[];
  profiles: readonly LocalLaunchProfile[];
  resolveInvocation: (context: DispatchContext) => LocalProcessInvocation;
  verifyWorktree: (context: DispatchContext, binding: LocalProcessWorktreeBinding) => LocalWorktreeVerification;
  store: LocalExecutionStore;
  restartReconciler: LocalProcessRestartReconciler;
  runner?: ArgvOneShotRunner;
  now?: () => string;
  verifyProcessLive?: (record: LocalExecutionRecord) => boolean;
}>;

const CAPABILITIES: RuntimeCapabilities = Object.freeze({
  liveInstructions: false,
  nextStartInstructions: true,
  cooperativePause: false,
  cancellation: true,
  reassignment: true,
  worktreeContext: true,
});
const INTERPRETER_NAMES = new Set(['node', 'python', 'python3', 'ruby', 'perl', 'deno', 'bun', 'sh', 'bash', 'zsh']);
const EXECUTION_WRAPPERS = new Set(['env', 'xargs', 'command', 'setsid', 'nohup', 'sudo']);
const READ_ONLY_GIT_COMMANDS = new Set(['status', 'diff', 'show', 'log', 'rev-parse', 'ls-files', 'cat-file']);
const SAFE_GIT_FLAGS = new Set([
  '--porcelain', '--short', '--branch', '--no-renames', '--stat', '--name-only', '--name-status', '--oneline',
  '--decorate', '--no-decorate', '--no-pager', '--verify', '--quiet', '-q', '-s', '-z', '--cached', '--staged',
]);
const FORBIDDEN_ENV_KEYS = /^(?:PATH|NODE_OPTIONS|GIT_CONFIG|GIT_DIR|GIT_WORK_TREE|GIT_EXEC_PATH|GIT_TEMPLATE_DIR|GIT_PAGER|PAGER|LD_|DYLD_|BASH_ENV|ENV$)/i;

function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex'); }
function tupleKey(...parts: readonly (string | number | null)[]): string { return JSON.stringify(parts); }
function assignmentKey(adapterId: string, value: Pick<AdapterDispatchHandle, 'goalId' | 'taskId' | 'unitId'>): string {
  return tupleKey(adapterId, value.goalId, value.taskId, value.unitId);
}
function handleKey(value: Pick<AdapterDispatchHandle, 'adapterId' | 'handleId'>): string {
  return tupleKey(value.adapterId, value.handleId);
}
function sameCanonical(left: unknown, right: unknown): boolean { return JSON.stringify(left) === JSON.stringify(right); }
const DARWIN_LOCK_BIRTH_HELPER = String.raw`
import ctypes
import sys

class ProcBsdInfo(ctypes.Structure):
    _fields_ = [
        ("pbi_flags", ctypes.c_uint32), ("pbi_status", ctypes.c_uint32),
        ("pbi_xstatus", ctypes.c_uint32), ("pbi_pid", ctypes.c_uint32),
        ("pbi_ppid", ctypes.c_uint32), ("pbi_uid", ctypes.c_uint32),
        ("pbi_gid", ctypes.c_uint32), ("pbi_ruid", ctypes.c_uint32),
        ("pbi_rgid", ctypes.c_uint32), ("pbi_svuid", ctypes.c_uint32),
        ("pbi_svgid", ctypes.c_uint32), ("rfu_1", ctypes.c_uint32),
        ("pbi_comm", ctypes.c_char * 16), ("pbi_name", ctypes.c_char * 32),
        ("pbi_nfiles", ctypes.c_uint32), ("pbi_pgid", ctypes.c_uint32),
        ("pbi_pjobc", ctypes.c_uint32), ("e_tdev", ctypes.c_uint32),
        ("e_tpgid", ctypes.c_uint32), ("pbi_nice", ctypes.c_int32),
        ("pbi_start_tvsec", ctypes.c_uint64), ("pbi_start_tvusec", ctypes.c_uint64),
    ]

pid = int(sys.argv[1])
info = ProcBsdInfo()
size = ctypes.sizeof(info)
libproc = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
observed = libproc.proc_pidinfo(pid, 3, 0, ctypes.byref(info), size)
if size != 136 or observed != size or info.pbi_pid != pid or info.pbi_start_tvsec < 1 or info.pbi_start_tvusec > 999999:
    raise SystemExit(2)
sys.stdout.write("{}:{:06d}".format(info.pbi_start_tvsec, info.pbi_start_tvusec))
`;
function linuxBootId(): string {
  const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(bootId)) {
    throw new Error('Linux kernel boot identity is malformed');
  }
  return bootId;
}

function validCurrentPlatformBirthToken(value: string): boolean {
  if (process.platform === 'linux') {
    return /^linux-proc-stat:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:[1-9]\d*$/.test(value);
  }
  if (process.platform === 'darwin') {
    return /^darwin-proc-bsdinfo:[1-9]\d*:\d{6}$/.test(value);
  }
  if (process.platform === 'win32') {
    return /^windows-creation-filetime:[1-9]\d*$/.test(value);
  }
  return false;
}

function linuxLockPredatesBoot(stat: fs.Stats): boolean {
  if (process.platform !== 'linux') return false;
  const bootTimeLine = fs.readFileSync('/proc/stat', 'utf8').split('\n')
    .find((line) => line.startsWith('btime '));
  const bootTime = bootTimeLine?.slice('btime '.length);
  if (!bootTime || !/^[1-9]\d*$/.test(bootTime)) {
    throw new Error('Linux kernel boot time is malformed');
  }
  return stat.ctimeMs < Number(bootTime) * 1_000;
}

function kernelProcessBirthToken(pid: number): string | null {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return null;
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
  }
  if (process.platform === 'linux') {
    let serialized: string;
    try {
      serialized = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const closeParen = serialized.lastIndexOf(')');
    const fields = closeParen < 1 ? [] : serialized.slice(closeParen + 2).trim().split(/\s+/);
    const startTicks = fields[19];
    if (serialized.slice(0, serialized.indexOf(' ')) !== String(pid) || !startTicks || !/^[1-9]\d*$/.test(startTicks)) {
      throw new Error('Linux kernel process birth identity is malformed');
    }
    return `linux-proc-stat:${linuxBootId()}:${startTicks}`;
  }
  if (process.platform === 'darwin') {
    const observed = execFileSync('/usr/bin/python3', ['-I', '-c', DARWIN_LOCK_BIRTH_HELPER, String(pid)], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!/^[1-9]\d*:\d{6}$/.test(observed)) throw new Error('Darwin kernel process birth identity is malformed');
    return `darwin-proc-bsdinfo:${observed}`;
  }
  if (process.platform === 'win32') {
    const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const observed = execFileSync(
      powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`],
      { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    if (!/^[1-9]\d*$/.test(observed)) throw new Error('Windows kernel process birth identity is malformed');
    return `windows-creation-filetime:${observed}`;
  }
  throw new Error(`exact kernel process birth identity is unavailable on ${process.platform}`);
}
let cachedCurrentProcessBirthToken: string | null = null;

function currentProcessBirthToken(): string | null {
  if (cachedCurrentProcessBirthToken === null) {
    cachedCurrentProcessBirthToken = kernelProcessBirthToken(process.pid);
  }
  return cachedCurrentProcessBirthToken;
}

function validateBrokerAuthority(value: unknown, location: string): OneShotBrokerAuthority {
  if (!value || typeof value !== 'object'
    || JSON.stringify(Reflect.ownKeys(value).map(String).sort()) !== JSON.stringify(['containmentId', 'processIdentity'])) {
    throw new RuntimeAdapterError('invalid_runtime_contract', `${location} must contain exact broker identity and containment ID`);
  }
  const candidate = value as Record<string, unknown>;
  const processIdentity = validateOneShotProcessIdentity(candidate.processIdentity, `${location}.processIdentity`);
  if (typeof candidate.containmentId !== 'string' || candidate.containmentId.length === 0
    || Buffer.byteLength(candidate.containmentId) > 1_024) {
    throw new RuntimeAdapterError('invalid_runtime_contract', `${location}.containmentId must be bounded and non-empty`);
  }
  return Object.freeze({ processIdentity, containmentId: candidate.containmentId });
}
function descriptorSha256(descriptor: number): string {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  while (true) {
    const bytes = fs.readSync(descriptor, buffer, 0, buffer.length, position);
    if (bytes === 0) break;
    hash.update(buffer.subarray(0, bytes));
    position += bytes;
  }
  return hash.digest('hex');
}
type LaunchDescriptorOwner = Readonly<{
  executableFd: number;
  cwdFd: number;
  identity: OneShotLaunchIdentity;
  close: () => void;
}>;

function openLaunchDescriptorOwner(
  executable: string,
  cwd: string,
  profile: LocalLaunchProfile,
  cwdWitness: Readonly<{ dev: string; ino: string }> | undefined,
): LaunchDescriptorOwner {
  let executableFd: number | null = null;
  let cwdFd: number | null = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    let closeError: unknown;
    for (const descriptor of [executableFd, cwdFd]) {
      if (descriptor === null) continue;
      try {
        fs.closeSync(descriptor);
      } catch (error) {
        closeError ??= error;
      }
    }
    if (closeError) throw closeError;
  };
  try {
    executableFd = fs.openSync(executable, 'r');
    cwdFd = fs.openSync(cwd, 'r');
    const executableStat = fs.fstatSync(executableFd, { bigint: true });
    const cwdStat = fs.fstatSync(cwdFd, { bigint: true });
    const identity = validateOneShotLaunchIdentity({
      executable: {
        dev: executableStat.dev.toString(),
        ino: executableStat.ino.toString(),
        sha256: descriptorSha256(executableFd),
      },
      cwd: { dev: cwdStat.dev.toString(), ino: cwdStat.ino.toString() },
    });
    if (!executableStat.isFile() || !cwdStat.isDirectory()
      || executableStat.dev.toString() !== profile.executableIdentity.dev
      || executableStat.ino.toString() !== profile.executableIdentity.ino
      || identity.executable.sha256 !== profile.executableIdentity.contentSha256
      || !cwdWitness
      || cwdStat.dev.toString() !== cwdWitness.dev || cwdStat.ino.toString() !== cwdWitness.ino) {
      throw new RuntimeAdapterError('unsafe_invocation', 'descriptor-bound launch identity does not match its profile');
    }
    return Object.freeze({ executableFd, cwdFd, identity, close });
  } catch (error) {
    try {
      close();
    } catch (closeError) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        `launch descriptor cleanup failed after acquisition error: ${String(closeError)}; original error: ${String(error)}`,
      );
    }
    throw error;
  }
}
function immutableProfile(value: LocalLaunchProfile): LocalLaunchProfile {
  const profileId = expectString(value.profileId, 'profile.profileId');
  const executable = expectString(value.executable, 'profile.executable');
  const fixedEnv = Object.freeze(Object.fromEntries(
    Object.entries(value.fixedEnv).map(([key, item]) => [key, expectString(item, `profile.fixedEnv.${key}`)]),
  ));
  const allowedArgumentVectors = value.allowedArgumentVectors === undefined
    ? undefined
    : Object.freeze(value.allowedArgumentVectors.map((vector, vectorIndex) =>
      Object.freeze(vector.map((argument, argumentIndex) =>
        expectString(argument, `profile.allowedArgumentVectors[${vectorIndex}][${argumentIndex}]`)))));
  const allowedWorktreeRoots = Object.freeze(value.allowedWorktreeRoots.map((root, index) =>
    expectString(root, `profile.allowedWorktreeRoots[${index}]`)));
  const executableIdentity = Object.freeze({
    realpath: expectString(value.executableIdentity.realpath, 'profile.executableIdentity.realpath'),
    dev: expectString(value.executableIdentity.dev, 'profile.executableIdentity.dev'),
    ino: expectString(value.executableIdentity.ino, 'profile.executableIdentity.ino'),
    contentSha256: expectString(value.executableIdentity.contentSha256, 'profile.executableIdentity.contentSha256'),
  });
  return Object.freeze({
    profileId,
    executable,
    executableIdentity,
    executableKind: value.executableKind,
    ...(allowedArgumentVectors === undefined ? {} : { allowedArgumentVectors }),
    ...(value.interpreterScript === undefined
      ? {}
      : { interpreterScript: expectString(value.interpreterScript, 'profile.interpreterScript') }),
    ...(value.interpreterScriptIdentity === undefined
      ? {}
      : { interpreterScriptIdentity: Object.freeze({
        realpath: expectString(value.interpreterScriptIdentity.realpath, 'profile.interpreterScriptIdentity.realpath'),
        dev: expectString(value.interpreterScriptIdentity.dev, 'profile.interpreterScriptIdentity.dev'),
        ino: expectString(value.interpreterScriptIdentity.ino, 'profile.interpreterScriptIdentity.ino'),
        contentSha256: expectString(
          value.interpreterScriptIdentity.contentSha256,
          'profile.interpreterScriptIdentity.contentSha256',
        ),
      }) }),
    fixedEnv,
    allowedWorktreeRoots,
    ...(value.allowBoundExecutableSymlink === undefined
      ? {}
      : { allowBoundExecutableSymlink: value.allowBoundExecutableSymlink === true }),
  });
}
function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function physicalAncestry(canonicalPath: string, root: string): readonly Readonly<{ path: string; dev: string; ino: string }>[] {
  const entries: Readonly<{ path: string; dev: string; ino: string }>[] = [];
  let current = canonicalPath;
  while (true) {
    const stat = fs.statSync(current, { bigint: true });
    entries.push(Object.freeze({ path: current, dev: stat.dev.toString(), ino: stat.ino.toString() }));
    if (current === root) break;
    const parent = path.dirname(current);
    if (parent === current || !within(root, parent)) throw new RuntimeAdapterError('unsafe_invocation', 'worktree escaped its canonical root');
    current = parent;
  }
  return Object.freeze(entries);
}

function canonicalExecutable(profile: LocalLaunchProfile): string {
  if (!path.isAbsolute(profile.executable)) throw new RuntimeAdapterError('unsafe_invocation', 'launch profile executable must be absolute');
  const entry = fs.lstatSync(profile.executable);
  if (entry.isSymbolicLink() && !profile.allowBoundExecutableSymlink) {
    throw new RuntimeAdapterError('unsafe_invocation', 'launch profile executable symlinks require an explicit bound profile');
  }
  const canonical = fs.realpathSync(profile.executable);
  const stat = fs.statSync(canonical, { bigint: true });
  if (!stat.isFile()) throw new RuntimeAdapterError('unsafe_invocation', 'launch profile executable is not a regular file');
  if (!profile.executableIdentity) {
    throw new RuntimeAdapterError('unsafe_invocation', 'launch profile requires a canonical executable identity');
  }
  if (profile.executableIdentity.realpath !== canonical
    || profile.executableIdentity.dev !== stat.dev.toString()
    || profile.executableIdentity.ino !== stat.ino.toString()) {
    throw new RuntimeAdapterError('unsafe_invocation', 'launch profile executable identity drifted');
  }
  const name = path.basename(canonical).toLowerCase();
  if (EXECUTION_WRAPPERS.has(name)) {
    throw new RuntimeAdapterError('unsafe_invocation', 'execution wrappers cannot be launch-profile executables');
  }
  const prefix = Buffer.alloc(2);
  const descriptor = fs.openSync(canonical, 'r');
  try {
    fs.readSync(descriptor, prefix, 0, prefix.length, 0);
    if (profile.executableIdentity.contentSha256 !== descriptorSha256(descriptor)) {
      throw new RuntimeAdapterError('unsafe_invocation', 'launch profile executable content drifted');
    }
  } finally {
    fs.closeSync(descriptor);
  }
  if (prefix.equals(Buffer.from('#!')) && profile.executableKind !== 'interpreter') {
    throw new RuntimeAdapterError('unsafe_invocation', 'script executables require an explicitly interpreter-bound profile');
  }
  return canonical;
}

function validateGitArgs(args: readonly string[]): void {
  if (args.length === 0) throw new RuntimeAdapterError('unsafe_invocation', 'Git profile requires a read-only command');
  if (args.some((argument) => argument === '-c' || argument.startsWith('-c=') || argument.startsWith('--config-env')
    || argument.startsWith('--exec-path') || argument.startsWith('--git-dir') || argument.startsWith('--work-tree')
    || argument === '-C')) {
    throw new RuntimeAdapterError('unsafe_invocation', 'Git configuration, executable, and repository overrides are forbidden');
  }
  let index = 0;
  if (args[index] === '--no-pager') index += 1;
  const command = args[index] ?? '';
  if (!READ_ONLY_GIT_COMMANDS.has(command)) throw new RuntimeAdapterError('unsafe_invocation', `Git command is not read-only: ${command}`);
  for (const argument of args.slice(index + 1)) {
    if (argument.startsWith('-') && !SAFE_GIT_FLAGS.has(argument) && !/^--max-count=[1-9]\d*$/.test(argument)
      && !/^-n[1-9]\d*$/.test(argument)) {
      throw new RuntimeAdapterError('unsafe_invocation', `Git flag is not permitted by the profile grammar: ${argument}`);
    }
  }
}

export function validateLocalLaunch(profile: LocalLaunchProfile, invocation: LocalProcessInvocation): readonly string[] {
  if (profile.profileId !== invocation.profileId) throw new RuntimeAdapterError('unsafe_invocation', 'invocation profile identity mismatch');
  const executable = canonicalExecutable(profile);
  const args = invocation.args.map((argument, index) => {
    if (typeof argument !== 'string' || argument.length === 0 || argument.includes('\0')) {
      throw new RuntimeAdapterError('unsafe_invocation', `local process args[${index}] is invalid`);
    }
    return argument;
  });
  const executableName = path.basename(executable).toLowerCase();
  if (INTERPRETER_NAMES.has(executableName) && profile.executableKind !== 'interpreter') {
    throw new RuntimeAdapterError('unsafe_invocation', 'interpreter execution requires an explicitly interpreter-bound profile');
  }
  if (profile.executableKind === 'interpreter') {
    throw new RuntimeAdapterError(
      'unsafe_invocation',
      'interpreter profiles are unsupported until both interpreter and script can be descriptor-bound at launch',
    );
  }
  if (profile.executableKind === 'git') {
    if (executableName !== 'git' && executableName !== 'git.exe') {
      throw new RuntimeAdapterError('unsafe_invocation', 'Git profile must bind the canonical Git executable');
    }
    validateGitArgs(args);
  } else if (!(profile.allowedArgumentVectors ?? []).some((allowed) => sameCanonical(allowed, args))) {
    throw new RuntimeAdapterError('unsafe_invocation', 'argv is not one of the launch profile permitted vectors');
  }
  for (const [key, value] of Object.entries(profile.fixedEnv)) {
    if (FORBIDDEN_ENV_KEYS.test(key) || typeof value !== 'string' || value.includes('\0')
      || Buffer.byteLength(value) > 4_096 || key.length === 0 || key.includes('=') || key.includes('\0')) {
      throw new RuntimeAdapterError('unsafe_invocation', `launch profile environment key is forbidden: ${key}`);
    }
  }
  if (profile.executableKind === 'git') {
    const commandIndex = args[0] === '--no-pager' ? 1 : 0;
    const command = args[commandIndex]!;
    const commandArgs = args.slice(commandIndex + 1);
    const noExternalDrivers = command === 'diff' || command === 'show' || command === 'log'
      ? ['--no-ext-diff', '--no-textconv']
      : [];
    return Object.freeze([
      executable,
      '--no-pager',
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'diff.external=',
      '-c', 'core.pager=cat',
      '-c', `pager.${command}=cat`,
      command,
      ...noExternalDrivers,
      ...commandArgs,
    ]);
  }
  return Object.freeze([executable, ...args]);
}

export class LocalProcessRuntimeAdapter implements RuntimeAdapter {
  readonly adapterId: string;
  readonly capabilityIds: readonly string[];
  readonly capabilities = CAPABILITIES;
  private readonly bindings = new Map<string, LocalProcessWorktreeBinding>();
  private readonly profiles = new Map<string, LocalLaunchProfile>();
  private readonly active = new Map<string, { controller: AbortController; run: Promise<OneShotProcessResult> }>();
  private readonly backgroundFailures = new Map<string, unknown>();
  private readonly reconciledExecutions = new Set<string>();
  private readonly runner: ArgvOneShotRunner;
  private readonly now: () => string;

  private readonly compositionIdentity: RuntimeAdapterCompositionIdentity;
  constructor(private readonly options: LocalProcessRuntimeAdapterOptions) {
    this.adapterId = options.adapterId ?? 'local-process';
    this.capabilityIds = Object.freeze([...(options.capabilityIds ?? ['argv-one-shot'])]);
    if (this.capabilityIds.length === 0 || new Set(this.capabilityIds).size !== this.capabilityIds.length
      || this.capabilityIds.some((id) => typeof id !== 'string' || id.length === 0)) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'local adapter capability IDs must be unique non-empty strings');
    }
    if (!options.restartReconciler || typeof options.restartReconciler !== 'object'
      || JSON.stringify(Reflect.ownKeys(options.restartReconciler).map(String).sort())
        !== JSON.stringify(['inspect', 'reap'])
      || typeof options.restartReconciler.inspect !== 'function'
      || typeof options.restartReconciler.reap !== 'function') {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        'local adapter requires an exact inspect-then-reap restart containment reconciler',
      );
    }
    if (process.platform === 'win32' && !options.runner) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        'Windows local execution requires an injected job-backed runner with process-tree reap confirmation',
      );
    }
    this.runner = options.runner ?? createArgvOneShotRunner();
    this.now = options.now ?? (() => new Date().toISOString());
    for (const candidate of options.bindings) {
      const binding = Object.freeze({
        repositoryId: expectString(candidate.repositoryId, 'binding.repositoryId'),
        worktreeId: candidate.worktreeId === null ? null : expectString(candidate.worktreeId, 'binding.worktreeId'),
        cwd: path.resolve(expectString(candidate.cwd, 'binding.cwd')),
      });
      const key = this.bindingKey(binding.repositoryId, binding.worktreeId);
      if (this.bindings.has(key)) throw new RuntimeAdapterError('invalid_runtime_contract', `duplicate local worktree binding ${key}`);
      this.bindings.set(key, binding);
    }
    for (const candidate of options.profiles) {
      const profile = immutableProfile(candidate);
      if (this.profiles.has(profile.profileId)) throw new RuntimeAdapterError('invalid_runtime_contract', `duplicate launch profile ${profile.profileId}`);
      this.profiles.set(profile.profileId, profile);
    }
    this.compositionIdentity = validateRuntimeAdapterCompositionIdentity({
      kind: 'runtime-adapter',
      adapterId: this.adapterId,
      adapterAuthorityId: `${this.adapterId}:${this.options.store.storeId}`,
      durableStorePath: this.options.store.filePath,
    });
    this.reconcileStartup();
  }
  getCompositionIdentity(): RuntimeAdapterCompositionIdentity {
    this.options.store.refresh();
    const currentIdentity = validateRuntimeAdapterCompositionIdentity({
      kind: 'runtime-adapter',
      adapterId: this.adapterId,
      adapterAuthorityId: `${this.adapterId}:${this.options.store.storeId}`,
      durableStorePath: this.options.store.filePath,
    });
    if (!sameRuntimeAdapterCompositionIdentity(currentIdentity, this.compositionIdentity)) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'local adapter durable composition identity changed');
    }
    return this.compositionIdentity;
  }

  async start(value: unknown): Promise<RuntimeStartReceipt> {
    const startRequest = validateRuntimeStartRequest(value, this.adapterId, this.capabilityIds);
    const { context } = startRequest;
    const contextDigest = digest(context);
    const immutableStartRequestHash = digest(startRequest);
    const assignment = assignmentKey(this.adapterId, context);
    const replay = this.options.store.withSupervisorFence(
      this.adapterId,
      startRequest.fence.supervisorFence,
      () => [...this.options.store.executions.values()].find((record) =>
        record.adapterId === this.adapterId
        && record.startReservation.operationKey === startRequest.operationKey),
    );
    if (replay) {
      if (replay.startRequestHash !== immutableStartRequestHash) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'start operation replay changed its canonical request');
      }
      this.reconcileStartup();
      this.options.store.refresh();
      const reconciledReplay = [...this.options.store.executions.values()].find((record) =>
        record.adapterId === this.adapterId
        && record.startReservation.operationKey === startRequest.operationKey);
      if (!reconciledReplay) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'durable start reservation disappeared during reconciliation');
      }
      if (reconciledReplay.startReceipt) return reconciledReplay.startReceipt;
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        'durable launch reservation did not reach the authenticated target-started boundary',
      );
    }
    this.reconcileStartup();
    this.options.store.refresh();
    const assignmentRecords = this.options.store.recordsForAdapter(this.adapterId)
      .filter((record) =>
        record.handle.goalId === context.goalId
        && record.handle.taskId === context.taskId
        && record.handle.unitId === context.unitId)
      .sort((left, right) => right.handle.dispatchGeneration - left.handle.dispatchGeneration);
    const latest = this.options.store.latestGenerations.get(assignment);
    const prior = assignmentRecords[0];
    if (latest !== prior?.handle.dispatchGeneration) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        'dispatch generation fence does not match its durable execution',
      );
    }
    if (prior && context.dispatchGeneration < prior.handle.dispatchGeneration) {
      throw new RuntimeAdapterError('stale_generation', 'dispatch generation is stale');
    }
    if (prior?.handle.dispatchGeneration === context.dispatchGeneration) {
      if (prior.contextDigest !== contextDigest
        || (prior.context !== null && !sameCanonical(prior.context, context))) {
        throw new RuntimeAdapterError(
          'invalid_runtime_contract',
          'same-generation replay changed the canonical DispatchContext',
        );
      }
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        'dispatch generation replay changed its stable start operation key or fence',
      );
    }
    if (prior && (prior.state !== 'terminal'
      || !prior.cleanupConfirmed)) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        'prior process tree is not confirmed reaped; replacement is fenced',
      );
    }

    const binding = this.bindings.get(this.bindingKey(context.repositoryBinding.repositoryId, context.worktreeBinding.worktreeId));
    if (!binding || binding.repositoryId !== context.worktreeBinding.repositoryId) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'dispatch context has no exact local worktree binding');
    }
    const invocation = this.options.resolveInvocation(context);
    const profile = this.profiles.get(invocation.profileId);
    if (!profile) throw new RuntimeAdapterError('unsafe_invocation', `unknown launch profile ${invocation.profileId}`);
    const argv = validateLocalLaunch(profile, invocation);
    const firstWitness = this.verifyWorktree(context, binding, profile);
    const dispatchInputPath = this.prepareDispatchInput(context);
    const request: OneShotProcessRequest = Object.freeze({
      argv,
      cwd: firstWitness.canonicalCwd,
      allowedCwds: Object.freeze([firstWitness.canonicalCwd]),
      env: Object.freeze({ ...profile.fixedEnv, ZIGRIX_DISPATCH_CONTEXT_PATH: dispatchInputPath,
        ZIGRIX_DISPATCH_ACK_PATH: `${dispatchInputPath}.ack` }),
      envAllowlist: Object.freeze([...new Set([...Object.keys(profile.fixedEnv), 'ZIGRIX_DISPATCH_CONTEXT_PATH', 'ZIGRIX_DISPATCH_ACK_PATH'])]),
      timeoutMs: invocation.timeoutMs ?? 300_000,
      killGraceMs: invocation.killGraceMs ?? 2_000,
      maxOutputBytes: invocation.maxOutputBytes,
      signal: undefined,
    });
    const validatedRequest = validateOneShotProcessRequest(request);
    const secondWitness = this.verifyWorktree(context, binding, profile);
    if (!sameCanonical(firstWitness, secondWitness)) {
      throw new RuntimeAdapterError('unsafe_invocation', 'worktree identity drifted immediately before execution');
    }

    const startedAt = expectIsoTimestamp(this.now(), 'clock.now()');
    const cwdWitness = secondWitness.ancestry.find((entry) => entry.path === secondWitness.canonicalCwd);
    const handle = Object.freeze({
      adapterId: this.adapterId,
      handleId: `local-${randomUUID()}`,
      goalId: context.goalId,
      taskId: context.taskId,
      unitId: context.unitId,
      dispatchId: context.dispatchId,
      dispatchGeneration: context.dispatchGeneration,
      repositoryId: context.repositoryBinding.repositoryId,
      worktreeId: context.worktreeBinding.worktreeId,
      startedAt,
    } satisfies AdapterDispatchHandle);
    const startReservation: DurableStartReservation = Object.freeze({
      operationKey: startRequest.operationKey,
      fence: startRequest.fence,
      adapterIdentity: this.compositionIdentity,
      externalExecutionId: `launch-${randomUUID()}`,
      invokedAt: startedAt,
    });
    const controller = new AbortController();
    let resolveStarted!: (receipt: RuntimeStartReceipt) => void;
    let rejectStarted!: (error: unknown) => void;
    let startedAcknowledged = false;
    const targetStarted = new Promise<RuntimeStartReceipt>((resolve, reject) => {
      resolveStarted = resolve;
      rejectStarted = reject;
    });
    const descriptorOwner = openLaunchDescriptorOwner(
      argv[0]!,
      secondWitness.canonicalCwd,
      profile,
      cwdWitness,
    );
    const launchIdentity = descriptorOwner.identity;
    const record: LocalExecutionRecord = {
      adapterId: this.adapterId,
      assignment,
      context,
      contextDigest,
      startRequestHash: immutableStartRequestHash,
      handle,
      startReservation,
      startReceipt: null,
      launchIdentity,
      state: 'reserved',
      revision: 1,
      sequence: 1,
      heartbeatAt: null,
      request: Object.freeze({
        argv: validatedRequest.argv,
        cwd: validatedRequest.cwd,
        allowedCwds: validatedRequest.allowedCwds,
        env: validatedRequest.env,
        envAllowlist: validatedRequest.envAllowlist,
        timeoutMs: validatedRequest.timeoutMs,
        killGraceMs: validatedRequest.killGraceMs,
        maxOutputBytes: validatedRequest.maxOutputBytes,
      }),
      brokerAuthority: null,
      processIdentity: null,
      rawResult: null,
      reapEvidence: null,
      result: null,
      cleanupConfirmed: false,
    };
    const launchRequest: OneShotProcessRequest = Object.freeze({
      ...request,
      signal: controller.signal,
      launchAuthority: Object.freeze({
        executableFd: descriptorOwner.executableFd,
        cwdFd: descriptorOwner.cwdFd,
        identity: launchIdentity,
      }),
      onBrokerReady: (authority: OneShotBrokerAuthority) => {
        const validatedAuthority = validateBrokerAuthority(authority, 'runner.onBrokerReady');
        if (record.state !== 'reserved' || record.brokerAuthority !== null
          || record.processIdentity !== null || record.startReceipt !== null) {
          throw new RuntimeAdapterError('invalid_runtime_contract', 'runner repeated or reordered the broker-ready boundary');
        }
        record.brokerAuthority = validatedAuthority;
        record.state = 'broker_ready';
        record.sequence += 1;
        this.options.store.update(record);
      },
      onSpawn: (identity: OneShotProcessIdentity) => {
        let validatedIdentity: OneShotProcessIdentity;
        try {
          validatedIdentity = validateOneShotProcessIdentity(identity, 'runner.onSpawn.processIdentity');
        } catch (error) {
          this.markCleanupBlocked(
            record,
            `runner crossed target-started boundary without a valid process identity: ${error instanceof Error ? error.message : String(error)}`,
          );
          rejectStarted(error);
          throw error;
        }
        if (record.state !== 'broker_ready' || record.brokerAuthority === null
          || !sameCanonical(validatedIdentity, record.brokerAuthority.processIdentity)) {
          const error = new RuntimeAdapterError(
            'invalid_runtime_contract',
            'runner crossed target-started before durable exact broker containment authority',
          );
          rejectStarted(error);
          throw error;
        }
        if (startedAcknowledged || record.startReceipt !== null) {
          const error = new RuntimeAdapterError('invalid_runtime_contract', 'runner repeated the target-started boundary');
          rejectStarted(error);
          throw error;
        }
        record.processIdentity = validatedIdentity;
        record.startReceipt = validateRuntimeStartReceipt({
          ...record.startReservation,
          handle: record.handle,
          completedAt: expectIsoTimestamp(this.now(), 'clock.now()'),
        });
        record.state = 'running';
        record.sequence += 1;
        try {
          this.options.store.update(record);
          startedAcknowledged = true;
          resolveStarted(record.startReceipt);
        } catch (error) {
          rejectStarted(error);
          throw error;
        }
      },
    });
    try {
      this.options.store.put(record, startRequest.fence.supervisorFence);
    } catch (error) {
      descriptorOwner.close();
      throw error;
    }
    let run: Promise<OneShotProcessResult>;
    try {
      run = this.runner(launchRequest);
    } catch (error) {
      descriptorOwner.close();
      this.runnerFailure(record, error);
      rejectStarted(error);
      return targetStarted;
    }
    if (!run || typeof run.then !== 'function' || typeof run.catch !== 'function') {
      descriptorOwner.close();
      const error = new RuntimeAdapterError('invalid_runtime_contract', 'runner must return a Promise');
      this.runnerFailure(record, error);
      rejectStarted(error);
      return targetStarted;
    }
    const activeKey = handleKey(handle);
    this.active.set(activeKey, { controller, run });
    let settlement: Promise<void>;
    try {
      settlement = run.then(
      (result) => {
        try {
          this.complete(record, result);
          if (!startedAcknowledged) {
            rejectStarted(new RuntimeAdapterError(
              'invalid_runtime_contract',
              'runner returned authenticated no-start evidence; target execution was not started',
            ));
          }
        } catch (error) {
          this.runnerFailure(record, error, result);
          if (!startedAcknowledged) rejectStarted(error);
        } finally {
          descriptorOwner.close();
        }
      },
      (error) => {
        try {
          this.runnerFailure(record, error);
          if (!startedAcknowledged) rejectStarted(error);
        } finally {
          descriptorOwner.close();
        }
      },
      );
    } catch (error) {
      this.active.delete(activeKey);
      descriptorOwner.close();
      this.runnerFailure(record, error);
      if (!startedAcknowledged) rejectStarted(error);
      return targetStarted;
    }
    void Promise.resolve(settlement).catch((error: unknown) => {
      this.backgroundFailures.set(activeKey, error);
    });
    return targetStarted;
  }

  async inspectStart(value: unknown): Promise<RuntimeStartInspection> {
    const request = validateRuntimeStartInspectionRequest(value);
    const identity = this.getCompositionIdentity();
    if (!sameRuntimeAdapterCompositionIdentity(request.adapterIdentity, identity)) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        'start inspection requested a foreign adapter composition identity',
      );
    }
    return this.options.store.withSupervisorFence(this.adapterId, request.currentFence, () => {
      const record = [...this.options.store.executions.values()].find((candidate) =>
        candidate.adapterId === this.adapterId
        && candidate.startReservation.operationKey === request.operationKey);
      const inspectedAt = expectIsoTimestamp(this.now(), 'clock.now()');
      if (record?.startReceipt) {
        return Object.freeze({
          kind: 'runtime-started-inspection',
          operationKey: request.operationKey,
          adapterIdentity: identity,
          currentFence: request.currentFence,
          inspectedAt,
          receipt: record.startReceipt,
        });
      }
      if (record) {
        throw new RuntimeAdapterError(
          'invalid_runtime_contract',
          'durable start reservation has no exact started or absent proof',
        );
      }
      return Object.freeze({
        kind: 'runtime-start-absence-proof',
        operationKey: request.operationKey,
        adapterIdentity: identity,
        currentFence: request.currentFence,
        inspectedAt,
      });
    });
  }

  async observe(value: unknown, fenceValue: unknown): Promise<RuntimeObservation> {
    const handle = validateAdapterDispatchHandle(value);
    const fence = validateSupervisorFence(fenceValue);
    this.acceptSupervisorFence(handle, fence);
    this.reconcileStartup();
    const record = this.requireCurrentExecution(handle);
    if (record.state === 'running') {
      if (this.options.verifyProcessLive?.(record) === true) {
        record.heartbeatAt = expectIsoTimestamp(this.now(), 'clock.now()');
      }
      record.sequence += 1;
      this.options.store.update(record);
    }
    return Object.freeze({
      ...this.signalIdentity(handle), sequence: record.sequence, observedAt: expectIsoTimestamp(this.now(), 'clock.now()'),
      state: record.state === 'cleanup_blocked' ? 'leaked' : record.state === 'terminal' ? 'terminal' : 'running',
      heartbeatAt: record.state === 'running' ? record.heartbeatAt : null,
      terminalResult: this.observableTerminalResult(record),
    });
  }

  async cancel(
    operationKeyValue: unknown,
    value: unknown,
    reasonValue: string,
    fenceValue: unknown,
  ): Promise<RuntimeCancellationResult> {
    const requestedOperationKey = expectString(operationKeyValue, 'operationKey');
    const handle = validateAdapterDispatchHandle(value);
    const reason = expectString(reasonValue, 'reason');
    const fence = validateSupervisorFence(fenceValue);
    const immutableRequestHash = digest({ handle, reason });
    const key = tupleKey(this.adapterId, requestedOperationKey);
    const operation = this.options.store.withSupervisorFence(this.adapterId, fence, () => {
      const existing = this.options.store.cancellationOperations.get(key);
      if (existing) {
        if (existing.requestHash !== immutableRequestHash) {
          throw new RuntimeAdapterError('invalid_runtime_contract', 'cancellation operation replay changed its canonical request');
        }
        return existing;
      }
      this.currentExecutionFromHydratedStore(handle);
      const reserved: LocalCancellationOperation = {
        requestHash: immutableRequestHash,
        handle,
        reason,
        fence,
        receipt: null,
      };
      this.options.store.cancellationOperations.set(key, reserved);
      return reserved;
    });
    if (operation.receipt) return operation.receipt;
    this.reconcileStartup();

    const record = this.requireCurrentExecution(handle);
    if (record.state !== 'terminal' && record.state !== 'cleanup_blocked') {
      const active = this.active.get(handleKey(handle));
      if (!active) {
        this.markCleanupBlocked(record, 'live process tree has no local cancellation authority');
      } else {
        active.controller.abort(reason);
        try { await active.run; } catch (error) { this.runnerFailure(record, error); }
      }
    }
    const completed = this.requireCurrentExecution(handle);
    return this.options.store.withSupervisorFence(this.adapterId, fence, () => {
      const durable = this.options.store.cancellationOperations.get(key);
      if (!durable || durable.requestHash !== immutableRequestHash) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'durable cancellation reservation was lost');
      }
      if (durable.receipt) return durable.receipt;
      const terminalResult = this.observableTerminalResult(completed);
      const receipt = validateRuntimeCancellationResult({
        ...this.signalIdentity(handle),
        operationKey: requestedOperationKey,
        requestHash: immutableRequestHash,
        fence: durable.fence,
        status: completed.state === 'cleanup_blocked'
          ? 'cleanup_failed'
          : terminalResult?.status === 'cancelled'
            ? 'cancelled'
            : 'already_terminal',
        cancelledAt: terminalResult?.finishedAt ?? expectIsoTimestamp(this.now(), 'clock.now()'),
        reason,
      });
      durable.receipt = receipt;
      return receipt;
    });
  }

  async lookupCancellationReceipt(
    operationKeyValue: unknown,
    fenceValue: unknown,
  ): Promise<RuntimeCancellationResult | undefined> {
    const requestedOperationKey = expectString(operationKeyValue, 'operationKey');
    const fence = validateSupervisorFence(fenceValue);
    return this.options.store.withSupervisorFence(this.adapterId, fence, () =>
      this.options.store.cancellationOperations.get(tupleKey(this.adapterId, requestedOperationKey))?.receipt ?? undefined);
  }

  async applyEffect(
    operationKeyValue: unknown,
    handleValue: unknown,
    effectValue: unknown,
    fenceValue: unknown,
  ): Promise<RuntimeEffectAcknowledgement> {
    const requestedOperationKey = expectString(operationKeyValue, 'operationKey');
    const handle = validateAdapterDispatchHandle(handleValue);
    const effect = validateRuntimeEffect(effectValue);
    assertEffectIdentity(handle, effect);
    const fence = validateSupervisorFence(fenceValue);
    const immutableRequestHash = digest({ handle, effect });
    const key = tupleKey(this.adapterId, requestedOperationKey);
    return this.options.store.withSupervisorFence(this.adapterId, fence, () => {
      const existing = this.options.store.effectOperations.get(key);
      if (existing) {
        if (existing.requestHash !== immutableRequestHash) {
          throw new RuntimeAdapterError('invalid_runtime_contract', 'effect operation replay changed its canonical request');
        }
        return existing.receipt;
      }
      const execution = this.currentExecutionFromHydratedStore(handle);
      const capability = capabilityForEffect(effect);
      if (effect.kind === 'instruction' && effect.delivery === 'next_start') {
        const acknowledgedAt = expectIsoTimestamp(this.now(), 'clock.now()');
        const live = execution.state === 'running';
        const receipt = validateRuntimeEffectAcknowledgement({
          ...this.signalIdentity(handle), operationKey: requestedOperationKey,
          requestHash: immutableRequestHash, fence, effectId: effect.effectId,
          status: live ? 'queued' : 'rejected', acknowledgedAt,
          reason: live ? null : 'execution is no longer live',
        });
        this.options.store.effectOperations.set(key, Object.freeze({
          requestHash: immutableRequestHash, receipt,
          ...(live ? { nextStart: { effect, consumedByContextDigest: null } } : {}),
        }));
        return receipt;
      }
      const receipt = validateRuntimeEffectAcknowledgement(unsupportedEffectAcknowledgement(
        requestedOperationKey,
        immutableRequestHash,
        fence,
        handle,
        effect,
        expectIsoTimestamp(this.now(), 'clock.now()'),
        capability,
      ));
      this.options.store.effectOperations.set(key, Object.freeze({
        requestHash: immutableRequestHash,
        receipt,
      }));
      return receipt;
    });
  }

  async lookupEffectReceipt(
    operationKeyValue: unknown,
    fenceValue: unknown,
  ): Promise<RuntimeEffectAcknowledgement | undefined> {
    const requestedOperationKey = expectString(operationKeyValue, 'operationKey');
    const fence = validateSupervisorFence(fenceValue);
    return this.options.store.withSupervisorFence(this.adapterId, fence, () => {
      const key = tupleKey(this.adapterId, requestedOperationKey);
      let operation = this.options.store.effectOperations.get(key);
      if (operation?.nextStart && operation.nextStart.consumedByContextDigest === null) {
        const nextStart = operation.nextStart;
        const successor = [...this.options.store.executions.values()].find((execution) =>
          execution.assignment === assignmentKey(this.adapterId, nextStart.effect)
          && execution.handle.dispatchGeneration > nextStart.effect.dispatchGeneration
          && execution.startReceipt !== null
          && this.hasDispatchInputAcknowledgement(execution, nextStart.effect));
        if (successor) {
          operation = { ...operation,
            nextStart: { ...nextStart, consumedByContextDigest: successor.contextDigest },
            appliedReceipt: validateRuntimeEffectAcknowledgement({ ...operation.receipt, status: 'applied',
              acknowledgedAt: expectIsoTimestamp(this.now(), 'clock.now()') }),
          };
          this.options.store.effectOperations.set(key, operation);
        }
      }
      return operation?.appliedReceipt ?? operation?.receipt;
    });
  }

  private hasDispatchInputAcknowledgement(record: LocalExecutionRecord, effect: RuntimeInstructionEffect): boolean {
    const inputPath = record.request.env.ZIGRIX_DISPATCH_CONTEXT_PATH;
    const acknowledgementPath = record.request.env.ZIGRIX_DISPATCH_ACK_PATH;
    if (!inputPath || acknowledgementPath !== `${inputPath}.ack` || !fs.existsSync(acknowledgementPath)) return false;
    const read = (filePath: string) => {
      const descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const stat = fs.fstatSync(descriptor);
        if (!stat.isFile() || stat.size > 16_777_216) {
          throw new RuntimeAdapterError('invalid_runtime_contract', 'dispatch acknowledgement is not a bounded regular file');
        }
        return fs.readFileSync(descriptor, 'utf8');
      } finally { fs.closeSync(descriptor); }
    };
    const inputBytes = read(inputPath);
    if (path.basename(inputPath) !== `${digest(inputBytes)}.json` || read(acknowledgementPath) !== inputBytes) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'dispatch acknowledgement changed the immutable input bytes');
    }
    const input = JSON.parse(inputBytes) as { context: unknown; instructions: Array<{ effectId: string; instruction: string }> };
    const context = validateRuntimeDispatchContext(input.context, this.adapterId, this.capabilityIds);
    if (digest(context) !== record.contextDigest || !context.acknowledgedNextStartInstructions.includes(effect.effectId)
      || !input.instructions.some((instruction) => instruction.effectId === effect.effectId && instruction.instruction === effect.instruction)) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'dispatch acknowledgement does not bind the exact consuming dispatch and instruction');
    }
    return true;
  }

  private prepareDispatchInput(context: DispatchContext): string {
    this.options.store.refresh();
    const instructions = context.acknowledgedNextStartInstructions.map((effectId) => {
      const matches = [...this.options.store.effectOperations.values()].filter((operation) =>
        operation.nextStart?.effect.effectId === effectId
        && operation.nextStart.consumedByContextDigest === null
        && assignmentKey(operation.receipt.adapterId, operation.nextStart.effect) === assignmentKey(this.adapterId, context)
        && operation.nextStart.effect.dispatchGeneration < context.dispatchGeneration);
      if (matches.length !== 1 || matches[0]?.nextStart === undefined) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'next-start instruction lacks one exact durable consumer binding');
      }
      return { effectId, instruction: matches[0].nextStart.effect.instruction };
    });
    const content = `${JSON.stringify({ schemaVersion: 1, kind: 'runtime_dispatch_input', context, instructions })}\n`;
    const root = `${this.options.store.filePath}.inputs`;
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(root).isSymbolicLink()) {
      throw new RuntimeAdapterError('unsafe_invocation', 'dispatch input directory cannot be a symlink');
    }
    const inputPath = path.join(fs.realpathSync(root), `${digest(content)}.json`);
    if (fs.existsSync(inputPath)) {
      if (fs.lstatSync(inputPath).isSymbolicLink() || fs.readFileSync(inputPath, 'utf8') !== content
        || (fs.statSync(inputPath).mode & 0o222) !== 0) {
        throw new RuntimeAdapterError('unsafe_invocation', 'immutable dispatch input changed');
      }
    } else {
      const descriptor = fs.openSync(inputPath, 'wx', 0o400);
      try { fs.writeFileSync(descriptor, content); fs.fsyncSync(descriptor); }
      finally { fs.closeSync(descriptor); }
      const directory = fs.openSync(root, 'r');
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    }
    return inputPath;
  }

  private verifyWorktree(context: DispatchContext, binding: LocalProcessWorktreeBinding, profile: LocalLaunchProfile): LocalWorktreeVerification {
    const witness = this.options.verifyWorktree(context, binding);
    const canonicalCwd = fs.realpathSync(binding.cwd);
    if (fs.lstatSync(binding.cwd).isSymbolicLink() || path.resolve(binding.cwd) !== canonicalCwd) {
      throw new RuntimeAdapterError('unsafe_invocation', 'worktree binding must be a canonical non-symlink path');
    }
    if (witness.canonicalCwd !== canonicalCwd || witness.repositoryId !== context.repositoryBinding.repositoryId
      || witness.worktreeId !== context.worktreeBinding.worktreeId || witness.repositoryHeadSha !== context.repositoryBinding.headSha
      || witness.baseSha !== context.worktreeBinding.baseSha || witness.headSha !== context.worktreeBinding.headSha
      || (!witness.clean && (witness.ownedDirty !== true || witness.unmerged !== false)) || witness.unmerged === true
      || (context.worktreeBinding.worktreeId === null ? witness.checkoutOwned !== true || witness.registered : !witness.registered)) {
      throw new RuntimeAdapterError('unsafe_invocation', 'physical worktree verification does not match the DispatchContext snapshot');
    }
    const roots = profile.allowedWorktreeRoots.map((root) => {
      if (!path.isAbsolute(root) || fs.realpathSync(root) !== root) {
        throw new RuntimeAdapterError('unsafe_invocation', 'launch profile worktree roots must be canonical absolute paths');
      }
      return root;
    });
    const root = roots.find((candidate) => within(candidate, canonicalCwd));
    if (!root) throw new RuntimeAdapterError('unsafe_invocation', 'worktree is outside the launch profile canonical roots');
    const observedAncestry = physicalAncestry(canonicalCwd, root);
    if (!sameCanonical(witness.ancestry, observedAncestry)) throw new RuntimeAdapterError('unsafe_invocation', 'worktree inode ancestry drifted');
    return Object.freeze({ ...witness, canonicalCwd, ancestry: observedAncestry });
  }

  private complete(record: LocalExecutionRecord, resultValue: OneShotProcessResult): void {
    record = this.requireCurrentExecution(record.handle);
    if (record.result) return;
    const result = this.validateRunnerResult(record, resultValue);
    const terminal = this.toTerminalResult(record.handle, result);
    record.rawResult = result;
    record.reapEvidence = result.targetStarted ? result.reapEvidence : null;
    record.result = terminal;
    record.cleanupConfirmed = result.treeReaped === true && result.leaked === false;
    record.state = record.cleanupConfirmed ? 'terminal' : 'cleanup_blocked';
    record.sequence += 1;
    record.context = null;
    this.active.delete(handleKey(record.handle));
    this.options.store.update(record);
  }

  private runnerFailure(record: LocalExecutionRecord, error: unknown, rawResult?: OneShotProcessResult): void {
    record = this.requireCurrentExecution(record.handle);
    if (record.result) return;
    let rawDiagnostic = '';
    if (rawResult !== undefined) {
      const candidate = rawResult as unknown as Record<string, unknown>;
      const rawStderr = typeof candidate.stderr === 'string'
        ? Buffer.from(candidate.stderr.slice(0, 32_768)).subarray(0, 32_768).toString('utf8')
        : '<unavailable>';
      rawDiagnostic = `; runner result status=${String(candidate.status)} stderr=${rawStderr}`;
    }
    const message = `runner contract failed after launch reservation: ${
      error instanceof Error ? error.message : String(error)
    }${rawDiagnostic}`;
    this.markCleanupBlocked(record, message);
    this.active.delete(handleKey(record.handle));
  }

  private markCleanupBlocked(record: LocalExecutionRecord, message: string): void {
    if (record.state === 'cleanup_blocked') {
      if (record.result?.status !== 'cleanup_failed' || record.cleanupConfirmed) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'durable cleanup-blocked evidence is contradictory');
      }
      const causeDigest = createHash('sha256').update(message, 'utf8').digest('hex');
      const marker = `\n[cleanup-cause:${causeDigest}] `;
      if (record.result.stderr.includes(marker)) return;
      const previous = Buffer.from(record.result.stderr);
      const addition = Buffer.from(`${marker}${message}`);
      const available = Math.max(0, 65_536 - previous.length);
      let appended = addition.subarray(0, available).toString('utf8');
      while (Buffer.byteLength(appended) > available) appended = appended.slice(0, -1);
      record.result = validateRuntimeTerminalResult({
        ...record.result,
        stderr: `${record.result.stderr}${appended}`,
        stderrTruncated: record.result.stderrTruncated || addition.length > Buffer.byteLength(appended),
      });
      record.sequence += 1;
      this.options.store.update(record);
      return;
    }
    const finishedAt = expectIsoTimestamp(this.now(), 'clock.now()');
    const messageBytes = Buffer.from(message);
    let bounded = messageBytes.subarray(0, 65_536).toString('utf8');
    while (Buffer.byteLength(bounded) > 65_536) bounded = bounded.slice(0, -1);
    record.result = validateRuntimeTerminalResult({
      ...this.signalIdentity(record.handle),
      resultId: `result-${record.handle.handleId}`,
      status: 'cleanup_failed',
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: bounded,
      stdoutTruncated: false,
      stderrTruncated: messageBytes.length > Buffer.byteLength(bounded),
      cleanupConfirmed: false,
      leaked: true,
      attemptedSignals: [],
      terminationCause: 'cleanup_failure',
      processStartedAt: record.startReceipt === null ? null : record.handle.startedAt,
      observedSignal: null,
      startedAt: record.handle.startedAt,
      finishedAt,
    });
    record.state = 'cleanup_blocked';
    record.cleanupConfirmed = false;
    record.sequence += 1;
    record.context = null;
    this.options.store.update(record);
  }

  private validateRunnerResult(record: LocalExecutionRecord, value: OneShotProcessResult): OneShotProcessResult {
    if (!value || typeof value !== 'object') {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'runner returned no structured result');
    }
    const expectedKeys = [
      'allowedCwds', 'argv', 'cwd', 'durationMs', 'env', 'envAllowlist', 'exitCode', 'finishedAt',
      'killGraceMs', 'launchIdentity', 'leaked', 'maxOutputBytes', 'noStartEvidence', 'observedSignal',
      'processIdentity', 'reapEvidence', 'signal', 'signalAttempts', 'startedAt', 'status', 'stderr',
      'stderrTruncated', 'stdout', 'stdoutTruncated', 'targetStarted', 'terminationSignals', 'timeoutMs',
      'treeReaped',
    ].sort();
    if (JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(expectedKeys)
      || typeof value.stdout !== 'string' || typeof value.stderr !== 'string'
      || Buffer.byteLength(value.stdout) > record.request.maxOutputBytes
      || Buffer.byteLength(value.stderr) > record.request.maxOutputBytes) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'runner result is not exact or exceeds the request output limit');
    }
    if (!sameCanonical(value.argv, record.request.argv)
      || value.cwd !== record.request.cwd
      || !sameCanonical(value.allowedCwds, record.request.allowedCwds)
      || !sameCanonical(value.env, record.request.env)
      || !sameCanonical(value.envAllowlist, record.request.envAllowlist)
      || value.timeoutMs !== record.request.timeoutMs
      || value.killGraceMs !== record.request.killGraceMs
      || value.maxOutputBytes !== record.request.maxOutputBytes
      || !sameCanonical(value.launchIdentity, record.launchIdentity)) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'runner result does not match its exact descriptor-bound launch request');
    }
    const resultIdentity = value.processIdentity === null
      ? null
      : validateOneShotProcessIdentity(value.processIdentity, 'runnerResult.processIdentity');
    const noStartEvidence = resultIdentity && value.noStartEvidence !== null
      ? validateOneShotNoStartEvidence(value.noStartEvidence, resultIdentity, 'runnerResult.noStartEvidence')
      : null;
    const brokerAuthority = record.brokerAuthority;
    if (typeof value.targetStarted !== 'boolean'
      || brokerAuthority === null || resultIdentity === null
      || !sameCanonical(resultIdentity, brokerAuthority.processIdentity)
      || (value.targetStarted && (!record.processIdentity || !record.startReceipt
        || !sameCanonical(record.processIdentity, resultIdentity) || noStartEvidence !== null))
      || (!value.targetStarted && (record.processIdentity !== null || record.startReceipt !== null
        || noStartEvidence === null
        || !['cancelled', 'failed', 'spawn_error', 'timed_out'].includes(value.status)))) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        'runner result does not match the authenticated target-started or no-start boundary',
      );
    }
    if (!Array.isArray(value.signalAttempts)
      || !Array.isArray(value.terminationSignals)
      || !sameCanonical(value.terminationSignals, value.signalAttempts.map((attempt) => attempt.signal))
      || value.signalAttempts.some((attempt) => !attempt || typeof attempt !== 'object'
        || !['SIGTERM', 'SIGKILL'].includes(attempt.signal) || typeof attempt.accepted !== 'boolean')) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'runner result has malformed signal-attempt evidence');
    }
    const cleanupFailed = value.status === 'cleanup_failed';
    const reapEvidence = resultIdentity && value.reapEvidence !== null
      ? validateOneShotReapEvidence(value.reapEvidence, resultIdentity, 'runnerResult.reapEvidence')
      : null;
    if ((reapEvidence !== null && reapEvidence.containmentId !== brokerAuthority.containmentId)
      || (noStartEvidence !== null
        && noStartEvidence.containmentId !== brokerAuthority.containmentId)) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        'runner containment evidence is not bound to the durable broker authority',
      );
    }
    if (value.targetStarted
      ? (value.treeReaped !== !cleanupFailed || value.leaked !== cleanupFailed
        || value.treeReaped !== (reapEvidence !== null))
      : (value.treeReaped !== true || value.leaked !== false || reapEvidence === null
        || noStartEvidence === null
        || noStartEvidence.observedAt !== reapEvidence.observedAt
        || noStartEvidence.backend !== reapEvidence.backend
        || noStartEvidence.containmentId !== reapEvidence.containmentId)) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'runner result has inconsistent identity-bound containment evidence');
    }
    if (!Number.isSafeInteger(value.durationMs) || value.durationMs < 0
      || typeof value.stdoutTruncated !== 'boolean' || typeof value.stderrTruncated !== 'boolean'
      || !Number.isFinite(Date.parse(value.startedAt)) || !Number.isFinite(Date.parse(value.finishedAt))
      || Date.parse(value.finishedAt) < Date.parse(value.startedAt)) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'runner result has malformed duration, timestamp, or truncation evidence');
    }
    let serialized: string;
    try {
      serialized = JSON.stringify(value);
    } catch (error) {
      throw new RuntimeAdapterError('invalid_runtime_contract', `runner result is not serializable: ${(error as Error).message}`);
    }
    if (Buffer.byteLength(serialized) > (record.request.maxOutputBytes * 2) + 1_048_576) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'runner result exceeds its bounded durable representation');
    }
    return Object.freeze(JSON.parse(serialized) as OneShotProcessResult);
  }

  private toTerminalResult(handle: AdapterDispatchHandle, result: OneShotProcessResult): RuntimeTerminalResult {
    const status: RuntimeTerminalResult['status'] = !result.targetStarted
      ? 'failed'
      : result.status === 'success'
        ? 'succeeded'
        : result.status === 'timed_out'
          ? 'timed_out'
          : result.status === 'cancelled'
            ? 'cancelled'
            : result.status === 'cleanup_failed'
              ? 'cleanup_failed'
              : 'failed';
    const terminationCause: RuntimeTerminalResult['terminationCause'] = !result.targetStarted
      ? 'spawn_error'
      : result.status === 'success'
        ? 'exited'
        : result.status === 'timed_out'
          ? 'timeout'
          : result.status === 'cancelled'
            ? 'cancellation'
            : result.status === 'spawn_error'
              ? 'spawn_error'
              : result.status === 'cleanup_failed'
                ? 'cleanup_failure'
                : result.signal === null ? 'exited' : 'signalled';
    return validateRuntimeTerminalResult({
      ...this.signalIdentity(handle),
      resultId: `result-${handle.handleId}`,
      status,
      exitCode: result.targetStarted ? result.exitCode : null,
      signal: result.targetStarted ? result.signal : null,
      stdout: result.stdout,
      stderr: result.stderr,
      stdoutTruncated: result.stdoutTruncated,
      stderrTruncated: result.stderrTruncated,
      cleanupConfirmed: result.treeReaped === true,
      leaked: result.leaked,
      attemptedSignals: result.targetStarted ? result.terminationSignals : [],
      terminationCause,
      processStartedAt: result.targetStarted ? result.startedAt : null,
      observedSignal: result.targetStarted ? result.observedSignal : null,
      startedAt: handle.startedAt,
      finishedAt: result.finishedAt,
    });
  }

  private observableTerminalResult(record: LocalExecutionRecord): RuntimeTerminalResult | null {
    if (record.state !== 'terminal'
      || record.result?.status !== 'cleanup_failed'
      || !record.cleanupConfirmed
      || record.reapEvidence === null) {
      return record.result;
    }
    return validateRuntimeTerminalResult({
      ...this.signalIdentity(record.handle),
      resultId: `result-${record.handle.handleId}`,
      status: 'failed',
      terminationCause: 'reconciliation',
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: 'process was exactly reaped during authenticated startup reconciliation; the original cleanup failure remains durable',
      stdoutTruncated: false,
      stderrTruncated: false,
      cleanupConfirmed: true,
      leaked: false,
      attemptedSignals: [],
      processStartedAt: null,
      observedSignal: null,
      startedAt: record.handle.startedAt,
      finishedAt: record.reapEvidence.observedAt,
    });
  }

  private reconcileStartup(): void {
    for (const record of this.options.store.recordsForAdapter(this.adapterId)) {
      if (record.state !== 'running' && record.state !== 'broker_ready'
        && record.state !== 'reserved' && record.state !== 'cleanup_blocked') continue;
      if (this.active.has(handleKey(record.handle))) continue;
      const executionKey = handleKey(record.handle);
      if (this.reconciledExecutions.has(executionKey)) continue;
      this.reconciledExecutions.add(executionKey);
      const authority = record.brokerAuthority;
      if (authority === null) {
        this.markCleanupBlocked(
          record,
          'startup reconciliation cannot signal an execution without durable exact broker containment authority',
        );
        continue;
      }

      let inspection: LocalProcessRestartInspection;
      try {
        inspection = this.options.restartReconciler.inspect(authority);
        if (!inspection || typeof inspection !== 'object'
          || JSON.stringify(Reflect.ownKeys(inspection).map(String).sort())
            !== JSON.stringify(['brokerAuthority', 'observedAt', 'status'])
          || !['matching', 'mismatch', 'unknown'].includes(inspection.status)) {
          throw new RuntimeAdapterError(
            'invalid_runtime_contract',
            'restart containment inspection must return an exact bounded status record',
          );
        }
        const inspectedAuthority = validateBrokerAuthority(
          inspection.brokerAuthority,
          'restartInspection.brokerAuthority',
        );
        expectIsoTimestamp(inspection.observedAt, 'restartInspection.observedAt');
        if (inspection.status !== 'matching' || !sameCanonical(inspectedAuthority, authority)
          || Date.parse(inspection.observedAt)
            < Date.parse(record.result?.finishedAt ?? record.handle.startedAt)) {
          this.markCleanupBlocked(
            record,
            'restart containment inspection did not match the durable boot, pid, pgid, start-token, and containment authority; no signal was authorized',
          );
          continue;
        }
      } catch (error) {
        this.markCleanupBlocked(
          record,
          `restart containment inspection failed before signaling; no signal was authorized: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }

      let reconciled: LocalProcessReconciliation;
      try {
        reconciled = this.options.restartReconciler.reap(authority);
        if (!reconciled || typeof reconciled !== 'object'
          || JSON.stringify(Reflect.ownKeys(reconciled).map(String).sort())
            !== JSON.stringify(['brokerAuthority', 'observedAt', 'reapEvidence', 'status'])
          || !['reaped', 'live', 'unknown'].includes(reconciled.status)) {
          throw new RuntimeAdapterError(
            'invalid_runtime_contract',
            'restart containment reap must return exact authority-bound cleanup evidence',
          );
        }
        expectIsoTimestamp(reconciled.observedAt, 'reconciliation.observedAt');
        if ((reconciled.status === 'reaped') !== (reconciled.reapEvidence !== null)) {
          throw new RuntimeAdapterError(
            'invalid_runtime_contract',
            'restart containment reap status must agree with exact reap evidence presence',
          );
        }
      } catch (error) {
        this.markCleanupBlocked(
          record,
          `restart containment cleanup failed after exact inspection: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }

      let reconciledAuthority: OneShotBrokerAuthority;
      try {
        reconciledAuthority = validateBrokerAuthority(
          reconciled.brokerAuthority,
          'reconciliation.brokerAuthority',
        );
      } catch (error) {
        this.markCleanupBlocked(
          record,
          `startup reconciliation returned malformed containment authority: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      if (!sameCanonical(reconciledAuthority, authority)) {
        this.markCleanupBlocked(
          record,
          'startup reconciliation evidence is not bound to the durable boot, pid, pgid, start-token, and containment authority',
        );
        continue;
      }

      if (reconciled.status === 'reaped') {
        let evidence: OneShotReapEvidence;
        let observedAt: string;
        try {
          evidence = validateOneShotReapEvidence(
            reconciled.reapEvidence,
            authority.processIdentity,
            'reconciliation.reapEvidence',
          );
          observedAt = expectIsoTimestamp(reconciled.observedAt, 'reconciliation.observedAt');
        } catch (error) {
          this.markCleanupBlocked(
            record,
            `startup reconciliation returned malformed reap evidence: ${error instanceof Error ? error.message : String(error)}`,
          );
          continue;
        }
        if (evidence.containmentId !== authority.containmentId) {
          this.markCleanupBlocked(record, 'startup reconciliation evidence identifies another containment authority');
          continue;
        }
        if (evidence.observedAt !== observedAt
          || Date.parse(observedAt) < Date.parse(inspection.observedAt)
          || Date.parse(observedAt) < Date.parse(record.result?.finishedAt ?? record.handle.startedAt)) {
          this.markCleanupBlocked(
            record,
            'exact reconciliation evidence does not identify the same later recovery observation',
          );
          continue;
        }
        if (record.reapEvidence !== null) {
          throw new RuntimeAdapterError(
            'invalid_runtime_contract',
            'exact recovery evidence cannot replace an existing durable reap receipt',
          );
        }
        record.reapEvidence = evidence;
        if (record.result === null) {
          record.result = validateRuntimeTerminalResult({
            ...this.signalIdentity(record.handle),
            resultId: `result-${record.handle.handleId}`,
            status: 'failed',
            terminationCause: 'reconciliation',
            exitCode: null,
            signal: null,
            stdout: '',
            stderr: 'process was exactly reaped during startup reconciliation without a terminal result',
            stdoutTruncated: false,
            stderrTruncated: false,
            cleanupConfirmed: true,
            leaked: false,
            attemptedSignals: [],
            processStartedAt: null,
            observedSignal: null,
            startedAt: record.handle.startedAt,
            finishedAt: observedAt,
          });
        }
        record.state = 'terminal';
        record.cleanupConfirmed = true;
        record.sequence += 1;
        record.context = null;
        this.options.store.update(record);
      } else {
        this.markCleanupBlocked(record, reconciled.status === 'live'
          ? 'exact prior process containment remains live after authenticated restart cleanup'
          : 'exact cleanup evidence is unknown after authenticated restart cleanup; generation remains fenced');
      }
    }
  }

  private requireCurrentExecution(handle: AdapterDispatchHandle): LocalExecutionRecord {
    if (handle.adapterId !== this.adapterId) throw new RuntimeAdapterError('unknown_handle', `handle belongs to adapter ${handle.adapterId}`);
    const executionKey = handleKey(handle);
    if (this.backgroundFailures.has(executionKey)) throw this.backgroundFailures.get(executionKey);
    this.options.store.refresh();
    const record = this.options.store.executions.get(handleKey(handle));
    if (!record) throw new RuntimeAdapterError('unknown_handle', `unknown runtime handle ${handle.handleId}`);
    assertDispatchHandleIdentity(record.handle, handle, 'adapterDispatchHandle');
    const latest = this.options.store.latestGenerations.get(assignmentKey(this.adapterId, handle));
    if (latest !== handle.dispatchGeneration) throw new RuntimeAdapterError('stale_generation', 'dispatch generation is stale');
    return record;
  }

  private currentExecutionFromHydratedStore(handle: AdapterDispatchHandle): LocalExecutionRecord {
    if (handle.adapterId !== this.adapterId) {
      throw new RuntimeAdapterError('unknown_handle', `handle belongs to adapter ${handle.adapterId}`);
    }
    const record = this.options.store.executions.get(handleKey(handle));
    if (!record) throw new RuntimeAdapterError('unknown_handle', `unknown runtime handle ${handle.handleId}`);
    assertDispatchHandleIdentity(record.handle, handle, 'adapterDispatchHandle');
    const latest = this.options.store.latestGenerations.get(assignmentKey(this.adapterId, handle));
    if (latest !== handle.dispatchGeneration) throw new RuntimeAdapterError('stale_generation', 'dispatch generation is stale');
    return record;
  }
  private acceptSupervisorFence(handle: AdapterDispatchHandle, value: unknown): LocalExecutionRecord {
    const fence = validateSupervisorFence(value);
    return this.options.store.withSupervisorFence(
      this.adapterId,
      fence,
      () => this.currentExecutionFromHydratedStore(handle),
    );
  }
  private bindingKey(repositoryId: string, worktreeId: string | null): string { return tupleKey(repositoryId, worktreeId); }
  private signalIdentity(handle: AdapterDispatchHandle) {
    return { adapterId: handle.adapterId, handleId: handle.handleId, goalId: handle.goalId, taskId: handle.taskId,
      unitId: handle.unitId, dispatchId: handle.dispatchId, dispatchGeneration: handle.dispatchGeneration } as const;
  }
}
