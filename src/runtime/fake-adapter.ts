import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  type AdapterDispatchHandle,
  type RuntimeAdapterCompositionIdentity,
  type RuntimeStartInspection,
  type RuntimeStartReceipt,
  type RuntimeAdapter,
  RuntimeAdapterError,
  type RuntimeCancellationResult,
  type RuntimeCapabilities,
  type RuntimeEffect,
  type RuntimeEffectAcknowledgement,
  type RuntimeObservation,
  type RuntimeTerminalResult,
  type SupervisorFence,
  assertDispatchHandleIdentity,
  assertEffectIdentity,
  assertRuntimeIdentity,
  capabilityForEffect,
  sameRuntimeAdapterCompositionIdentity,
  unsupportedEffectAcknowledgement,
  validateAdapterDispatchHandle,
  validateRuntimeAdapterCompositionIdentity,
  validateRuntimeStartInspectionRequest,
  validateRuntimeStartRequest,
  validateRuntimeStartReceipt,
  validateRuntimeEffect,
  validateRuntimeTerminalResult,
  validateSupervisorFence,
  validateRuntimeCancellationResult,
  validateRuntimeCapabilities,
  validateRuntimeDispatchContext,
  validateRuntimeEffectAcknowledgement,
} from './adapter.js';
import type { DispatchContext } from '../orchestration/dispatch.js';
import { expectIsoTimestamp, expectString } from '../state/control-plane-schema.js';

export interface RuntimeClock { now(): string; }

type FakeRuntimeStoreFileIdentity = Readonly<{
  parentDev: number;
  parentIno: number;
  fileDev: number;
  fileIno: number;
}>;

type FakeExecution = {
  context: DispatchContext;
  contextDigest: string;
  startRequestDigest: string;
  handle: AdapterDispatchHandle;
  startReceipt: RuntimeStartReceipt | null;
  sequence: number;
  state: RuntimeObservation['state'];
  heartbeatAt: string | null;
  terminalResult: RuntimeTerminalResult | null;
};

export type FakeEffectRecord = {
  operationKey: string;
  requestHash: string;
  fence: SupervisorFence;
  effect: RuntimeEffect;
  queueReceipt: RuntimeEffectAcknowledgement | null;
  appliedReceipt: RuntimeEffectAcknowledgement | null;
  queuedForAssignment: string | null;
  consumedByContextDigest: string | null;
};

type FakeAdapterConfiguration = Readonly<{
  capabilityIds: readonly string[];
  capabilities: RuntimeCapabilities;
}>;

type FakeRuntimeSnapshot = Readonly<{
  version: 3;
  kind: 'fake_runtime_store_authority';
  authorityId: string;
  supportsDurableNextStartQueue: boolean;
  revision: number;
  nextHandleNumber: number;
  adapterConfigurations: readonly (readonly [string, FakeAdapterConfiguration])[];
  executions: readonly (readonly [string, FakeExecution])[];
  latestGeneration: readonly (readonly [string, number])[];
  effectRecords: readonly (readonly [string, FakeEffectRecord])[];
  startReceipts: readonly (readonly [string, RuntimeStartReceipt])[];
  cancellationReceipts: readonly (readonly [string, RuntimeCancellationResult])[];
  supervisorFences: readonly (readonly [string, SupervisorFence])[];
  checksum: string;
}>;

function fakeSnapshotChecksum(value: Omit<FakeRuntimeSnapshot, 'checksum'>): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

export class FakeRuntimeStore {
  readonly executions = new Map<string, FakeExecution>();
  readonly latestGeneration = new Map<string, number>();
  readonly effectRecords = new Map<string, FakeEffectRecord>();
  readonly startReceipts = new Map<string, RuntimeStartReceipt>();
  readonly cancellationReceipts = new Map<string, RuntimeCancellationResult>();
  readonly supervisorFences = new Map<string, SupervisorFence>();
  readonly adapterConfigurations = new Map<string, FakeAdapterConfiguration>();
  readonly authorityId: string;
  readonly durableStorePath: string;
  readonly supportsDurableNextStartQueue: boolean;
  readonly #fileIdentity: FakeRuntimeStoreFileIdentity;
  readonly #lockPath: string;
  nextHandleNumber = 1;
  #revision = 0;

  get effectAcknowledgements(): ReadonlyMap<string, RuntimeEffectAcknowledgement> {
    return new Map(
      [...this.effectRecords].flatMap(([key, record]) => {
        const receipt = record.appliedReceipt ?? record.queueReceipt;
        return receipt ? [[key, receipt] as const] : [];
      }),
    );
  }

  constructor(
    supportsDurableNextStartQueue = true,
    durableStorePath?: string,
  ) {
    const requestedPath = path.resolve(
      durableStorePath
      ?? path.join(os.tmpdir(), 'zigrix-fake-runtime-stores', `${randomUUID()}.json`),
    );
    fs.mkdirSync(path.dirname(requestedPath), { recursive: true, mode: 0o700 });
    const parentPath = fs.realpathSync.native(path.dirname(requestedPath));
    this.durableStorePath = path.join(parentPath, path.basename(requestedPath));
    this.#lockPath = `${this.durableStorePath}.lock`;
    let authorityId: string = randomUUID();
    if (!fs.existsSync(this.durableStorePath)) {
      const base: Omit<FakeRuntimeSnapshot, 'checksum'> = {
        version: 3,
        kind: 'fake_runtime_store_authority',
        authorityId,
        supportsDurableNextStartQueue,
        revision: 0,
        nextHandleNumber: 1,
        adapterConfigurations: [],
        executions: [],
        latestGeneration: [],
        effectRecords: [],
        startReceipts: [],
        cancellationReceipts: [],
        supervisorFences: [],
      };
      const descriptor = fs.openSync(this.durableStorePath, 'wx', 0o600);
      try {
        fs.writeFileSync(descriptor, `${JSON.stringify({ ...base, checksum: fakeSnapshotChecksum(base) })}\n`, 'utf8');
        fs.fsyncSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
      const parentDescriptor = fs.openSync(parentPath, 'r');
      try {
        fs.fsyncSync(parentDescriptor);
      } finally {
        fs.closeSync(parentDescriptor);
      }
    }
    const parentStat = fs.statSync(parentPath);
    const fileStat = fs.lstatSync(this.durableStorePath);
    if (
      !parentStat.isDirectory()
      || !fileStat.isFile()
      || fileStat.isSymbolicLink()
      || (typeof process.getuid === 'function' && fileStat.uid !== process.getuid())
      || (fileStat.mode & 0o077) !== 0
    ) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        'fake runtime store authority must be an owner-only regular file in a real directory',
      );
    }
    this.#fileIdentity = Object.freeze({
      parentDev: parentStat.dev,
      parentIno: parentStat.ino,
      fileDev: fileStat.dev,
      fileIno: fileStat.ino,
    });
    const snapshot = this.readSnapshot();
    authorityId = snapshot.authorityId;
    this.authorityId = authorityId;
    this.supportsDurableNextStartQueue = snapshot.supportsDurableNextStartQueue;
    this.hydrate(snapshot);
  }

  assertAuthority(): void {
    let parentStat: fs.Stats;
    let fileStat: fs.Stats;
    try {
      parentStat = fs.statSync(path.dirname(this.durableStorePath));
      fileStat = fs.lstatSync(this.durableStorePath);
    } catch (error) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        `fake runtime store authority was lost: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (
      !fileStat.isFile()
      || fileStat.isSymbolicLink()
      || (typeof process.getuid === 'function' && fileStat.uid !== process.getuid())
      || (fileStat.mode & 0o077) !== 0
      || parentStat.dev !== this.#fileIdentity.parentDev
      || parentStat.ino !== this.#fileIdentity.parentIno
      || fileStat.dev !== this.#fileIdentity.fileDev
      || fileStat.ino !== this.#fileIdentity.fileIno
      || this.readSnapshot().authorityId !== this.authorityId
    ) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'fake runtime store authority was replaced or weakened');
    }
  }

  registerAdapter(adapterId: string, configuration: FakeAdapterConfiguration): void {
    this.atomic(adapterId, this.supervisorFences.get(adapterId) ?? null, () => {
      const existing = this.adapterConfigurations.get(adapterId);
      if (existing && !sameCanonical(existing, configuration)) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'fake adapter immutable capabilities changed');
      }
      if (!existing) this.adapterConfigurations.set(adapterId, configuration);
    });
  }

  atomic<T>(
    adapterId: string,
    fence: SupervisorFence | null,
    operation: () => T,
  ): T {
    let lock: number;
    try {
      lock = fs.openSync(this.#lockPath, 'wx', 0o600);
    } catch (error) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        `fake runtime store is locked by another authority: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      this.assertAuthority();
      this.hydrate(this.readSnapshot());
      const accepted = this.supervisorFences.get(adapterId);
      if (accepted && fence === null) {
        throw new RuntimeAdapterError('stale_generation', 'current supervisor fence is required after authority exists');
      }
      if (fence && accepted && (fence.generation < accepted.generation
        || (fence.generation === accepted.generation && fence.ownerToken !== accepted.ownerToken))) {
        throw new RuntimeAdapterError('stale_generation', 'supervisor fence is older than or conflicts with durable authority');
      }
      if (fence && (!accepted || fence.generation > accepted.generation)) {
        this.supervisorFences.set(adapterId, fence);
      }
      const result = operation();
      this.persist();
      return result;
    } catch (error) {
      this.hydrate(this.readSnapshot());
      throw error;
    } finally {
      fs.closeSync(lock);
      fs.unlinkSync(this.#lockPath);
    }
  }

  private readSnapshot(): FakeRuntimeSnapshot {
    let value: unknown;
    try {
      value = JSON.parse(fs.readFileSync(this.durableStorePath, 'utf8')) as unknown;
    } catch (error) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        `fake runtime store authority is unreadable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const record = value as Record<string, unknown>;
    const expected = [
      'adapterConfigurations', 'authorityId', 'cancellationReceipts', 'checksum', 'effectRecords',
      'executions', 'kind', 'latestGeneration', 'nextHandleNumber', 'revision', 'startReceipts',
      'supervisorFences', 'supportsDurableNextStartQueue', 'version',
    ].sort();
    if (
      record?.version !== 3
      || record?.kind !== 'fake_runtime_store_authority'
      || typeof record.authorityId !== 'string'
      || !/^[0-9a-f-]{36}$/i.test(record.authorityId)
      || typeof record.supportsDurableNextStartQueue !== 'boolean'
      || !Number.isSafeInteger(record.revision)
      || !Number.isSafeInteger(record.nextHandleNumber)
      || (record.nextHandleNumber as number) < 1
      || Object.keys(record).sort().join('\0') !== expected.join('\0')
      || !Array.isArray(record.adapterConfigurations)
      || !Array.isArray(record.executions)
      || !Array.isArray(record.latestGeneration)
      || !Array.isArray(record.effectRecords)
      || !Array.isArray(record.startReceipts)
      || !Array.isArray(record.cancellationReceipts)
      || !Array.isArray(record.supervisorFences)
      || typeof record.checksum !== 'string'
    ) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'fake runtime store authority is malformed');
    }
    const { checksum, ...base } = record as unknown as FakeRuntimeSnapshot;
    if (checksum !== fakeSnapshotChecksum(base)) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'fake runtime store checksum is invalid');
    }
    return record as unknown as FakeRuntimeSnapshot;
  }

  private hydrate(snapshot: FakeRuntimeSnapshot): void {
    if (this.authorityId !== undefined && snapshot.authorityId !== this.authorityId) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'fake runtime store identity changed');
    }
    const hydrateMap = <T>(target: Map<string, T>, entries: readonly (readonly [string, T])[], location: string) => {
      target.clear();
      for (const entry of entries) {
        if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || target.has(entry[0])) {
          throw new RuntimeAdapterError('invalid_runtime_contract', `fake runtime store contains malformed ${location}`);
        }
        target.set(entry[0], entry[1]);
      }
    };
    hydrateMap(this.adapterConfigurations, snapshot.adapterConfigurations, 'adapter configurations');
    hydrateMap(this.executions, snapshot.executions, 'executions');
    hydrateMap(this.latestGeneration, snapshot.latestGeneration, 'generations');
    hydrateMap(this.effectRecords, snapshot.effectRecords, 'effects');
    hydrateMap(this.startReceipts, snapshot.startReceipts, 'start receipts');
    hydrateMap(this.cancellationReceipts, snapshot.cancellationReceipts, 'cancellation receipts');
    hydrateMap(this.supervisorFences, snapshot.supervisorFences, 'supervisor fences');
    for (const [adapterId, configuration] of this.adapterConfigurations) {
      if (!configuration || typeof configuration !== 'object'
        || !Array.isArray(configuration.capabilityIds)
        || configuration.capabilityIds.length === 0
        || new Set(configuration.capabilityIds).size !== configuration.capabilityIds.length
        || configuration.capabilityIds.some((id) => typeof id !== 'string' || id.length === 0)) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'fake runtime store contains malformed adapter capabilities');
      }
      this.adapterConfigurations.set(adapterId, Object.freeze({
        capabilityIds: Object.freeze([...configuration.capabilityIds]),
        capabilities: validateRuntimeCapabilities(configuration.capabilities),
      }));
    }
    for (const [key, receiptValue] of this.startReceipts) {
      const receipt = validateRuntimeStartReceipt(receiptValue);
      const expectedIdentity = validateRuntimeAdapterCompositionIdentity({
        kind: 'runtime-adapter',
        adapterId: receipt.handle.adapterId,
        adapterAuthorityId: `${receipt.handle.adapterId}:${snapshot.authorityId}`,
        durableStorePath: this.durableStorePath,
      });
      if (
        key !== startKey(receipt.handle.adapterId, receipt.operationKey)
        || !sameRuntimeAdapterCompositionIdentity(receipt.adapterIdentity, expectedIdentity)
      ) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'fake runtime start receipt is bound to another operation authority');
      }
      this.startReceipts.set(key, receipt);
    }
    const referencedStartReceipts = new Set<string>();
    for (const [key, execution] of this.executions) {
      const handle = validateAdapterDispatchHandle(execution.handle);
      const configuration = this.adapterConfigurations.get(handle.adapterId);
      if (!configuration) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'fake execution has no immutable adapter capability authority');
      }
      const context = validateRuntimeDispatchContext(execution.context, handle.adapterId, configuration.capabilityIds);
      const receipt = execution.startReceipt === null ? null : validateRuntimeStartReceipt(execution.startReceipt);
      const receiptKey = receipt === null
        ? null
        : startKey(handle.adapterId, receipt.operationKey);
      const expectedStartRequestDigest = receipt === null
        ? null
        : requestHash({
            operationKey: receipt.operationKey,
            context,
            fence: receipt.fence,
          });
      if (key !== executionKey(handle)
        || execution.contextDigest !== digestContext(context)
        || typeof execution.startRequestDigest !== 'string' || !/^[0-9a-f]{64}$/.test(execution.startRequestDigest)
        || !Number.isSafeInteger(execution.sequence) || execution.sequence < 1
        || !['running', 'paused', 'cancelled', 'terminal', 'leaked'].includes(execution.state)
        || receipt === null
        || (receipt !== null && !sameCanonical(receipt, this.startReceipts.get(startKey(handle.adapterId, receipt.operationKey))))
        || (receipt !== null && (
          receiptKey === null
          || referencedStartReceipts.has(receiptKey)
          || !sameCanonical(receipt.handle, handle)
          || execution.startRequestDigest !== expectedStartRequestDigest
        ))
        || (execution.terminalResult !== null
          && !sameCanonical(validateRuntimeTerminalResult(execution.terminalResult), execution.terminalResult))) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'fake runtime store contains malformed execution authority');
      }
      this.executions.set(key, { ...execution, context, handle, startReceipt: receipt });
      referencedStartReceipts.add(receiptKey!);
    }
    if (referencedStartReceipts.size !== this.startReceipts.size) {
      throw new RuntimeAdapterError(
        'invalid_runtime_contract',
        'fake runtime store contains an orphan start receipt',
      );
    }
    for (const [key, record] of this.effectRecords) {
      const effect = validateRuntimeEffect(record.effect);
      const queueReceipt = record.queueReceipt === null ? null : validateRuntimeEffectAcknowledgement(record.queueReceipt);
      const appliedReceipt = record.appliedReceipt === null ? null : validateRuntimeEffectAcknowledgement(record.appliedReceipt);
      const receipt = queueReceipt ?? appliedReceipt;
      if (!receipt || key !== operationKey(receipt.adapterId, record.operationKey)
        || record.requestHash !== receipt.requestHash || !sameCanonical(record.fence, receipt.fence)
        || effect.effectId !== receipt.effectId) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'fake runtime store contains malformed effect authority');
      }
      this.effectRecords.set(key, { ...record, effect, queueReceipt, appliedReceipt });
    }
    for (const [key, receiptValue] of this.cancellationReceipts) {
      const receipt = validateRuntimeCancellationResult(receiptValue);
      if (key !== operationKey(receipt.adapterId, receipt.operationKey)) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'fake runtime store contains malformed cancellation authority');
      }
      this.cancellationReceipts.set(key, receipt);
    }
    for (const [adapterId, fence] of this.supervisorFences) {
      this.supervisorFences.set(adapterId, validateSupervisorFence(fence));
    }
    for (const [key, generation] of this.latestGeneration) {
      if (!Number.isSafeInteger(generation) || generation < 1) {
        throw new RuntimeAdapterError('invalid_runtime_contract', `fake runtime generation authority is malformed at ${key}`);
      }
    }
    this.nextHandleNumber = snapshot.nextHandleNumber;
    this.#revision = snapshot.revision;
  }

  private persist(): void {
    const base: Omit<FakeRuntimeSnapshot, 'checksum'> = {
      version: 3,
      kind: 'fake_runtime_store_authority',
      authorityId: this.authorityId,
      supportsDurableNextStartQueue: this.supportsDurableNextStartQueue,
      revision: this.#revision + 1,
      nextHandleNumber: this.nextHandleNumber,
      adapterConfigurations: [...this.adapterConfigurations],
      executions: [...this.executions],
      latestGeneration: [...this.latestGeneration],
      effectRecords: [...this.effectRecords],
      startReceipts: [...this.startReceipts],
      cancellationReceipts: [...this.cancellationReceipts],
      supervisorFences: [...this.supervisorFences],
    };
    const descriptor = fs.openSync(this.durableStorePath, 'r+');
    try {
      const stat = fs.fstatSync(descriptor);
      if (stat.dev !== this.#fileIdentity.fileDev || stat.ino !== this.#fileIdentity.fileIno) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'fake runtime store descriptor authority changed');
      }
      fs.ftruncateSync(descriptor, 0);
      fs.writeFileSync(descriptor, `${JSON.stringify({ ...base, checksum: fakeSnapshotChecksum(base) })}\n`, 'utf8');
      fs.fsyncSync(descriptor);
      this.#revision = base.revision;
    } finally {
      fs.closeSync(descriptor);
    }
  }
}

export function createFakeRuntimeStore(options: Readonly<{
  supportsDurableNextStartQueue?: boolean;
  durableStorePath?: string;
}> = {}): FakeRuntimeStore {
  return new FakeRuntimeStore(
    options.supportsDurableNextStartQueue ?? true,
    options.durableStorePath,
  );
}

function digestContext(context: DispatchContext): string {
  return createHash('sha256').update(JSON.stringify(context), 'utf8').digest('hex');
}
function tupleKey(...parts: readonly (string | number)[]): string {
  return JSON.stringify(parts);
}
function startKey(adapterId: string, operationKey: string): string {
  return tupleKey(adapterId, operationKey);
}
function executionKey(handle: Pick<AdapterDispatchHandle, 'adapterId' | 'handleId'>): string {
  return tupleKey(handle.adapterId, handle.handleId);
}
function assignmentKey(adapterId: string, value: Pick<AdapterDispatchHandle, 'goalId' | 'taskId' | 'unitId'>): string {
  return tupleKey(adapterId, value.goalId, value.taskId, value.unitId);
}
function operationKey(adapterId: string, operationKeyValue: string): string {
  return tupleKey(adapterId, operationKeyValue);
}
function sameCanonical(left: unknown, right: unknown): boolean { return JSON.stringify(left) === JSON.stringify(right); }
function requestHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

export class FakeRuntimeAdapter implements RuntimeAdapter {
  readonly adapterId: string;
  readonly capabilityIds: readonly string[];
  readonly capabilities: RuntimeCapabilities;
  readonly store: FakeRuntimeStore;
  private readonly clock: RuntimeClock;
  private readonly compositionIdentity: RuntimeAdapterCompositionIdentity;

  constructor(options: Readonly<{
    adapterId?: string;
    capabilityIds?: readonly string[];
    store?: FakeRuntimeStore;
    clock?: RuntimeClock;
    durableStorePath?: string;
  }> = {}) {
    this.adapterId = options.adapterId ?? 'fake-runtime';
    this.capabilityIds = Object.freeze([...(options.capabilityIds ?? ['argv-one-shot'])]);
    if (this.capabilityIds.length === 0 || new Set(this.capabilityIds).size !== this.capabilityIds.length
      || this.capabilityIds.some((id) => typeof id !== 'string' || id.length === 0)) {
      throw new RuntimeAdapterError('invalid_runtime_contract', 'fake adapter capability IDs must be unique non-empty strings');
    }
    this.store = options.store ?? createFakeRuntimeStore({ durableStorePath: options.durableStorePath });
    this.store.assertAuthority();
    this.clock = options.clock ?? { now: () => new Date().toISOString() };
    this.capabilities = Object.freeze({
      liveInstructions: true,
      nextStartInstructions: this.store.supportsDurableNextStartQueue,
      cooperativePause: true,
      cancellation: true,
      reassignment: true,
      worktreeContext: true,
    });
    this.store.registerAdapter(this.adapterId, Object.freeze({
      capabilityIds: this.capabilityIds,
      capabilities: this.capabilities,
    }));
    this.compositionIdentity = validateRuntimeAdapterCompositionIdentity({
      kind: 'runtime-adapter',
      adapterId: this.adapterId,
      adapterAuthorityId: `${this.adapterId}:${this.store.authorityId}`,
      durableStorePath: this.store.durableStorePath,
    });
  }
  getCompositionIdentity(): RuntimeAdapterCompositionIdentity {
    this.store.assertAuthority();
    return this.compositionIdentity;
  }

  async start(value: unknown): Promise<RuntimeStartReceipt> {
    const request = validateRuntimeStartRequest(value, this.adapterId, this.capabilityIds);
    const { context } = request;
    const contextDigest = digestContext(context);
    const immutableRequestDigest = requestHash(request);
    const assignment = assignmentKey(this.adapterId, context);
    return this.store.atomic(this.adapterId, request.fence.supervisorFence, () => {
      const receiptKey = startKey(this.adapterId, request.operationKey);
      const replay = this.store.startReceipts.get(receiptKey);
      if (replay) {
        const execution = this.requireKnownExecution(replay.handle);
        if (execution.startRequestDigest !== immutableRequestDigest) {
          throw new RuntimeAdapterError('invalid_runtime_contract', 'start operation replay changed its canonical request');
        }
        return replay;
      }
      const latest = this.store.latestGeneration.get(assignment);
      if (latest !== undefined && context.dispatchGeneration < latest) {
        throw new RuntimeAdapterError('stale_generation', `dispatch generation ${context.dispatchGeneration} is stale; latest is ${latest}`);
      }
      if (latest === context.dispatchGeneration) {
        const existing = [...this.store.executions.values()].find((execution) =>
          execution.handle.adapterId === this.adapterId
          && assignmentKey(this.adapterId, execution.handle) === assignment
          && execution.handle.dispatchGeneration === context.dispatchGeneration);
        if (!existing) throw new RuntimeAdapterError('stale_generation', 'the current generation is already assigned to a different dispatch');
        if (existing.contextDigest !== contextDigest || !sameCanonical(existing.context, context)) {
          throw new RuntimeAdapterError('invalid_runtime_contract', 'same-generation replay changed the canonical DispatchContext');
        }
        throw new RuntimeAdapterError('invalid_runtime_contract', 'dispatch generation replay changed its stable start operation key or fence');
      }
      if (latest !== undefined) {
        const prior = [...this.store.executions.values()].find((execution) =>
          execution.handle.adapterId === this.adapterId
          && assignmentKey(this.adapterId, execution.handle) === assignment
          && execution.handle.dispatchGeneration === latest);
        if (prior && prior.state !== 'cancelled' && prior.state !== 'terminal') {
          throw new RuntimeAdapterError('invalid_runtime_contract', 'runtime reassignment requires cancellation fencing before restart');
        }
      }

      const handleNumber = this.store.nextHandleNumber;
      if (!Number.isSafeInteger(handleNumber) || handleNumber < 1 || handleNumber === Number.MAX_SAFE_INTEGER) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'fake runtime handle allocator is exhausted or malformed');
      }
      this.store.nextHandleNumber = handleNumber + 1;
      const invokedAt = expectIsoTimestamp(this.clock.now(), 'clock.now()');
      const startedAt = invokedAt;
      const handle = Object.freeze({
        adapterId: this.adapterId,
        handleId: `fake-${this.adapterId}-${handleNumber}`,
        goalId: context.goalId,
        taskId: context.taskId,
        unitId: context.unitId,
        dispatchId: context.dispatchId,
        dispatchGeneration: context.dispatchGeneration,
        repositoryId: context.repositoryBinding.repositoryId,
        worktreeId: context.worktreeBinding.worktreeId,
        startedAt,
      } satisfies AdapterDispatchHandle);
      if (this.store.executions.has(executionKey(handle))) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'fake runtime handle allocator collided with durable state');
      }
      this.store.latestGeneration.set(assignment, context.dispatchGeneration);
      this.store.executions.set(executionKey(handle), {
        context,
        contextDigest,
        startRequestDigest: immutableRequestDigest,
        handle,
        startReceipt: null,
        sequence: 1,
        state: 'running',
        heartbeatAt: startedAt,
        terminalResult: null,
      });
      const completedAt = expectIsoTimestamp(this.clock.now(), 'clock.now()');
      const receipt = validateRuntimeStartReceipt({
        operationKey: request.operationKey,
        fence: request.fence,
        adapterIdentity: this.compositionIdentity,
        externalExecutionId: handle.handleId,
        handle,
        invokedAt,
        completedAt,
      });
      this.store.startReceipts.set(receiptKey, receipt);
      this.store.executions.get(executionKey(handle))!.startReceipt = receipt;
      this.consumeQueuedNextStart(context, contextDigest);
      return receipt;
    });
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
    return this.store.atomic(this.adapterId, request.currentFence, () => {
      const inspectedAt = expectIsoTimestamp(this.clock.now(), 'clock.now()');
      const receipt = this.store.startReceipts.get(startKey(this.adapterId, request.operationKey));
      if (receipt) {
        return Object.freeze({
          kind: 'runtime-started-inspection',
          operationKey: request.operationKey,
          adapterIdentity: identity,
          currentFence: request.currentFence,
          inspectedAt,
          receipt,
        });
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
    return this.store.atomic(this.adapterId, fence, () => {
      const execution = this.requireCurrentExecution(handle);
      execution.sequence += 1;
      return this.snapshot(execution, this.clock.now());
    });
  }

  injectHeartbeat(value: unknown, heartbeatAt = this.clock.now()): RuntimeObservation {
    const handle = validateAdapterDispatchHandle(value);
    return this.store.atomic(
      this.adapterId,
      this.store.supervisorFences.get(this.adapterId) ?? null,
      () => {
      const execution = this.requireCurrentExecution(handle);
      if (execution.state !== 'running' && execution.state !== 'paused') {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'cannot inject a heartbeat after execution ended');
      }
      execution.heartbeatAt = expectIsoTimestamp(heartbeatAt, 'heartbeatAt');
      execution.sequence += 1;
      return this.snapshot(execution, heartbeatAt);
      },
    );
  }

  injectTerminalResult(value: unknown, resultValue: unknown): RuntimeTerminalResult {
    const handle = validateAdapterDispatchHandle(value);
    const result = validateRuntimeTerminalResult(resultValue);
    return this.store.atomic(
      this.adapterId,
      this.store.supervisorFences.get(this.adapterId) ?? null,
      () => {
      const execution = this.requireCurrentExecution(handle);
      assertRuntimeIdentity(handle, result, 'runtimeTerminalResult');
      if (execution.terminalResult) {
        if (sameCanonical(execution.terminalResult, result)) return execution.terminalResult;
        throw new RuntimeAdapterError('invalid_runtime_contract', 'a different terminal result is already recorded');
      }
      if (execution.state === 'cancelled') throw new RuntimeAdapterError('invalid_runtime_contract', 'cancelled execution rejects late terminal results');
      execution.terminalResult = result;
      execution.state = result.status === 'cleanup_failed' ? 'leaked' : 'terminal';
      execution.sequence += 1;
      return result;
      },
    );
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
    const immutableRequestHash = requestHash({ handle, reason });
    return this.store.atomic(this.adapterId, fence, () => {
      const key = operationKey(this.adapterId, requestedOperationKey);
      const replay = this.store.cancellationReceipts.get(key);
      if (replay) {
        if (replay.requestHash !== immutableRequestHash) {
          throw new RuntimeAdapterError('invalid_runtime_contract', 'cancellation operation replay changed its canonical request');
        }
        return replay;
      }
      const execution = this.requireCurrentExecution(handle);
      const cancelledAt = expectIsoTimestamp(this.clock.now(), 'clock.now()');
      const status: RuntimeCancellationResult['status'] =
        execution.state === 'terminal' || execution.state === 'cancelled'
          ? 'already_terminal'
          : execution.state === 'leaked'
            ? 'cleanup_failed'
            : 'cancelled';
      if (status === 'cancelled') {
        execution.state = 'cancelled';
        execution.sequence += 1;
      }
      const receipt = Object.freeze({
        ...this.signalIdentity(handle),
        operationKey: requestedOperationKey,
        requestHash: immutableRequestHash,
        fence,
        status,
        cancelledAt,
        reason,
      });
      this.store.cancellationReceipts.set(key, receipt);
      return receipt;
    });
  }

  async lookupCancellationReceipt(
    operationKeyValue: unknown,
    fenceValue: unknown,
  ): Promise<RuntimeCancellationResult | undefined> {
    const requestedOperationKey = expectString(operationKeyValue, 'operationKey');
    const fence = validateSupervisorFence(fenceValue);
    return this.store.atomic(this.adapterId, fence, () =>
      this.store.cancellationReceipts.get(operationKey(this.adapterId, requestedOperationKey)));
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
    const immutableRequestHash = requestHash({ handle, effect });
    return this.store.atomic(this.adapterId, fence, () => {
      const execution = this.requireKnownExecution(handle);
      const key = operationKey(this.adapterId, requestedOperationKey);
      const existing = this.store.effectRecords.get(key);
      if (existing) {
        if (existing.requestHash !== immutableRequestHash) {
          throw new RuntimeAdapterError('invalid_runtime_contract', 'effect operation replay changed its canonical request');
        }
        if (existing.queueReceipt) return existing.queueReceipt;
        throw new RuntimeAdapterError('invalid_runtime_contract', 'durable next-start queue lost its acceptance receipt');
      }

      const capability = capabilityForEffect(effect);
      const acknowledgedAt = expectIsoTimestamp(this.clock.now(), 'clock.now()');
      let queueReceipt: RuntimeEffectAcknowledgement | null = null;
      let appliedReceipt: RuntimeEffectAcknowledgement | null = null;
      let queuedForAssignment: string | null = null;
      const receiptIdentity = {
        ...this.signalIdentity(handle),
        operationKey: requestedOperationKey,
        requestHash: immutableRequestHash,
        fence,
        effectId: effect.effectId,
      };
      if (!this.capabilities[capability]) {
        queueReceipt = unsupportedEffectAcknowledgement(
          requestedOperationKey,
          immutableRequestHash,
          fence,
          handle,
          effect,
          acknowledgedAt,
          capability,
        );
      } else if (execution.state === 'terminal' || execution.state === 'cancelled' || execution.state === 'leaked') {
        queueReceipt = Object.freeze({
          ...receiptIdentity, status: 'rejected', acknowledgedAt, reason: 'execution is no longer live',
        });
      } else if (effect.kind === 'instruction' && effect.delivery === 'next_start') {
        this.requireCurrentExecution(handle);
        queuedForAssignment = assignmentKey(this.adapterId, handle);
        queueReceipt = Object.freeze({
          ...receiptIdentity, status: 'queued', acknowledgedAt, reason: null,
        });
      } else {
        this.requireCurrentExecution(handle);
        if (effect.kind === 'pause') execution.state = 'paused';
        execution.sequence += 1;
        queueReceipt = Object.freeze({
          ...receiptIdentity, status: 'applied', acknowledgedAt, reason: null,
        });
        appliedReceipt = queueReceipt;
      }
      const record: FakeEffectRecord = {
        operationKey: requestedOperationKey,
        requestHash: immutableRequestHash,
        fence,
        effect,
        queueReceipt,
        appliedReceipt,
        queuedForAssignment,
        consumedByContextDigest: null,
      };
      this.store.effectRecords.set(key, record);
      if (!queueReceipt) {
        throw new RuntimeAdapterError('invalid_runtime_contract', 'effect delivery did not produce a durable receipt');
      }
      return queueReceipt;
    });
  }

  async lookupEffectReceipt(
    operationKeyValue: unknown,
    fenceValue: unknown,
  ): Promise<RuntimeEffectAcknowledgement | undefined> {
    const requestedOperationKey = expectString(operationKeyValue, 'operationKey');
    const fence = validateSupervisorFence(fenceValue);
    return this.store.atomic(this.adapterId, fence, () => {
      const record = this.store.effectRecords.get(operationKey(this.adapterId, requestedOperationKey));
      return record?.appliedReceipt ?? record?.queueReceipt ?? undefined;
    });
  }

  private consumeQueuedNextStart(context: DispatchContext, contextDigest: string): void {
    const assignment = assignmentKey(this.adapterId, context);
    const acknowledged = new Set(context.acknowledgedNextStartInstructions);
    for (const [key, record] of this.store.effectRecords) {
      if (record.queuedForAssignment !== assignment || record.consumedByContextDigest !== null) continue;
      if (record.effect.dispatchGeneration >= context.dispatchGeneration || !acknowledged.has(record.effect.effectId)) continue;
      const appliedReceipt = Object.freeze({
        ...this.signalIdentity({
          adapterId: this.adapterId,
          handleId: this.findQueuedHandleId(record),
          goalId: record.effect.goalId,
          taskId: record.effect.taskId,
          unitId: record.effect.unitId,
          dispatchId: record.effect.dispatchId,
          dispatchGeneration: record.effect.dispatchGeneration,
          repositoryId: context.repositoryBinding.repositoryId,
          worktreeId: context.worktreeBinding.worktreeId,
          startedAt: record.effect.createdAt,
        }),
        operationKey: record.operationKey,
        requestHash: record.requestHash,
        fence: record.fence,
        effectId: record.effect.effectId,
        status: 'applied' as const,
        acknowledgedAt: expectIsoTimestamp(this.clock.now(), 'clock.now()'),
        reason: null,
      });
      record.appliedReceipt = appliedReceipt;
      record.consumedByContextDigest = contextDigest;
      this.store.effectRecords.set(key, record);
    }
  }

  private requireKnownExecution(handle: AdapterDispatchHandle): FakeExecution {
    this.store.assertAuthority();
    if (handle.adapterId !== this.adapterId) throw new RuntimeAdapterError('unknown_handle', `handle belongs to adapter ${handle.adapterId}`);
    const execution = this.store.executions.get(executionKey(handle));
    if (!execution) throw new RuntimeAdapterError('unknown_handle', `unknown runtime handle ${handle.handleId}`);
    assertDispatchHandleIdentity(execution.handle, handle, 'adapterDispatchHandle');
    return execution;
  }

  private requireCurrentExecution(handle: AdapterDispatchHandle): FakeExecution {
    const execution = this.requireKnownExecution(handle);
    const latest = this.store.latestGeneration.get(assignmentKey(this.adapterId, handle));
    if (latest !== handle.dispatchGeneration) {
      throw new RuntimeAdapterError('stale_generation', `dispatch generation ${handle.dispatchGeneration} is stale; latest is ${latest}`);
    }
    return execution;
  }

  private findQueuedHandleId(record: FakeEffectRecord): string {
    const execution = [...this.store.executions.values()].find((candidate) =>
      candidate.handle.adapterId === this.adapterId
      && candidate.handle.goalId === record.effect.goalId
      && candidate.handle.taskId === record.effect.taskId
      && candidate.handle.unitId === record.effect.unitId
      && candidate.handle.dispatchId === record.effect.dispatchId
      && candidate.handle.dispatchGeneration === record.effect.dispatchGeneration);
    if (!execution) throw new RuntimeAdapterError('unknown_handle', 'queued effect lost its originating dispatch handle');
    return execution.handle.handleId;
  }

  private snapshot(execution: FakeExecution, observedAt: string): RuntimeObservation {
    return Object.freeze({
      ...this.signalIdentity(execution.handle),
      sequence: execution.sequence,
      observedAt: expectIsoTimestamp(observedAt, 'observedAt'),
      state: execution.state,
      heartbeatAt: execution.heartbeatAt,
      terminalResult: execution.terminalResult,
    });
  }
  private signalIdentity(handle: AdapterDispatchHandle) {
    return {
      adapterId: handle.adapterId, handleId: handle.handleId, goalId: handle.goalId, taskId: handle.taskId,
      unitId: handle.unitId, dispatchId: handle.dispatchId, dispatchGeneration: handle.dispatchGeneration,
    } as const;
  }
}
